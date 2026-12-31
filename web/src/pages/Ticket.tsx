import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { HoursDialog, Member } from '../Crew.tsx';
import { crewNames, engineersOf, isOn, planned, type CrewMember } from '../crewData.ts';
import { ArriveDialog, BadToDialog, CopyButton, EditDialog, FIELD, FinishDialog, HandleDialog, PartDialog, pickupText, ReturnDialog, SlaDialog, StuckDialog, TimesDialog, VisitDialog } from '../dialogs.tsx';
import { DEFAULT_VENDOR_CONFIG, Form, ReasonDialog, timeOr, useFields, type ExtraFieldDef, type VendorConfig } from '../form.tsx';
import { BAD, byWhom, fmt, goodState, inline, PART, siteTime, STATUS } from '../format.ts';
import { LeaveGuard } from '../LeaveGuard.tsx';
import { Gallery, Upload } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { StatusInfo } from '../StatusBar.tsx';
import { hasSop, SopLinks, SopUpload } from '../Sop.tsx';
import { BatchBar, useBatch } from '../ticket/Batch.tsx';
import { Missing, missingOf, pickIds, Uploads, usePick } from '../ticket/field.tsx';
import { More } from '../ticket/More.tsx';
import { Next, shownItems } from '../ticket/Next.tsx';
import { splitPhones } from '../ticket/phones.ts';
import { Progress } from '../ticket/Progress.tsx';
import { planOf, type Plan } from '../ticket/tasks.ts';
import { usePhone } from '../ticket/usePhone.ts';
import { VendorAnalysis } from '../VendorAnalysis.tsx';
import { WorkerOrderDialog } from '../WorkerOrder.tsx';
import { VisitChecklist } from '../VisitChecklist.tsx';
import { MessageDialog } from '../MessageDialog.tsx';
import { AccessFor } from '../AccessFor.tsx';
import { TicketContacts } from '../TicketContacts.tsx';
import { TicketTodos } from '../ManualTodos.tsx';
import { KnowledgeFor } from '../KnowledgeFor.tsx';
import { Button, Dialog, ErrorNote, Input, Loading, Sla, toast } from '../ui.tsx';
import { copyText } from '../copy.ts';

type Open = (d: ReactNode) => void;
const RESULT: Record<string, string> = { fixed: '已修好', revisit: '需要再次上门' };
const REVIEW: Record<string, [string, string]> = { pending: ['待审核', 'info'], approved: ['审核通过', 'ok'], returned: ['已退回', 'bad'] };
const VISIT: Record<string, string> = { planned: '已安排', in_progress: '在现场', finished: '已离场', cancelled: '已取消' };

export function Ticket() {
  const id = Number(useParams().id);
  // 换一张工单时全部重新开始，没有保存的处理记录不会带到另一张
  return <LeaveGuard key={id} fields={['comment', 'edit']} always><Page id={id} /></LeaveGuard>;
}

