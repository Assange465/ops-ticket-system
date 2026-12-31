import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { many, one, pool, type Row } from '../db.ts';
import { AppError, badRequest, notFound } from '../errors.ts';
import { formatCsvRow } from '../exchange/csv.ts';
import { MAX_FILE, storeFile } from '../knowledge/files.ts';
import { headers, importKnowledge, STATE } from '../knowledge/import.ts';
import * as k from '../knowledge/store.ts';
import * as s from '../schemas.ts';

const params = z.object({ id: s.id });
const idOf = (req: FastifyRequest) => s.parse(params, req.params).id;
const tags = z.array(z.string().trim().min(1).max(40)).max(20).transform((a) => [...new Set(a)]).default([]);
const common = { title: s.text(200), vendors: tags, models: tags, faultTypes: tags, files: z.array(s.id).max(50, '最多 50 个附件').transform((a) => [...new Set(a)]).default([]) };
const sop = z.strictObject({ ...common, kind: s.text(50), summary: s.optText(1000), body: z.string().max(200_000, '最多 20 万字').default(''), url: s.httpUrl, note: s.optText(500) });
const faultCase = z.strictObject({
  ...common, symptom: s.text(20_000), cause: s.optText(20_000), solution: s.optText(20_000), level: z.enum(k.LEVELS).nullish(), state: z.enum(['open', 'solved']).default('open'),
});
const edited = { version: s.id };
const listQuery = z.strictObject({
  q: z.string().trim().max(200).default(''), vendor: z.string().trim().max(50).optional(), faultType: z.string().trim().max(40).optional(), kind: z.string().trim().max(50).optional(),
  state: z.enum(['open', 'solved']).optional(), level: z.enum(k.LEVELS).optional(), off: z.literal('1').optional().transform(Boolean), page: z.coerce.number().int().min(1).max(100_000).default(1),
});
const target = z.strictObject({ sopId: s.id.optional(), caseId: s.id.optional() }).refine((x) => !x.sopId !== !x.caseId, '请选一份 SOP 或一个案例');
const INLINE = /^(image\/|application\/pdf$|video\/mp4$)/;

const sopMd = (r: Row) => [
  `# ${r.title}`, '',
  ...([['类型', r.kind], ['版本', `第 ${r.version} 版`], ['摘要', r.summary], ['厂商', r.vendors.join('、')], ['设备型号', r.models.join('、')], ['故障类型', r.faultTypes.join('、')], ['链接', r.url], ['附件', r.files.join('、')]] as [string, string][])
    .filter(([, v]) => v).map(([l, v]) => `- ${l}：${v}`),
  '', r.body, '',
].join('\n');

