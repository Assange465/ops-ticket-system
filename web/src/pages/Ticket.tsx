import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { Comments } from '../Comments.tsx';
import { ArriveDialog, BadToDialog, CloseDialog, CopyButton, EditDialog, FIELD, FinishDialog, HandleDialog, PartDialog, PickDialog, pickupText, ReturnDialog, ReviewDialog, SlaDialog, StuckDialog, TimesDialog, VisitDialog } from '../dialogs.tsx';
import {
  computeVisitMissing, DEFAULT_VENDOR_CONFIG, Form, PHOTO_KIND_LABEL, ReasonDialog, timeOr, useFields, type ExtraFieldDef, type RequiredPhotoKind, type VendorConfig,
} from '../form.tsx';
import { BAD, fmt, goodState, inline, PART, ROLE, since, STATUS } from '../format.ts';
import { Gallery, Upload } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { VendorAnalysis } from '../VendorAnalysis.tsx';
import { WorkerOrderDialog } from '../WorkerOrder.tsx';
import { VisitChecklist } from '../VisitChecklist.tsx';
import { MessageDialog } from '../MessageDialog.tsx';
import { TicketContacts } from '../TicketContacts.tsx';
import { KnowledgeFor } from '../KnowledgeFor.tsx';
import { Button, Dialog, ErrorNote, Input, Loading, Sla, Status } from '../ui.tsx';

type Open = (d: ReactNode) => void;
const RESULT: Record<string, string> = { fixed: '已修好', revisit: '需要再次上门' };
const REVIEW: Record<string, [string, string]> = { pending: ['待审核', 'info'], approved: ['审核通过', 'ok'], returned: ['已退回', 'bad'] };
const VISIT: Record<string, string> = { planned: '已安排', in_progress: '在现场', finished: '已离场', cancelled: '已取消' };

export function Ticket() {
  const { id } = useParams();
  const { data: t, error, refetch } = useApi(`/tickets/${id}`);
  const [dialog, setDialog] = useState<ReactNode>(null);
  if (!t) return <Loading error={error} retry={refetch} />;
  const close = () => setDialog(null);
  return (
    <>
      <Head t={t} open={setDialog} close={close} />
      <Next t={t} open={setDialog} close={close} />
      <div className="cols">
        <div className="stack">
          <Visits t={t} open={setDialog} close={close} />
          <Parts t={t} open={setDialog} close={close} />
          <VendorAnalysis t={t} />
          <Closures t={t} open={setDialog} close={close} />
          <Comments t={t} />
          <Files t={t} />
          <History t={t} />
        </div>
        <Info t={t} open={setDialog} close={close} />
      </div>
      {dialog}
    </>
  );
}
type P = { t: any; open: Open; close: () => void };

