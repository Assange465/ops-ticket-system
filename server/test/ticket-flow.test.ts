// 工单页的下一步、连续处理和机房当地时间
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ids, insert, newTicket, ok, call, get, pool, setup, teardown } from './helper.ts';
import { dayOf, fmt, fmtClock, setTimezone, siteTime } from '../../web/src/format.ts';
import { upcoming } from '../../web/src/ticket/batch.ts';
import { eventsOf } from '../../web/src/ticket/events.ts';
import { splitPhones } from '../../web/src/ticket/phones.ts';
import { planOf, said, stepDone, tasksOf } from '../../web/src/ticket/tasks.ts';

const HOUR = 3600_000;
const iso = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
const ROLE: Record<string, string> = { l1a: 'l1', l1b: 'l1' };
const me = (who: string) => ({ id: ids[who]!, roles: [ROLE[who] ?? who] });
const plan = async (who: string, id: number) => planOf(await get(id, who), me(who));
const kinds = (l: { kind: string }[]) => l.map((i) => i.kind);
const visit = async (id: number, h = 2, extra: object = {}) => (await ok('tam', 'POST', `/tickets/${id}/visits`, { engineerId: ids.l1a, supportId: ids.l2, scheduledAt: iso(h), ...extra })).id as number;
const FINISH = { result: 'fixed', findings: '示例故障', actionTaken: '更换后正常' };

before(async () => {
  await setup();
  ids.us = (await insert(pool, 'sites', { code: 'LA', name: '示例机房四', country: '美国', timezone: 'America/Los_Angeles', onsiteConfirmRequired: false }) as any).id;
});
after(teardown);

test('下一步按看的人显示：派人是 TAM 的事，到场是一线的事，审核是二线的事', async () => {
  const { id } = await newTicket();
  assert.deepEqual(kinds((await plan('tam', id)).todo), ['dispatch']);
  const l2 = await plan('l2', id);
  assert.deepEqual(l2.todo, []);
  assert.deepEqual(l2.others.map((i) => [i.kind, i.who]), [['dispatch', '测试tam']]);

  const v = await visit(id);
  let l1 = await plan('l1a', id);
  assert.deepEqual([l1.field!.visit.id, l1.field!.step], [v, 'arrive']);
  assert.equal((await plan('tam', id)).field, null, 'TAM 不去现场');
  assert.equal((await plan('l2', id)).field, null, '二线是远程支持，不显示“我到了”');

  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  l1 = await plan('l1a', id);
  assert.equal(l1.field!.step, 'finish');
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, FINISH);
  assert.equal((await plan('l1a', id)).field, null);
  assert.deepEqual(kinds((await plan('l2', id)).todo), ['review']);
  assert.deepEqual((await plan('tam', id)).todo, [], 'TAM 不能审核');

  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: false, note: '请补照片' });
  l1 = await plan('l1a', id);
  assert.equal(l1.field!.step, 'rework');
  assert.ok(!kinds(l1.todo).includes('rework'), '同一件事不列两次');
});

test('有到货的备件时先取件，取完再到场；库管的事一项一个', async () => {
  const { id } = await newTicket();
  const part = async (name: string) => (await ok('tam', 'POST', `/tickets/${id}/parts`, { name, qty: 1 })).id as number;
  const [a, b] = [await part('示例硬盘'), await part('示例内存')];
  assert.deepEqual(kinds((await plan('keeper', id)).todo), ['part_handle', 'part_handle']);
  assert.deepEqual((await plan('keeper', id)).todo.map((i) => i.partId).sort(), [a, b].sort());
  await visit(id);
  await pool.query(`update parts set status = 'arrived' where id = $1`, [a]);
  await pool.query(`update parts set status = 'cancelled' where id = $1`, [b]);
  assert.equal((await plan('l1a', id)).field!.step, 'pick');
  await pool.query(`update parts set status = 'picked' where id = $1`, [a]);
  assert.equal((await plan('l1a', id)).field!.step, 'arrive');
});

