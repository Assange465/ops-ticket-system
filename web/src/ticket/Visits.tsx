// 工单里的“上门”：一条线连着每一次，第几次、谁去的、查到什么、做了什么。新的在上面
// 线和圆点的样子参考 DawnUI 的配送进度（MIT，见 docs/third-party.md）
import type { ReactNode } from 'react';
import { useAction } from '../api.ts';
import { Badge, type BadgeTone } from '../components/ui/badge.tsx';
import { HoursDialog, Member } from '../Crew.tsx';
import { engineersOf, hours, isOn, planned, type CrewMember } from '../crewData.ts';
import { ArriveDialog, FinishDialog, TimesDialog, VisitDialog } from '../dialogs.tsx';
import { DEFAULT_VENDOR_CONFIG, ReasonDialog, type ExtraFieldDef, type VendorConfig } from '../form.tsx';
import { dayOf, fmt, fmtClock, inline, PART, siteTime, when } from '../format.ts';
import { cn } from '../lib/utils.ts';
import { Gallery } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { Button, ErrorNote } from '../ui.tsx';
import { VisitChecklist } from '../VisitChecklist.tsx';
import { Avatar } from '../visual.tsx';
import { WorkerOrderDialog } from '../WorkerOrder.tsx';
import { Missing, missingOf, Uploads } from './field.tsx';
import { shownItems } from './Next.tsx';
import type { Plan } from './tasks.ts';

type P = { t: any; plan: Plan; open: (d: ReactNode) => void; close: () => void };

/** 一行“叫什么：是什么”，标签那一列一样宽 */
export const Kv = ({ k, children, wide }: { k: string; children: ReactNode; wide?: boolean }) => (
  <div className="flex gap-item leading-6"><dt className={cn('shrink-0 text-muted-foreground', wide ? 'w-20' : 'w-14')}>{k}</dt><dd className="pre flex-1">{children}</dd></div>);

/** 上过几次、修好没有 */
export function wentText(visits: any[]): { text: string; bad: boolean } {
  const live = visits.filter((v) => v.status !== 'cancelled'), now = live.find((v) => v.status === 'in_progress'), went = live.filter((v) => v.status === 'finished');
  if (now) return { text: `第 ${now.seq} 次，正在现场`, bad: false };
  if (!went.length) return { text: '还没上门', bad: false };
  const fixed = went.at(-1)!.result === 'fixed';
  return { text: `上过 ${went.length} 次，${fixed ? '修好了' : '没修好'}`, bad: !fixed };
}

export function Visits({ card, ...p }: P & { card?: boolean }) {
  const { visits } = p.t, state = wentText(visits);
  const cur = visits.filter((v: any) => v.status !== 'cancelled').at(-1);
  const rows = [...visits].reverse();
  return (
    <section id="visit" tabIndex={-1} className={cn('outline-none', card && 'rounded-xl border bg-card p-box')}>
      <div className="flex min-h-6 flex-wrap items-baseline justify-between gap-x-field"><h2 className="text-sm">{card ? '上门经过' : '上门'}</h2><span className={cn('text-seq font-semibold', !state.bad && 'text-muted-foreground')}>{state.text}</span></div>
      {rows.length ? <ol className="mt-field">{rows.map((v: any, i: number) => <Visit key={v.id} v={v} now={v === cur} last={i === rows.length - 1} {...p} />)}</ol> : <p className="mt-tie text-muted-foreground">还没有约上门</p>}
    </section>
  );
}

