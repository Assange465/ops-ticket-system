import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../../api.ts';
import { fmt } from '../../format.ts';
import { Button, ErrorNote, toast } from '../../ui.tsx';
import { MAX_SHOWN, More } from '../Import.tsx';

interface CompareDiffItem {
  sr: string;
  ticketId: number;
  number: string;
  field: string;
  fieldLabel: string;
  fileValue: string;
  systemValue: string;
}

interface CompareSlaSummary {
  met: number;
  missed: number;
  overdue: number;
  exempt: number;
  none: number;
  rate: number | null;
}

interface CompareResult {
  sheet: string | null;
  fileSrCount: number;
  matchedCount: number;
  dateRange: { from: string | null; to: string | null };
  onlyInFile: string[];
  onlyInSystem: { id: number; number: string; sr: string; reportedAt: string }[];
  diffs: CompareDiffItem[];
  fileSla: CompareSlaSummary;
  systemSla: CompareSlaSummary;
}

const pct = (r: number | null) => (r === null ? '无数据' : `${(r * 100).toFixed(1)}%`);

export function CompareTab({
  file,
  options,
}: {
  file: File | null;
  options: { sheet?: string; mapping?: Record<string, string | null>; dateOrder?: string };
}) {
  const [result, setResult] = useState<CompareResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const buildForm = () => {
    const fd = new FormData();
    const opts: Record<string, unknown> = {};
    if (options.sheet) opts.sheet = options.sheet;
    if (options.dateOrder) opts.dateOrder = options.dateOrder;
    if (options.mapping && Object.keys(options.mapping).length) opts.mapping = options.mapping;
    if (Object.keys(opts).length) fd.append('options', JSON.stringify(opts));
    fd.append('file', file!);
    return fd;
  };

  const runCompare = async () => {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/import/compare', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-requested-with': 'ops' },
        body: buildForm(),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? '核对失败');
      setResult(data);
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  const downloadCsv = async () => {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/import/compare?format=csv', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-requested-with': 'ops' },
        body: buildForm(),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? '下载失败');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '核对差异清单.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast('已开始下载差异清单 CSV');
    } catch (e) {
      setError(e as Error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel stack">
      <header>
        <h2>新旧系统数据核对</h2>
        <div className="row">
          <Button kind="primary" busy={busy} disabled={!file || busy} onClick={() => void runCompare()}>
            {busy ? '正在核对…' : '开始核对'}
          </Button>
          {result && (
            <Button disabled={!file || busy} onClick={() => void downloadCsv()}>
              下载差异清单（CSV）
            </Button>
          )}
        </div>
      </header>

      {!file && <p className="dim">请先在上方选择一个旧系统导出的 .xlsx 或 CSV 文件。</p>}
      <ErrorNote error={error} />

      {result && (
        <div className="stack">
          <div className="form-grid">
            <div className="panel">
              <div className="dim">文件 SR 数</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{result.fileSrCount}</strong>
            </div>
            <div className="panel">
              <div className="dim">系统匹配数</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{result.matchedCount}</strong>
            </div>
            <div className="panel">
              <div className="dim">只在文件里有</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{result.onlyInFile.length}</strong>
            </div>
            <div className="panel">
              <div className="dim">只在系统里有</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{result.onlyInSystem.length}</strong>
            </div>
            <div className="panel">
              <div className="dim">字段差异</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{result.diffs.length}</strong>
            </div>
            <div className="panel">
              <div className="dim">文件 SLA 达成率</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{pct(result.fileSla.rate)}</strong>
              <div><small>达成 {result.fileSla.met}，未达成 {result.fileSla.missed}，超时 {result.fileSla.overdue}</small></div>
            </div>
            <div className="panel">
              <div className="dim">系统 SLA 达成率</div>
              <strong style={{ fontSize: 'var(--xl)' }}>{pct(result.systemSla.rate)}</strong>
              <div><small>达成 {result.systemSla.met}，未达成 {result.systemSla.missed}，超时 {result.systemSla.overdue}</small></div>
            </div>
          </div>

          {result.dateRange.from && result.dateRange.to && (
            <p className="dim">
              “只在系统里有”的导入工单按报修时间范围 {fmt(result.dateRange.from)} 至 {fmt(result.dateRange.to)} 限定。
            </p>
          )}

          {result.onlyInFile.length === 0 && result.onlyInSystem.length === 0 && result.diffs.length === 0 && (
            <div className="note ok" role="status"><span>核对完成：两边数据完全一致，没有差异。</span></div>
          )}

          {result.onlyInFile.length > 0 && (
            <div className="stack">
              <h3>只在文件里有的 SR（{result.onlyInFile.length}）</h3>
              <div className="note warn">
                <span className="mono pre">{result.onlyInFile.slice(0, MAX_SHOWN).join('、')}</span>
              </div>
              <More total={result.onlyInFile.length} />
            </div>
          )}

          {result.onlyInSystem.length > 0 && (
            <div className="stack">
              <h3>只在系统里有的导入工单（{result.onlyInSystem.length}）</h3>
              <div className="table-box">
                <table className="cards">
                  <thead><tr><th>SR</th><th>系统单号</th><th>报修时间</th></tr></thead>
                  <tbody>
                    {result.onlyInSystem.slice(0, MAX_SHOWN).map((item) => (
                      <tr key={item.id}>
                        <td className="mono">{item.sr}</td>
                        <td data-l="系统单号"><Link to={`/tickets/${item.id}`}>{item.number}</Link></td>
                        <td data-l="报修时间" className="num">{fmt(item.reportedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={result.onlyInSystem.length} />
            </div>
          )}

          {result.diffs.length > 0 && (
            <div className="stack">
              <h3>两边都有但字段不一致（{result.diffs.length}）</h3>
              <div className="table-box">
                <table className="cards">
                  <thead><tr><th>SR</th><th>系统单号</th><th>字段</th><th>文件值</th><th>系统值</th></tr></thead>
                  <tbody>
                    {result.diffs.slice(0, MAX_SHOWN).map((d, i) => (
                      <tr key={`${d.sr}-${d.field}-${i}`}>
                        <td className="mono">{d.sr}</td>
                        <td data-l="系统单号"><Link to={`/tickets/${d.ticketId}`}>{d.number}</Link></td>
                        <td data-l="字段">{d.fieldLabel}</td>
                        <td data-l="文件值">{d.fileValue || '空'}</td>
                        <td data-l="系统值">{d.systemValue || '空'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <More total={result.diffs.length} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
