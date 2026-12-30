'use strict';

// #138 旧包文件清理与自动更新回退保障的端到端行为测试。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const C = require('../../package-cleanup.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-cleanup-test-'));
  t.after(() => {
    // 模拟回滚验证后留下的 node.exe 在 Windows 上偶尔短暂占用，清理加 retries。
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function writeManifest(appDir, files) {
  writeFile(appDir, 'scripts/package-manifest.json', JSON.stringify({ schema: 1, files }, null, 2) + '\n');
}

function runPowerShellHarness(script, timeoutMs = 60000) {
  const harnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-ps-harness-'));
  try {
    const psPath = path.join(harnessDir, 'run.ps1');
    fs.writeFileSync(psPath, '\uFEFF' + script, 'utf8');
    const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (res.error) throw res.error;
    assert.equal(res.status, 0, 'PowerShell harness 失败:\nstdout=' + res.stdout + '\nstderr=' + res.stderr);
    return res.stdout;
  } finally {
    fs.rmSync(harnessDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function extractPsFunction(rawSource, name) {
  const source = rawSource.replace(/\r\n/g, '\n');
  const start = source.indexOf(`function ${name} {`);
  assert.ok(start >= 0, `PowerShell 函数 ${name} 必须存在`);
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start, `PowerShell 函数 ${name} 必须以顶层 } 结束`);
  return source.slice(start, end + 3);
}

test('清理只删旧包清单差集与已知历史包残留，绝不碰用户文件与保留项', async (t) => {
  const appDir = tempDir(t);
  const dataDir = path.join(appDir, '..', path.basename(appDir) + '-data');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const scripts = path.join(appDir, 'scripts');

  // 当前新版仍携带的文件、运行时、保留脚本/图标、用户文件全部就位。
  const keepFiles = [
    'daemon.js', 'inject.js', 'new-feature.js', 'package-cleanup.js',
    'apply-update.ps1', 'windows-process-boundary.ps1', 'launcher.cmd', 'launcher-hidden.vbs',
    'runtime/node/node.exe', 'runtime/custom-note.txt',
    'rcedit-x64.exe', 'WorkDaddy.ico', 'assets/logo.svg',
  ];
  for (const rel of keepFiles) writeFile(appDir, 'scripts/' + rel, 'keep:' + rel);
  const userFiles = [
    'my-own-tool.js', 'custom/user-helper.js', '中文笔记.js', 'notes.txt', 'account-bridge.js.bak',
  ];
  for (const rel of userFiles) writeFile(appDir, 'scripts/' + rel, 'user:' + rel);

  // 旧版本包管理、但新版已移除的文件；以及 5.2.0.20 时代遗留的历史残留。
  const staleFiles = [
    'removed-module.js', 'removed-dir/helper.js', 'credit-rotation.js',
    'rotation-plan.js', 'third-party-models.js', 'builtin/automations/keep-accounts-active.json',
    'growth-plane.js', 'growth-resource-cleanup.js', 'growth-session-cleanup.js',
    'autostart.js', 'session-backup-housekeeping.js',
    'builtin/automations/growth-one-click-all-full.json',
    'builtin/automations/growth-one-click-all.json',
    'builtin/automations/growth-one-click-current-full.json',
    'builtin/automations/growth-one-click-current.json',
  ];
  for (const rel of staleFiles) writeFile(appDir, 'scripts/' + rel, 'stale:' + rel);
  const accountBridge = writeFile(appDir, 'scripts/account-bridge.js', 'legacy account-bridge');
  // 即便某历史残留名字出现在新包里，也绝不能删（保护未来同名恢复的文件）。
  const protectedLegacy = writeFile(appDir, 'scripts/removed-module-still-kept.js', 'still kept');
  const newFiles = [...keepFiles, 'account-bridge.js'].filter((f) => f !== 'account-bridge.js');
  newFiles.push('new-feature.js');
  writeManifest(appDir, [...new Set(newFiles)]);

  // 旧 manifest 来自更早的版本（不含用户文件，所以用户文件不在删除候选宇宙里）。
  const prevManifest = writeFile(appDir, 'prev-manifest.json', JSON.stringify({
    schema: 1,
    files: [...keepFiles, 'removed-module.js', 'removed-dir/helper.js'],
  }));
  // account-bridge.js 未被 prev manifest 收录，由 LEGACY_REMOVED_FILES 兜底清掉。
  assert.ok(fs.existsSync(accountBridge));
  const backupScripts = path.join(appDir, '.test-old', 'scripts');

  const result = await C.cleanupStalePackageFiles({
    appDir,
    dataDir,
    mode: 'runtime',
    previousManifestPath: prevManifest,
    backupScriptsDir: backupScripts,
    currentVersion: '5.2.0.21',
  });
  assert.equal(result.ok, true);
  assert.equal(result.failedCount, 0, JSON.stringify(result.failed));
  const expectedRemoved = new Set([...staleFiles, 'account-bridge.js']);
  assert.deepEqual(new Set(result.removed), expectedRemoved);

  for (const rel of expectedRemoved) {
    assert.equal(fs.existsSync(path.join(scripts, ...rel.split('/'))), false, rel + ' 应被删除');
    assert.equal(fs.existsSync(path.join(backupScripts, ...rel.split('/'))), true, rel + ' 必须先备份');
  }
  assert.equal(fs.existsSync(path.join(scripts, 'removed-dir')), false, '清空后的空子目录应一并移除');
  for (const rel of [...keepFiles, ...userFiles, 'package-manifest.json']) {
    assert.equal(fs.existsSync(path.join(scripts, ...rel.split('/'))), true, rel + ' 不应被删除');
  }
  assert.equal(fs.existsSync(protectedLegacy), true, '不在旧清单中的文件不被碰');
  // 新包若重新包含历史文件名，LEGACY_REMOVED_FILES 也不能删它。
  writeFile(appDir, 'scripts/account-bridge.js', 'reintroduced');
  writeManifest(appDir, [...newFiles, 'account-bridge.js']);
  const second = await C.cleanupStalePackageFiles({
    appDir, dataDir, mode: 'runtime', previousManifestPath: prevManifest, currentVersion: '5.2.0.21',
  });
  assert.equal(second.skipped, true, '同一版本已清理过不重复执行');
  const third = await C.cleanupStalePackageFiles({
    appDir, dataDir, mode: 'runtime', previousManifestPath: prevManifest, currentVersion: '5.2.0.21', force: true,
  });
  assert.equal(third.removedCount, 0, '重新引入同名包文件且在新清单中时必须保留');
  assert.equal(fs.existsSync(path.join(scripts, 'account-bridge.js')), true);
});

test('从 5.2.0.21 状态升级时，旧版遗留的 5 个脚本与 4 个自动化 JSON 由历史清单兜底清理（#140）', async (t) => {
  const legacyLeftovers = [
    'growth-plane.js', 'growth-resource-cleanup.js', 'growth-session-cleanup.js',
    'autostart.js', 'session-backup-housekeeping.js',
    'builtin/automations/growth-one-click-all-full.json',
    'builtin/automations/growth-one-click-all.json',
    'builtin/automations/growth-one-click-current-full.json',
    'builtin/automations/growth-one-click-current.json',
  ];
  for (const rel of legacyLeftovers) {
    assert.ok(C.LEGACY_REMOVED_FILES.includes(rel), rel + ' 必须纳入历史清理清单');
  }

  const appDir = tempDir(t);
  const dataDir = path.join(appDir, '..', path.basename(appDir) + '-data');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const scripts = path.join(appDir, 'scripts');
  const newFiles = ['daemon.js', 'package-cleanup.js', 'builtin/automations/daily-account-checkin.json'];
  for (const rel of [...newFiles, ...legacyLeftovers]) writeFile(appDir, 'scripts/' + rel, 'x:' + rel);
  const userFiles = ['growth-plane.js.bak', 'my-growth-notes.json'];
  for (const rel of userFiles) writeFile(appDir, 'scripts/' + rel, 'user:' + rel);
  writeManifest(appDir, newFiles);
  // 5.2.0.21 写下的状态只记录当时清单内的文件，这 9 个残留不在其中，只能靠历史清单兜底。
  writeFile(dataDir, 'update/package-files-state.json', JSON.stringify({
    schema: 1, version: '5.2.0.21', files: newFiles,
  }));

  const result = await C.cleanupStalePackageFiles({ appDir, dataDir, currentVersion: '5.2.0.22' });
  assert.equal(result.failedCount, 0, JSON.stringify(result.failed));
  assert.deepEqual(new Set(result.removed), new Set(legacyLeftovers));
  for (const rel of legacyLeftovers) {
    assert.equal(fs.existsSync(path.join(scripts, ...rel.split('/'))), false, rel + ' 应被删除');
  }
  for (const rel of [...newFiles, ...userFiles]) {
    assert.equal(fs.existsSync(path.join(scripts, ...rel.split('/'))), true, rel + ' 不应被删除');
  }
  const backupDir = path.join(dataDir, 'update', 'cleanup-backup', '5.2.0.22', 'scripts');
  assert.equal(fs.readFileSync(path.join(backupDir, 'growth-plane.js'), 'utf8'), 'x:growth-plane.js');
});

test('manifest 缺失/损坏跳过清理，备份失败时不删原文件，CLI 异常也返回 0', async (t) => {
  const appDir = tempDir(t);
  const dataDir = path.join(appDir, 'data');
  writeFile(appDir, 'scripts/daemon.js', "const DAEMON_VERSION = '5.2.0.21';");
  writeFile(appDir, 'scripts/account-bridge.js', 'legacy');

  // 无 manifest：直接跳过，不删任何东西。
  const noManifest = await C.cleanupStalePackageFiles({ appDir, dataDir, currentVersion: '5.2.0.21' });
  assert.equal(noManifest.skipped, true);
  assert.equal(fs.existsSync(path.join(appDir, 'scripts', 'account-bridge.js')), true);

  // 坏 manifest：同样跳过。
  writeFile(appDir, 'scripts/package-manifest.json', '{broken');
  const badManifest = await C.cleanupStalePackageFiles({ appDir, dataDir, currentVersion: '5.2.0.21', force: true });
  assert.equal(badManifest.skipped, true);
  assert.equal(fs.existsSync(path.join(appDir, 'scripts', 'account-bridge.js')), true);

  // 备份目录路径被一个普通文件挡住（ENOTDIR）→ 备份失败 → 原文件必须保留。
  writeManifest(appDir, ['daemon.js', 'package-cleanup.js']);
  const blockingFile = writeFile(appDir, 'blocking-file', 'not a directory');
  const failedBackup = await C.cleanupStalePackageFiles({
    appDir,
    dataDir,
    currentVersion: '5.2.0.21',
    force: true,
    backupScriptsDir: blockingFile,
  });
  assert.equal(failedBackup.removedCount, 0);
  assert.equal(failedBackup.failedCount, 1);
  assert.equal(fs.existsSync(path.join(appDir, 'scripts', 'account-bridge.js')), true, '备份失败绝不删原文件');

  // CLI 即使传入不存在的 appDir 也必须退出码为 0。
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'package-cleanup.js'), '--app-dir', path.join(appDir, 'missing'), '--data-dir', dataDir], { encoding: 'utf8' });
  assert.equal(cli.status, 0, 'cleanup CLI 任何情况下都不能用非零退出码拖垮安装脚本');
});

test('真实 PowerShell 桥接（Invoke-PackageScriptCleanup + Rollback-RuntimePatch）：清理后回滚完整恢复原文件', (t) => {
  if (process.platform !== 'win32') return t.skip('仅 Windows 需要 PowerShell 集成验证');
  const apply = fs.readFileSync(path.join(__dirname, '..', '..', 'apply-update.ps1'), 'utf8').replace(/^\uFEFF/, '');
  const cleanupFn = extractPsFunction(apply, 'Invoke-PackageScriptCleanup');
  const rollbackFn = extractPsFunction(apply, 'Rollback-RuntimePatch');

  const sandboxRoot = tempDir(t);
  const appDir = path.join(sandboxRoot, 'app with spaces'); // 带空格路径同时验证参数引号安全
  const dataDir = path.join(sandboxRoot, 'data');
  const oldDir = appDir + '.old-runtime';
  const scripts = path.join(appDir, 'scripts');
  // 回滚时 BackupDir 可能不是规范路径（8.3 短路径或含 . / ..），内部必须自行规范化后再算相对路径。
  fs.mkdirSync(path.join(sandboxRoot, 'alias'), { recursive: true });
  const nonCanonicalBackupDir = path.join(sandboxRoot, 'alias') + '\\..\\app with spaces.old-runtime';

  // 造一个 5.2.0.20 旧安装目录：daemon.js 为旧版、有 account-bridge.js、有旧清单。
  writeFile(appDir, 'scripts/daemon.js', "const DAEMON_VERSION = '5.2.0.20';\nconst DAEMON_BUILD_ID = 'old-build';");
  writeFile(appDir, 'scripts/old-module.js', 'old module content');
  writeFile(appDir, 'scripts/account-bridge.js', 'old account bridge content');
  writeFile(appDir, 'scripts/launcher.cmd', '@echo off\r\n');
  writeFile(appDir, 'scripts/package-cleanup.js', fs.readFileSync(path.join(__dirname, '..', '..', 'package-cleanup.js'), 'utf8'));
  writeFile(appDir, 'scripts/my-user-file.js', 'user data');
  writeManifest(appDir, ['daemon.js', 'old-module.js', 'account-bridge.js', 'launcher.cmd', 'package-cleanup.js']);
  // 复制当前 node.exe 作为内置 node，供真实 PowerShell 调起清理脚本。
  fs.mkdirSync(path.join(scripts, 'runtime', 'node'), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(scripts, 'runtime', 'node', 'node.exe'));

  // 模拟轻量更新备份阶段：保存旧清单与被替换文件到 oldDir\scripts，写 created-files.txt。
  fs.mkdirSync(path.join(oldDir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(scripts, 'daemon.js'), path.join(oldDir, 'scripts', 'daemon.js'));
  fs.copyFileSync(path.join(scripts, 'old-module.js'), path.join(oldDir, 'scripts', 'old-module.js'));
  fs.copyFileSync(path.join(scripts, 'package-manifest.json'), path.join(oldDir, 'previous-package-manifest.json'));
  fs.writeFileSync(path.join(oldDir, 'created-files.txt'), 'brand-new.js\r\n', 'utf8');

  // 模拟轻量更新写入新版文件（清单已不含 old-module.js / account-bridge.js，daemon 版本变新）。
  writeFile(appDir, 'scripts/daemon.js', "const DAEMON_VERSION = '5.2.0.21';\nconst DAEMON_BUILD_ID = 'new-build';");
  writeFile(appDir, 'scripts/brand-new.js', 'newly created');
  writeManifest(appDir, ['daemon.js', 'brand-new.js', 'package-cleanup.js']);

  const harness = [
    "$ErrorActionPreference = 'Stop'",
    `$AppDir = ${psQuote(appDir)}`,
    `$DataDir = ${psQuote(dataDir)}`,
    `$script:LogPath = ${psQuote(path.join(dataDir, 'apply.log'))}`,
    '$script:Attempt = @{ stageDeadlineAt = [DateTimeOffset]::UtcNow.AddMinutes(2).ToString("o") }',
    'function Write-ApplyLog { param([string]$Message) Write-Output ("LOG: " + $Message) }',
    cleanupFn,
    // 外部副作用函数全部打桩：回滚只操作临时目录，不杀真实进程、不启动真实服务。
    'function Stop-WatchdogAndPort {}',
    'function Start-Process { param($FilePath, $ArgumentList, $WorkingDirectory, $ErrorAction, [switch]$PassThru) return [pscustomobject]@{ Id = 4242 } }',
    'function Wait-ApplyDaemonReady { param($ExpectedVersion, $ExpectedBuildId, $Deadline, $Label) return [pscustomobject]@{ version = $ExpectedVersion } }',
    rollbackFn,
    `Invoke-PackageScriptCleanup -Mode 'runtime' -PreviousManifestPath ${psQuote(path.join(oldDir, 'previous-package-manifest.json'))} -BackupScriptsDir ${psQuote(path.join(oldDir, 'scripts'))}`,
    `$afterCleanup = [ordered]@{ accountBridge = (Test-Path -LiteralPath ${psQuote(path.join(scripts, 'account-bridge.js'))}); oldModule = (Test-Path -LiteralPath ${psQuote(path.join(scripts, 'old-module.js'))}); userFile = (Test-Path -LiteralPath ${psQuote(path.join(scripts, 'my-user-file.js'))}); daemon21 = ([bool]((Get-Content -LiteralPath ${psQuote(path.join(scripts, 'daemon.js'))} -Raw) -match '5\\.2\\.0\\.21')) }`,
    // 模拟应用新版后 verify 失败触发回滚。
    `$rolledBack = Rollback-RuntimePatch -BackupDir ${psQuote(nonCanonicalBackupDir)} -TargetDir ${psQuote(appDir)} -OldVersion '5.2.0.20' -OldBuildId 'old-build'`,
    `$afterRollback = [ordered]@{ rollbackOk = [bool]$rolledBack; accountBridge = [string](Get-Content -LiteralPath ${psQuote(path.join(scripts, 'account-bridge.js'))} -Raw -ErrorAction SilentlyContinue); oldModule = [string](Get-Content -LiteralPath ${psQuote(path.join(scripts, 'old-module.js'))} -Raw -ErrorAction SilentlyContinue); daemonOld = ([bool]((Get-Content -LiteralPath ${psQuote(path.join(scripts, 'daemon.js'))} -Raw) -match '5\\.2\\.0\\.20')); brandNewRemoved = (-not (Test-Path -LiteralPath ${psQuote(path.join(scripts, 'brand-new.js'))})); userStillThere = (Test-Path -LiteralPath ${psQuote(path.join(scripts, 'my-user-file.js'))}) }`,
    'Write-Output ("RESULT=" + (@{ afterCleanup = $afterCleanup; afterRollback = $afterRollback } | ConvertTo-Json -Compress))',
  ].join('\r\n');

  const stdout = runPowerShellHarness(harness);
  const resultLine = stdout.split(/\r?\n/).reverse().find((line) => line.startsWith('RESULT='));
  assert.ok(resultLine, '必须输出结构化 RESULT，实际输出:\n' + stdout);
  const { afterCleanup, afterRollback } = JSON.parse(resultLine.slice('RESULT='.length));
  assert.deepEqual(afterCleanup, { accountBridge: false, oldModule: false, userFile: true, daemon21: true });
  assert.deepEqual(afterRollback, {
    rollbackOk: true,
    accountBridge: 'old account bridge content',
    oldModule: 'old module content',
    daemonOld: true,
    brandNewRemoved: true,
    userStillThere: true,
  });
});

test('路径保护与轻量包构建排除规则保持一致，安装/构建/守护进程链路已接入清单与回退', () => {
  assert.equal(C.isProtectedScriptPath('runtime/node/node.exe'), true);
  assert.equal(C.isProtectedScriptPath('Runtime/anything.dll'), true);
  assert.equal(C.isProtectedScriptPath('apply-update.ps1'), true);
  assert.equal(C.isProtectedScriptPath('launcher.cmd'), true);
  assert.equal(C.isProtectedScriptPath('rcedit-x64.exe'), true);
  assert.equal(C.isProtectedScriptPath('sub/win-helper.ps1'), false, '子目录内 .ps1 属于轻量包普通文件');
  assert.equal(C.isProtectedScriptPath('package-manifest.json'), true);
  assert.equal(C.isProtectedScriptPath('account-bridge.js'), false);
  assert.equal(C.isSafeRelativePath('../outside.js'), false);
  assert.equal(C.isSafeRelativePath('a/../b.js'), false);
  assert.equal(C.isSafeRelativePath('a./b.js'), false);

  const root = path.join(__dirname, '..', '..');
  const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
  const zipBuild = read('../tools/build/build-win-zip.sh');
  const installerBuild = read('../tools/build/build-win-installer.ps1');
  const apply = read('apply-update.ps1');
  const daemon = read('daemon.js');

  assert.match(zipBuild, /package-manifest\.json/, 'build-win-zip.sh 必须生成包文件清单');
  assert.match(installerBuild, /'scripts\/package-cleanup\.js', 'scripts\/package-manifest\.json'/, '轻量包必须内置清理脚本与清单');
  assert.match(installerBuild, /package-manifest\.json 预期文件不在轻量包中/, '构建期必须校验清单与轻量包条目一致');
  assert.match(apply, /Invoke-PackageScriptCleanup -Mode 'runtime'.*-BackupScriptsDir \(Join-Path \$oldDir 'scripts'\)/);
  assert.match(apply, /previous-package-manifest\.json/);
  assert.match(apply, /Invoke-PackageScriptCleanup -Mode 'full'.*-NoBackup/);
  assert.match(daemon, /schedulePackageCleanupAfterStartup\(\);/);
  assert.match(daemon, /function schedulePackageCleanupAfterStartup\(\)/);
});

test('轻量包安装前置校验失败自动切回完整安装包并解除并发 Promise 锁', async () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8');
  const start = daemon.indexOf('function applyUpdateWindows() {');
  const end = daemon.indexOf('\n}\n', start) + 3;
  assert.ok(start > 0 && end > start);

  let markerVersion = null;
  let switched = 0;
  let attempts = 0;
  const sandbox = {
    log: () => {},
    updateDebug: () => {},
    updateState: {
      updateMode: 'runtime',
      latest: '5.2.0.21',
      fullUpdate: { assetName: 'WorkDaddy-CN-Setup-5.2.0.21.exe' },
    },
    applyUpdateWindowsInternal: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('轻量更新包格式无效 已停止安装');
      return { ok: true, started: true };
    },
    writeRuntimeFallbackMarker: (version) => { markerVersion = version; return true; },
    switchUpdateStateToFull: () => {
      switched += 1;
      sandbox.updateState.updateMode = 'full';
      return true;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext('let updateApplyPromise = null;\n' + daemon.slice(start, end) + '\nthis.runApply = applyUpdateWindows;', sandbox);
  await assert.rejects(sandbox.runApply(), /轻量更新包格式无效/);
  assert.equal(markerVersion, '5.2.0.21');
  assert.equal(switched, 1, '安装前置失败必须切到完整安装包');
  assert.equal(sandbox.updateState.updateMode, 'full');
  // 第二次调用验证 Promise 锁已释放、且不会重复切包。
  const second = await sandbox.runApply();
  assert.equal(second.ok, true);
  assert.equal(attempts, 2);
});
