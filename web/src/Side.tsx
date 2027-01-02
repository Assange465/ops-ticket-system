// 左边的侧边栏：菜单、工单各状态有几张、今天上门、最近看过、通知和账号
import { BellIcon, BookOpenIcon, CalendarDaysIcon, ChartColumnIcon, ClipboardCheckIcon, InboxIcon, MapPinIcon, PackageIcon, SearchIcon, SettingsIcon, TicketIcon, UserRoundIcon, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router';
import { api, useApi } from './api.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './components/ui/dropdown-menu.tsx';
import { SidebarContent, SidebarFooter, SidebarGroup, SidebarHeader, SidebarMenu, SidebarMenuButton, useSidebar } from './components/ui/sidebar.tsx';
import { engineersOf } from './crewData.ts';
import { dayOf, fmtClock, ROLE, STATUS, today } from './format.ts';
import { cn, n99 } from './lib/utils.ts';
import { clearRecent, openFinder, useRecent } from './QuickFind.tsx';
import { useSession } from './session.tsx';
import { useMyTodo } from './todo/count.ts';
import { Avatar } from './visual.tsx';

export type Page = { to: string; label: string };
type Item = { label: string; icon: LucideIcon; to: string[]; tile?: string };
/** 有颜色的是最常去的几个地方。一项里有几个页面时，页面列在它下面 */
const TREE: [title: string, items: Item[]][] = [
  ['日常', [
    { label: '工作台', icon: InboxIcon, to: ['/workbench'], tile: 'bg-brand text-white' },
    { label: '我的上门', icon: MapPinIcon, to: ['/field'] },
    { label: '工单', icon: TicketIcon, to: ['/tickets'], tile: 'bg-primary text-primary-foreground' },
    { label: '备件', icon: PackageIcon, to: ['/parts'] },
    { label: '审核日报', icon: ClipboardCheckIcon, to: ['/reviews'] },
    { label: '日程和排班', icon: CalendarDaysIcon, to: ['/schedule', '/roster'], tile: 'bg-track text-canvas' },
  ]],
  ['查阅', [
    { label: '资料', icon: BookOpenIcon, to: ['/knowledge', '/devices', '/access', '/site-entries', '/contacts'], tile: 'bg-success text-canvas' },
    { label: '日报和统计', icon: ChartColumnIcon, to: ['/messages', '/reports'] },
    { label: '设置', icon: SettingsIcon, to: ['/admin', '/checklists', '/import'] },
  ]],
];
const ALL = TREE.flatMap(([, items]) => items);
const at = (path: string, to: string) => path === to || path.startsWith(`${to}/`);

/** 顶部那一行写什么：页面的名字和图标 */
export function pageAt(path: string, pages: Page[]): { label: string; icon: LucideIcon } {
  const icon = ALL.find((i) => i.to.some((to) => at(path, to)))?.icon ?? UserRoundIcon;
  const label = path === '/tickets/new' ? '建单' : path === '/password' ? '修改密码' : path === '/api-access' ? 'API 和 AI 接入' : path === '/parts/returns' ? '返还厂商' : pages.find((p) => at(path, p.to))?.label ?? '运维工单';
  return { label, icon };
}

const LINE = 'flex h-(--side-sub-row) w-full cursor-pointer items-center gap-item rounded-md px-cell text-left text-(length:--side-sub) text-muted-foreground no-underline outline-none transition-colors duration-150 select-none hover:bg-sidebar-accent hover:text-foreground active:bg-border focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset';
function Row({ icon: Icon, label, end, active, tile }: { icon: LucideIcon; label: string; end?: ReactNode; active?: boolean; tile?: string }) {
  return <><span aria-hidden className={cn('flex size-6 shrink-0 items-center justify-center rounded-md [&_svg]:size-(--side-icon)', tile ?? (active ? 'text-foreground' : 'text-muted-foreground'))}><Icon strokeWidth={2} /></span><span className="whitespace-nowrap">{label}</span>{end !== undefined && <span className="ml-auto shrink-0 font-normal text-muted-foreground">{end}</span>}</>;
}
/** 菜单下面的一行，比主菜单轻。选中的前面有橙点 */
const Sub = ({ to, on, end, children, onClick }: { to: string; on: boolean; end?: ReactNode; children: ReactNode; onClick: () => void }) => (
  <li><Link to={to} aria-current={on ? 'page' : undefined} onClick={onClick} className={cn(LINE, on && 'bg-sidebar-accent font-semibold text-foreground')}>
    <span aria-hidden className="flex w-6 shrink-0 justify-center">{on && <span className="size-2 rounded-full bg-brand" />}</span><span className="flex-1 truncate">{children}</span>{end !== undefined && <span className="shrink-0 font-normal text-muted-foreground">{end}</span>}</Link></li>);
const Title = ({ children, end }: { children: ReactNode; end?: ReactNode }) => <p className="mb-tie flex justify-between px-cell leading-6 text-muted-foreground"><span>{children}</span>{end !== undefined && <span className="text-(length:--side-sub)">{end}</span>}</p>;

export function Side({ pages, onNotices }: { pages: Page[]; onNotices: () => void }) {
  const s = useSession();
  const { pathname, search } = useLocation();
  const { setOpenMobile } = useSidebar();
  const close = () => setOpenMobile(false);
  const roles = s.user.roles, office = roles.some((r) => r !== 'l1');
  const count = useMyTodo(office);
  const board = useApi('/workbench', { keep: true }).data;
  const byStatus = new Map<string, number>((board?.rows ?? []).map((r: any) => [r.status, r.groupTotal]));
  const news = useApi('/notifications', { keep: true }).data;
  const fresh = (news?.rows ?? []).filter((n: any) => dayOf(n.createdAt) === today()).length;
  const label = (to: string) => pages.find((p) => p.to === to)?.label;
  const query = new URLSearchParams(search);

  return (
    <>
      <SidebarHeader className="gap-tie p-box pt-cell pb-0">
        <div className="flex h-10 items-center justify-between gap-item pl-cell">
          <Link to="/" onClick={close} className="text-base font-semibold whitespace-nowrap text-foreground no-underline">运维工单</Link>
          <button type="button" onClick={() => { close(); onNotices(); }} className="flex h-9 items-center gap-tie rounded-md px-cell text-(length:--side-sub) whitespace-nowrap text-muted-foreground transition-colors duration-150 outline-none hover:bg-sidebar-accent hover:text-foreground active:bg-border focus-visible:ring-2 focus-visible:ring-ring max-md:h-11">
            <BellIcon aria-hidden className="size-4" strokeWidth={1.75} /><span>通知</span>{news?.unread > 0 ? <b className="text-foreground">未读 {n99(news.unread)} 条</b> : fresh > 0 && <span>今天 {n99(fresh)} 条</span>}</button>
        </div>
        <SidebarMenu className="lg:hidden"><li><SidebarMenuButton onClick={() => { close(); openFinder(); }}><Row icon={SearchIcon} label="查找" /></SidebarMenuButton></li></SidebarMenu>
      </SidebarHeader>
      <SidebarContent aria-label="主菜单" className="gap-field py-item">
        {TREE.map(([title, items]) => {
          const list = items.map((i) => ({ ...i, to: i.to.filter((to) => label(to)) })).filter((i) => i.to.length);
          return list.length > 0 && (
            <SidebarGroup key={title}><Title>{title}</Title><SidebarMenu>{list.map((i) => {
              const on = i.to.some((to) => at(pathname, to)), tickets = i.to[0] === '/tickets', many = i.to.length > 1;
              // 管理员的菜单多，只展开现在这一项
              const open = many && (on || !s.can.manage);
              const states = tickets ? Object.keys(STATUS).filter((k) => byStatus.get(k)) : [];
              const state = pathname === '/tickets' ? query.get('status') : null;
              const active = on && !open && !(state && states.includes(state));
              const end = tickets ? board && `${office ? '所有人 ' : ''}${n99(board.summary.open)}` : i.to[0] === '/workbench' ? count && n99(count) : undefined;
              return (
                <li key={i.label}>
                  <SidebarMenuButton asChild isActive={active}><Link to={i.to[0]!} aria-current={active ? 'page' : undefined} onClick={close}><Row icon={i.icon} label={many ? i.label : label(i.to[0]!)!} tile={i.tile} active={active} end={end || undefined} /></Link></SidebarMenuButton>
                  {open && <ul aria-label={i.label}>{i.to.map((to) => <Sub key={to} to={to} on={at(pathname, to)} onClick={close}>{label(to)}</Sub>)}</ul>}
                  {states.length > 0 && <ul aria-label="工单按状态">{states.map((k) => <Sub key={k} to={`/tickets?status=${k}`} on={state === k} end={n99(byStatus.get(k)!)} onClick={close}>{STATUS[k]}</Sub>)}</ul>}
                </li>);
            })}</SidebarMenu></SidebarGroup>);
        })}
        {!roles.every((r) => r === 'keeper' || r === 'admin') && <Today l1={!office} onClick={close} />}
        <Recent path={pathname} onClick={close} />
      </SidebarContent>
      <SidebarFooter className="p-cell px-box"><Account onPick={close} /></SidebarFooter>
    </>
  );
}

/** 只列还没离场的，按时间排 */
function Today({ l1, onClick }: { l1: boolean; onClick: () => void }) {
  const rows: any[] = (useApi(`/schedule?date=${today()}`, { keep: true }).data?.rows ?? []).filter((v: any) => v.scheduledAt && engineersOf(v).length);
  const coming = rows.filter((v) => v.status !== 'finished').sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt)).slice(0, 4);
  return coming.length > 0 && (
    <SidebarGroup><Title end={n99(rows.length)}>今天上门</Title><ul aria-label="今天上门">{coming.map((v) => {
      const crew = engineersOf(v), who = crew.length > 1 ? `${crew[0]!.name}等 ${crew.length} 人` : crew[0]!.name;
      const time = dayOf(v.scheduledAt) === today() ? fmtClock(v.scheduledAt) : '续';
      return <li key={v.id}><Link to={l1 ? '/field' : `/tickets/${v.ticketId}`} title={`${time} ${crew.map((c) => c.name).join('、')}，${v.summary}`} onClick={onClick} className={LINE}><b className="shrink-0 text-foreground">{time}</b><span className="shrink-0 text-foreground">{who}</span><span className="truncate">{v.siteName}</span></Link></li>;
    })}</ul></SidebarGroup>);
}

