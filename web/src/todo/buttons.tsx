// 每一种待办有哪些按钮。工作台和工单页的“下一步”共用，写在一处才不会两边不一样。
import type { ReactNode } from 'react';
import { api } from '../api.ts';
import { CloseDialog, HandleDialog, ReturnDialog, StuckDialog, VisitDialog } from '../dialogs.tsx';
import { ReasonDialog } from '../form.tsx';
import type { Item } from './steady.ts';

export type Send = [string, string, unknown?];
export type Undo = () => Send | Promise<Send>;
/** 按钮按下以后怎么做，由所在的页面提供 */
export interface Kit {
  t: any;
  phone?: string | null;
  userId: number;
  /** 平台的名字已经写在旁边，按钮上不用再写 */
  short?: boolean;
  B: (id: string, label: string, onClick: () => void, primary?: boolean) => ReactNode;
  /** 点一次就完成，并留下撤销 */
  act: (id: string, itemKey: string | undefined, text: string, send: Send, undo?: Undo) => void;
  /** 打开现有的窗口 */
  show: (id: string, item: Item | null, make: (ticket: any, close: () => void) => ReactNode) => void;
}

const at = (k: Kit) => `/tickets/${k.t.id}`;
export const unstick = (k: Kit, id: string, itemKey?: string) => k.B(id, '解除', () => k.act(id, itemKey, '已解除卡单', ['POST', `${at(k)}/stuck`, { stuck: null }],
  () => ['POST', `${at(k)}/stuck`, { stuck: k.t.stuck, reason: k.t.stuckReason, followUpId: k.t.followUpId, nextFollowUpAt: k.t.nextFollowUpAt }]));
export const stuck = (k: Kit, id: string, i: Item | null) => k.B(id, '更新跟进', () => k.show(id, i, (x, close) => <StuckDialog t={x} onClose={close} />), true);
export const remote = (k: Kit, id: string) => k.B(id, '远程已解决', () => k.show(id, null, (_x, close) => (
  <ReasonDialog title="远程解决" label="解决方案" field="resolution" max={5000} submit="登记已解决" url={`${at(k)}/resolve-remote`} done="已登记，等客户关单" onClose={close}><p>不需要上门时使用。已安排的上门会取消，并通知工程师。</p></ReasonDialog>)));

/** 返回空：这种事没有现成的按钮，由页面自己决定，例如打开工单 */
export function itemButtons(i: Item, k: Kit): ReactNode[] | null {
  const { t, B, act, show } = k;
  const base = at(k);
  const part = (x: any) => x.parts.find((p: any) => p.id === i.partId);
  const move = (primary = false, label = '改约') => B(`${i.key}:visit`, label, () => show(`${i.key}:visit`, i, (x, close) => <VisitDialog t={x} visit={x.visits.find((v: any) => v.id === i.visitId)} onClose={close} />), primary);
  const confirm = (field: string, label: string, text: string) => B(i.key, label, () => act(i.key, i.key, text, ['PATCH', `${base}/visits/${i.visitId}`, { [field]: true }], () => ['PATCH', `${base}/visits/${i.visitId}`, { [field]: false }]), true);
  const phone = k.phone && <a key="tel" className="btn" href={`tel:${k.phone}`}>打电话</a>;
  switch (i.kind) {
    case 'dispatch': return [
      i.unowned && i.mine && B(`own:${i.key}`, '我来跟', () => act(`own:${i.key}`, undefined, '由我来跟', ['PATCH', base, { version: t.version, patch: { tamId: k.userId } }],
        async () => ['PATCH', base, { version: (await api('GET', base)).version, patch: { tamId: null } }])),
      remote(k, `${i.key}:remote`), move(true, t.status === 'waiting_revisit' ? '约下次' : '派人')];
    case 'confirm_onsite': return [move(), confirm('onsiteConfirmed', '驻场已确认', '已登记驻场确认')];
    case 'confirm_worker': return [move(), confirm('workerConfirmed', '工人已确认', '已登记工人确认')];
    case 'part_late': return [move(true)];
    case 'not_arrived': return [phone, move(true)];
    case 'stay_long': return [phone];
    case 'customer_close': return (i.closures ?? []).flatMap((c) => [
      c.submit && B(`submit:${c.id}`, k.short ? '已提交' : `已在${c.platform}提交`, () => act(`submit:${c.id}`, undefined, `已在${c.platform}提交`, ['POST', `${base}/closures/${c.id}/submit`, { submitted: true }], () => ['POST', `${base}/closures/${c.id}/submit`, { submitted: false }])),
      B(`closure:${c.id}`, k.short ? '已关单' : `${c.platform}已关单`, () => act(`closure:${c.id}`, i.key, `${c.platform}已关单`, ['POST', `${base}/closures/${c.id}`, { closed: true }], () => ['POST', `${base}/closures/${c.id}`, { closed: false }]))]);
    case 'close': return [B(i.key, '确认结单', () => show(i.key, i, (x, close) => <CloseDialog t={x} onClose={close} />), true)];
    case 'follow_up': return [unstick(k, `unstick:${t.id}`, i.key), stuck(k, i.key, i)];
    case 'part_handle': return [B(i.key, '处理', () => show(i.key, i, (x, close) => <HandleDialog ticketId={t.id} part={part(x)} onClose={close} />), true)];
    case 'part_return': return [B(i.key, '登记归还', () => show(i.key, i, (x, close) => <ReturnDialog ticketId={t.id} part={part(x)} onClose={close} />), true)];
    default: return null;
  }
}
