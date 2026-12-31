// 建单时照以前的工单填
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { need } from '../auth.ts';
import { many, one, pool, type Row } from '../db.ts';
import { notFound } from '../errors.ts';
import { visibleSql } from '../permissions.ts';
import * as s from '../schemas.ts';
import { loadVendorConfig, validateAndMergeExtra } from '../tickets.ts';
import type { VendorConfig } from '../workflow.ts';

const params = z.object({ id: s.id });
const idOf = (req: { params: unknown }) => s.parse(params, req.params).id;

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

export default async function prefill(app: FastifyInstance) {
  // 照以前的工单填：只给可以沿用的，SR、客户工单号、设备 SN、描述、备件和时间都不给
  app.get('/tickets/:id/prefill', async (req) => {
    const user = need(req, 'create');
    const t = await one(pool, `select t.id, t.number, t.project_id, t.site_id, t.room, t.rack, t.device_model, t.contact, t.fault_types, t.l2_id, t.extra,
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
        contact: t.contact, faultTypes: t.faultTypes, l2Id: l2?.ok ? t.l2Id : null,
      },
    };
  });
}
