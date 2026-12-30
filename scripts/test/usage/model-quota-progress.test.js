'use strict';

// 模型额度代查：免费行与进度归一、共享估值借用、撞限额当场反推落库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function quotaSandbox(options = {}) {
  const now = Number(options.now) || Date.now();
  const uid = options.uid || 'A';
  const calls = { listAll: 0, creditTotals: [], tokenWindows: [], saved: [], refreshed: [] };
  const start = daemonSource.indexOf('/* ================= 模型额度与计费进度');
  const end = daemonSource.indexOf('async function listDailyUsage');
  assert.ok(start > 0 && end > start, '模型额度代码段必须可定位');
  const sandbox = {
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn' }, log: options.log || (() => {}),
    fetch: () => { throw new Error('测试不允许联网'); }, AbortSignal: { timeout: () => null },
    JSON, Math, Number, String, Date, Array, Object, Map, Promise, Set, Error, path,
    fs: { readFileSync: () => JSON.stringify({ auth: { accessToken: 'token-' + uid } }) },
    currentAccount: () => ({ uid }), accountBackupFile: () => 'account-auth.json',
    wdCompatDecryptAuthJson: (value) => value, wdCompatAuthToken: (auth) => (auth && auth.accessToken) || '',
    todayStr: () => '2026-12-16', listDailyUsage: async () => ({}),
    accountCreditCache: { get: () => ({}) }, syncCurrentCreditUsage: async () => {},
    CREDIT_USAGE_STORE: {
      listModelRateLimits: async () => ({ [uid]: options.rateLimits || [] }),
      listModelUsage: async () => options.modelUsage || ({}), listModelQuotaCycles: async () => ({}),
      listModelQuotaEstimates: async () => options.ownEstimates || {},
      listAllModelQuotaEstimates: async () => { calls.listAll += 1; return options.allEstimates || {}; },
      listModelCreditTotals: async (ownerUid, from, to) => {
        calls.creditTotals.push({ ownerUid, start: from, end: to });
        return (options.creditTotals || (() => ({})))(ownerUid, { start: from, end: to }) || {};
      },
      saveModelQuotaEstimate: async (row) => { calls.saved.push(row); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  sandbox.loadModelQuotaCatalog = async () => options.catalog || { lines: [], models: [] };
  sandbox.loadModelQuotaProgress = async () => options.progress || [];
  sandbox.modelQuotaDayTokenTotals = async () => new Map(Object.entries(options.dayTokens || {}));
  sandbox.modelQuotaWindowTokenTotals = async (ownerUid, window) => {
    calls.tokenWindows.push({ uid: ownerUid, window });
    return (options.windowTokenTotals || (() => ({})))(ownerUid, window) || {};
  };
  sandbox.modelQuotaCycleAnchor = async () => options.anchor || (now - 2 * 60 * 60 * 1000);
  sandbox.refreshAccountBilling = async (ownerUid, opts) => { calls.refreshed.push({ ownerUid, opts }); return true; };
  return { sandbox, calls, now };
}

const helpers = quotaSandbox().sandbox;
const catalogOf = (models) => ({ lines: [], models: helpers.normalizeModelQuotaModels({ models }) });

test('免费额度行、进度记录与共享归属归一化', () => {
  const lines = helpers.normalizeModelQuotaLines({ productFeaturesConfig: { ModelRateLimitCap: { lines: [
    { freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash' },
    { freeId: '', paidId: 'broken' }, { paidId: 'no-free-id' }, null,
  ] } } });
  assert.equal(lines.length, 1, '缺 freeId 的行没有额度可查');
  assert.deepEqual({ ...lines[0] }, { freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash' });
  for (const input of [null, {}, { productFeaturesConfig: {} }, { productFeaturesConfig: { ModelRateLimitCap: { lines: [] } } }]) assert.equal(helpers.normalizeModelQuotaLines(input).length, 0);
  const normal = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 0, reset_at: 1797215549, shared_models: ['Hy4-Flash-Free-Alt', ''] });
  assert.equal(normal.remainPercent, 100); assert.equal(normal.resetAt, 1797215549000, 'reset_at 是秒');
  assert.equal(normal.status, 'normal'); assert.equal(normal.models.join(','), 'hy4flash-free,Hy4-Flash-Free-Alt');
  assert.equal(helpers.pickModelQuotaRecord([normal], 'HY4-FLASH-FREE-ALT'), normal, '共享额度大小写不敏感');
  assert.equal(helpers.pickModelQuotaRecord([normal], 'hy4flash'), null); assert.equal(helpers.pickModelQuotaRecord([normal], ''), null);
  const low = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 81, reset_at: 0 });
  assert.equal(low.remainPercent, 19); assert.equal(low.status, 'low'); assert.equal(low.resetAt, 0);
  const exhausted = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 100, reset_at: 10 });
  assert.equal(exhausted.remainPercent, 0); assert.equal(exhausted.status, 'exhausted');
  const creditUsing = helpers.normalizeModelQuotaRecord({ model: 'hy4flash-free', percent: 100, reset_at: 10, status: 'creditUsing' });
  assert.equal(creditUsing.status, 'creditUsing');
  for (const bad of [null, {}, { percent: 10 }, { model: 'x', percent: 'abc' }, { model: 'x', percent: -1 }]) assert.equal(helpers.normalizeModelQuotaRecord(bad), null);
});