function Recent({ path, onClick }: { path: string; onClick: () => void }) {
  const ids = useRecent(useSession().user.id).slice(0, 4);
  const rows: any[] = useApi(ids.length ? `/tickets?ids=${[...ids].sort((a, b) => a - b).join(',')}&size=4` : null, { keep: true }).data?.rows ?? [];
  const was = ids.map((id) => rows.find((r) => r.id === id)).filter(Boolean);
  return was.length > 0 && (
    <SidebarGroup><Title>最近看过</Title><ul aria-label="最近看过">{was.map((t: any) => {
      const on = path === `/tickets/${t.id}`;
      return <li key={t.id}><Link to={`/tickets/${t.id}`} aria-current={on ? 'page' : undefined} title={t.summary} onClick={onClick} className={cn(LINE, on && 'font-semibold text-foreground')}><span className="truncate">{t.summary}</span></Link></li>;
    })}</ul></SidebarGroup>);
}

/** 第二行写这个人负责什么 */
function useDuty() {
  const s = useSession(), { id, roles } = s.user;
  const projects: any[] = useApi(roles.includes('tam') ? '/catalog' : null).data?.projects ?? [];
  const mine = useApi(roles.includes('l2') ? `/tickets?open=1&l2=${id}&size=1` : null, { keep: true }).data?.total;
  const vendors = [...new Set(projects.filter((p) => p.tamId === id && p.active !== false).map((p) => p.vendor))];
  return [vendors.length > 0 && `负责${vendors.join('、')}`, mine !== undefined && `负责 ${mine} 张没结的单`].filter(Boolean).join('，') || s.user.username;
}

