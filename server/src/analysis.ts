import { DateTime } from 'luxon';
import { addPart } from './actions.ts';
import { insert, many, one, pool, tx, update, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { notify } from './notify.ts';
import { can, hasRole, isOnVisit, visibleSql, type User } from './permissions.ts';
import { crewSql } from './crew.ts';
import { mutate, requireOpen } from './tickets.ts';
import type { TodoSource } from './todo.ts';

export type AnalysisStatus = 'waiting' | 'answered' | 'cancelled';
export type AnalysisNextStep = 'recovered' | 'retry' | 'need_part' | 'more_logs';

export interface CreateAnalysisInput {
  visitId?: number | null;
  vendorCaseNo?: string | null;
  submittedAt?: Date;
  problem: string;
  canCollectLogs?: boolean;
  noLogReason?: string | null;
}

export interface AnswerAnalysisInput {
  conclusion: string;
  nextStep: AnalysisNextStep;
  answeredAt?: Date;
  nextProblem?: string | null;
  part?: {
    name: string;
    pn?: string | null;
    qty: number;
    deliverTo: 'warehouse' | 'site';
    note?: string | null;
  };
}

export interface SubmitClosureInput {
  submitted: boolean;
  at?: Date;
  note?: string | null;
}

const FIVE_MIN_MS = 5 * 60_000;
const FOUR_HOURS_MS = 4 * 3600_000;
const DAY_MS = 24 * 3600_000;

function checkNotFuture(at: Date, label: string) {
  if (at.getTime() > Date.now() + FIVE_MIN_MS) {
    throw badRequest(`${label}不能晚于现在`);
  }
}

function isAnalysisOperator(user: User): boolean {
  return hasRole(user, 'tam', 'l2');
}

function canSubmitForTicket(user: User, visits: Row[], visitId?: number | null): boolean {
  if (isAnalysisOperator(user)) return true;
  if (visitId) {
    const visit = visits.find((v) => v.id === visitId);
    return Boolean(visit && isOnVisit(user, visit));
  }
  return visits.some((v) => v.status !== 'cancelled' && isOnVisit(user, v));
}

function canAnswerAnalysis(user: User, analysis: Row): boolean {
  if (isAnalysisOperator(user)) return true;
  return hasRole(user, 'l1') && analysis.submittedBy === user.id;
}

export function canUploadForAnalysis(user: User, analysis: Row, visits: Row[]): boolean {
  if (isAnalysisOperator(user)) return true;
  if (hasRole(user, 'l1') && analysis.submittedBy === user.id) return true;
  if (analysis.visitId) {
    const visit = visits.find((v) => v.id === analysis.visitId);
    return Boolean(visit && isOnVisit(user, visit));
  }
  return visits.some((v) => v.status !== 'cancelled' && isOnVisit(user, v));
}

const analysisLabel = (seq: number) => `第 ${seq} 次厂商分析`;

/**
 * 提交一次厂商远程分析。
 * 同一张工单同时只能有一次 waiting 分析，由 mutate 行锁和唯一索引 vendor_analyses_one_waiting 双重保证。
 */
export async function createAnalysis(
  user: User,
  ticketId: number,
  input: CreateAnalysisInput,
): Promise<{ id: number; seq: number }> {
  const canCollectLogs = input.canCollectLogs ?? true;
  const noLogReason = canCollectLogs ? null : (input.noLogReason?.trim() || null);
  if (!canCollectLogs && !noLogReason) {
    throw badRequest('不能收集日志时必须填写原因');
  }
  const submittedAt = input.submittedAt ?? new Date();
  checkNotFuture(submittedAt, '提交时间');

  try {
    return await mutate(user, ticketId, '提交厂商分析', async (ctx) => {
      requireOpen(ctx.ticket);
      const visitId = input.visitId ?? null;
      if (visitId !== null && !ctx.visits.some((v) => v.id === visitId)) {
        throw badRequest('关联的上门记录不存在');
      }
      if (!canSubmitForTicket(user, ctx.visits, visitId)) {
        throw forbidden('只有 TAM、二线或这次上门的工程师可以提交厂商分析');
      }
      const waiting = await one<{ id: number }>(
        ctx.db,
        `select id from vendor_analyses where ticket_id = $1 and status = 'waiting'`,
        [ticketId],
      );
      if (waiting) {
        throw conflict('analysis_waiting', '已有一次厂商分析正在等待回复，请先登记回复或取消');
      }
      const maxSeq = (await one<{ n: number }>(
        ctx.db,
        'select coalesce(max(seq), 0)::int n from vendor_analyses where ticket_id = $1',
        [ticketId],
      ))!.n;
      const row = await insert(ctx.db, 'vendor_analyses', {
        ticketId,
        visitId,
        seq: maxSeq + 1,
        vendorCaseNo: input.vendorCaseNo ?? null,
        submittedAt,
        submittedBy: user.id,
        problem: input.problem,
        canCollectLogs,
        noLogReason,
        status: 'waiting',
      });
      ctx.add({
        field: '厂商分析',
        from: null,
        to: `${analysisLabel(row.seq)}${row.vendorCaseNo ? `（案例号 ${row.vendorCaseNo}）` : ''}`,
      });
      return { id: row.id as number, seq: row.seq as number };
    });
  } catch (err: any) {
    if (err.code === '23505' && (err.constraint === 'vendor_analyses_one_waiting' || err.constraint === 'vendor_analyses_ticket_id_seq_key')) {
      throw conflict('analysis_waiting', '已有一次厂商分析正在等待回复，请先登记回复或取消');
    }
    throw err;
  }
}

/** 登记厂商回复。需要补备件时在同一次保存里申请，要么都成功，要么都不生效。 */
export async function answerAnalysis(user: User, ticketId: number, analysisId: number, input: AnswerAnalysisInput) {
  const answeredAt = input.answeredAt ?? new Date();
  checkNotFuture(answeredAt, '回复时间');
  if (input.nextStep === 'need_part' && !input.part) throw badRequest('选择需要补备件时必须填写备件信息');
  return mutate(user, ticketId, '登记厂商回复', async (ctx) => {
    requireOpen(ctx.ticket);
    const row = await one(ctx.db, 'select * from vendor_analyses where id = $1 and ticket_id = $2 for update', [analysisId, ticketId]);
    if (!row) throw notFound('分析记录不存在');
    if (!canAnswerAnalysis(user, row)) throw forbidden('只有 TAM、二线或这次分析的提交人可以登记回复');
    if (row.status !== 'waiting') throw conflict('analysis_state', '这次分析已经登记过回复或已取消');
    if (answeredAt < row.submittedAt) throw badRequest('回复时间不能早于提交时间');

    const label = analysisLabel(row.seq);
    const requestedPartId = input.nextStep === 'need_part' ? (await addPart(ctx, user, input.part!)).id : null;
    await update(ctx.db, 'vendor_analyses', analysisId, {
      status: 'answered', answeredAt, conclusion: input.conclusion, nextStep: input.nextStep, answeredBy: user.id, requestedPartId,
    });
    ctx.add({ field: `${label}.status`, from: 'waiting', to: 'answered' });
    ctx.add({ field: `${label}.nextStep`, from: null, to: input.nextStep });

    let nextAnalysisId: number | null = null;
    if (input.nextStep === 'more_logs') {
      const next = await insert(ctx.db, 'vendor_analyses', {
        ticketId, visitId: row.visitId, seq: row.seq + 1, vendorCaseNo: row.vendorCaseNo, submittedAt: answeredAt, submittedBy: user.id,
        problem: input.nextProblem || row.problem,
      });
      nextAnalysisId = next.id as number;
      ctx.add({ field: '厂商分析', from: null, to: `${analysisLabel(next.seq)}（补充日志${next.vendorCaseNo ? `，案例号 ${next.vendorCaseNo}` : ''}）` });
    }
    await notify(ctx.db, [ctx.ticket.tamId, row.submittedBy], ticketId, `${ctx.ticket.number} 厂商已回复：${input.conclusion.slice(0, 100)}`, user.id);
    return { id: analysisId, status: 'answered' as const, nextStep: input.nextStep, requestedPartId, nextAnalysisId };
  });
}

/** 取消等待中的厂商分析 */
export function cancelAnalysis(user: User, ticketId: number, analysisId: number, reason: string) {
  return mutate(user, ticketId, '取消厂商分析', async (ctx) => {
    requireOpen(ctx.ticket);
    const row = await one(
      ctx.db,
      'select * from vendor_analyses where id = $1 and ticket_id = $2 for update',
      [analysisId, ticketId],
    );
    if (!row) throw notFound('分析记录不存在');
    if (!canAnswerAnalysis(user, row)) {
      throw forbidden('只有 TAM、二线或这次分析的提交人可以取消分析');
    }
    if (row.status !== 'waiting') {
      throw conflict('analysis_state', '只有等待回复的分析可以取消');
    }
    await update(ctx.db, 'vendor_analyses', analysisId, { status: 'cancelled' });
    ctx.add({ field: `${analysisLabel(row.seq)}.status`, from: 'waiting', to: 'cancelled' });
    return { id: analysisId, status: 'cancelled' as const };
  }, reason);
}

/** 查询某张工单的厂商分析列表 */
export async function listTicketAnalyses(user: User, ticketId: number, now = new Date()) {
  const ticket = await one(
    pool,
    `select t.id, t.closed_at, t.cancelled_at from tickets t where t.id = $1 and ${visibleSql(user, '$2')} and $2::int is not null`,
    [ticketId, user.id],
  );
  if (!ticket) throw notFound();

  const [rows, files, visits] = await Promise.all([
    many(
      pool,
      `select va.*, sb.name submitted_by_name, ab.name answered_by_name, v.seq visit_seq, p.name requested_part_name
       from vendor_analyses va
       left join users sb on sb.id = va.submitted_by
       left join users ab on ab.id = va.answered_by
       left join visits v on v.id = va.visit_id
       left join parts p on p.id = va.requested_part_id
       where va.ticket_id = $1
       order by va.seq asc, va.id asc`,
      [ticketId],
    ),
    many(
      pool,
      `select f.id, f.analysis_id, f.ticket_id, f.filename, f.mime, f.size, f.uploaded_by, f.created_at, u.name uploaded_by_name
       from vendor_analysis_files f
       left join users u on u.id = f.uploaded_by
       where f.ticket_id = $1
       order by f.id asc`,
      [ticketId],
    ),
    many(pool, `select v.id, v.status, ${crewSql('v')} crew from visits v where v.ticket_id = $1 order by v.seq`, [ticketId]),
  ]);

  const filesByAnalysis = new Map<number, Row[]>();
  for (const f of files) {
    const item = { ...f, size: Number(f.size) };
    const list = filesByAnalysis.get(f.analysisId);
    if (list) list.push(item);
    else filesByAnalysis.set(f.analysisId, [item]);
  }

  const open = !ticket.closedAt && !ticket.cancelledAt;
  const hasWaiting = rows.some((r) => r.status === 'waiting');
  const enriched = rows.map((r) => {
    const endMs = r.status === 'waiting' ? now.getTime() : r.answeredAt ? new Date(r.answeredAt).getTime() : now.getTime();
    const waitingMs = Math.max(0, endMs - new Date(r.submittedAt).getTime());
    return {
      ...r,
      waitingMs,
      waitingMinutes: Math.floor(waitingMs / 60_000),
      files: filesByAnalysis.get(r.id) ?? [],
      canAnswer: open && r.status === 'waiting' && canAnswerAnalysis(user, r),
      canCancel: open && r.status === 'waiting' && canAnswerAnalysis(user, r),
      canUpload: open && r.status !== 'cancelled' && canUploadForAnalysis(user, r, visits),
    };
  });

  return {
    canSubmit: open && !hasWaiting && canSubmitForTicket(user, visits, null),
    hasWaiting,
    rows: enriched,
  };
}

/** 所有正在等厂商回复的分析列表，等得最久的在前，按 visibleSql 过滤并分页 */
export async function listWaitingAnalyses(user: User, opts: { page: number; size: number; now?: Date }) {
  const now = opts.now ?? new Date();
  const where = `va.status = 'waiting' and t.closed_at is null and t.cancelled_at is null and $1::int is not null and ${visibleSql(user, '$1')}`;
  const total = (await one<{ n: number }>(
    pool,
    `select count(*)::int n from vendor_analyses va join tickets t on t.id = va.ticket_id where ${where}`,
    [user.id],
  ))!.n;

  const rows = await many(
    pool,
    `select va.id, va.ticket_id, va.visit_id, va.seq, va.vendor_case_no, va.submitted_at, va.submitted_by,
        va.problem, va.can_collect_logs, va.no_log_reason, va.status, va.reminded_count, va.last_reminded_at,
        t.number ticket_number, t.sr, t.title ticket_title, t.priority, t.status ticket_status,
        p.name project_name, p.vendor, s.name site_name, tam.name tam_name, sb.name submitted_by_name
     from vendor_analyses va
     join tickets t on t.id = va.ticket_id
     join projects p on p.id = t.project_id
     join sites s on s.id = t.site_id
     left join users tam on tam.id = t.tam_id
     left join users sb on sb.id = va.submitted_by
     where ${where}
     order by va.submitted_at asc, va.id asc
     limit $2 offset $3`,
    [user.id, opts.size, (opts.page - 1) * opts.size],
  );

  return {
    total,
    page: opts.page,
    size: opts.size,
    rows: rows.map((r) => {
      const waitingMs = Math.max(0, now.getTime() - new Date(r.submittedAt).getTime());
      return { ...r, waitingMs, waitingMinutes: Math.floor(waitingMs / 60_000) };
    }),
  };
}

// ---------- 客户平台提交跟踪 ----------

/** 登记或撤销客户平台“我方已提交” */
export function submitClosure(user: User, ticketId: number, closureId: number, input: SubmitClosureInput) {
  if (!can(user, 'customerClose')) throw forbidden();
  if (input.submitted && input.at) {
    checkNotFuture(input.at, '提交时间');
  }
  return mutate(user, ticketId, input.submitted ? '登记平台已提交' : '撤销平台提交', async (ctx) => {
    requireOpen(ctx.ticket);
    if (!ctx.ticket.closeRequestedAt) {
      throw conflict('not_waiting_customer', '工单还没有进入待客户关单阶段');
    }
    const c = ctx.closures.find((x) => x.id === closureId);
    if (!c) throw notFound('关单记录不存在');
    if (c.status === 'closed') {
      throw conflict('closure_closed', '这个平台已经关单，不能再修改提交状态');
    }
    const patch = input.submitted
      ? {
          submittedAt: input.at ?? new Date(),
          submittedBy: user.id,
          submitNote: input.note?.trim() || null,
          submitRemindedAt: null,
          closeRemindedAt: null,
        }
      : {
          submittedAt: null,
          submittedBy: null,
          submitNote: null,
          submitRemindedAt: null,
          closeRemindedAt: null,
        };
    await ctx.setChild('closures', c, patch, c.platform);
    return { id: c.id as number, submitted: input.submitted, submittedAt: patch.submittedAt };
  }, input.note);
}

// ---------- 定时提醒 ----------

/** 按机房时区计算客户平台未提交的提醒时刻：当天 20:00 前修好在当天 20:00 提醒，20:00 及以后修好在 2 小时后提醒。 */
export function closureSubmitRemindAt(completedAt: Date, timezone: string): Date {
  const local = DateTime.fromJSDate(completedAt, { zone: timezone });
  const cutoff = local.set({ hour: 20, minute: 0, second: 0, millisecond: 0 });
  if (local < cutoff) return cutoff.toJSDate();
  return local.plus({ hours: 2 }).toJSDate();
}

/** 检查等待超过 4 小时（之后每 24 小时）的厂商分析并发送站内提醒。 */
export async function checkAnalysisReminders(now = new Date()): Promise<number> {
  const firstCutoff = new Date(now.getTime() - FOUR_HOURS_MS);
  const repeatCutoff = new Date(now.getTime() - DAY_MS);

  return tx(async (db) => {
    const due = await many(
      db,
      `with hit as (
         select va.id, t.number, t.tam_id
         from vendor_analyses va
         join tickets t on t.id = va.ticket_id
         where va.status = 'waiting'
           and va.submitted_at <= $1
           and (va.last_reminded_at is null or va.last_reminded_at <= $2)
           and t.closed_at is null
           and t.cancelled_at is null
           and t.imported = false
         order by va.submitted_at asc, va.id asc
         for no key update of t skip locked
       )
       update vendor_analyses va
       set last_reminded_at = $3,
           reminded_count = va.reminded_count + 1
       from hit
       where va.id = hit.id
       returning va.id, va.ticket_id, va.seq, va.submitted_at, va.submitted_by, va.reminded_count, hit.number, hit.tam_id`,
      [firstCutoff, repeatCutoff, now],
    );

    for (const r of due) {
      const hours = Math.max(4, Math.floor((now.getTime() - new Date(r.submittedAt).getTime()) / 3600_000));
      await notify(
        db,
        [r.tamId, r.submittedBy],
        r.ticketId,
        `${r.number} 第 ${r.seq} 次厂商分析已等待 ${hours} 小时未回复，请跟进厂商`,
      );
    }
    return due.length;
  });
}

/** 检查客户平台未提交（按机房时区 20:00 / +2h）及提交后超过 24 小时未关单的工单并发送站内提醒。 */
export async function checkClosureReminders(now = new Date()): Promise<number> {
  const dayAgo = new Date(now.getTime() - DAY_MS);

  return tx(async (db) => {
    // 1. 客户平台未提交提醒（命中 tickets_waiting_closure_remind 和 closures_pending_remind）
    const unsubmitted = await many(
      db,
      `select c.id, c.ticket_id, c.platform, t.number, t.tam_id, t.completed_at, s.timezone site_timezone
       from tickets t
       join closures c on c.ticket_id = t.id
       join sites s on s.id = t.site_id
       where t.close_requested_at is not null
         and t.closed_at is null
         and t.cancelled_at is null
         and t.imported = false
         and t.completed_at is not null
         and t.completed_at <= $1
         and c.status = 'pending'
         and c.platform <> '客户'
         and c.submitted_at is null
         and c.submit_reminded_at is null
         and (
           case
             when (t.completed_at at time zone s.timezone)::time < time '20:00'
               then ((date_trunc('day', t.completed_at at time zone s.timezone) + interval '20 hours') at time zone s.timezone)
             else t.completed_at + interval '2 hours'
           end
         ) <= $1
       order by t.completed_at asc, c.id asc
       for no key update of t skip locked`,
      [now],
    );

    const submitIds = unsubmitted.map((r) => r.id as number);
    if (submitIds.length) {
      await db.query('update closures set submit_reminded_at = $1 where id = any($2)', [now, submitIds]);
      for (const r of unsubmitted) {
        await notify(
          db,
          [r.tamId],
          r.ticketId,
          `${r.number} 还未在「${r.platform}」提交结单，请尽快提交`,
        );
      }
    }

    // 2. 已提交超过 24 小时客户未关单提醒（命中 closures_submitted_pending_remind）
    const unclosed = await many(
      db,
      `with hit as (
         select c.id, c.ticket_id, c.platform, t.number, t.tam_id
         from closures c
         join tickets t on t.id = c.ticket_id
         where c.status = 'pending'
           and c.platform <> '客户'
           and c.submitted_at is not null
           and c.submitted_at <= $1
           and (c.close_reminded_at is null or c.close_reminded_at <= $1)
           and t.close_requested_at is not null
           and t.closed_at is null
           and t.cancelled_at is null
           and t.imported = false
         order by c.submitted_at asc, c.id asc
         for no key update of t skip locked
       )
       update closures c
       set close_reminded_at = $2
       from hit
       where c.id = hit.id
       returning c.id, c.ticket_id, hit.platform, hit.number, hit.tam_id`,
      [dayAgo, now],
    );

    for (const r of unclosed) {
      await notify(
        db,
        [r.tamId],
        r.ticketId,
        `${r.number} 已提交到「${r.platform}」超过 24 小时仍未关单，请跟进客户关单`,
      );
    }

    return unsubmitted.length + unclosed.length;
  });
}

/** 定时任务总入口，由 server/src/jobs.ts 定时调用。 */
export async function checkVendorAnalysisJobs(now = new Date()): Promise<number> {
  const analyses = await checkAnalysisReminders(now);
  const closures = await checkClosureReminders(now);
  return analyses + closures;
}

/** 待办：等了 4 小时还没有回复的厂商分析，由 TAM 去催 */
export const analysisTodos: TodoSource = {
  async load(db, user, ticketId) {
    const rows = await many(db, `
      select va.id, va.ticket_id, va.visit_id, va.seq, va.submitted_at, t.tam_id, tam.active tam_active
      from vendor_analyses va join tickets t on t.id = va.ticket_id left join users tam on tam.id = t.tam_id
      where va.status = 'waiting' and va.submitted_at <= now() - interval '4 hours' and t.closed_at is null and t.cancelled_at is null
        and $1::int is not null and ${visibleSql(user, '$1')} and ($2::int is null or t.id = $2)`, [user.id, ticketId ?? null]);
    return rows.map((r) => ({
      key: `vendor_analysis:${r.id}`, kind: 'vendor_analysis', ticketId: r.ticketId, visitId: r.visitId, partId: null, pausable: true, role: 'tam',
      ...(r.tamId && r.tamActive ? { owners: [r.tamId] } : { owners: [], unowned: true }), ownDeadline: null, since: r.submittedAt,
      text: `厂商分析等了 ${Math.floor((Date.now() - r.submittedAt.getTime()) / 3600_000)} 小时，还没有回复`,
    }));
  },
};
