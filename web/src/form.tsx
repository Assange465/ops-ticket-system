import { useState, type ReactNode } from 'react';
import { useAction, useApi, type ApiError } from './api.ts';
import { fromInput } from './format.ts';
import { Area, Button, Dialog, ErrorNote, Select } from './ui.tsx';

export type Values = Record<string, any>;
/** 表单状态。bind('name') 直接铺到输入框上。 */
export function useFields(initial: Values) {
  const [v, setV] = useState<Values>(initial);
  const set = (patch: Values) => setV((x) => ({ ...x, ...patch }));
  return {
    v, set,
    bind: (name: string) => ({ name, value: v[name] ?? '', onChange: (e: { target: { value: string } }) => set({ [name]: e.target.value }) }),
    check: (name: string) => ({ name, checked: !!v[name], onChange: (e: { target: { checked: boolean } }) => set({ [name]: e.target.checked }) }),
  };
}
export const idOrNull = (v: unknown) => (v ? Number(v) : null);
export const splitTags = (v: string) => [...new Set(v.split(/[,，、;；\n]/).map((s) => s.trim()).filter(Boolean))];
export const timeOr = (v: string) => (v ? fromInput(v)! : undefined);

export function Form({ onSubmit, children, submit, busy, error, danger, extra }: {
  onSubmit: () => void; children: ReactNode; submit: string; busy?: boolean; error?: ApiError | null; danger?: boolean; extra?: ReactNode;
}) {
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
      {children}
      <ErrorNote error={error} />
      <div className="actions">{extra}<Button type="submit" kind={danger ? 'danger' : 'primary'} busy={busy}>{busy ? '正在保存…' : submit}</Button></div>
    </form>
  );
}

/** 只需要填一段原因的操作：取消、退回、重新打开等 */
export function ReasonDialog({ title, label = '原因', submit, url, field = 'reason', body, done, danger, max = 500, onClose, children }: {
  title: string; label?: string; submit: string; url: string; field?: string; body?: Values; done: string; danger?: boolean; max?: number; onClose: () => void; children?: ReactNode;
}) {
  const a = useAction(done);
  const { v, bind } = useFields({ text: '' });
  return (
    <Dialog title={title} onClose={onClose}>
      <Form submit={submit} danger={danger} busy={a.busy} error={a.error} onSubmit={async () => { if (await a.run('POST', url, { ...body, [field]: v.text })) onClose(); }}>
        {children}
        <Area label={label} required maxLength={max} autoFocus {...bind('text')} />
      </Form>
    </Dialog>
  );
}

export interface Person { id: number; name: string; roles: string[]; region: string | null; openVisits: number; dayVisits: number }
export const usePeople = (date?: string, on = true) => useApi<{ rows: Person[] }>(on ? `/people${date ? `?date=${date}` : ''}` : null, { keep: true }).data?.rows ?? [];
export function PersonSelect({ people, role, load, ...p }: { people: Person[]; role?: string; load?: boolean; label: string; value: any; onChange: any; name?: string; required?: boolean; hint?: string }) {
  const list = people.filter((x) => !role || x.roles.includes(role) || String(x.id) === String(p.value));
  return (
    <Select {...p}>
      <option value="">未指定</option>
      {list.map((x) => <option key={x.id} value={x.id}>{x.name}{x.region ? `（${x.region}）` : ''}{load ? ` 当天 ${x.dayVisits} 单，手上 ${x.openVisits} 单` : ''}</option>)}
    </Select>
  );
}
