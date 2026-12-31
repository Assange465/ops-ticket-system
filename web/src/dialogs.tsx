// 工单上的各种操作窗口。工单详情、我的上门、备件页共用。t 是 GET /tickets/:id 返回的工单。
import { useEffect, useState } from 'react';
import { useAction, useApi } from './api.ts';
import { Clashes, crewBody, CrewFields, draftOf, HoursFields, hoursBody, PlanFields, planMinutes, planOf } from './Crew.tsx';
import {
  computeVisitMissing, DEFAULT_VENDOR_CONFIG, ExtraFieldsInputs, findVendorConfig, Form, idOrNull, LegacyExtraRows, PersonSelect, PHOTO_KIND_LABEL,
  splitTags, timeOr, useFields, usePeople, type RequiredPhotoKind, type Values, type VendorConfig,
} from './form.tsx';
import { fmt, inline, isDiskName, PART, siteTime, span, toInput } from './format.ts';
import { Upload } from './Photos.tsx';
import { Phrases } from './Phrases.tsx';
import { useSession } from './session.tsx';
import { Area, Button, Check, Dialog, Input, Select } from './ui.tsx';
import { undoneItems, useChecklist, VisitChecklist } from './VisitChecklist.tsx';

type Props = { t: any; onClose: () => void };
const soon = () => toInput(new Date(Date.now() + 300_000));

export const FIELD: Record<string, string> = {
  sr: 'SR', customerNo: '客户工单号', projectId: '项目', siteId: '机房', title: '标题', description: '故障描述', faultTypes: '故障类型', priority: '优先级', highRisk: '高危操作',
  deviceSn: '设备 SN', deviceModel: '设备型号', room: '包间', rack: '机柜', uPosition: 'U 位', faultPosition: '故障部件位置', contact: '联系人', sopUrl: 'SOP 链接',
  reportedAt: '报修时间', slaPolicyId: 'SLA 规则', slaDueAt: 'SLA 截止', slaExempt: '超时豁免', exemptReason: '豁免原因', overtimeCategory: '超时原因', overtimeReason: '超时说明',
  tamId: 'TAM', l2Id: '二线支持', resolution: '解决方案', status: '状态', scheduledAt: '预约时间', plannedMinutes: '预计工时（分钟）', engineerId: '工程师', supportId: '现场支持', externalPeople: '外部人员',
  onsiteConfirmed: '驻场确认', workerCount: '工人数', workerConfirmed: '工人确认', workerNote: '工人备注', arrivedAt: '到场', leftAt: '离场', result: '结果', findings: '故障情况',
  actionTaken: '处理过程', nextPlan: '下步计划', checklistNote: '清单没做完的原因', reviewStatus: '审核', reviewNote: '审核意见', reviewedBy: '审核人', reviewedAt: '审核时间', cancelReason: '取消原因',
  eta: '预计到货', deliverTo: '送到', note: '备注', sn: '新件 SN', pn: 'PN', badSn: '坏件 SN', badPn: '坏件 PN', badStatus: '坏件', rmaNo: 'RMA', isDisk: '是硬盘', badToReason: '去向说明', handoverTo: '交给', handoverAt: '交接时间', handoverNote: '签收说明', returnTo: '退回到', vendorReturnedAt: '还给厂商的时间', stockItemId: '库存', pickedAt: '取件时间', pickedBy: '取件人',
  returnedAt: '归还时间', returnNote: '归还说明', closedAt: '结单时间', closedBy: '结单人', closeRequestedAt: '申请结单', completedAt: '修好时间', closeOverrideReason: '跳过检查的原因',
  stuck: '卡单', stuckReason: '卡单原因', followUpId: '跟进人', nextFollowUpAt: '下次跟进', cancelledAt: '取消时间', remoteResolved: '远程解决', slaAlerted: 'SLA 提醒', submittedAt: '我方提交', submitNote: '提交说明', nextStep: '下一步', updatedBy: '登记人',
};

const EDIT = ['sr', 'customerNo', 'title', 'description', 'priority', 'highRisk', 'deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact', 'sopUrl', 'projectId', 'siteId', 'tamId', 'l2Id'];

