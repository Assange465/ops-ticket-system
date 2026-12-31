import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, get, ids, insert, newTicket, ok, pool, setup, teardown, upload } from './helper.ts';

const { checkPartReminders, lastReturnDate } = await import('../src/part-returns.ts');
const { config } = await import('../src/config.ts');

before(setup);
after(teardown);
const HOUR = 3600_000, DAY = 24 * HOUR;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const VENDOR = '示例厂商';
let n = 0;

/** 建一张带备件的工单，走到工程师在现场 */
async function onsite(part: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  const sn = `NEW-${++n}`;
  const { id, number } = await newTicket({ parts: [{ name: '电源', ...part }], ...over });
  const p = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${p}`, { status: 'arrived', sn });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: at(HOUR), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/parts/${p}/pick`);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  return { id, number, p, v, sn };
}
const finish = (x: { id: number; v: number; p: number }, part: Record<string, unknown>) =>
  call('l1a', 'POST', `/tickets/${x.id}/visits/${x.v}/finish`, { result: 'fixed', findings: '坏了', actionTaken: '已更换', parts: [{ id: x.p, used: true, badSn: `BAD-${x.p}`, ...part }] });
/** 坏件已经在仓库里 */
async function stored(over: Record<string, unknown> = {}) {
  const x = await onsite({}, over);
  assert.equal((await finish(x, { badTo: 'pending_return' })).status, 200);
  await ok('keeper', 'POST', `/tickets/${x.id}/parts/${x.p}/return`, { to: 'warehouse' });
  return x;
}
const part = async (x: { id: number }) => (await get(x.id)).parts[0];
const notices = async (who: string, like: string) => (await pool.query('select body from notifications where user_id = $1 and body like $2 order by id', [ids[who], `%${like}%`])).rows.map((r) => r.body as string);

// ---------- 领件 ----------

test('库管代为登记时，领件人是上门的工程师，另外记下是谁登记的', async () => {
  const { id } = await newTicket({ parts: [{ name: '风扇' }, { name: '风扇' }, { name: '风扇' }] });
  await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: at(HOUR), engineerId: ids.l1a });
  const [a, b, c] = (await get(id)).parts.map((p: any) => p.id);
  for (const [i, p] of [a, b, c].entries()) await ok('keeper', 'PATCH', `/tickets/${id}/parts/${p}`, { status: 'arrived', sn: `PICK-${i}` });
  await ok('keeper', 'POST', `/tickets/${id}/parts/${a}/pick`, {});
  await ok('keeper', 'POST', `/tickets/${id}/parts/${b}/pick`, { pickedBy: ids.l1b });
  await ok('keeper', 'POST', `/tickets/${id}/parts/${c}/pick`, { pickedByExternal: '外协张工' });
  const parts = (await get(id)).parts;
  assert.deepEqual(parts.map((p: any) => p.pickedByName), ['测试l1a', '测试l1b', '外协张工']);
  assert.deepEqual(parts.map((p: any) => p.pickRecordedBy), [ids.keeper, ids.keeper, ids.keeper]);
  assert.equal((await notices('l1a', '已取走')).length, 1, '领件人会收到通知');
});

