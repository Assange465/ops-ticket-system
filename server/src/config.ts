import path from 'node:path';

const bool = (v: string | undefined) => v === 'true' || v === '1';
const env = process.env;

export const config = {
  databaseUrl: env.DATABASE_URL ?? 'postgres://ops:ops@localhost:5432/ops',
  port: Number(env.PORT ?? 3000),
  host: env.HOST ?? '0.0.0.0',
  uploadDir: path.resolve(env.UPLOAD_DIR ?? './uploads'),
  adminUsername: env.ADMIN_USERNAME || 'admin',
  adminPassword: env.ADMIN_PASSWORD || '',
  timezone: env.APP_TIMEZONE || 'Asia/Shanghai',
  cookieSecure: bool(env.COOKIE_SECURE),
  trustProxy: bool(env.TRUST_PROXY),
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
  sessionDays: 14,
};
