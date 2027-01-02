// 现场的人在一次上门里现在该做什么。工单页的“下一步”和“我的上门”共用。
import type { ReactNode } from 'react';
import { useAction } from '../api.ts';
import { FinishDialog, PickDialog } from '../dialogs.tsx';
import { computeVisitMissing, DEFAULT_VENDOR_CONFIG, PHOTO_KIND_LABEL, type RequiredPhotoKind, type VendorConfig } from '../form.tsx';
import { fmt, siteTime } from '../format.ts';
import { Upload } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { Button } from '../ui.tsx';
import { lateParts, readyParts, stepOf, takeable, type Step } from './tasks.ts';

type Open = (d: ReactNode) => void;
export const vendorOf = (t: any): VendorConfig => t.vendorConfig ?? DEFAULT_VENDOR_CONFIG;

/** 工程师自己领、SN 也有时点一次就完成；缺 SN 或库管代为登记时才打开窗口 */
export function usePick(t: any, open: Open, close: () => void) {
  const s = useSession();
  const a = useAction('已登记取件');
  const visit = t.visits.filter((v: any) => ['planned', 'in_progress'].includes(v.status)).at(-1);
  return {
    busy: a.busy, error: a.error,
    take: (p: any) => (p.sn && !s.can.handlePart ? void a.run('POST', `/tickets/${t.id}/parts/${p.id}/pick`, {})
      : open(<PickDialog ticketId={t.id} number={t.number} part={p} engineer={visit?.engineerId ? { id: visit.engineerId, name: visit.engineerName } : null} onClose={close} />)),
  };
}

/** 提交前还缺什么。填了一半的内容存在这台手机上，也算进去 */
export function missingOf(t: any, v: any): string[] {
  let draft: any = null;
  try { draft = JSON.parse(localStorage.getItem(`finish-${v.id}`) ?? 'null'); } catch { /* 当作没填过 */ }
  return computeVisitMissing({ vendor: vendorOf(t), visit: v, photos: t.attachments.filter((a: any) => a.visitId === v.id), parts: t.parts, draft }).map((m) => m.label);
}
export const Missing = ({ t, items }: { t: any; items: string[] }) => items.length > 0 && (
  <div className="note warn stack tight" role="status"><b>{vendorOf(t).reviewRequired ? '提交前还缺以下内容：' : '按厂商设置免审核，提交前必须补齐：'}</b>
    <ul className="checks">{items.map((m) => <li key={m} className="bad">✕ {m}：缺</li>)}</ul></div>
);
/** 按厂商要求的种类上传照片 */
export const Uploads = ({ t, v, size }: { t: any; v: any; size?: 'sm' }) => {
  const kinds: RequiredPhotoKind[] = vendorOf(t).requiredPhotos;
  return kinds.length ? kinds.map((k) => <Upload key={k} ticketId={t.id} visitId={v.id} kind={k} size={size} label={`上传${PHOTO_KIND_LABEL[k]}`} />) : <Upload ticketId={t.id} visitId={v.id} kind="onsite" size={size} label="上传照片" />;
};

const names = (l: any[]) => l.slice(0, 3).map((p) => p.name).join('、') + (l.length > 3 ? ` 等 ${l.length} 项` : '');
/** 这一步写什么。brief：上面已经写了预约时间，不再重复 */
export function stepText(t: any, v: any, step: Step, brief = false): string {
  const local = siteTime(v.scheduledAt, t.siteTimezone);
  const at = v.scheduledAt ? `${fmt(v.scheduledAt)} 上门${local && `（${local}）`}` : '还没有定时间';
  const late = lateParts(t);
  const wait = late.length ? `。还没到的备件：${names(late)}` : '';
  switch (step) {
    case 'rework': return `审核退回，需要补充：${v.reviewNote ?? ''}`;
    case 'finish': return `你在现场，${fmt(v.arrivedAt)} 到的`;
    case 'pick': return `先取备件：${names(readyParts(t))}，再去机房${wait}`;
    case 'arrive': return brief ? (late.length ? `先等通知${wait}` : '到机房后点“我到了”') : `${at}${wait}`;
  }
}

/** 这一步里已经有取件按钮的备件，备件列表里不再重复 */
export const pickIds = (t: any, step: Step): number[] => (step === 'pick' ? readyParts(t) : step === 'finish' ? takeable(t) : []).map((p) => p.id);

/** 这一步的按钮。main 是现在该点的，side 是旁边的 */
export function useStep(t: any, v: any, open: Open, close: () => void) {
  const arrive = useAction('已登记到场');
  const pick = usePick(t, open, close);
  const step = v ? stepOf(t, v) : null;
  const here = (kind: 'primary' | 'plain') => <Button key="arrive" kind={kind} busy={arrive.busy} onClick={() => arrive.run('POST', `/tickets/${t.id}/visits/${v.id}/arrive`, {})}>我到了</Button>;
  const finish = (label: string) => <Button key="finish" kind="primary" onClick={() => open(<FinishDialog t={t} visit={v} onClose={close} />)}>{label}</Button>;
  const takes = (list: any[], main: boolean) => list.map((p, i) => <Button key={p.id} kind={main && i === 0 ? 'primary' : 'plain'} busy={pick.busy} onClick={() => pick.take(p)}>{list.length > 1 || !main ? `取件：${p.name}` : '取件'}</Button>);
  const onsite = v && (step === 'finish' || step === 'rework');
  return {
    step, error: arrive.error ?? pick.error,
    main: step === 'pick' ? takes(readyParts(t), true) : step === 'arrive' ? [here('primary')] : step === 'finish' ? [finish('离场并提交结果')] : step === 'rework' ? [finish('补充后重新提交')] : [],
    side: step === 'pick' ? [here('plain')] : step === 'finish' ? [...takes(takeable(t), false), <Uploads key="up" t={t} v={v} />] : step === 'rework' ? [<Uploads key="up" t={t} v={v} />] : [],
    missing: onsite ? missingOf(t, v) : [],
  };
}
