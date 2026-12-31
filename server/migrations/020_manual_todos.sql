-- 手工待办。工单里等着处理的事是现算的，不在这里
create table manual_todos (
  id int generated always as identity primary key,
  title text not null,
  note text,
  owner_id int not null references users (id),
  ticket_id int references tickets (id) on delete set null,
  due_at timestamptz,
  -- 已经提醒到哪一步：today 今天到期，overdue 过了截止时间。改了责任人或截止时间就重新算
  alerted text check (alerted in ('today', 'overdue')),
  done_at timestamptz,
  done_by int references users (id),
  deleted_at timestamptz,
  deleted_by int references users (id),
  version int not null default 1,
  created_by int not null references users (id),
  updated_by int references users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index manual_todos_owner_idx on manual_todos (owner_id) where done_at is null and deleted_at is null;
create index manual_todos_creator_idx on manual_todos (created_by) where done_at is null and deleted_at is null;
create index manual_todos_due_idx on manual_todos (due_at) where done_at is null and deleted_at is null;
create index manual_todos_ticket_idx on manual_todos (ticket_id) where deleted_at is null;
