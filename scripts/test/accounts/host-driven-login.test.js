'use strict';
// 无感登录（WorkBuddy 宿主）必须由客户端自己发起登录：WorkDaddy 只负责让客户端进入登录页、
// 等待登录位换成新会话并同步进备份；独立应用不再通过调试端口调用宿主页面桥接。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = read('daemon.js');
const injectSource = read('inject.js');
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadHostLoginSandbox(options = {}) {
  const start = daemonSource.indexOf("const HOST_LOGIN_STATE_KEY = '__wbsHostLogin';");
  // 结束边界用紧随其后的函数定义（纯 ASCII），不依赖注释文字。
  const end = daemonSource.indexOf('function extractAppFromDmg(dmgPath) {', start);
  assert.ok(start > 0 && end > start, '宿主自登代码块必须可定位');
  const state = { live: null, version: 0, logoutOk: true, native: null };
  const calls = { backup: 0, enqueue: [], pins: [], logs: [], watermark: 0, logout: [], switchTo: [], sync: 0 };
  // 登录位指纹缓存按文件 stat 判断是否变化：每次替换登录位都换一个 stat。
  const sandbox = {
    crypto, AbortSignal, setTimeout, clearTimeout,
    fs: { statSync: () => ({ mtimeMs: state.version, size: 1 }) },
    // 登录页方式复用假退出接口：记录对自身回环地址的调用并返回预设结果。
    HOST: '127.0.0.1', ACTUAL_PORT: 47832, API_TOKEN: 'token-for-test',
    fetch: async (url, options) => {
      calls.logout.push({ url, method: options && options.method, token: options && options.headers && options.headers['X-WorkDaddy-Token'] });
      return { ok: state.logoutOk, status: state.logoutOk ? 200 : 502, json: async () => (state.logoutOk ? { ok: true } : { ok: false, error: '退出/删除/重启 WorkBuddy 失败' }) };
    },
    switchAccountForProfile: async (uid) => { calls.switchTo.push(uid); return { uid }; },
    accountIdentity: (account) => String((account && account.uid) || ''),
    liveSessionPath: () => '/live/workbuddy-desktop.info',
    readSessionFile: () => state.live,
    PROFILE: { id: 'workbuddy-cn', kind: 'workbuddy', capabilities: { hostDrivenLogin: true } },
    DATA_DIR: '/data',
    log: (line) => calls.logs.push(String(line)),
    backupCurrent: () => { calls.backup += 1; },
    clearTokenRejected: () => {},
    syncActiveAuthFile: () => {},
    invalidateCurrentAccountCache: () => {},
    backupAuthRuntimeCache: new Map(),
    noteAccountSwitchWatermark: (at) => { calls.watermark = at; },
    ownershipMigration: { enqueue: (uid) => calls.enqueue.push(uid) },
    syncSessionPins: async (from, to) => { calls.pins.push([from, to]); },
    scheduleOAuthStateCleanup: () => {},
    wdCompatText: (value) => String(value ?? ''),
  };
  if (options.codebuddy) {
    sandbox.PROFILE = { id: 'codebuddy-cn', kind: 'codebuddy', capabilities: { hostDrivenLogin: true } };
    sandbox.codeBuddyNative = { read: async () => state.native };
    sandbox.syncCodeBuddyAuth = async () => { calls.sync += 1; return state.native; };
  }
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  return { sandbox, calls, state, setLive: (value) => { state.live = value; state.version += 1; } };
}

function session(uid, access, refresh, sessionState, lastRefreshTime) {
  return {
    account: { uid, nickname: '账号' + uid.slice(0, 2) },
    auth: { accessToken: access, refreshToken: refresh, sessionState, lastRefreshTime: lastRefreshTime || 0 },
  };
}

const OLD_SESSION = () => session('aaaa1111-0000', 'access-old', 'refresh-old', 'state-old');
const NEW_SESSION = () => session('bbbb2222-aaaa', 'new-access', 'new-refresh', 'state-new', Date.now());
const LOGIN_INFO = (extra) => Object.assign({
  mode: 'host', startedAt: Date.now() - 1000, expiresAt: Date.now() + 60000,
  done: false, result: null, error: null, fromUid: 'aaaa1111-0000',
  liveFile: '/live/workbuddy-desktop.info', beforeKey: 'key-before', settleSince: 0,
  liveSignature: '', liveKey: '',
}, extra);
const PAGE_INFO = (extra) => LOGIN_INFO(Object.assign({ loginPage: true, restored: false }, extra));

