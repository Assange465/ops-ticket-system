import { useState } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { ExtraFieldsInputs, findVendorConfig, Form, idOrNull, PersonSelect, splitTags, useFields, usePeople } from '../form.tsx';
import { fmt } from '../format.ts';
import { PartRows, partRow, partsBody, type PartRow } from '../PartRows.tsx';
import { PRIVACY, USE, type Phrase } from '../Phrases.tsx';
import { isBlank, names, toForm } from '../prefill.ts';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Select } from '../ui.tsx';

export function Templates() {
  const s = useSession();
  return (
    <>
      <h1>{s.can.create ? '模板和常用语' : '常用语'}</h1>
      {s.can.create && <nav className="tabs" aria-label="模板和常用语"><NavLink to="/templates/tickets">建单模板</NavLink><NavLink to="/templates/phrases">常用语</NavLink></nav>}
      <Routes>
        {s.can.create && <Route path="tickets" element={<TicketTemplates />} />}
        <Route path="phrases" element={<PhraseList />} />
        <Route path="*" element={<Navigate to={s.can.create ? '/templates/tickets' : '/templates/phrases'} replace />} />
      </Routes>
    </>
  );
}

const scope = (t: any) => (t.projectId ? `项目：${t.projectName}` : [t.vendor, t.country].filter(Boolean).join('，') || '所有项目');

function TicketTemplates() {
  const s = useSession();
  const q = useApi('/templates');
  const cat = useApi('/catalog').data;
  const [open, setOpen] = useState<{ item?: any } | null>(null);
  const rows: any[] | undefined = q.data?.rows;
  if (!rows || !cat) return <Loading error={q.error} retry={q.refetch} />;
  return (
    <>
      <div className="head"><p className="dim">建单时选了项目，就能选适用的模板，只填还空着的内容。</p>{s.can.templates && <Button kind="primary" onClick={() => setOpen({})}>新增模板</Button>}</div>
      {!rows.length ? <Empty>还没有模板。常见的故障各存一个，建单时不用每次从头填。</Empty> : (
        <div className="table"><table className="cards"><thead><tr><th>名称</th><th>适用范围</th><th>带入的内容</th><th>状态</th><th>最近修改</th><th /></tr></thead>
          <tbody>{rows.map((t) => (
            <tr key={t.id} className={t.active ? '' : 'off'}>
              <td><b>{t.name}</b></td><td data-l="适用范围">{scope(t)}</td><td data-l="带入">{names(Object.keys(toForm(t.content)))}</td>
              <td>{t.active ? <span className="tag ok">启用</span> : <span className="tag mute">停用</span>}</td>
              <td data-l="最近修改">{t.updatedByName} {fmt(t.updatedAt)}</td>
              <td>{s.can.templates && <Button onClick={() => setOpen({ item: t })}>修改</Button>}</td>
            </tr>))}</tbody></table></div>)}
      {open && <TemplateDialog t={open.item} cat={cat} onClose={() => setOpen(null)} />}
    </>
  );
}

