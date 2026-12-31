import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { call, get, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';
import { slaState, slaStateSql } from '../src/sla.ts';

before(setup);
after(teardown);

async function makePolicy(body: Record<string, unknown>) {
  return ok('admin', 'POST', '/sla-policies', {
    workdays: [1, 2, 3, 4, 5],
    ...body,
  });
}

async function makeCustomer(name: string, slaRules: { priority: string | null; slaPolicyId: number }[] = [], active = true) {
  return ok('admin', 'POST', '/end-customers', { name, note: '虚构测试客户', active, slaRules });
}

test('权限控制：非管理员访问最终客户、SLA 规则及试算返回 403', async () => {
  for (const who of ['tam', 'l2', 'keeper', 'l1a']) {
    assert.equal((await call(who, 'GET', '/end-customers')).status, 403, `${who} GET /end-customers`);
    assert.equal((await call(who, 'POST', '/end-customers', { name: '禁止客户' })).status, 403, `${who} POST /end-customers`);
    assert.equal((await call(who, 'POST', '/sla-policies', { code: 'NO', kind: 'hours', amount: 1 })).status, 403, `${who} POST /sla-policies`);
    assert.equal((await call(who, 'POST', '/sla-policies/preview', {
      policy: { kind: 'hours', amount: 1 },
      reportedAt: '2026-06-01T09:00:00+08:00',
      siteId: ids.site,
    })).status, 403, `${who} POST /sla-policies/preview`);
  }
});

test('五级 SLA 选用顺序：手工 > 项目 > 客户优先级 > 客户默认 > 无', async () => {
  const pManual = await makePolicy({ code: 'T-MANUAL', kind: 'hours', amount: 2 });
  const pProject = await makePolicy({ code: 'T-PROJ', kind: 'hours', amount: 6 });
  const pCustP1 = await makePolicy({ code: 'T-CUST-P1', kind: 'hours', amount: 4 });
  const pCustDef = await makePolicy({ code: 'T-CUST-DEF', kind: 'hours', amount: 12 });

  const cust = await makeCustomer('五级测试客户', [
    { priority: null, slaPolicyId: pCustDef.id },
    { priority: 'P1', slaPolicyId: pCustP1.id },
  ]);
  const custEmpty = await makeCustomer('无规则客户');

  const projWithRule = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-RULE', name: '有规则项目', vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡', slaPolicyId: pProject.id,
  });
  const projNoRule = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-NORULE', name: '按客户项目', vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡', slaPolicyId: null,
  });
  const projNone = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-NONE', name: '无规则项目', vendor: '示例厂商', endCustomerId: custEmpty.id, country: '新加坡', slaPolicyId: null,
  });

  const reportedAt = '2026-06-01T01:00:00.000Z';

  // 1. 手工指定（即使项目和客户都有规则）
  const t1 = await get((await newTicket({ projectId: projWithRule.id, priority: 'P1', slaPolicyId: pManual.id, reportedAt })).id);
  assert.equal(t1.slaSource, 'manual');
  assert.equal(t1.slaSourceLabel, '手工指定');
  assert.equal(t1.slaPolicyId, pManual.id);
  assert.equal(t1.slaDueAt, '2026-06-01T03:00:00.000Z');

  // 2. 项目规则（优先于客户 P1 规则）
  const t2 = await get((await newTicket({ projectId: projWithRule.id, priority: 'P1', reportedAt })).id);
  assert.equal(t2.slaSource, 'project');
  assert.equal(t2.slaSourceLabel, '按项目规则');
  assert.equal(t2.slaPolicyId, pProject.id);
  assert.equal(t2.slaDueAt, '2026-06-01T07:00:00.000Z');

  // 3. 客户优先级规则
  const t3 = await get((await newTicket({ projectId: projNoRule.id, priority: 'P1', reportedAt })).id);
  assert.equal(t3.slaSource, 'customer');
  assert.equal(t3.slaSourceLabel, '按客户 P1 规则');
  assert.equal(t3.slaPolicyId, pCustP1.id);
  assert.equal(t3.slaDueAt, '2026-06-01T05:00:00.000Z');

  // 4. 客户默认规则
  const t4 = await get((await newTicket({ projectId: projNoRule.id, priority: 'P3', reportedAt })).id);
  assert.equal(t4.slaSource, 'customer');
  assert.equal(t4.slaSourceLabel, '按客户默认规则');
  assert.equal(t4.slaPolicyId, pCustDef.id);
  assert.equal(t4.slaDueAt, '2026-06-01T13:00:00.000Z');

  // 5. 无规则
  const t5 = await get((await newTicket({ projectId: projNone.id, priority: 'P3', reportedAt })).id);
  assert.equal(t5.slaSource, 'none');
  assert.equal(t5.slaSourceLabel, '无');
  assert.equal(t5.slaPolicyId, null);
  assert.equal(t5.slaDueAt, null);
});

