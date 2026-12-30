'use strict';
// 会话删除与同步：删除即排除、只级联 lineage、断联副本保留并独立、恢复按 lineage、预览与两级确认。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../../lib.js'); const scriptsDir = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/\r\n/g, '\n');
const daemon = readSource('daemon.js'); const inject = readSource('inject.js');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-deletion-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lineage = { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }] };
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy: { version: 2, allSessions: true, workspaces: {}, copies: {}, sessions: { 'lineage-shared': lineage }, sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } } } }, null, 2));
  return root;
}
const readLineage = (dataDir, id = 'lineage-shared') => JSON.parse(fs.readFileSync(path.join(dataDir, 'meta.json'), 'utf8')).autoCopy.sessions[id];

function deleteEndpointSandbox(overrides = {}) {
  const start = daemon.indexOf("if (req.method === 'POST' && p === '/api/sessions/delete') {");
  const end = daemon.indexOf('\n  }\n  // 清理空壳会话', start);
  assert.ok(start > 0 && end > start, '删除接口处理器必须可定位');
  const calls = { refreshed: [], reloaded: [], deleted: [], removed: [] };
  const responses = [];
  const sandbox = {
    DATA_DIR: path.join(os.tmpdir(), 'workdaddy-delete-endpoint'), calls, responses, log: () => {}, crypto: require('node:crypto'),
    assertAccountSwitchIdle: async () => () => {}, assertSessionAccountIdentity: () => {}, isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,128}$/.test(String(id || '')),
    normalizeSessionIdBatch: (ids) => (Array.isArray(ids) ? ids.map(String) : []), json: (res, code, obj) => { responses.push({ code, obj }); },
    resolveDeleteScope: async () => ({ rows: [{ id: 'sess-a', user_id: 'uid-a' }, { id: 'sess-b', user_id: 'uid-b' }], kept: [{ id: 'sess-k', user_id: 'uid-k', lineageId: 'lin-k' }], accounts: [{ uid: 'uid-a', nickname: 'A' }, { uid: 'uid-b', nickname: 'B' }], bytes: 1024 }),
    sessionDataPreflight: async () => ({ ok: true }),
    deleteSessionCopiesTransactional: async (rows) => { calls.deleted.push(rows.map((row) => row.id)); return { deleted: rows.length, filesRemoved: 3, rulesRemoved: 1 }; },
    removeAutoCopySessionMember: (dir, lineageId, uid, id) => { calls.removed.push([lineageId, uid, id]); }, SESSION_SEARCH: { initialize: async () => {} },
    currentAccount: () => ({ uid: 'uid-a' }), refreshWorkBuddySessionList: async (uid, reason) => { calls.refreshed.push({ uid, reason }); return true; },
    reloadIdeWorkbenchWindows: (reason) => { calls.reloaded.push(reason); return true; }, ...overrides,
  };
  vm.createContext(sandbox);
  vm.runInContext('this.handleDelete = function (req, res, p, readBody) {' + daemon.slice(start, end + 4) + '\n};', sandbox);
  return sandbox;
}
const runDelete = (sandbox, body) => sandbox.handleDelete({ method: 'POST' }, {}, '/api/sessions/delete', async () => body).then(() => sandbox.responses[sandbox.responses.length - 1]);

