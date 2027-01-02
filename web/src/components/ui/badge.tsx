// 来自 shadcn/ui（MIT，许可全文见 docs/third-party.md），颜色换成了工单用得到的几种
import type * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils.ts';

const badgeVariants = cva('inline-flex w-fit shrink-0 items-center justify-center gap-tie overflow-hidden rounded-sm px-cell text-xs leading-5 font-medium whitespace-nowrap', {
  variants: {
    variant: {
      /** 已超时 */
      late: 'bg-late font-semibold text-white',
      /** 3 小时内到期、退回要补 */
      soon: 'bg-destructive-muted font-semibold text-destructive',
      /** 去过没修好 */
      again: 'bg-again font-semibold text-again-foreground',
      /** 等人处理 */
      wait: 'bg-wait-muted text-wait',
      /** 已经约好、正在做 */
      track: 'bg-track-muted text-track',
      success: 'bg-success-muted text-success',
      info: 'bg-segment text-foreground',
      outline: 'bg-muted text-muted-foreground',
    },
  },
  defaultVariants: { variant: 'info' },
});
export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>['variant']>;

export function Badge({ className, variant, ...props }: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" data-variant={variant} className={cn(badgeVariants({ variant }), className)} {...props} />;
}