function Head({ t, open, close }: P) {
  const s = useSession();
  return (
    <header className="stack tight">
      <div className="head"><h1>{t.title}</h1>
        <div className="row">
          {t.allowed.edit && <Button onClick={() => open(<EditDialog t={t} onClose={close} />)}>编辑</Button>}
          <Button onClick={() => open(<MessageDialog ticketId={t.id} onClose={close} />)}>对外消息</Button>
          {t.allowed.stuck && !t.stuck && <Button onClick={() => open(<StuckDialog t={t} onClose={close} />)}>卡单或转单</Button>}
          {t.allowed.reopen && <Button onClick={() => open(<ReasonDialog title="重新打开工单" submit="重新打开" url={`/tickets/${t.id}/reopen`} done="已重新打开" onClose={close}><p>已登记的上门、备件和审核都会保留。</p></ReasonDialog>)}>重新打开</Button>}
          {s.can.create && <Link className="btn" to={`/tickets/new?from=${t.id}`}>照这张再建一张</Link>}
          {t.allowed.cancel && <Button kind="danger" onClick={() => open(<ReasonDialog title="取消工单" submit="取消工单" danger url={`/tickets/${t.id}/cancel`} done="工单已取消" onClose={close}><p>取消后不能恢复，已安排的上门会一起取消。</p></ReasonDialog>)}>取消工单</Button>}
        </div></div>
      <div className="row"><Status value={t.status} /><Sla state={t.slaState} due={t.slaDueAt} /><span className={`tag ${t.priority === 'P1' ? 'bad' : ''}`}>{t.priority}</span>{t.highRisk && <span className="tag bad">高危操作</span>}
        <small className="mono">{t.sr}</small><small className="mono">{t.number}</small></div>
      <ol className="steps">{t.steps.map((s: any) => <li key={s.key} className={s.state} aria-current={s.state === 'current' ? 'step' : undefined}>{s.label}{s.state === 'skipped' && <small>不需要</small>}</li>)}</ol>
      {t.stuck && <div className="note warn"><span><b>{t.stuck === 'stuck' ? '卡单' : '已转单'}</b>：{t.stuckReason}。{t.followUpName}跟进，下次 {fmt(t.nextFollowUpAt)}</span>
        {t.allowed.stuck && <span className="row"><Button onClick={() => open(<StuckDialog t={t} onClose={close} />)}>更新</Button><Unstick t={t} /></span>}</div>}
      {t.cancelledAt && <div className="note bad">{fmt(t.cancelledAt)} 取消：{t.cancelReason}</div>}
    </header>
  );
}
function Unstick({ t }: { t: any }) {
  const a = useAction('已解除');
  return <Button busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/stuck`, { stuck: null })}>解除</Button>;
}

/** 告诉用户现在卡在哪、该谁做、点哪里 */
function Next({ t, open, close }: P) {
  if (t.closedAt || t.cancelledAt) return null;
  const cur = t.visits.filter((v: any) => v.status !== 'cancelled').at(-1);
  const A = t.allowed;
  const visit = () => open(<VisitDialog t={t} visit={cur?.status === 'planned' ? cur : undefined} onClose={close} />);
  const parts = t.parts.filter((p: any) => ['requested', 'shortage', 'in_transit'].includes(p.status)).map((p: any) => p.name).join('、');
  const M: Record<string, [string, ReactNode]> = {
    new: ['还没有派人上门', A.schedule && <Button kind="primary" onClick={visit}>预约上门</Button>],
    waiting_parts: [`备件还没到：${parts}`, A.schedule && <Button onClick={visit}>先约时间</Button>],
    waiting_onsite: ['等驻场确认可以进场', A.schedule && <Button kind="primary" onClick={visit}>登记驻场确认</Button>],
    waiting_worker: ['等工人确认', A.schedule && <Button kind="primary" onClick={visit}>登记工人确认</Button>],
    scheduled: [`${cur?.engineerName} 将在 ${fmt(cur?.scheduledAt)} 上门`, null],
    in_progress: [`${cur?.engineerName ?? '工程师'}在现场，${fmt(cur?.arrivedAt)} 到场`, null],
    waiting_revisit: [`需要再次上门：${cur?.nextPlan ?? ''}`, A.schedule && <Button kind="primary" onClick={visit}>预约再次上门</Button>],
    pending_review: ['现场已修好，等二线审核', null],
    rework: [`审核退回：${cur?.reviewNote ?? ''}`, null],
    waiting_customer: [t.closures.some((c: any) => c.status === 'pending') ? '等客户在各平台关单' : '客户都已关单，可以结单', A.close && <Button kind="primary" onClick={() => open(<CloseDialog t={t} onClose={close} />)}>确认结单</Button>],
  };
  const [text, action] = M[t.status] ?? ['', null];
  return (
    <div className="panel next"><div><small>现在等{ROLE[t.waitingOn] ?? ''}处理，已 {since(t.statusSince)}</small><p><b>{text}</b></p></div>
      <div className="row">{action}
        {A.resolveRemote && !['in_progress', 'pending_review', 'rework'].includes(t.status) && <Button onClick={() => open(<ReasonDialog title="远程解决" label="解决方案" field="resolution" max={5000} submit="登记已解决" url={`/tickets/${t.id}/resolve-remote`} done="已登记，等客户关单" onClose={close}><p>不需要上门时使用。已安排的上门会取消，并通知工程师。</p></ReasonDialog>)}>远程已解决</Button>}</div></div>
  );
}

function Visits({ t, open, close }: P) {
  return (
    <section className="panel"><header><h2>上门记录</h2></header>
      {!t.visits.length && <p className="dim">还没有预约上门。</p>}
      <div className="stack">{[...t.visits].reverse().map((v: any) => <Visit key={v.id} t={t} v={v} open={open} close={close} />)}</div></section>
  );
}

/** 一次上门，现场页也用它 */
export function Visit({ t, v, open, close }: P & { v: any }) {
  const s = useSession();
  const arrive = useAction('已登记到场');
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const finishDefs: ExtraFieldDef[] = vendor.extraFields.filter((f) => f.stage === 'finish' && f.active !== false);
  const finishLabelMap = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const mine = v.engineerId === s.user.id || v.supportId === s.user.id;
  const field = t.allowed.field && (mine || s.user.roles.some((r) => ['admin', 'tam', 'l2'].includes(r)));
  const canReview = t.allowed.review && v.reviewStatus === 'pending' && (v.engineerId !== s.user.id || s.user.roles.includes('admin'));
  const photos = t.attachments.filter((a: any) => a.visitId === v.id);
  const redo = v.status === 'finished' && v.reviewStatus === 'returned';
  const showDraftChecks = field && (v.status === 'in_progress' || redo);
  let draft: any = null;
  if (showDraftChecks) {
    try { draft = JSON.parse(localStorage.getItem(`finish-${v.id}`) ?? 'null'); } catch { draft = null; }
  }
  const missing = showDraftChecks ? computeVisitMissing({ vendor, visit: v, photos, parts: t.parts, draft }) : [];
  const finishEntries = v.extra && typeof v.extra === 'object'
    ? Object.entries(v.extra).filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
    : [];
  const uploadKinds: RequiredPhotoKind[] = vendor.requiredPhotos.length > 0 ? vendor.requiredPhotos : ['onsite'];
  const finish = () => open(<FinishDialog t={t} visit={v} onClose={close} />);
  return (
    <article className={`visit ${v.status}`}>
      <div className="row spread"><h3>第 {v.seq} 次上门</h3><span className="row"><span className="tag">{VISIT[v.status]}</span>{!vendor.reviewRequired && v.reviewStatus === 'approved' && v.reviewNote === '按厂商设置免审核' && <span className="tag ok">免审核通过</span>}{v.reviewStatus && !( !vendor.reviewRequired && v.reviewStatus === 'approved' && v.reviewNote === '按厂商设置免审核' ) && <span className={`tag ${REVIEW[v.reviewStatus]![1]}`}>{REVIEW[v.reviewStatus]![0]}</span>}</span></div>
      <dl>
        <Row k="预约">{v.scheduledAt ? fmt(v.scheduledAt) : '未定时间'}</Row>
        <Row k="工程师">{v.engineerName ?? '未派人'}{v.engineerPhone && <a href={`tel:${v.engineerPhone}`}>{v.engineerPhone}</a>}</Row>
        {v.supportName && <Row k="现场支持">{v.supportName}</Row>}{v.externalPeople && <Row k="外部人员">{v.externalPeople}</Row>}
        {t.onsiteConfirmRequired && v.status === 'planned' && <Row k="驻场">{v.onsiteConfirmed ? '已确认' : '未确认'}</Row>}
        {v.workerCount > 0 && <Row k="工人">{v.workerCount} 人，{v.workerConfirmed ? '已确认' : '未确认'}{v.workerNote && `，${v.workerNote}`}</Row>}
        {v.reason && <Row k="上门原因">{v.reason}</Row>}{v.cancelReason && <Row k="取消原因">{v.cancelReason}</Row>}
        {v.arrivedAt && <Row k="到场">{fmt(v.arrivedAt)}</Row>}{v.leftAt && <Row k="离场">{fmt(v.leftAt)}</Row>}
        {v.result && <Row k="结果">{RESULT[v.result]}</Row>}
        {v.findings && <Row k="故障情况">{v.findings}</Row>}{v.actionTaken && <Row k="处理过程">{v.actionTaken}</Row>}{v.nextPlan && <Row k="下步计划">{v.nextPlan}</Row>}{v.checklistNote && <Row k="清单没做完">{v.checklistNote}</Row>}
        {finishEntries.map(([k, val]) => {
          const isLegacy = !finishDefs.some((f) => f.key === k);
          return <Row key={k} k={finishLabelMap.get(k) ?? k}>{String(val)}{isLegacy && <small className="dim">（已停用字段）</small>}</Row>;
        })}
        {v.reviewNote && <Row k="审核意见">{v.reviewNote}{v.reviewedByName && `（${v.reviewedByName}）`}</Row>}
      </dl>
      {v.status !== 'cancelled' && (v.engineerId || v.arrivedAt) && <VisitChecklist ticketId={t.id} visitId={v.id} status={v.status} />}
      {photos.length > 0 && <Gallery items={photos} />}
      {showDraftChecks && missing.length > 0 && (
        <div className="note warn stack tight" role="status">
          <b>{vendor.reviewRequired ? '提交前还缺以下内容：' : '按厂商设置免审核，提交前必须补齐：'}</b>
          <ul className="checks">{missing.map((m) => <li key={m.label} className="bad">✕ {m.label}：缺</li>)}</ul>
        </div>
      )}
      {canReview && <ul className="checks">{v.checks.map((c: any) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>{c.ok ? '✓' : '✕'} {c.label}{!c.ok && '：缺'}</li>)}</ul>}
      <ErrorNote error={arrive.error} />
      <div className="row">
        {field && v.status === 'planned' && v.engineerId && <><Button kind="primary" busy={arrive.busy} onClick={() => arrive.run('POST', `/tickets/${t.id}/visits/${v.id}/arrive`, {})}>我到了</Button><Button onClick={() => open(<ArriveDialog t={t} visit={v} onClose={close} />)}>补登到场</Button></>}
        {field && v.status === 'in_progress' && <Button kind="primary" onClick={finish}>离场并提交结果</Button>}
        {field && redo && <Button kind="primary" onClick={finish}>补充后重新提交</Button>}
        {field && (v.status === 'in_progress' || redo || v.reviewStatus === 'pending') && (
          uploadKinds.map((k) => (
            <Upload key={k} ticketId={t.id} visitId={v.id} kind={k} label={vendor.requiredPhotos.length > 0 ? `上传${PHOTO_KIND_LABEL[k]}` : '上传照片'} />
          ))
        )}
        {v.arrivedAt && !t.closedAt && !t.cancelledAt && ((mine && v.reviewStatus !== 'approved') || s.user.roles.some((r) => ['admin', 'tam', 'l2'].includes(r))) && <Button kind="quiet" onClick={() => open(<TimesDialog t={t} visit={v} onClose={close} />)}>更正时间</Button>}
        {canReview && <><Button kind="primary" onClick={() => open(<ReviewDialog t={t} visit={v} approve onClose={close} />)}>通过</Button><Button kind="danger" onClick={() => open(<ReviewDialog t={t} visit={v} approve={false} onClose={close} />)}>退回补充</Button></>}
        {t.allowed.schedule && v.status === 'planned' && <><Button onClick={() => open(<VisitDialog t={t} visit={v} onClose={close} />)}>改约或改派</Button>
          {v.workerCount > 0 && <Button onClick={() => open(<WorkerOrderDialog t={t} visit={v} onClose={close} />)}>工人预约单</Button>}
          <Button kind="danger" onClick={() => open(<ReasonDialog title={`取消第 ${v.seq} 次上门`} submit="取消这次上门" danger url={`/tickets/${t.id}/visits/${v.id}/cancel`} done="已取消，工程师会收到通知" onClose={close} />)}>取消上门</Button></>}
      </div>
    </article>
  );
}
export const Row = ({ k, children }: { k: string; children: ReactNode }) => <><dt>{k}</dt><dd className="pre">{children}</dd></>;

export function Parts({ t, open, close }: P) {
  const s = useSession();
  const pick = useAction('已登记取件');
  const live = !t.closedAt && !t.cancelledAt;
  const visit = t.visits.filter((v: any) => ['planned', 'in_progress'].includes(v.status)).at(-1);
  // 工程师自己领、SN 也有时点一次就完成；缺 SN 或库管代为登记时才打开窗口
  const take = (p: any) => (p.sn && !s.can.handlePart ? pick.run('POST', `/tickets/${t.id}/parts/${p.id}/pick`, {})
    : open(<PickDialog ticketId={t.id} number={t.number} part={p} engineer={visit?.engineerId ? { id: visit.engineerId, name: visit.engineerName } : null} onClose={close} />));
  return (
    <section className="panel"><header><h2>备件</h2>{t.allowed.requestPart && <Button onClick={() => open(<PartDialog t={t} onClose={close} />)}>申请备件</Button>}</header>
      <ErrorNote error={pick.error} />
      {!t.parts.length && <p className="dim">这张工单没有备件。</p>}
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
            {live && t.allowed.pickPart && (p.status === 'arrived' || (p.status === 'in_transit' && p.deliverTo === 'site')) && <Button kind="primary" busy={pick.busy} onClick={() => take(p)}>{s.can.handlePart ? '登记取走' : '取件'}</Button>}
            {live && t.allowed.handlePart && (waiting || p.status === 'arrived') && <Button onClick={() => open(<HandleDialog ticketId={t.id} part={p} onClose={close} />)}>处理</Button>}
            {p.status === 'picked' && t.allowed.handlePart && <CopyButton text={pickupText({ ...p, number: t.number })} label="复制领取信息" />}
            {t.allowed.handlePart && !p.batchNumber && (['pending_return', 'in_warehouse'].includes(p.badStatus) || (p.status === 'unused' && !p.returnedAt)) && <Button onClick={() => open(<ReturnDialog ticketId={t.id} part={p} onClose={close} />)}>{p.badStatus === 'in_warehouse' ? '登记已还厂商' : '登记归还'}</Button>}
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
  const rest = t.attachments.filter((a: any) => !a.visitId);
  return (
    <section className="panel"><header><h2>其他附件</h2><Upload ticketId={t.id} kind="fault" label="上传附件" /></header>
      {rest.length ? <Gallery items={rest} /> : <p className="dim">现场照片在对应的上门记录里。</p>}</section>
  );
}

function History({ t }: { t: any }) {
  const names = new Map<number, string>();
  for (const v of t.visits) { if (v.engineerId) names.set(v.engineerId, v.engineerName); if (v.supportId) names.set(v.supportId, v.supportName); }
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
    <details className="panel"><summary><b>修改记录</b>（{t.history.length}）</summary>
      <ul className="lines">{t.history.map((h: any) => <li key={h.id}><div><small>{h.userName ?? '系统'} {fmt(h.createdAt)}</small><p><b>{h.action}</b>{h.note && `：${h.note}`}</p>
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

function Info({ t, open, close }: P) {
  const [copied, setCopied] = useState('');
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const srLabel = vendor.srLabel || 'SR';
  const createDefs = vendor.extraFields.filter((f) => f.stage === 'create' && f.active !== false);
  const labelMap = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const extraEntries = t.extra && typeof t.extra === 'object'
    ? Object.entries(t.extra).filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
    : [];
  const Copy = ({ v }: { v: string | null }) => v ? <button type="button" className="copy mono" title="点击复制" onClick={() => navigator.clipboard?.writeText(v).then(() => { setCopied(v); setTimeout(() => setCopied(''), 1500); })}>{v}{copied === v && ' 已复制'}</button> : <>未填写</>;
  return (
    <div className="stack">
      <section className="panel"><header><h2>设备与位置</h2></header><dl>
        <Row k="机房">{t.siteName}（{t.country}）</Row>{t.siteAddress && <Row k="地址">{t.siteAddress}</Row>}
        <Row k="位置">{[t.room, t.rack && `机柜 ${t.rack}`, t.uPosition && `${t.uPosition}U`].filter(Boolean).join('，') || '未填写'}</Row>{t.faultPosition && <Row k="故障部件">{t.faultPosition}</Row>}
        <Row k="设备 SN"><Copy v={t.deviceSn} /></Row>{t.deviceModel && <Row k="型号">{t.deviceModel}</Row>}
        {(t.siteContact || t.contact) && <Row k="联系人">{[t.contact, t.siteContact].filter(Boolean).join('；')}</Row>}
        {t.sopUrl && <Row k="SOP"><a href={t.sopUrl} target="_blank" rel="noreferrer noopener">打开操作手册</a></Row>}
      </dl></section>
      <TicketContacts ticketId={t.id} />
      <KnowledgeFor ticketId={t.id} />
      <section className="panel"><header><h2>SLA</h2>{t.allowed.editSla && <Button onClick={() => open(<SlaDialog t={t} onClose={close} />)}>修改</Button>}</header><dl>
        <Row k="规则">{t.slaCode ?? '无'}</Row><Row k="来源">{t.slaSourceLabel ?? '无'}</Row>
        {t.slaStop && <Row k="停表">{t.slaStop === 'resolved' ? '现场修好时间' : '确认结单时间'}</Row>}
        <Row k="报修">{fmt(t.reportedAt)}</Row><Row k="截止">{fmt(t.slaDueAt) || '不计算'}</Row>
        {t.completedAt && <Row k="修好">{fmt(t.completedAt)}</Row>}{t.closedAt && <Row k="结单">{fmt(t.closedAt)}，{t.closedByName}</Row>}
        {t.overtimeCategory && <Row k="超时原因">{t.overtimeCategory}{t.overtimeReason && `：${t.overtimeReason}`}</Row>}{t.slaExempt && <Row k="豁免">{t.exemptReason}</Row>}
        {t.closeOverrideReason && <Row k="提前结单">{t.closeOverrideReason}</Row>}</dl></section>
      <section className="panel"><header><h2>基本信息</h2></header><dl>
        <Row k={srLabel}><Copy v={t.sr} /></Row>{t.customerNo && <Row k="客户单号"><Copy v={t.customerNo} /></Row>}
        <Row k="项目">{t.projectName}（{t.vendor}）</Row>{t.endCustomer && <Row k="客户">{t.endCustomer}</Row>}
        {t.faultTypes.length > 0 && <Row k="故障类型">{t.faultTypes.join('、')}</Row>}
        <Row k="TAM">{t.tamName ?? '未指定'}</Row><Row k="二线">{t.l2Name ?? '未指定'}</Row><Row k="建单">{t.createdByName ?? '系统'} {fmt(t.createdAt)}</Row>
        {extraEntries.map(([k, val]) => {
          const isLegacy = !createDefs.some((f) => f.key === k);
          return <Row key={k} k={labelMap.get(k) ?? k}>{String(val)}{isLegacy && <small className="dim">（已停用字段）</small>}</Row>;
        })}
        {t.description && <Row k="描述">{t.description}</Row>}{t.resolution && <Row k="解决方案">{t.resolution}</Row>}</dl></section>
      {t.related.length > 0 && <section className="panel"><header><h2>这台设备的其他工单</h2></header>
        <ul className="lines">{t.related.map((r: any) => <li key={r.id}><div><Link to={`/tickets/${r.id}`}>{r.title}</Link><div><small>{fmt(r.reportedAt)}，{STATUS[r.status]}</small></div></div></li>)}</ul></section>}
    </div>
  );
}
