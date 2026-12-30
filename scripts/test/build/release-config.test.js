'use strict';

// 发版配置：占位符替换、Node 版本固定、版本漂移、合规文件打包与发布计划。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { checkReleaseConfig } = require('../../../tools/ci/check-release-config.js');
const { planRelease, EXPECTED_ASSETS } = require('../../../tools/release/release-plan.js');

const ROOT = path.resolve(__dirname, '..', '../..');
const PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const PS1_FILES = ['install-win.ps1', 'uninstall-win.ps1', 'apply-update.ps1'];

function probe(candidates, args) {
  for (const candidate of candidates) {
    if (spawnSync(candidate, args, { encoding: 'utf8' }).status === 0) return candidate;
  }
  return null;
}

const PYTHON = probe(
  process.env.PYTHON ? [process.env.PYTHON] : (process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']),
  ['-c', 'import sys; sys.exit(0)']
);
const bashCandidate = probe([
  ...(process.env.WORKDADDY_BASH ? [process.env.WORKDADDY_BASH] : []),
  ...(process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).map((base) => path.join(base, 'Git', 'bin', 'bash.exe'))
    : []),
  'bash',
], ['--version']);
const BASH = bashCandidate && !(
  process.platform === 'win32' && (
    /WindowsApps/i.test(bashCandidate) ||
    /linux-gnu/i.test(spawnSync(bashCandidate, ['--version'], { encoding: 'utf8' }).stdout || '')
  )
) ? bashCandidate : null;

const source = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-release-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function profileStagingCode() {
  const match = source('tools/build/build-win-zip.sh').match(/PROFILE="\$PROFILE" BUILD_VERSION="\$VERSION" "\$PYTHON_BIN"[^\n]*<<'PY'\n([\s\S]*?)\nPY\n/);
  assert.ok(match, 'build-win-zip.sh 必须保留 profile staging Python 块');
  return match[1];
}

function runPython(code, args, env = {}) {
  return spawnSync(PYTHON, ['-c', code, ...args], {
    cwd: ROOT, env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...env }, encoding: 'utf8',
  });
}

function seedStaging(root, version) {
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of [...PS1_FILES, 'daemon.js', 'win-launcher.js', 'watchdog.js']) fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(scripts, name));
  fs.writeFileSync(path.join(scripts, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }));
  return { scripts, version };
}

for (const profile of PROFILES) {
  test(`staging 替换 ${profile} 占位符且不改源文件`, (t) => {
    if (!PYTHON) { t.skip('未找到可用的 Python'); return; }
    const { version } = checkReleaseConfig();
    const { scripts } = seedStaging(temporaryRoot(t), version);
    const originals = new Map(PS1_FILES.map((name) => [name, fs.readFileSync(path.join(scripts, name))]));
    const result = runPython(profileStagingCode(), [scripts], { PROFILE: profile, BUILD_VERSION: version });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const name of PS1_FILES) {
      const output = fs.readFileSync(path.join(scripts, name));
      assert.ok(output.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${name}: BOM preserved`);
      const text = output.toString('utf8');
      assert.ok(text.includes(`[string]$Profile = '${profile}'`) && /\$Profile -eq '__WBS_DEFAULT_PROFILE__'/.test(text), `${name}: default profile`);
      assert.deepEqual(fs.readFileSync(path.join(ROOT, 'scripts', name)), originals.get(name), `${name}: source untouched`);
    }
    const daemon = fs.readFileSync(path.join(scripts, 'daemon.js'), 'utf8');
    assert.ok(daemon.includes(`const DAEMON_VERSION = '${version}';`));
    assert.match(daemon, new RegExp(`const DAEMON_BUILD_ID = 'release-${version.replace(/\./g, '\\.')}(?:-[^']*)?';`));
    assert.equal(JSON.parse(fs.readFileSync(path.join(scripts, 'package.json'), 'utf8')).version, version);
  });
}

test('staging 拒绝缺失占位符而不是默认发国内版', (t) => {
  if (!PYTHON) { t.skip('未找到可用的 Python'); return; }
  const { version } = checkReleaseConfig();
  const { scripts } = seedStaging(temporaryRoot(t), version);
  const target = path.join(scripts, 'uninstall-win.ps1');
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace("'__WBS_DEFAULT_PROFILE__'", "'workbuddy-cn'"));
  const result = runPython(profileStagingCode(), [scripts], { PROFILE: 'codebuddy-intl', BUILD_VERSION: version });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /必须且只能包含一个/);
});

