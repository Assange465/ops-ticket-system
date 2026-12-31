import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { call, ids, insert, newTicket, ok, pool, setup, teardown } from './helper.ts';

const { evaluateDutyAt, isOvernight, shiftDurationMinutes } = await import('../src/roster.ts');
const { config } = await import('../src/config.ts');

before(setup);
after(teardown);

async function shiftByName(name: string) {
  const res = await ok('tam', 'GET', '/roster/shift-types');
  const found = res.rows.find((r: any) => r.name === name);
  assert.ok(found, `找不到班次 ${name}`);
  return found;
}

test('预置班次齐全，且权限与字段校验正确', async () => {
  const res = await ok('l1a', 'GET', '/roster/shift-types');
  const names = res.rows.map((r: any) => r.name);
  for (const want of ['白班', '中班', '夜班', '远程值班', 'OnCall', '周末加班', '休息', '休假', '培训']) {
    assert.ok(names.includes(want), `缺少预置班次：${want}`);
  }
  const night = res.rows.find((r: any) => r.name === '夜班');
  const remote = res.rows.find((r: any) => r.name === '远程值班');
  const oncall = res.rows.find((r: any) => r.name === 'OnCall');
  assert.equal(night.durationMinutes, 480);
  assert.equal(night.overnight, true);
  assert.equal(remote.onDuty, true);
  assert.equal(remote.durationMinutes, 1440);
  assert.equal(oncall.onDuty, true);
  assert.equal(oncall.durationMinutes, 1440);
  assert.equal(isOvernight('22:00', '06:00'), true);
  assert.equal(shiftDurationMinutes('22:00', '06:00'), 480);
  assert.equal(isOvernight('08:00', '08:00'), true);
  assert.equal(shiftDurationMinutes('08:00', '08:00'), 1440);

  // 未登录返回 401
  assert.equal((await call(null, 'GET', '/roster?from=2026-06-01&to=2026-06-07')).status, 401);
  assert.equal((await call(null, 'GET', '/roster/shift-types')).status, 401);
  assert.equal((await call(null, 'GET', '/roster/people')).status, 401);

  // 非管理员不能管理班次
  for (const who of ['tam', 'l2', 'keeper', 'l1a']) {
    assert.equal((await call(who, 'POST', '/roster/shift-types', { name: '禁止', shortName: '禁', startTime: '09:00', endTime: '18:00' })).status, 403);
  }
  // 校验：简称超过 4 字、非法颜色、在岗缺时间、多余字段
  assert.equal((await call('admin', 'POST', '/roster/shift-types', { name: '太长', shortName: '五个字简称', startTime: '09:00', endTime: '18:00' })).status, 400);
  assert.equal((await call('admin', 'POST', '/roster/shift-types', { name: '错色', shortName: '色', startTime: '09:00', endTime: '18:00', color: 'purple' })).status, 400);
  assert.equal((await call('admin', 'POST', '/roster/shift-types', { name: '缺时', shortName: '缺', onDuty: true })).status, 400);
  assert.equal((await call('admin', 'POST', '/roster/shift-types', { name: '多字', shortName: '多', onDuty: false, extra: 1 })).status, 400);

  // 新增未用过的班次可以删除
  const temp = await ok('admin', 'POST', '/roster/shift-types', { name: '临时班', shortName: '临', startTime: '10:00', endTime: '16:00', color: 'info' });
  assert.equal(temp.used, false);
  await ok('admin', 'DELETE', `/roster/shift-types/${temp.id}`);

  // 使用过的班次不能删除，即使排班已被清空（仍留在修改记录里）
  const used = await ok('admin', 'POST', '/roster/shift-types', { name: '曾用班', shortName: '曾', startTime: '08:00', endTime: '12:00', color: 'ok' });
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-06-01'], shiftTypeId: used.id });
  const del1 = await call('admin', 'DELETE', `/roster/shift-types/${used.id}`);
  assert.equal(del1.status, 409);
  const clearPreview = await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-06-01'], shiftTypeId: null });
  assert.equal(clearPreview.needsConfirm, true);
  await ok('tam', 'POST', '/roster/batch', {
    userIds: [ids.l1a], days: ['2026-06-01'], shiftTypeId: null, confirm: true,
    expected: clearPreview.overwrites.map((o: any) => ({ userId: o.userId, day: o.day, shiftTypeId: o.shiftTypeId, updatedAt: o.updatedAt })),
  });
  const del2 = await call('admin', 'DELETE', `/roster/shift-types/${used.id}`);
  assert.equal(del2.status, 409);
  // 停用后不能用于新排班
  await ok('admin', 'PATCH', `/roster/shift-types/${used.id}`, { active: false });
  assert.equal((await call('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-06-02'], shiftTypeId: used.id })).status, 400);
});

