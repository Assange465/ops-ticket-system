// 直接输入别人的网址、提交别人的编号、在各个字段里写脚本，都不能越过权限。
// 接口的名单取自系统本身：以后加了工单下面的接口却没有写进这里，测试会失败。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { allRoutes, app, call, ids, insert, newTicket, ok, PNG, pool, setup, teardown, upload } from './helper.ts';

/** 别人工单里的每一项文字都带上它，出现在返回内容里就是泄露 */
const SECRET = '别人的内容7Q';
const at = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const file = (as: string, url: string, name = `${SECRET}.png`) => call(as, 'POST', url,
  Buffer.concat([Buffer.from(`--bb\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`), PNG, Buffer.from('\r\n--bb--\r\n')]), { 'content-type': 'multipart/form-data; boundary=bb' });
const id = (r: { body: any }) => r.body.id as number;

/** 一张什么都有的工单，派给 l1b。l1a 手上有另一张，是平常的一线工程师 */
async function theirs() {
  const project = id({ body: await insert(pool, 'projects', { code: 'SECRET', name: `${SECRET}项目`, vendor: '示例厂商', country: '新加坡', slaPolicyId: ids['5BD'], tamId: ids.tam, closePlatforms: ['平台甲'] }) });
  const mine = await newTicket();
  await ok('tam', 'POST', `/tickets/${mine.id}/visits`, { engineerId: ids.l1a, scheduledAt: at(1) });
  const t = await newTicket({
    sr: `SR-${SECRET}`, projectId: project, title: `${SECRET}标题`, description: SECRET, customerNo: SECRET, contact: SECRET, deviceSn: SECRET, deviceModel: SECRET, room: SECRET, rack: SECRET,
    sopUrl: `https://example.com/${encodeURIComponent(SECRET)}`, faultTypes: [SECRET], parts: [{ name: `${SECRET}电源`, pn: SECRET, note: SECRET }],
  });
  const u = `/tickets/${t.id}`;
  const visit = (await ok('tam', 'POST', `${u}/visits`, { engineerId: ids.l1b, scheduledAt: at(1), externalPeople: SECRET })).id;
  const comment = id(await call('tam', 'POST', `${u}/comments`, { body: SECRET }));
  const attachment = id(await upload('tam', t.id, `kind=onsite&visitId=${visit}`, PNG, `${SECRET}.png`));
  const analysis = id({ body: await ok('tam', 'POST', `${u}/analyses`, { problem: SECRET, vendorCaseNo: SECRET }) });
  const analysisFile = id(await file('tam', `${u}/analyses/${analysis}/files`));
  await ok('tam', 'POST', `${u}/message-logs`, { templateName: SECRET, target: SECRET });
  const todo = id({ body: await ok('tam', 'POST', '/manual-todos', { title: SECRET, note: SECRET, ownerId: ids.tam, ticketId: t.id, dueAt: at(1) }) });
  const access = id({ body: await ok('tam', 'POST', '/access', { siteId: ids.freeSite, ticketId: t.id, reason: SECRET, note: SECRET, plannedIn: at(1), plannedOut: at(3), people: [{ name: `${SECRET}工人`, idNo: 'E-7Q-556677', phone: '80007788' }] }) });
  const person = (await pool.query('select id from access_people where request_id = $1', [access])).rows[0].id;
  const entry = id({ body: await ok('tam', 'POST', '/site-entries', { siteIds: [ids.site], room: SECRET, people: [`${SECRET}工人`], permitted: SECRET, contact: SECRET, validFrom: at(0).slice(0, 10), validTo: at(240).slice(0, 10) }) });
  const kase = id({ body: await ok('tam', 'POST', '/knowledge/cases', { title: '公开案例', symptom: '示例现象', sourceTicketId: t.id }) });
  await ok('tam', 'POST', `${u}/knowledge`, { caseId: kase });
  const closure = id({ body: await insert(pool, 'closures', { ticketId: t.id, platform: '平台甲' }) });
  const { parts } = await ok('admin', 'GET', u);
  return { mine: mine.id as number, ticket: t.id as number, number: t.number as string, visit, comment, attachment, analysis, analysisFile, todo, access, person, entry, kase, part: parts[0].id as number, closure };
}
type Theirs = Awaited<ReturnType<typeof theirs>>;
let x: Theirs;
before(async () => { await setup(); x = await theirs(); }); after(teardown);

