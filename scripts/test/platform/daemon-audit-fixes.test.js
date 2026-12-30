'use strict';

// daemon 关键行为锁：恢复会话结算、CodeDaddy 读取容错、官方删除核对、切号复核与稳定窗、正文对齐。
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const test = require('node:test'), vm = require('node:vm');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return daemonSource.slice(start, end);
}

function restoreSandbox(options = {}) {
  const block = extract("if (req.method === 'POST' && p === '/api/sessions/restore') {", '\n  // 应用主题：独立应用页面');
  const state = { runs: 0, cleared: [], released: [], order: [], responses: [] };
  const sandbox = {
    DATA_DIR: 'restore-sandbox',
    rows: options.rows || [{ id: 'sess-a', user_id: 'uid-a' }],
    changes: options.changes,
    codeBuddyFiles: options.codeBuddyFiles,
    log: () => {},
    json: (res, code, obj) => { state.responses.push({ code, obj: JSON.parse(JSON.stringify(obj)) }); },
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    normalizeSessionIdBatch: require('../../session-db.js').normalizeSessionIdBatch,
    SESSION_SEARCH: { clearRemoved() {}, scheduleSession() {} },
    assertSessionAccountIdentity: (uid) => uid,
    sqliteQuery: async (sql, params) => sandbox.rows.filter((row) => new Set(Array.from(params, String)).has(String(row.id))),
    sqliteRun: async () => { state.runs += 1; state.order.push('update'); if (sandbox.changes === undefined) return undefined; return { changes: sandbox.changes }; },
    clearAutoCopyDeletionExclusions: (dir, rows, opts) => { state.cleared.push({ ids: rows.map((r) => r.id), opts }); state.order.push('clear'); return rows.length; },
    releaseSessionDeletionLineage: (dir, uid, id) => { state.released.push({ uid, id }); return { released: true, lineageId: 'lineage-' + id, members: [] }; },
  };
  vm.createContext(sandbox);
  vm.runInContext('this.handle = function (req, res, p, readBody) {' + block + '\n};', sandbox);
  return { sandbox, state, run: async (body) => { await sandbox.handle({ method: 'POST' }, {}, '/api/sessions/restore', async () => body); return state.responses[state.responses.length - 1]; } };
}

test('恢复会话按真实影响行数结算，正文已清理的 CodeDaddy 会话拒绝恢复', async () => {
  const ok = restoreSandbox({ changes: 1 });
  const success = await ok.run({ ids: ['sess-a'] });
  assert.equal(success.code, 200);
  assert.equal(success.obj.restored, 1);
  assert.deepEqual(success.obj.releasedLineages, ['lineage-sess-a']);
  assert.deepEqual(ok.state.order, ['update', 'clear'], 'UPDATE 必须先落库再解除排除');
  assert.deepEqual(ok.state.released, [{ uid: 'uid-a', id: 'sess-a' }]);
  assert.equal(ok.state.cleared[0].opts.lineageWide, true);

  const none = restoreSandbox({ changes: 0 });
  const missing = await none.run({ ids: ['sess-a'] });
  assert.equal(missing.code, 404);
  assert.match(missing.obj.error, /会话不存在或未处于删除状态/);
  assert.deepEqual([none.state.runs, none.state.cleared.length, none.state.released.length], [1, 0, 0]);

  const legacy = restoreSandbox({ changes: undefined });
  const fallback = await legacy.run({ ids: ['sess-a'] });
  assert.equal(fallback.code, 200);
  assert.equal(fallback.obj.restored, 1, '不支持 changes 的存储层回退 SELECT 命中数');

  const rows = [{ id: 'sess-a', user_id: 'uid-a', cwd: 'E:/ws' }];
  const refused = restoreSandbox({ rows, changes: 1, codeBuddyFiles: { hasContent: () => false } });
  const conflict = await refused.run({ ids: ['sess-a'] });
  assert.equal(conflict.code, 409);
  assert.match(conflict.obj.error, /会话正文已随删除清理/);
  assert.deepEqual([refused.state.runs, refused.state.cleared.length, refused.state.released.length], [0, 0, 0]);
  assert.equal((await restoreSandbox({ rows, changes: 1, codeBuddyFiles: { hasContent: () => true } }).run({ ids: ['sess-a'] })).code, 200);
});

