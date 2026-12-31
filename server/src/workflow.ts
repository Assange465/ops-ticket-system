// 工单流程的全部规则都在这里，不访问数据库，便于测试。
// 状态不能手工修改，只能由上门、备件、审核、关单这些事实推算出来，
// 所以不会出现“两个状态对不上”或“状态被别人改回去”。
import type { Role } from './permissions.ts';

export type TicketStatus =
  | 'new' | 'waiting_parts' | 'waiting_onsite' | 'waiting_worker' | 'scheduled' | 'in_progress'
  | 'waiting_revisit' | 'pending_review' | 'rework' | 'waiting_customer' | 'closed' | 'cancelled';

export const STATUS_LABEL: Record<TicketStatus, string> = {
  new: '待派单',
  waiting_parts: '待备件',
  waiting_onsite: '待驻场确认',
  waiting_worker: '待工人',
  scheduled: '已预约',
  in_progress: '维修中',
  waiting_revisit: '待二次上门',
  pending_review: '待审核',
  rework: '退回补充',
  waiting_customer: '待客户关单',
  closed: '已结单',
  cancelled: '已取消',
};

export interface TicketFacts {
  cancelledAt: Date | null;
  closedAt: Date | null;
  closeRequestedAt: Date | null;
  remoteResolved?: boolean;
}
export interface VisitFacts {
  seq: number;
  status: 'planned' | 'in_progress' | 'finished' | 'cancelled';
  scheduledAt: Date | null;
  engineerId: number | null;
  onsiteConfirmed: boolean;
  workerCount: number;
  workerConfirmed: boolean;
  result: 'fixed' | 'revisit' | null;
  reviewStatus: 'pending' | 'approved' | 'returned' | null;
}
export interface PartFacts {
  status: string;
  deliverTo: 'warehouse' | 'site';
  badStatus: string | null;
}
export interface ClosureFacts { platform: string; status: 'pending' | 'closed' }

/** 坏件去向。前三个由现场选择，后两个由库管登记 */
export const BAD_TO = ['pending_return', 'left_onsite', 'not_required'] as const;
export type BadTo = (typeof BAD_TO)[number];
export const isDiskName = (name: string) => /硬盘|SSD|HDD|NVMe/i.test(name);

/** 离场时坏件默认怎么处理。项目规定坏硬盘不能带走时，硬盘留在现场 */
export const defaultBadTo = (part: { isDisk: boolean }, project: { badDiskStays: boolean; badPartReturn: boolean }): BadTo =>
  part.isDisk && project.badDiskStays ? 'left_onsite' : project.badPartReturn ? 'pending_return' : 'not_required';

/** 备件还没到，会挡住上门。直接送到机房且已在途的不算。 */
export const partBlocks = (p: PartFacts) =>
  p.status === 'requested' || p.status === 'shortage' || (p.status === 'in_transit' && p.deliverTo !== 'site');

export const currentVisit = <V extends VisitFacts>(visits: V[]): V | undefined =>
  visits.filter((v) => v.status !== 'cancelled').sort((a, b) => a.seq - b.seq).at(-1);

export function deriveStatus(t: TicketFacts, visits: VisitFacts[], parts: PartFacts[], siteNeedsConfirm: boolean): TicketStatus {
  if (t.cancelledAt) return 'cancelled';
  if (t.closedAt) return 'closed';
  if (t.closeRequestedAt) return 'waiting_customer';
  const blocked = parts.some(partBlocks);
  const v = currentVisit(visits);
  if (!v) return blocked ? 'waiting_parts' : 'new';
  if (v.status === 'in_progress') return 'in_progress';
  if (v.status === 'planned') {
    if (blocked) return 'waiting_parts';
    if (!v.scheduledAt || !v.engineerId) return 'new';
    if (siteNeedsConfirm && !v.onsiteConfirmed) return 'waiting_onsite';
    if (v.workerCount > 0 && !v.workerConfirmed) return 'waiting_worker';
    return 'scheduled';
  }
  if (v.result === 'fixed' && v.reviewStatus === 'pending') return 'pending_review';
  if (v.reviewStatus === 'returned') return 'rework';
  return blocked ? 'waiting_parts' : 'waiting_revisit';
}

