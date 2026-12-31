import { insert, many, one, pool, tx, update, type Db, type Row } from './db.ts';
import { badRequest, notFound } from './errors.ts';
import { readTableBuffer, unescapeFormula, type RawCell, type TableReadResult } from './exchange/csv.ts';
import { visibleSql, type User } from './permissions.ts';
import * as s from './schemas.ts';

export const CONTACT_DUTIES = [
  '片区负责人',
  '备件负责人',
  '厂商接口人',
  '服务台',
  '驻场',
  '合作商',
  '其他',
] as const;
export type ContactDuty = (typeof CONTACT_DUTIES)[number];

export const CONTACT_CHANNELS = [
  '微信',
  '钉钉',
  '飞书',
  'WhatsApp',
  '邮件',
  '电话',
  '其他',
] as const;
export type ContactChannel = (typeof CONTACT_CHANNELS)[number];

export interface ScopeTarget {
  vendor: string | null;
  endCustomerId: number | null;
  country: string | null;
  siteId: number | null;
}

export interface ScopeSpec {
  id: number;
  vendor?: string | null;
  endCustomerId?: number | null;
  country?: string | null;
  siteIds?: number[] | null;
  sortOrder?: number | null;
}

export const normText = (v: string | null | undefined): string => (v ?? '').trim().toLowerCase();

export function matchesScope(spec: ScopeSpec, target: ScopeTarget): boolean {
  const specVendor = normText(spec.vendor);
  if (specVendor && specVendor !== normText(target.vendor)) return false;

  if (spec.endCustomerId != null && spec.endCustomerId !== target.endCustomerId) return false;

  const specCountry = normText(spec.country);
  if (specCountry && specCountry !== normText(target.country)) return false;

  const siteIds = spec.siteIds ?? [];
  if (siteIds.length > 0 && (target.siteId == null || !siteIds.includes(target.siteId))) return false;

  return true;
}

function scopeDims(spec: ScopeSpec): { dims: number; hasSite: number; siteCount: number } {
  let dims = 0;
  if (normText(spec.vendor)) dims++;
  if (spec.endCustomerId != null) dims++;
  if (normText(spec.country)) dims++;
  const siteIds = spec.siteIds ?? [];
  const hasSite = siteIds.length > 0 ? 1 : 0;
  if (hasSite) dims++;
  return { dims, hasSite, siteCount: siteIds.length };
}

/** 窄度排序：先按指定维度数降序；同维度数时有机房范围的更窄，机房越少越窄；再按 sortOrder 升序、id 升序 */
export function compareSpecificity(a: ScopeSpec, b: ScopeSpec): number {
  const sa = scopeDims(a);
  const sb = scopeDims(b);
  if (sb.dims !== sa.dims) return sb.dims - sa.dims;
  if (sb.hasSite !== sa.hasSite) return sb.hasSite - sa.hasSite;
  if (sa.hasSite && sb.hasSite && sa.siteCount !== sb.siteCount) return sa.siteCount - sb.siteCount;
  const ordDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  if (ordDiff !== 0) return ordDiff;
  return a.id - b.id;
}

export async function validateScopeRefs(
  db: Db,
  refs: { endCustomerId?: number | null; siteIds?: number[]; userId?: number | null },
): Promise<void> {
  if (refs.endCustomerId != null) {
    const c = await one(db, 'select id from end_customers where id = $1', [refs.endCustomerId]);
    if (!c) throw badRequest('选择的最终客户不存在');
  }
  if (refs.userId != null) {
    const u = await one(db, 'select id from users where id = $1', [refs.userId]);
    if (!u) throw badRequest('选择的关联系统账号不存在');
  }
  if (refs.siteIds && refs.siteIds.length > 0) {
    const found = await many<{ id: number }>(db, 'select id from sites where id = any($1::int[])', [refs.siteIds]);
    if (found.length !== refs.siteIds.length) throw badRequest('选择的机房不存在');
  }
}