test('会话指纹：无 token 为空，账号或任一凭据变化都会变化', () => {
  const { sandbox } = loadHostLoginSandbox();
  const base = session('uid-1', 'access-a', 'refresh-a', 'state-a');
  assert.equal(sandbox.hostSessionKey(null), '');
  assert.equal(sandbox.hostSessionKey({ account: { uid: 'uid-1' }, auth: {} }), '');
  assert.equal(sandbox.hostSessionKey(base), sandbox.hostSessionKey(session('uid-1', 'access-a', 'refresh-a', 'state-a')));
  for (const changed of [
    session('uid-2', 'access-a', 'refresh-a', 'state-a'), session('uid-1', 'access-b', 'refresh-a', 'state-a'),
    session('uid-1', 'access-a', 'refresh-b', 'state-a'), session('uid-1', 'access-a', 'refresh-a', 'state-b'),
  ]) {
    assert.notEqual(sandbox.hostSessionKey(base), sandbox.hostSessionKey(changed));
  }
});

test('登录页方式：先把当前登录态同步进备份 再重启到登录页 不代为换票', async () => {
  const { sandbox, calls, setLive } = loadHostLoginSandbox();
  setLive(OLD_SESSION());
  const started = await sandbox.startHostDrivenLogin();
  assert.equal(started.fromUid, 'aaaa1111-0000');
  assert.equal(started.liveFile, '/live/workbuddy-desktop.info');
  assert.ok(started.beforeKey);
  assert.equal(started.loginPage, true);
  assert.equal(calls.backup, 1, '重启前当前登录态已备份');
  assert.deepEqual(plain(calls.logout), [{ url: 'http://127.0.0.1:47832/api/logout', method: 'POST', token: 'token-for-test' }]);
  assert.ok(calls.logs.some((line) => /客户端已重启到登录页/.test(line)));
});

test('登录页方式：退出失败或超时给出面板能看懂的说明 不切号', async () => {
  const failed = loadHostLoginSandbox();
  failed.state.logoutOk = false;
  failed.setLive(OLD_SESSION());
  await assert.rejects(failed.sandbox.startHostDrivenLogin(), /退出\/删除\/重启 WorkBuddy 失败/);
  assert.equal(failed.calls.switchTo.length, 0);
  // 退出请求本身没有返回（客户端没有正常退出）：给出面板能看懂的说明，不把底层异常直接抛给用户。
  failed.sandbox.fetch = async () => { throw new Error('The operation was aborted due to timeout'); };
  await assert.rejects(failed.sandbox.startHostDrivenLogin(), /客户端未能进入登录页 请稍后重试/);
});

test('宿主自登轮询：登录位未变化时继续等待', async () => {
  const { sandbox, state, setLive } = loadHostLoginSandbox();
  const info = LOGIN_INFO();
  setLive(OLD_SESSION());
  info.beforeKey = sandbox.hostSessionKey(state.live);
  assert.deepEqual(plain(await sandbox.oauthPollHostDriven('wd_1', info)), { done: false });
  setLive(null);
  assert.deepEqual(plain(await sandbox.oauthPollHostDriven('wd_1', info)), { done: false });
});

test('宿主自登轮询：登录位换成新会话后等宿主收尾，再同步进备份并补上归属迁移', async () => {
  const { sandbox, calls, setLive } = loadHostLoginSandbox();
  const info = LOGIN_INFO();
  // 登录位已换号但宿主还没换发新 token：先等待，不提前收尾。
  setLive(session('bbbb2222-aaaa', 'new-access', 'new-refresh', 'state-new', info.startedAt - 1));
  assert.deepEqual(plain(await sandbox.oauthPollHostDriven('wd_1', info)), { done: false });
  assert.ok(info.settleSince > 0);

  setLive(NEW_SESSION());
  const result = await sandbox.oauthPollHostDriven('wd_1', info);
  assert.equal(result.result.uid, 'bbbb2222-aaaa');
  assert.equal(result.result.nickname, '账号bb');
  assert.equal(JSON.stringify(result.result).includes('token'), false, '接口结果不回传凭据');
  assert.equal(calls.backup, 1);
  assert.deepEqual(plain(calls.enqueue), ['bbbb2222-aaaa']);
  assert.deepEqual(plain(calls.pins), [['aaaa1111-0000', 'bbbb2222-aaaa']]);
  assert.ok(calls.watermark > 0);
});

