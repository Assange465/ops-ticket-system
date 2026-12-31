import { DateTime } from 'luxon';
import { config } from './config.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { can, visibleSql, type User } from './permissions.ts';
import { notify, roleIds } from './notify.ts';
import { computeDue, slaState, slaStopTime, type SlaPolicy } from './sla.ts';
import {
  closeBlockers, currentVisit, deriveStatus, reviewChecks, steps, STATUS_LABEL, WAITING_ON, type TicketStatus,
} from './workflow.ts';

export interface Change { field: string; from: unknown; to: unknown }

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export function diff(before: Row, patch: Row): Change[] {
  return Object.keys(patch).filter((k) => patch[k] !== undefined && !same(before[k], patch[k]))
    .map((k) => ({ field: k, from: before[k] ?? null, to: patch[k] ?? null }));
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
  /** 修改上门、备件等子记录，并记入变更历史 */
  setChild(table: 'visits' | 'parts' | 'closures', row: Row, patch: Row, label: string): Promise<void>;
  add(change: Change): void;
}

async function loadChildren(db: Db, ticketId: number) {
  return {
    visits: await many(db, 'select * from visits where ticket_id = $1 order by seq', [ticketId]),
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
    const ctx: Ctx = {
      db, user, ticket, site, ...(await loadChildren(db, ticketId)),
      set(p) {
        changes.push(...diff(ticket, p));
        Object.assign(patch, p);
        Object.assign(ticket, p);
      },
      async setChild(table, row, p, label) {
        for (const c of diff(row, p)) changes.push({ ...c, field: `${label}.${c.field}` });
        Object.assign(row, await update(db, table, row.id, p));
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
    await insert(db, 'audit_log', { ticketId, ticketVersion: version, userId: user.id, action, note: note || null, changes: JSON.stringify(changes) });
    await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'ticket', id: ticketId })]);
    return result;
  });
}

export const requireOpen = (t: Row) => {
  if (t.closedAt) throw conflict('closed', '工单已经结单，需要先重新打开');
  if (t.cancelledAt) throw conflict('cancelled', '工单已经取消');
};

// ---------- 建单 ----------

