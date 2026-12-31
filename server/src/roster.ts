import { DateTime } from 'luxon';
import { config } from './config.ts';
import { many, type Db } from './db.ts';
import { badRequest, conflict } from './errors.ts';

export type ShiftColor = 'info' | 'ok' | 'warn' | 'bad' | 'mute';
export const SHIFT_COLORS: ShiftColor[] = ['info', 'ok', 'warn', 'bad', 'mute'];

export interface ShiftTypeRow {
  id: number;
  name: string;
  shortName: string;
  startTime: string | null;
  endTime: string | null;
  onDuty: boolean;
  color: ShiftColor;
  active: boolean;
  sortOrder: number;
}

export interface RosterDaySnapshot {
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

export interface DutyShiftInfo {
  shiftTypeId: number;
  name: string;
  shortName: string;
  color: ShiftColor;
  onDuty: boolean;
  startTime: string | null;
  endTime: string | null;
  day: string;
  fromPreviousDay: boolean;
  crossesMidnight: boolean;
  isFullDay: boolean;
  note: string | null;
}

export interface DutyResult {
  onDuty: boolean;
  status: 'on_duty' | 'off_duty' | 'off_shift' | 'unscheduled';
  statusLabel: string;
  shift: DutyShiftInfo | null;
}

export interface TargetCell {
  userId: number;
  day: string;
  shiftTypeId: number | null;
  shiftName: string | null;
  startTime: string | null;
  endTime: string | null;
  note: string | null;
}

export interface ExpectedCell {
  userId: number;
  day: string;
  shiftTypeId: number | null;
  startTime?: string | null;
  endTime?: string | null;
  note?: string | null;
  updatedAt?: string | null;
}

export interface RosterOverwrite {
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

export interface RosterConflict {
  userId: number;
  userName: string;
  day: string;
  reason: string;
}

export interface ApplyRosterResult {
  applied: boolean;
  needsConfirm: boolean;
  createCount: number;
  overwriteCount: number;
  unchangedCount: number;
  writtenCount: number;
  deletedCount: number;
  overwrites: RosterOverwrite[];
}

export const ROSTER_LOCK_KEY = 727009;

/** PostgreSQL time 类型返回 HH:MM:SS，统一规整为 HH:MM */
export function normalizeClock(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(v.trim());
  if (!m) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

export function parseClock(v: string): { hour: number; minute: number; minutes: number } {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(v.trim());
  if (!m) throw badRequest('时间格式应为 HH:MM');
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) throw badRequest('时间范围应为 00:00 到 23:59');
  return { hour, minute, minutes: hour * 60 + minute };
}

/** 下班时间早于或等于上班时间，表示跨到第二天（相等为 24 小时班） */
export function isOvernight(startTime: string, endTime: string): boolean {
  return parseClock(endTime).minutes <= parseClock(startTime).minutes;
}

/** 计算班次时长（分钟）：22:00-06:00 为 480，08:00-08:00 为 1440 */
export function shiftDurationMinutes(startTime: string, endTime: string): number {
  const s = parseClock(startTime).minutes;
  const e = parseClock(endTime).minutes;
  return e > s ? e - s : 1440 - s + e;
}

export function shiftWindowMillis(
  day: string,
  startTime: string,
  endTime: string,
  timezone = config.timezone,
): { startMs: number; endMs: number; crossesMidnight: boolean } {
  const s = parseClock(startTime);
  const e = parseClock(endTime);
  const crossesMidnight = e.minutes <= s.minutes;
  const base = DateTime.fromISO(day, { zone: timezone });
  const start = base.set({ hour: s.hour, minute: s.minute, second: 0, millisecond: 0 });
  const end = (crossesMidnight ? base.plus({ days: 1 }) : base).set({ hour: e.hour, minute: e.minute, second: 0, millisecond: 0 });
  return { startMs: start.toMillis(), endMs: end.toMillis(), crossesMidnight };
}

export function dayInZone(at: Date, timezone = config.timezone): { curDay: string; prevDay: string } {
  const z = DateTime.fromJSDate(at, { zone: timezone });
  if (!z.isValid) throw badRequest(`无法识别的时区：${timezone}`);
  return { curDay: z.toISODate()!, prevDay: z.minus({ days: 1 }).toISODate()! };
}

export function addIsoDays(day: string, n: number): string {
  return new Date(Date.parse(day + 'T00:00:00Z') + n * 86400_000).toISOString().slice(0, 10);
}

export function diffIsoDays(from: string, to: string): number {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400_000);
}

export function evaluateDutyAt(
  at: Date,
  curRow: RosterDaySnapshot | undefined,
  prevRow: RosterDaySnapshot | undefined,
  timezone = config.timezone,
): DutyResult {
  const atMs = at.getTime();
  const buildShift = (row: RosterDaySnapshot, fromPreviousDay: boolean): DutyShiftInfo => {
    const startTime = normalizeClock(row.startTime);
    const endTime = normalizeClock(row.endTime);
    const crossesMidnight = Boolean(startTime && endTime && isOvernight(startTime, endTime));
    const isFullDay = Boolean(startTime && endTime && shiftDurationMinutes(startTime, endTime) === 1440);
    return {
      shiftTypeId: row.shiftTypeId,
      name: row.shiftName,
      shortName: row.shiftShortName,
      color: row.shiftColor,
      onDuty: row.shiftOnDuty,
      startTime,
      endTime,
      day: row.day,
      fromPreviousDay,
      crossesMidnight,
      isFullDay,
      note: row.note ?? null,
    };
  };

  if (curRow && curRow.shiftOnDuty && curRow.startTime && curRow.endTime) {
    const w = shiftWindowMillis(curRow.day, curRow.startTime, curRow.endTime, timezone);
    if (atMs >= w.startMs && atMs < w.endMs) {
      return { onDuty: true, status: 'on_duty', statusLabel: curRow.shiftName, shift: buildShift(curRow, false) };
    }
  }

  if (prevRow && prevRow.shiftOnDuty && prevRow.startTime && prevRow.endTime) {
    const ps = normalizeClock(prevRow.startTime)!;
    const pe = normalizeClock(prevRow.endTime)!;
    if (isOvernight(ps, pe)) {
      const w = shiftWindowMillis(prevRow.day, ps, pe, timezone);
      if (atMs >= w.startMs && atMs < w.endMs) {
        return { onDuty: true, status: 'on_duty', statusLabel: prevRow.shiftName, shift: buildShift(prevRow, true) };
      }
    }
  }

  if (curRow) {
    if (!curRow.shiftOnDuty) {
      return { onDuty: false, status: 'off_duty', statusLabel: curRow.shiftName, shift: buildShift(curRow, false) };
    }
    return { onDuty: false, status: 'off_shift', statusLabel: curRow.shiftName, shift: buildShift(curRow, false) };
  }

  return { onDuty: false, status: 'unscheduled', statusLabel: '没有排班', shift: null };
}

const cellKey = (userId: number, day: string) => `${userId}:${day}`;
const sameNote = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);

