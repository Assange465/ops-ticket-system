import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { one, pool, type Db } from './db.ts';
import { AppError, badRequest, forbidden } from './errors.ts';
import { can, type Action, type User } from './permissions.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const PARAMS = { N: 2 ** 15, r: 8, p: 3 };
/** 第一版没有把参数写进结果里，用的是这一组 */
const OLD_PARAMS = { N: 2 ** 15, r: 8, p: 1 };
const derive = (pw: string, salt: Buffer, o: typeof PARAMS) => scrypt(pw, salt, 32, { ...o, maxmem: 64 * 1024 * 1024 });
/** 用 HTTPS 时加上 __Host- 前缀，浏览器会保证它只来自这个网址，同一域名下的其他网站改不了 */
export const COOKIE = config.cookieSecure ? '__Host-ops_session' : 'ops_session';
/** 演示账号的密码，写在公开的代码里，不能当真正的密码用 */
export const DEMO_PASSWORD = 'demo-pass-2026';
export const MIN_PASSWORD = 10;

const COMMON = 'password|passw0rd|admin|administrator|root|user|login|welcome|letmein|iloveyou|monkey|dragon|football|sunshine|princess|superman|qwerty|qwertyuiop|asdfghjkl|zxcvbnm|1qaz2wsx|1q2w3e4r|1q2w3e4r5t|qazwsx|qazwsxedc|abc|abcd|test|changeme|default|secret|master|woaini|mima|huawei|yunwei';
/** 常见弱密码：全是重复或连续的字符，或者一个常见词前后只加了数字和符号 */
export function isWeakPassword(password: string): boolean {
  const p = password.toLowerCase();
  if (new Set(p).size <= 3) return true;
  const step = [...p].slice(1).map((c, i) => c.charCodeAt(0) - p.charCodeAt(i));
  if (step.filter((d) => d === 1 || (p[0] >= '0' && p[0] <= '9' && d === -9)).length === step.length || step.every((d) => d === -1)) return true;
  const plain = p.replace(/@/g, 'a').replace(/\$/g, 's');
  return [p, plain].some((x) => new RegExp(`^[^a-z]*(${COMMON})+[^a-z]*$`).test(x));
}

export async function hashPassword(password: string): Promise<string> {
  if (isWeakPassword(password)) throw badRequest('这个密码太常见，容易被猜中，请换一个');
  const salt = randomBytes(16);
  const key = await derive(password, salt, PARAMS);
  return `scrypt$${PARAMS.N},${PARAMS.r},${PARAMS.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}
const read = (stored: string) => {
  const x = stored.split('$');
  const [N, r, p] = (x.length === 4 ? x[1]! : '').split(',').map(Number);
  return { params: x.length === 4 ? { N: N!, r: r!, p: p! } : OLD_PARAMS, salt: Buffer.from(x.at(-2) ?? '', 'base64'), key: Buffer.from(x.at(-1) ?? '', 'base64') };
};
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const { params, salt, key } = read(stored);
  const actual = await derive(password, salt, params);
  return key.length === actual.length && timingSafeEqual(key, actual);
}
/** 保存时用的强度比现在低，登录成功后要重新保存一次 */
export const isOldHash = (stored: string) => { const { params: a } = read(stored); return a.N !== PARAMS.N || a.r !== PARAMS.r || a.p !== PARAMS.p; };
// 用户名不存在时也做一次同样耗时的校验，避免从响应时间猜出账号是否存在
export const dummyHash = hashPassword(randomBytes(16).toString('hex'));

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createSession(db: Db, userId: number): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))`,
    [sha256(token), userId, config.sessionDays]);
  return token;
}
/** 告诉这个人开着的页面：登录可能没了，或者角色变了。每个页面自己再查一次，见 routes/events.ts */
export const sessionChanged = (db: Db, userId: number) => db.query(`select pg_notify('ops', $1)`, [JSON.stringify({ type: 'session', users: [userId] })]);
export async function destroySession(token: string): Promise<void> {
  const s = await one(pool, 'delete from sessions where token_hash = $1 returning user_id', [sha256(token)]);
  if (s) await sessionChanged(pool, s.userId);
}
/** 退出这个人的全部设备 */
export async function destroySessions(db: Db, userId: number): Promise<void> {
  await db.query('delete from sessions where user_id = $1', [userId]);
  await sessionChanged(db, userId);
}

export async function userFromRequest(req: FastifyRequest): Promise<User | null> {
  return userFromToken(req.cookies[COOKIE]);
}
export async function userFromToken(token: string | undefined): Promise<User | null> {
  // 格式不对的不用查数据库
  if (!token || !/^[\w-]{43}$/.test(token)) return null;
  const hash = sha256(token);
  const u = await one<User & { stale: boolean }>(pool,
    `select u.id, u.username, u.name, u.roles, u.must_change_password, s.last_seen_at < now() - interval '10 minutes' stale
     from sessions s join users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now() and s.last_seen_at > now() - make_interval(days => $2) and u.active`, [hash, config.sessionIdleDays]);
  if (!u) return null;
  const { stale, ...user } = u;
  if (stale) await pool.query('update sessions set last_seen_at = now() where token_hash = $1', [hash]);
  return user;
}

declare module 'fastify' {
  interface FastifyRequest { user: User | null }
}
export function me(req: FastifyRequest): User {
  if (!req.user) throw new AppError(401, 'unauthorized', '请先登录');
  return req.user;
}
export function need(req: FastifyRequest, action: Action): User {
  const user = me(req);
  if (!can(user, action)) throw forbidden();
  return user;
}