test('轮询超时：没有新登录时切回原账号', async () => {
  const { sandbox, calls, setLive } = loadHostLoginSandbox();
  setLive(null);
  const result = await sandbox.oauthPollHostDriven('wd_1', PAGE_INFO({ expiresAt: Date.now() - 1 }));
  assert.match(result.error, /登录超时 请重新发起 已切回原账号/);
  assert.deepEqual(plain(calls.switchTo), ['aaaa1111-0000']);
  assert.equal(calls.backup, 0);
});

test('登录页方式：用户在客户端登录后由轮询采集，同样同步进备份并补上归属迁移', async () => {
  const { sandbox, calls, setLive } = loadHostLoginSandbox();
  const info = PAGE_INFO();
  // 假退出后登录位被删除：没有新会话时继续等待。
  setLive(null);
  assert.deepEqual(plain(await sandbox.oauthPollHostDriven('wd_1', info)), { done: false });
  assert.deepEqual(plain(await sandbox.oauthPollHostDriven('wd_1', info)), { done: false });

  setLive(NEW_SESSION());
  const result = await sandbox.oauthPollHostDriven('wd_1', info);
  assert.equal(result.result.uid, 'bbbb2222-aaaa');
  assert.equal(calls.backup, 1);
  assert.deepEqual(plain(calls.enqueue), ['bbbb2222-aaaa']);
  assert.deepEqual(plain(calls.pins), [['aaaa1111-0000', 'bbbb2222-aaaa']]);
  assert.equal(calls.switchTo.length, 0, '登录成功后不切回原账号');
});

test('登录页方式：取消或超时且没有新登录时切回原账号，只切回一次', async () => {
  const { sandbox, calls, setLive } = loadHostLoginSandbox();
  setLive(null);
  const info = PAGE_INFO();
  const cancelled = await sandbox.endHostLoginPageLogin('wd_1', info, '登录已取消');
  assert.match(cancelled.error, /登录已取消 已切回原账号/);
  assert.deepEqual(plain(calls.switchTo), ['aaaa1111-0000']);
  assert.equal(info.done, true);
  assert.equal(info.restored, true);
  // 取消与超时先后到达时不得重复切号。
  assert.equal((await sandbox.endHostLoginPageLogin('wd_1', info, '登录超时 请重新发起')).error, '登录超时 请重新发起');
  assert.deepEqual(plain(calls.switchTo), ['aaaa1111-0000']);
});

test('登录页方式：结束前用户其实已登录成功时按登录完成处理，不拿旧备份覆盖新会话', async () => {
  const { sandbox, calls, setLive } = loadHostLoginSandbox();
  setLive(NEW_SESSION());
  const result = await sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.equal(result.result.uid, 'bbbb2222-aaaa');
  assert.equal(calls.switchTo.length, 0);
  assert.equal(calls.backup, 1);
});

test('登录页方式：切回原账号失败时如实说明，原本没有登录态则无需切回', async () => {
  const ctx = loadHostLoginSandbox();
  ctx.setLive(null);
  ctx.sandbox.switchAccountForProfile = async () => { throw new Error('该账号凭据已被服务端吊销 请重新登录该账号'); };
  const failed = await ctx.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录超时 请重新发起');
  assert.match(failed.error, /登录超时 请重新发起 原账号可在账号列表手动切回/);
  assert.ok(ctx.calls.logs.some((line) => /切回原账号失败/.test(line)));
  assert.equal((await ctx.sandbox.endHostLoginPageLogin('wd_2', PAGE_INFO({ fromUid: '' }), '登录已取消')).error, '登录已取消');
  assert.equal(ctx.calls.switchTo.length, 0);
});

