'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { writeSessionBusChanges, reconcileSessionMigrations } = require('../../codebuddy-native');
const { createCodeBuddyFiles } = require('../../codebuddy-files');
const { createCodeBuddySessionStore } = require('../../codebuddy-session-store');
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = createCodeBuddyFiles({ root, sync: {}, journalPath: path.join(root, 'state', 'migration.json'), ...options });
  const hash = crypto.createHash('md5').update(path.normalize(path.join(root, 'workspace'))).digest('hex'), oldBase = path.join(root, 'old', 'CodeBuddyIDE', 'old'), workspace = path.join(oldBase, 'history', hash);
  for (const id of ['one', 'two']) {
    files.register({ id, user_id: 'old', cwd: path.join(root, 'workspace') });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'index.json'), JSON.stringify({ conversations: [{ id, name: id }], current: id }));
    for (const dir of [path.join(workspace, id), path.join(oldBase, 'plan-task', id), path.join(oldBase, 'check-point', id), path.join(oldBase, 'file-tree', id)]) {
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'body.json'), JSON.stringify({ id, owner: 'old' }));
    }
  }
  const change = (id) => ({ id, before: { userId: 'old', cwd: path.join(root, 'workspace') }, after: { userId: 'new', cwd: path.join(root, 'workspace') } });
  const dirFor = (user, id) => path.join(root, user, 'CodeBuddyIDE', user, 'history', hash, id), indexFor = (user) => path.join(root, user, 'CodeBuddyIDE', user, 'history', hash, 'index.json');
  return { root, files, change, dirFor, indexFor };
}
function catalogFor(rows, options = {}) {
  const state = new Map(rows.map((row) => [row.id, { ...row }])); let calls = 0;
  const run = async (_sql, params) => {
    if (options.failAt === ++calls) throw new Error('disk failure');
    const row = state.get(params[2]);
    if (!row || row.deleted_at != null) return { changes: 0 };
    row.user_id = params[0]; return { changes: 1 };
  };
  const catalog = {
    db: { all: async () => [...state.values()].map((row) => ({ ...row })) }, getVersion: async () => 1,
    withImmediateTransaction: async (fn) => {
      const copy = new Map([...state].map(([id, row]) => [id, { ...row }]));
      try {
        const result = await fn({ run });
        if (options.partialCommit) for (const [id, row] of copy) if (state.get(id).user_id !== row.user_id) state.set(id, row);
        return result;
      } catch (error) { if (!options.partialCommit) { state.clear(); for (const [id, row] of copy) state.set(id, row); } throw error; }
    },
  };
  return { state, service: { catalog: async () => catalog, broadcastCatalogInvalidation() {}, _runtimeOverlay: null } };
}
test('catalog 写入结果按重新读取分类，部分提交不回滚已提交项', async () => {
  const change = (id) => ({ id, before: { userId: 'old' }, after: { userId: 'new' } }), row = (id) => ({ id, user_id: 'old', deleted_at: null });
  const failed = catalogFor([row('one')], { failAt: 1 }), failResult = await writeSessionBusChanges.call(failed.service, [change('one')]);
  assert.deepEqual([failResult.migrationError, failResult.outcomes], [true, [{ id: 'one', status: 'not_committed' }]]);
  const ok = catalogFor([row('one')]), okResult = await writeSessionBusChanges.call(ok.service, [change('one')]);
  assert.deepEqual(okResult.outcomes, [{ id: 'one', status: 'committed' }]);
  assert.equal(ok.state.get('one').user_id, 'new'); assert.deepEqual(await reconcileSessionMigrations.call(ok.service, [{ id: 'one', fromUserId: 'old', userId: 'new' }]), [{ id: 'one', status: 'committed' }]);
  const partial = catalogFor([row('one'), row('two')], { partialCommit: true, failAt: 2 }), partialResult = await writeSessionBusChanges.call(partial.service, [change('one'), change('two')]);
  assert.deepEqual(partialResult.outcomes, [{ id: 'one', status: 'committed' }, { id: 'two', status: 'not_committed' }]);
  assert.deepEqual([partial.state.get('one').user_id, partial.state.get('two').user_id], ['new', 'old']);
});
test('文件阶段批量失败在 catalog 写入前完整回滚', async (t) => {
  const { files, change, dirFor } = fixture(t); fs.mkdirSync(dirFor('new', 'two'), { recursive: true });
  await assert.rejects(files.commit([change('one'), change('two')], async () => { throw new Error('must not write'); }));
  for (const id of ['one', 'two']) assert.equal(fs.existsSync(dirFor('old', id)), true, id);
  assert.equal(fs.existsSync(files.journalPath), false);
});
test('CDP 超时不盲目回滚，恢复已提交数据且不重复搬移', async (t) => {
  const { files, change, dirFor } = fixture(t), timeout = async () => { throw new Error('CodeBuddy 主进程请求超时'); }, recoveryRequired = (error) => error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED';
  await assert.rejects(files.commit([change('one')], timeout), recoveryRequired);
  assert.deepEqual([fs.existsSync(files.journalPath), files.inspectMigration().outcomes, files.inspectMigration().recoveryRequired, fs.existsSync(dirFor('new', 'one'))],
    [true, [{ id: 'one', status: 'unknown' }], true, true]);
  await assert.rejects(files.commit([change('one')], async () => ({ changed: 1 })), recoveryRequired);
  const recovered = await files.recoverMigrations(async (records) => {
    assert.deepEqual(records, [{ id: 'one', userId: 'new', fromUserId: 'old' }]);
    return records.map((record) => ({ id: record.id, status: 'committed' }));
  });
  assert.deepEqual([recovered.recovered, fs.existsSync(files.journalPath), files.inspectMigration().recoveryRequired], [1, false, false]);
  await files.recoverMigrations(async () => { throw new Error('should not run'); });
});
test('未提交会话恢复原目录，已提交会话保留', async (t) => {
  const first = fixture(t);
  await assert.rejects(first.files.commit([first.change('one')], async () => ({
    changed: 0, migrationError: true, outcomes: [{ id: 'one', status: 'not_committed' }],
  })), (error) => error.code === 'CODEBUDDY_MIGRATION_FAILED');
  assert.deepEqual([fs.existsSync(first.dirFor('old', 'one')), fs.existsSync(first.files.journalPath)], [true, false]);
  const mixed = fixture(t); await assert.rejects(mixed.files.commit([mixed.change('one'), mixed.change('two')], async () => ({
    changed: 0, migrationError: true, outcomes: [{ id: 'one', status: 'committed' }, { id: 'two', status: 'not_committed' }],
  })), (error) => error.code === 'CODEBUDDY_MIGRATION_FAILED');
  assert.deepEqual([fs.existsSync(mixed.dirFor('new', 'one')), fs.existsSync(mixed.dirFor('old', 'two')), fs.existsSync(mixed.files.journalPath)], [true, true, false]);
});
test('会话存储拒绝未知或部分迁移结果，不确认写入', async () => {
  for (const saved of [{ changed: 0, migrationError: true, outcomes: [{ id: 'one', status: 'unknown' }] }, { changed: 1, outcomes: [{ id: 'one', status: 'not_committed' }] }]) {
    const store = createCodeBuddySessionStore({
      readItems: async () => [{ key: 'session:one', value: JSON.stringify({ conversationId: 'one', userId: 'old' }) }], writeChanges: async () => saved,
    });
    await assert.rejects(store.run("UPDATE sessions SET user_id = 'new' WHERE id = 'one'"), /未确认|未完全确认/);
  }
});
test('老版会话服务按内存归属核对迁移结果，无文件搬移的未知迁移按未提交结算', async (t) => {
  const service = { _sessions: new Map([['one', { conversationId: 'one', userId: 'new' }], ['two', { conversationId: 'two', userId: 'old' }]]) };
  const outcomes = await reconcileSessionMigrations.call(service, [
    { id: 'one', userId: 'new', fromUserId: 'old' }, { id: 'two', userId: 'new', fromUserId: 'old' }, { id: 'gone', userId: 'new', fromUserId: 'old' },
  ]);
  assert.deepEqual(outcomes.map((item) => [item.id, item.status]), [['one', 'committed'], ['two', 'not_committed'], ['gone', 'not_committed']]);
  const { files, root, change } = fixture(t); fs.rmSync(path.join(root, 'old'), { recursive: true, force: true });
  await assert.rejects(files.commit([change('one')], async () => { throw new Error('CodeBuddy 主进程请求超时'); }),
    (error) => error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(files.journalPath), true);
  const recovered = await files.recoverMigrations(async (records) => records.map((record) => ({ id: record.id, status: 'unknown' })));
  assert.deepEqual([recovered.recovered, fs.existsSync(files.journalPath), files.inspectMigration().recoveryRequired], [1, false, false]);
});
test('索引锁：过期锁被回收，占用时等待或超时返回可重试错误', async (t) => {
  const staleFx = fixture(t), staleLock = staleFx.indexFor('old') + '.lock';
  fs.mkdirSync(staleLock);
  const old = new Date(Date.now() - 60 * 60 * 1000); fs.utimesSync(staleLock, old, old);
  assert.equal((await staleFx.files.commit([staleFx.change('one')], async () => ({ changed: 1 }))).changed, 1);
  const index = JSON.parse(fs.readFileSync(staleFx.indexFor('new'), 'utf8'));
  assert.deepEqual([fs.existsSync(staleFx.dirFor('new', 'one')), fs.existsSync(staleLock), index.conversations.some((item) => item.id === 'one')], [true, false, true], '过期锁被回收且索引发布会话');
  const waiting = fixture(t), waitLock = waiting.indexFor('old') + '.lock';
  fs.mkdirSync(waitLock);
  const timer = setTimeout(() => { try { fs.rmdirSync(waitLock); } catch (_) {} }, 400);
  t.after(() => { clearTimeout(timer); try { fs.rmdirSync(waitLock); } catch (_) {} });
  assert.deepEqual([(await waiting.files.commit([waiting.change('one')], async () => ({ changed: 1 }))).changed, fs.existsSync(waitLock)], [1, false]);
  const blocked = fixture(t, { indexLockTimeoutMs: 250, indexLockStaleMs: 60000 }), blockLock = blocked.indexFor('old') + '.lock';
  fs.mkdirSync(blockLock);
  t.after(() => fs.rmSync(blockLock, { recursive: true, force: true }));
  await assert.rejects(blocked.files.commit([blocked.change('one')], async () => ({ changed: 1 })),
    (error) => error.code === 'CODEBUDDY_INDEX_LOCKED' && /稍后重试/.test(error.message));
  assert.deepEqual([fs.existsSync(blocked.dirFor('old', 'one')), fs.existsSync(blocked.files.journalPath)], [true, false]);
});