function purgeSandbox(dataDir, overrides = {}) {
  const start = daemon.indexOf("if (req.method === 'POST' && p === '/api/sessions/purge-deleted') {");
  const end = daemon.indexOf('\n  }\n  // 恢复会话', start);
  assert.ok(start > 0 && end > start, 'purge-deleted 处理器必须可定位');
  const db = { softDeleted: [], live: [] };
  const runs = [], responses = [], logs = [];
  const sandbox = {
    DATA_DIR: dataDir, db, runs, responses, logs, log: (line) => logs.push(String(line)),
    sqlPlaceholders: (values) => values.map(() => '?').join(','), assertAccountSwitchIdle: async () => () => {},
    isValidSessionId: (id) => /^[A-Za-z0-9_-]{1,128}$/.test(String(id || '')),
    assertSessionAccountIdentity: (uid) => {
      if (String(uid || '') === 'uid-amb') { const error = new Error('无法可靠区分会话归属'); error.code = 'WBS_AMBIGUOUS_SESSION_ACCOUNT'; throw error; }
      return uid;
    },
    sqliteQuery: async (sql, params) => {
      if (sql.includes('deleted_at IS NOT NULL')) {
        let list = db.softDeleted.slice();
        if (sql.includes('user_id = ?')) list = list.filter((row) => row.user_id === params[0]);
        if (sql.includes('id IN (')) { const wanted = new Set(params || []); list = list.filter((row) => wanted.has(row.id)); }
        return list;
      }
      return /SELECT\s+id\s+FROM\s+sessions/i.test(sql) ? db.softDeleted.concat(db.live) : [];
    },
    sqliteRun: async (sql, params) => {
      runs.push({ sql, params });
      if (!sql.includes('DELETE FROM sessions')) return;
      const wanted = new Set(params || []);
      db.softDeleted = db.softDeleted.filter((row) => !wanted.has(row.id));
      db.live = db.live.filter((row) => !wanted.has(row.id));
    },
    PROFILE: { dataRoot: os.tmpdir() }, codeBuddyFiles: null, deleteSessionFiles: () => 0, invalidateSessionSize: () => {}, refreshWorkBuddySessionList: async () => {},
    SESSION_SEARCH: { initialize: async () => {}, removeSession: () => {} }, currentAccount: () => ({ uid: 'uid-a' }), collectLineageMembersForDelete: lib.collectLineageMembersForDelete,
    removeAutoCopySessionMember: lib.removeAutoCopySessionMember, recordSessionDeletion: lib.recordSessionDeletion, pruneAutoCopyStaleEntries: lib.pruneAutoCopyStaleEntries,
    json: (res, code, obj) => { responses.push({ code, obj }); }, ...overrides,
  };
  vm.createContext(sandbox);
  vm.runInContext('this.handlePurge = function (req, res, p, readBody) {' + daemon.slice(start, end + 4) + '\n};', sandbox);
  return sandbox;
}
const runPurge = (sandbox, body) => sandbox.handlePurge({ method: 'POST' }, {}, '/api/sessions/purge-deleted', async () => body).then(() => sandbox.responses[sandbox.responses.length - 1]);

function reconcileSandbox() {
  const start = daemon.indexOf('async function reconcileOfficialSessionDeletions() {');
  const end = daemon.indexOf('\n// Thin wrapper', start);
  assert.ok(start !== -1 && end !== -1, 'reconcileOfficialSessionDeletions 必须可定位');
  const sandbox = { DATA_DIR: 'sandbox-data', log: () => {}, sqlPlaceholders: (values) => values.map(() => '?').join(','), sharedSessionPoolEnabled: () => false, deletedIds: [], recorded: [], cleared: [], ran: [] };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, end) + '\nthis.reconcile = reconcileOfficialSessionDeletions;', sandbox);
  return sandbox;
}

test('删除登记按账号排除且幂等，恢复按账号或按 lineage 解除', (t) => {
  const dir = temporaryDataDir(t);
  assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.recordSessionDeletion(dir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true }), 1);
  lib.recordSessionDeletion(dir, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true });
  assert.deepEqual(readLineage(dir).excludedUids, ['uid-a'], '重复登记幂等，只排除本账号');
  assert.equal(readLineage(dir).members.length, 2, '排除不拆散 lineage');
  assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-b'), false);
  assert.equal(lib.clearAutoCopyDeletionExclusions(dir, [{ id: 'unrelated', user_id: 'uid-a' }]), 0, '无同源关系不写排除');
  assert.equal(lib.clearAutoCopyDeletionExclusions(dir, [{ id: 'sess-b', user_id: 'uid-b' }]), 0, '未排除账号解除无效');
  assert.equal(lib.clearAutoCopyDeletionExclusions(dir, [{ id: 'sess-a', user_id: 'uid-a' }]), 1); assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-a'), false);
  const both = temporaryDataDir(t);
  lib.recordSessionDeletion(both, [{ id: 'sess-a', user_id: 'uid-a' }], { preserveMembers: true, excludeLineageMembers: true });
  assert.deepEqual(readLineage(both).excludedUids.sort(), ['uid-a', 'uid-b'], '显式清理排除整个 lineage');
  assert.equal(lib.clearAutoCopyDeletionExclusions(both, [{ id: 'sess-b', user_id: 'uid-b' }], { lineageWide: true }), 1); assert.deepEqual(readLineage(both).excludedUids, [], '按 lineage 一次解除全部');
});

