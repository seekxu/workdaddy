'use strict';
// 共享池归属迁移记账：改 user_id 的同时落账与待记账意图，失败可核对补记。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createCreditUsageStore } = require('../../credit-usage-store.js');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker), end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start > 0 && end > start, '源码切片必须可定位: ' + startMarker);
  return daemonSource.slice(start, end);
}
const pendingSource = extract('function ownershipAccountingDir()', '// CodeDaddy 的共享池迁移：会话行在 catalog 的 conversations 表');
const migrationSource = extract("async function migrateCodeBuddyPoolOwnership(target, reason = 'shared-pool') {", '// 归属迁移必须串行');
const recordSource = extract('async function recordSessionOwnershipTransfer(rows, targetUid, at, reason, options = {}) {', '// 旧版本的共享池迁移直接改写');

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-pending-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId: 'codedaddy-cn' });
  let failLedgerOnce = options.failLedgerOnce === true;
  const ledger = {
    recordOwnershipTransfer: (...args) => { if (failLedgerOnce) { failLedgerOnce = false; throw new Error('ledger write failed'); } return store.recordOwnershipTransfer(...args); },
    listOwnerPeriods: (...args) => store.listOwnerPeriods(...args) };
  const state = new Map((options.rows || []).map((row) => [row.id, { ...row }]));
  const adopted = [], indexed = []; let runs = 0;
  const context = {
    path, fs, crypto, DATA_DIR: root, PROFILE: { name: 'CodeDaddy', kind: 'codebuddy' }, CREDIT_USAGE_STORE: ledger, log: () => {},
    sqlPlaceholders: (values) => values.map(() => '?').join(','), id: (value) => String(value || ''),
    sqliteQuery: async (sql, params) => {
      const values = [...state.values()].map(({ id, user_id }) => ({ id, user_id }));
      if (/WHERE deleted_at IS NULL;\s*$/.test(sql) && !params) return values;
      const ids = new Set((params || []).map(String)); return values.filter((row) => ids.has(String(row.id)));
    },
    sqliteRun: async (_sql, params) => {
      runs++; const target = params[0];
      const apply = () => { let changes = 0; for (const id of params.slice(1)) { const row = state.get(String(id)); if (row) { row.user_id = target; changes++; } } return changes; };
      if (options.commitThenThrowAt === runs || options.unknownThenThrowAt === runs) {
        apply();
        const error = Object.assign(new Error('commit failed after write'), { code: options.unknownThenThrowAt === runs ? 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED' : 'CODEBUDDY_MIGRATION_FAILED' });
        if (options.commitThenThrowAt === runs) error.outcomes = params.slice(1).map((id) => ({ id: String(id), status: 'committed' }));
        throw error;
      }
      if (options.failAt === runs) throw new Error('rename failed');
      return { changes: apply() };
    },
    codeBuddyFiles: { inspectMigration: () => ({ recoveryRequired: false }), recoverMigrations: async () => {} },
    adoptAutoCopySessions: (_dir, _target, ids) => adopted.push([...ids]),
    SESSION_SEARCH: { initialize: async () => {}, adoptOwner: (ids) => indexed.push([...ids]) },
  };
  context.globalThis = context; vm.createContext(context);
  vm.runInContext([pendingSource, migrationSource, recordSource].join('\n'), context);
  return { root, state, store, adopted, indexed, context };
}

const pendingFiles = (root) => { try { return fs.readdirSync(path.join(root, 'ownership-accounting')).filter((name) => name.endsWith('.json')); } catch (_) { return []; } };
const makeRows = (count) => Array.from({ length: count }, (_, index) => ({ id: 's' + index, user_id: 'old', deleted_at: null }));
const writePending = (root, name, payload) => { const dir = path.join(root, 'ownership-accounting'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), JSON.stringify(payload)); };

test('每批改完立刻记账并同步 lineage 与检索，失败批不记账不留意图', async (t) => {
  const many = makeRows(45);
  const committedIds = many.slice(0, 40).map((row) => row.id);
  const failed = fixture(t, { rows: many, failAt: 2 });
  const before = Date.now(); await assert.rejects(() => failed.context.migrateCodeBuddyPoolOwnership('new', 'test'), /rename failed/);
  const done = await failed.store.listOwnerPeriods(committedIds);
  assert.equal(done.size, 40, '第一批已提交必须有归属段');
  for (const row of many.slice(0, 40)) {
    const list = done.get(row.id); assert.deepEqual([list[0].uid, list[0].toAt, list[0].fromAt >= before], ['new', null, true], row.id);
  }
  assert.deepEqual([(await failed.store.listOwnerPeriods(many.slice(40).map((row) => row.id))).size, pendingFiles(failed.root)], [0, []], '失败批整批回滚且清掉意图');
  assert.deepEqual([failed.adopted, failed.indexed], [[committedIds], [committedIds]], '只把提交成功的会话交给 lineage 与检索');
  const ok = fixture(t, { rows: many }); await ok.context.migrateCodeBuddyPoolOwnership('new', 'test');
  assert.deepEqual([ok.adopted.length, ok.adopted[0].length, ok.indexed[0].length], [1, 45, 45], '全部成功时 45 条都换归属');
});

