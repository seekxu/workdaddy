'use strict';
// 构建清场与原生启动器命名守卫：清不干净会误以为新包未生效，启动器写死旧名会让 CodeDaddy 起不来。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { cleanRelease, assertSafeRoot, main, DEFAULT_KEEP } = require('../../../tools/release/clean-release.js');
const boundary = require('../../windows-process-boundary.js');
const { productFileBaseFor } = require('../../profiles.js');

const root = path.join(__dirname, '..', '..', '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function tmp(t, prefix) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function fixture(t) {
  const dir = tmp(t, 'wbs-release-');
  fs.mkdirSync(path.join(dir, 'windows'), { recursive: true }); fs.writeFileSync(path.join(dir, 'windows', 'old-Setup-1.0.0.exe'), 'x'); fs.writeFileSync(path.join(dir, 'old-portable.zip'), 'x');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true }); fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'workbuddy-cn');
  fs.mkdirSync(path.join(dir, '.cache', 'go'), { recursive: true }); fs.writeFileSync(path.join(dir, '.cache', 'go', 'go.exe'), 'x');
  return dir;
}

test('清场删除全部旧产物只保留 .cache；dry-run 不删除，--all 连缓存一起清', (t) => {
  const dry = fixture(t);
  const dryResult = cleanRelease({ root: dry, dryRun: true });
  assert.equal(dryResult.ok, true); assert.ok(dryResult.removed.includes('old-portable.zip')); assert.ok(fs.existsSync(path.join(dry, 'old-portable.zip')), 'dry-run 不能真的删');
  assert.ok(fs.existsSync(path.join(dry, 'windows', 'old-Setup-1.0.0.exe')));
  const dir = fixture(t);
  const result = cleanRelease({ root: dir });
  assert.equal(result.ok, true, result.failures.map((f) => f.message).join('; '));
  assert.deepEqual(fs.readdirSync(dir), ['.cache']); assert.deepEqual(DEFAULT_KEEP, ['.cache']); assert.deepEqual(result.kept, ['.cache']);
  assert.ok(fs.existsSync(path.join(dir, '.cache', 'go', 'go.exe')), '缓存必须保留，否则每次构建都要重下工具链');
  const all = fixture(t);
  assert.equal(cleanRelease({ root: all, all: true }).ok, true); assert.deepEqual(fs.readdirSync(all), []);
});

test('拒绝清理仓库根目录、用户目录与源码目录', () => {
  for (const dir of [root, os.homedir(), path.join(root, 'scripts'), path.join(os.homedir(), 'Pictures'), path.join(os.homedir(), 'Desktop', 'x')]) {
    assert.throws(() => assertSafeRoot(dir), /拒绝清理/, dir);
  }
});

test('--keep / --root 缺值直接报错，不会让 .cache 静默进入待删列表', () => {
  const messages = [];
  const originalError = console.error;
  console.error = (...args) => messages.push(args.join(' '));
  try {
    assert.equal(main(['--keep']), 2); assert.equal(main(['--keep=']), 2); assert.equal(main(['--root', '--dry-run']), 2); assert.equal(main(['--root']), 2);
  } finally {
    console.error = originalError;
  }
  assert.equal(messages.length, 4); assert.ok(messages.every((line) => /缺少/.test(line)), messages.join(' | '));
});

test('四产品构建入口都在构建前清场', () => {
  const zip = read('tools/build/build-win-zip.sh');
  const release = read('tools/build/build-win-release.ps1');
  const loopIndex = zip.indexOf('for profile in $PROFILE_IDS');
  const cleanIndex = zip.indexOf('node "$DIR/tools/release/clean-release.js"');
  assert.ok(cleanIndex > 0, 'build-win-zip.sh 全量构建必须调用 clean-release.js');
  assert.ok(cleanIndex < loopIndex, '清场必须发生在逐产品构建之前');
  assert.match(zip, /WORKDADDY_CLEAN_RELEASE/);
  assert.ok(zip.indexOf('if [ "${WORKDADDY_CLEAN_RELEASE:-0}" = "1" ]') < zip.indexOf('OUT="release/windows/'), '单产品清场必须是显式开关');
  assert.match(release, /clean-release\.js/, 'build-win-release.ps1 必须调用同一个清场脚本');
  assert.ok(release.indexOf('clean-release.js') < release.indexOf('Invoke-WindowsZipBuild'), '发布构建必须先清场再打包');
});

test('原生启动器跟随产品名，旧名只在本产品目录回退', (t) => {
  for (const profile of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    assert.equal(boundary.nativeLauncherFileName(profile), `${productFileBaseFor(profile)}Launcher.exe`);
  }
  assert.equal(boundary.nativeLauncherFileName('unknown-profile'), 'WorkDaddyLauncher.exe');
  const dir = tmp(t, 'wbs-launcher-');
  fs.writeFileSync(path.join(dir, 'WorkDaddyLauncher.exe'), 'x');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'WorkDaddyLauncher.exe'), '无 profile-id 的老开发目录回退旧名');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true }); fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'workbuddy-cn');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'CodeDaddyCNLauncher.exe'), '目录属于其它产品时不回退到对方启动器');
  fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'codebuddy-cn');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'WorkDaddyLauncher.exe'), '本产品旧包只有旧名时仍要能回退');
  fs.writeFileSync(path.join(dir, 'CodeDaddyCNLauncher.exe'), 'x');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'CodeDaddyCNLauncher.exe'), '产品名存在时优先');
  assert.doesNotMatch(read('scripts/windows-process-boundary.js'), /path\.join\(appDir, 'WorkDaddyLauncher\.exe'\)/);
  const go = read('scripts/windows-native/main.go');
  assert.doesNotMatch(go, /expectedLauncher := filepath\.Join\(appDir, "WorkDaddyLauncher\.exe"\)/);
  assert.match(go, /os\.Executable\(\)/, '停止生命周期必须用自身可执行文件推断启动器名');
});
