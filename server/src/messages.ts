import { DateTime } from 'luxon';
import {
  compareSpecificity,
  loadSitesMap,
  matchesScope,
  validateScopeRefs,
  type ScopeSpec,
  type ScopeTarget,
} from './contacts.ts';
import { insert, many, one, pool, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { visibleSql, type User } from './permissions.ts';

export const TEMPLATE_PURPOSES = [
  '派单同步',
  '入室人员',
  '备件领取',
  '现场日报',
  '结单信息',
  '其他',
] as const;
export type TemplatePurpose = (typeof TEMPLATE_PURPOSES)[number];

export interface TemplateVariableMeta {
  name: string;
  aliases?: string[];
  sensitive: boolean;
  description: string;
}

export const TEMPLATE_VARIABLES: TemplateVariableMeta[] = [
  { name: '工单编号', sensitive: false, description: '系统工单编号，例如 WO20261231-001' },
  { name: 'SR', sensitive: true, description: '厂商工单号（敏感）' },
  { name: '标题', sensitive: false, description: '工单标题' },
  { name: '厂商', sensitive: false, description: '项目所属厂商' },
  { name: '项目', sensitive: false, description: '项目名称' },
  { name: '最终客户', sensitive: true, description: '最终客户名称（敏感）' },
  { name: '国家', sensitive: false, description: '机房所在国家' },
  { name: '机房', sensitive: false, description: '机房名称' },
  { name: '机房地址', sensitive: false, description: '机房详细地址' },
  { name: '位置', sensitive: false, description: '房间、机柜、U 位组合' },
  { name: '设备型号', sensitive: false, description: '故障设备型号' },
  { name: '设备 SN', aliases: ['设备SN'], sensitive: true, description: '故障设备序列号（敏感）' },
  { name: '故障类型', sensitive: false, description: '故障类型标签' },
  { name: '故障情况', sensitive: false, description: '上门发现的故障情况，未上门时取工单描述' },
  { name: '解决方案', sensitive: false, description: '上门处理过程，未填写时取工单解决方案' },
  { name: '下步计划', sensitive: false, description: '上门记录里的下步计划' },
  { name: '预约时间', sensitive: false, description: '预约上门时间（按机房时区并写明时区）' },
  { name: '到场时间', sensitive: false, description: '工程师到场时间（按机房时区并写明时区）' },
  { name: '离场时间', sensitive: false, description: '工程师离场时间（按机房时区并写明时区）' },
  { name: '工程师', sensitive: true, description: '上门工程师与现场支持姓名（敏感）' },
  { name: '外部人员', sensitive: true, description: '外部随行人员姓名（敏感）' },
  { name: '备件', sensitive: true, description: '备件明细（名称、PN；关闭敏感时隐藏新件 SN、坏件 SN、取件人）' },
  { name: 'SLA 截止时间', aliases: ['SLA截止时间'], sensitive: false, description: 'SLA 截止时间（按机房时区并写明时区）' },
  { name: '处理结果', sensitive: false, description: '已修好、需要再次上门或远程已解决' },
  { name: '今天的日期', sensitive: false, description: '按机房时区计算的当天日期' },
];

const CANONICAL_VAR = new Map<string, string>();
for (const v of TEMPLATE_VARIABLES) {
  CANONICAL_VAR.set(v.name, v.name);
  for (const alias of v.aliases ?? []) CANONICAL_VAR.set(alias, v.name);
}

const CUSTOM_VAR_RE = /^自定义\.([\w\u4e00-\u9fa5.-]+)$/;

export function canonicalizeVarName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const known = CANONICAL_VAR.get(trimmed);
  if (known) return known;
  if (CUSTOM_VAR_RE.test(trimmed)) return trimmed;
  return null;
}

// ---------- 轻量单遍模板解析与渲染器（不执行任何代码，不做二次替换） ----------

type TemplateNode =
  | { type: 'text'; value: string }
  | { type: 'var'; name: string }
  | { type: 'section'; name: string; children: TemplateNode[] };

interface RawToken {
  type: 'text' | 'var' | 'open' | 'close';
  value: string;
  standalone?: boolean;
}

