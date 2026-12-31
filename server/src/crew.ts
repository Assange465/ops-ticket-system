// 一次上门的人：主负责人、其他工程师、现场支持。谁在这次上门里、当天有没有上门，SQL 只写在这里。
import { many, one, type Db, type Row } from './db.ts';
import { badRequest } from './errors.ts';

export type CrewRole = 'lead' | 'engineer' | 'support';
export interface CrewInput { userId: number; role: CrewRole }
export interface CrewMember extends CrewInput { name: string; phone: string | null; minutes: number | null }
export const MAX_ACTUAL = 72 * 60;
export const MAX_PLANNED = 30 * 24 * 60;

/** 某次上门的人，主负责人在前。v 是 visits 的别名 */
export const crewSql = (v: string) => `(select coalesce(json_agg(json_build_object('userId', c.user_id, 'name', cu.name, 'phone', cu.phone, 'role', c.role, 'minutes', c.actual_minutes) order by c.position, c.user_id), '[]')
  from visit_crew c join users cu on cu.id = c.user_id where c.visit_id = ${v}.id)`;
/** 去现场的工程师的姓名，用顿号隔开。只有一个人时就是这个人的姓名 */
export const engineersSql = (v: string, sep = '、') => `(select string_agg(cu.name, '${sep}' order by c.position, c.user_id) from visit_crew c join users cu on cu.id = c.user_id where c.visit_id = ${v}.id and c.role <> 'support')`;
export const supportersSql = (v: string) => `(select string_agg(cu.name, '、' order by c.position, c.user_id) from visit_crew c join users cu on cu.id = c.user_id where c.visit_id = ${v}.id and c.role = 'support')`;
export const onVisitSql = (v: string, param: string) => `exists (select 1 from visit_crew oc where oc.visit_id = ${v}.id and oc.user_id = ${param}::int)`;

/** 开始和结束。到场以后用实际时间，没离场的算到现在；没填预计工时的只算开始那一刻 */
export const startSql = (v: string) => `coalesce(${v}.arrived_at, ${v}.scheduled_at)`;
export const endSql = (v: string) => `(case when ${v}.arrived_at is not null then coalesce(${v}.left_at, now()) else ${v}.scheduled_at + coalesce(${v}.planned_minutes, 0) * interval '1 minute' end)`;
/** 和某一天有没有重叠。刚好在 24:00 结束的不算第二天 */
export const onDaySql = (v: string, day: string, tz: string) => {
  const from = `${day}::date::timestamp at time zone ${tz}`;
  return `(${startSql(v)} < (${day}::date + 1)::timestamp at time zone ${tz} and (${startSql(v)} >= ${from} or ${endSql(v)} > ${from}))`;
};
/** 每个人手上和当天的上门数。现场支持不算，和以前一样。u 是 users 的别名 */
export const visitCountsSql = (day: string, tz: string) => `
  (select count(*)::int from visits v join visit_crew c on c.visit_id = v.id where c.user_id = u.id and c.role <> 'support' and v.status in ('planned','in_progress')) open_visits,
  (select count(*)::int from visits v join visit_crew c on c.visit_id = v.id where ${day}::date is not null and c.user_id = u.id and c.role <> 'support' and v.status <> 'cancelled' and ${onDaySql('v', day, tz)}) day_visits`;

export const loadCrew = async (db: Db, visitId: number): Promise<CrewMember[]> => (await one(db, `select ${crewSql('v')} crew from visits v where v.id = $1`, [visitId]))?.crew ?? [];

/** 检查名单，换算成 visits 里的两列。没有派工程师时可以只有现场支持 */
export function checkCrew(crew: CrewInput[]): { engineerId: number | null; supportId: number | null } {
  if (new Set(crew.map((c) => c.userId)).size !== crew.length) throw badRequest('同一个人不能选两次');
  const lead = crew.filter((c) => c.role === 'lead');
  if (lead.length > 1) throw badRequest('主负责人只能有一位');
  if (!lead.length && crew.some((c) => c.role === 'engineer')) throw badRequest('要选一位主负责人');
  return { engineerId: lead[0]?.userId ?? null, supportId: crew.find((c) => c.role === 'support')?.userId ?? null };
}

/** 保存全部名单。visits 的两列要先写好，数据库会同步主负责人和第一位现场支持 */
export async function saveCrew(db: Db, visitId: number, crew: CrewInput[]): Promise<void> {
  await db.query('delete from visit_crew where visit_id = $1 and not (user_id = any($2::int[]))', [visitId, crew.map((c) => c.userId)]);
  const counts = { lead: 0, engineer: 1, support: 100 };
  const rows = [...crew].sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead')).map((c) => ({ user_id: c.userId, role: c.role, position: counts[c.role]++ }));
  await db.query(`insert into visit_crew (visit_id, user_id, role, position) select $1, x.user_id, x.role, x.position from jsonb_to_recordset($2) as x(user_id int, role text, position int)
    on conflict (visit_id, user_id) do update set role = excluded.role, position = excluded.position`, [visitId, JSON.stringify(rows)]);
}

export const names = (crew: CrewMember[], role: CrewRole) => crew.filter((c) => c.role === role).map((c) => c.name).join('、') || null;
export const engineers = (v: Row): number[] => (v.crew as CrewMember[]).filter((c) => c.role !== 'support').map((c) => c.userId);
/** 去过现场的人：工程师，以及填了工时的现场支持。他们不能审核这次上门 */
export const went = (v: Row): number[] => (v.crew as CrewMember[]).filter((c) => c.role !== 'support' || c.minutes !== null).map((c) => c.userId);
export const everyone = (v: Row): number[] => (v.crew as CrewMember[]).map((c) => c.userId);
export const minutesBetween = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));

/** 这些人在这段时间里的其他上门。只提醒，不拦。没填预计工时的按 1 小时比较 */
export async function clashes(db: Db, b: { userIds: number[]; at: Date; minutes?: number | null; visitId?: number | null }) {
  return many(db, `
    select u.id user_id, u.name, t.id ticket_id, t.number, v.scheduled_at, ${startSql('v')} starts_at, v.status
    from visit_crew c join visits v on v.id = c.visit_id join tickets t on t.id = v.ticket_id join users u on u.id = c.user_id
    where c.user_id = any($1::int[]) and c.role <> 'support' and v.status in ('planned','in_progress') and t.closed_at is null and t.cancelled_at is null and v.id is distinct from $4::int
      and ${startSql('v')} < $2::timestamptz + $3::int * interval '1 minute'
      and (case when v.arrived_at is not null then greatest(now(), v.arrived_at + coalesce(v.planned_minutes, 60) * interval '1 minute') else v.scheduled_at + coalesce(v.planned_minutes, 60) * interval '1 minute' end) > $2::timestamptz
    order by u.name, starts_at limit 50`, [b.userIds, b.at, b.minutes ?? 60, b.visitId ?? null]);
}
