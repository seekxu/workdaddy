'use strict';

// journal 落盘顺序与 rename 重试行为锁。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const journal = require('../../shared-pool-journal.js');
const atomic = require('../../atomic-file-write.js');

function traceWrites(t, run, failDir = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-journal-fsync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const events = [], kinds = new Map(), virtual = new Set();
  let nextFd = 0x7fffff00;
  const original = { openSync: fs.openSync, closeSync: fs.closeSync, writeFileSync: fs.writeFileSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  fs.openSync = function (file, flags, mode) {
    if (failDir && flags === 'r') throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
    try {
      const fd = original.openSync.call(fs, file, flags, mode);
      kinds.set(fd, flags === 'r' ? 'dir' : 'file');
      return fd;
    } catch (error) {
      let isDir = false;
      try { isDir = fs.statSync(String(file)).isDirectory(); } catch (_) {}
      if (!isDir) throw error;
      const fd = nextFd++; virtual.add(fd); kinds.set(fd, 'dir');
      return fd;
    }
  };
  fs.closeSync = (fd) => { kinds.delete(fd); if (!virtual.delete(fd)) original.closeSync.call(fs, fd); };
  fs.writeFileSync = function (target) { if (typeof target === 'number') events.push('write'); return original.writeFileSync.apply(fs, arguments); };
  fs.fsyncSync = (fd) => { events.push('fsync:' + (kinds.get(fd) || 'unknown')); if (!virtual.has(fd)) original.fsyncSync.call(fs, fd); };
  fs.renameSync = (from, to) => { events.push('rename'); return original.renameSync.call(fs, from, to); };
  try { return { events, root, result: run(root) }; } finally { Object.assign(fs, original); }
}

test('journal 先写文件并 fsync 再 rename，最后 fsync 目录且内容完整', (t) => {
  const { events, root, result } = traceWrites(t, (dir) => journal.startJournal(dir, {
    keep: [{ id: 'sess-1', uid: 'uid-a' }], remove: [], branches: [], backupDir: 'backup',
  }));
  assert.deepEqual(events, ['write', 'fsync:file', 'rename', 'fsync:dir']);
  const parsed = journal.readJournal(root);
  assert.ok(result.stage === 'PREPARED' && parsed.stage === 'PREPARED' && parsed.backupDir === 'backup');
  assert.deepEqual(Array.from(parsed.keep, (item) => item.id), ['sess-1']);
  assert.ok(typeof parsed.operationId === 'string' && typeof parsed.startedAt === 'string');
});

test('目录 fsync 失败被忽略，journal 仍然落盘', (t) => {
  const { events, root } = traceWrites(t, (dir) => journal.startJournal(dir, { keep: [], remove: [], branches: [] }), true);
  assert.deepEqual(events, ['write', 'fsync:file', 'rename']);
  assert.equal(journal.readJournal(root).stage, 'PREPARED');
});

test('renameWithRetry 只对 Windows 瞬时错误做短间隔重试', () => {
  let calls = 0;
  const sleeps = [];
  atomic.renameWithRetry('from', 'to', { platform: 'win32', sleep: (ms) => sleeps.push(ms), fs: { renameSync() { calls += 1; if (calls < 3) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } } });
  assert.deepEqual([calls, sleeps], [3, [10, 10]]);
  let enoentCalls = 0;
  assert.throws(() => atomic.renameWithRetry('from', 'to', { platform: 'win32', sleep: () => {}, fs: { renameSync() { enoentCalls += 1; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } } }), { code: 'ENOENT' });
  let linuxCalls = 0;
  assert.throws(() => atomic.renameWithRetry('from', 'to', { platform: 'linux', sleep: () => {}, fs: { renameSync() { linuxCalls += 1; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } } }), { code: 'EBUSY' });
  assert.deepEqual([enoentCalls, linuxCalls], [1, 1]);
});

test('replaceFileWithRetry 在 rename 前 fsync，重试总预算 2 秒', () => {
  const events = [];
  const syncedFs = {
    openSync() { events.push('open'); return 7; },
    writeFileSync(fd) { assert.equal(fd, 7); events.push('write'); },
    fchmodSync() { events.push('fchmod'); }, fsyncSync() { events.push('fsync'); },
    closeSync() { events.push('close'); }, renameSync() { events.push('rename'); },
    unlinkSync() {}, chmodSync() {},
  };
  atomic.replaceFileWithRetry('/tmp/wbs-atomic.json', '{}', 0o600, { fs: syncedFs, platform: 'win32', suffix: () => 'test', sleep: () => {} });
  const at = (name) => events.indexOf(name);
  assert.ok(at('write') < at('fsync') && at('fsync') < at('close') && at('fsync') < at('rename'));
  let calls = 0;
  const sleeps = [];
  const busyFs = {
    writeFileSync() {}, renameSync() { calls += 1; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
    unlinkSync() {}, chmodSync() {},
  };
  assert.throws(() => atomic.replaceFileWithRetry('/tmp/wbs-atomic-busy.json', '{}', 0o600, { platform: 'win32', suffix: () => 'test', fs: busyFs, sleep: (ms) => sleeps.push(ms) }), { code: 'EBUSY' });
  assert.ok(sleeps.reduce((sum, ms) => sum + ms, 0) <= 2000 && calls <= 40);
});
