export type Role = 'admin' | 'tam' | 'keeper' | 'l2' | 'l1';
export const ROLES: Role[] = ['admin', 'tam', 'keeper', 'l2', 'l1'];
export interface User {
  id: number; username: string; name: string; roles: Role[]; mustChangePassword: boolean;
  /** 用接口密钥访问时才有。权限还是本人的，write 为 false 时只能读 */
  via?: { keyId: number; write: boolean };
}

export const hasRole = (u: User, ...roles: Role[]) => u.roles.includes('admin') || roles.some((r) => u.roles.includes(r));

/** 只有一线角色的人，只能看到派给自己的工单。 */
export const seesAllTickets = (u: User) => hasRole(u, 'tam', 'keeper', 'l2');

/** 与 seesAllTickets 对应的 SQL 条件，t 是 tickets 的别名，param 是用户 id 的占位符。 */
export const visibleSql = (u: User, param: string) =>
  seesAllTickets(u)
    ? 'true'
    : `exists (select 1 from visits av join visit_crew ac on ac.visit_id = av.id where av.ticket_id = t.id and av.status <> 'cancelled' and ac.user_id = ${param}::int)`;

const RULES = {
  create: ['tam', 'l2'],
  edit: ['tam', 'l2'],
  editSla: ['tam'],
  schedule: ['tam'],
  requestPart: ['tam', 'l2', 'keeper', 'l1'],
  handlePart: ['keeper'],
  field: ['tam', 'l2'],        // 代一线登记；一线本人另行判断
  review: ['l2'],
  resolveRemote: ['tam', 'l2'],
  customerClose: ['tam', 'l2'],
  close: ['tam'],
  reopen: ['tam'],
  cancel: ['tam'],
  stuck: ['tam', 'l2'],
  import: ['tam'],
  contacts: ['tam'],           // 负责人表和对外消息模板
  roster: ['tam'],             // 改排班
  templates: ['tam', 'l2'],    // 建单模板和所有人用的常用语
  shareViews: ['tam'],         // 把工单列表的视图共享给所有人
  knowledge: ['tam', 'l2'],    // SOP 库和故障库
  access: ['tam', 'l2'],       // 入室登记。一线本人可以登记自己的入室和离开
  assignTodo: ['tam', 'l2', 'keeper'], // 把手工待办交给别人。一线只能给自己记
  manage: [],                  // 仅管理员
} satisfies Record<string, Role[]>;
export type Action = keyof typeof RULES;
/** 是不是这次上门的人。判断只写在这里。查上门记录时要用 crewSql 带上 crew，不带就只认主负责人和第一位现场支持 */
export const isOnVisit = (u: User, visit: { crew?: { userId: number }[]; engineerId?: number | null; supportId?: number | null }) =>
  visit.crew ? visit.crew.some((c) => c.userId === u.id) : visit.engineerId === u.id || visit.supportId === u.id;
export const can = (u: User, action: Action) => hasRole(u, ...(RULES[action] as Role[]));
