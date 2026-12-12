'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync } = require('../official-automation-sync.js');

const NOW = new Date(2026, 11, 10, 10, 0, 0, 0).getTime();
const TODAY_SLOT = new Date(2026, 11, 10, 8, 30, 0, 0).getTime();
const TOMORROW_SLOT = new Date(2026, 11, 11, 8, 30, 0, 0).getTime();
const YESTERDAY_SLOT = new Date(2026, 11, 9, 8, 30, 0, 0).getTime();

const COLUMNS = [
  'id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at',
  'cwds', 'rrule', 'scheduled_at', 'valid_from', 'valid_until', 'model_id',
  'model_is_thinking', 'skills_json', 'push_to_wechat', 'push_to_wecom_bot',
  'owner_user_id', 'owner_status', 'owner_source', 'expert_id', 'expert_marketplace',
  'connector_ids_json', 'permission_mode', 'created_at', 'updated_at', 'deleted_at',
  'wecom_bot_source', 'context_window', 'reasoning_effort', 'workspace_scope', 'wecom_bot_chat_id',
];

function openDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-official-sync-'));
  const file = path.join(dir, 'workbuddy.db');
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE automations (${COLUMNS.map(column => {
    if (column === 'id') return 'id TEXT PRIMARY KEY';
    if (column === 'next_run_at' || column === 'last_run_at' || column === 'created_at' ||
        column === 'updated_at' || column === 'deleted_at') return `${column} INTEGER`;
    return `${column} TEXT`;
  }).join(', ')})`);
  raw.exec('CREATE TABLE automation_runtime_state (automation_id TEXT PRIMARY KEY, running INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER)');
  const db = {
    async all(sql, params = []) {
      return raw.prepare(sql).all(...params).map(row => ({ ...row }));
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
  return { db, raw, dir, file };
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
    .run(...COLUMNS.map(column => row[column]));
}

function nextOf(raw, uid) {
  const row = raw.prepare('SELECT next_run_at FROM automations WHERE owner_user_id = ? AND deleted_at IS NULL').get(uid);
  return row ? row.next_run_at : undefined;
}

async function withEngine(scope, run) {
  const { db, raw } = openDatabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-official-map-'));
  try {
    const engine = createOfficialAutomationSync({
      db,
      dataDir: dir,
      mappingFile: path.join(dir, 'official-automation-sync.json'),
      getAccountUids: async () => ['uid-a', 'uid-b', 'uid-c'],
      getScope: () => scope,
      now: () => NOW,
      idFactory: (() => {
        let seed = 0;
        return () => `0000000${seed += 1}-1111-2222-3333-444444444444`;
      })(),
    });
    await run({ engine, raw });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('默认每账号模式不改动任何 next_run_at', async () => {
  await withEngine('per-account', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', next_run_at: YESTERDAY_SLOT }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 0);
    assert.strictEqual(nextOf(raw, 'uid-b'), YESTERDAY_SLOT);
  });
});

test('共享执行模式下把落后的副本推到组内水位', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', next_run_at: YESTERDAY_SLOT }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 1);
    assert.strictEqual(nextOf(raw, 'uid-b'), TOMORROW_SLOT);
    assert.strictEqual(nextOf(raw, 'uid-a'), TOMORROW_SLOT);
  });
});

test('整组都落在过去时保持原样交给调度器补跑', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: YESTERDAY_SLOT }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', next_run_at: YESTERDAY_SLOT - 86400000 }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 0);
    assert.strictEqual(nextOf(raw, 'uid-b'), YESTERDAY_SLOT - 86400000);
  });
});

test('成员正在执行时水位抬到下一个真实槽位', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TODAY_SLOT }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', next_run_at: YESTERDAY_SLOT }));
    raw.prepare('INSERT INTO automation_runtime_state (automation_id, running) VALUES (?, 1)').run('a1');
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 2);
    assert.strictEqual(nextOf(raw, 'uid-a'), TOMORROW_SLOT);
    assert.strictEqual(nextOf(raw, 'uid-b'), TOMORROW_SLOT);
  });
});

test('一次性任务已在一个账号执行后其余副本不再保留触发时间', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    const once = { schedule_type: 'once', rrule: '', scheduled_at: new Date(TOMORROW_SLOT).toISOString() };
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', ...once, next_run_at: null }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', ...once, next_run_at: TOMORROW_SLOT }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 1);
    assert.strictEqual(nextOf(raw, 'uid-b'), null);
  });
});

test('一次性任务执行失败被暂停时不在其他账号传播', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    const once = { schedule_type: 'once', rrule: '', scheduled_at: new Date(TOMORROW_SLOT).toISOString() };
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', ...once, status: 'PAUSED', next_run_at: null }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', ...once, next_run_at: TOMORROW_SLOT }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 0);
    assert.strictEqual(nextOf(raw, 'uid-b'), TOMORROW_SLOT);
  });
});

test('新建副本继承组内水位而不是源行的旧时间', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: YESTERDAY_SLOT }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', next_run_at: TOMORROW_SLOT }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.copied, 1);
    assert.strictEqual(nextOf(raw, 'uid-c'), TOMORROW_SLOT);
  });
});

test('已对齐的副本不会被重复写入', async () => {
  await withEngine('once', async ({ engine, raw }) => {
    insertRow(raw, makeRow({ id: 'a1', owner_user_id: 'uid-a', next_run_at: TOMORROW_SLOT }));
    insertRow(raw, makeRow({ id: 'b1', owner_user_id: 'uid-b', next_run_at: TOMORROW_SLOT }));
    const result = await engine('uid-a', 'uid-b');
    assert.strictEqual(result.aligned, 0);
  });
});
