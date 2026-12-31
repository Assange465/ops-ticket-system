// SOP 原文件：建单时选好，建单后跟着工单走；工单页和我的上门里直接打开
import { useRef } from 'react';
import { api } from './api.ts';
import { UploadFiles } from './Photos.tsx';
import { Button } from './ui.tsx';

export const SOP_ACCEPT = '.pdf,.docx,.xlsx,.pptx,.txt,image/jpeg,image/png,image/webp,image/heic';
export const sopsOf = (t: any): any[] => t.attachments.filter((a: any) => a.kind === 'sop');
export const hasSop = (t: any) => sopsOf(t).length > 0 || !!t.sopUrl;

/** 图片和 PDF 直接打开，Word、Excel 和 PPT 下载。以前填的链接也留着 */
export function SopLinks({ t }: { t: any }) {
  return (
    <ul className="files">
      {sopsOf(t).map((a) => <li key={a.id}><a href={`/api/attachments/${a.id}`} target="_blank" rel="noreferrer">{a.filename}</a></li>)}
      {t.sopUrl && <li><a href={t.sopUrl} target="_blank" rel="noreferrer noopener">打开以前填的 SOP 链接</a></li>}
    </ul>
  );
}
export const SopUpload = ({ ticketId }: { ticketId: number }) => <UploadFiles url={`/tickets/${ticketId}/attachments?kind=sop`} accept={SOP_ACCEPT} label="上传 SOP 文件" />;

/** 建单页：工单还没有，先记在页面上 */
export function SopPicker({ files, onChange }: { files: File[]; onChange: (f: File[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="field wide sop-pick">
      <span className="label">SOP 文件</span>
      <input ref={ref} type="file" hidden multiple accept={SOP_ACCEPT} aria-label="选择 SOP 文件" onChange={(e) => { const add = [...(e.target.files ?? [])]; e.target.value = ''; onChange([...files, ...add.filter((f) => !files.some((x) => x.name === f.name && x.size === f.size))]); }} />
      {files.length > 0 && <ul className="files">{files.map((f) => <li key={f.name + f.size}>{f.name}<Button kind="quiet" aria-label={`不传${f.name}`} onClick={() => onChange(files.filter((x) => x !== f))}>✕</Button></li>)}</ul>}
      <div><Button onClick={() => ref.current!.click()}>{files.length ? '再选一个' : '选择文件'}</Button></div>
      <div className="hint">上传原文件，可以是 PDF、Word、Excel、PPT、TXT 或图片。工程师在工单里直接打开</div>
    </div>
  );
}
/** 建单以后上传。返回没有传上去的，工单已经建好，不会因此丢掉 */
export async function sendSops(ticketId: number, files: File[]): Promise<{ file: File; why: string }[]> {
  const failed: { file: File; why: string }[] = [];
  for (const file of files) {
    const f = new FormData();
    f.append('file', file);
    try { await api('POST', `/tickets/${ticketId}/attachments?kind=sop`, f); } catch (e) { failed.push({ file, why: (e as Error).message }); }
  }
  return failed;
}
