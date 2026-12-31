// 写入虚构的演示数据。人名、厂商、SR、SN 全部是编的。只能在没有工单的库上运行。
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { create as createAccess, setStatus } from './access/store.ts';
import { createEntry } from './site-entries.ts';
import * as act from './actions.ts';
import { DEMO_PASSWORD as PASSWORD, hashPassword } from './auth.ts';
import { DateTime } from 'luxon';
import { config } from './config.ts';
import { insert, migrate, one, pool } from './db.ts';
import { createBatch, returnDayPatch, shipBatch } from './part-returns.ts';
import type { User } from './permissions.ts';
import { answerAnalysis, createAnalysis } from './analysis.ts';
import { createTemplate } from './checklists.ts';
import { createContact } from './contacts.ts';
import { createTemplate as createMessageTemplate } from './messages.ts';
import { createTicket, getTicket } from './tickets.ts';
import { createCase, createSop } from './knowledge/store.ts';
import { checkManualTodos, create as createTodo, finish as finishTodo } from './manual-todos.ts';
import { checkSla } from './jobs.ts';

const DEMO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

if (config.online && !config.allowDemo) {
  console.error('这个系统别人能访问到，不写入演示数据：演示账号的密码是公开的。只在自己电脑上试用时再写入');
  process.exit(1);
}
await migrate();
if (await one(pool, 'select 1 from tickets limit 1')) {
  console.error('库里已经有工单，不写入演示数据');
  process.exit(1);
}

const passwordHash = await hashPassword(PASSWORD);
const users: Record<string, User> = {};
for (const [username, name, roles, region] of [
  ['demo.admin', '演示管理员', ['admin'], null], ['demo.tam', '林知远', ['tam'], '新加坡'], ['demo.keeper', '周满仓', ['keeper'], '新加坡'],
  ['demo.l2', '沈二川', ['l2'], '新加坡'], ['demo.l1', '江小北', ['l1'], '新加坡'], ['demo.l1b', '陆南舟', ['l1'], '马来西亚'],
] as const) users[username] = await insert<User>(pool, 'users', { username, name, roles, region, passwordHash, phone: '000-0000-0000' });
const { 'demo.tam': tam, 'demo.keeper': keeper, 'demo.l2': l2, 'demo.l1': l1, 'demo.l1b': l1b } = users;

const bh = await insert<{ id: number }>(pool, 'sla_policies', {
  code: '5×9×8H',
  kind: 'business_hours',
  amount: 8,
  workdays: [1, 2, 3, 4, 5],
  serviceFrom: '09:00',
  serviceTo: '18:00',
  stopAt: 'resolved',
  riskHours: 2,
  note: '工作日 09:00-18:00 累计 8 小时，按修好时间停表',
});
const sla = Object.fromEntries((await pool.query('select code, id from sla_policies')).rows.map((r) => [r.code, r.id]));
const custA = await insert<{ id: number }>(pool, 'end_customers', { name: '星辰云客户', note: '演示最终客户甲' });
const custB = await insert<{ id: number }>(pool, 'end_customers', { name: '海风数据客户', note: '演示最终客户乙' });
await pool.query(
  `insert into customer_sla (customer_id, priority, sla_policy_id) values ($1, null, $2), ($1, 'P1', $3), ($4, null, $5)`,
  [custA.id, sla['5BD'], bh.id, custB.id, sla['5BD']],
);
const site = async (code: string, name: string, country: string, extra = {}) => ((await insert(pool, 'sites', { code, name, country, ...extra })) as any).id as number;
const sg = await site('SG-01', '星港一号机房', '新加坡', { timezone: 'Asia/Singapore', address: '示例路 1 号', contact: '驻场值班台' });
const my = await site('MY-01', '南洋二号机房', '马来西亚', { timezone: 'Asia/Kuala_Lumpur', address: '示例街 2 号', workerChannel: '本地劳务群', workerContact: '调度台' });
const free = await site('SG-02', '海湾备用机房', '新加坡', { timezone: 'Asia/Singapore', onsiteConfirmRequired: false });
const project = async (code: string, name: string, vendor: string, country: string, slaCode: string | null, platforms: string[], endCustomerId: number) =>
  ((await insert(pool, 'projects', { code, name, vendor, country, slaPolicyId: slaCode ? sla[slaCode] : null, tamId: tam.id, closePlatforms: platforms, endCustomerId })) as any).id as number;
