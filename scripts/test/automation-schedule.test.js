'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  nextRunAfter, advancePast, parseRRule, normalizeSchedule,
} = require('../automation-schedule.js');

function at(year, month, day, hour = 0, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

function stamp(ms) {
  return new Date(ms).toLocaleString('sv-SE', { hour12: false });
}

const daily = { schedule_type: 'recurring', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30' };

test('rrule 解析保留间隔与时钟字段', () => {
  const rule = parseRRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=5');
  assert.deepStrictEqual(rule.byday, [1, 3]);
  assert.strictEqual(rule.interval, 2);
  assert.strictEqual(rule.byhour, 9);
  assert.strictEqual(rule.byminute, 5);
});

test('rrule 拒绝缺失或未知 FREQ', () => {
  assert.strictEqual(parseRRule(''), null);
  assert.strictEqual(parseRRule('FREQ=NOPE;BYHOUR=1'), null);
  assert.strictEqual(parseRRule('FREQ=WEEKLY;BYHOUR=9'), null);
  assert.strictEqual(parseRRule('FREQ=MONTHLY;BYHOUR=9'), null);
});

test('每天任务当天未到点返回当天槽位', () => {
  assert.strictEqual(stamp(nextRunAfter(daily, at(2026, 12, 10, 7, 0))), '2026-12-10 08:30:00');
});

test('每天任务到点后返回次日槽位', () => {
  assert.strictEqual(stamp(nextRunAfter(daily, at(2026, 12, 10, 10, 0))), '2026-12-11 08:30:00');
});

test('每周任务跳过不在 BYDAY 的日期', () => {
  const weekly = { schedule_type: 'recurring', rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=0' };
  assert.strictEqual(stamp(nextRunAfter(weekly, at(2026, 12, 8, 12, 0))), '2026-12-09 09:00:00');
});

test('每两周任务跳过中间一周', () => {
  const biweekly = { schedule_type: 'recurring', rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=9;BYMINUTE=0' };
  const next = nextRunAfter(biweekly, at(2026, 12, 7, 10, 0));
  assert.strictEqual(stamp(next), '2026-12-21 09:00:00');
});

test('每月 31 日在短月落到月末', () => {
  const monthly = { schedule_type: 'recurring', rrule: 'FREQ=MONTHLY;BYMONTHDAY=31;BYHOUR=6;BYMINUTE=0' };
  assert.strictEqual(stamp(nextRunAfter(monthly, at(2026, 1, 31, 12, 0))), '2026-02-28 06:00:00');
});

test('每月任务按间隔跳月', () => {
  const monthly = { schedule_type: 'recurring', rrule: 'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0' };
  assert.strictEqual(stamp(nextRunAfter(monthly, at(2026, 1, 1, 10, 0))), '2026-03-01 09:00:00');
});

test('每年任务按间隔跳年', () => {
  const yearly = { schedule_type: 'recurring', rrule: 'FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=0' };
  assert.strictEqual(stamp(nextRunAfter(yearly, at(2026, 1, 1, 0, 30))), '2028-01-01 00:00:00');
});

test('每年 2 月 29 日在非闰年落到 2 月 28 日', () => {
  const yearly = { schedule_type: 'recurring', rrule: 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;BYHOUR=0;BYMINUTE=0' };
  assert.strictEqual(stamp(nextRunAfter(yearly, at(2026, 3, 1, 0, 0))), '2027-02-28 00:00:00');
});

test('每小时任务按间隔顺延', () => {
  const hourly = { schedule_type: 'recurring', rrule: 'FREQ=HOURLY;INTERVAL=2' };
  assert.strictEqual(stamp(nextRunAfter(hourly, at(2026, 12, 10, 10, 10))), '2026-12-10 12:10:00');
});

test('一次性任务只返回未来时刻', () => {
  const once = { schedule_type: 'once', scheduled_at: new Date(at(2026, 12, 11, 9, 0)).toISOString() };
  assert.strictEqual(nextRunAfter(once, at(2026, 12, 10, 10, 0)), at(2026, 12, 11, 9, 0));
  assert.strictEqual(nextRunAfter(once, at(2026, 12, 12, 10, 0)), undefined);
});

test('有效期截止后不再返回槽位', () => {
  const bounded = {
    schedule_type: 'recurring',
    rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30',
    valid_until: new Date(at(2026, 12, 10, 23, 59)).toISOString(),
  };
  assert.strictEqual(nextRunAfter(bounded, at(2026, 12, 10, 10, 0)), undefined);
});

test('无效 rrule 不产生槽位', () => {
  assert.strictEqual(nextRunAfter({ schedule_type: 'recurring', rrule: 'FREQ=NOPE' }, Date.now()), undefined);
});

test('advancePast 把落后多个周期的水位推到未来', () => {
  const next = advancePast(daily, at(2026, 12, 1, 8, 30), at(2026, 12, 10, 10, 0));
  assert.strictEqual(stamp(next), '2026-12-11 08:30:00');
});

test('advancePast 在槽位未过期时保留原值', () => {
  const next = advancePast(daily, at(2026, 12, 10, 8, 30), at(2026, 12, 10, 7, 0));
  assert.strictEqual(stamp(next), '2026-12-10 08:30:00');
});

test('normalizeSchedule 兼容库行与规范化对象', () => {
  assert.strictEqual(normalizeSchedule({ schedule_type: 'once', scheduled_at: '2026-12-11T00:00:00Z' }).type, 'once');
  assert.strictEqual(normalizeSchedule({ type: 'recurring', rrule: 'FREQ=DAILY' }).type, 'recurring');
  assert.strictEqual(normalizeSchedule(null).type, 'recurring');
});
