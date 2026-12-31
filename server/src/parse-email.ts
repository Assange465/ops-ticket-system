import { DateTime } from 'luxon';

export interface Found { field: string; value: string; line: number }

const FIELD_LABEL: Record<string, string> = {
  sr: 'SR',
  customerNo: '客户工单号',
  title: '主题',
  deviceSn: 'SN',
  deviceModel: '型号',
  site: '机房',
  room: '包间',
  rack: '机柜',
  uPosition: 'U位',
  faultPosition: '故障部件位置',
  contact: '联系人',
  sopUrl: 'SOP 链接',
  reportedAt: '报修时间',
  description: '故障描述',
};

const LABEL_ENTRIES: [string, string[]][] = [
  ['sr', ['sr', 'sr号', 'srno', 'sr#', '厂商工单号', 'case id', 'case no', 'case number', 'ticket no', 'service request']],
  ['customerNo', ['客户工单号', 'customer ticket', 'customer ticket no', 'orderno', 'order no', 'order number']],
  ['title', ['subject', '主题', '邮件主题', '标题']],
  ['deviceSn', ['sn', 's/n', '序列号', '设备sn', 'serial number', '主机sn', 'device sn', 'host sn']],
  ['deviceModel', ['型号', 'model', '设备型号', '机型', 'server model']],
  ['site', ['机房', '机房信息', '机房名称', 'dc', 'idc', 'site', 'data center', 'datacenter']],
  ['room', ['包间', '房间', 'room', '机房包间', '模块间']],
  ['rack', ['机柜', '机架', '机架位', '机架位/location', 'rack', 'cabinet', 'location']],
  ['uPosition', ['u位', 'u position', 'u槽', 'u']],
  ['faultPosition', ['故障部件位置', '槽位', 'slot', '故障位置', '部件位置']],
  ['contact', ['联系人', 'contact', '现场联系人', '机房联系人']],
  ['sopUrl', ['sop', 'sop链接', 'sop地址', 'sop url', 'sop link']],
  ['reportedAt', ['报修时间', 'reported time', 'created', 'created time', 'created at', '报修日期', '提交时间']],
  ['description', ['故障描述', 'issue description', 'operation', 'failure', '故障详情', '问题描述', 'description']],
];

const BOUNDARY_LABELS = new Set([
  'from', 'to', 'cc', 'bcc', 'date', 'sent',
  '发件人', '收件人', '抄送', '密送', '日期', '发送时间', '时间',
  'priority', '优先级', '备注', 'note', 'remark',
]);

const LABEL_MAP = new Map<string, string>();
for (const [field, names] of LABEL_ENTRIES) {
  for (const name of names) LABEL_MAP.set(normalizeLabelKey(name), field);
}

function normalizeLabelKey(raw: string): string {
  // 线性遍历，避免复杂正则
  let s = raw.trim().toLowerCase();
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\u00a0' || ch === '\u3000') {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.trim();
}

function lookupLabel(raw: string): { kind: 'field'; field: string } | { kind: 'boundary' } | null {
  if (!raw || raw.length > 48) return null;
  const key = normalizeLabelKey(raw);
  if (!key) return null;
  const field = LABEL_MAP.get(key);
  if (field) return { kind: 'field', field };
  if (BOUNDARY_LABELS.has(key)) return { kind: 'boundary' };
  return null;
}

/** 线性扫描去除行首的邮件引用符 > 及空格，无回溯风险 */
function stripQuotePrefix(line: string): string {
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === '>' || ch === ' ' || ch === '\t' || ch === '\u00a0' || ch === '\u3000') {
      i++;
    } else {
      break;
    }
  }
  return line.slice(i);
}

function isSeparatorLine(s: string): boolean {
  const t = s.trim();
  if (t.length < 3) return false;
  let count = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '-' || c === '_' || c === '=') count++;
    else if (c !== ' ') return false;
  }
  return count >= 3;
}

function isReplyHeaderLine(s: string): boolean {
  const t = s.trim();
  if (t.length < 8 || t.length > 300) return false;
  const lower = t.toLowerCase();
  if (lower.startsWith('on ') && lower.endsWith('wrote:')) return true;
  if (t.startsWith('在 ') && (t.endsWith('写道：') || t.endsWith('写道:'))) return true;
  if (lower.startsWith('---') && lower.includes('original message')) return true;
  if (t.includes('原始邮件') && t.startsWith('---')) return true;
  return false;
}

