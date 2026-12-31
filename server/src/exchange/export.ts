import { Readable } from 'node:stream';
import { DateTime } from 'luxon';
import { config } from '../config.ts';
import { pool } from '../db.ts';
import type { User } from '../permissions.ts';
import { engineersSql } from '../crew.ts';
import { slaStateSql } from '../sla.ts';
import { STATUS_LABEL } from '../workflow.ts';
import { ticketFilter, type listQuery } from '../routes/tickets.ts';
import type { z } from 'zod';
import { formatCsvRow } from './csv.ts';
import { EXPORT_HEADERS, PART_LABEL } from './parse.ts';

const SORT_SQL = {
  reported: 't.reported_at desc, t.id desc',
  due: 't.sla_due_at asc nulls last, t.id desc',
  updated: 't.updated_at desc, t.id desc',
};

const SLA_LABEL: Record<string, string> = {
  none: '无 SLA',
  exempt: '已豁免',
  on_track: '正常',
  at_risk: '快超时',
  overdue: '已超时',
  met: '达成',
  missed: '未达成',
};

/** 全空时留空格子，不输出一串分号 */
const joinParts = (v: string[] | null | undefined): string => (v?.some(Boolean) ? v.join('；') : '');

const fmtDate = (v: Date | string | null | undefined, tz: string): string => {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  return DateTime.fromJSDate(d, { zone: tz }).toFormat('yyyy-MM-dd HH:mm');
};

function repairStatusText(row: Record<string, any>): string {
  if (row.cancelled_at) return '工单取消';
  if (row.closed_at) return '确认结单';
  if (row.close_requested_at) return '维修完成';
  return STATUS_LABEL[row.status as keyof typeof STATUS_LABEL] ?? row.status ?? '';
}

export function exportFilename(): string {
  const day = DateTime.now().setZone(config.timezone).toISODate()!;
  return `工单-${day}.csv`;
}

export function createExportStream(user: User, filter: z.output<typeof listQuery>): Readable {
  const { where, args } = ticketFilter(user, filter);
  const tz = config.timezone;
  const order = `${SORT_SQL[filter.sort]}, v.seq asc nulls first`;

  // 每次上门一行；0 上门的工单输出一行。工单的全部备件写在第一行，多个用全角分号隔开。
  const sql = `
    select
      t.sr,
      t.customer_no,
      p.name as project_name,
      s.name as site_name,
      p.vendor,
      s.country,
      t.reported_at,
      t.sla_due_at,
      t.status,
      t.close_requested_at,
      t.closed_at,
      t.cancelled_at,
      t.fault_types,
      t.description,
      t.device_sn,
      t.rack,
      v.scheduled_at,
      nullif(concat_ws('；', ${engineersSql('v', '；')}, v.external_people), '') as engineer_name,
      v.arrived_at,
      v.left_at,
      v.findings,
      v.action_taken,
      v.next_plan,
      t.overtime_reason,
      t.sla_exempt,
      case when row_number() over (partition by t.id order by v.seq asc nulls first) = 1 then pt.part_sn end as part_sn,
      case when row_number() over (partition by t.id order by v.seq asc nulls first) = 1 then pt.part_pn end as part_pn,
      case when row_number() over (partition by t.id order by v.seq asc nulls first) = 1 then pt.bad_sn end as bad_sn,
      case when row_number() over (partition by t.id order by v.seq asc nulls first) = 1 then pt.bad_pn end as bad_pn,
      t.number,
      ${slaStateSql} as sla_state,
      t.overtime_category,
      t.priority,
      tam.name as tam_name,
      case when row_number() over (partition by t.id order by v.seq asc nulls first) = 1 then pt.part_status end as part_status
    from tickets t
    join projects p on p.id = t.project_id
    join sites s on s.id = t.site_id
    left join users tam on tam.id = t.tam_id
    left join visits v on v.ticket_id = t.id and v.status <> 'cancelled'
    left join lateral (
      select array_agg(coalesce(x.sn, '') order by x.id) part_sn, array_agg(coalesce(x.pn, '') order by x.id) part_pn,
        array_agg(coalesce(x.bad_sn, '') order by x.id) bad_sn, array_agg(coalesce(x.bad_pn, '') order by x.id) bad_pn,
        array_agg(x.status order by x.id) part_status
      from parts x
      where x.ticket_id = t.id and x.status <> 'cancelled'
    ) pt on true
    where ${where}
    order by ${order}
  `;

  async function* generate(): AsyncGenerator<string> {
    yield '\uFEFF' + formatCsvRow([...EXPORT_HEADERS]);
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('begin read only');
      await client.query(`declare ops_export_cur no scroll cursor for ${sql}`, args);
      while (true) {
        const res = await client.query('fetch 500 from ops_export_cur');
        if (!res.rows.length) break;
        let chunk = '';
        for (const r of res.rows) {
          chunk += formatCsvRow([
            r.sr,
            r.customer_no,
            r.project_name,
            r.site_name,
            r.vendor,
            r.country,
            fmtDate(r.reported_at, tz),
            fmtDate(r.sla_due_at, tz),
            repairStatusText(r),
            Array.isArray(r.fault_types) ? r.fault_types.join('、') : '',
            r.description,
            r.device_sn,
            r.rack,
            fmtDate(r.scheduled_at, tz),
            r.engineer_name,
            fmtDate(r.arrived_at, tz),
            fmtDate(r.left_at, tz),
            fmtDate(r.closed_at, tz),
            r.findings,
            r.action_taken,
            r.next_plan,
            r.overtime_reason,
            r.sla_exempt ? '是' : '否',
            joinParts(r.part_sn),
            joinParts(r.part_pn),
            joinParts(r.bad_sn),
            joinParts(r.bad_pn),
            r.number,
            SLA_LABEL[r.sla_state] ?? r.sla_state ?? '',
            r.overtime_category,
            r.tam_name,
            joinParts(r.part_status?.map((x: string) => PART_LABEL[x] ?? x)),
            r.priority,
          ]);
        }
        yield chunk;
      }
      await client.query('close ops_export_cur');
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch((e: Error) => { broken = e; });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  return Readable.from(generate());
}
