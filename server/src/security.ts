// 登录和账号的安全记录、上线后的启动检查。
import { BlockList, isIPv4 } from 'node:net';
import { statfs } from 'node:fs/promises';
import type { FastifyRequest } from 'fastify';
import { DEMO_PASSWORD, verifyPassword } from './auth.ts';
import { config } from './config.ts';
import { insert, many, one, pool, tx, type Db } from './db.ts';
import { AppError } from './errors.ts';

export const EVENTS = {
  login: '登录', login_failed: '密码不对', login_blocked: '输错太多次，暂停登录', logout: '退出', password: '修改自己的密码',
  user_created: '新建账号', user_changed: '修改账号', password_reset: '重置密码', personal_export: '导出证件和电话', demo_disabled: '停用演示账号',
  key_created: '新建接口密钥', key_revoked: '吊销接口密钥', key_failed: '接口密钥用不了',
} as const;
export type Event = keyof typeof EVENTS;
/** 记录保留多少天 */
export const KEEP_DAYS = 365;

export const record = (db: Db, req: FastifyRequest | null, event: Event, x: { userId?: number | null; targetId?: number | null; detail?: string | null } = {}) =>
  insert(db, 'security_log', { event, userId: x.userId, targetId: x.targetId, detail: x.detail?.slice(0, 500), ip: req?.ip, agent: String(req?.headers['user-agent'] ?? '').slice(0, 300) || null });

/** 这个人最近 30 天在这个地址登录成功过。别人在外面乱试密码时，不会把本人也挡住 */
export const knownPlace = async (userId: number, ip: string) =>
  !!(await one(pool, `select 1 from security_log where user_id = $1 and event = 'login' and ip = $2 and created_at > now() - interval '30 days' limit 1`, [userId, ip]));

/** 被挡住时只记一次，不会把记录刷满 */
export const blocked = async (req: FastifyRequest, userId: number) =>
  void (await one(pool, `select 1 from security_log where user_id = $1 and event = 'login_blocked' and created_at > now() - interval '15 minutes' limit 1`, [userId]) ?? await record(pool, req, 'login_blocked', { userId }));

export async function listSecurity(f: { event?: string; page: number }) {
  const size = 50;
  const where = '($1::text is null or l.event = $1)';
  const total = (await one<{ n: number }>(pool, `select count(*)::int n from security_log l where ${where}`, [f.event ?? null]))!.n;
  const rows = await many(pool, `select l.id, l.event, l.ip, l.agent, l.detail, l.created_at, u.name user_name, u.username, t.name target_name
    from security_log l left join users u on u.id = l.user_id left join users t on t.id = l.target_id
    where ${where} order by l.id desc limit ${size} offset ${(f.page - 1) * size}`, [f.event ?? null]);
  return { total, page: f.page, size, rows: rows.map((r) => ({ ...r, label: EVENTS[r.event as Event] ?? r.event })), events: Object.entries(EVENTS).map(([key, label]) => ({ key, label })) };
}

const ROLE_NAMES: Record<string, string> = { admin: '管理员', tam: 'TAM', keeper: '库管', l2: '二线支持', l1: '一线工程师' };
export const roleNames = (roles: string[]) => roles.map((r) => ROLE_NAMES[r] ?? r).join('、');

const local = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16]] as const) local.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) local.addSubnet(net, bits, 'ipv6');
const isLocal = (ip: string) => { const v4 = ip.replace(/^::ffff:/i, ''); return isIPv4(v4) ? local.check(v4, 'ipv4') : local.check(ip, 'ipv6'); };
/**
 * 只相信直接连过来的那一层代理，而且它要在本机或内网。
 * 不能全部相信：X-Forwarded-For 前面几段是来访的人自己能写的，写成别人的地址就绕过了登录次数限制。
 */
export function trustProxy(v: string): false | string | ((address: string, hop: number) => boolean) {
  if (['', 'false', '0'].includes(v)) return false;
  return v === 'true' || v === '1' ? (address, hop) => hop === 0 && isLocal(address) : v;
}

let checked = { at: 0, free: Infinity };
const MIN_FREE = 500 * 1024 * 1024;
/** 磁盘快满时不收文件。附件和数据库在同一块盘上，写满了整个系统都不能用 */
export async function requireDisk(): Promise<void> {
  if (Date.now() - checked.at > 10_000) {
    const s = await statfs(config.uploadDir).catch(() => null);
    checked = { at: Date.now(), free: s ? s.bavail * s.bsize : Infinity };
  }
  if (checked.free < MIN_FREE) { console.error('磁盘剩余空间不到 500 MB，已停止接收文件'); throw new AppError(507, 'disk_full', '服务器磁盘快满了，暂时不能上传，请联系管理员'); }
}

/** 还在用公开密码的演示账号 */
export async function demoUsers() {
  const users = await many<{ id: number; username: string; passwordHash: string }>(pool, `select id, username, password_hash from users where active and username like 'demo.%' order by id`);
  const hit = await Promise.all(users.map((u) => verifyPassword(DEMO_PASSWORD, u.passwordHash)));
  return users.filter((_, i) => hit[i]);
}

/** 别人能访问到时，启动前先检查。能自动处理的处理掉，不能的说清楚原因 */
export async function secureStart(): Promise<void> {
  if (!config.online) return;
  if (config.personalKey && config.personalKey.length < 32) throw new Error('PERSONAL_DATA_KEY 太短，至少 32 位。可以用 openssl rand -hex 32 生成');
  if (!config.cookieSecure) console.warn('注意：别的电脑能访问这个系统，但是没有用 HTTPS，密码和证件号码在网络上是明文。做法见 docs/security.md');
  if (config.allowDemo) return;
  const demo = await demoUsers();
  if (!demo.length) return;
  await tx(async (db) => {
    const ids = demo.map((u) => u.id);
    await db.query('update users set active = false where id = any($1)', [ids]);
    await db.query('delete from sessions where user_id = any($1)', [ids]);
    await db.query('update api_keys set revoked_at = now() where user_id = any($1) and revoked_at is null', [ids]);
    for (const u of demo) await record(db, null, 'demo_disabled', { targetId: u.id, detail: '密码是公开的' });
  });
  console.warn(`已停用 ${demo.length} 个演示账号（${demo.map((u) => u.username).join('、')}），它们的密码是公开的`);
}
