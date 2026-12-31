#!/bin/sh
# 用备份覆盖现有数据。用法：sh scripts/restore.sh backups/20261231-020000
set -eu
cd "$(dirname "$0")/.."
dir="${1:?请写上备份目录}"
[ -f "$dir/db.dump" ] && [ -f "$dir/uploads.tar.gz" ] || { echo "$dir 里没有完整的备份"; exit 1; }
inventory=
if docker compose config --services | grep -qx inventree-db; then
  if [ -f "$dir/inventree-db.dump" ] && [ -f "$dir/inventree-data.tar.gz" ]; then inventory=yes
  else echo "$dir 里没有库管系统的备份。只恢复工单会和现在的库存对不上，请换一份备份，或先停用库管系统"; exit 1; fi
fi
if [ "${2:-}" != "--yes" ]; then
  printf '现有的工单%s会被 %s 里的内容覆盖。确认请输入 yes：' "${inventory:+和库存}" "$dir"
  read -r answer
  [ "$answer" = yes ] || exit 1
fi
docker compose stop app
docker compose exec -T db pg_restore -U ops -d ops --clean --if-exists --single-transaction < "$dir/db.dump"
docker compose run --rm -T --no-deps app tar -C /data/uploads -xzf - < "$dir/uploads.tar.gz"
if [ -n "$inventory" ]; then
  docker compose stop inventree inventree-worker
  docker compose exec -T inventree-db pg_restore -U inventree -d inventree --clean --if-exists --single-transaction < "$dir/inventree-db.dump"
  docker compose run --rm -T --no-deps inventree-setup tar -C /home/inventree/data -xzf - < "$dir/inventree-data.tar.gz"
  docker compose up -d inventree inventree-worker
fi
docker compose up -d --wait app
echo "恢复完成"
