import { Button, Input, Select } from './ui.tsx';

export interface PartRow { key: number; name: string; pn: string; qty: number | string; deliverTo: string }
export const partRow = (p: Partial<PartRow> = {}): PartRow => ({ name: '', pn: '', qty: 1, deliverTo: 'warehouse', ...p, key: Math.random() });
/** 接口要的写法，没有名称的不算 */
export const partsBody = (rows: PartRow[]) => rows.filter((p) => p.name.trim()).map(({ name, pn, qty, deliverTo }) => ({ name, pn, qty: Number(qty), deliverTo }));

/** 建单页和模板里要申请的备件 */
export function PartRows({ rows, onChange }: { rows: PartRow[]; onChange: (rows: PartRow[]) => void }) {
  const put = (i: number, patch: Partial<PartRow>) => onChange(rows.map((p, n) => (n === i ? { ...p, ...patch } : p)));
  return rows.map((p, i) => (
    <div className="form-grid part" key={p.key}>
      <Input label="备件名称" required maxLength={100} value={p.name} onChange={(e) => put(i, { name: e.target.value })} />
      <Input label="PN" maxLength={100} value={p.pn} onChange={(e) => put(i, { pn: e.target.value })} />
      <Input label="数量" type="number" min={1} max={999} required value={p.qty} onChange={(e) => put(i, { qty: e.target.value })} />
      <Select label="送到" value={p.deliverTo} onChange={(e) => put(i, { deliverTo: e.target.value })}><option value="warehouse">备件仓</option><option value="site">直接送机房</option></Select>
      <Button kind="quiet" onClick={() => onChange(rows.filter((_, n) => n !== i))}>移除这项</Button>
    </div>));
}
