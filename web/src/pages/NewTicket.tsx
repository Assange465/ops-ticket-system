import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { VisitDialog } from '../dialogs.tsx';
import { EmailPaste, type EmailDraft } from '../EmailPaste.tsx';
import { ExtraFieldsInputs, findVendorConfig, Form, idOrNull, PersonSelect, splitTags, timeOr, useFields, usePeople } from '../form.tsx';
import { fmt, STATUS, toInput } from '../format.ts';
import { PartRows, partRow, partsBody, type PartRow } from '../PartRows.tsx';
import { apply, fillBlank, isBlank, names, refresh, toForm, undo, type Applied, type Flat } from '../prefill.ts';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Empty, Input, Loading, Select } from '../ui.tsx';

const TEXT = ['customerNo', 'deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact', 'sopUrl'];
/** 放在“更多信息”里的 */
const MORE = ['customerNo', 'slaPolicyId', 'highRisk', 'deviceModel', 'faultPosition', 'contact', 'sopUrl', 'tamId', 'l2Id', 'parts'];
/** 停下 0.4 秒再查，免得每打一个字都请求 */
function useLate(value: string) {
  const [late, setLate] = useState('');
  useEffect(() => { const t = setTimeout(() => setLate(value.trim()), 400); return () => clearTimeout(t); }, [value]);
  return late;
}
const scopeOf = (t: any) => (t.projectId ? '本项目' : [t.vendor, t.country].filter(Boolean).join('，') || '所有项目');

