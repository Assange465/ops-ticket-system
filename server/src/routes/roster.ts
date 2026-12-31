import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { me, need } from '../auth.ts';
import { config } from '../config.ts';
import { insert, many, one, pool, tx, update } from '../db.ts';
import { badRequest, conflict, forbidden, notFound } from '../errors.ts';
import { can, ROLES, seesAllTickets } from '../permissions.ts';
import {
  addIsoDays,
  applyRosterPlan,
  dayInZone,
  diffIsoDays,
  evaluateDutyAt,
  isOvernight,
  normalizeClock,
  ROSTER_LOCK_KEY,
  SHIFT_COLORS,
  shiftDurationMinutes,
  type RosterDaySnapshot,
  type ShiftColor,
  type ShiftTypeRow,
  type TargetCell,
} from '../roster.ts';
import * as s from '../schemas.ts';

const withId = z.object({ id: s.id });
const clock = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d(:\d\d)?$/, '时间格式应为 HH:MM').transform((v) => v.slice(0, 5));
const optClock = z.union([clock, z.literal(''), z.null()]).transform((v) => (v ? v : null)).optional();
const shiftColor = z.enum(SHIFT_COLORS as [ShiftColor, ...ShiftColor[]]);
const shortNameSchema = z.string().trim().min(1, '简称不能为空').max(4, '简称最多 4 个字');

const shiftCreateSchema = z.strictObject({
  name: s.text(30),
  shortName: shortNameSchema,
  startTime: optClock,
  endTime: optClock,
  onDuty: z.boolean().default(true),
  color: shiftColor.default('info'),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(9999).default(100),
});