test('模型目录优先走官方 console 路径，旧路径失败时回退，鉴权失败不重试', async () => {
  const calls = [];
  const h = quotaSandbox();
  const payload = { code: 0, data: { productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: 'hy4flash-free', paidId: 'hy4flash', displayName: 'Hy4 flash' }] } }, models: [{ id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' }] } };
  h.sandbox.fetch = async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => payload }; };
  const catalog = await h.sandbox.fetchModelQuotaCatalog('token');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/console\/enterprises\/personal\/models$/);
  assert.equal(catalog.lines.length, 1); assert.equal(catalog.models.length, 1);

  calls.length = 0;
  h.sandbox.fetch = async (url) => {
    calls.push(url);
    if (/\/console\//.test(url)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => payload };
  };
  const fallback = await h.sandbox.fetchModelQuotaCatalog('token');
  assert.equal(calls.length, 2);
  assert.match(calls[1], /\/v2\/enterprises\/personal\/models$/);
  assert.equal(fallback.models.length, 1);

  calls.length = 0;
  h.sandbox.fetch = async (url) => { calls.push(url); return { ok: false, status: 401, json: async () => ({}) }; };
  await assert.rejects(() => h.sandbox.fetchModelQuotaCatalog('token'), (error) => error.expired === true);
  assert.equal(calls.length, 1, '鉴权失败直接抛出交给续期重试');
});

