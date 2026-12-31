import { useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { ArriveDialog, CloseDialog, FIELD, HandleDialog, PartDialog, ReturnDialog, ReviewDialog, SlaDialog, StuckDialog, VisitDialog } from '../dialogs.tsx';
import {
  computeVisitMissing, DEFAULT_VENDOR_CONFIG, ExtraFieldsInputs, findVendorConfig, Form, idOrNull,
  LegacyExtraRows, PersonSelect, PHOTO_KIND_LABEL, ReasonDialog, splitTags, timeOr, useFields, usePeople,
  type ExtraFieldDef, type RequiredPhotoKind, type Values, type VendorConfig,
} from '../form.tsx';
import { fmt, PART, ROLE, since, STATUS, toInput } from '../format.ts';
import { Gallery, Upload } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Dialog, ErrorNote, Input, Loading, Select, Sla, Status } from '../ui.tsx';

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
          <Closures t={t} />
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
  return (
    <header className="stack tight">
      <div className="head"><h1>{t.title}</h1>
        <div className="row">
          {t.allowed.edit && <Button onClick={() => open(<TicketEditDialog t={t} onClose={close} />)}>编辑</Button>}
          {t.allowed.stuck && !t.stuck && <Button onClick={() => open(<StuckDialog t={t} onClose={close} />)}>卡单或转单</Button>}
          {t.allowed.reopen && <Button onClick={() => open(<ReasonDialog title="重新打开工单" submit="重新打开" url={`/tickets/${t.id}/reopen`} done="已重新打开" onClose={close}><p>已登记的上门、备件和审核都会保留。</p></ReasonDialog>)}>重新打开</Button>}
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
  const finish = () => open(<VisitFinishDialog t={t} visit={v} onClose={close} />);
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
        {v.findings && <Row k="故障情况">{v.findings}</Row>}{v.actionTaken && <Row k="处理过程">{v.actionTaken}</Row>}{v.nextPlan && <Row k="下步计划">{v.nextPlan}</Row>}
        {finishEntries.map(([k, val]) => {
          const isLegacy = !finishDefs.some((f) => f.key === k);
          return <Row key={k} k={finishLabelMap.get(k) ?? k}>{String(val)}{isLegacy && <small className="dim">（已停用字段）</small>}</Row>;
        })}
        {v.reviewNote && <Row k="审核意见">{v.reviewNote}{v.reviewedByName && `（${v.reviewedByName}）`}</Row>}
      </dl>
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
        {canReview && <><Button kind="primary" onClick={() => open(<ReviewDialog t={t} visit={v} approve onClose={close} />)}>通过</Button><Button kind="danger" onClick={() => open(<ReviewDialog t={t} visit={v} approve={false} onClose={close} />)}>退回补充</Button></>}
        {t.allowed.schedule && v.status === 'planned' && <><Button onClick={() => open(<VisitDialog t={t} visit={v} onClose={close} />)}>改约或改派</Button>
          <Button kind="danger" onClick={() => open(<ReasonDialog title={`取消第 ${v.seq} 次上门`} submit="取消这次上门" danger url={`/tickets/${t.id}/visits/${v.id}/cancel`} done="已取消，工程师会收到通知" onClose={close} />)}>取消上门</Button></>}
      </div>
    </article>
  );
}
export const Row = ({ k, children }: { k: string; children: ReactNode }) => <><dt>{k}</dt><dd className="pre">{children}</dd></>;

