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
  maxUploadBytes: 20 * 1024 * 1024,
  sessionDays: 14,
};
