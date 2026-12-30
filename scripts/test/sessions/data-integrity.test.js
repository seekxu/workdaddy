'use strict';

// 数据完整性：meta/自动化存储损坏保护、共享池指纹去重与恢复中断、备份恢复与缓存、无密码信封边界。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const lib = require('../../lib.js');
const automation = require('../../automation.js');
const secureTransfer = require('../../secure-transfer.js');
const {
  LOGICAL_CLUSTER_WINDOW_MS, planSharedPoolDedupe, sessionAutomationIdOf, sessionTitleOf,
  sharedPoolFingerprintTargets, sessionSnapshotFingerprint, assertBackupDbUsable,
  restoreSharedPoolState, readRestoreMarker, recoverInterruptedRestore,
} = require('../../shared-session-pool.js');

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-data-integrity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const memberIds = (items) => items.map((item) => item.id).sort();

test('meta.json 与 automations.json 损坏或不可读时拒绝覆盖，缺失时允许初始化', (t) => {
  const root = temporaryRoot(t);
  const metaPath = path.join(root, 'meta.json');
  const damagedMeta = '{"accounts":';
  fs.writeFileSync(metaPath, damagedMeta);
  const metaError = (error) => error.code === 'EINVALIDMETA' && error.path === metaPath
    && /修复或恢复/.test(error.message) && /未覆盖原文件/.test(error.message);
  for (const run of [
    () => lib.readSharedSessionPool(root),
    () => lib.writeSharedSessionPool(root, { enabled: true }),
    () => lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] }),
    () => lib.normalizeAutoCopyLineages(root),
  ]) assert.throws(run, metaError);
  assert.equal(fs.readFileSync(metaPath, 'utf8'), damagedMeta);
  assert.deepEqual(fs.readdirSync(root), ['meta.json']);

  const unreadable = temporaryRoot(t);
  fs.mkdirSync(path.join(unreadable, 'meta.json'));
  assert.throws(() => lib.readSharedSessionPool(unreadable),
    (error) => error.code !== 'ENOENT' && error.path === path.join(unreadable, 'meta.json'));
  assert.equal(lib.recoverCorruptMetaFromBackup(unreadable).reason, 'unreadable');

  const fresh = temporaryRoot(t);
  assert.equal(lib.writeSharedSessionPool(fresh, { enabled: true }).enabled, true);
  const storePath = path.join(fresh, 'automations.json');
  const damagedAutomations = '{"items":[';
  fs.writeFileSync(storePath, damagedAutomations);
  const automationError = (error) => error.code === 'EAUTOMATIONINVALID' && error.path === storePath;
  assert.throws(() => automation.readAutomations(fresh), automationError);
  assert.throws(() => automation.writeAutomations(fresh, []), automationError);
  assert.equal(fs.readFileSync(storePath, 'utf8'), damagedAutomations);

  const empty = temporaryRoot(t);
  assert.deepEqual(automation.readAutomations(empty), []);
  automation.writeAutomations(empty, []);
  assert.equal(fs.readFileSync(path.join(empty, 'automations.json'), 'utf8'), '[]\n');
});

test('会话快照指纹覆盖正文与附件，缺失内容时拒绝生成可删除凭据', () => {
  const snapshot = (entries) => ({ files: new Map(entries.map(([relative, semantic]) => [relative, { relative, semantic }])) });
  const left = snapshot([['projects/p/__session__.jsonl', 'transcript-a'], ['tasks/__session__/file.bin', 'attachment-a']]);
  const reordered = { files: new Map([
    ['projects/p/__session__.jsonl', { relative: 'projects/p/b.jsonl', semantic: 'transcript-a' }],
    ['tasks/__session__/file.bin', { relative: 'tasks/b/file.bin', semantic: 'attachment-a' }],
  ]) };
  const changed = snapshot([['projects/p/__session__.jsonl', 'transcript-b'], ['tasks/__session__/file.bin', 'attachment-a']]);
  assert.equal(sessionSnapshotFingerprint(left), sessionSnapshotFingerprint(reordered));
  assert.notEqual(sessionSnapshotFingerprint(left), sessionSnapshotFingerprint(changed));
  assert.equal(sessionSnapshotFingerprint({ files: new Map() }), null);
  assert.equal(sessionSnapshotFingerprint({ files: new Map([['x', { relative: 'x' }]]) }), null);
});

