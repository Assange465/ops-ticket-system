// 工单流程里的每个动作。权限与前置条件在这里检查，状态由 mutate 统一重算。
import { insert, many, one, update, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { freezeChecklist, missingItems } from './checklists.ts';
import { can, hasRole, isOnVisit, type Action, type User } from './permissions.ts';
import { checkCrew, engineers, everyone, loadCrew, MAX_ACTUAL, minutesBetween, names, saveCrew, went, type CrewInput } from './crew.ts';
import { notify, roleIds, sendWebhook, ticketLink } from './notify.ts';
import { splitSns } from './schemas.ts';
import { canChangeBad, loadVendorConfig, mutate, partRow, requireOpen, validateAndMergeExtra, type Ctx } from './tickets.ts';
import { slaState } from './sla.ts';
import { closeBlockers, defaultBadTo, reviewChecks, type BadTo } from './workflow.ts';

const need = (user: User, action: Action) => { if (!can(user, action)) throw forbidden(); };
const pick = (rows: Row[], id: number, what: string): Row => {
  const row = rows.find((r) => r.id === id);
  if (!row) throw notFound(`${what}不存在`);
  return row;
};
const visitLabel = (v: Row) => `第 ${v.seq} 次上门`;
const partLabel = (p: Row) => `备件「${p.name}」`;

/** 登记的时间与现在相差超过 10 分钟，视为补登，必须写说明。 */
function actualTime(at: Date | undefined, note: string | undefined): Date {
  if (!at) return new Date();
  const gap = Date.now() - at.getTime();
  if (gap < -5 * 60_000) throw badRequest('时间不能晚于现在');
  if (gap > 10 * 60_000 && !note?.trim()) throw badRequest('补登时间需要写明原因');
  return at;
}

async function checkPeople(ctx: Ctx, input: Row, crew?: CrewInput[]) {
  const ids = [...new Set([input.engineerId, input.supportId, ...(crew ?? []).map((c) => c.userId)].filter(Boolean))];
  const found = await many(ctx.db, 'select id from users where id = any($1::int[]) and active', [ids]);
  if (found.length !== ids.length) throw badRequest('选择的人员不存在或已停用');
}

/** 名单换算成 visits 的两列。只选了一位工程师和一位支持时，和直接写这两列一样 */
function splitCrew({ crew, ...input }: Row): { crew?: CrewInput[]; input: Row } {
  if (!crew) return { input };
  if (input.engineerId !== undefined || input.supportId !== undefined) throw badRequest('名单和单个工程师不能一起填');
  return { crew, input: { ...input, ...checkCrew(crew) } };
}

/** 写入其他同行的人，并记下变化。主负责人和第一位现场支持已经由那两列记过 */
async function applyCrew(ctx: Ctx, v: Row, before: Row['crew'], crew?: CrewInput[]) {
  if (crew) { await saveCrew(ctx.db, v.id, crew); v.crew = await loadCrew(ctx.db, v.id); }
  if (!v.engineerId && engineers(v).length) throw badRequest('还有其他工程师，要选一位主负责人');
  for (const [role, field] of [['engineer', '同行工程师'], ['support', '全部现场支持']] as const) {
    const [from, to] = [names(before, role), names(v.crew, role)];
    // 只有一位现场支持时，上面已经记过
    if (from !== to && (role === 'engineer' || `${from}${to}`.includes('、'))) ctx.add({ field: `${visitLabel(v)}.${field}`, from, to });
  }
}

// ---------- 上门 ----------

export function addVisit(user: User, ticketId: number, raw: Row) {
  need(user, 'schedule');
  const { crew, input } = splitCrew(raw);
  return mutate(user, ticketId, '预约上门', async (ctx) => {
    requireOpen(ctx.ticket);
    if (ctx.ticket.closeRequestedAt) throw conflict('close_requested', '工单已申请结单，需要先重新打开');
    if (ctx.visits.some((v) => v.status === 'planned' || v.status === 'in_progress')) {
      throw conflict('visit_exists', '还有一次上门没有完成，请直接改约或先取消它');
    }
    const past = ctx.visits.filter((v) => v.status === 'finished');
    if (past.length && !input.reason?.trim()) throw badRequest('再次上门需要写明原因');
    await checkPeople(ctx, input, crew);
    const v = await insert(ctx.db, 'visits', { ...input, ticketId, seq: (ctx.visits.at(-1)?.seq ?? 0) + 1 });
    v.crew = await loadCrew(ctx.db, v.id);
    ctx.add({ field: '上门', from: null, to: visitLabel(v) });
    for (const key of ['scheduledAt', 'plannedMinutes', 'engineerId', 'supportId'] as const) if (v[key]) ctx.add({ field: `${visitLabel(v)}.${key}`, from: null, to: v[key] });
    await applyCrew(ctx, v, [], crew);
    await notify(ctx.db, everyone(v), ticketId, `${ctx.ticket.number} 已派给你：${ctx.ticket.title}`, user.id);
    return { id: v.id as number };
  }, input.reason);
}

export function changeVisit(user: User, ticketId: number, visitId: number, raw: Row, note?: string) {
  need(user, 'schedule');
  const { crew, ...rest } = splitCrew(raw);
  let input = rest.input;
  return mutate(user, ticketId, '修改预约', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = pick(ctx.visits, visitId, '上门记录');
    if (v.status !== 'planned') throw conflict('visit_started', '已经到场或结束，不能再改预约');
    await checkPeople(ctx, input, crew);
    const before = { ...v };
    // 改了时间后，原来的驻场确认和工人确认不再有效
    const moved = input.scheduledAt !== undefined && input.scheduledAt?.getTime() !== v.scheduledAt?.getTime();
    if (moved) input = { onsiteConfirmed: false, workerConfirmed: false, ...input };
    await ctx.setChild('visits', v, input, visitLabel(v));
    await applyCrew(ctx, v, before.crew, crew);
    const { number, title } = ctx.ticket;
    const [now, old] = [everyone(v), everyone(before)];
    await notify(ctx.db, now.filter((id) => !old.includes(id)), ticketId, `${number} 已派给你：${title}`, user.id);
    await notify(ctx.db, old.filter((id) => !now.includes(id)), ticketId, `${number} 已改派给别人`, user.id);
    if (moved) await notify(ctx.db, now.filter((id) => old.includes(id)), ticketId, `${number} 的上门时间改了`, user.id);
  }, note);
}

