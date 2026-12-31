import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';
import { apply, fillBlank, names, refresh, render, toForm, undo, type Flat } from '../../web/src/prefill.ts';

const other: Record<string, number> = {};
before(async () => {
  await setup();
  await ok('admin', 'POST', '/vendors', {
    name: '示例厂商甲', extraFields: [
      { key: 'case_type', label: '报修方式', stage: 'create', type: 'select', options: ['电话', '平台'] },
      { key: 'old_code', label: '旧机柜号', stage: 'create', type: 'text' },
      { key: 'badge', label: '进场证', stage: 'finish', type: 'text' },
    ],
  });
  other.a = (await insert(pool, 'projects', { code: 'PA', name: '示例项目甲', vendor: '示例厂商甲', country: '德国' }) as any).id;
  other.a2 = (await insert(pool, 'projects', { code: 'PA2', name: '示例项目甲二', vendor: '示例厂商甲', country: '新加坡' }) as any).id;
});
after(teardown);
const make = (name: string, scope: object = {}, content: object = { title: '硬盘故障更换' }, as = 'tam') => ok(as, 'POST', '/templates', { name, ...scope, content });
const forProject = async (id: number) => (await ok('tam', 'GET', `/templates?projectId=${id}`)).rows as any[];

test('按项目列出适用的模板，范围窄的在前，停用的不列', async () => {
  await make('全部');
  await make('国家', { country: '德国' });
  await make('厂商', { vendor: '示例厂商甲' });
  await make('厂商和国家', { vendor: '示例厂商甲', country: '德国' });
  await make('项目', { projectId: other.a });
  await make('别的厂商', { vendor: '示例厂商' });
  await ok('tam', 'POST', '/templates', { name: '停用的', active: false, content: { title: '不会出现' } });
  assert.deepEqual((await forProject(other.a)).map((r) => r.name), ['项目', '厂商和国家', '厂商', '国家', '全部']);
  assert.deepEqual((await forProject(other.a2)).map((r) => r.name), ['厂商', '全部']);
  assert.equal((await ok('l2', 'GET', '/templates')).rows.length, 7, '管理页列出全部');
  assert.equal((await call('tam', 'GET', '/templates?projectId=99999')).status, 404);
  // 厂商改名后，模板跟着改
  const v = (await ok('admin', 'GET', '/vendors')).rows.find((x: any) => x.name === '示例厂商甲');
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { name: '示例厂商乙' });
  assert.equal((await forProject(other.a)).length, 5);
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { name: '示例厂商甲' });
});

test('模板里不能有 SR、SN 等内容，变量写错会说明', async () => {
  for (const k of ['sr', 'customerNo', 'deviceSn', 'reportedAt', 'rack']) assert.equal((await call('tam', 'POST', '/templates', { name: 'x', content: { title: 'a', [k]: 'b' } })).status, 400, k);
  const bad = await call('tam', 'POST', '/templates', { name: 'x', content: { title: '{{机房}} {{客户}} 故障' } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /标题里的“\{\{客户\}\}.*不能识别/);
  assert.equal((await call('tam', 'POST', '/templates', { name: 'x', content: { description: '{{机柜' } })).status, 400);
  assert.equal((await call('tam', 'POST', '/templates', { name: 'x', content: { title: '', parts: [], highRisk: false } })).status, 400, '没有内容的模板不能存');
  assert.equal((await call('tam', 'POST', '/templates', { name: '全部', content: { title: 'a' } })).status, 409, '名称不能重复');
  assert.equal((await call('tam', 'POST', '/templates', { name: 'x', content: { l2Id: ids.l1a } })).status, 400, '二线只能选二线');
  const ok1 = await make('变量', {}, { title: '{{机房}} {{ 机柜 }} {{型号}} 硬盘故障', description: '' });
  assert.deepEqual(Object.keys(ok1.content), ['title'], '空的内容不存');
});

test('停用的自定义字段、没有的选项和停用的二线不带入，并说明', async () => {
  const l2 = (await insert(pool, 'users', { username: 'l2b', name: '示例二线', roles: ['l2'], passwordHash: 'x' }) as any).id;
  await make('自定义', { projectId: other.a }, { l2Id: l2, priority: 'P1', extra: { case_type: '电话', old_code: 'R-1' } });
  const pick = async () => (await forProject(other.a)).find((r) => r.name === '自定义');
  let t = await pick();
  assert.deepEqual([t.content.l2Id, t.content.extra, t.skipped], [l2, { case_type: '电话', old_code: 'R-1' }, []]);
  const v = (await ok('admin', 'GET', '/vendors')).rows.find((x: any) => x.name === '示例厂商甲');
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { extraFields: [{ key: 'case_type', label: '报修方式', stage: 'create', type: 'select', options: ['邮件'] }] });
  await pool.query('update users set active = false where id = $1', [l2]);
  t = await pick();
  assert.deepEqual([t.content.l2Id, t.content.extra, t.content.priority], [undefined, {}, 'P1']);
  assert.deepEqual(t.skipped.sort(), ['二线 示例二线 已停用', '自定义字段“报修方式”没有这个选项了', '自定义字段“旧机柜号”已停用'].sort());
});

