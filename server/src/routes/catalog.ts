import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { destroySessions, hashPassword, me, need, sessionChanged } from '../auth.ts';
import { insert, many, one, pool, tx, update, type Db, type Row } from '../db.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { revokeAllKeys } from '../open/keys.ts';
import { returnDayPatch } from '../part-returns.ts';
import { seesAllTickets } from '../permissions.ts';
import * as s from '../schemas.ts';
import { record, roleNames } from '../security.ts';
import { computeDue, type SlaPolicy } from '../sla.ts';
import { mapVendorRow, normalizeExtraFields, retireExtraFields } from '../tickets.ts';
import { defaultVendorConfig, type VendorConfig } from '../workflow.ts';

const withId = z.object({ id: s.id });
/** SLA 规则表单里的叫法 */
const SLA_LABELS = { code: '名称', kind: '计算方式' };
const explain = (err: any): never => {
  if (err.code === '23505') throw conflict('duplicate', '编号、名称或用户名已经存在');
  if (err.code === '23503') throw badRequest('关联的数据不存在，或仍在使用中');
  throw err;
};

function timeSeconds(v: string): number {
  const [h = 0, m = 0, sec = 0] = v.split(':').map(Number);
  return h * 3600 + m * 60 + sec;
}

function validateAndNormalizePolicy(
  merged: {
    kind: string;
    amount: number;
    cutoff?: string | null;
    workdays: number[];
    serviceFrom?: string | null;
    serviceTo?: string | null;
    lateAfter?: string | null;
  },
  explicit: Record<string, unknown>,
) {
  const kind = merged.kind;
  const hasNonNull = (key: string) => explicit[key] !== undefined && explicit[key] !== null && explicit[key] !== '';

  if (kind === 'business_hours') {
    if (!merged.serviceFrom || !merged.serviceTo) {
      throw badRequest('按服务小时计算时，必须填写每天的服务开始和结束时间');
    }
    if (timeSeconds(merged.serviceFrom) >= timeSeconds(merged.serviceTo)) {
      throw badRequest('服务开始时间必须早于结束时间');
    }
    if (!merged.workdays.length) {
      throw badRequest('按服务小时计算时，至少选择一个工作日');
    }
    if (hasNonNull('lateAfter')) {
      throw badRequest('按服务小时计算时不能设置晚于几点顺延次日');
    }
    if (hasNonNull('cutoff')) {
      throw badRequest('按服务小时计算时不能设置当天截止时刻');
    }
    return {
      cutoff: null,
      lateAfter: null,
      serviceFrom: merged.serviceFrom,
      serviceTo: merged.serviceTo,
    };
  }

  if (kind === 'calendar_days' || kind === 'business_days') {
    if (hasNonNull('serviceFrom') || hasNonNull('serviceTo')) {
      throw badRequest('只有按服务小时计算时才能设置服务时间段');
    }
    return {
      cutoff: merged.cutoff || null,
      lateAfter: merged.lateAfter || null,
      serviceFrom: null,
      serviceTo: null,
    };
  }

  if (hasNonNull('serviceFrom') || hasNonNull('serviceTo')) {
    throw badRequest('只有按服务小时计算时才能设置服务时间段');
  }
  if (hasNonNull('lateAfter')) {
    throw badRequest('只有按自然日或工作日计算时才能设置晚于几点顺延次日');
  }
  return {
    cutoff: null,
    lateAfter: null,
    serviceFrom: null,
    serviceTo: null,
  };
}

function validateCustomerSlaRules(rules: { priority: string | null; slaPolicyId: number }[]) {
  const seen = new Set<string>();
  for (const r of rules) {
    const key = r.priority ?? '__default__';
    if (seen.has(key)) {
      throw badRequest(r.priority ? `客户 ${r.priority} 规则不能重复` : '客户默认规则只能有一条');
    }
    seen.add(key);
  }
}

async function saveCustomerSlaRules(db: Db, customerId: number, rules: { priority: string | null; slaPolicyId: number }[]) {
  await db.query('delete from customer_sla where customer_id = $1', [customerId]);
  for (const r of rules) {
    await db.query(
      'insert into customer_sla (customer_id, priority, sla_policy_id) values ($1, $2, $3)',
      [customerId, r.priority, r.slaPolicyId],
    );
  }
}

