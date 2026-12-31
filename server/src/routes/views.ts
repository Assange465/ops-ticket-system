// 工单列表的视图：内置的、自己存的、别人共享的。只存条件，看到哪些工单仍按每个人自己的权限算。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { insert, many, one, pool, tx, update, type Row } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { can, seesAllTickets, type User } from '../permissions.ts';
import * as s from '../schemas.ts';
import { listQuery, TICKET_FROM, ticketFilter } from './tickets.ts';

type Query = Record<string, string>;
interface View { key: string; id: number | null; name: string; query: Query; shared: boolean; mine: boolean; owner: string | null; canEdit: boolean; hidden: boolean; dropped: boolean }

/** 只能看自己工单的人，不需要按 TAM 和客户平台分 */
const BUILTIN: { key: string; name: string; query: Query; office?: boolean }[] = [
  { key: 'all', name: '全部', query: {} },
  { key: 'open', name: '全部未结单', query: { open: '1' } },
  { key: 'mine', name: '我跟的', query: { open: '1', mine: '1' }, office: true },
  { key: 'no-tam', name: '没有指定 TAM', query: { open: '1', tam: 'none' }, office: true },
  { key: 'sla', name: '已超时和快超时', query: { open: '1', sla: 'overdue,at_risk', sort: 'due' } },
  { key: 'today', name: '今天上门', query: { visitIn: 'today', sort: 'visit' } },
  { key: 'customer', name: '待客户关单', query: { status: 'waiting_customer' }, office: true },
];
const OWN_MAX = 30;
const COUNT_VIEWS = 40;
/** 数到这么多就停，页面上显示 99+ */
const COUNT_MAX = 100;

// 页码、每页数量和勾选的工单不算条件
const { page: _page, size: _size, ids: _ids, ...FIELDS } = listQuery.shape;
const fieldOk = (k: string, v: string) => k in FIELDS && FIELDS[k as keyof typeof FIELDS].safeParse(v).success && !(k === 'sort' && v === 'match');

const query = z.record(z.string().max(30), z.string().max(300)).transform((q, ctx) => {
  const kept = Object.entries(q).map(([k, v]) => [k, v.trim()] as const).filter(([, v]) => v);
  for (const [k, v] of kept) if (!fieldOk(k, v)) ctx.addIssue({ code: 'custom', message: `条件“${k}”不能用` });
  return Object.fromEntries(kept) as Query;
});
const body = z.strictObject({ name: s.text(20), query, shared: z.boolean().default(false) });
const key = z.string().regex(/^([a-z-]{1,20}|v\d{1,10})$/);
const prefs = z.strictObject({ default: key.nullable(), hidden: z.array(key).max(200), sorted: z.array(key).max(200) });

const taken = (err: any): never => { throw err.code === '23505' ? conflict('duplicate', '你已经有同名的视图，请换一个名称') : err; };
const keyOf = (id: number) => `v${id}`;

/** 自己的、共享的和内置的，按这个人排的顺序。以后去掉的条件在这里丢掉，旧视图照常能打开 */
async function viewsOf(user: User): Promise<{ rows: View[]; defaultKey: string | null }> {
  const [saved, pref] = await Promise.all([
    many(pool, `select v.id, v.name, v.query, v.shared, v.owner_id, u.name owner_name from saved_views v join users u on u.id = v.owner_id
      where v.owner_id = $1 or v.shared order by v.owner_id = $1 desc, v.id`, [user.id]),
    one(pool, 'select default_key, hidden, sorted from view_prefs where user_id = $1', [user.id]),
  ]);
  const hidden = new Set<string>(pref?.hidden ?? []);
  const rows: View[] = BUILTIN.filter((b) => !b.office || seesAllTickets(user)).map((b) => (
    { key: b.key, id: null, name: b.name, query: b.query, shared: false, mine: false, owner: null, canEdit: false, hidden: hidden.has(b.key), dropped: false }));
  for (const v of saved) {
    // pg 把 jsonb 里的键也原样带回来，值可能是以前版本存的，逐项核对
    const all = Object.entries(v.query as Row).map(([k, x]) => [k, String(x)] as const);
    const kept = all.filter(([k, x]) => fieldOk(k, x));
    const mine = v.ownerId === user.id;
    rows.push({ key: keyOf(v.id), id: v.id, name: v.name, query: Object.fromEntries(kept), shared: v.shared, mine, owner: mine ? null : v.ownerName, canEdit: mine || can(user, 'manage'), hidden: hidden.has(keyOf(v.id)), dropped: kept.length < all.length });
  }
  const at = new Map((pref?.sorted as string[] | undefined ?? []).map((k, i) => [k, i]));
  rows.sort((a, b) => (at.get(a.key) ?? 1e6) - (at.get(b.key) ?? 1e6));
  const def = rows.find((v) => v.key === pref?.defaultKey);
  return { rows, defaultKey: def && !def.hidden ? def.key : null };
}

