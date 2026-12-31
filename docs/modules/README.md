# 模块分工

| 模块 | 分支 | 负责 | 说明 |
|---|---|---|---|
| 核心：工单流程、备件、SLA、权限、修改记录 | `main` | Claude | 接口已完成 |
| 核心页面：工作台、工单、现场、备件、审核、日程、设置 | `main` | Claude | 已完成 |
| A 统计报表 | 已合并 | agy | [A-reports.md](A-reports.md) |
| B Excel/CSV 导入导出 | 已合并 | agy | [B-import-export.md](B-import-export.md) |
| C 粘贴邮件建单 | 已合并 | agy | [C-email-intake.md](C-email-intake.md) |
| 库存对接开源库管系统（迁移 002） | `claude/project-thread-ob69xa` | Claude | [inventory.md](../inventory.md) |
| D 自定义 SLA（迁移 003） | `agy/custom-sla` | agy | [D-custom-sla.md](D-custom-sla.md) |
| E 按厂商配置流程（迁移 004） | `agy/vendor-profiles` | agy | [E-vendor-profiles.md](E-vendor-profiles.md) |
| F 旧系统数据迁移（迁移 005） | `agy/migration` | agy | [F-migration.md](F-migration.md) |

先后：D 和 F 可以同时做。E 等 D 和库存对接都合并后再开始。迁移编号已经分好，不要改用别的编号。

流程：从最新的 `main` 建分支 → 按说明完成 → 推送并创建拉取请求 → Claude 审核 → 修改 → 合并。

## 前三个模块审核时发现的问题

后面的模块请避免：

- **接口没有在真实数据库上跑过。** 统计接口的 SQL 有错，每次都返回 500，跑一次测试就能发现。
- **测试连到了正式库。** 测试文件先导入了 `src/db.ts`，清库时清掉的是正式库。`pool`、`insert` 一律从 `test/helper.ts` 导入。
- **逐行写入。** 两万行导入用了 53 秒，期间别人不能建单。
- **没考虑定时任务。** 导入的历史工单会触发大量超时提醒。
- **匹配太宽松。** `DC10` 被当成 `DC1`。匹配不准时留空，让人来选。
- **只在本机提交，没有推送。** 推送后要确认远程分支真的有这次提交。
