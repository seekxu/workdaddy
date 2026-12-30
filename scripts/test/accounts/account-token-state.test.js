'use strict';

// 账号凭据状态守卫：吊销标记与指纹绑定、自动恢复熔断、换发唯一性与静默期、
// 本地新链接回，以及宿主登录位占用与假退出标记。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { chooseRecoveryUid, recoveryBlockedUid, recordRecoveryAttempt, RECOVERY_WINDOW_MS } = require('../../codebuddy-native-recovery.js');
const { isAuthRejectedError, normalizeTimestamp } = require('../../token-refresh.js');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-account-token-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sliceSandbox(startMarker, endMarker, sandbox, expose) {
  const start = daemonSource.indexOf(startMarker);
  const end = daemonSource.indexOf(endMarker, start > 0 ? start + startMarker.length : 0);
  assert.ok(start > 0 && end > start, `找不到源码段: ${startMarker}`);
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + `\n${expose}`, sandbox);
  return sandbox;
}

function account(uid, extra) {
  return Object.assign({ uid, authValid: true, lastRefreshTime: 1000 }, extra || {});
}

test('自动恢复只选登录位上原本的可用账号，尊重显式退出与只读凭据', () => {
  const dead = account('dead-account', { authRejected: true, lastRefreshTime: 9000 });
  const live = account('live-account', { lastRefreshTime: 1000 });
  assert.equal(chooseRecoveryUid([dead, live], { uid: 'dead-account' }, 'dead-account'), '', '不能自动切到另一个账号');
  assert.equal(chooseRecoveryUid([dead, live], { uid: 'live-account' }, 'live-account'), 'live-account');
  assert.equal(chooseRecoveryUid([account('user-a')], { explicitLogout: true }, 'user-a'), '');
  assert.equal(chooseRecoveryUid([account('user-a', { authValid: false })], {}, 'user-a'), '');
  assert.equal(chooseRecoveryUid([account('user-a')], {}, 'user-a'), 'user-a');
});

test('同一 uid 窗口内恢复两次即熔断，窗口外或换账号重新计数', () => {
  const start = 1_000_000;
  const first = recordRecoveryAttempt({}, 'user-a', start);
  assert.deepEqual({ uid: first.uid, attempts: first.attempts, blockedAt: first.blockedAt }, { uid: 'user-a', attempts: 1, blockedAt: 0 });
  const second = recordRecoveryAttempt({ recovery: first }, 'user-a', start + 15_000);
  assert.equal(second.blockedAt, start + 15_000);
  const state = { recovery: second };
  assert.equal(recoveryBlockedUid(state, start + 20_000), 'user-a');
  assert.equal(chooseRecoveryUid([account('user-a')], state, 'user-a', start + 20_000), '');
  assert.equal(recoveryBlockedUid(state, start + 20_000 + RECOVERY_WINDOW_MS + 1), '');
  const later = recordRecoveryAttempt(state, 'user-a', start + 20_000 + RECOVERY_WINDOW_MS + 1);
  assert.equal(later.attempts, 1);
  assert.equal(recordRecoveryAttempt(state, 'user-b', start + 20_000).attempts, 1);
});

test('刷新接口的 401/吊销响应归类为需要重新登录，其余错误不算', () => {
  assert.equal(isAuthRejectedError('12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)'), true);
  assert.equal(isAuthRejectedError('HTTP 401'), true);
  assert.equal(isAuthRejectedError('请求失败 401 Unauthorized'), true);
  for (const error of ['fetch failed', 'HTTP 500', '', undefined]) assert.equal(isAuthRejectedError(error), false);
});

