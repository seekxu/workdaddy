'use strict';

// 官方定时任务列表与逐组执行范围：分组必须和真正会被对齐的那几份副本一致，
// 删除必须按组一起下，否则下一次同步会把别的账号里仍然活着的副本当成定义
// 变更把任务复活。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync } = require('../official-automation-sync.js');

const NOW = new Date(2026, 11, 10, 10, 0, 0, 0).getTime();
const TOMORROW_SLOT = new Date(2026, 11, 11, 8, 30, 0, 0).getTime();
const YESTERDAY_SLOT = new Date(2026, 11, 9, 8, 30, 0, 0).getTime();
const ACCOUNTS = ['uid-a', 'uid-b', 'uid-c'];

const COLUMNS = [
  'id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at',
  'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'model_id',
  'model_is_thinking', 'skills_json', 'push_to_wechat', 'push_to_wecom_bot',
  'owner_user_id', 'owner_status', 'owner_source', 'expert_id', 'expert_marketplace',
  'connector_ids_json', 'permission_mode', 'created_at', 'updated_at', 'deleted_at',
  'wecom_bot_source', 'context_window', 'reasoning_effort', 'workspace_scope', 'wecom_bot_chat_id',
];

function openDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-official-catalog-'));
  const file = path.join(dir, 'workbuddy.db');
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE automations (${COLUMNS.map((column) => {
    if (column === 'id') return 'id TEXT PRIMARY KEY';
    if (column === 'next_run_at' || column === 'last_run_at' || column === 'created_at' ||
        column === 'updated_at' || column === 'deleted_at') return `${column} INTEGER`;
    return `${column} TEXT`;
  }).join(', ')})`);
  raw.exec('CREATE TABLE automation_runtime_state (automation_id TEXT PRIMARY KEY, running INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER)');
  const db = {
    async all(sql, params = []) {
      return raw.prepare(sql).all(...params).map((row) => ({ ...row }));
    },
    async transaction(statements) {
      raw.exec('BEGIN');
      try {
        for (const statement of statements) raw.prepare(statement.sql).run(...statement.params);
        raw.exec('COMMIT');
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
    close() {
      raw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return { db, raw, dir };
}

function makeRow(overrides) {
  const row = {
    name: '备货单打标签', prompt: '给今天的备货单打标签', status: 'ACTIVE',
    schedule_type: 'recurring', next_run_at: null, last_run_at: null, cwds: '[]',
    rrule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30', scheduled_at: null, valid_from: null,
    valid_until: null, model_id: null, model_is_thinking: '0', skills_json: '[]',
    push_to_wechat: '0', push_to_wecom_bot: '0', owner_status: 'confirmed',
    owner_source: null, expert_id: null, expert_marketplace: null, connector_ids_json: '[]',
    permission_mode: null, created_at: 1000, updated_at: 1000, deleted_at: null,
    wecom_bot_source: null, context_window: null, reasoning_effort: null,
    workspace_scope: null, wecom_bot_chat_id: null,
  };
  return { ...row, ...overrides };
}

function insertRow(raw, row) {
  raw.prepare(`INSERT INTO automations (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
    .run(...COLUMNS.map((column) => row[column]));
}

function setNext(raw, uid, name, value) {
  raw.prepare('UPDATE automations SET next_run_at = ? WHERE owner_user_id = ? AND name = ?').run(value, uid, name);
}

function liveCount(raw) {
  return raw.prepare('SELECT COUNT(*) AS c FROM automations WHERE deleted_at IS NULL').get().c;
}

async function withEngine(scope, run) {
  const { db, raw, dir } = openDatabase();
  const mappingFile = path.join(dir, 'official-automation-sync.json');
  try {
    const build = () => createOfficialAutomationSync({
      db,
      dataDir: dir,
      mappingFile,
      getAccountUids: async () => ACCOUNTS,
      getScope: () => scope,
      now: () => NOW,
      idFactory: (() => {
        let seed = 0;
        return () => `0000000${seed += 1}-1111-2222-3333-444444444444`;
      })(),
    });
    await run({ engine: build(), build, raw, mappingFile });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('任务列表按同步组聚合，不按副本行数显示', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const { groups } = await engine.list('uid-a');
    assert.strictEqual(groups.length, 1);
    assert.strictEqual(groups[0].name, '备货单打标签');
    assert.strictEqual(groups[0].accounts.length, 3);
    assert.strictEqual(groups[0].scope, 'per-account');
    assert.strictEqual(groups[0].nextRunAt, TOMORROW_SLOT);
  });
});

