import { useState, type ReactNode } from 'react';
import { useAction, useApi, type ApiError } from './api.ts';
import { fromInput } from './format.ts';
import { Area, Button, Dialog, ErrorNote, Input, Select } from './ui.tsx';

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

// ---------- 厂商配置与自定义字段 ----------

export type RequiredPhotoKind = 'fault' | 'onsite' | 'part';
export const PHOTO_KIND_LABEL: Record<RequiredPhotoKind, string> = {
  fault: '故障照片',
  onsite: '维修过程照片',
  part: '备件照片',
};
export interface ExtraFieldDef {
  key: string;
  label: string;
  stage: 'create' | 'finish';
  type: 'text' | 'select' | 'date';
  required: boolean;
  options: string[];
  active?: boolean;
}
export interface VendorConfig {
  id: number | null;
  name: string;
  configured: boolean;
  srLabel: string;
  reviewRequired: boolean;
  requiredPhotos: RequiredPhotoKind[];
  requireNewSn: boolean;
  requireBadSn: boolean;
  closePlatforms: string[];
  extraFields: ExtraFieldDef[];
  returnDay?: number | null;
}
export const DEFAULT_VENDOR_CONFIG: VendorConfig = {
  id: null,
  name: '',
  configured: false,
  srLabel: 'SR',
  reviewRequired: true,
  requiredPhotos: [],
  requireNewSn: true,
  requireBadSn: true,
  closePlatforms: [],
  extraFields: [],
};

export function findVendorConfig(cat: any, vendorName?: string | null): VendorConfig {
  if (!vendorName) return DEFAULT_VENDOR_CONFIG;
  const hit = (cat?.vendorProfiles ?? []).find((x: VendorConfig) => x.name.toLowerCase() === vendorName.trim().toLowerCase());
  return hit ?? { ...DEFAULT_VENDOR_CONFIG, name: vendorName };
}

export function ExtraFieldsInputs({ defs, values, onChange, prefix = 'extra' }: {
  defs: ExtraFieldDef[];
  values: Record<string, string>;
  onChange: (key: string, val: string) => void;
  prefix?: string;
}) {
  return (
    <>
      {defs.map((f) => {
        const val = values[f.key] ?? '';
        const name = `${prefix}_${f.key}`;
        if (f.type === 'select') {
          const opts = val && !f.options.includes(val) ? [val, ...f.options] : f.options;
          return (
            <Select key={f.key} name={name} label={f.label} required={f.required} value={val} onChange={(e) => onChange(f.key, e.target.value)}>
              <option value="">请选择</option>
              {opts.map((o) => <option key={o} value={o}>{o}</option>)}
            </Select>
          );
        }
        if (f.type === 'date') {
          return (
            <Input key={f.key} name={name} type="date" label={f.label} required={f.required} value={val} onChange={(e) => onChange(f.key, e.target.value)} />
          );
        }
        return (
          <Input key={f.key} name={name} type="text" label={f.label} required={f.required} maxLength={1000} value={val} onChange={(e) => onChange(f.key, e.target.value)} />
        );
      })}
    </>
  );
}

export function LegacyExtraRows({ defs, data, stage }: { defs: ExtraFieldDef[]; data?: Record<string, unknown> | null; stage: 'create' | 'finish' }) {
  if (!data || typeof data !== 'object') return null;
  const activeKeys = new Set(defs.filter((f) => f.stage === stage && f.active !== false).map((f) => f.key));
  const labelMap = new Map(defs.map((f) => [f.key, f.label]));
  const items = Object.entries(data).filter(([k, v]) => !activeKeys.has(k) && v !== null && v !== undefined && String(v) !== '');
  if (!items.length) return null;
  return (
    <>
      {items.map(([k, v]) => (
        <div key={k} className="field">
          <label>{labelMap.get(k) ?? k} <small className="dim">（已停用字段，保留历史值）</small></label>
          <div className="dim pre">{String(v)}</div>
        </div>
      ))}
    </>
  );
}

export interface MissingCheckItem { label: string; kind?: RequiredPhotoKind }

/** 现场提交前提前计算还缺哪些照片、SN、必填内容和自定义字段。 */
export function computeVisitMissing(opts: {
  vendor: VendorConfig;
  visit: any;
  photos: { kind: string }[];
  parts: any[];
  draft?: {
    result?: string;
    findings?: string;
    actionTaken?: string;
    nextPlan?: string;
    extra?: Record<string, string>;
    parts?: Record<string, { used?: string; sn?: string; badSn?: string; badTo?: string }>;
  } | null;
}): MissingCheckItem[] {
  const { vendor, visit, photos, parts, draft } = opts;
  const out: MissingCheckItem[] = [];
  const result = draft?.result || visit.result || '';
  const findings = draft?.findings ?? visit.findings ?? '';
  const actionTaken = draft?.actionTaken ?? visit.actionTaken ?? '';
  const nextPlan = draft?.nextPlan ?? visit.nextPlan ?? '';
  const extraVals: Record<string, string> = {
    ...(visit.extra && typeof visit.extra === 'object' ? visit.extra : {}),
    ...(draft?.extra ?? {}),
  };

  if (!findings.trim()) out.push({ label: '故障情况' });
  if (result === 'revisit') {
    if (!nextPlan.trim()) out.push({ label: '下步计划' });
  } else if (result === 'fixed') {
    if (!actionTaken.trim()) out.push({ label: '解决方案' });
  } else {
    out.push({ label: '处理结果' });
  }

  const partStates = parts.map((p) => {
    const dp = draft?.parts?.[p.id];
    if (!dp) return { status: p.status, sn: p.sn, badSn: p.badSn, badStatus: p.badStatus };
    const status = dp.used === 'yes' ? 'used' : dp.used === 'no' ? 'unused' : p.status;
    return {
      status,
      sn: dp.sn !== undefined ? dp.sn : p.sn,
      badSn: dp.badSn !== undefined ? dp.badSn : p.badSn,
      badStatus: dp.used === 'yes' ? (dp.badTo || null) : p.badStatus,
    };
  });
  const used = partStates.filter((p) => p.status === 'used');
  const kinds = new Set(photos.map((p) => p.kind));
  if (vendor.requiredPhotos.length > 0) {
    for (const k of vendor.requiredPhotos) {
      if (k === 'part' && !used.length) continue; // 没有用到备件，就没有备件可拍
      if (!kinds.has(k)) out.push({ label: PHOTO_KIND_LABEL[k], kind: k });
    }
  } else if (photos.length === 0) {
    out.push({ label: '现场照片', kind: 'onsite' });
  }

  if (result !== 'revisit' && partStates.some((p) => p.status === 'picked')) {
    out.push({ label: '已取备件的使用情况' });
  }
  if (used.some((p) => !p.badStatus)) out.push({ label: '坏件去向' });
  if (used.length) {
    if (vendor.requireNewSn && used.some((p) => !String(p.sn ?? '').trim())) out.push({ label: '新件 SN' });
    if (vendor.requireBadSn && used.some((p) => !String(p.badSn ?? '').trim() && p.badStatus !== 'not_required')) out.push({ label: '坏件 SN' });
  }

  for (const f of vendor.extraFields) {
    if (f.stage !== 'finish' || f.active === false || !f.required) continue;
    if (!String(extraVals[f.key] ?? '').trim()) out.push({ label: f.label });
  }
  return out;
}
