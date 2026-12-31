import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { insert, many, one, pool, tx, update, type Row } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { can, visibleSql, type User } from '../permissions.ts';
import * as s from '../schemas.ts';
import { loadVendorConfig, validateAndMergeExtra } from '../tickets.ts';
import type { VendorConfig } from '../workflow.ts';

const params = z.object({ id: s.id });
const idOf = (req: { params: unknown }) => s.parse(params, req.params).id;

// 用工单修改时的校验，它没有默认值，能分清“没有写”和“写了 P3”
const content = s.ticketEdit.shape.patch
  .pick({ title: true, description: true, faultTypes: true, priority: true, highRisk: true, contact: true, sopUrl: true, l2Id: true })
  .extend({ parts: z.array(s.partRequest.omit({ rmaNo: true, isDisk: true })).max(20).optional(), extra: z.record(s.extraFieldKey, z.string().trim().max(1000)).optional() });
const template = z.strictObject({
  name: s.text(50), projectId: s.id.nullish(), vendor: s.optText(50), country: s.optText(50), active: z.boolean().default(true), content,
});
const VAR = /\{\{\s*(机房|机柜|型号)\s*\}\}/g;

/** 去掉没有填的，检查变量和二线，返回可以存的内容 */
async function clean(b: z.output<typeof template>): Promise<Row> {
  for (const [label, text] of [['标题', b.content.title], ['故障描述', b.content.description]] as const) {
    const bad = (text ?? '').replace(VAR, '').match(/\{\{.{0,20}|\}\}/);
    if (bad) throw badRequest(`${label}里的“${bad[0]}”不能识别。只能用 {{机房}}、{{机柜}}、{{型号}}`);
  }
  const extra = Object.fromEntries(Object.entries(b.content.extra ?? {}).filter(([, v]) => v));
  const kept = Object.fromEntries(Object.entries({ ...b.content, extra: Object.keys(extra).length ? extra : null })
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false && !(Array.isArray(v) && !v.length)));
  if (!Object.keys(kept).length) throw badRequest('请至少填一项要带入的内容');
  if (b.projectId && !(await one(pool, 'select 1 from projects where id = $1', [b.projectId]))) throw badRequest('项目不存在');
  if (b.content.l2Id && !(await one(pool, `select 1 from users where id = $1 and active and 'l2' = any(roles)`, [b.content.l2Id]))) throw badRequest('选的二线已停用，请换一个人');
  // 选了项目就只看项目，厂商和国家由项目决定
  return { name: b.name, projectId: b.projectId ?? null, vendor: b.projectId ? null : b.vendor ?? null, country: b.projectId ? null : b.country ?? null, active: b.active, content: JSON.stringify(kept) };
}

const nameTaken = (err: any): never => { throw err.code === '23505' ? conflict('duplicate', '已经有同名的模板，请换一个名称') : err; };

/** 按厂商现在的配置核对自定义字段，不能用的不带入，并说明是哪一项 */
function usableExtra(vendor: VendorConfig, extra: Row | undefined): { extra: Record<string, string>; skipped: string[] } {
  const out: Record<string, string> = {}, skipped: string[] = [];
  for (const [key, value] of Object.entries(extra ?? {})) {
    try {
      Object.assign(out, validateAndMergeExtra({ defs: vendor.extraFields, stage: 'create', incoming: { [key]: value }, checkRequired: false }).merged);
    } catch {
      const def = vendor.extraFields.find((f) => f.key === key && f.stage === 'create');
      if (def) skipped.push(`自定义字段“${def.label}”${def.active === false ? '已停用' : '没有这个选项了'}`);
    }
  }
  return { extra: out, skipped };
}
async function activeL2(ids: (number | null | undefined)[]) {
  const rows = await many(pool, `select id, name, active and 'l2' = any(roles) ok from users where id = any($1::int[])`, [ids.filter(Boolean)]);
  return new Map(rows.map((r) => [r.id as number, r]));
}

