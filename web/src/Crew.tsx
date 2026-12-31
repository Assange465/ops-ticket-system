// 一次上门的人和工时：派人窗口里选人，离场和更正时填工时，工单页上列出来
import { useEffect, useState } from 'react';
import { api, useAction, useApi } from './api.ts';
import { DAY, hours, num, type CrewMember } from './crewData.ts';
import { Form, useFields } from './form.tsx';
import { dayOf, fmt, fmtClock } from './format.ts';
import { PersonPicker, type RosterPerson } from './PersonPicker.tsx';
import { Area, Button, Dialog, Input, Select } from './ui.tsx';

export interface Mate { userId: number; name: string; role: 'engineer' | 'support' }

// ---------- 派人 ----------

export interface CrewDraft { leadId: string; supportId: string; mates: Mate[] }
export function draftOf(visit: any, l2Id?: number | null): CrewDraft {
  if (!visit) return { leadId: '', supportId: l2Id ? String(l2Id) : '', mates: [] };
  const mates = (visit.crew as CrewMember[]).filter((c) => c.userId !== visit.engineerId && c.userId !== visit.supportId);
  return { leadId: String(visit.engineerId ?? ''), supportId: String(visit.supportId ?? ''), mates: mates.map(({ userId, name, role }) => ({ userId, name, role: role === 'support' ? 'support' : 'engineer' })) };
}
/** 第一位现场支持放在其他支持的前面，和原来的顺序一致 */
export const crewBody = (d: CrewDraft) => [
  ...(d.leadId ? [{ userId: Number(d.leadId), role: 'lead' }] : []), ...d.mates.filter((m) => m.role === 'engineer').map((m) => ({ userId: m.userId, role: 'engineer' })),
  ...(d.supportId ? [{ userId: Number(d.supportId), role: 'support' }] : []), ...d.mates.filter((m) => m.role === 'support').map((m) => ({ userId: m.userId, role: 'support' })),
];

const info = (p: RosterPerson | undefined, roster: boolean) => p && [roster && p.statusLabel, `当天 ${p.dayVisits} 单，手上 ${p.openVisits} 单`].filter(Boolean).join('，');

export function CrewFields({ value: d, onChange, at }: { value: CrewDraft; onChange: (d: CrewDraft) => void; at?: string }) {
  const people = useApi<{ rows: RosterPerson[] }>(at ? `/roster/people?at=${encodeURIComponent(at)}` : '/roster/people', { keep: true }).data?.rows ?? [];
  const roster = people.some((p) => p.status !== 'unscheduled');
  const [adding, setAdding] = useState(false);
  const taken = [d.leadId, d.supportId, ...d.mates.map((m) => m.userId)].filter(Boolean).map(Number);
  const nameOf = (id: string) => people.find((p) => String(p.id) === id)?.name ?? '工程师';
  const setMate = (id: number, patch: Partial<Mate>) => onChange({ ...d, mates: d.mates.map((m) => (m.userId === id ? { ...m, ...patch } : m)) });
  /** 清空主负责人时，由下一位工程师接上 */
  const setLead = (leadId: string) => {
    const next = leadId ? undefined : d.mates.find((m) => m.role === 'engineer');
    onChange(next ? { ...d, leadId: String(next.userId), mates: d.mates.filter((m) => m !== next) } : { ...d, leadId });
  };
  const promote = (m: Mate) => onChange({ ...d, leadId: String(m.userId),
    mates: d.leadId ? d.mates.map((x) => (x === m ? { userId: Number(d.leadId), name: nameOf(d.leadId), role: 'engineer' } : x)) : d.mates.filter((x) => x !== m) });
  return (
    <>
      <div className="grid">
        <PersonPicker label={d.mates.some((m) => m.role === 'engineer') ? '主负责人' : '一线工程师'} role="l1" at={at} value={d.leadId} onChange={setLead} excludeIds={taken} />
        <PersonPicker label="现场支持" at={at} value={d.supportId} onChange={(supportId) => onChange({ ...d, supportId })} excludeIds={taken} />
      </div>
      {d.mates.length > 0 && <ul className="lines crew" aria-label="同行的人">{d.mates.map((m) => (
        <li key={m.userId}><div><b>{m.name}</b><div><small>{info(people.find((p) => p.id === m.userId), roster)}</small></div></div>
          <div className="row"><Select label={`${m.name}的分工`} value={m.role} onChange={(e) => setMate(m.userId, { role: e.target.value as Mate['role'] })}><option value="engineer">工程师</option><option value="support">现场支持</option></Select>
            {m.role === 'engineer' && <Button onClick={() => promote(m)}>设为主负责人</Button>}
            <Button kind="quiet" aria-label={`移除${m.name}`} onClick={() => onChange({ ...d, mates: d.mates.filter((x) => x !== m) })}>移除</Button></div></li>))}</ul>}
      {adding ? <PersonPicker label="同行的人" at={at} value="" allowEmpty={false} excludeIds={taken} hint="选中后加到名单里，可以接着加下一位"
        onChange={(id, p) => { if (!p) return; if (p.roles.includes('l1') && !d.leadId) onChange({ ...d, leadId: id }); else onChange({ ...d, mates: [...d.mates, { userId: p.id, name: p.name, role: p.roles.includes('l1') ? 'engineer' : 'support' }] }); }} />
        : <div><Button onClick={() => setAdding(true)}>再加一个人</Button></div>}
    </>
  );
}

