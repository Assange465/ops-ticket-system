import { useState, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router';
import { api, useAction, useApi } from '../api.ts';
import { Form, idOrNull, PHOTO_KIND_LABEL, splitTags, timeOr, useFields, type ExtraFieldDef, type RequiredPhotoKind } from '../form.tsx';
import { fmt, ROLE, toInput } from '../format.ts';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Pager, Select } from '../ui.tsx';
import { SecurityLog } from './SecurityLog.tsx';

export function Admin() {
  const s = useSession();
  if (!s.can.manage) return <Empty>只有管理员能打开设置</Empty>;
  return (
    <>
      <h1>设置</h1>
      <nav className="tabs" aria-label="设置">
        {[['users', '账号'], ['vendors', '厂商'], ['customers', '最终客户'], ['projects', '项目'], ['sites', '机房'], ['sla', 'SLA 规则'], ['holidays', '节假日'], ['security', '登录记录']].map(([k, v]) => (
          <NavLink key={k} to={`/admin/${k}`}>{v}</NavLink>
        ))}
      </nav>
      <Routes>
        <Route path="users" element={<Users />} />
        <Route path="vendors" element={<Vendors />} />
        <Route path="customers" element={<Customers />} />
        <Route path="projects" element={<Projects />} />
        <Route path="sites" element={<Sites />} />
        <Route path="sla" element={<Policies />} />
        <Route path="holidays" element={<Holidays />} />
        <Route path="security" element={<SecurityLog />} />
        <Route path="*" element={<Navigate to="/admin/users" replace />} />
      </Routes>
    </>
  );
}

const PAGE = 20;
/** 名称、编号、国家地区里包含搜索的文字就算找到 */
const hit = (x: any, text: string) => [x.name, x.username, x.code, x.region, x.country, x.vendor, x.phone].some((f) => typeof f === 'string' && f.toLowerCase().includes(text));

function List({ q, rows, add, heads, line, edit }: { q: any; rows?: any[]; add: string; heads: string[]; line: (x: any) => ReactNode[]; edit: (x: any | undefined, close: () => void) => ReactNode }) {
  const [open, setOpen] = useState<{ item?: any } | null>(null);
  const [text, setText] = useState('');
  const [page, setPage] = useState(1);
  if (!rows) return <Loading error={q.error} retry={q.refetch} />;
  const word = text.trim().toLowerCase();
  const found = word ? rows.filter((x) => hit(x, word)) : rows;
  const at = Math.min(page, Math.max(1, Math.ceil(found.length / PAGE)));
  return (
    <>
      <div className="head">{rows.length > PAGE ? <Input label="搜索" type="search" placeholder="名称、编号、地区" value={text} onChange={(e) => { setText(e.target.value); setPage(1); }} /> : <span />}<Button kind="primary" onClick={() => setOpen({})}>{add}</Button></div>
      {!found.length ? <Empty>{word ? '没有找到' : '还没有内容'}</Empty> : <div className="table"><table className="cards"><thead><tr>{heads.map((h) => <th key={h}>{h}</th>)}<th /></tr></thead>
        <tbody>{found.slice((at - 1) * PAGE, at * PAGE).map((x) => <tr key={x.id} className={x.active === false ? 'off' : ''}>{line(x).map((c, i) => <td key={i} data-l={i ? heads[i] : undefined}>{c}</td>)}<td><Button onClick={() => setOpen({ item: x })}>修改</Button></td></tr>)}</tbody></table></div>}
      {found.length > PAGE && <Pager page={at} size={PAGE} total={found.length} onPage={setPage} />}
      {open && edit(open.item, () => setOpen(null))}
    </>
  );
}
const Off = ({ x }: { x: any }) => (x.active ? <span className="tag ok">启用</span> : <span className="tag mute">停用</span>);

