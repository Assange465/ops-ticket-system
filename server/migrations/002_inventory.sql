-- 对接库管系统 InvenTree。没有接入时这些列都为空，库存照旧在工单系统里维护
alter table stock_items
  add column inventree_id int unique,
  add column inventree_location int,             -- 最近一次所在的库位，退回时放回这里
  add column synced_status text,                 -- 库管系统那边的状态；与 status 不同就表示还没同步过去
  add column sync_error text,
  drop constraint stock_items_status_check,
  add constraint stock_items_status_check check (status in ('in_stock','reserved','out','unavailable'));
create index stock_items_unsynced on stock_items (id) where inventree_id is not null and status is distinct from synced_status;

-- 低于最低库存的备件。恢复后删除，所以每次变低只提醒一次
create table low_stock (
  inventree_part int primary key,
  name text not null,
  pn text not null,
  stock numeric not null,
  minimum numeric not null,
  since timestamptz not null default now()
);
