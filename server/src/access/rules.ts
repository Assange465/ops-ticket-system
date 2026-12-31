/** 入室登记的检查。手动填写、批量改状态和导入都用这里，规则只写一处 */
export const STATUS = { todo: '待申请', submitted: '已提交', approved: '已批准', rejected: '被拒绝', entered: '已入室', left: '已离开', cancelled: '已取消' } as const;
export type Status = keyof typeof STATUS;
export const STATUSES = Object.keys(STATUS) as Status[];

/** 每个状态能改成什么 */
const NEXT: Record<Status, Status[]> = {
  todo: ['submitted', 'approved', 'rejected', 'entered', 'cancelled'],
  submitted: ['todo', 'approved', 'rejected', 'entered', 'cancelled'],
  approved: ['submitted', 'rejected', 'entered', 'cancelled'],
  rejected: ['todo', 'submitted', 'approved', 'cancelled'],
  entered: ['left', 'approved'],
  left: ['entered'],
  cancelled: ['todo'],
};

export interface PersonInput { userId?: number | null; name: string; company?: string | null }
export interface Actual { status: Status; reason: string | null; actualIn: Date | null; actualOut: Date | null }

const key = (p: PersonInput) => (p.userId ? `u${p.userId}` : `${p.name}\n${p.company ?? ''}`.toLowerCase());
export function checkPlan(b: { siteId?: number | null; plannedIn?: Date | null; plannedOut?: Date | null; people: PersonInput[] }): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  if (!b.siteId) out.push({ field: '机房', message: '要选机房' });
  if (!b.plannedIn) out.push({ field: '计划入室', message: '要填计划入室时间' });
  if (!b.plannedOut) out.push({ field: '计划离开', message: '要填计划离开时间' });
  if (b.plannedIn && b.plannedOut && b.plannedOut < b.plannedIn) out.push({ field: '计划离开', message: '计划离开不能早于计划入室' });
  if (!b.people.length) out.push({ field: '姓名', message: '至少要有一个人' });
  const seen = new Set<string>();
  for (const p of b.people) {
    if (seen.has(key(p))) out.push({ field: '姓名', message: `${p.name} 重复了` });
    seen.add(key(p));
  }
  return out;
}

const MINUTE = 60_000;
/** 状态、原因和实际时间是否对得上。电脑时钟允许差 1 分钟 */
export function checkActual(p: Actual): { field: string; message: string } | null {
  const limit = Date.now() + MINUTE;
  if ((p.status === 'rejected' || p.status === 'cancelled') && !p.reason) return { field: '原因', message: `${STATUS[p.status]}要写原因` };
  if ((p.status === 'entered' || p.status === 'left') && !p.actualIn) return { field: '实际入室', message: '要填实际入室时间' };
  if (p.status === 'left' && !p.actualOut) return { field: '实际离开', message: '要填实际离开时间' };
  if (p.actualIn && +p.actualIn > limit) return { field: '实际入室', message: '实际入室不能晚于现在' };
  if (p.actualOut && +p.actualOut > limit) return { field: '实际离开', message: '实际离开不能晚于现在' };
  if (p.actualIn && p.actualOut && p.actualOut < p.actualIn) return { field: '实际离开', message: '实际离开不能早于实际入室' };
  return null;
}

/** 从现在的状态改成新的状态。返回要保存的内容，或者不能改的原因 */
export function move(now: Actual, to: Status, o: { reason?: string | null; at?: Date | null }): Actual | string {
  if (now.status === to) return `已经是${STATUS[to]}了`;
  if (!NEXT[now.status].includes(to)) return `${STATUS[now.status]}不能改成${STATUS[to]}`;
  const reason = o.reason || null;
  const at = o.at ?? new Date();
  if (to === 'entered' && now.status !== 'left') {
    if (now.status !== 'approved' && !reason) return '还没有批准，登记入室要写原因';
    return done({ status: to, reason, actualIn: at, actualOut: null });
  }
  if (to === 'left') return done({ ...now, status: to, reason: reason ?? now.reason, actualOut: at });
  // 登记错了往回改，实际时间会清掉
  if (now.status === 'left') return reason ? done({ ...now, status: to, reason, actualOut: null }) : '改回已入室要写原因';
  if (now.status === 'entered') return reason ? done({ status: to, reason, actualIn: null, actualOut: null }) : '撤回入室登记要写原因';
  return done({ status: to, reason, actualIn: null, actualOut: null });
}
const done = (p: Actual): Actual | string => checkActual(p)?.message ?? p;

/** 粘贴的几个人按换行、逗号、顿号和分号分开。空格是姓名的一部分，不拆 */
export const splitNames = (s: string | null | undefined): string[] => [...new Set((s ?? '').split(/[\r\n,，、;；]+/).map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean))];
