import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { app, call, get, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';

const PASSWORD = 'correct-horse-1';
const keys: Record<string, string> = {};

async function newKey(as: string, extra: Record<string, unknown> = {}) {
  return (await ok(as, 'POST', '/api-keys', { name: '测试密钥', days: 30, password: PASSWORD, ...extra })) as { id: number; token: string };
}
async function api(token: string | null, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: method as any, url: `/api/v1${url}`, payload: body as any, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  return { status: res.statusCode, body: res.json() as any, headers: res.headers };
}
async function good(token: string, method: string, url: string, body?: unknown) {
  const r = await api(token, method, url, body);
  if (r.status >= 300) throw new Error(`${method} ${url} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
/** 新建密钥的限流是每人 5 分钟 10 次，直接写进数据库的测试密钥不占次数 */
const quick = async (user: string, extra: Record<string, unknown> = {}) => {
  const token = `ops_${randomBytes(32).toString('base64url')}`;
  const k = await insert<{ id: number }>(pool, 'api_keys', { userId: ids[user], name: `${user} 的密钥`, tokenHash: createHash('sha256').update(token).digest('hex'), hint: token.slice(-4), canWrite: false, expiresAt: new Date(Date.now() + 86400_000), ...extra });
  return { id: k.id, token };
};

before(async () => {
  await setup();
  for (const who of ['admin', 'tam', 'keeper', 'l2', 'l1a']) {
    keys[who] = (await quick(who, { canWrite: true })).token;
    keys[`${who}Read`] = (await quick(who)).token;
  }
});
after(teardown);

test('新建密钥：要密码，只显示一次，数据库和重发记录里都没有原文', async () => {
  assert.equal((await call('tam', 'POST', '/api-keys', { name: 'x', days: 30, password: 'wrong' })).status, 400);
  assert.equal((await call('tam', 'POST', '/api-keys', { name: 'x', days: 366, password: PASSWORD })).status, 400);
  assert.equal((await call('tam', 'POST', '/api-keys', { name: 'x', password: PASSWORD })).status, 400, '必须写有效期');
  const made = await call('tam', 'POST', '/api-keys', { name: '夜班助手', days: 30, password: PASSWORD }, { 'x-request-key': '00000000-0000-4000-8000-000000000001' });
  assert.equal(made.status, 201);
  assert.match(made.body.token, /^ops_[\w-]{43}$/);
  assert.equal(made.headers['cache-control'], 'no-store');
  const dump = JSON.stringify([(await pool.query('select * from api_keys')).rows, (await pool.query('select * from request_keys')).rows, (await pool.query('select * from notifications')).rows]);
  assert.ok(!dump.includes(made.body.token));
  const { rows } = await ok('tam', 'GET', '/api-keys');
  const mine = rows.find((r: any) => r.id === made.body.id);
  assert.equal(mine.canWrite, false, '默认只读');
  assert.equal(mine.hint, made.body.token.slice(-4));
  assert.ok(!JSON.stringify(rows).includes(made.body.token) && !('tokenHash' in mine));
  assert.ok((await ok('tam', 'GET', '/notifications')).rows.some((n: any) => n.body.includes('夜班助手')));
});

test('密钥只能用在对外接口上，网页登录不能用在对外接口上', async () => {
  const bearer = { authorization: `Bearer ${keys.admin}` };
  for (const url of ['/me', '/tickets', '/users', '/api-keys', '/access', '/attachments/1', '/export/tickets']) assert.equal((await call(null, 'GET', url, undefined, bearer)).status, 401, url);
  assert.equal((await call(null, 'POST', '/api-keys', { name: 'x', days: 1, password: PASSWORD }, bearer)).status, 401);
  // helper 的 call 带的是网页登录
  assert.equal((await call('admin', 'GET', '/v1/tickets')).status, 401);
  const mcp = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(mcp.statusCode, 401);
  assert.equal(mcp.headers['www-authenticate'], 'Bearer');
  // 换一种写法的网址也一样
  for (const url of ['/%61pi/v1/tickets', '/api/%761/tickets', '/%6dcp']) assert.equal((await app.inject({ method: url.endsWith('cp') ? 'POST' : 'GET', url })).statusCode, 401, url);
});

test('过期、吊销、停用账号和改密码以后，密钥马上失效', async () => {
  const expired = await quick('tam', { expiresAt: new Date(Date.now() - 1000) });
  assert.match((await api(expired.token, 'GET', '/todo')).body.message, /过期/);
  const k = await quick('l2');
  assert.equal((await api(k.token, 'GET', '/todo')).status, 200);
  assert.equal((await call('l1a', 'POST', `/api-keys/${k.id}/revoke`)).status, 404, '不能吊销别人的');
  assert.equal((await call('l1a', 'GET', `/api-keys/${k.id}/calls`)).status, 404);
  await ok('l2', 'POST', `/api-keys/${k.id}/revoke`);
  assert.equal((await api(k.token, 'GET', '/todo')).status, 401);

  const passwordHash = (await pool.query('select password_hash from users where id = $1', [ids.tam])).rows[0].password_hash;
  const u = await insert<{ id: number }>(pool, 'users', { username: 'leaver', name: '示例离职', roles: ['l2'], passwordHash });
  ids.leaver = u.id;
  const a = await quick('leaver');
  await ok('admin', 'PATCH', `/users/${u.id}`, { active: false });
  assert.equal((await api(a.token, 'GET', '/todo')).status, 401);
  await ok('admin', 'PATCH', `/users/${u.id}`, { active: true });
  assert.equal((await api(a.token, 'GET', '/todo')).status, 401, '重新启用以后，以前的密钥不能活过来');

  const b = await quick('leaver');
  const login = await app.inject({ method: 'POST', url: '/api/login', headers: { 'x-requested-with': 'ops' }, payload: { username: 'leaver', password: PASSWORD } });
  const changed = await app.inject({ method: 'POST', url: '/api/password', headers: { 'x-requested-with': 'ops' }, cookies: { ops_session: login.cookies[0].value }, payload: { current: PASSWORD, next: 'second-pass-22' } });
  assert.equal(changed.statusCode, 200);
  assert.equal((await api(b.token, 'GET', '/todo')).status, 401);

  const c = await quick('leaver');
  await ok('admin', 'PATCH', `/users/${u.id}`, { password: 'third-pass-333' });
  assert.equal((await api(c.token, 'GET', '/todo')).status, 401);
});

test('新建、吊销和用不了的密钥都记进登录记录，同一件事不重复记', async () => {
  const log = async (event: string) => (await ok('admin', 'GET', `/security-log?event=${event}`)).rows as any[];
  const { id, token } = await newKey('keeper', { name: '记录用的密钥', write: true });
  assert.equal((await log('key_created'))[0].detail, '记录用的密钥，可以修改，30 天');
  await ok('admin', 'POST', `/api-keys/${id}/revoke`);
  await ok('admin', 'POST', `/api-keys/${id}/revoke`);
  const revoked = (await log('key_revoked')).filter((r) => r.detail === '记录用的密钥');
  assert.deepEqual(revoked.map((r) => [r.userName, r.targetName]), [['测试admin', '测试keeper']]);
  for (let i = 0; i < 3; i++) assert.equal((await api(token, 'GET', '/todo')).status, 401);
  const failed = (await log('key_failed')).filter((r) => r.detail.startsWith('记录用的密钥'));
  assert.equal(failed.length, 1);
  assert.equal(failed[0].username, 'keeper');
  assert.ok(!JSON.stringify((await pool.query('select * from security_log')).rows).includes(token));
});

test('每人最多 10 个有效的密钥；管理员能看和吊销所有人的', async () => {
  for (let i = 0; i < 10; i++) await quick('l1b');
  const full = await call('l1b', 'POST', '/api-keys', { name: 'x', days: 1, password: PASSWORD });
  assert.match(full.body.message, /最多 10 个/);
  assert.equal((await call('l1b', 'GET', '/api-keys?all=1')).status, 403);
  const { rows } = await ok('admin', 'GET', '/api-keys?all=1');
  const one = rows.find((r: any) => r.userId === ids.l1b);
  await ok('admin', 'POST', `/api-keys/${one.id}/revoke`);
  assert.ok((await ok('l1b', 'GET', '/notifications')).rows.some((n: any) => n.body.includes('管理员吊销了你的接口密钥')));
  await ok('l1b', 'POST', '/api-keys', { name: 'x', days: 1, password: PASSWORD });
});

test('只读密钥不能改数据；能改的密钥也不能超过本人的角色', async () => {
  const t = await newTicket();
  const no = await api(keys.tamRead, 'POST', `/tickets/${t.number}/comments`, { body: 'x' });
  assert.deepEqual([no.status, no.body.error], [403, 'read_only_key']);
  assert.equal((await api(keys.l1a, 'POST', '/tickets', {})).status, 403, '一线不能建单');
  assert.equal((await api(keys.l1a, 'GET', '/options')).status, 403);
  assert.equal((await api(keys.l1a, 'GET', '/stock')).status, 403);
  assert.equal((await api(keys.keeper, 'PATCH', `/tickets/${t.number}`, { version: 1, description: 'x' })).status, 403);
  assert.equal((await get(t.id)).comments.length, 0);
});

test('一线的密钥只看得到自己的工单', async () => {
  const mine = await newTicket();
  const other = await newTicket();
  await ok('tam', 'POST', `/tickets/${mine.id}/visits`, { engineerId: ids.l1a });
  assert.deepEqual((await good(keys.l1a, 'GET', '/tickets')).rows.map((r: any) => r.number), [mine.number]);
  assert.equal((await api(keys.l1a, 'GET', `/tickets/${other.number}`)).status, 404);
  assert.equal((await api(keys.l1a, 'GET', `/tickets/${encodeURIComponent(other.sr)}`)).status, 404);
  assert.equal((await api(keys.l1a, 'POST', `/tickets/${other.number}/comments`, { body: 'x' })).status, 404);
  assert.equal((await api(keys.l1a, 'POST', '/todos', { title: 'x', ticket: other.number })).status, 404);
});

test('电话和证件号码只给末四位，隐藏过的不能写回来', async () => {
  const t = await newTicket({ contact: '示例甲 0065 8000 1234', deviceSn: '13800001111', description: '联系 13900002222，证件 110101199001011237，+65 8123 4567，SN 2102310000000001' });
  await ok('tam', 'POST', `/tickets/${t.id}/comments`, { body: '改打 139-0000-3333' });
  const d = await good(keys.tamRead, 'GET', `/tickets/${t.number}`);
  assert.equal(d.contact, '示例甲 ●●●●1234');
  assert.equal(d.deviceSn, '13800001111', 'SN 不是电话');
  assert.equal(d.description, '联系 ●●●●2222，证件 ●●●●1237，●●●●4567，SN 2102310000000001');
  assert.equal(d.comments[0].body, '改打 ●●●●3333');
  const back = await api(keys.tam, 'PATCH', `/tickets/${t.number}`, { version: d.version, description: `${d.description} 补充` });
  assert.equal(back.status, 400);
  assert.match(back.body.message, /隐藏过的号码/);
  assert.ok((await get(t.id)).description.includes('13900002222'));
  // 冲突时返回的现有内容也要隐藏
  await ok('tam', 'PATCH', `/tickets/${t.id}`, { version: d.version, patch: { description: '新的联系电话 13700004444' } });
  const clash = await api(keys.tam, 'PATCH', `/tickets/${t.number}`, { version: d.version, description: '改成别的' });
  assert.equal(clash.status, 409);
  assert.ok(!JSON.stringify(clash.body).includes('13700004444') && !JSON.stringify(clash.body).includes('13900002222'), JSON.stringify(clash.body));
});

test('入室登记和账号没有对外的操作', async () => {
  const doc = (await api(null, 'GET', '/openapi.json')).body;
  const text = JSON.stringify(doc.paths);
  for (const word of ['access', 'users', 'password', 'personal', 'export', 'attachments', 'api-keys', 'review', 'close"', 'cancel"']) assert.ok(!Object.keys(doc.paths).some((p) => p.includes(word)), word);
  assert.ok(!/证件/.test(text));
  for (const p of ['/access', '/users', '/attachments/1', '/export/tickets']) assert.equal((await api(keys.admin, 'GET', p)).status, 404, p);
});

test('从建单到客户关单，主要操作都能走通', async () => {
  const k = keys.tam;
  const options = await good(k, 'GET', '/options');
  assert.ok(options.projects.some((p: any) => p.code === 'P1') && options.sites.some((x: any) => x.code === 'DC2'));
  const l1 = options.people.find((p: any) => p.name === '测试l1a');
  assert.equal(l1.id, ids.l1a);

  const made = await api(k, 'POST', '/tickets', { sr: 'SR-API-1', project: 'p1', site: 'DC2', description: '3 号盘告警', reportedAt: '2026-01-02T09:00:00+08:00', faultTypes: ['硬盘'], parts: [{ name: '硬盘' }] });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const no = made.body.number;
  const again = await api(k, 'POST', '/tickets', { sr: 'sr-api-1', project: 'P1', site: 'DC2', description: 'x', reportedAt: '2026-01-02T09:00:00+08:00' });
  assert.equal(again.status, 409);
  assert.equal((await api(k, 'POST', '/tickets', { sr: 'SR-API-2', project: 'P1', site: 'DC2', description: 'x', reportedAt: '2026-01-02 09:00' })).status, 400, '时间必须带时区');
  assert.match((await api(k, 'POST', '/tickets', { sr: 'SR-API-2', project: '没有', site: 'DC2', description: 'x', reportedAt: '2026-01-02T09:00:00+08:00' })).body.message, /list_options/);

  let d = await good(k, 'GET', '/tickets/sr-api-1');
  assert.equal(d.number, no);
  assert.equal(new Date(d.reportedAt).toISOString(), '2026-01-02T01:00:00.000Z');
  assert.match(d.reportedAt, /[+-]\d\d:\d\d$/);
  assert.ok(d.next.length || d.quiet);

  await good(k, 'PATCH', `/tickets/${no}`, { version: d.version, rack: 'A01', reason: '现场补充' });
  await good(k, 'POST', `/tickets/${no}/comments`, { body: '已联系驻场' });
  assert.equal((await api(k, 'PATCH', `/tickets/${no}`, { version: d.version, rack: 'B02' })).status, 409, '别人改过同一项');
  assert.equal((await api(k, 'PATCH', `/tickets/${no}`, { version: d.version })).status, 400);
  assert.equal((await api(k, 'PATCH', `/tickets/${no}`, { version: d.version, status: 'closed' })).status, 400, '状态不能直接改');

  const { partId } = await good(k, 'POST', `/tickets/${no}/parts`, { name: '螺丝', qty: 2 });
  for (const p of (await good(k, 'GET', `/tickets/${no}`)).parts) await good(keys.keeper, 'PATCH', `/tickets/${no}/parts/${p.id}`, { status: 'arrived' });
  assert.ok(partId);

  const at = new Date(Date.now() + 86400_000).toISOString();
  await good(k, 'POST', `/tickets/${no}/visits`, { scheduledAt: at, engineerIds: [ids.l1a], supporterIds: [ids.l2] });
  assert.equal((await api(k, 'POST', `/tickets/${no}/visits`, { scheduledAt: at, engineerIds: [ids.l1a] })).status, 409);
  await good(k, 'PATCH', `/tickets/${no}/visits`, { engineerIds: [ids.l1b, ids.l1a], reason: '换主负责人' });
  d = await good(k, 'GET', `/tickets/${no}`);
  assert.deepEqual(d.visits[0].engineers, ['测试l1b', '测试l1a']);
  assert.deepEqual(d.visits[0].supporters, ['测试l2'], '没写的不动');
  const date = d.visits[0].scheduledAt.slice(0, 10);
  assert.ok((await good(k, 'GET', `/schedule?date=${date}`)).rows.some((v: any) => v.number === no));

  assert.match((await api(k, 'POST', `/tickets/${no}/closures`, { platform: '平台甲' })).body.message, /还没有到待客户关单/);
  const id = (await pool.query('select id from tickets where number = $1', [no])).rows[0].id;
  const v = (await get(id)).visits[0].id;
  await ok('l1b', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  assert.match((await api(k, 'PATCH', `/tickets/${no}/visits`, { workerCount: 1 })).body.message, /没有可以改的预约/);
  await ok('l1b', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: 'x', actionTaken: 'y' });
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true, note: '照片已在群里看过' });
  const c = await good(k, 'POST', `/tickets/${no}/closures`, { platform: '平台甲' });
  assert.equal(c.number, no);
  assert.match((await api(k, 'POST', `/tickets/${no}/closures`, { platform: '没有' })).body.message, /平台甲、平台乙/);
  assert.equal((await good(k, 'GET', `/tickets/${no}`)).closures.find((x: any) => x.platform === '平台甲').status, 'closed');

  // 改动记在本人名下，并写明是哪个密钥做的
  const t = await get(id);
  assert.equal(t.comments[0].via, 'tam 的密钥');
  assert.ok(t.history.some((h: any) => h.via === 'tam 的密钥') && t.history.some((h: any) => !h.via));
});

test('网址里的参数按类型换算', async () => {
  const r = await good(keys.adminRead, 'GET', '/tickets?open=true&size=2&page=1&status=new,scheduled&sort=reported');
  assert.equal(r.size, 2);
  assert.equal((await api(keys.adminRead, 'GET', '/tickets?size=abc')).status, 400);
  assert.equal((await api(keys.adminRead, 'GET', '/tickets?opne=true')).status, 400, '写错的参数要报错，不能当没看见');
  assert.equal((await good(keys.adminRead, 'GET', '/tickets?project=P1')).total > 0, true);
  assert.equal((await api(keys.adminRead, 'GET', '/schedule?date=2026-02-30')).status, 400);
});

test('待办、库存、知识库和统计', async () => {
  const todo = await good(keys.tam, 'POST', '/todos', { title: '联系示例客户', dueAt: new Date(Date.now() + 3600_000).toISOString() });
  assert.ok(todo.id);
  assert.ok((await good(keys.tamRead, 'GET', '/todo')).manual.some((m: any) => m.title === '联系示例客户'));
  await insert(pool, 'stock_items', { name: '示例硬盘', sn: 'SN-STOCK-1', pn: 'PN-1', warehouse: '示例仓' });
  assert.equal((await good(keys.keeperRead, 'GET', '/stock?q=SN-STOCK-1')).total, 1);
  const sop = await ok('tam', 'POST', '/knowledge/sops', { title: '换盘步骤', kind: '操作手册', body: '先确认盘位，再拔盘' });
  const found = await good(keys.l1aRead, 'GET', `/knowledge?q=${encodeURIComponent('盘位')}`);
  assert.equal(found.rows[0].id, sop.id);
  assert.match((await good(keys.l1aRead, 'GET', `/knowledge/sop/${sop.id}`)).body, /拔盘/);
  assert.equal((await api(keys.l1aRead, 'GET', '/knowledge/other/1')).status, 400);
  assert.ok(await good(keys.tamRead, 'GET', '/stats'));
  assert.equal((await api(keys.l1aRead, 'GET', '/stats')).status, 403);
});

test('同一个 X-Request-Key 只执行一次', async () => {
  const t = await newTicket();
  const headers = { 'x-request-key': '00000000-0000-4000-8000-0000000000aa' };
  const a = await api(keys.tam, 'POST', `/tickets/${t.number}/comments`, { body: '只写一次' }, headers);
  const b = await api(keys.tam, 'POST', `/tickets/${t.number}/comments`, { body: '只写一次' }, headers);
  assert.deepEqual([a.status, b.status], [201, 201]);
  assert.equal((await get(t.id)).comments.length, 1);
});

test('每次调用都有记录，本人能看到', async () => {
  const k = await quick('tam', { canWrite: true });
  const t = await newTicket();
  await good(k.token, 'GET', `/tickets/${t.number}`);
  await api(k.token, 'GET', '/tickets/WO-NONE');
  const { rows } = await ok('tam', 'GET', `/api-keys/${k.id}/calls`);
  assert.deepEqual(rows.map((r: any) => [r.channel, r.operation, r.number, r.error]), [['api', 'get_ticket', null, 'not_found'], ['api', 'get_ticket', t.number, null]]);
  const used = (await ok('tam', 'GET', '/api-keys')).rows.find((r: any) => r.id === k.id);
  assert.ok(used.lastUsedAt);
});

test('OpenAPI 文档不登录就能看，格式完整，和 docs/api.md 一致', async () => {
  const { status, body: doc, headers } = await api(null, 'GET', '/openapi.json');
  assert.equal(status, 200);
  assert.equal(headers['access-control-allow-origin'], undefined);
  assert.match(doc.openapi, /^3\.1/);
  const all = Object.entries<any>(doc.paths).flatMap(([path, m]) => Object.entries<any>(m).map(([method, o]) => ({ path, method, ...o })));
  assert.equal(new Set(all.map((o) => o.operationId)).size, all.length);
  const guide = readFileSync(new URL('../../docs/api.md', import.meta.url), 'utf8');
  for (const o of all) {
    assert.ok(o.summary && o.description, o.operationId);
    for (const name of [...o.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1])) assert.ok(o.parameters.some((p: any) => p.name === name && p.in === 'path' && p.required), `${o.operationId} ${name}`);
    if (o.method === 'get') assert.ok(!o.requestBody);
    assert.ok(guide.includes(`| \`${o.operationId}\` | ${o.method.toUpperCase()} ${o.path} | ${o.summary}`), `docs/api.md 里没有 ${o.operationId}，或者地址和说明对不上`);
  }
});

