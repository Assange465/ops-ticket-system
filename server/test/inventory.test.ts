import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { call, ids, newTicket, ok, pool, setup, teardown } from './helper.ts';

const { config } = await import('../src/config.ts');
const { syncInventory } = await import('../src/inventory.ts');

// 模拟的库管系统，只实现对接用到的接口。真实的 InvenTree 由 inventory-live.ts 在 CI 里测试
const fake = { up: true, stock: [] as any[], parts: [] as any[], locations: [] as any[], categories: [] as any[], log: [] as string[] };
const OUT = 1, RESERVED = 110;
const item = (x: any) => {
  const l = fake.locations.find((v) => v.pk === x.location);
  return { ...x, location_detail: l ?? null, in_stock: [10, 50, 55].includes(x.status) && l !== undefined && !l.exclude_from_stock };
};
const setStatus = (x: any, key: number) => { x.status_custom_key = key; x.status = key === RESERVED ? 10 : key; };
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const send = (code: number, data: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (!fake.up) return send(502, {});
  if (req.headers.authorization !== 'Token test-token') return send(401, { detail: '令牌无效。' });
  const url = new URL(req.url!, 'http://x');
  const path = url.pathname.replace('/api/', '');
  const q = url.searchParams;
  const body = raw ? JSON.parse(raw) : {};
  const list = (rows: any[]) => { const o = Number(q.get('offset') ?? 0); return send(200, { count: rows.length, results: rows.slice(o, o + Number(q.get('limit'))) }); };
  const add = (rows: any[], x: any) => { const row = { pk: rows.length + 1, ...x }; rows.push(row); return row; };
  if (req.method === 'GET') {
    if (path === 'generic/status/custom/') return list([{ name: 'TICKET_RESERVED', reference_status: 'StockStatus', key: RESERVED }]);
    if (path === 'stock/location/') return list(fake.locations.filter((l) => l.name === q.get('name')));
    if (path === 'part/category/') return list(fake.categories.filter((l) => l.name === q.get('name')));
    if (path === 'part/') return list(fake.parts.filter((p) => !q.has('IPN') || p.IPN === q.get('IPN')).map((p) => ({ ...p,
      category_name: fake.categories.find((c) => c.pk === p.category)?.name ?? null, total_in_stock: fake.stock.filter((x) => x.part === p.pk && item(x).in_stock).length })));
    if (path === 'stock/') return list(fake.stock.map(item));
  }
  if (path === 'part/category/') return send(201, add(fake.categories, body));
  if (path === 'stock/location/') return send(201, add(fake.locations, { parent: null, pathstring: body.name, ...body }));
  if (path === 'part/') return send(201, add(fake.parts, { active: true, minimum_stock: 0, ...body }));
  if (path === 'barcode/link/') {
    if (fake.stock.some((x) => x.barcode_hash === body.barcode)) return send(400, { error: '条码已被使用' });
    fake.stock.find((x) => x.pk === body.stockitem).barcode_hash = body.barcode;
    return send(200, {});
  }
  if (path === 'stock/') {
    if (fake.stock.some((x) => x.serial === body.serial_numbers)) return send(400, { serial_numbers: ['序列号已存在'] });
    return send(201, [add(fake.stock, { part: body.part, location: body.location, quantity: 1, serial: body.serial_numbers, status: 10, status_custom_key: 10, allocated: 0, expired: false, barcode_hash: '' })]);
  }
  const targets = (body.items as any[]).map((i) => fake.stock.find((x) => x.pk === (i.pk ?? i)));
  if (targets.includes(undefined)) return send(400, { items: { 0: { pk: ['对象不存在。'] } } });
  if (path === 'stock/change_status/') { for (const x of targets) setStatus(x, body.status); fake.log.push(body.note); return send(201, body); }
  if (path === 'stock/transfer/') { targets.forEach((x, i) => { x.location = body.location; setStatus(x, body.items[i].status); }); fake.log.push(body.notes); return send(201, body); }
  return send(404, {});
});

