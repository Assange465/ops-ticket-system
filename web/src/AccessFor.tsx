import { useState, type ReactNode } from 'react';
import { useApi } from './api.ts';
import { range, SelfButton, StatusTag, type AccessRequest } from './pages/access/common.tsx';
import { AccessDetail, AccessForm, type Prefill } from './pages/access/forms.tsx';
import { Button, ErrorNote } from './ui.tsx';

/** 工单页：关联的入室登记和进展，点按钮就是填好的表单。不影响工单状态 */
export function AccessFor({ ticketId, brief }: { ticketId: number; brief?: boolean }) {
  const { data, error } = useApi<{ canEdit: boolean; rows: AccessRequest[]; prefill: Prefill }>(`/tickets/${ticketId}/access`);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
  if (!data) return error && !brief ? <section className="panel"><h2>入室登记</h2><ErrorNote error={error} /></section> : null;
  if (!data.rows.length && (brief || !data.canEdit)) return null;
  const form = (r: AccessRequest, copy: boolean) => setDialog(<AccessForm copy={copy} edit={copy ? undefined : { id: r.id, version: r.version }}
    init={{ ...r, people: r.people.map(({ id, userId, name, company, personal }) => ({ ...(copy ? { copyFrom: id } : { id }), userId, name, company, personal })) }} onClose={close} />);
  const list = (
    <ul className="lines">{data.rows.map((r) => {
      const zone = r.timezone ?? undefined;
      const groups = [...new Set(r.people.map((p) => p.status))];
      return (
        <li key={r.id}><div>{brief && '入室 '}{range(r, zone)}
          {groups.map((st) => <div key={st}><StatusTag value={st} /> <small>{r.people.filter((p) => p.status === st).map((p) => p.name).join('、')}</small></div>)}</div>
          <div className="row"><SelfButton r={r} />{!brief && <Button kind="quiet" onClick={() => setDialog(<AccessDetail id={r.id} onClose={close} onEdit={form} />)}>详情</Button>}</div></li>);
    })}</ul>);
  if (brief) return list;
  return (
    <section className="panel"><header><h2>入室登记</h2>{data.canEdit && <Button kind="quiet" onClick={() => setDialog(<AccessForm init={data.prefill} onClose={close} />)}>{data.rows.length ? '再登记一批' : '入室登记'}</Button>}</header>
      {data.rows.length ? list : <p className="dim">还没有登记谁要进机房</p>}
      {dialog}
    </section>
  );
}