export function Parts({ t, open, close }: P) {
  const pick = useAction('已登记取件');
  return (
    <section className="panel"><header><h2>备件</h2>{t.allowed.requestPart && <Button onClick={() => open(<PartDialog t={t} onClose={close} />)}>申请备件</Button>}</header>
      <ErrorNote error={pick.error} />
      {!t.parts.length && <p className="dim">这张工单没有备件。</p>}
      <ul className="lines">{t.parts.map((p: any) => (
        <li key={p.id}><div><b>{p.name}</b> {p.pn && <span className="mono">{p.pn}</span>}{p.qty > 1 && ` × ${p.qty}`} <span className={`tag ${p.status === 'shortage' ? 'bad' : ['requested', 'in_transit'].includes(p.status) ? 'warn' : p.status === 'arrived' ? 'ok' : ''}`}>{PART[p.status]}</span>
          {p.badStatus === 'pending_return' && <span className="tag warn">坏件待归还</span>}{p.badStatus === 'returned' && <span className="tag ok">坏件已归还</span>}
          <div><small>{[p.deliverTo === 'site' && !['used', 'unused', 'cancelled'].includes(p.status) && '直接送机房', p.eta && ['requested', 'shortage', 'in_transit'].includes(p.status) && `预计 ${fmt(p.eta)}`, p.warehouse, p.sn && `新件 SN ${p.sn}`, p.badSn && `坏件 SN ${p.badSn}`, p.pickedByName && `${p.pickedByName} ${fmt(p.pickedAt)} 取走`, p.note, p.returnNote].filter(Boolean).join('，')}</small></div></div>
          <div className="row">
            {!t.closedAt && !t.cancelledAt && t.allowed.pickPart && (p.status === 'arrived' || (p.status === 'in_transit' && p.deliverTo === 'site')) && <Button kind="primary" busy={pick.busy} onClick={() => pick.run('POST', `/tickets/${t.id}/parts/${p.id}/pick`)}>取件</Button>}
            {!t.closedAt && !t.cancelledAt && t.allowed.handlePart && ['requested', 'shortage', 'in_transit', 'arrived'].includes(p.status) && <Button onClick={() => open(<HandleDialog ticketId={t.id} part={p} onClose={close} />)}>处理</Button>}
            {t.allowed.handlePart && (p.badStatus === 'pending_return' || (p.status === 'unused' && !p.returnedAt)) && <Button onClick={() => open(<ReturnDialog ticketId={t.id} part={p} onClose={close} />)}>登记归还</Button>}
          </div></li>))}</ul></section>
  );
}

