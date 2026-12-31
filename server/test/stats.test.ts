import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { insert } from '../src/db.ts';
import { call, ids, ok, pool, setup, teardown } from './helper.ts';

before(setup);
after(teardown);

async function seedTicket(data: Record<string, unknown>) {
  return insert<{ id: number }>(pool, 'tickets', {
    projectId: ids.project,
    siteId: ids.freeSite,
    title: '统计测试工单',
    reportedAt: new Date('2025-12-05T10:00:00+08:00'),
    status: 'new',
    ...data,
  });
}

test('权限控制：一线返回 403，其他角色返回 200', async () => {
  assert.equal((await call('l1a', 'GET', '/stats?from=2025-12-01&to=2025-12-31')).status, 403);
  assert.equal((await call('tam', 'GET', '/stats?from=2025-12-01&to=2025-12-31&vendor=&project=')).status, 200);
  assert.equal((await call('l2', 'GET', '/stats?from=2025-12-01&to=2025-12-31')).status, 200);
  assert.equal((await call('keeper', 'GET', '/stats?from=2025-12-01&to=2025-12-31')).status, 200);
  assert.equal((await call('admin', 'GET', '/stats?from=2025-12-01&to=2025-12-31')).status, 200);
});

test('参数校验：起止倒置、超过 400 天和多余字段返回 400', async () => {
  assert.equal((await call('tam', 'GET', '/stats?from=2025-12-31&to=2025-12-01')).status, 400);
  assert.equal((await call('tam', 'GET', '/stats?from=2024-01-01&to=2025-03-01')).status, 400);
  assert.equal((await call('tam', 'GET', '/stats?from=2025-12-01&to=2025-12-31&extra=1')).status, 400);
});

test('空数据返回零值、null 比率，且列出补零的周', async () => {
  const res = await ok('tam', 'GET', '/stats?from=2025-12-03&to=2025-12-20');
  assert.equal(res.total, 0);
  assert.equal(res.closed, 0);
  assert.equal(res.open, 0);
  assert.deepEqual(res.sla, { met: 0, missed: 0, overdue: 0, exempt: 0, none: 0 });
  assert.equal(res.slaRate, null);
  assert.equal(res.revisitRate, null);
  assert.equal(res.avgCloseHours, null);
  assert.deepEqual(res.overtime, []);
  assert.deepEqual(res.faults, []);
  assert.deepEqual(res.vendors, []);
  assert.deepEqual(res.engineers, []);
  // 2025-12-03 是周三（所属周一 2025-12-01），2025-12-20 是周六（所属周一 2025-12-15）
  assert.deepEqual(res.weeks, [
    { start: '2025-12-01', total: 0, slaRate: null },
    { start: '2025-12-08', total: 0, slaRate: null },
    { start: '2025-12-15', total: 0, slaRate: null },
  ]);
});

