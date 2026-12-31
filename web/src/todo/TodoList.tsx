import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { api, useAction } from '../api.ts';
import { CloseDialog, HandleDialog, ReturnDialog, StuckDialog, VisitDialog } from '../dialogs.tsx';
import { ReasonDialog } from '../form.tsx';
import { fmt, siteTime, since, span } from '../format.ts';
import { useSession } from '../session.tsx';
import { Button, Empty, ErrorNote, Loading } from '../ui.tsx';
import { useSteady, type Item, type Line, type Todo } from './steady.ts';

const GROUPS = [['now', '先处理'], ['today', '今天'], ['later', '以后']] as const;
/** 用窗口处理完以后，这一行写什么 */
const AFTER: Record<string, string> = {
  dispatch: '已派人', confirm_onsite: '已改约', confirm_worker: '已改约', part_late: '已改约', not_arrived: '已改约', close: '已结单', follow_up: '已更新跟进', part_handle: '备件已更新', part_return: '已登记归还',
};
/** 在这一页点一次就完成的事。undo 只是把同一个值改回去 */
interface Done { id: string; ticketId: number; itemKey?: string; text: string; saving: boolean; undo?: () => [string, string, unknown] | Promise<[string, string, unknown]> }

export function TodoList({ url, tab, empty }: { url: string; tab: 'todo' | 'waiting' | 'paused'; empty: (d: Todo) => ReactNode }) {
  const { q, lines, fresh, resort } = useSteady(url);
  const [done, setDone] = useState<Done[]>([]);
  const [dialog, setDialog] = useState<ReactNode>(null);
  // 到了跟进时间、过了预约时间这类变化没有推送，每分钟读一次
  const { refetch } = q;
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) void refetch(); }, 60_000); return () => clearInterval(t); }, [refetch]);
  if (!q.data) return <Loading error={q.error} retry={q.refetch} />;
  const d = q.data;
  const row = (l: Line) => <TodoRow key={l.ticketId} l={l} tab={tab} done={done.filter((x) => x.ticketId === l.ticketId)} setDone={setDone} open={setDialog} />;
  return (
    <>
      {/* 浮在上面，不占位置，出现时下面的行不会移动 */}
      <div className="todo-fresh" role="status">{fresh > 0 && <Button onClick={() => { setDone([]); resort(); setTimeout(() => document.querySelector<HTMLElement>('.todo-list .acts .btn')?.focus(), 0); }}>有 {fresh} 件新的，显示出来</Button>}</div>
      <div className="stack">
      {!lines.length && !fresh && <Empty>{empty(d)}</Empty>}
      {tab === 'todo' ? GROUPS.map(([key, label]) => {
        const list = lines.filter((l) => l.group === key);
        return list.length > 0 && <section key={key} className="stack tight"><h2>{label} <span className="dim num">{d.groups[key]}</span></h2><ul className="todo-list">{list.map(row)}</ul></section>;
      }) : lines.length > 0 && <ul className="todo-list">{lines.map(row)}</ul>}
      {d.total > d.rows.length && <p className="dim">还有 {d.total - d.rows.length} 张没有列出来。先处理上面的，或者按地区筛选。</p>}
      </div>
      {dialog}
    </>
  );
}

const usable = (li: HTMLElement) => [...li.querySelectorAll<HTMLElement>('.acts .btn:not(:disabled)')];
const first = (li: HTMLElement) => li.querySelector<HTMLElement>('.acts .btn.primary:not(:disabled)') ?? usable(li)[0];
/** 按钮用过以后会消失。记下它在这一行排第几，做完把焦点放到顶替它的按钮，没有就到下一行。只用键盘也能接着做。 */
function useMoveOn(li: RefObject<HTMLLIElement | null>) {
  return () => {
    const from = document.activeElement;
    const at = li.current ? usable(li.current).indexOf(from as HTMLElement) : -1;
    return () => setTimeout(() => {
      const now = document.activeElement;
      if (!li.current || (now && now !== document.body && now !== from)) return;
      if (from instanceof HTMLElement && from.isConnected && !from.matches(':disabled')) return from.focus();
      const rows = [...document.querySelectorAll<HTMLElement>('.todo-list > li')];
      const next = (at < 0 ? first(li.current) : usable(li.current)[at]) ?? rows.slice(rows.indexOf(li.current) + 1).map(first).find(Boolean);
      (next ?? li.current.querySelector<HTMLElement>('a, button'))?.focus();
    }, 0);
  };
}

