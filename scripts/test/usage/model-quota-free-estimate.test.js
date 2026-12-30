'use strict';
// 免费模型额度估算行为锁：官方百分比优先、自身估值透传、跨账号借用、周期锚点与账单修订回写。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function functionBlock(marker) {
  const start = daemonSource.indexOf(marker);
  assert.ok(start > 0, '缺少 ' + marker);
  let depth = 0;
  for (let i = daemonSource.indexOf('{', start); i < daemonSource.length; i++) {
    if (daemonSource[i] === '{') depth += 1;
    else if (daemonSource[i] === '}' && --depth === 0) return daemonSource.slice(start, i + 1);
  }
  throw new Error('花括号不配对: ' + marker);
}

function sliceBetween(from, to) {
  const start = daemonSource.indexOf(from);
  const end = daemonSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, '切片失败: ' + from);
  return daemonSource.slice(start, end);
}

function loadSandbox(state) {
  const RealDate = Date;
  const FakeDate = function (...args) { return new RealDate(...args); };
  FakeDate.now = () => state.now;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  const store = {
    listModelRateLimits: async () => state.limits || {},
    listModelUsage: async () => state.usage || {},
    listModelQuotaEstimates: async (uid) => (state.estimates || {})[uid] || {},
    listAllModelQuotaEstimates: async () => state.estimates || {},
    listModelCreditTotals: async (uid, from, to) => (from >= to ? {}
      : (state.totalsByUid ? (state.totalsByUid[uid] || {}) : (state.totals || {}))),
    listModelCreditSamples: async (uid, from, to) => (state.creditSamples || []).filter((s) => s && s.requestTime >= from && s.requestTime < to),
    listModelQuotaCycles: async (uid) => (state.cycles && state.cycles[uid]) || {},
    saveModelQuotaCycle: async ({ uid, modelId, anchorAt }) => {
      state.cycles = state.cycles || {};
      const prev = (state.cycles[uid] = state.cycles[uid] || {})[modelId];
      state.cycles[uid][modelId] = { anchorAt: prev && prev.anchorAt < anchorAt ? prev.anchorAt : anchorAt };
      (state.savedCycles = state.savedCycles || []).push({ uid, modelId, anchorAt });
    },
    saveModelQuotaEstimate: async (row) => { (state.savedEstimates = state.savedEstimates || []).push(row); },
    saveCreditRecords: async (uid, records) => {
      (state.billingSaved = state.billingSaved || []).push({ uid, records });
      state.totalsByUid = state.totalsByUid || {};
      if (state.billingTotals) { state.totalsByUid[uid] = state.billingTotals; return; }
      const byModel = state.totalsByUid[uid] = state.totalsByUid[uid] || {};
      for (const r of records || []) {
        const prev = byModel[r.model] || { used: 0, count: 0 };
        byModel[r.model] = { used: prev.used + Number(r.credit), count: prev.count + 1 };
      }
    },
  };
  const sandbox = {
    isFinite, Number, String, Math, Object, Array, Map, Promise, JSON, Date: FakeDate,
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' },
    log: () => {}, fs: { readFileSync: () => '{}' },
    fetchUsageSinceAnchor: state.fetchUsage ? async (args) => {
      (state.billingCalls = state.billingCalls || []).push(args);
      return state.fetchUsage(args);
    } : undefined,
    currentAccount: () => ({ uid: state.uid || 'A' }),
    accountBackupFile: (uid) => 'account-' + uid + '.json',
    wdCompatDecryptAuthJson: (value) => value, wdCompatAuthToken: () => 'token',
    loadModelQuotaCatalog: async () => state.catalog || { lines: [], models: [] },
    loadModelQuotaProgress: async () => state.records || [],
    pickModelQuotaRecord: (records, freeId) => (records || []).find((r) => r && r.models && r.models.indexOf(freeId) !== -1) || null,
    todayStr: () => '2026-12-14', listDailyUsage: async () => ({}), accountCreditCache: new Map(),
    saveModelQuotaEstimateForLimit: async (args) => {
      (state.recomputed = state.recomputed || []).push(args);
      return { quotaCredit: 100, windowEnd: 9999999999999, resetAt: 0 };
    },
    CREDIT_USAGE_STORE: store,
    modelQuotaDayTokenTotals: async () => new Map(),
    modelQuotaWindowTokenTotals: async (uid, window) => {
      (state.tokenWindows = state.tokenWindows || []).push({ uid, window });
      const raw = typeof state.windowTokens === 'function' ? state.windowTokens(uid, window) : state.windowTokens;
      return raw || {};
    },
  };
  vm.createContext(sandbox);
  const lines = ['const MODEL_QUOTA_LOW_PERCENT =', 'const MODEL_QUOTA_EXHAUST_REASON =', 'const MODEL_QUOTA_ESTIMATE_WINDOW_MS =', 'const MODEL_QUOTA_PERIOD_MS =', 'const MODEL_QUOTA_TOKEN_METRIC =', 'const accountBillingRefreshAt = new Map();', 'const accountBillingRefreshPending = new Map();', 'const ACCOUNT_BILLING_REFRESH_MS ='];
  vm.runInContext(lines.map((marker) => {
    const at = daemonSource.indexOf(marker);
    return daemonSource.slice(at, daemonSource.indexOf('\n', at) + 1);
  }).join(''), sandbox);
  for (const marker of ['function modelQuotaMatchKey(', 'function modelQuotaEstimateWindow(', 'function modelQuotaEstimatePeriod(', 'function modelQuotaEstimatePercent(', 'function modelQuotaKeysFor(', 'function modelQuotaSumKeys(', 'function modelQuotaBillableTokens(', 'async function modelQuotaCycleAnchor(', 'async function backfillModelQuotaTokens(']) {
    vm.runInContext(functionBlock(marker), sandbox);
  }
  vm.runInContext(sliceBetween('const modelQuotaTokenBackfills = new Map();', 'async function backfillModelQuotaTokens('), sandbox);
  vm.runInContext(sliceBetween('async function refreshAccountBilling(', 'async function resolveModelQuotaForCurrentAccount()'), sandbox);
  vm.runInContext(sliceBetween('async function resolveModelQuotaForCurrentAccount()', 'async function listDailyUsage('), sandbox);
  return sandbox;
}