/** 只提交改过的字段。别人同时改了同一个字段时，逐项选择保留哪一个。 */
export function EditDialog({ t, onClose }: Props) {
  const a = useAction('已保存');
  const cat = useApi('/catalog').data;
  const people = usePeople();
  const [base] = useState(() => ({ ...Object.fromEntries(EDIT.map((k) => [k, t[k] ?? ''])), faultTypes: t.faultTypes.join('，') }) as Values);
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
  // 后来才加的必填字段，不能挡住旧工单修改别的内容，只有改了自定义字段才要求填齐
  const extraDirty = createDefs.some((f) => (extraVals[f.key] ?? '') !== (baseExtra[f.key] ?? ''));
  const shownDefs = createDefs.map((f) => ({ ...f, required: f.required && extraDirty }));
  const clash: any[] = a.error?.code === 'edit_conflict' ? a.error.details.fields : [];

  const save = async () => {
    const patch: Values = {};
    for (const k of EDIT) if (String(v[k] ?? '') !== String(base[k] ?? '')) patch[k] = k.endsWith('Id') ? idOrNull(v[k]) : v[k];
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
          <Select label="优先级" {...bind('priority')} disabled={!t.allowed.editSla} hint={t.allowed.editSla ? (t.slaDueAt && (t.slaDueFixed || !t.slaPolicyId) ? 'SLA 截止时间是手工填写或导入的，改优先级不会动它' : '改优先级可能会重算 SLA 截止时间') : '会影响 SLA，需要改时请找 TAM'}>{['P1', 'P2', 'P3', 'P4'].map((p) => <option key={p}>{p}</option>)}</Select><Check label="高危操作" {...check('highRisk')} />
          {['deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact'].map((k) => <Input key={k} label={FIELD[k]!} maxLength={k === 'contact' ? 200 : k.startsWith('device') || k === 'faultPosition' ? 100 : 50} {...bind(k)} />)}
          <Input label="SOP 链接" type="url" maxLength={1000} {...bind('sopUrl')} />
          <PersonSelect label="TAM" role="tam" people={people} {...bind('tamId')} /><PersonSelect label="二线支持" role="l2" people={people} {...bind('l2Id')} />
        </div>
        {(createDefs.length > 0 || Object.keys(baseExtra).some((k) => !createDefs.some((f) => f.key === k) && baseExtra[k])) && (
          <fieldset>
            <legend>自定义字段</legend>
            <div className="grid">
              <ExtraFieldsInputs defs={shownDefs} values={extraVals} onChange={(key, val) => setExtraVals((prev) => ({ ...prev, [key]: val }))} />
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

export function SlaDialog({ t, onClose }: Props) {
  const s = useSession();
  const a = useAction('SLA 已更新');
  const cat = useApi('/catalog').data;
  const first = { reportedAt: toInput(t.reportedAt), slaPolicyId: t.slaPolicyId ?? '', slaDueAt: toInput(t.slaDueAt), slaExempt: t.slaExempt, exemptReason: t.exemptReason ?? '', overtimeCategory: t.overtimeCategory ?? '', overtimeReason: t.overtimeReason ?? '' };
  const { v, bind, check } = useFields({ ...first, reason: '' });
  const changed = (k: keyof typeof first) => String(v[k]) !== String(first[k]);
  const needReason = changed('reportedAt') || changed('slaPolicyId') || changed('slaDueAt');
  const save = async () => {
    const patch: Values = {};
    if (changed('reportedAt')) patch.reportedAt = timeOr(v.reportedAt);
    if (changed('slaPolicyId')) patch.slaPolicyId = idOrNull(v.slaPolicyId);
    if (changed('slaDueAt')) patch.slaDueAt = timeOr(v.slaDueAt) ?? null;
    if (changed('slaExempt')) patch.slaExempt = v.slaExempt;
    if (changed('exemptReason')) patch.exemptReason = v.exemptReason;
    if (changed('overtimeCategory')) patch.overtimeCategory = v.overtimeCategory || null;
    if (changed('overtimeReason')) patch.overtimeReason = v.overtimeReason;
    if (!Object.keys(patch).length) return onClose();
    if (await a.run('PATCH', `/tickets/${t.id}`, { version: t.version, reason: v.reason, patch })) onClose();
  };
  return (
    <Dialog title="SLA 与超时" onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <Input label="报修时间" type="datetime-local" required {...bind('reportedAt')} />
        <Select label="SLA 规则" {...bind('slaPolicyId')} hint="选了具体规则后，改项目或优先级不会换掉它"><option value="">{t.slaPolicyId ? '自动：按项目或客户的规则' : '没有使用规则'}</option>{cat?.slaPolicies.map((p: any) => <option key={p.id} value={p.id}>{p.code}{p.note && `：${p.note}`}</option>)}</Select>
        <Input label="SLA 截止" type="datetime-local" {...bind('slaDueAt')} hint={t.slaDueAt && (t.slaDueFixed || !t.slaPolicyId) ? '现在的时间是手工填写或导入的，改优先级、报修时间不会动它。改选规则或清空这里，就重新按规则计算' : '改报修时间、优先级或规则时会自动重算。在这里填写后，就一直用填写的'} />
        {needReason && <Area label="修改原因" required maxLength={500} {...bind('reason')} />}
        <Select label="超时原因" {...bind('overtimeCategory')}><option value="">未填写</option>{s.settings.overtimeCategories.map((c) => <option key={c}>{c}</option>)}</Select>
        <Area label="超时说明" maxLength={1000} {...bind('overtimeReason')} />
        <Check label="超时豁免，不计入达成率" {...check('slaExempt')} />
        {v.slaExempt && <Area label="豁免原因" required maxLength={500} {...bind('exemptReason')} />}
      </Form>
    </Dialog>
  );
}

/** 新预约，或修改还没到场的预约 */
export function VisitDialog({ t, visit, onClose }: Props & { visit?: any }) {
  const a = useAction(visit ? '预约已更新，相关人员会收到通知' : '已派单，工程师会收到通知');
  const again = !visit && t.visits.some((v: any) => v.status === 'finished');
  const last = t.visits.filter((v: any) => v.status === 'finished').at(-1);
  const { v, set, bind, check } = useFields({
    scheduledAt: toInput(visit?.scheduledAt), crew: draftOf(visit, t.l2Id), plan: planOf(visit?.plannedMinutes), externalPeople: visit?.externalPeople ?? '',
    onsiteConfirmed: visit?.onsiteConfirmed ?? false, workerCount: visit?.workerCount ?? 0, workerConfirmed: visit?.workerConfirmed ?? false, workerNote: visit?.workerNote ?? '', reason: again ? last?.nextPlan ?? '' : '', changeNote: '',
  });
  const at = timeOr(v.scheduledAt);
  const crew = crewBody(v.crew);
  const moved = visit && v.scheduledAt !== toInput(visit.scheduledAt);
  // 填的是系统时间，机房在别的时区时把当地时间一起写出来，免得约错
  const local = v.scheduledAt && siteTime(at, t.siteTimezone);
  const hint = [local && `机房${local}`, t.slaDueAt && `SLA 截止 ${fmt(t.slaDueAt)}${siteTime(t.slaDueAt, t.siteTimezone) && `（${siteTime(t.slaDueAt, t.siteTimezone)}）`}`].filter(Boolean).join('；') || undefined;
  const save = async () => {
    const body: Values = {
      crew, plannedMinutes: planMinutes(v.plan), externalPeople: v.externalPeople, onsiteConfirmed: v.onsiteConfirmed,
      workerCount: Number(v.workerCount) || 0, workerConfirmed: v.workerConfirmed, workerNote: v.workerNote,
    };
    if (!visit || moved) body.scheduledAt = at ?? null;
    const ok = visit ? await a.run('PATCH', `/tickets/${t.id}/visits/${visit.id}`, { ...body, changeNote: v.changeNote })
      : await a.run('POST', `/tickets/${t.id}/visits`, { ...body, reason: v.reason });
    if (ok) onClose();
  };
  const waiting = t.parts.filter((p: any) => ['requested', 'shortage', 'in_transit'].includes(p.status) && !(p.status === 'in_transit' && p.deliverTo === 'site'));
  return (
    <Dialog title={visit ? `修改第 ${visit.seq} 次上门` : '预约上门'} onClose={onClose}>
      <Form submit={visit ? '保存' : '派单'} busy={a.busy} error={a.error} onSubmit={save}>
        {waiting.length > 0 && <div className="note warn">备件还没到：{waiting.map((p: any) => `${p.name}（${PART[p.status]}${p.eta ? `，预计 ${fmt(p.eta)}` : ''}）`).join('、')}</div>}
        <div className="grid">
          <Input label="上门时间" type="datetime-local" {...bind('scheduledAt')} hint={hint} />
          <PlanFields value={v.plan} onChange={(plan) => set({ plan })} at={at} />
        </div>
        <CrewFields value={v.crew} onChange={(x) => set({ crew: x })} at={at} />
        <Clashes userIds={crew.filter((c) => c.role !== 'support').map((c) => c.userId)} at={at} minutes={planMinutes(v.plan)} visitId={visit?.id} />
        <div className="grid">
          <Input label="外部人员" maxLength={200} placeholder="没有账号的同行人员" {...bind('externalPeople')} />
          <Input label="需要工人" type="number" min={0} max={99} {...bind('workerCount')} hint={t.workerContact ? `${t.workerChannel ?? '联系'}：${t.workerContact}` : undefined} />
          {Number(v.workerCount) > 0 && <Input label="工人备注" maxLength={500} {...bind('workerNote')} />}
        </div>
        {again && <Area label="再次上门的原因" required maxLength={500} {...bind('reason')} />}
        {t.onsiteConfirmRequired && <Check label="驻场已确认可以进场" {...check('onsiteConfirmed')} />}
        {Number(v.workerCount) > 0 && <Check label="工人已确认" {...check('workerConfirmed')} />}
        {moved && <><div className="note warn">改时间后，请重新和驻场、工人确认，并核对上面的勾选。</div><Input label="改约原因" maxLength={500} {...bind('changeNote')} /></>}
      </Form>
    </Dialog>
  );
}

export function ArriveDialog({ t, visit, onClose }: Props & { visit: any }) {
  const a = useAction('已登记到场');
  const { v, bind } = useFields({ at: '', note: '' });
  return (
    <Dialog title="补登到场时间" onClose={onClose}>
      <Form submit="登记到场" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/visits/${visit.id}/arrive`, { at: timeOr(v.at), note: v.note })) onClose(); }}>
        <Input label="实际到场时间" type="datetime-local" required max={soon()} {...bind('at')} />
        <Area label="补登原因" required maxLength={500} {...bind('note')} />
      </Form>
    </Dialog>
  );
}

/** 到场、离场时间登记错了时更正。原来的时间留在修改记录里。 */
export function TimesDialog({ t, visit, onClose }: Props & { visit: any }) {
  const a = useAction('时间已更正');
  const first = { arrivedAt: toInput(visit.arrivedAt), leftAt: visit.leftAt ? toInput(visit.leftAt) : '', reason: '' };
  const { v, bind } = useFields(first);
  const changed = (k: 'arrivedAt' | 'leftAt') => (v[k] && v[k] !== first[k] ? timeOr(v[k]) : undefined);
  return (
    <Dialog title={`更正第 ${visit.seq} 次上门的时间`} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/visits/${visit.id}/times`, { arrivedAt: changed('arrivedAt'), leftAt: changed('leftAt'), reason: v.reason })) onClose(); }}>
        <Input label="实际到场时间" type="datetime-local" required max={soon()} {...bind('arrivedAt')} />
        {visit.leftAt && <Input label="实际离场时间" type="datetime-local" required max={soon()} {...bind('leftAt')} />}
        <Area label="更正原因" required maxLength={500} {...bind('reason')} />
      </Form>
    </Dialog>
  );
}