test('拒绝记录绑定凭据指纹：同凭据换签名不解除，新链才解除，状态文件不落令牌明文', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'uid-a.info');
  fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'access-old', refreshToken: 'refresh-old' } }));
  const state = { accounts: {} };
  const signatures = { value: 'sig-1' };
  const sandbox = {
    fs,
    crypto: require('node:crypto'),
    JSON, String, Date,
    loadTokenRefreshState: () => state,
    saveTokenRefreshState: () => {},
    accountBackupFile: () => file,
    accountBackupSignature: () => signatures.value,
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
  };
  sliceSandbox('/* [account-token-state] begin', '/* [account-token-state] end */', sandbox, '');
  sandbox.markAccountAuthRejected('uid-a', 'sig-1', 'refresh token revoked (http 401)');
  assert.equal(sandbox.persistedAccountRejection('uid-a', 'sig-1').authRejected, true);
  assert.ok(state.accounts['uid-a'].credentialKey, '拒绝记录必须保存凭据指纹');
  assert.equal(JSON.stringify(state.accounts['uid-a']).includes('refresh-old'), false, '状态文件不能落令牌明文');

  signatures.value = 'sig-2';
  assert.equal(sandbox.persistedAccountRejection('uid-a', 'sig-2').authRejected, true, '同凭据只是时间戳变了仍按已吊销处理');
  fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'access-new', refreshToken: 'refresh-new' } }));
  assert.equal(sandbox.persistedAccountRejection('uid-a', 'sig-3'), null, '新链必须解除旧拒绝');
});

test('旧版本拒绝记录缺少凭据指纹时，签名变化也保守保持拒绝直到显式清除', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'uid-old.info');
  fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'access-old', refreshToken: 'refresh-old' } }));
  const state = { accounts: { 'uid-old': { signature: 'old-sig', authRejected: true, rejectedAt: 1, rejectedReason: 'revoked' } } };
  const sandbox = {
    fs, crypto: require('node:crypto'), JSON, String, Date,
    loadTokenRefreshState: () => state,
    saveTokenRefreshState: () => {},
    accountBackupFile: () => file,
    accountBackupSignature: () => 'new-sig',
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
  };
  sliceSandbox('/* [account-token-state] begin', '/* [account-token-state] end */', sandbox, '');
  assert.equal(sandbox.persistedAccountRejection('uid-old', 'new-sig').authRejected, true,
    '升级前写入的拒绝记录没有指纹，签名变化不能自动解除');
  delete state.accounts['uid-old'];
  assert.equal(sandbox.persistedAccountRejection('uid-old', 'new-sig'), null, '显式新登录/清除记录后才解除');
});

test('旧版无感登录签发且从未被客户端换发的凭据按已吊销处理，换发或重新登录后自动解除', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'uid-legacy.info');
  // notBeforePolicy 只有旧版无感登录入库函数会写；签发时间等于认证时间说明此后从未被换发。
  const jwt = (iat, authTime) => `h.${Buffer.from(JSON.stringify({ iat, auth_time: authTime }), 'utf8').toString('base64')}.s`;
  const write = (auth) => fs.writeFileSync(file, JSON.stringify({ account: { uid: 'uid-legacy' }, auth }));
  let signature = 'sig-1';
  write({ accessToken: jwt(1000, 1000), refreshToken: 'refresh-legacy', notBeforePolicy: 0 });
  const sandbox = {
    fs, crypto: require('node:crypto'), Buffer, JSON, String, Date,
    loadTokenRefreshState: () => ({ accounts: {} }),
    saveTokenRefreshState: () => {},
    accountBackupFile: () => file,
    accountBackupSignature: () => signature,
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
  };
  sliceSandbox('/* [account-token-state] begin', '/* [account-token-state] end */', sandbox, '');
  const rejection = sandbox.persistedAccountRejection('uid-legacy', 'sig-1');
  assert.equal(rejection.authRejected, true);
  assert.equal(rejection.rejectedReason, 'seamless-unbound');
  assert.equal(rejection.rejectedAt, null, '没有真正发起过换发，不显示吊销时间');

  // 备份换成客户端重新登录的链：没有该字段，签名变化后自动恢复可用。
  signature = 'sig-2';
  write({ accessToken: jwt(5000, 1000), refreshToken: 'refresh-new' });
  assert.equal(sandbox.persistedAccountRejection('uid-legacy', 'sig-2'), null);
  // 字段还在但令牌已被客户端换发过（签发时间晚于认证时间）：这条链已由客户端接手。
  signature = 'sig-3';
  write({ accessToken: jwt(5000, 1000), refreshToken: 'refresh-rotated', notBeforePolicy: 0 });
  assert.equal(sandbox.persistedAccountRejection('uid-legacy', 'sig-3'), null);
});

