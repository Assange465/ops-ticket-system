import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, get, ids, newTicket, ok, setup, teardown, upload } from './helper.ts';

before(setup);
after(teardown);

test('处理记录只能由本人修改和撤回，原文留在修改记录里；撤回后搜不到', async () => {
  const { id } = await newTicket();
  const { id: c } = await ok('l2', 'POST', `/tickets/${id}/comments`, { body: '电源已到仓库甲' });
  const found = async (q: string) => (await ok('tam', 'GET', `/tickets?q=${encodeURIComponent(q)}`)).rows.map((r: any) => r.id);
  assert.deepEqual(await found('仓库甲'), [id]);
  const url = `/tickets/${id}/comments/${c}`;
  assert.equal((await call('tam', 'PATCH', url, { body: 'x' })).status, 403);
  assert.equal((await call('l1a', 'PATCH', url, { body: 'x' })).status, 404, '看不到工单的人');
  const other = await newTicket();
  assert.equal((await call('l2', 'PATCH', `/tickets/${other.id}/comments/${c}`, { body: 'x' })).status, 404);
  const version = (await get(id)).version;
  await ok('l2', 'PATCH', url, { body: '电源已到仓库乙' });
  let t = await get(id);
  assert.equal(t.comments[0].body, '电源已到仓库乙');
  assert.ok(t.comments[0].editedAt);
  assert.equal(t.version, version);
  assert.deepEqual(t.history[0].changes, [{ field: '处理记录', from: '电源已到仓库甲', to: '电源已到仓库乙' }]);
  await ok('l2', 'POST', `${url}/withdraw`, {});
  t = await get(id);
  assert.equal(t.comments[0].body, null);
  assert.equal(t.history[0].changes[0].from, '电源已到仓库乙');
  assert.deepEqual(await found('仓库乙'), []);
  assert.equal((await call('l2', 'PATCH', url, { body: 'x' })).status, 409);
});

test('更正到场和离场时间：要写原因、不能颠倒，审核后一线不能改，修好时间跟着变', async () => {
  const { id } = await newTicket();
  const { id: v } = await ok('tam', 'POST', `/tickets/${id}/visits`, { engineerId: ids.l1a, scheduledAt: new Date().toISOString() });
  const url = `/tickets/${id}/visits/${v}/times`;
  const ago = (min: number) => new Date(Math.floor(Date.now() / 60_000 - min) * 60_000).toISOString();
  assert.equal((await call('l1a', 'POST', url, { arrivedAt: ago(50), reason: 'x' })).status, 409, '还没到场');
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  assert.equal((await call('l1a', 'POST', url, { arrivedAt: ago(50) })).status, 400);
  await ok('l1a', 'POST', url, { arrivedAt: ago(50), reason: '到场时忘了点' });
  await upload('l1a', id, `kind=onsite&visitId=${v}`);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: '故障', actionTaken: '更换' });
  assert.equal((await call('l1a', 'POST', url, { leftAt: ago(60), reason: '写错' })).status, 400);
  assert.equal((await call('l1a', 'POST', url, { leftAt: ago(-60), reason: '写错' })).status, 400);
  assert.equal((await call('keeper', 'POST', url, { leftAt: ago(20), reason: '写错' })).status, 403);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true });
  assert.equal((await call('l1a', 'POST', url, { leftAt: ago(20), reason: '写错' })).status, 403);
  await ok('tam', 'POST', url, { leftAt: ago(20), reason: '离场时间登记晚了' });
  const t = await get(id);
  assert.deepEqual([t.visits[0].arrivedAt, t.visits[0].leftAt, t.completedAt], [ago(50), ago(20), ago(20)]);
  assert.equal(t.status, 'waiting_customer');
  assert.equal(t.history[0].note, '离场时间登记晚了');
});

test('姓名可以很长', async () => {
  const name = '示例'.repeat(35);
  assert.equal((await call('admin', 'POST', '/users', { username: 'long.name', name, roles: ['l1'], password: 'initial-pass-1' })).status, 201);
});
