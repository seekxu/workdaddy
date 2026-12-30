'use strict';
// 官方定时任务列表：按同步组聚合、逐组执行范围、整组删除与不被同步复活。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync } = require('../../official-automation-sync.js');

const NOW = new Date(2026, 11, 10, 10, 0, 0, 0).getTime();
const TOMORROW_SLOT = new Date(2026, 11, 11, 8, 30, 0, 0).getTime();
const YESTERDAY_SLOT = new Date(2026, 11, 9, 8, 30, 0, 0).getTime();
const ACCOUNTS = ['uid-a', 'uid-b', 'uid-c'];

const COLUMNS = ['id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at', 'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'model_id', 'model_is_thinking', 'skills_json', 'push_to_wechat', 'push_to_wecom_bot', 'owner_user_id', 'owner_status', 'owner_source', 'expert_id', 'expert_marketplace', 'connector_ids_json', 'permission_mode', 'created_at', 'updated_at', 'deleted_at', 'wecom_bot_source', 'context_window', 'reasoning_effort', 'workspace_scope', 'wecom_bot_chat_id'];
const INT_COLUMNS = new Set(['next_run_at', 'last_run_at', 'created_at', 'updated_at', 'deleted_at']);

function openDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-official-catalog-'));
  const raw = new DatabaseSync(path.join(dir, 'workbuddy.db'));
  raw.exec(`CREATE TABLE automations (${COLUMNS.map((column) => column === 'id' ? 'id TEXT PRIMARY KEY' : `${column} ${INT_COLUMNS.has(column) ? 'INTEGER' : 'TEXT'}`).join(', ')})`);
  raw.exec('CREATE TABLE automation_runtime_state (automation_id TEXT PRIMARY KEY, running INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER)');
  const db = {
    async all(sql, params = []) { return raw.prepare(sql).all(...params).map((row) => ({ ...row })); },
    async transaction(statements) {
      raw.exec('BEGIN');
      try {
        for (const statement of statements) raw.prepare(statement.sql).run(...statement.params);
        raw.exec('COMMIT');
      } catch (error) { raw.exec('ROLLBACK'); throw error; }
    },
    close() { raw.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
  return { db, raw, dir };
}

function makeRow(overrides) {
  const row = {
    name: '备货单打标签', prompt: '给今天的备货单打标签', status: 'ACTIVE', schedule_type: 'recurring', next_run_at: null, last_run_at: null,
    cwds: '[]', rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30', scheduled_at: null, valid_from: null, valid_until: null, model_id: null,
    model_is_thinking: '0', skills_json: '[]', push_to_wechat: '0', push_to_wecom_bot: '0', owner_status: 'confirmed',
    owner_source: null, expert_id: null, expert_marketplace: null, connector_ids_json: '[]', permission_mode: null,
    created_at: 1000, updated_at: 1000, deleted_at: null, wecom_bot_source: null, context_window: null, reasoning_effort: null, workspace_scope: null, wecom_bot_chat_id: null,
  };
  return { ...row, ...overrides };
}

function insertRow(raw, row) {
  raw.prepare(`INSERT INTO automations (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`).run(...COLUMNS.map((column) => row[column]));
}
const setNext = (raw, uid, name, value) => raw.prepare('UPDATE automations SET next_run_at = ? WHERE owner_user_id = ? AND name = ?').run(value, uid, name);
const nextOf = (raw, uid, name) => raw.prepare('SELECT next_run_at FROM automations WHERE owner_user_id = ? AND name = ?').get(uid, name).next_run_at;
const liveCount = (raw) => raw.prepare('SELECT COUNT(*) AS c FROM automations WHERE deleted_at IS NULL').get().c;

async function withEngine(scope, run) {
  const { db, raw, dir } = openDatabase(), mappingFile = path.join(dir, 'official-automation-sync.json');
  const build = () => createOfficialAutomationSync({
    db, dataDir: dir, mappingFile, getAccountUids: async () => ACCOUNTS, getScope: () => scope, now: () => NOW,
    idFactory: (() => { let seed = 0; return () => `0000000${seed += 1}-1111-2222-3333-444444444444`; })(),
  });
  try { await run({ engine: build(), raw, mappingFile }); } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('任务列表按同步组聚合，逐组只跑一次只对齐该组', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    insertRow(raw, makeRow({ id: 'a2', owner_user_id: 'uid-a', name: '运单同步', prompt: '同步运单' }));
    await engine('uid-a', 'uid-b');
    let { groups } = await engine.list('uid-a');
    const target = groups.find((group) => group.name === '备货单打标签');
    assert.deepEqual([groups.length, target.accounts.length, target.scope, target.nextRunAt], [2, 3, 'per-account', TOMORROW_SLOT], '按同步组聚合不按副本行数');
    setNext(raw, 'uid-b', '备货单打标签', YESTERDAY_SLOT); setNext(raw, 'uid-b', '运单同步', YESTERDAY_SLOT);
    await engine.setGroupScope(target.id, 'once', 'uid-a');
    assert.deepEqual([nextOf(raw, 'uid-b', '备货单打标签'), nextOf(raw, 'uid-b', '运单同步')], [TOMORROW_SLOT, YESTERDAY_SLOT], '只对齐该组');
    groups = (await engine.list('uid-b')).groups;
    assert.deepEqual([groups.find((g) => g.name === '备货单打标签').scope, groups.find((g) => g.name === '运单同步').scope], ['once', 'per-account']);
  });
});

