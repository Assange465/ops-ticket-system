import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, conflict, forbidden, notFound } from './errors.ts';
import { can, isOnVisit, visibleSql, type User } from './permissions.ts';
import { crewSql } from './crew.ts';
import { mutate, requireOpen, type Ctx } from './tickets.ts';
import type { TodoItem, TodoSource } from './todo.ts';

export type ChecklistStage = 'before' | 'onsite' | 'leave';
export type ChecklistActor = 'office' | 'field';
export type ChecklistItemStatus = 'pending' | 'done' | 'na';

export interface TemplateItemInput {
  title: string;
  note?: string | null;
  stage: ChecklistStage;
  actor: ChecklistActor;
  required: boolean;
  needPhoto: boolean;
  needResult: boolean;
  blocking: boolean;
}

export interface TemplateDraft {
  id?: number | null;
  name: string;
  vendor?: string | null;
  endCustomerId?: number | null;
  country?: string | null;
  siteIds: number[];
  active: boolean;
  items: TemplateItemInput[];
}

export interface TicketScope {
  vendor: string;
  endCustomerId: number | null;
  country: string;
  siteId: number;
}

interface ScopeTemplate {
  id: number | null;
  name: string;
  vendor: string | null;
  endCustomerId: number | null;
  country: string | null;
  siteIds: number[];
  active: boolean;
  items: Array<TemplateItemInput & { id?: number | null; seq: number }>;
}

export interface ResolvedItem {
  templateId: number | null;
  templateName: string;
  itemKey: string;
  seq: number;
  title: string;
  note: string | null;
  stage: ChecklistStage;
  actor: ChecklistActor;
  required: boolean;
  needPhoto: boolean;
  needResult: boolean;
  blocking: boolean;
}

export interface BlockedByInfo {
  itemKey: string;
  seq: number;
  title: string;
}

const STATUS_LABEL: Record<ChecklistItemStatus, string> = {
  pending: '未做',
  done: '已做',
  na: '不适用',
};

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

export function canCheckItem(user: User, visit: Row, actor: ChecklistActor): boolean {
  if (actor === 'office') return can(user, 'field');
  return isOnVisit(user, visit) || can(user, 'field');
}

export function matchesScope(
  tpl: { vendor: string | null; endCustomerId: number | null; country: string | null; siteIds: number[] },
  scope: TicketScope,
): boolean {
  if (norm(tpl.vendor) && norm(tpl.vendor) !== norm(scope.vendor)) return false;
  if (tpl.endCustomerId != null && tpl.endCustomerId !== scope.endCustomerId) return false;
  if (norm(tpl.country) && norm(tpl.country) !== norm(scope.country)) return false;
  if (tpl.siteIds.length > 0 && !tpl.siteIds.includes(scope.siteId)) return false;
  return true;
}

function scopeDims(t: { vendor: string | null; endCustomerId: number | null; country: string | null; siteIds: number[] }): number {
  return (norm(t.vendor) ? 1 : 0)
    + (t.endCustomerId != null ? 1 : 0)
    + (norm(t.country) ? 1 : 0)
    + (t.siteIds.length > 0 ? 1 : 0);
}

function scopeWeight(t: { vendor: string | null; endCustomerId: number | null; country: string | null; siteIds: number[] }): number {
  return (t.siteIds.length > 0 ? 4 : 0)
    + (norm(t.country) ? 2 : 0)
    + (t.endCustomerId != null ? 2 : 0)
    + (norm(t.vendor) ? 1 : 0);
}

/** 按适用范围从宽到窄排序。同维度数时具体机房最窄，机房数越少越窄。 */
export function compareTemplateScope(a: ScopeTemplate, b: ScopeTemplate): number {
  const dimDiff = scopeDims(a) - scopeDims(b);
  if (dimDiff !== 0) return dimDiff;
  const weightDiff = scopeWeight(a) - scopeWeight(b);
  if (weightDiff !== 0) return weightDiff;
  if (a.siteIds.length !== b.siteIds.length) return b.siteIds.length - a.siteIds.length;
  return (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER);
}

/**
 * 合并匹配模板的项目，同名项目只保留范围最窄模板中的那一条，
 * 且保留它在最窄模板中的相对位置，不破坏最窄模板内部的阻塞顺序。
 */