export const WAITING_ON: Record<TicketStatus, Role | null> = {
  new: 'tam', waiting_parts: 'keeper', waiting_onsite: 'tam', waiting_worker: 'tam', scheduled: 'l1',
  in_progress: 'l1', waiting_revisit: 'tam', pending_review: 'l2', rework: 'l1', waiting_customer: 'tam',
  closed: null, cancelled: null,
};

export interface Step { key: string; label: string; state: 'done' | 'current' | 'todo' | 'skipped' }

export type RequiredPhotoKind = 'fault' | 'onsite' | 'part';
export const PHOTO_KIND_LABEL: Record<RequiredPhotoKind, string> = {
  fault: '故障照片',
  onsite: '维修过程照片',
  part: '备件照片',
};
export type ExtraFieldStage = 'create' | 'finish';
export type ExtraFieldType = 'text' | 'select' | 'date';
export interface ExtraFieldDef {
  key: string;
  label: string;
  stage: ExtraFieldStage;
  type: ExtraFieldType;
  required: boolean;
  options: string[];
  active?: boolean;
}
export interface VendorConfig {
  id: number | null;
  name: string;
  configured: boolean;
  srLabel: string;
  reviewRequired: boolean;
  requiredPhotos: RequiredPhotoKind[];
  requireNewSn: boolean;
  requireBadSn: boolean;
  closePlatforms: string[];
  extraFields: ExtraFieldDef[];
  returnDay?: number | null;
}
export function defaultVendorConfig(name = ''): VendorConfig {
  return {
    id: null,
    name,
    configured: false,
    srLabel: 'SR',
    reviewRequired: true,
    requiredPhotos: [],
    requireNewSn: true,
    requireBadSn: true,
    closePlatforms: [],
    extraFields: [],
  };
}

/** 工单顶部的进度条。二次上门会让“预约”到“审核”重新走一遍。 */
export function steps(t: TicketFacts, status: TicketStatus, visits: VisitFacts[], parts: PartFacts[], vendor?: VendorConfig): Step[] {
  const live = parts.filter((p) => p.status !== 'cancelled');
  const v = currentVisit(visits);
  const revisit = status === 'waiting_revisit' || (status === 'waiting_parts' && v?.status === 'finished');
  const active = revisit ? undefined : v;
  const finished = active?.status === 'finished';
  const reached = !!t.closeRequestedAt || !!t.closedAt;
  const remote = !!t.remoteResolved && reached;
  const skipReview = remote || (vendor ? !vendor.reviewRequired && status !== 'pending_review' && status !== 'rework' : false);
  const make = (key: string, label: string, done: boolean, na = false): Step =>
    ({ key, label, state: na ? 'skipped' : done || reached ? 'done' : 'todo' });
  const list: Step[] = [
    make('create', '建单', true),
    make('parts', '备件', live.length > 0 && !live.some(partBlocks), live.length === 0),
    make('schedule', '预约派单', !!active?.scheduledAt && !!active.engineerId, remote),
    make('worker', '工人', !!active?.workerConfirmed, remote || !active || active.workerCount === 0),
    make('onsite', '到场维修', finished, remote),
    make('review', '二线审核', finished && active?.reviewStatus === 'approved', skipReview),
    { key: 'customer', label: '客户关单', state: t.closedAt ? 'done' : 'todo' },
    { key: 'close', label: '结单', state: t.closedAt ? 'done' : 'todo' },
  ];
  if (status === 'cancelled') return list.map((s) => (s.state === 'todo' ? { ...s, state: 'skipped' } : s));
  const at: Partial<Record<TicketStatus, string>> = {
    new: 'schedule', waiting_parts: 'parts', waiting_onsite: 'schedule', waiting_worker: 'worker', scheduled: 'onsite',
    in_progress: 'onsite', waiting_revisit: 'schedule', pending_review: 'review', rework: 'onsite', waiting_customer: 'customer',
  };
  for (const s of list) if (s.key === at[status]) s.state = 'current';
  return list;
}

