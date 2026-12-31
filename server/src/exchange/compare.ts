import { DateTime } from 'luxon';
import { config } from '../config.ts';
import { many, pool } from '../db.ts';
import { slaStateSql } from '../sla.ts';
import { normalizeSr } from '../tickets.ts';
import { formatCsvRow } from './csv.ts';
import type { DateOrder } from './time.ts';
import { parseImportFile, type ImportColumnKey, type ParsedRow } from './parse.ts';

export type CompareDiffField =
  | 'reportedAt'
  | 'slaDueAt'
  | 'closedAt'
  | 'repairStatus'
  | 'visitCount'
  | 'project'
  | 'site';

export const COMPARE_FIELD_LABELS: Record<CompareDiffField, string> = {
  reportedAt: '报修时间',
  slaDueAt: 'SLA 截止时间',
  closedAt: '结单时间',
  repairStatus: '维修状态',
  visitCount: '上门次数',
  project: '项目',
  site: '机房',
};

export interface CompareDiffItem {
  sr: string;
  ticketId: number;
  number: string;
  field: CompareDiffField;
  fieldLabel: string;
  fileValue: string;
  systemValue: string;
}

export interface CompareSlaSummary {
  met: number;
  missed: number;
  overdue: number;
  exempt: number;
  none: number;
  rate: number | null;
}

export interface CompareResult {
  sheet: string | null;
  fileSrCount: number;
  matchedCount: number;
  dateRange: { from: string | null; to: string | null };
  onlyInFile: string[];
  onlyInSystem: { id: number; number: string; sr: string; reportedAt: string }[];
  diffs: CompareDiffItem[];
  fileSla: CompareSlaSummary;
  systemSla: CompareSlaSummary;
}

const earliest = (dates: (Date | null)[]): Date | null => {
  let min: Date | null = null;
  for (const d of dates) if (d && (!min || d.getTime() < min.getTime())) min = d;
  return min;
};

const latest = (dates: (Date | null)[]): Date | null => {
  let max: Date | null = null;
  for (const d of dates) if (d && (!max || d.getTime() > max.getTime())) max = d;
  return max;
};

const firstNonEmpty = (vals: string[]): string => {
  for (const v of vals) {
    const t = v.trim();
    if (t) return t;
  }
  return '';
};

const compareTime = (a: Date | null, b: Date | null): number => {
  if (a && b) return a.getTime() - b.getTime();
  if (a) return -1;
  if (b) return 1;
  return 0;
};

const hasVisitData = (r: ParsedRow): boolean =>
  !!(r.scheduledAt || r.engineer || r.arrivedAt || r.leftAt || r.findings || r.actionTaken || r.nextPlan);

const toMinute = (d: Date | string | null | undefined): number | null => {
  if (!d) return null;
  const ms = d instanceof Date ? d.getTime() : Date.parse(d);
  if (Number.isNaN(ms)) return null;
  return Math.round(ms / 60_000);
};

const fmtMin = (d: Date | string | null | undefined, tz: string): string => {
  if (!d) return '';
  const dt = d instanceof Date ? DateTime.fromJSDate(d, { zone: tz }) : DateTime.fromISO(d, { zone: tz });
  return dt.isValid ? dt.toFormat('yyyy-MM-dd HH:mm') : '';
};

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const calcRate = (met: number, missed: number, overdue: number): number | null => {
  const denom = met + missed + overdue;
  return denom > 0 ? round3(met / denom) : null;
};

function canonicalFileStatus(raw: string): 'cancelled' | 'closed' | 'resolved' | 'open' {
  const s = raw.trim();
  if (s === '工单取消') return 'cancelled';
  if (s === '确认结单') return 'closed';
  if (s === '维修完成') return 'resolved';
  return 'open';
}

function canonicalSystemStatus(row: { cancelledAt: Date | null; closedAt: Date | null; closeRequestedAt: Date | null }): 'cancelled' | 'closed' | 'resolved' | 'open' {
  if (row.cancelledAt) return 'cancelled';
  if (row.closedAt) return 'closed';
  if (row.closeRequestedAt) return 'resolved';
  return 'open';
}

const STATUS_DISPLAY: Record<'cancelled' | 'closed' | 'resolved' | 'open', string> = {
  cancelled: '工单取消',
  closed: '确认结单',
  resolved: '维修完成',
  open: '处理中',
};