/** 各部分的位置见 docs/usage-logic.md。o1、o2……是手机上只有一列时的顺序 */
function Page({ id }: { id: number }) {
  const s = useSession();
  const { data: t, error, refetch } = useApi(`/tickets/${id}`);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const nav = useBatch(id);
  const phone = usePhone();
  if (!t) return <div className="sheet"><BatchBar id={id} nav={nav} /><Loading error={error} retry={refetch} /></div>;
  const close = () => setDialog(null);
  const plan = planOf(t, s.user);
  const p = { t, plan, open: setDialog, close };
  const cur = t.visits.filter((v: any) => v.status !== 'cancelled').at(-1);
  const old = t.visits.filter((v: any) => v !== cur);
  return (
    <div className="sheet ticket">
      <BatchBar id={id} nav={nav} />
      <Head {...p} />
      <Next {...p} nav={nav} />
      <div className="cols flow">
        <div className="stack">
          <section id="visit" tabIndex={-1} className="panel o2">{cur ? <Visit v={cur} {...p} /> : <p><b>上门</b> <span className="dim">还没有安排</span></p>}</section>
          <Parts {...p} />
          <div id="analysis" tabIndex={-1} className="o5"><VendorAnalysis t={t} /></div>
          <div className="o6"><Closures {...p} /></div>
          <div className="o7"><Progress t={t} folded={phone} /></div>
          {old.length > 0 && <details className="panel o8"><summary><b>以前的上门</b>（{old.length}）</summary><div className="stack">{[...old].reverse().map((v: any) => <Visit key={v.id} v={v} {...p} />)}</div></details>}
          <Files t={t} />
          <History t={t} />
        </div>
        <div className="stack">
          <Device t={t} />
          <div className="o4"><TicketContacts ticketId={t.id} /></div>
          <div className="o5"><AccessFor ticketId={t.id} /></div>
          <div className="o5"><TicketTodos t={t} /></div>
          <div className="o5"><KnowledgeFor ticketId={t.id} /></div>
          <Info t={t} open={setDialog} close={close} phone={phone} />
        </div>
      </div>
      <StatusInfo><span className="num">{t.sr}</span><span>{STATUS[t.status]}</span>{t.slaDueAt && <span>截止 {fmt(t.slaDueAt)}</span>}<Sla state={t.slaState} due={t.slaDueAt} /></StatusInfo>
      {dialog}
    </div>
  );
}
type P = { t: any; open: Open; close: () => void };
type Q = P & { plan: Plan };