test('角色权限：一线只看自己，无 roster/schedule 权限返回 403', async () => {
  const dayShift = await shiftByName('白班');
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a, ids.l1b], days: ['2026-06-08'], shiftTypeId: dayShift.id });

  // l1a 只能看到自己
  const l1View = await ok('l1a', 'GET', '/roster?from=2026-06-08&to=2026-06-14');
  assert.deepEqual(l1View.users.map((u: any) => u.id), [ids.l1a]);
  assert.ok(l1View.days.every((d: any) => d.userId === ids.l1a));
  assert.equal(l1View.permissions.seesAll, false);
  assert.equal(l1View.permissions.canEdit, false);
  assert.equal((await call('l1a', 'GET', `/roster/logs?userId=${ids.l1b}&day=2026-06-08`)).status, 403);
  assert.equal((await call('l1a', 'GET', `/roster/logs?userId=${ids.l1a}&day=2026-06-08`)).status, 200);

  // tam、l2、keeper、admin 能看全部排班
  for (const who of ['admin', 'tam', 'l2', 'keeper']) {
    const view = await ok(who, 'GET', '/roster?from=2026-06-08&to=2026-06-14');
    assert.ok(view.users.length >= 6, `${who} 应该能看到全部人员`);
  }

  // 修改排班（roster）仅给 tam/admin
  for (const who of ['l2', 'keeper', 'l1a']) {
    assert.equal((await call(who, 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-06-09'], shiftTypeId: dayShift.id })).status, 403);
    assert.equal((await call(who, 'POST', '/roster/copy-week', { targetWeekStart: '2026-06-15' })).status, 403);
    assert.equal((await call(who, 'GET', '/roster/people')).status, 403);
  }
});

test('跨天夜班 05:00 在岗、06:00 不在岗；24 小时班；区分休息与没有排班', async () => {
  const night = await shiftByName('夜班');
  const rest = await shiftByName('休息');
  const full24 = await ok('admin', 'POST', '/roster/shift-types', { name: '全天值班24H', shortName: '24H', startTime: '08:00', endTime: '08:00', onDuty: true, color: 'ok' });

  // l1a 在 2026-07-01 夜班 22:00-06:00；l1b 休息；l2 在 2026-07-01 24H 08:00-08:00；keeper 没有排班
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-07-01'], shiftTypeId: night.id });
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1b], days: ['2026-07-02'], shiftTypeId: rest.id });
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l2], days: ['2026-07-01'], shiftTypeId: full24.id });

  const at05 = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-07-02T05:00:00+08:00')}`);
  const row05 = (id: number) => at05.rows.find((r: any) => r.id === id);
  assert.equal(row05(ids.l1a).onDuty, true);
  assert.equal(row05(ids.l1a).shift.fromPreviousDay, true);
  assert.equal(row05(ids.l1a).shift.name, '夜班');
  assert.equal(row05(ids.l2).onDuty, true);
  assert.equal(row05(ids.l2).shift.isFullDay, true);
  assert.equal(row05(ids.l2).shift.fromPreviousDay, true);
  assert.equal(row05(ids.l1b).onDuty, false);
  assert.equal(row05(ids.l1b).status, 'off_duty');
  assert.equal(row05(ids.l1b).statusLabel, '休息');
  assert.equal(row05(ids.keeper).onDuty, false);
  assert.equal(row05(ids.keeper).status, 'unscheduled');
  assert.equal(row05(ids.keeper).statusLabel, '没有排班');
  // 在岗人员排在前面
  const firstOffIdx = at05.rows.findIndex((r: any) => !r.onDuty);
  assert.ok(firstOffIdx > 0 && at05.rows.slice(0, firstOffIdx).every((r: any) => r.onDuty));

  // 06:00 夜班刚结束（不在岗），24 小时班仍在岗
  const at06 = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-07-02T06:00:00+08:00')}`);
  assert.equal(at06.rows.find((r: any) => r.id === ids.l1a).onDuty, false);
  assert.equal(at06.rows.find((r: any) => r.id === ids.l2).onDuty, true);

  // 08:00 24 小时班结束
  const at08 = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-07-02T08:00:00+08:00')}`);
  assert.equal(at08.rows.find((r: any) => r.id === ids.l2).onDuty, false);

  // 按姓名搜索
  const filtered = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-07-02T05:00:00+08:00')}&q=l1a`);
  assert.deepEqual(filtered.rows.map((r: any) => r.id), [ids.l1a]);
});

