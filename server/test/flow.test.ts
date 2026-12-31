import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { app, call, get, ids, newTicket, ok, pool, setup, teardown, upload } from './helper.ts';

before(setup);
after(teardown);
const later = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

test('完整流程：备件 → 驻场 → 上门 → 二次上门 → 审核 → 客户关单 → 结单', async () => {
  const { id } = await newTicket({ siteId: ids.site, parts: [{ name: '硬盘', pn: 'HD-1' }] });
  let t = await get(id);
  assert.equal(t.status, 'waiting_parts');
  const part = t.parts[0].id;

  const v1 = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(2), engineerId: ids.l1a, workerCount: 2 })).id;
  assert.equal((await get(id)).status, 'waiting_parts');
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'in_transit', eta: later(1) });
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived', sn: 'NEW-1' });
  assert.equal((await get(id)).status, 'waiting_onsite');
  await ok('tam', 'PATCH', `/tickets/${id}/visits/${v1}`, { onsiteConfirmed: true });
  assert.equal((await get(id)).status, 'scheduled');

  await ok('l1a', 'POST', `/tickets/${id}/parts/${part}/pick`);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v1}/arrive`, {});
  t = await get(id);
  assert.equal(t.status, 'in_progress');
  assert.ok(Math.abs(new Date(t.visits[0].arrivedAt).getTime() - Date.now()) < 5000, '到场时间是实际时间，不是预约时间');

  // 第一次没修好：上一次的记录保留，新开一次上门
  assert.equal((await call('l1a', 'POST', `/tickets/${id}/visits/${v1}/finish`, { result: 'revisit', findings: '背板也坏了' })).status, 400);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v1}/finish`, { result: 'revisit', findings: '背板也坏了', nextPlan: '换背板' });
  assert.equal((await get(id)).status, 'waiting_revisit');
  assert.equal((await call('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(24), engineerId: ids.l1b })).status, 400, '再次上门必须写原因');
  const v2 = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(24), engineerId: ids.l1b, onsiteConfirmed: true, reason: '换背板' })).id;
  t = await get(id);
  assert.equal(t.visits.length, 2);
  assert.equal(t.visits[0].engineerId, ids.l1a);
  assert.ok(t.visits[0].leftAt);

  await ok('l1b', 'POST', `/tickets/${id}/visits/${v2}/arrive`, {});
  assert.equal((await call('l1b', 'POST', `/tickets/${id}/visits/${v2}/finish`, { result: 'fixed', findings: '背板', actionTaken: '已更换' })).status, 400, '取走的备件必须登记使用情况');
  await ok('l1b', 'POST', `/tickets/${id}/visits/${v2}/finish`, { result: 'fixed', findings: '背板', actionTaken: '已更换', parts: [{ id: part, used: true, badSn: 'OLD-1', badTo: 'pending_return' }] });
  assert.equal((await get(id)).status, 'pending_review');

  // 审核：没有照片时必须写说明；退回后可以重新提交，离场时间不变
  const bad = await call('l2', 'POST', `/tickets/${id}/visits/${v2}/review`, { approve: true });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.details.failed, ['现场照片']);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v2}/review`, { approve: false, note: '补照片' });
  t = await get(id);
  assert.equal(t.status, 'rework');
  const left = t.visits[1].leftAt;
  assert.equal((await upload('l1b', id, `kind=onsite&visitId=${v2}`)).status, 201);
  await ok('l1b', 'POST', `/tickets/${id}/visits/${v2}/finish`, { result: 'fixed', findings: '背板', actionTaken: '已更换背板' });
  assert.equal((await get(id)).visits[1].leftAt, left);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v2}/review`, { approve: true });
  await ok('l2', 'POST', `/tickets/${id}/visits/${v1}/review`, { approve: true, note: '首次未拍照' });

  // 客户没有全部关单时不能直接结单
  t = await get(id);
  assert.equal(t.status, 'waiting_customer');
  assert.deepEqual(t.closures.map((c: any) => c.platform), ['平台甲', '平台乙']);
  await ok('tam', 'POST', `/tickets/${id}/closures/${t.closures[0].id}`, { closed: true });
  const blocked = await call('tam', 'POST', `/tickets/${id}/close`, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'blocked');
  await ok('tam', 'POST', `/tickets/${id}/closures/${t.closures[1].id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${id}/close`, {});
  t = await get(id);
  assert.equal(t.status, 'closed');
  assert.equal(t.slaState, 'met');
  assert.ok(t.steps.every((s: any) => ['done', 'skipped'].includes(s.state)));

  // 结单后仍可登记坏件归还；其他修改被拒绝
  await ok('keeper', 'POST', `/tickets/${id}/parts/${part}/return`, {});
  assert.equal((await get(id)).parts[0].badStatus, 'returned');
  assert.equal((await call('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1) })).status, 409);
  assert.ok((await get(id)).history.every((h: any) => h.userName), '每条历史都有操作人');
});

test('没派人的工单不能结单', async () => {
  const { id } = await newTicket();
  const r = await call('tam', 'POST', `/tickets/${id}/close`, {});
  assert.equal(r.status, 409);
  assert.equal(r.body.details.blockers[0].code, 'not_requested');
});

test('改约不会改变报修时间和 SLA，并保留记录、作废驻场确认', async () => {
  const { id } = await newTicket({ siteId: ids.site });
  const first = await get(id);
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(2), engineerId: ids.l1a, onsiteConfirmed: true })).id;
  await ok('tam', 'PATCH', `/tickets/${id}/visits/${v}`, { scheduledAt: later(72), changeNote: '客户要求改期' });
  const t = await get(id);
  assert.equal(t.reportedAt, first.reportedAt);
  assert.equal(t.slaDueAt, first.slaDueAt);
  assert.equal(t.visits[0].onsiteConfirmed, false);
  const h = t.history.find((x: any) => x.note === '客户要求改期');
  assert.ok(h.changes.some((c: any) => c.field === '第 1 次上门.scheduledAt' && c.from && c.to));
});

