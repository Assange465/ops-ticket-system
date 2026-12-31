import { DateTime } from 'luxon';
import { config } from './config.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { can, isOnVisit, visibleSql, type User } from './permissions.ts';
import { crewSql, loadCrew } from './crew.ts';
import { notify, roleIds } from './notify.ts';
import { computeDue, slaState, slaStopTime, type SlaPolicy, type SlaSource, type SlaStopAt } from './sla.ts';
import {
  closeBlockers, currentVisit, defaultVendorConfig, isDiskName, reviewChecks, deriveStatus, steps, STATUS_LABEL, WAITING_ON,
  type ExtraFieldDef, type ExtraFieldStage, type RequiredPhotoKind, type TicketStatus, type VendorConfig,
} from './workflow.ts';
import { EXTRA_MAX_BYTES } from './schemas.ts';

export interface Change { field: string; label?: string; from: unknown; to: unknown }

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export function diff(before: Row, patch: Row): Change[] {
  return Object.keys(patch).filter((k) => patch[k] !== undefined && !same(before[k], patch[k]))
    .map((k) => ({ field: k, from: before[k] ?? null, to: patch[k] ?? null }));
}

export function mapVendorRow(r: Row): VendorConfig {
  return {
    id: r.id ?? null,
    name: r.name,
    configured: true,
    srLabel: r.srLabel || 'SR',
    reviewRequired: r.reviewRequired ?? true,
    requiredPhotos: (Array.isArray(r.requiredPhotos) ? r.requiredPhotos : []) as RequiredPhotoKind[],
    requireNewSn: r.requireNewSn ?? true,
    requireBadSn: r.requireBadSn ?? true,
    closePlatforms: Array.isArray(r.closePlatforms) ? r.closePlatforms : [],
    extraFields: Array.isArray(r.extraFields) ? r.extraFields : [],
    returnDay: r.returnDay ?? null,
  };
}

/** 新申请的一项备件。没有注明是不是硬盘时按名称判断 */
export const partRow = (p: Row): Row => ({ ...p, isDisk: p.isDisk ?? isDiskName(p.name) });

export async function loadVendorConfig(db: Db, vendorName: string): Promise<VendorConfig> {
  const row = await one(db, 'select * from vendors where lower(name) = lower($1)', [vendorName.trim()]);
  return row ? mapVendorRow(row) : defaultVendorConfig(vendorName);
}

export function normalizeExtraFields(fields: ExtraFieldDef[]): ExtraFieldDef[] {
  const seen = new Set<string>();
  return fields.map((f) => {
    const key = f.key.trim();
    if (seen.has(key)) throw badRequest(`自定义字段键名「${key}」重复`);
    seen.add(key);
    const out: ExtraFieldDef = {
      key,
      label: f.label.trim(),
      stage: f.stage,
      type: f.type,
      required: !!f.required,
      options: f.type === 'select' ? [...new Set((f.options ?? []).map((o) => o.trim()).filter(Boolean))] : [],
    };
    if (out.type === 'select' && out.options.length === 0) {
      throw badRequest(`下拉字段「${out.label}」必须至少提供一个选项`);
    }
    if (f.active === false) out.active = false;
    return out;
  });
}

/** 删掉的字段保留定义并标为停用，这样旧工单上已填的值仍能显示字段名称，不会只剩键名。 */
export function retireExtraFields(before: ExtraFieldDef[], next: ExtraFieldDef[]): ExtraFieldDef[] {
  const keys = new Set(next.map((f) => f.key));
  return [...next, ...before.filter((f) => !keys.has(f.key)).map((f) => ({ ...f, active: false })).slice(0, 100)];
}

export interface ExtraChange { key: string; label: string; from: string | null; to: string | null }

