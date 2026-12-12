'use strict';

// 官方定时任务的「下一个槽位」计算。语义与本地调度器保持一致：本地时区、
// BYHOUR/BYMINUTE 落在本地时钟、WEEKLY 按周一对齐、MONTHLY 遇到不存在的日期
// 取当月最后一天。同步引擎只用它处理两种场景：任务正在执行时把水位抬到下一次，
// 以及把明显落后的槽位推到未来。纯函数，不读数据库、不读写文件。

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const SUPPORTED_FREQ = new Set(['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
const DAILY_SCAN_LIMIT = 732;
const MONTHLY_SCAN_LIMIT = 26;
const YEARLY_SCAN_LIMIT = 8;
const ADVANCE_LIMIT = 400;

function toInteger(value, fallback) {
  const number = Number.parseInt(String(value == null ? '' : value), 10);
  return Number.isFinite(number) ? number : fallback;
}

function toClampedInteger(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number.parseInt(String(value), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function toIsoMs(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function startOfDayMs(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// 周一为一周起点，与调度器的周对齐算法一致。
function startOfWeekMs(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  const offset = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - offset);
  return date.getTime();
}

function parseByDay(value) {
  if (!value) return [];
  const days = String(value).split(',')
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean)
    .map((code) => {
      const index = WEEKDAY_CODES.indexOf(code);
      return index >= 0 ? index : -1;
    })
    .filter((index) => index >= 0);
  return [...new Set(days)].sort((a, b) => a - b);
}

function parseIntList(value, min, max) {
  if (!value) return [];
  const numbers = String(value).split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => Number.parseInt(part, 10))
    .filter((number) => Number.isFinite(number) && number >= min && number <= max);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

function parseRRule(text) {
  const fields = new Map();
  for (const part of String(text || '').split(';')) {
    const pair = part.split('=');
    if (pair.length < 2) continue;
    const key = pair[0].trim().toUpperCase();
    const value = pair.slice(1).join('=').trim().toUpperCase();
    if (key && value) fields.set(key, value);
  }
  const freq = fields.get('FREQ');
  if (!SUPPORTED_FREQ.has(freq)) return null;
  const byday = parseByDay(fields.get('BYDAY'));
  const bymonthday = parseIntList(fields.get('BYMONTHDAY'), 1, 31);
  const bymonth = parseIntList(fields.get('BYMONTH'), 1, 12);
  if (freq === 'WEEKLY' && !byday.length) return null;
  if (freq === 'MONTHLY' && !bymonthday.length) return null;
  if (freq === 'YEARLY' && (!bymonth.length || !bymonthday.length)) return null;
  const interval = Math.max(1, toInteger(fields.get('INTERVAL'), 1));
  return {
    freq,
    interval,
    byday: byday.length ? byday : undefined,
    bymonthday: bymonthday.length ? bymonthday : undefined,
    bymonth: bymonth.length ? bymonth : undefined,
    byhour: toClampedInteger(fields.get('BYHOUR'), 0, 23, 0),
    byminute: toClampedInteger(fields.get('BYMINUTE'), 0, 59, 0),
  };
}

function normalizeSchedule(row) {
  const source = row && typeof row === 'object' ? row : {};
  const type = String(source.schedule_type || source.type || 'recurring').trim().toLowerCase();
  return {
    type: type === 'once' ? 'once' : 'recurring',
    rrule: String(source.rrule || ''),
    scheduledAt: toIsoMs(source.scheduled_at ?? source.scheduledAt),
    validFrom: toIsoMs(source.valid_from ?? source.validFrom),
    validUntil: toIsoMs(source.valid_until ?? source.validUntil),
  };
}

function matchesByday(ms, byday) {
  if (!byday || !byday.length) return true;
  return byday.includes(new Date(ms).getDay());
}

function nextHourly(rule, afterMs, notBeforeMs) {
  const step = rule.interval * HOUR_MS;
  let candidate = Math.max(afterMs, notBeforeMs) + step;
  for (let guard = 0; guard <= 336; guard += 1) {
    if (candidate > afterMs && candidate >= notBeforeMs && matchesByday(candidate, rule.byday)) {
      return candidate;
    }
    candidate += step;
  }
  return undefined;
}

function nextDailyOrWeekly(rule, afterMs, notBeforeMs, validFrom) {
  const baseDay = startOfDayMs(validFrom ?? notBeforeMs);
  const baseWeek = startOfWeekMs(validFrom ?? notBeforeMs);
  const cursor = new Date(notBeforeMs);
  for (let step = 0; step <= DAILY_SCAN_LIMIT; step += 1) {
    const candidate = new Date(cursor);
    candidate.setDate(candidate.getDate() + step);
    candidate.setHours(rule.byhour, rule.byminute, 0, 0);
    const ms = candidate.getTime();
    if (ms <= afterMs || ms < notBeforeMs) continue;
    if (!matchesByday(ms, rule.byday)) continue;
    if (rule.freq === 'WEEKLY') {
      const weeks = Math.floor((startOfWeekMs(ms) - baseWeek) / (DAY_MS * 7));
      if (weeks < 0 || weeks % rule.interval !== 0) continue;
    } else {
      const days = Math.floor((startOfDayMs(ms) - baseDay) / DAY_MS);
      if (days < 0 || days % rule.interval !== 0) continue;
    }
    return ms;
  }
  return undefined;
}

function nextMonthly(rule, afterMs, notBeforeMs, validFrom) {
  const days = rule.bymonthday && rule.bymonthday.length ? rule.bymonthday : [1];
  const anchor = new Date(validFrom === undefined ? notBeforeMs : validFrom);
  const anchorIndex = anchor.getFullYear() * 12 + anchor.getMonth();
  const cursor = new Date(notBeforeMs);
  let year = cursor.getFullYear();
  let month = cursor.getMonth();
  for (let step = 0; step <= MONTHLY_SCAN_LIMIT; step += 1) {
    if ((year * 12 + month - anchorIndex) % rule.interval === 0) {
      const lastDay = new Date(year, month + 1, 0).getDate();
      for (const day of days) {
        const candidate = new Date(year, month, Math.min(day, lastDay), rule.byhour, rule.byminute, 0, 0);
        const ms = candidate.getTime();
        if (ms > afterMs && ms >= notBeforeMs) return ms;
      }
    }
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return undefined;
}

function nextYearly(rule, afterMs, notBeforeMs, validFrom) {
  const months = rule.bymonth && rule.bymonth.length ? rule.bymonth : [1];
  const days = rule.bymonthday && rule.bymonthday.length ? rule.bymonthday : [1];
  const startYear = new Date(notBeforeMs).getFullYear();
  const anchorYear = new Date(validFrom === undefined ? notBeforeMs : validFrom).getFullYear();
  for (let step = 0; step <= YEARLY_SCAN_LIMIT; step += 1) {
    const year = startYear + step;
    if ((year - anchorYear) % rule.interval !== 0) continue;
    for (const month of months) {
      const lastDay = new Date(year, month, 0).getDate();
      for (const day of days) {
        const candidate = new Date(year, month - 1, Math.min(day, lastDay), rule.byhour, rule.byminute, 0, 0);
        const ms = candidate.getTime();
        if (ms > afterMs && ms >= notBeforeMs) return ms;
      }
    }
  }
  return undefined;
}

// 与宿主 computeNextRunAt 对齐：once 只认 scheduled_at，且必须严格晚于 now；
// recurring 取 after 之后、有效期之内的第一个槽位。
function nextRunAfter(row, fromMs) {
  const schedule = normalizeSchedule(row);
  const after = Number.isFinite(fromMs) ? fromMs : Date.now();
  const notBefore = Math.max(after, schedule.validFrom === undefined ? -Infinity : schedule.validFrom);
  if (schedule.type === 'once') {
    if (schedule.scheduledAt === undefined) return undefined;
    if (schedule.scheduledAt <= after) return undefined;
    if (schedule.validFrom !== undefined && schedule.scheduledAt < schedule.validFrom) return undefined;
    if (schedule.validUntil !== undefined && schedule.scheduledAt > schedule.validUntil) return undefined;
    return schedule.scheduledAt;
  }
  const rule = parseRRule(schedule.rrule);
  if (!rule) return undefined;
  let next;
  if (rule.freq === 'HOURLY') next = nextHourly(rule, after, notBefore);
  else if (rule.freq === 'MONTHLY') next = nextMonthly(rule, after, notBefore, schedule.validFrom);
  else if (rule.freq === 'YEARLY') next = nextYearly(rule, after, notBefore, schedule.validFrom);
  else next = nextDailyOrWeekly(rule, after, notBefore, schedule.validFrom);
  if (next === undefined) return undefined;
  if (schedule.validUntil !== undefined && next > schedule.validUntil) return undefined;
  return next;
}

// 从旧槽位往前推，直到落在 now 之后。宿主用同一逻辑推进 next_run_at，
// 这里用于把「正在执行、但 next 还停在旧槽位」的组抬到下一个真实槽位。
function advancePast(row, nextRunAt, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  let candidate = Number.isFinite(nextRunAt) ? nextRunAt : now;
  // 槽位还在未来时原样保留：这条路径只处理「正在执行但 next 停在旧槽位」。
  if (candidate > now) return candidate;
  let next = nextRunAfter(row, candidate);
  let guard = 0;
  while (next !== undefined && next <= now && guard < ADVANCE_LIMIT) {
    if (next <= candidate) break;
    candidate = next;
    next = nextRunAfter(row, candidate);
    guard += 1;
  }
  if (next === undefined || next <= now) return nextRunAfter(row, now);
  return next;
}

module.exports = { nextRunAfter, advancePast, parseRRule, normalizeSchedule };
