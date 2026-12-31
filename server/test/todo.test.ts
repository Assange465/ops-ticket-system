import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DateTime } from 'luxon';
import { app, call, get, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';
const { hashPassword, createSession, COOKIE } = await import('../src/auth.ts');

const HOUR = 3600_000;
const at = (h: number) => new Date(Date.now() + h * HOUR);
const iso = (h: number) => at(h).toISOString();
const cookie: Record<string, string> = {};

/** helper 里每个角色只有一个人，这里再加几个 */
async function person(name: string, roles: string[]) {
  const u = await insert<{ id: number }>(pool, 'users', { username: name, name: `测试${name}`, roles, passwordHash: await hashPassword('correct-horse-1') });
  ids[name] = u.id;
  cookie[name] = await createSession(pool, u.id);
}
async function as(name: string, method: string, url: string, body?: object) {
  if (!cookie[name]) return call(name, method, url, body);
  const r = await app.inject({ method: method as any, url: `/api${url}`, payload: body, headers: { 'x-requested-with': 'ops' }, cookies: { [COOKIE]: cookie[name] } });
  return { status: r.statusCode, body: r.json() };
}
type Row = { ticketId: number; group: string; deadline: string | null; text?: string; nudge?: boolean; items: any[]; ticket: any };
async function todo(who: string, q = ''): Promise<{ rows: Row[] } & Record<string, any>> {
  const r = await as(who, 'GET', `/todo${q}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const kinds = async (who: string, id: number, q = '') => (await todo(who, q)).rows.find((r) => r.ticketId === id)?.items.map((i) => i.kind).sort() ?? [];
const sql = (text: string, ...args: unknown[]) => pool.query(text, args);
/** 直接改时间，用来模拟过了几个小时 */
const setVisit = (id: number, col: string, v: unknown) => sql(`update visits set ${col} = $2 where id = $1`, id, v);
const plan = async (id: number, h: number, extra: object = {}) => (await ok('tam', 'POST', `/tickets/${id}/visits`, { engineerId: ids.l1a, scheduledAt: iso(h), ...extra })).id as number;
const NO_SLA = { slaPolicyId: null };

before(async () => {
  await setup();
  await person('tam2', ['tam']);
  await person('l2b', ['l2']);
  await person('both', ['l1', 'l2']);
  await sql('update projects set sla_policy_id = null');
  ids.other = (await insert(pool, 'projects', { code: 'P2', name: '没有 TAM 的项目', vendor: '示例厂商', country: '马来西亚' }) as any).id;
  ids.my = (await insert(pool, 'sites', { code: 'MY', name: '示例机房三', country: '马来西亚', timezone: 'Asia/Kuala_Lumpur', onsiteConfirmRequired: false }) as any).id;
});
after(teardown);

test('还没派人：TAM 看到，派好以后消失；别的 TAM 看不到', async () => {
  const { id } = await newTicket();
  assert.deepEqual(await kinds('tam', id), ['dispatch']);
  assert.deepEqual(await kinds('tam2', id), []);
  assert.deepEqual(await kinds('tam2', id, '?scope=role'), ['dispatch']);
  assert.equal((await todo('tam2', '?scope=role')).rows.find((r) => r.ticketId === id)!.items[0].who, '测试tam');
  const v = await plan(id, 48);
  assert.deepEqual(await kinds('tam', id), []);
  assert.match((await todo('tam', '?tab=waiting')).rows.find((r) => r.ticketId === id)!.text!, /已经约好.+ 上门，测试l1a去/);
  await ok('tam', 'PATCH', `/tickets/${id}/visits/${v}`, { engineerId: null });
  const row = (await todo('tam')).rows.find((r) => r.ticketId === id)!;
  assert.match(row.items[0].text, /还没有选工程师/);
  assert.equal(row.items[0].visitId, v);
});

test('没有 TAM 的工单大家都看到，有人跟以后只剩这个人', async () => {
  const { id } = await newTicket({ projectId: ids.other, siteId: ids.my }, 'l2');
  for (const who of ['tam', 'tam2']) {
    const row = (await todo(who)).rows.find((r) => r.ticketId === id)!;
    assert.equal(row.items[0].unowned, true);
  }
  const { ticket } = (await todo('tam2')).rows.find((r) => r.ticketId === id)!;
  await as('tam2', 'PATCH', `/tickets/${id}`, { version: ticket.version, patch: { tamId: ids.tam2 } });
  assert.deepEqual(await kinds('tam', id), []);
  assert.deepEqual(await kinds('tam2', id), ['dispatch']);
  // 这个人停用后，又回到大家手上
  await sql('update users set active = false where id = $1', ids.tam2);
  assert.deepEqual(await kinds('tam', id), ['dispatch']);
  await sql('update users set active = true where id = $1', ids.tam2);
});

test('驻场和工人确认：两件事合成一行，各自消失', async () => {
  const { id } = await newTicket({ siteId: ids.site });
  const v = await plan(id, 30, { workerCount: 2 });
  assert.deepEqual(await kinds('tam', id), ['confirm_onsite', 'confirm_worker']);
  assert.equal((await todo('tam')).rows.filter((r) => r.ticketId === id).length, 1);
  await ok('tam', 'PATCH', `/tickets/${id}/visits/${v}`, { onsiteConfirmed: true });
  assert.deepEqual(await kinds('tam', id), ['confirm_worker']);
  await ok('tam', 'PATCH', `/tickets/${id}/visits/${v}`, { workerConfirmed: true });
  assert.deepEqual(await kinds('tam', id), []);
  await ok('tam', 'PATCH', `/tickets/${id}/visits/${v}`, { onsiteConfirmed: false });
  assert.deepEqual(await kinds('tam', id), ['confirm_onsite'], '撤销后重新出现');
});

test('备件没到：只在上门前 24 小时内提醒 TAM', async () => {
  const { id } = await newTicket({ parts: [{ name: '示例硬盘', qty: 1, deliverTo: 'warehouse' }] });
  assert.deepEqual(await kinds('tam', id), []);
  assert.deepEqual(await kinds('keeper', id), ['part_handle']);
  const v = await plan(id, 24.1);
  assert.deepEqual(await kinds('tam', id), []);
  await setVisit(v, 'scheduled_at', at(23.9));
  assert.deepEqual(await kinds('tam', id), ['part_late']);
  await setVisit(v, 'scheduled_at', at(-2));
  assert.deepEqual(await kinds('tam', id), ['part_late'], '备件没到时不再另外提醒没到场');

  const part = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'in_transit', eta: iso(3) });
  assert.deepEqual(await kinds('keeper', id), [], '填了预计到货，没到时间不用管');
  await sql('update parts set eta = $2 where id = $1', part, at(-1));
  assert.deepEqual(await kinds('keeper', id), ['part_handle']);
  assert.match((await todo('keeper')).rows.find((r) => r.ticketId === id)!.items[0].text, /过了预计到货时间/);
  // 直接送机房的在途备件不挡上门
  await sql(`update parts set deliver_to = 'site' where id = $1`, part);
  assert.deepEqual(await kinds('tam', id), ['not_arrived']);
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'shortage' });
  await sql('update parts set eta = null where id = $1', part);
  assert.match((await todo('keeper')).rows.find((r) => r.ticketId === id)!.items[0].text, /缺料.+还没有填预计到货时间/);
});

test('没到场和没离场的时间边界', async () => {
  const { id } = await newTicket();
  const v = await plan(id, 1);
  await setVisit(v, 'scheduled_at', at(-29 / 60));
  assert.deepEqual(await kinds('tam', id), []);
  await setVisit(v, 'scheduled_at', at(-31 / 60));
  assert.deepEqual(await kinds('tam', id), ['not_arrived']);
  const row = (await todo('tam')).rows.find((r) => r.ticketId === id)!;
  assert.match(row.items[0].text, /过了 31 分钟，测试l1a还没登记到场/);
  assert.equal(row.group, 'now');

  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  assert.deepEqual(await kinds('tam', id), []);
  await setVisit(v, 'arrived_at', at(-11.9));
  assert.deepEqual(await kinds('tam', id), []);
  await setVisit(v, 'arrived_at', at(-12.1));
  assert.deepEqual(await kinds('tam', id), ['stay_long']);
});

/** 走到待审核 */
async function toReview(extra: Record<string, unknown> = {}, engineer = 'l1a', visit: object = {}) {
  const { id } = await newTicket(extra);
  const v = await plan(id, -0.1, { engineerId: ids[engineer], ...visit });
  await ok('tam', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('tam', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: '示例故障', actionTaken: '更换后恢复' });
  return { id, v };
}

test('审核：给工单的二线，没指定给现场支持，再没有给全部二线；不能审自己', async () => {
  const mine = await toReview({ l2Id: ids.l2 });
  assert.deepEqual([await kinds('l2', mine.id), await kinds('l2b', mine.id)], [['review'], []]);
  const support = await toReview({}, 'l1a', { supportId: ids.l2b });
  assert.deepEqual([await kinds('l2', support.id), await kinds('l2b', support.id)], [[], ['review']]);
  const anyone = await toReview({}, 'l1a', { supportId: ids.tam });
  assert.deepEqual([await kinds('l2', anyone.id), await kinds('l2b', anyone.id)], [['review'], ['review']]);
  const self = await toReview({ l2Id: ids.both }, 'both');
  assert.deepEqual([await kinds('both', self.id), await kinds('both', self.id, '?scope=role'), await kinds('l2', self.id)], [[], [], ['review']]);

  await ok('l2', 'POST', `/tickets/${mine.id}/visits/${mine.v}/review`, { approve: false, note: '照片不清楚' });
  assert.deepEqual(await kinds('l2', mine.id), []);
  const back = (await todo('l1a')).rows.find((r) => r.ticketId === mine.id)!;
  assert.deepEqual(back.items.map((i) => i.kind), ['rework']);
  assert.match(back.items[0].text, /照片不清楚/);
  await ok('l1a', 'POST', `/tickets/${mine.id}/visits/${mine.v}/finish`, { result: 'fixed', findings: '示例故障', actionTaken: '补充后重新提交' });
  assert.deepEqual([await kinds('l1a', mine.id), await kinds('l2', mine.id)], [[], ['review']]);
});

test('客户关单、结单、坏件归还', async () => {
  const { id } = await newTicket({ parts: [{ name: '示例内存', qty: 1, deliverTo: 'warehouse' }] });
  const part = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived' });
  const v = await plan(id, -0.1);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${id}/parts/${part}/pick`, { sn: 'DEMO-N-1' });
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: '示例故障', actionTaken: '更换后恢复', parts: [{ id: part, used: true, sn: 'DEMO-N-1', badSn: 'DEMO-B-1', badTo: 'pending_return' }] });
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true, note: '测试数据没有照片' });
  const row = (await todo('tam')).rows.find((r) => r.ticketId === id)!;
  assert.deepEqual(row.items.map((i) => [i.kind, i.closures.map((c: any) => c.platform)]), [['customer_close', ['平台甲', '平台乙']]]);
  assert.deepEqual(await kinds('keeper', id), ['part_return']);
  const [a, b] = row.items[0].closures;
  await ok('tam', 'POST', `/tickets/${id}/closures/${a.id}`, { closed: true });
  assert.deepEqual((await todo('tam')).rows.find((r) => r.ticketId === id)!.items[0].closures.map((c: any) => c.id), [b.id]);
  await ok('tam', 'POST', `/tickets/${id}/closures/${b.id}`, { closed: true });
  assert.deepEqual(await kinds('tam', id), ['close']);
  await ok('tam', 'POST', `/tickets/${id}/closures/${b.id}`, { closed: false });
  assert.deepEqual(await kinds('tam', id), ['customer_close'], '撤销后重新出现');
  await ok('tam', 'POST', `/tickets/${id}/closures/${b.id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${id}/close`, {});
  assert.deepEqual(await kinds('tam', id), []);
  const kept = (await todo('keeper')).rows.find((r) => r.ticketId === id)!;
  assert.deepEqual([kept.items[0].kind, kept.group, kept.deadline], ['part_return', 'later', null], '结单后坏件仍要归还');
  await ok('keeper', 'POST', `/tickets/${id}/parts/${part}/return`, {});
  assert.deepEqual(await kinds('keeper', id), []);
});

