// 建单页的带入规则。纯函数，不依赖页面，测试在 server/test/devices.test.ts
export type Flat = Record<string, any>;

const NAME: Record<string, string> = {
  projectId: '项目', siteId: '机房', description: '故障描述', faultTypes: '故障类型', highRisk: '高危操作', contact: '联系人',
  l2Id: '二线支持', parts: '备件', room: '包间', rack: '机柜', uPosition: 'U 位', deviceModel: '设备型号',
};
/** 把字段名换成页面上的名称，按上面的顺序排，自定义字段合成一项放最后 */
export const names = (keys: string[]) => [...Object.keys(NAME).filter((k) => keys.includes(k)).map((k) => NAME[k]), ...(keys.some((k) => !NAME[k]) ? ['自定义字段'] : [])].join('、');

const plain = (v: any) => (Array.isArray(v) ? JSON.stringify(v.filter((p) => p.name.trim()).map((p) => [p.name, p.pn ?? '', Number(p.qty), p.deliverTo])) : String(v || ''));
const same = (a: any, b: any) => plain(a) === plain(b) || (!a?.length && Array.isArray(b) && !b.length);
export const isBlank = (v: any) => (Array.isArray(v) ? !v.some((p) => p.name.trim()) : !v || !String(v).trim());

/** 接口给的内容转成表单里的写法 */
export function toForm(content: Flat): Flat {
  const out: Flat = {};
  for (const [k, v] of Object.entries(content)) {
    if (v === null || v === undefined) continue;
    if (k === 'extra') for (const [key, x] of Object.entries(v as Flat)) out[`extra.${key}`] = x;
    else if (k === 'faultTypes') out[k] = v.join('，');
    else if (k === 'parts') out[k] = v.map((p: any) => ({ name: p.name, pn: p.pn ?? '', qty: p.qty, deliverTo: p.deliverTo }));
    else out[k] = k.endsWith('Id') ? String(v) : v;
  }
  return out;
}

/** 只填空白的。人已经填了别的内容时保留，名称放进 kept */
export function fillBlank(cur: Flat, next: Flat): { filled: Flat; kept: string[] } {
  const filled: Flat = {}, kept: string[] = [];
  for (const k of Object.keys(next)) {
    if (isBlank(cur[k])) filled[k] = next[k];
    else if (!same(cur[k], next[k])) kept.push(k);
  }
  return { filled, kept };
}