test('免费行与付费配对行带出独立积分额度、免费重置时间与 creditUsing 状态', async () => {
  const now = Date.now();
  const resetAt = Math.floor((now + 3 * 3600000) / 1000) * 1000;
  const catalog = {
    lines: [{ freeId: 'deepseek-v4.1-flash', paidId: 'deepseek-v4.1-flash-sg', displayName: 'DeepSeek-V4.1-Flash' }],
    models: helpers.normalizeModelQuotaModels({ models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.00' },
      { id: 'deepseek-v4.1-flash-sg', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11' },
    ] }),
  };
  const progress = [helpers.normalizeModelQuotaRecord({ model: 'deepseek-v4.1-flash', percent: 100, reset_at: Math.round(resetAt / 1000), status: 'exhausted' })];
  const freeSandbox = quotaSandbox({ now, catalog, progress });
  const freeResult = await freeSandbox.sandbox.resolveModelQuotaForCurrentAccount();
  const freeRow = freeResult.models.find((m) => m.id === 'deepseek-v4.1-flash');
  const paidRow = freeResult.models.find((m) => m.id === 'deepseek-v4.1-flash-sg');
  assert.equal(freeRow.remainPercent, 0); assert.equal(freeRow.status, 'exhausted');
  assert.equal(freeRow.freeResetAt, resetAt); assert.equal(freeRow.creditPercent, null);
  assert.equal(freeRow.creditUsing, false, '还没花过积分时保留免费额度耗尽提示');
  assert.equal(freeRow.creditSpent, 0);
  assert.equal(paidRow.freePairId, 'deepseek-v4.1-flash'); assert.equal(paidRow.freeResetAt, resetAt);
  assert.equal(paidRow.freeRemainPercent, 0); assert.equal(paidRow.freeStatus, 'exhausted');
  assert.equal(paidRow.creditPercent, null); assert.equal(paidRow.creditQuota, null);
  assert.equal(paidRow.creditSpent, 0);

  const withPaidUsage = quotaSandbox({ now, catalog, progress,
    creditTotals: () => ({ 'deepseek-v4.1-flash-sg': { used: 95, count: 3 } }),
  });
  const spentFree = (await withPaidUsage.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'deepseek-v4.1-flash');
  assert.equal(spentFree.creditSpent, 95);
  assert.equal(spentFree.creditUsing, true, '免费额度耗尽后只要花过积分就切积分额度口径');

  const withEstimate = quotaSandbox({ now, catalog, progress,
    ownEstimates: { 'deepseek-v4.1-flash-sg': { quotaCredit: 500, quotaTokens: 800000, tokensMetric: 2, windowStart: now - 86400000, windowEnd: now - 3600000, resetAt: now - 3600000 } },
    creditTotals: () => ({ 'deepseek-v4.1-flash-sg': { used: 125, count: 3 } }),
  });
  const estPaid = (await withEstimate.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'deepseek-v4.1-flash-sg');
  assert.equal(estPaid.creditPercent, 75);
  assert.equal(estPaid.creditQuota, 500);
  assert.equal(estPaid.creditQuotaTokens, 800000);

  const limited = quotaSandbox({ now, catalog, progress,
    rateLimits: [{ modelId: 'deepseek-v4.1-flash-sg', reasonCode: 6004, observedAt: now - 1000, resetAt: now + 600000 }],
  });
  const limitedPaid = (await limited.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'deepseek-v4.1-flash-sg');
  assert.equal(limitedPaid.creditPercent, 0, '积分额度也撞到 6004 时才是整体限流');

  const usingProgress = [helpers.normalizeModelQuotaRecord({ model: 'deepseek-v4.1-flash', percent: 100, reset_at: Math.round(resetAt / 1000), status: 'creditUsing' })];
  const using = quotaSandbox({ now, catalog, progress: usingProgress });
  const usingFree = (await using.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'deepseek-v4.1-flash');
  assert.equal(usingFree.status, 'creditUsing');
  assert.equal(usingFree.creditUsing, true);
  assert.equal(usingFree.creditPercent, null, '没有积分估值时不假装满额');
});