export function validateAndMergeExtra(opts: {
  defs: ExtraFieldDef[];
  stage: ExtraFieldStage;
  current?: Record<string, unknown> | null;
  incoming?: Record<string, unknown>;
  checkRequired: boolean;
}): { merged: Record<string, string>; changes: ExtraChange[] } {
  const activeDefs = opts.defs.filter((f) => f.stage === opts.stage && f.active !== false);
  const defByKey = new Map(activeDefs.map((f) => [f.key, f]));
  const allDefByKey = new Map(opts.defs.map((f) => [f.key, f]));

  const before: Record<string, string> = {};
  if (opts.current && typeof opts.current === 'object' && !Array.isArray(opts.current)) {
    for (const [k, v] of Object.entries(opts.current)) {
      if (v !== null && v !== undefined && String(v) !== '') before[k] = String(v);
    }
  }
  const merged: Record<string, string> = { ...before };

  if (opts.incoming !== undefined) {
    if (opts.incoming === null || typeof opts.incoming !== 'object' || Array.isArray(opts.incoming)) {
      throw badRequest('自定义字段格式不对');
    }
    for (const [key, raw] of Object.entries(opts.incoming)) {
      const def = defByKey.get(key);
      if (!def) {
        const cur = before[key];
        const normRaw = raw === null || raw === undefined ? '' : typeof raw === 'string' ? raw.trim() : undefined;
        if (cur !== undefined && normRaw === cur) continue;
        throw badRequest(`自定义字段「${key}」不存在`);
      }
      if (raw === null || raw === undefined) {
        delete merged[key];
        continue;
      }
      if (typeof raw !== 'string') {
        throw badRequest(`自定义字段「${def.label}」必须是文本`);
      }
      const val = raw.trim();
      if (!val) {
        delete merged[key];
        continue;
      }
      if (val === before[key]) continue; // 没有改，选项后来被删掉也不拦
      if (def.type === 'text') {
        if (val.length > 1000) throw badRequest(`自定义字段「${def.label}」最多 1000 个字`);
      } else if (def.type === 'select') {
        if (!def.options.includes(val)) throw badRequest(`自定义字段「${def.label}」的值不在可选项中`);
      } else if (def.type === 'date') {
        const dt = DateTime.fromISO(val, { zone: 'utc' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || !dt.isValid || dt.toISODate() !== val) {
          throw badRequest(`自定义字段「${def.label}」日期格式不对`);
        }
      }
      merged[key] = val;
    }
  }

  if (opts.checkRequired) {
    const missing = activeDefs.filter((f) => f.required && !merged[f.key]).map((f) => f.label);
    if (missing.length) throw badRequest(`请填写必填项：${missing.join('、')}`);
  }

  if (Buffer.byteLength(JSON.stringify(merged), 'utf8') > EXTRA_MAX_BYTES) {
    throw badRequest('自定义字段内容过大');
  }

  const changes: ExtraChange[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(merged)]);
  for (const key of keys) {
    const from = before[key] ?? null;
    const to = merged[key] ?? null;
    if (from !== to) {
      const def = allDefByKey.get(key);
      changes.push({ key, label: def?.label ?? key, from, to });
    }
  }
  return { merged, changes };
}

export interface Ctx {
  db: Db;
  user: User;
  ticket: Row;
  visits: Row[];
  parts: Row[];
  closures: Row[];
  site: Row;
  /** 修改工单本身的字段，并记入变更历史 */
  set(patch: Row): void;
  /** 直接修改工单字段，不自动生成 diff（由调用方用 add 写精细记录） */
  setSilent(patch: Row): void;
  /** 设置本次审计记录的说明 */
  setNote(note: string | null): void;
  /** 修改上门、备件等子记录，并记入变更历史 */
  setChild(table: 'visits' | 'parts' | 'closures', row: Row, patch: Row, label: string): Promise<void>;
  add(change: Change): void;
}

async function loadChildren(db: Db, ticketId: number) {
  return {
    visits: await many(db, `select v.*, ${crewSql('v')} crew from visits v where v.ticket_id = $1 order by v.seq`, [ticketId]),
    parts: await many(db, 'select * from parts where ticket_id = $1 order by id', [ticketId]),
    closures: await many(db, 'select * from closures where ticket_id = $1 order by id', [ticketId]),
  };
}

/**
 * 所有工单修改都走这里：锁住工单、执行、重算状态、版本号加一、写历史、广播更新。
 * 全部在一个事务里，多人同时操作时会排队，后来的人看到的是最新数据。
 */
