-- 保存视图：工单列表的一组筛选条件，写法和网址里的一样
create table saved_views (
  id int generated always as identity primary key,
  owner_id int not null references users (id),
  name text not null check (char_length(name) between 1 and 20),
  query jsonb not null check (jsonb_typeof(query) = 'object'),
  shared boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index saved_views_name_key on saved_views (owner_id, lower(name));
create index saved_views_shared on saved_views (id) where shared;

-- 每个人自己的默认视图、顺序和隐藏的视图。内置的和别人共享的也能设，所以按人存，不存在视图上
create table view_prefs (
  user_id int primary key references users (id),
  default_key text,
  hidden text[] not null default '{}',
  sorted text[] not null default '{}'
);
