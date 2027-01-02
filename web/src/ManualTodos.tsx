import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError, useAction, useApi } from './api.ts';
import { CardGroup } from './Cards.tsx';
import { findTicket } from './findTicket.ts';
import { Form, useFields } from './form.tsx';
import { addDays, fmt, fromInput, today, toInput } from './format.ts';
import { cn } from './lib/utils.ts';
import { PersonPicker } from './PersonPicker.tsx';
import { useSession } from './session.tsx';
import { More } from './ticket/More.tsx';
import { Area, Button, Check, Dialog, ErrorNote, Input, toast } from './ui.tsx';
import { Left } from './visual.tsx';

export interface ManualTodo {
  id: number; title: string; note: string | null; ownerId: number; ownerName: string; dueAt: string | null; doneAt: string | null; doneByName: string | null; version: number;
  createdBy: number; createdByName: string; ticketId: number | null; ticketNumber: string | null; ticketSummary: string | null; ticketHidden: boolean; canEdit: boolean; canFinish: boolean;
}
export interface ManualList { rows: ManualTodo[]; total: { open: number; assigned: number; done: number }; canAssign: boolean }
const SHOW = 5;

/** 手工待办，和工单里等着处理的事分开列。view=assigned 是我交给别人还没做完的，没有时不显示 */
export function ManualTodos({ view = 'open', scope = 'mine' }: { view?: 'open' | 'assigned'; scope?: string }) {
  const [done, setDone] = useState(false);
  const [all, setAll] = useState(false);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const { data, error } = useApi<ManualList>(`/manual-todos?view=${done ? 'done' : view}&scope=${scope}`, { keep: true });
  if (!data) return error ? <ErrorNote error={error} /> : null;
  if (view === 'assigned' && !data.total.assigned) return null;
  const close = () => setDialog(null);
  const rows = all ? data.rows : data.rows.slice(0, SHOW);
  const total = done ? data.total.done : data.total[view];
  return (
    <CardGroup title={view === 'assigned' ? '交给别人的待办' : '手工待办'} n={data.total[view]} end={view === 'open' && <div className="flex items-center gap-item md:text-xs md:[&_.check]:min-h-7"><Check label="看已完成的" checked={done} onChange={(e) => { setDone(e.target.checked); setAll(false); }} /><Button size="sm" onClick={() => setDialog(<TodoForm canAssign={data.canAssign} onClose={close} />)}>记一件</Button></div>}>
      {rows.length > 0 ? <ul className="flex flex-col gap-item">{rows.map((m) => <Row key={m.id} m={m} canAssign={data.canAssign} open={setDialog} />)}</ul> : <p className="px-tie pb-tie text-muted-foreground">{done ? '最近 30 天没有完成的待办' : '没有要做的'}</p>}
      {data.rows.length > SHOW && <Button kind="quiet" size="sm" className="mt-item" onClick={() => setAll(!all)}>{all ? '收起' : `全部显示，还有 ${data.rows.length - SHOW} 件`}</Button>}
      {all && total > data.rows.length && <p className="px-tie pt-item text-muted-foreground">还有 {total - data.rows.length} 件没有列出来</p>}
      {dialog}
    </CardGroup>
  );
}

/** 工单页：挂在这张工单上的待办，能看到工单的人都能看到 */
export function TicketTodos({ t }: { t: { id: number; number: string } }) {
  const [dialog, setDialog] = useState<ReactNode>(null);
  const { data, error } = useApi<Pick<ManualList, 'rows' | 'canAssign'>>(`/tickets/${t.id}/manual-todos`);
  if (!data) return error ? <section className="panel"><h2>手工待办</h2><ErrorNote error={error} /></section> : null;
  return (
    <section className="panel"><header><h2>手工待办</h2><Button kind="quiet" onClick={() => setDialog(<TodoForm ticket={t} canAssign={data.canAssign} onClose={() => setDialog(null)} />)}>记一件</Button></header>
      {data.rows.length ? <ul>{data.rows.map((m) => <Row key={m.id} m={m} canAssign={data.canAssign} open={setDialog} onTicket />)}</ul> : <p className="dim">可以给自己或同事记一件和这张工单有关的事，到期会提醒</p>}
      {dialog}
    </section>
  );
}

