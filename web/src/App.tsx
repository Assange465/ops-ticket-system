import { useEffect, useRef, useState } from 'react';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Route, Routes, useNavigate } from 'react-router';
import { api, useApi } from './api.ts';
import { fmt, ROLE, setTimezone } from './format.ts';
import { LeaveGuard } from './LeaveGuard.tsx';
import { Menu } from './nav.tsx';
import { clearRecent, QuickFind } from './QuickFind.tsx';
import { useScrollMemory } from './scroll.ts';
import { SessionContext, useLiveUpdates, useSession, type Session } from './session.tsx';
import { Clocks, StatusSlot } from './StatusBar.tsx';
import { Button, Loading, Toasts } from './ui.tsx';
import { Access } from './pages/Access.tsx';
import { SiteEntries } from './pages/SiteEntries.tsx';
import { Admin } from './pages/Admin.tsx';
import { ApiAccess } from './pages/ApiAccess.tsx';
import { Checklists } from './pages/Checklists.tsx';
import { Contacts } from './pages/Contacts.tsx';
import { Field } from './pages/Field.tsx';
import { ImportPage } from './pages/Import.tsx';
import { Knowledge } from './pages/Knowledge.tsx';
import { Login, ChangePassword } from './pages/Login.tsx';
import { Messages } from './pages/Messages.tsx';
import { NewTicket } from './pages/NewTicket.tsx';
import { Parts } from './pages/Parts.tsx';
import { Reports } from './pages/Reports.tsx';
import { Returns } from './pages/Returns.tsx';
import { Reviews } from './pages/Reviews.tsx';
import { Roster } from './pages/Roster.tsx';
import { Schedule } from './pages/Schedule.tsx';
import { Templates } from './pages/Templates.tsx';
import { Ticket } from './pages/Ticket.tsx';
import { Tickets } from './pages/Tickets.tsx';
import { Workbench } from './pages/Workbench.tsx';

export function App() {
  const qc = useQueryClient();
  const me = useApi<Session>('/me');
  useEffect(() => {
    // 先重新读取 /me：它变成没有登录，页面才会换成登录页。同时发现的几个 401 只处理一次
    const out = () => {
      if (!qc.getQueryData(['/me'])) return;
      void qc.resetQueries({ queryKey: ['/me'] });
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== '/me' });
    };
    window.addEventListener('ops:logout', out);
    return () => window.removeEventListener('ops:logout', out);
  }, [qc]);
  if (me.data) setTimezone(me.data.settings.timezone);
  let body;
  if (me.error?.status === 401) body = <Login onDone={() => qc.resetQueries()} />;
  else if (!me.data) body = <Loading error={me.error} retry={() => me.refetch()} />;
  else if (me.data.user.mustChangePassword) body = <ChangePassword first onDone={() => qc.resetQueries()} />;
  else body = <SessionContext value={me.data}><Shell /></SessionContext>;
  return <>{body}<Unsaved /><Toasts /></>;
}

/** 断网或服务器没有响应时，说明还有几项修改没保存，并拦住关闭页面 */
function Unsaved() {
  const waiting = useMutationState({ filters: { status: 'pending' }, select: (m) => (m.state.isPaused ? 'offline' : m.state.failureCount > 0 ? 'retry' : null) }).filter(Boolean);
  const n = waiting.length;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!n) return;
    ref.current?.showPopover?.(); // 要显示在弹窗上面
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [n]);
  if (!n) return null;
  return <div ref={ref} popover="manual" className="unsaved" role="status">有 {n} 项修改还没有保存。{waiting.includes('offline') ? '网络断开了，恢复后会自动保存，请不要关闭这个页面。' : '服务器没有响应，正在自动重试。'}</div>;
}

/** 登录后先看到等自己处理的事；只有一线角色的人直接看自己的上门 */
const homeFor = (s: Session) => (s.user.roles.some((r) => r !== 'l1') ? '/workbench' : '/field');

