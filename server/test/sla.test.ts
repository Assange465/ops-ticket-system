import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeDue, slaState, type SlaPolicy } from '../src/sla.ts';

const TZ = 'Asia/Singapore';
const due = (kind: any, amount: number, at: string, holidays: string[] = [], cutoff: string | null = '18:00', tz = TZ) =>
  computeDue({ kind, amount, cutoff, workdays: [1, 2, 3, 4, 5] }, new Date(at), tz, new Set(holidays))?.toISOString();

test('NBD 是下一个工作日 18:00', () => {
  assert.equal(due('business_days', 1, '2026-06-02T10:00:00+08:00'), '2026-06-03T10:00:00.000Z');
  assert.equal(due('business_days', 1, '2026-06-05T23:30:00+08:00'), '2026-06-08T10:00:00.000Z', '周五报修，周一到期');
  assert.equal(due('business_days', 1, '2026-06-06T09:00:00+08:00'), '2026-06-08T10:00:00.000Z', '周六报修，周一到期');
});
test('工作日跳过当地节假日', () => {
  assert.equal(due('business_days', 1, '2026-06-05T10:00:00+08:00', ['2026-06-08']), '2026-06-09T10:00:00.000Z');
  assert.equal(due('business_days', 5, '2026-06-01T10:00:00+08:00', ['2026-06-04']), '2026-06-09T10:00:00.000Z');
});
test('自然日不跳过周末；小时数全天计时', () => {
  assert.equal(due('calendar_days', 3, '2026-06-05T10:00:00+08:00'), '2026-06-08T10:00:00.000Z');
  assert.equal(due('hours', 4, '2026-06-06T23:00:00+08:00', [], null), '2026-06-06T19:00:00.000Z');
  assert.equal(due('none', 0, '2026-06-06T23:00:00+08:00'), undefined);
});
test('按机房当地日期计算，不受服务器时区影响', () => {
  // UTC 6 月 2 日 17:00，在新加坡已经是 6 月 3 日 01:00
  assert.equal(due('business_days', 1, '2026-06-02T17:00:00Z'), '2026-06-04T10:00:00.000Z');
  assert.equal(due('business_days', 1, '2026-06-02T17:00:00Z', [], '18:00', 'Europe/London'), '2026-06-03T17:00:00.000Z');
});
test('节假日设置有误时报错，不会死循环', () => {
  assert.throws(() => computeDue({ kind: 'business_days', amount: 1, cutoff: null, workdays: [8] }, new Date(), TZ, new Set()));
});
test('SLA 状态按实际时间判断，超期后结单不算达成', () => {
  const d = new Date('2026-06-03T10:00:00Z');
  const base = { slaDueAt: d, slaExempt: false, closedAt: null, completedAt: null };
  assert.equal(slaState(base, new Date('2026-06-03T01:00:00Z')), 'on_track');
  assert.equal(slaState(base, new Date('2026-06-03T07:00:00Z')), 'at_risk');
  assert.equal(slaState(base, new Date('2026-06-03T10:00:01Z')), 'overdue');
  assert.equal(slaState({ ...base, closedAt: new Date('2026-06-03T10:00:00Z') }), 'met');
  assert.equal(slaState({ ...base, closedAt: new Date('2026-06-04T10:00:00Z') }), 'missed');
  assert.equal(slaState({ ...base, slaExempt: true }), 'exempt');
});

