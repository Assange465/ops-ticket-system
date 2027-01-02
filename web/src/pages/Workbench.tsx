import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQueries } from '@tanstack/react-query';
import { CirclePauseIcon, ClipboardCheckIcon, ClockAlertIcon, HourglassIcon, InboxIcon, LayersIcon, MapPinIcon, PlusIcon, TicketIcon, TimerIcon, type LucideIcon } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import { api, useApi } from '../api.ts';
import { lastOf, outlook, paused, SHORT, SLA_GROUPS, tech as techOf, TECH_GROUPS } from '../board.ts';
import { BulkBar, usePick } from '../BulkBar.tsx';
import { CardGroup, TicketCard, titleOf, useOpen, type Choose } from '../Cards.tsx';
import { Badge } from '../components/ui/badge.tsx';
import { useWide } from '../components/ui/sidebar.tsx';
import { engineersOf } from '../crewData.ts';
import { addDays, dayOf, fmt, fmtClock, groupBy, ROLE, since, STATUS, today } from '../format.ts';
import { cn, n99 } from '../lib/utils.ts';
import { ManualTodos, type ManualList } from '../ManualTodos.tsx';
import { remember } from '../QuickFind.tsx';
import { useSession } from '../session.tsx';
import { StatusInfo } from '../StatusBar.tsx';
import { paneBatch } from '../ticket/batch.ts';
import { usePhone } from '../ticket/usePhone.ts';
import { TicketRows, TicketTable } from '../tickets.tsx';
import { defaultScope } from '../todo/count.ts';
import type { Row, Todo } from '../todo/steady.ts';
import { TodoList } from '../todo/TodoList.tsx';
import { btn, Button, Check, Empty, Loading, slaUrgency } from '../ui.tsx';
import { Days, SlaLeft, Split, Stats, type Stat } from '../visual.tsx';
import { TicketPane } from './Ticket.tsx';
import { useKept, type Kept } from '../todo/kept.ts';

/** sla 是 TAM 跟的单按来不来得及排，own 是二线负责的单按第几次上门排 */
type Tab = 'sla' | 'own' | 'todo' | 'today' | 'waiting' | 'paused' | 'status';
const NAME: Record<Tab, [string, LucideIcon]> = {
  sla: ['SLA', TimerIcon], own: ['我负责的', TicketIcon], todo: ['等我处理', InboxIcon], today: ['今天上门', MapPinIcon], waiting: ['等别人', HourglassIcon], paused: ['已挂起', CirclePauseIcon], status: ['全部', LayersIcon],
};
const TODO = ['todo', 'waiting', 'paused'] as const;
const isTodo = (t: Tab): t is (typeof TODO)[number] => (TODO as readonly Tab[]).includes(t);
type Only = 'soon' | 'review' | null;

/** 现在看的是哪一种清单、选中哪一张，都写在网址里，刷新和后退都还在 */
function useBench() {
  const { user } = useSession();
  const is = (r: string) => user.roles.includes(r);
  const [q, setQ] = useSearchParams();
  const tam = is('tam'), tech = is('l2') && !tam, boss = is('admin') && !tam && !tech;
  const board: Tab | null = tam || boss ? 'sla' : tech ? 'own' : null;
  const home: Tab = boss || !board ? 'todo' : board;
  const tabs = ([...(boss ? ['todo', 'sla'] : [board, 'todo']), board && 'today', 'waiting', 'paused', 'status'] as (Tab | null)[]).filter((x) => x !== null);
  const tab = tabs.find((k) => k === q.get('tab')) ?? home;
  const only = (tab === board ? q.get('only') : null) as Only;
  const put = (next: Record<string, string>, step = false) => {
    const all: Record<string, string> = { ...Object.fromEntries(q), ...next };
    setQ(Object.fromEntries(Object.entries(all).filter(([k, v]) => v && !(k === 'tab' && v === home))), { replace: true, state: { step } });
  };
  return { user, q, tab, tabs, board, home, tech, boss, only, put, scope: q.get('scope') ?? defaultScope(user.roles), country: q.get('country') ?? '', sel: Number(q.get('ticket')) || null };
}

