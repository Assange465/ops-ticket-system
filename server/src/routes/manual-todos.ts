import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { me } from '../auth.ts';
import * as m from '../manual-todos.ts';
import * as s from '../schemas.ts';

const idOf = (req: FastifyRequest) => s.parse(z.object({ id: s.id }), req.params).id;
const input = z.strictObject({ title: s.text(200), note: s.optText(2000), ownerId: s.id, ticketId: s.id.nullish(), dueAt: s.time.nullish() });
/** 页面上的叫法 */
const labels = { title: '要做什么' };

export default async function manualTodos(app: FastifyInstance) {
  app.get('/manual-todos', async (req) => m.list(me(req), s.parse(z.strictObject({
    view: z.enum(['open', 'assigned', 'done']).default('open'), scope: z.enum(['mine', 'role']).default('mine'),
  }), req.query)));
  app.get('/tickets/:id/manual-todos', async (req) => m.forTicket(me(req), idOf(req)));
  app.post('/manual-todos', async (req, reply) => { reply.code(201); return m.create(me(req), s.parse(input, req.body, labels)); });
  app.put('/manual-todos/:id', async (req) => {
    const { version, ...b } = s.parse(input.extend({ version: s.id }), req.body, labels);
    return m.edit(me(req), idOf(req), version, b);
  });
  app.post('/manual-todos/:id/done', async (req) => m.finish(me(req), idOf(req), s.parse(z.strictObject({ done: z.boolean() }), req.body).done));
  app.delete('/manual-todos/:id', async (req) => m.remove(me(req), idOf(req)));
}