test('卡单：没到时间放进已挂起，到时间回到负责人手上', async () => {
  const { id } = await newTicket();
  await ok('tam', 'POST', `/tickets/${id}/stuck`, { stuck: 'stuck', reason: '等客户窗口', followUpId: ids.l2, nextFollowUpAt: iso(5) });
  assert.deepEqual([await kinds('tam', id), await kinds('l2', id)], [[], []]);
  for (const who of ['tam', 'l2']) assert.match((await todo(who, '?tab=paused')).rows.find((r) => r.ticketId === id)!.text!, /卡单：等客户窗口/);
  assert.ok(!(await todo('tam', '?tab=waiting')).rows.some((r) => r.ticketId === id));
  assert.equal((await call('tam', 'POST', `/tickets/${id}/nudge`)).status, 409);
  await sql('update tickets set next_follow_up_at = $2 where id = $1', id, at(-0.1));
  assert.deepEqual([await kinds('tam', id), await kinds('l2', id)], [['dispatch'], ['follow_up']]);
  await ok('l2', 'POST', `/tickets/${id}/stuck`, { stuck: null });
  assert.deepEqual([await kinds('tam', id), await kinds('l2', id)], [['dispatch'], []]);

  // 挂起时，会影响现场的事照常提醒
  const b = await newTicket({ siteId: ids.site });
  const v = await plan(b.id, 1);
  await ok('tam', 'POST', `/tickets/${b.id}/stuck`, { stuck: 'transferred', reason: '转给其他团队', followUpId: ids.tam, nextFollowUpAt: iso(5) });
  assert.deepEqual(await kinds('tam', b.id), []);
  await setVisit(v, 'scheduled_at', at(-1));
  assert.deepEqual(await kinds('tam', b.id), ['not_arrived']);
});