function tokenizeTemplate(body: string): RawToken[] {
  const tokens: RawToken[] = [];
  let pos = 0;
  while (pos < body.length) {
    const start = body.indexOf('{{', pos);
    if (start === -1) {
      tokens.push({ type: 'text', value: body.slice(pos) });
      break;
    }
    if (start > pos) {
      tokens.push({ type: 'text', value: body.slice(pos, start) });
    }
    const end = body.indexOf('}}', start + 2);
    if (end === -1) {
      throw badRequest('模板里有未闭合的 {{ 标记');
    }
    const inner = body.slice(start + 2, end);
    if (inner.includes('{{') || inner.includes('}}') || inner.includes('\n') || inner.includes('\r')) {
      throw badRequest(`模板占位符格式不正确：{{${inner.slice(0, 40)}}}`);
    }
    const trimmed = inner.trim();
    if (!trimmed) {
      throw badRequest('模板里有空的变量占位符 {{}}');
    }
    if (trimmed.startsWith('#')) {
      const name = trimmed.slice(1).trim();
      if (!name) throw badRequest('模板里有空的条件块标记 {{#}}');
      tokens.push({ type: 'open', value: name });
    } else if (trimmed.startsWith('/')) {
      const name = trimmed.slice(1).trim();
      if (!name) throw badRequest('模板里有空的条件块结束标记 {{/}}');
      tokens.push({ type: 'close', value: name });
    } else {
      tokens.push({ type: 'var', value: trimmed });
    }
    pos = end + 2;
  }

  // 独占一行的 {{#...}} / {{/...}} 去掉该行缩进和紧跟的换行，避免条件块留下空行
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.type !== 'open' && tok.type !== 'close') continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;

    const prevLineStart = !prev || (prev.type === 'text' && /(^|\r?\n)[ \t]*$/.test(prev.value));
    const nextLineEnd = !next || (next.type === 'text' && /^[ \t]*(\r?\n|$)/.test(next.value));

    if (prevLineStart && nextLineEnd) {
      // 只有当至少有一侧接换行时才按独占行处理，避免破坏纯单行内容
      const hasNewlineAround =
        (prev?.type === 'text' && /\r?\n[ \t]*$/.test(prev.value)) ||
        (next?.type === 'text' && /^[ \t]*\r?\n/.test(next.value));
      if (hasNewlineAround) {
        if (prev && prev.type === 'text') {
          prev.value = prev.value.replace(/[ \t]+$/, '');
        }
        if (next && next.type === 'text') {
          next.value = next.value.replace(/^[ \t]*\r?\n/, '');
        }
      }
    }
  }

  return tokens;
}

export function parseTemplateBody(body: string): TemplateNode[] {
  if (body.length > 5000) throw badRequest('模板正文最多 5000 字');
  const tokens = tokenizeTemplate(body);
  const root: TemplateNode[] = [];
  const stack: { rawName: string; canonicalName: string; children: TemplateNode[] }[] = [];
  const unknownVars: string[] = [];

  const currentChildren = () => (stack.length > 0 ? stack[stack.length - 1]!.children : root);

  for (const tok of tokens) {
    if (tok.type === 'text') {
      if (tok.value) currentChildren().push({ type: 'text', value: tok.value });
      continue;
    }
    if (tok.type === 'var') {
      const canonical = canonicalizeVarName(tok.value);
      if (!canonical) {
        if (!unknownVars.includes(tok.value)) unknownVars.push(tok.value);
      } else {
        currentChildren().push({ type: 'var', name: canonical });
      }
      continue;
    }
    if (tok.type === 'open') {
      const canonical = canonicalizeVarName(tok.value);
      if (!canonical) {
        if (!unknownVars.includes(tok.value)) unknownVars.push(tok.value);
      }
      stack.push({ rawName: tok.value, canonicalName: canonical ?? tok.value, children: [] });
      continue;
    }
    if (tok.type === 'close') {
      if (stack.length === 0) {
        throw badRequest(`模板里有多余的结束标记 {{/${tok.value}}}`);
      }
      const top = stack.pop()!;
      const closeCanonical = canonicalizeVarName(tok.value) ?? tok.value;
      if (top.canonicalName !== closeCanonical) {
        throw badRequest(`模板条件块没有正确闭合：期望 {{/${top.rawName}}}，实际遇到 {{/${tok.value}}}`);
      }
      currentChildren().push({ type: 'section', name: top.canonicalName, children: top.children });
    }
  }

  if (stack.length > 0) {
    const unclosed = stack.map((s) => `{{#${s.rawName}}}`).join('、');
    throw badRequest(`模板条件块没有闭合：${unclosed}`);
  }
  if (unknownVars.length > 0) {
    throw badRequest(`模板里包含不认识的变量：${unknownVars.join('、')}`, { unknownVariables: unknownVars });
  }
  return root;
}

export function validateTemplateBody(body: string): void {
  parseTemplateBody(body);
}

const isBlank = (v: string | null | undefined): boolean => v == null || v.trim() === '';

