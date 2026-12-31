import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router';

/**
 * 新打开的页面从顶部开始；后退和前进时回到离开时的位置，处理完一张工单能接着看列表。
 * 只改筛选条件时网址路径不变，位置也不动。
 */
export function useScrollMemory() {
  const { key, pathname } = useLocation();
  const type = useNavigationType();
  const seen = useRef(new Map<string, number>());
  const now = useRef({ key: '', pathname: '' });
  // 要在页面内容换掉的同一刻换 key，否则内容变短引起的滚动会记到上一页头上
  useLayoutEffect(() => {
    const el = document.getElementById('main');
    if (!el) return;
    const same = now.current.pathname === pathname;
    now.current = { key, pathname };
    const save = () => { seen.current.set(key, el.scrollTop); };
    let frame = 0;
    const stop = () => { cancelAnimationFrame(frame); el.addEventListener('scroll', save, { passive: true }); };
    if (same) { save(); stop(); }
    else {
      const want = type === 'POP' ? seen.current.get(key) ?? 0 : 0;
      el.scrollTo(0, want);
      // 内容还在读取时页面不够长，等它出来再滚；人自己开始滚动就不再管
      const until = performance.now() + 1500;
      const retry = () => {
        if (Math.abs(el.scrollTop - want) < 2 || performance.now() > until) return stop();
        el.scrollTo(0, want);
        frame = requestAnimationFrame(retry);
      };
      if (want) retry(); else stop();
    }
    const human = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
    for (const e of human) el.addEventListener(e, stop, { passive: true, once: true });
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', save);
      for (const e of human) el.removeEventListener(e, stop);
    };
  }, [key, pathname, type]);
}