export default async function knowledge(app: FastifyInstance) {
  app.get('/knowledge/sops', async (req) => { me(req); return k.listSops(s.parse(listQuery, req.query)); });
  app.post('/knowledge/sops', async (req, reply) => { reply.code(201); return k.createSop(need(req, 'knowledge'), s.parse(sop, req.body, { body: '正文' })); });
  app.get('/knowledge/sops/:id', async (req) => { me(req); return k.getSop(idOf(req), s.parse(z.object({ version: s.id.optional() }), req.query).version); });
  app.post('/knowledge/sops/:id/versions', async (req, reply) => {
    const { version, ...b } = s.parse(sop.extend(edited), req.body, { body: '正文' });
    reply.code(201);
    return k.publishSop(need(req, 'knowledge'), idOf(req), version, b);
  });
  app.post('/knowledge/sops/:id/restore', async (req, reply) => {
    const b = s.parse(z.strictObject({ ...edited, from: s.id }), req.body);
    reply.code(201);
    return k.restoreSop(need(req, 'knowledge'), idOf(req), b.version, b.from);
  });
  for (const [url, table] of [['sops', 'sops'], ['cases', 'fault_cases']] as const) {
    app.post(`/knowledge/${url}/:id/active`, async (req) => { need(req, 'knowledge'); return k.toggle(table, idOf(req), s.parse(z.strictObject({ active: z.boolean() }), req.body).active); });
  }

  app.get('/knowledge/cases', async (req) => { me(req); return k.listCases(s.parse(listQuery, req.query)); });
  app.post('/knowledge/cases', async (req, reply) => { reply.code(201); return k.createCase(need(req, 'knowledge'), s.parse(faultCase.extend({ sourceTicketId: s.id.nullish() }), req.body)); });
  app.get('/knowledge/cases/:id', async (req) => k.getCase(me(req), idOf(req)));
  app.put('/knowledge/cases/:id', async (req) => {
    const { version, ...b } = s.parse(faultCase.extend(edited), req.body);
    return k.editCase(need(req, 'knowledge'), idOf(req), version, b);
  });

  // ---------- 附件 ----------
  app.post('/knowledge/files', async (req, reply) => {
    const user = need(req, 'knowledge');
    const f = await req.file({ limits: { fileSize: MAX_FILE } });
    if (!f) throw badRequest('没有收到文件');
    reply.code(201);
    return storeFile(user, f.file, f.filename || '');
  });
  app.get('/knowledge/files/:id', async (req, reply) => {
    const user = me(req);
    const f = await one(pool, 'select * from knowledge_files f where id = $1 and (uploaded_by = $2 or exists (select 1 from knowledge_links l where l.file_id = f.id))', [idOf(req), user.id]);
    if (!f) throw notFound();
    const size = Number(f.size);
    reply.header('content-type', f.mime === 'text/plain' ? 'application/octet-stream' : f.mime)
      .header('content-disposition', `${INLINE.test(f.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename)}`)
      .header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=86400, immutable').header('accept-ranges', 'bytes');
    const full = path.join(config.uploadDir, f.storedName);
    // 视频拖动进度条时只要一段
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (!m || (!m[1] && !m[2])) { reply.header('content-length', size); return reply.send(createReadStream(full)); }
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start > end) { reply.header('content-range', `bytes */${size}`); throw new AppError(416, 'range', '请求的范围不对'); }
    reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`).header('content-length', end - start + 1);
    return reply.send(createReadStream(full, { start, end }));
  });

  // ---------- 导入和导出 ----------
  app.get('/knowledge/export/sops', async (req, reply) => {
    me(req);
    const { id } = s.parse(z.strictObject({ id: s.id.optional() }), req.query);
    const rows = await many(pool, `
      select s.title, s.kind, s.version, v.summary, v.body, v.url, v.vendors, v.models, v.fault_types,
        array(select f.filename from knowledge_links l join knowledge_files f on f.id = l.file_id where l.sop_version_id = v.id order by l.position) files
      from sops s join sop_versions v on v.sop_id = s.id and v.version = s.version where ${id ? 's.id = $1' : 's.active and $1::int is null'} order by s.kind, s.title`, [id ?? null]);
    if (id && !rows.length) throw notFound();
    const name = id ? rows[0].title.replace(/[\\/:*?"<>|\s]+/g, '_') : 'SOP';
    reply.header('content-type', 'text/markdown; charset=utf-8').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${name}.md`)}`);
    return rows.map(sopMd).join('\n---\n\n');
  });
  app.get('/knowledge/export/cases', async (req, reply) => {
    me(req);
    const rows = await many(pool, 'select * from fault_cases where active order by id');
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent('故障案例.csv')}`);
    return '\ufeff' + formatCsvRow(headers('case')) + rows.map((r) => formatCsvRow([r.title, r.symptom, r.cause, r.solution, r.level, STATE[r.state as 'open'], r.vendors.join('、'), r.models.join('、'), r.faultTypes.join('、')])).join('');
  });
  app.post('/knowledge/import', async (req) => {
    const user = need(req, 'knowledge');
    const q = s.parse(z.strictObject({ kind: z.enum(['sop', 'case']), mode: z.enum(['preview', 'commit']), sheet: z.string().max(200).optional(), skipErrors: z.literal('1').optional() }), req.query);
    const f = await req.file();
    if (!f) throw badRequest('没有收到文件');
    return importKnowledge(user, q.kind, await f.toBuffer(), { commit: q.mode === 'commit', sheet: q.sheet || undefined, skipErrors: !!q.skipErrors });
  });

  // ---------- 工单 ----------
  app.get('/knowledge/draft', async (req) => k.draftFrom(need(req, 'knowledge'), s.parse(z.strictObject({ ticketId: s.id }), req.query).ticketId));
  app.get('/tickets/:id/knowledge', async (req) => k.ticketKnowledge(me(req), idOf(req)));
  app.post('/tickets/:id/knowledge', async (req) => { await k.linkKnowledge(need(req, 'knowledge'), idOf(req), s.parse(target, req.body), true); return { ok: true }; });
  app.delete('/tickets/:id/knowledge', async (req) => { await k.linkKnowledge(need(req, 'knowledge'), idOf(req), s.parse(target, req.query), false); return { ok: true }; });
}
