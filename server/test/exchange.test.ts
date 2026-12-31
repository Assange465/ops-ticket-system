import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { DateTime } from 'luxon';
import {
  decodeCsvBuffer,
  escapeFormula,
  formatCsvCell,
  parseCsvText,
  readTableBuffer,
  unescapeFormula,
} from '../src/exchange/csv.ts';
import { normalizeHeader, parseImportFile } from '../src/exchange/parse.ts';
import { parseImportTime } from '../src/exchange/time.ts';

// ---------- 测试辅助：生成最小的真实 .xlsx 文件（无额外依赖） ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(files: { name: string; content: string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.content, 'utf8');
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    locals.push(local, comp);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centrals.push(central);
    offset += local.length + comp.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

const xmlEscape = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const colLetter = (idx: number): string => {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
};

type XlsxCell = string | number | { dateSerial: number };

function buildXlsx(rows: XlsxCell[][]): Buffer {
  const sheetRows = rows
    .map((cells, rIdx) => {
      const rNum = rIdx + 1;
      const cellXml = cells
        .map((c, cIdx) => {
          const ref = `${colLetter(cIdx)}${rNum}`;
          if (typeof c === 'object' && 'dateSerial' in c) {
            return `<c r="${ref}" s="1"><v>${c.dateSerial}</v></c>`;
          }
          if (typeof c === 'number') {
            return `<c r="${ref}"><v>${c}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(c)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rNum}">${cellXml}</row>`;
    })
    .join('');

  return makeZip([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts>
  <cellXfs count="2">
    <xf numFmtId="0" applyNumberFormat="0"/>
    <xf numFmtId="164" applyNumberFormat="1"/>
  </cellXfs>
</styleSheet>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetRows}</sheetData>
</worksheet>`,
    },
  ]);
}

function makeMultipart(buf: Buffer, filename = 'data.bin', fieldname = 'file') {
  const b = 'xxOPSBOUNDARYxx';
  const payload = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${fieldname}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${b}--\r\n`),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}

// ---------- 纯单元测试（无需数据库） ----------

describe('解析、编码、时间与公式防注入单元测试', () => {
  test('UTF-8 BOM、UTF-16LE BOM、GBK 编码自动识别', () => {
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('SR,机房\nSR-1,示例', 'utf8')]);
    assert.equal(decodeCsvBuffer(utf8Bom), 'SR,机房\nSR-1,示例');

    const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('SR,机房\nSR-1,示例', 'utf16le')]);
    assert.equal(decodeCsvBuffer(utf16Le), 'SR,机房\nSR-1,示例');

    // GBK 编码字节："厂商" = B3 A7 C9 CC，"机房" = BB FA B7 BF
    const gbk = Buffer.from([0xb3, 0xa7, 0xc9, 0xcc, 0x2c, 0xbb, 0xfa, 0xb7, 0xbf, 0x0a, 0x53, 0x52, 0x2d, 0x31, 0x2c, 0x41]);
    assert.equal(decodeCsvBuffer(gbk), '厂商,机房\nSR-1,A');
  });

  test('RFC 4180 CSV 引号、转义双引号、引号内逗号与换行并保留行号', () => {
    const csv = 'SR,描述\r\nSR-1,"第一行,含逗号\n第二行""带引号"""\r\nSR-2,普通\r\n';
    const rows = parseCsvText(csv);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].rowNumber, 1);
    assert.equal(rows[1].rowNumber, 2);
    assert.equal(rows[1].cells[1], '第一行,含逗号\n第二行"带引号"');
    assert.equal(rows[2].rowNumber, 4);
  });

  test('真实 xlsx 解析与 Excel 时间 00:15 不会变成 00:14', async () => {
    // 2026-06-01 00:15:00 的 Excel 1900 序列号（故意减 1 毫秒模拟浮点精度误差）
    const serialExact = 46174 + 15 / (24 * 60);
    const serialTinyLow = serialExact - 0.00001; // 约早 0.86 秒，未四舍五入到分钟时会变成 00:14:59
    const xlsx = buildXlsx([
      ['SR', '项目', '机房', '报修时间', '备注2'],
      ['SR-DEMO-XLSX-1', '示例项目', '示例机房一', { dateSerial: serialTinyLow }, '额外列'],
    ]);
    // 即使扩展名写成 .csv，按内容依然识别为 xlsx
    const parsed = await parseImportFile(xlsx, 'Asia/Shanghai');
    assert.equal(parsed.format, 'xlsx');
    assert.deepEqual(parsed.unknownColumns, ['备注2']);
    assert.equal(parsed.rows.length, 1);
    const dt = DateTime.fromJSDate(parsed.rows[0].reportedAt!, { zone: 'Asia/Shanghai' });
    assert.equal(dt.toFormat('yyyy-MM-dd HH:mm'), '2026-06-01 00:15');
  });

  test('日期校验：不存在的日期、歧义日期与无歧义日期', () => {
    const rBad = parseImportTime('2026-02-30 10:00', 'Asia/Shanghai');
    assert.equal(rBad.ok, false);
    if (!rBad.ok) assert.match(rBad.message, /日期不存在/);

    const rAmb = parseImportTime('12/05/2026', 'Asia/Shanghai');
    assert.equal(rAmb.ok, false);
    if (!rAmb.ok) assert.match(rAmb.message, /2026-05-12/);

    const rOk = parseImportTime('25/05/2026 08:30', 'Asia/Shanghai');
    assert.equal(rOk.ok, true);
    if (rOk.ok && rOk.value) {
      assert.equal(DateTime.fromJSDate(rOk.value, { zone: 'Asia/Shanghai' }).toFormat('yyyy-MM-dd HH:mm'), '2026-05-25 08:30');
    }

    const rCn = parseImportTime('2026年1月2日 03:04', 'Asia/Shanghai');
    assert.equal(rCn.ok, true);
    if (rCn.ok && rCn.value) {
      assert.equal(DateTime.fromJSDate(rCn.value, { zone: 'Asia/Shanghai' }).toFormat('yyyy-MM-dd HH:mm'), '2026-01-02 03:04');
    }
  });

  test('公式注入转义与导入还原', () => {
    for (const s of ['=SUM(A1)', '+1+1', '-cmd', '@foo', '\tbad', '\rbad']) {
      const escaped = escapeFormula(s);
      assert.equal(escaped[0], "'");
      assert.equal(unescapeFormula(escaped), s);
    }
    assert.equal(formatCsvCell('=1+1'), "'=1+1");
    assert.equal(escapeFormula('正常文本'), '正常文本');
    assert.equal(unescapeFormula("'普通引用"), "'普通引用");
  });

  test('表头归一化忽略空格、全角半角与括号内容', () => {
    assert.equal(normalizeHeader('厂商工单号（必填）'), '厂商工单号');
    assert.equal(normalizeHeader('ＳＲ (Vendor Case)'), 'sr');
    assert.equal(normalizeHeader('机架位 / Location'), '机架位/location');
  });

  test('超过 20000 行和伪装二进制文件返回 400 错误', async () => {
    const tooMany = 'SR\n' + 'SR-1\n'.repeat(20_001);
    await assert.rejects(
      () => readTableBuffer(Buffer.from(tooMany, 'utf8')),
      (err: any) => err.status === 400 && /20000/.test(err.message),
    );

    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    await assert.rejects(
      () => readTableBuffer(png),
      (err: any) => err.status === 400,
    );
  });
});

