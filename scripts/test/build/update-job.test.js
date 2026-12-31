'use strict';

// Update Job 持久化状态机、启动对账、前端完成判定与三端脚本回执协议行为锁。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const S = require('../../update-service.js');

const root = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemon = read('daemon.js');
const inject = read('inject.js');
const slice = (src, start, end) => {
  const i = src.indexOf(start);
  const j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界必须存在: ' + start);
  return src.slice(i, j);
};

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-update-job-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jobSandbox(t, job, options = {}) {
  const dir = temporaryDir(t);
  const updateDir = path.join(dir, 'update');
  fs.mkdirSync(updateDir, { recursive: true });
  fs.writeFileSync(path.join(updateDir, 'job.json'), JSON.stringify(job, null, 2));
  if (options.applyLog) fs.writeFileSync(path.join(updateDir, 'apply.log'), options.applyLog);
  const updateState = {
    status: 'idle', phase: 'idle', jobId: null, latest: null, hasUpdate: false,
    error: null, errorCode: null, lastCheckError: null,
    rollbackAttempted: false, rollbackSucceeded: false,
    downloaded: false, verified: false, packagePath: null, assetName: null,
    attempt: null, attemptId: null, progress: 0, message: '',
  };
  const sandbox = {
    fs, path, crypto, URL, process, console, Buffer,
    UPDATE_DIR: updateDir, UPDATE_ATTEMPT_FILE: path.join(updateDir, 'last-attempt.json'),
    UPDATE_JOB_FILE: path.join(updateDir, 'job.json'),
    DAEMON_VERSION: options.currentVersion || '5.2.0.20',
    DAEMON_BUILD_ID: options.currentBuildId || 'build-old',
    PROFILE: { id: 'workbuddy-cn' },
    log: () => {}, updateDebug: () => {},
    compareVersions: S.compareVersions,
    parseUpdateAttemptReceipts: S.parseUpdateAttemptReceipts,
    sanitizeUpdateReceipt: (receipt) => receipt,
    restoreDownloadedUpdateState: () => false,
    applyScriptProcessAlive: () => false,
    watchApplyOutcome: () => {},
    armInstallingWatchdog: () => {},
    releaseAssetPrefixesFor: () => ['WorkDaddy-CN', 'WorkDaddy'],
    linuxDebPrefixesFor: () => ['WorkDaddy-CN'],
    packageNameFor: () => 'workdaddy-cn',
  };
  vm.createContext(sandbox);
  const src = slice(daemon, 'const UPDATE_JOB_FILE = path.join', 'function macWorkDaddyAppPath()');
  vm.runInContext(src + '\nthis.api = { reconcileUpdateJobOnStartup, cleanupCompletedUpdateArtifacts, buildUpdateJobSnapshot, getState: () => updateState };', sandbox);
  const state = sandbox.api.getState();
  Object.assign(state, updateState);
  return { sandbox, updateDir, updateState: state, api: sandbox.api };
}

