'use strict';
// 官方定时任务错过判定、补跑与对齐台账行为（真实 SQLite 跑引擎）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createOfficialAutomationSync, MISSED_GRACE_MS, lastScheduledSlot, stampText } = require('../../official-automation-sync.js');

const NOW = new Date(2026, 11, 15, 10, 0, 0, 0).getTime();
const TODAY_SLOT = new Date(2026, 11, 15, 9, 0, 0, 0).getTime();
const YESTERDAY_SLOT = new Date(2026, 11, 14, 9, 0, 0, 0).getTime();
const TOMORROW_SLOT = new Date(2026, 11, 16, 9, 0, 0, 0).getTime();
const UID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const UID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const COLUMNS = ['id', 'name', 'prompt', 'status', 'schedule_type', 'next_run_at', 'last_run_at', 'cwds', 'rrule', 'scheduled_at',
  'valid_from', 'valid_until', 'skills_json', 'model_id', 'model_is_thinking', 'created_at', 'updated_at', 'user_id'];

function openDatabase(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-automation-missed-'));
  const raw = new DatabaseSync(path.join(dir, 'automations.db'));
  t.after(() => { try { raw.close(); } catch (_) {} fs.rmSync(dir, { recursive: true, force: true }); });
  raw.exec(`CREATE TABLE automations (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
    schedule_type TEXT NOT NULL DEFAULT 'recurring', next_run_at INTEGER, last_run_at INTEGER,
    cwds TEXT NOT NULL DEFAULT '[]', rrule TEXT NOT NULL DEFAULT '', scheduled_at TEXT,
    valid_from TEXT, valid_until TEXT, skills_json TEXT NOT NULL DEFAULT '[]', model_id TEXT,
    model_is_thinking INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, user_id TEXT)`);
  const runtimeColumns = options.runtimeColumns || (options.runtimeTable ? ['automation_id', 'running', 'last_run_at'] : null);
  if (runtimeColumns) raw.exec('CREATE TABLE automation_runtime_state (' + runtimeColumns.map((column) => `${column} ${column === 'running' ? 'INTEGER' : 'TEXT'}`).join(', ') + ')');
  const db = {
    async all(sql, params = []) { return raw.prepare(sql).all(...params).map((row) => ({ ...row })); },
    async transaction(statements) {
      raw.exec('BEGIN');
      try { for (const s of statements) raw.prepare(s.sql).run(...s.params); raw.exec('COMMIT'); } catch (error) { raw.exec('ROLLBACK'); throw error; }
    },
  };
  return { dir, raw, db };
}
function row(overrides = {}) {
  return { id: 'task-a', name: '每日 AI 新闻推送', prompt: '关注当天 AI 领域的重要动态', status: 'ACTIVE', schedule_type: 'recurring',
    next_run_at: NOW, last_run_at: null, cwds: '[]', rrule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=0', scheduled_at: null,
    valid_from: null, valid_until: null, skills_json: '[]', model_id: null, model_is_thinking: 0, created_at: 1000, updated_at: 1000, user_id: UID_A, ...overrides };
}
function insert(raw, value) {
  raw.prepare(`INSERT INTO automations (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`).run(...COLUMNS.map((column) => value[column]));
}
function engineFor(fixture, options = {}) {
  const logs = [];
  const engine = createOfficialAutomationSync({
    dataDir: fixture.dir, db: fixture.db, now: () => NOW, idFactory: () => 'cccccccc-3333-4333-8333-333333333333',
    getAccountUids: () => options.accounts || [UID_A, UID_B], getScope: () => options.scope || 'per-account',
    log: (message) => logs.push(message),
  });
  engine.logs = logs;
  return engine;
}
const setRuntime = (raw, id, running, lastRunAt) => raw.prepare('INSERT INTO automation_runtime_state (automation_id, running, last_run_at) VALUES (?, ?, ?)').run(id, running, lastRunAt);

