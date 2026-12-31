import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { call, get, ids, newTicket, ok, pool, setup, teardown } from './helper.ts';
const { isWeakPassword } = await import('../src/auth.ts');

before(setup);
after(teardown);

test('断网重发同一次提交，只保存一次', async () => {
  const { id } = await newTicket();
  const key = randomUUID();
  const send = (who = 'tam', url = `/tickets/${id}/comments`) => call(who, 'POST', url, { body: '只写一次' }, { 'x-request-key': key });
  const [first, again] = [await send(), await send()];
  assert.equal(first.status, 201);
  assert.deepEqual([again.status, again.body], [201, first.body]);
  assert.equal((await get(id)).comments.length, 1);
  assert.equal((await send('l2')).status, 201, '编号只在同一个人名下有效');
  assert.equal((await send('tam', `/tickets/${id}/parts`)).status, 400, '同一个编号不能用在别的操作上');
  assert.equal((await call('tam', 'POST', `/tickets/${id}/comments`, { body: 'x' }, { 'x-request-key': 'abc' })).status, 400);
});

test('同时重发时只有一个执行；失败的提交可以用原编号重来', async () => {
  const { id } = await newTicket();
  const key = randomUUID();
  const all = await Promise.all(Array.from({ length: 5 }, () => call('tam', 'POST', `/tickets/${id}/comments`, { body: '并发' }, { 'x-request-key': key })));
  assert.ok(all.every((r) => r.status === 201 || r.body.error === 'in_progress'));
  assert.equal((await get(id)).comments.length, 1);

  const k2 = randomUUID();
  const close = (body: object) => call('tam', 'POST', `/tickets/${id}/cancel`, body, { 'x-request-key': k2 });
  assert.equal((await close({ reason: '' })).status, 400);
  for (let i = 0; i < 50 && (await pool.query('select 1 from request_keys where key = $1', [k2])).rowCount; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await close({ reason: '重复报修' })).status, 200);
});

test('拦截常见弱密码', async () => {
  for (const p of ['1234567890', '9876543210', 'aaaaaaaaaa', 'password123', 'P@ssw0rd2026', 'admin12345', 'Admin@2026!', 'qwertyuiop', '1qaz2wsx3', 'huawei12345', 'abcdefghij']) assert.ok(isWeakPassword(p), p);
  for (const p of ['correct-horse-1', 'initial-pass-1', 'demo-pass-2026', 'k7Rtq02mZx', '山高月小水落石出一二']) assert.ok(!isWeakPassword(p), p);
  const r = await call('admin', 'POST', '/users', { username: 'weak', name: '弱', roles: ['l1'], password: 'password123' });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /太常见/);
});

const post = (url: string, csv: string, options?: object) => {
  const b = 'xxBxx';
  const opt = options ? `--${b}\r\nContent-Disposition: form-data; name="options"\r\n\r\n${JSON.stringify(options)}\r\n` : '';
  const payload = Buffer.from(`${opt}--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${b}--\r\n`);
  return call('tam', 'POST', url, payload, { 'content-type': `multipart/form-data; boundary=${b}` });
};
const bySr = async (sr: string) => (await pool.query('select * from tickets where sr = $1', [sr])).rows[0];

test('导入时指定日和月的顺序', async () => {
  const csv = 'SR,项目,机房,报修时间,维修状态\nD-1,示例项目,示例机房一,12/05/2026 09:00,工单取消';
  assert.equal((await post('/import', csv)).body.errors.length, 1);
  for (const [dateOrder, want] of [['dmy', '2026-05-12T01:00:00.000Z'], ['mdy', '2026-12-05T01:00:00.000Z']]) {
    const r = await post('/import?mode=commit', csv.replace('D-1', dateOrder!), { dateOrder });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await bySr(dateOrder!)).reported_at.toISOString(), want);
  }
  assert.match((await post('/import', csv.replace('12/05', '25/05'), { dateOrder: 'mdy' })).body.errors[0].message, /检查日期顺序/);
  assert.equal((await post('/import', csv, { dateOrder: 'ymd' })).status, 400);
});

test('导入优先级；未结单又没有截止时间时按客户规则计算', async () => {
  const [h4, bd3] = [ids['7×24×4H'], ids['3D']];
  const cust = await ok('admin', 'POST', '/end-customers', { name: '导入客户', active: true, slaRules: [{ priority: 'P1', slaPolicyId: h4 }, { priority: null, slaPolicyId: bd3 }] });
  await ok('admin', 'POST', '/projects', { code: 'IMP', name: '导入项目', vendor: '示例厂商', country: '新加坡', endCustomerId: cust.id, closePlatforms: [], badPartReturn: true, active: true });
  const day = new Date().toISOString().slice(0, 10);
  const head = 'SR,项目,机房,报修时间,SLA截止时间,SLA等级,维修状态,结单时间';
  const rows = [
    `I-P1,导入项目,示例机房一,${day} 00:00,,p1,待派单,`,
    `I-DUE,导入项目,示例机房一,${day} 00:00,${day} 23:00,P2,待派单,`,
    `I-S1,导入项目,示例机房一,${day} 00:00,,S1,待派单,`,
    'I-OLD,导入项目,示例机房一,2025-12-01 09:00,,P1,确认结单,2025-12-02 09:00',
  ];
  const csv = [head, ...rows].join('\n');
  const res = await post('/import?mode=commit', csv);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.warnings[0].message, /S1/);
  const [p1, due, s1, old] = await Promise.all(['I-P1', 'I-DUE', 'I-S1', 'I-OLD'].map(bySr));
  assert.deepEqual([p1, due, s1, old].map((t) => [t.priority, t.sla_source, !!t.sla_due_at]), [['P1', 'customer', true], ['P2', 'none', true], ['P3', 'customer', true], ['P1', 'none', false]]);
  assert.equal(p1.sla_policy_id, h4);

  // 系统算出来的截止时间不算差异；同一文件再导入没有变化
  const cmp = await post('/import/compare', csv);
  assert.deepEqual(cmp.body.diffs, []);
  assert.equal((await post('/import?mode=commit', csv, { update: true })).body.unchanged.length, 4);

  // 后来补了合同截止时间：改优先级时不能再按规则冲掉
  await post('/import?mode=commit', csv.replace(',,p1,', `,${day} 20:00,p1,`), { update: true });
  const t = await bySr('I-P1');
  assert.equal(t.sla_source, 'none');
  await ok('tam', 'PATCH', `/tickets/${t.id}`, { version: t.version, patch: { priority: 'P4' } });
  assert.equal((await bySr('I-P1')).sla_due_at.getTime(), t.sla_due_at.getTime());
});
