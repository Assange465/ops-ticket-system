import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { LABELS } from '../src/field-labels.ts';
import { call, ids, setup, teardown } from './helper.ts';

before(setup);
after(teardown);

/** 只由程序填写、人不会看到的参数 */
const INTERNAL = new Set(['analysisId', 'closureId', 'fileId', 'visitId', 'sub', 'tab', 'view', 'scope', 'event', 'targetId', 'mine', 'open', 'off', // 包在外面的一层，不说出来
  'patch', 'policy', 'content']);

/** 取出 start 处的 { 到对应的 } 之间最外层的键，以及用 ... 展开的变量名 */
function keysAt(src: string, start: number) {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = start; i < src.length; i++) {
    const c = src[i]!;
    if (`'"\``.includes(c)) { const q = i; for (i++; src[i] !== c; i++) if (src[i] === '\\') i++; if (depth === 1) cur += src.slice(q, i + 1); continue; }
    if ('{[('.includes(c)) { if (depth++ > 0) cur += '('; continue; }
    if ('}])'.includes(c)) { if (--depth === 0) break; continue; }
    if (depth !== 1) continue;
    if (c === ',') { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  const names = parts.map((p) => p.trim()).filter(Boolean);
  return {
    keys: names.filter((p) => !p.startsWith('...')).map((p) => /^['"]?([\w$]+)/.exec(p)?.[1]).filter((k): k is string => !!k),
    spreads: names.filter((p) => /^\.\.\.\w+$/.test(p)).map((p) => p.slice(3)),
  };
}

test('接口接受的每个字段都有中文名称，填错时不会把英文字段名给人看', async () => {
  const dir = new URL('../src/', import.meta.url);
  const missing = new Set<string>();
  let seen = 0;
  for (const f of (await readdir(dir, { recursive: true })).filter((x) => x.endsWith('.ts'))) {
    const src = (await readFile(new URL(f.replaceAll('\\', '/'), dir), 'utf8')).replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, '');
    const take = (at: number): void => {
      const { keys, spreads } = keysAt(src, at);
      for (const k of keys) { seen++; if (!LABELS[k] && !INTERNAL.has(k)) missing.add(`${f}：${k}`); }
      for (const s of spreads) {
        const decl = new RegExp(`const ${s} = \\{`).exec(src);
        if (decl) take(decl.index + decl[0].length - 1);
      }
    };
    for (const m of src.matchAll(/\.(?:strictObject|object|extend)\(\{/g)) take(m.index + m[0].length - 1);
  }
  assert.ok(seen > 300, `只找到 ${seen} 个字段`);
  assert.deepEqual([...missing], [], '请在 server/src/field-labels.ts 里补上这些字段的名称');
});

test('填写有误时说页面上的名称和怎么改', async () => {
  const ticket = { sr: 'SR-LABEL-1', projectId: ids.project, siteId: ids.site, description: '示例描述', reportedAt: '2026-06-01T01:00:00.000Z' };
  const says = async (url: string, body: unknown, message: string, who = 'admin') => {
    const r = await call(who, 'POST', url, body);
    assert.equal(r.status, 400);
    assert.equal(r.body.message, message);
    return r.body.details.issues;
  };
  assert.deepEqual(await says('/tickets', { ...ticket, sr: '    ' }, '填写有误：厂商工单号不能只填空格', 'tam'), [{ field: 'sr', message: '不能只填空格' }]);
  await says('/tickets', { ...ticket, sr: undefined }, '填写有误：厂商工单号没有填写');
  await says('/tickets', { ...ticket, siteId: null, projectId: undefined }, '填写有误：项目没有选择；机房没有选择');
  await says('/tickets', { ...ticket, deviceSn: 'x'.repeat(101) }, '填写有误：设备 SN 最多 100 个字');
  await says('/tickets', { ...ticket, reportedAt: '昨天' }, '填写有误：报修时间格式不对');
  await says('/tickets', { ...ticket, parts: [{ name: '内存', qty: 1 }, { name: ' ', qty: 0 }] }, '填写有误：备件第 2 项的备件名称不能只填空格；备件第 2 项的数量不能小于 1');
  await says('/users', { username: 'label.test', name: ' ', roles: [], password: '短' }, '填写有误：姓名不能只填空格；角色至少选一个；密码至少 10 位');
  for (const [url, name] of [['/projects', '项目名称'], ['/vendors', '厂商名称'], ['/end-customers', '客户名称'], ['/sites', '机房名称'], ['/contacts', '姓名']] as const) {
    const r = await call('admin', 'POST', url, { name: '   ' });
    assert.equal(r.status, 400); assert.match(r.body.message, new RegExp(`(：|；)${name}不能只填空格`), url);
  }
  await says('/manual-todos', { title: ' ', ownerId: null }, '填写有误：要做什么不能只填空格；负责人没有选择');
  await says('/access', { siteId: ids.site, reason: ' ', plannedIn: '2026-06-01T01:00:00Z', plannedOut: '2026-06-01T03:00:00Z', people: [{ name: ' ' }] }, '填写有误：事由不能只填空格；人员第 1 项的姓名不能只填空格');
});