const pa = await project('NOVA-SG', '示例甲服务器维保', '示例厂商甲', '新加坡', null, ['客户甲平台', '客户乙门户'], custA.id);
const pb = await project('LINK-MY', '示例乙网络维保', '示例厂商乙', '马来西亚', '3D', ['客户乙门户'], custB.id);
const pc = await project('NOVA-FAST', '示例甲重保', '示例厂商甲', '新加坡', '7×24×4H', ['客户甲平台'], custA.id);
for (const c of [
  { duty: '片区负责人', name: '林知远', userId: tam.id, channel: '微信', contactValue: '示例新加坡运维群', country: '新加坡' },
  { duty: '备件负责人', name: '周满仓', userId: keeper.id, channel: '电话', contactValue: '000-0000-0001', country: '新加坡' },
  { duty: '驻场', name: '何守夜', company: '示例驻场公司', channel: 'WhatsApp', contactValue: '000-0000-0002', siteIds: [sg], note: '夜里只接电话' },
  { duty: '片区负责人', name: '白启明', channel: '钉钉', contactValue: '示例马来西亚运维群', country: '马来西亚' },
  { duty: '厂商接口人', name: '示例接口人', company: '示例厂商甲', channel: '邮件', contactValue: 'vendor@example.com', vendor: '示例厂商甲' },
]) await createContact(tam, c);
for (const m of [
  { name: '派单同步', purpose: '派单同步', includeSensitive: true, body: '【派单】{{SR}} {{标题}}\n机房：{{机房}}，{{位置}}\n设备：{{设备型号}} {{设备 SN}}\n预约：{{预约时间}}\n工程师：{{工程师}}\n截止：{{SLA 截止时间}}{{#备件}}\n备件：\n{{备件}}{{/备件}}' },
  { name: '现场日报', purpose: '现场日报', includeSensitive: false, body: '{{工单编号}} {{标题}}\n到场：{{到场时间}}，离场：{{离场时间}}\n故障情况：{{故障情况}}\n处理：{{解决方案}}\n结果：{{处理结果}}{{#下步计划}}\n下步计划：{{下步计划}}{{/下步计划}}' },
]) await createMessageTemplate(tam, m);
await insert(pool, 'vendors', {
  name: '示例厂商甲',
  srLabel: 'SR 号',
  reviewRequired: true,
  requiredPhotos: ['fault', 'onsite', 'part'],
  requireNewSn: true,
  requireBadSn: true,
  closePlatforms: ['客户甲平台', '客户乙门户'],
  ...returnDayPatch(15),
  extraFields: JSON.stringify([
    { key: 'access_no', label: '入室单号', stage: 'create', type: 'text', required: true, options: [] },
    { key: 'service_level', label: '服务级别', stage: 'create', type: 'select', required: false, options: ['标准', '加急', '重保'] },
    { key: 'expected_date', label: '期望完成日期', stage: 'create', type: 'date', required: false, options: [] },
    { key: 'handover_note', label: '现场交接单号', stage: 'finish', type: 'text', required: true, options: [] },
  ]),
});
await insert(pool, 'vendors', {
  name: '示例厂商乙',
  srLabel: 'Case ID',
  reviewRequired: false,
  requiredPhotos: ['onsite'],
  requireNewSn: true,
  requireBadSn: false,
  closePlatforms: ['客户乙门户'],
  extraFields: JSON.stringify([
    { key: 'access_no', label: '入室单号', stage: 'create', type: 'text', required: false, options: [] },
    { key: 'site_badge', label: '门禁卡号', stage: 'finish', type: 'text', required: false, options: [] },
  ]),
});
const extraByProject = new Map<number, (i: number) => Record<string, string>>([
  [pa, (i) => ({ access_no: `AC-DEMO-${1000 + i}`, service_level: i % 3 === 0 ? '加急' : '标准' })],
  [pc, (i) => ({ access_no: `AC-DEMO-${1000 + i}`, service_level: '重保' })],
  [pb, (i) => ({ access_no: `AC-DEMO-${1000 + i}` })],
]);
await pool.query(`insert into holidays (country, day, name) values ('新加坡', '2027-01-01', '元旦'), ('马来西亚', '2027-01-01', '元旦')`);