/** 登录后先看到自己跟的单来不来得及、第几次上门，点开在右边做完 */
export function Workbench() {
  const s = useSession();
  const b = useBench();
  const { user, tab, board, scope, country, only, sel, put, tech } = b;
  const wide = useWide();
  const phone = usePhone();
  useTick();
  const todoTab = isTodo(tab) ? tab : 'todo';
  const todoUrl = `/todo?${new URLSearchParams({ scope, tab: todoTab, ...(country && isTodo(tab) ? { country } : {}) })}`;
  const d = useApi<Todo>(todoUrl, { keep: true }).data;
  const mineRows = useApi<Todo>(board ? `/todo?scope=${scope}&tab=todo` : null, { keep: true }).data?.rows;
  const manualTotal = useApi<ManualList>(`/manual-todos?view=open&scope=${scope}`, { keep: true }).data?.total;
  const openTotal = useApi('/tickets?open=1&size=1', { keep: true }).data?.total;
  const own = useApi(board && `/tickets?${new URLSearchParams({ open: '1', ...(b.boss || scope === 'role' ? {} : { [tech ? 'l2' : 'tam']: String(user.id) }), size: '200', sort: 'due' })}`, { keep: true });
  const visits: any[] | undefined = useApi(board && `/schedule?date=${today()}`, { keep: true }).data?.rows.filter((v: any) => v.scheduledAt && engineersOf(v).length);

  const mine = new Map((mineRows ?? []).filter((r) => r.items?.some((i) => i.mine)).map((r) => [r.ticketId, r]));
  const all: any[] | undefined = own.data?.rows;
  const going = all?.filter((t) => !paused(t));
  const rows = tech ? all : going; // 二线那张清单里写着挂起到什么时候；TAM 的另有“已挂起”
  const kept = useKept(`${tab}${scope}`, tab === board ? rows : undefined, !own.isFetching && !!mineRows, (t) => (tech ? techOf(t).group : outlook(t).group), (t) => mine.has(t.id), tech ? TECH_GROUPS : SLA_GROUPS);
  const shown = kept.list.filter((k) => (only === 'soon' ? isSoon(k.t) : only === 'review' ? k.t.status === 'pending_review' : true));

  // 清单里现在有哪几张。右边先打开轮到自己的第一张
  const key = [tab, scope, country, only].join();
  const [list, setList] = useState<{ key: string; ids: number[] }>({ key: '', ids: [] });
  const report = (ids: number[]) => setList({ key, ids });
  const ready = list.key === key && list.ids.length > 0;
  const auto = ready ? (!tech && list.ids.find((id) => mine.has(id))) || list.ids[0]! : null;
  useEffect(() => { if (wide && !sel && auto && tab !== 'status') put({ ticket: String(auto) }); }, [wide, sel, auto, tab]);
  const choose: Choose = wide ? (id, keys) => { remember(user.id, id); put({ ticket: String(id) }, keys); } : null;
  // 看到一半换了一张，右边回到开头；选中的那张在左边要看得见
  const body = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => { bar.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' }); }, [tab]);
  const side = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const main = document.getElementById('main')!, y = (body.current?.offsetTop ?? 0) - 56;
    if (sel && main.scrollTop > y) main.scrollTop = y;
    const on = side.current?.querySelector('[aria-current]')?.closest('li');
    if (!on || !side.current || !wide) return;
    const box = side.current.getBoundingClientRect(), r = on.getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) side.current.scrollTop += r.top - box.top - 48;
  }, [sel]);

  const goto = (k: Tab, x: Only = null) => put({ tab: k, country: '', only: x ?? '', ticket: '' });
  const manual = { todo: manualTotal?.open ?? 0, waiting: manualTotal?.assigned ?? 0, paused: 0 };
  const more = own.data && own.data.total > own.data.rows.length ? own.data.total - own.data.rows.length : 0;
  const count = (k: Tab) => (k === 'status' ? openTotal : k === 'today' ? visits?.length : isTodo(k) ? d && d.tabs[k] + manual[k] : rows && rows.length + more);
  const pane = tab !== 'status';
  const left = kept.list.filter((k) => k.mine && !k.done).length, doneN = kept.list.filter((k) => k.done).length;
  const again = kept.changed && (
    <p role="status" className="flex shrink-0 items-center gap-item text-muted-foreground">{doneN ? `做完 ${doneN} 件，还有 ${left} 件该你做` : '清单有变化'}<Button size="sm" onClick={kept.resort}>重新排一下</Button></p>);
  return (
    <div className="bleed flex flex-1 flex-col">
      <h1 className="sr-only">工作台</h1>
      {board && pane && <div className="px-panel py-box max-md:p-cell"><Numbers b={b} going={going} more={more} visits={visits} goto={goto} charts={!phone} /></div>}
      <div className="sticky top-0 z-20 flex min-h-14 items-center justify-between gap-field border-y bg-canvas px-panel max-md:gap-item max-md:px-cell [&:nth-child(2)]:border-t-0">
        <div ref={bar} role="tablist" aria-label="工作台" className="flex gap-tie overflow-x-auto [scrollbar-width:none]">{b.tabs.map((k) => { const [label, I] = NAME[k], n = count(k); return (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => goto(k)} className="flex h-9 shrink-0 cursor-pointer items-center gap-item rounded-md px-cell text-muted-foreground transition-colors duration-150 outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset active:bg-segment aria-selected:bg-segment aria-selected:font-semibold aria-selected:text-foreground max-md:h-11">
            <I aria-hidden className="size-4 max-xl:hidden" strokeWidth={1.75} /><span data-t={label} className="whitespace-nowrap after:invisible after:block after:h-0 after:overflow-hidden after:font-semibold after:content-[attr(data-t)]">{label}</span>{n !== undefined && <span className="font-normal text-muted-foreground">{n99(n)}</span>}</button>); })}</div>
        {tab === board && (kept.changed ? <div className="max-lg:hidden">{again}</div> : shown.length > 0 && <p className="shrink-0 text-xs text-muted-foreground max-xl:hidden">横条是 SLA 还剩的时间{!tech && mine.size > 0 && '，字加黑的是该你做的'}</p>)}
        {s.can.create && <Link className={btn('primary', 'shrink-0 lg:hidden')} to="/tickets/new"><PlusIcon />建单</Link>}
      </div>
      {!pane ? <ByStatus mine={b.q.get('mine') === '1'} onMine={(on) => put({ mine: on ? '1' : '' })} /> : (
        <div ref={body} className={cn('grid gap-panel px-panel pt-box pb-panel max-md:p-cell max-md:pb-page lg:grid-cols-[376px_minmax(0,1fr)]', tech ? 'xl:grid-cols-[384px_minmax(0,1fr)]' : 'xl:grid-cols-[416px_minmax(0,1fr)]')}>
          <div ref={side} className="flex flex-col gap-field self-start lg:sticky lg:top-18 lg:max-h-[calc(100dvh-var(--top)-96px)] lg:overflow-y-auto lg:overscroll-contain lg:rounded-xl *:shrink-0">
            <Filters b={b} d={d} manual={manual} />
            {tab === board && <div className="px-tie empty:hidden lg:hidden">{again}</div>}
            {isTodo(tab) ? <>
              <Todos key={todoUrl} url={todoUrl} tab={tab} choose={choose} sel={sel} onIds={report} empty={(x) => (
                tab === 'waiting' ? '没有在等别人处理的工单' : tab === 'paused' ? '没有挂起的工单'
                  : <><p>{manual.todo ? '没有等你处理的工单' : '现在没有等你处理的事'}</p>{x.tabs.waiting > 0 && <Button onClick={() => goto('waiting')}>看看等别人的 {x.tabs.waiting} 张</Button>}</>)} />
              {!country && tab !== 'paused' && <div id="manual">{tab === 'todo' ? <ManualTodos key={scope} scope={scope} /> : <ManualTodos view="assigned" />}</div>}
            </> : tab === 'today' ? <Visits rows={visits} choose={choose} sel={sel} onIds={report} />
              : !rows ? <Loading error={own.error} retry={own.refetch} />
              : <Board rows={shown} tech={tech} mine={mine} choose={choose} sel={sel} onIds={report} more={more}
                empty={only ? <><p>{only === 'soon' ? '没有 3 小时内到期的工单' : '没有待审核的工单'}</p><Button onClick={() => goto(tab)}>看全部 {rows.length} 张</Button></> : tech ? '你没有负责的没结的工单' : '没有要跟的工单'} />}
          </div>
          <Pane show={wide} id={sel} from={NAME[tab][0]} ids={ready ? list.ids : null} mine={[...mine.keys()]} open={(id) => choose?.(id, true)} />
        </div>)}
    </div>
  );
}

