import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import * as cl from '../checklists.ts';
import * as s from '../schemas.ts';

const stageEnum = z.enum(['before', 'onsite', 'leave']);
const actorEnum = z.enum(['office', 'field']);
const statusEnum = z.enum(['pending', 'done', 'na']);

const templateItemSchema = z.strictObject({
  title: s.text(200),
  note: s.optText(500),
  stage: stageEnum,
  actor: actorEnum,
  required: z.boolean().default(true),
  needPhoto: z.boolean().default(false),
  needResult: z.boolean().default(false),
  blocking: z.boolean().default(false),
});

const siteIdsSchema = z.array(s.id).max(200).transform((arr) => [...new Set(arr)]);

const templateCreateSchema = z.strictObject({
  name: s.text(100),
  vendor: s.optText(50),
  endCustomerId: s.id.nullish(),
  country: s.optText(50),
  siteIds: siteIdsSchema.default([]),
  active: z.boolean().default(true),
  items: z.array(templateItemSchema).min(1, '至少填写一项检查内容').max(40, '最多 40 项检查内容'),
});

const templateUpdateSchema = z.strictObject({
  version: s.id,
  name: s.text(100).optional(),
  vendor: s.optText(50),
  endCustomerId: s.id.nullish(),
  country: s.optText(50),
  siteIds: siteIdsSchema.optional(),
  active: z.boolean().optional(),
  items: z.array(templateItemSchema).min(1, '至少填写一项检查内容').max(40, '最多 40 项检查内容').optional(),
});

const templateCopySchema = z.strictObject({
  name: s.text(100).optional(),
});

const templateDraftSchema = z.strictObject({
  id: s.id.nullish(),
  name: s.text(100).default('未命名模板'),
  vendor: s.optText(50),
  endCustomerId: s.id.nullish(),
  country: s.optText(50),
  siteIds: siteIdsSchema.default([]),
  active: z.boolean().default(true),
  items: z.array(templateItemSchema).min(1, '至少填写一项检查内容').max(40, '最多 40 项检查内容'),
});

const templatePreviewSchema = z.strictObject({
  ticketId: s.id,
  draft: templateDraftSchema.optional(),
});

const checklistCheckSchema = z.strictObject({
  itemId: s.id.optional(),
  itemKey: z.string().trim().min(1).max(120).optional(),
  status: statusEnum,
  resultText: s.optText(2000),
  naReason: s.optText(500),
  attachmentIds: z.array(s.id).max(20).transform((arr) => [...new Set(arr)]).optional(),
}).refine((v) => v.itemId !== undefined || v.itemKey !== undefined, { message: '必须指定检查项' });

const idParam = z.strictObject({ id: s.id });
const visitParams = z.strictObject({ id: s.id, visitId: s.id });
const visitQuery = z.strictObject({ stage: stageEnum.optional() });

export default async function checklists(app: FastifyInstance) {
  // ---------- 模板维护（仅管理员） ----------
  app.get('/checklist-templates', async (req) => {
    need(req, 'manage');
    return { rows: await cl.listTemplates() };
  });

  app.post('/checklist-templates', async (req, reply) => {
    const user = need(req, 'manage');
    const body = s.parse(templateCreateSchema, req.body);
    const created = await cl.createTemplate(user, {
      name: body.name,
      vendor: body.vendor ?? null,
      endCustomerId: body.endCustomerId ?? null,
      country: body.country ?? null,
      siteIds: body.siteIds,
      active: body.active,
      items: body.items,
    });
    reply.code(201);
    return created;
  });

  app.patch('/checklist-templates/:id', async (req) => {
    const user = need(req, 'manage');
    const { id } = s.parse(idParam, req.params);
    const body = s.parse(templateUpdateSchema, req.body);
    const patch: Partial<Omit<cl.TemplateDraft, 'id'>> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.vendor !== undefined) patch.vendor = body.vendor;
    if (body.endCustomerId !== undefined) patch.endCustomerId = body.endCustomerId;
    if (body.country !== undefined) patch.country = body.country;
    if (body.siteIds !== undefined) patch.siteIds = body.siteIds;
    if (body.active !== undefined) patch.active = body.active;
    if (body.items !== undefined) patch.items = body.items;
    return cl.updateTemplate(user, id, body.version, patch);
  });

  app.delete('/checklist-templates/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(idParam, req.params);
    await cl.deleteTemplate(id);
    return { ok: true };
  });

  app.post('/checklist-templates/:id/copy', async (req, reply) => {
    const user = need(req, 'manage');
    const { id } = s.parse(idParam, req.params);
    const body = s.parse(templateCopySchema, req.body ?? {});
    const copied = await cl.copyTemplate(user, id, body.name);
    reply.code(201);
    return copied;
  });

  app.post('/checklist-templates/preview', async (req) => {
    need(req, 'manage');
    const body = s.parse(templatePreviewSchema, req.body);
    return cl.previewTemplateForTicket(
      body.ticketId,
      body.draft
        ? {
            id: body.draft.id ?? null,
            name: body.draft.name,
            vendor: body.draft.vendor ?? null,
            endCustomerId: body.draft.endCustomerId ?? null,
            country: body.draft.country ?? null,
            siteIds: body.draft.siteIds,
            active: body.draft.active,
            items: body.draft.items,
          }
        : undefined,
    );
  });

  // ---------- 一次上门的清单 ----------
  app.get('/tickets/:id/visits/:visitId/checklist', async (req) => {
    const user = me(req);
    const { id, visitId } = s.parse(visitParams, req.params);
    const { stage } = s.parse(visitQuery, req.query ?? {});
    return cl.getVisitChecklist(user, id, visitId, stage);
  });

  app.post('/tickets/:id/visits/:visitId/checklist/check', async (req) => {
    const user = me(req);
    const { id, visitId } = s.parse(visitParams, req.params);
    const body = s.parse(checklistCheckSchema, req.body);
    return cl.checkVisitItem(user, id, visitId, {
      itemId: body.itemId,
      itemKey: body.itemKey,
      status: body.status,
      resultText: body.resultText ?? null,
      naReason: body.naReason ?? null,
      attachmentIds: body.attachmentIds,
    });
  });

  app.post('/tickets/:id/visits/:visitId/checklist/regenerate', async (req) => {
    const user = me(req);
    const { id, visitId } = s.parse(visitParams, req.params);
    s.parse(z.strictObject({}), req.body ?? {});
    return cl.regenerateVisitChecklist(user, id, visitId);
  });
}
