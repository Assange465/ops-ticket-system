import { createHmac } from 'node:crypto';
import { config } from './config.ts';
import { many, type Db } from './db.ts';

/** 站内通知。跟随当前事务，事务回滚时不会发出。 */
export async function notify(db: Db, userIds: (number | null | undefined)[], ticketId: number | null, body: string, except?: number): Promise<void> {
  const ids = [...new Set(userIds)].filter((id): id is number => !!id && id !== except);
  if (!ids.length) return;
  await db.query(
    `insert into notifications (user_id, ticket_id, body) select id, $2, $3 from users where id = any($1) and active`, [ids, ticketId, body]);
  await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'notice', users: ids })]);
}

export async function roleIds(db: Db, role: string): Promise<number[]> {
  return (await many<{ id: number }>(db, 'select id from users where active and $1 = any(roles)', [role])).map((r) => r.id);
}

/** 群机器人消息。发送失败只记日志，不影响业务操作。 */
export async function sendWebhook(text: string, now = Date.now()): Promise<boolean> {
  if (!config.webhookUrl) return false;
  text = text.replace(/<(?=\/?at\b|@)/gi, '＜'); // 原因、备注是用户填的，不能借机器人 @ 群里的人
  let body: Record<string, unknown>;
  if (config.webhookType === 'wecom') {
    body = { msgtype: 'text', text: { content: text } };
  } else {
    body = { msg_type: 'text', content: { text } };
    if (config.webhookSecret) {
      const timestamp = String(Math.floor(now / 1000));
      body.timestamp = timestamp;
      body.sign = createHmac('sha256', `${timestamp}\n${config.webhookSecret}`).update('').digest('base64');
    }
  }
  try {
    const res = await fetch(config.webhookUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    const reply = await res.json().catch(() => ({})) as { code?: number; errcode?: number; msg?: string; errmsg?: string };
    if (!res.ok || reply.code || reply.errcode) {
      console.error('群机器人通知失败', res.status, reply.msg ?? reply.errmsg ?? '');
      return false;
    }
    return true;
  } catch (err) {
    console.error('群机器人通知失败', (err as Error).message);
    return false;
  }
}

export const ticketLink = (id: number) => (config.publicUrl ? `\n${config.publicUrl}/tickets/${id}` : '');