export async function mutate<T>(user: User, ticketId: number, action: string, fn: (ctx: Ctx) => Promise<T>, note?: string | null): Promise<T> {
  return tx(async (db) => {
    const ticket = await one(db,
      `select t.* from tickets t where t.id = $1 and ${visibleSql(user, '$2')} and $2::int is not null for update of t`, [ticketId, user.id]);
    if (!ticket) throw notFound();
    const site = (await one(db, 'select * from sites where id = $1', [ticket.siteId]))!;
    const patch: Row = {};
    const changes: Change[] = [];
    let auditNote = note || null;
    const ctx: Ctx = {
      db, user, ticket, site, ...(await loadChildren(db, ticketId)),
      set(p) {
        changes.push(...diff(ticket, p));
        Object.assign(patch, p);
        Object.assign(ticket, p);
      },
      setSilent(p) {
        Object.assign(patch, p);
      },
      setNote(n) {
        auditNote = n || null;
      },
      async setChild(table, row, p, label) {
        for (const c of diff(row, p)) changes.push({ ...c, field: `${label}.${c.field}` });
        Object.assign(row, await update(db, table, row.id, p));
        // 改了主负责人或现场支持，数据库会同步名单
        if (table === 'visits' && ('engineerId' in p || 'supportId' in p)) row.crew = await loadCrew(db, row.id);
      },
      add: (c) => { changes.push(c); },
    };
    const result = await fn(ctx);

    Object.assign(ctx, await loadChildren(db, ticketId));
    const next = (await one(db, 'select onsite_confirm_required from sites where id = $1', [ticket.siteId]))!;
    const status = deriveStatus(ticket as any, ctx.visits as any, ctx.parts as any, next.onsiteConfirmRequired);
    if (status !== ticket.status) {
      changes.push({ field: 'status', from: ticket.status, to: status });
      patch.status = status;
      patch.statusSince = new Date();
    }
    const version = ticket.version + 1;
    await update(db, 'tickets', ticketId, { ...patch, version, updatedAt: new Date() });
    await insert(db, 'audit_log', { ticketId, ticketVersion: version, userId: user.id, apiKeyId: user.via?.keyId, action, note: auditNote, changes: JSON.stringify(changes) });
    await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'ticket', id: ticketId })]);
    return result;
  });
}

export const requireOpen = (t: Row) => {
  if (t.closedAt) throw conflict('closed', '工单已经结单，需要先重新打开');
  if (t.cancelledAt) throw conflict('cancelled', '工单已经取消');
};

// ---------- 建单 ----------

export interface SelectedSlaPolicy {
  slaPolicyId: number | null;
  slaSource: SlaSource;
  policy: SlaPolicy | null;
}

export interface ResolvedSla {
  slaPolicyId: number | null;
  slaSource: SlaSource;
  slaDueAt: Date | null;
  slaStop: SlaStopAt | null;
  slaRiskHours: number | null;
}

/**
 * 按优先级选择 SLA 规则（建单和重算共用）：
 * 1. 建单人手工选的规则
 * 2. 项目自己的规则
 * 3. 客户在该优先级下的规则
 * 4. 客户的默认规则
 * 5. 没有
 */