const NOW = 1797300000000;
const DAY = 86400000;
const CATALOG = {
  lines: [{ freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash' }],
  models: [{ id: 'hy4flash-free', name: 'Hy4 flash', aliases: [] }, { id: 'hy4std', name: 'Hy4 std', aliases: [] }],
};

async function freeModel(over) {
  const state = Object.assign({ now: NOW, uid: 'A', catalog: CATALOG }, over);
  const result = await loadSandbox(state).resolveModelQuotaForCurrentAccount();
  return { state, free: result.models.find((m) => m.id === 'hy4flash-free') };
}

test('免费行有自身估值：官方百分比优先，绝对额度透传，官方失效时由估值接管', async () => {
  const withOfficial = await freeModel({
    records: [{ models: ['hy4flash-free'], remainPercent: 35, resetAt: NOW + 1000, status: 'normal' }],
    estimates: { A: { hy4flashfree: { quotaCredit: 500, quotaTokens: 400000, windowEnd: NOW, resetAt: NOW - 1000 } } },
    totals: { hy4flashfree: { used: 100, count: 4 } },
  });
  assert.deepEqual(
    [withOfficial.free.remainPercent, withOfficial.free.estimateQuota, withOfficial.free.estimateQuotaTokens, withOfficial.free.estimateShared, withOfficial.free.estimatePercent, withOfficial.free.estimateResetAt],
    [35, 500, 400000, false, 80, NOW - 1000 + DAY],
    '官方百分比展示，估算值仍透传给悬浮换算'
  );
  const noOfficial = await freeModel({
    records: [],
    estimates: { A: { hy4flashfree: { quotaCredit: 500, windowEnd: NOW, resetAt: NOW - 2 * DAY - 3600000 } } },
    totals: { hy4flashfree: { used: 125, count: 5 } },
  });
  assert.deepEqual(
    [noOfficial.free.remainPercent, noOfficial.free.estimatePercent, noOfficial.free.estimateResetAt, noOfficial.free.estimateShared],
    [null, 75, NOW + DAY - 3600000, false],
    '官方失效时自身估值接管，周期锚点每 24 小时推进'
  );
});

test('本账号无估值才借用同套餐：额度共享，周期锚点用本账号自己的 6004 或最早消耗', async () => {
  const ownReset = NOW - 3600000;
  const borrowed = await freeModel({
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: { A: [{ modelId: 'hy4flash-free', reasonCode: 6004, resetAt: ownReset }] },
    totals: { hy4flashfree: { used: 200, count: 8 } },
  });
  assert.deepEqual([borrowed.free.estimateQuota, borrowed.free.estimateQuotaTokens, borrowed.free.estimateShared, borrowed.free.estimateResetAt],
    [800, 600000, true, ownReset + DAY], '借用只换额度大小，锚点用本账号 6004 解封时间');

  const earliest = NOW - 5 * 3600000;
  const borrowedState = {
    estimates: { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: {},
    totals: { hy4flashfree: { used: 200, count: 8 } },
  };
  const withSamples = await freeModel({
    ...borrowedState,
    creditSamples: [
      { model: 'hy4flash-free', requestTime: earliest },
      { model: 'hy4flash-free', requestTime: NOW - 2 * 3600000 },
      { model: 'other-model', requestTime: NOW - 9 * 3600000 },
      { model: 'hy4flash-free', requestTime: NOW - 25 * 3600000 },
    ],
  });
  assert.deepEqual([withSamples.free.estimateResetAt, withSamples.free.estimatePercent], [earliest + DAY, 75]);
  assert.deepEqual(withSamples.state.savedCycles, [{ uid: 'A', modelId: 'hy4flash-free', anchorAt: earliest }]);

  const keptAnchor = NOW - 6 * 3600000;
  const existing = await freeModel({
    ...borrowedState,
    creditSamples: [{ model: 'hy4flash-free', requestTime: NOW - 5 * 3600000 }],
    cycles: { A: { 'hy4flash-free': { anchorAt: keptAnchor } } },
  });
  assert.deepEqual([existing.free.estimateResetAt, existing.free.estimatePercent, (existing.state.savedCycles || []).length],
    [keptAnchor + DAY, 75, 0], '既有更早锚点不被后移');
});

test('6000 请求受限不当额度锚点，同模型并存时展示 6004', async () => {
  const earliest = NOW - 5 * 3600000;
  const with6000 = await freeModel({
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 800, quotaTokens: 600000, windowEnd: NOW, resetAt: 9999999999999 } } },
    limits: { A: [{ modelId: 'hy4flash-free', reasonCode: 6000, resetAt: NOW + 6 * 3600000, observedAt: NOW }] },
    totals: { hy4flashfree: { used: 200, count: 8 } },
    creditSamples: [{ model: 'hy4flash-free', requestTime: earliest }],
  });
  assert.equal(with6000.free.estimateResetAt, earliest + DAY, '6000 的 resetAt 不是周期锚点');
  assert.deepEqual(with6000.state.savedCycles, [{ uid: 'A', modelId: 'hy4flash-free', anchorAt: earliest }]);

  const both = await freeModel({
    records: [],
    limits: { A: [
      { modelId: 'hy4flash-free', reasonCode: 6000, resetAt: NOW + 9 * 3600000, observedAt: NOW },
      { modelId: 'hy4flash-free', reasonCode: 6004, resetAt: NOW + 2 * 3600000, observedAt: NOW },
    ] },
    totals: { hy4flashfree: { used: 0, count: 0 } },
  });
  assert.deepEqual([both.free.limitReason, both.free.limitResetAt], [6004, NOW + 2 * 3600000]);
});

