import { useState, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { Form, idOrNull, splitTags, useFields } from '../form.tsx';
import { ROLE } from '../format.ts';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Dialog, Empty, Input, Loading, Select } from '../ui.tsx';

export function Admin() {
  const s = useSession();
  if (!s.can.manage) return <Empty>只有管理员能打开设置</Empty>;
  return (
    <>
      <h1>设置</h1>
      <nav className="tabs" aria-label="设置">{[['users', '账号'], ['projects', '项目'], ['sites', '机房'], ['sla', 'SLA 规则'], ['holidays', '节假日']].map(([k, v]) => <NavLink key={k} to={`/admin/${k}`}>{v}</NavLink>)}</nav>
      <Routes><Route path="users" element={<Users />} /><Route path="projects" element={<Projects />} /><Route path="sites" element={<Sites />} /><Route path="sla" element={<Policies />} /><Route path="holidays" element={<Holidays />} /><Route path="*" element={<Navigate to="/admin/users" replace />} /></Routes>
    </>
  );
}

function List({ q, rows, add, heads, line, edit }: { q: any; rows?: any[]; add: string; heads: string[]; line: (x: any) => ReactNode[]; edit: (x: any | undefined, close: () => void) => ReactNode }) {
  const [open, setOpen] = useState<{ item?: any } | null>(null);
  if (!rows) return <Loading error={q.error} retry={q.refetch} />;
  return (
    <>
      <div><Button kind="primary" onClick={() => setOpen({})}>{add}</Button></div>
      {!rows.length ? <Empty>还没有内容</Empty> : <div className="table"><table className="cards"><thead><tr>{heads.map((h) => <th key={h}>{h}</th>)}<th /></tr></thead>
        <tbody>{rows.map((x) => <tr key={x.id} className={x.active === false ? 'off' : ''}>{line(x).map((c, i) => <td key={i} data-l={i ? heads[i] : undefined}>{c}</td>)}<td><Button onClick={() => setOpen({ item: x })}>修改</Button></td></tr>)}</tbody></table></div>}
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
      <div className="grid"><Input label="姓名" required maxLength={50} {...bind('name')} /><Input label="用户名" required autoCapitalize="none" autoComplete="off" {...bind('username')} /><Input label="地区" maxLength={50} {...bind('region')} /><Input label="电话" type="tel" maxLength={50} {...bind('phone')} /></div>
      <fieldset><legend>角色</legend><div className="row">{Object.entries(ROLE).map(([k, label]) => <Check key={k} label={label} checked={v.roles.includes(k)} onChange={(e) => set({ roles: e.target.checked ? [...v.roles, k] : v.roles.filter((r: string) => r !== k) })} />)}</div></fieldset>
      <Input label={u ? '重置密码' : '初始密码'} required={!u} minLength={10} autoComplete="new-password" hint={u ? '不改就留空。重置后，这个人需要重新登录并设置新密码。' : '至少 10 位。首次登录时会要求换成自己的密码。'} {...bind('password')} />
      {u && <Check label="启用。停用后立即退出登录，历史记录保留。" {...check('active')} />}
    </Form></Dialog>
  );
}

