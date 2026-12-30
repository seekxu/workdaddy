'use strict';
// 账号刷新链行为锁：本产品登录位持有者、不倒退同步、换发锁与静默期、同链副本仲裁、切号失败回滚与无感登录清缓存。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const { accountIdentity } = require('../../account-identity.js');
const { normalizeTimestamp } = require('../../token-refresh.js');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

const UID = '31adf5b6-ac53-4d51-a406-53fe8dda5eb7';
const OTHER = '52a9d6c7-be64-4e62-b517-64ff9eeb6fc8';
const NOW = 1_800_000_000_000;
const DAY = 24 * 3600 * 1000;

function profileTable(root) {
  const mk = (id, region, appName, kind, apiHost, hosts, binaryNames) => ({ id, region, appName, kind, apiHost, hostAuthHosts: hosts, authFile: path.join(root, id, 'native-current.info'), binaryNames });
  return {
    'workbuddy-cn': Object.assign(mk('workbuddy-cn', 'cn', 'WorkDaddy', 'workbuddy', 'https://www.codebuddy.cn', ['www.workbuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com'], ['WorkBuddy.exe', 'WorkBuddy-app.exe']), { authApiHost: 'https://www.workbuddy.cn', tokenRefreshApiHost: 'https://www.workbuddy.cn' }),
    'codebuddy-cn': mk('codebuddy-cn', 'cn', 'CodeDaddy CN', 'codebuddy', 'https://www.codebuddy.cn', ['www.workbuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com'], ['CodeBuddy CN.exe', 'CodeBuddy.exe']),
    'workbuddy-ai': mk('workbuddy-ai', 'intl', 'WorkDaddy AI', 'workbuddy', 'https://www.workbuddy.ai', ['www.workbuddy.ai', 'www.codebuddy.ai'], ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']),
    'codebuddy-intl': mk('codebuddy-intl', 'intl', 'CodeDaddy', 'codebuddy', 'https://www.codebuddy.ai', ['www.workbuddy.ai', 'www.codebuddy.ai'], ['CodeBuddy.exe']),
  };
}
function block(name) {
  const start = daemonSource.indexOf(`/* [${name}] begin`), end = daemonSource.indexOf(`/* [${name}] end */`);
  assert.ok(start > 0 && end > start, name + ' 代码块不可定位');
  return daemonSource.slice(start, end);
}
function fnSource(name) {
  const start = daemonSource.indexOf('function ' + name);
  assert.ok(start >= 0, name + ' 未找到');
  const ends = [daemonSource.indexOf('\nfunction ', start + 10), daemonSource.indexOf('\nasync function ', start + 10)].filter((i) => i > start).sort((a, b) => a - b);
  return daemonSource.slice(start, ends.length ? ends[0] : daemonSource.length);
}
function session(uid, o = {}) {
  return { account: { uid, nickname: o.nickname || '账号', uin: '330144645288', type: 'personal' }, auth: Object.assign({ accessToken: 'access-' + (o.tag || 'live'), refreshToken: 'refresh-' + (o.tag || 'live'), domain: o.domain || 'www.codebuddy.cn', lastRefreshTime: o.lastRefreshTime === undefined ? NOW : o.lastRefreshTime, expiresAt: o.expiresAt === undefined ? NOW + 28 * DAY : o.expiresAt, refreshExpiresAt: o.refreshExpiresAt === undefined ? NOW + 60 * DAY : o.refreshExpiresAt }, o.sessionState ? { sessionState: o.sessionState } : {}) };
}
function writeSession(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); }
function tmpRoot(t, prefix) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function createSandbox(root, options = {}) {
  const profiles = profileTable(root), id = options.profileId || 'workbuddy-cn', logs = [], state = { accounts: {} };
  const sandboxProcess = Object.create(process);
  sandboxProcess.env = Object.assign({}, options.env || {});
  if (options.platform) Object.defineProperty(sandboxProcess, 'platform', { value: options.platform, configurable: true });
  const sandbox = {
    fs, path, JSON, String, Number, Object, Array, Date, Promise, Math, process: sandboxProcess, plat: options.plat, sharedDataDir: () => root,
    PROFILE: profiles[id], PROFILES: profiles, getProfile: (pid) => profiles[pid], accountIdentity, normalizeTokenTimestamp: normalizeTimestamp,
    wdCompatContainsEncryptedFields: () => false, wdCompatDecryptAuthJson: (v) => v,
    accountBackupFile: (uid) => path.join(root, id, 'accounts', uid + '.info'), backupAuthRuntimeCache: new Map(),
    rememberTokenRefreshSuccess: (uid, file, auth) => { state.accounts[uid] = { signature: 'sig:' + fs.statSync(file).size, lastRefreshTime: auth.lastRefreshTime }; },
    clearTokenRejected: (uid) => { if (state.accounts[uid]) delete state.accounts[uid].authRejected; },
    persistedAccountRejection: (uid) => (state.accounts[uid] && state.accounts[uid].authRejected ? state.accounts[uid] : null),
    accountBackupSignature: (file) => { try { return 'sig:' + fs.statSync(file).size; } catch (_) { return ''; } },
    readCodeBuddyOfficialSharedAuth: options.readCodeBuddyOfficialSharedAuth, redactDiagnosticText: (v) => String(v || ''), log: (line) => logs.push(line),
  };
  if (typeof options.spawnSync === 'function') sandbox.spawnSync = options.spawnSync;
  vm.runInNewContext(block('account-live-chain'), sandbox);
  return { sandbox, logs, state, profiles };
}
const cliAuthDir = (root) => path.join(root, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
const cliAuthFile = (root) => path.join(cliAuthDir(root), 'Tencent-Cloud.coding-copilot.info');
const cliProcessOpts = (active, root) => ({ platform: 'darwin', plat: { extensionAuth: cliAuthDir(root), home: root }, spawnSync: (cmd) => {
  if (cmd !== 'ps') return { status: 1, stdout: '' };
  const lines = ['/opt/CodeBuddy CN/codebuddy --type=renderer', 'node /home/user/WorkDaddy/scripts/daemon.js'];
  if (active) lines.push('/usr/local/bin/codebuddy chat');
  return { status: 0, stdout: lines.join('\n') + '\n' };
} });
function cliSession(uid, o = {}) {
  const base = session(uid, o), meta = Object.assign({}, base.account);
  return Object.assign(base, { id: 'Tencent-Cloud.genie-ide-cn', converted: true, token: base.auth.accessToken, accessToken: base.auth.accessToken, refreshToken: base.auth.refreshToken, expiresAt: base.auth.expiresAt, domain: base.auth.domain, accounts: [meta], allAccounts: [meta] });
}

test('本产品登录位算持有者，其它产品不算；同步只用登录态覆盖且不倒退', (t) => {
  const root = tmpRoot(t, 'wbs-live-holder-');
  writeSession(path.join(root, 'codebuddy-cn', 'native-current.info'), session(UID, { tag: 'peer', lastRefreshTime: NOW + 5000 }));
  assert.equal(createSandbox(root).sandbox.liveAccountHolder(UID), null, '其它产品登录文件不算持有者');
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { tag: 'live', lastRefreshTime: NOW + 9000 }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'old', lastRefreshTime: NOW }));
  const { sandbox } = createSandbox(root), holder = sandbox.liveAccountHolder(UID);
  assert.ok(holder); assert.equal(holder.profileId, 'workbuddy-cn');
  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), true, '本产品备份更旧时必须用登录态覆盖');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), 'utf8')).auth.refreshToken, 'refresh-live');
  assert.equal(sandbox.adoptLiveAccountSession(UID, holder), false, '一致时不再重复写盘');
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { tag: 'stale', lastRefreshTime: NOW }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'fresh', lastRefreshTime: NOW + 60_000 }));
  const fresh = createSandbox(root).sandbox;
  assert.equal(fresh.adoptLiveAccountSession(UID, fresh.liveAccountHolder(UID)), false, '更旧的登录态不能覆盖刚换发的备份');
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(OTHER, { tag: 'other' }));
  assert.equal(createSandbox(root).sandbox.liveAccountHolder(UID), null, '只认同账号的登录态');
});

