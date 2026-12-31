// 待办：每个人现在要做的事。不存数据库，每次从工单、上门、备件的现状算出来，所以不会和工单对不上。
import { DateTime } from 'luxon';
import { analysisTodos } from './analysis.ts';
import { checklistTodos } from './checklists.ts';
import { config } from './config.ts';
import { crewSql, engineers, engineersSql, everyone, went } from './crew.ts';
import { many, one, pool, type Db, type Row } from './db.ts';
import { conflict, forbidden } from './errors.ts';
import { notify } from './notify.ts';
import { can, hasRole, visibleSql, type Action, type Role, type User } from './permissions.ts';
import { slaStateSql } from './sla.ts';
import { mutate, requireOpen } from './tickets.ts';
import { currentVisit, partBlocks, STATUS_LABEL, type TicketStatus } from './workflow.ts';

const MIN = 60_000;
const HOUR = 3600_000;

export interface TodoItem {
  /** 同一件事每次都一样，例如 confirm_onsite:123 */
  key: string;
  kind: string;
  ticketId: number;
  visitId: number | null;
  partId: number | null;
  /** 谁处理。空数组表示这个角色的所有人 */
  owners: number[];
  role: Role;
  /** owners 为空时，这个人除外 */
  except?: number[];
  text: string;
  ownDeadline: Date | null;
  /** 从什么时候开始等的，没有截止时间时按它排序 */
  since: Date;
  /** 需要哪个权限才能处理。没有权限的人只能打开工单 */
  action?: Action;
  /** 卡单、转单没到跟进时间时先不出现 */
  pausable?: boolean;
  /** 和修好的时限无关的事，不看 SLA，也不能拿来催办 */
  aside?: boolean;
  /** 还没有人跟，每个有这个角色的人都能看到 */
  unowned?: boolean;
  /** submit：平台上的结单信息还没有提交 */
  closures?: { id: number; platform: string; submit: boolean }[];
}

/** 新模块的待办写成一个来源，加进下面的 sources。传了 ticketId 时只算这一张工单。 */
export interface TodoSource { load(db: Db, user: User, ticketId?: number): Promise<TodoItem[]> }

interface Person { id: number; name: string; roles: Role[] }
interface Facts extends Row { id: number; visits: Row[]; parts: Row[]; closures: Row[]; cur?: Row }
interface Board { now: Date; people: Map<number, Person>; tickets: Map<number, Facts>; items: TodoItem[] }

const local = (d: Date) => DateTime.fromJSDate(d, { zone: config.timezone });
/** 今天 17:00、明天 09:00、01-04 10:00 */
export function when(d: Date, now = new Date()): string {
  const t = local(d);
  const days = Math.round(t.startOf('day').diff(local(now).startOf('day'), 'days').days);
  const day = ({ '-1': '昨天', 0: '今天', 1: '明天' } as Record<string, string>)[days] ?? t.toFormat(t.year === local(now).year ? 'MM-dd' : 'yyyy-MM-dd');
  return `${day} ${t.toFormat('HH:mm')}`;
}
/** 放在汉字后面用：数字开头时空一格 */
const on = (d: Date, now: Date) => when(d, now).replace(/^(?=\d)/, ' ');
const span = (ms: number) => (ms < 60 * MIN ? `${Math.round(ms / MIN)} 分钟` : ms < 48 * HOUR ? `${Math.floor(ms / HOUR)} 小时` : `${Math.floor(ms / 24 / HOUR)} 天`);
const short = (s: string | null | undefined, n = 60) => { const v = (s ?? '').trim().replace(/\s+/g, ' '); return v.length > n ? `${v.slice(0, n)}…` : v; };
/** 平台只叫“客户”时，没有要填的外部平台 */
const needsSubmit = (c: Row) => !c.submittedAt && c.platform !== '客户';
const partName = (p: Row) => `${p.name}${p.qty > 1 ? ` × ${p.qty}` : ''}`;

const OPEN = 't.closed_at is null and t.cancelled_at is null';

