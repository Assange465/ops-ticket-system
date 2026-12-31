#!/bin/sh
# 备份数据库和附件到 backups/日期时间/。用法：sh scripts/backup.sh [保留天数，默认 30]
# .env 里有 BACKUP_PASSWORD 时会加密，恢复时要用同一个密码。
# 启用了库管系统时，它的数据库和图片附件也一起备份，两边的数据才对得上
set -eu
cd "$(dirname "$0")/.."
umask 077
. scripts/crypt.sh
ext=
[ -z "$BACKUP_PASSWORD" ] || { need_gpg; ext=.gpg; }
dir="backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$dir"
# 先写到临时名字，全部成功后才改名，避免把不完整的文件当成备份。
# sh 的管道只看最后一个命令的结果，所以导出失败要另外记下来
save() {
  name=$1; shift
  failed=$({ { "$@" < /dev/null || echo 1 >&4; } | seal > "$dir/$name.part$ext" || echo 1 >&4; } 4>&1)
  [ -z "$failed" ] || { echo "备份失败：$name 没有导出完整。$dir 里的 .part 文件不能用来恢复"; exit 1; }
  files="${files:-} $name"
}
save db.dump docker compose exec -T db pg_dump -U ops -d ops -Fc
save uploads.tar.gz docker compose exec -T app tar -C /data/uploads -czf - .
unseal "$dir/db.dump.part" | docker compose exec -T db pg_restore -l > /dev/null
unseal "$dir/uploads.tar.gz.part" | gzip -t
if docker compose config --services | grep -qx inventree-db; then
  save inventree-db.dump docker compose exec -T inventree-db pg_dump -U inventree -d inventree -Fc
  # static 每次启动都会重新生成，不用备份
  save inventree-data.tar.gz docker compose exec -T inventree tar -C /home/inventree/data --exclude=./static --exclude=./backup -czf - .
  unseal "$dir/inventree-db.dump.part" | docker compose exec -T inventree-db pg_restore -l > /dev/null
  unseal "$dir/inventree-data.tar.gz.part" | gzip -t
fi
for f in $files; do mv "$dir/$f.part$ext" "$dir/$f$ext"; done
[ -n "$ext" ] || echo '注意：备份没有加密，里面有证件号码和解开它的密钥。放到服务器上使用前，先执行 scripts/setup.sh'
# 只清理本脚本生成的旧备份
find backups -mindepth 1 -maxdepth 1 -type d -name '20[0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]' -mtime "+${1:-30}" -exec rm -r {} +
echo "备份完成：$dir"
