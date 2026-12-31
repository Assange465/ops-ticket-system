// API 和 AI 接入：建密钥、看接入方法、看用过哪些操作。密钥只在新建后显示一次。
import { useState } from 'react';
import { Link } from 'react-router';
import { useAction, useApi } from '../api.ts';
import { fmt } from '../format.ts';
import { Form, useFields } from '../form.tsx';
import { useSession } from '../session.tsx';
import { Button, Check, Dialog, Empty, Input, Loading, Select, toast } from '../ui.tsx';
import { copyText } from '../copy.ts';

interface Key { id: number; userId: number; userName: string; name: string; hint: string; canWrite: boolean; expiresAt: string; lastUsedAt: string | null; lastUsedIp: string | null; revokedAt: string | null; createdAt: string; live: boolean }
interface Op { name: string; title: string; write: boolean }
interface Data { access: 'off' | 'read' | 'write'; publicUrl: string; rows: Key[]; operations: Op[] }

const SAMPLE = 'ops_换成你的密钥';

export function ApiAccess() {
  const s = useSession();
  const [all, setAll] = useState(false);
  const [creating, setCreating] = useState(false);
  const { data, error, refetch } = useApi<Data>(`/api-keys${all ? '?all=1' : ''}`, { keep: true });
  if (!data) return <Loading error={error} retry={() => refetch()} />;
  const base = data.publicUrl || location.origin;
  const off = data.access === 'off';
  const titles = (write: boolean) => data.operations.filter((o) => o.write === write).map((o) => o.title).join('，');
  return (
    <div className="stack">
      <div className="head"><h1>API 和 AI 接入</h1>{!off && <Button kind="primary" onClick={() => setCreating(true)}>新建密钥</Button>}</div>
      <p className="dim">让 Claude Code、Codex 等 AI 工具，或者你自己写的程序，代你查单和处理工单。它们能看到和能做的，不会超过你在网页上的权限。</p>
      {off && <div className="note warn">管理员关闭了接口，已有的密钥都不能用。</div>}
      {data.access === 'read' && <div className="note">管理员只开放了查看，所有密钥都不能修改数据。</div>}
      {!off && base.startsWith('http:') && !/^http:\/\/(localhost|127\.)/.test(base) && <div className="note warn">网站现在没有加密，密钥在网络上可能被别人截取。请先配好 https 再使用。</div>}

      <section className="panel">
        <header><h2>{all ? '所有人的密钥' : '我的密钥'}</h2>{s.can.manage && <Check label="看所有人的" checked={all} onChange={(e) => setAll(e.target.checked)} />}</header>
        {data.rows.length ? <ul className="lines">{data.rows.map((k) => <KeyRow key={k.id} k={k} owner={all} />)}</ul> : <Empty>还没有密钥。新建一个，就能把 AI 工具接进来。</Empty>}
      </section>

      {!off && <section className="panel stack"><h2>接入方法</h2><Setup base={base} token={SAMPLE} /></section>}

      <section className="panel stack">
        <h2>能做什么</h2>
        <p><b>查看：</b>{titles(false)}。</p>
        {titles(true) && <p><b>修改（新建密钥时勾选“允许修改”才能用）：</b>{titles(true)}。</p>}
        <p className="dim">结单、取消工单、审核、现场登记和入室登记没有开放，要在网页上做。电话和证件号码只给末四位。{!off && <>每个操作的参数见<a href="/api/v1/openapi.json" target="_blank" rel="noreferrer">接口文档</a>。</>}</p>
      </section>
      {creating && <Create access={data.access} base={base} onClose={() => setCreating(false)} />}
    </div>
  );
}

function KeyRow({ k, owner }: { k: Key; owner: boolean }) {
  const a = useAction('密钥已吊销，马上失效');
  const [asking, setAsking] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <li>
      <div>
        <b>{k.name}</b> {k.live ? <span className={`tag ${k.canWrite ? 'warn' : 'info'}`}>{k.canWrite ? '可以修改' : '只能查看'}</span> : <span className="tag mute">{k.revokedAt ? '已吊销' : '已过期'}</span>}
        <p className="dim">{owner && `${k.userName}，`}末四位 {k.hint}，{k.live ? `${fmt(k.expiresAt)} 到期` : k.revokedAt ? `${fmt(k.revokedAt)} 吊销` : `${fmt(k.expiresAt)} 过期`}，{k.lastUsedAt ? `上次使用 ${fmt(k.lastUsedAt)}（${k.lastUsedIp}）` : '还没有用过'}</p>
      </div>
      <div className="row">
        {asking ? <><small>用它的工具会马上断开，确定吊销？</small><Button kind="danger" busy={a.busy} onClick={async () => { if (await a.run('POST', `/api-keys/${k.id}/revoke`, {})) setAsking(false); }}>吊销</Button><Button onClick={() => setAsking(false)}>不吊销</Button></>
          : <><Button kind="quiet" onClick={() => setOpen(true)}>使用记录</Button>{k.live && <Button kind="quiet" onClick={() => setAsking(true)}>吊销</Button>}</>}
      </div>
      {open && <Calls k={k} onClose={() => setOpen(false)} />}
    </li>
  );
}

