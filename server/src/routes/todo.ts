import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import * as s from '../schemas.ts';
import { getTodo, nudge } from '../todo.ts';

export default async function todo(app: FastifyInstance) {
  app.get('/todo', async (req) => getTodo(me(req), s.parse(z.strictObject({
    scope: z.enum(['mine', 'role']).optional(), tab: z.enum(['todo', 'waiting', 'paused']).default('todo'), country: z.string().max(100).optional(),
  }), req.query)));
  app.post('/tickets/:id/nudge', async (req) => nudge(need(req, 'edit'), s.parse(z.object({ id: s.id }), req.params).id));
}