test('两人同时改模板，后保存的会看到提示；没有权限的角色不能改', async () => {
  const t = await make('同时改');
  const save = (as: string, title: string) => call(as, 'PATCH', `/templates/${t.id}`, { version: 1, name: '同时改', active: true, content: { title } });
  const both = await Promise.all([save('tam', '甲'), save('l2', '乙')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.match(both.find((r) => r.status === 409)!.body.message, /测试(tam|l2)刚改过这个模板/);
  for (const as of ['l1a', 'keeper']) {
    assert.equal((await call(as, 'POST', '/templates', { name: 'x', content: { title: 'a' } })).status, 403);
    assert.equal((await save(as, 'x')).status, 403);
    assert.equal((await call(as, 'GET', '/templates')).status, 403);
  }
});

test('照以前的工单填：不带 SR、SN、标题；看不到的返回 404', async () => {
  const t = await newTicket({ title: '不能透露的标题', deviceSn: 'SN-DEMO-1', deviceModel: 'NX-1', room: 'A1', rack: 'R1', uPosition: '3', customerNo: 'C-1', contact: '示例联系人', faultTypes: ['硬盘故障'], l2Id: ids.l2, parts: [{ name: '硬盘' }] });
  const p = await ok('l2', 'GET', `/tickets/${t.id}/prefill`);
  assert.deepEqual(p.values, { projectId: ids.project, siteId: ids.freeSite, room: 'A1', rack: 'R1', deviceModel: 'NX-1', contact: '示例联系人', sopUrl: null, faultTypes: ['硬盘故障'], l2Id: ids.l2 });
  assert.doesNotMatch(JSON.stringify(p), /SN-DEMO|SR-TEST|不能透露|C-1/);
  const none = await call('tam', 'GET', '/tickets/99999/prefill');
  assert.equal(none.status, 404);
  const no = await call('l1a', 'GET', `/tickets/${t.id}/prefill`);
  assert.equal(no.status, 403);
  assert.doesNotMatch(JSON.stringify([none.body, no.body]), /不能透露/);
  await pool.query('update sites set active = false where id = $1', [ids.freeSite]);
  const q = await ok('tam', 'GET', `/tickets/${t.id}/prefill`);
  assert.deepEqual([q.values.siteId, q.skipped], [null, ['机房“示例机房二”已停用']]);
  await pool.query('update sites set active = true where id = $1', [ids.freeSite]);
});

test('相同 SN 的提示：不分大小写，只要完全相同，最多 3 张，不含已取消的', async () => {
  const made = [];
  for (let i = 0; i < 4; i++) made.push(await newTicket({ deviceSn: 'sn-same', rack: `R${i}`, title: `第 ${i} 张`, reportedAt: new Date(Date.now() - (10 - i) * 3600_000).toISOString() }));
  await newTicket({ deviceSn: 'SN-SAME-2' });
  assert.deepEqual((await ok('tam', 'GET', '/tickets/by-sn?sn=%20SN-SAME%20')).rows.map((r: any) => r.rack), ['R3', 'R2', 'R1']);
  await ok('tam', 'POST', `/tickets/${made[3].id}/cancel`, { reason: '重复' });
  assert.deepEqual((await ok('l2', 'GET', '/tickets/by-sn?sn=SN-SAME')).rows.map((r: any) => r.rack), ['R2', 'R1', 'R0']);
  assert.equal((await call('l1a', 'GET', '/tickets/by-sn?sn=SN-SAME')).status, 403);
});

test('常用语：一线能存自己的，不能改大家的；看不到别人自己的', async () => {
  const mine = await ok('l1a', 'POST', '/phrases', { use: 'findings', title: '硬盘亮红灯', body: '硬盘故障灯常亮。', faultType: '硬盘故障' });
  const all = await ok('l2', 'POST', '/phrases', { use: 'findings', title: '内存报错', body: '日志有内存报错。', shared: true });
  await ok('l2', 'POST', '/phrases', { use: 'action', title: '重新插拔', body: '重新插拔后恢复。', shared: true });
  const list = async (as: string) => (await ok(as, 'GET', '/phrases?use=findings')).rows.map((r: any) => [r.title, r.shared, r.canEdit]);
  assert.deepEqual((await list('l1a')).sort(), [['内存报错', true, false], ['硬盘亮红灯', false, true]].sort());
  assert.deepEqual(await list('l1b'), [['内存报错', true, false]]);
  assert.equal((await call('l1a', 'POST', '/phrases', { use: 'findings', title: 'a', body: 'b', shared: true })).status, 403);
  const body = { use: 'findings', title: '改过', body: 'b' };
  assert.equal((await call('l1a', 'PATCH', `/phrases/${all.id}`, body)).status, 403);
  assert.equal((await call('l1a', 'DELETE', `/phrases/${all.id}`)).status, 403);
  assert.equal((await call('admin', 'PATCH', `/phrases/${mine.id}`, body)).status, 404, '别人自己的当作不存在');
  await ok('l1a', 'PATCH', `/phrases/${mine.id}`, body);
  await ok('tam', 'PATCH', `/phrases/${all.id}`, { ...body, title: '大家的' });
  await ok('l1a', 'DELETE', `/phrases/${mine.id}`);
  assert.deepEqual(await list('l1a'), [['大家的', true, false]]);
  assert.equal((await call('l1a', 'POST', '/phrases', { use: 'findings', title: 'a', body: 'x'.repeat(1001) })).status, 400);
  assert.equal((await call(null, 'GET', '/phrases')).status, 401);
});

test('自己的常用语最多 50 条，同时存也不会超过', async () => {
  for (let i = 0; i < 49; i++) await insert(pool, 'phrases', { use: 'comment', title: `t${i}`, body: 'b', ownerId: ids.l1b, createdBy: ids.l1b });
  const r = await Promise.all([1, 2, 3].map((i) => call('l1b', 'POST', '/phrases', { use: 'comment', title: `n${i}`, body: 'b' })));
  assert.deepEqual(r.map((x) => x.status).sort(), [201, 400, 400]);
});

// ---------- 带入的规则（建单页用的纯函数） ----------
const blank: Flat = { title: '', description: '', faultTypes: '', priority: '', highRisk: false, contact: '', l2Id: '', parts: [] };
const disk = { id: 1, name: '换硬盘', content: { title: '{{机房}} {{机柜}} 硬盘故障更换', faultTypes: ['硬盘故障'], priority: 'P1', highRisk: true, parts: [{ name: '硬盘', qty: 1, deliverTo: 'warehouse' }], extra: { case_type: '电话' } } };
const memory = { id: 2, name: '换内存', content: { title: '内存故障更换', faultTypes: ['内存故障'], contact: '示例联系人', highRisk: true } };

test('变量：没有填的留空并去掉多余的空格', () => {
  assert.equal(render('{{机房}} {{机柜}} 硬盘故障', { 机房: '示例机房一' }), '示例机房一 硬盘故障');
  assert.equal(render('{{机房}} {{ 机柜 }} 硬盘故障', {}), '硬盘故障');
  assert.equal(render('第一步  保留空格\n  {{型号}}  故障', { 型号: 'NX-1' }), '第一步  保留空格\nNX-1 故障');
  assert.equal(render('{{机柜}}', { 机柜: '$&' }), '$&');
});

test('只填空白的；人选的 P3 不会被模板的 P1 换掉', () => {
  const mine: Flat = { ...blank, title: '我写的标题', priority: 'P3' };
  const { patch, applied } = apply(mine, disk, {});
  assert.deepEqual(Object.keys(patch).sort(), ['extra.case_type', 'faultTypes', 'highRisk', 'parts']);
  assert.deepEqual(applied.kept, ['title', 'priority']);
  assert.equal(names(applied.kept), '标题、优先级');
  assert.equal(names(['extra.b', 'parts', 'extra.a', 'title']), '标题、备件、自定义字段');
  assert.equal(apply(blank, disk, {}).patch.priority, 'P1', '还没有选过优先级时才填');
});

test('撤销只还原人没有改过的', () => {
  const { patch, applied } = apply(blank, disk, { 机柜: 'R1' });
  const now: Flat = { ...blank, ...patch, faultTypes: '硬盘故障，背板故障' };
  const back: Flat = { ...now, ...undo(now, applied) };
  assert.deepEqual({ ...back, 'extra.case_type': back['extra.case_type'] ?? '' }, { ...blank, faultTypes: '硬盘故障，背板故障', 'extra.case_type': '' });
});

test('换模板：只替换上一个模板填的、人没有改过的', () => {
  const first = apply(blank, disk, {});
  const now: Flat = { ...blank, ...first.patch, title: '我改过的标题', highRisk: false };
  const second = apply(now, memory, {}, first.applied);
  const end: Flat = { ...now, ...second.patch };
  assert.deepEqual([end.title, end.faultTypes, end.priority, end.contact, end.parts.length, end['extra.case_type']], ['我改过的标题', '内存故障', '', '示例联系人', 0, undefined]);
  assert.equal(end.highRisk, false, '人取消的高危不会又被勾上');
  // 再换回来，也只动没改过的
  const third: Flat = { ...end, ...apply(end, disk, {}, second.applied).patch };
  assert.deepEqual([third.title, third.faultTypes, third.priority, third.contact], ['我改过的标题', '硬盘故障', 'P1', '']);
});

test('选模板以后再填机柜，标题跟着更新；人改过标题就不动', () => {
  const { patch, applied } = apply(blank, disk, {});
  assert.equal(patch.title, '硬盘故障更换');
  assert.deepEqual(refresh({ ...blank, ...patch }, applied, { 机房: '示例机房一', 机柜: 'R7' }), { title: '示例机房一 R7 硬盘故障更换' });
  assert.equal(refresh({ ...blank, ...patch, title: '改过' }, applied, { 机柜: 'R7' }), null);
});

test('粘贴邮件和模板先后都不丢内容', () => {
  const mail = { title: '邮件里的标题', contact: '邮件联系人' };
  const a: Flat = { ...blank, ...mail };
  const b: Flat = { ...a, ...apply(a, memory, {}).patch };
  assert.deepEqual([b.title, b.contact, b.faultTypes], ['邮件里的标题', '邮件联系人', '内存故障']);
  const c = apply(blank, memory, {});
  const d: Flat = { ...blank, ...c.patch, ...mail };
  assert.deepEqual([d.title, d.contact, d.faultTypes], ['邮件里的标题', '邮件联系人', '内存故障']);
  assert.equal({ ...d, ...undo(d, c.applied) }.title, '邮件里的标题', '撤销模板不影响邮件填的');
  assert.deepEqual(fillBlank({ rack: 'R1', room: '' }, toForm({ rack: 'R2', room: 'A', siteId: 3 })), { filled: { room: 'A', siteId: '3' }, kept: ['rack'] });
});
