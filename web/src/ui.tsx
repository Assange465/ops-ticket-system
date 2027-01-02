import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { XIcon } from 'lucide-react';
import type { ApiError } from './api.ts';
import { buttonVariants } from './components/ui/button.tsx';
import { fmt, SLA, span, STATUS, urgency } from './format.ts';
import { cn } from './lib/utils.ts';

type Kind = 'primary' | 'plain' | 'quiet' | 'danger';
const VARIANT = { primary: 'default', plain: 'outline', quiet: 'ghost', danger: 'destructive' } as const;
/** 按钮的样子都来自 components/ui/button.tsx。链接要做成按钮时，把它写进 className。btn 和 primary 留给键盘操作的代码找按钮用 */
export const btn = (kind: Kind = 'plain', className?: string, size: 'default' | 'sm' | 'icon' = 'default') => cn('btn', kind, buttonVariants({ variant: VARIANT[kind], size }), className);
export function Button({ kind = 'plain', size, busy, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: Kind; size?: 'default' | 'sm' | 'icon'; busy?: boolean; ref?: Ref<HTMLButtonElement> }) {
  return <button type="button" {...rest} className={btn(kind, className, size)} disabled={rest.disabled || busy} aria-busy={busy}>{children}</button>;
}

type Labeled = { label: string; hint?: ReactNode; error?: string; wide?: boolean };
function Wrap({ label, hint, error, wide, required, children }: Labeled & { required?: boolean; children: (id: string, desc?: string) => ReactNode }) {
  const id = useId();
  const desc = hint || error ? id + 'd' : undefined;
  return (
    <div className={`field ${wide ? 'wide' : ''} ${error ? 'bad' : ''}`}>
      <label htmlFor={id}>{label}{required && <span className="req" aria-hidden> *</span>}</label>
      {children(id, desc)}
      {desc && <div id={desc} className={error ? 'err' : 'hint'}>{error ?? hint}</div>}
    </div>
  );
}
export const Input = ({ label, hint, error, wide, ...p }: Labeled & InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) =>
  <Wrap {...{ label, hint, error, wide }} required={p.required}>{(id, d) => <input id={id} aria-describedby={d} aria-invalid={!!error} data-focus={p.autoFocus || undefined} {...p} />}</Wrap>;
export const Area = ({ label, hint, error, wide = true, ...p }: Labeled & TextareaHTMLAttributes<HTMLTextAreaElement>) =>
  <Wrap {...{ label, hint, error, wide }} required={p.required}>{(id, d) => <textarea id={id} rows={3} aria-describedby={d} aria-invalid={!!error} data-focus={p.autoFocus || undefined} {...p} />}</Wrap>;
export const Select = ({ label, hint, error, wide, children, ...p }: Labeled & SelectHTMLAttributes<HTMLSelectElement>) =>
  <Wrap {...{ label, hint, error, wide }} required={p.required}>{(id, d) => <select id={id} aria-describedby={d} {...p}>{children}</select>}</Wrap>;
export const Check = ({ label, ...p }: { label: ReactNode; ref?: Ref<HTMLInputElement> } & InputHTMLAttributes<HTMLInputElement>) =>
  <label className="check"><input type="checkbox" {...p} /><span>{label}</span></label>;

/** 用浏览器自带的 dialog：焦点留在窗口内。填过内容后按 Esc 或点取消会先确认。 */
export function Dialog({ title, onClose, children, dirty, wide }: { title: string; onClose: () => void; children: ReactNode; dirty?: boolean; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [asking, setAsking] = useState(false);
  const typed = useRef(false);
  const id = useId();
  // 用 layout：窗口拿掉之前先关，焦点才会回到打开它的按钮
  // autoFocus 执行时窗口还没显示，焦点会落在关闭按钮上，所以显示以后再定位一次
  useLayoutEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); d.querySelector<HTMLElement>('[data-focus]')?.focus(); return () => d.close(); }, []);
  const close = () => { if (dirty ?? typed.current) setAsking(true); else onClose(); };
  return (
    <dialog ref={ref} className={wide ? 'wide' : ''} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); close(); }} onInput={() => { typed.current = true; }} onSubmit={() => setAsking(false)}>
      <header><h2 id={id}>{title}</h2><Button kind="quiet" size="icon" onClick={close} aria-label="关闭"><XIcon /></Button></header>
      {asking && (
        <div className="note warn" role="alert">
          <span>填写的内容还没有保存。</span>
          <span className="row"><Button kind="danger" onClick={onClose}>放弃内容</Button><Button onClick={() => setAsking(false)} autoFocus>继续填写</Button></span>
        </div>
      )}
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}

export function ErrorNote({ error }: { error: ApiError | Error | null | undefined }) {
  return error ? <div className="note bad" role="alert">{error.message}</div> : null;
}
export function Loading({ error, retry }: { error?: Error | null; retry?: () => void }) {
  if (error) return <div className="empty"><p>{error.message}</p>{retry && <Button onClick={retry}>重试</Button>}</div>;
  return <div className="empty" role="status">正在读取…</div>;
}
export const Empty = ({ children }: { children: ReactNode }) => <div className="empty">{children}</div>;

const TONE: Record<string, string> = {
  new: 'warn', waiting_parts: 'warn', waiting_onsite: 'warn', waiting_revisit: 'warn', rework: 'bad',
  scheduled: 'info', in_progress: 'info', pending_review: 'info', waiting_customer: 'info', closed: 'ok', cancelled: 'mute',
};
export const Status = ({ value }: { value: string }) => <span className={`tag ${TONE[value] ?? ''}`}>{STATUS[value] ?? value}</span>;

const LIVE = ['on_track', 'at_risk', 'overdue'];
/** 还在计时的工单急不急，决定这一行用不用颜色 */
export const slaUrgency = (t: { slaState: string; slaDueAt: string | null }) => (LIVE.includes(t.slaState) ? urgency(t.slaDueAt) : '');
/** 还剩多久。颜色只表示急，文字也写明了，看不清颜色也能分辨 */
export function Sla({ state, due }: { state: string; due?: string | null }) {
  const left = due && LIVE.includes(state) ? Date.parse(due) - Date.now() : null;
  const text = left === null ? SLA[state] : `${left < 0 ? '超时' : '剩'} ${span(left)}`;
  return <span className={`sla ${left === null ? '' : urgency(due)}`} title={due ? `截止 ${fmt(due)}` : undefined}>{text}</span>;
}

export function Pager({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return (
    <nav className="pager" aria-label="分页">
      <span>共 {total} 条{pages > 1 && `，第 ${page} / ${pages} 页`}</span>
      {pages > 1 && <><Button disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</Button><Button disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</Button></>}
    </nav>
  );
}

let push: (m: string) => void = () => {};
export const toast = (m: string) => push(m);
export function Toasts() {
  const [items, set] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    push = (text) => { const id = Date.now() + Math.random(); set((x) => [...x, { id, text }]); setTimeout(() => set((x) => x.filter((i) => i.id !== id)), 3500); };
  }, []);
  return <div className="toasts" role="status" aria-live="polite">{items.map((i) => <div key={i.id}>{i.text}</div>)}</div>;
}
