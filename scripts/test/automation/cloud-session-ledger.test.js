'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const {
  cloudSessionLedgerFile,
  recordCloudSession,
  listCloudSessions,
  deleteCloudSession,
  pruneCloudSessions,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_AGE_DAYS,
} = require('../../cloud-session-ledger.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cloud-ledger-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

function entry(overrides = {}) {
  return {
    accountUid: 'uid-a',
    conversationId: 'conv-1',
    sessionId: 'sess-1',
    model: 'model-x',
    stopReason: 'stop',
    taskId: 'task-1',
    runId: 'run-1',
    ...overrides,
  };
}

test('账本路径固定为 dataDir/cloud-sessions.json，默认上限 500 条 / 90 天', () => {
  const dir = tempDir();
  try {
    assert.equal(cloudSessionLedgerFile(dir), path.join(dir, 'cloud-sessions.json'));
    assert.equal(DEFAULT_MAX_ENTRIES, 500);
    assert.equal(DEFAULT_MAX_AGE_DAYS, 90);
  } finally { cleanup(dir); }
});

test('记录规范化并生成稳定 id，绝不写入凭据字段', () => {
  const dir = tempDir();
  try {
    const record = recordCloudSession(dir, entry({
      token: 'secret-token',
      accessToken: 'secret-access',
      link: 'https://example.com/share?token=abc',
      authorization: 'Bearer secret',
      cookie: 'sid=secret',
      extra: { nested: 'secret' },
    }));
    assert.ok(record);
    assert.equal(record.id, 'uid-a:conv-1');
    assert.equal(record.accountUid, 'uid-a');
    assert.equal(record.conversationId, 'conv-1');
    assert.equal(record.model, 'model-x');
    assert.equal(record.stopReason, 'stop');
    assert.equal(typeof record.createdAt, 'number');
    assert.ok(record.createdAt > 0);
    for (const key of ['token', 'accessToken', 'link', 'authorization', 'cookie', 'extra']) {
      assert.equal(Object.prototype.hasOwnProperty.call(record, key), false, key);
    }
    const raw = fs.readFileSync(cloudSessionLedgerFile(dir), 'utf8');
    assert.equal(raw.includes('secret'), false);
    assert.ok(raw.includes('uid-a:conv-1'));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cloudSessionLedgerFile(dir)).mode & 0o777, 0o600);
    }
  } finally { cleanup(dir); }
});

test('重复记录幂等：不新增条目、不重置 createdAt，后续非空字段可补齐', () => {
  const dir = tempDir();
  try {
    const firstAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const first = recordCloudSession(dir, entry({ createdAt: firstAt, stopReason: '' }));
    assert.equal(first.stopReason, '');
    const second = recordCloudSession(dir, entry({ createdAt: firstAt + 999999, stopReason: 'stop' }));
    assert.equal(second.id, first.id);
    assert.equal(second.createdAt, first.createdAt);
    assert.equal(second.stopReason, 'stop');
    const list = listCloudSessions(dir);
    assert.equal(list.length, 1);
    assert.equal(list[0].stopReason, 'stop');
    assert.equal(list[0].createdAt, firstAt);
  } finally { cleanup(dir); }
});

test('缺少 conversationId 时回退到 sessionId / taskId / runId，完全无标识不落盘', () => {
  const dir = tempDir();
  try {
    const bySession = recordCloudSession(dir, entry({ conversationId: '', sessionId: 'sess-9' }));
    assert.equal(bySession.id, 'uid-a:sess-9');
    const byTask = recordCloudSession(dir, entry({ conversationId: '', sessionId: '', taskId: 'task-9' }));
    assert.equal(byTask.id, 'uid-a:task-9');
    const byRun = recordCloudSession(dir, entry({ conversationId: '', sessionId: '', taskId: '', runId: 'run-9' }));
    assert.equal(byRun.id, 'uid-a:run-9');
    const invalid = recordCloudSession(dir, { accountUid: 'uid-a', model: 'model-x' });
    assert.equal(invalid, null);
    assert.equal(listCloudSessions(dir).length, 3);
  } finally { cleanup(dir); }
});

test('列表按 createdAt 倒序，uid 非空时按 accountUid 过滤', () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    recordCloudSession(dir, entry({ conversationId: 'c1', accountUid: 'u1', createdAt: now - 3000 }));
    recordCloudSession(dir, entry({ conversationId: 'c2', accountUid: 'u2', createdAt: now - 1000 }));
    recordCloudSession(dir, entry({ conversationId: 'c3', accountUid: 'u1', createdAt: now - 2000 }));
    assert.deepEqual(listCloudSessions(dir).map((r) => r.id), ['u2:c2', 'u1:c3', 'u1:c1']);
    assert.deepEqual(listCloudSessions(dir, 'u1').map((r) => r.id), ['u1:c3', 'u1:c1']);
    assert.deepEqual(listCloudSessions(dir, 'u-missing'), []);
  } finally { cleanup(dir); }
});

