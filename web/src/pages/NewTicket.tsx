import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { VisitDialog } from '../dialogs.tsx';
import { EmailPaste, type EmailDraft } from '../EmailPaste.tsx';
import { ExtraFieldsInputs, findVendorConfig, Form, idOrNull, PersonSelect, splitTags, timeOr, useFields, usePeople } from '../form.tsx';
import { fmt, STATUS, toInput } from '../format.ts';
import { PartRows, partRow, partsBody, type PartRow } from '../PartRows.tsx';
import { fillBlank, isBlank, names, toForm, type Flat } from '../prefill.ts';
import { useSession } from '../session.tsx';
import { sendSops, SopPicker, SopUpload } from '../Sop.tsx';
import { Area, btn, Button, Check, Empty, Input, Loading, Select } from '../ui.tsx';

const TEXT = ['customerNo', 'deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact'];
/** 放在“更多信息”里的 */
const MORE = ['customerNo', 'highRisk', 'contact', 'l2Id', 'parts'];
/** 停下 0.4 秒再查，免得每打一个字都请求 */
function useLate(value: string) {
  const [late, setLate] = useState('');
  useEffect(() => { const t = setTimeout(() => setLate(value.trim()), 400); return () => clearTimeout(t); }, [value]);
  return late;
}
interface Made { id: number; number: string; failed?: { file: File; why: string }[] }

