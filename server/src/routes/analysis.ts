import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  answerAnalysis,
  cancelAnalysis,
  canUploadForAnalysis,
  createAnalysis,
  listTicketAnalyses,
  listWaitingAnalyses,
  submitClosure,
} from '../analysis.ts';
import { me } from '../auth.ts';
import { config } from '../config.ts';
import { insert, many, one, pool } from '../db.ts';
import { AppError, badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { visibleSql } from '../permissions.ts';
import { crewSql } from '../crew.ts';
import * as s from '../schemas.ts';
import { mutate, requireOpen } from '../tickets.ts';

export const MAX_ANALYSIS_FILE_BYTES = 50 * 1024 * 1024;

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');
const TEXT_EXT_MIME: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/** 常见二进制可执行文件头（ELF、MZ/PE、Mach-O、Java/Mach-O fat） */
function isExecutableHeader(b: Buffer): boolean {
  if (b.length >= 4 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) return true; // ELF
  if (b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a) return true; // MZ / EXE / DLL
  if (b.length >= 4) {
    const h = b.readUInt32BE(0);
    if (h === 0xfeedface || h === 0xfeedfacf || h === 0xcefaedfe || h === 0xcffaedfe || h === 0xcafebabe) return true;
  }
  return false;
}

/** 按文件头识别允许的二进制日志/图片/文档格式 */
function sniffBinary(b: Buffer): { mime: string; ext: string } | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIG)) return { mime: 'image/png', ext: 'png' };
  if (b.length >= 5 && b.toString('latin1', 0, 5) === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  if (
    b.length >= 4 &&
    b[0] === 0x50 &&
    b[1] === 0x4b &&
    ((b[2] === 0x03 && b[3] === 0x04) || (b[2] === 0x05 && b[3] === 0x06) || (b[2] === 0x07 && b[3] === 0x08))
  ) {
    return { mime: 'application/zip', ext: 'zip' };
  }
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return { mime: 'application/gzip', ext: 'gz' };
  return null;
}

const createAnalysisBody = z.strictObject({
  visitId: s.id.nullish(),
  vendorCaseNo: s.optText(100),
  submittedAt: s.time.optional(),
  problem: s.text(5000),
  canCollectLogs: z.boolean().default(true),
  noLogReason: s.optText(1000),
});

const answerAnalysisBody = z.strictObject({
  conclusion: s.text(5000),
  nextStep: z.enum(['recovered', 'retry', 'need_part', 'more_logs']),
  answeredAt: s.time.optional(),
  nextProblem: s.optText(5000),
  part: s.partRequest.optional(),
});

const waitingQuery = z.strictObject({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  size: z.coerce.number().int().min(1).max(200).default(50),
});

const closureSubmitBody = z.strictObject({
  submitted: z.boolean(),
  at: s.time.optional(),
  note: s.optText(500),
});

async function closeAndRemove(ws: ReturnType<typeof createWriteStream>, fullPath: string) {
  if (!ws.closed) {
    ws.destroy();
    await once(ws, 'close').catch(() => {});
  }
  await unlink(fullPath).catch(() => {});
}

