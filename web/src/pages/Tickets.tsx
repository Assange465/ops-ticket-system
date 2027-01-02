import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { BulkBar, usePick } from '../BulkBar.tsx';
import { usePeople } from '../form.tsx';
import { ROLE, SLA, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { usePhone } from '../ticket/usePhone.ts';
import { StatusInfo } from '../StatusBar.tsx';
import { TicketRows, TicketTable } from '../tickets.tsx';
import { btn, Button, Check, Empty, ErrorNote, Input, Loading, Pager, Select, slaUrgency } from '../ui.tsx';
import { chipsOf, cleanText, hasFilter, needsNames, queryOf, same, VISIT_IN, without, type Names, type Query } from '../views/filters.ts';
import { ManyPick } from '../views/ManyPick.tsx';
import { useViews } from '../views/useViews.ts';
import { ManageViews, SaveView, ViewBar } from '../views/ViewBar.tsx';

const WAITING: [string, string][] = ['tam', 'l1', 'l2', 'keeper'].map((k) => [k, ROLE[k]!]);

/** 筛选条件都写在网址里，刷新、后退和转发链接都能保留。view 只说明是从哪个视图来的，结果以条件为准 */
export function Tickets() {
  const s = useSession();
  const phone = usePhone();
  const [params, setParams] = useSearchParams();
  const views = useViews();
  const q = queryOf(params);
  const viewKey = params.get('view');
  const go = (next: Query, view: string | null, replace = true) => setParams({ ...(view ? { view } : {}), ...next }, { replace });

  // 从菜单打开时没有条件，换成默认视图；只有视图编号的链接也补上条件
  const target = !hasFilter(q) && !q.sort ? views.data?.rows.find((v) => v.key === (viewKey ?? views.data!.default) && Object.keys(v.query).length) : undefined;
  const waiting = (!viewKey && !Object.keys(q).length && !views.data && !views.error) || !!target;
  useEffect(() => { if (target) go(target.query, target.key); }, [target?.key]);

  const [text, setText] = useState(q.q ?? '');
  /** 条件全去掉时回到“全部”，不再是原来的视图 */
  const put = (patch: Query) => {
    const next = Object.fromEntries(Object.entries({ ...q, ...patch }).filter(([, v]) => v));
    go(next, Object.keys(next).length ? viewKey : 'all');
  };
  // 停下来才查，这中间可能又改了别的条件，要用最新的
  const latest = useRef(put);
  latest.current = put;
  useEffect(() => { setText(q.q ?? ''); }, [q.q]);
  useEffect(() => {
    if (cleanText(text) === (q.q ?? '')) return;
    const t = setTimeout(() => latest.current({ q: cleanText(text) }), 350);
    return () => clearTimeout(t);
  }, [text]);

  const page = params.get('page');
  const { data, error, refetch } = useApi(waiting ? null : `/tickets?${new URLSearchParams({ ...q, ...(page ? { page } : {}) })}`, { keep: true });
  const pick = usePick(data?.rows ?? [], params.toString());
  const names = useApi<{ names: Names }>(needsNames(q) ? `/views/names?${needsNames(q)}` : null, { keep: true }).data?.names;
  const [dialog, setDialog] = useState<ReactNode>(null);
  const [manage, setManage] = useState(false);
  const a = useAction('视图已保存');

  const view = views.data?.rows.find((v) => v.key === (viewKey ?? (Object.keys(q).length ? '' : 'all')));
  const changed = !!view && !same(q, view.query);
  const chips = chipsOf(q, names);
  const inactive = Object.values(names ?? {}).filter((x) => x && !x.active).map((x) => x!.name);
  const saveAs = () => setDialog(<SaveView views={views.data!} query={q} chips={chips.map((c) => c.label)} about={[q.tam, q.l2, q.engineer].includes(String(s.user.id))}
    onSaved={(key) => { setDialog(null); go(q, key); }} onClose={() => setDialog(null)} />);

  const order = <Select label="排序" value={q.sort ?? ''} onChange={(e) => put({ sort: e.target.value })}><option value="">最新报修</option><option value="due">SLA 最紧</option><option value="visit">上门时间</option><option value="updated">最近更新</option></Select>;
  const count = (u: string) => data.rows.filter((r: any) => slaUrgency(r) === u).length;
  const here = data && data.total > data.rows.length ? '这一页' : '';

  return (
    <div className="sheet">
      <h1 className="sr-only">工单</h1>
      <div className="bar">
        {views.data ? <ViewBar views={views.data} active={view?.key ?? ''} /> : <span className="tabs" />}
        <div className="bar-filters">{views.data && <Button kind="quiet" className="link" onClick={() => setManage(true)}>管理视图</Button>}<a className="link" href={'/api/export?' + new URLSearchParams(q)}>导出</a></div>
        {s.can.create && <Link className={btn('primary')} to="/tickets/new">建单</Link>}
      </div>
      <div className="filter-strip">
        <Filters q={q} put={put} order={order} phone={phone} search={<input type="search" aria-label="搜索" placeholder="搜索单号、SN、机房、备件" title="单号、SR、SN、故障、机房、工程师、备件、处理记录都能搜" value={text} onChange={(e) => setText(e.target.value)} />} />
        {(chips.length > 0 || changed) && <div className="row chips">
          {chips.map((c) => <button key={c.key + c.value} type="button" className="chip" aria-label={`去掉 ${c.label}`} onClick={() => { if (c.key === 'q') setText(''); put(without(q, c)); }}>{c.label}<span aria-hidden> ✕</span></button>)}
          {chips.length > 0 && <Button kind="quiet" onClick={() => { setText(''); go({}, 'all'); }}>清空条件</Button>}
          {views.data && changed && view!.canEdit && <Button busy={a.busy} onClick={() => a.run('PATCH', `/views/${view!.id}`, { query: q })}>{view!.shared ? '保存修改，所有人都会变' : `保存到“${view!.name}”`}</Button>}
          {views.data && (changed || !view) && <Button onClick={saveAs}>另存为视图</Button>}
        </div>}
        {inactive.length > 0 && <p className="dim">条件里的{inactive.join('、')}已停用。</p>}
        {view?.dropped && <p className="dim">这个视图里有的条件现在不能用了，没有带上。</p>}
        <ErrorNote error={a.error} />
      </div>
      {waiting || !data ? <Loading error={waiting ? null : error} retry={refetch} /> : !data.rows.length ? <Empty><p>没有符合条件的工单</p>{chips.length > 0 && <Button onClick={() => { setText(''); go({}, 'all'); }}>看全部工单</Button>}</Empty> : <>
        <TicketTable all={{ rows: data.rows, pick }}><TicketRows rows={data.rows} pick={pick} from={view && !changed && view.key !== 'all' ? view.name : undefined} /></TicketTable>
        {data.total > data.size && <Pager page={data.page} size={data.size} total={data.total} onPage={(p) => setParams((o) => { const n = new URLSearchParams(o); n.set('page', String(p)); return n; })} />}
        <BulkBar pick={pick} />
        <StatusInfo><span>共 <b className="num">{data.total}</b> 张</span><span>{here}超时 <b className={`num ${count('late') ? 'late' : ''}`}>{count('late')}</b></span><span>{here}3 小时内到期 <b className={`num ${count('soon') ? 'soon' : ''}`}>{count('soon')}</b></span></StatusInfo>
      </>}
      {dialog}
      {manage && views.data && <ManageViews views={views.data} onClose={() => setManage(false)} onRemoved={(key) => { if (key === viewKey) go(q, null); }} />}
    </div>
  );
}

/** 常用的排在一行，其他的收起。手机上只留搜索，其余全部收起，先看到列表 */
function Filters({ q, put, order, phone, search }: { q: Query; put: (patch: Query) => void; order: ReactNode; phone: boolean; search: ReactNode }) {
  const s = useSession();
  const cat = useApi('/catalog').data;
  const office = !!cat?.projects.length;
  const people = usePeople(undefined, s.can.edit || s.can.handlePart);
  const [days, setDays] = useState(!!(q.visitFrom || q.visitTo));
  const custom = days || !!(q.visitFrom || q.visitTo);
  const sel = (k: string) => ({ value: q[k] ?? '', onChange: (e: { target: { value: string } }) => put({ [k]: e.target.value }) });
  const on = (k: string) => ({ checked: q[k] === '1', onChange: (e: { target: { checked: boolean } }) => put({ [k]: e.target.checked ? '1' : '' }) });
  const many = (k: string, label: string, options: [string, string][]) => <ManyPick label={label} value={q[k]} options={options} onChange={(v) => put({ [k]: v })} />;
  /** 停用的不列，除非已经选了 */
  const options = (list: { id: number; name: string; active?: boolean }[], k: string) => list.filter((x) => x.active !== false || String(x.id) === q[k]).map((x) => <option key={x.id} value={x.id}>{x.name}{x.active === false && '（已停用）'}</option>);
  const person = (k: string, label: string, role: string, none?: boolean) => {
    const list = people.filter((x) => x.roles.includes(role) || String(x.id) === q[k]);
    return <Select label={label} {...sel(k)}><option value="">全部</option>{none && <option value="none">没有指定</option>}{options(list, k)}{/^\d+$/.test(q[k] ?? '') && !list.some((x) => String(x.id) === q[k]) && <option value={q[k]}>已停用的人</option>}</Select>;
  };
  const MORE = ['tam', 'l2', 'engineer', 'visitIn', 'visitFrom', 'visitTo', 'customer', 'project', 'vendor', 'country', 'site', 'from', 'to'];
  const n = MORE.filter((k) => q[k]).length;
  const basic = <>{many('status', '状态', Object.entries(STATUS))}{many('waitingOn', '在等', WAITING)}{many('sla', 'SLA', Object.entries(SLA))}</>;
  const checks = <div className="row"><Check label="未结单" {...on('open')} /><Check label="只看我的" {...on('mine')} /><Check label="卡单和转单" {...on('stuck')} /></div>;
  const more = (
    <div className="form-grid filters">
      <Select label="上门日期" value={custom ? 'custom' : q.visitIn ?? ''} onChange={(e) => { const v = e.target.value; setDays(v === 'custom'); put({ visitIn: v === 'custom' ? '' : v, visitFrom: '', visitTo: '' }); }}>
        <option value="">全部</option>{Object.entries(VISIT_IN).map(([k, v]) => <option key={k} value={k}>{v}</option>)}<option value="custom">自己选日期</option></Select>
      {custom && <><Input label="上门从" type="date" {...sel('visitFrom')} /><Input label="上门到" type="date" {...sel('visitTo')} /></>}
      {office && <>{person('tam', '跟单 TAM', 'tam', true)}{person('l2', '二线', 'l2')}{person('engineer', '工程师', 'l1')}
        {many('country', '国家或地区', [...new Set<string>(cat.sites.map((x: any) => x.country))].sort().map((x) => [x, x]))}
        <Select label="机房" {...sel('site')}><option value="">全部</option>{options(cat.sites, 'site')}</Select>
        <Select label="最终客户" {...sel('customer')}><option value="">全部</option>{options(cat.endCustomers, 'customer')}</Select>
        <Select label="项目" {...sel('project')}><option value="">全部</option>{options(cat.projects, 'project')}</Select>
        <Select label="厂商" {...sel('vendor')}><option value="">全部</option>{cat.vendors.map((v: string) => <option key={v}>{v}</option>)}</Select></>}
      <Input label="报修日期从" type="date" {...sel('from')} /><Input label="到" type="date" {...sel('to')} />
    </div>);
  if (phone) return <>{search}<details><summary>筛选和排序</summary><div className="stack"><div className="form-grid filters">{order}{basic}</div>{checks}{more}</div></details></>;
  return <div className="filter-line">{search}{basic}{order}{checks}<details open={n > 0 || undefined}><summary>更多筛选{n > 0 && `（${n}）`}</summary>{more}</details></div>;
}
