import readXlsxFile from 'read-excel-file/node';
import { badRequest } from '../errors.ts';
import { checkZip } from '../knowledge/zip.ts';

export const MAX_IMPORT_ROWS = 20_000;

export type RawCell = string | number | boolean | Date | null | undefined;
export interface RawTableRow {
  /** 表格中的 1-based 行号（表头通常在第 1 行） */
  rowNumber: number;
  cells: RawCell[];
}

export interface SheetInfo {
  name: string;
  rows: number;
}

export interface TableReadResult {
  format: 'xlsx' | 'csv';
  rows: RawTableRow[];
  sheets: SheetInfo[];
  sheet: string | null;
}

export const escapeFormula = (s: string): string =>
  /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;

export const unescapeFormula = (s: string): string =>
  /^'(?=[=+\-@\t\r])/.test(s) ? s.slice(1) : s;

export function formatCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const safe = escapeFormula(String(value));
  if (/[",\r\n]/.test(safe)) return `"${safe.replaceAll('"', '""')}"`;
  return safe;
}

export const formatCsvRow = (cells: unknown[]): string =>
  cells.map(formatCsvCell).join(',') + '\r\n';

const isZipMagic = (buf: Buffer): boolean =>
  buf.length >= 4 &&
  buf[0] === 0x50 &&
  buf[1] === 0x4b &&
  ((buf[2] === 0x03 && buf[3] === 0x04) ||
    (buf[2] === 0x05 && buf[3] === 0x06) ||
    (buf[2] === 0x07 && buf[3] === 0x08));

const isRejectedBinary = (buf: Buffer): boolean => {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return true; // PNG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-') return true; // PDF
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from('7f454c46', 'hex'))) return true; // ELF
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true; // MZ/EXE
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === 'GIF8') return true; // GIF
  return false;
};

function detectUtf16NoBom(buf: Buffer): 'utf-16le' | 'utf-16be' | null {
  const sampleLen = Math.min(buf.length, 200);
  if (sampleLen < 4 || sampleLen % 2 !== 0) return null;
  let evenZero = 0;
  let oddZero = 0;
  const pairs = sampleLen / 2;
  for (let i = 0; i < sampleLen; i += 2) {
    if (buf[i] === 0) evenZero++;
    if (buf[i + 1] === 0) oddZero++;
  }
  if (oddZero / pairs > 0.6 && evenZero / pairs < 0.1) return 'utf-16le';
  if (evenZero / pairs > 0.6 && oddZero / pairs < 0.1) return 'utf-16be';
  return null;
}

export function decodeCsvBuffer(buf: Buffer): string {
  if (buf.length === 0) throw badRequest('文件内容为空');
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buf.subarray(3));
  }
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  // 无 BOM 的 UTF-16
  const utf16 = detectUtf16NoBom(buf);
  if (utf16) {
    return new TextDecoder(utf16).decode(buf);
  }
  // 含有较多 NUL 字节说明不是文本 CSV
  const checkLen = Math.min(buf.length, 1024);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) throw badRequest('只支持 .xlsx 和 CSV 文件，无法识别该文件内容');
  }
  // 严格尝试 UTF-8，失败则按 GBK 解码
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('gbk').decode(buf);
  }
}

/** 手写 RFC 4180 CSV 解析器：支持引号、双引号转义、引号内逗号与换行，保留 1-based 行号 */
export function parseCsvText(text: string): RawTableRow[] {
  const rows: RawTableRow[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let lineNo = 1;
  let rowStartLine = 1;
  let afterQuote = false;

  const pushRow = () => {
    row.push(field);
    field = '';
    afterQuote = false;
    if (row.some((c) => c.trim() !== '')) {
      rows.push({ rowNumber: rowStartLine, cells: row });
    }
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        if (ch === '\r') {
          if (text[i + 1] === '\n') {
            field += '\n';
            i++;
          } else {
            field += '\n';
          }
          lineNo++;
        } else {
          field += ch;
          if (ch === '\n') lineNo++;
        }
      }
      continue;
    }

    if (ch === '"' && field === '' && !afterQuote) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      afterQuote = false;
    } else if (ch === '\r') {
      pushRow();
      if (text[i + 1] === '\n') i++;
      lineNo++;
      rowStartLine = lineNo;
    } else if (ch === '\n') {
      pushRow();
      lineNo++;
      rowStartLine = lineNo;
    } else {
      field += ch;
    }
  }

  if (field !== '' || row.length > 0 || afterQuote) {
    pushRow();
  }
  return rows;
}

function extractNonEmptyRows(sheetData: RawCell[][]): RawTableRow[] {
  const rows: RawTableRow[] = [];
  for (let i = 0; i < sheetData.length; i++) {
    const cells = sheetData[i] ?? [];
    const nonEmpty = cells.some((c) => c !== null && c !== undefined && String(c).trim() !== '');
    if (!nonEmpty) continue;
    rows.push({ rowNumber: i + 1, cells });
  }
  return rows;
}

/** 按文件内容判断是 xlsx 还是 csv（不看扩展名），支持多工作表选择，并限制数据行最多 20000 行 */
export async function readTableBuffer(buf: Buffer, sheetName?: string): Promise<TableReadResult> {
  if (buf.length === 0) throw badRequest('文件内容为空');
  if (isRejectedBinary(buf)) throw badRequest('只支持 .xlsx 和 CSV 文件，无法识别该文件内容');

  if (isZipMagic(buf)) {
    let allSheets: { sheet: string; data: RawCell[][] }[];
    await checkZip(buf);
    try {
      allSheets = await readXlsxFile(buf);
    } catch {
      throw badRequest('无法读取 Excel 文件，请确认是有效的 .xlsx 文件');
    }
    if (!allSheets.length) throw badRequest('Excel 文件里没有工作表');
    const sheets: SheetInfo[] = allSheets.map((s) => {
      const nonEmpty = s.data.reduce((n, cells) => (
        (cells ?? []).some((c) => c !== null && c !== undefined && String(c).trim() !== '') ? n + 1 : n
      ), 0);
      return { name: s.sheet, rows: Math.max(0, nonEmpty - 1) };
    });
    const selected = sheetName !== undefined && sheetName !== ''
      ? allSheets.find((s) => s.sheet === sheetName)
      : allSheets[0];
    if (!selected) {
      throw badRequest(`工作表「${sheetName}」不存在`);
    }
    const rows = extractNonEmptyRows(selected.data);
    if (rows.length - 1 > MAX_IMPORT_ROWS) {
      throw badRequest(`最多支持 ${MAX_IMPORT_ROWS} 行数据`);
    }
    return { format: 'xlsx', rows, sheets, sheet: selected.sheet };
  }

  const text = decodeCsvBuffer(buf);
  const rows = parseCsvText(text);
  if (rows.length - 1 > MAX_IMPORT_ROWS) {
    throw badRequest(`最多支持 ${MAX_IMPORT_ROWS} 行数据`);
  }
  return { format: 'csv', rows, sheets: [], sheet: null };
}