test('超过宽限期才算已错过，宽限内或运行中不标', async (t) => {
  const fixture = openDatabase(t, { runtimeTable: true });
  insert(fixture.raw, row({ id: 'late', name: '错过很久', next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  insert(fixture.raw, row({ id: 'recent', name: '刚过一点', next_run_at: NOW - 30 * 1000 }));
  insert(fixture.raw, row({ id: 'running', name: '正在跑', next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  setRuntime(fixture.raw, 'running', 1, null);
  const listed = await engineFor(fixture).list(UID_A);
  const byName = Object.fromEntries(listed.groups.map((group) => [group.name, group]));
  assert.deepEqual([byName['错过很久'].missed, byName['刚过一点'].missed, byName['正在跑'].missed], [true, false, false]);
  assert.equal(byName['正在跑'].running, true);
});
test('共享执行补跑只推一份且优先当前账号，每账号模式逐份推齐', async (t) => {
  const fixture = openDatabase(t);
  const stale = NOW - MISSED_GRACE_MS - 60 * 1000;
  insert(fixture.raw, row({ id: 'task-a', user_id: UID_A, updated_at: 1000, next_run_at: stale }));
  insert(fixture.raw, row({ id: 'task-a-copy', user_id: UID_B, updated_at: 5000, next_run_at: stale }));
  const shared = engineFor(fixture, { scope: 'once' });
  const groupId = (await shared.list(UID_A)).groups[0].id;
  assert.equal((await shared.runNow(groupId, UID_A)).updated, 1, '共享执行只允许一份副本补跑');
  const pushed = fixture.raw.prepare('SELECT id, user_id FROM automations WHERE next_run_at = ?').all(NOW);
  assert.deepEqual(pushed.map((item) => [item.id, item.user_id]), [['task-a', UID_A]], '优先当前登录账号副本');
  assert.equal((await shared.list(UID_A)).groups[0].missed, false);
  assert.ok(shared.logs.some((line) => line.includes('手动补跑')));

  const perFixture = openDatabase(t);
  insert(perFixture.raw, row({ id: 'task-a', user_id: UID_A, next_run_at: stale }));
  insert(perFixture.raw, row({ id: 'task-a-copy', user_id: UID_B, next_run_at: stale }));
  const perAccount = engineFor(perFixture, { scope: 'per-account' });
  const result = await perAccount.runNow((await perAccount.list(UID_A)).groups[0].id, UID_A);
  assert.equal(result.updated, 2);
  assert.equal(perFixture.raw.prepare('SELECT id FROM automations WHERE next_run_at = ?').all(NOW).length, 2);
});
test('共享执行对齐写清任务、账号与旧新槽位', async (t) => {
  const fixture = openDatabase(t);
  const early = NOW + 60 * 60 * 1000;
  const late = NOW + 3 * 60 * 60 * 1000;
  insert(fixture.raw, row({ id: 'task-a', user_id: UID_A, next_run_at: late }));
  insert(fixture.raw, row({ id: 'task-a-copy', user_id: UID_B, next_run_at: early }));
  const engine = engineFor(fixture, { scope: 'once' });
  assert.equal((await engine.align(UID_A)).aligned, 1);
  const line = engine.logs.find((item) => item.includes('共享执行对齐'));
  assert.ok(line && line.includes('每日 AI 新闻推送') && line.includes(`${UID_B} ${stampText(early)}`) && line.includes(stampText(late)));
});
test('RRULE 推导最近槽位，有歧义或缺少必填项时不猜', () => {
  assert.equal(lastScheduledSlot('FREQ=DAILY;BYHOUR=9;BYMINUTE=0', NOW), TODAY_SLOT);
  assert.equal(lastScheduledSlot('FREQ=DAILY;BYHOUR=20;BYMINUTE=0', NOW), TODAY_SLOT - 13 * 60 * 60 * 1000);
  const today = new Date(NOW);
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7), 9, 0, 0, 0).getTime();
  assert.equal(lastScheduledSlot('FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0', NOW), monday);
  assert.equal(lastScheduledSlot('FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0', NOW), new Date(today.getFullYear(), today.getMonth(), 1, 9, 0, 0, 0).getTime());
  for (const rule of ['FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0', 'FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0', 'FREQ=MONTHLY;BYHOUR=9;BYMINUTE=0', '']) {
    assert.equal(lastScheduledSlot(rule, NOW), null, rule);
  }
});
test('槽位被推到未来仍标漏跑，已跑过、无记录、带 INTERVAL 或规则修改/有效期外不误标', async (t) => {
  const fixture = openDatabase(t, { runtimeTable: true });
  const daily = 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0';
  insert(fixture.raw, row({ id: 'missed', name: '漏跑', next_run_at: TOMORROW_SLOT, rrule: daily }));
  insert(fixture.raw, row({ id: 'ran', name: '刚跑过', next_run_at: TOMORROW_SLOT, rrule: daily }));
  insert(fixture.raw, row({ id: 'never', name: '无记录', next_run_at: TOMORROW_SLOT, rrule: daily }));
  insert(fixture.raw, row({ id: 'interval', name: '隔天', next_run_at: TOMORROW_SLOT, rrule: 'FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0' }));
  insert(fixture.raw, row({ id: 'edited', name: '改规则', next_run_at: TOMORROW_SLOT, rrule: daily, updated_at: TODAY_SLOT + 30 * 60 * 1000 }));
  insert(fixture.raw, row({ id: 'expired', name: '已过期', next_run_at: TOMORROW_SLOT, rrule: daily, valid_until: new Date(2026, 11, 15, 8, 0, 0, 0).toISOString() }));
  insert(fixture.raw, row({ id: 'not-started', name: '未生效', next_run_at: TOMORROW_SLOT, rrule: daily, valid_from: new Date(2026, 11, 15, 9, 30, 0, 0).toISOString() }));
  setRuntime(fixture.raw, 'missed', 0, YESTERDAY_SLOT);
  setRuntime(fixture.raw, 'ran', 0, TODAY_SLOT + 5000);
  setRuntime(fixture.raw, 'never', 0, null);
  setRuntime(fixture.raw, 'interval', 0, YESTERDAY_SLOT - 24 * 60 * 60 * 1000);
  for (const id of ['edited', 'expired', 'not-started']) setRuntime(fixture.raw, id, 0, YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const listed = await engine.list(UID_A);
  const byName = Object.fromEntries(listed.groups.map((group) => [group.name, group]));
  assert.deepEqual([byName['漏跑'].missed, byName['漏跑'].missedAt], [true, TODAY_SLOT]);
  for (const name of ['刚跑过', '无记录', '隔天', '改规则', '已过期', '未生效']) assert.equal(byName[name].missed, false, name);
  assert.equal((await engine.align(UID_A)).missed, 1, '只有漏跑槽位写台账');
});
test('对齐回填 automations.last_run_at 且只增不减', async (t) => {
  const fixture = openDatabase(t, { runtimeTable: true });
  insert(fixture.raw, row({ id: 'empty-col', name: '空值任务', prompt: '空值副本的提示词', last_run_at: null }));
  insert(fixture.raw, row({ id: 'newer-col', name: '已有值任务', prompt: '已有值副本的提示词', last_run_at: TODAY_SLOT + 60 * 1000 }));
  setRuntime(fixture.raw, 'empty-col', 0, YESTERDAY_SLOT);
  setRuntime(fixture.raw, 'newer-col', 0, YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  assert.equal((await engine.align(UID_A)).lastRunFilled, 1);
  const rows = fixture.raw.prepare('SELECT id, last_run_at FROM automations ORDER BY id').all();
  assert.deepEqual(rows.map((item) => item.last_run_at), [YESTERDAY_SLOT, TODAY_SLOT + 60 * 1000]);
  assert.ok(engine.logs.some((line) => line.includes('回填最近运行时间')));
});
test('漏跑台账按槽位持久化且事务失败后下次重试', async (t) => {
  const fixture = openDatabase(t, { runtimeTable: true });
  insert(fixture.raw, row({ next_run_at: TOMORROW_SLOT, rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }));
  setRuntime(fixture.raw, 'task-a', 0, YESTERDAY_SLOT);
  let failNext = true;
  const logs = [];
  const flaky = {
    all: (...args) => fixture.db.all(...args),
    transaction: async (statements) => {
      if (failNext) { failNext = false; throw new Error('simulated transaction failure'); }
      return fixture.db.transaction(statements);
    },
  };
  const engine = createOfficialAutomationSync({
    dataDir: fixture.dir, db: flaky, now: () => NOW, idFactory: () => 'cccccccc-3333-4333-8333-333333333333',
    getAccountUids: () => [UID_A], getScope: () => 'per-account', log: (message) => logs.push(message),
  });
  await assert.rejects(() => engine.align(UID_A), /simulated transaction failure/);
  const mappingFile = path.join(fixture.dir, 'official-automation-sync.json');
  const failedNotices = JSON.parse(fs.readFileSync(mappingFile, 'utf8')).__syncState.missedNotices || {};
  assert.equal(Object.values(failedNotices).includes(TODAY_SLOT), false, '事务失败不能提前落盘');
  assert.equal(logs.some((line) => line.includes('漏跑')), false);
  assert.equal((await engine.align(UID_A)).missed, 1, '下一次核对重试并记录');
  assert.ok(Object.values(JSON.parse(fs.readFileSync(mappingFile, 'utf8')).__syncState.missedNotices).includes(TODAY_SLOT));
  assert.ok(logs.some((line) => line.includes('漏跑 1 次') && line.includes('没有运行记录')));
  assert.equal((await engine.align(UID_A)).missed, 0, '同一槽位不重复记');
});
test('旧库运行时状态表缺少 last_run_at 列时仍保留运行中状态', async (t) => {
  const fixture = openDatabase(t, { runtimeColumns: ['automation_id', 'running'] });
  insert(fixture.raw, row({ next_run_at: NOW - MISSED_GRACE_MS - 60 * 1000 }));
  fixture.raw.prepare('INSERT INTO automation_runtime_state (automation_id, running) VALUES (?, 1)').run('task-a');
  const listed = await engineFor(fixture, { accounts: [UID_A] }).list(UID_A);
  assert.deepEqual([listed.groups[0].running, listed.groups[0].missed], [true, false]);
});
test('同一槽位只补跑一次，重复补跑被拒绝且不改库；事务失败不留标记', async (t) => {
  const fixture = openDatabase(t, { runtimeTable: true });
  insert(fixture.raw, row({ next_run_at: TOMORROW_SLOT, rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' }));
  setRuntime(fixture.raw, 'task-a', 0, YESTERDAY_SLOT);
  const engine = engineFor(fixture, { accounts: [UID_A] });
  const groupId = (await engine.list(UID_A)).groups[0].id;
  const original = fixture.db.transaction;
  fixture.db.transaction = async () => { throw new Error('写库失败'); };
  await assert.rejects(() => engine.runNow(groupId, UID_A), /写库失败/);
  fixture.db.transaction = original;
  const mappingFile = path.join(fixture.dir, 'official-automation-sync.json');
  const failedState = JSON.parse(fs.readFileSync(mappingFile, 'utf8')).__syncState || {};
  assert.equal((failedState.manualReruns || {})[groupId], undefined, '事务失败不持久化补跑标记');
  const first = await engine.runNow(groupId, UID_A);
  assert.deepEqual([first.manualRerun, first.missedSlot, first.manualRerunAt], [true, TODAY_SLOT, NOW]);
  const after = await engine.list(UID_A);
  assert.deepEqual([after.groups[0].manualRerunAt, after.groups[0].missed, after.groups[0].rerunBlocked], [NOW, true, true]);
  await assert.rejects(() => engine.runNow(groupId, UID_A), (error) => error.code === 'WBS_RERUN_ALREADY_DONE' && /同一周期只补跑一次/.test(error.message));
  assert.equal(fixture.raw.prepare('SELECT next_run_at FROM automations WHERE id = ?').get('task-a').next_run_at, NOW);
  assert.equal(JSON.parse(fs.readFileSync(mappingFile, 'utf8')).__syncState.manualReruns[groupId].slot, TODAY_SLOT);
});
test('超时文本按本地时间生成，补跑去重错误码在 daemon 路由映射为 409', () => {
  assert.deepEqual([stampText(null), stampText(0), stampText(-1), stampText(undefined)], ['无', '无', '无', '无']);
  assert.match(stampText(NOW), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8');
  assert.match(daemon, /error\.code === 'WBS_RERUN_ALREADY_DONE' \? 409 : 400/);
});
