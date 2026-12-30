'use strict';

// 官方定时任务跨账号同步：水位对齐、CodeDaddy 独立任务库与同步范围设置。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync } = require('../../official-automation-sync.js');
const { readAutomationSyncSettings, writeAutomationSyncSettings, markOfficialAutomationsSeen } = require('../../automation-account-sync.js');

const NOW = new Date(2026, 11, 10, 10, 0, 0, 0).getTime();
const slot = (day) => new Date(2026, 11, day, 8, 30, 0, 0).getTime();
const TOMORROW = slot(11), TODAY = slot(10), YESTERDAY = slot(9);
const INT_COLUMNS = new Set(['next_run_at', 'last_run_at', 'created_at', 'updated_at', 'deleted_at']);
const ROW = {
  id: '', owner_user_id: '', name: '备货单打标签', prompt: '给今天的备货单打标签', status: 'ACTIVE',
  schedule_type: 'recurring', next_run_at: null, last_run_at: null, rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30',
  scheduled_at: null, created_at: 1000, updated_at: 1000, deleted_at: null,
};
const WB_COLUMNS = Object.keys(ROW);

function insert(raw, id, uid, overrides = {}) {
  const row = { ...ROW, ...overrides, id, owner_user_id: uid };
  raw.prepare(`INSERT INTO automations (${WB_COLUMNS.join(', ')}) VALUES (${WB_COLUMNS.map(() => '?').join(', ')})`)
    .run(...WB_COLUMNS.map((column) => row[column] ?? null));
}

const nextOf = (raw, uid) => {
  const row = raw.prepare('SELECT next_run_at FROM automations WHERE owner_user_id = ? AND deleted_at IS NULL').get(uid);
  return row ? row.next_run_at : undefined;
};

