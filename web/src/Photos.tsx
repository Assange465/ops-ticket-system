import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type ApiError } from './api.ts';
import { fmt } from './format.ts';
import { Button, ErrorNote, toast } from './ui.tsx';

export const KIND: Record<string, string> = { fault: '故障现场', pickup: '取件', onsite: '维修过程', part: '备件标签', closure: '关单凭证', handover: '坏件签收', sop: 'SOP', other: '其他' };

export const Upload = ({ ticketId, visitId, kind, label = '上传照片', size, onDone }: { ticketId: number; visitId?: number; kind: string; label?: string; size?: 'sm'; onDone?: (ids: number[]) => void }) => (
  <UploadFiles url={`/tickets/${ticketId}/attachments?kind=${kind}${visitId ? `&visitId=${visitId}` : ''}`} accept="image/jpeg,image/png,image/webp,image/heic,application/pdf" label={label} size={size} onDone={onDone} />
);

export function UploadFiles({ url, accept, label, size, onDone }: { url: string; accept: string; label: string; size?: 'sm'; onDone?: (ids: number[]) => void }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const [left, setLeft] = useState(0);
  const [failed, setFailed] = useState<{ files: File[]; error: ApiError } | null>(null);
  const send = async (files: File[]) => {
    setFailed(null);
    const bad: File[] = []; const ids: number[] = []; let error: any;
    // 逐张上传：信号不好时，已经传完的不用重来
    for (let i = 0; i < files.length; i++) {
      setLeft(files.length - i);
      const f = new FormData();
      f.append('file', files[i]!);
      try { ids.push((await api('POST', url, f)).id); } catch (e) { bad.push(files[i]!); error = e; }
    }
    setLeft(0);
    if (ids.length) onDone?.(ids);
    void qc.invalidateQueries();
    if (bad.length) setFailed({ files: bad, error }); else toast('已上传');
  };
  return (
    <div className="stack tight">
      <input ref={ref} type="file" hidden multiple accept={accept} onChange={(e) => { const fs = [...(e.target.files ?? [])]; e.target.value = ''; if (fs.length) void send(fs); }} />
      <Button size={size} busy={left > 0} onClick={() => ref.current!.click()}>{left ? `正在上传，还剩 ${left} 个` : label}</Button>
      {failed && <><ErrorNote error={failed.error} /><Button onClick={() => send(failed.files)}>重传没成功的 {failed.files.length} 个</Button></>}
    </div>
  );
}

export function Gallery({ items }: { items: any[] }) {
  return (
    <ul className="gallery">{items.map((a) => (
      <li key={a.id}><a href={`/api/attachments/${a.id}`} target="_blank" rel="noreferrer" title={`${a.filename}，${a.uploadedByName ?? ''} ${fmt(a.createdAt)}`}>
        {/^image\/(jpeg|png|webp)$/.test(a.mime) ? <img src={`/api/attachments/${a.id}`} alt={`${KIND[a.kind]}：${a.filename}`} loading="lazy" /> : <span className="file">{a.filename}</span>}
        <small>{KIND[a.kind]}</small></a></li>))}</ul>
  );
}
