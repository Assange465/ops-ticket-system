import type { FastifyInstance, FastifyReply } from 'fastify';
import pg from 'pg';
import { COOKIE, me, userFromToken } from '../auth.ts';
import { config } from '../config.ts';

// 用 PostgreSQL 的 LISTEN/NOTIFY 广播更新，部署多个实例时也能互相通知
const clients = new Map<FastifyReply, { userId: number; token: string | undefined }>();
/** 一个人最多同时开几个页面。超过时关掉最早的，浏览器会自动重连 */
const MAX_PER_USER = 30;
let listener: pg.Client | null = null;
let stopped = false;

async function listen(): Promise<void> {
  if (stopped) return;
  const client = new pg.Client({ connectionString: config.databaseUrl });
  const retry = () => { if (listener === client) { listener = null; setTimeout(listen, 2000).unref(); } };
  client.on('error', retry);
  client.on('end', retry);
  client.on('notification', (msg) => {
    const data = JSON.parse(msg.payload!) as { type: string; id?: number; users?: number[] };
    for (const [reply, { userId, token }] of clients) {
      if (data.users && !data.users.includes(userId)) continue;
      if (data.type === 'session') { void recheck(reply, token); continue; }
      // 只发送“哪张工单变了”，内容由页面重新请求，权限仍在接口里检查
      reply.raw.write(`event: ${data.type}\ndata: ${data.id ?? ''}\n\n`);
    }
  });
  listener = client;
  try {
    await client.connect();
    await client.query('listen ops');
    // 断线期间可能漏掉了更新，让页面全部刷新一次
    for (const reply of clients.keys()) reply.raw.write('event: resync\ndata:\n\n');
  } catch { retry(); }
}

/** 登录没了就断开，页面重连时会知道要重新登录。登录还在就是角色变了，让页面重新读取自己的权限 */
async function recheck(reply: FastifyReply, token: string | undefined): Promise<void> {
  const user = await userFromToken(token).catch(() => undefined); // 数据库暂时连不上时不当成退出
  if (user === null) reply.raw.end();
  else if (user) reply.raw.write('event: session\ndata:\n\n');
}

export default async function events(app: FastifyInstance) {
  app.addHook('onReady', async () => { stopped = false; await listen(); });
  app.addHook('preClose', async () => {
    stopped = true;
    for (const reply of clients.keys()) reply.raw.end();
    clients.clear();
    const l = listener; listener = null;
    await l?.end().catch(() => {});
  });
  app.get('/events', { config: { rateLimit: false }, compress: false } as object, (req, reply) => {
    const user = me(req);
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    reply.raw.write('retry: 3000\n\n');
    const mine = [...clients].filter(([, c]) => c.userId === user.id).map(([r]) => r);
    if (mine.length >= MAX_PER_USER) { clients.delete(mine[0]!); mine[0]!.raw.end(); }
    clients.set(reply, { userId: user.id, token: req.cookies[COOKIE] });
    let n = 0;
    const beat = setInterval(async () => {
      reply.raw.write(': ping\n\n');
      // 每 5 分钟看一次登录有没有到期。退出、改密码和停用会马上通知，见 recheck
      if (++n % 12 === 0 && !(await userFromToken(req.cookies[COOKIE]).catch(() => user))) reply.raw.end();
    }, 25_000);
    req.raw.on('close', () => { clearInterval(beat); clients.delete(reply); });
  });
}
