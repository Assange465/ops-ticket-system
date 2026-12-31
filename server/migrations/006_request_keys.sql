-- 网络不稳时网页会自动重发同一次提交。记下处理结果，重发时直接返回，不会重复执行
create table request_keys (
  user_id int not null references users on delete cascade,
  key uuid not null,
  request text not null,
  status int,      -- 为空表示还在处理
  response text,
  created_at timestamptz not null default now(),
  primary key (user_id, key)
);
create index request_keys_created on request_keys (created_at);
