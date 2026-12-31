import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useApi } from './api.ts';
import { ROLE } from './format.ts';

export interface RosterPersonShift {
  shiftTypeId: number;
  name: string;
  shortName: string;
  color: 'info' | 'ok' | 'warn' | 'bad' | 'mute';
  onDuty: boolean;
  startTime: string | null;
  endTime: string | null;
  day: string;
  fromPreviousDay: boolean;
  crossesMidnight: boolean;
  isFullDay: boolean;
  note: string | null;
}

export interface RosterPerson {
  id: number;
  name: string;
  roles: string[];
  region: string | null;
  openVisits: number;
  dayVisits: number;
  onDuty: boolean;
  status: 'on_duty' | 'off_duty' | 'off_shift' | 'unscheduled';
  statusLabel: string;
  shift: RosterPersonShift | null;
}

export interface PersonPickerProps {
  label: string;
  value: string | number | null | undefined;
  onChange: (value: string, person: RosterPerson | null) => void;
  /** 带时区的 ISO 时间字符串；不传时由后端按当前时间判断在岗情况 */
  at?: string | null;
  role?: string;
  load?: boolean;
  /** 可选：由外部直接传入人员列表，避免重复请求 */
  people?: RosterPerson[];
  name?: string;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  hint?: string;
  error?: string;
  wide?: boolean;
  allowEmpty?: boolean;
  emptyLabel?: string;
  excludeIds?: number[];
  /** 不是派活时不用提醒不在岗 */
  warn?: boolean;
  /** 可以选多个人时，传已经选的人。点一下选中，再点一下取消，名单不会关上 */
  chosen?: { userId: number; name: string }[];
  /** 选中的人显示在输入框上面 */
  children?: React.ReactNode;
}

function shiftBadgeText(p: RosterPerson): string {
  if (p.status === 'unscheduled' || !p.shift) return '没有排班';
  if (p.shift.fromPreviousDay) return `${p.shift.name}（跨天）`;
  if (p.status === 'off_shift') return `${p.shift.name}（非时段）`;
  return p.shift.name;
}

function shiftBadgeTone(p: RosterPerson): string {
  if (p.onDuty) return p.shift?.color ?? 'ok';
  if (p.status === 'unscheduled') return 'warn';
  if (p.status === 'off_shift') return 'warn';
  return 'mute';
}

function dutyWarningText(p: RosterPerson): string | null {
  if (p.onDuty) return null;
  if (p.status === 'unscheduled') return `${p.name}在这个时间没有排班记录，请确认是否继续指派。`;
  if (p.status === 'off_duty') return `${p.name}在这个时间安排为“${p.statusLabel}”，不在岗，请确认是否继续指派。`;
  const range = p.shift?.startTime && p.shift?.endTime ? `（${p.shift.startTime}–${p.shift.endTime}${p.shift.crossesMidnight ? '，次日' : ''}）` : '';
  return `${p.name}当天班次是“${p.statusLabel}”${range}，该时刻不在班次时间内，请确认是否继续指派。`;
}

/**
 * 可搜索的选人框（WAI-ARIA combobox）。
 * 展示在岗状态、班次和单数，在岗人员排在前面；选到不在岗或无排班的人时提示但允许选择。
 * 下拉列表使用 popover="manual" + fixed 定位，在原生 <dialog> 中不会被裁切。
 */
