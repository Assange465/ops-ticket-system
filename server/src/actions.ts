// 工单流程里的每个动作。权限与前置条件在这里检查，状态由 mutate 统一重算。
import { insert, many, one, update, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { can, hasRole, type Action, type User } from './permissions.ts';
import { notify, roleIds, sendWebhook, ticketLink } from './notify.ts';
import { loadVendorConfig, mutate, requireOpen, validateAndMergeExtra, type Ctx } from './tickets.ts';
import { slaState } from './sla.ts';
import { closeBlockers, partBlocks, reviewChecks } from './workflow.ts';

const need = (user: User, action: Action) => { if (!can(user, action)) throw forbidden(); };
const pick = (rows: Row[], id: number, what: string): Row => {
  const row = rows.find((r) => r.id === id);
  if (!row) throw notFound(`${what}不存在`);
  return row;
};
const visitLabel = (v: Row) => `第 ${v.seq} 次上门`;
const partLabel = (p: Row) => `备件「${p.name}」`;
const isOnVisit = (user: User, v: Row) => v.engineerId === user.id || v.supportId === user.id;

/** 登记的时间与现在相差超过 10 分钟，视为补登，必须写说明。 */
function actualTime(at: Date | undefined, note: string | undefined): Date {
  if (!at) return new Date();
  const gap = Date.now() - at.getTime();
  if (gap < -5 * 60_000) throw badRequest('时间不能晚于现在');
  if (gap > 10 * 60_000 && !note?.trim()) throw badRequest('补登时间需要写明原因');
  return at;
}

async function checkPeople(ctx: Ctx, input: Row) {
  for (const id of [input.engineerId, input.supportId]) {
    if (id && !(await one(ctx.db, 'select 1 from users where id = $1 and active', [id]))) throw badRequest('选择的人员不存在或已停用');
  }
}

// ---------- 上门 ----------

export function addVisit(user: User, ticketId: number, input: Row) {
  need(user, 'schedule');
  return mutate(user, ticketId, '预约上门', async (ctx) => {
    requireOpen(ctx.ticket);
    if (ctx.ticket.closeRequestedAt) throw conflict('close_requested', '工单已申请结单，需要先重新打开');
    if (ctx.visits.some((v) => v.status === 'planned' || v.status === 'in_progress')) {
      throw conflict('visit_exists', '还有一次上门没有完成，请直接改约或先取消它');
    }
    const past = ctx.visits.filter((v) => v.status === 'finished');
    if (past.length && !input.reason?.trim()) throw badRequest('再次上门需要写明原因');
    await checkPeople(ctx, input);
    const v = await insert(ctx.db, 'visits', { ...input, ticketId, seq: (ctx.visits.at(-1)?.seq ?? 0) + 1 });
    ctx.add({ field: '上门', from: null, to: visitLabel(v) });
    for (const key of ['scheduledAt', 'engineerId', 'supportId'] as const) if (v[key]) ctx.add({ field: `${visitLabel(v)}.${key}`, from: null, to: v[key] });
    await notify(ctx.db, [v.engineerId, v.supportId], ticketId, `${ctx.ticket.number} 已派给你：${ctx.ticket.title}`, user.id);
    return { id: v.id as number };
  }, input.reason);
}

export function changeVisit(user: User, ticketId: number, visitId: number, input: Row, note?: string) {
  need(user, 'schedule');
  return mutate(user, ticketId, '修改预约', async (ctx) => {
    requireOpen(ctx.ticket);
    const v = pick(ctx.visits, visitId, '上门记录');
    if (v.status !== 'planned') throw conflict('visit_started', '已经到场或结束，不能再改预约');
    await checkPeople(ctx, input);
    const before = { ...v };
    // 改了时间后，原来的驻场确认和工人确认不再有效
    const moved = input.scheduledAt !== undefined && input.scheduledAt?.getTime() !== v.scheduledAt?.getTime();
    if (moved) input = { onsiteConfirmed: false, workerConfirmed: false, ...input };
    await ctx.setChild('visits', v, input, visitLabel(v));
    const { number, title } = ctx.ticket;
    const now = [v.engineerId, v.supportId];
    const old = [before.engineerId, before.supportId];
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
    await notify(ctx.db, [v.engineerId, v.supportId], ticketId, `${ctx.ticket.number} 的上门已取消：${reason}`, user.id);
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
  }, note);
}

export interface FinishInput {
  result: 'fixed' | 'revisit'; findings: string; actionTaken?: string; nextPlan?: string; at?: Date; note?: string;
  extra?: Record<string, unknown>;
  parts?: { id: number; used: boolean; sn?: string; badSn?: string; badPn?: string; badReturn?: boolean }[];
}

async function applyUsage(ctx: Ctx, input: FinishInput) {
  for (const u of input.parts ?? []) {
    const p = pick(ctx.parts, u.id, '备件');
    if (!['arrived', 'picked', 'used', 'unused'].includes(p.status)) throw conflict('part_state', `${partLabel(p)}还没有到货，不能登记使用`);
    if (p.badStatus === 'returned') throw conflict('part_returned', `${partLabel(p)}的坏件已经归还，不能再改`);
    await ctx.setChild('parts', p, u.used
      ? { status: 'used', sn: u.sn || p.sn, badSn: u.badSn || null, badPn: u.badPn || null, badStatus: u.badReturn === false ? 'not_required' : 'pending_return' }
      : { status: 'unused', badSn: null, badPn: null, badStatus: null }, partLabel(p));
  }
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
    const project = (await one(ctx.db, 'select vendor from projects where id = $1', [ctx.ticket.projectId]))!;
    const vendor = await loadVendorConfig(ctx.db, project.vendor);
    const extraRes = validateAndMergeExtra({
      defs: vendor.extraFields,
      stage: 'finish',
      current: v.extra && typeof v.extra === 'object' ? v.extra : {},
      incoming: input.extra,
      checkRequired: true,
    });
    await applyUsage(ctx, input);
    const open = ctx.parts.filter((p) => p.status === 'picked');
    if (input.result === 'fixed' && open.length) throw badRequest(`请登记备件是否使用：${open.map((p) => p.name).join('、')}`);
    let leftAt = v.leftAt;
    if (!redo) {
      leftAt = actualTime(input.at, input.note);
      if (leftAt < v.arrivedAt) throw badRequest('离场时间不能早于到场时间');
    }
    const basePatch = {
      status: 'finished', leftAt, result: input.result, findings: input.findings,
      actionTaken: input.actionTaken || null, nextPlan: input.nextPlan || null,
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
    const reviewers = ctx.ticket.l2Id ? [ctx.ticket.l2Id] : v.supportId ? [v.supportId] : await roleIds(ctx.db, 'l2');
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
    if (isOnVisit(user, v) && v.engineerId === user.id && !hasRole(user)) throw forbidden('不能审核自己的上门记录');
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
      await notify(ctx.db, [v.engineerId], ticketId, `${number} 被退回，请补充：${note}`, user.id);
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
      on conflict (ticket_id, platform) do update set status = 'pending', closed_at = null, note = null, updated_by = null`, [ctx.ticket.id, platform]);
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
      await notify(ctx.db, [v.engineerId, v.supportId], ticketId, `${ctx.ticket.number} 已远程解决，不用上门`, user.id);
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
      people.push(v.engineerId, v.supportId);
    }
    for (const p of ctx.parts.filter((x) => partBlocks(x as any))) await releasePart(ctx, p);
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
  need(user, 'requestPart');
  return mutate(user, ticketId, '申请备件', async (ctx) => {
    requireOpen(ctx.ticket);
    const p = await insert(ctx.db, 'parts', { ...input, ticketId, requestedBy: user.id });
    ctx.add({ field: '备件', from: null, to: `${p.name}${p.pn ? `（${p.pn}）` : ''} × ${p.qty}` });
    await notify(ctx.db, await roleIds(ctx.db, 'keeper'), ticketId, `${ctx.ticket.number} 申请备件：${p.name} × ${p.qty}`, user.id);
    return { id: p.id as number };
  });
}

/** 把占用的库存放回去 */
async function freeStock(ctx: Ctx, p: Row) {
  if (p.stockItemId) await ctx.db.query(`update stock_items set status = 'in_stock' where id = $1 and status = 'reserved'`, [p.stockItemId]);
}
async function releasePart(ctx: Ctx, p: Row) {
  await freeStock(ctx, p);
  await ctx.setChild('parts', p, { status: 'cancelled', stockItemId: null }, partLabel(p));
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
    const patch: Row = { eta: input.eta, deliverTo: input.deliverTo, note: input.note, sn: input.sn, pn: input.pn };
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
      await notify(ctx.db, [tamId, p.requestedBy, visit?.engineerId], ticketId, `${number} 的备件「${p.name}」到货了`, user.id);
      hook = `【备件到货】${number}：${p.name}`;
    } else if (status === 'shortage') {
      await notify(ctx.db, [tamId, visit?.engineerId], ticketId, `${number} 缺备件「${p.name}」`, user.id);
    }
    if (p.deliverTo === 'site' && p.status === 'in_transit' && (status || input.deliverTo)) hook = `【送到机房】${number}：${p.name} 会直接送到 ${ctx.site.name}`;
  }, input.note);
  if (hook) void sendWebhook(hook + ticketLink(ticketId));
}

export async function pickPart(user: User, ticketId: number, partId: number) {
  const hook = await mutate(user, ticketId, '取备件', async (ctx) => {
    requireOpen(ctx.ticket);
    const p = pick(ctx.parts, partId, '备件');
    const mine = ctx.visits.some((v) => ['planned', 'in_progress'].includes(v.status) && isOnVisit(user, v));
    if (!mine && !can(user, 'handlePart')) throw forbidden('只有这次上门的工程师或库管能登记取件');
    const direct = p.deliverTo === 'site' && p.status === 'in_transit';
    if (p.status !== 'arrived' && !direct) throw conflict('part_state', p.status === 'picked' ? '已经登记过取件' : '备件还没有到货');
    if (p.stockItemId) await ctx.db.query(`update stock_items set status = 'out' where id = $1`, [p.stockItemId]);
    await ctx.setChild('parts', p, { status: 'picked', pickedAt: new Date(), pickedBy: user.id, arrivedAt: p.arrivedAt ?? new Date() }, partLabel(p));
    await notify(ctx.db, await roleIds(ctx.db, 'keeper'), ticketId, `${user.name} 已取走 ${ctx.ticket.number} 的备件「${p.name}」`, user.id);
    return `【已取件】${ctx.ticket.number}：${user.name} 取走 ${p.name}`;
  });
  void sendWebhook(hook + ticketLink(ticketId));
}

/** 坏件归还；没用上的新件退回库存。结单后也可以登记。 */
export function returnPart(user: User, ticketId: number, partId: number, input: { note?: string; badSn?: string }) {
  need(user, 'handlePart');
  return mutate(user, ticketId, '归还备件', async (ctx) => {
    const p = pick(ctx.parts, partId, '备件');
    if (p.badStatus === 'pending_return') {
      const badSn = input.badSn || p.badSn;
      if (!badSn) throw badRequest('请填写坏件 SN');
      await ctx.setChild('parts', p, { badStatus: 'returned', badSn, returnedAt: new Date(), returnNote: input.note || null }, partLabel(p));
    } else if (p.status === 'unused' && !p.returnedAt) {
      if (p.stockItemId) await ctx.db.query(`update stock_items set status = 'in_stock' where id = $1`, [p.stockItemId]);
      await ctx.setChild('parts', p, { returnedAt: new Date(), returnNote: input.note || null }, partLabel(p));
    } else throw conflict('part_state', '没有需要归还的件');
  }, input.note);
}