function Closures({ t }: { t: any }) {
  const a = useAction();
  if (!t.closures.length) return null;
  return (
    <section className="panel"><header><h2>客户关单</h2>{t.allowed.customerClose && <Upload ticketId={t.id} kind="closure" label="上传关单凭证" />}</header>
      <ErrorNote error={a.error} />
      <ul className="lines">{t.closures.map((c: any) => <li key={c.id}><div><b>{c.platform}</b> <span className={`tag ${c.status === 'closed' ? 'ok' : 'warn'}`}>{c.status === 'closed' ? '已关单' : '等客户关单'}</span>{c.closedAt && <div><small>{fmt(c.closedAt)}，{c.updatedByName}登记</small></div>}</div>
        {t.allowed.customerClose && <Button busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/closures/${c.id}`, { closed: c.status !== 'closed' })}>{c.status === 'closed' ? '撤销' : '客户已关单'}</Button>}</li>)}</ul></section>
  );
}

function Comments({ t }: { t: any }) {
  const a = useAction();
  const [body, setBody] = useState('');
  return (
    <section className="panel"><header><h2>处理记录</h2></header>
      <ul className="lines">{t.comments.map((c: any) => <li key={c.id}><div><small>{c.userName ?? '系统'} {fmt(c.createdAt)}</small><p className="pre">{c.body}</p></div></li>)}</ul>
      <form className="stack tight" onSubmit={async (e) => { e.preventDefault(); if (body.trim() && (await a.run('POST', `/tickets/${t.id}/comments`, { body }))) setBody(''); }}>
        <textarea aria-label="处理记录" rows={2} maxLength={5000} placeholder="写下进展，其他人马上能看到" value={body} onChange={(e) => setBody(e.target.value)} />
        <ErrorNote error={a.error} /><div className="row"><Button type="submit" busy={a.busy} disabled={!body.trim()}>添加记录</Button></div></form></section>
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
  const WORD: Record<string, string> = { ...STATUS, ...PART, ...RESULT, pending: '待审核', approved: '通过', returned: '已退回', pending_return: '待归还', not_required: '不用归还', warehouse: '备件仓', site: '机房', planned: '已安排', finished: '已离场', stuck: '卡单', transferred: '转单', at_risk: '快超时', overdue: '已超时', manual: '手工指定', project: '项目规则', customer: '客户规则', none: '无' };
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
    if (key === 'badStatus' && v === 'returned') return '已归还';
    if (key === 'slaStop') return v === 'closed' ? '确认结单时间' : v === 'resolved' ? '现场修好时间' : '空';
    if (PEOPLE.includes(key)) return names.get(v) ?? '其他人';
    if (key.endsWith('Id')) return '已更换';
    if (typeof v === 'boolean') return v ? '是' : '否';
    if (Array.isArray(v)) return v.join('、') || '空';
    if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v)) return fmt(v);
    return WORD[v] ?? String(v);
  };
  // 内部记录用，对看历史的人没有意义
  const hide = ['reviewedAt', 'reviewedBy', 'slaAlerted', 'pickedBy', 'closedBy', 'updatedBy'];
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

const EDIT_FIELDS = ['sr', 'customerNo', 'title', 'description', 'priority', 'highRisk', 'deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact', 'sopUrl', 'projectId', 'siteId', 'tamId', 'l2Id'];

/** 本地实现：支持动态单号叫法、自定义字段与并发冲突处理（不改 dialogs.tsx）。 */
function TicketEditDialog({ t, onClose }: { t: any; onClose: () => void }) {
  const a = useAction('已保存');
  const cat = useApi('/catalog').data;
  const people = usePeople();
  const [base] = useState(() => ({ ...Object.fromEntries(EDIT_FIELDS.map((k) => [k, t[k] ?? ''])), faultTypes: t.faultTypes.join('，') }) as Values);
  const [baseExtra] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (t.extra && typeof t.extra === 'object') {
      for (const [k, val] of Object.entries(t.extra)) out[k] = val === null || val === undefined ? '' : String(val);
    }
    return out;
  });
  const [extraVals, setExtraVals] = useState<Record<string, string>>(() => ({ ...baseExtra }));
  const [version, setVersion] = useState(t.version);
  const { v, set, bind, check } = useFields(base);
  const selectedProject = cat?.projects.find((p: any) => String(p.id) === String(v.projectId));
  const vendorCfg: VendorConfig = selectedProject ? findVendorConfig(cat, selectedProject.vendor) : (t.vendorConfig ?? DEFAULT_VENDOR_CONFIG);
  const srLabel = vendorCfg.srLabel || 'SR';
  const createDefs = vendorCfg.extraFields.filter((f) => f.stage === 'create' && f.active !== false);
  const clash: any[] = a.error?.code === 'edit_conflict' ? a.error.details.fields : [];

  const save = async () => {
    const patch: Values = {};
    for (const k of EDIT_FIELDS) if (String(v[k] ?? '') !== String(base[k] ?? '')) patch[k] = k.endsWith('Id') ? idOrNull(v[k]) : v[k];
    if (v.faultTypes !== base.faultTypes) patch.faultTypes = splitTags(v.faultTypes);
    const extraPatch: Record<string, string> = {};
    for (const f of createDefs) {
      if ((extraVals[f.key] ?? '') !== (baseExtra[f.key] ?? '')) {
        extraPatch[f.key] = extraVals[f.key] ?? '';
      }
    }
    if (Object.keys(extraPatch).length > 0) patch.extra = extraPatch;
    if (!Object.keys(patch).length) return onClose();
    if (await a.run('PATCH', `/tickets/${t.id}`, { version, patch })) onClose();
  };

  const accept = (mine: boolean) => {
    if (!mine) {
      for (const c of clash) {
        if (c.field.startsWith('extra.')) {
          const key = c.field.slice(6);
          const cur = c.current ?? '';
          baseExtra[key] = cur;
          setExtraVals((prev) => ({ ...prev, [key]: cur }));
        } else {
          const cur = Array.isArray(c.current) ? c.current.join('，') : c.current ?? '';
          base[c.field] = cur;
          set({ [c.field]: cur });
        }
      }
    }
    setVersion(a.error!.details.version);
    a.reset();
  };
  const labelOf = (c: any) => c.field.startsWith('extra.') ? (c.label ?? vendorCfg.extraFields.find((f) => f.key === c.field.slice(6))?.label ?? c.field.slice(6)) : (c.field === 'sr' ? srLabel : FIELD[c.field] ?? c.field);
  const name = (c: any) => {
    if (c.field.startsWith('extra.')) return c.current ? String(c.current) : '空';
    const list = c.field === 'projectId' ? cat?.projects : c.field === 'siteId' ? cat?.sites : c.field.endsWith('Id') ? people : null;
    return list ? list.find((x: any) => x.id === c.current)?.name ?? '未指定' : Array.isArray(c.current) ? c.current.join('，') : String(c.current ?? '空');
  };

  return (
    <Dialog title="编辑工单" onClose={onClose} wide>
      <Form submit="保存" busy={a.busy} error={clash.length ? null : a.error} onSubmit={save}>
        <div className="grid">
          <Input label="标题" required maxLength={200} wide {...bind('title')} />
          <Input label={`厂商工单号（${srLabel}）`} required maxLength={80} {...bind('sr')} /><Input label="客户工单号" maxLength={80} {...bind('customerNo')} />
          <Select label="项目" required {...bind('projectId')}>{cat?.projects.filter((p: any) => p.active || p.id === t.projectId).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
          <Select label="机房" required {...bind('siteId')}>{cat?.sites.filter((p: any) => p.active || p.id === t.siteId).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
          <Area label="故障描述" rows={5} maxLength={10000} {...bind('description')} />
          <Input label="故障类型" hint="多个用逗号分开" {...bind('faultTypes')} />
          <Select label="优先级" {...bind('priority')} disabled={!t.allowed.editSla} hint={t.allowed.editSla ? '改优先级可能会重算 SLA' : '会影响 SLA，需要改时请找 TAM'}>{['P1', 'P2', 'P3', 'P4'].map((p) => <option key={p}>{p}</option>)}</Select><Check label="高危操作" {...check('highRisk')} />
          {['deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact'].map((k) => <Input key={k} label={FIELD[k]!} maxLength={k === 'contact' ? 200 : k.startsWith('device') || k === 'faultPosition' ? 100 : 50} {...bind(k)} />)}
          <Input label="SOP 链接" type="url" maxLength={1000} {...bind('sopUrl')} />
          <PersonSelect label="TAM" role="tam" people={people} {...bind('tamId')} /><PersonSelect label="二线支持" role="l2" people={people} {...bind('l2Id')} />
        </div>
        {(createDefs.length > 0 || Object.keys(baseExtra).some((k) => !createDefs.some((f) => f.key === k) && baseExtra[k])) && (
          <fieldset>
            <legend>自定义字段</legend>
            <div className="grid">
              <ExtraFieldsInputs defs={createDefs} values={extraVals} onChange={(key, val) => setExtraVals((prev) => ({ ...prev, [key]: val }))} />
              <LegacyExtraRows defs={vendorCfg.extraFields} data={t.extra} stage="create" />
            </div>
          </fieldset>
        )}
        {clash.length > 0 && <div className="note warn stack" role="alert"><p>你编辑期间，别人改了同样的内容：</p>
          <ul>{clash.map((c) => <li key={c.field}>{labelOf(c)}：{c.by}改成了“{name(c)}”</li>)}</ul>
          <span className="row"><Button onClick={() => accept(false)}>用对方的</Button><Button onClick={() => accept(true)}>用我的</Button></span></div>}
      </Form>
    </Dialog>
  );
}

const soonInput = () => toInput(new Date(Date.now() + 300_000));

/** 本地实现：离场并提交结果，支持自定义字段草稿留存、提交前检查缺失项与免审核提示（不改 dialogs.tsx）。 */
function VisitFinishDialog({ t, visit, onClose }: { t: any; visit: any; onClose: () => void }) {
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const finishDefs = vendor.extraFields.filter((f) => f.stage === 'finish' && f.active !== false);
  const a = useAction(vendor.reviewRequired ? '已提交，等二线审核' : '已提交，按厂商设置免审核');
  const key = `finish-${visit.id}`;
  const redo = visit.status === 'finished';
  const usable = t.parts.filter((p: any) => ['arrived', 'picked', 'used', 'unused'].includes(p.status) && p.badStatus !== 'returned' && !p.returnedAt);
  const photos = t.attachments.filter((x: any) => x.visitId === visit.id);
  const [first] = useState<Values>(() => {
    const baseExtra: Record<string, string> = {};
    if (visit.extra && typeof visit.extra === 'object') {
      for (const [k, val] of Object.entries(visit.extra)) baseExtra[k] = val === null || val === undefined ? '' : String(val);
    }
    const fresh = {
      result: visit.result ?? '', findings: visit.findings ?? '', actionTaken: visit.actionTaken ?? '', nextPlan: visit.nextPlan ?? '', at: '', note: '',
      extra: baseExtra,
      parts: Object.fromEntries(usable.map((p: any) => [p.id, { used: p.status === 'used' ? 'yes' : p.status === 'unused' ? 'no' : '', sn: p.sn ?? '', badSn: p.badSn ?? '', badPn: p.badPn ?? '', badReturn: p.badStatus ? p.badStatus !== 'not_required' : t.badPartReturn }])),
    };
    try {
      const d = JSON.parse(localStorage.getItem(key) ?? 'null');
      return d ? { ...fresh, ...d, extra: { ...fresh.extra, ...(d.extra ?? {}) }, parts: { ...fresh.parts, ...(d.parts ?? {}) } } : fresh;
    } catch { return fresh; }
  });
  const { v, set, bind } = useFields(first);
  useEffect(() => { if (v !== first) try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 存不下就算了，不影响提交 */ } }, [v]);
  const setPart = (id: number, patch: Values) => set({ parts: { ...v.parts, [id]: { ...v.parts[id], ...patch } } });
  const setExtra = (k: string, val: string) => set({ extra: { ...(v.extra ?? {}), [k]: val } });
  const missing = computeVisitMissing({ vendor, visit, photos, parts: t.parts, draft: v });
  const missingKinds = [...new Set(missing.map((m) => m.kind).filter(Boolean))] as RequiredPhotoKind[];
  const save = async () => {
    const parts = usable.filter((p: any) => v.parts[p.id]?.used).map((p: any) => {
      const x = v.parts[p.id];
      return x.used === 'yes' ? { id: p.id, used: true, sn: x.sn, badSn: x.badSn, badPn: x.badPn, badReturn: !!x.badReturn } : { id: p.id, used: false };
    });
    const extraPayload: Record<string, string> = {};
    for (const f of finishDefs) {
      const val = ((v.extra ?? {})[f.key] ?? '').trim();
      if (val) extraPayload[f.key] = val;
    }
    const ok = await a.run('POST', `/tickets/${t.id}/visits/${visit.id}/finish`, {
      result: v.result, findings: v.findings, actionTaken: v.actionTaken, nextPlan: v.nextPlan, parts,
      ...(finishDefs.length > 0 ? { extra: extraPayload } : {}),
      ...(redo ? {} : { at: timeOr(v.at), note: v.note }),
    });
    if (ok) { localStorage.removeItem(key); onClose(); }
  };
  return (
    <Dialog title={redo ? '补充后重新提交' : '离场并提交结果'} onClose={onClose} dirty={false}>
      <Form submit={redo ? '重新提交审核' : vendor.reviewRequired ? '离场并提交' : '离场并自动通过'} busy={a.busy} error={a.error} onSubmit={save}>
        {redo && visit.reviewNote && <div className="note bad">退回原因：{visit.reviewNote}</div>}
        {!vendor.reviewRequired && <div className="note">按厂商设置免审核：提交前必须补齐必填项、照片与 SN。</div>}
        {missing.length > 0 && (
          <div className="note warn stack tight" role="status">
            <b>当前还缺：</b>
            <ul className="checks">{missing.map((m) => <li key={m.label} className="bad">✕ {m.label}：缺</li>)}</ul>
            {missingKinds.length > 0 && (
              <div className="row">{missingKinds.map((k) => (
                <Upload key={k} ticketId={t.id} visitId={visit.id} kind={k} label={`上传${PHOTO_KIND_LABEL[k]}`} />
              ))}</div>
            )}
          </div>
        )}
        <fieldset><legend>处理结果</legend><div className="choice">
          {[['fixed', '已修好'], ['revisit', '需要再次上门']].map(([k, label]) => <label key={k}><input type="radio" name="result" required value={k} checked={v.result === k} onChange={() => set({ result: k })} />{label}</label>)}</div></fieldset>
        <Area label="故障情况" required maxLength={5000} {...bind('findings')} />
        <Area label={v.result === 'revisit' ? '这次做了什么' : '解决方案'} required={v.result === 'fixed'} maxLength={5000} {...bind('actionTaken')} />
        {v.result === 'revisit' && <Area label="下步计划" required maxLength={2000} {...bind('nextPlan')} />}
        {(finishDefs.length > 0 || (visit.extra && Object.keys(visit.extra).some((k) => !finishDefs.some((f) => f.key === k)))) && (
          <fieldset><legend>离场补充信息</legend>
            <div className="grid">
              <ExtraFieldsInputs defs={finishDefs} values={v.extra ?? {}} onChange={setExtra} prefix="finish_extra" />
              <LegacyExtraRows defs={vendor.extraFields} data={visit.extra} stage="finish" />
            </div>
          </fieldset>
        )}
        {usable.map((p: any) => { const x = v.parts[p.id] ?? {}; return (
          <fieldset key={p.id}><legend>{p.name}{p.pn && ` ${p.pn}`}{p.qty > 1 && ` × ${p.qty}`}</legend>
            <div className="choice">{[['yes', '用了'], ['no', '没用']].map(([k, label]) => <label key={k}><input type="radio" name={`p${p.id}`} value={k} required={v.result === 'fixed' && p.status === 'picked'} checked={x.used === k} onChange={() => setPart(p.id, { used: k })} />{label}</label>)}</div>
            {x.used === 'yes' && <div className="grid">
              <Input label="新件 SN" required={!vendor.reviewRequired && vendor.requireNewSn} maxLength={100} value={x.sn ?? ''} onChange={(e) => setPart(p.id, { sn: e.target.value })} />
              <Input label="坏件 SN" required={!vendor.reviewRequired && vendor.requireBadSn && !!x.badReturn} maxLength={100} value={x.badSn ?? ''} onChange={(e) => setPart(p.id, { badSn: e.target.value })} />
              <Input label="坏件 PN" maxLength={100} value={x.badPn ?? ''} onChange={(e) => setPart(p.id, { badPn: e.target.value })} />
              <Check label="坏件要归还" checked={!!x.badReturn} onChange={(e) => setPart(p.id, { badReturn: e.target.checked })} /></div>}
          </fieldset>); })}
        {!redo && <details><summary>离场时间不是现在</summary><div className="grid"><Input label="实际离场时间" type="datetime-local" max={soonInput()} {...bind('at')} /><Input label="补登原因" required={!!v.at} maxLength={500} {...bind('note')} /></div></details>}
      </Form>
    </Dialog>
  );
}
