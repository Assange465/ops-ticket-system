import { useState, type CSSProperties, type ReactNode } from 'react';
import { PencilIcon } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { cardOf, outlook, paused } from '../board.ts';
import { crewNames } from '../crewData.ts';
import { BadToDialog, CopyButton, EditDialog, FIELD, HandleDialog, PartDialog, pickupText, ReturnDialog, SlaDialog, StuckDialog } from '../dialogs.tsx';
import { DEFAULT_VENDOR_CONFIG, Form, ReasonDialog, timeOr, useFields, type VendorConfig } from '../form.tsx';
import { BAD, byWhom, fmt, goodState, inline, PART, STATUS } from '../format.ts';
import { LeaveGuard } from '../LeaveGuard.tsx';
import { cn } from '../lib/utils.ts';
import { Gallery, Upload } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { StatusInfo } from '../StatusBar.tsx';
import { hasSop, SopLinks, SopUpload } from '../Sop.tsx';
import { BatchBar, useBatch, type Nav } from '../ticket/Batch.tsx';
import { pickIds, usePick } from '../ticket/field.tsx';
import { More } from '../ticket/More.tsx';
import { Next, shownItems } from '../ticket/Next.tsx';
import { splitPhones } from '../ticket/phones.ts';
import { Progress } from '../ticket/Progress.tsx';
import { planOf, type Plan } from '../ticket/tasks.ts';
import { usePhone } from '../ticket/usePhone.ts';
import { Kv, Visits } from '../ticket/Visits.tsx';
import { VendorAnalysis } from '../VendorAnalysis.tsx';
import { MessageDialog } from '../MessageDialog.tsx';
import { AccessFor } from '../AccessFor.tsx';
import { TicketContacts } from '../TicketContacts.tsx';
import { TicketTodos } from '../ManualTodos.tsx';
import { KnowledgeFor } from '../KnowledgeFor.tsx';
import { btn, Button, Dialog, ErrorNote, Input, Loading, Sla, toast } from '../ui.tsx';
import { copyText } from '../copy.ts';
import { rangeOf } from '../rack.ts';
import { FaultIcon, Rack, SlaBar, SlaLeft, Who } from '../visual.tsx';

type Open = (d: ReactNode) => void;
const RESULT: Record<string, string> = { fixed: '已修好', revisit: '需要再次上门' };

export function Ticket() {
  const id = Number(useParams().id);
  const nav = useBatch(id);
  // 换一张工单时全部重新开始，没有保存的处理记录不会带到另一张
  return <LeaveGuard key={id} fields={['comment', 'edit']} always><Page id={id} nav={nav} /></LeaveGuard>;
}
/** 工作台右边打开的工单，和单独打开是同一个 */
export const TicketPane = ({ id, nav }: { id: number; nav: Nav }) => <LeaveGuard fields={['comment', 'edit']} always><Page id={id} nav={nav} /></LeaveGuard>;

/** 一块。o 是只有一列时排第几；两列时各排各的。没有内容的自己不占地方 */
const Part = ({ o, children }: { o: number; children: ReactNode }) => <div className="ticket-part" style={{ '--o': o } as CSSProperties}>{children}</div>;

/**
 * 各部分的位置见 docs/usage-logic.md。从上到下是：这是什么单、还剩多久、现在要做什么、上门经过，其余在下面和右边。
 * 只做二线的人先看第几次上门、以前查到什么。
 */
