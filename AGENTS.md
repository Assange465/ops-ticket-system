# 协作规则（人和 AI 都适用）

运维工单系统。后端 Node 22 + Fastify + PostgreSQL，前端 React + Vite，TypeScript。

## 目录

| 位置 | 内容 |
|---|---|
| `server/src/workflow.ts` | 工单状态、进度、结单检查、审核检查。纯函数，不访问数据库 |
| `server/src/sla.ts` | SLA 截止时间与达成判断 |
| `server/src/tickets.ts` | `mutate`：所有工单修改的唯一入口 |
| `server/src/actions.ts` | 流程里的每个动作 |
| `server/src/inventory.ts` | 与库管系统 InvenTree 同步库存，见 `docs/inventory.md` |
| `server/src/security.ts` | 登录记录、演示账号、来访地址和上线检查。上线步骤见 `docs/security.md` |
| `server/src/permissions.ts` | 角色权限，`visibleSql` 限制能看到哪些工单 |
| `server/src/routes/` | HTTP 接口 |
| `server/src/open/` | 给外部程序和 AI 用的接口：REST、OpenAPI 和 MCP，见 `docs/api.md` |
| `server/migrations/` | 数据库结构。已发布的文件不能改，只能新增 |
| `web/src/` | 网页。公共控件在 `ui.tsx` 和 `components/ui/`，卡片在 `Cards.tsx`，图在 `visual.tsx`，请求在 `api.ts`，时间和文字在 `format.ts` |
| `web/src/styles.css` | 颜色、字号、圆角和间距。用 Tailwind CSS。还没改成新样子的页面，类名在 `pages.css` |
| `web/src/board.ts` | 工作台清单怎么分组、每张写什么。没有界面，测试直接用 |
| `docs/usage-logic.md` | 使用逻辑和外观的统一做法，工单页各部分放在哪里 |
| `docs/third-party.md` | 用到的别人的作品和许可。新增依赖或参考别人的代码时写进去 |
| `docs/modules/` | 各模块的任务说明 |

## 不能违反的规则

1. **修改工单必须走 `mutate`。** 不要直接 `update tickets`。状态由 `deriveStatus` 推算，任何地方都不能直接写状态。
2. **权限在后端检查。** 查询工单一律带上 `visibleSql`；操作用 `need(req, '动作')`。前端隐藏按钮不算权限控制。
3. **SQL 一律用参数。** 用户输入不能拼进 SQL。
4. **输入用 zod 校验**，用 `strictObject`，多余的字段要报错。
5. **时间**：接口传带时区的 ISO 时间；按天统计时用 `config.timezone` 换算；前端用 `format.ts` 里的函数，不用浏览器本地时区。
6. **一个 SR 是一张工单**，多次上门是同一张工单下的多条 `visits`。
7. **这是公开仓库。** 代码、测试、示例和提交记录里不能出现真实的客户名、工单号、SN、人名、内部网址、密码或密钥。示例一律虚构。
8. 只用能被直接擦除的 TypeScript 语法：不用 enum、不用构造函数参数属性。导入写完整扩展名，例如 `./db.ts`。
9. 不随意增加依赖。确实需要时，在拉取请求里说明用途和许可证。GPL、AGPL 的代码不能复制进来。
10. 界面用简体中文，写完整的句子。颜色和字号用 `styles.css` 里的变量。手机 390 像素宽时不能横向滚动。
11. **改库存只改 `stock_items.status`**，不要在工单流程里直接请求库管系统。`inventory.ts` 会定时把变化推送过去，库管系统停机时工单不受影响。
12. **新接口默认都要登录。** `test/online.test.ts` 会逐个检查，确实要公开的才加进它的例外名单。涉及账号和证件导出的操作用 `security.ts` 的 `record` 记下来。
13. **对外开放的操作只写在 `open/operations.ts`。** 没有写在那里的一律不开放。接口密钥不能访问 `/api/` 下给网页用的地址，返回内容都经过 `present`，会隐藏电话和证件号码。

## 本地运行

```bash
npm install
docker compose up -d db                 # 或者用自己的 PostgreSQL 14 以上版本
cp .env.example .env
npm run seed                            # 写入虚构的演示数据，只能在空库上运行
npm run dev:server                      # http://localhost:3000
npm run dev:web                         # http://localhost:5173
```

## 提交前

```bash
npm run typecheck
npm test                                # 使用 TEST_DATABASE_URL，默认 ops_test 库，会被清空
npm run build
```

## 分支和版本

- `main` 始终可以运行。每个模块在自己的分支上做，用拉取请求合并，审核和自动测试都通过后才能合并。
- 提交说明用 `feat:`、`fix:`、`docs:`、`test:`、`chore:` 开头，写清楚改了什么。
- 版本号按语义化版本，记录在 `CHANGELOG.md`，发布时打标签，例如 `v0.1.0`。
- **测试里要用 `pool`、`insert` 时从 `test/helper.ts` 导入，不要直接导入 `src/db.ts`。** 每个测试文件开始时会清空数据库，导入顺序错了就会清到正式库。
- 提交前真的跑过 `npm test`。数据库没启动时测试会失败，不能当成通过。
- 每个模块只改任务说明里列出的文件。要改公共文件时，先在拉取请求里说明原因。
