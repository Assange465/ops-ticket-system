-- 备件领用、坏件去向，以及把坏件和没用上的新件还给厂商
alter table parts
  add column rma_no text,
  add column is_disk boolean not null default false,
  add column eta_alerted timestamptz,          -- 已经提醒过的那个预计到货时间，改了时间会重新提醒
  add column picked_by_external text,          -- 领件的人没有账号时填姓名
  add column pick_recorded_by int references users,
  add column bad_to_reason text,               -- 没有按默认去向处理的原因
  add column handover_to text,                     -- 留在客户现场：交给了谁
  add column handover_at timestamptz,
  add column handover_note text,                   -- 签收说明
  add column return_to text check (return_to in ('stock','vendor')), -- 没用上的新件：放回自有库存，还是还给厂商
  add column vendor_returned_at timestamptz,   -- 没用上的新件还给厂商的时间
  add column waiting_since timestamptz,        -- 从什么时候起在工程师手里，或在仓库里等着还厂商
  add column return_alerted_at timestamptz,
  drop constraint parts_bad_status_check,
  add constraint parts_bad_status_check check (bad_status in ('pending_return','in_warehouse','left_onsite','returned','not_required'));

update parts set is_disk = true where name ~* '硬盘|SSD|HDD|NVMe';
update parts p set waiting_since = coalesce(
  (select max(v.left_at) from visits v where v.ticket_id = p.ticket_id and v.status = 'finished'), p.picked_at, p.requested_at)
where p.bad_status = 'pending_return' or (p.status = 'unused' and p.returned_at is null);

drop index parts_bad;
create index parts_waiting on parts (waiting_since) where waiting_since is not null;
create index parts_eta on parts (eta) where status in ('requested','shortage','in_transit') and eta is not null;

alter table projects add column bad_disk_stays boolean not null default false; -- 坏硬盘留在客户现场，不带走

alter table vendors
  add column return_day int check (return_day between 1 and 28), -- 每月几号返还
  add column return_reminded date;                               -- 已经处理过的返还日

-- 留在现场时，交接单、签收单的照片
alter table attachments
  drop constraint attachments_kind_check,
  add constraint attachments_kind_check check (kind in ('fault','pickup','onsite','part','closure','handover','other'));

create table return_batches (
  id int generated always as identity primary key,
  number text not null unique,
  vendor text not null,
  status text not null default 'draft' check (status in ('draft','shipped','signed','cancelled')),
  planned_on date,
  shipped_at timestamptz,
  tracking_no text,
  signed_by text,
  signed_at timestamptz,
  note text,
  cancel_reason text,
  receipt_name text,
  receipt_mime text,
  receipt_stored text,
  created_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index return_batches_vendor on return_batches (lower(vendor), status);

create table return_items (
  id int generated always as identity primary key,
  batch_id int not null references return_batches on delete cascade,
  part_id int not null references parts on delete cascade,
  kind text not null check (kind in ('bad','good')),
  live boolean not null default true, -- 批次取消，或厂商没有收这一件时为 false
  missing_reason text,
  unique (batch_id, part_id)
);
-- 同一件同时只能在一个批次里
create unique index return_items_live on return_items (part_id) where live;