export async function selectSlaPolicy(
  db: Db,
  input: { manualPolicyId?: number | null; projectId: number; priority: string },
): Promise<SelectedSlaPolicy> {
  if (input.manualPolicyId) {
    const policy = await one<SlaPolicy & { id: number }>(db, 'select * from sla_policies where id = $1', [input.manualPolicyId]);
    if (!policy) throw badRequest('SLA 规则不存在');
    return { slaPolicyId: policy.id, slaSource: 'manual', policy };
  }
  const project = await one<{ slaPolicyId: number | null; endCustomerId: number | null }>(
    db,
    'select sla_policy_id, end_customer_id from projects where id = $1',
    [input.projectId],
  );
  if (!project) throw badRequest('项目不存在');
  if (project.slaPolicyId) {
    const policy = await one<SlaPolicy & { id: number }>(db, 'select * from sla_policies where id = $1', [project.slaPolicyId]);
    if (!policy) throw badRequest('项目的 SLA 规则不存在');
    return { slaPolicyId: policy.id, slaSource: 'project', policy };
  }
  if (project.endCustomerId) {
    const byPriority = await one<{ slaPolicyId: number }>(
      db,
      'select sla_policy_id from customer_sla where customer_id = $1 and priority = $2',
      [project.endCustomerId, input.priority],
    );
    const hit = byPriority ?? await one<{ slaPolicyId: number }>(
      db,
      'select sla_policy_id from customer_sla where customer_id = $1 and priority is null',
      [project.endCustomerId],
    );
    if (hit) {
      const policy = await one<SlaPolicy & { id: number }>(db, 'select * from sla_policies where id = $1', [hit.slaPolicyId]);
      if (!policy) throw badRequest('客户的 SLA 规则不存在');
      return { slaPolicyId: policy.id, slaSource: 'customer', policy };
    }
  }
  return { slaPolicyId: null, slaSource: 'none', policy: null };
}

export async function resolveSla(
  db: Db,
  input: { manualPolicyId?: number | null; projectId: number; priority: string; reportedAt: Date; siteId: number },
): Promise<ResolvedSla> {
  const chosen = await selectSlaPolicy(db, input);
  const site = await one<{ country: string; timezone: string }>(db, 'select country, timezone from sites where id = $1', [input.siteId]);
  if (!site) throw badRequest('机房不存在');
  if (!chosen.policy || chosen.policy.kind === 'none') {
    return {
      slaPolicyId: chosen.slaPolicyId,
      slaSource: chosen.slaSource,
      slaDueAt: null,
      slaStop: null,
      slaRiskHours: null,
    };
  }
  const days = await many<{ day: string }>(db, 'select day from holidays where country = $1', [site.country]);
  const slaDueAt = computeDue(chosen.policy, input.reportedAt, site.timezone, new Set(days.map((d) => d.day)));
  return {
    slaPolicyId: chosen.slaPolicyId,
    slaSource: chosen.slaSource,
    slaDueAt,
    slaStop: chosen.policy.stopAt ?? null,
    slaRiskHours: chosen.policy.riskHours ?? null,
  };
}

/** 一次取连续的多个单号。计数行会锁到事务结束，批量写入时要最后才取，免得挡住别人建单。 */
export async function nextNumbers(db: Db, count: number): Promise<string[]> {
  if (count < 1) return [];
  const day = DateTime.now().setZone(config.timezone).toISODate()!;
  const row = await one<{ n: number }>(db,
    `insert into ticket_counters (day, n) values ($1, $2) on conflict (day) do update set n = ticket_counters.n + $2 returning n`, [day, count]);
  return Array.from({ length: count }, (_, i) => `WO${day.replaceAll('-', '')}-${String(row!.n - count + 1 + i).padStart(3, '0')}`);
}
export const nextNumber = async (db: Db): Promise<string> => (await nextNumbers(db, 1))[0];

export const normalizeSr = (sr: string) => sr.trim().replace(/\s+/g, ' ');

export async function findBySr(db: Db, sr: string): Promise<Row | undefined> {
  return one(db, `select id, number, sr, title, status from tickets where upper(sr) = upper($1) and cancelled_at is null`, [normalizeSr(sr)]);
}

