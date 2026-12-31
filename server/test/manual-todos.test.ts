import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DateTime } from 'luxon';
import { call, ids, newTicket, ok, pool, setup, teardown } from './helper.ts';
import { config } from '../src/config.ts';
import { checkManualTodos } from '../src/manual-todos.ts';

before(setup); after(teardown);

const at = (days: number, hour = 18) => DateTime.now().setZone(config.timezone).plus({ days }).startOf('day').set({ hour });
const add = (as: string, x: object = {}) => ok(as, 'POST', '/manual-todos', { title: '给客户回电话', ownerId: ids[as], ...x }).then((r) => r.id as number);
const list = (as: string, q = '') => ok(as, 'GET', `/manual-todos${q}`);
const find = async (as: string, id: number, q = '') => (await list(as, q)).rows.find((m: any) => m.id === id);
const notes = async (name: string, text: string) => (await pool.query('select body, ticket_id from notifications where user_id = $1 and body like $2 order by id', [ids[name], `%${text}%`])).rows;
const put = (as: string, m: any, x: object) => call(as, 'PUT', `/manual-todos/${m.id}`, { title: m.title, note: m.note, ownerId: m.ownerId, dueAt: m.dueAt, version: m.version, ...x });

test('自己记的只有自己和 TAM 看得到，按截止时间排，做完能恢复', async () => {
  const none = await add('l1a', { title: '没有期限的' });
  const late = await add('l1a', { title: '后天的', dueAt: at(2).toISO() });
  const soon = await add('l1a', { title: '明天的', dueAt: at(1).toISO(), note: '带上工牌' });
  const r = await list('l1a');
  assert.deepEqual(r.rows.map((m: any) => m.id), [soon, late, none]);
  assert.equal(r.canAssign, false);
  assert.equal((await list('l1b')).rows.length, 0);
  assert.equal((await list('l1b', '?scope=role')).rows.length, 0);
  assert.equal((await list('l2', '?scope=role')).rows.length, 0);
  assert.equal((await list('tam')).rows.length, 0);
  assert.equal((await list('tam', '?scope=role')).rows.length, 3);
  assert.equal((await call('l1b', 'POST', `/manual-todos/${soon}/done`, { done: true })).status, 404);
  await ok('l1a', 'POST', `/manual-todos/${soon}/done`, { done: true });
  assert.equal(await find('l1a', soon), undefined);
  assert.equal((await find('l1a', soon, '?view=done')).doneByName, '测试l1a');
  await ok('l1a', 'POST', `/manual-todos/${soon}/done`, { done: false });
  assert.ok(await find('l1a', soon));
  assert.equal((await notes('l1a', '明天的')).length, 0);
});

test('交给别人：对方收到通知，只能完成，不能改和删；一线不能派给别人', async () => {
  const id = await add('tam', { title: '整理备件照片', ownerId: ids.keeper, dueAt: at(3).toISO() });
  assert.match((await notes('keeper', '整理备件照片'))[0].body, /^测试tam交给你一件待办：整理备件照片，截止 /);
  const m = await find('keeper', id);
  assert.deepEqual([m.canEdit, m.canFinish, m.createdByName], [false, true, '测试tam']);
  assert.equal((await put('keeper', m, { title: '改掉' })).status, 403);
  assert.equal((await call('keeper', 'DELETE', `/manual-todos/${id}`)).status, 403);
  assert.equal((await list('tam', '?view=assigned')).rows[0].id, id);
  await ok('keeper', 'POST', `/manual-todos/${id}/done`, { done: true });
  await ok('keeper', 'POST', `/manual-todos/${id}/done`, { done: true });
  assert.equal((await notes('tam', '完成了待办：整理备件照片')).length, 1);
  assert.equal((await put('tam', { ...m, version: m.version + 1 }, { title: '再改' })).body.error, 'done');
  assert.equal((await call('l1a', 'POST', '/manual-todos', { title: '请库管看看', ownerId: ids.keeper })).status, 403);
  const own = await find('l1a', await add('l1a', { title: '自己的' }));
  assert.equal((await put('l1a', own, { ownerId: ids.l1b })).status, 403);
});

