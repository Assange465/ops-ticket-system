// 接口密钥：外部程序和 AI 工具用它代替本人访问 /api/v1 和 /mcp。
// 能做的事 = 本人的角色权限，再按密钥收窄。这里只管密钥本身，能调用哪些操作写在 operations.ts。
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { verifyPassword } from '../auth.ts';
import { config } from '../config.ts';
import { insert, many, one, pool, tx, type Db, type Row } from '../db.ts';
import { AppError, badRequest, forbidden, notFound } from '../errors.ts';
import { notify } from '../notify.ts';
import { can, type User } from '../permissions.ts';
import { record } from '../security.ts';

const PREFIX = 'ops_';
const SHAPE = /^Bearer +(ops_[A-Za-z0-9_-]{43})$/i;
export const MAX_KEYS = 10;
export const MAX_DAYS = 365;
/** 调用记录保留多少天 */
const CALL_DAYS = 90;

declare module 'fastify' {
  /** open：这个地址只认接口密钥，不认网页登录 */
  interface FastifyContextConfig { open?: 'key' | 'public' }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** 过期的密钥可能还留在工具里一直重试，所以同一件事 15 分钟只记一次 */
const failed = async (req: FastifyRequest, userId: number | null, detail: string) =>
  void (await one(pool, `select 1 from security_log where event = 'key_failed' and user_id is not distinct from $1 and ip = $2 and detail = $3 and created_at > now() - interval '15 minutes' limit 1`, [userId, req.ip, detail])
    ?? await record(pool, req, 'key_failed', { userId, detail }));

/** 对外接口的登录检查。返回的函数放在 onRequest 里，用在标了 open: 'key' 的地址上 */
export function keyAuth(app: FastifyInstance) {
  // 只数失败的次数。密钥对的不受影响，云端 AI 工具的用户会共用出口 IP
  const failures = app.createRateLimit({ max: 30, timeWindow: '5 minutes', keyGenerator: (req) => `key-fail:${req.ip}` });
  return async (req: FastifyRequest): Promise<User> => {
    const token = SHAPE.exec(req.headers.authorization ?? '')?.[1];
    const k = token && await one<User & Row>(pool, `
      select u.id, u.username, u.name, u.roles, u.must_change_password, u.active, k.id key_id, k.name key_name, k.can_write, k.revoked_at, k.expires_at <= now() expired,
        coalesce(k.last_used_at < now() - interval '1 minute', true) stale
      from api_keys k join users u on u.id = k.user_id where k.token_hash = $1`, [sha256(token)]);
    const why = !token ? '请在 Authorization 里带上接口密钥，格式是 Bearer 加空格加密钥'
      : !k || !k.active ? '接口密钥不对' : k.revokedAt ? '这个接口密钥已经失效，请重新建一个' : k.expired ? '这个接口密钥已经过期，请重新建一个'
      : k.mustChangePassword ? '请先登录网页修改初始密码' : '';
    if (!k || why) {
      // 没有带密钥的不算在猜
      const quota = token ? await failures(req) : null;
      const over = quota && !quota.isAllowed && quota.isExceeded;
      if (k) await failed(req, k.id, `${k.keyName}：${k.active ? why : '账号已停用'}`);
      else if (over) await failed(req, null, '同一个地址多次用不存在的密钥');
      if (over) throw new AppError(429, 'rate_limited', '密钥错误次数太多，请 5 分钟后再试');
      throw new AppError(401, 'invalid_key', why);
    }
    if (k.stale) await pool.query('update api_keys set last_used_at = now(), last_used_ip = $2 where id = $1', [k.keyId, req.ip]);
    const { id, username, name, roles, mustChangePassword } = k;
    return { id, username, name, roles, mustChangePassword, via: { keyId: k.keyId, write: k.canWrite && config.apiAccess === 'write' } };
  };
}

const COLUMNS = `k.id, k.user_id, u.name user_name, k.name, k.hint, k.can_write, k.expires_at, k.last_used_at, k.last_used_ip, k.revoked_at, k.created_at,
  k.revoked_at is null and k.expires_at > now() live`;

/** 自己的密钥。管理员可以看所有人的。失效的留 90 天，方便核对 */
export const listKeys = (user: User, all: boolean) => {
  if (all && !can(user, 'manage')) throw forbidden();
  return many(pool, `select ${COLUMNS} from api_keys k join users u on u.id = k.user_id
    where ($2::boolean or k.user_id = $1) and coalesce(k.revoked_at, k.expires_at) > now() - interval '${CALL_DAYS} days'
    order by live desc, k.id desc limit 500`, [user.id, all]);
};

/** 新建时要再输一次密码：别人拿到没锁屏的电脑，也不能留下一个长期有效的入口 */
export async function createKey(req: FastifyRequest, user: User, b: { name: string; write: boolean; days: number; password: string }): Promise<{ id: number; token: string }> {
  if (config.apiAccess === 'off') throw forbidden('接口已经关闭，请联系管理员');
  if (b.write && config.apiAccess === 'read') throw forbidden('现在只允许新建只读的密钥');
  const u = (await one(pool, 'select password_hash from users where id = $1', [user.id]))!;
  if (!(await verifyPassword(b.password, u.passwordHash))) throw badRequest('密码不对');
  const token = PREFIX + randomBytes(32).toString('base64url');
  const id = await tx(async (db) => {
    await db.query('select 1 from users where id = $1 for update', [user.id]);
    const n = (await one(db, 'select count(*)::int n from api_keys where user_id = $1 and revoked_at is null and expires_at > now()', [user.id]))!.n;
    if (n >= MAX_KEYS) throw badRequest(`每人最多 ${MAX_KEYS} 个有效的密钥，请先吊销不用的`);
    const k = await insert(db, 'api_keys', {
      userId: user.id, name: b.name, tokenHash: sha256(token), hint: token.slice(-4), canWrite: b.write, expiresAt: new Date(Date.now() + b.days * 86400_000),
    });
    await record(db, req, 'key_created', { userId: user.id, detail: `${b.name}，${b.write ? '可以修改' : '只能查看'}，${b.days} 天` });
    await notify(db, [user.id], null, `你的账号新建了接口密钥「${b.name}」。不是你操作的，请马上吊销它并修改密码`);
    return k.id as number;
  });
  return { id, token };
}

async function ownKey(user: User, id: number): Promise<Row> {
  const k = await one(pool, 'select * from api_keys where id = $1 and (user_id = $2 or $3::boolean)', [id, user.id, can(user, 'manage')]);
  if (!k) throw notFound('没有找到这个密钥');
  return k;
}
export async function revokeKey(req: FastifyRequest, user: User, id: number): Promise<void> {
  const k = await ownKey(user, id);
  const done = await one(pool, 'update api_keys set revoked_at = now(), revoked_by = $2 where id = $1 and revoked_at is null returning id', [id, user.id]);
  if (done) await record(pool, req, 'key_revoked', { userId: user.id, targetId: k.userId, detail: k.name });
  if (done && k.userId !== user.id) await notify(pool, [k.userId], null, `管理员吊销了你的接口密钥「${k.name}」`);
}
/** 改密码、重置密码、停用账号后，这个人的密钥全部失效 */
export const revokeAllKeys = (db: Db, userId: number, by: number) =>
  db.query('update api_keys set revoked_at = now(), revoked_by = $2 where user_id = $1 and revoked_at is null', [userId, by]);

export async function listCalls(user: User, id: number) {
  await ownKey(user, id);
  // 工单只给编号，能不能打开由工单页检查
  return many(pool, `select c.id, c.channel, c.operation, c.error, c.created_at, c.ticket_id, t.number from api_calls c left join tickets t on t.id = c.ticket_id
    where c.key_id = $1 order by c.id desc limit 100`, [id]);
}

/** 记一次调用。操作已经做完了，记录失败不能让对方以为没做成，所以只写日志 */
export async function logCall(user: User, channel: 'api' | 'mcp', operation: string, ticketId: number | null, error: string | null): Promise<void> {
  try {
    await insert(pool, 'api_calls', { keyId: user.via!.keyId, channel, operation, ticketId, error });
  } catch (err) { console.error('接口调用没有记录下来', operation, (err as Error).message); }
}
export const cleanCalls = () => pool.query(`delete from api_calls where created_at < now() - interval '${CALL_DAYS} days'`);
