import { useRef, useState } from 'react';
import { api, ApiError, useAction, useApi } from '../../api.ts';
import { Form, idOrNull, splitTags, useFields } from '../../form.tsx';
import { fmt, fromInput, toInput } from '../../format.ts';
import { PersonPicker } from '../../PersonPicker.tsx';
import { useSession } from '../../session.tsx';
import { CopyButton } from '../../dialogs.tsx';
import { Area, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Select, toast } from '../../ui.tsx';
import { PERSONAL, PERSONAL_KEYS, personNote, range, SelfButton, StatusTag, type AccessPerson, type AccessRequest, type Personal, type PersonalKey } from './common.tsx';

/** saved 是已经保存的末四位。idNo 这几项没有改过时是 undefined，不提交 */
type Row = { key: number; id?: number; copyFrom?: number; userId: number | null; name: string; company: string; saved: Personal | null; open: boolean } & Partial<Personal>;
export interface Prefill { siteId?: number | null; projectId?: number | null; ticketNumber?: string | null; ticketId?: number | null; reason?: string; plannedIn?: string | null; plannedOut?: string | null; note?: string | null; people?: { id?: number; copyFrom?: number; personal?: Personal | null; userId?: number | null; name: string; company?: string | null }[] }

let seq = 0;
const rowsOf = (list: Prefill['people'] = []): Row[] => list.map((p) => ({ key: ++seq, id: p.id, copyFrom: p.copyFrom, saved: p.personal ?? null, open: false, userId: p.userId ?? null, name: p.name, company: p.company ?? '' }));
const wall = (v: string) => Date.parse(v + ':00Z');

/** 新增和修改用同一张表单。时间按机房时区填写 */
export function AccessForm({ init, edit, copy, onClose }: { init: Prefill; edit?: { id: number; version: number }; copy?: boolean; onClose: () => void }) {
  const cat = useApi('/catalog');
  return (
    <Dialog wide title={edit ? '修改入室登记' : copy ? '复制入室登记' : '新增入室登记'} onClose={onClose}>
      {cat.data ? <Fields {...{ init, edit, copy, onClose }} cat={cat.data} /> : <Loading error={cat.error} retry={() => cat.refetch()} />}
    </Dialog>
  );
}

