import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { insert, one, pool } from '../db.ts';
import { badRequest, notFound } from '../errors.ts';
import { visibleSql } from '../permissions.ts';
import * as s from '../schemas.ts';
import { mutate } from '../tickets.ts';
import { detect } from '../knowledge/files.ts';

/** 只看文件内容判断类型，不相信扩展名和浏览器给的类型 */
export function sniff(b: Buffer): { mime: string; ext: string } | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { mime: 'image/png', ext: 'png' };
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (b.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|mif1|msf1|heim|heis)$/.test(b.toString('latin1', 8, 12))) return { mime: 'image/heic', ext: 'heic' };
  if (b.toString('latin1', 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  return null;
}

/** 浏览器能安全打开的直接打开，Office 文件下载 */
const opens = (mime: string) => /^(image\/|application\/pdf|text\/plain)/.test(mime);

export default async function files(app: FastifyInstance) {
  await mkdir(config.uploadDir, { recursive: true });

  app.post('/tickets/:id/attachments', async (req, reply) => {
    const user = me(req);
    const { id } = s.parse(z.object({ id: s.id }), req.params);
    const q = s.parse(z.object({ kind: z.enum(['fault', 'pickup', 'onsite', 'part', 'closure', 'handover', 'sop', 'other']).default('other'), visitId: s.id.optional() }), req.query);
    const file = await req.file();
    if (!file) throw badRequest('没有收到文件');
    const data = await file.toBuffer();
    if (q.kind === 'sop') need(req, 'edit');
    let type = sniff(data);
    // SOP 是原文件，除了图片和 PDF 还收 Word、Excel、PPT。先存成临时的名字，看过内容才知道是哪一种
    if (!type && q.kind !== 'sop') throw badRequest('只支持 JPG、PNG、WebP、HEIC 图片和 PDF');
    const id0 = randomUUID();
    let full = path.join(config.uploadDir, type ? `${id0}.${type.ext}` : `.${id0}.part`);
    await writeFile(full, data, { flag: 'wx' });
    try {
      if (!type) {
        type = (await detect(full, data.length, file.filename || ''))?.kind ?? null;
        if (!type || type.ext === 'mp4') throw badRequest('SOP 只支持 PDF、DOCX、XLSX、PPTX、TXT 和图片。旧的 .doc、.xls 请另存为新格式再传');
        const next = path.join(config.uploadDir, `${id0}.${type.ext}`);
        await rename(full, next);
        full = next;
      }
      const { mime } = type;
      const storedName = path.basename(full);
      const saved = await mutate(user, id, '上传附件', async (ctx) => {
        if (q.visitId && !ctx.visits.some((v) => v.id === q.visitId)) throw badRequest('上门记录不存在');
        const filename = path.basename(file.filename || '').slice(0, 200) || storedName;
        ctx.add({ field: '附件', from: null, to: filename });
        return insert(ctx.db, 'attachments', { ticketId: id, visitId: q.visitId ?? null, kind: q.kind, filename, mime, size: data.length, storedName, uploadedBy: user.id });
      });
      reply.code(201);
      return { id: saved.id };
    } catch (err) {
      await unlink(full).catch(() => {});
      throw err;
    }
  });

  app.get('/attachments/:id', async (req, reply) => {
    const user = me(req);
    const { id } = s.parse(z.object({ id: s.id }), req.params);
    const a = await one(pool, `select a.* from attachments a join tickets t on t.id = a.ticket_id where a.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [id, user.id]);
    if (!a) throw notFound();
    const full = path.join(config.uploadDir, a.storedName);
    // TXT 没写编码时浏览器会猜错，中文变成乱码。国内的电脑常存成 GBK
    const type = a.mime === 'text/plain' ? `text/plain; charset=${isUtf8(await readFile(full)) ? 'utf-8' : 'gbk'}` : a.mime;
    reply.header('content-type', type)
      .header('content-disposition', `${opens(a.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=86400, immutable');
    return reply.send(createReadStream(full));
  });
}
