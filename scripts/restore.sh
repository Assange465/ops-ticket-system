#!/bin/sh
# 用备份覆盖现有数据。用法：sh scripts/restore.sh backups/20261231-020000
set -eu
cd "$(dirname "$0")/.."
dir="${1:?请写上备份目录}"
[ -f "$dir/db.dump" ] && [ -f "$dir/uploads.tar.gz" ] || { echo "$dir 里没有完整的备份"; exit 1; }
if [ "${2:-}" != "--yes" ]; then
  printf '现有的工单会被 %s 里的内容覆盖。确认请输入 yes：' "$dir"
  read -r answer
  [ "$answer" = yes ] || exit 1
fi
docker compose stop app
docker compose exec -T db pg_restore -U ops -d ops --clean --if-exists --single-transaction < "$dir/db.dump"
docker compose run --rm -T --no-deps app tar -C /data/uploads -xzf - < "$dir/uploads.tar.gz"
docker compose up -d --wait app
echo "恢复完成"