function stringifyExtraValue(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val.trim() ? val : null;
  if (typeof val === 'number') return String(val);
  if (typeof val === 'boolean') return val ? '是' : '否';
  if (Array.isArray(val)) {
    const parts = val.map((x) => stringifyExtraValue(x)).filter((x): x is string => x !== null);
    return parts.length ? parts.join('、') : null;
  }
  try {
    const s = JSON.stringify(val);
    return s && s !== '{}' ? s : null;
  } catch {
    return null;
  }
}

export interface RenderContext {
  values: Record<string, string | null | undefined>;
  extra?: Record<string, unknown>;
  /** 不带敏感内容时，把自由填写的文字里出现的 SR、SN、客户名和姓名也换掉 */
  redact?: (text: string) => string;
}

function lookupValue(name: string, ctx: RenderContext): string | null {
  const custom = CUSTOM_VAR_RE.exec(name);
  if (custom) {
    const key = custom[1]!;
    if (!ctx.extra || !Object.prototype.hasOwnProperty.call(ctx.extra, key)) return null;
    const text = stringifyExtraValue(ctx.extra[key]);
    return text && ctx.redact ? ctx.redact(text) : text;
  }
  const v = ctx.values[name];
  if (isBlank(v)) return null;
  return ctx.redact && FREE_TEXT.has(name) ? ctx.redact(v!) : v!;
}

/** 单遍渲染：变量值直接拼接到输出缓冲区，绝不做二次替换 */
export function renderTemplate(body: string, ctx: RenderContext): string {
  const ast = parseTemplateBody(body);
  const out: string[] = [];

  const walk = (nodes: TemplateNode[]) => {
    for (const node of nodes) {
      if (node.type === 'text') {
        out.push(node.value);
      } else if (node.type === 'var') {
        const val = lookupValue(node.name, ctx);
        out.push(val === null ? '未填写' : val);
      } else {
        const val = lookupValue(node.name, ctx);
        if (val !== null) walk(node.children);
      }
    }
  };

  walk(ast);
  return out.join('');
}

// ---------- 上下文构建 ----------

const REDACTED = '（略）';
/** 由人自由填写的内容，里面可能夹着敏感内容 */
const FREE_TEXT = new Set(['标题', '项目', '机房', '机房地址', '位置', '设备型号', '故障类型', '故障情况', '解决方案', '下步计划', '备件']);

export function makeRedact(secrets: (string | null | undefined)[]): (text: string) => string {
  const words = new Set<string>();
  for (const s of secrets) for (const w of (s ?? '').split(/[\r\n、,，;；]+/)) {
    const t = w.trim();
    // 太短的字母或数字会误伤正常内容
    if (t.length >= (/^[\x20-\x7e]+$/.test(t) ? 3 : 2)) words.add(t);
  }
  if (!words.size) return (text) => text;
  const re = new RegExp([...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  return (text) => text.replace(re, REDACTED);
}

function formatSiteTime(v: Date | string | null | undefined, tz: string): string | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  const dt = DateTime.fromJSDate(d, { zone: tz });
  if (!dt.isValid) return DateTime.fromJSDate(d, { zone: 'UTC' }).toFormat("yyyy-MM-dd HH:mm '(UTC)'");
  return `${dt.toFormat('yyyy-MM-dd HH:mm')} (${tz})`;
}

function formatSiteToday(tz: string, now: Date): string {
  const dt = DateTime.fromJSDate(now, { zone: tz });
  if (!dt.isValid) return DateTime.fromJSDate(now, { zone: 'UTC' }).toFormat('yyyy-MM-dd');
  return dt.toFormat('yyyy-MM-dd');
}

function maskSensitive(raw: string | null | undefined, includeSensitive: boolean): string | null {
  if (isBlank(raw)) return null;
  return includeSensitive ? raw! : REDACTED;
}

const oneLine = (v: string) => v.split(/[\r\n]+/).join('、');

function formatPartsText(parts: Row[], includeSensitive: boolean): string | null {
  const activeParts = parts.filter((p) => p.status !== 'cancelled');
  if (!activeParts.length) return null;
  const lines = activeParts.map((p) => {
    const details: string[] = [];
    if (!isBlank(p.pn)) details.push(`PN：${p.pn}`);
    if (!isBlank(p.sn)) details.push(`新件 SN：${includeSensitive ? oneLine(p.sn) : REDACTED}`);
    if (!isBlank(p.badSn)) details.push(`坏件 SN：${includeSensitive ? oneLine(p.badSn) : REDACTED}`);
    if (!isBlank(p.pickedByName)) details.push(`取件人：${includeSensitive ? p.pickedByName : REDACTED}`);
    const qty = p.qty && Number(p.qty) > 1 ? ` × ${p.qty}` : '';
    return details.length ? `- ${p.name}${qty}（${details.join('，')}）` : `- ${p.name}${qty}`;
  });
  return lines.join('\n');
}

function mergeExtra(ticketExtra: unknown, visitExtra: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (ticketExtra && typeof ticketExtra === 'object' && !Array.isArray(ticketExtra)) {
    Object.assign(out, ticketExtra);
  }
  if (visitExtra && typeof visitExtra === 'object' && !Array.isArray(visitExtra)) {
    for (const [k, v] of Object.entries(visitExtra)) {
      if (v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === '')) {
        out[k] = v;
      }
    }
  }
  return out;
}

