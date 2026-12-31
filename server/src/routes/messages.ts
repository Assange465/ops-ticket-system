import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { forbidden } from '../errors.ts';
import {
  createMessageLog,
  createTemplate,
  deleteTemplate,
  generateDailyMessages,
  generateTicketMessage,
  listMessageLogs,
  listTemplates,
  TEMPLATE_PURPOSES,
  updateTemplate,
} from '../messages.ts';
import { seesAllTickets } from '../permissions.ts';
import * as s from '../schemas.ts';

const withId = z.strictObject({ id: s.id });

const siteIdsSchema = z
  .array(s.id)
  .max(200)
  .transform((a) => [...new Set(a)].sort((x, y) => x - y));

const templateBodyField = z.string().min(1, '不能为空').max(5000, '最多 5000 个字');

const templateCreateSchema = z.strictObject({
  name: s.text(100),
  purpose: z.enum(TEMPLATE_PURPOSES),
  vendor: s.optText(100),
  endCustomerId: s.id.nullish(),
  country: s.optText(50),
  siteIds: siteIdsSchema.default([]),
  body: templateBodyField,
  includeSensitive: z.boolean().default(false),
  active: z.boolean().default(true),
});

const templatePatchSchema = z.strictObject({
  name: s.text(100),
  purpose: z.enum(TEMPLATE_PURPOSES),
  vendor: s.optText(100),
  endCustomerId: s.id.nullish(),
  country: s.optText(50),
  siteIds: siteIdsSchema,
  body: templateBodyField,
  includeSensitive: z.boolean(),
  active: z.boolean(),
  version: s.id,
}).partial();

const listTemplatesQuery = z.strictObject({
  purpose: z.enum(TEMPLATE_PURPOSES).optional(),
  vendor: z.string().trim().max(100).optional(),
  country: z.string().trim().max(50).optional(),
  active: z.enum(['all', '1', '0']).default('all'),
  q: z.string().trim().max(200).default(''),
});

const boolFlag = z.enum(['true', 'false', '1', '0']).optional();

const ticketMessageQuery = z.strictObject({
  templateId: s.id.optional(),
  visitId: s.id.optional(),
  includeSensitive: boolFlag,
});

const dailyMessageQuery = z.strictObject({
  day: s.day,
  templateId: s.id.optional(),
  includeSensitive: boolFlag,
});

const messageLogCreateSchema = z.strictObject({
  templateId: s.id.nullish(),
  templateName: s.text(100),
  target: s.text(200),
  visitId: s.id.nullish(),
});

export default async function messages(app: FastifyInstance) {
  app.get('/message-templates', async (req) => {
    const user = me(req);
    if (!seesAllTickets(user)) throw forbidden('一线工程师不能查看消息模板管理页');
    const q = s.parse(listTemplatesQuery, req.query);
    return listTemplates(q);
  });

  app.post('/message-templates', async (req, reply) => {
    const user = need(req, 'contacts');
    const body = s.parse(templateCreateSchema, req.body, { body: '正文', name: '模板名称' });
    const created = await createTemplate(user, body);
    reply.code(201);
    return created;
  });

  app.patch('/message-templates/:id', async (req) => {
    const user = need(req, 'contacts');
    const { id } = s.parse(withId, req.params);
    const body = s.parse(templatePatchSchema, req.body, { body: '正文', name: '模板名称' });
    return updateTemplate(user, id, body);
  });

  app.delete('/message-templates/:id', async (req) => {
    need(req, 'contacts');
    const { id } = s.parse(withId, req.params);
    return deleteTemplate(id);
  });

  app.get('/tickets/:id/messages', async (req) => {
    const user = me(req);
    const { id } = s.parse(withId, req.params);
    const q = s.parse(ticketMessageQuery, req.query);
    return generateTicketMessage(user, id, q);
  });

  app.get('/messages/daily', async (req) => {
    need(req, 'schedule');
    const q = s.parse(dailyMessageQuery, req.query);
    return generateDailyMessages(q.day, {
      templateId: q.templateId,
      includeSensitive: q.includeSensitive,
    });
  });

  app.get('/tickets/:id/message-logs', async (req) => {
    const user = me(req);
    const { id } = s.parse(withId, req.params);
    return listMessageLogs(user, id);
  });

  app.post('/tickets/:id/message-logs', async (req, reply) => {
    const user = me(req);
    const { id } = s.parse(withId, req.params);
    const body = s.parse(messageLogCreateSchema, req.body);
    const created = await createMessageLog(user, id, body);
    reply.code(201);
    return created;
  });
}
