import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { call, get, ids, insert, newTicket, ok, pool, setup, teardown, upload } from './helper.ts';

before(setup);
after(teardown);

const later = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

async function makeProject(code: string, vendor: string, extra: Record<string, unknown> = {}) {
  return ok('admin', 'POST', '/projects', {
    code,
    name: `项目-${code}`,
    vendor,
    country: '新加坡',
    slaPolicyId: ids['5BD'],
    tamId: ids.tam,
    closePlatforms: ['平台甲'],
    ...extra,
  });
}

test('权限控制：非管理员访问厂商管理接口返回 403', async () => {
  for (const who of ['tam', 'l2', 'keeper', 'l1a']) {
    assert.equal((await call(who, 'GET', '/vendors')).status, 403, `${who} GET /vendors`);
    assert.equal((await call(who, 'POST', '/vendors', { name: '禁止厂商' })).status, 403, `${who} POST /vendors`);
    assert.equal((await call(who, 'PATCH', '/vendors/1', { srLabel: 'X' })).status, 403, `${who} PATCH /vendors/1`);
  }
});

test('厂商自动建档、改名同步项目、不区分大小写唯一、未配置导入厂商展示', async () => {
  // 保存项目时自动创建默认厂商配置
  const p1 = await makeProject('VD-AUTO', '示例厂商丙');
  let list = (await ok('admin', 'GET', '/vendors')).rows;
  const v = list.find((x: any) => x.name === '示例厂商丙');
  assert.ok(v);
  assert.equal(v.configured, true);
  assert.equal(v.srLabel, 'SR');
  assert.equal(v.reviewRequired, true);
  assert.equal(v.projectCount, 1);

  // 重复名称（不同大小写）返回 409
  assert.equal((await call('admin', 'POST', '/vendors', { name: 'DEMO-VENDOR' })).status, 201);
  assert.equal((await call('admin', 'POST', '/vendors', { name: 'demo-vendor' })).status, 409);

  // 厂商改名同步更新关联项目
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { name: '示例厂商丙新版', srLabel: 'Ticket ID' });
  const projRow = (await pool.query('select vendor from projects where id = $1', [p1.id])).rows[0];
  assert.equal(projRow.vendor, '示例厂商丙新版');

  // 模拟数据导入直接插入项目（无对应 vendors 记录）
  await insert(pool, 'projects', { code: 'VD-IMP', name: '导入项目', vendor: '示例导入厂商', country: '新加坡' });
  list = (await ok('admin', 'GET', '/vendors')).rows;
  const unconf = list.find((x: any) => x.name === '示例导入厂商');
  assert.ok(unconf);
  assert.equal(unconf.configured, false);
  assert.equal(unconf.srLabel, 'SR');
  assert.equal(unconf.reviewRequired, true);

  // 管理员补充配置后变为 configured: true
  await ok('admin', 'POST', '/vendors', { name: '示例导入厂商', srLabel: '工单号' });
  list = (await ok('admin', 'GET', '/vendors')).rows;
  const fixed = list.find((x: any) => x.name === '示例导入厂商');
  assert.equal(fixed.configured, true);
  assert.equal(fixed.srLabel, '工单号');
});

test('默认配置下完整流程和现在一致', async () => {
  const { id } = await newTicket({ parts: [{ name: '硬盘' }] });
  let t = await get(id);
  assert.equal(t.vendorConfig.srLabel, 'SR');
  assert.equal(t.vendorConfig.reviewRequired, true);
  const part = t.parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived', sn: 'DEF-NEW-1' });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/parts/${part}/pick`);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: '硬盘故障', actionTaken: '更换完成', parts: [{ id: part, used: true, badSn: 'DEF-BAD-1', badTo: 'pending_return' }],
  });
  assert.equal((await get(id)).status, 'pending_review');
  const failReview = await call('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true });
  assert.equal(failReview.status, 400);
  assert.deepEqual(failReview.body.details.failed, ['现场照片']);
  assert.equal((await upload('l1a', id, `kind=onsite&visitId=${v}`)).status, 201);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true });
  t = await get(id);
  assert.equal(t.status, 'waiting_customer');
  for (const c of t.closures) await ok('tam', 'POST', `/tickets/${id}/closures/${c.id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${id}/close`, {});
  assert.equal((await get(id)).status, 'closed');
});

