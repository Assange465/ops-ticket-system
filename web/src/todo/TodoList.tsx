import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { api, useAction } from '../api.ts';
import { fmt, siteTime, since, span, urgency } from '../format.ts';
import { useSession } from '../session.tsx';
import { StatusInfo } from '../StatusBar.tsx';
import { Engineer, TicketCells, TicketHead } from '../tickets.tsx';
import { Button, Empty, ErrorNote, Loading } from '../ui.tsx';
import { useBatchLinks, type OpenLink } from '../ticket/batch.ts';
import { itemButtons, stuck, unstick, type Send, type Undo } from './buttons.tsx';
import { useSteady, type Item, type Line, type Todo } from './steady.ts';

/** 用窗口处理完以后，这一行写什么 */
const AFTER: Record<string, string> = {
  dispatch: '已派人', confirm_onsite: '已改约', confirm_worker: '已改约', part_late: '已改约', not_arrived: '已改约', close: '已结单', follow_up: '已更新跟进', part_handle: '备件已更新', part_return: '已登记归还',
};
/** 在这一页点一次就完成的事。undo 只是把同一个值改回去 */
interface Done { id: string; ticketId: number; itemKey?: string; text: string; saving: boolean; undo?: Undo }

export function TodoList({ url, tab, info, empty }: { url: string; tab: 'todo' | 'waiting' | 'paused'; info?: ReactNode; empty: (d: Todo) => ReactNode }) {
  const { q, lines, fresh, resort } = useSteady(url);
  const [done, setDone] = useState<Done[]>([]);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const link = useBatchLinks({ todo: '等我处理', waiting: '等别人', paused: '已挂起' }[tab], lines.filter((l) => !l.gone).map((l) => l.ticketId));
  // 到了跟进时间、过了预约时间这类变化没有推送，每分钟读一次
  const { refetch } = q;
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) void refetch(); }, 60_000); return () => clearInterval(t); }, [refetch]);
  if (!q.data) return <Loading error={q.error} retry={q.refetch} />;
  const d = q.data;
  const count = (u: string) => d.rows.filter((r) => urgency(r.deadline) === u).length;
  const [late, soon] = [count('late'), count('soon')];
  return (
    <>
      {/* 浮在上面，不占位置，出现时下面的行不会移动 */}
      <div className="todo-fresh" role="status">{fresh > 0 && <Button onClick={() => { setDone([]); resort(); setTimeout(() => document.querySelector<HTMLElement>('.todo-sheet .acts .btn')?.focus(), 0); }}>有 {fresh} 件新的，显示出来</Button>}</div>
      {!lines.length ? !fresh && <Empty>{empty(d)}</Empty> : (
        <table className="sheet-table todo-sheet">
          <thead><tr><TicketHead due={tab === 'paused' ? '下次跟进' : '截止'} /><th className="c-step">{tab === 'paused' ? '为什么挂起' : '现在差哪一步'}</th><th className="c-who">工程师</th><th className="c-acts">操作</th></tr></thead>
          {lines.map((l) => <TodoRow key={l.ticketId} l={l} tab={tab} done={done.filter((x) => x.ticketId === l.ticketId)} setDone={setDone} open={setDialog} link={link} />)}
        </table>)}
      {d.total > d.rows.length && <p className="dim bar-note">还有 {d.total - d.rows.length} 张没有列出来。先处理上面的，或者按地区筛选。</p>}
      <StatusInfo><span>共 <b className="num">{d.total}</b> 张</span>
        {tab === 'paused' ? <span>到了跟进时间 <b className="num">{late}</b></span> : <><span>超时 <b className={`num ${late ? 'late' : ''}`}>{late}</b></span><span>3 小时内到期 <b className={`num ${soon ? 'soon' : ''}`}>{soon}</b></span></>}{info}</StatusInfo>
      {dialog}
    </>
  );
}

const usable = (li: HTMLElement) => [...li.querySelectorAll<HTMLElement>('.acts .btn:not(:disabled)')];
const first = (li: HTMLElement) => li.querySelector<HTMLElement>('.acts .btn.primary:not(:disabled)') ?? usable(li)[0];
/** 按钮用过以后会消失。记下它在这一行排第几，做完把焦点放到顶替它的按钮，没有就到下一行。只用键盘也能接着做。 */
function useMoveOn(li: RefObject<HTMLElement | null>) {
  return () => {
    const from = document.activeElement;
    const at = li.current ? usable(li.current).indexOf(from as HTMLElement) : -1;
    return () => setTimeout(() => {
      const now = document.activeElement;
      if (!li.current || (now && now !== document.body && now !== from)) return;
      if (from instanceof HTMLElement && from.isConnected && !from.matches(':disabled')) return from.focus();
      const rows = [...document.querySelectorAll<HTMLElement>('.todo-sheet > tbody')];
      const next = (at < 0 ? first(li.current) : usable(li.current)[at]) ?? rows.slice(rows.indexOf(li.current) + 1).map(first).find(Boolean);
      (next ?? li.current.querySelector<HTMLElement>('a, button'))?.focus();
    }, 0);
  };
}

