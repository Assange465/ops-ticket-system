// 工单页上，现在看的这个人能做什么。谁处理由服务器算（t.next），这里只补上现场的人在这次上门里走到哪一步。
import { engineersOf, isOn, wentTo } from '../crewData.ts';
import type { Item } from '../todo/item.ts';

export interface NextItem extends Item { aside: boolean; later: boolean; deadline: string | null; since: string }
export interface Me { id: number; roles: string[] }
export type Step = 'rework' | 'finish' | 'pick' | 'arrive';
export interface Plan {
  /** 自己的上门，以及现在该做哪一步 */
  field: { visit: any; step: Step } | null;
  /** 现在能动手的。自己的在前 */
  todo: NextItem[];
  /** 卡单没到跟进时间，不用现在做，但是可以做 */
  later: NextItem[];
  /** 别人在处理的 */
  others: NextItem[];
}

/** 去机房之前能取的备件 */
export const readyParts = (t: any): any[] => t.parts.filter((p: any) => p.status === 'arrived' && p.deliverTo !== 'site');
/** 到了机房才能取的，也算在内 */
export const takeable = (t: any): any[] => t.parts.filter((p: any) => p.status === 'arrived' || (p.status === 'in_transit' && p.deliverTo === 'site'));
/** 还没到、会耽误上门的 */
export const lateParts = (t: any): any[] => t.parts.filter((p: any) => ['requested', 'shortage'].includes(p.status) || (p.status === 'in_transit' && p.deliverTo !== 'site'));

export function stepOf(t: any, v: any): Step | null {
  if (v.status === 'finished' && v.reviewStatus === 'returned') return 'rework';
  if (v.status === 'in_progress') return 'finish';
  if (v.status !== 'planned' || !v.engineerId) return null;
  return readyParts(t).length ? 'pick' : 'arrive';
}
const URGENT: Step[] = ['finish', 'rework', 'pick', 'arrive'];

/** 要去现场的人：工程师本人，或者一起去的一线。二线多半在远程支持，他们的按钮在那次上门里 */
const goes = (v: any, me: Me) => engineersOf(v).some((c) => c.userId === me.id) || (isOn(v, me.id) && me.roles.every((r) => r === 'l1'));
/** 去过现场的人不能审核自己的上门，管理员除外 */
export const canReview = (t: any, v: any, me: Me) => !!t.allowed.review && v?.reviewStatus === 'pending' && (!wentTo(v, me.id) || me.roles.includes('admin'));

export function planOf(t: any, me: Me): Plan {
  const mine = t.allowed.field ? t.visits.filter((v: any) => goes(v, me)).map((visit: any) => ({ visit, step: stepOf(t, visit) })).filter((x: any) => x.step) : [];
  const field = mine.sort((a: any, b: any) => URGENT.indexOf(a.step) - URGENT.indexOf(b.step))[0] ?? null;
  const doable = (i: NextItem) => {
    if (!i.can) return false;
    switch (i.kind) {
      case 'review': return canReview(t, t.visits.find((v: any) => v.id === i.visitId), me);
      case 'rework': return i.mine;                   // 别人代为补充的按钮在那次上门里
      case 'customer_close': return !!t.allowed.close; // 只能登记关单、不能结单的人，在“客户关单”里登记
      case 'stay_long': return i.mine;
      case 'vendor_analysis': return !!t.allowed.edit;
      default: return true;
    }
  };
  const list = (t.next.items as NextItem[]).filter((i) => !(i.kind === 'rework' && i.visitId === field?.visit.id));
  const now = list.filter((i) => !i.later);
  return { field, todo: now.filter(doable), later: list.filter((i) => i.later && doable(i)), others: now.filter((i) => !doable(i) && !i.aside) };
}

/** 紧接着的几件事算同一步，例如登记完关单接着结单 */
const GROUP: Record<string, string> = { confirm_onsite: 'confirm', confirm_worker: 'confirm', customer_close: 'close', rework: 'field' };
const groupOf = (kind: string) => GROUP[kind] ?? kind;

/** 现在要这个人动手的事：每件事的 key 和它属于哪一步。kinds 只看这几种 */
export function tasksOf(t: any, me: Me, kinds?: string[]): Map<string, string> {
  const p = planOf(t, me);
  const list = [...(p.field ? [{ key: `field:${p.field.visit.id}:${p.field.step}`, kind: 'field' }] : []), ...p.todo];
  return new Map(list.filter((x) => !kinds || kinds.includes(x.kind)).map((x) => [x.key, groupOf(x.kind)]));
}

/**
 * 这一步做完了没有。before 是动手之前要做的事，now 是现在要做的事。
 * 原来的都没有了，也没有带出同一步的下一件，就是做完了。派人之后出现的“等驻场确认”是以后的事，不算。
 */
export const stepDone = (before: Map<string, string>, now: Map<string, string>) =>
  before.size > 0 && ![...before.keys()].some((k) => now.has(k)) && ![...now.values()].some((g) => [...before.values()].includes(g));

/** 刚才那一下做了什么。认不出的返回空 */
export function said(method: string, url: string, body: any): string {
  const rest = url.replace(/^\/tickets\/\d+/, '');
  if (/\/review$/.test(rest)) return body?.approve ? '已通过' : '已退回';
  if (/\/arrive$/.test(rest)) return '已登记到场';
  if (/\/finish$/.test(rest)) return '已提交现场结果';
  if (/^\/visits$/.test(rest)) return '已派人';
  if (/^\/visits\/\d+$/.test(rest)) return Object.keys(body ?? {}).length === 1 ? (body.onsiteConfirmed ? '已登记驻场确认' : body.workerConfirmed ? '已登记工人确认' : '') : '已改约';
  if (/^\/parts\/\d+\/pick$/.test(rest)) return '已登记取件';
  if (/^\/parts\/\d+\/return$/.test(rest)) return '已登记归还';
  if (/^\/parts\/\d+$/.test(rest)) return '备件已更新';
  if (/^\/closures\/\d+$/.test(rest)) return body?.closed ? '已登记客户关单' : '';
  if (/^\/analyses\/\d+\/answer$/.test(rest)) return '已登记厂商回复';
  if (/\/checklist\/check$/.test(rest)) return '清单已更新';
  if (rest === '/close') return '已结单';
  if (rest === '/cancel') return '工单已取消';
  if (rest === '/resolve-remote') return '已登记远程解决';
  if (rest === '/stuck') return body?.stuck ? '已更新跟进' : '已解除卡单';
  if (rest === '' && method === 'PATCH') return '已保存';
  return '';
}
