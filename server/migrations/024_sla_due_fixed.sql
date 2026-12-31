-- 截止时间是人填的。改优先级、报修时间、项目、机房时不再按规则重算，改选规则或清空截止时间才重算
alter table tickets add column sla_due_fixed boolean not null default false;

-- 已有的工单：最后一次改截止时间时，没有同时改会引起重算的字段，说明是人填的
update tickets t set sla_due_fixed = true
from (
  select distinct on (a.ticket_id) a.ticket_id, a.action, a.changes
  from audit_log a
  where a.changes @> '[{"field": "slaDueAt"}]'
  order by a.ticket_id, a.id desc
) last
where last.ticket_id = t.id and t.sla_due_at is not null and last.action = '修改 SLA'
  and not exists (
    select 1 from jsonb_array_elements(last.changes) c
    where c ->> 'field' in ('reportedAt', 'siteId', 'projectId', 'priority', 'slaPolicyId')
  );