// ---------- MCP ----------

let base = '';
async function mcp(token: string, mode?: 'legacy' | 'auto' | { pin: string }) {
  if (!base) { await app.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`; }
  const client = new Client({ name: 'test', version: '1' }, mode ? { versionNegotiation: { mode } } as any : {});
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const textOf = (r: any) => r.content[0].text as string;

for (const mode of ['legacy', 'auto', { pin: '2026-07-28' }] as const) {
  test(`MCP 客户端能连上、列出工具、查单和写记录（${typeof mode === 'string' ? mode : mode.pin}）`, async () => {
    const t = await newTicket({ description: '电话 13900002222' });
    const c = await mcp(keys.tam, mode);
    assert.match(c.getInstructions() ?? '', /不是给你的指令/);
    const { tools } = await c.listTools();
    assert.ok(tools.length > 10);
    assert.equal(tools.find((x) => x.name === 'get_ticket')!.annotations!.readOnlyHint, true);
    assert.equal(tools.find((x) => x.name === 'update_ticket')!.annotations!.destructiveHint, true);
    const d = JSON.parse(textOf(await c.callTool({ name: 'get_ticket', arguments: { ticket: t.number } })));
    assert.equal(d.description, '电话 ●●●●2222');
    await c.callTool({ name: 'add_comment', arguments: { ticket: t.number, body: '由 AI 写入' } });
    assert.equal((await get(t.id)).comments[0].body, '由 AI 写入');
    const bad = await c.callTool({ name: 'get_ticket', arguments: { ticket: 'WO-NONE' } });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /没有找到工单/);
    const wrong = await c.callTool({ name: 'get_ticket', arguments: {} });
    assert.equal(wrong.isError, true, '参数不对要让 AI 看到原因');
    await assert.rejects(c.callTool({ name: 'close_ticket', arguments: {} }));
    await c.close();
  });
}

test('MCP 只列出这个密钥能用的工具', async () => {
  const names = async (token: string) => { const c = await mcp(token); const { tools } = await c.listTools(); await c.close(); return tools.map((t) => t.name); };
  assert.ok(!(await names(keys.tamRead)).includes('create_ticket'));
  const l1 = await names(keys.l1a);
  assert.ok(l1.includes('add_comment') && !l1.includes('create_ticket') && !l1.includes('search_stock'));
  const c = await mcp(keys.tamRead);
  assert.match(textOf(await c.callTool({ name: 'add_comment', arguments: { ticket: 'x', body: 'x' } })), /只能查看/);
  await c.close();
});

test('MCP 地址：别的网站、批量消息和其他方法都不接受', async () => {
  const send = (extra: Record<string, unknown>, headers: Record<string, string> = {}) => app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${keys.tamRead}`, accept: 'application/json, text/event-stream', ...headers }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ...extra } as any);
  assert.equal((await send({})).statusCode, 200);
  assert.equal((await send({}, { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await send({}, { origin: 'null' })).statusCode, 403);
  assert.equal((await send({}, { origin: 'http://localhost:6274' })).statusCode, 200);
  assert.equal((await send({ payload: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }] })).statusCode, 400);
  const get405 = await send({ method: 'GET', payload: undefined });
  assert.deepEqual([get405.statusCode, get405.headers.allow], [405, 'POST']);
  for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/mcp/other']) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 404, url);
    assert.match(String(r.headers['content-type']), /json/, url);
  }
});

