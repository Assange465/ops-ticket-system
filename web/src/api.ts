import { useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from './ui.tsx';

export class ApiError extends Error {
  status: number;
  code: string;
  details: any;
  constructor(status: number, code: string, message: string, details?: any) {
    super(message);
    this.status = status; this.code = code; this.details = details;
  }
}

export async function api<T = any>(method: string, url: string, body?: unknown, key?: string): Promise<T> {
  const isForm = body instanceof FormData;
  let res: Response;
  try {
    res = await fetch('/api' + url, {
      method, credentials: 'same-origin',
      headers: { 'x-requested-with': 'ops', ...(key ? { 'x-request-key': key } : {}), ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', key ? '连不上服务器，内容可能没有保存。请检查网络后再提交一次，不会重复保存' : '连不上服务器，请检查网络后再试一次');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && url !== '/login' && url !== '/me') window.dispatchEvent(new Event('ops:logout'));
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? '服务器出错了，请稍后再试', data?.details);
  }
  return data;
}

/** 读取数据。工单有更新时会自动重新读取。 */
export function useApi<T = any>(url: string | null, opts: { keep?: boolean } = {}) {
  return useQuery<T, ApiError>({
    queryKey: [url], queryFn: () => api<T>('GET', url!), enabled: !!url,
    placeholderData: opts.keep ? (prev) => prev : undefined,
  });
}

/** 没有收到服务器的明确答复，不知道有没有保存 */
const unsure = (e: ApiError) => [0, 502, 503, 504].includes(e.status) || e.code === 'in_progress';
/** 局域网里用 http 打开时没有 crypto.randomUUID */
function newKey() {
  const h = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * 提交修改。只有服务器确认保存后才提示成功；失败时显示原因，已填的内容不会丢。
 * 断网时等联网后自动提交；没有答复时自动重试 3 次。每次提交带一个编号，重试不会重复保存。
 * run 返回是否成功，出错信息在 error 里。
 */
export function useAction(done?: string) {
  const qc = useQueryClient();
  const m = useMutation<any, ApiError, { method: string; url: string; body?: unknown; key: string }>({
    mutationFn: ({ method, url, body, key }) => api(method, url, body, key),
    retry: (n, e) => n < 3 && unsure(e), retryDelay: (n) => 1000 * 2 ** n,
  });
  const last = useRef({ same: '', key: '' });
  const sending = useRef('');
  return {
    busy: m.isPending, error: m.error, reset: m.reset,
    async run(method: string, url: string, body?: unknown): Promise<any | undefined> {
      // 没有答复的提交，内容没变再点一次时沿用原来的编号
      const same = JSON.stringify([method, url, body]);
      // 连点两下：第一次还没答复，第二次不用再发
      if (!(body instanceof FormData) && sending.current === same) return undefined;
      const key = last.current.same === same ? last.current.key : newKey();
      last.current = { same, key };
      sending.current = same;
      try {
        const r = await m.mutateAsync({ method, url, body, key });
        last.current = { same: '', key: '' };
        await qc.invalidateQueries();
        if (done) toast(done);
        return r ?? {};
      } catch (e) {
        if (!unsure(e as ApiError)) last.current = { same: '', key: '' };
        return undefined;
      } finally {
        if (sending.current === same) sending.current = '';
      }
    },
  };
}
