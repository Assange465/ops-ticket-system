import type { FileHandle } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { badRequest } from '../errors.ts';

export interface ZipEntry { name: string; method: number; packed: number; size: number; offset: number }

const read = async (f: FileHandle, at: number, len: number): Promise<Buffer> => {
  const b = Buffer.alloc(len);
  const { bytesRead } = await f.read(b, 0, len, at);
  return b.subarray(0, bytesRead);
};

/** 只读压缩包的目录，不解压。不是正常的压缩包时返回 null */
export async function zipEntries(f: FileHandle, fileSize: number): Promise<ZipEntry[] | null> {
  const tail = await read(f, Math.max(0, fileSize - 65_557), Math.min(fileSize, 65_557));
  const end = tail.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0 || end + 22 > tail.length) return null;
  const [count, size, start] = [tail.readUInt16LE(end + 10), tail.readUInt32LE(end + 12), tail.readUInt32LE(end + 16)];
  if (size > 4 * 1024 * 1024 || start + size > fileSize) return null;
  const dir = await read(f, start, size);
  const out: ZipEntry[] = [];
  for (let p = 0, i = 0; i < count; i++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) return null;
    const [nameLen, extra, comment] = [dir.readUInt16LE(p + 28), dir.readUInt16LE(p + 30), dir.readUInt16LE(p + 32)];
    out.push({ name: dir.toString('utf8', p + 46, p + 46 + nameLen), method: dir.readUInt16LE(p + 10), packed: dir.readUInt32LE(p + 20), size: dir.readUInt32LE(p + 24), offset: dir.readUInt32LE(p + 42) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

/** 解压一项。目录里写的大小可能是假的，所以解压时也限制大小，超过就报错 */
export async function zipRead(f: FileHandle, e: ZipEntry, max: number): Promise<Buffer> {
  const head = await read(f, e.offset, 30);
  if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) throw new Error('压缩包已损坏');
  const data = await read(f, e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), e.packed);
  if (e.method === 0) return data.subarray(0, max);
  if (e.method !== 8) throw new Error('不支持的压缩方式');
  return inflateRawSync(data, { maxOutputLength: max });
}

const MAX_UNPACKED = 200 * 1024 * 1024;
/** 压缩包很小、解开却有几十 GB 时会占满内存，先检查再交给读表格的库。大小是文件自己写的，所以真的解一遍，超过写明的大小就算损坏 */
export async function checkZip(buf: Buffer): Promise<void> {
  const file = { read: async (b: Buffer, at: number, len: number, from: number) => ({ bytesRead: buf.copy(b, at, from, from + len) }) } as unknown as FileHandle;
  const list = await zipEntries(file, buf.length);
  if (!list) return; // 不是正常的压缩包，读表格的库会报错
  if (list.length > 5000 || list.reduce((n, e) => n + e.size, 0) > MAX_UNPACKED) throw badRequest('表格解压后太大，请分成几个文件再导入');
  for (const e of list) if (e.method === 8 && e.size) await zipRead(file, e, e.size).catch(() => { throw badRequest('无法读取 Excel 文件，请确认是有效的 .xlsx 文件'); });
}