/** 每分钟重画一次，剩余时间才会变 */
function useTick() {
  const [, set] = useState(0);
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) set((n) => n + 1); }, 60_000); return () => clearInterval(t); }, []);
}
const isSoon = (t: any) => slaUrgency(t) === 'soon';

/** 三张数字卡：快超时、今天上门、待审核。点一下，下面只看这几张 */
function Numbers({ b, going, more, visits, goto, charts }: { b: ReturnType<typeof useBench>; going?: any[]; more: number; visits?: any[]; goto: (k: Tab, only?: Only) => void; charts: boolean }) {
  const board = b.board!;
  // 过去的几天不会再变，只读一次
  const days = [6, 5, 4, 3, 2, 1].map((n) => addDays(today(), -n));
  const past = useQueries({ queries: days.map((day) => ({ queryKey: [`/schedule?date=${day}`], queryFn: () => api('GET', `/schedule?date=${day}`), enabled: charts, staleTime: 10 * 60_000 })) });
  const timed = going?.filter((t) => t.slaDueAt && slaUrgencyKnown(t)) ?? [];
  const late = timed.filter((t) => slaUrgency(t) === 'late').length, soon = timed.filter(isSoon).length;
  const waiting = going?.filter((t) => t.status === 'pending_review').sort((x, y) => Date.parse(x.statusSince) - Date.parse(y.statusSince)) ?? [];
  const on = (x: Only) => b.tab === board && b.only === x;
  const perDay = past.map((q) => q.data?.rows.filter((v: any) => v.scheduledAt && !v.carried && engineersOf(v).length).length);
  const stats: Stat[] = [
    { k: 'soon', label: '快超时', icon: ClockAlertIcon, tone: 'text-destructive', n: going && soon, note: '3 小时内到期', on: on('soon'), go: () => goto(board, on('soon') ? null : 'soon'),
      chart: !!going?.length && <Split parts={[['已超时', late, 'bg-late'], ['快超时', soon, 'bg-destructive-soft'], ['3 小时以上', timed.length - late - soon, 'bg-input'], ['没有时限', going.length + more - timed.length, 'bg-segment']]} /> },
    { k: 'today', label: '今天上门', icon: MapPinIcon, tone: 'text-brand', n: visits?.length, note: `${visits?.filter((v) => v.status === 'in_progress').length ?? 0} 个在现场`, side: '近 7 天每天上门', on: b.tab === 'today', go: () => goto(b.tab === 'today' ? board : 'today'),
      chart: visits && perDay.every((n) => n !== undefined) && <Days per="近 7 天每天上门" days={[...perDay as number[], visits.length]} /> },
    { k: 'review', label: '待审核', icon: ClipboardCheckIcon, tone: 'text-wait', n: going && waiting.length, note: '一线已提交，等二线看', on: on('review'), go: () => goto(board, on('review') ? null : 'review'),
      chart: waiting.length > 0 && <span className="block text-xs leading-5">{waiting.slice(0, 2).map((t) => <span key={t.id} className="flex items-center justify-between gap-item border-t pt-tie not-first:mt-tie"><span className="truncate">{titleOf(t)}</span><span className="shrink-0 text-muted-foreground">等了 {since(t.statusSince)}</span></span>)}</span> },
  ];
  return <Stats list={stats} />;
}
const slaUrgencyKnown = (t: any) => ['on_track', 'at_risk', 'overdue'].includes(t.slaState);

