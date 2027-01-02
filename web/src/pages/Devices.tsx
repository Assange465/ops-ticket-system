import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { Form, idOrNull, useFields } from '../form.tsx';
import { fmt, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { Button, Dialog, Empty, ErrorNote, Input, Loading, Pager, Select } from '../ui.tsx';

const place = (d: any) => [d.room, d.rack && `机柜 ${d.rack}`, d.uPosition && `${d.uPosition}U`].filter(Boolean).join('，');

/** 设备档案：建单和改工单时自动存，一个 SN 一条 */
export function Devices() {
  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const put = (k: string, v: string) => setParams((p) => { if (v) p.set(k, v); else p.delete(k); if (k !== 'page') p.delete('page'); return p; }, { replace: true });
  const [text, setText] = useState(get('q'));
  useEffect(() => { const t = setTimeout(() => { if (text.trim() !== get('q')) put('q', text.trim()); }, 300); return () => clearTimeout(t); }, [text]);
  const sites = useApi('/catalog').data?.sites ?? [];
  const list = new URLSearchParams([...params].filter(([k]) => ['q', 'site', 'page'].includes(k)));
  const { data, error, refetch } = useApi(`/devices?${list}`, { keep: true });
  const [id, setId] = useState<number | null>(null);
  return (
    <>
      <div className="head"><h1>设备</h1></div>
      <div className="row device-filters"><input type="search" aria-label="搜索设备" placeholder="搜索 SN、型号、机柜、项目" value={text} onChange={(e) => setText(e.target.value)} />
        <select aria-label="机房" value={get('site')} onChange={(e) => put('site', e.target.value)}><option value="">全部机房</option>{sites.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? <Empty>{get('q') || get('site') ? '没有找到设备，换个条件试试。' : '还没有设备。建单时填了设备 SN，就会自动存到这里。'}</Empty> : <>
        <div className="table-box"><table className="cards"><thead><tr><th>设备 SN</th><th>型号</th><th>机房和位置</th><th>项目</th><th>工单</th><th>最近报修</th></tr></thead>
          <tbody>{data.rows.map((d: any) => <tr key={d.id}><td><button type="button" className="link mono" onClick={() => setId(d.id)}>{d.sn}</button></td><td data-l="型号">{d.model}</td><td>{d.siteName}<div><small>{place(d)}</small></div></td><td>{d.projectName}</td>
            <td data-l="工单" className="num">{d.tickets}</td><td data-l="最近报修" className="num">{fmt(d.lastReportedAt).split(' ')[0]}</td></tr>)}</tbody></table></div>
        <Pager page={data.page} size={data.size} total={data.total} onPage={(p) => put('page', String(p))} /></>}
      {id && <DeviceDialog id={id} sites={sites} onClose={() => setId(null)} />}
    </>
  );
}

function DeviceDialog({ id, sites, onClose }: { id: number; sites: any[]; onClose: () => void }) {
  const s = useSession();
  const { data: d, error, refetch } = useApi(`/devices/${id}`);
  return (
    <Dialog title={d ? `设备 ${d.sn}` : '设备'} onClose={onClose} wide dirty={false}>
      {!d ? <Loading error={error} retry={refetch} /> : <div className="stack">
        {s.can.edit ? <DeviceForm d={d} sites={sites} /> : <p>{[d.model, d.siteName, place(d), d.projectName, d.note].filter(Boolean).join('，')}</p>}
        <section><h3>这台设备的工单（{d.tickets.length}）</h3>
          {!d.tickets.length ? <div className="row"><span className="dim">没有工单。</span>{s.can.edit && <RemoveDevice id={d.id} onDone={onClose} />}</div> : <ul className="lines">{d.tickets.map((t: any) => <li key={t.id}><div><Link to={`/tickets/${t.id}`}>{t.sr}　{t.summary}</Link><div><small>{fmt(t.reportedAt)} 报修，{STATUS[t.status]}{t.resolution && `：${t.resolution}`}</small></div></div></li>)}</ul>}</section>
      </div>}
    </Dialog>
  );
}

/** SN 填错又改正以后，错的那条没有工单，可以删 */
function RemoveDevice({ id, onDone }: { id: number; onDone: () => void }) {
  const a = useAction('设备已删除');
  const [asking, setAsking] = useState(false);
  if (!asking) return <Button kind="quiet" onClick={() => setAsking(true)}>删除这条档案</Button>;
  return <><span>删除后不能恢复。</span><Button kind="danger" busy={a.busy} onClick={async () => { if (await a.run('DELETE', `/devices/${id}`)) onDone(); }}>确定删除</Button><Button onClick={() => setAsking(false)}>不删</Button><ErrorNote error={a.error} /></>;
}

function DeviceForm({ d, sites }: { d: any; sites: any[] }) {
  const a = useAction('设备已保存');
  const first: Record<string, any> = { deviceModel: d.model ?? '', siteId: d.siteId ?? '', room: d.room ?? '', rack: d.rack ?? '', uPosition: d.uPosition ?? '', note: d.note ?? '' };
  const { v, bind } = useFields(first);
  const save = () => {
    const patch = Object.fromEntries(Object.keys(first).filter((k) => String(v[k]) !== String(first[k])).map((k) => [k, k === 'siteId' ? idOrNull(v[k]) : v[k]]));
    if (Object.keys(patch).length) void a.run('PATCH', `/devices/${d.id}`, patch);
  };
  return (
    <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
      <div className="form-grid">
        <Input label="设备型号" maxLength={100} {...bind('deviceModel')} />
        <Select label="机房" required {...bind('siteId')}>{!d.siteId && <option value="">请选择</option>}{sites.filter((x) => x.active || x.id === d.siteId).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
        <Input label="包间" maxLength={50} {...bind('room')} /><Input label="机柜" maxLength={50} {...bind('rack')} /><Input label="U 位" maxLength={50} {...bind('uPosition')} />
        <Input label="备注" maxLength={500} {...bind('note')} />
      </div>
    </Form>
  );
}