async function loadFacts(db: Db, user: User, ticketId?: number): Promise<Map<number, Facts>> {
  const where = `$1::int is not null and ${visibleSql(user, '$1')} and ($2::int is null or t.id = $2) and ${OPEN}`;
  const args = [user.id, ticketId ?? null];
  const tickets = await many<Facts>(db, `
    select t.id, t.status, t.status_since, t.tam_id, t.l2_id, t.follow_up_id, t.stuck, t.stuck_reason, t.next_follow_up_at, t.close_requested_at,
      t.sla_due_at, ${slaStateSql} sla_state, t.sla_risk_hours, s.country, s.onsite_confirm_required
    from tickets t join sites s on s.id = t.site_id where ${where}`, args);
  const map = new Map(tickets.map((t) => [t.id, Object.assign(t, { visits: [], parts: [], closures: [] })]));
  const put = (key: 'visits' | 'parts' | 'closures', rows: Row[]) => { for (const r of rows) map.get(r.ticketId)?.[key].push(r); };
  put('visits', await many(db, `
    select v.id, v.ticket_id, v.seq, v.status, v.scheduled_at, v.engineer_id, v.support_id, v.onsite_confirmed, v.worker_count, v.worker_confirmed,
      v.arrived_at, v.left_at, v.next_plan, v.review_status, v.review_note, v.reviewed_at, ${crewSql('v')} crew
    from visits v join tickets t on t.id = v.ticket_id where ${where} and v.status <> 'cancelled' order by v.seq`, args));
  put('parts', await many(db, `
    select x.id, x.ticket_id, x.name, x.qty, x.status, x.deliver_to, x.eta, x.requested_at
    from parts x join tickets t on t.id = x.ticket_id where ${where} and x.status in ('requested','shortage','in_transit') order by x.id`, args));
  put('closures', await many(db, `
    select c.id, c.ticket_id, c.platform, c.status, c.submitted_at from closures c join tickets t on t.id = c.ticket_id
    where ${where} and t.close_requested_at is not null order by c.id`, args));
  for (const t of map.values()) t.cur = currentVisit(t.visits as any) as Row | undefined;
  return map;
}

const loadPeople = async (db: Db) =>
  new Map((await many<Person>(db, 'select id, name, roles from users where active')).map((p) => [p.id, p]));

const paused = (t: Facts, now: Date) => !!t.stuck && !!t.nextFollowUpAt && t.nextFollowUpAt > now;

