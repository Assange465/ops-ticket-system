import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, useAction, useApi, type ApiError } from '../api.ts';
import { Form, useFields } from '../form.tsx';
import { addDays, fmt, fromInput, ROLE, today, toInput, weekday } from '../format.ts';
import { PersonPicker, type RosterPerson } from '../PersonPicker.tsx';
import { Area, Button, Check, Dialog, Empty, ErrorNote, Input, Loading, Select, toast } from '../ui.tsx';

type ShiftColor = 'info' | 'ok' | 'warn' | 'bad' | 'mute';

interface ShiftType {
  id: number;
  name: string;
  shortName: string;
  startTime: string | null;
  endTime: string | null;
  onDuty: boolean;
  color: ShiftColor;
  active: boolean;
  sortOrder: number;
  overnight: boolean;
  durationMinutes: number | null;
  used?: boolean;
}

interface RosterUser {
  id: number;
  name: string;
  roles: string[];
  region: string | null;
  active: boolean;
}

interface RosterDayCell {
  userId: number;
  day: string;
  shiftTypeId: number;
  shiftName: string;
  shiftShortName: string;
  shiftColor: ShiftColor;
  shiftOnDuty: boolean;
  startTime: string | null;
  endTime: string | null;
  note: string | null;
  updatedAt: string;
}

interface RosterResponse {
  from: string;
  to: string;
  timezone: string;
  permissions: {
    seesAll: boolean;
    canEdit: boolean;
    canManageShifts: boolean;
    canSchedule: boolean;
  };
  regions: string[];
  shiftTypes: ShiftType[];
  users: RosterUser[];
  days: RosterDayCell[];
}

interface RosterOverwrite {
  userId: number;
  userName: string;
  day: string;
  shiftTypeId: number;
  shiftName: string;
  startTime: string | null;
  endTime: string | null;
  note: string | null;
  updatedAt: string;
  newShiftTypeId: number | null;
  newShiftName: string | null;
  newStartTime: string | null;
  newEndTime: string | null;
  newNote: string | null;
}

interface PendingConfirm {
  endpoint: '/roster/batch' | '/roster/copy-week';
  payload: Record<string, unknown>;
  createCount: number;
  overwriteCount: number;
  overwrites: RosterOverwrite[];
}

const COLOR_OPTIONS: [ShiftColor, string][] = [
  ['info', '蓝色（常规）'],
  ['ok', '绿色（在岗/值班）'],
  ['warn', '黄色（夜班/提醒）'],
  ['bad', '红色（紧急/特殊）'],
  ['mute', '灰色（休息/非在岗）'],
];

/** 任意日期对齐到所在周的周一（按纯 YYYY-MM-DD 计算，不受电脑时区影响） */
function weekStartOf(day: string): string {
  const dow = new Date(day + 'T00:00:00Z').getUTCDay(); // 0=周日 1=周一 ... 6=周六
  const offset = dow === 0 ? -6 : 1 - dow;
  return addDays(day, offset);
}

function shortDayLabel(day: string): string {
  return day.slice(5);
}

function formatShiftTime(start: string | null, end: string | null): string {
  if (!start || !end) return '不填时间';
  if (start === '00:00' && end === '00:00') return '全天';
  if (start === end) return `${start}–${end}（24 小时）`;
  if (end < start) return `${start}–次日 ${end}`;
  return `${start}–${end}`;
}

function formatShiftSummary(name: string | null, start: string | null, end: string | null, note: string | null): string {
  if (!name) return '空白';
  const parts = [name];
  if (start && end) parts.push(start === end ? `${start} 起 24 小时` : `${start}–${end}`);
  if (note) parts.push(`备注：${note}`);
  return parts.join('，');
}

