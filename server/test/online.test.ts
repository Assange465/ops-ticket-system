// 上线以后才有的检查：登录防猜、来访地址、演示账号、安全记录、证件导出提醒
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import { app, call, ids, insert, ok, pool, setup, teardown } from './helper.ts';

const { config } = await import('../src/config.ts');
const { COOKIE, createSession, DEMO_PASSWORD, hashPassword, isOldHash } = await import('../src/auth.ts');
const { ensureAdmin } = await import('../src/bootstrap.ts');
const { secureStart, trustProxy } = await import('../src/security.ts');
const { forgetKeys, seal, unseal } = await import('../src/access/personal.ts');
const { checkZip } = await import('../src/knowledge/zip.ts');
const { deflateRawSync } = await import('node:zlib');

before(setup);
after(teardown);
const c = config as Record<string, unknown>;
const login = (username: string, password: string, ip = '203.0.113.1', to = app) =>
  to.inject({ method: 'POST', url: '/api/login', headers: { 'x-requested-with': 'ops' }, payload: { username, password }, remoteAddress: ip });
const log = async (event: string) => (await ok('admin', 'GET', `/security-log?event=${event}`)).rows as any[];

test('只相信内网里直接连过来的那一层代理，来访的人写的地址不算', async () => {
  const f = trustProxy('true') as (a: string, hop: number) => boolean;
  assert.deepEqual([f('172.18.0.1', 0), f('127.0.0.1', 0), f('::ffff:10.0.0.2', 0), f('fd00::1', 0)], [true, true, true, true]);
  assert.deepEqual([f('203.0.113.9', 0), f('10.0.0.5', 1), f('::ffff:203.0.113.9', 0), f('2001:db8::1', 0)], [false, false, false, false]);
  assert.equal(trustProxy('false'), false);
  assert.equal(trustProxy(''), false);
  const proxied = Fastify({ trustProxy: trustProxy('true') });
  proxied.get('/ip', async (req) => ({ ip: req.ip }));
  const ip = async (remoteAddress: string, forwarded: string) => (await proxied.inject({ url: '/ip', remoteAddress, headers: { 'x-forwarded-for': forwarded } })).json().ip;
  assert.equal(await ip('172.18.0.5', '1.2.3.4, 198.51.100.7'), '198.51.100.7', '取代理写的最后一段');
  assert.equal(await ip('172.18.0.5', '1.2.3.4, 10.0.0.8'), '10.0.0.8', '内网的人也不能冒充别的地址');
  assert.equal(await ip('203.0.113.9', '1.2.3.4'), '203.0.113.9', '不经过代理直接连的，不看它写的地址');
  await proxied.close();
});

test('换很多 IP 猜同一个账号会被挡住，本人在平时的地址还能登录', async () => {
  assert.equal((await login('l2', 'correct-horse-1', '198.51.100.20')).statusCode, 200);
  const seen: number[] = [];
  for (let i = 0; i < 34; i++) seen.push((await login('l2', 'wrong-pass-x', `203.0.113.${10 + (i % 8)}`)).statusCode);
  assert.equal(seen[0], 401);
  assert.equal(seen.at(-1), 429);
  assert.equal((await login('l2', 'correct-horse-1', '203.0.113.99')).statusCode, 429, '没用过的地址，密码对也要等');
  assert.equal((await login('l2', 'correct-horse-1', '198.51.100.20')).statusCode, 200);
  const failed = await log('login_failed');
  assert.ok(failed.length >= 25);
  assert.equal(failed[0].username, 'l2');
  assert.match(failed[0].ip, /^203\.0\.113\./);
  assert.equal((await log('login_blocked')).length, 1, '只记一次');
});

test('不存在的用户名不会写进记录，里面可能是填错位置的密码', async () => {
  assert.equal((await login('my-secret-typed-here', 'x', '203.0.113.50')).statusCode, 401);
  assert.ok(!JSON.stringify((await pool.query('select * from security_log')).rows).includes('my-secret-typed-here'));
});

