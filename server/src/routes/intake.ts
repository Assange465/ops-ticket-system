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

/** 只认完整的名称或代码。DC10 不能匹配到 DC1，匹配不准时宁可留空让人选。 */
function matchSiteId(raw: string, sites: SiteOption[]): number | null {
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
  const words = new Set([raw, ...raw.split(/[\s,，、;；/|()（）]+/)].map(norm).filter(Boolean));
  const hits = sites.filter((x) => words.has(norm(x.name)) || words.has(norm(x.code)));
  return hits.length === 1 ? hits[0].id : null;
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
    let existing: { id: number; number: string; summary: string; status: string } | null = null;
    if (srField) {
      const hit = await findBySr(pool, srField.value);
      if (hit) {
        existing = { id: hit.id, number: hit.number, summary: hit.summary, status: hit.status };
      }
    }

    return { fields, warnings, siteId, existing };
  });
}
