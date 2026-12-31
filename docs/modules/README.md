# 模块分工

| 模块 | 分支 | 负责 | 说明 |
|---|---|---|---|
| 核心：工单流程、备件、SLA、权限、修改记录 | `main` | Claude | 接口已完成 |
| 核心页面：工作台、工单、现场、备件、审核、日程、设置 | `feat/web-core` | Claude | 进行中 |
| A 统计报表 | `agy/reports` | agy | [A-reports.md](A-reports.md) |
| B Excel/CSV 导入导出 | `agy/import-export` | agy | [B-import-export.md](B-import-export.md) |
| C 粘贴邮件建单 | `agy/email-intake` | agy | [C-email-intake.md](C-email-intake.md) |

三个 agy 模块互不依赖，可以同时做。每个模块的入口已经接好，只需要改模块自己的文件。

流程：从最新的 `main` 建分支 → 按说明完成 → 推送并创建拉取请求 → Claude 审核 → 修改 → 合并。
