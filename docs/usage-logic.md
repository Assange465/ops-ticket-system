# 使用逻辑

各页面共同遵守的做法。新模块加页面、按钮和提醒前先看这里。

## 规则

1. **先告诉人该做什么。** 登录后先看到“等我处理”，每一行写清楚要做的事，旁边就是按钮。人不用自己从状态推断下一步。
2. **一件事尽量在一个地方做完。** 只要确认一下的事点一次就完成，并且能撤销。需要填写的事在当前页面打开窗口，做完留在原来的位置。
3. **等到时间再出现。** 卡单、在途的备件、约好的上门，没到时间不占“等我处理”的位置；到时间自动回来。
4. **系统能算的不让人填。** 状态、负责人、截止时间由已有的事实推算。模板和建议只填空白的内容，不覆盖人已经填的。
5. **别人的动作不能让我点错。** 页面自动更新时，正在看的行不移动、不突然消失。
6. **危险的按钮不放在常用按钮旁边。** 取消工单放进“更多”。
7. **厂商差别来自配置**，代码里不按厂商名称写判断。
8. **时间**按系统时区显示。机房在别的时区时，用 `format.ts` 的 `siteTime` 同时写出当地时间。
9. 手机 390 像素宽时，当前要点的按钮不用滚动就能看到。

## 工单页放什么、放在哪

组件由不同模块提供。放进工单页时按这个顺序，没有内容的只占一行，不显示空的大框。

| 位置 | 内容 | 来自 |
|---|---|---|
| 最上面 | 标题、状态、SLA、进度条、下一步 | 核心、Q |
| 左 1 | 当前这次上门，`VisitChecklist` 和工人预约单放在里面 | 核心、L、J |
| 左 2 | 备件 | 核心、N |
| 左 3 | `VendorAnalysis`，有分析记录或人在现场时显示 | O |
| 左 4 | 客户关单，用 `ClosureProgress` | O |
| 左 5 | 进展：处理记录和关键动作按时间排在一起 | Q |
| 左 6 | 以前的上门、附件、修改记录，默认折叠 | 核心 |
| 右 1 | 设备与位置 | 核心 |
| 右 2 | `TicketContacts`、`AccessFor` | M、I |
| 右 3 | `KnowledgeFor` | G |
| 右 4 | SLA、基本信息、这台设备的其他工单 | 核心 |
| “更多”菜单 | 复制对外消息、照这张再建一张、卡单或转单、取消工单 | M、S、核心 |

手机上只有一列：下一步、设备与位置、当前上门、备件、负责人，其他折叠。

## 参考了哪些开源系统

只参考做法，没有复制代码。下面是官方文档或项目页写明的内容，2026-12-31 查看，没有安装试用。

| 系统 | 参考的做法 | 用在 |
|---|---|---|
| Zammad | [按角色提供的工作列表](https://admin-docs.zammad.org/en/latest/manage/overviews.html)，列表显示数量并自动更新；默认列表里有[没人负责的、到了跟进时间的、快超时的](https://user-docs.zammad.org/en/latest/basics/find-tickets.html) | P |
| Zammad | 处理完可以[留在原页，或者打开列表里的下一张](https://user-docs.zammad.org/en/latest/advanced/tabs.html) | Q |
| Zammad | [预先定义的动作一点就完成](https://user-docs.zammad.org/en/latest/advanced/macros.html) | P |
| Zammad | [建单模板只填空白的字段](https://user-docs.zammad.org/en/latest/advanced/ticket-templates.html)；[常用文字输入几个字就能插入](https://user-docs.zammad.org/en/latest/advanced/text-modules.html) | S |
| GLPI | [保存搜索条件，分个人和公共，可以设默认](https://help.glpi-project.org/documentation/readme-1-1/saved-searches)；文档提醒，太慢的搜索不要统计数量 | R |
| Frappe Helpdesk | [保存的视图放在侧边栏](https://docs.frappe.io/helpdesk/custom-views.md)；[Ctrl+K 按编号直接打开工单](https://docs.frappe.io/helpdesk/command-palette) | R |
| ferry | [“我待办的”“我相关的”列表和催办](https://gitee.com/yllan/ferry) | P |
| Atlas CMMS | [手机上按清单、照片完成工单](https://apps.apple.com/app/id6751547284) | L、Q |
| OCA Field Service | [工单模板带出要做的动作](https://pypi.org/project/odoo-addon-fieldservice-activity) | L、S |
