import { useState } from 'react';
import { useAction } from '../../api.ts';
import { Form, useFields } from '../../form.tsx';
import { fmt, fmtClock, dayOf, fromInput, toInput } from '../../format.ts';
import { useSession } from '../../session.tsx';
import { Area, Button, Dialog, ErrorNote, Input, Select, toast } from '../../ui.tsx';

export type AccessStatus = 'todo' | 'submitted' | 'approved' | 'rejected' | 'entered' | 'left' | 'cancelled';
/** 页面文字和标签颜色 */
export const ACCESS: Record<AccessStatus, [string, string]> = {
  todo: ['待申请', 'warn'], submitted: ['已提交', 'info'], approved: ['已批准', 'ok'], rejected: ['被拒绝', 'bad'], entered: ['已入室', 'info'], left: ['已离开', 'mute'], cancelled: ['已取消', 'mute'],
};
/** 只有末四位。看不到的人这里是 null */
export type PersonalKey = 'idNo' | 'visa' | 'phone';
export const PERSONAL: Record<PersonalKey, string> = { idNo: '证件号码', visa: '签证', phone: '电话' };
export const PERSONAL_KEYS = Object.keys(PERSONAL) as PersonalKey[];
export type Personal = Record<PersonalKey, string | null>;
export interface AccessPerson { personal: Personal | null; id: number; userId: number | null; name: string; company: string | null; status: AccessStatus; reason: string | null; actualIn: string | null; actualOut: string | null }
export interface AccessRequest {
  id: number; siteId: number; siteName: string; country: string; timezone: string | null; projectId: number | null; projectName: string | null; customerName: string | null;
  reason: string; plannedIn: string; plannedOut: string; note: string | null; version: number; ticketId: number | null; ticketNumber: string | null; people: AccessPerson[]; peopleTotal: number;
}

/** 12-31 09:00 到 13:00。跨天时后面也写日期 */
export function range(r: { plannedIn: string; plannedOut: string }, zone?: string) {
  return `${fmt(r.plannedIn, zone)} 到 ${dayOf(r.plannedIn, zone) === dayOf(r.plannedOut, zone) ? fmtClock(r.plannedOut, zone) : fmt(r.plannedOut, zone)}`;
}
export const StatusTag = ({ value }: { value: AccessStatus }) => <span className={`tag ${ACCESS[value][1]}`}>{ACCESS[value][0]}</span>;
/** 实际时间和原因，按机房当地时间 */
export const personNote = (p: AccessPerson, zone?: string) => [p.actualIn && `${fmt(p.actualIn, zone)} 入室`, p.actualOut && `${fmt(p.actualOut, zone)} 离开`, p.reason && `原因：${p.reason}`].filter(Boolean).join('，');

type Result = { done: number; failed: { id: number; name: string | null; message: string }[] };

/** 本人登记自己的入室和离开。已经批准的点一下就好，没批准的要写原因 */
export function SelfButton({ r }: { r: Pick<AccessRequest, 'people' | 'timezone'> }) {
  const s = useSession();
  const a = useAction();
  const [asking, setAsking] = useState(false);
  const me = r.people.find((p) => p.userId === s.user.id);
  if (!me || !['todo', 'submitted', 'approved', 'entered'].includes(me.status)) return null;
  const run = async (status: AccessStatus) => {
    const x: Result | undefined = await a.run('POST', '/access/status', { people: [{ id: me.id, from: me.status }], status });
    if (x) toast(x.failed[0]?.message ?? '已登记');
  };
  return (
    <>
      {me.status === 'entered' ? <Button busy={a.busy} onClick={() => void run('left')}>我离开了</Button>
        : <Button busy={a.busy} onClick={() => (me.status === 'approved' ? void run('entered') : setAsking(true))}>我入室了</Button>}
      <ErrorNote error={a.error} />
      {asking && <StatusDialog people={[me]} zones={[r.timezone]} only="entered" onClose={() => setAsking(false)} />}
    </>
  );
}

/** 一次改多个人的状态。每个人单独判断，没成功的留着勾选并写明原因 */
export function StatusDialog({ people, zones, only, onDone, onClose }: { people: AccessPerson[]; zones: (string | null)[]; only?: AccessStatus; onDone?: (failed: number[]) => void; onClose: () => void }) {
  const s = useSession();
  const a = useAction();
  const all = [...new Set(zones.map((z) => z || s.settings.timezone))];
  const zone = all.length === 1 ? all[0]! : s.settings.timezone; // 勾了几个时区的机房时按系统时区填
  const { v, bind } = useFields({ status: only ?? '', reason: '', at: toInput(new Date(), zone) });
  const [result, setResult] = useState<Result | null>(null);
  const actual = v.status === 'entered' || v.status === 'left';
  const why = v.status === 'rejected' || v.status === 'cancelled' || (v.status === 'entered' && people.some((p) => !['approved', 'left'].includes(p.status))) || (v.status === 'entered' && people.some((p) => p.status === 'left')) || (['approved', 'todo', 'submitted'].includes(v.status) && people.some((p) => p.status === 'entered'));
  const save = async () => {
    const x: Result | undefined = await a.run('POST', '/access/status', { people: people.map((p) => ({ id: p.id, from: p.status })), status: v.status, reason: v.reason, ...(actual ? { at: fromInput(v.at, zone) } : {}) });
    if (!x) return;
    onDone?.(x.failed.map((f) => f.id));
    if (x.failed.length) setResult(x); else { toast(people.length > 1 ? `${x.done} 个人都已改好` : '已登记'); onClose(); }
  };
  return (
    <Dialog title={only ? '登记入室' : `修改 ${people.length} 个人的状态`} onClose={onClose} dirty={result ? false : undefined}>
      {result ? (
        <div className="stack">
          <div className="note warn" role="alert"><span>{result.done} 个人已改好，{result.failed.length} 个人没有改成{onDone && '，仍然勾选着'}。</span></div>
          <ul className="lines">{result.failed.map((f) => <li key={f.id}><div><b>{f.name ?? people.find((p) => p.id === f.id)?.name}</b><div><small>{f.message}</small></div></div></li>)}</ul>
          <div className="actions"><Button kind="primary" onClick={onClose}>知道了</Button></div>
        </div>
      ) : (
        <Form submit="确认" busy={a.busy} error={a.error} onSubmit={save}>
          {!only && <Select label="改成" required {...bind('status')}><option value="">请选择</option>{(Object.keys(ACCESS) as AccessStatus[]).map((k) => <option key={k} value={k}>{ACCESS[k][0]}</option>)}</Select>}
          {actual && <Input label={v.status === 'entered' ? '实际入室时间' : '实际离开时间'} type="datetime-local" required max={toInput(new Date(), zone)} hint={`按 ${zone} 时区填写`} {...bind('at')} />}
          <Area label={why ? (actual && !people.some((p) => p.status === 'left') ? '原因（有人还没有批准，必须写）' : '原因（必须写）') : '原因'} required={why} rows={2} maxLength={500} {...bind('reason')} />
        </Form>)}
    </Dialog>
  );
}