export function buildRenderContext(
  ticket: Row,
  visit: Row | null,
  parts: Row[],
  includeSensitive: boolean,
  now = new Date(),
): RenderContext {
  const tz = ticket.siteTimezone || 'Asia/Shanghai';
  const position = [
    ticket.room,
    ticket.rack ? `机柜 ${ticket.rack}` : null,
    ticket.uPosition ? `${ticket.uPosition}U` : null,
  ]
    .filter((x) => !isBlank(x))
    .join('，');

  const faultTypes = Array.isArray(ticket.faultTypes) && ticket.faultTypes.length > 0
    ? ticket.faultTypes.join('、')
    : null;

  const findings = !isBlank(visit?.findings)
    ? visit!.findings
    : !isBlank(ticket.description)
      ? ticket.description
      : null;

  const solution = !isBlank(visit?.actionTaken)
    ? visit!.actionTaken
    : !isBlank(ticket.resolution)
      ? ticket.resolution
      : null;

  const engineerRaw = [visit?.engineerName, visit?.supportName].filter((x) => !isBlank(x)).join('、');

  let resultText: string | null = null;
  if (visit?.result === 'fixed') resultText = '已修好';
  else if (visit?.result === 'revisit') resultText = '需要再次上门';
  else if (ticket.remoteResolved) resultText = '远程已解决';

  const values: Record<string, string | null> = {
    工单编号: ticket.number ?? null,
    SR: maskSensitive(ticket.sr, includeSensitive),
    标题: ticket.title ?? null,
    厂商: ticket.vendor ?? null,
    项目: ticket.projectName ?? null,
    最终客户: maskSensitive(ticket.endCustomerName, includeSensitive),
    国家: ticket.country ?? null,
    机房: ticket.siteName ?? null,
    机房地址: ticket.siteAddress ?? null,
    位置: position || null,
    设备型号: ticket.deviceModel ?? null,
    '设备 SN': maskSensitive(ticket.deviceSn, includeSensitive),
    故障类型: faultTypes,
    故障情况: findings,
    解决方案: solution,
    下步计划: !isBlank(visit?.nextPlan) ? visit!.nextPlan : null,
    预约时间: formatSiteTime(visit?.scheduledAt, tz),
    到场时间: formatSiteTime(visit?.arrivedAt, tz),
    离场时间: formatSiteTime(visit?.leftAt, tz),
    工程师: maskSensitive(engineerRaw || null, includeSensitive),
    外部人员: maskSensitive(visit?.externalPeople, includeSensitive),
    备件: formatPartsText(parts, includeSensitive),
    'SLA 截止时间': formatSiteTime(ticket.slaDueAt, tz),
    处理结果: resultText,
    今天的日期: formatSiteToday(tz, now),
  };

  return {
    values,
    extra: mergeExtra(ticket.ticketExtra, visit?.visitExtra),
    redact: includeSensitive ? undefined : makeRedact([
      ticket.sr, ticket.deviceSn, ticket.endCustomerName, visit?.engineerName, visit?.supportName, visit?.externalPeople,
      ...parts.flatMap((p) => [p.sn, p.badSn, p.pickedByName]),
    ]),
  };
}

// ---------- 模板管理 ----------

const TEMPLATE_SELECT = `
  select mt.*,
         ec.name as end_customer_name,
         cb.name as created_by_name,
         ub.name as updated_by_name
  from message_templates mt
  left join end_customers ec on ec.id = mt.end_customer_id
  left join users cb on cb.id = mt.created_by
  left join users ub on ub.id = mt.updated_by
`;

