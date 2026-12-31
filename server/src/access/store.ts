import { insert, many, one, pool, tx, update, type Db, type Row } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { can, seesAllTickets, visibleSql, type User } from '../permissions.ts';
import { crewSql, type CrewMember } from '../crew.ts';
import { KEYS, logSeen, PERSONAL, present, reveal, seal, SEALED, unseal, type Personal } from './personal.ts';
import { checkPlan, move, splitNames, STATUS, type PersonInput, type Status } from './rules.ts';

const PAGE = 20;
export interface Filter { siteId?: number; projectId?: number; status?: Status; from?: string; to?: string; q: string; page: number }
export interface RequestInput { siteId: number; projectId?: number | null; ticketId?: number | null; reason: string; plannedIn: Date; plannedOut: Date; note?: string | null; people: (PersonInput & Personal & { id?: number; copyFrom?: number })[] }
type Someone = RequestInput['people'][number];

/** people 里带着加密的内容，返回给页面之前要经过 present 或 reveal。
 * 一线只能看有自己名字的申请。r 是申请，param 是用户编号 */
const mine = (user: User, param: string) => (seesAllTickets(user) ? `${param}::int is not null` : `exists (select 1 from access_people me where me.request_id = r.id and me.user_id = ${param}::int)`);
const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

function conditions(user: User, f: Filter, tz: string) {
  const args: unknown[] = [user.id];
  const p = (v: unknown) => `$${args.push(v)}`;
  const where = [mine(user, '$1')];
  if (f.siteId) where.push(`r.site_id = ${p(f.siteId)}`);
  if (f.projectId) where.push(`r.project_id = ${p(f.projectId)}`);
  // 日期按机房当地算。跨天的，只要有一天在范围里就显示
  const zone = f.from || f.to ? `coalesce(nullif(s.timezone, ''), ${p(tz)})` : '';
  if (f.from) where.push(`(r.planned_out at time zone ${zone})::date >= ${p(f.from)}::date`);
  if (f.to) where.push(`(r.planned_in at time zone ${zone})::date <= ${p(f.to)}::date`);
  const person = f.status ? `a.status = ${p(f.status)}` : 'true';
  if (f.q) {
    const q = p(like(f.q));
    const ticket = `(t.id is not null and ${visibleSql(user, '$1')} and (t.number ilike ${q} or t.sr ilike ${q}))`;
    where.push(`(${ticket} or exists (select 1 from access_people a left join users u on u.id = a.user_id where a.request_id = r.id and (coalesce(u.name, a.name) ilike ${q} or a.company ilike ${q})))`);
  }
  if (f.status) where.push(`exists (select 1 from access_people a where a.request_id = r.id and ${person})`);
  return { args, where: where.join(' and '), person };
}
const PEOPLE = (cond: string) => `(select coalesce(json_agg(json_build_object('id', a.id, 'userId', a.user_id, 'name', coalesce(u.name, a.name), 'company', a.company, 'status', a.status, 'reason', a.reason, 'actualIn', a.actual_in, 'actualOut', a.actual_out, 'idSealed', a.id_sealed, 'visaSealed', a.visa_sealed, 'phoneSealed', a.phone_sealed) order by a.position, a.id), '[]')
  from access_people a left join users u on u.id = a.user_id where a.request_id = r.id and ${cond})`;
const FROM = 'access_requests r join sites s on s.id = r.site_id left join projects pr on pr.id = r.project_id left join end_customers ec on ec.id = pr.end_customer_id left join tickets t on t.id = r.ticket_id';
const columns = (user: User, people: string) => `r.id, r.site_id, s.name site_name, s.country, s.timezone, r.project_id, pr.name project_name, ec.name customer_name, r.reason, r.planned_in, r.planned_out, r.note, r.version,
  case when ${visibleSql(user, '$1')} then t.id end ticket_id, case when ${visibleSql(user, '$1')} then t.number end ticket_number,
  ${PEOPLE(people)} people, (select count(*)::int from access_people a where a.request_id = r.id) people_total`;

