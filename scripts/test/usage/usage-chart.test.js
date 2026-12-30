'use strict';
// 用量图表行为契约：堆叠分桶补齐空桶与归并、热力图日周汇总与渲染。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function extract(startMarker, endMarker, expose, extra) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, '源码切片缺失: ' + startMarker);
  const sandbox = { module: { exports: {} }, Object, Array, String, Number, Math, JSON, Date, isFinite, ...(extra || {}) };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\n' + expose, sandbox);
  return sandbox.__api;
}

const stackApi = () => extract('function usageStackBuckets', 'function conversationUsageHeadline', 'this.__api = { usageStackBuckets };');
const heatApi = () => extract('function tokenDaysFromStats', 'function heatCellDetailText',
  'this.__api = { tokenDaysFromStats, usageHeatmapData, usageHeatmapWeeksData, usageHeatLevel };');

const days = [
  { title: '2026-12-01', label: '12-01' }, { title: '2026-12-02', label: '12-02' },
  { title: '2026-12-03', label: '12-03' }, { title: '2026-12-04', label: '12-04' },
];

test('堆叠分桶补齐空桶，日/周/月共用同一份汇总', () => {
  const api = stackApi();
  const data = api.usageStackBuckets(days, [
    { day: '2026-12-01', model: 'model-a', value: 10 },
    { day: '2026-12-03', model: 'model-b', value: 5 },
  ], 'day', 6);
  assert.equal(data.buckets.length, 4);
  assert.equal(data.buckets.map((bucket) => bucket.label).join(','), '12-01,12-02,12-03,12-04');
  assert.equal(data.buckets[1].total, 0, '没有调用的日子保留为 0');
  assert.equal(data.buckets[0].values['model-a'], 10);
  assert.equal(data.buckets[0].values['model-b'], undefined, '桶内只保留当天出现的模型');

  const records = [{ day: '2026-12-01', model: 'model-a', value: 10 }, { day: '2026-12-04', model: 'model-a', value: 20 }];
  const week = api.usageStackBuckets(days, records, 'week', 6);
  assert.equal(week.buckets.length, 1);
  assert.equal(week.buckets[0].key, '2026-11-30', '2026-12-01 属于 11-30 起的一周');
  assert.equal(week.buckets[0].total, 30);
  const month = api.usageStackBuckets(days, records, 'month', 6);
  assert.equal(month.buckets.length, 1);
  assert.equal(month.buckets[0].key, '2026-12');
  assert.equal(month.buckets[0].label, '2026-12');
});

test('模型超过 6 个并入其他，空模型名归未识别，区间外记录不新增桶', () => {
  const api = stackApi();
  const records = Array.from({ length: 9 }, (_, index) => ({ day: '2026-12-02', model: 'model-' + index, value: index + 1 }));
  const data = api.usageStackBuckets(days, records, 'day', 6);
  assert.equal(data.series.length, 7, '6 个模型加其他');
  assert.equal(data.series[6].label, '其他');
  assert.equal(data.series[6].value, 6, '尾部三个模型并入其他');
  assert.equal(data.buckets[1].values[data.series[6].key], 6, '其他也参与桶内堆叠');
  assert.equal(data.buckets[1].total, 45, '总量不受归并影响');

  const sparse = api.usageStackBuckets(days, [
    { day: '2026-12-01', model: '', value: 7 }, { day: '2026-11-20', model: 'old-model', value: 99 },
  ], 'day', 6);
  assert.equal(sparse.series.length, 1);
  assert.equal(sparse.series[0].label, '未识别模型');
  assert.equal(sparse.buckets.length, 4, '区间外记录不能新增桶');
});

test('热力图数据铺平、按周合并与分级', () => {
  const api = heatApi();
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const todayKey = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const filled = api.tokenDaysFromStats({
    daily: [{ day: todayKey, calls: 2, input: 10, output: 5, cacheRead: 7, cacheWrite: 3, total: 18 }],
  }, 3);
  assert.equal(filled.length, 3);
  assert.equal(filled[2].title, todayKey, '最后一天是今天');
  assert.ok(filled[0].title < filled[1].title && filled[1].title < filled[2].title);
  assert.equal(filled[2].value, 18, 'total 优先');
  assert.equal(filled[2].calls, 2);
  assert.equal(filled[2].cacheRead, 7);
  assert.equal(filled[0].value, 0, '没有记录的日子补 0');

  const weeks = api.usageHeatmapWeeksData([
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
    { title: '2026-12-07', value: 5, calls: 1, input: 3, output: 1, cacheRead: 1, cacheWrite: 0 },
  ]);
  assert.equal(weeks.total, 2, '周一到周日算一周');
  assert.equal(weeks.weeks[0].key, '2026-11-30');
  assert.equal(weeks.weeks[0].value, 30);
  assert.equal(weeks.weeks[0].activeDays, 2);
  assert.equal(weeks.weeks[1].key, '2026-12-07');
  assert.equal(weeks.activeWeeks, 2);
  assert.equal(weeks.peak.key, '2026-11-30', '最高单周取总量最大的一周');

  [0, 1, 2, 3, 4].forEach((level, index) => assert.equal(api.usageHeatLevel([0, 1, 30, 60, 100][index], 100), level));
});

test('日视图与周视图渲染出可悬停的格子', () => {
  const api = extract('function tokenDaysFromStats', 'function renderUsageStack(',
    'this.__api = { renderUsageHeatmap, renderUsageWeeklyHeatmap };', {
      esc: (value) => String(value == null ? '' : value), escAttr: (value) => String(value == null ? '' : value),
      formatTokenCount: (value) => String(value == null ? 0 : value), window: { innerWidth: 1440, innerHeight: 900 },
    });
  const container = () => ({ innerHTML: '', querySelector() { return null; }, addEventListener() {}, closest() { return null; } });
  const daily = container();
  api.renderUsageHeatmap(daily, [
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-01', value: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
  ], (value) => String(value));
  assert.match(daily.innerHTML, /活跃天数<\/span><strong>2 \/ 3/);
  assert.match(daily.innerHTML, /data-heat-level="4"/, '最高单日是最深一级');
  assert.match(daily.innerHTML, /data-heat-detail="调用 1 输入 6 输出 2 缓存读取 2 缓存写入 0"/, '悬浮详情带四项构成');
  assert.match(daily.innerHTML, /data-heat-label="2026-12-06"/);

  const weekly = container();
  api.renderUsageWeeklyHeatmap(weekly, [
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
    { title: '2026-12-07', value: 5, calls: 1, input: 3, output: 1, cacheRead: 1, cacheWrite: 0 },
  ], (value) => String(value));
  assert.match(weekly.innerHTML, /wbs-heatmap-weekcell/, '周视图一格一周');
  assert.match(weekly.innerHTML, /活跃周数<\/span><strong>2 \/ 2/);
  assert.match(weekly.innerHTML, /最高单周<\/span><strong>11-30 起 30/);
});

test('热力图保留期覆盖一年，浮层不再残留热力图档位', () => {
  const tokenStats = fs.readFileSync(path.join(__dirname, '..', '..', 'token-stats.js'), 'utf8');
  assert.match(tokenStats, /const MAX_CACHE_DAYS = 366;/, '保留期覆盖一年');
  assert.doesNotMatch(injectSource, /data-overlay-heat-range|function renderOverlayHeat|function loadOverlayHeat/, '浮层热力图整段移除');
});
