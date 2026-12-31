# 部署、备份和升级

需要一台能运行 Docker 的 Linux 服务器，2 核 2 GB 内存就够小团队使用。

## 第一次安装

**放到服务器上给别人用**：按[上线和安全](security.md)一步步做。`scripts/setup.sh` 会生成密码和密钥、配好 HTTPS，不用手工改配置。

**自己电脑上试用**：

```bash
git clone https://github.com/Assange465/ops-ticket-system   # Git 需要 2.42 以上
cd ops-ticket-system
docker compose up -d --build --wait
docker compose logs app | grep 初始密码
```

打开 http://localhost:3000 。这样启动只有本机能访问。

用 `admin` 登录，然后在“设置”里依次添加账号、机房，检查 SLA 规则，填好各国节假日，再添加最终客户（每个客户选一条 SLA 规则）和项目。

## 从旧系统搬数据

1. 先备份，再在“导入”页选择旧系统导出的文件，核对列对应，存成模板。
2. 两边并行期间，勾选“同时更新以前导入的工单”再导入新的导出文件。在新系统改过的工单会单独列出，由人处理。
3. 用“新旧核对”检查，差异处理完再停用旧系统。

需要盘点、调拨、扫码和低库存提醒时，再启用[库管系统](inventory.md)。

## 用自己的反向代理

`scripts/setup.sh` 已经带了 HTTPS，一般不用再配。公司要求统一走已有的 Nginx 或网关时，不用 `docker-compose.online.yml`，在 `.env` 里自己填：

| 名称 | 填什么 |
|---|---|
| `DB_PASSWORD`、`BACKUP_PASSWORD` | 各用一次 `openssl rand -hex 24` 的结果 |
| `PERSONAL_DATA_KEY` | `openssl rand -hex 32` 的结果 |
| `COOKIE_SECURE`、`TRUST_PROXY` | `true` |
| `PUBLIC_URL` | `https://` 开头的网址 |

反向代理要装在同一台服务器上，或者只在内网转发。`TRUST_PROXY=true` 只相信内网地址的一层代理；代理用公网地址时，把 `TRUST_PROXY` 写成它的 IP。

Nginx 需要关掉缓冲，否则页面不会实时更新。`X-Forwarded-For` 要像下面这样覆盖，不能追加，否则来访者可以伪造地址：

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 1h;
  client_max_body_size 25m;
}
```

## 备份和恢复

```bash
sh scripts/backup.sh                              # 数据库和附件（包括库管系统），保留最近 30 天
sh scripts/restore.sh backups/20261231-020000     # 会覆盖现有数据，需要输入 yes 确认
```

每天凌晨 2 点自动备份，在 `crontab -e` 里加一行：

```
0 2 * * * cd /opt/ops-ticket-system && sh scripts/backup.sh >> backups/backup.log 2>&1
```

`.env` 里有 `BACKUP_PASSWORD` 时备份会加密，恢复时要用同一个密码。`scripts/setup.sh` 会自动生成，请把它存到服务器以外的地方。以前没加密的旧备份不会自动处理，确认不用后请自己删掉。

备份在同一台服务器上，服务器坏了就一起没了，请每天再复制一份到别的地方，例如在另一台机器上执行：

```bash
rsync -a 服务器:/opt/ops-ticket-system/backups/ ./ops-backups/
```

上线前实际做一次恢复，确认备份能用。换服务器时，把 `.env` 和备份一起拿过去。

### 入室登记里的证件号码

证件号码、签证和电话加密后存在数据库里，密钥默认自动生成，存在附件目录里。`scripts/backup.sh` 会把两者一起备份，恢复时也要一起恢复，**只恢复数据库就读不出来**。

`scripts/setup.sh` 会在 `.env` 里另外生成 `PERSONAL_DATA_KEY`，这样密钥和备份是分开的。请另存一份，以后不要再改。以前用自动密钥录入的内容仍能读出来。

计划离开 90 天后这些内容会自动清除，用 `PERSONAL_DATA_DAYS` 可以改。旧备份里还有，会随着备份到期删除。

## 升级

```bash
sh scripts/backup.sh
git pull
docker compose up -d --build --wait
docker compose restart https inventree-proxy     # 用到其中哪个就写哪个，让新的配置生效
```

数据库结构会自动升级。升级前看一眼 [更新记录](../CHANGELOG.md)。

### 从 0.1.0 升级到有安全加固的版本

以前的版本用数据库的超级管理员连接。`scripts/check.sh` 提示这一条时，换一个新的数据库卷就会变成普通账号：

```bash
sh scripts/backup.sh                       # 记下显示的备份目录
docker compose down
docker volume ls | grep _db                # 找到工单系统的数据库卷，例如 ops-ticket-system_db
docker volume rm ops-ticket-system_db      # 会删掉现有数据库，先确认备份已经复制到别处
docker compose up -d --wait
sh scripts/restore.sh backups/刚才的目录
```
