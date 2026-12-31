-- 导入模板、导入批次记录与并行更新版本追踪
create table import_templates (
  id int generated always as identity primary key,
  name text not null,
  mapping jsonb not null,
  created_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index import_templates_name_key on import_templates (lower(name));

create table import_batches (
  id int generated always as identity primary key,
  filename text not null,
  file_sha256 text not null,
  user_id int references users,
  update_mode boolean not null default false,
  total_rows int not null default 0,
  created_count int not null default 0,
  updated_count int not null default 0,
  unchanged_count int not null default 0,
  modified_count int not null default 0,
  skipped_count int not null default 0,
  failed_count int not null default 0,
  created_at timestamptz not null default now()
);
create index import_batches_sha256 on import_batches (file_sha256);
create index import_batches_created on import_batches (created_at desc, id desc);

alter table tickets
  add column imported_version int,
  add column import_batch_id int references import_batches on delete set null;

-- 回填已有导入工单的初始版本：取导入审计记录的最小版本号（通常为 1）；
-- 如果导入后在新系统里编辑过，tickets.version 会大于 imported_version，从而被识别为“已改过”。
update tickets t
set imported_version = coalesce(
  (select min(a.ticket_version) from audit_log a where a.ticket_id = t.id and a.action = '导入'),
  1
)
where t.imported = true and t.imported_version is null;
