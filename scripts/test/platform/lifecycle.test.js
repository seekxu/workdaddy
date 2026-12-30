'use strict';
// 生命周期锁：停止意图、客户端退出自停与 watchdog 重启退避。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const exitIntent = require('../../daemon-exit.js');
const root = path.join(__dirname, '..', '..');
const readSource = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8').replace(/\r\n/g, '\n');

function temporaryRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('停止意图只在 pid 匹配、未过期且为停止类意图时阻止重启', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  const fresh = { reason: 'client-exit', pid: 4321, at: '2026-12-08T09:59:55Z' };
  assert.equal(exitIntent.shouldRestart(fresh, 4321, now), false);
  assert.equal(exitIntent.shouldRestart(fresh, 9999, now), true, '其它实例的意图不压制重启');
  assert.equal(exitIntent.shouldRestart({ ...fresh, at: '2026-12-08T09:00:00Z' }, 4321, now), true, '过期意图不压制重启');
  assert.equal(exitIntent.shouldRestart({ ...fresh, reason: 'reload' }, 4321, now), true, '热重载必须重启');
  assert.equal(exitIntent.shouldRestart(null, 4321, now), true, '没有意图按崩溃重启');
  assert.equal(exitIntent.shouldRestart({ ...fresh, at: 'not-a-date' }, 4321, now), true, '非法时间戳不可信');
});

test('意图文件可读写清理，损坏内容按崩溃处理且不覆盖他实例意图', t => {
  const dir = temporaryRoot(t);
  const written = exitIntent.writeIntent(dir, 'stop', { source: 'api' });
  assert.deepEqual([written.reason, written.pid], ['stop', process.pid]);
  assert.deepEqual([exitIntent.readIntent(dir).reason, exitIntent.readIntent(dir).pid], ['stop', process.pid]);

  fs.writeFileSync(exitIntent.intentFile(dir), '{not json', 'utf8');
  assert.equal(exitIntent.readIntent(dir), null);
  assert.equal(exitIntent.shouldRestart(exitIntent.readIntent(dir), process.pid, Date.now()), true);
  exitIntent.clearIntent(dir);
  assert.equal(exitIntent.readIntent(dir), null);

  fs.writeFileSync(exitIntent.intentFile(dir), JSON.stringify({
    reason: 'client-exit', pid: process.pid + 1, at: new Date().toISOString(),
  }), 'utf8');
  const kept = exitIntent.writeIntentIfAbsent(dir, 'duplicate-lock');
  assert.deepEqual([kept.reason, kept.pid], ['client-exit', process.pid + 1], '已有意图不被覆盖');
});

test('客户端退出自停：未见过客户端不启动计时，见过后按宽限期判定', () => {
  const t0 = Date.now();
  let state = exitIntent.nextClientAbsence({ sawClient: false, absentSince: 0 }, { clientAlive: false }, t0);
  assert.deepEqual(state, { sawClient: false, absentSince: 0 });
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 600000, 5000), false);

  state = exitIntent.nextClientAbsence(state, { clientAlive: true }, t0);
  state = exitIntent.nextClientAbsence(state, { clientAlive: false }, t0 + 2000);
  assert.equal(state.absentSince, t0 + 2000);
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 6000, 5000), false);
  assert.equal(exitIntent.shouldStopForClientExit(state, t0 + 8000, 5000), true);
  state = exitIntent.nextClientAbsence(state, { clientAlive: true }, t0 + 4000);
  assert.deepEqual(state, { sawClient: true, absentSince: 0 }, '客户端恢复后计时清零');
  assert.equal(exitIntent.shouldStopForClientExit({ sawClient: true, absentSince: 1 }, t0 + 999999, 0), false, '宽限期 0 关闭功能');
});