export function cancelVisit(user: User, ticketId: number, visitId: number, reason: string) {
  need(user, 'schedule');
  return mutate(user, ticketId, '取消上门', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = pick(ctx.visits, visitId, '上门记录');
    if (v.status !== 'planned') throw conflict('visit_started', '已经到场或结束，不能取消');
    await ctx.setChild('visits', v, { status: 'cancelled', cancelReason: reason }, visitLabel(v));
    await notify(ctx.db, everyone(v), ticketId, `${ctx.ticket.number} 的上门已取消：${reason}`, user.id);
  }, reason);
}

const fieldAccess = (user: User, v: Row) => { if (!isOnVisit(user, v) && !can(user, 'field')) throw forbidden('只有这次上门的工程师能登记'); };

export function arrive(user: User, ticketId: number, visitId: number, at?: Date, note?: string) {
  return mutate(user, ticketId, '到场', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = pick(ctx.visits, visitId, '上门记录');
    fieldAccess(user, v);
    if (v.status === 'in_progress') throw conflict('arrived', '已经登记过到场');
    if (v.status !== 'planned') throw conflict('visit_finished', '这次上门已经结束或取消');
    if (!v.engineerId) throw conflict('no_engineer', '还没有派工程师');
    await ctx.setChild('visits', v, { status: 'in_progress', arrivedAt: actualTime(at, note) }, visitLabel(v));
    await freezeChecklist(ctx, user, v);
  }, note);
}

export interface FinishInput {
  result: 'fixed' | 'revisit'; findings: string; actionTaken?: string; nextPlan?: string; at?: Date; note?: string; checklistNote?: string | null;
  extra?: Record<string, unknown>;
  /** 每个人的实际工时（分钟）。不填时工程师按离场减到场算 */
  crew?: { userId: number; minutes: number }[];
  parts?: ({ id: number; used: boolean; sn?: string | null; badSn?: string | null; badPn?: string; badReturn?: boolean; badTo?: BadTo } & LeftInput)[];
}
interface LeftInput { reason?: string | null; handoverTo?: string | null; handoverAt?: Date | null; handoverNote?: string | null }