test('business_hours：跨周末、跨节假日、服务时间外报修、边界、夏令时', () => {
  const bhPolicy: SlaPolicy = {
    kind: 'business_hours',
    amount: 8,
    cutoff: null,
    workdays: [1, 2, 3, 4, 5],
    serviceFrom: '09:00',
    serviceTo: '18:00',
  };
  const bh = (at: string, amount = 8, holidays: string[] = [], tz = TZ) =>
    computeDue({ ...bhPolicy, amount }, new Date(at), tz, new Set(holidays))?.toISOString();

  // 正好在 18:00 用完：当天 18:00，不是第二天 09:00
  assert.equal(bh('2026-06-01T10:00:00+08:00', 8), '2026-06-01T10:00:00.000Z');
  // 服务时间前报修：从当天 09:00 开始累计
  assert.equal(bh('2026-06-01T07:00:00+08:00', 9), '2026-06-01T10:00:00.000Z');
  // 周五服务时间后报修，跨周末到周一
  assert.equal(bh('2026-06-05T19:00:00+08:00', 8), '2026-06-08T09:00:00.000Z');
  // 周五 16:00 报修（剩 2h），跨周末和周一节假日，到周二 15:00
  assert.equal(bh('2026-06-05T16:00:00+08:00', 8, ['2026-06-08']), '2026-06-09T07:00:00.000Z');
  // 夏令时切换（America/New_York）：2026-03-08 拨快一小时，2026-03-06 周五 17:00 (-05:00) 报修 8h -> 2026-03-09 周一 16:00 (-04:00)
  assert.equal(bh('2026-03-06T17:00:00-05:00', 8, [], 'America/New_York'), '2026-03-09T20:00:00.000Z');
  // 秋季夏令时结束：2026-11-01 回拨一小时，2026-10-30 周五 17:00 (-04:00) 报修 8h -> 2026-11-02 周一 16:00 (-05:00)
  assert.equal(bh('2026-10-30T17:00:00-04:00', 8, [], 'America/New_York'), '2026-11-02T21:00:00.000Z');
});

test('late_after 前后一分钟顺延次日报修（natural 与 business）', () => {
  const biz: SlaPolicy = { kind: 'business_days', amount: 1, cutoff: '18:00', workdays: [1, 2, 3, 4, 5], lateAfter: '17:00' };
  const cal: SlaPolicy = { kind: 'calendar_days', amount: 1, cutoff: '18:00', workdays: [1, 2, 3, 4, 5], lateAfter: '17:00' };
  // 16:59 和正好 17:00 按当天算 -> 次日 18:00
  assert.equal(computeDue(biz, new Date('2026-06-02T16:59:00+08:00'), TZ, new Set())?.toISOString(), '2026-06-03T10:00:00.000Z');
  assert.equal(computeDue(biz, new Date('2026-06-02T17:00:00+08:00'), TZ, new Set())?.toISOString(), '2026-06-03T10:00:00.000Z');
  // 17:01 按次日报修算 -> 后天 18:00
  assert.equal(computeDue(biz, new Date('2026-06-02T17:01:00+08:00'), TZ, new Set())?.toISOString(), '2026-06-04T10:00:00.000Z');
  assert.equal(computeDue(cal, new Date('2026-06-02T16:59:00+08:00'), TZ, new Set())?.toISOString(), '2026-06-03T10:00:00.000Z');
  assert.equal(computeDue(cal, new Date('2026-06-02T17:01:00+08:00'), TZ, new Set())?.toISOString(), '2026-06-04T10:00:00.000Z');
});

test('工单级 stopAt 和 riskHours 覆盖全局默认', () => {
  const dueAt = new Date('2026-06-03T10:00:00Z');
  // 现场 09:00 修好，11:00 才关单
  const t = { slaDueAt: dueAt, slaExempt: false, completedAt: new Date('2026-06-03T09:00:00Z'), closedAt: new Date('2026-06-03T11:00:00Z') };
  assert.equal(slaState({ ...t, slaStop: 'resolved' }), 'met');
  assert.equal(slaState({ ...t, slaStop: 'closed' }), 'missed');
  // 自定义 riskHours
  const openTicket = { slaDueAt: dueAt, slaExempt: false, completedAt: null, closedAt: null };
  assert.equal(slaState({ ...openTicket, slaRiskHours: 1 }, new Date('2026-06-03T08:00:00Z')), 'on_track');
  assert.equal(slaState({ ...openTicket, slaRiskHours: 3 }, new Date('2026-06-03T08:00:00Z')), 'at_risk');
});
