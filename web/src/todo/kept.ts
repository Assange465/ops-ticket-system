import { useState } from 'react';

/** group 是打开清单时它在哪一组；mine 是曾经轮到自己；done 是轮到过自己、现在不用了；gone 是已经不在清单里 */
export interface Kept { t: any; group: string; mine: boolean; done: boolean; gone: boolean }
const NEW = '新来的';

/**
 * 做完一件，那一张留在原处，免得点错下一张。新来的排在最后一组。点“重新排一下”才换位置。
 * settled：读到最新的数据以前一直重排，旧缓存不会被当成“做完了”。
 */
export function useKept(key: string, rows: any[] | undefined, settled: boolean, groupOf: (t: any) => string, isMine: (t: any) => boolean, order: readonly string[]) {
  const [st, set] = useState<{ key: string; firm: boolean; list: { id: number; t: any; group: string; mine: boolean }[] }>({ key: '', firm: false, list: [] });
  const at = (g: string) => (order.includes(g) ? order.indexOf(g) : order.length);
  const fresh = () => (rows ?? []).map((t) => ({ id: t.id as number, t, group: groupOf(t), mine: isMine(t) })).sort((a, b) => at(a.group) - at(b.group));
  let list = st.list;
  if (!rows) { list = []; if (st.key) set({ key: '', firm: false, list }); }
  else if (st.key !== key || !st.firm) {
    list = fresh();
    if (st.key !== key || settled || list.length !== st.list.length) set({ key, firm: settled, list });
  } else {
    const now = new Map(rows.map((t) => [t.id as number, t]));
    list = st.list.map((k) => { const t = now.get(k.id); now.delete(k.id); return { ...k, t: t ?? k.t, mine: k.mine || (!!t && isMine(t)) }; });
    for (const t of now.values()) list.push({ id: t.id, t, group: NEW, mine: isMine(t) });
    if (list.length !== st.list.length || list.some((k, i) => k.t !== st.list[i]!.t || k.mine !== st.list[i]!.mine)) set({ ...st, list });
  }
  const live = new Set((rows ?? []).map((t) => t.id as number));
  const out: Kept[] = list.map((k) => { const gone = !live.has(k.id); return { t: k.t, group: k.group, mine: k.mine, gone, done: k.mine && (gone || !isMine(k.t)) }; });
  return { list: out, changed: st.firm && out.some((k) => k.gone || k.done || k.group !== groupOf(k.t)), resort: () => set({ key, firm: true, list: fresh() }) };
}