function createPanelSandbox(startReply, pollReply) {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const end = injectSource.indexOf('// ===== 主题系统', start);
  assert.ok(start > 0 && end > start, '无感登录流程必须可定位');
  const calls = { api: [], closed: 0, refresh: 0, toasts: [] };
  const elements = {};
  const mask = {
    __wbsCancel: null,
    querySelector(selector) {
      if (!elements[selector]) elements[selector] = { textContent: '', innerHTML: '', addEventListener() {} };
      return elements[selector];
    },
  };
  const api = (url, options) => {
    calls.api.push({ url, body: options && options.body ? JSON.parse(options.body) : null });
    if (url === '/api/oauth/start') return Promise.resolve(startReply);
    if (url.startsWith('/api/oauth/poll')) return Promise.resolve(pollReply);
    return Promise.resolve({ ok: true });
  };
  const refresh = () => { calls.refresh += 100; };
  const sandbox = {
    api, CAPS: { clientName: 'WorkBuddy' }, WDD_STANDALONE: false, root: {}, refresh,
    closeLoginModal: (target) => { if (target.__wbsCancel) { const cancel = target.__wbsCancel; target.__wbsCancel = null; cancel(); } calls.closed += 1; },
    resolveAccountLabel: (account, fallback) => fallback,
    toast: (message) => calls.toasts.push(message),
    setBuildTimeout: (fn) => { if (fn === refresh) calls.refresh += 1; },
    // 轮询间隔 1.5 秒，测试里改成立即触发的宏任务。
    setTimeout: (fn) => setTimeout(fn, 0), clearTimeout, String, JSON, Promise, Error, encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return { sandbox, calls, mask, elements };
}

const HOST_REPLY = (extra) => Object.assign({ ok: true, loginId: 'wd_host', hostDriven: true, verificationUri: '' }, extra);

test('面板：客户端自己发起授权时不再打开授权链接，登录完成后不取消、不自动切号', async () => {
  const ctx = createPanelSandbox(HOST_REPLY(), { ok: true, done: true, result: { uid: 'uid-new', nickname: '新账号' } });
  ctx.sandbox.startSeamlessLogin(ctx.mask, { innerHTML: '' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const urls = ctx.calls.api.map((item) => item.url);
  assert.equal(urls.includes('/api/open-url'), false, '没有授权链接时不重复打开浏览器');
  assert.equal(urls.some((url) => url.startsWith('/api/oauth/poll?loginId=wd_host')), true);
  assert.equal(urls.includes('/api/oauth/cancel'), false, '登录完成后关闭弹窗不再取消');
  assert.equal(ctx.calls.closed, 1);
  assert.equal(ctx.calls.refresh, 1);
  assert.match(ctx.calls.toasts[0], /已加入账号列表/);
});

test('面板：客户端进入登录页时提示到客户端扫码，关闭弹窗后取消并刷新当前账号', async () => {
  const ctx = createPanelSandbox(HOST_REPLY({ loginId: 'wd_page', loginPage: true }), { ok: true, done: false });
  ctx.sandbox.startSeamlessLogin(ctx.mask, { innerHTML: '' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ctx.calls.api.some((item) => item.url === '/api/open-url'), false);
  assert.match(ctx.elements['#wbs-login-status'].textContent, /^客户端已重启到登录页 请在客户端扫码登录/);
  ctx.mask.__wbsCancel();
  assert.deepEqual(plain(ctx.calls.api.find((item) => item.url === '/api/oauth/cancel').body), { loginId: 'wd_page' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ctx.calls.refresh, 1, '切回原账号后刷新列表同步当前账号');

  const background = createPanelSandbox(HOST_REPLY(), { ok: true, done: false });
  background.sandbox.startSeamlessLogin(background.mask, { innerHTML: '' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(background.elements['#wbs-login-status'].textContent, /^已在系统浏览器打开授权页/);
  background.mask.__wbsCancel();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(background.calls.refresh, 0, '后台唤起方式取消后不多刷新');
});

test('面板：保留采集模式的授权链接，授权等待中关闭弹窗会取消客户端里的登录', async () => {
  const ctx = createPanelSandbox({ ok: true, loginId: 'wd_legacy', verificationUri: 'https://example.test/login' }, { ok: true, done: false });
  ctx.sandbox.startSeamlessLogin(ctx.mask, { innerHTML: '' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ctx.calls.api.some((item) => item.url === '/api/open-url' && item.body.url === 'https://example.test/login'), true);
  ctx.mask.__wbsCancel();
  assert.deepEqual(plain(ctx.calls.api.find((item) => item.url === '/api/oauth/cancel').body), { loginId: 'wd_legacy' });
});

test('面板：发起返回前关闭弹窗，收到发起结果后立即取消', async () => {
  const start = injectSource.indexOf('function startSeamlessLogin(mask, body) {');
  const body = injectSource.slice(start, injectSource.indexOf('// ===== 主题系统', start));
  assert.doesNotMatch(body, /\/api\/switch/);
  assert.match(body, /if \(cancelled\) \{ cancelLogin\(\); return; \}/);
  assert.match(body, /已加入账号列表[\s\S]{0,300}setBuildTimeout\(refresh/);
});

test('接口契约：四个产品统一走客户端自登，登录页方式只复用假退出', () => {
  const slice = (from, to) => {
    const start = daemonSource.indexOf(from);
    const end = daemonSource.indexOf(to, start);
    assert.ok(start > 0 && end > start, `无法定位代码块: ${from}`);
    return daemonSource.slice(start, end);
  };
  const startHandler = slice("if (req.method === 'POST' && p === '/api/oauth/start') {", "if (req.method === 'POST' && p === '/api/oauth/cancel') {");
  assert.match(startHandler, /PROFILE\.capabilities\.hostDrivenLogin[\s\S]{0,700}prepareHostDrivenLogin\(\)[\s\S]{0,1600}startHostLoginRestart\(loginId, info\)[\s\S]{0,300}return json\(res, 200/, '先返回登录请求 再由后台把客户端重启到登录页');
  assert.doesNotMatch(startHandler, /PROFILE\.kind === 'workbuddy' && !codeBuddyNative/, '产品差异只由能力项驱动');
  assert.match(startHandler, /mode: 'host'/);
  assert.match(startHandler, /loginPage: info\.loginPage/, '登录页方式随发起结果下发面板');
  assert.doesNotMatch(daemonSource, /hostLoginBridgeExpression|evaluateHostBridge/, '独立应用不再向宿主页面注入桥接脚本');
  const p = require('../../profiles'); assert.equal(p.CAPABILITY_MATRIX.differences.hostDrivenLogin, undefined, '宿主自登不再是产品差异'); assert.equal(p.CAPABILITY_MATRIX.shared.hostDrivenLogin, true);
  for (const id of Object.keys(p.PROFILES)) assert.equal(p.PROFILES[id].capabilities.hostDrivenLogin, true, id);
  const cancelHandler = slice("if (req.method === 'POST' && p === '/api/oauth/cancel') {", "if (req.method === 'GET' && p === '/api/oauth/poll') {");
  assert.match(cancelHandler, /info\.mode !== 'host'/);
  assert.doesNotMatch(cancelHandler, /cancelHostDrivenLogin\(\)/, '独立应用不再通过调试端口取消宿主登录');
  assert.match(cancelHandler, /if \(!info\.loginPage \|\| info\.restored\) return reply\(\);[\s\S]{0,200}endHostLoginPageLogin\(/, '登录页方式取消时切回原账号');

  // 登录页方式只复用假退出：不得出现任何向服务端申请授权、换票或吊销的调用。
  const enter = slice('async function enterHostLoginPage() {', '/** 登录页方式没有等到新登录就结束时切回原账号');
  assert.match(enter, /\/api\/logout/);
  assert.doesNotMatch(enter, /auth\/state|auth\/token|auth\/logout/);
  const poll = slice('async function oauthPollOnce(loginId) {', 'const HOST_LOGIN_STATE_KEY');
  assert.match(poll, /if \(info\.mode === 'host'\) return oauthPollHostDriven\(loginId, info\);/);
  assert.match(daemonSource, /function saveSeamlessAccount\(tokenData, accData\)/, '能力关闭时的采集入库兜底保留');
});

test('CodeDaddy 登录页方式：同步宿主会话后重启 轮询原生服务的新会话并入库', async () => {
  const ctx = loadHostLoginSandbox({ codebuddy: true }); ctx.state.native = OLD_SESSION();
  const started = await ctx.sandbox.startHostDrivenLogin();
  const info = LOGIN_INFO({ liveFile: started.liveFile, beforeKey: started.beforeKey, fromUid: started.fromUid });
  assert.deepEqual([started.loginPage, ctx.calls.sync, ctx.calls.backup, (await ctx.sandbox.oauthPollHostDriven('wd_1', info)).done], [true, 1, 1, false]);
  ctx.state.native = NEW_SESSION();
  const done = await ctx.sandbox.oauthPollHostDriven('wd_1', info);
  assert.equal(done.result.uid, 'bbbb2222-aaaa'); assert.deepEqual([done.done, ctx.calls.sync, ctx.calls.backup, ctx.calls.watermark > 0], [true, 2, 2, true]);
  assert.deepEqual(plain(ctx.calls.enqueue), ['bbbb2222-aaaa']);
});
test('CodeDaddy 登录页方式：取消前已登录成功按完成处理 未登录取消切回原账号', async () => {
  const done = loadHostLoginSandbox({ codebuddy: true }); done.state.native = NEW_SESSION();
  const ok = await done.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.equal(ok.result.uid, 'bbbb2222-aaaa'); assert.equal(done.calls.switchTo.length, 0, '不拿旧备份覆盖新会话');
  const back = loadHostLoginSandbox({ codebuddy: true });
  const result = await back.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.match(result.error, /登录已取消 已切回原账号/);
  assert.deepEqual(plain(back.calls.switchTo), ['aaaa1111-0000']);
});

test('登录页方式：取消时已有切号在进行不再切回原账号，避免覆盖刚切好的账号', async () => {
  const ctx = loadHostLoginSandbox();
  ctx.setLive(null);
  ctx.sandbox.assertAccountSwitchIdle = async () => { throw new Error('账号正在切换 请稍后重试'); };
  const result = await ctx.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.equal(result.error, '登录已取消');
  assert.equal(ctx.calls.switchTo.length, 0);
  assert.ok(ctx.calls.logs.some((line) => /已有切号在进行/.test(line)));
});

test('登录页方式：等待切号锁期间出现新会话时按登录完成处理并释放锁', async () => {
  const ctx = loadHostLoginSandbox();
  ctx.setLive(null);
  let released = 0;
  ctx.sandbox.assertAccountSwitchIdle = async () => {
    ctx.setLive(NEW_SESSION());
    return () => { released += 1; };
  };
  const result = await ctx.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.equal(result.result.uid, 'bbbb2222-aaaa');
  assert.equal(ctx.calls.switchTo.length, 0, '不拿旧备份覆盖刚登录的新会话');
  assert.equal(ctx.calls.backup, 1);
  assert.equal(released, 1, '切号锁必须释放');
});

test('登录页方式：会话同步占锁时仍切回原账号，客户端不停在登录页', async () => {
  const ctx = loadHostLoginSandbox();
  ctx.setLive(null);
  ctx.sandbox.assertAccountSwitchIdle = async () => { throw new Error('会话同步尚未完成 请稍后切换账号'); };
  const result = await ctx.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.match(result.error, /登录已取消 已切回原账号/);
  assert.deepEqual(plain(ctx.calls.switchTo), ['aaaa1111-0000']);
});

test('登录页方式：切回原账号完成后释放切号锁', async () => {
  const ctx = loadHostLoginSandbox();
  ctx.setLive(null);
  let released = 0;
  ctx.sandbox.assertAccountSwitchIdle = async () => () => { released += 1; };
  const result = await ctx.sandbox.endHostLoginPageLogin('wd_1', PAGE_INFO(), '登录已取消');
  assert.match(result.error, /已切回原账号/);
  assert.equal(released, 1);
});

test('独立应用切号：宿主自己应用登录文件变更，不再退出重启宿主', () => {
  const start = daemonSource.indexOf('} else if (!cdp.connected && STANDALONE_WINDOW) {');
  assert.ok(start > 0, '独立应用切号分支必须可定位');
  const end = daemonSource.indexOf('} else {', start);
  assert.ok(end > start);
  const branch = daemonSource.slice(start, end);
  assert.doesNotMatch(branch, /quitWorkBuddy|relaunchWorkBuddy|taskkill/, '切号不得退出或重启宿主');
  assert.match(branch, /独立应用登录文件已切换 宿主自动应用新账号/, '记录宿主自动应用新账号');
  // 不重启也要保留兜底 pageReady 派发与收尾释放切号锁，否则后续切号一直报「账号正在切换」。
  const after = daemonSource.slice(end, end + 2200);
  assert.match(after, /dispatchAutomationEvent\('pageReady'/);
  assert.match(after, /finally \{[\s\S]{0,220}releaseAccountSwitch\(\)/);
  assert.match(daemonSource, /setTimeout\(deferredReload, 250\)/);
});
