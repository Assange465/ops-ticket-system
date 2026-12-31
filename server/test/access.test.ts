import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { app, call, ids, newTicket, ok, pool, setup, teardown } from './helper.ts';
import { clearPersonal } from '../src/access/personal.ts';
import { COOKIE, createSession } from '../src/auth.ts';
import { readTableBuffer } from '../src/exchange/csv.ts';

before(setup); after(teardown);

const day = (n: number, h = 2) => new Date(Date.UTC(2027, 5, n, h)).toISOString(); // 新加坡时间上午 10 点
const body = (x: object = {}) => ({ siteId: ids.site, reason: '设备维修', plannedIn: day(1), plannedOut: day(1, 8), people: [{ name: 'John Smith', company: '示例公司' }], ...x });
const create = (x: object = {}) => ok('tam', 'POST', '/access', body(x)).then((r) => r.id as number);
const one = (id: number, as = 'tam') => ok(as, 'GET', `/access/${id}`);
const set = (as: string, people: any[], status: string, x: object = {}) => call(as, 'POST', '/access/status', { people: people.map((p) => ({ id: p.id, from: p.status })), status, ...x });
const load = (mode: string, rows: string[][], extra = '', as = 'tam') => {
  const b = 'xxBOUNDARYxx';
  const text = '\ufeff' + rows.map((r) => r.map((c) => `"${c.replaceAll('"', '""')}"`).join(',')).join('\n');
  return call(as, 'POST', `/access/import?mode=${mode}${extra}`, Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${text}\r\n--${b}--\r\n`), { 'content-type': `multipart/form-data; boundary=${b}` });
};
const HEAD = ['机房', '姓名', '公司', '计划入室', '计划离开', '事由', '状态', '原因', '实际入室', '实际离开'];

test('一次登记 5 个人，John Smith 是一个人，同一张里不能重复', async () => {
  const people = [{ userId: ids.l1a, name: '随便写' }, { name: 'John Smith' }, { name: '李 雷' }, { name: '韩梅梅', company: '甲' }, { name: '韩梅梅', company: '乙' }];
  const r = await one(await create({ people }));
  assert.deepEqual(r.people.map((p: any) => p.name), ['测试l1a', 'John Smith', '李 雷', '韩梅梅', '韩梅梅']);
  assert.ok(r.people.every((p: any) => p.status === 'todo'));
  assert.equal((await call('tam', 'POST', '/access', body({ people: [{ name: 'A' }, { name: 'a' }] }))).status, 400);
  assert.equal((await call('tam', 'POST', '/access', body({ people: [] }))).status, 400);
  assert.equal((await call('tam', 'POST', '/access', body({ plannedOut: day(0) }))).status, 400);
});

test('时间重叠时提醒，确认后可以保存', async () => {
  await create({ plannedIn: day(3), plannedOut: day(3, 8), people: [{ name: '重叠的人' }] });
  const x = { plannedIn: day(3, 5), plannedOut: day(3, 9), people: [{ name: '重叠的人', company: '别的写法' }] };
  const r = await call('tam', 'POST', '/access', body(x));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'overlap');
  await ok('tam', 'POST', '/access', body({ ...x, confirmed: true }));
  await create({ ...x, siteId: ids.freeSite });
});

test('批量改状态：每个人单独判断，没批准就入室要写原因', async () => {
  const id = await create({ plannedIn: day(5), plannedOut: day(5, 8), people: [{ name: '甲' }, { name: '乙' }, { name: '丙' }] });
  let p = (await one(id)).people;
  assert.equal((await set('tam', [p[0]], 'approved')).body.done, 1);
  p = (await one(id)).people;
  const r = (await set('l2', p, 'entered')).body;
  assert.equal(r.done, 1); assert.deepEqual(r.failed.map((f: any) => f.name), ['乙', '丙']); assert.match(r.failed[0].message, /原因/);
  p = (await one(id)).people;
  assert.equal((await set('l2', [p[1]], 'entered', { reason: '紧急，机房口头同意' })).body.done, 1);
  assert.match((await set('l2', [p[2]], 'rejected')).body.failed[0].message, /原因/);
  p = (await one(id)).people;
  assert.match((await set('l2', [p[0]], 'left', { at: new Date(Date.now() - 3600_000).toISOString() })).body.failed[0].message, /不能早于/);
  assert.match((await set('l2', [p[0]], 'left', { at: new Date(Date.now() + 3600_000).toISOString() })).body.failed[0].message, /不能晚于现在/);
  // 登记离开、再改回已入室：入室时间不变
  const entered = p[0].actualIn;
  assert.equal((await set('l2', [p[0]], 'left')).body.done, 1);
  p = (await one(id)).people;
  assert.equal(p[0].status, 'left'); assert.equal(p[0].actualIn, entered); assert.ok(p[0].actualOut);
  assert.match((await set('l2', [p[0]], 'entered')).body.failed[0].message, /原因/);
  assert.equal((await set('l2', [p[0]], 'entered', { reason: '还没走' })).body.done, 1);
  p = (await one(id)).people;
  assert.equal(p[0].status, 'entered'); assert.equal(p[0].actualIn, entered); assert.equal(p[0].actualOut, null);
  // 页面上看到的状态已经过时，不覆盖
  assert.match((await call('tam', 'POST', '/access/status', { people: [{ id: p[0].id, from: 'approved' }], status: 'cancelled', reason: 'x' })).body.failed[0].message, /刚刚有人/);
  assert.equal((await set('l2', [p[0]], 'approved', { reason: '登记错人' })).body.done, 1);
  const now = await one(id);
  assert.equal(now.people[0].actualIn, null);
  assert.ok(now.log.some((l: any) => l.changes.some((c: any) => c.field === '甲' && c.from === '已入室' && c.to === '已批准')));
});

test('修改：核对版本，改了时间要重新申请，已入室的不能去掉', async () => {
  const id = await create({ plannedIn: day(7), plannedOut: day(7, 8), people: [{ name: '丁' }, { name: '戊' }] });
  let r = await one(id);
  await set('tam', r.people, 'approved');
  assert.equal((await call('tam', 'PUT', `/access/${id}`, { ...body(), version: r.version })).status, 409);
  r = await one(id);
  const keep = r.people.map(({ id, userId, name, company }: any) => ({ id, userId, name, company }));
  const same = { siteId: ids.site, reason: '换事由', plannedIn: r.plannedIn, plannedOut: r.plannedOut };
  const both = await Promise.all(['tam', 'l2'].map((u) => call(u, 'PUT', `/access/${id}`, { ...same, people: keep, version: r.version })));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  r = await one(id);
  assert.ok(r.people.every((p: any) => p.status === 'approved'), '只改事由不影响批准');
  await set('tam', [r.people[0]], 'entered');
  r = await one(id);
  assert.equal((await call('tam', 'PUT', `/access/${id}`, { ...same, people: [keep[1]], version: r.version })).status, 400);
  await ok('tam', 'PUT', `/access/${id}`, { ...same, plannedOut: day(7, 9), people: keep, version: r.version });
  assert.deepEqual((await one(id)).people.map((p: any) => p.status), ['entered', 'todo']);
});

test('修改时两个人互换姓名也能保存', async () => {
  const id = await create({ plannedIn: day(8), plannedOut: day(8, 8), people: [{ name: '己' }, { name: '庚' }] });
  const r = await one(id);
  await ok('tam', 'PUT', `/access/${id}`, { ...body({ plannedIn: r.plannedIn, plannedOut: r.plannedOut }), version: r.version, people: [{ id: r.people[0].id, name: '庚' }, { id: r.people[1].id, name: '己' }] });
  assert.deepEqual((await one(id)).people.map((p: any) => p.name), ['庚', '己']);
});

test('从工单预填：外部人员按逗号和换行分，不按空格', async () => {
  const t = await newTicket({ siteId: ids.site });
  await ok('tam', 'POST', `/tickets/${t.id}/visits`, { scheduledAt: day(9), engineerId: ids.l1a, supportId: ids.l2, externalPeople: 'Mary Ann Lee，王 五、赵六' });
  const d = await ok('l1a', 'GET', `/tickets/${t.id}/access`);
  assert.deepEqual(d.prefill.people.map((p: any) => p.name), ['测试l1a', '测试l2', 'Mary Ann Lee', '王 五', '赵六']);
  assert.deepEqual([d.prefill.siteId, d.prefill.plannedIn, d.canEdit], [ids.site, day(9), false]);
  const { ticketNumber, ...prefill } = d.prefill;
  assert.equal(ticketNumber, t.number);
  const id = await ok('tam', 'POST', '/access', prefill).then((r) => r.id);
  assert.equal((await ok('tam', 'GET', `/tickets/${t.id}/access`)).rows[0].id, id);
  assert.equal((await call('l1b', 'GET', `/tickets/${t.id}/access`)).status, 404);
});

test('一线只能看到有自己的申请，看不到别人工单的单号，只能登记自己', async () => {
  const t = await newTicket({ description: '不该看到的标题' });
  const id = await create({ ticketId: t.id, plannedIn: day(11), plannedOut: day(11, 8), people: [{ userId: ids.l1b, name: 'x' }, { name: '同行的人' }] });
  const other = await create({ plannedIn: day(11), plannedOut: day(11, 8), people: [{ name: '别人' }] });
  const r = await one(id, 'l1b');
  assert.deepEqual([r.ticketId, r.ticketNumber, r.canEdit], [null, null, false]);
  assert.doesNotMatch(JSON.stringify(r), new RegExp(`${t.number}|不该看到`));
  assert.equal((await one(id)).ticketNumber, t.number);
  assert.equal((await call('l1b', 'GET', `/access/${other}`)).status, 404);
  const list = await ok('l1b', 'GET', '/access');
  assert.deepEqual(list.rows.map((x: any) => x.id), [id]);
  assert.equal((await ok('l1b', 'GET', `/access?q=${t.number}`)).total, 0, '不能靠搜索猜出单号');
  assert.equal((await ok('tam', 'GET', `/access?q=${t.number}`)).total, 1);
  const s = await set('l1b', r.people, 'entered', { reason: '驻场同意' });
  assert.equal(s.body.done, 1); assert.match(s.body.failed[0].message, /自己/);
  assert.equal((await set('l1b', r.people, 'approved')).status, 403);
  assert.equal((await call('l1b', 'POST', '/access', body())).status, 403);
  assert.equal((await call('keeper', 'POST', '/access', body())).status, 403);
  assert.equal((await call('keeper', 'GET', `/access/${id}`)).status, 200);
});

test('列表默认从今天开始，按状态筛选时只列出符合的人', async () => {
  const old = await ok('tam', 'POST', '/access', body({ plannedIn: '2026-01-01T02:00:00Z', plannedOut: '2026-01-01T08:00:00Z', people: [{ name: '过去的人' }] })).then((r) => r.id);
  assert.equal((await ok('tam', 'GET', `/access?q=${encodeURIComponent('过去的人')}`)).total, 0);
  assert.equal((await ok('tam', 'GET', `/access?from=all&q=${encodeURIComponent('过去的人')}`)).rows[0].id, old);
  // 新加坡 2027-07-01 凌晨 1 点，按 UTC 还是 6 月 30 日
  const id = await create({ plannedIn: '2027-06-30T17:00:00Z', plannedOut: '2027-06-30T18:00:00Z', people: [{ name: '凌晨一' }, { name: '凌晨二' }] });
  assert.equal((await ok('tam', 'GET', '/access?from=2027-07-01&to=2027-07-01')).rows[0].id, id);
  assert.equal((await ok('tam', 'GET', '/access?from=2027-06-30&to=2027-06-30')).total, 0);
  await set('tam', [(await one(id)).people[1]], 'approved');
  const r = (await ok('tam', 'GET', '/access?from=2027-07-01&status=approved')).rows[0];
  assert.deepEqual([r.people.map((p: any) => p.name), r.peopleTotal], [['凌晨二'], 2]);
});

test('导入：机房要准确对上，错误逐行列出，导两次不会多', async () => {
  const good = [HEAD, ['DC1', 'John Paul Jones', '甲公司', '2027-08-01 09:00', '2027-08-01 18:00', '巡检', '已批准', '', '', ''], ['示例机房一', '测试l1a', '', '2027-08-01 09:00', '2027-08-01 18:00', '巡检', '', '', '', '']];
  const bad = [...good,
    ['示例机房', '坏一', '', '2027-08-01 09:00', '2027-08-01 18:00', '', '', '', '', ''], ['', '坏二', '', '2027-08-01 09:00', '2027-08-01 18:00', '', '', '', '', ''],
    ['DC1', '坏三', '', '2027-02-30 09:00', '2027-08-01 18:00', '', '', '', '', ''], ['DC1', '坏四', '', '2027-08-02 09:00', '2027-08-01 18:00', '', '', '', '', ''],
    ['DC1', '坏五', '', '2027-08-01 09:00', '2027-08-01 18:00', '', '批了', '', '', ''], ['DC1', '坏六', '', '2027-08-01 09:00', '2027-08-01 18:00', '', '已取消', '', '', ''],
    ['DC1', '坏七', '', '2026-08-01 09:00', '2026-08-01 18:00', '', '已离开', '', '2026-08-01 10:00', '2026-08-01 09:00'], ['DC1', '', '', '2027-08-01 09:00', '2027-08-01 18:00', '', '', '', '', '']];
  const p = (await load('preview', bad)).body;
  assert.deepEqual(p.errors.map((e: any) => [e.row, e.column]), [[4, '机房'], [5, '机房'], [6, '计划入室'], [7, '计划离开'], [8, '状态'], [9, '原因'], [10, '实际离开'], [11, '姓名']]);
  assert.deepEqual([p.requests, p.people, p.outside], [1, 2, 1]);
  assert.equal((await load('commit', bad)).status, 400);
  assert.equal((await ok('tam', 'GET', '/access?from=2027-08-01')).total, 0, '有错误时一条都不写');
  assert.equal((await load('commit', bad, '&skipErrors=1')).body.people, 2);
  assert.deepEqual([(await load('commit', good)).body].map((x: any) => [x.requests, x.people, x.unchanged]), [[0, 0, 2]]);
  const r = (await ok('l1a', 'GET', '/access?from=2027-08-01')).rows[0];
  assert.equal(r.plannedIn, '2027-08-01T01:00:00+00:00'.replace('+00:00', '.000Z'), '按机房时区读');
  assert.deepEqual(r.people.map((x: any) => [x.name, x.userId, x.status]), [['John Paul Jones', null, 'approved'], ['测试l1a', ids.l1a, 'todo']]);
  // 名单里多了一个人，加到原来的申请里
  await load('commit', [...good, ['DC1', '后来的人', '', '2027-08-01 09:00', '2027-08-01 18:00', '巡检', '', '', '', '']]);
  assert.equal((await one(r.id)).people.length, 3);
  assert.equal((await load('preview', good, '', 'keeper')).status, 403);
});

test('中途出错时整批都不写入', async () => {
  await pool.query(`create function boom() returns trigger language plpgsql as $$ begin if new.name = '触发错误' then raise exception '测试'; end if; return new; end $$; create trigger boom before insert on access_people for each row execute function boom()`);
  const row = (n: string) => ['DC1', n, '', '2027-09-01 09:00', '2027-09-01 18:00', n, '', '', '', ''];
  const log = console.error; console.error = () => {};
  try { assert.equal((await load('commit', [HEAD, row('先写的'), row('触发错误')])).status, 500); } finally { console.error = log; }
  await pool.query('drop trigger boom on access_people');
  assert.equal((await ok('tam', 'GET', '/access?from=2027-09-01')).total, 0);
});

test('导出的内容不会变成公式，再导入没有变化', async () => {
  await create({ siteId: ids.freeSite, plannedIn: day(20), plannedOut: day(20, 8), people: [{ name: '=1+1', company: '@公司' }] });
  const csv = (await call('tam', 'GET', `/access/export?siteId=${ids.freeSite}&from=2027-06-20&to=2027-06-20`)).body as string;
  assert.match(csv, /'=1\+1,'@公司,2027-06-20 10:00/);
  const rows = csv.replace('\ufeff', '').trim().split('\r\n').map((l) => l.split(','));
  assert.deepEqual([(await load('preview', rows)).body].map((x: any) => [x.people, x.unchanged, x.unknownColumns]), [[0, 1, []]]);
});

// ---------- 证件号码、签证和电话 ----------

const SECRET = { idNo: 'E12345678', visa: '工作签证 S9900，2028-01 到期', phone: '+65 8000 1234' };
const personal = (id: number, as = 'tam') => call(as, 'GET', `/access/${id}/personal`);
const dump = async () => JSON.stringify((await pool.query('select * from access_people')).rows)
  + JSON.stringify((await pool.query('select * from access_log')).rows) + JSON.stringify((await pool.query('select * from request_keys')).rows);

test('证件、签证和电话：数据库里没有明文，列表只给末四位，查看要留记录', async () => {
  const id = await create({ plannedIn: day(22), plannedOut: day(22, 8), people: [{ name: '持证人', ...SECRET }, { userId: ids.l1a, name: 'x', idNo: 'L1A-00009999' }, { name: '没填的人' }] });
  assert.doesNotMatch(await dump(), /E12345678|S9900|8000 1234|00009999/);
  const r = await one(id);
  assert.deepEqual(r.people.map((p: any) => p.personal), [{ idNo: '••••5678', visa: '已填', phone: '••••1234' }, { idNo: '••••9999', visa: null, phone: null }, null]);
  const everything = JSON.stringify([r, await ok('tam', 'GET', '/access?from=2027-06-22&to=2027-06-22')]);
  assert.doesNotMatch(everything, /E12345678|S9900|Sealed/);
  assert.deepEqual((await personal(id)).body.rows.map(({ id: _, company: _c, ...p }: any) => p), [{ name: '持证人', ...SECRET }, { name: '测试l1a', idNo: 'L1A-00009999', visa: null, phone: null }]);
  const seen = (await one(id)).log.find((l: any) => l.action === '查看证件和电话');
  assert.deepEqual([seen.userName, seen.changes[0].to], ['测试tam', '持证人、测试l1a']);
});

test('库管看不到，一线只看到自己的，也不知道别人填没填', async () => {
  const id = await create({ plannedIn: day(23), plannedOut: day(23, 8), people: [{ name: '别人', ...SECRET }, { userId: ids.l1a, name: 'x', phone: '80005555' }] });
  assert.ok((await one(id, 'keeper')).people.every((p: any) => p.personal === null));
  assert.deepEqual((await personal(id, 'keeper')).body.rows, []);
  assert.deepEqual((await one(id, 'l1a')).people.map((p: any) => p.personal?.phone ?? null), [null, '••••5555']);
  assert.deepEqual((await personal(id, 'l1a')).body.rows.map((p: any) => [p.name, p.phone]), [['测试l1a', '80005555']]);
  assert.equal((await personal(id, 'l1b')).status, 404);
  for (const who of ['keeper', 'l1a']) assert.equal((await call(who, 'GET', '/access/export?personal=1')).status, 403);
  assert.equal((await personal(id, 'l2')).body.rows.length, 2);
});

test('修改：不填保持原样，可以改和清除，记录里没有内容；换成别的账号不留前一个人的', async () => {
  const id = await create({ plannedIn: day(24), plannedOut: day(24, 8), people: [{ name: '改证件的人', ...SECRET }, { userId: ids.l1a, name: 'x', idNo: 'OLD-PERSON-1' }] });
  let r = await one(id);
  const put = async (people: object[]) => { await ok('tam', 'PUT', `/access/${id}`, { ...body({ plannedIn: r.plannedIn, plannedOut: r.plannedOut }), version: r.version, people }); r = await one(id); };
  const [a, b] = r.people;
  await put([{ id: a.id, name: a.name }, { id: b.id, userId: b.userId, name: b.name }]);
  assert.equal((await personal(id)).body.rows[0].idNo, SECRET.idNo);
  await put([{ id: a.id, name: '改证件的人', idNo: 'N87654321', phone: null }, { id: b.id, userId: ids.l1b, name: 'x' }]);
  assert.deepEqual((await personal(id)).body.rows.map(({ id: _, company: _c, ...p }: any) => p), [{ name: '改证件的人', idNo: 'N87654321', visa: SECRET.visa, phone: null }]);
  const log = JSON.stringify(r.log);
  const said = new Map(r.log.flatMap((l: any) => l.changes).map((c: any) => [c.field, c.to]));
  assert.deepEqual([said.get('改证件的人的证件号码'), said.get('改证件的人的电话'), said.has('改证件的人的签证')], ['已修改', '已清除', false]);
  assert.doesNotMatch(log, /N87654321|E12345678/);
});

test('复制以前的登记带上原来的证件，人对不上时不带', async () => {
  const id = await create({ plannedIn: day(25), plannedOut: day(25, 8), people: [{ name: '常来的人', ...SECRET }, { name: '另一个人', ...SECRET }] });
  const [a, b] = (await one(id)).people;
  const next = await create({ plannedIn: day(26), plannedOut: day(26, 8), people: [{ name: '常来的人', copyFrom: a.id, phone: '80001111' }, { name: '改了名的人', copyFrom: b.id }] });
  assert.deepEqual((await personal(next)).body.rows.map(({ id: _, company: _c, ...p }: any) => p), [{ name: '常来的人', ...SECRET, phone: '80001111' }]);
});

test('导入和导出：长号码不会被当成数字，出错时不回显内容，含证件的导出留记录', async () => {
  const head = ['机房', '姓名', '计划入室', '计划离开', '证件号码', '签证', '电话'];
  const row = (n: string, no: string) => ['DC1', n, '2027-11-01 09:00', '2027-11-01 18:00', no, 'S1', '80002222'];
  const p = (await load('preview', [head, row('好的', '990000202701010018'), row('坏的', '9.9E+17'), row('太长', 'X'.repeat(51))])).body;
  assert.deepEqual(p.errors.map((e: any) => [e.row, e.column, e.value]), [[3, '证件号码', ''], [4, '证件号码', '']]);
  assert.equal((await load('commit', [head, row('好的', '990000202701010018')])).body.people, 1);
  const again = (await load('preview', [head, row('好的', '990000202701010019')])).body;
  assert.deepEqual([again.unchanged, again.warnings.length], [1, 1]);
  const plain = (await call('tam', 'GET', '/access/export?from=2027-11-01')).body as string;
  assert.doesNotMatch(plain, /9900002027|证件/);
  const res = await app.inject({ method: 'GET', url: '/api/access/export?from=2027-11-01&personal=1', cookies: { [COOKIE]: await createSession(pool, ids.tam!) } });
  const { rows } = await readTableBuffer(res.rawPayload);
  assert.deepEqual(rows[1]!.cells.slice(-3), ['990000202701010018', 'S1', '80002222']);
  const id = (await ok('tam', 'GET', '/access?from=2027-11-01')).rows[0].id;
  assert.ok((await one(id)).log.some((l: any) => l.action === '导出证件和电话' && l.changes[0].to === '好的'));
});

test('计划离开满期限后自动清除，还在里面的不清，姓名和时间留着', async () => {
  const past = { plannedIn: '2026-01-05T02:00:00Z', plannedOut: '2026-01-05T08:00:00Z' };
  const id = await create({ ...past, people: [{ name: '该清的人', ...SECRET }, { name: '没离开的人', ...SECRET }] });
  const [, b] = (await one(id)).people;
  await set('tam', [b], 'entered', { reason: '补登', at: '2026-01-05T03:00:00Z' });
  const later = await create({ plannedIn: day(28), plannedOut: day(28, 8), people: [{ name: '以后的人', ...SECRET }] });
  assert.equal(await clearPersonal(0), 0);
  assert.equal(await clearPersonal(90), 1);
  assert.equal(await clearPersonal(90), 0);
  const r = await one(id);
  assert.deepEqual(r.people.map((p: any) => [p.name, !!p.personal]), [['该清的人', false], ['没离开的人', true]]);
  assert.ok(r.log.some((l: any) => l.action === '到期清除证件和电话' && l.changes[0].to === '该清的人'));
  assert.equal((await personal(later)).body.rows.length, 1);
});

test('5000 人在 5 秒内导入', async () => {
  const rows = [HEAD, ...Array.from({ length: 5000 }, (_, i) => ['DC2', `批量人员 ${i}`, '示例公司', `2027-10-${String(1 + (i % 28)).padStart(2, '0')} 09:00`, `2027-10-${String(1 + (i % 28)).padStart(2, '0')} 18:00`, `批次 ${i % 200}`, '', '', '', ''])];
  const t = Date.now();
  const r = await load('commit', rows);
  assert.equal(r.body.people, 5000, JSON.stringify(r.body).slice(0, 300));
  assert.ok(Date.now() - t < 5000, `用了 ${Date.now() - t} 毫秒`);
  assert.equal((await load('commit', rows)).body.unchanged, 5000);
});
