'use strict';

// 重复副本身份审计与清理：软删成员可恢复不算重复，硬删残留被清理并留下恢复墓碑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const audit = require('../../auto-copy-audit.js');
const lib = require('../../lib.js');

function tempDataDir(t, autoCopy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auto-copy-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const meta = {
    accounts: {},
    autoCopy: {
      version: 2, allSessions: true, workspaces: {}, sessions: {}, sessionIndex: {},
      targets: { default: null, workspaces: {}, sessions: {} }, copies: {}, ...autoCopy,
    },
  };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  return dir;
}

const readAutoCopy = (dataDir) => JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')).autoCopy;

test('审计区分活副本、软删成员、硬删残留与失效映射', () => {
  const config = {
    sessions: { 'lineage-1': { enabled: true, createdAt: 1, members: [
      { uid: 'uid-a', id: 'sess-live' }, { uid: 'uid-a', id: 'sess-deleted' }, { uid: 'uid-a', id: 'sess-gone' },
      { uid: 'uid-b', id: 'sess-dup-1' }, { uid: 'uid-b', id: 'sess-dup-2' },
    ] } },
    sessionIndex: {},
    copies: {
      [JSON.stringify(['lineage-1', 'uid-c'])]: { targetId: 'sess-deleted-other' },
      [JSON.stringify(['lineage-1', 'uid-d'])]: { targetId: 'sess-missing' },
    },
  };
  const row = (id, uid, title, deleted_at) => ({ id, user_id: uid, title, deleted_at });
  const rows = [
    row('sess-live', 'uid-a', '会话', null), row('sess-deleted', 'uid-a', '会话', 1700000000),
    row('sess-dup-1', 'uid-b', '副本一', null), row('sess-dup-2', 'uid-b', '副本二', null),
    row('sess-deleted-other', 'uid-c', '会话', 1700000000),
  ];
  const report = audit.auditAutoCopyConfig(config, rows);
  assert.deepEqual([report.counts.duplicateMembers, report.counts.softDeletedMembers, report.counts.staleMembers, report.counts.missingTargets, report.counts.deletedTargets], [1, 1, 1, 1, 1]);
  assert.deepEqual(report.duplicateMembers[0].ids, ['sess-dup-1', 'sess-dup-2']);
  assert.deepEqual(report.staleMembers, [{ lineageId: 'lineage-1', uid: 'uid-a', id: 'sess-gone' }]);
  assert.equal(report.missingTargets[0].targetId, 'sess-missing');
});

