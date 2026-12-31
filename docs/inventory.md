# 库管系统

备件的入库、盘点、调拨、扫码和低库存提醒，用开源的 [InvenTree](https://github.com/inventree/InvenTree)（MIT 许可证）来做，它和工单系统装在同一台服务器上，自动对接。

这部分是可选的。不启用时，“备件 → 库存”照旧可以逐件入库和修改，但没有盘点、调拨和低库存提醒。

## 谁做什么

| 事情 | 在哪里做 |
|---|---|
| 入库、修改、报损 | 库管系统 |
| 盘点、仓库之间调拨 | 库管系统 |
| 打印标签、扫码 | 库管系统 |
| 设置最低库存 | 库管系统，在备件的编辑页填“最低库存” |
| 申请备件、分配给工单、取件、退回新件、坏件归还 | 工单系统 |

工单系统里的操作会自动写进库管系统：

| 工单系统 | 库管系统 |
|---|---|
| 分配库存 | 状态变成“已分配给工单” |
| 取消分配 | 状态恢复正常 |
| 登记取件 | 移到“工单领用”库位，不再计入可用库存 |
| 新件没用上，登记退回 | 移回原来的库位 |

每一步都会写进这件备件的操作历史，注明工单号和取件人。工单里的操作约 10 秒后写过去；库管系统里的改动约 1 分钟后在工单系统里看到，也可以点“立即同步”。

库管系统停机时，工单照常处理，恢复后自动补上。

## 启用

服务器建议 4 GB 内存，库管系统自己大约用 800 MB。

**在服务器上**：把两个网址一起交给 `setup.sh`，它会生成密码并配好 HTTPS。其余步骤见[上线和安全](security.md)。

```bash
sh scripts/setup.sh ops.example.com auto stock.example.com
```

**自己电脑上试用**：在 `.env` 里加上：

```bash
COMPOSE_FILE=docker-compose.yml:docker-compose.inventory.yml
INVENTREE_ADMIN_PASSWORD=换成自己的密码
INVENTREE_DB_PASSWORD=随机的字母和数字
INVENTORY_PUBLIC_URL=http://localhost:3001
```

`INVENTORY_PUBLIC_URL` 是在浏览器里打开库管系统的网址。它只响应这一个网址，填错会打不开。

然后启动：

```bash
sh scripts/backup.sh                    # 已经在用工单系统时，先备份
docker compose up -d --build --wait     # 第一次要建数据库，约 2 分钟
```

工单系统里原有的库存会自动搬过去，不用重新录入。搬不过去的会在“备件 → 库存”里列出来。

一套库管系统只能对接一套工单系统。

## 给库管建账号

两套系统的账号是分开的。用 `admin` 和 `INVENTREE_ADMIN_PASSWORD` 登录库管系统，在右上角菜单的管理中心里新建用户，并加入“库管”组。`admin` 只用来管理，日常操作用库管自己的账号。

新账号第一次登录时是英文，点登录框下面的语言图标选“中文（简体）”。

名词对照：库管系统里的“零件”是一种备件，“内部零件编码 IPN”就是 PN，“库存项”是具体的一件，“序列号”是 SN。

新建零件时要勾选“可追踪”（默认已勾选），这样才能按 SN 一件一件管理。没有 SN 的耗材也可以放在库管系统里，但不会出现在工单的库存列表里。

## 扫码

- **扫码枪和电脑**：点页面右上角的二维码图标，直接扫。
- **手机浏览器**：同样的图标可以打开摄像头，但网址必须是 HTTPS。库管系统的页面是按电脑和平板设计的，在手机上能用，但比较挤。
- **手机 App**：[InvenTree App](https://docs.inventree.org/en/stable/app/) 有安卓和苹果版，可以扫码调拨。App 用账号密码登录，新版默认关闭了这种方式，需要时在 `.env` 里加一行 `INVENTREE_AUTH_METHODS={"basic":true}`，再执行 `docker compose up -d`。只在 HTTPS 下这样做。我们还没有实际测试过 App。

备件上原有的 SN 条码可以直接扫：每件入库后约 1 分钟，SN 会自动登记成它的条码。原包装上是别的条码时，先在库存项页面里取消现有条码的关联，再关联新的。

## 安全

库管系统的账号和工单系统是分开的，要单独管：

- 上线后用 `admin` 登录，在系统设置的登录部分打开“强制启用多因素安全认证”。
- 有人离职时，两套系统的账号都要停用。
- `admin` 的密码不要和工单系统一样。改 `.env` 里的 `INVENTREE_ADMIN_PASSWORD` 不会改掉已有账号的密码，请在页面里改。
- InvenTree 自带的第二套管理后台（`/admin`）已经关闭，建账号在页面的管理中心里做。
- 镜像自带的配置允许任何网站跨站访问，`docker-compose.inventory.yml` 里已经关掉，不要改回去。

用自己的反向代理时，给库管系统单独一个域名，转发到 `127.0.0.1:3001`，并把 `INVENTORY_PUBLIC_URL` 改成对应的 `https://` 网址，`COOKIE_SECURE` 改成 `true`。

## 备份和升级

`scripts/backup.sh` 和 `scripts/restore.sh` 会同时处理两套系统。请始终一起恢复，只恢复其中一套会让库存对不上。

InvenTree 的版本固定写在 `docker-compose.inventory.yml` 里，不会自动升级。1.7.0 以前的版本有严重的权限漏洞，不要改用旧版。升级前先备份，并看一遍它的[更新说明](https://github.com/inventree/InvenTree/releases)。

对接用的令牌有效期约一年，执行 `docker compose up -d` 时会自动续期。

## 连接已有的 InvenTree

已经有 InvenTree（1.8.0 以上）时，不用 `docker-compose.inventory.yml`，在 `.env` 里填 `INVENTORY_URL`、`INVENTORY_TOKEN` 和 `INVENTORY_PUBLIC_URL`。需要先在那边准备好：

- 一个名为“工单领用”的顶层库位，勾选“不计入库存”
- 一个自定义状态：参照 `StockStatus`，名称 `TICKET_RESERVED`，逻辑值 10
- 一个能查看、新增、修改库存，能查看、新增备件、分类和库位的账号，以及它的令牌

## 同步出错时

“备件 → 库存”顶部会写明原因。

| 提示 | 处理 |
|---|---|
| 连不上库管系统 | `docker compose ps` 看 `inventree` 是否在运行，`docker compose logs inventree` 看原因 |
| 还没有对接令牌、令牌无效、权限不够 | 执行 `docker compose up inventree-setup` |
| 已分配给工单，但在库管系统里已经不可用 | 有人在库管系统里报损、移走或删除了这一件。核对实物后，给工单换一件，或在库管系统里改回来 |
| 库管系统里没有任何库存 | 库管系统换过数据库。请用备份恢复，或确认后联系维护人员 |
