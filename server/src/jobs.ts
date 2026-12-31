import { checkVendorAnalysisJobs } from './analysis.ts';
import { clearPersonal } from './access/personal.ts';
import { config } from './config.ts';
import { many, pool, tx } from './db.ts';
import { cleanFiles } from './knowledge/files.ts';
import { checkManualTodos } from './manual-todos.ts';
import { notify, sendWebhook, ticketLink } from './notify.ts';
import { cleanCalls } from './open/keys.ts';
import { checkPartReminders } from './part-returns.ts';
import { KEEP_DAYS } from './security.ts';
import { slaStateSql } from './sla.ts';

/**
 * SLA 预警和跟进提醒。由服务器定时执行，不依赖有人打开网页。
 * 先更新标记再发通知，同一张工单每个级别只提醒一次；多个实例同时运行也不会重复。
 */
export async function checkSla(): Promise<number> {
  const hooks: string[] = [];
  const n = await tx(async (db) => {
    const due = await many(db, `
      with hit as (
        select t.id, ${slaStateSql} state, t.sla_alerted old from tickets t
        where t.closed_at is null and t.cancelled_at is null and t.sla_due_at is not null and t.sla_alerted is distinct from 'overdue'
          and ${slaStateSql} in ('at_risk','overdue') and ${slaStateSql} is distinct from t.sla_alerted
        order by t.id for update of t skip locked)
      update tickets t set sla_alerted = hit.state from hit where t.id = hit.id
      returning t.id, t.number, t.sr, t.summary, t.tam_id, t.l2_id, hit.state, t.sla_due_at`);
    for (const t of due) {
      const people = await many<{ id: number }>(db, `select distinct c.user_id id from visits v join visit_crew c on c.visit_id = v.id where v.ticket_id = $1 and v.status in ('planned','in_progress')`, [t.id]);
      const text = t.state === 'overdue' ? `${t.number} 已超过 SLA 截止时间：${t.summary}` : `${t.number} 快到 SLA 截止时间：${t.summary}`;
      await notify(db, [t.tamId, t.l2Id, ...people.map((p) => p.id)], t.id, text);
      hooks.push(`【${t.state === 'overdue' ? 'SLA 超时' : 'SLA 快超时'}】${t.number}：${t.summary}${ticketLink(t.id)}`);
    }
    const follow = await many(db, `
      select t.id, t.number, t.follow_up_id, t.stuck_reason from tickets t
      where t.next_follow_up_at < now() and t.closed_at is null and t.cancelled_at is null
        and not exists (select 1 from notifications n where n.ticket_id = t.id and n.user_id = t.follow_up_id and n.created_at >= t.next_follow_up_at)
      for update of t skip locked`);
    for (const t of follow) await notify(db, [t.followUpId], t.id, `${t.number} 到了跟进时间：${t.stuckReason}`);
    return due.length + follow.length;
  });
  for (const h of hooks) await sendWebhook(h);
  return n;
}

export function startJobs(): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await checkSla();
      await checkPartReminders();
      await checkVendorAnalysisJobs();
      await checkManualTodos();
      if (new Date().getMinutes() === 0) { await cleanFiles(); await clearPersonal(); await cleanCalls(); }
      await pool.query('delete from sessions where expires_at < now() or last_seen_at < now() - make_interval(days => $1)', [config.sessionIdleDays]);
      await pool.query(`delete from security_log where created_at < now() - make_interval(days => $1)`, [KEEP_DAYS]);
      await pool.query(`delete from request_keys where created_at < now() - interval '1 day'`);
    } catch (err) {
      console.error('定时检查失败', (err as Error).message);
    } finally { running = false; }
  }, 60_000);
  return () => clearInterval(timer);
}
