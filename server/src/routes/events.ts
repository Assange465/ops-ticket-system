import type { FastifyInstance, FastifyReply } from 'fastify';
import pg from 'pg';
import { me } from '../auth.ts';
import { config } from '../config.ts';

// 用 PostgreSQL 的 LISTEN/NOTIFY 广播更新，部署多个实例时也能互相通知
const clients = new Map<FastifyReply, number>();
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
    for (const [reply, userId] of clients) {
      if (data.users && !data.users.includes(userId)) continue;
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
    clients.set(reply, user.id);
    const beat = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => { clearInterval(beat); clients.delete(reply); });
  });
}