test('执行范围写入同步记录并可清除，改名后分组身份与范围不变', async () => {
  await withEngine('per-account', async ({ engine, raw, mappingFile }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const before = (await engine.list('uid-a')).groups[0];
    await engine.setGroupScope(before.id, 'once', 'uid-a');
    assert.equal(JSON.parse(fs.readFileSync(mappingFile, 'utf8')).__groups[before.id].scope, 'once');
    await engine.setGroupScope(before.id, '', 'uid-a');
    assert.equal(JSON.parse(fs.readFileSync(mappingFile, 'utf8')).__groups[before.id].scope, undefined, '清除回默认');
    let after = (await engine.list('uid-a')).groups[0];
    assert.deepEqual([after.scope, after.scopeOverride], ['per-account', '']);
    await engine.setGroupScope(before.id, 'once', 'uid-a');
    raw.prepare("UPDATE automations SET name = '备货单打标签新版', updated_at = 5000 WHERE id = 'a1'").run();
    await engine('uid-a', 'uid-b');
    after = (await engine.list('uid-b')).groups[0];
    assert.deepEqual([after.id, after.name, after.scope], [before.id, '备货单打标签新版', 'once'], '改名后分组身份不变');
  });
});

test('按组删除移除所有副本且不被同步复活，未知分组直接报错', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const group = (await engine.list('uid-a')).groups[0];
    for (const call of [() => engine.removeGroup('not-a-group', 'uid-a'), () => engine.setGroupScope('not-a-group', 'once', 'uid-a')]) await assert.rejects(call, /找不到这个定时任务/);
    assert.deepEqual([(await engine.removeGroup(group.id, 'uid-a')).deleted, liveCount(raw)], [3, 0], '一次移除所有账号副本');
    const synced = await engine('uid-b', 'uid-a');
    assert.deepEqual([synced.copied, liveCount(raw), (await engine.list('uid-a')).groups.length], [0, 0, 0], '删除后不被同步复活');
  });
});

test('宿主里删除与恢复都会同步到其它账号副本', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    raw.prepare("UPDATE automations SET deleted_at = 9000, updated_at = 9000 WHERE id = 'a1'").run();
    await engine('uid-a', 'uid-b');
    assert.equal(liveCount(raw), 0, '删除同步到所有副本');
    raw.prepare("UPDATE automations SET deleted_at = NULL, updated_at = 9500 WHERE id = 'a1'").run();
    await engine('uid-a', 'uid-b');
    assert.equal(liveCount(raw), 3, '恢复同步回所有副本');
  });
});

test('新建任务的登记时间晚于已读水位', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const before = await engine.list('uid-a');
    const ackAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 10));
    insertRow(raw, makeRow({ id: 'b1', name: '新品上新通知', prompt: '通知上新', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const fresh = (await engine.list('uid-a')).groups.find((group) => group.name === '新品上新通知');
    assert.ok(fresh, '新任务要出现在列表里');
    assert.ok(fresh.firstSeenAt > ackAt, '新任务要被标成新增');
    assert.ok(before.groups[0].firstSeenAt <= ackAt, '已看过的不该再标新增');
  });
});
