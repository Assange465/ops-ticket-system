import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';

const { TEMPLATE_VARIABLES, buildRenderContext, renderTemplate } = await import('../src/messages.ts');

before(async () => {
  await setup();
  ids.cust = (await insert<{ id: number }>(pool, 'end_customers', { name: '示例客户甲' })).id;
  await pool.query('update projects set end_customer_id = $1 where id = $2', [ids.cust, ids.project]);
  ids.la = (await insert<{ id: number }>(pool, 'sites', { code: 'US1', name: '示例机房西', country: '美国', timezone: 'America/Los_Angeles', onsiteConfirmRequired: false })).id;
});
after(teardown);

const tpl = (body: string, extra: Record<string, unknown> = {}) => ok('tam', 'POST', '/message-templates', { name: '示例模板', purpose: '其他', body, ...extra });
const make = (id: number, q: string, as = 'tam') => ok(as, 'GET', `/tickets/${id}/messages?${q}`);
const ALL = TEMPLATE_VARIABLES.map((v) => `${v.name}={{${v.name}}}`).join('\n');

/** 直接写库，时间才能固定 */
async function visit(ticketId: number, extra: Record<string, unknown>) {
  const seq = (await pool.query('select coalesce(max(seq), 0) + 1 n from visits where ticket_id = $1', [ticketId])).rows[0].n;
  return (await insert<{ id: number }>(pool, 'visits', { ticketId, seq, engineerId: ids.l1a, status: 'finished', ...extra })).id;
}

