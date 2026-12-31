import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, get, ids, insert, newTicket, ok, pool, setup, teardown, upload } from './helper.ts';

const { missingItems } = await import('../src/checklists.ts');
const { isOnVisit } = await import('../src/permissions.ts');

before(setup);
after(teardown);

async function createTemplate(body: Record<string, unknown>) {
  return ok('admin', 'POST', '/checklist-templates', body);
}

async function clearTemplates() {
  await pool.query('delete from checklist_templates');
}

async function makeTicketWithVisit(
  opts: { projectId?: number; siteId?: number; engineerId?: number; supportId?: number | null } = {},
) {
  const t = await newTicket({
    projectId: opts.projectId ?? ids.project,
    siteId: opts.siteId ?? ids.freeSite,
    description: '示例厂商甲服务器检查工单',
  });
  const v = await ok('tam', 'POST', `/tickets/${t.id}/visits`, {
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    engineerId: opts.engineerId ?? ids.l1a,
    supportId: opts.supportId ?? null,
  });
  return { ticketId: t.id as number, visitId: v.id as number };
}

test('迁移后不预置模板；无匹配模板时返回空且不写数据库', async () => {
  const list = await ok('admin', 'GET', '/checklist-templates');
  assert.equal(list.rows.length, 0);

  const { ticketId, visitId } = await makeTicketWithVisit();
  const res = await ok('l1a', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.equal(res.generated, false);
  assert.equal(res.canRegenerate, false);
  assert.deepEqual(res.items, []);

  const count = (await pool.query('select count(*)::int n from visit_checklists where visit_id = $1', [visitId])).rows[0].n;
  assert.equal(count, 0);
});

test('非管理员维护模板返回 403；strictObject 多余字段与超 40 项返回 400', async () => {
  const sample = {
    name: '示例厂商甲通用模板',
    items: [{ title: '核对设备 SN', stage: 'onsite', actor: 'field' }],
  };
  const created = await createTemplate(sample);

  for (const who of ['tam', 'l2', 'keeper', 'l1a']) {
    assert.equal((await call(who, 'GET', '/checklist-templates')).status, 403, `${who} list`);
    assert.equal((await call(who, 'POST', '/checklist-templates', sample)).status, 403, `${who} create`);
    assert.equal((await call(who, 'PATCH', `/checklist-templates/${created.id}`, { version: created.version, name: '越权修改' })).status, 403, `${who} patch`);
    assert.equal((await call(who, 'DELETE', `/checklist-templates/${created.id}`)).status, 403, `${who} delete`);
    assert.equal((await call(who, 'POST', `/checklist-templates/${created.id}/copy`, {})).status, 403, `${who} copy`);
    assert.equal((await call(who, 'POST', '/checklist-templates/preview', { ticketId: 1 })).status, 403, `${who} preview`);
  }

  // strictObject 拒绝多余字段
  const extra = await call('admin', 'POST', '/checklist-templates', { ...sample, unknownField: 123 });
  assert.equal(extra.status, 400);

  // 超过 40 项返回 400
  const tooMany = await call('admin', 'POST', '/checklist-templates', {
    name: '超长模板',
    items: Array.from({ length: 41 }, (_, i) => ({ title: `检查项 ${i + 1}`, stage: 'onsite', actor: 'field' })),
  });
  assert.equal(tooMany.status, 400);

  await clearTemplates();
});

test('四种范围各自匹配、组合匹配及同名项目只保留范围最窄那一条', async () => {
  await clearTemplates();
  const custA = await ok('admin', 'POST', '/end-customers', { name: '示例客户甲', note: '虚构客户' });
  const custB = await ok('admin', 'POST', '/end-customers', { name: '示例客户乙', note: '虚构客户' });

  const siteJP1 = await ok('admin', 'POST', '/sites', {
    code: 'JP-DC1', name: '示例东京机房一', country: 'Japan', timezone: 'Asia/Tokyo', onsiteConfirmRequired: false,
  });
  const siteJP2 = await ok('admin', 'POST', '/sites', {
    code: 'JP-DC2', name: '示例东京机房二', country: 'Japan', timezone: 'Asia/Tokyo', onsiteConfirmRequired: false,
  });
  const siteMY1 = await ok('admin', 'POST', '/sites', {
    code: 'MY-DC1', name: '示例吉隆坡机房', country: 'Malaysia', timezone: 'Asia/Kuala_Lumpur', onsiteConfirmRequired: false,
  });

  const projA = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-VA', name: '示例厂商甲项目', vendor: '示例厂商甲-Alpha', endCustomerId: custA.id, country: 'Japan', slaPolicyId: ids['5BD'],
  });
  const projB = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-VB', name: '示例厂商乙项目', vendor: '示例厂商乙-Beta', endCustomerId: custB.id, country: 'Malaysia', slaPolicyId: ids['5BD'],
  });

  // 1. 全部范围（最宽）
  await createTemplate({
    name: '全部通用模板',
    items: [
      { title: '核对设备 SN', stage: 'onsite', actor: 'field', required: true, needPhoto: false, note: '通用版' },
      { title: '记录工单编号', stage: 'before', actor: 'office', required: true },
    ],
  });
  // 2. 仅按厂商（不区分大小写与首尾空格）
  await createTemplate({
    name: '厂商甲模板',
    vendor: '  示例厂商甲-alpha  ',
    items: [
      { title: '厂商甲防静电检查', stage: 'onsite', actor: 'field', required: true },
      { title: '核对设备 SN', stage: 'onsite', actor: 'field', required: true, needPhoto: true, note: '厂商版' },
    ],
  });
  // 3. 仅按最终客户
  await createTemplate({
    name: '客户甲模板',
    endCustomerId: custA.id,
    items: [
      { title: '客户甲入室确认', stage: 'before', actor: 'office', required: true },
    ],
  });
  // 4. 仅按国家（不区分大小写）
  await createTemplate({
    name: '日本国家模板',
    country: ' japan ',
    items: [
      { title: '填写当地访客单', stage: 'before', actor: 'field', required: true },
    ],
  });
  // 5. 仅按机房多选（2 个机房）
  await createTemplate({
    name: '东京双机房模板',
    siteIds: [siteJP1.id, siteJP2.id],
    items: [
      { title: '双机房安全门禁', stage: 'before', actor: 'field', required: true },
      { title: '核对设备 SN', stage: 'onsite', actor: 'field', required: true, needPhoto: true, needResult: true, note: '机房双选版' },
    ],
  });
  // 6. 组合范围：厂商 + 客户 + 国家 + 单机房（最窄），且内含阻塞顺序
  await createTemplate({
    name: '厂商甲客户甲东京一号专属模板',
    vendor: '示例厂商甲-ALPHA',
    endCustomerId: custA.id,
    country: 'JAPAN',
    siteIds: [siteJP1.id],
    items: [
      { title: '先签保密协议', stage: 'onsite', actor: 'field', required: true, blocking: true },
      { title: '核对设备 SN', stage: 'onsite', actor: 'field', required: true, needPhoto: true, needResult: true, note: '最窄专属版' },
      { title: '离场清理线缆', stage: 'leave', actor: 'field', required: true },
    ],
  });
  // 7. 停用模板（不应匹配）
  await createTemplate({
    name: '停用模板',
    vendor: '示例厂商甲-Alpha',
    active: false,
    items: [{ title: '停用项不应出现', stage: 'onsite', actor: 'field' }],
  });

  // 匹配 projA + siteJP1：全部 6 个启用模板都命中
  const tv1 = await makeTicketWithVisit({ projectId: projA.id, siteId: siteJP1.id });
  const c1 = await ok('tam', 'GET', `/tickets/${tv1.ticketId}/visits/${tv1.visitId}/checklist`);
  assert.equal(c1.generated, false);
  const titles1 = c1.items.map((x: any) => x.title);
  assert.ok(!titles1.includes('停用项不应出现'));
  assert.equal(titles1.filter((t: string) => t === '核对设备 SN').length, 1, '同名项目只保留一条');
  const snItem = c1.items.find((x: any) => x.title === '核对设备 SN');
  assert.equal(snItem.note, '最窄专属版');
  assert.equal(snItem.needPhoto, true);
  assert.equal(snItem.needResult, true);
  // 验证最窄模板内部顺序未被破坏：「核对设备 SN」排在「先签保密协议」之后，受其阻塞
  assert.ok(titles1.indexOf('先签保密协议') < titles1.indexOf('核对设备 SN'));
  assert.equal(snItem.blockedBy?.title, '先签保密协议');

  // 匹配 projA + siteJP2：命中通用、厂商甲、客户甲、日本、双机房，但不命中单机房专属
  const tv2 = await makeTicketWithVisit({ projectId: projA.id, siteId: siteJP2.id });
  const c2 = await ok('tam', 'GET', `/tickets/${tv2.ticketId}/visits/${tv2.visitId}/checklist`);
  assert.equal(c2.items.find((x: any) => x.title === '核对设备 SN').note, '机房双选版');
  assert.ok(c2.items.some((x: any) => x.title === '双机房安全门禁'));
  assert.ok(!c2.items.some((x: any) => x.title === '先签保密协议'));

  // 匹配 projB + siteMY1：只命中通用模板
  const tv3 = await makeTicketWithVisit({ projectId: projB.id, siteId: siteMY1.id });
  const c3 = await ok('tam', 'GET', `/tickets/${tv3.ticketId}/visits/${tv3.visitId}/checklist`);
  assert.deepEqual(c3.items.map((x: any) => x.title), ['核对设备 SN', '记录工单编号']);
  assert.equal(c3.items[0].note, '通用版');

  // 预览不写库
  const cnt = (await pool.query('select count(*)::int n from visit_checklists where visit_id = any($1::int[])', [[tv1.visitId, tv2.visitId, tv3.visitId]])).rows[0].n;
  assert.equal(cnt, 0);

  await clearTemplates();
});