function Fields({ init, edit, copy, onClose, cat }: { init: Prefill; edit?: { id: number; version: number }; copy?: boolean; onClose: () => void; cat: any }) {
  const s = useSession();
  const zoneOf = (id: unknown): string => cat.sites.find((x: any) => String(x.id) === String(id))?.timezone || s.settings.timezone;
  const start = zoneOf(init.siteId);
  const { v, set, bind } = useFields({
    siteId: init.siteId ?? '', projectId: init.projectId ?? '', ticket: init.ticketNumber ?? '', reason: init.reason ?? '设备维修', note: init.note ?? '',
    plannedIn: toInput(init.plannedIn, start), plannedOut: toInput(init.plannedOut, start),
  });
  const zone = zoneOf(v.siteId);
  const [people, setPeople] = useState<Row[]>(() => rowsOf(init.people));
  const [names, setNames] = useState('');
  const [company, setCompany] = useState('');
  const [hint, setHint] = useState('');
  const a = useAction();
  const [bad, setBad] = useState<ApiError | null>(null);
  const lastIn = useRef(v.plannedIn as string);

  // 改了入室时间，离开时间跟着移动，停留多久不变。复制时只改一处就行
  const moveIn = (next: string) => {
    const ok = next && next >= '2000';
    const out = ok && lastIn.current && v.plannedOut ? new Date(wall(v.plannedOut) + wall(next) - wall(lastIn.current)).toISOString().slice(0, 16) : v.plannedOut;
    if (ok) lastIn.current = next;
    set({ plannedIn: next, plannedOut: out });
  };
  const addNames = (): boolean => {
    const have = new Set(people.filter((p) => !p.userId).map((p) => `${p.name}\n${p.company}`.toLowerCase()));
    const all = splitTags(names).map((x) => x.replace(/\s+/g, ' '));
    const fresh = all.filter((n) => !have.has(`${n}\n${company.trim()}`.toLowerCase()));
    if (!all.length) return false;
    setPeople([...people, ...rowsOf(fresh.map((name) => ({ name, company: company.trim() })))]);
    setNames('');
    setHint(`加了 ${fresh.length} 个人${fresh.length < all.length ? `，${all.length - fresh.length} 个已经在名单里` : ''}。请核对姓名有没有分错。`);
    return true;
  };
  const patch = (key: number, p: Partial<Row>) => setPeople((l) => l.map((x) => (x.key === key ? { ...x, ...p } : x)));

  const save = async (confirmed = false) => {
    setBad(null);
    if (addNames()) { setHint('刚粘贴的人已经加进名单，请核对后再保存。'); return; }
    let ticketId: number | null = null;
    const no = String(v.ticket).trim();
    if (no && no === init.ticketNumber) ticketId = init.ticketId ?? null;
    else if (no) {
      try {
        const hit = (await api('GET', `/tickets?q=${encodeURIComponent(no)}`)).rows.filter((t: any) => t.number.toLowerCase() === no.toLowerCase() || t.sr?.toLowerCase() === no.toLowerCase());
        if (hit.length !== 1) { setBad(new ApiError(400, 'ticket', hit.length ? '有几张工单都对得上，请填系统里的工单号' : '没有找到这张工单，请核对单号')); return; }
        ticketId = hit[0].id;
      } catch (e) { setBad(e as ApiError); return; }
    }
    const body = {
      siteId: Number(v.siteId), projectId: idOrNull(v.projectId), ticketId, reason: v.reason, note: v.note, plannedIn: fromInput(v.plannedIn, zone), plannedOut: fromInput(v.plannedOut, zone), confirmed,
      people: people.map((p) => ({ ...(p.id ? { id: p.id } : {}), userId: p.userId, name: p.name, company: p.company || null, ...(p.copyFrom ? { copyFrom: p.copyFrom } : {}), ...Object.fromEntries(PERSONAL_KEYS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]])) })),
    };
    const r = edit ? await a.run('PUT', `/access/${edit.id}`, { ...body, version: edit.version }) : await a.run('POST', '/access', body);
    if (!r) return;
    toast(r.reset ? `已保存。机房或时间改了，${r.reset} 个人回到待申请` : edit ? '已保存' : `已登记 ${people.length} 个人`);
    onClose();
  };
  const error = bad ?? a.error;
  const overlap = a.error?.code === 'overlap' && !bad;
  return (
    <Form submit={edit ? '保存' : `登记 ${people.length} 个人`} busy={a.busy} error={overlap ? null : error} onSubmit={() => void save()}
      extra={overlap && <Button busy={a.busy} onClick={() => void save(true)}>仍然保存</Button>}>
      {copy && <p className="dim">内容和原来一样，状态重新从待申请开始。改好日期就能保存。</p>}
      <div className="grid">
        <Select label="机房" required {...bind('siteId')}><option value="">请选择</option>{cat.sites.filter((x: any) => x.active || x.id === init.siteId).map((x: any) => <option key={x.id} value={x.id}>{x.name}（{x.country}）</option>)}</Select>
        <Select label="项目" {...bind('projectId')}><option value="">不指定</option>{cat.projects.filter((x: any) => x.active || x.id === init.projectId).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
        <Input label="计划入室" type="datetime-local" required hint={v.siteId ? `机房当地时间（${zone}）` : '先选机房'} value={v.plannedIn} onChange={(e) => moveIn(e.target.value)} />
        <Input label="计划离开" type="datetime-local" required min={v.plannedIn || undefined} hint={v.siteId ? `机房当地时间（${zone}）` : undefined} {...bind('plannedOut')} />
        <Input label="关联工单号" maxLength={80} hint="可以不填" {...bind('ticket')} />
        <Input label="事由" required maxLength={500} {...bind('reason')} />
        <Area label="备注" rows={2} maxLength={1000} {...bind('note')} />
      </div>
      <fieldset><legend>人员（{people.length}）</legend>
        {people.length > 0 && <ul className="lines access-names">{people.map((p) => (
          <li key={p.key}>
            {p.userId ? <div><b>{p.name}</b> <small className="dim">系统里的账号</small></div> : <>
              <input aria-label="姓名" required maxLength={100} value={p.name} onChange={(e) => patch(p.key, { name: e.target.value })} />
              <input aria-label={`${p.name}的公司`} placeholder="公司" maxLength={100} value={p.company} onChange={(e) => patch(p.key, { company: e.target.value })} /></>}
            <Button kind="quiet" aria-expanded={p.open} aria-label={`${p.name}的证件和电话`} onClick={() => patch(p.key, { open: !p.open })}>{filled(p) ? '证件 ✓' : '证件'}</Button>
            <Button kind="quiet" aria-label={`去掉${p.name}`} onClick={() => setPeople(people.filter((x) => x.key !== p.key))}>去掉</Button>
            {p.open && <PersonalFields p={p} onChange={(x) => patch(p.key, x)} />}</li>))}</ul>}
        {people.some((p) => p.open) && <p className="dim">证件号码、签证和电话加密保存，只有 TAM、二线、管理员和本人能看，每次查看都留记录。{s.settings.personalDays > 0 && `计划离开 ${s.settings.personalDays} 天后自动清除。`}</p>}
        {hint && <p className="dim" role="status">{hint}</p>}
        <div className="grid">
          <PersonPicker label="加系统里的人" load={false} value="" allowEmpty={false} excludeIds={people.flatMap((p) => (p.userId ? [p.userId] : []))}
            onChange={(_, p) => { if (p) { setPeople([...people, ...rowsOf([{ userId: p.id, name: p.name }])]); setHint(''); } }} />
          <Input label="外部人员的公司" maxLength={100} hint="对下面粘贴的人都有效" value={company} onChange={(e) => setCompany(e.target.value)} />
          <Area label="加外部人员" rows={3} hint="一行一个，或者用逗号、顿号分开。姓名里的空格不会拆开。" value={names} onChange={(e) => setNames(e.target.value)} />
        </div>
        <div><Button disabled={!names.trim()} onClick={addNames}>加进名单</Button></div>
      </fieldset>
      {overlap && <div className="note warn" role="alert"><div>{a.error!.message}<ul>{(a.error!.details ?? []).map((h: any) => <li key={`${h.requestId}${h.name}`}>{h.name}：{range(h, zone)}</li>)}</ul></div></div>}
    </Form>
  );
}