function Users() {
  const q = useApi('/users');
  return <List q={q} rows={q.data?.rows} add="新增账号" heads={['姓名', '用户名', '角色', '地区', '状态']} line={(u) => [<b>{u.name}</b>, <span className="mono">{u.username}</span>, u.roles.map((r: string) => ROLE[r]).join('、'), u.region, <Off x={u} />]} edit={(u, close) => <UserDialog u={u} onClose={close} />} />;
}
function UserDialog({ u, onClose }: { u?: any; onClose: () => void }) {
  const a = useAction('账号已保存');
  const { v, set, bind, check } = useFields({ name: u?.name ?? '', username: u?.username ?? '', region: u?.region ?? '', phone: u?.phone ?? '', roles: u?.roles ?? [], active: u?.active ?? true, password: '' });
  const save = async () => { const { password, ...b } = v; if (await a.run(u ? 'PATCH' : 'POST', u ? `/users/${u.id}` : '/users', { ...b, ...(password ? { password } : {}) })) onClose(); };
  return (
    <Dialog title={u ? `修改账号：${u.name}` : '新增账号'} onClose={onClose}><Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
      <div className="grid"><Input label="姓名" required maxLength={80} {...bind('name')} /><Input label="用户名" required autoCapitalize="none" autoComplete="off" {...bind('username')} /><Input label="地区" maxLength={50} {...bind('region')} /><Input label="电话" type="tel" maxLength={50} {...bind('phone')} /></div>
      <fieldset><legend>角色</legend><div className="row">{Object.entries(ROLE).map(([k, label]) => <Check key={k} label={label} checked={v.roles.includes(k)} onChange={(e) => set({ roles: e.target.checked ? [...v.roles, k] : v.roles.filter((r: string) => r !== k) })} />)}</div></fieldset>
      <Input label={u ? '重置密码' : '初始密码'} required={!u} minLength={10} autoComplete="new-password" hint={u ? '不改就留空。重置后，这个人需要重新登录并设置新密码。' : '至少 10 位。首次登录时会要求换成自己的密码。'} {...bind('password')} />
      {u && <Check label="启用。停用后立即退出登录，历史记录保留。" {...check('active')} />}
    </Form></Dialog>
  );
}