/** 坏件留在客户现场时，要写清交给了谁，并有签收说明或签收照片 */
async function leftOnsite(ctx: Ctx, p: Row, input: LeftInput): Promise<Row> {
  if (!input.handoverTo || !input.handoverAt) throw badRequest(`${partLabel(p)}留在现场，需要填写交给了谁和交接时间`);
  if (input.handoverAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('交接时间不能晚于现在');
  if (!input.handoverNote && !(await one(ctx.db, `select 1 from attachments where ticket_id = $1 and kind = 'handover' limit 1`, [ctx.ticket.id]))) {
    throw badRequest(`${partLabel(p)}留在现场，需要上传坏件签收照片，或填写签收说明`);
  }
  return { handoverTo: input.handoverTo, handoverAt: input.handoverAt, handoverNote: input.handoverNote ?? null };
}
const NOT_LEFT = { handoverTo: null, handoverAt: null, handoverNote: null };

async function applyUsage(ctx: Ctx, input: FinishInput, project: Row, leftAt: Date) {
  for (const u of input.parts ?? []) {
    const p = pick(ctx.parts, u.id, '备件');
    if (!['arrived', 'picked', 'used', 'unused'].includes(p.status)) throw conflict('part_state', `${partLabel(p)}还没有到货，不能登记使用`);
    if (['returned', 'in_warehouse'].includes(p.badStatus) || (p.status === 'unused' && p.returnedAt)) throw conflict('part_returned', `${partLabel(p)}已经归还，不能再改`);
    if (!u.used) {
      const since = p.status === 'unused' ? p.waitingSince ?? leftAt : leftAt;
      await ctx.setChild('parts', p, { status: 'unused', badSn: null, badPn: null, badStatus: null, badToReason: null, ...NOT_LEFT }, partLabel(p));
      await update(ctx.db, 'parts', p.id, { waitingSince: since });
      continue;
    }
    // 补充后重新提交时没有再选，就沿用上次的去向
    const to: BadTo | undefined = u.badTo ?? (u.badReturn === undefined ? p.badStatus ?? undefined : u.badReturn ? 'pending_return' : 'not_required');
    if (!to) throw badRequest(`请选择${partLabel(p)}换下来的坏件怎么处理`);
    const reason = u.reason ?? (to === p.badStatus ? p.badToReason : null);
    if (to === 'pending_return' && defaultBadTo(p as any, project as any) === 'left_onsite' && !reason) {
      throw badRequest(`按项目要求，坏硬盘留在客户现场。${partLabel(p)}要带回，请写明原因`);
    }
    const left = to !== 'left_onsite' ? NOT_LEFT : p.badStatus === to && !u.handoverTo ? {} : await leftOnsite(ctx, p, u);
    const since = to !== 'pending_return' ? null : p.badStatus === to ? p.waitingSince : leftAt;
    await ctx.setChild('parts', p, {
      status: 'used', sn: u.sn || p.sn, badSn: u.badSn || null, badPn: u.badPn || null, badStatus: to, badToReason: reason, ...left,
    }, partLabel(p));
    await update(ctx.db, 'parts', p.id, { waitingSince: since });
  }
}

/** 记下每个人的实际工时。现场支持不一定到场，没填就不算 */
async function applyHours(ctx: Ctx, v: Row, given: { userId: number; minutes: number }[], leftAt: Date) {
  const by = new Map(given.map((x) => [x.userId, x.minutes]));
  if (given.some((x) => !everyone(v).includes(x.userId))) throw badRequest('填了工时的人不在这次上门里');
  const all = Math.min(minutesBetween(v.arrivedAt, leftAt), MAX_ACTUAL);
  for (const c of v.crew) {
    const minutes = by.get(c.userId) ?? c.minutes ?? (c.role === 'support' ? null : all);
    if (minutes === c.minutes) continue;
    await ctx.db.query('update visit_crew set actual_minutes = $3 where visit_id = $1 and user_id = $2', [v.id, c.userId, minutes]);
    // 按到场和离场时间算出来的不用记，时间本身已经记了
    if (by.has(c.userId) && minutes !== all) ctx.add({ field: `${visitLabel(v)}.${c.name}的工时（分钟）`, from: c.minutes, to: minutes });
  }
  v.crew = await loadCrew(ctx.db, v.id);
}

/** 离场并提交结果。退回后重新提交也走这里，原来的到场、离场时间不变。 */
export function finish(user: User, ticketId: number, visitId: number, input: FinishInput) {
  return mutate(user, ticketId, '提交现场结果', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = pick(ctx.visits, visitId, '上门记录');
    fieldAccess(user, v);
    const redo = v.status === 'finished' && v.reviewStatus === 'returned';
    if (v.status !== 'in_progress' && !redo) throw conflict('visit_state', v.status === 'planned' ? '请先登记到场' : '这次上门已经提交过了');
    if (redo && ctx.visits.some((x) => x.seq > v.seq && x.status !== 'cancelled') && input.result !== v.result) {
      throw conflict('later_visit', '后面已经安排了新的上门，不能再改处理结果');
    }
    if (input.result === 'fixed' && !input.actionTaken?.trim()) throw badRequest('请填写解决方案');
    if (input.result === 'revisit' && !input.nextPlan?.trim()) throw badRequest('请填写下步计划');
    const project = (await one(ctx.db, 'select vendor, bad_disk_stays, bad_part_return from projects where id = $1', [ctx.ticket.projectId]))!;
    const vendor = await loadVendorConfig(ctx.db, project.vendor);
    const extraRes = validateAndMergeExtra({
      defs: vendor.extraFields,
      stage: 'finish',
      current: v.extra && typeof v.extra === 'object' ? v.extra : {},
      incoming: input.extra,
      checkRequired: true,
    });
    let leftAt = v.leftAt;
    if (!redo) {
      leftAt = actualTime(input.at, input.note);
      if (leftAt < v.arrivedAt) throw badRequest('离场时间不能早于到场时间');
    }
    const undone = [...await missingItems(ctx.db, v.id, 'onsite', 'field'), ...await missingItems(ctx.db, v.id, 'leave', 'field')];
    if (undone.length && input.result === 'fixed') throw badRequest(`检查清单还没做完：${undone.join('、')}`, { undone });
    if (undone.length && !input.checklistNote) throw badRequest(`检查清单还没做完：${undone.join('、')}。请写明原因`, { undone });
    await applyHours(ctx, v, input.crew ?? [], leftAt);
    await applyUsage(ctx, input, project, leftAt);
    const open = ctx.parts.filter((p) => p.status === 'picked');
    if (input.result === 'fixed' && open.length) throw badRequest(`请登记备件是否使用：${open.map((p) => p.name).join('、')}`);
    const basePatch = {
      status: 'finished', leftAt, result: input.result, findings: input.findings,
      actionTaken: input.actionTaken || null, nextPlan: input.nextPlan || null, checklistNote: undone.length ? input.checklistNote : null,
    };
    const saveVisitExtra = async () => {
      if (extraRes.changes.length) {
        const updated = await update(ctx.db, 'visits', v.id, { extra: JSON.stringify(extraRes.merged) });
        if (updated) v.extra = updated.extra;
        for (const c of extraRes.changes) {
          ctx.add({ field: `${visitLabel(v)}.extra.${c.key}`, label: c.label, from: c.from, to: c.to });
        }
      }
    };

    if (!vendor.reviewRequired) {
      const visitPhotos = await many<{ kind: string }>(ctx.db, 'select kind from attachments where visit_id = $1', [v.id]);
      const candidateParts = input.result === 'fixed' ? ctx.parts : ctx.parts.filter((p) => p.status !== 'picked');
      const failed = reviewChecks(
        { arrivedAt: v.arrivedAt, leftAt, findings: input.findings, actionTaken: input.actionTaken || null, result: input.result, nextPlan: input.nextPlan || null },
        candidateParts as any,
        visitPhotos,
        vendor,
      ).filter((c) => !c.ok).map((c) => c.label);
      if (failed.length) {
        throw badRequest(`按厂商设置免审核，提交前必须补齐：${failed.join('、')}`, { failed });
      }
      await ctx.setChild('visits', v, {
        ...basePatch,
        reviewStatus: 'approved', reviewNote: '按厂商设置免审核', reviewedBy: null, reviewedAt: new Date(),
      }, visitLabel(v));
      await saveVisitExtra();
      ctx.setNote(input.note ? `${input.note}；按厂商设置免审核` : '按厂商设置免审核');
      const isLast = !ctx.visits.some((x) => x.seq > v.seq && x.status !== 'cancelled');
      if (input.result === 'fixed' && isLast && !ctx.ticket.closeRequestedAt) {
        await requestClose(ctx, leftAt, input.actionTaken || null);
        await notify(ctx.db, [ctx.ticket.tamId], ticketId, `${ctx.ticket.number} 已修好（按厂商设置免审核），请跟进客户关单`, user.id);
      } else if (input.result === 'revisit') {
        await notify(ctx.db, [ctx.ticket.tamId], ticketId, `${ctx.ticket.number} 需要再次上门：${input.nextPlan}`, user.id);
      }
      return;
    }

    await ctx.setChild('visits', v, {
      ...basePatch,
      reviewStatus: 'pending', reviewNote: null, reviewedBy: null, reviewedAt: null,
    }, visitLabel(v));
    await saveVisitExtra();
    // 自己去过现场的不能审核，通知其他二线
    const others = [ctx.ticket.l2Id, v.supportId].find((id) => id && !went(v).includes(id));
    const reviewers = others ? [others] : (await roleIds(ctx.db, 'l2')).filter((id) => !went(v).includes(id));
    await notify(ctx.db, reviewers, ticketId, `${ctx.ticket.number} ${visitLabel(v)}等你审核`, user.id);
    if (input.result === 'revisit') await notify(ctx.db, [ctx.ticket.tamId], ticketId, `${ctx.ticket.number} 需要再次上门：${input.nextPlan}`, user.id);
  }, input.note);
}

