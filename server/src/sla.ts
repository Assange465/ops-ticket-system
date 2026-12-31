import { DateTime } from 'luxon';
import { config } from './config.ts';

export type SlaKind = 'none' | 'hours' | 'calendar_days' | 'business_days' | 'business_hours';
export type SlaStopAt = 'closed' | 'resolved';
export type SlaSource = 'manual' | 'project' | 'customer' | 'none';

export interface SlaPolicy {
  kind: SlaKind;
  amount: number;
  cutoff: string | null;
  workdays: number[];
  serviceFrom?: string | null;
  serviceTo?: string | null;
  lateAfter?: string | null;
  stopAt?: SlaStopAt | null;
  riskHours?: number | null;
}

function parseTimeOfDay(value: string): { hour: number; minute: number; second: number; totalSeconds: number } {
  const [hour = 0, minute = 0, second = 0] = value.split(':').map(Number);
  return { hour, minute, second, totalSeconds: hour * 3600 + minute * 60 + second };
}

/**
 * 计算 SLA 截止时间，按机房当地时区。
 * - hours：报修时间加 N 小时，全天候计时
 * - calendar_days：报修后第 N 个自然日（支持 lateAfter 顺延次日）
 * - business_days：报修后第 N 个工作日，跳过非工作日和当地节假日（支持 lateAfter 顺延次日）
 * - business_hours：按每天服务时间累计 N 小时，跳过非工作日和当地节假日
 */
export function computeDue(policy: SlaPolicy | null | undefined, reportedAt: Date, timezone: string, holidays: Set<string>): Date | null {
  if (!policy || policy.kind === 'none') return null;
  const start = DateTime.fromJSDate(reportedAt, { zone: timezone });
  if (!start.isValid) throw new Error(`无法识别的时区：${timezone}`);
  if (policy.kind === 'hours') return start.plus({ hours: policy.amount }).toJSDate();

  if (policy.kind === 'business_hours') {
    if (!policy.workdays.length) throw new Error('SLA 规则没有设置工作日');
    if (!policy.serviceFrom || !policy.serviceTo) throw new Error('按服务小时计算的 SLA 规则必须设置服务时间');
    const from = parseTimeOfDay(policy.serviceFrom);
    const to = parseTimeOfDay(policy.serviceTo);
    if (from.totalSeconds >= to.totalSeconds) throw new Error('服务开始时间必须早于结束时间');

    let remainingMs = policy.amount * 3600_000;
    let curDay = start.startOf('day');
    const startMs = start.toMillis();

    for (let guard = 0; ; guard++) {
      if (guard > 10_000) throw new Error('SLA 服务时间计算超出范围，请检查工作日和节假日设置');
      if (policy.workdays.includes(curDay.weekday) && !holidays.has(curDay.toISODate()!)) {
        const winStart = curDay.set({ hour: from.hour, minute: from.minute, second: from.second, millisecond: 0 });
        const winEnd = curDay.set({ hour: to.hour, minute: to.minute, second: to.second, millisecond: 0 });
        const effStartMs = Math.max(startMs, winStart.toMillis());
        const winEndMs = winEnd.toMillis();
        if (effStartMs < winEndMs) {
          if (remainingMs <= 0) return new Date(effStartMs);
          const availMs = winEndMs - effStartMs;
          if (remainingMs <= availMs) return new Date(effStartMs + remainingMs);
          remainingMs -= availMs;
        }
      }
      curDay = curDay.plus({ days: 1 });
    }
  }

  let day = start;
  if (policy.lateAfter) {
    const late = parseTimeOfDay(policy.lateAfter);
    const threshold = start.set({ hour: late.hour, minute: late.minute, second: late.second, millisecond: 0 });
    if (start.toMillis() > threshold.toMillis()) {
      day = start.plus({ days: 1 });
    }
  }

  if (policy.kind === 'calendar_days') {
    day = day.plus({ days: policy.amount });
  } else {
    if (!policy.workdays.length) throw new Error('SLA 规则没有设置工作日');
    let left = policy.amount;
    for (let guard = 0; left > 0; guard++) {
      if (guard > 10_000) throw new Error('SLA 工作日计算超出范围，请检查节假日设置');
      day = day.plus({ days: 1 });
      if (policy.workdays.includes(day.weekday) && !holidays.has(day.toISODate()!)) left--;
    }
  }
  if (policy.cutoff) {
    const { hour, minute, second } = parseTimeOfDay(policy.cutoff);
    day = day.set({ hour, minute, second, millisecond: 0 });
  }
  return day.toJSDate();
}

export type SlaState = 'none' | 'exempt' | 'on_track' | 'at_risk' | 'overdue' | 'met' | 'missed';

export interface SlaTicket {
  slaDueAt: Date | null;
  slaExempt: boolean;
  closedAt: Date | null;
  completedAt: Date | null;
  slaStop?: SlaStopAt | null;
  slaRiskHours?: number | null;
}

export const slaStopTime = (t: SlaTicket) => ((t.slaStop ?? config.slaStop) === 'resolved' ? t.completedAt : t.closedAt);

export function slaState(t: SlaTicket, now = new Date()): SlaState {
  if (!t.slaDueAt) return 'none';
  if (t.slaExempt) return 'exempt';
  const stop = slaStopTime(t);
  if (stop) return stop <= t.slaDueAt ? 'met' : 'missed';
  const left = t.slaDueAt.getTime() - now.getTime();
  if (left < 0) return 'overdue';
  const riskHours = t.slaRiskHours ?? config.slaRiskHours;
  return left <= riskHours * 3600_000 ? 'at_risk' : 'on_track';
}

/** 与 slaState 相同的判断，用在 SQL 查询里。t 是 tickets 的别名。 */
export const slaStateSql = (() => {
  const defaultStop = config.slaStop === 'resolved' ? 't.completed_at' : 't.closed_at';
  const stopExpr = `(case when t.sla_stop = 'resolved' then t.completed_at when t.sla_stop = 'closed' then t.closed_at else ${defaultStop} end)`;
  const riskHours = Number(config.slaRiskHours);
  return `(case
    when t.sla_due_at is null then 'none'
    when t.sla_exempt then 'exempt'
    when ${stopExpr} is not null then case when ${stopExpr} <= t.sla_due_at then 'met' else 'missed' end
    when now() > t.sla_due_at then 'overdue'
    when t.sla_due_at - now() <= coalesce(t.sla_risk_hours::double precision, ${riskHours}) * interval '1 hour' then 'at_risk'
    else 'on_track' end)`;
})();
