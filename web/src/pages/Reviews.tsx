import { useState } from 'react';
import { Link } from 'react-router';
import { useApi } from '../api.ts';
import { addDays, fmt, fmtClock, since, today, weekday } from '../format.ts';
import { useSession } from '../session.tsx';
import { useBatchLinks } from '../ticket/batch.ts';
import { btn, Button, Check, Empty, Input, Loading, toast } from '../ui.tsx';
import { copyText } from '../copy.ts';

export function Reviews() {
  const s = useSession();
  const { data, error, refetch } = useApi('/reviews', { keep: true });
  const [mine, setMine] = useState(false);
  const rows = data?.rows.filter((r: any) => !mine || r.l2Id === s.user.id);
  const link = useBatchLinks('待审核', (rows ?? []).map((r: any) => r.ticketId), ['review']);
  return (
    <>
      <div className="head"><h1>待审核</h1><Check label="只看指定给我的" checked={mine} onChange={(e) => setMine(e.target.checked)} /></div>
      {!data ? <Loading error={error} retry={refetch} /> : !rows.length ? <Empty>没有等你审核的上门</Empty> : (
        <div className="table-box"><table className="cards"><thead><tr><th>工单</th><th>机房和工程师</th><th>结果</th><th>检查项</th><th>离场</th><th /></tr></thead>
          <tbody>{rows.map((r: any) => <tr key={r.id}><td><b>{r.summary}</b><div><small className="mono nowrap">{r.srLabel && r.srLabel !== 'SR' ? `${r.srLabel}：` : ''}{r.sr}</small> <small className="nowrap">第 {r.seq} 次上门</small></div></td><td>{r.siteName}<div>{r.engineerName ?? '外部人员'}</div></td>
            <td><span className={`tag ${r.result === 'fixed' ? 'ok' : 'warn'}`}>{r.result === 'fixed' ? '已修好' : '需再次上门'}</span></td>
            <td data-l="检查项">{Array.isArray(r.checks) && r.checks.length > 0 ? <ul className="checks">{r.checks.map((c: any) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>{c.ok ? '✓' : '✕'} {c.label}{!c.ok && '：缺'}</li>)}</ul> : <small>无</small>}</td>
            <td data-l="离场">{fmt(r.leftAt)}<div><small className="nowrap">等了 {since(r.leftAt)}</small></div></td>
            <td><Link className={btn()} {...link(r.ticketId)}>审核</Link></td></tr>)}</tbody></table></div>)}
      <Daily />
    </>
  );
}

/** 日报文字，复制后直接发到群里 */
export function dailyText(date: string, rows: any[]): string {
  const fixed = rows.filter((r) => r.result === 'fixed').length;
  const lines = [`${date} 现场日报：共 ${rows.length} 次上门，修好 ${fixed} 次，需要再次上门 ${rows.length - fixed} 次。`];
  let head = '';
  let n = 0;
  for (const r of rows) {
    const h = `【${r.vendor}，${r.projectName}】`;
    if (h !== head) { lines.push('', h); head = h; }
    lines.push(`${++n}. ${r.sr} ${r.summary}`, `   机房：${r.siteName}；工程师：${r.engineerName ?? '外部人员'}${r.supportName ? `；支持：${r.supportName}` : ''}；到场 ${fmtClock(r.arrivedAt)}，离场 ${fmtClock(r.leftAt)}`, `   故障：${r.findings ?? '未填写'}`);
    if (r.actionTaken) lines.push(`   处理：${r.actionTaken}`);
    if (r.usedParts) lines.push(`   更换：${r.usedParts}`);
    lines.push(`   结果：${r.result === 'fixed' ? '已修好' : `需要再次上门，${r.nextPlan ?? ''}`}${r.reviewStatus === 'approved' ? '' : '（待审核）'}`);
  }
  return lines.join('\n');
}

function Daily() {
  const [date, setDate] = useState(today());
  const { data, error, refetch } = useApi(`/daily-report?date=${date}`, { keep: true });
  const text = data ? dailyText(date, data.rows) : '';
  const copy = async () => { try { await copyText(text); toast('日报已复制'); } catch { toast('复制不了，请选中下面的文字手动复制'); } };
  return (
    <section className="panel stack"><header><h2>现场日报</h2><div className="row">
      <Button onClick={() => setDate(addDays(date, -1))}>前一天</Button><Input label={`日期（${weekday(date)}）`} type="date" required value={date} onChange={(e) => e.target.value && setDate(e.target.value)} />
      <Button disabled={date >= today()} onClick={() => setDate(addDays(date, 1))}>后一天</Button><Button kind="primary" disabled={!data?.rows.length} onClick={copy}>复制日报</Button></div></header>
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? <Empty>这一天没有人离场，没有日报内容</Empty> : <p className="pre report">{text}</p>}</section>
  );
}
