'use strict';
// 会话操作事务层：预检、日志、隔离区、逆序补偿与恢复锁的行为锁。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ops = require('../../session-ops.js');
const quarantine = require('../../session-quarantine.js');

function tempDir(t, label = 'ops') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-' + label + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function failWith(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function commitFailureFixture(t, label) {
  const dir = tempDir(t, label);
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  op.beginApply();
  op.recordRows('sessions', [{ id: 's1' }]);
  const journalFile = path.join(ops.opsDir(dir), 'op-' + op.id + '.json');
  const original = { renameSync: fs.renameSync, rmSync: fs.rmSync };
  fs.renameSync = function (from, to) {
    if (path.resolve(String(to)) === path.resolve(journalFile)) throw failWith('EIO');
    return original.renameSync.apply(fs, arguments);
  };
  fs.rmSync = function (target, options) {
    if (path.resolve(String(target)) === path.resolve(journalFile)) throw failWith('EBUSY');
    return original.rmSync.call(fs, target, options);
  };
  let result;
  try { result = op.commit(); } finally { fs.renameSync = original.renameSync; fs.rmSync = original.rmSync; }
  return { dir, op, journalFile, result };
}

test('预检：缺列或表缺失拒绝，目录可写检查不留临时文件，恢复锁阻断写入', async t => {
  const query = async (sql) => (sql.includes('sessions') ? [{ name: 'id' }, { name: 'user_id' }] : []);
  const bad = await ops.checkTableColumns(query, 'sessions', ['id', 'space_id']);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /space_id/);
  assert.equal((await ops.checkTableColumns(query, 'sessions', ['id', 'user_id'])).ok, true);
  assert.match((await ops.checkTableColumns(async () => [], 'spaces', ['id'])).error, /客户端版本可能已变化/);

  const dir = tempDir(t, 'preflight');
  assert.equal((await ops.checkWritableDir(path.join(dir, 'sub'))).ok, false, '预检不能创建目录');
  assert.equal(fs.existsSync(path.join(dir, 'sub')), false);
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.equal((await ops.checkWritableDir(path.join(dir, 'sub'))).ok, true);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'sub')), [], '预检后不能残留 probe 文件');
  fs.writeFileSync(path.join(dir, 'not-a-dir'), 'x');
  assert.equal((await ops.checkWritableDir(path.join(dir, 'not-a-dir'))).ok, false);

  assert.equal(ops.checkNoRecoveryLock(dir).ok, true);
  ops.writeRecovery(dir, { opId: 'op-12345678', kind: 'delete', error: '回滚未完成' });
  assert.match(ops.checkNoRecoveryLock(dir).error, /回滚未完成/);
  ops.clearRecovery(dir);
  assert.equal(ops.checkNoRecoveryLock(dir).ok, true);
});

test('提交后清日志：删除类保留隔离区到保留期，非删除操作立即清，清理失败不抛错', async t => {
  const dir = tempDir(t, 'commit');
  const del = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除 2 个会话', retainMs: 24 * 3600 * 1000 });
  fs.mkdirSync(del.dir, { recursive: true });
  fs.writeFileSync(path.join(del.dir, 'moved.bin'), 'x');
  del.beginApply();
  del.recordRows('sessions', [{ id: 's1', user_id: 'u1' }]);
  assert.equal(del.commit().ok, true);
  assert.equal(ops.listJournals(dir).length, 0);
  assert.equal(fs.existsSync(del.dir), true, '删除类保留隔离区');
  assert.equal(ops.pruneQuarantine(dir, { retainMs: 24 * 3600 * 1000 }).kept, 1);
  assert.equal(ops.pruneQuarantine(dir, { retainMs: 24 * 3600 * 1000, now: Date.now() + 25 * 3600 * 1000 }).removed, 1);
  assert.equal(fs.existsSync(del.dir), false);

  const dir2 = tempDir(t, 'commit-sync');
  const sync = ops.createOperation({ dataDir: dir2, kind: 'sync', title: '同步会话' });
  fs.mkdirSync(sync.dir, { recursive: true });
  fs.writeFileSync(path.join(sync.dir, 'tmp.bin'), 'x');
  sync.beginApply();
  sync.commit();
  assert.deepEqual([fs.existsSync(sync.dir), fs.existsSync(ops.lastDeletePath(dir2))], [false, false], '非删除操作不占隔离区');

  const cleanupFail = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除', retainMs: 3600000 });
  cleanupFail.beginApply();
  cleanupFail.recordRows('sessions', [{ id: 's1' }]);
  const lastDeleteName = path.basename(ops.lastDeletePath(dir));
  const originalRename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (path.basename(String(to)) === lastDeleteName) throw failWith('EIO');
    return originalRename.apply(fs, arguments);
  };
  let failedCleanup;
  try { failedCleanup = cleanupFail.commit(); } finally { fs.renameSync = originalRename; }
  assert.deepEqual([failedCleanup.ok, failedCleanup.warnings.length > 0, ops.listJournals(dir).length], [true, true, 0], '清理失败不掩盖提交结果');
});