const row = async (sn: string) => (await pool.query('select * from stock_items where sn = $1', [sn])).rows[0];
const remote = (sn: string) => fake.stock.find((x) => x.serial === sn);
const notices = async () => (await pool.query('select body from notifications where user_id = $1 order by id', [ids.keeper])).rows.map((r) => r.body as string);
const status = () => ok('keeper', 'GET', '/inventory');
async function allocated(sn: string) {
  const t = await newTicket({ parts: [{ name: '硬盘', pn: 'D1' }] });
  const p = (await ok('keeper', 'GET', `/tickets/${t.id}`)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${t.id}/parts/${p}`, { stockItemId: (await row(sn)).id });
  return { t, p };
}

before(async () => {
  await setup();
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  fake.locations.push({ pk: OUT, name: '工单领用', pathstring: '工单领用', parent: null, exclude_from_stock: true });
  for (const n of [1, 2, 3, 4]) await ok('keeper', 'POST', '/stock', { name: '硬盘', pn: 'D1', sn: `INV-${n}`, warehouse: '示例仓', category: '存储' });
  config.inventoryUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.inventoryToken = 'test-token';
});
after(async () => { server.close(); await teardown(); });

test('第一次接入：原有库存搬进库管系统，重复同步不会多建', async () => {
  await syncInventory();
  await syncInventory();
  assert.deepEqual([fake.stock.length, fake.parts.length, fake.locations.length, fake.categories.length], [4, 1, 2, 1]);
  assert.equal((await row('INV-1')).synced_status, 'in_stock');
  assert.equal((await status()).error, null);
});

test('SN 登记成条码，扫 SN 能找到；库管自己关联过的条码不覆盖', async () => {
  assert.equal(remote('INV-1').barcode_hash, 'INV-1');
  remote('INV-2').barcode_hash = '原包装条码';
  await syncInventory();
  assert.equal(remote('INV-2').barcode_hash, '原包装条码');
});

test('接入后不能在工单系统里改库存，只有库管能看同步情况', async () => {
  const id = (await row('INV-1')).id;
  for (const [m, u, b] of [['POST', '/stock', { name: 'a', pn: 'a', sn: 'a', warehouse: 'a' }], ['PATCH', `/stock/${id}`, { note: 'x' }], ['DELETE', `/stock/${id}`]] as const) {
    assert.equal((await call('keeper', m, u, b)).status, 409);
  }
  for (const who of ['l1a', 'tam', 'l2']) {
    assert.equal((await call(who, 'GET', '/inventory')).status, 403);
    assert.equal((await call(who, 'POST', '/inventory/sync')).status, 403);
  }
});

test('分配、取件、退回都写进库管系统，并注明工单号和取件人', async () => {
  const { t, p } = await allocated('INV-1');
  await syncInventory();
  assert.equal(remote('INV-1').status_custom_key, RESERVED);
  assert.match(fake.log.at(-1)!, new RegExp(`分配给工单 ${t.number}`));

  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/pick`);
  await syncInventory();
  assert.equal(remote('INV-1').location, OUT);
  assert.match(fake.log.at(-1)!, new RegExp(`${t.number}.*领用，取件人 测试keeper`));

  await pool.query(`update parts set status = 'unused' where id = $1`, [p]);
  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/return`, {});
  await syncInventory();
  assert.equal(remote('INV-1').location, 2, '退回原来的库位');
  assert.equal((await row('INV-1')).status, 'in_stock');

  const before = fake.log.length;
  await syncInventory();
  assert.equal(fake.log.length, before, '没有变化时不重复写');
});

test('取消分配后，库管系统里恢复可用', async () => {
  const { t, p } = await allocated('INV-1');
  await syncInventory();
  await ok('keeper', 'PATCH', `/tickets/${t.id}/parts/${p}`, { status: 'cancelled' });
  await syncInventory();
  assert.equal(remote('INV-1').status_custom_key, 10);
  assert.equal((await row('INV-1')).status, 'in_stock');
});

test('库管系统停机时工单照常处理，恢复后补上', async () => {
  fake.up = false;
  const { t, p } = await allocated('INV-2');
  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/pick`);
  await syncInventory();
  assert.match((await status()).error, /库管系统出错/);
  assert.equal((await row('INV-2')).status, 'out');
  fake.up = true;
  await syncInventory();
  assert.equal((await status()).error, null);
  assert.equal(remote('INV-2').location, OUT);
});