test('取消的工单不出现；没归还的件实物还在，库管仍要登记', async () => {
  const { id } = await newTicket({ parts: [{ name: '示例风扇', qty: 1, deliverTo: 'warehouse' }] });
  await sql(`update parts set status = 'unused' where ticket_id = $1`, id);
  assert.deepEqual(await kinds('keeper', id), ['part_return']);
  await ok('tam', 'POST', `/tickets/${id}/cancel`, { reason: '重复报修' });
  assert.deepEqual([await kinds('keeper', id), await kinds('tam', id), await kinds('admin', id)], [['part_return'], [], ['part_return']]);
});

test('分组：先处理、今天、以后，按系统时区分“今天”；豁免的不看 SLA', async () => {
  const end = DateTime.now().setZone('Asia/Shanghai').endOf('day');
  const { id } = await newTicket(NO_SLA);
  const group = async () => { const r = (await todo('tam')).rows.find((x) => x.ticketId === id)!; return [r.group, r.deadline && new Date(r.deadline).getTime()]; };
  assert.deepEqual(await group(), ['later', null]);
  const due = (d: Date, risk = 1) => sql('update tickets set sla_due_at = $2, sla_risk_hours = $3 where id = $1', id, d, risk);
  // 离午夜不到预警时间时，两边都算“先处理”
  const early = end.diffNow('hours').hours > 1.1;
  await due(end.plus({ minutes: 1 }).toJSDate());
  assert.equal((await group())[0], early ? 'later' : 'now');
  await due(end.minus({ minutes: 1 }).toJSDate());
  assert.equal((await group())[0], early ? 'today' : 'now');
  await due(at(3), 4);
  assert.equal((await group())[0], 'now', '剩下的时间不超过预警小时数');
  await due(at(-1));
  assert.equal((await group())[0], 'now');
  await sql(`update tickets set sla_exempt = true, exempt_reason = '示例' where id = $1`, id);
  assert.deepEqual(await group(), ['later', null]);

  // 自己的截止时间和 SLA 取较早的
  const b = await newTicket({ ...NO_SLA, siteId: ids.site });
  await plan(b.id, 60);
  await sql('update tickets set sla_due_at = $2 where id = $1', b.id, at(50));
  const row = (await todo('tam')).rows.find((r) => r.ticketId === b.id)!;
  assert.ok(Math.abs(new Date(row.deadline!).getTime() - at(50).getTime()) < 60_000);
});

