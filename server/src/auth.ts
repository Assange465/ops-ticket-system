import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { one, pool, type Db } from './db.ts';
import { AppError, badRequest, forbidden } from './errors.ts';
import { can, type Action, type User } from './permissions.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const PARAMS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const COOKIE = 'ops_session';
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
  const key = await scrypt(password, salt, 32, PARAMS);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, key] = stored.split('$');
  const expected = Buffer.from(key ?? '', 'base64');
  const actual = await scrypt(password, Buffer.from(salt ?? '', 'base64'), 32, PARAMS);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
// 用户名不存在时也做一次同样耗时的校验，避免从响应时间猜出账号是否存在
export const dummyHash = hashPassword(randomBytes(16).toString('hex'));

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export async function createSession(db: Db, userId: number): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))`,
    [sha256(token), userId, config.sessionDays]);
  return token;
}
export const destroySession = (token: string) => pool.query('delete from sessions where token_hash = $1', [sha256(token)]);

export async function userFromRequest(req: FastifyRequest): Promise<User | null> {
  const token = req.cookies[COOKIE];
  if (!token) return null;
  const u = await one<User>(pool,
    `select u.id, u.username, u.name, u.roles, u.must_change_password
     from sessions s join users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now() and u.active`, [sha256(token)]);
  return u ?? null;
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