const filled = (p: Row) => PERSONAL_KEYS.some((k) => (p[k] !== undefined ? p[k] : p.saved?.[k]));
/** 已经保存的只显示末四位，要改就重新填 */
function PersonalFields({ p, onChange }: { p: Row; onChange: (x: Partial<Personal>) => void }) {
  const MAX: Record<PersonalKey, number> = { idNo: 50, visa: 100, phone: 40 };
  return (
    <div className="grid personal">{PERSONAL_KEYS.map((k) => {
      const saved = p.saved?.[k];
      if (saved && p[k] === undefined) return (
        <div key={k} className="field"><label>{PERSONAL[k]}</label><div className="row"><span className="mono">{saved}</span>
          <Button kind="quiet" aria-label={`重新填写${p.name}的${PERSONAL[k]}`} onClick={() => onChange({ [k]: '' })}>重新填写</Button></div></div>);
      return <Input key={k} label={PERSONAL[k]} aria-label={`${p.name}的${PERSONAL[k]}`} type={k === 'phone' ? 'tel' : 'text'} autoComplete="off" spellCheck={false} maxLength={MAX[k]} value={p[k] ?? ''}
        placeholder={k === 'visa' ? '类型、号码、到期日' : undefined} hint={saved ? '留空保存会清除原来的' : undefined} onChange={(e) => onChange({ [k]: e.target.value })} />;
    })}</div>
  );
}

const show = (field: string, x: any, zone?: string) => (x === null || x === undefined || x === '' ? '空' : ['计划入室', '计划离开'].includes(field) ? fmt(x, zone) : String(x));

