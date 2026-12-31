import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { call, get, ids, insert, newTicket, ok, PNG, pool, setup, teardown } from './helper.ts';

const { config } = await import('../src/config.ts');
const {
  checkAnalysisReminders,
  checkClosureReminders,
  checkVendorAnalysisJobs,
  closureSubmitRemindAt,
} = await import('../src/analysis.ts');

before(setup);
after(teardown);

async function uploadAnalysisFile(as: string, ticketId: number, analysisId: number, data: Buffer, filename: string, contentType = 'application/octet-stream') {
  const b = 'xxANALYSISBOUNDARYxx';
  const payload = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${b}--\r\n`),
  ]);
  return call(as, 'POST', `/tickets/${ticketId}/analyses/${analysisId}/files`, payload, {
    'content-type': `multipart/form-data; boundary=${b}`,
  });
}

async function listUploadFiles(): Promise<string[]> {
  try {
    return (await readdir(config.uploadDir)).sort();
  } catch {
    return [];
  }
}

async function makeDemoProject(platforms: string[]) {
  const code = `DEMO-${randomUUID().slice(0, 8)}`;
  const p = await insert<{ id: number }>(pool, 'projects', {
    code,
    name: `示例项目-${code}`,
    vendor: '示例厂商甲',
    country: '新加坡',
    slaPolicyId: ids['5BD'],
    tamId: ids.tam,
    closePlatforms: platforms,
  });
  return p.id;
}

/** 各平台现在到哪一步 */
const closuresOf = async (id: number) => ({ rows: (await get(id)).closures.map((c: any) => ({ ...c, progress: c.status === 'closed' ? 'closed' : c.submittedAt ? 'submitted' : 'not_submitted' })) });

test('完整分析流程、四种下一步（recovered/retry/need_part/more_logs）、时间校验与审计记录', async () => {
  const projectId = await makeDemoProject(['示例平台甲']);
  const { id: tid } = await newTicket({ projectId });
  const beforeStatus = (await get(tid)).status;

  // 不能收集日志时必须写原因
  const noReason = await call('tam', 'POST', `/tickets/${tid}/analyses`, {
    problem: '设备无法进系统',
    canCollectLogs: false,
  });
  assert.equal(noReason.status, 400);

  // 补登时间不能晚于现在
  const futureSubmit = await call('tam', 'POST', `/tickets/${tid}/analyses`, {
    problem: '未来时间测试',
    submittedAt: new Date(Date.now() + 20 * 60_000).toISOString(),
  });
  assert.equal(futureSubmit.status, 400);

  // 第 1 次分析：不能收集日志但写了原因 → 回复 retry
  const t1 = new Date(Date.now() - 3 * 3600_000);
  const a1 = await ok('tam', 'POST', `/tickets/${tid}/analyses`, {
    vendorCaseNo: 'CASE-A-001',
    problem: '主机宕机无法拉取日志，已向示例厂商甲报备',
    canCollectLogs: false,
    noLogReason: '主板不通电无法进入带外管理口',
    submittedAt: t1.toISOString(),
  });
  assert.equal(a1.seq, 1);

  // 工单状态不受分析影响
  assert.equal((await get(tid)).status, beforeStatus);

  // 回复时间不能早于提交时间，也不能晚于现在
  const earlyAns = await call('tam', 'POST', `/tickets/${tid}/analyses/${a1.id}/answer`, {
    conclusion: '早于提交时间',
    nextStep: 'retry',
    answeredAt: new Date(t1.getTime() - 60_000).toISOString(),
  });
  assert.equal(earlyAns.status, 400);

  const futureAns = await call('tam', 'POST', `/tickets/${tid}/analyses/${a1.id}/answer`, {
    conclusion: '晚于现在',
    nextStep: 'retry',
    answeredAt: new Date(Date.now() + 20 * 60_000).toISOString(),
  });
  assert.equal(futureAns.status, 400);

  const ans1 = await ok('l2', 'POST', `/tickets/${tid}/analyses/${a1.id}/answer`, {
    conclusion: '示例厂商甲建议重新插拔电源后测试',
    nextStep: 'retry',
    answeredAt: new Date(t1.getTime() + 30 * 60_000).toISOString(),
  });
  assert.equal(ans1.nextStep, 'retry');

  // 第 2 次分析：回复 more_logs，自动结束当前并创建第 3 次（带案例号）
  const a2 = await ok('tam', 'POST', `/tickets/${tid}/analyses`, {
    vendorCaseNo: 'CASE-A-002',
    problem: '通电后报错代码 E42',
    submittedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  });
  assert.equal(a2.seq, 2);

  const ans2 = await ok('l2', 'POST', `/tickets/${tid}/analyses/${a2.id}/answer`, {
    conclusion: '需要补充完整硬件诊断日志',
    nextStep: 'more_logs',
    nextProblem: '补充带外完整硬件日志包',
    answeredAt: new Date(Date.now() - 90 * 60_000).toISOString(),
  });
  assert.equal(ans2.nextStep, 'more_logs');
  assert.ok(ans2.nextAnalysisId);

  const listAfterMore = await ok('tam', 'GET', `/tickets/${tid}/analyses`);
  assert.equal(listAfterMore.rows.length, 3);
  const a3 = listAfterMore.rows[2];
  assert.equal(a3.id, ans2.nextAnalysisId);
  assert.equal(a3.seq, 3);
  assert.equal(a3.status, 'waiting');
  assert.equal(a3.vendorCaseNo, 'CASE-A-002');
  assert.equal(a3.problem, '补充带外完整硬件日志包');

  // 第 3 次分析：need_part 必须填写备件
  const noPart = await call('tam', 'POST', `/tickets/${tid}/analyses/${a3.id}/answer`, {
    conclusion: '主板故障需更换',
    nextStep: 'need_part',
  });
  assert.equal(noPart.status, 400);

  const ans3 = await ok('tam', 'POST', `/tickets/${tid}/analyses/${a3.id}/answer`, {
    conclusion: '示例厂商甲确认电源模块故障，需申请备件',
    nextStep: 'need_part',
    part: { name: '示例电源模块', pn: 'PN-DEMO-100', qty: 1, deliverTo: 'warehouse', note: '示例厂商甲建议更换' },
  });
  assert.ok(ans3.requestedPartId);
  const ticketAfterPart = await get(tid);
  assert.equal(ticketAfterPart.parts.length, 1);
  assert.equal(ticketAfterPart.parts[0].id, ans3.requestedPartId);
  assert.equal(ticketAfterPart.parts[0].name, '示例电源模块');

  // 第 4 次分析：recovered
  const a4 = await ok('tam', 'POST', `/tickets/${tid}/analyses`, {
    vendorCaseNo: 'CASE-A-003',
    problem: '更换后确认告警是否清除',
  });
  const ans4 = await ok('l2', 'POST', `/tickets/${tid}/analyses/${a4.id}/answer`, {
    conclusion: '日志确认恢复正常',
    nextStep: 'recovered',
  });
  assert.equal(ans4.nextStep, 'recovered');

  // 验证全部操作都通过 mutate 记入 audit_log
  const detail = await get(tid);
  const actions = detail.history.map((h: any) => h.action);
  assert.ok(actions.includes('提交厂商分析'));
  assert.ok(actions.includes('登记厂商回复'));
  assert.ok(detail.history.some((h: any) => h.action === '登记厂商回复' && h.changes.some((c: any) => c.field === '备件')), '备件和回复记在同一条里');
});

test('同时只能有一次在等回复：并发提交仅一个成功，另一个 409', async () => {
  const { id: tid } = await newTicket();
  const [r1, r2] = await Promise.all([
    call('tam', 'POST', `/tickets/${tid}/analyses`, { problem: '并发提交甲' }),
    call('l2', 'POST', `/tickets/${tid}/analyses`, { problem: '并发提交乙' }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409]);
  const failed = r1.status === 409 ? r1 : r2;
  assert.equal(failed.body.error, 'analysis_waiting');

  const list = await ok('tam', 'GET', `/tickets/${tid}/analyses`);
  assert.equal(list.rows.length, 1);

  // 取消后可重新提交
  await ok('tam', 'POST', `/tickets/${tid}/analyses/${list.rows[0].id}/cancel`, { reason: '误提取消' });
  const again = await call('tam', 'POST', `/tickets/${tid}/analyses`, { problem: '重新提交' });
  assert.equal(again.status, 201);
});

test('need_part 重复/并发提交只申请一次备件，申请失败和收尾失败后均可安全重试', async () => {
  // 场景 A：并发 HTTP 提交（不带 x-request-key）只申请一次备件
  const { id: tid1 } = await newTicket();
  const a1 = await ok('tam', 'POST', `/tickets/${tid1}/analyses`, { problem: '并发补备件测试' });
  const body = {
    conclusion: '确认网卡故障',
    nextStep: 'need_part',
    part: { name: '示例网卡', pn: 'NIC-DEMO-01', qty: 1, deliverTo: 'warehouse' },
  };
  const [c1, c2] = await Promise.all([
    call('tam', 'POST', `/tickets/${tid1}/analyses/${a1.id}/answer`, body),
    call('l2', 'POST', `/tickets/${tid1}/analyses/${a1.id}/answer`, body),
  ]);
  const st = [c1.status, c2.status].sort();
  assert.deepEqual(st, [200, 409]);
  assert.equal((await get(tid1)).parts.length, 1);

  // 场景 B：带同一 x-request-key 重放也只申请一次备件
  const { id: tid2 } = await newTicket();
  const a2 = await ok('tam', 'POST', `/tickets/${tid2}/analyses`, { problem: '幂等键测试' });
  const key = randomUUID();
  const r1 = await call('tam', 'POST', `/tickets/${tid2}/analyses/${a2.id}/answer`, body, { 'x-request-key': key });
  const r2 = await call('tam', 'POST', `/tickets/${tid2}/analyses/${a2.id}/answer`, body, { 'x-request-key': key });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.requestedPartId, r1.body.requestedPartId);
  assert.equal((await get(tid2)).parts.length, 1);

  // 备件没有申请成功时，回复也不会登记，改好后可以直接重试
  const { id: tid3 } = await newTicket();
  const a3 = await ok('tam', 'POST', `/tickets/${tid3}/analyses`, { problem: '申请失败重试测试' });
  await pool.query(`create function fail_part() returns trigger language plpgsql as $$ begin raise exception '模拟写入失败'; end $$`);
  await pool.query('create trigger fail_part before insert on parts for each row execute function fail_part()');
  assert.equal((await call('tam', 'POST', `/tickets/${tid3}/analyses/${a3.id}/answer`, body)).status, 500);
  await pool.query('drop trigger fail_part on parts; drop function fail_part()');
  assert.deepEqual([(await get(tid3)).parts.length, (await ok('tam', 'GET', `/tickets/${tid3}/analyses`)).rows[0].status], [0, 'waiting']);
  await ok('tam', 'POST', `/tickets/${tid3}/analyses/${a3.id}/answer`, body);
  assert.equal((await get(tid3)).parts.length, 1);
});

test('角色权限：一线只能操作自己的上门和回复，keeper 返回 403，不可见工单返回 404，已结/已取消 409', async () => {
  const { id: tid } = await newTicket();
  const v1 = await ok('tam', 'POST', `/tickets/${tid}/visits`, {
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    engineerId: ids.l1a,
  });


  // 看不到工单的 l1b 返回 404
  assert.equal((await call('l1b', 'GET', `/tickets/${tid}/analyses`)).status, 404);
  assert.equal((await call('l1b', 'POST', `/tickets/${tid}/analyses`, { problem: '无权查看' })).status, 404);

  // keeper 能看到工单但无权提交/回复分析或登记客户平台提交 → 403
  assert.equal((await call('keeper', 'POST', `/tickets/${tid}/analyses`, { problem: '库管提交' })).status, 403);

  // tam 提交分析，l1a 不能登记别人提交的回复（403）
  const tamAnalysis = await ok('tam', 'POST', `/tickets/${tid}/analyses`, { problem: 'TAM 提交的分析', visitId: v1.id });
  assert.equal((await call('l1a', 'POST', `/tickets/${tid}/analyses/${tamAnalysis.id}/answer`, { conclusion: '越权登记', nextStep: 'retry' })).status, 403);
  assert.equal((await call('keeper', 'POST', `/tickets/${tid}/analyses/${tamAnalysis.id}/answer`, { conclusion: '库管越权', nextStep: 'retry' })).status, 403);
  assert.equal((await call('keeper', 'POST', `/tickets/${tid}/analyses/${tamAnalysis.id}/cancel`, { reason: '越权取消' })).status, 403);

  // tam 取消后，l1a 自己提交这次上门的分析并自己登记回复
  await ok('tam', 'POST', `/tickets/${tid}/analyses/${tamAnalysis.id}/cancel`, { reason: '改由现场一线提交' });
  const l1Analysis = await ok('l1a', 'POST', `/tickets/${tid}/analyses`, { visitId: v1.id, problem: '一线现场抓包分析' });
  const l1Ans = await call('l1a', 'POST', `/tickets/${tid}/analyses/${l1Analysis.id}/answer`, { conclusion: '现场直接收到厂商结论', nextStep: 'recovered' });
  assert.equal(l1Ans.status, 200);

  // 再安排一次上门给 l1b（先取消 v1 或先完成 v1）：l1a 能看工单但传 v2 的 visitId 提交分析应返回 403
  await ok('tam', 'POST', `/tickets/${tid}/visits/${v1.id}/arrive`, {});
  await ok('tam', 'POST', `/tickets/${tid}/visits/${v1.id}/finish`, { result: 'revisit', findings: '待二次上门', nextPlan: '再查' });
  const v2 = await ok('tam', 'POST', `/tickets/${tid}/visits`, {
    scheduledAt: new Date(Date.now() + 7200_000).toISOString(),
    engineerId: ids.l1b,
    reason: '二次上门',
  });
  assert.equal((await call('l1a', 'POST', `/tickets/${tid}/analyses`, { visitId: v2.id, problem: '传别人的上门' })).status, 403);

  // 已取消工单不能新增分析（409）
  await ok('tam', 'POST', `/tickets/${tid}/cancel`, { reason: '测试取消' });
  assert.equal((await call('tam', 'POST', `/tickets/${tid}/analyses`, { problem: '已取消工单' })).status, 409);

  // 已结单工单不能新增分析（409）
  const { id: closedTid } = await newTicket();
  await ok('tam', 'POST', `/tickets/${closedTid}/resolve-remote`, { resolution: '已远程处理' });
  const cl = await closuresOf(closedTid);
  for (const c of cl.rows) await ok('tam', 'POST', `/tickets/${closedTid}/closures/${c.id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${closedTid}/close`, {});
  assert.equal((await call('tam', 'POST', `/tickets/${closedTid}/analyses`, { problem: '已结单工单' })).status, 409);
});

test('日志附件：支持格式、25MB 覆盖 20MB 全局限制、拒绝可执行文件与 51MB 且不残留半个文件、下载安全头与权限', async () => {
  const { id: tid } = await newTicket();
  const v1 = await ok('tam', 'POST', `/tickets/${tid}/visits`, {
    scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
    engineerId: ids.l1a,
  });
  const a = await ok('l1a', 'POST', `/tickets/${tid}/analyses`, { visitId: v1.id, problem: '上传日志测试' });

  // keeper 无权上传日志（403）
  const keeperUp = await uploadAnalysisFile('keeper', tid, a.id, Buffer.from('hello log\n'), 'sys.log', 'text/plain');
  assert.equal(keeperUp.status, 403);

  // 正常上传 .log 和 .png
  const upLog = await uploadAnalysisFile('l1a', tid, a.id, Buffer.from('2026-06-01 ERROR demo log\n'), 'diag.log', 'text/plain');
  assert.equal(upLog.status, 201);
  const upPng = await uploadAnalysisFile('l1a', tid, a.id, PNG, 'screen.png', 'image/png');
  assert.equal(upPng.status, 201);

  // 正常上传 ZIP 与 GZ（按文件头识别）
  const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const upZip = await uploadAnalysisFile('tam', tid, a.id, zipHeader, 'bundle.zip', 'application/zip');
  assert.equal(upZip.status, 201);
  const gzHeader = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);
  const upGz = await uploadAnalysisFile('tam', tid, a.id, gzHeader, 'dmesg.log.gz', 'application/gzip');
  assert.equal(upGz.status, 201);

  // 验证局部 50 MB 限制覆盖了全局 20 MB 限制：25 MB 文本日志应成功上传
  const buf25m = Buffer.alloc(25 * 1024 * 1024, 0x61); // 全是 'a'
  const up25m = await uploadAnalysisFile('tam', tid, a.id, buf25m, 'large-25mb.log', 'text/plain');
  assert.equal(up25m.status, 201, `25MB 应成功上传，实际 ${up25m.status} ${JSON.stringify(up25m.body)}`);
  assert.equal(up25m.body.size, 25 * 1024 * 1024);

  const filesBeforeBad = await listUploadFiles();

  // 伪装成 .log 的 ELF 可执行文件被拒绝
  const fakeElf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), Buffer.from('not a log')]);
  assert.equal((await uploadAnalysisFile('tam', tid, a.id, fakeElf, 'fake-elf.log', 'text/plain')).status, 400);

  // 伪装成 .log 的 Windows MZ 可执行文件被拒绝
  const fakeMz = Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), Buffer.from('PE binary')]);
  assert.equal((await uploadAnalysisFile('tam', tid, a.id, fakeMz, 'fake-exe.log', 'text/plain')).status, 400);

  // 文本日志中间藏有空字节被拒绝
  const nullText = Buffer.concat([Buffer.from('normal header line\n'), Buffer.from([0x00]), Buffer.from('tail')]);
  assert.equal((await uploadAnalysisFile('tam', tid, a.id, nullText, 'has-null.txt', 'text/plain')).status, 400);

  // 51 MB 日志被拒绝（413），且 uploadDir 下不能留下半个文件
  const buf51m = Buffer.alloc(51 * 1024 * 1024, 0x62);
  const up51m = await uploadAnalysisFile('tam', tid, a.id, buf51m, 'too-big-51mb.log', 'text/plain');
  assert.equal(up51m.status, 413);

  const filesAfterBad = await listUploadFiles();
  assert.deepEqual(filesAfterBad, filesBeforeBad, '拒绝上传后不应在 uploadDir 留下半个文件');

  // 下载权限与安全头校验
  assert.equal((await call('l1b', 'GET', `/analysis-files/${upLog.body.id}`)).status, 404);

  const dlLog = await call('l1a', 'GET', `/analysis-files/${upLog.body.id}`);
  assert.equal(dlLog.status, 200);
  assert.equal(dlLog.headers['x-content-type-options'], 'nosniff');
  assert.match(String(dlLog.headers['content-disposition']), /^attachment;/);

  const dlZip = await call('tam', 'GET', `/analysis-files/${upZip.body.id}`);
  assert.equal(dlZip.status, 200);
  assert.equal(dlZip.headers['x-content-type-options'], 'nosniff');
  assert.match(String(dlZip.headers['content-disposition']), /^attachment;/);

  const dlPng = await call('tam', 'GET', `/analysis-files/${upPng.body.id}`);
  assert.equal(dlPng.status, 200);
  assert.equal(dlPng.headers['x-content-type-options'], 'nosniff');
  assert.match(String(dlPng.headers['content-disposition']), /^inline;/);
});

test('GET /api/analyses/waiting：等得最久的在前、按 visibleSql 过滤、分页', async () => {
  await pool.query('delete from vendor_analyses');
  const { id: tOld } = await newTicket({ description: '等最久的单' });
  const { id: tMid } = await newTicket({ description: '中间的单' });
  const { id: tNew } = await newTicket({ description: '最新的单' });

  await ok('tam', 'POST', `/tickets/${tMid}/visits`, { scheduledAt: new Date(Date.now() + 3600_000).toISOString(), engineerId: ids.l1a });

  await ok('tam', 'POST', `/tickets/${tOld}/analyses`, { problem: '最早', submittedAt: new Date(Date.now() - 10 * 3600_000).toISOString() });
  await ok('tam', 'POST', `/tickets/${tMid}/analyses`, { problem: '次早', submittedAt: new Date(Date.now() - 5 * 3600_000).toISOString() });
  await ok('tam', 'POST', `/tickets/${tNew}/analyses`, { problem: '最新', submittedAt: new Date(Date.now() - 1 * 3600_000).toISOString() });

  const page1 = await ok('tam', 'GET', '/analyses/waiting?page=1&size=2');
  assert.equal(page1.total, 3);
  assert.equal(page1.rows.length, 2);
  assert.equal(page1.rows[0].ticketId, tOld);
  assert.equal(page1.rows[1].ticketId, tMid);

  const page2 = await ok('tam', 'GET', '/analyses/waiting?page=2&size=2');
  assert.equal(page2.rows.length, 1);
  assert.equal(page2.rows[0].ticketId, tNew);

  // 一线 l1a 只能看到派给自己的 tMid
  const l1View = await ok('l1a', 'GET', '/analyses/waiting');
  assert.equal(l1View.total, 1);
  assert.equal(l1View.rows[0].ticketId, tMid);
});

test('分析提醒：4 小时首次、之后每 24 小时、重启不重复，结单/取消/历史导入工单不提醒', async () => {
  await pool.query('delete from notifications');
  await pool.query('delete from vendor_analyses');

  const base = new Date('2026-06-10T02:00:00Z');
  const { id: tid } = await newTicket();
  const a = await ok('l2', 'POST', `/tickets/${tid}/analyses`, {
    problem: '提醒间隔测试',
    submittedAt: base.toISOString(),
  });

  // 3 小时 59 分时不提醒
  assert.equal(await checkAnalysisReminders(new Date(base.getTime() + (4 * 60 - 1) * 60_000)), 0);

  // 满 4 小时提醒 tam 和 submitted_by (l2) 各一次
  assert.equal(await checkAnalysisReminders(new Date(base.getTime() + 4 * 3600_000)), 1);
  const n1 = (await pool.query('select user_id, body from notifications where ticket_id = $1 order by id', [tid])).rows;
  assert.equal(n1.length, 2);
  assert.deepEqual(n1.map((x: any) => x.user_id).sort(), [ids.tam, ids.l2].sort());

  // 模拟重启后立刻再跑，不重复提醒
  assert.equal(await checkAnalysisReminders(new Date(base.getTime() + 4 * 3600_000 + 60_000)), 0);
  // 未满 +24 小时不提醒
  assert.equal(await checkAnalysisReminders(new Date(base.getTime() + 27 * 3600_000)), 0);
  // 满 +24 小时（即 4 + 24 = 28 小时）再次提醒
  assert.equal(await checkAnalysisReminders(new Date(base.getTime() + 28 * 3600_000)), 1);
  const rowAfter2 = (await pool.query('select reminded_count from vendor_analyses where id = $1', [a.id])).rows[0];
  assert.equal(rowAfter2.reminded_count, 2);

  // 已取消、已结单、历史导入工单都不提醒
  const { id: tCancelled } = await newTicket();
  await ok('tam', 'POST', `/tickets/${tCancelled}/analyses`, { problem: '取消单', submittedAt: base.toISOString() });
  await ok('tam', 'POST', `/tickets/${tCancelled}/cancel`, { reason: '取消' });

  const { id: tClosed } = await newTicket();
  await ok('tam', 'POST', `/tickets/${tClosed}/analyses`, { problem: '结单单', submittedAt: base.toISOString() });
  await ok('tam', 'POST', `/tickets/${tClosed}/resolve-remote`, { resolution: '修好' });
  const cls = await closuresOf(tClosed);
  for (const c of cls.rows) await ok('tam', 'POST', `/tickets/${tClosed}/closures/${c.id}`, { closed: true });
  await ok('tam', 'POST', `/tickets/${tClosed}/close`, {});

  const { id: tImported } = await newTicket();
  await ok('tam', 'POST', `/tickets/${tImported}/analyses`, { problem: '历史导入单', submittedAt: base.toISOString() });
  await pool.query('update tickets set imported = true where id = $1', [tImported]);

  const count = await checkAnalysisReminders(new Date(base.getTime() + 100 * 3600_000));
  // 只有未结未取消未导入的 tid 到期再提醒一次
  assert.equal(count, 1);
  const specialNotes = (await pool.query('select count(*)::int n from notifications where ticket_id = any($1)', [[tCancelled, tClosed, tImported]])).rows[0].n;
  assert.equal(specialNotes, 0);
});

test('客户平台提交跟踪：跨时区 20:00 与 +2h 提醒、默认客户不提醒、提交后 24h 提醒、重开清空、已关单 409', async () => {
  await pool.query('delete from notifications');

  // 创建美国纽约时区机房（UTC-4 夏令时）
  const nySite = await insert<{ id: number }>(pool, 'sites', {
    code: 'NY1',
    name: '示例北美机房',
    country: '美国',
    timezone: 'America/New_York',
    onsiteConfirmRequired: false,
  });
  const projNamed = await makeDemoProject(['示例平台甲']);
  const projDefault = await makeDemoProject([]); // 触发默认平台名「客户」

  // 校验纯函数跨时区计算
  // 纽约 2026-06-15 14:00 EDT = 18:00Z → 当天 20:00 EDT = 次日 00:00Z
  assert.equal(
    closureSubmitRemindAt(new Date('2026-06-15T18:00:00Z'), 'America/New_York').toISOString(),
    '2026-06-16T00:00:00.000Z',
  );
  // 纽约 2026-06-15 20:30 EDT = 次日 00:30Z → +2h = 次日 02:30Z
  assert.equal(
    closureSubmitRemindAt(new Date('2026-06-16T00:30:00Z'), 'America/New_York').toISOString(),
    '2026-06-16T02:30:00.000Z',
  );

  // 工单 1：纽约 14:00 修好（18:00Z）
  const { id: tBefore20 } = await newTicket({ projectId: projNamed, siteId: nySite.id });
  await ok('tam', 'POST', `/tickets/${tBefore20}/resolve-remote`, { resolution: '已修好' });
  await pool.query(`update tickets set completed_at = '2026-06-15T18:00:00Z', close_requested_at = '2026-06-15T18:00:00Z' where id = $1`, [tBefore20]);

  // 工单 2：纽约 20:30 修好（次日 00:30Z）
  const { id: tAfter20 } = await newTicket({ projectId: projNamed, siteId: nySite.id });
  await ok('tam', 'POST', `/tickets/${tAfter20}/resolve-remote`, { resolution: '晚间修好' });
  await pool.query(`update tickets set completed_at = '2026-06-16T00:30:00Z', close_requested_at = '2026-06-16T00:30:00Z' where id = $1`, [tAfter20]);

  // 工单 3：默认「客户」平台不提醒
  const { id: tDefaultPlat } = await newTicket({ projectId: projDefault, siteId: nySite.id });
  await ok('tam', 'POST', `/tickets/${tDefaultPlat}/resolve-remote`, { resolution: '默认平台' });
  await pool.query(`update tickets set completed_at = '2026-06-15T18:00:00Z', close_requested_at = '2026-06-15T18:00:00Z' where id = $1`, [tDefaultPlat]);

  // 工单 4：历史导入工单不提醒
  const { id: tImported } = await newTicket({ projectId: projNamed, siteId: nySite.id });
  await ok('tam', 'POST', `/tickets/${tImported}/resolve-remote`, { resolution: '历史导入' });
  await pool.query(`update tickets set imported = true, completed_at = '2026-06-15T18:00:00Z', close_requested_at = '2026-06-15T18:00:00Z' where id = $1`, [tImported]);

  // 纽约 19:59（23:59Z）：都不提醒
  assert.equal(await checkClosureReminders(new Date('2026-06-15T23:59:00Z')), 0);

  // 纽约 20:00（次日 00:00Z）：只有 tBefore20 提醒一次
  assert.equal(await checkClosureReminders(new Date('2026-06-16T00:00:00Z')), 1);
  // 重跑不重复提醒
  assert.equal(await checkClosureReminders(new Date('2026-06-16T00:10:00Z')), 0);

  // 纽约 22:29（次日 02:29Z）：tAfter20 还没满 2 小时，不提醒
  assert.equal(await checkClosureReminders(new Date('2026-06-16T02:29:00Z')), 0);
  // 纽约 22:30（次日 02:30Z）：tAfter20 满 2 小时提醒一次
  assert.equal(await checkClosureReminders(new Date('2026-06-16T02:30:00Z')), 1);

  // 验证默认「客户」平台与历史导入工单均无通知
  const ignoredNotes = (await pool.query('select count(*)::int n from notifications where ticket_id = any($1)', [[tDefaultPlat, tImported]])).rows[0].n;
  assert.equal(ignoredNotes, 0);

  // keeper 登记提交返回 403
  const cList = await closuresOf(tBefore20);
  const cid = cList.rows[0].id;
  assert.equal(cList.rows[0].progress, 'not_submitted');
  assert.equal((await call('keeper', 'POST', `/tickets/${tBefore20}/closures/${cid}/submit`, { submitted: true })).status, 403);

  // tam 登记在示例平台甲已提交（时间设为 2026-06-16T01:00:00Z）
  const submitAt = new Date('2026-06-16T01:00:00Z');
  await ok('tam', 'POST', `/tickets/${tBefore20}/closures/${cid}/submit`, {
    submitted: true,
    at: submitAt.toISOString(),
    note: '已在示例平台甲提交结单材料',
  });
  const afterSub = await closuresOf(tBefore20);
  assert.equal(afterSub.rows[0].progress, 'submitted');
  assert.equal(afterSub.rows[0].submitNote, '已在示例平台甲提交结单材料');

  // 提交后 23 小时未关单：不提醒；满 24 小时提醒一次；再满 24 小时再提醒一次
  assert.equal(await checkClosureReminders(new Date(submitAt.getTime() + 23 * 3600_000)), 0);
  assert.equal(await checkClosureReminders(new Date(submitAt.getTime() + 24 * 3600_000)), 1);
  assert.equal(await checkClosureReminders(new Date(submitAt.getTime() + 25 * 3600_000)), 0);
  assert.equal(await checkClosureReminders(new Date(submitAt.getTime() + 48 * 3600_000)), 1);

  // 重新打开工单后，旧提交状态按未提交显示
  await ok('tam', 'POST', `/tickets/${tBefore20}/reopen`, { reason: '客户复测发现偶发报错' });
  const afterReopen = await closuresOf(tBefore20);
  assert.equal(afterReopen.rows[0].progress, 'not_submitted');
  assert.equal(afterReopen.rows[0].submittedAt, null);

  // 再次进入待客户关单（close_requested_at 晚于旧 submitted_at），仍然按未提交显示
  await ok('tam', 'POST', `/tickets/${tBefore20}/resolve-remote`, { resolution: '二次修复完成' });
  const afterSecondReq = await closuresOf(tBefore20);
  assert.equal(afterSecondReq.rows[0].progress, 'not_submitted');
  assert.equal(afterSecondReq.rows[0].submittedAt, null);

  // 再次提交并撤销
  await ok('tam', 'POST', `/tickets/${tBefore20}/closures/${cid}/submit`, { submitted: true, note: '第二次提交' });
  assert.equal((await closuresOf(tBefore20)).rows[0].progress, 'submitted');
  await ok('tam', 'POST', `/tickets/${tBefore20}/closures/${cid}/submit`, { submitted: false });
  assert.equal((await closuresOf(tBefore20)).rows[0].progress, 'not_submitted');

  // 客户已关单后不能再改提交（409）
  await ok('tam', 'POST', `/tickets/${tBefore20}/closures/${cid}`, { closed: true });
  assert.equal((await closuresOf(tBefore20)).rows[0].progress, 'closed');
  const editClosed = await call('tam', 'POST', `/tickets/${tBefore20}/closures/${cid}/submit`, { submitted: true });
  assert.equal(editClosed.status, 409);
  assert.equal(editClosed.body.error, 'closure_closed');
});

test('性能与索引验证：1 万张未结单工单下定时检查在 1 秒内完成且 EXPLAIN 命中索引', async () => {
  await pool.query('delete from vendor_analyses');
  await pool.query('delete from closures');
  await pool.query('delete from notifications');

  const projId = await makeDemoProject(['示例平台甲']);

  // 批量插入 10,000 张未结单工单（全部未结、未取消、非导入）
  await pool.query(
    `insert into tickets (number, sr, project_id, site_id, title, reported_at, tam_id, status, imported)
     select
       'WO-PERF-' || lpad(g::text, 5, '0'),
       'SR-PERF-' || g::text,
       $1,
       $2,
       '性能验证工单 ' || g::text,
       now() - interval '2 days',
       $3,
       'new',
       false
     from generate_series(1, 10000) g`,
    [projId, ids.freeSite, ids.tam],
  );

  // 抽样少量进入待客户关单和等待厂商分析，用于覆盖所有 3 个查询计划
  const sampleTickets = (await pool.query(`select id from tickets where number like 'WO-PERF-%' order by id limit 20`)).rows.map((r: any) => r.id as number);
  const now = new Date('2026-07-01T15:00:00Z'); // 新加坡 23:00
  const tenHoursAgo = new Date(now.getTime() - 10 * 3600_000);
  const thirtyHoursAgo = new Date(now.getTime() - 30 * 3600_000);

  // 5 张等待厂商分析（已满 4 小时）
  for (const tid of sampleTickets.slice(0, 5)) {
    await insert(pool, 'vendor_analyses', {
      ticketId: tid,
      seq: 1,
      problem: '性能验证分析',
      submittedAt: tenHoursAgo,
      submittedBy: ids.tam,
      status: 'waiting',
    });
  }
  // 5 张待客户关单且未提交
  for (const tid of sampleTickets.slice(5, 10)) {
    await pool.query('update tickets set close_requested_at = $1, completed_at = $1 where id = $2', [tenHoursAgo, tid]);
    await insert(pool, 'closures', { ticketId: tid, platform: '示例平台甲', status: 'pending' });
  }
  // 5 张待客户关单、已提交超过 24 小时
  for (const tid of sampleTickets.slice(10, 15)) {
    await pool.query('update tickets set close_requested_at = $1, completed_at = $1 where id = $2', [thirtyHoursAgo, tid]);
    await insert(pool, 'closures', { ticketId: tid, platform: '示例平台甲', status: 'pending', submittedAt: thirtyHoursAgo, submittedBy: ids.tam });
  }

  await pool.query('analyze tickets');
  await pool.query('analyze closures');
  await pool.query('analyze vendor_analyses');

  // 检查 3 条核心定时查询的 EXPLAIN 是否使用索引
  const firstCutoff = new Date(now.getTime() - 4 * 3600_000);
  const dayAgo = new Date(now.getTime() - 24 * 3600_000);

  const explain1 = (await pool.query(
    `explain (format text)
     select va.id, t.number, t.tam_id
     from vendor_analyses va
     join tickets t on t.id = va.ticket_id
     where va.status = 'waiting'
       and va.submitted_at <= $1
       and (va.last_reminded_at is null or va.last_reminded_at <= $2)
       and t.closed_at is null
       and t.cancelled_at is null
       and t.imported = false`,
    [firstCutoff, dayAgo],
  )).rows.map((r: any) => r['QUERY PLAN']).join('\n');

  const explain2 = (await pool.query(
    `explain (format text)
     select c.id, c.ticket_id, c.platform, t.number, t.tam_id
     from tickets t
     join closures c on c.ticket_id = t.id
     join sites s on s.id = t.site_id
     where t.close_requested_at is not null
       and t.closed_at is null
       and t.cancelled_at is null
       and t.imported = false
       and t.completed_at is not null
       and t.completed_at <= $1
       and c.status = 'pending'
       and c.platform <> '客户'
       and (c.submitted_at is null or c.submitted_at < t.close_requested_at)
       and (c.submit_reminded_at is null or c.submit_reminded_at < t.close_requested_at)`,
    [now],
  )).rows.map((r: any) => r['QUERY PLAN']).join('\n');

  const explain3 = (await pool.query(
    `explain (format text)
     select c.id, c.ticket_id, c.platform, t.number, t.tam_id
     from closures c
     join tickets t on t.id = c.ticket_id
     where c.status = 'pending'
       and c.platform <> '客户'
       and c.submitted_at is not null
       and c.submitted_at <= $1
       and (c.close_reminded_at is null or c.close_reminded_at <= $1)
       and t.close_requested_at is not null
       and t.closed_at is null
       and t.cancelled_at is null
       and t.imported = false
       and c.submitted_at >= t.close_requested_at`,
    [dayAgo],
  )).rows.map((r: any) => r['QUERY PLAN']).join('\n');

  const usesIndex = (plan: string) => /Index Scan|Bitmap Index Scan|Index Only Scan/.test(plan);
  assert.ok(usesIndex(explain1), `分析提醒查询未使用索引:\n${explain1}`);
  assert.ok(usesIndex(explain2), `客户平台未提交查询未使用索引:\n${explain2}`);
  assert.ok(usesIndex(explain3), `客户平台24h未关单查询未使用索引:\n${explain3}`);
  assert.ok(!/Seq Scan on tickets/.test(explain2), `不应对 1 万张工单全表扫描:\n${explain2}`);

  const started = performance.now();
  const reminded = await checkVendorAnalysisJobs(now);
  const elapsedMs = performance.now() - started;

  console.log(`[PERF] 10,000 open tickets checkVendorAnalysisJobs elapsed=${elapsedMs.toFixed(1)}ms reminded=${reminded}`);
  console.log(`[EXPLAIN-1]\n${explain1}`);
  console.log(`[EXPLAIN-2]\n${explain2}`);
  console.log(`[EXPLAIN-3]\n${explain3}`);

  assert.equal(reminded, 15);
  assert.ok(elapsedMs < 1000, `1 万张未结单工单定时检查耗时 ${elapsedMs.toFixed(1)}ms 超过 1000ms`);
});

test('待办：分析等了 4 小时才出现；平台没提交结单信息时写明，默认的“客户”不用提交', async () => {
  const todo = async (id: number) => (await ok('tam', 'GET', '/todo')).rows.find((r: any) => r.ticketId === id)?.items ?? [];
  const { id } = await newTicket({ projectId: await makeDemoProject(['示例平台甲', '示例平台乙']) });
  const a = await ok('tam', 'POST', `/tickets/${id}/analyses`, { problem: '等待测试' });
  assert.ok(!(await todo(id)).some((i: any) => i.kind === 'vendor_analysis'));
  await pool.query(`update vendor_analyses set submitted_at = now() - interval '5 hours' where id = $1`, [a.id]);
  assert.equal((await todo(id)).find((i: any) => i.kind === 'vendor_analysis').text, '厂商分析等了 5 小时，还没有回复');
  await ok('tam', 'POST', `/tickets/${id}/analyses/${a.id}/answer`, { conclusion: '远程已恢复', nextStep: 'recovered' });
  await ok('tam', 'POST', `/tickets/${id}/resolve-remote`, { resolution: '厂商远程恢复' });
  const [first] = (await get(id)).closures;
  await ok('tam', 'POST', `/tickets/${id}/closures/${first.id}/submit`, { submitted: true });
  assert.deepEqual((await todo(id)).map((i: any) => i.text), ['还没提交结单信息：示例平台乙；等客户关单：示例平台甲']);

  const plain = await newTicket({ projectId: await makeDemoProject([]) });
  await ok('tam', 'POST', `/tickets/${plain.id}/resolve-remote`, { resolution: '已恢复' });
  assert.deepEqual((await todo(plain.id)).map((i: any) => i.text), ['等客户关单：客户']);
});
