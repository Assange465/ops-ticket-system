import { createHash } from 'node:crypto';
import { config } from '../config.ts';
import { insert, many, one, toSnake, tx, pool, type Db, type Row } from '../db.ts';
import { badRequest, conflict } from '../errors.ts';
import type { User } from '../permissions.ts';
import { OVERTIME } from '../schemas.ts';
import { computeDue } from '../sla.ts';
import { nextNumbers, normalizeSr, selectSlaPolicy } from '../tickets.ts';
import type { DateOrder } from './time.ts';
import { deriveStatus, type PartFacts, type VisitFacts } from '../workflow.ts';
import type { SheetInfo } from './csv.ts';
import { PART_LABEL, parseImportFile, type ColumnInfo, type ImportColumnKey, type ImportError, type ImportWarning, type ParsedRow } from './parse.ts';

interface ExistingTicket {
  id: number;
  number: string;
  sr: string;
  customerNo: string | null;
  projectId: number;
  siteId: number;
  title: string;
  description: string;
  faultTypes: string[];
  deviceSn: string | null;
  rack: string | null;
  reportedAt: Date;
  slaDueAt: Date | null;
  priority: string;
  overtimeCategory: string | null;
  overtimeReason: string | null;
  slaExempt: boolean;
  exemptReason: string | null;
  completedAt: Date | null;
  closeRequestedAt: Date | null;
  closedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  status: string;
  imported: boolean;
  version: number;
  importedVersion: number | null;
}

interface ExistingVisit {
  id: number;
  ticketId: number;
  seq: number;
  scheduledAt: Date | null;
  engineerId: number | null;
  externalPeople: string | null;
  onsiteConfirmed: boolean;
  workerCount: number;
  workerConfirmed: boolean;
  status: VisitFacts['status'];
  arrivedAt: Date | null;
  leftAt: Date | null;
  result: 'fixed' | 'revisit' | null;
  findings: string | null;
  actionTaken: string | null;
  nextPlan: string | null;
  reviewStatus: 'pending' | 'approved' | 'returned' | null;
  /** 主负责人以外的工程师 */
  otherIds: number[];
  otherNames: string | null;
}

interface ExistingPart {
  id: number;
  ticketId: number;
  name: string;
  pn: string | null;
  sn: string | null;
  badPn: string | null;
  badSn: string | null;
  qty: number;
  status: PartFacts['status'];
  deliverTo: 'warehouse' | 'site';
  badStatus: string | null;
}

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
  others: { id: number; name: string }[];
}

interface PlannedPart {
  name: string;
  pn: string | null;
  sn: string | null;
  badPn: string | null;
  badSn: string | null;
  qty: number;
  status: PartFacts['status'];
  statusExplicit: boolean;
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
  titleExplicit: boolean;
  description: string;
  faultTypes: string[];
  deviceSn: string | null;
  rack: string | null;
  reportedAt: Date;
  slaDueAt: Date | null;
  /** 表里没填或认不出时为空 */
  priority: string | null;
  overtimeCategory: string | null;
  overtimeCategoryExplicit: boolean;
  overtimeReason: string | null;
  slaExempt: boolean;
  slaExemptExplicit: boolean;
  exemptReason: string | null;
  statusText: string;
  completedAt: Date | null;
  closeRequestedAt: Date | null;
  closedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  visits: PlannedVisit[];
  parts: PlannedPart[];
}

export interface ChangeItem { field: string; from: unknown; to: unknown }

export interface UpdatedItem {
  sr: string;
  number: string;
  id: number;
  changes: ChangeItem[];
}

export interface ModifiedItem {
  sr: string;
  number: string;
  id: number;
  reason: string;
}

export interface PreviousBatch {
  id: number;
  filename: string;
  createdAt: string;
  userName: string | null;
  updateMode: boolean;
  createdCount: number;
  updatedCount: number;
}

export interface ImportResult {
  rows: number;
  tickets: number;
  visits: number;
  newProjects: string[];
  newSites: string[];
  /** 这个文件里所有工单的 SR，已转成大写，用来提醒几个文件里有相同的 */
  srs?: string[];
  skipped: { sr: string; number: string; id: number }[];
  updated: UpdatedItem[];
  modified: ModifiedItem[];
  unchanged: { sr: string; number: string; id: number }[];
  errors: ImportError[];
  warnings: ImportWarning[];
  unknownColumns: string[];
  failed: number;
  created?: number;
  batchId?: number;
  sheets: SheetInfo[];
  sheet: string | null;
  columns: ColumnInfo[];
  missingMappedColumns: string[];
  hasSr: boolean;
  fileSha256: string;
  previousBatches: PreviousBatch[];
}

const PART_STATUS = new Map(Object.entries(PART_LABEL).map(([k, v]) => [v, k as PartFacts['status']]));
const VALID_OVERTIME = new Set<string>(OVERTIME);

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

const hasVisitData = (r: ParsedRow): boolean =>
  !!(r.scheduledAt || r.engineer || r.arrivedAt || r.leftAt || r.findings || r.actionTaken || r.nextPlan);

const compareTime = (a: Date | null, b: Date | null): number => {
  if (a && b) return a.getTime() - b.getTime();
  if (a) return -1;
  if (b) return 1;
  return 0;
};

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a instanceof Date && b instanceof Date) return Math.round(a.getTime() / 60_000) === Math.round(b.getTime() / 60_000);
  if (a instanceof Date || b instanceof Date) return false;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
};

function diffFields(before: Row, patch: Row): ChangeItem[] {
  return Object.keys(patch)
    .filter((k) => patch[k] !== undefined && !sameValue(before[k], patch[k]))
    .map((k) => ({ field: k, from: before[k] ?? null, to: patch[k] ?? null }));
}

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

interface UpdatePlan {
  ticketPatch: Row;
  visitUpdates: { existing: ExistingVisit; patch: Row }[];
  visitInserts: PlannedVisit[];
  crewUpdates: { ticketId: number; seq: number; ids: number[] }[];
  partUpdates: { existing: ExistingPart; patch: Row }[];
  partInserts: PlannedPart[];
  changes: ChangeItem[];
  nextStatus: string;
}

/** 维修状态的先后。系统里的状态比文件里的更靠后时不倒退，交给人处理 */
const DONE = ['维修完成', '确认结单'];

