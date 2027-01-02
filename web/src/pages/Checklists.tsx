import { useState } from 'react';
import { api, useAction, useApi, type ApiError } from '../api.ts';
import { Form, idOrNull } from '../form.tsx';
import { fmt } from '../format.ts';
import { useSession } from '../session.tsx';
import { ACTOR, STAGE, type Stage } from '../VisitChecklist.tsx';
import { Area, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Select } from '../ui.tsx';

type Actor = keyof typeof ACTOR;

interface TemplateItemDraft {
  uid: string;
  title: string;
  note: string;
  stage: Stage;
  actor: Actor;
  required: boolean;
  needPhoto: boolean;
  needResult: boolean;
  blocking: boolean;
}

interface TemplateRow {
  id: number;
  name: string;
  vendor: string | null;
  endCustomerId: number | null;
  endCustomerName: string | null;
  country: string | null;
  siteIds: number[];
  active: boolean;
  version: number;
  updatedAt: string;
  items: Array<{
    id: number;
    seq: number;
    title: string;
    note: string | null;
    stage: Stage;
    actor: Actor;
    required: boolean;
    needPhoto: boolean;
    needResult: boolean;
    blocking: boolean;
  }>;
}

const MAX_ITEMS = 40;

let uidCounter = 1;
const nextUid = () => `it-${uidCounter++}`;

function emptyItem(): TemplateItemDraft {
  return {
    uid: nextUid(),
    title: '',
    note: '',
    stage: 'onsite',
    actor: 'field',
    required: true,
    needPhoto: false,
    needResult: false,
    blocking: false,
  };
}

