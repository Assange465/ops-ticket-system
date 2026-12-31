import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, useApi } from '../api.ts';
import { FIELD } from '../dialogs.tsx';
import { fmt, PART, STATUS } from '../format.ts';
import { useSession } from '../session.tsx';
import { Button, Check, ErrorNote, Input, Select, toast } from '../ui.tsx';
import { BatchesTab } from './import/BatchesTab.tsx';
import { CompareTab } from './import/CompareTab.tsx';
import { MultiImport } from './import/MultiImport.tsx';

interface ImportErrorItem { row: number; column: string; value: string; message: string }
interface ImportWarningItem { row: number; column: string; message: string }
interface SkippedItem { sr: string; number: string; id: number }
interface ChangeItem { field: string; from: unknown; to: unknown }
interface UpdatedItem { sr: string; number: string; id: number; changes: ChangeItem[] }
interface ModifiedItem { sr: string; number: string; id: number; reason: string }
interface SheetInfo { name: string; rows: number }
interface ColumnInfo { header: string; field: string | null; autoField: string | null; samples: string[] }
interface PreviousBatch { id: number; filename: string; createdAt: string; userName: string | null; updateMode: boolean; createdCount: number; updatedCount: number }

export interface ImportResult {
  srs: string[];
  rows: number;
  tickets: number;
  visits: number;
  newProjects: string[];
  newSites: string[];
  skipped: SkippedItem[];
  updated: UpdatedItem[];
  modified: ModifiedItem[];
  unchanged: SkippedItem[];
  errors: ImportErrorItem[];
  warnings: ImportWarningItem[];
  unknownColumns: string[];
  failed: number;
  created?: number;
  batchId?: number;
  sheets: SheetInfo[];
  sheet: string | null;
  columns: ColumnInfo[];
  missingMappedColumns: string[];
  hasSr: boolean;
  fileSha256: string;
  previousBatches: PreviousBatch[];
}

const WORD: Record<string, string> = { ...STATUS, ...PART, fixed: '已修好', revisit: '需要再次上门', planned: '已安排', in_progress: '现场处理中', finished: '已离场', approved: '通过' };
const fmtVal = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '空';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return v.join('、') || '空';
  if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v)) return fmt(v);
  return WORD[String(v)] ?? String(v);
};

/** 清单很长时浏览器会卡住，只显示前面一部分 */
export const MAX_SHOWN = 200;
export const More = ({ total }: { total: number }) => total > MAX_SHOWN ? <p className="dim">只显示前 {MAX_SHOWN} 条，共 {total} 条。</p> : null;

const fieldName = (f: string) => {
  const i = f.lastIndexOf('.');
  return i < 0 ? FIELD[f] ?? f : `${f.slice(0, i)} ${FIELD[f.slice(i + 1)] ?? f.slice(i + 1)}`;
};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
}

