import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { COOKIE, createSession, destroySession, dummyHash, hashPassword, me, verifyPassword } from '../auth.ts';
import { config } from '../config.ts';
import { one, pool, tx } from '../db.ts';
import { AppError, badRequest } from '../errors.ts';
import { revokeAllKeys } from '../open/keys.ts';
import { can } from '../permissions.ts';
import * as s from '../schemas.ts';

export default async function auth(app: FastifyInstance) {
  // 同一办公室的人往往共用一个出口 IP，所以主要按“IP + 用户名”限制，单个 IP 只设一个宽松的上限
  const perUser = app.createRateLimit({
    max: 10, timeWindow: '5 minutes', keyGenerator: (req) => `login:${req.ip}:${String((req.body as any)?.username ?? '').trim().toLowerCase()}`,
  });
  app.post('/login', { config: { rateLimit: { max: 100, timeWindow: '5 minutes', keyGenerator: (req) => `login-ip:${req.ip}` } } }, async (req, reply) => {
    const body = s.parse(z.strictObject({ username: z.string().max(100), password: z.string().max(200) }), req.body);
    const quota = await perUser(req);
    if (!quota.isAllowed && quota.isExceeded) throw new AppError(429, 'rate_limited', '登录太频繁，请 5 分钟后再试');
    const u = await one(pool, 'select * from users where lower(username) = lower($1) and active', [body.username.trim()]);
    const ok = await verifyPassword(body.password, u?.passwordHash ?? (await dummyHash));
    if (!u || !ok) throw new AppError(401, 'login_failed', '用户名或密码不对');
    const token = await createSession(pool, u.id);
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: config.sessionDays * 86400 });
    return { ok: true };
  });

  app.post('/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await destroySession(token);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/me', async (req) => {
    const u = me(req);
    return {
      user: u,
      can: { create: can(u, 'create'), edit: can(u, 'edit'), stuck: can(u, 'stuck'), knowledge: can(u, 'knowledge'), access: can(u, 'access'), import: can(u, 'import'), manage: can(u, 'manage'), handlePart: can(u, 'handlePart'), review: can(u, 'review'), schedule: can(u, 'schedule'), templates: can(u, 'templates') },
      settings: { timezone: config.timezone, slaStop: config.slaStop, slaRiskHours: config.slaRiskHours, overtimeCategories: s.OVERTIME, sourceUrl: config.sourceUrl, personalDays: config.personalDays, apiAccess: config.apiAccess },
    };
  });

  app.post('/password', { config: { rateLimit: { max: 10, timeWindow: '5 minutes' } } }, async (req, reply) => {
    const u = me(req);
    const body = s.parse(z.strictObject({ current: z.string().max(200), next: s.password }), req.body);
    const row = await one(pool, 'select password_hash from users where id = $1', [u.id]);
    if (!(await verifyPassword(body.current, row!.passwordHash))) throw badRequest('当前密码不对');
    if (body.current === body.next) throw badRequest('新密码不能和当前密码一样');
    const hash = await hashPassword(body.next);
    // 改密码后，其他设备上的登录和接口密钥全部失效
    const token = await tx(async (db) => {
      await db.query('update users set password_hash = $2, must_change_password = false where id = $1', [u.id, hash]);
      await db.query('delete from sessions where user_id = $1', [u.id]);
      await revokeAllKeys(db, u.id, u.id);
      return createSession(db, u.id);
    });
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: config.sessionDays * 86400 });
    return { ok: true };
  });
}