test('工程师不能替别人登记；没有 SN、个数不对、重复都不能取件', async () => {
  const { id } = await newTicket({ parts: [{ name: '内存', qty: 2 }] });
  await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: at(HOUR), engineerId: ids.l1a });
  const p = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${p}`, { status: 'arrived' });
  const pick = (body: unknown) => call('l1a', 'POST', `/tickets/${id}/parts/${p}/pick`, body);
  assert.match((await pick({})).body.message, /新件 SN/);
  assert.match((await pick({ sn: 'M-1' })).body.message, /申请了 2 件，填了 1 个/);
  assert.match((await pick({ sn: 'M-1\nm-1' })).body.message, /重复/);
  assert.equal((await pick({ sn: 'M-1\nM-2', pickedBy: ids.l1b })).status, 403);
  assert.equal((await pick({ sn: ' M-1 \r\n\n M-2 ' })).status, 200);
  assert.equal((await get(id)).parts[0].sn, 'M-1\nM-2');
});

test('预计到货过期只提醒一次；改了时间重新提醒；已结单和导入的历史工单不提醒', async () => {
  const make = async (name: string) => {
    const t = await newTicket({ parts: [{ name }] });
    const p = (await get(t.id)).parts[0].id;
    await ok('keeper', 'PATCH', `/tickets/${t.id}/parts/${p}`, { status: 'in_transit', eta: at(-HOUR) });
    return { id: t.id as number, p };
  };
  const live = await make('在途甲');
  const old = await make('在途乙');
  const gone = await make('在途丙');
  await pool.query('update tickets set imported = true where id = $1', [old.id]);
  await pool.query('update tickets set closed_at = now() where id = $1', [gone.id]);
  await Promise.all([checkPartReminders(), checkPartReminders()]);
  await checkPartReminders();
  for (const who of ['keeper', 'tam']) assert.equal((await notices(who, '在途')).length, 1);
  await ok('keeper', 'PATCH', `/tickets/${live.id}/parts/${live.p}`, { eta: at(HOUR) });
  await checkPartReminders();
  assert.equal((await notices('keeper', '在途')).length, 1, '还没到新的时间');
  await checkPartReminders(new Date(Date.now() + 2 * HOUR));
  await checkPartReminders(new Date(Date.now() + 3 * HOUR));
  assert.equal((await notices('keeper', '在途')).length, 2);
});

// ---------- 坏件去向 ----------

test('用了备件必须选坏件去向；以前的 badReturn 仍然可用', async () => {
  const a = await onsite();
  const none = await finish(a, {});
  assert.equal(none.status, 400);
  assert.match(none.body.message, /坏件怎么处理/);
  assert.equal((await part(a)).status, 'picked', '没有保存一半');
  assert.equal((await finish(a, { badReturn: true })).status, 200);
  assert.equal((await part(a)).badStatus, 'pending_return');
  const b = await onsite();
  assert.equal((await finish(b, { badReturn: false })).status, 200);
  assert.equal((await part(b)).badStatus, 'not_required');
});

test('按名称认出硬盘，也可以手工指定', async () => {
  const { id } = await newTicket({ parts: [{ name: '7.68T nvme 盘' }, { name: '硬盘托架', isDisk: false }, { name: '电源' }] });
  await ok('l2', 'POST', `/tickets/${id}/parts`, { name: '闪存卡', isDisk: true, rmaNo: 'RMA-FIND-1' });
  assert.deepEqual((await get(id)).parts.map((p: any) => p.isDisk), [true, false, false, true]);
  assert.equal((await ok('keeper', 'GET', '/parts?q=rma-find-1')).total, 1, '能按 RMA 搜索');
  assert.equal((await ok('tam', 'GET', '/tickets?q=rma-find-1')).total, 1);
});

test('项目规定坏硬盘留在现场：带回要写原因；留下要写明交给谁，并有签收说明或照片', async () => {
  const project = await ok('admin', 'POST', '/projects', { code: 'STAY', name: '坏盘不带走', vendor: VENDOR, country: '新加坡', badDiskStays: true });
  const disk = () => onsite({ name: 'SSD' }, { projectId: project.id });
  const a = await disk();
  assert.equal((await get(a.id)).badDiskStays, true);
  assert.match((await finish(a, { badTo: 'pending_return' })).body.message, /写明原因/);
  assert.equal((await finish(a, { badReturn: true })).status, 400, '旧写法同样要原因');
  assert.match((await finish(a, { badTo: 'left_onsite' })).body.message, /交给了谁/);
  assert.match((await finish(a, { badTo: 'left_onsite', handoverTo: '驻场甲', handoverAt: at(0) })).body.message, /签收/);
  assert.equal((await finish(a, { badTo: 'left_onsite', handoverTo: '驻场甲', handoverAt: at(DAY), handoverNote: '已签收' })).status, 400, '交接时间不能在将来');
  assert.equal((await finish(a, { badTo: 'left_onsite', handoverTo: '驻场甲', handoverAt: at(0), handoverNote: '已签收' })).status, 200);
  assert.equal((await part(a)).handoverTo, '驻场甲');

  const b = await disk();
  assert.equal((await upload('l1a', b.id, `kind=handover&visitId=${b.v}`)).status, 201);
  assert.equal((await finish(b, { badTo: 'left_onsite', handoverTo: '驻场乙', handoverAt: at(0) })).status, 200, '有签收照片就不用写说明');

  const c = await disk();
  assert.equal((await finish(c, { badTo: 'pending_return', reason: '客户同意带走' })).status, 200);
  assert.equal((await part(c)).badToReason, '客户同意带走');

  // 客户后来又让带走
  assert.equal((await call('l1a', 'POST', `/tickets/${a.id}/parts/${a.p}/bad-to`, { badTo: 'pending_return' })).status, 400);
  assert.equal((await call('l1b', 'POST', `/tickets/${a.id}/parts/${a.p}/bad-to`, { badTo: 'pending_return', reason: 'x' })).status, 404, '没去过现场的一线看不到这张工单');
  await ok('l1a', 'POST', `/tickets/${a.id}/parts/${a.p}/bad-to`, { badTo: 'pending_return', reason: '客户要求带走' });
  const p = await part(a);
  assert.deepEqual([p.badStatus, p.handoverTo, p.handoverNote], ['pending_return', null, null]);
  assert.ok(p.waitingSince);
});

test('退回补充后再提交，不用重选去向；入库以后不能再从现场改', async () => {
  const x = await onsite();
  await finish(x, { badTo: 'pending_return' });
  const since = (await part(x)).waitingSince;
  await ok('l2', 'POST', `/tickets/${x.id}/visits/${x.v}/review`, { approve: false, note: '补照片' });
  assert.equal((await finish(x, {})).status, 200);
  assert.deepEqual([(await part(x)).badStatus, (await part(x)).waitingSince], ['pending_return', since], '天数从第一次离场算起');
  await ok('keeper', 'POST', `/tickets/${x.id}/parts/${x.p}/return`, { to: 'warehouse' });
  await ok('l2', 'POST', `/tickets/${x.id}/visits/${x.v}/review`, { approve: false, note: '再补' });
  assert.equal((await finish(x, { badTo: 'not_required' })).status, 409);
});

test('坏件和没用上的新件超过 3 天没交回：提醒库管和工程师，7 天内不重复', async () => {
  const bad = await onsite({ name: '久留坏件' });
  await finish(bad, { badTo: 'pending_return' });
  const good = await onsite({ name: '久留新件' });
  await finish(good, { used: false, badSn: undefined });
  const count = async (who: string) => [(await notices(who, '久留坏件')).length, (await notices(who, '久留新件')).length];
  // 前面的测试也留下了没交回的件，先排除
  await pool.query('update parts set return_alerted_at = $1 where id <> all($2)', [at(30 * DAY), [bad.p, good.p]]);
  const later = (d: number) => checkPartReminders(new Date(Date.now() + d * DAY));
  const before = await count('l1a');
  await later(2);
  assert.deepEqual(await count('l1a'), before);
  await later(3.1); await later(4); await later(9);
  assert.deepEqual(await count('l1a'), [before[0]! + 1, before[1]! + 1]);
  assert.equal((await notices('keeper', '久留坏件」已经 3 天没有交回')).length, 1);
  await later(10.2);
  assert.deepEqual(await count('l1a'), [before[0]! + 2, before[1]! + 2]);
});

// ---------- 归还 ----------

test('坏件从工程师到仓库再到厂商，每一步都分得清', async () => {
  const x = await stored();
  assert.equal((await part(x)).badStatus, 'in_warehouse');
  const row = (r: any) => r.rows.find((p: any) => p.id === x.p);
  assert.ok(!row(await ok('keeper', 'GET', '/parts?tab=return')));
  assert.ok(row(await ok('keeper', 'GET', '/parts?tab=warehouse')).waitingSince);
  assert.equal((await call('keeper', 'POST', `/tickets/${x.id}/parts/${x.p}/return`, { to: 'warehouse' })).status, 409, '不能重复入库');

  const b = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [x.p] });
  assert.match(b.number, /^RT\d{8}-\d\d$/);
  assert.equal((await part(x)).batchNumber, b.number);
  assert.equal((await call('keeper', 'POST', `/tickets/${x.id}/parts/${x.p}/return`, { to: 'vendor' })).status, 409, '在批次里不能单独登记');
  assert.equal((await call('keeper', 'POST', `/tickets/${x.id}/parts/${x.p}/bad-to`, { badTo: 'pending_return', reason: 'x' })).status, 409);
  await ok('keeper', 'POST', `/returns/${b.id}/ship`, { trackingNo: 'EXP-1' });
  assert.equal((await call('keeper', 'POST', `/returns/${b.id}/items`, { partIds: [x.p] })).status, 409, '寄出后不能增减');
  await ok('keeper', 'POST', `/returns/${b.id}/sign`, { signedBy: '厂商仓管' });
  const p = await part(x);
  assert.equal(p.badStatus, 'returned');
  assert.ok(p.returnedAt);
  const h = (await get(x.id)).history[0];
  assert.match(h.note, new RegExp(`${b.number}.*厂商仓管 签收`));
  assert.equal((await call('keeper', 'POST', `/returns/${b.id}/cancel`, { reason: 'x' })).status, 409, '签收后不能取消');
});

test('同一件不能进两个批次，两个人同时加也不行；取消批次后可以重新放', async () => {
  const x = await stored();
  const make = () => call('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [x.p] });
  const r = await Promise.all([make(), make(), make()]);
  assert.deepEqual(r.map((v) => v.status).sort(), [201, 409, 409]);
  await assert.rejects(pool.query(`insert into return_items (batch_id, part_id, kind) select max(id), $1, 'bad' from return_batches where id <> $2`, [x.p, r.find((v) => v.status === 201)!.body.id]), /return_items_live/);
  await ok('keeper', 'POST', `/returns/${r.find((v) => v.status === 201)!.body.id}/cancel`, { reason: '选错了' });
  assert.equal((await part(x)).batchNumber, null);
  assert.equal((await make()).status, 201);
});

test('别的厂商的、没入库的、不存在的都不能放进批次', async () => {
  const other = await ok('admin', 'POST', '/projects', { code: 'OTHER', name: '别家', vendor: '示例厂商丙', country: '新加坡' });
  const x = await stored({ projectId: other.id });
  assert.match((await call('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [x.p] })).body.message, /示例厂商丙/);
  const y = await onsite();
  assert.equal((await call('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [y.p] })).status, 409);
  assert.equal((await call('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [999999] })).status, 404);
  // 厂商改名后，以前的批次跟着改
  const b = await ok('keeper', 'POST', '/returns', { vendor: '示例厂商丙', partIds: [x.p] });
  const v = (await ok('admin', 'GET', '/vendors')).rows.find((r: any) => r.name === '示例厂商丙');
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { name: '示例厂商丁' });
  assert.equal((await ok('keeper', 'GET', `/returns/${b.id}`)).vendor, '示例厂商丁');
});

test('厂商只收一部分：没收的回到待还，原因写进工单；结单后照样能做', async () => {
  const [a, b] = [await stored(), await stored()];
  await pool.query('update tickets set closed_at = now(), status = $2 where id = any($1)', [[a.id, b.id], 'closed']);
  const batch = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [a.p, b.p] });
  const items = (await ok('keeper', 'GET', `/returns/${batch.id}`)).items;
  const miss = items.find((i: any) => i.id === b.p).itemId;
  assert.equal((await call('keeper', 'POST', `/returns/${batch.id}/sign`, { signedBy: '甲', missing: items.map((i: any) => ({ itemId: i.itemId, reason: '没收' })) })).status, 400, '一件都没收要取消批次');
  assert.deepEqual(await ok('keeper', 'POST', `/returns/${batch.id}/sign`, { signedBy: '甲', missing: [{ itemId: miss, reason: '标签不清' }] }), { returned: 1, missing: 1 });
  assert.equal((await part(a)).badStatus, 'returned');
  assert.equal((await part(b)).badStatus, 'in_warehouse');
  const t = await get(b.id);
  assert.match(t.history[0].note, /没有收：标签不清/);
  assert.equal(t.status, 'closed');
  assert.ok((await ok('keeper', 'GET', `/returns/waiting?vendor=${encodeURIComponent(VENDOR)}`)).rows.some((r: any) => r.id === b.p));
  assert.equal((await call('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [b.p] })).status, 201);
});

test('签收中途出错，整批都不变', async () => {
  const [a, b] = [await stored(), await stored()];
  const batch = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [a.p, b.p] });
  await pool.query(`create function boom() returns trigger language plpgsql as $$ begin if new.ticket_id = ${b.id} then raise exception '测试用的错误'; end if; return new; end $$`);
  await pool.query('create trigger boom before insert on audit_log for each row execute function boom()');
  try { assert.equal((await call('keeper', 'POST', `/returns/${batch.id}/sign`, { signedBy: '甲' })).status, 500); }
  finally { await pool.query('drop trigger boom on audit_log'); await pool.query('drop function boom'); }
  assert.equal((await part(a)).badStatus, 'in_warehouse');
  assert.equal((await ok('keeper', 'GET', `/returns/${batch.id}`)).status, 'draft');
  await ok('keeper', 'POST', `/returns/${batch.id}/sign`, { signedBy: '甲' });
});

test('500 件一次签收在 5 秒内完成；两个有相同工单的批次同时签收不会卡住', async () => {
  const base = await stored();
  const tickets = (await pool.query(`insert into tickets (number, sr, project_id, site_id, title, reported_at) select 'BULK-' || g, 'BULK-SR-' || g, $1, $2, '批量', now() from generate_series(1, 500) g returning id`, [ids.project, ids.freeSite])).rows.map((r) => r.id);
  const make = async () => (await pool.query(`insert into parts (ticket_id, name, status, bad_sn, bad_status, waiting_since) select id, '电源', 'used', 'BULK-' || id, 'in_warehouse', now() - interval '40 days' from unnest($1::int[]) id returning id`, [tickets])).rows.map((r) => r.id);
  const [p1, p2] = [await make(), await make()];
  assert.equal((await call('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [...p1, base.p] })).status, 400, '最多 500 件');
  const b1 = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: p1 });
  const b2 = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: p2.reverse() });
  const start = Date.now();
  const r = await Promise.all([b1, b2].map((b) => ok('keeper', 'POST', `/returns/${b.id}/sign`, { signedBy: '甲' })));
  assert.ok(Date.now() - start < 5000, `用了 ${Date.now() - start} 毫秒`);
  assert.deepEqual(r.map((x) => x.returned), [500, 500]);
  assert.equal((await pool.query(`select count(*)::int n from audit_log where ticket_id = any($1) and action = '返还厂商'`, [tickets])).rows[0].n, 1000);
  assert.equal((await pool.query('select min(version) v from tickets where id = any($1)', [tickets])).rows[0].v, 3);
});

test('没用上的新件：自有库存的放回在库；厂商发来的进批次还厂商，不会变回在库', async () => {
  const take = async (sn: string, rmaNo?: string) => {
    const item = await ok('keeper', 'POST', '/stock', { name: '主板', pn: 'B1', sn, warehouse: '示例仓' });
    const { id } = await newTicket({ parts: [{ name: '主板', rmaNo }] });
    const p = (await get(id)).parts[0].id;
    await ok('keeper', 'PATCH', `/tickets/${id}/parts/${p}`, { stockItemId: item.id });
    const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: at(HOUR), engineerId: ids.l1a })).id;
    assert.equal((await call('l1a', 'POST', `/tickets/${id}/parts/${p}/pick`, { sn: '别的件' })).status, 400, '和分配的库存不一致');
    await ok('l1a', 'POST', `/tickets/${id}/parts/${p}/pick`, { sn });
    await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
    assert.equal((await finish({ id, v, p }, { used: false, badSn: undefined })).status, 200);
    return { id, p, stock: async () => (await pool.query('select status from stock_items where id = $1', [item.id])).rows[0].status };
  };
  const own = await take('OWN-1', 'RMA-1');
  await ok('keeper', 'POST', `/tickets/${own.id}/parts/${own.p}/return`, {});
  assert.equal(await own.stock(), 'in_stock');

  const theirs = await take('OWN-2');
  await ok('keeper', 'POST', `/tickets/${theirs.id}/parts/${theirs.p}/return`, { to: 'vendor' });
  assert.equal(await theirs.stock(), 'out');
  const b = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [theirs.p] });
  assert.equal((await ok('keeper', 'GET', `/returns/${b.id}`)).items[0].kind, 'good');
  await ok('keeper', 'POST', `/returns/${b.id}/sign`, { signedBy: '甲' });
  assert.equal(await theirs.stock(), 'out');
  assert.ok((await part(theirs)).vendorReturnedAt);

  // 没有关联库存、有 RMA 的，默认还给厂商
  const x = await onsite({ rmaNo: 'RMA-2' });
  await finish(x, { used: false, badSn: undefined });
  await ok('keeper', 'POST', `/tickets/${x.id}/parts/${x.p}/return`, {});
  assert.equal((await part(x)).returnTo, 'vendor');
});

test('扫 SN 找坏件：找到唯一的、同一个 SN 有多条、已经入库、没有登记过', async () => {
  const a = await onsite(), b = await onsite();
  await finish(a, { badSn: 'SCAN-1\nSCAN-2', badTo: 'pending_return' });
  await finish(b, { badSn: 'scan-2', badTo: 'pending_return' });
  const scan = async (sn: string) => { const r = await ok('keeper', 'GET', `/parts/by-sn?sn=${sn}`); return [r.rows.map((x: any) => x.id).sort(), r.done.length]; };
  assert.deepEqual(await scan('scan-1'), [[a.p], 0]);
  assert.deepEqual(await scan('SCAN-2'), [[a.p, b.p].sort(), 0]);
  await ok('keeper', 'POST', `/tickets/${a.id}/parts/${a.p}/return`, { to: 'warehouse' });
  assert.deepEqual(await scan('SCAN-1'), [[], 1]);
  assert.deepEqual(await scan('SCAN'), [[], 0], '要完全一致');
});

test('清单导出 CSV，签收单可以上传和查看', async () => {
  const x = await stored();
  const b = await ok('keeper', 'POST', '/returns', { vendor: VENDOR, partIds: [x.p], plannedOn: '2027-01-15' });
  const csv = (await call('keeper', 'GET', `/returns/${b.id}/export`)).body as string;
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0]!.startsWith('\uFEFF序号,工单号'));
  assert.ok(lines[1]!.includes(`${x.number},`) && lines[1]!.includes(`BAD-${x.p}`) && lines[1]!.includes('坏件'));
  assert.equal((await call('keeper', 'GET', `/returns/${b.id}/receipt`)).status, 404);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const body = Buffer.concat([Buffer.from('--B\r\nContent-Disposition: form-data; name="file"; filename="签收单.png"\r\nContent-Type: image/png\r\n\r\n'), png, Buffer.from('\r\n--B--\r\n')]);
  assert.equal((await call('keeper', 'POST', `/returns/${b.id}/receipt`, body, { 'content-type': 'multipart/form-data; boundary=B' })).status, 200);
  const got = await call('keeper', 'GET', `/returns/${b.id}/receipt`);
  assert.deepEqual([got.status, got.headers['content-type']], [200, 'image/png']);
});

test('导出再导入后，坏件状态和多行 SN 没有变化', async () => {
  const x = await stored({ sr: 'SR-RT-ROUND' });
  await pool.query(`update parts set qty = 2, sn = E'R-1\\nR-2' where id = $1`, [x.p]);
  await pool.query('update tickets set imported = true, imported_version = version where id = $1', [x.id]);
  const read = async () => (await pool.query('select status, sn, bad_sn, bad_status, waiting_since from parts where ticket_id = $1', [x.id])).rows;
  const before = await read();
  const csv = (await call('admin', 'GET', '/export?q=SR-RT-ROUND')).body as string;
  assert.ok(csv.includes('SR-RT-ROUND'));
  const body = Buffer.from(`--B\r\nContent-Disposition: form-data; name="options"\r\n\r\n{"update":true}\r\n--B\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${csv.replace('坏了', '坏了，已复核')}\r\n--B--\r\n`);
  const r = await call('admin', 'POST', '/import?mode=commit', body, { 'content-type': 'multipart/form-data; boundary=B' });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.deepEqual(r.body.updated?.map((u: any) => u.sr), ['SR-RT-ROUND'], JSON.stringify(r.body));
  assert.deepEqual(await read(), before);
});

// ---------- 按月提醒 ----------

test('返还日 09:00 提醒一次；那天没开机，恢复后补发；刚设置时不补以前的', async () => {
  const tz = config.timezone;
  config.timezone = 'Asia/Shanghai';
  try {
    assert.equal(lastReturnDate(5, new Date('2027-03-05T00:59:00Z')), '2027-02-05');
    assert.equal(lastReturnDate(5, new Date('2027-03-05T01:00:00Z')), '2027-03-05');
    const v = await ok('admin', 'POST', '/vendors', { name: '按月返还厂商', returnDay: 5 });
    const project = await ok('admin', 'POST', '/projects', { code: 'MONTH', name: '按月', vendor: '按月返还厂商', country: '新加坡' });
    await stored({ projectId: project.id });
    const count = async () => (await notices('keeper', '按月返还厂商 的返还日')).length;
    await checkPartReminders();
    assert.equal(await count(), 0);
    const reset = (d: string) => pool.query('update vendors set return_reminded = $2 where id = $1', [v.id, d]);
    await reset('2027-02-05');
    await checkPartReminders(new Date('2027-03-05T00:59:00Z'));
    assert.equal(await count(), 0);
    await Promise.all([checkPartReminders(new Date('2027-03-05T01:00:00Z')), checkPartReminders(new Date('2027-03-05T01:00:00Z'))]);
    await checkPartReminders(new Date('2027-03-20T01:00:00Z'));
    assert.equal(await count(), 1);
    assert.match((await notices('keeper', '按月返还厂商 的返还日'))[0]!, /1 件待还/);
    await checkPartReminders(new Date('2027-04-08T12:00:00Z'));
    assert.equal(await count(), 2, '5 号没开机，8 号补发');
    assert.equal((await call('admin', 'PATCH', `/vendors/${v.id}`, { returnDay: 29 })).status, 400);
    await ok('admin', 'PATCH', `/vendors/${v.id}`, { returnDay: null });
    assert.equal((await ok('admin', 'GET', '/vendors')).rows.find((r: any) => r.id === v.id).returnDay, null);
  } finally { config.timezone = tz; }
});

test('只有库管和管理员能处理返还', async () => {
  const x = await stored();
  for (const who of ['tam', 'l2', 'l1a']) {
    for (const [m, u, b] of [
      ['GET', '/returns'], ['GET', `/returns/waiting?vendor=${encodeURIComponent(VENDOR)}`], ['GET', '/returns/1'], ['GET', '/returns/1/export'], ['GET', '/returns/1/receipt'], ['GET', '/parts/by-sn?sn=a'],
      ['POST', '/returns', { vendor: VENDOR, partIds: [x.p] }], ['PATCH', '/returns/1', {}], ['POST', '/returns/1/items', { partIds: [x.p] }], ['DELETE', '/returns/1/items/1'],
      ['POST', '/returns/1/ship', {}], ['POST', '/returns/1/sign', { signedBy: 'a' }], ['POST', '/returns/1/cancel', { reason: 'a' }], ['POST', '/returns/1/receipt', {}],
      ['POST', `/tickets/${x.id}/parts/${x.p}/return`, { to: 'vendor' }],
    ] as const) assert.equal((await call(who, m, u, b)).status, 403, `${who} ${m} ${u}`);
  }
  assert.ok(insert);
});