export function ImportPage() {
  const session = useSession();
  const inputRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<'import' | 'compare' | 'batches'>('import');
  const [file, setFile] = useState<File | null>(null);
  const [many, setMany] = useState<File[]>([]); // 一次选了几个文件
  const [sheet, setSheet] = useState<string>('');
  const [mapping, setMapping] = useState<Record<string, string | null>>({});
  const [dateOrder, setDateOrder] = useState('');
  const [updateMode, setUpdateMode] = useState(false);
  const [templateId, setTemplateId] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [committed, setCommitted] = useState<ImportResult | null>(null);
  const [stale, setStale] = useState(false); // 设置改过但还没重新预览，这时不能写入
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [agreeSkip, setAgreeSkip] = useState(false);

  const tplQuery = useApi<{ fields: { key: string; label: string }[]; rows: { id: number; name: string; mapping: Record<string, string | null> }[] }>(
    session.can.import ? '/import/templates' : null,
  );
  const fields = tplQuery.data?.fields ?? [];
  const templates = tplQuery.data?.rows ?? [];

  if (!session.can.import) {
    return (
      <>
        <h1>导入工单</h1>
        <div className="empty">你没有导入工单的权限。</div>
      </>
    );
  }

  const buildForm = (picked: File, opts: { sheet?: string; mapping?: Record<string, string | null>; update?: boolean; dateOrder?: string }) => {
    const fd = new FormData();
    const payload: Record<string, unknown> = {};
    if (opts.sheet) payload.sheet = opts.sheet;
    if (opts.mapping && Object.keys(opts.mapping).length) payload.mapping = opts.mapping;
    if (opts.update) payload.update = true;
    if (opts.dateOrder ?? dateOrder) payload.dateOrder = opts.dateOrder ?? dateOrder;
    if (Object.keys(payload).length) fd.append('options', JSON.stringify(payload));
    fd.append('file', picked);
    return fd;
  };

  const runPreview = async (
    picked: File,
    opts: { sheet?: string; mapping?: Record<string, string | null>; update?: boolean; dateOrder?: string } = {},
  ) => {
    if (picked !== file) setPreview(null);
    setFile(picked);
    setStale(true);
    setCommitted(null);
    setAgreeSkip(false);
    setError(null);
    setBusy(true);
    try {
      const res = await api<ImportResult>('POST', '/import?mode=preview', buildForm(picked, opts));
      setPreview(res);
      setStale(false);
      setSheet(res.sheet ?? '');
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const runCommit = async () => {
    if (!file || !preview || busy || stale) return;
    if (preview.errors.length > 0 && !agreeSkip) return;
    const totalWrite = preview.tickets + preview.updated.length;
    if (totalWrite === 0) return;
    setBusy(true);
    setError(null);
    try {
      const qs = preview.errors.length > 0 ? 'mode=commit&skipErrors=1' : 'mode=commit';
      const res = await api<ImportResult>('POST', `/import?${qs}`, buildForm(file, {
        sheet: sheet || undefined,
        mapping,
        update: updateMode,
      }));
      setCommitted(res);
      toast(`导入完成：新建 ${res.created ?? 0} 张，更新 ${res.updated.length} 张`);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const tpl = templates.find((t) => String(t.id) === id);
    const nextMap = tpl ? { ...tpl.mapping } : {};
    setMapping(nextMap);
    if (file) void runPreview(file, { sheet: sheet || undefined, mapping: nextMap, update: updateMode });
  };

  const saveTemplate = async () => {
    if (!templateName.trim()) {
      setError(new Error('请填写模板名称'));
      return;
    }
    const effectiveMapping: Record<string, string | null> = {};
    if (preview) {
      for (const col of preview.columns) {
        effectiveMapping[col.header] = Object.prototype.hasOwnProperty.call(mapping, col.header)
          ? mapping[col.header]
          : col.field;
      }
    } else {
      Object.assign(effectiveMapping, mapping);
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await api<{ id: number }>('POST', '/import/templates', {
        name: templateName.trim(),
        mapping: effectiveMapping,
      });
      setTemplateName('');
      setTemplateId(String(saved.id));
      await tplQuery.refetch();
      toast('列对应模板已保存');
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const deleteTemplate = async () => {
    if (!templateId) return;
    setBusy(true);
    setError(null);
    try {
      await api('DELETE', `/import/templates/${templateId}`);
      setTemplateId('');
      await tplQuery.refetch();
      toast('模板已删除');
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const copyIssues = async () => {
    if (!preview) return;
    const lines: string[] = [];
    if (preview.errors.length) {
      lines.push('【错误】');
      for (const e of preview.errors) {
        lines.push(`第 ${e.row} 行 [${e.column}]${e.value ? ` 值「${e.value}」` : ''}：${e.message}`);
      }
    }
    if (preview.warnings.length) {
      lines.push('【提醒】');
      for (const w of preview.warnings) {
        lines.push(`第 ${w.row} 行 [${w.column}]：${w.message}`);
      }
    }
    const ok = await copyText(lines.join('\n'));
    toast(ok ? '已复制错误和提醒' : '复制失败，请手动复制');
  };

  const resetAll = () => {
    setFile(null);
    setMany([]);
    setSheet('');
    setMapping({});
    setPreview(null);
    setCommitted(null);
    setError(null);
    setAgreeSkip(false);
    if (inputRef.current) inputRef.current.value = '';
  };

  const setColumnField = (header: string, value: string) => {
    setMapping((prev) => ({ ...prev, [header]: value || null }));
    setStale(true);
  };

  const currentMapping = { ...mapping };
  const totalWrite = preview ? preview.tickets + preview.updated.length : 0;

  return (
    <>
      <div className="head">
        <h1>数据迁移与导入</h1>
        <a className="btn" href="/api/export">导出工单 (CSV)</a>
      </div>

      <nav className="tabs" aria-label="导入功能">
        <button type="button" aria-selected={tab === 'import'} onClick={() => setTab('import')}>数据导入</button>
        <button type="button" aria-selected={tab === 'compare'} onClick={() => setTab('compare')}>新旧核对</button>
        <button type="button" aria-selected={tab === 'batches'} onClick={() => setTab('batches')}>导入记录</button>
      </nav>

      {tab === 'import' && many.length > 0 && <MultiImport key={many.map((f) => f.name + f.lastModified).join()} files={many} onReset={resetAll} onSingle={(f, sheetName) => { setMany([]); setMapping({}); setTemplateId(''); void runPreview(f, { sheet: sheetName, update: updateMode }); }} />}

      {tab !== 'batches' && !(tab === 'import' && many.length > 0) && (
        <section className="panel stack">
          <div>
            <h2>选择文件</h2>
            <p className="dim">支持 .xlsx（可选工作表）和 CSV（自动识别 UTF-8、UTF-16、GBK），最多 20000 行。可以一次选几个文件，最多 10 个。选择文件后会自动预览，确认后才写入数据库。没有截止时间的未结单工单，按项目和客户的 SLA 规则计算。</p>
          </div>
          <div className="row">
            <input
              ref={inputRef}
              type="file"
              accept=".xlsx,.csv"
              multiple={tab === 'import'}
              disabled={busy}
              aria-label="选择要导入的 Excel 或 CSV 文件"
              onChange={(e) => {
                const list = [...(e.target.files ?? [])];
                const f = list[0];
                if (list.length > 10) setError(new Error('一次最多选 10 个文件'));
                else if (list.length > 1) { setFile(null); setPreview(null); setCommitted(null); setError(null); setMany(list); } else if (f) {
                  setMapping({});
                  setSheet('');
                  setTemplateId('');
                  void runPreview(f, { update: updateMode });
                }
              }}
            />
            {file && (
              <Button kind="quiet" disabled={busy} onClick={resetAll}>重新选择</Button>
            )}
          </div>
          {preview && preview.sheets.length > 1 && (
            <div className="grid">
              <Select
                label="选择工作表"
                value={sheet}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value;
                  setSheet(next);
                  if (file) void runPreview(file, { sheet: next, mapping, update: updateMode });
                }}
              >
                {preview.sheets.map((s) => (
                  <option key={s.name} value={s.name}>{s.name}（{s.rows} 行）</option>
                ))}
              </Select>
            </div>
          )}
          <div className="grid">
            <Select
              label="12/05/2026 这类日期怎么读"
              value={dateOrder}
              disabled={busy}
              onChange={(e) => {
                setDateOrder(e.target.value);
                if (file) void runPreview(file, { sheet: sheet || undefined, mapping, update: updateMode, dateOrder: e.target.value });
              }}
            >
              <option value="">自动判断，分不清的列为错误</option>
              <option value="dmy">日在前，读作 5 月 12 日</option>
              <option value="mdy">月在前，读作 12 月 5 日</option>
            </Select>
          </div>
          {tab === 'import' && (
            <Check
              checked={updateMode}
              disabled={busy}
              onChange={(e) => {
                const checked = e.target.checked;
                setUpdateMode(checked);
                if (file) void runPreview(file, { sheet: sheet || undefined, mapping, update: checked });
              }}
              label="同时更新以前导入的工单。在这里改过的不会被覆盖，空单元格不清除已有内容"
            />
          )}
          {busy && !committed && <div className="dim" role="status">{preview ? '正在处理，请稍候…' : '正在解析并预览…'}</div>}
          <ErrorNote error={error} />
        </section>
      )}

      {tab === 'compare' && (
        <CompareTab key={`${file?.name}-${file?.lastModified}-${sheet}-${dateOrder}`} file={file} options={{ sheet: sheet || undefined, mapping: currentMapping, dateOrder: dateOrder || undefined }} />
      )}

      {tab === 'batches' && <BatchesTab />}

      {tab === 'import' && committed && (
        <section className="panel stack">
          <div className="note ok" role="status">
            <span>
              导入完成：新建工单 <strong>{committed.created ?? 0}</strong> 张，
              更新 <strong>{committed.updated.length}</strong> 张，
              未变化 <strong>{committed.unchanged.length}</strong> 张，
              已改过跳过 <strong>{committed.modified.length}</strong> 张，
              跳过非导入 <strong>{committed.skipped.length}</strong> 张。
            </span>
          </div>
          <div className="row">
            <Link className="btn primary" to="/tickets">查看工单列表</Link>
            <Button onClick={() => setTab('batches')}>查看导入记录</Button>
            <Button onClick={resetAll}>继续导入其他文件</Button>
          </div>
        </section>
      )}

      {tab === 'import' && preview && !committed && (
        <section className="panel stack">
          <header>
            <h2>预览结果</h2>
            {(preview.errors.length > 0 || preview.warnings.length > 0) && (
              <Button onClick={() => void copyIssues()}>复制错误和提醒</Button>
            )}
          </header>

          {preview.previousBatches.length > 0 && (
            <div className="note warn" role="alert">
              <span>
                提醒：相同内容的文件已在 {fmt(preview.previousBatches[0].createdAt)}
                （{preview.previousBatches[0].userName ?? '系统'}，{preview.previousBatches[0].filename}）导入过。
              </span>
            </div>
          )}

          {preview.missingMappedColumns.length > 0 && (
            <div className="note warn" role="alert">
              <span>提醒：当前模板中的以下列在文件中不存在：{preview.missingMappedColumns.join('、')}</span>
            </div>
          )}

          <details open={!preview.hasSr || preview.missingMappedColumns.length > 0}>
            <summary><b>列对应设置与模板</b>（共 {preview.columns.length} 列）</summary>
            <div className="stack" style={{ marginTop: 12 }}>
              <div className="grid">
                <Select label="选用已保存模板" value={templateId} onChange={(e) => applyTemplate(e.target.value)}>
                  <option value="">不选用模板（自动识别）</option>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </Select>
                <Input label="另存为模板名称" placeholder="例如：旧系统月度导出" value={templateName} onChange={(e) => setTemplateName(e.target.value)} />
              </div>
              <div className="row">
                <Button busy={busy} onClick={() => void saveTemplate()}>保存当前对应为模板</Button>
                {templateId && <Button kind="danger" busy={busy} onClick={() => void deleteTemplate()}>删除选中模板</Button>}
                {file && (
                  <Button kind="primary" busy={busy} onClick={() => void runPreview(file, { sheet: sheet || undefined, mapping, update: updateMode })}>
                    按当前对应重新预览
                  </Button>
                )}
              </div>
              <div className="table">
                <table className="cards">
                  <thead><tr><th>表头</th><th>对应字段</th><th>前 3 个非空值</th></tr></thead>
                  <tbody>
                    {preview.columns.map((col, i) => {
                      const val = Object.prototype.hasOwnProperty.call(mapping, col.header)
                        ? (mapping[col.header] ?? '')
                        : (col.field ?? '');
                      return (
                        <tr key={`${i}-${col.header}`}>
                          <td><b>{col.header}</b></td>
                          <td data-l="对应字段">
                            <select
                              aria-label={`列 ${col.header} 对应的字段`}
                              value={val}
                              onChange={(e) => setColumnField(col.header, e.target.value)}
                            >
                              <option value="">忽略此列</option>
                              {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                            </select>
                          </td>
                          <td data-l="示例值" className="dim">{col.samples.join(' / ') || '（无数据）'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </details>

          <div className="grid">
            <div className="panel">
              <div className="dim">表格行数</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{preview.rows}</strong>
            </div>
            <div className="panel">
              <div className="dim">将新建工单</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{preview.tickets}</strong>
            </div>
            <div className="panel">
              <div className="dim">将新建上门</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{preview.visits}</strong>
            </div>
            {updateMode && (
              <>
                <div className="panel">
                  <div className="dim">将更新工单</div>
                  <strong style={{ fontSize: 'var(--xl)' }}>{preview.updated.length}</strong>
                </div>
                <div className="panel">
                  <div className="dim">无变化</div>
                  <strong style={{ fontSize: 'var(--xl)' }}>{preview.unchanged.length}</strong>
                </div>
                <div className="panel">
                  <div className="dim">已改过跳过</div>
                  <strong style={{ fontSize: 'var(--xl)' }}>{preview.modified.length}</strong>
                </div>
              </>
            )}
            <div className="panel">
              <div className="dim">跳过已有 SR</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{preview.skipped.length}</strong>
            </div>
          </div>

          {preview.newProjects.length > 0 && (
            <div className="note"><span>将新建项目（{preview.newProjects.length}）：{preview.newProjects.join('、')}</span></div>
          )}

          {preview.newSites.length > 0 && (
            <div className="note"><span>将新建机房（{preview.newSites.length}）：{preview.newSites.join('、')}</span></div>
          )}

          {preview.unknownColumns.length > 0 && (
            <div className="note"><span>以下列未映射，导入时会被忽略：{preview.unknownColumns.join('、')}</span></div>
          )}

          {preview.updated.length > 0 && (
            <div className="stack">
              <h3>将更新的工单（{preview.updated.length}）</h3>
              <div className="table">
                <table className="cards">
                  <thead><tr><th>SR</th><th>系统单号</th><th>变更明细</th></tr></thead>
                  <tbody>
                    {preview.updated.slice(0, MAX_SHOWN).map((u) => (
                      <tr key={u.id}>
                        <td className="mono">{u.sr}</td>
                        <td data-l="系统单号"><Link to={`/tickets/${u.id}`}>{u.number}</Link></td>
                        <td data-l="变更明细">
                          <ul>
                            {u.changes.map((c, i) => (
                              <li key={i}>{fieldName(c.field)}：{c.from !== null && `${fmtVal(c.from)}，改为 `}{fmtVal(c.to)}</li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={preview.updated.length} />
            </div>
          )}

          {preview.modified.length > 0 && (
            <div className="stack">
              <h3>跳过（需人工处理：{preview.modified.length}）</h3>
              <div className="table">
                <table className="cards">
                  <thead><tr><th>SR</th><th>系统单号</th><th>原因</th></tr></thead>
                  <tbody>
                    {preview.modified.slice(0, MAX_SHOWN).map((m) => (
                      <tr key={m.id}>
                        <td className="mono">{m.sr}</td>
                        <td data-l="系统单号"><Link to={`/tickets/${m.id}`}>{m.number}</Link></td>
                        <td data-l="原因">{m.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={preview.modified.length} />
            </div>
          )}

          {preview.skipped.length > 0 && (
            <div className="stack">
              <h3>跳过的已有工单（{preview.skipped.length}）</h3>
              <div className="table">
                <table>
                  <thead><tr><th>SR</th><th>系统单号</th></tr></thead>
                  <tbody>
                    {preview.skipped.slice(0, MAX_SHOWN).map((sk) => (
                      <tr key={sk.sr}>
                        <td className="mono">{sk.sr}</td>
                        <td><Link to={`/tickets/${sk.id}`}>{sk.number}</Link></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={preview.skipped.length} />
            </div>
          )}

          {preview.warnings.length > 0 && (
            <div className="stack">
              <h3>提醒（{preview.warnings.length}）</h3>
              <div className="table">
                <table className="cards">
                  <thead><tr><th>行号</th><th>列名</th><th>说明</th></tr></thead>
                  <tbody>
                    {preview.warnings.slice(0, MAX_SHOWN).map((w, i) => (
                      <tr key={i}>
                        <td className="num">{w.row}</td>
                        <td data-l="列名">{w.column}</td>
                        <td data-l="说明">{w.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={preview.warnings.length} />
            </div>
          )}

          {preview.errors.length > 0 && (
            <div className="stack">
              <div className="note warn" role="alert">
                <span>发现 {preview.errors.length} 处错误。有 {preview.failed} 张工单会整张跳过，不会写入。</span>
              </div>
              <div className="table">
                <table className="cards">
                  <thead><tr><th>行号</th><th>列名</th><th>原值</th><th>错误说明</th></tr></thead>
                  <tbody>
                    {preview.errors.slice(0, MAX_SHOWN).map((e, i) => (
                      <tr key={i}>
                        <td className="num">{e.row}</td>
                        <td data-l="列名">{e.column}</td>
                        <td data-l="原值" className="mono">{e.value}</td>
                        <td data-l="错误说明">{e.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={preview.errors.length} />
              <Check
                checked={agreeSkip}
                disabled={busy}
                onChange={(e) => setAgreeSkip(e.target.checked)}
                label={`我已了解上述错误，同意跳过出错的工单，只处理其余 ${totalWrite} 张`}
              />
            </div>
          )}

          {stale && !busy && <div className="note warn" role="status"><span>列对应或选项改过了，请先点“按当前对应重新预览”，再写入。</span></div>}
          <div className="actions">
            <Button
              kind="primary"
              busy={busy}
              disabled={busy || stale || !preview.hasSr || totalWrite === 0 || (preview.errors.length > 0 && !agreeSkip)}
              onClick={() => void runCommit()}
            >
              {busy ? '导入中…' : `确认写入（新建 ${preview.tickets}，更新 ${preview.updated.length}）`}
            </Button>
          </div>
        </section>
      )}
    </>
  );
}
