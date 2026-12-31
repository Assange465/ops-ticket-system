import writeExcelFile from 'write-excel-file/node';
import type { Stats } from './routes/stats.ts';

type Cell = { value: string; type: StringConstructor; fontWeight?: 'bold' } | { value: number; type: NumberConstructor; format?: string } | null;

/** 一律存成文字，= 或 + 开头的名称打开时不会当公式 */
const text = (value: string): Cell => ({ value, type: String });
const num = (value: number | null, format?: string): Cell => (value === null ? null : { value, type: Number, ...(format ? { format } : {}) });
const rate = (value: number | null) => num(value, '0.0%');
const head = (...names: string[]): Cell[] => names.map((value) => ({ value, type: String, fontWeight: 'bold' }));

/** 内容和统计页一致。没有数据的比率留空，不写成 0 */
export function statsWorkbook(d: Stats): Promise<Buffer> {
  const sheet = (name: string, widths: number[], data: Cell[][]) => ({ sheet: name, data, columns: widths.map((width) => ({ width })), stickyRowsCount: 1 });
  return writeExcelFile([
    sheet('汇总', [22, 14], [
      head('项目', '数值'),
      [text('开始日期'), text(d.from)], [text('结束日期'), text(d.to)],
      [text('工单总数'), num(d.total)], [text('已结单'), num(d.closed)], [text('进行中'), num(d.open)],
      [text('SLA 达成率'), rate(d.slaRate)], [text('SLA 达成'), num(d.sla.met)], [text('SLA 未达成'), num(d.sla.missed)], [text('超时未结'), num(d.sla.overdue)],
      [text('SLA 豁免'), num(d.sla.exempt)], [text('没有 SLA'), num(d.sla.none)],
      [text('二次上门率'), rate(d.revisitRate)], [text('平均结单耗时（小时）'), num(d.avgCloseHours, '0.0')],
    ]),
    sheet('每周', [14, 10, 12], [head('周一日期', '工单数', 'SLA 达成率'), ...d.weeks.map((w) => [text(w.start), num(w.total), rate(w.slaRate)])]),
    sheet('超时原因', [24, 10], [head('原因', '工单数'), ...d.overtime.map((x) => [text(x.name), num(x.n)])]),
    sheet('故障类型', [24, 10], [head('故障类型', '工单数'), ...d.faults.map((x) => [text(x.name), num(x.n)])]),
    sheet('厂商', [24, 10, 12], [head('厂商', '工单数', 'SLA 达成率'), ...d.vendors.map((x) => [text(x.name), num(x.n), rate(x.slaRate)])]),
    sheet('工程师', [16, 12, 14, 14], [head('工程师', '上门次数', '二次上门次数', '工时（小时）'), ...d.engineers.map((x) => [text(x.name), num(x.visits), num(x.revisits), num(Math.round(x.minutes / 6) / 10)])]),
  ]).toBuffer();
}
