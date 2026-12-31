// 建单页的带入规则。纯函数，不依赖页面，测试在 server/test/templates.test.ts
export type Flat = Record<string, any>;
/** 上一次用模板带入的情况，用来撤销、换模板，以及填了机柜后更新标题 */
export interface Applied { id: number; name: string; content: Flat; filled: Flat; before: Flat; kept: string[] }

const NAME: Record<string, string> = {
  projectId: '项目', siteId: '机房', title: '标题', description: '故障描述', faultTypes: '故障类型', priority: '优先级', highRisk: '高危操作', contact: '联系人', sopUrl: 'SOP 链接',
  l2Id: '二线支持', parts: '备件', room: '包间', rack: '机柜', uPosition: 'U 位', deviceModel: '设备型号',
};
/** 把字段名换成页面上的名称，按上面的顺序排，自定义字段合成一项放最后 */
export const names = (keys: string[]) => [...Object.keys(NAME).filter((k) => keys.includes(k)).map((k) => NAME[k]), ...(keys.some((k) => !NAME[k]) ? ['自定义字段'] : [])].join('、');

const plain = (v: any) => (Array.isArray(v) ? JSON.stringify(v.filter((p) => p.name.trim()).map((p) => [p.name, p.pn ?? '', Number(p.qty), p.deliverTo])) : String(v || ''));
const same = (a: any, b: any) => plain(a) === plain(b) || (!a?.length && Array.isArray(b) && !b.length);
export const isBlank = (v: any) => (Array.isArray(v) ? !v.some((p) => p.name.trim()) : !v || !String(v).trim());

/** 替换 {{机房}}、{{机柜}}、{{型号}}。还没填的留空，并去掉这一行多出来的空格 */
export function render(text: string, vars: Record<string, string | undefined>) {
  return text.split('\n').map((line) => {
    const out = line.replace(/\{\{\s*(机房|机柜|型号)\s*\}\}/g, (_, k: string) => vars[k]?.trim() ?? '');
    return out === line ? line : out.replace(/ {2,}/g, ' ').trim();
  }).join('\n');
}

/** 接口给的内容转成表单里的写法 */
export function toForm(content: Flat, vars: Record<string, string | undefined> = {}): Flat {
  const out: Flat = {};
  for (const [k, v] of Object.entries(content)) {
    if (v === null || v === undefined) continue;
    if (k === 'extra') for (const [key, x] of Object.entries(v as Flat)) out[`extra.${key}`] = x;
    else if (k === 'title' || k === 'description') out[k] = render(v, vars);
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

/** 撤销带入：只还原人没有改过的 */
export const undo = (cur: Flat, a: Applied): Flat => Object.fromEntries(Object.keys(a.filled).filter((k) => same(cur[k], a.filled[k])).map((k) => [k, a.before[k]]));

/** 选了模板。已经用过别的模板时，先还原它填的、人没有改过的，再填新的。patch 是要改的字段 */
export function apply(cur: Flat, t: { id: number; name: string; content: Flat }, vars: Record<string, string | undefined>, prev?: Applied | null): { patch: Flat; applied: Applied } {
  const back = prev ? undo(cur, prev) : {};
  const base = { ...cur, ...back };
  const next = toForm(t.content, vars);
  // 上一个模板勾的高危被人取消了，就按人的意思，不再勾上
  if (prev?.filled.highRisk && !cur.highRisk) delete next.highRisk;
  const { filled, kept } = fillBlank(base, next);
  return { patch: { ...back, ...filled }, applied: { id: t.id, name: t.name, content: t.content, filled, before: Object.fromEntries(Object.keys(filled).map((k) => [k, base[k]])), kept } };
}

/** 选模板以后才填机房、机柜或型号时，更新模板写的标题和描述。人改过的不动 */
export function refresh(cur: Flat, a: Applied, vars: Record<string, string | undefined>): Flat | null {
  const next = toForm({ title: a.content.title, description: a.content.description }, vars);
  const patch = Object.fromEntries(Object.keys(next).filter((k) => k in a.filled && same(cur[k], a.filled[k]) && next[k] !== a.filled[k]).map((k) => [k, next[k]]));
  return Object.keys(patch).length ? patch : null;
}
