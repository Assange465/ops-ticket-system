import { many, one, tx, type Db, type Row } from '../db.ts';
import { badRequest } from '../errors.ts';
import { readTableBuffer, unescapeFormula, type RawCell } from '../exchange/csv.ts';
import type { User } from '../permissions.ts';
import { caseText, LEVELS } from './store.ts';

const MAX_ROWS = 5000;
type Kind = 'sop' | 'case';
interface Col { field: string; label: string; also?: string[]; max: number; required?: boolean; list?: boolean }
const LISTS: Col[] = [
  { field: 'vendors', label: '厂商', also: ['适用厂商'], max: 400, list: true },
  { field: 'models', label: '设备型号', also: ['型号', '适用型号'], max: 800, list: true },
  { field: 'faultTypes', label: '故障类型', max: 800, list: true },
];
const COLS: Record<Kind, Col[]> = {
  sop: [
    { field: 'title', label: '标题', also: ['名称', 'SOP 名称'], max: 200, required: true }, { field: 'kind', label: '类型', also: ['分类'], max: 50, required: true },
    { field: 'summary', label: '摘要', also: ['说明'], max: 1000 }, { field: 'body', label: '正文', also: ['内容'], max: 200_000 }, { field: 'url', label: '链接', also: ['网址'], max: 1000 }, ...LISTS,
  ],
  case: [
    { field: 'title', label: '标题', also: ['名称', '故障名称'], max: 200, required: true }, { field: 'symptom', label: '现象', also: ['故障现象'], max: 20_000, required: true },
    { field: 'cause', label: '原因', also: ['故障原因'], max: 20_000 }, { field: 'solution', label: '处理办法', also: ['解决方案', '处理方法'], max: 20_000 },
    { field: 'level', label: '等级', also: ['级别'], max: 20 }, { field: 'state', label: '状态', max: 20 }, ...LISTS,
  ],
};
export const headers = (kind: Kind) => COLS[kind].map((c) => c.label);
export const STATE = { open: '处理中', solved: '已解决' } as const;

const str = (v: RawCell) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : unescapeFormula(String(v)).replaceAll('\0', '')).trim();
const split = (s: string) => [...new Set(s.split(/[,，、;；\n]/).map((x) => x.trim()).filter(Boolean))];
const isUrl = (s: string) => { try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; } };
const keyOf = (kind: Kind, r: Row) => JSON.stringify([r.title, kind === 'sop' ? r.kind : r.symptom].map((x) => String(x).toLowerCase()));
const same = (a: unknown, b: unknown) => JSON.stringify(Array.isArray(a) ? a : a || null) === JSON.stringify(Array.isArray(b) ? b : b || null);

export interface KnowledgeImport {
  sheets: { name: string; rows: number }[]; sheet: string | null; unknownColumns: string[]; rows: number;
  created: number; updated: number; unchanged: number; kept: { row: number; title: string }[];
  errors: { row: number; column: string; value: string; message: string }[];
}

/**
 * 预览和写入用同一段。同名同类型的 SOP 内容变了就发布成新版本，旧版本还在；
 * 已有的案例可能在系统里改过，内容不同时不覆盖，列出来让人看。
 */
