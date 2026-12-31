import { createContext, useContext, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from './api.ts';

export interface Session {
  user: { id: number; username: string; name: string; roles: string[]; mustChangePassword: boolean };
  can: { create: boolean; edit: boolean; stuck: boolean; knowledge: boolean; access: boolean; import: boolean; manage: boolean; handlePart: boolean; review: boolean; schedule: boolean; templates: boolean };
  settings: { timezone: string; slaStop: string; slaRiskHours: number; overtimeCategories: string[]; sourceUrl: string; personalDays: number; apiAccess: 'off' | 'read' | 'write' };
}
export const SessionContext = createContext<Session | null>(null);
export const useSession = () => useContext(SessionContext)!;

/** 接收服务器推送：别人改了工单或来了新通知，当前页面自动刷新 */
export function useLiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    let es: EventSource;
    let timer: ReturnType<typeof setTimeout> | undefined, again: ReturnType<typeof setTimeout> | undefined, stopped = false;
    const refresh = () => { clearTimeout(timer); timer = setTimeout(() => qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== '/me' && q.queryKey[0] !== '/catalog' }), 300); };
    let opened = false;
    const connect = () => {
      es = new EventSource('/api/events');
      for (const name of ['ticket', 'notice', 'resync']) es.addEventListener(name, refresh);
      es.addEventListener('session', () => void qc.invalidateQueries({ queryKey: ['/me'] })); // 角色变了，菜单跟着变
      es.onopen = () => { if (opened) refresh(); opened = true; };
      es.onerror = () => {
        // 网络断开时浏览器自己会重连。被拒绝时不会：可能是在别的设备上改了密码、账号停用，也可能是服务器在重启
        if (es.readyState !== EventSource.CLOSED) return;
        const later = () => { if (!stopped) again = setTimeout(connect, 5000); };
        api('GET', '/me').then(later, (e) => (e.status === 401 ? window.dispatchEvent(new Event('ops:logout')) : later()));
      };
    };
    connect();
    return () => { stopped = true; clearTimeout(timer); clearTimeout(again); es.close(); };
  }, [qc]);
}