function Page({ id, nav }: { id: number; nav: Nav }) {
  const s = useSession();
  const { data: t, error, refetch } = useApi(`/tickets/${id}`);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const phone = usePhone();
  const bar = !nav.pane && <BatchBar id={id} nav={nav} />;
  if (!t) return <div className={nav.pane ? '' : 'bleed'}>{bar}<Loading error={error} retry={refetch} /></div>;
  const close = () => setDialog(null);
  const plan = planOf(t, s.user);
  const p = { t, plan, open: setDialog, close };
  const has = (...roles: string[]) => s.user.roles.some((r) => roles.includes(r));
  const tech = has('l2') && !has('admin', 'tam', 'keeper'), l1 = !has('admin', 'tam', 'keeper', 'l2');
  const top = <><Head {...p} nav={nav} plans={!tech} /><Next {...p} nav={nav} /></>;
  const visits = <Visits {...p} card={tech} />, parts = <Parts {...p} />, analysis = <div id="analysis" tabIndex={-1} className="outline-none empty:hidden"><VendorAnalysis t={t} /></div>;
  const device = <Device t={t} />, know = <KnowledgeFor ticketId={t.id} />;
  const end = <>
    <Part o={12}><Closures {...p} /></Part>
    <Part o={13}><Progress t={t} folded={phone} /></Part>
    <Part o={14}><Files t={t} /></Part>
    <Part o={18}><History t={t} /></Part></>;
  const people = <>
    <Part o={7}><TicketContacts ticketId={t.id} /></Part>
    <Part o={8}><AccessFor ticketId={t.id} /></Part>
    <Part o={9}><TicketTodos t={t} /></Part></>;
  const info = <><Part o={15}><Time t={t} open={setDialog} close={close} phone={phone} /></Part><Part o={16}><Info t={t} phone={phone} /></Part><Part o={17}><Same t={t} phone={phone} /></Part></>;
  return (
    <div className={nav.pane ? '' : 'bleed mx-auto flex w-full max-w-6xl flex-col'}>
      {bar}
      <article aria-label={`工单 ${t.number}`} className={cn('flex flex-col gap-panel', !nav.pane && 'p-panel pb-page max-md:p-box max-md:pb-page')}>
        {!tech && <div className="flex flex-col gap-box">{top}</div>}
        <div className={cn('ticket-flow', nav.pane && 'in-pane', tech && 'has-top')}>
          <div className="ticket-col">
            {tech && <div className="ticket-top flex flex-col gap-box">{top}</div>}
            {tech ? <div className="ticket-top" style={{ '--o': 1 } as CSSProperties}>{visits}</div> : <Part o={2}>{visits}</Part>}
            <Part o={3}>{parts}</Part>
            {!tech && <Part o={5}>{analysis}</Part>}
            {end}
          </div>
          <div className="ticket-col ticket-side">
            {tech && <Part o={2}>{analysis}</Part>}
            <Part o={tech ? 2 : l1 ? 1 : 4}>{device}</Part>
            <Part o={6}>{know}</Part>
            {people}
            {info}
          </div>
        </div>
      </article>
      {!nav.pane && <StatusInfo><span className="num">{t.sr}</span><span>{STATUS[t.status]}</span>{t.slaDueAt && <span>截止 {fmt(t.slaDueAt)}</span>}<Sla state={t.slaState} due={t.slaDueAt} /></StatusInfo>}
      {dialog}
    </div>
  );
}
type P = { t: any; open: Open; close: () => void };
type Q = P & { plan: Plan };

function Steps({ t }: { t: any }) {
  return <ol aria-label="进度" className="flex flex-wrap items-center gap-tie text-xs leading-5">{t.steps.map((s: any, i: number) => (
    <li key={s.key} aria-current={s.state === 'current' ? 'step' : undefined} className="flex items-center gap-tie whitespace-nowrap">{i > 0 && <span aria-hidden className="text-muted-foreground">›</span>}
      <span className={s.state === 'current' ? 'rounded-sm bg-selected px-cell font-semibold text-brand-deep' : s.state === 'done' ? '' : 'text-muted-foreground'}>{s.label}{s.state === 'done' && <span className="sr-only">（做完了）</span>}{s.state === 'skipped' && '（不需要）'}</span></li>))}</ol>;
}

