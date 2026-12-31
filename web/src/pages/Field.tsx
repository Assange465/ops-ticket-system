import { useState, type ReactNode } from 'react';
import { TicketContacts } from '../TicketContacts.tsx';
import { Link } from 'react-router';
import { useApi } from '../api.ts';
import { dayOf, fmt, fmtClock, groupBy, today, weekday } from '../format.ts';
import { Button, Empty, Loading, Sla } from '../ui.tsx';
import { Parts, Row, Visit } from './Ticket.tsx';

/** 一线的首页：按天列出自己的上门，展开就能取件、到场、传照片、离场 */
export function Field() {
  const { data, error, refetch } = useApi('/my-visits', { keep: true });
  const [open, setOpen] = useState<number | null>(null);
  if (!data) return <Loading error={error} retry={refetch} />;
  const rows = data.rows as any[];
  const now = today();
  const group = (r: any) => (r.reviewStatus === 'returned' ? '退回补充' : r.status === 'in_progress' ? '正在现场' : !r.scheduledAt ? '未定时间' : dayOf(r.scheduledAt) < now ? '过期未到场' : dayOf(r.scheduledAt) === now ? '今天' : `${dayOf(r.scheduledAt).slice(5)} ${weekday(dayOf(r.scheduledAt))}`);
  const order = ['正在现场', '退回补充', '过期未到场', '今天'];
  const groups = groupBy(rows, group);
  const keys = [...groups.keys()].sort((a, b) => ((order.indexOf(a) + 1 || 9) - (order.indexOf(b) + 1 || 9)));
  return (
    <div className="field-page">
      <h1>我的上门</h1>
      {!rows.length && <Empty>现在没有派给你的上门</Empty>}
      {keys.map((k) => <section key={k} className="stack tight"><h2>{k}</h2>
        {groups.get(k)!.map((r) => (
          <article key={r.id} className="panel stack tight">
            <button type="button" className="job" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
              <span className="row spread"><b>{r.scheduledAt ? (k === '过期未到场' ? fmt(r.scheduledAt) : fmtClock(r.scheduledAt)) : '待定'} {r.siteName}</b><Sla state={r.slaState} due={r.slaDueAt} /></span>
              <span>{r.title}</span>
              <span className="row"><small>{[r.room, r.rack && `机柜 ${r.rack}`, r.uPosition && `${r.uPosition}U`].filter(Boolean).join('，')}</small>
                {r.highRisk && <span className="tag bad">高危操作</span>}{r.reviewRequired === false && <span className="tag ok">免审核</span>}{r.partsReady > 0 && <span className="tag ok">有 {r.partsReady} 项备件可取</span>}{r.partsWaiting > 0 && <span className="tag warn">备件未到</span>}{r.seq > 1 && <span className="tag">第 {r.seq} 次</span>}</span>
            </button>
            {open === r.id && <Job ticketId={r.ticketId} visitId={r.id} />}
          </article>))}</section>)}
    </div>
  );
}

function Job({ ticketId, visitId }: { ticketId: number; visitId: number }) {
  const { data: t, error, refetch } = useApi(`/tickets/${ticketId}`);
  const [dialog, setDialog] = useState<ReactNode>(null);
  if (!t) return <Loading error={error} retry={refetch} />;
  const v = t.visits.find((x: any) => x.id === visitId);
  const srLabel = t.vendorConfig?.srLabel || 'SR';
  const labelMap = new Map<string, string>((t.vendorConfig?.extraFields ?? []).map((f: any) => [f.key, f.label]));
  const extraEntries = t.extra && typeof t.extra === 'object'
    ? Object.entries(t.extra).filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
    : [];
  const close = () => setDialog(null);
  return (
    <div className="stack">
      <dl><Row k={srLabel}><span className="mono">{t.sr}</span></Row><Row k="设备 SN"><span className="mono">{t.deviceSn ?? '未填写'}</span></Row>
        {extraEntries.map(([k, val]) => <Row key={k} k={labelMap.get(k) ?? k}>{String(val)}</Row>)}
        {t.faultPosition && <Row k="故障部件">{t.faultPosition}</Row>}{t.siteAddress && <Row k="地址">{t.siteAddress}</Row>}{(t.contact || t.siteContact) && <Row k="联系人">{[t.contact, t.siteContact].filter(Boolean).join('；')}</Row>}
        {t.sopUrl && <Row k="SOP"><a href={t.sopUrl} target="_blank" rel="noreferrer noopener">打开操作手册</a></Row>}{t.description && <Row k="故障描述">{t.description}</Row>}</dl>
      {(t.parts.length > 0 || t.allowed.requestPart) && <Parts t={t} open={setDialog} close={close} />}
      {v && <Visit t={t} v={v} open={setDialog} close={close} />}
      <TicketContacts ticketId={t.id} />
      <div className="row"><Link className="btn" to={`/tickets/${t.id}`}>查看完整工单</Link><Button kind="quiet" onClick={() => refetch()}>刷新</Button></div>
      {dialog}
    </div>
  );
}
