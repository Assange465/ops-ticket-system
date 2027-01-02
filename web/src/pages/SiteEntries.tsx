import { useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { Form, useFields } from '../form.tsx';
import { fmt, today } from '../format.ts';
import { UploadFiles } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { Area, Button, Dialog, Empty, ErrorNote, Input, Loading, Pager, Select } from '../ui.tsx';
import { ManyPick } from '../views/ManyPick.tsx';

export interface SiteEntry {
  id: number; room: string; people: string[]; permitted: string | null; validFrom: string; validTo: string; method: string | null; contact: string | null;
  version: number; updatedAt: string; updatedByName: string | null; state: 'expired' | 'future' | 'soon' | 'valid';
  sites: { id: number; name: string; country: string }[]; files: { id: number; filename: string; mime: string; size: number }[];
}
const STATE: Record<SiteEntry['state'], [string, string]> = { valid: ['有效', 'ok'], soon: ['快到期', 'warn'], expired: ['已过期', 'mute'], future: ['还没开始', 'mute'] };
const FILES = '.pdf,.docx,.xlsx,.txt,image/jpeg,image/png,image/webp,image/heic';

const two = (n: number) => String(n).padStart(2, '0');
/** 前后几个月，格式 2026-01 */
const shift = (month: string, n: number) => { const [y, m] = month.split('-').map(Number) as [number, number]; const d = new Date(Date.UTC(y, m - 1 + n, 1)); return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}`; };
const wholeMonth = (month: string) => { const [y, m] = month.split('-').map(Number) as [number, number]; return { validFrom: `${month}-01`, validTo: `${month}-${two(new Date(Date.UTC(y, m, 0)).getUTCDate())}` }; };
/** 同一年的不写年份 */
const days = (e: SiteEntry) => { const y = today().slice(0, 4); const s = (d: string) => (d.startsWith(y) && e.validFrom.startsWith(y) && e.validTo.startsWith(y) ? d.slice(5) : d); return `${s(e.validFrom)} 到 ${s(e.validTo)}`; };
export const EntryState = ({ e }: { e: SiteEntry }) => <><span className="nowrap">{days(e)}</span> <span className={`tag ${STATE[e.state][1]}`}>{STATE[e.state][0]}</span></>;
export const EntryFiles = ({ e }: { e: SiteEntry }) => <>{e.files.map((f) => <div key={f.id}><a href={`/api/site-entries/${e.id}/files/${f.id}`} target="_blank" rel="noreferrer">{f.filename}</a></div>)}</>;

/** 每个月哪些机房、哪个包间已经授权了哪些人。月份和筛选写在网址里 */
export function SiteEntries() {
  const s = useSession();
  const [q, setQ] = useSearchParams();
  const [text, setText] = useState(q.get('q') ?? '');
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
  const put = (patch: Record<string, string>) => setQ((old) => {
    const next = new URLSearchParams(old);
    next.delete('page');
    for (const [k, v] of Object.entries(patch)) if (v) next.set(k, v); else next.delete(k);
    return next;
  }, { replace: true });
  useEffect(() => { setText(q.get('q') ?? ''); }, [q.get('q')]);
  useEffect(() => {
    if (text.trim() === (q.get('q') ?? '')) return;
    const t = setTimeout(() => put({ q: text.trim() }), 350);
    return () => clearTimeout(t);
  }, [text]);
  const now = today().slice(0, 7);
  const month = q.get('month') ?? now;
  const go = (m: string) => put({ month: m === now ? '' : m });
  const { data, error, refetch } = useApi<{ total: number; page: number; size: number; rows: SiteEntry[]; sites: { id: number; name: string }[] }>('/site-entries?' + q, { keep: true });
  const canEdit = s.can.access;
  const add = () => setDialog(<EntryForm init={{ ...wholeMonth(month), siteIds: q.get('siteId') ?? '' }} onClose={close} />);
  const edit = (e: SiteEntry) => setDialog(<EntryForm entry={e} init={valuesOf(e)} onClose={close} />);
  const next = (e: SiteEntry) => setDialog(<EntryForm copy init={{ ...valuesOf(e), ...wholeMonth(shift(e.validTo.slice(0, 7), 1)) }} onClose={close} />);
  return (
    <>
      <div className="head"><h1>月度入室信息</h1>{canEdit && <div className="row"><Button kind="primary" onClick={add}>新增</Button></div>}</div>
      <section className="panel stack">
        <div className="form-grid filters">
          <Input label="月份" type="month" value={month} onChange={(e) => { if (/^20\d\d-\d\d$/.test(e.target.value)) go(e.target.value); }} />
          <Select label="机房" value={q.get('siteId') ?? ''} onChange={(e) => put({ siteId: e.target.value })}><option value="">全部机房</option>{(data?.sites ?? []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select>
          <Input label="搜索" type="search" placeholder="包间、人员、授权内容" value={text} onChange={(e) => setText(e.target.value)} />
        </div>
        <div className="row"><Button onClick={() => go(shift(month, -1))}>上个月</Button><Button disabled={month === now} onClick={() => go(now)}>本月</Button><Button onClick={() => go(shift(month, 1))}>下个月</Button></div>
      </section>
      {!data ? <Loading error={error} retry={refetch} /> : !data.rows.length ? (
        <Empty>{q.get('q') || q.get('siteId') ? '没有符合条件的入室信息。' : canEdit ? `${month} 还没有入室信息。上个月的可以在“上个月”里点“复制到下月”。` : `${month} 没有和你有关的入室信息。`}</Empty>
      ) : (
        <div className="table-box"><table className="cards entries"><thead><tr><th>机房和包间</th><th>人员</th><th>授权内容和文件</th><th>有效期</th><th>申请方法和联系方式</th>{canEdit && <th />}</tr></thead>
          <tbody>{data.rows.map((e) => (
            <tr key={e.id} className={e.state === 'expired' ? 'off' : ''}>
              <td><b>{e.sites.map((x) => x.name).join('、')}</b><div>{e.room}</div></td>
              <td data-l="人员">{e.people.join('、')}</td>
              <td data-l="授权内容"><span className="pre">{e.permitted}</span><EntryFiles e={e} /></td>
              <td data-l="有效期"><EntryState e={e} /></td>
              <td data-l="申请和联系" className="pre">{[e.method, e.contact].filter(Boolean).join('\n')}</td>
              {canEdit && <td><div className="row tight"><Button kind="quiet" onClick={() => edit(e)}>修改</Button><Button kind="quiet" onClick={() => next(e)}>复制到下月</Button></div></td>}
            </tr>))}</tbody></table></div>)}
      {data && data.total > data.size && <Pager page={data.page} size={data.size} total={data.total} onPage={(p) => { const n = new URLSearchParams(q); n.set('page', String(p)); setQ(n); }} />}
      {dialog}
    </>
  );
}

const valuesOf = (e: SiteEntry) => ({ siteIds: e.sites.map((x) => x.id).join(','), room: e.room, people: e.people.join('\n'), permitted: e.permitted ?? '', validFrom: e.validFrom, validTo: e.validTo, method: e.method ?? '', contact: e.contact ?? '' });
/** 一行一个人，也可以用逗号、顿号分开。姓名里的空格不拆 */
const names = (v: string) => [...new Set(v.split(/[\n,，、;；]/).map((x) => x.trim()).filter(Boolean))];

export function EntryForm({ entry, copy, init, onClose }: { entry?: SiteEntry; copy?: boolean; init: Record<string, string>; onClose: () => void }) {
  const cat = useApi('/catalog').data;
  const { v, set, bind } = useFields({ siteIds: '', room: '', people: '', permitted: '', validFrom: '', validTo: '', method: '', contact: '', ...init });
  const save = useAction(entry ? '已保存' : undefined);
  const drop = useAction('已删除');
  const [saved, setSaved] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);
  const id = entry?.id ?? saved;
  // 先保存才能传文件。保存后窗口留着，接着传
  const live = useApi<SiteEntry>(id ? `/site-entries/${id}` : null).data;
  const files = live?.files ?? entry?.files ?? [];
  const people = names(v.people);
  const submit = async () => {
    const body = { siteIds: String(v.siteIds).split(',').filter(Boolean).map(Number), room: v.room, people, permitted: v.permitted, validFrom: v.validFrom, validTo: v.validTo, method: v.method, contact: v.contact };
    if (entry) { if (await save.run('PUT', `/site-entries/${entry.id}`, { ...body, version: entry.version })) onClose(); return; }
    const r = await save.run('POST', '/site-entries', body);
    if (r) setSaved(r.id);
  };
  const upload = id && (
    <div className="stack tight"><b>授权文件</b>
      {files.length > 0 && <ul className="lines">{files.map((f) => <li key={f.id}><a href={`/api/site-entries/${id}/files/${f.id}`} target="_blank" rel="noreferrer">{f.filename}</a>
        <Button kind="quiet" busy={drop.busy} onClick={() => { if (window.confirm(`删除文件“${f.filename}”吗？`)) void drop.run('DELETE', `/site-entries/${id}/files/${f.id}`); }}>删除</Button></li>)}</ul>}
      <UploadFiles url={`/site-entries/${id}/files`} accept={FILES} label="上传授权文件" /></div>);
  if (saved) return (
    <Dialog title="已保存，可以上传授权文件" onClose={onClose} dirty={false}>
      <div className="stack"><p>{v.room}，{v.validFrom} 到 {v.validTo}。没有文件可以直接点“完成”。</p>{upload}<ErrorNote error={drop.error} /><div className="actions"><Button kind="primary" onClick={onClose}>完成</Button></div></div>
    </Dialog>);
  return (
    <Dialog title={entry ? '修改入室信息' : copy ? '复制到下月' : '新增入室信息'} onClose={onClose} wide>
      <Form submit={entry ? '保存' : '保存，下一步传文件'} busy={save.busy} error={save.error ?? drop.error} onSubmit={() => void submit()}
        extra={entry && (asking ? <><span>删除后不能恢复，文件也会一起删掉。</span><Button kind="danger" busy={drop.busy} onClick={async () => { if (await drop.run('DELETE', `/site-entries/${entry.id}`)) onClose(); }}>确定删除</Button><Button onClick={() => setAsking(false)}>不删</Button></> : <Button kind="quiet" onClick={() => setAsking(true)}>删除这条</Button>)}>
        {copy && <div className="note">请核对新的有效期和人员。授权文件不会带过来，拿到新的再上传。</div>}
        <div className="form-grid">
          <ManyPick label="机房 *" empty="请选择，可以选几个" value={v.siteIds} onChange={(x) => set({ siteIds: x })} options={(cat?.sites ?? []).filter((x: any) => x.active || String(v.siteIds).split(',').includes(String(x.id))).map((x: any) => [String(x.id), x.name])} />
          <Input label="包间" required maxLength={200} {...bind('room')} />
          <Input label="有效期起" type="date" required {...bind('validFrom')} />
          <Input label="有效期止" type="date" required min={v.validFrom || undefined} {...bind('validTo')} />
        </div>
        <Area label="人员" maxLength={30000} hint={people.length ? `共 ${people.length} 人` : '一行一个，也可以用逗号或顿号分开。不要写证件号码'} {...bind('people')} />
        <Area label="授权内容" maxLength={3000} {...bind('permitted')} />
        <div className="form-grid"><Area wide={false} label="申请方法" maxLength={1000} {...bind('method')} /><Area wide={false} label="联系方式" maxLength={500} {...bind('contact')} /></div>
        {entry && <>{upload}{entry.updatedByName && <small>最后由 {entry.updatedByName} 在 {fmt(entry.updatedAt)} 修改</small>}</>}
      </Form>
    </Dialog>
  );
}