/** 清单上面的选项，没有可选的就不占地方 */
function Filters({ b, d, manual }: { b: ReturnType<typeof useBench>; d?: Todo; manual: { todo: number; waiting: number; paused: number } }) {
  const { tab, scope, country, put, home } = b;
  const areas = d && isTodo(tab) && (d.countries.length > 1 || country) ? [...d.countries, ...(country && !d.countries.some((c) => c.name === country) ? [{ name: country, n: 0 }] : [])] : [];
  const toManual = isTodo(tab) && !country && manual[tab] > 0;
  return (
    <div className="flex flex-wrap items-center gap-x-field gap-y-tie px-tie empty:hidden md:text-xs md:[&_.check]:min-h-6 md:[&_select]:min-h-7 md:[&_select]:py-0">
      {tab !== 'today' && !(b.boss && tab === 'sla') && <Check label="也看同角色其他人的" checked={scope === 'role'} onChange={(e) => put({ scope: e.target.checked === (defaultScope(b.user.roles) === 'role') ? '' : e.target.checked ? 'role' : 'mine', ticket: '', tab: tab === home ? '' : tab })} />}
      {areas.length > 0 && <select aria-label="地区" className="ml-auto !w-auto" value={country} onChange={(e) => put({ country: e.target.value, ticket: '' })}><option value="">全部地区</option>{areas.map((c) => <option key={c.name} value={c.name}>{c.name} {c.n}</option>)}</select>}
      {toManual && <button type="button" className="link" onClick={() => document.getElementById('manual')?.scrollIntoView({ block: 'nearest' })}>{tab === 'todo' ? '手工待办' : '交给别人的待办'} {manual[tab]} 件</button>}
      {!!d?.myVisitsToday && tab !== 'paused' && <Link to="/field">我今天上门 {d.myVisitsToday} 次</Link>}
    </div>
  );
}

