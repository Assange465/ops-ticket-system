import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { many, one, pool, update, type Row } from '../db.ts';
import { badRequest, notFound } from '../errors.ts';
import { formatCsvRow } from '../exchange/csv.ts';
import { cancelBatch, createBatch, dropItem, editBatch, extendBatch, FOR_VENDOR, ITEM_COLUMNS, ITEM_FROM, listWaiting, shipBatch, signBatch } from '../part-returns.ts';
import * as s from '../schemas.ts';
import { sniff } from './files.ts';

const SIZE = 50;
const ref = z.object({ id: s.id });

async function readBatch(id: number): Promise<Row & { items: Row[] }> {
  const batch = await one(pool, `select b.*, b.receipt_stored is not null has_receipt, u.name created_by_name from return_batches b left join users u on u.id = b.created_by where b.id = $1`, [id]);
  if (!batch) throw notFound('返还批次不存在');
  delete batch.receiptStored;
  const items = await many(pool, `select ${ITEM_COLUMNS}, i.id item_id, i.kind, i.live, i.missing_reason
    ${ITEM_FROM} join return_items i on i.part_id = x.id where i.batch_id = $1 order by i.live desc, t.number, x.id`, [id]);
  return { ...batch, items };
}

export default async function returns(app: FastifyInstance) {
  app.addHook('preHandler', async (req) => { need(req, 'handlePart'); });
  const bid = (req: { params: unknown }) => s.parse(ref, req.params).id;

  app.get('/returns', async (req) => {
    const f = s.parse(z.object({ status: z.enum(['draft', 'shipped', 'signed', 'cancelled']).optional(), page: z.coerce.number().int().min(1).max(100000).default(1) }), req.query);
    const [total, rows, vendors] = await Promise.all([
      one(pool, 'select count(*)::int n from return_batches where $1::text is null or status = $1', [f.status ?? null]),
      many(pool, `select b.id, b.number, b.vendor, b.status, b.planned_on, b.shipped_at, b.tracking_no, b.signed_by, b.signed_at, b.note, b.cancel_reason, b.created_at, u.name created_by_name,
          (select count(*)::int from return_items i where i.batch_id = b.id and (i.live or b.status = 'cancelled')) items
        from return_batches b left join users u on u.id = b.created_by where $1::text is null or b.status = $1 order by b.id desc limit ${SIZE} offset ${(f.page - 1) * SIZE}`, [f.status ?? null]),
      many(pool, `select min(p.vendor) name, count(*)::int waiting, min(x.waiting_since) since, max(v.return_day) return_day
        ${ITEM_FROM} left join vendors v on lower(v.name) = lower(p.vendor)
        where ${FOR_VENDOR} and not exists (select 1 from return_items i where i.part_id = x.id and i.live) group by lower(p.vendor) order by 1`),
    ]);
    return { rows, vendors, page: f.page, size: SIZE, total: total!.n };
  });
  app.get('/returns/waiting', async (req) => {
    const f = s.parse(z.object({ vendor: s.text(50), until: s.day.optional() }), req.query);
    return { rows: await listWaiting(f.vendor, f.until) };
  });
  app.post('/returns', async (req, reply) => {
    reply.code(201);
    return createBatch(me(req), s.parse(s.returnCreate, req.body));
  });
  app.get('/returns/:id', (req) => readBatch(bid(req)));
  app.patch('/returns/:id', async (req) => { await editBatch(bid(req), s.parse(s.returnEdit, req.body)); return { ok: true }; });
  app.post('/returns/:id/items', async (req) => { await extendBatch(bid(req), s.parse(s.returnAdd, req.body).partIds); return { ok: true }; });
  app.delete('/returns/:id/items/:sub', async (req) => {
    const p = s.parse(ref.extend({ sub: s.id }), req.params);
    await dropItem(p.id, p.sub);
    return { ok: true };
  });
  app.post('/returns/:id/ship', async (req) => { await shipBatch(bid(req), s.parse(s.returnShip, req.body)); return { ok: true }; });
  app.post('/returns/:id/sign', (req) => signBatch(me(req), bid(req), s.parse(s.returnSign, req.body)));
  app.post('/returns/:id/cancel', async (req) => { await cancelBatch(bid(req), s.parse(s.reason, req.body).reason); return { ok: true }; });

  app.get('/returns/:id/export', async (req, reply) => {
    const b = await readBatch(bid(req));
    const lines = b.items.filter((x) => x.live || b.status === 'cancelled').map((x, i) => formatCsvRow([
      i + 1, x.number, x.sr, x.rmaNo, x.name, x.pn, x.qty, x.kind === 'bad' ? x.badSn : '', x.sn, x.kind === 'bad' ? '坏件' : '好件', x.siteName,
    ]));
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`返还清单-${b.number}.csv`)}`);
    return '\uFEFF' + formatCsvRow(['序号', '工单号', 'SR', 'RMA', '名称', 'PN', '数量', '坏件 SN', '新件 SN', '好件或坏件', '机房']) + lines.join('');
  });

  // 签收单不属于某一张工单，存在批次上
  app.post('/returns/:id/receipt', async (req) => {
    const id = bid(req);
    const old = await one(pool, 'select status, receipt_stored from return_batches where id = $1', [id]);
    if (!old) throw notFound('返还批次不存在');
    if (old.status === 'cancelled') throw badRequest('这个批次已经取消');
    const file = await req.file();
    if (!file) throw badRequest('没有收到文件');
    const data = await file.toBuffer();
    const type = sniff(data);
    if (!type) throw badRequest('只支持 JPG、PNG、WebP、HEIC 图片和 PDF');
    const stored = `${randomUUID()}.${type.ext}`;
    await mkdir(config.uploadDir, { recursive: true });
    await writeFile(path.join(config.uploadDir, stored), data, { flag: 'wx' });
    await update(pool, 'return_batches', id, { receiptStored: stored, receiptMime: type.mime, receiptName: path.basename(file.filename || '').slice(0, 200) || stored, updatedAt: new Date() });
    if (old.receiptStored) await unlink(path.join(config.uploadDir, old.receiptStored)).catch(() => {});
    return { ok: true };
  });
  app.get('/returns/:id/receipt', async (req, reply) => {
    const b = await one(pool, 'select receipt_stored, receipt_mime, receipt_name from return_batches where id = $1', [bid(req)]);
    if (!b?.receiptStored) throw notFound('还没有上传签收单');
    reply.header('content-type', b.receiptMime).header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(b.receiptName)}`)
      .header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-cache');
    return reply.send(createReadStream(path.join(config.uploadDir, b.receiptStored)));
  });
}
