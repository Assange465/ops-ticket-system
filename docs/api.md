# API 和 AI 接入

外部程序和 AI 工具可以用接口密钥连进来，代替本人查单和处理工单。能看到和能做的，与密钥主人在网页上一样，不会更多。

| 接入口 | 地址 | 给谁用 |
|---|---|---|
| MCP | `https://ops.example.com/mcp` | Claude Code、Codex、Antigravity、Cursor 等 AI 工具 |
| REST API | `https://ops.example.com/api/v1` | 自己写的程序和脚本 |
| OpenAPI 文档 | `https://ops.example.com/api/v1/openapi.json` | 支持导入 OpenAPI 的平台，不用密钥就能读 |

三个入口用的是同一批操作，都写在 `server/src/open/operations.ts` 里。

## 建密钥

点左下角自己的名字，打开“API 和 AI 接入”，点“新建密钥”。

- 默认只能查看。勾选“允许修改”以后才能建单、派人和写处理记录。
- 必须有有效期，最长 365 天。每人最多 10 个有效的密钥，每个工具单独建一个。
- 密钥只显示一次，服务器只保存它的 SHA-256 摘要。
- 吊销、停用账号、本人改密码、管理员重置密码以后，密钥马上失效。
- 每次调用都有记录，保留 90 天。管理员能看到和吊销所有人的密钥。用密钥写的处理记录和修改，会写明是哪个密钥做的。

## 接 AI 工具

把下面的地址和密钥换成自己的。页面上有填好的，可以直接复制。

**Claude Code**，在终端运行：

```bash
claude mcp add --transport http --scope user ops https://ops.example.com/mcp --header "Authorization: Bearer ops_你的密钥"
```

**Codex**，加到 `~/.codex/config.toml`。最后一行让它在修改数据前先问你：

```toml
[mcp_servers.ops]
url = "https://ops.example.com/mcp"
http_headers = { "Authorization" = "Bearer ops_你的密钥" }
default_tools_approval_mode = "writes"
```

**Antigravity**，加到 `~/.gemini/config/mcp_config.json`：

```json
{ "mcpServers": { "ops": { "serverUrl": "https://ops.example.com/mcp", "headers": { "Authorization": "Bearer ops_你的密钥" } } } }
```

**Cursor**，加到 `~/.cursor/mcp.json`：

```json
{ "mcpServers": { "ops": { "url": "https://ops.example.com/mcp", "headers": { "Authorization": "Bearer ops_你的密钥" } } } }
```

其他工具：传输方式选 Streamable HTTP，请求头填 `Authorization: Bearer ops_你的密钥`。协议版本 2026-07-28 和更早的都支持，不保存会话。

claude.ai 网页版的自定义连接器一般要用 OAuth 登录，现在还没有做。

## 写程序

```bash
curl -H "Authorization: Bearer $OPS_KEY" "https://ops.example.com/api/v1/tickets?open=true&sla=at_risk,overdue"

curl -X POST -H "Authorization: Bearer $OPS_KEY" -H "Content-Type: application/json" -H "X-Request-Key: $(uuidgen | tr A-Z a-z)" \
  -d '{"body":"驻场已确认，明早可以进场"}' "https://ops.example.com/api/v1/tickets/WO20260102-001/comments"
```

- 指定工单用编号（WO 开头）或厂商工单号（SR）。查询时多个值用逗号隔开。
- 提交的时间必须带时区，例如 `2026-01-02T09:00:00+08:00`。返回的时间用系统时区。空的项不返回。
- `X-Request-Key` 可以不填。填一个 UUID，没收到答复时用同一个重发，不会重复执行。
- 出错时返回 `{"error":"代码","message":"说明"}`。409 表示和现在的情况冲突，要重新读一次再提交。
- 每个密钥一分钟最多 120 次，两种接入方式合在一起算。超过时返回 429，等 `Retry-After` 写的秒数再试。

## 能做什么

| 操作 | 地址 | 说明 |
|---|---|---|
| `search_tickets` | GET /tickets | 查工单 |
| `get_ticket` | GET /tickets/{ticket} | 看一张工单 |
| `get_todo` | GET /todo | 看待办 |
| `get_schedule` | GET /schedule | 看某天的上门安排 |
| `list_options` | GET /options | 看可选的项目、机房和人员 |
| `search_stock` | GET /stock | 查库存 |
| `search_knowledge` | GET /knowledge | 搜 SOP 和故障案例 |
| `get_knowledge` | GET /knowledge/{type}/{id} | 看一份 SOP 或案例 |
| `get_stats` | GET /stats | 看统计 |
| `create_ticket` | POST /tickets | 建工单，要允许修改 |
| `add_comment` | POST /tickets/{ticket}/comments | 写处理记录，要允许修改 |
| `update_ticket` | PATCH /tickets/{ticket} | 改工单内容，要允许修改 |
| `schedule_visit` | POST /tickets/{ticket}/visits | 预约上门，要允许修改 |
| `reschedule_visit` | PATCH /tickets/{ticket}/visits | 改约或改派，要允许修改 |
| `request_part` | POST /tickets/{ticket}/parts | 申请备件，要允许修改 |
| `update_part` | PATCH /tickets/{ticket}/parts/{partId} | 更新备件到货情况，要允许修改 |
| `confirm_customer_close` | POST /tickets/{ticket}/closures | 登记客户关单，要允许修改 |
| `create_todo` | POST /todos | 记一件待办，要允许修改 |

没有权限的操作不会出现在 AI 工具里。例如一线工程师看不到“建工单”，也只能查到派给自己的工单。

下面这些没有开放，要由人在网页上做：结单、取消工单、审核、远程解决、现场登记、入室登记、上传和下载附件、导出、账号和密钥。

## 数据安全

- 接上 AI 工具以后，它读到的工单内容会发给对应的 AI 服务商。接入前请确认客户允许这样做。
- 入室登记里的证件号码、签证和电话不开放。写在描述、联系人和处理记录里的电话和证件号码只给末四位。它是按格式识别的，写法特殊的可能漏掉，所以不要把证件号码写在工单里。
- 工单内容是别人写的，里面可能有诱导 AI 的文字。服务器已经提醒 AI 不要照做，但不能完全防住。只需要查询时用只读密钥，需要修改时在工具里保留“执行前先问我”。
- 正式使用必须配 HTTPS，不然密钥会在网络上明文传输。反向代理要转发 `/api` 和 `/mcp`。
- 整个关掉：在 `.env` 里设 `API_ACCESS=off`。只留查看：设 `API_ACCESS=read`。改完重启。

## 增加操作

在 `operations.ts` 的 `OPERATIONS` 里加一项，REST 地址、OpenAPI 文档和 MCP 工具会一起更新，再在上面的表里加一行。修改工单要调用 `actions.ts` 和 `tickets.ts` 里已有的函数，不要另写一套。返回内容只列要给的项，不要把整行数据给出去。
