import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, useAction, useApi, type ApiError } from '../api.ts';
import { Form, ReasonDialog, timeOr, useFields } from '../form.tsx';
import { fmt, inline, since, today, toInput } from '../format.ts';
import { PrintList } from '../PrintList.tsx';
import { btn, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Pager, toast } from '../ui.tsx';
import { Row } from './Ticket.tsx';

const STATE: Record<string, [string, string]> = { draft: ['还没寄出', 'warn'], shipped: ['已寄出，等签收', 'info'], signed: ['厂商已签收', 'ok'], cancelled: ['已取消', ''] };
const State = ({ value }: { value: string }) => <span className={`tag ${STATE[value]![1]}`}>{STATE[value]![0]}</span>;

/** 把坏件和没用上的新件还给厂商：上面是各厂商待还多少件，下面是批次 */
export function Returns() {
  const { id } = useParams();
  return id ? <Batch id={Number(id)} /> : <List />;
}

function List() {
  const [q, setQ] = useSearchParams();
  const status = q.get('status') ?? '';
  const [page, setPage] = useState(1);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const { data, error, refetch } = useApi(`/returns?page=${page}${status ? `&status=${status}` : ''}`, { keep: true });
  if (!data) return <Loading error={error} retry={refetch} />;
  return (
    <>
      <div className="head"><h1>返还厂商</h1><Link className={btn()} to="/parts?tab=warehouse">回到备件</Link></div>
      <section className="panel"><header><h2>仓库里等着还的</h2></header>
        {!data.vendors.length && <p className="dim">没有等着还厂商的件。坏件交回仓库后会出现在这里。</p>}
        <ul className="lines">{data.vendors.map((v: any) => (
          <li key={v.name}><div><b>{v.name}</b> <span className="tag warn">{v.waiting} 件待还</span><div><small>{[v.since && `最早的已经 ${since(v.since)}`, v.returnDay && `每月 ${v.returnDay} 号返还`].filter(Boolean).join('，')}</small></div></div>
            <Button kind="primary" onClick={() => setDialog(<CreateDialog vendor={v.name} onClose={() => setDialog(null)} />)}>建返还批次</Button></li>))}</ul></section>
      <div className="tabs" role="tablist">{[['', '全部批次'], ...Object.entries(STATE).map(([k, [label]]) => [k, label])].map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={status === k} onClick={() => { setQ(k ? { status: k } : {}, { replace: true }); setPage(1); }}>{label}</button>)}</div>
      {!data.rows.length ? <Empty>还没有批次</Empty> : <>
        <div className="table-box"><table className="cards"><thead><tr><th>批次</th><th>厂商</th><th>件数</th><th>状态</th><th>寄出</th><th>签收</th></tr></thead>
          <tbody>{data.rows.map((b: any) => <tr key={b.id}><td><Link to={`/parts/returns/${b.id}`} className="mono">{b.number}</Link>{b.note && <div><small>{b.note}</small></div>}</td><td>{b.vendor}</td><td data-l="件数">{b.items}</td><td><State value={b.status} /></td>
            <td data-l="寄出">{b.shippedAt ? <>{fmt(b.shippedAt)}<div><small>{b.trackingNo}</small></div></> : b.plannedOn ? <small>计划 {b.plannedOn}</small> : ''}</td><td data-l="签收">{b.signedAt && <>{fmt(b.signedAt)}<div><small>{b.signedBy}</small></div></>}</td></tr>)}</tbody></table></div>
        <Pager page={data.page} size={data.size} total={data.total} onPage={setPage} /></>}
      {dialog}
    </>
  );
}

