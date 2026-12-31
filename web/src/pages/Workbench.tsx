import { Link, useSearchParams } from 'react-router';
import { useApi } from '../api.ts';
import { BulkBar, usePick } from '../BulkBar.tsx';
import { ManualTodos, type ManualList } from '../ManualTodos.tsx';
import { ROLE, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { TicketTable } from '../tickets.tsx';
import type { Todo } from '../todo/steady.ts';
import { TodoList } from '../todo/TodoList.tsx';
import { Check, Empty, Loading } from '../ui.tsx';

const TABS = [['todo', '等我处理'], ['waiting', '等别人'], ['paused', '已挂起'], ['status', '按状态看']] as const;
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
  const manual = { todo: m?.open ?? 0, waiting: m?.assigned ?? 0, paused: 0, status: 0 };
  const chips = d && tab !== 'status' && (d.countries.length > 1 || country) ? d.countries : [];
  return (
    <>
      <div className="head"><h1>工作台</h1>{s.can.create && <Link className="btn primary" to="/tickets/new">建单</Link>}</div>
      {!!d?.myVisitsToday && <div className="note"><span>你今天有 {d.myVisitsToday} 次上门</span><Link to="/field">看我的上门</Link></div>}
      <div className="tabs" role="tablist">{TABS.map(([k, label]) => (
        <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => put({ tab: k, country: '' })}>{label}{k !== 'status' && d ? ` ${d.tabs[k] + manual[k]}` : ''}</button>))}</div>
      {tab === 'status' ? <ByStatus /> : <>
        <div className="row todo-filter"><Check label="也看同角色其他人的" checked={scope === 'role'} onChange={(e) => put({ scope: e.target.checked ? 'role' : 'mine' })} />
          {chips.length > 0 && <span className="row tight" role="group" aria-label="地区">
            <button type="button" className={`tag ${country ? '' : 'info'}`} aria-pressed={!country} onClick={() => put({ country: '' })}>全部地区</button>
            {[...chips, ...(country && !chips.some((c) => c.name === country) ? [{ name: country, n: 0 }] : [])].map((c) => (
              <button key={c.name} type="button" className={`tag ${country === c.name ? 'info' : ''}`} aria-pressed={country === c.name} onClick={() => put({ country: c.name })}>{c.name} {c.n}</button>))}</span>}</div>
        {!country && (tab === 'todo' ? <ManualTodos key={scope} scope={scope} /> : tab === 'waiting' && <ManualTodos view="assigned" />)}
        <TodoList key={url} url={url} tab={tab} empty={(x) => (
          tab === 'waiting' ? '没有在等别人处理的工单' : tab === 'paused' ? '没有挂起的工单'
            : <><p>{manual.todo ? '没有等你处理的工单' : '现在没有等你处理的事'}</p>{x.tabs.waiting > 0 && <button type="button" className="btn" onClick={() => put({ tab: 'waiting', country: '' })}>看看等别人的 {x.tabs.waiting} 张</button>}</>)} />
      </>}
    </>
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
  const [q, setQ] = useSearchParams();
  const mine = q.get('mine') === '1';
  const { data, error, refetch } = useApi('/workbench' + (mine ? '?mine=1' : ''), { keep: true });
  const pick = usePick(data?.rows ?? [], String(mine));
  if (!data) return <Loading error={error} retry={refetch} />;
  const m = mine ? '&mine=1' : '';
  const tiles: [string, number, string, string][] = [
    ['未结单', data.summary.open, '', `/tickets?open=1${m}`],
    ['已超时', data.summary.overdue, 'bad', `/tickets?open=1&sla=overdue&sort=due${m}`],
    ['快超时', data.summary.atRisk, 'warn', `/tickets?open=1&sla=at_risk&sort=due${m}`],
    ['卡单和转单', data.summary.stuck, 'warn', `/tickets?open=1&stuck=1${m}`],
    ['该跟进了', data.summary.followUpDue, 'warn', `/tickets?open=1&stuck=1${m}`],
  ];
  const groups = GROUPS.map(([status, who]) => ({ status, who, rows: data.rows.filter((r: any) => r.status === status) })).filter((g) => g.rows.length);
  const isMine = (who: string) => s.user.roles.includes(who);
  groups.sort((a, b) => Number(isMine(b.who)) - Number(isMine(a.who)));
  return (
    <>
      <div className="row"><Check label="只看我的" checked={mine} onChange={(e) => setQ(e.target.checked ? { tab: 'status', mine: '1' } : { tab: 'status' }, { replace: true })} /></div>
      <div className="tiles">{tiles.map(([label, n, tone, to]) => <Link key={label} to={to} className={n ? tone : ''}><b className="num">{n}</b>{label}</Link>)}</div>
      {!groups.length && <Empty>没有未结单的工单</Empty>}
      {groups.map((g) => (
        <section key={g.status} className="stack tight">
          <div className="head"><h2>{STATUS[g.status]} <span className="dim num">{g.rows[0].groupTotal}</span></h2>
            <small>{isMine(g.who) ? '等你处理' : `等${ROLE[g.who]}处理`}{g.rows[0].groupTotal > SHOW && <>，<Link to={`/tickets?status=${g.status}${m}`}>查看全部</Link></>}</small></div>
          <TicketTable rows={g.rows.slice(0, SHOW)} status={false} from={STATUS[g.status]} pick={pick} />
        </section>))}
      <BulkBar pick={pick} />
    </>
  );
}