export function mergeTemplates(
  templates: ScopeTemplate[],
  scope: TicketScope,
): { matchedTemplates: Array<{ id: number | null; name: string }>; items: ResolvedItem[] } {
  const matched = templates
    .filter((t) => t.active && matchesScope(t, scope))
    .sort(compareTemplateScope);

  const flat: Array<{
    templateId: number | null;
    templateName: string;
    itemKey: string;
    title: string;
    note: string | null;
    stage: ChecklistStage;
    actor: ChecklistActor;
    required: boolean;
    needPhoto: boolean;
    needResult: boolean;
    blocking: boolean;
  }> = [];

  for (const tpl of matched) {
    const sortedItems = [...tpl.items].sort((a, b) => a.seq - b.seq);
    for (const item of sortedItems) {
      const itemKey = tpl.id != null && item.id != null
        ? `tpl:${tpl.id}:${item.id}`
        : `draft:${tpl.id ?? 'new'}:${item.seq}`;
      flat.push({
        templateId: tpl.id,
        templateName: tpl.name,
        itemKey,
        title: item.title,
        note: item.note ?? null,
        stage: item.stage,
        actor: item.actor,
        required: item.required,
        needPhoto: item.needPhoto,
        needResult: item.needResult,
        blocking: item.blocking,
      });
    }
  }

  const lastIndexByTitle = new Map<string, number>();
  for (let i = 0; i < flat.length; i++) {
    lastIndexByTitle.set(norm(flat[i]!.title), i);
  }

  const deduped = flat.filter((item, idx) => lastIndexByTitle.get(norm(item.title)) === idx);
  return {
    matchedTemplates: matched.map((t) => ({ id: t.id, name: t.name })),
    items: deduped.map((item, idx) => ({ ...item, seq: idx + 1 })),
  };
}

/** 计算每一项在同一阶段内前面是否还有未完成的阻塞项。 */
export function attachBlockedBy<T extends { itemKey: string; seq: number; title: string; stage: ChecklistStage; blocking: boolean; status: ChecklistItemStatus }>(
  items: T[],
): Array<T & { blockedBy: BlockedByInfo | null }> {
  const firstBlockerByStage = new Map<ChecklistStage, BlockedByInfo>();
  return items.map((item) => {
    const blocker = firstBlockerByStage.get(item.stage) ?? null;
    if (!blocker && item.blocking && item.status === 'pending') {
      firstBlockerByStage.set(item.stage, { itemKey: item.itemKey, seq: item.seq, title: item.title });
    }
    return { ...item, blockedBy: blocker };
  });
}

async function loadActiveTemplates(db: Db): Promise<ScopeTemplate[]> {
  const templates = await many(db, 'select * from checklist_templates where active = true order by id');
  const items = await many(
      db,
      `select i.*
       from checklist_template_items i
       join checklist_templates t on t.id = i.template_id
       where t.active = true
       order by i.template_id, i.seq`,
    );
  const byTemplate = new Map<number, Array<TemplateItemInput & { id: number; seq: number }>>();
  for (const row of items) {
    const list = byTemplate.get(row.templateId) ?? [];
    list.push({
      id: row.id,
      seq: row.seq,
      title: row.title,
      note: row.note ?? null,
      stage: row.stage,
      actor: row.actor,
      required: row.required,
      needPhoto: row.needPhoto,
      needResult: row.needResult,
      blocking: row.blocking,
    });
    byTemplate.set(row.templateId, list);
  }
  return templates.map((t) => ({
    id: t.id,
    name: t.name,
    vendor: t.vendor ?? null,
    endCustomerId: t.endCustomerId ?? null,
    country: t.country ?? null,
    siteIds: t.siteIds ?? [],
    active: t.active,
    items: byTemplate.get(t.id) ?? [],
  }));
}

async function loadAllTemplates(db: Db, idFilter?: number): Promise<Row[]> {
  const where = idFilter !== undefined ? 'where t.id = $1' : '';
  const args = idFilter !== undefined ? [idFilter] : [];
  const templates = await many(
      db,
      `select t.*, ec.name end_customer_name, cu.name created_by_name, uu.name updated_by_name
       from checklist_templates t
       left join end_customers ec on ec.id = t.end_customer_id
       left join users cu on cu.id = t.created_by
       left join users uu on uu.id = t.updated_by
       ${where}
       order by t.active desc, t.updated_at desc, t.id desc`,
      args,
    );
  const items = await many(
      db,
      idFilter !== undefined
        ? 'select * from checklist_template_items where template_id = $1 order by seq'
        : 'select * from checklist_template_items order by template_id, seq',
      args,
    );
  const byTemplate = new Map<number, Row[]>();
  for (const row of items) {
    const list = byTemplate.get(row.templateId) ?? [];
    list.push(row);
    byTemplate.set(row.templateId, list);
  }
  return templates.map((t) => ({
    ...t,
    siteIds: t.siteIds ?? [],
    items: byTemplate.get(t.id) ?? [],
  }));
}

