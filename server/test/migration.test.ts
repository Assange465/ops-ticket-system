import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import pg from 'pg';
import { call, ids, insert, ok, pool, setup, teardown } from './helper.ts';

before(setup);
after(teardown);

// ---------- 无依赖生成多工作表 .xlsx ----------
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
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, comp);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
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

function buildMultiSheetXlsx(sheets: { name: string; rows: string[][] }[]): Buffer {
  const sheetEntries = sheets.map((s, idx) => {
    const sheetRows = s.rows.map((cells, rIdx) => {
      const rNum = rIdx + 1;
      const cellXml = cells
        .map((c, cIdx) => `<c r="${colLetter(cIdx)}${rNum}" t="inlineStr"><is><t>${xmlEscape(c)}</t></is></c>`)
        .join('');
      return `<row r="${rNum}">${cellXml}</row>`;
    }).join('');
    return {
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
    };
  });

  const overrides = sheets
    .map((_, idx) => `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('');
  const wbSheets = sheets
    .map((s, idx) => `<sheet name="${xmlEscape(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`)
    .join('');
  const wbRels = sheets
    .map((_, idx) => `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`)
    .join('');

  return makeZip([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${wbSheets}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels}</Relationships>`,
    },
    ...sheetEntries,
  ]);
}

function makeMultipart(
  buf: Buffer,
  opts?: { filename?: string; options?: unknown; optionsAfterFile?: boolean },
) {
  const b = 'xxMIGBOUNDARYxx';
  const parts: Buffer[] = [];
  const optionsPart = opts?.options !== undefined
    ? Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="options"\r\n\r\n${JSON.stringify(opts.options)}\r\n`)
    : null;
  const filePart = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${opts?.filename ?? 'test.csv'}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    buf,
    Buffer.from('\r\n'),
  ]);

  if (optionsPart && !opts?.optionsAfterFile) parts.push(optionsPart);
  parts.push(filePart);
  if (optionsPart && opts?.optionsAfterFile) parts.push(optionsPart);
  parts.push(Buffer.from(`--${b}--\r\n`));

  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${b}` },
  };
}

const postImport = (as: string, query: string, buf: Buffer, opts?: { filename?: string; options?: unknown; optionsAfterFile?: boolean }) => {
  const { payload, headers } = makeMultipart(buf, opts);
  return call(as, 'POST', `/import?${query}`, payload, headers);
};

const postCompare = (as: string, query: string, buf: Buffer, opts?: { filename?: string; options?: unknown; optionsAfterFile?: boolean }) => {
  const { payload, headers } = makeMultipart(buf, opts);
  return call(as, 'POST', `/import/compare${query ? `?${query}` : ''}`, payload, headers);
};

const clearTickets = () =>
  pool.query('truncate audit_log, comments, notifications, attachments, closures, parts, visits, tickets, import_batches restart identity cascade');

test('权限控制：无导入权限返回 403', async () => {
  const csv = Buffer.from('SR,项目,机房,报修时间\nSR-M-PERM,示例项目,示例机房一,2025-12-01 09:00', 'utf8');
  for (const who of ['l1a', 'l2', 'keeper']) {
    assert.equal((await postCompare(who, '', csv)).status, 403);
    assert.equal((await call(who, 'GET', '/import/batches')).status, 403);
    assert.equal((await call(who, 'GET', '/import/templates')).status, 403);
    assert.equal((await call(who, 'POST', '/import/templates', { name: '禁止', mapping: { SR: 'sr' } })).status, 403);
  }
});

test('多工作表选择、手工列映射、重复映射报错、options 顺序校验', async () => {
  await clearTickets();
  const xlsx = buildMultiSheetXlsx([
    { name: '说明页', rows: [['说明'], ['这不是工单数据']] },
    {
      name: '工单明细',
      rows: [
        ['外部编号', '所属项目名', '所在机房名', '下单时刻', '备注列'],
        ['SR-SH-1', '示例项目', '示例机房一', '2025-12-01 09:00', '测试值1'],
        ['SR-SH-2', '示例项目', '示例机房一', '2025-12-02 10:00', '测试值2'],
      ],
    },
  ]);

  // 预览第 1 个表：返回 sheets，hasSr = false，不直接报错
  const p1 = await postImport('tam', 'mode=preview', xlsx, { filename: 'multi.xlsx' });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.hasSr, false);
  assert.deepEqual(p1.body.sheets, [{ name: '说明页', rows: 1 }, { name: '工单明细', rows: 2 }]);

  // 选第 2 个表预览：返回列和前 3 个非空值
  const mapping = {
    '外部编号': 'sr',
    '所属项目名': 'project',
    '所在机房名': 'site',
    '下单时刻': 'reportedAt',
  };
  const p2 = await postImport('tam', 'mode=preview', xlsx, { filename: 'multi.xlsx', options: { sheet: '工单明细', mapping } });
  assert.equal(p2.status, 200);
  assert.equal(p2.body.hasSr, true);
  assert.equal(p2.body.sheet, '工单明细');
  assert.equal(p2.body.tickets, 2);
  const colSample = p2.body.columns.find((c: any) => c.header === '备注列');
  assert.deepEqual(colSample.samples, ['测试值1', '测试值2']);

  // 提交第 2 个表
  const c2 = await postImport('tam', 'mode=commit', xlsx, { filename: 'multi.xlsx', options: { sheet: '工单明细', mapping } });
  assert.equal(c2.status, 200);
  assert.equal(c2.body.created, 2);

  // 两列映射到同一字段：返回 400
  const dup = await postImport('tam', 'mode=preview', xlsx, {
    filename: 'multi.xlsx',
    options: { sheet: '工单明细', mapping: { '外部编号': 'sr', '备注列': 'sr' } },
  });
  assert.equal(dup.status, 400);

  // options 排在 file 后面：返回 400
  const badOrder = await postImport('tam', 'mode=preview', xlsx, {
    filename: 'multi.xlsx',
    options: { sheet: '工单明细' },
    optionsAfterFile: true,
  });
  assert.equal(badOrder.status, 400);
  assert.match(badOrder.body.message, /排在 file 前面/);

  // options 多余字段：返回 400
  const extraField = await postImport('tam', 'mode=preview', xlsx, {
    filename: 'multi.xlsx',
    options: { sheet: '工单明细', extra: 1 },
  });
  assert.equal(extraField.status, 400);
});

test('列对应模板保存、使用、缺列提醒和删除', async () => {
  const tpl = await ok('tam', 'POST', '/import/templates', {
    name: '旧系统导出模板',
    mapping: { '单号列': 'sr', '项目列': 'project', '机房列': 'site', '报修列': 'reportedAt', '可选缺列': 'rack' },
  });
  const list = await ok('tam', 'GET', '/import/templates');
  assert.ok(list.rows.some((r: any) => r.id === tpl.id && r.name === '旧系统导出模板'));

  // 重复字段保存模板报错
  assert.equal((await call('tam', 'POST', '/import/templates', {
    name: '坏模板',
    mapping: { A: 'sr', B: 'sr' },
  })).status, 400);

  // 缺列提醒
  const csv = Buffer.from('单号列,项目列,机房列,报修列\nSR-TPL-1,示例项目,示例机房一,2025-12-01 09:00', 'utf8');
  const prev = await postImport('tam', 'mode=preview', csv, { options: { mapping: tpl.mapping } });
  assert.equal(prev.status, 200);
  assert.equal(prev.body.tickets, 1);
  assert.deepEqual(prev.body.missingMappedColumns, ['可选缺列']);

  await ok('tam', 'DELETE', `/import/templates/${tpl.id}`);
});

test('并行更新四种情况、空单元格不清值、上门变少跳过、审计日志、重复导入提醒、pg_notify', async () => {
  await clearTickets();
  const HEAD = 'SR,项目,机房,报修时间,SLA截止时间,维修状态,故障描述,机架位,预约上门时间,响应工程师,进场时间,离场时间,结单时间';

  // 1. 非导入工单
  const manual = await ok('tam', 'POST', '/tickets', {
    sr: 'SR-UPD-MANUAL',
    projectId: ids.project,
    siteId: ids.freeSite,
    description: '手工工单',
    reportedAt: '2025-12-01T01:00:00Z',
  });

  // 初始导入 3 张工单（均带 2 次或 1 次上门）
  const initCsv = Buffer.from([
    HEAD,
    'SR-UPD-MOD,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,初始描述,R10,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,',
    'SR-UPD-SAME,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,不变描述,R11,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,',
    'SR-UPD-CHG,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,旧描述,R12,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,',
    'SR-UPD-FEWER,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,两次上门,R13,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,',
    'SR-UPD-FEWER,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,两次上门,R13,2025-12-01 14:00,测试l1b,2025-12-01 15:00,2025-12-01 16:00,',
  ].join('\n'), 'utf8');
  const initRes = await postImport('tam', 'mode=commit', initCsv, { filename: 'init.csv' });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.created, 4);

  // 在新系统里修改 SR-UPD-MOD
  const modRow = (await pool.query(`select id, version from tickets where sr = 'SR-UPD-MOD'`)).rows[0];
  await ok('tam', 'PATCH', `/tickets/${modRow.id}`, { version: modRow.version, patch: { description: '新系统已改' } });

  // 准备监听 pg_notify
  const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await listener.connect();
  const notifiedIds: number[] = [];
  await listener.query('listen ops');
  listener.on('notification', (msg) => {
    try {
      const payload = JSON.parse(msg.payload ?? '{}');
      if (payload.type === 'ticket' && payload.id) notifiedIds.push(payload.id);
    } catch { /* ignore */ }
  });

  // 构造更新文件：
  // - SR-UPD-MANUAL：非导入 -> skipped
  // - SR-UPD-MOD：新系统已改 -> modified
  // - SR-UPD-SAME：内容相同 -> unchanged
  // - SR-UPD-CHG：更新描述与结单时间，机架位留空（不能清掉 R12！）-> updated
  // - SR-UPD-FEWER：只剩 1 次上门（少于系统 2 次）-> modified，不删上门
  const updateCsv = Buffer.from([
    HEAD,
    'SR-UPD-MANUAL,示例项目,示例机房一,2025-12-01 09:00,,确认结单,不应覆盖,R99,,,,,2025-12-02 10:00',
    'SR-UPD-MOD,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,确认结单,不应覆盖,R10,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,2025-12-02 10:00',
    'SR-UPD-SAME,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,不变描述,R11,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,',
    'SR-UPD-CHG,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,确认结单,新描述,,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,2025-12-02 10:00',
    'SR-UPD-FEWER,示例项目,示例机房一,2025-12-01 09:00,2025-12-02 18:00,未完成,两次上门,R13,2025-12-01 10:00,测试l1a,2025-12-01 11:00,2025-12-01 12:00,',
  ].join('\n'), 'utf8');

  try {
    const prev = await postImport('tam', 'mode=preview', updateCsv, { filename: 'update.csv', options: { update: true } });
    assert.equal(prev.status, 200);
    assert.deepEqual(prev.body.skipped.map((x: any) => x.sr), ['SR-UPD-MANUAL']);
    assert.deepEqual(prev.body.unchanged.map((x: any) => x.sr), ['SR-UPD-SAME']);
    assert.equal(prev.body.modified.length, 2);
    assert.deepEqual(prev.body.updated.map((x: any) => x.sr), ['SR-UPD-CHG']);
    assert.ok(prev.body.updated[0].changes.some((c: any) => c.field === 'description' && c.from === '旧描述' && c.to === '新描述'));
    assert.ok(prev.body.updated[0].changes.some((c: any) => c.field === 'status' && c.to === 'closed'));

    const commit = await postImport('tam', 'mode=commit', updateCsv, { filename: 'update.csv', options: { update: true } });
    assert.equal(commit.status, 200);
    assert.equal(commit.body.updated.length, 1);

    const chg = (await pool.query(`select * from tickets where sr = 'SR-UPD-CHG'`)).rows[0];
    assert.equal(chg.description, '新描述');
    assert.equal(chg.rack, 'R12'); // 空单元格没有清掉已有值
    assert.equal(chg.status, 'closed');
    assert.equal(chg.version, 2);
    assert.equal(chg.imported_version, 2);
    assert.equal(chg.import_batch_id, commit.body.batchId);

    // 审计日志
    const audit = (await pool.query(`select action, ticket_version, changes from audit_log where ticket_id = $1 order by id desc limit 1`, [chg.id])).rows[0];
    assert.equal(audit.action, '导入更新');
    assert.equal(audit.ticket_version, 2);
    assert.ok(audit.changes.length > 0);

    // 通知
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(notifiedIds.includes(chg.id), '应发出 pg_notify ticket 更新通知');

    // 上门变少的工单未更新且没有删除任何上门
    const fewerId = (await pool.query(`select id from tickets where sr = 'SR-UPD-FEWER'`)).rows[0].id;
    assert.equal((await pool.query('select count(*)::int n from visits where ticket_id = $1', [fewerId])).rows[0].n, 2);

    // 非导入工单未被改动
    assert.equal((await pool.query('select description from tickets where id = $1', [manual.id])).rows[0].description, '手工工单');

    // 再次导入同一文件：上次更新过的变为 unchanged，且返回 previousBatches 提醒
    const replay = await postImport('tam', 'mode=preview', updateCsv, { filename: 'update.csv', options: { update: true } });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.updated.length, 0);
    assert.ok(replay.body.unchanged.some((x: any) => x.sr === 'SR-UPD-CHG'));
    assert.ok(replay.body.previousBatches.length >= 1);
  } finally {
    await listener.end();
  }

  // 验证导入记录接口
  const batches = await ok('tam', 'GET', '/import/batches');
  assert.equal(batches.rows.length, 2);
  assert.equal(batches.rows[0].filename, 'update.csv');
  assert.equal(batches.rows[0].updatedCount, 1);
});

test('并发编辑期间更新不丢数据', async () => {
  await clearTickets();
  const csv1 = Buffer.from('SR,项目,机房,报修时间,故障描述\nSR-CONC-1,示例项目,示例机房一,2025-12-01 09:00,初始', 'utf8');
  await postImport('tam', 'mode=commit', csv1);
  const row = (await pool.query(`select id, version from tickets where sr = 'SR-CONC-1'`)).rows[0];

  const csv2 = Buffer.from('SR,项目,机房,报修时间,故障描述\nSR-CONC-1,示例项目,示例机房一,2025-12-01 09:00,导入覆盖', 'utf8');
  await Promise.all([
    ok('tam', 'PATCH', `/tickets/${row.id}`, { version: row.version, patch: { description: '人工并发修改' } }),
    postImport('tam', 'mode=commit', csv2, { options: { update: true } }),
  ]);

  const afterRow = (await pool.query(`select title, description, version, imported_version from tickets where id = $1`, [row.id])).rows[0];
  assert.equal(afterRow.description, '人工并发修改');
  // 若人工编辑先提交，导入必须检测到版本变更而不覆盖描述；若导入先提交，人工编辑依然保留 title
  assert.ok(afterRow.version >= 2);
});

test('失败时整批回滚，也不留导入记录', async () => {
  await clearTickets();
  await pool.query(`
    create or replace function fail_batch_ticket() returns trigger language plpgsql as $$
    begin
      if new.sr = 'SR-RB-2' then raise exception 'boom'; end if;
      return new;
    end $$;
    create trigger trg_fail_batch before insert on tickets for each row execute function fail_batch_ticket();
  `);
  try {
    const csv = Buffer.from([
      'SR,项目,机房,报修时间',
      'SR-RB-1,示例项目,示例机房一,2025-12-01 09:00',
      'SR-RB-2,示例项目,示例机房一,2025-12-01 10:00',
    ].join('\n'), 'utf8');
    const res = await postImport('tam', 'mode=commit', csv, { filename: 'rollback.csv' });
    assert.equal(res.status, 500);
    assert.equal((await pool.query('select count(*)::int n from tickets')).rows[0].n, 0);
    assert.equal((await pool.query('select count(*)::int n from import_batches')).rows[0].n, 0);
  } finally {
    await pool.query('drop trigger if exists trg_fail_batch on tickets; drop function if exists fail_batch_ticket();');
  }
});

test('新旧核对：找出每种差异、相同数据零差异、CSV 下载防公式注入', async () => {
  await clearTickets();
  const otherProj = await insert<{ id: number }>(pool, 'projects', {
    code: 'CMP-P2', name: '核对项目二', vendor: '示例厂商', country: '新加坡',
  });
  const HEAD = 'SR,项目,机房,报修时间,SLA截止时间,维修状态,结单时间,进场时间,离场时间,响应工程师';
  const seedCsv = Buffer.from([
    HEAD,
    'SR-CMP-OK,示例项目,示例机房一,2025-12-05 09:00,2025-12-06 18:00,确认结单,2025-12-06 10:00,2025-12-05 11:00,2025-12-05 12:00,测试l1a',
    'SR-CMP-DIFF,示例项目,示例机房一,2025-12-05 09:00,2025-12-06 18:00,确认结单,2025-12-06 10:00,2025-12-05 11:00,2025-12-05 12:00,测试l1a',
    'SR-CMP-SYS-ONLY,示例项目,示例机房一,2025-12-06 09:00,2025-12-07 18:00,未完成,,,,',
  ].join('\n'), 'utf8');
  await postImport('tam', 'mode=commit', seedCsv);

  // 相同数据核对：零差异
  const same = await postCompare('tam', '', seedCsv);
  assert.equal(same.status, 200);
  assert.equal(same.body.onlyInFile.length, 0);
  assert.equal(same.body.onlyInSystem.length, 0);
  assert.equal(same.body.diffs.length, 0);
  assert.equal(same.body.fileSla.rate, same.body.systemSla.rate);

  // 构造涵盖全部 7 种字段差异及 onlyInFile/onlyInSystem 的核对文件（并含公式注入）
  const diffCsv = Buffer.from([
    HEAD,
    'SR-CMP-OK,示例项目,示例机房一,2025-12-05 09:00,2025-12-06 18:00,确认结单,2025-12-06 10:00,2025-12-05 11:00,2025-12-05 12:00,测试l1a',
    'SR-CMP-DIFF,核对项目二,示例机房二,2025-12-05 10:00,2025-12-06 12:00,未完成,,2025-12-05 11:00,2025-12-05 12:00,测试l1a',
    'SR-CMP-DIFF,核对项目二,示例机房二,2025-12-05 10:00,2025-12-06 12:00,未完成,,2025-12-05 14:00,2025-12-05 15:00,测试l1b',
    '=SR-CMP-FILE-ONLY,示例项目,示例机房一,2025-12-08 09:00,2025-12-09 18:00,确认结单,2025-12-09 10:00,,,',
  ].join('\n'), 'utf8');
  void otherProj;

  const cmp = await postCompare('tam', '', diffCsv);
  assert.equal(cmp.status, 200);
  assert.deepEqual(cmp.body.onlyInFile, ['=SR-CMP-FILE-ONLY']);
  assert.deepEqual(cmp.body.onlyInSystem.map((x: any) => x.sr), ['SR-CMP-SYS-ONLY']);
  const fields = new Set(cmp.body.diffs.map((d: any) => d.field));
  for (const f of ['reportedAt', 'slaDueAt', 'closedAt', 'repairStatus', 'visitCount', 'project', 'site']) {
    assert.ok(fields.has(f), `缺少差异字段：${f}`);
  }

  // 下载 CSV 防公式注入
  const csvRes = await postCompare('tam', 'format=csv', diffCsv);
  assert.equal(csvRes.status, 200);
  assert.match(String(csvRes.body), /'=SR-CMP-FILE-ONLY/);
});

test('性能：20000 行导入在 10 秒内完成，期间可以正常建单', async () => {
  await clearTickets();
  const lines = ['SR,项目,机房,报修时间,维修状态'];
  for (let i = 1; i <= 20_000; i++) {
    lines.push(`SR-PERF-${i},示例项目,示例机房一,2025-12-01 09:00,未完成`);
  }
  const buf = Buffer.from(lines.join('\n'), 'utf8');

  const t0 = performance.now();
  const [impRes, createRes] = await Promise.all([
    postImport('tam', 'mode=commit', buf, { filename: 'perf-20k.csv' }),
    ok('tam', 'POST', '/tickets', {
      sr: 'SR-CONCURRENT-NEW',
      projectId: ids.project,
      siteId: ids.freeSite,
      description: '并发建单',
      reportedAt: '2025-12-02T01:00:00Z',
    }),
  ]);
  const elapsed = performance.now() - t0;

  assert.equal(impRes.status, 200);
  assert.equal(impRes.body.created, 20_000);
  assert.ok(createRes.id);
  assert.ok(elapsed < 10_000, `2 万行导入耗时 ${elapsed.toFixed(0)}ms，超过 10000ms`);
  assert.equal((await pool.query('select count(*)::int n from tickets')).rows[0].n, 20_001);
});

const H = '厂商工单号,项目,机房,厂商,国家地区,报修时间,SLA截止时间,维修状态,预约上门时间,响应工程师,进场时间,离场时间,结单时间,备件SN,坏件SN';
const sheet = (...rows: string[]) => Buffer.from([H, ...rows].join('\n'));
const up = { options: { update: true } };

test('已取消的工单重复导入不会重复建单', async () => {
  await clearTickets();
  const buf = sheet('C-1,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,,工单取消,,,,,,,', 'C-2,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,,工单取消,,,,,2026-05-02 10:00,,');
  assert.equal((await postImport('admin', 'mode=commit', buf)).body.created, 2);
  const again = (await postImport('admin', 'mode=commit', buf)).body;
  assert.deepEqual([again.created, again.skipped.length], [0, 2]);
  const upd = (await postImport('admin', 'mode=commit', buf, up)).body;
  assert.deepEqual([upd.created, upd.unchanged.length], [0, 2]);
  const cmp = (await postCompare('admin', '', buf)).body;
  assert.deepEqual([cmp.diffs, cmp.onlyInFile, cmp.onlyInSystem], [[], [], []]);
  // 在新系统或旧系统单方面取消的，交给人处理，不另建一张
  const reopened = sheet('C-1,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,,维修中,,,,,,,');
  const m = (await postImport('admin', 'mode=commit', reopened, up)).body;
  assert.deepEqual([m.created, m.modified.length], [0, 1]);
});

test('已结单但有没去成的预约：再导入没有变化，核对零差异', async () => {
  await clearTickets();
  const buf = sheet(
    'V-1,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,2026-05-02 18:00,确认结单,2026-05-01 10:00,甲,2026-05-01 10:00,2026-05-01 12:00,2026-05-01 13:00,,',
    'V-1,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,2026-05-02 18:00,确认结单,2026-05-03 10:00,,,,2026-05-01 13:00,,',
    'V-2,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,,维修中,,,,,2026-05-01 13:00,,',
  );
  const first = (await postImport('admin', 'mode=commit', buf)).body;
  assert.ok(first.warnings.some((w: any) => w.message.includes('按未结单导入')));
  assert.equal((await postImport('admin', 'mode=preview', buf, up)).body.unchanged.length, 2);
  assert.deepEqual((await postCompare('admin', '', buf)).body.diffs, []);
});

test('更新时结单时间留空不会被离场时间顶替；旧系统退回未结单时交给人处理', async () => {
  await clearTickets();
  const row = (status: string, closed: string) => sheet(`K-1,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,2026-05-02 18:00,${status},,甲,2026-05-01 10:00,2026-05-01 12:00,${closed},,`);
  await postImport('admin', 'mode=commit', row('确认结单', '2026-05-01 15:00'));
  assert.equal((await postImport('admin', 'mode=commit', row('确认结单', ''), up)).body.unchanged.length, 1);
  const back = (await postImport('admin', 'mode=commit', row('维修中', ''), up)).body;
  assert.deepEqual([back.unchanged.length, back.modified.length], [0, 1]);
});

test('备件按序列号对应，不会把两件备件的信息混在一起', async () => {
  await clearTickets();
  const row = (at: string, sn: string, bad: string) => `P-1,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,,维修中,,甲,2026-05-0${at} 10:00,2026-05-0${at} 12:00,,${sn},${bad}`;
  await postImport('admin', 'mode=commit', sheet(row('2', '', ''), row('3', 'SN-B', 'BAD-B')));
  await postImport('admin', 'mode=commit', sheet(row('2', 'SN-A', ''), row('3', 'SN-B', 'BAD-B')), up);
  const { rows } = await pool.query('select sn, bad_sn from parts order by sn');
  assert.deepEqual(rows.map((r: any) => Object.values(r)), [['SN-A', null], ['SN-B', 'BAD-B']]);
});

test('SLA 截止时间延后时清除旧的超时提醒标记；预览里显示名称而不是编号', async () => {
  await clearTickets();
  const row = (due: string, project: string) => sheet(`S-1,${project},迁移机房,示例厂商,新加坡,2026-05-01 09:00,${due},维修中,,,,,,,`);
  await postImport('admin', 'mode=commit', row('2026-05-02 18:00', '迁移项目'));
  const next = row('2099-05-02 18:00', '迁移项目新');
  const { updated } = (await postImport('admin', 'mode=preview', next, up)).body;
  assert.deepEqual(updated[0].changes.find((c: any) => c.field === 'projectId'), { field: 'projectId', from: '迁移项目', to: '迁移项目新' });
  await postImport('admin', 'mode=commit', next, up);
  assert.equal((await pool.query('select sla_alerted from tickets')).rows[0].sla_alerted, null);
});

test('表头重复时只取第一列，模板仍然可用', async () => {
  await clearTickets();
  const buf = Buffer.from('厂商工单号,备注,备注,项目,机房,厂商,国家地区,报修时间\nD-1,客户甲,x,迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00');
  const res = await postImport('admin', 'mode=preview', buf, { options: { mapping: { 厂商工单号: 'sr', 备注: 'description' } } });
  assert.equal(res.status, 200);
  assert.equal(res.body.tickets, 1);
});

test('性能：更新 20000 张已导入的工单', async () => {
  await clearTickets();
  const rows = (note: string) => sheet(...Array.from({ length: 20000 }, (_, i) => `U-${i},迁移项目,迁移机房,示例厂商,新加坡,2026-05-01 09:00,,维修中,,${note},2026-05-02 10:00,,,,`));
  await postImport('admin', 'mode=commit', rows('甲'));
  const t0 = Date.now();
  const res = await postImport('admin', 'mode=commit', rows('乙'), up);
  assert.equal(res.body.updated.length, 20000);
  assert.ok(Date.now() - t0 < 10_000, `用时 ${Date.now() - t0} ms`);
});

// 会重建数据库，必须放在最后
test('迁移 005 回填 imported_version：升级前导入并改过的工单算 modified', async () => {
  await pool.query('drop schema public cascade; create schema public');
  const m001 = await readFile(new URL('../migrations/001_init.sql', import.meta.url), 'utf8');
  const m005 = await readFile(new URL('../migrations/005_import_batches.sql', import.meta.url), 'utf8');
  await pool.query(m001);

  const p = (await pool.query(`insert into projects (code, name, vendor, country) values ('M5P','旧项目','厂商','新加坡') returning id`)).rows[0].id;
  const s = (await pool.query(`insert into sites (code, name, country) values ('M5S','旧机房','新加坡') returning id`)).rows[0].id;
  const t1 = (await pool.query(
    `insert into tickets (number, sr, project_id, site_id, title, reported_at, status, imported, version)
     values ('WO-M5-1','SR-M5-1',$1,$2,'未改','2025-12-01T01:00:00Z','new',true,1) returning id`,
    [p, s],
  )).rows[0].id;
  const t2 = (await pool.query(
    `insert into tickets (number, sr, project_id, site_id, title, reported_at, status, imported, version)
     values ('WO-M5-2','SR-M5-2',$1,$2,'已改','2025-12-01T01:00:00Z','new',true,3) returning id`,
    [p, s],
  )).rows[0].id;
  await pool.query(`insert into audit_log (ticket_id, ticket_version, action) values ($1, 1, '导入'), ($2, 1, '导入'), ($2, 2, '编辑工单'), ($2, 3, '编辑工单')`, [t1, t2]);

  await pool.query(m005);

  const rows = (await pool.query('select id, version, imported_version from tickets order by id')).rows;
  assert.deepEqual(rows, [
    { id: t1, version: 1, imported_version: 1 },
    { id: t2, version: 3, imported_version: 1 },
  ]);
});