function Projects() {
  const q = useApi('/catalog');
  return <List q={q} rows={q.data?.projects} add="新增项目" heads={['项目', '厂商', '国家地区', 'SLA', 'TAM', '客户关单平台', '状态']} line={(p) => [<><b>{p.name}</b><div><small className="mono">{p.code}</small></div></>, p.vendor, p.country, p.slaCode, p.tamName, p.closePlatforms.join('、'), <Off x={p} />]} edit={(p, close) => <ProjectDialog p={p} cat={q.data} onClose={close} />} />;
}
function ProjectDialog({ p, cat, onClose }: { p?: any; cat: any; onClose: () => void }) {
  const a = useAction('项目已保存');
  const people = useApi('/users').data?.rows.filter((u: any) => (u.active && u.roles.includes('tam')) || u.id === p?.tamId) ?? [];
  const { v, bind, check } = useFields({ code: p?.code ?? '', name: p?.name ?? '', vendor: p?.vendor ?? '', endCustomer: p?.endCustomer ?? '', country: p?.country ?? '', slaPolicyId: p?.slaPolicyId ?? '', tamId: p?.tamId ?? '', closePlatforms: p?.closePlatforms.join('，') ?? '', badPartReturn: p?.badPartReturn ?? true, startsOn: p?.startsOn ?? '', endsOn: p?.endsOn ?? '', active: p?.active ?? true });
  const save = async () => { if (await a.run(p ? 'PATCH' : 'POST', p ? `/projects/${p.id}` : '/projects', { ...v, slaPolicyId: idOrNull(v.slaPolicyId), tamId: idOrNull(v.tamId), closePlatforms: splitTags(v.closePlatforms), startsOn: v.startsOn || null, endsOn: v.endsOn || null })) onClose(); };
  return (
    <Dialog title={p ? '修改项目' : '新增项目'} onClose={onClose}><Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
      <div className="grid"><Input label="项目名称" required maxLength={100} {...bind('name')} /><Input label="编号" required maxLength={50} {...bind('code')} />
        <Input label="厂商" required maxLength={50} list="vendors" {...bind('vendor')} /><datalist id="vendors">{cat.vendors.map((x: string) => <option key={x} value={x} />)}</datalist><Input label="最终客户" maxLength={100} {...bind('endCustomer')} />
        <Input label="国家地区" required maxLength={50} list="countries" {...bind('country')} /><Countries cat={cat} />
        <Select label="SLA" {...bind('slaPolicyId')}><option value="">无</option>{cat.slaPolicies.map((x: any) => <option key={x.id} value={x.id}>{x.code}</option>)}</Select>
        <Select label="默认 TAM" {...bind('tamId')}><option value="">未指定</option>{people.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
        <Input label="开始日期" type="date" {...bind('startsOn')} /><Input label="结束日期" type="date" {...bind('endsOn')} />
        <Input label="客户关单平台" wide hint="结单前要逐个确认的平台，多个用逗号分开。不填时只确认“客户”一项。" {...bind('closePlatforms')} /></div>
      <Check label="坏件需要归还" {...check('badPartReturn')} />{p && <Check label="启用" {...check('active')} />}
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

const KIND: Record<string, string> = { none: '不计算', hours: '小时', calendar_days: '自然日', business_days: '工作日' };
function Policies() {
  const q = useApi('/catalog');
  return <List q={q} rows={q.data?.slaPolicies} add="新增规则" heads={['名称', '计算方式', '工作日', '说明']} line={(p) => [<b>{p.code}</b>, p.kind === 'none' ? KIND.none : `${p.amount} ${KIND[p.kind]}${p.cutoff ? `，${p.cutoff.slice(0, 5)} 截止` : ''}`, p.kind === 'business_days' ? p.workdays.map((d: number) => '一二三四五六日'[d - 1]).join('') : '', p.note]} edit={(p, close) => <PolicyDialog p={p} onClose={close} />} />;
}
function PolicyDialog({ p, onClose }: { p?: any; onClose: () => void }) {
  const a = useAction('SLA 规则已保存');
  const { v, set, bind } = useFields({ code: p?.code ?? '', kind: p?.kind ?? 'business_days', amount: p?.amount ?? 1, cutoff: p?.cutoff?.slice(0, 5) ?? '', workdays: p?.workdays ?? [1, 2, 3, 4, 5], note: p?.note ?? '' });
  return (
    <Dialog title={p ? '修改 SLA 规则' : '新增 SLA 规则'} onClose={onClose}><Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run(p ? 'PATCH' : 'POST', p ? `/sla-policies/${p.id}` : '/sla-policies', { ...v, amount: Number(v.amount), cutoff: v.cutoff || null })) onClose(); }}>
      {p && <div className="note">只影响之后建的工单。已有工单的截止时间不变。</div>}
      <div className="grid"><Input label="名称" required maxLength={30} {...bind('code')} /><Select label="计算方式" {...bind('kind')}>{Object.entries(KIND).map(([k, x]) => <option key={k} value={k}>{x}</option>)}</Select>
        {v.kind !== 'none' && <Input label="数量" type="number" min={0} max={1000} required {...bind('amount')} />}{v.kind.endsWith('days') && <Input label="当天几点截止" type="time" hint="不填就和报修时刻相同" {...bind('cutoff')} />}</div>
      {v.kind === 'business_days' && <fieldset><legend>工作日</legend><div className="row">{[1, 2, 3, 4, 5, 6, 7].map((d) => <Check key={d} label={'周' + '一二三四五六日'[d - 1]} checked={v.workdays.includes(d)} onChange={(e) => set({ workdays: e.target.checked ? [...v.workdays, d] : v.workdays.filter((x: number) => x !== d) })} />)}</div></fieldset>}
      <Input label="说明" maxLength={200} {...bind('note')} />
    </Form></Dialog>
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