test('账本失败保留意图且不阻断归属同步，下次结算补记；数据库未提交则清意图', async (t) => {
  const code = fixture(t, { rows: makeRows(3), failLedgerOnce: true });
  await assert.rejects(() => code.context.migrateCodeBuddyPoolOwnership('new', 'test'), /ledger write failed/);
  assert.deepEqual([code.adopted, code.indexed, pendingFiles(code.root).length], [[['s0', 's1', 's2']], [['s0', 's1', 's2']], 1], '账本失败仍同步归属并保留意图');

  const wbRows = [{ id: 'a', user_id: 'old', deleted_at: null }]; const failedCommit = fixture(t, { rows: wbRows });
  await assert.rejects(() => failedCommit.context.commitSessionOwnershipTransfer([{ id: 'a', uid: 'old' }], 'new', Date.now(), 'test',
    async () => { throw new Error('db commit failed'); }), /db commit failed/);
  assert.deepEqual([failedCommit.state.get('a').user_id, pendingFiles(failedCommit.root)], ['old', []], '数据库未提交时意图必须清掉');

  const at = Date.now() - 1000; const ledgerFail = fixture(t, { rows: wbRows, failLedgerOnce: true });
  await assert.rejects(() => ledgerFail.context.commitSessionOwnershipTransfer([{ id: 'a', uid: 'old' }], 'new', at, 'test',
    async () => { ledgerFail.state.get('a').user_id = 'new'; }), /ledger write failed/);
  assert.deepEqual([ledgerFail.state.get('a').user_id, pendingFiles(ledgerFail.root).length], ['new', 1], '库已提交时账本失败保留可补记证据');
  const settled = await ledgerFail.context.settlePendingOwnershipAccounting('startup');
  assert.deepEqual([settled.settled, pendingFiles(ledgerFail.root)], [1, []], '下次结算补记并删除意图');
  const periods = await ledgerFail.store.listOwnerPeriods(['a']);
  assert.deepEqual([periods.get('a')[0].uid, periods.get('a')[0].fromAt], ['new', at], '补记使用当时时间');
});

test('提交后抛错携带 committed outcomes 时直接记账，结果未知保留意图', async (t) => {
  const rows = makeRows(2), committed = fixture(t, { rows, commitThenThrowAt: 1 });
  await assert.rejects(() => committed.context.migrateCodeBuddyPoolOwnership('new', 'test'), /commit failed after write/);
  assert.deepEqual([(await committed.store.listOwnerPeriods(['s0', 's1'])).size, committed.adopted, committed.indexed, pendingFiles(committed.root)],
    [2, [['s0', 's1']], [['s0', 's1']], []], '已提交行必须记账并同步归属');

  const unknown = fixture(t, { rows, unknownThenThrowAt: 1 });
  await assert.rejects(() => unknown.context.migrateCodeBuddyPoolOwnership('new', 'test'), /commit failed after write/);
  assert.equal(pendingFiles(unknown.root).length, 1, '未知结果保留意图等后续核对');
});

test('重试补偿已改账号但归属未同步的会话，无归属账号不迁移', async (t) => {
  const retry = fixture(t, { rows: [{ id: 'already', user_id: 'new', deleted_at: null }, { id: 'fresh', user_id: 'old', deleted_at: null }] });
  const result = await retry.context.migrateCodeBuddyPoolOwnership('new', 'test');
  assert.deepEqual([result.sessions, retry.adopted, retry.indexed], [1, [['fresh', 'already']], [['fresh', 'already']]], '补偿已提交但未同步归属的会话');

  const ghost = fixture(t, { rows: [{ id: 'keep', user_id: 'old', deleted_at: null }, { id: 'ghost', user_id: '', deleted_at: null }] });
  const ghostResult = await ghost.context.migrateCodeBuddyPoolOwnership('new', 'test');
  assert.deepEqual([ghost.state.get('keep').user_id, ghost.state.get('ghost').user_id, ghostResult.sessions, ghost.adopted[0]], ['new', '', 1, ['keep']], '无归属账号的行保持原样');
  assert.equal((await ghost.store.listOwnerPeriods(['keep'])).get('keep').length, 1);
});

test('待记账意图结算：证据不足或已有更晚段时丢弃', async (t) => {
  const first = fixture(t, { rows: [{ id: 'a', user_id: 'new', deleted_at: null }, { id: 'b', user_id: 'old', deleted_at: null }] });
  const at = Date.now() - 60000;
  writePending(first.root, at + '-x.json', { targetUid: 'new', at, reason: 'test', rows: [{ id: 'a', uid: 'old' }, { id: 'b', uid: 'old' }] });
  const result = await first.context.settlePendingOwnershipAccounting('startup');
  assert.deepEqual([result.settled, result.dropped, pendingFiles(first.root)], [1, 1, []], '当前已是目标账号可补记，未变则丢弃');
  const periods = await first.store.listOwnerPeriods(['a']);
  assert.deepEqual(periods.get('a').map((item) => [item.uid, item.fromAt, item.toAt]), [['new', at, null]], '补记必须用当时记下的时间');
  assert.equal((await first.store.listOwnerPeriods(['b'])).size, 0);

  const later = fixture(t, { rows: [{ id: 'a', user_id: 'new', deleted_at: null }] });
  await later.store.recordOwnershipTransfer({ rows: [{ id: 'a', uid: 'x' }], targetUid: 'other', at: at + 1000 });
  writePending(later.root, at + '-y.json', { targetUid: 'new', at, reason: 'test', rows: [{ id: 'a', uid: 'old' }] });
  const dropped = await later.context.settlePendingOwnershipAccounting('startup');
  assert.deepEqual([dropped.settled, dropped.dropped], [0, 1], 'at 之后已有转移时补记丢弃');
  const kept = (await later.store.listOwnerPeriods(['a'])).get('a');
  assert.deepEqual(kept.map((item) => [item.uid, item.fromAt]), [['other', at + 1000]], '账本保持原样');
});