const PHOTO_KINDS: RequiredPhotoKind[] = ['fault', 'onsite', 'part'];
function Vendors() {
  const q = useApi('/vendors');
  const [open, setOpen] = useState<{ item?: any } | null>(null);
  const rows: any[] | undefined = q.data?.rows;
  if (!rows) return <Loading error={q.error} retry={q.refetch} />;
  return (
    <>
      <div><Button kind="primary" onClick={() => setOpen({})}>新增厂商</Button></div>
      {!rows.length ? <Empty>还没有厂商配置</Empty> : (
        <div className="table">
          <table className="cards">
            <thead><tr><th>厂商</th><th>单号叫法</th><th>二线审核</th><th>必传照片</th><th>SN 检查</th><th>自定义字段</th><th>项目数</th><th /></tr></thead>
            <tbody>
              {rows.map((vd) => (
                <tr key={vd.id ?? `unconf-${vd.name}`}>
                  <td>
                    <b>{vd.name}</b>
                    {!vd.configured && <div><span className="tag warn">未配置（当前按默认值处理）</span></div>}
                  </td>
                  <td data-l="单号叫法">{vd.srLabel}</td>
                  <td data-l="二线审核">{vd.reviewRequired ? <span className="tag info">需要审核</span> : <span className="tag ok">免审核</span>}</td>
                  <td data-l="必传照片">{vd.requiredPhotos?.length ? vd.requiredPhotos.map((k: RequiredPhotoKind) => PHOTO_KIND_LABEL[k]).join('、') : '不限类型'}</td>
                  <td data-l="SN 检查">{[vd.requireNewSn && '新件', vd.requireBadSn && '坏件'].filter(Boolean).join('、') || '不检查'}</td>
                  <td data-l="自定义字段">{vd.extraFields.some((f: ExtraFieldDef) => f.active !== false) ? `${vd.extraFields.filter((f: ExtraFieldDef) => f.active !== false).length} 项` : '无'}</td>
                  <td data-l="项目数">{vd.projectCount ?? 0}</td>
                  <td><Button onClick={() => setOpen({ item: vd })}>{vd.configured ? '修改' : '补充配置'}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && <VendorDialog vendor={open.item} onClose={() => setOpen(null)} />}
    </>
  );
}

interface DraftField {
  uid: number;
  locked: boolean;
  key: string;
  label: string;
  stage: 'create' | 'finish';
  type: 'text' | 'select' | 'date';
  required: boolean;
  optionsText: string;
}

let fieldUid = 0;
function VendorDialog({ vendor, onClose }: { vendor?: any; onClose: () => void }) {
  const isUpdate = !!vendor?.configured && !!vendor?.id;
  const a = useAction('厂商配置已保存');
  const { v, set, bind, check } = useFields({
    name: vendor?.name ?? '',
    srLabel: vendor?.srLabel ?? 'SR',
    reviewRequired: vendor?.reviewRequired ?? true,
    requiredPhotos: (vendor?.requiredPhotos ?? []) as RequiredPhotoKind[],
    requireNewSn: vendor?.requireNewSn ?? true,
    requireBadSn: vendor?.requireBadSn ?? true,
    closePlatforms: (vendor?.closePlatforms ?? []).join('，'),
    returnDay: vendor?.returnDay ?? '',
  });
  const [fields, setFields] = useState<DraftField[]>(() =>
    (vendor?.extraFields ?? []).filter((f: ExtraFieldDef) => f.active !== false).map((f: ExtraFieldDef) => ({
      uid: ++fieldUid,
      locked: isUpdate,
      key: f.key,
      label: f.label,
      stage: f.stage,
      type: f.type,
      required: !!f.required,
      optionsText: (f.options ?? []).join('，'),
    })),
  );
  const addField = () => {
    if (fields.length >= 20) return;
    setFields((list) => [...list, { uid: ++fieldUid, locked: false, key: '', label: '', stage: 'create', type: 'text', required: false, optionsText: '' }]);
  };
  const updateField = (uid: number, patch: Partial<DraftField>) =>
    setFields((list) => list.map((f) => (f.uid === uid ? { ...f, ...patch } : f)));
  const moveField = (idx: number, dir: -1 | 1) =>
    setFields((list) => {
      const next = [...list];
      const to = idx + dir;
      if (to < 0 || to >= next.length) return list;
      const [item] = next.splice(idx, 1);
      next.splice(to, 0, item!);
      return next;
    });

  const save = async () => {
    const body = {
      name: v.name,
      srLabel: v.srLabel,
      reviewRequired: !!v.reviewRequired,
      requiredPhotos: v.requiredPhotos,
      requireNewSn: !!v.requireNewSn,
      requireBadSn: !!v.requireBadSn,
      closePlatforms: splitTags(v.closePlatforms),
      returnDay: v.returnDay ? Number(v.returnDay) : null,
      extraFields: fields.map((f) => ({
        key: f.key.trim(),
        label: f.label.trim(),
        stage: f.stage,
        type: f.type,
        required: !!f.required,
        options: f.type === 'select' ? splitTags(f.optionsText) : [],
      })),
    };
    if (await a.run(isUpdate ? 'PATCH' : 'POST', isUpdate ? `/vendors/${vendor.id}` : '/vendors', body)) onClose();
  };

  return (
    <Dialog title={isUpdate ? `修改厂商：${vendor.name}` : vendor ? `补充厂商配置：${vendor.name}` : '新增厂商'} onClose={onClose} wide>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <div className="note">修改厂商审核设置不会让已经在“待审核”状态的历史工单自动通过；新建项目时会自动预填这里的关单平台。</div>
        <div className="grid">
          <Input label="厂商名称" required maxLength={50} hint="改名时会同步更新关联项目" {...bind('name')} />
          <Input label="工单号叫法" required maxLength={30} placeholder="例如 SR 号、Case ID" {...bind('srLabel')} />
          <Input label="每月几号返还坏件" type="number" min={1} max={28} hint="到那天 09:00 提醒库管，不填就不提醒" {...bind('returnDay')} />
          <Input label="预填关单平台" wide hint="新建项目选该厂商时自动填入，多个用逗号分开" {...bind('closePlatforms')} />
        </div>
        <fieldset>
          <legend>流程与检查规则</legend>
          <Check label="修好后需要二线审核（取消勾选后，离场提交前会强制检查必填项、照片与 SN）" {...check('reviewRequired')} />
          <div className="row">
            <Check label="检查新件 SN" {...check('requireNewSn')} />
            <Check label="检查坏件 SN" {...check('requireBadSn')} />
          </div>
          <div className="field">
            <label>必须上传的照片类型（都不选则只需至少一张现场照片；备件照片只在用了备件时检查）</label>
            <div className="row">
              {PHOTO_KINDS.map((k) => (
                <Check
                  key={k}
                  label={PHOTO_KIND_LABEL[k]}
                  checked={v.requiredPhotos.includes(k)}
                  onChange={(e) => set({ requiredPhotos: e.target.checked ? [...v.requiredPhotos, k] : v.requiredPhotos.filter((x: string) => x !== k) })}
                />
              ))}
            </div>
          </div>
        </fieldset>
        <fieldset>
          <legend>自定义字段（{fields.length} / 20）</legend>
          {!fields.length && <p className="dim">还没有自定义字段。删除字段后，历史工单里已填的值仍会保留并显示。</p>}
          {fields.map((f, idx) => (
            <div key={f.uid} className="panel stack tight">
              <div className="row spread">
                <b>字段 {idx + 1}{f.label ? `：${f.label}` : ''}</b>
                <div className="row">
                  <Button kind="quiet" disabled={idx === 0} onClick={() => moveField(idx, -1)}>上移</Button>
                  <Button kind="quiet" disabled={idx === fields.length - 1} onClick={() => moveField(idx, 1)}>下移</Button>
                  <Button kind="danger" onClick={() => setFields((list) => list.filter((x) => x.uid !== f.uid))}>删除</Button>
                </div>
              </div>
              <div className="grid">
                <Input label="键名（key）" required disabled={f.locked} maxLength={40} pattern="[a-z0-9_]+" placeholder="例如 access_no" hint={f.locked ? '创建后不能修改键名' : '只能用小写字母、数字和下划线'} value={f.key} onChange={(e) => updateField(f.uid, { key: e.target.value })} />
                <Input label="显示名称" required maxLength={50} placeholder="例如 入室单号" value={f.label} onChange={(e) => updateField(f.uid, { label: e.target.value })} />
                <Select label="填写时机" value={f.stage} onChange={(e) => updateField(f.uid, { stage: e.target.value as 'create' | 'finish' })}>
                  <option value="create">建单时</option>
                  <option value="finish">离场提交时</option>
                </Select>
                <Select label="类型" value={f.type} onChange={(e) => updateField(f.uid, { type: e.target.value as 'text' | 'select' | 'date' })}>
                  <option value="text">文本</option>
                  <option value="select">下拉选择</option>
                  <option value="date">日期</option>
                </Select>
                {f.type === 'select' && (
                  <Input label="选项" required wide placeholder="多个选项用逗号分开，例如 标准，加急" value={f.optionsText} onChange={(e) => updateField(f.uid, { optionsText: e.target.value })} />
                )}
              </div>
              <Check label="必填" checked={f.required} onChange={(e) => updateField(f.uid, { required: e.target.checked })} />
            </div>
          ))}
          <div><Button disabled={fields.length >= 20} onClick={addField}>添加自定义字段</Button></div>
        </fieldset>
      </Form>
    </Dialog>
  );
}

const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
function Customers() {
  const q = useApi('/catalog');
  const ruleText = (rules: any[] = []) => {
    if (!rules.length) return '未设置';
    const order = [null, ...PRIORITIES];
    return [...rules]
      .sort((a, b) => order.indexOf(a.priority) - order.indexOf(b.priority))
      .map((r) => `${r.priority ?? '默认'}：${r.slaCode}`)
      .join('；');
  };
  return (
    <List
      q={q}
      rows={q.data?.endCustomers}
      add="新增客户"
      heads={['客户名称', 'SLA 规则', '备注', '状态']}
      line={(c) => [<b>{c.name}</b>, ruleText(c.slaRules), c.note, <Off x={c} />]}
      edit={(c, close) => <CustomerDialog c={c} policies={q.data?.slaPolicies ?? []} onClose={close} />}
    />
  );
}
function CustomerDialog({ c, policies, onClose }: { c?: any; policies: any[]; onClose: () => void }) {
  const a = useAction('最终客户已保存');
  const rules: any[] = c?.slaRules ?? [];
  const ruleOf = (priority: string | null) => {
    const hit = rules.find((r) => r.priority === priority);
    return hit ? String(hit.slaPolicyId) : '';
  };
  const { v, bind, check } = useFields({
    name: c?.name ?? '',
    note: c?.note ?? '',
    active: c?.active ?? true,
    defaultPolicyId: ruleOf(null),
    P1: ruleOf('P1'),
    P2: ruleOf('P2'),
    P3: ruleOf('P3'),
    P4: ruleOf('P4'),
  });
  const save = async () => {
    const slaRules: { priority: string | null; slaPolicyId: number }[] = [];
    if (v.defaultPolicyId) slaRules.push({ priority: null, slaPolicyId: Number(v.defaultPolicyId) });
    for (const p of PRIORITIES) {
      if (v[p]) slaRules.push({ priority: p, slaPolicyId: Number(v[p]) });
    }
    const body = { name: v.name, note: v.note, active: !!v.active, slaRules };
    if (await a.run(c ? 'PATCH' : 'POST', c ? `/end-customers/${c.id}` : '/end-customers', body)) onClose();
  };
  return (
    <Dialog title={c ? `修改客户：${c.name}` : '新增最终客户'} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        {c && <div className="note">修改客户 SLA 规则只影响之后建单或重新计算 SLA 的工单，已有工单保持不变。</div>}
        <div className="grid">
          <Input label="客户名称" required maxLength={100} wide {...bind('name')} />
          <Input label="备注" maxLength={500} wide {...bind('note')} />
        </div>
        <fieldset>
          <legend>客户 SLA 规则</legend>
          <div className="grid">
            <Select label="默认规则" {...bind('defaultPolicyId')}>
              <option value="">不设置</option>
              {policies.map((p: any) => <option key={p.id} value={p.id}>{p.code}</option>)}
            </Select>
            {PRIORITIES.map((p) => (
              <Select key={p} label={`${p} 规则`} {...bind(p)}>
                <option value="">沿用默认规则</option>
                {policies.map((x: any) => <option key={x.id} value={x.id}>{x.code}</option>)}
              </Select>
            ))}
          </div>
        </fieldset>
        {c && <Check label="启用。停用后不能再被新项目或改选的项目使用。" {...check('active')} />}
      </Form>
    </Dialog>
  );
}

function Projects() {
  const q = useApi('/catalog');
  return <List q={q} rows={q.data?.projects} add="新增项目" heads={['项目', '厂商', '最终客户', '国家地区', 'SLA', 'TAM', '状态']} line={(p) => [<><b>{p.name}</b><div><small className="mono">{p.code}</small></div></>, p.vendor, p.endCustomer ?? '', p.country, p.slaCode ?? '按客户规则', p.tamName, <Off x={p} />]} edit={(p, close) => <ProjectDialog p={p} cat={q.data} onClose={close} />} />;
}
function ProjectDialog({ p, cat, onClose }: { p?: any; cat: any; onClose: () => void }) {
  const a = useAction('项目已保存');
  const people = useApi('/users').data?.rows.filter((u: any) => (u.active && u.roles.includes('tam')) || u.id === p?.tamId) ?? [];
  const customers = (cat.endCustomers ?? []).filter((c: any) => c.active || c.id === p?.endCustomerId);
  const { v, set, bind, check } = useFields({ code: p?.code ?? '', name: p?.name ?? '', vendor: p?.vendor ?? '', endCustomerId: p?.endCustomerId ?? '', country: p?.country ?? '', slaPolicyId: p?.slaPolicyId ?? '', tamId: p?.tamId ?? '', closePlatforms: p?.closePlatforms.join('，') ?? '', badPartReturn: p?.badPartReturn ?? true, badDiskStays: p?.badDiskStays ?? false, startsOn: p?.startsOn ?? '', endsOn: p?.endsOn ?? '', active: p?.active ?? true });
  const [platformsTouched, setPlatformsTouched] = useState(!!p);
  const onVendorChange = (nextVendor: string) => {
    const patch: Record<string, any> = { vendor: nextVendor };
    if (!p && !platformsTouched) {
      const profile = (cat.vendorProfiles ?? []).find((x: any) => x.name.toLowerCase() === nextVendor.trim().toLowerCase());
      if (profile) patch.closePlatforms = (profile.closePlatforms ?? []).join('，');
    }
    set(patch);
  };
  const save = async () => { if (await a.run(p ? 'PATCH' : 'POST', p ? `/projects/${p.id}` : '/projects', { ...v, endCustomerId: idOrNull(v.endCustomerId), slaPolicyId: idOrNull(v.slaPolicyId), tamId: idOrNull(v.tamId), closePlatforms: splitTags(v.closePlatforms), startsOn: v.startsOn || null, endsOn: v.endsOn || null })) onClose(); };
  return (
    <Dialog title={p ? '修改项目' : '新增项目'} onClose={onClose}><Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
      <div className="grid"><Input label="项目名称" required maxLength={100} {...bind('name')} /><Input label="编号" required maxLength={50} {...bind('code')} />
        <Input label="厂商" required maxLength={50} list="vendors" name="vendor" value={v.vendor} onChange={(e) => onVendorChange(e.target.value)} /><datalist id="vendors">{cat.vendors.map((x: string) => <option key={x} value={x} />)}</datalist>
        <Select label="最终客户" {...bind('endCustomerId')}><option value="">未指定</option>{customers.map((x: any) => <option key={x.id} value={x.id}>{x.name}{!x.active ? '（已停用）' : ''}</option>)}</Select>
        <Input label="国家地区" required maxLength={50} list="countries" {...bind('country')} /><Countries cat={cat} />
        <Select label="SLA" {...bind('slaPolicyId')}><option value="">按客户规则</option>{cat.slaPolicies.map((x: any) => <option key={x.id} value={x.id}>{x.code}</option>)}</Select>
        <Select label="默认 TAM" {...bind('tamId')}><option value="">未指定</option>{people.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
        <Input label="开始日期" type="date" {...bind('startsOn')} /><Input label="结束日期" type="date" {...bind('endsOn')} />
        <Input label="客户关单平台" wide hint="新建项目时自动按厂商配置预填，多个用逗号分开。不填时只确认“客户”一项。" name="closePlatforms" value={v.closePlatforms} onChange={(e) => { setPlatformsTouched(true); set({ closePlatforms: e.target.value }); }} /></div>
      <Check label="坏件需要归还" {...check('badPartReturn')} /><Check label="坏硬盘留在客户现场，不带走" {...check('badDiskStays')} />{p && <Check label="启用" {...check('active')} />}
    </Form></Dialog>
  );
}
const Countries = ({ cat }: { cat: any }) => <datalist id="countries">{[...new Set([...cat.projects, ...cat.sites].map((x: any) => x.country as string))].map((x) => <option key={x} value={x} />)}</datalist>;

function Sites() {
  const q = useApi('/catalog');
  return <List q={q} rows={q.data?.sites} add="新增机房" heads={['机房', '国家地区', '时区', '驻场确认', '工人联系', '状态']} line={(x) => [<><b>{x.name}</b><div><small className="mono">{x.code}</small></div></>, x.country, x.timezone, x.onsiteConfirmRequired ? '需要' : '不需要', [x.workerChannel, x.workerContact].filter(Boolean).join('：'), <Off x={x} />]} edit={(x, close) => <SiteDialog x={x} cat={q.data} onClose={close} />} />;
}
function SiteDialog({ x, cat, onClose }: { x?: any; cat: any; onClose: () => void }) {
  const s = useSession();
  const a = useAction('机房已保存');
  const { v, bind, check } = useFields({ code: x?.code ?? '', name: x?.name ?? '', country: x?.country ?? '', timezone: x?.timezone ?? s.settings.timezone, address: x?.address ?? '', contact: x?.contact ?? '', onsiteConfirmRequired: x?.onsiteConfirmRequired ?? true, workerChannel: x?.workerChannel ?? '', workerContact: x?.workerContact ?? '', active: x?.active ?? true });
  return (
    <Dialog title={x ? '修改机房' : '新增机房'} onClose={onClose}><Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run(x ? 'PATCH' : 'POST', x ? `/sites/${x.id}` : '/sites', v)) onClose(); }}>
      <div className="grid"><Input label="机房名称" required maxLength={100} {...bind('name')} /><Input label="编号" required maxLength={50} {...bind('code')} /><Input label="国家地区" required maxLength={50} list="countries" {...bind('country')} /><Countries cat={cat} />
        <Input label="时区" required list="zones" hint="SLA 按这个时区计算" {...bind('timezone')} /><datalist id="zones">{Intl.supportedValuesOf('timeZone').map((z) => <option key={z} value={z} />)}</datalist>
        <Input label="地址" wide maxLength={300} {...bind('address')} /><Input label="驻场联系人" maxLength={200} {...bind('contact')} /><Input label="工人联系渠道" maxLength={200} {...bind('workerChannel')} /><Input label="工人联系人" maxLength={200} {...bind('workerContact')} /></div>
      <Check label="上门前需要驻场确认" {...check('onsiteConfirmRequired')} />{x && <Check label="启用" {...check('active')} />}
    </Form></Dialog>
  );
}

const KIND: Record<string, string> = { none: '不计算', hours: '小时', calendar_days: '自然日', business_days: '工作日', business_hours: '服务小时' };
const STOP: Record<string, string> = { closed: '确认结单时间', resolved: '现场修好时间' };
function Policies() {
  const q = useApi('/catalog');
  const desc = (p: any) => {
    if (p.kind === 'none') return KIND.none;
    if (p.kind === 'business_hours') return `${p.amount} 服务小时（${p.serviceFrom?.slice(0, 5)}–${p.serviceTo?.slice(0, 5)}）`;
    const parts = [`${p.amount} ${KIND[p.kind]}`];
    if (p.cutoff) parts.push(`${p.cutoff.slice(0, 5)} 截止`);
    if (p.lateAfter) parts.push(`晚于 ${p.lateAfter.slice(0, 5)} 按次日`);
    return parts.join('，');
  };
  return (
    <List
      q={q}
      rows={q.data?.slaPolicies}
      add="新增规则"
      heads={['名称', '计算方式', '工作日', '停表与预警', '说明']}
      line={(p) => [
        <b>{p.code}</b>,
        desc(p),
        ['business_days', 'business_hours'].includes(p.kind) ? p.workdays.map((d: number) => '一二三四五六日'[d - 1]).join('') : '',
        p.kind === 'none' ? '' : [p.stopAt ? STOP[p.stopAt] : '默认停表', p.riskHours !== null && p.riskHours !== undefined ? `提前 ${p.riskHours}h` : '默认预警'].join('，'),
        p.note,
      ]}
      edit={(p, close) => <PolicyDialog p={p} sites={q.data?.sites ?? []} onClose={close} />}
    />
  );
}
function PolicyDialog({ p, sites, onClose }: { p?: any; sites: any[]; onClose: () => void }) {
  const a = useAction('SLA 规则已保存');
  const { v, set, bind } = useFields({
    code: p?.code ?? '',
    kind: p?.kind ?? 'business_days',
    amount: p?.amount ?? 1,
    cutoff: p?.cutoff?.slice(0, 5) ?? '',
    workdays: p?.workdays ?? [1, 2, 3, 4, 5],
    serviceFrom: p?.serviceFrom?.slice(0, 5) ?? '09:00',
    serviceTo: p?.serviceTo?.slice(0, 5) ?? '18:00',
    lateAfter: p?.lateAfter?.slice(0, 5) ?? '',
    stopAt: p?.stopAt ?? '',
    riskHours: p?.riskHours ?? '',
    note: p?.note ?? '',
  });
  const [previewAt, setPreviewAt] = useState(() => toInput(new Date()));
  const [previewSiteId, setPreviewSiteId] = useState(() => String(sites[0]?.id ?? ''));
  const [previewResult, setPreviewResult] = useState<{ dueAt: string | null; timezone: string } | null>(null);
  const [previewError, setPreviewError] = useState<Error | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  const isDays = v.kind === 'calendar_days' || v.kind === 'business_days';
  const isBiz = v.kind === 'business_days' || v.kind === 'business_hours';
  const isBh = v.kind === 'business_hours';

  const buildPolicyPayload = () => ({
    kind: v.kind,
    amount: v.kind === 'none' ? 0 : Number(v.amount),
    cutoff: isDays && v.cutoff ? v.cutoff : null,
    workdays: isBiz ? v.workdays : [1, 2, 3, 4, 5],
    serviceFrom: isBh ? (v.serviceFrom || null) : null,
    serviceTo: isBh ? (v.serviceTo || null) : null,
    lateAfter: isDays && v.lateAfter ? v.lateAfter : null,
  });

  const runPreview = async () => {
    setPreviewError(null);
    setPreviewResult(null);
    if (!previewAt || !previewSiteId) {
      setPreviewError(new Error('请先填写试算报修时间并选择机房'));
      return;
    }
    setPreviewBusy(true);
    try {
      const res = await api<{ dueAt: string | null; timezone: string }>('POST', '/sla-policies/preview', {
        policy: buildPolicyPayload(),
        reportedAt: timeOr(previewAt),
        siteId: Number(previewSiteId),
      });
      setPreviewResult(res);
    } catch (e) {
      setPreviewError(e as Error);
    } finally {
      setPreviewBusy(false);
    }
  };

  const save = async () => {
    const body = {
      code: v.code,
      ...buildPolicyPayload(),
      stopAt: v.kind !== 'none' && v.stopAt ? v.stopAt : null,
      riskHours: v.kind !== 'none' && v.riskHours !== '' ? Number(v.riskHours) : null,
      note: v.note,
    };
    if (await a.run(p ? 'PATCH' : 'POST', p ? `/sla-policies/${p.id}` : '/sla-policies', body)) onClose();
  };

  return (
    <Dialog title={p ? '修改 SLA 规则' : '新增 SLA 规则'} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        {p && <div className="note">只影响之后建的工单。已有工单的截止时间不变。</div>}
        <div className="grid">
          <Input label="名称" required maxLength={30} {...bind('code')} />
          <Select label="计算方式" {...bind('kind')}>{Object.entries(KIND).map(([k, x]) => <option key={k} value={k}>{x}</option>)}</Select>
          {v.kind !== 'none' && <Input label="数量" type="number" min={0} max={1000} required {...bind('amount')} />}
          {isDays && <Input label="当天几点截止" type="time" hint="不填就和报修时刻相同" {...bind('cutoff')} />}
          {isDays && <Input label="晚于几点按次日" type="time" hint="当地报修时间超过这个点按次日报修计算" {...bind('lateAfter')} />}
          {isBh && <Input label="服务开始时间" type="time" required {...bind('serviceFrom')} />}
          {isBh && <Input label="服务结束时间" type="time" required {...bind('serviceTo')} />}
          {v.kind !== 'none' && (
            <Select label="停表时间" {...bind('stopAt')} hint="留空时使用系统默认设置">
              <option value="">跟随系统默认</option>
              <option value="closed">确认结单时间</option>
              <option value="resolved">现场修好时间</option>
            </Select>
          )}
          {v.kind !== 'none' && (
            <Input label="预警提前小时数" type="number" min={0} max={720} hint="留空时使用系统默认设置" {...bind('riskHours')} />
          )}
        </div>
        {isBiz && (
          <fieldset>
            <legend>工作日</legend>
            <div className="row">
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <Check
                  key={d}
                  label={'周' + '一二三四五六日'[d - 1]}
                  checked={v.workdays.includes(d)}
                  onChange={(e) => set({ workdays: e.target.checked ? [...v.workdays, d] : v.workdays.filter((x: number) => x !== d) })}
                />
              ))}
            </div>
          </fieldset>
        )}
        <Input label="说明" maxLength={200} {...bind('note')} />
        <fieldset>
          <legend>试算</legend>
          <div className="grid">
            <Input label="报修时间" type="datetime-local" value={previewAt} onChange={(e) => setPreviewAt(e.target.value)} />
            <Select label="机房" value={previewSiteId} onChange={(e) => setPreviewSiteId(e.target.value)}>
              <option value="">请选择机房</option>
              {sites.map((x: any) => <option key={x.id} value={x.id}>{x.name}（{x.timezone}）</option>)}
            </Select>
          </div>
          <div className="row">
            <Button busy={previewBusy} onClick={() => void runPreview()}>试算截止时间</Button>
            {previewResult && (
              <span className="tag ok">
                {previewResult.dueAt ? `截止：${fmt(previewResult.dueAt)}（按 ${previewResult.timezone} 计算）` : '不计算截止时间'}
              </span>
            )}
          </div>
          <ErrorNote error={previewError} />
        </fieldset>
      </Form>
    </Dialog>
  );
}