const TITLE_PREFIXES = ['re:', 're：', 'fw:', 'fw：', 'fwd:', 'fwd：', '回复:', '回复：', '转发:', '转发：', '答复:', '答复：'];

function cleanTitle(raw: string): string {
  let s = raw.trim();
  let changed = true;
  while (changed && s.length > 0) {
    changed = false;
    const lower = s.toLowerCase();
    for (const p of TITLE_PREFIXES) {
      if (lower.startsWith(p)) {
        s = s.slice(p.length).trim();
        changed = true;
        break;
      }
    }
  }
  return s;
}

/** 从一段文本里提取第一个合法的 http/https 链接，忽略 javascript:、data: 等 */
function extractHttpUrl(raw: string): string | null {
  const lower = raw.toLowerCase();
  let start = -1;
  let idx = 0;
  while (idx < raw.length) {
    const h1 = lower.indexOf('https://', idx);
    const h2 = lower.indexOf('http://', idx);
    if (h1 === -1 && h2 === -1) break;
    if (h1 !== -1 && (h2 === -1 || h1 < h2)) start = h1;
    else start = h2;

    let end = start;
    while (end < raw.length) {
      const c = raw[end];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '<' || c === '>' || c === '"' || c === "'" || c === ')' || c === '）' || c === ']' || c === '】' || c === ',' || c === '，' || c === ';' || c === '；') {
        break;
      }
      end++;
    }
    const candidate = raw.slice(start, end);
    try {
      const u = new URL(candidate);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return candidate;
      }
    } catch {
      // 忽略无效链接，继续扫描
    }
    idx = end + 1;
  }
  return null;
}

function parseReportedTime(raw: string, timezone: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  // ISO 时间（含偏移量或 Z）
  const iso = DateTime.fromISO(s, { zone: timezone });
  if (iso.isValid && (s.includes('T') || s.includes('t') || s.includes('Z') || s.includes('+') || (s.length >= 10 && s[4] === '-'))) {
    return iso.setZone(timezone).toISO();
  }

  // YYYY-MM-DD HH:mm(:ss)?、YYYY/M/D H:mm(:ss)?、YYYY年M月D日 HH:mm(:ss)?
  const m = /^(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const dt = DateTime.fromObject(
      {
        year: Number(m[1]),
        month: Number(m[2]),
        day: Number(m[3]),
        hour: m[4] !== undefined ? Number(m[4]) : 0,
        minute: m[5] !== undefined ? Number(m[5]) : 0,
        second: m[6] !== undefined ? Number(m[6]) : 0,
      },
      { zone: timezone },
    );
    if (dt.isValid && dt.year >= 2000 && dt.year < 2100) return dt.toISO();
    return null;
  }

  // RFC 2822（英文邮件常见）
  const rfc = DateTime.fromRFC2822(s, { zone: timezone });
  if (rfc.isValid && rfc.year >= 2000 && rfc.year < 2100) return rfc.setZone(timezone).toISO();

  // 常见英文月名日期，例如 Dec 31, 2026 14:30 或 31 Dec 2026 14:30
  for (const fmt of ['MMM d, yyyy HH:mm', 'MMM d, yyyy H:mm', 'MMM d, yyyy HH:mm:ss', 'd MMM yyyy HH:mm', 'd MMM yyyy HH:mm:ss']) {
    const dt = DateTime.fromFormat(s, fmt, { zone: timezone, locale: 'en' });
    if (dt.isValid && dt.year >= 2000 && dt.year < 2100) return dt.toISO();
  }

  return null;
}

type ParsedPair =
  | { kind: 'field'; field: string; value: string }
  | { kind: 'boundary' };