// ---------- 坏件去向 ----------

const BAD_TO: [string, string][] = [['pending_return', '带回，交给库管'], ['left_onsite', '留在客户现场'], ['not_required', '不用归还']];
const defaultBadTo = (t: any, p: any) => (p.isDisk && t.badDiskStays ? 'left_onsite' : t.badPartReturn ? 'pending_return' : 'not_required');
const badToBody = (x: Values) => ({
  badTo: x.badTo || undefined, reason: x.reason || undefined,
  ...(x.badTo === 'left_onsite' ? { handoverTo: x.handoverTo, handoverAt: timeOr(x.handoverAt), handoverNote: x.handoverNote } : {}),
});
/** 一件时是普通输入框，扫码枪回车不会换行；多件时每行一个 */
function SnInput({ label, qty, value, onChange, required, autoFocus, hint }: { label: string; qty: number; value: string; onChange: (v: string) => void; required?: boolean; autoFocus?: boolean; hint?: string }) {
  const n = value.split('\n').filter((x) => x.trim()).length;
  return qty > 1
    ? <Area label={label} wide={false} rows={Math.min(qty, 6)} required={required} autoFocus={autoFocus} value={value} hint={`每行一个，共 ${qty} 个，已填 ${n} 个`} onChange={(e) => onChange(e.target.value)} />
    : <Input label={label} maxLength={100} required={required} autoFocus={autoFocus} value={value} hint={hint} onChange={(e) => onChange(e.target.value)} />;
}
/** 选坏件怎么处理。留在现场要写明交给谁，并有签收照片或说明 */
function BadToFields({ t, part, visitId, x, set, options = BAD_TO, needReason }: { t: any; part: any; visitId?: number; x: Values; set: (patch: Values) => void; options?: [string, string][]; needReason?: boolean }) {
  const photo = t.attachments.some((a: any) => a.kind === 'handover');
  const against = x.badTo === 'pending_return' && defaultBadTo(t, part) === 'left_onsite';
  return (
    <>
      <div className="field"><label>坏件怎么处理<span className="req" aria-hidden> *</span></label>
        <div className="choice">{options.map(([k, label]) => <label key={k}><input type="radio" name={`bad${part.id}`} value={k} required checked={x.badTo === k} onChange={() => set({ badTo: k })} />{label}</label>)}</div></div>
      {(against || needReason) && <Input label="原因" required maxLength={500} hint={against ? '按项目要求，坏硬盘应该留在客户现场' : undefined} value={x.reason ?? ''} onChange={(e) => set({ reason: e.target.value })} />}
      {x.badTo === 'left_onsite' && <>
        <div className="grid"><Input label="交给了谁" required maxLength={100} placeholder="例如驻场人员姓名" value={x.handoverTo ?? ''} onChange={(e) => set({ handoverTo: e.target.value })} />
          <Input label="交接时间" type="datetime-local" required max={soon()} value={x.handoverAt ?? ''} onChange={(e) => set({ handoverAt: e.target.value })} />
          <Input label="签收说明" wide required={!photo} maxLength={500} hint={photo ? '已有签收照片，可以不填' : '没有签收照片时必须填写'} value={x.handoverNote ?? ''} onChange={(e) => set({ handoverNote: e.target.value })} /></div>
        <div><Upload ticketId={t.id} visitId={visitId} kind="handover" label={photo ? '再传一张签收照片' : '上传签收照片'} /></div></>}
    </>
  );
}

