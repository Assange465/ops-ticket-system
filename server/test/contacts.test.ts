import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';

before(async () => {
  await setup();
  ids.cust = (await insert<{ id: number }>(pool, 'end_customers', { name: '示例客户甲' })).id;
  ids.projectB = (await insert<{ id: number }>(pool, 'projects', { code: 'P2', name: '示例项目乙', vendor: '示例厂商乙', country: '新加坡', slaPolicyId: ids['5BD'], tamId: ids.tam, endCustomerId: ids.cust, closePlatforms: [] })).id;
  ids.my = (await insert<{ id: number }>(pool, 'sites', { code: 'DC9', name: '示例机房九', country: '马来西亚', timezone: 'Asia/Kuala_Lumpur', onsiteConfirmRequired: false })).id;
});
after(teardown);

const add = (extra: Record<string, unknown>) => ok('tam', 'POST', '/contacts', { duty: '片区负责人', name: '示例负责人', channel: '微信', contactValue: '示例群', ...extra });
const names = (r: any, duty: string) => r.groups.find((g: any) => g.duty === duty)?.contacts.map((c: any) => c.name);
const form = (csv: string) => {
  const b = '----contacts';
  return { payload: Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${b}--\r\n`), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
};
const send = (mode: string, csv: string, as = 'tam') => { const f = form(csv); return call(as, 'POST', `/contacts/import/${mode}`, f.payload, f.headers); };

test('没有登记时明确说明；备件负责人空缺时由片区负责人代替', async () => {
  const t = await newTicket();
  assert.equal((await ok('tam', 'GET', `/tickets/${t.id}/contacts`)).missingRegionMessage, '这个地区还没有登记');
  await add({ name: '全部通用' });
  const r = await ok('tam', 'GET', `/tickets/${t.id}/contacts`);
  assert.equal(r.missingRegionMessage, null);
  const parts = r.groups.find((g: any) => g.duty === '备件负责人');
  assert.equal(parts.isFallback, true);
  assert.equal(parts.fallbackFromDuty, '片区负责人');
});

test('厂商、最终客户、国家、机房四种范围都能匹配，范围窄的排在前面', async () => {
  await add({ name: '国家', country: '新加坡' });
  await add({ name: '厂商', vendor: '示例厂商乙 ' });
  await add({ name: '国家和客户', country: '新加坡', endCustomerId: ids.cust });
  await add({ name: '机房一', country: '新加坡', siteIds: [ids.site] });
  await add({ name: '机房二', country: '新加坡', siteIds: [ids.freeSite] });
  await add({ name: '别的国家', country: '马来西亚' });

  const a = await newTicket({ siteId: ids.site });
  const b = await newTicket({ siteId: ids.freeSite });
  const c = await newTicket({ siteId: ids.freeSite, projectId: ids.projectB });
  assert.deepEqual(names(await ok('tam', 'GET', `/tickets/${a.id}/contacts`), '片区负责人'), ['机房一', '国家', '全部通用']);
  assert.deepEqual(names(await ok('tam', 'GET', `/tickets/${b.id}/contacts`), '片区负责人'), ['机房二', '国家', '全部通用']);
  assert.deepEqual(names(await ok('tam', 'GET', `/tickets/${c.id}/contacts`), '片区负责人'), ['机房二', '国家和客户', '国家', '厂商', '全部通用']);
});

test('关联的账号停用后仍然显示，并标明已停用', async () => {
  const u = await insert<{ id: number }>(pool, 'users', { username: 'gone', name: '示例离职', roles: ['l2'], passwordHash: 'x', active: false });
  await add({ duty: '备件负责人', name: '示例离职', userId: u.id });
  const t = await newTicket();
  const g = (await ok('tam', 'GET', `/tickets/${t.id}/contacts`)).groups.find((x: any) => x.duty === '备件负责人');
  assert.equal(g.isFallback, false);
  assert.equal(g.contacts[0].accountDisabled, true);
});

test('一线不能打开整张表，只能看到自己工单的；只有 TAM 和管理员能改', async () => {
  const t = await newTicket();
  assert.equal((await call('l1a', 'GET', '/contacts')).status, 403);
  assert.equal((await call('l1a', 'GET', '/contacts/options')).status, 403);
  assert.equal((await call('l1a', 'GET', `/tickets/${t.id}/contacts`)).status, 404);
  await ok('tam', 'POST', `/tickets/${t.id}/visits`, { scheduledAt: new Date(Date.now() + 3600_000).toISOString(), engineerId: ids.l1a });
  assert.ok((await ok('l1a', 'GET', `/tickets/${t.id}/contacts`)).groups.length > 0);
  const body = { duty: '其他', name: '示例', channel: '电话', contactValue: '000' };
  for (const who of ['l1a', 'l2', 'keeper']) {
    assert.equal((await call(who, 'POST', '/contacts', body)).status, 403, who);
    assert.equal((await send('preview', '职责,姓名\n', who)).status, 403, who);
  }
  assert.equal((await call('l2', 'GET', '/contacts')).status, 200);
});

test('群链接只接受 http 和 https；不存在的机房和多余字段被拒绝', async () => {
  const body = { duty: '其他', name: '示例', channel: '电话', contactValue: '000' };
  assert.equal((await call('tam', 'POST', '/contacts', { ...body, groupUrl: 'javascript:alert(1)' })).status, 400);
  assert.equal((await call('tam', 'POST', '/contacts', { ...body, siteIds: [999999] })).status, 400);
  assert.equal((await call('tam', 'POST', '/contacts', { ...body, foo: 1 })).status, 400);
  assert.equal((await add({ duty: '其他', name: '示例群', groupUrl: 'https://example.com/g' })).groupUrl, 'https://example.com/g');
});

test('筛选、搜索和分页', async () => {
  assert.deepEqual((await ok('l2', 'GET', `/contacts?country=${encodeURIComponent('马来西亚')}`)).rows.map((r: any) => r.name), ['别的国家']);
  assert.equal((await ok('l2', 'GET', `/contacts?q=${encodeURIComponent('%')}`)).total, 0);
  const page = await ok('l2', 'GET', '/contacts?size=2&page=2');
  assert.equal(page.rows.length, 2);
  assert.ok(page.total > 4);
});

test('导入：先预览再写入，导入两次不会多出一份，认不出的逐行列出', async () => {
  const head = '职责,姓名,沟通方式,联系方式,国家,机房,群链接\n';
  const good = head + '片区负责人,示例导入甲,微信,+65 000 0001,新加坡,DC1,\n驻场,示例导入乙,电话,000-2,,"DC1、DC2",https://example.com/x\n';
  const before = (await ok('tam', 'GET', '/contacts')).total;
  const pre = await send('preview', good);
  assert.equal(pre.status, 200, JSON.stringify(pre.body));
  assert.equal(pre.body.toCreate, 2);
  assert.equal((await ok('tam', 'GET', '/contacts')).total, before, '预览不写入');

  const both = await Promise.all([send('commit', good), send('commit', good)]);
  assert.deepEqual(both.map((r) => r.body.created).sort(), [0, 2], '同时提交两次也只写入一份');
  assert.equal((await ok('tam', 'GET', '/contacts')).total, before + 2);

  const bad = head + '老板,示例,微信,秘密号码一,新加坡,,\n片区负责人,示例,微信,秘密号码二,火星,,\n片区负责人,示例,微信,秘密号码三,新加坡,NOPE,javascript:1\n';
  const r = await send('preview', bad);
  assert.deepEqual(r.body.errors.map((e: any) => [e.row, e.column]), [[2, '职责'], [3, '国家'], [4, '群链接'], [4, '机房']]);
  assert.ok(!JSON.stringify(r.body).includes('秘密号码'), '错误信息里没有联系方式');
  assert.equal((await send('commit', bad)).status, 400);
  assert.equal((await pool.query(`select count(*)::int n from sites where code = 'NOPE'`)).rows[0].n, 0);
});

test('厂商改名后，负责人、消息模板和检查清单的范围跟着改', async () => {
  const v = await ok('admin', 'POST', '/vendors', { name: '示例厂商乙' });
  await ok('tam', 'POST', '/message-templates', { name: '示例', purpose: '其他', body: 'x', vendor: '示例厂商乙' });
  await ok('admin', 'POST', '/checklist-templates', { name: '示例', vendor: '示例厂商乙', items: [{ title: '核对', stage: 'onsite', actor: 'field' }] });
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { name: '示例厂商丁' });
  for (const t of ['contacts', 'message_templates', 'checklist_templates']) {
    const r = (await pool.query(`select array_agg(distinct vendor) v from ${t} where vendor is not null`)).rows[0].v;
    assert.deepEqual(r, ['示例厂商丁'], t);
  }
});
