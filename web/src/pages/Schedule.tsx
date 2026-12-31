import { Link, useSearchParams } from 'react-router';
import { useApi } from '../api.ts';
import { usePeople } from '../form.tsx';
import { addDays, fmtClock, groupBy, siteTime, today, weekday } from '../format.ts';
import { useSession } from '../session.tsx';
import { useBatchLinks } from '../ticket/batch.ts';
import { Button, Empty, Input, Loading, Sla } from '../ui.tsx';

/** 某一天谁去哪。按预约上门时间排，和报修时间无关。 */
export function Schedule() {
  const s = useSession();
  const [q, setQ] = useSearchParams();
  const date = q.get('date') || today();
  const go = (d: string) => setQ(d === today() ? {} : { date: d }, { replace: true });
  const { data, error, refetch } = useApi(`/schedule?date=${date}`, { keep: true });
  const people = usePeople(date, s.user.roles.some((r) => ['admin', 'tam', 'l2'].includes(r)));
  const free = people.filter((p) => p.roles.includes('l1') && !p.dayVisits);
  const groups = [...groupBy((data?.rows ?? []) as any[], (r) => r.engineerName ?? '还没派人')];
  const link = useBatchLinks('日程', groups.flatMap(([, rows]) => rows.map((r) => r.ticketId)));
  const state = (r: any): [string, string] => r.status === 'finished' ? ['已离场', 'ok'] : r.status === 'in_progress' ? ['在现场', 'info'] : r.partsWaiting ? ['备件未到', 'warn'] : r.ticketStatus === 'waiting_onsite' ? ['驻场未确认', 'warn'] : r.ticketStatus === 'waiting_worker' ? ['工人未确认', 'warn'] : ['准备就绪', ''];
  return (
    <>
      <div className="head"><h1>{date === today() ? '今天' : date} {weekday(date)}</h1><div className="row">
        <Button onClick={() => go(addDays(date, -1))}>前一天</Button><Input label="日期" type="date" value={date} onChange={(e) => e.target.value && go(e.target.value)} /><Button onClick={() => go(addDays(date, 1))}>后一天</Button>{date !== today() && <Button onClick={() => go(today())}>回到今天</Button>}</div></div>
      {free.length > 0 && <p className="dim">这天还没有安排的一线工程师：{free.map((p) => p.name).join('、')}</p>}
      {!data ? <Loading error={error} retry={refetch} /> : !groups.length ? <Empty>这一天没有预约上门</Empty> : groups.map(([name, rows]) => (
        <section key={name} className="panel"><header><h2>{name} <span className="dim">{rows.length} 次</span></h2></header>
          <ul className="lines">{rows.map((r) => { const [label, tone] = state(r); return (
            <li key={r.id}><div className="slot"><b className="num">{fmtClock(r.scheduledAt)}</b><div><Link {...link(r.ticketId)}>{r.title}</Link><div><small>{siteTime(r.scheduledAt, r.siteTimezone) && `${siteTime(r.scheduledAt, r.siteTimezone)}，`}{r.siteName}（{r.country}）<span className="mono"> {r.sr}</span>{r.seq > 1 && `，第 ${r.seq} 次`}{r.workerCount > 0 && `，工人 ${r.workerCount} 名`}{r.supportName && `，支持：${r.supportName}`}</small></div></div></div>
              <div className="row"><span className={`tag ${tone}`}>{label}</span><Sla state={r.slaState} due={r.slaDueAt} /></div></li>); })}</ul></section>))}
    </>
  );
}
