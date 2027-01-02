import { useState, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { fmt } from '../format.ts';
import { useSession } from '../session.tsx';
import { btn, Button, Check, Empty, ErrorNote, Input, Loading, Pager, Select } from '../ui.tsx';
import { CaseDialog, Files, ImportDialog, SopDialog } from './knowledge/forms.tsx';
import { Row } from './Ticket.tsx';

export const CaseState = ({ value }: { value: string }) => <span className={`tag ${value === 'solved' ? 'ok' : 'warn'}`}>{value === 'solved' ? '已解决' : '处理中'}</span>;
const Off = ({ on }: { on: boolean }) => (on ? null : <span className="tag mute">已停用</span>);

export function Knowledge() {
  return (
    <Routes>
      <Route path="sops" element={<List what="sops" />} />
      <Route path="cases" element={<List what="cases" />} />
      <Route path="sops/:id" element={<SopPage />} />
      <Route path="cases/:id" element={<CasePage />} />
      <Route path="*" element={<Navigate to="/knowledge/sops" replace />} />
    </Routes>
  );
}

/** 搜索条件写在网址里，看完一份再返回还在原来的位置 */
function List({ what }: { what: 'sops' | 'cases' }) {
  const s = useSession();
  const go = useNavigate();
  const sop = what === 'sops';
  const [q, setQ] = useSearchParams();
  const [text, setText] = useState(q.get('q') ?? '');
  const [dialog, setDialog] = useState<ReactNode>(null);
  const { data, error, refetch } = useApi(`/knowledge/${what}?${q}`, { keep: true });
  const cat = useApi('/catalog', { keep: true }).data;
  const set = (k: string, v: string) => setQ((o) => { const n = new URLSearchParams(o); if (v) n.set(k, v); else n.delete(k); if (k !== 'page') n.delete('page'); return n; });
  const sel = (k: string) => ({ value: q.get(k) ?? '', onChange: (e: { target: { value: string } }) => set(k, e.target.value) });
  const vendors: string[] = [...new Set<string>((cat?.projects ?? []).map((p: any) => p.vendor))];
  const close = () => setDialog(null);
  const words = q.get('q')?.split(/\s+/)[0] ?? '';
  return (
    <>
      <div className="head"><h1>SOP 和故障库</h1>
        <div className="row">
          <a className={btn()} href={`/api/knowledge/export/${what}`}>导出全部</a>
          {s.can.knowledge && <><Button onClick={() => setDialog(<ImportDialog kind={sop ? 'sop' : 'case'} onClose={close} />)}>从表格导入</Button>
            <Button kind="primary" onClick={() => setDialog(sop ? <SopDialog kinds={data?.kinds ?? []} onDone={(id) => go(`/knowledge/sops/${id}`)} onClose={close} /> : <CaseDialog onDone={(id) => go(`/knowledge/cases/${id}`)} onClose={close} />)}>{sop ? '新增 SOP' : '新增案例'}</Button></>}
        </div></div>
      <nav className="tabs" aria-label="SOP 和故障库"><NavLink to="/knowledge/sops">SOP</NavLink><NavLink to="/knowledge/cases">故障案例</NavLink></nav>
      <section className="panel stack">
        <form className="row" onSubmit={(e) => { e.preventDefault(); set('q', text.trim()); }}>
          <input type="search" className="grow" aria-label="搜索" placeholder={sop ? '标题、正文、附件里的文字' : '标题、现象、处理办法、附件里的文字'} maxLength={200} value={text} onChange={(e) => { setText(e.target.value); if (!e.target.value) set('q', ''); }} />
          <Button type="submit">搜索</Button></form>
        <div className="form-grid filters">
          {sop ? <Select label="类型" {...sel('kind')}><option value="">全部</option>{(data?.kinds ?? []).map((k: string) => <option key={k}>{k}</option>)}</Select>
            : <><Select label="状态" {...sel('state')}><option value="">全部</option><option value="open">处理中</option><option value="solved">已解决</option></Select>
              <Select label="等级" {...sel('level')}><option value="">全部</option>{['P1', 'P2', 'P3', 'P4'].map((x) => <option key={x}>{x}</option>)}</Select></>}
          <Select label="厂商" {...sel('vendor')}><option value="">全部</option>{vendors.map((x) => <option key={x}>{x}</option>)}</Select>
          <Input label="故障类型" {...sel('faultType')} />
        </div>
        <Check label="包括已停用的" checked={q.get('off') === '1'} onChange={(e) => set('off', e.target.checked ? '1' : '')} />
      </section>
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? <Empty>{q.toString() ? '没有符合条件的内容。' : sop ? '还没有 SOP。' : '还没有故障案例。处理完工单后，可以在工单页存成案例。'}</Empty> : (
        <><section className="panel"><ul className="lines">{data.rows.map((x: any) => (
          <li key={x.id}><div>
            <Link to={`/knowledge/${what}/${x.id}`}><b>{x.title}</b></Link> {sop ? <span className="tag">{x.kind}</span> : <CaseState value={x.state} />} {x.level && <span className="tag">{x.level}</span>} <Off on={x.active} />
            {x.snippet ? <div className="clip"><Mark text={x.snippet} word={words} /></div> : (x.summary ?? x.symptom) && <div className="clip">{x.summary ?? x.symptom}</div>}
            <small className="dim">{[x.models.join('、'), x.faultTypes.join('、'), x.vendors.join('、'), x.files.length > 0 && `${x.files.length} 个附件`, sop && `第 ${x.version} 版`, `${x.updatedByName ?? ''} ${fmt(x.updatedAt)}`].filter(Boolean).join('，')}</small></div></li>))}</ul></section>
          <Pager page={data.page} size={data.size} total={data.total} onPage={(p) => set('page', String(p))} /></>)}
      {dialog}
    </>
  );
}