test('夏令时地区的时间统一按 config.timezone 判断，不受夏令时影响', async () => {
  // 2026-03-08 是 America/New_York 夏令时切换日（02:00 跳到 03:00）
  // 美国东部 2026-03-07T16:00:00-05:00 = UTC 21:00 = Asia/Shanghai 2026-03-08 05:00
  // 美国东部 2026-03-08T01:00:00-05:00 = UTC 06:00 = Asia/Shanghai 2026-03-08 14:00
  // 美国东部 2026-03-08T03:30:00-04:00 = UTC 07:30 = Asia/Shanghai 2026-03-08 15:30
  assert.equal(config.timezone, 'Asia/Shanghai');
  const night = {
    userId: ids.l1a, day: '2026-03-07', shiftTypeId: 3, shiftName: '夜班', shiftShortName: '夜',
    shiftColor: 'warn' as const, shiftOnDuty: true, startTime: '22:00', endTime: '06:00', note: null, updatedAt: new Date().toISOString(),
  };
  const d1 = evaluateDutyAt(new Date('2026-03-07T16:00:00-05:00'), undefined, night, config.timezone);
  assert.equal(d1.onDuty, true);
  assert.equal(d1.shift?.fromPreviousDay, true);

  const d2 = evaluateDutyAt(new Date('2026-03-07T17:00:00-05:00'), undefined, night, config.timezone);
  assert.equal(d2.onDuty, false);

  const mid = {
    userId: ids.l1a, day: '2026-03-08', shiftTypeId: 2, shiftName: '中班', shiftShortName: '中',
    shiftColor: 'info' as const, shiftOnDuty: true, startTime: '14:00', endTime: '22:00', note: null, updatedAt: new Date().toISOString(),
  };
  const d3 = evaluateDutyAt(new Date('2026-03-08T03:30:00-04:00'), mid, undefined, config.timezone);
  assert.equal(d3.onDuty, true);

  const nightShift = await shiftByName('夜班');
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-03-07'], shiftTypeId: nightShift.id });
  const apiRes = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-03-07T16:00:00-05:00')}`);
  assert.equal(apiRes.day, '2026-03-08');
  assert.equal(apiRes.rows.find((r: any) => r.id === ids.l1a).onDuty, true);
});