function TodoRow({ l, tab, done, setDone, open }: { l: Line; tab: string; done: Done[]; setDone: (f: (x: Done[]) => Done[]) => void; open: (d: ReactNode) => void }) {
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
  const act = async (id: string, itemKey: string | undefined, text: string, send: [string, string, unknown?], undo?: Done['undo']) => {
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
  const visit = (x: any, i: Item) => x.visits.find((v: any) => v.id === i.visitId);
  const move = (i: Item, primary = false, label = '改约') => B(`${i.key}:visit`, label, () => show(`${i.key}:visit`, i, (x, close) => <VisitDialog t={x} visit={visit(x, i)} onClose={close} />), primary);
  const confirm = (i: Item, field: string, label: string, text: string) => B(i.key, label, () => act(i.key, i.key, text, ['PATCH', `${base}/visits/${i.visitId}`, { [field]: true }], () => ['PATCH', `${base}/visits/${i.visitId}`, { [field]: false }]), true);
  const goTo = <Link key="open" className="btn" to={base}>打开工单</Link>;
  const phone = t.engineerPhone && <a key="tel" className="btn" href={`tel:${t.engineerPhone}`}>打电话</a>;
  const part = (x: any, i: Item) => x.parts.find((p: any) => p.id === i.partId);
  const unstick = (id: string, itemKey?: string) => B(id, '解除', () => act(id, itemKey, '已解除卡单', ['POST', `${base}/stuck`, { stuck: null }],
    () => ['POST', `${base}/stuck`, { stuck: t.stuck, reason: t.stuckReason, followUpId: t.followUpId, nextFollowUpAt: t.nextFollowUpAt }]));
  const stuck = (id: string, i: Item | null) => B(id, '更新跟进', () => show(id, i, (x, close) => <StuckDialog t={x} onClose={close} />), true);

  const buttons = (i: Item): ReactNode[] => {
    if (!i.can) return [goTo];
    switch (i.kind) {
      case 'dispatch': return [
        i.unowned && i.mine && B(`own:${i.key}`, '我来跟', () => act(`own:${i.key}`, undefined, '由我来跟', ['PATCH', base, { version: t.version, patch: { tamId: s.user.id } }],
          async () => ['PATCH', base, { version: (await api('GET', base)).version, patch: { tamId: null } }])),
        B(`${i.key}:remote`, '远程已解决', () => show(`${i.key}:remote`, null, (_x, close) => (
          <ReasonDialog title="远程解决" label="解决方案" field="resolution" max={5000} submit="登记已解决" url={`${base}/resolve-remote`} done="已登记，等客户关单" onClose={close}><p>不需要上门时使用。已安排的上门会取消，并通知工程师。</p></ReasonDialog>))),
        move(i, true, t.status === 'waiting_revisit' ? '约下次' : '派人')];
      case 'confirm_onsite': return [move(i), confirm(i, 'onsiteConfirmed', '驻场已确认', '已登记驻场确认')];
      case 'confirm_worker': return [move(i), confirm(i, 'workerConfirmed', '工人已确认', '已登记工人确认')];
      case 'part_late': return [move(i, true)];
      case 'not_arrived': return [phone, move(i, true)];
      case 'stay_long': return [phone, goTo];
      case 'customer_close': return (i.closures ?? []).flatMap((c) => [c.submit && B(`submit:${c.id}`, `已在${c.platform}提交`, () => act(`submit:${c.id}`, undefined, `已在${c.platform}提交`, ['POST', `${base}/closures/${c.id}/submit`, { submitted: true }], () => ['POST', `${base}/closures/${c.id}/submit`, { submitted: false }])), B(`closure:${c.id}`, `${c.platform}已关单`, () => act(`closure:${c.id}`, i.key, `${c.platform}已关单`, ['POST', `${base}/closures/${c.id}`, { closed: true }], () => ['POST', `${base}/closures/${c.id}`, { closed: false }]))]);
      case 'close': return [B(i.key, '确认结单', () => show(i.key, i, (x, close) => <CloseDialog t={x} onClose={close} />), true)];
      case 'follow_up': return [unstick(`unstick:${t.id}`, i.key), stuck(i.key, i)];
      case 'review': return [<Link key="go" className="btn primary" to={base}>审核</Link>];
      case 'rework': return [<Link key="go" className="btn primary" to={i.mine ? '/field' : base}>{i.mine ? '去补充' : '打开工单'}</Link>];
      case 'part_handle': return [B(i.key, '处理', () => show(i.key, i, (x, close) => <HandleDialog ticketId={t.id} part={part(x, i)} onClose={close} />), true)];
      case 'part_return': return [B(i.key, '登记归还', () => show(i.key, i, (x, close) => <ReturnDialog ticketId={t.id} part={part(x, i)} onClose={close} />), true)];
      default: return [goTo];
    }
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
  useLayoutEffect(() => { if (!changed) height.current = li.current?.offsetHeight ?? 0; });
  const style = changed ? { minHeight: height.current } : undefined;
  const name = <Link to={base}>{t.title}</Link>;
  // 整行都做完时，工单名称跟在第一句后面，这样不会比原来高
  const label = (i: number) => l.gone && i === 0 && <>{name} <small className="mono">{t.sr}</small></>;
  const closed = l.gone && !!after[`close:${t.id}`]; // 已经结单，前面的关单不能再撤销
  const marks = [
    ...said.map((e) => ({ key: e.id, text: e.text, back: e.undo && !e.saving && !closed && <Button kind="quiet" busy={busy === e.id} disabled={!!busy} onClick={() => undo(e)}>撤销</Button> })),
    ...[...mine, ...others].map((x) => ({ key: x, text: x, back: null })),
  ].map((m, i) => <div key={m.key} className="mark"><span className="row"><span>✓ {m.text}</span>{label(i)}</span>{m.back}</div>);
  if (l.gone) return <li ref={li} className="gone" style={style}>{marks}<ErrorNote error={error ?? a.error} /></li>;
  const tags = <>{t.priority !== 'P3' && <span className={`tag ${t.priority === 'P1' ? 'bad' : ''}`}>{t.priority}</span>}{t.highRisk && <span className="tag bad">高危</span>}</>;
  const people = [...new Set(live.map((i) => (i.unowned ? '还没有人跟' : i.who)).filter(Boolean))];
  const info = (
    <div className="info">{name} {tags} {people.map((x) => <span key={x} className="tag info">{x}</span>)} <small>{t.siteName}{t.rack && ` ${t.rack}`}，{t.country}</small> <small className="mono">{t.sr}</small> {t.engineerName && <small>{t.engineerName}</small>}</div>);
  // 同一行里几件事都能改约时，只留一个
  const seen = new Set<string>();
  const acts = (list: ReactNode[]) => <div className="acts">{list.filter((n: any) => { if (!n) return false; const label = String(n.props.children); if (label !== '改约' && label !== '打开工单' && label !== '打电话') return true; return !seen.has(label) && !!seen.add(label); })}</div>;
  const [head, ...rest] = live;
  const waiting = tab === 'waiting' && l.nudge && !said.length ? [B(`nudge:${t.id}`, '催一下', () => act(`nudge:${t.id}`, undefined, '已提醒', ['POST', `${base}/nudge`]))] : [];
  return (
    <li ref={li} style={style}>
      <div><b>{head?.text ?? l.text}</b>{info}</div>
      <When l={l} tab={tab} />
      {acts(head ? buttons(head) : tab === 'paused' && l.can ? [unstick(`unstick:${t.id}`), stuck(`stuck:${t.id}`, null)] : waiting)}
      {rest.map((i) => <div key={i.key} className="also"><b>{i.text}</b>{acts(buttons(i))}</div>)}
      {marks}
      <ErrorNote error={error ?? a.error} />
    </li>
  );
}

/** 还剩多久。用的是自己的时间和 SLA 截止中较早的一个 */
function When({ l, tab }: { l: Line; tab: string }) {
  const t = l.ticket;
  if (tab === 'paused') return <div className="due"><span className="tag">{fmt(l.deadline)} 跟进</span><small>{t.followUpName}</small></div>;
  if (!l.deadline) return <div className="due"><small>等了 {since(l.since)}</small></div>;
  const left = Date.parse(l.deadline) - Date.now();
  const sla = l.deadline === t.slaDueAt;
  const local = siteTime(l.deadline, t.siteTimezone);
  return (
    <div className="due"><span className={`tag ${left < 0 ? 'bad' : l.group === 'now' || t.slaState === 'at_risk' ? 'warn' : ''}`}>{left < 0 ? (sla ? '超时' : '过了') : '剩'} {span(left)}</span>
      <small>{sla && '截止 '}{fmt(l.deadline)}{local && `，${local}`}</small></div>
  );
}
