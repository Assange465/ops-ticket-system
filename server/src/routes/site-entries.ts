import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { badRequest } from '../errors.ts';
import * as s from '../schemas.ts';
import * as e from '../site-entries.ts';

const idOf = (req: FastifyRequest) => s.parse(z.object({ id: s.id }), req.params).id;
const both = (req: FastifyRequest) => s.parse(z.object({ id: s.id, fileId: s.id }), req.params);
const listQuery = z.strictObject({
  month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/, '格式应为 2026-01').optional(), siteId: s.id.optional(),
  q: z.string().trim().max(100).default(''), page: z.coerce.number().int().min(1).max(100_000).default(1),
});
const entry = z.strictObject({
  siteIds: z.array(s.id).min(1, '至少选一个').max(100).transform((a) => [...new Set(a)]), room: s.text(200),
  people: z.array(s.text(100)).max(300, '最多 300 人').default([]).transform((a) => [...new Set(a)]),
  permitted: s.optText(3000), validFrom: s.day, validTo: s.day, method: s.optText(1000), contact: s.optText(500),
});
/** 页面上的叫法 */
const labels = { contact: '联系方式', people: '人员' };

export default async function siteEntries(app: FastifyInstance) {
  app.get('/site-entries', async (req) => e.listEntries(me(req), s.parse(listQuery, req.query)));
  app.get('/site-entries/:id', async (req) => e.getEntry(me(req), idOf(req)));
  app.post('/site-entries', async (req, reply) => {
    const user = need(req, 'access');
    reply.code(201);
    return e.createEntry(user, s.parse(entry, req.body, labels));
  });
  app.put('/site-entries/:id', async (req) => {
    const user = need(req, 'access');
    const { version, ...b } = s.parse(entry.extend({ version: s.id }), req.body, labels);
    return e.editEntry(user, idOf(req), version, b);
  });
  app.delete('/site-entries/:id', async (req) => { need(req, 'access'); await e.deleteEntry(idOf(req)); return { ok: true }; });

  app.post('/site-entries/:id/files', async (req, reply) => {
    const user = need(req, 'access');
    const id = idOf(req);
    const f = await req.file();
    if (!f) throw badRequest('没有收到文件');
    reply.code(201);
    return e.addFile(user, id, await f.toBuffer(), f.filename || '');
  });
  app.get('/site-entries/:id/files/:fileId', async (req, reply) => {
    const { id, fileId } = both(req);
    const f = await e.findFile(me(req), id, fileId);
    // 其余的直接下载
    const inline = /^(image\/|application\/pdf)/.test(f.mime);
    reply.header('content-type', f.mime === 'text/plain' ? 'application/octet-stream' : f.mime)
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename)}`)
      .header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store');
    return reply.send(createReadStream(path.join(config.uploadDir, f.storedName)));
  });
  app.delete('/site-entries/:id/files/:fileId', async (req) => { need(req, 'access'); const { id, fileId } = both(req); await e.deleteFile(id, fileId); return { ok: true }; });

  app.get('/tickets/:id/site-entries', async (req) => e.entriesForTicket(me(req), idOf(req)));
}
