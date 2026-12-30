'use strict';

// 无感登录只写入本产品账号池，不复制到其它产品、不换发；面板不自动切号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const UID = 'aaaa1111-2222-3333-4444-555566667777';
const NOW = 1_800_000_000_000;

function loadSeamlessSandbox(root) {
  const start = daemonSource.indexOf('function normTs(v) {');
  const end = daemonSource.indexOf('// 轮询一次授权结果：未完成返回 {done:false}；完成则入库并返回账号信息');
  assert.ok(start > 0 && end > start, '无感登录入库代码块必须可定位');
  const localDir = path.join(root, 'workbuddy-cn');
  const profile = { id: 'workbuddy-cn', region: 'cn', appName: 'WorkDaddy', apiHost: 'https://www.codebuddy.cn' };
  const logs = [];
  const refreshCalls = [];
  const sandbox = {
    fs, path, PROFILE: profile, DATA_DIR: localDir, WB_API_ENDPOINT: 'https://www.codebuddy.cn',
    accountIdentity: (value) => String((value && value.uid) || ''),
    backupPath: (dir, uid) => path.join(dir, 'accounts', uid + '.info'),
    ensureDirs: (dir) => fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true }),
    migrateAccountIdentities: () => {}, updateMeta: () => {}, currentAuthFile: () => null,
    refreshAuthToken: async () => { refreshCalls.push(1); return null; },
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, logs, refreshCalls, localDir };
}

test('daemon 无感登录入库：只写本产品账号池，不复制也不换发', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-seamless-daemon-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = loadSeamlessSandbox(root);
  const tokenData = {
    accessToken: 'fresh-login-access-token-1234567890', refreshToken: 'fresh-login-refresh-token-1234567890',
    expiresAt: NOW + 28 * 24 * 3600 * 1000, refreshExpiresAt: NOW + 29 * 24 * 3600 * 1000,
    domain: 'www.codebuddy.cn', sessionState: 'state-1',
  };
  const accData = { uid: UID, nickname: '新登录号', phoneNumber: '138****0000', uin: '123456789', type: 'personal' };
  const saved = ctx.sandbox.saveSeamlessAccount(tokenData, accData);
  assert.equal(saved.uid, UID);
  assert.deepEqual(Object.keys(saved).sort(), ['email', 'nickname', 'uid']);
  assert.equal(JSON.stringify(saved).includes('token'), false);
  const localFile = path.join(ctx.localDir, 'accounts', UID + '.info');
  assert.equal(JSON.parse(fs.readFileSync(localFile, 'utf8')).auth.accessToken, 'fresh-login-access-token-1234567890');
  assert.equal(ctx.refreshCalls.length, 0);
  for (const peer of ['codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl']) {
    assert.equal(fs.existsSync(path.join(root, peer, 'accounts', UID + '.info')), false);
  }
});

test('面板：无感登录成功后只刷新账号列表，不自动切换', () => {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const end = injectSource.indexOf('// ===== 主题系统', start);
  assert.ok(start > 0 && end > start, '无感登录流程必须可定位');
  const body = injectSource.slice(start, end);
  assert.doesNotMatch(body, /\/api\/switch/);
  assert.match(body, /已加入账号列表[\s\S]{0,300}setBuildTimeout\(refresh/);
});

test('本机登录态导入：不重启客户端 只备份已有登录记录并返回新增账号', async () => {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/accounts/import-local') {");
  const end = daemonSource.indexOf("  // The official check-in endpoint", start);
  assert.ok(start > 0 && end > start, '本机登录态导入路由必须可定位');
  const calls = { sync: 0, invalidate: 0, backup: 0, notify: 0, clearedRejected: [] };
  let accounts = [{ uid: 'old-1' }];
  const runtimeCache = new Map([['old-1', 'stale'], ['new-2', 'stale']]);
  const sandbox = {
    PROFILE: { kind: 'workbuddy', capabilities: { accounts: true } }, DATA_DIR: 'C:/fake-data',
    listAccounts: () => accounts,
    syncActiveAuthFile: () => { calls.sync += 1; },
    invalidateCurrentAccountCache: () => { calls.invalidate += 1; },
    backupCurrent: () => { calls.backup += 1; accounts = [{ uid: 'old-1' }, { uid: 'new-2' }]; return { backedUp: 2 }; },
    notifyAccountsUpdated: () => { calls.notify += 1; },
    currentAccount: () => ({ uid: 'new-2' }),
    backupAuthRuntimeCache: runtimeCache,
    clearTokenRejected: (uid) => { calls.clearedRejected.push(uid); },
    log: () => {},
  };
  vm.createContext(sandbox);
  const block = vm.runInContext(
    `(async function (req, res, p, json) {\n${daemonSource.slice(start, end)}\n})`,
    sandbox,
    { filename: 'daemon-import-local.js' }
  );
  let status = 0; let body = null;
  await block({ method: 'POST' }, {}, '/api/accounts/import-local', (res, code, obj) => { status = code; body = obj; return code; });
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.added, 1);
  assert.deepEqual(Array.from(body.addedUids), ['new-2']);
  assert.equal(body.current.uid, 'new-2');
  assert.deepEqual(calls, { sync: 1, invalidate: 1, backup: 1, notify: 1, clearedRejected: ['new-2'] });
  assert.equal(runtimeCache.has('old-1'), true, '未刷新的旧账号缓存不应被清除');
  assert.equal(runtimeCache.has('new-2'), false, '导入后的当前账号必须清掉旧运行期缓存');
  assert.doesNotMatch(daemonSource.slice(start, end), /\/api\/logout|relaunchWorkBuddy|enterHostLoginPage/, '导入本机登录态不能重启客户端');
});

