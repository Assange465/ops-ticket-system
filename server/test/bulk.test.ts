import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { readSheet } from 'read-excel-file/node';
import { app, call, get, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';

before(setup);
after(teardown);
const bulk = (as: string, body: Record<string, unknown>, headers = {}) => call(as, 'POST', '/tickets/bulk', body, headers);
const make = async (n: number, extra = {}) => { const out: number[] = []; for (let i = 0; i < n; i++) out.push((await newTicket(extra)).id); return out; };
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString();
const notes = async (who: string, ticketId: number) => (await pool.query('select body from notifications where user_id = $1 and ticket_id = $2 order by id', [ids[who], ticketId])).rows.map((r) => r.body as string);

test('近 100 张里 3 张不成功，其余成功，并说明每张的原因', async () => {
  const list = await make(99);
  await ok('tam', 'POST', `/tickets/${list[3]}/cancel`, { reason: '重复' });
  for (const i of [7, 9]) await pool.query(`insert into visits (ticket_id, seq, engineer_id, status, arrived_at) values ($1, 1, $2, 'in_progress', now())`, [list[i], ids.l1a]);
  const r = await bulk('tam', { ids: [...list.slice(0, 99), list[0]], action: 'visit', engineerId: ids.l1a, scheduledAt: tomorrow() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.done, 96, '重复的只处理一次');
  assert.deepEqual(r.body.failed.map((f: any) => f.id), [list[3], list[7], list[9]]);
  assert.ok(r.body.failed.every((f: any) => /^WO/.test(f.number)));
  assert.match(r.body.failed[1].message, /工程师已经到场/);
  assert.equal((await get(list[0]!)).visits.length, 1);
});

test('超过 100 张、多余字段、没有选内容都会被拒绝；没有权限返回 403', async () => {
  const [id] = await make(1);
  assert.equal((await bulk('tam', { ids: Array.from({ length: 101 }, (_, i) => i + 1), action: 'assign', tamId: ids.tam })).status, 400);
  assert.equal((await bulk('tam', { ids: [id], action: 'assign', tamId: ids.tam, title: 'x' })).status, 400);
  assert.equal((await bulk('tam', { ids: [id], action: 'assign' })).status, 400);
  assert.equal((await bulk('tam', { ids: [id], action: 'close' })).status, 400);
  assert.equal((await bulk('l2', { ids: [id], action: 'visit', engineerId: ids.l1a })).status, 403);
  for (const who of ['l1a', 'keeper']) assert.equal((await bulk(who, { ids: [id], action: 'assign', tamId: ids.tam })).status, 403, who);
});

test('不存在的工单不影响其他的，只说找不到', async () => {
  const [id] = await make(1);
  const r = await bulk('tam', { ids: [id, 999999], action: 'assign', l2Id: ids.l2 });
  assert.deepEqual(r.body, { done: 1, failed: [{ id: 999999, number: null, message: '找不到这张工单' }] });
  assert.equal((await get(id!)).l2Id, ids.l2);
});

test('改派后，原来的人和新的人都收到通知；没派过的自动带上工单的二线', async () => {
  const [a, b] = await make(2, { l2Id: ids.l2 });
  await ok('tam', 'POST', `/tickets/${a}/visits`, { engineerId: ids.l1a, scheduledAt: tomorrow() });
  const r = await bulk('tam', { ids: [a, b], action: 'visit', engineerId: ids.l1b });
  assert.equal(r.body.done, 2, JSON.stringify(r.body));
  assert.ok((await notes('l1a', a!)).some((x) => x.includes('已改派给别人')));
  assert.ok((await notes('l1b', a!)).some((x) => x.includes('已派给你')));
  const v = (await get(b!)).visits[0];
  assert.deepEqual([v.engineerId, v.supportId], [ids.l1b, ids.l2]);
  const row = (await ok('tam', 'GET', `/tickets?ids=${a}`)).rows[0];
  assert.equal(row.visitStatus, 'planned');
});

test('标记卡单和解除', async () => {
  const list = await make(2);
  const r = await bulk('l2', { ids: list, action: 'stuck', stuck: 'stuck', reason: '等客户窗口', followUpId: ids.l2, nextFollowUpAt: tomorrow() });
  assert.equal(r.body.done, 2);
  assert.equal((await get(list[1]!)).stuck, 'stuck');
  assert.equal((await bulk('l2', { ids: list, action: 'stuck', stuck: null })).body.done, 2);
  assert.equal((await get(list[1]!)).stuck, null);
  assert.equal((await bulk('l2', { ids: list, action: 'stuck', stuck: 'stuck' })).body.failed.length, 2, '没有写原因');
});

test('同一次提交重发只执行一次', async () => {
  const list = await make(2);
  const headers = { 'x-request-key': randomUUID() };
  const body = { ids: list, action: 'visit', engineerId: ids.l1a };
  const one = await bulk('tam', body, headers);
  const two = await bulk('tam', body, headers);
  assert.deepEqual(two.body, one.body);
  assert.equal((await notes('l1a', list[0]!)).length, 1);
});

test('导出勾选的工单：只有这几张，看不到的不会导出', async () => {
  const [a, b] = await make(2);
  const csv = (await call('tam', 'GET', `/export?ids=${a},${b}`)).body as string;
  assert.equal(csv.trim().split('\n').length, 3);
  assert.equal(((await call('l1b', 'GET', `/export?ids=${a}`)).body as string).trim().split('\n').length, 1);
  assert.equal((await call('tam', 'GET', `/export?ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`)).status, 400);
  assert.equal((await call('tam', 'GET', '/export?ids=1;drop')).status, 400);
});

const book = async (query: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/stats/export?${query}`, headers: { 'x-requested-with': 'ops' }, cookies: (await login()) });
  assert.equal(res.statusCode, 200, res.body);
  const read = (name: string) => readSheet(res.rawPayload, name) as Promise<any[][]>;
  return { res, read };
};
let cookie: Record<string, string> | null = null;
async function login() {
  if (cookie) return cookie;
  const r = await app.inject({ method: 'POST', url: '/api/login', headers: { 'x-requested-with': 'ops' }, payload: { username: 'tam', password: 'correct-horse-1' } });
  const c = r.cookies[0]!;
  return (cookie = { [c.name]: c.value });
}

test('统计导出的 Excel 和统计页的数字逐项一致，名称不会当公式', async () => {
  const other = (await insert<{ id: number }>(pool, 'projects', { code: 'P9', name: '示例', vendor: '=1+1', country: '新加坡', slaPolicyId: ids['5BD'], closePlatforms: [] })).id;
  await newTicket({ projectId: other, faultTypes: ['=2+2', '@x'] });
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10), from = new Date(Date.now() - 20 * 86400_000).toISOString().slice(0, 10);
  for (const extra of ['', `&project=${other}`]) {
    const query = `from=${from}&to=${today}${extra}`;
    const d = await ok('tam', 'GET', `/stats?${query}`);
    const { res, read } = await book(query);
    assert.match(decodeURIComponent(String(res.headers['content-disposition'])), new RegExp(`${from}至${today}\\.xlsx`));
    const sum = Object.fromEntries((await read('汇总')).slice(1));
    assert.deepEqual([sum['工单总数'], sum['已结单'], sum['进行中'], sum['SLA 达成率'] ?? null, sum['SLA 达成'], sum['SLA 未达成'], sum['超时未结'], sum['SLA 豁免'], sum['没有 SLA'], sum['二次上门率'] ?? null, sum['平均结单耗时（小时）'] ?? null],
      [d.total, d.closed, d.open, d.slaRate, d.sla.met, d.sla.missed, d.sla.overdue, d.sla.exempt, d.sla.none, d.revisitRate, d.avgCloseHours]);
    const rows = async (name: string) => (await read(name)).slice(1).map((r) => r.map((x) => x ?? null));
    assert.deepEqual(await rows('每周'), d.weeks.map((w: any) => [w.start, w.total, w.slaRate]));
    assert.deepEqual(await rows('故障类型'), d.faults.map((x: any) => [x.name, x.n]));
    assert.deepEqual(await rows('厂商'), d.vendors.map((x: any) => [x.name, x.n, x.slaRate]));
    assert.deepEqual(await rows('工程师'), d.engineers.map((x: any) => [x.name, x.visits, x.revisits, Math.round(x.minutes / 6) / 10]));
    if (extra) assert.equal(d.vendors[0].name, '=1+1');
  }
});

test('统计导出：没有数据时比率留空；一线不能导出', async () => {
  const { read } = await book('from=2020-01-01&to=2020-01-07');
  const sum = new Map((await read('汇总')).slice(1).map((r) => [r[0], r[1] ?? null]));
  assert.deepEqual([sum.get('工单总数'), sum.get('SLA 达成率'), sum.get('二次上门率')], [0, null, null]);
  assert.equal((await read('厂商')).length, 1);
  assert.equal((await call('l1a', 'GET', '/stats/export')).status, 403);
  assert.equal((await call('tam', 'GET', '/stats/export?foo=1')).status, 400);
});