/** 一张没有结单的工单现在有哪些事，各由谁处理。“谁处理”只在这里判断。 */
export function ticketTodos(t: Facts, people: Map<number, Person>, now: Date): TodoItem[] {
  const out: TodoItem[] = [];
  const active = (id: number | null | undefined, ...roles: Role[]) => {
    const p = id ? people.get(id) : undefined;
    return !!p && (!roles.length || p.roles.includes('admin') || roles.some((r) => p.roles.includes(r)));
  };
  const nameOf = (id: number | null) => (id && people.get(id)?.name) || '工程师';
  const tam: Pick<TodoItem, 'owners' | 'role' | 'unowned'> = active(t.tamId, 'tam') ? { owners: [t.tamId], role: 'tam' } : { owners: [], role: 'tam', unowned: true };
  const add = (kind: string, sub: number, item: Partial<TodoItem> & Pick<TodoItem, 'text' | 'owners' | 'role'>) =>
    out.push({ key: `${kind}:${sub}`, kind, ticketId: t.id, visitId: null, partId: null, ownDeadline: null, since: t.statusSince, ...item });

  const v = t.cur;
  if (t.status === 'new' || t.status === 'waiting_revisit') {
    const plan = v?.status === 'planned' ? v : undefined;
    add('dispatch', t.id, {
      ...tam, action: 'schedule', pausable: true, visitId: plan?.id ?? null,
      text: t.status === 'waiting_revisit' ? `需要再次上门${v?.nextPlan ? `：${short(v.nextPlan)}` : ''}`
        : plan?.engineerId ? '还没有约时间' : plan?.scheduledAt ? `${when(plan.scheduledAt, now)} 上门，还没有选工程师` : '还没有派人',
    });
  }
  if (v?.status === 'planned' && v.scheduledAt && v.engineerId) {
    const at: Date = v.scheduledAt;
    const base = { ...tam, action: 'schedule' as Action, visitId: v.id, ownDeadline: at };
    if (t.onsiteConfirmRequired && !v.onsiteConfirmed) add('confirm_onsite', v.id, { ...base, pausable: true, text: `${when(at, now)} 上门，等驻场确认` });
    if (v.workerCount > 0 && !v.workerConfirmed) add('confirm_worker', v.id, { ...base, pausable: true, text: `${when(at, now)} 上门，等工人确认（${v.workerCount} 人）` });
    const blocking = t.parts.filter((p) => partBlocks(p as any));
    const late = now.getTime() - at.getTime();
    if (blocking.length && late >= -24 * HOUR) {
      add('part_late', v.id, { ...base, text: `${when(at, now)} 上门，备件还没到：${blocking.slice(0, 3).map((p) => partName(p) + (p.eta ? `（预计${on(p.eta, now)}）` : '')).join('、')}${blocking.length > 3 ? ` 等 ${blocking.length} 项` : ''}` });
    } else if (late >= 30 * MIN) {
      add('not_arrived', v.id, { ...base, text: `预约时间过了 ${span(late)}，${nameOf(v.engineerId)}还没登记到场` });
    }
  }
  if (v?.status === 'in_progress' && now.getTime() - v.arrivedAt.getTime() >= 12 * HOUR) {
    add('stay_long', v.id, { ...tam, visitId: v.id, ownDeadline: new Date(v.arrivedAt.getTime() + 12 * HOUR), since: v.arrivedAt, text: `${nameOf(v.engineerId)}到场 ${span(now.getTime() - v.arrivedAt.getTime())}还没有离场` });
  }
  if (t.closeRequestedAt) {
    const open = t.closures.filter((c) => c.status === 'pending');
    const base = { ...tam, pausable: true, since: t.closeRequestedAt };
    if (open.length) add('customer_close', t.id, { ...base, action: 'customerClose', closures: open.map((c) => ({ id: c.id, platform: c.platform, submit: needsSubmit(c) })),
      text: [['还没提交结单信息', open.filter(needsSubmit)] as const, ['等客户关单', open.filter((c) => !needsSubmit(c))] as const].filter(([, l]) => l.length).map(([w, l]) => `${w}：${l.map((c) => c.platform).join('、')}`).join('；') });
    else add('close', t.id, { ...base, action: 'close', text: '客户都已关单，可以结单' });
  }
  if (t.stuck && !paused(t, now)) {
    add('follow_up', t.id, {
      ...(active(t.followUpId) ? { owners: [t.followUpId], role: 'tam' as Role } : tam),
      action: 'stuck', ownDeadline: t.nextFollowUpAt ?? null, since: t.nextFollowUpAt ?? t.statusSince, text: `到了跟进时间：${short(t.stuckReason)}`,
    });
  }
  for (const x of t.visits) {
    if (x.reviewStatus === 'pending') {
      const onsite = went(x);
      const pick = [t.l2Id, x.supportId].find((id) => !onsite.includes(id) && active(id, 'l2'));
      add('review', x.id, { role: 'l2', owners: pick ? [pick] : [], except: onsite.length ? onsite : undefined, action: 'review', visitId: x.id, since: x.leftAt ?? t.statusSince, text: `${nameOf(x.engineerId)}第 ${x.seq} 次上门等审核` });
    } else if (x.reviewStatus === 'returned') {
      const workers = engineers(x).filter((id) => active(id));
      const who = workers.length ? workers : active(x.supportId) ? [x.supportId as number] : [];
      add('rework', x.id, { ...(who.length ? { owners: who, role: 'l1' as Role } : tam), visitId: x.id, since: x.reviewedAt ?? t.statusSince, text: `审核退回，需要补充：${short(x.reviewNote)}` });
    }
  }
  for (const p of t.parts) {
    if (p.status !== 'requested' && p.eta && p.eta > now) continue;
    const why = p.status === 'requested' ? `备件待确认：${partName(p)}`
      : `${p.status === 'shortage' ? '缺料' : '在途'}：${partName(p)}，${p.eta ? '过了预计到货时间' : '还没有填预计到货时间'}`;
    add('part_handle', p.id, { owners: [], role: 'keeper', action: 'handlePart', partId: p.id, ownDeadline: p.eta ?? null, since: p.requestedAt, text: why });
  }
  return out;
}

/** 坏件和没用上的新件。结单以后也要归还，所以单独查。 */
const partReturns: TodoSource = {
  async load(db, user, ticketId) {
    const rows = await many(db, `
      select x.id, x.ticket_id, x.name, x.qty, x.bad_status, coalesce(x.waiting_since, x.picked_at, x.requested_at) since
      from parts x join tickets t on t.id = x.ticket_id
      where (x.bad_status = 'pending_return' or (x.status = 'unused' and x.returned_at is null))
        and $1::int is not null and ${visibleSql(user, '$1')} and ($2::int is null or t.id = $2) and t.cancelled_at is null`, [user.id, ticketId ?? null]);
    return rows.map((p) => ({
      key: `part_return:${p.id}`, kind: 'part_return', ticketId: p.ticketId, visitId: null, partId: p.id, owners: [], role: 'keeper', action: 'handlePart', aside: true,
      ownDeadline: null, since: p.since, text: `${p.badStatus === 'pending_return' ? '坏件待归还' : '没用上的新件待退回'}：${partName(p)}`,
    }));
  },
};
const sources: TodoSource[] = [partReturns, checklistTodos, analysisTodos];

