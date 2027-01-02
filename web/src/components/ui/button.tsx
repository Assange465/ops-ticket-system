// 来自 shadcn/ui（MIT，许可全文见 docs/third-party.md），改了颜色、尺寸和按下去的样子
import type * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import { cn } from '../../lib/utils.ts';

export const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg border border-transparent bg-clip-padding max-w-full text-sm font-medium no-underline outline-none select-none transition-[scale,background-color,border-color,color,opacity] duration-150 ease-out active:scale-[.97] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:not-disabled:bg-primary/85 active:not-disabled:bg-primary/75',
        outline: 'border-input bg-background text-foreground hover:not-disabled:bg-muted active:not-disabled:bg-segment aria-expanded:bg-muted aria-pressed:border-foreground aria-pressed:bg-muted',
        secondary: 'bg-muted text-foreground hover:not-disabled:bg-segment active:not-disabled:bg-border aria-pressed:bg-selected aria-pressed:text-selected-foreground',
        ghost: 'text-foreground hover:not-disabled:bg-muted active:not-disabled:bg-segment aria-expanded:bg-muted aria-pressed:bg-segment',
        destructive: 'border-input bg-background text-destructive hover:not-disabled:bg-destructive-muted active:not-disabled:bg-destructive-muted',
        link: 'link',
      },
      size: {
        default: 'min-h-9 gap-item px-box py-tie max-md:min-h-11',
        sm: "min-h-7 gap-tie px-cell max-md:min-h-11 max-md:px-box [&_svg:not([class*='size-'])]:size-3.5",
        icon: 'size-9 max-md:size-11',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export function Button({ className, variant = 'default', size = 'default', asChild = false, ...props }: React.ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'button';
  return <Comp data-slot="button" data-variant={variant} data-size={size} className={cn(buttonVariants({ variant, size, className }))} {...props} />;
}