test('免费行没有 6004 估值时按官方剩余百分比与本周期已用 token 反推悬浮额度', async () => {
  const now = Date.parse('2026-12-25T12:00:00+08:00');
  const resetAt = Math.floor((now + 3 * 3600 * 1000) / 1000) * 1000;
  const catalog = {
    lines: [{ freeId: 'hy4.1-flash', paidId: 'hy4.1-flash-paid', displayName: 'Hy4.1 flash' }],
    models: helpers.normalizeModelQuotaModels({ models: [
      { id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00' },
      { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', credits: 'x0.03' },
    ] }),
  };
  const progress = [helpers.normalizeModelQuotaRecord({ model: 'hy4.1-flash', percent: 94, reset_at: Math.round(resetAt / 1000), status: 'low' })];
  const h = quotaSandbox({
    now, catalog, progress,
    creditTotals: () => ({ 'hy4.1-flash-free': { used: 0, count: 16 } }),
    windowTokenTotals: () => ({ 'hy4.1-flash-free': { used: 6000000, count: 55 } }),
    dayTokens: { hy41flashfree: 6200000 },
    modelUsage: { 'hy4.1-flash-free': { used: 0, count: 16 } },
  });
  const row = (await h.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'hy4.1-flash');
  assert.equal(row.remainPercent, 6);
  assert.equal(row.dayTokens, 6200000, 'hy4.1-flash-free 账单与 token 别名要算到 hy4.1-flash');
  assert.equal(row.todayCalls, 16);
  assert.equal(row.estimateUsedTokens, 6000000);
  assert.ok(row.estimateQuotaTokens >= 6382978 && row.estimateQuotaTokens <= 6382980, '按 94% 已用反推总 token 额度');
  assert.equal(row.estimatePercent, 6);
  assert.equal(row.estimateQuota, 0);
});

test('模型倍率、目录条目与账单模型名归一', () => {
  assert.equal(helpers.modelQuotaCreditRate('x0.69 credits'), 0.69); assert.equal(helpers.modelQuotaCreditRate('x1.62'), 1.62);
  assert.equal(helpers.modelQuotaCreditRate('x0.00'), 0);
  for (const bad of ['', undefined, '免费', 'x']) assert.equal(helpers.modelQuotaCreditRate(bad), null);
  const models = helpers.normalizeModelQuotaModels({ models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits' },
    { id: 'step-5', name: 'Step-5', credits: 'x0.33', aliases: ['step-5-preview', ''] },
    { id: '', name: '缺 id' }, { name: '没有 id 字段' }, null,
  ] });
  assert.equal(models.length, 3); assert.equal(models[0].creditRate, 0); assert.equal(models[1].creditRate, 0.11); assert.equal(models[2].aliases.join(','), 'step-5-preview');
  assert.equal(helpers.normalizeModelQuotaModels(null).length, 0); assert.equal(helpers.normalizeModelQuotaModels({ models: 'oops' }).length, 0);
  assert.equal(helpers.modelQuotaMatchKey('hy4-flash-free'), helpers.modelQuotaMatchKey('hy4flash-free'));
  assert.equal(helpers.modelQuotaMatchKey('DeepSeek-V4.1-Flash'), helpers.modelQuotaMatchKey('deepseek-v4.1-flash'));
  assert.notEqual(helpers.modelQuotaMatchKey('hy4'), helpers.modelQuotaMatchKey('hy4std')); assert.equal(helpers.modelQuotaMatchKey(null), '');
  const catalog = [{ id: 'hy4flash-free', aliases: ['hy4flash-dev'] }, { id: 'hy4std', aliases: ['hy4free'] }];
  assert.equal(helpers.modelQuotaKeysFor(catalog, 'hy4-flash-free').join(','), 'hy4flashfree,hy4flashdev'); assert.equal(helpers.modelQuotaKeysFor(catalog, 'hy4flash-dev').join(','), 'hy4flashfree,hy4flashdev');
  assert.equal(helpers.modelQuotaKeysFor(catalog, 'hy4').join(','), 'hy4'); assert.equal(helpers.modelQuotaKeysFor(catalog, '').length, 0);
});

test('模型目录带出说明与有效活动，清理链接、过期活动与重复角标', () => {
  const now = Date.parse('2026-12-15T12:00:00+08:00');
  const models = helpers.normalizeModelQuotaModels({
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits', descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态', descriptionEn: 'DeepSeek flagship model, supporting 1M context window, native multimodal model' },
      { id: 'hy4flash-free', name: 'Hy4 flash', aliases: ['hy4free'], credits: 'x0.00', tags: ['craft', 'badge:限时免费:#FF0000', 'badge:限时免费:#FF0000', 'badge:'], descriptionZh: '<b>轻量</b>日常模型' },
      { id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69', tags: ['craft', 'badge:夜间折扣:#1E90FF'] },
    ],
    modelPromotions: [
      { id: 'deepseek-offpeak', enabled: true, modelIds: ['deepseek-v4.1-flash'], schedule: { validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2026-12-31T23:59:59+08:00' }, hover: { textZh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折去使用', textEn: 'Peak hours are full price; off-peak is 50% off', action: { labelZh: '去使用', type: 'selectModel' } } },
      { id: 'expired', enabled: true, modelIds: ['deepseek-v4.1-flash'], schedule: { validFrom: '2026-11-16T00:00:00+08:00', validUntil: '2026-12-01T00:00:00+08:00' }, hover: { textZh: '过期活动不该再出现' } },
      { id: 'disabled', enabled: false, modelIds: ['glm-5.3'], hover: { textZh: '停用活动' } },
      { id: 'alias-anchor', enabled: true, modelIds: ['hy4free'], hover: { textZh: '<a href="https://example.com">去使用</a>限时免费' } },
    ],
  }, now);
  const byId = (id) => models.find((m) => m.id === id); const deepseek = byId('deepseek-v4.1-flash');
  assert.equal(deepseek.descriptionZh, '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态');
  assert.equal(deepseek.descriptionEn, 'DeepSeek flagship model, supporting 1M context window, native multimodal model');
  assert.equal(deepseek.promotions.length, 1, '过期活动不能混进来');
  assert.equal(deepseek.promotions[0].zh, '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折'); assert.equal(deepseek.promotions[0].en, 'Peak hours are full price; off-peak is 50% off');
  const hy4 = byId('hy4flash-free');
  assert.equal(hy4.descriptionZh, '轻量日常模型', 'HTML 标签不进展示文案'); assert.equal(hy4.promotions.length, 1, '活动按别名也能归到模型');
  assert.equal(hy4.promotions[0].zh, '限时免费'); assert.equal(JSON.stringify(hy4.badges), JSON.stringify([{ label: '限时免费', color: '#FF0000' }]));
  const glm = byId('glm-5.3');
  assert.equal(glm.promotions.length, 0, '停用活动不展示'); assert.equal(glm.descriptionZh, '');
  assert.equal(JSON.stringify(glm.badges), JSON.stringify([{ label: '夜间折扣', color: '#1E90FF' }]));
  assert.equal(helpers.modelInfoCleanText('https://example.com 查看 去使用'), '查看');
});