export async function resolveDue(db: Db, policyId: number | null | undefined, reportedAt: Date, siteId: number): Promise<Date | null> {
  if (!policyId) return null;
  const policy = await one<SlaPolicy>(db, 'select * from sla_policies where id = $1', [policyId]);
  const site = await one(db, 'select country, timezone from sites where id = $1', [siteId]);
  if (!policy || !site) throw badRequest('SLA 规则或机房不存在');
  const days = await many<{ day: string }>(db, 'select day from holidays where country = $1', [site.country]);
  return computeDue(policy, reportedAt, site.timezone, new Set(days.map((d) => d.day)));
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
      const slaPolicyId = input.slaPolicyId ?? project.slaPolicyId;
      const { parts = [], ...fields } = input;
      const blocked = parts.length > 0;
      const t = await insert(db, 'tickets', {
        ...fields, sr: normalizeSr(input.sr), number: await nextNumber(db), slaPolicyId,
        slaDueAt: await resolveDue(db, slaPolicyId, input.reportedAt, input.siteId),
        tamId: input.tamId ?? project.tamId ?? (user.roles.includes('tam') ? user.id : null),
        status: blocked ? 'waiting_parts' : 'new', createdBy: user.id,
      });
      for (const p of parts) await insert(db, 'parts', { ...p, ticketId: t.id, requestedBy: user.id });
      await insert(db, 'audit_log', { ticketId: t.id, ticketVersion: 1, userId: user.id, action: '建单' });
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
      if (version < ticket.version) {
        const rows = await many(db,
          `select a.changes, u.name from audit_log a left join users u on u.id = a.user_id where a.ticket_id = $1 and a.ticket_version > $2 order by a.id`, [id, version]);
        const clash = new Map<string, { field: string; by: string; current: unknown }>();
        for (const r of rows) for (const c of r.changes as Change[]) {
          if (patch[c.field] !== undefined && !same(patch[c.field], ticket[c.field])) {
            clash.set(c.field, { field: c.field, by: r.name ?? '系统', current: ticket[c.field] });
          }
        }
        if (clash.size) throw conflict('edit_conflict', '你编辑期间，别人改了同样的内容', { fields: [...clash.values()], version: ticket.version });
      }
      if (patch.sr !== undefined) patch.sr = normalizeSr(patch.sr);
      const changed = diff(ticket, patch).map((c) => c.field);
      if (!changed.length) return;
      if (changed.some((f) => ['reportedAt', 'slaPolicyId', 'slaDueAt'].includes(f)) && !reason) {
        throw badRequest('修改报修时间或 SLA 需要写明原因');
      }
      if (patch.slaExempt && !(patch.exemptReason ?? ticket.exemptReason)) throw badRequest('超时豁免需要写明原因');
      if (patch.reportedAt && patch.reportedAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('报修时间不能晚于现在');
      const recompute = patch.slaDueAt === undefined && changed.some((f) => ['reportedAt', 'slaPolicyId', 'siteId'].includes(f));
      ctx.set(patch);
      if (recompute) ctx.set({ slaDueAt: await resolveDue(db, ticket.slaPolicyId, ticket.reportedAt, ticket.siteId) });
      if (changed.includes('slaDueAt') || recompute) ctx.set({ slaAlerted: null });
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

// ---------- 详情 ----------

export async function getTicket(user: User, id: number): Promise<Row> {
  const t = await one(pool, `
    select t.*, p.name project_name, p.code project_code, p.vendor, p.end_customer, p.bad_part_return,
      s.name site_name, s.code site_code, s.country, s.address site_address, s.contact site_contact, s.timezone site_timezone,
      s.onsite_confirm_required, s.worker_channel, s.worker_contact,
      pol.code sla_code, tam.name tam_name, l2.name l2_name, fu.name follow_up_name, cb.name created_by_name, cl.name closed_by_name
    from tickets t join projects p on p.id = t.project_id join sites s on s.id = t.site_id
      left join sla_policies pol on pol.id = t.sla_policy_id
      left join users tam on tam.id = t.tam_id left join users l2 on l2.id = t.l2_id
      left join users fu on fu.id = t.follow_up_id left join users cb on cb.id = t.created_by left join users cl on cl.id = t.closed_by
    where t.id = $1 and ${visibleSql(user, '$2')} and $2::int is not null`, [id, user.id]);
  if (!t) throw notFound();
  const [visits, parts, closures, attachments, comments, history, related] = await Promise.all([
    many(pool, `select v.*, e.name engineer_name, e.phone engineer_phone, su.name support_name, r.name reviewed_by_name
      from visits v left join users e on e.id = v.engineer_id left join users su on su.id = v.support_id left join users r on r.id = v.reviewed_by
      where v.ticket_id = $1 order by v.seq`, [id]),
    many(pool, `select p.*, r.name requested_by_name, k.name picked_by_name, si.warehouse from parts p
      left join users r on r.id = p.requested_by left join users k on k.id = p.picked_by left join stock_items si on si.id = p.stock_item_id
      where p.ticket_id = $1 order by p.id`, [id]),
    many(pool, `select c.*, u.name updated_by_name from closures c left join users u on u.id = c.updated_by where c.ticket_id = $1 order by c.id`, [id]),
    many(pool, `select a.id, a.visit_id, a.kind, a.filename, a.mime, a.size, a.created_at, u.name uploaded_by_name
      from attachments a left join users u on u.id = a.uploaded_by where a.ticket_id = $1 order by a.id`, [id]),
    many(pool, `select c.id, c.body, c.created_at, c.user_id, u.name user_name, u.roles user_roles
      from comments c left join users u on u.id = c.user_id where c.ticket_id = $1 order by c.id`, [id]),
    many(pool, `select a.id, a.action, a.note, a.changes, a.created_at, a.ticket_version, u.name user_name
      from audit_log a left join users u on u.id = a.user_id where a.ticket_id = $1 order by a.id desc limit 300`, [id]),
    t.deviceSn
      ? many(pool, `select t.id, t.number, t.sr, t.title, t.status, t.reported_at from tickets t
          where upper(t.device_sn) = upper($1) and t.id <> $2 and ${visibleSql(user, '$3')} and $3::int is not null
          order by t.reported_at desc limit 10`, [t.deviceSn, id, user.id])
      : [],
  ]);
  const state = slaState(t as any);
  const late = state === 'overdue' || state === 'missed';
  const status = t.status as TicketStatus;
  const cur = currentVisit(visits as any) as Row | undefined;
  for (const v of visits) {
    if (v.status !== 'finished') continue;
    const photos = attachments.filter((a) => a.visitId === v.id).length;
    v.checks = reviewChecks(v as any, v === cur ? (parts as any) : [], photos);
  }
  const open = !t.closedAt && !t.cancelledAt;
  const own = !!cur && (cur.engineerId === user.id || cur.supportId === user.id);
  return {
    ...t, slaState: state, slaStopAt: slaStopTime(t as any), waitingOn: WAITING_ON[status],
    steps: steps(t as any, status, visits as any, parts as any),
    blockers: open ? closeBlockers(t as any, visits as any, parts as any, closures as any, late) : [],
    visits, parts, closures, attachments, comments, history, related,
    allowed: {
      edit: !t.cancelledAt && can(user, 'edit'),
      editSla: !t.cancelledAt && can(user, 'editSla'),
      schedule: open && !t.closeRequestedAt && can(user, 'schedule'),
      requestPart: open && can(user, 'requestPart'),
      handlePart: can(user, 'handlePart'),
      pickPart: own || can(user, 'handlePart'),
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
