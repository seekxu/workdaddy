'use strict';

// 账号凭据自动续期提前量（3 / 7 / 14 天）：设置读写、daemon 续期阈值、账号设置弹窗与英文译文。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { DAY_MS, normalizeTimestamp, shouldRefreshAccessToken } = require('../../token-refresh.js');
const {
  TOKEN_REFRESH_ADVANCE_DAY_OPTIONS: OPTIONS,
  DEFAULT_TOKEN_REFRESH_ADVANCE_DAYS: DEFAULT_DAYS,
  normalizeTokenRefreshAdvanceDays,
  readTokenRefreshSettings,
  setTokenRefreshSettings,
  tokenRefreshAdvanceMs,
} = require('../../token-refresh-settings.js');

const scriptsDir = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-token-refresh-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('设置默认 7 天只接受 3 / 7 / 14，损坏或非法值回退默认且不破坏已保存设置', (t) => {
  const dir = tempDir(t);
  assert.deepEqual([...OPTIONS], [3, 7, 14]);
  assert.equal(DEFAULT_DAYS, 7);
  assert.deepEqual(readTokenRefreshSettings(dir), { advanceDays: 7 });
  assert.equal(normalizeTokenRefreshAdvanceDays(3), 3);
  assert.equal(normalizeTokenRefreshAdvanceDays('14'), 14);
  assert.equal(normalizeTokenRefreshAdvanceDays(1), 7);
  assert.equal(normalizeTokenRefreshAdvanceDays(28), 7);

  const file = path.join(dir, 'token-refresh-settings.json');
  fs.writeFileSync(file, '{broken');
  assert.deepEqual(readTokenRefreshSettings(dir), { advanceDays: 7 });
  fs.writeFileSync(file, JSON.stringify({ advanceDays: 28 }));
  assert.deepEqual(readTokenRefreshSettings(dir), { advanceDays: 7 });

  assert.deepEqual(setTokenRefreshSettings(dir, { advanceDays: 3 }), { advanceDays: 3 });
  assert.equal(tokenRefreshAdvanceMs(dir), 3 * DAY_MS);
  assert.deepEqual(setTokenRefreshSettings(dir, { advanceDays: 14 }), { advanceDays: 14 });
  assert.equal(tokenRefreshAdvanceMs(dir), 14 * DAY_MS);

  for (const body of [null, {}, { advanceDays: 1 }, { advanceDays: 28 }, { advanceDays: 'abc' }, []]) {
    assert.throws(() => setTokenRefreshSettings(dir, body), (error) => error.statusCode === 400);
  }
  assert.deepEqual(readTokenRefreshSettings(dir), { advanceDays: 14 });
});

function refreshSandbox(t, authOverrides, advanceDays, overrides) {
  const start = daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {');
  const end = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  assert.ok(start > 0 && end > start, '找不到换发函数');
  const dir = tempDir(t);
  if (advanceDays) setTokenRefreshSettings(dir, { advanceDays });
  const profileDir = path.join(dir, 'profiles', 'codebuddy-cn');
  fs.mkdirSync(profileDir, { recursive: true });
  const file = path.join(profileDir, 'account.info');
  const now = Date.now();
  const auth = Object.assign({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    expiresAt: now + 10 * DAY_MS,
    lastRefreshTime: now - 10 * DAY_MS,
  }, authOverrides || {});
  fs.writeFileSync(file, JSON.stringify({ account: { uid: 'u1' }, auth }));
  const refreshCalls = [];
  const failures = [];
  const marked = [];
  const sandbox = {
    fs, JSON, String, Object, Date, Map, Promise, Number,
    DAEMON_VERSION: 'test',
    DATA_DIR: profileDir,
    sharedDataDir: () => dir,
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.workbuddy.cn', tokenRefreshApiHost: 'https://www.workbuddy.cn' },
    TOKEN_REFRESH_DAY_MS: DAY_MS,
    accountBackupFile: () => file,
    accountBackupSignature: (target) => `${fs.statSync(target).mtimeMs}:${fs.statSync(target).size}`,
    backupAuthRuntimeCache: new Map(),
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatEncryptAuthJson: () => ({}),
    persistRefreshedAccount: () => ({ root: null, refreshed: true, persisted: true }),
    liveAccountHolder: () => null,
    adoptLiveAccountSession: () => false,
    adoptNewerPeerSessionIntoBackup: () => false,
    persistedAccountRejection: () => null,
    shouldRefreshAccessToken,
    tokenRefreshAdvanceMs,
    normalizeTokenTimestamp: normalizeTimestamp,
    refreshWithinGracePeriod: () => false,
    refreshAuthToken: async (_auth, opts) => {
      refreshCalls.push(opts);
      return { ok: false, error: 'HTTP 500' };
    },
    isAuthRejectedError: () => false,
    markAccountAuthRejected: (uid, signature, error) => { marked.push({ uid, signature, error }); },
    recordAccountTokenRefreshFailure: (uid, signature, error) => { failures.push({ uid, signature, error }); },
    acquireAccountChainLock: () => 'lock',
    releaseAccountChainLock: () => {},
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
    syncCodeBuddyCliAuthForUid: () => {},
    syncOfficialSharedPeerSession: () => {},
    rewritePeerSessionFile: () => {},
    ...(overrides || {}),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, refreshCalls, failures, marked };
}

test('daemon 按账号设置的提前量续期，每天最多自动一次，force 不受限', async (t) => {
  const tenDays = Date.now() + 10 * DAY_MS;
  const notDue = refreshSandbox(t, { expiresAt: tenDays }, 3);
  const skipped = await notDue.sandbox.performAccountTokenRefresh('u1', {});
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'not-due');
  assert.equal(notDue.refreshCalls.length, 0);

  const due = refreshSandbox(t, { expiresAt: tenDays }, 14);
  await due.sandbox.performAccountTokenRefresh('u1', {});
  assert.equal(due.refreshCalls.length, 1);

  const recent = refreshSandbox(t, {
    expiresAt: tenDays,
    lastRefreshTime: Date.now() - 3600 * 1000,
  }, 14);
  const recentSkip = await recent.sandbox.performAccountTokenRefresh('u1', {});
  assert.equal(recentSkip.reason, 'recently-refreshed');
  assert.equal(recent.refreshCalls.length, 0);
  await recent.sandbox.performAccountTokenRefresh('u1', { force: true });
  assert.equal(recent.refreshCalls.length, 1);

  const older = refreshSandbox(t, {
    expiresAt: tenDays,
    lastRefreshTime: Date.now() - 2 * DAY_MS,
  }, 14);
  await older.sandbox.performAccountTokenRefresh('u1', {});
  assert.equal(older.refreshCalls.length, 1);
});

