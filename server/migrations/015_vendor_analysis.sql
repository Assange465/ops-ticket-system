-- 模块 O：厂商远程分析和客户平台提交跟踪

create table vendor_analyses (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  visit_id int references visits on delete set null,
  seq int not null,
  vendor_case_no text,
  submitted_at timestamptz not null default now(),
  submitted_by int references users,
  problem text not null,
  can_collect_logs boolean not null default true,
  no_log_reason text,
  status text not null default 'waiting' check (status in ('waiting','answered','cancelled')),
  answered_at timestamptz,
  conclusion text,
  next_step text check (next_step in ('recovered','retry','need_part','more_logs')),
  answered_by int references users,
  requested_part_id int references parts on delete set null,
  reminded_count int not null default 0,
  last_reminded_at timestamptz,
  created_at timestamptz not null default now(),
  unique (ticket_id, seq)
);

-- 同一张工单同时只能有一次等待厂商回复的分析
create unique index vendor_analyses_one_waiting on vendor_analyses (ticket_id) where status = 'waiting';
create index vendor_analyses_waiting_remind on vendor_analyses (submitted_at, last_reminded_at) where status = 'waiting';

create table vendor_analysis_files (
  id int generated always as identity primary key,
  analysis_id int not null references vendor_analyses on delete cascade,
  ticket_id int not null references tickets on delete cascade,
  filename text not null,
  mime text not null,
  size bigint not null,
  stored_name text not null unique,
  uploaded_by int references users,
  created_at timestamptz not null default now()
);

create index vendor_analysis_files_analysis on vendor_analysis_files (analysis_id);

-- 客户平台提交跟踪字段
alter table closures
  add column submitted_at timestamptz,
  add column submitted_by int references users,
  add column submit_note text,
  add column submit_reminded_at timestamptz,
  add column close_reminded_at timestamptz;

-- 定时检查高性能部分索引
create index tickets_waiting_closure_remind on tickets (completed_at, id)
  where close_requested_at is not null and closed_at is null and cancelled_at is null and imported = false;

create index closures_pending_remind on closures (ticket_id, submitted_at)
  where status = 'pending' and platform <> '客户';

create index closures_submitted_pending_remind on closures (submitted_at, close_reminded_at)
  where status = 'pending' and submitted_at is not null and platform <> '客户';