test('accessToken 过期但 refreshToken 未过期仍算持有者；签发域匹配与扩展共享登录位隔离', (t) => {
  const root = tmpRoot(t, 'wbs-live-domain-');
  const sb = createSandbox(root).sandbox;
  for (const domain of ['www.workbuddy.cn', 'www.codebuddy.cn', 'workbuddy.cn', 'https://api.workbuddy.cn']) assert.equal(sb.sessionDomainMatchesProfile({ auth: { domain } }), true, domain);
  for (const domain of ['www.workbuddy.ai', 'evilworkbuddy.cn']) assert.equal(sb.sessionDomainMatchesProfile({ auth: { domain } }), false, domain);
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { expiresAt: Date.now() - 1000 }));
  assert.ok(createSandbox(root).sandbox.liveAccountHolder(UID), 'accessToken 过期但 refreshToken 未过期仍持有');
  writeSession(path.join(root, 'workbuddy-cn', 'native-current.info'), session(UID, { expiresAt: Date.now() - 2000, refreshExpiresAt: Date.now() - 1000 }));
  assert.equal(createSandbox(root).sandbox.liveAccountHolder(UID), null, 'refreshToken 也过期才不阻止备份续期');
  const sharedText = JSON.stringify(session(UID, { tag: 'shared', lastRefreshTime: NOW + 9000 }), null, 2);
  const sharedFile = path.join(root, 'Tencent-Cloud.genie-ide-cn@codebuddycn.info'); fs.writeFileSync(sharedFile, sharedText);
  const readShared = () => ({ session: JSON.parse(sharedText), file: sharedFile, content: sharedText });
  assert.equal(createSandbox(root, { readCodeBuddyOfficialSharedAuth: readShared }).sandbox.liveAccountHolder(UID), null, 'WorkDaddy 不读取扩展共享登录文件');
  const cd = createSandbox(root, { profileId: 'codebuddy-cn', readCodeBuddyOfficialSharedAuth: readShared }).sandbox, sharedHolder = cd.liveAccountHolder(UID);
  assert.ok(sharedHolder); assert.equal(sharedHolder.profileId, 'codebuddy-cn'); assert.equal(sharedHolder.content, sharedText);
  assert.equal(cd.adoptLiveAccountSession(UID, sharedHolder), true); assert.equal(fs.readFileSync(path.join(root, 'codebuddy-cn', 'accounts', UID + '.info'), 'utf8'), sharedText, '共享文件按原文复制进备份');
});

