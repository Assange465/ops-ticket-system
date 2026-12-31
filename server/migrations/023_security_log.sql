-- 登录和账号的安全记录。用来查谁在什么时候从哪里登录、谁改了账号、谁导出了证件
create table security_log (
  id bigint generated always as identity primary key,
  event text not null,
  user_id int references users on delete set null,    -- 谁做的。登录失败时是被尝试的账号
  target_id int references users on delete set null,  -- 被修改的账号
  ip text,
  agent text,
  detail text,
  created_at timestamptz not null default now()
);
create index security_log_time on security_log (created_at);
create index security_log_user on security_log (user_id, event, created_at);

-- 很久没有使用的登录提前失效
alter table sessions add column last_seen_at timestamptz not null default now();