export default async function analysisRoutes(app: FastifyInstance) {
  await mkdir(config.uploadDir, { recursive: true });

  const tid = (req: { params: unknown }) => s.parse(z.object({ id: s.id }), req.params).id;

  // ---------- 厂商远程分析 ----------

  app.get('/analyses/waiting', async (req) => {
    const q = s.parse(waitingQuery, req.query);
    return listWaitingAnalyses(me(req), q);
  });

  app.get('/tickets/:id/analyses', async (req) => listTicketAnalyses(me(req), tid(req)));

  app.post('/tickets/:id/analyses', async (req, reply) => {
    const body = s.parse(createAnalysisBody, req.body);
    const created = await createAnalysis(me(req), tid(req), body);
    reply.code(201);
    return created;
  });

  app.post('/tickets/:id/analyses/:analysisId/answer', async (req) => {
    const { id, analysisId } = s.parse(z.object({ id: s.id, analysisId: s.id }), req.params);
    const body = s.parse(answerAnalysisBody, req.body);
    return answerAnalysis(me(req), id, analysisId, body);
  });

  app.post('/tickets/:id/analyses/:analysisId/cancel', async (req) => {
    const { id, analysisId } = s.parse(z.object({ id: s.id, analysisId: s.id }), req.params);
    const { reason } = s.parse(s.reason, req.body);
    return cancelAnalysis(me(req), id, analysisId, reason);
  });

  // ---------- 日志附件上传（局部 50 MB，流式写盘，失败删半个文件） ----------

  app.post('/tickets/:id/analyses/:analysisId/files', async (req, reply) => {
    const user = me(req);
    const { id, analysisId } = s.parse(z.object({ id: s.id, analysisId: s.id }), req.params);

    // 先校验工单可见性、分析状态和角色权限，避免无权请求上传大文件
    const ticket = await one(
      pool,
      `select t.id, t.closed_at, t.cancelled_at from tickets t where t.id = $1 and ${visibleSql(user, '$2')} and $2::int is not null`,
      [id, user.id],
    );
    if (!ticket) throw notFound();
    requireOpen(ticket);

    const analysis = await one(
      pool,
      'select * from vendor_analyses where id = $1 and ticket_id = $2',
      [analysisId, id],
    );
    if (!analysis) throw notFound('分析记录不存在');
    if (analysis.status === 'cancelled') throw conflict('analysis_cancelled', '已取消的分析不能上传日志');

    const visits = await many(pool, `select v.id, v.status, ${crewSql('v')} crew from visits v where v.ticket_id = $1`, [id]);
    if (!canUploadForAnalysis(user, analysis, visits)) {
      throw forbidden('你没有权限上传这次分析的日志');
    }

    const file = await req.file({ limits: { fileSize: MAX_ANALYSIS_FILE_BYTES, files: 1, fields: 5 } });
    if (!file) throw badRequest('没有收到文件');

    const originalName = path.basename(file.filename || '').slice(0, 200) || 'log.txt';
    const ext = path.extname(originalName).toLowerCase();
    const textMime = TEXT_EXT_MIME[ext] ?? null;

    await mkdir(config.uploadDir, { recursive: true });
    const storedName = `${randomUUID()}.bin`;
    const fullPath = path.join(config.uploadDir, storedName);
    const ws = createWriteStream(fullPath, { flags: 'wx' });

    let wsError: Error | null = null;
    ws.on('error', (e) => { wsError = e; });

    let totalBytes = 0;
    const headerBufs: Buffer[] = [];
    let headerLen = 0;
    let decided: { kind: 'binary'; mime: string } | { kind: 'text'; mime: string } | null = null;
    let sawNullByte = false;

    const tooLarge = () => new AppError(413, 'too_large', '文件太大，最多 50 MB');
    const badFormat = () => badRequest('只支持 TXT、LOG、CSV、JSON、ZIP、GZ、JPG、PNG、PDF 格式的文件');

    try {
      for await (const raw of file.file) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (wsError) throw wsError;
        totalBytes += chunk.length;
        if (totalBytes > MAX_ANALYSIS_FILE_BYTES || file.file.truncated) {
          throw tooLarge();
        }

        if (headerLen < 16) {
          const needBytes = 16 - headerLen;
          const slice = chunk.subarray(0, needBytes);
          headerBufs.push(Buffer.from(slice));
          headerLen += slice.length;
        }
        if (!sawNullByte && chunk.includes(0)) {
          sawNullByte = true;
        }

        // 收集满 8 字节后立即判定类型，尽早拒绝非法文件，不必等整个文件传完
        if (!decided && headerLen >= 8) {
          const head = Buffer.concat(headerBufs);
          if (isExecutableHeader(head)) {
            throw badRequest('不允许上传可执行文件');
          }
          const bin = sniffBinary(head);
          if (bin) {
            decided = { kind: 'binary', mime: bin.mime };
          } else if (textMime) {
            decided = { kind: 'text', mime: textMime };
          } else {
            throw badFormat();
          }
        }

        if (decided?.kind === 'text' && sawNullByte) {
          throw badRequest('文本日志不能包含二进制空字节，请检查文件格式');
        }

        if (!ws.write(chunk)) {
          await once(ws, 'drain');
        }
      }

      if (wsError) throw wsError;
      if (file.file.truncated || totalBytes > MAX_ANALYSIS_FILE_BYTES) {
        throw tooLarge();
      }
      if (totalBytes === 0) {
        throw badRequest('上传的文件是空的');
      }

      // 处理小于 8 字节的小文件判定
      if (!decided) {
        const head = Buffer.concat(headerBufs);
        if (isExecutableHeader(head)) {
          throw badRequest('不允许上传可执行文件');
        }
        const bin = sniffBinary(head);
        if (bin) {
          decided = { kind: 'binary', mime: bin.mime };
        } else if (textMime) {
          if (sawNullByte) throw badRequest('文本日志不能包含二进制空字节，请检查文件格式');
          decided = { kind: 'text', mime: textMime };
        } else {
          throw badFormat();
        }
      }

      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.end(() => resolve());
      });
      if (!ws.closed) {
        await once(ws, 'close').catch(() => {});
      }

      const saved = await mutate(user, id, '上传分析日志', async (ctx) => {
        requireOpen(ctx.ticket);
        const cur = await one(ctx.db, 'select * from vendor_analyses where id = $1 and ticket_id = $2', [analysisId, id]);
        if (!cur) throw notFound('分析记录不存在');
        if (cur.status === 'cancelled') throw conflict('analysis_cancelled', '已取消的分析不能上传日志');
        if (!canUploadForAnalysis(user, cur, ctx.visits)) throw forbidden('你没有权限上传这次分析的日志');
        ctx.add({ field: `第 ${cur.seq} 次厂商分析.日志`, from: null, to: originalName });
        return insert(ctx.db, 'vendor_analysis_files', {
          analysisId,
          ticketId: id,
          filename: originalName,
          mime: decided!.mime,
          size: totalBytes,
          storedName,
          uploadedBy: user.id,
        });
      });

      reply.code(201);
      return {
        id: saved.id,
        analysisId: saved.analysisId,
        filename: saved.filename,
        mime: saved.mime,
        size: Number(saved.size),
      };
    } catch (err) {
      // 排干/停止输入流并确保写流完全关闭后再删除文件，防止留下半个文件
      file.file.resume();
      await closeAndRemove(ws, fullPath);
      throw err;
    }
  });

  app.get('/analysis-files/:fileId', async (req, reply) => {
    const user = me(req);
    const { fileId } = s.parse(z.object({ fileId: s.id }), req.params);
    const f = await one(
      pool,
      `select f.* from vendor_analysis_files f
       join tickets t on t.id = f.ticket_id
       where f.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`,
      [fileId, user.id],
    );
    if (!f) throw notFound();
    const fullPath = path.join(config.uploadDir, f.storedName);
    if (!existsSync(fullPath)) throw notFound('文件不存在');

    const isImage = f.mime === 'image/jpeg' || f.mime === 'image/png';
    const disposition = isImage ? 'inline' : 'attachment';
    reply
      .header('content-type', f.mime)
      .header('content-disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(f.filename)}`)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', isImage ? 'private, max-age=86400, immutable' : 'private, no-store');
    return reply.send(createReadStream(fullPath));
  });

  // ---------- 客户平台提交跟踪 ----------

  app.post('/tickets/:id/closures/:closureId/submit', async (req) => {
    const { id, closureId } = s.parse(z.object({ id: s.id, closureId: s.id }), req.params);
    const body = s.parse(closureSubmitBody, req.body);
    return submitClosure(me(req), id, closureId, body);
  });
}
