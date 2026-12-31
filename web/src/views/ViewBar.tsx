import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useAction } from '../api.ts';
import { Form, useFields } from '../form.tsx';
import { useSession } from '../session.tsx';
import { Button, Check, Dialog, ErrorNote, Input } from '../ui.tsx';
import type { Query } from './filters.ts';
import { hrefOf, useCounts, type View, type Views } from './useViews.ts';

/** 列表上方的一排视图。手机上左右滑动 */
export function ViewBar({ views, active, onManage }: { views: Views; active: string; onManage: () => void }) {
  const count = useCounts(useSession().user.id, views.rows);
  const box = useRef<HTMLElement>(null);
  // 默认视图可能排在后面，打开时滚到看得见的地方
  useEffect(() => {
    const [bar, el] = [box.current, box.current?.querySelector<HTMLElement>('[aria-current]')];
    if (bar && el && (el.offsetLeft < bar.scrollLeft || el.offsetLeft + el.offsetWidth > bar.scrollLeft + bar.clientWidth)) bar.scrollLeft = el.offsetLeft - 16;
  }, [active]);
  const shown = views.rows.filter((v) => !v.hidden || v.key === active);
  return (
    <div className="views-row">
      <nav ref={box} className="views" aria-label="视图">{shown.map((v) => (
        <Link key={v.key} to={hrefOf(v)} aria-current={v.key === active ? 'page' : undefined} title={v.owner ? `${v.owner}共享的` : undefined}>{v.name}<small className="num">{count(v.key)}</small></Link>))}</nav>
      <Button kind="quiet" onClick={onManage}>管理视图</Button>
    </div>
  );
}

/** 把现在的条件存成新的视图 */
export function SaveView({ views, query, chips, about, onSaved, onClose }: { views: Views; query: Query; chips: string[]; about: boolean; onSaved: (key: string) => void; onClose: () => void }) {
  const a = useAction('视图已保存');
  const { v, bind, check } = useFields({ name: '', shared: false, first: false });
  const save = async () => {
    const r = await a.run('POST', '/views', { name: v.name, query, shared: v.shared });
    if (!r) return;
    if (v.first) await a.run('PUT', '/views/prefs', { ...prefsOf(views), default: r.key });
    onSaved(r.key);
  };
  return (
    <Dialog title="存成视图" onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <Input label="名称" required maxLength={20} autoFocus {...bind('name')} />
        <div className="stack tight"><small>会存下这些条件和现在的排序</small><div className="row tight">{chips.length ? chips.map((c) => <span key={c} className="tag">{c}</span>) : <span className="tag">没有条件，看全部</span>}</div></div>
        <Check label="打开“工单”时先看这个视图" {...check('first')} />
        {views.canShare && <Check label="共享给所有人" {...check('shared')} />}
        {v.shared && <p className="dim">只共享条件，每个人看到的还是自己有权限的工单。{about && '条件里选了你自己的名字，别人打开看到的也是你的；想让每个人看自己的，请改用“只看我的”。'}</p>}
      </Form>
    </Dialog>
  );
}

const prefsOf = (v: Views) => ({ default: v.default, hidden: v.rows.filter((x) => x.hidden).map((x) => x.key), sorted: v.rows.map((x) => x.key) });

/** 改名、共享、排序、隐藏、删除和默认视图。每一下都马上保存 */
export function ManageViews({ views, onClose, onRemoved }: { views: Views; onClose: () => void; onRemoved: (key: string) => void }) {
  const a = useAction();
  const [edit, setEdit] = useState<{ key: string; what: 'name' | 'delete'; name: string } | null>(null);
  const p = prefsOf(views);
  const put = (patch: Partial<typeof p>) => a.run('PUT', '/views/prefs', { ...p, ...patch });
  const move = (i: number, step: number) => { const s = [...p.sorted]; [s[i], s[i + step]] = [s[i + step]!, s[i]!]; void put({ sorted: s }); };
  const row = (v: View, i: number) => {
    const isDefault = views.default === v.key;
    const open = edit?.key === v.key ? edit.what : null;
    return (
      <li key={v.key} className={v.hidden ? 'off' : ''}>
        <div><b>{v.name}</b> <small>{[v.id === null ? '内置' : v.mine ? (v.shared ? '你共享的' : '自己的') : `${v.owner}共享的`, isDefault && '默认', v.hidden && '已隐藏', v.inactive.length && `${v.inactive.join('、')}已停用`].filter(Boolean).join('，')}</small></div>
        <div className="row tight">
          <Button disabled={!i || a.busy} aria-label={`${v.name}往前`} onClick={() => move(i, -1)}>↑</Button>
          <Button disabled={i === views.rows.length - 1 || a.busy} aria-label={`${v.name}往后`} onClick={() => move(i, 1)}>↓</Button>
          {isDefault ? <Button disabled={a.busy} onClick={() => put({ default: null })}>取消默认</Button> : !v.hidden && <Button disabled={a.busy} onClick={() => put({ default: v.key })}>设为默认</Button>}
          {!isDefault && <Button disabled={a.busy} onClick={() => put({ hidden: v.hidden ? p.hidden.filter((k) => k !== v.key) : [...p.hidden, v.key] })}>{v.hidden ? '显示' : '隐藏'}</Button>}
          {v.id !== null && v.canEdit && <>
            <Button onClick={() => setEdit({ key: v.key, what: 'name', name: v.name })}>改名</Button>
            {(v.shared || views.canShare) && <Button disabled={a.busy} onClick={() => a.run('PATCH', `/views/${v.id}`, { shared: !v.shared })}>{v.shared ? '取消共享' : '共享'}</Button>}
            <Button kind="danger" onClick={() => setEdit({ key: v.key, what: 'delete', name: v.name })}>删除</Button></>}
        </div>
        {open === 'name' && <form className="row block-row" onSubmit={async (e) => { e.preventDefault(); if (await a.run('PATCH', `/views/${v.id}`, { name: edit!.name })) setEdit(null); }}>
          <input aria-label="新名称" className="grow" required maxLength={20} autoFocus value={edit!.name} onChange={(e) => setEdit({ ...edit!, name: e.target.value })} /><Button type="submit" kind="primary" busy={a.busy}>保存</Button><Button onClick={() => setEdit(null)}>取消</Button></form>}
        {open === 'delete' && <div className="note warn block-row" role="alert"><span>删除“{v.name}”？{v.shared && '所有人都会看不到它。'}工单不受影响。</span>
          <span className="row tight"><Button kind="danger" autoFocus busy={a.busy} onClick={async () => { if (await a.run('DELETE', `/views/${v.id}`)) { setEdit(null); onRemoved(v.key); } }}>确认删除</Button><Button onClick={() => setEdit(null)}>取消</Button></span></div>}
      </li>);
  };
  return (
    <Dialog title="管理视图" wide dirty={false} onClose={onClose}>
      <div className="stack">
        <p className="dim">默认视图在从菜单点“工单”时打开。顺序、隐藏和默认只影响你自己。</p>
        <ErrorNote error={a.error} />
        <ul className="lines manage-views">{views.rows.map(row)}</ul>
      </div>
    </Dialog>
  );
}
