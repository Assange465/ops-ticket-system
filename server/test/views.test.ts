// 工单列表：更多筛选、保存视图、数量和快速查找
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DateTime } from 'luxon';
import { call, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';
const { config } = await import('../src/config.ts');
const { chipsOf, cleanText, hasFilter, needsNames, queryOf, same, without } = await import('../../web/src/views/filters.ts');

const HOUR = 3600_000;
const iso = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
/** 系统时区里从今天起第 n 天的 12 点 */
const noon = (n: number) => DateTime.now().setZone(config.timezone).startOf('day').plus({ days: n, hours: 12 });
const list = async (q: string, who = 'tam') => (await ok(who, 'GET', `/tickets?size=200&${q}`)).rows.map((r: any) => r.id as number);
const sorted = (a: number[]) => [...a].sort((x, y) => x - y);
const visit = (id: number, body: object) => ok('tam', 'POST', `/tickets/${id}/visits`, body);
const views = async (who: string) => ok(who, 'GET', '/views');
const save = async (who: string, name: string, query: object, shared = false) => (await ok(who, 'POST', '/views', { name, query, shared })).key as string;
const idOf = (key: string) => Number(key.slice(1));
const T: Record<string, number> = {};

before(async () => {
  await setup();
  ids.customer = (await insert(pool, 'end_customers', { name: '示例客户甲' }) as any).id;
  ids.my = (await insert(pool, 'sites', { code: 'MY', name: '示例机房三', country: '马来西亚', timezone: 'Asia/Kuala_Lumpur', onsiteConfirmRequired: false }) as any).id;
  ids.p2 = (await insert(pool, 'projects', { code: 'P2', name: '示例项目乙', vendor: '示例厂商乙', country: '马来西亚', endCustomerId: ids.customer }) as any).id;
  T.a = (await newTicket({ description: '甲' })).id;                                                    // 新加坡，TAM 是 tam，没派人
  T.b = (await newTicket({ description: '乙', projectId: ids.p2, siteId: ids.my })).id;                 // 马来西亚，没有 TAM
  T.c = (await newTicket({ description: '丙', l2Id: ids.l2 })).id;                                      // 今天上门
  T.d = (await newTicket({ description: '丁', projectId: ids.p2, siteId: ids.my })).id;                 // 三天后上门，另一个工程师
  await pool.query('update tickets set tam_id = null where id = any($1)', [[T.b, T.d]]);
  await visit(T.c, { engineerId: ids.l1a, scheduledAt: noon(0).toISO() });
  await visit(T.d, { engineerId: ids.l1b, scheduledAt: noon(3).toISO() });
});
after(teardown);

test('新的筛选条件，单独用和一起用', async () => {
  const { a, b, c, d } = T as Record<string, number>;
  assert.deepEqual(sorted(await list(`country=${encodeURIComponent('马来西亚')}`)), [b, d]);
  assert.deepEqual(sorted(await list(`country=${encodeURIComponent('马来西亚,新加坡')}`)), [a, b, c, d]);
  assert.deepEqual(sorted(await list('tam=none')), [b, d]);
  assert.deepEqual(sorted(await list(`tam=${ids.tam}`)), [a, c]);
  assert.deepEqual(await list(`l2=${ids.l2}`), [c]);
  assert.deepEqual(await list(`engineer=${ids.l1a}`), [c]);
  assert.deepEqual(sorted(await list(`customer=${ids.customer}`)), [b, d]);
  assert.deepEqual(sorted(await list('waitingOn=tam')), [a, b]);
  assert.deepEqual(sorted(await list('waitingOn=l1')), [c, d]);
  assert.deepEqual(sorted(await list('waitingOn=tam,l1')), [a, b, c, d]);
  assert.deepEqual(await list('visitIn=today'), [c]);
  assert.deepEqual(await list('visitIn=tomorrow'), []);
  assert.deepEqual(sorted(await list('visitIn=week')), [c, d]);
  assert.deepEqual(await list(`visitFrom=${noon(3).toISODate()}&visitTo=${noon(3).toISODate()}`), [d]);
  assert.deepEqual(await list(`visitFrom=${noon(1).toISODate()}`), [d]);
  assert.deepEqual(await list(`visitTo=${noon(0).toISODate()}`), [c]);
  assert.deepEqual(await list(`tam=none&waitingOn=l1&engineer=${ids.l1b}&visitIn=week`), [d]);
  assert.deepEqual(await list(`tam=none&engineer=${ids.l1a}`), []);
  assert.deepEqual((await list('sort=visit')).slice(0, 2), [c, d], '上门早的在前，没有预约的在后');
  for (const bad of ['tam=abc', 'waitingOn=boss', 'visitIn=someday', 'visitFrom=2026-13-01', 'customer=-1']) assert.equal((await call('tam', 'GET', `/tickets?${bad}`)).status, 400, bad);
});

test('只看当前这次上门：改派和取消以后跟着变', async () => {
  const { id } = await newTicket();
  const v = (await visit(id, { engineerId: ids.l1a, scheduledAt: noon(5).toISO() })).id;
  assert.ok((await list(`engineer=${ids.l1a}`)).includes(id));
  await ok('tam', 'POST', `/tickets/${id}/visits/${v}/cancel`, { reason: '改期' });
  assert.ok(!(await list(`engineer=${ids.l1a}`)).includes(id));
  await visit(id, { engineerId: ids.l1b, scheduledAt: noon(6).toISO() });
  assert.ok((await list(`engineer=${ids.l1b}`)).includes(id));
  assert.ok(!(await list(`visitTo=${noon(5).toISODate()}`)).includes(id));
  await ok('tam', 'POST', `/tickets/${id}/cancel`, { reason: '测试完' });
});

test('列表和导出按同样的条件、同样的顺序', async () => {
  for (const q of ['tam=none', 'waitingOn=l1&sort=visit', 'visitIn=week&sort=visit', `customer=${ids.customer}`, `country=${encodeURIComponent('马来西亚')}&open=1`]) {
    const want = (await ok('tam', 'GET', `/tickets?size=200&${q}`)).rows.map((r: any) => r.sr);
    const csv = (await call('tam', 'GET', `/export?${q}`)).body as string;
    assert.deepEqual(csv.trim().split('\n').slice(1).map((l) => l.replace(/^\uFEFF/, '').split(',')[0]!.replaceAll('"', '')), want, q);
  }
});

test('自己的视图别人看不到也改不了', async () => {
  const key = await save('tam', '马来西亚的', { country: '马来西亚', page: '' });
  const mine = (await views('tam')).rows.find((v: any) => v.key === key);
  assert.deepEqual([mine.name, mine.query, mine.mine, mine.shared], ['马来西亚的', { country: '马来西亚' }, true, false]);
  assert.ok(!(await views('l2')).rows.some((v: any) => v.key === key));
  assert.ok(!(await views('admin')).rows.some((v: any) => v.key === key), '管理员也看不到别人没共享的');
  for (const who of ['l2', 'admin']) {
    assert.equal((await call(who, 'PATCH', `/views/${idOf(key)}`, { name: '改名' })).status, 404);
    assert.equal((await call(who, 'DELETE', `/views/${idOf(key)}`)).status, 404);
  }
  assert.equal((await call('tam', 'POST', '/views', { name: '马来西亚的', query: {} })).status, 409);
  await ok('tam', 'PATCH', `/views/${idOf(key)}`, { name: '马来西亚未结单', query: { country: '马来西亚', open: '1' } });
  assert.deepEqual((await views('tam')).rows.find((v: any) => v.key === key).query, { country: '马来西亚', open: '1' });
  await ok('tam', 'DELETE', `/views/${idOf(key)}`);
  assert.equal((await call('tam', 'DELETE', `/views/${idOf(key)}`)).status, 404);
});

test('共享要有权限，只有创建人和管理员能改', async () => {
  for (const who of ['l2', 'keeper', 'l1a']) assert.equal((await call(who, 'POST', '/views', { name: '共享', query: {}, shared: true })).status, 403);
  const own = await save('l2', '我的审核', { status: 'pending_review' });
  assert.equal((await call('l2', 'PATCH', `/views/${idOf(own)}`, { shared: true })).status, 403);

  const key = await save('tam', '大家的', { open: '1' }, true);
  const seen = (await views('l2')).rows.find((v: any) => v.key === key);
  assert.deepEqual([seen.shared, seen.mine, seen.canEdit, seen.owner], [true, false, false, '测试tam']);
  assert.equal((await call('l2', 'PATCH', `/views/${idOf(key)}`, { name: '改名' })).status, 403);
  assert.equal((await call('l2', 'DELETE', `/views/${idOf(key)}`)).status, 403);
  await ok('admin', 'PATCH', `/views/${idOf(key)}`, { name: '大家的未结单' });
  assert.equal((await views('l2')).rows.find((v: any) => v.key === key).name, '大家的未结单');
  await ok('tam', 'PATCH', `/views/${idOf(key)}`, { shared: false });
  assert.ok(!(await views('l2')).rows.some((v: any) => v.key === key));
});

test('共享视图只共享条件：一线只看到派给自己的，“我的”换人后结果不同', async () => {
  const all = await save('tam', '共享全部', { open: '1' }, true);
  const mine = await save('tam', '共享我的', { open: '1', mine: '1' }, true);
  const counts = async (who: string) => (await ok(who, 'GET', '/views/counts')).counts;
  const [tam, l1a, l1b] = [await counts('tam'), await counts('l1a'), await counts('l1b')];
  assert.equal(tam[all], 4);
  assert.equal(l1a[all], 1);
  assert.deepEqual(await list('open=1', 'l1a'), [T.c]);
  assert.deepEqual([tam[mine], l1a[mine], l1b[mine]], [2, 1, 1]);
  assert.deepEqual((await views('l1a')).rows.find((v: any) => v.key === mine).query, { open: '1', mine: '1' }, '不会存成创建人的 id');
  // 一线没有项目和客户名单，也没有按 TAM 分的内置视图
  const l1 = await views('l1a');
  assert.ok(!l1.rows.some((v: any) => ['no-tam', 'customer', 'mine'].includes(v.key)));
  assert.deepEqual((await ok('l1a', 'GET', `/views/names?project=${ids.p2}&customer=${ids.customer}`)).names, {});
  for (const k of [all, mine]) await ok('tam', 'DELETE', `/views/${idOf(k)}`);
});

test('每个视图的数量和列表的总数一致，数到 100 就停', async () => {
  const { rows } = await views('tam');
  const { counts } = await ok('tam', 'GET', '/views/counts');
  for (const v of rows) assert.equal(counts[v.key], (await ok('tam', 'GET', `/tickets?${new URLSearchParams(v.query)}`)).total, v.name);
});

test('不认识的和写错的条件不能存；名称最多 20 个字；多余字段被拒绝', async () => {
  const bad = async (body: object) => assert.equal((await call('tam', 'POST', '/views', { name: '不行', query: {}, ...body })).status, 400, JSON.stringify(body));
  await bad({ query: { status: 'new', drop: 'x' } });
  await bad({ query: { page: '2' } });
  await bad({ query: { ids: '1,2' } });
  await bad({ query: { from: '昨天' } });
  await bad({ query: { sort: 'match' } });
  await bad({ query: { status: ['new'] } });
  await bad({ name: '一'.repeat(21) });
  await bad({ name: '  ' });
  await bad({ ownerId: ids.l2 });
});

test('以前存的条件后来不能用了：视图照常打开，并说明', async () => {
  const { rows: [v] } = await pool.query(`insert into saved_views (owner_id, name, query) values ($1, '旧视图', '{"open":"1","gone":"x","sla":"overdue","visitIn":"nextYear"}') returning id`, [ids.tam]);
  const old = (await views('tam')).rows.find((x: any) => x.id === v.id);
  assert.deepEqual([old.query, old.dropped], [{ open: '1', sla: 'overdue' }, true]);
  assert.equal(typeof (await ok('tam', 'GET', '/views/counts')).counts[old.key], 'number');
  await ok('tam', 'DELETE', `/views/${v.id}`);
});

test('条件里的项目和人停用后照常打开，并写明是哪一个', async () => {
  const gone = (await insert(pool, 'users', { username: 'gone', name: '测试离职', roles: ['l1'], passwordHash: 'x', active: false }) as any).id;
  const key = await save('tam', '停用的', { project: String(ids.p2), engineer: String(gone) });
  await pool.query('update projects set active = false where id = $1', [ids.p2]);
  const v = (await views('tam')).rows.find((x: any) => x.key === key);
  assert.deepEqual(v.inactive.sort(), ['测试离职', '示例项目乙'].sort());
  assert.deepEqual((await ok('tam', 'GET', `/views/names?engineer=${gone}&status=new`)).names, { engineer: { id: gone, name: '测试离职', active: false } });
  assert.equal((await call('tam', 'GET', `/tickets?${new URLSearchParams(v.query)}`)).status, 200);
  await pool.query('update projects set active = true where id = $1', [ids.p2]);
  await ok('tam', 'DELETE', `/views/${idOf(key)}`);
});

test('默认、隐藏和顺序各人各记，每人只有一个默认', async () => {
  const key = await save('tam', '默认用的', { open: '1', sort: 'due' }, true);
  await ok('l2', 'PUT', '/views/prefs', { default: key, hidden: ['customer', 'v99999'], sorted: [key, 'sla'] });
  await ok('tam', 'PUT', '/views/prefs', { default: 'open', hidden: [], sorted: [] });
  let l2 = await views('l2');
  assert.equal(l2.default, key);
  assert.deepEqual(l2.rows.slice(0, 2).map((v: any) => v.key), [key, 'sla']);
  assert.deepEqual(l2.rows.filter((v: any) => v.hidden).map((v: any) => v.key), ['customer']);
  assert.ok(!('customer' in (await ok('l2', 'GET', '/views/counts')).counts), '隐藏的不数');
  assert.equal((await views('tam')).default, 'open');
  await ok('l2', 'PUT', '/views/prefs', { default: 'sla', hidden: [], sorted: [] });
  assert.equal((await views('l2')).default, 'sla');
  assert.equal((await call('l2', 'PUT', '/views/prefs', { default: 'v99999', hidden: [], sorted: [] })).status, 400);
  assert.equal((await call('l2', 'PUT', '/views/prefs', { default: 'sla', hidden: ['sla'], sorted: [] })).status, 400);
  // 创建人删掉以后，把它当默认的人回到没有默认
  await ok('l2', 'PUT', '/views/prefs', { default: key, hidden: [], sorted: [] });
  await ok('tam', 'DELETE', `/views/${idOf(key)}`);
  l2 = await views('l2');
  assert.equal(l2.default, null);
});

test('每人最多 30 个，同时存也不会超过', async () => {
  const had = (await views('keeper')).rows.filter((v: any) => v.mine).length;
  assert.equal(had, 0);
  for (let i = 0; i < 28; i++) await save('keeper', `视图 ${i}`, { open: '1' });
  const r = await Promise.all([1, 2, 3, 4].map((i) => call('keeper', 'POST', '/views', { name: `同时 ${i}`, query: {} })));
  assert.deepEqual(r.map((x) => x.status).sort(), [201, 201, 400, 400]);
  assert.match(r.find((x) => x.status === 400)!.body.message, /最多存 30 个/);
});

test('快速查找：编号完全一样的排第一，结了单也能找到；% 和 _ 按普通文字', async () => {
  const find = async (q: string, who = 'tam') => (await ok(who, 'GET', `/tickets?sort=match&size=10&q=${encodeURIComponent(q)}`)).rows.map((r: any) => r.id);
  const a = (await newTicket({ sr: 'SR-FIND-1', deviceSn: 'DEMO-SN-FIND' })).id;
  const more: number[] = [];
  for (const x of ['0', '1', '2']) more.push((await newTicket({ sr: `SR-FIND-1${x}`, description: '和 SR-FIND-1 有关' })).id);
  await pool.query(`update tickets set status = 'closed', closed_at = now(), updated_at = now() - interval '9 days' where id = $1`, [a]);
  assert.equal((await find('sr-find-1'))[0], a);
  assert.equal((await find('demo-sn-find'))[0], a);
  assert.equal((await find('SR-FIND-1')).length, 4);
  await pool.query(`insert into parts (ticket_id, name, qty, sn) values ($1, '示例内存', 1, 'PART-FIND-1')`, [more[2]]);
  await pool.query(`insert into comments (ticket_id, user_id, body) values ($1, $2, '问过 PART-FIND-1 的事')`, [more[0], ids.tam]);
  assert.equal((await find('part-find-1'))[0], more[2]);
  const pct = (await newTicket({ description: '负载 100%_满' })).id;
  assert.deepEqual(await find('100%_'), [pct]);
  assert.deepEqual(await find('%'), [pct]);
  assert.ok(!(await find('SR_FIND_1')).length);
  assert.deepEqual(await find('SR-FIND-1', 'l1a'), [], '看不到的找不到');
});

test('1 万张工单、30 多个视图，数量在 1 秒内返回', async () => {
  await pool.query(`insert into tickets (number, sr, project_id, site_id, title, status, tam_id, reported_at, sla_due_at)
    select 'WOX' || g, 'SR-X-' || g, $1, $2, '批量 ' || g, (array['new','waiting_parts','scheduled','pending_review','waiting_customer'])[1 + g % 5], case when g % 3 > 0 then $3::int end, now() - g * interval '1 minute', now() + (g % 200 - 50) * interval '1 hour'
    from generate_series(1, 10000) g`, [ids.project, ids.site, ids.tam]);
  await pool.query(`insert into visits (ticket_id, seq, engineer_id, status, scheduled_at) select id, 1, $1, 'planned', now() + (id % 400) * interval '1 hour' from tickets where number like 'WOX%' and status = 'scheduled'`, [ids.l1a]);
  await pool.query('analyze tickets; analyze visits');
  await pool.query('delete from saved_views where owner_id = $1', [ids.keeper]);
  const queries = [{ q: '批量 9999' }, { q: '没有这样的字' }, { visitIn: 'week', engineer: String(ids.l1b) }, { visitIn: 'today' }, { sla: 'overdue' }, { mine: '1' }, { country: '马来西亚' }, { waitingOn: 'l2' }];
  for (let i = 0; i < 30; i++) await save('keeper', `视图 ${i}`, { ...queries[i % queries.length], open: '1' });
  await ok('keeper', 'GET', '/views/counts');
  const t = performance.now();
  const { counts, max } = await ok('keeper', 'GET', '/views/counts');
  const ms = performance.now() - t;
  assert.equal(counts.open, 100);
  assert.equal(max, 100);
  assert.ok(ms < 1000, `用了 ${Math.round(ms)} 毫秒`);
  console.log(`# ${Object.keys(counts).length} 个视图用了 ${Math.round(ms)} 毫秒`);
});

test('网址、视图和标签之间的换算', () => {
  const q = queryOf(new URLSearchParams('view=v1&page=3&status=waiting_parts,new&tam=none&engineer=7&open=1&country=&sort=due&other=1'));
  assert.deepEqual(q, { status: 'waiting_parts,new', open: '1', tam: 'none', engineer: '7', sort: 'due' }, '页码、空的和不认识的不算条件');
  assert.ok(same(q, { ...q, status: 'new,waiting_parts' }), '选的顺序不同也一样');
  assert.ok(!same(q, { ...q, sort: 'visit' }), '排序不同算改过');
  assert.ok(!hasFilter({ sort: 'due' }) && hasFilter(q));
  const chips = chipsOf(q, { engineer: { name: '测试一线', active: false } });
  assert.deepEqual(chips.map((c) => c.label), ['状态：待备件', '状态：待派单', '未结单', '没有指定 TAM', '工程师：测试一线（已停用）'], '排序不显示成标签');
  assert.deepEqual(without(q, chips[0]!), { status: 'new' });
  assert.deepEqual(without(q, chips[2]!), { open: '' });
  assert.equal(needsNames(q), 'engineer=7', '“没有指定”不用查名字');
  assert.equal(cleanText('\u200B\u00A0 SR-1\u3000 \uFEFF'), 'SR-1');
  assert.equal(cleanText('主板\n 故障'), '主板 故障');
});
