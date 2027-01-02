import { useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, useAction, useApi, type ApiError } from '../api.ts';
import { CopyButton, HandleDialog, PickDialog, pickupText, ReturnDialog } from '../dialogs.tsx';
import { Form, useFields } from '../form.tsx';
import { BAD, fmt, goodState, inline, PART, since } from '../format.ts';
import { useBatchLinks } from '../ticket/batch.ts';
import { btn, Button, Dialog, Empty, ErrorNote, Input, Loading, Pager } from '../ui.tsx';

const TABS: [string, string][] = [['todo', '待处理'], ['transit', '在途'], ['arrived', '待取件'], ['picked', '已取走'], ['return', '坏件在工程师手里'], ['warehouse', '等着还厂商'], ['done', '已完成'], ['stock', '库存']];
const STOCK: Record<string, string> = { in_stock: '在库', reserved: '已分配', out: '已出库', unavailable: '不可用' };

export function Parts() {
  const [q, setQ] = useSearchParams();
  const tab = q.get('tab') ?? 'todo';
  const [text, setText] = useState('');
  const [page, setPage] = useState(1);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
  const stock = tab === 'stock';
  const query = `q=${encodeURIComponent(text)}&page=${page}`;
  const list = useApi(`/parts?tab=${stock ? 'todo' : tab}&${stock ? '' : query}`, { keep: true });
  const items = useApi(stock ? `/stock?${query}` : null, { keep: true });
  const inv = useApi(stock ? '/inventory' : null, { keep: true }).data;
  const { data, error, refetch } = stock ? items : list;
  return (
    <>
      <div className="head"><h1>备件</h1><div className="row"><Link className={btn()} to="/parts/returns">返还厂商</Link>{stock && inv && (inv.enabled ? <InventoryActions inv={inv} /> : <Button kind="primary" onClick={() => setDialog(<StockDialog onClose={close} />)}>入库</Button>)}</div></div>
      <div className="tabs" role="tablist">{TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => { setQ(k === 'todo' ? {} : { tab: k }, { replace: true }); setPage(1); }}>{label}{list.data?.counts[k] > 0 && k !== 'done' && ` ${list.data.counts[k]}`}</button>)}</div>
      {stock && inv?.enabled && <InventoryNotes inv={inv} />}
      {(tab === 'return' || tab === 'warehouse') && <ScanIn open={setDialog} close={close} />}
      <Input label="搜索" type="search" placeholder="名称、PN、SN、RMA、工单号" value={text} onChange={(e) => { setText(e.target.value); setPage(1); }} />
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? <Empty>{text ? '没有找到' : stock ? '还没有库存' : '这里没有要处理的备件'}</Empty> : <>
        {stock ? <Stock rows={data.rows} open={setDialog} close={close} inv={inv} /> : <Requests rows={data.rows} open={setDialog} close={close} />}
        <Pager page={data.page} size={data.size} total={data.total} onPage={setPage} /></>}
      {dialog}
    </>
  );
}
type P = { rows: any[]; open: (d: ReactNode) => void; close: () => void };

function Requests({ rows, open, close }: P) {
  const link = useBatchLinks('备件', rows.map((p) => p.ticketId));
  return (
    <div className="table-box"><table className="cards"><thead><tr><th>备件</th><th>工单</th><th>状态</th><th>上门</th><th>说明</th><th /></tr></thead>
      <tbody>{rows.map((p) => {
        const live = !['closed', 'cancelled'].includes(p.ticketStatus);
        const good = goodState(p);
        const waiting = ['requested', 'shortage', 'in_transit'].includes(p.status);
        return (
          <tr key={p.id}><td><b>{p.name}</b>{p.qty > 1 && ` × ${p.qty}`}<div><small className="mono">{p.pn}</small></div></td>
            <td><Link {...link(p.ticketId)}>{p.summary}</Link><div><small>{p.siteName} <span className="mono">{p.sr}</span></small></div></td>
            <td><span className={`tag ${p.status === 'shortage' ? 'bad' : ['requested', 'in_transit'].includes(p.status) ? 'warn' : ''}`}>{PART[p.status]}</span>{p.badStatus && <span className={`tag ${BAD[p.badStatus]![1]}`}>{BAD[p.badStatus]![0]}</span>}{good && <span className={`tag ${good[1]}`}>{good[0]}</span>}
              {waiting && p.eta && Date.parse(p.eta) < Date.now() && <span className="tag bad">过了预计到货时间</span>}
              {p.waitingSince && <div><small className="nowrap">已经 {since(p.waitingSince)}</small></div>}</td>
            <td data-l="上门">{p.scheduledAt ? <>{fmt(p.scheduledAt)}<div><small>{p.engineerName}</small></div></> : <small>未预约</small>}</td>
            <td><small>{[p.deliverTo === 'site' && '直接送机房', p.eta && waiting && `预计 ${fmt(p.eta)}`, p.warehouse, p.rmaNo && `RMA ${p.rmaNo}`, p.sn && `新件 ${inline(p.sn)}`, p.badSn && `坏件 ${inline(p.badSn)}`, p.pickedByName && `${p.pickedByName} 取走`, p.handoverTo && `交给 ${p.handoverTo}`,
              p.batchNumber && `在批次 ${p.batchNumber} 里`, `${p.requestedByName ?? '系统'}申请`, p.note].filter(Boolean).join('，')}</small></td>
            <td><div className="row">{live && (waiting || p.status === 'arrived') && <Button onClick={() => open(<HandleDialog ticketId={p.ticketId} part={p} onClose={close} />)}>处理</Button>}
              {live && p.status === 'arrived' && <Button onClick={() => open(<PickDialog ticketId={p.ticketId} number={p.number} part={p} engineer={p.engineerId ? { id: p.engineerId, name: p.engineerName } : null} onClose={close} />)}>登记取走</Button>}
              {p.status === 'picked' && <CopyButton text={pickupText(p)} label="复制领取信息" />}
              {!p.batchNumber && (['pending_return', 'in_warehouse'].includes(p.badStatus) || (p.status === 'unused' && !p.returnedAt) || (p.ticketStatus === 'closed' && ['arrived', 'picked'].includes(p.status))) && <Button onClick={() => open(<ReturnDialog ticketId={p.ticketId} part={p} onClose={close} />)}>{p.badStatus === 'in_warehouse' ? '登记已还厂商' : '登记归还'}</Button>}</div></td></tr>);
      })}</tbody></table></div>
  );
}