test('改班次时间不影响以前的排班记录，新排班使用新时间', async () => {
  const custom = await ok('admin', 'POST', '/roster/shift-types', { name: '早班测试', shortName: '早测', startTime: '08:00', endTime: '17:00', onDuty: true, color: 'info' });
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-07-10'], shiftTypeId: custom.id });

  await ok('admin', 'PATCH', `/roster/shift-types/${custom.id}`, { startTime: '10:00', endTime: '19:00' });
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-07-11'], shiftTypeId: custom.id });

  const view = await ok('tam', 'GET', '/roster?from=2026-07-10&to=2026-07-11');
  const d10 = view.days.find((d: any) => d.userId === ids.l1a && d.day === '2026-07-10');
  const d11 = view.days.find((d: any) => d.userId === ids.l1a && d.day === '2026-07-11');
  assert.equal(d10.startTime, '08:00');
  assert.equal(d10.endTime, '17:00');
  assert.equal(d11.startTime, '10:00');
  assert.equal(d11.endTime, '19:00');

  // 在岗判断也按当时的快照时间：08:30 在 7/10 在岗，在 7/11 不在岗
  const r10 = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-07-10T08:30:00+08:00')}`);
  const r11 = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-07-11T08:30:00+08:00')}`);
  assert.equal(r10.rows.find((r: any) => r.id === ids.l1a).onDuty, true);
  assert.equal(r11.rows.find((r: any) => r.id === ids.l1a).onDuty, false);
});

test('批量写入、复制上周只填空白、覆盖预览、冲突检测与修改记录', async () => {
  const dayShift = await shiftByName('白班');
  const midShift = await shiftByName('中班');
  const restShift = await shiftByName('休息');

  // 写入上周 2026-08-03..07
  const w1 = await ok('tam', 'POST', '/roster/batch', {
    userIds: [ids.l1a, ids.l1b],
    days: ['2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07'],
    shiftTypeId: dayShift.id,
    note: '第一周',
  });
  assert.equal(w1.applied, true);
  assert.equal(w1.writtenCount, 10);

  // 重复写入完全相同的内容，不产生变化也不多写日志
  const w1Again = await ok('tam', 'POST', '/roster/batch', {
    userIds: [ids.l1a, ids.l1b],
    days: ['2026-08-03'],
    shiftTypeId: dayShift.id,
    note: '第一周',
  });
  assert.equal(w1Again.writtenCount, 0);
  assert.equal(w1Again.unchangedCount, 2);

  // 本周 2026-08-10 先排 l1a 中班
  await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-08-10'], shiftTypeId: midShift.id });

  // 复制上周默认只填空白（不覆盖 l1a 2026-08-10）
  const copied = await ok('tam', 'POST', '/roster/copy-week', { targetWeekStart: '2026-08-10', userIds: [ids.l1a, ids.l1b] });
  assert.equal(copied.applied, true);
  assert.equal(copied.writtenCount, 9);
  assert.equal(copied.skippedExistingCount, 1);
  const view = await ok('tam', 'GET', '/roster?from=2026-08-10&to=2026-08-16');
  assert.equal(view.days.find((d: any) => d.userId === ids.l1a && d.day === '2026-08-10').shiftName, '中班');

  // 再复制一次无变化
  const copiedAgain = await ok('tam', 'POST', '/roster/copy-week', { targetWeekStart: '2026-08-10', userIds: [ids.l1a, ids.l1b] });
  assert.equal(copiedAgain.writtenCount, 0);
  assert.equal(copiedAgain.skippedExistingCount, 10);

  // 覆盖模式复制上周：先返回差异预览
  const copyPreview = await ok('tam', 'POST', '/roster/copy-week', { targetWeekStart: '2026-08-10', userIds: [ids.l1a, ids.l1b], overwrite: true });
  assert.equal(copyPreview.needsConfirm, true);
  assert.equal(copyPreview.overwriteCount, 1);
  assert.equal(copyPreview.overwrites[0].shiftName, '中班');
  assert.equal(copyPreview.overwrites[0].newShiftName, '白班');

  // 确认期间别人改掉了该格 -> 必须返回 409 冲突
  await ok('admin', 'POST', '/roster/batch', {
    userIds: [ids.l1a], days: ['2026-08-10'], shiftTypeId: restShift.id, confirm: true,
    expected: [{ userId: ids.l1a, day: '2026-08-10', shiftTypeId: midShift.id }],
  });
  const staleCopy = await call('tam', 'POST', '/roster/copy-week', {
    targetWeekStart: '2026-08-10', userIds: [ids.l1a, ids.l1b], overwrite: true, confirm: true,
    expected: copyPreview.overwrites.map((o: any) => ({ userId: o.userId, day: o.day, shiftTypeId: o.shiftTypeId, updatedAt: o.updatedAt })),
  });
  assert.equal(staleCopy.status, 409);

  // 重新预览后再确认：期间有人新增了预览之外的格子，也必须冲突
  const preview2 = await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a, ids.l1b], days: ['2026-08-17', '2026-08-18'], shiftTypeId: dayShift.id });
  assert.equal(preview2.applied, true);
  const owPreview = await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-08-17', '2026-08-19'], shiftTypeId: midShift.id });
  assert.equal(owPreview.needsConfirm, true);
  // 别人把空白的 2026-08-19 填上了
  await ok('admin', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-08-19'], shiftTypeId: restShift.id });
  const conflictNewCell = await call('tam', 'POST', '/roster/batch', {
    userIds: [ids.l1a], days: ['2026-08-17', '2026-08-19'], shiftTypeId: midShift.id, confirm: true,
    expected: owPreview.overwrites.map((o: any) => ({ userId: o.userId, day: o.day, shiftTypeId: o.shiftTypeId, updatedAt: o.updatedAt })),
  });
  assert.equal(conflictNewCell.status, 409);

  // 正常确认覆盖 + 修改记录验证
  const owPreviewOk = await ok('tam', 'POST', '/roster/batch', { userIds: [ids.l1a], days: ['2026-08-17'], shiftTypeId: midShift.id, note: '调班' });
  const applied = await ok('tam', 'POST', '/roster/batch', {
    userIds: [ids.l1a], days: ['2026-08-17'], shiftTypeId: midShift.id, note: '调班', confirm: true,
    expected: owPreviewOk.overwrites.map((o: any) => ({ userId: o.userId, day: o.day, shiftTypeId: o.shiftTypeId, updatedAt: o.updatedAt })),
  });
  assert.equal(applied.applied, true);
  const logs = await ok('tam', 'GET', `/roster/logs?userId=${ids.l1a}&day=2026-08-17`);
  assert.equal(logs.rows.length, 2);
  assert.equal(logs.rows[0].oldShiftName, '白班');
  assert.equal(logs.rows[0].newShiftName, '中班');
  assert.equal(logs.rows[0].newNote, '调班');
  assert.equal(logs.rows[1].oldShiftName, null);
  assert.equal(logs.rows[1].newShiftName, '白班');
});

