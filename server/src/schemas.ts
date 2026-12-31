import { z } from 'zod';
import { DEMO_PASSWORD } from './auth.ts';
import { badRequest } from './errors.ts';
import { labelOf, messageOf, withLabel } from './field-labels.ts';
import { ROLES } from './permissions.ts';
import { BAD_TO } from './workflow.ts';

/**
 * 检查输入，不对就返回 400。提示用页面上的中文名称，details.issues 里保留原来的字段名给程序用。
 * 同一个字段在不同表单里叫法不同时，用 labels 指定
 */
export function parse<T extends z.ZodType>(schema: T, data: unknown, labels?: Record<string, string>): z.output<T> {
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => ({ field: i.path.join('.'), message: messageOf(i, data) }));
  const lines = r.error.issues.map((i, n) => withLabel(labelOf(i.path, labels), issues[n]!.message));
  throw badRequest(`填写有误：${[...new Set(lines)].join('；')}`, { issues });
}

export const id = z.coerce.number().int().positive().max(2147483647);
export const text = (max: number) => z.string().trim().min(1, '不能为空').max(max, `最多 ${max} 个字`);
/** 可清空的文本：空字符串存为 null */
export const optText = (max: number) => z.string().trim().max(max, `最多 ${max} 个字`).transform((s) => s || null).nullish();
/** 必须带时区的 ISO 时间，例如 2026-01-02T03:04:00Z */
export const time = z.iso.datetime({ offset: true, message: '格式不对' }).transform((s) => new Date(s))
  .refine((d) => d.getUTCFullYear() >= 2000 && d.getUTCFullYear() < 2100, '年份不对');
export const day = z.iso.date('格式不对');
/** 只接受 http 和 https，挡住 javascript: 之类的脚本链接 */
export const httpUrl = z.string().trim().max(1000).refine((s) => {
  if (!s) return true;
  try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; }
}, '只能填写 http 或 https 开头的网址').transform((s) => s || null).nullish();
const tags = z.array(z.string().trim().min(1).max(40)).max(20).transform((a) => [...new Set(a)]);
const orNull = <T extends z.ZodType>(s: T) => s.nullish();

export const OVERTIME = ['无备件', '疑难工单', '未上门', '系统计时偏差/免责', '其他'] as const;
export const overtimeCategory = z.enum(OVERTIME);

/** 一件一个 SN，多件时每行一个。空行去掉 */
export const splitSns = (v: string) => v.split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean);
export const snList = z.string().max(20_000).transform(splitSns).refine((a) => a.every((x) => x.length <= 100), '每个 SN 最多 100 个字').transform((a) => a.join('\n') || null);

const partBase = {
  name: text(100), pn: optText(100), qty: z.number().int().min(1).max(999).default(1),
  deliverTo: z.enum(['warehouse', 'site']).default('warehouse'), note: optText(500), rmaNo: optText(80),
  isDisk: z.boolean().optional(), // 不填时按名称判断
};
export const partRequest = z.strictObject(partBase);

const ticketFields = {
  sr: text(80), customerNo: optText(80), projectId: id, siteId: id, title: text(200),
  description: z.string().max(10000), faultTypes: tags, priority: z.enum(['P1', 'P2', 'P3', 'P4']), highRisk: z.boolean(),
  deviceSn: optText(100), deviceModel: optText(100), room: optText(50), rack: optText(50), uPosition: optText(50), faultPosition: optText(100),
  contact: optText(200), sopUrl: httpUrl, reportedAt: time, slaPolicyId: orNull(id), tamId: orNull(id), l2Id: orNull(id),
};
export const EXTRA_MAX_BYTES = 16_384;
export const extraMap = z.record(z.string().max(80), z.unknown()).refine(
  (o) => Buffer.byteLength(JSON.stringify(o), 'utf8') <= EXTRA_MAX_BYTES,
  '内容过大',
);
export const photoKind = z.enum(['fault', 'onsite', 'part']);
export const extraFieldKey = z.string().trim().regex(/^[a-z0-9_]{1,40}$/, '只能用小写字母、数字和下划线，最多 40 位');
export const extraField = z.strictObject({
  key: extraFieldKey,
  label: text(50),
  stage: z.enum(['create', 'finish']),
  type: z.enum(['text', 'select', 'date']),
  required: z.boolean().default(false),
  options: z.array(text(80)).max(50).transform((a) => [...new Set(a)]).default([]),
  active: z.boolean().optional(),
}).superRefine((f, ctx) => {
  if (f.type === 'select' && f.options.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['options'], message: '不能为空，下拉选择至少要有一个' });
  }
});
/** 每月几号把坏件还给厂商。最大 28，保证每个月都有这一天 */
const returnDay = z.number().int().min(1).max(28, '最多填 28').nullable();
export const vendor = z.strictObject({
  name: text(50),
  srLabel: text(30).default('SR'),
  reviewRequired: z.boolean().default(true),
  requiredPhotos: z.array(photoKind).transform((a) => [...new Set(a)]).default([]),
  requireNewSn: z.boolean().default(true),
  requireBadSn: z.boolean().default(true),
  closePlatforms: tags.default([]),
  extraFields: z.array(extraField).max(20, '最多 20 个').default([]),
  returnDay: returnDay.default(null),
});
export const vendorPatch = z.strictObject({
  name: text(50),
  srLabel: text(30),
  reviewRequired: z.boolean(),
  requiredPhotos: z.array(photoKind).transform((a) => [...new Set(a)]),
  requireNewSn: z.boolean(),
  requireBadSn: z.boolean(),
  closePlatforms: tags,
  extraFields: z.array(extraField).max(20, '最多 20 个'),
  returnDay,
}).partial();

