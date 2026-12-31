import { useState, type FormEvent } from 'react';
import { useAction } from '../api.ts';
import { Button, ErrorNote, Input } from '../ui.tsx';

export function Login({ onDone }: { onDone: () => void }) {
  const a = useAction();
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (await a.run('POST', '/login', { username: f.get('username'), password: f.get('password') })) onDone();
  };
  return (
    <div className="login">
      <form onSubmit={submit} className="panel stack">
        <h1><img src="/icon.svg" alt="" width="36" height="36" />运维工单</h1>
        <Input label="用户名" name="username" autoComplete="username" autoCapitalize="none" required autoFocus />
        <Input label="密码" name="password" type="password" autoComplete="current-password" required />
        <ErrorNote error={a.error} />
        <Button kind="primary" type="submit" busy={a.busy}>登录</Button>
      </form>
    </div>
  );
}

export function ChangePassword({ first, onDone }: { first?: boolean; onDone: () => void }) {
  const a = useAction('密码已修改，其他设备需要重新登录');
  const [mismatch, setMismatch] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const bad = f.get('next') !== f.get('again');
    setMismatch(bad);
    if (!bad && (await a.run('POST', '/password', { current: f.get('current'), next: f.get('next') }))) onDone();
  };
  return (
    <div className={first ? 'login' : ''}>
      <form onSubmit={submit} className="panel stack narrow">
        <h1>修改密码</h1>
        {first && <p>第一次登录，请先换成自己的密码。</p>}
        <Input label="当前密码" name="current" type="password" autoComplete="current-password" required />
        <Input label="新密码" name="next" type="password" autoComplete="new-password" minLength={10} required hint="至少 10 位" />
        <Input label="再输一次新密码" name="again" type="password" autoComplete="new-password" required error={mismatch ? '两次输入的不一样' : undefined} />
        <ErrorNote error={a.error} />
        <Button kind="primary" type="submit" busy={a.busy}>保存</Button>
      </form>
    </div>
  );
}