export function NewTicket() {
  const s = useSession();
  const go = useNavigate();
  const cat = useApi('/catalog').data;
  const people = usePeople(undefined, s.can.create);
  const blank = () => ({ sr: '', description: '', faultTypes: '', slaDueAt: '', reportedAt: toInput(new Date()) });
  const { v, set, bind, check } = useFields(blank());
  const [parts, setParts] = useState<PartRow[]>([]);
  const [sops, setSops] = useState<File[]>([]);
  const [extraValues, setExtraValues] = useState<Record<string, string>>({});
  const a = useAction();
  const [sending, setSending] = useState(false);
  const [created, setCreated] = useState<Made | null>(null);
  const [toDispatch, setToDispatch] = useState<Made | null>(null);
  const [more, setMore] = useState<boolean | null>(null);
  const sr = useLate(v.sr);
  const dup = useApi(sr ? `/tickets/by-sr?sr=${encodeURIComponent(sr)}` : null).data?.ticket;
  const sn = useLate(v.deviceSn ?? '');
  const archive = useApi(sn && s.can.create ? `/devices/by-sn?sn=${encodeURIComponent(sn)}` : null).data;
  const typed = !!(v.sr || v.description || sops.length);
  useEffect(() => {
    if (!typed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [typed]);

  // 以前的工单、设备档案和表单之间用同一种写法：自定义字段写成 extra.键名
  const now: Flat = { ...v, parts, ...Object.fromEntries(Object.entries(extraValues).map(([k, x]) => [`extra.${k}`, x])) };
  const put = (patch: Flat) => {
    const { parts: rows, ...rest } = patch;
    const own = Object.entries(rest);
    const ext = own.filter(([k]) => k.startsWith('extra.'));
    if (rows) setParts(rows.map((p: Partial<PartRow>) => partRow(p)));
    if (ext.length) setExtraValues((x) => ({ ...x, ...Object.fromEntries(ext.map(([k, y]) => [k.slice(6), y ?? ''])) }));
    set(Object.fromEntries(own.filter(([k]) => !k.startsWith('extra.'))));
    if (MORE.some((k) => !isBlank(patch[k]))) setMore(true);
  };

  const [params] = useSearchParams();
  const from = params.get('from');
  const copy = useApi(from && /^\d+$/.test(from) && s.can.create ? `/tickets/${from}/prefill` : null);
  const [copied, setCopied] = useState<{ from: string; keys: string[] } | null>(null);
  useEffect(() => {
    if (!copy.data || !from || copied?.from === from) return;
    const { values, extra } = copy.data;
    const next = toForm({ ...values, extra: !v.projectId || String(values.projectId) === String(v.projectId) ? extra : {} });
    const { filled } = fillBlank(now, next);
    put(filled);
    setCopied({ from, keys: Object.keys(filled).filter((k) => !isBlank(filled[k])) });
  });

  // 填了 SN 就照设备档案补上空着的几项。换一个 SN 时，先去掉上一台设备带出来、人没有改过的
  const [device, setDevice] = useState<{ sn: string; filled: Flat; kept: string[] } | null>(null);
  useEffect(() => {
    if (!sn ? !device : !archive || device?.sn === sn || sn !== (v.deviceSn ?? '').trim()) return;
    const back = Object.fromEntries(Object.keys(device?.filled ?? {}).filter((k) => String(now[k] ?? '') === device!.filled[k]).map((k) => [k, '']));
    const d = sn ? archive.device : null;
    const next = d ? toForm({ projectId: d.projectActive ? d.projectId : null, siteId: d.siteActive ? d.siteId : null, deviceModel: d.model, room: d.room, rack: d.rack, uPosition: d.uPosition }) : {};
    const { filled, kept } = fillBlank({ ...now, ...back }, next);
    put({ ...back, ...filled });
    setDevice(sn ? { sn, filled, kept } : null);
  });

  const reportedAt = timeOr(v.reportedAt);
  const auto = useApi(v.projectId && v.siteId && reportedAt && s.can.create ? `/tickets/sla-due?projectId=${v.projectId}&siteId=${v.siteId}&reportedAt=${encodeURIComponent(reportedAt)}` : null, { keep: true }).data;
  const ready = !!(v.projectId && v.siteId);
  const autoDue = ready ? toInput(auto?.slaDueAt) : '';
  // 保存失败的原因在“更多信息”里时，收起来了也要展开
  const badMore = (a.error?.details?.issues as { field: string }[] | undefined)?.some((i) => MORE.includes(i.field.split('.')[0]!));
  useEffect(() => { if (badMore) setMore(true); }, [badMore, a.error]);
  if (!s.can.create) return <Empty>你没有建单权限</Empty>;
  if (toDispatch) return <Dispatch made={toDispatch} />;

  const project = cat?.projects.find((p: any) => String(p.id) === String(v.projectId));
  const vendorCfg = findVendorConfig(cat, project?.vendor);
  const srLabel = vendorCfg.srLabel || 'SR';
  const createFields = vendorCfg.extraFields.filter((f) => f.stage === 'create' && f.active !== false);
  // 换了厂商后，同名下拉字段的旧值可能不在新的选项里，当作没填
  const extraShown = Object.fromEntries(createFields.map((f) => { const x = extraValues[f.key] ?? ''; return [f.key, f.type === 'select' && !f.options.includes(x) ? '' : x]; }));
  const sites = (cat?.sites ?? []).filter((x: any) => x.active);
  const near = project ? sites.filter((x: any) => x.country === project.country) : [];
  const rest = sites.filter((x: any) => !near.includes(x));
  const dueHint = v.slaDueAt ? '按你填的时间。清空就按规则重新算' : !ready ? '选了项目和机房后自动算出，也可以直接填'
    : auto?.slaDueAt ? `按${auto.source === 'project' ? '项目' : '客户'}规则 ${auto.code} 算出，可以改` : '这个客户还没有设 SLA 规则，有要求时请直接填';
  const fill = (d: EmailDraft) => {
    const { reportedAt: at, ...f } = d;
    put({ ...f, ...(at ? { reportedAt: toInput(at) } : {}) });
  };
  const save = async (then: 'open' | 'next' | 'dispatch') => {
    const body: any = {
      sr: v.sr, description: v.description, faultTypes: splitTags(v.faultTypes), highRisk: !!v.highRisk,
      projectId: idOrNull(v.projectId), siteId: idOrNull(v.siteId), reportedAt, slaDueAt: timeOr(v.slaDueAt) ?? null, l2Id: idOrNull(v.l2Id),
      parts: partsBody(parts),
    };
    for (const k of TEXT) body[k] = v[k] ?? '';
    if (createFields.length > 0) {
      const extra: Record<string, string> = {};
      for (const f of createFields) {
        const val = extraShown[f.key]!.trim();
        if (val) extra[f.key] = val;
      }
      body.extra = extra;
    }
    const r: Made | undefined = await a.run('POST', '/tickets', body);
    if (!r) return;
    setSending(true);
    r.failed = await sendSops(r.id, sops);
    setSending(false);
    if (then === 'open' && !r.failed.length) return go(`/tickets/${r.id}`, { replace: true });
    setParts([]); setSops([]); setExtraValues({}); setMore(null); setDevice(null); setCopied(from ? { from, keys: [] } : null);
    // 连续建单时，项目和机房多半相同，保留下来
    set({ ...Object.fromEntries(TEXT.map((k) => [k, ''])), ...blank(), highRisk: false, projectId: v.projectId, siteId: v.siteId, l2Id: v.l2Id });
    if (then === 'dispatch') setToDispatch(r); else setCreated(r);
    document.getElementById('main')?.scrollTo(0, 0);
  };
  const busy = a.busy || sending;
  const also = (then: 'next' | 'dispatch') => (e: { currentTarget: HTMLButtonElement }) => { if (e.currentTarget.form?.reportValidity()) void save(then); };
  const inMore = MORE.filter((k) => !isBlank(now[k])).length;
  const open = more ?? inMore > 0;
  const history: any[] = sn && sn === (v.deviceSn ?? '').trim() ? archive?.rows ?? [] : [];
  const known = !!device && device.sn === sn;
  const filledKeys = known ? Object.keys(device.filled).filter((k) => !isBlank(device.filled[k])) : [];
  return (
    <>
      <div className="head"><h1>建单</h1></div>
      {created && <div className="note ok" role="status"><span>已建单 {created.number}，可以继续填写下一张。</span><Link to={`/tickets/${created.id}`}>打开这张工单</Link></div>}
      {created && <SopFailed made={created} />}
      {from && copy.error && <div className="note warn" role="alert">没有照以前的工单填：{copy.error.message}</div>}
      {copied && copied.keys.length > 0 && copy.data && (
        <div className="note" role="status"><span>照 <Link to={`/tickets/${copy.data.id}`}>{copy.data.number}</Link> 填了{names(copied.keys)}。单号、设备 SN 和故障描述要自己填。{copy.data.skipped.length > 0 && `没有带入：${copy.data.skipped.join('、')}。`}</span></div>)}
      <EmailPaste onFill={fill} />
      <Form submit="建单" busy={busy} error={a.error} onSubmit={() => save('open')} extra={<>
        <Button disabled={busy} onClick={also('next')}>建单并继续下一张</Button>
        {s.can.schedule && <Button disabled={busy} onClick={also('dispatch')}>建单并派人</Button>}</>}>
        <section className="panel form-grid">
          <Input label={`厂商工单号（${srLabel}）`} required maxLength={80} autoFocus {...bind('sr')} />
          <Select label="项目" required {...bind('projectId')}><option value="">请选择</option>{cat?.projects.filter((p: any) => p.active).map((p: any) => <option key={p.id} value={p.id}>{p.name}（{p.vendor}）</option>)}</Select>
          <Input label="报修时间" type="datetime-local" required max={toInput(new Date(Date.now() + 300_000))} hint={`按 ${s.settings.timezone} 时区填写`} {...bind('reportedAt')} />
          <Input label="SLA 截止时间" type="datetime-local" min={v.reportedAt || undefined} hint={dueHint} {...bind('slaDueAt')} value={v.slaDueAt || autoDue} />
          {dup && <div className="note warn wide" role="alert"><span>这个 {srLabel} 已经有工单 {dup.number}：{dup.summary}（{STATUS[dup.status]}）。再次上门请在原工单里预约，不用重新建单。</span><Link className={btn()} to={`/tickets/${dup.id}`}>打开原工单</Link></div>}
        </section>
        <section className="panel form-grid">
          <div className="wide"><h2>设备信息</h2></div>
          <Input label="设备 SN" maxLength={100} hint="以前报修过的设备会带出型号和位置" {...bind('deviceSn')} />
          <Input label="设备型号" maxLength={100} {...bind('deviceModel')} />
          <Select label="机房" required {...bind('siteId')}><option value="">请选择</option>
            {near.length > 0 && <optgroup label={project.country}>{near.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>}
            {rest.length > 0 && <optgroup label={near.length ? '其他国家和地区' : '全部机房'}>{rest.map((x: any) => <option key={x.id} value={x.id}>{x.name}（{x.country}）</option>)}</optgroup>}</Select>
          <Input label="包间" maxLength={50} {...bind('room')} /><Input label="机柜" maxLength={50} {...bind('rack')} /><Input label="U 位" maxLength={50} {...bind('uPosition')} />
          <Input label="故障部件位置" maxLength={100} {...bind('faultPosition')} />
          {known && archive?.device && (filledKeys.length > 0 || device.kept.length > 0 || history.length > 0) && (
            <div className="note wide" role="status"><div className="stack tight">
              <span>{filledKeys.length > 0 ? `已照设备档案填了${names(filledKeys)}。` : '设备档案里有这台设备。'}{device.kept.length > 0 && `${names(device.kept)}和档案里不一样，保留你填的，建单后档案跟着更新。`}</span>
              {history.length > 0 && <><b>这台设备以前的工单，建单后会自动关联：</b>
                <ul className="plain">{history.map((t) => <li key={t.id}>{fmt(t.reportedAt).split(' ')[0]} <Link to={`/tickets/${t.id}`} target="_blank">{t.sr} {t.summary}</Link>（{STATUS[t.status]}）</li>)}</ul></>}
            </div></div>)}
        </section>
        <section className="panel form-grid">
          <div className="wide"><h2>故障</h2></div>
          <Input label="故障类型" list="faults" hint="多个用逗号分开。类型和描述至少填一个" {...bind('faultTypes')} /><datalist id="faults">{cat?.faultTypes.map((f: string) => <option key={f} value={f} />)}</datalist>
          <Area label="故障描述" rows={5} maxLength={10000} required={!v.faultTypes.trim()} {...bind('description')} />
          <SopPicker files={sops} onChange={setSops} />
        </section>
        {createFields.length > 0 && (
          <section className="panel form-grid">
            <div className="wide"><h2>{project?.vendor} 自定义字段</h2></div>
            <ExtraFieldsInputs
              defs={createFields}
              values={extraShown}
              onChange={(key, val) => setExtraValues((prev) => ({ ...prev, [key]: val }))}
            />
          </section>
        )}
        <More open={open} count={inMore} onToggle={() => setMore(!open)} onBad={() => setMore(true)}>
          <div className="form-grid">
            <Input label="客户工单号" maxLength={80} {...bind('customerNo')} />
            <Input label="联系人" maxLength={200} {...bind('contact')} />
            <PersonSelect label="二线支持" role="l2" people={people} {...bind('l2Id')} />
            <Check label="高危操作" {...check('highRisk')} />
          </div>
          <div className="stack">
            <div className="row spread"><h3>需要的备件</h3><Button onClick={() => setParts([...parts, partRow()])}>加一项</Button></div>
            {!parts.length && <p className="dim">现在就知道要换什么时在这里填，库管会马上收到通知。也可以建单后再申请。</p>}
            <PartRows rows={parts} onChange={setParts} />
          </div>
        </More>
      </Form>
    </>
  );
}

/** 工单已经建好，只是文件没有传上去 */
function SopFailed({ made }: { made: Made }) {
  if (!made.failed?.length) return null;
  return <div className="note bad" role="alert"><div className="stack tight"><span>工单已经建好，下面的 SOP 文件没有传上去，请重新选：</span>
    <ul className="plain">{made.failed.map((f) => <li key={f.file.name}>{f.file.name}：{f.why}</li>)}</ul><SopUpload ticketId={made.id} /></div></div>;
}

/** 不常用的放在这里，默认收起。里面有填错的，提交时会展开并指出来 */
function More({ open, count, onToggle, onBad, children }: { open: boolean; count: number; onToggle: () => void; onBad: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const bad = () => {
    if (open) return;
    onBad();
    setTimeout(() => ref.current?.closest('form')?.reportValidity());
  };
  return (
    <details ref={ref} className="panel more-info" open={open} onInvalidCapture={bad}>
      <summary onClick={(e) => { e.preventDefault(); onToggle(); }}><b>更多信息</b><small>{count ? `填了 ${count} 项` : '客户工单号、联系人、二线支持、高危操作、备件'}</small></summary>
      <div className="stack">{children}</div>
    </details>
  );
}

/** 工单已经建好，这里只负责派人。读取失败时可以重试，不会再建一张 */
function Dispatch({ made }: { made: Made }) {
  const go = useNavigate();
  const { data: t, error, refetch } = useApi(`/tickets/${made.id}`);
  return (
    <>
      <div className="head"><h1>建单并派人</h1></div>
      <div className="note ok" role="status"><span>已建单 {made.number}。</span><Link to={`/tickets/${made.id}`} replace>打开这张工单</Link></div>
      <SopFailed made={made} />
      {t ? <VisitDialog t={t} onClose={() => go(`/tickets/${made.id}`, { replace: true })} /> : <Loading error={error} retry={refetch} />}
    </>
  );
}
