import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { call, get, ids, insert, newTicket, ok, pool, setup, teardown, upload } from './helper.ts';
import { zip } from './zip.ts';
import { syncDevices } from '../src/devices.ts';
import { fillBlank, names, toForm } from '../../web/src/prefill.ts';

before(setup);
after(teardown);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const bySn = async (sn: string, as = 'tam') => ok(as, 'GET', `/devices/by-sn?sn=${encodeURIComponent(sn)}`);

test('照以前的工单填：不带 SR、SN、描述；看不到的返回 404', async () => {
  const t = await newTicket({ description: '不能透露的内容', deviceSn: 'SN-DEMO-1', deviceModel: 'NX-1', room: 'A1', rack: 'R1', uPosition: '3', customerNo: 'C-1', contact: '示例联系人', faultTypes: ['硬盘故障'], l2Id: ids.l2, parts: [{ name: '硬盘' }] });
  const p = await ok('l2', 'GET', `/tickets/${t.id}/prefill`);
  assert.deepEqual(p.values, { projectId: ids.project, siteId: ids.freeSite, room: 'A1', rack: 'R1', deviceModel: 'NX-1', contact: '示例联系人', faultTypes: ['硬盘故障'], l2Id: ids.l2 });
  assert.doesNotMatch(JSON.stringify(p), /SN-DEMO|SR-TEST|不能透露|C-1/);
  assert.equal((await call('tam', 'GET', '/tickets/99999/prefill')).status, 404);
  assert.equal((await call('l1a', 'GET', `/tickets/${t.id}/prefill`)).status, 403);
  await pool.query('update sites set active = false where id = $1', [ids.freeSite]);
  const q = await ok('tam', 'GET', `/tickets/${t.id}/prefill`);
  assert.deepEqual([q.values.siteId, q.skipped], [null, ['机房“示例机房二”已停用']]);
  await pool.query('update sites set active = true where id = $1', [ids.freeSite]);
});

test('只填空白的，人已经填了的不动', () => {
  assert.deepEqual(fillBlank({ rack: 'R1', room: '' }, toForm({ rack: 'R2', room: 'A', siteId: 3 })), { filled: { room: 'A', siteId: '3' }, kept: ['rack'] });
  assert.equal(names(['extra.b', 'extra.a', 'rack']), '机柜、自定义字段');
});

test('建单时存档：同一个 SN 只有一条，不分大小写；再报修能带出资料和以前的工单', async () => {
  assert.deepEqual(await bySn('sn-same'), { device: null, rows: [] });
  const made = [];
  for (let i = 0; i < 6; i++) made.push(await newTicket({ deviceSn: i % 2 ? 'SN-SAME' : 'sn-same', deviceModel: i ? null : 'NX-9', room: 'A1', rack: `R${i}`, reportedAt: hoursAgo(20 - i) }));
  await newTicket({ deviceSn: 'SN-SAME-2' });
  const r = await bySn(' SN-SAME ');
  assert.deepEqual([r.device.model, r.device.rack, r.device.siteId, r.device.projectId], ['NX-9', 'R5', ids.freeSite, ids.project], '型号没填时留着以前的，位置用最近一次的');
  assert.deepEqual(r.rows.map((x: any) => x.id), made.slice(1).reverse().map((x) => x.id), '最多 5 张，最近的在前');
  assert.equal((await ok('l2', 'GET', '/devices?q=sn-same')).total, 2);
  assert.equal((await call('l1a', 'GET', '/devices/by-sn?sn=SN-SAME')).status, 403);
});

test('改工单里的位置会更新档案；改很久以前的工单不会盖掉新的位置；换了机房不留旧机柜', async () => {
  const old = await newTicket({ deviceSn: 'SN-MOVE', room: 'A1', rack: 'R1', reportedAt: hoursAgo(50) });
  const now = await newTicket({ deviceSn: 'SN-MOVE', room: 'A1', rack: 'R2', reportedAt: hoursAgo(2) });
  const edit = async (id: number, patch: object) => ok('l2', 'PATCH', `/tickets/${id}`, { version: (await get(id)).version, patch });
  await edit(old.id, { rack: 'R9' });
  assert.equal((await bySn('SN-MOVE')).device.rack, 'R2');
  await edit(now.id, { rack: 'R3' });
  assert.equal((await bySn('SN-MOVE')).device.rack, 'R3');
  await edit(now.id, { siteId: ids.site, rack: null });
  const d = (await bySn('SN-MOVE')).device;
  assert.deepEqual([d.siteId, d.rack], [ids.site, null]);
  await ok('tam', 'POST', `/tickets/${now.id}/cancel`, { reason: '重复' });
  assert.deepEqual((await bySn('SN-MOVE')).rows.map((x: any) => x.id), [old.id], '不列已取消的');
});