test('停用人员与不存在人员返回 400；停用人员历史排班继续显示', async () => {
  const dayShift = await shiftByName('白班');
  const inactiveUser = await insert<{ id: number }>(pool, 'users', {
    username: 'inactive.emp', name: '已离职员工', roles: ['l1'], active: true, passwordHash: 'scrypt$x$y',
  });
  await ok('tam', 'POST', '/roster/batch', { userIds: [inactiveUser.id], days: ['2026-09-01'], shiftTypeId: dayShift.id });
  await ok('admin', 'PATCH', `/users/${inactiveUser.id}`, { active: false });

  assert.equal((await call('tam', 'POST', '/roster/batch', { userIds: [inactiveUser.id], days: ['2026-09-02'], shiftTypeId: dayShift.id })).status, 400);
  assert.equal((await call('tam', 'POST', '/roster/batch', { userIds: [999999], days: ['2026-09-02'], shiftTypeId: dayShift.id })).status, 400);

  const view = await ok('tam', 'GET', '/roster?from=2026-09-01&to=2026-09-07');
  assert.ok(view.users.some((u: any) => u.id === inactiveUser.id && u.active === false));
  assert.ok(view.days.some((d: any) => d.userId === inactiveUser.id && d.day === '2026-09-01'));

  const people = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-09-01T10:00:00+08:00')}`);
  assert.ok(!people.rows.some((p: any) => p.id === inactiveUser.id));
});