export async function list(user: User, f: Filter, tz: string, all = false) {
  const c = conditions(user, f, tz);
  const total = (await one<{ n: number }>(pool, `select count(*)::int n from ${FROM} where ${c.where}`, c.args))!.n;
  const rows = await many(pool, `select ${columns(user, c.person)} from ${FROM} where ${c.where} order by r.planned_in ${f.from ? '' : 'desc'}, r.id ${all ? 'limit 20000' : `limit ${PAGE} offset ${(f.page - 1) * PAGE}`}`, c.args);
  return { total, page: f.page, size: PAGE, rows: all ? rows : present(user, rows) };
}

export async function detail(user: User, id: number) {
  const r = await one(pool, `select ${columns(user, 'true')}, cb.name created_by_name, r.created_at from ${FROM} left join users cb on cb.id = r.created_by where r.id = $2 and ${mine(user, '$1')}`, [user.id, id]);
  if (!r) throw notFound('找不到这张申请');
  const log = await many(pool, 'select l.id, l.action, l.changes, l.created_at, u.name user_name from access_log l left join users u on u.id = l.user_id where l.request_id = $1 order by l.id desc limit 200', [id]);
  // 关联的工单看不到时，修改记录里的工单号也不给
  if (!r.ticketId) for (const l of log) l.changes = l.changes.filter((c: Row) => c.field !== '工单');
  return { ...present(user, [r])[0], canEdit: can(user, 'access'), log };
}

/** 完整的证件号码、签证和电话。先留记录，再返回 */
export async function personal(user: User, id: number) {
  const r = await one(pool, `select ${PEOPLE('true')} people from access_requests r where r.id = $2 and ${mine(user, '$1')}`, [user.id, id]);
  if (!r) throw notFound('找不到这张申请');
  const rows = reveal(user, r.people);
  if (rows.length) await logSeen(user, '查看证件和电话', [{ requestId: id, names: rows.map((p) => p.name) }]);
  return { rows };
}
/** 导出含证件的名单。每张申请各留一条记录 */
export async function personalExport(user: User, rows: Row[]) {
  const seen = rows.map((r) => ({ requestId: r.id as number, shown: reveal(user, r.people) })).filter((x) => x.shown.length);
  await logSeen(user, '导出证件和电话', seen.map((x) => ({ requestId: x.requestId, names: x.shown.map((p) => p.name) })));
  return new Map(seen.flatMap((x) => x.shown.map((p) => [p.id, p] as const)));
}
/** 复制以前的登记时带上原来的内容。人对不上的不带 */
async function copied(db: Db, people: Someone[]): Promise<Map<number, Row>> {
  const from = people.flatMap((p) => (p.copyFrom ? [p.copyFrom] : []));
  return new Map((from.length ? await many(db, 'select id, user_id, name, id_sealed, visa_sealed, phone_sealed from access_people where id = any($1)', [from]) : []).map((r) => [r.id as number, r]));
}
const samePerson = (old: Row, p: Someone) => (p.userId ? old.userId === p.userId : !old.userId && old.name.toLowerCase() === p.name.toLowerCase());