test('改优先级重算 SLA、无权限拒绝改优先级、手工规则不被覆盖、手工截止时间优先', async () => {
  const pDef = await makePolicy({ code: 'E-DEF', kind: 'hours', amount: 24 });
  const pP1 = await makePolicy({ code: 'E-P1', kind: 'hours', amount: 4 });
  const pManual = await makePolicy({ code: 'E-MAN', kind: 'hours', amount: 8 });
  const cust = await makeCustomer('重算客户', [
    { priority: null, slaPolicyId: pDef.id },
    { priority: 'P1', slaPolicyId: pP1.id },
  ]);
  const proj = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-RECALC', name: '重算项目', vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡', slaPolicyId: null,
  });

  const reportedAt = '2026-06-01T01:00:00.000Z';
  const created = await newTicket({ projectId: proj.id, priority: 'P3', reportedAt });
  let t = await get(created.id);
  assert.equal(t.slaPolicyId, pDef.id);

  // l2 没有 editSla 权限，改优先级必须返回 403 并提示找 TAM
  const deny = await call('l2', 'PATCH', `/tickets/${created.id}`, { version: t.version, patch: { priority: 'P1' } });
  assert.equal(deny.status, 403);
  assert.match(deny.body.message, /TAM/);

  // TAM 改为 P1，自动重算到客户 P1 规则
  await ok('tam', 'PATCH', `/tickets/${created.id}`, { version: t.version, patch: { priority: 'P1' } });
  t = await get(created.id);
  assert.equal(t.slaPolicyId, pP1.id);
  assert.equal(t.slaSource, 'customer');
  assert.equal(t.slaDueAt, '2026-06-01T05:00:00.000Z');

  // 指定手工规则后，改优先级只重算时间，不覆盖手工规则
  await ok('tam', 'PATCH', `/tickets/${created.id}`, { version: t.version, reason: '合同特批', patch: { slaPolicyId: pManual.id } });
  t = await get(created.id);
  assert.equal(t.slaSource, 'manual');
  assert.equal(t.slaPolicyId, pManual.id);

  await ok('tam', 'PATCH', `/tickets/${created.id}`, { version: t.version, patch: { priority: 'P4' } });
  t = await get(created.id);
  assert.equal(t.slaSource, 'manual');
  assert.equal(t.slaPolicyId, pManual.id);
  assert.equal(t.slaDueAt, '2026-06-01T09:00:00.000Z');

  // 同时手工改了 slaDueAt 时，以手工值为准
  const manualDue = '2026-06-05T10:00:00.000Z';
  await ok('tam', 'PATCH', `/tickets/${created.id}`, {
    version: t.version,
    reason: '客户延期',
    patch: { reportedAt: '2026-06-02T01:00:00.000Z', slaDueAt: manualDue },
  });
  t = await get(created.id);
  assert.equal(t.slaDueAt, manualDue);
});