test('删除只移除账本条目，不存在时返回 removed:false', () => {
  const dir = tempDir();
  try {
    recordCloudSession(dir, entry({ conversationId: 'c1' }));
    recordCloudSession(dir, entry({ conversationId: 'c2' }));
    assert.deepEqual(deleteCloudSession(dir, 'uid-a:c1'), { removed: true });
    assert.deepEqual(deleteCloudSession(dir, 'uid-a:c1'), { removed: false });
    assert.deepEqual(listCloudSessions(dir).map((r) => r.id), ['uid-a:c2']);
    assert.equal(fs.existsSync(cloudSessionLedgerFile(dir)), true);
  } finally { cleanup(dir); }
});

test('删除写盘失败返回 error 而不是伪装成功', () => {
  const dir = tempDir();
  try {
    recordCloudSession(dir, entry({ conversationId: 'c1' }));
    const originalRename = fs.renameSync;
    fs.renameSync = () => { throw new Error('mock disk full'); };
    try {
      const result = deleteCloudSession(dir, 'uid-a:c1');
      assert.equal(result.removed, false);
      assert.match(String(result.error), /mock disk full/);
      assert.equal(listCloudSessions(dir).length, 1, '原账本条目必须保留');
    } finally { fs.renameSync = originalRename; }
  } finally { cleanup(dir); }
});

test('pruneCloudSessions 同时按天数与条数裁剪，返回 removed', () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    // 直接构造含超龄条目的账本，单独验证 pruneCloudSessions 的 90 天默认裁剪。
    fs.writeFileSync(cloudSessionLedgerFile(dir), JSON.stringify({ version: 1, entries: [
      { id: 'uid-a:old', accountUid: 'uid-a', conversationId: 'old', createdAt: now - 91 * day },
      { id: 'uid-a:recent-1', accountUid: 'uid-a', conversationId: 'recent-1', createdAt: now - 2 * day },
      { id: 'uid-a:recent-2', accountUid: 'uid-a', conversationId: 'recent-2', createdAt: now - 1 * day },
    ] }), 'utf8');
    assert.deepEqual(pruneCloudSessions(dir, { now }), { removed: 1 });
    assert.deepEqual(listCloudSessions(dir).map((r) => r.id), ['uid-a:recent-2', 'uid-a:recent-1']);
    assert.deepEqual(pruneCloudSessions(dir, { maxEntries: 1, now }), { removed: 1 });
    assert.deepEqual(listCloudSessions(dir).map((r) => r.id), ['uid-a:recent-2']);
    assert.deepEqual(pruneCloudSessions(dir, { maxEntries: 1, now }), { removed: 0 });
  } finally { cleanup(dir); }
});

test('写入前按默认上限 500 条 / 90 天裁剪', () => {
  const dir = tempDir();
  try {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    for (let i = 0; i < DEFAULT_MAX_ENTRIES + 10; i += 1) {
      recordCloudSession(dir, entry({ conversationId: `c-${i}`, createdAt: now - i * 1000 }));
    }
    assert.equal(listCloudSessions(dir).length, DEFAULT_MAX_ENTRIES);
    recordCloudSession(dir, entry({ conversationId: 'ancient', createdAt: now - 100 * day }));
    assert.equal(listCloudSessions(dir).some((r) => r.id === 'uid-a:ancient'), false);
  } finally { cleanup(dir); }
});

test('文件缺失或损坏时读操作安全返回空数组，写操作失败不抛异常', () => {
  const dir = tempDir();
  try {
    assert.deepEqual(listCloudSessions(dir), []);
    fs.writeFileSync(cloudSessionLedgerFile(dir), '{ broken json', 'utf8');
    assert.deepEqual(listCloudSessions(dir), []);
    assert.deepEqual(deleteCloudSession(dir, 'uid-a:conv-1'), { removed: false });
    assert.deepEqual(pruneCloudSessions(dir), { removed: 0 });
    // 损坏文件被下一次成功写入覆盖为合法账本。
    const record = recordCloudSession(dir, entry());
    assert.ok(record);
    assert.equal(listCloudSessions(dir).length, 1);
    // 非目录路径导致写入失败：只返回失败标记，不阻塞调用方。
    const badDir = cloudSessionLedgerFile(dir);
    assert.equal(recordCloudSession(badDir, entry()), null);
    assert.deepEqual(deleteCloudSession(badDir, 'uid-a:conv-1'), { removed: false });
    assert.deepEqual(pruneCloudSessions(badDir), { removed: 0 });
  } finally { cleanup(dir); }
});