export async function createTicket(user: User, input: Row): Promise<{ id: number; number: string }> {
  try {
    return await tx(async (db) => {
      const project = await one(db, 'select * from projects where id = $1 and active', [input.projectId]);
      if (!project) throw badRequest('项目不存在或已停用');
      if (input.reportedAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('报修时间不能晚于现在');
      const vendor = await loadVendorConfig(db, project.vendor);
      const extraRes = validateAndMergeExtra({
        defs: vendor.extraFields,
        stage: 'create',
        current: {},
        incoming: input.extra,
        checkRequired: true,
      });
      const sla = await resolveSla(db, {
        manualPolicyId: input.slaPolicyId ?? null,
        projectId: input.projectId,
        priority: input.priority ?? 'P3',
        reportedAt: input.reportedAt,
        siteId: input.siteId,
      });
      const { parts = [], extra: _extra, ...fields } = input;
      const blocked = parts.length > 0;
      const t = await insert(db, 'tickets', {
        ...fields, sr: normalizeSr(input.sr), number: await nextNumber(db),
        extra: JSON.stringify(extraRes.merged),
        slaPolicyId: sla.slaPolicyId,
        slaSource: sla.slaSource,
        slaDueAt: sla.slaDueAt,
        slaStop: sla.slaStop,
        slaRiskHours: sla.slaRiskHours,
        tamId: input.tamId ?? project.tamId ?? (user.roles.includes('tam') ? user.id : null),
        status: blocked ? 'waiting_parts' : 'new', createdBy: user.id,
      });
      for (const p of parts) await insert(db, 'parts', { ...partRow(p), ticketId: t.id, requestedBy: user.id });
      await insert(db, 'audit_log', { ticketId: t.id, ticketVersion: 1, userId: user.id, apiKeyId: user.via?.keyId, action: '建单' });
      await notify(db, [t.tamId], t.id, `新工单 ${t.number}：${t.title}`, user.id);
      if (blocked) await notify(db, await roleIds(db, 'keeper'), t.id, `${t.number} 需要确认 ${parts.length} 项备件`, user.id);
      await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'ticket', id: t.id })]);
      return { id: t.id, number: t.number };
    });
  } catch (err: any) {
    if (err.code === '23505' && err.constraint === 'tickets_sr_key') {
      const existing = await findBySr(pool, input.sr);
      throw conflict('duplicate_sr', `厂商工单号 ${input.sr} 已经有工单 ${existing?.number ?? ''}`, { ticket: existing });
    }
    if (err.code === '23503') throw badRequest('选择的机房、人员或 SLA 规则不存在');
    throw err;
  }
}

// ---------- 编辑 ----------

const SLA_FIELDS = ['reportedAt', 'slaPolicyId', 'slaDueAt', 'slaExempt', 'exemptReason'];

/**
 * 编辑字段。别人在你打开页面之后改过别的字段，两边的修改都保留；
 * 改到同一个字段时返回 409，由用户自己决定用哪一个。
 */
