'use strict';

// token 用量按账号拆分的回归：归属必须来自「当时的会话归属」，未归属用量
// 必须单独计数，不能被饼图静默吞掉后让单个账号看起来占满全部用量。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { scanTokenStatsCached } = require('../token-stats.js');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-token-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'projects', 'demo'), { recursive: true });
  return root;
}

function usageLine({ sessionId, timestamp, input, output, requestId }) {
  const record = {
    type: 'message',
    id: 'msg-' + sessionId + '-' + timestamp,
    sessionId,
    timestamp,
    message: { role: 'assistant', usage: { input_tokens: input, output_tokens: output } },
  };
  if (requestId) record.providerData = { conversationRequestId: requestId };
  return JSON.stringify(record);
}

function writeSession(root, name, lines) {
  const file = path.join(root, 'projects', 'demo', name + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function totalOf(row) {
  return (Number(row.total) || 0);
}

test('切号前的用量留在原账号，切号后的用量归新账号', (t) => {
  const root = temporaryRoot(t);
  const switchAt = NOW - 2 * HOUR;
  writeSession(root, 'session-shared', [
    usageLine({ sessionId: 'session-shared', timestamp: switchAt - HOUR, input: 100, output: 10 }),
    usageLine({ sessionId: 'session-shared', timestamp: switchAt + HOUR, input: 200, output: 20 }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a', nickname: 'A' }, { uid: 'account-b', nickname: 'B' }],
    // 客户端库里当前所有者只剩 B：共享池已经改写过 sessions.user_id。
    sessionAccounts: { 'session-shared': 'account-b' },
    ownerPeriods: new Map([['session-shared', [
      { uid: 'account-a', fromAt: 0, toAt: switchAt },
      { uid: 'account-b', fromAt: switchAt, toAt: null },
    ]]]),
  });
  const byAccount = Object.fromEntries(stats.accounts.map((row) => [row.account, totalOf(row)]));
  assert.equal(byAccount['account-a'], 110, '切号前的 110 token 必须留在 A');
  assert.equal(byAccount['account-b'], 220, '切号后的 220 token 归 B');
  assert.equal(stats.unattributed.total, 0, '两段都有归属时不应出现未归属');
  assert.equal(stats.totals.total, 330);
});

test('有归属记录但时间不在覆盖范围内时记未归属，不退回当前账号', (t) => {
  const root = temporaryRoot(t);
  const switchAt = NOW - 2 * HOUR;
  writeSession(root, 'session-migrated', [
    usageLine({ sessionId: 'session-migrated', timestamp: switchAt - HOUR, input: 400, output: 40 }),
    usageLine({ sessionId: 'session-migrated', timestamp: switchAt + HOUR, input: 40, output: 4 }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    sessionAccounts: { 'session-migrated': 'account-b' },
    // 只在切号之后才开始记录归属：更早的时间点没有证据。
    ownerPeriods: new Map([['session-migrated', [
      { uid: 'account-b', fromAt: switchAt, toAt: null },
    ]]]),
  });
  assert.equal(stats.accounts.find((row) => row.account === 'account-b').total, 44, '切号后的用量归新账号');
  assert.equal(stats.accounts.find((row) => row.account === 'account-a').total, 0);
  assert.equal(stats.unattributed.total, 440, '切号前的用量没有归属证据，必须记为未归属');
});

test('归属时间段缺失时退回当前归属，不把历史漏成 0', (t) => {
  const root = temporaryRoot(t);
  writeSession(root, 'session-native', [
    usageLine({ sessionId: 'session-native', timestamp: NOW - HOUR, input: 50, output: 5 }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }],
    sessionAccounts: { 'session-native': 'account-a' },
  });
  assert.equal(stats.accounts.find((row) => row.account === 'account-a').total, 55);
  assert.equal(stats.unattributed.total, 0);
});

test('跨账号副本无法确认归属时计入未归属，总量仍只算一次', (t) => {
  const root = temporaryRoot(t);
  // 同一段内容落在两个账号目录下的同名会话文件里，请求本身只发生过一次。
  const line = usageLine({ sessionId: '', timestamp: NOW - HOUR, input: 500, output: 50 });
  writeSession(root, path.join('account-a', 'shared'), [line]);
  writeSession(root, path.join('account-b', 'shared'), [line]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    sessionAccounts: {},
    lineageOwners: new Map([['shared', ['account-a', 'account-b']]]),
  });
  assert.equal(stats.unattributed.total, 550, '多账号副本必须记为未归属');
  assert.equal(stats.unattributed.calls, 1);
  assert.equal(stats.totals.total, 550, '副本不能重复计入总量');
  assert.equal(stats.accounts.filter((row) => totalOf(row) > 0).length, 0, '未归属用量不能挂到任一账号');
});

test('已删除会话只靠 lineage 唯一账号归属', (t) => {
  const root = temporaryRoot(t);
  writeSession(root, 'deleted-session', [
    usageLine({ sessionId: 'deleted-session', timestamp: NOW - HOUR, input: 300, output: 30 }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    // 会话行已被客户端清掉，只剩自动同步的 lineage 记录。
    sessionAccounts: {},
    lineageOwners: new Map([['deleted-session', ['account-b']]]),
  });
  assert.equal(stats.accounts.find((row) => row.account === 'account-b').total, 330);
  assert.equal(stats.unattributed.total, 0);
});

test('完全没有归属证据的用量记为未归属，不消失也不挂到当前账号', (t) => {
  const root = temporaryRoot(t);
  writeSession(root, 'orphan', [
    usageLine({ sessionId: '', timestamp: NOW - HOUR, input: 70, output: 7 }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }],
    sessionAccounts: { 'account-a': 'account-a' },
  });
  assert.equal(stats.unattributed.total, 77);
  assert.equal(stats.totals.total, 77);
  assert.equal(stats.accounts.find((row) => row.account === 'account-a').total, 0);
});

test('请求级归属：账单里的账号优先于被迁移改写的会话归属', (t) => {
  const root = temporaryRoot(t);
  // 会话已被共享池迁移改成 account-b，但两次请求当时分别用的 A 和 B。
  writeSession(root, 'session-billed', [
    usageLine({ sessionId: 'session-billed', timestamp: NOW - 3 * HOUR, input: 100, output: 10, requestId: 'req-a' }),
    usageLine({ sessionId: 'session-billed', timestamp: NOW - 2 * HOUR, input: 200, output: 20, requestId: 'req-b' }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    sessionAccounts: { 'session-billed': 'account-b' },
    // 只有切号之后的归属段：按推断口径，切号前那笔会掉进未归属。
    ownerPeriods: new Map([['session-billed', [{ uid: 'account-b', fromAt: NOW - 2 * HOUR, toAt: null }]]]),
    requestOwners: new Map([['req-a', 'account-a'], ['req-b', 'account-b']]),
  });
  const byAccount = Object.fromEntries(stats.accounts.map((row) => [row.account, totalOf(row)]));
  assert.equal(byAccount['account-a'], 110, '账单说这次请求属于 A，就归 A');
  assert.equal(byAccount['account-b'], 220);
  assert.equal(stats.unattributed.total, 0, '有账单证据就不该留下未归属');
});

test('请求级归属：同一请求的两个副本只算一次，且归账单里的账号', (t) => {
  const root = temporaryRoot(t);
  const line = usageLine({ sessionId: '', timestamp: NOW - HOUR, input: 500, output: 50, requestId: 'req-shared' });
  writeSession(root, path.join('account-a', 'shared'), [line]);
  writeSession(root, path.join('account-b', 'shared'), [line]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }],
    sessionAccounts: {},
    lineageOwners: new Map([['shared', ['account-a', 'account-b']]]),
    // 副本落在两个目录，但账单写得清楚：这次请求是 A 发的。
    requestOwners: new Map([['req-shared', 'account-a']]),
  });
  assert.equal(stats.totals.total, 550, '副本不能重复计入总量');
  assert.equal(stats.accounts.find((row) => row.account === 'account-a').total, 550);
  assert.equal(stats.unattributed.total, 0, '有账单证据就不必记为未归属');
});

test('请求级归属：账单里查不到时退回原有归属链', (t) => {
  const root = temporaryRoot(t);
  writeSession(root, 'session-fallback', [
    usageLine({ sessionId: 'session-fallback', timestamp: NOW - HOUR, input: 80, output: 8, requestId: 'req-unknown' }),
  ]);
  const stats = scanTokenStatsCached(root, {
    days: 7,
    now: NOW,
    accountOptions: [{ uid: 'account-a' }],
    sessionAccounts: { 'session-fallback': 'account-a' },
    requestOwners: new Map([['req-other', 'account-b']]),
  });
  assert.equal(stats.accounts.find((row) => row.account === 'account-a').total, 88,
    '账单没有这条请求时不能改变既有判定');
  assert.equal(stats.unattributed.total, 0);
});