/** 用扫码枪登记坏件入库：扫 SN 加回车就完成，扫错了可以撤销。只认已经登记过的坏件，不会新建 */
function ScanIn({ open, close }: { open: (d: ReactNode) => void; close: () => void }) {
  const a = useAction();
  const ref = useRef<HTMLInputElement>(null);
  const [sn, setSn] = useState('');
  const [busy, setBusy] = useState(false);
  const [choose, setChoose] = useState<any[]>([]);
  const [note, setNote] = useState<{ bad?: boolean; text: string; undo?: any } | null>(null);
  const store = async (p: any) => {
    setChoose([]);
    // 没用上的新件要先选放回库存还是还厂商
    if (p.kind === 'good') { setNote(null); open(<ReturnDialog ticketId={p.ticketId} part={{ ...p, status: 'unused' }} onClose={close} />); return; }
    if (await a.run('POST', `/tickets/${p.ticketId}/parts/${p.id}/return`, { to: 'warehouse' })) setNote({ text: `已入库：${p.name}${p.qty > 1 ? `（这条共 ${p.qty} 件）` : ''}，坏件 SN ${inline(p.badSn)}，工单 ${p.number}`, undo: p });
    ref.current?.focus();
  };
  const scan = async () => {
    const value = sn.trim();
    if (!value || busy) return;
    setBusy(true); setNote(null); setChoose([]);
    try {
      const r = await api('GET', `/parts/by-sn?sn=${encodeURIComponent(value)}`);
      setSn('');
      if (r.rows.length === 1) await store(r.rows[0]);
      else if (r.rows.length) setChoose(r.rows);
      else if (r.done.length) setNote({ bad: true, text: `${value} 已经登记过了（工单 ${r.done[0].number}，${r.done[0].badStatus ? BAD[r.done[0].badStatus]![0] : '新件已退回'}）` });
      else setNote({ bad: true, text: `没有找到坏件 SN ${value}。请核对工单里填写的坏件 SN，或在下面的列表里点“登记归还”` });
    } catch (e) { setNote({ bad: true, text: (e as ApiError).message }); }
    setBusy(false);
  };
  return (
    <form className="panel stack tight" onSubmit={(e) => { e.preventDefault(); void scan(); }}>
      <div className="row"><div className="grow"><Input ref={ref} label="扫坏件 SN 登记入库" placeholder="扫码，或输入后按回车" autoComplete="off" maxLength={100} value={sn} onChange={(e) => setSn(e.target.value)} /></div></div>
      <ErrorNote error={a.error} />
      {note && <div className={`note ${note.bad ? 'bad' : ''}`} role="status"><span>{note.text}</span>{note.undo && <Button busy={a.busy} onClick={async () => { if (await a.run('POST', `/tickets/${note.undo.ticketId}/parts/${note.undo.id}/bad-to`, { badTo: 'pending_return', reason: '扫错了，撤销入库' })) setNote({ text: '已撤销入库' }); }}>撤销</Button>}</div>}
      {choose.length > 0 && <div className="note warn stack"><p>有 {choose.length} 条对得上，请选一条：</p><ul className="lines">{choose.map((p) => <li key={p.id}><div>{p.name}，工单 {p.number}<div><small>{p.siteName}，{p.summary}</small></div></div><Button busy={a.busy} onClick={() => store(p)}>{p.kind === 'good' ? '登记退回' : '入库'}</Button></li>)}</ul></div>}
    </form>
  );
}

