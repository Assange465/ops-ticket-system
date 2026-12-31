// 同一次提交只执行一次。网页给每次提交带上一个编号，断网重发时用同一个编号。
import type { FastifyInstance } from 'fastify';
import { one, pool } from './db.ts';
import { AppError, badRequest } from './errors.ts';

const HEADER = 'x-request-key';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

declare module 'fastify' {
  interface FastifyRequest { requestKey: string | null; requestSaved: boolean }
  /** once：返回的内容只能给一次，不能存下来重发，例如新建的密钥 */
  interface FastifyContextConfig { once?: boolean }
}

export function idempotency(app: FastifyInstance) {
  app.decorateRequest('requestKey', null);
  app.decorateRequest('requestSaved', false);

  app.addHook('preHandler', async (req, reply) => {
    const key = req.headers[HEADER];
    if (!req.user || key === undefined || req.routeOptions.config.once || ['GET', 'HEAD'].includes(req.method)) return;
    if (typeof key !== 'string' || !UUID.test(key)) throw badRequest('提交编号格式不对');
    const request = `${req.method} ${req.url}`;
    const fresh = await one(pool, 'insert into request_keys (user_id, key, request) values ($1, $2, $3) on conflict do nothing returning key', [req.user.id, key, request]);
    if (fresh) { req.requestKey = key; return; }
    const old = await one(pool, 'select request, status, response from request_keys where user_id = $1 and key = $2', [req.user.id, key]);
    if (old && old.request !== request) throw badRequest('提交编号已经用过');
    if (!old?.status) throw new AppError(409, 'in_progress', '上一次提交还没有处理完，请刷新页面看看是否已经保存');
    return reply.code(old.status).type('application/json; charset=utf-8').send(old.response);
  });

  // 只保存成功的结果。失败时没有写入任何数据，重发应当重新执行
  app.addHook('preSerialization', async (req, reply, payload) => {
    if (req.requestKey && reply.statusCode < 300) {
      await pool.query('update request_keys set status = $3, response = $4 where user_id = $1 and key = $2', [req.user!.id, req.requestKey, reply.statusCode, JSON.stringify(payload)]);
      req.requestSaved = true;
    }
    return payload;
  });
  app.addHook('onResponse', async (req) => {
    if (req.requestKey && !req.requestSaved) await pool.query('delete from request_keys where user_id = $1 and key = $2', [req.user!.id, req.requestKey]);
  });
}
