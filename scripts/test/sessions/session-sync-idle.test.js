'use strict';

// 切号/同步遇到运行中会话先等待空闲（默认 60 秒），支持取消与探测异常立即失败。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function makeSandbox(overrides = {}) {
  const state = { logs: [], busySeq: [false], busyCalls: 0, codeBuddyItems: overrides.codeBuddyItems || [] };
  const sandbox = {
    PROFILE: { kind: 'workbuddy' },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    log: (line) => state.logs.push(line),
    workBuddyStandaloneSessionBusy: () => {
      state.busyCalls += 1;
      const value = state.busySeq.length > 1 ? state.busySeq.shift() : state.busySeq[0];
      if (value instanceof Error) throw value;
      return value;
    },
    codeBuddyNative: { sessionItems: async () => state.codeBuddyItems.map((item) => ({ value: JSON.stringify(item) })) },
    ...overrides,
  };
  const start = daemonSource.indexOf('const SESSION_SYNC_IDLE_WAIT_MS = 60000;');
  const end = daemonSource.indexOf('async function assertAccountSwitchIdle() {');
  assert.ok(start > 0 && end > start, '找不到会话空闲等待函数');
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.sessionSyncBusy = sessionSyncBusy; this.assertSessionSyncIdle = assertSessionSyncIdle;', sandbox);
  return { sandbox, state };
}

test('不忙时直接返回，忙到空闲轮询等待并记录日志', async () => {
  const idle = makeSandbox();
  await idle.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100, pollMs: 5 });
  assert.equal(idle.state.busyCalls, 1);
  assert.equal(idle.state.logs.length, 0);
  const waiting = makeSandbox();
  waiting.state.busySeq = [true, true, false];
  await waiting.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 500, pollMs: 5 });
  assert.equal(waiting.state.busyCalls, 3);
  assert.ok(waiting.state.logs.some((line) => /会话仍在运行，等待空闲后再继续/.test(line)));
  assert.ok(waiting.state.logs.some((line) => /会话已空闲，继续同步/.test(line)));
});

test('持续忙碌到超时报错，取消钩子尽快退出', async () => {
  const busy = makeSandbox();
  busy.state.busySeq = [true];
  await assert.rejects(() => busy.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 30, pollMs: 5 }), /当前账号有会话仍在运行 请等待完成或停止后再同步/);
  assert.ok(busy.state.busyCalls >= 2);

  const cancelled = makeSandbox();
  cancelled.state.busySeq = [true];
  const cancelAt = Date.now() + 25;
  const started = Date.now();
  await assert.rejects(() => cancelled.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 5000, pollMs: 200, isCancelled: () => Date.now() >= cancelAt }), /任务已停止/);
  assert.ok(Date.now() - started < 1000);

  const preCancelled = makeSandbox();
  await assert.rejects(() => preCancelled.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100, pollMs: 5, isCancelled: () => true }), /任务已停止/);
  assert.equal(preCancelled.state.busyCalls, 0);
});

test('无法确认会话状态时立即抛错，不空等', async () => {
  const disconnected = makeSandbox({ workBuddyStandaloneSessionBusy: undefined });
  await assert.rejects(() => disconnected.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100 }), /无法确认会话状态 请连接客户端后重试/);
  const failing = makeSandbox({ workBuddyStandaloneSessionBusy: () => { throw new Error('无法确认会话状态'); } });
  await assert.rejects(() => failing.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 100 }), /无法确认会话状态/);
});

test('CodeDaddy 分支同样等待与超时，非目标产品直接跳过', async () => {
  const busy = makeSandbox({ PROFILE: { kind: 'codebuddy' }, codeBuddyItems: [{ conversationId: 's1', status: 'Working' }] });
  assert.equal(await busy.sandbox.sessionSyncBusy(['s1']), true);
  await assert.rejects(() => busy.sandbox.assertSessionSyncIdle(['s1'], { timeoutMs: 20, pollMs: 5 }), /当前账号有会话仍在运行/);
  const other = makeSandbox({ PROFILE: { kind: 'codebuddy' }, codeBuddyItems: [{ conversationId: 's2', status: 'Working' }] });
  assert.equal(await other.sandbox.sessionSyncBusy(['s1']), false);
  const skipped = makeSandbox({ PROFILE: { kind: 'other' } });
  assert.equal(await skipped.sandbox.sessionSyncBusy(['s1']), false);
});

test('默认 60 秒等待、2 秒轮询，会话调用点透传取消选项', () => {
  for (const re of [/const SESSION_SYNC_IDLE_WAIT_MS = 60000;/, /const SESSION_SYNC_IDLE_POLL_MS = 2000;/, /async function assertSessionSyncIdle\(sessionIds = \[\], options = \{\}\)/, /const idleWaitOptions = typeof options\.isCancelled === 'function' \? \{ isCancelled: options\.isCancelled \} : \{\};/, /assertSessionSyncIdle\(\[id\], idleWaitOptions\)/, /assertSessionSyncIdle\(\[sourceRow\.id, existing\.id\], idleWaitOptions\)/, /assertSessionSyncIdle\(\[fromRow && fromRow\.id, toRow && toRow\.id\], idleWaitOptions\)/]) assert.match(daemonSource, re);
});
