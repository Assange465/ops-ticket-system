import { useRef, type ReactNode } from 'react';
import { useBlocker, type Location } from 'react-router';
import { Button, Dialog } from './ui.tsx';

/** 里面的 fields 有内容时，去别的页面或换一张工单之前先确认。提交成功后请用 replace 跳转，不会被拦；always 时 replace 也拦。 */
export function LeaveGuard({ fields, always, children }: { fields: string[]; always?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const filled = () => fields.some((name) => !!ref.current?.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value.trim());
  // 工作台右边换一张工单时，网页没变，变的是 ticket
  const at = (l: Location) => `${l.pathname} ${new URLSearchParams(l.search).get('ticket') ?? ''}`;
  const b = useBlocker(({ currentLocation, nextLocation, historyAction }) =>
    (always || historyAction !== 'REPLACE') && at(currentLocation) !== at(nextLocation) && filled());
  return (
    <div ref={ref} className="contents">
      {children}
      {b.state === 'blocked' && (
        <Dialog title="填写的内容还没有保存" onClose={() => b.reset()} dirty={false}>
          <div className="stack"><p>离开这一页，已经填写的内容会丢失。</p>
            <div className="actions"><Button kind="danger" onClick={() => b.proceed()}>放弃内容并离开</Button><Button kind="primary" autoFocus onClick={() => b.reset()}>继续填写</Button></div></div>
        </Dialog>)}
    </div>
  );
}
