'use strict';

// 官方安装升级会删除旧 versions/<版本>/ 目录：覆盖陈旧 target 自愈与取钥入口定位。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const targetLib = require('../../workbuddy-target.js');
const lib = require('../../lib.js');

const HOST_PLATFORM = process.platform;

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function touch(file, content = '', mtimeMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (Number.isFinite(mtimeMs)) {
    const when = new Date(mtimeMs);
    fs.utimesSync(file, when, when);
  }
}
function sourceOf(relative) {
  return fs.readFileSync(path.join(__dirname, '..', '..', relative), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}
function fakeInstall(t, versions) {
  const installRoot = tempDir(t, 'wd-target-install-');
  for (const version of versions) {
    touch(path.join(installRoot, 'versions', version, 'WorkBuddy-app.exe'));
  }
  const stub = path.join(installRoot, 'WorkBuddy.exe');
  touch(stub);
  return { installRoot, stub, app: (version) => path.join(installRoot, 'versions', version, 'WorkBuddy-app.exe') };
}
function platformPaths(t) {
  const home = tempDir(t, 'wd-target-home-');
  const localAppData = HOST_PLATFORM === 'win32' ? tempDir(t, 'wd-target-local-') : undefined;
  const xdgDataHome = HOST_PLATFORM === 'linux' ? tempDir(t, 'wd-target-xdg-') : undefined;
  return { home, localAppData, xdgDataHome };
}

test('陈旧安装目标自愈：重新定位现存版本并保留登录位', (t) => {
  const ctx = platformPaths(t);
  const dataDir = tempDir(t, 'wd-target-heal-');
  const version = '5.13.3';
  const oldVersion = '5.13.2';
  const install = fakeInstall(t, [version]);
  const missing = path.join(install.installRoot, 'versions', oldVersion, 'WorkBuddy-app.exe');
  assert.equal(fs.existsSync(missing), false);
  assert.equal(targetLib.resolveOfficialInstallVersion(missing, { platform: HOST_PLATFORM }), version);
  assert.equal(targetLib.resolveInstalledOfficialBinary(missing, 'workbuddy-cn', { platform: HOST_PLATFORM }), install.app(version));

  const dataRoot = path.join(ctx.home, '.workbuddy');
  const migrated = path.join(dataRoot, 'auth', 'workbuddy-desktop.info');
  touch(migrated + '.migrated');
  const file = path.join(dataDir, 'workbuddy-target.json');
  touch(file, JSON.stringify({
    schemaVersion: 1, clientType: 'official', profileId: 'workbuddy-cn', binary: missing, version: oldVersion,
    processNames: ['WorkBuddy-app.exe'], dataRoot, authFile: migrated, apiHost: 'https://www.codebuddy.cn',
    cdp: { mode: 'argument', port: 9222 }, capabilities: { accounts: true },
  }, null, 2));
  const read = targetLib.readWorkBuddyTarget({
    dataDir, profileId: 'workbuddy-cn', platform: HOST_PLATFORM, home: ctx.home,
    localAppData: ctx.localAppData, xdgDataHome: ctx.xdgDataHome, env: {},
  });
  assert.equal(read.binary, install.app(version));
  assert.equal(read.version, version);
  assert.equal(read.apiHost, 'https://www.workbuddy.cn');
  assert.ok(read.processNames.includes('WorkBuddy.exe') && read.processNames.includes('WorkBuddy-app.exe'));
  assert.equal(read.authFile, migrated);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.binary, install.app(version));
  assert.equal(written.version, version);
  assert.equal(written.authFile, migrated);

  // 同一安装根只有启动桩时回退启动桩；目录不存在时返回空串。
  const stubOnly = tempDir(t, 'wd-target-stub-');
  touch(path.join(stubOnly, 'WorkBuddy.exe'));
  assert.equal(targetLib.resolveInstalledOfficialBinary(path.join(stubOnly, 'versions', oldVersion, 'WorkBuddy-app.exe'), 'workbuddy-cn', { platform: HOST_PLATFORM }), path.join(stubOnly, 'WorkBuddy.exe'));
  assert.equal(targetLib.resolveInstalledOfficialBinary(path.join(tempDir(t, 'wd-target-empty-'), 'versions', oldVersion, 'WorkBuddy-app.exe'), 'workbuddy-cn', { platform: HOST_PLATFORM }), '');
});

test('安装目标自愈优先运行中的版本，并跳过其它产品的安装根', (t) => {
  const install = fakeInstall(t, ['5.13.2', '5.13.3']);
  const missing = path.join(install.installRoot, 'versions', '5.13.1', 'WorkBuddy-app.exe');
  assert.equal(targetLib.resolveInstalledOfficialBinary(missing, 'workbuddy-cn', { platform: HOST_PLATFORM }), install.app('5.13.3'));
  assert.equal(targetLib.resolveInstalledOfficialBinary(missing, 'workbuddy-cn', { platform: HOST_PLATFORM, runningVersion: '5.13.2' }), install.app('5.13.2'), '运行中的版本优先于失败残留的新版本目录');
  assert.equal(targetLib.resolveInstalledOfficialBinary(missing, 'workbuddy-cn', { platform: HOST_PLATFORM, runningBinary: install.app('5.13.2') }), install.app('5.13.2'));
  const foreign = tempDir(t, 'wd-target-foreign-');
  touch(path.join(foreign, 'versions', '5.13.3', 'WorkBuddy-app.exe'));
  touch(path.join(foreign, 'WorkBuddy Code CN.exe'));
  assert.equal(targetLib.resolveInstalledOfficialBinary(path.join(foreign, 'versions', '5.13.2', 'WorkBuddy-app.exe'), 'workbuddy-cn', { platform: HOST_PLATFORM }), '', '安装根被其它产品独占时不能自愈到对方目录');
});

test('取钥入口从 versions/<旧版本>/ 回到安装根枚举现存版本', () => {
  const root = 'D:\\Apps\\WorkBuddy';
  assert.equal(lib.wdCompatInstallRootForBinary(root + '\\versions\\5.13.2\\WorkBuddy-app.exe'), root);
  assert.equal(lib.wdCompatInstallRootForBinary(root + '\\versions\\5.13.3\\WorkBuddyAI-app.exe'), root);
  assert.equal(lib.wdCompatInstallRootForBinary(root + '\\WorkBuddy.exe'), root);
  assert.equal(lib.wdCompatInstallRootForBinary('C:\\Custom\\bin\\WorkBuddy-app.exe'), 'C:\\Custom\\bin');
  assert.equal(lib.wdCompatInstallRootForBinary(''), '');
  const source = sourceOf('wd-compat-core.js');
  assert.match(source, /wdCompatVersionedAppCandidates\(wdCompatInstallRootForBinary\(configured\), appNames\)/);
  assert.match(source, /wdCompatVersionedAppCandidates\(wdCompatInstallRootForBinary\(normalized\), appNames\)/);
});