const phrase = z.strictObject({
  use: z.enum(['findings', 'action', 'next_plan', 'review_return', 'comment']), title: s.text(50), body: s.text(1000), faultType: s.optText(40), vendor: s.optText(50),
});
const OWN_MAX = 50;

export default async function templates(app: FastifyInstance) {
  // 带 projectId 时，只给这个项目能用的，范围窄的在前，内容已经按现在的配置核对过
  app.get('/templates', async (req) => {
    need(req, 'create');
    const { projectId } = s.parse(z.strictObject({ projectId: s.id.optional() }), req.query);
    if (!projectId) {
      return { rows: await many(pool, `select t.*, p.name project_name, u.name updated_by_name from ticket_templates t
        left join projects p on p.id = t.project_id left join users u on u.id = t.updated_by order by t.active desc, t.name`) };
    }
    const project = await one(pool, 'select vendor, country from projects where id = $1', [projectId]);
    if (!project) throw notFound();
    const [rows, vendor] = await Promise.all([
      many(pool, `select id, name, project_id, vendor, country, content from ticket_templates
        where active and (project_id is null or project_id = $1) and (vendor is null or lower(vendor) = lower(trim($2))) and (country is null or lower(country) = lower(trim($3)))
        order by (project_id is not null)::int * 4 + (vendor is not null)::int * 2 + (country is not null)::int desc, name`, [projectId, project.vendor, project.country]),
      loadVendorConfig(pool, project.vendor),
    ]);
    const l2 = await activeL2(rows.map((r) => r.content.l2Id));
    return { rows: rows.map((r) => {
      const { extra, l2Id, ...rest } = r.content;
      const e = usableExtra(vendor, extra);
      const person = l2Id && l2.get(l2Id);
      if (person && !person.ok) e.skipped.push(`二线 ${person.name} 已停用`);
      return { ...r, content: { ...rest, extra: e.extra, ...(person?.ok ? { l2Id } : {}) }, skipped: e.skipped };
    }) };
  });

  app.post('/templates', async (req, reply) => {
    const user = need(req, 'templates');
    const row = await insert(pool, 'ticket_templates', { ...await clean(s.parse(template, req.body)), createdBy: user.id, updatedBy: user.id }).catch(nameTaken);
    reply.code(201);
    return row;
  });

  app.patch('/templates/:id', async (req) => {
    const user = need(req, 'templates');
    const id = idOf(req);
    const { version, ...b } = s.parse(template.extend({ version: s.id }), req.body);
    const next = await clean(b);
    return tx(async (db) => {
      const old = await one(db, 'select version, updated_by from ticket_templates where id = $1 for update', [id]);
      if (!old) throw notFound();
      if (old.version !== version) {
        // 等到锁以后再查名字，查到的才是最后改的人
        const who = await one(db, 'select name from users where id = $1', [old.updatedBy]);
        throw conflict('edit_conflict', `${who?.name ?? '别人'}刚改过这个模板。请关掉窗口，看过新的内容再改`);
      }
      return update(db, 'ticket_templates', id, { ...next, version: version + 1, updatedBy: user.id, updatedAt: new Date() }).catch(nameTaken);
    });
  });

  // 照以前的工单填：只给可以沿用的，SR、客户工单号、设备 SN、标题、描述、备件和时间都不给
  app.get('/tickets/:id/prefill', async (req) => {
    const user = need(req, 'create');
    const t = await one(pool, `select t.id, t.number, t.project_id, t.site_id, t.room, t.rack, t.device_model, t.contact, t.sop_url, t.fault_types, t.l2_id, t.extra,
        p.name project_name, p.active project_active, p.vendor, s.name site_name, s.active site_active
      from tickets t join projects p on p.id = t.project_id join sites s on s.id = t.site_id
      where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`, [idOf(req), user.id]);
    if (!t) throw notFound();
    const { extra, skipped } = usableExtra(await loadVendorConfig(pool, t.vendor), t.extra);
    const l2 = t.l2Id && (await activeL2([t.l2Id])).get(t.l2Id);
    if (l2 && !l2.ok) skipped.push(`二线 ${l2.name} 已停用`);
    if (!t.projectActive) skipped.push(`项目“${t.projectName}”已停用`);
    if (!t.siteActive) skipped.push(`机房“${t.siteName}”已停用`);
    return {
      id: t.id, number: t.number, skipped, extra: t.projectActive ? extra : {},
      values: {
        projectId: t.projectActive ? t.projectId : null, siteId: t.siteActive ? t.siteId : null, room: t.room, rack: t.rack, deviceModel: t.deviceModel,
        contact: t.contact, sopUrl: t.sopUrl, faultTypes: t.faultTypes, l2Id: l2?.ok ? t.l2Id : null,
      },
    };
  });

  // 同一台设备以前的工单，最多 3 张
  app.get('/tickets/by-sn', async (req) => {
    const user = need(req, 'create');
    const { sn } = s.parse(z.strictObject({ sn: s.text(100) }), req.query);
    return { rows: await many(pool, `select t.id, t.number, t.title, t.status, t.reported_at, case when s.active then t.site_id end site_id, t.room, t.rack, t.u_position, t.device_model
      from tickets t join sites s on s.id = t.site_id
      where upper(t.device_sn) = upper($1) and t.cancelled_at is null and $2::int is not null and ${visibleSql(user, '$2')}
      order by t.reported_at desc, t.id desc limit 3`, [sn, user.id]) };
  });

  // ---------- 常用语：自己的和所有人能用的 ----------
  app.get('/phrases', async (req) => {
    const user = me(req);
    const { use } = s.parse(z.strictObject({ use: phrase.shape.use.optional() }), req.query);
    const rows = await many(pool, `select id, use, title, body, fault_type, vendor, owner_id is null shared from phrases
      where (owner_id is null or owner_id = $1) and ($2::text is null or use = $2) order by title, id`, [user.id, use ?? null]);
    return { rows: rows.map((r) => ({ ...r, canEdit: !r.shared || can(user, 'templates') })) };
  });

  app.post('/phrases', async (req, reply) => {
    const user = me(req);
    const { shared, ...b } = s.parse(phrase.extend({ shared: z.boolean().default(false) }), req.body);
    if (shared) need(req, 'templates');
    const row = await tx(async (db) => {
      if (!shared) {
        // 锁住本人的账号，同时存两条时也不会超过上限
        await db.query('select 1 from users where id = $1 for update', [user.id]);
        const { n } = (await one<{ n: number }>(db, 'select count(*)::int n from phrases where owner_id = $1', [user.id]))!;
        if (n >= OWN_MAX) throw badRequest(`自己的常用语最多 ${OWN_MAX} 条，请先删掉不用的`);
      }
      return insert(db, 'phrases', { ...b, ownerId: shared ? null : user.id, createdBy: user.id });
    });
    reply.code(201);
    return { id: row.id };
  });

  /** 别人自己的常用语当作不存在；所有人用的要有权限才能改 */
  const editable = async (user: User, id: number) => {
    const p = await one(pool, 'select owner_id from phrases where id = $1 and (owner_id is null or owner_id = $2)', [id, user.id]);
    if (!p) throw notFound();
    if (p.ownerId === null && !can(user, 'templates')) throw forbidden('所有人用的常用语只有 TAM、二线和管理员能改');
  };
  app.patch('/phrases/:id', async (req) => {
    const id = idOf(req);
    await editable(me(req), id);
    await update(pool, 'phrases', id, { ...s.parse(phrase, req.body), updatedAt: new Date() });
    return { ok: true };
  });
  app.delete('/phrases/:id', async (req) => {
    const id = idOf(req);
    await editable(me(req), id);
    await pool.query('delete from phrases where id = $1', [id]);
    return { ok: true };
  });
}
