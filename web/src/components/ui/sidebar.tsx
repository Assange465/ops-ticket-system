// 来自 shadcn/ui 的 sidebar（MIT，许可全文见 docs/third-party.md），只留用得到的部分：
// 宽的窗口固定在左边，窄的窗口和手机上点“菜单”从左边滑出来
import { createContext, useContext, useMemo, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { Slot } from 'radix-ui';
import { MenuIcon } from 'lucide-react';
import { cn } from '../../lib/utils.ts';
import { Button } from './button.tsx';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './sheet.tsx';

interface Ctx { narrow: boolean; openMobile: boolean; setOpenMobile: (open: boolean) => void }
const SidebarContext = createContext<Ctx | null>(null);
export function useSidebar(): Ctx {
  const c = useContext(SidebarContext);
  if (!c) throw new Error('useSidebar 要放在 SidebarProvider 里面');
  return c;
}

/** 和 styles.css 的 lg 断点一样 */
const wide = () => window.matchMedia('(min-width: 1120px)');
/** 是不是宽的窗口：左边有侧边栏，工作台右边能打开工单 */
export const useWide = () => useSyncExternalStore((on) => { const m = wide(); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, () => wide().matches);

export function SidebarProvider({ className, children, ...props }: ComponentProps<'div'>) {
  const narrow = !useWide();
  const [openMobile, setOpenMobile] = useState(false);
  const value = useMemo(() => ({ narrow, openMobile: narrow && openMobile, setOpenMobile }), [narrow, openMobile]);
  return <SidebarContext value={value}><div data-slot="sidebar-wrapper" className={cn('flex w-full', className)} {...props}>{children}</div></SidebarContext>;
}

export function Sidebar({ children }: { children: ReactNode }) {
  const { narrow, openMobile, setOpenMobile } = useSidebar();
  if (!narrow) return <div data-slot="sidebar" className="flex h-full w-(--side-width) shrink-0 flex-col bg-sidebar">{children}</div>;
  return (
    <Sheet open={openMobile} onOpenChange={setOpenMobile}>
      <SheetContent data-slot="sidebar" className="w-(--side-width) bg-sidebar">
        <SheetTitle className="sr-only">主菜单</SheetTitle>
        <SheetDescription className="sr-only">点一项就打开对应的页面</SheetDescription>
        {children}
      </SheetContent>
    </Sheet>
  );
}

export function SidebarTrigger({ className, ...props }: ComponentProps<typeof Button>) {
  const { openMobile, setOpenMobile } = useSidebar();
  return <Button variant="ghost" size="icon" aria-label="打开主菜单" aria-expanded={openMobile} className={className} onClick={() => setOpenMobile(true)} {...props}><MenuIcon className="size-5" /></Button>;
}

export const SidebarHeader = ({ className, ...props }: ComponentProps<'div'>) => <div data-slot="sidebar-header" className={cn('flex flex-col', className)} {...props} />;
export const SidebarContent = ({ className, ...props }: ComponentProps<'nav'>) => <nav data-slot="sidebar-content" className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-width:thin]', className)} {...props} />;
export const SidebarFooter = ({ className, ...props }: ComponentProps<'div'>) => <div data-slot="sidebar-footer" className={cn('flex flex-col', className)} {...props} />;
export const SidebarGroup = ({ className, ...props }: ComponentProps<'div'>) => <div data-slot="sidebar-group" className={cn('flex w-full min-w-0 flex-col px-box', className)} {...props} />;
export const SidebarMenu = ({ className, ...props }: ComponentProps<'ul'>) => <ul data-slot="sidebar-menu" className={cn('flex w-full min-w-0 flex-col gap-tie', className)} {...props} />;
export function SidebarMenuButton({ asChild, isActive, className, ...props }: ComponentProps<'button'> & { asChild?: boolean; isActive?: boolean }) {
  const Comp = asChild ? Slot.Root : 'button';
  return <Comp data-slot="sidebar-menu-button" data-active={isActive || undefined}
    className={cn('flex h-(--side-row) w-full cursor-pointer items-center gap-item rounded-md px-cell text-left text-(length:--side-text) font-medium text-sidebar-foreground no-underline transition-colors duration-150 outline-none select-none hover:bg-sidebar-accent active:bg-border focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-active:bg-sidebar-accent data-active:font-semibold', className)} {...props} />;
}
