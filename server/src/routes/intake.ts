import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { need } from '../auth.ts';
import { config } from '../config.ts';
import { many, pool } from '../db.ts';
import { parseEmail } from '../parse-email.ts';
import * as s from '../schemas.ts';
import { findBySr } from '../tickets.ts';

const parseBody = z.strictObject({
  text: z.string().max(100_000, '最多 100000 个字'),
});

interface SiteOption { id: number; code: string; name: string }

function matchSiteId(raw: string, sites: SiteOption[]): number | null {
  const target = raw.trim().toLowerCase();
  if (!target) return null;
  const exact = sites.filter((x) => x.name.toLowerCase() === target || x.code.toLowerCase() === target);
  if (exact.length === 1) return exact[0].id;
  if (exact.length > 1) return null;

  const partial = sites.filter(
    (x) =>
      x.name.toLowerCase().includes(target) ||
      target.includes(x.name.toLowerCase()) ||
      (x.code.length >= 2 && target.includes(x.code.toLowerCase())),
  );
  return partial.length === 1 ? partial[0].id : null;
}

export default async function intake(app: FastifyInstance) {
  app.post('/intake/parse', async (req) => {
    need(req, 'create');
    const { text } = s.parse(parseBody, req.body);
    const { fields, warnings } = parseEmail(text, config.timezone);

    const siteField = fields.find((f) => f.field === 'site');
    let siteId: number | null = null;
    if (siteField) {
      const sites = await many<SiteOption>(pool, 'select id, code, name from sites where active');
      siteId = matchSiteId(siteField.value, sites);
    }

    const srField = fields.find((f) => f.field === 'sr');
    let existing: { id: number; number: string; title: string; status: string } | null = null;
    if (srField) {
      const hit = await findBySr(pool, srField.value);
      if (hit) {
        existing = { id: hit.id, number: hit.number, title: hit.title, status: hit.status };
      }
    }

    return { fields, warnings, siteId, existing };
  });
}