test('账号的新建、改角色、重置密码都留记录，只有管理员能看', async () => {
  const { id } = await ok('admin', 'POST', '/users', { username: 'rec.user', name: '记录人', roles: ['l1'], password: 'initial-pass-1' });
  await ok('admin', 'PATCH', `/users/${id}`, { roles: ['l1', 'l2'] });
  await ok('admin', 'PATCH', `/users/${id}`, { name: '只改名字' });
  await ok('admin', 'PATCH', `/users/${id}`, { password: 'second-pass-22' });
  assert.equal((await log('user_created'))[0].targetName, '只改名字');
  const changed = await log('user_changed');
  assert.equal(changed.length, 1);
  assert.equal(changed[0].detail, '角色：一线工程师 改成 一线工程师、二线支持');
  assert.equal((await log('password_reset')).length, 1);
  assert.ok(!JSON.stringify((await pool.query('select * from security_log')).rows).includes('second-pass'));
  for (const who of ['tam', 'l2', 'keeper', 'l1a']) assert.equal((await call(who, 'GET', '/security-log')).status, 403);
  assert.equal((await call(null, 'GET', '/security-log')).status, 401);
  assert.equal((await call('admin', 'POST', '/users', { username: 'demo.x', name: '演示', roles: ['l1'], password: DEMO_PASSWORD })).status, 400);
});

test('很久没用的登录会失效，经常用的会续上', async () => {
  const token = await createSession(pool, ids.keeper!);
  const get = async () => (await app.inject({ url: '/api/me', cookies: { [COOKIE]: token } })).statusCode;
  const seen = (ago: string) => pool.query(`update sessions set last_seen_at = now() - $1::interval where user_id = $2`, [ago, ids.keeper]);
  await seen('6 days');
  assert.equal(await get(), 200);
  assert.ok((await pool.query(`select 1 from sessions where user_id = $1 and last_seen_at > now() - interval '1 minute'`, [ids.keeper])).rowCount);
  await seen('8 days');
  assert.equal(await get(), 401);
});

test('以前保存的密码仍然能登录，登录后换成现在的强度', async () => {
  const { scryptSync, randomBytes } = await import('node:crypto');
  const salt = randomBytes(16);
  const old = `scrypt$${salt.toString('base64')}$${scryptSync('older-pass-77', salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26 }).toString('base64')}`;
  assert.ok(isOldHash(old));
  await insert(pool, 'users', { username: 'old.hash', name: '旧密码', roles: ['l1'], passwordHash: old });
  assert.equal((await login('old.hash', 'older-pass-78', '203.0.113.60')).statusCode, 401);
  assert.equal((await login('old.hash', 'older-pass-77', '203.0.113.60')).statusCode, 200);
  const now = (await pool.query(`select password_hash h from users where username = 'old.hash'`)).rows[0].h;
  assert.ok(!isOldHash(now));
  assert.equal((await login('old.hash', 'older-pass-77', '203.0.113.60')).statusCode, 200);
});

test('导出证件会通知管理员，10 分钟内最多导出 10 次', async () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
  await ok('tam', 'POST', '/access', { siteId: ids.freeSite, reason: '维修', plannedIn: day(3), plannedOut: day(3.2), people: [{ name: '持证人', idNo: 'E12345678' }] });
  const got: number[] = [];
  for (let i = 0; i < 11; i++) got.push((await call('tam', 'GET', '/access/export?personal=1')).status);
  assert.deepEqual([got[0], got[9], got[10]], [200, 200, 429]);
  assert.match((await ok('admin', 'GET', '/notifications')).rows[0].body, /测试tam导出了 1 人的证件/);
  assert.equal((await log('personal_export'))[0].detail, '1 人');
});

test('别人能访问到时：停用演示账号，拒绝太短的密钥，没有管理员时补建', async () => {
  const hash = await hashPassword(DEMO_PASSWORD);
  const add = async (username: string, passwordHash = hash) => (await insert(pool, 'users', { username, name: username, roles: ['admin'], passwordHash }) as any).id as number;
  const id = await add('demo.admin');
  const changed = await add('demo.changed', await hashPassword('changed-by-owner-9'));
  const token = await createSession(pool, id);
  const state = async (x: number) => (await pool.query('select active from users where id = $1', [x])).rows[0].active;
  await secureStart();
  assert.equal(await state(id), true, '只在自己电脑上用时不动');
  try {
    c.online = true;
    assert.equal((await login('demo.admin', DEMO_PASSWORD, '203.0.113.70')).statusCode, 403);
    c.personalKey = 'too-short';
    await assert.rejects(secureStart(), /至少 32 位/);
    c.personalKey = '';
    await secureStart();
    assert.equal(await state(id), false);
    assert.equal(await state(changed), true, '改过密码的不动');
    assert.equal((await app.inject({ url: '/api/me', cookies: { [COOKIE]: token } })).statusCode, 401);
    assert.equal((await log('demo_disabled')).length, 1);
    await pool.query(`update users set active = false where 'admin' = any(roles)`);
    await ensureAdmin(); // admin 这个名字已经有人用了，只提示，不报错
    c.adminUsername = 'boss';
    await ensureAdmin();
    assert.equal((await pool.query(`select 1 from users where username = 'boss' and active and must_change_password`)).rowCount, 1);
  } finally { c.online = false; c.adminUsername = 'admin'; c.personalKey = ''; await pool.query(`update users set active = true where username = 'admin'`); }
});