function TemplateDialog({ t, cat, onClose }: { t?: any; cat: any; onClose: () => void }) {
  const a = useAction('模板已保存');
  const people = usePeople();
  const { extra: oldExtra, parts: oldParts, faultTypes, ...old } = t?.content ?? {};
  const { v, bind, check } = useFields({ name: t?.name ?? '', projectId: t?.projectId ?? '', vendor: t?.vendor ?? '', country: t?.country ?? '', active: t?.active ?? true, ...old, faultTypes: (faultTypes ?? []).join('，') });
  const [parts, setParts] = useState<PartRow[]>((oldParts ?? []).map((p: any) => partRow({ ...p, pn: p.pn ?? '' })));
  const [extra, setExtra] = useState<Record<string, string>>(oldExtra ?? {});
  const project = cat.projects.find((p: any) => String(p.id) === String(v.projectId));
  // 模板里不要求填必填项，建单时再检查
  const fields = findVendorConfig(cat, project?.vendor ?? v.vendor).extraFields.filter((f) => f.stage === 'create' && f.active !== false).map((f) => ({ ...f, required: false }));
  const countries = [...new Set(cat.projects.map((p: any) => p.country as string))].sort() as string[];
  const save = async () => {
    const content: Record<string, unknown> = {
      title: v.title, description: v.description, faultTypes: splitTags(v.faultTypes), priority: v.priority, highRisk: v.highRisk, contact: v.contact, sopUrl: v.sopUrl, l2Id: idOrNull(v.l2Id), parts: partsBody(parts),
      extra: Object.fromEntries(fields.map((f) => [f.key, extra[f.key] ?? '']).filter(([, x]) => x)),
    };
    // 没有填的不提交，建单时也就不带入
    const body = { name: v.name, projectId: idOrNull(v.projectId), vendor: v.vendor, country: v.country, active: v.active, content: Object.fromEntries(Object.entries(content).filter(([k, x]) => k === 'extra' || !isBlank(x))) };
    if (await a.run(t ? 'PATCH' : 'POST', t ? `/templates/${t.id}` : '/templates', t ? { ...body, version: t.version } : body)) onClose();
  };
  return (
    <Dialog wide title={t ? `修改模板：${t.name}` : '新增模板'} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <div className="grid">
          <Input label="模板名称" required maxLength={50} autoFocus placeholder="例如：换硬盘" {...bind('name')} />
        </div>
        <fieldset><legend>哪些项目能用</legend><div className="grid">
          <Select label="项目" {...bind('projectId')}><option value="">不限</option>{cat.projects.filter((p: any) => p.active || p.id === t?.projectId).map((p: any) => <option key={p.id} value={p.id}>{p.name}（{p.vendor}）</option>)}</Select>
          {!v.projectId && <><Select label="厂商" {...bind('vendor')}><option value="">不限</option>{cat.vendors.map((x: string) => <option key={x}>{x}</option>)}</Select>
            <Select label="国家或地区" {...bind('country')}><option value="">不限</option>{countries.map((x) => <option key={x}>{x}</option>)}</Select></>}
        </div></fieldset>
        <fieldset><legend>带入的内容，空着的不带入</legend>
          <div className="grid">
            <Input label="标题" maxLength={200} wide hint="可以写 {{机房}}、{{机柜}}、{{型号}}，建单时换成实际内容" {...bind('title')} />
            <Area label="故障描述" rows={4} maxLength={10000} hint={PRIVACY} {...bind('description')} />
            <Input label="故障类型" list="faults" hint="多个用逗号分开" {...bind('faultTypes')} /><datalist id="faults">{cat.faultTypes.map((f: string) => <option key={f} value={f} />)}</datalist>
            <Select label="优先级" {...bind('priority')}><option value="">不带入</option>{['P1', 'P2', 'P3', 'P4'].map((p) => <option key={p}>{p}</option>)}</Select>
            <Input label="联系人" maxLength={200} {...bind('contact')} /><Input label="SOP 链接" type="url" maxLength={1000} {...bind('sopUrl')} />
            <PersonSelect label="二线支持" role="l2" people={people} {...bind('l2Id')} />
            <ExtraFieldsInputs defs={fields} values={extra} onChange={(k, x) => setExtra((e) => ({ ...e, [k]: x }))} />
            <Check label="高危操作" {...check('highRisk')} />
          </div>
          <div className="row spread"><h3>需要的备件</h3><Button onClick={() => setParts([...parts, partRow()])}>加一项</Button></div>
          <PartRows rows={parts} onChange={setParts} />
        </fieldset>
        {t && <Check label="启用。停用后建单时不再列出。" {...check('active')} />}
      </Form>
    </Dialog>
  );
}