export function review(user: User, ticketId: number, visitId: number, approve: boolean, note?: string) {
  need(user, 'review');
  return mutate(user, ticketId, approve ? '审核通过' : '审核退回', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = pick(ctx.visits, visitId, '上门记录');
    if (v.status !== 'finished' || v.reviewStatus !== 'pending') throw conflict('review_state', '这次上门不在待审核状态');
    if (went(v).includes(user.id) && !hasRole(user)) throw forbidden('不能审核自己的上门记录');
    if (!approve && !note?.trim()) throw badRequest('退回需要写明原因');
    if (approve) {
      const project = (await one(ctx.db, 'select vendor from projects where id = $1', [ctx.ticket.projectId]))!;
      const vendor = await loadVendorConfig(ctx.db, project.vendor);
      const visitPhotos = await many<{ kind: string }>(ctx.db, 'select kind from attachments where visit_id = $1', [v.id]);
      const last = ctx.visits.filter((x) => x.status !== 'cancelled').at(-1)?.id === v.id;
      const failed = reviewChecks(v as any, last ? (ctx.parts as any) : [], visitPhotos, vendor).filter((c) => !c.ok).map((c) => c.label);
      if (failed.length && !note?.trim()) throw badRequest(`有检查项不合格，通过需要写明原因：${failed.join('、')}`, { failed });
    }
    await ctx.setChild('visits', v, { reviewStatus: approve ? 'approved' : 'returned', reviewNote: note || null, reviewedBy: user.id, reviewedAt: new Date() }, visitLabel(v));
    const { number, tamId } = ctx.ticket;
    if (!approve) {
      await notify(ctx.db, engineers(v), ticketId, `${number} 被退回，请补充：${note}`, user.id);
      return;
    }
    const isLast = !ctx.visits.some((x) => x.seq > v.seq && x.status !== 'cancelled');
    if (v.result === 'fixed' && isLast && !ctx.ticket.closeRequestedAt) {
      await requestClose(ctx, v.leftAt, v.actionTaken);
      await notify(ctx.db, [tamId], ticketId, `${number} 已修好并通过审核，请跟进客户关单`, user.id);
    }
  }, note);
}

