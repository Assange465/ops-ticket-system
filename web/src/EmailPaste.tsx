// 模块 C：粘贴报修邮件识别。接口约定与验收标准见 docs/modules/C-email-intake.md
export interface EmailDraft {
  sr?: string; customerNo?: string; title?: string; description?: string; deviceSn?: string; deviceModel?: string;
  room?: string; rack?: string; uPosition?: string; faultPosition?: string; contact?: string; sopUrl?: string;
  /** ISO 时间，带时区 */
  reportedAt?: string;
  siteId?: number; projectId?: number;
}
/** 建单页把它放在最上方。识别并由用户核对后，调用 onFill 把结果填进表单。 */
export function EmailPaste(_props: { onFill: (draft: EmailDraft) => void }) {
  return null;
}
