import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from './config.ts';

// date 类型保持 YYYY-MM-DD 字符串，避免被换算时区
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
pool.on('error', (err) => console.error('数据库空闲连接出错', err.message));

export type Row = Record<string, any>;
export interface Db {
  query(text: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

const toCamel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
export const toSnake = (s: string) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camelRow = (row: Row): Row => {
  const out: Row = {};
  for (const k in row) out[toCamel(k)] = row[k];
  return out;
};

export async function many<T = Row>(db: Db, text: string, values: unknown[] = []): Promise<T[]> {
  return (await db.query(text, values)).rows.map(camelRow) as T[];
}
export async function one<T = Row>(db: Db, text: string, values: unknown[] = []): Promise<T | undefined> {
  return (await many<T>(db, text, values))[0];
}

/** 列名只能来自代码里的常量，不能来自用户输入。 */
export async function insert<T = Row>(db: Db, table: string, data: Row): Promise<T> {
  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  const cols = keys.map((k) => `"${toSnake(k)}"`).join(', ');
  const args = keys.map((_, i) => `$${i + 1}`).join(', ');
  return (await one<T>(db, `insert into ${table} (${cols}) values (${args}) returning *`, keys.map((k) => data[k])))!;
}
export async function update<T = Row>(db: Db, table: string, id: number, data: Row): Promise<T | undefined> {
  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  if (!keys.length) return one<T>(db, `select * from ${table} where id = $1`, [id]);
  const sets = keys.map((k, i) => `"${toSnake(k)}" = $${i + 2}`).join(', ');
  return one<T>(db, `update ${table} set ${sets} where id = $1 returning *`, [id, ...keys.map((k) => data[k])]);
}

export async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch((e: Error) => { broken = e; });
    throw err;
  } finally {
    client.release(broken);
  }
}

export async function migrate(): Promise<void> {
  const dir = new URL('../migrations/', import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  await tx(async (db) => {
    // 多个实例同时启动时，只让一个执行迁移
    await db.query('select pg_advisory_xact_lock(727001)');
    await db.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await many(db, 'select name from schema_migrations')).map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      await db.query(await readFile(new URL(file, dir), 'utf8'));
      await db.query('insert into schema_migrations (name) values ($1)', [file]);
    }
  });
}