async function loadBoard(db: Db, user: User, ticketId?: number, all = false): Promise<Board> {
  const now = new Date();
  const people = await loadPeople(db);
  const tickets = await loadFacts(db, user, ticketId);
  const items = [...tickets.values()].flatMap((t) => ticketTodos(t, people, now));
  for (const s of sources) items.push(...await s.load(db, user, ticketId));
  return { now, people, tickets, items: all ? items : items.filter((i) => { const t = tickets.get(i.ticketId); return !i.pausable || !t || !paused(t, now); }) };
}

const isMine = (i: TodoItem, user: User) =>
  i.owners.length ? i.owners.includes(user.id) : user.roles.includes(i.role) && !i.except?.includes(user.id);
const inRole = (i: TodoItem, user: User) => isMine(i, user) || (hasRole(user, i.role) && !i.except?.includes(user.id));

/** 一件事实际由哪些人处理 */
const holders = (i: TodoItem, people: Map<number, Person>) =>
  i.owners.length ? i.owners : [...people.values()].filter((p) => p.roles.includes(i.role) && !i.except?.includes(p.id)).map((p) => p.id);
const ROLE_NAME: Record<Role, string> = { admin: '管理员', tam: 'TAM', keeper: '库管', l2: '二线支持', l1: '一线工程师' };
const holderName = (i: TodoItem, people: Map<number, Person>) =>
  i.owners.length ? i.owners.map((id) => people.get(id)?.name ?? '').join('、') : ROLE_NAME[i.role];

/** 自己的截止时间和 SLA 截止中较早的 */
function deadlineOf(i: TodoItem, t: Facts | undefined): Date | null {
  const sla = !i.aside && t && ['on_track', 'at_risk', 'overdue'].includes(t.slaState) ? t.slaDueAt as Date : null;
  if (!sla || !i.ownDeadline) return sla ?? i.ownDeadline;
  return sla < i.ownDeadline ? sla : i.ownDeadline;
}

/** 没有人需要马上动手时，写明在等什么 */
function quietReason(t: Facts, people: Map<number, Person>, now: Date): string {
  if (paused(t, now)) return `${t.stuck === 'stuck' ? '已卡单' : '已转单'}，${when(t.nextFollowUpAt, now)} 再跟进`;
  const v = t.cur;
  const n = v ? engineers(v).length : 0;
  const who = ((v?.engineerId && people.get(v.engineerId)?.name) || '工程师') + (n > 1 ? `等 ${n} 人` : '');
  if (t.status === 'in_progress') return `${who}在现场，${when(v!.arrivedAt, now)} 到的`;
  if (t.status === 'waiting_parts') {
    const eta = t.parts.map((p) => p.eta as Date | null).filter((d) => !!d).sort((a, b) => b!.getTime() - a!.getTime())[0];
    if (eta) return `等备件到货，预计${on(eta, now)}`;
  }
  if (v?.status === 'planned' && v.scheduledAt && v.engineerId) return `已经约好${on(v.scheduledAt, now)} 上门，${who}去`;
  return STATUS_LABEL[t.status as TicketStatus];
}

export type Tab = 'todo' | 'waiting' | 'paused';
export type Scope = 'mine' | 'role';
const LIMIT = 200;
/** 有截止时间的按截止时间，没有的排在后面，等得久的在前 */
const later = (a: { deadline: Date | null; since: Date }, b: { deadline: Date | null; since: Date }) =>
  (a.deadline ? a.deadline.getTime() : Infinity) - (b.deadline ? b.deadline.getTime() : Infinity) || a.since.getTime() - b.since.getTime();

