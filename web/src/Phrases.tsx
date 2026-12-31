import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useAction, useApi } from './api.ts';
import { useSession } from './session.tsx';
import { Button, Check, ErrorNote, Input } from './ui.tsx';

export const USE = { findings: '故障情况', action: '处理过程', next_plan: '下步计划', review_return: '退回原因', comment: '处理记录' };
export type PhraseUse = keyof typeof USE;
export interface Phrase { id: number; use: PhraseUse; title: string; body: string; faultType: string | null; vendor: string | null; shared: boolean; canEdit: boolean }
export const PRIVACY = '不要写客户名、SN 和密码。';

/** 故障类型和厂商都相同的在前，其他按标题 */
export const sortPhrases = (rows: Phrase[], faultTypes: string[], vendor?: string | null) => {
  const rank = (p: Phrase) => (p.faultType && faultTypes.includes(p.faultType) ? 2 : 0) + (p.vendor && p.vendor.toLowerCase() === vendor?.toLowerCase() ? 1 : 0);
  return [...rows].sort((a, b) => rank(b) - rank(a));
};

/**
 * 把输入框包在里面用，多出一个“常用语”按钮：
 * <Phrases use="findings" t={t} value={v.findings} onChange={(findings) => set({ findings })}><Area … /></Phrases>
 * 选中的内容插到光标的位置，不会覆盖已经写的。
 */
export function Phrases({ use, t, value, onChange, children }: { use: PhraseUse; t: any; value: string; onChange: (value: string) => void; children: ReactNode }) {
  const faultTypes: string[] = t.faultTypes ?? [], vendor: string | null = t.vendor ?? null;
  const s = useSession();
  const ref = useRef<HTMLDivElement>(null);
  const been = useRef(false); // 有没有点进过输入框。没有时接在已经写的后面
  const [mode, setMode] = useState<'' | 'pick' | 'save'>('');
  const [word, setWord] = useState('');
  const [title, setTitle] = useState('');
  const [shared, setShared] = useState(false);
  const { data, error } = useApi<{ rows: Phrase[] }>(mode ? `/phrases?use=${use}` : null);
  const a = useAction('已存为常用语');
  const box = () => ref.current!.querySelector<HTMLTextAreaElement | HTMLInputElement>('textarea, input')!;
  const shut = () => { setMode(''); setWord(''); setTitle(''); a.reset(); };
  const back = () => { shut(); box().focus(); };
  const insert = (p: Phrase) => {
    const el = box();
    const from = been.current ? el.selectionStart ?? value.length : value.length, to = been.current ? el.selectionEnd ?? from : from;
    const max = el.maxLength > 0 ? el.maxLength : Infinity;
    const before = value.slice(0, from), next = (before + (before && !/\s$/.test(before) ? '\n' : '') + p.body);
    const after = value.slice(to);
    onChange((next + (after && !/^\s/.test(after) ? '\n' : '') + after).slice(0, max));
    shut();
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(next.length, next.length); });
  };
  const found = sortPhrases((data?.rows ?? []).filter((p) => (p.title + p.body).toLowerCase().includes(word.trim().toLowerCase())), faultTypes, vendor);
  const save = async () => {
    if (!title.trim()) return;
    if (await a.run('POST', '/phrases', { use, title, body: value, faultType: faultTypes[0] ?? null, vendor, shared })) back();
  };
  const keys = (enter: () => void) => (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return; // 输入法选字时的回车和 Esc 不算
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') { e.preventDefault(); enter(); }
  };
  return (
    <div ref={ref} className="phrases" onFocus={(e) => { if (e.target === box()) been.current = true; }} onKeyDown={(e) => {
      // 只收起这个列表，不关外面的弹窗
      if (mode && e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); back(); }
    }}>
      {children}
      <div className="row">
        <Button kind="quiet" aria-expanded={mode === 'pick'} onClick={() => (mode === 'pick' ? shut() : (shut(), setMode('pick')))}>常用语</Button>
        {value.trim() && <Button kind="quiet" aria-expanded={mode === 'save'} onClick={() => (mode === 'save' ? shut() : (shut(), setMode('save')))}>把这段存为常用语</Button>}
      </div>
      {mode === 'pick' && (
        <div className="phrase-box" onKeyDown={keys(() => found[0] && insert(found[0]))}>
          <Input label={`搜索${USE[use]}的常用语`} type="search" autoFocus value={word} onChange={(e) => setWord(e.target.value)} />
          <ErrorNote error={error} />
          {data && !found.length && <p className="dim">{data.rows.length ? '没有找到' : '还没有常用语。在输入框里写好一段，可以点“把这段存为常用语”。'}</p>}
          <ul>{found.map((p) => <li key={p.id}><button type="button" onClick={() => insert(p)}><b>{p.title}</b><small>{p.body}</small></button></li>)}</ul>
        </div>)}
      {mode === 'save' && (
        <div className="phrase-box" onKeyDown={keys(() => void save())}>
          <Input label="名称" maxLength={50} autoFocus value={title} onChange={(e) => setTitle(e.target.value)} hint={`存的是上面输入框里的内容。${PRIVACY}`} />
          {s.can.templates && <Check label="所有人都能用" checked={shared} onChange={(e) => setShared(e.target.checked)} />}
          {value.length > 1000 && <p className="err">最多 1000 个字，现在有 {value.length} 个，请先缩短。</p>}
          <ErrorNote error={a.error} />
          <div className="actions"><Button onClick={back}>取消</Button><Button kind="primary" busy={a.busy} disabled={!title.trim() || value.length > 1000} onClick={() => void save()}>存为常用语</Button></div>
        </div>)}
    </div>
  );
}