function Head({ t, plan, open, close }: Q) {
  const s = useSession();
  // 危险的放在最后
  const menu = [
    <Button key="message" onClick={() => open(<MessageDialog ticketId={t.id} onClose={close} />)}>复制对外消息</Button>,
    s.can.create && <Link key="copy" className="btn" to={`/tickets/new?from=${t.id}`}>照这张再建一张</Link>,
    t.allowed.stuck && !t.stuck && <Button key="stuck" onClick={() => open(<StuckDialog t={t} onClose={close} />)}>卡单或转单</Button>,
    t.allowed.reopen && <Button key="reopen" onClick={() => open(<ReasonDialog title="重新打开工单" submit="重新打开" url={`/tickets/${t.id}/reopen`} done="已重新打开" onClose={close}><p>已登记的上门、备件和审核都会保留。</p></ReasonDialog>)}>重新打开</Button>,
    t.allowed.cancel && <Button key="cancel" kind="danger" onClick={() => open(<ReasonDialog title="取消工单" submit="取消工单" danger url={`/tickets/${t.id}/cancel`} done="工单已取消" onClose={close}><p>取消后不能恢复，已安排的上门会一起取消。</p></ReasonDialog>)}>取消工单</Button>,
  ].filter(Boolean);
  return (
    <header className="ticket-head">
      <div className="head keep"><h1>{t.summary}</h1>
        <div className="row">
          {t.allowed.edit && <Button onClick={() => open(<EditDialog t={t} onClose={close} />)}>编辑</Button>}
          <More>{menu}</More>
        </div></div>
      <div className="facts"><b>{STATUS[t.status]}</b><Sla state={t.slaState} due={t.slaDueAt} />{t.highRisk && <b>高危操作</b>}<span className="num">{t.srLabel ?? 'SR'} {t.sr}</span><span className="num">工单号 {t.number}</span></div>
      <ol className="steps">{t.steps.map((s: any) => <li key={s.key} className={s.state} aria-current={s.state === 'current' ? 'step' : undefined}>{s.state === 'done' && <span aria-hidden>✓ </span>}{s.label}{s.state === 'skipped' && <small>（不需要）</small>}</li>)}</ol>
      {t.stuck && <div className="note warn"><span><b>{t.stuck === 'stuck' ? '卡单' : '已转单'}</b>：{t.stuckReason}。{t.followUpName}跟进，下次 {fmt(t.nextFollowUpAt)}</span>
        {t.allowed.stuck && !plan.todo.some((i) => i.kind === 'follow_up') && <span className="row"><Button onClick={() => open(<StuckDialog t={t} onClose={close} />)}>更新</Button><Unstick t={t} /></span>}</div>}
      {t.cancelledAt && <div className="note bad">{fmt(t.cancelledAt)} 取消：{t.cancelReason}</div>}
    </header>
  );
}
function Unstick({ t }: { t: any }) {
  const a = useAction('已解除');
  return <Button busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/stuck`, { stuck: null })}>解除</Button>;
}

/** 一次上门。已经写在“下一步”里的按钮和内容这里不重复；替工程师登记的按钮留在这里 */
function Visit({ t, v, plan, open, close }: Q & { v: any }) {
  const s = useSession();
  const arrive = useAction('已登记到场');
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const finishDefs: ExtraFieldDef[] = vendor.extraFields.filter((f) => f.stage === 'finish' && f.active !== false);
  const finishLabelMap = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const mine = isOn(v, s.user.id);
  const crew = v.crew as CrewMember[];
  const went = engineersOf(v);
  const support = crew.filter((c) => c.role === 'support');
  const field = t.allowed.field && (mine || s.user.roles.some((r) => ['admin', 'tam', 'l2'].includes(r)));
  const reviewing = shownItems(plan).some((i) => i.kind === 'review' && i.visitId === v.id); // 处理过程、照片和检查项都在“下一步”里
  const above = plan.field?.visit.id === v.id;
  const moving = shownItems(plan).some((i) => i.visitId === v.id && ['dispatch', 'confirm_onsite', 'part_late', 'not_arrived'].includes(i.kind));
  const photos = t.attachments.filter((a: any) => a.visitId === v.id);
  const redo = v.status === 'finished' && v.reviewStatus === 'returned';
  const missing = field && !above && (v.status === 'in_progress' || redo) ? missingOf(t, v) : [];
  const finishEntries = v.extra && typeof v.extra === 'object'
    ? Object.entries(v.extra).filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
    : [];
  const finish = () => open(<FinishDialog t={t} visit={v} onClose={close} />);
  return (
    <article className={`visit ${v.status}`}>
      <div className="row spread"><h3>第 {v.seq} 次上门</h3><span className="row"><span className="tag">{VISIT[v.status]}</span>{!vendor.reviewRequired && v.reviewStatus === 'approved' && v.reviewNote === '按厂商设置免审核' && <span className="tag ok">免审核通过</span>}{v.reviewStatus && !( !vendor.reviewRequired && v.reviewStatus === 'approved' && v.reviewNote === '按厂商设置免审核' ) && <span className={`tag ${REVIEW[v.reviewStatus]![1]}`}>{REVIEW[v.reviewStatus]![0]}</span>}</span></div>
      <dl>
        <Row k="预约">{v.scheduledAt ? fmt(v.scheduledAt) : '未定时间'}{siteTime(v.scheduledAt, t.siteTimezone) && `，${siteTime(v.scheduledAt, t.siteTimezone)}`}{v.plannedMinutes && `，预计 ${planned(v.plannedMinutes)}`}</Row>
        <Row k="工程师">{went.length ? went.map((c) => <Member key={c.userId} c={c} role={went.length > 1} />) : '未派人'}</Row>
        {support.length > 0 && <Row k="现场支持">{support.map((c) => <Member key={c.userId} c={{ ...c, phone: null }} />)}</Row>}{v.externalPeople && <Row k="外部人员">{v.externalPeople}</Row>}
        {t.onsiteConfirmRequired && v.status === 'planned' && <Row k="驻场">{v.onsiteConfirmed ? '已确认' : '未确认'}</Row>}
        {v.workerCount > 0 && <Row k="工人">{v.workerCount} 人{v.workerNote && `，${v.workerNote}`}</Row>}
        {v.reason && <Row k="上门原因">{v.reason}</Row>}{v.cancelReason && <Row k="取消原因">{v.cancelReason}</Row>}
        {v.arrivedAt && <Row k="到场">{fmt(v.arrivedAt)}</Row>}{v.leftAt && <Row k="离场">{fmt(v.leftAt)}</Row>}
        {v.result && <Row k="结果">{RESULT[v.result]}</Row>}
        {!reviewing && <>{v.findings && <Row k="故障情况">{v.findings}</Row>}{v.actionTaken && <Row k="处理过程">{v.actionTaken}</Row>}{v.nextPlan && <Row k="下步计划">{v.nextPlan}</Row>}{v.checklistNote && <Row k="清单没做完">{v.checklistNote}</Row>}</>}
        {finishEntries.map(([k, val]) => {
          const isLegacy = !finishDefs.some((f) => f.key === k);
          return <Row key={k} k={finishLabelMap.get(k) ?? k}>{String(val)}{isLegacy && <small className="dim">（已停用字段）</small>}</Row>;
        })}
        {v.reviewNote && <Row k="审核意见">{v.reviewNote}{v.reviewedByName && `（${v.reviewedByName}）`}</Row>}
      </dl>
      {v.status !== 'cancelled' && (v.engineerId || v.arrivedAt) && <VisitChecklist ticketId={t.id} visitId={v.id} status={v.status} />}
      {photos.length > 0 && !reviewing && <Gallery items={photos} />}
      <Missing t={t} items={missing} />
      <ErrorNote error={arrive.error} />
      <div className="row">
        {field && !above && v.status === 'planned' && v.engineerId && <Button busy={arrive.busy} onClick={() => arrive.run('POST', `/tickets/${t.id}/visits/${v.id}/arrive`, {})}>{mine ? '我到了' : '代为登记到场'}</Button>}
        {field && v.status === 'planned' && v.engineerId && <Button onClick={() => open(<ArriveDialog t={t} visit={v} onClose={close} />)}>补登到场</Button>}
        {field && !above && v.status === 'in_progress' && <Button onClick={finish}>{mine ? '离场并提交结果' : '代为提交结果'}</Button>}
        {field && !above && redo && <Button onClick={finish}>{mine ? '补充后重新提交' : '代为补充'}</Button>}
        {field && !above && (v.status === 'in_progress' || redo || v.reviewStatus === 'pending') && <Uploads t={t} v={v} />}
        {v.arrivedAt && !t.closedAt && !t.cancelledAt && ((mine && v.reviewStatus !== 'approved') || s.user.roles.some((r) => ['admin', 'tam', 'l2'].includes(r))) && <Button kind="quiet" onClick={() => open(<TimesDialog t={t} visit={v} onClose={close} />)}>更正时间</Button>}
        {v.status === 'finished' && crew.length > 0 && !t.cancelledAt && s.user.roles.some((r) => ['admin', 'tam'].includes(r)) && <Button kind="quiet" onClick={() => open(<HoursDialog t={t} visit={v} onClose={close} />)}>更正工时</Button>}
        {t.allowed.schedule && v.status === 'planned' && <>{!moving && <Button onClick={() => open(<VisitDialog t={t} visit={v} onClose={close} />)}>改约或改派</Button>}
          {v.workerCount > 0 && <Button onClick={() => open(<WorkerOrderDialog t={t} visit={v} onClose={close} />)}>工人预约单</Button>}
          <Button kind="danger" onClick={() => open(<ReasonDialog title={`取消第 ${v.seq} 次上门`} submit="取消这次上门" danger url={`/tickets/${t.id}/visits/${v.id}/cancel`} done="已取消，工程师会收到通知" onClose={close} />)}>取消上门</Button></>}
      </div>
    </article>
  );
}
export const Row = ({ k, children }: { k: string; children: ReactNode }) => <><dt>{k}</dt><dd className="pre">{children}</dd></>;

export function Parts({ t, plan, open, close }: Q) {
  const s = useSession();
  const pick = usePick(t, open, close);
  const live = !t.closedAt && !t.cancelledAt;
  // “下一步”里已经有按钮的，这里不再重复
  const picks = plan.field ? pickIds(t, plan.field.step) : [];
  const above = shownItems(plan).map((i) => i.key);
  const ask = t.allowed.requestPart && <Button onClick={() => open(<PartDialog t={t} onClose={close} />)}>申请备件</Button>;
  if (!t.parts.length) return <section className="panel row spread o3"><p><b>备件</b> <span className="dim">没有</span></p>{ask}</section>;
  return (
    <section className="panel o3"><header><h2>备件</h2>{ask}</header>
      <ErrorNote error={pick.error} />
      <ul className="lines">{t.parts.map((p: any) => {
        const good = goodState(p);
        const waiting = ['requested', 'shortage', 'in_transit'].includes(p.status);
        return (
        <li key={p.id}><div><b>{p.name}</b> {p.pn && <span className="mono">{p.pn}</span>}{p.qty > 1 && ` × ${p.qty}`} <span className={`tag ${p.status === 'shortage' ? 'bad' : ['requested', 'in_transit'].includes(p.status) ? 'warn' : p.status === 'arrived' ? 'ok' : ''}`}>{PART[p.status]}</span>
          {p.badStatus && <span className={`tag ${BAD[p.badStatus]![1]}`}>{BAD[p.badStatus]![0]}</span>}{good && <span className={`tag ${good[1]}`}>{good[0]}</span>}
          {waiting && p.eta && Date.parse(p.eta) < Date.now() && <span className="tag bad">过了预计到货时间</span>}
          <div><small>{[p.deliverTo === 'site' && !['used', 'unused', 'cancelled'].includes(p.status) && '直接送机房', p.eta && waiting && `预计 ${fmt(p.eta)}`, p.warehouse, p.rmaNo && `RMA ${p.rmaNo}`, p.sn && `新件 SN ${inline(p.sn)}`, p.badSn && `坏件 SN ${inline(p.badSn)}`,
            p.pickedByName && `${p.pickedByName} ${fmt(p.pickedAt)} 取走`, p.handoverTo && `${fmt(p.handoverAt)} 交给 ${p.handoverTo}`, p.handoverNote, p.badToReason, p.batchNumber && `返还批次 ${p.batchNumber}`, p.note, p.returnNote].filter(Boolean).join('，')}</small></div></div>
          <div className="row">
            {live && t.allowed.pickPart && !picks.includes(p.id) && (p.status === 'arrived' || (p.status === 'in_transit' && p.deliverTo === 'site')) && <Button busy={pick.busy} onClick={() => pick.take(p)}>{s.can.handlePart ? '登记取走' : '取件'}</Button>}
            {live && t.allowed.handlePart && !above.includes(`part_handle:${p.id}`) && (waiting || p.status === 'arrived') && <Button onClick={() => open(<HandleDialog ticketId={t.id} part={p} onClose={close} />)}>处理</Button>}
            {p.status === 'picked' && t.allowed.handlePart && <CopyButton text={pickupText({ ...p, number: t.number })} label="复制领取信息" />}
            {t.allowed.handlePart && !above.includes(`part_return:${p.id}`) && !p.batchNumber && (['pending_return', 'in_warehouse'].includes(p.badStatus) || (p.status === 'unused' && !p.returnedAt) || ((t.closedAt || t.closeRequestedAt) && ['arrived', 'picked'].includes(p.status))) && <Button onClick={() => open(<ReturnDialog ticketId={t.id} part={p} onClose={close} />)}>{p.badStatus === 'in_warehouse' ? '登记已还厂商' : '登记归还'}</Button>}
            {t.allowed.changeBad && !p.batchNumber && ['pending_return', 'left_onsite', 'not_required', ...(t.allowed.handlePart ? ['in_warehouse'] : [])].includes(p.badStatus) && <Button kind="quiet" onClick={() => open(<BadToDialog t={t} part={p} onClose={close} />)}>改坏件去向</Button>}
          </div></li>);
      })}</ul></section>
  );
}

/** 各平台走到哪一步：我方提交结单信息，然后等客户关单。平台只叫“客户”时没有要填的外部平台 */
function Closures({ t, open, close }: P) {
  const a = useAction();
  if (!t.closures.length) return null;
  return (
    <section className="panel"><header><h2>客户关单</h2>{t.allowed.customerClose && <Upload ticketId={t.id} kind="closure" label="上传关单凭证" />}</header>
      <ErrorNote error={a.error} />
      <ul className="lines">{t.closures.map((c: any) => <li key={c.id}><div><b>{c.platform}</b> <span className={`tag ${c.status === 'closed' ? 'ok' : 'warn'}`}>{c.status === 'closed' ? '已关单' : c.submittedAt || c.platform === '客户' ? '等客户关单' : '还没提交结单信息'}</span>
          <div><small>{[c.submittedAt && `${fmt(c.submittedAt)} 我方提交${c.submitNote ? `（${c.submitNote}）` : ''}`, c.closedAt && `${fmt(c.closedAt)} 客户关单，${c.updatedByName}登记`].filter(Boolean).join('；')}</small></div></div>
        {t.allowed.customerClose && t.closeRequestedAt && <div className="row">
          {c.status !== 'closed' && c.platform !== '客户' && (c.submittedAt ? <Button kind="quiet" busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/closures/${c.id}/submit`, { submitted: false })}>撤销提交</Button>
            : <><Button kind="quiet" onClick={() => open(<SubmitDialog t={t} c={c} onClose={close} />)}>补登提交</Button><Button busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/closures/${c.id}/submit`, { submitted: true })}>我方已提交</Button></>)}
          <Button busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/closures/${c.id}`, { closed: c.status !== 'closed' })}>{c.status === 'closed' ? '撤销' : '客户已关单'}</Button></div>}</li>)}</ul></section>
  );
}