test('顺序和地区筛选；数量是完整的', async () => {
  const all = await todo('tam', '?scope=role');
  const rank = { now: 0, today: 1, later: 2 } as Record<string, number>;
  const keys = all.rows.map((r) => [rank[r.group]!, r.deadline ? new Date(r.deadline).getTime() : Infinity]);
  assert.deepEqual(keys, [...keys].sort((a, b) => a[0]! - b[0]! || (a[1]! === b[1]! ? 0 : a[1]! - b[1]!)));
  assert.equal(all.total, all.tabs.todo);
  assert.equal(all.groups.now + all.groups.today + all.groups.later, all.total);
  const my = await todo('tam', `?scope=role&country=${encodeURIComponent('马来西亚')}`);
  assert.equal(my.total, all.countries.find((c: any) => c.name === '马来西亚').n);
  assert.ok(my.rows.every((r) => r.ticket.country === '马来西亚'));
  assert.equal(my.tabs.todo, all.tabs.todo);
  assert.equal((await as('tam', 'GET', '/todo?tab=x')).status, 400);
});

test('权限：一线只看到自己的；管理员默认看全部；没有权限的动作不给按钮', async () => {
  const { id } = await newTicket();
  assert.deepEqual(await kinds('l1b', id, '?scope=role'), []);
  assert.equal((await todo('l1b', '?scope=role')).rows.length, 0);
  const admin = await todo('admin');
  assert.equal(admin.scope, 'role');
  assert.ok(admin.rows.some((r) => r.ticketId === id && r.items[0].can));
  assert.equal((await todo('admin', '?scope=mine')).rows.length, 0);
  // 让库管跟进时，库管看得到，但不能改卡单
  await ok('tam', 'POST', `/tickets/${id}/stuck`, { stuck: 'stuck', reason: '等到货', followUpId: ids.keeper, nextFollowUpAt: iso(1) });
  await sql('update tickets set next_follow_up_at = $2 where id = $1', id, at(-1));
  assert.deepEqual((await todo('keeper')).rows.find((r) => r.ticketId === id)!.items.map((i) => [i.kind, i.can]), [['follow_up', false]]);
});

