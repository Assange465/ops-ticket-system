// 工作台清单怎么分组、写第几次上门，机柜图怎么认 U 位。只算，不用数据库
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lastOf, outlook, paused, tech, type Card } from '../../web/src/board.ts';
import { addDays, dayOf, today, when } from '../../web/src/format.ts';
import { rangeOf } from '../../web/src/rack.ts';
import { upcoming, type Batch } from '../../web/src/ticket/batch.ts';

const HOUR = 3600_000;
const NOW = Date.now();
const iso = (h: number) => new Date(NOW + h * HOUR).toISOString();
const card = (x: Partial<Card> = {}): Card => ({ status: 'pending_dispatch', slaState: 'on_track', slaDueAt: iso(10), partsWaiting: 0, ...x });
const planned = (h: number, x: Partial<Card> = {}) => card({ status: 'scheduled', visitSeq: 1, visitStatus: 'planned', scheduledAt: iso(h), engineerId: 1, engineerName: '示例工程师', ...x });
const sla = (t: Card) => { const o = outlook(t, NOW); return [o.group, o.bad] as const; };

test('SLA 清单按照现在的安排分组', () => {
  assert.deepEqual(sla(card()), ['还没安排好', false]);
  assert.match(outlook(card(), NOW).text, /还没派人/);
  assert.deepEqual(sla(planned(4)), ['已经安排好', false]);
  assert.match(outlook(planned(4), NOW).text, /离截止 6 小时/);
  // 约在截止以后
  assert.deepEqual(sla(planned(12)), ['照现在的安排会超时', true]);
  assert.match(outlook(planned(12), NOW).text, /比截止晚 2 小时/);
  // 备件没到、驻场没确认，都还不算安排好
  assert.deepEqual(sla(planned(4, { partsWaiting: 1 })), ['还没安排好', false]);
  assert.deepEqual(sla(planned(4, { status: 'waiting_onsite' })), ['还没安排好', false]);
  // 约了时间没派人，不算约好
  assert.deepEqual(sla(planned(4, { engineerId: null })), ['还没安排好', false]);
  assert.deepEqual(sla(card({ status: 'pending_review' })), ['等审核和关单', false]);
  assert.deepEqual(sla(card({ status: 'waiting_customer' })), ['等审核和关单', false]);
});

test('已经超时的排在最前，不管做到哪一步；没有截止时间或者已经停止计时的不算超时', () => {
  for (const status of ['pending_dispatch', 'in_progress', 'pending_review', 'waiting_customer']) assert.deepEqual(sla(card({ status, slaState: 'overdue', slaDueAt: iso(-1) })), ['已经超时', true], status);
  assert.deepEqual(sla(planned(4, { slaState: 'none', slaDueAt: null })), ['已经安排好', false]);
  assert.deepEqual(sla(card({ status: 'waiting_customer', slaState: 'met', slaDueAt: iso(-1) })), ['等审核和关单', false]);
});

test('二线清单写第几次上门：约好的算下一次，没修好的加一次', () => {
  const at = (t: Card) => { const x = tech(t, NOW); return [x.group, x.badge, x.again] as const; };
  assert.deepEqual(at(card()), ['等着上门', '还没上门', false]);
  assert.deepEqual(at(planned(4)), ['等着上门', '还没上门', false]);
  assert.deepEqual(at(planned(4, { visitSeq: 2 })), ['等着上门', '第 2 次', true]);
  assert.deepEqual(at(card({ status: 'waiting_revisit', visitSeq: 2, visitStatus: 'finished' })), ['等着上门', '第 3 次', true]);
  assert.deepEqual(at(card({ status: 'in_progress', visitSeq: 1, visitStatus: 'in_progress' })), ['有人在现场', '第 1 次', false]);
  assert.deepEqual(at(card({ status: 'in_progress', visitSeq: 3, visitStatus: 'in_progress' })), ['有人在现场', '第 3 次', true]);
  assert.deepEqual(at(card({ status: 'rework', visitSeq: 1, visitStatus: 'finished' })), ['退回补资料', '第 1 次', false]);
  assert.deepEqual(at(card({ status: 'waiting_customer', visitSeq: 2, visitStatus: 'finished' })), ['已经修好', '第 2 次', false]);
  // 远程解决的没有上过门
  assert.deepEqual(at(card({ status: 'waiting_customer' })), ['已经修好', '没有上门', false]);
});

test('卡单没到跟进时间的算挂起，到了时间又算要处理的', () => {
  const t = card({ stuck: 'stuck', nextFollowUpAt: iso(2) });
  assert.equal(paused(t, NOW), true);
  assert.match(tech(t, NOW).text, /^卡单，.+再跟进$/);
  assert.equal(paused(t, NOW + 3 * HOUR), false);
  assert.equal(paused(card({ nextFollowUpAt: iso(2) }), NOW), false);
});

test('上次上门做了什么：写最近一次做完的，没修好的写明要再去', () => {
  const done = (x: object) => ({ status: 'finished', result: 'revisit', findings: '', actionTaken: '', ...x });
  assert.equal(lastOf([]), '');
  assert.equal(lastOf([{ status: 'planned' }]), '');
  assert.equal(lastOf([done({ actionTaken: '更换电源。' }), { status: 'planned' }]), '更换电源。要再去一次');
  assert.equal(lastOf([done({ actionTaken: '更换电源' }), done({ findings: '风扇不转', result: 'fixed' })]), '风扇不转');
  assert.equal(lastOf([done({})]), '要再去一次');
});

test('U 位的几种写法都认得，认不出来的不画', () => {
  for (const [text, want] of [['12', [12, 12]], ['12U', [12, 12]], ['U12', [12, 12]], ['12-13U', [12, 13]], ['18 到 21U', [18, 21]], ['U18~U21', [18, 21]]] as const) assert.deepEqual(rangeOf(text), want, text);
  for (const text of ['', null, undefined, '第三层', '0', '43', '20-18U', '12,14', '12-50U']) assert.equal(rangeOf(text), null, String(text));
});

test('时间写成昨天、今天、明天，再远的写日期', () => {
  const at = (days: number) => { let d = new Date(NOW); while (dayOf(d) !== addDays(today(), days)) d = new Date(d.getTime() + Math.sign(days || 1) * HOUR); return d; };
  assert.match(when(at(0)), /^今天 \d\d:\d\d$/);
  assert.match(when(at(1)), /^明天 \d\d:\d\d$/);
  assert.match(when(at(-1)), /^昨天 \d\d:\d\d$/);
  assert.match(when(at(3)), /^\d\d-\d\d \d\d:\d\d$/);
  assert.match(when(at(3), true), /^ \d\d-\d\d/);
});

test('清单里只有一部分轮到自己时，下一张只找轮到自己的', () => {
  const b: Batch = { key: 'k', from: 'SLA', back: '/workbench', ids: [1, 2, 3, 4, 5], mine: [1, 3, 5], done: [5] };
  assert.deepEqual(upcoming(b, 3), [1]);
  assert.deepEqual(upcoming({ ...b, mine: undefined }, 3), [4, 1, 2]);
});
