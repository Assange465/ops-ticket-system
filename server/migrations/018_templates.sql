-- 建单模板。范围三项都为空时适用于所有项目
create table ticket_templates (
  id int generated always as identity primary key,
  name text not null,
  project_id int references projects (id),
  vendor text,
  country text,
  active boolean not null default true,
  version int not null default 1,
  -- 要带入的内容。不存 SR、客户工单号、设备 SN 和报修时间
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  created_by int references users (id),
  updated_by int references users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (project_id is null or (vendor is null and country is null))
);
create unique index ticket_templates_name_key on ticket_templates (lower(name));

-- 常用语。owner_id 为空表示所有人都能用
create table phrases (
  id int generated always as identity primary key,
  use text not null check (use in ('findings', 'action', 'next_plan', 'review_return', 'comment')),
  title text not null,
  body text not null,
  fault_type text,
  vendor text,
  owner_id int references users (id),
  created_by int references users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index phrases_owner on phrases (owner_id, use);