function Mark({ text, word }: { text: string; word: string }) {
  const i = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
  return i < 0 ? <>{text}</> : <>…{text.slice(0, i)}<mark>{text.slice(i, i + word.length)}</mark>{text.slice(i + word.length)}…</>;
}

const Match = ({ d }: { d: any }) => <>{d.models.length > 0 && <Row k="设备型号">{d.models.join('、')}</Row>}{d.faultTypes.length > 0 && <Row k="故障类型">{d.faultTypes.join('、')}</Row>}{d.vendors.length > 0 && <Row k="厂商">{d.vendors.join('、')}</Row>}</>;

function SopPage() {
  const s = useSession();
  const { id } = useParams();
  const [q, setQ] = useSearchParams();
  const v = q.get('version');
  const { data: d, error, refetch } = useApi(`/knowledge/sops/${id}${v ? `?version=${v}` : ''}`, { keep: true });
  const a = useAction('已保存');
  const [editing, setEditing] = useState(false);
  if (!d) return <Loading error={error} retry={refetch} />;
  const old = d.version !== d.currentVersion;
  return (
    <>
      <Link to="/knowledge/sops">返回列表</Link>
      <div className="head"><h1>{d.title}</h1><div className="row">
        <a className={btn()} href={`/api/knowledge/export/sops?id=${d.id}`}>导出</a>
        {s.can.knowledge && !old && <><Button busy={a.busy} onClick={() => void a.run('POST', `/knowledge/sops/${d.id}/active`, { active: !d.active })}>{d.active ? '停用' : '启用'}</Button><Button kind="primary" onClick={() => setEditing(true)}>修改并发布新版本</Button></>}
      </div></div>
      <p className="row"><span className="tag">{d.kind}</span><span>第 {d.version} 版，{d.createdByName} {fmt(d.createdAt)}</span><Off on={d.active} /></p>
      <ErrorNote error={a.error} />
      {old && <div className="note warn"><span>这是旧版本，现在用的是第 {d.currentVersion} 版。</span><span className="row"><Button onClick={() => setQ({})}>看当前版本</Button>
        {s.can.knowledge && <Button busy={a.busy} onClick={async () => { if (await a.run('POST', `/knowledge/sops/${d.id}/restore`, { version: d.currentVersion, from: d.version })) setQ({}); }}>恢复成新版本</Button>}</span></div>}
      <div className="cols"><div className="stack">
        {d.summary && <section className="panel"><p className="pre">{d.summary}</p></section>}
        {d.body && <section className="panel"><h2>正文</h2><div className="pre">{d.body}</div></section>}
        {d.files.length > 0 && <section className="panel"><h2>附件</h2><Files files={d.files} /></section>}
      </div><div className="stack">
        <section className="panel"><h2>适用范围</h2><dl><Match d={d} />{d.url && <Row k="链接"><a href={d.url} target="_blank" rel="noreferrer noopener">打开</a></Row>}</dl>{!d.models.length && !d.faultTypes.length && <p className="dim">没有写型号和故障类型，不会自动推荐。</p>}</section>
        <section className="panel"><h2>版本</h2><ul className="lines">{d.versions.map((x: any) => <li key={x.version}><div>{x.version === d.version ? <b>第 {x.version} 版</b> : <Link to={x.version === d.currentVersion ? '?' : `?version=${x.version}`}>第 {x.version} 版</Link>} <small className="dim">{x.createdByName} {fmt(x.createdAt)}</small>{x.note && <div><small>{x.note}</small></div>}</div></li>)}</ul></section>
      </div></div>
      {editing && <SopDialog sop={d} kinds={[]} onDone={() => setEditing(false)} onClose={() => setEditing(false)} />}
    </>
  );
}

function CasePage() {
  const s = useSession();
  const { id } = useParams();
  const { data: d, error, refetch } = useApi(`/knowledge/cases/${id}`);
  const a = useAction('已保存');
  const [editing, setEditing] = useState(false);
  if (!d) return <Loading error={error} retry={refetch} />;
  return (
    <>
      <Link to="/knowledge/cases">返回列表</Link>
      <div className="head"><h1>{d.title}</h1>{s.can.knowledge && <div className="row"><Button busy={a.busy} onClick={() => void a.run('POST', `/knowledge/cases/${d.id}/active`, { active: !d.active })}>{d.active ? '停用' : '启用'}</Button><Button kind="primary" onClick={() => setEditing(true)}>修改</Button></div>}</div>
      <p className="row"><CaseState value={d.state} />{d.level && <span className="tag">{d.level}</span>}<Off on={d.active} /><span>{d.updatedByName} {fmt(d.updatedAt)}</span></p>
      <ErrorNote error={a.error} />
      <div className="cols"><div className="stack">
        {[['现象', d.symptom], ['原因', d.cause], ['处理办法', d.solution]].map(([l, t]) => t && <section key={l} className="panel"><h2>{l}</h2><div className="pre">{t}</div></section>)}
        {d.files.length > 0 && <section className="panel"><h2>附件</h2><Files files={d.files} /></section>}
      </div><div className="stack">
        <section className="panel"><h2>适用范围</h2><dl><Match d={d} />{d.sourceTicketId && <Row k="来源工单"><Link to={`/tickets/${d.sourceTicketId}`}>{d.sourceTicketNumber}</Link></Row>}</dl>{!d.models.length && !d.faultTypes.length && <p className="dim">没有写型号和故障类型，不会自动推荐。</p>}</section>
      </div></div>
      {editing && <CaseDialog item={d} onDone={() => setEditing(false)} onClose={() => setEditing(false)} />}
    </>
  );
}
