'use strict';
// 共享池备份/恢复路径、去重中断后的会话行补回与按实际表名查询的归属恢复。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const rowRestore = require('../../shared-pool-row-restore.js');
const sharedPool = require('../../shared-session-pool.js');
const { getProfile } = require('../../profiles.js');

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-row-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function createDb(file, rows, options = {}) {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, cwd TEXT, space_id TEXT, updated_at INTEGER);');
  if (options.extraColumn) db.exec('ALTER TABLE sessions ADD COLUMN brand_new TEXT;');
  const insert = db.prepare('INSERT INTO sessions (id, user_id, title, cwd, space_id, updated_at) VALUES (?,?,?,?,?,?);');
  for (const row of rows) insert.run(row.id, row.user_id, row.title, row.cwd, row.space_id, row.updated_at);
  db.close();
}

function sessionIds(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const ids = db.prepare('SELECT id FROM sessions ORDER BY id;').all().map((row) => String(row.id)); db.close();
  return ids;
}

function readRow(file, id) {
  const db = new DatabaseSync(file, { readOnly: true });
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?;').get(id); db.close();
  return row;
}

const ALL_ROWS = [
  { id: 'keep-1', user_id: 'uid-a', title: '保留的会话', cwd: 'D:/proj', space_id: 'space-1', updated_at: 100 },
  { id: 'gone-1', user_id: 'uid-a', title: '被删掉的副本一', cwd: 'D:/proj', space_id: 'space-1', updated_at: 90 },
  { id: 'gone-2', user_id: 'uid-b', title: '被删掉的副本二', cwd: 'D:/other', space_id: '', updated_at: 80 },
  { id: 'gone-3', user_id: 'uid-b', title: '被删掉的副本三', cwd: '', space_id: '', updated_at: 70 },
];
const ALL_IDS = ALL_ROWS.map((row) => row.id);

function interruptedPair(t) {
  const root = tempDir(t), backupDb = path.join(root, 'backup.db'), liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS); createDb(liveDb, ALL_ROWS.filter((row) => row.id === 'keep-1'));
  return { root, backupDb, liveDb };
}

test('按 id 从备份库补回主库缺失行并保留字段原样，重复执行幂等', (t) => {
  const { backupDb, liveDb } = interruptedPair(t);
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ALL_IDS });
  assert.deepEqual([plan.error, plan.missing, plan.columns.includes('id'), plan.rows.length], ['', ['gone-1', 'gone-2', 'gone-3'], true, 3], '只补主库没有的 id');
  assert.equal(rowRestore.applyRowRestore({ plan, liveDbPath: liveDb }).inserted, 3);
  assert.deepEqual(sessionIds(liveDb), ['gone-1', 'gone-2', 'gone-3', 'keep-1']);
  const restored = readRow(liveDb, 'gone-2');
  assert.deepEqual([String(restored.title), String(restored.user_id), String(restored.cwd), Number(restored.updated_at)], ['被删掉的副本二', 'uid-b', 'D:/other', 80]);
  const again = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ALL_IDS });
  assert.deepEqual([again.error, again.missing, rowRestore.applyRowRestore({ plan: again, liveDbPath: liveDb }).inserted], ['', [], 0], '第二次计划为空');
});

test('备份库多出的列不写主库，备份库缺失明确报错，空 ids 不读库', (t) => {
  const root = tempDir(t), backupDb = path.join(root, 'backup.db'), liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS, { extraColumn: true });
  createDb(liveDb, []);
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ['gone-1', 'keep-1'] });
  assert.deepEqual([plan.error, plan.columns.includes('brand_new'), rowRestore.applyRowRestore({ plan, liveDbPath: liveDb }).inserted], ['', false, 2], '主库没有的列必须跳过');
  const missing = rowRestore.planRowRestore({ backupDbPath: path.join(root, 'missing.db'), liveDbPath: liveDb, ids: ['gone-1'] });
  assert.deepEqual([missing.error, rowRestore.applyRowRestore({ plan: missing, liveDbPath: liveDb }).inserted], ['backup-db-missing', 0]);
  const noIds = rowRestore.planRowRestore({ backupDbPath: path.join(root, 'missing.db'), liveDbPath: liveDb, ids: [] });
  assert.deepEqual([noIds.error, rowRestore.applyRowRestore({ plan: noIds, liveDbPath: liveDb }).inserted], ['', 0], '没有 id 时不需要读库');
});