test('面板：登录弹窗提供导入本机已登录入口 不重启直接备份入库', () => {
  const start = injectSource.indexOf('function importLocalLogin(mask, button) {');
  const end = injectSource.indexOf('function startSeamlessLogin(mask, body) {', start);
  assert.ok(start > 0 && end > start, '导入本机登录态入口必须可定位');
  const body = injectSource.slice(start, end);
  assert.match(body, /\/api\/accounts\/import-local/);
  assert.match(body, /已导入 ' \+ added \+ ' 个本机登录账号/);
  assert.match(injectSource, /id="wbs-login-import-local"/);
});

test('面板：签到自动化开启时 新登录账号没有本地签到记录也会立即同步并更新卡片', async () => {
  const start = injectSource.indexOf('    function refresh() {\n      if (!CAPS.accounts) {');
  const end = injectSource.indexOf('    function updateAccountSummary() {', start);
  assert.ok(start > 0 && end > start, '账号刷新函数必须可定位');
  const calls = { urls: [], updates: [] };
  const sandbox = {
    CAPS: { accounts: true, checkin: true },
    root: { querySelector: () => null },
    alive: true,
    state: { dailyProgressForceNext: false, creditRunId: 0, activityRunId: 0, accountRefreshId: 0, accounts: [] },
    api: (url) => {
      calls.urls.push(url);
      if (url === '/api/accounts') {
        return Promise.resolve({
          checkinAutomationEnabled: true,
          current: { uid: 'u-new' },
          accounts: sandbox.__accounts(),
        });
      }
      if (url === '/api/accounts/checkin-sync') {
        return Promise.resolve({ ok: true, result: { uid: 'u-new', ok: true, inactive: false, code: 0, message: 'ok' } });
      }
      return Promise.resolve({ ok: true });
    },
    __accounts: () => sandbox.__data,
    __data: [{ uid: 'u-new', nickname: '新账号' }],
    render: (data) => { sandbox.state.accounts = data.accounts.map((item) => Object.assign({}, item)); },
    refreshPersonaNotice: () => {},
    updateCheckinCells: (accounts) => { calls.updates.push(JSON.parse(JSON.stringify(accounts))); },
    fetchCreditsForAccounts: () => {}, fetchActivityForAccounts: () => {},
    fetchDailyProgressForAccounts: () => {}, pollActiveSessionCopyNotice: () => {},
    String, Object, Array, JSON, Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  await sandbox.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.urls.includes('/api/accounts/checkin-sync'), true, '自动化开启也要同步未知的当前账号签到状态');
  assert.equal(calls.updates.length, 1);
  assert.equal(calls.updates[0][0].checkin.ok, true, '同步完成后立即把卡片从读取中改为已签到');

  calls.urls.length = 0; calls.updates.length = 0;
  sandbox.__data = [{ uid: 'u-new', nickname: '新账号', checkin: { ok: true } }];
  await sandbox.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.urls.includes('/api/accounts/checkin-sync'), false, '已有签到结论时不额外抢先请求');
});