test('官方 CLI 登录文件只对 CodeDaddy 算持有者，且受进程与签发域约束', (t) => {
  const root = tmpRoot(t, 'wbs-live-cli-holder-'), file = cliAuthFile(root);
  writeSession(file, cliSession(UID, { tag: 'cli', lastRefreshTime: NOW + 2000 }));
  assert.equal(createSandbox(root, { plat: { extensionAuth: cliAuthDir(root) }, env: { CODEBUDDY_AUTH_FILE_PATH: file }, platform: 'darwin' }).sandbox.liveAccountHolder(UID), null, 'WorkDaddy 不读取官方 CLI 登录文件');
  const cd = createSandbox(root, Object.assign(cliProcessOpts(true, root), { profileId: 'codebuddy-cn' })).sandbox, holder = cd.liveAccountHolder(UID);
  assert.ok(holder); assert.equal(holder.profileId, 'codebuddy-cli');
  const intl = cliSession(UID, { tag: 'intl', lastRefreshTime: NOW + 3000, domain: 'www.codebuddy.ai' }); writeSession(file, intl);
  assert.equal(createSandbox(root, Object.assign(cliProcessOpts(true, root), { profileId: 'codebuddy-cn' })).sandbox.liveAccountHolder(UID), null, '签发域不同的 CLI 文件不算同链');
  writeSession(file, cliSession(UID, { tag: 'leftover', lastRefreshTime: NOW }));
  assert.equal(createSandbox(root, Object.assign(cliProcessOpts(false, root), { profileId: 'codebuddy-cn' })).sandbox.liveAccountHolder(UID), null, 'CLI 进程不在时残留登录文件不算持有者');
});

