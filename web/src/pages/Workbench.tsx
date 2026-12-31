import { Link, useSearchParams } from 'react-router';
import { useApi } from '../api.ts';
import { BulkBar, usePick } from '../BulkBar.tsx';
import { ManualTodos, type ManualList } from '../ManualTodos.tsx';
import { ROLE, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { StatusInfo } from '../StatusBar.tsx';
import { TicketRows, TicketTable } from '../tickets.tsx';
import type { Todo } from '../todo/steady.ts';
import { TodoList } from '../todo/TodoList.tsx';
import { Check, Empty, Loading, slaUrgency } from '../ui.tsx';

const TABS = [['todo', '等我处理'], ['waiting', '等别人'], ['paused', '已挂起'], ['status', '全部']] as const;
type Tab = (typeof TABS)[number][0];

/** 登录后先看到自己现在要做的事。大部分在这一页就能做完。 */
export function Workbench() {
  const s = useSession();
  const [q, setQ] = useSearchParams();
  const tab: Tab = TABS.find(([k]) => k === q.get('tab'))?.[0] ?? 'todo';
  const scope = q.get('scope') ?? (s.user.roles.every((r) => r === 'admin') ? 'role' : 'mine');
  const country = q.get('country') ?? '';
  const put = (next: Record<string, string>) => {
    const all: Record<string, string> = { ...Object.fromEntries(q), ...next };
    setQ(Object.fromEntries(Object.entries(all).filter(([k, v]) => v && !(k === 'tab' && v === 'todo'))), { replace: true });
  };
  const url = `/todo?${new URLSearchParams({ scope, tab: tab === 'status' ? 'todo' : tab, ...(country && tab !== 'status' ? { country } : {}) })}`;
  const d = useApi<Todo>(url, { keep: true }).data;
  const m = useApi<ManualList>(`/manual-todos?view=open&scope=${scope}`, { keep: true }).data?.total;
  const open = useApi('/tickets?open=1&size=1', { keep: true }).data?.total;
  const manual = { todo: m?.open ?? 0, waiting: m?.assigned ?? 0, paused: 0 };
  const areas = d && tab !== 'status' && (d.countries.length > 1 || country) ? [...d.countries, ...(country && !d.countries.some((c) => c.name === country) ? [{ name: country, n: 0 }] : [])] : [];
  const count = (k: Tab) => (k === 'status' ? open : d && d.tabs[k] + manual[k]);
  /** 手工待办排在工单下面，数量写在状态栏里，点一下就到 */
  const others = tab !== 'status' && tab !== 'paused' && !country && manual[tab] > 0 && <button type="button" className="link" onClick={() => document.getElementById('manual')?.scrollIntoView({ block: 'nearest' })}>{tab === 'todo' ? '手工待办' : '交给别人的待办'} {manual[tab]} 件</button>;
  return (
    <div className="sheet">
      <h1 className="sr-only">工作台</h1>
      <div className="bar">
        <div className="tabs" role="tablist">{TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => put({ tab: k, country: '' })}>{label}{count(k) !== undefined && <span className="num"> {count(k)}</span>}</button>))}</div>
        <div className="bar-filters">
          {tab === 'status' ? <Check label="只看我的" checked={q.get('mine') === '1'} onChange={(e) => setQ(e.target.checked ? { tab: 'status', mine: '1' } : { tab: 'status' }, { replace: true })} /> : <>
            {areas.length > 0 && <select aria-label="地区" value={country} onChange={(e) => put({ country: e.target.value })}><option value="">全部地区</option>{areas.map((c) => <option key={c.name} value={c.name}>{c.name} {c.n}</option>)}</select>}
            <Check label="也看同角色其他人的" checked={scope === 'role'} onChange={(e) => put({ scope: e.target.checked ? 'role' : 'mine' })} /></>}
          {!!d?.myVisitsToday && <Link to="/field">我今天上门 {d.myVisitsToday} 次</Link>}
        </div>
        {s.can.create && <Link className="btn primary" to="/tickets/new">建单</Link>}
      </div>
      {tab === 'status' ? <ByStatus /> : <>
        <TodoList key={url} url={url} tab={tab} info={others} empty={(x) => (
          tab === 'waiting' ? '没有在等别人处理的工单' : tab === 'paused' ? '没有挂起的工单'
            : <><p>{manual.todo ? '没有等你处理的工单' : '现在没有等你处理的事'}</p>{x.tabs.waiting > 0 && <button type="button" className="btn" onClick={() => put({ tab: 'waiting', country: '' })}>看看等别人的 {x.tabs.waiting} 张</button>}</>)} />
        {!country && tab !== 'paused' && <div id="manual">{tab === 'todo' ? <ManualTodos key={scope} scope={scope} /> : <ManualTodos view="assigned" />}</div>}
      </>}
    </div>
  );
}

// 顺序就是流程顺序；后面是现在等谁处理
const GROUPS: [string, string][] = [
  ['rework', 'l1'], ['new', 'tam'], ['waiting_revisit', 'tam'], ['waiting_parts', 'keeper'], ['waiting_onsite', 'tam'], ['waiting_worker', 'tam'],
  ['scheduled', 'l1'], ['in_progress', 'l1'], ['pending_review', 'l2'], ['waiting_customer', 'tam'],
];
const SHOW = 6;

function ByStatus() {
  const s = useSession();
  const [q] = useSearchParams();
  const mine = q.get('mine') === '1';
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
  const soon = data.rows.filter((r: any) => slaUrgency(r) === 'soon').length;
  const isMine = (who: string) => s.user.roles.includes(who);
  groups.sort((a, b) => Number(isMine(b.who)) - Number(isMine(a.who)));
  return (
    <>
      <div className="totals">{tiles.map(([label, n, tone, to]) => <Link key={label} to={to}>{label} <b className={`num ${n ? tone : ''}`}>{n}</b></Link>)}</div>
      {!groups.length ? <Empty>没有未结单的工单</Empty> : (
        <TicketTable status={false}>{groups.map((g) => (
          <TicketRows key={g.status} rows={g.rows.slice(0, SHOW)} status={false} from={STATUS[g.status]} pick={pick} title={<>
            <b>{STATUS[g.status]} <span className="num">{g.rows[0].groupTotal}</span></b>
            <small>{isMine(g.who) ? '等你处理' : `等${ROLE[g.who]}处理`}</small>{g.rows[0].groupTotal > SHOW && <Link to={`/tickets?status=${g.status}${m}`}>查看全部</Link>}</>} />))}</TicketTable>)}
      <BulkBar pick={pick} />
      <StatusInfo><span>共 <b className="num">{data.summary.open}</b> 张</span><span>超时 <b className={`num ${data.summary.overdue ? 'late' : ''}`}>{data.summary.overdue}</b></span><span>3 小时内到期 <b className={`num ${soon ? 'soon' : ''}`}>{soon}</b></span></StatusInfo>
    </>
  );
}
