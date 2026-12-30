'use strict';

// 客户端安装选择：官方包路径过期按运行安装自愈，自定义目标失败关闭，同名进程按安装归属区分。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const boundary = require('../../windows-process-boundary.js');
const targetFile = require('../../workbuddy-target.js');
const { PROFILES } = require('../../profiles.js');

const STUB = 'E:\\WorkBuddy\\WorkBuddy.exe';
const APP = 'E:\\WorkBuddy\\versions\\5.13.0\\WorkBuddy-app.exe';
const OTHER = 'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe';
const CUSTOM = 'C:\\Enterprise\\WorkBuddy\\WorkBuddy.exe';

function tempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildInstallLayout(t) {
  const tmp = tempDir(t, 'workdaddy-owner-');
  const cnRoot = path.join(tmp, 'WorkBuddy');
  const aiRoot = path.join(tmp, 'WorkBuddyAI');
  const versionDir = (root) => path.join(root, 'versions', '5.13.0');
  for (const root of [cnRoot, aiRoot]) fs.mkdirSync(versionDir(root), { recursive: true });
  fs.writeFileSync(path.join(cnRoot, 'WorkBuddy.exe'), '');
  fs.writeFileSync(path.join(aiRoot, 'WorkBuddyAI.exe'), '');
  const cnApp = path.join(versionDir(cnRoot), 'WorkBuddy-app.exe');
  const aiApp = path.join(versionDir(aiRoot), 'WorkBuddy-app.exe');
  for (const file of [cnApp, aiApp]) fs.writeFileSync(file, '');
  return { tmp, cnRoot, aiRoot, cnStub: path.join(cnRoot, 'WorkBuddy.exe'), cnApp, aiApp };
}

test('官方包路径过期时按运行安装继续，自定义目标仍失败关闭', () => {
  const stale = boundary.selectProfileBinary({ runningBinary: APP, configuredBinary: OTHER, configuredClientType: 'official' });
  assert.deepEqual({ binary: stale.binary, stale: stale.stale }, { binary: APP, stale: true });
  const same = boundary.selectProfileBinary({ runningBinary: APP, configuredBinary: STUB, configuredClientType: 'official' });
  assert.deepEqual({ binary: same.binary, stale: same.stale }, { binary: STUB, stale: false });
  assert.throws(() => boundary.selectProfileBinary({ runningBinary: APP, configuredBinary: CUSTOM, configuredClientType: 'enterprise' }), /另一安装目录/);
  const missing = boundary.selectProfileBinary({ runningBinary: APP, configuredBinary: '', configuredRecorded: true, configuredClientType: 'official' });
  assert.deepEqual({ binary: missing.binary, stale: missing.stale }, { binary: APP, stale: true });
  assert.throws(() => boundary.selectProfileBinary({ runningBinary: APP, configuredBinary: '', configuredRecorded: true, configuredClientType: 'enterprise' }), /workbuddy-target\.json/);
  assert.throws(() => boundary.selectProfileBinary({ runningBinary: '', configuredBinary: '', configuredRecorded: true, configuredClientType: 'official' }), /workbuddy-target\.json/);
  assert.equal(boundary.selectProfileBinary({ runningBinary: APP }).binary, APP);
  assert.equal(boundary.selectProfileBinary({ configuredBinary: STUB, configuredClientType: 'official' }).binary, STUB);
  assert.equal(boundary.selectProfileBinary({}).binary, '');
});

test('重新拉起使用安装根启动桩，便携布局没有启动桩时退回实体进程', () => {
  const existing = new Set([STUB.toLowerCase(), APP.toLowerCase()]);
  assert.equal(boundary.officialInstallEntry(APP, ['WorkBuddy.exe', 'WorkBuddy-app.exe'], (candidate) => existing.has(String(candidate).toLowerCase())), STUB);
  const portableApp = 'D:\\WorkBuddy\\WorkBuddy-app.exe';
  assert.equal(boundary.officialInstallEntry(portableApp, ['WorkBuddy.exe', 'WorkBuddy-app.exe'], (candidate) => String(candidate).toLowerCase() === portableApp.toLowerCase()), portableApp);
  assert.equal(boundary.officialInstallEntry(APP, ['WorkBuddy.exe'], () => false), APP);
  assert.equal(boundary.officialInstallEntry('', ['WorkBuddy.exe']), '');
});

