import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DateTime } from 'luxon';
import { config } from './config.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { detect } from './knowledge/files.ts';
import { can, seesAllTickets, visibleSql, type User } from './permissions.ts';

export interface EntryInput {
  siteIds: number[]; room: string; people: string[]; permitted?: string | null;
  validFrom: string; validTo: string; method?: string | null; contact?: string | null;
}
export interface EntryFilter { month?: string; siteId?: number; q: string; page: number }
const SIZE = 50;
/** 还有几天到期算快到期 */
const SOON = 7;

export const today = () => DateTime.now().setZone(config.timezone).toISODate()!;

/** 一线只能看到有自己名字的，和自己工单所在机房的。$1 是用户 id */
const mine = (user: User) => seesAllTickets(user) ? '$1::int is not null' : `(
  exists (select 1 from users me where me.id = $1::int and me.name = any(e.people))
  or exists (select 1 from site_entry_sites es join tickets t on t.site_id = es.site_id where es.entry_id = e.id and ${visibleSql(user, '$1')}))`;

const COLUMNS = `e.id, e.room, e.people, e.permitted, e.valid_from, e.valid_to, e.method, e.contact, e.version, e.updated_at, u.name updated_by_name,
  (select coalesce(json_agg(json_build_object('id', s.id, 'name', s.name, 'country', s.country) order by s.name), '[]') from site_entry_sites es join sites s on s.id = es.site_id where es.entry_id = e.id) sites,
  (select coalesce(json_agg(json_build_object('id', f.id, 'filename', f.filename, 'mime', f.mime, 'size', f.size) order by f.id), '[]') from site_entry_files f where f.entry_id = e.id) files`;
const FROM = 'site_entries e left join users u on u.id = e.updated_by';

/** 按系统时区的今天判断。有效期止那天仍然有效 */
export function stateOf(from: string, to: string, day = today()): 'expired' | 'future' | 'soon' | 'valid' {
  if (to < day) return 'expired';
  if (from > day) return 'future';
  return DateTime.fromISO(to).diff(DateTime.fromISO(day), 'days').days < SOON ? 'soon' : 'valid';
}
const present = (r: Row) => ({ ...r, state: stateOf(r.validFrom, r.validTo) });

export async function listEntries(user: User, f: EntryFilter) {
  const month = DateTime.fromISO(`${f.month ?? today().slice(0, 7)}-01`);
  const args = [user.id, month.toISODate(), month.endOf('month').toISODate(), f.siteId ?? null, f.q ? `%${f.q.replace(/[\\%_]/g, '\\$&')}%` : null];
  const where = `${mine(user)} and e.valid_from <= $3::date and e.valid_to >= $2::date
    and ($4::int is null or exists (select 1 from site_entry_sites es where es.entry_id = e.id and es.site_id = $4::int))
    and ($5::text is null or concat_ws(E'\\n', e.room, array_to_string(e.people, E'\\n'), e.permitted, e.method, e.contact) ilike $5
      or exists (select 1 from site_entry_sites es join sites s on s.id = es.site_id where es.entry_id = e.id and (s.name ilike $5 or s.code ilike $5 or s.country ilike $5)))`;
  const [{ total }, rows, sites] = await Promise.all([
    one(pool, `select count(*)::int total from ${FROM} where ${where}`, args) as Promise<Row>,
    many(pool, `select ${COLUMNS} from ${FROM} where ${where}
      order by (select min(s.name) from site_entry_sites es join sites s on s.id = es.site_id where es.entry_id = e.id), e.room, e.valid_to, e.id limit ${SIZE} offset $6`, [...args, (f.page - 1) * SIZE]),
    // 一线看不到全部机房，只列他能看到的记录里有的
    many(pool, `select distinct s.id, s.name from site_entries e join site_entry_sites x on x.entry_id = e.id join sites s on s.id = x.site_id where ${mine(user)} order by s.name`, [user.id]),
  ]);
  return { month: month.toFormat('yyyy-MM'), total, page: f.page, size: SIZE, sites, rows: rows.map(present) };
}

async function visible(user: User, id: number): Promise<Row> {
  const r = await one(pool, `select ${COLUMNS} from ${FROM} where e.id = $2 and ${mine(user)}`, [user.id, id]);
  if (!r) throw notFound('这条入室信息不存在，或者已经删除');
  return present(r);
}
export const getEntry = visible;

