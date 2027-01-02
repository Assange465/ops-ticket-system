import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { api, useAction } from '../api.ts';
import { CardGroup, TicketCard, useOpen, type Choose, type Open } from '../Cards.tsx';
import { fmt, groupBy, siteTime, since } from '../format.ts';
import { useSession } from '../session.tsx';
import { btn, Button, ErrorNote, Loading } from '../ui.tsx';
import { Left } from '../visual.tsx';
import { itemButtons, stuck, unstick, type Send, type Undo } from './buttons.tsx';
import { useSteady, type Item, type Line, type Todo } from './steady.ts';

/** 用窗口处理完以后，这一行写什么 */
const AFTER: Record<string, string> = {
  dispatch: '已派人', confirm_onsite: '已改约', part_late: '已改约', not_arrived: '已改约', close: '已结单', follow_up: '已更新跟进', part_handle: '备件已更新', part_return: '已登记归还',
};
/** 在这一页点一次就完成的事。undo 只是把同一个值改回去 */
interface Done { id: string; ticketId: number; itemKey?: string; text: string; saving: boolean; undo?: Undo }
/** 分组和服务器算的一样：快到期的、今天到期的、其余的 */
const GROUP = { now: '快到期和已超时', today: '今天到期', later: '不急的' };

/**
 * 要做的事，一张工单一张卡。窄的窗口里按钮就在卡上；宽的窗口里 choose 有值，点开以后按钮在右边的工单里，这里不重复。
 * extra：清单里没有的资料（报修时间、故障类型），画进度条和图标用。
 */
export function TodoList({ url, tab, empty, choose, sel, extra, onIds }: { url: string; tab: 'todo' | 'waiting' | 'paused'; empty: (d: Todo) => ReactNode; choose: Choose; sel: number | null; extra: Map<number, any>; onIds: (ids: number[]) => void }) {
  const { q, lines, fresh, resort } = useSteady(url);
  const [done, setDone] = useState<Done[]>([]);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const ids = lines.filter((l) => !l.gone).map((l) => l.ticketId);
  const open = useOpen({ todo: '等我处理', waiting: '等别人', paused: '已挂起' }[tab], ids, choose);
  useEffect(() => onIds(ids), [ids.join()]);
  // 到了跟进时间、过了预约时间这类变化没有推送，每分钟读一次
  const { refetch } = q;
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) void refetch(); }, 60_000); return () => clearInterval(t); }, [refetch]);
  if (!q.data) return <Loading error={q.error} retry={q.refetch} />;
  const d = q.data;
  return (
    <>
      <div role="status" className="contents">{fresh > 0 && <Button className="self-center" onClick={() => { setDone([]); resort(); setTimeout(() => document.querySelector<HTMLElement>('.todo-sheet .acts .btn, .todo-sheet a')?.focus(), 0); }}>有 {fresh} 件新的，显示出来</Button>}</div>
      {!lines.length ? !fresh && <div className="flex flex-col items-start gap-item px-box py-panel text-muted-foreground">{empty(d)}</div>
        : [...groupBy(lines, (l) => (l.group ? GROUP[l.group] : ''))].map(([title, list]) => (
          <CardGroup key={title} title={title || undefined} n={list.filter((l) => !l.gone).length}>
            <ul className="todo-sheet flex flex-col gap-item">{list.map((l) => <TodoRow key={l.ticketId} l={l} tab={tab} extra={extra.get(l.ticketId)} on={!!choose && sel === l.ticketId} bare={!!choose} done={done.filter((x) => x.ticketId === l.ticketId)} setDone={setDone} dialog={setDialog} open={open} />)}</ul>
          </CardGroup>))}
      {d.total > d.rows.length && <p className="px-box text-muted-foreground">还有 {d.total - d.rows.length} 张没有列出来。先处理上面的，或者按地区筛选。</p>}
      {dialog}
    </>
  );
}