for (let i = 1; i <= 6; i++) await insert(pool, 'stock_items', { name: i % 2 ? '7.68T NVMe 硬盘' : '64G 内存', category: i % 2 ? '硬盘' : '内存', pn: i % 2 ? 'NV-768' : 'DM-064', sn: `DEMO-STK-${100 + i}`, vendor: '示例厂商甲', warehouse: '星港备件仓' });

const template = (name: string, scope: object, content: object) => insert(pool, 'ticket_templates', { name, ...scope, content: JSON.stringify(content), createdBy: tam.id, updatedBy: tam.id });
await template('换硬盘', { vendor: '示例厂商甲' }, {
  title: '{{机房}} {{机柜}} 硬盘故障更换', description: '硬盘故障灯亮，需要到场更换。\n设备型号：{{型号}}', faultTypes: ['硬盘故障'], priority: 'P3', sopUrl: 'https://example.com/sop/disk',
  l2Id: l2.id, parts: [{ name: '7.68T NVMe 硬盘', pn: 'NV-768', qty: 1, deliverTo: 'warehouse' }], extra: { service_level: '标准' },
});
await template('远程排查后上门', {}, { title: '{{机柜}} 服务器告警，需要到场排查', description: '远程查看日志后仍不能确定原因，需要到场排查。', priority: 'P2' });
const phrase = (use: string, title: string, body: string, faultType: string | null = null) => insert(pool, 'phrases', { use, title, body, faultType, createdBy: tam.id });
await phrase('findings', '硬盘故障灯常亮', '到场后确认故障硬盘的故障灯常亮，系统里显示离线。', '硬盘故障');
await phrase('findings', '内存报错', '日志里有内存可纠正错误，位置和报修的一致。', '内存故障');
await phrase('action', '换硬盘', '更换故障硬盘，重新上线后状态正常，已开始重建。', '硬盘故障');
await phrase('next_plan', '等备件再上门', '需要的备件到货后，再约时间上门更换。');
await phrase('review_return', '照片不清楚', '照片看不清 SN，请重新拍一张。');

// 这一周的排班：沈二川上夜班，陆南舟休息一天，周末只有值班
await pool.query(`insert into roster_days (user_id, day, shift_type_id, start_time, end_time, updated_by)
  select u.id, d::date, st.id, st.start_time, st.end_time, $1
  from users u cross join generate_series(date_trunc('week', now()), date_trunc('week', now()) + interval '6 days', '1 day') d
  join shift_types st on st.name = case
    when extract(isodow from d) > 5 then case when u.username = 'demo.l2' then 'OnCall' else '休息' end
    when u.username = 'demo.l2' then '夜班' when u.username = 'demo.l1b' and extract(isodow from d) = 3 then '休假' else '白班' end
  where u.username in ('demo.keeper', 'demo.l2', 'demo.l1', 'demo.l1b')`, [tam.id]);

