import { readFile } from 'node:fs/promises';
import { config } from './config.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { AppError } from './errors.ts';
import { notify, roleIds, sendWebhook } from './notify.ts';

/**
 * 与库管系统 InvenTree 对接。库存以 InvenTree 为准，stock_items 是它的副本，工单只从副本里分配。
 *
 * 工单流程只改 stock_items.status，不直接请求 InvenTree，所以库管系统停机时工单照常流转。
 * 这里定时比较 status 和 synced_status：不同就推送过去（push），然后把 InvenTree 的库存读回来（pull）。
 * 被工单占用的件，状态以工单系统为准；其他件以 InvenTree 为准。
 */
// 与 docker/inventree/setup.py 里的名字一致
const OUT_LOCATION = '工单领用';
const RESERVED_STATUS = 'TICKET_RESERVED';
const OK = 10;
const PAGE = 500;
const PULL_EVERY = 60_000;

export const inventoryEnabled = () => !!config.inventoryUrl;

class InventoryError extends Error {
  /** true 表示这一件的问题，跳过它继续；false 表示连不上或没有权限，整次同步停下 */
  single: boolean;
  constructor(message: string, single = false) { super(message); this.single = single; }
}

const explain = (data: any): string => {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return data.map(explain).filter(Boolean).join('；');
  if (data && typeof data === 'object') return Object.values(data).map(explain).filter(Boolean).join('；');
  return '';
};