/** 进入“待客户关单”，并列出需要逐个确认的客户平台。 */
async function requestClose(ctx: Ctx, completedAt: Date, resolution: string | null) {
  ctx.set({ closeRequestedAt: new Date(), completedAt, resolution });
  const project = (await one(ctx.db, 'select close_platforms from projects where id = $1', [ctx.ticket.projectId]))!;
  const platforms: string[] = project.closePlatforms.length ? project.closePlatforms : ['客户'];
  for (const platform of platforms) {
    await ctx.db.query(`insert into closures (ticket_id, platform) values ($1, $2)
      on conflict (ticket_id, platform) do update set status = 'pending', closed_at = null, note = null, updated_by = null,
        submitted_at = null, submitted_by = null, submit_note = null, submit_reminded_at = null, close_reminded_at = null`, [ctx.ticket.id, platform]);
  }
}

export function resolveRemote(user: User, ticketId: number, resolution: string) {
  need(user, 'resolveRemote');
  return mutate(user, ticketId, '远程解决', async (ctx) => {
    requireOpen(ctx.ticket);
    if (ctx.ticket.closeRequestedAt) throw conflict('close_requested', '已经申请过结单');
    if (ctx.visits.some((v) => v.status === 'in_progress')) throw conflict('visit_open', '还有人在现场，请先登记离场');
    for (const v of ctx.visits.filter((x) => x.status === 'planned')) {
      await ctx.setChild('visits', v, { status: 'cancelled', cancelReason: '已远程解决' }, visitLabel(v));
      await notify(ctx.db, everyone(v), ticketId, `${ctx.ticket.number} 已远程解决，不用上门`, user.id);
    }
    ctx.set({ remoteResolved: true });
    await requestClose(ctx, new Date(), resolution);
  });
}

// ---------- 客户关单与结单 ----------

export function setClosure(user: User, ticketId: number, closureId: number, closed: boolean, at?: Date, note?: string) {
  need(user, 'customerClose');
  return mutate(user, ticketId, closed ? '客户已关单' : '撤销客户关单', async (ctx) => {
    requireOpen(ctx.ticket);
    const c = pick(ctx.closures, closureId, '关单记录');
    if (at && at.getTime() > Date.now() + 5 * 60_000) throw badRequest('时间不能晚于现在');
    await ctx.setChild('closures', c, { status: closed ? 'closed' : 'pending', closedAt: closed ? at ?? new Date() : null, note: note || null, updatedBy: user.id }, c.platform);
  }, note);
}

export function closeTicket(user: User, ticketId: number, input: { at?: Date; overrideReason?: string; overtimeCategory?: string; overtimeReason?: string }) {
  need(user, 'close');
  return mutate(user, ticketId, '确认结单', async (ctx) => {
    requireOpen(ctx.ticket);
    const t = ctx.ticket;
    const closedAt = actualTime(input.at, input.overrideReason);
    if (t.completedAt && closedAt < t.completedAt) throw badRequest('结单时间不能早于修好的时间');
    if (input.overtimeCategory) ctx.set({ overtimeCategory: input.overtimeCategory, overtimeReason: input.overtimeReason || null });
    const late = slaState({ ...(t as any), closedAt }) === 'missed';
    const blockers = closeBlockers(t as any, ctx.visits as any, ctx.parts as any, ctx.closures as any, late);
    const hard = blockers.filter((b) => !b.overridable);
    if (hard.length) throw conflict('blocked', hard.map((b) => b.message).join('；'), { blockers });
    if (blockers.length && !input.overrideReason?.trim()) throw conflict('needs_reason', blockers.map((b) => b.message).join('；'), { blockers });
    ctx.set({ closedAt, closedBy: user.id, closeOverrideReason: blockers.length ? input.overrideReason : null, stuck: null, stuckReason: null, followUpId: null, nextFollowUpAt: null });
  }, input.overrideReason);
}

export function reopen(user: User, ticketId: number, reason: string) {
  need(user, 'reopen');
  return mutate(user, ticketId, '重新打开', async (ctx) => {
    const t = ctx.ticket;
    if (t.cancelledAt) throw conflict('cancelled', '已取消的工单不能重新打开，请重新建单');
    if (!t.closedAt && !t.closeRequestedAt) throw conflict('open', '工单还没有结单');
    ctx.set({ closedAt: null, closedBy: null, closeRequestedAt: null, completedAt: null, closeOverrideReason: null, remoteResolved: false });
    await ctx.db.query('update closures set submitted_at = null, submitted_by = null, submit_note = null, submit_reminded_at = null, close_reminded_at = null where ticket_id = $1', [ticketId]);
    await notify(ctx.db, [t.tamId, t.l2Id], ticketId, `${t.number} 被重新打开：${reason}`, user.id);
  }, reason);
}

export function cancelTicket(user: User, ticketId: number, reason: string) {
  need(user, 'cancel');
  return mutate(user, ticketId, '取消工单', async (ctx) => {
    requireOpen(ctx.ticket);
    if (ctx.visits.some((v) => v.status === 'in_progress')) throw conflict('visit_open', '还有人在现场，不能取消');
    const people: number[] = [];
    for (const v of ctx.visits.filter((x) => x.status === 'planned')) {
      await ctx.setChild('visits', v, { status: 'cancelled', cancelReason: reason }, visitLabel(v));
      people.push(...everyone(v));
    }
    await settleParts(ctx);
    ctx.set({ cancelledAt: new Date(), cancelReason: reason });
    await notify(ctx.db, people, ticketId, `${ctx.ticket.number} 已取消：${reason}`, user.id);
  }, reason);
}

