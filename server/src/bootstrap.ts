import { randomBytes } from 'node:crypto';
import { DEMO_PASSWORD, hashPassword } from './auth.ts';
import { config } from './config.ts';
import { insert, one, pool } from './db.ts';

/** 没有能用的管理员时创建一个，首次登录后必须改密码。停用了演示账号以后也会走到这里 */
export async function ensureAdmin(): Promise<void> {
  if (await one(pool, `select 1 from users where active and 'admin' = any(roles) limit 1`)) return;
  if (await one(pool, 'select 1 from users where lower(username) = lower($1)', [config.adminUsername])) {
    console.error(`没有能用的管理员，而用户名 ${config.adminUsername} 已经有人用了。请在 .env 里把 ADMIN_USERNAME 换成别的名字，再重新启动`);
    return;
  }
  const password = config.adminPassword || randomBytes(12).toString('base64url');
  if (password.length < 10) throw new Error('ADMIN_PASSWORD 至少 10 位');
  if (password === DEMO_PASSWORD) throw new Error('ADMIN_PASSWORD 不能用演示账号公开的密码');
  await insert(pool, 'users', { username: config.adminUsername, name: '管理员', roles: ['admin'], passwordHash: await hashPassword(password), mustChangePassword: true });
  console.log(`已创建管理员账号：${config.adminUsername}`);
  if (!config.adminPassword) console.log(`初始密码：${password}（只显示这一次，登录后会要求修改）`);
}