test('卡单没到跟进时间时不算现在要做的；结单后没有下一步', async () => {
  const { id } = await newTicket();
  await ok('tam', 'POST', `/tickets/${id}/stuck`, { stuck: 'stuck', reason: '等示例回复', followUpId: ids.tam, nextFollowUpAt: iso(24) });
  const p = await plan('tam', id);
  assert.deepEqual(kinds(p.todo).filter((k) => k === 'dispatch'), []);
  assert.deepEqual(kinds(p.later), ['dispatch']);

  await pool.query(`update tickets set status = 'closed', closed_at = now(), stuck = null where id = $1`, [id]);
  const t = await get(id, 'tam');
  assert.deepEqual(t.next.items, []);
  assert.equal(t.next.nudge, false);
});

test('催一下只给能改工单、并且在等别人的人', async () => {
  const { id } = await newTicket();
  assert.equal((await get(id, 'l2')).next.nudge, true);
  assert.equal((await get(id, 'tam')).next.nudge, false, '是自己的事，不用催');
  assert.equal((await get(id, 'keeper')).next.nudge, false, '库管不能改工单');
  await visit(id);
  assert.equal((await get(id, 'l1a')).next.nudge, false);
  assert.equal((await call('l1b', 'GET', `/tickets/${id}`)).status, 404, '看不到的工单也看不到下一步');
});

test('做完一步才算完：派人之后出现的驻场确认不算同一步，关单之后的结单算', () => {
  const m = (...x: [string, string][]) => new Map(x);
  assert.equal(stepDone(m(['dispatch:0', 'dispatch']), m(['confirm_onsite:1', 'confirm'])), true);
  assert.equal(stepDone(m(['confirm_onsite:1', 'confirm']), m(['confirm_worker:1', 'confirm'])), false);
  assert.equal(stepDone(m(['customer_close:0', 'close']), m(['close:0', 'close'])), false);
  assert.equal(stepDone(m(['review:1', 'review'], ['review:2', 'review']), m(['review:2', 'review'])), false);
  assert.equal(stepDone(m(), m()), false, '本来就没有事，不提示做完了');
});

test('从待审核打开时，只看审核做完没有', async () => {
  const { id } = await newTicket();
  const v = await visit(id);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, FINISH);
  const before = tasksOf(await get(id, 'l2'), me('l2'), ['review']);
  assert.equal(before.size, 1);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true, note: '照片在客户平台' });
  assert.equal(stepDone(before, tasksOf(await get(id, 'l2'), me('l2'), ['review'])), true);
});

test('下一张：先往后，再绕回前面，跳过处理完的', () => {
  const b = { key: 'k', from: '待审核', back: '/reviews', ids: [1, 2, 3, 4, 5], done: [4] };
  assert.deepEqual(upcoming(b, 3), [5, 1, 2]);
  assert.deepEqual(upcoming({ ...b, done: [1, 2, 4, 5] }, 3), []);
});

test('提示写明刚才做了什么，认不出的不写', () => {
  assert.equal(said('POST', '/tickets/1/visits/2/review', { approve: true }), '已通过');
  assert.equal(said('POST', '/tickets/1/visits/2/review', { approve: false }), '已退回');
  assert.equal(said('PATCH', '/tickets/1/visits/2', { onsiteConfirmed: true }), '已登记驻场确认');
  assert.equal(said('PATCH', '/tickets/1/visits/2', { onsiteConfirmed: true, scheduledAt: iso(1) }), '已改约');
  assert.equal(said('POST', '/tickets/1/close', {}), '已结单');
  assert.equal(said('POST', '/tickets/1/unknown', {}), '');
});

test('进展：关键动作写成一句话，不认识的动作不显示', async () => {
  const { id } = await newTicket();
  const v = await visit(id);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, FINISH);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: false, note: '请补照片' });
  const t = await get(id);
  const texts = eventsOf(t).map((e) => `${e.who} ${e.text}`);
  for (const want of [/^测试tam 建单$/, /^测试tam 派测试l1a，.+ 上门$/, /^测试l1a 到场$/, /^测试l1a 离场，已修好$/, /^测试l2 审核退回：请补照片$/]) assert.ok(texts.some((x) => want.test(x)), `${want} 不在 ${texts.join(' | ')}`);
  assert.deepEqual(eventsOf({ ...t, history: [{ id: 1, action: '没见过的动作', changes: [], createdAt: iso(0), userName: '某人' }] }), []);
});

