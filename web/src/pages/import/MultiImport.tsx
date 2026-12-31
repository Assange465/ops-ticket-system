import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.ts';
import type { ImportResult } from '../Import.tsx';
import { Button, Check, toast } from '../../ui.tsx';

interface Item { file: File; sheet: string; state: 'loading' | 'ready' | 'writing' | 'done'; preview: ImportResult | null; error: string | null; created: number; updated: number }

/** 两次预览的结果是否一样。前面的文件写入以后，后面文件的结果可能会变 */
const sign = (r: ImportResult) => [r.tickets, r.visits, r.updated.length, r.modified.length, r.unchanged.length, r.skipped.length, r.errors.length].join();

/** 一次选了几个文件：各自预览，按顺序逐个写入，每个文件是一个导入批次 */
export function MultiImport({ files, onReset, onSingle }: { files: File[]; onReset: () => void; onSingle: (file: File, sheet: string | undefined) => void }) {
  const [items, setItems] = useState<Item[]>(() => files.map((file) => ({ file, sheet: '', state: 'loading', preview: null, error: null, created: 0, updated: 0 })));
  const [update, setUpdate] = useState(false);
  const [busy, setBusy] = useState(true);
  const [stopped, setStopped] = useState('');
  const seq = useRef(0);
  const patch = (i: number, p: Partial<Item>) => setItems((old) => old.map((x, k) => (k === i ? { ...x, ...p } : x)));

  const send = (mode: 'preview' | 'commit', it: { file: File; sheet: string }, upd: boolean) => {
    const fd = new FormData();
    const options = { ...(it.sheet ? { sheet: it.sheet } : {}), ...(upd ? { update: true } : {}) };
    if (Object.keys(options).length) fd.append('options', JSON.stringify(options));
    fd.append('file', it.file);
    return api<ImportResult>('POST', `/import?mode=${mode}`, fd);
  };
  const previewOne = async (i: number, it: { file: File; sheet: string }, upd: boolean, mine: number) => {
    patch(i, { state: 'loading', error: null });
    try {
      const r = await send('preview', it, upd);
      if (seq.current === mine) patch(i, { state: 'ready', preview: r, sheet: r.sheet ?? '' });
    } catch (e) {
      if (seq.current === mine) patch(i, { state: 'ready', preview: null, error: (e as Error).message });
    }
  };
  const previewAll = async (upd: boolean) => {
    const mine = ++seq.current;
    setBusy(true); setStopped('');
    for (const [i, it] of items.entries()) if (it.state !== 'done' && seq.current === mine) await previewOne(i, it, upd, mine);
    if (seq.current === mine) setBusy(false);
  };
  useEffect(() => { void previewAll(false); return () => { seq.current++; }; }, []);

  // 同一个 SR 出现在几个文件里：先写入的那份会新建工单，后面的会变成已存在
  const same = useMemo(() => {
    const seen = new Map<string, number[]>();
    items.forEach((it, i) => it.preview?.srs.forEach((sr) => seen.set(sr, [...(seen.get(sr) ?? []), i])));
    return [...seen].filter(([, list]) => list.length > 1);
  }, [items]);

  const can = (it: Item) => it.state === 'ready' && !!it.preview && it.preview.errors.length === 0 && it.preview.tickets + it.preview.updated.length > 0;
  const ready = items.map((it, i) => ({ it, i })).filter(({ it }) => can(it));
  const count = ready.reduce((n, { it }) => n + it.preview!.tickets + it.preview!.updated.length, 0);

  const write = async (list: { it: Item; i: number }[]) => {
    if (busy) return;
    const mine = ++seq.current;
    setBusy(true); setStopped('');
    let wrote = 0;
    for (const { it, i } of list) {
      patch(i, { state: 'writing', error: null });
      try {
        // 写入前再看一次，和确认时看到的不一样就停下
        const now = await send('preview', it, update);
        if (sign(now) !== sign(it.preview!)) {
          patch(i, { state: 'ready', preview: now });
          setStopped(`${it.file.name} 的预览结果有变化，还没有写入。请看过新的结果再继续。`);
          break;
        }
        const r = await send('commit', it, update);
        patch(i, { state: 'done', created: r.created ?? 0, updated: r.updated.length });
        wrote++;
      } catch (e) {
        patch(i, { state: 'ready', error: (e as Error).message });
        setStopped(`${it.file.name} 没有写入，后面的文件也没有继续。`);
        break;
      }
    }
    if (wrote) toast(`写入了 ${wrote} 个文件`);
    if (seq.current === mine) setBusy(false);
  };

  return (
    <section className="panel stack">
      <header><h2>{files.length} 个文件</h2><Button kind="quiet" disabled={busy && items.some((x) => x.state === 'writing')} onClick={onReset}>重新选择</Button></header>
      <Check label="同时更新以前导入的工单。在这里改过的不会被覆盖，空单元格不清除已有内容" checked={update} disabled={busy} onChange={(e) => { setUpdate(e.target.checked); void previewAll(e.target.checked); }} />
      {same.length > 0 && (
        <div className="note warn" role="alert"><div className="stack tight">
          <b>{same.length} 个 SR 同时出现在几个文件里，先写入的那份会新建工单：</b>
          <ul className="lines">{same.slice(0, 10).map(([sr, list]) => <li key={sr}>{sr}：{list.map((i) => items[i].file.name).join('、')}</li>)}</ul>
          {same.length > 10 && <small>还有 {same.length - 10} 个没有列出。</small>}
        </div></div>
      )}
      {stopped && <div className="note warn" role="alert"><span>{stopped}</span></div>}
      <ul className="lines">
        {items.map((it, i) => {
          const p = it.preview;
          return (
            <li key={i}>
              <div>
                <b>{it.file.name}</b>
                {it.state === 'loading' && <div className="dim">正在预览…</div>}
                {it.state === 'writing' && <div className="dim">正在写入…</div>}
                {it.state === 'done' && <div className="ok">✓ 已写入：新建 {it.created} 张，更新 {it.updated} 张</div>}
                {it.state === 'ready' && p && <div>{p.rows} 行，新建 {p.tickets} 张{update && `，更新 ${p.updated.length} 张`}{p.skipped.length + p.unchanged.length + p.modified.length > 0 && `，已存在不处理 ${p.skipped.length + p.unchanged.length + p.modified.length} 张`}{p.warnings.length > 0 && `，提醒 ${p.warnings.length} 条`}</div>}
                {it.state === 'ready' && p && p.previousBatches.length > 0 && <div className="err">相同内容的文件以前导入过</div>}
                {it.state === 'ready' && p && p.errors.length > 0 && <div className="err">{p.errors.length} 个错误，不能在这里写入。第 {p.errors[0].row} 行 {p.errors[0].column}：{p.errors[0].message}</div>}
                {it.error && <div className="err">{it.error}</div>}
                {it.state === 'ready' && p && p.sheets.length > 1 && (
                  <label className="field"><span>工作表</span><select value={it.sheet} disabled={busy} onChange={(e) => { const next = { ...it, sheet: e.target.value }; const mine = ++seq.current; setBusy(true); void previewOne(i, next, update, mine).then(() => { if (seq.current === mine) setBusy(false); }); }}>
                    {p.sheets.map((s) => <option key={s.name} value={s.name}>{s.name}（{s.rows} 行）</option>)}</select></label>
                )}
              </div>
              {it.state === 'ready' && <span className="row">
                {can(it) && <Button disabled={busy} onClick={() => void write([{ it, i }])}>只写这个</Button>}
                <Button kind="quiet" disabled={busy} onClick={() => onSingle(it.file, it.sheet || undefined)}>单独处理</Button></span>}
            </li>
          );
        })}
      </ul>
      <p className="dim">要改列对应或跳过错误行，用“单独处理”打开那个文件。每个文件单独一个批次，在“导入记录”里能分别查到。</p>
      <div className="actions"><Button kind="primary" busy={busy} disabled={!ready.length} onClick={() => void write(ready)}>{ready.length ? `写入 ${ready.length} 个文件，共 ${count} 张` : '没有可以写入的文件'}</Button></div>
    </section>
  );
}