export async function editTicket(user: User, id: number, version: number, patch: Row, reason?: string | null): Promise<void> {
  if (!can(user, 'edit')) throw forbidden();
  const touchesSla = SLA_FIELDS.some((f) => patch[f] !== undefined);
  if (touchesSla && !can(user, 'editSla')) throw forbidden('只有 TAM 和管理员能修改报修时间、SLA 和豁免');
  try {
    await mutate(user, id, touchesSla ? '修改 SLA' : '编辑工单', async (ctx) => {
      const { db, ticket } = ctx;
      if (ticket.cancelledAt) throw conflict('cancelled', '工单已经取消');
      const { extra: incomingExtra, ...regularPatch } = patch;
      const currentExtra: Record<string, unknown> = ticket.extra && typeof ticket.extra === 'object' ? ticket.extra : {};
      const normExtraVal = (val: unknown): string | null =>
        val === null || val === undefined ? null : typeof val === 'string' ? (val.trim() || null) : String(val);

      if (version < ticket.version) {
        const rows = await many(db,
          `select a.changes, u.name from audit_log a left join users u on u.id = a.user_id where a.ticket_id = $1 and a.ticket_version > $2 order by a.id`, [id, version]);
        const clash = new Map<string, { field: string; label?: string; by: string; current: unknown }>();
        for (const r of rows) for (const c of r.changes as Change[]) {
          if (c.field.startsWith('extra.')) {
            const key = c.field.slice(6);
            if (incomingExtra && Object.prototype.hasOwnProperty.call(incomingExtra, key)) {
              const cur = normExtraVal(currentExtra[key]);
              if (normExtraVal(incomingExtra[key]) !== cur) {
                clash.set(c.field, { field: c.field, label: c.label ?? key, by: r.name ?? '系统', current: cur });
              }
            }
            continue;
          }
          if (regularPatch[c.field] !== undefined && !same(regularPatch[c.field], ticket[c.field])) {
            clash.set(c.field, { field: c.field, by: r.name ?? '系统', current: ticket[c.field] });
          }
        }
        if (clash.size) throw conflict('edit_conflict', '你编辑期间，别人改了同样的内容', { fields: [...clash.values()], version: ticket.version });
      }
      if (regularPatch.sr !== undefined) regularPatch.sr = normalizeSr(regularPatch.sr);
      const changed = diff(ticket, regularPatch).map((c) => c.field);
      let extraRes: { merged: Record<string, string>; changes: ExtraChange[] } | null = null;
      if (incomingExtra !== undefined) {
        const targetProjectId = regularPatch.projectId ?? ticket.projectId;
        const proj = await one<{ vendor: string }>(db, 'select vendor from projects where id = $1', [targetProjectId]);
        if (!proj) throw badRequest('项目不存在');
        const vendor = await loadVendorConfig(db, proj.vendor);
        extraRes = validateAndMergeExtra({
          defs: vendor.extraFields,
          stage: 'create',
          current: currentExtra,
          incoming: incomingExtra,
          checkRequired: true,
        });
      }
      if (!changed.length && !extraRes?.changes.length) return;
      if (changed.includes('priority') && !can(user, 'editSla')) throw forbidden('修改优先级会影响 SLA，请找 TAM 处理');
      if (changed.some((f) => ['reportedAt', 'slaPolicyId', 'slaDueAt'].includes(f)) && !reason) {
        throw badRequest('修改报修时间或 SLA 需要写明原因');
      }
      if (regularPatch.slaExempt && !(regularPatch.exemptReason ?? ticket.exemptReason)) throw badRequest('超时豁免需要写明原因');
      if (regularPatch.reportedAt && regularPatch.reportedAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('报修时间不能晚于现在');
      const picked = changed.includes('slaPolicyId');
      // 清空截止时间，就是不要手工填的，回到按规则算
      const cleared = changed.includes('slaDueAt') && !regularPatch.slaDueAt;
      const typed = changed.includes('slaDueAt') && !cleared;
      if (cleared) delete regularPatch.slaDueAt;
      // 截止时间是手工填写的，或者是从旧系统导入的合同时间（没有规则却有截止时间），只有改选规则或清空它时才重算
      const fixedDue = !!ticket.slaDueAt && (ticket.slaDueFixed || !ticket.slaPolicyId) && !picked && !cleared;
      const recompute = cleared || (!fixedDue && changed.some((f) => ['reportedAt', 'siteId', 'projectId', 'priority', 'slaPolicyId'].includes(f)));
      // 选了具体规则就是手工指定；清空则回到按项目和客户自动选
      const manualPolicyId = picked ? regularPatch.slaPolicyId : ticket.slaSource === 'manual' ? ticket.slaPolicyId : null;
      const { slaPolicyId: _picked, ...rest } = regularPatch;
      if (Object.keys(rest).length) ctx.set(rest);
      if (extraRes && extraRes.changes.length) {
        ctx.setSilent({ extra: JSON.stringify(extraRes.merged) });
        ticket.extra = extraRes.merged;
        for (const c of extraRes.changes) {
          ctx.add({ field: `extra.${c.key}`, label: c.label, from: c.from, to: c.to });
        }
      }
      if (recompute) {
        const { slaDueAt, ...sla } = await resolveSla(db, {
          manualPolicyId, projectId: ticket.projectId, priority: ticket.priority, reportedAt: ticket.reportedAt, siteId: ticket.siteId,
        });
        ctx.set(regularPatch.slaDueAt === undefined ? { ...sla, slaDueAt } : sla);
      }
      if (typed) ctx.setSilent({ slaDueFixed: true });
      else if (recompute && regularPatch.slaDueAt === undefined) ctx.setSilent({ slaDueFixed: false });
      if (changed.includes('slaDueAt') || (recompute && regularPatch.slaDueAt === undefined)) ctx.set({ slaAlerted: null });
      const people = ['tamId', 'l2Id'].filter((f) => changed.includes(f)).map((f) => ticket[f]);
      await notify(db, people, id, `${ticket.number} 已指派给你跟进：${ticket.title}`, user.id);
    }, reason);
  } catch (err: any) {
    if (err.code === '23505' && err.constraint === 'tickets_sr_key') {
      const existing = await findBySr(pool, patch.sr);
      throw conflict('duplicate_sr', `厂商工单号 ${patch.sr} 已经有工单 ${existing?.number ?? ''}`, { ticket: existing });
    }
    if (err.code === '23503') throw badRequest('选择的项目、机房或人员不存在');
    throw err;
  }
}

/** 写一条处理记录。只追加，不会互相覆盖，也不影响工单版本号 */
export async function addComment(user: User, ticketId: number, body: string): Promise<{ id: number }> {
  const ok = await one(pool, `select 1 from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [ticketId, user.id]);
  if (!ok) throw forbidden('没有权限查看这张工单');
  const c = await insert(pool, 'comments', { ticketId, userId: user.id, apiKeyId: user.via?.keyId, body });
  await pool.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'ticket', id: ticketId })]);
  return { id: c.id };
}

/** 离场后改坏件去向：库管、TAM、二线，以及去过现场的工程师 */
export const canChangeBad = (user: User, visits: Row[]) =>
  can(user, 'handlePart') || can(user, 'edit') || visits.some((v) => v.status !== 'cancelled' && isOnVisit(user, v));

// ---------- 详情 ----------

export async function getTicket(user: User, id: number): Promise<Row> {
  const t = await one(pool, `
    select t.*, p.name project_name, p.code project_code, p.vendor, p.end_customer_id, ec.name end_customer, p.bad_part_return, p.bad_disk_stays,
      s.name site_name, s.code site_code, s.country, s.address site_address, s.contact site_contact, s.timezone site_timezone,
      s.onsite_confirm_required, s.worker_channel, s.worker_contact,
      pol.code sla_code, tam.name tam_name, l2.name l2_name, fu.name follow_up_name, cb.name created_by_name, cl.name closed_by_name
    from tickets t join projects p on p.id = t.project_id join sites s on s.id = t.site_id
      left join end_customers ec on ec.id = p.end_customer_id
      left join sla_policies pol on pol.id = t.sla_policy_id
      left join users tam on tam.id = t.tam_id left join users l2 on l2.id = t.l2_id
      left join users fu on fu.id = t.follow_up_id left join users cb on cb.id = t.created_by left join users cl on cl.id = t.closed_by
    where t.id = $1 and ${visibleSql(user, '$2')} and $2::int is not null`, [id, user.id]);
  if (!t) throw notFound();
  const [visits, parts, closures, attachments, comments, history, related, vendorConfig] = await Promise.all([
    many(pool, `select v.*, ${crewSql('v')} crew, e.name engineer_name, e.phone engineer_phone, su.name support_name, r.name reviewed_by_name
      from visits v left join users e on e.id = v.engineer_id left join users su on su.id = v.support_id left join users r on r.id = v.reviewed_by
      where v.ticket_id = $1 order by v.seq`, [id]),
    many(pool, `select p.*, r.name requested_by_name, coalesce(k.name, p.picked_by_external) picked_by_name, si.warehouse, b.number batch_number, b.status batch_status from parts p
      left join users r on r.id = p.requested_by left join users k on k.id = p.picked_by left join stock_items si on si.id = p.stock_item_id
      left join return_items ri on ri.part_id = p.id and ri.live left join return_batches b on b.id = ri.batch_id
      where p.ticket_id = $1 order by p.id`, [id]),
    many(pool, `select c.*, u.name updated_by_name from closures c left join users u on u.id = c.updated_by where c.ticket_id = $1 order by c.id`, [id]),
    many(pool, `select a.id, a.visit_id, a.kind, a.filename, a.mime, a.size, a.created_at, u.name uploaded_by_name
      from attachments a left join users u on u.id = a.uploaded_by where a.ticket_id = $1 order by a.id`, [id]),
    many(pool, `select c.id, case when c.withdrawn_at is null then c.body end body, c.created_at, c.edited_at, c.withdrawn_at, c.user_id, u.name user_name, u.roles user_roles, k.name via
      from comments c left join users u on u.id = c.user_id left join api_keys k on k.id = c.api_key_id where c.ticket_id = $1 order by c.id`, [id]),
    many(pool, `select a.id, a.action, a.note, a.changes, a.created_at, a.ticket_version, u.name user_name, k.name via
      from audit_log a left join users u on u.id = a.user_id left join api_keys k on k.id = a.api_key_id where a.ticket_id = $1 order by a.id desc limit 300`, [id]),
    t.deviceSn
      ? many(pool, `select t.id, t.number, t.sr, t.title, t.status, t.reported_at from tickets t
          where upper(t.device_sn) = upper($1) and t.id <> $2 and ${visibleSql(user, '$3')} and $3::int is not null
          order by t.reported_at desc limit 10`, [t.deviceSn, id, user.id])
      : [],
    loadVendorConfig(pool, t.vendor),
  ]);
  const state = slaState(t as any);
  const late = state === 'overdue' || state === 'missed';
  const status = t.status as TicketStatus;
  const cur = currentVisit(visits as any) as Row | undefined;
  for (const v of visits) {
    if (v.status !== 'finished') continue;
    const photos = attachments.filter((a) => a.visitId === v.id);
    v.checks = reviewChecks(v as any, v === cur ? (parts as any) : [], photos as { kind: string }[], vendorConfig);
  }
  let slaSourceLabel = '无';
  if (t.slaSource === 'manual') slaSourceLabel = '手工指定';
  else if (t.slaSource === 'project') slaSourceLabel = '按项目规则';
  else if (t.slaSource === 'customer') {
    if (t.endCustomerId && t.slaPolicyId) {
      const rules = await many<{ priority: string | null; slaPolicyId: number }>(
        pool,
        'select priority, sla_policy_id from customer_sla where customer_id = $1 and (priority = $2 or priority is null)',
        [t.endCustomerId, t.priority],
      );
      if (rules.some((r) => r.priority === t.priority && r.slaPolicyId === t.slaPolicyId)) slaSourceLabel = `按客户 ${t.priority} 规则`;
      else if (rules.some((r) => r.priority === null && r.slaPolicyId === t.slaPolicyId)) slaSourceLabel = '按客户默认规则';
      else slaSourceLabel = '按客户规则';
    } else {
      slaSourceLabel = '按客户规则';
    }
  }
  const open = !t.closedAt && !t.cancelledAt;
  const own = !!cur && isOnVisit(user, cur);
  return {
    ...t, slaSourceLabel, slaState: state, slaStopAt: slaStopTime(t as any), waitingOn: WAITING_ON[status],
    vendorConfig, srLabel: vendorConfig.srLabel,
    steps: steps(t as any, status, visits as any, parts as any, vendorConfig),
    blockers: open ? closeBlockers(t as any, visits as any, parts as any, closures as any, late) : [],
    visits, parts, closures, attachments, comments, history, related,
    allowed: {
      edit: !t.cancelledAt && can(user, 'edit'),
      editSla: !t.cancelledAt && can(user, 'editSla'),
      schedule: open && !t.closeRequestedAt && can(user, 'schedule'),
      requestPart: open && can(user, 'requestPart'),
      handlePart: can(user, 'handlePart'),
      pickPart: own || can(user, 'handlePart'),
      changeBad: canChangeBad(user, visits),
      field: open && (own || can(user, 'field')),
      review: open && can(user, 'review'),
      resolveRemote: open && !t.closeRequestedAt && can(user, 'resolveRemote'),
      customerClose: open && !!t.closeRequestedAt && can(user, 'customerClose'),
      close: open && !!t.closeRequestedAt && can(user, 'close'),
      reopen: (!!t.closedAt || !!t.closeRequestedAt) && !t.cancelledAt && can(user, 'reopen'),
      cancel: open && can(user, 'cancel'),
      stuck: open && can(user, 'stuck'),
    },
  };
}

export { STATUS_LABEL };
