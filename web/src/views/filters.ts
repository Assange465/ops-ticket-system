// 工单列表的筛选条件：网址、视图和标签之间怎么换算
import { ROLE, SLA, STATUS } from '../format.ts';

export type Query = Record<string, string>;
export type Names = Record<string, { name: string; active: boolean } | undefined>;
/** 用逗号分开、可以选多个的 */
const MANY = new Set(['status', 'waitingOn', 'sla', 'country']);
/** 标签按这个顺序排。sort 不是条件，但是会存进视图 */
const KEYS = ['q', 'status', 'waitingOn', 'sla', 'open', 'mine', 'stuck', 'tam', 'l2', 'engineer', 'visitIn', 'visitFrom', 'visitTo', 'customer', 'project', 'vendor', 'country', 'site', 'from', 'to', 'sort'];
export const VISIT_IN: Query = { today: '今天', tomorrow: '明天', week: '今天起 7 天' };

export const valuesOf = (v: string | undefined) => (v ? v.split(',').filter(Boolean) : []);
/** 网址里认识的条件，去掉空的和页码 */
export const queryOf = (p: URLSearchParams): Query => Object.fromEntries(KEYS.map((k) => [k, p.get(k)?.trim() ?? '']).filter(([, v]) => v));
/** 选的顺序不同也算一样 */
const flat = (q: Query) => KEYS.filter((k) => q[k]).map((k) => `${k}=${MANY.has(k) ? valuesOf(q[k]).sort().join(',') : q[k]}`).join('&');
export const same = (a: Query, b: Query) => flat(a) === flat(b);
/** 不算排序，有没有条件 */
export const hasFilter = (q: Query) => Object.keys(q).some((k) => k !== 'sort');

export interface Chip { key: string; value: string; label: string }
const FIXED: Query = { open: '未结单', mine: '只看我的', stuck: '卡单和转单' };
const TITLE: Query = {
  q: '搜索', status: '状态', waitingOn: '在等', sla: 'SLA', tam: 'TAM', l2: '二线', engineer: '工程师', visitIn: '上门', visitFrom: '上门从', visitTo: '上门到',
  customer: '最终客户', project: '项目', vendor: '厂商', country: '国家或地区', site: '机房', from: '报修从', to: '报修到',
};
const WORD: Record<string, Record<string, string>> = { status: STATUS, sla: SLA, waitingOn: ROLE, visitIn: VISIT_IN };
const BY_ID = ['tam', 'l2', 'engineer', 'customer', 'project', 'site'];

/** 已经选了的条件，每个一枚标签 */
export function chipsOf(q: Query, names: Names = {}): Chip[] {
  return KEYS.filter((k) => q[k] && k !== 'sort').flatMap((key) => (MANY.has(key) ? valuesOf(q[key]) : [q[key]!]).map((value) => {
    const of = names[key];
    const text = FIXED[key] ?? (key === 'tam' && value === 'none' ? '没有指定 TAM'
      : `${TITLE[key]}：${BY_ID.includes(key) ? (of ? of.name + (of.active ? '' : '（已停用）') : '已选') : WORD[key]?.[value] ?? value}`);
    return { key, value, label: text };
  }));
}
/** 去掉一枚标签以后，那一项剩下什么 */
export const without = (q: Query, c: Chip): Query => ({ [c.key]: MANY.has(c.key) ? valuesOf(q[c.key]).filter((v) => v !== c.value).join(',') : '' });
export const needsNames = (q: Query) => new URLSearchParams(BY_ID.filter((k) => /^\d+$/.test(q[k] ?? '')).map((k) => [k, q[k]!])).toString();

/** 复制来的编号常带空格和看不见的字符，查之前去掉 */
export const cleanText = (v: string) => v.replace(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '').replace(/[\s\u00A0\u3000]+/g, ' ').trim().slice(0, 200);
