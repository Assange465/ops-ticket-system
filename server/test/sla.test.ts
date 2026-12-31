import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeDue, slaState } from '../src/sla.ts';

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
