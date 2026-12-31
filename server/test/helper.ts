// 集成测试的公共部分：每个测试文件开始时清空测试库
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://ops:ops@localhost:5432/ops_test';
process.env.UPLOAD_DIR = `/tmp/ops-test-uploads-${process.pid}`;
process.env.NOTIFY_WEBHOOK_URL = '';
process.env.SLA_STOP = 'closed';
process.env.SLA_RISK_HOURS = '4';
if (!/test/.test(new URL(process.env.DATABASE_URL).pathname)) throw new Error('测试库的名字里必须有 test，避免误清正式数据');

const { pool, migrate, insert } = await import('../src/db.ts');
const { buildApp } = await import('../src/app.ts');
const { hashPassword, createSession, COOKIE } = await import('../src/auth.ts');
import type { FastifyInstance } from 'fastify';

export { insert, pool };
export let app: FastifyInstance;
export const ids: Record<string, number> = {};
const cookies: Record<string, string> = {};

export async function setup() {
  // 看实际连上的库，不看环境变量：测试文件如果先导入了 src/ 里的模块，连接会指向正式库
  const db = (await pool.query('select current_database() name')).rows[0].name;
  if (!/test/.test(db)) throw new Error(`连接的是 ${db}，不是测试库，已停止。测试文件里请从 helper.ts 导入 pool 和 insert，不要直接导入 src/db.ts`);
  await pool.query('drop schema public cascade; create schema public');
  await migrate();
  app = await buildApp();
  await app.ready();
  const passwordHash = await hashPassword('correct-horse-1');
  const people: [string, string[]][] = [['admin', ['admin']], ['tam', ['tam']], ['keeper', ['keeper']], ['l2', ['l2']], ['l1a', ['l1']], ['l1b', ['l1']]];
  for (const [name, roles] of people) {
    const u = await insert<{ id: number }>(pool, 'users', { username: name, name: `测试${name}`, roles, passwordHash });
    ids[name] = u.id;
    cookies[name] = await createSession(pool, u.id);
  }
  const sla = (await pool.query(`select id, code from sla_policies`)).rows;
  for (const p of sla) ids[p.code] = p.id;
  ids.site = (await insert(pool, 'sites', { code: 'DC1', name: '示例机房一', country: '新加坡', timezone: 'Asia/Singapore' }) as any).id;
  ids.freeSite = (await insert(pool, 'sites', { code: 'DC2', name: '示例机房二', country: '新加坡', timezone: 'Asia/Singapore', onsiteConfirmRequired: false }) as any).id;
  ids.project = (await insert(pool, 'projects', { code: 'P1', name: '示例项目', vendor: '示例厂商', country: '新加坡', slaPolicyId: ids['5BD'], tamId: ids.tam, closePlatforms: ['平台甲', '平台乙'] }) as any).id;
}
export async function teardown() { await app.close(); await pool.end(); }

export async function call(as: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: method as any, url: `/api${url}`, payload: body as any,
    headers: { 'x-requested-with': 'ops', ...headers }, cookies: as ? { [COOKIE]: cookies[as] } : {},
  });
  return { status: res.statusCode, body: res.headers['content-type']?.toString().includes('json') ? res.json() : res.body, headers: res.headers } as { status: number; body: any; headers: any };
}
export async function ok(as: string, method: string, url: string, body?: unknown) {
  const r = await call(as, method, url, body);
  if (r.status >= 300) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
let n = 0;
export async function newTicket(extra: Record<string, unknown> = {}, as = 'tam') {
  return ok(as, 'POST', '/tickets', {
    sr: `SR-TEST-${++n}`, projectId: ids.project, siteId: ids.freeSite, description: '测试工单', reportedAt: new Date(Date.now() - 3600_000).toISOString(), ...extra,
  });
}
export const get = (id: number, as = 'admin') => ok(as, 'GET', `/tickets/${id}`);
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
export async function upload(as: string, id: number, query: string, data: Uint8Array = PNG, filename = 'a.png') {
  const b = 'xxBOUNDARYxx';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return call(as, 'POST', `/tickets/${id}/attachments?${query}`, payload, { 'content-type': `multipart/form-data; boundary=${b}` });
}

/** 现在有的全部接口：[方法, 网址]。以后加的接口也会出现在这里 */
export function allRoutes(): (readonly [string, string])[] {
  // 打印出来的是一棵树，把每一层拼起来就是完整的网址
  const stack: string[] = [];
  return app.printRoutes({ commonPrefix: false }).split('\n').flatMap((line) => {
    const m = /^(.*?[├└]── )(\S*)(?: \(([A-Z, ]+)\))?/.exec(line);
    if (!m) return [];
    const depth = m[1]!.length / 4 - 1;
    stack.splice(depth, Infinity, m[2]!);
    const url = stack.join('').replace(/(:\w+)(\|:\w+)+/g, '$1'); // 同一个位置有两种参数名时，只留一个
    return m[3] && url.startsWith('/api/') ? m[3].split(', ').filter((x) => x !== 'HEAD').map((method) => [method, url] as const) : [];
  });
}