function readItemsSandbox(items) {
  const block = extract('readItems: async () => {', '\n  writeChanges: async changes => {');
  const draftFilter = extract('async function hideCodeBuddyDraftSessions(', '\nconst CODEBUDDY_SESSIONS');
  const state = { registered: [], logs: [] };
  const sandbox = {
    codeBuddyNative: { sessionItems: async () => items },
    codeBuddyFiles: {
      register: (record) => state.registered.push({ id: record.id, user_id: record.user_id, cwd: record.cwd }),
      sessionSizes: async (ids) => new Map(ids.map((id) => [id, 0])),
    },
    PROFILE: { capabilities: { hideEmptyDraftSessions: false } },
    log: (line) => state.logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(draftFilter, sandbox);
  vm.runInContext('this.readItems = ({ ' + block + '\n}).readItems;', sandbox);
  return { sandbox, state };
}

test('CodeDaddy 会话列表逐条容错，坏 JSON 跳过而整体失败上抛', async () => {
  const items = [
    { id: 'good', value: JSON.stringify({ conversationId: 'c-1', userId: 'uid-a', cwd: '/workspace/a' }) },
    { id: 'broken', value: '{"conversationId":"c-2","userId":' },
  ];
  const { sandbox, state } = readItemsSandbox(items);
  assert.equal(await sandbox.readItems(), items, '原始 items 必须原样交给上层写库');
  assert.deepEqual(state.registered, [{ id: 'c-1', user_id: 'uid-a', cwd: '/workspace/a' }]);
  assert.ok(state.logs.some((line) => /跳过无法解析的会话记录: broken/.test(line)));
  assert.ok(state.logs.some((line) => /共跳过 1 条坏记录/.test(line)));

  const broken = readItemsSandbox(items);
  broken.sandbox.codeBuddyNative.sessionItems = async () => { throw new Error('native service down'); };
  await assert.rejects(() => broken.sandbox.readItems(), /native service down/);
  assert.deepEqual(broken.state.registered, []);
});

function reconcileSandbox(options) {
  const block = extract('async function reconcileOfficialSessionDeletions() {', '\n// Thin wrapper');
  const state = { queries: [], runs: [], pages: 0, deleted: [], recorded: [], cleared: [] };
  const sandbox = {
    DATA_DIR: 'reconcile-sandbox',
    config: options.config,
    log: () => {},
    sharedSessionPoolEnabled: () => false,
    readAutoCopyConfig: () => sandbox.config,
    sqlPlaceholders: (values) => values.map(() => '?').join(','),
    sqliteQuery: async (sql, params) => {
      state.queries.push({ sql, params: Array.from(params || []) });
      if (sql.includes('deleted_at IS NOT NULL')) {
        state.pages += 1;
        return state.pages === 1 ? options.firstPage : (state.pages === 2 ? (options.nextPage || []) : []);
      }
      if (sql.includes('deleted_at IS NULL') && sql.includes('id IN (')) {
        return sql.includes('COALESCE') ? (options.liveCopies || []) : (options.restoreCandidates || []);
      }
      return [];
    },
    sqliteRun: async (sql, params) => { state.runs.push({ sql, params: Array.from(params || []) }); },
    deleteSessionCopiesTransactional: async (rows) => { const copied = Array.from(rows || [], (r) => ({ id: r.id, user_id: r.user_id })); state.deleted.push({ rows: copied }); return { deleted: copied.length, filesRemoved: 0, rulesRemoved: 0 }; },
    recordSessionDeletion: (dir, rows, opts) => { state.recorded.push({ rows: Array.from(rows || [], (r) => ({ id: r.id, user_id: r.user_id })), options: JSON.parse(JSON.stringify(opts || {})) }); return rows.length; },
    clearAutoCopyDeletionExclusions: (dir, rows, opts) => { state.cleared.push({ rows: Array.from(rows || [], (r) => ({ id: r.id, user_id: r.user_id })), options: JSON.parse(JSON.stringify(opts || {})) }); return rows.length; },
    invalidateSessionSize: () => {},
    SESSION_SEARCH: { removeSession() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.reconcile = reconcileOfficialSessionDeletions;', sandbox);
  return { sandbox, state };
}

test('官方删除核对按游标分页取空，并按 uid+id 判断副本归属', async () => {
  const pageSize = Number((/const DELETION_PAGE_SIZE = (\d+);/.exec(daemonSource) || [])[1]);
  assert.ok(pageSize > 0, '必须能读到 DELETION_PAGE_SIZE');
  const filler = Array.from({ length: pageSize }, (_, i) => ({ id: 'filler-' + i, user_id: 'uid-f', deleted_at: 900000 - i }));
  const last = filler[filler.length - 1];
  const config = {
    allSessions: true,
    sessions: { 'lineage-shared': { enabled: true, members: [{ uid: 'uid-a', id: 'sess-del' }, { uid: 'uid-b', id: 'sess-live' }], excludedUids: [] } },
    sessionIndex: { 'uid-a': { 'sess-del': 'lineage-shared' } }, workspaces: {}, copies: {},
  };
  const page = reconcileSandbox({ config, firstPage: filler, nextPage: [{ id: 'sess-del', user_id: 'uid-a', deleted_at: 100 }], liveCopies: [{ id: 'sess-live', user_id: 'uid-b' }] });
  const result = await page.sandbox.reconcile();
  assert.equal(page.state.pages, 2, '第一页满页时必须继续翻页');
  assert.deepEqual(page.state.queries[0].params, []);
  assert.deepEqual(page.state.queries[1].params, [last.deleted_at, last.deleted_at, last.id], '游标来自上一页最后一行');
  assert.equal(result.deleted, 1);
  assert.deepEqual(page.state.deleted[0].rows, [{ id: 'sess-live', user_id: 'uid-b' }]);
  assert.deepEqual(page.state.recorded[0].options, { preserveMembers: true, excludeLineageMembers: true });

  const shared = {
    allSessions: true,
    sessions: { 'lineage-shared': { enabled: true, members: [{ uid: 'uid-a', id: 'sess-x' }, { uid: 'uid-b', id: 'sess-x' }], excludedUids: ['uid-a'] } },
    sessionIndex: { 'uid-a': { 'sess-x': 'lineage-shared' } }, workspaces: {}, copies: {},
  };
  const composite = reconcileSandbox({
    config: shared,
    firstPage: [{ id: 'sess-x', user_id: 'uid-a', deleted_at: 100 }],
    liveCopies: [{ id: 'sess-x', user_id: 'uid-a' }, { id: 'sess-x', user_id: 'uid-b' }],
    restoreCandidates: [{ id: 'sess-x', user_id: 'uid-a' }, { id: 'sess-x', user_id: 'uid-b' }],
  });
  const second = await composite.sandbox.reconcile();
  assert.equal(second.deleted, 1);
  assert.deepEqual(composite.state.deleted[0].rows, [{ id: 'sess-x', user_id: 'uid-b' }], '同一物理 id 在另一账号仍必须被删');
  assert.deepEqual(composite.state.cleared[0].rows, [{ id: 'sess-x', user_id: 'uid-a' }]);
  assert.equal(composite.state.cleared[0].options.lineageWide, true);
});

test('排除优先与归属歧义 409', () => {
  const copyBody = extract('async function copySessionRecord(src, targetUid, options = {}) {', '\n}\n');
  const excludeAt = copyBody.indexOf('const targetExcluded = options.auto && isAutoCopyTargetExcluded(DATA_DIR, lineageId, targetUid);');
  assert.ok(excludeAt > 0, '必须显式计算 targetExcluded');
  assert.ok(copyBody.indexOf('if (!candidates.length && (!mapping || !mapping.targetId) && sourceRow.cwd)') > excludeAt, '排除判断必须早于恢复探测');
  assert.ok(copyBody.indexOf('const readAndRepairSnapshot') > excludeAt, '排除判断必须早于快照复制');
  assert.match(copyBody, /return \{ status: 'skipped', reason: 'target-excluded'/);
  const requested = extract('const requestedRow = requested.has(String(row.id || \'\'));', 'const lineageId = rules.allLineages && rules.allLineages[String(row.id)];');
  assert.ok(requested.indexOf('if (lineageId && targetExcludedLineages.has(String(lineageId))) continue;') < requested.indexOf('dirtyRows.push(row)'));

  const { createSessionAccountResolver } = require('../../account-identity.js');
  const resolver = createSessionAccountResolver([{ uid: 'wdent-a', rawUid: 'raw-shared' }, { uid: 'wdent-b', rawUid: 'raw-shared' }]);
  let ambiguity = null;
  try { resolver.assertUnambiguous('raw-shared'); } catch (error) { ambiguity = error; }
  const failure = extract("if (e && e.code === '" + ambiguity.code + "') {", 'return json(res, unavailable ? 503 : 500, failure);');
  assert.match(failure, /return json\(res, 409, \{/);
  assert.match(failure, /code: e\.code,/);
  assert.ok(failure.includes("error: '" + ambiguity.message + "'"));
  assert.match(failure, /if \(e && e\.code\) failure\.code = e\.code;/);
});

function verifySwitchSandbox() {
  const block = extract('async function verifySwitchAccountInRenderer(acct) {', '\n// 切号后的共享池归属迁移');
  const state = { logs: [] };
  const sandbox = {
    invalidateCurrentAccountCache: () => {},
    currentAccount: () => state.currentAccount || null,
    accountIdentity: (value) => String((value && value.uid) || ''),
    log: (line) => state.logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.verify = verifySwitchAccountInRenderer;', sandbox);
  return { sandbox, state };
}

test('切号复核按登录文件确认目标账号', async () => {
  const matched = verifySwitchSandbox();
  matched.state.currentAccount = { uid: 'uid-new' };
  await matched.sandbox.verify({ uid: 'uid-new' });
  assert.ok(matched.state.logs.some((line) => /登录文件已确认目标账号/.test(line)));

  const mismatch = verifySwitchSandbox();
  mismatch.state.currentAccount = { uid: 'uid-old' };
  await mismatch.sandbox.verify({ uid: 'uid-new' });
  assert.ok(mismatch.state.logs.some((line) => /登录文件未确认目标账号/.test(line)));

  const skipped = verifySwitchSandbox();
  await skipped.sandbox.verify({ uid: '' });
  assert.equal(skipped.state.logs.length, 0);
});

function switchStabilitySandbox(readSequence) {
  const block = extract('const CODEBUDDY_SWITCH_STABLE_DELAYS_MS = [500, 600, 900];', 'async function switchAccountForProfile(uid, options = {}) {');
  const state = { reads: 0, replaces: 0, backups: 0, logs: [] };
  const sandbox = {
    log: (line) => state.logs.push(line),
    accountIdentity: (value) => String((value && value.uid) || ''),
    backupCurrent: () => { state.backups += 1; },
    setTimeout: (fn) => setImmediate(fn),
    DATA_DIR: 'test-data',
    codeBuddyNative: {
      read: async () => ({ account: { uid: readSequence[Math.min(state.reads++, readSequence.length - 1)] } }),
      replace: async (session) => { state.replaces += 1; return { uid: session.account.uid }; },
    },
    syncCodeBuddyAuth: async () => ({ account: { uid: sandbox.syncUid || readSequence[readSequence.length - 1] } }),
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.ensure = ensureCodeBuddySwitchStable;', sandbox);
  return { sandbox, state };
}

test('切号稳定窗只重写有限次，用户新登录的其他账号绝不被覆盖', async () => {
  const session = { account: { uid: 'uid-new' }, auth: { accessToken: 'token' } };
  const rewritten = switchStabilitySandbox(['uid-new', 'uid-new', 'uid-old', 'uid-new', 'uid-new', 'uid-new', 'uid-new']);
  const final = await rewritten.sandbox.ensure(session, 'uid-new', { previousUid: 'uid-old' });
  assert.equal(final.account.uid, 'uid-new');
  assert.equal(rewritten.state.replaces, 1, '读到宿主回写的切号前账号时重写一次');
  assert.equal(rewritten.state.backups, 1);
  assert.equal(rewritten.state.reads, 6, '重写后重新观察完整稳定窗');
  assert.ok(rewritten.state.logs.some((line) => /登录态被宿主回写为 uid-old/.test(line)));

  const stuck = switchStabilitySandbox(['uid-old']);
  stuck.sandbox.syncUid = 'uid-new';
  await assert.rejects(stuck.sandbox.ensure(session, 'uid-new', { previousUid: 'uid-old' }), /反复回写为其他账号/);
  assert.equal(stuck.state.replaces, 2, '最多只允许重写两次');

  const other = switchStabilitySandbox(['uid-other']);
  await assert.rejects(other.sandbox.ensure(session, 'uid-new', { previousUid: 'uid-old' }), /检测到切换期间登录了其他账号/);
  assert.equal(other.state.replaces, 0);
  const scoped = switchStabilitySandbox(['uid-new', 'uid-other']);
  await assert.rejects(scoped.sandbox.ensure(session, 'uid-new', { previousUid: 'uid-old', allowCorrect: false }), /账号范围任务发现登录态变为其他账号/);
  assert.equal(scoped.state.replaces, 0);
});

function watchSandbox(updateState, expired) {
  const block = extract('function watchApplyOutcome(attemptId, applyLogPath) {', '\n// 安装脚本越过统一截止时间');
  const timers = [], cleared = [];
  const sandbox = {
    updateState,
    getUpdateAttemptTiming: () => ({ expired }),
    sanitizeUpdateReceipt: () => { throw new Error('到期分支不应解析回执'); },
    parseUpdateAttemptReceipts: () => { throw new Error('到期分支不应解析回执'); },
    updateDebug() {}, log() {},
    fs: { readFileSync: () => { throw new Error('到期分支不应读取安装日志'); } },
    setInterval: (fn) => { const timer = { unrefCalled: false, unref() { this.unrefCalled = true; } }; timers.push({ fn, timer }); return timer; },
    clearInterval: (timer) => cleared.push(timer),
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.watch = watchApplyOutcome;', sandbox);
  return { sandbox, timers, cleared };
}

function receiptSandbox() {
  const block = extract('const UPDATE_RECEIPT_FIELD_TYPES = {', '\nfunction watchApplyOutcome(');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.sanitize = sanitizeUpdateReceipt;', sandbox);
  return sandbox;
}

test('安装到期先停轮询，回执按白名单清洗', () => {
  const attempt = { id: 'att-1' };
  const updateState = { status: 'installing', attemptId: 'att-1', attempt };
  const { sandbox, timers, cleared } = watchSandbox(updateState, true);
  sandbox.watch('att-1', 'C:/tmp/apply.log');
  assert.equal(timers[0].timer.unrefCalled, true);
  timers[0].fn();
  assert.deepEqual(cleared, [timers[0].timer]);
  assert.equal(updateState.status, 'installing');
  assert.deepEqual(updateState.attempt, attempt);

  const sanitize = receiptSandbox().sanitize;
  assert.deepEqual(
    Object.assign({}, sanitize({ attemptId: 'att-1', status: 'done', stage: 'replace', progress: 100, error: 'boom', pid: 42, retryable: true })),
    { attemptId: 'att-1', status: 'done', stage: 'replace', progress: 100, error: 'boom', pid: 42, retryable: true }
  );
  const bad = sanitize({ status: 'DONE', stage: 'replace files', errorCode: 'EACCES', progress: 101, pid: 0, retryable: 'yes', evil: 'x' });
  assert.equal(bad, null, '全是坏字段时返回 null');
  assert.equal(sanitize({ status: 'done', progress: 101 }).progress, undefined);
  assert.equal(sanitize({ status: 'done', error: 'x'.repeat(3000) }).error.length, 2000);
});

function alignSandbox(options = {}) {
  const block = extract('async function alignCodeBuddyRestoredBodies() {', '\n// 恢复共享池备份：必须保证 WorkBuddy 已退出');
  const state = { commits: [], refreshes: 0 };
  const sandbox = {
    codeBuddyFiles: {
      inspectMigration: () => options.pending || { recoveryRequired: false, outcomes: [] },
      recoverMigrations: async (reconcile) => {
        const records = options.records || [{ id: 'sess-a', userId: 'uid-new', fromUserId: 'uid-old' }];
        const outcomes = await reconcile(records);
        return { recovered: outcomes.filter((item) => item.status !== 'unknown').length, outcomes };
      },
      commit: async (changes) => {
        state.commits.push(changes.map((c) => ({ id: c.id, from: c.before.userId, to: c.after.userId })));
        if (options.onCommit) options.onCommit();
        return { changed: changes.length };
      },
    },
    readRestoredSessionRows: () => options.rows || [{ id: 'sess-a', userId: 'uid-new', cwd: 'E:\\demo' }],
    refreshCodeBuddySessionIndex: () => { state.refreshes += 1; },
    codeBuddySessionDirectories: (id) => (options.dirs ? options.dirs(id) : []),
    isValidSessionId: (id) => typeof id === 'string' && !!id && !/[\\/\x00-\x1f]/.test(id) && id !== '.' && id !== '..',
    assertSessionAccountIdentity: (uid) => uid,
  };
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.align = alignCodeBuddyRestoredBodies;', sandbox);
  return { sandbox, state };
}

test('恢复正文对齐按迁移形状判定并逐条复核，失败时阻断', async () => {
  const settled = alignSandbox({ pending: { recoveryRequired: true, journalPath: 'journal.json' } });
  const result = await settled.sandbox.align();
  assert.equal(result.rolledBack, 1, 'catalog 已是目标账号：按已提交结算并回滚正文目录');
  assert.deepEqual(settled.state.commits, []);

  const oldCatalog = alignSandbox({
    pending: { recoveryRequired: true, journalPath: 'journal.json' },
    rows: [{ id: 'sess-a', userId: 'uid-old', cwd: 'E:\\demo' }],
  });
  assert.equal((await oldCatalog.sandbox.align()).rolledBack, 1, 'catalog 仍是旧账号时按未提交结算');

  const stuck = alignSandbox({
    rows: [{ id: 'sess-a', userId: 'uid-new', cwd: 'E:\\demo' }],
    dirs: () => [{ owner: 'uid-old', dir: 'E:\\history\\uid-old\\sess-a' }],
  });
  await assert.rejects(() => stuck.sandbox.align(), (error) => error.code === 'ECODEBUDDY_RESTORE_ALIGN' && /未能搬回/.test(error.message));

  let moved = false;
  const ok = alignSandbox({
    dirs: () => (moved ? [{ owner: 'uid-new', dir: 'E:\\history\\uid-new\\sess-a' }] : [{ owner: 'uid-old', dir: 'E:\\history\\uid-old\\sess-a' }]),
    onCommit: () => { moved = true; },
  });
  assert.equal((await ok.sandbox.align()).moved, 1);
});