function parseTableCells(cells: string[]): ParsedPair[] {
  const cleaned = cells.map((c) => c.trim());
  while (cleaned.length && cleaned[0] === '') cleaned.shift();
  while (cleaned.length && cleaned[cleaned.length - 1] === '') cleaned.pop();
  if (cleaned.length < 2) return [];

  const out: ParsedPair[] = [];
  if (cleaned.length % 2 === 0) {
    let anyField = false;
    let allKnown = true;
    for (let i = 0; i < cleaned.length; i += 2) {
      const hit = lookupLabel(cleaned[i]);
      if (!hit) { allKnown = false; break; }
      if (hit.kind === 'field') anyField = true;
    }
    if (allKnown && anyField) {
      for (let i = 0; i < cleaned.length; i += 2) {
        const hit = lookupLabel(cleaned[i])!;
        if (hit.kind === 'field') out.push({ kind: 'field', field: hit.field, value: cleaned[i + 1] });
        else out.push({ kind: 'boundary' });
      }
      return out;
    }
  }

  // 两栏形式：第一格是标签，剩余拼回值
  const first = lookupLabel(cleaned[0]);
  if (first) {
    if (first.kind === 'field') {
      out.push({ kind: 'field', field: first.field, value: cleaned.slice(1).join(' | ').trim() });
    } else {
      out.push({ kind: 'boundary' });
    }
  }
  return out;
}

/** 尝试按冒号、制表符、竖线解析单行 */
function parseLinePairs(raw: string): ParsedPair[] {
  const line = raw.trim();
  if (!line) return [];

  // 1. 制表符（从 Excel/表格复制）
  if (line.includes('\t')) {
    const pairs = parseTableCells(line.split('\t'));
    if (pairs.length) return pairs;
  }

  // 2. 竖线分隔
  if (line.includes('|')) {
    const pairs = parseTableCells(line.split('|'));
    if (pairs.length) return pairs;
  }

  // 3. 半角或全角冒号分隔（只取第一个冒号，避免 URL 或时间里的冒号干扰）
  const idxAscii = line.indexOf(':');
  const idxFull = line.indexOf('：');
  let colonIdx = -1;
  if (idxAscii !== -1 && idxFull !== -1) colonIdx = Math.min(idxAscii, idxFull);
  else colonIdx = Math.max(idxAscii, idxFull);

  if (colonIdx > 0 && colonIdx <= 48) {
    const labelPart = line.slice(0, colonIdx);
    const valuePart = line.slice(colonIdx + 1).trim();
    const hit = lookupLabel(labelPart);
    if (hit) {
      if (hit.kind === 'field') return [{ kind: 'field', field: hit.field, value: valuePart }];
      return [{ kind: 'boundary' }];
    }
  }

  return [];
}

/** 检查两行横向表格：第 i 行全部是标签（>=2 列），第 i+1 行是对应的值 */
function tryHorizontalTabTable(line1: string, line2: string | undefined): ParsedPair[] | null {
  if (!line2 || !line1.includes('\t') || !line2.includes('\t')) return null;
  const headers = line1.split('\t').map((s) => s.trim());
  const values = line2.split('\t').map((s) => s.trim());
  if (headers.length < 2 || values.length < headers.length) return null;

  let fieldCount = 0;
  const mapped: ({ kind: 'field'; field: string } | { kind: 'boundary' } | null)[] = [];
  for (const h of headers) {
    if (!h) { mapped.push(null); continue; }
    const hit = lookupLabel(h);
    if (!hit) return null;
    if (hit.kind === 'field') fieldCount++;
    mapped.push(hit);
  }
  if (fieldCount < 2) return null;

  const out: ParsedPair[] = [];
  for (let i = 0; i < mapped.length; i++) {
    const m = mapped[i];
    if (!m) continue;
    if (m.kind === 'field') out.push({ kind: 'field', field: m.field, value: values[i] ?? '' });
    else out.push({ kind: 'boundary' });
  }
  return out;
}

