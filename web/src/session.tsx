import { createContext, useContext, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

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
    const es = new EventSource('/api/events');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => { clearTimeout(timer); timer = setTimeout(() => qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== '/me' && q.queryKey[0] !== '/catalog' }), 300); };
    let opened = false;
    es.addEventListener('ticket', refresh);
    es.addEventListener('notice', refresh);
    es.addEventListener('resync', refresh);
    es.onopen = () => { if (opened) refresh(); opened = true; };
    return () => { clearTimeout(timer); es.close(); };
  }, [qc]);
}
