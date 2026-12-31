# 模块分工

| 模块 | 分支 | 负责 | 说明 |
|---|---|---|---|
| 核心：工单流程、备件、SLA、权限、修改记录 | `main` | Claude | 接口已完成 |
| 核心页面：工作台、工单、现场、备件、审核、日程、设置 | `main` | Claude | 已完成 |
| A 统计报表 | 已合并 | agy | [A-reports.md](A-reports.md) |
| B Excel/CSV 导入导出 | 已合并 | agy | [B-import-export.md](B-import-export.md) |
| C 粘贴邮件建单 | 已合并 | agy | [C-email-intake.md](C-email-intake.md) |
| 库存对接开源库管系统（迁移 002） | 已合并 | Claude | [inventory.md](../inventory.md) |
| D 自定义 SLA（迁移 003） | 已合并 | agy | [D-custom-sla.md](D-custom-sla.md) |
| E 按厂商配置流程（迁移 004） | 已合并 | agy | [E-vendor-profiles.md](E-vendor-profiles.md) |
| F 旧系统数据迁移（迁移 005） | 已合并 | agy | [F-migration.md](F-migration.md) |
| 小问题修复（迁移 006、007） | 已合并 | Claude | 见 CHANGELOG |
| G SOP 库和故障库（迁移 008） | `agy/knowledge` | agy | [G-knowledge.md](G-knowledge.md) |
| H 排班（迁移 009） | `agy/roster` | agy | [H-roster.md](H-roster.md) |
| I 入室登记（迁移 010） | `agy/site-access` | agy | [I-site-access.md](I-site-access.md) |
| J 批量处理、统计导出、工人预约单 | `agy/bulk-export` | agy | [J-bulk-export.md](J-bulk-export.md) |
| K 多名工程师、工时和跨天（迁移 011） | `agy/visit-crew` | agy | [K-visit-crew.md](K-visit-crew.md) |
| L 作业检查清单（迁移 012） | `agy/checklists` | agy | [L-checklists.md](L-checklists.md) |
| M 负责人表和对外消息模板（迁移 013） | `agy/contacts-messages` | agy | [M-contacts-messages.md](M-contacts-messages.md) |
| N 备件领用、坏件去向和按月返还（迁移 014） | `agy/part-returns` | agy | [N-part-returns.md](N-part-returns.md) |
| O 厂商远程分析和客户平台提交跟踪（迁移 015） | `agy/vendor-analysis` | agy | [O-vendor-analysis.md](O-vendor-analysis.md) |
| P 待办工作台（没有用到迁移 016） | `claude/project-thread-if3is3` | Claude | [P-todo.md](P-todo.md) |
| Q 工单页顺序和连续处理 | `agy/ticket-flow` | agy | [Q-ticket-flow.md](Q-ticket-flow.md) |
| R 保存视图、更多筛选和快速查找（迁移 017） | `agy/views` | agy | [R-views-search.md](R-views-search.md) |
| S 建单模板和常用语（迁移 018） | `agy/templates` | agy | [S-templates.md](S-templates.md) |

先后：G、H、I、J、L、M、N、O、P、S 都可以开始，互不影响，可以同时做。R 要等 J 合并，Q 要等 N、P 合并，K 最后做，要等 H、N、Q 都合并。迁移编号已经分好，不要改用别的编号，编号大的先合并也没有关系。

这些模块都会在 `app.ts`、`App.tsx`、`permissions.ts`、`jobs.ts` 里加几行。只加自己的，不要调整别人的顺序和格式，合并时的冲突由 Claude 处理。

加页面、按钮和提醒前，先看 [使用逻辑](../usage-logic.md)，里面有工单页各部分放在哪里。

流程：从最新的 `main` 建分支 → 按说明完成 → 推送并创建拉取请求 → Claude 审核 → 修改 → 合并。

## 前几个模块审核时发现的问题

后面的模块请避免：

- **接口没有在真实数据库上跑过。** 统计接口的 SQL 有错，每次都返回 500，跑一次测试就能发现。
- **测试连到了正式库。** 测试文件先导入了 `src/db.ts`，清库时清掉的是正式库。`pool`、`insert` 一律从 `test/helper.ts` 导入。
- **逐行写入。** 两万行导入用了 53 秒，期间别人不能建单。
- **没考虑定时任务。** 导入的历史工单会触发大量超时提醒。
- **匹配太宽松。** `DC10` 被当成 `DC1`。匹配不准时留空，让人来选。
- **只测了新建，没测重复。** 已取消的工单每导入一次就多一张。会重复执行的操作，要把同一份数据再做一遍，确认没有变化。
- **自动重算冲掉了已有的值。** 改优先级会清空导入工单的合同截止时间。自动计算前先看现有的值是谁填的。
- **改了公共的文字对照表。** 给一个字段加说明，却让修改记录里的“已结单”显示成了别的意思。
- **为了不改清单外的文件，把整段代码复制了一份。** 两个窗口各有两份，以后只会改到其中一份。应该停下来说明，不要复制。
- **窗口打开后数据不更新。** 在窗口里上传了照片，仍提示缺照片。窗口里会变的数据要重新读取。
- **后端放行，页面却拦住了。** 新增必填字段后，旧工单连标题都改不了，因为输入框带着 `required`。要在页面上实际操作一遍。
- **只在本机提交，没有推送。** 前两批都是这样。推送后要确认远程分支真的有这次提交。