test('设备档案可以查、可以改；一线看不到；同时建单也只有一条', async () => {
  await Promise.all([1, 2, 3, 4].map(() => newTicket({ deviceSn: 'SN-RACE', rack: 'R1' })));
  const { rows, total } = await ok('keeper', 'GET', '/devices?q=SN-RACE');
  assert.deepEqual([total, rows[0].tickets], [1, 4]);
  const one = await ok('keeper', 'GET', `/devices/${rows[0].id}`);
  assert.equal(one.tickets.length, 4);
  assert.equal((await call('keeper', 'PATCH', `/devices/${one.id}`, { note: 'x' })).status, 403);
  await ok('l2', 'PATCH', `/devices/${one.id}`, { deviceModel: 'NX-1', siteId: ids.site, note: '电源换过两次' });
  assert.deepEqual((({ model, siteId, rack, note }) => ({ model, siteId, rack, note }))(await ok('tam', 'GET', `/devices/${one.id}`)), { model: 'NX-1', siteId: ids.site, rack: 'R1', note: '电源换过两次' });
  assert.equal((await ok('tam', 'GET', `/devices?q=${encodeURIComponent('换过两次')}&site=${ids.site}`)).total, 1);
  assert.equal((await ok('tam', 'GET', '/devices?q=100%25')).total, 0, '百分号当普通文字');
  for (const [m, u] of [['GET', '/devices'], ['GET', `/devices/${one.id}`], ['PATCH', `/devices/${one.id}`]] as const) assert.equal((await call('l1a', m, u, m === 'PATCH' ? { note: 'x' } : undefined)).status, 403);
  assert.equal((await call('tam', 'PATCH', '/devices/999999', { note: 'x' })).status, 404);
  assert.equal((await call('tam', 'PATCH', `/devices/${one.id}`, { siteId: 999999 })).status, 400);
});

test('设备页手工改过的内容，改旧工单不会盖掉；改最近那张工单只更新改了的那一项', async () => {
  const base = { deviceSn: 'SN-HAND', deviceModel: 'NX-1', siteId: ids.site, room: 'A', rack: 'R1' };
  const old = await newTicket({ ...base, reportedAt: hoursAgo(50) });
  const last = await newTicket({ ...base, reportedAt: hoursAgo(5) });
  const { device } = await bySn('SN-HAND');
  await ok('tam', 'PATCH', `/devices/${device.id}`, { deviceModel: '手工改的', rack: 'R9' });
  const edit = async (id: number, patch: object) => ok('tam', 'PATCH', `/tickets/${id}`, { version: (await get(id)).version, patch });
  const now = async () => { const d = (await bySn('SN-HAND')).device; return [d.model, d.rack, d.uPosition]; };
  await edit(old.id, { uPosition: '3' });
  assert.deepEqual(await now(), ['手工改的', 'R9', null]);
  await edit(last.id, { uPosition: '7' });
  assert.deepEqual(await now(), ['手工改的', 'R9', '7']);
  await edit(last.id, { contact: '无关的修改' });
  assert.deepEqual(await now(), ['手工改的', 'R9', '7']);
});

test('SN 填错又改正后，错的那条档案可以删；还有工单的不能删', async () => {
  const t = await newTicket({ deviceSn: 'SN-WRONG' });
  const wrong = (await bySn('SN-WRONG')).device.id;
  assert.equal((await call('tam', 'DELETE', `/devices/${wrong}`)).status, 400);
  await ok('tam', 'PATCH', `/tickets/${t.id}`, { version: 1, patch: { deviceSn: 'SN-RIGHT' } });
  assert.equal((await call('keeper', 'DELETE', `/devices/${wrong}`)).status, 403);
  await ok('tam', 'DELETE', `/devices/${wrong}`);
  assert.equal((await bySn('SN-WRONG')).device, null);
  assert.ok((await bySn('SN-RIGHT')).device);
});