test('CodeDaddy 的 conversations 表同样能补回缺失行', (t) => {
  const root = tempDir(t), backupDb = path.join(root, 'backup.db'), liveDb = path.join(root, 'live.db');
  const rows = [{ id: 'c-keep', user_id: 'uid-a', title: '保留', workspace: 'D:/proj', updated_at: 100 }, { id: 'c-gone', user_id: 'uid-b', title: '被删副本', workspace: 'D:/proj', updated_at: 90 }];
  for (const [file, list] of [[backupDb, rows], [liveDb, rows.filter((row) => row.id === 'c-keep')]]) {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, workspace TEXT, updated_at INTEGER);');
    const insert = db.prepare('INSERT INTO conversations (id, user_id, title, workspace, updated_at) VALUES (?,?,?,?,?);');
    for (const row of list) insert.run(row.id, row.user_id, row.title, row.workspace, row.updated_at);
    db.close();
  }
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: rows.map((row) => row.id) });
  assert.deepEqual([plan.error, plan.missing, rowRestore.applyRowRestore({ plan, liveDbPath: liveDb }).inserted], ['', ['c-gone'], 1]);
  const db = new DatabaseSync(liveDb, { readOnly: true });
  const restored = db.prepare('SELECT title, workspace FROM conversations WHERE id = ?;').get('c-gone'); db.close();
  assert.deepEqual([String(restored.title), String(restored.workspace)], ['被删副本', 'D:/proj']);
});

test('模型切换事件随会话行补回，事件表缺失明确报错', (t) => {
  const root = tempDir(t), backupDb = path.join(root, 'backup.db'), liveDb = path.join(root, 'live.db');
  createDb(backupDb, ALL_ROWS);
  createDb(liveDb, ALL_ROWS.filter((row) => row.id === 'keep-1'));
  const seed = (file, events) => {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE session_model_switch_events (id INTEGER PRIMARY KEY, session_id TEXT, user_id TEXT, model TEXT);');
    const insert = db.prepare('INSERT INTO session_model_switch_events (id, session_id, user_id, model) VALUES (?,?,?,?);');
    for (const event of events) insert.run(event.id, event.session_id, event.user_id, event.model);
    db.close();
  };
  seed(backupDb, [{ id: 1, session_id: 'keep-1', user_id: 'uid-a', model: 'm-keep' }, { id: 2, session_id: 'gone-1', user_id: 'uid-a', model: 'm-1' }, { id: 3, session_id: 'gone-2', user_id: 'uid-b', model: 'm-2' }]);
  seed(liveDb, [{ id: 1, session_id: 'keep-1', user_id: 'uid-a', model: 'm-keep' }]);
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ALL_IDS });
  const applied = rowRestore.applyRowRestore({ plan, liveDbPath: liveDb });
  assert.deepEqual([plan.error, plan.eventRows.length, applied.inserted, applied.eventsInserted], ['', 2, 3, 2], '只补主库缺失的模型切换事件');
  const db = new DatabaseSync(liveDb, { readOnly: true });
  const events = db.prepare('SELECT id, session_id, model FROM session_model_switch_events ORDER BY id;').all(); db.close();
  assert.deepEqual(events.map((row) => [Number(row.id), String(row.session_id), String(row.model)]), [[1, 'keep-1', 'm-keep'], [2, 'gone-1', 'm-1'], [3, 'gone-2', 'm-2']]);
  assert.equal(rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ALL_IDS }).eventRows.length, 0, '补回后不重复补事件');

  const liveWithoutEvents = path.join(root, 'live-no-events.db');
  createDb(liveWithoutEvents, ALL_ROWS.filter((row) => row.id === 'keep-1'));
  const tableMissing = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveWithoutEvents, ids: ALL_IDS });
  assert.deepEqual([tableMissing.eventError, tableMissing.error], ['event-table-missing', 'event-table-missing'], '调用方看到 error 必须保留恢复状态');
});

