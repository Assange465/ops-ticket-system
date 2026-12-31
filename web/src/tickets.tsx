import { Link } from 'react-router';
import { fmt, since } from './format.ts';
import { useBatchLinks } from './ticket/batch.ts';
import { Sla, Status } from './ui.tsx';

export interface Pick { has: (id: number) => boolean; set: (ids: number[], on: boolean) => void }

/** 放不下时只在日期和时间中间换行 */
const When = ({ at }: { at: string }) => <>{fmt(at).split(' ').map((x, i) => <span key={i}>{i > 0 && ' '}<span className="date">{x}</span></span>)}</>;

/** 工单表格，工作台和列表共用。手机上每行变成一张卡片。from 是列表的名字，打开工单后可以接着看下一张 */
export function TicketTable({ rows, status = true, from = '工单列表', pick }: { rows: any[]; status?: boolean; from?: string; pick?: Pick }) {
  const link = useBatchLinks(from, rows.map((t) => t.id));
  const n = pick ? rows.filter((t) => pick.has(t.id)).length : 0;
  return (
    <div className="table">
      <table className="cards tickets">
        <thead><tr><th>{pick && <input type="checkbox" className="pick" aria-label="勾选这一页" checked={n > 0 && n === rows.length} ref={(e) => { if (e) e.indeterminate = n > 0 && n < rows.length; }} onChange={(e) => pick.set(rows.map((t) => t.id), e.target.checked)} />}工单</th><th>机房与设备</th>{status && <th>状态</th>}<th>SLA</th><th>上门</th><th>TAM</th></tr></thead>
        <tbody>{rows.map((t) => (
          <tr key={t.id} className={pick?.has(t.id) ? 'picked' : undefined}>
            <td>
              {pick && <input type="checkbox" className="pick" aria-label={`勾选 ${t.number}`} checked={pick.has(t.id)} onChange={(e) => pick.set([t.id], e.target.checked)} />}
              <Link {...link(t.id)}><b>{t.title}</b></Link>
              <div className="row tight"><small className="mono">{t.sr}</small>{t.priority !== 'P3' && <span className={`tag ${t.priority === 'P1' ? 'bad' : ''}`}>{t.priority}</span>}{t.highRisk && <span className="tag bad">高危</span>}{t.stuck && <span className="tag warn" title={t.stuckReason}>{t.stuck === 'stuck' ? '卡单' : '转单'}</span>}</div>
            </td>
            <td>{t.siteName}{t.rack && ` ${t.rack}`}<div><small>{t.projectName}{t.deviceSn && <> <span className="mono">{t.deviceSn}</span></>}</small></div></td>
            {status && <td><Status value={t.status} /><div><small className="nowrap">{since(t.statusSince)}</small></div></td>}
            <td><Sla state={t.slaState} due={t.slaDueAt} />{t.slaDueAt && <div><small>截止 <When at={t.slaDueAt} /></small></div>}</td>
            <td data-l="上门">{t.scheduledAt ? <><When at={t.scheduledAt} /><div><small>{t.engineerName ?? '未派人'}{t.visitSeq > 1 && `，第 ${t.visitSeq} 次`}</small></div></> : <small>{t.partsWaiting ? `等 ${t.partsWaiting} 项备件` : '未预约'}</small>}</td>
            <td data-l="TAM">{t.tamName ?? <small>未指定</small>}</td>
          </tr>))}</tbody>
      </table>
    </div>
  );
}
