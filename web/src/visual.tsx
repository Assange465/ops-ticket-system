// 图形：故障图标、头像、SLA 进度条、机柜图、数字卡。画的都是系统里已有的数据，旁边都有字
import { CableIcon, CircuitBoardIcon, CpuIcon, EthernetPortIcon, FanIcon, GpuIcon, HardDriveIcon, MemoryStickIcon, PlugZapIcon, PowerIcon, ServerIcon, ThermometerIcon, WrenchIcon, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from './components/ui/badge.tsx';
import { addDays, fmt, SLA, span, today, urgency } from './format.ts';
import { cn, n99 } from './lib/utils.ts';
import { rangeOf } from './rack.ts';

const ICON: [RegExp, LucideIcon][] = [
  [/温度|过热/, ThermometerIcon], [/GPU|显卡/i, GpuIcon], [/背板/, ServerIcon], [/硬盘|SSD|HDD|NVMe/i, HardDriveIcon], [/电源|供电/, PlugZapIcon], [/风扇/, FanIcon], [/内存/, MemoryStickIcon],
  [/网卡|网口|网络/, EthernetPortIcon], [/光模块|光纤|线缆/, CableIcon], [/主板/, CircuitBoardIcon], [/开不了机|不开机|无法开机/, PowerIcon], [/固件|CPU/i, CpuIcon],
];
/** 故障图标，照故障名里的字认，认不出来用扳手。big 是工单标题旁边那个 */
export function FaultIcon({ t, big }: { t: { faultTypes?: string[] | null; summary?: string | null }; big?: boolean }) {
  const find = (text: string) => ICON.find(([re]) => re.test(text))?.[1];
  const I = find((t.faultTypes ?? []).join(' ')) ?? find(t.summary ?? '') ?? WrenchIcon;
  return big ? <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-segment"><I className="size-5" strokeWidth={1.75} /></span>
    : <I aria-hidden className="size-4.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />;
}

const TINT = ['bg-[light-dark(#e4e7ee,#3a3f4c)]', 'bg-[light-dark(#dfe8e8,#344343)]', 'bg-[light-dark(#ebe5ee,#443a4a)]', 'bg-[light-dark(#e7ebdf,#3d4433)]', 'bg-[light-dark(#eee8dd,#4a4232)]'];
/** 头像：名字最后一个字。底色只用来分人，没有别的意思 */
export const Avatar = ({ name, id, big, className }: { name: string; id: number; big?: boolean; className?: string }) => (
  <span aria-hidden data-n={[...name].at(-1)} className={cn('inline-flex shrink-0 items-center justify-center rounded-full align-middle font-semibold text-foreground before:content-[attr(data-n)]', TINT[id % TINT.length], big ? 'size-8 text-sm' : 'size-6 text-xs', className)} />);
export const Who = ({ name, id, children }: { name: string; id: number; children?: ReactNode }) => <span className="whitespace-nowrap"><Avatar name={name} id={id} className="mr-item" />{name}{children}</span>;

const LIVE = ['on_track', 'at_risk', 'overdue'];
type Timed = { slaState: string; slaDueAt: string | null; reportedAt?: string };
/** 剩余时间：平时数字加黑，3 小时内到期浅红，超时实心红。停表以后写结果 */
export function Left({ at, over = '超时', big }: { at: string; over?: string; big?: boolean }) {
  const u = urgency(at), left = Date.parse(at) - Date.now();
  return u ? <Badge variant={u} className={big ? 'text-sm leading-6' : undefined}>{left < 0 ? over : '还剩'} {span(left)}</Badge>
    : <span className="whitespace-nowrap text-muted-foreground">还剩 <b className="text-foreground">{span(left)}</b></span>;
}
export const SlaLeft = ({ t, big }: { t: Timed; big?: boolean }) => (t.slaDueAt && LIVE.includes(t.slaState)
  ? <span title={`SLA 截止 ${fmt(t.slaDueAt)}`}>{big && !urgency(t.slaDueAt) && 'SLA '}<Left at={t.slaDueAt} big={big} /></span>
  : <span className="whitespace-nowrap text-muted-foreground">{t.slaState === 'none' ? '没有时限' : `SLA ${SLA[t.slaState] ?? ''}`}</span>);
/** 从报障到截止是一整条，填上的是还剩的。平时灰，3 小时内到期浅红，超时整条实心红 */
export function SlaBar({ t, big, className }: { t: Timed; big?: boolean; className?: string }) {
  if (!t.slaDueAt || !t.reportedAt || !LIVE.includes(t.slaState)) return null;
  const u = urgency(t.slaDueAt), due = Date.parse(t.slaDueAt), h = big ? 'h-3' : 'h-1';
  const left = u === 'late' ? 1 : Math.max(0.03, Math.min(1, (due - Date.now()) / Math.max(1, due - Date.parse(t.reportedAt))));
  return <span aria-hidden className={cn('block overflow-hidden rounded-sm bg-segment', h, className)}><span style={{ width: `${Math.round(left * 100)}%` }} className={cn('block rounded-sm', h, u === 'late' ? 'bg-late' : u === 'soon' ? 'bg-destructive-soft' : big ? 'bg-foreground' : 'bg-rack')} /></span>;
}

const UNIT = 5, ALL = 42;
/** 按 42U 画。橙色是这台，灰色是同一个机柜里登记过的别的设备。U 位认不出来就不画 */
export function Rack({ rack, u, others = [] }: { rack: string | null; u: string | null; others?: { model: string | null; uPosition: string | null }[] }) {
  const r = rangeOf(u);
  if (!r) return null;
  const near = others.flatMap((x) => { const at = rangeOf(x.uPosition); return at ? [{ x, at }] : []; });
  const at = ([a, b]: readonly [number, number]) => ({ bottom: (a - 1) * UNIT, height: (b - a + 1) * UNIT - 1 });
  const say = (x: readonly [number, number]) => (x[0] === x[1] ? `${x[0]}U` : `${x[0]} 到 ${x[1]}U`);
  return (
    <figure className="flex w-28 shrink-0 flex-col items-center gap-tie" aria-label={`机柜 ${rack ?? ''}，这台在 ${say(r)}${near.length ? `，同一个机柜里还有 ${near.map((n) => `${n.x.model ?? '设备'} ${say(n.at)}`).join('、')}` : ''}`}>
      <div className="flex gap-tie" aria-hidden>
        <div className="relative w-5 text-right text-[10px] leading-none text-muted-foreground" style={{ height: ALL * UNIT }}>{[42, 30, 20, 10, 1].map((n) => <span key={n} className="absolute right-0" style={{ bottom: (n - 1) * UNIT - 2 }}>{n}</span>)}</div>
        <div className="rounded-sm border-2 border-foreground bg-background p-tie"><div className="relative w-14" style={{ height: ALL * UNIT, backgroundImage: `repeating-linear-gradient(to top, transparent 0 ${UNIT * 2 - 1}px, var(--border) ${UNIT * 2 - 1}px ${UNIT * 2}px)` }}>
          {near.map((n, i) => <span key={i} title={`${n.x.model ?? '设备'} ${say(n.at)}`} className="absolute inset-x-0 rounded-[2px] bg-rack" style={at(n.at)} />)}
          <span className="absolute inset-x-0 rounded-[2px] bg-brand" style={at(r)} /></div></div>
      </div>
      <figcaption className="text-xs leading-5 text-muted-foreground"><span className="flex items-center gap-tie"><span aria-hidden className="size-2 shrink-0 rounded-[2px] bg-brand" />这台</span>{near.length > 0 && <span className="flex items-center gap-tie"><span aria-hidden className="size-2 shrink-0 rounded-[2px] bg-rack" />别的设备</span>}</figcaption>
    </figure>
  );
}

/** 最近 7 天每天的数量：细柱，上面写数，下面写日期，今天是橙色 */
export function Days({ days, per }: { days: number[]; per: string }) {
  const top = Math.max(1, ...days), last = days.length - 1;
  return <><span className="sr-only">{per}，从早到晚：{days.join('、')}</span><span aria-hidden className="grid grid-cols-7">{days.map((n, i) => (
    <span key={i} className={cn('flex h-16 flex-col items-center justify-end text-xs leading-4', i === last ? 'font-semibold' : 'text-muted-foreground')}>{n}<span style={{ height: n ? Math.max(4, Math.round((n / top) * 32)) : 2 }} className={cn('block w-2 rounded-[2px]', i === last ? 'bg-brand' : n ? 'bg-rack' : 'bg-border')} />
      <span className="whitespace-nowrap">{i === last ? '今天' : Number(addDays(today(), i - last).slice(8))}</span></span>))}</span></>;
}
/** 一部分占全部：一条粗的分成几段，下面写每段是什么、几张 */
export function Split({ parts }: { parts: [label: string, n: number, color: string][] }) {
  const list = parts.filter(([, n]) => n > 0);
  return <span className="block"><span aria-hidden className="flex h-4 overflow-hidden rounded-sm">{list.map(([k, n, c]) => <span key={k} style={{ flexGrow: n, flexBasis: 0 }} className={cn('h-4 min-w-2 border-r-2 border-card last:border-0', c)} />)}</span>
    <span className="mt-item flex flex-wrap gap-x-field text-xs leading-4 text-muted-foreground">{list.map(([k, n, c]) => <span key={k} className="flex items-center gap-tie whitespace-nowrap"><span aria-hidden className={cn('size-2 shrink-0 rounded-[2px]', c)} />{k} <b className="text-foreground">{n}</b></span>)}</span></span>;
}

export interface Stat { k: string; label: string; icon: LucideIcon; tone: string; n: number | undefined; note?: string; side?: string; chart?: ReactNode; on?: boolean; go: () => void }
/** 数字卡：一张只说一件事。点一下，下面的清单只留这几张 */
export function Stats({ list }: { list: Stat[] }) {
  return <div className="grid grid-cols-3 gap-field max-md:gap-item">{list.map((x) => (
    <button key={x.k} type="button" aria-pressed={!!x.on} onClick={x.go} className={cn('block rounded-2xl border bg-card p-box text-left outline-none press hover:border-rack active:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 max-md:p-cell', x.on && 'border-brand hover:border-brand')}>
      <span className="flex items-center gap-item leading-6 whitespace-nowrap"><x.icon aria-hidden className={cn('size-4 shrink-0 max-md:hidden', x.tone)} strokeWidth={2} /><span className="shrink-0 font-semibold max-md:font-normal max-md:text-muted-foreground">{x.label}</span><span className="truncate text-xs text-muted-foreground max-md:hidden">{x.note}</span>{x.side && <span className="ml-auto text-xs text-muted-foreground max-xl:hidden">{x.side}</span>}</span>
      <span className="flex items-end gap-field md:mt-tie md:h-16"><span className="min-w-12 shrink-0 text-stat font-semibold max-md:text-big">{x.n === undefined ? '…' : n99(x.n)}</span>{x.chart && <span className="block flex-1 max-md:hidden">{x.chart}</span>}</span>
    </button>))}</div>;
}