test('修改与删除模板不影响已生成清单；未做任何项时可重新生成，已做一项后禁止重新生成', async () => {
  await clearTemplates();
  const tplOld = await createTemplate({
    name: '示例厂商甲旧模板',
    vendor: '示例厂商',
    items: [
      { title: '旧项一', stage: 'before', actor: 'field', required: true },
      { title: '旧项二', stage: 'onsite', actor: 'field', required: true },
    ],
  });

  const { ticketId, visitId } = await makeTicketWithVisit();
  const preview = await ok('l1a', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.equal(preview.generated, false);

  // 第一次打勾触发快照落库
  const afterCheck = await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: preview.items[0].itemKey,
    status: 'done',
  });
  assert.equal(afterCheck.generated, true);
  assert.equal(afterCheck.canRegenerate, false);

  // 修改模板内容，已生成的清单完全不受影响
  const updatedTpl = await ok('admin', 'PATCH', `/checklist-templates/${tplOld.id}`, {
    version: tplOld.version,
    items: [
      { title: '新项一', stage: 'before', actor: 'field', required: true },
      { title: '新项二', stage: 'onsite', actor: 'field', required: true },
    ],
  });
  assert.equal(updatedTpl.version, tplOld.version + 1);

  const afterTplEdit = await ok('l1a', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.deepEqual(afterTplEdit.items.map((x: any) => x.title), ['旧项一', '旧项二']);

  // 已做一项时尝试重新生成 → 409
  const regenBlocked = await call('tam', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/regenerate`, {});
  assert.equal(regenBlocked.status, 409);

  // 取消第一项的打勾，所有项回到 pending
  const afterCancel = await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: afterTplEdit.items[0].itemKey,
    status: 'pending',
  });
  assert.equal(afterCancel.canRegenerate, true);

  // 换一个新项目和机房并配置新模板，再重新生成
  const custX = await ok('admin', 'POST', '/end-customers', { name: '示例客户甲-换项目' });
  const siteX = await ok('admin', 'POST', '/sites', {
    code: 'SG-X', name: '示例机房甲', country: '新加坡', timezone: 'Asia/Singapore', onsiteConfirmRequired: false,
  });
  const projX = await ok('admin', 'POST', '/projects', {
    code: 'PRJ-X', name: '示例厂商甲新项目', vendor: '示例厂商甲', endCustomerId: custX.id, country: '新加坡', slaPolicyId: ids['5BD'],
  });
  await createTemplate({
    name: '示例厂商甲新机房模板',
    vendor: '示例厂商甲',
    siteIds: [siteX.id],
    items: [{ title: '换项目后的专属检查', stage: 'onsite', actor: 'field', required: true }],
  });

  const ticketDetail = await get(ticketId);
  await ok('tam', 'PATCH', `/tickets/${ticketId}`, {
    version: ticketDetail.version,
    reason: '更正工单所属项目与机房',
    patch: { projectId: projX.id, siteId: siteX.id },
  });

  const regenOk = await ok('tam', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/regenerate`, {});
  assert.equal(regenOk.generated, true);
  assert.deepEqual(regenOk.items.map((x: any) => x.title), ['换项目后的专属检查']);

  // 删除模板也不影响已生成的清单
  await ok('admin', 'DELETE', `/checklist-templates/${updatedTpl.id}`);
  const stillThere = await ok('l1a', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.deepEqual(stillThere.items.map((x: any) => x.title), ['换项目后的专属检查']);

  await clearTemplates();
});

test('两人同时打第一个勾只生成一份 visit_checklists，且双方提交都生效', async () => {
  await clearTemplates();
  await createTemplate({
    name: '并发测试模板',
    items: [
      { title: '办公室确认权限', stage: 'before', actor: 'office', required: true },
      { title: '现场核对机柜', stage: 'onsite', actor: 'field', required: true },
    ],
  });

  const { ticketId, visitId } = await makeTicketWithVisit();
  const preview = await ok('tam', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.equal(preview.generated, false);

  const [r1, r2] = await Promise.all([
    call('tam', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
      itemKey: preview.items[0].itemKey,
      status: 'done',
    }),
    call('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
      itemKey: preview.items[1].itemKey,
      status: 'done',
    }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  const vcCount = (await pool.query('select count(*)::int n from visit_checklists where visit_id = $1', [visitId])).rows[0].n;
  assert.equal(vcCount, 1);

  const finalView = await ok('tam', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.equal(finalView.items.length, 2);
  assert.ok(finalView.items.every((x: any) => x.status === 'done'));

  await clearTemplates();
});

test('阻塞校验、照片/结果/不适用原因校验、跨工单及跨上门附件拒绝、取消打勾审计记录', async () => {
  await clearTemplates();
  await createTemplate({
    name: '严格校验模板',
    items: [
      { title: '出发前确认备件', stage: 'before', actor: 'field', required: true, blocking: true },
      { title: '出发前联系驻场', stage: 'before', actor: 'field', required: true },
      { title: '现场拍照确认 SN', stage: 'onsite', actor: 'field', required: true, needPhoto: true, needResult: true, blocking: true },
      { title: '现场更换硬盘', stage: 'onsite', actor: 'field', required: true },
    ],
  });

  const tvA = await makeTicketWithVisit();
  const tvOther = await makeTicketWithVisit();

  // 给 tvA 本次上门上传一张合法照片
  const upOk = await upload('l1a', tvA.ticketId, `kind=onsite&visitId=${tvA.visitId}`);
  assert.equal(upOk.status, 201);
  const validAttId = upOk.body.id as number;

  // 给 tvOther 别的工单上传一张照片
  const upOtherTicket = await upload('l1a', tvOther.ticketId, `kind=onsite&visitId=${tvOther.visitId}`);
  assert.equal(upOtherTicket.status, 201);
  const otherTicketAttId = upOtherTicket.body.id as number;

  // 给 tvA 不关联 visitId 的照片（不应属于本次上门）
  const upNoVisit = await upload('l1a', tvA.ticketId, 'kind=onsite');
  assert.equal(upNoVisit.status, 201);
  const noVisitAttId = upNoVisit.body.id as number;

  const preview = await ok('l1a', 'GET', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist`);
  const [itBefore1, itBefore2, itOnsite1, itOnsite2] = preview.items;

  // 1. 同阶段阻塞项未完成时，后一项被后端 409 拒绝并指出等待项名称
  const blocked = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itBefore2.itemKey,
    status: 'done',
  });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /出发前确认备件/);

  // 2. 不同阶段互不阻塞：现场阶段第一项可以独立校验
  // 缺少结果 → 400
  const noResult = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite1.itemKey,
    status: 'done',
    attachmentIds: [validAttId],
  });
  assert.equal(noResult.status, 400);

  // 缺少照片 → 400
  const noPhoto = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite1.itemKey,
    status: 'done',
    resultText: '已核对 SN-MOCK-01',
  });
  assert.equal(noPhoto.status, 400);

  // 使用别的工单的附件 ID → 400
  const wrongTicketAtt = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite1.itemKey,
    status: 'done',
    resultText: '已核对 SN-MOCK-01',
    attachmentIds: [otherTicketAttId],
  });
  assert.equal(wrongTicketAtt.status, 400);

  // 使用未绑定本次上门的附件 ID → 400
  const wrongVisitAtt = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite1.itemKey,
    status: 'done',
    resultText: '已核对 SN-MOCK-01',
    attachmentIds: [noVisitAttId],
  });
  assert.equal(wrongVisitAtt.status, 400);

  // 补齐结果和本工单本次上门的附件 ID → 200
  const doneOnsite1 = await ok('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite1.itemKey,
    status: 'done',
    resultText: '已核对 SN-MOCK-01',
    attachmentIds: [validAttId],
  });
  const savedOnsite1 = doneOnsite1.items.find((x: any) => x.itemKey === itOnsite1.itemKey);
  assert.equal(savedOnsite1.status, 'done');
  assert.deepEqual(savedOnsite1.attachmentIds, [validAttId]);

  // 阻塞解除后，现场第二项标记不适用：没写原因 → 400
  const naNoReason = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite2.itemKey,
    status: 'na',
  });
  assert.equal(naNoReason.status, 400);

  // 写原因标记不适用 → 200
  const naOk = await ok('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite2.itemKey,
    status: 'na',
    naReason: '现场排查为线缆松动，无需更换硬盘',
  });
  assert.equal(naOk.items.find((x: any) => x.itemKey === itOnsite2.itemKey).status, 'na');

  // 取消打勾：清空结果/附件并写入 audit_log
  const cancelled = await ok('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/checklist/check`, {
    itemKey: itOnsite1.itemKey,
    status: 'pending',
  });
  const resetItem = cancelled.items.find((x: any) => x.itemKey === itOnsite1.itemKey);
  assert.equal(resetItem.status, 'pending');
  assert.equal(resetItem.resultText, null);
  assert.deepEqual(resetItem.attachmentIds, []);
  assert.equal(resetItem.completedBy, null);
  assert.equal(resetItem.completedAt, null);

  const detail = await get(tvA.ticketId);
  const cancelLog = detail.history.find((h: any) => h.action === '取消检查项');
  assert.ok(cancelLog, '取消打勾必须写入 audit_log');
  assert.ok(
    cancelLog.changes.some((c: any) => c.field.includes('现场拍照确认 SN') && c.from === '已做' && c.to === '未做'),
    'audit_log 应记录取消前的状态变化',
  );

  // 再测试同工单第 2 次上门时，第 1 次上门的附件不能用于第 2 次上门
  await ok('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${tvA.visitId}/finish`, {
    result: 'revisit',
    findings: '测试再次上门',
    nextPlan: '次日二次上门',
    checklistNote: '机房提前关门',
  });
  const visit2 = await ok('tam', 'POST', `/tickets/${tvA.ticketId}/visits`, {
    reason: '二次上门测试',
    scheduledAt: new Date(Date.now() + 7200_000).toISOString(),
    engineerId: ids.l1a,
  });
  const v2Preview = await ok('l1a', 'GET', `/tickets/${tvA.ticketId}/visits/${visit2.id}/checklist`);
  const v2Onsite1 = v2Preview.items.find((x: any) => x.title === '现场拍照确认 SN');
  const crossVisitAtt = await call('l1a', 'POST', `/tickets/${tvA.ticketId}/visits/${visit2.id}/checklist/check`, {
    itemKey: v2Onsite1.itemKey,
    status: 'done',
    resultText: '尝试跨上门引用附件',
    attachmentIds: [validAttId],
  });
  assert.equal(crossVisitAtt.status, 400);

  await clearTemplates();
});

test('角色权限与可见性：一线不能做 office 项、看不到工单返回 404、改派后新工程师能继续', async () => {
  await clearTemplates();
  await createTemplate({
    name: '权限与改派模板',
    items: [
      { title: '办公室确认授权书', stage: 'before', actor: 'office', required: true },
      { title: '现场核对机柜号', stage: 'onsite', actor: 'field', required: true },
      { title: '离场复核指示灯', stage: 'leave', actor: 'field', required: true },
    ],
  });

  const { ticketId, visitId } = await makeTicketWithVisit({ engineerId: ids.l1a });

  // 看不到工单的 l1b 返回 404
  assert.equal((await call('l1b', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`)).status, 404);
  assert.equal((await call('l1b', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, { itemKey: 'x', status: 'done' })).status, 404);
  assert.equal((await call('l1b', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/regenerate`, {})).status, 404);

  const preview = await ok('l1a', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  const [officeItem, fieldItem1, fieldItem2] = preview.items;
  assert.equal(officeItem.canCheck, false);
  assert.equal(fieldItem1.canCheck, true);

  // 一线不能做 office 项 → 403
  const l1Office = await call('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: officeItem.itemKey,
    status: 'done',
  });
  assert.equal(l1Office.status, 403);

  // keeper 看得到工单，但不能做 office 或 field 项 → 403
  const keeperField = await call('keeper', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: fieldItem1.itemKey,
    status: 'done',
  });
  assert.equal(keeperField.status, 403);

  // TAM / L2 可以做 office 项
  const tamOffice = await ok('tam', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: officeItem.itemKey,
    status: 'done',
  });
  assert.equal(tamOffice.items[0].status, 'done');

  // 原工程师 l1a 完成第一项现场检查
  await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: fieldItem1.itemKey,
    status: 'done',
  });

  // 改派给 l1b
  await ok('tam', 'PATCH', `/tickets/${ticketId}/visits/${visitId}`, {
    engineerId: ids.l1b,
    changeNote: '原工程师临时改派给另一名一线',
  });

  // 原工程师 l1a 看不到工单了 → 404
  assert.equal((await call('l1a', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`)).status, 404);

  // 新工程师 l1b 可以看到之前已完成的项，并接着做剩余项
  const l1bView = await ok('l1b', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  assert.equal(l1bView.items.find((x: any) => x.itemKey === fieldItem1.itemKey).status, 'done');
  const l1bNext = await ok('l1b', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: fieldItem2.itemKey,
    status: 'done',
  });
  assert.ok(l1bNext.items.every((x: any) => x.status === 'done'));

  // 单独校验导出的 isOnVisit 函数
  assert.equal(isOnVisit({ id: ids.l1b, username: 'l1b', name: '测试l1b', roles: ['l1'], mustChangePassword: false }, { engineerId: ids.l1b, supportId: null }), true);
  assert.equal(isOnVisit({ id: ids.l1a, username: 'l1a', name: '测试l1a', roles: ['l1'], mustChangePassword: false }, { engineerId: ids.l1b, supportId: ids.l1a }), true);
  assert.equal(isOnVisit({ id: ids.l1a, username: 'l1a', name: '测试l1a', roles: ['l1'], mustChangePassword: false }, { engineerId: ids.l1b, supportId: null }), false);

  await clearTemplates();
});

test('missingItems 覆盖三个阶段及未生成/已生成（done、na、pending、选做项）', async () => {
  await clearTemplates();
  await createTemplate({
    name: '三阶段缺失检测模板',
    items: [
      { title: '出发前必做', stage: 'before', actor: 'office', required: true },
      { title: '出发前选做', stage: 'before', actor: 'field', required: false },
      { title: '现场必做一', stage: 'onsite', actor: 'field', required: true },
      { title: '现场必做二', stage: 'onsite', actor: 'field', required: true },
      { title: '离场前必做', stage: 'leave', actor: 'field', required: true },
    ],
  });

  const { ticketId, visitId } = await makeTicketWithVisit();

  // 尚未生成清单时按匹配模板计算，只包含必做项
  assert.deepEqual(await missingItems(pool, visitId, 'before'), ['出发前必做']);
  assert.deepEqual(await missingItems(pool, visitId, 'onsite'), ['现场必做一', '现场必做二']);
  assert.deepEqual(await missingItems(pool, visitId, 'leave'), ['离场前必做']);

  // 生成并完成部分项：before 标记 done，onsite 一项 done、一项 na，leave 保持 pending
  const preview = await ok('tam', 'GET', `/tickets/${ticketId}/visits/${visitId}/checklist`);
  const byTitle = (t: string) => preview.items.find((x: any) => x.title === t).itemKey;

  await ok('tam', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: byTitle('出发前必做'),
    status: 'done',
  });
  await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: byTitle('现场必做一'),
    status: 'done',
  });
  await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: byTitle('现场必做二'),
    status: 'na',
    naReason: '该机型无此部件',
  });

  // 已生成后：done 和 na 均算完成，leave 仍缺失
  assert.deepEqual(await missingItems(pool, visitId, 'before'), []);
  assert.deepEqual(await missingItems(pool, visitId, 'onsite'), []);
  assert.deepEqual(await missingItems(pool, visitId, 'leave'), ['离场前必做']);

  // 取消「出发前必做」后重新计入缺失
  await ok('tam', 'POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
    itemKey: byTitle('出发前必做'),
    status: 'pending',
  });
  assert.deepEqual(await missingItems(pool, visitId, 'before'), ['出发前必做']);

  await clearTemplates();
});

test('模板版本冲突（409）、模板复制与保存前预览接口', async () => {
  await clearTemplates();
  const base = await createTemplate({
    name: '示例厂商甲标准清单',
    vendor: '示例厂商',
    items: [
      { title: '核对资产标签', stage: 'onsite', actor: 'field', required: true, note: '基础版' },
      { title: '拍机柜全景照', stage: 'leave', actor: 'field', required: true, needPhoto: true },
    ],
  });

  // 先正常更新一次（version 1 → 2）
  const v2 = await ok('admin', 'PATCH', `/checklist-templates/${base.id}`, {
    version: base.version,
    name: '示例厂商甲标准清单-修订',
  });
  assert.equal(v2.version, 2);

  // 用旧版本号再次更新 → 409
  const stale = await call('admin', 'PATCH', `/checklist-templates/${base.id}`, {
    version: 1,
    name: '并发覆盖尝试',
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'version_conflict');

  // 复制模板（默认加“（副本）”）
  const copied = await ok('admin', 'POST', `/checklist-templates/${base.id}/copy`, {});
  assert.equal(copied.name, '示例厂商甲标准清单-修订（副本）');
  assert.equal(copied.version, 1);
  assert.equal(copied.items.length, 2);

  // 复制模板（自定义名称）
  const copiedCustom = await ok('admin', 'POST', `/checklist-templates/${base.id}/copy`, { name: '示例客户甲专用副本' });
  assert.equal(copiedCustom.name, '示例客户甲专用副本');

  // 保存前预览：传入还没保存的更窄草稿，验证会覆盖同名项且不影响数据库
  const { ticketId } = await makeTicketWithVisit();
  const previewDraft = await ok('admin', 'POST', '/checklist-templates/preview', {
    ticketId,
    draft: {
      name: '未保存机房草稿',
      vendor: '示例厂商',
      siteIds: [ids.freeSite],
      active: true,
      items: [
        { title: '核对资产标签', stage: 'onsite', actor: 'field', required: true, needResult: true, note: '草稿覆盖版' },
        { title: '草稿新增检查项', stage: 'before', actor: 'office', required: true },
      ],
    },
  });
  assert.equal(previewDraft.ticket.id, ticketId);
  const labelItem = previewDraft.items.find((x: any) => x.title === '核对资产标签');
  assert.equal(labelItem.note, '草稿覆盖版');
  assert.equal(labelItem.needResult, true);
  assert.ok(previewDraft.items.some((x: any) => x.title === '草稿新增检查项'));

  // 保存前预览：传入已有模板 id + active: false，模拟停用后的效果
  const previewDisabled = await ok('admin', 'POST', '/checklist-templates/preview', {
    ticketId,
    draft: {
      id: base.id,
      name: base.name,
      vendor: '示例厂商',
      siteIds: [],
      active: false,
      items: [{ title: '核对资产标签', stage: 'onsite', actor: 'field', required: true }],
    },
  });
  assert.ok(!previewDisabled.matchedTemplates.some((m: any) => m.id === base.id));

  await clearTemplates();
});

test('接到流程：到场时定下清单，修好要先做完，再次上门写原因，TAM 漏做的不拦现场', async () => {
  await clearTemplates();
  const make = (title: string, stage: string, actor: string) => ({ title, stage, actor, required: true });
  const tpl = await createTemplate({ name: '流程', items: [make('带授权书', 'before', 'office'), make('核对 SN', 'onsite', 'field'), make('通知客户', 'leave', 'office'), make('锁好机柜', 'leave', 'field')] });
  const { ticketId, visitId } = await makeTicketWithVisit();
  const base = `/tickets/${ticketId}/visits/${visitId}`;
  const mine = async () => (await ok('tam', 'GET', '/todo')).rows.find((r: any) => r.ticketId === ticketId)?.items.find((i: any) => i.kind === 'checklist')?.text;
  assert.equal(await mine(), '出发前清单还没做：带授权书');

  await ok('l1a', 'POST', `${base}/arrive`, {}); // 出发前没做完也能到场
  await ok('admin', 'PATCH', `/checklist-templates/${tpl.id}`, { version: tpl.version, items: [make('新加的项目', 'onsite', 'field')] });
  assert.equal((await ok('l1a', 'GET', `${base}/checklist`)).items.length, 4, '到场以后改模板不影响这一次');
  assert.equal(await mine(), '出发前清单还没做：带授权书、通知客户');

  const fixed = { result: 'fixed', findings: '示例故障', actionTaken: '已更换' };
  const blocked = await call('l1a', 'POST', `${base}/finish`, fixed);
  assert.equal(blocked.status, 400);
  assert.deepEqual(blocked.body.details.undone, ['核对 SN', '锁好机柜']);
  assert.equal((await call('l1a', 'POST', `${base}/finish`, { result: 'revisit', findings: '示例故障', nextPlan: '明天再来' })).status, 400);

  const items = (await ok('l1a', 'GET', `${base}/checklist`)).items;
  for (const i of items.filter((x: any) => x.actor === 'field')) await ok('l1a', 'POST', `${base}/checklist/check`, { itemId: i.id, status: 'done' });
  await ok('l1a', 'POST', `${base}/finish`, fixed);
  assert.equal(await mine(), '离场前清单还没做：通知客户');

  const again = await makeTicketWithVisit();
  await ok('l1a', 'POST', `/tickets/${again.ticketId}/visits/${again.visitId}/arrive`, {});
  await ok('l1a', 'POST', `/tickets/${again.ticketId}/visits/${again.visitId}/finish`, { result: 'revisit', findings: '示例故障', nextPlan: '明天再来', checklistNote: '机房临时断电' });
  assert.equal((await get(again.ticketId)).visits[0].checklistNote, '机房临时断电');
});

test('到场时没有清单的，中途新建模板不拦离场；厂商改名后模板跟着改', async () => {
  await clearTemplates();
  const { ticketId, visitId } = await makeTicketWithVisit();
  await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/arrive`, {});
  const vendor = (await ok('admin', 'GET', '/catalog')).vendorConfigs?.[0] ?? await pool.query('select * from vendors order by id limit 1').then((r) => r.rows[0]);
  const tpl = await createTemplate({ name: '中途新建', vendor: vendor.name, items: [{ title: '新动作', stage: 'onsite', actor: 'field' }] });
  await ok('l1a', 'POST', `/tickets/${ticketId}/visits/${visitId}/finish`, { result: 'fixed', findings: '示例故障', actionTaken: '已更换' });
  await ok('admin', 'PATCH', `/vendors/${vendor.id}`, { name: '示例厂商改名' });
  assert.equal((await ok('admin', 'GET', '/checklist-templates')).rows.find((r: any) => r.id === tpl.id).vendor, '示例厂商改名');
});
