import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useApi } from '../api.ts';
import { hours } from '../crewData.ts';
import { addDays, today } from '../format.ts';
import { Button, ErrorNote, Input, Loading, Select, toast } from '../ui.tsx';
import './reports.css';

interface NameCount { name: string; n: number }
interface VendorStat { name: string; n: number; slaRate: number | null }
interface EngineerStat { name: string; visits: number; revisits: number; minutes: number }
interface WeekStat { start: string; total: number; slaRate: number | null }
interface StatsData {
  total: number;
  closed: number;
  open: number;
  sla: { met: number; missed: number; overdue: number; exempt: number; none: number };
  slaRate: number | null;
  revisitRate: number | null;
  avgCloseHours: number | null;
  overtime: NameCount[];
  faults: NameCount[];
  vendors: VendorStat[];
  engineers: EngineerStat[];
  weeks: WeekStat[];
}

interface CatalogProject { id: number; name: string; vendor: string; active: boolean }
interface CatalogData { projects: CatalogProject[]; vendors: string[] }

const fmtPct = (v: number | null | undefined) => (v === null || v === undefined ? '无数据' : `${(v * 100).toFixed(1)}%`);
const fmtHours = (v: number | null | undefined) => (v === null || v === undefined ? '无数据' : `${v.toFixed(1)} 小时`);
const shortWeek = (day: string) => day.slice(5);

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

function ChartCard({
  title,
  wide,
  detail,
  chart,
  table,
}: {
  title: string;
  wide?: boolean;
  detail?: ReactNode;
  chart: ReactNode;
  table: ReactNode;
}) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <section className={`panel chart-card ${wide ? 'wide' : ''}`}>
      <header>
        <h2>{title}</h2>
        <Button kind="quiet" onClick={() => setView(view === 'chart' ? 'table' : 'chart')}>
          {view === 'chart' ? '切换表格' : '切换图表'}
        </Button>
      </header>
      {view === 'chart' ? (
        <>
          {chart}
          <div className="chart-detail" aria-live="polite">
            {detail ?? '点按图形、移上鼠标或用键盘切换焦点可查看详情。'}
          </div>
        </>
      ) : (
        <div className="table">{table}</div>
      )}
    </section>
  );
}

/**
 * 按容器的实际宽度画图，1 个单位就是 1 像素，字号在任何屏幕上都一样大。
 * 周数太多放不下时，图在框内横向滚动，先显示最近几周。
 */
function useChartWidth(needed: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setBox(el.clientWidth);
    measure();
    const ob = new ResizeObserver(measure);
    ob.observe(el);
    return () => ob.disconnect();
  }, []);
  const width = Math.max(box, needed);
  useLayoutEffect(() => { if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth; }, [width]);
  return { ref, width };
}