function dedupeOptions(messageFingerprintById) {
  const members = [['session-a', 'user-1', 300], ['session-b', 'user-2', 200], ['session-c', 'user-3', 100]];
  return {
    config: { sessions: { lineage1: { members: members.map(([id, uid]) => ({ id, uid })) } } },
    rows: members.map(([id, user_id, updated_at]) => ({ id, user_id, updated_at, deleted_at: null })),
    sizeById: new Map(members.map(([id]) => [id, 100])),
    messageIds: new Set(members.map(([id]) => id)),
    messageFingerprintById,
    currentUid: 'user-1',
    keepSessionId: 'session-a',
  };
}

test('共享池第一层去重：仅消息指纹全部一致时删冗余，不同或缺失指纹保守保留', () => {
  const same = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'same-content'], ['session-b', 'same-content'], ['session-c', 'same-content'],
  ])));
  assert.deepEqual(memberIds(same.keep), ['session-a']);
  assert.deepEqual(memberIds(same.remove), ['session-b', 'session-c']);
  assert.deepEqual(memberIds(same.detach), ['session-b', 'session-c']);
  assert.deepEqual(same.conflicts, []);

  const different = planSharedPoolDedupe(dedupeOptions(new Map([
    ['session-a', 'fp-a'], ['session-b', 'fp-b'], ['session-c', 'fp-a'],
  ])));
  assert.deepEqual(different.remove, []);
  assert.deepEqual(memberIds(different.branches), ['session-a', 'session-b', 'session-c']);
  assert.equal(different.conflicts[0].reason, 'different-message-content');
  assert.equal(different.lineages, 0);

  const missing = planSharedPoolDedupe(dedupeOptions(new Map([['session-a', 'fp-a'], ['session-c', 'fp-a']])));
  assert.deepEqual(missing.remove, []);
  assert.equal(missing.conflicts[0].reason, 'missing-message-fingerprint');
});

test('共享池指纹候选：单副本不读正文，跨 lineage 取并集，已删除与非法 id 被排除', () => {
  const longId = 'x'.repeat(201);
  const config = { sessions: {
    solo: { members: [{ id: 'only-a', uid: 'user-1' }] },
    pairLineage: { members: [{ id: 'pair-a', uid: 'user-1' }, { id: 'pair-b', uid: 'user-2' }] },
    branchLineage: { members: [
      { id: 'tri-a', uid: 'user-1' }, { id: 'tri-b', uid: 'user-2', branchCopy: true }, { id: 'tri-c', uid: 'user-3', branchCopy: true },
    ] },
    left: { members: [{ id: 'shared', uid: 'user-1' }, { id: 'v2', uid: 'user-2' }] },
    right: { members: [{ id: 'shared', uid: 'user-1' }, { id: 'v3', uid: 'user-3' }] },
    deleted: { members: [{ id: 'gone', uid: 'user-1' }, { id: 'gone-2', uid: 'user-2' }] },
    slash: { members: [{ id: 'bad/1', uid: 'user-1' }, { id: 'ok-1', uid: 'user-2' }] },
    long: { members: [{ id: longId, uid: 'user-1' }, { id: 'ok-2', uid: 'user-2' }] },
  } };
  const rows = ['only-a', 'pair-a', 'pair-b', 'tri-a', 'tri-b', 'tri-c', 'shared', 'v2', 'v3', 'gone', 'gone-2', 'bad/1', 'ok-1', longId, 'ok-2']
    .map((id) => ({ id, deleted_at: id.startsWith('gone') ? 1700000000 : null }));
  const targets = sharedPoolFingerprintTargets(config, rows);
  assert.deepEqual(targets.candidateIds.slice().sort(), ['pair-a', 'pair-b', 'shared', 'tri-a', 'tri-b', 'tri-c', 'v2', 'v3']);
  assert.deepEqual(targets.membersById.get('tri-b').slice().sort(), ['tri-a', 'tri-b', 'tri-c']);
  assert.deepEqual(targets.membersById.get('shared').slice().sort(), ['shared', 'v2', 'v3']);
  for (const excluded of ['only-a', 'gone', 'gone-2', 'bad/1', 'ok-1', longId, 'ok-2']) {
    assert.equal(targets.membersById.has(excluded), false, excluded);
  }
});