test('面板删除预览不写，确认后按当前连接级联并刷新宿主，预检失败不删除', async () => {
  const sandbox = deleteEndpointSandbox();
  const preview = await runDelete(sandbox, { ids: ['sess-a'], scope: 'connected', preview: true });
  assert.equal(preview.code, 200); assert.ok(preview.obj.previewToken);
  assert.equal(sandbox.calls.deleted.length, 0);
  assert.equal(sandbox.calls.refreshed.length + sandbox.calls.reloaded.length, 0, '预览不刷新宿主');
  assert.equal((await runDelete(sandbox, { ids: ['sess-a'], scope: 'connected' })).code, 409, '没有预览令牌不能直接删除');
  assert.equal((await runDelete(sandbox, { ids: ['sess-a'], scope: 'selected', preview: true })).code, 400, '不接受 selected 旧范围');
  const done = await runDelete(sandbox, { ids: ['sess-a'], scope: 'connected', previewToken: preview.obj.previewToken });
  assert.equal(done.code, 200); assert.equal(done.obj.deleted, 2); assert.equal(done.obj.cascaded, 1); assert.equal(done.obj.keptDisconnected, 1);
  assert.deepEqual(sandbox.calls.refreshed, [{ uid: 'uid-a', reason: 'sessions-delete' }]);
  assert.deepEqual(sandbox.calls.reloaded, ['sessions-delete']);
  assert.deepEqual(sandbox.calls.removed, [['lin-k', 'uid-k', 'sess-k']], '断联副本从 lineage 摘除');

  sandbox.refreshWorkBuddySessionList = async () => { throw new Error('CDP 未连接'); };
  sandbox.reloadIdeWorkbenchWindows = () => { throw new Error('无已连接窗口'); };
  const failPreview = await runDelete(sandbox, { ids: ['sess-a'], scope: 'connected', preview: true });
  const failed = await runDelete(sandbox, { ids: ['sess-a'], scope: 'connected', previewToken: failPreview.obj.previewToken });
  assert.equal(failed.code, 200, '刷新失败不影响删除结果'); assert.equal(failed.obj.deleted, 2);

  const blocked = deleteEndpointSandbox({ sessionDataPreflight: async () => ({ ok: false }), sessionPreflightErrorMessage: () => '存储结构不符' });
  const blockedPreview = await runDelete(blocked, { ids: ['sess-a'], scope: 'connected', preview: true });
  const preflight = await runDelete(blocked, { ids: ['sess-a'], scope: 'connected', previewToken: blockedPreview.obj.previewToken });
  assert.equal(preflight.code, 409, '预检不通过不写'); assert.equal(preflight.obj.error, '存储结构不符');
  assert.equal(blocked.calls.deleted.length, 0);
});

test('清理已删除只级联同源软删副本，活副本保留并独立，全部账号写排除', async (t) => {
  const dir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];
  sandbox.db.live = [{ id: 'sess-b', user_id: 'uid-b' }];
  const result = await runPurge(sandbox, { uid: 'uid-a' });
  assert.equal(result.code, 200); assert.equal(result.obj.purged, 1); assert.equal(result.obj.cascaded, 0);
  assert.deepEqual(sandbox.db.live.map((row) => row.id), ['sess-b'], '活副本必须保留');
  const lineage = readLineage(dir);
  assert.deepEqual(Array.from(lineage.members, (m) => m.id), [], '已硬删成员由真实 prune 收口');
  assert.deepEqual(Array.from(lineage.deletedMembers || [], (m) => m.id), ['sess-a'], '空组保留时写墓碑');
  assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-a'), true);
  assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-b'), true, '断联账号也在排除里');
  assert.equal(lib.getAutoCopySession(dir, 'uid-b', 'sess-b').lineageId, null, '活副本已独立');
});

