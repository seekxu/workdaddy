'use strict';
// 共享会话池性能行为：体积扫描按项目枚举并缓存、搜索索引不全量重扫、sqlite 查询只解析一次账号身份。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readSessionSizes } = require('../../session-sync.js');
const { createSessionSearch } = require('../../session-search.js');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-shared-perf-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ids = [];
  for (let p = 0; p < 7; p++) {
    const dir = path.join(root, 'projects', 'project-' + p);
    fs.mkdirSync(dir, { recursive: true });
    for (let s = 0; s < 24; s++) {
      const id = 'session-' + s;
      if (p === 0) ids.push(id);
      fs.writeFileSync(path.join(dir, id + '.jsonl'), JSON.stringify({ text: id + ' project-' + p + ' bodytoken' }) + '\n');
    }
  }
  return { root, ids };
}
const session = (id) => ({ id, user_id: 'wdent_a', title: id, cwd: 'E:\\demo', updated_at: Date.now() });
function countDisk(t) {
  const { lstat, readdir } = fs.promises;
  const counts = { lstat: 0, readdir: 0 };
  t.after(() => { fs.promises.lstat = lstat; fs.promises.readdir = readdir; });
  fs.promises.lstat = function (...args) { counts.lstat++; return lstat.apply(this, args); };
  fs.promises.readdir = function (...args) { counts.readdir++; return readdir.apply(this, args); };
  return counts;
}
test('会话体积扫描按项目枚举并缓存，不随会话数平方增长', async (t) => {
  const work = fixture(t);
  const counts = countDisk(t);
  const sizes = await readSessionSizes(work.root, work.ids);
  assert.equal(sizes.size, 24);
  for (const id of work.ids) assert.ok(sizes.get(id) > 0, id);
  assert.ok(counts.readdir <= 9, '只应枚举 projects 和 7 个项目目录，实际 ' + counts.readdir);
  assert.ok(counts.lstat < work.ids.length * 7 * 2 + work.ids.length, '实际 ' + counts.lstat);
  counts.lstat = 0; counts.readdir = 0;
  await readSessionSizes(work.root, work.ids);
  assert.equal(counts.readdir, 1, '目录指纹未变时只枚举 projects 根目录');
  assert.ok(counts.lstat < work.ids.length * 7 + 24, '热路径只做目录指纹与命中文件 stat，实际 ' + counts.lstat);
  const added = 'added-after-cache';
  fs.writeFileSync(path.join(work.root, 'projects', 'project-3', added + '.jsonl'), '{"text":"new"}\n');
  assert.ok((await readSessionSizes(work.root, [added])).get(added) > 0, '目录指纹变化必须刷新路径索引');
});
test('会话体积计入同名目录与附件，忽略本地 backup', async (t) => {
  const work = fixture(t);
  const dotted = 'directory-only.jsonl';
  const dottedDir = path.join(work.root, 'projects', 'project-4', dotted);
  fs.mkdirSync(dottedDir, { recursive: true }); fs.writeFileSync(path.join(dottedDir, 'payload.bin'), '123456789');
  assert.ok((await readSessionSizes(work.root, [dotted])).get(dotted) >= 9, 'ID 以 .jsonl 结尾时仍保留同名目录候选');
  const attachId = work.ids[0];
  const attachDir = path.join(work.root, 'projects', 'project-0', attachId);
  fs.mkdirSync(attachDir, { recursive: true }); fs.writeFileSync(path.join(attachDir, 'payload.bin'), 'x'.repeat(512));
  const body = fs.statSync(path.join(work.root, 'projects', 'project-0', attachId + '.jsonl')).size;
  assert.ok((await readSessionSizes(work.root, [attachId])).get(attachId) >= body + 512, '附件目录体积必须计入');
  const backup = path.join(work.root, 'workspace', 'sessions', attachId, 'modify_backup');
  fs.mkdirSync(backup, { recursive: true }); fs.writeFileSync(path.join(backup, 'large.bak'), 'x'.repeat(4096));
  const plain = await readSessionSizes(work.root, work.ids);
  assert.equal((await readSessionSizes(work.root, [attachId])).get(attachId), plain.get(attachId), '本地备份不能改变会话体积');
});
test('全量搜索索引每项目只枚举一次，新建会话仍可增量索引', async (t) => {
  const work = fixture(t);
  let sessions = work.ids.map(session);
  const counts = countDisk(t);
  const search = createSessionSearch({
    dbPath: path.join(work.root, 'search.sqlite'), dataRoot: work.root,
    listSessions: async () => sessions.slice(), log: () => {},
  });
  try {
    await search.start();
    assert.equal(search.status().indexed, 24);
    assert.ok(counts.readdir <= 16, '全量索引不能逐会话重扫项目目录，实际 ' + counts.readdir);
    assert.ok(counts.lstat < 24 * 7, '实际 ' + counts.lstat);
    assert.ok(search.search({ q: 'bodytoken' }).results.length > 0, '全量索引必须保留正文检索');
    const id = 'brand-new-session';
    fs.writeFileSync(path.join(work.root, 'projects', 'project-2', id + '.jsonl'), JSON.stringify({ text: 'freshsearchtoken 新建正文' }) + '\n');
    sessions = [...sessions, session(id)];
    assert.equal((await search.indexSessionNow(id)).reason, 'indexed');
    assert.ok(search.search({ q: 'freshsearchtoken' }).results.some((row) => row.sessionId === id), '增量索引不能使用过期的项目文件清单');
  } finally {
    search.close();
  }
});
test('SQLite 查询只解析一次账号身份，逐行歧义校验不省略', async () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = daemon.indexOf('async function sqliteQuery(');
  const end = daemon.indexOf('\n}', start) + 2;
  assert.ok(start > 0 && end > start);
  const rows = Array.from({ length: 2000 }, (_, i) => ({ id: String(i), user_id: 'uid-' + (i % 2), value: null }));
  let resolverCalls = 0; let assertions = 0;
  const sandbox = {
    parameterCount: () => 0, sessionDatabaseParams: (_sql, params) => params, CODEBUDDY_SESSIONS: null,
    SESSION_DB: { all: async () => rows },
    sessionAccountResolver: () => {
      resolverCalls++;
      return { assertUnambiguous: (uid) => { assertions++; assert.ok(uid.startsWith('uid-')); }, identity: (uid) => 'canonical-' + uid };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, end) + '\nthis.query = sqliteQuery;', sandbox);
  const result = await sandbox.query('SELECT ?');
  assert.deepEqual([resolverCalls, assertions, result[0].user_id, result[0].value], [1, 2000, 'canonical-uid-0', '']);
});
