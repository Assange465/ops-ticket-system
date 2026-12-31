import { Link, useSearchParams } from 'react-router';
import { useApi } from '../api.ts';
import { ROLE, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { TicketTable } from '../tickets.tsx';
import { Check, Empty, Loading } from '../ui.tsx';

// 顺序就是流程顺序；后面是现在等谁处理
const GROUPS: [string, string][] = [
  ['rework', 'l1'], ['new', 'tam'], ['waiting_revisit', 'tam'], ['waiting_parts', 'keeper'], ['waiting_onsite', 'tam'], ['waiting_worker', 'tam'],
  ['scheduled', 'l1'], ['in_progress', 'l1'], ['pending_review', 'l2'], ['waiting_customer', 'tam'],
];
const SHOW = 6;

export function Workbench() {
  const s = useSession();
  const [q, setQ] = useSearchParams();
  const mine = q.get('mine') === '1';
  const { data, error, refetch } = useApi('/workbench' + (mine ? '?mine=1' : ''), { keep: true });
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
      <div className="head"><h1>工作台</h1>
        <div className="row"><Check label="只看我的" checked={mine} onChange={(e) => setQ(e.target.checked ? { mine: '1' } : {})} />{s.can.create && <Link className="btn primary" to="/tickets/new">建单</Link>}</div></div>
      <div className="tiles">{tiles.map(([label, n, tone, to]) => <Link key={label} to={to} className={n ? tone : ''}><b className="num">{n}</b>{label}</Link>)}</div>
      {!groups.length && <Empty>没有未结单的工单</Empty>}
      {groups.map((g) => (
        <section key={g.status} className="stack tight">
          <div className="head"><h2>{STATUS[g.status]} <span className="dim num">{g.rows[0].groupTotal}</span></h2>
            <small>{isMine(g.who) ? '等你处理' : `等${ROLE[g.who]}处理`}{g.rows[0].groupTotal > SHOW && <>，<Link to={`/tickets?status=${g.status}${m}`}>查看全部</Link></>}</small></div>
          <TicketTable rows={g.rows.slice(0, SHOW)} status={false} />
        </section>))}
    </>
  );
}
