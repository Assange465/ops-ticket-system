import { fmt, inline } from './format.ts';

/** 打印用的返还清单。只在打印时显示，表头每页都有，最后留签收栏 */
export function PrintList({ batch }: { batch: any }) {
  const items = batch.items.filter((x: any) => x.live || batch.status === 'cancelled');
  const qty = items.reduce((n: number, x: any) => n + x.qty, 0);
  return (
    <section className="print-list" aria-hidden>
      <h1>备件返还清单</h1>
      <div>批次 {batch.number}　厂商 {batch.vendor}　共 {items.length} 条 {qty} 件{batch.plannedOn && `　计划日期 ${batch.plannedOn}`}{batch.trackingNo && `　快递单号 ${batch.trackingNo}`}　打印时间 {fmt(new Date().toISOString())}</div>
      {batch.note && <div>备注：{batch.note}</div>}
      <table><thead><tr>{['序号', '工单号', 'SR', 'RMA', '名称', 'PN', '数量', '坏件 SN', '新件 SN', '类别'].map((x) => <th key={x}>{x}</th>)}</tr></thead>
        <tbody>{items.map((x: any, i: number) => <tr key={x.itemId}><td>{i + 1}</td><td>{x.number}</td><td>{x.sr}</td><td>{x.rmaNo}</td><td>{x.name}</td><td>{x.pn}</td><td>{x.qty}</td><td>{x.kind === 'bad' && inline(x.badSn)}</td><td>{inline(x.sn)}</td><td>{x.kind === 'bad' ? '坏件' : '好件'}</td></tr>)}</tbody></table>
      <div className="sign"><span>交货人：</span><span>签收人：</span><span>日期：</span></div>
    </section>
  );
}