export async function importKnowledge(user: User, kind: Kind, buf: Buffer, o: { commit: boolean; sheet?: string; skipErrors?: boolean }): Promise<KnowledgeImport> {
  const table = await readTableBuffer(buf, o.sheet);
  const [head, ...rows] = table.rows;
  if (!head) throw badRequest('表格里没有内容');
  if (rows.length > MAX_ROWS) throw badRequest(`一次最多导入 ${MAX_ROWS} 行`);
  const at = new Map<string, number>();
  const unknownColumns: string[] = [];
  head.cells.forEach((cell, i) => {
    const h = str(cell).toLowerCase();
    const col = COLS[kind].find((c) => [c.label, ...(c.also ?? [])].some((x) => x.toLowerCase() === h));
    if (col && !at.has(col.field)) at.set(col.field, i); else if (h) unknownColumns.push(str(cell));
  });
  const missing = COLS[kind].filter((c) => c.required && !at.has(c.field));
  if (missing.length) throw badRequest(`表头缺少：${missing.map((c) => c.label).join('、')}`);

  const errors: KnowledgeImport['errors'] = [];
  const good: { row: number; v: Row }[] = [];
  const seen = new Map<string, number>();
  for (const r of rows) {
    const before = errors.length;
    const v: Row = {};
    for (const c of COLS[kind]) {
      if (!at.has(c.field)) continue;
      const raw = str(r.cells[at.get(c.field)!]);
      const bad = (message: string) => errors.push({ row: r.rowNumber, column: c.label, value: raw.slice(0, 60), message });
      if (c.required && !raw) bad('不能为空');
      if (raw.length > c.max) bad(`最多 ${c.max} 个字`);
      if (c.field === 'url' && raw && !isUrl(raw)) bad('只能填写 http 或 https 开头的网址');
      if (c.field === 'level' && raw && !(LEVELS as readonly string[]).includes(raw.toUpperCase())) bad('等级只能是 P1、P2、P3、P4');
      if (c.field === 'state' && raw && !(Object.values(STATE) as string[]).includes(raw)) bad('状态只能是处理中或已解决');
      const list = c.list ? split(raw) : [];
      if (list.length > 20 || list.some((x) => x.length > 40)) bad('最多 20 个，每个最多 40 个字');
      v[c.field] = c.list ? list : c.field === 'level' ? raw.toUpperCase() || null : c.field === 'state' ? (raw === STATE.solved ? 'solved' : 'open') : raw || null;
    }
    if (kind === 'sop' && !v.body && !v.url) errors.push({ row: r.rowNumber, column: '正文', value: '', message: '正文和链接至少填一样' });
    if (kind === 'case' && v.state === 'solved' && !v.solution) errors.push({ row: r.rowNumber, column: '处理办法', value: '', message: '已解决的要写处理办法' });
    const k = keyOf(kind, v);
    if (seen.has(k)) errors.push({ row: r.rowNumber, column: '标题', value: v.title ?? '', message: `和第 ${seen.get(k)} 行重复` });
    if (errors.length > before) continue;
    seen.set(k, r.rowNumber);
    good.push({ row: r.rowNumber, v });
  }
  const out: KnowledgeImport = { sheets: table.sheets, sheet: table.sheet, unknownColumns, rows: rows.length, created: 0, updated: 0, unchanged: 0, kept: [], errors };
  if (o.commit && errors.length && !o.skipErrors) throw badRequest(`有 ${errors.length} 处错误，没有写入。可以改好再导入，或者选择跳过错误行`);

  return tx(async (db) => {
    // 同一份文件连点两次时排队，第二次能看到第一次写入的内容
    await db.query(`select pg_advisory_xact_lock(hashtext('knowledge_import'))`);
    const old = new Map((await many(db, kind === 'sop'
      ? 'select s.id, s.title, s.kind, s.version, v.id vid, v.summary, v.body, v.url, v.vendors, v.models, v.fault_types from sops s join sop_versions v on v.sop_id = s.id and v.version = s.version where lower(s.title) = any($1) for update of s'
      : 'select * from fault_cases where lower(title) = any($1)', [good.map((g) => g.v.title.toLowerCase())])).map((r) => [keyOf(kind, r), r]));
    const fresh: Row[] = [];
    const changed: { old: Row; v: Row }[] = [];
    for (const g of good) {
      const hit = old.get(keyOf(kind, g.v));
      if (!hit) fresh.push(g.v);
      // 只比较表格里有的列，没有的列保持原样
      else if (Object.keys(g.v).filter((f) => !['title', 'kind', 'symptom'].includes(f)).every((f) => same(g.v[f], hit[f]))) out.unchanged++;
      else if (kind === 'sop') changed.push({ old: hit, v: g.v });
      else out.kept.push({ row: g.row, title: g.v.title });
    }
    out.created = fresh.length;
    out.updated = changed.length;
    if (!o.commit) return out;
    if (fresh.length) await (kind === 'sop' ? addSops : addCases)(db, user, fresh);
    for (const c of changed) await newVersion(db, user, c.old, c.v);
    return out;
  });
}

const LIST = `vendors text[], models text[], fault_types text[]`;
const wire = (r: Row) => ({ ...r, vendors: r.vendors ?? [], models: r.models ?? [], fault_types: r.faultTypes ?? [] });
const sopText = (r: Row, files: unknown[] = []) => [r.title, r.kind, r.summary, ...(r.models ?? []), r.body, ...files].filter(Boolean).join('\n');

/** 批量写入，5000 行也只有两条语句 */
async function addSops(db: Db, user: User, rows: Row[]): Promise<void> {
  await db.query(`
    with x as (select * from jsonb_to_recordset($1) as x(title text, kind text, summary text, body text, url text, search text, ${LIST})),
      s as (insert into sops (title, kind, search, created_by) select title, kind, search, $2 from x returning id, title, kind)
    insert into sop_versions (sop_id, version, summary, body, url, vendors, models, fault_types, note, created_by)
    select s.id, 1, x.summary, coalesce(x.body, ''), x.url, x.vendors, x.models, x.fault_types, '从表格导入', $2 from x join s using (title, kind)`,
  [JSON.stringify(rows.map((r) => ({ ...wire(r), search: sopText(r) }))), user.id]);
}
async function addCases(db: Db, user: User, rows: Row[]): Promise<void> {
  await db.query(`
    insert into fault_cases (title, symptom, cause, solution, level, state, vendors, models, fault_types, search, created_by, updated_by)
    select title, symptom, cause, solution, level, coalesce(state, 'open'), vendors, models, fault_types, search, $2, $2
    from jsonb_to_recordset($1) as x(title text, symptom text, cause text, solution text, level text, state text, search text, ${LIST})`,
  [JSON.stringify(rows.map((r) => ({ ...wire(r), search: caseText(r as any) }))), user.id]);
}
/** 表格里没有的列和原来的附件都带到新版本 */
async function newVersion(db: Db, user: User, old: Row, v: Row): Promise<void> {
  const n = { ...old, ...v };
  const ver = (await one(db, `
    insert into sop_versions (sop_id, version, summary, body, url, vendors, models, fault_types, note, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, '从表格导入', $9) returning id`,
  [old.id, old.version + 1, n.summary, n.body ?? '', n.url, n.vendors, n.models, n.faultTypes, user.id]))!;
  await db.query('insert into knowledge_links (file_id, sop_version_id, position) select file_id, $2, position from knowledge_links where sop_version_id = $1', [old.vid, ver.id]);
  const files = await many(db, 'select f.filename, f.content from knowledge_links l join knowledge_files f on f.id = l.file_id where l.sop_version_id = $1 order by l.position', [ver.id]);
  await db.query('update sops set version = $2, search = $3, active = true, updated_at = now() where id = $1',
    [old.id, old.version + 1, sopText(n, [...files.map((f) => f.filename), ...files.map((f) => f.content)])]);
}
