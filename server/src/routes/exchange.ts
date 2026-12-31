import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { badRequest } from '../errors.ts';
import * as s from '../schemas.ts';
import { createExportStream, exportFilename } from '../exchange/export.ts';
import { runImport } from '../exchange/import.ts';
import { listQuery } from './tickets.ts';

const importQuery = z.strictObject({
  mode: z.enum(['preview', 'commit']).default('preview'),
  skipErrors: z.literal('1').optional(),
});

export default async function exchange(app: FastifyInstance) {
  app.post('/import', async (req) => {
    const user = need(req, 'import');
    const q = s.parse(importQuery, req.query);
    const file = await req.file();
    if (!file || file.fieldname !== 'file') {
      throw badRequest('请上传名为 file 的 .xlsx 或 CSV 文件');
    }
    const buf = await file.toBuffer();
    return runImport(user, buf, { mode: q.mode, skipErrors: q.skipErrors === '1' });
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
