import { insert, many, one, pool, tx, update, type Db, type Row } from '../db.ts';
import { AppError, badRequest, conflict, notFound } from '../errors.ts';
import { makeRedact } from '../messages.ts';
import { can, visibleSql, type User } from '../permissions.ts';
import { mutate } from '../tickets.ts';

export const LEVELS = ['P1', 'P2', 'P3', 'P4'] as const;
const PAGE = 20;
const clip = (parts: unknown[]) => parts.flat().filter(Boolean).join('\n').slice(0, 5_000_000);

// ---------- 附件 ----------

const FILE = `'id', f.id, 'filename', f.filename, 'mime', f.mime, 'size', f.size, 'textState', f.text_state`;
const filesOf = (column: 'sop_version_id' | 'case_id', id: string) =>
  `(select coalesce(json_agg(json_build_object(${FILE}) order by l.position), '[]') from knowledge_links l join knowledge_files f on f.id = l.file_id where l.${column} = ${id})`;

/** 关联附件，返回附件名和里面的文字，用来搜索。只能用自己刚上传的，或者已经公开在库里的 */
async function link(db: Db, user: User, to: { sopVersionId: number } | { caseId: number }, files: number[]): Promise<string[]> {
  if (!files.length) return [];
  const rows = await many(db, `
    select f.id, f.filename, f.content from knowledge_files f
    where f.id = any($1) and (f.uploaded_by = $2 or exists (select 1 from knowledge_links l where l.file_id = f.id)) order by array_position($1, f.id) for share`, [files, user.id]);
  if (rows.length !== files.length) throw badRequest('有附件已经不在了，请重新上传');
  for (const [position, f] of rows.entries()) await insert(db, 'knowledge_links', { fileId: f.id, ...to, position });
  return [...rows.map((f) => f.filename), ...rows.map((f) => f.content)];
}

// ---------- 搜索 ----------

const like = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;
interface Filter { q: string; vendor?: string; faultType?: string; kind?: string; state?: string; level?: string; off?: boolean; page: number }

async function search(table: 'sops' | 'fault_cases', f: Filter, columns: string) {
  const args: unknown[] = [];
  const p = (v: unknown) => `$${args.push(v)}`;
  const where = [f.off ? 'true' : 'k.active'];
  const words = f.q.split(/\s+/).filter(Boolean).slice(0, 5);
  for (const w of words) where.push(`k.search ilike ${p(like(w))}`);
  // SOP 的厂商和故障类型写在版本上
  const from = table === 'sops' ? 'sops k join sop_versions v on v.sop_id = k.id and v.version = k.version' : 'fault_cases k';
  const c = table === 'sops' ? 'v' : 'k';
  if (f.vendor) where.push(`lower(${p(f.vendor)}) in (select lower(x) from unnest(${c}.vendors) x)`);
  if (f.faultType) where.push(`${p(f.faultType)} = any(${c}.fault_types)`);
  if (f.kind) where.push(`k.kind = ${p(f.kind)}`);
  if (f.state) where.push(`k.state = ${p(f.state)}`);
  if (f.level) where.push(`k.level = ${p(f.level)}`);
  const total = (await one<{ n: number }>(pool, `select count(*)::int n from ${from} where ${where.join(' and ')}`, args))!.n;
  const w = p(words[0] ?? '');
  // 先取出这一页，再到正文里找命中的位置。命中在标题里就不用再截一段
  const rows = await many(pool, `
    select x.*, u.name updated_by_name, case when ${w} <> '' and at > length(x.title) then substring(x.search from greatest(at - 60, 1) for 120 + length(${w})) end snippet
    from (select k.*, ${columns}, position(lower(${w}) in lower(k.search)) at from ${from} where ${where.join(' and ')}
      order by ${words.length ? `(k.title ilike ${p(like(words[0]))}) desc,` : ''} k.updated_at desc, k.id desc limit ${PAGE} offset ${(f.page - 1) * PAGE}) x
    left join users u on u.id = x.by_id
    ${words.length ? `order by (x.title ilike $${args.length}) desc, x.updated_at desc, x.id desc` : 'order by x.updated_at desc, x.id desc'}`, args);
  for (const r of rows) { delete r.search; delete r.at; delete r.byId; }
  return { total, page: f.page, size: PAGE, rows };
}
export const listSops = async (f: Filter) => ({
  ...await search('sops', f, `v.summary, v.url, v.vendors, v.models, v.fault_types, v.created_by by_id, ${filesOf('sop_version_id', 'v.id')} files`),
  kinds: (await many<{ kind: string }>(pool, 'select distinct kind from sops where active order by kind')).map((r) => r.kind),
});
export const listCases = (f: Filter) => search('fault_cases', f, `k.updated_by by_id, ${filesOf('case_id', 'k.id')} files`)
  .then((r) => ({ ...r, rows: r.rows.map(({ cause: _c, solution: _s, createdBy: _b, updatedBy: _u, sourceTicketId: _t, ...x }) => x) }));