// ---------- 预计工时 ----------

export interface Plan { amount: string; unit: 'hour' | 'day' }
export const planOf = (minutes: number | null | undefined): Plan =>
  !minutes ? { amount: '', unit: 'hour' } : minutes > DAY && minutes % DAY === 0 ? { amount: String(minutes / DAY), unit: 'day' } : { amount: num(minutes / 60), unit: 'hour' };
export const planMinutes = (p: Plan) => (Number(p.amount) > 0 ? Math.round(Number(p.amount) * (p.unit === 'day' ? DAY : 60)) : null);

export function PlanFields({ value: p, onChange, at }: { value: Plan; onChange: (p: Plan) => void; at?: string }) {
  const minutes = planMinutes(p);
  const end = at && minutes ? new Date(Date.parse(at) + minutes * 60_000) : null;
  const hint = [p.unit === 'day' && '1 天按 8 小时算', end && `预计 ${dayOf(end) === dayOf(at!) ? fmtClock(end.toISOString()) : fmt(end)} 结束`].filter(Boolean).join('，') || '不知道可以不填。跨天的上门会显示在每一天的日程里';
  return (
    <div className="plan-time"><Input label="预计工时" type="number" min={0} max={p.unit === 'day' ? 90 : 720} step="any" value={p.amount} hint={hint} onChange={(e) => onChange({ ...p, amount: e.target.value })} />
      <Select label="单位" value={p.unit} onChange={(e) => onChange({ ...p, unit: e.target.value as Plan['unit'] })}><option value="hour">小时</option><option value="day">天</option></Select></div>
  );
}

/** 同一个人这段时间还有别的上门时提醒，不影响保存 */
export function Clashes({ userIds, at, minutes, visitId }: { userIds: number[]; at?: string; minutes: number | null; visitId?: number }) {
  const [rows, setRows] = useState<any[]>([]);
  const key = at && userIds.length ? JSON.stringify({ userIds, at, minutes, visitId: visitId ?? null }) : '';
  useEffect(() => {
    if (!key) { setRows([]); return; }
    let live = true;
    const t = setTimeout(() => { api<{ rows: any[] }>('POST', '/visits/clashes', JSON.parse(key)).then((r) => { if (live) setRows(r.rows); }, () => { /* 查不到就不提醒，不影响派人 */ }); }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [key]);
  if (!rows.length) return null;
  return (
    <div className="note warn" role="status"><div>时间有重叠，仍然可以保存：
      <ul className="plain">{rows.map((r) => <li key={`${r.userId}-${r.ticketId}`}>{r.name}：{r.number}，{r.status === 'in_progress' ? `${fmt(r.startsAt)} 到场，还没离场` : `${fmt(r.scheduledAt)} 上门`}</li>)}</ul></div></div>
  );
}

// ---------- 实际工时 ----------

const toMinutes = (h: string) => Math.round(Number(h) * 60);
/** 只交填了的 */
export const hoursBody = (v: Record<string, string>) => Object.entries(v).filter(([, h]) => h !== '').map(([id, h]) => ({ userId: Number(id), minutes: toMinutes(h) }));

/** 每人一格，不填的按到场到离场算 */
export function HoursFields({ visit, value, onChange, leftAt }: { visit: any; value: Record<string, string>; onChange: (v: Record<string, string>) => void; leftAt?: string }) {
  const crew = visit.crew as CrewMember[];
  const all = visit.arrivedAt ? Math.min(72 * 60, Math.max(0, (Date.parse(leftAt || visit.leftAt || new Date().toISOString()) - Date.parse(visit.arrivedAt)) / 60_000)) : 0;
  return (
    <div className="grid">{crew.map((c) => {
      const auto = c.minutes ?? (c.role === 'support' ? null : all);
      return <Input key={c.userId} label={`${c.name}（小时）`} type="number" min={0} max={72} step="any" value={value[c.userId] ?? ''} placeholder={auto === null ? '' : num(auto / 60)}
        hint={auto === null ? '现场支持，没有到现场就不填' : c.minutes !== null ? `不填保持 ${hours(c.minutes)}` : '不填按到场到离场的时间算'} onChange={(e) => onChange({ ...value, [c.userId]: e.target.value })} />;
    })}</div>
  );
}

/** 离场以后由 TAM 更正，原来的留在修改记录里 */
export function HoursDialog({ t, visit, onClose }: { t: any; visit: any; onClose: () => void }) {
  const a = useAction('工时已更正');
  const { v, set, bind } = useFields({ hours: {}, reason: '' });
  const crew = hoursBody(v.hours);
  return (
    <Dialog title={`更正第 ${visit.seq} 次上门的工时`} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={async () => { if (!crew.length) onClose(); else if (await a.run('POST', `/tickets/${t.id}/visits/${visit.id}/hours`, { crew, reason: v.reason })) onClose(); }}>
        <HoursFields visit={visit} value={v.hours} onChange={(x) => set({ hours: x })} />
        <Area label="更正原因" required maxLength={500} {...bind('reason')} />
      </Form>
    </Dialog>
  );
}

/** 工单页上的一个人：姓名、电话、工时 */
export const Member = ({ c, role }: { c: CrewMember; role?: boolean }) => (
  <span className="member">{c.name}{role && c.role === 'lead' && '（主负责人）'}{c.phone && <> <a href={`tel:${c.phone}`}>{c.phone}</a></>}{c.minutes !== null && <small> {hours(c.minutes)}</small>}</span>
);