test('换发锁同账号互斥且过期可接管，120 秒静默期内不换发', (t) => {
  const root = tmpRoot(t, 'wbs-live-lock-'), { sandbox } = createSandbox(root);
  const first = sandbox.acquireAccountChainLock(UID); assert.ok(first); assert.equal(sandbox.acquireAccountChainLock(UID), '', '并发换发被锁拦下');
  sandbox.releaseAccountChainLock(first); const again = sandbox.acquireAccountChainLock(UID); assert.ok(again); sandbox.releaseAccountChainLock(again);
  const stuck = sandbox.acquireAccountChainLock(UID), old = new Date(Date.now() - 60_000); fs.utimesSync(stuck, old, old); assert.equal(sandbox.acquireAccountChainLock(UID), stuck, '过期锁必须接管'); sandbox.releaseAccountChainLock(stuck);
  const auth = session(UID).auth;
  assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW + 1000), true); assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW + 119_000), true, '静默期内一律跳过');
  assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW + 120_000), false, '满 120 秒后允许刷新'); assert.equal(sandbox.refreshWithinGracePeriod({}, NOW + 1000), false); assert.equal(sandbox.refreshWithinGracePeriod(auth, NOW - 1000), false);
  assert.equal(sandbox.accountCredentialAccepted({ live: true, adopted: true, rejected: false }), true); assert.equal(sandbox.accountCredentialAccepted({ live: true, rejected: true }), false);
  assert.equal(sandbox.accountCredentialAccepted({ refreshed: true, persisted: true }), true); assert.equal(sandbox.accountCredentialAccepted({ refreshed: true, persisted: false }), false); assert.equal(sandbox.accountCredentialAccepted(null), false);
});

test('同链仲裁：不同链互不干扰，同链只留一个换发者，宿主登录位优先且本产品宿主自持', (t) => {
  const root = tmpRoot(t, 'wbs-chain-owner-'), ownFile = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), peerPool = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info'), ownLive = path.join(root, 'workbuddy-cn', 'native-current.info'), peerLive = path.join(root, 'codebuddy-cn', 'native-current.info');
  const ownIndependent = session(UID, { tag: 'wb', sessionState: 'st-wb', lastRefreshTime: NOW });
  writeSession(ownFile, ownIndependent); writeSession(peerPool, session(UID, { tag: 'cd', sessionState: 'st-cd', lastRefreshTime: NOW + 60_000 }));
  assert.equal(createSandbox(root).sandbox.foreignChainOwner(ownIndependent, UID), null, '同账号不同链不算遗留副本');
  const legacyOwn = session(UID, { tag: 'legacy-wb', sessionState: 'st-shared', lastRefreshTime: NOW });
  writeSession(ownFile, legacyOwn); writeSession(peerPool, session(UID, { tag: 'legacy-cd', sessionState: 'st-shared', lastRefreshTime: NOW + 5000 }));
  const loser = createSandbox(root).sandbox.foreignChainOwner(legacyOwn, UID); assert.ok(loser); assert.equal(loser.profileId, 'codebuddy-cn');
  writeSession(peerLive, session(UID, { tag: 'legacy-cd', sessionState: 'st-shared', lastRefreshTime: NOW + 5000 }));
  const freshOwn = session(UID, { tag: 'legacy-wb', sessionState: 'st-shared', lastRefreshTime: NOW + 60_000 }); writeSession(ownFile, freshOwn);
  const liveLoser = createSandbox(root).sandbox.foreignChainOwner(freshOwn, UID); assert.ok(liveLoser); assert.equal(liveLoser.live, true, '对方宿主登录位在用的同链副本优先');
  writeSession(peerLive, session(UID, { tag: 'other', sessionState: 'st-other', lastRefreshTime: NOW }));
  const ownLiveSession = session(UID, { tag: 'legacy-wb', sessionState: 'st-shared', lastRefreshTime: NOW + 100 });
  writeSession(ownLive, ownLiveSession); writeSession(ownFile, ownLiveSession); writeSession(peerPool, session(UID, { tag: 'legacy-cd', sessionState: 'st-shared', lastRefreshTime: NOW + 9000 }));
  assert.equal(createSandbox(root).sandbox.foreignChainOwner(ownLiveSession, UID), null, '本产品宿主在用的链由本产品持有');
});

