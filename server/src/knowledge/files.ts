import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { config } from '../config.ts';
import { insert, many, pool, type Db } from '../db.ts';
import { AppError, badRequest } from '../errors.ts';
import type { User } from '../permissions.ts';
import { sniff } from '../routes/files.ts';
import { zipEntries, zipRead } from './zip.ts';

export const MAX_FILE = 50 * 1024 * 1024;
const MAX_TEXT = 500_000;
const TIMEOUT = 20_000;
const TYPES = '只支持 JPG、PNG、WebP、HEIC、PDF、DOCX、XLSX、PPTX、MP4、TXT、LOG';

export type TextState = 'ok' | 'empty' | 'failed' | 'none';
interface Kind { mime: string; ext: string }
const TXT: Kind = { mime: 'text/plain', ext: 'txt' };

/** 按 UTF-8 再按 GBK 试着读文字。有空字节或两种都读不出来时返回 null。边读边解码，不把整个文件放进内存 */
async function readText(full: string): Promise<string | null> {
  for (const enc of ['utf-8', 'gbk']) {
    const d = new TextDecoder(enc, { fatal: true });
    let out = '';
    try {
      for await (const chunk of createReadStream(full)) {
        if ((chunk as Buffer).includes(0)) return null;
        const s = d.decode(chunk as Buffer, { stream: true });
        if (out.length < MAX_TEXT) out += s;
      }
      d.decode();
      return out;
    } catch { /* 换一种编码 */ }
  }
  return null;
}
const SCRIPT = /^\s*(<!doctype|<html|<head|<body|<svg|<script|<\?xml|<\?php|#!)/i;

/** 只看内容判断类型，不相信扩展名。TXT 和 LOG 没有特征，要能读成文字，扩展名也要对 */
export async function detect(full: string, size: number, filename: string): Promise<{ kind: Kind; text?: string } | null> {
  const f = await open(full);
  try {
    const head = Buffer.alloc(32);
    const { bytesRead } = await f.read(head, 0, 32, 0);
    const known = sniff(head.subarray(0, bytesRead));
    if (known) return { kind: known };
    if (head.toString('latin1', 4, 8) === 'ftyp' && /^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(head.toString('latin1', 8, 12))) return { kind: { mime: 'video/mp4', ext: 'mp4' } };
    if (head.toString('latin1', 0, 4) === 'PK\x03\x04') {
      const list = await zipEntries(f, size);
      const types = list?.find((e) => e.name === '[Content_Types].xml');
      if (!types) return null;
      const xml = (await zipRead(f, types, 1024 * 1024).catch(() => Buffer.alloc(0))).toString('utf8');
      if (xml.includes('wordprocessingml.document.main+xml')) return { kind: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' } };
      if (xml.includes('spreadsheetml.sheet.main+xml')) return { kind: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' } };
      if (xml.includes('presentationml.presentation.main+xml')) return { kind: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ext: 'pptx' } };
      return null;
    }
  } finally { await f.close(); }
  if (!/\.(txt|log)$/i.test(filename)) return null;
  const text = await readText(full);
  return text === null || SCRIPT.test(text) ? null : { kind: TXT, text };
}

let running = 0;
const waiting: (() => void)[] = [];
/** 最多同时提取 2 个，免得几个大文件把 CPU 占满 */
async function extract(file: string, kind: 'pdf' | 'docx'): Promise<string | null> {
  if (running >= 2) await new Promise<void>((r) => waiting.push(r));
  else running++;
  try {
    return await new Promise((done) => {
      const w = new Worker(new URL('./extract-worker.ts', import.meta.url), { workerData: { file, kind, max: MAX_TEXT }, resourceLimits: { maxOldGenerationSizeMb: 512 }, stdout: true, stderr: true });
      const end = (v: string | null) => { clearTimeout(timer); void w.terminate(); done(v); };
      const timer = setTimeout(() => end(null), TIMEOUT);
      w.once('message', end).once('error', () => end(null)).once('exit', () => end(null));
    });
  } finally {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}

// 数据库的文字里不能有空字符
const clean = (s: string) => s.replaceAll('\0', '').slice(0, MAX_TEXT).trim();

/** 边收边写到磁盘。超过大小、类型不对或中途断开时，不留下文件 */
export async function storeFile(user: User, src: Readable & { truncated?: boolean }, rawName: string) {
  await mkdir(config.uploadDir, { recursive: true });
  const id = randomUUID();
  let full = path.join(config.uploadDir, `${id}.part`);
  try {
    await pipeline(src, createWriteStream(full, { flags: 'wx' }));
    if (src.truncated) throw new AppError(413, 'too_large', '文件太大，最多 50 MB');
    const { size } = await stat(full);
    if (!size) throw badRequest('文件是空的');
    const filename = path.basename(rawName.replaceAll('\\', '/')).replace(/[\0-\x1f]/g, '').slice(-200) || id;
    const hit = await detect(full, size, filename);
    if (!hit) throw badRequest(`${filename}：${TYPES}，或者文件已经损坏`);
    const { kind } = hit;
    let [content, textState]: [string | null, TextState] = [null, 'none'];
    if (kind.ext === 'pdf' || kind.ext === 'docx' || kind === TXT) {
      const raw = hit.text ?? (kind === TXT ? '' : await extract(full, kind.ext as 'pdf' | 'docx'));
      content = raw === null ? null : clean(raw) || null;
      textState = raw === null ? 'failed' : content ? 'ok' : 'empty';
    }
    const storedName = `${id}.${kind.ext}`;
    const to = path.join(config.uploadDir, storedName);
    await rename(full, to);
    full = to;
    const f = await insert(pool, 'knowledge_files', { filename, storedName, mime: kind.mime, size, content, textState, uploadedBy: user.id });
    return { id: f.id as number, filename, mime: kind.mime, size, textState };
  } catch (err) {
    await unlink(full).catch(() => {});
    throw err;
  }
}

/** 上传后一天都没有用上的附件。先删记录再删文件，正在保存的会因为外键报错，不会指向不存在的文件 */
export async function cleanFiles(db: Db = pool): Promise<number> {
  const gone = await many(db, `
    delete from knowledge_files f where f.created_at < now() - interval '1 day' and not exists (select 1 from knowledge_links l where l.file_id = f.id)
    returning stored_name`);
  for (const f of gone) await unlink(path.join(config.uploadDir, f.storedName)).catch(() => {});
  // 服务器在接收中途重启时会留下 .part
  for (const name of await readdir(config.uploadDir).catch(() => [])) {
    if (!name.endsWith('.part')) continue;
    const full = path.join(config.uploadDir, name);
    const s = await stat(full).catch(() => null);
    if (s && Date.now() - s.mtimeMs > 86_400_000) await unlink(full).catch(() => {});
  }
  return gone.length;
}
