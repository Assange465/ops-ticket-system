# 模块 A：统计报表

- 分支：`agy/reports`
- 只改这些文件：`server/src/routes/stats.ts`、`server/test/stats.test.ts`（新建）、`web/src/pages/Reports.tsx`、`web/src/pages/reports.css`（新建，可选）

## 接口

`GET /api/stats?from=2026-12-01&to=2026-12-31&vendor=&project=`

- 权限：`seesAllTickets(user)` 为假时返回 403。
- 时间范围按**报修时间**，两端都包含，用 `config.timezone` 换算成当天的开始和结束。`from` 晚于 `to` 返回 400，范围最长 400 天。
- 已取消的工单不参与统计。一个 SR 就是一张工单，所以直接按工单数计数。
- SLA 状态用 `slaStateSql`，不要自己另写一套判断。

```jsonc
{
  "total": 120, "closed": 100, "open": 20,
  "sla": { "met": 80, "missed": 15, "overdue": 3, "exempt": 5, "none": 2 },  // 其余未到期的不计入
  "slaRate": 0.816,             // met / (met + missed + overdue)，分母为 0 时是 null
  "revisitRate": 0.12,          // 完成过 2 次及以上上门的工单 / 完成过上门的工单，分母为 0 时是 null
  "avgCloseHours": 41.5,        // 报修到结单的平均小时数，没有结单时是 null
  "overtime": [{ "name": "无备件", "n": 9 }],     // missed 和 overdue 的工单，没填原因的归为“未填写”
  "faults": [{ "name": "硬盘故障", "n": 30 }],     // 前 10 个
  "vendors": [{ "name": "示例厂商", "n": 60, "slaRate": 0.9 }],
  "engineers": [{ "name": "虚构姓名", "visits": 18, "revisits": 2 }],  // 范围内工单的已完成上门
  "weeks": [{ "start": "2026-12-07", "total": 30, "slaRate": 0.9 }]     // 周一开始，没有工单的周也要列出，数量为 0
}
```

## 页面

- 顶部一行筛选：起止日期、厂商、项目。条件写进网址，刷新后保留，默认最近 30 天。
- 先放关键数字，再放图：每周工单数（柱）、每周 SLA 达成率（线，单独一张图，**不要双坐标轴**）、超时原因、故障类型、厂商对比、工程师上门数。
- 图用 HTML 或 SVG 直接画，不引入图表库。同一张图只用一种颜色 `var(--brand)`，数值直接标在图上，文字用 `var(--ink)` 或 `var(--dim)`，不用图形的颜色。鼠标移上去显示详情，键盘也能看到。
- 每张图都能切换成表格。分母为 0 时显示“无数据”，不能显示 0%。
- 有“复制文字汇总”按钮，把关键数字拼成几句话，方便贴到周报或群里。

## 验收

- 测试至少覆盖：已取消的不计入；超时后才结单的算未达成；豁免不进分母；按时区跨天的边界（例如北京时间 12 月 1 日 00:30 报修的工单算在 12 月）；空数据；一线账号返回 403；二次上门率。
- `npm run typecheck`、`npm test`、`npm run build` 全部通过。
- 390 像素宽的手机上没有横向滚动，深色模式下能看清。