/** 离场以后改坏件去向，例如客户后来又让带走 */
export function BadToDialog({ t: opened, part, onClose }: Props & { part: any }) {
  const t = useApi(`/tickets/${opened.id}`).data ?? opened; // 上传签收照片后要能看到
  const a = useAction('坏件去向已更新');
  const options = BAD_TO.filter(([k]) => k !== part.badStatus);
  const { v, set } = useFields({ badTo: options.length === 1 ? options[0]![0] : '', reason: '', badSn: part.badSn ?? '', handoverTo: '', handoverAt: toInput(new Date()), handoverNote: '' });
  return (
    <Dialog title={`改坏件去向：${part.name}`} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/parts/${part.id}/bad-to`, { ...badToBody(v), badSn: v.badSn })) onClose(); }}>
        <BadToFields t={t} part={part} x={v} set={set} options={options} needReason />
        <SnInput label="坏件 SN" qty={part.qty} value={v.badSn} onChange={(badSn) => set({ badSn })} />
      </Form>
    </Dialog>
  );
}

// ---------- 领件 ----------

export const pickupText = (p: any) => [
  `工单：${p.number}`, `备件：${p.name}${p.qty > 1 ? ` × ${p.qty}` : ''}`, p.pn && `PN：${p.pn}`, `SN：${inline(p.sn)}`, `领件人：${p.pickedByName}`, `时间：${fmt(p.pickedAt)}`,
].filter(Boolean).join('\n');
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState('');
  // 用 http 打开时没有剪贴板接口，把内容显示出来让人自己复制
  const copy = () => { if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => { setState('done'); setTimeout(() => setState(''), 1500); }, () => setState('show')); else setState('show'); };
  return <><Button onClick={copy}>{state === 'done' ? '已复制' : label}</Button>{state === 'show' && <textarea className="wide" readOnly rows={6} aria-label={label} value={text} onFocus={(e) => e.target.select()} autoFocus />}</>;
}

/** 登记取件。缺 SN 时先填；库管代为登记时要选领件人 */
export function PickDialog({ ticketId, number, part, engineer, onClose }: { ticketId: number; number: string; part: any; engineer?: { id: number; name: string } | null; onClose: () => void }) {
  const s = useSession();
  const a = useAction('已登记取件');
  const keeper = s.can.handlePart;
  const people = usePeople(undefined, keeper);
  const { v, set, bind } = useFields({ sn: part.sn ?? '', who: engineer ? String(engineer.id) : '', name: '' });
  const [done, setDone] = useState<string | null>(null);
  const save = async () => {
    const who = !keeper ? {} : v.who === 'other' ? { pickedByExternal: v.name } : { pickedBy: Number(v.who) };
    if (!(await a.run('POST', `/tickets/${ticketId}/parts/${part.id}/pick`, { sn: v.sn, ...who }))) return;
    if (!keeper) return onClose();
    const name = v.who === 'other' ? v.name : people.find((p) => String(p.id) === v.who)?.name ?? engineer?.name;
    setDone(pickupText({ ...part, number, sn: v.sn, pickedByName: name, pickedAt: new Date().toISOString() }));
  };
  if (done) return (
    <Dialog title="已登记取件" onClose={onClose} dirty={false}>
      <div className="stack"><p className="pre report">{done}</p><div className="actions"><CopyButton text={done} label="复制领取信息" /><Button kind="primary" onClick={onClose}>完成</Button></div></div>
    </Dialog>
  );
  return (
    <Dialog title={`登记取件：${part.name}`} onClose={onClose}>
      <Form submit="登记取件" busy={a.busy} error={a.error} onSubmit={save}>
        <SnInput label="新件 SN" qty={part.qty} required autoFocus={!part.sn} hint={part.stockItemId ? '要和分配的库存一致' : undefined} value={v.sn} onChange={(sn) => set({ sn })} />
        {keeper && <Select label="谁来领走" required {...bind('who')} hint={engineer ? '默认是这次上门的工程师' : '还没有派工程师'}>
          <option value="">请选择</option>
          {engineer && !people.some((p) => p.id === engineer.id) && <option value={engineer.id}>{engineer.name}</option>}
          {people.map((p) => <option key={p.id} value={p.id}>{p.name}{p.region ? `（${p.region}）` : ''}</option>)}
          <option value="other">没有账号的人</option>
        </Select>}
        {keeper && v.who === 'other' && <Input label="领件人姓名" required maxLength={80} {...bind('name')} />}
      </Form>
    </Dialog>
  );
}

/** 离场并提交结果。填写中的内容存在这台设备上，切出去拍照或断网都不会丢。提交前列出还缺什么。 */
export function FinishDialog({ t: opened, visit, onClose }: Props & { visit: any }) {
  // 在这个窗口里上传照片后要能看到最新的附件
  const t = useApi(`/tickets/${opened.id}`).data ?? opened;
  const vendor: VendorConfig = t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;
  const finishDefs = vendor.extraFields.filter((f) => f.stage === 'finish' && f.active !== false);
  const a = useAction(vendor.reviewRequired ? '已提交，等二线审核' : '已提交，按厂商设置免审核');
  const key = `finish-${visit.id}`;
  const redo = visit.status === 'finished';
  const usable = t.parts.filter((p: any) => ['arrived', 'picked', 'used', 'unused'].includes(p.status) && !['returned', 'in_warehouse'].includes(p.badStatus) && !p.returnedAt);
  const photos = t.attachments.filter((x: any) => x.visitId === visit.id);
  const [first] = useState<Values>(() => {
    const baseExtra: Record<string, string> = {};
    if (visit.extra && typeof visit.extra === 'object') {
      for (const [k, val] of Object.entries(visit.extra)) baseExtra[k] = val === null || val === undefined ? '' : String(val);
    }
    const fresh = {
      result: visit.result ?? '', findings: visit.findings ?? '', actionTaken: visit.actionTaken ?? '', nextPlan: visit.nextPlan ?? '', checklistNote: visit.checklistNote ?? '', at: '', note: '', hours: {},
      extra: baseExtra,
      parts: Object.fromEntries(usable.map((p: any) => [p.id, { used: p.status === 'used' ? 'yes' : p.status === 'unused' ? 'no' : '', sn: p.sn ?? '', badSn: p.badSn ?? '', badPn: p.badPn ?? '',
        badTo: p.badStatus ?? defaultBadTo(t, p), reason: p.badToReason ?? '', handoverTo: p.handoverTo ?? '', handoverAt: toInput(p.handoverAt) || toInput(new Date()), handoverNote: p.handoverNote ?? '' }])),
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
  const undone = undoneItems(useChecklist(t.id, visit.id).data?.items);
  const missingKinds = [...new Set(missing.map((m) => m.kind).filter(Boolean))] as RequiredPhotoKind[];
  const save = async () => {
    const parts = usable.filter((p: any) => v.parts[p.id]?.used).map((p: any) => {
      const x = v.parts[p.id];
      return x.used === 'yes' ? { id: p.id, used: true, sn: x.sn, badSn: x.badSn, badPn: x.badPn, ...badToBody(x) } : { id: p.id, used: false };
    });
    // 清空的也要提交，否则补充时删不掉以前填的内容
    const extra = Object.fromEntries(finishDefs.map((f) => [f.key, (v.extra?.[f.key] ?? '').trim()]));
    const ok = await a.run('POST', `/tickets/${t.id}/visits/${visit.id}/finish`, {
      result: v.result, findings: v.findings, actionTaken: v.actionTaken, nextPlan: v.nextPlan, parts, crew: hoursBody(v.hours), ...(undone.length ? { checklistNote: v.checklistNote } : {}),
      ...(finishDefs.length > 0 ? { extra } : {}),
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
        <Phrases use="findings" t={t} value={v.findings} onChange={(findings) => set({ findings })}><Area label="故障情况" required maxLength={5000} {...bind('findings')} /></Phrases>
        <Phrases use="action" t={t} value={v.actionTaken} onChange={(actionTaken) => set({ actionTaken })}><Area label={v.result === 'revisit' ? '这次做了什么' : '解决方案'} required={v.result === 'fixed'} maxLength={5000} {...bind('actionTaken')} /></Phrases>
        {v.result === 'revisit' && <Phrases use="next_plan" t={t} value={v.nextPlan} onChange={(nextPlan) => set({ nextPlan })}><Area label="下步计划" required maxLength={2000} {...bind('nextPlan')} /></Phrases>}
        {undone.length > 0 && (v.result === 'revisit'
          ? <Area label={`检查清单还有 ${undone.length} 项没做，原因`} required maxLength={500} hint={undone.join('、')} {...bind('checklistNote')} />
          : <><div className="note warn" role="status">检查清单还有 {undone.length} 项没做，做完才能提交“已修好”。</div><VisitChecklist ticketId={t.id} visitId={visit.id} status="in_progress" /></>)}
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
            {x.used === 'yes' && <><div className="grid">
              <SnInput label="新件 SN" qty={p.qty} required={!vendor.reviewRequired && vendor.requireNewSn} value={x.sn ?? ''} onChange={(sn) => setPart(p.id, { sn })} />
              <SnInput label="坏件 SN" qty={p.qty} required={!vendor.reviewRequired && vendor.requireBadSn && x.badTo !== 'not_required'} value={x.badSn ?? ''} onChange={(badSn) => setPart(p.id, { badSn })} />
              <Input label="坏件 PN" maxLength={100} value={x.badPn ?? ''} onChange={(e) => setPart(p.id, { badPn: e.target.value })} /></div>
              <BadToFields t={t} part={p} visitId={visit.id} x={x} set={(patch) => setPart(p.id, patch)} /></>}
          </fieldset>); })}
        {visit.crew.length > 0 && <details open={visit.crew.filter((c: any) => c.role !== 'support').length > 1 || undefined}><summary>每个人的工时</summary><HoursFields visit={visit} value={v.hours} onChange={(hours) => set({ hours })} leftAt={timeOr(v.at)} /></details>}
        {!redo && <details><summary>离场时间不是现在</summary><div className="grid"><Input label="实际离场时间" type="datetime-local" max={soon()} {...bind('at')} /><Input label="补登原因" required={!!v.at} maxLength={500} {...bind('note')} /></div></details>}
      </Form>
    </Dialog>
  );
}

export function ReviewDialog({ t, visit, approve, onClose }: Props & { visit: any; approve: boolean }) {
  const a = useAction(approve ? '已通过' : '已退回，工程师会收到通知');
  const failed = (visit.checks ?? []).filter((c: any) => !c.ok);
  const { v, set, bind } = useFields({ note: approve ? '' : failed.length ? `请补充：${failed.map((c: any) => c.label).join('、')}` : '' });
  return (
    <Dialog title={approve ? '审核通过' : '退回补充'} onClose={onClose}>
      <Form submit={approve ? '通过' : '退回'} danger={!approve} busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/visits/${visit.id}/review`, { approve, note: v.note })) onClose(); }}>
        {approve && failed.length > 0 && <div className="note warn">这些项目还不合格：{failed.map((c: any) => c.label).join('、')}。仍要通过，请写明原因。</div>}
        {approve ? <Area label="说明" required={failed.length > 0} maxLength={1000} autoFocus {...bind('note')} />
          : <Phrases use="review_return" t={t} value={v.note} onChange={(note) => set({ note })}><Area label="需要补充什么" required maxLength={1000} autoFocus {...bind('note')} /></Phrases>}
      </Form>
    </Dialog>
  );
}

