-- 最终客户与客户级 SLA 规则
create table end_customers (
  id int generated always as identity primary key,
  name text not null,
  note text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index end_customers_name_key on end_customers (lower(name));

alter table projects add column end_customer_id int references end_customers;

insert into end_customers (name)
select distinct on (lower(trim(end_customer))) trim(end_customer)
from projects
where end_customer is not null and trim(end_customer) <> ''
order by lower(trim(end_customer)), id;

update projects p
set end_customer_id = ec.id
from end_customers ec
where p.end_customer is not null
  and trim(p.end_customer) <> ''
  and lower(ec.name) = lower(trim(p.end_customer));

alter table projects drop column end_customer;

create table customer_sla (
  id int generated always as identity primary key,
  customer_id int not null references end_customers on delete cascade,
  priority text check (priority in ('P1', 'P2', 'P3', 'P4')),
  sla_policy_id int not null references sla_policies
);
create unique index customer_sla_priority_key on customer_sla (customer_id, priority) where priority is not null;
create unique index customer_sla_default_key on customer_sla (customer_id) where priority is null;

-- 扩展 SLA 规则
alter table sla_policies drop constraint if exists sla_policies_kind_check;
alter table sla_policies add constraint sla_policies_kind_check
  check (kind in ('none', 'hours', 'calendar_days', 'business_days', 'business_hours'));

alter table sla_policies
  add column service_from time,
  add column service_to time,
  add column late_after time,
  add column stop_at text check (stop_at in ('closed', 'resolved')),
  add column risk_hours int check (risk_hours is null or risk_hours >= 0);

alter table sla_policies add constraint sla_policies_service_hours_check
  check (
    (kind = 'business_hours' and service_from is not null and service_to is not null and service_from < service_to)
    or (kind <> 'business_hours' and service_from is null and service_to is null)
  );

alter table sla_policies add constraint sla_policies_late_after_check
  check (late_after is null or kind in ('calendar_days', 'business_days'));

-- 工单记录 SLA 来源和创建/重算时的停表、预警设置
alter table tickets
  add column sla_source text not null default 'none' check (sla_source in ('manual', 'project', 'customer', 'none')),
  add column sla_stop text check (sla_stop in ('closed', 'resolved')),
  add column sla_risk_hours int check (sla_risk_hours is null or sla_risk_hours >= 0);

update tickets t
set sla_source = case
  when t.sla_policy_id is null then 'none'
  when p.sla_policy_id = t.sla_policy_id then 'project'
  else 'manual'
end
from projects p
where p.id = t.project_id;
