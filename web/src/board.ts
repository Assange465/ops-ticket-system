// 工作台的两张清单怎么分组、每张写什么：TAM 看 SLA 来不来得及，二线看第几次上门。没有界面，测试直接用
import { span, STATUS, when } from './format.ts';

/** 工单列表接口返回的一行里，这里用到的 */
export interface Card {
  status: string; slaState: string; slaDueAt: string | null; stuck?: string | null; nextFollowUpAt?: string | null;
  visitSeq?: number | null; visitStatus?: string | null; scheduledAt?: string | null; engineerId?: number | null; engineerName?: string | null; partsWaiting: number;
}
const LIVE = ['on_track', 'at_risk', 'overdue'];
/** 卡单或转单，还没到跟进时间 */
export const paused = (t: Card, now = Date.now()) => !!t.stuck && !!t.nextFollowUpAt && Date.parse(t.nextFollowUpAt) > now;
const booked = (t: Card) => t.visitStatus === 'planned' && !!t.scheduledAt && !!t.engineerId;
/** 工单页的数据换成一行的样子 */
export function cardOf(t: any): Card {
  const v = t.visits.filter((x: any) => x.status !== 'cancelled').at(-1);
  return { ...t, visitSeq: v?.seq, visitStatus: v?.status, scheduledAt: v?.scheduledAt, engineerId: v?.engineerId, engineerName: v?.engineerName, partsWaiting: t.parts.filter((p: any) => ['requested', 'shortage', 'in_transit'].includes(p.status)).length };
}

export const SLA_GROUPS = ['已经超时', '照现在的安排会超时', '还没安排好', '已经安排好', '等审核和关单'] as const;
export interface Outlook { group: (typeof SLA_GROUPS)[number]; text: string; bad: boolean }
/** 照现在的安排，SLA 来不来得及。只拿约好的上门时间和截止时间比，不猜要修多久 */
export function outlook(t: Card, now = Date.now()): Outlook {
  const due = LIVE.includes(t.slaState) && t.slaDueAt ? Date.parse(t.slaDueAt) : null;
  const over = due !== null && due < now;
  const say = (group: Outlook['group'], text: string): Outlook => (over ? { group: '已经超时', text, bad: true } : { group, text, bad: group === '照现在的安排会超时' });
  if (t.status === 'in_progress') return say('已经安排好', `${t.engineerName ?? '工程师'}在现场`);
  if (t.status === 'pending_review') return say('等审核和关单', '审核后才能交客户关单');
  if (t.status === 'rework') return say('等审核和关单', '资料补齐后才能审核');
  if (t.status === 'waiting_customer') return say('等审核和关单', due === null ? '等客户关单' : '还在计时，等客户关单');
  if (booked(t)) {
    const at = Date.parse(t.scheduledAt!), head = `约在${when(t.scheduledAt!, true)} 上门`;
    if (!over && due !== null && at > due) return say('照现在的安排会超时', `${head}，比截止晚 ${span(at - due)}`);
    if (t.partsWaiting) return say('还没安排好', `${head}，备件还没到`);
    if (t.status === 'waiting_onsite') return say('还没安排好', `${head}，驻场还没确认`);
    return say('已经安排好', at < now ? `${head}，还没到场` : due !== null && !over ? `${head}，离截止 ${span(due - at)}` : head);
  }
  return say('还没安排好', t.partsWaiting ? `等 ${t.partsWaiting} 项备件，还没约上门` : t.status === 'waiting_revisit' ? '还没约下次上门' : t.visitStatus === 'planned' && t.engineerId ? '还没约时间' : '还没派人');
}

export const TECH_GROUPS = ['有人在现场', '等着上门', '退回补资料', '已经修好'] as const;
/** seq 是正在做或者下一次要做的第几次；again：去过没修好，要再去 */
export interface Tech { group: (typeof TECH_GROUPS)[number]; text: string; seq: number; went: number; again: boolean; badge: string }
export function tech(t: Card, now = Date.now()): Tech {
  const last = t.visitSeq ?? 0, went = t.visitStatus === 'planned' ? last - 1 : last;
  const line = (group: Tech['group'], text: string, seq = last, again = false): Tech => ({ group, text, seq, went, again, badge: went || t.visitStatus === 'in_progress' ? `第 ${seq} 次` : '还没上门' });
  const parts = t.partsWaiting ? '，备件还没到' : '';
  if (t.status === 'in_progress') return line('有人在现场', `${t.engineerName ?? '工程师'}在现场`, last, last > 1);
  if (t.status === 'rework') return line('退回补资料', STATUS.rework!);
  if (t.status === 'pending_review' || t.status === 'waiting_customer') return { ...line('已经修好', STATUS[t.status]!), ...(last ? {} : { badge: '没有上门' }) };
  const next = went + 1, again = went > 0;
  if (paused(t, now)) return line('等着上门', `${t.stuck === 'stuck' ? '卡单' : '转单'}，${when(t.nextFollowUpAt!)} 再跟进`, next, again);
  if (booked(t)) return line('等着上门', `${again ? '' : '第 1 次'}约在${when(t.scheduledAt!, true)}，${t.engineerName}${parts}`, next, again);
  return line('等着上门', `${again ? '还没约下次' : t.visitStatus === 'planned' && t.engineerId ? '还没约时间' : '还没派人'}${parts}`, next, again);
}

/** 待办那件事用两三个字说，清单里放得下 */
export const SHORT: Record<string, string> = {
  dispatch: '派人', confirm_onsite: '和驻场确认', part_late: '改约', not_arrived: '没按时到场', stay_long: '在现场太久', review: '审核', rework: '补资料', customer_close: '客户关单', close: '结单',
  follow_up: '跟进', part_handle: '处理备件', part_return: '归还备件', checklist: '做清单', vendor_analysis: '登记厂商回复',
};
/** 上一次上门做了什么，一句话 */
export function lastOf(visits: any[]): string {
  const v = visits.filter((x) => x.status === 'finished').at(-1);
  const did = String(v?.actionTaken || v?.findings || '').trim().replace(/[。；，.;,\s]+$/, '');
  return v ? [did, v.result === 'revisit' && '要再去一次'].filter(Boolean).join('。') : '';
}