test('超时工单必须写超时原因，且记为未达成', async () => {
  const { id } = await newTicket({ reportedAt: new Date(Date.now() - 30 * 86400_000).toISOString() });
  await ok('l2', 'POST', `/tickets/${id}/resolve-remote`, { resolution: '重启恢复' });
  for (const c of (await get(id)).closures) await ok('tam', 'POST', `/tickets/${id}/closures/${c.id}`, { closed: true });
  assert.equal((await call('tam', 'POST', `/tickets/${id}/close`, {})).status, 409);
  await ok('tam', 'POST', `/tickets/${id}/close`, { overtimeCategory: '疑难工单' });
  assert.equal((await get(id)).slaState, 'missed');
  await ok('tam', 'POST', `/tickets/${id}/reopen`, { reason: '客户反馈复发' });
  const t = await get(id);
  assert.equal(t.status, 'new');
  assert.equal(t.closedAt, null);
});

test('同时编辑：不同字段都保留，同一字段提示冲突', async () => {
  const { id } = await newTicket();
  const { version } = await get(id);
  await Promise.all([
    ok('l2', 'PATCH', `/tickets/${id}`, { version, patch: { description: '新描述' } }),
    ok('tam', 'PATCH', `/tickets/${id}`, { version, patch: { highRisk: true } }),
  ]);
  const t = await get(id);
  assert.equal(t.description, '新描述');
  assert.equal(t.highRisk, true);
  const r = await call('l2', 'PATCH', `/tickets/${id}`, { version, patch: { description: '另一个描述' } });
  assert.equal(r.status, 409);
  assert.equal(r.body.details.fields[0].current, '新描述');
  assert.equal((await get(id)).description, '新描述');
});

test('20 人同时建单和写记录，单号不重复，记录不丢失', async () => {
  const made = await Promise.all(Array.from({ length: 20 }, () => newTicket()));
  assert.equal(new Set(made.map((m) => m.number)).size, 20);
  const id = made[0].id;
  await Promise.all(Array.from({ length: 20 }, (_, i) => ok(i % 2 ? 'tam' : 'keeper', 'POST', `/tickets/${id}/comments`, { body: `记录 ${i}` })));
  const t = await get(id);
  assert.equal(t.comments.length, 20);
  assert.ok(t.comments.every((c: any) => c.userName));
});

test('同一个 SR 不能重复建单，返回原工单；取消后可以重建', async () => {
  const a = await newTicket({ sr: 'SR-DUP-1' });
  const results = await Promise.all([1, 2, 3].map(() => call('tam', 'POST', '/tickets', { sr: ' sr-dup-1 ', projectId: ids.project, siteId: ids.site, description: 'x', reportedAt: later(-1) })));
  for (const r of results) { assert.equal(r.status, 409); assert.equal(r.body.details.ticket.id, a.id); }
  await ok('tam', 'POST', `/tickets/${a.id}/cancel`, { reason: '建错了' });
  assert.notEqual((await newTicket({ sr: 'SR-DUP-1' })).id, a.id);
});

