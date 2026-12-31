import { Fragment, useState } from 'react';
import { useApi } from './api.ts';
import { ErrorNote } from './ui.tsx';
import { copyText } from './copy.ts';

interface Item {
  id: number; duty: string; name: string; accountDisabled: boolean; company: string | null;
  channel: string; contactValue: string; groupUrl: string | null; note: string | null;
}
export interface TicketContactsData {
  missingRegionMessage: string | null;
  groups: { duty: string; isFallback: boolean; fallbackFromDuty: string | null; contacts: Item[] }[];
}

/** 这张工单该找谁、在哪个群里沟通。点联系方式就复制 */
export function TicketContacts({ ticketId }: { ticketId: number }) {
  const { data, error } = useApi<TicketContactsData>(`/tickets/${ticketId}/contacts`);
  const [copied, setCopied] = useState('');
  const copy = async (key: string, value: string) => {
    try {
      await copyText(value);
      setCopied(key);
      setTimeout(() => setCopied((k) => (k === key ? '' : k)), 1500);
    } catch {
      // 浏览器不允许复制：选中文字，让人自己复制
      const el = document.getElementById(key);
      if (el) window.getSelection()?.selectAllChildren(el);
      setCopied(`manual:${key}`);
    }
  };
  return (
    <section className="panel"><header><h2>负责人和群</h2></header>
      <ErrorNote error={error} />
      {!data && !error && <p className="dim">正在加载</p>}
      {data?.missingRegionMessage && <p className="dim">{data.missingRegionMessage}片区负责人和备件负责人。</p>}
      {data && !!data.groups.length && <dl>
        {data.groups.map((g) => (
          <Fragment key={g.duty}><dt>{g.duty}</dt><dd>
            {g.isFallback ? <span className="dim">没有登记，先找{g.fallbackFromDuty}</span> : g.contacts.map((c) => {
              const key = `contact-${c.id}`;
              return (
                <div key={c.id}>
                  <b>{c.name}</b>{c.accountDisabled && <> <span className="tag bad">已停用</span></>}{c.company && <small className="dim"> {c.company}</small>}
                  <div>{c.channel}：<button type="button" id={key} className="copy" title="点击复制" onClick={() => void copy(key, c.contactValue)}>{c.contactValue}</button>
                    {copied === key && <small role="status"> 已复制</small>}{copied === `manual:${key}` && <small role="status"> 已选中，请手动复制</small>}
                    {c.groupUrl && <> <a href={c.groupUrl} target="_blank" rel="noreferrer noopener">打开群</a></>}</div>
                  {c.note && <small className="dim">{c.note}</small>}
                </div>);
            })}
          </dd></Fragment>
        ))}
      </dl>}
    </section>
  );
}
