import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { me } from '../auth.ts';
import { config } from '../config.ts';
import { many, one, pool } from '../db.ts';
import { badRequest, forbidden } from '../errors.ts';
import { seesAllTickets, type User } from '../permissions.ts';
import * as s from '../schemas.ts';
import { slaStateSql } from '../sla.ts';
import { statsWorkbook } from '../stats-export.ts';

const emptyToUndef = (v: unknown) => (v === '' ? undefined : v);

const statsQuery = z.strictObject({
  from: z.preprocess(emptyToUndef, s.day.optional()),
  to: z.preprocess(emptyToUndef, s.day.optional()),
  vendor: z.preprocess(emptyToUndef, z.string().trim().max(50).optional()),
  project: z.preprocess(emptyToUndef, s.id.optional()),
});

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const round1 = (n: number) => Math.round(n * 10) / 10;
const calcRate = (met: number, missed: number, overdue: number): number | null => {
  const denom = met + missed + overdue;
  return denom > 0 ? round3(met / denom) : null;
};

/** 统计页和导出共用，两边的数字才会一致 */
export async function loadStats(user: User, query: unknown) {
  if (!seesAllTickets(user)) throw forbidden();

  const q = s.parse(statsQuery, query);
  const tz = config.timezone;
  const today = DateTime.now().setZone(tz).startOf('day');
  const toStr = q.to ?? today.toISODate()!;
  const toDt = DateTime.fromISO(toStr, { zone: tz }).startOf('day');
  const fromStr = q.from ?? toDt.minus({ days: 29 }).toISODate()!;
  const fromDt = DateTime.fromISO(fromStr, { zone: tz }).startOf('day');

  if (!fromDt.isValid || !toDt.isValid) throw badRequest('日期格式不对');
  if (fromDt > toDt) throw badRequest('开始日期不能晚于结束日期');
  const inclusiveDays = Math.round(toDt.diff(fromDt, 'days').days) + 1;
  if (inclusiveDays > 400) throw badRequest('统计范围不能超过 400 天');

  const args: unknown[] = [fromStr, toStr, tz];
  const conds = [
    't.cancelled_at is null',
    't.reported_at >= $1::date::timestamp at time zone $3',
    't.reported_at < ($2::date + 1)::timestamp at time zone $3',
  ];
  if (q.vendor) conds.push(`p.vendor = $${args.push(q.vendor)}`);
  if (q.project) conds.push(`t.project_id = $${args.push(q.project)}`);
  const where = conds.join(' and ');
  const baseFrom = 'from tickets t join projects p on p.id = t.project_id';

  const [summaryRow, revisitRow, overtimeRows, faultRows, vendorRows, engineerRows, weekRows] = await Promise.all([
    one<{
      total: number;
      closed: number;
      open: number;
      met: number;
      missed: number;
      overdue: number;
      exempt: number;
      none: number;
      avgCloseHours: number | null;
    }>(
      pool,
      `select
        count(*)::int as total,
        count(*) filter (where t.closed_at is not null)::int as closed,
        count(*) filter (where t.closed_at is null)::int as open,
        count(*) filter (where ${slaStateSql} = 'met')::int as met,
        count(*) filter (where ${slaStateSql} = 'missed')::int as missed,
        count(*) filter (where ${slaStateSql} = 'overdue')::int as overdue,
        count(*) filter (where ${slaStateSql} = 'exempt')::int as exempt,
        count(*) filter (where ${slaStateSql} = 'none')::int as none,
        avg(extract(epoch from (t.closed_at - t.reported_at)) / 3600.0) filter (where t.closed_at is not null)::float8 as avg_close_hours
      ${baseFrom}
      where ${where}`,
      args,
    ),
    one<{ withFinished: number; revisited: number }>(
      pool,
      `select
        count(*) filter (where vc.finished_count >= 1)::int as with_finished,
        count(*) filter (where vc.finished_count >= 2)::int as revisited
      from (
        select t.id, count(v.id) filter (where v.status = 'finished')::int as finished_count
        ${baseFrom}
        left join visits v on v.ticket_id = t.id
        where ${where}
        group by t.id
      ) vc`,
      args,
    ),
    many<{ name: string; n: number }>(
      pool,
      `select coalesce(nullif(trim(t.overtime_category), ''), '未填写') as name, count(*)::int as n
      ${baseFrom}
      where ${where} and ${slaStateSql} in ('missed', 'overdue')
      group by 1
      order by n desc, name asc`,
      args,
    ),
    many<{ name: string; n: number }>(
      pool,
      `select trim(f) as name, count(*)::int as n
      ${baseFrom}, unnest(t.fault_types) as f
      where ${where} and trim(f) <> ''
      group by 1
      order by n desc, name asc
      limit 10`,
      args,
    ),
    many<{ name: string; n: number; met: number; missed: number; overdue: number }>(
      pool,
      `select
        p.vendor as name,
        count(*)::int as n,
        count(*) filter (where ${slaStateSql} = 'met')::int as met,
        count(*) filter (where ${slaStateSql} = 'missed')::int as missed,
        count(*) filter (where ${slaStateSql} = 'overdue')::int as overdue
      ${baseFrom}
      where ${where}
      group by p.vendor
      order by n desc, name asc`,
      args,
    ),
    // 每个参加的人各算一次。现场支持填了工时才算到过现场
    many<{ name: string; visits: number; revisits: number; minutes: number }>(
      pool,
      `select
        u.name as name,
        count(*)::int as visits,
        count(*) filter (where x.rn > 1)::int as revisits,
        coalesce(sum(c.actual_minutes), 0)::int as minutes
      from (
        select
          v.id,
          row_number() over (partition by v.ticket_id order by v.seq) as rn
        ${baseFrom}
        join visits v on v.ticket_id = t.id and v.status = 'finished'
        where ${where}
      ) x
      join visit_crew c on c.visit_id = x.id and (c.role <> 'support' or c.actual_minutes is not null)
      join users u on u.id = c.user_id
      group by u.id, u.name
      order by visits desc, name asc`,
      args,
    ),
    many<{ start: string; total: number; met: number; missed: number; overdue: number }>(
      pool,
      `select
        to_char(date_trunc('week', t.reported_at at time zone $3)::date, 'YYYY-MM-DD') as start,
        count(*)::int as total,
        count(*) filter (where ${slaStateSql} = 'met')::int as met,
        count(*) filter (where ${slaStateSql} = 'missed')::int as missed,
        count(*) filter (where ${slaStateSql} = 'overdue')::int as overdue
      ${baseFrom}
      where ${where}
      group by 1
      order by start asc`,
      args,
    ),
  ]);

  const sRow = summaryRow ?? { total: 0, closed: 0, open: 0, met: 0, missed: 0, overdue: 0, exempt: 0, none: 0, avgCloseHours: null };
  const rRow = revisitRow ?? { withFinished: 0, revisited: 0 };

  const weekMap = new Map(weekRows.map((w) => [w.start, w]));
  const firstMonday = fromDt.minus({ days: fromDt.weekday - 1 });
  const lastMonday = toDt.minus({ days: toDt.weekday - 1 });
  const weeks: { start: string; total: number; slaRate: number | null }[] = [];
  for (let d = firstMonday; d <= lastMonday; d = d.plus({ days: 7 })) {
    const start = d.toISODate()!;
    const hit = weekMap.get(start);
    if (hit) {
      weeks.push({ start, total: hit.total, slaRate: calcRate(hit.met, hit.missed, hit.overdue) });
    } else {
      weeks.push({ start, total: 0, slaRate: null });
    }
  }

  return {
    from: fromStr,
    to: toStr,
    total: sRow.total,
    closed: sRow.closed,
    open: sRow.open,
    sla: {
      met: sRow.met,
      missed: sRow.missed,
      overdue: sRow.overdue,
      exempt: sRow.exempt,
      none: sRow.none,
    },
    slaRate: calcRate(sRow.met, sRow.missed, sRow.overdue),
    revisitRate: rRow.withFinished > 0 ? round3(rRow.revisited / rRow.withFinished) : null,
    avgCloseHours: sRow.avgCloseHours === null ? null : round1(Number(sRow.avgCloseHours)),
    overtime: overtimeRows,
    faults: faultRows,
    vendors: vendorRows.map((v) => ({ name: v.name, n: v.n, slaRate: calcRate(v.met, v.missed, v.overdue) })),
    engineers: engineerRows,
    weeks,
  };
}
export type Stats = Awaited<ReturnType<typeof loadStats>>;

export default async function stats(app: FastifyInstance) {
  app.get('/stats', async (req) => {
    const { from: _from, to: _to, ...data } = await loadStats(me(req), req.query);
    return data;
  });

  app.get('/stats/export', async (req, reply) => {
    const data = await loadStats(me(req), req.query);
    const name = `统计-${data.from}至${data.to}.xlsx`;
    reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="stats.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('cache-control', 'no-store');
    return reply.send(await statsWorkbook(data));
  });
}