test('清理已删除后保留 lineage 成员且排除覆盖全账号，恢复按 lineage 全量解除', (t) => {
  const root = temporaryRoot(t);
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({
    accounts: {},
    autoCopy: {
      version: 2, allSessions: true, workspaces: {}, copies: {},
      sessions: { lineage1: { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }] } },
      sessionIndex: { 'uid-a': { 'sess-a': 'lineage1' }, 'uid-b': { 'sess-b': 'lineage1' } },
    },
  }));
  lib.recordSessionDeletion(root, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true, excludeLineageMembers: true });
  const lineage = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8')).autoCopy.sessions.lineage1;
  assert.deepEqual(lineage.excludedUids.sort(), ['uid-a', 'uid-b']);
  assert.deepEqual(lineage.members.map((member) => member.id).sort(), ['sess-a', 'sess-b']);
  assert.equal(lib.clearAutoCopyDeletionExclusions(root, [{ id: 'sess-b', user_id: 'uid-b' }], { lineageWide: true }), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8')).autoCopy.sessions.lineage1.excludedUids, []);
});

function writeSqliteDb(file, value) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
  } finally { db.close(); }
}
function readSqliteValue(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT v FROM t ORDER BY rowid').get();
    return row ? String(row.v) : '';
  } finally { db.close(); }
}
function markerFixture(root, undoDir) {
  const markerPath = path.join(root, '.shared-pool-restore-inflight.json');
  fs.writeFileSync(markerPath, JSON.stringify({
    undoDir, dbFileName: 'workbuddy.db', sessionDbPath: path.join(root, 'workbuddy.db'),
    startedAt: new Date().toISOString(), pid: 0,
  }));
  return markerPath;
}

test('备份校验与恢复中断：坏备份拒绝恢复，主库损坏用 undo 写回，主库有效只清标记', (t) => {
  const root = temporaryRoot(t);
  const backupDir = path.join(root, 'shared-pool-backup');
  const backupDbPath = path.join(backupDir, 'workbuddy.db');
  const liveDbPath = path.join(root, 'live.db');
  fs.mkdirSync(backupDir);
  fs.writeFileSync(backupDbPath, 'not-a-database');
  assert.throws(() => assertBackupDbUsable(backupDbPath), { code: 'EBADBACKUP' });
  fs.writeFileSync(backupDbPath, Buffer.concat([Buffer.from('SQLite format 3\u0000', 'binary'), Buffer.alloc(4096, 0x5a)]));
  fs.writeFileSync(path.join(backupDir, 'meta.json'), '{}\n');
  fs.writeFileSync(liveDbPath, 'live-data-must-survive');
  const checkError = (error) => error.code === 'EBADBACKUP' && error.backupDbPath === backupDbPath;
  assert.throws(() => assertBackupDbUsable(backupDbPath), checkError);
  assert.throws(() => restoreSharedPoolState({ appDataDir: root, sessionDbPath: liveDbPath, backupDir }), checkError);
  assert.equal(fs.readFileSync(liveDbPath, 'utf8'), 'live-data-must-survive');

  const broken = temporaryRoot(t);
  const liveDb = path.join(broken, 'workbuddy.db');
  const undoDir = path.join(broken, '.shared-restore-undo-4242-1000');
  fs.mkdirSync(undoDir);
  writeSqliteDb(path.join(undoDir, 'workbuddy.db'), 'old-data');
  fs.writeFileSync(liveDb, 'half-overwritten');
  fs.writeFileSync(liveDb + '-wal', 'stale-wal');
  const markerPath = markerFixture(broken, undoDir);
  assert.ok(readRestoreMarker(broken));
  assert.equal(recoverInterruptedRestore(broken).recovered, true);
  assert.equal(readSqliteValue(liveDb), 'old-data');
  for (const gone of [liveDb + '-wal', markerPath, undoDir]) assert.equal(fs.existsSync(gone), false);

  const valid = temporaryRoot(t);
  writeSqliteDb(path.join(valid, 'workbuddy.db'), 'current-data');
  const validUndo = path.join(valid, '.shared-restore-undo-4242-2000');
  fs.mkdirSync(validUndo);
  writeSqliteDb(path.join(validUndo, 'workbuddy.db'), 'old-data');
  const validMarker = markerFixture(valid, validUndo);
  assert.equal(recoverInterruptedRestore(valid).reason, 'db-valid');
  assert.equal(readSqliteValue(path.join(valid, 'workbuddy.db')), 'current-data');
  assert.equal(fs.existsSync(validMarker), false);

  const none = temporaryRoot(t);
  assert.equal(readRestoreMarker(none), null);
  assert.equal(recoverInterruptedRestore(none).reason, 'no-marker');
  const missingUndo = temporaryRoot(t);
  const missingMarker = markerFixture(missingUndo, path.join(missingUndo, '.shared-restore-undo-4242-3000'));
  assert.equal(recoverInterruptedRestore(missingUndo).reason, 'undo-missing');
  assert.equal(fs.existsSync(missingMarker), true);
});

