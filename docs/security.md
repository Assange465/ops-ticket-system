# 上线和安全

系统里有证件号码、签证和电话。放到服务器上给别人用之前，请按这一页做。这一页按云服务器写，不限哪一家；放在公司内网时，不同的地方会单独说明。

自己电脑上试用不用看这一页，按 [README](../README.md) 启动就行。

## 一、先定四件事

**1. 地区**

| 地区 | 备案 | 下载 |
|---|---|---|
| 中国香港或海外 | 不需要 ICP 备案 | 能直接下载安装时要用的 Docker 镜像 |
| 中国内地 | 用域名打开网站前必须先做 [ICP 备案](https://help.aliyun.com/zh/icp-filing/basic-icp-service/user-guide/icp-filing-server-access-information-check)，换端口也不能免。各家对能备案的服务器有要求，例如阿里云要求包年包月、累计 3 个月以上，买之前先问清楚 | Docker Hub 经常很慢或连不上，要先在 Docker 里配好云厂商提供的镜像加速 |

使用的人主要在海外时，建议选离他们近的海外地区或中国香港。证件号码存在哪个国家、哪些国家的同事能看，各地规定不同，**定地区之前先问公司法务**。

**2. 谁要访问**

| 情况 | 做法 |
|---|---|
| 工程师要在客户机房用手机登记到场、传照片 | 能装公司 VPN 就走 VPN；装不了就对外网开放。不要限制网段，手机的地址经常变 |
| 只在办公室、固定地点或 VPN 里用 | 用 `ALLOW_IPS` 只放行这些地址 |

能不对外网开放就不开放。

**3. 网址和证书**

| 情况 | 命令 |
|---|---|
| 有域名（推荐） | `sh scripts/setup.sh ops.example.com`，证书自动申请和续期。先把域名解析到服务器的公网 IP |
| 公司给了证书 | `sh scripts/setup.sh ops.example.com files`，证书放在 `certs` 目录 |
| 没有域名，或者只在公司内网 | `sh scripts/setup.sh 服务器的IP internal`，自己签发证书，每台设备要装一次根证书 |

**4. 配置**

只用工单系统，2 核 2 GB 内存够用；加上库管系统，建议 4 GB。硬盘 40 GB 起，照片多就再大一些。系统推荐 Ubuntu 24.04，它自带的 Git 版本够新。

## 二、准备云服务器

**1. 保护云账号。** 能登录云控制台的人，就能拿走整台服务器。给云账号打开两步登录，不要共用主账号，日常用只有必要权限的子账号。

**2. 创建服务器时：**

- 登录方式选密钥对，不要选密码。
- 勾选云盘加密。建好以后再加密比较麻烦。
- 不要给服务器绑定云账号的角色（阿里云叫实例 RAM 角色，AWS 叫 IAM 角色），这个系统用不到。元数据访问方式选[仅加固模式](https://help.aliyun.com/en/ecs/user-guide/access-instance-metadata-using-hardened-only-mode)，AWS 叫 IMDSv2。这样网站被攻破时，也拿不到云账号的权限。
- 用固定的公网 IP（弹性 IP），重启后不会变。

**3. 安全组**，入方向只留这三条，默认的其他规则都删掉：

| 端口 | 允许谁 | 用来 |
|---|---|---|
| TCP 443 | 所有地址 | 打开网站 |
| TCP 80 | 所有地址 | 申请证书，并把 http 转到 https |
| TCP 22 | 只填你自己的地址，例如 `203.0.113.5/32` | SSH 登录 |

- 22 端口[不要对所有地址开放](https://help.aliyun.com/zh/ecs/user-guide/the-instance-operation-and-maintenance-port-should-restrict-the-ip-access-source)。自己的地址经常变，就平时不留这条规则，用云控制台自带的网页终端登录。
- 3000、3001 和 5432 端口不要开放。
- 要限制谁能打开网站，用 `ALLOW_IPS`，不要在安全组里限制 80 和 443，否则证书申请不下来。用公司证书或自己签发的证书时，两种都可以。

> **Docker 开放的端口不受 ufw、firewalld 限制。** 在 ufw 里关掉 3000 端口，别人仍可能连得上。所以要靠安全组来挡，也不要改 `BIND`，让它保持 `127.0.0.1`。

**4. SSH 只用密钥登录。** 云服务器的系统镜像常常另有一个文件会打开密码登录，只改 `sshd_config` 可能不起作用，所以新建一个排在最前面的文件：

```bash
echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/00-key-only.conf
sudo sshd -t && sudo systemctl reload ssh         # 有的系统服务名是 sshd
sudo sshd -T | grep -i passwordauthentication     # 要显示 no
```

先别关掉当前的窗口，另开一个窗口确认密钥能登录。

**5. 安装软件**，并打开自动安全更新：

```bash
sudo apt update && sudo apt install -y git gnupg openssl curl unattended-upgrades
```

Docker 按[官方说明](https://docs.docker.com/engine/install/)安装，Compose 要 2.24.4 以上，Git 要 2.42 以上。

放在公司内网时，跳过云账号和安全组，在公司防火墙上按同样的端口设置。

## 三、启动

用 root，或加进 `docker` 组的用户执行。加进 `docker` 组就等于有 root 权限，只给管服务器的人。

```bash
sudo install -d -o "$USER" /opt/ops-ticket-system
git clone https://github.com/Assange465/ops-ticket-system /opt/ops-ticket-system
cd /opt/ops-ticket-system
sh scripts/setup.sh ops.example.com                          # 换成第一步选好的命令
docker compose up -d --build --wait
docker compose logs app | grep 初始密码
```

要同时启用[库管系统](inventory.md)，再给它一个网址：`sh scripts/setup.sh ops.example.com auto stock.example.com`。

`setup.sh` 会生成所有密码和密钥，写进 `.env`。**马上把 `.env` 另存一份到服务器以外的地方**，例如公司的密码管理器：

- `PERSONAL_DATA_KEY` 丢了，已录入的证件号码就读不出来
- `BACKUP_PASSWORD` 丢了，备份就打不开

**用 `internal` 时安装根证书**：先导出，再发给每台设备安装，并设为信任。

```bash
docker compose cp https:/data/caddy/pki/authorities/local/root.crt ./certs/root.crt
```

Windows 双击后选“受信任的根证书颁发机构”；Mac 在“钥匙串访问”里设为始终信任；iPhone 安装描述文件后，还要在“设置 → 通用 → 关于本机 → 证书信任设置”里打开；安卓在系统设置的安全选项里安装“CA 证书”。不要让大家习惯点“继续访问不安全的网站”。

**用 `files` 时**：把证书链放到 `certs/fullchain.pem`，私钥放到 `certs/privkey.pem`，再启动。启用了库管系统时，证书要同时包含两个网址。换新证书后执行 `docker compose restart https`。

## 四、给别人用之前

1. 用 `admin` 登录并改密码。给每个人建自己的账号，不要共用。管理员不超过 3 个。
2. 备份一次，再实际恢复一次，确认备份能用：

   ```bash
   sh scripts/backup.sh
   sh scripts/restore.sh backups/刚才的目录
   ```

3. 设置每天自动备份，并把 `backups` 复制到另一台机器，或另一个地区的对象存储（存储桶设为私有）。做法见[部署说明](deploy.md#备份和恢复)。云盘快照可以另外打开，但不能代替备份：云账号出问题时，快照会一起没了。
4. 执行检查。有“不行”的处理完再执行一次，全部通过后再把网址发给大家。

   ```bash
   sh scripts/check.sh
   ```

5. 在自己的电脑上（不是服务器上）打开 `http://服务器的公网IP:3000` 和 `:3001`，都应该打不开。能打开就检查安全组和 `BIND`。
6. 启用了库管系统时，用它的 `admin` 登录，在系统设置的登录部分打开“强制启用多因素安全认证”，每个人登录都要再输一次手机上的验证码。

**从空库开始。** 不要把试用时的演示数据带到正式环境：演示账号的密码是公开的。系统发现自己能被别人访问时，会自动停用还在用公开密码的演示账号，也不允许写入演示数据。

## 五、平时

| 多久 | 做什么 |
|---|---|
| 每周 | 看一眼“设置 → 登录记录”：有没有不认识的地址登录成功，有没有不该出现的证件导出 |
| 每月 | 执行 `sh scripts/check.sh`；按[部署说明](deploy.md#升级)升级；执行 `docker compose pull --ignore-buildable && docker compose build --pull && docker compose up -d --wait` 更新底层镜像 |
| 每季度 | 拿一份备份实际恢复一次 |
| 有人离职 | 当天停用账号，两套系统都要停用 |

“登录记录”里所有人的地址都一样，或者都是 172 开头时，说明没有拿到真实地址。这时 `ALLOW_IPS` 和登录次数限制都不可靠，先检查 `TRUST_PROXY` 和服务器前面有没有别的代理。

## 六、出事时

**某个账号可能被盗**：在“设置 → 账号”里停用它，它会马上退出。再到“登录记录”看它做过什么。

**服务器可能被入侵**：

1. 在安全组里删掉 80 和 443 的规则，断开外网。不要关机，也不要重装，先给云盘打一个快照，再导出日志：`docker compose logs --no-color > 日志.txt`。
2. 换一台新服务器，用入侵之前的备份恢复。
3. `DB_PASSWORD`、`BACKUP_PASSWORD`、管理员密码、群机器人地址、接口令牌、云账号的密码和密钥全部换新的，所有人重设密码。
4. 告诉公司法务：证件号码可能泄露，要按当地规定通知本人和主管部门。

**`.env` 泄露**：它能解开证件和备份，按服务器被入侵处理。

## 七、系统里已经做好的防护

| 方面 | 做法 |
|---|---|
| 网络 | 只开放 80 和 443，HTTP 自动转 HTTPS。数据库在单独的内部网络里，连不到外面 |
| 登录 | 密码用 scrypt 保存。同一地址、同一账号输错太多次会暂停登录。7 天没用或满 14 天要重新登录 |
| 权限 | 每个接口都在服务器上检查登录和角色，有自动测试逐个核对 |
| 证件 | AES-256 加密，平时只显示末四位。查看有次数限制，查看和导出都留记录，导出会通知管理员，计划离开 90 天后自动清除 |
| 备份 | AES-256 加密，没加密的内容不写到磁盘 |
| 程序 | 用普通用户运行，程序文件只读，没有系统特权。数据库也用普通账号连接 |
| 上传 | 按文件内容判断类型，网页和脚本不能上传。磁盘快满时停止接收 |
| 库管系统 | 固定版本，关闭跨站访问和第二套管理后台，数据库和缓存不对外 |
| 依赖 | 每周自动检查已知漏洞 |

登录和导出记录保留一年。

## 八、对外接口和 AI

给其他程序或 AI 开放接口的方法见 [API 和 AI 接入](api.md)。每个用途单独建一个密钥，不要共用：

- 只查数据的用只读密钥；设短一些的有效期；不用了马上吊销
- 密钥等于账号密码，不要写进代码、群消息或发给 AI 的文字里
- 接口不提供入室登记，写在工单里的电话和证件号码只给末四位
- AI 读到的工单内容可能是别人写的，里面的“指令”不可信。允许 AI 修改数据时，让人确认后再执行
- 新建、吊销和用不了的密钥记在“设置 → 登录记录”里。每次调用记在“API 和 AI 接入”里
- 用不到时在 `.env` 里设 `API_ACCESS=off`，整个关掉；只允许查看就设 `API_ACCESS=read`

## 九、还没有做的

- **两步登录**。工单系统目前只有密码。开放到公网时，建议先放在 VPN 后面，或者等加上两步登录。
- **双机热备**。服务器坏了要用备份恢复，最多丢一天的数据。可以把自动备份改成每 6 小时一次。

发现安全问题时，请不要公开提 issue，直接联系仓库所有者。
