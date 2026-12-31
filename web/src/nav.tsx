import { useState } from 'react';
import { NavLink, useLocation } from 'react-router';
import { Button } from './ui.tsx';

/** 每天用的，按这个顺序排。手机上只直接显示前 3 个 */
const DAILY = ['/workbench', '/field', '/tickets', '/parts', '/reviews', '/schedule', '/roster'];
const MANAGE = ['/reports', '/import', '/checklists', '/admin'];
/** 没有写在上面的都放“资料” */
const TITLES = ['', '资料', '管理'];
const groupOf = (to: string) => (DAILY.includes(to) ? 0 : MANAGE.includes(to) ? 2 : 1);
const ON_PHONE = 3;

export function Menu({ items }: { items: { to: string; label: string }[] }) {
  const { pathname } = useLocation();
  const [open, setOpen] = useState('');
  const shown = open === pathname; // 换了页面就收起来
  const rank = (to: string) => { const i = DAILY.indexOf(to); return i < 0 ? DAILY.length : i; };
  const list = [...items].sort((a, b) => groupOf(a.to) - groupOf(b.to) || rank(a.to) - rank(b.to));
  const fold = list.length > ON_PHONE + 1;
  const hidden = fold ? list.slice(ON_PHONE) : [];
  const inMore = hidden.some((x) => pathname === x.to || pathname.startsWith(x.to + '/'));
  return (
    <nav aria-label="主菜单" className={shown ? 'open' : ''}>
      {TITLES.map((title, g) => {
        const group = list.filter((x) => groupOf(x.to) === g);
        return group.length > 0 && (
          <div key={g} className={`nav-group ${group.every((x) => hidden.includes(x)) ? 'more' : ''}`}>
            {title && <small>{title}</small>}
            {group.map((x) => <NavLink key={x.to} to={x.to} className={({ isActive }) => `${isActive ? 'active' : ''} ${hidden.includes(x) ? 'more' : ''}`}>{x.label}</NavLink>)}
          </div>);
      })}
      {fold && <Button kind="quiet" className={`nav-more ${inMore ? 'active' : ''}`} aria-expanded={shown} onClick={() => setOpen(shown ? '' : pathname)}>{shown ? '收起' : '更多'}</Button>}
    </nav>
  );
}
