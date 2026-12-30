'use strict';

// 账号更新通知：daemon 修订号随已有 /api/current 轮询捎带返回，面板据此刷新账号卡片。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemon = read('daemon.js');
const inject = read('inject.js');
const slice = (src, start, end) => {
  const i = src.indexOf(start), j = src.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界不存在: ' + start);
  return src.slice(i, j);
};

test('daemon 通知推进账号修订号，并在 current/accounts 响应中返回修订号', () => {
  const stateSrc = slice(daemon, 'let accountsUpdateRevision = 0;', 'function reloadIdeWorkbenchWindows');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    stateSrc + '\nthis.api = { notifyAccountsUpdated, readRevision: () => accountsUpdateRevision };',
    sandbox
  );
  assert.equal(sandbox.api.readRevision(), 0);
  sandbox.api.notifyAccountsUpdated();
  sandbox.api.notifyAccountsUpdated();
  assert.equal(sandbox.api.readRevision(), 2);
  assert.match(daemon, /accountsRevision: accountsUpdateRevision/);
  assert.match(daemon, /accountsRevision, checkinAutomationEnabled/);
  assert.match(inject, /if \(data && data\.accountsRevision != null\)/);
});

test('已有 2 秒 current 轮询捎带检测修订号，变化时派发 accounts-updated 事件', async () => {
  const watchSrc = slice(inject, '    var currentWatchBusy = false;', '    var activityBatchPromise = null;');
  const calls = [];
  const events = [];
  const revisions = [7, 7, 8];
  let refreshCount = 0;
  let intervalFn = null;
  let intervalMs = 0;
  const sandbox = {
    alive: true,
    state: { open: true, accountRendered: true, current: { uid: 'u1' } },
    CAPS: { accounts: true },
    accountUpdateRevision: null,
    document: { visibilityState: 'visible' },
    window: { dispatchEvent: (event) => { events.push(event.type); return true; } },
    Event: function Event(type) { this.type = type; },
    api: (url) => {
      calls.push(url);
      return Promise.resolve({ ok: true, uid: 'u1', accountsRevision: revisions.shift() });
    },
    refresh: () => { refreshCount += 1; },
    refreshSessionsSilently: () => {},
    setBuildInterval: (fn, delay) => { intervalFn = fn; intervalMs = delay; return 1; },
    Number, isFinite, String,
  };
  vm.createContext(sandbox);
  vm.runInContext(watchSrc, sandbox);
  assert.equal(typeof intervalFn, 'function');
  assert.equal(intervalMs, 2000);
  intervalFn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  intervalFn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(events.length, 0, '首次轮询只记录基线，不触发多余刷新');
  intervalFn();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ['/api/current', '/api/current', '/api/current']);
  assert.equal(events.length, 1);
  assert.equal(events[0], 'workdaddy:accounts-updated');
  assert.equal(refreshCount, 0, '当前账号未变化时只触发账号列表防抖刷新');
});