test('等别人：写明在等谁，能催一下', async () => {
  const { id } = await newTicket({ l2Id: ids.l2, parts: [{ name: '示例网卡', qty: 2, deliverTo: 'warehouse' }] });
  const row = (await todo('tam', '?tab=waiting')).rows.find((r) => r.ticketId === id)!;
  assert.deepEqual([row.text, row.nudge], ['等库管：备件待确认：示例网卡 × 2', true]);
  const before = (await get(id)).version;
  const all = await Promise.all([call('tam', 'POST', `/tickets/${id}/nudge`), call('l2', 'POST', `/tickets/${id}/nudge`)]);
  assert.deepEqual(all.map((r) => r.status).sort(), [200, 409], '两个人同时催只发一次');
  assert.match(all.find((r) => r.status === 409)!.body.message, /已经催过/);
  assert.deepEqual(all.find((r) => r.status === 200)!.body.names, ['测试keeper']);
  const sent = async () => (await sql(`select user_id, body from notifications where ticket_id = $1 and body like '%催办%'`, id)).rows;
  assert.deepEqual((await sent()).map((n) => n.user_id), [ids.keeper]);
  const t = await get(id);
  assert.deepEqual([t.version, t.history[0].action, t.history[0].note], [before + 1, '催办', '提醒了 测试keeper']);
  await sql(`update audit_log set created_at = now() - interval '29 minutes' where ticket_id = $1 and action = '催办'`, id);
  assert.equal((await call('tam', 'POST', `/tickets/${id}/nudge`)).status, 409);
  await sql(`update audit_log set created_at = now() - interval '31 minutes' where ticket_id = $1 and action = '催办'`, id);
  assert.equal((await call('tam', 'POST', `/tickets/${id}/nudge`)).status, 200);
  assert.equal((await sent()).length, 2);
});