test('主库缺失不创建空文件，写入失败整批回滚', (t) => {
  const { backupDb, liveDb, root } = interruptedPair(t);
  const plan = rowRestore.planRowRestore({ backupDbPath: backupDb, liveDbPath: liveDb, ids: ALL_IDS });
  const missingLive = path.join(root, 'not-created.db');
  const missingApplied = rowRestore.applyRowRestore({ plan, liveDbPath: missingLive });
  assert.deepEqual([missingApplied.inserted, missingApplied.error, fs.existsSync(missingLive)], [0, 'live-db-missing', false], '缺失主库不得被创建成空文件');
  assert.equal(rowRestore.applyRowRestore({ plan: { columns: ['id'], rows: [{ id: 'x' }] }, liveDbPath: '' }).error, 'live-db-missing');

  const rollbackDir = tempDir(t);
  const rollbackBackup = path.join(rollbackDir, 'backup.db'), rollbackLive = path.join(rollbackDir, 'live.db');
  createDb(rollbackBackup, ALL_ROWS);
  const db = new DatabaseSync(rollbackLive);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, cwd TEXT, space_id TEXT, updated_at INTEGER);');
  db.exec("CREATE TRIGGER block_bad BEFORE INSERT ON sessions WHEN NEW.id = 'gone-2' BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  db.close();
  const rollbackPlan = rowRestore.planRowRestore({ backupDbPath: rollbackBackup, liveDbPath: rollbackLive, ids: ['gone-1', 'gone-2', 'gone-3'] });
  const applied = rowRestore.applyRowRestore({ plan: rollbackPlan, liveDbPath: rollbackLive });
  assert.deepEqual([rollbackPlan.error, rollbackPlan.rows.length, applied.inserted, /boom/.test(applied.error), sessionIds(rollbackLive)], ['', 3, 0, true, []], '事务必须整体回滚');
});