export async function getTodo(user: User, q: { scope?: Scope; tab: Tab; country?: string }) {
  const scope: Scope = q.scope ?? (user.roles.every((r) => r === 'admin') ? 'role' : 'mine');
  const { now, people, tickets, items } = await loadBoard(pool, user);
  const wanted = items.filter((i) => (scope === 'role' ? inRole(i, user) : isMine(i, user)));
  const endOfDay = local(now).endOf('day').toJSDate();

  interface Line { ticketId: number; deadline: Date | null; since: Date; group?: 'now' | 'today' | 'later'; items?: TodoItem[]; text?: string; nudge?: boolean; can?: boolean }
  const todo: Line[] = [];
  const byTicket = new Map<number, TodoItem[]>();
  for (const i of wanted) { const list = byTicket.get(i.ticketId); if (list) list.push(i); else byTicket.set(i.ticketId, [i]); }
  for (const [ticketId, list] of byTicket) {
    const t = tickets.get(ticketId);
    const timed = list.map((i) => ({ i, deadline: deadlineOf(i, t), since: i.since })).sort(later);
    const { deadline, since } = timed[0]!;
    const risk = (t?.slaRiskHours ?? config.slaRiskHours) * HOUR;
    const group = deadline && deadline.getTime() - now.getTime() <= risk ? 'now' : deadline && deadline <= endOfDay ? 'today' : 'later';
    todo.push({ ticketId, deadline, since, group, items: timed.map((x) => x.i) });
  }

  // 我跟的、没有结单、又轮不到我动手的
  const related = (t: Facts) => [t.tamId, t.l2Id, t.followUpId].includes(user.id) || (scope === 'role' && hasRole(user, 'tam'));
  const others = new Map<number, TodoItem[]>();
  for (const i of items) if (!i.aside && !byTicket.has(i.ticketId)) { const list = others.get(i.ticketId); if (list) list.push(i); else others.set(i.ticketId, [i]); }
  const waiting: Line[] = [];
  const hold: Line[] = [];
  for (const t of tickets.values()) {
    if (!related(t)) continue;
    const line = { ticketId: t.id, since: t.statusSince as Date };
    if (paused(t, now)) hold.push({ ...line, deadline: t.nextFollowUpAt, can: can(user, 'stuck'), text: `${t.stuck === 'stuck' ? '卡单' : '转单'}：${short(t.stuckReason, 120)}` });
    else if (!byTicket.has(t.id)) {
      const next = (others.get(t.id) ?? []).map((i) => ({ i, deadline: deadlineOf(i, t), since: i.since })).sort(later)[0];
      const due = ['on_track', 'at_risk', 'overdue'].includes(t.slaState) ? t.slaDueAt as Date : null;
      waiting.push({ ...line, deadline: due, nudge: !!next && can(user, 'edit') && holders(next.i, people).some((id) => id !== user.id),
        text: next ? `等${holderName(next.i, people)}：${next.i.text}` : quietReason(t, people, now) });
    }
  }

  const all = { todo, waiting, paused: hold }[q.tab];
  const countryOf = new Map<number, string>([...tickets.values()].map((t) => [t.id, t.country]));
  const missing = [...new Set(all.map((x) => x.ticketId).filter((id) => !countryOf.has(id)))];
  if (missing.length) for (const r of await many(pool, 'select t.id, s.country from tickets t join sites s on s.id = t.site_id where t.id = any($1::int[])', [missing])) countryOf.set(r.id, r.country);
  const countries = new Map<string, number>();
  for (const x of all) { const c = countryOf.get(x.ticketId)!; countries.set(c, (countries.get(c) ?? 0) + 1); }

  const order = { now: 0, today: 1, later: 2 };
  const hit = all.filter((x) => !q.country || countryOf.get(x.ticketId) === q.country)
    .sort((a, b) => (a.group && b.group ? order[a.group] - order[b.group] : 0) || later(a, b));
  const page = hit.slice(0, LIMIT);
  const detail = new Map((await many(pool, `
    select t.id, t.number, t.sr, t.title, t.priority, t.high_risk, t.status, t.version, t.stuck, t.stuck_reason, t.follow_up_id, t.next_follow_up_at, fu.name follow_up_name, t.sla_due_at, ${slaStateSql} sla_state,
      t.rack, s.name site_name, s.country, s.timezone site_timezone, tam.name tam_name, cv.scheduled_at, cv.engineer_name, cv.engineer_phone
    from tickets t join sites s on s.id = t.site_id left join users tam on tam.id = t.tam_id left join users fu on fu.id = t.follow_up_id
      left join lateral (select v.scheduled_at, ${engineersSql('v')} engineer_name, e.phone engineer_phone from visits v left join users e on e.id = v.engineer_id
        where v.ticket_id = t.id and v.status <> 'cancelled' order by v.seq desc limit 1) cv on true
    where t.id = any($1::int[])`, [page.map((x) => x.ticketId)])).map((t) => [t.id as number, t]));
  const today = local(now).startOf('day').toJSDate();
  const visits = [...tickets.values()].filter((t) => t.cur && ['planned', 'in_progress'].includes(t.cur.status) && everyone(t.cur).includes(user.id)
    && t.cur.scheduledAt >= today && t.cur.scheduledAt <= endOfDay).length;

  return {
    scope, tab: q.tab, tabs: { todo: todo.length, waiting: waiting.length, paused: hold.length }, myVisitsToday: visits,
    total: hit.length, groups: { now: hit.filter((x) => x.group === 'now').length, today: hit.filter((x) => x.group === 'today').length, later: hit.filter((x) => x.group === 'later').length },
    countries: [...countries].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'zh')),
    rows: page.filter((x) => detail.has(x.ticketId)).map(({ items: list, ...x }) => ({
      ...x, ticket: detail.get(x.ticketId),
      items: list?.map((i) => ({
        key: i.key, kind: i.kind, text: i.text, visitId: i.visitId, partId: i.partId, closures: i.closures, unowned: !!i.unowned,
        mine: isMine(i, user), who: isMine(i, user) ? null : holderName(i, people), can: !i.action || can(user, i.action),
      })),
    })),
  };
}