test('同链仲裁：时间戳一致按产品顺序，CLI/共享登录位计入持有者且跨区域隔离', (t) => {
  const root = tmpRoot(t, 'wbs-chain-cli-'), shared = 'st-tie', wbFile = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), cdFile = path.join(root, 'codebuddy-cn', 'accounts', UID + '.info');
  writeSession(wbFile, session(UID, { tag: 'wb', sessionState: shared, lastRefreshTime: NOW })); writeSession(cdFile, session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW }));
  assert.equal(createSandbox(root, { profileId: 'workbuddy-cn' }).sandbox.foreignChainOwner(session(UID, { tag: 'wb', sessionState: shared, lastRefreshTime: NOW }), UID), null, '一致时 WorkDaddy 胜出');
  const tieLoser = createSandbox(root, { profileId: 'codebuddy-cn' }).sandbox.foreignChainOwner(session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW }), UID);
  assert.ok(tieLoser); assert.equal(tieLoser.profileId, 'workbuddy-cn', 'CodeDaddy 侧让出');
  const cliFile = path.join(root, 'codebuddy-cli', 'Tencent-Cloud.coding-copilot.info');
  writeSession(wbFile, session(UID, { tag: 'wb-legacy', sessionState: shared, lastRefreshTime: NOW + 5000 })); writeSession(cdFile, session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW })); writeSession(cliFile, session(UID, { tag: 'cli', sessionState: shared, lastRefreshTime: NOW + 1000 }));
  const cdOwn = session(UID, { tag: 'cd', sessionState: shared, lastRefreshTime: NOW });
  assert.equal(createSandbox(root, { profileId: 'codebuddy-cn', env: { CODEBUDDY_AUTH_FILE_PATH: cliFile } }).sandbox.foreignChainOwner(cdOwn, UID), null, 'CodeDaddy 自己 CLI 登录位在用的链由 CodeDaddy 持有');
  const sharedSession = session(UID, { tag: 'shared', sessionState: shared, lastRefreshTime: NOW + 1000 }), sharedFile = path.join(root, 'shared', 'Tencent-Cloud.genie-ide-cn@codebuddycn.info'); writeSession(sharedFile, sharedSession);
  assert.equal(createSandbox(root, { profileId: 'codebuddy-cn', readCodeBuddyOfficialSharedAuth: () => ({ session: sharedSession, file: sharedFile, content: JSON.stringify(sharedSession) }) }).sandbox.foreignChainOwner(cdOwn, UID), null, 'CodeDaddy 自己共享登录位在用的链由 CodeDaddy 持有');
  const wbOwn = session(UID, { tag: 'wb', sessionState: 'st-peer-cli', lastRefreshTime: NOW + 60_000 }); writeSession(wbFile, wbOwn); writeSession(cdFile, session(UID, { tag: 'cd', sessionState: 'st-peer-cli', lastRefreshTime: NOW }));
  const peerCli = path.join(root, 'codebuddy-cli', 'peer.info'); writeSession(peerCli, session(UID, { tag: 'cli', sessionState: 'st-peer-cli', lastRefreshTime: NOW + 100 }));
  const cliOwner = createSandbox(root, { profileId: 'workbuddy-cn', env: { CODEBUDDY_AUTH_FILE_PATH: peerCli } }).sandbox.foreignChainOwner(wbOwn, UID);
  assert.ok(cliOwner); assert.equal(cliOwner.profileId, 'codebuddy-cn'); assert.equal(cliOwner.live, true);
  const intlCli = path.join(root, 'codebuddy-cli', 'intl.info'); writeSession(intlCli, session(UID, { tag: 'cli-intl', sessionState: 'st-peer-cli', domain: 'www.codebuddy.ai', lastRefreshTime: NOW + 5000 }));
  assert.equal(createSandbox(root, { profileId: 'workbuddy-cn', env: { CODEBUDDY_AUTH_FILE_PATH: intlCli } }).sandbox.foreignChainOwner(wbOwn, UID), null, '国际版 CLI 登录文件不算国内持有者');
});