// ---------- SOP ----------

export interface SopInput {
  title: string; kind: string; summary?: string | null; body: string; url?: string | null;
  vendors: string[]; models: string[]; faultTypes: string[]; files: number[]; note?: string | null;
}
const need1 = (b: SopInput) => { if (!b.body.trim() && !b.url && !b.files.length) throw badRequest('正文、链接和附件至少要有一样'); };

async function addVersion(db: Db, user: User, sopId: number, version: number, b: SopInput): Promise<void> {
  const v = await insert(db, 'sop_versions', {
    sopId, version, summary: b.summary, body: b.body, url: b.url, vendors: b.vendors, models: b.models, faultTypes: b.faultTypes, note: b.note, createdBy: user.id,
  });
  const text = await link(db, user, { sopVersionId: v.id }, b.files);
  await db.query('update sops set title = $2, kind = $3, version = $4, search = $5, active = true, updated_at = now() where id = $1',
    [sopId, b.title, b.kind, version, clip([b.title, b.kind, b.summary, b.models, b.body, text])]);
}

async function sameName(db: Db, title: string, kind: string, not = 0): Promise<Row | undefined> {
  return one(db, 'select id, title, kind, version, active from sops where lower(title) = lower($1) and lower(kind) = lower($2) and id <> $3', [title, kind, not]);
}
/** 同名时让人决定是不是发布成新版本，不多出一份 */
const taken = (s: Row | undefined) => conflict('sop_exists', '已经有这份 SOP，是否作为新版本发布？', s && { id: s.id, title: s.title, kind: s.kind, version: s.version, active: s.active });
async function onTaken<T>(b: { title: string; kind: string }, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (err: any) {
    if (err.code === '23505' && err.constraint === 'sops_name') throw taken(await sameName(pool, b.title, b.kind));
    throw err;
  }
}

export async function createSop(user: User, b: SopInput): Promise<{ id: number; version: number }> {
  need1(b);
  return onTaken(b, () => tx(async (db) => {
    const old = await sameName(db, b.title, b.kind);
    if (old) throw taken(old);
    const s = await insert(db, 'sops', { title: b.title, kind: b.kind, createdBy: user.id });
    await addVersion(db, user, s.id, 1, b);
    return { id: s.id, version: 1 };
  }));
}

async function lock(db: Db, id: number, version: number): Promise<Row> {
  const s = await one(db, 'select * from sops where id = $1 for update', [id]);
  if (!s) throw notFound('找不到这份 SOP');
  if (s.version !== version) throw conflict('version', `刚刚有人发布了第 ${s.version} 版，请先看一下再修改。你填的内容还在`, { version: s.version });
  return s;
}
export async function publishSop(user: User, id: number, version: number, b: SopInput) {
  need1(b);
  return onTaken(b, () => tx(async (db) => {
    await lock(db, id, version);
    const old = await sameName(db, b.title, b.kind, id);
    if (old) throw conflict('duplicate', `已经有另一份叫「${old.title}」的 SOP，请换一个标题或类型`);
    await addVersion(db, user, id, version + 1, b);
    return { id, version: version + 1 };
  }));
}

const versionInput = async (db: Db, s: Row, version: number): Promise<SopInput> => {
  const v = await one(db, `select v.*, array(select file_id from knowledge_links where sop_version_id = v.id order by position) files from sop_versions v where sop_id = $1 and version = $2`, [s.id, version]);
  if (!v) throw notFound('没有这个版本');
  return { title: s.title, kind: s.kind, summary: v.summary, body: v.body, url: v.url, vendors: v.vendors, models: v.models, faultTypes: v.faultTypes, files: v.files };
};
export async function restoreSop(user: User, id: number, version: number, from: number) {
  return tx(async (db) => {
    const s = await lock(db, id, version);
    if (from === version) throw badRequest('这已经是当前版本');
    await addVersion(db, user, id, version + 1, { ...await versionInput(db, s, from), note: `恢复自第 ${from} 版` });
    return { id, version: version + 1 };
  });
}
export async function toggle(table: 'sops' | 'fault_cases', id: number, active: boolean) {
  const r = await one(pool, `update ${table} set active = $2 where id = $1 returning id`, [id, active]);
  if (!r) throw notFound();
  return { id, active };
}