/** plans：写出照现在的安排来不来得及。派人的人要看，二线不用 */
function Head({ t, plan, open, close, nav, plans }: Q & { nav: Nav; plans: boolean }) {
  const s = useSession();
  // 危险的放在最后
  const menu = [
    nav.pane && <Link key="page" className={btn()} to={`/tickets/${t.id}`}>单独打开这张工单</Link>,
    <Button key="message" onClick={() => open(<MessageDialog ticketId={t.id} onClose={close} />)}>复制对外消息</Button>,
    s.can.create && <Link key="copy" className={btn()} to={`/tickets/new?from=${t.id}`}>照这张再建一张</Link>,
    t.allowed.stuck && !t.stuck && <Button key="stuck" onClick={() => open(<StuckDialog t={t} onClose={close} />)}>卡单或转单</Button>,
    t.allowed.reopen && <Button key="reopen" onClick={() => open(<ReasonDialog title="重新打开工单" submit="重新打开" url={`/tickets/${t.id}/reopen`} done="已重新打开" onClose={close}><p>已登记的上门、备件和审核都会保留。</p></ReasonDialog>)}>重新打开</Button>,
    t.allowed.cancel && <Button key="cancel" kind="danger" onClick={() => open(<ReasonDialog title="取消工单" submit="取消工单" danger url={`/tickets/${t.id}/cancel`} done="工单已取消" onClose={close}><p>取消后不能恢复，已安排的上门会一起取消。</p></ReasonDialog>)}>取消工单</Button>,
  ].filter(Boolean);
  const live = !t.closedAt && !t.cancelledAt;
  const now = cardOf(t), look = plans && live && !paused(now) ? outlook(now) : null;
  const Title = nav.pane ? 'h2' : 'h1';
  return (
    <header>
      <div className="flex items-start gap-item"><FaultIcon t={t} big />
        <div className="flex-1"><div className="flex items-start justify-between gap-item"><Title className="text-title">{t.summary}，{[t.siteName, t.rack].filter(Boolean).join(' ')}</Title>
          <div className="-my-tie flex shrink-0 items-center">
            {t.allowed.edit && <Button kind="quiet" size="sm" onClick={() => open(<EditDialog t={t} onClose={close} />)}><PencilIcon /><span className="max-md:sr-only">编辑</span></Button>}
            <More dots>{menu}</More>
          </div></div>
          <p className="text-muted-foreground">{t.srLabel ?? 'SR'} {t.sr}，工单号 {t.number}，{t.projectName}，<b className="text-foreground">{STATUS[t.status]}</b>{t.highRisk && <b className="text-foreground">，高危操作</b>}</p></div></div>
      <div className="mt-field mb-item flex items-center gap-field"><SlaBar t={t} big className="flex-1" /><div className="shrink-0 text-seq">{live || t.slaState !== 'none' ? <SlaLeft t={t} big /> : null}</div></div>
      <Steps t={t} />
      {look && <p className="mt-item">照现在的安排：<span className={look.bad ? 'font-semibold text-destructive' : undefined}>{look.text}</span></p>}
      {t.description && <p className="prose-w mt-item line-clamp-3 whitespace-pre-line" title={t.description}>{t.description}</p>}
      {t.stuck && <div className="note warn mt-item"><span><b>{t.stuck === 'stuck' ? '卡单' : '已转单'}</b>：{t.stuckReason}。{t.followUpName}跟进，下次 {fmt(t.nextFollowUpAt)}</span>
        {t.allowed.stuck && !plan.todo.some((i) => i.kind === 'follow_up') && <span className="row"><Button size="sm" onClick={() => open(<StuckDialog t={t} onClose={close} />)}>更新</Button><Unstick t={t} /></span>}</div>}
      {t.cancelledAt && <div className="note bad mt-item">{fmt(t.cancelledAt)} 取消：{t.cancelReason}</div>}
    </header>
  );
}
function Unstick({ t }: { t: any }) {
  const a = useAction('已解除');
  return <Button size="sm" busy={a.busy} onClick={() => a.run('POST', `/tickets/${t.id}/stuck`, { stuck: null })}>解除</Button>;
}
export const Row = ({ k, children }: { k: string; children: ReactNode }) => <><dt>{k}</dt><dd className="pre">{children}</dd></>;

