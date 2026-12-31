import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import {
  CONTACT_CHANNELS,
  CONTACT_DUTIES,
  createContact,
  deleteContact,
  getContactOptions,
  getTicketContacts,
  importContacts,
  listContacts,
  updateContact,
} from '../contacts.ts';
import { badRequest, forbidden } from '../errors.ts';
import { seesAllTickets } from '../permissions.ts';
import * as s from '../schemas.ts';

const withId = z.strictObject({ id: s.id });

const siteIdsSchema = z
  .array(s.id)
  .max(200)
  .transform((a) => [...new Set(a)].sort((x, y) => x - y));

const contactBase = {
  duty: z.enum(CONTACT_DUTIES),
  name: s.text(100),
  userId: s.id.nullish(),
  company: s.optText(100),
  channel: z.enum(CONTACT_CHANNELS),
  contactValue: s.text(300),
  groupUrl: s.httpUrl,
  note: s.optText(1000),
  vendor: s.optText(100),
  endCustomerId: s.id.nullish(),
  country: s.optText(50),
  siteIds: siteIdsSchema.default([]),
  sortOrder: z.number().int().min(-10000).max(10000).default(0),
  active: z.boolean().default(true),
};

const contactCreateSchema = z.strictObject(contactBase);
const contactPatchSchema = z.strictObject({
  duty: contactBase.duty,
  name: contactBase.name,
  userId: contactBase.userId,
  company: contactBase.company,
  channel: contactBase.channel,
  contactValue: contactBase.contactValue,
  groupUrl: contactBase.groupUrl,
  note: contactBase.note,
  vendor: contactBase.vendor,
  endCustomerId: contactBase.endCustomerId,
  country: contactBase.country,
  siteIds: siteIdsSchema,
  sortOrder: z.number().int().min(-10000).max(10000),
  active: z.boolean(),
}).partial();

const listContactsQuery = z.strictObject({
  country: z.string().trim().max(50).optional(),
  vendor: z.string().trim().max(100).optional(),
  duty: z.enum(CONTACT_DUTIES).optional(),
  active: z.enum(['all', '1', '0']).default('all'),
  q: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  size: z.coerce.number().int().min(1).max(200).default(50),
});

const importQuery = z.strictObject({
  sheet: z.string().trim().min(1).max(200).optional(),
  skipErrors: z.literal('1').optional(),
});

async function readUploadMultipart(req: FastifyRequest): Promise<{ buf: Buffer; sheet?: string }> {
  let buf: Buffer | null = null;
  let sheet: string | undefined;

  for await (const part of req.parts()) {
    if (part.type === 'field') {
      if (part.fieldname === 'sheet') {
        const val = String(part.value).trim();
        if (val) sheet = val;
      } else {
        throw badRequest(`不支持的字段：${part.fieldname}`);
      }
    } else if (part.type === 'file') {
      if (part.fieldname !== 'file') {
        part.file.resume();
        throw badRequest('请上传名为 file 的 .xlsx 或 CSV 文件');
      }
      buf = await part.toBuffer();
    }
  }

  if (!buf) throw badRequest('请上传名为 file 的 .xlsx 或 CSV 文件');
  return { buf, sheet };
}

export default async function contacts(app: FastifyInstance) {
  app.get('/contacts/options', async (req) => {
    const user = me(req);
    if (!seesAllTickets(user)) throw forbidden('一线工程师不能查看整张负责人表');
    return getContactOptions();
  });

  app.get('/contacts', async (req) => {
    const user = me(req);
    if (!seesAllTickets(user)) throw forbidden('一线工程师不能查看整张负责人表');
    const q = s.parse(listContactsQuery, req.query);
    return listContacts(q);
  });

  app.post('/contacts', async (req, reply) => {
    const user = need(req, 'contacts');
    const body = s.parse(contactCreateSchema, req.body, { name: '姓名' });
    const created = await createContact(user, body);
    reply.code(201);
    return created;
  });

  app.patch('/contacts/:id', async (req) => {
    const user = need(req, 'contacts');
    const { id } = s.parse(withId, req.params);
    const body = s.parse(contactPatchSchema, req.body, { name: '姓名' });
    return updateContact(user, id, body);
  });

  app.delete('/contacts/:id', async (req) => {
    need(req, 'contacts');
    const { id } = s.parse(withId, req.params);
    return deleteContact(id);
  });

  app.get('/tickets/:id/contacts', async (req) => {
    const user = me(req);
    const { id } = s.parse(withId, req.params);
    return getTicketContacts(user, id);
  });

  app.post('/contacts/import/preview', async (req) => {
    const user = need(req, 'contacts');
    const q = s.parse(importQuery, req.query);
    const { buf, sheet } = await readUploadMultipart(req);
    return importContacts(user, buf, { mode: 'preview', sheet: sheet ?? q.sheet });
  });

  app.post('/contacts/import/commit', async (req) => {
    const user = need(req, 'contacts');
    const q = s.parse(importQuery, req.query);
    const { buf, sheet } = await readUploadMultipart(req);
    return importContacts(user, buf, {
      mode: 'commit',
      sheet: sheet ?? q.sheet,
      skipErrors: q.skipErrors === '1',
    });
  });
}