export async function compareImport(
  buf: Buffer,
  opts: { sheet?: string; mapping?: Record<string, ImportColumnKey | null>; dateOrder?: DateOrder } = {},
): Promise<CompareResult> {
  const tz = config.timezone;
  const parsed = await parseImportFile(buf, tz, { sheet: opts.sheet, mapping: opts.mapping, dateOrder: opts.dateOrder, requireSr: true });

  const groups = new Map<string, { sr: string; rows: ParsedRow[] }>();
  for (const row of parsed.rows) {
    const srNorm = normalizeSr(row.sr);
    if (!srNorm) continue;
    const key = srNorm.toUpperCase();
    const g = groups.get(key);
    if (g) g.rows.push(row);
    else groups.set(key, { sr: srNorm, rows: [row] });
  }

  const allKeys = [...groups.keys()];
  const now = new Date();

  interface SysTicket {
    id: number;
    number: string;
    sr: string;
    reportedAt: Date;
    slaDueAt: Date | null;
    closedAt: Date | null;
    closeRequestedAt: Date | null;
    cancelledAt: Date | null;
    imported: boolean;
    projectName: string;
    siteName: string;
    visitCount: number;
    slaState: string;
    slaSource: string;
  }

  const matchedRows = allKeys.length
    ? await many<SysTicket>(
        pool,
        `select t.id, t.number, t.sr, t.reported_at, t.sla_due_at, t.closed_at, t.close_requested_at, t.cancelled_at,
                t.imported, t.sla_source, p.name as project_name, s.name as site_name,
                (select count(*)::int from visits v where v.ticket_id = t.id and v.status <> 'cancelled') as visit_count,
                ${slaStateSql} as sla_state
         from tickets t
         join projects p on p.id = t.project_id
         join sites s on s.id = t.site_id
         where upper(t.sr) = any($1::text[])
         order by (t.cancelled_at is not null), t.id desc`,
        [allKeys],
      )
    : [];

  // 同一 SR 优先取未取消的工单
  const sysBySr = new Map<string, SysTicket>();
  for (const r of matchedRows) {
    const key = normalizeSr(r.sr).toUpperCase();
    if (!sysBySr.has(key)) sysBySr.set(key, r);
  }

  const onlyInFile: string[] = [];
  const diffs: CompareDiffItem[] = [];
  const fileSla: CompareSlaSummary = { met: 0, missed: 0, overdue: 0, exempt: 0, none: 0, rate: null };
  const sysSla: CompareSlaSummary = { met: 0, missed: 0, overdue: 0, exempt: 0, none: 0, rate: null };

  let minReported: Date | null = null;
  let maxReported: Date | null = null;
  let matchedCount = 0;

  for (const [key, group] of groups.entries()) {
    const sorted = [...group.rows].sort(
      (a, b) => compareTime(a.arrivedAt, b.arrivedAt) || compareTime(a.scheduledAt, b.scheduledAt) || a.row - b.row,
    );
    const last = sorted[sorted.length - 1];
    const reportedAt = earliest(sorted.map((r) => r.reportedAt));
    const slaDueAt = earliest(sorted.map((r) => r.slaDueAt));
    const rawClosedAt = latest(sorted.map((r) => r.closedAt));
    const latestLeftAt = latest(sorted.map((r) => r.leftAt));
    const fileStatus = canonicalFileStatus(last.repairStatus);
    const closedAt = fileStatus === 'closed' ? (rawClosedAt ?? latestLeftAt) : rawClosedAt;
    const ended = fileStatus === 'closed' || fileStatus === 'cancelled';
    const projectName = firstNonEmpty(sorted.map((r) => r.project));
    const siteName = firstNonEmpty(sorted.map((r) => r.site));
    const visitCount = (sorted.length > 1 || sorted.some(hasVisitData))
      // 工单已结束但没去成的预约不算上门，和导入时一致
      ? sorted.filter((r) => !ended || r.leftAt || r.arrivedAt || (fileStatus === 'closed' && (r.engineer || r.findings || r.actionTaken))).length
      : 0;
    const slaExempt = sorted.some((r) => r.slaExempt);

    if (reportedAt) {
      if (!minReported || reportedAt.getTime() < minReported.getTime()) minReported = reportedAt;
      if (!maxReported || reportedAt.getTime() > maxReported.getTime()) maxReported = reportedAt;
    }

    // 文件侧 SLA 达成率（同一 SR 取最早截止时间和最晚结单时间；排除已取消）
    if (fileStatus !== 'cancelled') {
      if (!slaDueAt) fileSla.none++;
      else if (slaExempt) fileSla.exempt++;
      else if (closedAt) {
        if (closedAt.getTime() <= slaDueAt.getTime()) fileSla.met++;
        else fileSla.missed++;
      } else if (now.getTime() > slaDueAt.getTime()) {
        fileSla.overdue++;
      }
      // 还没到期的不计入达成率
    }

    const sys = sysBySr.get(key);
    if (!sys) {
      onlyInFile.push(group.sr);
      continue;
    }

    matchedCount++;
    if (!sys.cancelledAt) {
      if (sys.slaState === 'met') sysSla.met++;
      else if (sys.slaState === 'missed') sysSla.missed++;
      else if (sys.slaState === 'overdue') sysSla.overdue++;
      else if (sys.slaState === 'exempt') sysSla.exempt++;
      else if (sys.slaState === 'none') sysSla.none++;
    }

    const pushDiff = (field: CompareDiffField, fileValue: string, systemValue: string) => {
      diffs.push({
        sr: group.sr,
        ticketId: sys.id,
        number: sys.number,
        field,
        fieldLabel: COMPARE_FIELD_LABELS[field],
        fileValue,
        systemValue,
      });
    };

    if (toMinute(reportedAt) !== toMinute(sys.reportedAt)) {
      pushDiff('reportedAt', fmtMin(reportedAt, tz), fmtMin(sys.reportedAt, tz));
    }
    // 文件里没填、系统按规则算出来的，不算差异
    if (toMinute(slaDueAt) !== toMinute(sys.slaDueAt) && (slaDueAt || sys.slaSource === 'none')) {
      pushDiff('slaDueAt', fmtMin(slaDueAt, tz), fmtMin(sys.slaDueAt, tz));
    }
    // 没有结单的工单里填了结单时间，导入时不采用，也不算差异
    const fileClosedAt = fileStatus === 'closed' ? closedAt : null;
    if (toMinute(fileClosedAt) !== toMinute(sys.closedAt)) {
      pushDiff('closedAt', fmtMin(fileClosedAt, tz), fmtMin(sys.closedAt, tz));
    }
    const sysStatus = canonicalSystemStatus(sys);
    if (fileStatus !== sysStatus) {
      pushDiff('repairStatus', STATUS_DISPLAY[fileStatus], STATUS_DISPLAY[sysStatus]);
    }
    if (visitCount !== sys.visitCount) {
      pushDiff('visitCount', String(visitCount), String(sys.visitCount));
    }
    if (projectName.toLowerCase() !== sys.projectName.trim().toLowerCase()) {
      pushDiff('project', projectName, sys.projectName);
    }
    if (siteName.toLowerCase() !== sys.siteName.trim().toLowerCase()) {
      pushDiff('site', siteName, sys.siteName);
    }
  }

  let onlyInSystem: CompareResult['onlyInSystem'] = [];
  if (minReported && maxReported) {
    const sysRange = await many<{ id: number; number: string; sr: string; reportedAt: Date; slaState: string }>(
      pool,
      `select t.id, t.number, t.sr, t.reported_at, ${slaStateSql} as sla_state
       from tickets t
       where t.imported = true
         and t.cancelled_at is null
         and t.reported_at >= $1
         and t.reported_at <= $2
       order by t.reported_at, t.id`,
      [minReported, maxReported],
    );
    const extras = sysRange.filter((r) => !groups.has(normalizeSr(r.sr).toUpperCase()));
    for (const r of extras) {
      if (r.slaState === 'met') sysSla.met++;
      else if (r.slaState === 'missed') sysSla.missed++;
      else if (r.slaState === 'overdue') sysSla.overdue++;
      else if (r.slaState === 'exempt') sysSla.exempt++;
      else if (r.slaState === 'none') sysSla.none++;
    }
    onlyInSystem = extras.map((r) => ({ id: r.id, number: r.number, sr: r.sr, reportedAt: r.reportedAt.toISOString() }));
  }

  fileSla.rate = calcRate(fileSla.met, fileSla.missed, fileSla.overdue);
  sysSla.rate = calcRate(sysSla.met, sysSla.missed, sysSla.overdue);

  return {
    sheet: parsed.sheet,
    fileSrCount: groups.size,
    matchedCount,
    dateRange: {
      from: minReported ? minReported.toISOString() : null,
      to: maxReported ? maxReported.toISOString() : null,
    },
    onlyInFile,
    onlyInSystem,
    diffs,
    fileSla,
    systemSla: sysSla,
  };
}

export function formatCompareCsv(result: CompareResult): string {
  const lines = ['\uFEFF' + formatCsvRow(['差异类型', '厂商工单号', '系统单号', '字段', '文件值', '系统值'])];
  for (const sr of result.onlyInFile) {
    lines.push(formatCsvRow(['只在文件里有', sr, '', '', '', '']));
  }
  for (const item of result.onlyInSystem) {
    lines.push(formatCsvRow(['只在系统里有', item.sr, item.number, '报修时间', '', fmtMin(item.reportedAt, config.timezone)]));
  }
  for (const d of result.diffs) {
    lines.push(formatCsvRow(['字段不一致', d.sr, d.number, d.fieldLabel, d.fileValue, d.systemValue]));
  }
  return lines.join('');
}
