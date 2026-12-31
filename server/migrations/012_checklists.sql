-- 模块 L：作业检查清单（不预置模板，不引用 vendors 表）

create table checklist_templates (
  id int generated always as identity primary key,
  name text not null,
  vendor text,
  end_customer_id int references end_customers,
  country text,
  site_ids int[] not null default '{}',
  active boolean not null default true,
  version int not null default 1,
  created_by int references users,
  updated_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index checklist_templates_active on checklist_templates (active);

create table checklist_template_items (
  id int generated always as identity primary key,
  template_id int not null references checklist_templates on delete cascade,
  seq int not null check (seq between 1 and 40),
  title text not null,
  note text check (note is null or char_length(note) <= 500),
  stage text not null check (stage in ('before', 'onsite', 'leave')),
  actor text not null check (actor in ('office', 'field')),
  required boolean not null default true,
  need_photo boolean not null default false,
  need_result boolean not null default false,
  blocking boolean not null default false,
  unique (template_id, seq)
);

create table visit_checklists (
  visit_id int primary key references visits on delete cascade,
  ticket_id int not null references tickets on delete cascade,
  generated_at timestamptz not null default now(),
  generated_by int references users
);

create table visit_checklist_items (
  id int generated always as identity primary key,
  visit_id int not null references visit_checklists(visit_id) on delete cascade,
  ticket_id int not null references tickets on delete cascade,
  template_id int references checklist_templates on delete set null,
  item_key text not null,
  seq int not null,
  title text not null,
  note text,
  stage text not null check (stage in ('before', 'onsite', 'leave')),
  actor text not null check (actor in ('office', 'field')),
  required boolean not null default true,
  need_photo boolean not null default false,
  need_result boolean not null default false,
  blocking boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'done', 'na')),
  result_text text,
  na_reason text,
  attachment_ids int[] not null default '{}',
  completed_by int references users,
  completed_at timestamptz,
  updated_by int references users,
  updated_at timestamptz not null default now(),
  unique (visit_id, seq),
  unique (visit_id, item_key)
);
create index visit_checklist_items_ticket_visit on visit_checklist_items (ticket_id, visit_id);

-- 现场没做完就离场、需要再次上门时写的原因
alter table visits add column checklist_note text;
