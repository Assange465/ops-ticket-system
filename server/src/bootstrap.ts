import { randomBytes } from 'node:crypto';
import { hashPassword } from './auth.ts';
import { config } from './config.ts';
import { insert, one, pool } from './db.ts';

/** 没有任何账号时创建管理员，首次登录后必须改密码 */
export async function ensureAdmin(): Promise<void> {
  if (await one(pool, 'select 1 from users limit 1')) return;
  const password = config.adminPassword || randomBytes(12).toString('base64url');
  if (password.length < 10) throw new Error('ADMIN_PASSWORD 至少 10 位');
  await insert(pool, 'users', { username: config.adminUsername, name: '管理员', roles: ['admin'], passwordHash: await hashPassword(password), mustChangePassword: true });
  console.log(`已创建管理员账号：${config.adminUsername}`);
  if (!config.adminPassword) console.log(`初始密码：${password}（只显示这一次，登录后会要求修改）`);
}
