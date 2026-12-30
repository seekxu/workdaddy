'use strict';

// 同步指纹缓存写入：15 秒节流、空闲补写、失败保留 dirty 与旧缓存兼容。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { WINDOWS_TRANSIENT_CODES } = require('../../atomic-file-write.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

function cacheBlock() {
  const start = daemonSource.indexOf('const SESSION_SYNC_CACHE_LIMIT = 100000;');
  const end = daemonSource.indexOf('function sessionCopyRowRevision(row) {', start);
  assert.ok(start > 0 && end > start, '缓存读写实现必须可定位');
  return daemonSource.slice(start, end);
}

function harness(options = {}) {
  const timers = []; let now = 1700000000000;
  const calls = { opened: [], written: [], renamed: [], unlinked: [], events: [], sync: 0 };
  const promises = {
    mkdir: async () => {},
    open: async (file, flags, mode) => {
      calls.opened.push({ file, mode }); calls.events.push('open');
      return {
        writeFile: async (content) => { calls.written.push(content); calls.events.push('write'); },
        sync: async () => { calls.sync += 1; calls.events.push('sync'); },
        close: async () => { calls.events.push('close'); },
      };
    },
    rename: async (from, to) => {
      calls.renamed.push({ from, to }); calls.events.push('rename');
      if (options.renameGate) await options.renameGate;
      if (options.renameError) throw options.renameError;
      if (options.renameFailures > 0) {
        options.renameFailures -= 1;
        throw Object.assign(new Error('simulated rename'), { code: options.renameCode || 'EPERM' });
      }
    },
    unlink: async (file) => { calls.unlinked.push(file); calls.events.push('unlink'); },
  };
  const sandbox = {
    DATA_DIR: options.dataDir || path.join(os.tmpdir(), 'wd-cache-' + crypto.randomBytes(4).toString('hex')),
    fs: { readFileSync: fs.readFileSync, promises }, path, crypto,
    setTimeout: (fn, ms) => { const handle = { fn, ms, cleared: false, unref() { this.unrefCalled = true; } }; timers.push(handle); return handle; },
    clearTimeout: (handle) => { if (handle) handle.cleared = true; },
    Date: { now: () => now },
    process: { platform: options.platform || 'win32', pid: 4242, exit: () => {} },
    WINDOWS_TRANSIENT_CODES,
    replaceFileWithRetry: () => { throw new Error('缓存写入不能退回同步 replaceFileWithRetry'); },
  };
  vm.createContext(sandbox);
  vm.runInContext(cacheBlock() + '\nthis.api = { getSessionSyncCache, scheduleSessionSyncCacheSave, flushSessionSyncCacheSave, state: () => sessionSyncCacheState };', sandbox);
  return {
    api: sandbox.api, dataDir: sandbox.DATA_DIR, calls, options,
    pending: () => timers.filter((handle) => !handle.cleared),
    advance: (ms) => { now += ms; },
    run: (handle) => { if (!handle || handle.cleared) return false; handle.cleared = true; handle.fn(); return true; },
    settle: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

const entry = (i) => ({ hash: 'hash-' + i, size: 100 + i, mtimeMs: 1000 + i, ctimeMs: 2000 + i });

async function drainFlush(h, maxRounds) {
  let settled = false;
  let result;
  h.api.flushSessionSyncCacheSave().then((value) => { settled = true; result = value; });
  for (let round = 0; round < maxRounds && !settled; round += 1) {
    await h.settle();
    const retry = h.pending().find((timer) => timer.ms === 10);
    if (retry) h.run(retry);
  }
  return result;
}

test('后台落盘按 15 秒节流，写入期间的新变化保留 dirty 等下一轮', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ renameGate: gate });
  const api = h.api; const cache = api.getSessionSyncCache();
  cache.set('a', entry(1));
  api.scheduleSessionSyncCacheSave();
  const [first] = h.pending();
  assert.deepEqual([api.state().file, h.pending().length, first.ms, first.unrefCalled, api.state().dirty, h.calls.written.length], [path.join(h.dataDir, 'session-sync-cache.json'), 1, 15000, true, true, 0]);
  h.advance(5000);
  cache.set('b', entry(2));
  api.scheduleSessionSyncCacheSave();
  assert.equal(h.pending().length, 1, '间隔内复用同一个定时器');
  h.advance(10000);
  assert.equal(h.run(first), true);
  await h.settle();
  assert.equal(h.calls.renamed.length, 1, 'rename 被闸门挡住');
  assert.ok(api.state().saving, '写入处于异步进行态');
  cache.set('c', entry(3));
  api.scheduleSessionSyncCacheSave();
  assert.equal(h.pending().length, 0, '写入进行中不能并发调度');
  release();
  await h.settle();
  assert.deepEqual([api.state().saving, api.state().dirty], [null, true], '写入期间新变化保留 dirty');
  const [next] = h.pending();
  assert.equal(next.ms, 15000, '下一轮仍等满 15 秒');
  h.advance(15000);
  h.run(next);
  await h.settle();
  const saved = JSON.parse(h.calls.written[1]);
  assert.deepEqual([api.state().dirty, saved.version, Object.keys(saved.entries).sort()], [false, 2, ['a', 'b', 'c']]);
});

