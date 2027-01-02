import { useRef, useState } from 'react';
import { api, useAction, useApi, type ApiError } from '../../api.ts';
import { Form, splitTags, useFields, type Values } from '../../form.tsx';
import { Area, Button, Dialog, ErrorNote, Input, Loading, Select } from '../../ui.tsx';

export interface Doc { id: number; filename: string; mime: string; size: number; textState: 'ok' | 'empty' | 'failed' | 'none' }
const MAX = 50 * 1024 * 1024;
export const ACCEPT = '.jpg,.jpeg,.png,.webp,.heic,.pdf,.docx,.xlsx,.mp4,.txt,.log';
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const silent = (f: Doc) => f.textState !== 'ok' && !/^(image|video)\//.test(f.mime);

export const Files = ({ files, onRemove }: { files: Doc[]; onRemove?: (id: number) => void }) => (
  <ul className="lines">{files.map((f) => (
    <li key={f.id}><div><a href={`/api/knowledge/files/${f.id}`} target="_blank" rel="noreferrer">{f.filename}</a> <small className="dim">{size(f.size)}</small>
      {silent(f) && <div><small className="dim">搜不到这个附件里的内容</small></div>}</div>
      {onRemove && <Button kind="quiet" onClick={() => onRemove(f.id)}>移除</Button>}</li>))}</ul>
);