/** 先按序列号、再按 PN 找到同一件备件，剩下的按次序对应。否则前面插入一件时会把两件备件的信息混在一起 */
function pairParts(existing: ExistingPart[], incoming: PlannedPart[]): [ExistingPart | undefined, PlannedPart | undefined][] {
  const left = new Set(existing);
  const pair = new Map<PlannedPart, ExistingPart>();
  const same: ((e: ExistingPart, p: PlannedPart) => boolean)[] = [
    (e, p) => (!!p.sn && e.sn === p.sn) || (!!p.badSn && e.badSn === p.badSn),
    (e, p) => !!p.pn && e.pn === p.pn,
    () => true,
  ];
  for (const match of same) for (const p of incoming) {
    if (pair.has(p)) continue;
    const e = [...left].find((x) => match(x, p));
    if (e) { pair.set(p, e); left.delete(e); }
  }
  return [...incoming.map((p): [ExistingPart | undefined, PlannedPart] => [pair.get(p), p]), ...[...left].map((e): [ExistingPart, undefined] => [e, undefined])];
}

function computeUpdatePlan(
  existing: ExistingTicket,
  exVisits: ExistingVisit[],
  exParts: ExistingPart[],
  item: PlannedTicket,
  projectId: number,
  site: ExistingSite,
): { kind: 'modified'; reason: string } | { kind: 'unchanged' } | { kind: 'update'; plan: UpdatePlan } {
  if (existing.importedVersion === null || existing.version !== existing.importedVersion) {
    return { kind: 'modified', reason: '导入后已在新系统修改过' };
  }
  if (item.visits.length < exVisits.length) {
    return { kind: 'modified', reason: `文件中的上门次数（${item.visits.length}）少于系统现有记录（${exVisits.length}）` };
  }

  const inSystem = existing.cancelledAt ? '工单取消' : existing.closedAt ? '确认结单' : existing.closeRequestedAt ? '维修完成' : '';
  const goesBack = inSystem === '工单取消' ? item.statusText !== inSystem
    : item.statusText !== '' && item.statusText !== '工单取消' && DONE.indexOf(item.statusText) < DONE.indexOf(inSystem);
  if (goesBack) return { kind: 'modified', reason: `系统里已是「${inSystem}」，文件里是「${item.statusText || '空'}」` };

  const ticketPatch: Row = {};
  const setIfNonEmpty = (key: string, val: unknown) => {
    if (val === null || val === undefined || val === '') return;
    if (Array.isArray(val) && val.length === 0) return;
    ticketPatch[key] = val;
  };

  setIfNonEmpty('customerNo', item.customerNo);
  ticketPatch.projectId = projectId;
  ticketPatch.siteId = site.id;
  if (item.titleExplicit) setIfNonEmpty('title', item.title);
  setIfNonEmpty('description', item.description);
  setIfNonEmpty('faultTypes', item.faultTypes);
  setIfNonEmpty('deviceSn', item.deviceSn);
  setIfNonEmpty('rack', item.rack);
  setIfNonEmpty('reportedAt', item.reportedAt);
  setIfNonEmpty('slaDueAt', item.slaDueAt);
  setIfNonEmpty('priority', item.priority);
  if (item.overtimeCategoryExplicit) setIfNonEmpty('overtimeCategory', item.overtimeCategory);
  setIfNonEmpty('overtimeReason', item.overtimeReason);
  if (item.slaExemptExplicit) {
    ticketPatch.slaExempt = item.slaExempt;
    ticketPatch.exemptReason = item.slaExempt ? (existing.exemptReason ?? '导入') : null;
  }

  const isStatusDone = item.statusText === '确认结单' || item.statusText === '维修完成' || item.statusText === '工单取消';
  if (isStatusDone) {
    if (item.statusText === '确认结单') {
      setIfNonEmpty('closedAt', item.closedAt);
      setIfNonEmpty('closeRequestedAt', item.closeRequestedAt);
      setIfNonEmpty('completedAt', item.completedAt);
    } else if (item.statusText === '维修完成') {
      setIfNonEmpty('closeRequestedAt', item.closeRequestedAt);
      setIfNonEmpty('completedAt', item.completedAt);
    } else if (item.statusText === '工单取消') {
      setIfNonEmpty('cancelledAt', item.cancelledAt);
      setIfNonEmpty('cancelReason', item.cancelReason);
    }
  }

  const changes: ChangeItem[] = diffFields(existing, ticketPatch);
  const mergedTicket = { ...existing, ...ticketPatch };

  const visitUpdates: { existing: ExistingVisit; patch: Row }[] = [];
  const visitInserts: PlannedVisit[] = [];
  const crewUpdates: { ticketId: number; seq: number; ids: number[] }[] = [];
  const mergedVisitFacts: VisitFacts[] = [];

  for (let i = 0; i < item.visits.length; i++) {
    const pv = item.visits[i];
    const ev = exVisits[i];
    if (!ev) {
      visitInserts.push({ ...pv, seq: i + 1 });
      changes.push({ field: '上门', from: null, to: `第 ${i + 1} 次上门` });
      mergedVisitFacts.push({
        seq: i + 1,
        status: pv.status,
        scheduledAt: pv.scheduledAt,
        engineerId: pv.engineerId,
        onsiteConfirmed: false,
        workerCount: 0,
        workerConfirmed: false,
        result: pv.result,
        reviewStatus: pv.reviewStatus,
      });
      continue;
    }
    const vPatch: Row = {};
    const vSet = (k: string, val: unknown) => {
      if (val === null || val === undefined || val === '') return;
      vPatch[k] = val;
    };
    vSet('scheduledAt', pv.scheduledAt);
    if (pv.engineerId !== null) {
      vPatch.engineerId = pv.engineerId;
      vPatch.externalPeople = pv.externalPeople;
    } else if (pv.externalPeople) {
      vPatch.externalPeople = pv.externalPeople;
      vPatch.engineerId = null;
    }
    vSet('arrivedAt', pv.arrivedAt);
    vSet('leftAt', pv.leftAt);
    vSet('findings', pv.findings);
    vSet('actionTaken', pv.actionTaken);
    vSet('nextPlan', pv.nextPlan);
    vSet('result', pv.result);
    if (pv.status === 'finished' || (pv.status === 'cancelled' && ev.status === 'planned') || (pv.status === 'in_progress' && ev.status === 'planned')) {
      vPatch.status = pv.status;
    }
    if (pv.reviewStatus === 'approved' && ev.reviewStatus === null) {
      vPatch.reviewStatus = 'approved';
    }
    const vChanges = diffFields(ev, vPatch);
    if (vChanges.length) {
      visitUpdates.push({ existing: ev, patch: vPatch });
      for (const c of vChanges) changes.push({ ...c, field: `第 ${ev.seq} 次上门.${c.field}` });
    }
    const otherIds = pv.others.map((x) => x.id);
    if ((pv.engineerId !== null || pv.externalPeople) && otherIds.join() !== ev.otherIds.join()) {
      crewUpdates.push({ ticketId: ev.ticketId, seq: ev.seq, ids: otherIds });
      changes.push({ field: `第 ${ev.seq} 次上门.同行工程师`, from: ev.otherNames, to: pv.others.map((x) => x.name).join('、') || null });
    }
    const mv = { ...ev, ...vPatch };
    mergedVisitFacts.push({
      seq: mv.seq,
      status: mv.status,
      scheduledAt: mv.scheduledAt,
      engineerId: mv.engineerId,
      onsiteConfirmed: mv.onsiteConfirmed,
      workerCount: mv.workerCount,
      workerConfirmed: mv.workerConfirmed,
      result: mv.result,
      reviewStatus: mv.reviewStatus,
    });
  }

  const partUpdates: { existing: ExistingPart; patch: Row }[] = [];
  const partInserts: PlannedPart[] = [];
  const mergedPartFacts: PartFacts[] = [];

  for (const [ep, pp] of pairParts(exParts, item.parts)) {
    if (!pp) {
      if (!ep) continue;
      // 不删除任何已有备件
      mergedPartFacts.push({ status: ep.status, deliverTo: ep.deliverTo, badStatus: ep.badStatus });
      continue;
    }
    if (!ep) {
      partInserts.push(pp);
      changes.push({ field: '备件', from: null, to: `备件「${pp.name}」${pp.pn ? `（${pp.pn}）` : ''}` });
      mergedPartFacts.push({ status: pp.status, deliverTo: pp.deliverTo, badStatus: null });
      continue;
    }
    const pPatch: Row = {};
    const pSet = (k: string, val: unknown) => {
      if (val === null || val === undefined || val === '') return;
      pPatch[k] = val;
    };
    pSet('pn', pp.pn);
    pSet('sn', pp.sn);
    pSet('badPn', pp.badPn);
    pSet('badSn', pp.badSn);
    if (pp.statusExplicit) pPatch.status = pp.status;
    const pChanges = diffFields(ep, pPatch);
    if (pChanges.length) {
      partUpdates.push({ existing: ep, patch: pPatch });
      for (const c of pChanges) changes.push({ ...c, field: `备件「${ep.name}」.${c.field}` });
    }
    const mp = { ...ep, ...pPatch };
    mergedPartFacts.push({ status: mp.status, deliverTo: mp.deliverTo, badStatus: mp.badStatus });
  }

  const nextStatus = deriveStatus(
    { cancelledAt: mergedTicket.cancelledAt, closedAt: mergedTicket.closedAt, closeRequestedAt: mergedTicket.closeRequestedAt },
    mergedVisitFacts,
    mergedPartFacts,
    site.onsiteConfirmRequired,
  );
  if (nextStatus !== existing.status) {
    changes.push({ field: 'status', from: existing.status, to: nextStatus });
  }

  if (!changes.length) return { kind: 'unchanged' };
  return {
    kind: 'update',
    plan: { ticketPatch, visitUpdates, visitInserts, crewUpdates, partUpdates, partInserts, changes, nextStatus },
  };
}

