import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { app, call, get, ids, newTicket, ok, pool, setup, teardown, upload } from './helper.ts';

before(setup);
after(teardown);

test('不登录时，除登录和健康检查外的所有接口都返回 401', async () => {
  const { id } = await newTicket();
  const urls = ['/me', '/tickets', `/tickets/${id}`, '/workbench', '/my-visits', '/schedule?date=2026-01-01', '/people', '/reviews', '/daily-report?date=2026-01-01', '/parts', '/stock', '/catalog', '/users', '/holidays', '/notifications', '/events', '/attachments/1'];
  for (const u of urls) assert.equal((await call(null, 'GET', u)).status, 401, u);
  assert.equal((await call(null, 'POST', '/tickets', {})).status, 401);
});

test('一线只能看到派给自己的工单', async () => {
  const mine = await newTicket();
  const other = await newTicket();
  await ok('tam', 'POST', `/tickets/${mine.id}/visits`, { engineerId: ids.l1a });
  const list = await ok('l1a', 'GET', '/tickets');
  assert.deepEqual(list.rows.map((r: any) => r.id), [mine.id]);
  assert.equal((await call('l1a', 'GET', `/tickets/${other.id}`)).status, 404);
  assert.equal((await call('l1a', 'POST', `/tickets/${other.id}/comments`, { body: 'x' })).status, 403);
  const file = (await upload('tam', other.id, 'kind=other')).body.id;
  assert.equal((await call('l1a', 'GET', `/attachments/${file}`)).status, 404);
  assert.equal((await call('tam', 'GET', `/attachments/${file}`)).status, 200);
  assert.deepEqual((await ok('l1a', 'GET', '/catalog')).projects, []);
});

test('角色权限由服务器检查', async () => {
  const { id } = await newTicket({ parts: [{ name: '电源' }] });
  const { id: v } = await ok('tam', 'POST', `/tickets/${id}/visits`, { engineerId: ids.l1a });
  const part = (await get(id)).parts[0].id;
  const denied: [string, string, string, unknown][] = [
    ['keeper', 'POST', `/tickets/${id}/close`, {}],
    ['keeper', 'POST', `/tickets/${id}/cancel`, { reason: 'x' }],
    ['keeper', 'PATCH', `/tickets/${id}`, { version: 1, patch: { description: 'x' } }],
    ['l1a', 'PATCH', `/tickets/${id}/visits/${v}`, { engineerId: null }],
    ['l1a', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived' }],
    ['l1a', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true }],
    ['l2', 'PATCH', `/tickets/${id}`, { version: 99, patch: { slaExempt: true }, reason: 'x' }],
    ['keeper', 'POST', `/tickets/${id}/visits/${v}/arrive`, {}],
    ['tam', 'POST', '/users', {}], ['tam', 'GET', '/users', undefined], ['tam', 'POST', '/projects', {}], ['l1a', 'GET', '/parts', undefined], ['l1a', 'POST', '/tickets', {}],
  ];
  for (const [who, method, url, body] of denied) assert.equal((await call(who, method, url, body)).status, 403, `${who} ${method} ${url}`);
});

test('一线不能审核自己；补登时间必须写原因', async () => {
  await pool.query(`update users set roles = '{l1,l2}' where id = $1`, [ids.l1b]);
  const { id } = await newTicket();
  const { id: v } = await ok('tam', 'POST', `/tickets/${id}/visits`, { engineerId: ids.l1b });
  const past = new Date(Date.now() - 2 * 3600_000).toISOString();
  assert.equal((await call('l1b', 'POST', `/tickets/${id}/visits/${v}/arrive`, { at: past })).status, 400);
  await ok('l1b', 'POST', `/tickets/${id}/visits/${v}/arrive`, { at: past, note: '机房没有信号' });
  await ok('l1b', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: 'x', actionTaken: 'y' });
  assert.equal((await call('l1b', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true, note: 'ok' })).status, 403);
});

test('拒绝脚本链接、伪装文件、多余字段和跨站请求', async () => {
  const base = { projectId: ids.project, siteId: ids.site, description: 'x', reportedAt: new Date().toISOString() };
  assert.equal((await call('tam', 'POST', '/tickets', { ...base, sr: 'S1', sopUrl: 'javascript:alert(1)' })).status, 400);
  assert.equal((await call('tam', 'POST', '/tickets', { ...base, sr: 'S1', status: 'closed' })).status, 400);
  assert.equal((await call('tam', 'POST', '/tickets', { ...base, sr: 'S1' }, { 'x-requested-with': '' })).status, 403);
  const { id } = await newTicket();
  assert.equal((await upload('tam', id, 'kind=other', Buffer.from('<script>alert(1)</script>'), 'a.png')).status, 400);
});

