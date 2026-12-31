-- 模块 M：负责人表和对外消息模板

create table contacts (
  id int generated always as identity primary key,
  duty text not null check (duty in ('片区负责人','备件负责人','厂商接口人','服务台','驻场','合作商','其他')),
  name text not null,
  user_id int references users on delete set null,
  company text,
  channel text not null check (channel in ('微信','钉钉','飞书','WhatsApp','邮件','电话','其他')),
  contact_value text not null,
  group_url text,
  note text,
  vendor text,
  end_customer_id int references end_customers,
  country text,
  site_ids int[] not null default '{}',
  sort_order int not null default 0,
  active boolean not null default true,
  created_by int references users,
  updated_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index contacts_duty_active on contacts (duty, active, sort_order, id);
create index contacts_scope on contacts (lower(country), lower(vendor), end_customer_id);
create index contacts_site_ids on contacts using gin (site_ids);

create table message_templates (
  id int generated always as identity primary key,
  name text not null,
  purpose text not null check (purpose in ('派单同步','入室人员','备件领取','现场日报','结单信息','其他')),
  vendor text,
  end_customer_id int references end_customers,
  country text,
  site_ids int[] not null default '{}',
  body text not null check (char_length(body) <= 5000),
  include_sensitive boolean not null default false,
  active boolean not null default true,
  version int not null default 1,
  created_by int references users,
  updated_by int references users,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index message_templates_purpose on message_templates (purpose, active, id);

create table message_log (
  id int generated always as identity primary key,
  ticket_id int not null references tickets on delete cascade,
  visit_id int references visits on delete set null,
  template_id int references message_templates on delete set null,
  template_name text not null,
  target text not null,
  sent_by int references users,
  sent_at timestamptz not null default now()
);
create index message_log_ticket on message_log (ticket_id, sent_at desc, id desc);