test('反推窗口、周期与剩余百分比', () => {
  const day = 24 * 60 * 60 * 1000;
  const at = 1797200000000;
  const w0 = helpers.modelQuotaEstimateWindow(at, 0);
  assert.equal(w0.end, at); assert.equal(w0.end - w0.start, day);
  const resetAt = at + 5 * 3600000; const w1 = helpers.modelQuotaEstimateWindow(at, resetAt);
  assert.equal(w1.start, resetAt - day); assert.equal(w1.end, at);
  for (const [a, b] of [[0, 0], [null, 0], ['abc', 0]]) assert.equal(helpers.modelQuotaEstimateWindow(a, b), null);
  const anchor = 10 * day;
  const waiting = helpers.modelQuotaEstimatePeriod(anchor, anchor - 1000);
  assert.equal(waiting.waiting, true); assert.equal(waiting.end, anchor);
  const fresh = helpers.modelQuotaEstimatePeriod(anchor, anchor + 1000);
  assert.equal(fresh.waiting, false); assert.equal(fresh.start, anchor); assert.equal(fresh.end, anchor + day);
  const later = helpers.modelQuotaEstimatePeriod(anchor, anchor + 2 * day + 5000);
  assert.equal(later.start, anchor + 2 * day); assert.equal(later.end, anchor + 3 * day);
  assert.equal(helpers.modelQuotaEstimatePeriod(0, anchor), null); assert.equal(helpers.modelQuotaEstimatePeriod(anchor, 0), null);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, 250), 75); assert.equal(helpers.modelQuotaEstimatePercent(1000, 0), 100);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, 999.6), 0); assert.equal(helpers.modelQuotaEstimatePercent(1000, 1200), 0);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, -5), 100); assert.equal(helpers.modelQuotaEstimatePercent(0, 1), null);
  assert.equal(helpers.modelQuotaEstimatePercent(1000, NaN), null);
});