export const ticketCreate = z.strictObject({
  ...ticketFields,
  description: ticketFields.description.default(''), faultTypes: tags.default([]), priority: ticketFields.priority.default('P3'),
  highRisk: z.boolean().default(false), parts: z.array(partRequest).max(20).default([]),
  extra: extraMap.optional(),
});
export const ticketEdit = z.strictObject({
  version: id, reason: optText(500),
  patch: z.strictObject({
    ...ticketFields, slaDueAt: orNull(time), slaExempt: z.boolean(), exemptReason: optText(500),
    overtimeCategory: orNull(overtimeCategory), overtimeReason: optText(1000), resolution: optText(5000),
    extra: extraMap,
  }).partial(),
});

const visitFields = {
  scheduledAt: orNull(time), engineerId: orNull(id), supportId: orNull(id), externalPeople: optText(200),
  onsiteConfirmed: z.boolean(), workerCount: z.number().int().min(0).max(99), workerConfirmed: z.boolean(), workerNote: optText(500),
  plannedMinutes: orNull(z.number().int().min(1, '要大于 0').max(43200, '最多 30 天')),
  /** 派多个人时用。写了就代替 engineerId 和 supportId */
  crew: z.array(z.strictObject({ userId: id, role: z.enum(['lead', 'engineer', 'support']) })).max(30, '一次最多 30 人'),
};
const crewMinutes = z.array(z.strictObject({ userId: id, minutes: z.number().int().min(0).max(4320, '一个人最多 72 小时') })).max(30);
export const visitHours = z.strictObject({ crew: crewMinutes.min(1), reason: text(500) });
export const clashQuery = z.strictObject({ userIds: z.array(id).max(30), at: time, minutes: orNull(z.number().int().min(1).max(43200)), visitId: orNull(id) }).partial({ minutes: true, visitId: true });
export const visitCreate = z.strictObject({ ...visitFields, reason: optText(500) }).partial();
export const visitEdit = z.strictObject({ ...visitFields, changeNote: optText(500) }).partial();
export const arrive = z.strictObject({ at: time.optional(), note: z.string().trim().max(500).optional() });
const leftFields = { reason: optText(500), handoverTo: optText(100), handoverAt: orNull(time), handoverNote: optText(500) };
export const finish = z.strictObject({
  result: z.enum(['fixed', 'revisit']), findings: text(5000), actionTaken: z.string().trim().max(5000).optional(), nextPlan: z.string().trim().max(2000).optional(),
  at: time.optional(), note: z.string().trim().max(500).optional(), checklistNote: optText(500), crew: crewMinutes.optional(),
  extra: extraMap.optional(),
  parts: z.array(z.strictObject({
    id, used: z.boolean(), sn: snList.optional(), badSn: snList.optional(),
    badPn: z.string().trim().max(100).optional(),
    badReturn: z.boolean().optional(), // 以前的写法：true 是带回，false 是不用归还
    badTo: z.enum(BAD_TO).optional(), ...leftFields,
  })).max(50).optional(),
});
export const review = z.strictObject({ approve: z.boolean(), note: z.string().trim().max(1000).optional() });
export const reason = z.strictObject({ reason: text(500) });
export const closure = z.strictObject({ closed: z.boolean(), at: time.optional(), note: z.string().trim().max(500).optional() });
export const close = z.strictObject({
  at: time.optional(), overrideReason: z.string().trim().max(500).optional(),
  overtimeCategory: overtimeCategory.optional(), overtimeReason: z.string().trim().max(1000).optional(),
});
export const stuck = z.strictObject({ stuck: z.enum(['stuck', 'transferred']).nullable(), reason: z.string().trim().max(500).optional(), followUpId: orNull(id), nextFollowUpAt: orNull(time) });
export const partHandle = z.strictObject({
  status: z.enum(['requested', 'shortage', 'in_transit', 'arrived', 'cancelled']).optional(), eta: orNull(time),
  deliverTo: z.enum(['warehouse', 'site']).optional(), note: optText(500), sn: snList.nullish(), pn: optText(100), stockItemId: id.optional(),
  rmaNo: optText(80), isDisk: z.boolean().optional(),
});
export const partPick = z.strictObject({ sn: snList.nullish(), pickedBy: orNull(id), pickedByExternal: optText(80) });
export const partReturn = z.strictObject({
  to: z.enum(['warehouse', 'vendor']).optional(), // 不填时和以前一样：坏件直接记为已还厂商，新件退回仓库
  note: z.string().trim().max(500).optional(), badSn: snList.nullish(), rmaNo: optText(80),
});
export const partBadTo = z.strictObject({ badTo: z.enum(BAD_TO), badSn: snList.nullish(), ...leftFields });