test('两人同时抢同一件库存，只有一人成功；取消申请后库存放回', async () => {
  const item = await ok('keeper', 'POST', '/stock', { name: '内存', pn: 'M1', sn: 'STK-1', warehouse: '示例仓' });
  const [a, b] = await Promise.all([newTicket({ parts: [{ name: '内存' }] }), newTicket({ parts: [{ name: '内存' }] })]);
  const pa = (await get(a.id)).parts[0].id, pb = (await get(b.id)).parts[0].id;
  const r = await Promise.all([call('keeper', 'PATCH', `/tickets/${a.id}/parts/${pa}`, { stockItemId: item.id }), call('admin', 'PATCH', `/tickets/${b.id}/parts/${pb}`, { stockItemId: item.id })]);
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
  const [win, part] = r[0].status === 200 ? [a.id, pa] : [b.id, pb];
  await ok('keeper', 'PATCH', `/tickets/${win}/parts/${part}`, { status: 'cancelled' });
  assert.equal((await pool.query('select status from stock_items where id = $1', [item.id])).rows[0].status, 'in_stock');
});

test('取消工单：没领走的库存放回，厂商发来的和领走的由库管退回，在途的提醒库管', async () => {
  const stock = (sn: string) => ok('keeper', 'POST', '/stock', { name: '电源', pn: 'C1', sn, warehouse: '示例仓' }).then((r) => r.id as number);
  const [kept, taken] = [await stock('CXL-1'), await stock('CXL-2')];
  const { id } = await newTicket({ parts: ['没领走', '领走了', '厂商发来', '在途', '直接送机房', '待确认'].map((name) => ({ name })) });
  const part = async (name: string) => (await get(id)).parts.find((p: any) => p.name === name);
  const patch = async (name: string, body: object) => ok('keeper', 'PATCH', `/tickets/${id}/parts/${(await part(name)).id}`, body);
  await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a });
  await patch('没领走', { stockItemId: kept }); await patch('领走了', { stockItemId: taken });
  await patch('厂商发来', { status: 'arrived', sn: 'VND-1', rmaNo: 'RMA-1' });
  await patch('在途', { status: 'in_transit' }); await patch('直接送机房', { status: 'in_transit', deliverTo: 'site' });
  await ok('l1a', 'POST', `/tickets/${id}/parts/${(await part('领走了')).id}/pick`, {});
  await ok('tam', 'POST', `/tickets/${id}/cancel`, { reason: '客户撤单' });
  const states = Object.fromEntries((await get(id)).parts.map((p: any) => [p.name, p.status]));
  assert.deepEqual(states, { 没领走: 'cancelled', 领走了: 'unused', 厂商发来: 'unused', 在途: 'cancelled', 直接送机房: 'cancelled', 待确认: 'cancelled' });
  const status = async (x: number) => (await pool.query('select status from stock_items where id = $1', [x])).rows[0].status;
  assert.deepEqual([await status(kept), await status(taken)], ['in_stock', 'out']);
  const again = await newTicket({ parts: [{ name: '电源' }] });
  await ok('keeper', 'PATCH', `/tickets/${again.id}/parts/${(await get(again.id)).parts[0].id}`, { stockItemId: kept });
  const told = async (who: string) => (await pool.query('select body from notifications where user_id = $1 and ticket_id = $2 and body like $3 order by id', [ids[who], id, '%已取消，%'])).rows.map((r) => r.body.replace(/^\S+ /, ''));
  assert.deepEqual(await told('keeper'), ['已取消，备件「在途」、「直接送机房」还在路上，请联系发货方', '已取消，备件「领走了」、「厂商发来」没有用上，请登记退回']);
  assert.deepEqual(await told('l1a'), ['已取消，请把领走的备件「领走了」交回仓库']);
  // 库管的待办里有这两件，登记以后就没有了
  const todo = async () => (await ok('keeper', 'GET', '/todo')).rows.filter((r: any) => r.ticketId === id).flatMap((r: any) => r.items.map((i: any) => i.kind));
  assert.deepEqual(await todo(), ['part_return', 'part_return']);
  await ok('keeper', 'POST', `/tickets/${id}/parts/${(await part('领走了')).id}/return`, { to: 'warehouse' });
  await ok('keeper', 'POST', `/tickets/${id}/parts/${(await part('厂商发来')).id}/return`, { to: 'vendor' });
  assert.equal(await status(taken), 'in_stock');
  assert.deepEqual(await todo(), []);
});

