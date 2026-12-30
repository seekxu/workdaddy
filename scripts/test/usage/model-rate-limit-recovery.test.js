'use strict';

// 模型限流记录被官方成功用量或成功回执自愈，早于最后一次切号的事件必须丢弃。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCreditUsageStore } = require('../../credit-usage-store.js');

const root = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

async function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-rate-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createCreditUsageStore({ dbPath: path.join(dir, 'usage.db'), profileId: 'workbuddy-cn' });
  await store.initialize();
  return store;
}

test('清除回执只删本账号本模型不晚于回执时间的记录', async (t) => {
  const store = await makeStore(t);
  await store.saveModelRateLimit({ uid: 'a', modelId: 'm', observedAt: 100, resetAt: 5000, source: 's', reasonCode: 6000 });
  assert.equal(await store.clearModelRateLimit({ uid: 'b', modelId: 'm', clearedAt: 1000 }), 0);
  assert.equal(await store.clearModelRateLimit({ uid: 'a', modelId: 'm', clearedAt: 100 }), 1);
  await store.saveModelRateLimit({ uid: 'a', modelId: 'm', observedAt: 200, resetAt: 5000, source: 's', reasonCode: 6000 });
  assert.equal(await store.clearModelRateLimit({ uid: 'a', modelId: 'm', clearedAt: 100 }), 0, '晚于回执的新记录保留');
});

test('过期记录与官方成功用量之后的限流记录会被清理', async (t) => {
  const store = await makeStore(t);
  for (const [uid, resetAt] of [['a', 9000], ['b', 9000], ['c', 1500]]) {
    await store.saveModelRateLimit({ uid, modelId: 'm', observedAt: 1000, resetAt, source: 's', reasonCode: 6000 });
  }
  await store.saveCreditRecords('b', [{ requestId: 'r1', requestTime: 1500, usageDate: '2026-01-01', credit: 1, model: 'm' }]);
  const limits = await store.listModelRateLimits(['a', 'b', 'c'], 2000);
  assert.equal(limits.a.length, 1);
  assert.equal(limits.b, undefined);
  assert.equal(limits.c, undefined);
});

test('跨账号去重按重置时间与原因码匹配并排除本账号', async (t) => {
  const store = await makeStore(t);
  await store.saveModelRateLimit({ uid: 'a', modelId: 'm', observedAt: 1000, resetAt: 5000, source: 's', reasonCode: 6004 });
  const base = { modelId: 'm', resetAt: 5000, reasonCode: 6004, now: 2000 };
  assert.equal(await store.hasModelRateLimitElsewhere({ ...base, uid: 'b' }), true);
  assert.equal(await store.hasModelRateLimitElsewhere({ ...base, uid: 'a' }), false);
  assert.equal(await store.hasModelRateLimitElsewhere({ ...base, uid: 'b', reasonCode: 6000 }), false);
  assert.equal(await store.hasModelRateLimitElsewhere({ ...base, uid: 'b', now: 5000 }), false);
});

test('额度估值新窗口可下调覆盖，同窗口只升不降', async (t) => {
  const store = await makeStore(t);
  const save = (quotaCredit, windowEnd) => store.saveModelQuotaEstimate({
    uid: 'a', modelId: 'm', quotaCredit, windowStart: 0, windowEnd, resetAt: 9000, updatedAt: 100,
  });
  await save(100, 1000);
  await save(120, 1000);
  await save(80, 1000);
  assert.equal((await store.listModelQuotaEstimates('a')).m.quotaCredit, 120);
  await save(60, 2000);
  const estimate = (await store.listModelQuotaEstimates('a')).m;
  assert.deepEqual([estimate.quotaCredit, estimate.windowEnd], [60, 2000]);
});

test('渲染端只对运行中到完成的回复上报成功回执', () => {
  const inject = readSource('inject.js');
  const patterns = [/recordSuccess: acClearModelRateLimit/, /api\('\/api\/model-rate-limit\/clear'/,
    /else if \(finished && !binding\.messageFinished\) \{/, /extra\.isCancelled !== true && !limitError/];
  for (const pattern of patterns) assert.match(inject, pattern);
});

test('守护进程丢弃切号前事件、校验接口且跨账号去重不挡额度反推', () => {
  const daemon = readSource('daemon.js');
  const start = daemon.indexOf("p === '/api/model-rate-limit'");
  const end = daemon.indexOf("p === '/api/model-rate-limit/clear'");
  assert.ok(start > 0 && end > start);
  const block = daemon.slice(start, end);
  assert.match(block, /if \(accountSwitchWatermark && errorStartedAt < accountSwitchWatermark\) \{/);
  assert.match(block, /skipped: 'before-account-switch'/);
  assert.match(block, /if \(!duplicateElsewhere\) \{\s*await CREDIT_USAGE_STORE\.saveModelRateLimit/);
  assert.match(block, /saveModelQuotaEstimateForLimit\(\{ uid, modelId, observedAt, resetAt \}\)/);
  assert.ok(block.indexOf('MODEL_QUOTA_EXHAUST_REASON') > block.indexOf('duplicateElsewhere'), '反推不受去重跳过');
  const clearBlock = daemon.slice(end, end + 2000);
  for (const code of ['invalid-uid', 'invalid-model-id', 'account-not-found']) assert.match(clearBlock, new RegExp(code));
  assert.match(clearBlock, /notifyAccountsUpdated\(\)/);
  assert.equal((daemon.match(/noteAccountSwitchWatermark\(switchStartedAt\)/g) || []).length, 2);
});