test('国际版同链仲裁只在本区域比较，优先级覆盖四个产品', (t) => {
  const root = tmpRoot(t, 'wbs-chain-intl-'), shared = 'st-intl', aiOwn = session(UID, { tag: 'ai', sessionState: shared, domain: 'www.workbuddy.ai', lastRefreshTime: NOW });
  writeSession(path.join(root, 'workbuddy-ai', 'accounts', UID + '.info'), aiOwn);
  writeSession(path.join(root, 'codebuddy-intl', 'accounts', UID + '.info'), session(UID, { tag: 'cd-intl', sessionState: shared, domain: 'www.codebuddy.ai', lastRefreshTime: NOW + 5000 }));
  writeSession(path.join(root, 'workbuddy-cn', 'accounts', UID + '.info'), session(UID, { tag: 'wb-cn', sessionState: shared, lastRefreshTime: NOW + 90_000 }));
  const loser = createSandbox(root, { profileId: 'workbuddy-ai' }).sandbox.foreignChainOwner(aiOwn, UID);
  assert.ok(loser); assert.equal(loser.profileId, 'codebuddy-intl', '国际版同链更新的 CodeDaddy 胜出，国内产品不参与');
  assert.equal(createSandbox(root, { profileId: 'codebuddy-intl' }).sandbox.foreignChainOwner(session(UID, { tag: 'cd-intl', sessionState: shared, domain: 'www.codebuddy.ai', lastRefreshTime: NOW + 5000 }), UID), null, 'CodeDaddy 国际版更新时由它持有');
  assert.equal(createSandbox(root, { profileId: 'workbuddy-ai' }).sandbox.foreignChainOwner(session(UID, { tag: 'ai2', sessionState: 'st-intl-2', domain: 'www.workbuddy.ai', lastRefreshTime: NOW }), UID), null, '国际版同账号不同链不算遗留副本');
  const { PROFILES } = require('../../profiles.js');
  const list = JSON.parse(daemonSource.match(/const CHAIN_OWNER_PRIORITY = (\[[^\]]+\]);/)[1].replace(/'/g, '"'));
  assert.deepEqual(list.slice().sort(), Object.keys(PROFILES).sort(), '仲裁优先级覆盖四个产品');
});

test('CodeDaddy 切号对齐官方 CLI 登录文件：账号与扁平副本一致、不倒退，其它产品不碰', (t) => {
  const root = tmpRoot(t, 'wbs-live-cli-sync-'), plat = { extensionAuth: cliAuthDir(root) }, file = cliAuthFile(root);
  const old = cliSession(OTHER, { tag: 'old', lastRefreshTime: NOW }); old.auth.expiresAt = NOW + 5 * DAY; writeSession(file, old); fs.writeFileSync(file + '.logged-out', '');
  const ctx = createSandbox(root, { plat, profileId: 'codebuddy-cn' }), target = session(UID, { tag: 'switched', lastRefreshTime: NOW + 5000 });
  assert.equal(ctx.sandbox.reconcileCodeBuddyCliAuth(target, { force: true }).synced, true, '切号后强制把 CLI 登录文件切到同一账号');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.account.uid, UID); assert.equal(after.auth.refreshToken, 'refresh-switched'); assert.equal(after.refreshToken, 'refresh-switched', '顶层扁平 refreshToken 对齐'); assert.equal(after.token, 'access-switched'); assert.equal(after.accessToken, 'access-switched'); assert.equal(after.id, 'Tencent-Cloud.genie-ide-cn'); assert.equal(after.converted, true);
  assert.deepEqual(after.accounts.map((a) => a.uid), [UID]); assert.deepEqual(after.allAccounts.map((a) => a.uid), [UID]); assert.equal(fs.existsSync(file + '.logged-out'), false, '写入新账号后清掉 CLI 登出标记');
  const again = ctx.sandbox.reconcileCodeBuddyCliAuth(target); assert.equal(again.synced, false); assert.equal(again.reason, 'already-synced');
  writeSession(file, cliSession(UID, { tag: 'cli-newer', lastRefreshTime: NOW + 20_000 }));
  const older = session(UID, { tag: 'cd-older', lastRefreshTime: NOW + 6000 });
  assert.equal(ctx.sandbox.reconcileCodeBuddyCliAuth(older).synced, false, 'CLI 凭据更新时不被旧会话覆盖'); assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-cli-newer');
  assert.equal(ctx.sandbox.adoptCodeBuddyCliSession(older).auth.refreshToken, 'refresh-cli-newer', '同账号 CLI 更新时采用 CLI 凭据');
  const wctx = createSandbox(root, { plat });
  assert.equal(wctx.sandbox.reconcileCodeBuddyCliAuth(older).synced, false, 'WorkDaddy 不读取也不改写官方 CLI 登录文件'); assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auth.refreshToken, 'refresh-cli-newer');
});

