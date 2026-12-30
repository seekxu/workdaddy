'use strict';

// 备份新鲜度：保活刷新写入的新凭据不能被旧原生登录文件覆盖；
// 原生会话短暂读空或宿主退出时删除/报错会丢登录态，必须静默保留。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const scriptsDir = path.join(__dirname, '..', '..');
const libPath = path.join(scriptsDir, 'lib.js');

function readSource(...segments) {
  return fs.readFileSync(path.join(scriptsDir, ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

const daemonSource = readSource('daemon.js');

function extract(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return source.slice(start, end);
}

test('备份新鲜度保护：旧登录文件不得覆盖保活刚刷新的新凭据', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-backup-freshness-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const script = `
const fs = require('node:fs');
const path = require('node:path');
const lib = require(${JSON.stringify(libPath)});
const root = process.env.WBSWITCH_TEST_ROOT;
const authFile = process.env.WBSWITCH_AUTH_FILE;
const dataDir = process.env.WBSWITCH_DATA_DIR;
const uid = 'user-a';
const backupFile = path.join(dataDir, 'accounts', uid + '.info');
const authJson = (auth) => JSON.stringify({
  account: { uid, nickname: 'n', lastLogin: true },
  auth: Object.assign({ domain: 'https://www.workbuddy.cn', tokenType: 'Bearer' }, auth),
}, null, 2);
const logs = [];
const reset = (existing, incoming) => {
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.mkdirSync(path.dirname(authFile), { recursive: true });
  fs.writeFileSync(backupFile, existing);
  fs.writeFileSync(authFile, incoming);
  logs.length = 0;
};
const run = () => lib.backupCurrent(dataDir, (line) => logs.push(line));

// 1. 既有备份更新（保活刷新结果），原生登录文件更旧 -> 必须保留备份。
const newer = authJson({ accessToken: 'token-new', refreshToken: 'refresh-new', lastRefreshTime: 2000, expiresAt: 5000 });
const older = authJson({ accessToken: 'token-old', refreshToken: 'refresh-old', lastRefreshTime: 1000, expiresAt: 4000 });
reset(newer, older);
run();
const kept = { intact: fs.readFileSync(backupFile, 'utf8') === newer, logs: logs.slice() };

// 2. 登录文件确实更新 -> 正常覆盖，不能被保护逻辑误拦。
const freshest = authJson({ accessToken: 'token-newest', refreshToken: 'refresh-newest', lastRefreshTime: 3000, expiresAt: 6000 });
reset(older, freshest);
run();
const updated = { written: fs.readFileSync(backupFile, 'utf8') === freshest, logs: logs.slice() };

// 3. 登录文件时间不更新且丢掉 refreshToken -> 不能覆盖带 refreshToken 的既有备份。
const noRefresh = authJson({ accessToken: 'token-same', lastRefreshTime: 2000, expiresAt: 5000 });
reset(newer, noRefresh);
run();
const protectedRefresh = { intact: fs.readFileSync(backupFile, 'utf8') === newer, logs: logs.slice() };

process.stdout.write(JSON.stringify({ kept, updated, protectedRefresh }));
`;

  const authFile = path.join(root, 'auth', 'workbuddy-desktop.info');
  const dataDir = path.join(root, 'data');
  const run = spawnSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      WBSWITCH_TEST_ROOT: root,
      WBSWITCH_AUTH_FILE: authFile,
      WBSWITCH_DATA_DIR: dataDir,
      WBSWITCH_PROFILE: 'workbuddy-cn',
    },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const output = JSON.parse(run.stdout);

  assert.equal(output.kept.intact, true, '旧的登录文件不能覆盖备份里的新凭据');
  assert.equal(
    output.kept.logs.some((line) => /跳过覆盖 user-a 当前登录文件凭据较旧 保留更新的备份/.test(line)),
    true,
    '跳过覆盖必须留日志'
  );
  assert.equal(output.updated.written, true, '登录文件更新时必须正常更新备份');
  assert.equal(output.protectedRefresh.intact, true, '丢失 refreshToken 的旧登录文件不能覆盖可用备份');
});

test('有效 .logged-out 标记屏蔽残留登录文件：不解析成当前账号，移除标记后恢复', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-logout-marker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const lib = require(${JSON.stringify(libPath)});
const authFile = process.env.WBSWITCH_AUTH_FILE;
fs.mkdirSync(path.dirname(authFile), { recursive: true });
fs.writeFileSync(authFile, JSON.stringify({ account: { uid: 'ghost', nickname: 'g', lastLogin: true }, auth: { accessToken: 'a', refreshToken: 'r', domain: 'https://www.workbuddy.cn' } }));
const marker = authFile + '.logged-out';
fs.writeFileSync(marker, 'logged-out');
const future = new Date(Date.now() + 5000);
fs.utimesSync(marker, future, future);
const r1 = lib.resolveCurrentAuth();
const l1 = lib.listAuthRecords();
fs.unlinkSync(marker);
const r2 = lib.resolveCurrentAuth();
const l2 = lib.listAuthRecords();
process.stdout.write(JSON.stringify({ r1: { record: !!r1.record }, l1: l1.length, r2: { record: !!r2.record, uid: r2.record && r2.record.uid }, l2: l2.length }));
`;
  const authFile = path.join(root, 'auth', 'workbuddy-desktop.info');
  const dataDir = path.join(root, 'data');
  const run = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, WBSWITCH_AUTH_FILE: authFile, WBSWITCH_DATA_DIR: dataDir, WBSWITCH_PROFILE: 'workbuddy-cn' },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const out = JSON.parse(run.stdout);
  assert.equal(out.r1.record, false, '退出标记生效时不能解析出当前账号');
  assert.equal(out.l1, 0, '残留旧文件不能作为登录记录');
  assert.equal(out.r2.record, true);
  assert.equal(out.r2.uid, 'ghost');
  assert.equal(out.l2, 1);
});

test('原生会话暂不可读时保留登录文件，只有显式退出才删除', async (t) => {
  const block = extract(
    daemonSource,
    'function syncCodeBuddyAuth() {',
    '// 独立应用没有渲染进程账号可轮询：登录文件写入后 currentAccount() 即权威结果。'
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-keep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  async function runSync(initialText, state) {
    const authFile = path.join(root, `auth-${Math.random().toString(36).slice(2)}`, 'native-current.info');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, initialText);
    const logs = [];
    const writes = [];
    const sandbox = {
      fs,
      path,
      AUTH_FILE: authFile,
      PROFILE: { kind: 'workbuddy' },
      writeCodeBuddySessionFile: () => {},
      nativeAuthSyncTail: Promise.resolve(),
      nativeAuthUnreadableLoggedAt: 0,
      log: (line) => logs.push(line),
      accountIdentity: (value) => String((value && value.uid) || ''),
      writeCodeBuddyNativeState: (uid, explicitLogout) => writes.push({ uid, explicitLogout }),
      readCodeBuddyNativeState: () => ({ uid: 'user-a', explicitLogout: state.explicitLogout === true }),
      recoverCodeBuddyNativeSession: async () => state.recovered || null,
      readCodeBuddyOfficialSharedSession: () => null,
      codeBuddyNative: { read: async () => state.session || null },
    };
    vm.createContext(sandbox);
    vm.runInContext(block + '\nthis.syncCodeBuddyAuth = syncCodeBuddyAuth;', sandbox);
    const result = await sandbox.syncCodeBuddyAuth();
    return { authFile, result, logs, writes };
  }

  // 重启后原生会话短暂读空，且并非用户显式退出：必须保留已有登录文件。
  const kept = await runSync('{"account":{"uid":"user-a"},"auth":{"accessToken":"t"}}', { explicitLogout: false });
  assert.equal(kept.result, null);
  assert.equal(fs.existsSync(kept.authFile), true, '暂不可读时不能删除登录文件');
  assert.equal(kept.logs.some((line) => /保留现有登录文件等待恢复/.test(line)), true, '保留登录文件要留日志');

  // 用户显式退出：仍然删除登录文件，保持原有假退出语义。
  const removed = await runSync('{"account":{"uid":"user-a"},"auth":{"accessToken":"t"}}', { explicitLogout: true });
  assert.equal(removed.result, null);
  assert.equal(fs.existsSync(removed.authFile), false, '显式退出必须清空登录文件');
});

test('宿主退出或写盘瞬间没有登录文件时静默等待，不反复刷失败日志', async () => {
  const block = extract(daemonSource, 'function scheduleBackup(reason) {', '// 兜底：登录文件本身变化');
  const logs = [];
  const sandbox = {
    BACKUP_DEBOUNCE: 0,
    backupTimer: null,
    DATA_DIR: 'C:/data',
    PROFILE: { capabilities: {} },
    setTimeout: (fn) => { Promise.resolve().then(fn); return 1; },
    clearTimeout: () => {},
    invalidateCurrentAccountCache: () => {},
    syncActiveAuthFile: () => {},
    codeBuddyNative: null,
    repairFlatCredentialFile: () => false,
    backupCurrent: () => { throw new Error('未找到有效的登录信息文件'); },
    currentAccount: () => null,
    log: (line) => logs.push(String(line)),
    sharedSessionPoolEnabled: () => false,
    migrateSharedPoolOwnership: async () => {},
    syncSessionPins: async () => {},
    noteAccountSwitchWatermark: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.scheduleBackup = scheduleBackup;', sandbox);
  sandbox.scheduleBackup('auth-directory-change');
  await new Promise((resolve) => setTimeout(resolve, 10));
  sandbox.scheduleBackup('file-change');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(logs.length, 1, '连续没有登录文件时只提示一次');
  assert.match(logs[0], /登录文件暂不可用/);
  assert.equal(logs.some((line) => /触发备份失败/.test(line)), false, '宿主未登录不是备份失败');
});

test('手动备份入口先同步最新登录位再备份，迁移到 auth 目录后仍读新文件', () => {
  const syncBlock = extract(daemonSource, 'function syncActiveAuthFile() {', '\nsyncActiveAuthFile();');
  const routeBlock = extract(daemonSource, "  if (req.method === 'POST' && p === '/api/backup') {", "  if (req.method === 'POST' && p === '/api/switch') {");
  const order = [];
  const sandbox = {
    AUTH_FILE: 'C:/old/path/workbuddy-desktop.info',
    PROFILE: { kind: 'workbuddy' },
    resolveAuthFileNow: () => { order.push('resolve'); return 'C:/data/auth/workbuddy-desktop.info'; },
    DATA_DIR: 'C:/data',
    log: () => {},
    backupCurrent: () => { order.push('backup:' + sandbox.AUTH_FILE); return { accountId: 'u1', nickname: '主号' }; },
    json: (res, status, payload) => ({ status, payload }),
  };
  vm.createContext(sandbox);
  vm.runInContext(syncBlock + '\nfunction handleBackup(req, p, res) {' + routeBlock + '\n}', sandbox);
  const out = sandbox.handleBackup({ method: 'POST' }, '/api/backup', {});
  assert.deepEqual(order, ['resolve', 'backup:C:/data/auth/workbuddy-desktop.info'], '备份前必须先解析最新登录位');
  assert.deepEqual(JSON.parse(JSON.stringify(out)), { status: 200, payload: { ok: true, uid: 'u1', nickname: '主号' } });
});
