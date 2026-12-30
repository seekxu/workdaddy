'use strict';
// 增量会话同步：追加只写增量、前缀变化回退重写、失败回滚不截断官方追加，崩溃可恢复。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const sessionSync = require('../../session-sync');
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-incremental-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const record = (sessionId, role, content) => JSON.stringify({ type: 'message', sessionId, message: { role, content } }) + '\n';
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const snap = (root, id) => sessionSync.readSnapshotAsync(root, id, ['source', 'target'], null);
const backupDirs = (backupRoot) => fs.readdirSync(backupRoot).filter((name) => name.startsWith('sync-'));
async function initialCopy(t) {
  const root = tempRoot(t);
  const transcriptFile = path.join(root, 'projects', 'p1', 'source.jsonl');
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  fs.writeFileSync(transcriptFile, record('source', 'user', 'hello') + record('source', 'assistant', 'hi there'));
  const backupRoot = path.join(root, 'backups');
  const result = await sessionSync.applySnapshotAsync(await snap(root, 'source'), await snap(root, 'target'), { backupRoot });
  const targetFile = path.join(root, 'projects', 'p1', 'target.jsonl');
  assert.deepEqual([result.copied, fs.existsSync(targetFile)], [1, true]);
  return { root, transcriptFile, targetFile, backupRoot };
}
test('长会话追加只写增量字节且不复制整份备份', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  const beforeSize = fs.statSync(targetFile).size;
  const appended = record('source', 'user', 'x'.repeat(200 * 1024));
  fs.appendFileSync(transcriptFile, appended);
  const progress = []; let journal = null;
  const result = await sessionSync.applySnapshotAsync(await snap(root, 'source'), await snap(root, 'target'), {
    backupRoot, onProgress: (event) => progress.push(event),
    commit: async () => {
      const dirs = backupDirs(backupRoot), backup = path.join(backupRoot, dirs[0]);
      assert.equal(dirs.length, 1);
      assert.equal(fs.existsSync(path.join(backup, 'files')), false, '追加同步不复制整份备份');
      journal = JSON.parse(fs.readFileSync(path.join(backup, 'journal.json'), 'utf8'));
    },
  });
  const delta = Buffer.byteLength(appended);
  assert.equal(fs.statSync(targetFile).size, beforeSize + delta);
  assert.deepEqual([result.copiedBytes, progress[0].bytes], [delta, delta]);
  assert.deepEqual([journal.changes[0].appendFrom, journal.files], [beforeSize, []]);
  assert.equal(fs.readdirSync(backupRoot).length, 0);
  const lines = fs.readFileSync(targetFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual([lines.length, lines[2].sessionId, lines[2].message.content], [3, 'target', 'x'.repeat(200 * 1024)]);
  assert.equal(sessionSync.compareSnapshots(await snap(root, 'source'), await snap(root, 'target')).kind, 'equal');
});
test('旧目标不是新内容前缀时回退整文件重写并保留旧文件备份', async (t) => {
  const first = await initialCopy(t); let backupFiles = 0;
  fs.appendFileSync(first.transcriptFile, record('source', 'assistant', 'next'));
  fs.appendFileSync(first.targetFile, '\n');
  const rewritten = await sessionSync.applySnapshotAsync(await snap(first.root, 'source'), await snap(first.root, 'target'), {
    backupRoot: first.backupRoot,
    commit: async () => {
      const filesDir = path.join(first.backupRoot, backupDirs(first.backupRoot)[0], 'files');
      if (fs.existsSync(filesDir)) backupFiles = fs.readdirSync(filesDir, { recursive: true }).length;
    },
  });
  const expected = record('target', 'user', 'hello') + record('target', 'assistant', 'hi there') + record('target', 'assistant', 'next');
  assert.equal(fs.readFileSync(first.targetFile, 'utf8'), expected);
  assert.equal(rewritten.copiedBytes, Buffer.byteLength(expected));
  assert.ok(backupFiles > 0, '回退路径保留旧文件备份');
});
test('提交失败时追加按旧前缀截断回滚，官方追加不被截断', async (t) => {
  const first = await initialCopy(t), original = fs.readFileSync(first.targetFile);
  fs.appendFileSync(first.transcriptFile, record('source', 'assistant', 'appended before failure'));
  await assert.rejects(
    async () => sessionSync.applySnapshotAsync(await snap(first.root, 'source'), await snap(first.root, 'target'), {
      backupRoot: first.backupRoot, commit: async () => { throw new Error('commit boom'); },
    }),
    /commit boom/
  );
  assert.deepEqual(fs.readFileSync(first.targetFile), original);
  assert.equal(fs.readdirSync(first.backupRoot).length, 0);
  const targetNow = await snap(first.root, 'target');
  assert.equal(targetNow.files.get(targetNow.transcriptKey).hash, sha256(original));
  const second = await initialCopy(t), original2 = fs.readFileSync(second.targetFile);
  const official = record('target', 'assistant', 'official later');
  fs.appendFileSync(second.transcriptFile, record('source', 'assistant', 'from sync'));
  await assert.rejects(
    async () => sessionSync.applySnapshotAsync(await snap(second.root, 'source'), await snap(second.root, 'target'), {
      backupRoot: second.backupRoot,
      commit: async () => { fs.appendFileSync(second.targetFile, official); throw new Error('official append failed'); },
    }),
    /official append failed/
  );
  const expected = Buffer.concat([original2, Buffer.from(record('target', 'assistant', 'from sync')), Buffer.from(official)]);
  assert.deepEqual(fs.readFileSync(second.targetFile), expected, '官方追加的字节不能被截断');
  const backups = backupDirs(second.backupRoot);
  assert.equal(backups.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(second.backupRoot, backups[0], 'journal.json'), 'utf8')).status, 'recovery-needed');
});
test('启动恢复截断半截追加，旧前缀被改写时保留并标记 recovery-needed', async (t) => {
  const writeJournal = (backupRoot, change) => {
    const backup = path.join(backupRoot, 'sync-crashed');
    fs.mkdirSync(backup, { recursive: true });
    const journalFile = path.join(backup, 'journal.json');
    fs.writeFileSync(journalFile, JSON.stringify({
      version: 1, sourceId: 'source', targetId: 'target', status: 'prepared', files: [],
      changes: [{ relative: 'projects/p1/target.jsonl', hash: 'deadbeef', ...change }],
    }));
    return { backup, journalFile };
  };
  const first = await initialCopy(t), original = fs.readFileSync(first.targetFile);
  fs.appendFileSync(first.targetFile, '{"type":"message","partial":true'); const stat = fs.statSync(first.targetFile);
  writeJournal(first.backupRoot, { appendFrom: original.length, oldHash: sha256(original), oldMode: stat.mode & 0o777, oldMtimeMs: stat.mtimeMs });
  assert.deepEqual(sessionSync.recoverSyncBackups(first.backupRoot, { targetRoot: first.root }), { recovered: 1, retained: 0, failed: 0 });
  assert.deepEqual(fs.readFileSync(first.targetFile), original);
  assert.equal(fs.readdirSync(first.backupRoot).length, 0);
  const second = await initialCopy(t), original2 = fs.readFileSync(second.targetFile);
  const tampered = Buffer.concat([Buffer.from('{"type":"message","tampered":true}\n'), original2]);
  fs.writeFileSync(second.targetFile, tampered);
  const { backup, journalFile } = writeJournal(second.backupRoot, { appendFrom: original2.length, oldHash: sha256(original2), oldMode: 0o600, oldMtimeMs: Date.now() });
  assert.deepEqual(sessionSync.recoverSyncBackups(second.backupRoot, { targetRoot: second.root }), { recovered: 0, retained: 1, failed: 1 });
  assert.deepEqual(fs.readFileSync(second.targetFile), tampered);
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'recovery-needed');
  assert.equal(fs.existsSync(backup), true);
});
test('提交后落盘前崩溃：启动恢复不得截断已提交追加', async (t) => {
  const { root, transcriptFile, targetFile, backupRoot } = await initialCopy(t);
  const original = fs.readFileSync(targetFile);
  fs.appendFileSync(transcriptFile, record('source', 'assistant', 'committed before crash'));
  const script = path.join(root, 'crash-sync.js');
  fs.writeFileSync(script, [
    "const fs = require('node:fs'), path = require('node:path'), sync = require(process.argv[2]);",
    'const root = process.argv[3], backupRoot = process.argv[4];',
    "(async () => { const source = await sync.readSnapshotAsync(root, 'source', ['source', 'target'], null); const target = await sync.readSnapshotAsync(root, 'target', ['source', 'target'], null);",
    "  await sync.applySnapshotAsync(source, target, { backupRoot, commit: async () => { fs.writeFileSync(path.join(root, 'db-committed.marker'), '1'); process.exit(0); } });",
    '})().catch((error) => { console.error(error); process.exit(1); });',
  ].join('\n'));
  const child = spawnSync(process.execPath, [script, path.join(__dirname, '..', '..', 'session-sync.js'), root, backupRoot], { encoding: 'utf8', timeout: 60000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const expected = Buffer.concat([original, Buffer.from(record('target', 'assistant', 'committed before crash'))]);
  assert.deepEqual(fs.readFileSync(targetFile), expected);
  const backups = backupDirs(backupRoot);
  const journalFile = path.join(backupRoot, backups[0], 'journal.json'); assert.equal(backups.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'committing');
  const recovered = sessionSync.recoverSyncBackups(backupRoot, { targetRoot: root });
  assert.deepEqual([recovered.recovered, recovered.retained], [0, 1]);
  assert.deepEqual(fs.readFileSync(targetFile), expected, '已提交的追加不能被截断');
  assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).status, 'recovery-needed');
});
