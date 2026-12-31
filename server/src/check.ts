// 上线检查。由 scripts/check.sh 调用，也可以单独执行：docker compose exec app node server/src/check.ts
import { statfs } from 'node:fs/promises';
import { unseal } from './access/personal.ts';
import { config } from './config.ts';
import { many, one, pool } from './db.ts';
import { demoUsers } from './security.ts';

let bad = 0;
const say = (state: 'ok' | 'warn' | 'bad', text: string) => { if (state === 'bad') bad++; console.log(`${{ ok: '通过', warn: '注意', bad: '不行' }[state]}  ${text}`); };
const check = (pass: unknown, good: string, wrong: string, soft = false) => say(pass ? 'ok' : soft ? 'warn' : 'bad', pass ? good : wrong);

check(config.cookieSecure, '登录只走 HTTPS', '没有用 HTTPS，密码和证件号码会明文传输。执行 scripts/setup.sh');
check(!config.cookieSecure || !['', 'false', '0'].includes(config.trustProxy), '能认出真实的来访地址', 'TRUST_PROXY 没有打开，所有人会被当成同一个地址，登录次数限制会误伤');
check(config.publicUrl.startsWith('https://'), `对外网址是 ${config.publicUrl}`, 'PUBLIC_URL 没有填 https 开头的网址', true);

const db = new URL(config.databaseUrl);
check(!['', 'ops', 'postgres'].includes(db.password), '数据库密码不是默认的', '数据库还在用默认密码');
const su = await one<{ su: string }>(pool, `select current_setting('is_superuser') su`);
check(su!.su === 'off', '工单系统用普通账号连接数据库', '工单系统在用数据库的超级管理员连接。这是旧版本建的库，备份后重建再恢复就会变成普通账号', true);

check(config.personalKey.length >= 32, '证件的加密密钥单独保管', '没有设置 PERSONAL_DATA_KEY，密钥和备份放在一起。执行 scripts/setup.sh');
const sealed = await many<{ idNo: string | null; visa: string | null; phone: string | null }>(pool, `select id_sealed id_no, visa_sealed visa, phone_sealed phone from access_people
  where id_sealed is not null or visa_sealed is not null or phone_sealed is not null order by id desc limit 200`);
const lost = sealed.filter((r) => unseal('idNo', r.idNo) === undefined || unseal('visa', r.visa) === undefined || unseal('phone', r.phone) === undefined).length;
check(!lost, sealed.length ? '已录入的证件能正常解开' : '还没有录入证件', `抽查 ${sealed.length} 人，有 ${lost} 人的证件解不开，密钥可能换过。找回原来的 PERSONAL_DATA_KEY`);
check(config.personalDays, `证件在计划离开 ${config.personalDays} 天后清除`, 'PERSONAL_DATA_DAYS 是 0，证件会一直留着', true);

const demo = await demoUsers();
check(!demo.length, '没有能登录的演示账号', `演示账号还能登录：${demo.map((u) => u.username).join('、')}。密码是公开的，请停用`);
const people = (await one<{ demo: number; admins: number; fresh: number }>(pool, `select count(*) filter (where username like 'demo.%')::int demo,
  count(*) filter (where active and 'admin' = any(roles))::int admins,
  count(*) filter (where active and must_change_password and created_at < now() - interval '7 days')::int fresh from users`))!;
check(!people.demo, '没有演示数据', '这个库里有演示数据。正式使用请从空库开始，做法见 docs/security.md', true);
check(people.admins > 0 && people.admins <= 3, `有 ${people.admins} 个管理员`, `有 ${people.admins} 个管理员。${people.admins ? '建议不超过 3 个' : '至少要有 1 个'}`, people.admins > 0);
check(!people.fresh, '没有长期不改的初始密码', `有 ${people.fresh} 个账号建了 7 天以上还在用初始密码。不用的请停用`, true);

const fails = (await one<{ n: number; ips: number }>(pool, `select count(*)::int n, count(distinct ip)::int ips from security_log where event in ('login_failed', 'login_blocked') and created_at > now() - interval '1 day'`))!;
check(fails.n < 50, `最近一天登录失败 ${fails.n} 次`, `最近一天登录失败 ${fails.n} 次，来自 ${fails.ips} 个地址。请到“设置 → 登录记录”看看`, true);
check(!config.webhookUrl || config.webhookUrl.startsWith('https://'), config.webhookUrl ? '群通知走 HTTPS' : '没有设置群通知', '群通知的网址不是 https 开头');
const disk = await statfs(config.uploadDir).catch(() => null);
const free = disk ? (disk.bavail * disk.bsize) / 1024 ** 3 : 0;
check(free >= 5, `磁盘剩余 ${Math.floor(free)} GB`, `磁盘只剩 ${free.toFixed(1)} GB，不到 0.5 GB 时会停止接收文件`, true);

await pool.end();
process.exitCode = bad ? 1 : 0;