test('免审核厂商完整流程：已修好与需要再次上门均自动通过，客户未关单不能结单', async () => {
  await ok('admin', 'POST', '/vendors', {
    name: '示例厂商乙',
    srLabel: 'Case ID',
    reviewRequired: false,
    requiredPhotos: ['onsite'],
    requireNewSn: true,
    requireBadSn: false,
    closePlatforms: ['平台乙'],
  });
  const proj = await makeProject('VD-B', '示例厂商乙', { closePlatforms: ['平台乙'] });

  // 1. 已修好免审核
  const { id } = await newTicket({ projectId: proj.id, parts: [{ name: '网卡' }] });
  let t = await get(id);
  assert.equal(t.srLabel, 'Case ID');
  const part = t.parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived', sn: 'B-NEW-1' });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/parts/${part}/pick`);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});

  // 缺照片时不能提交
  const noPhoto = await call('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: '网卡故障', actionTaken: '已更换', parts: [{ id: part, used: true, badTo: 'pending_return' }],
  });
  assert.equal(noPhoto.status, 400);
  assert.deepEqual(noPhoto.body.details.failed, ['维修过程照片']);
  // 失败后事务回滚，备件仍为 picked 状态
  assert.equal((await get(id)).parts[0].status, 'picked');

  // 上传照片后，因 requireBadSn=false，无坏件 SN 也可提交并免审核直达待客户关单
  assert.equal((await upload('l1a', id, `kind=onsite&visitId=${v}`)).status, 201);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: '网卡故障', actionTaken: '已更换', parts: [{ id: part, used: true, badTo: 'pending_return' }],
  });
  t = await get(id);
  assert.equal(t.status, 'waiting_customer');
  assert.equal(t.visits[0].reviewStatus, 'approved');
  assert.equal(t.visits[0].reviewNote, '按厂商设置免审核');
  assert.ok(t.history.some((h: any) => h.note?.includes('按厂商设置免审核')));

  // 客户未关单时仍不能直接结单
  const blocked = await call('tam', 'POST', `/tickets/${id}/close`, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'blocked');
  for (const c of t.closures) await ok('tam', 'POST', `/tickets/${id}/closures/${c.id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${id}/close`, {});
  assert.equal((await get(id)).status, 'closed');

  // 2. 需要再次上门同样免审核
  const r2 = await newTicket({ projectId: proj.id });
  const v2 = (await ok('tam', 'POST', `/tickets/${r2.id}/visits`, { scheduledAt: later(2), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${r2.id}/visits/${v2}/arrive`, {});
  assert.equal((await upload('l1a', r2.id, `kind=onsite&visitId=${v2}`)).status, 201);
  await ok('l1a', 'POST', `/tickets/${r2.id}/visits/${v2}/finish`, {
    result: 'revisit', findings: '缺背板', nextPlan: '申请背板再上门',
  });
  const t2 = await get(r2.id);
  assert.equal(t2.status, 'waiting_revisit');
  assert.equal(t2.visits[0].reviewStatus, 'approved');
  assert.equal(t2.visits[0].reviewNote, '按厂商设置免审核');
  const pending = (await ok('l2', 'GET', '/reviews')).rows;
  assert.ok(!pending.some((x: any) => x.ticketId === r2.id));
});

test('免审核缺新件 SN 或坏件 SN 时拒绝提交并逐项列出', async () => {
  await ok('admin', 'POST', '/vendors', {
    name: '示例厂商SN校验',
    reviewRequired: false,
    requiredPhotos: ['fault', 'part'],
    requireNewSn: true,
    requireBadSn: true,
  });
  const proj = await makeProject('VD-SN', '示例厂商SN校验');
  const { id } = await newTicket({ projectId: proj.id, parts: [{ name: '电源' }] });
  const part = (await get(id)).parts[0].id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived' });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});

  const res = await call('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: '电源坏', actionTaken: '已更换', parts: [{ id: part, used: true, badTo: 'pending_return' }],
  });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body.details.failed, ['故障照片', '备件照片', '新件 SN', '坏件 SN']);
});

test('按类型检查照片：工单详情与审核页逐项列出缺失类型', async () => {
  await ok('admin', 'POST', '/vendors', {
    name: '示例厂商甲',
    srLabel: 'SR 号',
    reviewRequired: true,
    requiredPhotos: ['fault', 'onsite', 'part'],
  });
  const proj = await makeProject('VD-A', '示例厂商甲');
  const { id } = await newTicket({ projectId: proj.id });
  const part = (await ok('tam', 'POST', `/tickets/${id}/parts`, { name: '风扇' })).id;
  await ok('keeper', 'PATCH', `/tickets/${id}/parts/${part}`, { status: 'arrived' });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  assert.equal((await upload('l1a', id, `kind=fault&visitId=${v}`)).status, 201);
  assert.equal((await upload('l1a', id, `kind=onsite&visitId=${v}`)).status, 201);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: '风扇异响', actionTaken: '已更换', parts: [{ id: part, used: true, sn: 'DEMO-NEW-1', badSn: 'DEMO-BAD-1', badReturn: true }],
  });

  const detail = await get(id);
  const photoChecks = detail.visits[0].checks.filter((c: any) => c.label.includes('照片'));
  assert.deepEqual(photoChecks, [
    { label: '故障照片', ok: true },
    { label: '维修过程照片', ok: true },
    { label: '备件照片', ok: false },
  ]);

  const reviews = (await ok('l2', 'GET', '/reviews')).rows;
  const row = reviews.find((r: any) => r.ticketId === id);
  assert.ok(row);
  assert.equal(row.srLabel, 'SR 号');
  assert.deepEqual(row.checks.filter((c: any) => c.label.includes('照片')), photoChecks);

  const failApprove = await call('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true });
  assert.equal(failApprove.status, 400);
  assert.deepEqual(failApprove.body.details.failed, ['备件照片']);

  assert.equal((await upload('l1a', id, `kind=part&visitId=${v}`)).status, 201);
  await ok('l2', 'POST', `/tickets/${id}/visits/${v}/review`, { approve: true });
  assert.equal((await get(id)).status, 'waiting_customer');

  // 没有用到备件时，不要求备件照片
  const other = (await newTicket({ projectId: proj.id })).id;
  const w = (await ok('tam', 'POST', `/tickets/${other}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${other}/visits/${w}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${other}/visits/${w}/finish`, { result: 'fixed', findings: '接口松动', actionTaken: '重新插拔' });
  assert.deepEqual((await get(other)).visits[0].checks.filter((c: any) => c.label.includes('照片')).map((c: any) => c.label), ['故障照片', '维修过程照片']);
});

test('自定义字段配置校验与值校验：必填、类型、日期、选项、多余键与大小上限', async () => {
  // 配置校验：非法 key、重复 key、超过 20 个、select 无选项
  assert.equal((await call('admin', 'POST', '/vendors', {
    name: '坏配置1',
    extraFields: [{ key: 'BadKey', label: '错键', stage: 'create', type: 'text', required: false, options: [] }],
  })).status, 400);
  assert.equal((await call('admin', 'POST', '/vendors', {
    name: '坏配置2',
    extraFields: [
      { key: 'dup', label: '一', stage: 'create', type: 'text', required: false, options: [] },
      { key: 'dup', label: '二', stage: 'finish', type: 'text', required: false, options: [] },
    ],
  })).status, 400);
  assert.equal((await call('admin', 'POST', '/vendors', {
    name: '坏配置3',
    extraFields: [{ key: 'sel', label: '下拉', stage: 'create', type: 'select', required: false, options: [] }],
  })).status, 400);
  assert.equal((await call('admin', 'POST', '/vendors', {
    name: '坏配置4',
    extraFields: Array.from({ length: 21 }, (_, i) => ({ key: `f_${i}`, label: `字段${i}`, stage: 'create', type: 'text', required: false, options: [] })),
  })).status, 400);

  const vd = await ok('admin', 'POST', '/vendors', {
    name: '示例厂商字段校验',
    extraFields: [
      { key: 'access_no', label: '入室单号', stage: 'create', type: 'text', required: true, options: [] },
      { key: 'service_lvl', label: '服务级别', stage: 'create', type: 'select', required: false, options: ['标准', '加急'] },
      { key: 'due_date', label: '期望日期', stage: 'create', type: 'date', required: false, options: [] },
      { key: 'handover', label: '交接单号', stage: 'finish', type: 'text', required: true, options: [] },
    ],
  });
  const proj = await makeProject('VD-EXT', '示例厂商字段校验');

  // 必填缺失
  assert.equal((await call('tam', 'POST', '/tickets', {
    sr: 'SR-EX-1', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1),
  })).status, 400);
  // 类型错误（非字符串）
  assert.equal((await call('tam', 'POST', '/tickets', {
    sr: 'SR-EX-2', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1),
    extra: { access_no: 12345 },
  })).status, 400);
  // 下拉选项错误
  assert.equal((await call('tam', 'POST', '/tickets', {
    sr: 'SR-EX-3', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1),
    extra: { access_no: 'AC-1', service_lvl: '非法选项' },
  })).status, 400);
  // 非法日期
  assert.equal((await call('tam', 'POST', '/tickets', {
    sr: 'SR-EX-4', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1),
    extra: { access_no: 'AC-1', due_date: '2026-02-30' },
  })).status, 400);
  // 多余键
  assert.equal((await call('tam', 'POST', '/tickets', {
    sr: 'SR-EX-5', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1),
    extra: { access_no: 'AC-1', unknown_key: 'x' },
  })).status, 400);
  // 总大小超限（>16KB）
  assert.equal((await call('tam', 'POST', '/tickets', {
    sr: 'SR-EX-6', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1),
    extra: { access_no: 'a'.repeat(20_000) },
  })).status, 400);

  // 正常建单
  const { id } = await newTicket({
    projectId: proj.id,
    extra: { access_no: 'AC-100', service_lvl: '加急', due_date: '2026-12-31' },
  });
  let t = await get(id);
  assert.deepEqual(t.extra, { access_no: 'AC-100', service_lvl: '加急', due_date: '2026-12-31' });

  // 离场必填检查
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  assert.equal((await call('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: 'f', actionTaken: 'a',
  })).status, 400);
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, {
    result: 'fixed', findings: 'f', actionTaken: 'a', extra: { handover: 'HO-9' },
  });
  assert.deepEqual((await get(id)).visits[0].extra, { handover: 'HO-9' });

  // 删除字段后旧值仍在；新增必填字段不挡住旧工单编辑其他内容
  await ok('admin', 'PATCH', `/vendors/${vd.id}`, {
    extraFields: [
      { key: 'access_no', label: '入室单号', stage: 'create', type: 'text', required: true, options: [] },
      { key: 'new_req', label: '新增必填项', stage: 'create', type: 'text', required: true, options: [] },
    ],
  });
  t = await get(id);
  assert.equal(t.extra.service_lvl, '加急', '删除字段后旧值必须保留');
  assert.equal(t.visits[0].extra.handover, 'HO-9', '删除离场字段后旧值必须保留');

  // 编辑普通字段（不带 extra）不被新增必填项挡住
  await ok('tam', 'PATCH', `/tickets/${id}`, { version: t.version, patch: { description: '只改描述' } });
  t = await get(id);
  assert.equal(t.description, '只改描述');
  assert.equal(t.extra.service_lvl, '加急');

  // 修改 extra 时才会检查新增必填项
  assert.equal((await call('tam', 'PATCH', `/tickets/${id}`, { version: t.version, patch: { extra: { access_no: 'AC-101' } } })).status, 400);
  await ok('tam', 'PATCH', `/tickets/${id}`, { version: t.version, patch: { extra: { access_no: 'AC-101', new_req: '已补' } } });
  t = await get(id);
  assert.equal(t.extra.access_no, 'AC-101');
  assert.equal(t.extra.service_lvl, '加急', '编辑其他字段不能丢弃已删除字段旧值');
});

test('并发修改不同自定义字段不互相覆盖；改同字段报 edit_conflict；修改记录带字段名称和前后值', async () => {
  await ok('admin', 'POST', '/vendors', {
    name: '示例厂商并发',
    extraFields: [
      { key: 'field_a', label: '字段甲', stage: 'create', type: 'text', required: false, options: [] },
      { key: 'field_b', label: '字段乙', stage: 'create', type: 'text', required: false, options: [] },
    ],
  });
  const proj = await makeProject('VD-CONC', '示例厂商并发');
  const { id } = await newTicket({ projectId: proj.id, extra: { field_a: 'A0', field_b: 'B0' } });
  const { version } = await get(id);

  await Promise.all([
    ok('tam', 'PATCH', `/tickets/${id}`, { version, patch: { extra: { field_a: 'A1' } } }),
    ok('l2', 'PATCH', `/tickets/${id}`, { version, patch: { extra: { field_b: 'B1' } } }),
  ]);
  const t = await get(id);
  assert.equal(t.extra.field_a, 'A1');
  assert.equal(t.extra.field_b, 'B1');

  // 同一字段冲突
  const clash = await call('tam', 'PATCH', `/tickets/${id}`, { version, patch: { extra: { field_a: 'A2' } } });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error, 'edit_conflict');
  assert.equal(clash.body.details.fields[0].field, 'extra.field_a');
  assert.equal(clash.body.details.fields[0].label, '字段甲');
  assert.equal(clash.body.details.fields[0].current, 'A1');

  // 检查审计日志里记录的是 extra.field_a / extra.field_b 且包含 label，不是原始 extra
  const changes = t.history.flatMap((h: any) => h.changes);
  assert.ok(!changes.some((c: any) => c.field === 'extra'), '不应记录原始 extra 字段');
  const ca = changes.find((c: any) => c.field === 'extra.field_a');
  const cb = changes.find((c: any) => c.field === 'extra.field_b');
  assert.deepEqual({ label: ca.label, from: ca.from, to: ca.to }, { label: '字段甲', from: 'A0', to: 'A1' });
  assert.deepEqual({ label: cb.label, from: cb.from, to: cb.to }, { label: '字段乙', from: 'B0', to: 'B1' });
});

test('配置改变不影响正在待审核的工单', async () => {
  const vd = await ok('admin', 'POST', '/vendors', { name: '示例厂商切换', reviewRequired: true });
  const proj = await makeProject('VD-SW', '示例厂商切换');
  const { id } = await newTicket({ projectId: proj.id });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${id}/visits/${v}/finish`, { result: 'fixed', findings: 'f', actionTaken: 'a' });
  assert.equal((await get(id)).status, 'pending_review');

  // 把厂商改为免审核
  await ok('admin', 'PATCH', `/vendors/${vd.id}`, { reviewRequired: false });
  const t = await get(id);
  assert.equal(t.status, 'pending_review');
  assert.equal(t.visits[0].reviewStatus, 'pending');
});