/** 结单。客户已经关单的平台在这里勾上，和结单一起提交，不用先回工单页逐个登记 */
export function CloseDialog({ t, onClose }: Props) {
  const s = useSession();
  const a = useAction('已结单');
  const c = useAction();
  const { v, bind } = useFields({ at: '', overrideReason: '', overtimeCategory: t.overtimeCategory ?? '', overtimeReason: t.overtimeReason ?? '' });
  const [ticked, setTicked] = useState<number[]>([]);
  const [saved, setSaved] = useState<number[]>([]);
  const [half, setHalf] = useState('');
  const pending = t.closures.filter((x: any) => x.status === 'pending' && !saved.includes(x.id));
  const left = pending.filter((x: any) => !ticked.includes(x.id));
  const names = (ids: number[]) => t.closures.filter((x: any) => ids.includes(x.id)).map((x: any) => x.platform).join('、');
  const at = timeOr(v.at);
  const late = !!t.slaDueAt && !t.slaExempt && (s.settings.slaStop === 'resolved' ? t.slaState === 'missed' : Date.parse(at ?? new Date().toISOString()) > Date.parse(t.slaDueAt));
  const soft = [
    ...(left.length ? [{ code: 'customer', message: `客户还没有关单：${left.map((x: any) => x.platform).join('、')}` }] : []),
    ...t.blockers.filter((b: any) => b.overridable && b.code !== 'customer'),
  ];
  const hard = t.blockers.filter((b: any) => !b.overridable && b.code !== 'overtime_reason');
  const backfill = !!at && Date.now() - Date.parse(at) > 600_000;
  const submit = async () => {
    a.reset(); c.reset(); setHalf('');
    const ok = [...saved];
    // 先登记关单，再结单。中途失败时已经登记的保留，再提交时从没成功的那一步接着做
    for (const x of pending.filter((p: any) => ticked.includes(p.id))) {
      if (!(await c.run('POST', `/tickets/${t.id}/closures/${x.id}`, { closed: true }))) {
        return setHalf(`${ok.length ? `${names(ok)}已经登记关单。` : ''}${x.platform}没有登记成功，工单还没有结单。`);
      }
      ok.push(x.id); setSaved([...ok]);
    }
    if (await a.run('POST', `/tickets/${t.id}/close`, { at, overrideReason: v.overrideReason || undefined, ...(late && v.overtimeCategory ? { overtimeCategory: v.overtimeCategory, overtimeReason: v.overtimeReason } : {}) })) onClose();
    else if (ok.length) setHalf(`${names(ok)}已经登记关单，结单这一步没有成功。`);
  };
  return (
    <Dialog title="确认结单" onClose={onClose}>
      <Form submit={pending.length > left.length ? '登记关单并结单' : '确认结单'} busy={a.busy || c.busy} error={a.error ?? c.error} onSubmit={submit}>
        {pending.length > 0 && <fieldset><legend>客户已经关单的平台</legend>{pending.map((x: any) => (
          <Check key={x.id} label={`${x.platform}已关单`} checked={ticked.includes(x.id)} onChange={(e) => setTicked(e.target.checked ? [...ticked, x.id] : ticked.filter((i) => i !== x.id))} />))}</fieldset>}
        {hard.map((b: any) => <div key={b.code} className="note bad">{b.message}</div>)}
        {soft.length > 0 && <div className="note warn"><ul>{soft.map((b: any) => <li key={b.code}>{b.message}</li>)}</ul></div>}
        {late && <><div className="note bad">超过 SLA 截止时间 {span((at ? Date.parse(at) : Date.now()) - Date.parse(t.slaDueAt))}，需要填写原因。</div>
          <Select label="超时原因" required {...bind('overtimeCategory')}><option value="">请选择</option>{s.settings.overtimeCategories.map((x) => <option key={x}>{x}</option>)}</Select>
          <Area label="超时说明" maxLength={1000} {...bind('overtimeReason')} /></>}
        <Input label="结单时间" type="datetime-local" max={soon()} hint="不填就是现在" {...bind('at')} />
        {(soft.length > 0 || backfill) && <Area label={soft.length ? '仍要结单的原因' : '补登原因'} required maxLength={500} {...bind('overrideReason')} />}
        {half && <div className="note warn" role="alert">{half}</div>}
      </Form>
    </Dialog>
  );
}

