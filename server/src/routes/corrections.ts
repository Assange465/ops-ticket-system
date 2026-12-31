// 更正已经登记的内容：处理记录、到场和离场时间。每次更正都留下改之前的内容。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me } from '../auth.ts';
import { insert, one, tx, update } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { can, isOnVisit, visibleSql, type User } from '../permissions.ts';
import { everyone, MAX_ACTUAL, minutesBetween } from '../crew.ts';
import * as s from '../schemas.ts';
import { mutate, requireOpen } from '../tickets.ts';

const params = z.object({ id: s.id, sub: s.id });

/** 只能改自己写的。和写记录一样，不影响工单版本号 */
function changeComment(user: User, ticketId: number, id: number, body: string | null) {
  return tx(async (db) => {
    const c = await one(db, `select c.* from comments c join tickets t on t.id = c.ticket_id
      where c.id = $1 and c.ticket_id = $2 and $3::int is not null and ${visibleSql(user, '$3')} for update of c`, [id, ticketId, user.id]);
    if (!c) throw notFound('处理记录不存在');
    if (c.userId !== user.id) throw forbidden('只能修改自己写的处理记录');
    if (c.withdrawnAt) throw conflict('withdrawn', '这条处理记录已经撤回');
    if (body === c.body) return;
    const now = new Date();
    await update(db, 'comments', id, body === null ? { withdrawnAt: now } : { body, editedAt: now });
    await insert(db, 'audit_log', { ticketId, userId: user.id, action: body === null ? '撤回处理记录' : '修改处理记录', changes: JSON.stringify([{ field: '处理记录', from: c.body, to: body }]) });
    await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'ticket', id: ticketId })]);
  });
}

function correctTimes(user: User, ticketId: number, visitId: number, input: { arrivedAt?: Date; leftAt?: Date; reason: string }) {
  return mutate(user, ticketId, '更正到场和离场时间', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = ctx.visits.find((x) => x.id === visitId);
    if (!v) throw notFound('上门记录不存在');
    const mine = isOnVisit(user, v) && v.reviewStatus !== 'approved';
    if (!mine && !can(user, 'field')) throw forbidden('审核通过后，只有 TAM 或二线能更正时间');
    if (input.arrivedAt && !v.arrivedAt) throw conflict('not_arrived', '还没有登记到场');
    if (input.leftAt && !v.leftAt) throw conflict('not_left', '还没有登记离场');
    const [arrivedAt, leftAt] = [input.arrivedAt ?? v.arrivedAt, input.leftAt ?? v.leftAt];
    if ([arrivedAt, leftAt].some((d) => d && d.getTime() > Date.now() + 5 * 60_000)) throw badRequest('时间不能晚于现在');
    if (leftAt && leftAt < arrivedAt) throw badRequest('离场时间不能早于到场时间');
    const wasDone = ctx.ticket.completedAt && v.leftAt && ctx.ticket.completedAt.getTime() === v.leftAt.getTime();
    // 工时原来就是离场减到场的，跟着时间改；单独填过的不动
    if (v.leftAt) await ctx.db.query('update visit_crew set actual_minutes = $3 where visit_id = $1 and actual_minutes = $2',
      [v.id, Math.min(minutesBetween(v.arrivedAt, v.leftAt), MAX_ACTUAL), Math.min(minutesBetween(arrivedAt, leftAt), MAX_ACTUAL)]);
    await ctx.setChild('visits', v, { arrivedAt, leftAt }, `第 ${v.seq} 次上门`);
    // 修好时间取自这次离场时跟着改，SLA 才算得准
    if (wasDone) ctx.set({ completedAt: leftAt });
  }, input.reason);
}

/** 事后更正每个人的工时。结单以后也能改，不影响工单状态 */
function correctHours(user: User, ticketId: number, visitId: number, input: { crew: { userId: number; minutes: number }[]; reason: string }) {
  if (!can(user, 'schedule')) throw forbidden('只有 TAM 能更正工时');
  return mutate(user, ticketId, '更正工时', async (ctx) => {
    if (ctx.ticket.cancelledAt) throw conflict('cancelled', '工单已经取消');
    const v = ctx.visits.find((x) => x.id === visitId);
    if (!v) throw notFound('上门记录不存在');
    if (v.status !== 'finished') throw conflict('not_left', '离场以后才能更正工时');
    if (input.crew.some((x) => !everyone(v).includes(x.userId))) throw badRequest('填了工时的人不在这次上门里');
    for (const x of input.crew) {
      const c = v.crew.find((y: { userId: number }) => y.userId === x.userId);
      if (c.minutes === x.minutes) continue;
      await ctx.db.query('update visit_crew set actual_minutes = $3 where visit_id = $1 and user_id = $2', [v.id, x.userId, x.minutes]);
      ctx.add({ field: `第 ${v.seq} 次上门.${c.name}的工时（分钟）`, from: c.minutes, to: x.minutes });
    }
  }, input.reason);
}

export default async function corrections(app: FastifyInstance) {
  app.patch('/tickets/:id/comments/:sub', async (req) => {
    const { id, sub } = s.parse(params, req.params);
    await changeComment(me(req), id, sub, s.parse(z.strictObject({ body: s.text(5000) }), req.body).body);
    return { ok: true };
  });
  app.post('/tickets/:id/comments/:sub/withdraw', async (req) => {
    const { id, sub } = s.parse(params, req.params);
    await changeComment(me(req), id, sub, null);
    return { ok: true };
  });
  app.post('/tickets/:id/visits/:sub/times', async (req) => {
    const { id, sub } = s.parse(params, req.params);
    const b = s.parse(z.strictObject({ arrivedAt: s.time.optional(), leftAt: s.time.optional(), reason: s.text(500) }), req.body);
    await correctTimes(me(req), id, sub, b);
    return { ok: true };
  });
  app.post('/tickets/:id/visits/:sub/hours', async (req) => {
    const { id, sub } = s.parse(params, req.params);
    await correctHours(me(req), id, sub, s.parse(s.visitHours, req.body));
    return { ok: true };
  });
}
