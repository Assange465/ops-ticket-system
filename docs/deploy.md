# 部署、备份和升级

需要一台能运行 Docker 的 Linux 服务器，2 核 2 GB 内存就够小团队使用。

## 第一次安装

```bash
git clone https://github.com/Assange465/ops-ticket-system   # Git 需要 2.42 以上
cd ops-ticket-system
cp .env.example .env
```

打开 `.env`，至少改这几项：

| 名称 | 填什么 |
|---|---|
| `DB_PASSWORD` | 随机的字母和数字，例如 `openssl rand -hex 24` 的结果。第一次启动后再改就不会生效 |
| `ADMIN_PASSWORD` | 管理员初始密码，至少 10 位，不能是常见弱密码。留空会随机生成 |
| `COOKIE_SECURE` | 用 HTTPS 访问时改成 `true` |
| `TRUST_PROXY` | 前面有反向代理时改成 `true` |
| `PUBLIC_URL` | 对外网址，群通知里的工单链接会用到 |

```bash
docker compose up -d --build --wait
docker compose logs app | grep 初始密码      # ADMIN_PASSWORD 留空时看这里
```

用 `admin` 登录，然后在“设置”里依次添加账号、机房，检查 SLA 规则，填好各国节假日，再添加最终客户（可按优先级选 SLA 规则）和项目。

## 从旧系统搬数据

1. 先备份，再在“导入”页选择旧系统导出的文件，核对列对应，存成模板。
2. 两边并行期间，勾选“同时更新以前导入的工单”再导入新的导出文件。在新系统改过的工单会单独列出，由人处理。
3. 用“新旧核对”检查，差异处理完再停用旧系统。

需要盘点、调拨、扫码和低库存提醒时，再启用[库管系统](inventory.md)。

## HTTPS

服务默认只监听本机。用 Caddy 时两行就够，证书会自动申请：

```
ops.example.com
reverse_proxy 127.0.0.1:3000
```

Nginx 需要关掉缓冲，否则页面不会实时更新：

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

备份在同一台服务器上，请再复制一份到别的地方。上线前实际做一次恢复，确认备份能用。

### 入室登记里的证件号码

证件号码、签证和电话加密后存在数据库里，密钥默认自动生成，存在附件目录里。`scripts/backup.sh` 会把两者一起备份，恢复时也要一起恢复，**只恢复数据库就读不出来**。

想把密钥和备份分开保管，第一次录入证件之前在 `.env` 里设置 `PERSONAL_DATA_KEY`，另外存一份。以后不要再改。

计划离开 90 天后这些内容会自动清除，用 `PERSONAL_DATA_DAYS` 可以改。旧备份里还有，会随着备份到期删除。

## 升级

```bash
sh scripts/backup.sh
git pull
docker compose up -d --build --wait
```

数据库结构会自动升级。升级前看一眼 [更新记录](../CHANGELOG.md)。