test('催一下：不催自己，没人可催时说明原因，权限和找不到', async () => {
  const { id } = await newTicket({ l2Id: ids.l2 });
  const own = await call('tam', 'POST', `/tickets/${id}/nudge`);
  assert.deepEqual([own.status, /等你自己处理/.test(own.body.message)], [409, true]);
  assert.deepEqual((await ok('l2', 'POST', `/tickets/${id}/nudge`)).names, ['测试tam']);
  await plan(id, 40);
  await sql(`delete from audit_log where ticket_id = $1 and action = '催办'`, id);
  const wait = await call('l2', 'POST', `/tickets/${id}/nudge`);
  assert.deepEqual([wait.status, /已经约好/.test(wait.body.message)], [409, true]);
  assert.equal((await get(id)).history[0].action, '预约上门', '没催成不留记录');
  for (const who of ['l1a', 'keeper']) assert.equal((await call(who, 'POST', `/tickets/${id}/nudge`)).status, 403);
  assert.equal((await call('tam', 'POST', '/tickets/999999/nudge')).status, 404);
  await ok('tam', 'POST', `/tickets/${id}/cancel`, { reason: '重复报修' });
  assert.equal((await call('l2', 'POST', `/tickets/${id}/nudge`)).status, 409);
});

test('今天有几次上门', async () => {
  const { id } = await newTicket();
  const before = (await todo('both')).myVisitsToday;
  const noon = DateTime.now().setZone('Asia/Shanghai').set({ hour: 12, minute: 0 }).toJSDate();
  await ok('tam', 'POST', `/tickets/${id}/visits`, { engineerId: ids.both, scheduledAt: noon.toISOString() });
  assert.equal((await todo('both')).myVisitsToday, before + 1);
});

test('1 万张没结单的工单，1 秒内返回', async () => {
  await sql(`insert into tickets (number, sr, project_id, site_id, title, reported_at, sla_due_at, tam_id, l2_id, status)
    select 'BULK-' || n, 'SR-BULK-' || n, $1, $2, '批量工单', now() - interval '1 day', now() + (n % 200) * interval '1 hour', case when n % 5 = 0 then null else $3::int end, $4,
      case when n % 2 = 0 then 'new' else 'waiting_parts' end from generate_series(1, 10000) n`, ids.project, ids.site, ids.tam, ids.l2);
  await sql(`insert into visits (ticket_id, seq, scheduled_at, engineer_id) select id, 1, now() + interval '10 hours', $1 from tickets where number like 'BULK-%' and id % 3 = 0`, ids.l1a);
  await sql(`insert into parts (ticket_id, name) select id, '示例件' from tickets where number like 'BULK-%' and status = 'waiting_parts'`);
  await sql('analyze');
  await todo('tam');
  for (const [who, q] of [['tam', ''], ['admin', ''], ['keeper', ''], ['l2', '?tab=waiting']] as const) {
    const start = performance.now();
    const r = await todo(who, q);
    const ms = performance.now() - start;
    assert.ok(r.total > 3000 && r.rows.length === 200, `${who} ${r.total}`);
    assert.ok(ms < 1000, `${who} 用了 ${Math.round(ms)} 毫秒`);
    console.log(`    ${who}${q} ${r.total} 张，${Math.round(ms)} 毫秒`);
  }
});