test('凭据入口防线：不重放、不覆盖正在使用的登录位', () => {
  const slice = (from, to) => {
    const start = daemonSource.indexOf(from);
    const end = daemonSource.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, `无法定位代码块: ${from}`);
    return daemonSource.slice(start, end);
  };
  const logout = slice("if (req.method === 'POST' && p === '/api/logout')", "if (req.method === 'POST' && p === '/api/oauth/start')");
  assert.match(logout, /assertAccountSwitchIdle\(\)[\s\S]{0,400}accountTokenRefreshes[\s\S]{0,240}await pending/);
  assert.match(logout, /clientRunning = await workBuddyRunningAsync\(\)/);
  assert.match(logout, /clientRunning && !authFilePresent && logoutMarkerActive[\s\S]{0,400}alreadyAtLogin: true/, '已在登录页时不能再次退出重启');
  assert.match(logout, /if \(clientRunning\) \{[\s\S]{0,120}await quitWorkBuddy\(\)[\s\S]{0,300}else \{[\s\S]{0,160}跳过退出等待/, '客户端未运行时跳过退出等待');
  assert.match(logout, /fs\.unlinkSync\(targetAuthFile\)[\s\S]{0,500}writeLogoutMarkerForAuth\(targetAuthFile, log\)/);
  const switchRoute = slice("p === '/api/switch'", 'const sharedPool =');
  assert.match(switchRoute, /sourceUid && sourceUid === uid[\s\S]{0,260}unchanged: true/, '同账号切号直接返回无操作');
  const del = slice("if (req.method === 'POST' && p === '/api/delete')", "if (req.method === 'POST' && p === '/api/logout')");
  assert.match(del, /String\(active\.uid \|\| ''\) === uid[\s\S]{0,180}ACCOUNT_ACTIVE/, '当前账号不可删除');
  const imp = slice("if (req.method === 'POST' && p === '/api/accounts/import')", '  // 主题列表（内置 + 用户自定义）');
  assert.match(imp, /const holder = liveAccountHolder\(uid\)[\s\S]{0,500}sameSessionCredential\(holder\.session\.auth/, '导入不得覆盖本地持有的不同链');
  const cli = slice("if (req.method === 'POST' && p === '/api/cli/switch')", "if (req.method === 'GET' && p === '/api/accounts')");
  assert.match(cli, /releaseCliSwitch = await assertAccountSwitchIdle\(\)/);
  assert.match(fs.readFileSync(path.join(scriptsDir, 'lib.js'), 'utf8'), /function parseAuthFile\(file, options = \{\}\) \{[\s\S]{0,300}isLogoutMarkerActive\(file\)[\s\S]{0,80}return null/, '解析登录文件必须尊重 .logged-out 标记');
});

function loadHostFlowSandbox() {
  const start = daemonSource.indexOf("const HOST_LOGIN_STATE_KEY = '__wbsHostLogin';");
  const end = daemonSource.indexOf('function extractAppFromDmg(dmgPath) {', start);
  assert.ok(start > 0 && end > start);
  const state = { live: null, native: null, version: 0, restartResolve: null };
  const calls = { backup: 0, switchTo: [], logs: [], enqueue: [], pins: [], fetch: 0 };
  const sandbox = {
    crypto: require('node:crypto'), AbortSignal, setTimeout, clearTimeout,
    fs: { statSync: () => ({ mtimeMs: state.version, size: 1 }) },
    fetch: (url) => { calls.fetch += 1; return new Promise((resolve) => { state.restartResolve = resolve; }); },
    HOST: '127.0.0.1', ACTUAL_PORT: 47832, API_TOKEN: 'token',
    switchAccountForProfile: async (uid) => { calls.switchTo.push(uid); return { uid }; },
    accountIdentity: (account) => String((account && account.uid) || ''),
    liveSessionPath: () => '/live/workbuddy-desktop.info',
    readSessionFile: () => state.live,
    PROFILE: { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { hostDrivenLogin: true } },
    DATA_DIR: '/data', log: (line) => calls.logs.push(String(line)),
    backupCurrent: () => { calls.backup += 1; },
    clearTokenRejected: () => {}, syncActiveAuthFile: () => {}, invalidateCurrentAccountCache: () => {},
    backupAuthRuntimeCache: new Map(), noteAccountSwitchWatermark: () => {},
    ownershipMigration: { enqueue: (uid) => calls.enqueue.push(uid) },
    syncSessionPins: async (from, to) => { calls.pins.push([from, to]); },
    scheduleOAuthStateCleanup: () => {}, wdCompatText: (value) => String(value ?? ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, calls, state, setLive: (value) => { state.live = value; state.version += 1; } };
}
const flowSession = (uid, access) => ({ account: { uid, nickname: '账号' + uid.slice(0, 2) }, auth: { accessToken: access, refreshToken: 'r-' + access, sessionState: 's', lastRefreshTime: 0 } });

test('宿主自登：发起准备立即返回 重启在后台进行 重启完成前轮询只回 restarting', async () => {
  const ctx = loadHostFlowSandbox();
  const old = flowSession('aaaa1111-0000', 'old');
  ctx.setLive(old);
  const started = await ctx.sandbox.prepareHostDrivenLogin();
  assert.equal(started.fromUid, 'aaaa1111-0000');
  assert.ok(started.beforeKey);
  assert.equal(ctx.calls.backup, 1);
  const info = {
    mode: 'host', startedAt: Date.now(), expiresAt: Date.now() + 60000, done: false, result: null, error: null,
    fromUid: started.fromUid, liveFile: started.liveFile, beforeKey: started.beforeKey, loginPage: true,
    restored: false, settleSince: 0, liveSignature: '', liveKey: '', phase: 'restarting', readyAt: 0, cancelled: false, superseded: false,
  };
  const task = ctx.sandbox.startHostLoginRestart('wd_1', info);
  await new Promise((resolve) => setImmediate(resolve));
  // 重启还没完成：即使登录位看起来已换新会话也不提前完成 只回 restarting。
  ctx.setLive(flowSession('bbbb2222-aaaa', 'new'));
  assert.deepEqual(JSON.parse(JSON.stringify(await ctx.sandbox.oauthPollHostDriven('wd_1', info))), { done: false, restarting: true });
  assert.equal(info.phase, 'restarting');
  ctx.state.restartResolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await task;
  assert.equal(info.phase, 'waiting');
  assert.ok(info.readyAt > 0, '重启完成后才进入等待登录阶段');
  assert.ok(info.expiresAt > info.startedAt + 60000);
  info.settleSince = Date.now() - 6000;
  const done = await ctx.sandbox.oauthPollHostDriven('wd_1', info);
  assert.equal(done.result.uid, 'bbbb2222-aaaa');
  assert.equal(ctx.calls.backup, 2);
});

test('宿主自登：重启途中取消 重启完成后自动切回原账号；已登录成功则按完成处理；被取代不重启', async () => {
  const back = loadHostFlowSandbox();
  back.setLive(flowSession('aaaa1111-0000', 'old'));
  const backInfo = { mode: 'host', startedAt: Date.now(), expiresAt: Date.now() + 60000, done: false, result: null, error: null,
    fromUid: 'aaaa1111-0000', liveFile: '/live/workbuddy-desktop.info', beforeKey: 'k-old', loginPage: true,
    restored: false, settleSince: 0, liveSignature: '', liveKey: '', phase: 'restarting', readyAt: 0, cancelled: false, superseded: false };
  back.setLive(null);
  const backTask = back.sandbox.startHostLoginRestart('wd_2', backInfo);
  await new Promise((resolve) => setImmediate(resolve));
  backInfo.cancelled = true;
  back.state.restartResolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await backTask;
  assert.deepEqual(back.calls.switchTo, ['aaaa1111-0000']);
  assert.match(backInfo.error, /登录已取消 已切回原账号/);

  const finished = loadHostFlowSandbox();
  finished.setLive(flowSession('bbbb2222-aaaa', 'new'));
  const okInfo = { mode: 'host', startedAt: Date.now(), expiresAt: Date.now() + 60000, done: false, result: null, error: null,
    fromUid: 'aaaa1111-0000', liveFile: '/live/workbuddy-desktop.info', beforeKey: 'k-old', loginPage: true,
    restored: false, settleSince: 0, liveSignature: '', liveKey: '', phase: 'restarting', readyAt: 0, cancelled: false, superseded: false };
  const okTask = finished.sandbox.startHostLoginRestart('wd_3', okInfo);
  await new Promise((resolve) => setImmediate(resolve));
  okInfo.cancelled = true;
  finished.state.restartResolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await okTask;
  assert.equal(okInfo.result.uid, 'bbbb2222-aaaa');
  assert.equal(finished.calls.switchTo.length, 0, '已登录成功不用旧账号覆盖');

  const skipped = loadHostFlowSandbox();
  const skippedInfo = { mode: 'host', startedAt: Date.now(), expiresAt: Date.now() + 60000, done: false, result: null, error: '登录请求已被新的登录取代',
    fromUid: 'aaaa1111-0000', liveFile: '/live/workbuddy-desktop.info', beforeKey: 'k-old', loginPage: true,
    restored: false, settleSince: 0, liveSignature: '', liveKey: '', phase: 'restarting', readyAt: 0, cancelled: true, superseded: true };
  await skipped.sandbox.startHostLoginRestart('wd_4', skippedInfo);
  assert.equal(skipped.calls.fetch, 0, '已被新请求取代时不再重启客户端');
  assert.equal(skipped.calls.switchTo.length, 0);
});

test('面板：登录页重启中提示稍候 就绪后切换为等待登录提示 完成后关闭并刷新', async () => {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const end = injectSource.indexOf('// ===== 主题系统', start);
  assert.ok(start > 0 && end > start);
  const calls = { closed: 0, refresh: 0, toasts: [], polls: 0 };
  const elements = {};
  const mask = {
    __wbsCancel: null,
    querySelector(selector) {
      if (!elements[selector]) elements[selector] = { textContent: '', innerHTML: '', addEventListener() {} };
      return elements[selector];
    },
  };
  const replies = [
    { ok: true, done: false, restarting: true },
    { ok: true, done: false },
    { ok: true, done: true, result: { uid: 'bbbb2222-aaaa', nickname: '新账号' } },
  ];
  const statusTexts = [];
  const sandbox = {
    api: (url) => {
      if (url === '/api/oauth/start') return Promise.resolve({ ok: true, loginId: 'wd_p', hostDriven: true, loginPage: true });
      if (url.startsWith('/api/oauth/poll')) {
        calls.polls += 1;
        // 记录每次轮询前界面上显示的提示 验证「正在重启」到「等待登录」的切换
        statusTexts.push(mask.querySelector('#wbs-login-status').textContent);
        return Promise.resolve(replies.shift() || { ok: true, done: false });
      }
      return Promise.resolve({ ok: true });
    },
    CAPS: { clientName: 'WorkBuddy' }, WDD_STANDALONE: true, root: {},
    refresh: () => { calls.refresh += 1; },
    closeLoginModal: (target) => { calls.closed += 1; },
    resolveAccountLabel: (account, fallback) => fallback,
    toast: (message) => calls.toasts.push(message),
    setBuildTimeout: (fn) => { if (fn === sandbox.refresh) calls.refresh += 1; },
    setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, String, JSON, Promise, Error, encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  sandbox.startSeamlessLogin(mask, { innerHTML: '' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls.polls, 3);
  assert.equal(statusTexts[0], '正在重启客户端到登录页 请稍候 看到登录页后再登录');
  assert.equal(statusTexts[1], '正在重启客户端到登录页 请稍候 看到登录页后再登录', 'restarting 期间保持重启提示');
  assert.match(statusTexts[2], /^客户端已重启到登录页 请在客户端完成登录/);
  assert.equal(calls.closed, 1);
  assert.equal(calls.refresh, 1);
  assert.match(calls.toasts[0], /已加入账号列表/);
});

test('Windows 重启客户端：窗口恢复转后台单次轮询 不阻塞退出登录返回', () => {
  const start = daemonSource.indexOf('function relaunchWorkBuddy() {');
  const end = daemonSource.indexOf('\n}\n', start) + 3;
  assert.ok(start > 0 && end > start, 'relaunchWorkBuddy 必须可定位');
  const block = daemonSource.slice(start, end);
  assert.doesNotMatch(block, /for \(let attempt = 0; attempt < 5; attempt\+\+\)/, '不能循环阻塞等待恢复窗口');
  assert.doesNotMatch(block, /await restoreWorkBuddyWindow\(/, '窗口恢复不能 await 阻塞 /api/logout');
  assert.match(block, /const restoreTimer = setTimeout\([\s\S]{0,300}restoreWorkBuddyWindow\(child\.pid\)/, '后台调度一次窗口恢复');
  assert.match(daemonSource, /while\(\(Get-Date\) -lt \$deadline\)\{[\s\S]{0,250}\[WorkDaddyWindowBridge\]::Restore/, '单个 PowerShell 进程内部轮询等待窗口');
});

test('Windows 退出客户端：并行退出且不再逐个同步枚举进程', () => {
  const start = daemonSource.indexOf('async function quitWorkBuddyInternal() {');
  const end = daemonSource.indexOf('/**\n * 这是我们主动重启客户端', start);
  assert.ok(start > 0 && end > start);
  const block = daemonSource.slice(start, end);
  assert.doesNotMatch(block, /spawnSync|revalidateWindowsWorkBuddyProcess\(/, '退出循环里不能再同步枚举 PowerShell 进程');
  assert.match(block, /Promise\.all\(processes\.map/, '同一批已验证进程并行退出');
  assert.match(daemonSource, /function enumerateWindowsWorkBuddyProcessesAsync\(\)[\s\S]{0,600}spawn\('powershell'/, 'Windows 进程枚举必须有异步实现');
  assert.match(daemonSource, /await Promise\.all\(survivors\.map/, '强制退出同样并行');
});
