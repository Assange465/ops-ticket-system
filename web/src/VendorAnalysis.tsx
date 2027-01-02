import { useState } from 'react';
import { useAction, useApi } from './api.ts';
import { Form, ReasonDialog, timeOr, useFields } from './form.tsx';
import { fmt, since, span } from './format.ts';
import { UploadFiles } from './Photos.tsx';
import { Area, Button, Check, Dialog, Input, Select } from './ui.tsx';

const NEXT = { recovered: '已恢复', retry: '按意见重新处理', need_part: '需要补备件', more_logs: '还要更多日志' } as const;
const STATE: Record<string, [string, string]> = { waiting: ['等厂商回复', 'warn'], answered: ['厂商已回复', 'ok'], cancelled: ['已取消', ''] };
const size = (n: number) => (n < 1024 ** 2 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);

/**
 * 现场恢复不了时，把日志交给厂商分析，记下在等谁、等了多久、结论是什么。
 * 有记录或有人在现场时才显示，平时不占位置。
 */
export function VendorAnalysis({ t }: { t: any }) {
  const { data } = useApi<{ canSubmit: boolean; rows: any[] }>(`/tickets/${t.id}/analyses`);
  const [dialog, setDialog] = useState<'new' | { answer: any } | { cancel: any } | null>(null);
  const visit = t.visits.filter((v: any) => v.status === 'in_progress').at(-1);
  if (!data || (!data.rows.length && !(visit && data.canSubmit))) return null;
  const close = () => setDialog(null);
  return (
    <section className="panel"><header><h2>厂商分析</h2>{data.canSubmit && <Button onClick={() => setDialog('new')}>提交厂商分析</Button>}</header>
      {!data.rows.length && <p className="dim">现场恢复不了、要把日志交给厂商看时用。不用一直等，可以先离场，选“需要再次上门”。</p>}
      <ul className="lines">{[...data.rows].reverse().map((a) => (
        <li key={a.id}><div className="stack tight">
          <div><b>第 {a.seq} 次</b> <span className={`tag ${STATE[a.status]![1]}`}>{STATE[a.status]![0]}</span>{a.nextStep && <span className="tag">{NEXT[a.nextStep as keyof typeof NEXT]}{a.requestedPartName && `：${a.requestedPartName}`}</span>}{' '}
            <small>{a.status === 'waiting' ? `等了 ${since(a.submittedAt)}` : a.answeredAt && `用了 ${span(Date.parse(a.answeredAt) - Date.parse(a.submittedAt))}`}</small></div>
          <div><small>{[a.vendorCaseNo && `案例号 ${a.vendorCaseNo}`, `${a.submittedByName ?? ''} ${fmt(a.submittedAt)} 提交`, !a.canCollectLogs && `收不了日志：${a.noLogReason}`].filter(Boolean).join('，')}</small></div>
          <p className="pre">{a.problem}</p>
          {a.conclusion && <p className="pre"><b>结论：</b>{a.conclusion} <small>{a.answeredByName} {fmt(a.answeredAt)}</small></p>}
          {a.files.length > 0 && <ul>{a.files.map((f: any) => <li key={f.id}><a href={`/api/analysis-files/${f.id}`} {...(f.mime.startsWith('image/') ? { target: '_blank', rel: 'noreferrer' } : { download: f.filename })}>{f.filename}</a> <small>{size(f.size)}</small></li>)}</ul>}
          {a.canUpload && a.status === 'waiting' && <><UploadFiles url={`/tickets/${t.id}/analyses/${a.id}/files`} accept=".txt,.log,.csv,.json,.zip,.gz,.tgz,.jpg,.jpeg,.png,.pdf" label="上传日志" /><small className="dim">日志里可能有密码和内部地址，只发给需要的人。单个文件最多 50 MB。</small></>}</div>
          {a.canAnswer && <div className="row"><Button kind="primary" onClick={() => setDialog({ answer: a })}>登记厂商回复</Button><Button kind="quiet" onClick={() => setDialog({ cancel: a })}>不等了</Button></div>}</li>))}</ul>
      {dialog === 'new' && <NewDialog t={t} visitId={visit?.id ?? null} last={data.rows.at(-1)?.vendorCaseNo} onClose={close} />}
      {dialog && dialog !== 'new' && 'answer' in dialog && <AnswerDialog t={t} a={dialog.answer} onClose={close} />}
      {dialog && dialog !== 'new' && 'cancel' in dialog && <ReasonDialog title="取消这次分析" submit="取消这次分析" danger url={`/tickets/${t.id}/analyses/${dialog.cancel.id}/cancel`} done="已取消" onClose={close} />}
    </section>
  );
}

