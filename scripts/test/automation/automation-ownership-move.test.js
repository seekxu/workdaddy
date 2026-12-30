'use strict';
// 共享会话池切号：任务只转移归属不复制；临时切号不改归属，恢复后仍可见可调度。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readAutomations, writeAutomations, validateTask } = require('../../automation.js');
const { ACCOUNT_SCOPE_KEY, moveAutomationsToAccount, syncAutomationsToAccount, taskVisibleToAccount, selectScheduledTaskAccount } = require('../../automation-account-sync.js');

function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-automation-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function seed(dataDir) {
  const task = (id, name, extra) => validateTask({ id, name, enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [], ...extra });
  writeAutomations(dataDir, [
    task('task_old', '旧账号任务', { enabled: false, trigger: { type: 'pageReady' }, schedule: { type: 'daily', time: '09:00' }, lastRunAt: 1700000000123, history: [{ at: 1, ok: true }], [ACCOUNT_SCOPE_KEY]: ['uid-old'] }),
    task('task_shared', '双账号任务', { trigger: { type: 'pageLoaded' }, schedule: { type: 'daily', time: '08:00' }, [ACCOUNT_SCOPE_KEY]: ['uid-old', 'uid-new'] }),
    task('task_global', '全局任务', { schedule: { type: 'daily', time: '10:00' } }),
    task('task_new', '新账号任务', { [ACCOUNT_SCOPE_KEY]: ['uid-new'] }),
  ]);
}
function withoutScope(task) {
  const { [ACCOUNT_SCOPE_KEY]: scope, ...rest } = task;
  return rest;
}
const daemonSource = () => fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

test('切号移动任务归属只改范围，id、状态与历史原样保留', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  const before = readAutomations(dataDir);
  assert.deepEqual([moveAutomationsToAccount(dataDir, '').moved, readAutomations(dataDir)], [0, before], '缺少目标账号时不改动');
  const result = moveAutomationsToAccount(dataDir, 'uid-new');
  assert.deepEqual([result.moved, result.total], [2, 4]);
  const after = readAutomations(dataDir);
  assert.deepEqual(after.map((task) => task.id), before.map((task) => task.id));
  const byId = new Map(after.map((task) => [task.id, task]));
  for (const task of before) {
    const next = byId.get(task.id);
    assert.ok(next, task.id);
    const scope = task[ACCOUNT_SCOPE_KEY];
    assert.deepEqual(next[ACCOUNT_SCOPE_KEY], scope && scope.length ? ['uid-new'] : undefined, task.id);
    assert.deepEqual(withoutScope(next), withoutScope(task), task.id);
  }
});
test('重复切号幂等，后续同步不新增任务也不改回归属', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  moveAutomationsToAccount(dataDir, 'uid-new');
  const once = readAutomations(dataDir);
  assert.equal(moveAutomationsToAccount(dataDir, 'uid-new').moved, 0);
  assert.deepEqual(readAutomations(dataDir), once);
  const first = syncAutomationsToAccount(dataDir, 'uid-old', 'uid-new');
  const second = syncAutomationsToAccount(dataDir, 'uid-old', 'uid-new');
  assert.deepEqual([first.copied, first.skipped, second.copied], [1, 0, 0]);
  const synced = readAutomations(dataDir);
  assert.equal(synced.length, once.length);
  assert.equal(new Set(synced.map((task) => task.id)).size, synced.length);
  assert.deepEqual(synced.find((task) => task.id === 'task_old')[ACCOUNT_SCOPE_KEY], ['uid-new']);
});
function nativeSwitchTail() {
  const source = daemonSource();
  const start = source.indexOf('// 按账号范围临时切号（skipSessionMigration）');
  const end = source.indexOf('return {', start);
  assert.ok(start > 0 && end > start, '原生分支必须可定位');
  return source.slice(start, end);
}
function runNativeSwitchTail(tail, options) {
  const migrated = [];
  const sandbox = { options, uid: 'uid-temp', migrateAutomationOwnership: (uid) => migrated.push(uid), noteAccountSwitchWatermark: () => {}, switchStartedAt: Date.now() };
  vm.createContext(sandbox);
  vm.runInContext('(function (options, uid, migrateAutomationOwnership, noteAccountSwitchWatermark, switchStartedAt) {\n' + tail + '\n})(options, uid, migrateAutomationOwnership, noteAccountSwitchWatermark, switchStartedAt);', sandbox);
  return migrated;
}
test('临时切号不迁移任务归属，显式切号才迁移', () => {
  const tail = nativeSwitchTail();
  assert.deepEqual(runNativeSwitchTail(tail, { skipSessionMigration: true }), []);
  assert.deepEqual(runNativeSwitchTail(tail, {}), ['uid-temp']);
});
test('账号上下文未知时临时切号不改归属，恢复后原账号仍可见可调度', (t) => {
  const dataDir = temporaryDataDir(t);
  seed(dataDir);
  const task = readAutomations(dataDir).find((item) => item.id === 'task_old');
  assert.deepEqual(task[ACCOUNT_SCOPE_KEY], ['uid-old']);
  const decision = selectScheduledTaskAccount(task, '', [{ uid: 'uid-old', authValid: true, isPrimary: true }]);
  assert.deepEqual([decision.uid, decision.switched, decision.reason], ['uid-old', true, 'account-context-unknown']);
  const after = readAutomations(dataDir).find((item) => item.id === 'task_old');
  assert.deepEqual(after[ACCOUNT_SCOPE_KEY], ['uid-old']);
  assert.deepEqual([taskVisibleToAccount(after, 'uid-old'), taskVisibleToAccount(after, 'uid-temp')], [true, false]);
  const restored = selectScheduledTaskAccount(after, 'uid-old', []);
  assert.deepEqual([restored.uid, restored.switched, restored.reason], ['uid-old', false, '']);
});
test('daemon 仅在共享池开启且非临时切号时迁移任务归属', () => {
  const source = daemonSource();
  const helper = source.match(/function migrateAutomationOwnership\(targetUid\) \{[\s\S]*?\n\}/);
  assert.ok(helper, 'migrateAutomationOwnership 必须存在');
  assert.match(helper[0], /if \(!sharedSessionPoolEnabled\(\)\) return null;/);
  assert.match(helper[0], /moveAutomationsToAccount\(DATA_DIR, targetUid\)/);
  assert.equal((source.match(/migrateAutomationOwnership\(uid\);/g) || []).length, 3);
});