test('清理摘除失效成员与映射、保留软删与活副本，留下墓碑且幂等', (t) => {
  const dataDir = tempDataDir(t, {
    sessions: {
      'lineage-live': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-live' }, { uid: 'uid-a', id: 'sess-deleted' }, { uid: 'uid-d', id: 'sess-gone-2' }] },
      'lineage-gone': { enabled: true, createdAt: 1, members: [{ uid: 'uid-c', id: 'sess-gone' }] },
      'lineage-empty': { enabled: true, createdAt: 1, members: [] },
    },
    sessionIndex: { 'uid-a': { 'sess-live': 'lineage-live', 'sess-deleted': 'lineage-live' }, 'uid-c': { 'sess-gone': 'lineage-gone' } },
    targets: { default: null, workspaces: {}, sessions: { 'lineage-gone': ['uid-a'] } },
    copies: {
      [JSON.stringify(['lineage-live', 'uid-b'])]: { targetId: 'sess-gone' },
      [JSON.stringify(['lineage-live', 'uid-c'])]: { targetId: 'sess-deleted' },
      [JSON.stringify(['lineage-gone', 'uid-a'])]: { targetId: 'sess-gone' },
    },
  });
  const existing = new Set(['sess-live', 'sess-deleted']);
  const result = lib.pruneAutoCopyStaleEntries(dataDir, existing);
  assert.deepEqual([result.removedMembers, result.removedLineages, result.removedCopies, result.changed], [2, 2, 2, true]);
  const after = readAutoCopy(dataDir);
  assert.deepEqual(after.sessions['lineage-live'].members.map((member) => member.id).sort(), ['sess-deleted', 'sess-live']);
  assert.equal(after.sessions['lineage-gone'], undefined);
  assert.equal(after.sessions['lineage-empty'], undefined);
  assert.equal(after.sessionIndex['uid-c'], undefined);
  assert.deepEqual(Object.keys(after.copies), [JSON.stringify(['lineage-live', 'uid-c'])]);
  assert.equal(after.targets.sessions['lineage-gone'], undefined);
  assert.deepEqual(after.sessions['lineage-live'].deletedMembers.map((member) => [member.uid, member.id]), [['uid-d', 'sess-gone-2']]);

  const before = fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8');
  assert.equal(lib.pruneAutoCopyStaleEntries(dataDir, existing).changed, false);
  assert.equal(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8'), before, '无变化不得重写 meta.json');
});

test('存活组的索引与带排除名单的空组都保留', (t) => {
  const indexDir = tempDataDir(t, {
    sessions: { 'lineage-1': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-live' }] } },
    sessionIndex: { 'uid-a': { 'sess-live': 'lineage-1', 'sess-gone': 'lineage-1' } },
  });
  lib.pruneAutoCopyStaleEntries(indexDir, new Set(['sess-live']));
  assert.equal(readAutoCopy(indexDir).sessionIndex['uid-a']['sess-gone'], 'lineage-1');

  const emptyDir = tempDataDir(t, {
    sessions: {
      'lineage-guarded': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-gone' }], excludedUids: ['uid-a', 'uid-b'] },
      'lineage-bare': { enabled: true, createdAt: 1, members: [{ uid: 'uid-c', id: 'sess-gone-3' }] },
    },
  });
  assert.equal(lib.pruneAutoCopyStaleEntries(emptyDir, new Set(['sess-live'])).removedLineages, 1);
  const after = readAutoCopy(emptyDir);
  assert.deepEqual(after.sessions['lineage-guarded'].members, []);
  assert.deepEqual(after.sessions['lineage-guarded'].excludedUids, ['uid-a', 'uid-b']);
  assert.equal(after.sessions['lineage-bare'], undefined);
});

test('dryRun 返回清理预览且不改盘，真实清理口径一致', (t) => {
  const dataDir = tempDataDir(t, {
    sessions: {
      'lineage-live': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-live' }, { uid: 'uid-d', id: 'sess-gone-2' }] },
      'lineage-gone': { enabled: true, createdAt: 1, members: [{ uid: 'uid-c', id: 'sess-gone' }] },
      'lineage-empty': { enabled: true, createdAt: 1, members: [] },
    },
    sessionIndex: { 'uid-a': { 'sess-live': 'lineage-live' }, 'uid-c': { 'sess-gone': 'lineage-gone' } },
    targets: { default: null, workspaces: {}, sessions: { 'lineage-gone': ['uid-a'] } },
    copies: {
      [JSON.stringify(['lineage-live', 'uid-b'])]: { targetId: 'sess-gone' },
      [JSON.stringify(['lineage-live', 'uid-c'])]: { targetId: 'sess-live' },
      [JSON.stringify(['lineage-gone', 'uid-a'])]: { targetId: 'sess-gone' },
    },
  });
  const metaPath = path.join(dataDir, 'meta.json');
  const before = fs.readFileSync(metaPath, 'utf8');
  const existing = new Set(['sess-live']);
  const preview = lib.pruneAutoCopyStaleEntries(dataDir, existing, { dryRun: true });
  assert.deepEqual(
    [preview.changed, preview.removedMembers, preview.removedLineages, preview.removedCopies, preview.removedIndexes],
    [true, 2, 2, 2, 1],
  );
  assert.deepEqual(
    preview.plan.members.map((item) => [item.lineageId, item.uid, item.id]).sort(),
    [['lineage-gone', 'uid-c', 'sess-gone'], ['lineage-live', 'uid-d', 'sess-gone-2']],
  );
  assert.deepEqual(preview.plan.lineages.slice().sort(), ['lineage-empty', 'lineage-gone']);
  assert.ok(preview.plan.copies.some((item) => item.lineageId === 'lineage-live' && item.targetUid === 'uid-b' && item.targetId === 'sess-gone'));
  assert.equal(fs.readFileSync(metaPath, 'utf8'), before, '只读预览不得改写 meta.json');

  const real = lib.pruneAutoCopyStaleEntries(dataDir, existing);
  assert.deepEqual(
    [real.removedMembers, real.removedLineages, real.removedCopies, real.removedIndexes],
    [preview.removedMembers, preview.removedLineages, preview.removedCopies, preview.removedIndexes],
  );
  const after = readAutoCopy(dataDir);
  assert.equal(after.sessions['lineage-gone'], undefined);
  assert.deepEqual(Object.keys(after.copies), [JSON.stringify(['lineage-live', 'uid-c'])]);
  const empty = lib.pruneAutoCopyStaleEntries(dataDir, existing, { dryRun: true });
  assert.equal(empty.changed, false);
  assert.deepEqual(empty.plan, { lineages: [], members: [], indexes: [], copies: [] });
});