export function StuckDialog({ t, onClose }: Props) {
  const a = useAction('已标记，负责人会收到通知');
  const s = useSession();
  const people = usePeople();
  const { v, bind } = useFields({ stuck: t.stuck ?? 'stuck', reason: t.stuckReason ?? '', followUpId: t.followUpId ?? s.user.id, nextFollowUpAt: toInput(t.nextFollowUpAt) });
  return (
    <Dialog title="卡单或转单" onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/stuck`, { stuck: v.stuck, reason: v.reason, followUpId: idOrNull(v.followUpId), nextFollowUpAt: timeOr(v.nextFollowUpAt) })) onClose(); }}>
        <Select label="类型" {...bind('stuck')}><option value="stuck">卡单，等外部处理</option><option value="transferred">转单，转给其他团队</option></Select>
        <Area label="原因" required maxLength={500} {...bind('reason')} />
        <PersonSelect label="负责跟进" required people={people} {...bind('followUpId')} />
        <Input label="下次跟进时间" type="datetime-local" required hint="到时间后会提醒负责人" {...bind('nextFollowUpAt')} />
      </Form>
    </Dialog>
  );
}

export function PartDialog({ t, onClose }: Props) {
  const a = useAction('已申请，库管会收到通知');
  const { v, set, bind } = useFields({ name: '', pn: '', qty: 1, deliverTo: 'warehouse', note: '', rmaNo: '', isDisk: null });
  return (
    <Dialog title="申请备件" onClose={onClose}>
      <Form submit="申请" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${t.id}/parts`, { ...v, qty: Number(v.qty), isDisk: v.isDisk ?? undefined })) onClose(); }}>
        <div className="grid"><Input label="备件名称" required maxLength={100} autoFocus {...bind('name')} /><Input label="PN" maxLength={100} {...bind('pn')} />
          <Input label="数量" type="number" min={1} max={999} required {...bind('qty')} /><Select label="送到" {...bind('deliverTo')}><option value="warehouse">备件仓</option><option value="site">直接送机房</option></Select>
          <Input label="RMA" maxLength={80} {...bind('rmaNo')} /><Input label="备注" maxLength={500} {...bind('note')} /></div>
        <Check label="是硬盘" checked={v.isDisk ?? isDiskName(v.name)} onChange={(e) => set({ isDisk: e.target.checked })} />
      </Form>
    </Dialog>
  );
}

