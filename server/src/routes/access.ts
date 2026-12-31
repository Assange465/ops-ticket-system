import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { accessCsv, accessWorkbook, importAccess } from '../access/import.ts';
import { STATUSES } from '../access/rules.ts';
import * as a from '../access/store.ts';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { AppError, badRequest } from '../errors.ts';
import * as s from '../schemas.ts';
import { pool } from '../db.ts';
import { notify, roleIds } from '../notify.ts';
import { record } from '../security.ts';

const idOf = (req: FastifyRequest) => s.parse(z.object({ id: s.id }), req.params).id;
const person = z.strictObject({ id: s.id.optional(), userId: s.id.nullish(), name: s.text(100), company: s.optText(100),
  idNo: s.optText(50), visa: s.optText(100), phone: s.optText(40), copyFrom: s.id.optional() });
const request = z.strictObject({
  siteId: s.id, projectId: s.id.nullish(), ticketId: s.id.nullish(), reason: s.text(500), plannedIn: s.time, plannedOut: s.time, note: s.optText(1000),
  people: z.array(person).min(1, '至少要有一个人').max(200, '一张申请最多 200 人'), confirmed: z.boolean().default(false),
});
/** 页面上的叫法 */
const labels = { name: '姓名', reason: '事由' };
const status = z.enum(STATUSES as [string, ...string[]]) as unknown as z.ZodType<(typeof STATUSES)[number]>;
const change = z.strictObject({ people: z.array(z.strictObject({ id: s.id, from: status })).min(1, '请先勾选人员').max(500, '一次最多 500 人'), status, reason: s.optText(500), at: s.time.nullish() });
/** 不写日期时从今天开始，all 表示全部日期 */
const listQuery = z.strictObject({
  siteId: s.id.optional(), projectId: s.id.optional(), status: status.optional(), from: z.union([s.day, z.literal('all')]).optional(), to: s.day.optional(),
  q: z.string().trim().max(100).default(''), page: z.coerce.number().int().min(1).max(100_000).default(1),
});
const filterOf = (req: FastifyRequest): a.Filter => {
  const { from, ...f } = s.parse(listQuery, req.query);
  return { ...f, from: from === 'all' ? undefined : from ?? DateTime.now().setZone(config.timezone).toISODate()! };
};

export default async function access(app: FastifyInstance) {
  app.get('/access', async (req) => a.list(me(req), filterOf(req), config.timezone));
  // 账号被盗时，不能一下子把所有人的证件都取走
  const slow = (max: number, name: string) => {
    const check = app.createRateLimit({ max, timeWindow: '10 minutes', keyGenerator: (req) => `${name}:${req.user!.id}` });
    return async (req: FastifyRequest) => { const q = await check(req); if (!q.isAllowed && q.isExceeded) throw new AppError(429, 'rate_limited', '查看证件太频繁，请 10 分钟后再试'); };
  };
  const [viewQuota, exportQuota] = [slow(100, 'personal'), slow(10, 'personal-export')];
  app.get('/access/export', async (req, reply) => {
    const { personal, ...query } = req.query as Record<string, unknown>;
    if (personal !== undefined) {
      const user = need(req, 'access');
      await exportQuota(req);
      const { rows } = await a.list(user, filterOf({ query } as FastifyRequest), config.timezone, true);
      const shown = await a.personalExport(user, rows);
      const file = await accessWorkbook(rows, shown);
      if (shown.size) {
        await record(pool, req, 'personal_export', { userId: user.id, detail: `${shown.size} 人` });
        await notify(pool, await roleIds(pool, 'admin'), null, `${user.name}导出了 ${shown.size} 人的证件号码、签证和电话`, user.id);
      }
      reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent('入室登记（含证件和电话）.xlsx')}`);
      return file;
    }
    const { rows } = await a.list(me(req), filterOf(req), config.timezone, true);
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent('入室登记.csv')}`);
    return accessCsv(rows);
  });
  app.post('/access', async (req, reply) => {
    const { confirmed, ...b } = s.parse(request, req.body, labels);
    reply.code(201);
    return a.create(need(req, 'access'), b, confirmed);
  });
  app.get('/access/:id', async (req) => a.detail(me(req), idOf(req)));
  // 不用 POST，提交编号会把返回内容存进数据库
  app.get('/access/:id/personal', async (req) => { const user = me(req); await viewQuota(req); return a.personal(user, idOf(req)); });
  app.put('/access/:id', async (req) => {
    const { confirmed, version, ...b } = s.parse(request.extend({ version: s.id }), req.body, labels);
    return a.edit(need(req, 'access'), idOf(req), version, b, confirmed);
  });
  app.post('/access/status', async (req) => a.setStatus(me(req), s.parse(change, req.body)));
  app.post('/access/import', async (req) => {
    const user = need(req, 'access');
    const q = s.parse(z.strictObject({ mode: z.enum(['preview', 'commit']), sheet: z.string().max(200).optional(), order: z.enum(['dmy', 'mdy']).optional(), skipErrors: z.literal('1').optional() }), req.query);
    const f = await req.file();
    if (!f) throw badRequest('没有收到文件');
    return importAccess(user, await f.toBuffer(), { commit: q.mode === 'commit', sheet: q.sheet || undefined, order: q.order, skipErrors: !!q.skipErrors });
  });
  app.get('/tickets/:id/access', async (req) => a.forTicket(me(req), idOf(req)));
}
