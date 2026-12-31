import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { fmt, since } from './format.ts';
import { useBatchLinks } from './ticket/batch.ts';
import { Sla, slaUrgency, Status } from './ui.tsx';

export interface Pick { has: (id: number) => boolean; set: (ids: number[], on: boolean) => void }

export const Priority = ({ value }: { value: string }) => <span className={value === 'P1' ? 'late' : undefined}>{value}</span>;
/** 没有派人的用红字 */
export const Engineer = ({ name, open = true }: { name?: string | null; open?: boolean }) => (name ? <>{name}</> : open ? <span className="late">未派</span> : null);

/** 工作台和工单列表的前几列。手机上没有表头，每行变成两三行文字 */
export const TicketHead = ({ due = '截止', pick }: { due?: string; pick?: ReactNode }) => (
  <>{pick}<th className="c-due">{due}</th><th className="c-left">剩余</th><th className="c-no">单号</th><th className="c-prio">优先级</th><th className="c-title">故障</th><th className="c-site">机房</th></>);
export function TicketCells({ t, link, due, left, more }: { t: any; link: object; due: ReactNode; left: ReactNode; more?: ReactNode }) {
  const to = link as { to: string }; // 单号和故障打开的是同一张工单，按 Tab 时只停一次
  return (
    <>
      <td className="c-due num">{due}</td>
      <td className="c-left num">{left}</td>
      <td className="c-no"><Link {...to}>{t.sr}</Link></td>
      <td className="c-prio"><Priority value={t.priority} /></td>
      <td className="c-title"><Link {...to} tabIndex={-1}>{t.title}</Link>{(t.highRisk || more) && <small>{t.highRisk && <b>高危操作</b>}{t.highRisk && more && <span className="wide">，</span>}{more}</small>}</td>
      <td className="c-site">{t.siteName}<small>{[t.rack, t.country].filter(Boolean).join('，')}</small></td>
    </>);
}

/** 工单表格，工作台的“全部”和工单列表共用。children 是一组或几组 TicketRows */
export function TicketTable({ children, status = true, all }: { children: ReactNode; status?: boolean; all?: { rows: any[]; pick: Pick } }) {
  return (
    <table className="sheet-table tickets">
      <thead><tr><TicketHead pick={<th className="c-pick">{all && <PickAll {...all} label="勾选这一页" />}</th>} />{status && <th className="c-status">状态</th>}<th className="c-visit">工程师和上门时间</th><th className="c-tam">TAM</th></tr></thead>
      {children}
    </table>
  );
}

function PickAll({ rows, pick, label }: { rows: any[]; pick: Pick; label: string }) {
  const n = rows.filter((t) => pick.has(t.id)).length;
  return <label className="pick-cell"><input type="checkbox" className="pick" aria-label={label} checked={n > 0 && n === rows.length} ref={(e) => { if (e) e.indeterminate = n > 0 && n < rows.length; }} onChange={(e) => pick.set(rows.map((t) => t.id), e.target.checked)} /></label>;
}

/** 一组工单。from 是列表的名字，打开工单后可以接着看下一张。title 是这一组的标题 */
export function TicketRows({ rows, status = true, from = '工单列表', pick, title }: { rows: any[]; status?: boolean; from?: string; pick: Pick; title?: ReactNode }) {
  const link = useBatchLinks(from, rows.map((t) => t.id));
  return (
    <tbody>
      {title && <tr className="group"><th className="c-pick"><PickAll rows={rows} pick={pick} label={`勾选${from}的工单`} /></th><th colSpan={status ? 9 : 8} scope="rowgroup">{title}</th></tr>}
      {rows.map((t) => {
        const open = !t.closedAt && !['closed', 'cancelled'].includes(t.status);
        return (
          <tr key={t.id} className={`${slaUrgency(t)} ${pick.has(t.id) ? 'picked' : ''}`}>
            <td className="c-pick"><label className="pick-cell"><input type="checkbox" className="pick" aria-label={`勾选 ${t.number}`} checked={pick.has(t.id)} onChange={(e) => pick.set([t.id], e.target.checked)} /></label></td>
            <TicketCells t={t} link={link(t.id)} due={fmt(t.slaDueAt)} left={<Sla state={t.slaState} due={t.slaDueAt} />}
              more={<>{t.stuck && <b title={t.stuckReason}>{t.stuck === 'stuck' ? '卡单' : '转单'}</b>}<span className="wide">{t.stuck && '，'}{t.projectName}{t.deviceSn && `，${t.deviceSn}`}</span></>} />
            {status && <td className="c-status"><Status value={t.status} /><small>已 {since(t.statusSince)}</small></td>}
            <td className="c-visit"><Engineer name={t.engineerName} open={open} /><small className="num">{t.scheduledAt ? `${fmt(t.scheduledAt)}${t.visitSeq > 1 ? `，第 ${t.visitSeq} 次` : ''}` : t.partsWaiting ? `等 ${t.partsWaiting} 项备件` : open ? '未预约' : ''}</small></td>
            <td className="c-tam">{t.tamName ?? '未指定'}</td>
          </tr>);
      })}
    </tbody>
  );
}
