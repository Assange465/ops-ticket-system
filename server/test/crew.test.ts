// 模块 K：一次上门派多个人、工时、跨天
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { app, call, get, ids, newTicket, ok, pool, setup, teardown } from './helper.ts';
import { config } from '../src/config.ts';

const tz = config.timezone;
before(async () => {
  config.timezone = 'Asia/Shanghai';
  await setup();
  ids.l1c = (await pool.query(`insert into users (username, name, roles, password_hash) values ('l1c', '测试l1c', '{l1}', 'x') returning id`)).rows[0].id;
});
after(async () => { config.timezone = tz; await teardown(); });

const HOUR = 3600_000;
/** 上海时间的某天某时 */
const at = (day: string, hour: string) => new Date(`${day}T${hour}:00+08:00`).toISOString();
const lead = (id: number) => ({ userId: id, role: 'lead' });
const eng = (id: number) => ({ userId: id, role: 'engineer' });
const sup = (id: number) => ({ userId: id, role: 'support' });
const plan = async (body: Record<string, unknown>, extra = {}) => {
  const t = await newTicket(extra);
  const v = await ok('tam', 'POST', `/tickets/${t.id}/visits`, body);
  return { t: t.id as number, v: v.id as number, url: `/tickets/${t.id}/visits/${v.id}` };
};
const crewOf = async (t: number) => (await get(t)).visits.at(-1).crew.map((c: any) => [c.userId, c.role, c.minutes]);
const notices = async (user: number, t: number) => (await pool.query('select body as text from notifications where user_id = $1 and ticket_id = $2 order by id', [user, t])).rows.map((r) => r.text as string);
const soon = () => new Date(Date.now() + HOUR).toISOString();

test('只派一个人：和以前一样填，名单由数据库同步，流程走得完', async () => {
  const x = await plan({ scheduledAt: soon(), engineerId: ids.l1a, supportId: ids.l2 });
  assert.deepEqual(await crewOf(x.t), [[ids.l1a, 'lead', null], [ids.l2, 'support', null]]);
  assert.deepEqual((({ engineerId, engineerName, supportName }) => [engineerId, engineerName, supportName])((await get(x.t)).visits[0]), [ids.l1a, '测试l1a', '测试l2']);
  await ok('tam', 'PATCH', x.url, { engineerId: ids.l1b });
  assert.deepEqual(await crewOf(x.t), [[ids.l1b, 'lead', null], [ids.l2, 'support', null]]);
  assert.equal((await call('l1a', 'GET', `/tickets/${x.t}`)).status, 404);
  await ok('tam', 'PATCH', x.url, { supportId: null });
  assert.deepEqual(await crewOf(x.t), [[ids.l1b, 'lead', null]]);
  await ok('l1b', 'POST', `${x.url}/arrive`, {});
  await ok('l1b', 'POST', `${x.url}/finish`, { result: 'fixed', findings: '看过', actionTaken: '重插' });
  assert.deepEqual(await crewOf(x.t), [[ids.l1b, 'lead', 0]]);
  await ok('l2', 'POST', `${x.url}/review`, { approve: true, note: '没有照片' });
  assert.equal((await get(x.t)).status, 'waiting_customer');
});

test('三个人都能看到工单和登记，移除的人看不到；改派只通知有变化的人', async () => {
  const x = await plan({ scheduledAt: soon(), crew: [eng(ids.l1b!), lead(ids.l1a!), eng(ids.l1c!)] });
  assert.deepEqual(await crewOf(x.t), [[ids.l1a, 'lead', null], [ids.l1b, 'engineer', null], [ids.l1c, 'engineer', null]]);
  for (const who of ['l1a', 'l1b']) {
    await ok(who, 'GET', `/tickets/${x.t}`);
    const mine = (await ok(who, 'GET', '/my-visits')).rows.find((r: any) => r.ticketId === x.t);
    assert.equal(mine.engineerName, '测试l1a、测试l1b、测试l1c');
    assert.equal((await ok(who, 'GET', '/tickets?mine=1')).rows.some((r: any) => r.id === x.t), true);
  }
  assert.equal((await ok('tam', 'GET', `/tickets?engineer=${ids.l1b}`)).rows.some((r: any) => r.id === x.t), true);
  assert.equal((await notices(ids.l1c!, x.t)).length, 1);

  await ok('tam', 'PATCH', x.url, { crew: [lead(ids.l1b!), eng(ids.l1c!)] });
  assert.equal((await call('l1a', 'GET', `/tickets/${x.t}`)).status, 404);
  assert.equal((await call('l1a', 'POST', `${x.url}/arrive`, {})).status, 404);
  assert.match((await notices(ids.l1a!, x.t)).at(-1)!, /已改派给别人/);
  assert.equal((await notices(ids.l1c!, x.t)).length, 1, '没有变化的人不通知');
  const log = (await get(x.t)).history.flatMap((h: any) => h.changes ?? []).filter((c: any) => c.field === '第 1 次上门.同行工程师');
  assert.deepEqual(log.map((c: any) => [c.from, c.to]).sort(), [[null, '测试l1b、测试l1c'], ['测试l1b、测试l1c', '测试l1c']].sort());

  // 主负责人以外的人登记到场和离场
  await ok('tam', 'PATCH', x.url, { crew: [lead(ids.l1b!), eng(ids.l1a!)] });
  await ok('l1a', 'POST', `${x.url}/arrive`, {});
  await ok('l1a', 'POST', `${x.url}/finish`, { result: 'fixed', findings: '看过', actionTaken: '重插' });
  assert.equal((await get(x.t)).status, 'pending_review');
});

