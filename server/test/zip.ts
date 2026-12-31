// 测试里现造一个小的 zip 文件，用来当 DOCX、XLSX 和 PPTX
import { crc32, deflateRawSync } from 'node:zlib';

export function zip(entries: Record<string, string>): Buffer {
  const [body, dirs]: [Buffer[], Buffer[]] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text); const data = deflateRawSync(raw); const n = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    const d = Buffer.alloc(46); d.writeUInt32LE(0x02014b50, 0); d.writeUInt16LE(8, 10); d.writeUInt32LE(data.length, 20); d.writeUInt32LE(raw.length, 24); d.writeUInt16LE(n.length, 28); d.writeUInt32LE(at, 42);
    body.push(h, n, data); dirs.push(d, n); at += 30 + n.length + data.length;
  }
  const c = Buffer.concat(dirs); const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(dirs.length / 2, 8); e.writeUInt16LE(dirs.length / 2, 10); e.writeUInt32LE(c.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...body, c, e]);
}
