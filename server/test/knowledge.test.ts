import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { app, call, get, ids, newTicket, ok, PNG, pool, setup, teardown } from './helper.ts';

before(setup); after(teardown);

const dir = () => readdirSync(process.env.UPLOAD_DIR!).length;
const form = (data: Buffer, filename: string) => {
  const b = 'xxBOUNDARYxx';
  return [Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]), { 'content-type': `multipart/form-data; boundary=${b}` }] as const;
};
const up = (as: string, data: Buffer, name: string) => call(as, 'POST', '/knowledge/files', ...form(data, name));
const file = async (data: Buffer, name: string) => { const r = await up('l2', data, name); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };

function zip(entries: Record<string, string>): Buffer {
  const [body, dirs]: [Buffer[], Buffer[]] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text); const data = deflateRawSync(raw); const n = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    const d = Buffer.alloc(46); d.writeUInt32LE(0x02014b50, 0); d.writeUInt16LE(8, 10); d.writeUInt32LE(data.length, 20); d.writeUInt32LE(raw.length, 24); d.writeUInt16LE(n.length, 28); d.writeUInt32LE(at, 42);
    body.push(h, n, data); dirs.push(d, n); at += 30 + n.length + data.length;
  }
  const c = Buffer.concat(dirs); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(dirs.length / 2, 8); e.writeUInt16LE(dirs.length / 2, 10); e.writeUInt32LE(c.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...body, c, e]);
}
const DOCX = '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
const docx = (text: string) => zip({ '[Content_Types].xml': DOCX, 'word/document.xml': `<w:document><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:document>` });
const pdf = (text: string) => {
  const s = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  return Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length ${s.length}>>stream\n${s}\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF`);
};
const mp4 = (size: number) => { const b = Buffer.alloc(size, 7); b.writeUInt32BE(24, 0); b.write('ftypisom', 4, 'latin1'); return b; };
const SOP = { title: '换盘步骤', kind: '操作手册', body: '先确认盘位，再拔盘。' };
const find = async (q: string, what = 'sops') => (await ok('l1a', 'GET', `/knowledge/${what}?q=${encodeURIComponent(q)}`)).rows;
const csv = (rows: string[][]) => Buffer.from('\ufeff' + rows.map((r) => r.map((x) => `"${x.replaceAll('"', '""')}"`).join(',')).join('\n'));
const load = (kind: string, mode: string, rows: string[][], extra = '') => call('l2', 'POST', `/knowledge/import?kind=${kind}&mode=${mode}${extra}`, ...form(csv(rows), 'a.csv'));

test('513 KB 和 30 MB 的附件能存，51 MB 的被拒绝，也不留下文件', async () => {
  const before = dir();
  await file(Buffer.concat([PNG, Buffer.alloc(513 * 1024)]), '照片.png');
  const big = await file(mp4(30 * 1024 * 1024), '演示.mp4');
  assert.equal(big.size, 30 * 1024 * 1024);
  const r = await up('l2', mp4(51 * 1024 * 1024), '太大.mp4');
  assert.equal(r.status, 413); assert.match(r.body.message, /50 MB/);
  assert.equal(dir(), before + 2);
  const part = await app.inject({ method: 'GET', url: `/api/knowledge/files/${big.id}`, headers: { range: 'bytes=4-11' }, cookies: (await login('l2')) });
  assert.equal(part.statusCode, 206); assert.equal(part.body, 'ftypisom'); assert.equal(part.headers['content-range'], `bytes 4-11/${30 * 1024 * 1024}`);
});
async function login(as: string) {
  const { createSession, COOKIE } = await import('../src/auth.ts');
  return { [COOKIE]: await createSession(pool, ids[as]) };
}

test('按内容判断类型：伪装的 HTML、脚本、别的压缩包都拒绝', async () => {
  const before = dir();
  for (const [data, name] of [
    [Buffer.from('<html><script>alert(1)</script></html>'), '说明.pdf'], [Buffer.from('<!DOCTYPE html><p>x</p>'), 'a.txt'], [Buffer.from('<svg xmlns="x"></svg>'), 'a.svg'], [Buffer.from('#!/bin/sh\nrm x'), 'a.log'],
    [Buffer.from('MZ\0\0\0\0\0\0\0\0\0\0\0'), 'a.txt'], [zip({ 'a.txt': 'x' }), 'a.docx'], [Buffer.alloc(0), '空.txt'], [Buffer.from('普通文字'), 'a.exe'],
    [zip({ '[Content_Types].xml': '<Types><Override ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>' }), '宏.docx'],
  ] as const) assert.equal((await up('l2', data, name)).status, 400, name);
  assert.equal(dir(), before);
  assert.equal((await call('l2', 'POST', '/knowledge/sops', { ...SOP, title: '链接', url: 'javascript:alert(1)' })).status, 400);
});

test('PDF、DOCX、GBK 文字里的内容能搜到，下载时 TXT 不会直接打开', async () => {
  const gbk = Buffer.from([0xb5, 0xe7, 0xd4, 0xb4, 0xc4, 0xa3, 0xbf, 0xe9, 0xb8, 0xe6, 0xbe, 0xaf]); // 电源模块告警
  const [a, b, c] = [await file(pdf('Replace fan tray before 80C'), '风扇.pdf'), await file(docx('背板接口 &lt;A&gt; 松动'), '背板.docx'), await file(gbk, '日志.LOG')];
  assert.deepEqual([a, b, c].map((f) => f.textState), ['ok', 'ok', 'ok']);
  await ok('l2', 'POST', '/knowledge/sops', { title: '附件里的内容', kind: '操作手册', files: [a.id, b.id, c.id] });
  for (const q of ['fan tray', '接口 <A>', '电源模块', '背板.docx']) assert.equal((await find(q))[0]?.title, '附件里的内容', q);
  const [hit] = await find('fan tray');
  assert.match(hit.snippet, /Replace fan tray/);
  assert.equal(hit.files.length, 3); assert.deepEqual(Object.keys(hit.files[0]).sort(), ['filename', 'id', 'mime', 'size', 'textState'], '列表不返回附件内容'); assert.ok(!('body' in hit) && !('search' in hit));
  const txt = await call('l1a', 'GET', `/knowledge/files/${c.id}`);
  assert.match(txt.headers['content-disposition'], /^attachment/); assert.equal(txt.headers['x-content-type-options'], 'nosniff');
  assert.match((await call('l1a', 'GET', `/knowledge/files/${a.id}`)).headers['content-disposition'], /^inline/);
  assert.deepEqual(await find('100%_没有'), []);
});

test('读不出文字的附件照样保存，并标明搜不到', async () => {
  const broken = await file(Buffer.from('%PDF-1.7\n坏掉的内容，后面什么都没有'), '坏.pdf');
  assert.equal(broken.textState, 'failed');
  assert.equal((await file(pdf(''), '扫描件.pdf')).textState, 'empty');
  assert.equal((await file(zip({ '[Content_Types].xml': DOCX }), '没有正文.docx')).textState, 'failed');
  // 解压后很大的文件不提取
  const bomb = zip({ '[Content_Types].xml': DOCX, 'word/document.xml': `<w:p>${' '.repeat(201 * 1024 * 1024)}</w:p>` });
  assert.equal((await file(bomb, '炸弹.docx')).textState, 'failed');
  await ok('l2', 'GET', '/health');
});

test('别人上传后还没有用上的附件，不能看也不能拿来用；一天没用上的会清掉', async () => {
  const f = await file(PNG, 'a.png');
  assert.equal((await call('tam', 'GET', `/knowledge/files/${f.id}`)).status, 404);
  assert.equal((await call('tam', 'POST', '/knowledge/sops', { ...SOP, title: '拿别人的', files: [f.id] })).status, 400);
  assert.equal((await find('拿别人的')).length, 0, '没有写进一半');
  const { cleanFiles } = await import('../src/knowledge/files.ts');
  await pool.query(`update knowledge_files set created_at = now() - interval '2 days'`);
  const before = dir();
  const n = await cleanFiles();
  assert.ok(n > 0); assert.equal(dir(), before - n);
  assert.equal((await find('fan tray')).length, 1, '用上的不清');
  assert.equal((await call('l1a', 'GET', `/knowledge/files/${(await find('fan tray'))[0].files[0].id}`)).status, 200);
});

test('同名的提示发布成新版本，旧版本和附件仍能打开，可以恢复', async () => {
  const f = await file(docx('旧版附件'), '旧.docx');
  const s = await ok('l2', 'POST', '/knowledge/sops', { ...SOP, files: [f.id] });
  const dup = await call('tam', 'POST', '/knowledge/sops', { ...SOP, title: ' 换盘步骤 ', body: '新的' });
  assert.equal(dup.status, 409); assert.equal(dup.body.error, 'sop_exists'); assert.deepEqual([dup.body.details.id, dup.body.details.version], [s.id, 1]);
  await ok('tam', 'POST', `/knowledge/sops/${s.id}/versions`, { ...SOP, body: '新的做法', version: 1, note: '换了步骤' });
  const now = await ok('l1a', 'GET', `/knowledge/sops/${s.id}`);
  assert.deepEqual([now.version, now.body, now.files.length, now.versions.length], [2, '新的做法', 0, 2]);
  const v1 = await ok('l1a', 'GET', `/knowledge/sops/${s.id}?version=1`);
  assert.equal(v1.body, SOP.body);
  assert.equal((await call('l1a', 'GET', `/knowledge/files/${v1.files[0].id}`)).status, 200);
  assert.equal((await find('旧版附件')).length, 0, '只搜当前版本');
  await ok('l2', 'POST', `/knowledge/sops/${s.id}/restore`, { version: 2, from: 1 });
  assert.equal((await find('旧版附件')).length, 1);
  await ok('l2', 'POST', `/knowledge/sops/${s.id}/active`, { active: false });
  assert.equal((await find('旧版附件')).length, 0);
  assert.equal((await ok('l1a', 'GET', `/knowledge/sops/${s.id}`)).active, false);
});

test('两人同时发布，只有一人成功，另一人收到冲突', async () => {
  const s = await ok('l2', 'POST', '/knowledge/sops', { ...SOP, title: '同时发布' });
  const r = await Promise.all(['l2', 'tam', 'tam'].map((u) => call(u, 'POST', `/knowledge/sops/${s.id}/versions`, { ...SOP, title: '同时发布', body: u, version: 1 })));
  assert.deepEqual(r.map((x) => x.status).sort(), [201, 409, 409]);
  const c = await Promise.all(['l2', 'tam'].map((u) => call(u, 'POST', '/knowledge/sops', { ...SOP, title: '同时新建' })));
  assert.deepEqual(c.map((x) => x.status).sort(), [201, 409]);
  assert.equal(c.find((x) => x.status === 409)!.body.error, 'sop_exists');
});

test('案例默认处理中，修改要核对版本，附件可以换', async () => {
  const [a, b] = [await file(PNG, '一.png'), await file(docx('内存条接触不良'), '二.docx')];
  const c = await ok('l2', 'POST', '/knowledge/cases', { title: '开机报错', symptom: '自检停住', files: [a.id] });
  let now = await ok('l1a', 'GET', `/knowledge/cases/${c.id}`);
  assert.deepEqual([now.state, now.level, now.version], ['open', null, 1]);
  const body = { title: '开机报错', symptom: '自检停住', files: [b.id, a.id], version: 1 };
  assert.equal((await call('l2', 'PUT', `/knowledge/cases/${c.id}`, { ...body, state: 'solved' })).status, 400, '已解决要写处理办法');
  await ok('l2', 'PUT', `/knowledge/cases/${c.id}`, body);
  assert.equal((await call('tam', 'PUT', `/knowledge/cases/${c.id}`, body)).status, 409);
  now = await ok('l1a', 'GET', `/knowledge/cases/${c.id}`);
  assert.deepEqual(now.files.map((f: any) => f.filename), ['二.docx', '一.png']);
  assert.equal((await find('接触不良', 'cases')).length, 1);
});

test('从工单生成的草稿没有单号、SN、客户名和人名，一线看不到来源工单', async () => {
  const cust = (await pool.query(`insert into end_customers (name) values ('虚构客户') returning id`)).rows[0].id;
  await pool.query('update projects set end_customer_id = $1 where id = $2', [cust, ids.project]);
  const t = await newTicket({ sr: 'SR-SECRET-9', deviceSn: 'SNSECRET1', deviceModel: 'X100', contact: '张虚构', faultTypes: ['内存'], title: '虚构客户 SNSECRET1 宕机', description: '张虚构反馈 SR-SECRET-9 又宕机' });
  const d = await ok('l2', 'GET', `/knowledge/draft?ticketId=${t.id}`);
  const { sourceTicketNumber, sourceTicketId, ...rest } = d;
  assert.doesNotMatch(JSON.stringify(rest), /SECRET|虚构/);
  assert.deepEqual([rest.models, rest.faultTypes, rest.state, sourceTicketId, sourceTicketNumber], [['X100'], ['内存'], 'open', t.id, t.number]);
  assert.equal((await call('l1a', 'GET', `/knowledge/draft?ticketId=${t.id}`)).status, 403);
  const c = await ok('l2', 'POST', '/knowledge/cases', { title: '内存宕机', symptom: '宕机', models: ['X100'], faultTypes: ['内存'], sourceTicketId: t.id });
  assert.equal((await ok('l2', 'GET', `/knowledge/cases/${c.id}`)).sourceTicketNumber, t.number);
  const l1 = await ok('l1a', 'GET', `/knowledge/cases/${c.id}`);
  assert.deepEqual([l1.sourceTicketId, l1.sourceTicketNumber], [null, null]);
  assert.ok(!('sourceTicketId' in (await find('内存宕机', 'cases'))[0]));
});

test('推荐按型号、故障类型、厂商排序，手动关联的在最前，记进工单历史', async () => {
  const t = await newTicket({ deviceModel: 'M9', faultTypes: ['电源'] });
  const add = (title: string, x: object) => ok('l2', 'POST', '/knowledge/sops', { ...SOP, title, ...x }).then((r) => r.id);
  const fault = await add('推荐：故障相同', { faultTypes: ['电源'] });
  const both = await add('推荐：都相同', { models: ['m9 '.trim()], faultTypes: ['电源'], vendors: ['示例厂商'] });
  const model = await add('推荐：型号相同', { models: ['M9'], vendors: ['别的厂商'] });
  const vendor = await add('推荐：厂商和故障相同', { faultTypes: ['电源'], vendors: ['示例厂商'] });
  await add('不推荐：只有厂商相同', { vendors: ['示例厂商'] });
  await add('不推荐：别的厂商的故障', { faultTypes: ['电源'], vendors: ['别的厂商'] });
  const other = await add('手动关联', {});
  const list = async () => (await ok('tam', 'GET', `/tickets/${t.id}/knowledge`)).sops.map((x: any) => x.id);
  assert.deepEqual(await list(), [both, model, vendor, fault]);
  await ok('tam', 'POST', `/tickets/${t.id}/knowledge`, { sopId: other });
  assert.deepEqual(await list(), [other, both, model, vendor, fault]);
  assert.equal((await call('tam', 'POST', `/tickets/${t.id}/knowledge`, { sopId: other })).status, 409);
  assert.ok((await get(t.id)).history.some((h: any) => h.action === '关联资料'));
  await ok('tam', 'DELETE', `/tickets/${t.id}/knowledge?sopId=${other}`);
  assert.equal((await list()).length, 4);
  assert.equal((await call('l1a', 'GET', `/tickets/${t.id}/knowledge`)).status, 404);
});

test('库管和一线能看不能改', async () => {
  for (const u of ['l1a', 'keeper']) {
    await ok(u, 'GET', '/knowledge/sops'); await ok(u, 'GET', '/knowledge/cases');
    assert.equal((await call(u, 'POST', '/knowledge/sops', SOP)).status, 403);
    assert.equal((await call(u, 'POST', '/knowledge/cases', { title: 'a', symptom: 'b' })).status, 403);
    assert.equal((await up(u, PNG, 'a.png')).status, 403);
    assert.equal((await call(u, 'POST', '/knowledge/import?kind=sop&mode=preview', ...form(csv([['标题']]), 'a.csv'))).status, 403);
  }
  assert.equal((await call(null, 'GET', '/knowledge/sops')).status, 401);
});

test('导入：先预览，认不出的等级和状态逐行列出，导两次没有变化', async () => {
  const head = ['标题', '现象', '处理办法', '等级', '状态', '厂商', '别的列'];
  const rows = [head, ['导入案例一', '黑屏', '换主板', 'P2', '已解决', '甲、乙', ''], ['导入案例二', '重启', '', '', '', '', '']];
  const bad = [...rows, ['坏一', 'x', '', 'S1', '', '', ''], ['坏二', 'x', '', '', '关闭', '', ''], ['导入案例一', '黑屏', '', '', '', '', '']];
  const p = await load('case', 'preview', bad);
  assert.deepEqual(p.body.errors.map((e: any) => [e.row, e.column]), [[4, '等级'], [5, '状态'], [6, '标题']]);
  assert.deepEqual(p.body.unknownColumns, ['别的列']);
  assert.equal((await load('case', 'commit', bad)).status, 400);
  assert.equal((await find('导入案例', 'cases')).length, 0);
  assert.equal((await load('case', 'commit', bad, '&skipErrors=1')).body.created, 2);
  const again = (await load('case', 'commit', rows)).body;
  assert.deepEqual([again.created, again.updated, again.unchanged], [0, 0, 2]);
  const [one] = await find('导入案例一', 'cases');
  assert.deepEqual([one.level, one.state, one.vendors], ['P2', 'solved', ['甲', '乙']]);
  const other = (await load('case', 'commit', [head, ['导入案例一', '黑屏', '别的办法', 'P2', '已解决', '甲、乙', '']])).body;
  assert.deepEqual([other.updated, other.kept.length], [0, 1], '不覆盖系统里的案例');
  // SOP 内容变了发布成新版本，附件带过去
  const f = await file(docx('带过去的附件'), 'x.docx');
  const s = await ok('l2', 'POST', '/knowledge/sops', { ...SOP, title: '导入手册', summary: '原摘要', files: [f.id] });
  const sops = [['标题', '类型', '正文'], ['导入手册', '操作手册', '改过的正文'], ['新手册', '操作手册', '=1+1']];
  const r = (await load('sop', 'commit', sops)).body;
  assert.deepEqual([r.created, r.updated], [1, 1]);
  assert.equal((await load('sop', 'commit', sops)).body.unchanged, 2);
  const now = await ok('l2', 'GET', `/knowledge/sops/${s.id}`);
  assert.deepEqual([now.version, now.body, now.summary, now.files.length], [2, '改过的正文', '原摘要', 1]);
  assert.equal((await find('带过去的附件')).length, 1);
});

test('2 万字正文导出后完整，案例导出不会变成公式', async () => {
  const body = '步'.repeat(20_000) + '完';
  const s = await ok('l2', 'POST', '/knowledge/sops', { ...SOP, title: '很长的手册', body });
  const md = (await call('l1a', 'GET', `/knowledge/export/sops?id=${s.id}`)).body;
  assert.ok(md.includes(body)); assert.ok((await call('l1a', 'GET', '/knowledge/export/sops')).body.includes(body));
  await ok('l2', 'POST', '/knowledge/cases', { title: '=HYPERLINK("x")', symptom: 'a' });
  assert.match((await call('l1a', 'GET', '/knowledge/export/cases')).body, /"'=HYPERLINK/);
});

test('5000 行能导入，1000 份以上时搜索在 1 秒内', async () => {
  const text = '检查线缆和指示灯，记录现象后再处理。'.repeat(300);
  const rows = [['标题', '类型', '正文'], ...Array.from({ length: 1000 }, (_, i) => [`批量手册 ${i}`, '批量', `${text}编号${i}`])];
  assert.equal((await load('sop', 'commit', rows)).body.created, 1000);
  const cases = [['标题', '现象'], ...Array.from({ length: 5000 }, (_, i) => [`批量案例 ${i}`, `现象 ${i}`])];
  let t = Date.now();
  assert.equal((await load('case', 'commit', cases)).body.created, 5000);
  assert.ok(Date.now() - t < 5000);
  t = Date.now();
  const [hit] = await find('编号777');
  assert.ok(Date.now() - t < 1000, `用了 ${Date.now() - t} 毫秒`);
  assert.equal(hit.title, '批量手册 777'); assert.match(hit.snippet, /编号777/);
  assert.equal((await load('case', 'preview', [['标题', '现象'], ...Array.from({ length: 5001 }, (_, i) => [`${i}`, 'x'])])).status, 400);
});

test('厂商改名时，资料里的厂商一起改', async () => {
  const s = await ok('l2', 'POST', '/knowledge/sops', { ...SOP, title: '改名检查', vendors: ['改名前', '别家'] });
  const v = await ok('admin', 'POST', '/vendors', { name: '改名前' });
  await ok('admin', 'PATCH', `/vendors/${v.id}`, { name: '改名后' });
  assert.deepEqual((await ok('l2', 'GET', `/knowledge/sops/${s.id}`)).vendors, ['改名后', '别家']);
});
