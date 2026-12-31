import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, ids, newTicket, ok, pool, setup, teardown } from './helper.ts';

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
  const t = await newTicket({ title: '不该看到的标题' });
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

test('5000 人在 5 秒内导入', async () => {
  const rows = [HEAD, ...Array.from({ length: 5000 }, (_, i) => ['DC2', `批量人员 ${i}`, '示例公司', `2027-10-${String(1 + (i % 28)).padStart(2, '0')} 09:00`, `2027-10-${String(1 + (i % 28)).padStart(2, '0')} 18:00`, `批次 ${i % 200}`, '', '', '', ''])];
  const t = Date.now();
  const r = await load('commit', rows);
  assert.equal(r.body.people, 5000, JSON.stringify(r.body).slice(0, 300));
  assert.ok(Date.now() - t < 5000, `用了 ${Date.now() - t} 毫秒`);
  assert.equal((await load('commit', rows)).body.unchanged, 5000);
});