async function validateTemplateRefs(db: Db, input: { endCustomerId?: number | null; siteIds?: number[]; items?: TemplateItemInput[] }) {
  if (input.endCustomerId != null) {
    const customer = await one(db, 'select id from end_customers where id = $1', [input.endCustomerId]);
    if (!customer) throw badRequest('选择的最终客户不存在');
  }
  if (input.siteIds && input.siteIds.length > 0) {
    const rows = await many<{ id: number }>(db, 'select id from sites where id = any($1::int[])', [input.siteIds]);
    if (rows.length !== input.siteIds.length) throw badRequest('选择的机房不存在');
  }
  if (input.items) {
    if (input.items.length < 1) throw badRequest('模板至少需要包含一项检查内容');
    if (input.items.length > 40) throw badRequest('单个模板最多 40 项检查内容');
    const seen = new Set<string>();
    for (const item of input.items) {
      const key = norm(item.title);
      if (seen.has(key)) throw badRequest(`模板内不能有重复的检查项：${item.title}`);
      seen.add(key);
    }
  }
}

async function replaceTemplateItems(db: Db, templateId: number, items: TemplateItemInput[]): Promise<void> {
  await db.query('delete from checklist_template_items where template_id = $1', [templateId]);
  if (!items.length) return;
  const values: unknown[] = [];
  const tuples: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const base = values.length;
    values.push(templateId, i + 1, it.title, it.note ?? null, it.stage, it.actor, it.required, it.needPhoto, it.needResult, it.blocking);
    tuples.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`);
  }
  await db.query(
    `insert into checklist_template_items (template_id, seq, title, note, stage, actor, required, need_photo, need_result, blocking)
     values ${tuples.join(', ')}`,
    values,
  );
}

// ---------- 模板管理 ----------

export async function listTemplates(): Promise<Row[]> {
  return loadAllTemplates(pool);
}

export async function createTemplate(user: User, input: Omit<TemplateDraft, 'id'>): Promise<Row> {
  return tx(async (db) => {
    await validateTemplateRefs(db, input);
    const tpl = await insert<{ id: number }>(db, 'checklist_templates', {
      name: input.name,
      vendor: input.vendor ?? null,
      endCustomerId: input.endCustomerId ?? null,
      country: input.country ?? null,
      siteIds: input.siteIds,
      active: input.active,
      createdBy: user.id,
      updatedBy: user.id,
    });
    await replaceTemplateItems(db, tpl.id, input.items);
    return (await loadAllTemplates(db, tpl.id))[0]!;
  });
}

export async function updateTemplate(
  user: User,
  id: number,
  version: number,
  patch: Partial<Omit<TemplateDraft, 'id'>>,
): Promise<Row> {
  return tx(async (db) => {
    const existing = await one(db, 'select * from checklist_templates where id = $1 for update', [id]);
    if (!existing) throw notFound('检查清单模板不存在');
    if (existing.version !== version) {
      throw conflict('version_conflict', '模板已被其他人修改，请刷新后再编辑', { version: existing.version });
    }
    await validateTemplateRefs(db, {
      endCustomerId: patch.endCustomerId !== undefined ? patch.endCustomerId : undefined,
      siteIds: patch.siteIds,
      items: patch.items,
    });
    const nextPatch: Row = {
      version: existing.version + 1,
      updatedBy: user.id,
      updatedAt: new Date(),
    };
    if (patch.name !== undefined) nextPatch.name = patch.name;
    if (patch.vendor !== undefined) nextPatch.vendor = patch.vendor;
    if (patch.endCustomerId !== undefined) nextPatch.endCustomerId = patch.endCustomerId;
    if (patch.country !== undefined) nextPatch.country = patch.country;
    if (patch.siteIds !== undefined) nextPatch.siteIds = patch.siteIds;
    if (patch.active !== undefined) nextPatch.active = patch.active;

    await update(db, 'checklist_templates', id, nextPatch);
    if (patch.items !== undefined) {
      await replaceTemplateItems(db, id, patch.items);
    }
    return (await loadAllTemplates(db, id))[0]!;
  });
}

export async function deleteTemplate(id: number): Promise<void> {
  const row = await one(pool, 'delete from checklist_templates where id = $1 returning id', [id]);
  if (!row) throw notFound('检查清单模板不存在');
}

export async function copyTemplate(user: User, id: number, name?: string): Promise<Row> {
  return tx(async (db) => {
    const source = (await loadAllTemplates(db, id))[0];
    if (!source) throw notFound('检查清单模板不存在');
    const copyName = name?.trim() || `${source.name}（副本）`.slice(0, 100);
    const created = await insert<{ id: number }>(db, 'checklist_templates', {
      name: copyName,
      vendor: source.vendor ?? null,
      endCustomerId: source.endCustomerId ?? null,
      country: source.country ?? null,
      siteIds: source.siteIds ?? [],
      active: source.active,
      createdBy: user.id,
      updatedBy: user.id,
    });
    const items: TemplateItemInput[] = (source.items as Row[]).map((it) => ({
      title: it.title,
      note: it.note ?? null,
      stage: it.stage,
      actor: it.actor,
      required: it.required,
      needPhoto: it.needPhoto,
      needResult: it.needResult,
      blocking: it.blocking,
    }));
    await replaceTemplateItems(db, created.id, items);
    return (await loadAllTemplates(db, created.id))[0]!;
  });
}

export async function previewTemplateForTicket(ticketId: number, draft?: TemplateDraft): Promise<Row> {
  const ticket = await one(
    pool,
    `select t.id, t.number, t.sr, t.summary, p.vendor, p.end_customer_id, ec.name end_customer,
            s.id site_id, s.name site_name, s.country
     from tickets t
     join projects p on p.id = t.project_id
     join sites s on s.id = t.site_id
     left join end_customers ec on ec.id = p.end_customer_id
     where t.id = $1`,
    [ticketId],
  );
  if (!ticket) throw notFound('工单不存在');
  if (draft) await validateTemplateRefs(pool, draft);

  const scope: TicketScope = {
    vendor: ticket.vendor,
    endCustomerId: ticket.endCustomerId ?? null,
    country: ticket.country,
    siteId: ticket.siteId,
  };
  let candidates = await loadActiveTemplates(pool);
  if (draft) {
    if (draft.id != null) {
      candidates = candidates.filter((t) => t.id !== draft.id);
    }
    candidates.push({
      id: draft.id ?? null,
      name: draft.name,
      vendor: draft.vendor ?? null,
      endCustomerId: draft.endCustomerId ?? null,
      country: draft.country ?? null,
      siteIds: draft.siteIds,
      active: draft.active,
      items: draft.items.map((it, idx) => ({ ...it, seq: idx + 1 })),
    });
  }
  const merged = mergeTemplates(candidates, scope);
  const items = attachBlockedBy(merged.items.map((it) => ({ ...it, status: 'pending' as ChecklistItemStatus })));
  return {
    ticket: {
      id: ticket.id,
      number: ticket.number,
      sr: ticket.sr,
      summary: ticket.summary,
      vendor: ticket.vendor,
      endCustomerId: ticket.endCustomerId ?? null,
      endCustomer: ticket.endCustomer ?? null,
      country: ticket.country,
      siteId: ticket.siteId,
      siteName: ticket.siteName,
    },
    matchedTemplates: merged.matchedTemplates,
    items,
  };
}

// ---------- 一次上门的清单 ----------

async function loadTicketScope(db: Db, ticketId: number): Promise<TicketScope> {
  const row = await one(
    db,
    `select p.vendor, p.end_customer_id, s.country, s.id site_id
     from tickets t
     join projects p on p.id = t.project_id
     join sites s on s.id = t.site_id
     where t.id = $1`,
    [ticketId],
  );
  if (!row) throw notFound('工单不存在');
  return {
    vendor: row.vendor,
    endCustomerId: row.endCustomerId ?? null,
    country: row.country,
    siteId: row.siteId,
  };
}

async function resolveVisitItems(db: Db, ticketId: number): Promise<ResolvedItem[]> {
  const scope = await loadTicketScope(db, ticketId);
  const templates = await loadActiveTemplates(db);
  return mergeTemplates(templates, scope).items;
}

async function buildChecklistView(
  db: Db,
  user: User,
  ticketId: number,
  visit: Row,
  stage?: ChecklistStage,
  open = true,
): Promise<Row> {
  const existing = await one(
    db,
    `select vc.*, u.name generated_by_name
     from visit_checklists vc
     left join users u on u.id = vc.generated_by
     where vc.visit_id = $1`,
    [visit.id],
  );

  if (!existing) {
    const resolved = await resolveVisitItems(db, ticketId);
    const previewItems = attachBlockedBy(
      resolved.map((it) => ({
        id: null as number | null,
        templateId: it.templateId,
        itemKey: it.itemKey,
        seq: it.seq,
        title: it.title,
        note: it.note,
        stage: it.stage,
        actor: it.actor,
        required: it.required,
        needPhoto: it.needPhoto,
        needResult: it.needResult,
        blocking: it.blocking,
        status: 'pending' as ChecklistItemStatus,
        resultText: null as string | null,
        naReason: null as string | null,
        attachmentIds: [] as number[],
        attachments: [] as Row[],
        completedBy: null as number | null,
        completedByName: null as string | null,
        completedAt: null as Date | null,
        canCheck: open && canCheckItem(user, visit, it.actor),
      })),
    );
    return {
      ticketId,
      visitId: visit.id,
      generated: false,
      generatedAt: null,
      generatedBy: null,
      generatedByName: null,
      canRegenerate: false,
      items: stage ? previewItems.filter((it) => it.stage === stage) : previewItems,
    };
  }

  const rows = await many(
    db,
    `select i.*, cu.name completed_by_name, uu.name updated_by_name
     from visit_checklist_items i
     left join users cu on cu.id = i.completed_by
     left join users uu on uu.id = i.updated_by
     where i.visit_id = $1
     order by i.seq`,
    [visit.id],
  );
  const allAttachmentIds = [...new Set(rows.flatMap((r) => (r.attachmentIds as number[] | undefined) ?? []))];
  const attachmentRows = allAttachmentIds.length
    ? await many(
        db,
        `select a.id, a.filename, a.mime, a.kind, a.size, a.created_at, u.name uploaded_by_name
         from attachments a
         left join users u on u.id = a.uploaded_by
         where a.id = any($1::int[]) and a.ticket_id = $2`,
        [allAttachmentIds, ticketId],
      )
    : [];
  const attMap = new Map<number, Row>(attachmentRows.map((a) => [a.id, a]));

  const items = attachBlockedBy(
    rows.map((r) => {
      const ids: number[] = r.attachmentIds ?? [];
      return {
        id: r.id,
        templateId: r.templateId ?? null,
        itemKey: r.itemKey,
        seq: r.seq,
        title: r.title,
        note: r.note ?? null,
        stage: r.stage as ChecklistStage,
        actor: r.actor as ChecklistActor,
        required: r.required,
        needPhoto: r.needPhoto,
        needResult: r.needResult,
        blocking: r.blocking,
        status: r.status as ChecklistItemStatus,
        resultText: r.resultText ?? null,
        naReason: r.naReason ?? null,
        attachmentIds: ids,
        attachments: ids.map((aid) => attMap.get(aid)).filter(Boolean) as Row[],
        completedBy: r.completedBy ?? null,
        completedByName: r.completedByName ?? null,
        completedAt: r.completedAt ?? null,
        updatedBy: r.updatedBy ?? null,
        updatedByName: r.updatedByName ?? null,
        updatedAt: r.updatedAt,
        canCheck: open && canCheckItem(user, visit, r.actor),
      };
    }),
  );

  // 一项都没做、现在的模板又和当时不一样时，才需要重新生成
  const canRegenerate = open && ['planned', 'in_progress'].includes(visit.status) && rows.every((r) => r.status === 'pending')
    && (await resolveVisitItems(db, ticketId)).map((i) => i.itemKey).join() !== rows.map((r) => r.itemKey).join();
  return {
    ticketId,
    visitId: visit.id,
    generated: true,
    generatedAt: existing.generatedAt,
    generatedBy: existing.generatedBy ?? null,
    generatedByName: existing.generatedByName ?? null,
    canRegenerate,
    items: stage ? items.filter((it) => it.stage === stage) : items,
  };
}

/** 读取一次上门的检查清单。纯读不写库。 */
export async function getVisitChecklist(
  user: User,
  ticketId: number,
  visitId: number,
  stage?: ChecklistStage,
): Promise<Row> {
  const ticket = await one(
    pool,
    `select t.id, t.closed_at, t.cancelled_at from tickets t where t.id = $1 and ${visibleSql(user, '$2')} and $2::int is not null`,
    [ticketId, user.id],
  );
  if (!ticket) throw notFound();
  const visit = await one(pool, `select v.*, ${crewSql('v')} crew from visits v where v.id = $1 and v.ticket_id = $2`, [visitId, ticketId]);
  if (!visit) throw notFound('上门记录不存在');
  return buildChecklistView(pool, user, ticketId, visit, stage, !ticket.closedAt && !ticket.cancelledAt && visit.status !== 'cancelled');
}

async function insertVisitSnapshot(db: Db, userId: number, ticketId: number, visitId: number, resolved: ResolvedItem[]): Promise<void> {
  await db.query(
    'insert into visit_checklists (visit_id, ticket_id, generated_by) values ($1, $2, $3)',
    [visitId, ticketId, userId],
  );
  if (!resolved.length) return;
  const values: unknown[] = [];
  const tuples: string[] = [];
  for (const it of resolved) {
    const base = values.length;
    values.push(
      visitId,
      ticketId,
      it.templateId,
      it.itemKey,
      it.seq,
      it.title,
      it.note,
      it.stage,
      it.actor,
      it.required,
      it.needPhoto,
      it.needResult,
      it.blocking,
      userId,
    );
    tuples.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14})`,
    );
  }
  await db.query(
    `insert into visit_checklist_items
      (visit_id, ticket_id, template_id, item_key, seq, title, note, stage, actor, required, need_photo, need_result, blocking, updated_by)
     values ${tuples.join(', ')}`,
    values,
  );
}