function Row({ m, canAssign, open, onTicket }: { m: ManualTodo; canAssign: boolean; open: (d: ReactNode) => void; onTicket?: boolean }) {
  const s = useSession();
  const a = useAction();
  const close = () => open(null);
  const finish = async (done: boolean) => { if (await a.run('POST', `/manual-todos/${m.id}/done`, { done })) toast(done ? '已完成，勾选“看已完成的”可以恢复' : '已恢复'); };
  const others = m.ownerId !== s.user.id;
  const from = m.createdBy !== m.ownerId && `${m.createdBy === s.user.id ? '我' : m.createdByName}交办`;
  return (
    <li className={cn('flex flex-col gap-tie', onTicket ? 'border-t py-cell first:border-0 first:pt-0 last:pb-0' : 'rounded-item border bg-card px-box py-cell')}>
      <div className="flex items-start justify-between gap-field"><b className="flex-1 leading-6">{m.title}</b>{!m.doneAt && m.dueAt && <span className="shrink-0 leading-6" title={fmt(m.dueAt)}><Left at={m.dueAt} over="过了" /></span>}</div>
      {m.note && <p className="pre text-muted-foreground">{m.note}</p>}
      <div className="flex flex-wrap items-center justify-between gap-x-field gap-y-tie">
        <p className="flex-1 basis-40 text-xs leading-5 text-muted-foreground">{[others && `${m.ownerName}负责`, from, m.doneAt ? `${m.doneByName} ${fmt(m.doneAt)} 完成` : m.dueAt ? `截止 ${fmt(m.dueAt)}` : '没有截止时间'].filter(Boolean).join('，')}
          {!onTicket && m.ticketId && <span className="block"><Link to={`/tickets/${m.ticketId}`}>{m.ticketNumber}</Link> {m.ticketSummary}</span>}</p>
        <div className="flex gap-tie">
          {m.canFinish && <Button size="sm" busy={a.busy} onClick={() => void finish(!m.doneAt)}>{m.doneAt ? '恢复' : '完成'}</Button>}
          {m.canEdit && <More dots>{!m.doneAt && <Button onClick={() => open(<TodoForm old={m} canAssign={canAssign} onClose={close} />)}>修改</Button>}<Button kind="danger" onClick={() => open(<Remove m={m} onClose={close} />)}>删除</Button></More>}
        </div></div>
      <ErrorNote error={a.error} />
    </li>
  );
}

function Remove({ m, onClose }: { m: ManualTodo; onClose: () => void }) {
  const a = useAction('已删除');
  return (
    <Dialog title="删除待办" onClose={onClose} dirty={false}>
      <Form submit="删除" danger busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('DELETE', `/manual-todos/${m.id}`)) onClose(); }}>
        <p>删除“{m.title}”，以后不能恢复。做完的事请点“完成”，会留下记录。</p>
      </Form>
    </Dialog>
  );
}

function TodoForm({ old, ticket, canAssign, onClose }: { old?: ManualTodo; ticket?: { id: number; number: string }; canAssign: boolean; onClose: () => void }) {
  const s = useSession();
  const a = useAction(old ? '已保存' : '已记下');
  const [bad, setBad] = useState<ApiError | null>(null);
  const [finding, setFinding] = useState(false);
  const { v, set, bind } = useFields({ title: old?.title ?? '', note: old?.note ?? '', ownerId: old?.ownerId ?? s.user.id, due: toInput(old?.dueAt), ticket: old?.ticketNumber ?? '' });
  const save = async () => {
    setBad(null);
    // 看不到原来关联的工单时不提交这一项，保持不变
    let ticketId: number | null | undefined = ticket?.id ?? (old?.ticketHidden ? undefined : null);
    const no = String(v.ticket).trim();
    if (!ticket && no) {
      if (no === old?.ticketNumber) ticketId = old.ticketId;
      else {
        setFinding(true);
        try { ticketId = await findTicket(no); } catch (e) { setBad(e as ApiError); return; } finally { setFinding(false); }
      }
    }
    const dueAt = old && v.due === toInput(old.dueAt) ? old.dueAt : fromInput(v.due);
    const body = { title: v.title, note: v.note, ownerId: Number(v.ownerId), dueAt, ticketId };
    if (old ? await a.run('PUT', `/manual-todos/${old.id}`, { ...body, version: old.version }) : await a.run('POST', '/manual-todos', body)) onClose();
  };
  const quick = [['今天 18:00', today()], ['明天 18:00', addDays(today(), 1)], ['一周后', addDays(today(), 7)]].map(([label, d]) => [label!, `${d}T18:00`] as const).filter(([, at]) => Date.parse(fromInput(at)!) > Date.now());
  return (
    <Dialog title={old ? '修改待办' : '记一件待办'} onClose={onClose}>
      <Form submit={old ? '保存' : '记下'} busy={a.busy || finding} error={bad ?? a.error} onSubmit={() => void save()}>
        {ticket && <p className="dim">关联工单 {ticket.number}，能看到这张工单的人都能看到这件待办。</p>}
        <Input label="要做什么" required maxLength={200} autoFocus {...bind('title')} />
        {canAssign && <PersonPicker label="责任人" required allowEmpty={false} load={false} warn={false} value={v.ownerId} onChange={(id) => set({ ownerId: id })} />}
        <Input label="截止时间" type="datetime-local" hint={`按 ${s.settings.timezone} 时间，可以不填。当天早上 9 点提醒一次，过了时间再提醒一次。`} {...bind('due')} />
        <div className="row">{quick.map(([label, at]) => <Button key={label} kind="quiet" aria-pressed={v.due === at} onClick={() => set({ due: at })}>{label}</Button>)}</div>
        {!ticket && <Input label="关联工单号" maxLength={80} hint={old?.ticketHidden ? '已经关联了一张你看不到的工单，不填就保持不变' : '可以不填。填了以后，能看到这张工单的人都能看到这件待办'} {...bind('ticket')} />}
        <Area label="备注" rows={2} maxLength={2000} {...bind('note')} />
      </Form>
    </Dialog>
  );
}
