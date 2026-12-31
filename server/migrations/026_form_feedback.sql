-- 按用户圈出的意见改字段。只停用，不删旧数据：tickets 的 title、priority、sop_url、close_override_reason，
-- visits 的 worker_confirmed，customer_sla 里分优先级的规则，以及 ticket_templates 和 phrases 两张表都原样留着。

-- ---------- 标题 ----------
-- 不再填标题。列表和通知里显示故障类型；没有类型时用描述的第一行，再没有就用以前填的标题
create function ticket_summary(types text[], description text, title text) returns text language sql immutable parallel safe as $$
  select coalesce(
    nullif(array_to_string(types, '、'), ''),
    nullif(left(btrim(split_part(btrim(coalesce(description, ''), E' \r\n\t'), E'\n', 1), E' \r\t'), 80), ''),
    nullif(title, ''),
    '没有写故障')
$$;
alter table tickets alter column title drop not null;
alter table tickets add column summary text not null generated always as (ticket_summary(fault_types, description, title)) stored;

-- ---------- 优先级 ----------
-- 客户只留一条 SLA 规则（priority 为空的那条）。没选优先级时一直按 P3 算，所以有 P3 规则的客户用 P3 那条，免得截止时间悄悄放宽。
-- 原来的默认规则管的是没有单独设过的几个优先级，先记到它们名下，再换掉
insert into customer_sla (customer_id, priority, sla_policy_id)
select d.customer_id, p.priority, d.sla_policy_id from customer_sla d cross join (values ('P1'), ('P2'), ('P4')) p (priority)
where d.priority is null
  and exists (select 1 from customer_sla x where x.customer_id = d.customer_id and x.priority = 'P3')
  and not exists (select 1 from customer_sla x where x.customer_id = d.customer_id and x.priority = p.priority);
update customer_sla d set sla_policy_id = c.sla_policy_id from customer_sla c where d.priority is null and c.customer_id = d.customer_id and c.priority = 'P3';
insert into customer_sla (customer_id, priority, sla_policy_id)
select c.customer_id, null, c.sla_policy_id from customer_sla c
where c.priority = 'P3' and not exists (select 1 from customer_sla d where d.customer_id = c.customer_id and d.priority is null);
-- 存好的导入列对应里不再有“优先级”，留着会选不了这份模板
update import_templates set mapping = (select coalesce(jsonb_object_agg(key, value), '{}') from jsonb_each(mapping) where value is distinct from '"priority"')
where exists (select 1 from jsonb_each(mapping) where value = '"priority"');

-- ---------- 没有“待工人”这个状态 ----------
-- 这些工单时间和工程师都定了，驻场也确认了，只差工人回话，所以转到“已预约”
update tickets set status = 'scheduled' where status = 'waiting_worker';
update saved_views set query = jsonb_set(query, '{status}', to_jsonb((
  select string_agg(v, ',' order by n) from (
    select v, min(n) n from unnest(string_to_array(replace(query ->> 'status', 'waiting_worker', 'scheduled'), ',')) with ordinality x (v, n) group by v) y)))
where query ->> 'status' like '%waiting_worker%';

-- ---------- SOP 原文件 ----------
alter table attachments
  drop constraint attachments_kind_check,
  add constraint attachments_kind_check check (kind in ('fault','pickup','onsite','part','closure','handover','sop','other'));

-- ---------- 设备档案 ----------
-- 一个 SN 一条。建单、修改和导入工单时自动更新，再报修时带出来
create table devices (
  id int generated always as identity primary key,
  sn text not null,
  model text,
  project_id int references projects,
  site_id int references sites,
  room text,
  rack text,
  u_position text,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index devices_sn on devices (upper(sn));
create index devices_site on devices (site_id);

-- 已有的工单：位置取最近一次的，型号取最近填过的
insert into devices (sn, model, project_id, site_id, room, rack, u_position)
select distinct on (upper(t.device_sn)) t.device_sn,
  coalesce(t.device_model, (select m.device_model from tickets m where upper(m.device_sn) = upper(t.device_sn) and m.device_model is not null and m.cancelled_at is null order by m.reported_at desc, m.id desc limit 1)),
  t.project_id, t.site_id, t.room, t.rack, t.u_position
from tickets t where btrim(t.device_sn) <> '' and t.cancelled_at is null
order by upper(t.device_sn), t.reported_at desc, t.id desc;
