import { useApi } from '../api.ts';
import { useSession } from '../session.tsx';

/** 默认看自己的。只有管理员角色的人没有自己的单，看同角色所有人的 */
export const defaultScope = (roles: string[]) => (roles.every((r) => r === 'admin') ? 'role' : 'mine');

/** 等我处理的有几件，工单和手工待办加起来。侧边栏和工作台的“等我处理”是同一个数 */
export function useMyTodo(on: boolean): number | undefined {
  const scope = defaultScope(useSession().user.roles);
  const d = useApi(on ? `/todo?scope=${scope}&tab=todo` : null, { keep: true }).data;
  const m = useApi(on ? `/manual-todos?view=open&scope=${scope}` : null, { keep: true }).data;
  return d && d.tabs.todo + (m?.total.open ?? 0);
}