async function setSites(db: Db, id: number, siteIds: number[]) {
  const known = await many(db, 'select id from sites where id = any($1::int[])', [siteIds]);
  if (known.length !== siteIds.length) throw badRequest('有机房不存在，请重新选择');
  await db.query('delete from site_entry_sites where entry_id = $1', [id]);
  await db.query('insert into site_entry_sites (entry_id, site_id) select $1, unnest($2::int[])', [id, siteIds]);
}
const values = (b: EntryInput) => {
  if (b.validTo < b.validFrom) throw badRequest('有效期止不能早于有效期起');
  return { room: b.room, people: b.people, permitted: b.permitted ?? null, validFrom: b.validFrom, validTo: b.validTo, method: b.method ?? null, contact: b.contact ?? null };
};

export const createEntry = (user: User, b: EntryInput) => tx(async (db) => {
  const e = await insert(db, 'site_entries', { ...values(b), createdBy: user.id, updatedBy: user.id });
  await setSites(db, e.id, b.siteIds);
  return { id: e.id as number };
});

export const editEntry = (user: User, id: number, version: number, b: EntryInput) => tx(async (db) => {
  const old = await one(db, 'select version from site_entries where id = $1 for update', [id]);
  if (!old) throw notFound('这条入室信息不存在，或者已经删除');
  if (old.version !== version) throw conflict('version', '刚刚有人改过这条入室信息，请先看一下再修改。你填的内容还在');
  await update(db, 'site_entries', id, { ...values(b), version: version + 1, updatedBy: user.id, updatedAt: new Date() });
  await setSites(db, id, b.siteIds);
  return { id };
});

const drop = (names: string[]) => Promise.all(names.map((n) => unlink(path.join(config.uploadDir, n)).catch(() => {})));

export async function deleteEntry(id: number) {
  const files = await many(pool, 'select stored_name from site_entry_files where entry_id = $1', [id]);
  if (!(await pool.query('delete from site_entries where id = $1', [id])).rowCount) throw notFound('这条入室信息不存在，或者已经删除');
  await drop(files.map((f) => f.storedName));
}

const MAX_FILES = 20;
export async function addFile(user: User, id: number, data: Buffer, rawName: string) {
  if (!data.length) throw badRequest('文件是空的');
  await mkdir(config.uploadDir, { recursive: true });
  const filename = path.basename(rawName.replaceAll('\\', '/')).replace(/[\0-\x1f]/g, '').slice(-200) || '授权信息';
  const storedName = randomUUID();
  const full = path.join(config.uploadDir, storedName);
  await writeFile(full, data, { flag: 'wx' });
  try {
    const hit = await detect(full, data.length, filename);
    if (!hit || hit.kind.ext === 'mp4') throw badRequest(`${filename}：只支持 PDF、Word、Excel、TXT 和图片，或者文件已经损坏`);
    return await tx(async (db) => {
      if (!await one(db, 'select id from site_entries where id = $1 for update', [id])) throw notFound('这条入室信息不存在，或者已经删除');
      const { n } = (await one(db, 'select count(*)::int n from site_entry_files where entry_id = $1', [id]))!;
      if (n >= MAX_FILES) throw badRequest(`一条最多 ${MAX_FILES} 个文件`);
      const f = await insert(db, 'site_entry_files', { entryId: id, filename, mime: hit.kind.mime, size: data.length, storedName, uploadedBy: user.id });
      return { id: f.id as number };
    });
  } catch (err) {
    await drop([storedName]);
    throw err;
  }
}
export async function findFile(user: User, id: number, fileId: number) {
  await visible(user, id);
  const f = await one(pool, 'select filename, mime, stored_name from site_entry_files where id = $1 and entry_id = $2', [fileId, id]);
  if (!f) throw notFound('文件不存在');
  return f;
}
export async function deleteFile(id: number, fileId: number) {
  const f = await one(pool, 'delete from site_entry_files where id = $1 and entry_id = $2 returning stored_name', [fileId, id]);
  if (!f) throw notFound('文件不存在');
  await drop([f.storedName]);
}

/** 工单页：这个机房现在有效和 7 天内开始的入室信息，同一个包间的排在前面 */
export async function entriesForTicket(user: User, ticketId: number) {
  const t = await one(pool, `select t.site_id, t.room from tickets t where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [ticketId, user.id]);
  if (!t) throw notFound();
  const rows = await many(pool, `select ${COLUMNS} from ${FROM} where exists (select 1 from site_entry_sites es where es.entry_id = e.id and es.site_id = $1) and e.valid_to >= $2::date and e.valid_from <= $2::date + ${SOON}
    order by position(lower($3) in lower(e.room)) > 0 and $3 <> '' desc, e.valid_from, e.id limit 10`, [t.siteId, today(), (t.room ?? '').trim()]);
  return { canEdit: can(user, 'access'), rows: rows.map(present) };
}