function formatTemplateRow(r: Row, siteMap: Map<number, { id: number; code: string; name: string; country: string }>) {
  const siteIds: number[] = Array.isArray(r.siteIds) ? r.siteIds : [];
  return {
    id: r.id,
    name: r.name,
    purpose: r.purpose,
    vendor: r.vendor ?? null,
    endCustomerId: r.endCustomerId ?? null,
    endCustomerName: r.endCustomerName ?? null,
    country: r.country ?? null,
    siteIds,
    sites: siteIds.map((id) => siteMap.get(id)).filter((x): x is NonNullable<typeof x> => !!x),
    body: r.body,
    includeSensitive: Boolean(r.includeSensitive),
    active: Boolean(r.active),
    version: r.version,
    createdBy: r.createdBy ?? null,
    createdByName: r.createdByName ?? null,
    updatedBy: r.updatedBy ?? null,
    updatedByName: r.updatedByName ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export async function getTemplateById(db: Db, id: number) {
  const row = await one(db, `${TEMPLATE_SELECT} where mt.id = $1`, [id]);
  if (!row) return null;
  const siteMap = await loadSitesMap(db, [row.siteIds]);
  return formatTemplateRow(row, siteMap);
}

export async function listTemplates(filters: {
  purpose?: string;
  vendor?: string;
  country?: string;
  active?: 'all' | '1' | '0';
  q?: string;
}) {
  const args: unknown[] = [];
  const p = (v: unknown) => `$${args.push(v)}`;
  const where: string[] = ['true'];

  if (filters.purpose) where.push(`mt.purpose = ${p(filters.purpose)}`);
  if (filters.vendor) where.push(`lower(trim(mt.vendor)) = lower(trim(${p(filters.vendor)}))`);
  if (filters.country) where.push(`lower(trim(mt.country)) = lower(trim(${p(filters.country)}))`);
  if (filters.active === '1') where.push('mt.active = true');
  else if (filters.active === '0') where.push('mt.active = false');
  if (filters.q) {
    const like = p('%' + filters.q.replace(/[\\%_]/g, '\\$&') + '%');
    where.push(`(mt.name ilike ${like} or mt.body ilike ${like})`);
  }

  const rows = await many(
    pool,
    `${TEMPLATE_SELECT} where ${where.join(' and ')} order by mt.active desc, mt.purpose, mt.id asc`,
    args,
  );
  const siteMap = await loadSitesMap(pool, rows.map((r) => r.siteIds));
  return {
    rows: rows.map((r) => formatTemplateRow(r, siteMap)),
    purposes: TEMPLATE_PURPOSES,
    variables: TEMPLATE_VARIABLES,
  };
}

export async function createTemplate(user: User, input: Row) {
  validateTemplateBody(input.body);
  await validateScopeRefs(pool, {
    endCustomerId: input.endCustomerId ?? null,
    siteIds: input.siteIds ?? [],
  });
  const row = await insert<{ id: number }>(pool, 'message_templates', {
    name: input.name,
    purpose: input.purpose,
    vendor: input.vendor ?? null,
    endCustomerId: input.endCustomerId ?? null,
    country: input.country ?? null,
    siteIds: input.siteIds ?? [],
    body: input.body,
    includeSensitive: input.includeSensitive ?? false,
    active: input.active ?? true,
    createdBy: user.id,
    updatedBy: user.id,
  });
  return (await getTemplateById(pool, row.id))!;
}

export async function updateTemplate(user: User, id: number, patch: Row) {
  const existing = await one(pool, 'select * from message_templates where id = $1', [id]);
  if (!existing) throw notFound('找不到这个消息模板');

  if (patch.version !== undefined && patch.version !== existing.version) {
    throw conflict('version_conflict', '模板已经被其他人修改过，请刷新后再保存', { version: existing.version });
  }
  if (patch.body !== undefined) {
    validateTemplateBody(patch.body);
  }
  await validateScopeRefs(pool, {
    endCustomerId: patch.endCustomerId !== undefined ? patch.endCustomerId : undefined,
    siteIds: patch.siteIds !== undefined ? patch.siteIds : undefined,
  });

  const { version: expectedVersion, ...fields } = patch;
  const nextVersion = existing.version + 1;
  const updateData: Row = {
    ...fields,
    version: nextVersion,
    updatedBy: user.id,
    updatedAt: new Date(),
  };

  if (expectedVersion !== undefined) {
    const keys = Object.keys(updateData).filter((k) => updateData[k] !== undefined);
    const sets = keys.map((k, i) => `"${k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())}" = $${i + 3}`).join(', ');
    const updated = await one(
      pool,
      `update message_templates set ${sets} where id = $1 and version = $2 returning id`,
      [id, expectedVersion, ...keys.map((k) => updateData[k])],
    );
    if (!updated) {
      const latest = await one<{ version: number }>(pool, 'select version from message_templates where id = $1', [id]);
      throw conflict('version_conflict', '模板已经被其他人修改过，请刷新后再保存', { version: latest?.version });
    }
  } else {
    await update(pool, 'message_templates', id, updateData);
  }

  return (await getTemplateById(pool, id))!;
}

export async function deleteTemplate(id: number) {
  const row = await one(pool, 'delete from message_templates where id = $1 returning id', [id]);
  if (!row) throw notFound('找不到这个消息模板');
  return { ok: true };
}

// ---------- 工单消息生成 ----------

function parseBoolParam(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return undefined;
}

export async function generateTicketMessage(
  user: User,
  ticketId: number,
  opts: { templateId?: number; visitId?: number; includeSensitive?: string },
) {
  const ticket = await one(
    pool,
    `select t.id, t.number, t.sr, t.title, t.description, t.fault_types,
            t.device_sn, t.device_model, t.room, t.rack, t.u_position,
            t.sla_due_at, t.resolution, t.remote_resolved, t.site_id,
            to_jsonb(t)->'extra' as ticket_extra,
            p.name as project_name, p.vendor, p.end_customer_id,
            ec.name as end_customer_name,
            s.name as site_name, s.code as site_code, s.country, s.address as site_address, s.timezone as site_timezone
     from tickets t
     join projects p on p.id = t.project_id
     join sites s on s.id = t.site_id
     left join end_customers ec on ec.id = p.end_customer_id
     where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`,
    [ticketId, user.id],
  );
  if (!ticket) throw notFound();

  let visit: Row | null = null;
  if (opts.visitId !== undefined) {
    const v = await one(
      pool,
      `select v.id, v.seq, v.scheduled_at, v.arrived_at, v.left_at, v.result,
              v.findings, v.action_taken, v.next_plan, v.external_people, v.status,
              to_jsonb(v)->'extra' as visit_extra,
              e.name as engineer_name, su.name as support_name
       from visits v
       left join users e on e.id = v.engineer_id
       left join users su on su.id = v.support_id
       where v.id = $1 and v.ticket_id = $2`,
      [opts.visitId, ticketId],
    );
    if (!v) throw notFound('找不到对应的上门记录');
    visit = v;
  } else {
    const v = await one(
      pool,
      `select v.id, v.seq, v.scheduled_at, v.arrived_at, v.left_at, v.result,
              v.findings, v.action_taken, v.next_plan, v.external_people, v.status,
              to_jsonb(v)->'extra' as visit_extra,
              e.name as engineer_name, su.name as support_name
       from visits v
       left join users e on e.id = v.engineer_id
       left join users su on su.id = v.support_id
       where v.ticket_id = $1 and v.status <> 'cancelled'
       order by v.seq desc
       limit 1`,
      [ticketId],
    );
    visit = v ?? null;
  }

  const [parts, allActiveTemplates] = await Promise.all([
    many(
      pool,
      `select p.id, p.name, p.pn, p.qty, p.status, p.sn, p.bad_sn, coalesce(k.name, p.picked_by_external) as picked_by_name
       from parts p
       left join users k on k.id = p.picked_by
       where p.ticket_id = $1
       order by p.id asc`,
      [ticketId],
    ),
    many(pool, 'select * from message_templates where active = true order by id asc'),
  ]);

  const target: ScopeTarget = {
    vendor: ticket.vendor ?? null,
    endCustomerId: ticket.endCustomerId ?? null,
    country: ticket.country ?? null,
    siteId: ticket.siteId ?? null,
  };

  const matchedTemplates = allActiveTemplates
    .filter((tpl) => matchesScope(tpl as ScopeSpec, target))
    .sort((a, b) => compareSpecificity(a as ScopeSpec, b as ScopeSpec));
  const matchedIds = new Set(matchedTemplates.map((t) => t.id));
  const otherTemplates = allActiveTemplates.filter((tpl) => !matchedIds.has(tpl.id));

  const templateChoices = [
    ...matchedTemplates.map((t) => ({
      id: t.id,
      name: t.name,
      purpose: t.purpose,
      includeSensitive: Boolean(t.includeSensitive),
      matched: true,
    })),
    ...otherTemplates.map((t) => ({
      id: t.id,
      name: t.name,
      purpose: t.purpose,
      includeSensitive: Boolean(t.includeSensitive),
      matched: false,
    })),
  ];

  let selected: Row | undefined;
  if (opts.templateId !== undefined) {
    selected = await one(pool, 'select * from message_templates where id = $1', [opts.templateId]);
    if (!selected) throw notFound('找不到这个消息模板');
  } else {
    selected = matchedTemplates[0] ?? otherTemplates[0];
  }

  const overrideSensitive = parseBoolParam(opts.includeSensitive);
  const includeSensitive = overrideSensitive !== undefined ? overrideSensitive : Boolean(selected?.includeSensitive ?? false);

  if (!selected) {
    return {
      ticketId: ticket.id,
      visitId: visit?.id ?? null,
      templateId: null,
      templateName: null,
      purpose: null,
      includeSensitive,
      text: '',
      templates: templateChoices,
    };
  }

  const ctx = buildRenderContext(ticket, visit, parts, includeSensitive);
  const text = renderTemplate(selected.body, ctx);

  return {
    ticketId: ticket.id,
    visitId: visit?.id ?? null,
    templateId: selected.id,
    templateName: selected.name,
    purpose: selected.purpose,
    includeSensitive,
    text,
    templates: templateChoices,
  };
}

// ---------- 日报汇总 ----------

const DAILY_LIMIT = 200;
const FALLBACK_DAILY_TEMPLATE =
  '{{工单编号}}｜{{标题}}（到达：{{到场时间}}，结果：{{处理结果}}）{{#故障情况}}\n故障情况：{{故障情况}}{{/故障情况}}{{#解决方案}}\n解决方案：{{解决方案}}{{/解决方案}}{{#下步计划}}\n下步计划：{{下步计划}}{{/下步计划}}';

export async function generateDailyMessages(
  day: string,
  opts: { templateId?: number; includeSensitive?: string },
) {
  let fixedTemplate: Row | undefined;
  if (opts.templateId !== undefined) {
    fixedTemplate = await one(pool, 'select * from message_templates where id = $1', [opts.templateId]);
    if (!fixedTemplate) throw notFound('找不到这个消息模板');
  }

  const totalRow = await one<{ n: number }>(
    pool,
    `select count(*)::int n
     from visits v
     join tickets t on t.id = v.ticket_id
     join sites s on s.id = t.site_id
     where v.status <> 'cancelled'
       and t.cancelled_at is null
       and v.arrived_at is not null
       and (v.arrived_at at time zone s.timezone)::date = $1::date`,
    [day],
  );
  const total = totalRow!.n;

  const visitRows = await many(
    pool,
    `select v.id as visit_id, v.ticket_id, v.seq, v.scheduled_at, v.arrived_at, v.left_at, v.result,
            v.findings, v.action_taken, v.next_plan, v.external_people, v.status as visit_status,
            to_jsonb(v)->'extra' as visit_extra,
            e.name as engineer_name, su.name as support_name,
            t.number, t.sr, t.title, t.description, t.fault_types,
            t.device_sn, t.device_model, t.room, t.rack, t.u_position,
            t.sla_due_at, t.resolution, t.remote_resolved, t.site_id,
            to_jsonb(t)->'extra' as ticket_extra,
            p.name as project_name, p.vendor, p.end_customer_id,
            ec.name as end_customer_name,
            s.name as site_name, s.code as site_code, s.country, s.address as site_address, s.timezone as site_timezone
     from visits v
     join tickets t on t.id = v.ticket_id
     join projects p on p.id = t.project_id
     join sites s on s.id = t.site_id
     left join end_customers ec on ec.id = p.end_customer_id
     left join users e on e.id = v.engineer_id
     left join users su on su.id = v.support_id
     where v.status <> 'cancelled'
       and t.cancelled_at is null
       and v.arrived_at is not null
       and (v.arrived_at at time zone s.timezone)::date = $1::date
     order by s.country asc, s.name asc, s.id asc, v.arrived_at asc, v.id asc
     limit ${DAILY_LIMIT}`,
    [day],
  );

  const dailyTemplates = fixedTemplate
    ? []
    : await many(pool, "select * from message_templates where active = true and purpose = '现场日报' order by id asc");

  const ticketIds = [...new Set(visitRows.map((r) => r.ticketId as number))];
  const partsByTicket = new Map<number, Row[]>();
  if (ticketIds.length > 0) {
    const allParts = await many(
      pool,
      `select p.id, p.ticket_id, p.name, p.pn, p.qty, p.status, p.sn, p.bad_sn, coalesce(k.name, p.picked_by_external) as picked_by_name
       from parts p
       left join users k on k.id = p.picked_by
       where p.ticket_id = any($1::int[])
       order by p.id asc`,
      [ticketIds],
    );
    for (const part of allParts) {
      const list = partsByTicket.get(part.ticketId) ?? [];
      list.push(part);
      partsByTicket.set(part.ticketId, list);
    }
  }

  const overrideSensitive = parseBoolParam(opts.includeSensitive);
  const now = new Date();

  const groupMap = new Map<
    number,
    {
      siteId: number;
      siteCode: string;
      siteName: string;
      country: string;
      timezone: string;
      items: { ticketId: number; ticketNumber: string; visitId: number; seq: number; arrivedAt: Date; text: string }[];
    }
  >();

  for (const row of visitRows) {
    let tpl = fixedTemplate;
    if (!tpl && dailyTemplates.length > 0) {
      const target: ScopeTarget = {
        vendor: row.vendor ?? null,
        endCustomerId: row.endCustomerId ?? null,
        country: row.country ?? null,
        siteId: row.siteId ?? null,
      };
      const matched = dailyTemplates
        .filter((t) => matchesScope(t as ScopeSpec, target))
        .sort((a, b) => compareSpecificity(a as ScopeSpec, b as ScopeSpec));
      tpl = matched[0] ?? dailyTemplates[0];
    }

    const rowSensitive = overrideSensitive !== undefined ? overrideSensitive : Boolean(tpl?.includeSensitive ?? false);
    const ctx = buildRenderContext(row, row, partsByTicket.get(row.ticketId) ?? [], rowSensitive, now);
    const rendered = renderTemplate(tpl ? tpl.body : FALLBACK_DAILY_TEMPLATE, ctx);

    let g = groupMap.get(row.siteId);
    if (!g) {
      g = {
        siteId: row.siteId,
        siteCode: row.siteCode,
        siteName: row.siteName,
        country: row.country,
        timezone: row.siteTimezone,
        items: [],
      };
      groupMap.set(row.siteId, g);
    }
    g.items.push({
      ticketId: row.ticketId,
      ticketNumber: row.number,
      visitId: row.visitId,
      seq: row.seq,
      arrivedAt: row.arrivedAt,
      text: rendered,
    });
  }

  const groups = [...groupMap.values()];
  const shown = visitRows.length;
  const omittedCount = Math.max(0, total - shown);
  const omittedNotice =
    omittedCount > 0 ? `当天共有 ${total} 条到场记录，最多列出 ${DAILY_LIMIT} 条，还有 ${omittedCount} 条没有列出。` : null;

  const effectiveSensitive =
    overrideSensitive !== undefined ? overrideSensitive : Boolean(fixedTemplate?.includeSensitive ?? false);

  const sections: string[] = [];
  if (total === 0) {
    sections.push(`${day} 现场日报汇总：当天没有到场记录。`);
  } else {
    sections.push(
      `${day} 现场日报汇总（共 ${total} 条${omittedCount > 0 ? `，已列出前 ${shown} 条，还有 ${omittedCount} 条没有列出` : ''}）`,
    );
    for (const g of groups) {
      const header = `【${g.siteName}（${g.country}，${g.timezone}）】`;
      const body = g.items.map((it) => it.text).join('\n\n');
      sections.push(`${header}\n${body}`);
    }
    if (omittedNotice) {
      sections.push(omittedNotice);
    }
  }

  return {
    day,
    templateId: fixedTemplate?.id ?? null,
    templateName: fixedTemplate?.name ?? null,
    includeSensitive: effectiveSensitive,
    total,
    shown,
    omittedCount,
    omittedNotice,
    groups,
    text: sections.join('\n\n'),
  };
}

// ---------- 发送记录（严禁保存正文） ----------

async function assertVisibleTicket(user: User, ticketId: number): Promise<void> {
  const row = await one(
    pool,
    `select t.id from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`,
    [ticketId, user.id],
  );
  if (!row) throw notFound();
}

export async function listMessageLogs(user: User, ticketId: number) {
  await assertVisibleTicket(user, ticketId);
  const rows = await many(
    pool,
    `select l.id, l.ticket_id, l.visit_id, l.template_id, l.template_name, l.target, l.sent_by, l.sent_at,
            u.name as sent_by_name
     from message_log l
     left join users u on u.id = l.sent_by
     where l.ticket_id = $1
     order by l.sent_at desc, l.id desc
     limit 200`,
    [ticketId],
  );
  return { rows };
}

export async function createMessageLog(
  user: User,
  ticketId: number,
  input: { templateId?: number | null; templateName: string; target: string; visitId?: number | null },
) {
  await assertVisibleTicket(user, ticketId);
  if (input.visitId != null) {
    const v = await one(pool, 'select id from visits where id = $1 and ticket_id = $2', [input.visitId, ticketId]);
    if (!v) throw badRequest('选择的上门记录不属于这张工单');
  }
  if (input.templateId != null) {
    const tpl = await one(pool, 'select id from message_templates where id = $1', [input.templateId]);
    if (!tpl) throw badRequest('选择的消息模板不存在');
  }

  const row = await insert<{ id: number }>(pool, 'message_log', {
    ticketId,
    visitId: input.visitId ?? null,
    templateId: input.templateId ?? null,
    templateName: input.templateName,
    target: input.target,
    sentBy: user.id,
  });
  const saved = await one(
    pool,
    `select l.id, l.ticket_id, l.visit_id, l.template_id, l.template_name, l.target, l.sent_by, l.sent_at,
            u.name as sent_by_name
     from message_log l
     left join users u on u.id = l.sent_by
     where l.id = $1`,
    [row.id],
  );
  return saved!;
}
