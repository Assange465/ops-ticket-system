import { useRef, useState } from 'react';
import { Button, Check, Dialog, toast } from './ui.tsx';
import { copyText } from './copy.ts';

const EMPTY = '未填写';
interface With { sr: boolean; sn: boolean; customer: boolean }

/** 按机房当地时间写，并写明时区 */
function localTime(at: string | null, zone: string): string {
  if (!at) return EMPTY;
  const f = new Intl.DateTimeFormat('zh-CN', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${f.format(new Date(at))}（${zone} 时间）`;
}

export function workerOrderText(t: any, visit: any, show: With): string {
  // 故障和说明是人写的，里面可能带着 SR、SN 或客户名
  const hide = [!show.sr && t.sr, !show.sn && t.deviceSn, !show.customer && t.endCustomer].filter(Boolean) as string[];
  const clean = (v: unknown) => hide.reduce((s, x) => s.split(x).join(''), String(v ?? '')).replace(/[^\S\n]{2,}/g, ' ').trim();
  const [work, note] = [clean([t.faultTypes?.join('、'), t.description].filter(Boolean).join('：')), clean(visit.workerNote)];
  const place = [t.room, t.rack && `机柜 ${t.rack}`, t.uPosition && `${t.uPosition}U`].filter(Boolean).join('，');
  return [
    '【工人预约】',
    `机房：${t.siteName ?? EMPTY}`,
    `地址：${t.siteAddress || EMPTY}`,
    `位置：${place || EMPTY}`,
    `时间：${localTime(visit.scheduledAt, t.siteTimezone)}`,
    `人数：${visit.workerCount > 0 ? `${visit.workerCount} 人` : EMPTY}`,
    `工作内容：${work || EMPTY}`,
    ...(note ? [`说明：${note}`] : []),
    `现场联系人：${[t.contact, t.siteContact].filter(Boolean).join('；') || EMPTY}`,
    `工人联系：${[t.workerChannel, t.workerContact].filter(Boolean).join('，') || EMPTY}`,
    ...(show.sr ? [`工单号：${t.sr || EMPTY}`] : []),
    ...(show.sn ? [`设备 SN：${t.deviceSn || EMPTY}`] : []),
    ...(show.customer ? [`客户：${t.endCustomer || EMPTY}`] : []),
  ].join('\n');
}

/** 发给工人或劳务公司的预约单。只生成文字，不自动发送 */
export function WorkerOrderDialog({ t, visit, onClose }: { t: any; visit: any; onClose: () => void }) {
  const [show, setShow] = useState<With>({ sr: false, sn: false, customer: false });
  const [edited, setEdited] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const text = edited ?? workerOrderText(t, visit, show);
  const box = (key: keyof With, label: string) => <Check label={label} checked={show[key]} onChange={(e) => { setShow({ ...show, [key]: e.target.checked }); setEdited(null); }} />;
  const copy = async () => {
    try { await copyText(text); toast('已复制，可以粘贴发给工人'); } catch { ref.current?.select(); toast('浏览器不允许自动复制，已选中全文，请手动复制'); }
  };
  return (
    <Dialog title="工人预约单" dirty={false} onClose={onClose}>
      <div className="stack">
        <div className="note"><span>会发到公司外面，默认不带工单号、设备 SN 和客户名。</span></div>
        <div className="row">{box('sr', '带上工单号')}{box('sn', '带上设备 SN')}{box('customer', '带上客户名')}</div>
        <textarea ref={ref} aria-label="预约单内容" rows={12} value={text} onChange={(e) => setEdited(e.target.value)} />
        <div className="actions"><Button kind="primary" onClick={() => void copy()}>复制</Button></div>
      </div>
    </Dialog>
  );
}