export async function setStuck(user: User, ticketId: number, input: { stuck: 'stuck' | 'transferred' | null; reason?: string; followUpId?: number | null; nextFollowUpAt?: Date | null }) {
  need(user, 'stuck');
  const label = input.stuck === 'transferred' ? '标记转单' : input.stuck ? '标记卡单' : '解除卡单';
  const number = await mutate(user, ticketId, label, async (ctx) => {
    requireOpen(ctx.ticket);
    if (input.stuck && (!input.reason?.trim() || !input.followUpId || !input.nextFollowUpAt)) throw badRequest('请填写原因、负责人和下次跟进时间');
    ctx.set(input.stuck
      ? { stuck: input.stuck, stuckReason: input.reason, followUpId: input.followUpId, nextFollowUpAt: input.nextFollowUpAt }
      : { stuck: null, stuckReason: null, followUpId: null, nextFollowUpAt: null });
    if (input.stuck) await notify(ctx.db, [input.followUpId, ctx.ticket.tamId], ticketId, `${ctx.ticket.number} ${label.slice(2)}，请跟进：${input.reason}`, user.id);
    return ctx.ticket.number as string;
  }, input.reason);
  if (input.stuck) void sendWebhook(`【${label.slice(2)}】${number}：${input.reason}${ticketLink(ticketId)}`);
}

// ---------- 备件 ----------

export function requestPart(user: User, ticketId: number, input: Row) {
  return mutate(user, ticketId, '申请备件', (ctx) => addPart(ctx, user, input));
}
/** 在已有的修改里申请备件，例如登记厂商回复时一起申请 */
export async function addPart(ctx: Ctx, user: User, input: Row) {
  need(user, 'requestPart');
  requireOpen(ctx.ticket);
  const p = await insert(ctx.db, 'parts', { ...partRow(input), ticketId: ctx.ticket.id, requestedBy: user.id });
  ctx.add({ field: '备件', from: null, to: `${p.name}${p.pn ? `（${p.pn}）` : ''} × ${p.qty}` });
  await notify(ctx.db, await roleIds(ctx.db, 'keeper'), ctx.ticket.id, `${ctx.ticket.number} 申请备件：${p.name} × ${p.qty}`, user.id);
  return { id: p.id as number };
}

/** 把占用的库存放回去 */
async function freeStock(ctx: Ctx, p: Row) {
  if (p.stockItemId) await ctx.db.query(`update stock_items set status = 'in_stock' where id = $1 and status = 'reserved'`, [p.stockItemId]);
}
async function releasePart(ctx: Ctx, p: Row) {
  await freeStock(ctx, p);
  await ctx.setChild('parts', p, { status: 'cancelled', stockItemId: null }, partLabel(p));
}

/**
 * 工单取消时处理还没有用掉的备件。没到货的取消；从库存分配、还没领走的放回库存；
 * 厂商发来已经到货的，和已经领走的，实物还在手里，转成“未使用”，由库管登记放回库存还是还厂商。
 */
async function settleParts(ctx: Ctx) {
  const back: Row[] = [], coming: Row[] = [];
  for (const p of ctx.parts) {
    if (p.status === 'picked' || (p.status === 'arrived' && !p.stockItemId)) {
      await ctx.setChild('parts', p, { status: 'unused' }, partLabel(p));
      await update(ctx.db, 'parts', p.id, { waitingSince: new Date() });
      back.push(p);
    } else if (['requested', 'shortage', 'in_transit', 'arrived'].includes(p.status)) {
      if (p.status === 'in_transit') coming.push(p);
      await releasePart(ctx, p);
    }
  }
  const { number, id } = ctx.ticket;
  const names = (list: Row[]) => list.map((p) => `「${p.name}」`).join('、');
  const keepers = await roleIds(ctx.db, 'keeper');
  if (coming.length) await notify(ctx.db, keepers, id, `${number} 已取消，备件${names(coming)}还在路上，请联系发货方`, ctx.user.id);
  if (back.length) await notify(ctx.db, keepers, id, `${number} 已取消，备件${names(back)}没有用上，请登记退回`, ctx.user.id);
  for (const who of new Set(back.map((p) => p.pickedBy).filter(Boolean))) await notify(ctx.db, [who], id, `${number} 已取消，请把领走的备件${names(back.filter((p) => p.pickedBy === who))}交回仓库`, ctx.user.id);
}

const NEXT: Record<string, string[]> = {
  requested: ['shortage', 'in_transit', 'arrived', 'cancelled'],
  shortage: ['requested', 'in_transit', 'arrived', 'cancelled'],
  in_transit: ['shortage', 'arrived', 'cancelled'],
  arrived: ['in_transit', 'cancelled'],
};

