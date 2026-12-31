-- 模块 K：一次上门派多个人，记录工时，跨天

alter table visits add column planned_minutes int check (planned_minutes between 1 and 43200);

-- visits.engineer_id 是主负责人，support_id 是第一位现场支持。其他同行的人只在这里
create table visit_crew (
  visit_id int not null references visits on delete cascade,
  user_id int not null references users,
  role text not null check (role in ('lead', 'engineer', 'support')),
  position int not null default 0,
  actual_minutes int check (actual_minutes between 0 and 4320),
  primary key (visit_id, user_id)
);
create unique index visit_crew_lead on visit_crew (visit_id) where role = 'lead';
create index visit_crew_user on visit_crew (user_id, visit_id);

insert into visit_crew (visit_id, user_id, role, position) select id, engineer_id, 'lead', 0 from visits where engineer_id is not null;
insert into visit_crew (visit_id, user_id, role, position) select id, support_id, 'support', 100 from visits where support_id is not null on conflict do nothing;

-- 导入、批量派人这些地方只写 visits 的两列。由数据库同步，不会漏掉哪一处
create function sync_visit_crew() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if new.engineer_id is distinct from old.engineer_id then
      delete from visit_crew where visit_id = new.id and role = 'lead' and user_id is distinct from new.engineer_id;
    end if;
    if new.support_id is distinct from old.support_id then
      delete from visit_crew where visit_id = new.id and role = 'support' and user_id = old.support_id;
    end if;
  end if;
  if new.engineer_id is not null then
    insert into visit_crew (visit_id, user_id, role, position) values (new.id, new.engineer_id, 'lead', 0)
      on conflict (visit_id, user_id) do update set role = 'lead', position = 0;
  end if;
  if new.support_id is not null then
    insert into visit_crew (visit_id, user_id, role, position) values (new.id, new.support_id, 'support', 100) on conflict do nothing;
  end if;
  return null;
end $$;
create trigger visit_crew_sync after insert or update of engineer_id, support_id on visits for each row execute function sync_visit_crew();
