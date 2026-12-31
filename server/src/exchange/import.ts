import { config } from '../config.ts';
import { insert, many, pool, tx, type Db } from '../db.ts';
import { badRequest } from '../errors.ts';
import type { User } from '../permissions.ts';
import { OVERTIME } from '../schemas.ts';
import { nextNumber, normalizeSr } from '../tickets.ts';
import { deriveStatus, type PartFacts, type VisitFacts } from '../workflow.ts';
import { parseImportFile, type ImportError, type ImportWarning, type ParsedRow } from './parse.ts';

interface ExistingTicket { id: number; number: string; sr: string }
interface ExistingProject { id: number; code: string; name: string }
interface ExistingSite { id: number; code: string; name: string; onsiteConfirmRequired: boolean }
interface ExistingUser { id: number; name: string }

interface PlannedVisit {
  seq: number;
  scheduledAt: Date | null;
  engineerId: number | null;
  externalPeople: string | null;
  status: 'planned' | 'in_progress' | 'finished';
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
  status: 'used';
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
  created?: number;
}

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
  const groups = new Map<string, { sr: string; rows: ParsedRow[] }>();
  for (const row of parsed.rows) {
    const srNorm = normalizeSr(row.sr);
    if (!srNorm) {
      errors.push(...row.errors);
      errors.push({ row: row.row, column: '厂商工单号', value: '', message: 'SR 不能为空' });
      continue;
    }
    const key = srNorm.toUpperCase();
    const g = groups.get(key);
    if (g) g.rows.push(row);
    else groups.set(key, { sr: srNorm, rows: [row] });
  }

  const planned: PlannedTicket[] = [];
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

    if (groupErrors.length > 0) {
      errors.push(...groupErrors);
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
        const vStatus: 'planned' | 'in_progress' | 'finished' = r.leftAt
          ? 'finished'
          : r.arrivedAt
            ? 'in_progress'
            : 'planned';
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
      if (r.partSn || r.partPn || r.badSn || r.badPn) {
        parts.push({
          name: '备件',
          pn: r.partPn || null,
          sn: r.partSn || null,
          badPn: r.badPn || null,
          badSn: r.badSn || null,
          qty: 1,
          status: 'used',
          deliverTo: 'warehouse',
        });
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
  };

  if (opts.mode === 'preview') return preview;

  if (errors.length > 0 && !opts.skipErrors) {
    throw badRequest('导入数据存在错误，请修正后重试，或勾选跳过出错工单', preview);
  }

  let created = 0;
  await tx(async (db: Db) => {
    const usedProjectCodes = new Set(existingProjects.map((p) => p.code.toLowerCase()));
    const usedSiteCodes = new Set(existingSites.map((s) => s.code.toLowerCase()));

    for (const item of planned) {
      let project = projectByName.get(item.projectName.toLowerCase());
      if (!project) {
        const code = uniqueCode(item.projectName, usedProjectCodes);
        const createdProj = await insert<ExistingProject>(db, 'projects', {
          code,
          name: item.projectName,
          vendor: item.vendor,
          country: item.country,
        });
        project = createdProj;
        projectByName.set(item.projectName.toLowerCase(), createdProj);
      }

      let site = siteByName.get(item.siteName.toLowerCase());
      if (!site) {
        const code = uniqueCode(item.siteName, usedSiteCodes);
        const createdSite = await insert<ExistingSite>(db, 'sites', {
          code,
          name: item.siteName,
          country: item.country,
          timezone: config.timezone,
        });
        site = createdSite;
        siteByName.set(item.siteName.toLowerCase(), createdSite);
      }

      const visitFacts: VisitFacts[] = item.visits.map((v) => ({
        seq: v.seq,
        status: v.status,
        scheduledAt: v.scheduledAt,
        engineerId: v.engineerId,
        onsiteConfirmed: false,
        workerCount: 0,
        workerConfirmed: false,
        result: v.result,
        reviewStatus: v.reviewStatus,
      }));
      const partFacts: PartFacts[] = item.parts.map((p) => ({
        status: p.status,
        deliverTo: p.deliverTo,
        badStatus: null,
      }));
      const status = deriveStatus(
        { cancelledAt: item.cancelledAt, closedAt: item.closedAt, closeRequestedAt: item.closeRequestedAt },
        visitFacts,
        partFacts,
        site.onsiteConfirmRequired,
      );

      const number = await nextNumber(db);
      const t = await insert<{ id: number }>(db, 'tickets', {
        number,
        sr: item.sr,
        customerNo: item.customerNo,
        projectId: project.id,
        siteId: site.id,
        title: item.title,
        description: item.description,
        faultTypes: item.faultTypes,
        deviceSn: item.deviceSn,
        rack: item.rack,
        reportedAt: item.reportedAt,
        slaDueAt: item.slaDueAt,
        overtimeCategory: item.overtimeCategory,
        overtimeReason: item.overtimeReason,
        slaExempt: item.slaExempt,
        exemptReason: item.exemptReason,
        status,
        completedAt: item.completedAt,
        closeRequestedAt: item.closeRequestedAt,
        closedAt: item.closedAt,
        cancelledAt: item.cancelledAt,
        cancelReason: item.cancelReason,
        imported: true,
        createdBy: user.id,
      });

      for (const v of item.visits) {
        await insert(db, 'visits', {
          ticketId: t.id,
          seq: v.seq,
          scheduledAt: v.scheduledAt,
          engineerId: v.engineerId,
          externalPeople: v.externalPeople,
          status: v.status,
          arrivedAt: v.arrivedAt,
          leftAt: v.leftAt,
          result: v.result,
          findings: v.findings,
          actionTaken: v.actionTaken,
          nextPlan: v.nextPlan,
          reviewStatus: v.reviewStatus,
        });
      }

      for (const p of item.parts) {
        await insert(db, 'parts', {
          ticketId: t.id,
          name: p.name,
          pn: p.pn,
          sn: p.sn,
          badPn: p.badPn,
          badSn: p.badSn,
          qty: p.qty,
          status: p.status,
          deliverTo: p.deliverTo,
          requestedBy: user.id,
        });
      }

      await insert(db, 'audit_log', {
        ticketId: t.id,
        ticketVersion: 1,
        userId: user.id,
        action: '导入',
      });
      created++;
    }
  });

  return { ...preview, created };
}