function Holidays() {
  const { data, error, refetch } = useApi('/holidays');
  const a = useAction('节假日已更新');
  const { v, set, bind } = useFields({ country: '', text: '' });
  const [bad, setBad] = useState('');
  const save = async () => {
    const rows = v.text.split('\n').map((l: string) => l.trim()).filter(Boolean).map((l: string) => { const [day, ...n] = l.split(/[\s,，]+/); return { country: v.country.trim(), day, name: n.join(' ') || '节假日' }; });
    const wrong = rows.find((r: any) => !/^\d{4}-\d{2}-\d{2}$/.test(r.day));
    setBad(wrong ? `“${wrong.day}”不是日期，请写成 2027-01-01` : '');
    if (!wrong && (await a.run('POST', '/holidays', { rows }))) set({ text: '' });
  };
  if (!data) return <Loading error={error} retry={refetch} />;
  return (
    <div className="cols">
      {!data.rows.length ? <Empty>还没有节假日。按工作日计算的 SLA 只会跳过周末。</Empty> : <div className="table"><table><thead><tr><th>日期</th><th>国家地区</th><th>名称</th><th /></tr></thead><tbody>{data.rows.map((h: any) => <tr key={h.country + h.day}><td className="num">{h.day}</td><td>{h.country}</td><td>{h.name}</td><td><Button kind="quiet" busy={a.busy} onClick={() => a.run('DELETE', `/holidays/${encodeURIComponent(h.country)}/${h.day}`)}>删除</Button></td></tr>)}</tbody></table></div>}
      <div className="panel"><Form submit="添加" busy={a.busy} error={a.error} onSubmit={save}>
        <Input label="国家地区" required maxLength={50} hint="要和机房的国家地区写法一致" {...bind('country')} />
        <Area label="日期和名称" required rows={6} placeholder={'2027-01-01 元旦\n2027-02-06 春节'} hint="每行一天，可以一次粘贴很多行" error={bad || undefined} {...bind('text')} /></Form>
        <p className="dim">只影响之后计算的截止时间。</p></div>
    </div>
  );
}
