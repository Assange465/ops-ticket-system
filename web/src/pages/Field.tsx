import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useApi } from '../api.ts';
import { ManualTodos } from '../ManualTodos.tsx';
import { Member } from '../Crew.tsx';
import { CREW_ROLE, planned, type CrewMember } from '../crewData.ts';
import { ArriveDialog, PartDialog, TimesDialog } from '../dialogs.tsx';
import { dayOf, fmt, fmtClock, groupBy, inline, PART, siteTime, weekday } from '../format.ts';
import { Gallery } from '../Photos.tsx';
import { hasSop, SopLinks } from '../Sop.tsx';
import { useSession } from '../session.tsx';
import { Missing, pickIds, stepText, usePick, useStep } from '../ticket/field.tsx';
import { More } from '../ticket/More.tsx';
import { takeable } from '../ticket/tasks.ts';
import { btn, Button, Empty, ErrorNote, Loading, Sla, slaUrgency } from '../ui.tsx';
import { AccessFor } from '../AccessFor.tsx';
import { VendorAnalysis } from '../VendorAnalysis.tsx';
import { VisitChecklist } from '../VisitChecklist.tsx';
import { TicketContacts } from '../TicketContacts.tsx';
import { Contact, Copy, place, Row } from './Ticket.tsx';

/** 日期按机房当地算，去美国的上门不会排错日子 */
function groupOf(r: any): string {
  if (r.reviewStatus === 'returned') return '退回补充';
  if (r.status === 'in_progress') return '正在现场';
  if (!r.scheduledAt) return '未定时间';
  const [day, now] = [dayOf(r.scheduledAt, r.siteTimezone), dayOf(new Date(), r.siteTimezone)];
  return day < now ? '过期未到场' : day === now ? '今天' : day;
}
const ORDER = ['正在现场', '退回补充', '过期未到场', '今天'];
const rank = (k: string) => { const i = ORDER.indexOf(k); return i >= 0 ? `0${i}` : k === '未定时间' ? '9' : `1${k}`; };
/** 没有展开时也看得到下一步 */
const nextOf = (r: any) => r.reviewStatus === 'returned' ? '补充后重新提交' : r.status === 'in_progress' ? '离场前提交结果' : !r.scheduledAt ? '等 TAM 定时间' : r.partsReady ? '先取备件，再去机房' : r.partsWaiting ? '备件还没到，先等通知' : '到机房后点“我到了”';

/** 一线的首页：按天列出自己的上门，展开就能取件、到场、传照片、离场 */
export function Field() {
  const s = useSession();
  const { data, error, refetch } = useApi('/my-visits', { keep: true });
  const [open, setOpen] = useState<number | null>(null);
  if (!data) return <Loading error={error} retry={refetch} />;
  const rows = data.rows as any[];
  const groups = groupBy(rows, groupOf);
  const keys = [...groups.keys()].sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  return (
    <div className="sheet field-page">
      <h1 className="sr-only">我的上门</h1>
      {s.user.roles.every((r) => r === 'l1') && <div className="border-b p-cell"><ManualTodos /></div>}
      {!rows.length && <Empty>现在没有派给你的上门</Empty>}
      {keys.map((k) => <section key={k} className="day"><h2>{/^\d/.test(k) ? `${k.slice(5)} ${weekday(k)}` : k}</h2>
        {groups.get(k)!.map((r) => <Card key={r.id} r={r} day={/^\d|今天/.test(k)} open={open === r.id} toggle={() => setOpen(open === r.id ? null : r.id)} />)}</section>)}
    </div>
  );
}

function Card({ r, day, open, toggle }: { r: any; day: boolean; open: boolean; toggle: () => void }) {
  const away = siteTime(r.scheduledAt, r.siteTimezone);
  const at = !r.scheduledAt ? '待定' : `${away ? '当地 ' : ''}${day ? fmtClock(r.scheduledAt, r.siteTimezone) : fmt(r.scheduledAt, r.siteTimezone)}`;
  return (
    <article className={`job-card ${slaUrgency(r)}`}>
      <button type="button" className="job" aria-expanded={open} onClick={toggle}>
        <span className="row spread"><b>{at} {r.siteName}</b><Sla state={r.slaState} due={r.slaDueAt} /></span>
        <span className="row spread"><span>{r.summary}{r.highRisk && <b>，高危操作</b>}{r.seq > 1 && `，第 ${r.seq} 次`}{r.reviewRequired === false && '，免审核'}</span><span className="fold" aria-hidden>{open ? '▴' : '▾'}</span></span>
        {away && <small>系统时间 {dayOf(r.scheduledAt) === dayOf(r.scheduledAt, r.siteTimezone) ? fmtClock(r.scheduledAt) : fmt(r.scheduledAt)}</small>}
        {!open && <small>{place(r) && `${place(r)}。`}<span className="next-hint">{nextOf(r)}</span></small>}
      </button>
      {open && <Job ticketId={r.ticketId} visitId={r.id} />}
    </article>
  );
}

function Job({ ticketId, visitId }: { ticketId: number; visitId: number }) {
  const { data: t, error, refetch } = useApi(`/tickets/${ticketId}`);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const v = t?.visits.find((x: any) => x.id === visitId);
  if (!t || !v) return <Loading error={error} retry={refetch} />;
  return <><Steps t={t} v={v} open={setDialog} close={() => setDialog(null)} refresh={() => void refetch()} />{dialog}</>;
}

