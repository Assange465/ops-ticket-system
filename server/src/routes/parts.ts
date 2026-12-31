import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { need } from '../auth.ts';
import { insert, many, one, pool, update } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { inventoryStatus, requireOwnStock, syncInventory } from '../inventory.ts';
import { FOR_VENDOR, findBySn, WITH_ENGINEER } from '../part-returns.ts';
import * as s from '../schemas.ts';

const TABS = {
  todo: `x.status in ('requested','shortage')`,
  transit: `x.status = 'in_transit'`,
  arrived: `x.status = 'arrived'`,
  picked: `x.status = 'picked'`,
  return: WITH_ENGINEER,
  warehouse: FOR_VENDOR,
  done: `(x.bad_status in ('returned','not_required','left_onsite') or (x.status = 'unused' and x.returned_at is not null and not ${FOR_VENDOR}) or x.status = 'cancelled')`,
};
const page = { q: z.string().trim().max(100).default(''), page: z.coerce.number().int().min(1).max(100000).default(1) };
const SIZE = 50;
const like = (q: string) => '%' + q.replace(/[\\%_]/g, '\\$&') + '%';

export const STOCK_STATUS = ['in_stock', 'reserved', 'out', 'unavailable'] as const;
export async function listStock(f: { q: string; page: number; status?: (typeof STOCK_STATUS)[number] }) {
  const where = `($1 = '%%' or name ilike $1 or pn ilike $1 or sn ilike $1 or category ilike $1 or warehouse ilike $1) and ($2::text is null or status = $2)`;
  const args = [like(f.q), f.status ?? null];
  const total = (await one(pool, `select count(*)::int n from stock_items where ${where}`, args))!.n;
  const rows = await many(pool, `select * from stock_items where ${where} order by name, pn, id limit ${SIZE} offset ${(f.page - 1) * SIZE}`, args);
  return { total, rows, page: f.page, size: SIZE };
}

export default async function parts(app: FastifyInstance) {
  app.get('/parts', async (req) => {
    need(req, 'handlePart');
    const f = s.parse(z.object({ tab: z.enum(Object.keys(TABS) as [keyof typeof TABS]).default('todo'), ...page }), req.query);
    const base = `from parts x join tickets t on t.id = x.ticket_id join sites s on s.id = t.site_id join projects p on p.id = t.project_id
      left join users r on r.id = x.requested_by left join users k on k.id = x.picked_by left join stock_items si on si.id = x.stock_item_id
      left join return_items ri on ri.part_id = x.id and ri.live left join return_batches b on b.id = ri.batch_id
      left join lateral (select v.scheduled_at, v.engineer_id, e.name engineer_name from visits v left join users e on e.id = v.engineer_id
        where v.ticket_id = t.id and v.status <> 'cancelled' order by v.seq desc limit 1) cv on true
      where ($1 = '%%' or x.name ilike $1 or x.pn ilike $1 or x.sn ilike $1 or x.bad_sn ilike $1 or x.rma_no ilike $1 or t.number ilike $1 or t.sr ilike $1)
        and (t.cancelled_at is null or x.status in ('picked','used','unused'))`;
    const args = [like(f.q)];
    const counts = await one(pool, `select ${Object.entries(TABS).map(([k, sql]) => `count(*) filter (where ${sql})::int "${k}"`).join(', ')} ${base}`, args);
    const rows = await many(pool, `select x.*, t.number, t.sr, t.summary, t.status ticket_status, s.name site_name, p.vendor, r.name requested_by_name, coalesce(k.name, x.picked_by_external) picked_by_name,
        si.warehouse, b.number batch_number, b.status batch_status, cv.scheduled_at, cv.engineer_id, cv.engineer_name ${base} and ${TABS[f.tab]}
      order by ${['return', 'warehouse'].includes(f.tab) ? 'x.waiting_since' : 'cv.scheduled_at'} asc nulls last, x.id limit ${SIZE} offset ${(f.page - 1) * SIZE}`, args);
    return { counts, rows, page: f.page, size: SIZE, total: counts![f.tab] };
  });

  // 扫 SN 登记入库：找出工程师手里对应的坏件或没用上的新件
  app.get('/parts/by-sn', async (req) => {
    need(req, 'handlePart');
    return findBySn(s.parse(z.object({ sn: s.text(100) }), req.query).sn);
  });

  app.get('/stock', async (req) => {
    need(req, 'handlePart');
    return listStock(s.parse(z.object({ ...page, status: z.enum(STOCK_STATUS).optional() }), req.query));
  });
  const dup = (err: any) => { if (err.code === '23505') throw conflict('duplicate_sn', '这个 SN 已经在库存里'); throw err; };
  app.post('/stock', async (req, reply) => {
    need(req, 'handlePart');
    requireOwnStock();
    reply.code(201);
    return insert(pool, 'stock_items', s.parse(s.stockItem, req.body)).catch(dup);
  });
  app.patch('/stock/:id', async (req) => {
    need(req, 'handlePart');
    requireOwnStock();
    const { id } = s.parse(z.object({ id: s.id }), req.params);
    const row = await update(pool, 'stock_items', id, s.parse(s.stockItem.partial(), req.body)).catch(dup);
    if (!row) throw notFound();
    return row;
  });
  app.delete('/stock/:id', async (req) => {
    need(req, 'handlePart');
    requireOwnStock();
    const { id } = s.parse(z.object({ id: s.id }), req.params);
    if (await one(pool, 'select 1 from parts where stock_item_id = $1', [id])) throw badRequest('这件库存用在工单上，不能删除');
    const r = await pool.query(`delete from stock_items where id = $1 and status = 'in_stock'`, [id]);
    if (!r.rowCount) throw notFound();
    return { ok: true };
  });

  // 对接库管系统后的同步情况和低库存
  app.get('/inventory', async (req) => { need(req, 'handlePart'); return inventoryStatus(); });
  app.post('/inventory/sync', async (req) => { need(req, 'handlePart'); await syncInventory(); return inventoryStatus(); });
}
