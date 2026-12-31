// 设备档案：看档案、改档案，以及建单时按 SN 带出资料和以前的工单
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { many, one, pool, update } from '../db.ts';
import { badRequest, forbidden, notFound } from '../errors.ts';
import { seesAllTickets, visibleSql, type User } from '../permissions.ts';
import * as s from '../schemas.ts';

const params = z.object({ id: s.id });
const idOf = (req: { params: unknown }) => s.parse(params, req.params).id;

const SIZE = 50;
const FROM = 'from devices d left join projects p on p.id = d.project_id left join sites s on s.id = d.site_id';
const DEVICE = `select d.id, d.sn, d.model, d.room, d.rack, d.u_position, d.note, d.updated_at, d.project_id, d.site_id, p.name project_name, p.vendor, p.active project_active,
    s.name site_name, s.country, s.active site_active ${FROM}`;
/** 这台设备的工单，最近的在前 */
const ticketsOf = (user: User, sn: string, limit: number) => many(pool, `
  select t.id, t.number, t.sr, t.summary, t.status, t.reported_at, t.closed_at, t.resolution from tickets t
  where upper(t.device_sn) = upper($1) and t.cancelled_at is null and $2::int is not null and ${visibleSql(user, '$2')}
  order by t.reported_at desc, t.id desc limit ${limit}`, [sn, user.id]);
const office = (user: User): User => { if (!seesAllTickets(user)) throw forbidden(); return user; };

export default async function devices(app: FastifyInstance) {
  app.get('/devices', async (req) => {
    office(me(req));
    const q = s.parse(z.strictObject({ q: z.string().trim().max(100).default(''), site: s.id.optional(), page: z.coerce.number().int().min(1).max(100_000).default(1) }), req.query);
    const args: unknown[] = [];
    const w = ['true'];
    if (q.q) {
      const like = `$${args.push('%' + q.q.replace(/[\\%_]/g, '\\$&') + '%')}`;
      w.push(`(${['d.sn', 'd.model', 'd.rack', 'd.room', 'd.note', 's.name', 'p.name'].map((c) => `${c} ilike ${like}`).join(' or ')})`);
    }
    if (q.site) w.push(`d.site_id = $${args.push(q.site)}`);
    const where = `where ${w.join(' and ')}`;
    const [rows, total] = await Promise.all([
      many(pool, `with x as (${DEVICE} ${where} order by d.updated_at desc, d.id desc limit ${SIZE} offset ${(q.page - 1) * SIZE})
        select x.*, c.n tickets, c.last_reported_at from x
          left join lateral (select count(*)::int n, max(t.reported_at) last_reported_at from tickets t where upper(t.device_sn) = upper(x.sn) and t.cancelled_at is null) c on true
        order by x.updated_at desc, x.id desc`, args),
      one(pool, `select count(*)::int n ${FROM} ${where}`, args),
    ]);
    return { rows, total: total!.n, page: q.page, size: SIZE };
  });

  /** 建单时填了 SN：档案里的资料和以前的工单。没有这台设备时 device 是 null */
  app.get('/devices/by-sn', async (req) => {
    const user = need(req, 'create');
    const { sn } = s.parse(z.strictObject({ sn: s.text(100) }), req.query);
    const [device, rows] = await Promise.all([one(pool, `${DEVICE} where upper(d.sn) = upper($1)`, [sn]), ticketsOf(user, sn, 5)]);
    return { device: device ?? null, rows };
  });

  app.get('/devices/:id', async (req) => {
    const user = office(me(req));
    const d = await one(pool, `${DEVICE} where d.id = $1`, [idOf(req)]);
    if (!d) throw notFound('没有这台设备');
    return { ...d, tickets: await ticketsOf(user, d.sn, 100) };
  });

  /** 型号、位置和备注可以直接改。以后再报修时，会按新工单里填的更新 */
  app.patch('/devices/:id', async (req) => {
    need(req, 'edit');
    const { deviceModel, ...b } = s.parse(z.strictObject({ deviceModel: s.optText(100), siteId: s.id, room: s.optText(50), rack: s.optText(50), uPosition: s.optText(50), note: s.optText(500) }).partial(), req.body);
    const row = await update(pool, 'devices', idOf(req), { ...b, model: deviceModel, updatedAt: new Date() }).catch((err) => { throw err.code === '23503' ? badRequest('选择的机房不存在') : err; });
    if (!row) throw notFound('没有这台设备');
    return { ok: true };
  });

  /** SN 填错又改正以后，错的那条没有工单了，可以删 */
  app.delete('/devices/:id', async (req) => {
    need(req, 'edit');
    const id = idOf(req);
    const d = await one(pool, 'select sn, exists (select 1 from tickets t where upper(t.device_sn) = upper(d.sn) and t.cancelled_at is null) used from devices d where id = $1', [id]);
    if (!d) throw notFound('没有这台设备');
    if (d.used) throw badRequest('这台设备有工单，不能删除');
    await pool.query('delete from devices where id = $1', [id]);
    return { ok: true };
  });
}