test('变量全部填好，时间按机房时区并写明时区', async () => {
  const t = await newTicket({ sr: 'SR-SECRET-1', description: '电源告警', deviceSn: 'DEVSN001', deviceModel: '示例型号', faultTypes: ['电源'], room: 'A1', rack: 'R2', uPosition: '10' });
  const v = await visit(t.id, { scheduledAt: '2026-05-01T01:00:00Z', arrivedAt: '2026-05-01T01:10:00Z', leftAt: '2026-05-01T03:00:00Z', result: 'fixed', findings: '电源坏了', actionTaken: '换了电源', nextPlan: '观察一天', externalPeople: '示例外部甲' });
  await insert(pool, 'parts', { ticketId: t.id, name: '电源模块', pn: 'PN-1', qty: 1, sn: 'NEWSN01', badSn: 'BADSN01', status: 'picked', pickedByExternal: '示例领件人' });
  await pool.query(`update sites set address = '示例路 1 号' where id = $1`, [ids.freeSite]);
  await pool.query(`update tickets set sla_due_at = '2026-05-03T00:00:00Z' where id = $1`, [t.id]);
  const m = await tpl(ALL, { includeSensitive: true });
  const { text } = await make(t.id, `templateId=${m.id}&visitId=${v}`);
  assert.ok(!/未填写|null|undefined|\{\{/.test(text), text);
  assert.match(text, /到场时间=2026-05-01 09:10 \(Asia\/Singapore\)/);
  assert.match(text, /- 电源模块（PN：PN-1，新件 SN：NEWSN01，坏件 SN：BADSN01，取件人：示例领件人）/);
  assert.match(text, /处理结果=已修好/);
});

test('变量全部为空时显示未填写，条件段落整段不显示', () => {
  const text = renderTemplate(`${ALL}\n{{#下步计划}}\n下步：{{下步计划}}\n{{/下步计划}}\n结尾 {{自定义.no_such}}`, buildRenderContext({}, null, [], true));
  assert.ok(!/null|undefined|\{\{|下步：/.test(text), text);
  assert.match(text, /SR=未填写/);
  assert.match(text, /\n结尾 未填写$/);
});

test('写错的变量名和没配对的条件段落在保存时报错，并指出是哪一个', async () => {
  const bad = async (body: string) => { const r = await call('tam', 'POST', '/message-templates', { name: 'x', purpose: '其他', body }); assert.equal(r.status, 400); return JSON.stringify(r.body); };
  assert.match(await bad('{{工单编码}} {{SR}}'), /工单编码/);
  assert.match(await bad('{{#SR}}没有结束'), /SR/);
  assert.match(await bad('{{#SR}}a{{/标题}}'), /标题/);
  assert.match(await bad('{{constructor}}'), /constructor/);
});

test('内容里有 {{SR}} 时原样输出，不会再次替换', async () => {
  const t = await newTicket({ sr: 'SR-SECRET-2', description: '标题带 {{SR}} 字样' });
  const m = await tpl('{{标题}}');
  assert.equal((await make(t.id, `templateId=${m.id}&includeSensitive=true`)).text, '标题带 {{SR}} 字样');
});

test('去掉敏感内容后，自由填写的文字里也搜不到 SR、SN、客户名和姓名', async () => {
  const t = await newTicket({ sr: 'SR-SECRET-3', description: '示例客户甲 SR-SECRET-3 掉电', deviceSn: 'DEVSN003' });
  const v = await visit(t.id, { arrivedAt: '2026-05-01T01:10:00Z', findings: '测试l1a 看到 devsn003 掉电，换下 BADSN03', actionTaken: '示例外部乙 协助', externalPeople: '示例外部乙' });
  await pool.query(`update visits set extra = '{"who":"测试l1a 交接"}' where id = $1`, [v]);
  await insert(pool, 'parts', { ticketId: t.id, name: '电源 NEWSN03', qty: 1, sn: 'NEWSN03', badSn: 'BADSN03', status: 'picked', pickedBy: ids.l1a });
  const m = await tpl(`${ALL}\n{{自定义.who}}`);
  const r = await make(t.id, `templateId=${m.id}&visitId=${v}`);
  assert.equal(r.includeSensitive, false, '默认按模板设置');
  assert.ok(!/SR-SECRET-3|SN003|SN03|示例客户甲|测试l1a|示例外部乙/i.test(r.text), r.text);
  assert.match(r.text, /SR=（略）/);
  assert.match((await make(t.id, `templateId=${m.id}&visitId=${v}&includeSensitive=true`)).text, /SR-SECRET-3/);
});

test('默认选范围最窄的模板；停用的不出现；改模板要带对版本', async () => {
  const t = await newTicket({ siteId: ids.la });
  const m = await tpl('只给这个机房', { siteIds: [ids.la], country: '美国' });
  assert.equal((await make(t.id, '')).templateId, m.id);
  const patched = await ok('tam', 'PATCH', `/message-templates/${m.id}`, { version: 1, active: false });
  assert.equal(patched.version, 2);
  assert.ok(!(await make(t.id, '')).templates.some((x: any) => x.id === m.id));
  assert.equal((await call('tam', 'PATCH', `/message-templates/${m.id}`, { version: 1, active: true })).status, 409);
});

test('日报按机房时区算当天，按机房分组；没有权限返回 403', async () => {
  const a = await newTicket({ description: '新加坡的' });
  const b = await newTicket({ siteId: ids.la, description: '美国的' });
  // UTC 6 月 1 日 17:00：新加坡已经是 6 月 2 日，洛杉矶还是 6 月 1 日
  await visit(a.id, { arrivedAt: '2026-06-01T17:00:00Z' });
  await visit(b.id, { arrivedAt: '2026-06-01T17:00:00Z' });
  const one = await ok('tam', 'GET', '/messages/daily?day=2026-06-01');
  const two = await ok('tam', 'GET', '/messages/daily?day=2026-06-02');
  assert.deepEqual(one.groups.map((g: any) => g.siteName), ['示例机房西']);
  assert.deepEqual(two.groups.map((g: any) => g.siteName), ['示例机房二']);
  assert.match(two.text, /新加坡的/);
  for (const who of ['l1a', 'l2', 'keeper']) assert.equal((await call(who, 'GET', '/messages/daily?day=2026-06-01')).status, 403, who);
});

test('日报最多 200 条，超过时说明还有多少条', async () => {
  const t = await newTicket();
  await pool.query(`insert into visits (ticket_id, seq, engineer_id, status, arrived_at) select $1, g, $2, 'finished', '2026-07-01T04:00:00Z' from generate_series(1, 203) g`, [t.id, ids.l1a]);
  const r = await ok('tam', 'GET', '/messages/daily?day=2026-07-01');
  assert.deepEqual([r.total, r.shown, r.omittedCount], [203, 200, 3]);
  assert.match(r.text, /还有 3 条没有列出/);
});

test('记为已发送只存谁、什么时候、哪个模板、发到哪里；看不到的工单返回 404', async () => {
  const t = await newTicket();
  const m = await tpl('正文内容');
  const url = `/tickets/${t.id}/message-logs`;
  await ok('l2', 'POST', url, { templateId: m.id, templateName: '示例模板', target: '示例群' });
  assert.equal((await call('l2', 'POST', url, { templateName: 'x', target: 'y', text: '正文' })).status, 400);
  const { rows } = await ok('l2', 'GET', url);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sentByName, '测试l2');
  await ok('tam', 'DELETE', `/message-templates/${m.id}`);
  assert.equal((await ok('l2', 'GET', url)).rows[0].templateName, '示例模板', '删掉模板后记录还在');
  for (const u of [url, `/tickets/${t.id}/messages`]) assert.equal((await call('l1a', 'GET', u)).status, 404);
  assert.equal((await call('l1a', 'GET', '/message-templates')).status, 403);
  assert.equal((await call('l2', 'POST', '/message-templates', { name: 'x', purpose: '其他', body: 'x' })).status, 403);
});