async function loadEndCustomers(db: Db): Promise<Row[]> {
  const [customers, rules] = await Promise.all([
    many(db, 'select * from end_customers order by active desc, name'),
    many(
      db,
      `select cs.id, cs.customer_id, cs.priority, cs.sla_policy_id, sp.code sla_code
       from customer_sla cs
       join sla_policies sp on sp.id = cs.sla_policy_id
       order by cs.priority nulls first, cs.id`,
    ),
  ]);
  const byCustomer = new Map<number, Row[]>();
  for (const r of rules) {
    const list = byCustomer.get(r.customerId) ?? [];
    list.push({ id: r.id, priority: r.priority, slaPolicyId: r.slaPolicyId, slaCode: r.slaCode });
    byCustomer.set(r.customerId, list);
  }
  return customers.map((c) => ({ ...c, slaRules: byCustomer.get(c.id) ?? [] }));
}

async function assertActiveCustomer(db: Db, customerId: number | null | undefined, allowCustomerId?: number | null) {
  if (!customerId) return;
  if (allowCustomerId && customerId === allowCustomerId) return;
  const row = await one<{ active: boolean }>(db, 'select active from end_customers where id = $1', [customerId]);
  if (!row || !row.active) throw badRequest('选择的客户不存在或已停用');
}

async function loadAllVendorProfiles(db: Db): Promise<(VendorConfig & { projectCount: number })[]> {
  const [rows, counts, missing] = await Promise.all([
    many(db, 'select * from vendors order by name'),
    many<{ vendor: string; n: number }>(
      db,
      'select lower(trim(vendor)) vendor, count(*)::int n from projects where trim(vendor) <> \'\' group by lower(trim(vendor))',
    ),
    many<{ name: string; n: number }>(
      db,
      `select min(trim(p.vendor)) name, count(*)::int n
       from projects p
       where trim(p.vendor) <> ''
         and not exists (select 1 from vendors v where lower(v.name) = lower(trim(p.vendor)))
       group by lower(trim(p.vendor))
       order by min(trim(p.vendor))`,
    ),
  ]);
  const countMap = new Map(counts.map((c) => [c.vendor, c.n]));
  const configured = rows.map((r) => ({
    ...mapVendorRow(r),
    projectCount: countMap.get(r.name.trim().toLowerCase()) ?? 0,
  }));
  const unconfigured = missing.map((m) => ({
    ...defaultVendorConfig(m.name),
    configured: false,
    projectCount: m.n,
  }));
  return [...unconfigured, ...configured];
}

async function ensureVendor(db: Db, vendorName: string): Promise<string> {
  const trimmed = vendorName.trim();
  const existing = await one<{ name: string }>(db, 'select name from vendors where lower(name) = lower($1)', [trimmed]);
  if (existing) return existing.name;
  await db.query('insert into vendors (name) values ($1) on conflict (lower(name)) do nothing', [trimmed]);
  const saved = await one<{ name: string }>(db, 'select name from vendors where lower(name) = lower($1)', [trimmed]);
  return saved?.name ?? trimmed;
}