export function Roster() {
  const [params, setParams] = useSearchParams();
  const thisWeek = weekStartOf(today());
  const weekParam = params.get('week');
  const weekStart = weekParam && /^\d{4}-\d{2}-\d{2}$/.test(weekParam) ? weekStartOf(weekParam) : thisWeek;
  const weekEnd = addDays(weekStart, 6);
  const weekDays = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

  const [region, setRegion] = useState('');
  const [role, setRole] = useState('');
  const [q, setQ] = useState('');

  const queryUrl = useMemo(() => {
    const sp = new URLSearchParams({ from: weekStart, to: weekEnd });
    if (region) sp.set('region', region);
    if (role) sp.set('role', role);
    if (q.trim()) sp.set('q', q.trim());
    return `/roster?${sp.toString()}`;
  }, [weekStart, weekEnd, region, role, q]);

  const { data, error, refetch } = useApi<RosterResponse>(queryUrl, { keep: true });

  // 切回页面时自动重新读取排班数据
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refetch();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refetch]);

  const setWeek = (d: string) => {
    const ws = weekStartOf(d);
    setParams(ws === thisWeek ? {} : { week: ws }, { replace: true });
  };

  const activeShifts = useMemo(() => (data?.shiftTypes ?? []).filter((s) => s.active), [data?.shiftTypes]);
  const activeUsers = useMemo(() => (data?.users ?? []).filter((u) => u.active), [data?.users]);

  const cellMap = useMemo(() => {
    const m = new Map<string, RosterDayCell>();
    for (const c of data?.days ?? []) m.set(`${c.userId}:${c.day}`, c);
    return m;
  }, [data?.days]);

  const [selectedUsers, setSelectedUsers] = useState<number[]>([]);
  const [selectedDays, setSelectedDays] = useState<string[]>([]);
  const [batchShiftId, setBatchShiftId] = useState<string>('');
  const [batchNote, setBatchNote] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState<ApiError | Error | null>(null);

  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [shiftOpen, setShiftOpen] = useState(false);
  const [dutyOpen, setDutyOpen] = useState(false);
  const [activeCell, setActiveCell] = useState<{ user: RosterUser; day: string; cell?: RosterDayCell } | null>(null);

  // 默认选中第一个启用班次，减少批量排班点击次数
  useEffect(() => {
    if (!batchShiftId && activeShifts.length > 0) setBatchShiftId(String(activeShifts[0].id));
  }, [activeShifts, batchShiftId]);

  const visibleActiveIds = useMemo(() => activeUsers.map((u) => u.id), [activeUsers]);
  const validSelectedUsers = useMemo(() => {
    const allowed = new Set(visibleActiveIds);
    return selectedUsers.filter((id) => allowed.has(id));
  }, [selectedUsers, visibleActiveIds]);
  const validSelectedDays = useMemo(() => {
    const allowed = new Set(weekDays);
    return selectedDays.filter((d) => allowed.has(d));
  }, [selectedDays, weekDays]);

  const allUsersChecked = visibleActiveIds.length > 0 && validSelectedUsers.length === visibleActiveIds.length;
  const toggleAllUsers = () => setSelectedUsers(allUsersChecked ? [] : visibleActiveIds);
  const toggleUser = (id: number) =>
    setSelectedUsers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const toggleDay = (d: string) =>
    setSelectedDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort()));

  const runBatch = async (shiftTypeId: number | null) => {
    setBatchError(null);
    if (!validSelectedUsers.length || !validSelectedDays.length) {
      setBatchError(new Error('请先选择要排班的人员和日期。'));
      return;
    }
    if (shiftTypeId !== null && !Number.isFinite(shiftTypeId)) {
      setBatchError(new Error('请先选择一个班次。'));
      return;
    }
    setBatchBusy(true);
    try {
      const payload = {
        userIds: validSelectedUsers,
        days: validSelectedDays,
        shiftTypeId,
        note: shiftTypeId === null ? null : (batchNote.trim() || null),
        confirm: false,
      };
      const res = await api('POST', '/roster/batch', payload);
      if (res.needsConfirm) {
        setConfirmState({
          endpoint: '/roster/batch',
          payload,
          createCount: res.createCount,
          overwriteCount: res.overwriteCount,
          overwrites: res.overwrites,
        });
      } else {
        toast(shiftTypeId === null ? `已清空 ${res.deletedCount} 个格子` : `已写入 ${res.writtenCount} 个格子`);
        void refetch();
      }
    } catch (e) {
      setBatchError(e as ApiError);
    } finally {
      setBatchBusy(false);
    }
  };

  const canEdit = Boolean(data?.permissions.canEdit);
  const seesAll = Boolean(data?.permissions.seesAll);

  return (
    <div className="stack roster-page">
      <div className="head">
        <div>
          <h1>排班</h1>
          <small className="dim">
            {weekStart}（周一）至 {weekEnd}（周日）
            {data?.timezone && ` · 时区：${data.timezone}`}
          </small>
        </div>
        <div className="row roster-week">
          <Button onClick={() => setWeek(addDays(weekStart, -7))}>上一周</Button>
          <div className="roster-date-input">
            <Input
              label="选择日期"
              type="date"
              value={weekStart}
              onChange={(e) => e.target.value && setWeek(e.target.value)}
            />
          </div>
          <Button onClick={() => setWeek(addDays(weekStart, 7))}>下一周</Button>
          {weekStart !== thisWeek && <Button onClick={() => setWeek(thisWeek)}>本周</Button>}
        </div>
      </div>

      <div className="row spread">
        {seesAll ? (
          <div className="row roster-filters">
            <Select label="地区" value={region} onChange={(e) => setRegion(e.target.value)}>
              <option value="">全部地区</option>
              {(data?.regions ?? []).map((r) => <option key={r} value={r}>{r}</option>)}
            </Select>
            <Select label="角色" value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="">全部角色</option>
              {Object.entries(ROLE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
            <Input
              label="搜索姓名"
              type="search"
              placeholder="输入姓名或用户名"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        ) : (
          <p className="dim">当前仅显示你自己的排班。点击任意格子可以查看修改记录。</p>
        )}
        <div className="row">
          {data?.permissions.canSchedule && <Button onClick={() => setDutyOpen(true)}>查在岗人员</Button>}
          {data?.permissions.canManageShifts && <Button onClick={() => setShiftOpen(true)}>班次设置</Button>}
          {canEdit && <Button onClick={() => setCopyOpen(true)}>复制上周</Button>}
        </div>
      </div>

      {canEdit && (
        <section className="panel stack roster-toolbar" aria-label="批量排班">
          <div className="row spread">
            <div className="row">
              <b>批量排班</b>
              <small className="dim">
                已选 {validSelectedUsers.length} 人 × {validSelectedDays.length} 天
              </small>
            </div>
            <div className="row">
              <Button onClick={() => setSelectedDays(weekDays.slice(0, 5))}>工作日</Button>
              <Button onClick={() => setSelectedDays(weekDays.slice(5, 7))}>周末</Button>
              <Button onClick={() => setSelectedDays(weekDays)}>整周</Button>
              {validSelectedDays.length > 0 && <Button kind="quiet" onClick={() => setSelectedDays([])}>清除日期</Button>}
            </div>
          </div>
          <div className="row roster-batch-controls">
            <div className="row roster-shift-pills" role="group" aria-label="选择班次">
              {activeShifts.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  className={`roster-pill tag ${st.color} ${String(st.id) === batchShiftId ? 'picked' : ''}`}
                  aria-pressed={String(st.id) === batchShiftId}
                  onClick={() => setBatchShiftId(String(st.id))}
                >
                  {st.name}
                </button>
              ))}
            </div>
            <div className="row roster-batch-actions">
              <Input
                label="批量备注"
                maxLength={500}
                placeholder="选填，会写入本次选中的格子"
                value={batchNote}
                onChange={(e) => setBatchNote(e.target.value)}
              />
              <Button kind="primary" busy={batchBusy} onClick={() => runBatch(batchShiftId ? Number(batchShiftId) : NaN)}>
                批量写入
              </Button>
              <Button kind="danger" busy={batchBusy} onClick={() => runBatch(null)}>
                清空选中
              </Button>
            </div>
          </div>
          <ErrorNote error={batchError} />
        </section>
      )}

      {!data ? (
        <Loading error={error} retry={() => refetch()} />
      ) : !data.users.length ? (
        <Empty>没有符合条件的人员</Empty>
      ) : (
        <div className="roster-wrap" role="region" aria-label="每周排班表">
          <table className="roster-table">
            <thead>
              <tr>
                <th className="roster-sticky">
                  {canEdit ? (
                    <label className="roster-head-check">
                      <input
                        type="checkbox"
                        checked={allUsersChecked}
                        onChange={toggleAllUsers}
                        aria-label="全选当前在职人员"
                      />
                      <span>姓名</span>
                    </label>
                  ) : (
                    <span>姓名</span>
                  )}
                </th>
                {weekDays.map((d) => {
                  const isToday = d === today();
                  const checked = validSelectedDays.includes(d);
                  return (
                    <th key={d} className={`roster-day-col ${isToday ? 'today' : ''}`}>
                      {canEdit ? (
                        <label className="roster-day-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleDay(d)}
                            aria-label={`选择 ${d} ${weekday(d)}`}
                          />
                          <span className="num">{shortDayLabel(d)}</span>
                          <small>{weekday(d)}{isToday ? '·今' : ''}</small>
                        </label>
                      ) : (
                        <div className="roster-day-head">
                          <span className="num">{shortDayLabel(d)}</span>
                          <small>{weekday(d)}{isToday ? '·今' : ''}</small>
                        </div>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {data.users.map((u) => {
                const userChecked = validSelectedUsers.includes(u.id);
                return (
                  <tr key={u.id} className={u.active ? '' : 'off'}>
                    <th scope="row" className="roster-sticky">
                      <div className="roster-user-cell">
                        {canEdit && (
                          <input
                            type="checkbox"
                            disabled={!u.active}
                            checked={userChecked}
                            onChange={() => toggleUser(u.id)}
                            aria-label={`选择 ${u.name}`}
                          />
                        )}
                        <div className="roster-user-meta">
                          <b>{u.name}{!u.active && <small className="dim">（已停用）</small>}</b>
                          <small className="dim">
                            {u.region ? `${u.region} · ` : ''}
                            {u.roles.map((r) => ROLE[r] ?? r).join('、')}
                          </small>
                        </div>
                      </div>
                    </th>
                    {weekDays.map((d) => {
                      const cell = cellMap.get(`${u.id}:${d}`);
                      const isToday = d === today();
                      const picked = canEdit && u.active && userChecked && validSelectedDays.includes(d);
                      return (
                        <td key={d} className={`${isToday ? 'today' : ''} ${picked ? 'picked-cell' : ''}`}>
                          <button
                            type="button"
                            className="roster-cell-btn"
                            onClick={() => setActiveCell({ user: u, day: d, cell })}
                            aria-label={`${u.name} ${d} ${cell ? cell.shiftName : '未排班'}`}
                          >
                            {cell ? (
                              <>
                                <span className={`tag ${cell.shiftColor}`}>{cell.shiftShortName}</span>
                                <small className="dim num">
                                  {cell.startTime && cell.endTime && (cell.startTime === '00:00' && cell.endTime === '00:00' ? '全天' : `${cell.startTime}–${cell.endTime}`)}
                                </small>
                                {cell.note && <span className="roster-note-dot" title={cell.note}>有备注</span>}
                              </>
                            ) : (
                              <span className="roster-blank">—</span>
                            )}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {confirmState && (
        <OverwriteConfirmDialog
          state={confirmState}
          onClose={() => setConfirmState(null)}
          onDone={() => { setConfirmState(null); void refetch(); }}
          onRefresh={() => { setConfirmState(null); void refetch(); }}
        />
      )}

      {copyOpen && (
        <CopyWeekDialog
          weekStart={weekStart}
          filteredUserIds={activeUsers.map((u) => u.id)}
          onClose={() => setCopyOpen(false)}
          onNeedConfirm={(pending) => { setCopyOpen(false); setConfirmState(pending); }}
          onDone={() => { setCopyOpen(false); void refetch(); }}
        />
      )}

      {activeCell && (
        <CellDialog
          user={activeCell.user}
          day={activeCell.day}
          cell={activeCell.cell}
          shifts={activeShifts}
          canEdit={canEdit && activeCell.user.active}
          onClose={() => setActiveCell(null)}
          onNeedConfirm={(pending) => { setActiveCell(null); setConfirmState(pending); }}
          onDone={() => { setActiveCell(null); void refetch(); }}
        />
      )}

      {shiftOpen && (
        <ShiftTypesDialog
          onClose={() => { setShiftOpen(false); void refetch(); }}
        />
      )}

      {dutyOpen && (
        <DutyLookupDialog onClose={() => setDutyOpen(false)} />
      )}
    </div>
  );
}

function OverwriteConfirmDialog({
  state,
  onClose,
  onDone,
  onRefresh,
}: {
  state: PendingConfirm;
  onClose: () => void;
  onDone: () => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const expected = state.overwrites.map((o) => ({
        userId: o.userId,
        day: o.day,
        shiftTypeId: o.shiftTypeId,
        startTime: o.startTime,
        endTime: o.endTime,
        note: o.note,
        updatedAt: o.updatedAt,
      }));
      const res = await api('POST', state.endpoint, { ...state.payload, confirm: true, expected });
      const parts: string[] = [];
      if (res.writtenCount) parts.push(`写入 ${res.writtenCount} 格`);
      if (res.deletedCount) parts.push(`清空 ${res.deletedCount} 格`);
      toast(parts.length ? `已${parts.join('，')}` : '排班已更新');
      onDone();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="确认覆盖已有排班" onClose={onClose} wide>
      <div className="stack">
        <div className="note warn">
          <span>
            本次操作将覆盖 <b>{state.overwriteCount}</b> 个已有排班格子
            {state.createCount > 0 && `，并新增 ${state.createCount} 个空白格子`}。请确认以下变化：
          </span>
        </div>
        <div className="roster-diff-wrap">
          <table className="roster-diff-table">
            <thead>
              <tr><th>人员</th><th>日期</th><th>原排班</th><th>新排班</th></tr>
            </thead>
            <tbody>
              {state.overwrites.slice(0, 200).map((o) => (
                <tr key={`${o.userId}:${o.day}`}>
                  <td>{o.userName}</td>
                  <td className="num">{o.day}（{weekday(o.day)}）</td>
                  <td>{formatShiftSummary(o.shiftName, o.startTime, o.endTime, o.note)}</td>
                  <td>{formatShiftSummary(o.newShiftName, o.newStartTime, o.newEndTime, o.newNote)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {state.overwrites.length > 200 && (
            <p className="dim" style={{ padding: '8px 12px' }}>其余 {state.overwrites.length - 200} 条变更将在确认后一并写入。</p>
          )}
        </div>
        <ErrorNote error={error} />
        {error?.status === 409 && Array.isArray(error.details?.conflicts) && (
          <div className="note bad">
            <div>
              <b>发现以下冲突：</b>
              <ul>
                {error.details.conflicts.slice(0, 10).map((c: any) => (
                  <li key={`${c.userId}:${c.day}`}>{c.userName} {c.day}：{c.reason}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
        <div className="actions">
          {error?.status === 409 ? (
            <Button kind="primary" onClick={onRefresh}>刷新排班并关闭</Button>
          ) : (
            <>
              <Button onClick={onClose}>取消</Button>
              <Button kind="primary" busy={busy} onClick={confirm}>确认覆盖</Button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function CopyWeekDialog({
  weekStart,
  filteredUserIds,
  onClose,
  onNeedConfirm,
  onDone,
}: {
  weekStart: string;
  filteredUserIds: number[];
  onClose: () => void;
  onNeedConfirm: (pending: PendingConfirm) => void;
  onDone: () => void;
}) {
  const [overwrite, setOverwrite] = useState(false);
  const [scope, setScope] = useState<'all' | 'filtered'>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);

  const srcStart = addDays(weekStart, -7);
  const srcEnd = addDays(weekStart, -1);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        targetWeekStart: weekStart,
        overwrite,
        confirm: false,
      };
      if (scope === 'filtered') payload.userIds = filteredUserIds;
      const res = await api('POST', '/roster/copy-week', payload);
      if (res.needsConfirm) {
        onNeedConfirm({
          endpoint: '/roster/copy-week',
          payload,
          createCount: res.createCount,
          overwriteCount: res.overwriteCount,
          overwrites: res.overwrites,
        });
        return;
      }
      const notes = [`已填入 ${res.writtenCount} 格`];
      if (res.skippedExistingCount) notes.push(`跳过已有排班 ${res.skippedExistingCount} 格`);
      if (res.skippedInactiveCount) notes.push(`跳过已停用班次 ${res.skippedInactiveCount} 格`);
      toast(notes.join('，'));
      onDone();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="复制上周排班" onClose={onClose}>
      <Form submit={overwrite ? '预览覆盖差异' : '开始复制'} busy={busy} error={error as ApiError | null} onSubmit={submit}>
        <p className="dim">
          将 {srcStart} 至 {srcEnd} 的排班复制到本周（{weekStart} 至 {addDays(weekStart, 6)}）。
          已停用的人员和已停用的班次会自动跳过。
        </p>
        <Select label="复制范围" value={scope} onChange={(e) => setScope(e.target.value as 'all' | 'filtered')}>
          <option value="all">全部在职人员</option>
          <option value="filtered" disabled={!filteredUserIds.length}>当前筛选出的在职人员（{filteredUserIds.length} 人）</option>
        </Select>
        <Check
          label="仅填充空白格子（不覆盖本周已有排班）"
          checked={!overwrite}
          onChange={(e) => setOverwrite(!e.target.checked)}
        />
        {overwrite && (
          <div className="note warn">取消勾选后，如果会改动已有排班，系统会先列出差异，确认后才写入。</div>
        )}
      </Form>
    </Dialog>
  );
}

function CellDialog({
  user,
  day,
  cell,
  shifts,
  canEdit,
  onClose,
  onNeedConfirm,
  onDone,
}: {
  user: RosterUser;
  day: string;
  cell?: RosterDayCell;
  shifts: ShiftType[];
  canEdit: boolean;
  onClose: () => void;
  onNeedConfirm: (pending: PendingConfirm) => void;
  onDone: () => void;
}) {
  const logs = useApi<{ rows: any[] }>(`/roster/logs?userId=${user.id}&day=${day}`);
  const { v, bind } = useFields({
    shiftTypeId: cell ? String(cell.shiftTypeId) : (shifts[0] ? String(shifts[0].id) : ''),
    note: cell?.note ?? '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);

  const submit = async (nextShiftId: number | null) => {
    setBusy(true);
    setError(null);
    try {
      const payload = {
        userIds: [user.id],
        days: [day],
        shiftTypeId: nextShiftId,
        note: nextShiftId === null ? null : (v.note.trim() || null),
        confirm: false,
      };
      const res = await api('POST', '/roster/batch', payload);
      if (res.needsConfirm) {
        onNeedConfirm({
          endpoint: '/roster/batch',
          payload,
          createCount: res.createCount,
          overwriteCount: res.overwriteCount,
          overwrites: res.overwrites,
        });
        return;
      }
      toast(nextShiftId === null ? '已清空当天排班' : '排班已保存');
      onDone();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={`${user.name} · ${day}（${weekday(day)}）`} onClose={onClose}>
      <div className="stack">
        {cell ? (
          <div className="panel tight stack">
            <div className="row spread">
              <span className={`tag ${cell.shiftColor}`}>{cell.shiftName}</span>
              <small className="dim num">{formatShiftTime(cell.startTime, cell.endTime)}</small>
            </div>
            {cell.note && <p className="pre">{cell.note}</p>}
            <small className="dim">最近更新：{fmt(cell.updatedAt)}</small>
          </div>
        ) : (
          <div className="note">这一天没有排班记录。</div>
        )}

        {!user.active && <div className="note warn">该人员已停用，历史排班保留只读，不能写入新排班。</div>}

        {canEdit && (
          <Form
            submit="保存这一天"
            busy={busy}
            error={error as ApiError | null}
            onSubmit={() => submit(v.shiftTypeId ? Number(v.shiftTypeId) : null)}
            extra={cell ? <Button kind="danger" busy={busy} onClick={() => submit(null)}>清空这一天</Button> : undefined}
          >
            <Select label="班次" required {...bind('shiftTypeId')}>
              {shifts.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.name}（{formatShiftTime(st.startTime, st.endTime)}）
                </option>
              ))}
            </Select>
            <Area label="备注" maxLength={500} rows={2} {...bind('note')} />
          </Form>
        )}

        <section className="stack" aria-label="修改记录">
          <h3>修改记录</h3>
          {!logs.data ? (
            <Loading error={logs.error} retry={() => logs.refetch()} />
          ) : !logs.data.rows.length ? (
            <p className="dim">还没有修改记录。</p>
          ) : (
            <ul className="lines">
              {logs.data.rows.map((l) => (
                <li key={l.id}>
                  <div>
                    <div>
                      <b>{l.actorName}</b>
                      <small className="dim"> · {fmt(l.createdAt)}</small>
                    </div>
                    <small className="dim">
                      从“{formatShiftSummary(l.oldShiftName, l.oldStartTime, l.oldEndTime, l.oldNote)}”
                      改成“{formatShiftSummary(l.newShiftName, l.newStartTime, l.newEndTime, l.newNote)}”
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Dialog>
  );
}

function ShiftTypesDialog({ onClose }: { onClose: () => void }) {
  const q = useApi<{ rows: ShiftType[] }>('/roster/shift-types');
  const del = useAction('班次已删除');
  const toggle = useAction('班次状态已更新');
  const [editing, setEditing] = useState<{ item?: ShiftType } | null>(null);

  return (
    <Dialog title="班次设置" onClose={onClose} wide>
      <div className="stack">
        <div className="row spread">
          <small className="dim">修改班次时间只影响之后的排班和显示，不会改动以前的排班记录。已用过的班次不能删除，只能停用。</small>
          <Button kind="primary" onClick={() => setEditing({})}>新增班次</Button>
        </div>
        <ErrorNote error={del.error ?? toggle.error} />
        {!q.data ? (
          <Loading error={q.error} retry={() => q.refetch()} />
        ) : (
          <div className="table-box">
            <table className="cards">
              <thead>
                <tr><th>名称</th><th>简称</th><th>时间</th><th>在岗</th><th>状态</th><th /></tr>
              </thead>
              <tbody>
                {q.data.rows.map((st) => (
                  <tr key={st.id} className={st.active ? '' : 'off'}>
                    <td data-l="名称"><span className={`tag ${st.color}`}>{st.name}</span></td>
                    <td data-l="简称">{st.shortName}</td>
                    <td data-l="时间" className="num">{formatShiftTime(st.startTime, st.endTime)}</td>
                    <td data-l="在岗">{st.onDuty ? '是' : '否'}</td>
                    <td data-l="状态">{st.active ? <span className="tag ok">启用</span> : <span className="tag mute">停用</span>}</td>
                    <td>
                      <div className="row">
                        <Button onClick={() => setEditing({ item: st })}>修改</Button>
                        <Button
                          busy={toggle.busy}
                          onClick={async () => {
                            await toggle.run('PATCH', `/roster/shift-types/${st.id}`, { active: !st.active });
                          }}
                        >
                          {st.active ? '停用' : '启用'}
                        </Button>
                        {!st.used && (
                          <Button
                            kind="danger"
                            busy={del.busy}
                            onClick={async () => { await del.run('DELETE', `/roster/shift-types/${st.id}`); }}
                          >
                            删除
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {editing && (
        <ShiftTypeEditDialog
          shift={editing.item}
          onClose={() => { setEditing(null); void q.refetch(); }}
        />
      )}
    </Dialog>
  );
}

function ShiftTypeEditDialog({ shift, onClose }: { shift?: ShiftType; onClose: () => void }) {
  const a = useAction(shift ? '班次已更新' : '班次已创建');
  const { v, bind, check } = useFields({
    name: shift?.name ?? '',
    shortName: shift?.shortName ?? '',
    startTime: shift?.startTime ?? (shift ? '' : '09:00'),
    endTime: shift?.endTime ?? (shift ? '' : '18:00'),
    onDuty: shift?.onDuty ?? true,
    color: shift?.color ?? 'info',
    active: shift?.active ?? true,
    sortOrder: shift?.sortOrder ?? 100,
  });

  const save = async () => {
    const body = {
      name: v.name,
      shortName: v.shortName,
      startTime: v.startTime || null,
      endTime: v.endTime || null,
      onDuty: !!v.onDuty,
      color: v.color,
      active: !!v.active,
      sortOrder: Number(v.sortOrder) || 100,
    };
    const ok = await a.run(shift ? 'PATCH' : 'POST', shift ? `/roster/shift-types/${shift.id}` : '/roster/shift-types', body);
    if (ok) onClose();
  };

  return (
    <Dialog title={shift ? `修改班次：${shift.name}` : '新增班次'} onClose={onClose}>
      <Form submit="保存" busy={a.busy} error={a.error} onSubmit={save}>
        <div className="form-grid">
          <Input label="班次名称" required maxLength={30} {...bind('name')} />
          <Input label="简称（表格显示）" required maxLength={4} hint="最多 4 个字" {...bind('shortName')} />
          <Input label="上班时间" type="time" required={!!v.onDuty} {...bind('startTime')} />
          <Input label="下班时间" type="time" required={!!v.onDuty} hint="早于或等于上班时间表示跨到第二天；相等为 24 小时" {...bind('endTime')} />
          <Select label="颜色" {...bind('color')}>
            {COLOR_OPTIONS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </Select>
          <Input label="排序号" type="number" min={0} max={9999} {...bind('sortOrder')} />
        </div>
        <div className="row">
          <span className="dim">预览：</span>
          <span className={`tag ${v.color}`}>{v.shortName || '简称'}</span>
          <small className="dim">{v.startTime && v.endTime ? formatShiftTime(v.startTime, v.endTime) : '不填时间'}</small>
        </div>
        <Check label="算作在岗班次" {...check('onDuty')} />
        {shift && <Check label="启用" {...check('active')} />}
      </Form>
    </Dialog>
  );
}

function DutyLookupDialog({ onClose }: { onClose: () => void }) {
  const [atInput, setAtInput] = useState(() => toInput(new Date()));
  const [pickedId, setPickedId] = useState('');
  const [pickedPerson, setPickedPerson] = useState<RosterPerson | null>(null);
  const atIso = atInput ? fromInput(atInput) : null;

  return (
    <Dialog title="按时刻查在岗人员" onClose={onClose}>
      <div className="stack">
        <Input
          label="查看时刻（按系统时区）"
          type="datetime-local"
          value={atInput}
          onChange={(e) => setAtInput(e.target.value)}
        />
        <PersonPicker
          label="选择人员"
          at={atIso}
          value={pickedId}
          onChange={(val, person) => { setPickedId(val); setPickedPerson(person); }}
          hint="在岗的排在前面"
        />
        {pickedPerson && (
          <div className="panel stack tight">
            <div className="row spread">
              <b>{pickedPerson.name}</b>
              <span className={`tag ${pickedPerson.onDuty ? 'ok' : 'mute'}`}>
                {pickedPerson.onDuty ? '在岗' : pickedPerson.statusLabel}
              </span>
            </div>
            <small className="dim">
              当天 {pickedPerson.dayVisits} 单，手上 {pickedPerson.openVisits} 单
              {pickedPerson.shift && ` · 班次：${pickedPerson.shift.name}（${formatShiftTime(pickedPerson.shift.startTime, pickedPerson.shift.endTime)}${pickedPerson.shift.fromPreviousDay ? '，来自前一天' : ''}）`}
            </small>
          </div>
        )}
        <div className="actions">
          <Button onClick={onClose}>关闭</Button>
        </div>
      </div>
    </Dialog>
  );
}
