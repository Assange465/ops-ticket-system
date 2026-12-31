import path from 'node:path';

const bool = (v: string | undefined) => v === 'true' || v === '1';
const env = process.env;
const days = (v: string | undefined, normal: number) => (/^\d{1,3}$/.test(v ?? '') && Number(v) > 0 ? Number(v) : normal);
/** docker compose 对外监听的地址。不是本机，就说明别的电脑能连上 */
const bindsOutside = !['', '127.0.0.1', 'localhost', '::1', '[::1]'].includes(env.BIND ?? '');

export const config = {
  databaseUrl: env.DATABASE_URL ?? 'postgres://ops:ops@localhost:5432/ops',
  port: Number(env.PORT ?? 3000),
  host: env.HOST ?? '0.0.0.0',
  uploadDir: path.resolve(env.UPLOAD_DIR ?? './uploads'),
  adminUsername: env.ADMIN_USERNAME || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',
  timezone: env.APP_TIMEZONE || 'Asia/Shanghai',
  cookieSecure: bool(env.COOKIE_SECURE),
  /** true：前面有一层反向代理。也可以写代理的 IP 或网段，用逗号分开 */
  trustProxy: env.TRUST_PROXY ?? '',
  /** 别人能访问到这个系统。这时停用演示账号，并检查密钥 */
  online: bool(env.COOKIE_SECURE) || bindsOutside,
  /** 确实要在网上放演示环境时才设为 true */
  allowDemo: bool(env.ALLOW_DEMO),
  slaStop: env.SLA_STOP === 'resolved' ? 'resolved' : 'closed',
  slaRiskHours: Number(env.SLA_RISK_HOURS ?? 4),
  webhookType: env.NOTIFY_WEBHOOK_TYPE === 'wecom' ? 'wecom' : 'feishu',
  webhookUrl: env.NOTIFY_WEBHOOK_URL ?? '',
  webhookSecret: env.NOTIFY_WEBHOOK_SECRET ?? '',
  publicUrl: (env.PUBLIC_URL ?? '').replace(/\/$/, ''),
  /** AGPL 要求：改过代码再提供给别人使用时，这里要指向改过的源码 */
  sourceUrl: env.SOURCE_URL || 'https://github.com/Assange465/ops-ticket-system',
  /** 库管系统 InvenTree，可选。留空时库存在工单系统里维护 */
  inventoryUrl: (env.INVENTORY_URL ?? '').replace(/\/$/, ''),
  inventoryToken: env.INVENTORY_TOKEN ?? '',
  inventoryTokenFile: env.INVENTORY_TOKEN_FILE ?? '',
  inventoryPublicUrl: (env.INVENTORY_PUBLIC_URL ?? '').replace(/\/$/, ''),
  /** 加密入室人员证件、签证和电话的密钥。留空时自动生成，存在附件目录里 */
  personalKey: env.PERSONAL_DATA_KEY ?? '',
  /** 计划离开多少天以后清除证件、签证和电话。0 表示一直保留 */
  personalDays: /^\d{1,5}$/.test(env.PERSONAL_DATA_DAYS ?? '') ? Number(env.PERSONAL_DATA_DAYS) : 90,
  /** 接口密钥能做什么：write 可读可改，read 只读，off 关闭 /api/v1 和 /mcp */
  apiAccess: (['off', 'read'].includes(env.API_ACCESS ?? '') ? env.API_ACCESS : 'write') as 'off' | 'read' | 'write',
  maxUploadBytes: 20 * 1024 * 1024,
  /** 登录多少天后必须重新登录，以及多少天没有使用就退出 */
  sessionDays: days(env.SESSION_DAYS, 14),
  sessionIdleDays: days(env.SESSION_IDLE_DAYS, 7),
};
