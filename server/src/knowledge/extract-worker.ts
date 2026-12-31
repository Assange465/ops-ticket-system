// 在单独的线程里提取文字。文件损坏、太慢或占用内存太多时，只结束这个线程，不影响服务器
import { open, readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { zipEntries, zipRead } from './zip.ts';

const { file, kind, max } = workerData as { file: string; kind: 'pdf' | 'docx'; max: number };
const MB = 1024 * 1024;

async function pdf(): Promise<string> {
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(await readFile(file)));
  let out = '';
  for (let i = 1; i <= doc.numPages && out.length < max; i++) {
    const page = await doc.getPage(i);
    for (const x of (await page.getTextContent()).items as { str?: string; hasEOL?: boolean }[]) out += (x.str ?? '') + (x.hasEOL ? '\n' : '');
    out += '\n';
    page.cleanup();
  }
  return out;
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
  if (name) return ENTITY[name] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : '';
});

async function docx(): Promise<string> {
  const f = await open(file);
  try {
    const list = await zipEntries(f, (await f.stat()).size);
    if (!list || list.reduce((n, e) => n + e.size, 0) > 200 * MB) throw new Error('解压后太大');
    const main = list.find((e) => e.name === 'word/document.xml');
    if (!main) throw new Error('没有正文');
    // 文本框会存两份，去掉给旧版 Word 看的那份
    const xml = (await zipRead(f, main, 100 * MB)).toString('utf8').replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g, '');
    const parts: string[] = [];
    let n = 0;
    for (const m of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\b[^>]*\/>|<\/w:p>/g)) {
      const s = m[1] !== undefined ? decode(m[1]) : m[0].startsWith('<w:tab') ? '\t' : '\n';
      parts.push(s);
      if ((n += s.length) > max) break;
    }
    return parts.join('');
  } finally { await f.close(); }
}

parentPort!.postMessage(await (kind === 'pdf' ? pdf() : docx()));