test('清理已删除的账号门禁与预览契约：默认拒绝，只列软删副本且不写排除', async (t) => {
  const dir = temporaryDataDir(t);
  const sandbox = purgeSandbox(dir, { recordSessionDeletion: () => { throw new Error('预览不能登记删除'); } });
  sandbox.db.softDeleted = [
    { id: 'sess-a', user_id: 'uid-a', title: '', custom_title: '', updated_at: 1, deleted_at: 2 },
    { id: 'sess-c', user_id: 'uid-a', title: '标题', custom_title: '', updated_at: 3, deleted_at: 4 },
  ];
  sandbox.db.live = [{ id: 'sess-b', user_id: 'uid-b', title: '副本', custom_title: '', updated_at: 5, deleted_at: null }];
  assert.equal((await runPurge(sandbox, { preview: true })).code, 409, '预览同样不能绕过账号校验');
  const preview = await runPurge(sandbox, { uid: 'uid-a', preview: true });
  assert.equal(preview.code, 200); assert.equal(preview.obj.total, 2); assert.equal(preview.obj.items.length, 2);
  const byId = Object.fromEntries(preview.obj.items.map((item) => [item.id, item]));
  assert.equal(byId['sess-a'].cascade, false, '本账号已删会话不是级联副本');
  assert.equal(byId['sess-b'], undefined, '其它账号活副本不在清理范围');
  assert.equal(sandbox.runs.length, 0, '预览不删任何行'); assert.equal(readLineage(dir).excludedUids, undefined, '预览不写排除');
});
test('清理后墓碑保留，恢复入口按 lineage 解除排除并重新参与同步', async (t) => {
  const dir = temporaryDataDir(t);
  const metaFile = path.join(dir, 'meta.json');
  const seed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  seed.autoCopy.sessionIndex = {};
  fs.writeFileSync(metaFile, JSON.stringify(seed, null, 2));
  const sandbox = purgeSandbox(dir);
  sandbox.db.softDeleted = [{ id: 'sess-a', user_id: 'uid-a' }];
  assert.equal((await runPurge(sandbox, { uid: 'uid-a' })).obj.purged, 1);
  const lineage = readLineage(dir);
  assert.deepEqual(Array.from(lineage.members), [], '硬删后成员为空');
  assert.deepEqual(Array.from(lineage.excludedUids).sort(), ['uid-a', 'uid-b']);
  assert.deepEqual(Array.from(lineage.deletedMembers || [], (m) => ({ uid: m.uid, id: m.id })), [{ uid: 'uid-a', id: 'sess-a' }]);
  assert.deepEqual(lib.releaseSessionDeletionLineage(dir, 'uid-z', 'sess-a'), { released: false, lineageId: null, members: [] }, '账号不匹配不释放');
  const released = lib.releaseSessionDeletionLineage(dir, 'uid-a', 'sess-a');
  assert.equal(released.released, true, '没有 sessionIndex 也能靠墓碑找回 lineage'); assert.equal(released.lineageId, 'lineage-shared');
  assert.deepEqual(released.members, [{ uid: 'uid-a', id: 'sess-a' }]);
  assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-a'), false);
  assert.equal(lib.isAutoCopyTargetExcluded(dir, 'lineage-shared', 'uid-b'), false);
  assert.equal(readLineage(dir).deletedMembers, undefined, '解除后墓碑清理');
  assert.deepEqual(lib.getAutoCopyRules(dir, 'uid-a').sessionIds, ['sess-a']);
  const metaBefore = fs.readFileSync(metaFile, 'utf8');
  assert.deepEqual(lib.releaseSessionDeletionLineage(dir, 'uid-a', 'sess-a'), released, '重复解除幂等');
  assert.equal(fs.readFileSync(metaFile, 'utf8'), metaBefore, '已解除不写盘');
});

