import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { COOKIE, userFromRequest } from './auth.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { AppError } from './errors.ts';
import { idempotency } from './idempotency.ts';
import { keyAuth } from './open/keys.ts';
import open from './open/routes.ts';
import apiKeys from './routes/api-keys.ts';
import { requireDisk, trustProxy } from './security.ts';
import auth from './routes/auth.ts';
import bulk from './routes/bulk.ts';
import catalog from './routes/catalog.ts';
import access from './routes/access.ts';
import siteEntries from './routes/site-entries.ts';
import analysis from './routes/analysis.ts';
import checklists from './routes/checklists.ts';
import contacts from './routes/contacts.ts';
import manualTodos from './routes/manual-todos.ts';
import messages from './routes/messages.ts';
import corrections from './routes/corrections.ts';
import events from './routes/events.ts';
import exchange from './routes/exchange.ts';
import files from './routes/files.ts';
import intake from './routes/intake.ts';
import knowledge from './routes/knowledge.ts';
import parts from './routes/parts.ts';
import returns from './routes/returns.ts';
import roster from './routes/roster.ts';
import security from './routes/security.ts';
import stats from './routes/stats.ts';
import devices from './routes/devices.ts';
import prefill from './routes/prefill.ts';
import tickets from './routes/tickets.ts';
import todo from './routes/todo.ts';
import views from './routes/views.ts';

const PUBLIC = new Set(['/api/login', '/api/logout', '/api/health']);
const BEFORE_PASSWORD_CHANGE = new Set(['/api/me', '/api/password']);

/** 按匹配到的接口判断，不按网址判断：/%61pi/tickets 解码后也是 /api/tickets，只看网址就会漏掉登录检查 */
const apiPath = (req: FastifyRequest): string | null => {
  const route = req.routeOptions.url ?? '';
  const path = route.startsWith('/api/') ? route : req.url.split('?')[0]!;
  return path.startsWith('/api/') ? path : null;
};

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  // requestTimeout：收完一个请求最多等多久。留得长一些，手机信号差时也能传完 50 MB 的日志
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: trustProxy(config.trustProxy), bodyLimit: 1024 * 1024, requestTimeout: 15 * 60_000 });

  await app.register(helmet, {
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], upgradeInsecureRequests: null,
    } },
    hsts: config.cookieSecure && { includeSubDomains: false }, // 不影响同一域名下的其他网站
  });
  await app.register(compress);
  await app.register(cookie);
  await app.register(rateLimit, {
    // 已登录的按会话计数，同一办公室共用出口 IP 时不会互相影响
    max: 600, timeWindow: '1 minute', keyGenerator: (req) => (req.cookies[COOKIE] ? `s:${req.cookies[COOKIE]}` : req.ip),
    errorResponseBuilder: () => new AppError(429, 'rate_limited', '操作太频繁，请稍后再试'),
  });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 1, fields: 5 } });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.code, message: err.message, details: err.details });
    if (err.statusCode === 413) return reply.code(413).send({ error: 'too_large', message: '文件太大，最多 20 MB' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: 'bad_request', message: '请求格式不对' });
    console.error(req.method, req.url.split('?')[0], err);
    return reply.code(500).send({ error: 'internal', message: '服务器出错了，请稍后再试' });
  });

  app.decorateRequest('user', null);
  const byKey = keyAuth(app);
  // 上面按会话计数，会话编号可以随便编，所以每个 IP 再有一个总的上限。一个办公室几十人共用出口也够用
  const perIp = app.createRateLimit({ max: 3000, timeWindow: '1 minute', keyGenerator: (req) => `ip:${req.ip}` });
  // 默认所有接口都要登录，只有 PUBLIC 里的例外
  app.addHook('onRequest', async (req, reply) => {
    // 对外接口只认密钥，不看 cookie，所以也不会有跨站冒用。它按密钥限制次数，云端 AI 工具的用户会共用出口 IP
    const { open } = req.routeOptions.config;
    if (open === 'public') return;
    if (open === 'key') {
      reply.header('www-authenticate', 'Bearer');
      req.user = await byKey(req);
      reply.removeHeader('www-authenticate');
      return;
    }
    const path = apiPath(req);
    if (!path) return;
    const quota = await perIp(req);
    if (!quota.isAllowed && quota.isExceeded) throw new AppError(429, 'rate_limited', '操作太频繁，请稍后再试');
    // 浏览器跨站请求带不上自定义请求头，用来防止 CSRF
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-requested-with'] !== 'ops') throw new AppError(403, 'csrf', '请求来源不对，请刷新页面');
    if (PUBLIC.has(path)) return;
    req.user = await userFromRequest(req);
    if (!req.user) throw new AppError(401, 'unauthorized', '请先登录');
    if (req.user.mustChangePassword && !BEFORE_PASSWORD_CHANGE.has(path)) throw new AppError(403, 'password_change_required', '请先修改初始密码');
    if (/^multipart\//i.test(req.headers['content-type'] ?? '')) await requireDisk();
  });
  idempotency(app);
  app.addHook('onSend', async (req, reply) => {
    // 内部系统，不让搜索引擎收录。用不到的浏览器功能都关掉
    reply.header('x-robots-tag', 'noindex, nofollow').header('permissions-policy', 'camera=(self), geolocation=(), microphone=(), payment=(), usb=()');
    if ((apiPath(req) || req.routeOptions.config.open) && !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
  });

  await app.register(async (api) => {
    api.get('/health', async () => { await pool.query('select 1'); return { ok: true }; });
    for (const routes of [auth, tickets, corrections, files, parts, catalog, events, stats, exchange, intake, returns, todo, manualTodos, checklists, analysis, contacts, messages, devices, prefill, roster, bulk, knowledge, access, siteEntries, views, security, apiKeys]) await api.register(routes);
  }, { prefix: '/api' });
  if (config.apiAccess !== 'off') await app.register(open);

  const web = fileURLToPath(new URL('../../web/dist', import.meta.url));
  if (existsSync(web)) {
    await app.register(fastifyStatic, {
      root: web, cacheControl: false,
      setHeaders: (res, file) => { res.header('cache-control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    // /.well-known/ 和 /mcp：AI 工具会来探测，给它网页会让它报看不懂的错
    if (/^\/(api|\.well-known|mcp)(\/|$|\?)/.test(req.url) || req.method !== 'GET' || !existsSync(web)) return reply.code(404).send({ error: 'not_found', message: '没有这个地址' });
    return reply.sendFile('index.html');
  });
  return app;
}