test('撞限额当场反推落库：积分与 token 同窗口，无效与存储失败不落库', async () => {
  const make = (store, log) => { const h = quotaSandbox({ log }); h.sandbox.CREDIT_USAGE_STORE = store; return h.sandbox; };
  const observation = { uid: 'owner', modelId: 'deepseek-v4.1-flash', observedAt: 1797238126708, resetAt: 1797307253000 };
  let saved = [];
  let sandbox = make({
    listModelCreditTotals: async (uid, from, to) => { assert.equal(uid, 'owner'); assert.ok(to > from); return { 'deepseek-v4.1-flash': { used: 112.17, count: 15 }, 'other-model': { used: 999, count: 3 } }; },
    saveModelQuotaEstimate: async (row) => { saved.push(row); },
  });
  const estimate = await sandbox.saveModelQuotaEstimateForLimit({ ...observation,
    tokenTotalsFor: async (window) => { assert.ok(window.start < window.end); return { 'deepseek-v4.1-flash': { used: 88000, count: 15 }, 'other-model': { used: 999999, count: 3 } }; } });
  assert.equal(estimate.quotaCredit, 112.17); assert.equal(estimate.quotaTokens, 88000);
  assert.equal(saved.length, 1); assert.equal(saved[0].quotaTokens, 88000);
  assert.equal(await sandbox.saveModelQuotaEstimateForLimit({ ...observation,
    stored: new Map([['deepseekv41flash', { windowEnd: 1797238126709 }]]), tokenTotalsFor: async () => ({}) }), null, '已有更新一轮估值时不重复落库');
  saved = [];
  sandbox = make({ listModelCreditTotals: async () => ({ 'hy4-flash-free': { used: 0, count: 5 } }), saveModelQuotaEstimate: async (row) => { saved.push(row); } });
  const freeObs = { uid: 'owner', modelId: 'hy4flash-free', observedAt: 1797407343515, resetAt: 1797468755000 };
  const free = await sandbox.saveModelQuotaEstimateForLimit({ ...freeObs, tokenTotalsFor: async () => ({ 'hy4-flash-free': { used: 3900000, count: 60 } }) });
  assert.equal(free.quotaCredit, 0); assert.equal(free.quotaTokens, 3900000); assert.equal(saved.length, 1);
  saved = [];
  assert.equal(await sandbox.saveModelQuotaEstimateForLimit({ ...freeObs, tokenTotalsFor: async () => ({}) }), null, '0/0 估值不落库');
  assert.equal(saved.length, 0);
  const logs = [];
  sandbox = make({ listModelCreditTotals: async () => ({ 'glm-5.3': { used: 100, count: 2 } }), saveModelQuotaEstimate: async () => { throw new Error('disk full'); } }, (line) => logs.push(String(line)));
  assert.equal(await sandbox.saveModelQuotaEstimateForLimit({ uid: 'owner', modelId: 'glm-5.3', observedAt: 1797238126708, resetAt: 1797307253000, tokenTotalsFor: async () => ({ 'glm-5.3': { used: 88000, count: 2 } }) }), null);
  assert.match(logs.at(-1), /保存额度估值失败/); assert.match(logs.at(-1), /disk full/);
});

test('只有 6004 用量限制参与反推，6000 请求受限不算额度', async () => {
  const now = Date.now();
  const catalog = catalogOf([{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }]);
  const blocked = quotaSandbox({ now, catalog, rateLimits: [{ modelId: 'glm-5.3', reasonCode: 6000, observedAt: now - 1000, resetAt: now + 3600000 }], creditTotals: () => ({ 'glm-5.3': { used: 100 } }) });
  const blockedModel = (await blocked.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'glm-5.3');
  assert.equal(blocked.calls.saved.length, 0); assert.equal(blockedModel.limitReason, 6000); assert.equal(blockedModel.estimateQuota, null);
  const exhaust = quotaSandbox({ now, catalog, rateLimits: [{ modelId: 'glm-5.3', reasonCode: 6004, observedAt: now - 1000, resetAt: now + 60000 }], creditTotals: () => ({ 'glm-5.3': { used: 112.5 } }), windowTokenTotals: () => ({ 'glm-5.3': { used: 88000 } }) });
  const exhaustModel = (await exhaust.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'glm-5.3');
  assert.equal(exhaust.calls.saved.length, 1); assert.equal(exhaust.calls.saved[0].quotaCredit, 112.5); assert.equal(exhaust.calls.saved[0].quotaTokens, 88000);
  assert.equal(exhaustModel.estimateQuota, 112.5); assert.equal(exhaustModel.estimateQuotaTokens, 88000); assert.equal(exhaust.calls.tokenWindows.length, 1);
});

