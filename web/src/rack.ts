// U 位写法不一：12、12U、U12、12-13U、18 到 21U。认不出来返回空，不猜
const ALL = 42;
export function rangeOf(text: string | null | undefined): readonly [number, number] | null {
  const m = /^\s*U?\s*(\d{1,2})\s*U?(?:\s*(?:到|-|–|~|～|至)\s*U?\s*(\d{1,2})\s*U?)?\s*$/i.exec(text ?? '');
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2] ?? m[1]);
  return a >= 1 && b <= ALL && a <= b ? [a, b] : null;
}
