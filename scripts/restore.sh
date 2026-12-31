#!/bin/sh
# 用备份覆盖现有数据。用法：sh scripts/restore.sh backups/20261231-020000
# 加密的备份要用当时的 BACKUP_PASSWORD，换了服务器就把原来的 .env 也拿过来
set -eu
cd "$(dirname "$0")/.."
. scripts/crypt.sh
dir="${1:?请写上备份目录}"
has() { [ -f "$dir/$1" ] || [ -f "$dir/$1.gpg" ]; }
has db.dump && has uploads.tar.gz || { echo "$dir 里没有完整的备份"; exit 1; }
inventory=
if docker compose config --services | grep -qx inventree-db; then
  if has inventree-db.dump && has inventree-data.tar.gz; then inventory=yes
  else echo "$dir 里没有库管系统的备份。只恢复工单会和现在的库存对不上，请换一份备份，或先停用库管系统"; exit 1; fi
fi
if [ "${2:-}" != "--yes" ]; then
  printf '现有的工单%s会被 %s 里的内容覆盖。确认请输入 yes：' "${inventory:+和库存}" "$dir"
  read -r answer
  [ "$answer" = yes ] || exit 1
fi
# 先把加密的文件都完整解一遍再动现有数据，密码不对或文件坏了时什么都不会改
if [ -f "$dir/db.dump.gpg" ]; then
  need_gpg
  [ -n "$BACKUP_PASSWORD" ] || { echo '这份备份是加密的，请先在 .env 里填上当时的 BACKUP_PASSWORD'; exit 1; }
  for f in "$dir"/*.gpg; do
    unseal "${f%.gpg}" > /dev/null || { echo "解不开 $f：BACKUP_PASSWORD 和备份时的不一样，或者文件坏了。现有数据没有动"; exit 1; }
  done
fi
docker compose stop app
unseal "$dir/db.dump" | docker compose exec -T db pg_restore -U ops -d ops --clean --if-exists --no-owner --single-transaction
unseal "$dir/uploads.tar.gz" | docker compose run --rm -T --no-deps app tar -C /data/uploads -xzf -
if [ -n "$inventory" ]; then
  docker compose stop inventree inventree-worker
  unseal "$dir/inventree-db.dump" | docker compose exec -T inventree-db pg_restore -U inventree -d inventree --clean --if-exists --single-transaction
  unseal "$dir/inventree-data.tar.gz" | docker compose run --rm -T --no-deps inventree-setup tar -C /home/inventree/data -xzf -
  docker compose up -d inventree inventree-worker
fi
docker compose up -d --wait app
echo "恢复完成"
