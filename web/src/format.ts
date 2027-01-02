let tz = 'Asia/Shanghai';
export const setTimezone = (v: string) => { tz = v; };

const partsOf = (d: Date, zone = tz) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  return Object.fromEntries(p.map((x) => [x.type, x.value])) as Record<string, string>;
};
/** 不填 zone 就是系统时区；机房当地的日期传机房时区 */
export const dayOf = (v: string | Date, zone?: string) => { const p = partsOf(new Date(v), zone); return `${p.year}-${p.month}-${p.day}`; };
export const today = () => dayOf(new Date());
export const addDays = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
export const weekday = (day: string) => '周' + '日一二三四五六'[new Date(day + 'T00:00:00Z').getUTCDay()];

/** 12-31 14:05。离现在半年以上才带年份，跨年前后的日期不用写成两行 */
export function fmt(v: string | Date | null | undefined, zone?: string): string {
  if (!v) return '';
  const p = partsOf(new Date(v), zone);
  const y = Math.abs(new Date(v).getTime() - Date.now()) < 183 * 86400_000 ? '' : p.year + '-';
  return `${y}${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
/** 机房当地的时间，例如“当地 12-31 09:00”。和系统时间一样时返回空，不用重复显示。 */
export function siteTime(v: string | Date | null | undefined, zone: string | null | undefined): string {
  if (!v || !zone) return '';
  const [a, b] = [partsOf(new Date(v)), partsOf(new Date(v), zone)];
  if (['year', 'month', 'day', 'hour', 'minute'].every((k) => a[k] === b[k])) return '';
  return `当地 ${b.month}-${b.day} ${b.hour}:${b.minute}`;
}
/** 今天 16:00、明天 09:00，离得远的写 01-04 10:00。space：接在汉字后面，数字开头时空一格 */
export function when(v: string | Date, space = false): string {
  const d = dayOf(v), name = d === today() ? '今天' : d === addDays(today(), 1) ? '明天' : d === addDays(today(), -1) ? '昨天' : '';
  return name ? `${name} ${fmtClock(new Date(v).toISOString())}` : `${space ? ' ' : ''}${fmt(v)}`;
}
export const fmtClock = (v: string, zone?: string) => { const p = partsOf(new Date(v), zone); return `${p.hour}:${p.minute}`; };

/** 时间输入框一律按系统时区填写，不受电脑时区影响。按机房当地时间填写的传机房时区 */
export const toInput = (v: string | Date | null | undefined, zone?: string) => {
  if (!v) return '';
  const p = partsOf(new Date(v), zone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
export function fromInput(v: string, zone?: string): string | null {
  if (!v) return null;
  const want = Date.parse(v + ':00Z');
  let t = want;
  for (let i = 0; i < 2; i++) t = want - (Date.parse(toInput(new Date(t), zone) + ':00Z') - t);
  return new Date(t).toISOString();
}

export function span(ms: number): string {
  const m = Math.round(Math.abs(ms) / 60_000);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 && h < 10 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}
/** 急不急：超时是 late，3 小时内到期是 soon。页面上只有这两种情况用颜色 */
const SOON = 3 * 3600_000;
export function urgency(at: string | null | undefined): '' | 'soon' | 'late' {
  if (!at) return '';
  const left = Date.parse(at) - Date.now();
  return left < 0 ? 'late' : left <= SOON ? 'soon' : '';
}
export const since = (v: string) => span(Date.now() - Date.parse(v));

export const STATUS: Record<string, string> = {
  new: '待派单', waiting_parts: '待备件', waiting_onsite: '待驻场确认', scheduled: '已预约', in_progress: '维修中',
  waiting_revisit: '待二次上门', pending_review: '待审核', rework: '退回补充', waiting_customer: '待客户关单', closed: '已结单', cancelled: '已取消',
};
export const SLA: Record<string, string> = { none: '无 SLA', exempt: '已豁免', on_track: '正常', at_risk: '快超时', overdue: '已超时', met: '达成', missed: '未达成' };
export const ROLE: Record<string, string> = { admin: '管理员', tam: 'TAM', keeper: '库管', l2: '二线支持', l1: '一线工程师' };
export const PART: Record<string, string> = { requested: '待确认', shortage: '缺料', in_transit: '在途', arrived: '已到货', picked: '已取件', used: '已使用', unused: '未使用', cancelled: '已取消' };
/** 坏件去向：页面文字和标签颜色 */
export const BAD: Record<string, [string, string]> = {
  pending_return: ['坏件待归还', 'warn'], in_warehouse: ['坏件已入库', 'info'], left_onsite: ['坏件留在客户现场', ''], returned: ['坏件已还厂商', 'ok'], not_required: ['坏件不用归还', ''],
};
/** 没用上的新件退回后的去向 */
export const goodState = (p: any): [string, string] | null =>
  p.status !== 'unused' || !p.returnedAt ? null : p.returnTo !== 'vendor' ? ['已放回库存', 'ok'] : p.vendorReturnedAt ? ['新件已还厂商', 'ok'] : ['新件等着还厂商', 'info'];
/** 多件的 SN 存成多行，写在一行里时用顿号分开 */
export const inline = (sn: string | null | undefined) => (sn ?? '').replaceAll('\n', '、');
export const isDiskName = (name: string) => /硬盘|SSD|HDD|NVMe/i.test(name);

/** 谁做的。通过接口做的写明是哪个密钥 */
export const byWhom = (x: { userName?: string | null; via?: string | null }) => (x.userName ?? '系统') + (x.via ? `（通过接口密钥“${x.via}”）` : '');

/** 按 key 分组并保持原来的顺序。Map.groupBy 在较旧的手机上没有。 */
export function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) { const k = key(r); if (m.has(k)) m.get(k)!.push(r); else m.set(k, [r]); }
  return m;
}