test('上门数与 /people 完全一致', async () => {
  const t1 = await newTicket();
  await ok('tam', 'POST', `/tickets/${t1.id}/visits`, { engineerId: ids.l1a, scheduledAt: '2026-09-15T10:00:00+08:00' });
  const t2 = await newTicket();
  await ok('tam', 'POST', `/tickets/${t2.id}/visits`, { engineerId: ids.l1a, scheduledAt: '2026-09-15T14:00:00+08:00' });
  const t3 = await newTicket();
  const v3 = await ok('tam', 'POST', `/tickets/${t3.id}/visits`, { engineerId: ids.l1a, scheduledAt: '2026-09-15T16:00:00+08:00' });
  await ok('tam', 'POST', `/tickets/${t3.id}/visits/${v3.id}/cancel`, { reason: '测试取消' });
  const t4 = await newTicket();
  await ok('tam', 'POST', `/tickets/${t4.id}/visits`, { engineerId: ids.l1a, scheduledAt: '2026-09-16T09:00:00+08:00' });
  const t5 = await newTicket();
  const v5 = await ok('tam', 'POST', `/tickets/${t5.id}/visits`, { engineerId: ids.l1b, scheduledAt: '2026-09-15T11:00:00+08:00' });
  await ok('l1b', 'POST', `/tickets/${t5.id}/visits/${v5.id}/arrive`, { at: '2026-09-15T11:05:00+08:00', note: '测试到场' });

  const oldPeople = await ok('tam', 'GET', '/people?date=2026-09-15');
  const rosterPeople = await ok('tam', 'GET', `/roster/people?at=${encodeURIComponent('2026-09-15T12:00:00+08:00')}`);

  const oldMap = new Map<number, any>(oldPeople.rows.map((r: any) => [r.id, r]));
  assert.equal(rosterPeople.rows.length, oldPeople.rows.length);
  for (const r of rosterPeople.rows) {
    const o = oldMap.get(r.id);
    assert.ok(o);
    assert.equal(r.dayVisits, o.dayVisits, `dayVisits 不一致：${r.name}`);
    assert.equal(r.openVisits, o.openVisits, `openVisits 不一致：${r.name}`);
  }
  assert.equal(rosterPeople.rows.find((r: any) => r.id === ids.l1a).dayVisits, 2);
  assert.equal(rosterPeople.rows.find((r: any) => r.id === ids.l1a).openVisits, 3);
  assert.equal(rosterPeople.rows.find((r: any) => r.id === ids.l1b).dayVisits, 1);
  assert.equal(rosterPeople.rows.find((r: any) => r.id === ids.l1b).openVisits, 1);
});

test('性能：200 人 × 31 天批量写入小于 3 秒，月视图读取小于 1 秒，并限制超限请求', async () => {
  const dayShift = await shiftByName('白班');
  const usernames = Array.from({ length: 200 }, (_, i) => `perf.u${i + 1}`);
  const names = Array.from({ length: 200 }, (_, i) => `压测人员${String(i + 1).padStart(3, '0')}`);
  const inserted = (await pool.query(
    `insert into users (username, name, roles, region, password_hash, active)
     select u, n, array['l1']::text[], '华东', 'scrypt$x$y', true
     from unnest($1::text[], $2::text[]) as t(u, n)
     returning id`,
    [usernames, names],
  )).rows;
  const userIds = inserted.map((r: any) => r.id);
  const days = Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);

  // 超过 200 人返回 400
  assert.equal((await call('tam', 'POST', '/roster/batch', { userIds: [...userIds, ids.l1a], days: ['2026-10-01'], shiftTypeId: dayShift.id })).status, 400);

  const wStart = performance.now();
  const written = await ok('tam', 'POST', '/roster/batch', { userIds, days, shiftTypeId: dayShift.id });
  const wMs = performance.now() - wStart;
  assert.equal(written.writtenCount, 200 * 31);
  assert.ok(wMs < 3000, `批量写入耗时 ${wMs.toFixed(0)}ms，超过 3000ms`);

  const rStart = performance.now();
  const view = await ok('tam', 'GET', '/roster?from=2026-10-01&to=2026-10-31');
  const rMs = performance.now() - rStart;
  assert.ok(view.users.length >= 200);
  assert.equal(view.days.length, 200 * 31);
  assert.ok(rMs < 1000, `月视图读取耗时 ${rMs.toFixed(0)}ms，超过 1000ms`);
});
