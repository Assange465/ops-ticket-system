// 手工待办：自己记的，或者交给别人的事。工单里等着处理的事在 todo.ts 里现算，两边互不影响。
import { DateTime } from 'luxon';
import { config } from './config.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { notify } from './notify.ts';
import { can, hasRole, visibleSql, type User } from './permissions.ts';
import { when } from './todo.ts';

export interface Input { title: string; note?: string | null; ownerId: number; ticketId?: number | null; dueAt?: Date | null }
export type View = 'open' | 'assigned' | 'done';
const LIMIT = 200;
/** 当天几点开始提醒今天到期的 */
const REMIND_HOUR = 9;
const DONE_DAYS = 30;

const live = 'm.deleted_at is null';
/** 能改和删的：创建人、TAM、管理员 */
const manages = (u: User, m: Row) => m.createdBy === u.id || hasRole(u, 'tam');
const finishes = (u: User, m: Row) => m.ownerId === u.id || manages(u, m);
const local = (d: Date) => DateTime.fromJSDate(d, { zone: config.timezone });
/** 今天到期的已经在新建时说过，不再提醒一次 */
const alertedNow = (due: Date | null | undefined, now = new Date()) => (due && local(due).hasSame(local(now), 'day') ? 'today' : null);
const byWhen = (due: Date | null | undefined) => (due ? `，截止 ${when(due)}` : '');

/** 页面重新读取。只告诉有关的人 */
async function changed(db: Db, m: Row, ...more: (number | null)[]) {
  const users = [...new Set([m.ownerId, m.createdBy, ...more])].filter(Boolean);
  await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'notice', users })]);
  if (m.ticketId) await db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'ticket', id: m.ticketId })]);
}

/** 看不到的工单只当没有关联，不给单号 */
const select = (user: User) => `
  select m.id, m.title, m.note, m.owner_id, m.due_at, m.done_at, m.version, m.created_by, m.created_at, o.name owner_name, c.name created_by_name, d.name done_by_name,
    m.ticket_id link_id, t.id ticket_id, t.number ticket_number, t.summary ticket_summary
  from manual_todos m join users o on o.id = m.owner_id join users c on c.id = m.created_by left join users d on d.id = m.done_by
    left join tickets t on t.id = m.ticket_id and $1::int is not null and ${visibleSql(user, '$1')}`;
const present = (user: User) => ({ linkId, ...m }: Row): Row => ({ ...m, ticketHidden: !!linkId && !m.ticketId, canEdit: manages(user, m), canFinish: finishes(user, m) });
const ORDER = 'm.due_at nulls last, m.id';

/** scope=role 时 TAM 和管理员能看到所有人的，其他人还是只看自己的 */
export async function list(user: User, q: { view: View; scope: 'mine' | 'role' }) {
  const all = q.scope === 'role' && hasRole(user, 'tam');
  const where = {
    open: `m.done_at is null and ${all ? 'true' : 'm.owner_id = $1'}`,
    assigned: 'm.done_at is null and m.created_by = $1 and m.owner_id <> $1',
    done: `m.done_at > now() - interval '${DONE_DAYS} days' and ${all ? 'true' : '(m.owner_id = $1 or m.created_by = $1)'}`,
  };
  const rows = await many(pool, `${select(user)} where ${live} and ${where[q.view]} order by ${q.view === 'done' ? 'm.done_at desc' : ORDER} limit ${LIMIT}`, [user.id]);
  const total = (await one(pool, `select count(*) filter (where ${where.open})::int open, count(*) filter (where ${where.assigned})::int assigned, count(*) filter (where ${where.done})::int done
    from manual_todos m where ${live}`, [user.id]))!;
  return { rows: rows.map(present(user)), total, canAssign: can(user, 'assignTodo') };
}

/** 能看到工单的人，都能看到挂在这张工单上的待办 */
export async function forTicket(user: User, ticketId: number) {
  if (!await one(pool, `select 1 from tickets t where t.id = $2 and $1::int is not null and ${visibleSql(user, '$1')}`, [user.id, ticketId])) throw notFound();
  const rows = await many(pool, `${select(user)} where ${live} and m.ticket_id = $2 order by (m.done_at is not null), ${ORDER}`, [user.id, ticketId]);
  return { rows: rows.map(present(user)), canAssign: can(user, 'assignTodo') };
}

/** 只检查这次改到的内容，原来就有的不再拦 */
async function check(db: Db, user: User, b: Input, old?: Row) {
  if (b.ownerId !== old?.ownerId || (b.ticketId ?? null) !== (old?.ticketId ?? null)) {
    const o = await one<User & { active: boolean }>(db, 'select id, username, name, roles, active from users where id = $1', [b.ownerId]);
    if (!o || (!o.active && b.ownerId !== old?.ownerId)) throw badRequest('这个责任人不存在或已停用');
    if (b.ownerId !== old?.ownerId && b.ownerId !== user.id && !can(user, 'assignTodo')) throw forbidden('一线工程师只能给自己记待办');
    if (b.ticketId) for (const [u, message] of [[user, '没有找到这张工单'], [o, `${o.name}看不到这张工单，请先派人，或者不关联工单`]] as const) {
      if (!await one(db, `select 1 from tickets t where t.id = $2 and $1::int is not null and ${visibleSql(u, '$1')}`, [u.id, b.ticketId])) throw badRequest(message);
    }
  }
  if (b.dueAt && b.dueAt.getTime() !== old?.dueAt?.getTime() && b.dueAt <= new Date()) throw badRequest('截止时间已经过了，请重新填写');
}