export interface CheckItemInput {
  itemId?: number;
  itemKey?: string;
  status: ChecklistItemStatus;
  resultText?: string | null;
  naReason?: string | null;
  attachmentIds?: number[];
}

/** 对检查清单中的一项打勾、标记不适用或取消打勾。全部在 mutate 事务内完成。 */
export async function checkVisitItem(
  user: User,
  ticketId: number,
  visitId: number,
  input: CheckItemInput,
): Promise<Row> {
  const action = input.status === 'done'
    ? '完成检查项'
    : input.status === 'na'
      ? '标记检查项不适用'
      : '取消检查项';

  return mutate(user, ticketId, action, async (ctx) => {
    requireOpen(ctx.ticket);
    const visit = ctx.visits.find((v) => v.id === visitId);
    if (!visit) throw notFound('上门记录不存在');
    if (visit.status === 'cancelled') throw conflict('visit_cancelled', '这次上门已经取消');

    const exists = await one(ctx.db, 'select visit_id from visit_checklists where visit_id = $1', [visitId]);
    if (!exists) {
      const resolved = await resolveVisitItems(ctx.db, ticketId);
      if (!resolved.length) throw notFound('当前工单没有匹配的检查清单');
      await insertVisitSnapshot(ctx.db, user.id, ticketId, visitId, resolved);
      ctx.add({ field: `第 ${visit.seq} 次上门检查清单`, from: null, to: `生成 ${resolved.length} 项` });
    }

    const items = await many(ctx.db, 'select * from visit_checklist_items where visit_id = $1 order by seq', [visitId]);
    let target: Row | undefined;
    if (input.itemKey !== undefined) {
      target = items.find((it) => it.itemKey === input.itemKey);
      if (target && input.itemId !== undefined && target.id !== input.itemId) {
        throw badRequest('检查项编号不一致');
      }
    } else if (input.itemId !== undefined) {
      target = items.find((it) => it.id === input.itemId);
    }
    if (!target) throw notFound('检查项不存在，请刷新页面后重试');

    if (target.actor === 'office' && !can(user, 'field')) {
      throw forbidden('只有 TAM、二线或管理员可以操作这项检查');
    }
    if (target.actor === 'field' && !isOnVisit(user, visit) && !can(user, 'field')) {
      throw forbidden('只有这次上门的工程师或有权限的人员可以操作这项检查');
    }

    const attachmentIds = input.attachmentIds ?? [];
    if (input.status !== 'pending' && attachmentIds.length > 0) {
      const valid = await many<{ id: number }>(
        ctx.db,
        'select id from attachments where id = any($1::int[]) and ticket_id = $2 and visit_id = $3',
        [attachmentIds, ticketId, visitId],
      );
      if (valid.length !== attachmentIds.length) {
        throw badRequest('附件不存在，或不属于这张工单的这次上门');
      }
    }

    if (input.status === 'done' || input.status === 'na') {
      const blocker = items.find(
        (it) => it.stage === target!.stage && it.seq < target!.seq && it.blocking && it.status === 'pending',
      );
      if (blocker) {
        throw conflict('blocked_by_item', `请先做完前面的：${blocker.title}`, {
          blocker: { id: blocker.id, itemKey: blocker.itemKey, seq: blocker.seq, title: blocker.title },
        });
      }
    }

    let nextPatch: Row;
    const now = new Date();
    if (input.status === 'done') {
      const resultText = input.resultText ?? null;
      if (target.needResult && !resultText) throw badRequest('这项检查需要填写结果');
      if (target.needPhoto && attachmentIds.length === 0) throw badRequest('这项检查需要上传至少一张照片');
      nextPatch = {
        status: 'done',
        resultText,
        naReason: null,
        attachmentIds,
        completedBy: user.id,
        completedAt: now,
        updatedBy: user.id,
        updatedAt: now,
      };
    } else if (input.status === 'na') {
      const naReason = input.naReason ?? null;
      if (!naReason) throw badRequest('标记为不适用必须填写原因');
      nextPatch = {
        status: 'na',
        resultText: null,
        naReason,
        attachmentIds,
        completedBy: user.id,
        completedAt: now,
        updatedBy: user.id,
        updatedAt: now,
      };
    } else {
      nextPatch = {
        status: 'pending',
        resultText: null,
        naReason: null,
        attachmentIds: [],
        completedBy: null,
        completedAt: null,
        updatedBy: user.id,
        updatedAt: now,
      };
    }

    await update(ctx.db, 'visit_checklist_items', target.id, nextPatch);

    const label = `第 ${visit.seq} 次上门检查项「${target.title}」`;
    ctx.add({
      field: `${label}.状态`,
      from: STATUS_LABEL[target.status as ChecklistItemStatus] ?? target.status,
      to: STATUS_LABEL[input.status],
    });
    if ((target.resultText ?? null) !== (nextPatch.resultText ?? null)) {
      ctx.add({ field: `${label}.结果`, from: target.resultText ?? null, to: nextPatch.resultText ?? null });
    }
    if ((target.naReason ?? null) !== (nextPatch.naReason ?? null)) {
      ctx.add({ field: `${label}.不适用原因`, from: target.naReason ?? null, to: nextPatch.naReason ?? null });
    }
    const prevAtts: number[] = target.attachmentIds ?? [];
    if (JSON.stringify(prevAtts) !== JSON.stringify(nextPatch.attachmentIds)) {
      ctx.add({ field: `${label}.照片`, from: `${prevAtts.length} 张`, to: `${nextPatch.attachmentIds.length} 张` });
    }

    return buildChecklistView(ctx.db, user, ticketId, visit);
  });
}