/** 一次可以选多个，逐个上传。没成功的留着，可以只重传那几个 */
function FileField({ files, onChange, onBusy }: { files: Doc[]; onChange: (next: (old: Doc[]) => Doc[]) => void; onBusy: (on: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [left, setLeft] = useState(0);
  const [failed, setFailed] = useState<{ file: File; message: string }[]>([]);
  const send = async (list: File[]) => {
    setFailed([]); onBusy(true);
    const bad: { file: File; message: string }[] = [];
    for (const [i, file] of list.entries()) {
      setLeft(list.length - i);
      if (file.size > MAX) { bad.push({ file, message: '文件太大，最多 50 MB' }); continue; }
      const fd = new FormData();
      fd.append('file', file);
      try { const doc: Doc = await api('POST', '/knowledge/files', fd); onChange((old) => [...old, doc]); } catch (e) { bad.push({ file, message: (e as ApiError).message }); }
    }
    setLeft(0); setFailed(bad); onBusy(false);
  };
  return (
    <fieldset><legend>附件</legend>
      {files.length > 0 && <Files files={files} onRemove={(id) => onChange((old) => old.filter((f) => f.id !== id))} />}
      <input ref={ref} type="file" hidden multiple accept={ACCEPT} aria-label="选择附件" onChange={(e) => { const list = [...(e.target.files ?? [])]; e.target.value = ''; if (list.length) void send(list); }} />
      <Button busy={left > 0} onClick={() => ref.current!.click()}>{left ? `正在上传，还剩 ${left} 个` : '添加附件'}</Button>
      <p className="hint">图片、PDF、Word、Excel、MP4、TXT 和 LOG，每个最多 50 MB</p>
      {failed.length > 0 && <div className="note bad" role="alert"><div className="stack tight">{failed.map((x) => <div key={x.file.name}>{x.file.name}：{x.message.replace(`${x.file.name}：`, '')}</div>)}
        <div><Button onClick={() => void send(failed.map((x) => x.file))}>重传这 {failed.length} 个</Button></div></div></div>}
    </fieldset>
  );
}

const tagsOf = (d: any) => ({ vendors: (d?.vendors ?? []).join('、'), models: (d?.models ?? []).join('、'), faultTypes: (d?.faultTypes ?? []).join('、') });
const tagsBody = (v: Values) => ({ vendors: splitTags(v.vendors), models: splitTags(v.models), faultTypes: splitTags(v.faultTypes) });
function Tags({ bind }: { bind: (n: string) => any }) {
  const vendors: string[] = [...new Set<string>((useApi('/catalog', { keep: true }).data?.projects ?? []).map((p: any) => p.vendor))];
  return (
    <fieldset><legend>什么工单会推荐这份资料</legend>
      <p className="hint">型号或故障类型和工单相同时推荐。几个用顿号分开。</p>
      <div className="form-grid"><Input label="设备型号" {...bind('models')} /><Input label="故障类型" {...bind('faultTypes')} /><Input label="厂商" list="knowledge-vendors" hint="不填表示不限厂商" {...bind('vendors')} /></div>
      <datalist id="knowledge-vendors">{vendors.map((x) => <option key={x} value={x} />)}</datalist></fieldset>
  );
}

/** 新增 SOP，或者在已有的 SOP 上发布新版本 */
export function SopDialog({ sop, kinds, onDone, onClose }: { sop?: any; kinds: string[]; onDone: (id: number) => void; onClose: () => void }) {
  const a = useAction(sop ? '新版本已发布' : 'SOP 已保存');
  const [files, setFiles] = useState<Doc[]>(sop?.files ?? []);
  const [busy, setBusy] = useState(false);
  const { v, bind } = useFields({ title: sop?.title ?? '', kind: sop?.kind ?? '', summary: sop?.summary ?? '', body: sop?.body ?? '', url: sop?.url ?? '', note: '', ...tagsOf(sop) });
  const body = { title: v.title, kind: v.kind, summary: v.summary, body: v.body, url: v.url, note: v.note, ...tagsBody(v), files: files.map((f) => f.id) };
  const send = async (id?: number, version?: number, old?: any) => {
    // 从“新增”发布到已有的一份时，没填的摘要和适用范围沿用原来的，不会悄悄清掉
    const keep = old ? Object.fromEntries(['summary', 'vendors', 'models', 'faultTypes'].filter((k) => !(body as any)[k]?.length).map((k) => [k, old[k]])) : {};
    const r = await a.run('POST', id ? `/knowledge/sops/${id}/versions` : '/knowledge/sops', id ? { ...body, ...keep, version } : body);
    if (r) onDone(r.id);
  };
  const same = a.error?.code === 'sop_exists' ? a.error.details : null;
  const old = useApi(same ? `/knowledge/sops/${same.id}` : null).data;
  return (
    <Dialog title={sop ? `发布新版本：${sop.title}` : '新增 SOP'} wide onClose={onClose}>
      <Form submit={sop ? '发布新版本' : '保存'} busy={a.busy || busy} error={same ? null : a.error} onSubmit={() => void send(sop?.id, sop?.currentVersion)}>
        <div className="form-grid"><Input label="标题" required maxLength={200} {...bind('title')} /><Input label="类型" required maxLength={50} list="sop-kinds" placeholder="例如：操作手册" {...bind('kind')} /></div>
        <datalist id="sop-kinds">{kinds.map((k) => <option key={k} value={k} />)}</datalist>
        <Area label="摘要" maxLength={1000} rows={2} {...bind('summary')} />
        <Area label="正文" maxLength={200000} rows={10} hint="正文、链接和附件至少要有一样" {...bind('body')} />
        <Input label="链接" type="url" maxLength={1000} placeholder="https://" {...bind('url')} />
        <FileField files={files} onChange={setFiles} onBusy={setBusy} />
        <Tags bind={bind} />
        {sop && <Input label="改了什么" maxLength={500} {...bind('note')} />}
        {same && <div className="note warn" role="alert"><span>已经有「{same.title}」（{same.kind}，第 {same.version} 版）。{same.active ? '' : '这份已停用，发布后会重新启用。'}要作为新版本发布吗？旧版本会保留，没填的摘要和适用范围沿用原来的。</span>
          <Button kind="primary" busy={a.busy || !old} onClick={() => void send(same.id, same.version, old)}>发布为第 {same.version + 1} 版</Button></div>}
      </Form>
    </Dialog>
  );
}

/** 从工单带出的草稿要先读出来再打开表单 */
export function CaseFromTicket({ ticketId, onDone, onClose }: { ticketId: number; onDone: (id: number) => void; onClose: () => void }) {
  const q = useApi(`/knowledge/draft?ticketId=${ticketId}`);
  if (!q.data) return <Dialog title="存成案例" onClose={onClose}><Loading error={q.error} retry={q.refetch} /></Dialog>;
  return <CaseDialog draft={q.data} onDone={onDone} onClose={onClose} />;
}
export function CaseDialog({ item, draft, onDone, onClose }: { item?: any; draft?: any; onDone: (id: number) => void; onClose: () => void }) {
  const a = useAction('案例已保存');
  const from = item ?? draft;
  const [files, setFiles] = useState<Doc[]>(item?.files ?? []);
  const [busy, setBusy] = useState(false);
  const { v, bind } = useFields({ title: from?.title ?? '', symptom: from?.symptom ?? '', cause: from?.cause ?? '', solution: from?.solution ?? '', level: from?.level ?? '', state: from?.state ?? 'open', ...tagsOf(from) });
  const save = async () => {
    const body = { title: v.title, symptom: v.symptom, cause: v.cause, solution: v.solution, level: v.level || null, state: v.state, ...tagsBody(v), files: files.map((f) => f.id) };
    const r = await a.run(item ? 'PUT' : 'POST', `/knowledge/cases${item ? `/${item.id}` : ''}`, item ? { ...body, version: item.version } : { ...body, ...(draft ? { sourceTicketId: draft.sourceTicketId } : {}) });
    if (r) onDone(item?.id ?? r.id);
  };
  return (
    <Dialog title={item ? '修改案例' : '新增案例'} wide onClose={onClose}>
      <Form submit="保存" busy={a.busy || busy} error={a.error} onSubmit={() => void save()}>
        {draft && <div className="note"><span>内容来自 {draft.sourceTicketNumber}。案例所有人都能看，单号、SN、客户名和人名已经换掉，保存前请再看一遍。</span></div>}
        <Input label="标题" required maxLength={200} wide {...bind('title')} />
        <Area label="现象" required maxLength={20000} {...bind('symptom')} />
        <Area label="原因" maxLength={20000} {...bind('cause')} />
        <Area label="处理办法" required={v.state === 'solved'} maxLength={20000} {...bind('solution')} />
        <div className="form-grid"><Select label="状态" {...bind('state')}><option value="open">处理中</option><option value="solved">已解决</option></Select>
          <Select label="等级" {...bind('level')}><option value="">不写</option>{['P1', 'P2', 'P3', 'P4'].map((x) => <option key={x}>{x}</option>)}</Select></div>
        <FileField files={files} onChange={setFiles} onBusy={setBusy} />
        <Tags bind={bind} />
      </Form>
    </Dialog>
  );
}

export function ImportDialog({ kind, onClose }: { kind: 'sop' | 'case'; onClose: () => void }) {
  const a = useAction();
  const [file, setFile] = useState<File | null>(null);
  const [r, setR] = useState<any>(null);
  const [done, setDone] = useState(false);
  const what = kind === 'sop' ? 'SOP' : '案例';
  const run = async (f: File, mode: 'preview' | 'commit', sheet?: string) => {
    const fd = new FormData();
    fd.append('file', f);
    const res = await a.run('POST', `/knowledge/import?kind=${kind}&mode=${mode}${sheet ? `&sheet=${encodeURIComponent(sheet)}` : ''}${mode === 'commit' && r?.errors.length ? '&skipErrors=1' : ''}`, fd);
    if (res) { setR(res); setDone(mode === 'commit'); } else if (mode === 'preview') setR(null);
  };
  const n = r ? r.created + r.updated : 0;
  return (
    <Dialog title={`从表格导入${what}`} wide dirty={false} onClose={onClose}>
      <div className="stack">
        <p className="dim">{kind === 'sop' ? '列：标题、类型、摘要、正文、链接、厂商、设备型号、故障类型。同名同类型的内容变了会发布成新版本。' : '列：标题、现象、原因、处理办法、等级、状态、厂商、设备型号、故障类型。系统里已有的案例不会被覆盖。'}最多 5000 行。</p>
        <input type="file" accept=".xlsx,.csv" aria-label="选择表格" disabled={a.busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) { setFile(f); setDone(false); void run(f, 'preview'); } }} />
        {r && !done && r.sheets.length > 1 && <Select label="工作表" value={r.sheet} disabled={a.busy} onChange={(e) => void run(file!, 'preview', e.target.value)}>{r.sheets.map((s: any) => <option key={s.name} value={s.name}>{s.name}（{s.rows} 行）</option>)}</Select>}
        <ErrorNote error={a.error} />
        {r && <div className={`note ${done ? 'ok' : ''}`} role="status"><span>{done ? '已写入：' : `共 ${r.rows} 行：`}新建 {r.created}{kind === 'sop' && `，发布新版本 ${r.updated}`}，没有变化 {r.unchanged}{r.kept.length > 0 && `，内容不同没有覆盖 ${r.kept.length}`}{r.errors.length > 0 && `，错误 ${r.errors.length} 处`}</span></div>}
        {r?.unknownColumns.length > 0 && <p className="dim">这些列不认识，没有导入：{r.unknownColumns.join('、')}</p>}
        {r?.kept.length > 0 && <details><summary>内容和系统里不同的案例</summary><ul className="lines">{r.kept.slice(0, 200).map((x: any) => <li key={x.row}>第 {x.row} 行：{x.title}</li>)}</ul></details>}
        {r?.errors.length > 0 && <ul className="lines">{r.errors.slice(0, 200).map((e: any, i: number) => <li key={i}><span>第 {e.row} 行，{e.column}{e.value && `「${e.value}」`}：{e.message}</span></li>)}</ul>}
        {r && !done && <div className="actions"><Button kind="primary" busy={a.busy} disabled={!n} onClick={() => void run(file!, 'commit', r.sheet ?? undefined)}>{!n ? '没有要写入的内容' : r.errors.length ? `跳过错误行，写入 ${n} 条` : `写入 ${n} 条`}</Button></div>}
        {done && <div className="actions"><Button kind="primary" onClick={onClose}>完成</Button></div>}
      </div>
    </Dialog>
  );
}
