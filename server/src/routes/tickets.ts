import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as act from '../actions.ts';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { many, one, pool } from '../db.ts';
import { forbidden } from '../errors.ts';
import { can, ROLES, visibleSql, type User } from '../permissions.ts';
import { clashes, crewSql, endSql, engineersSql, onDaySql, onVisitSql, startSql, supportersSql, visitCountsSql } from '../crew.ts';
import * as s from '../schemas.ts';
import { slaStateSql } from '../sla.ts';
import { addComment, createTicket, editTicket, findBySr, getTicket, mutate, resolveSla } from '../tickets.ts';
import { ticketNext } from '../todo.ts';
import { defaultVendorConfig, reviewChecks, WAITING_ON, type RequiredPhotoKind, type VendorConfig } from '../workflow.ts';

const csvList = z.string().max(300).transform((v) => v.split(',').filter(Boolean));
export const listQuery = z.object({
  /** 只要这几张，导出勾选的工单时用 */
  ids: z.string().max(1200).transform((v): unknown[] => v.split(',').filter(Boolean)).pipe(z.array(s.id).min(1).max(100, '一次最多 100 张')).optional(),
  q: z.string().trim().max(200).default(''),
  status: csvList.default([]), sla: csvList.default([]),
  project: s.id.optional(), vendor: z.string().max(50).optional(), site: s.id.optional(),
  open: z.literal('1').optional(), mine: z.literal('1').optional(), stuck: z.literal('1').optional(),
  from: s.day.optional(), to: s.day.optional(),
  country: csvList.default([]), customer: s.id.optional(),
  tam: z.union([z.literal('none'), s.id]).optional(), l2: s.id.optional(),
  /** 在等哪个角色 */
  waitingOn: csvList.pipe(z.array(z.enum(ROLES))).default([]),
  // 下面几项看当前这次上门，日期按系统时区。visitIn 相对今天，保存成视图后每天都对
  engineer: s.id.optional(), visitFrom: s.day.optional(), visitTo: s.day.optional(), visitIn: z.enum(['today', 'tomorrow', 'week']).optional(),
  sort: z.enum(['reported', 'due', 'updated', 'visit', 'match']).default('reported'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  size: z.coerce.number().int().min(1).max(200).default(50),
});
/** 列表和导出共用 */
export const SORT = {
  reported: 't.reported_at desc, t.id desc', due: 't.sla_due_at asc nulls last, t.id desc', updated: 't.updated_at desc, t.id desc',
  visit: `(select c.scheduled_at from visits c where c.ticket_id = t.id and c.status <> 'cancelled' order by c.seq desc limit 1) asc nulls last, t.id desc`,
};
/** 从今天起第几天到第几天 */
const VISIT_IN = { today: [0, 1], tomorrow: [1, 2], week: [0, 7] };

/** 排序。match 用在快速查找：编号和搜索的内容完全一样的在最前面，其次是没有结单的 */
function orderBy(f: z.output<typeof listQuery>, args: unknown[]): string {
  if (f.sort !== 'match') return SORT[f.sort];
  if (!f.q) return SORT.updated;
  const q = `lower($${args.push(f.q)})`;
  return `(case when ${q} in (lower(t.number), lower(t.sr), lower(t.customer_no), lower(t.device_sn))
      or exists (select 1 from parts x where x.ticket_id = t.id and ${q} in (lower(x.sn), lower(x.bad_sn), lower(x.rma_no))) then 0 else 1 end),
    (t.closed_at is not null or t.cancelled_at is not null), ${SORT.updated}`;
}

/** 按筛选条件生成 where 子句。列表、导出共用，保证两边结果一致。 */
export function ticketFilter(user: User, f: z.output<typeof listQuery>): { where: string; args: unknown[] } {
  const args: unknown[] = [user.id];
  const p = (v: unknown) => `$${args.push(v)}`;
  const w = [`$1::int is not null and ${visibleSql(user, '$1')}`];
  if (f.q) {
    const like = p('%' + f.q.replace(/[\\%_]/g, '\\$&') + '%');
    w.push(`(t.number ilike ${like} or t.sr ilike ${like} or t.customer_no ilike ${like} or t.summary ilike ${like} or t.title ilike ${like} or t.description ilike ${like} or t.device_sn ilike ${like} or t.rack ilike ${like}
      or s.name ilike ${like} or p.name ilike ${like}
      or exists (select 1 from parts x where x.ticket_id = t.id and (x.pn ilike ${like} or x.sn ilike ${like} or x.bad_sn ilike ${like} or x.rma_no ilike ${like} or x.name ilike ${like}))
      or exists (select 1 from visits x join visit_crew xc on xc.visit_id = x.id and xc.role <> 'support' join users xu on xu.id = xc.user_id where x.ticket_id = t.id and xu.name ilike ${like})
      or exists (select 1 from comments x where x.ticket_id = t.id and x.withdrawn_at is null and x.body ilike ${like}))`);
  }
  if (f.ids) w.push(`t.id = any(${p(f.ids)}::int[])`);
  if (f.status.length) w.push(`t.status = any(${p(f.status)})`);
  if (f.sla.length) w.push(`${slaStateSql} = any(${p(f.sla)})`);
  if (f.project) w.push(`t.project_id = ${p(f.project)}`);
  if (f.site) w.push(`t.site_id = ${p(f.site)}`);
  if (f.vendor) w.push(`p.vendor = ${p(f.vendor)}`);
  if (f.open) w.push('t.closed_at is null and t.cancelled_at is null');
  if (f.stuck) w.push('t.stuck is not null');
  if (f.mine) w.push(`($1 in (t.tam_id, t.l2_id, t.follow_up_id) or exists (select 1 from visits m where m.ticket_id = t.id and m.status <> 'cancelled' and ${onVisitSql('m', '$1')}))`);
  if (f.from) w.push(`t.reported_at >= ${p(f.from)}::date::timestamp at time zone ${p(config.timezone)}`);
  if (f.to) w.push(`t.reported_at < (${p(f.to)}::date + 1)::timestamp at time zone ${p(config.timezone)}`);
  if (f.country.length) w.push(`s.country = any(${p(f.country)})`);
  if (f.customer) w.push(`p.end_customer_id = ${p(f.customer)}`);
  if (f.tam) w.push(f.tam === 'none' ? 't.tam_id is null' : `t.tam_id = ${p(f.tam)}`);
  if (f.l2) w.push(`t.l2_id = ${p(f.l2)}`);
  if (f.waitingOn.length) w.push(`t.status = any(${p(Object.entries(WAITING_ON).filter(([, r]) => r && f.waitingOn.includes(r)).map(([k]) => k))})`);
  const visit: string[] = [];
  const midnight = (day: string) => `(${day})::timestamp at time zone ${p(config.timezone)}`;
  if (f.engineer) visit.push(`exists (select 1 from visit_crew vc where vc.visit_id = c.id and vc.role <> 'support' and vc.user_id = ${p(f.engineer)})`);
  if (f.visitFrom) visit.push(`c.scheduled_at >= ${midnight(`${p(f.visitFrom)}::date`)}`);
  if (f.visitTo) visit.push(`c.scheduled_at < ${midnight(`${p(f.visitTo)}::date + 1`)}`);
  if (f.visitIn) {
    const today = `(now() at time zone ${p(config.timezone)})::date`;
    const [a, b] = VISIT_IN[f.visitIn];
    visit.push(`c.scheduled_at >= ${midnight(`${today} + ${a}`)} and c.scheduled_at < ${midnight(`${today} + ${b}`)}`);
  }
  // 当前这次上门就是最后一次没取消的。不用 TICKET_FROM 里的 cv，导出的查询里没有它
  if (visit.length) w.push(`exists (select 1 from visits c where c.ticket_id = t.id and c.status <> 'cancelled' and ${visit.join(' and ')}
    and not exists (select 1 from visits n where n.ticket_id = t.id and n.status <> 'cancelled' and n.seq > c.seq))`);
  return { where: w.join(' and '), args };
}

export const TICKET_FROM = `from tickets t join projects p on p.id = t.project_id join sites s on s.id = t.site_id
  left join users tam on tam.id = t.tam_id
  left join lateral (select v.seq, v.status, v.scheduled_at, v.engineer_id, ${engineersSql('v')} engineer_name from visits v
    where v.ticket_id = t.id and v.status <> 'cancelled' order by v.seq desc limit 1) cv on true`;
export const TICKET_COLUMNS = `t.id, t.number, t.sr, t.customer_no, t.summary, t.high_risk, t.status, t.status_since, t.fault_types, t.device_sn, t.rack,
  t.reported_at, t.sla_due_at, ${slaStateSql} sla_state, t.stuck, t.stuck_reason, t.next_follow_up_at, t.closed_at, t.updated_at,
  p.name project_name, p.vendor, s.name site_name, s.country, tam.name tam_name, cv.seq visit_seq, cv.status visit_status, cv.scheduled_at, cv.engineer_id, cv.engineer_name,
  (select count(*)::int from parts x where x.ticket_id = t.id and x.status in ('requested','shortage','in_transit')) parts_waiting`;

export async function listTickets(user: User, f: z.output<typeof listQuery>) {
  const { where, args } = ticketFilter(user, f);
  const total = (await one(pool, `select count(*)::int n ${TICKET_FROM} where ${where}`, args))!.n;
  const order = orderBy(f, args);
  const rows = await many(pool, `select ${TICKET_COLUMNS} ${TICKET_FROM} where ${where} order by ${order} limit ${f.size} offset ${(f.page - 1) * f.size}`, args);
  return { total, page: f.page, size: f.size, rows };
}

/** 某一天的上门，按预约时间，不按报修时间。跨天的在第二天也算 */
export async function dayVisits(user: User, date: string) {
  return many(pool, `
    select v.id, v.ticket_id, v.seq, v.scheduled_at, v.status, v.engineer_id, v.arrived_at, v.left_at, v.worker_count, v.onsite_confirmed,
      t.number, t.sr, t.summary, t.status ticket_status, t.sla_due_at, ${slaStateSql} sla_state, s.name site_name, s.country, s.timezone site_timezone, ${engineersSql('v')} engineer_name, ${supportersSql('v')} support_name,
      ${crewSql('v')} crew, v.planned_minutes, ${startSql('v')} starts_at, ${endSql('v')} ends_at, ${startSql('v')} < $2::date::timestamp at time zone $3 carried,
      (select count(*)::int from parts x where x.ticket_id = t.id and x.status in ('requested','shortage','in_transit')) parts_waiting
    from visits v join tickets t on t.id = v.ticket_id join sites s on s.id = t.site_id
    where v.status <> 'cancelled' and ${onDaySql('v', '$2', '$3')}
      and $1::int is not null and ${visibleSql(user, '$1')}
    order by engineer_name nulls first, starts_at`, [user.id, date, config.timezone]);
}

export default async function tickets(app: FastifyInstance) {
  app.get('/tickets', async (req) => {
    return listTickets(me(req), s.parse(listQuery, req.query));
  });

  /** 建单页：还没建单时，按规则算出的 SLA 截止时间 */
  app.get('/tickets/sla-due', async (req) => {
    need(req, 'create');
    const q = s.parse(z.strictObject({ projectId: s.id, siteId: s.id, reportedAt: s.time }), req.query);
    const { slaDueAt, slaSource, slaPolicyId } = await resolveSla(pool, q);
    const policy = slaPolicyId && await one(pool, 'select code from sla_policies where id = $1', [slaPolicyId]);
    return { slaDueAt, source: slaSource, code: policy ? policy.code : null };
  });

  // 工作台：按“在等什么”分组，每组最多列 50 张，数量是完整的
  app.get('/workbench', async (req) => {
    const user = me(req);
    const { mine } = s.parse(z.object({ mine: z.literal('1').optional() }), req.query);
    const f = s.parse(listQuery, { open: '1', ...(mine ? { mine } : {}) });
    const { where, args } = ticketFilter(user, f);
    const rows = await many(pool,
      `select * from (select ${TICKET_COLUMNS}, count(*) over (partition by t.status)::int group_total,
         row_number() over (partition by t.status order by t.sla_due_at asc nulls last, t.id) rn ${TICKET_FROM} where ${where}) x where rn <= 50 order by rn`, args);
    const sum = await one(pool, `select count(*)::int open,
        count(*) filter (where ${slaStateSql} = 'overdue')::int overdue, count(*) filter (where ${slaStateSql} = 'at_risk')::int at_risk,
        count(*) filter (where t.stuck is not null)::int stuck, count(*) filter (where t.next_follow_up_at < now())::int follow_up_due
      ${TICKET_FROM} where ${where}`, args);
    return { summary: sum, rows };
  });

  app.get('/tickets/by-sr', async (req) => {
    need(req, 'create');
    const { sr } = s.parse(z.object({ sr: s.text(80) }), req.query);
    return { ticket: (await findBySr(pool, sr)) ?? null };
  });
  app.post('/tickets', async (req, reply) => {
    const user = need(req, 'create');
    reply.code(201);
    return createTicket(user, s.parse(s.ticketCreate, req.body, { name: '备件名称' }));
  });
  const tid = (req: { params: unknown }) => s.parse(z.object({ id: s.id }), req.params).id;
  const sub = (req: { params: unknown }) => s.parse(z.object({ id: s.id, sub: s.id }), req.params);

  app.get('/tickets/:id', async (req) => {
    const [t, next] = await Promise.all([getTicket(me(req), tid(req)), ticketNext(me(req), tid(req))]);
    return { ...t, next };
  });
  app.patch('/tickets/:id', async (req) => {
    const b = s.parse(s.ticketEdit, req.body);
    await editTicket(me(req), tid(req), b.version, b.patch, b.reason);
    return { ok: true };
  });

  app.post('/tickets/:id/comments', async (req, reply) => {
    const user = me(req);
    const { body } = s.parse(z.strictObject({ body: s.text(5000) }), req.body);
    reply.code(201);
    return addComment(user, tid(req), body);
  });

  // 这些人在这段时间里还有没有别的上门。只提醒，不拦
  app.post('/visits/clashes', async (req) => ({ rows: await clashes(pool, s.parse(s.clashQuery, (need(req, 'schedule'), req.body))) }));
  app.post('/tickets/:id/visits', (req) => act.addVisit(me(req), tid(req), s.parse(s.visitCreate, req.body)));
  app.patch('/tickets/:id/visits/:sub', async (req) => {
    const { id, sub: v } = sub(req);
    const { changeNote, ...patch } = s.parse(s.visitEdit, req.body);
    await act.changeVisit(me(req), id, v, patch, changeNote ?? undefined);
    return { ok: true };
  });
  const visitAction = (name: string, run: (user: User, id: number, v: number, body: unknown) => Promise<unknown>) =>
    app.post(`/tickets/:id/visits/:sub/${name}`, async (req) => {
      const { id, sub: v } = sub(req);
      await run(me(req), id, v, req.body);
      return { ok: true };
    });
  visitAction('cancel', (u, id, v, b) => act.cancelVisit(u, id, v, s.parse(s.reason, b).reason));
  visitAction('arrive', (u, id, v, b) => { const x = s.parse(s.arrive, b); return act.arrive(u, id, v, x.at, x.note); });
  visitAction('finish', (u, id, v, b) => act.finish(u, id, v, s.parse(s.finish, b)));
  visitAction('review', (u, id, v, b) => { const x = s.parse(s.review, b); return act.review(u, id, v, x.approve, x.note); });

  const ticketAction = (name: string, run: (user: User, id: number, body: unknown) => Promise<unknown>) =>
    app.post(`/tickets/:id/${name}`, async (req) => { await run(me(req), tid(req), req.body); return { ok: true }; });
  ticketAction('resolve-remote', (u, id, b) => act.resolveRemote(u, id, s.parse(z.strictObject({ resolution: s.text(5000) }), b).resolution));
  ticketAction('close', (u, id, b) => act.closeTicket(u, id, s.parse(s.close, b)));
  ticketAction('reopen', (u, id, b) => act.reopen(u, id, s.parse(s.reason, b).reason));
  ticketAction('cancel', (u, id, b) => act.cancelTicket(u, id, s.parse(s.reason, b).reason));
  ticketAction('stuck', (u, id, b) => act.setStuck(u, id, s.parse(s.stuck, b)));
  app.post('/tickets/:id/closures/:sub', async (req) => {
    const { id, sub: c } = sub(req);
    const b = s.parse(s.closure, req.body);
    await act.setClosure(me(req), id, c, b.closed, b.at, b.note);
    return { ok: true };
  });

  app.post('/tickets/:id/parts', (req) => act.requestPart(me(req), tid(req), s.parse(s.partRequest, req.body, { name: '备件名称' })));
  app.patch('/tickets/:id/parts/:sub', async (req) => {
    const { id, sub: p } = sub(req);
    await act.handlePart(me(req), id, p, s.parse(s.partHandle, req.body));
    return { ok: true };
  });
  app.post('/tickets/:id/parts/:sub/pick', async (req) => {
    const { id, sub: p } = sub(req);
    await act.pickPart(me(req), id, p, s.parse(s.partPick, req.body));
    return { ok: true };
  });
  app.post('/tickets/:id/parts/:sub/return', async (req) => {
    const { id, sub: p } = sub(req);
    await act.returnPart(me(req), id, p, s.parse(s.partReturn, req.body));
    return { ok: true };
  });

  app.post('/tickets/:id/parts/:sub/bad-to', async (req) => {
    const { id, sub: p } = sub(req);
    await act.changeBadTo(me(req), id, p, s.parse(s.partBadTo, req.body));
    return { ok: true };
  });

  // ---------- 一线：我的上门 ----------
  app.get('/my-visits', async (req) => {
    const user = me(req);
    return { rows: await many(pool, `
      select v.id, v.ticket_id, v.seq, v.scheduled_at, v.status, v.arrived_at, v.review_status, v.review_note, v.onsite_confirmed,
        t.number, t.sr, t.summary, t.high_risk, t.status ticket_status, t.sla_due_at, ${slaStateSql} sla_state, t.room, t.rack, t.u_position, t.device_sn,
        s.name site_name, s.address site_address, s.timezone site_timezone, ${engineersSql('v')} engineer_name,
        coalesce(vd.sr_label, 'SR') sr_label, coalesce(vd.review_required, true) review_required,
        (select count(*)::int from parts x where x.ticket_id = t.id and x.status = 'arrived') parts_ready,
        (select count(*)::int from parts x where x.ticket_id = t.id and x.status in ('requested','shortage','in_transit')) parts_waiting
      from visits v join tickets t on t.id = v.ticket_id join projects p on p.id = t.project_id
        left join vendors vd on lower(vd.name) = lower(p.vendor)
        join sites s on s.id = t.site_id
      where ${onVisitSql('v', '$1')} and t.cancelled_at is null and t.closed_at is null
        and (v.status in ('planned','in_progress') or v.review_status = 'returned')
      order by v.scheduled_at asc nulls last, v.id limit 200`, [user.id]) };
  });

  // ---------- 日程：按预约上门时间，不按报修时间 ----------
  app.get('/schedule', async (req) => {
    const { date } = s.parse(z.object({ date: s.day }), req.query);
    return { rows: await dayVisits(me(req), date) };
  });

  // 派人时显示每个人当天和手上还有几张单
  app.get('/people', async (req) => {
    const user = me(req);
    if (!can(user, 'edit') && !can(user, 'handlePart')) throw forbidden(); // 库管代为登记取件时要选领件人
    const { date } = s.parse(z.object({ date: s.day.optional() }), req.query);
    return { rows: await many(pool, `
      select u.id, u.name, u.roles, u.region,
        ${visitCountsSql('$1', '$2')}
      from users u where u.active order by u.name`, [date ?? null, config.timezone]) };
  });

  // ---------- 二线：审核与日报 ----------
  app.get('/reviews', async (req) => {
    need(req, 'review');
    const raw = await many(pool, `
      select v.id, v.ticket_id, v.seq, v.arrived_at, v.left_at, v.result, v.findings, v.action_taken, v.next_plan, v.engineer_id,
        t.number, t.sr, t.summary, t.l2_id, p.vendor, s.name site_name, ${engineersSql('v')} engineer_name,
        not exists (select 1 from visits v2 where v2.ticket_id = v.ticket_id and v2.status <> 'cancelled' and v2.seq > v.seq) is_last,
        vd.id vendor_id, vd.sr_label, vd.review_required, vd.required_photos, vd.require_new_sn, vd.require_bad_sn, vd.close_platforms, vd.extra_fields
      from visits v join tickets t on t.id = v.ticket_id join projects p on p.id = t.project_id
        left join vendors vd on lower(vd.name) = lower(p.vendor)
        join sites s on s.id = t.site_id
      where v.review_status = 'pending' and t.cancelled_at is null and t.closed_at is null order by v.left_at limit 200`);
    if (!raw.length) return { rows: [] };
    const visitIds = raw.map((r) => r.id);
    const ticketIds = [...new Set(raw.map((r) => r.ticketId))];
    const [allPhotos, allParts] = await Promise.all([
      many<{ visitId: number; kind: string }>(pool, 'select visit_id, kind from attachments where visit_id = any($1::int[])', [visitIds]),
      many<{ ticketId: number; status: string; sn: string | null; badSn: string | null; badStatus: string | null }>(
        pool,
        'select ticket_id, status, sn, bad_sn, bad_status from parts where ticket_id = any($1::int[])',
        [ticketIds],
      ),
    ]);
    const photosByVisit = new Map<number, { kind: string }[]>();
    for (const a of allPhotos) {
      const list = photosByVisit.get(a.visitId) ?? [];
      list.push({ kind: a.kind });
      photosByVisit.set(a.visitId, list);
    }
    const partsByTicket = new Map<number, typeof allParts>();
    for (const pt of allParts) {
      const list = partsByTicket.get(pt.ticketId) ?? [];
      list.push(pt);
      partsByTicket.set(pt.ticketId, list);
    }
    const rows = raw.map((r) => {
      const cfg: VendorConfig = r.vendorId ? {
        id: r.vendorId,
        name: r.vendor,
        configured: true,
        srLabel: r.srLabel || 'SR',
        reviewRequired: r.reviewRequired ?? true,
        requiredPhotos: (Array.isArray(r.requiredPhotos) ? r.requiredPhotos : []) as RequiredPhotoKind[],
        requireNewSn: r.requireNewSn ?? true,
        requireBadSn: r.requireBadSn ?? true,
        closePlatforms: Array.isArray(r.closePlatforms) ? r.closePlatforms : [],
        extraFields: Array.isArray(r.extraFields) ? r.extraFields : [],
      } : defaultVendorConfig(r.vendor);
      const checks = reviewChecks(
        r as any,
        r.isLast ? (partsByTicket.get(r.ticketId) ?? []) : [],
        photosByVisit.get(r.id) ?? [],
        cfg,
      );
      return {
        id: r.id,
        ticketId: r.ticketId,
        seq: r.seq,
        arrivedAt: r.arrivedAt,
        leftAt: r.leftAt,
        result: r.result,
        engineerId: r.engineerId,
        number: r.number,
        sr: r.sr,
        srLabel: cfg.srLabel,
        vendor: r.vendor,
        summary: r.summary,
        l2Id: r.l2Id,
        siteName: r.siteName,
        engineerName: r.engineerName,
        checks,
      };
    });
    return { rows };
  });

  app.get('/daily-report', async (req) => {
    const user = me(req);
    if (!can(user, 'edit')) throw forbidden();
    const { date } = s.parse(z.object({ date: s.day }), req.query);
    const rows = await many(pool, `
      select v.id, v.ticket_id, v.seq, v.arrived_at, v.left_at, v.result, v.findings, v.action_taken, v.next_plan, v.review_status,
        t.number, t.sr, t.summary, t.device_sn, p.name project_name, p.vendor, s.name site_name, ${engineersSql('v')} engineer_name, ${supportersSql('v')} support_name,
        (select string_agg(x.name || coalesce('（' || x.pn || '）', ''), '、') from parts x where x.ticket_id = t.id and x.status = 'used') used_parts
      from visits v join tickets t on t.id = v.ticket_id join projects p on p.id = t.project_id join sites s on s.id = t.site_id
      where v.status = 'finished' and t.cancelled_at is null
        and v.left_at >= $1::date::timestamp at time zone $2 and v.left_at < ($1::date + 1)::timestamp at time zone $2
      order by p.vendor, p.name, v.left_at`, [date, config.timezone]);
    return { rows };
  });
}

export { mutate };