/** 一张申请的全部内容和修改记录 */
export function AccessDetail({ id, onClose, onEdit }: { id: number; onClose: () => void; onEdit: (r: AccessRequest, copy: boolean) => void }) {
  const { data: r, error, refetch } = useApi(`/access/${id}`);
  const zone = r?.timezone || undefined;
  return (
    <Dialog wide title={r ? `${r.siteName}，${range(r, zone)}` : '入室登记'} onClose={onClose} dirty={false}>
      {!r ? <Loading error={error} retry={refetch} /> : (
        <div className="stack">
          <dl><dt>机房</dt><dd>{r.siteName}（{r.country}，{zone ?? '系统时区'}）</dd>{r.projectName && <><dt>项目</dt><dd>{[r.projectName, r.customerName].filter(Boolean).join('，')}</dd></>}
            {r.ticketNumber && <><dt>工单</dt><dd><a href={`/tickets/${r.ticketId}`}>{r.ticketNumber}</a></dd></>}<dt>事由</dt><dd className="pre">{r.reason}</dd>{r.note && <><dt>备注</dt><dd className="pre">{r.note}</dd></>}
            <dt>登记</dt><dd>{r.createdByName ?? '系统'} {fmt(r.createdAt)}</dd></dl>
          <People list={r.people} zone={zone} />
          {r.people.some((p: AccessPerson) => p.personal) && <Reveal id={id} onSeen={() => void refetch()} />}
          <div className="actions"><SelfButton r={r} />{r.canEdit && <><Button onClick={() => onEdit(r, true)}>复制</Button><Button kind="primary" onClick={() => onEdit(r, false)}>修改</Button></>}</div>
          <details><summary>修改记录（{r.log.length}）</summary><ul className="lines">{r.log.map((l: any) => (
            <li key={l.id}><div><b>{l.action}</b> <small>{l.userName ?? '系统'} {fmt(l.createdAt)}</small>
              {l.changes.map((c: any, i: number) => <div key={i}><small>{c.field}：{c.from !== null && c.from !== undefined && c.from !== '' && `${show(c.field, c.from, zone)} 改成 `}{show(c.field, c.to, zone)}{c.at && `，${fmt(c.at, zone)}`}{c.reason && `，原因：${c.reason}`}</small></div>)}</div></li>))}</ul></details>
        </div>)}
    </Dialog>
  );
}
export const People = ({ list, zone }: { list: AccessPerson[]; zone?: string }) => (
  <ul className="lines">{list.map((p) => <li key={p.id}><div>{p.name}{p.company && <small className="dim"> {p.company}</small>}{personNote(p, zone) && <div><small>{personNote(p, zone)}</small></div>}{p.personal && <div><small>{PERSONAL_KEYS.filter((k) => p.personal![k]).map((k) => `${PERSONAL[k]} ${p.personal![k]}`).join('，')}</small></div>}</div><StatusTag value={p.status} /></li>)}</ul>);

/** 点了才读完整内容，服务器会留记录。关掉窗口就没有了 */
function Reveal({ id, onSeen }: { id: number; onSeen: () => void }) {
  const [rows, setRows] = useState<(Personal & { id: number; name: string; company: string | null })[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    setBusy(true); setError(null);
    try { setRows((await api('GET', `/access/${id}/personal`)).rows); onSeen(); } catch (e) { setError(e as Error); }
    setBusy(false);
  };
  if (!rows) return <div><Button busy={busy} onClick={() => void load()}>查看证件和电话</Button> <small className="dim">会记下是谁看的</small><ErrorNote error={error} /></div>;
  const text = [['姓名', '公司', ...PERSONAL_KEYS.map((k) => PERSONAL[k])], ...rows.map((p) => [p.name, p.company ?? '', ...PERSONAL_KEYS.map((k) => p[k] ?? '')])].map((l) => l.join('\t')).join('\n');
  return (
    <section className="stack tight" aria-label="证件和电话">
      <div className="table"><table className="cards"><thead><tr><th>姓名</th>{PERSONAL_KEYS.map((k) => <th key={k}>{PERSONAL[k]}</th>)}</tr></thead><tbody>{rows.map((p) => (
        <tr key={p.id}><td><b>{p.name}</b></td>{PERSONAL_KEYS.map((k) => <td key={k} data-l={PERSONAL[k]} className="personal-value">{p[k] ?? '没有填'}</td>)}</tr>))}</tbody></table></div>
      <div className="row"><CopyButton text={text} label="复制，可以粘贴到表格" /><Button kind="quiet" onClick={() => setRows(null)}>收起</Button></div>
    </section>
  );
}

/** 含证件的单独导出，先说清楚再下载 */
export function PersonalExport({ query, total, onClose }: { query: string; total: number; onClose: () => void }) {
  return (
    <Dialog title="导出含证件和电话的名单" onClose={onClose} dirty={false}>
      <div className="stack">
        <p>会导出当前筛选出的 {total} 张申请，文件里有完整的证件号码、签证和电话。每张申请都会记下是你导出的。</p>
        <p className="dim">文件下载以后系统就管不到了，用完请删除。</p>
        <div className="actions"><a className="btn primary" href={`/api/access/export?${new URLSearchParams([...new URLSearchParams(query), ['personal', '1']])}`} onClick={() => setTimeout(onClose, 300)}>下载 Excel</a></div>
      </div>
    </Dialog>
  );
}

