import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { parseEmail } from '../src/parse-email.ts';

const byField = (fields: { field: string; value: string; line: number }[]) =>
  Object.fromEntries(fields.map((f) => [f.field, f]));

describe('parseEmail 解析函数', () => {
  test('中文邮件：识别全角冒号、主题去前缀、多行描述、SOP 链接', () => {
    const email = [
      '主题：RE: 转发：示例设备硬盘告警处理',
      'SR号：SR-DEMO-1001',
      '客户工单号：ORD-DEMO-201',
      '机房：示例机房一',
      '包间：A02',
      '机柜：R08',
      'U位：12U',
      '设备SN：SN-DEMO-9001',
      '型号：DEMO-S2000',
      '故障部件位置：Slot 3',
      '联系人：测试联系人甲',
      '报修时间：2025-12-01 09:30',
      'SOP：https://docs.example.test/sop/disk',
      '故障描述：',
      '服务器 3 号槽位硬盘亮红灯',
      '请携带同型号备件到场更换。',
      '',
      '备注：请提前预约进场',
    ].join('\n');

    const { fields, warnings } = parseEmail(email, 'Asia/Shanghai');
    const map = byField(fields);
    assert.equal(warnings.length, 0);
    assert.equal(map.title.value, '示例设备硬盘告警处理');
    assert.equal(map.sr.value, 'SR-DEMO-1001');
    assert.equal(map.sr.line, 2);
    assert.equal(map.customerNo.value, 'ORD-DEMO-201');
    assert.equal(map.site.value, '示例机房一');
    assert.equal(map.room.value, 'A02');
    assert.equal(map.rack.value, 'R08');
    assert.equal(map.uPosition.value, '12U');
    assert.equal(map.deviceSn.value, 'SN-DEMO-9001');
    assert.equal(map.deviceModel.value, 'DEMO-S2000');
    assert.equal(map.faultPosition.value, 'Slot 3');
    assert.equal(map.contact.value, '测试联系人甲');
    assert.equal(map.reportedAt.value, '2025-12-01T09:30:00.000+08:00');
    assert.equal(map.sopUrl.value, 'https://docs.example.test/sop/disk');
    assert.equal(map.description.value, '服务器 3 号槽位硬盘亮红灯\n请携带同型号备件到场更换。');
  });

  test('英文邮件：大小写不限标签与 RFC/英文时间', () => {
    const email = [
      'Subject: FW: re: Replace faulty PSU',
      'Service Request: SR-DEMO-EN-1',
      'Order No: CUST-EN-9',
      'Data Center: DC1',
      'ROOM: B1',
      'rack: K12',
      'U Position: 4U',
      'Serial Number: SN-DEMO-EN-001',
      'Model: DEMO-X100',
      'Slot: PSU1',
      'Contact: Demo Engineer',
      'Reported Time: Dec 10, 2025 14:15',
      'Issue Description: Power supply unit 1 failed.',
      'Action needed: swap PSU.',
      'From: demo@example.test',
    ].join('\n');

    const { fields } = parseEmail(email, 'Asia/Shanghai');
    const map = byField(fields);
    assert.equal(map.title.value, 'Replace faulty PSU');
    assert.equal(map.sr.value, 'SR-DEMO-EN-1');
    assert.equal(map.customerNo.value, 'CUST-EN-9');
    assert.equal(map.site.value, 'DC1');
    assert.equal(map.room.value, 'B1');
    assert.equal(map.rack.value, 'K12');
    assert.equal(map.uPosition.value, '4U');
    assert.equal(map.deviceSn.value, 'SN-DEMO-EN-001');
    assert.equal(map.deviceModel.value, 'DEMO-X100');
    assert.equal(map.faultPosition.value, 'PSU1');
    assert.equal(map.contact.value, 'Demo Engineer');
    assert.equal(map.reportedAt.value, '2025-12-10T14:15:00.000+08:00');
    assert.equal(map.description.value, 'Power supply unit 1 failed.\nAction needed: swap PSU.');
  });

  test('表格复制：制表符与竖线分隔（含横向两行表）', () => {
    const tabVertical = [
      'Case ID\tSR-DEMO-TAB-1',
      'S/N\tSN-DEMO-TAB-9',
      'IDC\t示例机房二',
      '机架位\tC04',
    ].join('\n');
    const r1 = parseEmail(tabVertical, 'Asia/Shanghai');
    const m1 = byField(r1.fields);
    assert.equal(m1.sr.value, 'SR-DEMO-TAB-1');
    assert.equal(m1.deviceSn.value, 'SN-DEMO-TAB-9');
    assert.equal(m1.site.value, '示例机房二');
    assert.equal(m1.rack.value, 'C04');

    const tabHorizontal = [
      'Ticket No\tSN\tSite',
      'SR-DEMO-H1\tSN-DEMO-H1\tDC1',
    ].join('\n');
    const r2 = parseEmail(tabHorizontal, 'Asia/Shanghai');
    const m2 = byField(r2.fields);
    assert.equal(m2.sr.value, 'SR-DEMO-H1');
    assert.equal(m2.deviceSn.value, 'SN-DEMO-H1');
    assert.equal(m2.site.value, 'DC1');

    const pipe = '| SR | SR-DEMO-PIPE-1 | 序列号 | SN-DEMO-PIPE-1 |';
    const r3 = parseEmail(pipe, 'Asia/Shanghai');
    const m3 = byField(r3.fields);
    assert.equal(m3.sr.value, 'SR-DEMO-PIPE-1');
    assert.equal(m3.deviceSn.value, 'SN-DEMO-PIPE-1');
  });

  test('回复链：去除引用符号、同名字段取最上面的并提示冲突', () => {
    const email = [
      '主题：回复：内存告警',
      'SR：SR-DEMO-CHAIN-1',
      'SN：SN-DEMO-NEW',
      '机房：示例机房一',
      '',
      'On Dec 10, 2025 Demo wrote:',
      '> SR：SR-DEMO-CHAIN-1',
      '> SN：SN-DEMO-OLD',
      '>> 故障描述：历史故障记录',
    ].join('\n');

    const { fields, warnings } = parseEmail(email, 'Asia/Shanghai');
    const map = byField(fields);
    assert.equal(map.sr.value, 'SR-DEMO-CHAIN-1');
    assert.equal(map.deviceSn.value, 'SN-DEMO-NEW');
    assert.equal(map.deviceSn.line, 3);
    assert.equal(map.description.value, '历史故障记录');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /SN/);
    assert.match(warnings[0], /2 个不同的值/);
  });

  test('多行故障描述在空行加新标签处停止', () => {
    const email = [
      'Operation：第一行描述',
      '第二行描述',
      '',
      '第三行仍属于描述',
      '',
      'SR：SR-DEMO-ML-1',
    ].join('\n');
    const { fields } = parseEmail(email, 'Asia/Shanghai');
    const map = byField(fields);
    assert.equal(map.description.value, '第一行描述\n第二行描述\n\n第三行仍属于描述');
    assert.equal(map.sr.value, 'SR-DEMO-ML-1');
  });

  test('无标签的普通聊天文字不乱猜，返回空结果', () => {
    const chat = [
      '明天上午方便进机房吗？',
      '我刚看到群里说那台机器有点问题，麻烦你帮我看看。',
      '链接在这里 https://example.test/not-a-ticket',
    ].join('\n');
    const { fields, warnings } = parseEmail(chat, 'Asia/Shanghai');
    assert.deepEqual(fields, []);
    assert.deepEqual(warnings, []);
  });

  test('忽略 javascript: 和 data: 链接，优先取 SOP 标签行', () => {
    const email = [
      'SR：SR-DEMO-URL-1',
      '参考文档：https://docs.example.test/other',
      'SOP：javascript:alert(1)',
      '故障描述：测试安全链接校验',
    ].join('\n');
    const r1 = parseEmail(email, 'Asia/Shanghai');
    const m1 = byField(r1.fields);
    assert.equal(m1.sopUrl.value, 'https://docs.example.test/other');
    assert.ok(r1.warnings.some((w) => w.includes('SOP')));

    const email2 = [
      'SR：SR-DEMO-URL-2',
      '参考：https://docs.example.test/fallback',
      'SOP：https://docs.example.test/preferred-sop',
    ].join('\n');
    const r2 = parseEmail(email2, 'Asia/Shanghai');
    assert.equal(byField(r2.fields).sopUrl.value, 'https://docs.example.test/preferred-sop');

    const email3 = [
      'SR：SR-DEMO-URL-3',
      'SOP：javascript:void(0)',
      '其他：data:text/html,<script>alert(1)</script>',
    ].join('\n');
    const r3 = parseEmail(email3, 'Asia/Shanghai');
    assert.equal(byField(r3.fields).sopUrl, undefined);
  });

  test('横向表格：有不认识的列、第一格为空、缺少值、有多行时都不错位', () => {
    const pick = (lines: string[]) => {
      const r = parseEmail(lines.join('\n'), 'Asia/Shanghai');
      return { v: Object.fromEntries(r.fields.map((f) => [f.field, f.value])), w: r.warnings };
    };
    assert.deepEqual(pick(['SR\t机房\tSN\t其他', 'SR-DEMO-1\t示例机房一\tSN-1\tx']).v, { sr: 'SR-DEMO-1', site: '示例机房一', deviceSn: 'SN-1' });
    assert.deepEqual(pick(['客户工单号\tSR\tSN', '\tSR-DEMO-1\tSN-1']).v, { sr: 'SR-DEMO-1', deviceSn: 'SN-1' });
    assert.deepEqual(pick(['SR\tSN\t机房\t型号', 'SR-DEMO-1\tSN-1']).v, { sr: 'SR-DEMO-1', deviceSn: 'SN-1' });
    assert.deepEqual(pick(['SR\tSN\t机房\t型号', '']).v, {});
    const multi = pick(['SR\tSN\t机房', 'SR-DEMO-1\tSN-1\tDC1', 'SR-DEMO-2\tSN-2\tDC1']);
    assert.equal(multi.v.sr, 'SR-DEMO-1');
    assert.match(multi.w[0], /只识别了第一行/);
  });

  test('性能：10 万字符正常与极端输入均在 200ms 内返回', () => {
    const normal = 'SR：SR-DEMO-PERF\n' + '普通的说明文字内容。\n'.repeat(10_000);
    const t0 = performance.now();
    const r0 = parseEmail(normal.slice(0, 100_000), 'Asia/Shanghai');
    const elapsed0 = performance.now() - t0;
    assert.equal(byField(r0.fields).sr.value, 'SR-DEMO-PERF');
    assert.ok(elapsed0 < 200, `normal took ${elapsed0.toFixed(1)}ms`);

    const adversarial = '>'.repeat(50_000) + ' ' + ':'.repeat(49_999);
    const t1 = performance.now();
    parseEmail(adversarial, 'Asia/Shanghai');
    const elapsed1 = performance.now() - t1;
    assert.ok(elapsed1 < 200, `adversarial took ${elapsed1.toFixed(1)}ms`);

    for (const [name, text] of [['连续空行', '故障描述：x\n' + '\n'.repeat(99_000) + 'abc'], ['残缺链接', 'SR：1\n' + 'http://,'.repeat(12_000)]]) {
      const t = performance.now();
      parseEmail(text, 'Asia/Shanghai');
      const ms = performance.now() - t;
      assert.ok(ms < 200, `${name} 用了 ${ms.toFixed(1)}ms`);
    }
  });
});