export const create = (user: User, b: Input) => tx(async (db) => {
  await check(db, user, b);
  const m = await insert(db, 'manual_todos', { ...b, createdBy: user.id, alerted: alertedNow(b.dueAt) });
  await notify(db, [b.ownerId], b.ticketId ?? null, `${user.name}交给你一件待办：${b.title}${byWhen(b.dueAt)}`, user.id);
  await changed(db, m);
  return { id: m.id as number };
});

async function lock(db: Db, id: number): Promise<Row> {
  const m = await one(db, `select * from manual_todos m where id = $1 and ${live} for update`, [id]);
  if (!m) throw notFound('没有找到这件待办，可能已经删除');
  return m;
}

export const edit = (user: User, id: number, version: number, input: Input) => tx(async (db) => {
  const old = await lock(db, id);
  if (!manages(user, old)) throw finishes(user, old) ? forbidden('这件事是别人交给你的，内容要请对方改') : notFound('没有找到这件待办，可能已经删除');
  if (old.doneAt) throw conflict('done', '这件待办已经完成，要改请先恢复');
  if (old.version !== version) throw conflict('changed', '这件待办刚被别人改过，请重新打开再改');
  // 没有写工单时关联保持不变
  const b = { ...input, ticketId: input.ticketId === undefined ? old.ticketId as number | null : input.ticketId };
  await check(db, user, b, old);
  const moved = b.ownerId !== old.ownerId;
  const later = (b.dueAt?.getTime() ?? 0) !== (old.dueAt?.getTime() ?? 0);
  const m = (await update(db, 'manual_todos', id, {
    title: b.title, note: b.note ?? null, ownerId: b.ownerId, ticketId: b.ticketId, dueAt: b.dueAt ?? null,
    alerted: moved || later ? alertedNow(b.dueAt) : old.alerted, version: old.version + 1, updatedBy: user.id, updatedAt: new Date(),
  }))!;
  if (moved) {
    await notify(db, [b.ownerId], m.ticketId, `${user.name}交给你一件待办：${b.title}${byWhen(b.dueAt)}`, user.id);
    await notify(db, [old.ownerId], old.ticketId, `${user.name}把待办转给了别人：${old.title}`, user.id);
  } else if (later || b.title !== old.title || (b.note ?? null) !== old.note) {
    await notify(db, [b.ownerId], m.ticketId, `${user.name}改了交给你的待办：${b.title}${later ? (b.dueAt ? byWhen(b.dueAt) : '，不再有截止时间') : ''}`, user.id);
  }
  await changed(db, m, old.ownerId);
  if (old.ticketId && old.ticketId !== m.ticketId) await changed(db, old);
  return { id };
});

/** 完成和恢复。已经是这个状态时不再重复通知 */
export const finish = (user: User, id: number, done: boolean) => tx(async (db) => {
  const old = await lock(db, id);
  if (!finishes(user, old)) throw notFound('没有找到这件待办，可能已经删除');
  if (!!old.doneAt === done) return { id };
  const m = (await update(db, 'manual_todos', id, { doneAt: done ? new Date() : null, doneBy: done ? user.id : null, version: old.version + 1, updatedBy: user.id, updatedAt: new Date() }))!;
  await notify(db, [old.createdBy, old.ownerId], old.ticketId, `${user.name}${done ? '完成了' : '恢复了'}待办：${old.title}`, user.id);
  await changed(db, m);
  return { id };
});

export const remove = (user: User, id: number) => tx(async (db) => {
  const old = await lock(db, id);
  if (!manages(user, old)) throw finishes(user, old) ? forbidden('这件事是别人交给你的，不能删除') : notFound('没有找到这件待办，可能已经删除');
  await update(db, 'manual_todos', id, { deletedAt: new Date(), deletedBy: user.id });
  if (!old.doneAt) await notify(db, [old.ownerId], old.ticketId, `${user.name}删除了交给你的待办：${old.title}`, user.id);
  await changed(db, old);
  return { id };
});

/** 到期提醒：当天早上一次，过了截止时间一次。过期时也告诉交办的人。先更新标记再通知，多个实例同时运行不会重复。 */
export async function checkManualTodos(now = new Date()): Promise<number> {
  const day = local(now);
  return tx(async (db) => {
    const due = await many(db, `
      with hit as (
        select id, case when due_at <= $1 then 'overdue' else 'today' end state from manual_todos m
        where ${live} and done_at is null and ((due_at <= $1 and alerted is distinct from 'overdue') or (due_at > $1 and due_at <= $2 and alerted is null and $3::boolean))
        order by id for update skip locked)
      update manual_todos m set alerted = hit.state from hit where m.id = hit.id returning m.*`, [now, day.endOf('day').toJSDate(), day.hour >= REMIND_HOUR]);
    for (const m of due) {
      const at = when(m.dueAt, now);
      if (m.alerted === 'today') { await notify(db, [m.ownerId], m.ticketId, `待办今天到期：${m.title}，截止 ${at}`); continue; }
      await notify(db, [m.ownerId], m.ticketId, `待办过了截止时间：${m.title}，截止 ${at}`);
      if (m.createdBy !== m.ownerId) await notify(db, [m.createdBy], m.ticketId, `你交办的事过了截止时间：${m.title}，截止 ${at}`);
    }
    return due.length;
  });
}