test('在库管系统里调拨、报损、删除，工单这边跟着变', async () => {
  fake.locations.push({ pk: 3, name: 'A 架', pathstring: '二号仓/A 架', parent: 9, exclude_from_stock: false });
  Object.assign(remote('INV-3'), { location: 3 });
  setStatus(remote('INV-4'), 55);
  fake.stock.push({ pk: 50, part: 1, location: 3, quantity: 1, serial: 'INV-NEW', status: 10, status_custom_key: 10, allocated: 0, expired: false });
  await syncInventory();
  assert.equal((await row('INV-3')).warehouse, '二号仓/A 架');
  assert.equal((await row('INV-4')).status, 'unavailable', '损坏的件不能分配');
  assert.equal((await row('INV-NEW')).status, 'in_stock', '在库管系统里新入库的能分配');

  setStatus(remote('INV-4'), 10);
  fake.stock = fake.stock.filter((x) => x.serial !== 'INV-NEW');
  await syncInventory();
  assert.equal((await row('INV-4')).status, 'in_stock');
  assert.equal((await row('INV-NEW')).status, 'out');
});

test('已分配的件在库管系统里没有了：提醒库管一次，不改工单', async () => {
  const { t, p } = await allocated('INV-3');
  await syncInventory();
  setStatus(remote('INV-3'), 55);
  await syncInventory();
  await syncInventory();
  assert.equal((await notices()).filter((b) => b.includes('INV-3') && b.includes(t.number)).length, 1);
  assert.equal((await status()).problems[0].sn, 'INV-3');
  assert.equal((await row('INV-3')).status, 'reserved');
  setStatus(remote('INV-3'), 10);
  await syncInventory();
  assert.equal((await status()).problems.length, 0);
  await syncInventory();
  assert.equal(remote('INV-3').status_custom_key, RESERVED, '恢复后重新标记为已分配');
  await ok('keeper', 'PATCH', `/tickets/${t.id}/parts/${p}`, { status: 'cancelled' });
  await syncInventory();
});

test('没用上的新件要还给厂商时，库管系统里不会变回在库', async () => {
  const { t, p } = await allocated('INV-1');
  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/pick`);
  await pool.query(`update parts set status = 'unused' where id = $1`, [p]);
  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/return`, { to: 'vendor' });
  await syncInventory(); await syncInventory();
  assert.equal(remote('INV-1').location, OUT);
  assert.equal((await row('INV-1')).status, 'out');
  // 后面的测试还要用这一件
  Object.assign(remote('INV-1'), { location: 2 });
  await syncInventory();
  assert.equal((await row('INV-1')).status, 'in_stock', '库管在库管系统里移回来的，以那边为准');
});

test('低于最低库存只提醒一次，补货后再变低会重新提醒', async () => {
  const count = async () => (await notices()).filter((b) => b.includes('低于最低库存')).length;
  fake.parts[0].minimum_stock = 9;
  await syncInventory(); await syncInventory();
  assert.equal(await count(), 1);
  assert.deepEqual((await status()).lowStock.map((x: any) => [x.pn, x.minimum]), [['D1', 9]]);
  fake.parts[0].minimum_stock = 1;
  await syncInventory();
  assert.equal((await status()).lowStock.length, 0);
  fake.parts[0].minimum_stock = 9;
  await syncInventory();
  assert.equal(await count(), 2);
});

test('库管系统换成空库、令牌失效时停止同步，不动现有库存', async () => {
  const before = (await pool.query('select id, status, synced_status from stock_items order by id')).rows;
  const saved = fake.stock;
  fake.stock = [];
  await syncInventory();
  assert.match((await status()).error, /没有任何库存/);
  fake.stock = saved;
  config.inventoryToken = 'wrong';
  await syncInventory();
  assert.match((await status()).error, /令牌/);
  config.inventoryToken = 'test-token';
  assert.deepEqual((await pool.query('select id, status, synced_status from stock_items order by id')).rows, before);
  await syncInventory();
  assert.equal((await status()).error, null);
});

test('SN 重复的件跳过并列出来，不影响其他件', async () => {
  fake.stock.push({ pk: 60, part: 1, location: 2, quantity: 1, serial: 'inv-1', status: 10, status_custom_key: 10, allocated: 0, expired: false });
  await syncInventory();
  const s = await status();
  assert.equal(s.error, null);
  assert.match(s.skipped[0], /inv-1 重复/);
  assert.equal((await row('INV-1')).status, 'in_stock');
});
