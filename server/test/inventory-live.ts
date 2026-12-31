// 用真实的 InvenTree 走一遍分配、领用、退回。CI 里执行，也可以在本机执行：
//   INVENTORY_URL=http://localhost:3001 INVENTORY_TOKEN=… node server/test/inventory-live.ts
// 工单系统这边用测试库；InvenTree 里会留下一件 LIVE- 开头的库存，不要连正式环境
import assert from 'node:assert/strict';
import { newTicket, ok, pool, setup, teardown } from './helper.ts';

const { config } = await import('../src/config.ts');
const { syncInventory } = await import('../src/inventory.ts');
assert.ok(config.inventoryUrl && config.inventoryToken, '需要 INVENTORY_URL 和 INVENTORY_TOKEN');

const sn = `LIVE-${Date.now()}`;
const read = async (path: string) => (await fetch(`${config.inventoryUrl}/api/${path}`, { headers: { authorization: `Token ${config.inventoryToken}` } })).json() as any;
const remote = async () => {
  const [x] = (await read(`stock/?serial=${sn}&location_detail=true&limit=5`)).results;
  return { status: x.status_text, place: x.location_detail.name, stock: (await read(`part/${x.part}/`)).total_in_stock, pk: x.pk };
};
const sync = async () => { await syncInventory(); assert.equal((await ok('keeper', 'GET', '/inventory')).error, null); };

try {
  await setup();
  const url = config.inventoryUrl;
  config.inventoryUrl = '';
  const item = await ok('keeper', 'POST', '/stock', { name: '示例硬盘', pn: 'LIVE-PN', sn, warehouse: '示例仓', category: '示例分类' });
  config.inventoryUrl = url;

  await sync();
  await sync(); // 新搬过去的件，下一次同步时登记条码
  const start = await remote();
  assert.equal(start.place, '示例仓');

  const t = await newTicket({ parts: [{ name: '示例硬盘', pn: 'LIVE-PN' }] });
  const p = (await ok('keeper', 'GET', `/tickets/${t.id}`)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${t.id}/parts/${p}`, { stockItemId: item.id });
  await sync();
  assert.equal((await remote()).status, '已分配给工单');

  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/pick`);
  await sync();
  assert.deepEqual(await remote(), { ...start, place: '工单领用', stock: start.stock - 1 });

  await pool.query(`update parts set status = 'unused' where id = $1`, [p]);
  await ok('keeper', 'POST', `/tickets/${t.id}/parts/${p}/return`, {});
  await sync();
  assert.deepEqual(await remote(), start);

  const history = (await read(`audit/?limit=20&object_pk=${start.pk}&ordering=-timestamp`)).results.map((h: any) => h.notes).filter(Boolean);
  for (const word of ['分配给工单', '领用，取件人', '退回库存']) assert.ok(history.some((h: string) => h.includes(word) && h.includes(t.number)), `操作历史里没有“${word}”`);
  const scan = await (await fetch(`${config.inventoryUrl}/api/barcode/`, { method: 'POST', headers: { authorization: `Token ${config.inventoryToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ barcode: sn }) })).json() as any;
  assert.equal(scan.stockitem?.pk, start.pk, '扫 SN 应该找到这一件');
  console.log('真实 InvenTree 对接正常：', history.slice(0, 3).join(' ← '));
} finally { await teardown(); }
