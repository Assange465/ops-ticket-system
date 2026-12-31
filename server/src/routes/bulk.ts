import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as act from '../actions.ts';
import { need } from '../auth.ts';
import { many, one, pool } from '../db.ts';
import { AppError, badRequest, conflict, notFound } from '../errors.ts';
import { visibleSql, type User } from '../permissions.ts';
import * as s from '../schemas.ts';
import { editTicket } from '../tickets.ts';

const base = { ids: z.array(s.id).min(1, '请先勾选工单').max(100, '一次最多 100 张').transform((a) => [...new Set(a)]) };
const body = z.discriminatedUnion('action', [
  z.strictObject({ ...base, action: z.literal('assign'), tamId: s.id.optional(), l2Id: s.id.optional() }),
  z.strictObject({ ...base, action: z.literal('visit'), engineerId: s.id.optional(), scheduledAt: s.time.optional(), reason: s.optText(500) }),
  z.strictObject({ ...base, action: z.literal('stuck'), ...s.stuck.shape }),
]);
type Body = z.output<typeof body>;
const RIGHT = { assign: 'edit', visit: 'schedule', stuck: 'stuck' } as const;

/** 只查出要传给现有函数的内容，修改和检查都由它们做 */
async function run(user: User, id: number, b: Body): Promise<void> {
  const t = await one(pool, `select t.version, t.l2_id from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [id, user.id]);
  if (!t) throw notFound('找不到这张工单');
  if (b.action === 'assign') return editTicket(user, id, t.version, { ...(b.tamId ? { tamId: b.tamId } : {}), ...(b.l2Id ? { l2Id: b.l2Id } : {}) });
  if (b.action === 'stuck') { const { ids: _ids, action: _action, ...input } = b; return act.setStuck(user, id, input); }
  const input = { ...(b.engineerId ? { engineerId: b.engineerId } : {}), ...(b.scheduledAt ? { scheduledAt: b.scheduledAt } : {}) };
  const active = await one(pool, `select id, status from visits where ticket_id = $1 and status in ('planned', 'in_progress') order by seq desc limit 1`, [id]);
  if (active?.status === 'in_progress') throw conflict('arrived', '工程师已经到场，这次上门没有改');
  if (active) await act.changeVisit(user, id, active.id, input, b.reason ?? undefined);
  // 和预约窗口一样，现场支持先填这张工单的二线
  else await act.addVisit(user, id, { ...input, ...(t.l2Id ? { supportId: t.l2Id } : {}), ...(b.reason ? { reason: b.reason } : {}) });
}

export default async function bulk(app: FastifyInstance) {
  app.post('/tickets/bulk', async (req) => {
    const b = s.parse(body, req.body);
    const user = need(req, RIGHT[b.action]);
    if (b.action === 'assign' && !b.tamId && !b.l2Id) throw badRequest('请选择 TAM 或二线');
    if (b.action === 'visit' && !b.engineerId && !b.scheduledAt) throw badRequest('请选择工程师或上门时间');
    const failed: { id: number; number: string | null; message: string }[] = [];
    // 逐张处理，每张自己一个事务。一张不成功不影响其他的，也不会占满数据库连接
    for (const id of b.ids) {
      try {
        await run(user, id, b);
      } catch (err) {
        if (!(err instanceof AppError)) req.log.error(err);
        failed.push({ id, number: null, message: err instanceof AppError ? err.message : '服务器出错了，请稍后再试' });
      }
    }
    if (failed.length) {
      const rows = await many(pool, `select t.id, t.number from tickets t where t.id = any($1::int[]) and $2::int is not null and ${visibleSql(user, '$2')}`, [failed.map((f) => f.id), user.id]);
      const numbers = new Map(rows.map((r) => [r.id, r.number]));
      for (const f of failed) f.number = numbers.get(f.id) ?? null;
    }
    return { done: b.ids.length - failed.length, failed };
  });
}