test('Node 版本固定解析唯一 URL/SHA 对并拒绝覆盖与注入', (t) => {
  if (!BASH) { t.skip('未找到可用的 Bash'); return; }
  const match = source('tools/build/build-win-zip.sh').match(/(resolve_node_runtime\(\) \{[\s\S]*?\n\})/);
  assert.ok(match, 'Node URL/SHA 必须来自版本映射');
  const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
  const run = (version, extra = {}) => spawnSync(BASH, ['-c', `${match[1]}\nresolve_node_runtime ${quote(version)}`], {
    env: { ...process.env, ...extra }, encoding: 'utf8',
  });
  const pinned = run('22.23.1');
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.deepEqual(pinned.stdout.trim().split(/\r?\n/), [
    'https://npmmirror.com/mirrors/node/v22.23.1/node-v22.23.1-win-x64.zip',
    '7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29',
  ]);
  assert.equal(run('22.23.1', { WORKDADDY_NODE_URL: 'https://invalid.example/wrong.zip', WORKDADDY_NODE_SHA256: '0'.repeat(64) }).stdout, pinned.stdout, '独立覆盖必须忽略');
  assert.notEqual(run('99.0.0').status, 0);
  assert.notEqual(run('22.23.1;echo bad').status, 0);
});

test('仓库发版版本与构建 ID 一致', () => {
  const result = checkReleaseConfig();
  assert.deepEqual(result.errors, []);
  assert.match(result.version, /^\d+\.\d+\.\d+(?:\.\d+)?$/);
  assert.match(result.buildId, new RegExp('^release-' + result.version.replace(/\./g, '\\.') + '-'));
  assert.deepEqual([checkReleaseConfig({ tag: `v${result.version}` }).ok, checkReleaseConfig({ tag: 'v0.0.0' }).ok, checkReleaseConfig({ version: '0.0.0' }).ok], [true, false, false]);
});

test('版本检查在临时树中拦截 README、daemon 与构建 ID 漂移', (t) => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts/daemon.js'), path.join(root, 'scripts/daemon.js'));
  const readme = source('README.md');
  const readmePath = path.join(root, 'README.md');
  fs.writeFileSync(readmePath, readme);
  assert.equal(checkReleaseConfig({ root }).ok, true);
  const mutateReadme = (transform) => {
    fs.writeFileSync(readmePath, transform(readme));
    assert.equal(checkReleaseConfig({ root }).ok, false);
  };
  mutateReadme((text) => text.replace(/- 当前版本：`[^`]+`/, '- 当前版本：`0.0.0`'));
  mutateReadme((text) => text.replace(/DAEMON_BUILD_ID = release-[^\s`）]+/, 'DAEMON_BUILD_ID = release-0.0.0-stale'));
  mutateReadme((text) => text.replace(/-Version\s+\d+\.\d+\.\d+(?:\.\d+)?/, '-Version 0.0.0'));
  const daemonPath = path.join(root, 'scripts', 'daemon.js');
  fs.writeFileSync(daemonPath, fs.readFileSync(daemonPath, 'utf8').replace(/const DAEMON_VERSION = '[^']+';/, "const DAEMON_VERSION = '0.0.0';"));
  assert.equal(checkReleaseConfig({ root }).ok, false);
});

