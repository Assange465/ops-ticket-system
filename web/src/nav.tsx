import { useLayoutEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router';
import { More } from './ticket/More.tsx';

/** 每天用的，按这个顺序排 */
const DAILY = ['/workbench', '/field', '/tickets', '/parts', '/reviews', '/schedule', '/roster'];
const MANAGE = ['/reports', '/import', '/checklists', '/admin'];
/** 没有写在上面的都放“资料” */
const TITLES = ['', '资料', '管理'];
const groupOf = (to: string) => (DAILY.includes(to) ? 0 : MANAGE.includes(to) ? 2 : 1);

/** 顶部一行菜单。放得下几个就直接显示几个，剩下的收进“更多”，手机上也一样 */
export function Menu({ items }: { items: { to: string; label: string }[] }) {
  const { pathname } = useLocation();
  const box = useRef<HTMLElement>(null);
  const sizes = useRef<HTMLDivElement>(null);
  const [n, setN] = useState(items.length);
  const rank = (to: string) => { const i = DAILY.indexOf(to); return i < 0 ? DAILY.length : i; };
  const list = [...items].sort((a, b) => groupOf(a.to) - groupOf(b.to) || rank(a.to) - rank(b.to));
  const names = list.map((x) => x.label).join();
  useLayoutEffect(() => {
    const fit = () => {
      const all = [...sizes.current!.children].map((x) => x.getBoundingClientRect().width);
      const more = all.pop()!;
      const room = box.current!.clientWidth;
      if (all.reduce((a, b) => a + b, 0) <= room) return setN(all.length);
      let k = 0;
      for (let used = more; k < all.length && used + all[k]! <= room; k++) used += all[k]!;
      setN(k);
    };
    const seen = new ResizeObserver(fit);
    seen.observe(box.current!);
    return () => seen.disconnect();
  }, [names]);
  const link = (x: { to: string; label: string }, className: string) => <NavLink key={x.to} to={x.to} className={({ isActive }) => `${className} ${isActive ? 'active' : ''}`}>{x.label}</NavLink>;
  const hidden = list.slice(n);
  const inMore = hidden.some((x) => pathname === x.to || pathname.startsWith(x.to + '/'));
  return (
    <nav ref={box} className="nav" aria-label="主菜单">
      {/* 只用来量每一项有多宽 */}
      <div ref={sizes} className="nav-sizes" aria-hidden>{list.map((x) => <span key={x.to} className="nav-item active">{x.label}</span>)}<span className="nav-item active">更多 ▾</span></div>
      {list.slice(0, n).map((x) => link(x, 'nav-item'))}
      {hidden.length > 0 && <More label={<>更多<span aria-hidden> ▾</span></>} className={`nav-item ${inMore ? 'active' : ''}`}>
        {TITLES.map((title, g) => {
          const group = hidden.filter((x) => groupOf(x.to) === g);
          return group.length > 0 && <div key={g} className="menu-group">{title && <small>{title}</small>}{group.map((x) => link(x, 'btn'))}</div>;
        })}
      </More>}
    </nav>
  );
}
