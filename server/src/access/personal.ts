// 入室人员的证件号码、签证和电话。
// 数据库里只有加密后的内容；列表和详情只给末四位；看完整内容要单独请求，每次都留记录；计划离开后过一段时间自动清除。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { pool, tx, many, type Row } from '../db.ts';
import { can, type User } from '../permissions.ts';

export const PERSONAL = { idNo: '证件号码', visa: '签证', phone: '电话' } as const;
export type Key = keyof typeof PERSONAL;
export type Personal = Partial<Record<Key, string | null>>;
export const KEYS = Object.keys(PERSONAL) as Key[];
/** many() 读出来的列名 */
export const SEALED = { idNo: 'idSealed', visa: 'visaSealed', phone: 'phoneSealed' } as const;

let saved: Buffer[] | undefined;
/**
 * 优先用 PERSONAL_DATA_KEY。没有设置时自动生成一个，和附件放在一起，不在数据库里。
 * 写入用第一个；读的时候都试一遍，试用一段时间后才设置 PERSONAL_DATA_KEY，以前的内容也读得出来。
 */
function keys(): Buffer[] {
  if (saved) return saved;
  const own = config.personalKey ? [createHash('sha256').update(config.personalKey).digest()] : [];
  const file = path.join(config.uploadDir, '.personal-data.key');
  if (own.length && !existsSync(file)) return (saved = own);
  mkdirSync(config.uploadDir, { recursive: true });
  try { writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  const hex = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`${file} 的内容不对，请从备份里恢复`);
  return (saved = [...own, Buffer.from(hex, 'hex')]);
}
/** 测试里换密钥时用 */
export const forgetKeys = () => { saved = undefined; };

export function seal(k: Key, v: string | null | undefined): string | null {
  if (!v) return null;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keys()[0]!, iv).setAAD(Buffer.from(k));
  return Buffer.concat([iv, c.update(v, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
/** 密钥换过或内容损坏时读不出来，返回 undefined，不影响页面上的其他内容 */
export function unseal(k: Key, v: string | null | undefined): string | null | undefined {
  if (!v) return null;
  const b = Buffer.from(v, 'base64');
  for (const key of keys()) {
    try {
      const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)).setAAD(Buffer.from(k)).setAuthTag(b.subarray(-16));
      return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
    } catch { /* 换下一个密钥 */ }
  }
  return undefined;
}
const LOST = '读不出来，请重新填写';
const mask = (k: Key, sealed: string | null) => {
  const v = unseal(k, sealed);
  if (v === null) return null;
  if (v === undefined) return LOST;
  return k !== 'visa' && v.length >= 8 ? `••••${v.slice(-4)}` : '已填';
};

/** 能新增和修改登记的人看全部，其他人只看自己的 */
const allowed = (user: User, p: Row) => can(user, 'access') || p.userId === user.id;
const has = (p: Row) => KEYS.some((k) => p[SEALED[k]]);
/** 返回给页面之前都要经过这里：去掉加密的内容，能看的人得到末四位，不能看的人不知道有没有填 */
export function present(user: User, rows: Row[]): Row[] {
  for (const r of rows) r.people = r.people.map((p: Row) => {
    const { idSealed: _a, visaSealed: _b, phoneSealed: _c, ...rest } = p;
    return { ...rest, personal: allowed(user, p) && has(p) ? Object.fromEntries(KEYS.map((k) => [k, mask(k, p[SEALED[k]])])) : null };
  });
  return rows;
}
/** 完整内容。只用在“查看”和“导出含证件”，调用的地方要留记录 */
export const reveal = (user: User, people: Row[]) => people.filter((p) => allowed(user, p) && has(p))
  .map((p) => ({ id: p.id as number, name: p.name as string, company: p.company as string | null, ...(Object.fromEntries(KEYS.map((k) => [k, p[SEALED[k]] ? unseal(k, p[SEALED[k]]) ?? LOST : null])) as Record<Key, string | null>) }));

/** 计划离开满 N 天后清除，姓名和进出时间留着。还在里面没有登记离开的不清 */
export async function clearPersonal(days = config.personalDays): Promise<number> {
  if (!days) return 0;
  return tx(async (db) => {
    const gone = await many(db, `
      update access_people a set id_sealed = null, visa_sealed = null, phone_sealed = null from access_requests r
      where r.id = a.request_id and (a.id_sealed is not null or a.visa_sealed is not null or a.phone_sealed is not null)
        and a.status <> 'entered' and r.planned_out < now() - $1::int * interval '1 day' returning a.request_id, a.name`, [days]);
    if (gone.length) await db.query(`insert into access_log (request_id, action, changes) select x.id, '到期清除证件和电话', jsonb_build_array(jsonb_build_object('field', '人员', 'from', null, 'to', x.names))
      from (select id, string_agg(name, '、') names from unnest($1::int[], $2::text[]) as g(id, name) group by id) x`, [gone.map((g) => g.requestId), gone.map((g) => g.name)]);
    return gone.length;
  });
}
/** 谁在什么时候看了或导出了谁的 */
export async function logSeen(user: User, action: string, seen: { requestId: number; names: string[] }[]): Promise<void> {
  if (seen.length) await pool.query(`insert into access_log (request_id, user_id, action, changes) select x.id, $2, $3, jsonb_build_array(jsonb_build_object('field', '人员', 'from', null, 'to', x.names)) from unnest($1::int[], $4::text[]) as x(id, names)`,
    [seen.map((s) => s.requestId), user.id, action, seen.map((s) => s.names.join('、'))]);
}