export async function getSop(id: number, version?: number) {
  const s = await one(pool, `
    select s.id, s.title, s.kind, s.active, s.version current_version, v.id vid, v.version, v.summary, v.body, v.url, v.vendors, v.models, v.fault_types, v.note, v.created_at, u.name created_by_name,
      ${filesOf('sop_version_id', 'v.id')} files
    from sops s join sop_versions v on v.sop_id = s.id and v.version = coalesce($2, s.version) left join users u on u.id = v.created_by where s.id = $1`, [id, version ?? null]);
  if (!s) throw notFound('找不到这份 SOP');
  delete s.vid;
  const versions = await many(pool, 'select v.version, v.note, v.created_at, u.name created_by_name from sop_versions v left join users u on u.id = v.created_by where v.sop_id = $1 order by v.version desc', [id]);
  return { ...s, versions };
}

// ---------- 故障案例 ----------

export interface CaseInput {
  title: string; symptom: string; cause?: string | null; solution?: string | null; level?: string | null; state: 'open' | 'solved';
  vendors: string[]; models: string[]; faultTypes: string[]; files: number[]; sourceTicketId?: number | null;
}
const caseRow = (b: CaseInput): Row => ({ title: b.title, symptom: b.symptom, cause: b.cause ?? null, solution: b.solution ?? null, level: b.level ?? null, state: b.state, vendors: b.vendors, models: b.models, faultTypes: b.faultTypes });
export const caseText = (b: Omit<CaseInput, 'files'>) => clip([b.title, b.models, b.symptom, b.cause, b.solution]);