export function NewTicket() {
  const s = useSession();
  const go = useNavigate();
  const cat = useApi('/catalog').data;
  const people = usePeople(undefined, s.can.create);
  // 优先级空着表示还没有选过，按 P3 建单。这样能和人选的 P3 分开，模板不会改掉人选的
  const blank = () => ({ sr: '', title: '', description: '', faultTypes: '', priority: '', reportedAt: toInput(new Date()) });
  const { v, set, bind, check } = useFields(blank());
  const [parts, setParts] = useState<PartRow[]>([]);
  const [extraValues, setExtraValues] = useState<Record<string, string>>({});
  const a = useAction();
  const [created, setCreated] = useState<{ id: number; number: string } | null>(null);
  const [toDispatch, setToDispatch] = useState<{ id: number; number: string } | null>(null);
  const [more, setMore] = useState<boolean | null>(null);
  const [used, setUsed] = useState<Applied | null>(null);
  const sr = useLate(v.sr);
  const dup = useApi(sr ? `/tickets/by-sr?sr=${encodeURIComponent(sr)}` : null).data?.ticket;
  const sn = useLate(v.deviceSn ?? '');
  const history: any[] = useApi(sn && s.can.create ? `/tickets/by-sn?sn=${encodeURIComponent(sn)}` : null).data?.rows ?? [];
  const [snDone, setSnDone] = useState('');
  const templates: any[] = useApi(v.projectId && s.can.create ? `/templates?projectId=${v.projectId}` : null, { keep: true }).data?.rows ?? [];
  const typed = !!(v.sr || v.title || v.description);
  useEffect(() => {
    if (!typed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [typed]);

  // 模板、以前的工单和表单之间用同一种写法：自定义字段写成 extra.键名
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

  const site = cat?.sites.find((x: any) => String(x.id) === String(v.siteId));
  const vars = { 机房: site?.name, 机柜: v.rack, 型号: v.deviceModel };
  useEffect(() => {
    const patch = used && refresh(now, used, vars);
    if (patch) { set(patch); setUsed({ ...used, filled: { ...used.filled, ...patch } }); }
  });
  // 保存失败的原因在“更多信息”里时，收起来了也要展开
  const badMore = (a.error?.details?.issues as { field: string }[] | undefined)?.some((i) => MORE.includes(i.field.split('.')[0]!));
  useEffect(() => { if (badMore) setMore(true); }, [badMore, a.error]);
  if (!s.can.create) return <Empty>你没有建单权限</Empty>;
  if (toDispatch) return <Dispatch made={toDispatch} />;

  const priority = v.priority || 'P3';
  const project = cat?.projects.find((p: any) => String(p.id) === String(v.projectId));
  const vendorCfg = findVendorConfig(cat, project?.vendor);
  const srLabel = vendorCfg.srLabel || 'SR';
  const createFields = vendorCfg.extraFields.filter((f) => f.stage === 'create' && f.active !== false);
  // 换了厂商后，同名下拉字段的旧值可能不在新的选项里，当作没填
  const extraShown = Object.fromEntries(createFields.map((f) => { const x = extraValues[f.key] ?? ''; return [f.key, f.type === 'select' && !f.options.includes(x) ? '' : x]; }));
  const customer = project?.endCustomerId
    ? (cat?.endCustomers ?? []).find((c: any) => c.id === project.endCustomerId)
    : undefined;
  const autoSlaLabel = (() => {
    if (!project) return '自动匹配项目或客户规则';
    if (project.slaPolicyId) return `按项目规则：${project.slaCode ?? '无'}`;
    const rules: any[] = customer?.slaRules ?? [];
    const byPriority = rules.find((r) => r.priority === priority);
    if (byPriority) return `按客户 ${priority} 规则：${byPriority.slaCode}`;
    const byDefault = rules.find((r) => r.priority === null);
    if (byDefault) return `按客户默认规则：${byDefault.slaCode}`;
    return '无（不计算截止时间）';
  })();
  const sites = (cat?.sites ?? []).filter((x: any) => x.active);
  const near = project ? sites.filter((x: any) => x.country === project.country) : [];
  const rest = sites.filter((x: any) => !near.includes(x));
  const fill = (d: EmailDraft) => {
    const { reportedAt, ...f } = d;
    put({ ...f, ...(reportedAt ? { reportedAt: toInput(reportedAt) } : {}) });
  };
  const useTemplate = (value: string) => {
    if (!value) return drop();
    const { patch, applied } = apply(now, templates.find((t) => String(t.id) === value), vars, used);
    put(patch);
    setUsed(applied);
  };
  const drop = () => { if (used) put(undo(now, used)); setUsed(null); };
  const save = async (then: 'open' | 'next' | 'dispatch') => {
    const body: any = {
      sr: v.sr, title: v.title, description: v.description, faultTypes: splitTags(v.faultTypes), priority, highRisk: !!v.highRisk,
      projectId: idOrNull(v.projectId), siteId: idOrNull(v.siteId), reportedAt: timeOr(v.reportedAt), slaPolicyId: idOrNull(v.slaPolicyId), tamId: idOrNull(v.tamId), l2Id: idOrNull(v.l2Id),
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
    const r = await a.run('POST', '/tickets', body);
    if (!r) return;
    if (then === 'open') return go(`/tickets/${r.id}`, { replace: true });
    setParts([]); setExtraValues({}); setUsed(null); setMore(null); setCopied(from ? { from, keys: [] } : null);
    // 连续建单时，项目和机房多半相同，保留下来
    set({ ...Object.fromEntries(TEXT.map((k) => [k, ''])), ...blank(), highRisk: false, projectId: v.projectId, siteId: v.siteId, tamId: v.tamId, l2Id: v.l2Id });
    if (then === 'dispatch') setToDispatch(r); else setCreated(r);
    document.getElementById('main')?.scrollTo(0, 0);
  };
  const also = (then: 'next' | 'dispatch') => (e: { currentTarget: HTMLButtonElement }) => { if (e.currentTarget.form?.reportValidity()) void save(then); };
  const inMore = MORE.filter((k) => !isBlank(now[k])).length;
  const open = more ?? inMore > 0;
  return (
    <>
      <div className="head"><h1>建单</h1></div>
      {created && <div className="note ok" role="status"><span>已建单 {created.number}，可以继续填写下一张。</span><Link to={`/tickets/${created.id}`}>打开这张工单</Link></div>}
      {from && copy.error && <div className="note warn" role="alert">没有照以前的工单填：{copy.error.message}</div>}
      {copied && copied.keys.length > 0 && copy.data && (
        <div className="note" role="status"><span>照 <Link to={`/tickets/${copy.data.id}`}>{copy.data.number}</Link> 填了{names(copied.keys)}。单号、设备 SN、标题和描述要自己填。{copy.data.skipped.length > 0 && `没有带入：${copy.data.skipped.join('、')}。`}</span></div>)}
      <EmailPaste onFill={fill} />
      <Form submit="建单" busy={a.busy} error={a.error} onSubmit={() => save('open')} extra={<>
        <Button disabled={a.busy} onClick={also('next')}>建单并继续下一张</Button>
        {s.can.schedule && <Button disabled={a.busy} onClick={also('dispatch')}>建单并派人</Button>}</>}>
        <section className="panel grid">
          <Input label={`厂商工单号（${srLabel}）`} required maxLength={80} autoFocus {...bind('sr')} />
          <Select label="项目" required {...bind('projectId')}><option value="">请选择</option>{cat?.projects.filter((p: any) => p.active).map((p: any) => <option key={p.id} value={p.id}>{p.name}（{p.vendor}）</option>)}</Select>
          <Select label="机房" required {...bind('siteId')}><option value="">请选择</option>
            {near.length > 0 && <optgroup label={project.country}>{near.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>}
            {rest.length > 0 && <optgroup label={near.length ? '其他国家和地区' : '全部机房'}>{rest.map((x: any) => <option key={x.id} value={x.id}>{x.name}（{x.country}）</option>)}</optgroup>}</Select>
          <Input label="报修时间" type="datetime-local" required max={toInput(new Date(Date.now() + 300_000))} hint={`按 ${s.settings.timezone} 时区填写`} {...bind('reportedAt')} />
          {dup && <div className="note warn wide" role="alert"><span>这个 {srLabel} 已经有工单 {dup.number}：{dup.title}（{STATUS[dup.status]}）。再次上门请在原工单里预约，不用重新建单。</span><Link className="btn" to={`/tickets/${dup.id}`}>打开原工单</Link></div>}
          {(templates.length > 0 || used) && (
            <Select label="用模板填" value={used?.id ?? ''} onChange={(e) => useTemplate(e.target.value)} hint="只填还空着的，已经填的不会改">
              <option value="">不用模板</option>
              {used && !templates.some((t) => t.id === used.id) && <option value={used.id}>{used.name}（不适用于现在的项目）</option>}
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}（{scopeOf(t)}）</option>)}
            </Select>)}
          {used && <Used a={used} skipped={templates.find((t) => t.id === used.id)?.skipped ?? []} onUndo={drop} />}
        </section>
        <section className="panel grid">
          <Input label="标题" required maxLength={200} wide {...bind('title')} />
          <Area label="故障描述" rows={5} maxLength={10000} {...bind('description')} />
          <Input label="故障类型" list="faults" hint="多个用逗号分开" {...bind('faultTypes')} /><datalist id="faults">{cat?.faultTypes.map((f: string) => <option key={f} value={f} />)}</datalist>
          <Select label="优先级" {...bind('priority')}><option value="">没有选，按 P3</option>{['P1', 'P2', 'P3', 'P4'].map((p) => <option key={p}>{p}</option>)}</Select>
        </section>
        <section className="panel grid">
          <Input label="设备 SN" maxLength={100} {...bind('deviceSn')} />
          <Input label="包间" maxLength={50} {...bind('room')} /><Input label="机柜" maxLength={50} {...bind('rack')} /><Input label="U 位" maxLength={50} {...bind('uPosition')} />
          {history.length > 0 && sn === (v.deviceSn ?? '').trim() && (
            <div className="note wide" role="status">
              <div className="stack tight sn-history"><b>这台设备以前有工单：</b>
                {history.map((t) => {
                  const { filled } = fillBlank(now, toForm({ siteId: t.siteId, room: t.room, rack: t.rack, uPosition: t.uPosition, deviceModel: t.deviceModel }));
                  const keys = Object.keys(filled).filter((k) => !isBlank(filled[k]));
                  return <div key={t.id} className="row"><span>{fmt(t.reportedAt).split(' ')[0]} <Link to={`/tickets/${t.id}`} target="_blank">{t.title}</Link>（{STATUS[t.status]}）</span>
                    {keys.length > 0 && <Button onClick={() => { put(filled); setSnDone(`填了${names(keys)}`); }}>填入位置和型号</Button>}</div>;
                })}
                {snDone && <span>{snDone}</span>}
              </div>
            </div>)}
        </section>
        {createFields.length > 0 && (
          <section className="panel grid">
            <div className="wide"><h2>{project?.vendor} 自定义字段</h2></div>
            <ExtraFieldsInputs
              defs={createFields}
              values={extraShown}
              onChange={(key, val) => setExtraValues((prev) => ({ ...prev, [key]: val }))}
            />
          </section>
        )}
        <More open={open} count={inMore} onToggle={() => setMore(!open)} onBad={() => setMore(true)}>
          <div className="grid">
            <Input label="客户工单号" maxLength={80} {...bind('customerNo')} />
            <Input label="设备型号" maxLength={100} {...bind('deviceModel')} />
            <Input label="故障部件位置" maxLength={100} {...bind('faultPosition')} />
            <Input label="联系人" maxLength={200} {...bind('contact')} /><Input label="SOP 链接" type="url" maxLength={1000} {...bind('sopUrl')} />
            <Select label="SLA" {...bind('slaPolicyId')} hint={v.slaPolicyId ? '手工指定，不受项目和优先级调整影响' : `当前将使用：${autoSlaLabel}`}><option value="">{autoSlaLabel}</option>{cat?.slaPolicies.map((p: any) => <option key={p.id} value={p.id}>{p.code}</option>)}</Select>
            <PersonSelect label="跟单 TAM" role="tam" people={people} hint={project?.tamName ? `不选就用项目的 TAM：${project.tamName}` : undefined} {...bind('tamId')} />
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

function Used({ a, skipped, onUndo }: { a: Applied; skipped: string[]; onUndo: () => void }) {
  const filled = Object.keys(a.filled).filter((k) => !isBlank(a.filled[k]));
  return (
    <div className="note wide" role="status">
      <span>{filled.length ? `“${a.name}”填了 ${filled.length} 项：${names(filled)}。` : `“${a.name}”里的内容你都已经填过，没有改动。`}{filled.length > 0 && a.kept.length > 0 && `${names(a.kept)}保留你填的。`}{skipped.length > 0 && `没有带入：${skipped.join('、')}。`}</span>
      <Button onClick={onUndo}>撤销</Button>
    </div>
  );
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
      <summary onClick={(e) => { e.preventDefault(); onToggle(); }}><b>更多信息</b><small>{count ? `填了 ${count} 项` : '客户工单号、型号、联系人、SLA、负责人、高危操作、备件'}</small></summary>
      <div className="stack">{children}</div>
    </details>
  );
}

/** 工单已经建好，这里只负责派人。读取失败时可以重试，不会再建一张 */
function Dispatch({ made }: { made: { id: number; number: string } }) {
  const go = useNavigate();
  const { data: t, error, refetch } = useApi(`/tickets/${made.id}`);
  return (
    <>
      <div className="head"><h1>建单并派人</h1></div>
      <div className="note ok" role="status"><span>已建单 {made.number}。</span><Link to={`/tickets/${made.id}`} replace>打开这张工单</Link></div>
      {t ? <VisitDialog t={t} onClose={() => go(`/tickets/${made.id}`, { replace: true })} /> : <Loading error={error} retry={refetch} />}
    </>
  );
}
