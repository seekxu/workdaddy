'use strict';
// 会话删除隔离搬运容错：占用跳过、错误分类、跨分区残留与事务/daemon 接线。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const quarantine = require('../../session-quarantine.js');
const ops = require('../../session-ops.js');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-delete-' + label + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedSession(dataRoot, id) {
  const project = path.join(dataRoot, 'projects', 'p1');
  const sessionDir = path.join(dataRoot, 'workspace', 'sessions', id);
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(project, id + '.jsonl'), 'body');
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), '{}');
  return { project, sessionDir };
}

async function withPatchedFs(patches, fn) {
  const originals = {};
  for (const key of Object.keys(patches)) originals[key] = fs[key];
  Object.assign(fs, patches);
  try { return await fn(); } finally { Object.assign(fs, originals); }
}

function failRename(targets, code, message) {
  const list = (Array.isArray(targets) ? targets : [targets]).map((item) => path.resolve(String(item)));
  const original = fs.renameSync;
  return {
    renameSync(from) {
      if (!list.includes(path.resolve(String(from)))) return original.apply(fs, arguments);
      const error = new Error(message || code);
      error.code = code;
      throw error;
    },
  };
}

test('隔离搬运：skipLocked 跳过占用文件，跨分区删源被占用时标记残留', async (t) => {
  const dataRoot = path.join(tempDir(t, 'root'), 'data');
  const dest = path.join(tempDir(t, 'dest'), 'quarantine');
  const id = 'session-lock-0001';
  const { project, sessionDir } = seedSession(dataRoot, id);
  const locked = path.join(project, id + '.jsonl');
  const skipped = [];
  const moved = await withPatchedFs(failRename(locked, 'EBUSY', 'resource busy'),
    () => quarantine.quarantineSessionFiles(dataRoot, id, dest, { skipLocked: true, onSkip: (info) => skipped.push(info) }));
  assert.equal(fs.existsSync(locked), true, '被占用文件留在原位');
  assert.equal(fs.existsSync(sessionDir), false, '其余文件正常隔离');
  assert.equal(moved.some((relative) => relative.includes('workspace')), true);
  assert.deepEqual(skipped.map((info) => [info.code, info.partial]), [['EBUSY', false]]);

  const exRoot = path.join(tempDir(t, 'exdev-root'), 'data');
  const exDest = path.join(tempDir(t, 'exdev-dest'), 'quarantine');
  const exId = 'session-exdev-0001';
  const exProject = path.join(exRoot, 'projects', 'p1');
  fs.mkdirSync(exProject, { recursive: true });
  const exSource = path.join(exProject, exId + '.jsonl');
  fs.writeFileSync(exSource, 'body');
  const originalRm = fs.rmSync;
  const exSkipped = [];
  const exMoved = await withPatchedFs({
    ...failRename(exSource, 'EXDEV', 'cross-device'),
    rmSync(target, options) {
      if (path.resolve(String(target)) === path.resolve(exSource)) {
        const error = new Error('file busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalRm.call(fs, target, options);
    },
  }, () => quarantine.quarantineSessionFiles(exRoot, exId, exDest, { skipLocked: true, onSkip: (info) => exSkipped.push(info) }));
  assert.equal(exMoved.length, 1);
  assert.deepEqual(exSkipped.map((info) => info.partial), [true], '隔离区已有完整副本');
  assert.equal(fs.existsSync(path.join(exDest, 'projects', 'p1', exId + '.jsonl')), true, '完整副本保留');
});
test('隔离错误分类：默认占用抛出，ENOENT 按不存在跳过，其它错误仍抛出', async (t) => {
  const dataRoot = path.join(tempDir(t, 'err-root'), 'data');
  const dest = path.join(tempDir(t, 'err-dest'), 'quarantine');
  const id = 'session-err-0001';
  const project = path.join(dataRoot, 'projects', 'p1');
  fs.mkdirSync(project, { recursive: true });
  const source = path.join(project, id + '.jsonl');
  fs.writeFileSync(source, 'body');
  await assert.rejects(
    withPatchedFs(failRename(source, 'EBUSY', 'resource busy'), () => quarantine.quarantineSessionFiles(dataRoot, id, dest)),
    (error) => error && error.code === 'EBUSY'
  );
  const enoent = await withPatchedFs(failRename(source, 'ENOENT', 'gone'),
    () => quarantine.quarantineSessionFiles(dataRoot, id, dest, { skipLocked: true }));
  assert.deepEqual(enoent, []);
  fs.writeFileSync(source, 'body');
  await assert.rejects(
    withPatchedFs(failRename(source, 'EIO', 'io error'), () => quarantine.quarantineSessionFiles(dataRoot, id, dest, { skipLocked: true })),
    /io error/
  );
});
test('事务搬运：全部文件被占用时清理空日志与空隔离目录，不触发回滚', async (t) => {
  const dataRoot = path.join(tempDir(t, 'stage-root'), 'data');
  const dir = tempDir(t, 'stage-ops');
  const id = 'session-stage-0001';
  const { project } = seedSession(dataRoot, id);
  const op = ops.createOperation({ dataDir: dir, kind: 'delete', title: '删除', retainMs: 3600000 });
  op.beginApply();
  op.recordRows('sessions', [{ id, user_id: 'u1' }]);
  let skipped = 0;
  const staged = await withPatchedFs(
    failRename([path.join(project, id + '.jsonl'), path.join(dataRoot, 'workspace', 'sessions', id)], 'EBUSY', 'file busy'),
    () => op.stageSessionFiles(id, (sessionId, target) => quarantine.quarantineSessionFiles(dataRoot, sessionId, target, {
      skipLocked: true, onSkip: () => { skipped += 1; },
    }))
  );
  assert.equal(skipped, 2);
  assert.deepEqual(staged, { dir: '', moved: 0 });
  assert.equal(op.journal().entries.some((entry) => entry.t === 'files-out'), false, '无搬迁项不能留下 files-out');
  assert.equal(fs.readdirSync(path.join(ops.opsDir(dir), 'quarantine', op.id)).length, 0, '空隔离目录被清理');
  assert.equal((await op.rollback({ deleteRows: async () => {} })).ok, true, '不因占用触发整单回滚');
});

