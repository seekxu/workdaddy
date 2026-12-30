'use strict';

// 官方网关 401 HTML 归类为登录身份过期，并触发一次有边界的 401 自愈。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const { fetchGrowthStreak, fetchGrowthTodayActive } = require('../../growth-active.js');
const { fetchDailyProgress } = require('../../growth-daily.js');

const UNAUTHORIZED_HTML = '<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>';
const unauthorizedResponse = () => new Response(UNAUTHORIZED_HTML, { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
const expiredError = () => Object.assign(new Error('登录身份过期'), { expired: true });
const expectReject = (promise) => promise.then(() => null, (error) => error);

const retryStart = daemonSource.indexOf('const TOKEN_REJECTED_TTL_MS = 10 * 60 * 1000;');
const retryEnd = daemonSource.indexOf('const growthStreakCache = createGrowthStreakCache(', retryStart);
assert.ok(retryStart >= 0 && retryEnd > retryStart, '401 自愈代码块必须可定位');
const RETRY_SOURCE = daemonSource.slice(retryStart, retryEnd);

function retrySandbox(refreshResult, extras) {
  const sandbox = Object.assign({
    Date, Map, String, Promise, Error,
    wdCompatAuthToken: (auth) => String((auth && auth.accessToken) || ''),
    refreshAccountBackupToken: async () => refreshResult,
    loadTokenRefreshState: () => ({ accounts: {} }),
    saveTokenRefreshState: () => {},
  }, extras || {});
  vm.createContext(sandbox);
  vm.runInContext(RETRY_SOURCE, sandbox);
  return sandbox;
}

test('成长接口 401 HTML 归类为登录身份过期且不换候选路径', async () => {
  for (const fetchFn of [fetchGrowthStreak, fetchGrowthTodayActive]) {
    const error = await expectReject(fetchFn('token', { fetchImpl: async () => unauthorizedResponse() }));
    assert.ok(error && error.expired && error.message === '登录身份过期');
  }
  const urls = [];
  const daily = await expectReject(fetchDailyProgress('token', {
    apiHost: 'https://www.workbuddy.cn',
    fetchImpl: async (url) => { urls.push(String(url)); return unauthorizedResponse(); },
  }));
  assert.ok(daily && daily.expired && daily.message === '登录身份过期');
  assert.ok(urls.includes('https://www.workbuddy.cn/v2/activity/growth/tasks'));
  assert.equal(urls.includes('https://www.workbuddy.cn/activity/growth/tasks'), false);
});

test('401 自愈：续期成功重试一次并清标记，失败保留标记，非过期错误原样抛出', async () => {
  const box = retrySandbox({ root: { auth: { accessToken: 'fresh-token' } } });
  const seen = [];
  const value = await box.withAccountAuthRetry('u1', 'dead-token', async (token) => {
    seen.push(token);
    if (token === 'dead-token') throw expiredError();
    return { ok: true };
  });
  assert.deepEqual(seen, ['dead-token', 'fresh-token']);
  assert.deepEqual(value, { ok: true });
  assert.equal(box.isTokenRejected('u1'), false);

  const failed = retrySandbox({ error: 'refresh-rejected' });
  let calls = 0;
  const error = await expectReject(failed.withAccountAuthRetry('u2', 'dead-token', async () => { calls += 1; throw expiredError(); }));
  assert.ok(error && error.expired && calls === 1);
  assert.equal(failed.isTokenRejected('u2'), true);

  const other = retrySandbox({ root: { auth: { accessToken: 'fresh-token' } } });
  const plain = new Error('成长活跃接口返回了无法解析的数据');
  let retried = 0;
  const thrown = await expectReject(other.withAccountAuthRetry('u3', 'token', async () => { retried += 1; throw plain; }));
  assert.equal(thrown, plain);
  assert.ok(retried === 1 && other.isTokenRejected('u3') === false);
});

test('401 自愈：拒绝不重放、新凭据解除拒绝、瞬态跳过不标吊销', async () => {
  let refreshCalls = 0;
  const persisted = retrySandbox({ root: { auth: { accessToken: 'fresh-token' } } }, {
    persistedAccountRejection: () => ({ authRejected: true, rejectedAt: Date.now() }),
    accountBackupFile: () => 'fixture.info', accountBackupSignature: () => 'sig:1',
    refreshAccountBackupToken: async () => { refreshCalls += 1; return { root: { auth: { accessToken: 'fresh-token' } } }; },
  });
  let calls = 0;
  const rejected = await expectReject(persisted.withAccountAuthRetry('u4', 'dead-token', async () => { calls += 1; throw expiredError(); }));
  assert.ok(rejected && rejected.expired && calls === 1 && refreshCalls === 0);
  assert.equal(persisted.isTokenRejected('u4'), true);

  let signature = 't1:100';
  const box = retrySandbox({ error: 'refresh-rejected' }, {
    accountBackupFile: () => 'fixture.info', accountBackupSignature: () => signature,
  });
  await expectReject(box.withAccountAuthRetry('u9', 'dead-token', async () => { throw expiredError(); }));
  assert.equal(box.isTokenRejected('u9'), true);
  signature = 't2:200';
  assert.equal(box.isTokenRejected('u9'), false);
  signature = 't3:300';
  await expectReject(box.withAccountAuthRetry('u9', 'new-token', async () => { throw expiredError(); }));
  assert.equal(box.isTokenRejected('u9'), true);

  const skipped = retrySandbox({ skipped: true, reason: 'rotation-grace', root: { auth: { accessToken: 'old' } } });
  let skippedCalls = 0;
  const transient = await expectReject(skipped.withAccountAuthRetry('u10', 'dead-token', async () => { skippedCalls += 1; throw expiredError(); }));
  assert.ok(transient && transient.expired && skippedCalls === 1);
  assert.equal(skipped.isTokenRejected('u10'), false);
});