// ---------- 接口集成测试（需要 PostgreSQL ops_test） ----------

describe('导入导出接口集成测试', () => {
  let h: typeof import('./helper.ts');

  before(async () => {
    h = await import('./helper.ts');
    await h.setup();
  });
  after(async () => {
    await h.teardown();
  });

  const postImport = (as: string, query: string, buf: Buffer, filename = 'import.csv') => {
    const { payload, headers } = makeMultipart(buf, filename);
    return h.call(as, 'POST', `/import?${query}`, payload, headers);
  };

  test('权限控制：无导入权限返回 403', async () => {
    const csv = Buffer.from('SR,项目,机房,厂商,国家,报修时间\nSR-PERM-1,示例项目,示例机房一,示例厂商,新加坡,2025-12-01 09:00', 'utf8');
    assert.equal((await postImport('l1a', 'mode=preview', csv)).status, 403);
    assert.equal((await postImport('l2', 'mode=preview', csv)).status, 403);
    assert.equal((await postImport('keeper', 'mode=preview', csv)).status, 403);
  });

  test('多行同 SR 合并、GBK/UTF-8、重复导入全部跳过与状态提醒', async () => {
    const csv = [
      '厂商工单号,工单所属维保项目,机房信息,设备厂商,国家地区,报修时间,SLA截止时间,维修状态,故障类型,Operation,响应工程师,进场时间,离场时间,结单时间,填写超时原因,超时豁免,备件SN,备件PN,备注2',
      // SR-DEMO-M1 第 2 次上门（故意排在前面，检验排序）
      'SR-DEMO-M1,新示例项目,新示例机房,示例厂商甲,新加坡,2025-12-01 10:00,2025-12-02 18:00,确认结单,硬盘故障、电源故障,更换硬盘,外部工程师乙,2025-12-02 10:00,2025-12-02 12:00,,无备件,否,SN-PART-1,PN-PART-1,x',
      // SR-DEMO-M1 第 1 次上门（报修时间更早、SLA 更早）
      'SR-DEMO-M1,新示例项目,新示例机房,示例厂商甲,新加坡,2025-12-01 09:00,2025-12-02 12:00,未完成,硬盘故障,初次排查,测试l1a,2025-12-01 14:00,2025-12-01 15:00,,,,,x',
      // SR-DEMO-M2 豁免
      'SR-DEMO-M2,示例项目,示例机房一,示例厂商,新加坡,2025-12-03 09:00,,维修完成,内存故障,测试豁免,,,,,,,,是,',
    ].join('\n');
    const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv, 'utf8')]);

    // 预览不写库
    const prevRes = await postImport('tam', 'mode=preview', buf);
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.body.rows, 3);
    assert.equal(prevRes.body.tickets, 2);
    assert.equal(prevRes.body.visits, 2);
    assert.deepEqual(prevRes.body.newProjects, ['新示例项目']);
    assert.deepEqual(prevRes.body.newSites, ['新示例机房']);
    assert.deepEqual(prevRes.body.unknownColumns, ['备注2']);
    assert.equal(prevRes.body.warnings.length, 1); // 确认结单缺结单时间，用离场时间代替
    assert.equal((await h.pool.query('select count(*)::int n from tickets')).rows[0].n, 0);

    // 正式提交
    const commitRes = await postImport('tam', 'mode=commit', buf);
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.body.created, 2);

    const t1 = (await h.pool.query(`select * from tickets where sr = 'SR-DEMO-M1'`)).rows[0];
    assert.equal(t1.imported, true);
    assert.equal(t1.status, 'closed');
    assert.equal(t1.overtime_category, '其他');
    const visits = (await h.pool.query(`select * from visits where ticket_id = $1 order by seq`, [t1.id])).rows;
    assert.equal(visits.length, 2);
    assert.equal(visits[0].engineer_id, h.ids.l1a);
    assert.equal(visits[0].result, 'revisit');
    assert.equal(visits[1].external_people, '外部工程师乙');
    assert.equal(visits[1].result, 'fixed');
    assert.equal(visits[1].review_status, 'approved');
    const audit = (await h.pool.query(`select * from audit_log where ticket_id = $1`, [t1.id])).rows;
    assert.equal(audit[0].action, '导入');

    // 重复导入：全部跳过
    const dupRes = await postImport('tam', 'mode=commit', buf);
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.created, 0);
    assert.equal(dupRes.body.skipped.length, 2);
  });

  test('错误行：未传 skipErrors=1 返回 400，传 skipErrors=1 仅跳过出错 SR', async () => {
    const csv = [
      'SR,项目,机房,报修时间,维修状态',
      'SR-ERR-BAD,示例项目,示例机房一,2025-02-30 10:00,未完成',
      'SR-ERR-AMB,示例项目,示例机房一,12/05/2025,未完成',
      'SR-ERR-OK,示例项目,示例机房一,2025-05-12 10:00,未完成',
    ].join('\n');
    const buf = Buffer.from(csv, 'utf8');

    const fail = await postImport('tam', 'mode=commit', buf);
    assert.equal(fail.status, 400);
    assert.equal(fail.body.details.errors.length >= 2, true);

    const partial = await postImport('tam', 'mode=commit&skipErrors=1', buf);
    assert.equal(partial.status, 200);
    assert.equal(partial.body.created, 1);
  });

  test('导出后再导入到空库：工单数与上门数一致，且包含公式防注入和一线可见范围', async () => {
    // 导出（包含公式注入字段）
    await h.newTicket({
      sr: 'SR-EXP-FORMULA',
      title: '公式测试',
      description: '=SUM(A1:A2)',
      reportedAt: new Date('2025-12-01T08:00:00+08:00'),
    });
    const expAll = await h.call('tam', 'GET', '/export');
    assert.equal(expAll.status, 200);
    assert.match(String(expAll.body), /^﻿厂商工单号,/);
    assert.match(String(expAll.body), /'=SUM\(A1:A2\)/);

    // 一线只能导出派给自己的工单
    const expL1 = await h.call('l1a', 'GET', '/export');
    assert.equal(expL1.status, 200);
    assert.equal(String(expL1.body).includes('SR-EXP-FORMULA'), false);

    const ticketCountBefore = (await h.pool.query('select count(*)::int n from tickets')).rows[0].n;
    const visitCountBefore = (await h.pool.query(`select count(*)::int n from visits where status <> 'cancelled'`)).rows[0].n;
    const csvBuf = Buffer.from(String(expAll.body), 'utf8');

    // 清空工单、上门、备件后重新导入
    await h.pool.query('truncate audit_log, comments, notifications, attachments, closures, parts, visits, tickets restart identity cascade');
    const reimport = await postImport('tam', 'mode=commit', csvBuf, 'export.csv');
    assert.equal(reimport.status, 200);
    assert.equal(reimport.body.created, ticketCountBefore);
    const visitCountAfter = (await h.pool.query('select count(*)::int n from visits')).rows[0].n;
    assert.equal(visitCountAfter, visitCountBefore);
    const formulaRow = (await h.pool.query(`select description from tickets where sr = 'SR-EXP-FORMULA'`)).rows[0];
    assert.equal(formulaRow.description, '=SUM(A1:A2)');
  });

  const HEAD = 'SR,项目,机房,报修时间,SLA截止时间,维修状态,现场工程师,预约上门时间,进场时间,离场时间,结单时间';
  const clear = () => h.pool.query('truncate audit_log, comments, notifications, attachments, closures, parts, visits, tickets restart identity cascade');

  test('导入前就超时的历史工单不再发超时提醒', async () => {
    await clear();
    const res = await postImport('tam', 'mode=commit', Buffer.from(`${HEAD}\nSR-OLD-1,示例项目,示例机房一,2025-01-01 09:00,2025-01-02 18:00,未完成,,,,,`));
    assert.equal(res.body.created, 1);
    const { checkSla } = await import('../src/jobs.ts');
    assert.equal(await checkSla(), 0);
  });

  test('已结束的工单不留下未完成的上门，结单早于报修要报错', async () => {
    await clear();
    const res = await postImport('tam', 'mode=commit&skipErrors=1', Buffer.from([HEAD,
      'SR-END-1,示例项目,示例机房一,2025-01-01 09:00,,确认结单,测试l1a,2025-01-01 10:00,2025-01-01 11:00,,2025-01-01 12:00',
      'SR-END-2,示例项目,示例机房一,2025-01-01 09:00,,确认结单,测试l1a,2025-01-01 10:00,,,2025-01-01 12:00',
      'SR-END-3,示例项目,示例机房一,2025-01-01 09:00,,工单取消,,2025-01-01 10:00,,,',
      'SR-END-4,示例项目,示例机房一,2025-01-05 09:00,,确认结单,,,,,2025-01-01 12:00',
    ].join('\n')));
    assert.equal(res.body.created, 3);
    assert.equal(res.body.failed, 1);
    assert.match(res.body.errors[0].message, /早于报修时间/);
    const rows = (await h.pool.query('select t.sr, v.status from tickets t join visits v on v.ticket_id = t.id order by t.sr')).rows;
    assert.deepEqual(rows.map((r) => `${r.sr} ${r.status}`), ['SR-END-1 finished', 'SR-END-2 finished', 'SR-END-3 cancelled']);
  });

  test('多个备件导出再导入，数量和状态不变', async () => {
    await clear();
    await h.newTicket({ sr: 'SR-PARTS-1', parts: [{ name: '硬盘', pn: 'PN-DEMO-A', qty: 1, deliverTo: 'warehouse' }, { name: '电源', pn: 'PN-DEMO-B', qty: 1, deliverTo: 'warehouse' }] });
    const csv = String((await h.call('tam', 'GET', '/export')).body);
    assert.match(csv, /PN-DEMO-A；PN-DEMO-B/);
    await clear();
    assert.equal((await postImport('tam', 'mode=commit', Buffer.from(csv))).body.created, 1);
    const parts = (await h.pool.query('select pn, sn, status from parts order by id')).rows;
    assert.deepEqual(parts, [{ pn: 'PN-DEMO-A', sn: null, status: 'requested' }, { pn: 'PN-DEMO-B', sn: null, status: 'requested' }]);
  });

  test('两个人同时导入同一个文件：不重复建单，也不报服务器错误', async () => {
    await clear();
    const buf = Buffer.from(HEAD + '\n' + Array.from({ length: 50 }, (_, i) => `SR-RACE-${i},示例项目,示例机房一,2025-01-01 09:00,,,,,,,`).join('\n'));
    const res = await Promise.all([postImport('tam', 'mode=commit', buf), postImport('tam', 'mode=commit', buf)]);
    for (const r of res) assert.ok(r.status === 200 || r.status === 409, `状态码 ${r.status}`);
    assert.equal((await h.pool.query('select count(*)::int n from tickets')).rows[0].n, 50);
    const numbers = (await h.pool.query('select count(distinct number)::int n from tickets')).rows[0].n;
    assert.equal(numbers, 50);
  });

  test('事务原子性：中途出错时一行都不写入', async () => {
    await h.pool.query('truncate audit_log, comments, notifications, attachments, closures, parts, visits, tickets restart identity cascade');
    await h.pool.query(`
      create or replace function fail_second_ticket() returns trigger language plpgsql as $$
      begin
        if new.sr = 'SR-TX-2' then raise exception 'boom'; end if;
        return new;
      end $$;
      create trigger trg_fail_second before insert on tickets for each row execute function fail_second_ticket();
    `);
    try {
      const csv = [
        'SR,项目,机房,厂商,国家,报修时间',
        'SR-TX-1,事务新项目,事务新机房,示例厂商,新加坡,2025-12-01 09:00',
        'SR-TX-2,事务新项目,事务新机房,示例厂商,新加坡,2025-12-01 10:00',
      ].join('\n');
      const res = await postImport('tam', 'mode=commit', Buffer.from(csv, 'utf8'));
      assert.equal(res.status, 500);
      assert.equal((await h.pool.query('select count(*)::int n from tickets')).rows[0].n, 0);
      assert.equal((await h.pool.query(`select count(*)::int n from projects where name = '事务新项目'`)).rows[0].n, 0);
      assert.equal((await h.pool.query(`select count(*)::int n from sites where name = '事务新机房'`)).rows[0].n, 0);
    } finally {
      await h.pool.query('drop trigger if exists trg_fail_second on tickets; drop function if exists fail_second_ticket();');
    }
  });
});