/** 库管处理备件：缺料、在途、到货、取消，或从库存分配 */
export async function handlePart(user: User, ticketId: number, partId: number, input: Row) {
  need(user, 'handlePart');
  let hook = '';
  await mutate(user, ticketId, '处理备件', async (ctx) => {
    requireOpen(ctx.ticket);
    const p = pick(ctx.parts, partId, '备件');
    const { number, tamId } = ctx.ticket;
    const visit = ctx.visits.filter((v) => v.status === 'planned').at(-1);
    const patch: Row = { eta: input.eta, deliverTo: input.deliverTo, note: input.note, sn: input.sn, pn: input.pn, rmaNo: input.rmaNo, isDisk: input.isDisk };
    let status: string | undefined = input.status;
    if (input.stockItemId) {
      if (!['requested', 'shortage', 'in_transit'].includes(p.status)) throw conflict('part_state', '这项备件已经到货');
      if (p.qty !== 1) throw badRequest('一条申请只能分配一件库存，请按件数分开申请');
      const item = await one(ctx.db, `update stock_items set status = 'reserved' where id = $1 and status = 'in_stock' returning *`, [input.stockItemId]);
      if (!item) throw conflict('stock_taken', '这件库存已经被占用，请刷新后重选');
      Object.assign(patch, { stockItemId: item.id, sn: item.sn, pn: item.pn });
      status = 'arrived';
    }
    if (status && status !== p.status) {
      if (!NEXT[p.status]?.includes(status)) throw conflict('part_state', '备件当前状态不能这样改，请刷新后再试');
      patch.status = status;
      patch.arrivedAt = status === 'arrived' ? new Date() : null;
      if (status !== 'arrived') { await freeStock(ctx, p); patch.stockItemId = null; }
    } else if (!NEXT[p.status]) {
      throw conflict('part_state', '备件已经取走，不能再改');
    }
    await ctx.setChild('parts', p, patch, partLabel(p));
    if (status === 'arrived') {
      await notify(ctx.db, [tamId, p.requestedBy, ...(visit ? engineers(visit) : [])], ticketId, `${number} 的备件「${p.name}」到货了`, user.id);
      hook = `【备件到货】${number}：${p.name}`;
    } else if (status === 'shortage') {
      await notify(ctx.db, [tamId, ...(visit ? engineers(visit) : [])], ticketId, `${number} 缺备件「${p.name}」`, user.id);
    }
    if (p.deliverTo === 'site' && p.status === 'in_transit' && (status || input.deliverTo)) hook = `【送到机房】${number}：${p.name} 会直接送到 ${ctx.site.name}`;
  }, input.note);
  if (hook) void sendWebhook(hook + ticketLink(ticketId));
}

/** 登记取件。工程师给自己登记；库管代为登记时要写明是谁领走的，默认是这次上门的工程师 */
export async function pickPart(user: User, ticketId: number, partId: number, input: { sn?: string | null; pickedBy?: number | null; pickedByExternal?: string | null } = {}) {
  const hook = await mutate(user, ticketId, '取备件', async (ctx) => {
    requireOpen(ctx.ticket);
    const p = pick(ctx.parts, partId, '备件');
    const active = ctx.visits.filter((v) => ['planned', 'in_progress'].includes(v.status));
    const mine = active.some((v) => isOnVisit(user, v));
    const keeper = can(user, 'handlePart');
    if (!mine && !keeper) throw forbidden('只有这次上门的工程师或库管能登记取件');
    const direct = p.deliverTo === 'site' && p.status === 'in_transit';
    if (p.status !== 'arrived' && !direct) throw conflict('part_state', p.status === 'picked' ? '已经登记过取件' : '备件还没有到货');

    if (input.pickedBy && input.pickedByExternal) throw badRequest('领件人只能选一个');
    if (!keeper && (input.pickedByExternal || (input.pickedBy && input.pickedBy !== user.id))) throw forbidden('只有库管能代别人登记取件');
    const pickedBy: number | null = input.pickedByExternal ? null : input.pickedBy ?? (mine ? user.id : active.at(-1)?.engineerId ?? user.id);
    const who = pickedBy ? (await one(ctx.db, 'select name from users where id = $1 and active', [pickedBy]))?.name : input.pickedByExternal;
    if (!who) throw badRequest('选择的领件人不存在或已停用');

    const sns = splitSns(input.sn ?? p.sn ?? '');
    if (!sns.length) throw badRequest('请先填写新件 SN，再登记取件');
    if (sns.length !== p.qty) throw badRequest(`申请了 ${p.qty} 件，填了 ${sns.length} 个 SN。每行填一个`);
    if (new Set(sns.map((x) => x.toUpperCase())).size !== sns.length) throw badRequest('SN 有重复，请核对');
    if (p.stockItemId && p.sn && sns.join('\n') !== p.sn) throw badRequest(`分配的库存 SN 是 ${p.sn}，和填写的不一致。换了一件时请让库管重新分配`);

    if (p.stockItemId) await ctx.db.query(`update stock_items set status = 'out' where id = $1`, [p.stockItemId]);
    await ctx.setChild('parts', p, {
      status: 'picked', sn: sns.join('\n'), pickedAt: new Date(), pickedBy, pickedByExternal: input.pickedByExternal || null, pickRecordedBy: user.id, arrivedAt: p.arrivedAt ?? new Date(),
    }, partLabel(p));
    ctx.add({ field: `${partLabel(p)}.领件人`, from: null, to: who });
    const text = `${who} 已取走 ${ctx.ticket.number} 的备件「${p.name}」`;
    await notify(ctx.db, [...await roleIds(ctx.db, 'keeper'), pickedBy], ticketId, text, user.id);
    return `【已取件】${ctx.ticket.number}：${who} 取走 ${p.name}`;
  });
  void sendWebhook(hook + ticketLink(ticketId));
}

