# 模块 D：自定义 SLA

> 后来有改动：已经没有优先级，每个客户一条规则，建单页直接填截止时间。见 [U-ticket-fields.md](U-ticket-fields.md)。

- 分支：`agy/custom-sla`，测试库：`ops_test_d`
- 前置：无，可以和模块 F 同时做。模块 E 要等本模块合并
- 只改这些文件：`server/migrations/003_custom_sla.sql`（新建）、`server/src/{sla,schemas,tickets,seed}.ts`、`server/src/routes/catalog.ts`、`server/test/{sla,custom-sla}.test.ts`（后者新建）、`web/src/pages/{Admin,NewTicket,Ticket}.tsx`
- `002` 编号已被库存对接占用，本模块只能用 `003`

用途：每个最终客户的时限要求不同，由管理员在网页上设置，不改代码。

## 1. 最终客户

- 新表 `end_customers`（`id`、`name` 唯一且不分大小写、`note`、`active`）。`projects` 增加 `end_customer_id`。迁移时把现有 `projects.end_customer` 里不重复的名字建成客户并关联，然后删除旧的文字列。
- 接口返回的项目和工单详情里仍然有 `endCustomer`（客户名称），通过关联查询得到。
- 新表 `customer_sla`（`customer_id`、`priority` 可为空、`sla_policy_id`）。同一客户、同一优先级只能有一条；`priority` 为空表示该客户的默认规则，也只能有一条（注意空值在唯一索引里默认互不相等）。

## 2. 选用哪条规则

建单时按下面的顺序取第一条有值的，写成一个函数，建单和重算共用：

1. 建单人手工选的规则
2. 项目自己的规则（`projects.sla_policy_id`）
3. 客户在该优先级下的规则
4. 客户的默认规则
5. 没有，截止时间留空

工单新增 `sla_source`：`manual`、`project`、`customer`、`none`，详情页显示来源，例如“按客户 P1 规则”。

编辑工单时，如果改了报修时间、机房、项目、优先级或 SLA 规则，就重新计算。来源是 `manual` 时保留手工选的规则，只重算时间；其他来源重新选规则。同时手工改了 `slaDueAt` 时，以手工值为准。

手工填写的截止时间记为 `sla_due_fixed`。以后改优先级、报修时间、机房或项目都不再重算，规则和来源也不变。导入的合同截止时间没有规则，处理方式相同。只有改选规则，或者清空截止时间，才重新按规则计算。不想计算截止时间的工单，选一条“不计算”的规则，或者设为超时豁免。

改优先级会影响 SLA，所以没有 `editSla` 权限的人改优先级时要拒绝，提示找 TAM。

**改规则不影响已有工单。** 已有工单的截止时间只在编辑那张工单时才会变。

## 3. 规则能设置什么

`sla_policies` 现有四种计算方式不变，增加：

| 字段 | 含义 |
|---|---|
| `kind = 'business_hours'` | 按服务时间累计 `amount` 小时，例如 5×9 的 8 小时 |
| `service_from`、`service_to` | 每天服务时间，例如 09:00 到 18:00。仅 `business_hours` 使用，此时必填，且开始早于结束 |
| `late_after` | 当地时间过了这个点才报修，按次日报修算。仅 `calendar_days`、`business_days` 使用，可为空 |
| `stop_at` | `closed`（客户关单并结单）或 `resolved`（现场修好），为空时用 `config.slaStop` |
| `risk_hours` | 提前几小时预警，为空时用 `config.slaRiskHours` |

- `business_hours` 从报修时刻开始累计，服务时间之外、非工作日、当地节假日不计。报修在服务时间外时，从下一个服务时段的开头开始。正好在 18:00 用完时，截止时间是当天 18:00，不是第二天 09:00。
- 全部按机房当地时区计算，包括有夏令时的时区。
- `stop_at` 和 `risk_hours` 在计算截止时间时**复制到工单**（`tickets.sla_stop`、`tickets.sla_risk_hours`）。`slaState` 和 `slaStateSql` 改为读取工单上的值，为空时用全局配置。两个函数的结果必须始终一致，`slaStateSql` 仍然只能引用别名 `t`，因为统计、列表、导出和定时预警都在用它。
- 已有工单的结果不能因为迁移发生变化。

## 4. 页面

- 设置里增加“最终客户”页：新增、停用，并在同一个窗口里设置默认规则和 P1 到 P4 的规则。
- “项目”里的客户改为从列表选择。项目的 SLA 选项里，空值显示为“按客户规则”。
- “SLA 规则”表单按计算方式只显示有关的字段。下方有“试算”：输入报修时间，选机房，马上显示截止时间。试算调用后端 `POST /api/sla-policies/preview`（权限 `manage`），用没保存的规则也能算，不要在前端另写一套算法。
- 建单页选好项目和优先级后，显示会用哪条规则。

## 验收

- 测试至少覆盖：上面五级顺序各一例；改优先级后重算；手工规则不被覆盖；改规则后旧工单不变；`business_hours` 跨周末、跨节假日、服务时间外报修、正好在边界、夏令时；`late_after` 前后一分钟；`stop_at` 两种取值；**同一批工单用 `slaState` 和 `slaStateSql` 算出的结果逐张相同**；迁移后旧的客户名和截止时间不丢；没有权限的角色返回 403；停用的客户不能再选。
- 现有测试不改就能通过。确实需要改时，说明原因。
- 390 像素宽没有横向滚动，深色模式能看清。