export async function runImport(
  user: User,
  buf: Buffer,
  opts: {
    mode: 'preview' | 'commit';
    skipErrors: boolean;
    filename?: string;
    sheet?: string;
    mapping?: Record<string, ImportColumnKey | null>;
    update?: boolean;
    dateOrder?: DateOrder;
  },
): Promise<ImportResult> {
  const fileSha256 = createHash('sha256').update(buf).digest('hex');
  const filename = (opts.filename || 'upload').slice(0, 200);
  const updateMode = !!opts.update;

  const parsed = await parseImportFile(buf, config.timezone, {
    sheet: opts.sheet,
    mapping: opts.mapping,
    dateOrder: opts.dateOrder,
    requireSr: opts.mode === 'commit',
  });

  const previousBatches = (await many<{
    id: number;
    filename: string;
    createdAt: Date;
    userName: string | null;
    updateMode: boolean;
    createdCount: number;
    updatedCount: number;
  }>(
    pool,
    `select b.id, b.filename, b.created_at, u.name as user_name, b.update_mode, b.created_count, b.updated_count
     from import_batches b
     left join users u on u.id = b.user_id
     where b.file_sha256 = $1
     order by b.id desc
     limit 5`,
    [fileSha256],
  )).map((b) => ({ ...b, createdAt: b.createdAt.toISOString() }));

  if (!parsed.hasSr) {
    return {
      rows: 0,
      tickets: 0,
      visits: 0,
      newProjects: [],
      newSites: [],
      skipped: [],
      updated: [],
      modified: [],
      unchanged: [],
      errors: [{ row: 1, column: '', value: '', message: '没有找到「厂商工单号 / SR / SR号」列，请切换工作表或手动指定对应列' }],
      warnings: [],
      unknownColumns: parsed.unknownColumns,
      failed: 0,
      sheets: parsed.sheets,
      sheet: parsed.sheet,
      columns: parsed.columns,
      missingMappedColumns: parsed.missingMappedColumns,
      hasSr: false,
      fileSha256,
      previousBatches,
    };
  }

  const [existingTickets, existingProjects, existingSites, existingUsers] = await Promise.all([
    updateMode
      ? many<ExistingTicket>(
          pool,
          `select id, number, sr, customer_no, project_id, site_id, title, description, fault_types,
                  device_sn, rack, reported_at, sla_due_at, priority, overtime_category, overtime_reason,
                  sla_exempt, exempt_reason, completed_at, close_requested_at, closed_at,
                  cancelled_at, cancel_reason, status, imported, version, imported_version
           from tickets order by cancelled_at is null, id`,
        )
      : many<ExistingTicket>(pool, 'select id, number, sr, imported, cancelled_at from tickets order by cancelled_at is null, id'),
    many<ExistingProject>(pool, 'select id, code, name from projects'),
    many<ExistingSite>(pool, 'select id, code, name, onsite_confirm_required from sites'),
    many<ExistingUser>(pool, 'select id, name from users'),
  ]);

  // 同一 SR 可以有已取消的旧工单，排在后面的覆盖前面的，所以优先对应没取消的那张
  const srMap = new Map(existingTickets.map((t) => [normalizeSr(t.sr).toUpperCase(), t]));
  const projectByName = new Map(existingProjects.map((p) => [p.name.trim().toLowerCase(), p]));
  const siteByName = new Map(existingSites.map((s) => [s.name.trim().toLowerCase(), s]));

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

  // 预览和结果里显示名称。历史记录里仍存编号，和其他修改一致
  const nameOf: Record<string, Map<number, string>> = {
    projectId: new Map(existingProjects.map((p) => [p.id, p.name])),
    siteId: new Map(existingSites.map((s) => [s.id, s.name])),
    engineerId: new Map(existingUsers.map((u) => [u.id, u.name])),
  };
  const readable = (changes: ChangeItem[], created: Row = {}): ChangeItem[] => changes.map((c) => {
    const names = nameOf[c.field.split('.').at(-1)!];
    if (!names) return c;
    const show = (id: unknown) => (id === null ? null : names.get(id as number) ?? created[c.field] ?? id);
    return { ...c, from: show(c.from), to: show(c.to) };
  });

  const errors: ImportError[] = [];
  const warnings: ImportWarning[] = [];
  const skipped: { sr: string; number: string; id: number }[] = [];
  const updated: UpdatedItem[] = [];
  const modified: ModifiedItem[] = [];
  const unchanged: { sr: string; number: string; id: number }[] = [];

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

  // 更新模式下，批量读取待核对工单的上门和备件
  const candidateUpdateIds: number[] = [];
  if (updateMode) {
    for (const key of groups.keys()) {
      const ex = srMap.get(key);
      if (ex && ex.imported && ex.importedVersion !== null && ex.version === ex.importedVersion) {
        candidateUpdateIds.push(ex.id);
      }
    }
  }
  const visitsByTicket = new Map<number, ExistingVisit[]>();
  const partsByTicket = new Map<number, ExistingPart[]>();
  if (candidateUpdateIds.length) {
    const [allVisits, allParts] = await Promise.all([
      many<ExistingVisit>(pool, VISITS, [candidateUpdateIds]),
      many<ExistingPart>(pool, 'select * from parts where ticket_id = any($1::int[]) order by ticket_id, id', [candidateUpdateIds]),
    ]);
    for (const v of allVisits) {
      const arr = visitsByTicket.get(v.ticketId) ?? [];
      arr.push(v);
      visitsByTicket.set(v.ticketId, arr);
    }
    for (const p of allParts) {
      const arr = partsByTicket.get(p.ticketId) ?? [];
      arr.push(p);
      partsByTicket.set(p.ticketId, arr);
    }
  }

  const planned: PlannedTicket[] = [];
  const plannedUpdates: { existing: ExistingTicket; item: PlannedTicket; plan: UpdatePlan }[] = [];
  let failed = 0;
  const newProjectSet = new Set<string>();
  const newSiteSet = new Set<string>();
  let totalVisits = 0;

  for (const [key, group] of groups.entries()) {
    const found = srMap.get(key);
    const fileCancelled = group.rows.some((r) => r.repairStatus.trim() === '工单取消');
    // 系统里只有已取消的工单、文件里却是有效工单：照旧新建。导入来的在更新时交给人处理，避免多出一张
    const existing = found?.cancelledAt && !fileCancelled && !(updateMode && found.imported) ? undefined : found;
    if (existing && !updateMode) {
      skipped.push({ sr: group.sr, number: existing.number, id: existing.id });
      continue;
    }
    if (existing && updateMode) {
      if (!existing.imported) {
        skipped.push({ sr: group.sr, number: existing.number, id: existing.id });
        continue;
      }
      if (existing.importedVersion === null || existing.version !== existing.importedVersion) {
        modified.push({ sr: group.sr, number: existing.number, id: existing.id, reason: '导入后已在新系统修改过' });
        continue;
      }
    }

    const groupErrors: ImportError[] = [];
    for (const r of group.rows) groupErrors.push(...r.errors);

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

    if (!existing) {
      if (!projectName) groupErrors.push({ row: first.row, column: '项目', value: '', message: '项目名称不能为空' });
      if (!siteName) groupErrors.push({ row: first.row, column: '机房', value: '', message: '机房名称不能为空' });
      if (!reportedAt) {
        const hasReportedErr = groupErrors.some((e) => e.column.includes('报修时间'));
        if (!hasReportedErr) {
          groupErrors.push({ row: first.row, column: '报修时间', value: '', message: '报修时间不能为空' });
        }
      }
    }

    const needNewProject = !!(projectName && !projectByName.has(projectName.toLowerCase()));
    const needNewSite = !!(siteName && !siteByName.has(siteName.toLowerCase()));
    if (needNewProject && !vendor) {
      groupErrors.push({ row: first.row, column: '厂商', value: '', message: `新建项目「${projectName}」时必须填写厂商` });
    }
    if ((needNewProject || needNewSite) && !country) {
      groupErrors.push({ row: first.row, column: '国家', value: '', message: '新建项目或机房时必须填写国家' });
    }

    const statusText = last.repairStatus.trim();
    let closedAt: Date | null = null;
    let closeRequestedAt: Date | null = null;
    let completedAt: Date | null = null;
    let cancelledAt: Date | null = null;
    let cancelReason: string | null = null;

    if (statusText === '确认结单') {
      if (rawClosedAt) {
        closedAt = rawClosedAt;
      } else if (existing?.closedAt) {
        closedAt = existing.closedAt;
      } else if (latestLeftAt) {
        closedAt = latestLeftAt;
        warnings.push({ row: last.row, column: '结单时间', message: '没有结单时间，用离场时间代替' });
      } else {
        groupErrors.push({ row: last.row, column: '结单时间', value: '', message: '确认结单必须有结单时间或离场时间' });
      }
      if (closedAt) {
        closeRequestedAt = closedAt;
        completedAt = latestLeftAt ?? existing?.completedAt ?? closedAt;
      }
    } else if (statusText === '工单取消') {
      cancelledAt = rawClosedAt ?? existing?.cancelledAt ?? latestLeftAt ?? reportedAt ?? existing?.reportedAt ?? null;
      cancelReason = '导入';
    } else if (statusText === '维修完成') {
      closeRequestedAt = latestLeftAt ?? existing?.closeRequestedAt ?? rawClosedAt ?? reportedAt ?? null;
      completedAt = latestLeftAt ?? existing?.completedAt ?? reportedAt ?? null;
    } else if (rawClosedAt) {
      warnings.push({ row: last.row, column: '结单时间', message: '有结单时间，但维修状态不是「确认结单」，按未结单导入' });
    }

    const effectiveReported = reportedAt ?? existing?.reportedAt ?? null;
    if (closedAt && effectiveReported && closedAt < effectiveReported) {
      groupErrors.push({ row: last.row, column: '结单时间', value: '', message: '结单时间早于报修时间' });
    }

    if (groupErrors.length > 0) {
      errors.push(...groupErrors);
      failed++;
      continue;
    }

    const shouldCreateVisits = sorted.length > 1 || sorted.some(hasVisitData);
    const visits: PlannedVisit[] = [];
    if (shouldCreateVisits) {
      const isTicketDone = !!(closedAt || closeRequestedAt || existing?.closedAt || existing?.closeRequestedAt);
      for (let i = 0; i < sorted.length; i++) {
        const r = sorted[i];
        let vStatus: VisitFacts['status'] = r.leftAt ? 'finished' : r.arrivedAt ? 'in_progress' : 'planned';
        if (vStatus !== 'finished' && (closedAt || cancelledAt)) {
          const went = r.arrivedAt || (closedAt && (r.engineer || r.findings || r.actionTaken));
          vStatus = went ? 'finished' : 'cancelled';
          if (went) warnings.push({ row: r.row, column: '离场时间', message: '工单已结束但没有离场时间，这次上门按已完成记录' });
        }
        // 几个人用全角分号分开，第一位是主负责人。空格是姓名的一部分，不拆
        const cell = [...new Set((r.engineer ?? '').split('；').map((x) => x.trim()).filter(Boolean))];
        const known = [...new Map(cell.flatMap((name) => { const id = matchUserId(name); return id ? [[id, { id, name }] as const] : []; })).values()];
        const strangers = cell.filter((name) => !matchUserId(name));
        const matchedUid = known[0]?.id ?? null;
        if (matchedUid && strangers.length) warnings.push({ row: r.row, column: '响应工程师', message: `${strangers.join('、')}没有账号，记为外部人员${strangers[0] === cell[0] ? `，主负责人是${known[0].name}` : ''}` });
        visits.push({
          seq: i + 1,
          scheduledAt: r.scheduledAt,
          engineerId: matchedUid,
          externalPeople: r.engineer && !matchedUid ? r.engineer : strangers.join('；') || null,
          others: known.slice(1),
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
      const [sns, pns, badSns, badPns, states] = [r.partSn, r.partPn, r.badSn, r.badPn, r.partStatus].map((v) => v.split('；').map((x) => x.trim()));
      const count = Math.max(sns.length, pns.length, badSns.length, badPns.length);
      for (let i = 0; i < count; i++) {
        const [sn, pn, badSn, badPn] = [sns[i], pns[i], badSns[i], badPns[i]].map((v) => v || null);
        const rawState = states[i] ?? '';
        const mappedState = PART_STATUS.get(rawState);
        if (sn || pn || badSn || badPn) {
          parts.push({
            name: '备件',
            pn,
            sn,
            badPn,
            badSn,
            qty: 1,
            status: mappedState ?? 'used',
            statusExplicit: !!mappedState,
            deliverTo: 'warehouse',
          });
        }
      }
    }

    const description = firstNonEmpty(sorted.map((r) => r.description));
    const faultTypes = [...new Set(sorted.flatMap((r) => r.faultTypes))].slice(0, 20);
    const titleRaw = description.split(/\r?\n/)[0]?.trim() || faultTypes.join('、');
    const title = (titleRaw || group.sr).slice(0, 200);
    const overtimeReason = firstNonEmpty(sorted.map((r) => r.overtimeReason));
    const overtimeCategoryRaw = firstNonEmpty(sorted.map((r) => r.overtimeCategory));
    const overtimeCategoryExplicit = !!(overtimeReason || overtimeCategoryRaw);
    const overtimeCategory = overtimeCategoryExplicit
      ? (VALID_OVERTIME.has(overtimeCategoryRaw) ? overtimeCategoryRaw : '其他')
      : null;
    const priorityRow = sorted.find((r) => r.priority.trim());
    const priority = priorityRow ? /^p([1-4])$/i.exec(priorityRow.priority.trim())?.[1] : undefined;
    if (priorityRow && !priority) {
      warnings.push({ row: priorityRow.row, column: '优先级', message: `认不出「${priorityRow.priority.trim().slice(0, 40)}」，${existing ? '保留原来的优先级' : '按 P3 导入'}。只认 P1、P2、P3、P4` });
    }
    const slaExemptExplicit = sorted.some((r) => r.slaExemptRaw.trim() !== '');
    const slaExempt = sorted.some((r) => r.slaExempt);

    const item: PlannedTicket = {
      sr: group.sr,
      customerNo: firstNonEmpty(sorted.map((r) => r.customerNo)) || null,
      projectName,
      siteName,
      vendor,
      country,
      title,
      titleExplicit: !!titleRaw,
      description,
      faultTypes,
      deviceSn: firstNonEmpty(sorted.map((r) => r.deviceSn)) || null,
      rack: firstNonEmpty(sorted.map((r) => r.rack)) || null,
      reportedAt: effectiveReported!,
      slaDueAt,
      priority: priority ? `P${priority}` : null,
      overtimeCategory,
      overtimeCategoryExplicit,
      overtimeReason: overtimeReason || null,
      slaExempt,
      slaExemptExplicit,
      exemptReason: slaExempt ? '导入' : null,
      statusText,
      completedAt,
      closeRequestedAt,
      closedAt,
      cancelledAt,
      cancelReason,
      visits,
      parts,
    };

    if (existing && updateMode) {
      const targetProjectId = projectName
        ? (projectByName.get(projectName.toLowerCase())?.id ?? -1)
        : existing.projectId;
      const targetSite: ExistingSite = siteName
        ? (siteByName.get(siteName.toLowerCase()) ?? { id: -1, code: siteName, name: siteName, onsiteConfirmRequired: true })
        : (existingSites.find((s) => s.id === existing.siteId) ?? { id: existing.siteId, code: '', name: '', onsiteConfirmRequired: true });
      const res = computeUpdatePlan(
        existing,
        visitsByTicket.get(existing.id) ?? [],
        partsByTicket.get(existing.id) ?? [],
        item,
        targetProjectId,
        targetSite,
      );
      if (res.kind === 'modified') {
        modified.push({ sr: group.sr, number: existing.number, id: existing.id, reason: res.reason });
      } else if (res.kind === 'unchanged') {
        unchanged.push({ sr: group.sr, number: existing.number, id: existing.id });
      } else {
        updated.push({ sr: group.sr, number: existing.number, id: existing.id, changes: readable(res.plan.changes, { projectId: projectName, siteId: siteName }) });
        if (needNewProject) newProjectSet.add(projectName);
        if (needNewSite) newSiteSet.add(siteName);
        plannedUpdates.push({ existing, item, plan: res.plan });
      }
      continue;
    }

    if (needNewProject) newProjectSet.add(projectName);
    if (needNewSite) newSiteSet.add(siteName);
    planned.push(item);
    totalVisits += visits.length;
  }

  const preview: ImportResult = {
    rows: parsed.rows.length,
    tickets: planned.length,
    visits: totalVisits,
    newProjects: [...newProjectSet].sort(),
    newSites: [...newSiteSet].sort(),
    skipped,
    updated,
    modified,
    unchanged,
    errors,
    warnings,
    unknownColumns: parsed.unknownColumns,
    failed: failed + noSr,
    sheets: parsed.sheets,
    sheet: parsed.sheet,
    columns: parsed.columns,
    missingMappedColumns: parsed.missingMappedColumns,
    hasSr: true,
    fileSha256,
    previousBatches,
  };

  if (opts.mode === 'preview') return { ...preview, srs: [...groups.keys()] };

  if (errors.length > 0 && !opts.skipErrors) {
    throw badRequest('导入数据存在错误，请修正后重试，或勾选跳过出错工单', preview);
  }

  try {
    const commitStats = await tx(async (db) => {
      const batch = await insert<{ id: number }>(db, 'import_batches', {
        filename,
        fileSha256,
        userId: user.id,
        updateMode,
        totalRows: parsed.rows.length,
      });

      const ctx: WriteContext = { projectByName, siteByName, existingProjects, existingSites };
      const finalUpdated: UpdatedItem[] = [];
      const finalModified: ModifiedItem[] = [...modified];
      const finalUnchanged: { sr: string; number: string; id: number }[] = [...unchanged];

      // 1. 先锁住并更新已有的导入工单（防止并发编辑丢失数据）
      if (plannedUpdates.length > 0) {
        const updateIds = plannedUpdates.map((u) => u.existing.id);
        const lockedTickets = await many<ExistingTicket>(
          db,
          'select * from tickets where id = any($1::int[]) order by id for update',
          [updateIds],
        );
        const lockedMap = new Map(lockedTickets.map((t) => [t.id, t]));
        const [lockedVisits, lockedParts] = await Promise.all([
          many<ExistingVisit>(db, VISITS, [updateIds]),
          many<ExistingPart>(db, 'select * from parts where ticket_id = any($1::int[]) order by ticket_id, id', [updateIds]),
        ]);
        const lvMap = new Map<number, ExistingVisit[]>();
        for (const v of lockedVisits) {
          const arr = lvMap.get(v.ticketId) ?? [];
          arr.push(v);
          lvMap.set(v.ticketId, arr);
        }
        const lpMap = new Map<number, ExistingPart[]>();
        for (const p of lockedParts) {
          const arr = lpMap.get(p.ticketId) ?? [];
          arr.push(p);
          lpMap.set(p.ticketId, arr);
        }

        const usedProjectCodes = new Set(ctx.existingProjects.map((p) => p.code.toLowerCase()));
        const usedSiteCodes = new Set(ctx.existingSites.map((s) => s.code.toLowerCase()));

        const [visitPatches, visitRows, partPatches, partRows, ticketPatches, audits]: Row[][] = [[], [], [], [], [], []];
        const crewRows: { ticketId: number; seq: number; ids: number[] }[] = [];
        for (const entry of plannedUpdates) {
          const fresh = lockedMap.get(entry.existing.id);
          if (!fresh || (fresh.cancelledAt && !entry.existing.cancelledAt)) {
            finalModified.push({ sr: entry.item.sr, number: entry.existing.number, id: entry.existing.id, reason: '工单已被取消或删除' });
            continue;
          }
          if (!fresh.imported) {
            skipped.push({ sr: entry.item.sr, number: fresh.number, id: fresh.id });
            continue;
          }
          const project = entry.item.projectName
            ? await ensureProject(db, entry.item, ctx, usedProjectCodes)
            : { id: fresh.projectId };
          const site = entry.item.siteName
            ? await ensureSite(db, entry.item, ctx, usedSiteCodes)
            : (existingSites.find((s) => s.id === fresh.siteId) ?? { id: fresh.siteId, code: '', name: '', onsiteConfirmRequired: true });

          const recomputed = computeUpdatePlan(
            fresh,
            lvMap.get(fresh.id) ?? [],
            lpMap.get(fresh.id) ?? [],
            entry.item,
            project.id,
            site,
          );
          if (recomputed.kind === 'modified') {
            finalModified.push({ sr: entry.item.sr, number: fresh.number, id: fresh.id, reason: recomputed.reason });
            continue;
          }
          if (recomputed.kind === 'unchanged') {
            finalUnchanged.push({ sr: entry.item.sr, number: fresh.number, id: fresh.id });
            continue;
          }

          const { plan } = recomputed;
          for (const vu of plan.visitUpdates) {
            visitPatches.push({ id: vu.existing.id, ...vu.patch });
          }
          for (const vi of plan.visitInserts) {
            visitRows.push({ ticketId: fresh.id, ...vi });
          }
          crewRows.push(...plan.crewUpdates);
          for (const pu of plan.partUpdates) {
            partPatches.push({ id: pu.existing.id, ...pu.patch });
          }
          for (const pi of plan.partInserts) {
            const { statusExplicit: _, ...partData } = pi;
            partRows.push({ ticketId: fresh.id, ...partData, requestedBy: user.id });
          }

          const newVersion = fresh.version + 1;
          const now = new Date();
          const finalPatch: Row = {
            ...plan.ticketPatch,
            version: newVersion,
            importedVersion: newVersion,
            importBatchId: batch.id,
            updatedAt: now,
          };
          if (plan.nextStatus !== fresh.status) {
            finalPatch.status = plan.nextStatus;
            finalPatch.statusSince = now;
          }
          // 截止时间变了才重设提醒：已经过去的不再补发，延后的重新计时
          if (plan.changes.some((c) => c.field === 'slaDueAt')) {
            finalPatch.slaAlerted = plan.ticketPatch.slaDueAt.getTime() < now.getTime() ? 'overdue' : null;
            // 文件里给了合同截止时间，以后改优先级或项目时不能再按规则重算
            Object.assign(finalPatch, { slaPolicyId: null, slaSource: 'none', slaStop: null, slaRiskHours: null });
          }
          ticketPatches.push({ id: fresh.id, ...finalPatch });
          audits.push({ ticketId: fresh.id, ticketVersion: newVersion, userId: user.id, action: '导入更新', changes: plan.changes });
          finalUpdated.push({ sr: entry.item.sr, number: fresh.number, id: fresh.id, changes: readable(plan.changes, { projectId: entry.item.projectName, siteId: entry.item.siteName }) });
        }
        await updateMany(db, 'visits', visitPatches);
        await insertVisits(db, visitRows);
        await writeOthers(db, crewRows);
        await updateMany(db, 'parts', partPatches);
        await insertMany(db, 'parts', partRows);
        await updateMany(db, 'tickets', ticketPatches);
        await insertMany(db, 'audit_log', audits);
        await db.query(`select pg_notify('ops', json_build_object('type', 'ticket', 'id', id)::text) from unnest($1::int[]) as id`, [ticketPatches.map((t) => t.id)]);
      }

      // 2. 批量写入新工单
      await writeTickets(db, user, planned, ctx, batch.id);

      // 3. 同一事务里回写批次统计
      await db.query(
        `update import_batches
         set created_count = $2, updated_count = $3, unchanged_count = $4,
             modified_count = $5, skipped_count = $6, failed_count = $7
         where id = $1`,
        [batch.id, planned.length, finalUpdated.length, finalUnchanged.length, finalModified.length, skipped.length, failed + noSr],
      );

      return { batchId: batch.id, finalUpdated, finalModified, finalUnchanged };
    });

    return {
      ...preview,
      updated: commitStats.finalUpdated,
      modified: commitStats.finalModified,
      unchanged: commitStats.finalUnchanged,
      created: planned.length,
      batchId: commitStats.batchId,
    };
  } catch (err: any) {
    if (err.code === '23505' && err.constraint === 'tickets_sr_key') {
      throw conflict('duplicate_sr', '导入期间有人建了相同 SR 的工单，这次没有写入任何数据，请重新预览后再导入');
    }
    throw err;
  }
}

interface WriteContext {
  projectByName: Map<string, ExistingProject>;
  siteByName: Map<string, ExistingSite>;
  existingProjects: ExistingProject[];
  existingSites: ExistingSite[];
}

async function ensureProject(db: Db, item: PlannedTicket, ctx: WriteContext, usedCodes: Set<string>): Promise<ExistingProject> {
  let project = ctx.projectByName.get(item.projectName.toLowerCase());
  if (!project) {
    project = await insert<ExistingProject>(db, 'projects', {
      code: uniqueCode(item.projectName, usedCodes), name: item.projectName, vendor: item.vendor, country: item.country,
    });
    ctx.projectByName.set(item.projectName.toLowerCase(), project);
  }
  return project;
}

async function ensureSite(db: Db, item: PlannedTicket, ctx: WriteContext, usedCodes: Set<string>): Promise<ExistingSite> {
  let site = ctx.siteByName.get(item.siteName.toLowerCase());
  if (!site) {
    site = await insert<ExistingSite>(db, 'sites', {
      code: uniqueCode(item.siteName, usedCodes), name: item.siteName, country: item.country, timezone: config.timezone,
    });
    ctx.siteByName.set(item.siteName.toLowerCase(), site);
  }
  return site;
}

/** 整批写入，一行一条语句会让两万行导入耗时近一分钟。列名只来自代码里的常量。 */
const VISITS = `select v.*, coalesce((select array_agg(c.user_id order by c.position, c.user_id) from visit_crew c where c.visit_id = v.id and c.role = 'engineer'), '{}') other_ids,
  (select string_agg(u.name, '、' order by c.position, c.user_id) from visit_crew c join users u on u.id = c.user_id where c.visit_id = v.id and c.role = 'engineer') other_names
  from visits v where v.ticket_id = any($1::int[]) order by v.ticket_id, v.seq`;

/** 主负责人由数据库写进名单，其他工程师在这里补 */
async function insertVisits(db: Db, rows: Row[]): Promise<void> {
  await insertMany(db, 'visits', rows.map(({ others: _, ...v }) => v));
  await writeOthers(db, rows.filter((v) => v.others.length).map((v) => ({ ticketId: v.ticketId, seq: v.seq, ids: v.others.map((x: { id: number }) => x.id) })));
}
/** 换掉主负责人以外的工程师。现场支持不动，表格里没有这一列 */
async function writeOthers(db: Db, rows: { ticketId: number; seq: number; ids: number[] }[]): Promise<void> {
  if (!rows.length) return;
  const visits = JSON.stringify(rows.map((r) => ({ ticket_id: r.ticketId, seq: r.seq })));
  await db.query(`delete from visit_crew c using visits v, jsonb_to_recordset($1) as x(ticket_id int, seq int) where v.ticket_id = x.ticket_id and v.seq = x.seq and c.visit_id = v.id and c.role = 'engineer'`, [visits]);
  await db.query(`insert into visit_crew (visit_id, user_id, role, position) select v.id, x.user_id, 'engineer', x.position
    from jsonb_to_recordset($1) as x(ticket_id int, seq int, user_id int, position int) join visits v on v.ticket_id = x.ticket_id and v.seq = x.seq
    on conflict (visit_id, user_id) do update set role = 'engineer', position = excluded.position where visit_crew.role = 'support'`,
  [JSON.stringify(rows.flatMap((r) => r.ids.map((id, i) => ({ ticket_id: r.ticketId, seq: r.seq, user_id: id, position: i + 1 }))))]);
}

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

/** 批量更新。每行要改的列可能不同，按列的组合分组，一组一条语句 */
async function updateMany(db: Db, table: 'tickets' | 'visits' | 'parts', rows: Row[]): Promise<void> {
  const groups = new Map<string, Row[]>();
  for (const { id, ...patch } of rows) {
    const data = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined).map(([k, v]) => [toSnake(k), v]));
    const key = Object.keys(data).sort().join();
    const group = groups.get(key);
    if (group) group.push({ id, ...data });
    else groups.set(key, [{ id, ...data }]);
  }
  for (const group of groups.values()) {
    const sets = Object.keys(group[0]).filter((k) => k !== 'id').map((k) => `"${k}" = r."${k}"`).join(', ');
    for (let i = 0; i < group.length; i += 1000) {
      await db.query(`update ${table} t set ${sets} from jsonb_populate_recordset(null::${table}, $1::jsonb) r where r.id = t.id`, [JSON.stringify(group.slice(i, i + 1000))]);
    }
  }
}

const NO_SLA = { slaPolicyId: null as number | null, slaSource: 'none', slaDueAt: null as Date | null, slaStop: null as string | null, slaRiskHours: null as number | null };

/** 批量计算截止时间。同一项目、优先级和机房只查一次数据库 */
function slaCalculator(db: Db) {
  const policies = new Map<string, Awaited<ReturnType<typeof selectSlaPolicy>>>();
  const places = new Map<number, { timezone: string; holidays: Set<string> }>();
  return async (projectId: number, siteId: number, priority: string, reportedAt: Date): Promise<typeof NO_SLA> => {
    const key = `${projectId}:${priority}`;
    let chosen = policies.get(key);
    if (!chosen) policies.set(key, chosen = await selectSlaPolicy(db, { projectId, priority }));
    const { slaPolicyId, slaSource, policy } = chosen;
    if (!policy || policy.kind === 'none') return { ...NO_SLA, slaPolicyId, slaSource };
    let place = places.get(siteId);
    if (!place) {
      const site = (await one<{ timezone: string; country: string }>(db, 'select timezone, country from sites where id = $1', [siteId]))!;
      const days = await many<{ day: string }>(db, 'select day from holidays where country = $1', [site.country]);
      places.set(siteId, place = { timezone: site.timezone, holidays: new Set(days.map((d) => d.day)) });
    }
    return { slaPolicyId, slaSource, slaDueAt: computeDue(policy, reportedAt, place.timezone, place.holidays), slaStop: policy.stopAt ?? null, slaRiskHours: policy.riskHours ?? null };
  };
}

async function writeTickets(db: Db, user: User, planned: PlannedTicket[], ctx: WriteContext, batchId: number): Promise<void> {
  if (!planned.length) return;
  const usedProjectCodes = new Set(ctx.existingProjects.map((p) => p.code.toLowerCase()));
  const usedSiteCodes = new Set(ctx.existingSites.map((s) => s.code.toLowerCase()));

  const slaFor = slaCalculator(db);
  const rows: Row[] = [];
  for (const item of planned) {
    const project = await ensureProject(db, item, ctx, usedProjectCodes);
    const site = await ensureSite(db, item, ctx, usedSiteCodes);

    const visitFacts: VisitFacts[] = item.visits.map((v) => ({
      seq: v.seq, status: v.status, scheduledAt: v.scheduledAt, engineerId: v.engineerId,
      onsiteConfirmed: false, workerCount: 0, workerConfirmed: false, result: v.result, reviewStatus: v.reviewStatus,
    }));
    const partFacts: PartFacts[] = item.parts.map((p) => ({ status: p.status, deliverTo: p.deliverTo, badStatus: null }));
    const status = deriveStatus(
      { cancelledAt: item.cancelledAt, closedAt: item.closedAt, closeRequestedAt: item.closeRequestedAt },
      visitFacts, partFacts, site.onsiteConfirmRequired,
    );
    const priority = item.priority ?? 'P3';
    // 表里没有截止时间时，未结束的工单按项目和客户的规则算。历史工单不补算，以免改变以前的达成率
    const open = !item.closedAt && !item.cancelledAt && !item.closeRequestedAt;
    const sla = !item.slaDueAt && open ? await slaFor(project.id, site.id, priority, item.reportedAt) : NO_SLA;
    const slaDueAt = item.slaDueAt ?? sla.slaDueAt;
    rows.push({
      priority, ...sla,
      number: '', sr: item.sr, customerNo: item.customerNo, projectId: project.id, siteId: site.id, title: item.title, description: item.description,
      faultTypes: item.faultTypes, deviceSn: item.deviceSn, rack: item.rack, reportedAt: item.reportedAt, slaDueAt,
      overtimeCategory: item.overtimeCategory, overtimeReason: item.overtimeReason, slaExempt: item.slaExempt, exemptReason: item.exemptReason,
      slaAlerted: slaDueAt && slaDueAt.getTime() < Date.now() ? 'overdue' : null,
      status, completedAt: item.completedAt, closeRequestedAt: item.closeRequestedAt, closedAt: item.closedAt,
      cancelledAt: item.cancelledAt, cancelReason: item.cancelReason, imported: true, importedVersion: 1, importBatchId: batchId, createdBy: user.id,
    });
  }

  const numbers = await nextNumbers(db, rows.length);
  rows.forEach((r, i) => { r.number = numbers[i]; });
  const idByNumber = new Map((await insertMany(db, 'tickets', rows)).map((t) => [t.number as string, t.id as number]));
  const idOf = (i: number) => idByNumber.get(numbers[i])!;
  await insertVisits(db, planned.flatMap((item, i) => item.visits.map((v) => ({ ticketId: idOf(i), ...v }))));
  await insertMany(db, 'parts', planned.flatMap((item, i) => item.parts.map(({ statusExplicit: _, ...p }) => ({ ticketId: idOf(i), ...p, requestedBy: user.id }))));
  await insertMany(db, 'audit_log', planned.map((_, i) => ({ ticketId: idOf(i), ticketVersion: 1, userId: user.id, action: '导入' })));
}