/** 接入库管系统后，入库、盘点、调拨都在那边做，这里只看结果 */
function InventoryActions({ inv }: { inv: any }) {
  const sync = useAction();
  return (
    <div className="row"><small>{inv.syncedAt ? `${fmt(inv.syncedAt)} 同步过` : '还没有同步过'}</small>
      <Button busy={sync.busy} onClick={() => sync.run('POST', '/inventory/sync')}>立即同步</Button>
      {inv.url && <a className={btn('primary')} href={inv.url} target="_blank" rel="noreferrer noopener">打开库管系统</a>}</div>
  );
}
function InventoryNotes({ inv }: { inv: any }) {
  return (
    <>
      {inv.error && <div className="note bad" role="alert">库存没有同步：{inv.error}。工单可以照常处理，恢复后会自动补上。</div>}
      {inv.problems.length > 0 && <div className="note bad"><div><b>和库管系统对不上</b><ul>{inv.problems.map((x: any) => <li key={x.id}>{x.name}（SN <span className="mono">{x.sn}</span>）{x.syncError}</li>)}</ul></div></div>}
      {inv.skipped.length > 0 && <div className="note warn"><div><b>没有同步的库存</b><ul>{inv.skipped.map((x: string) => <li key={x}>{x}</li>)}</ul></div></div>}
      {inv.lowStock.length > 0 && <div className="note warn"><div><b>低于最低库存</b><ul>{inv.lowStock.map((x: any) => (
        <li key={x.inventreePart}>{inv.url ? <a href={`${inv.url}/web/part/${x.inventreePart}`} target="_blank" rel="noreferrer noopener">{x.name}</a> : x.name} <span className="mono">{x.pn}</span>，剩 {x.stock} 件，最低 {x.minimum} 件</li>))}</ul></div></div>}
    </>
  );
}

function Stock({ rows, open, close, inv }: P & { inv: any }) {
  return (
    <div className="table-box"><table className="cards"><thead><tr><th>名称</th><th>PN</th><th>SN</th><th>仓库</th><th>状态</th><th>备注</th><th /></tr></thead>
      <tbody>{rows.map((x) => <tr key={x.id}><td><b>{x.name}</b><div><small>{[x.vendor, x.category].filter(Boolean).join('，')}</small></div></td><td data-l="PN" className="mono">{x.pn}</td><td data-l="SN" className="mono">{x.sn}</td><td>{x.warehouse}</td>
        <td><span className={`tag ${x.status === 'in_stock' ? 'ok' : ''}`}>{STOCK[x.status]}</span></td><td><small>{x.note}{x.syncError && <span className="err"> {x.syncError}</span>}</small></td>
        <td>{!inv?.enabled ? <Button onClick={() => open(<StockDialog item={x} onClose={close} />)}>修改</Button> : inv.url && x.inventreeId && <a href={`${inv.url}/web/stock/item/${x.inventreeId}`} target="_blank" rel="noreferrer noopener">在库管系统查看</a>}</td></tr>)}</tbody></table></div>
  );
}

function StockDialog({ item, onClose }: { item?: any; onClose: () => void }) {
  const a = useAction(item ? '已保存' : '已入库');
  const KEYS = ['name', 'pn', 'sn', 'warehouse', 'vendor', 'category', 'note'];
  const { v, set, bind } = useFields(Object.fromEntries(KEYS.map((k) => [k, item?.[k] ?? ''])));
  const save = async (more: boolean) => {
    if (!(await a.run(item ? 'PATCH' : 'POST', item ? `/stock/${item.id}` : '/stock', v))) return;
    if (more) { set({ sn: '' }); document.querySelector<HTMLInputElement>('dialog [name=sn]')?.focus(); } else onClose();
  };
  return (
    <Dialog title={item ? '修改库存' : '备件入库'} onClose={onClose}>
      <Form submit={item ? '保存' : '入库'} busy={a.busy} error={a.error} onSubmit={() => save(false)} extra={!item && <Button disabled={a.busy} onClick={(e) => { if (e.currentTarget.form?.reportValidity()) void save(true); }}>入库并继续录入同款</Button>}>
        <div className="form-grid"><Input label="名称" required maxLength={100} {...bind('name')} /><Input label="PN" required maxLength={100} {...bind('pn')} /><Input label="SN" required maxLength={100} hint="每件单独录入一条" {...bind('sn')} />
          <Input label="仓库" required maxLength={100} {...bind('warehouse')} /><Input label="厂商" maxLength={50} {...bind('vendor')} /><Input label="分类" maxLength={50} {...bind('category')} /><Input label="备注" maxLength={500} wide {...bind('note')} /></div>
      </Form>
    </Dialog>
  );
}
