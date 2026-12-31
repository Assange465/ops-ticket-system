import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { insert, many, one, pool, update } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import * as s from '../schemas.ts';
import { compareImport, formatCompareCsv } from '../exchange/compare.ts';
import { createExportStream, exportFilename } from '../exchange/export.ts';
import { runImport } from '../exchange/import.ts';
import { IMPORT_COLUMN_KEYS, IMPORT_FIELD_LABELS, validateMappingDuplicates, type ImportColumnKey } from '../exchange/parse.ts';
import { listQuery } from './tickets.ts';

const importQuery = z.strictObject({
  mode: z.enum(['preview', 'commit']).default('preview'),
  skipErrors: z.literal('1').optional(),
});

const compareQuery = z.strictObject({
  format: z.enum(['json', 'csv']).default('json'),
});

const mappingSchema = z.record(z.string().min(1).max(200), z.enum(IMPORT_COLUMN_KEYS).nullable());

const importOptionsSchema = z.strictObject({
  sheet: z.string().min(1).max(200).optional(),
  mapping: mappingSchema.optional(),
  update: z.boolean().optional(),
  dateOrder: z.enum(['dmy', 'mdy']).optional(),
});

const templateBody = z.strictObject({
  name: s.text(100),
  mapping: mappingSchema,
});

async function readImportMultipart(req: FastifyRequest): Promise<{
  buf: Buffer;
  filename: string;
  options: z.output<typeof importOptionsSchema>;
}> {
  let options: z.output<typeof importOptionsSchema> = {};
  let buf: Buffer | null = null;
  let filename = 'upload';
  let sawFile = false;

  for await (const part of req.parts()) {
    if (part.type === 'field') {
      if (part.fieldname !== 'options') {
        throw badRequest(`不支持的字段：${part.fieldname}`);
      }
      if (sawFile) {
        throw badRequest('options 字段必须排在 file 前面');
      }
      let raw: unknown;
      try {
        raw = JSON.parse(String(part.value));
      } catch {
        throw badRequest('options 必须是合法的 JSON 文字');
      }
      options = s.parse(importOptionsSchema, raw);
      if (options.mapping) validateMappingDuplicates(options.mapping);
    } else if (part.type === 'file') {
      if (part.fieldname !== 'file') {
        part.file.resume();
        throw badRequest('请上传名为 file 的 .xlsx 或 CSV 文件');
      }
      sawFile = true;
      filename = part.filename || 'upload';
      buf = await part.toBuffer();
    }
  }

  if (!buf) {
    throw badRequest('请上传名为 file 的 .xlsx 或 CSV 文件');
  }
  return { buf, filename, options };
}

export default async function exchange(app: FastifyInstance) {
  app.post('/import', async (req) => {
    const user = need(req, 'import');
    const q = s.parse(importQuery, req.query);
    const { buf, filename, options } = await readImportMultipart(req);
    return runImport(user, buf, {
      mode: q.mode,
      skipErrors: q.skipErrors === '1',
      filename,
      sheet: options.sheet,
      mapping: options.mapping as Record<string, ImportColumnKey | null> | undefined,
      update: options.update,
      dateOrder: options.dateOrder,
    });
  });

  app.post('/import/compare', async (req, reply) => {
    need(req, 'import');
    const q = s.parse(compareQuery, req.query);
    const { buf, options } = await readImportMultipart(req);
    const result = await compareImport(buf, {
      sheet: options.sheet,
      mapping: options.mapping as Record<string, ImportColumnKey | null> | undefined,
      dateOrder: options.dateOrder,
    });
    if (q.format === 'csv') {
      const csv = formatCompareCsv(result);
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="compare-diffs.csv"; filename*=UTF-8''${encodeURIComponent('核对差异清单.csv')}`)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'no-store');
      return reply.send(csv);
    }
    return result;
  });

  app.get('/import/batches', async (req) => {
    need(req, 'import');
    const rows = await many(
      pool,
      `select b.id, b.filename, b.file_sha256, b.update_mode, b.total_rows,
              b.created_count, b.updated_count, b.unchanged_count, b.modified_count,
              b.skipped_count, b.failed_count, b.created_at, u.name as user_name
       from import_batches b
       left join users u on u.id = b.user_id
       order by b.created_at desc, b.id desc
       limit 20`,
    );
    return { rows };
  });

  app.get('/import/templates', async (req) => {
    need(req, 'import');
    const rows = await many(
      pool,
      `select t.id, t.name, t.mapping, t.created_at, t.updated_at, u.name as created_by_name
       from import_templates t
       left join users u on u.id = t.created_by
       order by t.updated_at desc, t.id desc`,
    );
    return {
      fields: IMPORT_COLUMN_KEYS.map((key) => ({ key, label: IMPORT_FIELD_LABELS[key] })),
      rows,
    };
  });

  app.post('/import/templates', async (req, reply) => {
    const user = need(req, 'import');
    const body = s.parse(templateBody, req.body);
    validateMappingDuplicates(body.mapping as Record<string, ImportColumnKey | null>);
    try {
      const row = await insert(pool, 'import_templates', {
        name: body.name,
        mapping: JSON.stringify(body.mapping),
        createdBy: user.id,
      });
      reply.code(201);
      return row;
    } catch (err: any) {
      if (err.code === '23505') throw conflict('duplicate', '模板名称已经存在');
      throw err;
    }
  });

  app.patch('/import/templates/:id', async (req) => {
    need(req, 'import');
    const { id } = s.parse(z.object({ id: s.id }), req.params);
    const body = s.parse(templateBody.partial(), req.body);
    if (body.mapping) validateMappingDuplicates(body.mapping as Record<string, ImportColumnKey | null>);
    try {
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (body.name !== undefined) patch.name = body.name;
      if (body.mapping !== undefined) patch.mapping = JSON.stringify(body.mapping);
      const row = await update(pool, 'import_templates', id, patch);
      if (!row) throw notFound('模板不存在');
      return row;
    } catch (err: any) {
      if (err.code === '23505') throw conflict('duplicate', '模板名称已经存在');
      throw err;
    }
  });

  app.delete('/import/templates/:id', async (req) => {
    need(req, 'import');
    const { id } = s.parse(z.object({ id: s.id }), req.params);
    const row = await one(pool, 'delete from import_templates where id = $1 returning id', [id]);
    if (!row) throw notFound('模板不存在');
    return { ok: true };
  });

  app.get('/export', async (req, reply) => {
    const user = me(req);
    const f = s.parse(listQuery, req.query);
    const filename = exportFilename();
    const asciiFallback = filename.replace('工单', 'tickets');
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header(
        'content-disposition',
        `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      )
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store');
    return reply.send(createExportStream(user, f));
  });
}