test('空闲 flush 绕过节流立即原子落盘并清掉后台定时器', async () => {
  const h = harness();
  const api = h.api;
  assert.equal(await api.flushSessionSyncCacheSave(), false, '没有变更不写盘');
  api.getSessionSyncCache().set('a', entry(1));
  api.scheduleSessionSyncCacheSave();
  const scheduled = h.pending()[0];
  assert.equal(await api.flushSessionSyncCacheSave(), true);
  assert.equal(await api.flushSessionSyncCacheSave(), false, '写完后再 flush 不重复写');
  assert.deepEqual([scheduled.cleared, h.pending().length, api.state().dirty], [true, 0, false]);
  assert.equal(h.calls.opened[0].mode, 0o600);
  assert.ok(h.calls.opened[0].file.includes('.wbs-tmp-'), '先写临时文件');
  assert.ok(h.calls.events.indexOf('sync') > h.calls.events.indexOf('write') && h.calls.events.indexOf('close') < h.calls.events.indexOf('rename'), 'rename 前 fsync 并关闭句柄');
  assert.deepEqual([h.calls.renamed[0].from, h.calls.renamed[0].to], [h.calls.opened[0].file, api.state().file]);
  const saved = JSON.parse(h.calls.written[0]);
  assert.deepEqual([saved.version, saved.entries.a], [2, entry(1)]);
});

test('写失败保留 dirty、清理临时文件并安排下次重试', async () => {
  const h = harness({ renameError: Object.assign(new Error('disk full'), { code: 'EIO' }) });
  h.api.getSessionSyncCache().set('a', entry(1));
  assert.equal(await h.api.flushSessionSyncCacheSave(), false);
  const retry = h.pending();
  assert.deepEqual([h.api.state().dirty, h.calls.sync >= 1, h.calls.unlinked.length, retry.length, retry[0].ms > 0 && retry[0].ms <= 15000], [true, true, 1, 1, true]);
  h.options.renameError = null;
  assert.equal(await h.api.flushSessionSyncCacheSave(), true);
  assert.deepEqual([h.api.state().dirty, h.calls.renamed.length, h.pending().length], [false, 2, 0]);
});

test('Windows rename 瞬时失败有界重试，成功不重写临时文件', async () => {
  const h = harness({ platform: 'win32', renameFailures: 2, renameCode: 'EPERM' });
  h.api.getSessionSyncCache().set('a', entry(1));
  assert.equal(await drainFlush(h, 10), true);
  assert.deepEqual([h.calls.renamed.length, h.calls.written.length, h.api.state().dirty], [3, 1, false]);
});