/** 已经放进返还批次的件，要先从批次里拿出来才能改 */
async function notInBatch(ctx: Ctx, p: Row) {
  const b = await one(ctx.db, `select b.number from return_items i join return_batches b on b.id = i.batch_id where i.part_id = $1 and i.live`, [p.id]);
  if (b) throw conflict('in_batch', `${partLabel(p)}在返还批次 ${b.number} 里，请到“返还厂商”处理`);
}

/**
 * 登记坏件归还、没用上的新件退回。结单后也可以登记。
 * to 是 warehouse 时，坏件入库等着还厂商，新件放回自有库存；是 vendor 时，坏件已经直接还给厂商，新件入库等着还厂商。
 */
export function returnPart(user: User, ticketId: number, partId: number, input: { to?: 'warehouse' | 'vendor'; note?: string; badSn?: string | null; rmaNo?: string | null }) {
  need(user, 'handlePart');
  return mutate(user, ticketId, '归还备件', async (ctx) => {
    const p = pick(ctx.parts, partId, '备件');
    const rmaNo = input.rmaNo === undefined ? p.rmaNo : input.rmaNo;
    const returnNote = input.note || null;
    if (p.badStatus === 'pending_return' || p.badStatus === 'in_warehouse') {
      const badSn = input.badSn || p.badSn;
      if (!badSn) throw badRequest('请填写坏件 SN');
      const stay = input.to === 'warehouse';
      if (stay && p.badStatus === 'in_warehouse') throw conflict('part_state', '这件坏件已经入库了');
      await notInBatch(ctx, p);
      await ctx.setChild('parts', p, { badStatus: stay ? 'in_warehouse' : 'returned', badSn, rmaNo, returnedAt: stay ? null : new Date(), returnNote }, partLabel(p));
      await update(ctx.db, 'parts', p.id, { waitingSince: stay ? new Date() : null });
    } else if ((p.status === 'unused' && !p.returnedAt) || (ctx.ticket.closedAt && ['arrived', 'picked'].includes(p.status))) {
      // 从自有库存拿的默认放回去；厂商按 RMA 发来的默认要还
      const vendor = input.to ? input.to === 'vendor' : !p.stockItemId && !!rmaNo;
      if (p.stockItemId && !vendor) await ctx.db.query(`update stock_items set status = 'in_stock' where id = $1`, [p.stockItemId]);
      // 要还厂商的件一直是“已出库”，不会再被分配，库管系统那边也不会变回在库
      if (p.stockItemId && vendor) await ctx.db.query(`update stock_items set status = 'out' where id = $1`, [p.stockItemId]);
      // 结单时还没有登记使用情况的，也当作没用上
      await ctx.setChild('parts', p, { status: 'unused', returnedAt: new Date(), returnTo: vendor ? 'vendor' : 'stock', rmaNo, returnNote }, partLabel(p));
      await update(ctx.db, 'parts', p.id, { waitingSince: vendor ? new Date() : null });
    } else throw conflict('part_state', '没有需要归还的件');
  }, input.note);
}

/** 离场以后改坏件去向，例如客户后来又让把留在现场的坏件带走 */
export function changeBadTo(user: User, ticketId: number, partId: number, input: { badTo: BadTo; badSn?: string | null } & LeftInput) {
  return mutate(user, ticketId, '改坏件去向', async (ctx) => {
    if (!canChangeBad(user, ctx.visits)) throw forbidden();
    const p = pick(ctx.parts, partId, '备件');
    if (!p.badStatus || p.badStatus === 'returned') throw conflict('part_state', p.badStatus ? '坏件已经还给厂商' : '这项备件没有坏件');
    if (p.badStatus === 'in_warehouse' && !can(user, 'handlePart')) throw forbidden('坏件已经入库，请找库管处理');
    if (p.badStatus === input.badTo) throw conflict('part_state', '去向没有变化');
    if (!input.reason) throw badRequest('请写明原因');
    await notInBatch(ctx, p);
    const left = input.badTo === 'left_onsite' ? await leftOnsite(ctx, p, input) : NOT_LEFT;
    await ctx.setChild('parts', p, { badStatus: input.badTo, badToReason: input.reason, badSn: input.badSn ?? p.badSn, ...left }, partLabel(p));
    const wait = input.badTo === 'pending_return';
    await update(ctx.db, 'parts', p.id, { waitingSince: wait ? new Date() : null, returnAlertedAt: null });
    if (wait) await notify(ctx.db, [p.pickedBy, ...await roleIds(ctx.db, 'keeper')], ticketId, `${ctx.ticket.number} 的坏件「${p.name}」要带回归还：${input.reason}`, user.id);
  }, input.reason);
}