test('旧估值缺 token 额度按原窗口补算回写，计费 token 排除缓存命中', async () => {
  const start = NOW - 26 * 3600000;
  const end = NOW - 2 * 3600000;
  const old = await freeModel({
    records: [],
    estimates: { A: { hy4flashfree: { quotaCredit: 500, quotaTokens: 0, windowStart: start, windowEnd: end, resetAt: end } } },
    totals: { hy4flashfree: { used: 100, count: 4 } },
    windowTokens: { hy4flashfree: { used: 420000, count: 30 } },
  });
  assert.deepEqual([old.free.estimateQuotaTokens, old.free.estimateQuota, old.free.estimatePercent], [420000, 500, 80]);
  assert.deepEqual(old.state.tokenWindows.map((item) => [item.uid, item.window.start, item.window.end]), [['A', start, end]], '按原窗口扫描一次');
  const write = old.state.savedEstimates[0];
  assert.deepEqual([write.quotaTokens, write.tokensMetric, write.windowEnd, write.resetAt], [420000, 2, end, end]);

  const billable = loadSandbox({ now: NOW, uid: 'A' }).modelQuotaBillableTokens;
  assert.deepEqual([
    billable({ input: 1000000, cacheRead: 940000, output: 2000, cacheWrite: 0 }),
    billable({ input: 1000, cacheRead: 5000, output: 100, cacheWrite: 50 }),
    billable(null),
  ], [62000, 150, 0]);
});

test('借用估值在账单修订后抬高积分并回写，token 额度保留', async () => {
  const start = NOW - 20 * 3600000;
  const end = NOW - 3600000;
  const { state, free } = await freeModel({
    records: [],
    estimates: { B: { hy4flashfree: { quotaCredit: 166.72, quotaTokens: 9000000, tokensMetric: 2, windowStart: start, windowEnd: end, resetAt: end + 3600000 } } },
    limits: {},
    totalsByUid: { B: { hy4flashfree: { used: 166.72, count: 12 } } },
    billingTotals: { hy4flashfree: { used: 407.69, count: 14 } },
    fetchUsage: async () => ({ records: [{ requestId: 'old-1', model: 'hy4flash-free', credit: 120 }, { requestId: 'old-2', model: 'hy4flash-free', credit: 287.69 }] }),
  });
  assert.equal(state.billingCalls.length, 2, '当前账号与出借账号都刷新账单');
  assert.deepEqual(state.billingSaved.map((item) => item.uid), ['A', 'B']);
  assert.deepEqual([free.estimateQuota, free.estimateQuotaTokens, free.estimateShared], [407.69, 9000000, true]);
  const write = state.savedEstimates[0];
  assert.deepEqual([write.uid, write.quotaCredit, write.tokensMetric, write.quotaTokens], ['B', 407.69, 2, 9000000]);
});