test('meta.json 损坏时取最新候选恢复并失效配置缓存，无备份时不覆盖', (t) => {
  const root = temporaryRoot(t);
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-a'] });
  const metaPath = path.join(root, 'meta.json');
  const lastGood = path.join(root, 'meta.json.last-good');
  assert.ok(fs.existsSync(lastGood));
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-b'] });
  const backupDir = path.join(root, 'shared-pool-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupMeta = path.join(backupDir, 'meta.json');
  fs.writeFileSync(backupMeta, JSON.stringify({ accounts: {}, autoCopy: { targets: { default: ['uid-old'] } } }));
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(backupMeta, oldTime, oldTime);
  fs.utimesSync(lastGood, new Date(), new Date());
  const cachedStat = fs.statSync(metaPath);
  assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-b']);
  fs.writeFileSync(metaPath, Buffer.alloc(256));
  const recovered = lib.recoverCorruptMetaFromBackup(root);
  assert.equal(recovered.recovered, true);
  assert.equal(path.resolve(String(recovered.from)), path.resolve(lastGood));
  assert.ok(fs.existsSync(recovered.corruptCopy));
  assert.deepEqual(JSON.parse(fs.readFileSync(metaPath, 'utf8')).autoCopy.targets.default, ['uid-b']);
  assert.equal(lib.recoverCorruptMetaFromBackup(root).recovered, false);

  const originalStatSync = fs.statSync;
  fs.statSync = function patchedStatSync(target, ...args) {
    if (path.resolve(String(target)) === path.resolve(metaPath)) return { mtimeMs: cachedStat.mtimeMs, size: cachedStat.size };
    return originalStatSync.call(fs, target, ...args);
  };
  try { assert.deepEqual(lib.readAutoCopyConfig(root).targets.default, ['uid-b'], '恢复后必须失效配置缓存'); }
  finally { fs.statSync = originalStatSync; }

  const noBackup = temporaryRoot(t);
  const damaged = Buffer.alloc(64);
  fs.writeFileSync(path.join(noBackup, 'meta.json'), damaged);
  assert.equal(lib.recoverCorruptMetaFromBackup(noBackup).recovered, false);
  assert.deepEqual(fs.readFileSync(path.join(noBackup, 'meta.json')), damaged);
});

function forgePasswordlessEnvelope(kind, payload) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(secureTransfer.PUBLIC_EXPORT_PASSWORD, salt, 32);
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  return JSON.stringify({
    wbsExport: 'WorkDaddy', version: 3, exportType: kind, createdAt: new Date().toISOString(),
    kdf: 'aes-256-gcm+scrypt', compression: 'gzip', protected: false, salt: salt.toString('base64'),
    data: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'),
  });
}