/**
 * 工单页的“下一步”：这张工单现在有哪些事，各由谁处理。先列自己的，再按截止时间排。
 * 卡单没到跟进时间的也列出来，标上 later：不用现在做，但是仍然可以做。
 */
export async function ticketNext(user: User, ticketId: number) {
  const { now, people, tickets, items } = await loadBoard(pool, user, ticketId, true);
  const t = tickets.get(ticketId);
  const wait = (i: TodoItem) => !!i.pausable && !!t && paused(t, now);
  const list = items.map((i) => ({ i, later: wait(i), mine: isMine(i, user), deadline: deadlineOf(i, t), since: i.since }))
    // 清单常常和别的事同一个截止时间，排在后面
    .sort((a, b) => Number(a.later) - Number(b.later) || Number(b.mine) - Number(a.mine) || Number(a.i.kind === 'checklist') - Number(b.i.kind === 'checklist') || later(a, b));
  return {
    items: list.map(({ i, mine, later: wait, deadline }) => ({
      key: i.key, kind: i.kind, text: i.text, visitId: i.visitId, partId: i.partId, closures: i.closures, unowned: !!i.unowned, aside: !!i.aside,
      mine, who: mine ? null : holderName(i, people), can: !i.action || can(user, i.action), later: wait, deadline, since: i.since,
    })),
    /** 没有人需要马上动手时，写明在等什么 */
    quiet: t ? quietReason(t, people, now) : null,
    nudge: can(user, 'edit') && list.some(({ i, mine, later: wait }) => !i.aside && !wait && !mine && holders(i, people).some((id) => id !== user.id)),
  };
}

/** 催一下：给现在该处理的人发站内通知。催谁由这里算，30 分钟内一张工单只能催一次。 */
export async function nudge(user: User, ticketId: number): Promise<{ names: string[] }> {
  if (!can(user, 'edit')) throw forbidden();
  return mutate(user, ticketId, '催办', async (ctx) => {
    requireOpen(ctx.ticket);
    const last = await one(ctx.db, `
      select a.created_at, u.name from audit_log a left join users u on u.id = a.user_id
      where a.ticket_id = $1 and a.action = '催办' and a.created_at > now() - interval '30 minutes' order by a.id desc limit 1`, [ticketId]);
    if (last) throw conflict('nudged', `${last.name}${on(last.createdAt, new Date())} 已经催过，30 分钟内不用再催`);
    const { now, people, tickets, items } = await loadBoard(ctx.db, user, ticketId);
    const flow = items.filter((i) => !i.aside);
    const texts = new Map<number, string[]>();
    for (const i of flow) if (!isMine(i, user)) for (const id of holders(i, people)) if (id !== user.id) texts.set(id, [...(texts.get(id) ?? []), i.text]);
    if (!texts.size) {
      const own = flow.find((i) => isMine(i, user));
      throw conflict('nobody', own ? `现在等你自己处理：${own.text}` : `现在没有人需要催：${quietReason(tickets.get(ticketId)!, people, now)}`);
    }
    for (const [id, list] of texts) await notify(ctx.db, [id], ticketId, `${user.name}催办 ${ctx.ticket.number}：${list.join('；')}`);
    const names = [...texts.keys()].map((id) => people.get(id)!.name);
    ctx.setNote(`提醒了 ${names.join('、')}`);
    return { names };
  });
}