/** 一项都还没做时，按最新项目和机房重新生成检查清单。 */
export async function regenerateVisitChecklist(user: User, ticketId: number, visitId: number): Promise<Row> {
  return mutate(user, ticketId, '重新生成检查清单', async (ctx) => {
    requireOpen(ctx.ticket);
    const visit = ctx.visits.find((v) => v.id === visitId);
    if (!visit) throw notFound('上门记录不存在');
    if (visit.status === 'cancelled') throw conflict('visit_cancelled', '这次上门已经取消');
    if (!isOnVisit(user, visit) && !can(user, 'field')) {
      throw forbidden('你没有权限重新生成这次上门的检查清单');
    }

    const oldItems = await many(ctx.db, 'select status from visit_checklist_items where visit_id = $1', [visitId]);
    if (oldItems.some((it) => it.status !== 'pending')) {
      throw conflict('checklist_started', '已经有检查项完成或标记为不适用，不能重新生成清单');
    }

    await ctx.db.query('delete from visit_checklists where visit_id = $1', [visitId]);
    const resolved = await resolveVisitItems(ctx.db, ticketId);
    if (resolved.length > 0) {
      await insertVisitSnapshot(ctx.db, user.id, ticketId, visitId, resolved);
    }

    ctx.add({
      field: `第 ${visit.seq} 次上门检查清单`,
      from: oldItems.length ? `${oldItems.length} 项` : null,
      to: resolved.length ? `重新生成 ${resolved.length} 项` : '无匹配模板',
    });

    return buildChecklistView(ctx.db, user, ticketId, visit);
  });
}

