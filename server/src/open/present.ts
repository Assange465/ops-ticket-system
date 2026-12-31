// 给外部程序和 AI 看的内容，都从 present 出去：时间写成系统时区，电话和证件号码只留末四位。
// 入室登记里的证件、签证和电话根本不开放；这里处理的是有人写在描述、处理记录和联系人里的。
import { DateTime } from 'luxon';
import { config } from '../config.ts';

/** 隐藏掉的号码前面的记号。带着它的文字不能写回来，不然会盖掉原来的内容 */
export const MASK = '●●●●';
/** 这些是编号，不是电话，要原样给出 */
const CODES = new Set(['number', 'sr', 'customerNo', 'deviceSn', 'sn', 'badSn', 'pn', 'rmaNo', 'code', 'url', 'link', 'filename']);
/** 联系人一栏里，连着 6 位以上的数字都当成电话 */
const CONTACTS = new Set(['contact', 'siteContact']);

const last4 = (m: string) => MASK + m.replace(/[^\dXx]/g, '').slice(-4);
const ID_CARD = /(?<![\w-])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![\w-])/g;
const MOBILE = /(?<![\w-])1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?![\w-])/g;
const ABROAD = /\+\d{1,3}[ -]?\(?\d[\d ()-]{5,16}\d/g;
const LONG = /\+?\d(?:[ -]?\d){5,}/g;
export const maskText = (v: string) => v.replace(ID_CARD, last4).replace(ABROAD, last4).replace(MOBILE, last4);

export const localTime = (d: Date) => DateTime.fromJSDate(d, { zone: config.timezone }).startOf('second').toISO({ suppressMilliseconds: true });

export function present(v: unknown, key = ''): unknown {
  if (v instanceof Date) return localTime(v);
  if (typeof v === 'string') return CODES.has(key) ? v : CONTACTS.has(key) ? v.replace(LONG, last4) : maskText(v);
  if (Array.isArray(v)) return v.map((x) => present(x, key));
  // 空的项不给，省得 AI 读一堆 null
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined && x !== '').map(([k, x]) => [k, present(x, k)]));
  return v;
}

export function hasMask(v: unknown): boolean {
  if (typeof v === 'string') return v.includes(MASK);
  if (v instanceof Date) return false;
  return !!v && typeof v === 'object' && Object.values(v).some(hasMask);
}
