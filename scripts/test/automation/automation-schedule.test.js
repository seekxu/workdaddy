'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { nextRunAfter, advancePast, parseRRule, normalizeSchedule } = require('../../automation-schedule.js');

function at(year, month, day, hour = 0, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

function stamp(ms) {
  return new Date(ms).toLocaleString('sv-SE', { hour12: false });
}

const daily = { schedule_type: 'recurring', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30' };
const recurring = (rrule, extra = {}) => ({ schedule_type: 'recurring', rrule, ...extra });

test('rrule 解析保留间隔与时钟字段并拒绝非法规则', () => {
  const rule = parseRRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=5');
  assert.deepStrictEqual(rule.byday, [1, 3]);
  assert.strictEqual(rule.interval, 2);
  assert.strictEqual(rule.byhour, 9);
  assert.strictEqual(rule.byminute, 5);
  for (const bad of ['', 'FREQ=NOPE;BYHOUR=1', 'FREQ=WEEKLY;BYHOUR=9', 'FREQ=MONTHLY;BYHOUR=9']) {
    assert.strictEqual(parseRRule(bad), null);
  }
});

test('nextRunAfter 按频率、间隔与短月规则返回下一槽位', () => {
  const cases = [
    [daily, at(2026, 12, 10, 7, 0), '2026-12-10 08:30:00'],
    [daily, at(2026, 12, 10, 10, 0), '2026-12-11 08:30:00'],
    [recurring('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=0'), at(2026, 12, 8, 12, 0), '2026-12-09 09:00:00'],
    [recurring('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=9;BYMINUTE=0'), at(2026, 12, 7, 10, 0), '2026-12-21 09:00:00'],
    [recurring('FREQ=MONTHLY;BYMONTHDAY=31;BYHOUR=6;BYMINUTE=0'), at(2026, 1, 31, 12, 0), '2026-02-28 06:00:00'],
    [recurring('FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0'), at(2026, 1, 1, 10, 0), '2026-03-01 09:00:00'],
    [recurring('FREQ=YEARLY;INTERVAL=2;BYMONTH=1;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=0'), at(2026, 1, 1, 0, 30), '2028-01-01 00:00:00'],
    [recurring('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;BYHOUR=0;BYMINUTE=0'), at(2026, 3, 1, 0, 0), '2027-02-28 00:00:00'],
    [recurring('FREQ=HOURLY;INTERVAL=2'), at(2026, 12, 10, 10, 10), '2026-12-10 12:10:00'],
  ];
  for (const [schedule, after, expected] of cases) {
    assert.strictEqual(stamp(nextRunAfter(schedule, after)), expected);
  }
});

test('一次性任务只返回未来时刻，过期或无效规则不产生槽位', () => {
  const once = { schedule_type: 'once', scheduled_at: new Date(at(2026, 12, 11, 9, 0)).toISOString() };
  assert.strictEqual(nextRunAfter(once, at(2026, 12, 10, 10, 0)), at(2026, 12, 11, 9, 0));
  assert.strictEqual(nextRunAfter(once, at(2026, 12, 12, 10, 0)), undefined);
  const bounded = { ...daily, valid_until: new Date(at(2026, 12, 10, 23, 59)).toISOString() };
  assert.strictEqual(nextRunAfter(bounded, at(2026, 12, 10, 10, 0)), undefined);
  assert.strictEqual(nextRunAfter(recurring('FREQ=NOPE'), Date.now()), undefined);
});

test('advancePast 向前跟进水位，未过期保留原值', () => {
  assert.strictEqual(stamp(advancePast(daily, at(2026, 12, 1, 8, 30), at(2026, 12, 10, 10, 0))), '2026-12-11 08:30:00');
  assert.strictEqual(stamp(advancePast(daily, at(2026, 12, 10, 8, 30), at(2026, 12, 10, 7, 0))), '2026-12-10 08:30:00');
});

test('normalizeSchedule 兼容库行与规范化对象', () => {
  assert.strictEqual(normalizeSchedule({ schedule_type: 'once', scheduled_at: '2026-12-11T00:00:00Z' }).type, 'once');
  assert.strictEqual(normalizeSchedule({ type: 'recurring', rrule: 'FREQ=DAILY' }).type, 'recurring');
  assert.strictEqual(normalizeSchedule(null).type, 'recurring');
});