test('逐组只跑一次只对齐该组，其它组保持不动', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', name: '备货单打标签', next_run_at: TOMORROW_SLOT }));
    insertRow(raw, makeRow({ id: 'a2', owner_user_id: 'uid-a', name: '运单同步', prompt: '同步运单' }));
    await engine('uid-a', 'uid-b');
    setNext(raw, 'uid-b', '备货单打标签', YESTERDAY_SLOT);
    setNext(raw, 'uid-b', '运单同步', YESTERDAY_SLOT);
    const { groups } = await engine.list('uid-a');
    const target = groups.find(group => group.name === '备货单打标签');
    await engine.setGroupScope(target.id, 'once', 'uid-a');
    const aligned = raw.prepare("SELECT next_run_at FROM automations WHERE owner_user_id = 'uid-b' AND name = '备货单打标签'").get();
    const untouched = raw.prepare("SELECT next_run_at FROM automations WHERE owner_user_id = 'uid-b' AND name = '运单同步'").get();
    assert.strictEqual(aligned.next_run_at, TOMORROW_SLOT);
    assert.strictEqual(untouched.next_run_at, YESTERDAY_SLOT);
    const after = await engine.list('uid-a');
    assert.strictEqual(after.groups.find(group => group.name === '备货单打标签').scope, 'once');
    assert.strictEqual(after.groups.find(group => group.name === '运单同步').scope, 'per-account');
  });
});

test('执行范围覆盖写入同步记录并可清除回默认', async () => {
  await withEngine('per-account', async ({ engine, raw, mappingFile }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const { groups } = await engine.list('uid-a');
    await engine.setGroupScope(groups[0].id, 'once', 'uid-a');
    const saved = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
    assert.strictEqual(saved.__groups[groups[0].id].scope, 'once');
    await engine.setGroupScope(groups[0].id, '', 'uid-a');
    const cleared = JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
    assert.strictEqual(cleared.__groups[groups[0].id].scope, undefined);
    const after = await engine.list('uid-a');
    assert.strictEqual(after.groups[0].scope, 'per-account');
    assert.strictEqual(after.groups[0].scopeOverride, '');
  });
});

test('按组删除会一次移除所有账号里的副本', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    assert.strictEqual(liveCount(raw), 3);
    const { groups } = await engine.list('uid-a');
    const result = await engine.removeGroup(groups[0].id, 'uid-a');
    assert.strictEqual(result.deleted, 3);
    assert.strictEqual(liveCount(raw), 0);
    const after = await engine.list('uid-a');
    assert.strictEqual(after.groups.length, 0);
  });
});

test('删除后的任务不会被下一次同步复活', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const { groups } = await engine.list('uid-a');
    await engine.removeGroup(groups[0].id, 'uid-a');
    const synced = await engine('uid-b', 'uid-a');
    assert.strictEqual(synced.copied, 0);
    assert.strictEqual(liveCount(raw), 0);
  });
});

test('改名后分组身份不变，执行范围跟着任务走', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const before = await engine.list('uid-a');
    await engine.setGroupScope(before.groups[0].id, 'once', 'uid-a');
    raw.prepare("UPDATE automations SET name = '备货单打标签新版', updated_at = 5000 WHERE id = 'a1'").run();
    await engine('uid-a', 'uid-b');
    const after = await engine.list('uid-b');
    assert.strictEqual(after.groups.length, 1);
    assert.strictEqual(after.groups[0].id, before.groups[0].id);
    assert.strictEqual(after.groups[0].name, '备货单打标签新版');
    assert.strictEqual(after.groups[0].scope, 'once');
  });
});

test('操作未知分组直接报错，不静默成功', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a' }));
    await engine('uid-a', 'uid-b');
    await assert.rejects(() => engine.removeGroup('not-a-group', 'uid-a'), /找不到这个定时任务/);
    await assert.rejects(() => engine.setGroupScope('not-a-group', 'once', 'uid-a'), /找不到这个定时任务/);
  });
});

test('宿主里删除会随定义同步到其它账号，恢复也会同步回去', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    // 宿主删除会同时刷新 updated_at，删除后的行因此是最新的一份定义。
    raw.prepare("UPDATE automations SET deleted_at = 9000, updated_at = 9000 WHERE id = 'a1'").run();
    await engine('uid-a', 'uid-b');
    assert.strictEqual(liveCount(raw), 0, '删除要同步到所有副本');
    raw.prepare("UPDATE automations SET deleted_at = NULL, updated_at = 9500 WHERE id = 'a1'").run();
    await engine('uid-a', 'uid-b');
    assert.strictEqual(liveCount(raw), 3, '恢复要同步回所有副本');
  });
});

test('任务列表带分组登记时间，供面板判断新增', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const { groups } = await engine.list('uid-a');
    assert.strictEqual(typeof groups[0].firstSeenAt, 'number');
  });
});

// 面板只在 firstSeenAt 晚于已读水位时才打「新增」，所以登记时间必须是首次看到的
// 那一刻：用户先看过列表再新建任务，新组的时间戳必须严格晚于那次已读。
test('新建任务的分组登记时间晚于已读水位', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const before = await engine.list('uid-a');
    const ackAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 10));
    insertRow(raw, makeRow({ id: 'b1', name: '新品上新通知', prompt: '通知上新', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    await engine('uid-a', 'uid-b');
    const after = await engine.list('uid-a');
    const fresh = after.groups.find((group) => group.name === '新品上新通知');
    assert.ok(fresh, '新任务要出现在列表里');
    assert.ok(fresh.firstSeenAt > ackAt, '新任务要被标成新增');
    assert.ok(before.groups[0].firstSeenAt <= ackAt, '已看过的不该再标新增');
  });
});