test('手工填写的截止时间不会被改优先级、报修时间或项目冲掉；改选规则或清空才重算', async () => {
  const def = await makePolicy({ code: 'F-DEF', kind: 'hours', amount: 24 });
  const p1 = await makePolicy({ code: 'F-P1', kind: 'hours', amount: 4 });
  const other = await makePolicy({ code: 'F-OTHER', kind: 'hours', amount: 48 });
  const cust = await makeCustomer('手工截止客户', [{ priority: null, slaPolicyId: def.id }, { priority: 'P1', slaPolicyId: p1.id }]);
  const project = (code: string) => ok('admin', 'POST', '/projects', { code, name: code, vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡', slaPolicyId: null });
  const [a, b] = [await project('PRJ-FIX-A'), await project('PRJ-FIX-B')];
  const { id } = await newTicket({ projectId: a.id, priority: 'P3', reportedAt: '2026-06-01T01:00:00.000Z' });
  let t = await get(id);
  const edit = async (patch: object, reason?: string) => { await ok('tam', 'PATCH', `/tickets/${id}`, { version: t.version, patch, ...(reason && { reason }) }); t = await get(id); };
  assert.equal(t.slaDueFixed, false);

  const typed = '2026-06-20T05:00:00.000Z';
  await edit({ slaDueAt: typed }, '合同约定');
  assert.equal(t.slaDueFixed, true);
  await edit({ priority: 'P1' });
  assert.equal(t.slaDueAt, typed);
  await edit({ projectId: b.id });
  await edit({ reportedAt: '2026-06-01T03:00:00.000Z' }, '报修时间记错了');
  assert.equal(t.slaDueAt, typed);
  assert.equal(t.slaDueFixed, true);

  // 清空后按现在的优先级和报修时间算
  await edit({ slaDueAt: null }, '改回按规则');
  assert.equal(t.slaPolicyId, p1.id);
  assert.equal(t.slaDueAt, '2026-06-01T07:00:00.000Z');
  assert.equal(t.slaDueFixed, false);
  await edit({ priority: 'P2' });
  assert.equal(t.slaDueAt, '2026-06-02T03:00:00.000Z');

  // 改选规则时重算；同时填了时间就用填的
  await edit({ slaDueAt: typed }, '合同约定');
  await edit({ slaPolicyId: other.id }, '换规则');
  assert.equal(t.slaDueAt, '2026-06-03T03:00:00.000Z');
  assert.equal(t.slaDueFixed, false);
  await edit({ slaPolicyId: null, slaDueAt: typed }, '合同约定');
  assert.equal(t.slaDueFixed, true);
  await edit({ priority: 'P1' });
  assert.equal(t.slaDueAt, typed);
});

test('升级时认出以前手工填写的截止时间', async () => {
  const sql = await readFile(new URL('../migrations/024_sla_due_fixed.sql', import.meta.url), 'utf8');
  const change = async (id: number, action: string, ...fields: string[]) => pool.query(
    'insert into audit_log (ticket_id, action, changes) values ($1, $2, $3)', [id, action, JSON.stringify(fields.map((field) => ({ field, from: null, to: null })))]);
  const made = [];
  for (let i = 0; i < 4; i++) made.push((await newTicket({ reportedAt: '2026-06-01T01:00:00.000Z' })).id);
  const [typed, recomputed, later, untouched] = made as [number, number, number, number];
  await pool.query("update tickets set sla_due_at = '2026-06-20T05:00:00Z' where id = any($1)", [made]);
  await change(typed, '修改 SLA', 'slaDueAt'); await change(typed, '编辑工单', 'title');
  await change(recomputed, '修改 SLA', 'reportedAt', 'slaDueAt');
  await change(later, '修改 SLA', 'slaDueAt'); await change(later, '编辑工单', 'priority', 'slaDueAt');
  await pool.query('update tickets set sla_due_fixed = false');
  await pool.query(sql.slice(sql.indexOf('update tickets')));
  const fixed = (await pool.query('select id from tickets where sla_due_fixed order by id')).rows.map((r) => r.id);
  assert.ok(fixed.includes(typed));
  for (const x of [recomputed, later, untouched]) assert.ok(!fixed.includes(x));
});

test('导入的合同截止时间不会被改优先级或换项目冲掉；清空规则回到自动选择', async () => {
  const proj = await ok('admin', 'POST', '/projects', { code: 'PRJ-FIXED', name: '无规则项目二', vendor: '示例厂商', country: '新加坡' });
  const { id } = await newTicket({ priority: 'P3' });
  const due = '2026-06-09T10:00:00.000Z';
  await pool.query(`update tickets set imported = true, sla_policy_id = null, sla_source = 'none', sla_due_at = $2 where id = $1`, [id, due]);
  const edit = async (patch: Record<string, unknown>, reason?: string) => { await ok('tam', 'PATCH', `/tickets/${id}`, { version: (await get(id)).version, patch, reason }); return get(id); };
  assert.equal((await edit({ priority: 'P1' })).slaDueAt, due);
  assert.equal((await edit({ projectId: proj.id })).slaDueAt, due);
  assert.equal((await edit({ projectId: ids.project })).slaDueAt, due);

  const manual = await edit({ slaPolicyId: ids['3D'] }, '改用合同规则');
  assert.equal(manual.slaSource, 'manual');
  assert.notEqual(manual.slaDueAt, due);
  const auto = await edit({ slaPolicyId: null }, '恢复自动');
  assert.equal(auto.slaSource, 'project');
  assert.equal(auto.slaPolicyId, ids['5BD']);
});

test('二线提交没有变化的优先级不受影响，时限很长的规则也能计算', async () => {
  const { id } = await newTicket({ priority: 'P3' });
  const { version } = await get(id);
  await ok('l2', 'PATCH', `/tickets/${id}`, { version, patch: { title: '二线改标题', priority: 'P3' } });
  const long = await ok('admin', 'POST', '/sla-policies/preview', {
    policy: { kind: 'business_hours', amount: 1000, workdays: [1], serviceFrom: '09:00', serviceTo: '10:00' }, reportedAt: '2026-06-01T01:00:00Z', siteId: ids.site,
  });
  assert.ok(long.dueAt);
});

test('改规则或改客户规则后，旧工单不受影响', async () => {
  const pol = await makePolicy({ code: 'OLD-POL', kind: 'hours', amount: 10, stopAt: 'closed', riskHours: 2 });
  const pol2 = await makePolicy({ code: 'NEW-POL', kind: 'hours', amount: 50, stopAt: 'resolved', riskHours: 12 });
  const cust = await makeCustomer('稳定客户', [{ priority: null, slaPolicyId: pol.id }]);
  const proj = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-STABLE', name: '稳定项目', vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡', slaPolicyId: null,
  });

  const reportedAt = '2026-06-01T01:00:00.000Z';
  const created = await newTicket({ projectId: proj.id, reportedAt });
  const before = await get(created.id);
  assert.equal(before.slaDueAt, '2026-06-01T11:00:00.000Z');
  assert.equal(before.slaStop, 'closed');
  assert.equal(before.slaRiskHours, 2);

  await ok('admin', 'PATCH', `/sla-policies/${pol.id}`, { amount: 99, stopAt: 'resolved', riskHours: 20 });
  await ok('admin', 'PATCH', `/end-customers/${cust.id}`, { slaRules: [{ priority: null, slaPolicyId: pol2.id }] });

  const after = await get(created.id);
  assert.equal(after.slaDueAt, before.slaDueAt);
  assert.equal(after.slaStop, 'closed');
  assert.equal(after.slaRiskHours, 2);
});