test('名单不合理时拒绝，没有权限的角色返回 403', async () => {
  const t = (await newTicket()).id;
  const add = (body: object, as = 'tam') => call(as, 'POST', `/tickets/${t}/visits`, { scheduledAt: soon(), ...body });
  assert.equal((await add({ crew: [eng(ids.l1a!)] })).status, 400);
  assert.equal((await add({ crew: [lead(ids.l1a!), lead(ids.l1b!)] })).status, 400);
  assert.equal((await add({ crew: [lead(ids.l1a!), eng(ids.l1a!)] })).status, 400);
  assert.equal((await add({ crew: [lead(999999)] })).status, 400);
  assert.equal((await add({ crew: [lead(ids.l1a!)], engineerId: ids.l1b })).status, 400);
  assert.equal((await add({ plannedMinutes: 0 })).status, 400);
  assert.equal((await add({ plannedMinutes: 43201 })).status, 400);
  assert.equal((await pool.query('select 1 from visits where ticket_id = $1', [t])).rowCount, 0);
  assert.equal((await add({ crew: [lead(ids.l1a!)] }, 'keeper')).status, 403);
  assert.equal((await call('l1a', 'POST', '/visits/clashes', { userIds: [ids.l1a], at: soon() })).status, 403);
  // 还有同行的人时，不能只去掉主负责人
  const x = await plan({ scheduledAt: soon(), crew: [lead(ids.l1a!), eng(ids.l1b!)] });
  assert.equal((await call('tam', 'PATCH', x.url, { engineerId: null })).status, 400);
  assert.equal((await crewOf(x.t)).length, 2);
  assert.equal((await call('l1a', 'POST', `${x.url}/hours`, { crew: [{ userId: ids.l1a, minutes: 5 }], reason: 'x' })).status, 403);
});

test('22:00 开始 8 小时，第二天的日程、派人和排班都算；24:00 结束的不算', async () => {
  const x = await plan({ scheduledAt: at('2031-03-04', '22:00'), plannedMinutes: 480, crew: [lead(ids.l1a!), eng(ids.l1b!)] });
  const y = await plan({ scheduledAt: at('2031-03-04', '22:00'), plannedMinutes: 120, engineerId: ids.l1c });
  const day = async (d: string) => (await ok('tam', 'GET', `/schedule?date=${d}`)).rows;
  const [first, second] = [await day('2031-03-04'), await day('2031-03-05')];
  assert.deepEqual(first.map((r: any) => [r.ticketId, r.carried]).sort(), [[x.t, false], [y.t, false]].sort());
  assert.deepEqual(second.map((r: any) => [r.ticketId, r.carried, r.endsAt, r.crew.length]), [[x.t, true, at('2031-03-05', '06:00'), 2]]);
  assert.equal((await day('2031-03-06')).length, 0);
  const people = async (url: string) => Object.fromEntries((await ok('tam', 'GET', url)).rows.map((p: any) => [p.id, p.dayVisits]));
  const p = await people('/people?date=2031-03-05');
  assert.deepEqual([p[ids.l1a!], p[ids.l1b!], p[ids.l1c!]], [1, 1, 0]);
  const r = await people(`/roster/people?at=${encodeURIComponent(at('2031-03-05', '10:00'))}`);
  assert.deepEqual([r[ids.l1a!], r[ids.l1b!], r[ids.l1c!]], [1, 1, 0]);

  // 按天填：2 天就是 16 小时
  await ok('tam', 'PATCH', y.url, { plannedMinutes: 2 * 480 });
  assert.equal((await day('2031-03-05')).length, 2);
  // 到场以后按实际时间，不再按预计
  await pool.query(`update visits set status = 'finished', arrived_at = $2, left_at = $3 where id = $1`, [x.v, at('2031-03-04', '22:10'), at('2031-03-04', '23:30')]);
  assert.deepEqual((await day('2031-03-05')).map((q: any) => q.ticketId), [y.t]);
});

