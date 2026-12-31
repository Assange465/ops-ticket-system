import { DateTime } from 'luxon';
import writeExcelFile from 'write-excel-file/node';
import { config } from '../config.ts';
import { many, tx, type Db, type Row } from '../db.ts';
import { badRequest } from '../errors.ts';
import { formatCsvRow, readTableBuffer, unescapeFormula, type RawCell } from '../exchange/csv.ts';
import { parseImportTime, type DateOrder } from '../exchange/time.ts';
import type { User } from '../permissions.ts';
import { visibleSql } from '../permissions.ts';
import { KEYS, PERSONAL, seal, SEALED, unseal, type Key } from './personal.ts';
import { checkActual, checkPlan, STATUS, STATUSES, type Status } from './rules.ts';

const MAX_ROWS = 5000;
const COLS = {
  site: ['机房', '机房名称', '机房编号'], name: ['姓名', '人员'], company: ['公司', '单位'], plannedIn: ['计划入室', '计划入室时间', '入室时间'], plannedOut: ['计划离开', '计划离开时间', '离开时间'],
  reason: ['事由', '入室事由'], project: ['项目', '项目名称'], ticket: ['工单号', '工单'], status: ['状态'], why: ['原因'], actualIn: ['实际入室'], actualOut: ['实际离开'], note: ['备注'],
  idNo: ['证件号码', '证件号', '身份证号', '身份证号码', '护照号', '护照号码'], visa: ['签证', '签证号', '签证信息'], phone: ['电话', '手机', '手机号', '联系电话'],
} as const;
type Field = keyof typeof COLS;
const TIMES = ['plannedIn', 'plannedOut', 'actualIn', 'actualOut'] as const;
const MAX: Partial<Record<Field, number>> = { name: 100, company: 100, reason: 500, why: 500, note: 1000, idNo: 50, visa: 100, phone: 40 };
const secret = (f: Field) => (KEYS as string[]).includes(f);

const str = (v: RawCell) => (v === null || v === undefined ? '' : unescapeFormula(String(v)).replaceAll('\0', '')).trim();
const low = (s: string) => s.trim().toLowerCase();
const ms = (d: unknown) => new Date(d as string).getTime();

export interface AccessImport {
  sheets: { name: string; rows: number }[]; sheet: string | null; unknownColumns: string[]; rows: number;
  requests: number; people: number; unchanged: number; outside: number;
  errors: { row: number; column: string; value: string; message: string }[]; warnings: { row: number; message: string }[];
}
interface Line { row: number; siteId: number; projectId: number | null; ticketId: number | null; reason: string; note: string | null; plannedIn: Date; plannedOut: Date; userId: number | null; name: string; company: string | null; status: Status; why: string | null; actualIn: Date | null; actualOut: Date | null; idNo: string | null; visa: string | null; phone: string | null }

/** 机房、项目、时间和事由都相同的几行是同一张申请 */
const groupKey = (x: Row) => JSON.stringify([x.siteId, x.projectId, x.ticketId, ms(x.plannedIn), ms(x.plannedOut), low(x.reason), x.note ?? '']);
const personKey = (x: Row) => JSON.stringify(x.userId ? [x.siteId, ms(x.plannedIn), ms(x.plannedOut), x.userId] : [x.siteId, ms(x.plannedIn), ms(x.plannedOut), low(x.name), low(x.company ?? '')]);

