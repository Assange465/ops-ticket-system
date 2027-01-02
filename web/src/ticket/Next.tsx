import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { useAction } from '../api.ts';
import { ReviewDialog, VisitDialog } from '../dialogs.tsx';
import { groupBy, since } from '../format.ts';
import { cn } from '../lib/utils.ts';
import { Gallery } from '../Photos.tsx';
import { useSession } from '../session.tsx';
import { itemButtons, remote, type Kit, type Send, type Undo } from '../todo/buttons.tsx';
import { Button, ErrorNote } from '../ui.tsx';
import { NextOne, useStepDone, type Nav } from './Batch.tsx';
import { markDone } from './batch.ts';
import { Missing, stepText, useStep } from './field.tsx';
import type { NextItem, Plan } from './tasks.ts';

type P = { t: any; plan: Plan; open: (d: ReactNode) => void; close: () => void };
/** 备件很多时先列这几项，其余的在下面的备件里处理 */
const SHOW = 3;
export const shownItems = (p: Plan) => p.todo.slice(0, SHOW);

/** 刚开始等的不写 0 分钟，正文已经写了等多久的不重复 */
const waited = (v: string, text = '') => { const x = since(v); return x === '0 分钟' || /等了/.test(text) ? '' : `，已 ${x}`; };
const jump = (id: string) => { const el = document.getElementById(id); el?.scrollIntoView({ block: 'start' }); el?.focus({ preventScroll: true }); };