test('修改：换责任人两边都通知，版本不对和过去的时间会拒绝，删除后看不到', async () => {
  const id = await add('l2', { title: '写巡检说明', ownerId: ids.l1a });
  const m = await find('l1a', id);
  assert.equal((await put('l2', m, { dueAt: at(-1).toISO() })).status, 400);
  assert.equal((await put('l2', m, { ownerId: ids.l1b, title: '写巡检说明书' })).status, 200);
  assert.equal((await put('l2', m, { title: '旧版本' })).body.error, 'changed');
  assert.equal((await notes('l1b', '交给你一件待办：写巡检说明书')).length, 1);
  assert.equal((await notes('l1a', '把待办转给了别人')).length, 1);
  assert.equal(await find('l1a', id), undefined);
  await ok('tam', 'DELETE', `/manual-todos/${id}`);
  assert.equal(await find('l1b', id), undefined);
  assert.equal((await call('tam', 'POST', `/manual-todos/${id}/done`, { done: true })).status, 404);
  assert.equal((await notes('l1b', '删除了交给你的待办')).length, 1);
  await pool.query('update users set active = false where id = $1', [ids.l1b]);
  assert.equal((await call('tam', 'POST', '/manual-todos', { title: '给停用的人', ownerId: ids.l1b })).status, 400);
  await pool.query('update users set active = true where id = $1', [ids.l1b]);
});

test('关联工单：看不到工单的人不能关联也看不到单号，能看到的人都能看到待办', async () => {
  const t = (await newTicket()).id;
  assert.equal((await call('l1a', 'POST', '/manual-todos', { title: '偷看', ownerId: ids.l1a, ticketId: t })).status, 400);
  const bad = await call('tam', 'POST', '/manual-todos', { title: '去现场', ownerId: ids.l1a, ticketId: t });
  assert.match(bad.body.message, /看不到这张工单/);
  const id = await add('tam', { title: '问客户要日志', ownerId: ids.l2, ticketId: t });
  assert.equal((await ok('keeper', 'GET', `/tickets/${t}/manual-todos`)).rows[0].id, id);
  assert.equal((await call('l1a', 'GET', `/tickets/${t}/manual-todos`)).status, 404);
  // 以前能看到，后来不再负责这张工单
  await pool.query('update manual_todos set owner_id = $2 where id = $1', [id, ids.l1a]);
  const m = await find('l1a', id);
  assert.deepEqual([m.ticketId, m.ticketNumber, m.ticketHidden, m.linkId], [null, null, true, undefined]);
  // 不写工单时保持关联，写 null 才取消
  const v = await find('tam', id, '?view=assigned');
  await put('tam', v, { title: '问客户要完整日志' });
  assert.equal((await ok('tam', 'GET', `/tickets/${t}/manual-todos`)).rows[0].title, '问客户要完整日志');
  await put('tam', { ...v, version: v.version + 1 }, { ticketId: null });
  assert.equal((await ok('tam', 'GET', `/tickets/${t}/manual-todos`)).rows.length, 0);
});

test('到期提醒：当天早上一次，过了截止时间一次并告诉交办人，改了时间重新算', async () => {
  const id = await add('tam', { title: '交周报', ownerId: ids.keeper, dueAt: at(5).toISO() });
  const count = async (who: string, text: string) => (await notes(who, text)).filter((n) => n.body.includes('交周报')).length;
  const run = (d: DateTime) => checkManualTodos(d.toJSDate());
  await run(at(5, 8));
  assert.equal(await count('keeper', '今天到期'), 0);
  await run(at(5, 9)); await run(at(5, 10));
  assert.equal(await count('keeper', '今天到期'), 1);
  await run(at(5, 19)); await run(at(5, 20));
  assert.equal(await count('keeper', '待办过了截止时间'), 1);
  assert.equal(await count('tam', '你交办的事过了截止时间'), 1);
  const m = await find('keeper', id);
  assert.equal((await put('tam', m, { dueAt: at(6).toISO() })).status, 200);
  await run(at(6, 9)); await run(at(6, 19));
  assert.equal(await count('keeper', '今天到期'), 2);
  assert.equal(await count('keeper', '待办过了截止时间'), 2);
  await ok('keeper', 'POST', `/manual-todos/${id}/done`, { done: true });
  await pool.query(`update manual_todos set alerted = null where id = $1`, [id]);
  await run(at(7, 19));
  assert.equal(await count('keeper', '待办过了截止时间'), 2);
});