async function withEngine(t, scope, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-official-sync-'));
  const raw = new DatabaseSync(path.join(dir, 'workbuddy.db'));
  t.after(() => { raw.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  raw.exec(`CREATE TABLE automations (${WB_COLUMNS.map((c) => c === 'id' ? 'id TEXT PRIMARY KEY' : `${c} ${INT_COLUMNS.has(c) ? 'INTEGER' : 'TEXT'}`).join(', ')})`);
  raw.exec('CREATE TABLE automation_runtime_state (automation_id TEXT PRIMARY KEY, running INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER)');
  const db = {
    all: async (sql, params = []) => raw.prepare(sql).all(...params).map((row) => ({ ...row })),
    transaction: async (statements) => {
      raw.exec('BEGIN');
      try { statements.forEach((s) => raw.prepare(s.sql).run(...s.params)); raw.exec('COMMIT'); }
      catch (error) { raw.exec('ROLLBACK'); throw error; }
    },
  };
  let seed = 0;
  const engine = createOfficialAutomationSync({
    db, dataDir: dir, mappingFile: path.join(dir, 'official-automation-sync.json'),
    getAccountUids: async () => ['uid-a', 'uid-b', 'uid-c'], getScope: () => scope, now: () => NOW,
    idFactory: () => `0000000${seed += 1}-1111-2222-3333-444444444444`,
  });
  await run({ engine, raw });
}

test('默认每账号模式不改动任何 next_run_at', async (t) => {
  await withEngine(t, 'per-account', async ({ engine, raw }) => {
    insert(raw, 'a1', 'uid-a', { next_run_at: TOMORROW });
    insert(raw, 'b1', 'uid-b', { next_run_at: YESTERDAY });
    assert.deepEqual([(await engine('uid-a', 'uid-b')).aligned, nextOf(raw, 'uid-b')], [0, YESTERDAY]);
  });
});

test('共享执行模式把落后副本推到组内水位，新副本继承水位，已对齐不重复写', async (t) => {
  await withEngine(t, 'once', async ({ engine, raw }) => {
    insert(raw, 'a1', 'uid-a', { next_run_at: YESTERDAY });
    insert(raw, 'b1', 'uid-b', { next_run_at: TOMORROW });
    const result = await engine('uid-a', 'uid-b');
    assert.deepEqual(
      [result.aligned, result.copied, nextOf(raw, 'uid-a'), nextOf(raw, 'uid-c'), (await engine('uid-a', 'uid-b')).aligned],
      [1, 1, TOMORROW, TOMORROW, 0]
    );
  });
});

test('过去槽位保持原样，成员执行中时水位抬到下一个真实槽位', async (t) => {
  await withEngine(t, 'once', async ({ engine, raw }) => {
    insert(raw, 'a1', 'uid-a', { next_run_at: YESTERDAY });
    insert(raw, 'b1', 'uid-b', { next_run_at: YESTERDAY - 86400000 });
    assert.deepEqual([(await engine('uid-a', 'uid-b')).aligned, nextOf(raw, 'uid-b')], [0, YESTERDAY - 86400000]);
  });
  await withEngine(t, 'once', async ({ engine, raw }) => {
    insert(raw, 'a1', 'uid-a', { next_run_at: TODAY });
    insert(raw, 'b1', 'uid-b', { next_run_at: YESTERDAY });
    raw.prepare('INSERT INTO automation_runtime_state (automation_id, running) VALUES (?, 1)').run('a1');
    const result = await engine('uid-a', 'uid-b');
    assert.deepEqual([result.aligned, nextOf(raw, 'uid-a'), nextOf(raw, 'uid-b')], [2, TOMORROW, TOMORROW]);
  });
});

test('一次性任务执行后其余副本清空触发时间，暂停副本不传播', async (t) => {
  const once = { schedule_type: 'once', rrule: '', scheduled_at: new Date(TOMORROW).toISOString() };
  await withEngine(t, 'once', async ({ engine, raw }) => {
    insert(raw, 'a1', 'uid-a', { ...once, next_run_at: null });
    insert(raw, 'b1', 'uid-b', { ...once, next_run_at: TOMORROW });
    assert.deepEqual([(await engine('uid-a', 'uid-b')).aligned, nextOf(raw, 'uid-b')], [1, null]);
  });
  await withEngine(t, 'once', async ({ engine, raw }) => {
    insert(raw, 'a1', 'uid-a', { ...once, status: 'PAUSED', next_run_at: null });
    insert(raw, 'b1', 'uid-b', { ...once, next_run_at: TOMORROW });
    assert.deepEqual([(await engine('uid-a', 'uid-b')).aligned, nextOf(raw, 'uid-b')], [0, TOMORROW]);
  });
});

// CodeDaddy 官方定时任务库（user_id 表、无软删列）的同步行为锁。
const LATER = new Date(2026, 11, 11, 8, 30, 0, 0).getTime();
const UID_A = 'aaaaaaaa-1111-4111-8111-111111111111', UID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const CB_COLUMNS = ['id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at', 'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'skills_json', 'model_id', 'model_is_thinking', 'model_effort', 'model_context_length', 'last_conversation_id_map', 'created_at', 'updated_at', 'push_to_wechat', 'permission_mode', 'user_id'];

function openCodeBuddyDatabase(t, { createTable = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codebuddy-automation-')), raw = new DatabaseSync(path.join(dir, 'automations.db'));
  t.after(() => { try { raw.close(); } catch (_) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
  if (createTable) raw.exec(`CREATE TABLE automations (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, schedule_type TEXT NOT NULL DEFAULT 'recurring', next_run_at INTEGER, last_run_at INTEGER, cwds TEXT NOT NULL DEFAULT '[]', rrule TEXT NOT NULL DEFAULT '', scheduled_at TEXT, valid_from TEXT, valid_until TEXT, skills_json TEXT NOT NULL DEFAULT '[]', model_id TEXT, model_is_thinking INTEGER NOT NULL DEFAULT 0, model_effort TEXT, model_context_length TEXT, last_conversation_id_map TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, push_to_wechat INTEGER NOT NULL DEFAULT 0, permission_mode TEXT NOT NULL DEFAULT '', user_id TEXT)`);
  const db = {
    all: async (sql, params = []) => raw.prepare(sql).all(...params).map((row) => ({ ...row })),
    transaction: async (statements) => { raw.exec('BEGIN'); try { for (const item of statements) raw.prepare(item.sql).run(...item.params); raw.exec('COMMIT'); } catch (error) { raw.exec('ROLLBACK'); throw error; } },
  };
  return { db, raw, dir };
}
function makeRow(overrides = {}) {
  return {
    id: 'task-a', name: '每日 AI 新闻推送', prompt: '关注当天 AI 领域的重要动态', status: 'ACTIVE', schedule_type: 'recurring', next_run_at: LATER, last_run_at: null,
    cwds: '[]', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30', scheduled_at: null, valid_from: null, valid_until: null, skills_json: '[]', model_id: null,
    model_is_thinking: 0, model_effort: null, model_context_length: null, last_conversation_id_map: '{}', created_at: 1000, updated_at: 1000,
    push_to_wechat: 0, permission_mode: 'fullAccess', user_id: UID_A, ...overrides,
  };
}
function insertRow(raw, row) {
  raw.prepare(`INSERT INTO automations (${CB_COLUMNS.join(', ')}) VALUES (${CB_COLUMNS.map(() => '?').join(', ')})`).run(...CB_COLUMNS.map((column) => row[column]));
}
function createEngine(fixture) {
  return createOfficialAutomationSync({ dataDir: fixture.dir, db: fixture.db, now: () => NOW, idFactory: () => 'cccccccc-3333-4333-8333-333333333333', getAccountUids: () => [UID_A, UID_B], getScope: () => 'per-account' });
}

test('CodeDaddy 独立任务库可识别，缺表返回不支持', async (t) => {
  const fixture = openCodeBuddyDatabase(t); insertRow(fixture.raw, makeRow());
  assert.equal(await createEngine(fixture).supports(), true, 'user_id 表必须被识别为可用任务库');
  const missing = openCodeBuddyDatabase(t, { createTable: false });
  assert.equal(await createEngine(missing).supports(), false, '缺表必须返回不支持而不能抛出');
});

test('切号复制保留定义列且不写本地索引列，模型参数变更会同步更新', async (t) => {
  const fixture = openCodeBuddyDatabase(t);
  insertRow(fixture.raw, makeRow({ model_effort: 'high', model_context_length: '200000', last_conversation_id_map: '{"local-a":"conv-a"}' }));
  const engine = createEngine(fixture), first = await engine(UID_A, UID_B);
  assert.equal(first.copied, 1, '目标账号必须得到一份副本');
  const copied = fixture.raw.prepare('SELECT * FROM automations WHERE user_id = ?').get(UID_B);
  assert.equal(copied.id, 'cccccccc-3333-4333-8333-333333333333'); assert.equal(copied.name, '每日 AI 新闻推送'); assert.equal(copied.rrule, 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30'); assert.equal(copied.permission_mode, 'fullAccess');
  assert.equal(copied.model_effort, 'high'); assert.equal(copied.model_context_length, '200000'); assert.equal(copied.last_conversation_id_map, '{}', '本地会话索引列不能随定义复制');
  fixture.raw.prepare('UPDATE automations SET last_conversation_id_map = ? WHERE user_id = ?').run('{"local-b":"conv-b"}', UID_B);
  fixture.raw.prepare('UPDATE automations SET model_effort = ?, updated_at = ? WHERE user_id = ?').run('low', 2000, UID_A);
  const second = await engine(UID_A, UID_B);
  assert.equal(second.updated, 1, '模型参数变化必须被指纹识别并更新目标副本');
  const updated = fixture.raw.prepare('SELECT * FROM automations WHERE user_id = ?').get(UID_B);
  assert.equal(updated.model_effort, 'low'); assert.equal(updated.last_conversation_id_map, '{"local-b":"conv-b"}', '同步更新不能覆盖本地索引列');
});

test('任务列表按同步组合并两个账号副本', async (t) => {
  const fixture = openCodeBuddyDatabase(t); insertRow(fixture.raw, makeRow());
  const engine = createEngine(fixture); await engine(UID_A, UID_B);
  const listed = await engine.list(UID_B);
  assert.equal(listed.groups.length, 1, '同一任务的两个账号副本只能算一组'); assert.equal(listed.groups[0].name, '每日 AI 新闻推送'); assert.equal(listed.groups[0].scope, 'per-account');
  assert.deepEqual(listed.groups[0].accounts.map((account) => account.uid).sort(), [UID_A, UID_B].sort());
});

test('执行范围改成就跑一次会统一水位，删除走物理删除', async (t) => {
  const fixture = openCodeBuddyDatabase(t); insertRow(fixture.raw, makeRow());
  const engine = createEngine(fixture); await engine(UID_A, UID_B);
  fixture.raw.prepare('UPDATE automations SET next_run_at = ? WHERE user_id = ?').run(NOW + 86400000, UID_B);
  const listed = await engine.list(UID_A);
  await engine.setGroupScope(listed.groups[0].id, 'once', UID_A);
  assert.deepEqual(fixture.raw.prepare('SELECT DISTINCT next_run_at FROM automations').all().map((row) => row.next_run_at), [NOW + 86400000], '共享执行只能留一个水位');
  assert.equal((await engine.removeGroup(listed.groups[0].id, UID_A)).deleted, 2);
  assert.equal(fixture.raw.prepare('SELECT COUNT(*) AS n FROM automations').get().n, 0, '没有 deleted_at 的表必须物理删除');
});

// 同步范围设置：默认每账号、非法范围不破坏已有设置、已读时间切换时保留。
function withDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sync-settings-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('同步设置默认每账号执行，旧文件与非法范围都不破坏已有设置', () => withDir((dir) => {
  assert.deepStrictEqual(readAutomationSyncSettings(dir), { enabled: false, officialScope: 'per-account', officialAckAt: 0 });
  fs.writeFileSync(path.join(dir, 'automation-sync.json'), JSON.stringify({ enabled: true }));
  assert.deepStrictEqual(readAutomationSyncSettings(dir), { enabled: true, officialScope: 'per-account', officialAckAt: 0 });
  assert.deepStrictEqual(writeAutomationSyncSettings(dir, true, 'once'), { enabled: true, officialScope: 'once', officialAckAt: 0 });
  assert.strictEqual(writeAutomationSyncSettings(dir, false).officialScope, 'once');
  assert.strictEqual(readAutomationSyncSettings(dir).enabled, false);
  assert.strictEqual(writeAutomationSyncSettings(dir, true, 'nonsense').officialScope, 'once');
}));

test('已读时间在切换开关与执行范围时保留', () => withDir((dir) => {
  writeAutomationSyncSettings(dir, true, 'once');
  const seen = markOfficialAutomationsSeen(dir, 1755000000000);
  assert.strictEqual(seen.officialAckAt, 1755000000000);
  assert.strictEqual(seen.enabled, true);
  assert.strictEqual(seen.officialScope, 'once');
  const saved = writeAutomationSyncSettings(dir, true, 'per-account');
  assert.strictEqual(saved.officialAckAt, 1755000000000);
  assert.strictEqual(readAutomationSyncSettings(dir).officialAckAt, 1755000000000);
}));