const usable = (li: HTMLElement) => [...li.querySelectorAll<HTMLElement>('.acts .btn:not(:disabled)')];
const first = (li: HTMLElement) => li.querySelector<HTMLElement>('.acts .btn.primary:not(:disabled)') ?? usable(li)[0];
/** 按钮用过以后会消失。记下它在这张卡里排第几，做完把焦点放到顶替它的按钮，没有就到下一张。只用键盘也能接着做。 */
function useMoveOn(li: RefObject<HTMLElement | null>) {
  return () => {
    const from = document.activeElement;
    const at = li.current ? usable(li.current).indexOf(from as HTMLElement) : -1;
    return () => setTimeout(() => {
      const now = document.activeElement;
      if (!li.current || (now && now !== document.body && now !== from)) return;
      if (from instanceof HTMLElement && from.isConnected && !from.matches(':disabled')) return from.focus();
      const rows = [...document.querySelectorAll<HTMLElement>('.todo-sheet > li')];
      const next = (at < 0 ? first(li.current) : usable(li.current)[at]) ?? rows.slice(rows.indexOf(li.current) + 1).map(first).find(Boolean);
      (next ?? li.current.querySelector<HTMLElement>('a, button'))?.focus();
    }, 0);
  };
}

function TodoRow({ l, tab, extra, on, bare, done, setDone, dialog, open }: { l: Line; tab: string; extra?: any; on: boolean; bare: boolean; done: Done[]; setDone: (f: (x: Done[]) => Done[]) => void; dialog: (d: ReactNode) => void; open: Open }) {
  const s = useSession();
  const a = useAction();
  const li = useRef<HTMLLIElement>(null);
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
      dialog(make(fresh, () => { dialog(null); moveOn(); }));
    } catch (err) { setError(err as Error); }
    setBusy('');
  };
  const B = (id: string, label: string, onClick: () => void, primary = false) => <Button key={id} kind={primary ? 'primary' : 'plain'} busy={busy === id} disabled={!!busy} onClick={onClick}>{label}</Button>;
  const kit = { t, phone: t.engineerPhone, userId: s.user.id, B, act, show };
  const goTo = <Link key="open" className={btn()} {...open(t.id)}>打开工单</Link>;
  const buttons = (i: Item): ReactNode[] => {
    if (!i.can) return [goTo];
    if (i.kind === 'review') return [<Link key="go" className={btn('primary')} {...open(t.id)}>审核</Link>];
    if (i.kind === 'rework') return [i.mine ? <Link key="go" className={btn('primary')} to="/field">去补充</Link> : <Link key="go" className={btn('primary')} {...open(t.id)}>打开工单</Link>];
    return i.kind === 'stay_long' ? [...itemButtons(i, kit)!, goTo] : itemButtons(i, kit) ?? [goTo];
  };

  // 一件事做完后写在原来的位置。别人做完的没有撤销
  const said = done.filter((e) => !e.saving || (e.itemKey && l.goneItems.includes(e.itemKey)) || l.gone);
  const mine = [...new Set(l.goneItems.filter((k) => after[k] && !said.some((e) => e.itemKey === k)).map((k) => after[k]!))];
  const live = l.gone ? [] : (l.items ?? []).filter((i) => !l.goneItems.includes(i.key));
  // 更新跟进后，同一张工单的其他事会一起先收起来，不能写成已处理。
  // 别人做完一件又带出下一件时，新的那件直接顶替，不再多占一行
  const others = said.length || mine.length || l.gone ? [] : live.length >= l.lines ? [] : l.goneItems.map((k) => `已处理：${l.items!.find((i) => i.key === k)!.text}`);
  // 内容变少时保持原来的高度，下面的卡不会移上来
  const height = useRef(0);
  const changed = l.gone || l.goneItems.length > 0;
  useLayoutEffect(() => {
    const el = li.current!;
    el.style.minHeight = '';
    if (!changed) height.current = el.offsetHeight;
    else if (el.offsetHeight < height.current) el.style.minHeight = `${height.current}px`;
  });
  const closed = l.gone && !!after[`close:${t.id}`]; // 已经结单，前面的关单不能再撤销
  // 同一张工单里几件事都能改约时，只留一个
  const seen = new Set<string>();
  const acts = (list: ReactNode[]) => list.filter((n: any) => { if (!n) return false; const label = String(n.props.children); if (label !== '改约' && label !== '打开工单' && label !== '打电话') return true; return !seen.has(label) && !!seen.add(label); });
  const waiting = tab === 'waiting' && l.nudge && !said.length ? [B(`nudge:${t.id}`, '催一下', () => act(`nudge:${t.id}`, undefined, '已提醒', ['POST', `${base}/nudge`]))] : [];
  /** 一件事一行，下面是它的按钮 */
  const rows: { key: string; step: ReactNode; acts: ReactNode[] }[] = [
    ...live.flatMap((i) => {
      const who = (i.unowned || i.who) && <small className="ml-item">{i.unowned ? '还没有人跟' : `由${i.who}处理`}</small>;
      // 有几个平台时一个平台一行，按钮不用重复写平台的名字
      if (!bare && i.kind === 'customer_close' && i.can && i.closures?.length) return i.closures.map((c, n) => ({
        key: `${i.key}:${c.id}`, step: <>{c.submit ? '还没提交结单信息' : '等客户关单'}：{c.platform}{!n && who}</>, acts: itemButtons({ ...i, closures: [c] }, { ...kit, short: true })! }));
      return [{ key: i.key, step: <>{i.text}{who}</>, acts: acts(buttons(i)) }];
    }),
    ...(l.text && !l.gone ? [{ key: 'text', step: <>{l.text}{tab === 'paused' ? <small className="ml-item">{t.followUpName}跟进</small> : !l.deadline && <small className="ml-item">等了 {since(l.since)}</small>}</>, acts: tab === 'paused' && l.can ? [unstick(kit, `unstick:${t.id}`), stuck(kit, `stuck:${t.id}`, null)] : waiting }] : []),
    ...said.map((e) => ({ key: `✓${e.id}`, step: <span className="text-muted-foreground">✓ {e.text}</span>, acts: [e.undo && !e.saving && !closed && <Button key="undo" busy={busy === e.id} disabled={!!busy} onClick={() => undo(e)}>撤销</Button>] })),
    ...[...mine, ...others].map((x) => ({ key: `✓${x}`, step: <span className="text-muted-foreground">✓ {x}</span>, acts: [] })),
  ];
  const err = error ?? a.error;
  const local = siteTime(l.deadline, t.siteTimezone);
  const due = l.deadline && `${tab === 'paused' ? '跟进' : '截止'} ${fmt(l.deadline)}${local ? `，${local}` : ''}${tab !== 'paused' && t.slaDueAt && l.deadline !== t.slaDueAt ? `，SLA ${fmt(t.slaDueAt)}` : ''}`;
  return (
    <TicketCard ref={li} t={{ ...extra, ...t }} open={open} on={on} gone={l.gone} bar={tab !== 'paused' && l.deadline === t.slaDueAt}
      side={l.deadline && (tab === 'paused' ? <span className="whitespace-nowrap text-muted-foreground">{Date.parse(l.deadline) < Date.now() ? '该跟进了' : `${since(l.deadline)}后`}</span> : <Left at={l.deadline} over={l.deadline === t.slaDueAt ? '超时' : '过了'} />)}>
      {rows.map((r) => (
        <div key={r.key} className="flex flex-wrap items-center justify-between gap-x-field gap-y-item">
          <p className={bare ? 'line-clamp-2' : undefined}>{r.step}</p>
          {!bare && r.acts.some(Boolean) && <div className="acts relative z-10 flex flex-wrap gap-item max-md:w-full">{r.acts}</div>}
        </div>))}
      {!l.gone && <p className="text-xs text-muted-foreground">{[t.sr, due, t.engineerName].filter(Boolean).join('，')}{t.highRisk && <b className="ml-item text-foreground">高危操作</b>}</p>}
      {err && <div className="relative z-10"><ErrorNote error={err} /></div>}
    </TicketCard>
  );
}