export function PersonPicker({
  label,
  value,
  onChange,
  at,
  role,
  load = true,
  people: providedPeople,
  name,
  required,
  disabled,
  placeholder = '输入姓名或地区搜索…',
  hint,
  error,
  wide,
  allowEmpty = true,
  emptyLabel = '未指定',
  excludeIds,
  warn = true,
  chosen,
  children,
}: PersonPickerProps) {
  const inputId = useId();
  const listId = useId();
  const descId = hint || error ? `${inputId}-desc` : undefined;
  const inputRef = useRef<HTMLInputElement>(null);
  const popRef = useRef<HTMLUListElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const queryUrl = useMemo(() => {
    if (providedPeople) return null;
    return at ? `/roster/people?at=${encodeURIComponent(at)}` : '/roster/people';
  }, [providedPeople, at]);
  const apiRes = useApi<{ rows: RosterPerson[] }>(queryUrl, { keep: true });
  const source = providedPeople ?? apiRes.data?.rows ?? [];

  // 还没有人排过班时，不显示班次，也不提示
  const usesRoster = source.some((p) => p.status !== 'unscheduled');

  const strValue = value === null || value === undefined ? '' : String(value);
  const excludeSet = useMemo(() => new Set(excludeIds ?? []), [excludeIds]);

  const baseList = useMemo(() => {
    const filtered = source.filter((p) => {
      if (String(p.id) === strValue) return true;
      if (excludeSet.has(p.id)) return false;
      if (role && !p.roles.includes(role)) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (a.onDuty !== b.onDuty) return a.onDuty ? -1 : 1;
      if (a.dayVisits !== b.dayVisits) return a.dayVisits - b.dayVisits;
      if (a.openVisits !== b.openVisits) return a.openVisits - b.openVisits;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });
  }, [source, role, strValue, excludeSet]);

  const selectedPerson = useMemo(
    () => baseList.find((p) => String(p.id) === strValue) ?? null,
    [baseList, strValue],
  );

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number }>({
    top: 0,
    left: 0,
    width: 280,
    maxHeight: 280,
  });

  const options = useMemo(() => {
    const kw = query.trim().toLowerCase();
    const matched = kw
      ? baseList.filter((p) =>
          p.name.toLowerCase().includes(kw) ||
          (p.region ?? '').toLowerCase().includes(kw) ||
          p.statusLabel.toLowerCase().includes(kw),
        )
      : baseList;
    const items: { key: string; value: string; person: RosterPerson | null }[] = [];
    if (allowEmpty && !kw) items.push({ key: 'empty', value: '', person: null });
    for (const p of matched) items.push({ key: String(p.id), value: String(p.id), person: p });
    return items;
  }, [baseList, query, allowEmpty]);

  const safeActive = options.length ? Math.min(activeIndex, options.length - 1) : -1;

  const updatePos = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const preferHeight = Math.min(300, Math.max(160, options.length * 52 + 12));
    const openUp = spaceBelow < Math.min(220, preferHeight) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(300, (openUp ? spaceAbove : spaceBelow) - 6));
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = openUp ? Math.max(margin, rect.top - maxHeight - 4) : Math.min(window.innerHeight - margin - 44, rect.bottom + 4);
    setPos({ top, left, width, maxHeight });
  }, [options.length]);

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;
    if (open) {
      updatePos();
      try {
        if (!pop.matches(':popover-open')) pop.showPopover?.();
      } catch {
        // 浏览器不支持 popover 时仍可通过 fixed 定位渲染
      }
      const onScrollOrResize = () => updatePos();
      window.addEventListener('resize', onScrollOrResize);
      window.addEventListener('scroll', onScrollOrResize, true);
      return () => {
        window.removeEventListener('resize', onScrollOrResize);
        window.removeEventListener('scroll', onScrollOrResize, true);
      };
    }
    try {
      if (pop.matches(':popover-open')) pop.hidePopover?.();
    } catch {
      // 忽略关闭时的兼容异常
    }
  }, [open, updatePos]);

  useEffect(() => {
    if (!open || safeActive < 0) return;
    const activeEl = document.getElementById(`${listId}-opt-${safeActive}`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, safeActive, listId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (wrapRef.current?.contains(target) || popRef.current?.contains(target))) return;
      setOpen(false);
      setQuery('');
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  const openList = () => {
    if (disabled) return;
    const idx = Math.max(0, options.findIndex((o) => o.value === strValue));
    setActiveIndex(idx);
    setOpen(true);
  };

  const isChosen = (id: string) => !!chosen?.some((c) => String(c.userId) === id);
  const commitOption = (opt: { value: string; person: RosterPerson | null }) => {
    onChange(opt.value, opt.person);
    // 多选时名单开着，接着点下一位
    if (chosen) { setQuery(''); inputRef.current?.focus(); return; }
    setOpen(false);
    setQuery('');
    inputRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) { openList(); return; }
      if (options.length) setActiveIndex((i) => (i + 1) % options.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) { openList(); return; }
      if (options.length) setActiveIndex((i) => (i - 1 + options.length) % options.length);
    } else if (e.key === 'Enter') {
      if (open && safeActive >= 0 && options[safeActive]) {
        e.preventDefault();
        e.stopPropagation();
        commitOption(options[safeActive]);
      }
    } else if (e.key === 'Escape') {
      if (open) {
        // 阻止冒泡和默认行为，防止外层原生 <dialog> 被一起关掉
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setQuery('');
      }
    } else if (e.key === 'Tab') {
      setOpen(false);
      setQuery('');
    }
  };

  const displayValue = open ? query : (selectedPerson ? selectedPerson.name : '');
  const warnText = warn && usesRoster ? (chosen ? source.filter((p) => isChosen(String(p.id))) : selectedPerson ? [selectedPerson] : []).map(dutyWarningText).filter(Boolean).join('\n') : '';

  return (
    <div ref={wrapRef} className={`field picker-field ${wide ? 'wide' : ''} ${error ? 'bad' : ''}`}>
      <label htmlFor={inputId}>
        {label}
        {required && <span className="req" aria-hidden> *</span>}
      </label>
      {children}
      <div className="picker-control">
        <input
          ref={inputRef}
          id={inputId}
          name={name}
          type="text"
          role="combobox"
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={open && safeActive >= 0 ? `${listId}-opt-${safeActive}` : undefined}
          aria-describedby={descId}
          aria-invalid={!!error}
          aria-required={required}
          disabled={disabled}
          required={required && !strValue}
          placeholder={selectedPerson ? selectedPerson.name : placeholder}
          value={displayValue}
          onFocus={() => { if (!open) openList(); }}
          onClick={() => { if (!open) openList(); }}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
            if (!open) setOpen(true);
          }}
          onKeyDown={onKeyDown}
        />
        {allowEmpty && strValue && !disabled && (
          <button
            type="button"
            className="picker-clear"
            aria-label={`清除${label}`}
            onClick={() => { onChange('', null); setQuery(''); inputRef.current?.focus(); }}
          >
            ✕
          </button>
        )}
      </div>

      <ul
        ref={popRef}
        id={listId}
        role="listbox"
        popover="manual"
        aria-label={label}
        aria-multiselectable={chosen ? true : undefined}
        className={`picker-pop ${open ? 'open' : ''}`}
        style={{
          top: `${pos.top}px`,
          left: `${pos.left}px`,
          width: `${pos.width}px`,
          maxHeight: `${pos.maxHeight}px`,
        }}
      >
        {!providedPeople && apiRes.isLoading && !source.length ? (
          <li className="picker-empty" role="option" aria-disabled="true" aria-selected="false">正在读取人员排班…</li>
        ) : !providedPeople && apiRes.error ? (
          <li className="picker-empty" role="option" aria-disabled="true" aria-selected="false">{apiRes.error.message}</li>
        ) : !options.length ? (
          <li className="picker-empty" role="option" aria-disabled="true" aria-selected="false">没有匹配的人员</li>
        ) : (
          options.map((opt, idx) => {
            const active = idx === safeActive;
            const selected = chosen ? isChosen(opt.value) : opt.value === strValue;
            if (!opt.person) {
              return (
                <li
                  key={opt.key}
                  id={`${listId}-opt-${idx}`}
                  role="option"
                  aria-selected={selected}
                  className={`picker-opt ${active ? 'active' : ''} ${selected ? 'selected' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => commitOption(opt)}
                >
                  <span className="dim">{emptyLabel}</span>
                </li>
              );
            }
            const p = opt.person;
            const badge = shiftBadgeText(p);
            const tone = shiftBadgeTone(p);
            return (
              <li
                key={opt.key}
                id={`${listId}-opt-${idx}`}
                role="option"
                aria-selected={selected}
                className={`picker-opt ${active ? 'active' : ''} ${selected ? 'selected' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => commitOption(opt)}
              >
                <div className="picker-opt-top">
                  <span className="picker-opt-name">
                    {chosen && <span className="picker-tick" aria-hidden>{selected ? '✓' : ''}</span>}<b>{p.name}</b>
                    {p.region && <small className="dim">（{p.region}）</small>}
                  </span>
                  {usesRoster && <span className={`tag ${tone}`}>{badge}</span>}
                </div>
                <div className="picker-opt-sub dim">
                  <span>{p.roles.map((r) => ROLE[r] ?? r).join('、')}</span>
                  {load && <span className="num">当天 {p.dayVisits} 单 · 手上 {p.openVisits} 单</span>}
                </div>
              </li>
            );
          })
        )}
      </ul>

      {warnText && <div className="note warn picker-warn pre" role="status">{warnText}</div>}
      {descId && <div id={descId} className={error ? 'err' : 'hint'}>{error ?? hint}</div>}
    </div>
  );
}