export async function loadSitesMap(db: Db, siteIdsList: (number[] | null | undefined)[]): Promise<Map<number, { id: number; code: string; name: string; country: string }>> {
  const all = new Set<number>();
  for (const list of siteIdsList) {
    for (const id of list ?? []) all.add(id);
  }
  const map = new Map<number, { id: number; code: string; name: string; country: string }>();
  if (!all.size) return map;
  const rows = await many<{ id: number; code: string; name: string; country: string }>(
    db,
    'select id, code, name, country from sites where id = any($1::int[]) order by code, id',
    [[...all]],
  );
  for (const r of rows) map.set(r.id, r);
  return map;
}

function formatContactRow(r: Row, siteMap: Map<number, { id: number; code: string; name: string; country: string }>) {
  const siteIds: number[] = Array.isArray(r.siteIds) ? r.siteIds : [];
  const sites = siteIds.map((id) => siteMap.get(id)).filter((x): x is NonNullable<typeof x> => !!x);
  return {
    id: r.id,
    duty: r.duty,
    name: r.name,
    userId: r.userId ?? null,
    userName: r.userName ?? null,
    userUsername: r.userUsername ?? null,
    userActive: r.userId != null ? Boolean(r.userActive) : null,
    accountDisabled: r.userId != null && r.userActive === false,
    company: r.company ?? null,
    channel: r.channel,
    contactValue: r.contactValue,
    groupUrl: r.groupUrl ?? null,
    note: r.note ?? null,
    vendor: r.vendor ?? null,
    endCustomerId: r.endCustomerId ?? null,
    endCustomerName: r.endCustomerName ?? null,
    country: r.country ?? null,
    siteIds,
    sites,
    sortOrder: r.sortOrder ?? 0,
    active: Boolean(r.active),
    createdBy: r.createdBy ?? null,
    updatedBy: r.updatedBy ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

const CONTACT_SELECT = `
  select c.*,
         u.name as user_name,
         u.username as user_username,
         u.active as user_active,
         ec.name as end_customer_name
  from contacts c
  left join users u on u.id = c.user_id
  left join end_customers ec on ec.id = c.end_customer_id
`;

export async function getContactById(db: Db, id: number) {
  const row = await one(db, `${CONTACT_SELECT} where c.id = $1`, [id]);
  if (!row) return null;
  const siteMap = await loadSitesMap(db, [row.siteIds]);
  return formatContactRow(row, siteMap);
}

export async function listContacts(filters: {
  country?: string;
  vendor?: string;
  duty?: string;
  active?: 'all' | '1' | '0';
  q?: string;
  page: number;
  size: number;
}) {
  const args: unknown[] = [];
  const p = (v: unknown) => `$${args.push(v)}`;
  const where: string[] = ['true'];

  if (filters.country) {
    where.push(`lower(trim(c.country)) = lower(trim(${p(filters.country)}))`);
  }
  if (filters.vendor) {
    where.push(`lower(trim(c.vendor)) = lower(trim(${p(filters.vendor)}))`);
  }
  if (filters.duty) {
    where.push(`c.duty = ${p(filters.duty)}`);
  }
  if (filters.active === '1') {
    where.push('c.active = true');
  } else if (filters.active === '0') {
    where.push('c.active = false');
  }
  if (filters.q) {
    const like = p('%' + filters.q.replace(/[\\%_]/g, '\\$&') + '%');
    where.push(`(c.name ilike ${like} or c.contact_value ilike ${like} or c.company ilike ${like} or u.name ilike ${like})`);
  }

  const whereSql = where.join(' and ');
  const totalRow = await one<{ n: number }>(
    pool,
    `select count(*)::int n from contacts c left join users u on u.id = c.user_id where ${whereSql}`,
    args,
  );
  const total = totalRow!.n;
  const offset = (filters.page - 1) * filters.size;
  const rows = await many(
    pool,
    `${CONTACT_SELECT} where ${whereSql} order by c.active desc, c.duty, c.sort_order asc, c.id asc limit ${filters.size} offset ${offset}`,
    args,
  );
  const siteMap = await loadSitesMap(pool, rows.map((r) => r.siteIds));
  return {
    total,
    page: filters.page,
    size: filters.size,
    rows: rows.map((r) => formatContactRow(r, siteMap)),
  };
}

export async function getContactOptions() {
  const [users, sites, endCustomers, projectVendors, contactVendors, contactCountries] = await Promise.all([
    many<{ id: number; username: string; name: string; active: boolean }>(
      pool,
      'select id, username, name, active from users order by active desc, name, id',
    ),
    many<{ id: number; code: string; name: string; country: string; active: boolean }>(
      pool,
      'select id, code, name, country, active from sites order by active desc, country, name, id',
    ),
    many<{ id: number; name: string; active: boolean }>(
      pool,
      'select id, name, active from end_customers order by active desc, name, id',
    ),
    many<{ vendor: string }>(pool, "select distinct trim(vendor) vendor from projects where trim(vendor) <> ''"),
    many<{ vendor: string }>(pool, "select distinct trim(vendor) vendor from contacts where vendor is not null and trim(vendor) <> ''"),
    many<{ country: string }>(pool, "select distinct trim(country) country from contacts where country is not null and trim(country) <> ''"),
  ]);

  const vendorMap = new Map<string, string>();
  for (const r of [...projectVendors, ...contactVendors]) {
    const key = normText(r.vendor);
    if (key && !vendorMap.has(key)) vendorMap.set(key, r.vendor);
  }
  const countryMap = new Map<string, string>();
  for (const sRow of sites) {
    const key = normText(sRow.country);
    if (key && !countryMap.has(key)) countryMap.set(key, sRow.country.trim());
  }
  for (const cRow of contactCountries) {
    const key = normText(cRow.country);
    if (key && !countryMap.has(key)) countryMap.set(key, cRow.country);
  }

  return {
    duties: CONTACT_DUTIES,
    channels: CONTACT_CHANNELS,
    users,
    sites,
    endCustomers,
    vendors: [...vendorMap.values()].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    countries: [...countryMap.values()].sort((a, b) => a.localeCompare(b, 'zh-CN')),
  };
}

export async function createContact(user: User, input: Row) {
  await validateScopeRefs(pool, {
    endCustomerId: input.endCustomerId ?? null,
    siteIds: input.siteIds ?? [],
    userId: input.userId ?? null,
  });
  const row = await insert<{ id: number }>(pool, 'contacts', {
    duty: input.duty,
    name: input.name,
    userId: input.userId ?? null,
    company: input.company ?? null,
    channel: input.channel,
    contactValue: input.contactValue,
    groupUrl: input.groupUrl ?? null,
    note: input.note ?? null,
    vendor: input.vendor ?? null,
    endCustomerId: input.endCustomerId ?? null,
    country: input.country ?? null,
    siteIds: input.siteIds ?? [],
    sortOrder: input.sortOrder ?? 0,
    active: input.active ?? true,
    createdBy: user.id,
    updatedBy: user.id,
  });
  return (await getContactById(pool, row.id))!;
}

export async function updateContact(user: User, id: number, patch: Row) {
  const existing = await one(pool, 'select * from contacts where id = $1', [id]);
  if (!existing) throw notFound('找不到这条负责人记录');
  await validateScopeRefs(pool, {
    endCustomerId: patch.endCustomerId !== undefined ? patch.endCustomerId : undefined,
    siteIds: patch.siteIds !== undefined ? patch.siteIds : undefined,
    userId: patch.userId !== undefined ? patch.userId : undefined,
  });
  await update(pool, 'contacts', id, {
    ...patch,
    updatedBy: user.id,
    updatedAt: new Date(),
  });
  return (await getContactById(pool, id))!;
}

export async function deleteContact(id: number) {
  const row = await one(pool, 'delete from contacts where id = $1 returning id', [id]);
  if (!row) throw notFound('找不到这条负责人记录');
  return { ok: true };
}

export async function getTicketContacts(user: User, ticketId: number) {
  const ticket = await one(
    pool,
    `select t.id, t.site_id, p.vendor, p.end_customer_id, ec.name as end_customer_name,
            s.country, s.code as site_code, s.name as site_name
     from tickets t
     join projects p on p.id = t.project_id
     join sites s on s.id = t.site_id
     left join end_customers ec on ec.id = p.end_customer_id
     where t.id = $1 and $2::int is not null and ${visibleSql(user, '$2')}`,
    [ticketId, user.id],
  );
  if (!ticket) throw notFound();

  const target: ScopeTarget = {
    vendor: ticket.vendor ?? null,
    endCustomerId: ticket.endCustomerId ?? null,
    country: ticket.country ?? null,
    siteId: ticket.siteId ?? null,
  };

  // 只过滤 contacts.active = true；关联账号停用（users.active = false）时仍返回并标记 accountDisabled
  const allActive = await many(pool, `${CONTACT_SELECT} where c.active = true order by c.sort_order asc, c.id asc`);
  const matchedRaw = allActive.filter((r) => matchesScope(r as ScopeSpec, target));
  matchedRaw.sort((a, b) => compareSpecificity(a as ScopeSpec, b as ScopeSpec));

  const siteMap = await loadSitesMap(pool, matchedRaw.map((r) => r.siteIds));
  const matched = matchedRaw.map((r) => ({
    ...formatContactRow(r, siteMap),
    isFallback: false,
    fallbackFromDuty: null as string | null,
  }));

  const byDuty = new Map<string, typeof matched>();
  for (const item of matched) {
    const list = byDuty.get(item.duty) ?? [];
    list.push(item);
    byDuty.set(item.duty, list);
  }

  const regionContacts = byDuty.get('片区负责人') ?? [];
  const partsContacts = byDuty.get('备件负责人') ?? [];
  const missingRegionMessage = regionContacts.length === 0 && partsContacts.length === 0 ? '这个地区还没有登记' : null;

  const groups: {
    duty: string;
    isFallback: boolean;
    fallbackFromDuty: string | null;
    contacts: typeof matched;
  }[] = [];

  for (const duty of CONTACT_DUTIES) {
    const list = byDuty.get(duty) ?? [];
    if (list.length > 0) {
      groups.push({
        duty,
        isFallback: false,
        fallbackFromDuty: null,
        contacts: list,
      });
    } else if (duty === '备件负责人' && regionContacts.length > 0) {
      groups.push({
        duty: '备件负责人',
        isFallback: true,
        fallbackFromDuty: '片区负责人',
        contacts: regionContacts.map((c) => ({
          ...c,
          isFallback: true,
          fallbackFromDuty: '片区负责人',
        })),
      });
    }
  }

  return {
    ticketId: ticket.id,
    scope: {
      vendor: ticket.vendor ?? null,
      endCustomerId: ticket.endCustomerId ?? null,
      endCustomerName: ticket.endCustomerName ?? null,
      country: ticket.country ?? null,
      siteId: ticket.siteId,
      siteCode: ticket.siteCode,
      siteName: ticket.siteName,
    },
    missingRegionMessage,
    groups,
    contacts: matched,
  };
}

// ---------- 导入 ----------

type ContactImportField =
  | 'duty'
  | 'name'
  | 'username'
  | 'company'
  | 'channel'
  | 'contactValue'
  | 'groupUrl'
  | 'note'
  | 'vendor'
  | 'endCustomer'
  | 'country'
  | 'sites'
  | 'sortOrder'
  | 'active';

const HEADER_ALIASES: Record<ContactImportField, string[]> = {
  duty: ['职责', '角色职责', 'duty'],
  name: ['姓名', '联系人', '负责人', '名称', 'name'],
  username: ['关联账号', '系统账号', '账号', '用户名', 'username'],
  company: ['公司', '单位', '机构', 'company'],
  channel: ['沟通方式', '渠道', '联系渠道', '方式', 'channel'],
  contactValue: ['群名称/联系方式', '群名称或联系方式', '群名或联系方式', '联系方式', '群名称', '群名', 'contact', 'contact_value'],
  groupUrl: ['群链接', '链接', '网址', 'group_url', 'url'],
  note: ['备注', '说明', 'note'],
  vendor: ['厂商', '厂商名称', 'vendor'],
  endCustomer: ['最终客户', '客户', '客户名称', 'end_customer'],
  country: ['国家', '国家/地区', '地区', 'country'],
  sites: ['机房', '机房编号', '机房名称', 'sites', 'site'],
  sortOrder: ['顺序', '排序', '优先级', 'sort_order', 'sort'],
  active: ['是否启用', '启用', '状态', 'active'],
};

const FIELD_LABEL: Record<ContactImportField, string> = {
  duty: '职责',
  name: '姓名',
  username: '关联账号',
  company: '公司',
  channel: '沟通方式',
  contactValue: '群名称/联系方式',
  groupUrl: '群链接',
  note: '备注',
  vendor: '厂商',
  endCustomer: '最终客户',
  country: '国家',
  sites: '机房',
  sortOrder: '顺序',
  active: '是否启用',
};

const HEADER_LOOKUP = new Map<string, ContactImportField>();
for (const [field, names] of Object.entries(HEADER_ALIASES) as [ContactImportField, string[]][]) {
  for (const alias of names) HEADER_LOOKUP.set(alias.trim().toLowerCase(), field);
}

const CHANNEL_LOOKUP = new Map<string, ContactChannel>(
  CONTACT_CHANNELS.map((c) => [c.toLowerCase(), c]),
);
const DUTY_SET = new Set<string>(CONTACT_DUTIES);

function cellStr(cell: RawCell): string {
  if (cell === null || cell === undefined) return '';
  return unescapeFormula(String(cell)).trim();
}

function parseActiveCell(raw: string): { ok: true; value: boolean } | { ok: false } {
  if (!raw) return { ok: true, value: true };
  const low = raw.toLowerCase();
  if (['是', '启用', 'true', '1', 'yes', 'y'].includes(low)) return { ok: true, value: true };
  if (['否', '停用', 'false', '0', 'no', 'n'].includes(low)) return { ok: true, value: false };
  return { ok: false };
}

function naturalKey(c: {
  duty: string;
  name: string;
  channel: string;
  contactValue: string;
  vendor: string | null;
  endCustomerId: number | null;
  country: string | null;
  siteIds: number[];
}): string {
  const sortedSites = [...new Set(c.siteIds)].sort((a, b) => a - b);
  return [
    c.duty,
    normText(c.name),
    c.channel,
    c.contactValue.trim(),
    normText(c.vendor),
    String(c.endCustomerId ?? 0),
    normText(c.country),
    sortedSites.join(','),
  ].join('\u0000');
}

interface ParsedContactRow {
  rowNumber: number;
  duty: ContactDuty;
  name: string;
  userId: number | null;
  company: string | null;
  channel: ContactChannel;
  contactValue: string;
  groupUrl: string | null;
  note: string | null;
  vendor: string | null;
  endCustomerId: number | null;
  country: string | null;
  siteIds: number[];
  sortOrder: number;
  active: boolean;
  key: string;
}

export interface ContactImportError {
  row: number;
  column: string;
  value: string;
  message: string;
}

export async function importContacts(
  user: User,
  buf: Buffer,
  opts: { mode: 'preview' | 'commit'; sheet?: string; skipErrors?: boolean },
) {
  const table = await readTableBuffer(buf, opts.sheet);
  return tx(async (db) => {
    // 同一份文件连点两次时排队，第二次能看到第一次写入的内容，不会多出一份
    await db.query("select pg_advisory_xact_lock(hashtext('contacts_import'))");
    return importTable(db, user, table, opts);
  });
}

async function importTable(
  db: Db,
  user: User,
  table: TableReadResult,
  opts: { mode: 'preview' | 'commit'; skipErrors?: boolean },
) {
  if (table.rows.length === 0) throw badRequest('表格里没有内容');

  const headerRow = table.rows[0]!;
  const colMap = new Map<ContactImportField, number>();
  const unknownColumns: string[] = [];

  for (let i = 0; i < headerRow.cells.length; i++) {
    const rawHeader = cellStr(headerRow.cells[i]);
    if (!rawHeader) continue;
    const field = HEADER_LOOKUP.get(rawHeader.toLowerCase());
    if (!field) {
      unknownColumns.push(rawHeader);
      continue;
    }
    if (!colMap.has(field)) colMap.set(field, i);
  }

  const requiredCols: ContactImportField[] = ['duty', 'name', 'channel', 'contactValue'];
  const missingCols = requiredCols.filter((f) => !colMap.has(f)).map((f) => FIELD_LABEL[f]);
  if (missingCols.length > 0) {
    throw badRequest(`表头缺少必填列：${missingCols.join('、')}`);
  }

  const users = await many<{ id: number; username: string }>(db, 'select id, username from users');
  const sites = await many<{ id: number; code: string; name: string; country: string }>(db, 'select id, code, name, country from sites');
  const customers = await many<{ id: number; name: string }>(db, 'select id, name from end_customers');
  const existingContacts = await many(db, 'select * from contacts order by id asc');

  const userByUsername = new Map<string, number>();
  for (const u of users) userByUsername.set(normText(u.username), u.id);

  const countryByLower = new Map<string, string>();
  const siteByCode = new Map<string, { id: number; code: string; name: string; country: string }>();
  const sitesByName = new Map<string, { id: number; code: string; name: string; country: string }[]>();
  for (const st of sites) {
    const ck = normText(st.country);
    if (ck && !countryByLower.has(ck)) countryByLower.set(ck, st.country.trim());
    siteByCode.set(normText(st.code), st);
    const nk = normText(st.name);
    const arr = sitesByName.get(nk) ?? [];
    arr.push(st);
    sitesByName.set(nk, arr);
  }

  const customerByName = new Map<string, number>();
  for (const ec of customers) customerByName.set(normText(ec.name), ec.id);

  const existingByKey = new Map<string, Row>();
  for (const c of existingContacts) {
    const key = naturalKey({
      duty: c.duty,
      name: c.name,
      channel: c.channel,
      contactValue: c.contactValue,
      vendor: c.vendor ?? null,
      endCustomerId: c.endCustomerId ?? null,
      country: c.country ?? null,
      siteIds: Array.isArray(c.siteIds) ? c.siteIds : [],
    });
    if (!existingByKey.has(key)) existingByKey.set(key, c);
  }

  const dataRows = table.rows.slice(1);
  const errors: ContactImportError[] = [];
  const validByKey = new Map<string, ParsedContactRow>();
  const errorRowSet = new Set<number>();

  const getCell = (cells: RawCell[], field: ContactImportField): string => {
    const idx = colMap.get(field);
    return idx === undefined ? '' : cellStr(cells[idx]);
  };

  for (const r of dataRows) {
    const rowErrors: ContactImportError[] = [];
    const addErr = (field: ContactImportField, value: string, message: string) => {
      // 联系方式严禁写入错误信息
      const safeVal = field === 'contactValue' ? '' : value;
      rowErrors.push({ row: r.rowNumber, column: FIELD_LABEL[field], value: safeVal, message });
    };

    const rawDuty = getCell(r.cells, 'duty');
    if (!rawDuty) {
      addErr('duty', '', '职责不能为空');
    } else if (!DUTY_SET.has(rawDuty)) {
      addErr('duty', rawDuty, `认不出职责「${rawDuty}」，可选：${CONTACT_DUTIES.join('、')}`);
    }

    const rawName = getCell(r.cells, 'name');
    if (!rawName) addErr('name', '', '姓名不能为空');
    else if (rawName.length > 100) addErr('name', rawName.slice(0, 30), '姓名最多 100 个字');

    const rawChannel = getCell(r.cells, 'channel');
    const matchedChannel = CHANNEL_LOOKUP.get(rawChannel.toLowerCase());
    if (!rawChannel) {
      addErr('channel', '', '沟通方式不能为空');
    } else if (!matchedChannel) {
      addErr('channel', rawChannel, `认不出沟通方式「${rawChannel}」，可选：${CONTACT_CHANNELS.join('、')}`);
    }

    const rawContact = getCell(r.cells, 'contactValue');
    if (!rawContact) addErr('contactValue', '', '群名称或联系方式不能为空');
    else if (rawContact.length > 300) addErr('contactValue', '', '群名称或联系方式最多 300 个字');

    const rawGroupUrl = getCell(r.cells, 'groupUrl');
    let groupUrl: string | null = null;
    if (rawGroupUrl) {
      const parsedUrl = s.httpUrl.safeParse(rawGroupUrl);
      if (!parsedUrl.success) {
        addErr('groupUrl', rawGroupUrl, '群链接只能填写 http 或 https 开头的网址');
      } else {
        groupUrl = parsedUrl.data ?? null;
      }
    }

    const rawCompany = getCell(r.cells, 'company');
    if (rawCompany.length > 100) addErr('company', rawCompany.slice(0, 30), '公司最多 100 个字');

    const rawNote = getCell(r.cells, 'note');
    if (rawNote.length > 1000) addErr('note', rawNote.slice(0, 30), '备注最多 1000 个字');

    const rawVendor = getCell(r.cells, 'vendor');
    if (rawVendor.length > 100) addErr('vendor', rawVendor.slice(0, 30), '厂商最多 100 个字');

    const rawUsername = getCell(r.cells, 'username');
    let userId: number | null = null;
    if (rawUsername) {
      const uid = userByUsername.get(normText(rawUsername));
      if (!uid) addErr('username', rawUsername, `找不到系统账号「${rawUsername}」`);
      else userId = uid;
    }

    const rawCustomer = getCell(r.cells, 'endCustomer');
    let endCustomerId: number | null = null;
    if (rawCustomer) {
      const cid = customerByName.get(normText(rawCustomer));
      if (!cid) addErr('endCustomer', rawCustomer, `找不到最终客户「${rawCustomer}」`);
      else endCustomerId = cid;
    }

    const rawCountry = getCell(r.cells, 'country');
    let country: string | null = null;
    if (rawCountry) {
      const matchedCountry = countryByLower.get(normText(rawCountry));
      if (!matchedCountry) {
        addErr('country', rawCountry, `系统机房里没有国家「${rawCountry}」`);
      } else {
        country = matchedCountry;
      }
    }

    const rawSites = getCell(r.cells, 'sites');
    const siteIds: number[] = [];
    if (rawSites) {
      const tokens = rawSites.split(/[,，、;；\n]/).map((t) => t.trim()).filter(Boolean);
      for (const tok of tokens) {
        const key = normText(tok);
        const byCode = siteByCode.get(key);
        let hit = byCode;
        if (!hit) {
          const byName = sitesByName.get(key);
          if (byName && byName.length === 1) {
            hit = byName[0];
          } else if (byName && byName.length > 1) {
            addErr('sites', tok, `机房名称「${tok}」对应多个机房，请改用机房编号`);
            continue;
          }
        }
        if (!hit) {
          addErr('sites', tok, `找不到机房「${tok}」，不会自动新建机房`);
          continue;
        }
        if (country && normText(hit.country) !== normText(country)) {
          addErr('sites', tok, `机房「${tok}」属于「${hit.country}」，与填写的国家「${country}」不一致`);
          continue;
        }
        siteIds.push(hit.id);
      }
    }
    const uniqueSiteIds = [...new Set(siteIds)].sort((a, b) => a - b);

    const rawOrder = getCell(r.cells, 'sortOrder');
    let sortOrder = 0;
    if (rawOrder) {
      if (!/^-?\d+$/.test(rawOrder)) {
        addErr('sortOrder', rawOrder, '顺序必须是整数');
      } else {
        const n = Number(rawOrder);
        if (n < -10000 || n > 10000) addErr('sortOrder', rawOrder, '顺序必须在 -10000 到 10000 之间');
        else sortOrder = n;
      }
    }

    const rawActive = getCell(r.cells, 'active');
    const parsedActive = parseActiveCell(rawActive);
    if (!parsedActive.ok) {
      addErr('active', rawActive, '是否启用请填写 是/否 或 启用/停用');
    }

    if (rowErrors.length > 0) {
      errorRowSet.add(r.rowNumber);
      errors.push(...rowErrors);
      continue;
    }

    const parsed: ParsedContactRow = {
      rowNumber: r.rowNumber,
      duty: rawDuty as ContactDuty,
      name: rawName,
      userId,
      company: rawCompany || null,
      channel: matchedChannel!,
      contactValue: rawContact,
      groupUrl,
      note: rawNote || null,
      vendor: rawVendor || null,
      endCustomerId,
      country,
      siteIds: uniqueSiteIds,
      sortOrder,
      active: parsedActive.ok ? parsedActive.value : true,
      key: '',
    };
    parsed.key = naturalKey(parsed);
    validByKey.set(parsed.key, parsed);
  }

  const toCreate: ParsedContactRow[] = [];
  const toUpdate: { id: number; row: ParsedContactRow }[] = [];
  let unchanged = 0;

  for (const row of validByKey.values()) {
    const prev = existingByKey.get(row.key);
    if (!prev) {
      toCreate.push(row);
      continue;
    }
    const changed =
      (prev.userId ?? null) !== row.userId ||
      (prev.company ?? null) !== row.company ||
      (prev.groupUrl ?? null) !== row.groupUrl ||
      (prev.note ?? null) !== row.note ||
      (prev.sortOrder ?? 0) !== row.sortOrder ||
      Boolean(prev.active) !== row.active;
    if (changed) {
      toUpdate.push({ id: prev.id, row });
    } else {
      unchanged++;
    }
  }

  const duplicateInFile = dataRows.length - errorRowSet.size - validByKey.size;

  if (opts.mode === 'preview') {
    return {
      format: table.format,
      sheets: table.sheets,
      sheet: table.sheet,
      unknownColumns,
      totalRows: dataRows.length,
      validRows: validByKey.size,
      duplicateInFile,
      toCreate: toCreate.length,
      toUpdate: toUpdate.length,
      unchanged,
      errorRows: errorRowSet.size,
      errors,
    };
  }

  if (errors.length > 0 && !opts.skipErrors) {
    throw badRequest('文件里还有错误行，请先修正或确认跳过错误行后再导入', { errors });
  }

  let created = 0;
  let updated = 0;
  for (const row of toCreate) {
    await insert(db, 'contacts', {
      duty: row.duty,
      name: row.name,
      userId: row.userId,
      company: row.company,
      channel: row.channel,
      contactValue: row.contactValue,
      groupUrl: row.groupUrl,
      note: row.note,
      vendor: row.vendor,
      endCustomerId: row.endCustomerId,
      country: row.country,
      siteIds: row.siteIds,
      sortOrder: row.sortOrder,
      active: row.active,
      createdBy: user.id,
      updatedBy: user.id,
    });
    created++;
  }
  for (const item of toUpdate) {
    await update(db, 'contacts', item.id, {
      userId: item.row.userId,
      company: item.row.company,
      groupUrl: item.row.groupUrl,
      note: item.row.note,
      sortOrder: item.row.sortOrder,
      active: item.row.active,
      updatedBy: user.id,
      updatedAt: new Date(),
    });
    updated++;
  }

  return {
    format: table.format,
    sheets: table.sheets,
    sheet: table.sheet,
    unknownColumns,
    totalRows: dataRows.length,
    validRows: validByKey.size,
    duplicateInFile,
    created,
    updated,
    unchanged,
    errorRows: errorRowSet.size,
    errors,
  };
}
