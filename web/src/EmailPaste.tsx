import { useState } from 'react';
import { Link } from 'react-router';
import { useAction } from './api.ts';
import { fromInput, STATUS, toInput } from './format.ts';
import { Button, Check, ErrorNote } from './ui.tsx';

// 模块 C：粘贴报修邮件识别。接口约定与验收标准见 docs/modules/C-email-intake.md
export interface EmailDraft {
  sr?: string; customerNo?: string; title?: string; description?: string; deviceSn?: string; deviceModel?: string;
  room?: string; rack?: string; uPosition?: string; faultPosition?: string; contact?: string; sopUrl?: string;
  /** ISO 时间，带时区 */
  reportedAt?: string;
  siteId?: number; projectId?: number;
}

interface ParsedField { field: string; value: string; line: number }
interface ExistingTicket { id: number; number: string; title: string; status: string }
interface ParseResult {
  fields: ParsedField[];
  warnings: string[];
  siteId: number | null;
  existing: ExistingTicket | null;
}

interface DraftItem {
  field: string;
  value: string;
  line: number;
  checked: boolean;
}

const LABELS: Record<string, string> = {
  sr: '厂商工单号 (SR)',
  customerNo: '客户工单号',
  title: '工单标题',
  site: '机房',
  room: '包间',
  rack: '机柜',
  uPosition: 'U位',
  deviceSn: '设备 SN',
  deviceModel: '设备型号',
  faultPosition: '故障部件位置',
  contact: '联系人',
  reportedAt: '报修时间',
  sopUrl: 'SOP 链接',
  description: '故障描述',
};

const IMPORTANT_FIELDS: { key: string; label: string }[] = [
  { key: 'sr', label: 'SR' },
  { key: 'site', label: '机房' },
  { key: 'deviceSn', label: 'SN' },
];

/** 建单页把它放在最上方。识别并由用户核对后，调用 onFill 把结果填进表单。 */
export function EmailPaste({ onFill }: { onFill: (draft: EmailDraft) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [result, setResult] = useState<ParseResult | null>(null);
  const [items, setItems] = useState<DraftItem[]>([]);
  const action = useAction();

  const handleParse = async () => {
    const res = (await action.run('POST', '/intake/parse', { text })) as ParseResult | undefined;
    if (!res) return;
    setResult(res);
    setItems(
      res.fields.map((f) => ({
        field: f.field,
        value: f.field === 'reportedAt' ? toInput(f.value) : f.value,
        line: f.line,
        checked: true,
      })),
    );
  };

  const handleClear = () => {
    setText('');
    setResult(null);
    setItems([]);
    action.reset();
  };

  const handleFill = () => {
    if (!result) return;
    const draft: EmailDraft = {};
    for (const item of items) {
      if (!item.checked) continue;
      const val = item.value.trim();
      if (!val) continue;
      if (item.field === 'site') {
        if (result.siteId !== null) draft.siteId = result.siteId;
      } else if (item.field === 'reportedAt') {
        const iso = fromInput(val);
        if (iso) draft.reportedAt = iso;
      } else {
        (draft as Record<string, string | number | undefined>)[item.field] = val;
      }
    }
    onFill(draft);
    setOpen(false);
  };

  const updateItem = (idx: number, patch: Partial<DraftItem>) => {
    setItems((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };

  const missingImportant = result
    ? IMPORTANT_FIELDS.filter((f) => !result.fields.some((x) => x.field === f.key))
    : [];
  const hasSiteText = !!result?.fields.some((x) => x.field === 'site');

  return (
    <section className="panel stack">
      <div className="row spread">
        <div>
          <h2>粘贴邮件识别</h2>
          <p className="dim">粘贴报修邮件或表格内容，识别后核对再填入建单表单。</p>
        </div>
        <Button kind={open ? 'quiet' : 'plain'} aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '粘贴邮件识别'}
        </Button>
      </div>

      {open && (
        <div className="stack">
          <div className="field">
            <label htmlFor="email-paste-input">邮件或消息内容</label>
            <textarea
              id="email-paste-input"
              rows={7}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="粘贴包含标签的报修邮件内容，例如：&#10;SR：SR-DEMO-1&#10;机房：示例机房一&#10;SN：SN-DEMO-001"
            />
          </div>

          <div className="row">
            <Button kind="primary" busy={action.busy} disabled={!text.trim()} onClick={() => void handleParse()}>
              {action.busy ? '识别中…' : '识别'}
            </Button>
            <Button kind="quiet" disabled={action.busy || (!text && !result)} onClick={handleClear}>
              清空
            </Button>
          </div>

          <ErrorNote error={action.error} />

          {result && (
            <div className="stack">
              {result.existing && (
                <div className="note warn" role="alert">
                  <div>
                    <strong>该 SR 已有工单：{result.existing.number}</strong>
                    <span className="dim">（{STATUS[result.existing.status] ?? result.existing.status}）</span>
                    <div>{result.existing.title}</div>
                  </div>
                  <Link className="btn primary" to={`/tickets/${result.existing.id}`}>打开原工单</Link>
                </div>
              )}

              {result.warnings.length > 0 && (
                <div className="note warn" role="status">
                  <ul className="stack" style={{ gap: 4 }}>
                    {result.warnings.map((w, i) => <li key={i}>{w}</li>)}
                  </ul>
                </div>
              )}

              {missingImportant.length > 0 && (
                <div className="note" role="status">
                  <span>未识别到以下重要字段，请建单后手动补全：{missingImportant.map((m) => m.label).join('、')}。</span>
                </div>
              )}

              {items.length === 0 ? (
                <div className="empty">没有识别出带标签的字段，请确认邮件格式或手动填写表单。</div>
              ) : (
                <div className="stack">
                  {items.map((item, idx) => (
                    <div key={`${item.field}-${idx}`} className="field" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
                      <div className="row spread">
                        <Check
                          checked={item.checked}
                          onChange={(e) => updateItem(idx, { checked: e.target.checked })}
                          label={<strong>{LABELS[item.field] ?? item.field}</strong>}
                        />
                        <span className="tag mute">第 {item.line} 行</span>
                      </div>
                      {item.field === 'description' ? (
                        <textarea
                          rows={3}
                          value={item.value}
                          disabled={!item.checked}
                          onChange={(e) => updateItem(idx, { value: e.target.value })}
                          aria-label={LABELS[item.field] ?? item.field}
                        />
                      ) : item.field === 'reportedAt' ? (
                        <input
                          type="datetime-local"
                          value={item.value}
                          disabled={!item.checked}
                          onChange={(e) => updateItem(idx, { value: e.target.value })}
                          aria-label={LABELS[item.field] ?? item.field}
                        />
                      ) : (
                        <input
                          type="text"
                          value={item.value}
                          disabled={!item.checked}
                          onChange={(e) => updateItem(idx, { value: e.target.value })}
                          aria-label={LABELS[item.field] ?? item.field}
                        />
                      )}
                      {item.field === 'site' && hasSiteText && result.siteId === null && (
                        <span className="hint">未唯一匹配到系统里的机房，请填入后手动选择机房。</span>
                      )}
                      {item.field === 'site' && result.siteId !== null && (
                        <span className="hint">已匹配到系统机房，填入后会自动选中。</span>
                      )}
                    </div>
                  ))}

                  <div className="actions">
                    <Button kind="primary" onClick={handleFill} disabled={!items.some((i) => i.checked && i.value.trim())}>
                      填入表单
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
