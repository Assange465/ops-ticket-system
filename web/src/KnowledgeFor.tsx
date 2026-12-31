import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useAction, useApi } from './api.ts';
import { CaseFromTicket } from './pages/knowledge/forms.tsx';
import { Button, Dialog, Empty, ErrorNote } from './ui.tsx';

/** 工单页右栏：和这张工单有关的 SOP 和案例。手动关联的在前，其余按型号和故障类型推荐 */
export function KnowledgeFor({ ticketId }: { ticketId: number }) {
  const { data, error } = useApi(`/tickets/${ticketId}/knowledge`);
  const a = useAction();
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
  if (!data) return error ? <section className="panel"><h2>相关资料</h2><ErrorNote error={error} /></section> : null;
  const rows = [...data.sops.map((x: any) => ({ ...x, sop: true })), ...data.cases].sort((x, y) => Number(y.linked) - Number(x.linked));
  return (
    <section className="panel"><header><h2>相关资料</h2>
      {data.canLink && <div className="row"><Button kind="quiet" onClick={() => setDialog(<FindDialog ticketId={ticketId} onClose={close} />)}>找资料</Button>
        <Button kind="quiet" onClick={() => setDialog(<CaseFromTicket ticketId={ticketId} onDone={close} onClose={close} />)}>存成案例</Button></div>}</header>
      <ErrorNote error={a.error} />
      {!rows.length ? <p className="dim">没有型号或故障类型相同的资料</p> : <ul className="lines">{rows.map((x) => (
        <li key={`${x.sop}${x.id}`}><div><Link to={`/knowledge/${x.sop ? 'sops' : 'cases'}/${x.id}`}>{x.title}</Link>
          <div><small className="dim">{[x.sop ? x.kind : x.state === 'solved' ? '案例，已解决' : '案例，处理中', x.linked ? '已关联' : [x.sameModel && '型号相同', x.sameFault && '故障类型相同'].filter(Boolean).join('，'), !x.active && '已停用'].filter(Boolean).join('，')}</small></div></div>
          {data.canLink && x.linked && <Button kind="quiet" busy={a.busy} onClick={() => void a.run('DELETE', `/tickets/${ticketId}/knowledge?${x.sop ? 'sopId' : 'caseId'}=${x.id}`)}>取消关联</Button>}</li>))}</ul>}
      {dialog}
    </section>
  );
}

function FindDialog({ ticketId, onClose }: { ticketId: number; onClose: () => void }) {
  const [what, setWhat] = useState<'sops' | 'cases'>('sops');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const { data, error } = useApi(`/knowledge/${what}?q=${encodeURIComponent(q)}`, { keep: true });
  const a = useAction('已关联到这张工单');
  const now = useApi(`/tickets/${ticketId}/knowledge`).data;
  const has = (id: number) => now?.[what].some((x: any) => x.id === id && x.linked);
  return (
    <Dialog title="找资料" dirty={false} onClose={onClose}>
      <div className="stack">
        <nav className="tabs">{([['sops', 'SOP'], ['cases', '故障案例']] as const).map(([k, l]) => <button key={k} type="button" aria-selected={what === k} onClick={() => setWhat(k)}>{l}</button>)}</nav>
        <form className="row" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}><input type="search" className="grow" aria-label="搜索资料" autoFocus maxLength={200} value={text} onChange={(e) => setText(e.target.value)} /><Button type="submit">搜索</Button></form>
        <ErrorNote error={error ?? a.error} />
        {data && (!data.rows.length ? <Empty>没有找到。</Empty> : <ul className="lines">{data.rows.map((x: any) => (
          <li key={x.id}><div><Link to={`/knowledge/${what}/${x.id}`} target="_blank">{x.title}</Link>{(x.snippet ?? x.summary ?? x.symptom) && <div className="clip"><small>{x.snippet ?? x.summary ?? x.symptom}</small></div>}</div>
            {has(x.id) ? <small className="dim">已关联</small> : <Button busy={a.busy} onClick={() => void a.run('POST', `/tickets/${ticketId}/knowledge`, { [what === 'sops' ? 'sopId' : 'caseId']: x.id })}>关联</Button>}</li>))}</ul>)}
        {data && data.total > data.rows.length && <p className="dim">只显示前 {data.rows.length} 条，共 {data.total} 条。可以多写几个字缩小范围。</p>}
      </div>
    </Dialog>
  );
}
