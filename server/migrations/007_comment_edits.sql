-- 处理记录可以由本人修改或撤回。改之前的内容保留在修改记录里
alter table comments
  add column edited_at timestamptz,
  add column withdrawn_at timestamptz;
