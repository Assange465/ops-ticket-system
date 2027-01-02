// shadcn/ui 的 cn：合并样式类名，后写的覆盖先写的
import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

// 让它认得 styles.css 里按用途起的间距和字号名字，否则会和组件自带的数字同时生效
const merge = extendTailwindMerge({ extend: {
  theme: { spacing: ['tie', 'item', 'field', 'cell', 'box', 'panel', 'group', 'block', 'page'], text: ['title', 'seq', 'big', 'stat'] },
} });
export const cn = (...inputs: ClassValue[]) => merge(clsx(inputs));

/** 张数太多时写 99+，不把格子撑开 */
export const n99 = (n: number) => (n > 99 ? '99+' : n);