/** 现在看的这个人该做什么、点哪里；轮不到自己时，写明在等谁、等了多久 */
export function Next({ t, plan, open, close, nav }: P & { nav: Nav }) {
  const s = useSession();
  const a = useAction();
  const loc = useLocation();
  const box = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState('');
  const [mark, setMark] = useState<{ text: string; undo?: Undo } | null>(null);
  const field = useStep(t, plan.field?.visit, open, close);
  const done = useStepDone(t, nav.batch?.kinds);
  // 从上一张过来时，焦点放在这里，按 Tab 就到按钮。不直接放在按钮上，免得没看就点了
  useEffect(() => { if ((loc.state as any)?.step) box.current?.focus({ preventScroll: true }); }, []);
  // 办完一步，刚才点的按钮没有了，焦点会掉回页面最上面。放回这里，只用键盘也能接着做；人已经在别处操作时不抢
  const seenVersion = useRef(t.version);
  useEffect(() => {
    if (seenVersion.current === t.version) return;
    seenVersion.current = t.version;
    const timer = setTimeout(() => { const at = document.activeElement; if ((!at || at === document.body) && !document.querySelector('dialog[open]')) box.current?.focus({ preventScroll: true }); }, 100);
    return () => clearTimeout(timer);
  }, [t.version]);

  const send = async (id: string, text: string, [method, url, body]: Send, undo?: Undo) => {
    setBusy(id); setMark(null);
    const r = await a.run(method, url, body);
    if (r) setMark({ text: r.names ? `已提醒 ${r.names.join('、')}` : text, undo });
    setBusy('');
  };
  const back = mark?.undo && (async () => {
    setBusy('undo');
    try { if (await a.run(...(await mark.undo!()))) { setMark(null); if (nav.batch) markDone(nav.batch, t.id, false); } } finally { setBusy(''); }
  });
  const B: Kit['B'] = (id, label, onClick, primary) => <Button key={id} kind={primary ? 'primary' : 'plain'} busy={busy === id} disabled={!!busy} onClick={onClick}>{label}</Button>;
  /** 主按钮只有一个：第一件能做的事 */
  const kit = (first: boolean): Kit => ({
    t, userId: s.user.id, phone: t.visits.filter((v: any) => v.status !== 'cancelled').at(-1)?.engineerPhone,
    B: (id, label, onClick, primary) => B(id, label, onClick, primary && first),
    act: (id, _key, text, req, undo) => void send(id, text, req, undo),
    show: (_id, _item, make) => { setMark(null); open(make(t, close)); },
  });
  // 几件事都能改约时，只留一个
  const seen = new Set<string>();
  const once = (n: any) => { const label = n && String(n.props.children); return !!n && (!['改约', '打电话'].includes(label) || (!seen.has(label) && !!seen.add(label))); };
  const actions = (i: NextItem, first: boolean): ReactNode => {
    if (i.kind === 'checklist') return B(i.key, '去做清单', () => jump('visit'), first);
    if (i.kind === 'vendor_analysis') return B(i.key, '去登记回复', () => jump('analysis')); // 主按钮在“厂商分析”里
    if (i.kind === 'rework') return B(i.key, '去看这次上门', () => jump('visit'), first);
    return itemButtons(i, kit(first))?.filter(once);
  };

  const [head, ...rest] = shownItems(plan);
  const more = plan.todo.length - SHOW;
  const live = !t.closedAt && !t.cancelledAt;
  const wait = plan.others[0];
  const active = t.visits.some((v: any) => ['planned', 'in_progress'].includes(v.status));
  const has = (kind: string) => [...plan.todo, ...plan.later].some((i) => i.kind === kind);
  const extra = [
    // 备件没到时也可以先约时间
    t.allowed.schedule && t.status === 'waiting_parts' && !active && B('early', '先约时间', () => open(<VisitDialog t={t} onClose={close} />)),
    t.allowed.resolveRemote && !['in_progress', 'pending_review', 'rework'].includes(t.status) && !has('dispatch') && remote(kit(false), 'remote'),
    t.next.nudge && !head && !plan.field && B('nudge', '催一下', () => void send('nudge', '已提醒', ['POST', `/tickets/${t.id}/nudge`])),
  ].filter(Boolean);
  if (!live && !head && !done) return null;
  const moving = !!done && !!nav.batch; // 主按钮是“打开下一张”
  const mine = !!plan.field || !!head?.mine;
  const from = plan.field ? (plan.field.visit.reviewedAt && plan.field.step === 'rework' ? plan.field.visit.reviewedAt : plan.field.step === 'finish' ? plan.field.visit.arrivedAt : null) : (head ?? wait)?.since ?? t.statusSince;
  const who = mine ? '等你处理' : head ? `等${head.who}处理` : wait ? `等${wait.who}处理` : '';
  const row = (i: NextItem, first: boolean) => <div key={i.key} className="flex flex-wrap items-center justify-between gap-x-field gap-y-item border-t pt-cell"><span className="min-w-56 flex-1">{!i.mine && <small>{i.who}：</small>}{i.text}</span><div className="flex flex-wrap gap-item">{actions(i, first)}</div></div>;
  const quiet = !plan.field && !head; // 轮不到自己：浅灰底，不抢眼
  return (
    <section ref={box} id="step" tabIndex={-1} className={cn('flex flex-col gap-cell rounded-xl p-box outline-none focus-visible:ring-3 focus-visible:ring-ring/50', quiet ? 'bg-column' : 'border bg-card')} aria-label={quiet ? '现在在等' : '现在要做'}>
      {moving ? <NextOne key={done} t={t} nav={nav} done={done} undo={back && { busy: busy === 'undo', run: back }} />
        : mark && <div className="flex flex-wrap items-center justify-between gap-item rounded-lg bg-success-muted px-box py-cell"><p role="status">✓ {mark.text}</p>{back && <Button kind="quiet" busy={busy === 'undo'} onClick={back}>撤销</Button>}</div>}
      <ErrorNote error={field.error ?? a.error} />
      {plan.field ? (
        <div className="flex flex-col gap-cell">
          <Say small={`等你处理${from ? waited(from) : ''}`}>{stepText(t, plan.field.visit, plan.field.step)}</Say>
          <Missing t={t} items={field.missing} />
          <div className="flex flex-wrap items-start gap-item">{field.main}{field.side}</div>
        </div>
      ) : !live && !head ? null : head?.kind === 'review' ? <Review t={t} i={head} open={open} close={close} plain={moving} /> : (
        <div className="flex flex-wrap items-center justify-between gap-x-field gap-y-cell">
          <Say small={who ? `${who}${waited(from, (head ?? wait)?.text)}` : `这个状态已经 ${since(t.statusSince)}`}>{head?.text ?? wait?.text ?? t.next.quiet}</Say>
          <div className="flex flex-wrap gap-item empty:hidden">{!head && extra}{head && <>{extra}{actions(head, !moving)}</>}</div>
        </div>)}
      {plan.field && head && row(head, false)}
      {rest.map((i) => (i.kind === 'review' ? <Review key={i.key} t={t} i={i} open={open} close={close} plain /> : row(i, false)))}
      {more > 0 && <small>还有 {more} 件，在下面处理。</small>}
      {[...groupBy(head || plan.field ? plan.others : plan.others.slice(1), (i) => i.who ?? '')].map(([name, list]) => (
        <small key={name}>同时在等{name}：{list.slice(0, 2).map((i) => i.text).join('；')}{list.length > 2 && ` 等 ${list.length} 件`}</small>))}
      {plan.later.length > 0 && <><small>下面的事不用现在做：</small>{plan.later.map((i) => row(i, false))}</>}
      {plan.field && extra.length > 0 && <div className="flex flex-wrap gap-item">{extra}</div>}
    </section>
  );
}
/** 第一行小字写轮到谁、等了多久，第二行写要做什么 */
const Say = ({ small, children }: { small: string; children: ReactNode }) => <div className="min-w-56 flex-1"><small>{small}</small><p className="pre text-base leading-6 font-semibold">{children}</p></div>;