// 会重建数据库，必须放在最后
test('删掉的字段保留名称；没改的旧选项不拦；补充时可以清空以前填的内容', async () => {
  const field = (key: string, label: string, stage: string, more = {}) => ({ key, label, stage, type: 'text', required: false, options: [], ...more });
  const level = field('level', '级别', 'finish', { type: 'select', options: ['甲级', '乙级'] });
  const vd = await ok('admin', 'POST', '/vendors', { name: '示例厂商停用字段', extraFields: [field('door', '门禁号', 'create'), level, field('memo', '补充说明', 'finish')] });
  const proj = await makeProject('VD-OLD', vd.name);
  const { id } = await newTicket({ projectId: proj.id, extra: { door: 'D-1' } });
  const v = (await ok('tam', 'POST', `/tickets/${id}/visits`, { scheduledAt: later(1), engineerId: ids.l1a })).id;
  const url = `/tickets/${id}/visits/${v}`;
  const result = { result: 'fixed', findings: 'f', actionTaken: 'a' };
  await ok('l1a', 'POST', `${url}/arrive`, {});
  await ok('l1a', 'POST', `${url}/finish`, { ...result, extra: { level: '甲级', memo: '写错了' } });
  await ok('l2', 'POST', `${url}/review`, { approve: false, note: '请补充' });

  await ok('admin', 'PATCH', `/vendors/${vd.id}`, { extraFields: [{ ...level, options: ['乙级'] }, field('memo', '补充说明', 'finish')] });
  const door = (await get(id)).vendorConfig.extraFields.find((f: any) => f.key === 'door');
  assert.deepEqual([door.label, door.active], ['门禁号', false], '停用后仍能查到字段名称');
  assert.equal((await call('tam', 'POST', '/tickets', { sr: 'SR-OLD-2', projectId: proj.id, siteId: ids.freeSite, description: '测试', reportedAt: later(-1), extra: { door: 'D-2' } })).status, 400, '停用的字段不能再填');

  await ok('l1a', 'POST', `${url}/finish`, { ...result, extra: { level: '甲级', memo: '' } });
  assert.deepEqual((await get(id)).visits[0].extra, { level: '甲级' });

  // 重新加回同名字段就恢复使用，不会出现两份
  await ok('admin', 'PATCH', `/vendors/${vd.id}`, { extraFields: [field('door', '门禁卡号', 'create')] });
  const fields = (await get(id)).vendorConfig.extraFields;
  assert.deepEqual(fields.filter((f: any) => f.key === 'door').map((f: any) => [f.label, f.active]), [['门禁卡号', undefined]]);
  assert.equal(fields.length, 3);
});

