'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const { snapshotSessionDbBeforeDelete, SNAPSHOT_DIR } = require('../../session-db-snapshot.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-snapshot-' + label + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('删前快照：VACUUM INTO 生成单文件，含 WAL 已提交数据且不复制 -shm', (t) => {
  const dir = tempDir(t, 'wal');
  const dbPath = path.join(dir, 'workbuddy.db');
  const writer = new DatabaseSync(dbPath);
  writer.exec('PRAGMA journal_mode = WAL;');
  writer.exec('CREATE TABLE sessions (id TEXT, title TEXT);');
  writer.exec("INSERT INTO sessions VALUES ('s1', '会话一');");
  // 保持写连接打开（模拟客户端常驻、WAL 尚未 checkpoint）。
  t.after(() => { try { writer.close(); } catch (_) {} });
  const logs = [];
  const result = snapshotSessionDbBeforeDelete({ dbPath, ids: ['s1'], log: (line) => logs.push(line) });
  assert.equal(result.ok, true);
  assert.equal(result.path.startsWith(path.join(dir, SNAPSHOT_DIR)), true, '默认放在库同目录 backups/pre-delete');
  const snapFiles = fs.readdirSync(path.join(dir, SNAPSHOT_DIR));
  assert.equal(snapFiles.filter((name) => name.endsWith('.db')).length, 1);
  assert.equal(snapFiles.some((name) => /-wal$|-shm$|\.tmp$/.test(name)), false, '不复制 -wal/-shm，也不留临时文件');
  const snapshot = new DatabaseSync(result.path, { readOnly: true });
  const rows = snapshot.prepare('SELECT id, title FROM sessions').all().map((row) => ({ ...row }));
  snapshot.close();
  assert.deepEqual(rows, [{ id: 's1', title: '会话一' }], '快照必须包含 WAL 中已提交的行');
  assert.ok(logs.some((line) => /删前快照/.test(line)));
  writer.exec("INSERT INTO sessions VALUES ('s2', '快照后新增');");
  writer.close();
  // 独立副本：后续写入不影响已生成的快照。
  const snapshot2 = new DatabaseSync(result.path, { readOnly: true });
  assert.equal(snapshot2.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
  snapshot2.close();
});

test('删前快照：只保留最近 keep 份，旧快照按文件名轮转删除', (t) => {
  const dir = tempDir(t, 'rotate');
  const dbPath = path.join(dir, 'workbuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES (\'s1\');');
  db.close();
  const targetDir = path.join(dir, 'snaps');
  const paths = [];
  for (let i = 0; i < 5; i += 1) {
    const result = snapshotSessionDbBeforeDelete({ dbPath, ids: ['s1'], targetDir, keep: 3, log: () => {} });
    assert.equal(result.ok, true);
    paths.push(result.path);
  }
  const kept = fs.readdirSync(targetDir).filter((name) => /\.db$/.test(name)).sort();
  assert.equal(kept.length, 3, '只留最近 3 份');
  const all = [path.join(targetDir, kept[0]), path.join(targetDir, kept[1]), path.join(targetDir, kept[2])].sort();
  assert.deepEqual(all, paths.slice(-3).sort(), '保留的是最近三次生成的快照');
  for (const file of all) {
    const conn = new DatabaseSync(file, { readOnly: true });
    assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
    conn.close();
  }
});

test('删前快照：失败不抛错、清理临时文件、缺库返回跳过', (t) => {
  const dir = tempDir(t, 'fail');
  const dbPath = path.join(dir, 'workbuddy.db');
  const logs = [];
  assert.equal(snapshotSessionDbBeforeDelete({ dbPath, ids: ['s1'], log: (l) => logs.push(l) }).skipped, true);

  fs.writeFileSync(dbPath, 'not a sqlite database');
  const targetDir = path.join(dir, 'snaps');
  const failed = snapshotSessionDbBeforeDelete({ dbPath, ids: ['s1'], targetDir, log: (l) => logs.push(l) });
  assert.equal(failed.ok, false, '损坏库不能抛错阻塞删除');
  assert.ok(logs.some((line) => /删前快照失败，继续删除/.test(line)));
  assert.deepEqual(fs.readdirSync(targetDir), [], '失败后不能留下半截 .tmp 或 .db');
});

test('删前快照：同一毫秒内多次生成也不互相覆盖', (t) => {
  const dir = tempDir(t, 'unique');
  const dbPath = path.join(dir, 'workbuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE sessions (id TEXT);');
  db.close();
  const targetDir = path.join(dir, 'snaps');
  const first = snapshotSessionDbBeforeDelete({ dbPath, ids: ['a'], targetDir, keep: 10, log: () => {} });
  const second = snapshotSessionDbBeforeDelete({ dbPath, ids: ['b'], targetDir, keep: 10, log: () => {} });
  assert.equal(first.ok && second.ok, true);
  assert.notEqual(first.path, second.path, '文件名带毫秒与随机后缀');
  assert.equal(fs.readdirSync(targetDir).filter((name) => /\.db$/.test(name)).length, 2);
});
