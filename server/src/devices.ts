// 设备档案：一个 SN 一条，内容来自工单。再次报修时按 SN 带出型号和位置，并列出以前的工单
import { many, type Db } from './db.ts';

/** 工单字段对应的档案列。型号和位置没填时留着以前的 */
const COLUMNS: Record<string, string> = {
  deviceModel: 'model = coalesce(excluded.model, d.model)', projectId: 'project_id = excluded.project_id', siteId: 'site_id = excluded.site_id',
  ...Object.fromEntries(Object.entries({ room: 'room', rack: 'rack', uPosition: 'u_position' })
    .map(([k, c]) => [k, `${c} = case when excluded.site_id = d.site_id then coalesce(excluded.${c}, d.${c}) else excluded.${c} end`])),
};
const FIELDS = Object.keys(COLUMNS);

/**
 * 按这些工单更新档案。位置以这个 SN 最近一次报修为准，所以改很久以前的工单不会动已有的档案。
 * fields 是工单里改了的字段，只更新这几项，在“设备”页手工改过的其他内容不会被盖掉。不写就是全部。
 * 换了机房而没有填机柜时，不留着原来机房的机柜。
 */
export async function syncDevices(db: Db, ticketIds: number[], fields: string[] = ['deviceSn']): Promise<void> {
  if (!ticketIds.length) return;
  // 分几步查。写成一条时，数据库在大批导入途中的统计不准，会两两比对，2 万张要一分钟以上
  const sns = (await many(db, `select distinct upper(device_sn) sn from tickets where id = any($1::int[]) and btrim(device_sn) <> ''`, [ticketIds])).map((r) => r.sn as string);
  if (!sns.length) return;
  const latest = await many<{ id: number; sn: string }>(db, `
    select distinct on (upper(device_sn)) id, upper(device_sn) sn from tickets where upper(device_sn) = any($1::text[]) and cancelled_at is null
    order by upper(device_sn), reported_at desc, id desc`, [sns]);
  const given = new Set(ticketIds);
  const all = fields.includes('deviceSn');
  const cols = FIELDS.filter((f) => all || fields.includes(f) || (fields.includes('siteId') && ['room', 'rack', 'uPosition'].includes(f)));
  await db.query(`
    insert into devices as d (sn, model, project_id, site_id, room, rack, u_position)
    select device_sn, device_model, project_id, site_id, room, rack, u_position from tickets where id = any($1::int[])
    on conflict (upper(sn)) do update set ${cols.map((f) => COLUMNS[f]).join(', ')}, updated_at = now()
    where upper(d.sn) = any($2::text[])`, [latest.map((t) => t.id), latest.filter((t) => given.has(t.id)).map((t) => t.sn)]);
}

/** 一次改了很多张、每张改的字段不一样时用 */
export async function syncChanged(db: Db, tickets: { id: number; fields: string[] }[]): Promise<void> {
  const groups = new Map<string, { ids: number[]; fields: string[] }>();
  for (const t of tickets) {
    const fields = t.fields.filter((f) => DEVICE_FIELDS.includes(f)).sort();
    if (!fields.length) continue;
    const g = groups.get(fields.join()) ?? { ids: [], fields };
    g.ids.push(t.id);
    groups.set(fields.join(), g);
  }
  for (const g of groups.values()) await syncDevices(db, g.ids, g.fields);
}
export const DEVICE_FIELDS = ['deviceSn', ...FIELDS];