/** 选要还的件，默认全选。batch 有值时是往已有的批次里加 */
function CreateDialog({ vendor, batch, onClose }: { vendor: string; batch?: any; onClose: () => void }) {
  const a = useAction(batch ? '已加入批次' : '批次已建好');
  const go = useNavigate();
  const { v, bind } = useFields({ until: today(), plannedOn: '', note: '' });
  const list = useApi(`/returns/waiting?vendor=${encodeURIComponent(vendor)}${v.until ? `&until=${v.until}` : ''}`, { keep: true });
  const [off, setOff] = useState<Set<number>>(new Set());
  const rows: any[] = list.data?.rows ?? [];
  const picked = rows.filter((r) => !off.has(r.id)).map((r) => r.id);
  const toggle = (id: number, on: boolean) => setOff((s) => { const n = new Set(s); if (on) n.delete(id); else n.add(id); return n; });
  const save = async () => {
    if (batch) { if (await a.run('POST', `/returns/${batch.id}/items`, { partIds: picked })) onClose(); return; }
    const r = await a.run('POST', '/returns', { vendor, plannedOn: v.plannedOn || null, note: v.note, partIds: picked });
    if (r) go(`/parts/returns/${r.id}`);
  };
  return (
    <Dialog title={batch ? `往 ${batch.number} 里加件` : `还给 ${vendor}`} onClose={onClose} wide>
      <Form submit={batch ? `加入 ${picked.length} 件` : `建批次，共 ${picked.length} 件`} busy={a.busy || !picked.length || picked.length > 500} error={a.error} onSubmit={save}>
        <div className="form-grid"><Input label="截止日期" type="date" hint="只列出这天以前入库的件" {...bind('until')} />{!batch && <><Input label="计划返还日期" type="date" {...bind('plannedOn')} /><Input label="备注" maxLength={500} {...bind('note')} /></>}</div>
        {picked.length > 500 && <div className="note warn">一个批次最多 500 件，现在选了 {picked.length} 件，请调整截止日期或去掉一些。</div>}
        {!list.data ? <Loading error={list.error} /> : !rows.length ? <Empty>这个日期以前没有待还的件</Empty> : <>
          <Check label={`全选（${rows.length} 件）`} checked={!off.size || !rows.some((r) => off.has(r.id))} onChange={(e) => setOff(e.target.checked ? new Set() : new Set(rows.map((r) => r.id)))} />
          <ul className="lines">{rows.map((r) => <li key={r.id}><div><Check checked={!off.has(r.id)} onChange={(e) => toggle(r.id, e.target.checked)} label={<><b>{r.name}</b> <span className={`tag ${r.kind === 'good' ? 'ok' : ''}`}>{r.kind === 'good' ? '好件' : '坏件'}</span> <span className="mono">{inline(r.kind === 'good' ? r.sn : r.badSn)}</span>
            <small className="block">{[r.number, r.rmaNo && `RMA ${r.rmaNo}`, r.siteName, r.waitingSince && `入库 ${since(r.waitingSince)}`].filter(Boolean).join('，')}</small></>} /></div></li>)}</ul></>}
      </Form>
    </Dialog>
  );
}

function Batch({ id }: { id: number }) {
  const { data: b, error, refetch } = useApi(`/returns/${id}`);
  const a = useAction();
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
  if (!b) return <Loading error={error} retry={refetch} />;
  const draft = b.status === 'draft';
  const open = draft || b.status === 'shipped';
  const live = b.items.filter((x: any) => x.live || b.status === 'cancelled');
  const missing = b.status === 'signed' ? b.items.filter((x: any) => !x.live) : [];
  return (
    <>
      <div className="head"><div><h1>{b.vendor}返还 <span className="mono">{b.number}</span></h1></div><Link className={btn()} to="/parts/returns">所有批次</Link></div>
      <section className="panel stack">
        <div className="row"><State value={b.status} /><span>{live.length} 条</span>{b.cancelReason && <span className="dim">{b.cancelReason}</span>}</div>
        <dl>{b.plannedOn && <Row k="计划日期">{b.plannedOn}</Row>}{b.shippedAt && <Row k="寄出">{fmt(b.shippedAt)}{b.trackingNo && `，单号 ${b.trackingNo}`}</Row>}{b.signedAt && <Row k="签收">{fmt(b.signedAt)}，{b.signedBy}</Row>}{b.note && <Row k="备注">{b.note}</Row>}<Row k="建立">{b.createdByName} {fmt(b.createdAt)}</Row>
          {b.hasReceipt && <Row k="签收单"><a href={`/api/returns/${id}/receipt`} target="_blank" rel="noreferrer">查看</a></Row>}</dl>
        <ErrorNote error={a.error} />
        <div className="row">
          {draft && <Button kind="primary" disabled={!live.length} onClick={() => setDialog(<ShipDialog b={b} onClose={close} />)}>登记寄出</Button>}
          {open && <Button kind={draft ? 'plain' : 'primary'} disabled={!live.length} onClick={() => setDialog(<SignDialog b={b} onClose={close} />)}>厂商已签收</Button>}
          <Button disabled={!live.length} onClick={() => window.print()}>打印清单</Button>
          <a className={btn()} href={`/api/returns/${id}/export`} download>导出清单</a>
          {b.status !== 'cancelled' && <Receipt id={id} again={b.hasReceipt} />}
        </div>
      </section>
      <section className="panel"><header><h2>清单</h2>{draft && <Button onClick={() => setDialog(<CreateDialog vendor={b.vendor} batch={b} onClose={close} />)}>加件</Button>}</header>
        {!live.length ? <p className="dim">批次里没有件了。</p> : <div className="table-box"><table className="cards"><thead><tr><th>备件</th><th>SN</th><th>工单</th><th>RMA</th><th /></tr></thead>
          <tbody>{live.map((x: any) => <tr key={x.itemId}><td><b>{x.name}</b>{x.qty > 1 && ` × ${x.qty}`} <span className={`tag ${x.kind === 'good' ? 'ok' : ''}`}>{x.kind === 'good' ? '好件' : '坏件'}</span><div><small className="mono">{x.pn}</small></div></td>
            <td data-l="SN" className="mono">{inline(x.kind === 'good' ? x.sn : x.badSn)}</td><td><Link to={`/tickets/${x.ticketId}`}>{x.number}</Link><div><small className="mono">{x.sr}</small></div></td><td data-l="RMA">{x.rmaNo}</td>
            <td>{draft && <Button busy={a.busy} onClick={() => a.run('DELETE', `/returns/${id}/items/${x.itemId}`)}>拿出来</Button>}</td></tr>)}</tbody></table></div>}
        {missing.length > 0 && <div className="note warn stack"><p>厂商没有收这 {missing.length} 件，已经回到待还：</p><ul>{missing.map((x: any) => <li key={x.itemId}>{x.name}（{x.number}）：{x.missingReason}</li>)}</ul></div>}</section>
      {open && <div><Button kind="quiet" onClick={() => setDialog(<ReasonDialog title="取消这个批次" submit="取消批次" danger url={`/returns/${id}/cancel`} done="批次已取消，里面的件回到待还" onClose={close} />)}>取消这个批次</Button></div>}
      <PrintList batch={b} />
      {dialog}
    </>
  );
}

