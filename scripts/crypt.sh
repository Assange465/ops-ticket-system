# 备份的加密和解密，由 backup.sh 和 restore.sh 引用。用 gpg 的 AES-256，离开这套系统也能用 gpg 解开。
# 内容一直在管道里走，没加密的数据不会写到磁盘上
BACKUP_PASSWORD=$(sed -n 's/^BACKUP_PASSWORD=//p' .env 2> /dev/null | tail -n 1)
need_gpg() { command -v gpg > /dev/null || { echo '需要先安装 gpg，例如：apt install gnupg'; exit 1; }; }
# 密码从文件描述符传进去，不会出现在进程列表里
run_gpg() {
  gpg --batch --quiet --no-tty --no-symkey-cache --pinentry-mode loopback --passphrase-fd 3 "$@" 3<<PASS
$BACKUP_PASSWORD
PASS
}
# 从标准输入读，写到标准输出。没有设置密码时原样通过
seal() { if [ -n "$BACKUP_PASSWORD" ]; then run_gpg --symmetric --cipher-algo AES256; else cat; fi; }
# 参数是不带 .gpg 的文件名，加密和没加密的备份都能读
unseal() { if [ -f "$1.gpg" ]; then run_gpg --decrypt "$1.gpg"; else cat "$1"; fi; }
