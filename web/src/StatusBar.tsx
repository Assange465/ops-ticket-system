import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useApi } from './api.ts';
import { dayOf, fmt, fmtClock, groupBy } from './format.ts';
import { useSession } from './session.tsx';

export const StatusSlot = createContext<HTMLElement | null>(null);
/** 页面把自己的数量写进底部状态栏的左边 */
export function StatusInfo({ children }: { children: ReactNode }) {
  const slot = useContext(StatusSlot);
  return slot && createPortal(children, slot);
}

/** 右边是各地现在几点。时间一样的国家写在一起 */
export function Clocks() {
  const s = useSession();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 15_000); return () => clearInterval(t); }, []);
  const sites: { name: string; country: string; timezone: string | null; active: boolean }[] = (useApi('/catalog').data?.sites ?? []).filter((x: any) => x.active && x.timezone);
  const show = (zone?: string) => (dayOf(now, zone) === dayOf(now) ? fmtClock(now.toISOString(), zone) : fmt(now, zone));
  const places = [...groupBy(sites, (x) => show(x.timezone!))].map(([time, list]) => ({
    time,
    // 一个国家有几个时区时写机房，不然看不出是哪里
    name: [...new Set(list.map((x) => (sites.some((y) => y.country === x.country && show(y.timezone!) !== time) ? x.name : x.country)))].join('、'),
  })).sort((a, b) => a.time.localeCompare(b.time));
  return (
    <div className="clocks">
      <span>系统时间 <b className="num">{show()}</b></span>
      {places.map((p) => <span key={p.time}>{p.name} <b className="num">{p.time}</b></span>)}
    </div>
  );
}