test('停用客户不能再被新项目或改选项目选用，原关联项目改其他字段不受影响', async () => {
  const cust = await makeCustomer('将停用客户');
  const proj = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-DEACT', name: '停用测试项目', vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡',
  });
  await ok('admin', 'PATCH', `/end-customers/${cust.id}`, { active: false });

  // 新项目不能选已停用客户
  const r1 = await call('admin', 'POST', '/projects', {
    code: 'PRJ-DEACT2', name: '不应成功', vendor: '示例厂商', endCustomerId: cust.id, country: '新加坡',
  });
  assert.equal(r1.status, 400);

  // 原项目改其他字段（保留原客户）允许
  await ok('admin', 'PATCH', `/projects/${proj.id}`, { name: '停用测试项目改名', endCustomerId: cust.id });

  // 其他项目改选到已停用客户拒绝
  const r2 = await call('admin', 'PATCH', `/projects/${ids.project}`, { endCustomerId: cust.id });
  assert.equal(r2.status, 400);
});

test('SLA 规则校验与试算接口（无需保存即可试算）', async () => {
  // serviceFrom >= serviceTo 报错
  assert.equal((await call('admin', 'POST', '/sla-policies', {
    code: 'BAD-BH', kind: 'business_hours', amount: 8, serviceFrom: '18:00', serviceTo: '09:00',
  })).status, 400);
  // business_hours 缺 serviceFrom 报错
  assert.equal((await call('admin', 'POST', '/sla-policies', {
    code: 'BAD-BH2', kind: 'business_hours', amount: 8,
  })).status, 400);
  // hours 带 lateAfter 报错
  assert.equal((await call('admin', 'POST', '/sla-policies', {
    code: 'BAD-LATE', kind: 'hours', amount: 4, lateAfter: '17:00',
  })).status, 400);

  // 试算未保存的 business_hours 规则
  const preview = await ok('admin', 'POST', '/sla-policies/preview', {
    policy: {
      kind: 'business_hours',
      amount: 8,
      workdays: [1, 2, 3, 4, 5],
      serviceFrom: '09:00',
      serviceTo: '18:00',
    },
    reportedAt: '2026-06-01T10:00:00+08:00',
    siteId: ids.site,
  });
  assert.equal(preview.dueAt, '2026-06-01T10:00:00.000Z');
  assert.equal(preview.timezone, 'Asia/Singapore');
});

