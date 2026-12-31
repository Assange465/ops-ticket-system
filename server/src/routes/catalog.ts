import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashPassword, me, need } from '../auth.ts';
import { insert, many, one, pool, tx, update } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { seesAllTickets } from '../permissions.ts';
import * as s from '../schemas.ts';

const withId = z.object({ id: s.id });
const explain = (err: any): never => {
  if (err.code === '23505') throw conflict('duplicate', '编号或用户名已经存在');
  if (err.code === '23503') throw badRequest('关联的数据不存在，或仍在使用中');
  throw err;
};

export default async function catalog(app: FastifyInstance) {
  // 建单、筛选用的基础资料。只有一线角色的人拿不到完整的客户和项目清单
  app.get('/catalog', async (req) => {
    const user = me(req);
    if (!seesAllTickets(user)) return { projects: [], sites: [], slaPolicies: [], vendors: [], faultTypes: [] };
    const [projects, sites, slaPolicies, faults] = await Promise.all([
      many(pool, `select p.*, sp.code sla_code, u.name tam_name from projects p left join sla_policies sp on sp.id = p.sla_policy_id left join users u on u.id = p.tam_id order by p.active desc, p.name`),
      many(pool, 'select * from sites order by active desc, name'),
      many(pool, 'select * from sla_policies order by id'),
      many(pool, 'select f name, count(*)::int n from tickets, unnest(fault_types) f group by f order by n desc limit 60'),
    ]);
    return { projects, sites, slaPolicies, vendors: [...new Set(projects.map((p) => p.vendor))].sort(), faultTypes: faults.map((f) => f.name) };
  });

  const crud = (path: string, table: string, schema: z.ZodObject, defaults: Record<string, unknown> = {}) => {
    app.post(path, async (req, reply) => {
      need(req, 'manage');
      const body = s.parse(schema, { ...defaults, ...(req.body as object) });
      reply.code(201);
      return insert(pool, table, body as any).catch(explain);
    });
    app.patch(`${path}/:id`, async (req) => {
      need(req, 'manage');
      const { id } = s.parse(withId, req.params);
      const row = await update(pool, table, id, s.parse(schema.partial(), req.body) as any).catch(explain);
      if (!row) throw notFound();
      return row;
    });
  };
  crud('/projects', 'projects', s.project, { closePlatforms: [], badPartReturn: true, active: true });
  crud('/sites', 'sites', s.site, { onsiteConfirmRequired: true, active: true });
  crud('/sla-policies', 'sla_policies', s.slaPolicy, { workdays: [1, 2, 3, 4, 5] });

  app.get('/holidays', async (req) => {
    me(req);
    return { rows: await many(pool, 'select * from holidays order by day desc, country limit 1000') };
  });
  app.post('/holidays', async (req, reply) => {
    need(req, 'manage');
    const { rows } = s.parse(z.strictObject({ rows: z.array(s.holiday).min(1).max(500) }), req.body);
    await tx(async (db) => {
      for (const h of rows) await db.query('insert into holidays (country, day, name) values ($1, $2, $3) on conflict (country, day) do update set name = excluded.name', [h.country, h.day, h.name]);
    });
    reply.code(201);
    return { ok: true };
  });
  app.delete('/holidays/:country/:day', async (req) => {
    need(req, 'manage');
    const p = s.parse(z.object({ country: s.text(50), day: s.day }), req.params);
    await pool.query('delete from holidays where country = $1 and day = $2', [p.country, p.day]);
    return { ok: true };
  });

  // ---------- 账号 ----------
  const USER_COLUMNS = 'id, username, name, roles, region, phone, active, must_change_password, created_at';
  app.get('/users', async (req) => {
    need(req, 'manage');
    return { rows: await many(pool, `select ${USER_COLUMNS} from users order by active desc, name`) };
  });
  app.post('/users', async (req, reply) => {
    need(req, 'manage');
    const { password, ...u } = s.parse(s.userFields.extend({ password: s.password }), { active: true, ...(req.body as object) });
    const passwordHash = await hashPassword(password);
    const row = await insert(pool, 'users', { ...u, passwordHash, mustChangePassword: true }).catch(explain) as any;
    reply.code(201);
    return { id: row.id };
  });
  app.patch('/users/:id', async (req) => {
    const admin = need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const { password, ...u } = s.parse(s.userFields.extend({ password: s.password }).partial(), req.body);
    if (id === admin.id && (u.active === false || (u.roles && !u.roles.includes('admin')))) throw badRequest('不能停用自己，也不能取消自己的管理员角色');
    const patch = { ...u, ...(password ? { passwordHash: await hashPassword(password), mustChangePassword: id !== admin.id } : {}) };
    await tx(async (db) => {
      if (!(await update(db, 'users', id, patch).catch(explain))) throw notFound();
      // 停用或重置密码后，已登录的设备立即失效
      if (u.active === false || (password && id !== admin.id)) await db.query('delete from sessions where user_id = $1', [id]);
    });
    return { ok: true };
  });

  // ---------- 通知 ----------
  app.get('/notifications', async (req) => {
    const u = me(req);
    const rows = await many(pool, 'select n.*, t.number from notifications n left join tickets t on t.id = n.ticket_id where n.user_id = $1 order by n.id desc limit 50', [u.id]);
    const unread = await one(pool, 'select count(*)::int n from notifications where user_id = $1 and read_at is null', [u.id]);
    return { unread: unread!.n, rows };
  });
  app.post('/notifications/read', async (req) => {
    const u = me(req);
    const { upTo } = s.parse(z.strictObject({ upTo: z.coerce.number().int().positive() }), req.body);
    await pool.query('update notifications set read_at = now() where user_id = $1 and read_at is null and id <= $2', [u.id, upTo]);
    return { ok: true };
  });
}