test('跨账号共享估值取最新窗口并归一键，自身估值优先', async () => {
  const now = Date.now();
  const est = (quotaCredit, quotaTokens, windowStart, windowEnd) => ({ quotaCredit, quotaTokens, tokensMetric: 2, windowStart, windowEnd, resetAt: 0 });
  const catalog = catalogOf([
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits', aliases: ['DeepSeek-V4.1-Flash-Alt'] },
    { id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' },
  ]);
  const allEstimates = {
    B: { 'deepseek-v4.1-flash': est(100, 5000, now - 400000, now - 30000), 'glm-5.3': est(300, 12000, now - 300000, now - 5000) },
    C: { 'deepseek-v4.1-flash-alt': est(200, 9000, now - 200000, now - 1000), 'glm-5.3': est(999, 99999, now - 500000, now - 60000) },
  };
  const { sandbox, calls } = quotaSandbox({ now, catalog, allEstimates,
    creditTotals: (ownerUid) => (ownerUid === 'C' ? { 'deepseek-v4.1-flash': { used: 50 } } : { 'glm-5.3': { used: 80 } }) });
  const result = await sandbox.resolveModelQuotaForCurrentAccount();
  const pick = (id) => result.models.find((m) => m.id === id);
  const deepseek = pick('deepseek-v4.1-flash'); const glm = pick('glm-5.3');
  assert.equal(deepseek.estimateShared, true); assert.equal(deepseek.estimateQuota, 200, 'C 的 windowEnd 最新且别名同一归键');
  assert.equal(deepseek.estimateQuotaTokens, 9000); assert.equal(glm.estimateQuota, 300); assert.equal(calls.listAll, 1);
  assert.ok(calls.refreshed.some((call) => call.ownerUid === 'C'));
  const own = quotaSandbox({ now, catalog: catalogOf([{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }]),
    ownEstimates: { 'glm-5.3': est(150, 7000, now - 100000, now - 5000) },
    allEstimates: { C: { 'glm-5.3': est(900, 99000, now - 50000, now - 1000) } } });
  const ownModel = (await own.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'glm-5.3');
  assert.equal(ownModel.estimateShared, false); assert.equal(ownModel.estimateQuota, 150); assert.equal(own.calls.listAll, 0, '自身估值齐全时不读取其他账号估值');
});

test('借用账号账单更大时重算并回写，旧估值按原窗口回填 token', async () => {
  const now = Date.now();
  const est = (quotaCredit, quotaTokens, tokensMetric, windowStart, windowEnd, resetAt) => ({ quotaCredit, quotaTokens, tokensMetric, windowStart, windowEnd, resetAt });
  const catalog = catalogOf([{ id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69' }]);
  const start = now - 20 * 3600000;
  const end = now - 3600000;
  const borrowed = quotaSandbox({ now, catalog,
    allEstimates: { B: { 'glm-5.3': est(166.72, 9000000, 2, start, end, end + 3600000) } },
    creditTotals: (ownerUid, window) => (ownerUid === 'B' && window.start === start && window.end === end ? { 'glm-5.3': { used: 407.69, count: 14 } } : {}) });
  const borrowedModel = (await borrowed.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'glm-5.3');
  assert.equal(borrowedModel.estimateShared, true); assert.equal(borrowedModel.estimateQuota, 407.69, '按出借账号最新窗口账单抬高额度');
  assert.equal(borrowedModel.estimateQuotaTokens, 9000000);
  const write = borrowed.calls.saved.find((row) => row.uid === 'B' && row.modelId === 'glm-5.3');
  assert.ok(write); assert.equal(write.quotaCredit, 407.69); assert.equal(write.quotaTokens, 9000000); assert.equal(write.tokensMetric, 2);
  assert.ok(borrowed.calls.refreshed.some((call) => call.ownerUid === 'B'));

  const oldStart = now - 26 * 3600000; const oldEnd = now - 2 * 3600000;
  const backfill = quotaSandbox({ now, catalog,
    ownEstimates: { 'glm-5.3': est(500, 0, 1, oldStart, oldEnd, now - 2 * 3600000) },
    creditTotals: () => ({ 'glm-5.3': { used: 100, count: 4 } }),
    windowTokenTotals: (uid, window) => (window.start === oldStart && window.end === oldEnd ? { 'glm-5.3': { used: 420000, count: 30 } } : {}) });
  const backfilled = (await backfill.sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'glm-5.3');
  assert.equal(backfilled.estimateQuotaTokens, 420000, '旧估值按原反推窗口回填 token'); assert.equal(backfilled.estimateQuota, 500); assert.equal(backfilled.estimatePercent, 80);
  const backfillWrite = backfill.calls.saved.find((row) => row.uid === 'A' && row.modelId === 'glm-5.3');
  assert.ok(backfillWrite); assert.equal(backfillWrite.quotaTokens, 420000); assert.equal(backfillWrite.tokensMetric, 2);
});

test('免费模型积分额度为 0 时按 token 消耗折算百分比', async () => {
  const now = Date.now();
  const resetAt = now - 3600000;
  const { sandbox, calls } = quotaSandbox({ now,
    catalog: catalogOf([{ id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00' }]),
    ownEstimates: { 'hy4flash-free': { quotaCredit: 0, quotaTokens: 400000, tokensMetric: 2, windowStart: now - 86400000, windowEnd: resetAt, resetAt } },
    windowTokenTotals: () => ({ 'hy4-flash-free': { used: 100000, count: 10 } }) });
  const free = (await sandbox.resolveModelQuotaForCurrentAccount()).models.find((m) => m.id === 'hy4flash-free');
  assert.equal(free.estimateQuota, 0); assert.equal(free.estimateQuotaTokens, 400000); assert.equal(free.estimateUsedTokens, 100000);
  assert.equal(free.estimatePercent, 75, '按 token 剩余 75% 折算'); assert.equal(free.estimateResetAt, resetAt + 86400000); assert.equal(calls.tokenWindows.length, 1);
});

test('额度接口与面板回落接在唯一来源，不再按套餐名隔离', () => {
  assert.match(daemonSource, /p === '\/api\/model-quota'/);
  assert.match(daemonSource, /resolveModelQuotaForCurrentAccount\(\)/);
  assert.match(daemonSource, /reasonCode === MODEL_QUOTA_EXHAUST_REASON[\s\S]{0,600}saveModelQuotaEstimateForLimit/);
  assert.doesNotMatch(daemonSource, /fetchModelQuotaPlanName|modelQuotaPlanCache|modelQuotaAccountToken|otherPlan !== planName/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8'), /api\('\/api\/model-quota'\)/);
});

test('额度刷新冷却对强制刷新生效，失败后不再连续请求', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('function usageModelQuotaRefresh(');
  const end = source.indexOf('function usageOfficialContext(', start);
  assert.ok(start > 0 && end > start, 'usageModelQuotaRefresh 必须可切片');
  let calls = 0;
  const sandbox = {
    Date, Math, Object, Promise,
    api: () => { calls += 1; return Promise.resolve({ models: [{ id: 'm1' }] }); },
    renderUsagePopoverQuota: () => {}, renderUsageModelSelector: () => {}, renderUsageModelMenu: () => {}, applyUsageOverlayBudget: () => {},
    conversationUsage: { popover: { hidden: false }, modelOfficial: null, modelMenu: null, state: null },
    modelQuotaOfficial: { at: Date.now() - 1000, retryAt: Date.now() + 60000, models: [], account: null, pending: false },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.refresh = usageModelQuotaRefresh;', sandbox);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  sandbox.refresh(true);
  assert.equal(calls, 0, '冷却期内 force 刷新必须被挡住');
  sandbox.modelQuotaOfficial.retryAt = Date.now() - 1; sandbox.refresh(true);
  assert.equal(calls, 1);
  await tick(); await tick(); assert.equal(sandbox.modelQuotaOfficial.pending, false);
  sandbox.api = () => { calls += 1; return Promise.reject(new Error('down')); };
  sandbox.modelQuotaOfficial = { at: 0, retryAt: 0, models: [], account: null, pending: false };
  sandbox.refresh(true);
  await tick(); await tick();
  assert.equal(calls, 2);
  assert.ok(sandbox.modelQuotaOfficial.retryAt > Date.now()); sandbox.refresh(true);
  assert.equal(calls, 2, '失败冷却期内 force 刷新仍应被节流');
});
