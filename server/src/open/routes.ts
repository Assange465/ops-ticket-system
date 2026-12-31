// 对外接口的地址：/api/v1/… 和 /mcp。只认接口密钥，登录检查在 app.ts 里按 config.open 判断。
import type { FastifyInstance } from 'fastify';
import { AppError, badRequest, notFound } from '../errors.ts';
import type { Row } from '../db.ts';
import { closeMcp, serveMcp } from './mcp.ts';
import { fromUrl, openApi } from './openapi.ts';
import { OPERATIONS, runOperation } from './operations.ts';

const byKey = { open: 'key', rateLimit: false } as const;

export default async function open(app: FastifyInstance) {
  // 每个密钥一分钟 120 次，所有操作和两种接入方式合在一起算。路由上的 rateLimit 是每个地址分开算的，所以不用它
  const usage = app.createRateLimit({ max: 120, timeWindow: '1 minute', keyGenerator: (req) => `key:${req.user!.via!.keyId}` });
  app.addHook('onRequest', async (req, reply) => {
    if (!req.user) return;
    const n = await usage(req);
    if (n.isAllowed || !n.isExceeded) return;
    reply.header('retry-after', n.ttlInSeconds);
    throw new AppError(429, 'rate_limited', `一分钟最多 120 次，请 ${n.ttlInSeconds} 秒后再试`);
  });

  app.get('/api/v1/openapi.json', { config: { open: 'public' } }, async () => openApi());

  for (const o of OPERATIONS) {
    app.route({
      method: o.method, url: `/api/v1${o.path.replace(/\{(\w+)\}/g, ':$1')}`, config: byKey,
      handler: async (req, reply) => {
        const params = fromUrl(o, req.params as Row, {});
        let input: Row = fromUrl(o, req.params as Row, req.query as Row);
        if (o.method !== 'GET') {
          const body = req.body ?? {};
          if (typeof body !== 'object' || Array.isArray(body)) throw badRequest('提交的内容要是一个 JSON 对象');
          input = { ...body, ...params };
        }
        const out = await runOperation(req.user!, o, input, 'api');
        if (o.method === 'POST') reply.code(201);
        return out;
      },
    });
  }

  app.all('/api/v1/*', { config: byKey }, async () => { throw notFound('没有这个地址，可用的操作见 /api/v1/openapi.json'); });

  app.post('/mcp', { config: byKey }, serveMcp);
  // 不提供长连接和会话。写明白，不然会落到网页首页
  for (const method of ['GET', 'DELETE'] as const) {
    app.route({ method, url: '/mcp', config: byKey, handler: async (_req, reply) => reply.code(405).header('allow', 'POST').send({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed.' } }) });
  }
  app.addHook('onClose', closeMcp);
}