function PhraseList() {
  const s = useSession();
  const q = useApi<{ rows: Phrase[] }>('/phrases');
  const [open, setOpen] = useState<{ item?: Phrase } | null>(null);
  const [removing, setRemoving] = useState<Phrase | null>(null);
  const a = useAction('常用语已删除');
  if (!q.data) return <Loading error={q.error} retry={q.refetch} />;
  const uses = Object.keys(USE) as Phrase['use'][];
  return (
    <>
      <div className="head"><p className="dim">写离场结果、审核意见和处理记录时可以直接插入。</p><Button kind="primary" onClick={() => setOpen({})}>新增常用语</Button></div>
      {!q.data.rows.length && <Empty>还没有常用语</Empty>}
      {uses.map((use) => {
        const rows = q.data.rows.filter((p) => p.use === use);
        return rows.length > 0 && (
          <section className="panel" key={use}><h2>{USE[use]}</h2>
            <ul className="lines">{rows.map((p) => (
              <li key={p.id}><div><b>{p.title}</b> <span className={`tag ${p.shared ? 'info' : 'mute'}`}>{p.shared ? '所有人' : '我自己的'}</span>{[p.faultType, p.vendor].filter(Boolean).map((x) => <small key={x}> {x}</small>)}<p className="pre dim">{p.body}</p></div>
                {p.canEdit && <span className="row"><Button onClick={() => setOpen({ item: p })}>修改</Button><Button kind="quiet" onClick={() => setRemoving(p)}>删除</Button></span>}</li>))}</ul>
          </section>);
      })}
      {open && <PhraseDialog p={open.item} canShare={s.can.templates} onClose={() => setOpen(null)} />}
      {removing && (
        <Dialog title={`删除“${removing.title}”`} dirty={false} onClose={() => setRemoving(null)}>
          <div className="stack"><p>{removing.shared ? '删除后所有人都不能再用，不能恢复。' : '删除后不能恢复。'}已经写进工单的内容不受影响。</p><ErrorNote error={a.error} />
            <div className="actions"><Button onClick={() => setRemoving(null)}>不删除</Button><Button kind="danger" busy={a.busy} onClick={async () => { if (await a.run('DELETE', `/phrases/${removing.id}`)) setRemoving(null); }}>删除</Button></div></div>
        </Dialog>)}
    </>
  );
}

function PhraseDialog({ p, canShare, onClose }: { p?: Phrase; canShare: boolean; onClose: () => void }) {
  const a = useAction('常用语已保存');
  const cat = useApi('/catalog').data;
  const { v, bind, check } = useFields({ use: p?.use ?? 'findings', title: p?.title ?? '', body: p?.body ?? '', faultType: p?.faultType ?? '', vendor: p?.vendor ?? '', shared: false });
  const save = async () => {
    const { shared, ...b } = v;
    if (await a.run(p ? 'PATCH' : 'POST', p ? `/phrases/${p.id}` : '/phrases', p ? b : { ...b, shared })) onClose();
  };
  return (
    <Dialog title={p ? '修改常用语' : '新增常用语'} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <div className="grid">
          <Select label="用在哪里" {...bind('use')}>{Object.entries(USE).map(([k, x]) => <option key={k} value={k}>{x}</option>)}</Select>
          <Input label="名称" required maxLength={50} autoFocus {...bind('title')} />
          <Area label="内容" required rows={4} maxLength={1000} hint={PRIVACY} {...bind('body')} />
          <Input label="故障类型" maxLength={40} list="faults" hint="相同故障类型的工单会排在前面" {...bind('faultType')} /><datalist id="faults">{cat?.faultTypes.map((f: string) => <option key={f} value={f} />)}</datalist>
          {cat?.vendors.length > 0 && <Select label="厂商" {...bind('vendor')}><option value="">不限</option>{cat.vendors.map((x: string) => <option key={x}>{x}</option>)}</Select>}
        </div>
        {!p && canShare && <Check label="所有人都能用" {...check('shared')} />}
      </Form>
    </Dialog>
  );
}
