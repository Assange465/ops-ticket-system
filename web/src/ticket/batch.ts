// 从列表打开工单时，记住当时列表里有哪些工单，处理完一张能直接到下一张。只记在这个标签页里。
import { useState } from 'react';
import { useLocation } from 'react-router';

const KEY = 'ops-batch';
const AUTO = 'ops-auto-next';
const MAX = 200;
const newKey = () => Math.random().toString(36).slice(2);
/** kinds：在这个列表里要做的是哪几种事，不填就是所有轮到自己的事。mine：列表里轮到自己的，别的不用去看。done：已经处理完的 */
export interface Batch { key: string; from: string; back: string; ids: number[]; kinds?: string[]; mine?: number[]; done: number[] }

/** 存不下时（例如隐私模式）就当作没有列表，工单照常打开 */
const save = (b: Batch) => { try { sessionStorage.setItem(KEY, JSON.stringify(b)); } catch { /* 没有连续处理，不影响使用 */ } };
const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Batch | null; } catch { return null; } };
export function readBatch(key: unknown, id: number): Batch | null {
  const b = read();
  return b && b.key === key && b.ids.includes(id) ? b : null;
}
/** 工作台右边打开的工单：刚才点过这个清单就接着用，没有点过（自动打开第一张）就现在记一份 */
export function paneBatch(from: string, id: number, ids: number[], mine?: number[]): Batch {
  const old = read();
  if (old && old.from === from && old.ids.includes(id)) return old;
  const b: Batch = { key: newKey(), from, back: '/workbench', ids: [...new Set([...ids, id])].slice(-MAX), mine, done: [] };
  save(b);
  return b;
}
export function markDone(b: Batch, id: number, done: boolean) {
  const old = readBatch(b.key, id);
  if (old && old.done.includes(id) !== done) save({ ...old, done: done ? [...old.done, id] : old.done.filter((x) => x !== id) });
}
/** 后面的在前，再绕回前面的。处理完的不再看 */
export function upcoming(b: Batch, id: number): number[] {
  const at = b.ids.indexOf(id);
  return [...b.ids.slice(at + 1), ...b.ids.slice(0, at)].filter((x) => !b.done.includes(x) && (!b.mine || b.mine.includes(x)));
}

/** 列表里打开工单的链接：<Link {...open(id)}> */
export function useBatchLinks(from: string, ids: number[], kinds?: string[], mine?: number[]) {
  const loc = useLocation();
  const [key] = useState(newKey);
  return (id: number) => ({
    to: `/tickets/${id}`, state: { batch: key },
    onClick: () => save({ key, from, back: loc.pathname + loc.search, ids: [...new Set(ids)].slice(0, MAX), kinds, mine, done: [] }),
  });
}
export type OpenLink = ReturnType<typeof useBatchLinks>;

export const autoNext = () => { try { return localStorage.getItem(AUTO) === '1'; } catch { return false; } };
export const setAutoNext = (on: boolean) => { try { if (on) localStorage.setItem(AUTO, '1'); else localStorage.removeItem(AUTO); } catch { /* 记不住就只在这一次有效 */ } };
