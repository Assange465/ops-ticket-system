import { badRequest } from '../errors.ts';
import { readTableBuffer, unescapeFormula, type RawCell } from './csv.ts';
import { parseImportTime } from './time.ts';

export type ImportColumnKey =
  | 'sr'
  | 'customerNo'
  | 'project'
  | 'site'
  | 'vendor'
  | 'country'
  | 'reportedAt'
  | 'slaDueAt'
  | 'repairStatus'
  | 'faultTypes'
  | 'description'
  | 'deviceSn'
  | 'rack'
  | 'scheduledAt'
  | 'engineer'
  | 'arrivedAt'
  | 'leftAt'
  | 'closedAt'
  | 'findings'
  | 'actionTaken'
  | 'nextPlan'
  | 'overtimeReason'
  | 'slaExempt'
  | 'partSn'
  | 'partPn'
  | 'badSn'
  | 'badPn'
  // 导出附带列：再导入时识别以避免误报为 unknownColumns
  | 'ticketNumber'
  | 'slaState'
  | 'overtimeCategory'
  | 'tamName'
  | 'partStatus';

export interface ImportError {
  row: number;
  column: string;
  value: string;
  message: string;
}

export interface ImportWarning {
  row: number;
  column: string;
  message: string;
}

export interface ParsedRow {
  row: number;
  sr: string;
  customerNo: string;
  project: string;
  site: string;
  vendor: string;
  country: string;
  reportedAt: Date | null;
  slaDueAt: Date | null;
  repairStatus: string;
  faultTypes: string[];
  description: string;
  deviceSn: string;
  rack: string;
  scheduledAt: Date | null;
  engineer: string;
  arrivedAt: Date | null;
  leftAt: Date | null;
  closedAt: Date | null;
  findings: string;
  actionTaken: string;
  nextPlan: string;
  overtimeReason: string;
  overtimeCategory: string;
  slaExempt: boolean;
  partSn: string;
  partPn: string;
  badSn: string;
  badPn: string;
  partStatus: string;
  errors: ImportError[];
}

export const PART_LABEL: Record<string, string> = {
  requested: '待确认',
  shortage: '缺料',
  in_transit: '在途',
  arrived: '已到货',
  picked: '已取件',
  used: '已使用',
  unused: '未使用',
  cancelled: '已取消',
};

export const EXPORT_HEADERS = [
  '厂商工单号',
  'OrderNo',
  '工单所属维保项目',
  '机房信息',
  '设备厂商',
  '国家地区',
  '报修时间',
  'SLA截止时间',
  '维修状态',
  '故障类型',
  'Operation',
  '设备SN',
  '机架位/Location',
  '预约上门时间',
  '响应工程师',
  '进场时间',
  '离场时间',
  '结单时间',
  '故障详情',
  '解决方案',
  '下步计划',
  '填写超时原因',
  '超时豁免',
  '备件SN',
  '备件PN',
  '坏件SN',
  '坏件PN',
  '系统单号',
  'SLA 状态',
  '超时原因分类',
  'TAM',
  '备件状态',
] as const;

const HEADER_ALIASES: [ImportColumnKey, string[]][] = [
  ['sr', ['厂商工单号', 'SR', 'SR号']],
  ['customerNo', ['OrderNo', '客户工单号']],
  ['project', ['工单所属维保项目', '项目']],
  ['site', ['机房信息', '机房']],
  ['vendor', ['设备厂商', '厂商']],
  ['country', ['国家地区', '国家']],
  ['reportedAt', ['报修时间']],
  ['slaDueAt', ['SLA截止时间']],
  ['repairStatus', ['维修状态']],
  ['faultTypes', ['故障类型']],
  ['description', ['Operation', '故障描述', '故障描述汇总']],
  ['deviceSn', ['设备SN', 'SN']],
  ['rack', ['机架位/Location', '机架位', 'RACK']],
  ['scheduledAt', ['预约上门时间']],
  ['engineer', ['响应工程师', '现场工程师']],
  ['arrivedAt', ['进场时间']],
  ['leftAt', ['离场时间']],
  ['closedAt', ['结单时间']],
  ['findings', ['故障详情']],
  ['actionTaken', ['解决方案']],
  ['nextPlan', ['下步计划']],
  ['overtimeReason', ['填写超时原因', '超时原因']],
  ['slaExempt', ['超时豁免']],
  ['partSn', ['备件SN']],
  ['partPn', ['备件PN']],
  ['badSn', ['坏件SN']],
  ['badPn', ['坏件PN']],
  ['ticketNumber', ['系统单号']],
  ['slaState', ['SLA状态', 'SLA 状态']],
  ['overtimeCategory', ['超时原因分类']],
  ['tamName', ['TAM']],
  ['partStatus', ['备件状态']],
];

