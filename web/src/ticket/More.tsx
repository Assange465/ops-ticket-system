import { useRef, useState, type ReactNode } from 'react';
import { Button } from '../ui.tsx';

/** 不常用的和危险的操作收在这里。Tab 依次走过，Esc 关闭并回到按钮 */
export function More({ children, up, label = '更多', className }: { children: ReactNode; up?: boolean; label?: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <div ref={box} className="pop-host" onBlur={(e) => { if (!box.current?.contains(e.relatedTarget) && e.relatedTarget) setOpen(false); }}
      onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); btn.current?.focus(); } }}>
      <Button ref={btn} className={className} aria-expanded={open} onClick={() => setOpen(!open)}>{label}</Button>
      {/* 点窗口以外的地方也关闭 */}
      {open && <><div className="menu-back" onClick={() => setOpen(false)} /><div className={`menu ${up ? 'up' : ''}`} onClick={(e) => { if ((e.target as HTMLElement).closest('button, a')) { setOpen(false); btn.current?.focus(); } }}>{children}</div></>}
    </div>
  );
}