function WeeklyVolumeChart({ weeks }: { weeks: WeekStat[] }) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(1, ...weeks.map((w) => w.total));
  const { ref, width: chartW } = useChartWidth(weeks.length * 44 + 48);
  const chartH = 220;
  const padTop = 26;
  const padBottom = 42;
  const padLeft = 24;
  const padRight = 24;
  const innerW = chartW - padLeft - padRight;
  const innerH = chartH - padTop - padBottom;
  const step = innerW / Math.max(1, weeks.length);
  const barW = Math.min(34, Math.max(12, step * 0.62));
  const focused = active !== null ? weeks[active] : null;

  return (
    <ChartCard
      title="每周工单数"
      wide
      detail={
        focused ? (
          <>
            <strong>{focused.start} 起这一周</strong>：工单 {focused.total} 张，SLA 达成率 {fmtPct(focused.slaRate)}
          </>
        ) : undefined
      }
      chart={
        !weeks.length ? (
          <div className="chart-empty">当前范围没有周数据</div>
        ) : (
          <div className="chart-svg-wrap" ref={ref}>
            <svg
              className="chart-svg"
              width={chartW}
              height={chartH}
              role="img"
              aria-label="每周工单数柱状图"
            >
              <line x1={padLeft} y1={padTop + innerH} x2={chartW - padRight} y2={padTop + innerH} stroke="var(--line-strong)" />
              {weeks.map((w, i) => {
                const cx = padLeft + step * i + step / 2;
                const h = w.total > 0 ? Math.max(3, (w.total / max) * innerH) : 0;
                const y = padTop + innerH - h;
                return (
                  <g
                    key={w.start}
                    className="chart-bar-hit"
                    tabIndex={0}
                    role="button"
                    aria-label={`${w.start} 起这一周，共 ${w.total} 张工单`}
                    onMouseEnter={() => setActive(i)}
                    onFocus={() => setActive(i)}
                    onMouseLeave={() => setActive(null)}
                    onBlur={() => setActive(null)}
                  >
                    <rect x={padLeft + step * i} y={padTop} width={step} height={innerH + 22} fill="transparent" />
                    <rect
                      className="chart-bar"
                      x={cx - barW / 2}
                      y={y}
                      width={barW}
                      height={h}
                      rx={3}
                      fill="var(--brand)"
                    />
                    <text
                      x={cx}
                      y={Math.max(14, y - 6)}
                      textAnchor="middle"
                      fontSize="12"
                      fill="var(--ink)"
                    >
                      {w.total}
                    </text>
                                        <text
                      x={cx}
                      y={chartH - 14}
                      textAnchor="middle"
                      fontSize="12"
                      fill="var(--dim)"
                    >
                      {shortWeek(w.start)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )
      }
      table={
        <table>
          <thead>
            <tr>
              <th>起始周一</th>
              <th>工单数</th>
            </tr>
          </thead>
          <tbody>
            {weeks.map((w) => (
              <tr key={w.start}>
                <td className="num">{w.start}</td>
                <td className="num">{w.total}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    />
  );
}

function WeeklySlaChart({ weeks }: { weeks: WeekStat[] }) {
  const [active, setActive] = useState<number | null>(null);
  const hasAnyRate = weeks.some((w) => w.slaRate !== null);
  const { ref, width: chartW } = useChartWidth(weeks.length * 44 + 66);
  const chartH = 220;
  const padTop = 26;
  const padBottom = 42;
  const padLeft = 42;
  const padRight = 24;
  const innerW = chartW - padLeft - padRight;
  const innerH = chartH - padTop - padBottom;
  const step = innerW / Math.max(1, weeks.length);
  const focused = active !== null ? weeks[active] : null;

  const segments: string[] = [];
  let current: string[] = [];
  weeks.forEach((w, i) => {
    if (w.slaRate === null) {
      if (current.length) {
        segments.push(current.join(' '));
        current = [];
      }
      return;
    }
    const x = padLeft + step * i + step / 2;
    const y = padTop + innerH * (1 - w.slaRate);
    current.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (current.length) segments.push(current.join(' '));

  const ticks = [0, 0.5, 1];

  return (
    <ChartCard
      title="每周 SLA 达成率"
      wide
      detail={
        focused ? (
          <>
            <strong>{focused.start} 起这一周</strong>：SLA 达成率 {fmtPct(focused.slaRate)}（当周工单 {focused.total} 张）
          </>
        ) : undefined
      }
      chart={
        !hasAnyRate ? (
          <div className="chart-empty">无数据：当前范围内没有可计入 SLA 分母的工单</div>
        ) : (
          <div className="chart-svg-wrap" ref={ref}>
            <svg
              className="chart-svg"
              width={chartW}
              height={chartH}
              role="img"
              aria-label="每周 SLA 达成率折线图"
            >
              {ticks.map((t) => {
                const y = padTop + innerH * (1 - t);
                return (
                  <g key={t}>
                    <line x1={padLeft} y1={y} x2={chartW - padRight} y2={y} stroke="var(--line)" strokeDasharray={t === 0 ? undefined : '4 4'} />
                    <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="12" fill="var(--dim)">
                      {Math.round(t * 100)}%
                    </text>
                  </g>
                );
              })}
              {segments.map((pts, idx) => (
                <polyline
                  key={idx}
                  points={pts}
                  fill="none"
                  stroke="var(--brand)"
                  strokeWidth="2.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
              {weeks.map((w, i) => {
                const cx = padLeft + step * i + step / 2;
                const cy = w.slaRate !== null ? padTop + innerH * (1 - w.slaRate) : null;
                return (
                  <g
                    key={w.start}
                    className="chart-dot-hit"
                    tabIndex={0}
                    role="button"
                    aria-label={`${w.start} 起这一周，SLA 达成率 ${fmtPct(w.slaRate)}`}
                    onMouseEnter={() => setActive(i)}
                    onFocus={() => setActive(i)}
                    onMouseLeave={() => setActive(null)}
                    onBlur={() => setActive(null)}
                  >
                    <rect x={padLeft + step * i} y={padTop} width={step} height={innerH + 22} fill="transparent" />
                    {cy !== null && (
                      <>
                        <circle
                          className="chart-dot-ring"
                          cx={cx}
                          cy={cy}
                          r={8}
                          fill="transparent"
                          opacity={0}
                        />
                        <circle cx={cx} cy={cy} r={4.5} fill="var(--brand)" />
                        <text
                          x={cx}
                          y={Math.max(14, cy - 9)}
                          textAnchor="middle"
                          fontSize="12"
                          fill="var(--ink)"
                        >
                          {`${Math.round(w.slaRate! * 100)}%`}
                        </text>
                      </>
                    )}
                                        <text x={cx} y={chartH - 14} textAnchor="middle" fontSize="12" fill="var(--dim)">
                      {shortWeek(w.start)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )
      }
      table={
        <table>
          <thead>
            <tr>
              <th>起始周一</th>
              <th>SLA 达成率</th>
              <th>当周工单数</th>
            </tr>
          </thead>
          <tbody>
            {weeks.map((w) => (
              <tr key={w.start}>
                <td className="num">{w.start}</td>
                <td className="num">{fmtPct(w.slaRate)}</td>
                <td className="num">{w.total}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    />
  );
}

function HorizontalBarCard({
  title,
  emptyText,
  items,
  tableHead,
  renderRow,
}: {
  title: string;
  emptyText: string;
  items: { key: string; name: string; value: number; valueText: ReactNode; detail: ReactNode }[];
  tableHead: ReactNode;
  renderRow: (key: string, idx: number) => ReactNode;
}) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(1, ...items.map((x) => x.value));
  const focused = active !== null ? items[active] : null;

  return (
    <ChartCard
      title={title}
      detail={focused?.detail}
      chart={
        !items.length ? (
          <div className="chart-empty">{emptyText}</div>
        ) : (
          <ul className="hbar-list">
            {items.map((item, i) => (
              <li
                key={item.key}
                className="hbar-row"
                tabIndex={0}
                onMouseEnter={() => setActive(i)}
                onFocus={() => setActive(i)}
                onMouseLeave={() => setActive(null)}
                onBlur={() => setActive(null)}
              >
                <span className="hbar-name">{item.name}</span>
                <div className="hbar-track" aria-hidden>
                  <div
                    className={`hbar-fill ${item.value === 0 ? 'zero' : ''}`}
                    style={{ width: `${(item.value / max) * 100}%` }}
                  />
                </div>
                <span className="hbar-val">{item.valueText}</span>
              </li>
            ))}
          </ul>
        )
      }
      table={
        !items.length ? (
          <div className="chart-empty">{emptyText}</div>
        ) : (
          <table>
            <thead>{tableHead}</thead>
            <tbody>{items.map((item, i) => renderRow(item.key, i))}</tbody>
          </table>
        )
      }
    />
  );
}

export function Reports() {
  const [params, setParams] = useSearchParams();
  const defaultTo = useMemo(() => today(), []);
  const defaultFrom = useMemo(() => addDays(defaultTo, -29), [defaultTo]);

  const from = params.get('from') || defaultFrom;
  const to = params.get('to') || defaultTo;
  const vendor = params.get('vendor') || '';
  const project = params.get('project') || '';

  const catalog = useApi<CatalogData>('/catalog');
  const queryUrl = useMemo(() => {
    const sp = new URLSearchParams({ from, to });
    if (vendor) sp.set('vendor', vendor);
    if (project) sp.set('project', project);
    return `/stats?${sp.toString()}`;
  }, [from, to, vendor, project]);

  const { data, isLoading, error, refetch } = useApi<StatsData>(queryUrl, { keep: true });

  const updateFilter = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    if (!next.get('from')) next.set('from', from);
    if (!next.get('to')) next.set('to', to);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };

  const projects = (catalog.data?.projects ?? []).filter((p) => !vendor || p.vendor === vendor);
  const vendors = catalog.data?.vendors ?? [];

  const handleCopy = async () => {
    if (!data) return;
    const projectName = project ? (catalog.data?.projects.find((p) => String(p.id) === project)?.name ?? `项目 #${project}`) : '';
    const scope = [
      `${from} 至 ${to}`,
      vendor ? `厂商：${vendor}` : '',
      projectName ? `项目：${projectName}` : '',
    ].filter(Boolean).join('，');
    const lines = [
      `【运维工单统计汇总】${scope}`,
      `工单总数 ${data.total} 张，已结单 ${data.closed} 张，进行中 ${data.open} 张。`,
      `SLA 达成率：${fmtPct(data.slaRate)}（达成 ${data.sla.met}，未达成 ${data.sla.missed}，超时未结 ${data.sla.overdue}，豁免 ${data.sla.exempt}）。`,
      `二次上门率：${fmtPct(data.revisitRate)}；平均结单耗时：${fmtHours(data.avgCloseHours)}。`,
    ];
    if (data.overtime.length) lines.push(`主要超时原因：${data.overtime.slice(0, 3).map((x) => `${x.name} ${x.n} 张`).join('、')}。`);
    if (data.faults.length) lines.push(`高频故障类型：${data.faults.slice(0, 3).map((x) => `${x.name} ${x.n} 张`).join('、')}。`);
    const ok = await copyText(lines.join('\n'));
    toast(ok ? '已复制文字汇总' : '复制失败，请手动复制');
  };

  return (
    <>
      <div className="head">
        <h1>统计</h1>
        <div className="row"><a className="btn" href={'/api' + queryUrl.replace('/stats?', '/stats/export?')}>导出 Excel</a>
          <Button onClick={() => void handleCopy()} disabled={!data}>复制文字汇总</Button></div>
      </div>

      <section className="panel">
        <div className="reports-filters">
          <Input
            type="date"
            label="开始日期"
            value={from}
            max={to}
            onChange={(e) => updateFilter({ from: e.target.value })}
          />
          <Input
            type="date"
            label="结束日期"
            value={to}
            min={from}
            onChange={(e) => updateFilter({ to: e.target.value })}
          />
          <Select
            label="厂商"
            value={vendor}
            onChange={(e) => {
              const nextVendor = e.target.value;
              const keepProject = project && (!nextVendor || (catalog.data?.projects ?? []).some((p) => String(p.id) === project && p.vendor === nextVendor));
              updateFilter({ vendor: nextVendor, project: keepProject ? project : '' });
            }}
          >
            <option value="">全部厂商</option>
            {vendors.map((v) => <option key={v} value={v}>{v}</option>)}
          </Select>
          <Select
            label="项目"
            value={project}
            onChange={(e) => updateFilter({ project: e.target.value })}
          >
            <option value="">全部项目</option>
            {projects.map((p) => <option key={p.id} value={String(p.id)}>{p.name}</option>)}
          </Select>
        </div>
      </section>

      <ErrorNote error={error} />

      {isLoading && !data ? (
        <Loading error={error} retry={() => void refetch()} />
      ) : data ? (
        <>
          <section className="reports-kpis" aria-label="关键指标">
            <div className="kpi-card">
              <span className="kpi-label">工单总数</span>
              <span className="kpi-value">{data.total}</span>
              <span className="kpi-sub">已取消不计入</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">已结单</span>
              <span className="kpi-value">{data.closed}</span>
              <span className="kpi-sub">进行中 {data.open}</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">SLA 达成率</span>
              <span className="kpi-value">{fmtPct(data.slaRate)}</span>
              <span className="kpi-sub">
                达成 {data.sla.met} / 未达成 {data.sla.missed} / 超时 {data.sla.overdue} / 豁免 {data.sla.exempt}
              </span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">二次上门率</span>
              <span className="kpi-value">{fmtPct(data.revisitRate)}</span>
              <span className="kpi-sub">基于已完成上门的工单</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">平均结单耗时</span>
              <span className="kpi-value">{fmtHours(data.avgCloseHours)}</span>
              <span className="kpi-sub">报修至结单</span>
            </div>
          </section>

          <div className="reports-grid">
            <WeeklyVolumeChart weeks={data.weeks} />
            <WeeklySlaChart weeks={data.weeks} />

            <HorizontalBarCard
              title="超时原因"
              emptyText="当前范围内没有超时或未达成工单"
              items={data.overtime.map((x) => ({
                key: x.name,
                name: x.name,
                value: x.n,
                valueText: `${x.n} 张`,
                detail: <><strong>{x.name}</strong>：{x.n} 张超时或未达成工单</>,
              }))}
              tableHead={<tr><th>超时原因</th><th>工单数</th></tr>}
              renderRow={(_key, i) => (
                <tr key={data.overtime[i].name}>
                  <td>{data.overtime[i].name}</td>
                  <td className="num">{data.overtime[i].n}</td>
                </tr>
              )}
            />

            <HorizontalBarCard
              title="故障类型"
              emptyText="当前范围内没有填写故障类型"
              items={data.faults.map((x) => ({
                key: x.name,
                name: x.name,
                value: x.n,
                valueText: `${x.n} 张`,
                detail: <><strong>{x.name}</strong>：{x.n} 张工单</>,
              }))}
              tableHead={<tr><th>故障类型</th><th>工单数</th></tr>}
              renderRow={(_key, i) => (
                <tr key={data.faults[i].name}>
                  <td>{data.faults[i].name}</td>
                  <td className="num">{data.faults[i].n}</td>
                </tr>
              )}
            />

            <HorizontalBarCard
              title="厂商对比"
              emptyText="当前范围内没有工单"
              items={data.vendors.map((v) => ({
                key: v.name,
                name: v.name,
                value: v.n,
                valueText: <>{v.n} 张 <span className="dim">（{fmtPct(v.slaRate)}）</span></>,
                detail: <><strong>{v.name}</strong>：{v.n} 张工单，SLA 达成率 {fmtPct(v.slaRate)}</>,
              }))}
              tableHead={<tr><th>厂商</th><th>工单数</th><th>SLA 达成率</th></tr>}
              renderRow={(_key, i) => (
                <tr key={data.vendors[i].name}>
                  <td>{data.vendors[i].name}</td>
                  <td className="num">{data.vendors[i].n}</td>
                  <td className="num">{fmtPct(data.vendors[i].slaRate)}</td>
                </tr>
              )}
            />

            <HorizontalBarCard
              title="工程师上门数"
              emptyText="当前范围内没有已完成的上门记录"
              items={data.engineers.map((e) => ({
                key: e.name,
                name: e.name,
                value: e.visits,
                valueText: <>{e.visits} 次 <span className="dim">（二次 {e.revisits}，{hours(e.minutes)}）</span></>,
                detail: <><strong>{e.name}</strong>：已完成上门 {e.visits} 次，其中二次及以上上门 {e.revisits} 次，工时 {hours(e.minutes)}</>,
              }))}
              tableHead={<tr><th>工程师</th><th>上门次数</th><th>二次上门次数</th><th>工时（小时）</th></tr>}
              renderRow={(_key, i) => (
                <tr key={data.engineers[i].name}>
                  <td>{data.engineers[i].name}</td>
                  <td className="num">{data.engineers[i].visits}</td>
                  <td className="num">{data.engineers[i].revisits}</td>
                  <td className="num">{Math.round(data.engineers[i].minutes / 6) / 10}</td>
                </tr>
              )}
            />
          </div>
        </>
      ) : null}
    </>
  );
}
