'use strict';
// 复制成功时挂成员与写映射必须一次原子落盘；normalize 无变化时不读盘不写盘。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const lib = require('../../lib.js');

function tempRoot(t, prefix, seed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (seed) seed(root);
  return root;
}

function fixture(t) {
  let lineageId = '';
  const root = tempRoot(t, 'workdaddy-meta-write-', (dir) => {
    lib.ensureDirs(dir);
    lineageId = lib.ensureAutoCopySession(dir, 'uid-a', 'session-1', { enabled: true });
  });
  assert.ok(lineageId, 'lineage 必须建出来');
  return { root, lineageId };
}

function countMetaIo(root, run) {
  const metaPath = path.resolve(root, 'meta.json');
  const { readFileSync, renameSync } = fs;
  let reads = 0;
  let renames = 0;
  fs.readFileSync = (target, ...args) => {
    if (typeof target === 'string' && path.resolve(target) === metaPath) reads++;
    return readFileSync.call(fs, target, ...args);
  };
  fs.renameSync = (...args) => { renames++; return renameSync.apply(fs, args); };
  try {
    return { result: run(), reads, renames };
  } finally {
    fs.readFileSync = readFileSync;
    fs.renameSync = renameSync;
  }
}
test('挂成员与写映射只读一次盘、只替换一次', (t) => {
  const { root, lineageId } = fixture(t);
  const { result, reads, renames } = countMetaIo(root, () => lib.setAutoCopySessionMemberAndMapping(
    root, lineageId, 'uid-b', 'copy-1', { targetId: 'copy-1', status: 'copied' }
  ));
  assert.deepEqual([reads, renames, result.memberAdded], [1, 1, true]);
  assert.ok(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b').includes('copy-1'));
  const mapping = lib.getAutoCopyMapping(root, lineageId, 'uid-b');
  assert.deepEqual([mapping.status, mapping.targetId], ['copied', 'copy-1']);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'meta.json'), 'utf8'));
  assert.ok(saved.autoCopy.sessions[lineageId].members.some((m) => m.uid === 'uid-b' && m.id === 'copy-1'));
});
test('写盘失败时成员与映射都不落盘，重试一次同时出现', (t) => {
  const { root, lineageId } = fixture(t);
  const original = fs.renameSync;
  fs.renameSync = () => { const error = new Error('EACCES'); error.code = 'EACCES'; throw error; };
  try { assert.throws(() => lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-2', { targetId: 'copy-2', status: 'copied' }), /EACCES/); }
  finally { fs.renameSync = original; }
  assert.deepEqual([lib.getAutoCopySessionMembers(root, lineageId, 'uid-b'), lib.getAutoCopyMapping(root, lineageId, 'uid-b')], [[], null]);
  lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-2', { targetId: 'copy-2', status: 'copied' });
  assert.deepEqual([lib.getAutoCopySessionMembers(root, lineageId, 'uid-b'), lib.getAutoCopyMapping(root, lineageId, 'uid-b').status], [['copy-2'], 'copied']);
});
test('同一条会话不产生重复成员，lineage 不存在时仍写映射', (t) => {
  const { root, lineageId } = fixture(t);
  for (let index = 0; index < 3; index++) lib.setAutoCopySessionMemberAndMapping(root, lineageId, 'uid-b', 'copy-3', { targetId: 'copy-3', status: 'copied' });
  assert.deepEqual(lib.getAutoCopySessionMembers(root, lineageId, 'uid-b'), ['copy-3']);
  const result = lib.setAutoCopySessionMemberAndMapping(root, 'missing-lineage', 'uid-b', 'copy-4', { targetId: 'copy-4', status: 'copied' });
  assert.deepEqual([result.memberAdded, lib.getAutoCopyMapping(root, 'missing-lineage', 'uid-b').targetId], [false, 'copy-4']);
});
test('meta.json 损坏时抛 EINVALIDMETA 且不覆盖原文件', (t) => {
  const root = tempRoot(t, 'workdaddy-meta-corrupt-');
  const metaPath = path.join(root, 'meta.json');
  fs.writeFileSync(metaPath, '{"accounts":');
  assert.throws(() => lib.setAutoCopySessionMemberAndMapping(root, 'lineage-1', 'uid-b', 'copy-x', { targetId: 'copy-x', status: 'copied' }), (error) => error.code === 'EINVALIDMETA' && error.path === metaPath);
  assert.equal(fs.readFileSync(metaPath, 'utf8'), '{"accounts":');
});

function autoCopyFixture(t, members, duplicates) {
  const autoCopy = {
    version: 2, allSessions: true, mode: 'session', modeChosen: true, targets: { default: null, workspaces: {}, sessions: {} },
    sessions: { 'lineage-dup': { enabled: true, createdAt: 1, members } },
    sessionIndex: { 'uid-a': { 'sess-1': 'lineage-dup', 'sess-2': 'lineage-dup' } },
    workspaces: {}, copies: {}, duplicates,
  };
  const root = tempRoot(t, 'workdaddy-meta-normalize-');
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy }, null, 2));
  return root;
}
test('normalizeAutoCopyLineages 无变化不读盘不写盘，重复变化才写盘并失效缓存', (t) => {
  const members = [{ uid: 'uid-a', id: 'sess-1' }, { uid: 'uid-a', id: 'sess-2' }];
  const expected = [{ lineageId: 'lineage-dup', uid: 'uid-a', id: 'sess-2' }];
  const warmRoot = autoCopyFixture(t, members, expected);
  assert.deepEqual(lib.readAutoCopyConfig(warmRoot).duplicates, expected);
  let io = countMetaIo(warmRoot, () => lib.normalizeAutoCopyLineages(warmRoot));
  assert.deepEqual([io.result, io.reads, io.renames], [false, 0, 0], '命中缓存无变化不读盘不写盘');
  lib.invalidateAutoCopyConfigCache(warmRoot);
  io = countMetaIo(warmRoot, () => lib.normalizeAutoCopyLineages(warmRoot));
  assert.deepEqual([io.result, io.reads, io.renames], [false, 1, 0], '冷缓存只解析一次且不写盘');
  const changeRoot = autoCopyFixture(t, members, []);
  io = countMetaIo(changeRoot, () => lib.normalizeAutoCopyLineages(changeRoot));
  assert.deepEqual([io.result, io.renames], [true, 1], '重复项变化才写盘');
  const saved = JSON.parse(fs.readFileSync(path.join(changeRoot, 'meta.json'), 'utf8'));
  assert.deepEqual(saved.autoCopy.duplicates, expected);
  assert.deepEqual(lib.readAutoCopyConfig(changeRoot).duplicates, expected, '写入后缓存失效');
  assert.equal(lib.normalizeAutoCopyLineages(changeRoot), false, '再次正常化无变化');
});