function Account({ onPick }: { onPick: () => void }) {
  const s = useSession();
  const qc = useQueryClient();
  const duty = useDuty();
  const roles = s.user.roles.map((r) => ROLE[r]).join('、');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={`${s.user.name}，${roles}，账号`} className="flex w-full cursor-pointer items-center gap-item rounded-item border bg-background p-cell text-left outline-none press hover:border-rack focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:border-rack">
        <Avatar name={s.user.name} id={s.user.id} big />
        <span className="block flex-1"><span className="block truncate leading-5"><b>{s.user.name}</b> <span className="text-xs text-muted-foreground">{roles}</span></span><span className="block truncate text-xs leading-4 text-muted-foreground" title={duty}>{duty}</span></span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" className="w-(--radix-dropdown-menu-trigger-width)">
        <DropdownMenuItem asChild><Link to="/password" onClick={onPick}>修改密码</Link></DropdownMenuItem>
        {(s.settings.apiAccess !== 'off' || s.can.manage) && <DropdownMenuItem asChild><Link to="/api-access" onClick={onPick}>API 和 AI 接入</Link></DropdownMenuItem>}
        <DropdownMenuItem asChild><a href={s.settings.sourceUrl} target="_blank" rel="noreferrer noopener">源代码（AGPL-3.0）</a></DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={async () => { await api('POST', '/logout').catch(() => {}); clearRecent(); qc.clear(); location.assign('/'); }}>退出登录</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
