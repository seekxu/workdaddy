'use strict';

// 官方 WorkBuddy 目标识别、固定数据根、坏记录自愈与版本/进程名校正。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const targetLib = require('../../workbuddy-target.js');

const HOST_WIN = process.platform === 'win32';
const PLATFORM = HOST_WIN ? 'win32' : 'linux';
const pathApi = PLATFORM === 'win32' ? path.win32 : path.posix;
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function touch(file, content = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function officialBinary(name) {
  return PLATFORM === 'win32' ? `F:\\HRSoftstore\\Install\\WorkBuddy\\versions\\5.13.2\\${name}` : `/opt/WorkBuddy/versions/5.13.2/${name}`;
}
function platformPaths(t) {
  const home = tempDir(t, 'wd-official-home-');
  const localAppData = PLATFORM === 'win32' ? tempDir(t, 'wd-official-local-') : undefined;
  const xdgDataHome = PLATFORM === 'linux' ? tempDir(t, 'wd-official-xdg-') : undefined;
  const legacyAuthDir = PLATFORM === 'win32'
    ? pathApi.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : pathApi.join(xdgDataHome, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  return { home, localAppData, xdgDataHome, legacyAuthDir };
}
function optionsOf(ctx, extra) {
  return { platform: PLATFORM, home: ctx.home, localAppData: ctx.localAppData, xdgDataHome: ctx.xdgDataHome, env: {}, ...extra };
}
function readTarget(ctx, dataDir, profileId, extra) {
  return targetLib.readWorkBuddyTarget({ dataDir, profileId, platform: PLATFORM, home: ctx.home, localAppData: ctx.localAppData, xdgDataHome: ctx.xdgDataHome, env: {}, ...extra });
}
function callQuiet(fn) {
  const original = process.stdout.write;
  const output = [];
  process.stdout.write = (chunk) => { output.push(String(chunk)); return true; };
  try { return { result: fn(), output: output.join('') }; } finally { process.stdout.write = original; }
}

test('configureFromInstaller 把 WorkBuddy-app.exe 写成官方客户端', { skip: HOST_WIN ? false : '仅 win32' }, (t) => {
  const ctx = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-install-');
  const binary = 'F:\\HRSoftstore\\Install\\WorkBuddy\\versions\\5.13.2\\WorkBuddy-app.exe';
  const args = ['--configure', '--profile', 'workbuddy-cn', '--binary', binary, '--version', '5.13.2', '--data-dir', dataDir, '--platform', 'win32'];
  const { result: saved } = callQuiet(() => targetLib.configureFromInstaller(args, { home: ctx.home, localAppData: ctx.localAppData, env: {} }));
  const defaultRoot = path.win32.join(ctx.home, '.workbuddy');
  assert.equal(saved.clientType, 'official'); assert.deepEqual(saved.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']); assert.equal(saved.dataRoot, defaultRoot);
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'workbuddy-target.json'), 'utf8'));
  assert.equal(stored.clientType, 'official'); assert.equal(stored.dataRoot, defaultRoot);
  args[args.indexOf(binary)] = 'F:\\HRSoftstore\\Install\\WorkBuddy\\WorkBuddy.exe';
  const { result: stub } = callQuiet(() => targetLib.configureFromInstaller(args, { home: ctx.home, localAppData: ctx.localAppData, env: {} }));
  assert.equal(stub.clientType, 'official'); assert.deepEqual(stub.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
});
test('buildOfficialTargetFromBinary 固定 profile 数据根并校验文件名', (t) => {
  const ctx = platformPaths(t);
  const options = optionsOf(ctx);
  const profiles = [
    { profileId: 'workbuddy-cn', names: ['WorkBuddy.exe', 'WorkBuddy-app.exe'], root: '.workbuddy', auth: 'workbuddy-desktop.info', apiHost: 'https://www.workbuddy.cn', hints: ['workbuddy'], port: 9222 },
    { profileId: 'workbuddy-ai', names: ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe'], root: '.workbuddy-ai', auth: 'workbuddy-desktop-ai.info', apiHost: 'https://www.workbuddy.ai', hints: ['workbuddy ai', 'workbuddy'], port: 9223 },
  ];
  for (const p of profiles) for (const name of p.names) {
    const binary = officialBinary(name);
    const official = targetLib.buildOfficialTargetFromBinary({ ...options, binary, profileId: p.profileId, version: '5.13.2' });
    assert.equal(official.clientType, 'official'); assert.ok(official.processNames.includes(name));
    assert.equal(official.dataRoot, pathApi.join(ctx.home, p.root)); assert.equal(official.sessionDb, pathApi.join(ctx.home, p.root, 'workbuddy.db'));
    assert.equal(official.authFile, pathApi.join(ctx.legacyAuthDir, p.auth)); assert.equal(official.apiHost, p.apiHost);
    assert.deepEqual(official.targetHints, p.hints); assert.deepEqual(official.cdp, { mode: 'argument', port: p.port }); assert.equal(official.capabilities.accounts, false);
  }
  const migrated = pathApi.join(ctx.home, '.workbuddy', 'auth', 'workbuddy-desktop.info');
  touch(migrated + '.migrated');
  const byMarker = targetLib.buildOfficialTargetFromBinary({ ...options, binary: officialBinary('WorkBuddy-app.exe'), profileId: 'workbuddy-cn' });
  assert.equal(byMarker.authFile, migrated); assert.equal(byMarker.capabilities.accounts, false);
  touch(migrated);
  const byFile = targetLib.buildOfficialTargetFromBinary({ ...options, binary: officialBinary('WorkBuddy-app.exe'), profileId: 'workbuddy-cn' });
  assert.equal(byFile.authFile, migrated); assert.equal(byFile.capabilities.accounts, true);
  for (const [name, profileId] of [['WorkBuddyAI.exe', 'workbuddy-cn'], ['WorkBuddy.exe', 'workbuddy-ai'], ['WorkBuddyHelper.exe', 'workbuddy-cn']]) assert.throws(() => targetLib.buildOfficialTargetFromBinary({ ...options, binary: officialBinary(name), profileId }), /官方客户端必须是/);
});
test('readWorkBuddyTarget 自愈写坏的 enterprise 目标并写回', (t) => {
  const ctx = platformPaths(t);
  const cases = [
    { profileId: 'workbuddy-cn', binary: officialBinary('WorkBuddy-app.exe'), root: '.workbuddy', auth: 'workbuddy-desktop.info', apiHost: 'https://www.workbuddy.cn', port: 9222, hints: ['workbuddy'] },
    { profileId: 'workbuddy-ai', binary: officialBinary('WorkBuddyAI-app.exe'), root: '.workbuddy-ai', auth: 'workbuddy-desktop-ai.info', apiHost: 'https://www.workbuddy.ai', port: 9223, hints: ['workbuddy ai', 'workbuddy'] },
  ];
  for (const c of cases) {
    const dataDir = tempDir(t, 'wd-official-heal-');
    const defaultRoot = pathApi.join(ctx.home, c.root);
    touch(pathApi.join(defaultRoot, 'workbuddy.db'), 'sqlite');
    const newAuth = pathApi.join(defaultRoot, 'auth', c.auth);
    touch(newAuth);
    const wrongRoot = pathApi.join(ctx.home, '.workbuddy-app');
    const file = path.join(dataDir, 'workbuddy-target.json');
    touch(file, JSON.stringify({ schemaVersion: 1, clientType: 'enterprise', profileId: c.profileId, binary: c.binary, processNames: [pathApi.basename(c.binary)], dataRoot: wrongRoot, sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'), cdp: { mode: 'environment', port: 9226 }, capabilities: { accounts: false } }, null, 2));
    const read = readTarget(ctx, dataDir, c.profileId);
    assert.equal(read.clientType, 'official'); assert.equal(read.dataRoot, defaultRoot); assert.equal(read.authFile, newAuth);
    assert.equal(read.sessionDb, pathApi.join(defaultRoot, 'workbuddy.db')); assert.equal(read.apiHost, c.apiHost);
    assert.deepEqual(read.targetHints, c.hints); assert.deepEqual(read.cdp, { mode: 'argument', port: c.port }); assert.equal(read.capabilities.accounts, true);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.clientType, 'official'); assert.equal(written.dataRoot, defaultRoot); assert.equal(written.authFile, newAuth);
  }
  const noCtx = platformPaths(t);
  const noDataDir = tempDir(t, 'wd-official-noauth-');
  touch(pathApi.join(noCtx.home, '.workbuddy', 'workbuddy.db'), 'sqlite');
  const noFile = path.join(noDataDir, 'workbuddy-target.json');
  touch(noFile, JSON.stringify({ schemaVersion: 1, clientType: 'enterprise', profileId: 'workbuddy-cn', binary: officialBinary('WorkBuddy-app.exe'), processNames: ['WorkBuddy-app.exe'], dataRoot: pathApi.join(noCtx.home, '.workbuddy-app'), capabilities: { accounts: true } }, null, 2));
  const noAuth = readTarget(noCtx, noDataDir, 'workbuddy-cn');
  assert.equal(noAuth.clientType, 'official');
  assert.equal(noAuth.capabilities.accounts, false);
  assert.equal(JSON.parse(fs.readFileSync(noFile, 'utf8')).capabilities.accounts, false);
});
test('非官方进程或完整自定义 enterprise 目标保持原样', (t) => {
  const cases = [
    { name: '非官方进程名', binary: officialBinary('WorkBuddy-custom.exe'), root: 'CustomWorkBuddy', officialDb: true, customDb: false },
    { name: '自定义自带会话库', binary: officialBinary('WorkBuddy.exe'), root: 'CustomWorkBuddy', officialDb: true, customDb: true },
    { name: '默认数据根无库', binary: officialBinary('WorkBuddy-app.exe'), root: '.workbuddy-app', officialDb: false, customDb: false },
  ];
  for (const c of cases) {
    const ctx = platformPaths(t);
    const dataDir = tempDir(t, 'wd-official-custom-');
    const customRoot = pathApi.join(ctx.home, c.root);
    if (c.officialDb) touch(pathApi.join(ctx.home, '.workbuddy', 'workbuddy.db'), 'official');
    if (c.customDb) { touch(pathApi.join(customRoot, 'workbuddy.db'), 'custom'); touch(pathApi.join(customRoot, 'auth', 'workbuddy-desktop.info')); }
    const original = { schemaVersion: 1, clientType: 'enterprise', profileId: 'workbuddy-cn', binary: c.binary, version: '5.13.2', processNames: [pathApi.basename(c.binary)], dataRoot: customRoot, authFile: pathApi.join(customRoot, 'auth', 'workbuddy-desktop.info'), sessionDb: pathApi.join(customRoot, 'workbuddy.db'), modelsFile: pathApi.join(customRoot, 'models.json'), apiHost: 'https://enterprise.example.com', cdp: { mode: 'argument', port: 9226 }, capabilities: { accounts: false } };
    const file = path.join(dataDir, 'workbuddy-target.json');
    const content = JSON.stringify(original, null, 2) + '\n';
    touch(file, content);
    const read = readTarget(ctx, dataDir, 'workbuddy-cn');
    assert.equal(read.clientType, 'enterprise'); assert.equal(read.dataRoot, customRoot); assert.equal(read.authFile, original.authFile);
    assert.equal(read.apiHost, 'https://enterprise.example.com'); assert.equal(fs.readFileSync(file, 'utf8'), content, '不该改写 ' + c.name);
  }
});
function fakeOfficialInstall(t, { manifestVersion = '', versionDirs = ['5.13.2'] } = {}) {
  const installRoot = tempDir(t, 'wd-official-install-root-');
  for (const version of versionDirs) {
    const versionDir = pathApi.join(installRoot, 'versions', version);
    if (manifestVersion) touch(pathApi.join(versionDir, 'resources', 'install-manifest.json'), JSON.stringify({ appVersion: manifestVersion === version ? version : manifestVersion }));
    touch(pathApi.join(versionDir, 'WorkBuddy-app.exe'));
  }
  const stub = pathApi.join(installRoot, 'WorkBuddy.exe');
  touch(stub);
  return { installRoot, stub };
}

test('官方目标版本取实际安装目录、清单与运行中进程', (t) => {
  const ctx = platformPaths(t);
  const options = optionsOf(ctx);
  const { installRoot, stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2', versionDirs: ['5.13.1', '5.13.2'] });
  const fromStub = targetLib.buildOfficialTargetFromBinary({ ...options, binary: stub, profileId: 'workbuddy-cn', version: '5.13.1.0' });
  assert.equal(fromStub.binary, stub);
  assert.equal(fromStub.version, '5.13.2');
  assert.deepEqual(fromStub.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
  const { stub: noManifest } = fakeOfficialInstall(t, { versionDirs: ['5.12.9', '5.13.2'] });
  assert.equal(targetLib.buildOfficialTargetFromBinary({ ...options, binary: noManifest, profileId: 'workbuddy-cn', version: '5.12.9' }).version, '5.13.2');
  const versioned = pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  assert.equal(targetLib.buildOfficialTargetFromBinary({ ...options, binary: versioned, profileId: 'workbuddy-cn', version: '5.13.1.0' }).version, '5.13.2');
  const isolated = tempDir(t, 'wd-official-isolated-');
  const isolatedBinary = pathApi.join(isolated, 'WorkBuddy.exe');
  touch(isolatedBinary);
  assert.equal(targetLib.buildOfficialTargetFromBinary({ ...options, binary: isolatedBinary, profileId: 'workbuddy-cn', version: '5.13.1.0' }).version, '5.13.1.0');
  const ai = targetLib.buildOfficialTargetFromBinary({ ...options, binary: pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddyAI-app.exe'), profileId: 'workbuddy-ai', version: '5.13.2' });
  assert.deepEqual(ai.processNames, ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']);
});
function fakeMultiVersionInstall(t, specs) {
  const installRoot = tempDir(t, 'wd-official-multi-');
  for (const spec of specs) {
    const versionDir = pathApi.join(installRoot, 'versions', spec.version);
    const manifestFile = pathApi.join(versionDir, 'resources', 'install-manifest.json');
    if (spec.manifest) touch(manifestFile, JSON.stringify(spec.manifest));
    touch(pathApi.join(versionDir, 'WorkBuddy-app.exe'));
    if (Number.isFinite(spec.mtime)) {
      const when = new Date(spec.mtime);
      for (const target of [manifestFile, pathApi.join(versionDir, 'WorkBuddy-app.exe'), versionDir]) if (fs.existsSync(target)) { try { fs.utimesSync(target, when, when); } catch (_) {} }
    }
  }
  const stub = pathApi.join(installRoot, 'WorkBuddy.exe'); touch(stub); return { installRoot, stub };
}

test('多版本并存按清单时间、运行中进程与目录时间取实际安装', (t) => {
  const ctx = platformPaths(t);
  const options = optionsOf(ctx);
  const specs = [
    { version: '5.13.3', manifest: { appVersion: '5.13.3', generatedAt: '2026-12-01T00:00:00.000Z' } },
    { version: '5.13.2', manifest: { appVersion: '5.13.2', generatedAt: '2026-12-20T00:00:00.000Z' } },
  ];
  const { installRoot, stub } = fakeMultiVersionInstall(t, specs);
  assert.equal(targetLib.buildOfficialTargetFromBinary({ ...options, binary: stub, profileId: 'workbuddy-cn', version: '5.13.0' }).version, '5.13.2');
  const running = pathApi.join(installRoot, 'versions', '5.13.3', 'WorkBuddy-app.exe');
  assert.equal(targetLib.buildOfficialTargetFromBinary({ ...options, binary: stub, profileId: 'workbuddy-cn', version: '5.13.0', runningBinary: running }).version, '5.13.3');
  const { stub: timed } = fakeMultiVersionInstall(t, [{ version: '5.13.9', mtime: Date.parse('2026-12-01T00:00:00.000Z') }, { version: '5.13.2', mtime: Date.parse('2026-12-20T00:00:00.000Z') }]);
  assert.equal(targetLib.buildOfficialTargetFromBinary({ ...options, binary: timed, profileId: 'workbuddy-cn', version: '5.13.0' }).version, '5.13.2');
  const fakeFs = { readdirSync: () => ['5.12.9', '5.13.2'].map((name) => ({ name, isDirectory: () => true })), readFileSync: () => { throw new Error('missing'); } };
  assert.equal(targetLib.resolveOfficialInstallVersion('C:\\WorkBuddy\\WorkBuddy.exe', { platform: 'win32', fs: fakeFs }), '5.13.2');
});
test('readWorkBuddyTarget 校正旧版本与进程名且不重复写盘', (t) => {
  const ctx = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-refresh-');
  const { stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const file = path.join(dataDir, 'workbuddy-target.json');
  touch(file, JSON.stringify({ schemaVersion: 1, clientType: 'official', profileId: 'workbuddy-cn', binary: stub, version: '5.13.1.0', processNames: ['WorkBuddy.exe'], dataRoot: pathApi.join(ctx.home, '.workbuddy'), cdp: { mode: 'argument', port: 9222 }, capabilities: { accounts: false } }, null, 2));
  const read = readTarget(ctx, dataDir, 'workbuddy-cn');
  assert.equal(read.binary, stub); assert.equal(read.version, '5.13.2'); assert.deepEqual(read.processNames, ['WorkBuddy.exe', 'WorkBuddy-app.exe']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, '5.13.2');
  const old = new Date(Date.now() - 60000); fs.utimesSync(file, old, old);
  const before = fs.statSync(file).mtimeMs;
  readTarget(ctx, dataDir, 'workbuddy-cn');
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - before) < 1000, '一致时不重复写盘');
});
test('环境变量覆盖不持久化，叠加自愈时写回文件自身修复结果', (t) => {
  const ctx = platformPaths(t);
  const dataDir = tempDir(t, 'wd-official-env-');
  const { installRoot, stub } = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const override = pathApi.join(installRoot, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  const file = path.join(dataDir, 'workbuddy-target.json');
  const content = JSON.stringify({ schemaVersion: 1, clientType: 'official', profileId: 'workbuddy-cn', binary: stub, version: '5.13.1.0', processNames: ['WorkBuddy.exe'], dataRoot: pathApi.join(ctx.home, '.workbuddy'), cdp: { mode: 'argument', port: 9222 }, capabilities: { accounts: false } }, null, 2) + '\n';
  touch(file, content);
  const overridden = readTarget(ctx, dataDir, 'workbuddy-cn', { env: { WBSWITCH_WORKBUDDY_BIN: override } });
  assert.equal(overridden.binary, override); assert.equal(overridden.source, 'environment'); assert.equal(fs.readFileSync(file, 'utf8'), content);
  const healCtx = platformPaths(t);
  const healDataDir = tempDir(t, 'wd-official-env-heal-');
  const defaultRoot = pathApi.join(healCtx.home, '.workbuddy');
  touch(pathApi.join(defaultRoot, 'workbuddy.db'), 'sqlite');
  const healInstall = fakeOfficialInstall(t, { manifestVersion: '5.13.2' });
  const storedBinary = pathApi.join(healInstall.installRoot, 'versions', '5.13.2', 'WorkBuddy-app.exe');
  const wrongRoot = pathApi.join(healCtx.home, '.workbuddy-app');
  const healFile = path.join(healDataDir, 'workbuddy-target.json');
  touch(healFile, JSON.stringify({ schemaVersion: 1, clientType: 'enterprise', profileId: 'workbuddy-cn', binary: storedBinary, processNames: ['WorkBuddy-app.exe'], dataRoot: wrongRoot, sessionDb: pathApi.join(wrongRoot, 'workbuddy.db'), cdp: { mode: 'environment', port: 9226 }, capabilities: { accounts: false } }, null, 2));
  const healed = readTarget(healCtx, healDataDir, 'workbuddy-cn', { env: { WBSWITCH_WORKBUDDY_BIN: healInstall.stub } });
  assert.equal(healed.binary, healInstall.stub); assert.equal(healed.clientType, 'official');
  const written = JSON.parse(fs.readFileSync(healFile, 'utf8'));
  assert.equal(written.clientType, 'official'); assert.equal(written.dataRoot, defaultRoot); assert.equal(written.binary, storedBinary);
});
