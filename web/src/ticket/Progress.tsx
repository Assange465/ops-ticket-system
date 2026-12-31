import { useState } from 'react';
import { Comment, CommentForm } from '../Comments.tsx';
import { fmt } from '../format.ts';
import { Button, Check } from '../ui.tsx';
import { eventsOf } from './events.ts';

const FIRST = 12;

/** 处理记录和关键动作按时间排在一起，新的在上面 */
export function Progress({ t, folded }: { t: any; folded: boolean }) {
  const [only, setOnly] = useState(false);
  const [all, setAll] = useState(false);
  const rows = [
    ...t.comments.map((c: any) => ({ key: `c${c.id}`, at: c.createdAt as string, c })),
    ...(only ? [] : eventsOf(t).map((e) => ({ key: `e${e.id}`, at: e.at, e }))),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.key < b.key ? 1 : -1)) as { key: string; at: string; c?: any; e?: ReturnType<typeof eventsOf>[number] }[];
  const shown = all ? rows : rows.slice(0, FIRST);
  return (
    <details className="panel" open={!folded}>
      <summary><h2>进展</h2><small>{t.comments.length ? `${t.comments.length} 条处理记录` : '还没有处理记录'}</small></summary>
      <div className="stack">
        <CommentForm t={t} />
        {t.comments.length > 0 && <Check label="只看处理记录" checked={only} onChange={(e) => setOnly(e.target.checked)} />}
        <ul className="lines progress">{shown.map(({ key, c, e }) => (c ? <Comment key={key} ticketId={t.id} c={c} /> : <li key={key} className="event"><div><small>{e!.who} {fmt(e!.at)}</small> {e!.text}</div></li>))}</ul>
        {rows.length > shown.length && <div><Button onClick={() => setAll(true)}>显示全部 {rows.length} 条</Button></div>}
      </div>
    </details>
  );
}