test('真实根合规检查：缺文件、空或不可读 NOTICE 都报错且不跳过后续检查', (t) => {
  const root = temporaryRoot(t);
  const scripts = path.join(root, 'scripts');
  const toolsCi = path.join(root, 'tools', 'ci');
  const toolsBuild = path.join(root, 'tools', 'build');
  fs.mkdirSync(path.join(scripts, 'win'), { recursive: true });
  fs.mkdirSync(toolsCi, { recursive: true });
  fs.mkdirSync(toolsBuild, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'daemon.js'), path.join(scripts, 'daemon.js'));
  fs.copyFileSync(path.join(ROOT, 'tools', 'ci', 'check-release-config.js'), path.join(toolsCi, 'check-release-config.js'));
  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(root, 'README.md'));
  const checker = require(path.join(toolsCi, 'check-release-config.js'));
  const errors = () => checker.checkReleaseConfig({ root }).errors;
  const missing = errors();
  assert.equal(checker.checkReleaseConfig({ root }).ok, false);
  for (const name of ['NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt', 'workdaddy.iss']) assert.ok(missing.some((error) => error.includes(name)), '必须报告缺少 ' + name);
  for (const name of ['NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt']) fs.copyFileSync(path.join(ROOT, name), path.join(root, name));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'win', 'workdaddy.iss'), path.join(scripts, 'win', 'workdaddy.iss'));
  const zipPath = path.join(toolsBuild, 'build-win-zip.sh');
  fs.copyFileSync(path.join(ROOT, 'tools', 'build', 'build-win-zip.sh'), zipPath);
  const zipSource = fs.readFileSync(zipPath, 'utf8').replace(
    /for license_file in NOTICE LICENSE LICENSE\.AGPL-3\.0\.txt; do[\s\S]*?\ndone/,
    'for licensePath   in   NOTICE  LICENSE  LICENSE.AGPL-3.0.txt ; do\n  cp "$licensePath" "$STAGE/$licensePath"\ndone'
  );
  fs.writeFileSync(zipPath, zipSource);
  assert.deepEqual(errors(), [], '写法差异仍识别为已打包');
  const issPath = path.join(scripts, 'win', 'workdaddy.iss');
  const issOriginal = fs.readFileSync(issPath, 'utf8');
  fs.writeFileSync(zipPath, source('tools/build/build-win-zip.sh').replace('NOTICE LICENSE LICENSE.AGPL-3.0.txt', 'NOTICE LICENSE'));
  assert.ok(errors().some((error) => error.includes('LICENSE.AGPL-3.0.txt')), '便携包漏许可文件必须拦截');
  fs.writeFileSync(zipPath, zipSource);
  fs.writeFileSync(issPath, issOriginal.replace('Source: "{#StageRoot}\\NOTICE"; DestDir: "{app}"; Flags: ignoreversion', ''));
  assert.ok(errors().some((error) => error.includes('workdaddy.iss')), '安装包漏 NOTICE 必须拦截');
  fs.writeFileSync(issPath, issOriginal);

  fs.writeFileSync(zipPath, zipSource.replace('NOTICE  LICENSE  LICENSE.AGPL-3.0.txt', 'NOTICE  LICENSE'));
  assert.ok(errors().some((error) => error.includes('LICENSE.AGPL-3.0.txt')), '名单漏文件仍拦截');
  fs.writeFileSync(zipPath, zipSource);
  fs.writeFileSync(path.join(root, 'NOTICE'), '   \n');
  assert.ok(errors().some((error) => error.includes('NOTICE 为空或不可读')), '空 NOTICE 必须报错');
  fs.writeFileSync(zipPath, zipSource.replace('NOTICE  LICENSE  LICENSE.AGPL-3.0.txt', 'NOTICE  LICENSE'));
  assert.ok(errors().some((error) => error.includes('LICENSE.AGPL-3.0.txt')), '空 NOTICE 不能让打包检查被跳过');
  fs.rmSync(path.join(root, 'NOTICE'));
  fs.mkdirSync(path.join(root, 'NOTICE'));
  assert.ok(errors().some((error) => error.includes('NOTICE 为空或不可读')), '不可读 NOTICE 必须报错');

  const lenient = temporaryRoot(t);
  fs.mkdirSync(path.join(lenient, 'scripts'));
  for (const name of ['scripts/daemon.js', 'README.md']) fs.copyFileSync(path.join(ROOT, name), path.join(lenient, name));
  fs.writeFileSync(path.join(lenient, 'NOTICE'), '');
  assert.equal(checkReleaseConfig({ root: lenient }).ok, true, '临时测试树空 NOTICE 保持可选通过');
});

test('发布计划按版本变化或资产不完整触发，CLI 输出机器可读决策', () => {
  assert.equal(EXPECTED_ASSETS, 26);
  const plan = (overrides) => planRelease({ version: '5.2.0.5', ...overrides });
  assert.deepEqual(plan({ tagExists: false, assetCount: -1 }), { release: true, reason: 'version-changed' });
  assert.deepEqual(plan({ tagExists: true, assetCount: 24 }), { release: true, reason: 'incomplete-assets' });
  assert.deepEqual(plan({ tagExists: true, assetCount: 26 }), { release: false, reason: 'already-released' });
  assert.deepEqual(plan({ tagExists: true, assetCount: 26, force: true }), { release: true, reason: 'forced' });
  assert.throws(() => plan({ version: '', tagExists: true, assetCount: 26 }), /版本号无效/);
  const result = spawnSync(process.execPath, ['tools/release/release-plan.js', '--version', '5.2.0.5', '--tag-exists', 'false', '--asset-count', '-1'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^release=true$/m);
  assert.match(result.stdout, /^reason=version-changed$/m);
});