test('Windows rename 持续失败时重试有界，保留 dirty 且无未处理拒绝', async () => {
  const h = harness({ platform: 'win32', renameFailures: Infinity, renameCode: 'EBUSY' });
  h.api.getSessionSyncCache().set('a', entry(1));
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    assert.equal(await drainFlush(h, 100), false, '有界重试后必须结束');
    assert.deepEqual([h.calls.renamed.length, h.api.state().dirty, unhandled], [40, true, null]);
    assert.ok(h.calls.unlinked.length >= 1, '最终失败清理临时文件');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('旧缓存按原规则加载，损坏或旧版本安全降级为空', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cache-load-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = ['valid', 'corrupt', 'old'].map((name) => { const dir = path.join(root, name); fs.mkdirSync(dir); return dir; });
  const file = (dir) => path.join(dir, 'session-sync-cache.json');
  fs.writeFileSync(file(dirs[0]), JSON.stringify({
    version: 2,
    entries: {
      'uid-a/existing.json': { hash: 'h-a', size: 10, mtimeMs: 11, ctimeMs: 12, legacyField: 'keep' },
      'uid/bad.json': { hash: '', size: 1, mtimeMs: 1, ctimeMs: 1 },
      'uid/missing-ctime.json': { hash: 'h', size: 1, mtimeMs: 1 },
    },
  }), 'utf8');
  fs.writeFileSync(file(dirs[1]), '{not json', 'utf8');
  fs.writeFileSync(file(dirs[2]), JSON.stringify({ version: 1, entries: { old: entry(9) } }), 'utf8');
  const h = harness({ dataDir: dirs[0] });
  const map = h.api.getSessionSyncCache();
  const valid = { hash: 'h-a', size: 10, mtimeMs: 11, ctimeMs: 12, legacyField: 'keep' };
  assert.deepEqual([map.size, h.api.state().dirty, { ...map.get('uid-a/existing.json') }], [1, false, valid]);
  map.set('uid-c/new.json', entry(3));
  assert.equal(await h.api.flushSessionSyncCacheSave(), true);
  const saved = JSON.parse(h.calls.written[0]);
  assert.deepEqual([saved.version, saved.entries['uid-a/existing.json'].legacyField], [2, 'keep']);
  assert.equal(harness({ dataDir: dirs[1] }).api.getSessionSyncCache().size, 0, '损坏缓存降级');
  assert.equal(harness({ dataDir: dirs[2] }).api.getSessionSyncCache().size, 0, '非当前版本忽略');
});

test('自动复制队列空闲时触发一次异步 flush', async () => {
  const start = daemonSource.indexOf('function runAutoCopyQueue() {');
  const end = daemonSource.indexOf('\nfunction startAutoCopyJob(', start);
  assert.ok(start > 0 && end > start, 'runAutoCopyQueue 必须可定位');
  let completed = null;
  const flushes = [];
  const sandbox = {
    autoCopyWorkerRunning: false,
    autoCopyQueue: [{ job: { id: 'job-1' }, run: async () => {}, complete: (job) => { completed = job; } }],
    recordAccountSyncResult: () => {}, sanitizeSessionCopyError: (error) => String(error && error.message || error), autoCopyJobs: new Map(), pruneAutoCopyJobs: () => {}, log: () => {},
    flushSessionSyncCacheSave: () => {
      flushes.push({ workerRunning: sandbox.autoCopyWorkerRunning, queueLength: sandbox.autoCopyQueue.length });
      return Promise.resolve(true);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.runAutoCopyQueue = runAutoCopyQueue;', sandbox);
  sandbox.runAutoCopyQueue();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed && completed.id, 'job-1');
  assert.deepEqual(flushes, [{ workerRunning: false, queueLength: 0 }], '只有队列真正空闲才 flush');
});
