// 工作台里一张工单的样子：一组一块浅灰底，里面每张单一张白卡
import type { MouseEvent, ReactNode, Ref } from 'react';
import { Link } from 'react-router';
import { cn, n99 } from './lib/utils.ts';
import { useBatchLinks } from './ticket/batch.ts';
import { FaultIcon, SlaBar } from './visual.tsx';

export const Count = ({ n }: { n: number }) => <span className="min-w-5 rounded-md border bg-background px-tie text-center text-xs leading-4 font-medium text-foreground">{n99(n)}</span>;
export function CardGroup({ title, n, end, children, id }: { title?: string; n?: number; end?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section id={id} aria-label={title} className="rounded-xl bg-column p-cell">
      {title && <div className="flex min-h-8 items-center gap-item px-tie pb-tie"><h2 className="text-sm">{title}</h2>{n !== undefined && <Count n={n} />}{end && <div className="ml-auto flex items-center gap-item">{end}</div>}</div>}
      {children}
    </section>);
}

/** 宽的窗口里点一张，在右边打开；窄的窗口和按住 Ctrl 点，打开工单页。keys：用键盘打开的 */
export type Choose = ((id: number, keys: boolean) => void) | null;
export function useOpen(from: string, ids: number[], choose: Choose, mine?: number[]) {
  const link = useBatchLinks(from, ids, undefined, mine);
  return (id: number) => {
    const l = link(id);
    return { to: l.to, state: l.state, onClick: (e: MouseEvent) => {
      l.onClick();
      if (!choose || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      choose(id, e.detail === 0);
    } };
  };
}
export type Open = ReturnType<typeof useOpen>;

export const titleOf = (t: any) => `${t.summary}，${[t.siteName, t.rack].filter(Boolean).join(' ')}`;
/** 故障，机房和机柜。放不下时先省故障，再省机房，机柜一直看得到；手机上换行，不省 */
export const Title = ({ t }: { t: any }) => <><span className="min-w-14 shrink-[4] truncate max-md:inline max-md:whitespace-normal">{t.summary}</span>{t.siteName && <span className="min-w-10 truncate whitespace-pre max-md:inline max-md:whitespace-normal">，{t.siteName}</span>}{t.rack && <span className="shrink-0 whitespace-pre"> {t.rack}</span>}</>;

/** 整张卡都能点。卡里的按钮要放在 z-10 上面。side 是右上角的剩余时间 */
export function TicketCard({ ref, t, open, on, gone, side, bar = true, tip, children }: { ref?: Ref<HTMLLIElement>; t: any; open: Open; on?: boolean; gone?: boolean; side?: ReactNode; bar?: boolean; tip?: string; children?: ReactNode }) {
  return (
    <li ref={ref} className={cn('relative flex flex-col gap-tie rounded-item border bg-card px-box py-cell press hover:border-rack has-[>div>a:active]:bg-muted', on && 'border-brand hover:border-brand', gone && 'text-muted-foreground')}>
      <div className="flex w-full items-center gap-item max-md:items-start max-md:*:first:mt-tie">
        <FaultIcon t={t} />
        <Link {...open(t.id ?? t.ticketId)} aria-current={on || undefined} title={tip ?? titleOf(t)} className="flex flex-1 leading-6 font-semibold max-md:block text-inherit no-underline outline-none after:absolute after:-inset-px after:rounded-item focus-visible:after:ring-3 focus-visible:after:ring-ring/50">
          <Title t={t} /></Link>
        {gone ? <span className="shrink-0">已处理</span> : side && <span className="w-28 shrink-0 text-right leading-5 max-md:w-32">{side}{bar && <SlaBar t={t} className="mt-tie text-left" />}</span>}
      </div>
      {children}
    </li>
  );
}