function SubmitDialog({ t, c, onClose }: { t: any; c: any; onClose: () => void }) {
  const a = useAction('已登记');
  const { v, bind } = useFields({ at: '', note: '' });
  return (
    <Dialog title={`补登${c.platform}的提交`} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/closures/${c.id}/submit`, { submitted: true, at: timeOr(v.at), note: v.note })) onClose(); }}>
        <Input label="提交时间" type="datetime-local" hint="不填就是现在" {...bind('at')} /><Input label="说明" maxLength={500} {...bind('note')} />
      </Form>
    </Dialog>
  );
}

function Files({ t }: { t: any }) {
  const rest = t.attachments.filter((a: any) => !a.visitId && a.kind !== 'sop');
  return (
    <details className="panel o9"><summary><b>附件</b>（{rest.length}）{t.attachments.length > rest.length && <small>另有 {t.attachments.length - rest.length} 个在上门记录里</small>}</summary>
      <div className="stack">{rest.length > 0 && <Gallery items={rest} />}<div><Upload ticketId={t.id} kind="fault" label="上传附件" /></div></div></details>
  );
}

function History({ t }: { t: any }) {
  const names = crewNames(t.visits);
  for (const k of ['tam', 'l2', 'followUp']) if (t[`${k}Id`]) names.set(t[`${k}Id`], t[`${k}Name`]);
  const WORD: Record<string, string> = { ...STATUS, ...PART, ...RESULT, pending: '待审核', approved: '通过', returned: '已退回', pending_return: '待归还', not_required: '不用归还', warehouse: '备件仓', site: '机房', planned: '已安排', finished: '已离场', stuck: '卡单', transferred: '转单', at_risk: '快超时', overdue: '已超时', manual: '手工指定', project: '项目规则', customer: '客户规则', none: '无', waiting: '等厂商回复', answered: '厂商已回复', recovered: '已恢复', retry: '按意见重新处理', need_part: '需要补备件', more_logs: '还要更多日志' };
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const extraLabelMap = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const srLabel = vendor.srLabel || 'SR';
  const LABEL: Record<string, string> = { ...FIELD, sr: srLabel, slaSource: 'SLA 来源', slaStop: '停表时间', slaRiskHours: '预警小时数' };
  const PEOPLE = ['engineerId', 'supportId', 'tamId', 'l2Id', 'followUpId', 'reviewedBy', 'pickedBy', 'closedBy', 'updatedBy'];
  const platforms = t.closures.map((c: any) => c.platform);
  const val = (key: string, v: any, on = '', raw = false): string => {
    if (v === null || v === '') return '空';
    if (raw) return String(v);
    if (platforms.includes(on) && key === 'status') return v === 'closed' ? '已关单' : '等客户关单';
    if (key === 'badStatus') return BAD[v]?.[0].replace('坏件', '') ?? String(v);
    if (key === 'returnTo') return v === 'vendor' ? '还给厂商' : '自有库存';
    if (key === 'slaStop') return v === 'closed' ? '确认结单时间' : v === 'resolved' ? '现场修好时间' : '空';
    if (PEOPLE.includes(key)) return names.get(v) ?? '其他人';
    if (key.endsWith('Id')) return '已更换';
    if (typeof v === 'boolean') return v ? '是' : '否';
    if (Array.isArray(v)) return v.join('、') || '空';
    if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v)) return fmt(v);
    return WORD[v] ?? String(v);
  };
  // 内部记录用，对看历史的人没有意义
  const hide = ['reviewedAt', 'reviewedBy', 'slaAlerted', 'pickedBy', 'closedBy', 'updatedBy', 'pickedByExternal', 'pickRecordedBy', 'submittedBy', 'submitRemindedAt', 'closeRemindedAt'];
  return (
    <details className="panel o10"><summary><b>修改记录</b>（{t.history.length}）</summary>
      <ul className="lines">{t.history.map((h: any) => <li key={h.id}><div><small>{byWhom(h)} {fmt(h.createdAt)}</small><p><b>{h.action}</b>{h.note && `：${h.note}`}</p>
        <ul className="dim">{h.changes.map((c: any, i: number) => {
          const visitExtraIdx = c.field.indexOf('.extra.');
          if (c.field.startsWith('extra.') || visitExtraIdx > 0) {
            const prefix = visitExtraIdx > 0 ? c.field.slice(0, visitExtraIdx) : '';
            const key = visitExtraIdx > 0 ? c.field.slice(visitExtraIdx + 7) : c.field.slice(6);
            const label = c.label ?? extraLabelMap.get(key) ?? key;
            return <li key={i}>{prefix && `${prefix} `}{label}：{c.from !== null && `${val(key, c.from, '', true)}，改为 `}{val(key, c.to, '', true)}</li>;
          }
          const [a, b] = c.field.includes('.') ? [c.field.slice(0, c.field.lastIndexOf('.')), c.field.slice(c.field.lastIndexOf('.') + 1)] : ['', c.field];
          return hide.includes(b) ? null : <li key={i}>{a && `${a} `}{a && platforms.includes(a) && b === 'closedAt' ? '关单时间' : LABEL[b] ?? b}：{c.from !== null && `${val(b, c.from, a)}，改为 `}{val(b, c.to, a)}</li>;
        })}</ul></div></li>)}</ul></details>
  );
}

/** 点一下就复制 */
export function Copy({ v, words }: { v: string | null; words?: boolean }) {
  const [ok, setOk] = useState(false);
  const [manual, setManual] = useState(false);
  if (!v) return <>未填写</>;
  const copy = () => void copyText(v).then(() => { setOk(true); setTimeout(() => setOk(false), 1500); }, () => { setManual(true); toast('浏览器不允许自动复制，已选中，请手动复制'); });
  if (manual) return <input className="wide" readOnly autoFocus aria-label="手动复制" value={v} onFocus={(e) => e.target.select()} onBlur={() => setManual(false)} />;
  return <button type="button" className={words ? 'copy' : 'copy mono'} title="点击复制" onClick={copy}>{v}{ok && ' 已复制'}</button>;
}
/** 能认出的电话可以直接拨打 */
export const Contact = ({ text }: { text: string }) => <>{splitPhones(text).map((x, i) => (x.tel ? <a key={i} href={`tel:${x.tel}`}>{x.text}</a> : <span key={i}>{x.text}</span>))}</>;
export const place = (t: any) => [t.room, t.rack && `机柜 ${t.rack}`, t.uPosition && `${t.uPosition}U`].filter(Boolean).join('，');

function Device({ t }: { t: any }) {
  return (
    <section className="panel o1"><header><h2>设备与位置</h2></header><dl>
      <Row k="机房">{t.siteName}（{t.country}）</Row><Row k="位置">{place(t) || '未填写'}</Row>{t.faultPosition && <Row k="故障部件">{t.faultPosition}</Row>}
      <Row k="设备 SN"><Copy v={t.deviceSn} /></Row>{t.deviceModel && <Row k="型号">{t.deviceModel}</Row>}
      {t.siteAddress && <Row k="地址"><Copy v={t.siteAddress} words /></Row>}
      {(t.siteContact || t.contact) && <Row k="联系人"><Contact text={[t.contact, t.siteContact].filter(Boolean).join('；')} /></Row>}
      {(hasSop(t) || t.allowed.edit) && <Row k="SOP">{hasSop(t) && <SopLinks t={t} />}{t.allowed.edit && <SopUpload ticketId={t.id} />}</Row>}
    </dl></section>
  );
}

function Info({ t, open, close, phone }: P & { phone: boolean }) {
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const srLabel = vendor.srLabel || 'SR';
  const createDefs = vendor.extraFields.filter((f) => f.stage === 'create' && f.active !== false);
  const labelMap = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const extraEntries = t.extra && typeof t.extra === 'object'
    ? Object.entries(t.extra).filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
    : [];
  return (
    <>
      <details className="panel o11" open={!phone}><summary><h2>SLA 截止时间</h2></summary><dl>
        <Row k="截止">{fmt(t.slaDueAt) || '没有'}<div><small>{t.slaDueAt && (t.slaDueFixed || !t.slaPolicyId) ? '手工填写或导入的，不会自动变' : t.slaCode ? `${t.slaSourceLabel} ${t.slaCode} 算出` : '客户还没有设 SLA 规则'}</small></div></Row>
        {t.slaStop && <Row k="停表">{t.slaStop === 'resolved' ? '现场修好时间' : '确认结单时间'}</Row>}
        <Row k="报修">{fmt(t.reportedAt)}</Row>
        {t.completedAt && <Row k="修好">{fmt(t.completedAt)}</Row>}{t.closedAt && <Row k="结单">{fmt(t.closedAt)}，{t.closedByName}</Row>}
        {t.overtimeCategory && <Row k="超时原因">{t.overtimeCategory}{t.overtimeReason && `：${t.overtimeReason}`}</Row>}{t.slaExempt && <Row k="豁免">{t.exemptReason}</Row>}
        {t.closeOverrideReason && <Row k="提前结单">{t.closeOverrideReason}</Row>}</dl>
        {t.allowed.editSla && <Button onClick={() => open(<SlaDialog t={t} onClose={close} />)}>修改截止时间</Button>}</details>
      <details className="panel o12" open={!phone}><summary><h2>基本信息</h2></summary><dl>
        <Row k={srLabel}><Copy v={t.sr} /></Row>{t.customerNo && <Row k="客户单号"><Copy v={t.customerNo} /></Row>}
        <Row k="项目">{t.projectName}（{t.vendor}）</Row>{t.endCustomer && <Row k="客户">{t.endCustomer}</Row>}
        {t.faultTypes.length > 0 && <Row k="故障类型">{t.faultTypes.join('、')}</Row>}
        <Row k="TAM">{t.tamName ?? '未指定'}</Row><Row k="二线">{t.l2Name ?? '未指定'}</Row><Row k="建单">{t.createdByName ?? '系统'} {fmt(t.createdAt)}</Row>
        {extraEntries.map(([k, val]) => {
          const isLegacy = !createDefs.some((f) => f.key === k);
          return <Row key={k} k={labelMap.get(k) ?? k}>{String(val)}{isLegacy && <small className="dim">（已停用字段）</small>}</Row>;
        })}
        {t.title && !t.description?.includes(t.title) && <Row k="原标题">{t.title}</Row>}
        {t.description && <Row k="描述">{t.description}</Row>}{t.resolution && <Row k="解决方案">{t.resolution}</Row>}</dl></details>
      {t.related.length > 0 && <details className="panel o13" open={!phone}><summary><h2>这台设备的其他工单</h2>（{t.related.length}）</summary>
        <ul className="lines">{t.related.map((r: any) => <li key={r.id}><div><Link to={`/tickets/${r.id}`}>{r.summary}</Link><div><small>{fmt(r.reportedAt)}，{STATUS[r.status]}</small></div></div></li>)}</ul></details>}
    </>
  );
}
