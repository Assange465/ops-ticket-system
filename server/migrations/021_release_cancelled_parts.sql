-- 以前取消工单时，已到货和已领走的备件没有处理，分配的库存一直是“已分配”。按现在的规则补上
update stock_items s set status = 'in_stock'
from parts p join tickets t on t.id = p.ticket_id
where p.stock_item_id = s.id and s.status = 'reserved' and p.status = 'arrived' and t.cancelled_at is not null;

update parts p set status = 'cancelled', stock_item_id = null
from tickets t
where t.id = p.ticket_id and t.cancelled_at is not null and (p.status in ('requested', 'shortage', 'in_transit') or (p.status = 'arrived' and p.stock_item_id is not null));

-- 厂商发来的，或者已经领走的，要由库管登记退回
update parts p set status = 'unused', waiting_since = coalesce(p.picked_at, t.cancelled_at)
from tickets t
where t.id = p.ticket_id and t.cancelled_at is not null and p.status in ('arrived', 'picked');