test('无密码信封只允许会话导出，账号与快捷短语仍强制密码', () => {
  const accounts = forgePasswordlessEnvelope('accounts', {
    exportType: 'WorkDaddy-accounts', accounts: [{ uid: 'uid-a', info: '{}' }],
  });
  assert.throws(() => secureTransfer.openEncryptedExport(accounts, 'accounts', '', 'workbuddy-cn'), /密码/);
  assert.throws(() => secureTransfer.openEncryptedExport(accounts, 'accounts', 'anything', 'workbuddy-cn'), /密码/);
  const phrases = forgePasswordlessEnvelope('quick-phrases', {
    exportType: 'WorkDaddy-quick-phrases', phrases: [{ text: '随便' }],
  });
  assert.throws(() => secureTransfer.openEncryptedExport(phrases, 'quick-phrases', '', 'workbuddy-cn'), /密码/);
  const locked = secureTransfer.createEncryptedExport('accounts', {
    exportType: 'WorkDaddy-accounts', accounts: [{ uid: 'uid-a', info: '{}' }],
  }, 'pw-123456');
  assert.throws(() => secureTransfer.openEncryptedExport(locked, 'accounts', '', 'workbuddy-cn'), /密码不能为空/);
  assert.equal(secureTransfer.openEncryptedExport(locked, 'accounts', 'pw-123456', 'workbuddy-cn').accounts.length, 1);

  const sessions = { exportType: 'WorkDaddy-sessions', sessions: [] };
  const text = secureTransfer.createEncryptedExport('sessions', sessions, '', undefined, { passwordless: true });
  assert.equal(JSON.parse(text).protected, false);
  assert.equal(secureTransfer.openEncryptedExport(text, 'sessions', '', 'workbuddy-cn').sessions.length, 0);
  assert.throws(() => secureTransfer.createLegacyEncryptedExport('sessions', sessions, '', undefined, { passwordless: true }), /不允许无密码/);
  assert.throws(() => secureTransfer.createEncryptedExport('accounts', {
    exportType: 'WorkDaddy-accounts', accounts: [],
  }, '', undefined, { passwordless: true }), /不允许无密码/);
});

test('自动同步规则：工作区路径忽略大小写、拒绝原型保留键、普通会话正常', (t) => {
  const root = temporaryRoot(t);
  lib.setAutoCopyTargets(root, { scope: 'default', uids: ['uid-default'] });
  lib.setAutoCopyTargets(root, { scope: 'workspace', key: 'D:\\Proj\\', uids: ['uid-b'] });
  const config = lib.readAutoCopyConfig(root);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { workspace: 'd:/proj' }), ['uid-b']);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'd:/PROJ' }), true);
  lib.setAutoCopyTargets(root, { scope: 'workspace', key: 'd:/proj', uids: ['uid-c'] });
  assert.deepEqual(Object.keys(lib.readAutoCopyConfig(root).targets.workspaces), ['D:/Proj']);
  assert.deepEqual(lib.resolveAutoCopyTargets(lib.readAutoCopyConfig(root), { workspace: 'D:\\PROJ' }), ['uid-c']);
  lib.setAutoCopyTargets(root, { scope: 'workspace', key: 'D:\\PROJ', clear: true });
  assert.deepEqual(lib.resolveAutoCopyTargets(lib.readAutoCopyConfig(root), { workspace: 'd:/proj' }), ['uid-default']);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => lib.setAutoCopyRule(root, { uid: 'uid-a', kind: 'session', key, enabled: true }), /无效的自动复制规则标识/);
    assert.throws(() => lib.setAutoCopyTargets(root, { scope: 'session', key, uids: ['uid-b'] }), /无效的会话同步规则标识/);
  }
  assert.throws(() => lib.setAutoCopyTargets(root, { scope: 'workspace', key: '__proto__', uids: ['uid-b'] }), /无效的工作区路径/);
  lib.setAutoCopyRule(root, { uid: 'uid-a', kind: 'session', key: 'session-normal', enabled: true });
  assert.equal(lib.getAutoCopySession(root, 'uid-a', 'session-normal').enabled, true);
  assert.deepEqual(lib.getAutoCopyRules(root, 'uid-a').sessionIds, ['session-normal']);
  assert.deepEqual(lib.resolveAutoCopyTargets(config, { lineageId: 'constructor' }), ['uid-default']);
  assert.deepEqual(lib.getAutoCopySession(root, '__proto__', 'constructor'), { lineageId: null, enabled: false });
});