/** 库管处理一项申请：从库存分配，或登记缺料、在途、到货 */
export function HandleDialog({ ticketId, part, onClose }: { ticketId: number; part: any; onClose: () => void }) {
  const a = useAction('备件已更新');
  const wait = ['requested', 'shortage', 'in_transit'].includes(part.status);
  const { v, set, bind, check } = useFields({ rmaNo: part.rmaNo ?? '', isDisk: part.isDisk, status: part.status === 'requested' ? '' : part.status, eta: toInput(part.eta), deliverTo: part.deliverTo, sn: part.sn ?? '', pn: part.pn ?? '', note: part.note ?? '', stock: '', q: part.pn ?? part.name });
  const stock = useApi(wait && part.qty === 1 ? `/stock?status=in_stock&q=${encodeURIComponent(v.q)}` : null, { keep: true }).data;
  const NEXT: Record<string, string[]> = { requested: ['shortage', 'in_transit', 'arrived', 'cancelled'], shortage: ['requested', 'in_transit', 'arrived', 'cancelled'], in_transit: ['shortage', 'arrived', 'cancelled'], arrived: ['in_transit', 'cancelled'] };
  const save = () => {
    if (v.stock) return a.run('PATCH', `/tickets/${ticketId}/parts/${part.id}`, { stockItemId: Number(v.stock), note: v.note, rmaNo: v.rmaNo, isDisk: v.isDisk });
    return a.run('PATCH', `/tickets/${ticketId}/parts/${part.id}`, { ...(v.status && v.status !== part.status ? { status: v.status } : {}), eta: timeOr(v.eta) ?? null, deliverTo: v.deliverTo, sn: v.sn, pn: v.pn, note: v.note, rmaNo: v.rmaNo, isDisk: v.isDisk });
  };
  return (
    <Dialog title={`处理备件：${part.name}`} onClose={onClose}>
      <Form submit={v.stock ? '分配这件库存' : '保存'} busy={a.busy} error={a.error} onSubmit={async () => { if (await save()) onClose(); }}>
        {wait && part.qty === 1 && <fieldset><legend>从库存分配</legend>
          <Input label="查找库存" type="search" {...bind('q')} />
          <Select label="库存" {...bind('stock')}><option value="">{stock?.total ? `不分配（有 ${stock.total} 件可用）` : '没有找到可用的库存'}</option>{stock?.rows.map((x: any) => <option key={x.id} value={x.id}>{x.name} {x.pn}，SN {x.sn}，{x.warehouse}</option>)}</Select></fieldset>}
        {!v.stock && <div className="grid">
          <Select label="状态" {...bind('status')}><option value={part.status === 'requested' ? '' : part.status}>{PART[part.status]}（当前）</option>{(NEXT[part.status] ?? []).map((k) => <option key={k} value={k}>{k === 'requested' ? '重新确认' : PART[k]}</option>)}</Select>
          <Input label="预计到货" type="datetime-local" {...bind('eta')} />
          <Select label="送到" {...bind('deliverTo')}><option value="warehouse">备件仓</option><option value="site">直接送机房</option></Select>
          <Input label="PN" maxLength={100} {...bind('pn')} /><SnInput label="SN" qty={part.qty} value={v.sn} onChange={(sn) => set({ sn })} /></div>}
        <div className="grid"><Input label="RMA" maxLength={80} {...bind('rmaNo')} /><Input label="备注" maxLength={500} {...bind('note')} /></div>
        <Check label="是硬盘" {...check('isDisk')} />
      </Form>
    </Dialog>
  );
}

