// 外部程序和 AI 能做的全部操作。REST 接口、OpenAPI 文档和 MCP 工具都从这里生成，三处不会对不上。
// 没有写在这里的一律不开放。结单、取消、审核、现场登记、入室登记、账号和密钥要由人在网页上做。
import { z } from 'zod';
import * as act from '../actions.ts';
import { config } from '../config.ts';
import { many, one, pool, type Row } from '../db.ts';
import { AppError, badRequest, forbidden, notFound } from '../errors.ts';
import { getCase, getSop, listCases, listSops } from '../knowledge/store.ts';
import * as todos from '../manual-todos.ts';
import { can, ROLES, seesAllTickets, visibleSql, type Action, type User } from '../permissions.ts';
import { listStock, STOCK_STATUS } from '../routes/parts.ts';
import { loadStats } from '../routes/stats.ts';
import { dayVisits, listQuery, listTickets, SORT } from '../routes/tickets.ts';
import * as s from '../schemas.ts';
import { addComment, createTicket, editTicket, getTicket, loadVendorConfig, normalizeSr } from '../tickets.ts';
import { getTodo, ticketNext } from '../todo.ts';
import { STATUS_LABEL, WAITING_ON, type TicketStatus } from '../workflow.ts';
import { visitCountsSql } from '../crew.ts';
import { hasMask, localTime, maskText, present } from './present.ts';
import { logCall } from './keys.ts';

export interface Ctx { user: User; /** 这次操作的工单，写进调用记录 */ ticketId: number | null }
export interface Operation {
  name: string;
  title: string;
  /** 给 AI 和接入的人看：什么时候用、要注意什么 */
  description: string;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  /** 会改数据，只有允许修改的密钥能用 */
  write?: boolean;
  /** 本人还要有这个角色权限。没写的由里面的函数检查 */
  action?: Action;
  input: z.ZodObject;
  run(ctx: Ctx, input: any): Promise<unknown>;
}
const op = <S extends z.ZodObject>(o: Omit<Operation, 'input' | 'run'> & { input: S; run(ctx: Ctx, input: z.output<S>): Promise<unknown> }): Operation => o as Operation;

// ---------- 输入 ----------

const num = z.number().int().positive().max(2147483647);
const time = z.iso.datetime({ offset: true, message: '时间要带时区，例如 2026-01-02T09:00:00+08:00' }).pipe(s.time).describe('带时区的时间，例如 2026-01-02T09:00:00+08:00');
const day = (what: string) => s.day.optional().describe(`${what}，格式 2026-01-02`);
const page = z.number().int().min(1).max(100_000).default(1).describe('第几页，从 1 开始');
const ticket = s.text(100).describe('工单编号（WO 开头）或厂商工单号（SR）');
const STATUSES = Object.keys(STATUS_LABEL) as [TicketStatus, ...TicketStatus[]];
const statusHelp = Object.entries(STATUS_LABEL).map(([k, v]) => `${k} ${v}`).join('，');
const SLA = { on_track: '未到期', at_risk: '快超时', overdue: '已超时', met: '按时', missed: '超时结单', exempt: '豁免', none: '没有 SLA' };
const slaHelp = Object.entries(SLA).map(([k, v]) => `${k} ${v}`).join('，');

const f = s.ticketCreate.shape;
/** 建单和修改共用的内容。.unwrap 去掉默认值，修改时没写的就不动 */
const details = {
  title: f.title.describe('标题，一句话写清什么设备出了什么问题'),
  description: f.description.unwrap().describe('故障描述'),
  priority: f.priority.unwrap().describe('优先级，P1 最急'),
  faultTypes: f.faultTypes.unwrap().describe('故障类型，例如 硬盘、电源。尽量用 list_options 里已有的'),
  highRisk: f.highRisk.unwrap().describe('是不是高风险操作'),
  customerNo: f.customerNo.describe('客户自己的工单号'),
  deviceSn: f.deviceSn.describe('设备 SN'),
  deviceModel: f.deviceModel.describe('设备型号'),
  room: f.room.describe('机房里的房间'), rack: f.rack.describe('机柜'), uPosition: f.uPosition.describe('U 位'), faultPosition: f.faultPosition.describe('故障位置，例如 3 号盘'),
};
const partFields = {
  name: s.text(100).describe('备件名称'), pn: s.optText(100).describe('备件型号 PN'), qty: z.number().int().min(1).max(999).default(1),
  deliverTo: z.enum(['warehouse', 'site']).default('warehouse').describe('warehouse 送到仓库，site 直接送到机房'), note: s.optText(500), rmaNo: s.optText(80).describe('厂商 RMA 号'),
};
const reason = s.optText(500).describe('为什么改，会写进修改记录');

