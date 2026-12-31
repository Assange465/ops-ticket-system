import { config } from '../config.ts';
import { insert, many, pool, toSnake, tx, type Db, type Row } from '../db.ts';
import { badRequest, conflict } from '../errors.ts';
import type { User } from '../permissions.ts';
import { OVERTIME } from '../schemas.ts';
import { nextNumbers, normalizeSr } from '../tickets.ts';
import { deriveStatus, type PartFacts, type VisitFacts } from '../workflow.ts';
import { PART_LABEL, parseImportFile, type ImportError, type ImportWarning, type ParsedRow } from './parse.ts';

interface ExistingTicket { id: number; number: string; sr: string }
interface ExistingProject { id: number; code: string; name: string }
interface ExistingSite { id: number; code: string; name: string; onsiteConfirmRequired: boolean }
interface ExistingUser { id: number; name: string }

interface PlannedVisit {
  seq: number;
  scheduledAt: Date | null;
  engineerId: number | null;
  externalPeople: string | null;
  status: VisitFacts['status'];
  arrivedAt: Date | null;
  leftAt: Date | null;
  result: 'fixed' | 'revisit' | null;
  findings: string | null;
  actionTaken: string | null;
  nextPlan: string | null;
  reviewStatus: 'approved' | null;
}

interface PlannedPart {
  name: string;
  pn: string | null;
  sn: string | null;
  badPn: string | null;
  badSn: string | null;
  qty: number;
  status: PartFacts['status'];
  deliverTo: 'warehouse';
}

interface PlannedTicket {
  sr: string;
  customerNo: string | null;
  projectName: string;
  siteName: string;
  vendor: string;
  country: string;
  title: string;
  description: string;
  faultTypes: string[];
  deviceSn: string | null;
  rack: string | null;
  reportedAt: Date;
  slaDueAt: Date | null;
  overtimeCategory: string | null;
  overtimeReason: string | null;
  slaExempt: boolean;
  exemptReason: string | null;
  completedAt: Date | null;
  closeRequestedAt: Date | null;
  closedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  visits: PlannedVisit[];
  parts: PlannedPart[];
}

export interface ImportResult {
  rows: number;
  tickets: number;
  visits: number;
  newProjects: string[];
  newSites: string[];
  skipped: { sr: string; number: string; id: number }[];
  errors: ImportError[];
  warnings: ImportWarning[];
  unknownColumns: string[];
  /** 因为有错误而整张跳过的工单数 */
  failed: number;
  created?: number;
}

const PART_STATUS = new Map(Object.entries(PART_LABEL).map(([k, v]) => [v, k as PartFacts['status']]));
const VALID_OVERTIME = new Set<string>(OVERTIME);

const earliest = (dates: (Date | null)[]): Date | null => {
  let min: Date | null = null;
  for (const d of dates) {
    if (d && (!min || d.getTime() < min.getTime())) min = d;
  }
  return min;
};

const latest = (dates: (Date | null)[]): Date | null => {
  let max: Date | null = null;
  for (const d of dates) {
    if (d && (!max || d.getTime() > max.getTime())) max = d;
  }
  return max;
};

const firstNonEmpty = (vals: string[]): string => {
  for (const v of vals) {
    const t = v.trim();
    if (t) return t;
  }
  return '';
};

const hasVisitData = (r: ParsedRow): boolean =>
  !!(r.scheduledAt || r.engineer || r.arrivedAt || r.leftAt || r.findings || r.actionTaken || r.nextPlan);

const compareTime = (a: Date | null, b: Date | null): number => {
  if (a && b) return a.getTime() - b.getTime();
  if (a) return -1;
  if (b) return 1;
  return 0;
};