/** 库管登记：坏件交回仓库或已经直接还给厂商；没用上的新件放回库存或等着还厂商 */
export function ReturnDialog({ ticketId, part, onClose }: { ticketId: number; part: any; onClose: () => void }) {
  const bad = !['unused', 'arrived', 'picked'].includes(part.status);
  const stored = part.badStatus === 'in_warehouse';
  const a = useAction(bad ? '坏件已登记' : '新件已登记');
  const { v, set, bind } = useFields({ to: stored ? 'vendor' : bad || part.stockItemId || !part.rmaNo ? 'warehouse' : 'vendor', badSn: part.badSn ?? '', rmaNo: part.rmaNo ?? '', note: '' });
  const options = bad ? [['warehouse', '收到仓库，等着还厂商'], ['vendor', '已经直接还给厂商']] : [['warehouse', '放回自有库存'], ['vendor', '等着还给厂商']];
  return (
    <Dialog title={bad ? (stored ? '登记坏件已还厂商' : '登记坏件归还') : '登记新件退回'} onClose={onClose}>
      <Form submit="确认" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', `/tickets/${ticketId}/parts/${part.id}/return`, { to: v.to, rmaNo: v.rmaNo, note: v.note, ...(bad ? { badSn: v.badSn } : {}) })) onClose(); }}>
        <p>{part.name}{part.pn && ` ${part.pn}`}{!bad && part.sn && `，SN ${inline(part.sn)}`}</p>
        {!stored && <div className="choice">{options.map(([k, label]) => <label key={k}><input type="radio" name="to" value={k} required checked={v.to === k} onChange={() => set({ to: k! })} />{label}</label>)}</div>}
        {!bad && v.to === 'warehouse' && !part.stockItemId && <div className="note">这件不是从库存里分配的，放回后需要另外登记入库。</div>}
        {bad && <SnInput label="坏件 SN" qty={part.qty} required value={v.badSn} onChange={(badSn) => set({ badSn })} />}
        <div className="grid"><Input label="RMA" maxLength={80} {...bind('rmaNo')} /><Input label="说明" maxLength={500} placeholder={v.to === 'vendor' && bad ? '例如快递单号、签收人' : undefined} {...bind('note')} /></div>
      </Form>
    </Dialog>
  );
}