export interface Blocker { code: string; message: string; overridable: boolean }

/** 结单前的检查。overridable 的项目可以写明原因后跳过，其余必须先处理。 */
export function closeBlockers(
  t: TicketFacts & { overtimeCategory: string | null },
  visits: VisitFacts[], parts: PartFacts[], closures: ClosureFacts[], overdue: boolean,
): Blocker[] {
  const out: Blocker[] = [];
  const live = visits.filter((v) => v.status !== 'cancelled');
  if (!t.closeRequestedAt) out.push({ code: 'not_requested', message: '还没有申请结单：需要现场修复并通过审核，或登记远程解决', overridable: false });
  if (live.some((v) => v.status === 'in_progress')) out.push({ code: 'visit_open', message: '还有人在现场，没有离场', overridable: false });
  if (overdue && !t.overtimeCategory) out.push({ code: 'overtime_reason', message: '工单已超时，需要先填写超时原因', overridable: false });
  if (live.some((v) => v.status === 'finished' && v.reviewStatus !== 'approved')) out.push({ code: 'review', message: '有上门记录还没有通过审核', overridable: true });
  const waiting = closures.filter((c) => c.status === 'pending').map((c) => c.platform);
  if (waiting.length) out.push({ code: 'customer', message: `客户还没有关单：${waiting.join('、')}`, overridable: true });
  if (parts.some((p) => ['requested', 'shortage', 'in_transit', 'arrived', 'picked'].includes(p.status))) {
    out.push({ code: 'parts', message: '有备件还没有登记使用情况', overridable: true });
  }
  return out;
}

export interface ReviewCheck { label: string; ok: boolean }

/** 二线审核或免审核提交时逐项列出的检查结果。有不合格项时，审核通过必须写说明，免审核时不能提交。 */
export function reviewChecks(
  v: { arrivedAt: Date | null; leftAt: Date | null; findings: string | null; actionTaken: string | null; result: string | null; nextPlan: string | null },
  parts: { status: string; sn: string | null; badSn: string | null; badStatus: string | null }[],
  photos: number | { kind: string }[],
  vendor?: VendorConfig,
): ReviewCheck[] {
  const cfg = vendor ?? defaultVendorConfig();
  const used = parts.filter((p) => p.status === 'used');
  const checks: ReviewCheck[] = [
    { label: '到场和离场时间', ok: !!v.arrivedAt && !!v.leftAt },
    { label: '故障情况', ok: !!v.findings?.trim() },
    { label: v.result === 'revisit' ? '下步计划' : '解决方案', ok: !!(v.result === 'revisit' ? v.nextPlan : v.actionTaken)?.trim() },
  ];
  if (cfg.requiredPhotos.length > 0) {
    const kinds = new Set(Array.isArray(photos) ? photos.map((p) => p.kind) : []);
    for (const kind of cfg.requiredPhotos) {
      if (kind === 'part' && !used.length) continue; // 没有用到备件，就没有备件可拍
      checks.push({ label: PHOTO_KIND_LABEL[kind], ok: kinds.has(kind) });
    }
  } else {
    const photoCount = Array.isArray(photos) ? photos.length : photos;
    checks.push({ label: '现场照片', ok: photoCount > 0 });
  }
  checks.push({ label: '已取备件都登记了使用情况', ok: !parts.some((p) => p.status === 'picked') });
  if (used.length) {
    if (cfg.requireNewSn) checks.push({ label: '新件 SN', ok: used.every((p) => !!p.sn) });
    if (cfg.requireBadSn) checks.push({ label: '坏件 SN', ok: used.every((p) => !!p.badSn || p.badStatus === 'not_required') });
  }
  return checks;
}
