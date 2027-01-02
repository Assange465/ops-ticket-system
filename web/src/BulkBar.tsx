import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useAction } from './api.ts';
import { Form, PersonSelect, timeOr, useFields, usePeople } from './form.tsx';
import { fmt } from './format.ts';
import { useSession } from './session.tsx';
import type { Pick } from './tickets.tsx';
import { Area, btn, Button, Dialog, Input, Select, toast } from './ui.tsx';

const MAX = 100;
export interface Picked extends Pick { rows: any[] }

/** 记住勾了哪几张。换页或换筛选条件（key 变了）时清空，不在这一页的不算 */
export function usePick(rows: any[], key: string): Picked {
  const [ids, setIds] = useState<Set<number>>(new Set());
  useEffect(() => setIds(new Set()), [key]);
  return {
    rows: rows.filter((r) => ids.has(r.id)),
    has: (id) => ids.has(id),
    set: (list, on) => setIds((old) => { const next = new Set(old); for (const id of list) if (on) next.add(id); else next.delete(id); return next; }),
  };
}

/** 勾选工单后出现在底部。贴在列表后面，不会挡住最后一行 */
export function BulkBar({ pick }: { pick: Picked }) {
  const s = useSession();
  const [dialog, setDialog] = useState<ReactNode>(null);
  const { rows } = pick;
  // 完成后列表会刷新，处理好的工单可能已经不在这一页，窗口仍要留着显示结果
  if (!rows.length) return dialog;
  const open = (D: typeof AssignDialog) => setDialog(<D pick={pick} rows={rows} onClose={() => setDialog(null)} />);
  return (
    <>
      <div className="bulk" role="region" aria-label="批量处理"><b role="status">选了 {rows.length} 张</b>
        {rows.length > MAX ? <span className="err">一次最多 {MAX} 张</span> : <>
          {s.can.schedule && <Button onClick={() => open(VisitsDialog)}>派人或改约</Button>}
          {s.can.edit && <Button onClick={() => open(AssignDialog)}>指定 TAM 或二线</Button>}
          {s.can.stuck && <Button onClick={() => open(StuckManyDialog)}>卡单</Button>}
          <a className={btn()} href={`/api/export?ids=${rows.map((r) => r.id).join(',')}`}>导出</a></>}
        <Button kind="quiet" onClick={() => pick.set(rows.map((r) => r.id), false)}>取消勾选</Button></div>
      {dialog}
    </>
  );
}

type P = { pick: Picked; rows: any[]; onClose: () => void };
type Result = { done: number; failed: { id: number; number: string | null; message: string }[] };

/** 提交以后只留下没成功的勾选，并说明原因 */
function useBulk({ pick, rows, onClose }: P) {
  const a = useAction();
  const [result, setResult] = useState<Result | null>(null);
  const run = async (body: object) => {
    const r: Result | undefined = await a.run('POST', '/tickets/bulk', { ids: rows.map((x) => x.id), ...body });
    if (!r) return;
    const bad = new Set(r.failed.map((f) => f.id));
    pick.set(rows.filter((x) => !bad.has(x.id)).map((x) => x.id), false);
    if (!r.failed.length) { toast(`${r.done} 张都已处理`); onClose(); } else setResult(r);
  };
  return { a, run, result };
}
function Failed({ r, rows, onClose }: { r: Result; rows: any[]; onClose: () => void }) {
  return (
    <div className="stack">
      <div className="note warn" role="alert"><span>{r.done} 张已处理，{r.failed.length} 张没有成功，仍然勾选着。</span></div>
      <ul className="lines">{r.failed.map((f) => <li key={f.id}><div><Link to={`/tickets/${f.id}`} onClick={onClose}>{f.number ?? '这张工单'} {rows.find((x) => x.id === f.id)?.summary}</Link><div><small>{f.message}</small></div></div></li>)}</ul>
      <div className="actions"><Button kind="primary" onClick={onClose}>知道了</Button></div>
    </div>
  );
}