/** 到场时把清单定下来，以后改模板不影响正在做的这一次。没有匹配的模板也记一条，免得做到一半冒出清单。 */
export async function freezeChecklist(ctx: Ctx, user: User, visit: Row): Promise<void> {
  if (await one(ctx.db, 'select 1 from visit_checklists where visit_id = $1', [visit.id])) return;
  await insertVisitSnapshot(ctx.db, user.id, ctx.ticket.id, visit.id, await resolveVisitItems(ctx.db, ctx.ticket.id));
}

/**
 * 返回某个阶段还没完成的必做项目。传入当前事务的 db，不自己开事务。
 * 传了 actor 时只看这一方要做的：TAM 漏做的不应该拦住现场的人离场。
 */
export async function missingItems(db: Db, visitId: number, stage: ChecklistStage, actor?: ChecklistActor): Promise<string[]> {
  const items = await one(db, 'select 1 from visit_checklists where visit_id = $1', [visitId])
    ? await many(db, "select title, stage, actor, required from visit_checklist_items where visit_id = $1 and status = 'pending' order by seq", [visitId])
    : await (async () => {
      const visit = await one(db, 'select ticket_id from visits where id = $1', [visitId]);
      return visit ? resolveVisitItems(db, visit.ticketId) : [];
    })();
  return items.filter((i) => i.required && i.stage === stage && (!actor || i.actor === actor)).map((i) => i.title);
}