test('换发失败写入检查结果，服务端吊销只标记拒绝', async (t) => {
  const failed = refreshSandbox(t, {}, 14);
  await failed.sandbox.performAccountTokenRefresh('u1', {});
  assert.equal(failed.failures.length, 1);
  assert.equal(failed.failures[0].error, 'HTTP 500');
  assert.equal(failed.marked.length, 0);

  const rejected = refreshSandbox(t, {}, 14, { isAuthRejectedError: () => true });
  await rejected.sandbox.performAccountTokenRefresh('u1', {});
  assert.equal(rejected.failures.length, 0);
  assert.equal(rejected.marked.length, 1);
});

test('续期检查结果按账号落盘：失败不冒充凭据，成功清除失败，签名变化重置', (t) => {
  const start = daemonSource.indexOf('function rememberTokenRefreshSuccess(uid, file, auth, meta) {');
  const end = daemonSource.indexOf('/**\n * 有效期必须来自实际持有的凭据', start);
  assert.ok(start > 0 && end > start, '找不到续期状态记录函数');
  const dir = tempDir(t);
  const file = path.join(dir, 'u1.info');
  fs.writeFileSync(file, '{}');
  const state = { accounts: {} };
  let notified = 0;
  const sandbox = {
    fs, JSON, String, Date, Object, Number,
    accountBackupSignature: () => 'sig-1',
    loadTokenRefreshState: () => state,
    saveTokenRefreshState: () => {},
    normalizeTokenTimestamp: normalizeTimestamp,
    redactDiagnosticText: (value) => String(value || ''),
    notifyAccountsUpdated: () => { notified += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);

  sandbox.recordAccountTokenRefreshFailure('u1', 'sig-1', 'HTTP 500');
  const failed = state.accounts.u1;
  assert.equal(failed.signature, 'sig-1');
  assert.equal(failed.credentialsPersisted, false);
  assert.equal(failed.lastAttemptOk, false);
  assert.equal(failed.lastAttemptError, 'HTTP 500');
  assert.ok(failed.lastAttemptAt > 0);
  assert.equal(notified, 1);
  const firstAttempt = sandbox.tokenRefreshAttemptFor('u1', 'sig-1', null);
  assert.deepEqual({ at: firstAttempt.at, ok: firstAttempt.ok }, { at: failed.lastAttemptAt, ok: false });
  assert.equal(sandbox.tokenRefreshAttemptFor('u1', 'sig-2', null), null, '签名不一致的旧记录不能下发');
  const rejectedAttempt = sandbox.tokenRefreshAttemptFor('u1', 'sig-1', { rejectedAt: 123 });
  assert.deepEqual({ at: rejectedAttempt.at, ok: rejectedAttempt.ok }, { at: 123, ok: false });

  const now = Date.now();
  sandbox.rememberTokenRefreshSuccess('u1', file, { lastRefreshTime: now - 5000, expiresAt: now + 20 * DAY_MS }, { refreshAttempt: true });
  assert.deepEqual({ credentialsPersisted: state.accounts.u1.credentialsPersisted, lastAttemptOk: state.accounts.u1.lastAttemptOk },
    { credentialsPersisted: true, lastAttemptOk: true });
  assert.equal(state.accounts.u1.lastAttemptError, undefined);

  sandbox.recordAccountTokenRefreshFailure('u1', 'sig-1', 'timeout');
  assert.equal(state.accounts.u1.credentialsPersisted, true, '同签名失败保留凭据有效期来源');
  assert.equal(state.accounts.u1.expiresAt, now + 20 * DAY_MS);
  assert.equal(state.accounts.u1.lastAttemptOk, false);

  sandbox.rememberTokenRefreshSuccess('u1', file, { lastRefreshTime: now, expiresAt: now + 28 * DAY_MS });
  assert.equal(state.accounts.u1.lastAttemptAt, undefined, '登录/接回宿主登录态不算续期检查');
  assert.equal(state.accounts.u1.lastAttemptOk, undefined);

  sandbox.recordAccountTokenRefreshFailure('u1', 'sig-2', 'HTTP 502');
  assert.equal(state.accounts.u1.credentialsPersisted, false, '签名变化不能沿用旧凭据字段');
  assert.equal(state.accounts.u1.expiresAt, undefined);
  assert.equal(state.accounts.u1.lastRefreshTime, undefined);
});

test('账号快照下发每账号续期检查结果，吊销以拒绝时间为准', (t) => {
  const start = daemonSource.indexOf('function tokenRefreshAttemptFor(uid, signature, rejected) {');
  const end = daemonSource.indexOf('/** 刷新备份账号凭证', start);
  assert.ok(start > 0 && end > start, '找不到账号快照函数');
  const dir = tempDir(t);
  const file = path.join(dir, 'u1.info');
  fs.writeFileSync(file, '{}');
  const state = { accounts: { u1: { signature: 'sig-1', lastAttemptAt: 1700000000111, lastAttemptOk: false }, u2: { signature: 'old', lastAttemptAt: 1700000000222, lastAttemptOk: true } } };
  let rejected = null;
  let persisted = null;
  const sandbox = {
    DATA_DIR: dir,
    listAccounts: () => [{ uid: 'u1' }, { uid: 'u2' }],
    accountBackupFile: () => file,
    accountBackupSignature: () => 'sig-1',
    backupAuthRuntimeCache: new Map(),
    persistedAccountRejection: () => rejected,
    persistedTokenRefreshState: () => persisted,
    foreignChainOwner: () => null,
    readSessionFile: () => null,
    loadTokenRefreshState: () => state,
    normalizeTokenTimestamp: normalizeTimestamp,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  let rows = sandbox.listAccountsWithRuntimeTokenCache();
  assert.deepEqual({ at: rows[0].tokenRefreshAttempt.at, ok: rows[0].tokenRefreshAttempt.ok }, { at: 1700000000111, ok: false });
  assert.equal(rows[1].tokenRefreshAttempt, undefined, '签名不一致的旧记录不下发');

  rejected = { rejectedAt: 1700000000333, rejectedReason: 'revoked' };
  persisted = { expiresAt: 444, refreshExpiresAt: 555, lastRefreshTime: 111 };
  rows = sandbox.listAccountsWithRuntimeTokenCache();
  assert.equal(rows[0].authRejected, true);
  assert.deepEqual({ at: rows[0].tokenRefreshAttempt.at, ok: rows[0].tokenRefreshAttempt.ok }, { at: 1700000000333, ok: false }, '吊销以 authRejectedAt 为检查结果');
  assert.equal(rows[0].tokenExpiresAt, 444);
});

test('daemon 暴露续期设置读写接口并读取共享目录阈值', () => {
  assert.match(daemonSource, /req\.method === 'GET' && p === '\/api\/token-refresh-settings'/);
  assert.match(daemonSource, /req\.method === 'POST' && p === '\/api\/token-refresh-settings'/);
  assert.match(daemonSource, /readTokenRefreshSettings\(sharedDataDir\(\)\)/);
  assert.match(daemonSource, /setTokenRefreshSettings\(sharedDataDir\(\), body\)/);
  assert.match(daemonSource, /const advanceMs = tokenRefreshAdvanceMs\(sharedDataDir\(\)\);/);
  assert.match(daemonSource, /shouldRefreshAccessToken\(auth, now, advanceMs\)/);
  assert.match(daemonSource, /const tokenRefresh = readTokenRefreshSettings\(sharedDataDir\(\)\);/);
  assert.match(daemonSource, /accounts: withUsage, tokenRefresh, tokenKeepalive/);
  assert.match(daemonSource, /accounts: withLimits, tokenRefresh, tokenKeepalive/);
});

test('账号设置弹窗提供 3 / 7 / 14 天分段胶囊，读取当前档位并在保存时提交', async () => {
  const modalStart = injectSource.indexOf('function openAccountOrderModal() {');
  const modalEnd = injectSource.indexOf('function setupCreditSummary() {');
  assert.ok(modalStart > 0 && modalEnd > modalStart, '找不到账号设置弹窗');
  const body = injectSource.slice(modalStart, modalEnd);
  assert.match(body, /wbs-theme-seg wbs-account-settings-segment/);
  assert.match(body, /data-token-refresh-settings/);
  for (const days of [3, 7, 14]) {
    assert.match(body, new RegExp(`name="wbs-token-refresh-days" value="${days}"`), `缺少 ${days} 天选项`);
  }
  assert.match(body, /tokenRefreshSettings\.save\(\)\.then\(savePersonaSettings\)/);
  assert.match(body, /if \(CAPS\.accounts\) refresh\(\);/);
  assert.match(injectSource, /state\.tokenRefreshAdvanceDays = tokenAdvanceDays\(data\.tokenRefresh && data\.tokenRefresh\.advanceDays\);/);

  const start = injectSource.indexOf('function setupTokenRefreshSettings(mask) {');
  const end = injectSource.indexOf('function openAccountOrderModal() {', start);
  assert.ok(start > 0 && end > start, '找不到续期设置逻辑');
  const makeInputs = () => [3, 7, 14].map((days) => {
    const classes = new Set();
    const handlers = {};
    const label = { classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) } };
    const input = {
      value: String(days),
      checked: false,
      disabled: false,
      classes,
      closest: (selector) => (selector === '.wbs-theme-opt' ? label : null),
      addEventListener: (type, handler) => { handlers[type] = handler; },
      click: () => { input.checked = true; if (handlers.change) handlers.change(); },
    };
    return input;
  });
  const run = async (apiImpl, assertState) => {
    const inputs = makeInputs();
    const alert = { textContent: '' };
    const section = { querySelectorAll: (selector) => (selector.includes('wbs-token-refresh-days') ? inputs : []) };
    const mask = {
      isConnected: true,
      querySelector: (selector) => (selector === '[data-token-refresh-settings]' ? section : selector === '[role="alert"]' ? alert : null),
    };
    const calls = [];
    const sandbox = {
      Array, Number, JSON, Promise, String, Object, console,
      api: (url, opts) => { calls.push({ url, opts: opts || {} }); return apiImpl(url, opts); },
    };
    vm.createContext(sandbox);
    vm.runInContext(injectSource.slice(start, end), sandbox);
    const controller = sandbox.setupTokenRefreshSettings(mask);
    await controller.load;
    await assertState({ inputs, alert, calls, controller });
  };

  await run(async (url, opts) => {
    if (!opts) return { ok: true, advanceDays: 14 };
    return { ok: true, advanceDays: JSON.parse(opts.body).advanceDays };
  }, async ({ inputs, calls, controller }) => {
    const input = (days) => inputs.find((item) => item.value === String(days));
    assert.equal(input(14).checked, true);
    assert.equal(input(14).classes.has('active'), true);
    assert.equal(input(7).checked, false);
    assert.equal(inputs.every((item) => item.disabled === false), true);
    await controller.save();
    assert.equal(calls.filter((call) => call.opts.method === 'POST').length, 0, '未改动时不提交');
    input(3).click();
    assert.equal(input(3).checked, true);
    assert.equal(input(14).checked, false);
    await controller.save();
    const posts = calls.filter((call) => call.opts.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, '/api/token-refresh-settings');
    assert.deepEqual(JSON.parse(posts[0].opts.body), { advanceDays: 3 });
    input(14).click();
    await controller.save();
    assert.equal(calls.filter((call) => call.opts.method === 'POST').length, 2);
  });

  await run(async () => { throw new Error('offline'); }, async ({ inputs, alert, calls, controller }) => {
    assert.equal(alert.textContent, '设置读取失败 请重新打开面板');
    assert.equal(inputs.every((item) => item.disabled === true), true);
    inputs[0].click();
    await controller.save();
    assert.equal(calls.filter((call) => call.opts && call.opts.method === 'POST').length, 0);
  });
});

test('续期设置新增文案有英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '找不到英文字典');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  for (const [zh, expected] of [
    ['自动续期', 'Auto refresh'],
    ['登录凭据到期前提前续期', 'Refresh credentials before they expire'],
    ['提前续期天数', 'Refresh ahead'],
    ['3 天', '3 d'],
    ['7 天', '7 d'],
    ['14 天', '14 d'],
  ]) {
    assert.equal(sandbox.wbsTranslateString(zh, 'en'), expected, `${zh} 必须有英文译文`);
  }
});