test('登录、限流、改密码后旧登录失效、停用账号', async () => {
  const wrong = await call(null, 'POST', '/login', { username: 'tam', password: 'nope' });
  assert.equal(wrong.status, 401);
  const res = await call(null, 'POST', '/login', { username: 'TAM', password: 'correct-horse-1' });
  assert.equal(res.status, 200);
  assert.match(String(res.headers['set-cookie']), /HttpOnly.*SameSite=Lax/);
  const { id } = await ok('admin', 'POST', '/users', { username: 'new.user', name: '新人', roles: ['l1'], password: 'initial-pass-1' });
  const login = await app.inject({ method: 'POST', url: '/api/login', headers: { 'x-requested-with': 'ops' }, payload: { username: 'new.user', password: 'initial-pass-1' } });
  const cookie = login.cookies[0].value;
  const as = (method: any, url: string, payload?: any) => app.inject({ method, url: `/api${url}`, payload, headers: { 'x-requested-with': 'ops' }, cookies: { ops_session: cookie } });
  assert.equal((await as('GET', '/tickets')).json().error, 'password_change_required');
  assert.equal((await as('POST', '/password', { current: 'initial-pass-1', next: 'short' })).statusCode, 400);
  assert.equal((await as('POST', '/password', { current: 'initial-pass-1', next: 'second-pass-22' })).statusCode, 200);
  assert.equal((await as('GET', '/me')).statusCode, 401, '旧登录失效');
  await ok('admin', 'PATCH', `/users/${id}`, { active: false });
  assert.equal((await call(null, 'POST', '/login', { username: 'new.user', password: 'second-pass-22' })).status, 401);
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await call(null, 'POST', '/login', { username: 'x', password: 'y' })).status;
  assert.equal(last, 429);
  // 一个人被限制时，同一 IP 的其他人仍能登录
  assert.equal((await call(null, 'POST', '/login', { username: 'keeper', password: 'correct-horse-1' })).status, 200);
});

test('一台设备改了密码，或者账号停用，别的设备上开着的页面马上断开推送', async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api`;
  const headers = { 'x-requested-with': 'ops', 'content-type': 'application/json' };
  const login = async (username: string, password: string) => {
    const r = await fetch(`${base}/login`, { method: 'POST', headers, body: JSON.stringify({ username, password }) });
    assert.equal(r.status, 200); return r.headers.getSetCookie()[0]!.split(';')[0]!;
  };
  /** 打开推送，记下收到的内容和有没有断开 */
  const open = async (cookie: string) => {
    const r = await fetch(`${base}/events`, { headers: { cookie } }); assert.equal(r.status, 200);
    const p = { got: '', closed: false };
    void (async () => { for await (const chunk of r.body!) p.got += Buffer.from(chunk).toString(); p.closed = true; })().catch(() => { p.closed = true; });
    return p;
  };
  const until = async (ok: () => boolean, what: string) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 30)); assert.ok(ok(), what); };
  const make = async (username: string) => { const { id } = await ok('admin', 'POST', '/users', { username, name: username, roles: ['l1'], password: 'initial-pass-1' }); await pool.query('update users set must_change_password = false where id = $1', [id]); return id as number; };
  const [a, b] = [await make('two.a'), await make('two.b')];
  const pc = await login('two.a', 'initial-pass-1'); const phone = await login('two.a', 'initial-pass-1'); const other = await login('two.b', 'initial-pass-1');
  const [onPhone, onOther] = [await open(phone), await open(other)];
  const res = await fetch(`${base}/password`, { method: 'POST', headers: { ...headers, cookie: pc }, body: JSON.stringify({ current: 'initial-pass-1', next: 'second-pass-22' }) });
  assert.equal(res.status, 200);
  await until(() => onPhone.closed, '手机上的推送应该断开'); assert.equal(onOther.closed, false);
  assert.equal((await fetch(`${base}/events`, { headers: { cookie: phone } })).status, 401);
  // 改角色不用重新登录，页面收到通知后重新读取权限
  await ok('admin', 'PATCH', `/users/${b}`, { roles: ['l2'] });
  await until(() => onOther.got.includes('event: session'), '改角色要通知页面'); assert.equal(onOther.closed, false);
  await ok('admin', 'PATCH', `/users/${b}`, { active: false }); await until(() => onOther.closed, '停用后要断开');
  // 同一个浏览器退出，只断开这一个登录
  const [x, y] = [await login('two.a', 'second-pass-22'), await login('two.a', 'second-pass-22')]; const [px, py] = [await open(x), await open(y)];
  await fetch(`${base}/logout`, { method: 'POST', headers: { 'x-requested-with': 'ops', cookie: x } });
  await until(() => px.closed, '退出后要断开'); assert.equal(py.closed, false); assert.ok(a);
});