async function sourceOk(user: User, ticketId: number | null | undefined): Promise<void> {
  if (ticketId && !(await one(pool, `select 1 from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [ticketId, user.id]))) throw badRequest('找不到来源工单');
}
const solvedNeeds = (b: CaseInput) => { if (b.state === 'solved' && !b.solution) throw badRequest('标为已解决时，请写上处理办法'); };

export async function createCase(user: User, b: CaseInput): Promise<{ id: number }> {
  solvedNeeds(b);
  await sourceOk(user, b.sourceTicketId);
  return tx(async (db) => {
    const c = await insert(db, 'fault_cases', { ...caseRow(b), sourceTicketId: b.sourceTicketId, createdBy: user.id, updatedBy: user.id });
    const text = await link(db, user, { caseId: c.id }, b.files);
    await update(db, 'fault_cases', c.id, { search: clip([caseText(b), text]) });
    return { id: c.id };
  });
}
export async function editCase(user: User, id: number, version: number, b: CaseInput) {
  solvedNeeds(b);
  return tx(async (db) => {
    const c = await one(db, 'select version from fault_cases where id = $1 for update', [id]);
    if (!c) throw notFound('找不到这个案例');
    if (c.version !== version) throw conflict('version', '刚刚有人改过这个案例，请先看一下再修改。你填的内容还在');
    // 先关联新的再去掉旧的，留下来的附件才认得出是库里已有的
    const had = await many<{ fileId: number }>(db, 'select file_id from knowledge_links where case_id = $1', [id]);
    const own = new Set(had.map((x) => x.fileId));
    const fresh = b.files.filter((f) => !own.has(f));
    await link(db, user, { caseId: id }, fresh);
    await db.query('delete from knowledge_links where case_id = $1 and not (file_id = any($2))', [id, b.files]);
    await db.query('update knowledge_links set position = array_position($2::int[], file_id) where case_id = $1', [id, b.files]);
    const files = await many(db, 'select f.filename, f.content from knowledge_links l join knowledge_files f on f.id = l.file_id where l.case_id = $1 order by l.position', [id]);
    await update(db, 'fault_cases', id, { ...caseRow(b), version: version + 1, updatedBy: user.id, updatedAt: new Date(), search: clip([caseText(b), files.map((f) => f.filename), files.map((f) => f.content)]) });
    return { id, version: version + 1 };
  });
}
export async function getCase(user: User, id: number) {
  const c = await one(pool, `
    select c.id, c.title, c.symptom, c.cause, c.solution, c.level, c.state, c.vendors, c.models, c.fault_types, c.active, c.version, c.created_at, c.updated_at, cb.name created_by_name, ub.name updated_by_name,
      ${filesOf('case_id', 'c.id')} files, t.id source_ticket_id, t.number source_ticket_number
    from fault_cases c left join users cb on cb.id = c.created_by left join users ub on ub.id = c.updated_by
      left join tickets t on t.id = c.source_ticket_id and $2::int is not null and ${visibleSql(user, '$2')}
    where c.id = $1`, [id, user.id]);
  if (!c) throw notFound('找不到这个案例');
  return c;
}

/** 从工单带出案例草稿。案例所有人都能看，所以单号、SN、客户名和人名都换掉 */
export async function draftFrom(user: User, ticketId: number) {
  const t = await one(pool, `
    select t.*, p.vendor, p.name project_name, ec.name customer_name, s.contact site_contact, tam.name tam_name, l2.name l2_name
    from tickets t join projects p on p.id = t.project_id join sites s on s.id = t.site_id left join end_customers ec on ec.id = p.end_customer_id
      left join users tam on tam.id = t.tam_id left join users l2 on l2.id = t.l2_id
    where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [ticketId, user.id]);
  if (!t) throw notFound();
  const visits = await many(pool, `
    select v.findings, v.action_taken, v.result, v.external_people, e.name engineer, u.name support from visits v left join users e on e.id = v.engineer_id left join users u on u.id = v.support_id
    where v.ticket_id = $1 and v.status = 'finished' order by v.seq`, [ticketId]);
  const parts = await many(pool, 'select sn, bad_sn, u.name picked_by from parts p left join users u on u.id = p.picked_by where p.ticket_id = $1', [ticketId]);
  const redact = makeRedact([t.sr, t.number, t.customerNo, t.deviceSn, t.customerName, t.contact, t.siteContact, t.tamName, t.l2Name,
    ...visits.flatMap((v) => [v.engineer, v.support, v.externalPeople]), ...parts.flatMap((p) => [p.sn, p.badSn, p.pickedBy])]);
  const join = (list: (string | null)[]) => redact([...new Set(list.map((x) => x?.trim()).filter(Boolean))].join('\n'));
  return {
    title: redact(t.title), symptom: join([t.description, ...visits.map((v) => v.findings)]), cause: '', solution: join([t.resolution, ...visits.filter((v) => v.result === 'fixed').map((v) => v.actionTaken)]),
    level: null, state: 'open', vendors: [t.vendor], models: t.deviceModel ? [t.deviceModel] : [], faultTypes: t.faultTypes, sourceTicketId: t.id, sourceTicketNumber: t.number,
  };
}

// ---------- 工单上的推荐和关联 ----------

const MATCH = (c: string) => `
  exists (select 1 from unnest(${c}.models) x where lower(trim(x)) = lower(trim(t.device_model))) m,
  ${c}.fault_types && t.fault_types f,
  exists (select 1 from unnest(${c}.vendors) x where lower(x) = lower(p.vendor)) v, cardinality(${c}.vendors) = 0 any_vendor`;
/** 手动关联的排最前。推荐的至少型号或故障类型有一项相同；写明了是别的厂商的，型号也要相同才推荐 */
const related = (user: User, ticketId: number, what: 'sop' | 'case') => {
  const from = what === 'sop' ? 'sops k join sop_versions c on c.sop_id = k.id and c.version = k.version' : 'fault_cases k';
  const c = what === 'sop' ? 'c' : 'k';
  return many(pool, `
    select id, title, ${what === 'sop' ? 'kind, version, summary' : 'level, state'}, active, linked, m same_model, f same_fault from (
      select k.id, k.title, k.active, k.updated_at, ${what === 'sop' ? 'k.kind, k.version, c.summary' : 'k.level, k.state'}, ${MATCH(c)}, tk.ticket_id is not null linked
      from tickets t join projects p on p.id = t.project_id cross join ${from}
        left join ticket_knowledge tk on tk.ticket_id = t.id and tk.${what}_id = k.id
      where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}) x
    where linked or (active and (m or f) and (m or v or any_vendor))
    order by linked desc, m::int * 4 + f::int * 2 + v::int desc, updated_at desc, id desc
    limit (select 5 + count(*) from ticket_knowledge where ticket_id = $1 and ${what}_id is not null)`, [ticketId, user.id]);
};
export async function ticketKnowledge(user: User, ticketId: number) {
  if (!(await one(pool, `select 1 from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [ticketId, user.id]))) throw notFound();
  return { canLink: can(user, 'knowledge'), sops: await related(user, ticketId, 'sop'), cases: await related(user, ticketId, 'case') };
}

export async function linkKnowledge(user: User, ticketId: number, what: { sopId?: number; caseId?: number }, on: boolean): Promise<void> {
  const [table, column, id] = what.sopId ? ['sops', 'sop_id', what.sopId] as const : ['fault_cases', 'case_id', what.caseId!] as const;
  await mutate(user, ticketId, on ? '关联资料' : '取消关联资料', async (ctx) => {
    const k = await one(ctx.db, `select title from ${table} where id = $1`, [id]);
    if (!k) throw notFound('找不到这份资料');
    const r = on
      ? await ctx.db.query(`insert into ticket_knowledge (ticket_id, ${column}, created_by) values ($1, $2, $3) on conflict do nothing`, [ticketId, id, user.id])
      : await ctx.db.query(`delete from ticket_knowledge where ticket_id = $1 and ${column} = $2`, [ticketId, id]);
    // 已经是这样了，不留一条空的修改记录
    if (!r.rowCount) throw new AppError(409, 'no_change', on ? '已经关联过了' : '已经取消关联了');
    ctx.add({ field: what.sopId ? '关联 SOP' : '关联案例', from: on ? null : k.title, to: on ? k.title : null });
  });
}
