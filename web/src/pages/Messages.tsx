import { useRef, useState } from 'react';
import { api, ApiError, useAction, useApi } from '../api.ts';
import { Form, idOrNull, useFields } from '../form.tsx';
import { today } from '../format.ts';
import { useSession } from '../session.tsx';
import { Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Select, toast } from '../ui.tsx';
import { copyText } from '../copy.ts';

interface TemplateSite {
  id: number;
  code: string;
  name: string;
  country: string;
}

interface TemplateItem {
  id: number;
  name: string;
  purpose: string;
  vendor: string | null;
  endCustomerId: number | null;
  endCustomerName: string | null;
  country: string | null;
  siteIds: number[];
  sites: TemplateSite[];
  body: string;
  includeSensitive: boolean;
  active: boolean;
  version: number;
  updatedByName: string | null;
}

interface TemplateVariableMeta {
  name: string;
  aliases?: string[];
  sensitive: boolean;
  description: string;
}

interface TemplateListResponse {
  rows: TemplateItem[];
  purposes: string[];
  variables: TemplateVariableMeta[];
}

interface ContactOptions {
  sites: TemplateSite[];
  endCustomers: { id: number; name: string }[];
  vendors: string[];
  countries: string[];
}

interface DailyResponse {
  day: string;
  templateId: number | null;
  templateName: string | null;
  includeSensitive: boolean;
  total: number;
  shown: number;
  omittedCount: number;
  omittedNotice: string | null;
  groups: {
    siteId: number;
    siteCode: string;
    siteName: string;
    country: string;
    timezone: string;
    items: { ticketId: number; ticketNumber: string; visitId: number; seq: number; text: string }[];
  }[];
  text: string;
}

function formatScope(t: TemplateItem): string {
  const parts: string[] = [];
  if (t.vendor) parts.push(`厂商：${t.vendor}`);
  if (t.endCustomerName) parts.push(`客户：${t.endCustomerName}`);
  if (t.country) parts.push(`国家：${t.country}`);
  if (t.sites.length > 0) parts.push(`机房：${t.sites.map((s) => `${s.name}(${s.code})`).join('、')}`);
  return parts.length ? parts.join('；') : '全部适用';
}

export function Messages() {
  const s = useSession();
  const office = s.user.roles.some((r) => r !== 'l1');
  const canEdit = s.user.roles.includes('admin') || s.user.roles.includes('tam');
  const [tab, setTab] = useState<'templates' | 'daily'>('templates');

  if (!office) {
    return (
      <>
        <h1>消息模板与日报汇总</h1>
        <Empty>一线工程师请从工单详情页使用对外消息功能。</Empty>
      </>
    );
  }

  return (
    <>
      <div className="head">
        <h1>消息模板与日报汇总</h1>
      </div>
      <nav className="tabs" aria-label="对外消息功能">
        <button type="button" aria-selected={tab === 'templates'} onClick={() => setTab('templates')}>消息模板</button>
        <button type="button" aria-selected={tab === 'daily'} onClick={() => setTab('daily')}>日报汇总</button>
      </nav>
      {tab === 'templates' ? <TemplatesTab canEdit={canEdit} /> : <DailyTab />}
    </>
  );
}