function ShipDialog({ b, onClose }: { b: any; onClose: () => void }) {
  const a = useAction('已登记寄出');
  const { v, bind } = useFields({ trackingNo: b.trackingNo ?? '', at: toInput(new Date()) });
  return (
    <Dialog title="登记寄出" onClose={onClose}><Form submit="登记寄出" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/returns/${b.id}/ship`, { trackingNo: v.trackingNo, shippedAt: timeOr(v.at) })) onClose(); }}>
      <p>寄出后不能再增减里面的件。</p>
      <Input label="快递单号" maxLength={100} autoFocus {...bind('trackingNo')} /><Input label="寄出时间" type="datetime-local" required {...bind('at')} /></Form></Dialog>
  );
}

function SignDialog({ b, onClose }: { b: any; onClose: () => void }) {
  const a = useAction('已签收，结果写进了各自的工单');
  const { v, bind } = useFields({ signedBy: '', at: toInput(new Date()) });
  const [missing, setMissing] = useState<Record<number, string>>({});
  const items = b.items.filter((x: any) => x.live);
  const n = Object.keys(missing).length;
  return (
    <Dialog title="厂商已签收" onClose={onClose}>
      <Form submit={`确认收到 ${items.length - n} 件`} busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/returns/${b.id}/sign`, { signedBy: v.signedBy, signedAt: timeOr(v.at), missing: Object.entries(missing).map(([itemId, reason]) => ({ itemId: Number(itemId), reason })) })) onClose(); }}>
        <div className="form-grid"><Input label="签收人" required maxLength={80} autoFocus {...bind('signedBy')} /><Input label="签收时间" type="datetime-local" required {...bind('at')} /></div>
        <details><summary>有件没收到{n > 0 && `（${n} 件）`}</summary>
          <ul className="lines">{items.map((x: any) => <li key={x.itemId}><div><Check label={<>{x.name} <span className="mono">{inline(x.kind === 'good' ? x.sn : x.badSn)}</span></>} checked={x.itemId in missing} onChange={(e) => setMissing((m) => { const c = { ...m }; if (e.target.checked) c[x.itemId] = ''; else delete c[x.itemId]; return c; })} />
            {x.itemId in missing && <Input label="没收的原因" required maxLength={500} value={missing[x.itemId]} onChange={(e) => setMissing((m) => ({ ...m, [x.itemId]: e.target.value }))} />}</div></li>)}</ul></details>
      </Form>
    </Dialog>
  );
}

function Receipt({ id, again }: { id: number; again: boolean }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useEffect(() => setError(null), [id]);
  const send = async (file: File) => {
    setBusy(true); setError(null);
    const f = new FormData();
    f.append('file', file);
    try { await api('POST', `/returns/${id}/receipt`, f); toast('签收单已上传'); void qc.invalidateQueries(); } catch (e) { setError(e as ApiError); }
    setBusy(false);
  };
  return <><input ref={ref} type="file" hidden accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void send(f); }} />
    <Button busy={busy} onClick={() => ref.current!.click()}>{busy ? '正在上传…' : again ? '换一张签收单' : '上传签收单'}</Button><ErrorNote error={error} /></>;
}
