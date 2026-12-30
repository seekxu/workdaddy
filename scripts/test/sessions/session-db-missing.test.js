'use strict';
// 会话库缺失/不可读分类、连接重试与复用、写入自建目录与面板空态契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  classifyStatError, createSessionDb, dbPathState, invalidateReadCache, probeDbPath, translateDbError,
  SESSION_DB_MISSING, SESSION_DB_UNREADABLE,
} = require('../../session-db.js');
let nodeSqlite = null;
try { nodeSqlite = require('node:sqlite'); } catch (_) { /* 老版本 Node 走 CLI 后端 */ }
const hasNodeSqlite = !!(nodeSqlite && typeof nodeSqlite.DatabaseSync === 'function');
const sqliteOnly = { skip: !hasNodeSqlite };
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-session-db-'));
  t.after(() => { invalidateReadCache(); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}
function emptyFile(root, name) {
  const file = path.join(root, name);
  fs.writeFileSync(file, '');
  return file;
}
test('只有 ENOENT 与 ENOTDIR 算缺少会话库，其余 stat 错误都算不可读', (t) => {
  const root = tempRoot(t);
  assert.equal(dbPathState(path.join(root, 'not-created-yet.db')), 'missing');
  const occupied = path.join(root, 'occupied.db');
  fs.mkdirSync(occupied);
  assert.equal(dbPathState(occupied), 'blocked');
  const absent = probeDbPath(path.join(root, 'never-created', 'workbuddy.db'));
  assert.deepEqual([absent.state, absent.errno], ['missing', 'ENOENT']);
  assert.deepEqual(['ENOENT', 'ENOTDIR'].map(classifyStatError), ['missing', 'missing']);
  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'ENFILE', 'EIO', '']) assert.equal(classifyStatError(code), 'unreadable', code);
  const realFs = fs.statSync;
  fs.statSync = () => { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; };
  try {
    assert.equal(dbPathState(path.join(root, 'x.db')), 'unreadable');
    assert.equal(probeDbPath(path.join(root, 'x.db')).errno, 'EACCES');
  } finally { fs.statSync = realFs; }
});
test('translateDbError 区分缺库与不可读并保留原始错误码与 errno', (t) => {
  const root = tempRoot(t);
  const occupied = path.join(root, 'occupied.db');
  fs.mkdirSync(occupied);
  const error = Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
  const translated = translateDbError(error, occupied, '查询');
  assert.deepEqual([translated.code, translated.causeCode, translated.errno, translated.dbPath], [SESSION_DB_UNREADABLE, 'SQLITE_CANTOPEN', '', occupied]);
  assert.match(translated.message, /占用/);
  assert.equal(translateDbError(error, path.join(root, 'nope', 'workbuddy.db'), '查询').code, SESSION_DB_MISSING);
  const realStat = fs.statSync;
  fs.statSync = () => { const failure = new Error('EACCES'); failure.code = 'EACCES'; throw failure; };
  try {
    const denied = translateDbError(error, occupied, '查询');
    assert.deepEqual([denied.code, denied.errno], [SESSION_DB_UNREADABLE, 'EACCES']);
    assert.match(denied.message, /EACCES/);
  } finally { fs.statSync = realStat; }
});
test('缺库标记、占用分类、写操作自建目录与缺表错误保持原文案', sqliteOnly, async (t) => {
  const root = tempRoot(t);
  const missingPath = path.join(root, 'not-created-yet', 'workbuddy.db');
  await assert.rejects(() => createSessionDb({ dbPath: missingPath }).all('SELECT 1 AS value;'), (error) => {
    assert.deepEqual([error.code, error.dbPath, /尚未生成/.test(error.message)], [SESSION_DB_MISSING, missingPath, true]);
    assert.equal(/unable to open database file|SQLITE_CANTOPEN/.test(error.message), false);
    return true;
  });
  const occupied = path.join(root, 'occupied');
  fs.mkdirSync(occupied);
  await assert.rejects(() => createSessionDb({ dbPath: occupied }).all('SELECT 1 AS value;'), (error) => error.code === SESSION_DB_UNREADABLE && /占用/.test(error.message));
  const writePath = path.join(root, 'nested', 'data', 'credit-usage.db');
  const db = createSessionDb({ dbPath: writePath });
  await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  await db.run('INSERT INTO t (value) VALUES (?);', ['ok']);
  assert.deepEqual((await db.all('SELECT value FROM t;')).map((row) => row.value), ['ok']);
  assert.ok(fs.existsSync(writePath));
  const schema = createSessionDb({ dbPath: path.join(root, 'schema.db') });
  await schema.run('CREATE TABLE present (id INTEGER);');
  await assert.rejects(() => schema.all('SELECT * FROM missing;'), (error) => error.code === undefined && /^sqlite 查询失败: /.test(error.message) && /no such table/.test(error.message));
});
test('只读查询重试瞬时故障，锁等待与损坏分类正确且受 1 秒预算约束', sqliteOnly, async (t) => {
  const root = tempRoot(t);
  const dbPath = emptyFile(root, 'busy.db');
  let opens = 0;
  const flaky = { DatabaseSync: class { constructor() { opens += 1; if (opens <= 2) throw new Error('unable to open database file'); } exec() {} prepare() { return { all: () => [{ value: 7 }] }; } close() {} } };
  assert.deepEqual((await createSessionDb({ dbPath, nodeSqlite: flaky, readRetryDelaysMs: [0, 0] }).all('SELECT 7 AS value;')).map((row) => row.value), [7]);
  assert.equal(opens, 3);
  const noRetryPath = emptyFile(root, 'still-busy.db');
  opens = 0;
  const immediate = { DatabaseSync: class { constructor() { opens += 1; throw new Error('unable to open database file'); } } };
  await assert.rejects(() => createSessionDb({ dbPath: noRetryPath, nodeSqlite: immediate, readRetryDelaysMs: [] }).all('SELECT 1;'),
    (error) => error.code === SESSION_DB_UNREADABLE && opens === 1);
  const lockedPath = emptyFile(root, 'locked.db');
  let attempts = 0;
  const locked = { DatabaseSync: class { constructor() { attempts += 1; } exec() {} prepare() { if (attempts <= 2) throw new Error('database is locked'); return { all: () => [{ value: 1 }] }; } close() {} } };
  assert.deepEqual((await createSessionDb({ dbPath: lockedPath, nodeSqlite: locked, readRetryDelaysMs: [0, 0] }).all('SELECT 1;')).map((row) => row.value), [1]);
  assert.equal(attempts, 3);
  const alwaysLockedPath = emptyFile(root, 'still-locked.db');
  let lockedAttempts = 0;
  const alwaysLocked = { DatabaseSync: class { constructor() { lockedAttempts += 1; } exec() {} prepare() { throw new Error('database is locked'); } close() {} } };
  await assert.rejects(() => createSessionDb({ dbPath: alwaysLockedPath, nodeSqlite: alwaysLocked, readRetryDelaysMs: [0] }).all('SELECT 1;'),
    (error) => error.code === SESSION_DB_UNREADABLE && error.retryable === true);
  assert.equal(lockedAttempts, 2);
  const corrupt = translateDbError(new Error('file is not a database'), dbPath, '查询');
  assert.deepEqual([corrupt.code, corrupt.retryable], [SESSION_DB_UNREADABLE, false]);
  const budgetPath = emptyFile(root, 'budget.db');
  let budgetOpens = 0;
  const budget = { DatabaseSync: class { constructor() { budgetOpens += 1; throw new Error('database is locked'); } } };
  await assert.rejects(() => createSessionDb({ dbPath: budgetPath, nodeSqlite: budget, readRetryDelaysMs: [900, 900] }).all('SELECT 1;'), { code: SESSION_DB_UNREADABLE, retryable: true });
  assert.equal(budgetOpens, 2);
});
test('ACL 拒绝是确定性失败不重试，保留 errno 与原始错误码', async (t) => {
  const root = tempRoot(t);
  const dbPath = emptyFile(root, 'denied.db');
  let opens = 0;
  const fakeSqlite = { DatabaseSync: class { constructor() { opens += 1; throw new Error('unable to open database file'); } } };
  const realStat = fs.statSync; const realAccess = fs.accessSync;
  const deny = () => { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; };
  fs.statSync = deny; fs.accessSync = deny;
  try {
    await assert.rejects(() => createSessionDb({ dbPath, nodeSqlite: fakeSqlite, readRetryDelaysMs: [0, 0] }).all('SELECT 1;'),
      (error) => error.code === SESSION_DB_UNREADABLE && error.retryable === false && error.aclDenied === true && error.errno === 'EACCES');
    assert.equal(opens, 1);
  } finally { fs.statSync = realStat; fs.accessSync = realAccess; }
  const realStatTwo = fs.statSync;
  fs.statSync = () => { const error = new Error('EPERM'); error.code = 'EPERM'; throw error; };
  try {
    const denied = translateDbError(Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' }), dbPath, '写入', { checkWritable: true });
    assert.deepEqual([denied.retryable, denied.errno, denied.causeCode], [false, 'EPERM', 'SQLITE_CANTOPEN']);
  } finally { fs.statSync = realStatTwo; }
});
test('写路径 run() 与事务使用同一个锁等待预算，写入失败保留原始错误码', async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'write.db');
  const opened = [];
  const fakeSqlite = { DatabaseSync: class { constructor() { this.execs = []; opened.push(this); } exec(sql) { this.execs.push(sql); } prepare() { return { run: () => ({ changes: 1, lastInsertRowid: 1 }) }; } close() {} } };
  const db = createSessionDb({ dbPath, nodeSqlite: fakeSqlite });
  await db.run('INSERT INTO t (v) VALUES (?);', ['x']);
  await db.transaction([{ sql: 'INSERT INTO t (v) VALUES (?)', params: ['y'] }]);
  const busyOf = (instance) => instance.execs.find((sql) => /^PRAGMA busy_timeout = (\d+)$/.test(sql));
  const runBusy = busyOf(opened[0]);
  assert.equal(runBusy, busyOf(opened[1]));
  const budget = Number(/^PRAGMA busy_timeout = (\d+)$/.exec(runBusy)[1]);
  assert.ok(budget >= 1000 && budget <= 10000);
  const failing = { DatabaseSync: class { exec() {} prepare() { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }); } close() {} } };
  await assert.rejects(() => createSessionDb({ dbPath, nodeSqlite: failing }).run('INSERT INTO t (v) VALUES (?);', ['z']), (error) => {
    assert.equal([/^sqlite 写入失败: /.test(error.message), error.causeCode, error.sqliteErrcode].join('|'), 'true|ERR_SQLITE_ERROR|5');
    assert.match(error.message, /database is locked/);
    return true;
  });
});
test('函数路径复用只读连接并支持失效，固定路径读完即关', sqliteOnly, async (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'reuse.db');
  let reads = 0;
  const counting = { DatabaseSync: class extends nodeSqlite.DatabaseSync { constructor(...args) { super(...args); if (args[1] && args[1].readOnly) reads += 1; } } };
  const db = createSessionDb({ dbPath: () => dbPath, nodeSqlite: counting });
  await db.run('CREATE TABLE t (v TEXT);');
  await db.run("INSERT INTO t (v) VALUES ('a');");
  assert.deepEqual((await db.all('SELECT v FROM t;')).map((row) => row.v), ['a']);
  await db.all('SELECT v FROM t;');
  assert.equal(reads, 1);
  const external = new nodeSqlite.DatabaseSync(dbPath);
  try { external.prepare("INSERT INTO t (v) VALUES ('b')").run(); external.exec('ALTER TABLE t ADD COLUMN extra TEXT'); } finally { external.close(); }
  const rows = await db.all('SELECT v, extra FROM t ORDER BY rowid;');
  assert.deepEqual([rows.map((row) => row.v), rows[0].extra, reads], [['a', 'b'], null, 1]);
  assert.equal(invalidateReadCache(dbPath), 1);
  assert.deepEqual((await db.all('SELECT v FROM t;')).map((row) => row.v), ['a', 'b']);
  assert.equal(reads, 2);
  assert.equal(invalidateReadCache(), 1);
  assert.equal(invalidateReadCache(), 0);
  const oneOffPath = path.join(root, 'one-off.db');
  let oneOffReads = 0;
  const oneOffCounting = { DatabaseSync: class extends nodeSqlite.DatabaseSync { constructor(...args) { super(...args); if (args[1] && args[1].readOnly) oneOffReads += 1; } } };
  const oneOff = createSessionDb({ dbPath: oneOffPath, nodeSqlite: oneOffCounting });
  await oneOff.run('CREATE TABLE t (v TEXT);');
  await oneOff.run("INSERT INTO t (v) VALUES ('a');");
  await oneOff.all('SELECT v FROM t;');
  await oneOff.all('SELECT v FROM t;');
  assert.equal(oneOffReads, 2);
  assert.equal(invalidateReadCache(oneOffPath), 0);
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(fs.existsSync(root), false);
});
test('复用连接异常时关闭并从缓存删除，重建一次后直接返回结果', async (t) => {
  const root = tempRoot(t);
  const dbPath = emptyFile(root, 'rebuild.db');
  const broken = new Set();
  let constructed = 0; let closed = 0;
  const fakeSqlite = { DatabaseSync: class {
    constructor() { constructed += 1; this.id = constructed; }
    exec() {}
    prepare() { const id = this.id; return { all: () => { if (broken.has(id)) throw new Error('database is locked'); return [{ value: id }]; } }; }
    close() { closed += 1; }
  } };
  const db = createSessionDb({ dbPath: () => dbPath, nodeSqlite: fakeSqlite, readRetryDelaysMs: [0, 0, 0] });
  assert.deepEqual((await db.all('SELECT 1;')).map((row) => row.value), [1]);
  broken.add(1);
  assert.deepEqual((await db.all('SELECT 1;')).map((row) => row.value), [2]);
  assert.deepEqual([constructed, closed], [2, 1]);
});
test('sqlite3 CLI 回退把库被锁映射成不可读，并复用读预算', async (t) => {
  const root = tempRoot(t);
  const dbPath = emptyFile(root, 'cli.db');
  const lockedError = () => new Error('sqlite3 CLI 执行失败(1): Runtime error: database is locked');
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls <= 2) throw lockedError(); return JSON.stringify([{ value: 7 }]); };
  assert.deepEqual((await createSessionDb({ dbPath, disableNodeSqlite: true, cliRunner: flaky, readRetryDelaysMs: [0, 0] }).all('SELECT 7 AS value;')).map((row) => row.value), [7]);
  assert.equal(calls, 3);
  let attempts = 0;
  const alwaysLocked = async () => { attempts += 1; throw lockedError(); };
  await assert.rejects(() => createSessionDb({ dbPath, disableNodeSqlite: true, cliRunner: alwaysLocked, readRetryDelaysMs: [0] }).all('SELECT 1;'),
    (error) => error.code === SESSION_DB_UNREADABLE && error.retryable === true);
  assert.equal(attempts, 2);
  let budgetCalls = 0;
  const budgetLocked = async () => { budgetCalls += 1; throw lockedError(); };
  await assert.rejects(() => createSessionDb({ dbPath, disableNodeSqlite: true, cliRunner: budgetLocked, readRetryDelaysMs: [900, 900] }).all('SELECT 1;'));
  assert.equal(budgetCalls, 2);
  const seen = [];
  const capturing = async (command, args, input) => { seen.push({ command, args, input }); return '[]'; };
  await createSessionDb({ dbPath, disableNodeSqlite: true, cliRunner: capturing }).all('SELECT 1;');
  assert.deepEqual(seen[0].args.slice(0, 2), ['-readonly', '-json']);
  assert.match(seen[0].input, /^\.timeout \d+\n/);
});
test('daemon 与 inject 对缺库返回空态，对不可读返回可重试状态并保留自动同步偏好', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(daemon, /if \(e && e\.code === SESSION_DB_MISSING\) \{[\s\S]{0,600}sessionDbMissing: true,[\s\S]{0,300}sessionDbPath: e\.dbPath \|\| ''/);
  assert.match(daemon, /if \(e && e\.code === SESSION_DB_UNREADABLE\) \{[\s\S]{0,500}json\(res, 503, \{[\s\S]{0,300}sessionDbUnreadable: true/);
  assert.match(daemon, /autoCopyAll, ownership: null/);
  assert.doesNotMatch(daemon, /autoCopyAll: false/);
  const inject = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(inject, /if \(d && d\.sessionDbMissing\) \{[\s\S]{0,700}listEl\.innerHTML = '<div class="wbs-empty">'/);
  assert.match(inject, /var unreadable = failure\.sessionDbUnreadable === true;/);
  assert.match(inject, /id="wbs-sess-retry"/);
  assert.match(inject, /sessionsState\.autoCopyAll = !!\(d && d\.autoCopyAll\);/);
});
