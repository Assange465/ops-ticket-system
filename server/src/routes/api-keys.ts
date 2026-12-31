// 网页上管理接口密钥。这些地址只认网页登录，密钥自己不能新建或吊销密钥。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me } from '../auth.ts';
import { config } from '../config.ts';
import * as k from '../open/keys.ts';
import { allowed, OPERATIONS } from '../open/operations.ts';
import * as s from '../schemas.ts';

const idOf = (req: { params: unknown }) => s.parse(z.object({ id: s.id }), req.params).id;

export default async function apiKeys(app: FastifyInstance) {
  app.get('/api-keys', async (req) => {
    const user = me(req);
    const { all } = s.parse(z.strictObject({ all: z.literal('1').optional() }), req.query);
    return {
      access: config.apiAccess, publicUrl: config.publicUrl, rows: await k.listKeys(user, !!all),
      // 自己的角色能用哪些操作，新建前先看清楚
      operations: OPERATIONS.filter((o) => allowed({ ...user, via: { keyId: 0, write: true } }, o)).map((o) => ({ name: o.name, title: o.title, write: !!o.write })),
    };
  });
  app.post('/api-keys', { config: { once: true, rateLimit: { max: 10, timeWindow: '5 minutes' } } }, async (req, reply) => {
    const b = s.parse(z.strictObject({ name: s.text(50), write: z.boolean().default(false), days: z.number().int().min(1).max(k.MAX_DAYS, `最长 ${k.MAX_DAYS} 天`), password: z.string().max(200) }), req.body, { days: '有效期', password: '登录密码' });
    reply.code(201);
    return k.createKey(req, me(req), b);
  });
  app.post('/api-keys/:id/revoke', async (req) => { await k.revokeKey(req, me(req), idOf(req)); return { ok: true }; });
  app.get('/api-keys/:id/calls', async (req) => ({ rows: await k.listCalls(me(req), idOf(req)) }));
}