function refreshSandbox(initialRejection, extra) {
  const start = daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {');
  const end = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  assert.ok(start > 0 && end > start, '找不到换发函数');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-revoked-refresh-'));
  const file = path.join(dir, 'account.info');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    account: { uid: 'revoked-account' },
    auth: { accessToken: 'dead-access', refreshToken: 'dead-refresh', expiresAt: now + 24 * 3600 * 1000, lastRefreshTime: now },
  }));
  const refreshCalls = [];
  const marked = [];
  const sandbox = {
    fs, JSON, String, Object, Date, Map, Promise, Number,
    DAEMON_VERSION: 'test',
    DATA_DIR: dir,
    sharedDataDir: () => dir,
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn', tokenRefreshApiHost: 'https://www.workbuddy.cn' },
    accountBackupFile: () => file,
    accountBackupSignature: (target) => {
      const stat = fs.statSync(target);
      return `${stat.mtimeMs}:${stat.size}`;
    },
    backupAuthRuntimeCache: new Map(),
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatEncryptAuthJson: () => ({}),
    persistRefreshedAccount: () => ({ root: null, refreshed: true, persisted: true }),
    liveAccountHolder: () => null,
    adoptLiveAccountSession: () => false,
    adoptNewerPeerSessionIntoBackup: () => false,
    persistedAccountRejection: (_uid, signature) => {
      if (!initialRejection) return null;
      return signature === sandbox.accountBackupSignature(file) ? initialRejection : null;
    },
    shouldRefreshAccessToken: () => true,
    tokenRefreshAdvanceMs: () => 24 * 3600 * 1000,
    TOKEN_REFRESH_DAY_MS: 24 * 3600 * 1000,
    normalizeTokenTimestamp: normalizeTimestamp,
    refreshWithinGracePeriod: () => false,
    refreshAuthToken: async (_auth, opts) => {
      refreshCalls.push(opts);
      return { ok: false, error: 'refresh token revoked (http 401)' };
    },
    isAuthRejectedError: (error) => /401/.test(String(error || '')),
    markAccountAuthRejected: (uid, signature, reason) => { marked.push({ uid, signature, reason }); },
    acquireAccountChainLock: () => 'lock',
    releaseAccountChainLock: () => {},
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
    syncCodeBuddyCliAuthForUid: () => {},
    syncOfficialSharedPeerSession: () => {},
    ...(extra || {}),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, file, refreshCalls, marked, dir };
}

test('已吊销凭据在每日保活/面板刷新/force 下都不再发刷新请求', async (t) => {
  for (const options of [{ dailyKeepalive: true }, {}, { force: true }]) {
    const ctx = refreshSandbox({ authRejected: true, rejectedAt: Date.now() - 36 * 3600 * 1000 });
    t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
    const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', options);
    assert.equal(result.rejected, true);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'auth-rejected');
    assert.equal(ctx.refreshCalls.length, 0);
  }
});

test('换发安全边界：新签名只允许刷新一次，401 重新标记；静默期/读不出/同链落败/等锁变化都放弃', async (t) => {
  const fresh = refreshSandbox(null);
  t.after(() => fs.rmSync(fresh.dir, { recursive: true, force: true }));
  const refreshed = await fresh.sandbox.performAccountTokenRefresh('revoked-account', { dailyKeepalive: true });
  assert.equal(fresh.refreshCalls.length, 1);
  assert.equal(refreshed.error, 'refresh token revoked (http 401)');
  assert.equal(fresh.marked.length, 1, '刷新返回 401/revoked 必须重新持久标记');

  const cases = [
    [{ refreshWithinGracePeriod: () => true }, 'rotation-grace'],
    [{ ownLiveSessionUnreadable: () => true }, 'live-unreadable'],
    [{ foreignChainOwner: () => ({ profileId: 'codebuddy-cn' }) }, 'foreign-chain'],
    [{ acquireAccountChainLock: () => { fs.appendFileSync(ctxFileHolder.value, ' '); return 'lock'; } }, 'source-changed'],
  ];
  for (const [extra, reason] of cases) {
    const ctx = refreshSandbox(null, extra);
    ctxFileHolder.value = ctx.file;
    t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
    const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', { force: true });
    assert.equal(result.skipped, true, reason);
    assert.equal(result.reason, reason);
    assert.equal(ctx.refreshCalls.length, 0, reason);
  }
});