test('同一个人时间重叠时提醒，仍然可以保存', async () => {
  const x = await plan({ scheduledAt: at('2031-05-01', '09:00'), plannedMinutes: 180, crew: [lead(ids.l1a!), eng(ids.l1b!)] });
  const ask = async (hour: string, minutes: number | null, extra = {}) =>
    (await ok('tam', 'POST', '/visits/clashes', { userIds: [ids.l1b, ids.l1c], at: at('2031-05-01', hour), minutes, ...extra })).rows.map((r: any) => [r.userId, r.ticketId]);
  assert.deepEqual(await ask('11:00', 60), [[ids.l1b, x.t]]);
  assert.deepEqual(await ask('08:00', null), [], '没填预计工时按 1 小时算');
  assert.deepEqual(await ask('12:00', 60), [], '前一个刚好结束');
  assert.deepEqual(await ask('11:00', 60, { visitId: x.v }), [], '自己不算');
  await plan({ scheduledAt: at('2031-05-01', '10:00'), plannedMinutes: 60, engineerId: ids.l1b });
});

test('参加的工程师都不能审核自己的上门', async () => {
  await pool.query(`update users set roles = '{l1,l2}' where id = $1`, [ids.l1b]);
  const x = await plan({ scheduledAt: soon(), crew: [lead(ids.l1a!), eng(ids.l1b!)] });
  await ok('l1b', 'POST', `${x.url}/arrive`, {});
  await ok('l1b', 'POST', `${x.url}/finish`, { result: 'fixed', findings: '看过', actionTaken: '重插' });
  assert.equal((await call('l1b', 'POST', `${x.url}/review`, { approve: true, note: '好' })).status, 403);
  assert.equal((await ok('l1b', 'GET', '/todo?tab=todo')).rows.some((r: any) => r.ticketId === x.t && r.kind === 'review'), false);
  await ok('l2', 'POST', `${x.url}/review`, { approve: false, note: '补照片' });
  for (const who of [ids.l1a!, ids.l1b!]) assert.match((await notices(who, x.t)).at(-1)!, /被退回/);
  await pool.query(`update users set roles = '{l1}' where id = $1`, [ids.l1b]);
});

test('现场支持只在远程帮忙时可以审核，填了工时就是去过现场，不能审核', async () => {
  const x = await plan({ scheduledAt: soon(), crew: [lead(ids.l1a!), sup(ids.l2!)] }, { l2Id: ids.l2 });
  await ok('l1a', 'POST', `${x.url}/arrive`, {});
  await ok('l1a', 'POST', `${x.url}/finish`, { result: 'fixed', findings: '看过', actionTaken: '重插', crew: [{ userId: ids.l2, minutes: 30 }] });
  assert.equal((await call('l2', 'POST', `${x.url}/review`, { approve: true, note: '好' })).status, 403);
  assert.equal((await ok('l2', 'GET', '/todo?tab=todo')).rows.some((r: any) => r.ticketId === x.t && r.kind === 'review'), false);
  await ok('admin', 'POST', `${x.url}/review`, { approve: true, note: '没有照片' });
});