/** 检查并整理：系统里的人以账号的姓名为准 */
async function prepare(db: Db, user: User, b: RequestInput): Promise<Someone[]> {
  const ids = b.people.flatMap((p) => (p.userId ? [p.userId] : []));
  const names = new Map((await many(db, 'select id, name from users where id = any($1)', [ids])).map((u) => [u.id, u.name]));
  if (names.size !== new Set(ids).size) throw badRequest('选的人不存在');
  const people = b.people.map((p) => ({ ...p, name: p.userId ? names.get(p.userId)! : p.name.trim().replace(/\s+/g, ' '), company: p.company || null }));
  const issues = checkPlan({ ...b, people });
  if (issues.length) throw badRequest(issues.map((i) => i.message).join('；'), { issues });
  if (!(await one(db, 'select 1 from sites where id = $1', [b.siteId]))) throw badRequest('机房不存在');
  if (b.projectId && !(await one(db, 'select 1 from projects where id = $1', [b.projectId]))) throw badRequest('项目不存在');
  if (b.ticketId && !(await one(db, `select 1 from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [b.ticketId, user.id]))) throw badRequest('找不到关联的工单');
  return people;
}

/** 同一个人在同一机房时间重叠的其他申请 */
export async function overlaps(db: Db, b: Pick<RequestInput, 'siteId' | 'plannedIn' | 'plannedOut'>, people: PersonInput[], not = 0): Promise<{ name: string; plannedIn: Date; plannedOut: Date; requestId: number }[]> {
  return many(db, `
    select distinct on (r.id, lower(a.name)) coalesce(u.name, a.name) name, r.planned_in, r.planned_out, r.id request_id
    from access_people a join access_requests r on r.id = a.request_id left join users u on u.id = a.user_id
    where r.site_id = $1 and r.id <> $2 and r.planned_in < $4 and r.planned_out > $3 and a.status not in ('rejected', 'cancelled', 'left')
      and (a.user_id = any($5) or a.user_id is null and lower(a.name) = any($6)) order by r.id, lower(a.name) limit 20`,
  [b.siteId, not, b.plannedIn, b.plannedOut, people.flatMap((p) => (p.userId ? [p.userId] : [])), people.filter((p) => !p.userId).map((p) => p.name.toLowerCase())]) as Promise<any>;
}
async function warn(db: Db, b: RequestInput, people: PersonInput[], confirmed: boolean, not = 0) {
  if (confirmed) return;
  const hit = await overlaps(db, b, people, not);
  if (hit.length) throw conflict('overlap', `${[...new Set(hit.map((h) => h.name))].join('、')} 在这个机房已经有时间重叠的登记，还要保存吗？`, hit);
}
const log = (db: Db, user: User, requestId: number, action: string, changes: object[]) => insert(db, 'access_log', { requestId, userId: user.id, action, changes: JSON.stringify(changes) });

export async function create(user: User, b: RequestInput, confirmed: boolean): Promise<{ id: number }> {
  return tx(async (db) => {
    const people = await prepare(db, user, b);
    await warn(db, b, people, confirmed);
    const r = await insert(db, 'access_requests', { siteId: b.siteId, projectId: b.projectId, ticketId: b.ticketId, reason: b.reason, plannedIn: b.plannedIn, plannedOut: b.plannedOut, note: b.note, createdBy: user.id });
    const old = await copied(db, people);
    for (const [position, p] of people.entries()) {
      const from = p.copyFrom ? old.get(p.copyFrom) : undefined;
      const kept = from && samePerson(from, p) ? from : null;
      await insert(db, 'access_people', { requestId: r.id, position, userId: p.userId, name: p.name, company: p.company, ...Object.fromEntries(KEYS.map((k) => [SEALED[k], p[k] === undefined ? kept?.[SEALED[k]] ?? null : seal(k, p[k])])) });
    }
    await log(db, user, r.id, '新建', [{ field: '人员', from: null, to: people.map((p) => p.name).join('、') }]);
    return { id: r.id };
  });
}

const nameOf = async (db: Db, table: 'sites' | 'projects', id: number | null) => (id ? (await one(db, `select name from ${table} where id = $1`, [id]))?.name : null);
export async function edit(user: User, id: number, version: number, b: RequestInput, confirmed: boolean) {
  return tx(async (db) => {
    const old = await one(db, 'select * from access_requests where id = $1 for update', [id]);
    if (!old) throw notFound('找不到这张申请');
    if (old.version !== version) throw conflict('version', '刚刚有人改过这张申请，请先看一下再修改。你填的内容还在');
    const people = await prepare(db, user, b);
    await warn(db, b, people, confirmed, id);
    const changes: object[] = [];
    if (old.siteId !== b.siteId) changes.push({ field: '机房', from: await nameOf(db, 'sites', old.siteId), to: await nameOf(db, 'sites', b.siteId) });
    if (old.projectId !== (b.projectId ?? null)) changes.push({ field: '项目', from: await nameOf(db, 'projects', old.projectId), to: await nameOf(db, 'projects', b.projectId ?? null) });
    if (old.ticketId !== (b.ticketId ?? null)) {
      const n = new Map((await many(db, 'select id, number from tickets where id = any($1)', [[old.ticketId, b.ticketId].filter(Boolean)])).map((t) => [t.id, t.number]));
      changes.push({ field: '工单', from: n.get(old.ticketId) ?? null, to: n.get(b.ticketId) ?? null });
    }
    for (const [k, label] of [['reason', '事由'], ['plannedIn', '计划入室'], ['plannedOut', '计划离开'], ['note', '备注']] as const) {
      const [from, to] = [old[k] ?? null, b[k] ?? null];
      if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ field: label, from, to });
    }
    const had = await many(db, 'select id, name, user_id, company, status, id_sealed, visa_sealed, phone_sealed from access_people where request_id = $1', [id]);
    const byId = new Map(had.map((p) => [p.id, p]));
    const keep = new Set(people.flatMap((p) => (p.id ? [p.id] : [])));
    if ([...keep].some((x) => !byId.has(x))) throw badRequest('名单里有人已经不在这张申请里，请刷新后再改');
    const gone = had.filter((p) => !keep.has(p.id));
    const inside = gone.filter((p) => p.status === 'entered' || p.status === 'left');
    if (inside.length) throw badRequest(`${inside.map((p) => p.name).join('、')} 已经入室，不能从名单里去掉`);
    if (gone.length) { await db.query('delete from access_people where id = any($1)', [gone.map((p) => p.id)]); changes.push({ field: '去掉人员', from: gone.map((p) => p.name).join('、'), to: null }); }
    // 几个人互换姓名时，先让出原来的名字，中间就不会撞上“不能重复”
    const renamed = people.filter((p) => p.id && (byId.get(p.id)!.name !== p.name || byId.get(p.id)!.company !== p.company || byId.get(p.id)!.userId !== (p.userId ?? null))).map((p) => p.id);
    if (renamed.length) await db.query(`update access_people set user_id = null, name = '~' || id where id = any($1)`, [renamed]);
    const added: string[] = [];
    for (const [position, p] of people.entries()) {
      const prev = p.id ? byId.get(p.id)! : null;
      if (!prev) { await insert(db, 'access_people', { requestId: id, position, userId: p.userId, name: p.name, company: p.company, ...Object.fromEntries(KEYS.map((k) => [SEALED[k], seal(k, p[k])])) }); added.push(p.name); continue; }
      if (prev.name !== p.name || prev.company !== p.company) changes.push({ field: '人员', from: [prev.name, prev.company].filter(Boolean).join('，'), to: [p.name, p.company].filter(Boolean).join('，') });
      // 没有提交的保持原样。换成了另一个账号，就不能留着前一个人的证件
      const other = prev.userId && prev.userId !== (p.userId ?? null);
      const sealed: Row = {};
      for (const k of KEYS) {
        const next = p[k] === undefined ? (other ? null : undefined) : p[k];
        if (next === undefined || next === unseal(k, prev[SEALED[k]])) continue;
        sealed[SEALED[k]] = seal(k, next);
        // 只记改过，不记内容
        changes.push({ field: `${p.name}的${PERSONAL[k]}`, from: null, to: !next ? '已清除' : prev[SEALED[k]] ? '已修改' : '已填写' });
      }
      await update(db, 'access_people', p.id!, { position, userId: p.userId ?? null, name: p.name, company: p.company, ...sealed });
    }
    if (added.length) changes.push({ field: '增加人员', from: null, to: added.join('、') });
    // 时间或机房变了，原来的批准就不算数了
    const again = old.siteId !== b.siteId || +old.plannedIn !== +b.plannedIn || +old.plannedOut !== +b.plannedOut
      ? await many(db, `update access_people set status = 'todo', reason = null where request_id = $1 and status in ('submitted', 'approved') returning name`, [id]) : [];
    if (again.length) changes.push({ field: '状态', from: '已提交或已批准', to: `待申请：${again.map((p) => p.name).join('、')}，因为机房或时间改了` });
    if (changes.length) {
      await db.query('update access_requests set site_id = $2, project_id = $3, ticket_id = $4, reason = $5, planned_in = $6, planned_out = $7, note = $8, version = version + 1, updated_at = now() where id = $1',
        [id, b.siteId, b.projectId ?? null, b.ticketId ?? null, b.reason, b.plannedIn, b.plannedOut, b.note ?? null]);
      await log(db, user, id, '修改', changes);
    }
    return { id, reset: again.length };
  });
}

/** 逐个人判断能不能改，一个人不行不影响别人。from 是页面上看到的状态，别人刚改过时不覆盖 */
export async function setStatus(user: User, b: { people: { id: number; from: Status }[]; status: Status; reason?: string | null; at?: Date | null }) {
  const office = can(user, 'access');
  if (!office && !(['entered', 'left'] as Status[]).includes(b.status)) throw forbidden('只能登记自己的入室和离开');
  const want = new Map(b.people.map((p) => [p.id, p.from]));
  return tx(async (db) => {
    // 按编号顺序锁住，两个人同时批量改时不会互相等
    const rows = await many(db, `select a.*, coalesce(u.name, a.name) shown from access_people a join access_requests r on r.id = a.request_id left join users u on u.id = a.user_id where a.id = any($1) and ${mine(user, '$2')} order by a.request_id, a.id for update of r, a`, [[...want.keys()], user.id]);
    const failed: { id: number; name: string | null; message: string }[] = [...want.keys()].filter((id) => !rows.some((r) => r.id === id)).map((id) => ({ id, name: null, message: '找不到这个人' }));
    const changes = new Map<number, object[]>();
    let done = 0;
    for (const p of rows) {
      const no = (message: string) => failed.push({ id: p.id, name: p.shown, message });
      if (!office && p.userId !== user.id) { no('只能登记自己的'); continue; }
      if (p.status !== want.get(p.id)) { no(`刚刚有人改成了${STATUS[p.status as Status]}`); continue; }
      const next = move(p as any, b.status, b);
      if (typeof next === 'string') { no(next); continue; }
      // next 里可能带着整行内容（登记离开、改回已入室），只写会变的几列
      await update(db, 'access_people', p.id, { status: next.status, reason: next.reason, actualIn: next.actualIn, actualOut: next.actualOut });
      changes.set(p.requestId, [...(changes.get(p.requestId) ?? []), { field: p.shown, from: STATUS[p.status as Status], to: STATUS[b.status], at: next.status === 'left' ? next.actualOut : next.status === 'entered' ? next.actualIn : null, reason: b.reason || null }]);
      done++;
    }
    for (const [id, c] of changes) {
      await db.query('update access_requests set version = version + 1, updated_at = now() where id = $1', [id]);
      await log(db, user, id, '改状态', c);
    }
    return { done, failed };
  });
}

/** 工单页：关联的申请，以及新建时预填的内容。事由不带工单标题，因为同行的人不一定能看这张工单 */
export async function forTicket(user: User, ticketId: number) {
  const t = await one(pool, `select t.id, t.number, t.site_id, t.project_id from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [ticketId, user.id]);
  if (!t) throw notFound();
  const rows = await many(pool, `select ${columns(user, 'true')} from ${FROM} where r.ticket_id = $2 and ${mine(user, '$1')} order by r.planned_in desc, r.id desc limit 20`, [user.id, ticketId]).then((x) => present(user, x));
  const v = await one(pool, `
    select v.scheduled_at, v.planned_minutes, v.external_people, ${crewSql('v')} crew from visits v
    where v.ticket_id = $1 and v.status in ('planned', 'in_progress') order by v.seq desc limit 1`, [ticketId]);
  const people: PersonInput[] = !v ? [] : [
    ...v.crew.map((c: CrewMember) => ({ userId: c.userId, name: c.name, company: null })),
    ...splitNames(v.externalPeople).map((name) => ({ userId: null, name, company: null })),
  ];
  const at: Date | null = v?.scheduledAt ?? null;
  return { canEdit: can(user, 'access'), rows, prefill: { siteId: t.siteId, projectId: t.projectId, ticketId: t.id, ticketNumber: t.number, plannedIn: at, plannedOut: at && new Date(+at + (v!.plannedMinutes ?? 240) * 60_000), reason: '设备维修', people } };
}
