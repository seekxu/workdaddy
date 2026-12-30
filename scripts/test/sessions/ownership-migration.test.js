'use strict';

// 归属迁移必须确认 renderer 已切到新账号，确认失败进入有界重试队列，跨账号保留待迁移项。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pollRendererAccount, createOwnershipMigration } = require('../../ownership-migration.js');
const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 6; i += 1) await flush(); };

function timerHarness() {
  const timers = new Map();
  let id = 1;
  const active = () => [...timers.values()].filter((timer) => timer.active);
  return {
    setTimeout: (fn, ms) => { timers.set(id, { fn, ms, active: true }); return id++; },
    clearTimeout: (key) => { if (timers.get(key)) timers.get(key).active = false; },
    active,
    delays: () => active().map((timer) => timer.ms),
    fire: async () => {
      const entry = active()[0];
      assert.ok(entry, '必须有待触发的重试定时器');
      entry.active = false;
      entry.fn();
      await flush();
    },
  };
}

function makeQueue(harness, overrides = {}) {
  return createOwnershipMigration({
    confirm: async () => 'timeout', migrate: async () => {},
    setTimeout: harness.setTimeout, clearTimeout: harness.clearTimeout, ...overrides,
  });
}

test('确认账号：按 250ms 轮询直到确认，超时、未连接与读错都有界返回', async () => {
  let clock = 0;
  const reads = [];
  const confirmed = await pollRendererAccount({
    expectedUid: 'uid-new',
    read: async () => { reads.push(clock); return clock >= 750 ? 'uid-new' : 'uid-old'; },
    now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  assert.equal(confirmed, 'confirmed');
  assert.deepEqual(reads, [0, 250, 500, 750]);
  clock = 0;
  const attempts = [];
  const timeout = await pollRendererAccount({
    expectedUid: 'uid-new',
    read: async () => { attempts.push(clock); throw new Error('CDP 请求超时'); },
    now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  assert.equal(timeout, 'timeout');
  assert.equal(attempts.length, 21);
  assert.equal(attempts[20], 5000);
  let read = 0;
  const unavailable = await pollRendererAccount({
    expectedUid: 'uid-new', isConnected: () => false,
    read: async () => { read += 1; return 'uid-new'; },
  });
  assert.equal(unavailable, 'unavailable');
  assert.equal(read, 0);

});
test('重试队列：确认后补迁移并清除状态，重复入队只迁移一次', async () => {
  const harness = timerHarness();
  const migrations = [];
  let confirms = 0;
  const queue = makeQueue(harness, {
    confirm: async () => (++confirms >= 2 ? 'confirmed' : 'timeout'),
    migrate: async (uid) => { migrations.push(uid); },
    now: () => 1700000000000,
  });
  queue.enqueue('uid-new');
  await flush();
  assert.deepEqual(queue.status(), { uid: 'uid-new', startedAt: 1700000000000 });
  assert.deepEqual(harness.delays(), [5000]);
  assert.deepEqual(migrations, []);
  await harness.fire();
  assert.deepEqual(migrations, ['uid-new']);
  assert.equal(queue.status(), null);
  assert.equal(harness.active().length, 0);
  const once = [];
  const queue2 = makeQueue(timerHarness(), {
    confirm: async () => 'confirmed',
    migrate: async (uid, sessionId) => { once.push([uid, sessionId]); },
  });
  await Promise.all([queue2.enqueue('uid-a', 's-1'), queue2.enqueue('uid-a', 's-1'), queue2.enqueue('uid-z'), queue2.enqueue('uid-z')]);
  await settle();
  await queue2.enqueue('uid-a', 's-1');
  await queue2.enqueue('uid-a', 's-2');
  await settle();
  assert.deepEqual(once, [['uid-a', 's-1'], ['uid-z', null], ['uid-a', 's-2']]);
});
test('重试队列：未确认按 5s/15s/30s/60s 重试后放弃并通知 onChange', async () => {
  const harness = timerHarness();
  const states = [];
  let confirms = 0;
  const queue = makeQueue(harness, {
    confirm: async () => { confirms += 1; return 'timeout'; },
    migrate: async () => { throw new Error('不应迁移'); },
    onChange: (state) => states.push(state),
  });
  queue.enqueue('uid-new');
  await flush();
  assert.deepEqual(states[0], { uid: 'uid-new', startedAt: states[0].startedAt });
  const delays = [];
  for (let i = 0; i < 4; i += 1) { delays.push(harness.delays()[0]); await harness.fire(); }
  assert.deepEqual(delays, [5000, 15000, 30000, 60000]);
  assert.equal(confirms, 5);
  assert.equal(queue.status().failed, true);
  assert.ok(queue.status().lastError);
  assert.equal(states[states.length - 1].failed, true);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(harness.active().length, 0);
});
test('重试队列：迁移抛错进重试，确定性失效直接出队且成功后可恢复', async () => {
  const harness = timerHarness();
  let attempts = 0;
  const queue = makeQueue(harness, {
    confirm: async () => 'confirmed',
    migrate: async () => { attempts += 1; if (attempts === 1) throw new Error('数据库忙'); },
  });
  queue.enqueue('uid-new');
  await flush();
  assert.equal(attempts, 1);
  assert.equal(queue.status().uid, 'uid-new');
  assert.deepEqual(harness.delays(), [5000]);
  await harness.fire();
  assert.equal(attempts, 2);
  assert.equal(queue.status(), null);
  const fatalHarness = timerHarness();
  let failOnce = true;
  const fatal = makeQueue(fatalHarness, {
    confirm: async () => 'confirmed',
    migrate: async () => {
      if (!failOnce) return;
      failOnce = false;
      const error = new Error('会话已不存在');
      error.fatal = true;
      throw error;
    },
  });
  fatal.enqueue('uid-a');
  await settle();
  assert.equal(fatal.pendingCount(), 0);
  assert.deepEqual(fatalHarness.delays(), []);
  assert.match(fatal.status().lastError, /会话已不存在/);
  await fatal.enqueue('uid-a');
  assert.equal(fatal.status(), null);
});
test('重试队列：切号保留旧账号待迁移项，确认后才迁移', async () => {
  const harness = timerHarness();
  const migrations = [];
  let rendererUid = '';
  const queue = makeQueue(harness, {
    confirm: async (uid) => (uid === rendererUid ? 'confirmed' : 'timeout'),
    migrate: async (uid) => { migrations.push(uid); },
  });
  queue.enqueue('uid-a');
  await settle();
  assert.equal(queue.pendingCount(), 1);
  rendererUid = 'uid-b';
  queue.enqueue('uid-b');
  await settle();
  assert.deepEqual(migrations, ['uid-b']);
  assert.equal(queue.pendingCount(), 1);
  assert.deepEqual(queue.list().map((item) => item.uid), ['uid-a']);
  await harness.fire();
  assert.deepEqual(migrations, ['uid-b']);
  rendererUid = 'uid-a';
  await harness.fire();
  assert.deepEqual(migrations, ['uid-b', 'uid-a']);
  assert.equal(queue.pendingCount(), 0);
});
test('重试队列：CDP 未连接不迁移，按有界间隔重试后放弃并留日志', async () => {
  const harness = timerHarness();
  const migrations = [];
  const logs = [];
  const queue = makeQueue(harness, {
    confirm: async () => 'unavailable',
    migrate: async (uid) => { migrations.push(uid); },
    log: (line) => logs.push(line),
  });
  queue.enqueue('uid-a');
  await settle();
  assert.deepEqual(migrations, []);
  assert.deepEqual(harness.delays(), [15000]);
  assert.ok(logs.some((line) => line.includes('CDP 未连接') && line.includes('1/5')));
  const delays = [];
  for (let i = 0; i < 5; i += 1) { delays.push(harness.delays()[0]); await harness.fire(); }
  assert.deepEqual(delays, [15000, 30000, 60000, 120000, 300000]);
  assert.deepEqual(migrations, []);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(harness.active().length, 0);
  assert.equal(queue.status().failed, true);
});
test('daemon 接线：切号走确认队列并暴露待迁移状态', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8');
  assert.match(source, /ownershipMigration\.enqueue\(uid\);/);
  assert.match(source, /status\.pendingOwnershipMigration = ownershipMigration\.status\(\);/);
});