test('官方删除核对：级联活副本并登记全部账号排除，手动恢复不误删且清除软删标记', async () => {
  const s1 = reconcileSandbox();
  const lineage = { enabled: true, members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }, { uid: 'uid-c', id: 'sess-c' }], excludedUids: [] };
  s1.readAutoCopyConfig = () => ({ allSessions: true, workspaces: {}, copies: {}, sessions: { 'lineage-shared': lineage }, sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' }, 'uid-c': { 'sess-c': 'lineage-shared' } } });
  s1.sqliteQuery = async (sql) => (sql.includes('deleted_at IS NOT NULL') ? [{ id: 'sess-a', user_id: 'uid-a' }] : [{ id: 'sess-b', user_id: 'uid-b' }]);
  s1.deleteSessionCopiesTransactional = async (rows) => { s1.deletedIds.push(...rows.map((r) => r.id)); return { deleted: rows.length, filesRemoved: 0, rulesRemoved: 0 }; };
  s1.recordSessionDeletion = (dir, rows) => { s1.recorded.push(...rows); for (const row of rows) lineage.excludedUids = Array.from(new Set([...lineage.excludedUids, row.user_id])); return rows.length; };
  s1.clearAutoCopyDeletionExclusions = () => { throw new Error('没有恢复，不应解除'); };
  const r1 = await s1.reconcile();
  assert.deepEqual(s1.deletedIds, ['sess-b'], '只删除仍活着的同源副本'); assert.equal(r1.deleted, 1);
  assert.deepEqual(lineage.excludedUids.sort(), ['uid-a', 'uid-b', 'uid-c'], '全部同源账号都登记排除');

  const mkRestore = (logLines) => {
    const sandbox = reconcileSandbox();
    if (logLines) sandbox.log = (line) => logLines.push(String(line));
    sandbox.readAutoCopyConfig = () => ({ allSessions: true, workspaces: {}, copies: {}, sessions: { 'lineage-shared': { enabled: true, members: [{ uid: 'uid-a', id: 'sess-a' }, { uid: 'uid-b', id: 'sess-b' }], excludedUids: ['uid-a', 'uid-b'] } }, sessionIndex: { 'uid-a': { 'sess-a': 'lineage-shared' }, 'uid-b': { 'sess-b': 'lineage-shared' } } });
    sandbox.sqliteQuery = async (sql) => (sql.includes('deleted_at IS NOT NULL') ? [{ id: 'sess-a', user_id: 'uid-a' }] : [{ id: 'sess-b', user_id: 'uid-b' }]);
    sandbox.deleteSessionCopiesTransactional = async () => { throw new Error('已恢复副本不能硬删'); };
    sandbox.recordSessionDeletion = () => { throw new Error('不应重复登记'); };
    sandbox.clearAutoCopyDeletionExclusions = (dir, rows, options) => { sandbox.cleared.push({ rows: Array.from(rows, (r) => r.id), options }); return rows.length; };
    return sandbox;
  };
  const s2 = mkRestore();
  s2.sqliteRun = async (sql, params) => { s2.ran.push({ sql, params }); };
  const r2 = await s2.reconcile();
  assert.equal(r2.deleted, 0, '手动恢复的副本不被再次级联删除'); assert.equal(r2.cleared, 1);
  assert.deepEqual(s2.cleared[0].rows, ['sess-b']); assert.equal(s2.cleared[0].options.lineageWide, true);
  assert.match(s2.ran[0].sql, /UPDATE sessions SET deleted_at = NULL/);
  assert.deepEqual(Array.from(s2.ran[0].params.slice(1)).sort(), ['sess-a', 'sess-b'], '触发账号的软删行同步恢复');

  const logs = [];
  const s3 = mkRestore(logs);
  s3.sqliteRun = async () => { throw new Error('database is locked'); };
  const r3 = await s3.reconcile();
  assert.equal(r3.cleared, 0, '清除软删标记失败不得解除排除');
  assert.ok(logs.some((line) => /已中止解除排除/.test(line)), '记录跳过原因');
});

