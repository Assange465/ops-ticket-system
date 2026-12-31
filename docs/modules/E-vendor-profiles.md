# 模块 E：按厂商配置流程

- 分支：`agy/vendor-profiles`，测试库：`ops_test_e`
- 前置：**模块 D 和库存对接（迁移 002）都合并到 `main` 之后才能开始**，三者会改到同一批文件
- 只改这些文件：`server/migrations/004_vendor_profiles.sql`（新建）、`server/src/{schemas,tickets,workflow,actions,seed}.ts`、`server/src/routes/{catalog,tickets}.ts`、`server/test/vendor.test.ts`（新建）、`web/src/form.tsx`、`web/src/pages/{Admin,NewTicket,Ticket,Field,Reviews}.tsx`
- `actions.ts` 里“备件”那一段不要动

用途：多个厂商的流程大致相同，差别在要填的内容和检查项。差别由管理员在网页上配置，不能在代码里按厂商名称写判断。

## 1. 厂商配置

新表 `vendors`，迁移时按现有 `projects.vendor` 里不重复的名字各建一条。`projects.vendor` 继续保存名称，保存项目时如果没有对应厂商就自动建一条默认配置。厂商改名时同步更新项目。

| 字段 | 含义 | 默认 |
|---|---|---|
| `name` | 名称，唯一，不分大小写 | |
| `sr_label` | 工单号在页面上的叫法，例如“SR 号”“Case ID” | `SR` |
| `review_required` | 修好后是否要二线审核 | 是 |
| `required_photos` | 必须有的照片类型，取自 `attachments.kind`：`fault`、`onsite`、`part` | 空 |
| `require_new_sn`、`require_bad_sn` | 用了备件时，是否检查新件和坏件 SN | 是 |
| `close_platforms` | 新建项目时预填的关单平台 | 空 |
| `extra_fields` | 自定义字段，见下 | 空 |

**没有配置，或配置全是默认值时，流程和现在完全一样。** 现有测试不改就能通过。

## 2. 自定义字段

`extra_fields` 是一个数组，每项：

```jsonc
{ "key": "access_no", "label": "入室单号", "stage": "create", "type": "text", "required": true, "options": [] }
```

- `stage`：`create`（建单时填，存 `tickets.extra`）或 `finish`（离场提交时填，存 `visits.extra`）。
- `type`：`text`、`select`、`date`。`select` 必须有 `options`。
- `key` 只允许小写字母、数字和下划线，创建后不能改。最多 20 个字段。
- 后端按当前配置校验：必填、类型、选项、多余的键都要检查。`extra` 限制总大小。
- 删除或停用字段后，已经填的值要继续显示，不能丢。新增必填字段后，旧工单在编辑其他内容时不能被它挡住，只在建单、离场提交和修改 `extra` 时检查。
- 两个人同时改同一工单的不同自定义字段，不能互相覆盖。改同一个字段时返回现有的 `edit_conflict`。修改记录里显示字段名称和前后的值，不能只写 `extra`。

## 3. 流程

- `workflow.ts` 保持不访问数据库，把配置作为参数传进去。
- `review_required` 为否：离场结果是“已修好”时，自动视为审核通过，直接进入待客户关单，修改记录里写明“按厂商设置免审核”。结果是“需要再次上门”时同样免审核。
- 免审核时，现场照片、SN 等检查改为在离场提交时强制。提交不合格要逐项列出缺什么。
- `required_photos` 按类型检查，审核页逐项列出，例如“备件照片：缺”。
- 正在等审核的工单，不因为配置改变而自动通过。
- 二次上门、退回补充、客户关单这些规则不受影响。客户没有关单时仍然不能直接结单。

## 4. 页面

- 设置里增加“厂商”页，自定义字段可以增删、调整顺序。
- 建单页选好项目后，显示该厂商的叫法和自定义字段。换成别的厂商的项目时，已经填的同名字段保留。
- 手机现场页在提交前就显示缺哪些照片和内容，不要等提交后才报错。断网时填写的自定义字段也要保留，沿用现有的草稿方式。

## 验收

- 测试至少覆盖：默认配置下的完整流程和现在一致；免审核的完整流程；免审核但缺照片时不能提交；按类型检查照片；自定义字段的必填、类型、选项和多余键；删除字段后旧值仍在；并发修改不同字段；配置改变不影响正在审核的工单；没有权限的角色返回 403。
- 全仓库搜索不到按厂商名称写的判断。
- 示例厂商用“示例厂商甲”“示例厂商乙”。
- 390 像素宽没有横向滚动，深色模式能看清。
