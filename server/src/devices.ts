// 设备档案：一个 SN 一条，内容来自工单。再次报修时按 SN 带出型号和位置，并列出以前的工单
import type { Db } from './db.ts';

/**
 * 按这些工单更新档案。位置以这个 SN 最近一次报修为准，所以改很久以前的工单不会盖掉新的位置。
 * 换了机房而没有填机柜时，不留着原来机房的机柜。
 */
export async function syncDevices(db: Db, ticketIds: number[]): Promise<void> {
  if (!ticketIds.length) return;
  await db.query(`
    insert into devices as d (sn, model, project_id, site_id, room, rack, u_position)
    select distinct on (upper(t.device_sn)) t.device_sn, t.device_model, t.project_id, t.site_id, t.room, t.rack, t.u_position
    from tickets t
    where upper(t.device_sn) in (select upper(x.device_sn) from tickets x where x.id = any($1::int[]) and btrim(x.device_sn) <> '') and t.cancelled_at is null
    order by upper(t.device_sn), t.reported_at desc, t.id desc
    on conflict (upper(sn)) do update set
      model = coalesce(excluded.model, d.model), project_id = excluded.project_id, site_id = excluded.site_id,
      room = case when excluded.site_id = d.site_id then coalesce(excluded.room, d.room) else excluded.room end,
      rack = case when excluded.site_id = d.site_id then coalesce(excluded.rack, d.rack) else excluded.rack end,
      u_position = case when excluded.site_id = d.site_id then coalesce(excluded.u_position, d.u_position) else excluded.u_position end,
      updated_at = now()`, [ticketIds]);
}
export const DEVICE_FIELDS = ['deviceSn', 'deviceModel', 'projectId', 'siteId', 'room', 'rack', 'uPosition'];
