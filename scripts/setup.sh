#!/bin/sh
# 上线前的准备：生成随机密码和密钥，写好 .env。可以重复执行，已经有的密码不会改。
# 用法：sh scripts/setup.sh 网址 [证书方式] [库管系统的网址]
#   sh scripts/setup.sh ops.example.com                               公网，自动申请证书
#   sh scripts/setup.sh ops.example.com auto stock.example.com        同时启用库管系统
#   sh scripts/setup.sh 192.168.1.20 internal                         只在内网用，自己签发证书
#   sh scripts/setup.sh ops.example.com files                         用公司的证书，放在 certs 目录
set -eu
cd "$(dirname "$0")/.."
umask 077
usage() { sed -n '3,7s/^# \{0,1\}//p' "$0"; exit 1; }
domain=${1:-}; tls=${2:-auto}; stock=${3:-}
[ -n "$domain" ] || usage
for d in "$domain" $stock; do
  case "$d" in *[!A-Za-z0-9.-]*) echo "网址只写域名或 IP，不要带 https:// 和斜杠：$d"; exit 1 ;; esac
done
case "$tls" in auto|internal|files) ;; *) usage ;; esac
if [ "$tls" = auto ]; then case "$domain" in *[!0-9.]*) ;; *) echo "IP 地址不能自动申请证书。内网用请写：sh scripts/setup.sh $domain internal"; exit 1 ;; esac; fi
command -v openssl > /dev/null || { echo '需要先安装 openssl'; exit 1; }

[ -f .env ] || cp .env.example .env
chmod 600 .env
get() { sed -n "s/^$1=//p" .env | tail -n 1; }
# 以前启用过库管系统的，这次没写网址也保持启用
case "$(get COMPOSE_FILE)" in *inventory*)
  [ -n "$stock" ] || stock=$(get INVENTORY_DOMAIN)
  [ -n "$stock" ] || { echo "已经启用了库管系统，请把它的网址也写上，例如：sh scripts/setup.sh $domain $tls stock.example.com"; exit 1; } ;;
esac
# 有这一行就替换（包括前面带 # 的），没有就加在最后
put() {
  K="$1" V="$2" awk 'BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] }
    { line = $0; sub(/^# ?/, "", line) }
    index(line, k "=") == 1 { if (!done) print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }' .env > .env.part
  mv .env.part .env
}
random() { openssl rand -hex "$1"; }
# 没有填的才生成
need() { [ -n "$(get "$1")" ] || put "$1" "$2"; }

old=$(get DB_PASSWORD)
if [ -z "$old" ] || [ "$old" = ops ]; then
  new=$(random 24)
  # 已经试用过的库，密码存在数据库里，要一起改
  project=$(docker compose config 2> /dev/null | sed -n 's/^name: //p')
  if [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.volume=db)" ]; then
    docker compose up -d --wait db
    printf "alter role ops password '%s';" "$new" | docker compose exec -T db psql -q -v ON_ERROR_STOP=1 -U ops -d ops
  fi
  put DB_PASSWORD "$new"
fi
need PERSONAL_DATA_KEY "$(random 32)"
need BACKUP_PASSWORD "$(random 24)"
put DOMAIN "$domain"
put TLS_MODE "$tls"
put PUBLIC_URL "https://$domain"
put COOKIE_SECURE true
put TRUST_PROXY true
files=docker-compose.yml:docker-compose.online.yml
if [ -n "$stock" ]; then
  files=$files:docker-compose.inventory.yml
  put INVENTORY_DOMAIN "$stock"
  put INVENTORY_PUBLIC_URL "https://$stock"
  need INVENTREE_ADMIN_PASSWORD "$(random 12)"
  need INVENTREE_DB_PASSWORD "$(random 24)"
fi
put COMPOSE_FILE "$files"
mkdir -p certs
# 服务器的默认权限设得比较严时，容器里的程序会读不到这些文件
chmod -R go+rX docker server web package.json package-lock.json
docker compose config -q

cat <<TEXT
.env 已经写好，只有当前用户能读。

1. 现在就把 .env 另存一份到服务器以外的地方，例如公司的密码管理器。
   PERSONAL_DATA_KEY 丢了，已录入的证件号码就读不出来；BACKUP_PASSWORD 丢了，备份就打不开。
2. 启动：docker compose up -d --build --wait
3. 看管理员的初始密码：docker compose logs app | grep 初始密码
4. 登录并改密码后，检查一遍：sh scripts/check.sh
TEXT
[ "$tls" != files ] || echo '注意：启动前先把证书放到 certs/fullchain.pem，私钥放到 certs/privkey.pem。'
[ "$tls" != internal ] || echo '注意：每台设备要先安装根证书，否则浏览器会提示不安全。做法见 docs/security.md。'