/** 右边打开的工单。窗口变窄时只是藏起来，写了一半的字还在 */
function Pane({ show, id, from, ids, mine, open }: { show: boolean; id: number | null; from: string; ids: number[] | null; mine: number[]; open: (id: number) => void }) {
  const was = useRef(false);
  if (show) was.current = true;
  const batch = useRef<{ for: string; b: ReturnType<typeof paneBatch> } | null>(null);
  const key = `${from}${id}`;
  if (id && ids && batch.current?.for !== key) batch.current = { for: key, b: paneBatch(from, id, ids, mine) };
  if (!was.current || !id) return null;
  return <div className="max-lg:hidden"><TicketPane key={id} id={id} nav={{ batch: batch.current?.for === key ? batch.current.b : null, open, back: () => {}, pane: true }} /></div>;
}

const Note = ({ children }: { children: ReactNode }) => <div className="flex flex-col items-start gap-item px-box py-panel text-muted-foreground">{children}</div>;
/** 现在等谁。轮到自己的写要做哪件事 */
function Turn({ t, todo }: { t: any; todo?: Row }) {
  if (todo) {
    const acts = [...new Set(todo.items!.filter((i) => i.mine).map((i) => SHORT[i.kind] ?? '处理'))];
    return <span className="shrink-0 font-semibold">{acts.slice(0, 2).join('、')}<span className="sr-only">，该你做</span></span>;
  }
  const who: Record<string, string | null> = { waiting_parts: '库管', scheduled: t.engineerName, in_progress: t.engineerName, rework: t.engineerName, pending_review: '二线审核', waiting_customer: '客户关单' };
  return <span className="max-w-2/5 shrink-0 truncate text-muted-foreground">等{t.status in who ? who[t.status] ?? '工程师' : t.tamName ?? 'TAM'}</span>;
}