test('修好后没有登记使用情况的备件：不能结单，库管登记退回后可以；远程解决时自动放回', async () => {
  const item = (await ok('keeper', 'POST', '/stock', { name: '风扇', pn: 'F1', sn: 'CLS-1', warehouse: '示例仓' })).id;
  const { id } = await newTicket({ parts: [{ name: '风扇' }] });
  const p = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${p}`, { stockItemId: item });
  assert.equal((await call('keeper', 'POST', `/tickets/${id}/parts/${p}/return`, { to: 'warehouse' })).status, 409, '没有结单时要走正常流程');
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: 'x', actionTaken: '重启后恢复' });
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true, note: '没有照片' });
  for (const c of (await get(id)).closures) await ok('tam', 'POST', `/tickets/${id}/closures/${c.id}`, { closed: true });
  const wait = await call('tam', 'POST', `/tickets/${id}/close`, {});
  assert.deepEqual([wait.status, wait.body.details.blockers.map((b: any) => b.code)], [409, ['parts']], '备件没有登记完也不能结单');
  await ok('keeper', 'POST', `/tickets/${id}/parts/${p}/return`, { to: 'warehouse' });
  await ok('tam', 'POST', `/tickets/${id}/close`, {});
  assert.equal((await pool.query('select status from stock_items where id = $1', [item])).rows[0].status, 'in_stock');
  assert.equal((await get(id)).parts[0].status, 'unused');

  // 远程解决时没有人去现场，分配了还没领的直接放回库存，不会卡住结单
  const far = await newTicket({ parts: [{ name: '风扇' }] });
  await ok('keeper', 'PATCH', `/tickets/${far.id}/parts/${(await get(far.id)).parts[0].id}`, { stockItemId: item });
  await ok('l2', 'POST', `/tickets/${far.id}/resolve-remote`, { resolution: '重启后恢复' });
  assert.equal((await pool.query('select status from stock_items where id = $1', [item])).rows[0].status, 'in_stock');
  for (const c of (await get(far.id)).closures) await ok('tam', 'POST', `/tickets/${far.id}/closures/${c.id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${far.id}/close`, {});
});

test('以前取消时卡住的库存，升级后放回', async () => {
  const item = (await ok('keeper', 'POST', '/stock', { name: '网卡', pn: 'N1', sn: 'OLD-1', warehouse: '示例仓' })).id;
  const { id } = await newTicket({ parts: [{ name: '网卡' }, { name: '厂商发来' }] });
  await pool.query(`update stock_items set status = 'reserved' where id = $1`, [item]);
  await pool.query(`update parts set status = 'arrived', stock_item_id = case when name = '网卡' then $2::int end where ticket_id = $1`, [id, item]);
  await pool.query('update tickets set cancelled_at = now() where id = $1', [id]);
  const open = await newTicket({ parts: [{ name: '网卡' }] });
  await pool.query(await readFile(new URL('../migrations/021_release_cancelled_parts.sql', import.meta.url), 'utf8'));
  assert.equal((await pool.query('select status from stock_items where id = $1', [item])).rows[0].status, 'in_stock');
  assert.deepEqual((await get(id)).parts.map((p: any) => p.status), ['cancelled', 'unused']);
  assert.equal((await get(open.id)).parts[0].status, 'requested');
});

test('送到机房的在途备件不挡住上门', async () => {
  const { id } = await newTicket({ parts: [{ name: '风扇' }] });
  await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a });
  const p = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${p}`, { status: 'in_transit', deliverTo: 'site' });
  assert.equal((await get(id)).status, 'scheduled');
  await ok('l1a', 'POST', `/tickets/${id}/parts/${p}/pick`, { sn: 'SITE-1' });
});

test('日程按预约日期排，不按报修日期', async () => {
  const { id } = await newTicket({ reportedAt: new Date(Date.now() - 12 * 86400_000).toISOString() });
  await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: '2027-03-04T01:00:00Z', engineerId: ids.l1a });
  const on = async (d: string) => (await ok('tam', 'GET', `/schedule?date=${d}`)).rows.filter((r: any) => r.ticketId === id).length;
  assert.equal(await on('2027-03-04'), 1);
  assert.equal(await on('2027-03-03'), 0);
});

test('SLA 预警由服务器发出，每个级别只提醒一次', async () => {
  const { checkSla } = await import('../src/jobs.ts');
  const { id } = await newTicket({ reportedAt: new Date(Date.now() - 20 * 86400_000).toISOString() });
  const count = async () => (await pool.query(`select count(*)::int n from notifications where ticket_id = $1 and body like '%超过 SLA%'`, [id])).rows[0].n;
  await Promise.all([checkSla(), checkSla()]);
  await checkSla();
  assert.equal(await count(), 1);
});

test('所有列表接口都能正常返回', async () => {
  for (const u of ['/tickets?q=测试&status=new,closed&sla=met,overdue&open=1&mine=1&stuck=1&from=2026-01-01&to=2027-12-31&vendor=x&project=1&site=1&sort=due', '/workbench', '/workbench?mine=1', '/my-visits', '/reviews', '/daily-report?date=2026-12-31', '/parts?tab=return&q=a', '/stock?status=in_stock', '/people?date=2026-12-31', '/catalog', '/users', '/holidays', '/notifications', '/me', '/health']) await ok('admin', 'GET', u);
  assert.ok(app);
});
