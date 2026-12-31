import { useState } from 'react';
import { useAction } from './api.ts';
import { fmt } from './format.ts';
import { Phrases } from './Phrases.tsx';
import { useSession } from './session.tsx';
import { Button, ErrorNote } from './ui.tsx';

/** 处理记录。每条单独保存，不会互相覆盖；本人可以修改或撤回。 */
export function Comments({ t }: { t: any }) {
  const a = useAction();
  const [body, setBody] = useState('');
  return (
    <section className="panel"><header><h2>处理记录</h2></header>
      <ul className="lines">{t.comments.map((c: any) => <Comment key={c.id} ticketId={t.id} c={c} />)}</ul>
      <form className="stack tight" onSubmit={async (e) => { e.preventDefault(); if (body.trim() && (await a.run('POST', `/tickets/${t.id}/comments`, { body }))) setBody(''); }}>
        <Phrases use="comment" t={t} value={body} onChange={setBody}><textarea aria-label="处理记录" rows={2} maxLength={5000} placeholder="写下进展，其他人马上能看到" value={body} onChange={(e) => setBody(e.target.value)} /></Phrases>
        <ErrorNote error={a.error} /><div className="row"><Button type="submit" busy={a.busy} disabled={!body.trim()}>添加记录</Button></div></form></section>
  );
}

function Comment({ ticketId, c }: { ticketId: number; c: any }) {
  const s = useSession();
  const a = useAction();
  const [mode, setMode] = useState<'edit' | 'withdraw' | null>(null);
  const [text, setText] = useState(c.body ?? '');
  const url = `/tickets/${ticketId}/comments/${c.id}`;
  const start = (m: 'edit' | 'withdraw') => { a.reset(); setText(c.body); setMode(m); };
  return (
    <li><div><small>{c.userName ?? '系统'} {fmt(c.createdAt)}{c.editedAt && !c.withdrawnAt && `，${fmt(c.editedAt)} 改过`}</small>
      {c.withdrawnAt ? <p className="dim">这条记录已撤回，原文在修改记录里。</p> : mode === 'edit' ? (
        <form className="stack tight" onSubmit={async (e) => { e.preventDefault(); if (text.trim() && (await a.run('PATCH', url, { body: text }))) setMode(null); }}>
          <textarea aria-label="修改处理记录" rows={3} maxLength={5000} autoFocus value={text} onChange={(e) => setText(e.target.value)} />
          <div className="row"><Button type="submit" kind="primary" busy={a.busy} disabled={!text.trim()}>保存</Button><Button onClick={() => setMode(null)}>不改了</Button></div></form>
      ) : <p className="pre">{c.body}</p>}
      <ErrorNote error={a.error} /></div>
      {c.userId === s.user.id && !c.withdrawnAt && mode !== 'edit' && <div className="row">{mode === 'withdraw'
        ? <><small>确定撤回？</small><Button kind="danger" busy={a.busy} onClick={async () => { if (await a.run('POST', `${url}/withdraw`, {})) setMode(null); }}>撤回</Button><Button onClick={() => setMode(null)}>不撤回</Button></>
        : <><Button kind="quiet" onClick={() => start('edit')}>修改</Button><Button kind="quiet" onClick={() => start('withdraw')}>撤回</Button></>}</div>}</li>
  );
}
