-- 模块 I：入室登记

create table access_requests (
  id int generated always as identity primary key,
  site_id int not null references sites,
  project_id int references projects,
  ticket_id int references tickets on delete set null,
  reason text not null,
  planned_in timestamptz not null,
  planned_out timestamptz not null check (planned_out >= planned_in),
  note text,
  version int not null default 1,
  created_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index access_requests_time on access_requests (planned_out, planned_in);
create index access_requests_site on access_requests (site_id, planned_in);
create index access_requests_ticket on access_requests (ticket_id) where ticket_id is not null;

-- 姓名整个保存，不拆开。选了系统里的人时，姓名和公司跟着账号
create table access_people (
  id int generated always as identity primary key,
  request_id int not null references access_requests on delete cascade,
  position int not null default 0,
  user_id int references users,
  name text not null,
  company text,
  status text not null default 'todo' check (status in ('todo','submitted','approved','rejected','entered','left','cancelled')),
  reason text,
  actual_in timestamptz,
  actual_out timestamptz check (actual_out >= actual_in)
);
create index access_people_request on access_people (request_id, position);
create index access_people_user on access_people (user_id) where user_id is not null;
create index access_people_name on access_people (lower(name));
create unique index access_people_once on access_people (request_id, user_id) where user_id is not null;
create unique index access_people_once_outside on access_people (request_id, lower(name), lower(coalesce(company, ''))) where user_id is null;

create table access_log (
  id bigint generated always as identity primary key,
  request_id int not null references access_requests on delete cascade,
  user_id int references users,
  action text not null,
  changes jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index access_log_request on access_log (request_id, id desc);