function TodoRow({ l, tab, done, setDone, open, link }: { l: Line; tab: string; done: Done[]; setDone: (f: (x: Done[]) => Done[]) => void; open: (d: ReactNode) => void; link: OpenLink }) {
  const s = useSession();
  const a = useAction();
  const li = useRef<HTMLTableSectionElement>(null);
  const track = useMoveOn(li);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<Error | null>(null);
  const [after, setAfter] = useState<Record<string, string>>({});
  const t = l.ticket;
  const base = `/tickets/${t.id}`;

  /** 点一次就完成，并留下撤销 */
  const act = async (id: string, itemKey: string | undefined, text: string, send: Send, undo?: Undo) => {
    const moveOn = track();
    setBusy(id); setError(null);
    setDone((x) => [...x.filter((e) => e.id !== id), { id, ticketId: t.id, itemKey, text, saving: true, undo }]);
    const r = await a.run(...send);
    setDone((x) => (r ? x.map((e) => (e.id === id ? { ...e, saving: false, text: r.names ? `已提醒 ${r.names.join('、')}` : text } : e)) : x.filter((e) => e.id !== id)));
    setBusy('');
    if (r) moveOn();
  };
  const undo = async (e: Done) => {
    const moveOn = track();
    setBusy(e.id); setError(null);
    try {
      if (await a.run(...(await e.undo!()))) { setDone((x) => x.filter((y) => y.id !== e.id)); moveOn(); }
    } catch (err) { setError(err as Error); }
    setBusy('');
  };
  /** 先读最新的工单，再打开现有的窗口 */
  const show = async (id: string, item: Item | null, make: (ticket: any, close: () => void) => ReactNode) => {
    const moveOn = track();
    setBusy(id); setError(null);
    try {
      const fresh = await api('GET', base);
      if (item) setAfter((x) => ({ ...x, [item.key]: AFTER[item.kind] ?? '已处理' }));
      open(make(fresh, () => { open(null); moveOn(); }));
    } catch (err) { setError(err as Error); }
    setBusy('');
  };
  const B = (id: string, label: string, onClick: () => void, primary = false) => <Button key={id} kind={primary ? 'primary' : 'plain'} busy={busy === id} disabled={!!busy} onClick={onClick}>{label}</Button>;
  const kit = { t, phone: t.engineerPhone, userId: s.user.id, B, act, show };
  const goTo = <Link key="open" className="btn" {...link(t.id)}>打开工单</Link>;
  const buttons = (i: Item): ReactNode[] => {
    if (!i.can) return [goTo];
    if (i.kind === 'review') return [<Link key="go" className="btn primary" {...link(t.id)}>审核</Link>];
    if (i.kind === 'rework') return [i.mine ? <Link key="go" className="btn primary" to="/field">去补充</Link> : <Link key="go" className="btn primary" {...link(t.id)}>打开工单</Link>];
    return i.kind === 'stay_long' ? [...itemButtons(i, kit)!, goTo] : itemButtons(i, kit) ?? [goTo];
  };

  // 一件事做完后写在原来的位置。别人做完的没有撤销
  const said = done.filter((e) => !e.saving || (e.itemKey && l.goneItems.includes(e.itemKey)) || l.gone);
  const mine = [...new Set(l.goneItems.filter((k) => after[k] && !said.some((e) => e.itemKey === k)).map((k) => after[k]!))];
  const live = l.gone ? [] : (l.items ?? []).filter((i) => !l.goneItems.includes(i.key));
  // 更新跟进后，同一张工单的其他事会一起先收起来，不能写成已处理。
  // 别人做完一件又带出下一件时，新的那件直接顶替，不再多占一行
  const others = said.length || mine.length ? [] : l.gone ? ['已处理'] : live.length >= l.lines ? [] : l.goneItems.map((k) => `已处理：${l.items!.find((i) => i.key === k)!.text}`);
  // 内容变少时保持原来的高度，下面的行不会移上来
  const height = useRef(0);
  const changed = l.gone || l.goneItems.length > 0;
  useLayoutEffect(() => {
    const [body, row] = [li.current!, li.current!.rows[0]!];
    row.style.height = '';
    if (!changed) height.current = body.offsetHeight;
    else if (body.offsetHeight < height.current) row.style.height = `${row.offsetHeight + height.current - body.offsetHeight}px`;
  });
  const closed = l.gone && !!after[`close:${t.id}`]; // 已经结单，前面的关单不能再撤销
  // 同一张工单里几件事都能改约时，只留一个
  const seen = new Set<string>();
  const acts = (list: ReactNode[]) => list.filter((n: any) => { if (!n) return false; const label = String(n.props.children); if (label !== '改约' && label !== '打开工单' && label !== '打电话') return true; return !seen.has(label) && !!seen.add(label); });
  const waiting = tab === 'waiting' && l.nudge && !said.length ? [B(`nudge:${t.id}`, '催一下', () => act(`nudge:${t.id}`, undefined, '已提醒', ['POST', `${base}/nudge`]))] : [];
  /** 一件事一行，第一行前面写工单，其余的只写要做什么 */
  const rows: { key: string; step: ReactNode; acts: ReactNode[] }[] = [
    ...live.flatMap((i) => {
      const who = (i.unowned || i.who) && <small>{i.unowned ? '还没有人跟' : `由${i.who}处理`}</small>;
      // 有几个平台时一个平台一行，按钮不用重复写平台的名字
      if (i.kind === 'customer_close' && i.can && i.closures?.length) return i.closures.map((c, n) => ({
        key: `${i.key}:${c.id}`, step: <>{c.submit ? '还没提交结单信息' : '等客户关单'}：{c.platform}{!n && who}</>, acts: itemButtons({ ...i, closures: [c] }, { ...kit, short: true })! }));
      return [{ key: i.key, step: <>{i.text}{who}</>, acts: acts(buttons(i)) }];
    }),
    ...(l.text && !l.gone ? [{ key: 'text', step: <>{l.text}{tab === 'paused' ? <small>{t.followUpName}跟进</small> : !l.deadline && <small>等了 {since(l.since)}</small>}</>, acts: tab === 'paused' && l.can ? [unstick(kit, `unstick:${t.id}`), stuck(kit, `stuck:${t.id}`, null)] : waiting }] : []),
    ...said.map((e) => ({ key: `✓${e.id}`, step: <span className="mark">✓ {e.text}</span>, acts: [e.undo && !e.saving && !closed && <Button key="undo" busy={busy === e.id} disabled={!!busy} onClick={() => undo(e)}>撤销</Button>] })),
    ...[...mine, ...others].map((x) => ({ key: `✓${x}`, step: <span className="mark">✓ {x}</span>, acts: [] })),
  ];
  if (!rows.length) rows.push({ key: 'saving', step: null, acts: [] });
  const err = error ?? a.error;
  const urgent = l.gone || tab === 'paused' ? '' : urgency(l.deadline);
  return (
    <tbody ref={li} className={`${urgent} ${l.gone ? 'gone' : ''}`}>
      {rows.map((r, i) => (
        <tr key={r.key} className={i ? 'sub' : undefined}>
          {i ? <td className="c-blank" colSpan={6} /> : <TicketCells t={t} link={link(t.id)} due={<Due l={l} tab={tab} />} left={<Remaining l={l} tab={tab} />} />}
          <td className="c-step">{r.step}</td>
          <td className="c-who">{!i && <Engineer name={t.engineerName} open={!l.gone} />}</td>
          <td className="c-acts"><div className="acts">{r.acts}</div></td>
        </tr>))}
      {err && <tr className="sub"><td colSpan={9}><ErrorNote error={err} /></td></tr>}
    </tbody>
  );
}

/** 自己的时间和 SLA 截止中较早的一个。不是 SLA 的，下面写出 SLA 是什么时候 */
function Due({ l, tab }: { l: Line; tab: string }) {
  const t = l.ticket;
  const local = siteTime(l.deadline, t.siteTimezone);
  return <>{fmt(l.deadline)}{local && <small>{local}</small>}{l.deadline && tab !== 'paused' && t.slaDueAt && l.deadline !== t.slaDueAt && <small className="wide">SLA {fmt(t.slaDueAt)}</small>}</>;
}
function Remaining({ l, tab }: { l: Line; tab: string }) {
  if (!l.deadline) return null;
  const left = Date.parse(l.deadline) - Date.now();
  return <span className={tab === 'paused' ? undefined : urgency(l.deadline)}>{left >= 0 ? '剩' : l.deadline === l.ticket.slaDueAt ? '超时' : '过了'} {span(left)}</span>;
}