test('迁移 004 按现有项目厂商去重回填 vendors，并为工单和上门增加 extra 默认空对象', async () => {
  await pool.query('drop schema public cascade; create schema public');
  const m001 = await readFile(new URL('../migrations/001_init.sql', import.meta.url), 'utf8');
  const m002 = await readFile(new URL('../migrations/002_inventory.sql', import.meta.url), 'utf8');
  const m003 = await readFile(new URL('../migrations/003_custom_sla.sql', import.meta.url), 'utf8');
  const m004 = await readFile(new URL('../migrations/004_vendor_profiles.sql', import.meta.url), 'utf8');
  await pool.query(m001);
  await pool.query(m002);
  await pool.query(m003);

  const p1 = (await pool.query(`insert into projects (code, name, vendor, country) values ('M1','甲一','示例厂商甲','新加坡') returning id`)).rows[0].id;
  const p2 = (await pool.query(`insert into projects (code, name, vendor, country) values ('M2','甲二',' 示例厂商甲 ','新加坡') returning id`)).rows[0].id;
  const p3 = (await pool.query(`insert into projects (code, name, vendor, country) values ('M3','乙一','DemoVendor','新加坡') returning id`)).rows[0].id;
  const p4 = (await pool.query(`insert into projects (code, name, vendor, country) values ('M4','乙二','demovendor','新加坡') returning id`)).rows[0].id;
  const s = (await pool.query(`insert into sites (code, name, country) values ('MS','旧机房','新加坡') returning id`)).rows[0].id;
  const tid = (await pool.query(
    `insert into tickets (number, sr, project_id, site_id, title, reported_at, status) values ('WO-M4-1','SR-M4-1',$1,$2,'旧工单','2026-06-01T00:00:00Z','new') returning id`,
    [p1, s],
  )).rows[0].id;
  const vid = (await pool.query(
    `insert into visits (ticket_id, seq, status) values ($1, 1, 'planned') returning id`,
    [tid],
  )).rows[0].id;

  await pool.query(m004);

  const vendors = (await pool.query('select name, sr_label, review_required, required_photos, require_new_sn, require_bad_sn, extra_fields from vendors order by name')).rows;
  assert.equal(vendors.length, 2);
  assert.equal(vendors[0].name, 'DemoVendor');
  assert.equal(vendors[1].name, '示例厂商甲');
  assert.equal(vendors[1].sr_label, 'SR');
  assert.equal(vendors[1].review_required, true);
  assert.deepEqual(vendors[1].required_photos, []);
  assert.deepEqual(vendors[1].extra_fields, []);

  const projs = (await pool.query('select id, vendor from projects where id = any($1::int[]) order by id', [[p1, p2, p3, p4]])).rows;
  assert.deepEqual(projs, [
    { id: p1, vendor: '示例厂商甲' },
    { id: p2, vendor: '示例厂商甲' },
    { id: p3, vendor: 'DemoVendor' },
    { id: p4, vendor: 'DemoVendor' },
  ]);

  assert.deepEqual((await pool.query('select extra from tickets where id = $1', [tid])).rows[0].extra, {});
  assert.deepEqual((await pool.query('select extra from visits where id = $1', [vid])).rows[0].extra, {});
});