/** 从表格导入名单：先看结果，再写入 */
export function AccessImport({ onClose }: { onClose: () => void }) {
  const a = useAction();
  const file = useRef<File | null>(null);
  const run = useRef(0);
  const [o, setO] = useState({ sheet: '', order: '', skip: false });
  const [p, setP] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const send = (mode: string, x: typeof o) => {
    const q = new URLSearchParams({ mode, ...(x.sheet ? { sheet: x.sheet } : {}), ...(x.order ? { order: x.order } : {}), ...(mode === 'commit' && x.skip ? { skipErrors: '1' } : {}) });
    const f = new FormData(); f.append('file', file.current!);
    return [`/access/import?${q}`, f] as const;
  };
  const preview = async (x: typeof o) => {
    if (!file.current) return;
    const mine = ++run.current;
    setO(x); setBusy(true); setError(null);
    try { const r = await api('POST', ...send('preview', x)); if (mine === run.current) setP(r); } catch (e) { if (mine === run.current) { setP(null); setError(e as Error); } }
    if (mine === run.current) setBusy(false);
  };
  const commit = async () => { const r = await a.run('POST', ...send('commit', o)); if (r) { toast(`写入了 ${r.people} 个人`); onClose(); } };
  return (
    <Dialog wide title="从表格导入入室名单" onClose={onClose} dirty={!!p && p.people > 0}>
      <div className="stack">
        <p className="dim">支持 .xlsx 和 CSV，每行一个人。必须有机房、姓名、计划入室、计划离开；可以有公司、事由、项目、工单号、状态、原因、实际入室、实际离开、备注、证件号码、签证、电话。证件号码那一列要设成文本，不然长号码会丢掉后几位。时间按机房当地时间写。机房和项目要和系统里的名称或编号一样。</p>
        <Input label="文件" type="file" accept=".xlsx,.csv" onChange={(e) => { file.current = e.target.files?.[0] ?? null; setP(null); void preview({ ...o, sheet: '', skip: false }); }} />
        {busy && <p role="status">正在读取…</p>}
        <ErrorNote error={error ?? a.error} />
        {p && !busy && <>
          <div className="grid">
            {p.sheets.length > 1 && <Select label="工作表" value={p.sheet ?? ''} onChange={(e) => void preview({ ...o, sheet: e.target.value })}>{p.sheets.map((x: any) => <option key={x.name} value={x.name}>{x.name}（{x.rows} 行）</option>)}</Select>}
            <Select label="03/04/2026 这样的日期" value={o.order} onChange={(e) => void preview({ ...o, order: e.target.value })}><option value="">分不清时报错</option><option value="dmy">日在前</option><option value="mdy">月在前</option></Select>
          </div>
          <p><b>共 {p.rows} 行，新增 {p.requests} 张申请、{p.people} 个人</b>{p.outside > 0 && `，其中 ${p.outside} 个按外部人员登记`}{p.unchanged > 0 && `；${p.unchanged} 个以前已经登记过，不会重复`}</p>
          {p.unknownColumns.length > 0 && <p className="dim">没有用到的列：{p.unknownColumns.join('、')}</p>}
          {p.warnings.length > 0 && <details><summary>提醒 {p.warnings.length} 条</summary><ul>{p.warnings.slice(0, 100).map((w: any, i: number) => <li key={i}>第 {w.row} 行：{w.message}</li>)}</ul></details>}
          {p.errors.length > 0 && <>
            <div className="table"><table className="cards"><thead><tr><th>行</th><th>列</th><th>内容</th><th>原因</th></tr></thead><tbody>{p.errors.slice(0, 200).map((e: any, i: number) => <tr key={i}><td data-l="行">{e.row}</td><td data-l="列">{e.column}</td><td data-l="内容">{e.value || '空'}</td><td>{e.message}</td></tr>)}</tbody></table></div>
            {p.errors.length > 200 && <p className="dim">只列出前 200 处，共 {p.errors.length} 处。</p>}
            <Check label="跳过有错误的行，只写入正确的" checked={o.skip} onChange={(e) => setO({ ...o, skip: e.target.checked })} /></>}
          {p.people === 0 && !p.errors.length && <Empty>没有新的内容要写入。</Empty>}
          <div className="actions"><Button kind="primary" busy={a.busy} disabled={!p.people || (p.errors.length > 0 && !o.skip)} onClick={() => void commit()}>写入 {p.people} 个人</Button></div>
        </>}
      </div>
    </Dialog>
  );
}