/** 全角 ASCII 转半角，去掉括号内容和所有空白并转小写 */
export function normalizeHeader(raw: string): string {
  let half = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x3000) half += ' ';
    else if (code >= 0xff01 && code <= 0xff5e) half += String.fromCharCode(code - 0xfee0);
    else half += raw[i];
  }
  // 去掉括号及其中的内容（非回溯字符扫描）
  let noParens = '';
  let depth = 0;
  for (let i = 0; i < half.length; i++) {
    const ch = half[i];
    if (ch === '(' || ch === '（') {
      depth++;
    } else if (ch === ')' || ch === '）') {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      noParens += ch;
    }
  }
  return noParens.replace(/\s+/g, '').toLowerCase();
}

const HEADER_MAP = new Map<string, ImportColumnKey>();
for (const [key, names] of HEADER_ALIASES) {
  for (const name of names) HEADER_MAP.set(normalizeHeader(name), key);
}

const cellText = (v: RawCell): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return unescapeFormula(String(v).trim());
};

const splitFaults = (raw: string): string[] => {
  if (!raw) return [];
  const items = raw
    .split(/[,，、;；]/)
    .map((x) => x.trim())
    .filter(Boolean);
  return [...new Set(items)].slice(0, 20);
};

export interface ParsedTable {
  format: 'xlsx' | 'csv';
  rows: ParsedRow[];
  unknownColumns: string[];
}

export async function parseImportFile(buf: Buffer, timezone: string): Promise<ParsedTable> {
  const { format, rows: rawRows } = await readTableBuffer(buf);
  if (rawRows.length === 0) throw badRequest('表格是空的，没有找到表头');

  const headerCells = rawRows[0].cells;
  const colIndex = new Map<ImportColumnKey, { idx: number; header: string }>();
  const unknownColumns: string[] = [];

  for (let i = 0; i < headerCells.length; i++) {
    const header = cellText(headerCells[i]);
    if (!header) continue;
    const key = HEADER_MAP.get(normalizeHeader(header));
    if (!key) {
      unknownColumns.push(header);
      continue;
    }
    if (!colIndex.has(key)) colIndex.set(key, { idx: i, header });
  }

  if (!colIndex.has('sr')) {
    throw badRequest('没有找到「厂商工单号 / SR / SR号」列，请检查表头');
  }

  const parsedRows: ParsedRow[] = [];
  for (let r = 1; r < rawRows.length; r++) {
    const rawRow = rawRows[r];
    const errors: ImportError[] = [];

    const getStr = (key: ImportColumnKey): string => {
      const col = colIndex.get(key);
      if (!col) return '';
      return cellText(rawRow.cells[col.idx]);
    };

    const getTime = (key: ImportColumnKey, fallbackLabel: string): Date | null => {
      const col = colIndex.get(key);
      if (!col) return null;
      const cell = rawRow.cells[col.idx];
      const res = parseImportTime(cell, timezone);
      if (!res.ok) {
        errors.push({
          row: rawRow.rowNumber,
          column: col.header || fallbackLabel,
          value: res.raw,
          message: res.message,
        });
        return null;
      }
      return res.value;
    };

    const reportedAt = getTime('reportedAt', '报修时间');
    const slaDueAt = getTime('slaDueAt', 'SLA截止时间');
    const scheduledAt = getTime('scheduledAt', '预约上门时间');
    const arrivedAt = getTime('arrivedAt', '进场时间');
    const leftAt = getTime('leftAt', '离场时间');
    const closedAt = getTime('closedAt', '结单时间');

    if (arrivedAt && leftAt && leftAt.getTime() < arrivedAt.getTime()) {
      errors.push({
        row: rawRow.rowNumber,
        column: colIndex.get('leftAt')?.header ?? '离场时间',
        value: cellText(rawRow.cells[colIndex.get('leftAt')!.idx]),
        message: '离场时间不能早于进场时间',
      });
    }

    parsedRows.push({
      row: rawRow.rowNumber,
      sr: getStr('sr'),
      customerNo: getStr('customerNo'),
      project: getStr('project'),
      site: getStr('site'),
      vendor: getStr('vendor'),
      country: getStr('country'),
      reportedAt,
      slaDueAt,
      repairStatus: getStr('repairStatus'),
      faultTypes: splitFaults(getStr('faultTypes')),
      description: getStr('description'),
      deviceSn: getStr('deviceSn'),
      rack: getStr('rack'),
      scheduledAt,
      engineer: getStr('engineer'),
      arrivedAt,
      leftAt,
      closedAt,
      findings: getStr('findings'),
      actionTaken: getStr('actionTaken'),
      nextPlan: getStr('nextPlan'),
      overtimeReason: getStr('overtimeReason'),
      overtimeCategory: getStr('overtimeCategory'),
      slaExempt: getStr('slaExempt') === '是',
      partSn: getStr('partSn'),
      partPn: getStr('partPn'),
      badSn: getStr('badSn'),
      badPn: getStr('badPn'),
      partStatus: getStr('partStatus'),
      errors,
    });
  }

  return { format, rows: parsedRows, unknownColumns };
}
