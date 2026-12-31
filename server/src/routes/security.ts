import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { need } from '../auth.ts';
import * as s from '../schemas.ts';
import { EVENTS, listSecurity } from '../security.ts';

export default async function security(app: FastifyInstance) {
  app.get('/security-log', async (req) => {
    need(req, 'manage');
    return listSecurity(s.parse(z.strictObject({
      event: z.enum(Object.keys(EVENTS) as [string, ...string[]]).optional(), page: z.coerce.number().int().min(1).max(100_000).default(1),
    }), req.query));
  });
}
