import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, useApi } from '../api.ts';
import { usePick } from '../BulkBar.tsx';
import { dayOf, groupBy, weekday } from '../format.ts';
import { useSession } from '../session.tsx';
import { btn, Button, Check, Empty, Input, Loading, Pager, Select, toast } from '../ui.tsx';
import { ACCESS, personNote, range, SelfButton, StatusDialog, StatusTag, type AccessPerson, type AccessRequest, type AccessStatus } from './access/common.tsx';
import { AccessDetail, AccessForm, AccessImport, PersonalExport } from './access/forms.tsx';

const KEYS = ['q', 'siteId', 'projectId', 'status', 'from', 'to'];

/** 筛选条件写在网址里。默认从今天开始 */
export function Access() {
  const s = useSession();
  const [q, setQ] = useSearchParams();
  const cat = useApi('/catalog').data;
  const [text, setText] = useState(q.get('q') ?? '');
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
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
  const { data, error, refetch } = useApi<{ total: number; page: number; size: number; rows: AccessRequest[] }>('/access?' + q, { keep: true });
  const people = (data?.rows ?? []).flatMap((r) => r.people.map((p) => ({ ...p, timezone: r.timezone })));
  const pick = usePick(people, q.toString());
  const all = q.get('from') === 'all';
  const active = KEYS.some((k) => q.get(k));
  const sel = (k: string) => ({ value: q.get(k) ?? '', onChange: (e: { target: { value: string } }) => put({ [k]: e.target.value }) });
  const exportQuery = new URLSearchParams([...q].filter(([k]) => k !== 'page')).toString();

  const form = (r: AccessRequest, copy: boolean) => setDialog(<AccessForm copy={copy} edit={copy ? undefined : { id: r.id, version: r.version }}
    init={{ ...r, people: r.people.map(({ id, userId, name, company, personal }) => ({ ...(copy ? { copyFrom: id } : { id }), userId, name, company, personal })) }} onClose={close} />);
  // 列表里可能只有一部分人（按状态筛选时），修改和复制前读完整的
  const load = async (id: number, copy: boolean) => { try { form(await api('GET', `/access/${id}`), copy); } catch (e) { toast((e as Error).message); } };
  const bulk = () => {
    const rows = pick.rows as (AccessPerson & { timezone: string | null })[];
    setDialog(<StatusDialog people={rows} zones={rows.map((p) => p.timezone)} onClose={close} onDone={(failed) => pick.set(rows.filter((p) => !failed.includes(p.id)).map((p) => p.id), false)} />);
  };
  return (
    <>
      <div className="head"><h1>入室登记</h1><div className="row">
        {s.can.access && <Button onClick={() => setDialog(<AccessImport onClose={close} />)}>导入</Button>}
        <a className={btn()} href={`/api/access/export?${exportQuery}`}>导出</a>
        {s.can.access && <Button onClick={() => setDialog(<PersonalExport query={exportQuery} total={data?.total ?? 0} onClose={close} />)}>导出含证件</Button>}
        {s.can.access && <Button kind="primary" onClick={() => setDialog(<AccessForm init={{}} onClose={close} />)}>新增登记</Button>}</div></div>
      <section className="panel stack">
        <div className="form-grid filters">
          <Input label="搜索" type="search" placeholder="姓名、公司、工单号" value={text} onChange={(e) => setText(e.target.value)} />
          <Select label="状态" {...sel('status')}><option value="">全部状态</option>{(Object.keys(ACCESS) as AccessStatus[]).map((k) => <option key={k} value={k}>{ACCESS[k][0]}</option>)}</Select>
          {cat?.sites.length > 0 && <Select label="机房" {...sel('siteId')}><option value="">全部机房</option>{cat.sites.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>}
          {cat?.projects.length > 0 && <Select label="项目" {...sel('projectId')}><option value="">全部项目</option>{cat.projects.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>}
          <Input label="从哪天" type="date" value={all ? '' : q.get('from') ?? ''} onChange={(e) => put({ from: e.target.value })} />
          <Input label="到哪天" type="date" value={q.get('to') ?? ''} onChange={(e) => put({ to: e.target.value })} />
        </div>
        <div className="row"><Check label="包括今天以前的" checked={all} onChange={(e) => put({ from: e.target.checked ? 'all' : '' })} />
          {active && <Button kind="quiet" onClick={() => { setText(''); setQ({}, { replace: true }); }}>清空条件</Button>}</div>
      </section>
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? (
        <Empty>{active ? '没有符合条件的登记。' : s.can.access ? '今天和以后还没有人要入室。' : '今天和以后没有你的入室登记。'}</Empty>
      ) : [...groupBy(data.rows, (r) => dayOf(r.plannedIn, r.timezone ?? undefined))].map(([day, rows]) => (
        <section key={day} className="stack">
          <h2>{day} {weekday(day)}</h2>
          {rows.map((r) => <Card key={r.id} r={r} pick={pick} canEdit={s.can.access} onOpen={() => setDialog(<AccessDetail id={r.id} onClose={close} onEdit={form} />)} onEdit={(copy) => void load(r.id, copy)} />)}
        </section>))}
      {data && data.total > 0 && <Pager page={data.page} size={data.size} total={data.total} onPage={(p) => { const next = new URLSearchParams(q); next.set('page', String(p)); setQ(next); }} />}
      {pick.rows.length > 0 && <div className="bulk" role="region" aria-label="批量处理"><b role="status">选了 {pick.rows.length} 人</b>
        <Button kind="primary" onClick={bulk}>改状态</Button><Button kind="quiet" onClick={() => pick.set(pick.rows.map((p) => p.id), false)}>取消勾选</Button></div>}
      {dialog}
    </>
  );
}

function Card({ r, pick, canEdit, onOpen, onEdit }: { r: AccessRequest; pick: ReturnType<typeof usePick>; canEdit: boolean; onOpen: () => void; onEdit: (copy: boolean) => void }) {
  const zone = r.timezone ?? undefined;
  const ids = r.people.map((p) => p.id);
  const on = ids.filter((id) => pick.has(id)).length;
  return (
    <article className="panel">
      <header><div>
        <b>{range(r, zone)}</b> {r.siteName}（{r.country}）
        <div><small>{[r.projectName, r.customerName, r.reason].filter(Boolean).join('，')}{r.ticketNumber && <>，工单 <Link to={`/tickets/${r.ticketId}`}>{r.ticketNumber}</Link></>}</small></div></div>
        <div className="row"><SelfButton r={r} />{canEdit && <><Button kind="quiet" onClick={() => onEdit(true)}>复制</Button><Button kind="quiet" onClick={() => onEdit(false)}>修改</Button></>}<Button kind="quiet" onClick={onOpen}>详情</Button></div></header>
      {canEdit && ids.length > 1 && <Check label={`全选这 ${ids.length} 人`} checked={on === ids.length} ref={(el) => { if (el) el.indeterminate = on > 0 && on < ids.length; }} onChange={(e) => pick.set(ids, e.target.checked)} />}
      <ul className="access-people">{r.people.map((p) => (
        <li key={p.id}><label>{canEdit && <input type="checkbox" checked={pick.has(p.id)} onChange={(e) => pick.set([p.id], e.target.checked)} />}<span>{p.name}{p.company && <small> {p.company}</small>}</span></label>
          <StatusTag value={p.status} />{personNote(p, zone) && <small className="more-note">{personNote(p, zone)}</small>}</li>))}</ul>
      {r.people.length < r.peopleTotal && <small>这张申请共 {r.peopleTotal} 人，只显示符合状态的。</small>}
    </article>
  );
}