/** 审核：结果、处理过程、照片和检查项放在一起，看完直接点 */
function Review({ t, i, open, close, plain }: { t: any; i: NextItem; open: P['open']; close: () => void; plain?: boolean }) {
  const a = useAction('已通过');
  const v = t.visits.find((x: any) => x.id === i.visitId);
  const failed = v.checks.filter((c: any) => !c.ok);
  const photos = t.attachments.filter((x: any) => x.visitId === v.id);
  const used = v.id === t.visits.filter((x: any) => x.status !== 'cancelled').at(-1)?.id ? t.parts.filter((p: any) => p.status === 'used') : [];
  const pass = () => (failed.length ? open(<ReviewDialog t={t} visit={v} approve onClose={close} />) : void a.run('POST', `/tickets/${t.id}/visits/${v.id}/review`, { approve: true, note: '' }));
  return (
    <div className="flex flex-col gap-cell">
      <Say small={`${i.mine ? '等你处理' : `等${i.who}处理`}${waited(i.since)}`}>{i.text}：{v.result === 'fixed' ? '已修好' : '需要再次上门'}</Say>
      <ul className="checks">{v.checks.map((c: any) => <li key={c.label} className={c.ok ? 'ok' : 'bad'}>{c.ok ? '✓' : '✕'} {c.label}{!c.ok && '：缺'}</li>)}</ul>
      <dl>
        <dt>查到</dt><dd className="pre">{v.findings || '未填写'}</dd>
        {v.actionTaken && <><dt>做了</dt><dd className="pre">{v.actionTaken}</dd></>}{v.nextPlan && <><dt>下一步</dt><dd className="pre">{v.nextPlan}</dd></>}
        {v.checklistNote && <><dt>清单没做完</dt><dd className="pre">{v.checklistNote}</dd></>}
        {used.length > 0 && <><dt>更换</dt><dd>{used.map((p: any) => <div key={p.id}>{p.name}，新件 <span className="mono">{p.sn ?? '没填'}</span>，坏件 <span className="mono">{p.badSn ?? '没填'}</span></div>)}</dd></>}
      </dl>
      {photos.length > 0 ? <Gallery items={photos} /> : <p className="dim">没有照片。</p>}
      <ErrorNote error={a.error} />
      <div className="flex flex-wrap gap-item"><Button kind={plain ? 'plain' : 'primary'} busy={a.busy} onClick={pass}>通过</Button><Button kind="danger" disabled={a.busy} onClick={() => open(<ReviewDialog t={t} visit={v} approve={false} onClose={close} />)}>退回补充</Button></div>
    </div>
  );
}