function watchdogBackoffSandbox() {
  const source = readSource('watchdog.js');
  const start = source.indexOf('let child = null;');
  const end = source.indexOf('// 与 daemon 的 armInstallingWatchdog 同一上限');
  assert.ok(start >= 0 && end > start, 'watchdog 退避定时器必须可定位');
  const timers = new Map();
  let nextId = 1;
  const sandbox = {
    timers,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { id, fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\n' + [
    'this.armStableRunReset = armStableRunReset; this.clearStableRunTimer = clearStableRunTimer;',
    'this.clearRestartTimer = clearRestartTimer;',
    'this.armRestartTimer = (delay) => { clearRestartTimer(); restartTimer = setTimeout(() => {}, delay); };',
    'this.getRestartDelay = () => restartDelay; this.setRestartDelay = (value) => { restartDelay = value; };',
    'this.pendingTimers = () => Array.from(timers.values());',
    'this.RESTART_DELAY_BASE = RESTART_DELAY_BASE; this.RESTART_DELAY_MAX = RESTART_DELAY_MAX; this.RESTART_STABLE_MS = RESTART_STABLE_MS;',
  ].join('\n'), sandbox);
  return sandbox;
}

test('watchdog 退避只在稳定运行 60 秒后重置，定时器不叠加且可清理', () => {
  const sandbox = watchdogBackoffSandbox();
  assert.deepEqual([sandbox.RESTART_DELAY_BASE, sandbox.RESTART_DELAY_MAX, sandbox.RESTART_STABLE_MS], [3000, 60000, 60000]);
  sandbox.setRestartDelay(24000);
  sandbox.armStableRunReset();
  const pending = sandbox.pendingTimers();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 60000);
  sandbox.timers.delete(pending[0].id);
  pending[0].fn();
  assert.equal(sandbox.getRestartDelay(), 3000, '满 60 秒才回到基准值');

  sandbox.armStableRunReset();
  sandbox.armStableRunReset();
  assert.equal(sandbox.pendingTimers().length, 1, '稳定运行计时器不得叠加');
  sandbox.clearStableRunTimer();
  assert.equal(sandbox.pendingTimers().length, 0);

  sandbox.armRestartTimer(3000);
  sandbox.armRestartTimer(6000);
  assert.equal(sandbox.pendingTimers().length, 1, '重启定时器不得叠加');
  assert.equal(sandbox.pendingTimers()[0].ms, 6000);
  sandbox.clearRestartTimer();
  assert.equal(sandbox.pendingTimers().length, 0);

  const source = readSource('watchdog.js');
  const exitBlock = source.slice(source.indexOf("child.on('exit'"), source.indexOf('function shutdown'));
  const clearAt = exitBlock.indexOf('clearStableRunTimer();');
  assert.ok(clearAt > 0 && clearAt < exitBlock.indexOf('reconcileUpdateAttempt()'), '退出先撤销稳定运行计时再判重启');
  assert.doesNotMatch(source, /setInterval\(/, 'watchdog 不应残留 interval');
});

test('关键接线：watchdog 按意图决定重启，shutdown 不公开且关于页不再提供停止入口', () => {
  const watchdog = readSource('watchdog.js');
  const exitBlock = watchdog.slice(watchdog.indexOf("child.on('exit'"), watchdog.indexOf('setTimeout(() => { restartDelay = 3000; }'));
  assert.ok(exitBlock.indexOf('exitIntent.shouldRestart(intent, exitedPid, Date.now())') > 0, '退出回调按意图判断是否重启');
  assert.ok(exitBlock.indexOf('const exitedPid') < exitBlock.indexOf('child = null;'), '先取 pid 再清空 child');

  const daemon = readSource('daemon.js');
  const publicPaths = daemon.slice(daemon.indexOf('const PUBLIC_API_PATHS'), daemon.indexOf('function isAllowedApiOrigin'));
  assert.ok(!publicPaths.includes('/api/shutdown'), 'shutdown 不能放进公开路径');
  assert.doesNotMatch(daemon, /requestDaemonStop\('client-exit'/, '独立应用守护进程不因宿主客户端退出而停止');
  assert.match(daemon, /writeIntent\(DATA_DIR, 'reload'\)/);
  assert.match(daemon, /writeIntentIfAbsent\(DATA_DIR, 'duplicate-lock'\)/);
  const inject = readSource('inject.js');
  assert.ok(!inject.includes('wbs-service-stop-btn'), '关于页不再提供手动停止入口');
});