function isSameCell(cur: RosterDaySnapshot | undefined, target: TargetCell): boolean {
  if (!cur && target.shiftTypeId === null) return true;
  if (!cur || target.shiftTypeId === null) return false;
  return (
    cur.shiftTypeId === target.shiftTypeId &&
    normalizeClock(cur.startTime) === normalizeClock(target.startTime) &&
    normalizeClock(cur.endTime) === normalizeClock(target.endTime) &&
    sameNote(cur.note, target.note)
  );
}

function sameTimestamp(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}

export async function applyRosterPlan(
  db: Db,
  actorId: number,
  targetCells: TargetCell[],
  opts: { confirm: boolean; expected?: ExpectedCell[]; userNames: Map<number, string> },
): Promise<ApplyRosterResult> {
  if (!targetCells.length) {
    return { applied: true, needsConfirm: false, createCount: 0, overwriteCount: 0, unchangedCount: 0, writtenCount: 0, deletedCount: 0, overwrites: [] };
  }

  await db.query('select pg_advisory_xact_lock($1)', [ROSTER_LOCK_KEY]);

  const userIds = targetCells.map((c) => c.userId);
  const days = targetCells.map((c) => c.day);

  const existingRows = await many<{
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
    updatedAt: Date;
  }>(
    db,
    `select rd.user_id, rd.day, rd.shift_type_id, st.name shift_name, st.short_name shift_short_name,
            st.color shift_color, st.on_duty shift_on_duty, rd.start_time, rd.end_time, rd.note, rd.updated_at
     from roster_days rd
     join shift_types st on st.id = rd.shift_type_id
     join unnest($1::int[], $2::date[]) as target(user_id, day)
       on rd.user_id = target.user_id and rd.day = target.day
     for update of rd`,
    [userIds, days],
  );

  const currentMap = new Map<string, RosterDaySnapshot>();
  for (const r of existingRows) {
    currentMap.set(cellKey(r.userId, r.day), {
      userId: r.userId,
      day: r.day,
      shiftTypeId: r.shiftTypeId,
      shiftName: r.shiftName,
      shiftShortName: r.shiftShortName,
      shiftColor: r.shiftColor,
      shiftOnDuty: r.shiftOnDuty,
      startTime: normalizeClock(r.startTime),
      endTime: normalizeClock(r.endTime),
      note: r.note ?? null,
      updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : new Date(r.updatedAt).toISOString(),
    });
  }

  const creates: TargetCell[] = [];
  const overwrites: RosterOverwrite[] = [];
  const changed: { prev: RosterDaySnapshot | undefined; next: TargetCell }[] = [];
  let unchangedCount = 0;

  for (const target of targetCells) {
    const cur = currentMap.get(cellKey(target.userId, target.day));
    if (isSameCell(cur, target)) {
      unchangedCount++;
      continue;
    }
    if (!cur && target.shiftTypeId !== null) {
      creates.push(target);
      changed.push({ prev: undefined, next: target });
    } else if (cur) {
      overwrites.push({
        userId: cur.userId,
        userName: opts.userNames.get(cur.userId) ?? `#${cur.userId}`,
        day: cur.day,
        shiftTypeId: cur.shiftTypeId,
        shiftName: cur.shiftName,
        startTime: cur.startTime,
        endTime: cur.endTime,
        note: cur.note,
        updatedAt: cur.updatedAt,
        newShiftTypeId: target.shiftTypeId,
        newShiftName: target.shiftName,
        newStartTime: target.startTime,
        newEndTime: target.endTime,
        newNote: target.note,
      });
      changed.push({ prev: cur, next: target });
    }
  }

  overwrites.sort((a, b) => a.day.localeCompare(b.day) || a.userName.localeCompare(b.userName) || a.userId - b.userId);

  if (!opts.confirm && overwrites.length > 0) {
    return {
      applied: false,
      needsConfirm: true,
      createCount: creates.length,
      overwriteCount: overwrites.length,
      unchangedCount,
      writtenCount: 0,
      deletedCount: 0,
      overwrites,
    };
  }

  if (opts.confirm) {
    if (opts.expected === undefined && overwrites.length > 0) {
      throw badRequest('确认覆盖时必须附上预览看到的内容');
    }
    if (opts.expected !== undefined) {
      const expectedMap = new Map<string, ExpectedCell>();
      for (const e of opts.expected) expectedMap.set(cellKey(e.userId, e.day), e);

      const conflicts: RosterConflict[] = [];
      for (const exp of opts.expected) {
        const key = cellKey(exp.userId, exp.day);
        const cur = currentMap.get(key);
        const userName = opts.userNames.get(exp.userId) ?? `#${exp.userId}`;
        if (exp.shiftTypeId === null) {
          if (cur) conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '预览时为空，期间已被写入排班' });
          continue;
        }
        if (!cur) {
          conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '预览时有排班，期间已被清空' });
          continue;
        }
        if (cur.shiftTypeId !== exp.shiftTypeId) {
          conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '期间班次已被其他人修改' });
          continue;
        }
        if (exp.startTime !== undefined && normalizeClock(exp.startTime) !== cur.startTime) {
          conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '期间上班时间已被修改' });
          continue;
        }
        if (exp.endTime !== undefined && normalizeClock(exp.endTime) !== cur.endTime) {
          conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '期间下班时间已被修改' });
          continue;
        }
        if (exp.note !== undefined && !sameNote(exp.note, cur.note)) {
          conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '期间备注已被修改' });
          continue;
        }
        if (exp.updatedAt !== undefined && exp.updatedAt !== null && !sameTimestamp(exp.updatedAt, cur.updatedAt)) {
          conflicts.push({ userId: exp.userId, userName, day: exp.day, reason: '期间记录已被其他人更新' });
        }
      }

      for (const ow of overwrites) {
        const key = cellKey(ow.userId, ow.day);
        if (!expectedMap.has(key)) {
          conflicts.push({
            userId: ow.userId,
            userName: ow.userName,
            day: ow.day,
            reason: '预览时未包含此格，期间已被其他人修改',
          });
        }
      }

      if (conflicts.length > 0) {
        throw conflict('roster_conflict', '确认期间排班已被其他人修改，请刷新后重新确认', { conflicts });
      }
    }
  }

  const now = new Date();
  const toUpsert = changed.filter((c) => c.next.shiftTypeId !== null);
  const toDelete = changed.filter((c) => c.next.shiftTypeId === null);

  if (toUpsert.length > 0) {
    await db.query(
      `insert into roster_days (user_id, day, shift_type_id, start_time, end_time, note, updated_by, updated_at)
       select * from unnest(
         $1::int[], $2::date[], $3::int[], $4::time[], $5::time[], $6::text[], $7::int[], $8::timestamptz[]
       )
       on conflict (user_id, day) do update set
         shift_type_id = excluded.shift_type_id,
         start_time = excluded.start_time,
         end_time = excluded.end_time,
         note = excluded.note,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      [
        toUpsert.map((c) => c.next.userId),
        toUpsert.map((c) => c.next.day),
        toUpsert.map((c) => c.next.shiftTypeId),
        toUpsert.map((c) => c.next.startTime),
        toUpsert.map((c) => c.next.endTime),
        toUpsert.map((c) => c.next.note),
        toUpsert.map(() => actorId),
        toUpsert.map(() => now),
      ],
    );
  }

  if (toDelete.length > 0) {
    await db.query(
      `delete from roster_days rd
       using unnest($1::int[], $2::date[]) as t(user_id, day)
       where rd.user_id = t.user_id and rd.day = t.day`,
      [
        toDelete.map((c) => c.next.userId),
        toDelete.map((c) => c.next.day),
      ],
    );
  }

  if (changed.length > 0) {
    await db.query(
      `insert into roster_log (
         user_id, day, actor_id,
         old_shift_type_id, old_shift_name, old_start_time, old_end_time, old_note,
         new_shift_type_id, new_shift_name, new_start_time, new_end_time, new_note,
         created_at
       )
       select * from unnest(
         $1::int[], $2::date[], $3::int[],
         $4::int[], $5::text[], $6::time[], $7::time[], $8::text[],
         $9::int[], $10::text[], $11::time[], $12::time[], $13::text[],
         $14::timestamptz[]
       )`,
      [
        changed.map((c) => c.next.userId),
        changed.map((c) => c.next.day),
        changed.map(() => actorId),
        changed.map((c) => c.prev?.shiftTypeId ?? null),
        changed.map((c) => c.prev?.shiftName ?? null),
        changed.map((c) => c.prev?.startTime ?? null),
        changed.map((c) => c.prev?.endTime ?? null),
        changed.map((c) => c.prev?.note ?? null),
        changed.map((c) => c.next.shiftTypeId),
        changed.map((c) => c.next.shiftName),
        changed.map((c) => c.next.startTime),
        changed.map((c) => c.next.endTime),
        changed.map((c) => c.next.note),
        changed.map(() => now),
      ],
    );
  }

  return {
    applied: true,
    needsConfirm: false,
    createCount: creates.length,
    overwriteCount: overwrites.length,
    unchangedCount,
    writtenCount: toUpsert.length,
    deletedCount: toDelete.length,
    overwrites: [],
  };
}
