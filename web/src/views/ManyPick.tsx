import { useId, useRef, useState } from 'react';
import { valuesOf } from './filters.ts';

/** 能选多个的下拉。Tab 或上下键走到每一项，Esc 关闭并回到按钮 */
export function ManyPick({ label, value, options, onChange, empty = '全部' }: { label: string; empty?: string; value: string | undefined; options: [string, string][]; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const id = useId();
  const on = valuesOf(value);
  // 已经选了、现在不在选项里的也列出来，才能去掉
  const all = [...options, ...on.filter((v) => !options.some(([k]) => k === v)).map((v) => [v, v] as [string, string])];
  const text = all.filter(([k]) => on.includes(k)).map(([, l]) => l).join('、');
  const move = (step: number) => {
    const list = [...box.current!.querySelectorAll<HTMLInputElement>('input')];
    const at = list.indexOf(document.activeElement as HTMLInputElement);
    list[(at + step + list.length) % list.length]?.focus();
  };
  return (
    <div ref={box} className="field many" onBlur={(e) => { if (e.relatedTarget && !box.current?.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); /* 不拦住的话，外面的窗口也会当成要关 */ setOpen(false); btn.current?.focus(); }
        if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); if (!open) setOpen(true); else move(e.key === 'ArrowDown' ? 1 : -1); }
      }}>
      <label id={id + 'l'} htmlFor={id}>{label}</label>
      <button ref={btn} type="button" id={id} className="many-btn" aria-expanded={open} aria-labelledby={`${id}l ${id}`} onClick={() => setOpen(!open)}><span>{text || empty}</span></button>
      {open && <><div className="menu-back" onClick={() => setOpen(false)} />
        <div className="many-list" role="group" aria-label={label}>{all.map(([k, l]) => (
          <label key={k} className="check"><input type="checkbox" checked={on.includes(k)} onChange={(e) => onChange((e.target.checked ? [...on, k] : on.filter((x) => x !== k)).join(','))} /><span>{l}</span></label>))}</div></>}
    </div>
  );
}
