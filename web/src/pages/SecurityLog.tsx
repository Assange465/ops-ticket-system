import { useState } from 'react';
import { useApi } from '../api.ts';
import { fmt } from '../format.ts';
import { Empty, Loading, Pager, Select } from '../ui.tsx';

const BAD = ['login_failed', 'login_blocked', 'demo_disabled', 'key_failed'];

/** 设置里的“登录记录”：谁在什么时候从哪里登录，谁改了账号，谁导出了证件 */
export function SecurityLog() {
  const [event, setEvent] = useState('');
  const [page, setPage] = useState(1);
  const q = useApi(`/security-log?page=${page}${event ? `&event=${event}` : ''}`, { keep: true });
  if (!q.data) return <Loading error={q.error} retry={q.refetch} />;
  const { rows, events, size, total } = q.data;
  return (
    <>
      <div className="head"><Select label="只看" value={event} onChange={(e) => { setEvent(e.target.value); setPage(1); }}><option value="">全部</option>{events.map((x: any) => <option key={x.key} value={x.key}>{x.label}</option>)}</Select></div>
      {!rows.length ? <Empty>还没有记录</Empty> : <div className="table-box"><table className="cards"><thead><tr><th>时间</th><th>事情</th><th>账号</th><th>地址</th><th>说明</th></tr></thead>
        <tbody>{rows.map((r: any) => <tr key={r.id}><td>{fmt(r.createdAt)}</td><td data-l="事情"><span className={`tag ${BAD.includes(r.event) ? 'warn' : ''}`}>{r.label}</span></td><td data-l="账号">{r.userName ?? '—'}</td>
          <td data-l="地址"><span className="mono">{r.ip ?? '—'}</span></td><td data-l="说明">{[r.targetName, r.detail].filter(Boolean).join('：') || '—'}</td></tr>)}</tbody></table></div>}
      {total > size && <Pager page={page} size={size} total={total} onPage={setPage} />}
    </>
  );
}
