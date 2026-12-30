'use strict';

// 独立应用下不依赖 CDP 的会话同步、置顶跟随与纯 HTTP 自动化行为。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');

function daemonSource() {
  return fs.readFileSync(path.join(ROOT, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

test('独立应用忙碌判定不把纯 HTTP 自动化和其它会话写入算成忙', async (t) => {
  const src = daemonSource();
  const start = src.indexOf('function workBuddyStandaloneSessionBusy(sessionIds = []) {');
  const end = src.indexOf('// 会话忙碌时先轮询等待空闲', start);
  assert.ok(start > 0 && end > start);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-busy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const proj = path.join(home, 'projects', 'p1');
  fs.mkdirSync(proj, { recursive: true });
  const target = path.join(proj, 's-target.jsonl');
  const other = path.join(proj, 's-other.jsonl');
  fs.writeFileSync(target, '{}');
  fs.writeFileSync(other, '{}');
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(target, stale, stale);
  const sandbox = {
    STANDALONE_WINDOW: true,
    automationRuns: new Map([['r1', { status: 'running', standaloneSafe: true }]]),
    PROFILE: { dataRoot: home },
    fs, path,
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.workBuddyStandaloneSessionBusy = workBuddyStandaloneSessionBusy;', sandbox);
  assert.equal(await sandbox.workBuddyStandaloneSessionBusy(['s-target']), false);
  assert.equal(await sandbox.workBuddyStandaloneSessionBusy(['s-other']), true);
  fs.utimesSync(target, new Date(), new Date());
  assert.equal(await sandbox.workBuddyStandaloneSessionBusy(['s-target']), true);
});

test('独立应用置顶跟随同步直接读写官方 sessions.pin_order', async () => {
  const src = daemonSource();
  const start = src.indexOf('// 独立应用没有调试端口：官方 5.14 起会话置顶的权威已在 sessions.pin_order');
  const end = src.indexOf('async function readPinSnapshotForAccount(uid) {', start);
  assert.ok(start > 0 && end > start);
  const calls = [];
  const sandbox = {
    sessionHasColumn: async () => true,
    sqlPlaceholders: (arr) => arr.map(() => '?').join(','),
    sqliteRun: async (sql, params) => { calls.push({ sql, params }); },
    sqliteQuery: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('COALESCE(MAX(pin_order)')) {
        return [{ maxPin: calls.filter((item) => /UPDATE sessions SET pin_order = \?/.test(item.sql)).length }];
      }
      if (sql.includes('SELECT id, pin_order')) return [{ id: 's1', pin_order: 3 }, { id: 's2', pin_order: 2 }];
      if (sql.includes('pin_order > 0')) return [{ id: 's1' }, { id: 's2' }];
      if (sql.includes('pinned <> 0')) return [{ id: 'space1' }];
      return [];
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) +
    '\nthis.readStandalonePinSnapshotForAccount = readStandalonePinSnapshotForAccount;' +
    '\nthis.applyStandalonePinActions = applyStandalonePinActions;', sandbox);
  const snap = await sandbox.readStandalonePinSnapshotForAccount('u1');
  assert.deepEqual({ sessions: Array.from(snap.sessions), spaces: Array.from(snap.spaces) }, { sessions: ['s1', 's2'], spaces: ['space1'] });
  assert.equal(await sandbox.applyStandalonePinActions('u1', ['s2', 's1'], []), true);
  const pins = calls.filter((item) => /UPDATE sessions SET pin_order = \?/.test(item.sql));
  assert.deepEqual(pins.map((item) => item.params[1]), ['s1', 's2'], '逆序投递以还原源置顶顺序');
  assert.ok(!calls.some((item) => /updated_at/.test(item.sql)), '置顶同步不应改 updated_at 干扰会话同步');
});

test('独立应用放行纯 HTTP 自动化调度并保留页面任务拦截', () => {
  const src = daemonSource();
  assert.ok(src.includes('const standaloneSafe = STANDALONE_WINDOW && taskRunsWithoutHostPage(task);'));
  assert.ok(src.includes('if (STANDALONE_WINDOW) tasks = tasks.filter(taskRunsWithoutHostPage);'));
  assert.ok(src.includes('if (STANDALONE_WINDOW && task && !taskRunsWithoutHostPage(task))'));
  assert.ok(src.includes('if (STANDALONE_WINDOW && selected.some((task) => !taskRunsWithoutHostPage(task)))'));
  assert.ok(src.includes("if (PROFILE.kind === 'workbuddy') return readStandalonePinSnapshotForAccount(who);"));
});