const DOT = (v: any) => (v.status === 'finished' ? (v.result === 'fixed' ? 'border-success bg-success' : 'border-again bg-again') : v.status === 'in_progress' ? 'border-brand bg-brand' : v.status === 'planned' ? 'border-brand bg-canvas' : 'border-input bg-canvas');
function tagsOf(t: any, v: any): [BadgeTone, string][] {
  switch (v.status) {
    case 'cancelled': return [['outline', '已取消']];
    case 'in_progress': return [['track', '在现场']];
    case 'planned': return [!v.engineerId ? ['wait', '还没派人'] : !v.scheduledAt ? ['wait', '还没定时间'] : t.onsiteConfirmRequired ? (v.onsiteConfirmed ? ['track', '驻场已确认'] : ['wait', '驻场还没确认']) : ['track', '已安排']];
    default: return [v.reviewStatus === 'returned' ? ['soon', '已退回'] : v.reviewStatus === 'pending' ? ['track', '待审核'] : null, v.result === 'fixed' ? ['success', '修好了'] : v.result ? ['wait', '要再去一次'] : ['info', '已离场']].filter((x) => x !== null) as [BadgeTone, string][];
  }
}
function timeOf(v: any): string {
  if (v.status === 'planned' || !v.arrivedAt) return v.scheduledAt ? `约在${when(v.scheduledAt, true)}${v.plannedMinutes ? `，预计 ${planned(v.plannedMinutes)}` : ''}` : '';
  return `${when(v.arrivedAt)}${v.leftAt ? ` 到 ${dayOf(v.leftAt) === dayOf(v.arrivedAt) ? fmtClock(v.leftAt) : when(v.leftAt)}` : ' 到的'}`;
}
/** 备件没有记是哪一次用的：只上过一次门时才写进去，几次的看下面的“备件” */
function partsOf(t: any, v: any): string[] {
  const line = (p: any) => `${p.name}${p.qty > 1 ? ` × ${p.qty}` : ''}`;
  if (v.status === 'finished') {
    if (t.visits.filter((x: any) => x.status === 'finished').length !== 1) return [];
    return t.parts.filter((p: any) => ['used', 'unused'].includes(p.status)).map((p: any) => (p.status === 'unused' ? `${line(p)}，没用上${p.returnedAt ? '，已退回' : ''}` : [`换了 ${line(p)}`, p.sn && `新件 ${inline(p.sn)}`, p.badSn && `坏件 ${inline(p.badSn)}`].filter(Boolean).join('，')));
  }
  if (v.status === 'cancelled') return [];
  return t.parts.filter((p: any) => !['used', 'unused', 'cancelled'].includes(p.status)).map((p: any) => [line(p), PART[p.status], p.eta && p.status !== 'arrived' && p.status !== 'picked' && `预计${when(p.eta, true)} 到`, p.deliverTo === 'site' && '直接送机房'].filter(Boolean).join('，'));
}

