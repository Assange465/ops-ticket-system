#!/bin/sh
# 备份数据库和附件到 backups/日期时间/。用法：sh scripts/backup.sh [保留天数，默认 30]
# 启用了库管系统时，它的数据库和图片附件也一起备份，两边的数据才对得上
set -eu
cd "$(dirname "$0")/.."
umask 077
dir="backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$dir"
# 先写到临时名字，全部成功后才改名，避免把不完整的文件当成备份
docker compose exec -T db pg_dump -U ops -d ops -Fc > "$dir/db.part"
docker compose exec -T app tar -C /data/uploads -czf - . > "$dir/uploads.part"
docker compose exec -T db pg_restore -l < "$dir/db.part" > /dev/null
if docker compose config --services | grep -qx inventree-db; then
  docker compose exec -T inventree-db pg_dump -U inventree -d inventree -Fc > "$dir/inventree-db.part"
  docker compose exec -T inventree-db pg_restore -l < "$dir/inventree-db.part" > /dev/null
  # static 每次启动都会重新生成，不用备份
  docker compose exec -T inventree tar -C /home/inventree/data --exclude=./static --exclude=./backup -czf - . > "$dir/inventree-data.part"
  mv "$dir/inventree-db.part" "$dir/inventree-db.dump"
  mv "$dir/inventree-data.part" "$dir/inventree-data.tar.gz"
fi
mv "$dir/db.part" "$dir/db.dump"
mv "$dir/uploads.part" "$dir/uploads.tar.gz"
# 只清理本脚本生成的旧备份
find backups -mindepth 1 -maxdepth 1 -type d -name '20[0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]' -mtime "+${1:-30}" -exec rm -r {} +
echo "备份完成：$dir"