/** 只有一个文件的压缩包。size 是写在目录里的大小，可以和真实的不一样 */
function zip(data: Buffer, size = data.length) {
  const name = Buffer.from('a.xml');
  const packed = deflateRawSync(data);
  const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50); head.writeUInt16LE(8, 8); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(size, 22); head.writeUInt16LE(name.length, 26);
  const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(packed.length, 20); dir.writeUInt32LE(size, 24); dir.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + packed.length, 16);
  return Buffer.concat([head, name, packed, dir, name, end]);
}
test('试用后才设置密钥，以前录入的证件也读得出来', () => {
  c.personalKey = '';
  forgetKeys();
  const before = seal('idNo', 'E11112222');
  c.personalKey = 'a'.repeat(32);
  forgetKeys();
  const now = seal('idNo', 'E33334444');
  assert.deepEqual([unseal('idNo', before), unseal('idNo', now)], ['E11112222', 'E33334444']);
  c.personalKey = '';
  forgetKeys();
  assert.deepEqual([unseal('idNo', before), unseal('idNo', now)], ['E11112222', undefined]);
});

test('解开后特别大的表格不读，写了假大小的也不读', async () => {
  await checkZip(zip(Buffer.from('<a/>')));
  await assert.rejects(checkZip(zip(Buffer.alloc(1000), 300 * 1024 * 1024)), /解压后太大/);
  await assert.rejects(checkZip(zip(Buffer.alloc(50 * 1024 * 1024), 1000)), /无法读取/);
});

test('把网址编码后再请求，登录、来源和初始密码的检查一样有效', async () => {
  const temp = (await insert(pool, 'users', { username: 'must.change', name: '新人', roles: ['tam'], passwordHash: 'x', mustChangePassword: true }) as any).id;
  const cookies = { [COOKIE]: await createSession(pool, temp) };
  for (const path of ['/api/tickets', '/%61pi/tickets', '/ap%69/tickets']) {
    const no = await app.inject({ url: path });
    assert.deepEqual([no.statusCode, no.json().error, no.headers['cache-control']], [401, 'unauthorized', 'no-store'], path);
    assert.equal((await app.inject({ url: path, cookies })).json().error, 'password_change_required', path);
    assert.equal((await app.inject({ method: 'POST', url: path, cookies, payload: {} })).json().error, 'csrf', path);
  }
  assert.equal((await app.inject({ url: '/api/nothing-here' })).statusCode, 401);
});

/** 所有接口都走一遍，以后加的接口忘了检查登录时，这里会失败 */
test('除登录、退出、健康检查和接口文档外，每个接口不登录都是 401', async () => {
  // 打印出来的是一棵树，把每一层拼起来就是完整的网址
  const stack: string[] = [];
  const all = app.printRoutes({ commonPrefix: false }).split('\n').flatMap((line) => {
    const m = /^(.*?[├└]── )(\S*)(?: \(([A-Z, ]+)\))?/.exec(line);
    if (!m) return [];
    const depth = m[1]!.length / 4 - 1;
    stack.splice(depth, Infinity, m[2]!);
    const url = stack.join('');
    return m[3] && url.startsWith('/api/') ? m[3].split(', ').filter((x) => x !== 'HEAD').map((method) => [method, url] as const) : [];
  });
  assert.ok(all.length > 100, `只找到 ${all.length} 个接口`);
  const open = [];
  for (const [method, url] of all) {
    const r = await app.inject({ method: method as 'GET', url: url.replace(/:\w+/g, '1'), headers: { 'x-requested-with': 'ops' }, remoteAddress: '203.0.113.200' });
    if (r.statusCode !== 401) open.push(`${method} ${url}`);
  }
  assert.deepEqual(open.sort(), ['GET /api/health', 'GET /api/v1/openapi.json', 'POST /api/login', 'POST /api/logout']);
});

test('响应头：不收录、不缓存、不能嵌进别的网页，退出时清缓存', async () => {
  const r = await app.inject({ url: '/api/health' });
  assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(String(r.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.match(String(r.headers['content-security-policy']), /script-src 'self'/);
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  assert.equal((await call('l1b', 'POST', '/logout')).headers['clear-site-data'], '"cache"');
  assert.equal((await log('logout')).length, 1);
});
