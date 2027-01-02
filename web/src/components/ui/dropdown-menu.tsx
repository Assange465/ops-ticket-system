// 来自 shadcn/ui（MIT，许可全文见 docs/third-party.md），只留用得到的几个
import type * as React from 'react';
import { DropdownMenu as Primitive } from 'radix-ui';
import { cn } from '../../lib/utils.ts';

export const DropdownMenu = Primitive.Root;
export const DropdownMenuTrigger = Primitive.Trigger;

export function DropdownMenuContent({ className, align = 'start', sideOffset = 4, ...props }: React.ComponentProps<typeof Primitive.Content>) {
  return (
    <Primitive.Portal>
      <Primitive.Content data-slot="dropdown-menu-content" sideOffset={sideOffset} align={align} {...props}
        className={cn('z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-44 origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-xl border bg-popover p-tie text-popover-foreground shadow-float duration-150 ease-out data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:duration-100', className)} />
    </Primitive.Portal>
  );
}
export function DropdownMenuItem({ className, ...props }: React.ComponentProps<typeof Primitive.Item>) {
  return <Primitive.Item data-slot="dropdown-menu-item" {...props}
    className={cn("relative flex min-h-8 cursor-pointer items-center gap-item rounded-md px-cell text-sm text-foreground no-underline outline-none select-none data-highlighted:bg-muted data-disabled:pointer-events-none data-disabled:opacity-50 max-md:min-h-11 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4", className)} />;
}
export const DropdownMenuSeparator = ({ className, ...props }: React.ComponentProps<typeof Primitive.Separator>) => <Primitive.Separator data-slot="dropdown-menu-separator" className={cn('-mx-tie my-tie h-px bg-border', className)} {...props} />;