test('官方 CLI 主动退出标记：不算持有者、自动同步不登回，显式切号才清除', (t) => {
  const root = tmpRoot(t, 'wbs-cli-logout-'), file = cliAuthFile(root);
  writeSession(file, cliSession(UID, { tag: 'cli', lastRefreshTime: NOW + 2000 }));
  const ctx = createSandbox(root, Object.assign({}, cliProcessOpts(true, root), { profileId: 'codebuddy-cn' }));
  assert.ok(ctx.sandbox.liveAccountHolder(UID), '正常 CLI 登录文件算持有者');
  const marker = new Date(Date.now() + 2000);
  fs.writeFileSync(file + '.logged-out', marker.toISOString());
  fs.utimesSync(file + '.logged-out', marker, marker);
  assert.equal(ctx.sandbox.liveAccountHolder(UID), null, 'CLI 主动退出后不算持有者');
  assert.equal(ctx.sandbox.readCodeBuddyCliAuthSession(), null);
  const target = session(UID, { tag: 'switch', lastRefreshTime: NOW + 9000 });
  const auto = ctx.sandbox.writeCodeBuddyCliAuthSession(target, { file });
  assert.equal(auto.synced, false);
  assert.equal(auto.reason, 'logged-out', '自动镜像不得把主动退出的 CLI 重新登回');
  assert.equal(fs.existsSync(file + '.logged-out'), true);
  assert.equal(ctx.sandbox.reconcileCodeBuddyCliAuth(target, { clearLogoutMarker: true }).synced, true, '显式切号才清除退出标记');
  assert.equal(fs.existsSync(file + '.logged-out'), false);
});

test('切换前停止当前账号对话：独立应用无可注入窗口直接放行', async () => {
  const blockSource = block('codebuddy-switch-guard');
  const sandbox = { PROFILE: { kind: 'codebuddy' }, log: () => {} };
  vm.runInNewContext(blockSource, sandbox);
  const skipped = await sandbox.stopActiveCodeBuddyConversations('account-switch');
  assert.deepEqual({ ...skipped }, { stopped: true, pages: 0, clicked: 0 });
  assert.ok(!/activeIdePages|ideSend|codeBuddyStopGenerationExpression/.test(blockSource), '独立应用不再注入 IDE 页面停止生成');
});

test('切号失败后按宿主持有态对齐 CLI，读不到宿主则恢复切换前快照', async (t) => {
  const blockSource = block('codebuddy-switch-guard'), root = tmpRoot(t, 'wbs-switch-reconcile-'), snapshotFile = path.join(root, 'cli.info'); fs.writeFileSync(snapshotFile, 'before');
  const snapshot = { file: snapshotFile, exists: true, text: 'before' }, target = session(UID, { tag: 'target' });
  const make = (live, writes) => { const sandbox = { fs, path, process, accountIdentity, sessionDomainMatchesProfile: () => true, sameSessionCredential: (a, b) => JSON.stringify(a) === JSON.stringify(b), codeBuddyNative: live === null ? null : { read: async () => live }, writeCodeBuddyCliAuthSession: (s, opts) => { writes.push({ uid: s.account.uid, opts }); return { synced: true }; }, log() {} }; vm.runInNewContext(blockSource, sandbox); return sandbox; };
  let writes = [];
  let sb = make(session(UID, { tag: 'target' }), writes);
  assert.deepEqual({ ...(await sb.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, target)) }, { aligned: true, uid: UID, action: 'keep-target' }); assert.equal(writes.length, 1); assert.equal(writes[0].uid, UID); assert.equal(writes[0].opts.force, true);
  writes = []; sb = make(session(UID, { tag: 'target' }), writes); sb.writeCodeBuddyCliAuthSession = () => ({ synced: false });
  assert.deepEqual({ ...(await sb.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, target)) }, { aligned: false, uid: UID, action: 'restore-cli' }); assert.equal(fs.readFileSync(snapshotFile, 'utf8'), 'before', '对齐失败时恢复 CLI 快照');
  writes = []; const hostOther = session(OTHER, { tag: 'host' }); sb = make(hostOther, writes);
  assert.deepEqual({ ...(await sb.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, target)) }, { aligned: true, uid: OTHER, action: 'follow-host' }); assert.equal(writes[0].uid, OTHER);
  writes = []; sb = make(null, writes); assert.deepEqual({ ...(await sb.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, target)) }, { aligned: false, uid: '', action: 'restore-cli' }); assert.equal(writes.length, 0);
  fs.writeFileSync(snapshotFile, 'changed'); writes = []; sb = make(session(UID, { tag: 'target' }), writes); sb.writeCodeBuddyCliAuthSession = () => ({ synced: false });
  assert.equal((await sb.reconcileCodeBuddyCliAfterFailedSwitch(snapshot, target)).action, 'restore-cli'); assert.equal(fs.readFileSync(snapshotFile, 'utf8'), 'before', '宿主在目标账号但复核失败时也只恢复快照');
});