test('统计口径：已取消不计入、超时后结单算未达成、豁免不进分母、跨天时区边界、二次上门率、厂商与工程师维度', async () => {
  const vendorBProject = await insert<{ id: number }>(pool, 'projects', {
    code: 'P2',
    name: '示例项目二',
    vendor: '示例厂商乙',
    country: '中国',
    slaPolicyId: ids['5BD'],
    tamId: ids.tam,
  });

  // 1. 达成：2025-12-01 00:30+08:00 (= 2025-11-30T16:30:00Z)，应计入 12 月而非 11 月，所属周 2025-12-01
  const tMet = await seedTicket({
    number: 'WO-DEMO-A01',
    sr: 'SR-DEMO-A01',
    reportedAt: new Date('2025-12-01T00:30:00+08:00'),
    slaDueAt: new Date('2025-12-01T10:30:00+08:00'),
    closedAt: new Date('2025-12-01T06:30:00+08:00'), // 耗时 6 小时
    status: 'closed',
    faultTypes: ['硬盘故障', '内存故障'],
  });
  // 完成 2 次上门：l1a 第 1 次，l1b 第 2 次（二次上门）
  await insert(pool, 'visits', { ticketId: tMet.id, seq: 1, engineerId: ids.l1a, status: 'finished', result: 'revisit' });
  await insert(pool, 'visits', { ticketId: tMet.id, seq: 2, engineerId: ids.l1b, status: 'finished', result: 'fixed' });

  // 2. 超时后才结单：算 missed，进 overtime（有分类）
  const tMissed = await seedTicket({
    number: 'WO-DEMO-A02',
    sr: 'SR-DEMO-A02',
    reportedAt: new Date('2025-12-10T09:00:00+08:00'),
    slaDueAt: new Date('2025-12-10T13:00:00+08:00'),
    closedAt: new Date('2025-12-11T09:00:00+08:00'), // 耗时 24 小时
    overtimeCategory: '无备件',
    status: 'closed',
    faultTypes: ['硬盘故障'],
  });
  // 完成 1 次上门（l1a）
  await insert(pool, 'visits', { ticketId: tMissed.id, seq: 1, engineerId: ids.l1a, status: 'finished', result: 'fixed' });

  // 3. 超时未结：算 overdue，未填超时原因应归为“未填写”
  await seedTicket({
    number: 'WO-DEMO-A03',
    sr: 'SR-DEMO-A03',
    reportedAt: new Date('2025-12-10T10:00:00+08:00'),
    slaDueAt: new Date('2025-12-10T12:00:00+08:00'),
    overtimeCategory: null,
    status: 'new',
    faultTypes: ['电源故障'],
  });

  // 4. 豁免：不进 slaRate 分母
  await seedTicket({
    number: 'WO-DEMO-A04',
    sr: 'SR-DEMO-A04',
    reportedAt: new Date('2025-12-15T10:00:00+08:00'),
    slaDueAt: new Date('2025-12-15T12:00:00+08:00'),
    slaExempt: true,
    exemptReason: '客户延期',
    status: 'new',
  });

  // 5. 无 SLA（none）
  await seedTicket({
    number: 'WO-DEMO-A05',
    sr: 'SR-DEMO-A05',
    projectId: vendorBProject.id,
    reportedAt: new Date('2025-12-15T11:00:00+08:00'),
    slaDueAt: null,
    status: 'new',
  });

  // 6. 未到期进行中（on_track）：不计入 sla 计数和分母
  await seedTicket({
    number: 'WO-DEMO-A06',
    sr: 'SR-DEMO-A06',
    reportedAt: new Date('2025-12-16T10:00:00+08:00'),
    slaDueAt: new Date('2099-01-01T00:00:00Z'),
    status: 'new',
  });

  // 7. 已取消：不参与任何统计
  await seedTicket({
    number: 'WO-DEMO-A07',
    sr: 'SR-DEMO-A07',
    reportedAt: new Date('2025-12-16T12:00:00+08:00'),
    slaDueAt: new Date('2025-12-16T13:00:00+08:00'),
    cancelledAt: new Date('2025-12-16T12:30:00+08:00'),
    status: 'cancelled',
    faultTypes: ['应排除故障'],
  });

  // 验证 11 月范围不含北京时间 12 月 1 日 00:30 的工单
  const nov = await ok('tam', 'GET', '/stats?from=2025-11-01&to=2025-11-30');
  assert.equal(nov.total, 0);

  // 验证 12 月整体统计
  const dec = await ok('tam', 'GET', '/stats?from=2025-12-01&to=2025-12-31');
  assert.equal(dec.total, 6);
  assert.equal(dec.closed, 2);
  assert.equal(dec.open, 4);
  assert.deepEqual(dec.sla, { met: 1, missed: 1, overdue: 1, exempt: 1, none: 1 });
  assert.equal(dec.slaRate, 0.333);
  assert.equal(dec.revisitRate, 0.5); // 2 张有完成上门，1 张完成 2 次
  assert.equal(dec.avgCloseHours, 15); // (6 + 24) / 2
  assert.deepEqual(dec.overtime, [
    { name: '无备件', n: 1 },
    { name: '未填写', n: 1 },
  ]);
  assert.equal(dec.faults[0].name, '硬盘故障');
  assert.equal(dec.faults[0].n, 2);
  assert.equal(dec.faults.some((f: { name: string }) => f.name === '应排除故障'), false);
  assert.deepEqual(dec.vendors, [
    { name: '示例厂商', n: 5, slaRate: 0.333 },
    { name: '示例厂商乙', n: 1, slaRate: null },
  ]);
  assert.deepEqual(dec.engineers, [
    { name: '测试l1a', visits: 2, revisits: 0 },
    { name: '测试l1b', visits: 1, revisits: 1 },
  ]);

  // 周列表：12-01(1,1)、12-08(2,0)、12-15(3,null)、12-22(0,null)、12-29(0,null)
  assert.deepEqual(dec.weeks, [
    { start: '2025-12-01', total: 1, slaRate: 1 },
    { start: '2025-12-08', total: 2, slaRate: 0 },
    { start: '2025-12-15', total: 3, slaRate: null },
    { start: '2025-12-22', total: 0, slaRate: null },
    { start: '2025-12-29', total: 0, slaRate: null },
  ]);

  // 厂商与项目筛选
  const byVendor = await ok('tam', 'GET', `/stats?from=2025-12-01&to=2025-12-31&vendor=${encodeURIComponent('示例厂商乙')}`);
  assert.equal(byVendor.total, 1);
  assert.equal(byVendor.slaRate, null);

  const byProject = await ok('tam', 'GET', `/stats?from=2025-12-01&to=2025-12-31&project=${vendorBProject.id}`);
  assert.equal(byProject.total, 1);
});

test('故障类型最多返回前 10 个', async () => {
  const manyFaults = Array.from({ length: 12 }, (_, i) => `故障类型${String(i + 1).padStart(2, '0')}`);
  await seedTicket({
    number: 'WO-DEMO-F01',
    sr: 'SR-DEMO-F01',
    reportedAt: new Date('2025-01-10T10:00:00+08:00'),
    faultTypes: manyFaults,
  });
  const res = await ok('tam', 'GET', '/stats?from=2025-01-01&to=2025-01-31');
  assert.equal(res.faults.length, 10);
});