function uniqueCode(name: string, used: Set<string>): string {
  const base = name.trim().slice(0, 42) || 'ITEM';
  if (!used.has(base.toLowerCase())) {
    used.add(base.toLowerCase());
    return base;
  }
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

export async function runImport(
  user: User,
  buf: Buffer,
  opts: { mode: 'preview' | 'commit'; skipErrors: boolean },
): Promise<ImportResult> {
  const parsed = await parseImportFile(buf, config.timezone);

  const [existingTickets, existingProjects, existingSites, existingUsers] = await Promise.all([
    many<ExistingTicket>(pool, 'select id, number, sr from tickets where cancelled_at is null'),
    many<ExistingProject>(pool, 'select id, code, name from projects'),
    many<ExistingSite>(pool, 'select id, code, name, onsite_confirm_required from sites'),
    many<ExistingUser>(pool, 'select id, name from users'),
  ]);

  const srMap = new Map(existingTickets.map((t) => [normalizeSr(t.sr).toUpperCase(), t]));
  const projectByName = new Map(existingProjects.map((p) => [p.name.trim().toLowerCase(), p]));
  const siteByName = new Map(existingSites.map((s) => [s.name.trim().toLowerCase(), s]));

  // 按姓名匹配账号（仅在姓名唯一时自动匹配）
  const usersByName = new Map<string, number[]>();
  for (const u of existingUsers) {
    const key = u.name.trim().toLowerCase();
    const arr = usersByName.get(key) ?? [];
    arr.push(u.id);
    usersByName.set(key, arr);
  }
  const matchUserId = (name: string): number | null => {
    const arr = usersByName.get(name.trim().toLowerCase());
    return arr && arr.length === 1 ? arr[0] : null;
  };

  const errors: ImportError[] = [];
  const warnings: ImportWarning[] = [];
  const skipped: { sr: string; number: string; id: number }[] = [];

  // 按 SR 分组
  let noSr = 0;
  const groups = new Map<string, { sr: string; rows: ParsedRow[] }>();
  for (const row of parsed.rows) {
    const srNorm = normalizeSr(row.sr);
    if (!srNorm) {
      errors.push(...row.errors);
      errors.push({ row: row.row, column: '厂商工单号', value: '', message: 'SR 不能为空' });
      noSr++;
      continue;
    }
    const key = srNorm.toUpperCase();
    const g = groups.get(key);
    if (g) g.rows.push(row);
    else groups.set(key, { sr: srNorm, rows: [row] });
  }

  const planned: PlannedTicket[] = [];
  let failed = 0;
  const newProjectSet = new Set<string>();
  const newSiteSet = new Set<string>();
  let totalVisits = 0;

  for (const [key, group] of groups.entries()) {
    const existing = srMap.get(key);
    if (existing) {
      skipped.push({ sr: group.sr, number: existing.number, id: existing.id });
      continue;
    }

    const groupErrors: ImportError[] = [];
    for (const r of group.rows) groupErrors.push(...r.errors);

    // 同一 SR 多行合并：按进场时间、预约时间、行号排序
    const sorted = [...group.rows].sort(
      (a, b) => compareTime(a.arrivedAt, b.arrivedAt) || compareTime(a.scheduledAt, b.scheduledAt) || a.row - b.row,
    );
    const first = sorted[0];
    const last = sorted[sorted.length - 1];

    const projectName = firstNonEmpty(sorted.map((r) => r.project));
    const siteName = firstNonEmpty(sorted.map((r) => r.site));
    const vendor = firstNonEmpty(sorted.map((r) => r.vendor));
    const country = firstNonEmpty(sorted.map((r) => r.country));
    const reportedAt = earliest(sorted.map((r) => r.reportedAt));
    const slaDueAt = earliest(sorted.map((r) => r.slaDueAt));
    const rawClosedAt = latest(sorted.map((r) => r.closedAt));
    const latestLeftAt = latest(sorted.map((r) => r.leftAt));

    if (!projectName) groupErrors.push({ row: first.row, column: '项目', value: '', message: '项目名称不能为空' });
    if (!siteName) groupErrors.push({ row: first.row, column: '机房', value: '', message: '机房名称不能为空' });
    if (!reportedAt) {
      const hasReportedErr = groupErrors.some((e) => e.column.includes('报修时间'));
      if (!hasReportedErr) {
        groupErrors.push({ row: first.row, column: '报修时间', value: '', message: '报修时间不能为空' });
      }
    }

    const needNewProject = projectName && !projectByName.has(projectName.toLowerCase());
    const needNewSite = siteName && !siteByName.has(siteName.toLowerCase());
    if (needNewProject && !vendor) {
      groupErrors.push({ row: first.row, column: '厂商', value: '', message: `新建项目「${projectName}」时必须填写厂商` });
    }
    if ((needNewProject || needNewSite) && !country) {
      groupErrors.push({ row: first.row, column: '国家', value: '', message: '新建项目或机房时必须填写国家' });
    }

    // 维修状态：以最后一次上门那行为准
    const statusText = last.repairStatus.trim();
    let closedAt: Date | null = null;
    let closeRequestedAt: Date | null = null;
    let completedAt: Date | null = null;
    let cancelledAt: Date | null = null;
    let cancelReason: string | null = null;

    if (statusText === '确认结单') {
      if (rawClosedAt) {
        closedAt = rawClosedAt;
      } else if (latestLeftAt) {
        closedAt = latestLeftAt;
        warnings.push({ row: last.row, column: '结单时间', message: '没有结单时间，用离场时间代替' });
      } else {
        groupErrors.push({ row: last.row, column: '结单时间', value: '', message: '确认结单必须有结单时间或离场时间' });
      }
      if (closedAt) {
        closeRequestedAt = closedAt;
        completedAt = latestLeftAt ?? closedAt;
      }
    } else if (statusText === '工单取消') {
      cancelledAt = rawClosedAt ?? latestLeftAt ?? reportedAt;
      cancelReason = '导入';
    } else if (statusText === '维修完成') {
      closeRequestedAt = latestLeftAt ?? rawClosedAt ?? reportedAt;
      completedAt = latestLeftAt ?? reportedAt;
    }

    if (closedAt && reportedAt && closedAt < reportedAt) {
      groupErrors.push({ row: last.row, column: '结单时间', value: '', message: '结单时间早于报修时间' });
    }

    if (groupErrors.length > 0) {
      errors.push(...groupErrors);
      failed++;
      continue;
    }

    if (needNewProject) newProjectSet.add(projectName);
    if (needNewSite) newSiteSet.add(siteName);

    // 上门记录：如果单行且没有任何上门字段，则不创建上门（便于 0 上门工单导出再导入后数量一致）
    const shouldCreateVisits = sorted.length > 1 || sorted.some(hasVisitData);
    const visits: PlannedVisit[] = [];
    if (shouldCreateVisits) {
      const isTicketDone = !!(closedAt || closeRequestedAt);
      for (let i = 0; i < sorted.length; i++) {
        const r = sorted[i];
        let vStatus: VisitFacts['status'] = r.leftAt ? 'finished' : r.arrivedAt ? 'in_progress' : 'planned';
        // 工单已经结束，上门就不能还挂着，否则会一直算在工程师的待办和日程里
        if (vStatus !== 'finished' && (closedAt || cancelledAt)) {
          const went = r.arrivedAt || (closedAt && (r.engineer || r.findings || r.actionTaken));
          vStatus = went ? 'finished' : 'cancelled';
          if (went) warnings.push({ row: r.row, column: '离场时间', message: '工单已结束但没有离场时间，这次上门按已完成记录' });
        }
        const matchedUid = r.engineer ? matchUserId(r.engineer) : null;
        visits.push({
          seq: i + 1,
          scheduledAt: r.scheduledAt,
          engineerId: matchedUid,
          externalPeople: r.engineer && !matchedUid ? r.engineer : null,
          status: vStatus,
          arrivedAt: r.arrivedAt,
          leftAt: r.leftAt,
          result: null,
          findings: r.findings || null,
          actionTaken: r.actionTaken || null,
          nextPlan: r.nextPlan || null,
          reviewStatus: vStatus === 'finished' ? 'approved' : null,
        });
      }
      // 最后一次已完成上门：工单已完成时为 fixed，否则 revisit；之前的都是 revisit
      const finishedIndices = visits
        .map((v, idx) => (v.status === 'finished' ? idx : -1))
        .filter((idx) => idx >= 0);
      for (let k = 0; k < finishedIndices.length; k++) {
        const idx = finishedIndices[k];
        const isLastFinished = k === finishedIndices.length - 1;
        visits[idx].result = isLastFinished && isTicketDone ? 'fixed' : 'revisit';
      }
    }

    const parts: PlannedPart[] = [];
    for (const r of sorted) {
      // 导出时一张工单的多个备件写在同一格，用全角分号隔开
      const [sns, pns, badSns, badPns, states] = [r.partSn, r.partPn, r.badSn, r.badPn, r.partStatus].map((v) => v.split('；').map((x) => x.trim()));
      const count = Math.max(sns.length, pns.length, badSns.length, badPns.length);
      for (let i = 0; i < count; i++) {
        const [sn, pn, badSn, badPn] = [sns[i], pns[i], badSns[i], badPns[i]].map((v) => v || null);
        if (sn || pn || badSn || badPn) parts.push({ name: '备件', pn, sn, badPn, badSn, qty: 1, status: PART_STATUS.get(states[i] ?? '') ?? 'used', deliverTo: 'warehouse' });
      }
    }

    const description = firstNonEmpty(sorted.map((r) => r.description));
    const faultTypes = [...new Set(sorted.flatMap((r) => r.faultTypes))].slice(0, 20);
    const titleCandidate = description.split(/\r?\n/)[0]?.trim() || faultTypes.join('、') || group.sr;
    const title = titleCandidate.slice(0, 200);
    const overtimeReason = firstNonEmpty(sorted.map((r) => r.overtimeReason));
    const overtimeCategoryRaw = firstNonEmpty(sorted.map((r) => r.overtimeCategory));
    const overtimeCategory = overtimeReason
      ? VALID_OVERTIME.has(overtimeCategoryRaw)
        ? overtimeCategoryRaw
        : '其他'
      : null;
    const slaExempt = sorted.some((r) => r.slaExempt);

    planned.push({
      sr: group.sr,
      customerNo: firstNonEmpty(sorted.map((r) => r.customerNo)) || null,
      projectName,
      siteName,
      vendor,
      country,
      title,
      description,
      faultTypes,
      deviceSn: firstNonEmpty(sorted.map((r) => r.deviceSn)) || null,
      rack: firstNonEmpty(sorted.map((r) => r.rack)) || null,
      reportedAt: reportedAt!,
      slaDueAt,
      overtimeCategory,
      overtimeReason: overtimeReason || null,
      slaExempt,
      exemptReason: slaExempt ? '导入' : null,
      completedAt,
      closeRequestedAt,
      closedAt,
      cancelledAt,
      cancelReason,
      visits,
      parts,
    });
    totalVisits += visits.length;
  }

  const preview: ImportResult = {
    rows: parsed.rows.length,
    tickets: planned.length,
    visits: totalVisits,
    newProjects: [...newProjectSet].sort(),
    newSites: [...newSiteSet].sort(),
    skipped,
    errors,
    warnings,
    unknownColumns: parsed.unknownColumns,
    failed: failed + noSr,
  };

  if (opts.mode === 'preview') return preview;

  if (errors.length > 0 && !opts.skipErrors) {
    throw badRequest('导入数据存在错误，请修正后重试，或勾选跳过出错工单', preview);
  }

  try {
    await tx((db) => writeTickets(db, user, planned, { projectByName, siteByName, existingProjects, existingSites }));
  } catch (err: any) {
    // 预览之后、写入之前，别人刚好建了同一个 SR：整批回滚，重新导入时会自动跳过它
    if (err.code === '23505' && err.constraint === 'tickets_sr_key') {
      throw conflict('duplicate_sr', '导入期间有人建了相同 SR 的工单，这次没有写入任何数据，请重新预览后再导入');
    }
    throw err;
  }
  return { ...preview, created: planned.length };
}

interface WriteContext {
  projectByName: Map<string, ExistingProject>;
  siteByName: Map<string, ExistingSite>;
  existingProjects: ExistingProject[];
  existingSites: ExistingSite[];
}

/** 整批写入，一行一条语句会让两万行导入耗时近一分钟。列名只来自代码里的常量。 */
async function insertMany(db: Db, table: 'tickets' | 'visits' | 'parts' | 'audit_log', rows: Row[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000);
    const cols = Object.keys(chunk[0]).map((k) => `"${toSnake(k)}"`).join(', ');
    const data = chunk.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [toSnake(k), v])));
    out.push(...await many(db, `insert into ${table} (${cols}) select ${cols} from jsonb_populate_recordset(null::${table}, $1::jsonb) returning id${table === 'tickets' ? ', number' : ''}`, [JSON.stringify(data)]));
  }
  return out;
}