await mkdir(config.uploadDir, { recursive: true });
async function attachDemoPhoto(ticketId: number, visitId: number, kind: 'fault' | 'onsite' | 'part', who: User) {
  const storedName = `${randomUUID()}.png`;
  await writeFile(path.join(config.uploadDir, storedName), DEMO_PNG);
  await insert(pool, 'attachments', {
    ticketId, visitId, kind, filename: `${kind}-demo.png`, mime: 'image/png', size: DEMO_PNG.length, storedName, uploadedBy: who.id,
  });
}

const HOUR = 3600_000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);
const ahead = (h: number) => new Date(Date.now() + h * HOUR);
let n = 0;
async function make(over: Record<string, any>): Promise<number> {
  n++;
  const pid = (over.projectId as number | undefined) ?? pa;
  const defaultExtra = extraByProject.get(pid)?.(n) ?? {};
  const t = await createTicket(tam, {
    sr: `SR-DEMO-${1000 + n}`, customerNo: `CUS-${500 + n}`, projectId: pa, siteId: sg, title: '硬盘故障更换', description: '巡检发现告警，需要到场更换。', faultTypes: ['硬盘故障'],
    priority: 'P3', deviceSn: `DEMOSN${7000 + n}`, deviceModel: 'NX-4200', room: 'A3', rack: `R${10 + n}`, uPosition: '12-13', reportedAt: ago(6), l2Id: l2.id,
    ...over,
    extra: { ...defaultExtra, ...(over.extra ?? {}) },
  });
  return t.id;
}
const lastVisit = async (id: number) => (await getTicket(tam, id)).visits.at(-1)!.id as number;
const plan = (id: number, engineer: User, at: Date, extra = {}) => act.addVisit(tam, id, { engineerId: engineer.id, supportId: l2.id, scheduledAt: at, onsiteConfirmed: true, ...extra });
async function fix(id: number, who: User, approve = true, parts?: act.FinishInput['parts']) {
  const detail = await getTicket(tam, id);
  const v = detail.visits.at(-1)!.id as number;
  await act.arrive(who, id, v);
  if (!detail.vendorConfig.reviewRequired) {
    await attachDemoPhoto(id, v, 'onsite', who);
    await act.finish(who, id, v, {
      result: 'fixed', findings: '确认部件故障，日志已保存。', actionTaken: '更换部件后恢复正常，告警已消除。',
      extra: { site_badge: `B-${100 + id}` },
    });
    return;
  }
  await act.finish(who, id, v, {
    result: 'fixed', findings: '确认部件故障，日志已保存。', actionTaken: '更换部件后恢复正常，告警已消除。',
    extra: { handover_note: `HO-${100 + id}` }, parts,
  });
  if (approve) {
    const after = await getTicket(tam, id);
    if (after.visits.at(-1)?.reviewStatus === 'pending') {
      await act.review(l2, id, v, true, '演示数据，没有照片');
    }
  }
}

await make({ title: '服务器无法开机，需要排查', faultTypes: ['故障排查'], priority: 'P2' });
await make({ title: '电源模块告警', faultTypes: ['电源故障'], siteId: my, projectId: pb });
const waiting = await make({ title: '内存报错，等待备件', faultTypes: ['内存故障'], parts: [{ name: '64G 内存', pn: 'DM-064', qty: 1 }] });
const transit = await make({ title: 'GPU 掉卡，备件在途', faultTypes: ['GPU故障'], priority: 'P1', highRisk: true, parts: [{ name: 'GPU 模组', pn: 'GX-80', qty: 1 }] });
await act.handlePart(keeper, transit, (await getTicket(tam, transit)).parts[0].id, { status: 'in_transit', eta: ahead(20) });
void waiting;
const today1 = await make({ title: '硬盘故障更换', parts: [{ name: '7.68T NVMe 硬盘', pn: 'NV-768', qty: 1 }], sopUrl: 'https://example.com/sop/disk' });
const stock = await one(pool, `select id from stock_items where pn = 'NV-768' and status = 'in_stock' limit 1`);
await act.handlePart(keeper, today1, (await getTicket(tam, today1)).parts[0].id, { stockItemId: stock!.id });
await plan(today1, l1, ahead(1));
await plan(await make({ title: '风扇异响检查', faultTypes: ['风扇故障'], siteId: free }), l1, ahead(3));
await plan(await make({ title: '网卡更换', faultTypes: ['网卡故障'] }), l1, ahead(26), { onsiteConfirmed: false });
await plan(await make({ title: '整机更换，需要搬运工人', faultTypes: ['整机更换'], siteId: my, projectId: pb }), l1b, ahead(24), { workerCount: 3 });
// 今晚 22:00 开始、两个人一起去，明天的日程里也有
const tonight = DateTime.now().setZone(config.timezone).set({ hour: 22, minute: 0, second: 0, millisecond: 0 }).toJSDate();
await act.addVisit(tam, await make({ title: '整柜服务器搬迁', faultTypes: ['整机更换'], siteId: free }), { scheduledAt: tonight, plannedMinutes: 480, onsiteConfirmed: true,
  crew: [{ userId: l1.id, role: 'lead' }, { userId: l1b.id, role: 'engineer' }, { userId: l2.id, role: 'support' }] });
