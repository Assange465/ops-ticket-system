#!/bin/sh
# 只在第一次建库时执行。工单系统用普通账号 ops 连接，不用数据库的超级管理员：
# 万一网站被攻破，也不能通过数据库读服务器上的文件或执行命令。
set -eu
psql -v ON_ERROR_STOP=1 -v pw="$POSTGRES_PASSWORD" -U postgres -d postgres <<'SQL'
create role ops login password :'pw';
alter database ops owner to ops;
create database ops_test owner ops;
-- 超级管理员不设密码，只能在数据库容器里用
alter role postgres password null;
SQL
