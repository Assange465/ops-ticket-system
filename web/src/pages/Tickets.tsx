import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useApi } from '../api.ts';
import { BulkBar, usePick } from '../BulkBar.tsx';
import { SLA, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { TicketTable } from '../tickets.tsx';
import { Button, Check, Empty, Input, Loading, Pager, Select } from '../ui.tsx';

const FILTERS = ['status', 'sla', 'vendor', 'project', 'site', 'from', 'to', 'mine', 'stuck', 'open'];

/** 筛选条件都写在网址里，刷新、后退和转发链接都能保留 */
export function Tickets() {
  const s = useSession();
  const [q, setQ] = useSearchParams();
  const cat = useApi('/catalog').data;
  const [text, setText] = useState(q.get('q') ?? '');
  const put = (patch: Record<string, string>) => setQ((old) => {
    const next = new URLSearchParams(old);
    next.delete('page');
    for (const [k, v] of Object.entries(patch)) if (v) next.set(k, v); else next.delete(k);
    return next;
  }, { replace: true });
  useEffect(() => { setText(q.get('q') ?? ''); }, [q.get('q')]);
  useEffect(() => {
    if (text.trim() === (q.get('q') ?? '')) return;
    const t = setTimeout(() => put({ q: text.trim() }), 350);
    return () => clearTimeout(t);
  }, [text]);
  const { data, error, refetch } = useApi('/tickets?' + q, { keep: true });
  const pick = usePick(data?.rows ?? [], q.toString());
  const sel = (k: string) => ({ value: q.get(k) ?? '', onChange: (e: { target: { value: string } }) => put({ [k]: e.target.value }) });
  const on = (k: string) => ({ checked: q.get(k) === '1', onChange: (e: { target: { checked: boolean } }) => put({ [k]: e.target.checked ? '1' : '' }) });
  const exportQuery = new URLSearchParams([...q].filter(([k]) => k !== 'page')).toString();
  const active = FILTERS.filter((k) => q.get(k)).length;
  const more = ['vendor', 'project', 'site', 'from', 'to'].filter((k) => q.get(k)).length;
  return (
    <>
      <div className="head"><h1>工单</h1><div className="row"><a className="btn" href={'/api/export?' + exportQuery}>导出</a>{s.can.create && <Link className="btn primary" to="/tickets/new">建单</Link>}</div></div>
      <div className="panel stack">
        <div className="grid filters">
          <Input label="搜索" type="search" placeholder="工单号、SR、SN、标题、机房、工程师、备件、处理记录" value={text} onChange={(e) => setText(e.target.value)} wide />
          <Select label="状态" {...sel('status')}><option value="">全部状态</option>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
          <Select label="SLA" {...sel('sla')}><option value="">全部</option>{Object.entries(SLA).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
          <Select label="排序" {...sel('sort')}><option value="">最新报修</option><option value="due">SLA 最紧</option><option value="updated">最近更新</option></Select>
        </div>
        {!!cat?.projects.length && <details open={more > 0 || undefined}><summary>更多筛选{more > 0 && `（${more}）`}</summary>
          <div className="grid filters">
            <Select label="厂商" {...sel('vendor')}><option value="">全部</option>{cat.vendors.map((v: string) => <option key={v}>{v}</option>)}</Select>
            <Select label="项目" {...sel('project')}><option value="">全部</option>{cat.projects.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
            <Select label="机房" {...sel('site')}><option value="">全部</option>{cat.sites.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
            <Input label="报修日期从" type="date" {...sel('from')} /><Input label="到" type="date" {...sel('to')} />
          </div></details>}
        <div className="row"><Check label="未结单" {...on('open')} /><Check label="只看我的" {...on('mine')} /><Check label="卡单和转单" {...on('stuck')} />
          {(active > 0 || q.get('q')) && <Button kind="quiet" onClick={() => { setText(''); setQ({}); }}>清空条件</Button>}</div>
      </div>
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? <Empty><p>没有符合条件的工单</p></Empty> : <>
        <TicketTable rows={data.rows} pick={pick} />
        <Pager page={data.page} size={data.size} total={data.total} onPage={(p) => setQ((o) => { const n = new URLSearchParams(o); n.set('page', String(p)); return n; })} />
        <BulkBar pick={pick} />
      </>}
    </>
  );
}