function NewDialog({ t, visitId, last, onClose }: { t: any; visitId: number | null; last?: string; onClose: () => void }) {
  const a = useAction('已提交，可以接着上传日志');
  const { v, bind, check } = useFields({ problem: '', vendorCaseNo: last ?? '', canCollectLogs: true, noLogReason: '', at: '' });
  return (
    <Dialog title="提交厂商分析" onClose={onClose}>
      <Form submit="提交" busy={a.busy} error={a.error} onSubmit={async () => {
        if (await a.run('POST', `/tickets/${t.id}/analyses`, { visitId, problem: v.problem, vendorCaseNo: v.vendorCaseNo, canCollectLogs: v.canCollectLogs, ...(v.canCollectLogs ? {} : { noLogReason: v.noLogReason }), submittedAt: timeOr(v.at) })) onClose();
      }}>
        <Area label="问题描述" required maxLength={5000} hint="现象、已经试过什么、要厂商确认什么" autoFocus {...bind('problem')} />
        <Input label="厂商案例号" maxLength={100} {...bind('vendorCaseNo')} />
        <Check label="能收集日志" {...check('canCollectLogs')} />
        {!v.canCollectLogs && <Area label="收不了日志的原因" required maxLength={1000} {...bind('noLogReason')} />}
        <details><summary>提交时间不是现在</summary><Input label="提交时间" type="datetime-local" {...bind('at')} /></details>
      </Form>
    </Dialog>
  );
}

function AnswerDialog({ t, a: row, onClose }: { t: any; a: any; onClose: () => void }) {
  const a = useAction('已登记');
  const { v, set, bind } = useFields({ conclusion: '', nextStep: '', at: '', nextProblem: '', name: '', pn: '', qty: 1, deliverTo: 'warehouse' });
  const part = v.nextStep === 'need_part';
  return (
    <Dialog title="登记厂商回复" onClose={onClose}>
      <Form submit={part ? '保存并申请备件' : '保存'} busy={a.busy} error={a.error} onSubmit={async () => {
        if (await a.run('POST', `/tickets/${t.id}/analyses/${row.id}/answer`, {
          conclusion: v.conclusion, nextStep: v.nextStep, answeredAt: timeOr(v.at),
          ...(part ? { part: { name: v.name, pn: v.pn, qty: Number(v.qty), deliverTo: v.deliverTo } } : v.nextStep === 'more_logs' ? { nextProblem: v.nextProblem } : {}),
        })) onClose();
      }}>
        <Area label="厂商的结论" required maxLength={5000} autoFocus {...bind('conclusion')} />
        <fieldset><legend>下一步</legend><div className="choice">{Object.entries(NEXT).map(([k, label]) => <label key={k}><input type="radio" name="next" required value={k} checked={v.nextStep === k} onChange={() => set({ nextStep: k })} />{label}</label>)}</div></fieldset>
        {part && <div className="form-grid"><Input label="备件名称" required maxLength={100} {...bind('name')} /><Input label="PN" maxLength={100} {...bind('pn')} /><Input label="数量" type="number" min={1} max={999} required {...bind('qty')} />
          <Select label="送到" {...bind('deliverTo')}><option value="warehouse">备件仓</option><option value="site">直接送机房</option></Select></div>}
        {v.nextStep === 'more_logs' && <Area label="还要哪些日志" maxLength={5000} hint="保存后自动开始下一次分析，案例号不变" {...bind('nextProblem')} />}
        <details><summary>回复时间不是现在</summary><Input label="回复时间" type="datetime-local" {...bind('at')} /></details>
      </Form>
    </Dialog>
  );
}