export function parseEmail(text: string, timezone: string): { fields: Found[]; warnings: string[] } {
  const warnings: string[] = [];
  const rawLines = text.split(/\r?\n/);
  const lines = rawLines.map((l) => stripQuotePrefix(l));

  // 记录每个字段出现过的所有值，保持首次（最上面）出现的值
  const firstFound = new Map<string, Found>();
  const seenValues = new Map<string, Set<string>>();
  const recordField = (field: string, value: string, lineNo: number) => {
    const trimmed = value.trim();
    if (!trimmed) return;

    let finalValue = trimmed;
    if (field === 'title') {
      finalValue = cleanTitle(trimmed);
      if (!finalValue) return;
    } else if (field === 'sopUrl') {
      const url = extractHttpUrl(trimmed);
      if (!url) {
        warnings.push(`第 ${lineNo} 行 SOP 链接不是有效的 http/https 地址，已忽略`);
        return;
      }
      finalValue = url;
    } else if (field === 'reportedAt') {
      const parsed = parseReportedTime(trimmed, timezone);
      if (!parsed) {
        warnings.push(`第 ${lineNo} 行报修时间无法识别：${trimmed.slice(0, 40)}`);
        return;
      }
      finalValue = parsed;
    }

    const dedupKey = field === 'description' ? finalValue : finalValue.toLowerCase();
    let set = seenValues.get(field);
    if (!set) {
      set = new Set<string>();
      seenValues.set(field, set);
    }
    set.add(dedupKey);
    if (!firstFound.has(field)) {
      firstFound.set(field, { field, value: finalValue, line: lineNo });
    }
  };

  let inDesc = false;
  let descLine = 0;
  let descParts: string[] = [];
  const flushDesc = () => {
    if (!inDesc) return;
    while (descParts.length && descParts[descParts.length - 1].trim() === '') descParts.pop();
    const val = descParts.join('\n').trim();
    if (val) recordField('description', val, descLine);
    inDesc = false;
    descLine = 0;
    descParts = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const stripped = lines[i];
    const trimmed = stripped.trim();

    // 优先检查两行横向制表符表格
    const horiz = tryHorizontalTabTable(stripped, lines[i + 1]);
    if (horiz) {
      flushDesc();
      for (const item of horiz) {
        if (item.kind === 'field') recordField(item.field, item.value, lineNo + 1);
      }
      i++;
      continue;
    }

    const pairs = parseLinePairs(stripped);
    if (pairs.length > 0) {
      flushDesc();
      for (const item of pairs) {
        if (item.kind === 'boundary') continue;
        if (item.field === 'description') {
          inDesc = true;
          descLine = lineNo;
          descParts = item.value ? [item.value] : [];
        } else {
          recordField(item.field, item.value, lineNo);
        }
      }
      continue;
    }

    if (inDesc) {
      if (isSeparatorLine(trimmed) || isReplyHeaderLine(trimmed)) {
        flushDesc();
        continue;
      }
      if (trimmed === '') {
        // 空行后面如果紧接着新标签或分隔线，就结束故障描述
        let nextIdx = i + 1;
        while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx++;
        if (
          nextIdx >= lines.length ||
          isSeparatorLine(lines[nextIdx].trim()) ||
          isReplyHeaderLine(lines[nextIdx].trim()) ||
          parseLinePairs(lines[nextIdx]).length > 0 ||
          tryHorizontalTabTable(lines[nextIdx], lines[nextIdx + 1]) !== null
        ) {
          flushDesc();
          continue;
        }
        descParts.push('');
      } else {
        descParts.push(trimmed);
      }
    }
  }
  flushDesc();

  // 如果没有明确的 SOP 标签，但识别出了其他带标签字段，则兜底提取正文中的首个 http/https 链接
  if (!firstFound.has('sopUrl') && firstFound.size > 0) {
    for (let i = 0; i < lines.length; i++) {
      const url = extractHttpUrl(lines[i]);
      if (url) {
        firstFound.set('sopUrl', { field: 'sopUrl', value: url, line: i + 1 });
        break;
      }
    }
  }

  for (const [field, set] of seenValues.entries()) {
    if (set.size > 1) {
      const label = FIELD_LABEL[field] ?? field;
      warnings.push(`${label} 出现了 ${set.size} 个不同的值，取了最上面的`);
    }
  }

  const order = [
    'sr', 'customerNo', 'title', 'site', 'room', 'rack', 'uPosition',
    'deviceSn', 'deviceModel', 'faultPosition', 'contact', 'reportedAt', 'sopUrl', 'description',
  ];
  const fields: Found[] = [];
  for (const key of order) {
    const f = firstFound.get(key);
    if (f) fields.push(f);
  }
  return { fields, warnings };
}