function Shell() {
  const s = useSession();
  const r = s.user.roles;
  const office = r.some((x) => x !== 'l1');
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLiveUpdates();
  useScrollMemory();
  const nav: [string, string, boolean][] = [
    ['/workbench', '工作台', office],
    ['/field', '我的上门', r.includes('l1') || r.includes('l2')],
    ['/tickets', '工单', true],
    ['/schedule', '日程', office],
    ['/roster', '排班', true],
    ['/parts', '备件', s.can.handlePart],
    ['/reviews', '审核日报', s.can.review],
    ['/templates', s.can.create ? '模板和常用语' : '常用语', true],
    ['/knowledge', 'SOP 和故障库', true],
    ['/access', '入室登记', true],
    ['/site-entries', '月度入室信息', true],
    ['/reports', '统计', office],
    ['/import', '导入', s.can.import],
    ['/contacts', '负责人', office],
    ['/messages', '消息和日报', office],
    ['/checklists', '检查清单', s.can.manage],
    ['/admin', '设置', s.can.manage],
  ];
  return (
    <div className="shell">
      <a className="skip" href="#main">跳到正文</a>
      <header className="topbar">
        <Link to="/" className="brand">运维工单</Link>
        <Menu items={nav.filter((n) => n[2]).map(([to, label]) => ({ to, label }))} />
        <div className="topbar-end"><QuickFind pages={[...nav.filter((n) => n[2]).map(([to, label]) => ({ to, label })), ...(s.can.create ? [{ to: '/tickets/new', label: '建单' }] : []), { to: '/api-access', label: 'API 和 AI 接入' }]} /><Notices /><Account /></div>
      </header>
      <main id="main" tabIndex={-1}>
        <StatusSlot value={slot}><Routes>
          <Route path="/" element={<Navigate to={homeFor(s)} replace />} />
          <Route path="/workbench" element={<Workbench />} />
          <Route path="/field" element={<Field />} />
          <Route path="/tickets" element={<Tickets />} />
          <Route path="/tickets/new" element={<LeaveGuard fields={['sr', 'title', 'description']}><NewTicket /></LeaveGuard>} />
          <Route path="/tickets/:id" element={<Ticket />} />
          <Route path="/schedule" element={<Schedule />} />
          <Route path="/roster" element={<Roster />} />
          <Route path="/parts" element={<Parts />} />
          <Route path="/parts/returns" element={<Returns />} />
          <Route path="/parts/returns/:id" element={<Returns />} />
          <Route path="/reviews" element={<Reviews />} />
          <Route path="/templates/*" element={<Templates />} />
          <Route path="/knowledge/*" element={<Knowledge />} />
          <Route path="/access" element={<Access />} />
          <Route path="/site-entries" element={<SiteEntries />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="/import" element={<ImportPage />} />
          <Route path="/checklists" element={<Checklists />} />
          <Route path="/contacts" element={<Contacts />} />
          <Route path="/messages" element={<Messages />} />
          <Route path="/admin/*" element={<Admin />} />
          <Route path="/api-access" element={<ApiAccess />} />
          <Route path="/password" element={<ChangePassword onDone={() => history.back()} />} />
          <Route path="*" element={<div className="empty"><p>没有这个页面</p><Link to="/">回到首页</Link></div>} />
        </Routes></StatusSlot>
      </main>
      <footer className="statusbar"><div ref={setSlot} className="status-info" /><Clocks /></footer>
    </div>
  );
}

function Notices() {
  const { data, refetch } = useApi('/notifications');
  const [open, setOpen] = useState(false);
  const go = useNavigate();
  const read = async () => {
    if (data?.unread && data.rows[0]) { await api('POST', '/notifications/read', { upTo: data.rows[0].id }).catch(() => {}); void refetch(); }
  };
  return (
    <div className="pop-host">
      <Button kind="quiet" aria-expanded={open} onClick={() => { if (open) void read(); setOpen(!open); }}>通知{data?.unread > 0 && <b className="count num">{data.unread}</b>}</Button>
      {open && (
        <div className="pop notices">
          <div className="row spread"><b>通知</b><Button kind="quiet" onClick={() => { void read(); setOpen(false); }}>关闭</Button></div>
          {!data?.rows.length && <p className="dim">还没有通知</p>}
          <ul>{data?.rows.map((n: any) => (
            <li key={n.id} className={n.readAt ? '' : 'unread'}>
              <button type="button" onClick={() => { void read(); setOpen(false); if (n.ticketId) go(`/tickets/${n.ticketId}`); else if (n.body.includes('待办')) go('/'); }}>{n.body}<small>{fmt(n.createdAt)}</small></button>
            </li>))}</ul>
        </div>
      )}
    </div>
  );
}

function Account() {
  const s = useSession();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  return (
    <div className="pop-host">
      <Button kind="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>{s.user.name}</Button>
      {open && (
        <div className="pop">
          <p className="dim">{s.user.roles.map((r) => ROLE[r]).join('、')}</p>
          <Link to="/password" onClick={() => setOpen(false)}>修改密码</Link>
          {(s.settings.apiAccess !== 'off' || s.can.manage) && <Link to="/api-access" onClick={() => setOpen(false)}>API 和 AI 接入</Link>}
          <a href={s.settings.sourceUrl} target="_blank" rel="noreferrer noopener">源代码（AGPL-3.0）</a>
          <Button onClick={async () => { await api('POST', '/logout').catch(() => {}); clearRecent(); qc.clear(); location.assign('/'); }}>退出登录</Button>
        </div>
      )}
    </div>
  );
}
