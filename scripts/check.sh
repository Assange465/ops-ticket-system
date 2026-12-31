#!/bin/sh
# 上线检查。用法：sh scripts/check.sh。有“不行”的先处理再给别人用；“注意”的看一眼
set -u
cd "$(dirname "$0")/.."
bad=0
ok() { echo "通过  $1"; }
warn() { echo "注意  $1"; }
no() { echo "不行  $1"; bad=1; }
get() { sed -n "s/^$1=//p" .env 2> /dev/null | tail -n 1; }

echo '== 服务器 =='
if [ ! -f .env ]; then no '没有 .env，先执行 sh scripts/setup.sh 网址'
elif [ -n "$(find .env -perm /077)" ]; then no '.env 里有密码，别的用户也能读。执行 chmod 600 .env'
else ok '.env 只有当前用户能读'; fi
# Docker 开放的端口不受 ufw 之类的防火墙限制，所以直接看容器
open=$(docker compose ps --format '{{.Service}} {{.Ports}}' | grep -E '(0\.0\.0\.0|\[::\]):' | grep -v '^https ' | cut -d' ' -f1 | sort -u | tr '\n' ' ')
if [ -z "$open" ]; then ok '除 HTTPS 以外没有对外开放的端口'; else no "这些服务直接对外开放了端口：$open。把 .env 里的 BIND 改回 127.0.0.1"; fi
domain=$(get DOMAIN)
if [ -z "$domain" ]; then no '没有设置网址，先执行 sh scripts/setup.sh 网址'
else
  skip=; note=
  if [ "$(get TLS_MODE)" = internal ]; then skip=-k; note='（证书是自己签发的，没有检查）'; fi
  if curl -fsS $skip -m 15 "https://$domain/api/health" > /dev/null 2>&1; then ok "https://$domain 能打开$note"
  else warn "从服务器上打不开 https://$domain。如果设置了 ALLOW_IPS，或者内网解析不同，请换一台电脑再试；否则看 docker compose logs https"; fi
  case "$(curl -s -o /dev/null -m 15 -w '%{http_code} %{redirect_url}' "http://$domain/")" in
    30*' https://'*) ok 'http 会自动转到 https' ;;
    *) warn 'http 没有转到 https，或者从服务器上打不开' ;;
  esac
fi
if [ -n "$(get ALLOW_IPS)" ]; then ok "只允许这些网段访问：$(get ALLOW_IPS)"; else warn '没有限制来访的网段。只在公司或固定地点用时，建议在 .env 里填 ALLOW_IPS'; fi

echo '== 备份 =='
last=$(find backups -mindepth 1 -maxdepth 1 -type d -name '20*-*' -mtime -2 2> /dev/null | sort | tail -n 1)
if [ -z "$last" ]; then no '最近两天没有备份。执行 sh scripts/backup.sh，并设置每天自动备份'
elif [ -f "$last/db.dump.gpg" ]; then ok "最近的备份 $last 是加密的"
else no "最近的备份 $last 没有加密"; fi
plain=$(find backups -name '*.dump' 2> /dev/null | wc -l)
[ "$plain" -eq 0 ] || warn "backups 里还有 $plain 个没加密的旧备份，确认不用后删掉"

if docker compose config --services | grep -qx inventree-db; then
  echo '== 库管系统 =='
  p=$(get INVENTREE_ADMIN_PASSWORD)
  if [ "${#p}" -ge 12 ] && [ "$p" != "$(get ADMIN_PASSWORD)" ]; then ok '管理员密码够长，和工单系统不同'; else no 'INVENTREE_ADMIN_PASSWORD 至少 12 位，并且不能和 ADMIN_PASSWORD 一样'; fi
  case "$(get INVENTREE_DB_PASSWORD)" in ''|inventree) no 'INVENTREE_DB_PASSWORD 还是默认的' ;; *) ok '数据库密码不是默认的' ;; esac
  case "$(get INVENTORY_PUBLIC_URL)" in https://*) ok '用 HTTPS 打开' ;; *) no 'INVENTORY_PUBLIC_URL 不是 https 开头' ;; esac
fi

echo '== 工单系统 =='
docker compose exec -T app node server/src/check.ts || bad=1
echo
if [ $bad = 0 ]; then echo '可以给别人用了。'; else echo '有“不行”的项目，处理好以后再执行一次。'; fi
exit $bad