async function request(method: string, path: string, body?: unknown): Promise<any> {
  const token = config.inventoryToken || (config.inventoryTokenFile ? await readFile(config.inventoryTokenFile, 'utf8').catch(() => '') : '');
  if (!token.trim()) throw new InventoryError('还没有对接令牌，请检查 inventree-setup 是否执行成功');
  let res: Response;
  try {
    res = await fetch(`${config.inventoryUrl}/api/${path}`, {
      method, signal: AbortSignal.timeout(20_000), redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Token ${token.trim()}`, 'content-type': 'application/json', accept: 'application/json', 'accept-language': 'zh-hans' },
    });
  } catch { throw new InventoryError('连不上库管系统'); }
  const data: any = await res.json().catch(() => null);
  if (res.ok && data !== null) return data;
  if (res.status === 401) throw new InventoryError('对接令牌无效或已过期，请重新执行 inventree-setup');
  if (res.status === 403) throw new InventoryError('对接账号的权限不够，请重新执行 inventree-setup');
  if (res.status === 400 || res.status === 404 || res.status === 409) throw new InventoryError(explain(data).slice(0, 300) || `库管系统拒绝了请求（${res.status}）`, true);
  throw new InventoryError(`库管系统出错（${res.status}）`);
}

async function all(path: string): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await request('GET', `${path}&ordering=pk&limit=${PAGE}&offset=${offset}`);
    rows.push(...page.results);
    if (page.results.length < PAGE) {
      // 翻页过程中有增减时可能漏件，宁可这次不处理
      if (rows.length !== page.count || new Set(rows.map((r) => r.pk)).size !== rows.length) throw new InventoryError('读取时库存正在变化，下次再同步');
      return rows;
    }
  }
}

interface Refs { out: number; reserved: number }
async function refs(): Promise<Refs> {
  const [locations, statuses] = await Promise.all([request('GET', `stock/location/?name=${encodeURIComponent(OUT_LOCATION)}&limit=100`), request('GET', 'generic/status/custom/?limit=500')]);
  const out = locations.results.find((l: any) => l.parent === null && l.exclude_from_stock);
  const reserved = statuses.results.find((x: any) => x.name === RESERVED_STATUS && x.reference_status === 'StockStatus');
  if (!out || !reserved) throw new InventoryError(`库管系统里没有“${OUT_LOCATION}”库位或“已分配给工单”状态，请重新执行 inventree-setup`);
  return { out: out.pk, reserved: reserved.key };
}

// ---------- 推送：把工单里的分配、领用、退回写到库管系统 ----------

/** 说明写进库管系统的操作历史，能查到是哪张工单、谁领走的 */
async function reasonFor(item: Row): Promise<string> {
  const p = await one(pool, `select p.status, t.number, t.sr, u.name picked_by from parts p join tickets t on t.id = p.ticket_id left join users u on u.id = p.picked_by
    where p.stock_item_id = $1 order by coalesce(p.returned_at, p.picked_at, p.arrived_at) desc nulls last limit 1`, [item.id]);
  const ticket = p ? `工单 ${p.number}（${p.sr}）` : '工单';
  if (item.status === 'reserved') return `分配给${ticket}`;
  if (item.status === 'out') return `${ticket}领用${p?.pickedBy ? `，取件人 ${p.pickedBy}` : ''}`;
  return item.syncedStatus === 'out' ? `${ticket}没有用上，退回库存` : '工单取消分配';
}

async function push(r: Refs, alerts: Alert[]): Promise<void> {
  const items = await many(pool, 'select * from stock_items where inventree_id is not null and status is distinct from synced_status order by id');
  for (const x of items) {
    const notes = (await reasonFor(x)).slice(0, 500);
    const moveTo = x.status === 'out' ? r.out : x.syncedStatus === 'out' ? x.inventreeLocation : null;
    try {
      if (moveTo) {
        await request('POST', 'stock/transfer/', { items: [{ pk: x.inventreeId, quantity: 1, status: x.status === 'reserved' ? r.reserved : OK }], location: moveTo, notes });
      } else {
        await request('POST', 'stock/change_status/', { items: [x.inventreeId], status: x.status === 'reserved' ? r.reserved : OK, note: notes });
      }
      // 记录推送的那个状态。期间工单又改过的话，两列仍然不同，下次会继续推送
      await pool.query('update stock_items set synced_status = $2, sync_error = null where id = $1', [x.id, x.status]);
    } catch (err) {
      if (!(err instanceof InventoryError) || !err.single) throw err;
      await problem(alerts, x, `“${notes}”没有写进库管系统：${err.message}`);
    }
  }
}

type Alert = { item: Row; text: string; ticketId?: number };
/** 记下某一件的同步问题。内容变化时才提醒，不会每分钟重复 */
async function problem(alerts: Alert[], item: Row, text: string): Promise<void> {
  if (await one(pool, 'update stock_items set sync_error = $2 where id = $1 and sync_error is distinct from $2 returning id', [item.id, text])) alerts.push({ item, text });
}
async function tellKeepers(alerts: Alert[]): Promise<void> {
  const keepers = await roleIds(pool, 'keeper');
  if (alerts.length > 5) return notify(pool, keepers, null, `有 ${alerts.length} 件库存和库管系统对不上，请到“备件”的“库存”里查看`);
  for (const { item, text, ticketId } of alerts) await notify(pool, keepers, ticketId ?? null, `${item.name}（SN ${item.sn}）${text}`);
}

// ---------- 读取：把库管系统的库存更新到 stock_items ----------

type Remote = 'in_stock' | 'reserved' | 'out' | 'unavailable';
function stateOf(x: any, r: Refs): Remote {
  if (x.location === null || x.location === r.out || !(x.quantity > 0)) return 'out';
  // 待检、损坏、隔离、过期，或被库管系统里的订单占用的件，不能分配给工单
  if (!x.in_stock || x.status !== OK || x.allocated > 0 || x.expired) return 'unavailable';
  return x.status_custom_key === r.reserved ? 'reserved' : 'in_stock';
}
const HELD = `select distinct on (p.stock_item_id) p.stock_item_id, p.ticket_id, t.number from parts p join tickets t on t.id = p.ticket_id
  where p.stock_item_id is not null and (p.status in ('arrived','picked') or (p.status = 'unused' and p.returned_at is null)) order by p.stock_item_id, p.id desc`;

async function pull(r: Refs, alerts: Alert[]): Promise<{ skipped: string[]; remote: any[] }> {
  const remote = await all('stock/?serialized=true&location_detail=true');
  const parts = await all('part/?trackable=true');
  const partOf = new Map(parts.map((p) => [p.pk, p]));
  const skipped: string[] = [];

  await tx(async (db) => {
    // 先锁住再查占用情况，正在提交的分配和领用都能看到。这个事务里不碰工单，不会和工单操作互相等待
    const local = await many(db, 'select * from stock_items order by id for update');
    if (!remote.length && local.some((x) => x.inventreeId)) throw new InventoryError('库管系统里没有任何库存，可能是换过数据库。为避免误改，没有同步');
    const held = new Map((await many(db, HELD)).map((h) => [h.stockItemId, h]));
    const byRemote = new Map(local.filter((x) => x.inventreeId).map((x) => [x.inventreeId, x]));
    const bySn = new Map(local.map((x) => [x.sn.toUpperCase(), x]));

    for (const x of remote) {
      const linked = byRemote.get(x.pk);
      byRemote.delete(x.pk);
      const part = partOf.get(x.part);
      if (!part) { skipped.push(`SN ${x.serial}：对应的备件没有勾选“可追踪”`); continue; }
      const sameSn = bySn.get(x.serial.toUpperCase());
      const row = linked ?? (sameSn && !sameSn.inventreeId ? sameSn : undefined);
      if (sameSn && sameSn !== row) { skipped.push(`SN ${x.serial} 重复，只同步了其中一件`); continue; }
      const state = stateOf(x, r);
      const info: Row = { name: part.name.slice(0, 100), pn: (part.IPN || part.name).slice(0, 100), sn: x.serial, inventreeId: x.pk };
      if (part.category_name) info.category = part.category_name.slice(0, 50);
      if (state !== 'out') { info.warehouse = x.location_detail.pathstring.slice(0, 100); info.inventreeLocation = x.location; }

      if (!row) {
        // 早已出库的历史记录不搬过来
        if (state === 'out') continue;
        const status = state === 'reserved' ? 'in_stock' : state;
        const made = await save(db, null, { ...info, status, syncedStatus: state });
        bySn.set(made.sn.toUpperCase(), made);
        continue;
      }
      const hold = held.get(row.id);
      if (row.inventreeId && row.status !== row.syncedStatus) {
        // 还有没推送过去的变化，只更新说明性的内容
        delete info.inventreeLocation;
      } else if (hold && row.status === 'reserved') {
        info.syncedStatus = state === 'in_stock' ? 'in_stock' : 'reserved';
        info.syncError = null;
        if (state === 'out' || state === 'unavailable') {
          info.syncError = `已分配给工单 ${hold.number}，但在库管系统里已经不可用，请核对实物`;
          if (row.syncError !== info.syncError) alerts.push({ item: row, text: info.syncError, ticketId: hold.ticketId });
        }
      } else if (hold) {
        Object.assign(info, { syncedStatus: row.status, syncError: null });
      } else {
        Object.assign(info, { status: state === 'reserved' ? 'in_stock' : state, syncedStatus: state, syncError: null });
      }
      if (info.sn !== row.sn) { bySn.delete(row.sn.toUpperCase()); bySn.set(info.sn.toUpperCase(), row); }
      await save(db, row, info);
    }

    // 在库管系统里被删掉的件：保留记录，不再可用
    for (const row of byRemote.values()) {
      const hold = held.get(row.id);
      if (hold && row.status === 'reserved') {
        const text = `已分配给工单 ${hold.number}，但在库管系统里已被删除，请核对实物`;
        if (row.syncError !== text) alerts.push({ item: row, text, ticketId: hold.ticketId });
        await save(db, row, { syncError: text, syncedStatus: row.status });
      } else if (!hold) await save(db, row, { status: 'out', syncedStatus: 'out', syncError: null });
    }
  });
  await lowStock(parts);
  return { skipped, remote };
}

/** 只写有变化的列，几千件库存每分钟同步也不会产生多余的写入 */
async function save(db: Db, row: Row | null, data: Row): Promise<Row> {
  if (!row) return insert<Row>(db, 'stock_items', data);
  const changed = Object.fromEntries(Object.entries(data).filter(([k, v]) => row[k] !== v));
  return Object.keys(changed).length ? (await update<Row>(db, 'stock_items', row.id, changed))! : row;
}

async function lowStock(parts: any[]): Promise<void> {
  const low = parts.filter((p) => p.active && p.minimum_stock > 0 && p.total_in_stock < p.minimum_stock);
  const fresh: string[] = [];
  await tx(async (db) => {
    await db.query('delete from low_stock where not (inventree_part = any($1))', [low.map((p) => p.pk)]);
    for (const p of low) {
      const r = await one(db, `insert into low_stock (inventree_part, name, pn, stock, minimum) values ($1,$2,$3,$4,$5)
        on conflict (inventree_part) do update set name = excluded.name, pn = excluded.pn, stock = excluded.stock, minimum = excluded.minimum returning xmax = 0 as fresh`,
      [p.pk, p.name, p.IPN || p.name, p.total_in_stock, p.minimum_stock]);
      if (r!.fresh) fresh.push(`${p.name}${p.IPN ? `（${p.IPN}）` : ''} 剩 ${p.total_in_stock} 件，最低 ${p.minimum_stock} 件`);
    }
    if (fresh.length) await notify(db, await roleIds(db, 'keeper'), null, `备件低于最低库存：${fresh.slice(0, 5).join('；')}${fresh.length > 5 ? `，等 ${fresh.length} 种` : ''}`);
  });
  if (fresh.length) await sendWebhook(`【低库存】${fresh.slice(0, 20).join('\n')}`);
}

// ---------- 第一次接入：把工单系统原有的库存搬过去 ----------

async function findOrCreate(list: string, match: (x: any) => boolean, create: string, body: Row): Promise<number> {
  const found = (await request('GET', `${list}&limit=100`)).results.find(match);
  return found?.pk ?? (await request('POST', create, body)).pk;
}

async function moveIn(alerts: Alert[]): Promise<void> {
  const items = await many(pool, `select * from stock_items where inventree_id is null and status in ('in_stock','reserved') order by id`);
  const cache = new Map<string, number>();
  const cached = async (key: string, make: () => Promise<number>) => { if (!cache.has(key)) cache.set(key, await make()); return cache.get(key)!; };
  for (const x of items) {
    try {
      const category = x.category && await cached(`c:${x.category}`, () => findOrCreate(`part/category/?name=${encodeURIComponent(x.category)}`, (c) => c.name === x.category, 'part/category/', { name: x.category }));
      const part = await cached(`p:${x.pn}`, () => findOrCreate(`part/?IPN=${encodeURIComponent(x.pn)}`, (p) => p.IPN === x.pn, 'part/',
        { name: x.name, IPN: x.pn, category: category || null, trackable: true, keywords: x.vendor || '' }));
      const location = await cached(`l:${x.warehouse}`, () => findOrCreate(`stock/location/?name=${encodeURIComponent(x.warehouse)}`, (l) => l.pathstring === x.warehouse && !l.structural, 'stock/location/', { name: x.warehouse }));
      const [made] = await request('POST', 'stock/', { part, location, quantity: 1, serial_numbers: x.sn });
      if (made?.serial !== x.sn) throw new InventoryError(`库管系统把 SN 识别成了 ${made?.serial}`, true);
      await pool.query(`update stock_items set inventree_id = $2, inventree_location = $3, synced_status = 'in_stock', sync_error = null where id = $1`, [x.id, made.pk, location]);
    } catch (err) {
      if (!(err instanceof InventoryError) || !err.single) throw err;
      await problem(alerts, x, `没有搬进库管系统：${err.message}`);
    }
  }
}

// ---------- 扫码：把 SN 登记成条码 ----------

const unlinkable = new Set<number>();
/** InvenTree 默认只认它自己打印的标签。把 SN 关联成条码后，直接扫备件上的 SN 就能找到这一件。已经关联过别的条码的不动 */
async function linkBarcodes(items: any[]): Promise<void> {
  // 每次最多处理 200 件，库存多时分几分钟做完，不耽误其他同步
  for (const x of items.filter((v) => !v.barcode_hash && !unlinkable.has(v.pk)).slice(0, 200)) {
    try {
      await request('POST', 'barcode/link/', { barcode: x.serial, stockitem: x.pk });
    } catch (err) {
      if (!(err instanceof InventoryError) || !err.single) throw err;
      unlinkable.add(x.pk);
    }
  }
}

// ---------- 调度 ----------

const state = { syncedAt: null as Date | null, error: null as string | null, skipped: [] as string[], pulledAt: 0 };
let current: Promise<void> | null = null;

/** full 为 false 时，没有待推送的变化、又不到一分钟，就什么都不做 */
export function syncInventory(full = true): Promise<void> {
  if (!inventoryEnabled()) return Promise.resolve();
  current ??= run(full).finally(() => { current = null; });
  return current;
}
async function run(full: boolean): Promise<void> {
  try {
    const due = full || Date.now() - state.pulledAt >= PULL_EVERY;
    if (!due && !(await one(pool, 'select 1 from stock_items where inventree_id is not null and status is distinct from synced_status and sync_error is null limit 1'))) return;
    await tx(async (lock) => {
      // 部署了多个实例时，同一时间只有一个在同步
      if (!(await one(lock, 'select pg_try_advisory_xact_lock(727002) ok'))!.ok) return;
      const r = await refs();
      const alerts: Alert[] = [];
      try {
        await push(r, alerts);
        if (!due) return;
        state.pulledAt = Date.now();
        const { skipped, remote } = await pull(r, alerts);
        state.skipped = skipped;
        await moveIn(alerts);
        await linkBarcodes(remote.filter((x) => stateOf(x, r) !== 'out'));
        state.syncedAt = new Date();
      } finally { await tellKeepers(alerts); }
    });
    state.error = null;
  } catch (err) {
    const text = err instanceof InventoryError ? err.message : '同步时出错，详情见服务日志';
    if (state.error !== text) console.error('库存同步失败', err instanceof InventoryError ? text : err);
    state.error = text;
  }
}

export function startInventory(): () => void {
  if (!inventoryEnabled()) return () => {};
  const timer = setInterval(() => void syncInventory(false), 10_000);
  return () => clearInterval(timer);
}

export async function inventoryStatus() {
  if (!inventoryEnabled()) return { enabled: false };
  return {
    enabled: true, url: config.inventoryPublicUrl || null, syncedAt: state.syncedAt, error: state.error, skipped: state.skipped.slice(0, 20),
    lowStock: await many(pool, 'select inventree_part, name, pn, stock::float8 stock, minimum::float8 minimum from low_stock order by stock / minimum, name'),
    problems: await many(pool, 'select id, name, sn, sync_error from stock_items where sync_error is not null order by id limit 20'),
  };
}

/** 接入后，入库和修改都在库管系统里做，避免两边不一致 */
export function requireOwnStock(): void {
  if (inventoryEnabled()) throw new AppError(409, 'inventory_managed', '库存已由库管系统管理，请在库管系统里操作');
}