const STAGE_LABEL: Record<ChecklistStage, string> = { before: '出发前', onsite: '现场', leave: '离场前' };
/** 到了这一步，哪些阶段的事该做了 */
const DUE: Record<string, ChecklistStage[]> = { planned: ['before'], in_progress: ['before', 'onsite', 'leave'], finished: ['onsite', 'leave'] };

/** 待办：清单里该由 TAM 或二线做、还没做的 */
export const checklistTodos: TodoSource = {
  async load(db, user, ticketId) {
    const visits = await many(db, `
      select v.id, v.ticket_id, v.status, v.scheduled_at, v.arrived_at, v.created_at, t.tam_id, tam.active tam_active, p.vendor, p.end_customer_id, s.country, s.id site_id, vc.visit_id is not null generated
      from tickets t join projects p on p.id = t.project_id join sites s on s.id = t.site_id left join users tam on tam.id = t.tam_id
        join lateral (select * from visits x where x.ticket_id = t.id and x.status <> 'cancelled' order by x.seq desc limit 1) v on true
        left join visit_checklists vc on vc.visit_id = v.id
      where $1::int is not null and ${visibleSql(user, '$1')} and ($2::int is null or t.id = $2) and t.closed_at is null and t.cancelled_at is null and v.engineer_id is not null`, [user.id, ticketId ?? null]);
    if (!visits.length) return [];
    const templates = visits.some((v) => !v.generated) ? await loadActiveTemplates(db) : [];
    const saved = new Map<number, Row[]>();
    for (const i of await many(db, "select visit_id, title, stage, actor, required from visit_checklist_items where visit_id = any($1::int[]) and status = 'pending' order by seq", [visits.filter((v) => v.generated).map((v) => v.id)])) {
      const list = saved.get(i.visitId); if (list) list.push(i); else saved.set(i.visitId, [i]);
    }
    const out: TodoItem[] = [];
    for (const v of visits) {
      const items: Pick<ResolvedItem, 'title' | 'stage' | 'actor' | 'required'>[] = v.generated ? (saved.get(v.id) ?? []) as any
        : templates.length ? mergeTemplates(templates, { vendor: v.vendor, endCustomerId: v.endCustomerId ?? null, country: v.country, siteId: v.siteId }).items : [];
      const left = items.filter((i) => i.required && i.actor === 'office' && DUE[v.status]?.includes(i.stage));
      if (!left.length) continue;
      out.push({
        key: `checklist:${v.id}`, kind: 'checklist', ticketId: v.ticketId, visitId: v.id, partId: null, action: 'field', pausable: v.status === 'planned',
        ...(v.tamId && v.tamActive ? { owners: [v.tamId] } : { owners: [], unowned: true }), role: 'tam',
        ownDeadline: v.status === 'planned' ? v.scheduledAt : null, since: v.arrivedAt ?? v.createdAt,
        text: `${STAGE_LABEL[left[0]!.stage]}清单还没做：${left.slice(0, 3).map((i) => i.title).join('、')}${left.length > 3 ? ` 等 ${left.length} 项` : ''}`,
      });
    }
    return out;
  },
};
