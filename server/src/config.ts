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
  maxUploadBytes: 20 * 1024 * 1024,
  sessionDays: 14,
};
