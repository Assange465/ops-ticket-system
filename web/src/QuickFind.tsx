import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { SearchIcon } from 'lucide-react';
import { useApi } from './api.ts';
import { cn } from './lib/utils.ts';
import { useSession } from './session.tsx';
import { Button, ErrorNote, Status } from './ui.tsx';
import { cleanText } from './views/filters.ts';

type Page = { to: string; label: string };
const KEY = 'ops-recent';
const SHOW = 8;

/** 最近打开的工单。只在这台设备上记编号，内容每次重新读取；换了人就不算 */
const read = () => { try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; } };
function recent(user: number, raw = read()): number[] {
  try {
    const x = JSON.parse(raw || 'null');
    return x?.user === user && Array.isArray(x.ids) ? x.ids.filter(Number.isInteger) : [];
  } catch { return []; }
}
const watching = new Set<() => void>();
export function remember(user: number, id: number) {
  const ids = [id, ...recent(user).filter((x) => x !== id)].slice(0, SHOW + 1);
  try { localStorage.setItem(KEY, JSON.stringify({ user, ids })); } catch { /* 记不住不影响使用 */ }
  watching.forEach((f) => f());
}
export const useRecent = (user: number) => recent(user, useSyncExternalStore((f) => { watching.add(f); return () => { watching.delete(f); }; }, read));
export const clearRecent = () => { try { localStorage.removeItem(KEY); } catch { /* 没有存过 */ } };

const idIn = (path: string) => Number(/^\/tickets\/(\d+)$/.exec(path)?.[1] ?? 0);
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

let show = () => {};
export const openFinder = () => show();
export const FindButton = ({ className }: { className?: string }) => (
  <button type="button" aria-label="查找" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" onClick={openFinder} className={cn('flex h-9 w-72 items-center gap-item rounded-lg bg-muted px-cell text-muted-foreground transition-colors duration-150 outline-none hover:bg-segment active:bg-border focus-visible:ring-3 focus-visible:ring-ring/50', className)}>
    <SearchIcon aria-hidden className="size-4" strokeWidth={1.75} /><span className="truncate">SR、工单号、SN、故障、机房</span><kbd className="ml-auto shrink-0 font-sans text-xs">{MAC ? '⌘K' : 'Ctrl K'}</kbd></button>);

/** 在任何页面按 Ctrl+K（Mac 是 ⌘K）或点“查找”，粘贴编号后回车就打开 */
export function QuickFind({ pages }: { pages: Page[] }) {
  const s = useSession();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const now = idIn(pathname);
  useEffect(() => { if (now) remember(s.user.id, now); }, [now, s.user.id]);
  useEffect(() => {
    show = () => setOpen(true);
    const key = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
      const busy = document.querySelector('dialog[open]');
      if (busy && !busy.classList.contains('finder')) return; // 正在填别的窗口
      e.preventDefault(); // 不然浏览器会跳到地址栏
      setOpen(true);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  // 放到 body 下，不受页面其他部分的样式影响
  return open && createPortal(<Finder pages={pages} skip={now} onClose={() => setOpen(false)} />, document.body);
}

function Finder({ pages, skip, onClose }: { pages: Page[]; skip: number; onClose: () => void }) {
  const s = useSession();
  const go = useNavigate();
  const box = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const [text, setText] = useState('');
  const [term, setTerm] = useState('');
  const [at, setAt] = useState(0);
  /** 还没查到就按了回车，查到以后再打开 */
  const [enter, setEnter] = useState(false);
  const [ids] = useState(() => recent(s.user.id).filter((x) => x !== skip).slice(0, SHOW));
  const typed = cleanText(text);

  useLayoutEffect(() => { const d = box.current!; if (!d.open) d.showModal(); return () => d.close(); }, []);
  useEffect(() => { setAt(0); if (typed === term) return; const t = setTimeout(() => setTerm(typed), typed ? 250 : 0); return () => clearTimeout(t); }, [typed]);

  const found = useApi(term ? `/tickets?${new URLSearchParams({ q: term, size: '10', sort: 'match' })}` : null, { keep: true });
  const seen = useApi(!typed && ids.length ? `/tickets?ids=${ids.join(',')}&size=${SHOW}` : null);
  /** 列出来的就是现在输入的这几个字的结果 */
  const ready = typed === term && !found.isPlaceholderData && !!found.data;
  const rows: any[] = typed ? found.data?.rows ?? [] : ids.map((x) => seen.data?.rows.find((r: any) => r.id === x)).filter(Boolean);
  const low = typed.toLowerCase();
  const items = [
    ...(typed ? pages.filter((p) => p.label.toLowerCase().includes(low)).map((p) => ({ key: p.to, to: p.to, page: p.label, row: null })) : []),
    ...rows.map((r) => ({ key: `t${r.id}`, to: `/tickets/${r.id}`, page: '', row: r })),
    ...(typed && rows.length ? [{ key: 'all', to: `/tickets?${new URLSearchParams({ q: typed })}`, page: '在工单列表里看全部结果', row: null }] : []),
  ];
  const active = Math.min(at, items.length - 1);
  const choose = (i: number) => { const x = items[i]; if (x) { onClose(); void go(x.to); } };
  useEffect(() => {
    if (!enter || !ready) return;
    setEnter(false);
    choose(active); // 没有找到时什么也不打开，留在这里让人改
  }, [enter, ready]);
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const keys = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return; // 正在选拼音
    if (e.key === 'Escape') { e.preventDefault(); onClose(); } // 不然第一下只清空输入框
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (items.length) setAt((active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length); }
    if (e.key === 'Enter') { e.preventDefault(); if (!typed || ready || at > 0 || items[0]?.page) choose(active); else { setTerm(typed); setEnter(true); } }
  };
  const total = ready ? found.data.total : 0;
  const says = !typed ? (rows.length ? '最近打开的' : '输入 SR、工单号、SN、故障或机房，也可以输入页面的名称')
    : !ready ? (found.error ? '' : '正在查找…') : !total ? `没有找到工单${items.length ? '，有这些页面' : ''}` : total > rows.length ? `共 ${total} 张，先列出 ${rows.length} 张` : `找到 ${total} 张`;
  return (
    <dialog ref={box} className="finder" aria-label="查找" onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === box.current) onClose(); }}>
      <div className="finder-top">
        <input type="search" role="combobox" aria-label="查找工单或页面" aria-expanded={items.length > 0} aria-controls={id} aria-autocomplete="list" aria-activedescendant={items.length ? `${id}-${active}` : undefined}
          autoFocus autoComplete="off" spellCheck={false} placeholder="SR、工单号、SN、故障、机房" value={text} onChange={(e) => { setText(e.target.value); setEnter(false); }} onKeyDown={keys} />
        <Button kind="quiet" onClick={onClose}>关闭</Button>
      </div>
      <small role="status">{says}</small>
      <ErrorNote error={typed ? found.error : seen.error} />
      <ul ref={list} id={id} role="listbox" aria-label="结果" className={typed && !ready ? 'old' : ''}>{items.map((x, i) => (
        <li key={x.key} id={`${id}-${i}`} role="option" aria-selected={i === active} onMouseMove={() => { if (i !== active) setAt(i); }} onClick={() => choose(i)}>
          {x.row ? <><b>{x.row.summary}</b><span className="row tight"><Status value={x.row.status} /><small className="mono">{x.row.sr}</small><small>{x.row.siteName}</small></span></>
            : <span>{x.key === 'all' ? x.page : <><small>页面</small> {x.page}</>}</span>}
        </li>))}</ul>
    </dialog>
  );
}