const onsite = await make({ title: '主板故障更换', faultTypes: ['主板故障'], priority: 'P2', projectId: pc, reportedAt: ago(2) });
await plan(onsite, l1, ago(0.5));
await act.arrive(l1, onsite, await lastVisit(onsite));
const again = await make({ title: '交换机板卡故障', faultTypes: ['板卡故障'], siteId: my, projectId: pb, reportedAt: ago(30) });
await plan(again, l1b, ago(3));
const av = await lastVisit(again);
await act.arrive(l1b, again, av);
await attachDemoPhoto(again, av, 'onsite', l1b);
await act.finish(l1b, again, av, { result: 'revisit', findings: '更换板卡后仍有丢包，怀疑背板。', nextPlan: '申请背板后再次上门', extra: { site_badge: 'B-REVISIT' } });
const pending = await make({ title: '智能网卡故障', faultTypes: ['智能网卡故障'], reportedAt: ago(20) });
await plan(pending, l1, ago(2));
await fix(pending, l1, false);
const customer = await make({ title: 'RAID 卡电池更换', faultTypes: ['RAID卡故障'], reportedAt: ago(200) });
await plan(customer, l1, ago(4));
await fix(customer, l1);
await act.setStuck(l2, customer, { stuck: 'stuck', reason: '客户平台显示处理中，等待对方值班同事确认', followUpId: tam.id, nextFollowUpAt: ahead(4) });
for (let i = 0; i < 14; i++) {
  const late = i % 5 === 0;
  const id = await make({
    title: ['硬盘故障更换', '电源故障更换', '内存故障更换', '线缆重新整理'][i % 4], faultTypes: [['硬盘故障', '电源故障', '内存故障', '线缆故障'][i % 4]],
    projectId: i % 3 ? pa : pb, siteId: i % 3 ? sg : my, reportedAt: ago(late ? 24 * 14 + i : 24 + i * 2),
  });
  if (i % 7 === 6) await act.resolveRemote(l2, id, '远程重置后恢复。');
  else { await plan(id, i % 3 ? l1 : l1b, ago(1)); await fix(id, i % 3 ? l1 : l1b); }
  for (const c of (await getTicket(tam, id)).closures) await act.setClosure(tam, id, c.id, true);
  await act.closeTicket(tam, id, late ? { overtimeCategory: i % 2 ? '疑难工单' : '无备件', overtimeReason: '演示数据' } : {});
}
// 坏件：一件还在工程师手里，三件在仓库等着还厂商，两件已经寄出；重保项目的坏硬盘留在客户现场
await pool.query('update projects set bad_disk_stays = true where id = $1', [pc]);
const inBatch: number[] = [];
for (let i = 0; i < 7; i++) {
  const disk = i === 6;
  const id = await make({ title: disk ? '重保机器换硬盘' : '电源模块更换', faultTypes: [disk ? '硬盘故障' : '电源故障'], projectId: disk ? pc : pa, reportedAt: ago(disk ? 3 : 40 + i), parts: [{ name: disk ? '7.68T NVMe 硬盘' : '电源模块', pn: disk ? 'NV-768' : 'PSU-2000', qty: 1, rmaNo: `RMA-DEMO-${100 + i}` }] });
  const p = (await getTicket(tam, id)).parts[0].id as number;
  await act.handlePart(keeper, id, p, { status: 'arrived', sn: `DEMO-NEW-${300 + i}` });
  await plan(id, l1, ago(2));
  await act.pickPart(keeper, id, p);
  await fix(id, l1, true, [disk
    ? { id: p, used: true, badSn: `DEMO-BAD-${300 + i}`, badTo: 'left_onsite', handoverTo: '驻场值班台', handoverAt: ago(1), handoverNote: '驻场已签收' }
    : { id: p, used: true, badSn: `DEMO-BAD-${300 + i}`, badTo: 'pending_return' }]);
  if (i > 0 && !disk) await act.returnPart(keeper, id, p, { to: 'warehouse' });
  if (i > 3 && !disk) inBatch.push(p);
}
const batch = await createBatch(keeper, { vendor: '示例厂商甲', partIds: inBatch });
await shipBatch(batch.id, { trackingNo: 'EXP-DEMO-0001' });
// 厂商分析：一次还在等回复，前一次要求补日志
const analysed = (await pool.query(`select t.id from tickets t join visits v on v.ticket_id = t.id where v.status = 'in_progress' order by t.id limit 1`)).rows[0]?.id as number | undefined;
if (analysed) {
  const a = await createAnalysis(l2, analysed, { problem: '更换后仍然报错，请厂商看日志。', vendorCaseNo: 'CASE-DEMO-01', submittedAt: ago(6) });
  await answerAnalysis(l2, analysed, a.id, { conclusion: '日志不完整，需要完整的带外日志。', nextStep: 'more_logs', answeredAt: ago(5) });
}
// 检查清单：以后的上门都会用到，已经到场的不受影响
const step = (title: string, stage: 'before' | 'onsite' | 'leave', o = {}) => ({ title, note: null, stage, actor: 'field' as const, required: true, needPhoto: false, needResult: false, blocking: false, ...o });
await createTemplate(tam, { name: '更换硬件', vendor: '示例厂商甲', siteIds: [], active: true, items: [
  step('把进场授权发给机房', 'before', { actor: 'office' }), step('带上防静电手环和螺丝刀', 'before'),
  step('和驻场核对设备 SN', 'onsite', { needResult: true, blocking: true, note: '核对机柜、U 位和 SN，填写谁确认的' }), step('更换前拍照', 'onsite', { needPhoto: true }), step('确认业务已经停止', 'onsite'),
  step('清点工具，锁好机柜', 'leave'), step('打扫现场', 'leave', { required: false }),
] });
// SOP 和故障案例：按型号和故障类型推荐到工单
const doc = { summary: null, body: '', url: null, vendors: [], models: [], faultTypes: [], files: [] };
await createSop(l2, { ...doc, title: '更换硬盘', kind: '操作手册', summary: '适用于热插拔硬盘，不用关机。', faultTypes: ['硬盘故障'], body: '1. 点亮定位灯，和驻场核对槽位和旧盘 SN。\n2. 按下卡扣，等 30 秒再拔出。\n3. 插入新盘，确认指示灯变绿。\n4. 查看重建进度，拍照留存。' });
await createSop(l2, { ...doc, title: 'NX-4200 主板更换', kind: '操作手册', vendors: ['示例厂商甲'], models: ['NX-4200'], faultTypes: ['主板故障'], body: '更换前导出带外配置。\n更换后写回序列号，再核对固件版本。' });
await createCase(l2, { title: '更换电源后仍然报警', symptom: '更换电源模块后，带外仍显示电源告警。', cause: '背板接口积灰，接触不良。', solution: '断电清洁背板接口后恢复。', level: 'P2', state: 'solved', vendors: ['示例厂商甲'], models: ['NX-4200'], faultTypes: ['电源故障'], files: [] });
// 入室登记：一批人一起进场，进展不同
const at = (h: number) => new Date(Date.now() + h * 3600_000);
const crew = (names: string[], company: string) => names.map((name) => ({ name, company }));
const soon = await createAccess(tam, { siteId: sg, projectId: pa, ticketId: analysed ?? null, reason: '设备维修', plannedIn: at(2), plannedOut: at(6), note: null, people: [{ userId: l1.id, name: l1.name }, { name: 'John Smith', company: '示例服务公司', idNo: 'DEMO-ID-0001', visa: '工作签证，2028-06 到期', phone: '000-0000-0101' }, ...crew(['钱小满', '孙一舟'], '示例服务公司')] }, true);
const crewIds = (await pool.query('select id from access_people where request_id = $1 order by position', [soon.id])).rows.map((r) => ({ id: r.id as number, from: 'todo' as const }));
await setStatus(tam, { people: crewIds.slice(0, 3), status: 'approved' });
await setStatus(tam, { people: crewIds.slice(3), status: 'rejected', reason: '名单里的公司写错了，要重新提交' });
await createAccess(tam, { siteId: my, projectId: pb, ticketId: null, reason: '季度巡检', plannedIn: at(26), plannedOut: at(32), note: '走货运通道', people: crew(['李青禾', '赵北辰'], '示例服务公司') }, true);
// 月度入室信息：整月的、快到期的、下个月的
const day = DateTime.now().setZone('Asia/Shanghai');
const [first, last] = [day.startOf('month'), day.endOf('month')];
const entry = { method: '提前 1 天在机房平台提交名单，审批后凭证件换卡', contact: '示例机房群，值班电话见群公告' };
await createEntry(tam, { ...entry, siteIds: [sg], room: '3 楼 B 区 301', people: [l1.name, '李青禾', '赵北辰'], permitted: '更换备件、接带外网线\n不能动其他机柜', validFrom: first.toISODate()!, validTo: last.toISODate()! });
await createEntry(tam, { ...entry, siteIds: [sg, my], room: '全部包间', people: ['John Smith'], permitted: '巡检和拍照', validFrom: first.toISODate()!, validTo: last.plus({ months: 2 }).toISODate()! });
await createEntry(tam, { ...entry, siteIds: [my], room: '包间 12', people: ['李青禾'], permitted: '更换备件', validFrom: last.plus({ days: 1 }).toISODate()!, validTo: last.plus({ days: 1 }).endOf('month').toISODate()! });
// 手工待办：自己记的、别人交办的、已经过期的
const keeperToday = await createTodo(tam, { title: '核对上个月的返还清单', note: '重点看没有签收的批次。', ownerId: keeper.id, dueAt: at(20) });
await createTodo(tam, { title: '给机房发下周的进场名单', ownerId: tam.id, dueAt: at(5) });
await createTodo(l2, { title: '找客户要完整日志', ownerId: tam.id, ticketId: analysed ?? null, dueAt: at(48) });
await createTodo(tam, { title: '整理周会材料', ownerId: tam.id });
await createTodo(l1, { title: '补交上周的工具清点表', ownerId: l1.id, dueAt: at(26) });
await finishTodo(keeper, keeperToday.id, true);
const missed = await createTodo(tam, { title: '确认新机房的联系人', ownerId: l2.id, dueAt: at(1) });
await pool.query(`update manual_todos set due_at = now() - interval '3 hours', created_at = now() - interval '2 days' where id = $1`, [missed.id]);
await checkSla();
await checkManualTodos();
console.log(`演示数据已写入。账号：${Object.keys(users).join('、')}，密码都是 ${PASSWORD}`);
await pool.end();
