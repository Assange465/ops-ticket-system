-- 人员与登录
create table users (
  id int generated always as identity primary key,
  username text not null,
  name text not null,
  password_hash text not null,
  roles text[] not null check (roles <@ array['admin','tam','keeper','l2','l1'] and cardinality(roles) > 0),
  region text,
  phone text,
  active boolean not null default true,
  must_change_password boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index users_username_key on users (lower(username));

create table sessions (
  token_hash text primary key,
  user_id int not null references users on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index sessions_user on sessions (user_id);

-- 基础资料
create table sla_policies (
  id int generated always as identity primary key,
  code text not null unique,
  kind text not null check (kind in ('none','hours','calendar_days','business_days')),
  amount int not null default 0 check (amount >= 0),
  cutoff time,                                   -- 到期当天的截止时刻；为空时沿用报修时刻
  workdays int[] not null default '{1,2,3,4,5}', -- 1=周一 … 7=周日，仅 business_days 使用
  note text
);

create table holidays (
  country text not null,
  day date not null,
  name text not null,
  primary key (country, day)
);

create table sites (
  id int generated always as identity primary key,
  code text not null unique,
  name text not null,
  country text not null,
  timezone text not null default 'Asia/Shanghai',
  address text,
  contact text,
  onsite_confirm_required boolean not null default true, -- 上门前需要驻场确认
  worker_channel text,
  worker_contact text,
  active boolean not null default true
);

create table projects (
  id int generated always as identity primary key,
  code text not null unique,
  name text not null,
  vendor text not null,
  end_customer text,
  country text not null,
  sla_policy_id int references sla_policies,
  tam_id int references users,
  close_platforms text[] not null default '{}', -- 结单前需要确认关单的客户平台
  bad_part_return boolean not null default true, -- 坏件是否要归还
  starts_on date,
  ends_on date,
  active boolean not null default true
);

-- 工单
create table ticket_counters (day date primary key, n int not null);

create table tickets (
  id int generated always as identity primary key,
  number text not null unique,
  sr text not null,
  customer_no text,
  project_id int not null references projects,
  site_id int not null references sites,
  title text not null,
  description text not null default '',
  fault_types text[] not null default '{}',
  priority text not null default 'P3' check (priority in ('P1','P2','P3','P4')),
  high_risk boolean not null default false,
  device_sn text,
  device_model text,
  room text,
  rack text,
  u_position text,
  fault_position text,
  contact text,
  sop_url text,
  reported_at timestamptz not null,
  sla_policy_id int references sla_policies,
  sla_due_at timestamptz,
  sla_alerted text check (sla_alerted in ('at_risk','overdue')),
  overtime_category text,
  overtime_reason text,
  sla_exempt boolean not null default false,
  exempt_reason text,
  tam_id int references users,
  l2_id int references users,
  status text not null default 'new',
  status_since timestamptz not null default now(),
  resolution text,
  remote_resolved boolean not null default false,
  stuck text check (stuck in ('stuck','transferred')),
  stuck_reason text,
  follow_up_id int references users,
  next_follow_up_at timestamptz,
  completed_at timestamptz,
  close_requested_at timestamptz,
  closed_at timestamptz,
  closed_by int references users,
  close_override_reason text,
  cancelled_at timestamptz,
  cancel_reason text,
  imported boolean not null default false,
  version int not null default 1,
  created_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- 同一个 SR 只允许一张未取消的工单，多次上门记录在同一张工单下
create unique index tickets_sr_key on tickets (upper(sr)) where cancelled_at is null;
create index tickets_status on tickets (status, status_since);
create index tickets_reported on tickets (reported_at desc);
create index tickets_due on tickets (sla_due_at) where closed_at is null and cancelled_at is null;
create index tickets_device_sn on tickets (upper(device_sn));

create table visits (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  seq int not null,
  reason text,
  scheduled_at timestamptz,
  engineer_id int references users,
  support_id int references users,
  external_people text,
  onsite_confirmed boolean not null default false,
  worker_count int not null default 0 check (worker_count >= 0),
  worker_confirmed boolean not null default false,
  worker_note text,
  status text not null default 'planned' check (status in ('planned','in_progress','finished','cancelled')),
  cancel_reason text,
  arrived_at timestamptz,
  left_at timestamptz,
  result text check (result in ('fixed','revisit')),
  findings text,
  action_taken text,
  next_plan text,
  review_status text check (review_status in ('pending','approved','returned')),
  review_note text,
  reviewed_by int references users,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (ticket_id, seq),
  check (left_at is null or left_at >= arrived_at)
);
create index visits_schedule on visits (scheduled_at) where status <> 'cancelled';
create index visits_engineer on visits (engineer_id, status);
create index visits_support on visits (support_id);

-- 备件库存：一行一件
create table stock_items (
  id int generated always as identity primary key,
  name text not null,
  category text,
  pn text not null,
  sn text not null,
  vendor text,
  warehouse text not null,
  status text not null default 'in_stock' check (status in ('in_stock','reserved','out')),
  note text,
  created_at timestamptz not null default now()
);
create unique index stock_items_sn_key on stock_items (upper(sn));

-- 工单备件：申请、到货、取件、坏件归还
create table parts (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  name text not null,
  pn text,
  qty int not null default 1 check (qty > 0),
  status text not null default 'requested'
    check (status in ('requested','shortage','in_transit','arrived','picked','used','unused','cancelled')),
  deliver_to text not null default 'warehouse' check (deliver_to in ('warehouse','site')),
  eta timestamptz,
  sn text,
  stock_item_id int references stock_items,
  requested_by int references users,
  requested_at timestamptz not null default now(),
  arrived_at timestamptz,
  picked_at timestamptz,
  picked_by int references users,
  bad_sn text,
  bad_pn text,
  bad_status text check (bad_status in ('pending_return','returned','not_required')),
  returned_at timestamptz,
  return_note text,
  note text
);
create index parts_ticket on parts (ticket_id);
create index parts_status on parts (status);
create index parts_bad on parts (bad_status) where bad_status = 'pending_return';

-- 客户各平台的关单情况
create table closures (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  platform text not null,
  status text not null default 'pending' check (status in ('pending','closed')),
  closed_at timestamptz,
  note text,
  updated_by int references users,
  unique (ticket_id, platform)
);

create table attachments (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  visit_id int references visits on delete set null,
  kind text not null check (kind in ('fault','pickup','onsite','part','closure','other')),
  filename text not null,
  mime text not null,
  size int not null,
  stored_name text not null unique,
  uploaded_by int references users,
  created_at timestamptz not null default now()
);
create index attachments_ticket on attachments (ticket_id);

-- 只追加，不修改：处理记录与变更历史
create table comments (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  user_id int references users,
  body text not null,
  created_at timestamptz not null default now()
);
create index comments_ticket on comments (ticket_id, id);

create table audit_log (
  id bigint generated always as identity primary key,
  ticket_id int references tickets on delete cascade,
  ticket_version int,
  user_id int references users,
  action text not null,
  note text,
  changes jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index audit_ticket on audit_log (ticket_id, id);

create table notifications (
  id bigint generated always as identity primary key,
  user_id int not null references users on delete cascade,
  ticket_id int references tickets on delete cascade,
  body text not null,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_user on notifications (user_id, id desc);

insert into sla_policies (code, kind, amount, cutoff, note) values
  ('无', 'none', 0, null, '不计算截止时间'),
  ('5×8 NBD', 'business_days', 1, '18:00', '下一个工作日 18:00'),
  ('5×9 NBD', 'business_days', 1, '18:00', '下一个工作日 18:00'),
  ('7×24 NBD', 'calendar_days', 1, '18:00', '次日 18:00，不区分工作日'),
  ('7×24×4H', 'hours', 4, null, '报修后 4 小时。合同另有约定时请修改小时数'),
  ('3D', 'calendar_days', 3, '18:00', '第 3 个自然日 18:00'),
  ('4BD', 'business_days', 4, '18:00', '第 4 个工作日 18:00'),
  ('5BD', 'business_days', 5, '18:00', '第 5 个工作日 18:00'),
  ('15BD', 'business_days', 15, '18:00', '第 15 个工作日 18:00');
