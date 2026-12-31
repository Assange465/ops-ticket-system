# 模块 B：Excel/CSV 导入导出

- 分支：`agy/import-export`
- 只改这些文件：`server/src/routes/exchange.ts`、`server/src/exchange/`（新建，解析逻辑）、`server/test/exchange.test.ts`（新建）、`web/src/pages/Import.tsx`

用途：把明道云等系统导出的历史工单搬进来，以及把工单导出成表格。

## 导入接口

`POST /api/import?mode=preview|commit`，`multipart/form-data`，字段名 `file`。权限 `need(req, 'import')`。

- 支持 `.xlsx`（已安装 `read-excel-file`，用 `read-excel-file/node`）和 `.csv`。按文件内容判断类型，不看扩展名。
- CSV 自动识别 UTF-8（含 BOM）、UTF-16 和 GBK。CSV 解析要支持引号、引号里的换行和逗号，自己写，不加依赖。
- `preview` 只检查，不写库；`commit` 重新解析同一个文件再写入。整个写入在一个事务里，要么全部成功，要么全部不写。
- 最多 20000 行。超出时返回 400。

表头对应关系（左边任意一个名字都认，忽略空格、全角半角和括号里的内容）：

| 表头 | 字段 |
|---|---|
| 厂商工单号、SR、SR号 | sr（必填） |
| OrderNo、客户工单号 | customerNo |
| 工单所属维保项目、项目 | 项目名称（必填） |
| 机房信息、机房 | 机房名称（必填） |
| 设备厂商、厂商 | 项目的 vendor（新建项目时必填） |
| 国家地区、国家 | 新建项目和机房时的 country（必填） |
| 报修时间 | reportedAt（必填） |
| SLA截止时间 | slaDueAt |
| 维修状态 | 见下 |
| 故障类型 | faultTypes，按逗号、顿号、分号拆开 |
| Operation、故障描述、故障描述汇总 | description |
| 设备SN、SN | deviceSn |
| 机架位/Location、机架位、RACK | rack |
| 预约上门时间 | visit.scheduledAt |
| 响应工程师、现场工程师 | 按姓名匹配账号；匹配不到时写入 visit.externalPeople |
| 进场时间、离场时间 | visit.arrivedAt、visit.leftAt |
| 结单时间 | closedAt |
| 故障详情、解决方案、下步计划 | visit.findings、actionTaken、nextPlan |
| 填写超时原因、超时原因 | overtimeReason，overtimeCategory 记为“其他” |
| 超时豁免 | “是”时 slaExempt 为真，exemptReason 写“导入” |
| 备件SN、备件PN、坏件SN、坏件PN | 有任意一项时建一条 `used` 的备件 |

规则：

1. **同一个 SR 的多行合并成一张工单**，每行一次上门，按进场时间、预约时间、行号排序。取最早的报修时间、最早的 SLA 截止时间、最晚的结单时间。
2. SR 已经在系统里（未取消）时跳过，并在结果里列出来，不覆盖。**任何情况下都不能删除已有的工单。**
3. 维修状态：`确认结单` → 已结单；`工单取消` → 已取消；`维修完成` → 待客户关单（`closeRequestedAt`）；其他按未完成处理。同一 SR 多行时以最后一次上门的那行为准。`确认结单` 但没有结单时间时，用离场时间代替并给出提醒；两个都没有则报错。
4. 上门记录：有离场时间为 `finished`、审核状态 `approved`；只有进场时间为 `in_progress`；否则为 `planned`。最后一次已完成的上门 `result` 为 `fixed`（工单未完成时为 `revisit`），之前的都是 `revisit`。
5. 时间：没写时区的按 `config.timezone`。支持 `2026-01-02 03:04`、带秒、`2026/1/2 3:04`、`2026年1月2日 03:04` 和 Excel 日期。Excel 日期要**四舍五入到分钟**，不能出现早 1 分钟。`2026-02-30` 要报错。`25/05/2026` 能判断就接受；`12/05/2026` 分不清日和月，要报错，并提示改成 `2026-05-12` 的写法。
6. 项目和机房按名称匹配，没有就新建（`code` 用名称，重复时加序号）。预览时列出会新建哪些。
7. 导入的工单 `imported` 为真，单号用 `nextNumber`，写一条 `audit_log`（action 为“导入”）。状态不能直接写，用 `deriveStatus` 算出来。批量写入允许不经过 `mutate`，这是唯一的例外。

返回：

```jsonc
{
  "rows": 120, "tickets": 100, "visits": 118,          // 识别到的
  "newProjects": ["示例项目"], "newSites": ["示例机房"],
  "skipped": [{ "sr": "SR-1", "number": "WO20261231-001", "id": 1 }],
  "errors": [{ "row": 5, "column": "报修时间", "value": "2026-02-30", "message": "日期不存在" }],  // row 是表格里的行号
  "warnings": [{ "row": 8, "column": "结单时间", "message": "没有结单时间，用离场时间代替" }],
  "unknownColumns": ["备注2"],
  "created": 100                                        // 仅 commit
}
```

有 `errors` 时，出错的 SR 整张不导入。`commit` 要求请求里带 `skipErrors=1` 才会导入其余的，否则返回 400。

## 导出接口

`GET /api/export?...` 参数和 `GET /api/tickets` 完全一样，用 `ticketFilter` 保证筛选结果一致，不分页。权限：能看到哪些工单就导出哪些。

- CSV，UTF-8 带 BOM，文件名 `工单-2026-12-31.csv`。流式或分批读取，5 万张工单不能把内存撑爆。
- **每次上门一行**，表头用上面表格里的第一个名字，这样导出的文件能再导入。另加：系统单号、SLA 状态、超时原因分类、TAM、备件状态。
- 以 `=`、`+`、`-`、`@`、制表符、回车开头的单元格前面加单引号，防止在 Excel 里被当成公式。导入时去掉这种单引号。

## 页面

选文件 → 自动预览 → 显示数量、会新建的项目和机房、错误和提醒列表（可复制）→ 确认导入 → 显示结果和跳转到工单列表的链接。有错误时说明会跳过几张，用户勾选同意后才能继续。上传过程中按钮不能重复点。

## 验收

- 测试至少覆盖：GBK 和 UTF-8 两种 CSV；真实生成的 xlsx（测试里可以用固定的小文件）；Excel 时间 00:15 不会变成 00:14；多行同 SR 合并；重复导入第二次全部跳过；日期歧义和不存在的日期；公式注入；导出后再导入到空库，工单数和上门数一致；中途出错时一行都没有写入；没有权限的角色返回 403。
- `npm run typecheck`、`npm test`、`npm run build` 全部通过。
- 测试数据全部虚构。
