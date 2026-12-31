import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { COOKIE, createSession, DEMO_PASSWORD, destroySession, dummyHash, hashPassword, isOldHash, me, userFromToken, verifyPassword } from '../auth.ts';
import { config } from '../config.ts';
import { one, pool, tx } from '../db.ts';
import { AppError, badRequest } from '../errors.ts';
import { revokeAllKeys } from '../open/keys.ts';
import { can } from '../permissions.ts';
import * as s from '../schemas.ts';
import { blocked, knownPlace, record } from '../security.ts';

export default async function auth(app: FastifyInstance) {
  // 同一办公室的人往往共用一个出口 IP，所以主要按“IP + 用户名”限制，单个 IP 只设一个宽松的上限
  const perUser = app.createRateLimit({
    max: 10, timeWindow: '5 minutes', keyGenerator: (req) => `login:${req.ip}:${String((req.body as any)?.username ?? '').trim().toLowerCase()}`,
  });
  // 换很多 IP 猜同一个账号时，按账号再限制一次。本人在平时用的地址登录不受影响
  const perAccount = app.createRateLimit({ max: 30, timeWindow: '15 minutes', keyGenerator: (req) => `account:${String((req.body as any)?.username ?? '').trim().toLowerCase()}` });
  app.post('/login', { config: { rateLimit: { max: 100, timeWindow: '5 minutes', keyGenerator: (req) => `login-ip:${req.ip}` } } }, async (req, reply) => {
    const body = s.parse(z.strictObject({ username: z.string().max(100), password: z.string().max(200) }), req.body);
    const quota = await perUser(req);
    if (!quota.isAllowed && quota.isExceeded) throw new AppError(429, 'rate_limited', '登录太频繁，请 5 分钟后再试');
    const u = await one(pool, 'select * from users where lower(username) = lower($1) and active', [body.username.trim()]);
    const total = await perAccount(req);
    if (!total.isAllowed && total.isExceeded && !(u && await knownPlace(u.id, req.ip))) {
      if (u) await blocked(req, u.id);
      throw new AppError(429, 'rate_limited', '这个账号输错太多次，请 15 分钟后再试');
    }
    const ok = await verifyPassword(body.password, u?.passwordHash ?? (await dummyHash));
    if (!u || !ok) {
      // 用户名不存在时不记输入的内容，有人会把密码错填在用户名里
      await record(pool, req, 'login_failed', { userId: u?.id, detail: u ? null : '没有这个用户名，或账号已停用' });
      throw new AppError(401, 'login_failed', '用户名或密码不对');
    }
    if (config.online && !config.allowDemo && body.password === DEMO_PASSWORD) throw new AppError(403, 'demo_password', '这是演示账号公开的密码，不能在正式环境登录');
    if (isOldHash(u.passwordHash)) await pool.query('update users set password_hash = $2 where id = $1 and password_hash = $3', [u.id, await hashPassword(body.password).catch(() => u.passwordHash), u.passwordHash]);
    const token = await createSession(pool, u.id);
    await record(pool, req, 'login', { userId: u.id });
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: config.sessionDays * 86400 });
    return { ok: true };
  });

  app.post('/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    const u = await userFromToken(token);
    if (u) await record(pool, req, 'logout', { userId: u.id });
    if (token) await destroySession(token);
    // 连同浏览器里缓存的照片和附件一起清掉，公用电脑上后面的人看不到
    reply.clearCookie(COOKIE, { path: '/', secure: config.cookieSecure }).header('clear-site-data', '"cache"');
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
      await record(db, req, 'password', { userId: u.id });
      return createSession(db, u.id);
    });
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: config.sessionDays * 86400 });
    return { ok: true };
  });
}
