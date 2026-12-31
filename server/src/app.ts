import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { COOKIE, userFromRequest } from './auth.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { AppError } from './errors.ts';
import { idempotency } from './idempotency.ts';
import { keyAuth } from './open/keys.ts';
import open from './open/routes.ts';
import apiKeys from './routes/api-keys.ts';
import auth from './routes/auth.ts';
import bulk from './routes/bulk.ts';
import catalog from './routes/catalog.ts';
import access from './routes/access.ts';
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
import stats from './routes/stats.ts';
import templates from './routes/templates.ts';
import tickets from './routes/tickets.ts';
import todo from './routes/todo.ts';
import views from './routes/views.ts';

const PUBLIC = new Set(['/api/login', '/api/logout', '/api/health']);
const BEFORE_PASSWORD_CHANGE = new Set(['/api/me', '/api/password']);

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: config.trustProxy, bodyLimit: 1024 * 1024 });

  await app.register(helmet, {
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], upgradeInsecureRequests: null,
    } },
    hsts: config.cookieSecure,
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
  // 默认所有接口都要登录，只有 PUBLIC 里的例外
  app.addHook('onRequest', async (req, reply) => {
    // 对外接口只认密钥，不看 cookie，所以也不会有跨站冒用。按路由上的标记判断，不看网址
    const { open } = req.routeOptions.config;
    if (open === 'public') return;
    if (open === 'key') {
      reply.header('www-authenticate', 'Bearer');
      req.user = await byKey(req);
      reply.removeHeader('www-authenticate');
      return;
    }
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/')) return;
    // 浏览器跨站请求带不上自定义请求头，用来防止 CSRF
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-requested-with'] !== 'ops') throw new AppError(403, 'csrf', '请求来源不对，请刷新页面');
    if (PUBLIC.has(path)) return;
    req.user = await userFromRequest(req);
    if (!req.user) throw new AppError(401, 'unauthorized', '请先登录');
    if (req.user.mustChangePassword && !BEFORE_PASSWORD_CHANGE.has(path)) throw new AppError(403, 'password_change_required', '请先修改初始密码');
  });
  idempotency(app);
  app.addHook('onSend', async (req, reply) => {
    if ((req.url.startsWith('/api/') || req.routeOptions.config.open) && !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
  });

  await app.register(async (api) => {
    api.get('/health', async () => { await pool.query('select 1'); return { ok: true }; });
    for (const routes of [auth, tickets, corrections, files, parts, catalog, events, stats, exchange, intake, returns, todo, manualTodos, checklists, analysis, contacts, messages, templates, roster, bulk, knowledge, access, views, apiKeys]) await api.register(routes);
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