test('关键接线：无感登录清缓存、刷新前判定持有者与静默期、切号先停对话再成对切', () => {
  const save = fnSource('saveSeamlessAccount');
  for (const re of [/backupAuthRuntimeCache\.delete\(uid\)/, /rememberTokenRefreshSuccess\(uid, dest, session\.auth\)/, /clearTokenRejected\(uid\)/]) assert.match(save, re, '无感登录必须清掉旧链运行期缓存与拒绝状态');
  const poll = fnSource('oauthPollOnce'); assert.ok(poll.indexOf('if (info.polling) return { done: false };') < poll.indexOf('info.polling = true'), '轮询重入必须先拦截');
  const refresh = fnSource('performAccountTokenRefresh');
  const ordered = (start, end, msg) => { const a = refresh.indexOf(start), b = refresh.indexOf(end); assert.ok(a > 0 && b > a, msg); };
  ordered('liveAccountHolder(uid)', 'adoptLiveAccountSession(uid, holder)', '先看持有者再同步');
  ordered('liveAccountHolder(uid)', 'if (typeof adoptNewerPeerSessionIntoBackup === \'function\')', '持有者判定先于采用同链新凭据');
  ordered('const rejection = persistedAccountRejection(uid, sourceSignature)', 'shouldRefreshAccessToken(auth, now', '已拒绝凭据不得再换发');
  ordered('foreignChainOwner(root, uid)', 'refreshWithinGracePeriod(auth, now)', '同链仲裁先于静默期');
  ordered('acquireAccountChainLock(uid)', 'refreshAuthToken(auth', '拿锁之后再发换发请求');
  const sw = fnSource('switchAccountForProfile');
  const seq = ["stopActiveCodeBuddyConversations('account-switch')", 'const pairedCliSnapshot', 'reconcileCodeBuddyCliAfterFailedSwitch'];
  const positions = seq.map((marker) => sw.indexOf(marker));
  assert.ok(positions.every((p) => p > 0), '切号事务关键步骤必须存在'); assert.deepEqual(positions.slice().sort((a, b) => a - b), positions, '先停对话，再快照成对切，失败按宿主态对齐 CLI');
});

test('吊销备份遇到宿主新链：不同凭据无条件接回，同一死链刷时间戳不能洗白', (t) => {
  const root = tmpRoot(t, 'wbs-adopt-revoked-');
  const liveFile = path.join(root, 'workbuddy-cn', 'native-current.info');
  const backupFile = path.join(root, 'workbuddy-cn', 'accounts', UID + '.info');
  writeSession(backupFile, session(UID, { tag: 'dead', lastRefreshTime: NOW + 99_999 }));
  writeSession(liveFile, session(UID, { tag: 'new-login', lastRefreshTime: NOW }));
  const ctx = createSandbox(root);
  ctx.state.accounts[UID] = { authRejected: true, rejectedAt: Date.now() };
  const holder = ctx.sandbox.liveAccountHolder(UID);
  assert.ok(holder);
  assert.equal(ctx.sandbox.adoptLiveAccountSession(UID, holder), true, '不同新链即使时间戳更旧也必须接回');
  assert.equal(JSON.parse(fs.readFileSync(backupFile, 'utf8')).auth.refreshToken, 'refresh-new-login');
  assert.equal(ctx.state.accounts[UID].authRejected, undefined, '新链接回后旧拒绝必须解除');

  const sameRoot = tmpRoot(t, 'wbs-adopt-same-dead-');
  const sameLive = path.join(sameRoot, 'workbuddy-cn', 'native-current.info');
  const sameBackup = path.join(sameRoot, 'workbuddy-cn', 'accounts', UID + '.info');
  writeSession(sameBackup, session(UID, { tag: 'dead', lastRefreshTime: NOW }));
  writeSession(sameLive, session(UID, { tag: 'dead', lastRefreshTime: NOW + 5000 }));
  const dead = createSandbox(sameRoot);
  dead.state.accounts[UID] = { authRejected: true, rejectedAt: Date.now(), credentialKey: 'old-key' };
  assert.equal(dead.sandbox.adoptLiveAccountSession(UID, dead.sandbox.liveAccountHolder(UID)), false, '同一条已吊销凭据只改时间戳不得采用');
});