const ctxFileHolder = { value: '' };

test('宿主登出标记生效且登录文件已删除时不再重放备份 refresh token', async (t) => {
  const ctx = refreshSandbox(null, {
    liveSessionPath: () => path.join(os.tmpdir(), `wbs-host-logged-out-${process.pid}-missing.info`),
    isLogoutMarkerActive: () => true,
  });
  t.after(() => fs.rmSync(ctx.dir, { recursive: true, force: true }));
  for (const options of [{}, { force: true }, { dailyKeepalive: true }]) {
    const result = await ctx.sandbox.performAccountTokenRefresh('revoked-account', options);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'host-logged-out');
    assert.equal(result.rejected, false, '宿主登出不是服务端吊销结论，不写死拒绝标记');
  }
  assert.equal(ctx.refreshCalls.length, 0, '宿主登出后不得再发换发请求');
  assert.equal(ctx.marked.length, 0);
});

function keepaliveSandbox(refreshImpl) {
  const start = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  const end = daemonSource.indexOf('async function dailyCheckin(', start);
  assert.ok(start > 0 && end > start, '找不到每日保活函数');
  const timers = [];
  const sandbox = {
    Date, Promise, Number, JSON, String, Object,
    accountTokenRefreshInFlight: null,
    DATA_DIR: 'C:/data',
    PROFILE: { capabilities: { accounts: true } },
    listAccounts: () => [{ uid: 'dead-a' }, { uid: 'dead-b' }],
    refreshAccountBackupToken: refreshImpl,
    log: () => {},
    setTimeout: (_fn, delay) => { timers.push(delay); return { unref() {} }; },
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, timers, getState: () => vm.runInContext('accountTokenKeepaliveState', sandbox) };
}

test('每日保活：已吊销计 skipped 且不安排退避，真实失败计 failed 并退避重试', async () => {
  let refreshes = 0;
  const rejected = keepaliveSandbox(async () => {
    refreshes += 1;
    return { skipped: true, rejected: true, reason: 'auth-rejected' };
  });
  const result = await rejected.sandbox.runAccountTokenKeepalive('startup');
  assert.deepEqual({ total: result.total, rejected: result.rejected, skipped: result.skipped, failed: result.failed },
    { total: 2, rejected: 2, skipped: 2, failed: 0 });
  assert.equal(refreshes, 2);
  assert.equal(rejected.getState().failures, 0);
  assert.equal(rejected.timers.length, 0);
  assert.ok(rejected.getState().nextRunAt > Date.now(), '成功后要给出下次例行检查时间');

  const failed = keepaliveSandbox(async () => ({ error: 'network down' }));
  const failedResult = await failed.sandbox.runAccountTokenKeepalive('startup');
  assert.equal(failedResult.failed, 2);
  assert.ok(failed.getState().failures >= 1);
  assert.equal(failed.timers.length, 1);
  assert.deepEqual(Array.from(failed.getState().lastResult.errors), ['network down'], '失败原因要随保活状态下发');
  assert.ok(failed.getState().nextRunAt > Date.now(), '退避重试时间要随保活状态下发');
});

