import { useEffect, useRef, useState } from 'react';
import { useAction, useApi } from './api.ts';
import { fmt } from './format.ts';
import type { TicketContactsData } from './TicketContacts.tsx';
import { Button, Check, Dialog, ErrorNote, Input, Loading, Select, toast } from './ui.tsx';
import { copyText } from './copy.ts';

interface TemplateChoice {
  id: number;
  name: string;
  purpose: string;
  includeSensitive: boolean;
  matched: boolean;
}

interface GeneratedMessage {
  ticketId: number;
  visitId: number | null;
  templateId: number | null;
  templateName: string | null;
  purpose: string | null;
  includeSensitive: boolean;
  text: string;
  templates: TemplateChoice[];
}

interface MessageLogRow {
  id: number;
  ticketId: number;
  visitId: number | null;
  templateId: number | null;
  templateName: string;
  target: string;
  sentByName: string | null;
  sentAt: string;
}

export function MessageDialog({
  ticketId,
  visitId,
  onClose,
}: {
  ticketId: number;
  visitId?: number;
  onClose: () => void;
}) {
  const [templateId, setTemplateId] = useState<string>('');
  const [sensitiveOverride, setSensitiveOverride] = useState<boolean | null>(null);
  const [draft, setDraft] = useState('');
  const [edited, setEdited] = useState(false);
  const [copyFallback, setCopyFallback] = useState(false);
  const [target, setTarget] = useState('');
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const qs = new URLSearchParams();
  if (templateId) qs.set('templateId', templateId);
  if (visitId != null) qs.set('visitId', String(visitId));
  if (sensitiveOverride !== null) qs.set('includeSensitive', sensitiveOverride ? 'true' : 'false');
  const query = qs.toString();

  const msgQuery = useApi<GeneratedMessage>(`/tickets/${ticketId}/messages${query ? `?${query}` : ''}`, { keep: true });
  const logQuery = useApi<{ rows: MessageLogRow[] }>(`/tickets/${ticketId}/message-logs`);
  const contacts = useApi<TicketContactsData>(`/tickets/${ticketId}/contacts`).data;
  const places = [...new Set(contacts?.groups.flatMap((g) => g.contacts.map((c) => `${c.channel}：${c.contactValue}`)) ?? [])];
  const recordAction = useAction('已记为发送记录');

  const data = msgQuery.data;

  useEffect(() => {
    if (!data) return;
    setDraft(data.text);
    setEdited(false);
    setCopyFallback(false);
  }, [data?.templateId, data?.includeSensitive, data?.text]);

  const effectiveTemplateId = templateId || (data?.templateId ? String(data.templateId) : '');
  const effectiveSensitive = sensitiveOverride !== null ? sensitiveOverride : Boolean(data?.includeSensitive);
  const matchedChoices = (data?.templates ?? []).filter((t) => t.matched);
  const otherChoices = (data?.templates ?? []).filter((t) => !t.matched);

  const copyMessage = async () => {
    setCopyFallback(false);
    try {
      await copyText(draft);
      toast('消息内容已复制，请粘贴到外部沟通工具发送');
    } catch {
      setCopyFallback(true);
      if (areaRef.current) {
        areaRef.current.focus();
        areaRef.current.select();
      }
      toast('浏览器不允许自动复制，已选中全文请手动复制');
    }
  };

  const recordSent = async () => {
    if (!target.trim()) return;
    const tplName = data?.templateName ?? '手工消息';
    const res = await recordAction.run('POST', `/tickets/${ticketId}/message-logs`, {
      templateId: data?.templateId ?? null,
      templateName: tplName,
      target: target.trim(),
      visitId: visitId ?? data?.visitId ?? null,
    });
    if (res) {
      setTarget('');
      void logQuery.refetch();
    }
  };

  return (
    <Dialog title="生成对外消息" wide dirty={edited || target.trim().length > 0} onClose={onClose}>
      <div className="stack">
        <div className="note">
          <span>只生成文字，不会自动发送。下面的内容可以先改再复制，不影响模板。</span>
        </div>

        {!data && <Loading error={msgQuery.error} retry={msgQuery.refetch} />}
        {data && (
          <>
            <div className="form-grid">
              <Select
                label="选择模板"
                value={effectiveTemplateId}
                onChange={(e) => {
                  setTemplateId(e.target.value);
                  setSensitiveOverride(null);
                }}
              >
                {!data.templates.length && <option value="">还没有启用的消息模板</option>}
                {matchedChoices.length > 0 && (
                  <optgroup label="适用此工单的模板">
                    {matchedChoices.map((t) => (
                      <option key={t.id} value={t.id}>
                        【{t.purpose}】{t.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {otherChoices.length > 0 && (
                  <optgroup label="其他模板">
                    {otherChoices.map((t) => (
                      <option key={t.id} value={t.id}>
                        【{t.purpose}】{t.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </Select>
              <div className="field" style={{ alignSelf: 'end' }}>
                <Check
                  label="包含敏感内容（SR、设备 SN、最终客户、人员姓名、备件 SN 与取件人）"
                  checked={effectiveSensitive}
                  onChange={(e) => setSensitiveOverride(e.target.checked)}
                />
              </div>
            </div>

            <ErrorNote error={msgQuery.error} />

            <div className="field wide">
              <label htmlFor="message-dialog-draft">生成的消息内容</label>
              <textarea
                id="message-dialog-draft"
                ref={areaRef}
                rows={10}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setEdited(true);
                }}
                placeholder="请选择模板生成内容"
              />
              {edited && (
                <div className="hint">
                  你已手工修改了本次内容。
                  <Button
                    kind="quiet"
                    onClick={() => {
                      setDraft(data.text);
                      setEdited(false);
                    }}
                  >
                    恢复模板生成内容
                  </Button>
                </div>
              )}
            </div>

            {copyFallback && (
              <div className="note warn" role="alert">
                <span>浏览器不允许自动复制，已为你选中文本框里的全部内容，请按 Ctrl+C 或长按手动复制。</span>
              </div>
            )}

            <div className="row">
              <Button kind="primary" disabled={!draft} onClick={() => void copyMessage()}>
                复制内容
              </Button>
            </div>

            <fieldset>
              <legend>记为已发送（仅记录发送人与对象，不保存消息正文）</legend>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void recordSent();
                }}
              >
                <Input
                  label="发到哪里"
                  required
                  maxLength={200}
                  list="message-places"
                  placeholder="例如：新加坡片区运维群、厂商服务台邮件"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                />
                <datalist id="message-places">{places.map((x) => <option key={x} value={x} />)}</datalist>
                <ErrorNote error={recordAction.error} />
                <div className="actions">
                  <Button type="submit" busy={recordAction.busy} disabled={!target.trim()}>
                    记为已发送
                  </Button>
                </div>
              </form>
            </fieldset>
          </>
        )}

        <section className="stack tight">
          <h3>已发送记录</h3>
          {logQuery.isLoading && <p className="dim">正在读取发送记录…</p>}
          <ErrorNote error={logQuery.error} />
          {logQuery.data && !logQuery.data.rows.length && (
            <p className="dim">这张工单还没有登记过对外发送记录。</p>
          )}
          {logQuery.data && logQuery.data.rows.length > 0 && (
            <ul className="lines">
              {logQuery.data.rows.map((log) => (
                <li key={log.id}>
                  <div>
                    <b>{log.templateName}</b> → <span>{log.target}</span>
                    <div>
                      <small>{log.sentByName ?? '系统'} 于 {fmt(log.sentAt)} 登记</small>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Dialog>
  );
}