function TemplatesTab({ canEdit }: { canEdit: boolean }) {
  const [purpose, setPurpose] = useState('');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<{ item?: TemplateItem } | null>(null);

  const qs = new URLSearchParams();
  if (purpose) qs.set('purpose', purpose);
  if (q.trim()) qs.set('q', q.trim());
  const query = qs.toString();

  const tplQuery = useApi<TemplateListResponse>(`/message-templates${query ? `?${query}` : ''}`, { keep: true });
  const optsQuery = useApi<ContactOptions>('/contacts/options');
  const delAction = useAction('消息模板已删除');

  const data = tplQuery.data;
  const opts = optsQuery.data;

  const handleDelete = async (t: TemplateItem) => {
    if (!window.confirm(`确定要删除消息模板「${t.name}」吗？已有的发送记录会保留。`)) return;
    await delAction.run('DELETE', `/message-templates/${t.id}`);
  };

  return (
    <div className="stack">
      <div className="row spread">
        <div className="form-grid filters" style={{ flex: 1 }}>
          <Select label="用途" value={purpose} onChange={(e) => setPurpose(e.target.value)}>
            <option value="">全部用途</option>
            {(data?.purposes ?? []).map((p) => <option key={p} value={p}>{p}</option>)}
          </Select>
          <Input label="搜索模板" placeholder="搜索名称或正文关键字" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {canEdit && (
          <Button kind="primary" onClick={() => setEditing({})}>新增模板</Button>
        )}
      </div>

      <ErrorNote error={delAction.error} />

      {!data ? (
        <Loading error={tplQuery.error} retry={tplQuery.refetch} />
      ) : !data.rows.length ? (
        <Empty>还没有符合条件的消息模板。</Empty>
      ) : (
        <div className="table-box">
          <table className="cards">
            <thead>
              <tr>
                <th>名称与用途</th>
                <th>适用范围</th>
                <th>敏感默认与状态</th>
                <th>正文预览</th>
                {canEdit && <th />}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((t) => (
                <tr key={t.id} className={t.active ? '' : 'off'}>
                  <td>
                    <div className="row tight">
                      <span className="tag info">{t.purpose}</span>
                      <b>{t.name}</b>
                    </div>
                    <small className="dim">版本 v{t.version}</small>
                  </td>
                  <td data-l="适用范围">
                    <span className="pre">{formatScope(t)}</span>
                  </td>
                  <td data-l="状态">
                    <div className="row tight">
                      <span className={`tag ${t.includeSensitive ? 'warn' : 'ok'}`}>
                        {t.includeSensitive ? '默认带敏感信息' : '默认脱敏'}
                      </span>
                      <span className={`tag ${t.active ? 'ok' : 'mute'}`}>
                        {t.active ? '启用' : '停用'}
                      </span>
                    </div>
                  </td>
                  <td data-l="正文预览">
                    <div className="pre dim" style={{ maxHeight: 72, overflow: 'hidden' }}>
                      {t.body.slice(0, 120)}{t.body.length > 120 ? '…' : ''}
                    </div>
                  </td>
                  {canEdit && (
                    <td>
                      <div className="row">
                        <Button onClick={() => setEditing({ item: t })}>修改</Button>
                        <Button kind="danger" busy={delAction.busy} onClick={() => void handleDelete(t)}>删除</Button>
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data && (
        <details className="panel">
          <summary><b>模板变量与条件段落说明</b></summary>
          <div className="stack" style={{ marginTop: 12 }}>
            <p className="dim">
              用 <code className="mono">{'{{名称}}'}</code> 插入变量；用 <code className="mono">{'{{#名称}}……{{/名称}}'}</code> 包住一段，当该变量为空时整段隐藏；
              自定义扩展字段写成 <code className="mono">{'{{自定义.字段名}}'}</code>。模板不做代码执行，变量值里出现花括号也会原样输出。
            </p>
            <div className="table-box">
              <table className="cards">
                <thead>
                  <tr><th>变量</th><th>敏感</th><th>说明</th></tr>
                </thead>
                <tbody>
                  {data.variables.map((v) => (
                    <tr key={v.name}>
                      <td className="mono">{`{{${v.name}}}`}</td>
                      <td data-l="敏感">{v.sensitive ? <span className="tag warn">敏感</span> : <span className="tag ok">常规</span>}</td>
                      <td data-l="说明">{v.description}</td>
                    </tr>
                  ))}
                  <tr>
                    <td className="mono">{'{{自定义.key}}'}</td>
                    <td data-l="敏感"><span className="tag">扩展</span></td>
                    <td data-l="说明">读取工单或上门记录的自定义字段，没有该字段时显示“未填写”。</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </details>
      )}

      {editing && data && opts && (
        <TemplateDialog
          item={editing.item}
          purposes={data.purposes}
          variables={data.variables}
          opts={opts}
          onClose={() => {
            setEditing(null);
            void tplQuery.refetch();
          }}
        />
      )}
    </div>
  );
}

function TemplateDialog({
  item,
  purposes,
  variables,
  opts,
  onClose,
}: {
  item?: TemplateItem;
  purposes: string[];
  variables: TemplateVariableMeta[];
  opts: ContactOptions;
  onClose: () => void;
}) {
  const a = useAction('消息模板已保存');
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const { v, set, bind, check } = useFields({
    name: item?.name ?? '',
    purpose: item?.purpose ?? purposes[0] ?? '派单同步',
    vendor: item?.vendor ?? '',
    endCustomerId: item?.endCustomerId ? String(item.endCustomerId) : '',
    country: item?.country ?? '',
    siteIds: item?.siteIds ?? [],
    body: item?.body ?? '',
    includeSensitive: item?.includeSensitive ?? false,
    active: item?.active ?? true,
  });

  const filteredSites = v.country
    ? opts.sites.filter((st) => st.country.trim().toLowerCase() === String(v.country).trim().toLowerCase() || (v.siteIds as number[]).includes(st.id))
    : opts.sites;

  const toggleSite = (siteId: number, checked: boolean) => {
    const cur: number[] = v.siteIds ?? [];
    set({ siteIds: checked ? [...new Set([...cur, siteId])] : cur.filter((id) => id !== siteId) });
  };

  const insertToken = (token: string) => {
    const el = bodyRef.current;
    const text = String(v.body ?? '');
    if (!el) {
      set({ body: text + token });
      return;
    }
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const next = text.slice(0, start) + token + text.slice(end);
    set({ body: next });
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const save = async () => {
    const payload: Record<string, unknown> = {
      name: v.name,
      purpose: v.purpose,
      vendor: v.vendor,
      endCustomerId: idOrNull(v.endCustomerId),
      country: v.country,
      siteIds: v.siteIds,
      body: v.body,
      includeSensitive: !!v.includeSensitive,
      active: !!v.active,
    };
    if (item) payload.version = item.version;
    const res = await a.run(item ? 'PATCH' : 'POST', item ? `/message-templates/${item.id}` : '/message-templates', payload);
    if (res) onClose();
  };

  return (
    <Dialog title={item ? `修改模板：${item.name}` : '新增消息模板'} wide onClose={onClose}>
      <Form submit="保存模板" busy={a.busy} error={a.error} onSubmit={save}>
        <div className="form-grid">
          <Input label="模板名称" required maxLength={100} placeholder="例如：新加坡现场日报标准格式" {...bind('name')} />
          <Select label="用途" required {...bind('purpose')}>
            {purposes.map((p) => <option key={p} value={p}>{p}</option>)}
          </Select>
        </div>

        <fieldset>
          <legend>适用范围（不填表示全部适用）</legend>
          <div className="form-grid">
            <Input
              label="厂商名称"
              maxLength={100}
              list="tpl-vendors-list"
              placeholder="留空表示全部厂商"
              {...bind('vendor')}
            />
            <datalist id="tpl-vendors-list">
              {opts.vendors.map((vd) => <option key={vd} value={vd} />)}
            </datalist>
            <Select label="最终客户" {...bind('endCustomerId')}>
              <option value="">全部客户</option>
              {opts.endCustomers.map((ec) => <option key={ec.id} value={ec.id}>{ec.name}</option>)}
            </Select>
            <Select label="国家" {...bind('country')}>
              <option value="">全部国家</option>
              {opts.countries.map((c) => <option key={c} value={c}>{c}</option>)}
            </Select>
          </div>
          <div className="field">
            <label>适用机房（可多选）</label>
            <div className="row">
              {filteredSites.map((st) => (
                <Check
                  key={st.id}
                  label={`${st.name}（${st.code}）`}
                  checked={(v.siteIds as number[]).includes(st.id)}
                  onChange={(e) => toggleSite(st.id, e.target.checked)}
                />
              ))}
            </div>
          </div>
        </fieldset>

        <div className="field wide">
          <label htmlFor="template-body-input">模板正文（{String(v.body ?? '').length} / 5000 字）<span className="req" aria-hidden> *</span></label>
          <textarea
            id="template-body-input"
            ref={bodyRef}
            rows={10}
            required
            maxLength={5000}
            placeholder="例如：【{{机房}}】工单 {{工单编号}}：{{故障}}&#10;{{#下步计划}}下步计划：{{下步计划}}{{/下步计划}}"
            value={v.body ?? ''}
            onChange={(e) => set({ body: e.target.value })}
          />
          <div className="hint">点击下方变量可快速插入到光标位置。写错的变量名在保存时会立即提示。</div>
        </div>

        <div className="row">
          {variables.map((meta) => (
            <Button key={meta.name} kind="quiet" onClick={() => insertToken(`{{${meta.name}}}`)}>
              {`{{${meta.name}}}`}
            </Button>
          ))}
        </div>

        <div className="row">
          <Check label="默认包含敏感内容（SR、设备 SN、最终客户、人员姓名、备件 SN 与取件人）" {...check('includeSensitive')} />
          <Check label="启用这个模板" {...check('active')} />
        </div>
      </Form>
    </Dialog>
  );
}

function DailyTab() {
  const s = useSession();
  const [day, setDay] = useState(today());
  const [templateId, setTemplateId] = useState('');
  const [includeSensitive, setIncludeSensitive] = useState(false);
  const [result, setResult] = useState<DailyResponse | null>(null);
  const [draft, setDraft] = useState('');
  const [copyFallback, setCopyFallback] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const tplQuery = useApi<TemplateListResponse>(s.can.schedule ? '/message-templates?active=1' : null);

  if (!s.can.schedule) {
    return <Empty>只有 TAM 和管理员可以生成全员日报汇总。</Empty>;
  }

  const templates = tplQuery.data?.rows ?? [];

  const generate = async () => {
    setBusy(true);
    setError(null);
    setCopyFallback(false);
    try {
      const qs = new URLSearchParams({ day, includeSensitive: includeSensitive ? 'true' : 'false' });
      if (templateId) qs.set('templateId', templateId);
      const res = await api<DailyResponse>('GET', `/messages/daily?${qs.toString()}`);
      setResult(res);
      setDraft(res.text);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const copyAll = async () => {
    setCopyFallback(false);
    try {
      await copyText(draft);
      toast('日报汇总已复制');
    } catch {
      setCopyFallback(true);
      if (textRef.current) {
        textRef.current.focus();
        textRef.current.select();
      }
      toast('浏览器不允许自动复制，已选中全文请手动复制');
    }
  };

  return (
    <div className="stack">
      <section className="panel stack">
        <div className="note">
          <span>按各机房所在时区筛选当天到过场的上门记录，并按机房分组生成汇总文字。只生成可复制内容，不会自动发送。</span>
        </div>
        <div className="form-grid">
          <Input label="日报日期" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          <Select
            label="使用模板"
            value={templateId}
            onChange={(e) => {
              const nextId = e.target.value;
              setTemplateId(nextId);
              const hit = templates.find((t) => String(t.id) === nextId);
              if (hit) setIncludeSensitive(hit.includeSensitive);
            }}
          >
            <option value="">自动匹配各机房的「现场日报」模板</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>【{t.purpose}】{t.name}</option>
            ))}
          </Select>
          <div className="field" style={{ alignSelf: 'end' }}>
            <Check
              label="包含敏感内容（SR、设备 SN、最终客户、人员姓名等）"
              checked={includeSensitive}
              onChange={(e) => setIncludeSensitive(e.target.checked)}
            />
          </div>
        </div>
        <div className="row">
          <Button kind="primary" busy={busy} onClick={() => void generate()}>生成日报汇总</Button>
        </div>
        <ErrorNote error={error} />
      </section>

      {result && (
        <section className="panel stack">
          <header>
            <h2>{result.day} 日报汇总（共 {result.total} 条）</h2>
            <Button kind="primary" disabled={!draft} onClick={() => void copyAll()}>一键复制</Button>
          </header>

          {result.omittedNotice && (
            <div className="note warn" role="alert">
              <span>{result.omittedNotice}</span>
            </div>
          )}

          {copyFallback && (
            <div className="note warn" role="alert">
              <span>浏览器不允许自动复制，已为你选中全文，请按 Ctrl+C 或长按手动复制。</span>
            </div>
          )}

          <div className="field wide">
            <label htmlFor="daily-summary-text">汇总正文（可先修改再复制）</label>
            <textarea
              id="daily-summary-text"
              ref={textRef}
              rows={14}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </div>

          {result.groups.length > 0 && (
            <div className="stack tight">
              <h3>按机房分组预览</h3>
              {result.groups.map((g) => (
                <div key={g.siteId} className="report stack tight">
                  <div className="row spread">
                    <b>{g.siteName}（{g.country}，{g.timezone}）</b>
                    <span className="tag">{g.items.length} 条</span>
                  </div>
                  <ul className="lines">
                    {g.items.map((it) => (
                      <li key={it.visitId}>
                        <div className="pre">{it.text}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