test('没有标题：列表显示故障类型，没有类型时是描述第一行；两样都没有不能建单', async () => {
  const s = async (x: Record<string, unknown>) => (await get((await newTicket(x)).id)).summary;
  assert.equal(await s({ faultTypes: ['硬盘故障', '背板故障'], description: '第一行' }), '硬盘故障、背板故障');
  assert.equal(await s({ description: '\n  电源告警\n第二行' }), '电源告警');
  const r = await call('tam', 'POST', '/tickets', { sr: 'SR-NONE', projectId: ids.project, siteId: ids.freeSite, reportedAt: hoursAgo(1) });
  assert.equal(r.status, 400); assert.match(r.body.message, /故障类型和故障描述至少填一个/);
  assert.equal((await call('tam', 'POST', '/tickets', { sr: 'SR-NONE', projectId: ids.project, siteId: ids.freeSite, reportedAt: hoursAgo(1), description: '  \n ' })).status, 400);
  const t = await newTicket({ faultTypes: ['硬盘故障'], description: '' });
  assert.equal((await call('tam', 'PATCH', `/tickets/${t.id}`, { version: 1, patch: { faultTypes: [], description: ' ' } })).status, 400);
  await pool.query(`update tickets set fault_types = '{}', title = '旧标题' where id = $1`, [t.id]);
  await ok('tam', 'PATCH', `/tickets/${t.id}`, { version: 1, patch: { contact: '旧工单照样能改别的' } });
});

test('SOP 收原文件：Word、Excel、PPT、PDF 都能传，内容不对的不收，Office 文件按下载打开', async () => {
  const t = await newTicket();
  const docx = zip({ '[Content_Types].xml': '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>', 'word/document.xml': '<w:document/>' });
  const pptx = zip({ '[Content_Types].xml': '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>', 'ppt/presentation.xml': '<p:presentation/>' });
  const a = await upload('tam', t.id, 'kind=sop', docx, '换盘步骤.docx');
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal((await upload('l2', t.id, 'kind=sop', pptx, '换盘.pptx')).status, 201);
  const pdf = await upload('tam', t.id, 'kind=sop', Buffer.from('%PDF-1.4\n%%EOF\n'), 'a.pdf');
  assert.equal(pdf.status, 201);
  for (const [data, name] of [[Buffer.from('MZ\u0000\u0001程序'), 'a.docx'], [zip({ 'a.txt': 'x' }), 'a.docx'], [Buffer.from('<html><script>1</script>'), 'a.html']] as const) {
    assert.equal((await upload('tam', t.id, 'kind=sop', data, name)).status, 400, name);
  }
  assert.equal((await upload('tam', t.id, 'kind=other', docx, 'a.docx')).status, 400, '别的附件还是只收图片和 PDF');
  const files = (await get(t.id)).attachments.filter((x: any) => x.kind === 'sop');
  assert.deepEqual(files.map((x: any) => x.filename).sort(), ['a.pdf', '换盘.pptx', '换盘步骤.docx'].sort());
  const word = await call('tam', 'GET', `/attachments/${a.body.id}`);
  assert.match(word.headers['content-disposition'], /^attachment;/); assert.equal(word.headers['x-content-type-options'], 'nosniff');
  assert.match((await call('tam', 'GET', `/attachments/${pdf.body.id}`)).headers['content-disposition'], /^inline;/);
  assert.equal((await call('l1a', 'GET', `/attachments/${a.body.id}`)).status, 404, '看不到工单就看不到它的 SOP');
});

test('SOP 是 TXT 时写明编码，UTF-8 和 GBK 的中文打开都不是乱码', async () => {
  const t = await newTicket();
  for (const [data, charset] of [[Buffer.from('第一步 核对槽位'), 'utf-8'], [Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xb2, 0xbd]), 'gbk']] as const) {
    const f = await upload('tam', t.id, 'kind=sop', data, '步骤.txt');
    assert.equal(f.status, 201, JSON.stringify(f.body));
    assert.equal((await call('tam', 'GET', `/attachments/${f.body.id}`)).headers['content-type'], `text/plain; charset=${charset}`);
  }
});