function sampleJob(overrides = {}) {
  return {
    schema: 1,
    jobId: 'job-1',
    attemptId: 'attempt-1',
    fromVersion: '5.2.0.20',
    targetVersion: '5.2.0.21',
    targetBuildId: null,
    phase: 'applying',
    status: 'installing',
    progress: 100,
    message: '正在安装新版本',
    error: null,
    errorCode: null,
    package: { assetName: 'WorkDaddy-CN-Runtime-5.2.0.21.zip', size: 10, sha256: 'a'.repeat(64), path: null, mode: 'runtime', fromManifest: true },
    attempt: { attemptId: 'attempt-1', status: 'installing', stage: 'copy', deadlineAt: new Date(Date.now() + 60000).toISOString(), retryable: true, manualRequired: false },
    rollback: { attempted: false, succeeded: false },
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('启动对账：回滚成功必须标记 rolled_back，不能当作更新成功', (t) => {
  const receipt = {
    attemptId: 'attempt-1', status: 'error', stage: 'rollback', error: 'copy failed',
    errorCode: 'install-failed', rollbackAttempted: true, rollbackSucceeded: true,
    manualRequired: false, retryable: false,
  };
  const box = jobSandbox(t, sampleJob(), {
    applyLog: '[apply] 2026-01-01T00:00:00Z ATTEMPT ' + JSON.stringify(receipt) + '\n',
  });
  box.api.reconcileUpdateJobOnStartup();
  assert.equal(box.updateState.phase, 'rolled_back');
  assert.equal(box.updateState.status, 'error');
  assert.equal(box.updateState.rollbackAttempted, true);
  assert.equal(box.updateState.rollbackSucceeded, true);
  assert.equal(box.updateState.hasUpdate, true);
  assert.equal(box.updateState.latest, '5.2.0.21');
  assert.match(box.updateState.message, /回滚/);
  const persisted = JSON.parse(fs.readFileSync(path.join(box.updateDir, 'job.json'), 'utf8'));
  assert.equal(persisted.phase, 'rolled_back');
  assert.deepEqual(persisted.rollback, { attempted: true, succeeded: true });
});

test('启动对账：目标版本与构建号匹配才标记 succeeded', (t) => {
  const box = jobSandbox(t, sampleJob(), { currentVersion: '5.2.0.21', currentBuildId: 'build-new' });
  box.api.reconcileUpdateJobOnStartup();
  assert.equal(box.updateState.phase, 'succeeded');
  assert.equal(box.updateState.hasUpdate, false);
  assert.equal(box.updateState.latest, '5.2.0.21');
  const persisted = JSON.parse(fs.readFileSync(path.join(box.updateDir, 'job.json'), 'utf8'));
  assert.equal(persisted.phase, 'succeeded');
});

test('启动对账：无回执且仍是旧版本标记 failed 可重试，不冒充成功', (t) => {
  const box = jobSandbox(t, sampleJob());
  box.api.reconcileUpdateJobOnStartup();
  assert.equal(box.updateState.phase, 'failed');
  assert.equal(box.updateState.status, 'error');
  assert.equal(box.updateState.hasUpdate, true);
  assert.match(box.updateState.message, /可重试|未完成/);
  const persisted = JSON.parse(fs.readFileSync(path.join(box.updateDir, 'job.json'), 'utf8'));
  assert.equal(persisted.phase, 'failed');
  assert.equal(persisted.retryable, true);
});

test('启动对账：预检失败（未回滚）标记 failed；回滚失败标记 manual_required', (t) => {
  const precheck = { attemptId: 'attempt-1', status: 'error', stage: 'precheck', error: 'download incomplete', errorCode: 'install-failed', rollbackAttempted: false, rollbackSucceeded: false, manualRequired: false, retryable: true };
  const a = jobSandbox(t, sampleJob(), { applyLog: '[apply] ATTEMPT ' + JSON.stringify(precheck) + '\n' });
  a.api.reconcileUpdateJobOnStartup();
  assert.equal(a.updateState.phase, 'failed');

  const rollbackFailed = { ...precheck, stage: 'rollback', errorCode: 'rollback-failed', rollbackAttempted: true, rollbackSucceeded: false, manualRequired: true };
  const b = jobSandbox(t, sampleJob(), { applyLog: '[apply] ATTEMPT ' + JSON.stringify(rollbackFailed) + '\n' });
  b.api.reconcileUpdateJobOnStartup();
  assert.equal(b.updateState.phase, 'manual_required');
  assert.equal(b.updateState.rollbackAttempted, true);
  assert.equal(b.updateState.rollbackSucceeded, false);
});

test('历史安装包与过期回滚包清理只保留当前目标版本', (t) => {
  const box = jobSandbox(t, sampleJob({ phase: 'available', status: 'idle' }), { currentVersion: '5.2.0.20' });
  box.updateState.hasUpdate = true;
  box.updateState.latest = '5.2.0.21';
  box.updateState.phase = 'available';
  box.updateState.attemptId = 'attempt-current';
  box.updateState.assetName = 'WorkDaddy-CN-Setup-5.2.0.21.exe';
  const keepTarget = path.join(box.updateDir, 'WorkDaddy-CN-Setup-5.2.0.21.exe');
  const oldInstalled = path.join(box.updateDir, 'WorkDaddy-CN-Setup-5.2.0.20.exe');
  const older = path.join(box.updateDir, 'WorkDaddy-CN-Setup-5.2.0.19.exe');
  const activeTar = path.join(box.updateDir, 'rollback-attempt-current.tar.gz');
  const staleTar = path.join(box.updateDir, 'rollback-old-attempt.tar.gz');
  for (const file of [keepTarget, oldInstalled, older, activeTar, staleTar]) fs.writeFileSync(file, 'x');
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(staleTar, old, old);
  box.api.cleanupCompletedUpdateArtifacts();
  assert.equal(fs.existsSync(keepTarget), true);
  assert.equal(fs.existsSync(oldInstalled), false);
  assert.equal(fs.existsSync(older), false);
  assert.equal(fs.existsSync(activeTar), true);
  assert.equal(fs.existsSync(staleTar), false);
});

test('前端完成判定：pid 变化不算成功，回滚显示失败，新版本/新 buildId 才算完成', () => {
  const src = slice(inject, 'function clearUpdatePending() {', '// 页面在更新途中');
  const sandbox = { String };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.api = { updateServiceReplaced, updateCompleted, updatePhaseValue, updateStatusFailureText };', sandbox);
  const { updateServiceReplaced, updateCompleted, updateStatusFailureText } = sandbox.api;
  const before = { pid: 100, startedAt: 1, buildId: 'build-old', version: '5.2.0.20', targetVersion: '5.2.0.21' };

  // 失败回滚：旧版本重新拉起，pid 变了但 buildId/版本没变，phase=rolled_back。
  const rollback = { pid: 999, startedAt: 2, buildId: 'build-old', version: '5.2.0.20', phase: 'rolled_back', status: 'error', error: 'copy failed' };
  assert.equal(updateServiceReplaced(rollback, before), false);
  assert.equal(updateCompleted(rollback, before, before.targetVersion), false);
  assert.match(updateStatusFailureText(rollback), /回滚/);

  // 仅 pid 变化（兼容没有 phase 的旧 daemon 返回）也不能判成功。
  const pidOnly = { pid: 999, startedAt: 2, buildId: 'build-old', version: '5.2.0.20', status: 'idle' };
  assert.equal(updateCompleted(pidOnly, before, before.targetVersion), false);

  // 正常升级成功：版本与 buildId 都变化，且版本等于目标版本。
  const success = { pid: 999, startedAt: 2, buildId: 'build-new', version: '5.2.0.21', phase: 'succeeded', status: 'idle' };
  assert.equal(updateCompleted(success, before, before.targetVersion), true);

  // 同版本重建包：版本相同但 buildId 变化。
  const sameVersionBefore = { buildId: 'build-old', version: '5.2.0.21', targetVersion: '5.2.0.21' };
  const sameVersionAfter = { buildId: 'build-new', version: '5.2.0.21', phase: 'succeeded', status: 'idle' };
  assert.equal(updateCompleted(sameVersionAfter, sameVersionBefore, '5.2.0.21'), true);

  // 版本不等于目标版本时即使 pid/buildId 变化也不能算完成。
  const wrongVersion = { buildId: 'build-new', version: '5.2.0.19', status: 'idle' };
  assert.equal(updateCompleted(wrongVersion, before, before.targetVersion), false);
});

test('三端安装脚本与 daemon 接入统一回执协议、调度与单一路径', () => {
  const apply = read('apply-update.ps1');
  assert.match(apply, /rollbackAttempted = \$RollbackAttempted/);
  assert.match(apply, /\[bool\]\$RollbackAttempted = \$false/);
  assert.match(apply, /-RollbackAttempted \$rollbackAttempted/);

  for (const [name, prefix] of [['apply-update.sh', 'apply'], ['apply-update-linux.sh', 'apply-linux']]) {
    const sh = read(name);
    assert.match(sh, new RegExp('\\[' + prefix + '\\] ATTEMPT \\{'), name + ' 必须写结构化 ATTEMPT 回执');
    assert.match(sh, /"rollbackAttempted":%s/, name + ' 回执必须包含回滚尝试字段');
    assert.match(sh, /CURRENT_STAGE="rollback"/, name + ' 回滚必须切换阶段');
    assert.match(sh, /write_attempt_receipt "done" "done"/, name + ' 成功必须写 done 回执');
  }
  assert.match(read('apply-update-linux.sh'), /rm -f -- "\$ROLLBACK_TAR"/, 'Linux 成功更新后清理回滚包');

  assert.match(daemon, /reconcileUpdateJobOnStartup\(\);/);
  assert.match(daemon, /cleanupCompletedUpdateArtifacts\(\);/);
  assert.match(daemon, /const UPDATE_CHECK_TICK = 10 \* 60 \* 1000;/);
  assert.match(daemon, /const UPDATE_JOB_FILE = path\.join\(UPDATE_DIR, 'job\.json'\);/);
  assert.match(daemon, /phase: inferUpdatePhase\(\)/);
  assert.match(daemon, /downloaded: !!st\.downloaded/);
  assert.doesNotMatch(daemon, /windows-installer-launch|launchWindowsInstaller/, 'Windows 安装只保留 apply-update.ps1 单一路径');
  assert.equal(fs.existsSync(path.join(root, 'windows-installer-launch.js')), false);
  assert.equal(read('profiles.js').includes('windows-installer-launch.js'), false);
});

test('更新成功后关闭更新步骤卡片并把关于页版本同步为新 daemon 版本', () => {
  const src = slice(inject, 'function syncDisplayedVersion(value) {', '// 页面在更新途中');
  const makeNode = () => ({
    style: {},
    textContent: '',
    innerHTML: '',
    _wbsLastLog: 'old',
    _wbsInstallReadyShown: true,
    classList: { removed: [], remove(name) { this.removed.push(name); } },
  });
  const nodes = {
    '#wbs-about-ver': makeNode(),
    '#wbs-update-card': makeNode(),
    '#wbs-update-title': makeNode(),
    '#wbs-update-notes': makeNode(),
    '#wbs-update-btn': makeNode(),
    '#wbs-update-bar': makeNode(),
    '#wbs-update-progress': makeNode(),
    '#wbs-update-check-status': makeNode(),
  };
  const tab = makeNode();
  let pendingCleared = 0;
  const manualVisibility = [];
  const sandbox = {
    String,
    WBS_VERSION: '1.8.0',
    updateInProgress: true,
    aboutPane: { querySelector: (sel) => nodes[sel] || null },
    root: { querySelector: (sel) => (sel === '.wbs-tab[data-tab="about"]' ? tab : null) },
    clearUpdatePending: () => { pendingCleared += 1; },
    showUpdateManualButton: (visible) => manualVisibility.push(visible),
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.helpers = { syncDisplayedVersion, showUpdateSuccess };', sandbox);
  sandbox.helpers.showUpdateSuccess({ version: '1.8.1', daemonVersion: '1.8.1' });
  assert.equal(sandbox.WBS_VERSION, '1.8.1');
  assert.equal(nodes['#wbs-about-ver'].textContent, 'v1.8.1');
  assert.equal(nodes['#wbs-update-check-status'].textContent, '已是最新版本 v1.8.1');
  assert.equal(nodes['#wbs-update-title'].textContent, '更新完成');
  assert.equal(nodes['#wbs-update-notes'].textContent, '已升级到 v1.8.1 当前运行的是新版本');
  assert.equal(nodes['#wbs-update-card'].style.display, 'none', '更新完成后关闭更新步骤卡片');
  assert.equal(nodes['#wbs-update-progress'].style.display, 'none');
  assert.equal(nodes['#wbs-update-progress'].innerHTML, '');
  assert.equal(nodes['#wbs-update-bar'].style.display, 'none');
  assert.equal(sandbox.updateInProgress, false);
  assert.equal(pendingCleared, 1);
  assert.deepEqual(manualVisibility, [false]);
  assert.deepEqual(tab.classList.removed, ['wbs-tab-dot']);
});
