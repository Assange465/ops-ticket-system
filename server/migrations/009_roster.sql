-- 排班模块：班次类型、每日排班快照、排班修改记录
create table shift_types (
  id int generated always as identity primary key,
  name text not null,
  short_name text not null check (char_length(short_name) between 1 and 4),
  start_time time,
  end_time time,
  on_duty boolean not null default true,
  color text not null default 'info' check (color in ('info','ok','warn','bad','mute')),
  active boolean not null default true,
  sort_order int not null default 100,
  created_at timestamptz not null default now(),
  check ((start_time is null) = (end_time is null)),
  check (not on_duty or start_time is not null)
);
create unique index shift_types_name_key on shift_types (lower(name));

create table roster_days (
  user_id int not null references users(id),
  day date not null,
  shift_type_id int not null references shift_types(id),
  start_time time,
  end_time time,
  note text,
  updated_by int references users(id),
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);
create index roster_days_day on roster_days (day, user_id);

create table roster_log (
  id bigint generated always as identity primary key,
  user_id int not null references users(id),
  day date not null,
  actor_id int not null references users(id),
  old_shift_type_id int references shift_types(id),
  old_shift_name text,
  old_start_time time,
  old_end_time time,
  old_note text,
  new_shift_type_id int references shift_types(id),
  new_shift_name text,
  new_start_time time,
  new_end_time time,
  new_note text,
  created_at timestamptz not null default now()
);
create index roster_log_cell on roster_log (user_id, day, id desc);

insert into shift_types (name, short_name, start_time, end_time, on_duty, color, sort_order) values
  ('白班', '白', '09:00', '18:00', true, 'info', 10),
  ('中班', '中', '14:00', '22:00', true, 'info', 20),
  ('夜班', '夜', '22:00', '06:00', true, 'warn', 30),
  ('远程值班', '远程', '00:00', '00:00', true, 'ok', 40),
  ('OnCall', 'OC', '00:00', '00:00', true, 'ok', 50),
  ('周末加班', '加班', '09:00', '18:00', true, 'warn', 60),
  ('休息', '休', null, null, false, 'mute', 70),
  ('休假', '假', null, null, false, 'mute', 80),
  ('培训', '培训', null, null, false, 'mute', 90);