test('吊销后本地出现同账号新链时安全接回并解除拒绝，无新链时不误清', () => {
  let persisted = true;
  const adopted = [];
  const cleared = [];
  const sandbox = {
    String,
    credentialRejectionPersisted: () => persisted,
    adoptNewerPeerSessionIntoBackup: () => false,
    liveAccountHolder: (uid) => ({ file: 'C:/live.info', account: { uid } }),
    adoptLiveAccountSession: (uid) => { adopted.push(uid); persisted = false; return true; },
    readAccountBackupToken: () => ({ token: 'new-chain-token' }),
    clearTokenRejected: (uid) => cleared.push(uid),
  };
  sliceSandbox('function recoverRejectedAccountFromLocalChain(uid) {', '/** 401 后强制续期一次', sandbox,
    'this.recover = recoverRejectedAccountFromLocalChain;');
  assert.equal(sandbox.recover('uid-a'), true);
  assert.deepEqual(adopted, ['uid-a']);
  assert.deepEqual(cleared, ['uid-a']);

  persisted = true;
  let adoptCalls = 0;
  sandbox.adoptLiveAccountSession = () => { adoptCalls += 1; return false; };
  assert.equal(sandbox.recover('uid-a'), false);
  assert.equal(adoptCalls, 1);
  assert.equal(cleared.length, 1, '未恢复时不要误清拒绝标记');
});

test('宿主登录位占用识别覆盖读不出凭据与 .logged-out 标记，假退出写入原子标记', (t) => {
  const dir = tempDir(t);
  const authFile = path.join(dir, 'workbuddy-desktop.info');
  const lookup = sliceSandbox('function readSessionFile(file) {', '/* 官方 CodeBuddy CLI 与 CodeDaddy 共用同一套账号体系', {
    fs, path, JSON, String, Array, Date,
    PROFILE: { id: 'workbuddy-cn', kind: 'workbuddy' },
    liveSessionPath: () => authFile,
    accountIdentity: (acct) => String((acct && (acct.uid || acct.rawUid)) || ''),
    wdCompatContainsEncryptedFields: (raw) => !!(raw && raw.auth && typeof raw.auth.accessToken === 'object'),
    wdCompatDecryptAuthJson: (raw) => {
      if (!raw || !raw.auth || typeof raw.auth.accessToken === 'object') throw new Error('undecryptable');
      return raw;
    },
  }, 'this.lookup = localHostLoginForUid;');

  fs.writeFileSync(authFile, JSON.stringify({ account: { uid: 'u1' }, auth: { accessToken: 'a', refreshToken: 'r' } }));
  const held = lookup.lookup('u1');
  assert.equal(held.file, authFile);
  assert.equal(held.unreadable, false);
  assert.equal(lookup.lookup('u2'), null);

  fs.writeFileSync(authFile, JSON.stringify({ account: { uid: 'u1' }, auth: { accessToken: { envelope: 'x' } } }));
  const locked = lookup.lookup('u1');
  assert.equal(locked.unreadable, true, '凭据解不开但 uid 一致时保守识别为占用');

  const marker = sliceSandbox('function writeLogoutMarkerForAuth(file, log = () => {}) {', '// 业务接口的官方 API host', {
    fs, path, crypto: require('node:crypto'), Date, process: { pid: process.pid }, log: () => {},
  }, 'this.writeMarker = writeLogoutMarkerForAuth;');
  assert.equal(marker.writeMarker(authFile, () => {}), true);
  assert.match(fs.readFileSync(authFile + '.logged-out', 'utf8'), /^\d{4}-\d\d-\d\dT/);
  assert.equal(fs.readdirSync(dir).some((name) => /\.tmp\./.test(name)), false);
  assert.equal(lookup.lookup('u1'), null, '.logged-out 后残留旧文件不算占用');

  const future = new Date(Date.now() + 5000);
  fs.writeFileSync(authFile, JSON.stringify({ account: { uid: 'u1' }, auth: { accessToken: 'a2', refreshToken: 'r2' } }));
  fs.utimesSync(authFile, future, future);
  assert.equal(!!lookup.lookup('u1'), true, '标记早于新登录文件时必须重新识别为占用');
});

test('daemon 接线保持账号池独立且下发吊销原因', () => {
  assert.match(daemonSource, /authRejected: true, authRejectedAt: rejected\.rejectedAt \|\| null, authValid: false/);
  assert.match(daemonSource, /if \(typeof recoverRejectedAccountFromLocalChain === 'function' && recoverRejectedAccountFromLocalChain\(uid\)\)/);
  assert.doesNotMatch(daemonSource, /reseedAccountFromBridge|reseedRejectedAccount|accountBridge|mirrorAccountToPeers/);
  assert.doesNotMatch(daemonSource, /rejectionRetry|rejectedToday/);
});
