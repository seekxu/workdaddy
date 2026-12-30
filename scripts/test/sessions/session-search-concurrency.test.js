'use strict';

// 会话搜索索引并发：单次全量扫描、失效作废在跑校正、墓碑恢复与清库失败兜底。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSessionSearch } = require('../../session-search.js');
const { buildTranscriptFileIndex } = require('../../transcript-file-index.js');
let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* node:sqlite unavailable */ }

const tick = () => new Promise((resolve) => setImmediate(resolve));
const until = async (read) => { while (!read()) await tick(); };

const session = (id) => ({ id, user_id: 'wdent_a', title: '标题 ' + id, cwd: 'E:\\demo', updated_at: Date.now() });
const BOTH = { 'session-1': 'hello world 会话内容', stale: 'hello world 会话内容' };

function makeSearch(t, overrides = {}, files = { 'session-1': 'hello world 会话内容' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-search-'));
  fs.mkdirSync(path.join(root, 'projects', 'demo'), { recursive: true });
  for (const [id, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, 'projects', 'demo', id + '.jsonl'), JSON.stringify({ text }) + '\n', 'utf8');
  }
  const search = createSessionSearch({ dbPath: path.join(root, 'index.sqlite'), dataRoot: root, log: () => {}, ...overrides });
  t.after(() => { try { search.close(); } catch (_) { /* ignore */ } fs.rmSync(root, { recursive: true, force: true }); });
  return { root, search };
}

test('并发 start/reindex 只复用一次全量扫描', async (t) => {
  let scanComplete = false;
  const loads = [];
  const { search } = makeSearch(t, {
    listSessions: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      loads.push(scanComplete);
      return [session('session-1'), session('session-2')];
    },
  });
  const first = search.start();
  assert.equal(search.start(), first, '并发 start() 必须返回同一个 Promise');
  const reindexing = search.reindex();
  await first.then(() => { scanComplete = true; });
  assert.equal((await reindexing).ok, true);
  assert.deepEqual([loads[0], loads.slice(1).every((done) => done === true), loads.length, search.status().indexed], [false, true, 3, 2], 'reindex 必须等全量扫描结束后再读取列表');
});

test('墓碑会话仍存在时可重新索引，恢复后清除墓碑立即索引', async (t) => {
  let sessions = [session('session-1')];
  const { search } = makeSearch(t, { listSessions: async () => sessions.slice() });
  await search.start(); assert.equal(search.status().indexed, 1);
  search.removeSession('session-1'); assert.equal(search.status().indexed, 0);
  assert.equal((await search.indexSessionNow('session-1')).reason, 'indexed', '会话仍存在则清除墓碑并索引');
  search.removeSession('session-1');
  sessions = [];
  assert.equal((await search.indexSessionNow('session-1')).reason, 'removed');
  sessions = [session('session-1')];
  assert.deepEqual([search.clearRemoved('session-1'), search.clearRemoved('session-1')], [true, false]);
  assert.equal((await search.indexSessionNow('session-1')).reason, 'indexed');
  assert.equal(search.status().indexed, 1);
});

test('恢复备份失效后，新触发的 reindex 不复用失效前在跑的校正', async (t) => {
  let loads = 0;
  let releaseStale = null;
  t.after(() => { if (releaseStale) releaseStale(); });
  const { search } = makeSearch(t, {
    listSessions: async () => {
      const n = ++loads;
      if (n === 2) {
        await new Promise((resolve) => { releaseStale = resolve; });
        return [session('stale')];
      }
      return n <= 2 ? [session('stale')] : [session('session-1')];
    },
  }, BOTH);
  await search.start();
  const stale = search.reindex();
  await until(() => releaseStale);
  search.invalidate('恢复共享池备份');
  const fresh = search.reindex(); assert.notEqual(fresh, stale, '失效后必须新起校正');
  releaseStale();
  assert.equal((await stale).ok, false, '失效前在跑的校正必须作废');
  assert.equal((await fresh).ok, true);
  assert.equal(search.status().indexed, 1, '索引里只能有恢复后的会话');
});

test('首次全量索引失效后不写回旧列表也不清掉新扫描', async (t) => {
  let loads = 0;
  let releaseStale = null;
  let releaseFresh = null;
  t.after(() => { if (releaseStale) releaseStale(); if (releaseFresh) releaseFresh(); });
  const { search } = makeSearch(t, {
    listSessions: async () => {
      const n = ++loads;
      if (n === 1) { await new Promise((resolve) => { releaseStale = resolve; }); return [session('stale')]; }
      if (n === 2) { await new Promise((resolve) => { releaseFresh = resolve; }); return [session('session-1')]; }
      return [session('session-1')];
    },
  }, BOTH);
  const staleStart = search.start();
  await until(() => releaseStale);
  search.invalidate('恢复共享池备份');
  const freshStart = search.start();
  await until(() => releaseFresh);
  releaseStale();
  await staleStart;
  assert.equal(search.start(), freshStart, '失效前的 start 收尾不能清掉新扫描的 startPromise');
  releaseFresh();
  await freshStart;
  assert.deepEqual([search.status().indexed, search.search({ q: 'stale' }).results.length, search.search({ q: 'session-1' }).results.length], [1, 0, 1], '旧列表不能写回，恢复后的会话可检索');
});

