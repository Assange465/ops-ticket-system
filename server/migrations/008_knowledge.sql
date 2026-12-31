-- 模块 G：SOP 库和故障库

create table sops (
  id int generated always as identity primary key,
  title text not null,
  kind text not null,
  active boolean not null default true,
  version int not null default 1, -- 当前版本
  search text not null default '', -- 当前版本里能搜到的全部文字，保存时算好
  created_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index sops_name on sops (lower(title), lower(kind));

create table sop_versions (
  id int generated always as identity primary key,
  sop_id int not null references sops on delete cascade,
  version int not null,
  summary text,
  body text not null default '',
  url text,
  vendors text[] not null default '{}',
  models text[] not null default '{}',
  fault_types text[] not null default '{}',
  note text,
  created_by int references users,
  created_at timestamptz not null default now(),
  unique (sop_id, version)
);

create table fault_cases (
  id int generated always as identity primary key,
  title text not null,
  symptom text not null,
  cause text,
  solution text,
  level text check (level in ('P1','P2','P3','P4')),
  state text not null default 'open' check (state in ('open','solved')),
  vendors text[] not null default '{}',
  models text[] not null default '{}',
  fault_types text[] not null default '{}',
  source_ticket_id int references tickets on delete set null,
  active boolean not null default true,
  version int not null default 1,
  search text not null default '',
  created_by int references users,
  updated_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 附件先上传，保存 SOP 或案例时再关联。没变的附件由几个版本共用一个文件
create table knowledge_files (
  id int generated always as identity primary key,
  filename text not null,
  stored_name text not null unique,
  mime text not null,
  size bigint not null,
  content text, -- 提取出来的文字
  text_state text not null check (text_state in ('ok','empty','failed','none')),
  uploaded_by int references users,
  created_at timestamptz not null default now()
);
create table knowledge_links (
  file_id int not null references knowledge_files,
  sop_version_id int references sop_versions on delete cascade,
  case_id int references fault_cases on delete cascade,
  position int not null default 0,
  check (num_nonnulls(sop_version_id, case_id) = 1),
  unique (sop_version_id, file_id),
  unique (case_id, file_id)
);
create index knowledge_links_file on knowledge_links (file_id);

-- 人手动关联到工单的资料。推荐的不存，每次现算
create table ticket_knowledge (
  ticket_id int not null references tickets on delete cascade,
  sop_id int references sops on delete cascade,
  case_id int references fault_cases on delete cascade,
  created_by int references users,
  created_at timestamptz not null default now(),
  check (num_nonnulls(sop_id, case_id) = 1),
  unique (ticket_id, sop_id),
  unique (ticket_id, case_id)
);