// ---------- 查找 ----------

/** 用编号或 SR 找工单。看不到的和不存在的一样 */
async function find(ctx: Ctx, ref: string): Promise<number> {
  const t = await one(pool, `select t.id from tickets t where $1::int is not null and ${visibleSql(ctx.user, '$1')} and (lower(t.number) = lower($2) or upper(t.sr) = upper($3))
    order by (lower(t.number) = lower($2)) desc, (t.cancelled_at is not null), t.id desc limit 1`, [ctx.user.id, ref.trim(), normalizeSr(ref)]);
  if (!t) throw notFound(`没有找到工单 ${ref}，或者没有权限查看`);
  return (ctx.ticketId = t.id as number);
}
async function byCode(ctx: Ctx, table: 'projects' | 'sites', code: string): Promise<number> {
  const what = table === 'projects' ? '项目' : '机房';
  if (!seesAllTickets(ctx.user)) throw forbidden(`一线账号不能按${what}查`);
  const r = await one(pool, `select id from ${table} where lower(code) = lower($1)`, [code.trim()]);
  if (!r) throw badRequest(`没有编号是 ${code} 的${what}，可以用 list_options 查看有哪些`);
  return r.id as number;
}

// ---------- 输出 ----------

const link = (id: number) => (config.publicUrl ? `${config.publicUrl}/tickets/${id}` : undefined);
const label = (status: string) => STATUS_LABEL[status as TicketStatus] ?? status;
const row = (t: Row) => ({
  number: t.number, sr: t.sr, title: t.title, status: t.status, statusLabel: label(t.status), waitingOn: WAITING_ON[t.status as TicketStatus], priority: t.priority, highRisk: t.highRisk || undefined,
  slaState: t.slaState, slaDueAt: t.slaDueAt, project: t.projectName, vendor: t.vendor, site: t.siteName, country: t.country, rack: t.rack, deviceSn: t.deviceSn, tam: t.tamName,
  engineer: t.engineerName, visitAt: t.scheduledAt, visitStatus: t.visitStatus, partsWaiting: t.partsWaiting || undefined, stuck: t.stuck, stuckReason: t.stuckReason, nextFollowUpAt: t.nextFollowUpAt,
  reportedAt: t.reportedAt, closedAt: t.closedAt, updatedAt: t.updatedAt, url: link(t.id),
});
const COMMENTS = 30;
const LONG = 30_000;

