import { useState } from 'react';
import { useApi } from '../api.ts';

export interface Item {
  key: string; kind: string; text: string; visitId: number | null; partId: number | null; closures?: { id: number; platform: string; submit: boolean }[];
  unowned: boolean; mine: boolean; who: string | null; can: boolean;
}
export interface Row {
  ticketId: number; deadline: string | null; since: string; group?: 'now' | 'today' | 'later'; items?: Item[]; text?: string; nudge?: boolean; can?: boolean; ticket: any;
}
export interface Todo {
  scope: 'mine' | 'role'; tab: string; tabs: { todo: number; waiting: number; paused: number }; myVisitsToday: number;
  total: number; groups: { now: number; today: number; later: number }; countries: { name: string; n: number }[]; rows: Row[];
}
/** gone：已经不用处理了，留在原位显示成灰色。lines：一开始有几件事 */
export interface Line extends Row { gone: boolean; goneItems: string[]; lines: number }

const start = (data: Todo): Line[] => data.rows.map((r) => ({ ...r, gone: false, goneItems: [], lines: r.items?.length ?? 0 }));
const past = (a: Row, b: Row) => (a.deadline ? Date.parse(a.deadline) : Infinity) >= (b.deadline ? Date.parse(b.deadline) : Infinity);

/** 位置和分组不变，只更新内容。新来的不插进来，处理完的留在原位。 */
function merge(lines: Line[], data: Todo): Line[] {
  const live = new Map(data.rows.map((r) => [r.ticketId, r]));
  // 列表最多 200 张，排在最后一张后面的只是没有列出来，不是处理完了
  const cut = data.total > data.rows.length ? data.rows.at(-1) : undefined;
  return lines.map((old) => {
    const now = live.get(old.ticketId);
    if (!now) return cut && !old.gone && past(old, cut) ? old : { ...old, gone: true, goneItems: (old.items ?? []).map((i) => i.key) };
    const fresh = new Map((now.items ?? []).map((i) => [i.key, i]));
    const kept = (old.items ?? []).map((i) => fresh.get(i.key) ?? i);
    const added = (now.items ?? []).filter((i) => !kept.some((k) => k.key === i.key));
    return { ...now, group: old.group, lines: old.lines, items: now.items && [...kept, ...added], gone: false, goneItems: kept.filter((i) => !fresh.has(i.key)).map((i) => i.key) };
  });
}

/** 打开页面读到最新数据后就固定顺序，别人的操作不会让正在看的行移动。 */
export function useSteady(url: string) {
  const q = useApi<Todo>(url);
  const [st, set] = useState<{ from?: Todo; lines: Line[]; settled: boolean }>({ lines: [], settled: false });
  const settled = st.settled || (!!q.data && !q.isFetching);
  if (q.data && st.from !== q.data) set({ from: q.data, lines: st.settled ? merge(st.lines, q.data) : start(q.data), settled });
  else if (settled !== st.settled) set({ ...st, settled });
  const known = new Set(st.lines.map((l) => l.ticketId));
  return { q, lines: st.lines, fresh: q.data?.rows.filter((r) => !known.has(r.ticketId)).length ?? 0, resort: () => q.data && set({ from: q.data, lines: start(q.data), settled: true }) };
}
