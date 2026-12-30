'use strict';
// 切号接口的锁等待：前一次切号收尾期间再次切换应排队等它结束，尽快连续切换；
// 其它接口（删除、退出登录等）仍然立即返回忙，避免把不可并发的操作堆在一起。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function loadLockSandbox() {
  const start = daemonSource.indexOf('async function assertAccountSwitchIdle() {');
  const end = daemonSource.indexOf('function assertAutoCopySucceeded(job) {', start);
  assert.ok(start > 0 && end > start, '切号锁代码块必须可定位');
  const state = {
    accountSwitchInProgress: false,
    autoCopyWorkerRunning: false,
    autoCopyQueue: [],
    sessionCopyLocks: new Map(),
    setTimeout, clearTimeout, Date, Number, String, Promise,
  };
  vm.createContext(state);
  vm.runInContext(daemonSource.slice(start, end), state);
  return state;
}

test('前一次切号收尾期间再次切号会排等锁释放后成功', async () => {
  const ctx = loadLockSandbox();
  const releaseFirst = await ctx.acquireAccountSwitchForUser(500);
  const second = ctx.acquireAccountSwitchForUser(1000);
  setTimeout(() => releaseFirst(), 180);
  const releaseSecond = await second;
  assert.equal(typeof releaseSecond, 'function');
  assert.equal(ctx.accountSwitchInProgress, true, '拿到锁后处于切换中');
  releaseSecond();
  assert.equal(ctx.accountSwitchInProgress, false, '释放后回到空闲');
});

test('一直等不到锁时按超时报账号正在切换', async () => {
  const ctx = loadLockSandbox();
  ctx.accountSwitchInProgress = true;
  const started = Date.now();
  await assert.rejects(() => ctx.acquireAccountSwitchForUser(160), /账号正在切换 请稍后重试/);
  assert.ok(Date.now() - started >= 100, '应等待后再报错，不是立即拒绝');
});

test('会话同步占用时立即报会话同步尚未完成，不排队等待', async () => {
  const ctx = loadLockSandbox();
  ctx.autoCopyQueue.push({ id: 'job-1' });
  const started = Date.now();
  await assert.rejects(() => ctx.acquireAccountSwitchForUser(1000), /会话同步尚未完成 请稍后切换账号/);
  assert.ok(Date.now() - started < 100, '同步占用不进入排队');
  assert.equal(ctx.accountSwitchInProgress, false);
});

test('只有切号接口排队等锁，退出登录与删除账号仍立即拒绝并发', () => {
  const route = (from, to) => {
    const start = daemonSource.indexOf(from);
    const end = daemonSource.indexOf(to, start);
    assert.ok(start > 0 && end > start, `无法定位代码块: ${from}`);
    return daemonSource.slice(start, end);
  };
  const switchRoute = route("if (req.method === 'POST' && p === '/api/switch')", "return json(res, 404, { ok: false, error: 'not found' })");
  assert.match(switchRoute, /releaseAccountSwitch = await acquireAccountSwitchForUser\(\)/);
  assert.match(daemonSource, /async function acquireAccountSwitchForUser\(timeoutMs = 2500\)[\s\S]{0,420}assertAccountSwitchIdle\(\)/);
  const deleteRoute = route("if (req.method === 'POST' && p === '/api/delete')", "if (req.method === 'POST' && p === '/api/logout')");
  assert.match(deleteRoute, /assertAccountSwitchIdle\(\)/);
  assert.doesNotMatch(deleteRoute, /acquireAccountSwitchForUser/);
  const logoutRoute = route("if (req.method === 'POST' && p === '/api/logout')", "if (req.method === 'POST' && p === '/api/oauth/start')");
  assert.match(logoutRoute, /assertAccountSwitchIdle\(\)/);
  assert.doesNotMatch(logoutRoute, /acquireAccountSwitchForUser/);
});