async function detail(ctx: Ctx, id: number) {
  const [t, next] = await Promise.all([getTicket(ctx.user, id), ticketNext(ctx.user, id)]);
  const said = t.comments.filter((c: Row) => !c.withdrawnAt);
  const names = (v: Row, support: boolean) => v.crew.filter((c: Row) => (c.role === 'support') === support).map((c: Row) => c.name);
  const labels = new Map<string, string>(t.vendorConfig.extraFields.map((x: Row) => [x.key, x.label]));
  const extra = (o: Row | null) => { const e = Object.entries(o ?? {}); return e.length ? Object.fromEntries(e.map(([k, v]) => [labels.get(k) ?? k, v])) : undefined; };
  return {
    ...row(t), engineer: undefined, version: t.version, srLabel: t.srLabel === 'SR' ? undefined : t.srLabel, customerNo: t.customerNo, endCustomer: t.endCustomer,
    description: t.description, faultTypes: t.faultTypes, deviceModel: t.deviceModel, room: t.room, uPosition: t.uPosition, faultPosition: t.faultPosition,
    siteAddress: t.siteAddress, siteTimezone: t.siteTimezone, contact: t.contact, siteContact: t.siteContact, l2: t.l2Name, followUp: t.followUpName, extra: extra(t.extra),
    slaSource: t.slaSourceLabel, slaExempt: t.slaExempt || undefined, exemptReason: t.exemptReason, overtimeCategory: t.overtimeCategory, overtimeReason: t.overtimeReason,
    resolution: t.resolution, completedAt: t.completedAt, cancelledAt: t.cancelledAt, cancelReason: t.cancelReason,
    next: next.items.map((i) => ({ text: i.text, who: i.mine ? '你' : i.who, deadline: i.deadline })), quiet: next.items.length ? undefined : next.quiet,
    closeBlockers: t.closeRequestedAt ? t.blockers.map((b: Row) => b.message) : undefined,
    visits: t.visits.map((v: Row) => ({
      seq: v.seq, status: v.status, scheduledAt: v.scheduledAt, plannedMinutes: v.plannedMinutes, engineers: names(v, false), supporters: names(v, true), reason: v.reason,
      onsiteConfirmed: v.onsiteConfirmed, workerCount: v.workerCount || undefined, workerConfirmed: v.workerCount ? v.workerConfirmed : undefined, arrivedAt: v.arrivedAt, leftAt: v.leftAt,
      result: v.result, findings: v.findings, actionTaken: v.actionTaken, nextPlan: v.nextPlan, extra: extra(v.extra), reviewStatus: v.reviewStatus, reviewNote: v.reviewNote, cancelReason: v.cancelReason,
    })),
    parts: t.parts.map((p: Row) => ({
      id: p.id, name: p.name, pn: p.pn, qty: p.qty, status: p.status, deliverTo: p.deliverTo, eta: p.eta, sn: p.sn, badSn: p.badSn, badStatus: p.badStatus, rmaNo: p.rmaNo, pickedBy: p.pickedByName, note: p.note,
    })),
    closures: t.closures.map((c: Row) => ({ platform: c.platform, status: c.status, submittedAt: c.submittedAt, closedAt: c.closedAt, note: c.note })),
    comments: said.slice(-COMMENTS).map((c: Row) => ({ at: c.createdAt, by: c.userName, body: c.body })), commentsTotal: said.length,
    attachments: t.attachments.map((a: Row) => ({ filename: a.filename, kind: a.kind, at: a.createdAt })),
    sameDevice: t.related.map((r: Row) => ({ number: r.number, title: r.title, statusLabel: label(r.status), reportedAt: r.reportedAt })),
  };
}
/** 改完以后告诉对方现在是什么情况，省得再查一次 */
async function after(ctx: Ctx, id: number, more: Row = {}) {
  const t = (await one(pool, 'select id, number, status, version from tickets where id = $1', [id]))!;
  return { number: t.number, status: t.status, statusLabel: label(t.status), version: t.version, url: link(t.id), ...more };
}
const crewOf = (b: { engineerIds?: number[]; supporterIds?: number[] }) => (b.engineerIds || b.supporterIds) && [
  ...(b.engineerIds ?? []).map((userId, i) => ({ userId, role: i ? 'engineer' as const : 'lead' as const })), ...(b.supporterIds ?? []).map((userId) => ({ userId, role: 'support' as const })),
];

