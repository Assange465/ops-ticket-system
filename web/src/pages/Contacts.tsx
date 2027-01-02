import { useRef, useState } from 'react';
import { api, ApiError, useAction, useApi } from '../api.ts';
import { Form, idOrNull, useFields } from '../form.tsx';
import { useSession } from '../session.tsx';
import { Area, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Pager, Select, toast } from '../ui.tsx';
import { copyText } from '../copy.ts';

interface ContactSite {
  id: number;
  code: string;
  name: string;
  country: string;
  active?: boolean;
}

interface ContactItem {
  id: number;
  duty: string;
  name: string;
  userId: number | null;
  userName: string | null;
  userUsername: string | null;
  accountDisabled: boolean;
  company: string | null;
  channel: string;
  contactValue: string;
  groupUrl: string | null;
  note: string | null;
  vendor: string | null;
  endCustomerId: number | null;
  endCustomerName: string | null;
  country: string | null;
  siteIds: number[];
  sites: ContactSite[];
  sortOrder: number;
  active: boolean;
}

interface ContactOptions {
  duties: string[];
  channels: string[];
  users: { id: number; username: string; name: string; active: boolean }[];
  sites: ContactSite[];
  endCustomers: { id: number; name: string; active: boolean }[];
  vendors: string[];
  countries: string[];
}

interface ContactImportError {
  row: number;
  column: string;
  value: string;
  message: string;
}

interface ContactImportPreview {
  format: 'xlsx' | 'csv';
  sheets: { name: string; rows: number }[];
  sheet: string | null;
  unknownColumns: string[];
  totalRows: number;
  validRows: number;
  duplicateInFile: number;
  toCreate?: number;
  toUpdate?: number;
  created?: number;
  updated?: number;
  unchanged: number;
  errorRows: number;
  errors: ContactImportError[];
}

const MAX_SHOWN_ERRORS = 200;

function formatScope(c: ContactItem): string {
  const parts: string[] = [];
  if (c.vendor) parts.push(`厂商：${c.vendor}`);
  if (c.endCustomerName) parts.push(`客户：${c.endCustomerName}`);
  if (c.country) parts.push(`国家：${c.country}`);
  if (c.sites.length > 0) parts.push(`机房：${c.sites.map((s) => `${s.name}(${s.code})`).join('、')}`);
  return parts.length ? parts.join('；') : '全部适用';
}