test('增量索引读取正文期间失效不会把旧文档写回', async (t) => {
  let blockTranscript = false;
  let releaseTranscript = null;
  t.after(() => { if (releaseTranscript) releaseTranscript(); });
  const { search } = makeSearch(t, {
    listSessions: async () => [session('session-1')],
    resolveTranscriptFiles: async () => {
      if (blockTranscript) await new Promise((resolve) => { releaseTranscript = resolve; });
      return [];
    },
  });
  await search.start(); blockTranscript = true;
  const pending = search.indexSessionNow('session-1', { force: true });
  await until(() => releaseTranscript);
  search.invalidate('恢复共享池备份'); releaseTranscript();
  assert.equal((await pending).reason, 'invalidated', '失效后的增量索引必须停止写入');
  assert.deepEqual([search.status().indexed, search.search({ q: 'session-1' }).results.length], [0, 0]);
});

test('全量索引跳过权限错误项目并记录，空 dataRoot 不扫描当前目录', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-session-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const good = path.join(root, 'projects', 'good');
  const blocked = path.join(root, 'projects', 'blocked');
  for (const dir of [good, blocked]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(good, 'good-1.jsonl'), '{"text":"ok"}\n');
  fs.writeFileSync(path.join(blocked, 'blocked-1.jsonl'), '{"text":"hidden"}\n');
  const blockedCanonical = await fs.promises.realpath(blocked);
  const originalReaddir = fs.promises.readdir;
  const reported = [];
  fs.promises.readdir = async function (dir, options) {
    if (path.resolve(String(dir)) === path.resolve(blockedCanonical)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return originalReaddir.call(this, dir, options);
  };
  try {
    const index = await buildTranscriptFileIndex(root, { onError: (message) => reported.push(message) });
    assert.deepEqual([index.has('good-1'), index.has('blocked-1'), reported.length], [true, false, 1], '权限错误记录后跳过，其它项目仍索引');
    assert.equal((await buildTranscriptFileIndex('')).size, 0, '空 dataRoot 不能扫描当前工作目录');
  } finally {
    fs.promises.readdir = originalReaddir;
  }
});

test('全量索引启动失败后复位 started，下一次 start 重试成功', async (t) => {
  const { search } = makeSearch(t, { listSessions: async () => [session('session-1')] });
  const originalRealpath = fs.promises.realpath;
  let failedOnce = false;
  fs.promises.realpath = async function (...args) {
    if (!failedOnce) { failedOnce = true; throw Object.assign(new Error('realpath failed'), { code: 'EINVAL' }); }
    return originalRealpath.apply(fs.promises, args);
  };
  try {
    await search.start();
    assert.equal(search.status().started, false, '失败后必须复位 started');
    await search.start();
    assert.deepEqual([search.status().started, search.status().indexed], [true, 1]);
  } finally {
    fs.promises.realpath = originalRealpath;
  }
});

test('reindex 清理前等待会话列表期间失效不会删除新索引文档', async (t) => {
  let loads = 0;
  let releaseCleanup = null;
  t.after(() => { if (releaseCleanup) releaseCleanup(); });
  const { search } = makeSearch(t, {
    listSessions: async () => {
      const n = ++loads;
      if (n === 2) return [session('session-1')];
      if (n === 3) {
        await new Promise((resolve) => { releaseCleanup = resolve; });
        return [session('session-1')];
      }
      return [session('session-1'), session('stale')];
    },
  }, BOTH);
  await search.start(); assert.equal(search.status().indexed, 2);
  const stale = search.reindex();
  await until(() => releaseCleanup);
  search.invalidate('恢复共享池备份'); await search.start();
  assert.equal(search.status().indexed, 2, '恢复后的新扫描写入全部会话'); releaseCleanup();
  assert.equal((await stale).ok, false, '失效后旧校正必须作废');
  assert.deepEqual([search.status().indexed, search.search({ q: 'hello' }).results.length], [2, 2], '旧校正不能删掉新索引文档');
});

test('invalidate 清库失败后下一次搜索前强制清库，不返回旧文档', { skip: !(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function') }, async (t) => {
  const { search } = makeSearch(t, { listSessions: async () => [session('session-1')] });
  await search.start();
  assert.equal(search.search({ q: 'hello' }).results.length, 1);
  const originalExec = nodeSqlite.DatabaseSync.prototype.exec;
  let failOnce = true;
  nodeSqlite.DatabaseSync.prototype.exec = function (sql) {
    if (failOnce && sql === 'DELETE FROM docs') { failOnce = false; throw new Error('SQLITE_BUSY simulated'); }
    return originalExec.call(this, sql);
  };
  let cleared;
  try { cleared = search.invalidate('恢复共享池备份'); } finally { nodeSqlite.DatabaseSync.prototype.exec = originalExec; }
  assert.deepEqual([cleared, search.search({ q: 'hello' }).results.length, search.status().indexed], [false, 0, 0], '不得返回失效前的旧文档');
});


