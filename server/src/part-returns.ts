// 坏件和没用上的新件：谁手里还有、放进批次还给厂商、到期提醒。
import { DateTime } from 'luxon';
import { config } from './config.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { notify, roleIds } from './notify.ts';
import type { User } from './permissions.ts';

/** 还在工程师手里：坏件没有交回，或没用上的新件没有退回。x 是 parts 的别名 */
export const WITH_ENGINEER = `(x.bad_status = 'pending_return' or (x.status = 'unused' and x.returned_at is null))`;
/** 已经在我方仓库，等着还给厂商 */
export const FOR_VENDOR = `(x.bad_status is not distinct from 'in_warehouse' or (x.status = 'unused' and x.returned_at is not null and x.return_to is not distinct from 'vendor' and x.vendor_returned_at is null))`;

const MAX_ITEMS = 500;
const label = (p: Row) => `备件「${p.name}」`;
const touch = (db: Db, id: number, data: Row = {}) => update(db, 'return_batches', id, { ...data, updatedAt: new Date() });

export const ITEM_COLUMNS = `x.id, x.ticket_id, x.name, x.pn, x.qty, x.sn, x.bad_sn, x.bad_pn, x.rma_no, x.waiting_since, x.return_note,
  case when x.status = 'unused' then 'good' else 'bad' end kind, t.number, t.sr, t.summary, p.vendor, p.name project_name, s.name site_name`;
export const ITEM_FROM = `from parts x join tickets t on t.id = x.ticket_id join projects p on p.id = t.project_id join sites s on s.id = t.site_id`;

/** 待还厂商、又不在任何批次里的件 */
export const listWaiting = (vendor: string, until?: string | null) => many(pool, `select ${ITEM_COLUMNS} ${ITEM_FROM}
  where ${FOR_VENDOR} and lower(p.vendor) = lower($1) and not exists (select 1 from return_items i where i.part_id = x.id and i.live)
    and ($2::date is null or x.waiting_since is null or x.waiting_since < ($2::date + 1)::timestamp at time zone $3)
  order by x.waiting_since nulls first, x.id limit 5000`, [vendor, until ?? null, config.timezone]);

// ---------- 批次 ----------

async function nextBatchNumber(db: Db): Promise<string> {
  await db.query('select pg_advisory_xact_lock(727003)');
  const prefix = `RT${DateTime.now().setZone(config.timezone).toFormat('yyyyMMdd')}-`;
  const last = await one(db, `select max(substr(number, $2)::int) n from return_batches where number like $1`, [`${prefix}%`, prefix.length + 1]);
  return prefix + String((last?.n ?? 0) + 1).padStart(2, '0');
}

async function lockBatch(db: Db, id: number, allowed: string[]): Promise<Row> {
  const b = await one(db, 'select * from return_batches where id = $1 for update', [id]);
  if (!b) throw notFound('返还批次不存在');
  if (!allowed.includes(b.status)) {
    throw conflict('batch_state', { draft: '这个批次还没有寄出', shipped: '这个批次已经寄出，不能再增减', signed: '厂商已经签收，不能再改', cancelled: '这个批次已经取消' }[b.status as string]!);
  }
  return b;
}

/** 把几件放进批次。锁住工单后再检查，避免同时有人登记归还或放进别的批次 */
async function addItems(db: Db, batch: Row, partIds: number[]) {
  const have = (await one(db, 'select count(*)::int n from return_items where batch_id = $1 and live', [batch.id]))!.n;
  if (have + partIds.length > MAX_ITEMS) throw badRequest(`一个批次最多 ${MAX_ITEMS} 件，请分成几个批次`);
  await db.query('select id from tickets where id in (select ticket_id from parts where id = any($1::int[])) order by id for update', [partIds]);
  const rows = await many(db, `select x.id, x.name, x.status, p.vendor, ${FOR_VENDOR} waiting, t.number,
      (select b.number from return_items i join return_batches b on b.id = i.batch_id where i.part_id = x.id and i.live) batch_number
    ${ITEM_FROM} where x.id = any($1::int[])`, [partIds]);
  if (rows.length !== partIds.length) throw notFound('有备件不存在，请刷新后重选');
  for (const r of rows) {
    if (r.batchNumber) throw conflict('in_batch', `${r.number} 的${label(r)}已经在批次 ${r.batchNumber} 里`);
    if (!r.waiting) throw conflict('part_state', `${r.number} 的${label(r)}不在待还厂商的状态，请刷新后重选`);
    if (r.vendor.toLowerCase() !== batch.vendor.toLowerCase()) throw badRequest(`${r.number} 的${label(r)}是 ${r.vendor} 的，不能还给 ${batch.vendor}`);
  }
  try {
    await db.query(`insert into return_items (batch_id, part_id, kind) select $1, id, case when status = 'unused' then 'good' else 'bad' end from parts where id = any($2::int[])
      on conflict (batch_id, part_id) do update set live = true, missing_reason = null, kind = excluded.kind`, [batch.id, partIds]);
  } catch (err: any) {
    if (err.code === '23505') throw conflict('in_batch', '有备件刚被放进别的批次，请刷新后重选');
    throw err;
  }
}