test('slaState 与 slaStateSql 对同一批工单逐张结果完全相同', async () => {
  const nowRes = await pool.query('select now() as now');
  const pgNow = nowRes.rows[0].now as Date;
  const h = (delta: number) => new Date(pgNow.getTime() + delta * 3600_000);

  const cases: Record<string, unknown>[] = [
    // none
    { sr: 'SR-PAR-1', slaDueAt: null, slaExempt: false, slaStop: null, slaRiskHours: null },
    // exempt
    { sr: 'SR-PAR-2', slaDueAt: h(-5), slaExempt: true, exemptReason: '免责', slaStop: 'resolved', slaRiskHours: 2 },
    // on_track (默认 4h，剩 6h)
    { sr: 'SR-PAR-3', slaDueAt: h(6), slaExempt: false, slaStop: null, slaRiskHours: null },
    // at_risk (自定义 risk_hours=12，剩 6h)
    { sr: 'SR-PAR-4', slaDueAt: h(6), slaExempt: false, slaStop: null, slaRiskHours: 12 },
    // on_track (自定义 risk_hours=1，剩 2h)
    { sr: 'SR-PAR-5', slaDueAt: h(2), slaExempt: false, slaStop: null, slaRiskHours: 1 },
    // at_risk (默认 4h，剩 2h)
    { sr: 'SR-PAR-6', slaDueAt: h(2), slaExempt: false, slaStop: null, slaRiskHours: null },
    // on_track (自定义 risk_hours=0，剩 0.5h)
    { sr: 'SR-PAR-7', slaDueAt: h(0.5), slaExempt: false, slaStop: null, slaRiskHours: 0 },
    // overdue
    { sr: 'SR-PAR-8', slaDueAt: h(-1), slaExempt: false, slaStop: 'closed', slaRiskHours: 4 },
    // stop_at = resolved: 修好早于截止，结单晚于截止 -> met
    { sr: 'SR-PAR-9', slaDueAt: h(-2), slaExempt: false, completedAt: h(-3), closedAt: h(-1), slaStop: 'resolved', slaRiskHours: 4 },
    // stop_at = closed: 修好早于截止，结单晚于截止 -> missed
    { sr: 'SR-PAR-10', slaDueAt: h(-2), slaExempt: false, completedAt: h(-3), closedAt: h(-1), slaStop: 'closed', slaRiskHours: 4 },
    // stop_at = resolved 且未修好但未过期 -> on_track
    { sr: 'SR-PAR-11', slaDueAt: h(10), slaExempt: false, completedAt: null, closedAt: h(-1), slaStop: 'resolved', slaRiskHours: 4 },
    // stop_at = null (跟随全局 closed) -> met
    { sr: 'SR-PAR-12', slaDueAt: h(-2), slaExempt: false, completedAt: h(-1), closedAt: h(-2), slaStop: null, slaRiskHours: null },
  ];

  for (let i = 0; i < cases.length; i++) {
    await insert(pool, 'tickets', {
      number: `WO-PAR-${i + 1}`,
      projectId: ids.project,
      siteId: ids.freeSite,
      title: `一致性测试 ${i + 1}`,
      reportedAt: h(-10),
      status: 'new',
      ...cases[i],
    });
  }

  const rows = (await pool.query(
    `select t.sr, t.sla_due_at, t.sla_exempt, t.closed_at, t.completed_at, t.sla_stop, t.sla_risk_hours,
            ${slaStateSql} as sql_state, now() as pg_now
     from tickets t
     where t.sr like 'SR-PAR-%'
     order by t.sr`,
  )).rows;
  assert.equal(rows.length, cases.length);

  for (const r of rows) {
    const jsState = slaState({
      slaDueAt: r.sla_due_at,
      slaExempt: r.sla_exempt,
      closedAt: r.closed_at,
      completedAt: r.completed_at,
      slaStop: r.sla_stop,
      slaRiskHours: r.sla_risk_hours,
    }, r.pg_now);
    assert.equal(jsState, r.sql_state, `${r.sr}: JS=${jsState} SQL=${r.sql_state}`);
  }
});