/** 每张表里和这张工单有关的内容，前后一样就是没有被改过 */
const snapshot = async () => {
  const tables = ['tickets', 'visits', 'visit_crew', 'parts', 'comments', 'closures', 'attachments', 'vendor_analyses', 'vendor_analysis_files', 'manual_todos', 'access_requests', 'access_people', 'knowledge_links', 'audit_log', 'visit_checklists'];
  return Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await pool.query(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from ${t} x`)).rows[0].h])));
};

/** 把网址里的编号换成别人那张工单的 */
const fill = (url: string) => {
  const own: Record<string, number> = { tickets: x.ticket, attachments: x.attachment, 'analysis-files': x.analysisFile, access: x.access, 'site-entries': x.entry, 'manual-todos': x.todo, cases: x.kase, visits: x.visit, parts: x.part, closures: x.closure, comments: x.comment, analyses: x.analysis };
  return url.replace('/api', '').replace(/\/([\w-]+)\/:\w+/g, (_, kind) => `/${kind}/${own[kind] ?? 1}`).replace(/:\w+/g, '1');
};

test('一线直接输入别人的网址：每个读取接口都看不到别人工单的内容', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const query: Record<string, string> = {
    '/api/schedule': `?date=${today}`, '/api/daily-report': `?date=${today}`, '/api/messages/daily': `?day=${today}`, '/api/export': `?ids=${x.ticket}`, '/api/tickets': `?q=${encodeURIComponent(SECRET)}`,
    '/api/tickets/by-sr': `?sr=${encodeURIComponent(`SR-${SECRET}`)}`, '/api/tickets/by-sn': `?sn=${encodeURIComponent(SECRET)}`, '/api/parts/by-sn': `?sn=${encodeURIComponent(SECRET)}`,
    '/api/access': '?from=all', '/api/access/export': '?from=all', '/api/todo': '?scope=role', '/api/manual-todos': '?scope=role', '/api/roster': `?from=${today}`,
    '/api/knowledge/draft': `?ticketId=${x.ticket}`, '/api/returns/waiting': `?vendor=${encodeURIComponent('示例厂商')}`, '/api/stats': `?from=${today}&to=${today}`, '/api/stats/export': `?from=${today}&to=${today}`,
  };
  const seen = { admin: 0, l1a: 0 };
  for (const [method, url] of allRoutes()) {
    if (method !== 'GET' || url === '/api/events') continue;
    const real = fill(url) + (query[url] ?? '');
    for (const who of ['admin', 'l1a'] as const) {
      const r = await call(who, 'GET', real);
      assert.ok(r.status < 500, `${who} ${real} → ${r.status}`);
      const text = JSON.stringify(r.body) + String(r.headers['content-disposition'] ?? '');
      const leak = text.includes(SECRET) || text.includes(encodeURIComponent(SECRET)) || text.includes(x.number);
      if (leak) seen[who]++;
      if (who === 'l1a') assert.ok(!leak, `一线在 ${real} 看到了别人工单的内容：${text.slice(0, 300)}`);
      if (who === 'l1a' && /^\/api\/(tickets|attachments|analysis-files|access|manual-todos)\/:/.test(url)) assert.ok([403, 404].includes(r.status), `${real} → ${r.status}`);
    }
  }
  assert.ok(seen.admin > 20, `管理员只在 ${seen.admin} 个接口看到，说明样例没有准备好`);
});

test('一线提交别人工单的编号：每个写入接口都拒绝，内容一点没变', async () => {
  const item = { itemKey: 'x', status: 'done' };
  /** 内容都填对，这样被拒绝的原因只能是没有权限 */
  const bodies: Record<string, unknown> = {
    'PATCH /tickets/:id': { version: 1, patch: { title: 'x' }, reason: 'x' },
    'POST /tickets/:id/comments': { body: 'x' }, 'PATCH /tickets/:id/comments/:sub': { body: 'x' }, 'POST /tickets/:id/comments/:sub/withdraw': {},
    'POST /tickets/:id/visits': { engineerId: ids.l1a }, 'PATCH /tickets/:id/visits/:sub': { engineerId: ids.l1a },
    'POST /tickets/:id/visits/:sub/cancel': { reason: 'x' }, 'POST /tickets/:id/visits/:sub/arrive': {}, 'POST /tickets/:id/visits/:sub/finish': { result: 'fixed', findings: 'x' },
    'POST /tickets/:id/visits/:sub/review': { approve: true }, 'POST /tickets/:id/visits/:sub/times': { arrivedAt: at(-1), reason: 'x' }, 'POST /tickets/:id/visits/:sub/hours': { crew: [{ userId: ids.l1b, minutes: 1 }], reason: 'x' },
    'POST /tickets/:id/visits/:sub/checklist/check': item, 'POST /tickets/:id/visits/:sub/checklist/regenerate': {},
    'POST /tickets/:id/resolve-remote': { resolution: 'x' }, 'POST /tickets/:id/close': {}, 'POST /tickets/:id/reopen': { reason: 'x' }, 'POST /tickets/:id/cancel': { reason: 'x' }, 'POST /tickets/:id/stuck': { stuck: 'stuck', reason: 'x' },
    'POST /tickets/:id/closures/:sub': { closed: true }, 'POST /tickets/:id/closures/:sub/submit': { submitted: true },
    'POST /tickets/:id/parts': { name: 'x' }, 'PATCH /tickets/:id/parts/:sub': { status: 'arrived' }, 'POST /tickets/:id/parts/:sub/pick': {}, 'POST /tickets/:id/parts/:sub/return': {}, 'POST /tickets/:id/parts/:sub/bad-to': { badTo: 'left_onsite' },
    'POST /tickets/:id/analyses': { problem: 'x' }, 'POST /tickets/:id/analyses/:analysisId/answer': { conclusion: 'x', nextStep: 'recovered' }, 'POST /tickets/:id/analyses/:analysisId/cancel': { reason: 'x' },
    'POST /tickets/:id/message-logs': { templateName: 'x', target: 'x' }, 'POST /tickets/:id/nudge': {},
    'POST /tickets/:id/knowledge': { caseId: x.kase }, 'DELETE /tickets/:id/knowledge': undefined,
    'PUT /access/:id': { version: 1, siteId: ids.freeSite, reason: 'x', plannedIn: at(1), plannedOut: at(2), people: [{ name: 'x' }] },
    'PUT /manual-todos/:id': { version: 1, title: 'x', ownerId: ids.l1a }, 'POST /manual-todos/:id/done': { done: true }, 'DELETE /manual-todos/:id': undefined,
  };
  const before = await snapshot();
  const missing: string[] = [];
  for (const [method, url] of allRoutes()) {
    if (method === 'GET' || !/^\/api\/(tickets|attachments|access|manual-todos)\/:/.test(url)) continue;
    const key = `${method} ${url.replace('/api', '')}`;
    const upload = /\/(attachments|files)$/.test(url);
    if (!upload && !(key in bodies)) { missing.push(key); continue; }
    const real = fill(url) + (key === 'DELETE /tickets/:id/knowledge' ? `?caseId=${x.kase}` : '');
    const r = upload ? await file('l1a', real) : await call('l1a', method, real, bodies[key]);
    assert.ok([403, 404].includes(r.status), `${method} ${real} → ${r.status} ${JSON.stringify(r.body)}`);
    assert.ok(!JSON.stringify(r.body).includes(SECRET), key);
  }
  assert.deepEqual(missing, [], '新加的接口要写进上面的表，并填一份正确的内容');
  // 编号写在提交内容里的接口
  for (const [method, url, body] of [
    ['POST', '/tickets/bulk', { action: 'visit', ids: [x.ticket], engineerId: ids.l1a }],
    ['POST', '/manual-todos', { title: 'x', ownerId: ids.l1a, ticketId: x.ticket }],
    ['POST', '/visits/clashes', { userIds: [ids.l1b], at: at(1) }],
  ] as const) assert.ok([400, 403, 404].includes((await call('l1a', method, url, body)).status), url);
  // 批量登记入室：别人的那一行不处理，也不说出姓名
  const status = await call('l1a', 'POST', '/access/status', { people: [{ id: x.person, from: 'todo' }], status: 'entered', reason: 'x' });
  assert.ok(status.status >= 400 || status.body.done === 0); assert.ok(!JSON.stringify(status.body).includes(SECRET));
  assert.deepEqual(await snapshot(), before);
});

test('把自己工单的编号和别人的子项编号拼在一起也不行', async () => {
  await ok('tam', 'POST', `/tickets/${x.mine}/visits`, { engineerId: ids.l1a, scheduledAt: at(5) }).catch(() => {});
  const before = await snapshot();
  const u = `/tickets/${x.mine}`;
  for (const [method, url, body] of [
    ['POST', `${u}/visits/${x.visit}/arrive`, {}], ['POST', `${u}/visits/${x.visit}/finish`, { result: 'fixed', findings: 'x' }], ['POST', `${u}/visits/${x.visit}/times`, { arrivedAt: at(-1), reason: 'x' }],
    ['GET', `${u}/visits/${x.visit}/checklist`], ['POST', `${u}/visits/${x.visit}/checklist/check`, { itemKey: 'x', status: 'done' }],
    ['PATCH', `${u}/comments/${x.comment}`, { body: 'x' }], ['POST', `${u}/comments/${x.comment}/withdraw`, {}],
    ['POST', `${u}/parts/${x.part}/pick`, {}], ['POST', `${u}/parts/${x.part}/bad-to`, { badTo: 'left_onsite' }],
    ['POST', `${u}/analyses/${x.analysis}/answer`, { conclusion: 'x', nextStep: 'recovered' }], ['POST', `${u}/closures/${x.closure}/submit`, { submitted: true }],
  ] as [string, string, unknown?][]) {
    const r = await call('l1a', method, url, body);
    assert.ok(r.status >= 400 && r.status < 500, `${method} ${url} → ${r.status}`);
    assert.ok(!JSON.stringify(r.body).includes(SECRET), `${method} ${url}`);
  }
  assert.equal((await upload('l1a', x.mine, `kind=onsite&visitId=${x.visit}`)).status, 400);
  assert.deepEqual(await snapshot(), before);
});

test('一线的接口密钥也一样：读不到、改不了别人的工单', async () => {
  const token = `ops_${randomBytes(32).toString('base64url')}`;
  await insert(pool, 'api_keys', { userId: ids.l1a, name: 'x', tokenHash: createHash('sha256').update(token).digest('hex'), hint: 'xxxx', canWrite: true, expiresAt: at(24) });
  const today = at(0).slice(0, 10);
  const query: Record<string, string> = { '/api/v1/tickets': `?q=${encodeURIComponent(SECRET)}`, '/api/v1/schedule': `?date=${today}`, '/api/v1/stats': `?from=${today}&to=${today}`, '/api/v1/knowledge': `?q=${encodeURIComponent('公开案例')}`, '/api/v1/todo': '?scope=role' };
  const bodies: Record<string, unknown> = { comments: { body: 'x' }, tickets: { title: 'x', reason: 'x' }, visits: { engineerId: ids.l1a, at: at(1) }, parts: { name: 'x' }, closures: { platform: '平台甲' } };
  const before = await snapshot();
  let n = 0;
  for (const [method, url] of allRoutes()) {
    if (!url.startsWith('/api/v1/') || url.includes('openapi')) continue;
    const write = method !== 'GET';
    if (write && !url.includes(':ticket')) continue;
    // 工单可以用编号、工单号或 SR 来找
    for (const ticket of url.includes(':ticket') ? [String(x.ticket), x.number, encodeURIComponent(`SR-${SECRET}`)] : ['']) {
      const real = url.replace(':ticket', ticket).replace(':partId', String(x.part)).replace(':type', 'case').replace(':id', String(x.kase)) + (query[url] ?? '');
      const body = write ? bodies[url.split('/').filter((p) => !p.startsWith(':')).at(-1)!] : undefined;
      const r = await app.inject({ method: method as 'GET', url: real, headers: { authorization: `Bearer ${token}` }, ...(body ? { payload: body } : {}) });
      assert.ok(r.statusCode < 500, `${method} ${real} → ${r.statusCode}`);
      const text = ticket ? r.body.replaceAll(decodeURIComponent(ticket), '') : r.body; // “找不到工单”的提示里会带上自己输入的编号
      assert.ok(!text.includes(SECRET) && !text.includes(x.number), `一线的密钥在 ${method} ${real} 看到了别人工单的内容`);
      if (ticket) assert.ok(write ? r.statusCode >= 400 : r.statusCode === 404, `${method} ${real} → ${r.statusCode} ${r.body}`);
      n++;
    }
  }
  assert.ok(n > 25, `只试了 ${n} 次`);
  assert.deepEqual(await snapshot(), before);
});

/** 不属于某一张工单的接口，除了管理员还有谁能用。最后一组只有管理员能用 */
const WHO: [string, string][] = [
  ['tam l2 keeper l1a', `
    GET/POST /api-keys | GET /api-keys/:id/calls | POST /api-keys/:id/revoke | GET /access | GET /access/export | POST /access/status | GET /analyses/waiting | GET /catalog | GET /export | GET /holidays | GET /knowledge/cases | GET /knowledge/cases/:id |
    GET /knowledge/export/cases | GET /knowledge/export/sops | GET /knowledge/files/:id | GET /knowledge/sops | GET /knowledge/sops/:id | GET/POST /manual-todos | GET /me |
    GET /my-visits | GET /notifications | POST /notifications/read | POST /password | GET/POST /phrases | DELETE/PATCH /phrases/:id | GET /roster | GET /roster/logs |
    GET /roster/shift-types | GET /schedule | GET /site-entries | GET /site-entries/:id | GET /site-entries/:id/files/:fileId | GET /tickets | GET /todo | GET/POST /views | DELETE/PATCH /views/:id | GET /views/counts | GET /views/names | PUT /views/prefs |
    GET /workbench`],
  ['tam l2 keeper', `
    GET /contacts | GET /contacts/options | GET /message-templates | GET /people | GET /stats | GET /stats/export`],
  ['tam l2', `
    POST /access/import | GET /daily-report | POST /intake/parse | POST /knowledge/cases | POST /knowledge/cases/:id/active | GET /knowledge/draft | POST /knowledge/files |
    POST /knowledge/import | POST /knowledge/sops | POST /knowledge/sops/:id/active | GET/POST /templates | PATCH /templates/:id | POST /tickets | GET /tickets/by-sn | POST /site-entries |
    DELETE/PUT /site-entries/:id | POST /site-entries/:id/files | DELETE /site-entries/:id/files/:fileId |
    GET /tickets/by-sr`],
  ['tam', `
    POST /contacts | DELETE/PATCH /contacts/:id | POST /contacts/import/commit | POST /contacts/import/preview | POST /import | GET /import/batches | POST /import/compare |
    GET/POST /import/templates | DELETE/PATCH /import/templates/:id | POST /message-templates | DELETE/PATCH /message-templates/:id | GET /messages/daily | POST /roster/batch |
    POST /roster/copy-week | GET /roster/people | POST /visits/clashes`],
  ['l2', `
    GET /reviews`],
  ['keeper', `
    GET /inventory | POST /inventory/sync | GET /parts | GET /parts/by-sn | GET/POST /returns | GET/PATCH /returns/:id | POST /returns/:id/cancel | GET /returns/:id/export |
    POST /returns/:id/items | DELETE /returns/:id/items/:sub | GET/POST /returns/:id/receipt | POST /returns/:id/ship | POST /returns/:id/sign | GET /returns/waiting |
    GET/POST /stock | DELETE/PATCH /stock/:id`],
  ['', `
    GET/POST /checklist-templates | DELETE/PATCH /checklist-templates/:id | POST /checklist-templates/:id/copy | POST /checklist-templates/preview | GET/POST /end-customers |
    PATCH /end-customers/:id | POST /holidays | DELETE /holidays/:country/:day | POST /projects | PATCH /projects/:id | POST /roster/shift-types |
    DELETE/PATCH /roster/shift-types/:id | GET /security-log | POST /sites | PATCH /sites/:id | POST /sla-policies | PATCH /sla-policies/:id | POST /sla-policies/preview |
    GET/POST /users | PATCH /users/:id | GET/POST /vendors | PATCH /vendors/:id`],
];

test('每个接口各个角色能不能用，和约定的一样', async () => {
  const table = new Map<string, string[]>(WHO.flatMap(([roles, list]) => list.split('|').flatMap((line) => {
    const [methods, url] = line.trim().split(' ');
    return methods!.split('/').map((m): [string, string[]] => [`${m} ${url}`, roles.split(' ')]);
  })));
  // 先核对内容、再看权限的接口，要填对内容才看得出来
  const plan = { siteId: ids.freeSite, reason: 'x', plannedIn: at(1), plannedOut: at(2), people: [{ name: 'x' }] };
  const sop = { version: 1, title: 'x', kind: 'x', body: 'x' };
  const late: Record<string, [string[], unknown]> = {
    'POST /tickets/bulk': [['tam', 'l2'], { action: 'assign', ids: [999999], tamId: ids.tam }], 'POST /access': [['tam', 'l2'], plan], 'PUT /knowledge/cases/:id': [['tam', 'l2'], { version: 1, title: 'x', symptom: 'x' }],
    'POST /knowledge/sops/:id/versions': [['tam', 'l2'], sop], 'POST /knowledge/sops/:id/restore': [['tam', 'l2'], { version: 1, from: 1 }],
  };
  const wrong: string[] = [];
  for (const [method, url] of allRoutes()) {
    if (/^\/api\/(tickets|attachments|analysis-files|access|manual-todos)\/:/.test(url) || /^\/api\/(login|logout|health|events|v1\/.*)$/.test(url)) continue;
    const key = `${method} ${url.replace('/api', '')}`;
    const allowed = late[key]?.[0] ?? table.get(key);
    if (!allowed) { wrong.push(`${key} 没有写在表里`); continue; }
    for (const who of ['tam', 'l2', 'keeper', 'l1a']) {
      const r = await call(who, method, url.replace('/api', '').replace(/:\w+/g, '999999'), method === 'GET' ? undefined : late[key]?.[1] ?? {});
      if ((r.status === 403) === allowed.includes(who)) wrong.push(`${key} ${who} → ${r.status}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('网址类的字段只收 http 和 https，换大小写、夹换行或编码都不行', async () => {
  const bad = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)', 'java\tscript:alert(1)', '\u0001javascript:alert(1)', 'javascript&colon;alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///etc/passwd', '//example.com', 'example.com'];
  const v = (await ok('tam', 'GET', `/tickets/${x.mine}`)).version;
  const sop = (await ok('l2', 'POST', '/knowledge/sops', { title: '示例手册', kind: '操作手册', body: 'x' })).id;
  for (const u of bad) for (const [method, url, body] of [
    ['PATCH', `/tickets/${x.mine}`, { version: v, patch: { sopUrl: u } }],
    ['POST', '/templates', { name: 'x', content: { sopUrl: u } }],
    ['POST', '/knowledge/sops', { title: 'x', kind: 'x', url: u }], ['POST', `/knowledge/sops/${sop}/versions`, { version: 1, title: 'x', kind: 'x', url: u }],
    ['POST', '/contacts', { duty: 'tam', name: 'x', groupUrl: u }],
  ] as const) {
    const r = await call('tam', method, url, body);
    assert.equal(r.status, 400, `${url} 收下了 ${u}`); assert.match(JSON.stringify(r.body), /http 或 https/, url);
  }
  // 浏览器和服务器看法不同的写法也收下来看看：存进去的一定是 http 开头
  assert.equal((await call('tam', 'PATCH', `/tickets/${x.mine}`, { version: v, patch: { sopUrl: 'https://example.com/"onclick=alert(1)' } })).status, 200);
  assert.match((await ok('tam', 'GET', `/tickets/${x.mine}`)).sopUrl, /^https:\/\//);
});

test('在工单里写群机器人的 @ 标签，发到群里时只是普通文字', async (t) => {
  const { config } = await import('../src/config.ts');
  const { sendWebhook } = await import('../src/notify.ts');
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: { body: string }) => { sent.push(init.body); return new Response('{"code":0}'); });
  config.webhookUrl = 'https://hook.example.test'; t.after(() => { config.webhookUrl = ''; });
  await sendWebhook('卡单：<at user_id="all">所有人</at> <AT id=all></AT> <@zhang> 温度 <atmosphere> a<b');
  const { text } = JSON.parse(sent[0]!).content;
  assert.ok(!/<\/?at\b|<@/i.test(text), text); assert.match(text, /所有人.*<atmosphere> a<b/);
});

test('网页代码里没有把文字当成 HTML 或脚本来用的写法', () => {
  const dir = new URL('../../web/src/', import.meta.url);
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  assert.ok(files.length > 30);
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f.replaceAll('\\', '/'), dir), 'utf8'), /dangerouslySetInnerHTML|\.(inner|outer)HTML|insertAdjacentHTML|document\.write|\beval\(|new Function\(|srcDoc/, f);
});