test('大批导入途中数据库的统计不准时，存设备档案也不会变慢', async () => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`insert into tickets (number, sr, project_id, site_id, reported_at, device_sn) select 'BULK'||g, 'BULK'||g, $1, $2, now(), 'BULK'||g from generate_series(1, 20000) g`, [ids.project, ids.site]);
    await pool.query('analyze tickets'); // 别的连接看不到还没提交的 2 万行，统计里的行数差得很远
    const all = (await c.query(`select id from tickets where sr like 'BULK%'`)).rows.map((r) => r.id as number);
    await c.query(`set local statement_timeout = '10s'`);
    await syncDevices(c, all);
    assert.equal((await c.query(`select count(*)::int n from devices where sn like 'BULK%'`)).rows[0].n, 20000);
  } finally {
    await c.query('rollback');
    c.release();
  }
});

test('迁移 026：旧标题、优先级和 SOP 链接都留着，待工人改成已预约，设备从旧工单建档，客户的 P3 规则变成默认', async () => {
  const { readdir } = await import('node:fs/promises');
  const dir = new URL('../migrations/', import.meta.url);
  await pool.query('drop schema public cascade; create schema public');
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  for (const n of names.filter((n) => n < '026')) await pool.query(await readFile(new URL(n, dir), 'utf8'));
  const project = (await insert(pool, 'projects', { code: 'OLD', name: '旧项目', vendor: '示例厂商', country: '新加坡' }) as any).id;
  const site = (await insert(pool, 'sites', { code: 'OLD', name: '旧机房', country: '新加坡' }) as any).id;
  const base = { projectId: project, siteId: site, reportedAt: hoursAgo(9), deviceSn: 'Sn-Old', rack: 'R1' };
  const a = (await insert(pool, 'tickets', { ...base, number: 'WO-1', sr: 'S-1', title: '旧标题', priority: 'P1', sopUrl: 'https://example.com/sop', status: 'waiting_worker', deviceModel: 'NX-1' }) as any).id;
  await insert(pool, 'tickets', { ...base, number: 'WO-2', sr: 'S-2', title: '新一点', status: 'new', deviceSn: 'SN-OLD', rack: 'R2', reportedAt: hoursAgo(1) });
  const policy = (await pool.query('select id from sla_policies order by id limit 2')).rows.map((r: any) => r.id);
  const cust = (await insert(pool, 'end_customers', { name: '旧客户' }) as any).id, both = (await insert(pool, 'end_customers', { name: '有默认的' }) as any).id;
  await pool.query(`insert into customer_sla (customer_id, priority, sla_policy_id) values ($1, 'P1', $3), ($1, 'P3', $4), ($2, null, $3), ($2, 'P3', $4)`, [cust, both, ...policy]);
  await insert(pool, 'users', { username: 'old', name: '旧用户', roles: ['tam'], passwordHash: 'x' });
  await pool.query(`insert into saved_views (owner_id, name, query) values (1, '旧视图', '{"status":"new,scheduled,waiting_worker","open":"1"}')`);
  await pool.query(`insert into import_templates (name, mapping) values ('旧模板', '{"工单":"sr","级别":"priority","不要的":null}')`);
  await pool.query(await readFile(new URL('026_form_feedback.sql', dir), 'utf8'));
  assert.deepEqual((await pool.query('select query from saved_views')).rows[0].query, { status: 'new,scheduled', open: '1' });
  assert.deepEqual((await pool.query('select mapping from import_templates')).rows[0].mapping, { 工单: 'sr', 不要的: null });
  const t = (await pool.query('select title, summary, priority, sop_url, status from tickets where id = $1', [a])).rows[0];
  assert.deepEqual({ ...t }, { title: '旧标题', summary: '旧标题', priority: 'P1', sop_url: 'https://example.com/sop', status: 'scheduled' });
  assert.deepEqual((await pool.query('select upper(sn) sn, model, rack from devices')).rows, [{ sn: 'SN-OLD', model: 'NX-1', rack: 'R2' }]);
  assert.deepEqual((await pool.query('select customer_id c, sla_policy_id p from customer_sla where priority is null order by 1')).rows, [{ c: cust, p: policy[1] }, { c: both, p: policy[1] }], '有 P3 规则的用 P3，截止时间不会悄悄放宽');
  assert.deepEqual((await pool.query('select priority from customer_sla where customer_id = $1 and sla_policy_id = $2 order by 1', [both, policy[0]])).rows.map((r: any) => r.priority), ['P1', 'P2', 'P4'], '原来的默认规则还查得到');
});
