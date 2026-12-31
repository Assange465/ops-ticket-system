import { useQuery } from '@tanstack/react-query';
import { api, useApi } from '../api.ts';
import type { Query } from './filters.ts';

export interface View {
  key: string; id: number | null; name: string; query: Query; shared: boolean; mine: boolean; owner: string | null; canEdit: boolean; hidden: boolean;
  /** 有的条件现在不能用了，已经去掉 */
  dropped: boolean;
  /** 条件里已停用的项目、机房、客户或人 */
  inactive: string[];
}
export interface Views { default: string | null; canShare: boolean; rows: View[] }
export const useViews = () => useApi<Views>('/views', { keep: true });

export const hrefOf = (v: { key: string; query: Query }) => `/tickets?${new URLSearchParams({ view: v.key, ...v.query })}`;

const EVERY = 30_000;
type Counts = { counts: Record<string, number>; max: number };
let last: { at: number; of: string; data: Counts } | null = null;
/** 退出登录后，下一个人不能看到上一个人的数量 */
if (typeof window !== 'undefined') window.addEventListener('ops:logout', () => { last = null; });

/**
 * 每个视图有几张。工单一有变动页面就会重新读取，这里最多每 30 秒真的数一次，其余时候用上一次的。
 * 视图改过时马上重数。
 */
export function useCounts(user: number, views: View[] | undefined): (key: string) => string {
  const of = JSON.stringify([user, views?.filter((v) => !v.hidden).map((v) => [v.key, v.query])]);
  const { data } = useQuery<Counts>({
    queryKey: ['/views/counts', of], enabled: !!views, refetchInterval: EVERY, placeholderData: (prev) => prev,
    queryFn: async () => {
      if (last?.of === of && Date.now() - last.at < EVERY - 1000) return last.data;
      const at = Date.now();
      const data = await api<Counts>('GET', '/views/counts');
      last = { at, of, data };
      return data;
    },
  });
  return (key) => { const n = data?.counts[key]; return n === undefined ? '' : n >= data!.max ? `${data!.max - 1}+` : String(n); };
}