export const OPERATIONS: Operation[] = [
  op({
    name: 'search_tickets', title: '查工单', method: 'GET', path: '/tickets',
    description: '按关键字和条件查工单，返回一页摘要和总数。关键字能搜编号、SR、SN、标题、机房、项目、备件、工程师姓名和处理记录。问“现在有哪些工单”时加 open=true。要看一张工单的完整内容用 get_ticket。',
    input: z.strictObject({
      q: z.string().trim().max(200).default('').describe('关键字'),
      status: z.array(z.enum(STATUSES)).max(20).default([]).describe(`状态，可选多个：${statusHelp}`),
      sla: z.array(z.enum(Object.keys(SLA) as [keyof typeof SLA])).max(10).default([]).describe(`SLA 情况，可选多个：${slaHelp}`),
      waitingOn: z.array(z.enum(ROLES)).max(5).default([]).describe('在等哪个角色处理：tam，keeper 库管，l2 二线，l1 一线'),
      open: z.boolean().default(false).describe('只要没有结单的'), mine: z.boolean().default(false).describe('只要密钥主人跟的或去过的'), stuck: z.boolean().default(false).describe('只要卡单和转单的'),
      project: z.string().max(50).optional().describe('项目编号，见 list_options'), site: z.string().max(50).optional().describe('机房编号，见 list_options'),
      vendor: z.string().max(50).optional().describe('厂商名称'), country: z.array(z.string().max(50)).max(20).default([]).describe('国家或地区'),
      from: day('报修日期从'), to: day('报修日期到'), visitFrom: day('上门日期从'), visitTo: day('上门日期到'),
      sort: z.enum(['match', ...Object.keys(SORT)] as ['match', keyof typeof SORT]).default('match').describe('match 最相符的在前，reported 最近报修，due 最快到期，updated 最近更新，visit 最早上门'),
      page, size: z.number().int().min(1).max(100).default(20).describe('每页几张'),
    }),
    async run(ctx, i) {
      const on = (v: boolean) => (v ? '1' : undefined);
      const r = await listTickets(ctx.user, s.parse(listQuery, {
        ...i, status: i.status.join(','), sla: i.sla.join(','), waitingOn: i.waitingOn.join(','), country: i.country.join(','), open: on(i.open), mine: on(i.mine), stuck: on(i.stuck),
        project: i.project && await byCode(ctx, 'projects', i.project), site: i.site && await byCode(ctx, 'sites', i.site),
      }));
      return { ...r, rows: r.rows.map(row) };
    },
  }),
  op({
    name: 'get_ticket', title: '看一张工单', method: 'GET', path: '/tickets/{ticket}',
    description: `看一张工单的完整内容：现在该谁做什么（next）、SLA、每次上门、备件、客户关单和最近 ${COMMENTS} 条处理记录。修改工单前先调用它，拿到 version。`,
    input: z.strictObject({ ticket }),
    run: async (ctx, i) => detail(ctx, await find(ctx, i.ticket)),
  }),
  op({
    name: 'get_todo', title: '看待办', method: 'GET', path: '/todo',
    description: '密钥主人现在要做的事，按急的在前排好，写明每张工单差哪一步。还包括手工记的待办（manual）。问“我今天要做什么”时用它。',
    input: z.strictObject({
      tab: z.enum(['todo', 'waiting', 'paused']).default('todo').describe('todo 等我处理，waiting 我跟的但在等别人，paused 已挂起'),
      scope: z.enum(['mine', 'role']).default('mine').describe('mine 只看自己的，role 看自己这个角色的所有事'),
    }),
    async run(ctx, i) {
      const [t, manual] = await Promise.all([getTodo(ctx.user, i), todos.list(ctx.user, { view: 'open', scope: i.scope })]);
      return {
        total: t.total, counts: t.tabs, urgent: t.groups.now, dueToday: t.groups.today,
        rows: t.rows.map((r: Row) => ({
          number: r.ticket.number, title: r.ticket.title, priority: r.ticket.priority, statusLabel: label(r.ticket.status), slaState: r.ticket.slaState, site: r.ticket.siteName, country: r.ticket.country,
          deadline: r.deadline, urgency: r.group, todo: r.items ? r.items.map((x: Row) => x.text) : [r.text], url: link(r.ticketId),
        })),
        manual: i.tab === 'todo' ? manual.rows.map((m) => ({ id: m.id, title: m.title, note: m.note, owner: m.ownerName, dueAt: m.dueAt, ticket: m.ticketNumber })) : undefined,
      };
    },
  }),
  op({
    name: 'get_schedule', title: '看某天的上门安排', method: 'GET', path: '/schedule',
    description: '某一天有哪些上门、谁去、几点、备件到了没有。不填日期就是今天。',
    input: z.strictObject({ date: day('日期') }),
    async run(ctx, i) {
      const date = i.date ?? localTime(new Date())!.slice(0, 10);
      return { date, rows: (await dayVisits(ctx.user, date)).map((v) => ({
        number: v.number, sr: v.sr, title: v.title, seq: v.seq, visitStatus: v.status, statusLabel: label(v.ticketStatus), priority: v.priority, slaState: v.slaState, slaDueAt: v.slaDueAt, site: v.siteName, country: v.country,
        siteTimezone: v.siteTimezone, engineers: v.engineerName, supporters: v.supportName, startsAt: v.startsAt, endsAt: v.endsAt, arrivedAt: v.arrivedAt, leftAt: v.leftAt,
        onsiteConfirmed: v.onsiteConfirmed, workerCount: v.workerCount || undefined, workerConfirmed: v.workerCount ? v.workerConfirmed : undefined, partsWaiting: v.partsWaiting || undefined, url: link(v.ticketId),
      })) };
    },
  }),
  op({
    name: 'list_options', title: '看可选的项目、机房和人员', method: 'GET', path: '/options',
    description: '建单、派人和筛选时要填的编号：项目、机房、人员、故障类型，以及各厂商建单时要多填的内容。',
    input: z.strictObject({}),
    async run({ user }) {
      if (!seesAllTickets(user)) throw forbidden();
      const [projects, sites, people, faults] = await Promise.all([
        many(pool, 'select p.code, p.name, p.vendor, ec.name customer, p.country from projects p left join end_customers ec on ec.id = p.end_customer_id where p.active order by p.name'),
        many(pool, 'select code, name, country, timezone, onsite_confirm_required from sites where active order by name'),
        many(pool, `select u.id, u.name, u.roles, u.region, ${visitCountsSql('$1', '$2')} from users u where u.active order by u.name`, [localTime(new Date())!.slice(0, 10), config.timezone]),
        many(pool, 'select f name from tickets, unnest(fault_types) f group by f order by count(*) desc limit 60'),
      ]);
      const vendors = await Promise.all([...new Set(projects.map((p) => p.vendor as string))].sort().map(async (name) => {
        const v = await loadVendorConfig(pool, name);
        return { name, srLabel: v.srLabel, createFields: v.extraFields.filter((x) => x.stage === 'create' && x.active !== false).map(({ key, label, type, required, options }) => ({ key, label, type, required, options })) };
      }));
      return { projects, sites, vendors, people: people.map(({ openVisits, dayVisits: today, ...p }) => ({ ...p, openVisits, visitsToday: today })), faultTypes: faults.map((x) => x.name) };
    },
  }),
  op({
    name: 'search_stock', title: '查库存', method: 'GET', path: '/stock', action: 'handlePart',
    description: '按名称、PN、SN、分类或仓库查备件库存，每件一行，一页 50 件。',
    input: z.strictObject({
      q: z.string().trim().max(100).default('').describe('关键字'), status: z.enum(STOCK_STATUS).optional().describe('in_stock 在库，reserved 已占用，out 已出库，unavailable 不能用'), page,
    }),
    run: async (_, i) => { const r = await listStock(i); return { ...r, rows: r.rows.map(({ id, name, category, pn, sn, vendor, warehouse, status, note }) => ({ id, name, category, pn, sn, vendor, warehouse, status, note })) }; },
  }),
  op({
    name: 'search_knowledge', title: '搜 SOP 和故障案例', method: 'GET', path: '/knowledge',
    description: '搜操作手册（sop）和以前的故障案例（case），正文和附件里的文字也能搜到。处理故障前先查一下有没有现成办法。',
    input: z.strictObject({
      q: z.string().trim().max(200).default('').describe('关键字，几个词用空格隔开，要全部出现'), type: z.enum(['sop', 'case']).default('sop'),
      vendor: z.string().trim().max(50).optional().describe('厂商名称'), faultType: z.string().trim().max(40).optional().describe('故障类型'), page,
    }),
    async run(_, { type, ...q }) {
      const r = await (type === 'sop' ? listSops(q) : listCases(q));
      return { type, total: r.total, page: r.page, size: r.size, rows: r.rows.map((x: Row) => ({
        id: x.id, title: x.title, kind: x.kind, summary: x.summary, symptom: x.symptom?.slice(0, 300), state: x.state, vendors: x.vendors, models: x.models, faultTypes: x.faultTypes, match: x.snippet, updatedAt: x.updatedAt,
      })) };
    },
  }),
  op({
    name: 'get_knowledge', title: '看一份 SOP 或案例', method: 'GET', path: '/knowledge/{type}/{id}',
    description: '看一份 SOP 或故障案例的全文，编号来自 search_knowledge。附件只给文件名，要在网页上打开。',
    input: z.strictObject({ type: z.enum(['sop', 'case']), id: num }),
    async run({ user }, { type, id }) {
      const x: Row = type === 'sop' ? await getSop(id) : await getCase(user, id);
      return {
        type, id: x.id, title: x.title, kind: x.kind, version: x.version, active: x.active, summary: x.summary, body: x.body?.slice(0, LONG), truncated: x.body?.length > LONG || undefined, symptom: x.symptom, cause: x.cause, solution: x.solution, state: x.state,
        link: x.url, vendors: x.vendors, models: x.models, faultTypes: x.faultTypes, files: x.files.map((a: Row) => a.filename), sourceTicket: x.sourceTicketNumber,
      };
    },
  }),
  op({
    name: 'get_stats', title: '看统计', method: 'GET', path: '/stats',
    description: '一段时间内的工单数、SLA 达成率、超时原因、故障类型、厂商对比和每位工程师的上门数，按报修日期算。不填日期是最近 30 天，最长 400 天。比率是 0 到 1 的小数。',
    input: z.strictObject({ from: day('从哪天'), to: day('到哪天'), vendor: z.string().trim().max(50).optional().describe('厂商名称'), project: z.string().max(50).optional().describe('项目编号') }),
    run: async (ctx, i) => loadStats(ctx.user, { ...i, project: i.project && await byCode(ctx, 'projects', i.project) }),
  }),

  op({
    name: 'create_ticket', title: '建工单', method: 'POST', path: '/tickets', write: true, action: 'create',
    description: '新建一张工单，会通知负责的 TAM。同一个 SR 只能有一张工单，已经有时返回 409 和原来的编号。项目和机房填编号，先用 list_options 查；厂商要求多填的内容放在 extra。不确定的内容先问人，不要编。',
    input: z.strictObject({
      sr: f.sr.describe('厂商工单号'), project: s.text(50).describe('项目编号，见 list_options'), site: s.text(50).describe('机房编号，见 list_options'),
      reportedAt: time.describe('报修时间，SLA 从这时开始算。带时区，例如 2026-01-02T09:00:00+08:00'),
      ...details, description: details.description.default(''), priority: details.priority.default('P3'), faultTypes: details.faultTypes.default([]), highRisk: details.highRisk.default(false),
      contact: f.contact.describe('现场联系人'), parts: z.array(z.strictObject(partFields)).max(20).default([]).describe('要申请的备件'),
      extra: z.record(z.string().max(80), z.string().max(1000)).optional().describe('厂商要求多填的内容，键名见 list_options 里的 createFields'),
    }),
    async run(ctx, { project, site, ...b }) {
      const t = await createTicket(ctx.user, { ...b, projectId: await byCode(ctx, 'projects', project), siteId: await byCode(ctx, 'sites', site) });
      ctx.ticketId = t.id;
      return after(ctx, t.id);
    },
  }),
  op({
    name: 'add_comment', title: '写处理记录', method: 'POST', path: '/tickets/{ticket}/comments', write: true,
    description: '在工单上加一条处理记录，看得到工单的人都能看到。不会改工单状态。',
    input: z.strictObject({ ticket, body: s.text(5000).describe('内容') }),
    async run(ctx, i) { const id = await find(ctx, i.ticket); await addComment(ctx.user, id, i.body); return after(ctx, id); },
  }),
  op({
    name: 'update_ticket', title: '改工单内容', method: 'PATCH', path: '/tickets/{ticket}', write: true, action: 'edit',
    description: '修改工单的标题、描述、优先级、设备位置等，只写要改的。version 用 get_ticket 返回的；别人改了同一项时返回 409，要重新看过再改。改优先级会重算 SLA，只有 TAM 和管理员可以。状态不能直接改，它由上门、备件、审核和关单推算。',
    input: z.strictObject({
      ticket, version: num.describe('get_ticket 返回的 version'), reason,
      ...z.object({ ...details, tamId: num.describe('TAM 的人员编号'), l2Id: num.describe('二线支持的人员编号') }).partial().shape,
    }),
    async run(ctx, { ticket: ref, version, reason: why, ...patch }) {
      if (!Object.values(patch).some((v) => v !== undefined)) throw badRequest('没有写要改什么');
      const id = await find(ctx, ref);
      await editTicket(ctx.user, id, version, patch, why);
      return after(ctx, id);
    },
  }),
  op({
    name: 'schedule_visit', title: '预约上门', method: 'POST', path: '/tickets/{ticket}/visits', write: true, action: 'schedule',
    description: '给工单安排一次上门并派人，会通知被派的人。已经有没完成的预约时返回 409，改用 reschedule_visit。再次上门要写原因。派人前可以用 list_options 看每个人手上和今天有几张单。',
    input: z.strictObject({
      ticket, scheduledAt: time.optional().describe('上门时间，带时区'), engineerIds: z.array(num).max(20).default([]).describe('去现场的人员编号，第一位是主负责人'), supporterIds: z.array(num).max(10).default([]).describe('远程支持的人员编号'),
      plannedMinutes: z.number().int().min(1).max(43200).optional().describe('预计工时，分钟'), workerCount: z.number().int().min(0).max(99).default(0).describe('要几个工人'), reason: s.optText(500).describe('再次上门的原因'),
    }),
    async run(ctx, { ticket: ref, engineerIds, supporterIds, ...b }) { const id = await find(ctx, ref); await act.addVisit(ctx.user, id, { ...b, crew: crewOf({ engineerIds, supporterIds }) }); return after(ctx, id); },
  }),
  op({
    name: 'reschedule_visit', title: '改约或改派', method: 'PATCH', path: '/tickets/{ticket}/visits', write: true, action: 'schedule',
    description: '修改还没到场的那次上门：换时间、换人、登记驻场或工人已确认。只写要改的。改时间后驻场和工人要重新确认，会通知有关的人。',
    input: z.strictObject({
      ticket, scheduledAt: time.optional().describe('新的上门时间，带时区'), engineerIds: z.array(num).min(1).max(20).optional().describe('去现场的人员编号，写了就代替原来的全部，第一位是主负责人'),
      supporterIds: z.array(num).max(10).optional().describe('远程支持的人员编号，写了就代替原来的全部'), plannedMinutes: z.number().int().min(1).max(43200).optional().describe('预计工时，分钟'),
      onsiteConfirmed: z.boolean().optional().describe('驻场已确认'), workerCount: z.number().int().min(0).max(99).optional().describe('要几个工人'), workerConfirmed: z.boolean().optional().describe('工人已确认'), reason,
    }),
    async run(ctx, { ticket: ref, engineerIds, supporterIds, reason: why, ...b }) {
      if (!engineerIds && !supporterIds && !Object.values(b).some((v) => v !== undefined)) throw badRequest('没有写要改什么');
      const id = await find(ctx, ref);
      const v = await one(pool, `select v.id, array(select user_id from visit_crew where visit_id = v.id and role <> 'support' order by position) engineers, array(select user_id from visit_crew where visit_id = v.id and role = 'support' order by position) supporters
        from visits v where v.ticket_id = $1 and v.status = 'planned' order by v.seq desc limit 1`, [id]);
      if (!v) throw new AppError(409, 'no_visit', '没有可以改的预约：还没有预约，或者已经到场');
      const crew = (engineerIds || supporterIds) && crewOf({ engineerIds: engineerIds ?? v.engineers, supporterIds: supporterIds ?? v.supporters });
      await act.changeVisit(ctx.user, id, v.id, { ...b, crew }, why ?? undefined);
      return after(ctx, id);
    },
  }),
  op({
    name: 'request_part', title: '申请备件', method: 'POST', path: '/tickets/{ticket}/parts', write: true, action: 'requestPart',
    description: '给工单申请一项备件，会通知库管。',
    input: z.strictObject({ ticket, ...partFields }),
    async run(ctx, { ticket: ref, ...b }) { const id = await find(ctx, ref); const p = await act.requestPart(ctx.user, id, b); return after(ctx, id, { partId: p.id }); },
  }),
  op({
    name: 'update_part', title: '更新备件到货情况', method: 'PATCH', path: '/tickets/{ticket}/parts/{partId}', write: true, action: 'handlePart',
    description: '库管登记备件缺料、在途、到货或取消，也可以填预计到货时间、SN、RMA，或从库存里分配一件。备件编号来自 get_ticket。取件、坏件和归还要在网页上登记。',
    input: z.strictObject({
      ticket, partId: num, status: z.enum(['shortage', 'in_transit', 'arrived', 'cancelled']).optional().describe('shortage 缺料，in_transit 在途，arrived 到货，cancelled 取消'), eta: time.optional().describe('预计到货时间，带时区'),
      sn: s.optText(2000).describe('新件 SN，多件时每行一个'), pn: s.optText(100), rmaNo: s.optText(80), note: s.optText(500), stockItemId: num.optional().describe('从库存分配时填 search_stock 里的 id'),
    }),
    async run(ctx, { ticket: ref, partId, ...b }) {
      if (!Object.values(b).some((v) => v !== undefined)) throw badRequest('没有写要改什么');
      const id = await find(ctx, ref);
      await act.handlePart(ctx.user, id, partId, s.parse(s.partHandle, { ...b, eta: b.eta?.toISOString() }));
      return after(ctx, id);
    },
  }),
  op({
    name: 'confirm_customer_close', title: '登记客户关单', method: 'POST', path: '/tickets/{ticket}/closures', write: true, action: 'customerClose',
    description: '工单到了“待客户关单”以后，登记某个客户平台已经关单，登记错了可以把 closed 写成 false 撤销。这不会结单，结单要由 TAM 在网页上确认。平台名称见 get_ticket 的 closures。',
    input: z.strictObject({ ticket, platform: s.text(100).describe('平台名称'), closed: z.boolean().default(true), at: time.optional().describe('客户关单的时间，不填是现在'), note: z.string().trim().max(500).optional() }),
    async run(ctx, i) {
      const id = await find(ctx, i.ticket);
      const list = await many(pool, 'select id, platform from closures where ticket_id = $1 order by id', [id]);
      const c = list.find((x) => x.platform.toLowerCase() === i.platform.toLowerCase());
      if (!c) throw badRequest(list.length ? `没有这个平台，可以填：${list.map((x) => x.platform).join('、')}` : '工单还没有到待客户关单这一步');
      await act.setClosure(ctx.user, id, c.id, i.closed, i.at, i.note);
      return after(ctx, id);
    },
  }),
  op({
    name: 'create_todo', title: '记一件待办', method: 'POST', path: '/todos', write: true,
    description: '记一件要做的事，可以填截止时间、关联工单，或者交给同事。到期前会提醒。',
    input: z.strictObject({ title: s.text(200).describe('要做什么'), note: s.optText(2000), ownerId: num.optional().describe('交给谁，人员编号。不填就是密钥主人自己'), ticket: ticket.optional(), dueAt: time.optional().describe('截止时间，带时区') }),
    async run(ctx, { ticket: ref, ownerId, ...b }) { return todos.create(ctx.user, { ...b, ownerId: ownerId ?? ctx.user.id, ticketId: ref ? await find(ctx, ref) : null }); },
  }),
];