test('删除即同步调用链：计划前先核对官方删除，恢复按 lineage 解除排除', () => {
  const plan = daemon.match(/async function buildAutoCopyPlan\([^)]*\) \{\n([\s\S]*?)\n\}/);
  assert.ok(plan && /await reconcileOfficialSessionDeletions\(\);/.test(plan[1]) && /buildAutoCopyPlanInner/.test(plan[1]), '计划前先核对官方删除');
  assert.match(daemon, /targetExcludedLineages\.has\(String\(lineageId\)\)\) continue;/, '计划按 lineage 跳过已排除账号');
  assert.match(daemon, /p === '\/api\/sessions\/restore'[\s\S]*?clearAutoCopyDeletionExclusions\(DATA_DIR, before, \{ lineageWide: true \}\)/, '恢复按 lineage 解除同步排除');
});

test('删除弹窗真实作用域：先预览，第一次点击只进第二级，冷却后才提交', async () => {
  const block = inject.slice(inject.indexOf('    function openDeleteModal(ids) {'), inject.indexOf('    function selectedSessIds() {'));
  assert.ok(block, 'openDeleteModal 实现必须可定位');
  const fakeEl = () => { const set = new Set(); return { textContent: '', innerHTML: '', disabled: false, onclick: null, classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) }, setAttribute() {}, removeAttribute() {}, focus() {} }; };
  const els = { title: fakeEl(), body: fakeEl(), ok: fakeEl(), cancel: fakeEl() };
  const calls = [], timers = [];
  let now = 0;
  const sandbox = {
    sessionsPane: { querySelector: (sel) => ({ '#wbs-sess-modal-title': els.title, '#wbs-sess-modal-body': els.body, '#wbs-sess-modal-ok': els.ok, '#wbs-sess-modal-cancel': els.cancel }[sel] || fakeEl()) },
    api: (apiPath, opts) => { const body = JSON.parse(opts.body); calls.push({ apiPath, body });
      return Promise.resolve(body.preview ? { total: 3, accounts: 2, bytes: 2048, keptDisconnected: 1, cascaded: 2, previewToken: 'tok' } : { deleted: 3, cascaded: 2 }); },
    toast: (message) => calls.push({ toast: message }), root: {}, showSessModal: (show) => calls.push({ modal: show }), loadSessions: () => calls.push({ reload: true }),
    wbsTranslateString: (value) => value, sessionCopySizeText: (bytes) => (Number(bytes) || 0) + ' B', WBS_LANGUAGE: 'zh', Date: { now: () => now },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.openDeleteModal = openDeleteModal;', sandbox);
  sandbox.openDeleteModal(['sess-1']);
  await tick();
  assert.match(els.body.textContent, /涉及 2 个账号/, '第一级显示账号数'); assert.equal(els.ok.textContent, '继续确认');
  els.ok.onclick();
  assert.equal(els.title.textContent, '再次确认永久删除');
  assert.match(els.body.innerHTML, /删除后无法恢复/); assert.match(els.body.innerHTML, /已断联账号的副本会保留并独立/);
  assert.equal(els.ok.classList.contains('wbs-modal-danger'), true, '第二级用危险按钮'); assert.equal(els.ok.disabled, true, '第二级先禁用防连点');
  assert.equal(calls.filter((call) => call.apiPath === '/api/sessions/delete').length, 1, '第一级只做预览');
  const arm = timers.find((item) => item.ms === 700); assert.ok(arm, '第二级按钮有冷却');
  now = 800; arm.fn();
  assert.equal(els.ok.disabled, false, '冷却结束才能删');
  els.ok.onclick();
  await tick();
  const deletes = calls.filter((call) => call.apiPath === '/api/sessions/delete' && !call.body.preview);
  assert.equal(deletes.length, 1, '第二次点击才提交删除'); assert.equal(deletes[0].body.previewToken, 'tok'); assert.equal(deletes[0].body.scope, 'connected', '删除范围按当前连接');
  assert.equal(calls.some((call) => /^已删除 3 个会话/.test(call.toast || '')), true, '成功后提示'); assert.equal(calls.some((call) => call.modal === false), true, '成功后关闭弹窗');
});
