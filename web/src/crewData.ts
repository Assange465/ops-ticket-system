// 一次上门的人：从接口返回的名单里取数。没有界面，测试也能直接用
export type CrewRole = 'lead' | 'engineer' | 'support';
export interface CrewMember { userId: number; name: string; phone: string | null; role: CrewRole; minutes: number | null }

export const CREW_ROLE: Record<CrewRole, string> = { lead: '主负责人', engineer: '工程师', support: '现场支持' };
export const DAY = 480;

export const engineersOf = (v: any): CrewMember[] => (v.crew as CrewMember[]).filter((c) => c.role !== 'support');
/** 去过现场的人不能审核：工程师，以及填了工时的现场支持 */
export const wentTo = (v: any, userId: number) => (v.crew as CrewMember[]).some((c) => c.userId === userId && (c.role !== 'support' || c.minutes !== null));
export const isOn = (v: any, userId: number) => (v.crew as CrewMember[]).some((c) => c.userId === userId);
export const num = (n: number) => String(Math.round(n * 100) / 100);
export const hours = (minutes: number) => `${num(minutes / 60)} 小时`;
export const planned = (minutes: number) => (minutes > DAY && minutes % DAY === 0 ? `${minutes / DAY} 天（${hours(minutes)}）` : hours(minutes));
/** 修改记录里认人用 */
export const crewNames = (visits: any[]) => new Map<number, string>(visits.flatMap((v) => (v.crew as CrewMember[]).map((c) => [c.userId, c.name] as const)));