type ListProps = { choose: Choose; sel: number | null; onIds: (ids: number[]) => void };
/** SLA 和我负责的：一组一块，每张单一张卡 */
function Board({ rows, tech, mine, choose, sel, onIds, more, empty }: ListProps & { rows: Kept[]; tech: boolean; mine: Map<number, Row>; more: number; empty: ReactNode }) {
  const ids = rows.filter((k) => !k.gone).map((k) => k.t.id as number);
  const open = useOpen(tech ? '我负责的' : 'SLA', ids, choose, [...mine.keys()]);
  const last = useLast(tech ? rows.map((k) => k.t) : []);
  useEffect(() => onIds(ids), [ids.join()]);
  if (!rows.length) return <Note>{empty}</Note>;
  return (
    <>{[...groupBy(rows, (k) => k.group)].map(([title, list]) => (
      <CardGroup key={title} title={title} n={list.filter((k) => !k.gone).length}>
        <ul className="flex flex-col gap-item">{list.map(({ t, gone }) => {
          const o = outlook(t), w = techOf(t), did = last.get(t.id);
          return (
            <TicketCard key={t.id} t={t} open={open} on={!!choose && sel === t.id} gone={gone} side={<SlaLeft t={t} />}>
              {!tech ? <div className="flex w-full items-baseline justify-between gap-x-field leading-5 max-md:flex-wrap"><Turn t={t} todo={gone ? undefined : mine.get(t.id)} /><span className={cn('ml-auto text-right text-xs leading-5', o.bad && !gone ? 'text-destructive' : 'text-muted-foreground')}>{o.text}</span></div>
                : <div className="grid w-full grid-cols-[64px_minmax(0,1fr)] items-center gap-x-item gap-y-tie"><Badge variant={w.again ? 'again' : w.badge.startsWith('第') ? 'info' : 'outline'} className="w-full">{w.badge}</Badge><span className="truncate leading-5" title={w.text}>{w.text}</span>{did && <span className="col-start-2 truncate text-xs leading-5 text-muted-foreground" title={did}>上次：{did}</span>}</div>}
            </TicketCard>);
        })}</ul>
      </CardGroup>))}
      {more > 0 && <p className="px-box text-muted-foreground">还有 {more} 张没有列出来，在<Link to="/tickets?open=1&sort=due">工单</Link>里看。</p>}</>
  );
}
/** 上次上门做了什么，列表接口里没有，去过的那几张各读一次。工单没改过就不再读 */
function useLast(rows: any[]): Map<number, string> {
  const went = rows.filter((t) => techOf(t).went > 0).slice(0, 40);
  return useQueries({
    queries: went.map((t) => ({ queryKey: ['last', t.id, t.updatedAt], queryFn: async () => lastOf((await api('GET', `/tickets/${t.id}`)).visits), staleTime: 'static' as const })),
    combine: (list) => new Map(list.map((q, i) => [went[i]!.id as number, q.data ?? ''])),
  });
}

const DAY_GROUPS = [['在现场', 'in_progress'], ['还没到场', 'planned'], ['已离场', 'finished']] as const;
function Visits({ rows, choose, sel, onIds }: ListProps & { rows?: any[] }) {
  const list = DAY_GROUPS.map(([title, status]) => ({ title, rows: (rows ?? []).filter((v) => v.status === status).sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt)) })).filter((g) => g.rows.length);
  const ids = [...new Set(list.flatMap((g) => g.rows.map((v) => v.ticketId as number)))];
  const open = useOpen('今天上门', ids, choose);
  useEffect(() => onIds(ids), [ids.join()]);
  if (!rows) return <Loading />;
  if (!list.length) return <Note><p>今天没有上门</p></Note>;
  return list.map((g) => (
    <CardGroup key={g.title} title={g.title} n={g.rows.length}><ul className="flex flex-col gap-item">{g.rows.map((v) => {
      const names = engineersOf(v).map((c) => c.name).join('、');
      const time = dayOf(v.scheduledAt) === today() ? fmtClock(v.scheduledAt) : fmt(v.scheduledAt);
      return (
        <TicketCard key={v.id} t={{ ...v, id: v.ticketId }} open={open} on={!!choose && sel === v.ticketId}>
          <div className="grid w-full grid-cols-[64px_minmax(0,1fr)] items-center gap-x-item"><Badge variant={v.seq > 1 && v.status !== 'finished' ? 'again' : 'info'} className="w-full">第 {v.seq} 次</Badge>
            <span className="truncate leading-5">{time} {names}{v.status === 'in_progress' && v.arrivedAt ? `，到场 ${since(v.arrivedAt)}` : v.status === 'finished' && v.leftAt ? `，${fmtClock(v.leftAt)} 离场` : ''}{v.partsWaiting > 0 && v.status === 'planned' && '，备件还没到'}</span></div>
        </TicketCard>);
    })}</ul></CardGroup>));
}