test('联系人里的电话能拨打，SN、日期和单号不当成电话', () => {
  const tel = (s: string) => splitPhones(s).filter((x) => x.tel).map((x) => x.tel);
  assert.deepEqual(tel('值班台 000-0000-0000'), ['00000000000']);
  assert.deepEqual(tel('示例联系人 +65 0000 0000，备用 +49 (0)00 0000000'), ['+6500000000', '+490000000000']);
  for (const s of ['SN 2102350000000000', 'SN：021023500000', '单号 000-0000-0000', '2026-12-31 10:00', '机柜 12-13U', 'DEMO0000000000', '192.168.100.100', '']) assert.deepEqual(tel(s), [], s);
  const text = '值班台 000-0000-0000，SN 2102350000000000';
  assert.equal(splitPhones(text).map((x) => x.text).join(''), text, '文字不丢');
});

test('/my-visits 和 /schedule 返回机房时区', async () => {
  const { id } = await newTicket({ siteId: ids.us });
  const at = iso(30);
  const v = await visit(id, 30, { scheduledAt: at });
  const mine = (await ok('l1a', 'GET', '/my-visits')).rows.find((r: any) => r.id === v);
  assert.equal(mine.siteTimezone, 'America/Los_Angeles');
  const day = dayOf(at, 'Asia/Singapore');
  const rows = (await ok('tam', 'GET', `/schedule?date=${day}`)).rows;
  assert.equal(rows.find((r: any) => r.id === v)?.siteTimezone, 'America/Los_Angeles');
});

test('当地日期和时间：新加坡、柏林、洛杉矶，包括夏令时切换那一天', () => {
  setTimezone('Asia/Singapore');
  // 新加坡 1 月 2 日上午，洛杉矶还是 1 月 1 日下午
  const t = '2027-01-02T01:00:00Z';
  assert.deepEqual([dayOf(t), dayOf(t, 'Asia/Singapore'), dayOf(t, 'Europe/Berlin'), dayOf(t, 'America/Los_Angeles')], ['2027-01-02', '2027-01-02', '2027-01-02', '2027-01-01']);
  assert.deepEqual([fmtClock(t), fmtClock(t, 'Europe/Berlin'), fmtClock(t, 'America/Los_Angeles')], ['09:00', '02:00', '17:00']);
  assert.equal(siteTime(t, 'Asia/Singapore'), '', '和系统时间一样时不重复写');
  assert.match(siteTime(t, 'America/Los_Angeles'), /17:00/);
  assert.match(fmt(t, 'America/Los_Angeles'), /01-01 17:00$/);
  // 洛杉矶 2027-03-14 02:00 拨快到 03:00
  assert.deepEqual(['2027-03-14T09:59:00Z', '2027-03-14T10:00:00Z'].map((x) => fmtClock(x, 'America/Los_Angeles')), ['01:59', '03:00']);
  assert.deepEqual(['2027-03-14T07:59:00Z', '2027-03-14T08:00:00Z', '2027-03-15T06:59:00Z', '2027-03-15T07:00:00Z'].map((x) => dayOf(x, 'America/Los_Angeles')), ['2027-03-13', '2027-03-14', '2027-03-14', '2027-03-15']);
  // 柏林 2027-03-28 02:00 拨快，2027-10-31 03:00 拨回
  assert.deepEqual(['2027-03-28T00:59:00Z', '2027-03-28T01:00:00Z', '2027-10-31T00:59:00Z', '2027-10-31T01:00:00Z'].map((x) => fmtClock(x, 'Europe/Berlin')), ['01:59', '03:00', '02:59', '02:00']);
  assert.deepEqual(['2027-10-30T21:59:00Z', '2027-10-30T22:00:00Z', '2027-10-31T22:59:00Z', '2027-10-31T23:00:00Z'].map((x) => dayOf(x, 'Europe/Berlin')), ['2027-10-30', '2027-10-31', '2027-10-31', '2027-11-01']);
});
