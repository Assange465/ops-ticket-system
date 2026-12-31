# 模块 C：粘贴邮件建单

> 后来有改动：邮件主题现在放进故障描述的第一行，SOP 链接不再识别。见 [U-ticket-fields.md](U-ticket-fields.md)。

- 分支：`agy/email-intake`
- 只改这些文件：`server/src/parse-email.ts`（新建）、`server/src/routes/intake.ts`、`server/test/parse-email.test.ts`（新建）、`web/src/EmailPaste.tsx`

用途：把报修邮件或群消息粘贴进来，识别出工单字段，人工核对后填进建单表单。用规则识别，不调用外部服务。

## 解析函数

```ts
export interface Found { field: string; value: string; line: number }   // line 从 1 开始，用来在页面上标出来源
export function parseEmail(text: string, timezone: string): { fields: Found[]; warnings: string[] };
```

不访问数据库。要识别的字段：`sr`、`customerNo`、`title`、`deviceSn`、`deviceModel`、`site`（机房名称原文）、`room`、`rack`、`uPosition`、`faultPosition`、`contact`、`sopUrl`、`reportedAt`、`description`。

- 支持“标签：值”和“标签 | 值”（从表格复制出来的制表符分隔也算），中英文标签都认，全角半角冒号都认，大小写不限。标签至少包括：
  - sr：SR、SR号、厂商工单号、Case ID、Case No、Ticket No、Service Request
  - customerNo：客户工单号、Customer Ticket、OrderNo、Order No
  - deviceSn：SN、S/N、序列号、设备SN、Serial Number、主机SN
  - site：机房、DC、IDC、Site、Data Center；room：包间、房间、ROOM；rack：机柜、机架、机架位、RACK；uPosition：U位、U Position
  - faultPosition：故障部件位置、槽位、Slot；deviceModel：型号、Model；contact：联系人、Contact
  - reportedAt：报修时间、Reported Time、Created；description：故障描述、Issue Description、Operation、Failure
- “故障描述”可以有多行，到下一个标签或空行加标签为止。邮件主题（Subject、主题）作为 `title`，去掉 `RE:`、`FW:`、`回复：`、`转发：`。
- 去掉引用标记 `>`，回复链里同一字段出现多次时取最上面的，并在 `warnings` 里说明有不同的值。
- `sopUrl` 只取 http 和 https 的链接，优先取标签是 SOP 的那一行。
- 没有标签时不要乱猜。宁可留空，也不要填错。
- 正则不能有灾难性回溯：10 万个字符的输入要在 200 毫秒内返回。

## 接口

`POST /api/intake/parse`，请求 `{ "text": "..." }`，最多 100000 字。权限 `need(req, 'create')`。

```jsonc
{
  "fields": [{ "field": "sr", "value": "SR-DEMO-1", "line": 3 }],
  "warnings": ["SN 出现了 2 个不同的值，取了最上面的"],
  "siteId": 3,                         // 按机房名称或代码匹配到唯一一个时才给，否则为 null
  "existing": { "id": 1, "number": "WO20261231-001", "title": "…", "status": "new" }  // SR 已有工单时，否则为 null
}
```

用 `findBySr` 查重复，不要另写一套。

## 页面组件

`EmailPaste` 的接口已经在文件里定好，建单页会使用它。

- 默认收起，点“粘贴邮件识别”展开。粘贴后点“识别”。
- 结果列成可以逐项修改、逐项取消勾选的清单，每项旁边显示来自第几行。没识别到的重要字段（SR、机房、SN）要说明。
- SR 已有工单时，最显眼的操作是“打开原工单”，跳转到 `/tickets/:id`。
- 用户点“填入表单”才调用 `onFill`，不会自动建单。

## 验收

- 测试至少覆盖：中文邮件、英文邮件、表格复制（制表符）、回复链、多行描述、没有标签的普通聊天文字（应该什么都不识别）、`javascript:` 链接被忽略、10 万字的性能。
- `npm run typecheck`、`npm test`、`npm run build` 全部通过。
- 测试邮件全部虚构，不要用真实邮件。