export function Parts({ t, plan, open, close }: Q) {
  const s = useSession();
  const pick = usePick(t, open, close);
  const live = !t.closedAt && !t.cancelledAt;
  // “下一步”里已经有按钮的，这里不再重复
  const picks = plan.field ? pickIds(t, plan.field.step) : [];
  const above = shownItems(plan).map((i) => i.key);
  const ask = t.allowed.requestPart && <Button size="sm" onClick={() => open(<PartDialog t={t} onClose={close} />)}>申请备件</Button>;
  if (!t.parts.length) return <section className="panel"><header><h2>备件</h2>{ask}</header><p className="text-muted-foreground">没有用到备件</p></section>;
  return (
    <section className="panel"><header><h2>备件</h2>{ask}</header>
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
    <details className="panel"><summary><h2>附件</h2>（{rest.length}）{t.attachments.length > rest.length && <small>另有 {t.attachments.length - rest.length} 个在上门记录里</small>}</summary>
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
    <details className="panel"><summary><h2>修改记录</h2>（{t.history.length}）</summary>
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

const Small = ({ k, children }: { k: string; children: ReactNode }) => <div><dt className="text-xs leading-5">{k}</dt><dd>{children}</dd></div>;
/** 设备：左边文字，右边机柜图。同一个机柜里登记过的别的设备画成灰色，只有看得到设备档案的人才有 */
function Device({ t }: { t: any }) {
  const s = useSession();
  const office = s.user.roles.some((r) => r !== 'l1');
  const draw = !!rangeOf(t.uPosition);
  const near: any[] = useApi(office && draw && t.rack ? `/devices?${new URLSearchParams({ q: t.rack, site: String(t.siteId) })}` : null).data?.rows ?? [];
  const others = near.filter((d) => d.rack === t.rack && (d.room ?? null) === (t.room ?? null) && d.sn?.toUpperCase() !== t.deviceSn?.toUpperCase());
  return (
    <section className="panel"><header><h2>设备</h2></header>
      <div className="flex items-start justify-between gap-item"><dl className="flex flex-1 flex-col gap-item">
        <Small k="SN"><Copy v={t.deviceSn} /></Small>{t.deviceModel && <Small k="型号">{t.deviceModel}</Small>}
        <Small k="位置">{[t.room, t.rack && `机柜 ${t.rack}`].filter(Boolean).join('，') || '未填写'}</Small>
        {t.uPosition && <Small k="U 位">{draw ? `${String(t.uPosition).replace(/u/gi, '').trim()}U` : t.uPosition}</Small>}{t.faultPosition && <Small k="故障部件">{t.faultPosition}</Small>}
      </dl>{draw && <Rack rack={t.rack} u={t.uPosition} others={others} />}</div>
      <dl className="mt-field flex flex-col gap-tie border-t pt-cell">
        <Kv wide k="机房">{t.siteName}（{t.country}）</Kv>
        {t.siteAddress && <Kv wide k="地址"><Copy v={t.siteAddress} words /></Kv>}
        {(t.siteContact || t.contact) && <Kv wide k="联系人"><Contact text={[t.contact, t.siteContact].filter(Boolean).join('；')} /></Kv>}
        {(hasSop(t) || t.allowed.edit) && <Kv wide k="SOP">{hasSop(t) && <SopLinks t={t} />}{t.allowed.edit && <SopUpload ticketId={t.id} />}</Kv>}
      </dl></section>
  );
}

function Time({ t, open, close, phone }: P & { phone: boolean }) {
  return (
    <details className="panel" open={!phone}><summary><h2>SLA 截止时间</h2></summary><dl className="flex flex-col gap-tie">
      <Kv wide k="截止">{fmt(t.slaDueAt) || '没有'}<small className="block">{t.slaDueAt && (t.slaDueFixed || !t.slaPolicyId) ? '手工填写或导入的，不会自动变' : t.slaCode ? `${t.slaSourceLabel} ${t.slaCode} 算出` : '客户还没有设 SLA 规则'}</small></Kv>
      {t.slaStop && <Kv wide k="停表">{t.slaStop === 'resolved' ? '现场修好时间' : '确认结单时间'}</Kv>}
      <Kv wide k="报修">{fmt(t.reportedAt)}</Kv>
      {t.completedAt && <Kv wide k="修好">{fmt(t.completedAt)}</Kv>}{t.closedAt && <Kv wide k="结单">{fmt(t.closedAt)}，{t.closedByName}</Kv>}
      {t.overtimeCategory && <Kv wide k="超时原因">{t.overtimeCategory}{t.overtimeReason && `：${t.overtimeReason}`}</Kv>}{t.slaExempt && <Kv wide k="豁免">{t.exemptReason}</Kv>}
      {t.closeOverrideReason && <Kv wide k="提前结单">{t.closeOverrideReason}</Kv>}</dl>
      {t.allowed.editSla && <Button size="sm" className="mt-item" onClick={() => open(<SlaDialog t={t} onClose={close} />)}>修改截止时间</Button>}</details>
  );
}

function Info({ t, phone }: { t: any; phone: boolean }) {
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const srLabel = vendor.srLabel || 'SR';
  const createDefs = vendor.extraFields.filter((f) => f.stage === 'create' && f.active !== false);
  const labelMap = new Map(vendor.extraFields.map((f) => [f.key, f.label]));
  const extraEntries = t.extra && typeof t.extra === 'object'
    ? Object.entries(t.extra).filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
    : [];
  return (
    <details className="panel" open={!phone}><summary><h2>基本信息</h2></summary><dl className="flex flex-col gap-tie">
      <Kv wide k={srLabel}><Copy v={t.sr} /></Kv>{t.customerNo && <Kv wide k="客户单号"><Copy v={t.customerNo} /></Kv>}
      <Kv wide k="项目">{t.projectName}（{t.vendor}）</Kv>{t.endCustomer && <Kv wide k="客户">{t.endCustomer}</Kv>}
      {t.faultTypes.length > 0 && <Kv wide k="故障类型">{t.faultTypes.join('、')}</Kv>}
      <Kv wide k="TAM">{t.tamId ? <Who name={t.tamName} id={t.tamId} /> : '未指定'}</Kv><Kv wide k="二线">{t.l2Id ? <Who name={t.l2Name} id={t.l2Id} /> : '未指定'}</Kv><Kv wide k="建单">{t.createdByName ?? '系统'} {fmt(t.createdAt)}</Kv>
      {extraEntries.map(([k, val]) => {
        const isLegacy = !createDefs.some((f) => f.key === k);
        return <Kv wide key={k} k={labelMap.get(k) ?? k}>{String(val)}{isLegacy && <small>（已停用字段）</small>}</Kv>;
      })}
      {t.title && !t.description?.includes(t.title) && <Kv wide k="原标题">{t.title}</Kv>}
      {t.description && <Kv wide k="描述">{t.description}</Kv>}{t.resolution && <Kv wide k="解决方案">{t.resolution}</Kv>}</dl></details>
  );
}

function Same({ t, phone }: { t: any; phone: boolean }) {
  if (!t.related.length) return null;
  return (
    <details className="panel" open={!phone}><summary><h2>这台设备的其他工单</h2>（{t.related.length}）</summary>
      <ul className="lines">{t.related.map((r: any) => <li key={r.id}><div><Link to={`/tickets/${r.id}`}>{r.summary}</Link><div><small>{fmt(r.reportedAt)}，{STATUS[r.status]}</small></div></div></li>)}</ul></details>
  );
}
