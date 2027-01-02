import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router';
import { api, type ApiError } from '../api.ts';
import { useSession } from '../session.tsx';
import { Button, Check, ErrorNote, toast } from '../ui.tsx';
import { autoNext, markDone, readBatch, setAutoNext, upcoming, type Batch } from './batch.ts';
import { said, stepDone, tasksOf } from './tasks.ts';

/** pane：在工作台右边打开，列表就在旁边，不用“返回列表” */
export interface Nav { batch: Batch | null; open: (to: number) => void; back: () => void; pane?: boolean }
/** 这张工单在哪个列表里，怎么去上一张、下一张和回列表 */
export function useBatch(id: number): Nav {
  const loc = useLocation();
  const go = useNavigate();
  const batch = readBatch((loc.state as any)?.batch, id);
  return {
    batch,
    /** 替换当前这一条浏览记录，这样后退总是回到列表 */
    open: (to) => void go(`/tickets/${to}`, { replace: true, state: { batch: batch!.key, step: true } }),
    back: () => void (window.history.state?.idx > 0 ? go(-1) : go(batch!.back, { replace: true })),
  };
}

/** 最上面一行：待审核 第 3 / 12 张 */
export function BatchBar({ id, nav }: { id: number; nav: Nav }) {
  const [auto, setAuto] = useState(autoNext);
  const b = nav.batch;
  if (!b) return null;
  const at = b.ids.indexOf(id);
  return (
    <nav className="flex flex-wrap items-center gap-item border-b px-panel py-cell max-md:px-cell" aria-label="这一批工单">
      <span className="flex-1 whitespace-nowrap"><b>{b.from}</b> 第 {at + 1} / {b.ids.length}<span className="max-md:sr-only"> 张</span></span>
      {auto && <Check label="处理完自动打开下一张" checked onChange={() => { setAutoNext(false); setAuto(false); }} />}
      <Button disabled={at === 0} onClick={() => nav.open(b.ids[at - 1]!)}>上一张</Button>
      <Button disabled={at === b.ids.length - 1} onClick={() => nav.open(b.ids[at + 1]!)}>下一张</Button>
      <Button onClick={nav.back} aria-label="返回列表">返回<span className="-ml-item max-md:hidden">列表</span></Button>
    </nav>
  );
}

/**
 * 自己在这一页动手以后，原来要做的事都没有了，就是这一步做完了。
 * 返回刚才做了什么；还没做完、或者是别人做完的，返回空。
 */
export function useStepDone(t: any, kinds?: string[]): string {
  const s = useSession();
  const qc = useQueryClient();
  const now = tasksOf(t, s.user, kinds);
  const latest = useRef(now);
  latest.current = now;
  const [act, setAct] = useState<{ text: string; before: Map<string, string> } | null>(null);
  useEffect(() => {
    const url = `/tickets/${t.id}`;
    const start = new Map<number, Map<string, string>>();
    return qc.getMutationCache().subscribe((e) => {
      if (e.type !== 'updated') return;
      const v = e.mutation.state.variables as { method: string; url: string; body: any } | undefined;
      if (!v || (v.url !== url && !v.url.startsWith(`${url}/`))) return;
      // 提交时先记下有哪些事。等到成功再看，工单可能已经是新的了
      if (e.action.type === 'pending') start.set(e.mutation.mutationId, new Map(latest.current));
      if (e.action.type !== 'success') return;
      const text = said(v.method, v.url, v.body);
      const before = start.get(e.mutation.mutationId) ?? new Map();
      if (text) setAct((old) => ({ text, before: new Map([...(old?.before ?? []), ...before]) }));
    });
  }, [qc, t.id]);
  return act && stepDone(act.before, now) ? act.text : '';
}

type Found = { id: number; title: string } | 'none' | null;
/** 做完以后，去哪一张。已经不用自己处理的跳过 */
export function NextOne({ t, nav, done, undo }: { t: any; nav: Nav; done: string; undo?: { busy: boolean; run: () => void } }) {
  const s = useSession();
  const qc = useQueryClient();
  const b = nav.batch as Batch;
  const [found, setFound] = useState<Found>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [auto, setAuto] = useState(autoNext);
  const [again, setAgain] = useState(0);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    markDone(b, t.id, true);
    setError(null);
    (async () => {
      const ids = upcoming(readBatch(b.key, t.id) ?? b, t.id);
      // 一次看几张，按原来的顺序取第一张还要自己处理的
      for (let i = 0; i < ids.length && live; i += 4) {
        const some = await Promise.all(ids.slice(i, i + 4).map((id) => qc.fetchQuery({ queryKey: [`/tickets/${id}`], queryFn: () => api('GET', `/tickets/${id}`), staleTime: 5000 })
          .catch((e: ApiError) => { if (e.status === 403 || e.status === 404) return null; throw e; })));
        const hit = some.find((x) => x && tasksOf(x, s.user, b.kinds).size > 0);
        if (hit) return { id: hit.id, title: hit.summary };
      }
      return 'none' as const;
    })().then((r) => {
      if (!live) return;
      if (!autoNext()) return setFound(r);
      toast(r === 'none' ? `${done}。这一批都处理完了` : `${done}，已打开下一张`);
      if (r === 'none') nav.back(); else nav.open(r.id);
    }, (e) => live && setError(e));
    return () => { live = false; };
  }, [t.id, again]);
  // 刚才点的按钮已经没有了，焦点放到“打开下一张”，只用键盘也能接着做。人已经在别处操作时不抢
  useEffect(() => {
    if (!found) return;
    const timer = setTimeout(() => { const a = document.activeElement; if (!a || a === document.body || a.matches(':disabled') || a.id === 'step') btn.current?.focus(); }, 0);
    return () => clearTimeout(timer);
  }, [found]);
  return (
    <div className="flex flex-col gap-item rounded-lg bg-success-muted p-box">
      <p role="status"><b>✓ {done}。</b>{found === 'none' ? '这一批都处理完了。' : found ? <>下一张：{found.title}</> : !error && '正在找下一张…'}</p>
      {error && <ErrorNote error={error} />}
      <div className="row">
        {error ? <><Button kind="primary" onClick={() => setAgain((n) => n + 1)}>重试</Button>{!nav.pane && <Button onClick={nav.back}>返回列表</Button>}</>
          : found === 'none' ? !nav.pane && <Button ref={btn} kind="primary" onClick={nav.back}>返回列表</Button>
          : found && <Button ref={btn} kind="primary" onClick={() => nav.open(found.id)}>打开下一张</Button>}
        {undo && <Button kind="quiet" busy={undo.busy} onClick={undo.run}>撤销</Button>}
        {found && found !== 'none' && <Check label="以后处理完自动打开下一张" checked={auto} onChange={(e) => { setAutoNext(e.target.checked); setAuto(e.target.checked); }} />}</div>
    </div>
  );
}
