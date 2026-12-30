'use strict';
// 共享池恢复链安全边界：中断状态结构化、失败保留 undo/标记、主库替换后只读缓存失效。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { recoverInterruptedRestore, restoreSharedPoolState, readRestoreMarker, mergeRestoredSharedPoolMeta } = require('../../shared-session-pool.js');
const { createSessionDb, invalidateReadCache } = require('../../session-db.js');
const sharedPoolJournal = require('../../shared-pool-journal.js');
const lib = require('../../lib.js');

let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* 老版本 Node 跳过 */ }
const hasNodeSqlite = !!(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function');
const skip = !hasNodeSqlite;
const MARKER = '.shared-pool-restore-inflight.json';
const UNDO = '.shared-restore-undo-';
const DB = 'workbuddy.db';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-restore-safety-'));
  t.after(() => { invalidateReadCache(); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}
function writeDb(file, value) {
  const db = new nodeSqlite.DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally { db.close(); }
}
function readDb(file) {
  const db = new nodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT v FROM t ORDER BY rowid').get();
    return row ? String(row.v) : '';
  } finally { db.close(); }
}
function addUndo(root, stamp, value) {
  const dir = path.join(root, UNDO + process.pid + '-' + stamp);
  fs.mkdirSync(dir);
  writeDb(path.join(dir, DB), value);
  return dir;
}
function writeMarker(root, undoDir, pid = 0) {
  const file = path.join(root, MARKER);
  fs.writeFileSync(file, JSON.stringify({ dbFileName: DB, sessionDbPath: path.join(root, DB), startedAt: new Date().toISOString(), pid, undoDir }));
  return file;
}
function makeBackup(root, value) {
  const dir = path.join(root, 'shared-pool-backup');
  fs.mkdirSync(dir, { recursive: true });
  writeDb(path.join(dir, DB), value);
  fs.writeFileSync(path.join(dir, 'meta.json'), '{}\n');
  return dir;
}
function undoDirs(root) { return fs.readdirSync(root).filter((name) => name.startsWith(UNDO)); }
function countingSessionDb(dbPath) {
  const stats = { reads: 0 };
  const counting = {
    DatabaseSync: class extends nodeSqlite.DatabaseSync {
      constructor(...args) { super(...args); if (args[1] && args[1].readOnly) stats.reads += 1; }
    },
  };
  return { db: createSessionDb({ dbPath: () => dbPath, nodeSqlite: counting }), stats };
}
function locked(root, fn) {
  const locker = new nodeSqlite.DatabaseSync(path.join(root, DB));
  try { locker.exec('BEGIN EXCLUSIVE'); return fn(); } finally { try { locker.exec('ROLLBACK'); } catch (_) {} locker.close(); }
}

test('上次恢复属于存活进程时阻断并保留现场', { skip }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB);
  writeDb(liveDb, 'live-data');
  const undoDir = addUndo(root, '1000', 'undo-data');
  const markerPath = writeMarker(root, undoDir, process.ppid);
  assert.ok(readRestoreMarker(root), '标记必须可读');
  const result = recoverInterruptedRestore(root);
  assert.deepEqual([result.recovered, result.reason, result.blocked], [false, 'in-progress', true]);
  assert.equal(readDb(liveDb), 'live-data', '不能抢走别人的 undo 快照');
  assert.ok(fs.existsSync(markerPath) && fs.existsSync(undoDir), '阻断时标记与 undo 都保留');
});
test('主库被占用时返回 db-locked，恢复备份失败关闭且不改库', { skip }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB);
  writeDb(liveDb, 'live-data');
  const undoDir = addUndo(root, '4000', 'undo-data');
  writeMarker(root, undoDir);
  const backupDir = makeBackup(root, 'backup-data');
  const { result, failure } = locked(root, () => {
    let failure = null;
    try { restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir }); } catch (error) { failure = error; }
    return { result: recoverInterruptedRestore(root), failure };
  });
  assert.deepEqual([result.recovered, result.reason, result.blocked], [false, 'db-locked', true]);
  assert.ok(failure, '上次恢复不可继续时必须失败关闭');
  assert.equal(failure.code, 'ERESTOREINTERRUPTED');
  assert.deepEqual([failure.reason, failure.restoreInterrupted, failure.status, failure.retryable], ['db-locked', true, 409, true]);
  assert.equal(readDb(liveDb), 'live-data');
  assert.equal(readDb(path.join(backupDir, DB)), 'backup-data', '备份本身不能被破坏');
});
test('undo 快照丢失时返回 undo-missing，用户主动恢复仍可继续并带回原因', { skip }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB);
  writeDb(liveDb, 'live-data');
  const markerPath = writeMarker(root, path.join(root, UNDO + 'missing'));
  const result = recoverInterruptedRestore(root);
  assert.deepEqual([result.recovered, result.reason, result.blocked], [false, 'undo-missing', false]);
  assert.ok(fs.existsSync(markerPath), '无法处理的标记必须保留');
  const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir: makeBackup(root, 'backup-data') });
  assert.equal(readDb(liveDb), 'backup-data');
  assert.equal(restored.dir, path.join(root, 'shared-pool-backup'));
  assert.equal(restored.backupDir, undefined);
  assert.equal(restored.interruptedRestore && restored.interruptedRestore.reason, 'undo-missing', '中断原因带回调用方');
  assert.equal(fs.existsSync(markerPath), false, '本次恢复成功后标记必须清除');
});
test('正常覆盖成功后清理 undo 快照与中断标记', { skip }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB);
  writeDb(liveDb, 'live-data');
  const restored = restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir: makeBackup(root, 'backup-data') });
  assert.equal(restored.interruptedRestore, null, '没有未完成恢复时不报告中断');
  assert.equal(readDb(liveDb), 'backup-data');
  assert.equal(fs.existsSync(path.join(root, MARKER)), false);
  assert.deepEqual(undoDirs(root), []);
});
test('完整性校验失败时保留 undo 与标记，下次启动仍能回滚', { skip }, (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB);
  writeDb(liveDb, 'live-data');
  const backupDir = makeBackup(root, 'backup-data');
  const fsOps = {
    copyFileSync: (source, target) => {
      if (path.resolve(target) === path.resolve(liveDb)) { fs.writeFileSync(target, 'half-written-garbage'); return; }
      fs.copyFileSync(source, target);
    },
  };
  let failure = null;
  try { restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir, fsOps }); } catch (error) { failure = error; }
  assert.ok(failure, '校验失败必须失败关闭');
  assert.deepEqual([failure.code, failure.sessionDbPath, failure.retryable], ['ERESTOREINCOMPLETE', liveDb, false]);
  assert.equal(undoDirs(root).length, 1, '校验失败保留 undo 快照');
  const markerPath = path.join(root, MARKER);
  assert.ok(fs.existsSync(markerPath), '校验失败保留中断标记');
  const recovery = recoverInterruptedRestore(root);
  assert.equal(recovery.recovered, true);
  assert.equal(readDb(liveDb), 'live-data', '回滚必须恢复覆盖前的数据');
  assert.equal(fs.existsSync(markerPath), false);
  assert.deepEqual(undoDirs(root), []);
});
test('覆盖与中断回滚后都失效只读连接缓存，复用连接读到新数据', { skip }, async (t) => {
  const root = tempRoot(t);
  const liveDb = path.join(root, DB);
  writeDb(liveDb, 'live-data');
  const { db, stats } = countingSessionDb(liveDb);
  const read = async () => (await db.all('SELECT v FROM t ORDER BY rowid;'))[0].v;
  assert.equal(await read(), 'live-data');
  assert.equal(await read(), 'live-data');
  assert.equal(stats.reads, 1, '同一路径复用只读连接');
  restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDb, backupDir: makeBackup(root, 'backup-data') });
  assert.equal(await read(), 'backup-data', '恢复后必须失效只读连接缓存');
  assert.equal(stats.reads, 2);
  const undoDir = addUndo(root, '5000', 'undo-data');
  const markerPath = writeMarker(root, undoDir);
  fs.truncateSync(liveDb, 0);
  assert.equal(recoverInterruptedRestore(root).recovered, true);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(await read(), 'undo-data', '回滚写回主库后同样失效缓存');
  assert.equal(stats.reads, 3, '回滚后重建只读连接');
});
test('恢复 meta 后即使 mtime 与大小不变也立即失效自动同步配置缓存', (t) => {
  const root = tempRoot(t);
  const metaPath = path.join(root, 'meta.json');
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] });
  const initial = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  mergeRestoredSharedPoolMeta(metaPath, { autoCopy: initial.autoCopy }, { enabled: false });
  const initialStat = fs.statSync(metaPath);
  fs.utimesSync(metaPath, initialStat.atime, new Date(Math.trunc(initialStat.mtimeMs)));
  assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-a'], '建立旧配置缓存');
  const before = fs.statSync(metaPath);
  const current = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  mergeRestoredSharedPoolMeta(metaPath, {
    autoCopy: { ...current.autoCopy, targets: { ...current.autoCopy.targets, default: ['uid-b'] } },
  }, { enabled: false });
  fs.utimesSync(metaPath, before.atime, new Date(Math.trunc(before.mtimeMs)));
  const after = fs.statSync(metaPath);
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs], '前提是文件大小与 mtime 相同');
  assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-b'], '恢复写入必须主动失效缓存');
});
test('前端可补回阶段与共享池 journal 真实阶段枚举同口径，不含 PLANNED', () => {
  const { STAGES } = sharedPoolJournal;
  const repairable = ['PREPARED', 'APPLYING', 'DB_COMMITTED', 'ROLLBACK_REQUIRED', 'RECOVERY_REQUIRED'];
  assert.ok(repairable.every((stage) => STAGES.includes(stage)), 'journal 必须包含可补回阶段');
  assert.equal(STAGES.includes('PLANNED'), false, 'journal 从未定义 PLANNED 阶段');
  const inject = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8');
  const start = inject.indexOf('function updateSharedPoolNotice()');
  assert.ok(start > 0);
  const match = /var\s+repairable\s*=\s*([^;]+);/.exec(inject.slice(start, start + 1800));
  assert.ok(match, '必须能定位 repairable 阶段判定');
  const stages = Array.from(new Set(Array.from(match[1].matchAll(/stage\s*===\s*'([A-Z_]+)'/g)).map((item) => item[1]))).sort();
  assert.deepEqual(stages, repairable.slice().sort(), '可补回阶段必须与真实枚举一致');
  assert.equal(stages.includes('PLANNED'), false);
});
