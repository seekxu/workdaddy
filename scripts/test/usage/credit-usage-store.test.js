'use strict';
// 积分用量存储行为锁：限流合并、签到校验、模型消耗、额度估算与周期锚点。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createCreditUsageStore } = require('../../credit-usage-store.js');
const { classifyCheckinResult } = require('../../checkin-result.js');
const { checkinDisplayValue } = require('../../lib.js');
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function tempStore(t, profileId = 'workbuddy-cn') {
  const dbPath = path.join(tempRoot(t), 'usage.db');
  return { dbPath, store: createCreditUsageStore({ dbPath, profileId }) };
}
async function saveCheckin(store, over = {}) {
  const httpOk = over.httpOk !== false;
  const code = over.code === undefined ? 0 : over.code;
  const message = over.message === undefined ? 'ok' : over.message;
  const result = classifyCheckinResult({ httpOk, code, message });
  if (!result.ok) return result;
  await store.saveDailyCheckin({
    uid: over.uid || 'account-a', date: over.date || '2026-12-08',
    checkedAt: over.checkedAt === undefined ? 1000 : over.checkedAt,
    code: result.code, message: result.message,
    result: { ok: result.ok, code: result.code, message: result.message, httpOk },
  });
  return result;
}
test('限流记录：空 reset_at 不覆盖解封时间，观察时间只前进，6004 与 6000 不互相错写', async t => {
  const { store } = tempStore(t);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const base = { modelId: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash', source: 'ide-log' };
  const save = (uid, over) => store.saveModelRateLimit({ ...base, uid, ...over });
  const list = (uid, at = now + 10_000) => store.listModelRateLimits([uid], at).then((all) => all[uid] || []);
  await save('a', { reasonCode: 6004, resetAt: now + 3_600_000, observedAt: now - 60_000 });
  await save('a', { reasonCode: 6004, resetAt: null, observedAt: now });
  await save('a', { reasonCode: 6004, resetAt: null, observedAt: now - 600_000 });
  await save('a', { reasonCode: 6004, resetAt: now + 1_800_000, observedAt: now - 300_000 });
  assert.deepEqual((await list('a')).map((i) => [i.resetAt, i.observedAt]), [[now + 3_600_000, now]]);
  await save('b', { source: 'newer-6000', reasonCode: 6000, resetAt: now + 3_600_000, observedAt: now });
  await save('b', { source: 'late-6004', reasonCode: 6004, resetAt: now + 7_200_000, observedAt: now - 5000 });
  assert.deepEqual((await list('b')).map((i) => [i.reasonCode, i.source, i.resetAt, i.observedAt]), [[6000, 'newer-6000', now + 3_600_000, now]]);
  await save('c', { reasonCode: 6000, resetAt: now + 1_800_000, observedAt: now });
  await save('c', { reasonCode: 6004, resetAt: now + 3_600_000, observedAt: now + 500 });
  assert.deepEqual((await list('c')).map((i) => [i.reasonCode, i.resetAt]), [[6004, now + 3_600_000]]);
  await save('d', { reasonCode: 6004, resetAt: now + 3_600_000, observedAt: now });
  await save('d', { reasonCode: 6000, resetAt: now + 7_200_000, observedAt: now + 1000 });
  assert.equal((await list('d', now + 2000))[0].reasonCode, 6004, '生效中的 6004 不被 6000 降级');
  await save('d', { reasonCode: 6000, resetAt: now + 10_800_000, observedAt: now + 4_000_000 });
  assert.equal((await list('d', now + 4_001_000))[0].reasonCode, 6000, '6004 过期后 6000 接管');
});
test('限流解除：成功用量须晚于观察时间且同账号，清除回执按观察时间截止', async t => {
  const { store } = tempStore(t);
  const at = Date.UTC(2026, 11, 10, 7, 13, 34);
  const model = 'deepseek-v4.1-flash';
  const limit = { modelId: model, modelName: model, resetAt: at + 3_600_000, observedAt: at, source: 'renderer-error', reasonCode: 6004 };
  const sync = (uid, requestId, requestTime) => store.saveSuccessfulSync({
    uid, records: [{ requestId, requestTime, usageDate: '2026-12-10', credit: 1, model }],
    anchorRequestId: requestId, syncedAt: requestTime,
  });
  const active = (uid) => store.listModelRateLimits([uid], at + 60_000).then((all) => (all[uid] || []).length);
  await store.saveModelRateLimit({ ...limit, uid: 'account-a' });
  await sync('account-a', 'before', at - 60_000);
  await sync('account-b', 'other', at + 1_200_000);
  assert.equal(await active('account-a'), 1, '早于观察时间或跨账号的成功不解除');
  await sync('account-a', 'after', at + 1_200_000);
  assert.equal(await active('account-a'), 0, '本账号晚于观察时间的成功用量解除');
  await store.saveModelRateLimit({ ...limit, uid: 'account-c' });
  const clear = (clearedAt) => store.clearModelRateLimit({ uid: 'account-c', modelId: model, clearedAt });
  assert.equal(await clear(at - 1), 0, '回执早于观察时间不清除');
  assert.equal(await clear(at + 1000), 1);
  assert.deepEqual((await store.listModelRateLimits(['account-c'], at + 1000))['account-c'] || [], []);
});
test('签到：成功落库，非法响应不写入，存储层拒绝绕过判定', async t => {
  const { store } = tempStore(t);
  await saveCheckin(store, { code: 10001, message: '今日已签到' });
  const record = await store.getDailyCheckin('account-a', '2026-12-08');
  assert.deepEqual([record.ok, record.already, record.code, record.message, record.verified], [true, true, 10001, '今日已签到', true]);
  for (const outcome of [
    { httpOk: false, code: 0, message: 'ok' },
    { code: 500, message: 'ok' },
    { code: 10001, message: '活动已结束，已签到' },
    { code: null, message: '' },
    { code: null, message: 'ok' },
  ]) assert.equal((await saveCheckin(store, { ...outcome, uid: 'account-b' })).ok, false);
  assert.equal(await store.getDailyCheckin('account-b', '2026-12-08'), null);
  const raw = { uid: 'account-c', date: '2026-12-08', checkedAt: 1000, code: 0, message: 'ok' };
  await assert.rejects(store.saveDailyCheckin({ ...raw, code: 500, verified: true }), /签到响应未确认成功/);
  await assert.rejects(store.saveDailyCheckin({ ...raw, httpOk: false }), /签到响应未确认成功/);
  await assert.rejects(store.saveDailyCheckin({ ...raw, httpOk: true, result: {} }), /签到请求结果无效/);
});
test('签到：按日隔离、日期校验、重启恢复与展示值不回显昨日', async t => {
  const { dbPath, store } = tempStore(t);
  await saveCheckin(store, { code: 0, date: '2026-12-08', checkedAt: 1000 });
  await saveCheckin(store, { code: 10001, message: '已签到', date: '2026-12-09', checkedAt: 2000 });
  assert.equal((await store.getDailyCheckin('account-a', '2026-12-08')).code, 0);
  assert.equal((await store.getDailyCheckin('account-a', '2026-12-09')).already, true);
  assert.equal(await store.getDailyCheckin('account-a', '2026-12-10'), null);
  await assert.rejects(store.getDailyCheckin('account-a', '2026-02-30'), /用量日期无效/);
  const reopened = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
  const record = await reopened.getDailyCheckin('account-a', '2026-12-09');
  assert.equal(checkinDisplayValue(record, '2026-12-09').already, true);
  assert.equal(checkinDisplayValue(record, '2026-12-10'), null);
  assert.equal(checkinDisplayValue({ ...record, ok: false }, '2026-12-09'), null);
  assert.equal(checkinDisplayValue({ ...record, inactive: true }, '2026-12-09'), null);
  const other = createCreditUsageStore({ dbPath: path.join(path.dirname(dbPath), 'other.db'), profileId: 'workbuddy-ai' });
  await saveCheckin(other, { uid: 'account-b', code: 0 });
  assert.ok(await other.getDailyCheckin('account-b', '2026-12-08'));
  assert.equal(await store.getDailyCheckin('account-b', '2026-12-08'), null);
  assert.deepEqual(await store.listDailyCheckins(['account-a', 'account-b'], '2026-12-08'), {
    'account-a': await store.getDailyCheckin('account-a', '2026-12-08'),
  });
});
test('模型消耗：只算本账号本窗，左闭右开，按时间升序取样，同 requestId 修订覆盖', async t => {
  const { store } = tempStore(t);
  const at = (day, hour) => new Date(2026, 11, day, hour, 0, 0).getTime();
  const rec = (requestId, day, hour, credit, model, usageDate = '2026-12-13') => ({ requestId, requestTime: at(day, hour), usageDate, credit, model });
  await store.saveHistoryUsage({ uid: 'account-a', from: '2026-12-12', to: '2026-12-13', syncedAt: at(13, 20), records: [
    rec('r1', 13, 9, 10.25, 'hy4-flash-free'), rec('r2', 13, 10, 2.25, 'hy4-flash-free'),
    rec('r3', 13, 11, 7, 'deepseek-v4.1-flash'), rec('r4', 13, 12, 5, ''),
    rec('r5', 12, 12, 9, 'hy4-flash-free', '2026-12-12'),
  ] });
  await store.saveHistoryUsage({ uid: 'account-b', from: '2026-12-12', to: '2026-12-13', syncedAt: at(13, 20), records: [
    rec('r6', 13, 13, 3, 'hy4-flash-free'), rec('r7', 13, 14, 0, 'hy4-flash-free'),
  ] });
  assert.deepEqual(await store.listModelUsage('account-a', '2026-12-13'), {
    'hy4-flash-free': { used: 12.5, count: 2 }, 'deepseek-v4.1-flash': { used: 7, count: 1 },
  });
  assert.deepEqual(await store.listModelUsage('account-a', '2026-12-14'), {});
  assert.deepEqual(await store.listModelCreditTotals('account-a', at(13, 8), at(13, 10)), {
    'hy4-flash-free': { used: 10.25, count: 1 },
  }, '左闭右开');
  assert.deepEqual(await store.listModelCreditTotals('account-a', at(20, 0), at(23, 0)), {});
  await assert.rejects(() => store.listModelCreditTotals('account-a', 10, 5), /用量时间范围无效/);
  assert.deepEqual(await store.listModelCreditSamples('account-a', at(13, 8), at(13, 18)), [
    { model: 'hy4-flash-free', requestTime: at(13, 9) },
    { model: 'hy4-flash-free', requestTime: at(13, 10) },
    { model: 'deepseek-v4.1-flash', requestTime: at(13, 11) },
  ]);
  assert.deepEqual(await store.listModelCreditSamples('account-b', at(13, 0), at(13, 20)), [
    { model: 'hy4-flash-free', requestTime: at(13, 13) },
  ], '零积分不计入且不串账号');
  const row = (requestId, requestTime, credit) => ({ requestId, requestTime, usageDate: '2026-12-15', credit, model: 'deepseek-v4.1-flash' });
  await store.saveCreditRecords('account-c', [row('req-r1', 1797300000000, 11.17), row('req-r2', 1797300100000, 5.37)]);
  assert.equal((await store.listModelCreditTotals('account-c', 1797299999000, 1797300200000))['deepseek-v4.1-flash'].used, 16.54);
  await store.saveCreditRecords('account-c', [row('req-r1', 1797300000000, 19.74)]);
  assert.deepEqual((await store.listModelCreditTotals('account-c', 1797299999000, 1797300200000))['deepseek-v4.1-flash'],
    { used: 25.11, count: 2 }, '同 requestId 修订覆盖不重复计数');
});
test('额度估算：积分与 token 同轮只涨不跌，新窗口整体替换并支持口径升级', async t => {
  const { store } = tempStore(t);
  const base = { uid: 'account-a', modelId: 'deepseek-v4.1-flash', windowStart: 1000, windowEnd: 2000, updatedAt: 2000 };
  const read = async () => (await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'];
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 120, quotaTokens: 500_000, resetAt: 3000 });
  await store.saveModelQuotaEstimate({ ...base, quotaCredit: 118, quotaTokens: 480_000, resetAt: 3000 });
  let row = await read();
  assert.deepEqual([row.quotaCredit, row.quotaTokens], [120, 500_000], '同轮只涨不跌');
  await store.saveModelQuotaEstimate({ ...base, windowStart: 10, windowEnd: 900, quotaCredit: 999, quotaTokens: 999_999 });
  row = await read();
  assert.deepEqual([row.quotaCredit, row.quotaTokens, row.windowEnd], [120, 500_000, 2000], '旧窗口不覆盖新窗口');
  const fresh = { ...base, windowStart: 5000, windowEnd: 6000 };
  await store.saveModelQuotaEstimate({ ...fresh, quotaCredit: 90, quotaTokens: 300_000, resetAt: 7000 });
  row = await read();
  assert.deepEqual([row.quotaCredit, row.quotaTokens, row.windowEnd, row.resetAt], [90, 300_000, 6000, 7000], '新窗口整体替换');
  assert.equal((await store.listAllModelQuotaEstimates())['account-a']['deepseek-v4.1-flash'].quotaTokens, 300_000);
  assert.deepEqual(await store.listModelQuotaEstimates('account-b'), {}, '跨账号不共享单账号读取');
  await store.saveModelQuotaEstimate({ ...fresh, quotaCredit: 100, quotaTokens: 9_000_000, tokensMetric: 0 });
  await store.saveModelQuotaEstimate({ ...fresh, quotaCredit: 100, quotaTokens: 1_000_000, tokensMetric: 2 });
  await store.saveModelQuotaEstimate({ ...fresh, quotaCredit: 100, quotaTokens: 900_000, tokensMetric: 2 });
  row = await read();
  assert.deepEqual([row.quotaTokens, row.tokensMetric], [1_000_000, 2], '新口径覆盖旧口径，同口径只涨不跌');
  await store.saveModelQuotaEstimate({ ...fresh, modelId: 'hy4flash-free', quotaCredit: 0, quotaTokens: 500_000, tokensMetric: 2 });
  const free = (await store.listModelQuotaEstimates('account-a'))['hy4flash-free'];
  assert.deepEqual([free.quotaCredit, free.quotaTokens], [0, 500_000], '免费模型 0 积分有 token 时照常落库');
  await assert.rejects(store.saveModelQuotaEstimate({ ...base, quotaCredit: 0 }), /估算额度无效/);
  await assert.rejects(store.saveModelQuotaEstimate({ ...base, quotaCredit: 5, quotaTokens: -1 }), /估算 token 额度无效/);
  await assert.rejects(store.saveModelQuotaEstimate({ ...base, quotaCredit: 5, tokensMetric: 1.5 }), /估算 token 口径无效/);
  await assert.rejects(store.saveModelQuotaEstimate({ ...base, quotaCredit: 5, windowEnd: 1000 }), /估算时间范围无效/);
  await assert.rejects(store.saveModelQuotaEstimate({ ...base, modelId: '' }), /model id/);
});
test('旧库缺 quota_tokens 列时自动补列，旧行按 0 读出后可写入', async t => {
  const dbPath = path.join(tempRoot(t), 'usage.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE model_quota_estimates (
    profile_id TEXT NOT NULL, uid TEXT NOT NULL, model_id TEXT NOT NULL,
    quota_credit REAL NOT NULL, window_start INTEGER NOT NULL, window_end INTEGER NOT NULL,
    reset_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (profile_id, uid, model_id))`);
  legacy.exec(`INSERT INTO model_quota_estimates
    (profile_id, uid, model_id, quota_credit, window_start, window_end, reset_at, updated_at)
    VALUES ('workbuddy-cn', 'account-a', 'deepseek-v4.1-flash', 100, 1000, 2000, 3000, 2000)`);
  legacy.close();
  const store = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
  assert.equal((await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'].quotaTokens, 0, '旧行按 0 读出');
  await store.saveModelQuotaEstimate({
    uid: 'account-a', modelId: 'deepseek-v4.1-flash', quotaCredit: 120, quotaTokens: 80_000,
    windowStart: 1000, windowEnd: 2000, resetAt: 3000, updatedAt: 2500,
  });
  assert.equal((await store.listModelQuotaEstimates('account-a'))['deepseek-v4.1-flash'].quotaTokens, 80_000);
});
test('周期锚点只前移且按账号隔离；归属转移并发登记仍保持段连续', async t => {
  const { store } = tempStore(t);
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: 5000 });
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: 2000 });
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm1', anchorAt: 9000 });
  await store.saveModelQuotaCycle({ uid: 'account-a', modelId: 'm2', anchorAt: 5000 });
  await store.saveModelQuotaCycle({ uid: 'account-b', modelId: 'm1', anchorAt: 7000 });
  assert.deepEqual(await store.listModelQuotaCycles('account-a'), { m1: { anchorAt: 2000 }, m2: { anchorAt: 5000 } });
  assert.deepEqual(await store.listModelQuotaCycles('account-b'), { m1: { anchorAt: 7000 } });
  await assert.rejects(store.saveModelQuotaCycle({ uid: 'account-a', modelId: '', anchorAt: 1 }), /model id/);
  const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  await store.saveOwnerPeriods([{ sessionId: 'session-1', uid: 'account-a', fromAt: 0, toAt: null }]);
  await Promise.all([
    store.recordOwnershipTransfer({ rows: [{ id: 'session-1', uid: 'account-a' }], targetUid: 'account-b', at: T0 }),
    store.recordOwnershipTransfer({ rows: [{ id: 'session-1', uid: 'account-a' }], targetUid: 'account-c', at: T0 + 1000 }),
  ]);
  const periods = (await store.listOwnerPeriods(['session-1'])).get('session-1');
  assert.deepEqual(periods.map((p) => [p.uid, p.fromAt, p.toAt]), [
    ['account-a', 0, T0], ['account-b', T0, T0 + 1000], ['account-c', T0 + 1000, null],
  ]);
});
