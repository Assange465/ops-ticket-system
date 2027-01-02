// 来自 shadcn/ui（MIT，许可全文见 docs/third-party.md）。从屏幕左边滑出来的一块，手机上放主菜单
import type * as React from 'react';
import { Dialog as Primitive } from 'radix-ui';
import { cn } from '../../lib/utils.ts';

export const Sheet = Primitive.Root;
export const SheetTitle = Primitive.Title;
export const SheetDescription = Primitive.Description;

export function SheetContent({ className, children, ...props }: React.ComponentProps<typeof Primitive.Content>) {
  return (
    <Primitive.Portal>
      <Primitive.Overlay data-slot="sheet-overlay" className="fixed inset-0 z-50 bg-black/30 duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
      <Primitive.Content data-slot="sheet-content" {...props}
        className={cn('fixed inset-y-0 left-0 z-50 flex h-full flex-col border-r bg-popover text-sm text-popover-foreground shadow-float outline-none duration-200 ease-out data-open:animate-in data-open:slide-in-from-left data-closed:animate-out data-closed:slide-out-to-left data-closed:duration-150', className)}>
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  );
}