/** 这个密钥能不能用这个操作。不能用的不会出现在 MCP 的工具列表里 */
export const allowed = (user: User, o: Operation) => (!o.write || !!user.via?.write) && (!o.action || can(user, o.action));

/** 执行一个操作：检查权限和参数，记一次调用，结果去掉电话和证件号码 */
export async function runOperation(user: User, o: Operation, input: unknown, channel: 'api' | 'mcp'): Promise<unknown> {
  const ctx: Ctx = { user, ticketId: null };
  try {
    if (o.write && !user.via?.write) throw new AppError(403, 'read_only_key', '这个密钥只能查看，不能修改。需要修改时请新建一个允许修改的密钥');
    if (!allowed(user, o)) throw forbidden();
    const args = s.parse(o.input, input);
    if (o.write && hasMask(args)) throw badRequest('内容里有隐藏过的号码（●●●●），写回去会盖掉原来的内容。请去掉这一段，或者到网页上修改');
    const out = present(await o.run(ctx, args));
    await logCall(user, channel, o.name, ctx.ticketId, null);
    return out;
  } catch (err) {
    await logCall(user, channel, o.name, ctx.ticketId, err instanceof AppError ? err.code : 'internal');
    // 冲突时会带上现在的内容，里面的号码也要隐藏
    if (err instanceof AppError) throw new AppError(err.status, err.code, maskText(err.message), err.details && present(err.details));
    throw err;
  }
}