/** 顺序就是去现场的顺序：在哪、找谁、出发前清单、备件；其他的收起来。现在该点的按钮一直在屏幕下边 */
function Steps({ t, v, open, close, refresh }: { t: any; v: any; open: (d: ReactNode) => void; close: () => void; refresh: () => void }) {
  const step = useStep(t, v, open, close);
  const pick = usePick(t, open, close);
  const photos = t.attachments.filter((a: any) => a.visitId === v.id);
  const labels = new Map<string, string>((t.vendorConfig?.extraFields ?? []).map((f: any) => [f.key, f.label]));
  const extra = Object.entries(t.extra ?? {}).filter(([, x]) => x !== null && x !== undefined && String(x) !== '');
  const shown = step.step ? pickIds(t, step.step) : [];
  const can = takeable(t).map((p) => p.id);
  const parts = t.parts.filter((p: any) => p.status !== 'cancelled');
  const me = useSession().user.id;
  const mates = (v.crew as CrewMember[]).filter((c) => c.userId !== me);
  const box = useRef<HTMLDivElement>(null);
  // 点的是靠下的一张时往上移，展开后能看到内容。点了“我到了”会换到“正在现场”那一组，也跟着移过去
  useEffect(() => {
    const card = box.current?.closest('.job-card');
    const top = card?.getBoundingClientRect().top ?? 0;
    if (top < 0 || top > window.innerHeight / 3) card?.scrollIntoView({ block: 'start' });
  }, []);
  return (
    <>
      <div ref={box} className="stack">
        <dl><Row k="位置"><b>{place(t) || '未填写'}</b>{t.faultPosition && `，${t.faultPosition}`}</Row><Row k="设备 SN"><Copy v={t.deviceSn} /></Row>
          {t.siteAddress && <Row k="地址"><Copy v={t.siteAddress} words /></Row>}
          {(t.contact || t.siteContact) && <Row k="联系人"><Contact text={[t.contact, t.siteContact].filter(Boolean).join('；')} /></Row>}
          {(mates.length > 0 || v.externalPeople) && <Row k="同行的人">{mates.map((c) => <span key={c.userId} className="member"><Member c={{ ...c, minutes: null }} /><small> {CREW_ROLE[c.role]}</small></span>)}{v.externalPeople}</Row>}
          {v.plannedMinutes && <Row k="预计工时">{planned(v.plannedMinutes)}</Row>}</dl>
        <AccessFor ticketId={t.id} brief />
        <VisitChecklist ticketId={t.id} visitId={v.id} status={v.status} />
        {parts.length > 0 && <ul className="lines">{parts.map((p: any) => (
          <li key={p.id}><div>{p.name}{p.qty > 1 && ` × ${p.qty}`} <span className="mono">{p.pn}</span>{p.sn && <div><small>SN <span className="mono">{inline(p.sn)}</span></small></div>}{p.deliverTo === 'site' && !['used', 'unused', 'picked'].includes(p.status) && <div><small>直接送机房{p.eta && `，预计 ${fmt(p.eta)}`}</small></div>}</div>
            <div className="row"><span className={`tag ${p.status === 'arrived' ? 'ok' : ['requested', 'in_transit', 'shortage'].includes(p.status) ? 'warn' : ''}`}>{p.status === 'arrived' ? '可以取' : PART[p.status]}</span>
              {can.includes(p.id) && !shown.includes(p.id) && <Button busy={pick.busy} onClick={() => pick.take(p)}>取件</Button>}</div></li>))}</ul>}
        {photos.length > 0 && <Gallery items={photos} />}
        {hasSop(t) && <dl><Row k="SOP"><SopLinks t={t} /></Row></dl>}
        <Missing t={t} items={step.missing} />
        {v.status === 'in_progress' && <VendorAnalysis t={t} />}
        <details><summary>{['单号', '负责人', t.description && '故障描述'].filter(Boolean).join('、')}</summary>
          <dl><Row k={t.srLabel}><Copy v={t.sr} /></Row>{t.customerNo && <Row k="客户单号"><Copy v={t.customerNo} /></Row>}
            <Row k="TAM">{t.tamName ?? '未指定'}</Row>{t.l2Name && <Row k="二线">{t.l2Name}</Row>}
            {t.deviceModel && <Row k="型号">{t.deviceModel}</Row>}
            {extra.map(([k, x]) => <Row key={k} k={labels.get(k) ?? k}>{String(x)}</Row>)}{t.description && <Row k="故障描述">{t.description}</Row>}</dl>
          <TicketContacts ticketId={t.id} /></details>
      </div>
      <div className="job-bar">
        {step.step && <p className="next-hint">下一步：{stepText(t, v, step.step, true)}</p>}
        <ErrorNote error={step.error ?? pick.error} />
        <div className="job-main">{step.main}</div>
        <div className="row">{step.side}
          <More up>
            {v.status === 'planned' && v.engineerId && <Button onClick={() => open(<ArriveDialog t={t} visit={v} onClose={close} />)}>补登到场</Button>}
            {v.arrivedAt && v.reviewStatus !== 'approved' && <Button onClick={() => open(<TimesDialog t={t} visit={v} onClose={close} />)}>更正时间</Button>}
            {t.allowed.requestPart && <Button onClick={() => open(<PartDialog t={t} onClose={close} />)}>申请备件</Button>}
            <Link className={btn()} to={`/tickets/${t.id}`}>查看完整工单</Link><Button onClick={refresh}>刷新</Button>
          </More></div>
      </div>
    </>
  );
}