// 共享池备份/恢复必须走同一个会话库路径来源：CodeDaddy 的 catalog 库是
// <dataRoot>/codebuddy.db，不能和 IDE 会话索引库（codebuddy-sessions.vscdb）混用。
function readSource(...segments) {
  return fs.readFileSync(path.join(__dirname, '..', '..', ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

const daemon = readSource('daemon.js');
const daemonSource = daemon;
const helper = daemon.match(/function sharedPoolSessionDbPath\(\) \{[\s\S]*?\n\}/);
assert.ok(helper, 'daemon 必须提供唯一的共享池会话库路径 helper');

function sessionDbPathFor(profile) {
  const sandbox = {
    path,
    PROFILE: profile,
    sharedPoolDbFileName: () => profile.capabilities.poolDbName,
    // 会话库路径在 daemon 里经过运行期解析（数据目录被迁移时会自动切换），
    // 这里只需验证 WorkBuddy 走会话库、CodeDaddy 走 catalog 库的分支关系。
    resolveSessionDbPath: () => profile.sessionDb,
  };
  vm.createContext(sandbox);
  vm.runInContext(helper[0] + '\nthis.pick = sharedPoolSessionDbPath;', sandbox);
  return sandbox.pick();
}

test('CodeDaddy 备份/恢复指向 catalog 库，WorkBuddy 保持 sessionDb', () => {
  const codebuddy = getProfile('codebuddy-cn');
  assert.equal(codebuddy.capabilities.poolDbName, 'codebuddy.db');
  assert.equal(
    sessionDbPathFor(codebuddy),
    path.join(codebuddy.dataRoot, 'codebuddy.db'),
    'CodeDaddy 必须备份 ~/.codebuddy/codebuddy.db'
  );
  assert.notEqual(sessionDbPathFor(codebuddy), codebuddy.sessionDb, '不能覆盖 IDE 会话索引库');

  const workbuddy = getProfile('workbuddy-cn');
  assert.equal(workbuddy.capabilities.poolDbName, 'workbuddy.db');
  assert.equal(sessionDbPathFor(workbuddy), workbuddy.sessionDb, 'WorkBuddy 行为必须保持不变');
});

test('启用备份与恢复都使用同一 helper，不再各自拼路径', () => {
  assert.match(helper[0], /PROFILE\.capabilities\.poolDbName === 'codebuddy\.db'/,
    '判定必须来自 capabilities.poolDbName，而不是 kind 或硬编码路径');
  assert.match(helper[0], /path\.join\(PROFILE\.dataRoot, sharedPoolDbFileName\(\)\)/);

  const calls = daemon.match(/(?:backupSharedPoolState|restoreSharedPoolState)\(\{[\s\S]*?\n\s*\}\);/g) || [];
  assert.equal(calls.length, 3, '应覆盖两条启用备份与一条恢复调用');
  for (const call of calls) {
    assert.match(
      call.replace(/\s+/g, ' '),
      /sessionDbPath: sharedPoolSessionDbPath\(\)/,
      '每次备份/恢复都必须使用唯一路径来源: ' + call.split('\n')[0]
    );
  }
  assert.doesNotMatch(daemon, /sessionDbPath: PROFILE\.sessionDb/);
  assert.doesNotMatch(daemon, /path\.join\(PROFILE\.dataRoot, 'codebuddy\.db'\)/,
    '不能再有绕过 helper 的硬编码 catalog 路径');
});

// 共享池备份会话表名随产品线不同，归属恢复必须按实际表名查询。
function sliceFunction(name) {
  const start = daemonSource.indexOf(`function ${name}(`);
  assert.ok(start > 0, `找不到 ${name}`);
  const end = daemonSource.indexOf('\nfunction ', start + 10);
  return daemonSource.slice(start, end === -1 ? daemonSource.length : end);
}

function runFunction(name) {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(sliceFunction(name) + '\nthis.fn = ' + name + ';', sandbox);
  return sandbox.fn;
}

function makeDb(t, tables) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-owner-table-'));
  const db = new DatabaseSync(path.join(dir, 'pool.db'));
  for (const table of tables) db.exec('CREATE TABLE ' + table + ' (id TEXT PRIMARY KEY, user_id TEXT)');
  if (tables[0] !== 'catalog_metadata') {
    db.exec("INSERT INTO " + tables[0] + " (id, user_id) VALUES ('s1', 'account-a')");
  }
  t.after(() => {
    try { db.close(); } catch (_) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });
  return db;
}

test('备份库按实际会话表名识别，与行级补回口径一致', (t) => {
  const pickSessionTable = runFunction('pickSessionTable');
  const cases = [
    [['sessions'], 'sessions', true],
    [['conversations'], 'conversations', true],
    [['conversations', 'sessions'], 'sessions', false],
    [['catalog_metadata'], '', false],
  ];
  for (const [tables, expected, hasRows] of cases) {
    const db = makeDb(t, tables);
    assert.equal(pickSessionTable(db), expected, tables.join(','));
    assert.equal(rowRestore.pickSessionTable(db), expected, '行级补回同口径 ' + tables.join(','));
    if (hasRows) {
      const rows = db.prepare('SELECT id, user_id FROM ' + pickSessionTable(db) + ';').all();
      assert.deepEqual(rows.map((row) => [row.id, row.user_id]), [['s1', 'account-a']]);
    }
  }
});

test('归属恢复必须按 pickSessionTable 解析的表名查询', () => {
  const start = daemonSource.indexOf('async function bootstrapOwnerPeriodsFromBackup()');
  assert.notEqual(start, -1);
  const end = daemonSource.indexOf('\nasync function ', start + 10);
  const block = daemonSource.slice(start, end === -1 ? daemonSource.length : end);
  assert.match(block, /const table = pickSessionTable\(db\);/);
  assert.match(block, /SELECT id, user_id FROM \$\{table\};/);
  assert.doesNotMatch(block, /FROM sessions;\s*'\)\.all\(\)/);
});

test('daemon 与共享池的合法会话 id 判定一致', () => {
  const sandbox = { module: { exports: {} }, path };
  vm.createContext(sandbox);
  vm.runInContext('const MAX_SESSION_ID_LENGTH = 200;\n' + sliceFunction('isValidSessionId') + '\nthis.fn = isValidSessionId;', sandbox);
  const longValid = 'x'.repeat(200);
  const tooLong = 'x'.repeat(201);
  const cases = [
    null, undefined, 123, '', '.', '..', ' ', 'abc', '会话-1', 'a b', 'x'.repeat(10), longValid, tooLong,
    'a/b', 'a\\b', 'a\u0000b', 'a\u001fb', 'a\u007fb', ' x', 'x ', '.x', 'x.', 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b',
    'con', 'CON', 'con.txt', 'prn', 'aux', 'nul', 'com1', 'com1.log', 'lpt9', 'C:foo', 'C:', '/abs', '\\abs', 'console', 'com10', 'lpt0',
  ];
  for (const value of cases) {
    assert.equal(sharedPool.isFingerprintableSessionId(value), sandbox.fn(value), JSON.stringify(value));
  }
});
