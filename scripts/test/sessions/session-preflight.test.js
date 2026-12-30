'use strict';

// 会话数据预检：session_model_switch_events 表缺失/存在两条路径都必须返回
// { ok: true } 形状；否则 preflight 把 undefined 当失败项，调用方取 failed[0].error
// 会抛 TypeError，所有会话删除与导入直接 500。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const sessionOps = require('../../session-ops.js');

function slice(from, to) {
  const start = daemonSource.indexOf(from);
  assert.ok(start > 0, '起点不存在: ' + from);
  const end = daemonSource.indexOf(to, start + from.length);
  assert.ok(end > start, '终点不存在: ' + to);
  return daemonSource.slice(start, end);
}

function makePreflightSandbox(t, setupSql) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'workbuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec(setupSql);
  db.close();
  const preflightSrc = slice('async function sessionDataPreflight(options = {}) {', '// 预检失败文案统一兜底');
  const helperSrc = slice('function sessionPreflightErrorMessage(ready) {', '\n}\n') + '\n}\n';
  const hasTableSrc = slice('async function hasSessionModelSwitchEventsTable() {', '// 删除范围 = 当前账号');
  const sandbox = {
    DATA_DIR: dir,
    PROFILE: { kind: 'workbuddy', dataRoot: dir },
    codeBuddyFiles: null,
    sessionOps,
    log: () => {},
    sqliteQuery: async (sql) => {
      const conn = new DatabaseSync(dbPath, { readOnly: true });
      try { return conn.prepare(sql).all(); }
      finally { conn.close(); }
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    preflightSrc + '\n' + helperSrc + '\n' + hasTableSrc +
    '\nthis.sessionDataPreflight = sessionDataPreflight; this.sessionPreflightErrorMessage = sessionPreflightErrorMessage;',
    sandbox
  );
  return sandbox;
}

const BASE_SCHEMA = 'CREATE TABLE sessions (id TEXT, user_id TEXT, cwd TEXT);';

test('旧库没有事件表：预检通过，不再把 undefined 当失败项', async (t) => {
  const sb = makePreflightSandbox(t, BASE_SCHEMA);
  const ready = await sb.sessionDataPreflight();
  assert.equal(ready.ok, true, '缺事件表的旧库必须通过预检');
  const eventCheck = ready.checks.find((item) => item && item.name === '表结构 session_model_switch_events');
  assert.ok(eventCheck, '事件表检查项仍要出现在报告里');
  assert.equal(eventCheck.ok, true);
});

test('事件表存在且列完整：预检通过（原实现 await 后也没有 return）', async (t) => {
  const sb = makePreflightSandbox(t, BASE_SCHEMA +
    'CREATE TABLE session_model_switch_events (session_id TEXT, user_id TEXT);');
  const ready = await sb.sessionDataPreflight();
  assert.equal(ready.ok, true);
});

test('事件表缺列：预检失败且失败文案可读，不会在 failed[0] 上取 undefined', async (t) => {
  const sb = makePreflightSandbox(t, BASE_SCHEMA +
    'CREATE TABLE session_model_switch_events (session_id TEXT);');
  const ready = await sb.sessionDataPreflight();
  assert.equal(ready.ok, false);
  assert.ok(ready.failed[0], '失败项必须存在');
  assert.match(ready.failed[0].error, /缺少列 user_id/);
  assert.match(sb.sessionPreflightErrorMessage(ready), /缺少列 user_id/);
});

test('预检失败文案兜底：失败项缺少 error 时返回固定文案', () => {
  const helperSrc = slice('function sessionPreflightErrorMessage(ready) {', '\n}\n') + '\n}\n';
  const sb = { out: null };
  vm.createContext(sb);
  vm.runInContext(helperSrc + 'this.message = sessionPreflightErrorMessage;', sb);
  assert.equal(sb.message({ ok: false, failed: [] }), '会话数据预检失败');
  assert.equal(sb.message({ ok: false, failed: [{}] }), '会话数据预检失败');
  assert.equal(sb.message(null), '会话数据预检失败');
  assert.equal(sb.message({ ok: false, failed: [{ error: '真的失败' }] }), '真的失败');
});

test('删除/导入两条路由都使用统一失败文案兜底', () => {
  assert.equal(daemonSource.includes('failed[0].error'), false, '不能再裸取 failed[0].error');
  assert.match(daemonSource, /function sessionPreflightErrorMessage\(ready\)/);
  assert.match(daemonSource, /new Error\(sessionPreflightErrorMessage\(ready\)\)/);
  assert.match(daemonSource, /error: sessionPreflightErrorMessage\(ready\)/);
});

test('daemon 预检里没有「有条件才检查」的裸 return 分支', () => {
  const body = slice('async function sessionDataPreflight(', 'async function hasSessionModelSwitchEventsTable(');
  assert.equal(/return\s*;/.test(body), false, '预检项不能裸 return，跳过的分支也要返回 { ok: true }');
});

test('预检项漏 return 或没有错误原因时不谎报通过', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-undefined-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = await sessionOps.preflight([
    () => sessionOps.checkNoRecoveryLock(dir),
    async () => {},
    async () => ({ name: '无原因', ok: false }),
    async () => ({ ok: false, error: '' }),
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.failed.length, 3);
  assert.equal(result.failed[0].ok, false);
  assert.equal(result.failed[0].error, '@preflight:undefined');
  assert.equal(result.failed[1].error, '@preflight:no-error');
  assert.equal(result.failed[2].error, '@preflight:no-error');
  const simple = await sessionOps.preflight([async () => {}, async () => ({ name: 'B', ok: true })]);
  assert.equal(simple.ok, false);
  assert.equal(simple.failed.length, 1);
  assert.match(simple.failed[0].error, /@preflight:undefined/);
});