test('回滚按逆序补偿，搬运前先落日志，失败落锁且重试成功后清锁', async t => {
  const dir = tempDir(t, 'rollback');
  const dataRoot = tempDir(t, 'data');
  const order = [];
  const op = ops.createOperation({ dataDir: dir, kind: 'sync', title: '工作区同步' });
  op.beginApply();
  op.recordRows('sessions', [{ id: 'old-1', user_id: 'u1' }]);
  op.recordCreated('sessions', 'new-1', true);
  await op.stageSessionFiles('old-1', async (id, target) => {
    const entry = ops.listJournals(dir)[0].entries.find((item) => item.t === 'files-out' && item.id === 'old-1');
    assert.ok(entry, '移动前必须先持久化 files-out');
    fs.mkdirSync(path.join(target, 'projects', 'p1'), { recursive: true });
    fs.writeFileSync(path.join(target, 'projects', 'p1', 'old-1.jsonl'), 'body');
    return ['projects/p1/old-1.jsonl'];
  });
  const result = await op.rollback({
    removeCreated: async (table, id) => order.push('created:' + id),
    removeSessionFiles: async (id) => order.push('files:' + id),
    deleteRows: async (table, rows) => order.push('rows:' + rows.length),
    restoreFiles: async (id, from) => {
      order.push('restore:' + id);
      const restored = quarantine.restoreQuarantinedFiles(from, dataRoot);
      if (restored.failed) throw new Error('隔离区搬回失败');
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['restore:old-1', 'created:new-1', 'files:new-1', 'rows:1']);
  assert.equal(fs.readFileSync(path.join(dataRoot, 'projects', 'p1', 'old-1.jsonl'), 'utf8'), 'body');

  const dir2 = tempDir(t, 'rollback-fail');
  const failing = ops.createOperation({ dataDir: dir2, kind: 'delete', title: '删除工作区' });
  failing.beginApply();
  failing.recordRows('sessions', [{ id: 's1' }]);
  failing.recordCreated('sessions', 'new-1', false);
  let reached = false;
  const failed = await failing.rollback({
    removeCreated: async () => { throw new Error('数据库被官方客户端占用'); },
    deleteRows: async () => { reached = true; },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.failures[0].error, /占用/);
  assert.equal(reached, false, '失败后不再继续后面的步骤');
  assert.match(ops.readRecovery(dir2).error, /回滚未完成/);
  assert.equal(ops.listJournals(dir2)[0].stage, ops.STAGES.RECOVERY_REQUIRED);
  assert.equal((await ops.recoverOperation(dir2, { deleteRows: async () => {} })).ok, true);
  assert.deepEqual([ops.readRecovery(dir2), ops.listJournals(dir2).length], [null, 0]);
});

test('启动检查：APPLYING 进入恢复，空 PREPARED 清掉，带步骤 PREPARED 转恢复并重建旧锁', async t => {
  const dir = tempDir(t, 'inspect');
  const active = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除' });
  active.beginApply(); active.recordRows('sessions', [{ id: 's1' }]);
  const empty = ops.createOperation({ dataDir: dir, kind: 'sync', title: '同步' });
  const prepared = ops.createOperation({ dataDir: dir, kind: 'delete', title: '带步骤' });
  prepared.recordRows('sessions', [{ id: 's2' }]);
  ops.writeRecovery(dir, { opId: '11111111-1111-1111-1111-111111111111', kind: 'delete', error: '旧锁' });
  const inspection = ops.inspectPending(dir);
  const lock = ops.readRecovery(dir);
  assert.equal(inspection.pending.length, 2);
  assert.equal(ops.listJournals(dir).some((j) => j.id === empty.id), false, '空 PREPARED 直接清掉');
  assert.equal(inspection.recovery.stage, lock.stage);
  assert.ok(inspection.pending.some((j) => j.id === lock.opId), '旧锁应重建到仍存在的 pending 日志');
  assert.equal(ops.listJournals(dir).find((j) => j.id === prepared.id).stage, ops.STAGES.RECOVERY_REQUIRED);
});

test('恢复：opId 不存在时回退 pending，失败不清锁，成功后锁推进到下一份', async t => {
  const dir = tempDir(t, 'multi');
  const first = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除 1' });
  first.beginApply(); first.recordRows('sessions', [{ id: 's1' }]);
  const second = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除 2' });
  second.beginApply(); second.recordRows('sessions', [{ id: 's2' }]);
  const inspection = ops.inspectPending(dir);
  assert.equal(inspection.pending.length, 2);
  const lockId = ops.readRecovery(dir).opId;
  const other = inspection.pending.find((j) => j.id !== lockId);
  const missing = '99999999-9999-9999-9999-999999999999';
  const failed = await ops.recoverOperation(dir, { deleteRows: async () => { throw new Error('仍被占用'); } }, missing);
  assert.equal(failed.ok, false);
  assert.ok(ops.readRecovery(dir), '回滚未完成时不能清锁');
  const retried = await ops.recoverOperation(dir, { deleteRows: async () => {} }, missing);
  assert.equal(retried.ok, true);
  assert.equal(retried.opId, lockId, '缺失 opId 时回退恢复 pending 日志');
  assert.equal(ops.listJournals(dir).some((j) => j.id === lockId), false);
  const lockAfter = ops.readRecovery(dir);
  assert.equal(lockAfter.opId, other.id, '锁推进到下一份 pending 日志');
  assert.equal((await ops.recoverOperation(dir, { deleteRows: async () => {} }, lockAfter.opId)).ok, true);
  assert.deepEqual([ops.readRecovery(dir), ops.listJournals(dir).length], [null, 0]);
});

test('已提交事务不会被残留旧日志回滚', async t => {
  const { dir, journalFile, result } = commitFailureFixture(t, 'committed');
  assert.deepEqual([result.ok, result.journalPending, fs.existsSync(journalFile)], [true, true, true]);
  let rolledBack = false;
  assert.equal(ops.inspectPending(dir).pending.length, 0, '已提交事务不得进入待恢复');
  assert.equal(fs.existsSync(journalFile), false, '残留旧日志应被清理');
  await ops.recoverOperation(dir, { deleteRows: async () => { rolledBack = true; } });
  assert.equal(rolledBack, false);
  const direct = commitFailureFixture(t, 'rollback-committed');
  const rolled = await ops.rollbackJournal(direct.dir, ops.listJournals(direct.dir)[0], { deleteRows: async () => { rolledBack = true; } });
  assert.deepEqual([rolled.skippedCommitted, rolledBack, fs.existsSync(direct.journalFile)], [true, false, false]);
  const byId = commitFailureFixture(t, 'recover-committed');
  const recovered = await ops.recoverOperation(byId.dir, { deleteRows: async () => { rolledBack = true; } }, byId.op.id);
  assert.deepEqual([recovered.skippedCommitted, rolledBack, fs.existsSync(byId.journalFile)], [true, false, false]);
});

test('损坏的恢复锁与操作日志都 fail-closed 阻断写入', async t => {
  const dir = tempDir(t, 'corrupt-lock');
  assert.deepEqual([ops.readRecovery(dir), fs.existsSync(ops.opsDir(dir)), ops.checkNoRecoveryLock(dir).ok], [null, false, true]);
  fs.mkdirSync(ops.opsDir(dir), { recursive: true });
  fs.writeFileSync(path.join(ops.opsDir(dir), 'recovery.json'), '{broken');
  assert.ok(ops.readRecovery(dir).corrupted, '损坏锁不能当成无锁');
  assert.equal(ops.checkNoRecoveryLock(dir).ok, false);
  const dir2 = tempDir(t, 'corrupt-journal');
  fs.mkdirSync(ops.opsDir(dir2), { recursive: true });
  fs.writeFileSync(path.join(ops.opsDir(dir2), 'op-12345678-abcd.json'), '{oops');
  assert.throws(() => ops.listJournals(dir2), /损坏或不可读/);
  assert.equal(ops.checkNoRecoveryLock(dir2).ok, false);
  const inspected = ops.inspectPending(dir2);
  assert.deepEqual([inspected.pending.length, inspected.errors.length, !!inspected.recovery], [0, 1, true]);
});

test('隔离区已有同名条目时必须内容一致才清理源文件，否则保留源锚点', t => {
  const root = tempDir(t, 'quarantine');
  const dataRoot = path.join(root, 'data');
  const id = 'session-1';
  const rel = path.join('projects', 'p1', id + '.jsonl');
  const source = path.join(dataRoot, rel);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'source-body');
  const dest = path.join(root, 'quarantine', 'op1', id);
  const destFile = path.join(dest, rel);
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, 'short');
  assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest), /内容不一致/);
  assert.equal(fs.existsSync(source), true);
  fs.writeFileSync(destFile, 'other-body!');
  assert.equal(fs.statSync(destFile).size, fs.statSync(source).size);
  assert.throws(() => quarantine.quarantineSessionFiles(dataRoot, id, dest), /内容不一致/, '同尺寸不同内容也必须保留源');
  assert.equal(fs.readFileSync(destFile, 'utf8'), 'other-body!');
  fs.writeFileSync(destFile, 'source-body');
  assert.equal(quarantine.quarantineSessionFiles(dataRoot, id, dest).length, 1);
  assert.equal(fs.existsSync(source), false, '内容一致才清源');
});