const WHY: Record<string, string> = { read_only_key: '密钥只能查看', forbidden: '没有权限', not_found: '没有找到', bad_request: '参数不对', internal: '服务器出错' };
function Calls({ k, onClose }: { k: Key; onClose: () => void }) {
  const { data, error, refetch } = useApi<{ rows: any[] }>(`/api-keys/${k.id}/calls`);
  const names = useApi<Data>('/api-keys').data?.operations;
  return (
    <Dialog title={`“${k.name}”的使用记录`} onClose={onClose} dirty={false}>
      {!data ? <Loading error={error} retry={() => refetch()} /> : !data.rows.length ? <Empty>最近 90 天没有用过</Empty> : (
        <><p className="dim">最近 {data.rows.length} 次，记录保留 90 天。</p>
          <ul className="lines">{data.rows.map((c) => (
            <li key={c.id}><div>{names?.find((o) => o.name === c.operation)?.title ?? c.operation}{c.number && <> <Link to={`/tickets/${c.ticketId}`}>{c.number}</Link></>} <small>{fmt(c.createdAt)}，{c.channel === 'mcp' ? 'MCP' : 'API'}</small></div>
              {c.error && <span className="tag bad">没有成功：{WHY[c.error] ?? '和当时的情况冲突'}</span>}</li>))}</ul></>
      )}
    </Dialog>
  );
}

function Create({ access, base, onClose }: { access: string; base: string; onClose: () => void }) {
  const a = useAction();
  const { v, bind, check } = useFields({ name: '', days: '90', password: '' });
  const [token, setToken] = useState('');
  if (token) return (
    <Dialog title="密钥已建好" wide dirty={false} onClose={onClose}>
      <div className="stack">
        <div className="note warn">请现在复制保存，关掉这个窗口后就看不到了。有了它就能用你的身份访问系统，不要发到群里，也不要写进代码仓库。</div>
        <Code text={token} label="密钥" />
        <h3>接入方法</h3>
        <Setup base={base} token={token} />
        <div className="actions"><Button kind="primary" onClick={onClose}>已保存，关闭</Button></div>
      </div>
    </Dialog>
  );
  return (
    <Dialog title="新建密钥" onClose={onClose}>
      <Form submit="新建" busy={a.busy} error={a.error} onSubmit={async () => {
        const r = await a.run('POST', '/api-keys', { name: v.name, write: !!v.write, days: Number(v.days), password: v.password });
        if (r) setToken(r.token);
      }}>
        <Input label="名称" required maxLength={50} autoFocus placeholder="例如 我电脑上的 Claude Code" hint="每个工具单独建一个，不用时可以单独吊销。" {...bind('name')} />
        {access === 'write' && <Check label={<>允许修改<small className="block">不勾选时只能查看。勾选后可以建单、派人、申请备件和写处理记录，同事会马上收到通知。</small></>} {...check('write')} />}
        <Select label="有效期" {...bind('days')}><option value="30">30 天</option><option value="90">90 天</option><option value="180">180 天</option><option value="365">365 天</option></Select>
        <Input label="你的登录密码" type="password" required autoComplete="current-password" hint="确认是你本人在操作。" {...bind('password')} />
      </Form>
    </Dialog>
  );
}

/** 每种工具一份可以直接粘贴的配置 */
function Setup({ base, token }: { base: string; token: string }) {
  const [tool, setTool] = useState('claude');
  const mcp = `${base}/mcp`;
  const auth = `Bearer ${token}`;
  const json = (server: object) => JSON.stringify({ mcpServers: { ops: server } }, null, 2);
  const TOOLS: Record<string, [string, [string, string][]]> = {
    claude: ['Claude Code', [['在终端运行', `claude mcp add --transport http --scope user ops ${mcp} --header "Authorization: ${auth}"`]]],
    codex: ['Codex', [['加到 ~/.codex/config.toml 的末尾', `[mcp_servers.ops]\nurl = "${mcp}"\nhttp_headers = { "Authorization" = "${auth}" }\ndefault_tools_approval_mode = "writes"`]]],
    agy: ['Antigravity', [['加到 ~/.gemini/config/mcp_config.json', json({ serverUrl: mcp, headers: { Authorization: auth } })]]],
    cursor: ['Cursor', [['加到 ~/.cursor/mcp.json', json({ url: mcp, headers: { Authorization: auth } })]]],
    other: ['其他工具和程序', [
      ['支持 MCP 的工具，传输方式选 Streamable HTTP，地址填', mcp], ['请求头填', `Authorization: ${auth}`],
      ['支持导入 OpenAPI 的平台，填这个文档地址，认证方式选 Bearer', `${base}/api/v1/openapi.json`],
      ['自己写程序，先试这一条', `curl -H "Authorization: ${auth}" "${base}/api/v1/tickets?open=true"`],
    ]],
  };
  return (
    <div className="stack">
      <div className="tabs" role="tablist" aria-label="工具">{Object.entries(TOOLS).map(([id, [name]]) => <button key={id} type="button" role="tab" aria-selected={tool === id} onClick={() => setTool(id)}>{name}</button>)}</div>
      {TOOLS[tool][1].map(([label, text]) => <Code key={label} label={label} text={text} />)}
      {tool !== 'other' && <p className="dim">接好以后重新打开工具，问一句“现在有哪些工单快超时了”试试。</p>}
    </div>
  );
}

function Code({ label, text }: { label: string; text: string }) {
  const copy = async () => { try { await copyText(text); toast('已复制'); } catch { toast('浏览器不允许自动复制，请选中文字手动复制'); } };
  return <div><div className="row spread"><small>{label}</small><Button kind="quiet" onClick={copy} aria-label={`复制：${label}`}>复制</Button></div><pre className="code" tabIndex={0}>{text}</pre></div>;
}
