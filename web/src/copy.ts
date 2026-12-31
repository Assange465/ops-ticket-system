/**
 * 把文字放进剪贴板，放不进去就抛出错误，由调用的地方提示手动复制。
 * 用 http 打开（比如局域网地址）时没有剪贴板接口，改用旧的复制命令
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch { /* 换旧的办法 */ }
  // 弹窗打开时，弹窗外面的内容不能选中，所以要放在弹窗里
  const host = [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body;
  const before = document.activeElement;
  const el = document.createElement('textarea');
  el.value = text;
  el.readOnly = true;
  el.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  host.append(el);
  el.focus({ preventScroll: true });
  el.select();
  const ok = document.execCommand('copy');
  el.remove();
  if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  if (!ok) throw new Error('浏览器不允许复制');
}