export default async function catalog(app: FastifyInstance) {
  // 建单、筛选用的基础资料。只有一线角色的人拿不到完整的客户和项目清单
  app.get('/catalog', async (req) => {
    const user = me(req);
    if (!seesAllTickets(user)) return { projects: [], sites: [], slaPolicies: [], endCustomers: [], vendors: [], vendorProfiles: [], faultTypes: [] };
    const [projects, sites, slaPolicies, endCustomers, vendorProfiles, faults] = await Promise.all([
      many(
        pool,
        `select p.*, ec.name end_customer, ec.active end_customer_active, sp.code sla_code, u.name tam_name
         from projects p
         left join end_customers ec on ec.id = p.end_customer_id
         left join sla_policies sp on sp.id = p.sla_policy_id
         left join users u on u.id = p.tam_id
         order by p.active desc, p.name`,
      ),
      many(pool, 'select * from sites order by active desc, name'),
      many(pool, 'select * from sla_policies order by id'),
      loadEndCustomers(pool),
      loadAllVendorProfiles(pool),
      many(pool, 'select f name, count(*)::int n from tickets, unnest(fault_types) f group by f order by n desc limit 60'),
    ]);
    const vendors = [...new Set([...vendorProfiles.map((v) => v.name), ...projects.map((p) => p.vendor)])].sort();
    return { projects, sites, slaPolicies, endCustomers, vendors, vendorProfiles, faultTypes: faults.map((f) => f.name) };
  });

  // ---------- 厂商 ----------
  app.get('/vendors', async (req) => {
    need(req, 'manage');
    return { rows: await loadAllVendorProfiles(pool) };
  });

  app.post('/vendors', async (req, reply) => {
    need(req, 'manage');
    const body = s.parse(s.vendor, req.body);
    const extraFields = normalizeExtraFields(body.extraFields);
    try {
      const created = await tx(async (db) => {
        const row = await insert(db, 'vendors', {
          name: body.name,
          srLabel: body.srLabel,
          reviewRequired: body.reviewRequired,
          requiredPhotos: body.requiredPhotos,
          requireNewSn: body.requireNewSn,
          requireBadSn: body.requireBadSn,
          closePlatforms: body.closePlatforms,
          extraFields: JSON.stringify(extraFields),
          ...returnDayPatch(body.returnDay),
        });
        await db.query('update projects set vendor = $1 where lower(trim(vendor)) = lower($1) and vendor is distinct from $1', [body.name]);
        return mapVendorRow(row);
      });
      reply.code(201);
      return created;
    } catch (err: any) {
      if (err.code === '23505') throw conflict('duplicate', '厂商名称已经存在');
      return explain(err);
    }
  });

  app.patch('/vendors/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const body = s.parse(s.vendorPatch, req.body);
    try {
      return await tx(async (db) => {
        const existing = await one(db, 'select * from vendors where id = $1 for update', [id]);
        if (!existing) throw notFound();
        const patch: Row = { updatedAt: new Date() };
        if (body.name !== undefined) patch.name = body.name;
        if (body.srLabel !== undefined) patch.srLabel = body.srLabel;
        if (body.reviewRequired !== undefined) patch.reviewRequired = body.reviewRequired;
        if (body.requiredPhotos !== undefined) patch.requiredPhotos = body.requiredPhotos;
        if (body.requireNewSn !== undefined) patch.requireNewSn = body.requireNewSn;
        if (body.requireBadSn !== undefined) patch.requireBadSn = body.requireBadSn;
        if (body.closePlatforms !== undefined) patch.closePlatforms = body.closePlatforms;
        if (body.extraFields !== undefined) {
          patch.extraFields = JSON.stringify(retireExtraFields(existing.extraFields, normalizeExtraFields(body.extraFields)));
        }
        if (body.returnDay !== undefined && body.returnDay !== existing.returnDay) Object.assign(patch, returnDayPatch(body.returnDay));
        const row = await update(db, 'vendors', id, patch);
        if (body.name !== undefined && body.name !== existing.name) {
          await db.query('update checklist_templates set vendor = $1, version = version + 1 where lower(vendor) = lower($2)', [body.name, existing.name]);
          await db.query('update return_batches set vendor = $1 where lower(vendor) = lower($2)', [body.name, existing.name]);
          await db.query('update projects set vendor = $1 where lower(vendor) = lower($2)', [body.name, existing.name]);
          await db.query('update message_templates set vendor = $1, version = version + 1 where lower(vendor) = lower($2)', [body.name, existing.name]);
          for (const table of ['sop_versions', 'fault_cases']) await db.query(`update ${table} set vendors = array_replace(vendors, x, $1) from unnest(array(select distinct y from ${table}, unnest(vendors) y where lower(y) = lower($2))) x where x = any(vendors)`, [body.name, existing.name]);
          for (const table of ['contacts', 'ticket_templates', 'phrases']) await db.query(`update ${table} set vendor = $1 where lower(vendor) = lower($2)`, [body.name, existing.name]);
        }
        return mapVendorRow(row!);
      });
    } catch (err: any) {
      if (err.code === '23505') throw conflict('duplicate', '厂商名称已经存在');
      return explain(err);
    }
  });

  // ---------- 最终客户 ----------
  app.get('/end-customers', async (req) => {
    need(req, 'manage');
    return { rows: await loadEndCustomers(pool) };
  });

  app.post('/end-customers', async (req, reply) => {
    need(req, 'manage');
    const { slaRules, ...body } = s.parse(s.endCustomer, { active: true, ...(req.body as object) });
    if (slaRules) validateCustomerSlaRules(slaRules);
    try {
      const created = await tx(async (db) => {
        const row = await insert<{ id: number }>(db, 'end_customers', body as any);
        if (slaRules) await saveCustomerSlaRules(db, row.id, slaRules);
        return (await loadEndCustomers(db)).find((c) => c.id === row.id)!;
      });
      reply.code(201);
      return created;
    } catch (err: any) {
      if (err.code === '23505') throw conflict('duplicate', '客户名称已经存在');
      return explain(err);
    }
  });

  app.patch('/end-customers/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const { slaRules, ...body } = s.parse(s.endCustomer.partial(), req.body);
    if (slaRules) validateCustomerSlaRules(slaRules);
    try {
      return await tx(async (db) => {
        const existing = await one(db, 'select * from end_customers where id = $1', [id]);
        if (!existing) throw notFound();
        if (Object.keys(body).length) await update(db, 'end_customers', id, body as any);
        if (slaRules !== undefined) await saveCustomerSlaRules(db, id, slaRules);
        return (await loadEndCustomers(db)).find((c) => c.id === id)!;
      });
    } catch (err: any) {
      if (err.code === '23505') throw conflict('duplicate', '客户名称已经存在');
      return explain(err);
    }
  });

  // ---------- 项目 ----------
  app.post('/projects', async (req, reply) => {
    need(req, 'manage');
    const body = s.parse(s.project, { closePlatforms: [], badPartReturn: true, badDiskStays: false, active: true, ...(req.body as object) });
    try {
      const created = await tx(async (db) => {
        await assertActiveCustomer(db, body.endCustomerId);
        body.vendor = await ensureVendor(db, body.vendor);
        return insert(db, 'projects', body as any);
      });
      reply.code(201);
      return created;
    } catch (err: any) {
      return explain(err);
    }
  });

  app.patch('/projects/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const body = s.parse(s.project.partial(), req.body);
    try {
      return await tx(async (db) => {
        const existing = await one<{ endCustomerId: number | null }>(db, 'select end_customer_id from projects where id = $1', [id]);
        if (!existing) throw notFound();
        if (body.endCustomerId !== undefined) {
          await assertActiveCustomer(db, body.endCustomerId, existing.endCustomerId);
        }
        if (body.vendor !== undefined) {
          body.vendor = await ensureVendor(db, body.vendor);
        }
        const row = await update(db, 'projects', id, body as any);
        if (!row) throw notFound();
        return row;
      });
    } catch (err: any) {
      return explain(err);
    }
  });

  // ---------- 机房 ----------
  app.post('/sites', async (req, reply) => {
    need(req, 'manage');
    const body = s.parse(s.site, { onsiteConfirmRequired: true, active: true, ...(req.body as object) });
    reply.code(201);
    return insert(pool, 'sites', body as any).catch(explain);
  });
  app.patch('/sites/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const row = await update(pool, 'sites', id, s.parse(s.site.partial(), req.body) as any).catch(explain);
    if (!row) throw notFound();
    return row;
  });

  // ---------- SLA 规则 ----------
  app.post('/sla-policies/preview', async (req) => {
    need(req, 'manage');
    const body = s.parse(s.slaPreview, req.body);
    const normalized = validateAndNormalizePolicy(body.policy, body.policy);
    const site = await one<{ country: string; timezone: string }>(pool, 'select country, timezone from sites where id = $1', [body.siteId]);
    if (!site) throw badRequest('机房不存在');
    const days = await many<{ day: string }>(pool, 'select day from holidays where country = $1', [site.country]);
    const policy: SlaPolicy = {
      kind: body.policy.kind,
      amount: body.policy.amount,
      workdays: body.policy.workdays,
      ...normalized,
    };
    const due = computeDue(policy, body.reportedAt, site.timezone, new Set(days.map((d) => d.day)));
    return { dueAt: due?.toISOString() ?? null, timezone: site.timezone };
  });

  app.post('/sla-policies', async (req, reply) => {
    need(req, 'manage');
    const raw = s.parse(s.slaPolicy, { workdays: [1, 2, 3, 4, 5], ...(req.body as object) }, SLA_LABELS);
    const normalized = validateAndNormalizePolicy(raw, raw);
    reply.code(201);
    return insert(pool, 'sla_policies', { ...raw, ...normalized } as any).catch(explain);
  });

  app.patch('/sla-policies/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const existing = await one(pool, 'select * from sla_policies where id = $1', [id]);
    if (!existing) throw notFound();
    const patch = s.parse(s.slaPolicy.partial(), req.body, SLA_LABELS);
    const merged = {
      kind: patch.kind ?? existing.kind,
      amount: patch.amount ?? existing.amount,
      cutoff: patch.cutoff !== undefined ? patch.cutoff : existing.cutoff,
      workdays: patch.workdays ?? existing.workdays,
      serviceFrom: patch.serviceFrom !== undefined ? patch.serviceFrom : existing.serviceFrom,
      serviceTo: patch.serviceTo !== undefined ? patch.serviceTo : existing.serviceTo,
      lateAfter: patch.lateAfter !== undefined ? patch.lateAfter : existing.lateAfter,
    };
    const normalized = validateAndNormalizePolicy(merged, patch);
    const row = await update(pool, 'sla_policies', id, { ...patch, ...normalized } as any).catch(explain);
    if (!row) throw notFound();
    return row;
  });

  app.get('/holidays', async (req) => {
    me(req);
    return { rows: await many(pool, 'select * from holidays order by day desc, country limit 1000') };
  });
  app.post('/holidays', async (req, reply) => {
    need(req, 'manage');
    const { rows } = s.parse(z.strictObject({ rows: z.array(s.holiday).min(1).max(500) }), req.body);
    await tx(async (db) => {
      for (const h of rows) await db.query('insert into holidays (country, day, name) values ($1, $2, $3) on conflict (country, day) do update set name = excluded.name', [h.country, h.day, h.name]);
    });
    reply.code(201);
    return { ok: true };
  });
  app.delete('/holidays/:country/:day', async (req) => {
    need(req, 'manage');
    const p = s.parse(z.object({ country: s.text(50), day: s.day }), req.params);
    await pool.query('delete from holidays where country = $1 and day = $2', [p.country, p.day]);
    return { ok: true };
  });

  // ---------- 账号 ----------
  const USER_COLUMNS = 'id, username, name, roles, region, phone, active, must_change_password, created_at';
  app.get('/users', async (req) => {
    need(req, 'manage');
    return { rows: await many(pool, `select ${USER_COLUMNS} from users order by active desc, name`) };
  });
  app.post('/users', async (req, reply) => {
    const admin = need(req, 'manage');
    const { password, ...u } = s.parse(s.userFields.extend({ password: s.password }), { active: true, ...(req.body as object) }, { name: '姓名' });
    const passwordHash = await hashPassword(password);
    const row = await tx(async (db) => {
      const x = await insert(db, 'users', { ...u, passwordHash, mustChangePassword: true });
      await record(db, req, 'user_created', { userId: admin.id, targetId: x.id, detail: `角色：${roleNames(u.roles)}` });
      return x;
    }).catch(explain) as any;
    reply.code(201);
    return { id: row.id };
  });
  app.patch('/users/:id', async (req) => {
    const admin = need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const { password, ...u } = s.parse(s.userFields.extend({ password: s.password }).partial(), req.body, { name: '姓名' });
    if (id === admin.id && (u.active === false || (u.roles && !u.roles.includes('admin')))) throw badRequest('不能停用自己，也不能取消自己的管理员角色');
    const patch = { ...u, ...(password ? { passwordHash: await hashPassword(password), mustChangePassword: id !== admin.id } : {}) };
    await tx(async (db) => {
      const old = await one(db, 'select roles, active, username from users where id = $1 for update', [id]);
      if (!old) throw notFound();
      await update(db, 'users', id, patch).catch(explain);
      const changes = [
        u.roles && [...u.roles].sort().join() !== [...old.roles].sort().join() && `角色：${roleNames(old.roles)} 改成 ${roleNames(u.roles)}`,
        u.active !== undefined && u.active !== old.active && (u.active ? '启用' : '停用'),
        u.username !== undefined && u.username !== old.username && `用户名：${old.username} 改成 ${u.username}`,
      ].filter(Boolean);
      if (changes.length) await record(db, req, 'user_changed', { userId: admin.id, targetId: id, detail: changes.join('；') });
      if (password) await record(db, req, 'password_reset', { userId: admin.id, targetId: id });
      // 停用或重置密码后，已登录的设备和接口密钥立即失效
      if (u.active === false || (password && id !== admin.id)) await destroySessions(db, id);
      else if (u.roles) await sessionChanged(db, id);
      if (u.active === false || password) await revokeAllKeys(db, id, admin.id);
    });
    return { ok: true };
  });

  // ---------- 通知 ----------
  app.get('/notifications', async (req) => {
    const u = me(req);
    const rows = await many(pool, 'select n.*, t.number from notifications n left join tickets t on t.id = n.ticket_id where n.user_id = $1 order by n.id desc limit 50', [u.id]);
    const unread = await one(pool, 'select count(*)::int n from notifications where user_id = $1 and read_at is null', [u.id]);
    return { unread: unread!.n, rows };
  });
  app.post('/notifications/read', async (req) => {
    const u = me(req);
    const { upTo } = s.parse(z.strictObject({ upTo: z.coerce.number().int().positive() }), req.body);
    await pool.query('update notifications set read_at = now() where user_id = $1 and read_at is null and id <= $2', [u.id, upTo]);
    return { ok: true };
  });
}