export async function importAccess(user: User, buf: Buffer, o: { commit: boolean; sheet?: string; order?: DateOrder; skipErrors?: boolean }): Promise<AccessImport> {
  const table = await readTableBuffer(buf, o.sheet);
  const [head, ...rows] = table.rows;
  if (!head) throw badRequest('表格里没有内容');
  if (rows.length > MAX_ROWS) throw badRequest(`一次最多导入 ${MAX_ROWS} 行`);
  const at = new Map<Field, number>();
  const unknownColumns: string[] = [];
  head.cells.forEach((cell, i) => {
    const h = str(cell).replace(/[（(].*$/, '').trim();
    const f = (Object.keys(COLS) as Field[]).find((k) => (COLS[k] as readonly string[]).includes(h));
    if (f && !at.has(f)) at.set(f, i); else if (h) unknownColumns.push(str(cell));
  });
  const missing = (['site', 'name', 'plannedIn', 'plannedOut'] as const).filter((f) => !at.has(f));
  if (missing.length) throw badRequest(`表头缺少：${missing.map((f) => COLS[f][0]).join('、')}`);

  return tx(async (db) => {
    // 同一份名单连点两次时排队，第二次能看到第一次写入的内容
    await db.query(`select pg_advisory_xact_lock(hashtext('access_import'))`);
    const find = <T extends Row>(list: T[], ...keys: (keyof T)[]) => { const m = new Map<string, T[]>(); for (const x of list) for (const k of new Set(keys.map((y) => low(String(x[y] ?? ''))).filter(Boolean))) m.set(k, [...(m.get(k) ?? []), x]); return m; };
    const sites = find(await many(db, 'select id, code, name, timezone from sites'), 'code', 'name');
    const projects = find(await many(db, 'select id, code, name from projects'), 'code', 'name');
    const users = find(await many(db, 'select id, name from users where active'), 'name');
    const numbers = at.has('ticket') ? rows.map((r) => str(r.cells[at.get('ticket')!]).toUpperCase()).filter(Boolean) : [];
    const tickets = find(await many(db, `select t.id, t.number from tickets t where t.number = any($1) and $2::int is not null and ${visibleSql(user, '$2')}`, [numbers, user.id]), 'number');

    const errors: AccessImport['errors'] = [];
    const warnings: AccessImport['warnings'] = [];
    const good: Line[] = [];
    const seen = new Map<string, number>();
    for (const r of rows) {
      const cell = (f: Field) => (at.has(f) ? r.cells[at.get(f)!] : null);
      const before = errors.length;
      const bad = (f: Field, message: string) => errors.push({ row: r.rowNumber, column: COLS[f][0], value: secret(f) ? '' : str(cell(f)).slice(0, 60), message });
      /** 要准确对上一个，不猜 */
      const pick = (f: Field, m: Map<string, Row[]>, what: string): Row | null => {
        const s = str(cell(f)); if (!s) return null;
        const hit = m.get(low(s));
        if (hit?.length === 1) return hit[0]!;
        bad(f, hit ? `有 ${hit.length} 个${what}都叫这个，请改用编号` : `没有这个${what}，请核对名称或编号`);
        return null;
      };
      const site = pick('site', sites, '机房');
      const zone = site?.timezone || config.timezone;
      const t = Object.fromEntries(TIMES.map((f) => { const x = parseImportTime(cell(f), zone, o.order); if (!x.ok) bad(f, x.message); return [f, x.ok ? x.value : undefined]; })) as Record<(typeof TIMES)[number], Date | null | undefined>;
      for (const [f, max] of Object.entries(MAX) as [Field, number][]) if (str(cell(f)).length > max) bad(f, `最多 ${max} 个字`);
      // 超过 15 位的数字，Excel 会把后面几位变成 0，号码已经不对了
      for (const f of KEYS) if ((typeof cell(f) === 'number' && Math.abs(cell(f) as number) >= 1e15) || /^\d(\.\d+)?E\+?\d+$/i.test(str(cell(f)))) bad(f, '号码太长，被表格存成了数字，后几位已经丢了。请把这一列改成文本后重新填写');
      const name = str(cell('name')).replace(/\s+/g, ' ');
      const label = str(cell('status')) || STATUS.todo;
      const status = STATUSES.find((k) => STATUS[k] === label);
      if (!status) bad('status', `状态只能是${STATUSES.map((k) => STATUS[k]).join('、')}`);
      const same = users.get(low(name)) ?? [];
      if (same.length > 1) warnings.push({ row: r.rowNumber, message: `有 ${same.length} 个账号都叫 ${name}，按外部人员登记` });
      const x = {
        row: r.rowNumber, siteId: site?.id, projectId: pick('project', projects, '项目')?.id ?? null, ticketId: pick('ticket', tickets, '工单')?.id ?? null, reason: str(cell('reason')) || '设备维修', note: str(cell('note')) || null,
        plannedIn: t.plannedIn, plannedOut: t.plannedOut, userId: same.length === 1 ? same[0]!.id : null, name: same.length === 1 ? same[0]!.name : name, company: str(cell('company')) || null,
        status, why: str(cell('why')) || null, actualIn: t.actualIn ?? null, actualOut: t.actualOut ?? null, idNo: str(cell('idNo')) || null, visa: str(cell('visa')) || null, phone: str(cell('phone')) || null,
      };
      // 和手动填写用同一套检查。上面已经说过原因的那一列不再重复说
      const said = new Set(errors.slice(before).map((e) => e.column));
      for (const i of checkPlan({ ...x, people: name ? [x] : [] })) if (!said.has(i.field)) errors.push({ row: r.rowNumber, column: i.field, value: '', message: i.message });
      const actual = status && checkActual({ status, reason: x.why, actualIn: x.actualIn, actualOut: x.actualOut });
      if (actual && !said.has(actual.field)) errors.push({ row: r.rowNumber, column: actual.field, value: '', message: actual.message });
      if (errors.length > before) continue;
      const k = personKey(x);
      if (seen.has(k)) { errors.push({ row: r.rowNumber, column: '姓名', value: name, message: `和第 ${seen.get(k)} 行重复` }); continue; }
      seen.set(k, r.rowNumber);
      good.push(x as Line);
    }
    if (o.commit && errors.length && !o.skipErrors) throw badRequest(`有 ${errors.length} 处错误，没有写入。可以改好再导入，或者选择跳过错误行`);

    const old = await many(db, `
      select r.id, r.site_id, r.project_id, r.ticket_id, r.planned_in, r.planned_out, r.reason, r.note, a.user_id, a.name, a.company, a.id_sealed, a.visa_sealed, a.phone_sealed from access_requests r join access_people a on a.request_id = r.id
      where r.site_id = any($1) and r.planned_in = any($2::timestamptz[])`, [[...new Set(good.map((g) => g.siteId))], [...new Set(good.map((g) => g.plannedIn.toISOString()))]]);
    const have = new Map(old.map((x) => [personKey(x), x]));
    // 已经登记过的人不会被表格改掉，证件不一样时说一声
    for (const g of good) { const was = have.get(personKey(g)); if (was && KEYS.some((k) => g[k] && g[k] !== unseal(k, was[SEALED[k]]))) warnings.push({ row: g.row, message: `${g.name}以前已经登记过，表格里的证件、签证或电话没有写入，请在那张申请里修改` }); }
    const requestOf = new Map(old.map((r) => [groupKey(r), r.id as number]));
    const fresh = good.filter((g) => !have.has(personKey(g)));
    const groups = new Map<string, Line[]>();
    for (const g of fresh) { const k = groupKey(g); const l = groups.get(k); if (l) l.push(g); else groups.set(k, [g]); }
    const added = [...groups].filter(([k]) => !requestOf.has(k));
    const out: AccessImport = { sheets: table.sheets, sheet: table.sheet, unknownColumns, rows: rows.length, requests: added.length, people: fresh.length, unchanged: good.length - fresh.length, outside: fresh.filter((g) => !g.userId).length, errors, warnings };
    if (o.commit && fresh.length) await write(db, user, groups, requestOf);
    return out;
  });
}

/** 批量写入。同一张申请已经有了，就把新的人加进去 */
async function write(db: Db, user: User, groups: Map<string, Line[]>, requestOf: Map<string, number>): Promise<void> {
  const fresh = [...groups].filter(([k]) => !requestOf.has(k)).map(([, l]) => l);
  // 先按顺序取好编号，再写入，编号和内容就不会对错
  const ids = await many<{ id: number }>(db, `select nextval(pg_get_serial_sequence('access_requests', 'id'))::int id from generate_series(1, $1::int)`, [fresh.length]);
  await db.query(`
    insert into access_requests (id, site_id, project_id, ticket_id, reason, note, planned_in, planned_out, created_by) overriding system value
    select id, "siteId", "projectId", "ticketId", reason, note, "plannedIn", "plannedOut", $2
    from jsonb_to_recordset($1) as x(id int, "siteId" int, "projectId" int, "ticketId" int, reason text, note text, "plannedIn" timestamptz, "plannedOut" timestamptz)`,
  [JSON.stringify(fresh.map(([x], i) => ({ ...x, id: ids[i]!.id, idNo: undefined, visa: undefined, phone: undefined }))), user.id]);
  fresh.forEach(([x], i) => requestOf.set(groupKey(x!), ids[i]!.id));
  const people = [...groups].flatMap(([k, l]) => l.map((x, i) => ({ ...x, requestId: requestOf.get(k)!, position: 1000 + i, ...Object.fromEntries(KEYS.map((k: Key) => [k, seal(k, x[k])])) })));
  await db.query(`
    insert into access_people (request_id, position, user_id, name, company, status, reason, actual_in, actual_out, id_sealed, visa_sealed, phone_sealed)
    select "requestId", position, "userId", name, company, status, why, "actualIn", "actualOut", "idNo", visa, phone
    from jsonb_to_recordset($1) as x("requestId" int, position int, "userId" int, name text, company text, status text, why text, "actualIn" timestamptz, "actualOut" timestamptz, "idNo" text, visa text, phone text)`, [JSON.stringify(people)]);
  await db.query(`insert into access_log (request_id, user_id, action, changes) select x.id, $2, '从表格导入', x.changes from jsonb_to_recordset($1) as x(id int, changes jsonb)`,
    [JSON.stringify([...groups].map(([k, l]) => ({ id: requestOf.get(k)!, changes: [{ field: '增加人员', from: null, to: l.map((x) => x.name).join('、') }] }))), user.id]);
  await db.query('update access_requests set version = version + 1, updated_at = now() where id = any($1)', [[...groups.keys()].map((k) => requestOf.get(k)!).filter((id) => !ids.some((x) => x.id === id))]);
}

/** 导出的列和导入一样，时间是机房当地的 */
const LABELS = ['机房', '姓名', '公司', '计划入室（机房时间）', '计划离开（机房时间）', '事由', '项目', '工单号', '状态', '原因', '实际入室（机房时间）', '实际离开（机房时间）', '备注'];
const lines = (rows: Row[]): { id: number; cells: (string | null)[] }[] => {
  const time = (v: string | Date | null, zone: string) => (v ? DateTime.fromJSDate(new Date(v), { zone: zone || config.timezone }).toFormat('yyyy-MM-dd HH:mm') : '');
  return rows.flatMap((r) => r.people.map((p: Row) => ({ id: p.id, cells: [
    r.siteName, p.name, p.company, time(r.plannedIn, r.timezone), time(r.plannedOut, r.timezone), r.reason, r.projectName, r.ticketNumber, STATUS[p.status as Status], p.reason, time(p.actualIn, r.timezone), time(p.actualOut, r.timezone), r.note] })));
};
export const accessCsv = (rows: Row[]): string => '\ufeff' + formatCsvRow(LABELS) + lines(rows).map((l) => formatCsvRow(l.cells)).join('');

/** 含证件的用 Excel，全部存成文字。CSV 打开时会把长号码变成科学计数法 */
export function accessWorkbook(rows: Row[], shown: Map<number, Record<Key, string | null>>): Promise<Buffer> {
  const text = (value: string | null) => (value ? { value, type: String } : null);
  return writeExcelFile([{ sheet: '入室登记', stickyRowsCount: 1, columns: [...LABELS, ...KEYS].map(() => ({ width: 20 })), data: [
    [...LABELS, ...KEYS.map((k) => PERSONAL[k])].map((value) => ({ value, type: String, fontWeight: 'bold' as const })),
    ...lines(rows).map((l) => [...l.cells, ...KEYS.map((k) => shown.get(l.id)?.[k] ?? null)].map(text)),
  ] }]).toBuffer();
}