/** 条件里的项目、机房、客户和人叫什么、停用了没有 */
const NAMES: Record<string, string> = {
  project: 'select id, name, active from projects where id = any($1::int[])', site: 'select id, name, active from sites where id = any($1::int[])',
  customer: 'select id, name, active from end_customers where id = any($1::int[])', people: 'select id, name, active from users where id = any($1::int[])',
};
const KIND: Record<string, string> = { project: 'project', site: 'site', customer: 'customer', tam: 'people', l2: 'people', engineer: 'people' };
async function namesFor(queries: Query[]): Promise<(k: string, v: string) => { name: string; active: boolean } | undefined> {
  const want = new Map<string, Set<number>>();
  for (const q of queries) for (const [k, v] of Object.entries(q)) if (KIND[k] && /^\d+$/.test(v)) want.set(KIND[k], (want.get(KIND[k]) ?? new Set()).add(Number(v)));
  const found = new Map<string, Map<number, any>>();
  await Promise.all([...want].map(async ([kind, ids]) => { found.set(kind, new Map((await many(pool, NAMES[kind]!, [[...ids]])).map((r) => [r.id, r]))); }));
  return (k, v) => found.get(KIND[k] ?? '')?.get(Number(v));
}

export default async function views(app: FastifyInstance) {
  app.get('/views', async (req) => {
    const user = me(req);
    const { rows, defaultKey } = await viewsOf(user);
    // 一线看不到项目和客户的名单，也不在这里告诉他们
    const nameOf = seesAllTickets(user) ? await namesFor(rows.map((r) => r.query)) : () => undefined;
    return {
      default: defaultKey, canShare: can(user, 'shareViews'),
      rows: rows.map((r) => ({ ...r, inactive: Object.entries(r.query).map(([k, v]) => nameOf(k, v)).filter((x) => x && !x.active).map((x) => x!.name) })),
    };
  });

  // 网址里条件的名称，列表上方的标签用
  app.get('/views/names', async (req) => {
    const user = me(req);
    const { page: _p, ...rest } = req.query as Row;
    const q = Object.fromEntries(Object.entries(rest).filter(([k, v]) => KIND[k] && typeof v === 'string')) as Query;
    if (!seesAllTickets(user)) return { names: {} };
    const nameOf = await namesFor([q]);
    return { names: Object.fromEntries(Object.entries(q).map(([k, v]) => [k, nameOf(k, v)]).filter(([, x]) => x)) };
  });

  // 一次数完，每个最多数到 100。用同一个连接依次查，不占满连接池
  app.get('/views/counts', async (req) => {
    const user = me(req);
    const list = (await viewsOf(user)).rows.filter((v) => !v.hidden).slice(0, COUNT_VIEWS);
    const counts: Record<string, number> = {};
    for (const v of list) {
      const { where, args } = ticketFilter(user, listQuery.parse(v.query));
      counts[v.key] = (await one(pool, `select count(*)::int n from (select 1 ${TICKET_FROM} where ${where} limit ${COUNT_MAX}) x`, args))!.n;
    }
    return { counts, max: COUNT_MAX };
  });

  app.put('/views/prefs', async (req) => {
    const user = me(req);
    const b = s.parse(prefs, req.body);
    const known = new Set((await viewsOf(user)).rows.map((v) => v.key));
    if (b.default && !known.has(b.default)) throw badRequest('这个视图已经不在了');
    if (b.default && b.hidden.includes(b.default)) throw badRequest('隐藏的视图不能设为默认');
    const keep = (list: string[]) => [...new Set(list)].filter((k) => known.has(k));
    await pool.query(`insert into view_prefs (user_id, default_key, hidden, sorted) values ($1, $2, $3, $4)
      on conflict (user_id) do update set default_key = excluded.default_key, hidden = excluded.hidden, sorted = excluded.sorted`, [user.id, b.default, keep(b.hidden), keep(b.sorted)]);
    return { ok: true };
  });

  app.post('/views', async (req, reply) => {
    const user = me(req);
    const b = s.parse(body, req.body);
    if (b.shared) need(req, 'shareViews');
    const row = await tx(async (db) => {
      // 锁住本人的账号，同时存两个时也不会超过上限
      await db.query('select 1 from users where id = $1 for update', [user.id]);
      const { n } = (await one<{ n: number }>(db, 'select count(*)::int n from saved_views where owner_id = $1', [user.id]))!;
      if (n >= OWN_MAX) throw badRequest(`每人最多存 ${OWN_MAX} 个视图，请先删掉不用的`);
      return insert(db, 'saved_views', { ownerId: user.id, name: b.name, query: JSON.stringify(b.query), shared: b.shared }).catch(taken);
    });
    reply.code(201);
    return { key: keyOf(row.id as number) };
  });

  /** 别人没有共享的当作不存在；共享的只有创建人和管理员能改 */
  const editable = async (user: User, id: number) => {
    const v = await one(pool, 'select owner_id, shared from saved_views where id = $1 and (owner_id = $2 or shared)', [id, user.id]);
    if (!v) throw notFound();
    if (v.ownerId !== user.id && !can(user, 'manage')) throw forbidden('共享的视图只有创建人和管理员能改');
    return v;
  };
  const idOf = (req: { params: unknown }) => s.parse(z.object({ id: s.id }), req.params).id;

  app.patch('/views/:id', async (req) => {
    const id = idOf(req);
    const user = me(req);
    const b = s.parse(z.strictObject({ name: s.text(20).optional(), query: query.optional(), shared: z.boolean().optional() }), req.body);
    const old = await editable(user, id);
    if (b.shared && !old.shared) need(req, 'shareViews');
    await update(pool, 'saved_views', id, { ...(b.name ? { name: b.name } : {}), ...(b.query ? { query: JSON.stringify(b.query) } : {}), ...(b.shared !== undefined ? { shared: b.shared } : {}), updatedAt: new Date() }).catch(taken);
    return { ok: true };
  });
  app.delete('/views/:id', async (req) => {
    const id = idOf(req);
    await editable(me(req), id);
    await pool.query('delete from saved_views where id = $1', [id]);
    return { ok: true };
  });
}