const partIds = z.array(id).min(1, '至少选一件').max(500, '一个批次最多 500 件').transform((a) => [...new Set(a)]);
export const returnCreate = z.strictObject({ vendor: text(50), plannedOn: orNull(day), note: optText(500), partIds });
export const returnEdit = z.strictObject({ plannedOn: orNull(day), note: optText(500), trackingNo: optText(100) }).partial();
export const returnAdd = z.strictObject({ partIds });
export const returnShip = z.strictObject({ trackingNo: optText(100), shippedAt: time.optional() });
export const returnSign = z.strictObject({
  signedBy: text(80), signedAt: time.optional(), note: optText(500),
  missing: z.array(z.strictObject({ itemId: id, reason: text(500) })).max(500).default([]),
});

export const password = z.string().min(10, '至少 10 位').max(200).refine((p) => p !== DEMO_PASSWORD, '不能用演示账号公开的密码，请换一个');
export const username = z.string().trim().regex(/^[A-Za-z0-9_.@-]{2,60}$/, '只能用字母、数字和 _ . @ -，2 到 60 位');
export const userFields = z.strictObject({
  username, name: text(80), roles: z.array(z.enum(ROLES as [string, ...string[]])).min(1, '至少选一个').transform((a) => [...new Set(a)]),
  region: optText(50), phone: optText(50), active: z.boolean(),
});
const country = text(50);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:\d\d)?$/, '格式应为 18:00');
const slaKind = z.enum(['none', 'hours', 'calendar_days', 'business_days', 'business_hours']);
const slaStopAt = z.enum(['closed', 'resolved']);
const priorityEnum = z.enum(['P1', 'P2', 'P3', 'P4']);
const workdaysSchema = z.array(z.number().int().min(1).max(7)).min(1, '至少选一天').transform((a) => [...new Set(a)].sort());

export const customerSlaRule = z.strictObject({
  priority: priorityEnum.nullable(),
  slaPolicyId: id,
});
export const endCustomer = z.strictObject({
  name: text(100),
  note: optText(500),
  active: z.boolean(),
  slaRules: z.array(customerSlaRule).max(5).optional(),
});
export const project = z.strictObject({
  code: text(50), name: text(100), vendor: text(50), endCustomerId: orNull(id), country, slaPolicyId: orNull(id), tamId: orNull(id),
  closePlatforms: tags, badPartReturn: z.boolean(), badDiskStays: z.boolean(), startsOn: orNull(day), endsOn: orNull(day), active: z.boolean(),
});
export const site = z.strictObject({
  code: text(50), name: text(100), country, address: optText(300), contact: optText(200), onsiteConfirmRequired: z.boolean(),
  timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, '不存在，请从列表里选'),
  workerChannel: optText(200), workerContact: optText(200), active: z.boolean(),
});
export const slaPolicy = z.strictObject({
  code: text(30), kind: slaKind, amount: z.number().int().min(0).max(1000),
  cutoff: hhmm.nullish(),
  workdays: workdaysSchema,
  serviceFrom: hhmm.nullish(),
  serviceTo: hhmm.nullish(),
  lateAfter: hhmm.nullish(),
  stopAt: slaStopAt.nullish(),
  riskHours: z.number().int().min(0).max(720).nullish(),
  note: optText(200),
});
export const slaPreview = z.strictObject({
  policy: z.strictObject({
    kind: slaKind,
    amount: z.number().int().min(0).max(1000),
    cutoff: hhmm.nullish(),
    workdays: workdaysSchema.default([1, 2, 3, 4, 5]),
    serviceFrom: hhmm.nullish(),
    serviceTo: hhmm.nullish(),
    lateAfter: hhmm.nullish(),
  }),
  reportedAt: time,
  siteId: id,
});
export const holiday = z.strictObject({ country, day, name: text(50) });
export const stockItem = z.strictObject({
  name: text(100), category: optText(50), pn: text(100), sn: text(100), vendor: optText(50), warehouse: text(100), note: optText(500),
});
