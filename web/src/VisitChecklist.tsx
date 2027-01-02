import { useState } from 'react';
import { useAction, useApi } from './api.ts';
import { fmt } from './format.ts';
import { Gallery, Upload } from './Photos.tsx';
import { Area, Button, ErrorNote } from './ui.tsx';

export type Stage = 'before' | 'onsite' | 'leave';
export const STAGE: Record<Stage, string> = { before: '出发前', onsite: '现场', leave: '离场前' };
export const ACTOR = { field: '现场的人', office: 'TAM 或二线' } as const;
interface Item {
  id: number | null; itemKey: string; title: string; note: string | null; stage: Stage; actor: keyof typeof ACTOR;
  required: boolean; needPhoto: boolean; needResult: boolean; status: 'pending' | 'done' | 'na';
  resultText: string | null; naReason: string | null; attachments: any[]; completedByName: string | null; completedAt: string | null;
  canCheck: boolean; blockedBy: { title: string } | null;
}
export const useChecklist = (ticketId: number, visitId: number) => useApi<{ canRegenerate: boolean; items: Item[] }>(`/tickets/${ticketId}/visits/${visitId}/checklist`);
/** 现场的人离场前还要做的必做项 */
export const undoneItems = (items: Item[] = []) => items.filter((i) => i.required && i.actor === 'field' && i.stage !== 'before' && i.status === 'pending').map((i) => i.title);

/** 一次上门的清单。只要确认的点一次就完成；做完的收成一行，可以撤销。 */
export function VisitChecklist({ ticketId, visitId, status, stage }: { ticketId: number; visitId: number; status?: string; stage?: Stage }) {
  const q = useChecklist(ticketId, visitId);
  const again = useAction('已按现在的模板重新生成');
  const items = (q.data?.items ?? []).filter((i) => !stage || i.stage === stage);
  if (q.error && !q.data) return <ErrorNote error={q.error} />;
  if (!items.length && !q.data?.canRegenerate) return null;
  const now: Stage[] = status === 'planned' ? ['before'] : status === 'in_progress' ? ['before', 'onsite', 'leave'] : [];
  return (
    <section className="stack tight" aria-label="检查清单">
      {(Object.keys(STAGE) as Stage[]).map((k) => {
        const list = items.filter((i) => i.stage === k);
        const left = list.filter((i) => i.status === 'pending');
        const must = left.filter((i) => i.required).length;
        return list.length > 0 && (
          <details key={`${k}${status}`} open={left.length > 0 && (!status || now.includes(k))}>
            <summary><b>{STAGE[k]}清单</b> <span className={`tag ${must ? 'warn' : left.length ? '' : 'ok'}`}>{left.length ? `还有 ${left.length} 项` : '都做完了'}</span></summary>
            <ul className="lines">{list.map((i) => <Line key={i.itemKey} i={i} ticketId={ticketId} visitId={visitId} />)}</ul>
          </details>);
      })}
      {q.data!.canRegenerate && <div><Button kind="quiet" size="sm" className="-ml-cell" busy={again.busy} onClick={() => again.run('POST', `/tickets/${ticketId}/visits/${visitId}/checklist/regenerate`, {})}>清单有变化，重新生成</Button></div>}
      <ErrorNote error={again.error} />
    </section>
  );
}

function Line({ i, ticketId, visitId }: { i: Item; ticketId: number; visitId: number }) {
  const a = useAction();
  // 离场窗口里也会用到，外面已经有表单，这里不能再套一个
  const [form, setForm] = useState<'done' | 'na' | null>(null);
  const [text, setText] = useState('');
  const [photos, setPhotos] = useState<number[]>([]);
  const send = async (status: Item['status']) => {
    const r = await a.run('POST', `/tickets/${ticketId}/visits/${visitId}/checklist/check`, {
      ...(i.id ? { itemId: i.id } : { itemKey: i.itemKey }), status,
      ...(status === 'na' ? { naReason: text } : status === 'done' ? { resultText: text, attachmentIds: photos } : {}),
    });
    if (r) { setForm(null); setText(''); setPhotos([]); }
  };
  const open = (f: 'done' | 'na') => { a.reset(); setText(''); setForm(f); };
  if (i.status !== 'pending') return (
    <li><div><span className={`tag ${i.status === 'done' ? 'ok' : ''}`}>{i.status === 'done' ? '✓' : '不适用'}</span> {i.title}
      <div><small>{[i.resultText ?? i.naReason, i.completedByName, fmt(i.completedAt)].filter(Boolean).join('，')}</small></div>
      {i.attachments.length > 0 && <Gallery items={i.attachments} />}<ErrorNote error={a.error} /></div>
      {i.canCheck && <Button kind="quiet" busy={a.busy} onClick={() => send('pending')}>{a.busy ? '正在保存' : '撤销'}</Button>}</li>);
  const extra = i.needPhoto || i.needResult;
  return (
    <li><div className="grow"><b>{i.title}</b>{!i.required && <small className="dim">（选做）</small>}
      {i.note && <p className="dim pre">{i.note}</p>}
      {i.blockedBy ? <div><small>要先做完：{i.blockedBy.title}</small></div> : !i.canCheck && <div><small>由{i.actor === 'office' && ' '}{ACTOR[i.actor]}来做</small></div>}
      {form && (
        <div className="stack tight">
          {form === 'na' && <Area label="为什么不适用" required maxLength={500} rows={2} autoFocus value={text} onChange={(e) => setText(e.target.value)} />}
          {form === 'done' && i.needResult && <Area label="结果" required maxLength={2000} rows={2} value={text} onChange={(e) => setText(e.target.value)} />}
          {form === 'done' && i.needPhoto && <div className="row"><Upload ticketId={ticketId} visitId={visitId} kind="onsite" label={photos.length ? '再传一张' : '上传照片'} onDone={(ids) => setPhotos((x) => [...x, ...ids])} /><small>{photos.length ? `已传 ${photos.length} 张` : '至少一张'}</small></div>}
          <div className="row"><Button kind="primary" busy={a.busy} disabled={(form === 'na' || i.needResult) && !text.trim() || (form === 'done' && i.needPhoto && !photos.length)} onClick={() => send(form)}>{a.busy ? '正在保存' : form === 'na' ? '标记不适用' : '做完了'}</Button><Button onClick={() => setForm(null)}>收起</Button></div>
        </div>)}
      <ErrorNote error={a.error} /></div>
      {!form && i.canCheck && !i.blockedBy && <div className="row"><Button busy={a.busy} onClick={() => (extra ? open('done') : send('done'))}>{a.busy ? '正在保存' : extra ? (i.needPhoto ? '拍照登记' : '填写结果') : '做完了'}</Button><Button kind="quiet" onClick={() => open('na')}>不适用</Button></div>}</li>
  );
}
