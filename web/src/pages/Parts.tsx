import { useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { HandleDialog, ReturnDialog } from '../dialogs.tsx';
import { Form, useFields } from '../form.tsx';
import { fmt, PART } from '../format.ts';
import { Button, Dialog, Empty, ErrorNote, Input, Loading, Pager } from '../ui.tsx';

const TABS: [string, string][] = [['todo', '待处理'], ['transit', '在途'], ['arrived', '待取件'], ['picked', '已取走'], ['return', '待归还'], ['done', '已完成'], ['stock', '库存']];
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
      <div className="head"><h1>备件</h1>{stock && inv && (inv.enabled ? <InventoryActions inv={inv} /> : <Button kind="primary" onClick={() => setDialog(<StockDialog onClose={close} />)}>入库</Button>)}</div>
      <div className="tabs" role="tablist">{TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => { setQ(k === 'todo' ? {} : { tab: k }, { replace: true }); setPage(1); }}>{label}{list.data?.counts[k] > 0 && k !== 'done' && ` ${list.data.counts[k]}`}</button>)}</div>
      {stock && inv?.enabled && <InventoryNotes inv={inv} />}
      <Input label="搜索" type="search" placeholder="名称、PN、SN、工单号" value={text} onChange={(e) => { setText(e.target.value); setPage(1); }} />
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? <Empty>{text ? '没有找到' : stock ? '还没有库存' : '这里没有要处理的备件'}</Empty> : <>
        {stock ? <Stock rows={data.rows} open={setDialog} close={close} inv={inv} /> : <Requests rows={data.rows} open={setDialog} close={close} />}
        <Pager page={data.page} size={data.size} total={data.total} onPage={setPage} /></>}
      {dialog}
    </>
  );
}
type P = { rows: any[]; open: (d: ReactNode) => void; close: () => void };

function Requests({ rows, open, close }: P) {
  const pick = useAction('已登记取件');
  return (
    <><ErrorNote error={pick.error} /><div className="table"><table className="cards"><thead><tr><th>备件</th><th>工单</th><th>状态</th><th>上门</th><th>说明</th><th /></tr></thead>
      <tbody>{rows.map((p) => {
        const live = !['closed', 'cancelled'].includes(p.ticketStatus);
        return (
          <tr key={p.id}><td><b>{p.name}</b>{p.qty > 1 && ` × ${p.qty}`}<div><small className="mono">{p.pn}</small></div></td>
            <td><Link to={`/tickets/${p.ticketId}`}>{p.title}</Link><div><small>{p.siteName} <span className="mono">{p.sr}</span></small></div></td>
            <td><span className={`tag ${p.status === 'shortage' ? 'bad' : ['requested', 'in_transit'].includes(p.status) ? 'warn' : ''}`}>{PART[p.status]}</span>{p.badStatus === 'pending_return' && <span className="tag warn">坏件待归还</span>}</td>
            <td data-l="上门">{p.scheduledAt ? <>{fmt(p.scheduledAt)}<div><small>{p.engineerName}</small></div></> : <small>未预约</small>}</td>
            <td><small>{[p.deliverTo === 'site' && '直接送机房', p.eta && `预计 ${fmt(p.eta)}`, p.warehouse, p.sn && `新件 ${p.sn}`, p.badSn && `坏件 ${p.badSn}`, p.pickedByName && `${p.pickedByName} 取走`, `${p.requestedByName ?? '系统'}申请`, p.note].filter(Boolean).join('，')}</small></td>
            <td><div className="row">{live && ['requested', 'shortage', 'in_transit', 'arrived'].includes(p.status) && <Button onClick={() => open(<HandleDialog ticketId={p.ticketId} part={p} onClose={close} />)}>处理</Button>}
              {live && p.status === 'arrived' && <Button busy={pick.busy} onClick={() => pick.run('POST', `/tickets/${p.ticketId}/parts/${p.id}/pick`)}>登记取走</Button>}
              {(p.badStatus === 'pending_return' || (p.status === 'unused' && !p.returnedAt)) && <Button onClick={() => open(<ReturnDialog ticketId={p.ticketId} part={p} onClose={close} />)}>登记归还</Button>}</div></td></tr>);
      })}</tbody></table></div></>
  );
}

/** 接入库管系统后，入库、盘点、调拨都在那边做，这里只看结果 */
function InventoryActions({ inv }: { inv: any }) {
  const sync = useAction();
  return (
    <div className="row"><small>{inv.syncedAt ? `${fmt(inv.syncedAt)} 同步过` : '还没有同步过'}</small>
      <Button busy={sync.busy} onClick={() => sync.run('POST', '/inventory/sync')}>立即同步</Button>
      {inv.url && <a className="btn primary" href={inv.url} target="_blank" rel="noreferrer noopener">打开库管系统</a>}</div>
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
    <div className="table"><table className="cards"><thead><tr><th>名称</th><th>PN</th><th>SN</th><th>仓库</th><th>状态</th><th>备注</th><th /></tr></thead>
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
        <div className="grid"><Input label="名称" required maxLength={100} {...bind('name')} /><Input label="PN" required maxLength={100} {...bind('pn')} /><Input label="SN" required maxLength={100} hint="每件单独录入一条" {...bind('sn')} />
          <Input label="仓库" required maxLength={100} {...bind('warehouse')} /><Input label="厂商" maxLength={50} {...bind('vendor')} /><Input label="分类" maxLength={50} {...bind('category')} /><Input label="备注" maxLength={500} wide {...bind('note')} /></div>
      </Form>
    </Dialog>
  );
}