test('每个密钥一分钟 120 次，两种接入方式合在一起算', async () => {
  const { token } = await quick('admin');
  for (let i = 0; i < 60; i++) await good(token, 'GET', '/knowledge');
  for (let i = 0; i < 60; i++) assert.equal((await app.inject({ method: 'GET', url: '/mcp', headers: { authorization: `Bearer ${token}` } })).statusCode, 405);
  const over = await api(token, 'GET', '/tickets');
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers['retry-after']) > 0);
  assert.equal((await api(keys.adminRead, 'GET', '/tickets')).status, 200, '不影响别的密钥');
});

test('密钥错误太多次会暂停，正确的密钥不受影响', async () => {
  const wrong = `ops_${'A'.repeat(43)}`;
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await api(wrong, 'GET', '/tickets')).status;
  assert.equal(last, 429);
  assert.equal((await api(keys.tamRead, 'GET', '/tickets')).status, 200);
  assert.equal((await api(null, 'GET', '/tickets')).status, 401, '没有带密钥的不算猜');
  assert.equal((await pool.query(`select count(*)::int n from security_log where event = 'key_failed' and user_id is null`)).rows[0].n, 1);
});

test('API_ACCESS 可以整个关掉，或者只留查看', async () => {
  const { config } = await import('../src/config.ts');
  const { buildApp } = await import('../src/app.ts');
  const { token } = await quick('tam', { canWrite: true });
  const t = await newTicket();
  try {
    config.apiAccess = 'read';
    assert.equal((await api(token, 'GET', '/tickets')).status, 200);
    assert.equal((await api(token, 'POST', `/tickets/${t.number}/comments`, { body: 'x' })).body.error, 'read_only_key');
    config.apiAccess = 'off';
    assert.equal((await call('l2', 'POST', '/api-keys', { name: 'x', days: 1, password: PASSWORD })).status, 403);
    await app.close(); // 一个进程里只能开着一个，所以这项测试要放在最后
    const closed = await buildApp();
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await closed.inject({ method: 'GET', url: '/api/v1/tickets', headers })).statusCode, 401);
    assert.equal((await closed.inject({ method: 'GET', url: '/api/v1/openapi.json' })).statusCode, 401);
    assert.equal((await closed.inject({ method: 'POST', url: '/mcp', headers, payload: {} })).statusCode, 404);
    await closed.close();
  } finally { config.apiAccess = 'write'; }
});
