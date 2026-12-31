import { useSyncExternalStore } from 'react';

const q = () => window.matchMedia('(max-width: 860px)');
/** 是不是手机宽度。手机上次要的部分默认收起来 */
export const usePhone = () => useSyncExternalStore((on) => { const m = q(); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, () => q().matches);