export function Contacts() {
  const s = useSession();
  const office = s.user.roles.some((r) => r !== 'l1');
  const canEdit = s.user.roles.includes('admin') || s.user.roles.includes('tam');

  const [country, setCountry] = useState('');
  const [vendor, setVendor] = useState('');
  const [duty, setDuty] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<{ item?: ContactItem } | null>(null);
  const [importing, setImporting] = useState(false);

  const optsQuery = useApi<ContactOptions>(office ? '/contacts/options' : null);

  const qs = new URLSearchParams();
  if (country) qs.set('country', country);
  if (vendor) qs.set('vendor', vendor);
  if (duty) qs.set('duty', duty);
  if (q.trim()) qs.set('q', q.trim());
  qs.set('page', String(page));
  qs.set('size', '20');

  const listQuery = useApi<{ total: number; page: number; size: number; rows: ContactItem[] }>(
    office ? `/contacts?${qs.toString()}` : null,
    { keep: true },
  );
  const delAction = useAction('负责人记录已删除');

  if (!office) {
    return (
      <>
        <h1>负责人表</h1>
        <Empty>一线工程师只能通过自己的工单页面查看对应的负责人。</Empty>
      </>
    );
  }

  const opts = optsQuery.data;
  const data = listQuery.data;

  const copyContact = async (value: string) => {
    try {
      await copyText(value);
      toast('联系方式已复制');
    } catch {
      toast('浏览器不允许自动复制，请手动选中文本复制');
    }
  };

  const handleDelete = async (item: ContactItem) => {
    if (!window.confirm(`确定要删除负责人「${item.name}」（${item.duty}）吗？`)) return;
    await delAction.run('DELETE', `/contacts/${item.id}`);
  };

  return (
    <>
      <div className="head">
        <h1>负责人表</h1>
        {canEdit && (
          <div className="row">
            <Button onClick={() => setImporting(true)}>批量导入</Button>
            <Button kind="primary" onClick={() => setEditing({})}>新增负责人</Button>
          </div>
        )}
      </div>

      <section className="panel">
        <div className="form-grid filters">
          <Select
            label="国家"
            value={country}
            onChange={(e) => {
              setCountry(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部国家</option>
            {(opts?.countries ?? []).map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
          <Select
            label="厂商"
            value={vendor}
            onChange={(e) => {
              setVendor(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部厂商</option>
            {(opts?.vendors ?? []).map((v) => <option key={v} value={v}>{v}</option>)}
          </Select>
          <Select
            label="职责"
            value={duty}
            onChange={(e) => {
              setDuty(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部职责</option>
            {(opts?.duties ?? []).map((d) => <option key={d} value={d}>{d}</option>)}
          </Select>
          <Input
            label="搜索姓名或群名"
            placeholder="输入姓名、群名称或联系方式"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </section>

      <ErrorNote error={delAction.error} />

      {!data ? (
        <Loading error={listQuery.error} retry={listQuery.refetch} />
      ) : !data.rows.length ? (
        <Empty>没有符合条件的负责人记录。</Empty>
      ) : (
        <>
          <div className="table-box">
            <table className="cards">
              <thead>
                <tr>
                  <th>职责与姓名</th>
                  <th>沟通方式与联系方式</th>
                  <th>适用范围</th>
                  <th>顺序与状态</th>
                  {canEdit && <th />}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((c) => (
                  <tr key={c.id} className={c.active ? '' : 'off'}>
                    <td>
                      <div className="row tight">
                        <span className="tag">{c.duty}</span>
                        <b>{c.name}</b>
                        {c.accountDisabled && <span className="tag bad">已停用</span>}
                      </div>
                      <small className="dim">
                        {[c.company, c.userName ? `账号：${c.userName}` : null].filter(Boolean).join('；')}
                      </small>
                    </td>
                    <td data-l="联系方式">
                      <div className="row tight">
                        <span className="tag info">{c.channel}</span>
                        <button type="button" className="copy mono" title="点击复制" onClick={() => void copyContact(c.contactValue)}>
                          {c.contactValue}
                        </button>
                      </div>
                      {c.groupUrl && (
                        <div>
                          <a href={c.groupUrl} target="_blank" rel="noreferrer noopener">打开群链接</a>
                        </div>
                      )}
                      {c.note && <small className="pre">{c.note}</small>}
                    </td>
                    <td data-l="适用范围">
                      <span className="pre">{formatScope(c)}</span>
                    </td>
                    <td data-l="状态">
                      <div className="row tight">
                        <span className="num">顺位 {c.sortOrder}</span>
                        <span className={`tag ${c.active ? 'ok' : 'mute'}`}>{c.active ? '启用' : '停用'}</span>
                      </div>
                    </td>
                    {canEdit && (
                      <td>
                        <div className="row">
                          <Button onClick={() => setEditing({ item: c })}>修改</Button>
                          <Button kind="danger" busy={delAction.busy} onClick={() => void handleDelete(c)}>删除</Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={data.page} size={data.size} total={data.total} onPage={setPage} />
        </>
      )}

      {editing && opts && (
        <ContactDialog item={editing.item} opts={opts} onClose={() => setEditing(null)} />
      )}

      {importing && (
        <ImportContactsDialog
          onClose={() => {
            setImporting(false);
            void listQuery.refetch();
            void optsQuery.refetch();
          }}
        />
      )}
    </>
  );
}

function ContactDialog({ item, opts, onClose }: { item?: ContactItem; opts: ContactOptions; onClose: () => void }) {
  const a = useAction('负责人已保存');
  const { v, set, bind, check } = useFields({
    duty: item?.duty ?? opts.duties[0] ?? '片区负责人',
    name: item?.name ?? '',
    userId: item?.userId ? String(item.userId) : '',
    company: item?.company ?? '',
    channel: item?.channel ?? opts.channels[0] ?? '微信',
    contactValue: item?.contactValue ?? '',
    groupUrl: item?.groupUrl ?? '',
    note: item?.note ?? '',
    vendor: item?.vendor ?? '',
    endCustomerId: item?.endCustomerId ? String(item.endCustomerId) : '',
    country: item?.country ?? '',
    siteIds: item?.siteIds ?? [],
    sortOrder: String(item?.sortOrder ?? 0),
    active: item?.active ?? true,
  });

  const filteredSites = v.country
    ? opts.sites.filter((st) => st.country.trim().toLowerCase() === String(v.country).trim().toLowerCase() || (v.siteIds as number[]).includes(st.id))
    : opts.sites;

  const toggleSite = (siteId: number, checked: boolean) => {
    const cur: number[] = v.siteIds ?? [];
    set({ siteIds: checked ? [...new Set([...cur, siteId])] : cur.filter((id) => id !== siteId) });
  };

  const save = async () => {
    const body = {
      duty: v.duty,
      name: v.name,
      userId: idOrNull(v.userId),
      company: v.company,
      channel: v.channel,
      contactValue: v.contactValue,
      groupUrl: v.groupUrl,
      note: v.note,
      vendor: v.vendor,
      endCustomerId: idOrNull(v.endCustomerId),
      country: v.country,
      siteIds: v.siteIds,
      sortOrder: Number(v.sortOrder || 0),
      active: !!v.active,
    };
    const res = await a.run(item ? 'PATCH' : 'POST', item ? `/contacts/${item.id}` : '/contacts', body);
    if (res) onClose();
  };

  return (
    <Dialog title={item ? `修改负责人：${item.name}` : '新增负责人'} wide onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <div className="form-grid">
          <Select label="职责" required {...bind('duty')}>
            {opts.duties.map((d) => <option key={d} value={d}>{d}</option>)}
          </Select>
          <Input label="姓名" required maxLength={100} placeholder="例如：林致远" {...bind('name')} />
          <Select label="关联系统账号" {...bind('userId')}>
            <option value="">不关联账号</option>
            {opts.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}（{u.username}）{u.active ? '' : ' [已停用]'}
              </option>
            ))}
          </Select>
          <Input label="公司" maxLength={100} placeholder="例如：云桥运维服务" {...bind('company')} />
          <Select label="沟通方式" required {...bind('channel')}>
            {opts.channels.map((ch) => <option key={ch} value={ch}>{ch}</option>)}
          </Select>
          <Input label="群名称或联系方式" required maxLength={300} placeholder="例如：新加坡机房运维群 / 邮箱 / 手机号" {...bind('contactValue')} />
          <Input label="群链接" maxLength={1000} wide placeholder="只接受 http:// 或 https:// 开头的网址" {...bind('groupUrl')} />
          <Input label="顺序" type="number" min={-10000} max={10000} hint="同一职责下数字小的排在前面" {...bind('sortOrder')} />
        </div>

        <fieldset>
          <legend>适用范围（不填表示全部适用）</legend>
          <div className="form-grid">
            <Input
              label="厂商名称"
              maxLength={100}
              list="contacts-vendors-list"
              placeholder="留空表示全部厂商"
              {...bind('vendor')}
            />
            <datalist id="contacts-vendors-list">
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
            <label>适用机房（可多选，不选表示所选国家内的全部机房）</label>
            {filteredSites.length === 0 ? (
              <p className="dim">当前没有可选机房。</p>
            ) : (
              <div className="row">
                {filteredSites.map((st) => (
                  <Check
                    key={st.id}
                    label={`${st.name}（${st.code}，${st.country}）`}
                    checked={(v.siteIds as number[]).includes(st.id)}
                    onChange={(e) => toggleSite(st.id, e.target.checked)}
                  />
                ))}
              </div>
            )}
          </div>
        </fieldset>

        <Area label="备注" maxLength={1000} {...bind('note')} />
        <Check label="启用这条负责人记录" {...check('active')} />
      </Form>
    </Dialog>
  );
}

function ImportContactsDialog({ onClose }: { onClose: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [sheet, setSheet] = useState('');
  const [preview, setPreview] = useState<ContactImportPreview | null>(null);
  const [done, setDone] = useState<ContactImportPreview | null>(null);
  const [skipErrors, setSkipErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);

  const buildForm = (picked: File, pickedSheet?: string) => {
    const fd = new FormData();
    if (pickedSheet) fd.append('sheet', pickedSheet);
    fd.append('file', picked);
    return fd;
  };

  const runPreview = async (picked: File, pickedSheet?: string) => {
    setFile(picked);
    setDone(null);
    setSkipErrors(false);
    setError(null);
    setBusy(true);
    try {
      const res = await api<ContactImportPreview>('POST', '/contacts/import/preview', buildForm(picked, pickedSheet));
      setPreview(res);
      setSheet(res.sheet ?? '');
    } catch (e) {
      setPreview(null);
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const runCommit = async () => {
    if (!file || !preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const qs = preview.errors.length > 0 && skipErrors ? '?skipErrors=1' : '';
      const res = await api<ContactImportPreview>('POST', `/contacts/import/commit${qs}`, buildForm(file, sheet || undefined));
      setDone(res);
      toast(`导入完成：新建 ${res.created ?? 0} 条，更新 ${res.updated ?? 0} 条，未变化 ${res.unchanged} 条`);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const writeCount = (preview?.toCreate ?? 0) + (preview?.toUpdate ?? 0);

  return (
    <Dialog title="导入负责人表（.xlsx / CSV）" wide onClose={onClose}>
      <div className="stack">
        <p className="dim">
          支持列：职责、姓名、关联账号、公司、沟通方式、群名称/联系方式、群链接、备注、厂商、最终客户、国家、机房（多个用逗号分隔）、顺序、是否启用。
          系统会先预览校验，不会自动新建机房；同一份文件导入两次不会重复建单。
        </p>

        <div className="row">
          <input
            ref={inputRef}
            type="file"
            accept=".xlsx,.csv"
            disabled={busy}
            aria-label="选择负责人表格文件"
            onChange={(e) => {
              const picked = e.target.files?.[0];
              if (picked) void runPreview(picked);
            }}
          />
          {file && (
            <Button
              kind="quiet"
              disabled={busy}
              onClick={() => {
                setFile(null);
                setPreview(null);
                setDone(null);
                setError(null);
                if (inputRef.current) inputRef.current.value = '';
              }}
            >
              重新选择
            </Button>
          )}
        </div>

        {preview && preview.sheets.length > 1 && (
          <Select
            label="选择工作表"
            value={sheet}
            disabled={busy}
            onChange={(e) => {
              const next = e.target.value;
              setSheet(next);
              if (file) void runPreview(file, next);
            }}
          >
            {preview.sheets.map((sh) => (
              <option key={sh.name} value={sh.name}>{sh.name}（{sh.rows} 行）</option>
            ))}
          </Select>
        )}

        <ErrorNote error={error} />

        {done && (
          <div className="note ok" role="status">
            <span>
              导入完成：新建 <b>{done.created ?? 0}</b> 条，更新 <b>{done.updated ?? 0}</b> 条，未变化 <b>{done.unchanged}</b> 条，跳过错误行 <b>{done.errorRows}</b> 行。
            </span>
          </div>
        )}

        {preview && !done && (
          <>
            <div className="form-grid">
              <div className="panel"><div className="dim">总数据行</div><b className="num">{preview.totalRows}</b></div>
              <div className="panel"><div className="dim">将新建</div><b className="num">{preview.toCreate ?? 0}</b></div>
              <div className="panel"><div className="dim">将更新</div><b className="num">{preview.toUpdate ?? 0}</b></div>
              <div className="panel"><div className="dim">无变化</div><b className="num">{preview.unchanged}</b></div>
              <div className="panel"><div className="dim">错误行</div><b className="num">{preview.errorRows}</b></div>
            </div>

            {preview.unknownColumns.length > 0 && (
              <div className="note">
                <span>以下列未识别，导入时会忽略：{preview.unknownColumns.join('、')}</span>
              </div>
            )}

            {preview.errors.length > 0 && (
              <div className="stack">
                <div className="note warn" role="alert">
                  <span>发现 {preview.errors.length} 处错误（涉及 {preview.errorRows} 行），认不出的职责、国家或机房不会自动新建。</span>
                </div>
                <div className="table-box">
                  <table className="cards">
                    <thead>
                      <tr><th>行号</th><th>列名</th><th>原值</th><th>说明</th></tr>
                    </thead>
                    <tbody>
                      {preview.errors.slice(0, MAX_SHOWN_ERRORS).map((err, i) => (
                        <tr key={i}>
                          <td className="num">{err.row}</td>
                          <td data-l="列名">{err.column}</td>
                          <td data-l="原值" className="mono">{err.value || '—'}</td>
                          <td data-l="说明">{err.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {preview.errors.length > MAX_SHOWN_ERRORS && (
                  <p className="dim">只显示前 {MAX_SHOWN_ERRORS} 条错误，共 {preview.errors.length} 条。</p>
                )}
                <Check
                  label={`我已了解以上错误，同意跳过这 ${preview.errorRows} 行错误数据，只写入其余有效记录`}
                  checked={skipErrors}
                  onChange={(e) => setSkipErrors(e.target.checked)}
                />
              </div>
            )}

            <div className="actions">
              <Button onClick={onClose}>关闭</Button>
              <Button
                kind="primary"
                busy={busy}
                disabled={busy || (preview.errors.length > 0 && !skipErrors) || writeCount === 0}
                onClick={() => void runCommit()}
              >
                {writeCount === 0 ? '没有需要写入的变化' : `确认写入（新建 ${preview.toCreate ?? 0}，更新 ${preview.toUpdate ?? 0}）`}
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