async function writeTickets(db: Db, user: User, planned: PlannedTicket[], ctx: WriteContext): Promise<void> {
  const { projectByName, siteByName } = ctx;
  const usedProjectCodes = new Set(ctx.existingProjects.map((p) => p.code.toLowerCase()));
  const usedSiteCodes = new Set(ctx.existingSites.map((s) => s.code.toLowerCase()));

  const rows: Row[] = [];
  for (const item of planned) {
    let project = projectByName.get(item.projectName.toLowerCase());
    if (!project) {
      project = await insert<ExistingProject>(db, 'projects', {
        code: uniqueCode(item.projectName, usedProjectCodes), name: item.projectName, vendor: item.vendor, country: item.country,
      });
      projectByName.set(item.projectName.toLowerCase(), project);
    }
    let site = siteByName.get(item.siteName.toLowerCase());
    if (!site) {
      site = await insert<ExistingSite>(db, 'sites', {
        code: uniqueCode(item.siteName, usedSiteCodes), name: item.siteName, country: item.country, timezone: config.timezone,
      });
      siteByName.set(item.siteName.toLowerCase(), site);
    }

    const visitFacts: VisitFacts[] = item.visits.map((v) => ({
      seq: v.seq, status: v.status, scheduledAt: v.scheduledAt, engineerId: v.engineerId,
      onsiteConfirmed: false, workerCount: 0, workerConfirmed: false, result: v.result, reviewStatus: v.reviewStatus,
    }));
    const partFacts: PartFacts[] = item.parts.map((p) => ({ status: p.status, deliverTo: p.deliverTo, badStatus: null }));
    const status = deriveStatus(
      { cancelledAt: item.cancelledAt, closedAt: item.closedAt, closeRequestedAt: item.closeRequestedAt },
      visitFacts, partFacts, site.onsiteConfirmRequired,
    );
    rows.push({
      number: '', sr: item.sr, customerNo: item.customerNo, projectId: project.id, siteId: site.id, title: item.title, description: item.description,
      faultTypes: item.faultTypes, deviceSn: item.deviceSn, rack: item.rack, reportedAt: item.reportedAt, slaDueAt: item.slaDueAt,
      overtimeCategory: item.overtimeCategory, overtimeReason: item.overtimeReason, slaExempt: item.slaExempt, exemptReason: item.exemptReason,
      // 导入前就已经超时的，不再给每张单发超时提醒
      slaAlerted: item.slaDueAt && item.slaDueAt.getTime() < Date.now() ? 'overdue' : null,
      status, completedAt: item.completedAt, closeRequestedAt: item.closeRequestedAt, closedAt: item.closedAt,
      cancelledAt: item.cancelledAt, cancelReason: item.cancelReason, imported: true, createdBy: user.id,
    });
  }

  const numbers = await nextNumbers(db, rows.length);
  rows.forEach((r, i) => { r.number = numbers[i]; });
  const idByNumber = new Map((await insertMany(db, 'tickets', rows)).map((t) => [t.number as string, t.id as number]));
  const idOf = (i: number) => idByNumber.get(numbers[i])!;
  await insertMany(db, 'visits', planned.flatMap((item, i) => item.visits.map((v) => ({ ticketId: idOf(i), ...v }))));
  await insertMany(db, 'parts', planned.flatMap((item, i) => item.parts.map((p) => ({ ticketId: idOf(i), ...p, requestedBy: user.id }))));
  await insertMany(db, 'audit_log', planned.map((_, i) => ({ ticketId: idOf(i), ticketVersion: 1, userId: user.id, action: '导入' })));
}
