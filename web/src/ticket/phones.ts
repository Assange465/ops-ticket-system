/** 前面是这些字时，后面的数字不是电话 */
const NOT_PHONE = /(SN|S\/N|序列号|编号|单号|工单|QQ|微信|证件?号?|ID|IP|机柜|分机)\s*[：:#]?\s*$/i;

function isPhone(s: string): boolean {
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return false;
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(s)) return false; // 日期
  if (s.startsWith('+')) return true;
  if (/^1[3-9]\d{9}$/.test(digits)) return true;              // 国内手机
  if (/^\(?0\d/.test(s)) return true;                         // 带区号
  // 没有分隔的一长串数字分不清是不是 SN，只认有分隔的，或者 8 位的新加坡号码
  return /\d[\s-]\d/.test(s) ? /^\(?\d{2,4}\)?([\s-]\d{3,4}){2,3}$|^\d{4}[\s-]\d{4}$/.test(s) : /^[3689]\d{7}$/.test(s);
}

/** 把联系人里能认出的电话挑出来，其余照原样显示。认不准的不当成电话 */
export function splitPhones(text: string): { text: string; tel?: string }[] {
  const out: { text: string; tel?: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(/(?<![A-Za-z0-9.])[+(]?\d[\d\s()-]{5,20}\d(?![A-Za-z0-9.])/g)) {
    const s = m[0];
    if (!isPhone(s) || NOT_PHONE.test(text.slice(0, m.index))) continue;
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: s, tel: s.replace(/[^\d+]/g, '') });
    last = m.index + s.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