/** 清单里没有报修时间和故障类型，进度条和图标要用，另读一次 */
function Todos(p: Omit<Parameters<typeof TodoList>[0], 'extra'>) {
  const [ids, setIds] = useState<number[]>([]);
  const rows: any[] = useApi(ids.length ? `/tickets?ids=${[...ids].sort((a, b) => a - b).slice(0, 100).join(',')}&size=100` : null, { keep: true }).data?.rows ?? [];
  return <TodoList {...p} onIds={(x) => { setIds(x); p.onIds(x); }} extra={new Map(rows.map((t) => [t.id, t]))} />;
}

// 顺序就是流程顺序；后面是现在等谁处理
const GROUPS: [string, string][] = [
  ['rework', 'l1'], ['new', 'tam'], ['waiting_revisit', 'tam'], ['waiting_parts', 'keeper'], ['waiting_onsite', 'tam'],
  ['scheduled', 'l1'], ['in_progress', 'l1'], ['pending_review', 'l2'], ['waiting_customer', 'tam'],
];
const SHOW = 6;

function ByStatus({ mine, onMine }: { mine: boolean; onMine: (on: boolean) => void }) {
  const s = useSession();
  const { data, error, refetch } = useApi('/workbench' + (mine ? '?mine=1' : ''), { keep: true });
  const pick = usePick(data?.rows ?? [], String(mine));
  if (!data) return <Loading error={error} retry={refetch} />;
  const m = mine ? '&mine=1' : '';
  const tiles: [string, number, string, string][] = [
    ['未结单', data.summary.open, '', `/tickets?open=1${m}`],
    ['已超时', data.summary.overdue, 'late', `/tickets?open=1&sla=overdue&sort=due${m}`],
    ['快超时', data.summary.atRisk, 'soon', `/tickets?open=1&sla=at_risk&sort=due${m}`],
    ['卡单和转单', data.summary.stuck, '', `/tickets?open=1&stuck=1${m}`],
    ['该跟进了', data.summary.followUpDue, '', `/tickets?open=1&stuck=1${m}`],
  ];
  const groups = GROUPS.map(([status, who]) => ({ status, who, rows: data.rows.filter((r: any) => r.status === status) })).filter((g) => g.rows.length);
  const soon = data.rows.filter(isSoon).length;
  const isMine = (who: string) => s.user.roles.includes(who);
  groups.sort((a, b) => Number(isMine(b.who)) - Number(isMine(a.who)));
  return (
    <div className="sheet">
      <div className="totals">{tiles.map(([label, n, tone, to]) => <Link key={label} to={to}>{label} <b className={`num ${n ? tone : ''}`}>{n}</b></Link>)}<span className="ml-auto"><Check label="只看我的" checked={mine} onChange={(e) => onMine(e.target.checked)} /></span></div>
      {!groups.length ? <Empty>没有未结单的工单</Empty> : (
        <TicketTable status={false}>{groups.map((g) => (
          <TicketRows key={g.status} rows={g.rows.slice(0, SHOW)} status={false} from={STATUS[g.status]} pick={pick} title={<>
            <b>{STATUS[g.status]} <span className="num">{g.rows[0].groupTotal}</span></b>
            <small>{isMine(g.who) ? '等你处理' : `等${ROLE[g.who]}处理`}</small>{g.rows[0].groupTotal > SHOW && <Link to={`/tickets?status=${g.status}${m}`}>查看全部</Link>}</>} />))}</TicketTable>)}
      <BulkBar pick={pick} />
      <StatusInfo><span>共 <b className="num">{data.summary.open}</b> 张</span><span>超时 <b className={`num ${data.summary.overdue ? 'late' : ''}`}>{data.summary.overdue}</b></span><span>3 小时内到期 <b className={`num ${soon ? 'soon' : ''}`}>{soon}</b></span></StatusInfo>
    </div>
  );
}