test('迁移 003 保留旧的客户名（去重合并）和工单截止时间', async () => {
  await pool.query('drop schema public cascade; create schema public');
  const m001 = await readFile(new URL('../migrations/001_init.sql', import.meta.url), 'utf8');
  const m003 = await readFile(new URL('../migrations/003_custom_sla.sql', import.meta.url), 'utf8');
  await pool.query(m001);

  const p1 = (await pool.query(`insert into projects (code, name, vendor, end_customer, country) values ('OLD1','旧项目一','示例厂商','示例客户','新加坡') returning id`)).rows[0].id;
  const p2 = (await pool.query(`insert into projects (code, name, vendor, end_customer, country) values ('OLD2','旧项目二','示例厂商',' 示例客户 ','新加坡') returning id`)).rows[0].id;
  const s1 = (await pool.query(`insert into sites (code, name, country) values ('OLDS','旧机房','新加坡') returning id`)).rows[0].id;
  const due = '2026-06-10T10:00:00.000Z';
  const tid = (await pool.query(
    `insert into tickets (number, sr, project_id, site_id, title, reported_at, sla_due_at, status)
     values ('WO-MIG-1','SR-MIG-1',$1,$2,'旧工单','2026-06-01T10:00:00Z',$3,'new') returning id`,
    [p1, s1, due],
  )).rows[0].id;

  await pool.query(m003);

  const custs = (await pool.query('select id, name from end_customers')).rows;
  assert.equal(custs.length, 1);
  assert.equal(custs[0].name, '示例客户');

  const projs = (await pool.query(
    'select p.id, ec.name from projects p join end_customers ec on ec.id = p.end_customer_id order by p.id',
  )).rows;
  assert.deepEqual(projs, [{ id: p1, name: '示例客户' }, { id: p2, name: '示例客户' }]);

  const ticket = (await pool.query('select sla_due_at, sla_stop, sla_risk_hours, sla_source from tickets where id = $1', [tid])).rows[0];
  assert.equal(ticket.sla_due_at.toISOString(), due);
  assert.equal(ticket.sla_stop, null);
  assert.equal(ticket.sla_risk_hours, null);
  assert.equal(ticket.sla_source, 'none');
});