export function Checklists() {
  const s = useSession();
  const tplQuery = useApi<{ rows: TemplateRow[] }>(s.can.manage ? '/checklist-templates' : null);
  const catQuery = useApi<any>(s.can.manage ? '/catalog' : null);
  const toggleAct = useAction('模板状态已更新');
  const copyAct = useAction('模板已复制');
  const delAct = useAction('模板已删除');

  const [editing, setEditing] = useState<{ item?: TemplateRow } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TemplateRow | null>(null);

  if (!s.can.manage) return <Empty>只有管理员能维护作业检查清单模板</Empty>;
  if (!tplQuery.data || !catQuery.data) {
    return <Loading error={tplQuery.error ?? catQuery.error} retry={() => { void tplQuery.refetch(); void catQuery.refetch(); }} />;
  }

  const rows = tplQuery.data.rows;
  const siteMap = new Map<number, any>((catQuery.data.sites ?? []).map((x: any) => [x.id, x]));

  const scopeSummary = (t: TemplateRow) => {
    const parts: string[] = [];
    if (t.vendor) parts.push(`厂商：${t.vendor}`);
    if (t.endCustomerName) parts.push(`客户：${t.endCustomerName}`);
    if (t.country) parts.push(`国家：${t.country}`);
    if (t.siteIds.length) {
      const names = t.siteIds.map((id) => siteMap.get(id)?.name ?? `机房 #${id}`);
      parts.push(`机房：${names.join('、')}`);
    }
    return parts.length ? parts.join('；') : '全部工单';
  };

  return (
    <>
      <div className="head">
        <div>
          <h1>作业检查清单</h1>
          <p className="dim">按厂商、客户、国家和机房设置每次上门要做的动作。几个模板里有同名的项目时，用范围最窄的那一条。</p>
        </div>
        <Button kind="primary" onClick={() => setEditing({})}>新建模板</Button>
      </div>

      <ErrorNote error={toggleAct.error ?? copyAct.error ?? delAct.error} />

      {!rows.length ? (
        <Empty>
          <p>还没有模板。没有匹配的模板时，上门流程不变。</p>
          <Button kind="primary" onClick={() => setEditing({})}>新建模板</Button>
        </Empty>
      ) : (
        <div className="table-box">
          <table className="cards">
            <thead>
              <tr>
                <th>模板名称</th>
                <th>适用范围</th>
                <th>检查项</th>
                <th>状态</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => {
                const beforeCount = t.items.filter((i) => i.stage === 'before').length;
                const onsiteCount = t.items.filter((i) => i.stage === 'onsite').length;
                const leaveCount = t.items.filter((i) => i.stage === 'leave').length;
                return (
                  <tr key={t.id} className={t.active ? '' : 'off'}>
                    <td>
                      <b>{t.name}</b>
                      
                    </td>
                    <td data-l="适用范围" className="pre">{scopeSummary(t)}</td>
                    <td data-l="检查项">
                      <div>共 {t.items.length} 项</div>
                      <small className="dim">出发前 {beforeCount}，现场 {onsiteCount}，离场前 {leaveCount}</small>
                    </td>
                    <td data-l="状态">
                      {t.active ? <span className="tag ok">启用</span> : <span className="tag mute">停用</span>}
                    </td>
                    <td data-l="更新时间" className="num">{fmt(t.updatedAt)}</td>
                    <td>
                      <div className="row">
                        <Button onClick={() => setEditing({ item: t })}>编辑</Button>
                        <Button busy={copyAct.busy} onClick={() => void copyAct.run('POST', `/checklist-templates/${t.id}/copy`, {})}>
                          复制
                        </Button>
                        <Button
                          busy={toggleAct.busy}
                          onClick={() => void toggleAct.run('PATCH', `/checklist-templates/${t.id}`, { version: t.version, active: !t.active })}
                        >
                          {t.active ? '停用' : '启用'}
                        </Button>
                        <Button kind="danger" onClick={() => setConfirmDelete(t)}>删除</Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <TemplateDialog
          tpl={editing.item}
          cat={catQuery.data}
          onClose={() => setEditing(null)}
          onRefresh={() => void tplQuery.refetch()}
        />
      )}

      {confirmDelete && (
        <Dialog title="删除检查清单模板" onClose={() => setConfirmDelete(null)} dirty={false}>
          <div className="stack">
            <p>确定要删除模板「{confirmDelete.name}」吗？已经到场的上门仍按原来的清单做。</p>
            <ErrorNote error={delAct.error} />
            <div className="actions">
              <Button onClick={() => setConfirmDelete(null)}>取消</Button>
              <Button
                kind="danger"
                busy={delAct.busy}
                onClick={async () => {
                  if (await delAct.run('DELETE', `/checklist-templates/${confirmDelete.id}`)) setConfirmDelete(null);
                }}
              >
                {delAct.busy ? '正在删除…' : '确认删除'}
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}

function TemplateDialog({
  tpl,
  cat,
  onClose,
  onRefresh,
}: {
  tpl?: TemplateRow;
  cat: any;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const saveAct = useAction(tpl ? '检查清单模板已保存' : '检查清单模板已创建');
  const ticketsQuery = useApi<{ rows: any[] }>('/tickets?size=50');

  const [name, setName] = useState(tpl?.name ?? '');
  const [vendor, setVendor] = useState(tpl?.vendor ?? '');
  const [endCustomerId, setEndCustomerId] = useState(tpl?.endCustomerId ? String(tpl.endCustomerId) : '');
  const [country, setCountry] = useState(tpl?.country ?? '');
  const [siteIds, setSiteIds] = useState<number[]>(tpl?.siteIds ?? []);
  const [active, setActive] = useState(tpl?.active ?? true);
  const [items, setItems] = useState<TemplateItemDraft[]>(() =>
    tpl?.items.length
      ? tpl.items.map((it) => ({
          uid: nextUid(),
          title: it.title,
          note: it.note ?? '',
          stage: it.stage,
          actor: it.actor,
          required: it.required,
          needPhoto: it.needPhoto,
          needResult: it.needResult,
          blocking: it.blocking,
        }))
      : [emptyItem()],
  );
  const [localError, setLocalError] = useState<string | null>(null);

  const [previewTicketId, setPreviewTicketId] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewErr, setPreviewErr] = useState<ApiError | Error | null>(null);
  const [previewData, setPreviewData] = useState<any | null>(null);

  const countries = [...new Set([...(cat.projects ?? []), ...(cat.sites ?? [])].map((x: any) => x.country as string).filter(Boolean))].sort();
  const customers = (cat.endCustomers ?? []).filter((c: any) => c.active || String(c.id) === endCustomerId);
  const sites = (cat.sites ?? []).filter((x: any) => x.active || siteIds.includes(x.id));
  const versionConflict = saveAct.error?.status === 409 && saveAct.error?.code === 'version_conflict';

  const updateItem = (uid: string, patch: Partial<TemplateItemDraft>) => {
    setItems((prev) => prev.map((it) => (it.uid === uid ? { ...it, ...patch } : it)));
  };

  const moveItem = (index: number, delta: -1 | 1) => {
    setItems((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [picked] = copy.splice(index, 1);
      copy.splice(target, 0, picked!);
      return copy;
    });
  };

  const removeItem = (uid: string) => {
    setItems((prev) => (prev.length > 1 ? prev.filter((it) => it.uid !== uid) : prev));
  };

  const addItem = () => {
    if (items.length >= MAX_ITEMS) return;
    setItems((prev) => [...prev, emptyItem()]);
  };

  const toggleSite = (siteId: number, checked: boolean) => {
    setSiteIds((prev) => (checked ? [...new Set([...prev, siteId])] : prev.filter((id) => id !== siteId)));
  };

  const buildItemsPayload = () =>
    items.map((it) => ({
      title: it.title.trim(),
      note: it.note.trim() || null,
      stage: it.stage,
      actor: it.actor,
      required: it.required,
      needPhoto: it.needPhoto,
      needResult: it.needResult,
      blocking: it.blocking,
    }));

  const validateLocal = (): string | null => {
    if (!name.trim()) return '请填写模板名称';
    if (!items.length) return '请至少添加一项检查内容';
    if (items.length > MAX_ITEMS) return `单个模板最多 ${MAX_ITEMS} 项检查内容`;
    const seen = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      const t = items[i]!.title.trim();
      if (!t) return `第 ${i + 1} 项的检查内容不能为空`;
      const k = t.toLowerCase();
      if (seen.has(k)) return `模板内不能有重复的检查项：${t}`;
      seen.add(k);
    }
    return null;
  };

  const save = async () => {
    const err = validateLocal();
    setLocalError(err);
    if (err) return;
    const payload: Record<string, unknown> = {
      name: name.trim(),
      vendor: vendor.trim() || null,
      endCustomerId: idOrNull(endCustomerId),
      country: country.trim() || null,
      siteIds,
      active,
      items: buildItemsPayload(),
    };
    if (tpl) payload.version = tpl.version;
    const ok = await saveAct.run(tpl ? 'PATCH' : 'POST', tpl ? `/checklist-templates/${tpl.id}` : '/checklist-templates', payload);
    if (ok) onClose();
  };

  const runPreview = async () => {
    setPreviewErr(null);
    setPreviewData(null);
    if (!previewTicketId) {
      setPreviewErr(new Error('请先选择一张工单进行预览'));
      return;
    }
    const err = validateLocal();
    if (err) {
      setPreviewErr(new Error(err));
      return;
    }
    setPreviewBusy(true);
    try {
      const res = await api('POST', '/checklist-templates/preview', {
        ticketId: Number(previewTicketId),
        draft: {
          id: tpl?.id ?? null,
          name: name.trim() || '未命名模板',
          vendor: vendor.trim() || null,
          endCustomerId: idOrNull(endCustomerId),
          country: country.trim() || null,
          siteIds,
          active,
          items: buildItemsPayload(),
        },
      });
      setPreviewData(res);
    } catch (e) {
      setPreviewErr(e as ApiError);
    } finally {
      setPreviewBusy(false);
    }
  };

  return (
    <Dialog title={tpl ? `编辑检查清单模板：${tpl.name}` : '新建检查清单模板'} wide onClose={onClose}>
      <Form submit="保存模板" busy={saveAct.busy} error={saveAct.error} onSubmit={() => void save()}>
        {tpl && (
          <div className="note">
            修改只影响以后的上门。已经到场或开始打勾的，仍按原来的清单做。
          </div>
        )}
        {versionConflict && (
          <div className="note warn" role="alert">
            <span>别人刚改过这个模板，请刷新后再改。</span>
            <Button onClick={() => { onRefresh(); onClose(); }}>刷新列表并关闭</Button>
          </div>
        )}
        {localError && <div className="note bad" role="alert">{localError}</div>}

        <div className="form-grid">
          <Input label="模板名称" required maxLength={100} wide value={name} onChange={(e) => setName(e.target.value)} />
          <Input label="适用厂商" maxLength={50} list="cl-vendors" hint="不填表示所有厂商，不区分大小写" value={vendor} onChange={(e) => setVendor(e.target.value)} />
          <datalist id="cl-vendors">{(cat.vendors ?? []).map((v: string) => <option key={v} value={v} />)}</datalist>

          <Select label="适用最终客户" hint="不选表示所有客户" value={endCustomerId} onChange={(e) => setEndCustomerId(e.target.value)}>
            <option value="">全部客户</option>
            {customers.map((c: any) => (
              <option key={c.id} value={c.id}>{c.name}{!c.active ? '（已停用）' : ''}</option>
            ))}
          </Select>

          <Input label="适用国家地区" maxLength={50} list="cl-countries" hint="不填表示所有国家地区" value={country} onChange={(e) => setCountry(e.target.value)} />
          <datalist id="cl-countries">{countries.map((c: string) => <option key={c} value={c} />)}</datalist>
        </div>

        <fieldset>
          <legend>适用机房（可多选，不选表示全部机房，已选 {siteIds.length} 个）</legend>
          {siteIds.length > 0 && (
            <div><Button kind="quiet" onClick={() => setSiteIds([])}>清空已选机房</Button></div>
          )}
          <div className="row">
            {sites.map((site: any) => (
              <Check
                key={site.id}
                label={`${site.name}（${site.country}）`}
                checked={siteIds.includes(site.id)}
                onChange={(e) => toggleSite(site.id, e.target.checked)}
              />
            ))}
          </div>
        </fieldset>

        <Check label="启用" checked={active} onChange={(e) => setActive(e.target.checked)} />

        <fieldset>
          <legend>检查项，{items.length} 项，最多 {MAX_ITEMS} 项</legend>
          <div className="stack">
            {items.map((it, idx) => (
              <div
                key={it.uid}
                className="stack tight"
                style={{
                  padding: '12px',
                  border: '1px solid var(--line)',
                  borderRadius: 'var(--radius)',
                  background: 'var(--sunken)',
                }}
              >
                <div className="row spread">
                  <b>第 {idx + 1} 项</b>
                  <div className="row">
                    <Button disabled={idx === 0} onClick={() => moveItem(idx, -1)}>上移</Button>
                    <Button disabled={idx === items.length - 1} onClick={() => moveItem(idx, 1)}>下移</Button>
                    <Button kind="danger" disabled={items.length <= 1} onClick={() => removeItem(it.uid)}>删除</Button>
                  </div>
                </div>
                <div className="form-grid">
                  <Input
                    label="检查内容"
                    required
                    maxLength={200}
                    wide
                    placeholder="例如：和驻场核对设备 SN"
                    value={it.title}
                    onChange={(e) => updateItem(it.uid, { title: e.target.value })}
                  />
                  <Select
                    label="阶段"
                    value={it.stage}
                    onChange={(e) => updateItem(it.uid, { stage: e.target.value as Stage })}
                  >
                    <option value="before">{STAGE.before}</option>
                    <option value="onsite">{STAGE.onsite}</option>
                    <option value="leave">{STAGE.leave}</option>
                  </Select>
                  <Select
                    label="谁来做"
                    value={it.actor}
                    onChange={(e) => updateItem(it.uid, { actor: e.target.value as Actor })}
                  >
                    <option value="field">{ACTOR.field}</option>
                    <option value="office">{ACTOR.office}</option>
                  </Select>
                  <Area
                    label="说明"
                    maxLength={500}
                    rows={2}
                    placeholder="注意事项，可以不填"
                    value={it.note}
                    onChange={(e) => updateItem(it.uid, { note: e.target.value })}
                  />
                </div>
                <div className="row">
                  <Check label="必须做" checked={it.required} onChange={(e) => updateItem(it.uid, { required: e.target.checked })} />
                  <Check label="要照片" checked={it.needPhoto} onChange={(e) => updateItem(it.uid, { needPhoto: e.target.checked })} />
                  <Check label="要填结果" checked={it.needResult} onChange={(e) => updateItem(it.uid, { needResult: e.target.checked })} />
                  <Check label="做完才能继续" checked={it.blocking} onChange={(e) => updateItem(it.uid, { blocking: e.target.checked })} />
                </div>
              </div>
            ))}
          </div>
          <div>
            <Button disabled={items.length >= MAX_ITEMS} onClick={addItem}>
              {items.length >= MAX_ITEMS ? `已达到最多 ${MAX_ITEMS} 项` : '添加检查项'}
            </Button>
          </div>
        </fieldset>

        <fieldset>
          <legend>保存前预览</legend>
          <div className="row">
            <div style={{ flex: '1 1 240px' }}>
              <Select
                label="选一张工单，看会出现哪些项目"
                value={previewTicketId}
                onChange={(e) => setPreviewTicketId(e.target.value)}
              >
                <option value="">请选择工单</option>
                {(ticketsQuery.data?.rows ?? []).map((t: any) => (
                  <option key={t.id} value={t.id}>
                    {t.number}｜{t.vendor}｜{t.siteName}｜{t.summary}
                  </option>
                ))}
              </Select>
            </div>
            <Button busy={previewBusy} onClick={() => void runPreview()}>
              {previewBusy ? '正在预览…' : '预览'}
            </Button>
          </div>
          <ErrorNote error={previewErr} />
          {previewData && (
            <div className="stack tight">
              <div className="note">
                工单 {previewData.ticket.number}（厂商：{previewData.ticket.vendor}，客户：{previewData.ticket.endCustomer ?? '无'}，国家：{previewData.ticket.country}，机房：{previewData.ticket.siteName}）
              </div>
              {previewData.matchedTemplates.length > 0 ? (
                <small className="dim">
                  用到的模板，从宽到窄：{previewData.matchedTemplates.map((m: any) => m.name).join('、')}
                </small>
              ) : (
                <p className="dim">保存后这张工单没有清单。</p>
              )}
              {previewData.items.length > 0 && (
                <ul className="lines">
                  {previewData.items.map((it: any) => (
                    <li key={it.itemKey}>
                      <div>
                        <span className="num dim">{it.seq} </span>
                        <b>{it.title}</b>
                        <div className="row">
                          <span className="tag info">{STAGE[it.stage as Stage]}</span>
                          <span className="tag mute">{ACTOR[it.actor as Actor]}</span>
                          {it.required && <span className="tag warn">必做</span>}
                          {it.blocking && <span className="tag bad">做完才能继续</span>}
                          {it.needPhoto && <span className="tag">要照片</span>}
                          {it.needResult && <span className="tag">要填结果</span>}
                          <small className="dim">来自：{it.templateName}</small>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </fieldset>
      </Form>
    </Dialog>
  );
}