/** 一次上门。已经写在“现在要做”里的按钮和内容这里不重复；替工程师登记的按钮留在这里。以前的那几次，清单和更正收在“更多”里 */
function Visit({ t, v, now, last, plan, open, close }: P & { v: any; now: boolean; last: boolean }) {
  const s = useSession();
  const arrive = useAction('已登记到场');
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const defs: ExtraFieldDef[] = vendor.extraFields.filter((f) => f.stage === 'finish' && f.active !== false);
  const labels = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const has = (...roles: string[]) => s.user.roles.some((r) => roles.includes(r));
  const mine = isOn(v, s.user.id);
  const crew = v.crew as CrewMember[], went = engineersOf(v), support = crew.filter((c) => c.role === 'support');
  const field = t.allowed.field && (mine || has('admin', 'tam', 'l2'));
  const reviewing = shownItems(plan).some((i) => i.kind === 'review' && i.visitId === v.id); // 处理过程、照片和检查项都在“现在要做”里
  const above = plan.field?.visit.id === v.id;
  const moving = shownItems(plan).some((i) => i.visitId === v.id && ['dispatch', 'confirm_onsite', 'part_late', 'not_arrived'].includes(i.kind));
  const photos = t.attachments.filter((a: any) => a.visitId === v.id);
  const redo = v.status === 'finished' && v.reviewStatus === 'returned';
  const missing = field && !above && (v.status === 'in_progress' || redo) ? missingOf(t, v) : [];
  const extra = Object.entries(v.extra ?? {}).filter(([, x]) => x !== null && x !== undefined && String(x) !== '');
  const free = !vendor.reviewRequired && v.reviewStatus === 'approved' && v.reviewNote === '按厂商设置免审核';
  const finish = () => open(<FinishDialog t={t} visit={v} onClose={close} />);
  const parts = partsOf(t, v);
  const note = [
    siteTime(v.arrivedAt ?? v.scheduledAt, t.siteTimezone), went.length === 1 && went[0]!.minutes !== null && `工时 ${hours(went[0]!.minutes)}`,
    free ? '免审核通过' : v.reviewStatus === 'approved' ? `${v.reviewedByName ?? ''}审核通过${v.reviewNote ? `：${v.reviewNote}` : ''}` : v.reviewStatus === 'pending' && '等审核',
  ].filter(Boolean).join('，');

  // 电话、几个人一起去、工人这些，正在做的这次直接看得到
  const more = [
    (went.length > 1 || went.some((c) => c.phone)) && <Kv key="crew" k={went.length > 1 ? '工程师' : '电话'}>{went.map((c) => (went.length > 1 ? <Member key={c.userId} c={c} role /> : <a key={c.userId} className="ml-0" href={`tel:${c.phone}`}>{c.phone}</a>))}</Kv>,
    support.length > 0 && <Kv key="support" k="支持">{support.map((c) => <Member key={c.userId} c={{ ...c, phone: null }} />)}</Kv>,
    v.externalPeople && <Kv key="ext" k="外部人">{v.externalPeople}</Kv>,
    v.workerCount > 0 && <Kv key="workers" k="工人">{v.workerCount} 人{v.workerNote && `，${v.workerNote}`}</Kv>,
    v.arrivedAt && v.scheduledAt && <Kv key="at" k="预约">{fmt(v.scheduledAt)}{v.plannedMinutes && `，预计 ${planned(v.plannedMinutes)}`}</Kv>,
  ].filter(Boolean);
  const buttons = [
    field && !above && v.status === 'planned' && v.engineerId && <Button key="here" size="sm" busy={arrive.busy} onClick={() => arrive.run('POST', `/tickets/${t.id}/visits/${v.id}/arrive`, {})}>{mine ? '我到了' : '代为登记到场'}</Button>,
    field && v.status === 'planned' && v.engineerId && <Button key="late" size="sm" onClick={() => open(<ArriveDialog t={t} visit={v} onClose={close} />)}>补登到场</Button>,
    field && !above && v.status === 'in_progress' && <Button key="done" size="sm" onClick={finish}>{mine ? '离场并提交结果' : '代为提交结果'}</Button>,
    field && !above && redo && <Button key="redo" size="sm" onClick={finish}>{mine ? '补充后重新提交' : '代为补充'}</Button>,
    field && !above && (v.status === 'in_progress' || redo || v.reviewStatus === 'pending') && <Uploads key="up" size="sm" t={t} v={v} />,
    t.allowed.schedule && v.status === 'planned' && !moving && <Button key="move" size="sm" onClick={() => open(<VisitDialog t={t} visit={v} onClose={close} />)}>改约或改派</Button>,
    t.allowed.schedule && v.status === 'planned' && v.workerCount > 0 && <Button key="order" size="sm" onClick={() => open(<WorkerOrderDialog t={t} visit={v} onClose={close} />)}>工人预约单</Button>,
    v.arrivedAt && !t.closedAt && !t.cancelledAt && ((mine && v.reviewStatus !== 'approved') || has('admin', 'tam', 'l2')) && <Button key="times" size="sm" kind="quiet" onClick={() => open(<TimesDialog t={t} visit={v} onClose={close} />)}>更正时间</Button>,
    v.status === 'finished' && crew.length > 0 && !t.cancelledAt && has('admin', 'tam') && <Button key="hours" size="sm" kind="quiet" onClick={() => open(<HoursDialog t={t} visit={v} onClose={close} />)}>更正工时</Button>,
    t.allowed.schedule && v.status === 'planned' && <Button key="cancel" size="sm" kind="danger" onClick={() => open(<ReasonDialog title={`取消第 ${v.seq} 次上门`} submit="取消这次上门" danger url={`/tickets/${t.id}/visits/${v.id}/cancel`} done="已取消，工程师会收到通知" onClose={close} />)}>取消上门</Button>,
  ].filter(Boolean);
  const list = v.status !== 'cancelled' && (v.engineerId || v.arrivedAt) && <VisitChecklist ticketId={t.id} visitId={v.id} status={v.status} />;
  const acts = buttons.length > 0 && <div className="flex flex-wrap items-start gap-item">{buttons}</div>;
  return (
    <li className="relative pl-group">
      {!last && <span aria-hidden className="absolute top-1.5 -bottom-1.5 left-[5px] w-0.5 bg-border" />}
      <span aria-hidden className={cn('absolute top-1.5 left-0 size-3 rounded-full border-2', DOT(v))} />
      <div className={cn('flex flex-col gap-item', !last && 'pb-panel', v.status === 'cancelled' && 'text-muted-foreground')}>
        <div className="flex flex-wrap items-center gap-x-item gap-y-tie"><h3 className="text-seq">第 {v.seq} 次</h3>
          <span className="font-semibold">{went.length ? went.map((c, i) => <span key={c.userId} className="whitespace-nowrap">{i > 0 && '、'}<Avatar name={c.name} id={c.userId} className="mr-item" />{c.name}</span>) : '还没派人'}</span>
          <span className="text-muted-foreground max-md:order-last max-md:w-full">{timeOf(v)}</span>
          <span className="ml-auto flex gap-tie">{tagsOf(t, v).map(([tone, text]) => <Badge key={text} variant={tone} className="leading-6">{text}</Badge>)}</span></div>
        <dl className="flex flex-col gap-tie empty:hidden">
          {!reviewing && v.findings && <Kv k="查到">{v.findings}</Kv>}
          {!reviewing && v.actionTaken && <Kv k="做了">{v.actionTaken}</Kv>}
          {parts.length > 0 && <Kv k="备件">{parts.map((x, i) => <span key={i} className="block">{x}</span>)}</Kv>}
          {!reviewing && v.nextPlan && <Kv k="下一步">{v.nextPlan}</Kv>}
          {v.reason && <Kv k="为什么去">{v.reason}</Kv>}
          {v.cancelReason && <Kv k="取消原因">{v.cancelReason}</Kv>}
          {!reviewing && v.checklistNote && <Kv k="清单没做完">{v.checklistNote}</Kv>}
          {redo && v.reviewNote && <Kv k="退回原因">{v.reviewNote}{v.reviewedByName && `（${v.reviewedByName}）`}</Kv>}
          {extra.map(([k, x]) => <Kv key={k} k={labels.get(k) ?? k}>{String(x)}{!defs.some((f) => f.key === k) && <small>（已停用字段）</small>}</Kv>)}
          {now && more}
        </dl>
        {photos.length > 0 && !reviewing && <Gallery items={photos} />}
        {note && <p className="text-xs leading-5 text-muted-foreground">{note}</p>}
        <Missing t={t} items={missing} />
        <ErrorNote error={arrive.error} />
        {now ? <>{list}{acts}</> : v.status !== 'cancelled' && (
          <details className="text-muted-foreground"><summary className="w-fit text-xs">电话、清单和更正</summary><div className="mt-item flex flex-col gap-item text-foreground"><dl className="flex flex-col gap-tie">{more}</dl>{list}{acts}</div></details>)}
      </div>
    </li>
  );
}
