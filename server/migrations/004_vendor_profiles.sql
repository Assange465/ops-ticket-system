-- 按厂商配置流程与自定义字段
create table vendors (
  id int generated always as identity primary key,
  name text not null,
  sr_label text not null default 'SR',
  review_required boolean not null default true,
  required_photos text[] not null default '{}' check (required_photos <@ array['fault','onsite','part']),
  require_new_sn boolean not null default true,
  require_bad_sn boolean not null default true,
  close_platforms text[] not null default '{}',
  extra_fields jsonb not null default '[]' check (jsonb_typeof(extra_fields) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index vendors_name_key on vendors (lower(name));

-- 按现有 projects.vendor 去重回填默认厂商配置
insert into vendors (name)
select distinct on (lower(trim(vendor))) trim(vendor)
from projects
where vendor is not null and trim(vendor) <> ''
order by lower(trim(vendor)), id
on conflict do nothing;

-- 规范化已有 projects.vendor 的大小写/首尾空格与 vendors.name 对齐
update projects p
set vendor = v.name
from vendors v
where p.vendor is not null
  and trim(p.vendor) <> ''
  and lower(trim(p.vendor)) = lower(v.name)
  and p.vendor is distinct from v.name;

-- 工单与上门记录的自定义字段值
alter table tickets
  add column extra jsonb not null default '{}' check (jsonb_typeof(extra) = 'object');

alter table visits
  add column extra jsonb not null default '{}' check (jsonb_typeof(extra) = 'object');