export const createBatch = (user: User, input: { vendor: string; plannedOn?: string | null; note?: string | null; partIds: number[] }) => tx(async (db) => {
  const v = await one(db, 'select vendor from projects where lower(vendor) = lower($1) limit 1', [input.vendor]);
  if (!v) throw badRequest('厂商不存在');
  const b = await insert<Row>(db, 'return_batches', { number: await nextBatchNumber(db), vendor: v.vendor, plannedOn: input.plannedOn, note: input.note, createdBy: user.id });
  await addItems(db, b, input.partIds);
  return { id: b.id as number, number: b.number as string };
});
export const extendBatch = (id: number, partIds: number[]) => tx(async (db) => {
  await addItems(db, await lockBatch(db, id, ['draft']), partIds);
  await touch(db, id);
});
export const dropItem = (id: number, itemId: number) => tx(async (db) => {
  await lockBatch(db, id, ['draft']);
  const r = await db.query('delete from return_items where id = $1 and batch_id = $2', [itemId, id]);
  if (!r.rowCount) throw notFound('这一件已经不在批次里');
  await touch(db, id);
});
export const editBatch = (id: number, patch: Row) => tx(async (db) => {
  await lockBatch(db, id, ['draft', 'shipped', 'signed']);
  await touch(db, id, patch);
});
export const shipBatch = (id: number, input: { trackingNo?: string | null; shippedAt?: Date }) => tx(async (db) => {
  await lockBatch(db, id, ['draft']);
  if (!(await one(db, 'select 1 from return_items where batch_id = $1 and live limit 1', [id]))) throw badRequest('批次里还没有件');
  if (input.shippedAt && input.shippedAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('寄出时间不能晚于现在');
  await touch(db, id, { status: 'shipped', shippedAt: input.shippedAt ?? new Date(), trackingNo: input.trackingNo });
});
export const cancelBatch = (id: number, reason: string) => tx(async (db) => {
  await lockBatch(db, id, ['draft', 'shipped']);
  await db.query('update return_items set live = false where batch_id = $1', [id]);
  await touch(db, id, { status: 'cancelled', cancelReason: reason });
});

/**
 * 厂商签收。收到的件记为已还厂商，没收的退出批次、回到待还，并写进各自工单的修改记录。
 * 整批在一个事务里，按工单 id 从小到大加锁，两个批次同时签收也不会互相等待。
 */
export const signBatch = (user: User, id: number, input: { signedBy: string; signedAt?: Date; note?: string | null; missing: { itemId: number; reason: string }[] }) => tx(async (db) => {
  const b = await lockBatch(db, id, ['draft', 'shipped']);
  const signedAt = input.signedAt ?? new Date();
  if (signedAt.getTime() > Date.now() + 5 * 60_000) throw badRequest('签收时间不能晚于现在');
  await db.query(`select id from tickets where id in (select x.ticket_id from return_items i join parts x on x.id = i.part_id where i.batch_id = $1 and i.live) order by id for update`, [id]);
  const items = await many(db, `select i.id item_id, i.kind, x.id, x.ticket_id, x.name, x.bad_status, x.vendor_returned_at, t.version
    from return_items i join parts x on x.id = i.part_id join tickets t on t.id = x.ticket_id where i.batch_id = $1 and i.live order by x.ticket_id, x.id`, [id]);
  const missing = new Map(input.missing.map((m) => [m.itemId, m.reason]));
  for (const key of missing.keys()) if (!items.some((x) => x.itemId === key)) throw badRequest('没收到的件不在这个批次里，请刷新后重试');
  const got = items.filter((x) => !missing.has(x.itemId));
  if (!got.length) throw badRequest('厂商一件都没收时，请取消这个批次');

  await db.query(`update parts set bad_status = 'returned', returned_at = $2, waiting_since = null where id = any($1::int[])`, [got.filter((x) => x.kind === 'bad').map((x) => x.id), signedAt]);
  await db.query('update parts set vendor_returned_at = $2, waiting_since = null where id = any($1::int[])', [got.filter((x) => x.kind === 'good').map((x) => x.id), signedAt]);
  if (missing.size) {
    await db.query(`update return_items i set live = false, missing_reason = m.reason from json_to_recordset($1) m("itemId" int, reason text) where i.id = m."itemId"`, [JSON.stringify(input.missing)]);
  }

  const byTicket = new Map<number, Row[]>();
  for (const x of items) byTicket.set(x.ticketId, [...byTicket.get(x.ticketId) ?? [], x]);
  const audits = [...byTicket].map(([ticketId, rows]) => {
    const back = rows.filter((x) => missing.has(x.itemId));
    const changes = rows.filter((x) => !missing.has(x.itemId)).flatMap((x) => (x.kind === 'bad'
      ? [{ field: `${label(x)}.badStatus`, from: x.badStatus, to: 'returned' }, { field: `${label(x)}.returnedAt`, from: null, to: signedAt }]
      : [{ field: `${label(x)}.vendorReturnedAt`, from: null, to: signedAt }]));
    return {
      ticket_id: ticketId, ticket_version: rows[0]!.version + 1, user_id: user.id, action: '返还厂商', changes,
      note: [`批次 ${b.number}，${b.vendor} 的 ${input.signedBy} 签收`, ...back.map((x) => `${label(x)}没有收：${missing.get(x.itemId)}`)].join('；'),
    };
  });
  const rows = JSON.stringify(audits);
  await db.query('update tickets t set version = a.ticket_version, updated_at = now() from json_to_recordset($1) a(ticket_id int, ticket_version int) where t.id = a.ticket_id', [rows]);
  await db.query(`insert into audit_log (ticket_id, ticket_version, user_id, action, note, changes)
    select ticket_id, ticket_version, user_id, action, note, changes from json_to_recordset($1) a(ticket_id int, ticket_version int, user_id int, action text, note text, changes jsonb)`, [rows]);
  await touch(db, id, { status: 'signed', signedBy: input.signedBy, signedAt, note: input.note === undefined ? undefined : input.note });
  await db.query(`select pg_notify('ops', json_build_object('type', 'ticket', 'id', id)::text) from unnest($1::int[]) id`, [[...byTicket.keys()]]);
  return { returned: got.length, missing: missing.size };
});

// ---------- 扫码入库 ----------

/** 一条备件有多件时 SN 每行一个，任意一行对上都算 */
export async function findBySn(sn: string) {
  const rows = await many(pool, `select ${ITEM_COLUMNS}, x.bad_status, ${WITH_ENGINEER} waiting ${ITEM_FROM}
    where (x.status = 'used' and upper($1) = any(regexp_split_to_array(upper(x.bad_sn), '\\s*\\n\\s*'))) or (x.status = 'unused' and upper($1) = any(regexp_split_to_array(upper(x.sn), '\\s*\\n\\s*')))
    order by x.id desc limit 50`, [sn.trim()]);
  return { rows: rows.filter((r) => r.waiting), done: rows.filter((r) => !r.waiting) };
}

// ---------- 提醒 ----------

/** 每月返还日 09:00（系统时区）中，最近已经到了的那一次 */
export function lastReturnDate(day: number, now: Date): string {
  const local = DateTime.fromJSDate(now, { zone: config.timezone });
  const due = local.set({ day, hour: 9, minute: 0, second: 0, millisecond: 0 });
  return (due <= local ? due : due.minus({ months: 1 })).toISODate()!;
}
/** 设置或改了返还日：从下一次开始提醒，不补以前的 */
export const returnDayPatch = (day: number | null, now = new Date()) => ({ returnDay: day, returnReminded: day ? lastReturnDate(day, now) : null });

type Alert = { users: (number | null)[]; ticketId: number; text: string };
/** 同一个人一次有很多条时合成一条，不刷屏 */
async function send(db: Db, alerts: Alert[], summary: (n: number) => string) {
  const byUser = new Map<number, Alert[]>();
  for (const a of alerts) for (const u of new Set(a.users)) if (u) byUser.set(u, [...byUser.get(u) ?? [], a]);
  for (const [u, list] of byUser) {
    if (list.length > 5) await notify(db, [u], null, summary(list.length));
    else for (const a of list) await notify(db, [u], a.ticketId, a.text);
  }
}

/** 预计到货过期、坏件和新件久未交回、每月返还日。先更新标记再通知，多个实例同时运行也不会重复 */
export async function checkPartReminders(now = new Date()): Promise<void> {
  await tx(async (db) => {
    const keepers = await roleIds(db, 'keeper');
    // 先锁工单再改备件，和人工操作的加锁顺序一致
    const late = await many(db, `with hit as (
        select x.id from parts x join tickets t on t.id = x.ticket_id
        where x.status in ('requested','shortage','in_transit') and x.eta < $1 and x.eta_alerted is distinct from x.eta
          and t.closed_at is null and t.cancelled_at is null and not t.imported
        order by t.id for no key update of t skip locked)
      update parts x set eta_alerted = x.eta from hit, tickets t where x.id = hit.id and t.id = x.ticket_id returning x.name, t.id ticket_id, t.number, t.tam_id`, [now]);
    await send(db, late.map((p) => ({ users: [...keepers, p.tamId], ticketId: p.ticketId, text: `${p.number} 的备件「${p.name}」过了预计到货时间，还没有到` })),
      (n) => `有 ${n} 项备件过了预计到货时间还没有到，请到“备件”查看`);

    const kept = await many(db, `with hit as (
        select x.id from parts x join tickets t on t.id = x.ticket_id
        where ${WITH_ENGINEER} and x.waiting_since < $1::timestamptz - interval '3 days'
          and (x.return_alerted_at is null or x.return_alerted_at < $1::timestamptz - interval '7 days') and not t.imported
        order by t.id for no key update of t skip locked)
      update parts x set return_alerted_at = $1 from hit, tickets t where x.id = hit.id and t.id = x.ticket_id
      returning x.name, x.status, x.picked_at, x.picked_by, x.waiting_since, t.id ticket_id, t.number,
        (select v.engineer_id from visits v where v.ticket_id = t.id and v.status = 'finished' order by v.seq desc limit 1) engineer_id`, [now]);
    await send(db, kept.map((p) => ({
      // 没有领走过的件还在仓库里，不用提醒工程师
      users: [...keepers, ...(p.pickedAt || p.status === 'used' ? [p.pickedBy ?? p.engineerId] : [])], ticketId: p.ticketId,
      text: `${p.number} 的${p.status === 'used' ? '坏件' : '没用上的新件'}「${p.name}」已经 ${Math.floor((now.getTime() - p.waitingSince.getTime()) / 86400_000)} 天没有交回仓库`,
    })), (n) => `有 ${n} 件坏件或新件超过 3 天没有交回仓库`);

    for (const v of await many(db, 'select id, name, return_day, return_reminded from vendors where return_day is not null order by id for update skip locked')) {
      const due = lastReturnDate(v.returnDay, now);
      if (v.returnReminded && v.returnReminded >= due) continue;
      await db.query('update vendors set return_reminded = $2 where id = $1', [v.id, due]);
      const c = (await one(db, `select count(*) filter (where ${FOR_VENDOR} and not exists (select 1 from return_items i join return_batches b on b.id = i.batch_id where i.part_id = x.id and i.live and b.status = 'shipped'))::int waiting,
          count(*) filter (where ${WITH_ENGINEER})::int held
        ${ITEM_FROM} where lower(p.vendor) = lower($1) and x.waiting_since is not null`, [v.name]))!;
      if (c.waiting) await notify(db, keepers, null, `今天是 ${v.name} 的返还日，仓库里有 ${c.waiting} 件待还${c.held ? `，另有 ${c.held} 件还在工程师手里` : ''}`);
    }
  });
}
