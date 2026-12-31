// 更正已经登记的内容：处理记录、到场和离场时间。每次更正都留下改之前的内容。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me } from '../auth.ts';
import { insert, one, tx, update } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { can, visibleSql, type User } from '../permissions.ts';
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
    const mine = [v.engineerId, v.supportId].includes(user.id) && v.reviewStatus !== 'approved';
    if (!mine && !can(user, 'field')) throw forbidden('审核通过后，只有 TAM 或二线能更正时间');
    if (input.arrivedAt && !v.arrivedAt) throw conflict('not_arrived', '还没有登记到场');
    if (input.leftAt && !v.leftAt) throw conflict('not_left', '还没有登记离场');
    const [arrivedAt, leftAt] = [input.arrivedAt ?? v.arrivedAt, input.leftAt ?? v.leftAt];
    if ([arrivedAt, leftAt].some((d) => d && d.getTime() > Date.now() + 5 * 60_000)) throw badRequest('时间不能晚于现在');
    if (leftAt && leftAt < arrivedAt) throw badRequest('离场时间不能早于到场时间');
    const wasDone = ctx.ticket.completedAt && v.leftAt && ctx.ticket.completedAt.getTime() === v.leftAt.getTime();
    await ctx.setChild('visits', v, { arrivedAt, leftAt }, `第 ${v.seq} 次上门`);
    // 修好时间取自这次离场时跟着改，SLA 才算得准
    if (wasDone) ctx.set({ completedAt: leftAt });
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
}