function VisitsDialog(p: P) {
  const { a, run, result } = useBulk(p);
  const { v, bind } = useFields({ engineerId: '', scheduledAt: '', reason: '' });
  const people = usePeople(v.scheduledAt ? v.scheduledAt.slice(0, 10) : undefined);
  const name = people.find((x) => String(x.id) === String(v.engineerId))?.name;
  const planned = p.rows.filter((r) => r.visitStatus === 'planned');
  const swap = name ? planned.filter((r) => r.engineerId && r.engineerId !== Number(v.engineerId)) : [];
  const move = v.scheduledAt ? planned.filter((r) => r.scheduledAt && r.scheduledAt !== timeOr(v.scheduledAt)) : [];
  const again = p.rows.filter((r) => r.visitStatus === 'finished').length;
  return (
    <Dialog title={`给 ${p.rows.length} 张工单派人或改约`} onClose={p.onClose}>
      {result ? <Failed r={result} rows={p.rows} onClose={p.onClose} /> : (
        <Form submit={`确认处理 ${p.rows.length} 张`} busy={a.busy} error={a.error} onSubmit={() => run({ action: 'visit', ...(v.engineerId ? { engineerId: Number(v.engineerId) } : {}), ...(v.scheduledAt ? { scheduledAt: timeOr(v.scheduledAt) } : {}), reason: v.reason })}>
          <p className="dim">不填的保持原样。还没有预约的会新建一次上门，已经约好的直接改。已到场的不会改。</p>
          <div className="form-grid">
            <PersonSelect label="一线工程师" role="l1" people={people} load={!!v.scheduledAt} {...bind('engineerId')} />
            <Input label="上门时间" type="datetime-local" {...bind('scheduledAt')} hint={v.scheduledAt ? '所有勾选的工单都约在这个时间' : undefined} />
          </div>
          <Area label={again ? `原因（有 ${again} 张要再次上门，必须写）` : '原因'} required={again > 0} maxLength={500} rows={2} {...bind('reason')} />
          {swap.length > 0 && <div className="note warn">有 {swap.length} 张已经派给别人，主负责人会换成{name}，两边都会收到通知：{swap.slice(0, 5).map((r) => `${r.number}（${r.engineerName}）`).join('、')}{swap.length > 5 && ' 等'}</div>}
          {move.length > 0 && <div className="note warn">有 {move.length} 张会改时间，驻场和工人要重新确认：{move.slice(0, 5).map((r) => `${r.number}（原来 ${fmt(r.scheduledAt)}）`).join('、')}{move.length > 5 && ' 等'}</div>}
        </Form>)}
    </Dialog>
  );
}

function AssignDialog(p: P) {
  const { a, run, result } = useBulk(p);
  const people = usePeople();
  const { v, bind } = useFields({ tamId: '', l2Id: '' });
  const name = people.find((x) => String(x.id) === String(v.tamId))?.name;
  const swap = name ? p.rows.filter((r) => r.tamName && r.tamName !== name).length : 0;
  return (
    <Dialog title={`给 ${p.rows.length} 张工单指定 TAM 或二线`} onClose={p.onClose}>
      {result ? <Failed r={result} rows={p.rows} onClose={p.onClose} /> : (
        <Form submit={`确认处理 ${p.rows.length} 张`} busy={a.busy} error={a.error} onSubmit={() => run({ action: 'assign', ...(v.tamId ? { tamId: Number(v.tamId) } : {}), ...(v.l2Id ? { l2Id: Number(v.l2Id) } : {}) })}>
          <p className="dim">不选的保持原样。</p>
          <div className="form-grid"><PersonSelect label="跟单 TAM" role="tam" people={people} {...bind('tamId')} /><PersonSelect label="二线支持" role="l2" people={people} {...bind('l2Id')} /></div>
          {swap > 0 && <div className="note warn">有 {swap} 张现在是别的 TAM，会换成{name}。</div>}
        </Form>)}
    </Dialog>
  );
}

function StuckManyDialog(p: P) {
  const { a, run, result } = useBulk(p);
  const s = useSession();
  const people = usePeople();
  const { v, bind } = useFields({ stuck: 'stuck', reason: '', followUpId: s.user.id, nextFollowUpAt: '' });
  const now = p.rows.filter((r) => r.stuck).length;
  return (
    <Dialog title={`给 ${p.rows.length} 张工单标记卡单`} onClose={p.onClose}>
      {result ? <Failed r={result} rows={p.rows} onClose={p.onClose} /> : (
        <Form submit={`确认处理 ${p.rows.length} 张`} busy={a.busy} error={a.error} onSubmit={() => run(v.stuck === 'none' ? { action: 'stuck', stuck: null } : { action: 'stuck', stuck: v.stuck, reason: v.reason, followUpId: Number(v.followUpId), nextFollowUpAt: timeOr(v.nextFollowUpAt) })}>
          <Select label="改成" {...bind('stuck')}><option value="stuck">卡单，等外部处理</option><option value="transferred">转单，转给其他团队</option><option value="none">解除卡单或转单</option></Select>
          {v.stuck !== 'none' && <><Area label="原因" required maxLength={500} {...bind('reason')} />
            <PersonSelect label="负责跟进" required people={people} {...bind('followUpId')} />
            <Input label="下次跟进时间" type="datetime-local" required hint="到时间后会提醒负责人" {...bind('nextFollowUpAt')} />
            {now > 0 && <div className="note warn">有 {now} 张已经标记过，原因和负责人会换成这里填的。</div>}</>}
        </Form>)}
    </Dialog>
  );
}