describe('POST /api/intake/parse 接口集成测试', () => {
  let h: typeof import('./helper.ts');

  before(async () => {
    h = await import('./helper.ts');
    await h.setup();
  });
  after(async () => {
    await h.teardown();
  });

  test('权限校验、字段匹配、findBySr 查重与长度限制', async () => {
    assert.equal((await h.call('l1a', 'POST', '/intake/parse', { text: 'SR：SR-DEMO-1' })).status, 403);
    assert.equal((await h.call('keeper', 'POST', '/intake/parse', { text: 'SR：SR-DEMO-1' })).status, 403);
    assert.equal((await h.call('tam', 'POST', '/intake/parse', { text: 'a'.repeat(100_001) })).status, 400);
    assert.equal((await h.call('tam', 'POST', '/intake/parse', { text: 'ok', extra: 1 })).status, 400);

    const existingTicket = await h.newTicket({ sr: 'SR-DEMO-DUP-1', title: '已有测试工单' });
    const res = await h.ok('tam', 'POST', '/intake/parse', {
      text: 'SR：SR-DEMO-DUP-1\n机房：示例机房一\nSN：SN-DEMO-1',
    });
    assert.equal(res.siteId, h.ids.site);
    assert.deepEqual(res.existing, {
      id: existingTicket.id,
      number: existingTicket.number,
      title: '已有测试工单',
      status: 'new',
    });

    // 通过机房代码匹配
    const byCode = await h.ok('l2', 'POST', '/intake/parse', { text: 'Site: DC2\nSR: SR-DEMO-NEW' });
    assert.equal(byCode.siteId, h.ids.freeSite);
    assert.equal(byCode.existing, null);

    // 名称和代码写在一起也认；DC10 不能当成 DC1
    assert.equal((await h.ok('tam', 'POST', '/intake/parse', { text: '机房：DC1（示例机房一）' })).siteId, h.ids.site);
    assert.equal((await h.ok('tam', 'POST', '/intake/parse', { text: '机房：DC10' })).siteId, null);

    // 模糊/多个匹配时返回 null
    const ambiguous = await h.ok('tam', 'POST', '/intake/parse', { text: '机房：示例机房' });
    assert.equal(ambiguous.siteId, null);

    // 已取消的工单不算重复
    await h.ok('tam', 'POST', `/tickets/${existingTicket.id}/cancel`, { reason: '测试取消' });
    const afterCancel = await h.ok('tam', 'POST', '/intake/parse', { text: 'SR：SR-DEMO-DUP-1' });
    assert.equal(afterCancel.existing, null);
  });
});
