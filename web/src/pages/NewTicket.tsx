import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { EmailPaste, type EmailDraft } from '../EmailPaste.tsx';
import { ExtraFieldsInputs, findVendorConfig, Form, idOrNull, PersonSelect, splitTags, timeOr, useFields, usePeople } from '../form.tsx';
import { fmt, STATUS, toInput } from '../format.ts';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Empty, Input, Select } from '../ui.tsx';

const TEXT = ['customerNo', 'deviceSn', 'deviceModel', 'room', 'rack', 'uPosition', 'faultPosition', 'contact', 'sopUrl'];
const blankPart = () => ({ key: Math.random(), name: '', pn: '', qty: 1, deliverTo: 'warehouse' });

export function NewTicket() {
  const s = useSession();
  const go = useNavigate();
  const cat = useApi('/catalog').data;
  const people = usePeople(undefined, s.can.create);
  const blank = () => ({ sr: '', title: '', description: '', faultTypes: '', priority: 'P3', reportedAt: toInput(new Date()) });
  const { v, set, bind, check } = useFields(blank());
  const [parts, setParts] = useState<ReturnType<typeof blankPart>[]>([]);
  const [extraValues, setExtraValues] = useState<Record<string, string>>({});
  const a = useAction();
  const [created, setCreated] = useState<{ id: number; number: string } | null>(null);
  const [sr, setSr] = useState('');
  useEffect(() => { const t = setTimeout(() => setSr(v.sr.trim()), 400); return () => clearTimeout(t); }, [v.sr]);
  const dup = useApi(sr ? `/tickets/by-sr?sr=${encodeURIComponent(sr)}` : null).data?.ticket;
  const typed = !!(v.sr || v.title || v.description);
  useEffect(() => {
    if (!typed) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [typed]);
  if (!s.can.create) return <Empty>你没有建单权限</Empty>;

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
    const byPriority = rules.find((r) => r.priority === v.priority);
    if (byPriority) return `按客户 ${v.priority} 规则：${byPriority.slaCode}`;
    const byDefault = rules.find((r) => r.priority === null);
    if (byDefault) return `按客户默认规则：${byDefault.slaCode}`;
    return '无（不计算截止时间）';
  })();
  const sites = (cat?.sites ?? []).filter((x: any) => x.active);
  const near = project ? sites.filter((x: any) => x.country === project.country) : [];
  const rest = sites.filter((x: any) => !near.includes(x));
  const fill = (d: EmailDraft) => {
    const { reportedAt, ...f } = d;
    set({ ...f, ...(reportedAt ? { reportedAt: toInput(reportedAt) } : {}) });
  };
  const save = async (next: boolean) => {
    const body: any = {
      sr: v.sr, title: v.title, description: v.description, faultTypes: splitTags(v.faultTypes), priority: v.priority, highRisk: !!v.highRisk,
      projectId: idOrNull(v.projectId), siteId: idOrNull(v.siteId), reportedAt: timeOr(v.reportedAt), slaPolicyId: idOrNull(v.slaPolicyId), tamId: idOrNull(v.tamId), l2Id: idOrNull(v.l2Id),
      parts: parts.filter((p) => p.name.trim()).map(({ name, pn, qty, deliverTo }) => ({ name, pn, qty: Number(qty), deliverTo })),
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
    if (!next) return go(`/tickets/${r.id}`, { replace: true });
    setCreated(r); setParts([]); setExtraValues({});
    // 连续建单时，项目和机房多半相同，保留下来
    set({ ...Object.fromEntries(TEXT.map((k) => [k, ''])), ...blank(), highRisk: false, projectId: v.projectId, siteId: v.siteId, tamId: v.tamId, l2Id: v.l2Id });
    document.getElementById('main')?.scrollTo(0, 0);
  };
  const setPart = (i: number, patch: object) => setParts((x) => x.map((p, n) => (n === i ? { ...p, ...patch } : p)));
  return (
    <>
      <div className="head"><h1>建单</h1></div>
      {created && <div className="note ok" role="status"><span>已建单 {created.number}，可以继续填写下一张。</span><Link to={`/tickets/${created.id}`}>打开这张工单</Link></div>}
      <EmailPaste onFill={fill} />
      <Form submit="建单" busy={a.busy} error={a.error} onSubmit={() => save(false)} extra={<Button disabled={a.busy} onClick={(e) => { if (e.currentTarget.form?.reportValidity()) void save(true); }}>建单并继续下一张</Button>}>
        <section className="panel grid">
          <Input label={`厂商工单号（${srLabel}）`} required maxLength={80} autoFocus {...bind('sr')} />
          <Input label="客户工单号" maxLength={80} {...bind('customerNo')} />
          <Input label="报修时间" type="datetime-local" required max={toInput(new Date(Date.now() + 300_000))} {...bind('reportedAt')} />
          {dup && <div className="note warn wide" role="alert"><span>这个 {srLabel} 已经有工单 {dup.number}：{dup.title}（{STATUS[dup.status]}）。再次上门请在原工单里预约，不用重新建单。</span><Link className="btn" to={`/tickets/${dup.id}`}>打开原工单</Link></div>}
          <Select label="项目" required {...bind('projectId')}><option value="">请选择</option>{cat?.projects.filter((p: any) => p.active).map((p: any) => <option key={p.id} value={p.id}>{p.name}（{p.vendor}）</option>)}</Select>
          <Select label="机房" required {...bind('siteId')}><option value="">请选择</option>
            {near.length > 0 && <optgroup label={project.country}>{near.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</optgroup>}
            {rest.length > 0 && <optgroup label={near.length ? '其他国家和地区' : '全部机房'}>{rest.map((x: any) => <option key={x.id} value={x.id}>{x.name}（{x.country}）</option>)}</optgroup>}</Select>
          <Select label="SLA" {...bind('slaPolicyId')} hint={v.slaPolicyId ? '手工指定，不受项目和优先级调整影响' : `当前将使用：${autoSlaLabel}`}><option value="">{autoSlaLabel}</option>{cat?.slaPolicies.map((p: any) => <option key={p.id} value={p.id}>{p.code}</option>)}</Select>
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
        <section className="panel grid">
          <Input label="标题" required maxLength={200} wide {...bind('title')} />
          <Area label="故障描述" rows={5} maxLength={10000} {...bind('description')} />
          <Input label="故障类型" list="faults" hint="多个用逗号分开" {...bind('faultTypes')} /><datalist id="faults">{cat?.faultTypes.map((f: string) => <option key={f} value={f} />)}</datalist>
          <Select label="优先级" {...bind('priority')}>{['P1', 'P2', 'P3', 'P4'].map((p) => <option key={p}>{p}</option>)}</Select>
          <Check label="高危操作" {...check('highRisk')} />
        </section>
        <section className="panel grid">
          <Input label="设备 SN" maxLength={100} {...bind('deviceSn')} /><Input label="设备型号" maxLength={100} {...bind('deviceModel')} />
          <Input label="包间" maxLength={50} {...bind('room')} /><Input label="机柜" maxLength={50} {...bind('rack')} /><Input label="U 位" maxLength={50} {...bind('uPosition')} />
          <Input label="故障部件位置" maxLength={100} {...bind('faultPosition')} />
          <Input label="联系人" maxLength={200} {...bind('contact')} /><Input label="SOP 链接" type="url" maxLength={1000} {...bind('sopUrl')} />
        </section>
        <section className="panel grid">
          <PersonSelect label="跟单 TAM" role="tam" people={people} hint={project?.tamName ? `不选就用项目的 TAM：${project.tamName}` : undefined} {...bind('tamId')} />
          <PersonSelect label="二线支持" role="l2" people={people} {...bind('l2Id')} />
        </section>
        <section className="panel stack">
          <header><h2>需要的备件</h2><Button onClick={() => setParts([...parts, blankPart()])}>加一项</Button></header>
          {!parts.length && <p className="dim">现在就知道要换什么时在这里填，库管会马上收到通知。也可以建单后再申请。</p>}
          {parts.map((p, i) => <div className="grid part" key={p.key}>
            <Input label="备件名称" required maxLength={100} value={p.name} onChange={(e) => setPart(i, { name: e.target.value })} />
            <Input label="PN" maxLength={100} value={p.pn} onChange={(e) => setPart(i, { pn: e.target.value })} />
            <Input label="数量" type="number" min={1} max={999} required value={p.qty} onChange={(e) => setPart(i, { qty: e.target.value })} />
            <Select label="送到" value={p.deliverTo} onChange={(e) => setPart(i, { deliverTo: e.target.value })}><option value="warehouse">备件仓</option><option value="site">直接送机房</option></Select>
            <Button kind="quiet" onClick={() => setParts(parts.filter((_, n) => n !== i))}>移除这项</Button>
          </div>)}
        </section>
        {v.reportedAt && <p className="dim">报修时间按 {s.settings.timezone} 时区填写：{fmt(timeOr(v.reportedAt)!)}</p>}
      </Form>
    </>
  );
}