test('写回的官方目标能被读取并保留 cdp 端口', (t) => {
  const dataDir = tempDir(t, 'workdaddy-target-');
  const healed = targetFile.buildOfficialTargetFromBinary({ binary: STUB, profileId: 'workbuddy-cn', version: '', platform: 'win32' });
  healed.cdp = { mode: 'argument', port: 9260 };
  targetFile.writeWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', target: healed, platform: 'win32' });
  const read = targetFile.readWorkBuddyTarget({ dataDir, profileId: 'workbuddy-cn', platform: 'win32' });
  assert.equal(read.configured, true);
  assert.equal(read.clientType, 'official');
  assert.equal(read.binary, STUB);
  assert.deepEqual(read.cdp, { mode: 'argument', port: 9260 });
});

test('按安装归属排除国际版同名进程，只保留本产品运行安装', (t) => {
  const layout = buildInstallLayout(t);
  const owner = (profileId) => (binary) => boundary.isForeignProductInstall(binary, { profileId, profiles: PROFILES });
  assert.equal(owner('workbuddy-cn')(layout.cnApp), false);
  assert.equal(owner('workbuddy-cn')(layout.aiApp), true);
  assert.equal(owner('workbuddy-ai')(layout.aiApp), false);
  assert.equal(owner('workbuddy-ai')(layout.cnApp), true);
  assert.deepEqual(boundary.profileExclusiveBinaryNames('workbuddy-cn', PROFILES), ['WorkBuddy.exe']);
  const names = new Set(['workbuddy.exe', 'workbuddy-app.exe']);
  const processes = [
    { ProcessId: 11, Name: 'WorkBuddy.exe', ExecutablePath: layout.cnStub },
    { ProcessId: 12, Name: 'WorkBuddy-app.exe', ExecutablePath: layout.cnApp },
    { ProcessId: 13, Name: 'WorkBuddy-app.exe', ExecutablePath: layout.aiApp },
  ];
  assert.throws(() => boundary.selectRunningProfileBinary(names, processes, fs.realpathSync.native), /多个安装目录/);
  const running = boundary.selectRunningProfileBinary(names, processes, {
    acceptBinary: (binary) => !boundary.isForeignProductInstall(binary, { profileId: 'workbuddy-cn', profiles: PROFILES }),
  });
  assert.equal(running, layout.cnStub);
});

test('便携布局没有启动桩时不被判成外来安装', (t) => {
  const portable = path.join(tempDir(t, 'workdaddy-portable-'), 'Portable', 'WorkBuddy-app.exe');
  fs.mkdirSync(path.dirname(portable), { recursive: true });
  fs.writeFileSync(portable, '');
  assert.equal(boundary.isForeignProductInstall(portable, { profileId: 'workbuddy-cn', profiles: PROFILES }), false);
});

test('daemon 接入路径自愈，启动器走独立应用窗口且不再回收 CDP 端口', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const daemon = read('daemon.js');
  for (const expected of [
    'selectProfileBinary({',
    'configuredRecorded: true',
    'healWorkBuddyTarget(entry, configuredTarget',
    'PROFILE.appPath = entry',
    'officialInstallEntry(selection.binary, PROFILE.binaryNames)',
    'WBSWITCH_WORKBUDDY_BIN 不是可验证的当前 profile 主程序 登录信息未修改',
  ]) assert.ok(daemon.includes(expected), expected);
  const launcher = read('win-launcher.js');
  assert.ok(launcher.includes('openStandaloneWindow('), '启动器直接打开独立应用窗口');
  assert.ok(!launcher.includes('reclaimFixedCdpPort'), '不再回收固定 CDP 端口');
  assert.ok(!launcher.includes('--remote-debugging-port'), '启动器不再传调试端口参数');
});
