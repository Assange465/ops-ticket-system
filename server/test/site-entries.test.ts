import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { DateTime } from 'luxon';
import { app, call, ids, insert, newTicket, ok, PNG, pool, setup, teardown } from './helper.ts';
import { stateOf } from '../src/site-entries.ts';

before(setup); after(teardown);

const base = () => ({ siteIds: [ids.site], room: '包间 201', people: ['王示例', '李示例'], permitted: '更换备件', validFrom: '2026-03-01', validTo: '2026-03-31', method: '找驻场', contact: '示例群' });
const add = async (extra: Record<string, unknown> = {}) => (await ok('tam', 'POST', '/site-entries', { ...base(), ...extra })).id as number;
const rooms = async (query: string, as = 'tam') => (await ok(as, 'GET', `/site-entries?${query}`)).rows.map((r: any) => r.room).sort();
const send = (as: string, id: number, data: Buffer, filename: string) => {
  const b = 'xxBOUNDARYxx';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return call(as, 'POST', `/site-entries/${id}/files`, payload, { 'content-type': `multipart/form-data; boundary=${b}` });
};

test('按月列出：有效期和这个月有重叠的都算', async () => {
  await add({ room: '整月' });
  await add({ room: '跨月', validFrom: '2026-02-20', validTo: '2026-03-01' });
  await add({ room: '四月', validFrom: '2026-04-01', validTo: '2026-04-30', siteIds: [ids.site, ids.freeSite] });
  assert.deepEqual(await rooms('month=2026-03'), ['整月', '跨月'].sort());
  assert.deepEqual(await rooms('month=2026-02'), ['跨月']);
  assert.deepEqual(await rooms('month=2026-04'), ['四月']);
  assert.deepEqual(await rooms(`month=2026-04&siteId=${ids.freeSite}`), ['四月']);
  assert.deepEqual(await rooms(`month=2026-03&siteId=${ids.freeSite}`), []);
  assert.deepEqual(await rooms(`month=2026-03&q=${encodeURIComponent('李示例')}`), ['整月', '跨月'].sort());
  assert.deepEqual(await rooms(`month=2026-04&q=${encodeURIComponent('机房二')}`), ['四月']);
  assert.deepEqual(await rooms('month=2026-03&q=%25'), [], '百分号按普通字符找');
  assert.equal((await call('tam', 'GET', '/site-entries?month=2026-13')).status, 400);
});

test('有效期止那天仍然有效，最后 7 天算快到期', () => {
  assert.equal(stateOf('2026-03-01', '2026-03-31', '2026-02-28'), 'future');
  assert.equal(stateOf('2026-03-01', '2026-03-31', '2026-03-24'), 'valid');
  assert.equal(stateOf('2026-03-01', '2026-03-31', '2026-03-25'), 'soon');
  assert.equal(stateOf('2026-03-01', '2026-03-31', '2026-03-31'), 'soon');
  assert.equal(stateOf('2026-03-01', '2026-03-31', '2026-04-01'), 'expired');
});

test('填写检查用中文名称，机房要存在，日期不能颠倒', async () => {
  const bad = async (extra: Record<string, unknown>) => { const r = await call('tam', 'POST', '/site-entries', { ...base(), ...extra }); assert.equal(r.status, 400); return r.body.message as string; };
  assert.match(await bad({ room: '  ' }), /包间不能/);
  assert.match(await bad({ siteIds: [] }), /机房至少选一个/);
  assert.match(await bad({ siteIds: [999999] }), /机房不存在/);
  assert.match(await bad({ validTo: '2026-02-01' }), /有效期止不能早于有效期起/);
  assert.match(await bad({ validFrom: '' }), /有效期起/);
});

test('修改时核对版本，机房一起换掉', async () => {
  const id = await add({ room: '要改的' });
  await ok('l2', 'PUT', `/site-entries/${id}`, { ...base(), room: '改好了', siteIds: [ids.freeSite], version: 1 });
  const now = await ok('tam', 'GET', `/site-entries/${id}`);
  assert.equal(now.room, '改好了');
  assert.deepEqual(now.sites.map((x: any) => x.id), [ids.freeSite]);
  assert.equal(now.updatedByName, '测试l2');
  assert.equal((await call('tam', 'PUT', `/site-entries/${id}`, { ...base(), version: 1 })).status, 409);
});

test('授权文件：按内容判断类型，删除记录时一起删掉', async () => {
  const id = await add({ room: '有文件' });
  const f = await send('tam', id, PNG, '授权单.png');
  assert.equal(f.status, 201);
  assert.equal((await send('tam', id, Buffer.from('MZ-not-a-document'), '授权单.pdf')).status, 400);
  assert.equal((await send('l1a', id, PNG, 'a.png')).status, 403);
  const got = await app.inject({ method: 'GET', url: `/api/site-entries/${id}/files/${f.body.id}` });
  assert.equal(got.statusCode, 401);
  const r = await call('keeper', 'GET', `/site-entries/${id}/files/${f.body.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'private, no-store');
  const other = await add({ room: '另一条' });
  assert.equal((await call('tam', 'GET', `/site-entries/${other}/files/${f.body.id}`)).status, 404, '编号对不上时不给');
  const { storedName } = (await pool.query('select stored_name "storedName" from site_entry_files where id = $1', [f.body.id])).rows[0];
  const dir = process.env.UPLOAD_DIR!;
  assert.ok(existsSync(`${dir}/${storedName}`));
  await ok('tam', 'DELETE', `/site-entries/${id}`);
  assert.ok(!readdirSync(dir).includes(storedName));
  assert.equal((await call('tam', 'GET', `/site-entries/${id}`)).status, 404);
});

test('一线只看到有自己名字的，和自己工单所在机房的，不能改', async () => {
  const site = (await insert<{ id: number }>(pool, 'sites', { code: 'DC9', name: '示例机房九', country: '新加坡', timezone: 'Asia/Singapore' })).id;
  const day = DateTime.now().setZone('Asia/Shanghai');
  const span = { siteIds: [site], validFrom: day.startOf('month').toISODate(), validTo: day.plus({ days: 40 }).toISODate() };
  const mine = await add({ ...span, room: '有我', people: ['测试l1a'] });
  const theirs = await add({ ...span, room: '没有我' });
  assert.deepEqual(await rooms('', 'l1a'), ['有我']);
  assert.equal((await call('l1a', 'GET', `/site-entries/${theirs}`)).status, 404);
  assert.equal((await call('l1a', 'DELETE', `/site-entries/${mine}`)).status, 403);

  const t = await newTicket({ siteId: site, room: '没有我' });
  assert.equal((await call('l1a', 'GET', `/tickets/${t.id}/site-entries`)).status, 404);
  await ok('tam', 'POST', `/tickets/${t.id}/visits`, { engineerId: ids.l1a });
  assert.deepEqual(await rooms('', 'l1a'), ['有我', '没有我'].sort());
  const onTicket = await ok('l1a', 'GET', `/tickets/${t.id}/site-entries`);
  assert.equal(onTicket.canEdit, false);
  assert.deepEqual(onTicket.rows.map((r: any) => r.room), ['没有我', '有我'], '同一个包间的排在前面');
  await add({ ...span, room: '过期的', validFrom: '2026-01-01', validTo: '2026-01-31' });
  await add({ ...span, room: '以后的', validFrom: day.plus({ days: 20 }).toISODate(), validTo: day.plus({ days: 40 }).toISODate() });
  assert.equal((await ok('l1a', 'GET', `/tickets/${t.id}/site-entries`)).rows.length, 2, '过期的和还早的不显示在工单上');
});
