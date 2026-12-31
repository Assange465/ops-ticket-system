import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../api.ts';
import { useSession } from '../session.tsx';
import { Button, Check, ErrorNote, toast } from '../ui.tsx';

interface ImportErrorItem { row: number; column: string; value: string; message: string }
interface ImportWarningItem { row: number; column: string; message: string }
interface SkippedItem { sr: string; number: string; id: number }
interface ImportResult {
  rows: number;
  tickets: number;
  visits: number;
  newProjects: string[];
  newSites: string[];
  skipped: SkippedItem[];
  errors: ImportErrorItem[];
  warnings: ImportWarningItem[];
  unknownColumns: string[];
  created?: number;
}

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
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [committed, setCommitted] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [agreeSkip, setAgreeSkip] = useState(false);

  if (!session.can.import) {
    return (
      <>
        <h1>导入工单</h1>
        <div className="empty">你没有导入工单的权限。</div>
      </>
    );
  }

  const runPreview = async (picked: File) => {
    setFile(picked);
    setPreview(null);
    setCommitted(null);
    setAgreeSkip(false);
    setError(null);
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', picked);
      const res = await api<ImportResult>('POST', '/import?mode=preview', fd);
      setPreview(res);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const runCommit = async () => {
    if (!file || !preview || busy) return;
    if (preview.errors.length > 0 && !agreeSkip) return;
    setBusy(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const qs = preview.errors.length > 0 ? 'mode=commit&skipErrors=1' : 'mode=commit';
      const res = await api<ImportResult>('POST', `/import?${qs}`, fd);
      setCommitted(res);
      toast(`已成功导入 ${res.created ?? res.tickets} 张工单`);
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
    setPreview(null);
    setCommitted(null);
    setError(null);
    setAgreeSkip(false);
    if (inputRef.current) inputRef.current.value = '';
  };

  const errorTicketCount = preview
    ? new Set(preview.errors.map((e) => e.row)).size
    : 0;

  return (
    <>
      <div className="head">
        <h1>导入工单</h1>
        <a className="btn" href="/api/export">导出工单 (CSV)</a>
      </div>

      <section className="panel stack">
        <div>
          <h2>选择文件</h2>
          <p className="dim">支持 .xlsx 和 CSV（自动识别 UTF-8、UTF-16、GBK），最多 20000 行。选择文件后会自动预览，确认后才写入数据库。</p>
        </div>
        <div className="row">
          <input
            ref={inputRef}
            type="file"
            accept=".xlsx,.csv"
            disabled={busy}
            aria-label="选择要导入的 Excel 或 CSV 文件"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void runPreview(f);
            }}
          />
          {file && (
            <Button kind="quiet" disabled={busy} onClick={resetAll}>重新选择</Button>
          )}
        </div>
        {busy && !committed && <div className="dim" role="status">{preview ? '正在导入，请稍候…' : '正在解析并预览…'}</div>}
        <ErrorNote error={error} />
      </section>

      {committed && (
        <section className="panel stack">
          <div className="note ok" role="status">
            <span>导入完成：新建工单 <strong>{committed.created ?? 0}</strong> 张，上门记录 <strong>{committed.visits}</strong> 条，跳过已有 <strong>{committed.skipped.length}</strong> 张。</span>
          </div>
          <div className="row">
            <Link className="btn primary" to="/tickets">查看工单列表</Link>
            <Button onClick={resetAll}>继续导入其他文件</Button>
          </div>
        </section>
      )}

      {preview && !committed && (
        <section className="panel stack">
          <header>
            <h2>预览结果</h2>
            {(preview.errors.length > 0 || preview.warnings.length > 0) && (
              <Button onClick={() => void copyIssues()}>复制错误和提醒</Button>
            )}
          </header>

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
            <div className="panel">
              <div className="dim">跳过已有 SR</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{preview.skipped.length}</strong>
            </div>
          </div>

          {preview.newProjects.length > 0 && (
            <div className="note">
              <span>将新建项目（{preview.newProjects.length}）：{preview.newProjects.join('、')}</span>
            </div>
          )}

          {preview.newSites.length > 0 && (
            <div className="note">
              <span>将新建机房（{preview.newSites.length}）：{preview.newSites.join('、')}</span>
            </div>
          )}

          {preview.unknownColumns.length > 0 && (
            <div className="note">
              <span>以下列未识别，导入时会被忽略：{preview.unknownColumns.join('、')}</span>
            </div>
          )}

          {preview.skipped.length > 0 && (
            <div className="stack">
              <h3>跳过的已有工单（{preview.skipped.length}）</h3>
              <div className="table">
                <table>
                  <thead>
                    <tr>
                      <th>SR</th>
                      <th>系统单号</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.skipped.map((sk) => (
                      <tr key={sk.sr}>
                        <td className="mono">{sk.sr}</td>
                        <td><Link to={`/tickets/${sk.id}`}>{sk.number}</Link></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {preview.warnings.length > 0 && (
            <div className="stack">
              <h3>提醒（{preview.warnings.length}）</h3>
              <div className="table">
                <table>
                  <thead>
                    <tr>
                      <th>行号</th>
                      <th>列名</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.warnings.map((w, i) => (
                      <tr key={i}>
                        <td className="num">{w.row}</td>
                        <td>{w.column}</td>
                        <td>{w.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {preview.errors.length > 0 && (
            <div className="stack">
              <div className="note warn" role="alert">
                <span>发现 {preview.errors.length} 处错误（涉及约 {errorTicketCount} 行）。出错的 SR 会整张跳过，不会被写入数据库。</span>
              </div>
              <div className="table">
                <table>
                  <thead>
                    <tr>
                      <th>行号</th>
                      <th>列名</th>
                      <th>原值</th>
                      <th>错误说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.errors.map((e, i) => (
                      <tr key={i}>
                        <td className="num">{e.row}</td>
                        <td>{e.column}</td>
                        <td className="mono">{e.value}</td>
                        <td>{e.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Check
                checked={agreeSkip}
                disabled={busy}
                onChange={(e) => setAgreeSkip(e.target.checked)}
                label={`我已了解上述错误，同意跳过出错的工单，只导入其余 ${preview.tickets} 张`}
              />
            </div>
          )}

          <div className="actions">
            <Button
              kind="primary"
              busy={busy}
              disabled={busy || preview.tickets === 0 || (preview.errors.length > 0 && !agreeSkip)}
              onClick={() => void runCommit()}
            >
              {busy ? '导入中…' : `确认导入（${preview.tickets} 张）`}
            </Button>
          </div>
        </section>
      )}
    </>
  );
}
