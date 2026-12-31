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

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData;
  let res: Response;
  try {
    res = await fetch('/api' + url, {
      method, credentials: 'same-origin',
      headers: { 'x-requested-with': 'ops', ...(body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', '连不上服务器，内容没有保存。请检查网络后再试一次');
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

/**
 * 提交修改。只有服务器确认保存后才提示成功；失败时显示原因，已填的内容不会丢。
 * run 返回是否成功，出错信息在 error 里。
 */
export function useAction(done?: string) {
  const qc = useQueryClient();
  const m = useMutation<any, ApiError, { method: string; url: string; body?: unknown }>({
    mutationFn: ({ method, url, body }) => api(method, url, body),
  });
  return {
    busy: m.isPending, error: m.error, reset: m.reset,
    async run(method: string, url: string, body?: unknown): Promise<any | undefined> {
      try {
        const r = await m.mutateAsync({ method, url, body });
        await qc.invalidateQueries();
        if (done) toast(done);
        return r ?? {};
      } catch { return undefined; }
    },
  };
}