test('工时：离场时填，默认离场减到场，TAM 事后更正并留记录；多人时统计不翻倍', async () => {
  const project = (await pool.query(`insert into projects (code, name, vendor, country, sla_policy_id) values ('KS', '工时', '工时厂商', '新加坡', $1) returning id`, [ids['5BD']])).rows[0].id;
  const x = await plan({ scheduledAt: soon(), crew: [lead(ids.l1a!), eng(ids.l1b!), sup(ids.l2!)] }, { projectId: project });
  await ok('l1a', 'POST', `${x.url}/arrive`, { at: new Date(Date.now() - 3 * HOUR).toISOString(), note: '补登' });
  const done = (crew: object[]) => call('l1a', 'POST', `${x.url}/finish`, { result: 'fixed', findings: '看过', actionTaken: '重插', crew });
  assert.equal((await done([{ userId: ids.l1b, minutes: 73 * 60 }])).status, 400);
  assert.equal((await done([{ userId: ids.l1c, minutes: 60 }])).status, 400);
  assert.equal((await done([{ userId: ids.l1b, minutes: 90 }])).status, 200);
  assert.deepEqual(await crewOf(x.t), [[ids.l1a, 'lead', 180], [ids.l1b, 'engineer', 90], [ids.l2, 'support', null]]);
  const stats = () => ok('tam', 'GET', `/stats?project=${project}&from=${new Date(Date.now() - 5 * 24 * HOUR).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 24 * HOUR).toISOString().slice(0, 10)}`);
  const s = await stats();
  assert.equal(s.total, 1);
  assert.equal(s.vendors[0].n, 1);
  assert.deepEqual(s.engineers, [{ name: '测试l1a', visits: 1, revisits: 0, minutes: 180 }, { name: '测试l1b', visits: 1, revisits: 0, minutes: 90 }]);

  // 更正到场时间：按时间算的跟着改，单独填的不动
  await ok('l1a', 'POST', `${x.url}/times`, { arrivedAt: new Date(Date.now() - 2 * HOUR).toISOString(), reason: '记错' });
  const [a, b] = await crewOf(x.t);
  assert.deepEqual([Math.round(a[2] / 5) * 5, b[2]], [120, 90]);
  await ok('tam', 'POST', `${x.url}/hours`, { crew: [{ userId: ids.l1b, minutes: 100 }, { userId: ids.l2, minutes: 30 }], reason: '对过记录' });
  assert.deepEqual((await stats()).engineers.map((e: any) => [e.name, e.minutes]).slice(1), [['测试l1b', 100], ['测试l2', 30]]);
  const log = (await get(x.t)).history.find((h: any) => h.action === '更正工时');
  assert.deepEqual(log.changes.map((c: any) => [c.field, c.from, c.to]), [['第 1 次上门.测试l1b的工时（分钟）', 90, 100], ['第 1 次上门.测试l2的工时（分钟）', null, 30]]);
});

// ---------- 导入导出 ----------

const load = async (csv: string, mode: string, options = '{"update":true}') => {
  const body = Buffer.from(`--B\r\nContent-Disposition: form-data; name="options"\r\n\r\n${options}\r\n--B\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--B--\r\n`);
  const r = await call('admin', 'POST', `/import?mode=${mode}`, body, { 'content-type': 'multipart/form-data; boundary=B' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};

test('导出用全角分号隔开几个人，再导入没有变化；导入能加人、换人', async () => {
  await pool.query(`update users set name = 'Ann Lee' where id = $1`, [ids.l1c]);
  const head = 'SR,项目,机房,报修时间,现场工程师,预约上门时间\r\n';
  const row = (who: string) => `${head}SR-K-IO,示例项目,示例机房一,2031-06-01 09:00,${who},2031-06-02 09:00`;
  await load(row('测试l1a；Ann Lee；外请一号'), 'commit');
  const t = (await pool.query(`select id from tickets where sr = 'SR-K-IO'`)).rows[0].id;
  assert.deepEqual((await crewOf(t)).map((c: any) => c.slice(0, 2)), [[ids.l1a, 'lead'], [ids.l1c, 'engineer']]);
  assert.equal((await get(t)).visits[0].externalPeople, '外请一号');

  const csv = (await call('admin', 'GET', '/export?q=SR-K-IO')).body as string;
  assert.match(csv, /测试l1a；Ann Lee；外请一号/);
  const again = await load(csv, 'commit');
  assert.deepEqual([again.updated?.length ?? 0, again.created], [0, 0], JSON.stringify(again));

  await load(row('测试l1b；测试l1a'), 'commit');
  assert.deepEqual((await crewOf(t)).map((c: any) => c.slice(0, 2)), [[ids.l1b, 'lead'], [ids.l1a, 'engineer']]);
  assert.equal((await get(t)).visits[0].externalPeople, null);
  const log = (await get(t)).history.flatMap((h: any) => h.changes ?? []).filter((c: any) => c.field === '第 1 次上门.同行工程师').at(0);
  assert.deepEqual([log.from, log.to], ['Ann Lee', '测试l1a']);
  assert.equal((await call('l1a', 'GET', `/tickets/${t}`)).status, 200);
});

test('升级前的上门，原来的人都在名单里', async () => {
  const x = await plan({ scheduledAt: soon(), engineerId: ids.l1a, supportId: ids.l2 });
  const same = await plan({ scheduledAt: soon(), engineerId: ids.l1b, supportId: ids.l1b });
  await pool.query('delete from visit_crew');
  const sql = await readFile(new URL('../migrations/011_visit_crew.sql', import.meta.url), 'utf8');
  for (const line of sql.split('\n').filter((l) => l.startsWith('insert into visit_crew') && l.includes('from visits'))) await pool.query(line);
  assert.deepEqual((await crewOf(x.t)).map((c: any) => c.slice(0, 2)), [[ids.l1a, 'lead'], [ids.l2, 'support']]);
  assert.deepEqual((await crewOf(same.t)).map((c: any) => c.slice(0, 2)), [[ids.l1b, 'lead']]);
  assert.ok(app);
});