const shiftPatchSchema = z.strictObject({
  name: s.text(30).optional(),
  shortName: shortNameSchema.optional(),
  startTime: optClock,
  endTime: optClock,
  onDuty: z.boolean().optional(),
  color: shiftColor.optional(),
  active: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

const expectedCellSchema = z.strictObject({
  userId: s.id,
  day: s.day,
  shiftTypeId: s.id.nullable(),
  startTime: optClock,
  endTime: optClock,
  note: s.optText(500),
  updatedAt: z.string().max(64).nullish(),
});

const batchSchema = z.strictObject({
  userIds: z.array(s.id).min(1, '请至少选一个人').max(200, '一次最多选 200 人').transform((a) => [...new Set(a)]),
  days: z.array(s.day).min(1, '请至少选一天').max(62, '一次最多选 62 天').transform((a) => [...new Set(a)].sort()),
  shiftTypeId: s.id.nullable(),
  note: s.optText(500),
  confirm: z.boolean().default(false),
  expected: z.array(expectedCellSchema).max(12400).optional(),
});

const copyWeekSchema = z.strictObject({
  targetWeekStart: s.day,
  overwrite: z.boolean().default(false),
  userIds: z.array(s.id).min(1, '请至少选一个人').max(200, '一次最多选 200 人').transform((a) => [...new Set(a)]).optional(),
  confirm: z.boolean().default(false),
  expected: z.array(expectedCellSchema).max(1400).optional(),
});

const rosterQuerySchema = z.object({
  from: s.day,
  to: s.day,
  region: z.string().trim().max(50).optional(),
  role: z.enum(ROLES as [string, ...string[]]).optional(),
  q: z.string().trim().max(100).optional(),
});

const logsQuerySchema = z.object({
  userId: s.id,
  day: s.day,
});

const peopleQuerySchema = z.object({
  at: s.time.optional(),
  q: z.string().trim().max(100).optional(),
  role: z.enum(ROLES as [string, ...string[]]).optional(),
});

function validateShiftTimes(onDuty: boolean, startTime: string | null | undefined, endTime: string | null | undefined): { startTime: string | null; endTime: string | null } {
  const start = normalizeClock(startTime);
  const end = normalizeClock(endTime);
  if ((start === null) !== (end === null)) {
    throw badRequest('上班时间和下班时间要同时填写，或者同时留空');
  }
  if (onDuty && (start === null || end === null)) {
    throw badRequest('在岗班次必须填写上班和下班时间');
  }
  return { startTime: start, endTime: end };
}

function decorateShift<T extends ShiftTypeRow>(row: T) {
  const startTime = normalizeClock(row.startTime);
  const endTime = normalizeClock(row.endTime);
  const overnight = Boolean(startTime && endTime && isOvernight(startTime, endTime));
  const durationMinutes = startTime && endTime ? shiftDurationMinutes(startTime, endTime) : null;
  return { ...row, startTime, endTime, overnight, durationMinutes };
}

const explainShiftErr = (err: any): never => {
  if (err?.code === '23505') throw conflict('duplicate', '班次名称已经存在');
  if (err?.code === '23503') throw conflict('shift_in_use', '已经用过的班次不能删除，只能停用');
  throw err;
};

async function loadActiveUsersOrThrow(db: Parameters<Parameters<typeof tx>[0]>[0], userIds: number[]): Promise<Map<number, string>> {
  const rows = await many<{ id: number; name: string; active: boolean }>(
    db,
    'select id, name, active from users where id = any($1::int[])',
    [userIds],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const uid of userIds) {
    const u = byId.get(uid);
    if (!u) throw badRequest('选中的人员不存在');
    if (!u.active) throw badRequest(`人员“${u.name}”已停用，不能写入新排班`);
  }
  return new Map(rows.map((r) => [r.id, r.name]));
}

export default async function roster(app: FastifyInstance) {
  // ---------- 班次设置 ----------
  app.get('/roster/shift-types', async (req) => {
    me(req);
    const rows = await many<ShiftTypeRow & { used: boolean }>(
      pool,
      `select st.*,
         (exists (select 1 from roster_days rd where rd.shift_type_id = st.id)
          or exists (select 1 from roster_log rl where rl.old_shift_type_id = st.id or rl.new_shift_type_id = st.id)) as used
       from shift_types st
       order by st.active desc, st.sort_order asc, st.id asc`,
    );
    return { rows: rows.map(decorateShift) };
  });

  app.post('/roster/shift-types', async (req, reply) => {
    need(req, 'manage');
    const body = s.parse(shiftCreateSchema, req.body);
    const times = validateShiftTimes(body.onDuty, body.startTime, body.endTime);
    const created = await insert<ShiftTypeRow>(pool, 'shift_types', {
      name: body.name,
      shortName: body.shortName,
      startTime: times.startTime,
      endTime: times.endTime,
      onDuty: body.onDuty,
      color: body.color,
      active: body.active,
      sortOrder: body.sortOrder,
    }).catch(explainShiftErr);
    reply.code(201);
    return { ...decorateShift(created), used: false };
  });

  app.patch('/roster/shift-types/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const body = s.parse(shiftPatchSchema, req.body);
    const existing = await one<ShiftTypeRow>(pool, 'select * from shift_types where id = $1', [id]);
    if (!existing) throw notFound('没有找到这个班次');
    const onDuty = body.onDuty ?? existing.onDuty;
    const rawStart = body.startTime !== undefined ? body.startTime : existing.startTime;
    const rawEnd = body.endTime !== undefined ? body.endTime : existing.endTime;
    const times = validateShiftTimes(onDuty, rawStart, rawEnd);
    const updated = await update<ShiftTypeRow>(pool, 'shift_types', id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.shortName !== undefined ? { shortName: body.shortName } : {}),
      ...(body.color !== undefined ? { color: body.color } : {}),
      ...(body.active !== undefined ? { active: body.active } : {}),
      ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      onDuty,
      startTime: times.startTime,
      endTime: times.endTime,
    }).catch(explainShiftErr);
    const usedRow = await one<{ used: boolean }>(
      pool,
      `select (exists (select 1 from roster_days rd where rd.shift_type_id = $1)
         or exists (select 1 from roster_log rl where rl.old_shift_type_id = $1 or rl.new_shift_type_id = $1)) as used`,
      [id],
    );
    return { ...decorateShift(updated!), used: Boolean(usedRow?.used) };
  });

  app.delete('/roster/shift-types/:id', async (req) => {
    need(req, 'manage');
    const { id } = s.parse(withId, req.params);
    const existing = await one(pool, 'select id from shift_types where id = $1', [id]);
    if (!existing) throw notFound('没有找到这个班次');
    const usedRow = await one<{ used: boolean }>(
      pool,
      `select (exists (select 1 from roster_days rd where rd.shift_type_id = $1)
         or exists (select 1 from roster_log rl where rl.old_shift_type_id = $1 or rl.new_shift_type_id = $1)) as used`,
      [id],
    );
    if (usedRow?.used) throw conflict('shift_in_use', '已经用过的班次不能删除，只能停用');
    await pool.query('delete from shift_types where id = $1', [id]).catch(explainShiftErr);
    return { ok: true };
  });

  // ---------- 排班视图 ----------
  app.get('/roster', async (req) => {
    const user = me(req);
    const f = s.parse(rosterQuerySchema, req.query);
    const spanDays = diffIsoDays(f.from, f.to);
    if (spanDays < 0) throw badRequest('结束日期不能早于开始日期');
    if (spanDays + 1 > 62) throw badRequest('一次最多查看 62 天');

    const seesAll = seesAllTickets(user);
    const userArgs: unknown[] = [f.from, f.to];
    const p = (v: unknown) => `$${userArgs.push(v)}`;
    const where: string[] = [];

    if (!seesAll) {
      where.push(`$1::date is not null and $2::date is not null and u.id = ${p(user.id)}`);
    } else {
      where.push(`(u.active or exists (select 1 from roster_days rd where rd.user_id = u.id and rd.day between $1::date and $2::date))`);
      if (f.region) where.push(`u.region = ${p(f.region)}`);
      if (f.role) where.push(`${p(f.role)} = any(u.roles)`);
      if (f.q) {
        const like = p('%' + f.q.replace(/[\\%_]/g, '\\$&') + '%');
        where.push(`(u.name ilike ${like} or u.username ilike ${like})`);
      }
    }

    const [shiftRows, regionRows, users] = await Promise.all([
      many<ShiftTypeRow>(pool, 'select * from shift_types order by active desc, sort_order asc, id asc'),
      seesAll ? many<{ region: string }>(pool, `select distinct region from users where region is not null and region <> '' order by region`) : Promise.resolve([]),
      many<{ id: number; name: string; roles: string[]; region: string | null; active: boolean }>(
        pool,
        `select u.id, u.name, u.roles, u.region, u.active
         from users u
         where ${where.join(' and ')}
         order by u.active desc, u.name asc, u.id asc`,
        userArgs,
      ),
    ]);

    const userIds = users.map((u) => u.id);
    const days = userIds.length
      ? await many<Omit<RosterDaySnapshot, 'updatedAt'> & { updatedAt: Date }>(
          pool,
          `select rd.user_id, rd.day, rd.shift_type_id,
                  st.name shift_name, st.short_name shift_short_name, st.color shift_color, st.on_duty shift_on_duty,
                  rd.start_time, rd.end_time, rd.note, rd.updated_at
           from roster_days rd
           join shift_types st on st.id = rd.shift_type_id
           where rd.user_id = any($1::int[]) and rd.day between $2::date and $3::date
           order by rd.user_id asc, rd.day asc`,
          [userIds, f.from, f.to],
        )
      : [];

    return {
      from: f.from,
      to: f.to,
      timezone: config.timezone,
      permissions: {
        seesAll,
        canEdit: can(user, 'roster'),
        canManageShifts: can(user, 'manage'),
        canSchedule: can(user, 'schedule'),
      },
      regions: regionRows.map((r) => r.region),
      shiftTypes: shiftRows.map(decorateShift),
      users,
      days: days.map((d) => ({
        userId: d.userId,
        day: d.day,
        shiftTypeId: d.shiftTypeId,
        shiftName: d.shiftName,
        shiftShortName: d.shiftShortName,
        shiftColor: d.shiftColor,
        shiftOnDuty: d.shiftOnDuty,
        startTime: normalizeClock(d.startTime),
        endTime: normalizeClock(d.endTime),
        note: d.note ?? null,
        updatedAt: d.updatedAt instanceof Date ? d.updatedAt.toISOString() : new Date(d.updatedAt).toISOString(),
      })),
    };
  });

  // ---------- 批量排班 / 清空 ----------
  app.post('/roster/batch', async (req) => {
    const actor = need(req, 'roster');
    const body = s.parse(batchSchema, req.body);
    return tx(async (db) => {
      const userNames = await loadActiveUsersOrThrow(db, body.userIds);
      let shift: ShiftTypeRow | undefined;
      if (body.shiftTypeId !== null) {
        shift = await one<ShiftTypeRow>(db, 'select * from shift_types where id = $1', [body.shiftTypeId]);
        if (!shift) throw badRequest('选中的班次不存在');
        if (!shift.active) throw badRequest(`班次“${shift.name}”已停用，不能用于新排班`);
      }

      const startTime = shift ? normalizeClock(shift.startTime) : null;
      const endTime = shift ? normalizeClock(shift.endTime) : null;
      const note = shift ? (body.note ?? null) : null;

      const targetCells: TargetCell[] = [];
      for (const userId of body.userIds) {
        for (const day of body.days) {
          targetCells.push({
            userId,
            day,
            shiftTypeId: shift?.id ?? null,
            shiftName: shift?.name ?? null,
            startTime,
            endTime,
            note,
          });
        }
      }

      return applyRosterPlan(db, actor.id, targetCells, {
        confirm: body.confirm,
        expected: body.expected,
        userNames,
      });
    });
  });

  // ---------- 复制上周 ----------
  app.post('/roster/copy-week', async (req) => {
    const actor = need(req, 'roster');
    const body = s.parse(copyWeekSchema, req.body);
    const sourceStart = addIsoDays(body.targetWeekStart, -7);
    const sourceEnd = addIsoDays(body.targetWeekStart, -1);

    return tx(async (db) => {
      let filterUserIds: number[] | null = null;
      let userNames = new Map<number, string>();
      if (body.userIds) {
        userNames = await loadActiveUsersOrThrow(db, body.userIds);
        filterUserIds = body.userIds;
      }

      const srcRows = await many<{
        userId: number;
        userName: string;
        day: string;
        shiftTypeId: number;
        shiftName: string;
        shiftStartTime: string | null;
        shiftEndTime: string | null;
        shiftActive: boolean;
        note: string | null;
      }>(
        db,
        `select rd.user_id, u.name user_name, rd.day,
                st.id shift_type_id, st.name shift_name,
                st.start_time shift_start_time, st.end_time shift_end_time,
                st.active shift_active, rd.note
         from roster_days rd
         join users u on u.id = rd.user_id
         join shift_types st on st.id = rd.shift_type_id
         where rd.day between $1::date and $2::date
           and u.active = true
           and ($3::int[] is null or rd.user_id = any($3::int[]))
         order by rd.user_id asc, rd.day asc`,
        [sourceStart, sourceEnd, filterUserIds],
      );

      let skippedInactiveCount = 0;
      const targetCells: TargetCell[] = [];
      for (const r of srcRows) {
        if (!r.shiftActive) {
          skippedInactiveCount++;
          continue;
        }
        userNames.set(r.userId, r.userName);
        targetCells.push({
          userId: r.userId,
          day: addIsoDays(r.day, 7),
          shiftTypeId: r.shiftTypeId,
          shiftName: r.shiftName,
          startTime: normalizeClock(r.shiftStartTime),
          endTime: normalizeClock(r.shiftEndTime),
          note: r.note ?? null,
        });
      }

      if (!body.overwrite) {
        if (!targetCells.length) {
          return {
            applied: true,
            needsConfirm: false,
            createCount: 0,
            overwriteCount: 0,
            unchangedCount: 0,
            writtenCount: 0,
            deletedCount: 0,
            skippedExistingCount: 0,
            skippedInactiveCount,
            overwrites: [],
          };
        }
        await db.query('select pg_advisory_xact_lock($1)', [ROSTER_LOCK_KEY]);
        const existing = await many<{ userId: number; day: string }>(
          db,
          `select rd.user_id, rd.day
           from roster_days rd
           join unnest($1::int[], $2::date[]) as target(user_id, day)
             on rd.user_id = target.user_id and rd.day = target.day`,
          [targetCells.map((c) => c.userId), targetCells.map((c) => c.day)],
        );
        const existingSet = new Set(existing.map((e) => `${e.userId}:${e.day}`));
        const blankCells = targetCells.filter((c) => !existingSet.has(`${c.userId}:${c.day}`));
        const skippedExistingCount = targetCells.length - blankCells.length;
        const result = await applyRosterPlan(db, actor.id, blankCells, {
          confirm: true,
          userNames,
        });
        return { ...result, skippedExistingCount, skippedInactiveCount };
      }

      const result = await applyRosterPlan(db, actor.id, targetCells, {
        confirm: body.confirm,
        expected: body.expected,
        userNames,
      });
      return { ...result, skippedExistingCount: 0, skippedInactiveCount };
    });
  });

  // ---------- 单元格修改记录 ----------
  app.get('/roster/logs', async (req) => {
    const user = me(req);
    const { userId, day } = s.parse(logsQuerySchema, req.query);
    if (!seesAllTickets(user) && userId !== user.id) throw forbidden('你只能查看自己的排班记录');
    const rows = await many(
      pool,
      `select rl.id, rl.user_id, rl.day, rl.actor_id, a.name actor_name,
              rl.old_shift_type_id, rl.old_shift_name, rl.old_start_time, rl.old_end_time, rl.old_note,
              rl.new_shift_type_id, rl.new_shift_name, rl.new_start_time, rl.new_end_time, rl.new_note,
              rl.created_at
       from roster_log rl
       join users a on a.id = rl.actor_id
       where rl.user_id = $1 and rl.day = $2::date
       order by rl.id desc
       limit 100`,
      [userId, day],
    );
    return {
      rows: rows.map((r) => ({
        ...r,
        oldStartTime: normalizeClock(r.oldStartTime),
        oldEndTime: normalizeClock(r.oldEndTime),
        newStartTime: normalizeClock(r.newStartTime),
        newEndTime: normalizeClock(r.newEndTime),
      })),
    };
  });

  // ---------- 派人时的在岗情况 ----------
  app.get('/roster/people', async (req) => {
    need(req, 'schedule');
    const f = s.parse(peopleQuerySchema, req.query);
    const at = f.at ?? new Date();
    const { curDay, prevDay } = dayInZone(at, config.timezone);

    const args: unknown[] = [curDay, config.timezone];
    const p = (v: unknown) => `$${args.push(v)}`;
    const where = ['u.active = true'];
    if (f.role) where.push(`${p(f.role)} = any(u.roles)`);
    if (f.q) {
      const like = p('%' + f.q.replace(/[\\%_]/g, '\\$&') + '%');
      where.push(`(u.name ilike ${like} or u.username ilike ${like})`);
    }

    // 上门数算法与 routes/tickets.ts 的 /people 完全一致
    const users = await many<{
      id: number;
      name: string;
      roles: string[];
      region: string | null;
      openVisits: number;
      dayVisits: number;
    }>(
      pool,
      `select u.id, u.name, u.roles, u.region,
         (select count(*)::int from visits v where v.engineer_id = u.id and v.status in ('planned','in_progress')) open_visits,
         (select count(*)::int from visits v where $1::date is not null and v.engineer_id = u.id and v.status <> 'cancelled'
           and v.scheduled_at >= $1::date::timestamp at time zone $2 and v.scheduled_at < ($1::date + 1)::timestamp at time zone $2) day_visits
       from users u
       where ${where.join(' and ')}
       order by u.name`,
      args,
    );

    const userIds = users.map((u) => u.id);
    const rosterRows = userIds.length
      ? await many<Omit<RosterDaySnapshot, 'updatedAt'> & { updatedAt: Date }>(
          pool,
          `select rd.user_id, rd.day, rd.shift_type_id,
                  st.name shift_name, st.short_name shift_short_name, st.color shift_color, st.on_duty shift_on_duty,
                  rd.start_time, rd.end_time, rd.note, rd.updated_at
           from roster_days rd
           join shift_types st on st.id = rd.shift_type_id
           where rd.user_id = any($1::int[]) and rd.day in ($2::date, $3::date)`,
          [userIds, prevDay, curDay],
        )
      : [];

    const byKey = new Map<string, RosterDaySnapshot>();
    for (const r of rosterRows) {
      byKey.set(`${r.userId}:${r.day}`, {
        ...r,
        startTime: normalizeClock(r.startTime),
        endTime: normalizeClock(r.endTime),
        updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : new Date(r.updatedAt).toISOString(),
      });
    }

    const enriched = users.map((u) => {
      const duty = evaluateDutyAt(at, byKey.get(`${u.id}:${curDay}`), byKey.get(`${u.id}:${prevDay}`), config.timezone);
      return {
        id: u.id,
        name: u.name,
        roles: u.roles,
        region: u.region,
        openVisits: u.openVisits,
        dayVisits: u.dayVisits,
        onDuty: duty.onDuty,
        status: duty.status,
        statusLabel: duty.statusLabel,
        shift: duty.shift,
      };
    });

    enriched.sort((a, b) => {
      if (a.onDuty !== b.onDuty) return a.onDuty ? -1 : 1;
      if (a.dayVisits !== b.dayVisits) return a.dayVisits - b.dayVisits;
      if (a.openVisits !== b.openVisits) return a.openVisits - b.openVisits;
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });

    return { at: at.toISOString(), day: curDay, timezone: config.timezone, rows: enriched };
  });
}
