-- 接口密钥。外部程序和 AI 工具用它代替本人访问 /api/v1 和 /mcp。只存哈希，明文只在新建时显示一次
create table api_keys (
  id int generated always as identity primary key,
  user_id int not null references users on delete cascade,
  name text not null,
  token_hash text not null unique,
  hint text not null, -- 末四位，用来认是哪一个
  can_write boolean not null default false,
  expires_at timestamptz not null,
  last_used_at timestamptz,
  last_used_ip text,
  revoked_at timestamptz,
  revoked_by int references users,
  created_at timestamptz not null default now()
);
create index api_keys_user on api_keys (user_id);

-- 每次调用一行，不存参数和内容
create table api_calls (
  id bigint generated always as identity primary key,
  key_id int not null references api_keys on delete cascade,
  channel text not null check (channel in ('api', 'mcp')),
  operation text not null,
  ticket_id int references tickets on delete set null,
  error text, -- 为空表示成功
  created_at timestamptz not null default now()
);
create index api_calls_key on api_calls (key_id, id);
create index api_calls_created on api_calls (created_at);
create index api_calls_ticket on api_calls (ticket_id) where ticket_id is not null;

-- 通过接口做的修改，除了记在本人名下，还要看得出用的是哪个密钥
alter table audit_log add column api_key_id int references api_keys on delete set null;
alter table comments add column api_key_id int references api_keys on delete set null;
