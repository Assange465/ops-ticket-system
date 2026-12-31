-- 月度入室信息：哪些机房、哪个包间，在哪段时间里已经授权了哪些人、可以做什么

create table site_entries (
  id int generated always as identity primary key,
  room text not null,
  people text[] not null default '{}',
  permitted text,
  valid_from date not null,
  valid_to date not null check (valid_to >= valid_from),
  method text,
  contact text,
  version int not null default 1,
  created_by int references users,
  updated_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index site_entries_time on site_entries (valid_to, valid_from);

create table site_entry_sites (
  entry_id int not null references site_entries on delete cascade,
  site_id int not null references sites,
  primary key (entry_id, site_id)
);
create index site_entry_sites_site on site_entry_sites (site_id);

-- 授权信息的原文件
create table site_entry_files (
  id int generated always as identity primary key,
  entry_id int not null references site_entries on delete cascade,
  filename text not null,
  mime text not null,
  size int not null,
  stored_name text not null unique,
  uploaded_by int references users,
  created_at timestamptz not null default now()
);
create index site_entry_files_entry on site_entry_files (entry_id);
