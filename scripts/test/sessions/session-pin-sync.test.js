'use strict';
// 会话/工作区置顶跨账号同步：渲染进程 SDK、同步状态机、daemon 解析与置顶写回。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createSessionPinSync, readPinsInRenderer, applyPinsInRenderer } = require('../../session-pin-sync.js');
const clone = (value) => JSON.parse(JSON.stringify(value));
function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-pin-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'session-pin-sync.json');
}
const readSource = (name) => fs.readFileSync(path.join(__dirname, '..', '..', name), 'utf8').replace(/\r\n/g, '\n');
function makeRenderer({ profile, pinned = [], nextProfile, pinError, unpinMissing = false }) {
  const state = { profile: { ...profile }, pinned: pinned.slice(), calls: [] };
  const wb = {
    account: { profile: async () => { if (nextProfile) { const next = nextProfile(state.calls); if (next) state.profile = next; } return { ...state.profile }; } },
    conversations: {
      listPinned: async () => state.pinned.map((id) => ({ id })),
      pin: async (id) => { state.calls.push(['pin', id]); if (pinError) return { errorCode: pinError }; state.pinned.unshift(id); return { success: true }; },
    },
  };
  if (!unpinMissing) wb.conversations.unpin = async (id) => { state.calls.push(['unpin', id]); state.pinned = state.pinned.filter((item) => item !== id); return { success: true }; };
  return { wb, state };
}
const runRenderer = (wb, fn, expected, actions) => vm.runInNewContext('(' + fn.toString() + ')(expected, actions)', { window: { wb }, expected, actions });
const PROFILE_A = { uid: 'uid-a', type: 'personal', enterpriseId: '' };

test('渲染进程只认账号一致的官方置顶列表，写入反向插入且失败/切号可识别', async () => {
  const { wb } = makeRenderer({ profile: PROFILE_A, pinned: ['s1', 's2'] });
  assert.deepEqual(await runRenderer(wb, readPinsInRenderer, PROFILE_A, null), ['s1', 's2']);
  assert.equal(await runRenderer(wb, readPinsInRenderer, { ...PROFILE_A, uid: 'uid-b' }, null), null, '账号不一致拒绝');
  assert.equal(await runRenderer({ account: { profile: async () => PROFILE_A } }, readPinsInRenderer, PROFILE_A, null), null, '缺少官方接口返回 null');
  const write = makeRenderer({ profile: PROFILE_A, pinned: ['keep'] });
  assert.equal(await runRenderer(write.wb, applyPinsInRenderer, PROFILE_A, { pinSessions: ['a', 'b'], unpinSessions: ['keep'] }), true);
  assert.deepEqual([write.state.calls, write.state.pinned], [[['pin', 'b'], ['pin', 'a'], ['unpin', 'keep']], ['a', 'b']]);
  assert.equal(await runRenderer(makeRenderer({ profile: PROFILE_A, pinError: 'PIN_FAILED' }).wb, applyPinsInRenderer, PROFILE_A,
    { pinSessions: ['x'], unpinSessions: [] }), false, '官方错误码不能当作已置顶');
  assert.equal(await runRenderer(makeRenderer({ profile: PROFILE_A, pinned: ['x'], unpinMissing: true }).wb, applyPinsInRenderer, PROFILE_A,
    { pinSessions: [], unpinSessions: ['x'] }), false, '缺少取消置顶接口不能假装成功');
  const switching = makeRenderer({ profile: PROFILE_A, nextProfile: (calls) => (calls.length ? { ...PROFILE_A, uid: 'uid-b' } : null) });
  assert.equal(await runRenderer(switching.wb, applyPinsInRenderer, PROFILE_A, { pinSessions: ['a', 'b'], unpinSessions: [] }), false);
  assert.equal(switching.state.calls.length, 1, '账号切换后不能继续写下一个会话');
});

function makeCloud() {
  const store = {}; const applied = []; const blocked = new Set();
  let failApply = false;
  let resolveImpl = async (source, target, ids) => ({
    sessions: ids.sessionIds.map((id) => ({ sourceId: id, targetId: id })),
    spaces: ids.spaceIds.map((id) => ({ sourceId: id, targetId: id })),
  });
  return {
    store, applied, setFail(value) { failApply = value; }, blockRead(uid) { blocked.add(uid); }, unblockRead(uid) { blocked.delete(uid); }, setResolve(fn) { resolveImpl = fn; },
    read: async (uid) => (blocked.has(uid) ? null : clone(store[uid] || { sessions: [], spaces: [] })),
    resolve: (source, target, ids) => resolveImpl(source, target, ids),
    apply: async (uid, actions) => {
      applied.push([uid, clone(actions)]);
      if (failApply) return false;
      const row = store[uid] || (store[uid] = { sessions: [], spaces: [] });
      for (const id of actions.unpinSessions) row.sessions = row.sessions.filter((item) => item !== id);
      for (const id of actions.pinSessions) if (!row.sessions.includes(id)) row.sessions.push(id);
      for (const id of actions.unpinSpaces) row.spaces = row.spaces.filter((item) => item !== id);
      for (const id of actions.pinSpaces) if (!row.spaces.includes(id)) row.spaces.push(id);
      return true;
    },
  };
}

test('共享池同 ID 双向同步置顶与取消置顶，目标已一致不重复写', async (t) => {
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1', 's2'], spaces: ['sp1', 'sp2'] };
  const sync = createSessionPinSync({ file: tempFile(t), read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  assert.equal(await sync.sync('A', 'B'), true);
  assert.deepEqual(cloud.store.B, { sessions: ['s1', 's2'], spaces: ['sp1', 'sp2'] });
  cloud.store.B = { sessions: ['s2'], spaces: ['sp2'] };
  await sync.capture('B');
  assert.equal(await sync.sync('B', 'A'), true);
  assert.deepEqual(cloud.applied.at(-1), ['A', { pinSessions: [], unpinSessions: ['s1'], pinSpaces: [], unpinSpaces: ['sp1'] }]);
  assert.deepEqual(cloud.store.A, { sessions: ['s2'], spaces: ['sp2'] });
  const before = cloud.applied.length;
  await sync.capture('A');
  await sync.sync('A', 'B');
  assert.equal(cloud.applied.length, before);
});
test('同步会话模式按 lineage 映射副本 ID，取消置顶映射回源账号', async (t) => {
  const cloud = makeCloud();
  cloud.setResolve(async (source, target, ids) => {
    const map = source === 'A' && target === 'B' ? { a1: 'b1', a2: 'b2' } : { b1: 'a1', b2: 'a2' };
    return { sessions: ids.sessionIds.filter((id) => map[id]).map((id) => ({ sourceId: id, targetId: map[id] })), spaces: [] };
  });
  cloud.store.A = { sessions: ['a1', 'a2'], spaces: [] };
  const sync = createSessionPinSync({ file: tempFile(t), read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  assert.equal(await sync.sync('A', 'B'), true);
  assert.deepEqual(cloud.store.B.sessions, ['b1', 'b2'], '目标账号写的是副本 ID');
  cloud.store.B = { sessions: ['b2'], spaces: [] };
  await sync.capture('B');
  assert.equal(await sync.sync('B', 'A'), true);
  assert.deepEqual(cloud.store.A.sessions, ['a2']);
});
test('目标未就绪或写入失败保留待处理，跨重启补投', async (t) => {
  const file = tempFile(t);
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1'], spaces: [] };
  cloud.store.B = { sessions: [], spaces: [] };
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  cloud.blockRead('B');
  assert.equal(await sync.sync('A', 'B'), false);
  assert.equal(cloud.applied.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pending.B.sessions, ['s1'], '目标未就绪落盘待处理');
  cloud.unblockRead('B');
  cloud.setFail(true);
  assert.equal(await sync.sync('A', 'B'), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pending.B.sessions, ['s1'], '写入失败不能清掉队列');
  assert.equal(cloud.store.B.sessions.length, 0);
  cloud.setFail(false);
  const reloaded = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  assert.equal(await reloaded.flush('B'), true);
  assert.deepEqual(cloud.store.B.sessions, ['s1']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pending.B, undefined);
});
test('A→B→C 连续切换时 B 未挂载也能用待处理目标 ID 把置顶传给 C', async (t) => {
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1'], spaces: ['sp1'] };
  cloud.blockRead('B');
  const sync = createSessionPinSync({ file: tempFile(t), read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  assert.equal(await sync.sync('A', 'B'), false);
  assert.equal(await sync.sync('B', 'C'), true);
  assert.deepEqual(cloud.store.C, { sessions: ['s1'], spaces: ['sp1'] });
});
test('损坏的状态文件按空状态启动，首次捕获不记成取消置顶', async (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, '{bad json', { mode: 0o600 });
  const cloud = makeCloud();
  cloud.store.A = { sessions: ['s1'], spaces: [] };
  const sync = createSessionPinSync({ file, read: cloud.read, resolve: cloud.resolve, apply: cloud.apply });
  await sync.capture('A');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.removals.A, { sessions: [], spaces: [] });
  assert.deepEqual(saved.snapshots.A.sessions, ['s1']);
});

function loadDaemonPinBlock(options) {
  const daemon = readSource('daemon.js');
  const start = daemon.indexOf('let sessionPinSync = null;');
  const end = daemon.indexOf('async function captureSessionPins()', start);
  assert.ok(start > 0 && end > start, 'daemon 置顶同步代码块必须存在');
  const context = {
    createSessionPinSync, path, DATA_DIR: os.tmpdir(), PROFILE: { kind: options.kind },
    log: () => {}, currentAccount: () => ({ uid: options.currentUid, rawUid: options.currentUid, type: 'personal', enterpriseId: '' }),
    sessionAccountAmbiguous: () => false, sqliteQuery: options.query, sqliteRun: options.run || (async () => ({ changes: 0 })),
    sqlPlaceholders: (values) => values.map(() => '?').join(','), isValidSessionId: (id) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id),
    invalidateSpaceIndexCache: () => {}, workspaceKeyOf: (value) => String(value || '').replace(/\\/g, '/').toLowerCase(),
    sharedSessionPoolEnabled: () => !!options.pool, resolveAutoCopyTargetId: (source, target, id) => (options.mapTarget ? options.mapTarget(source, target, id) : ''),
    setTimeout, clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(daemon.slice(start, end) +
    '\n__pin = { getSessionPinSync, sessionPinAccountReady, readPinSnapshotForAccount, resolveSpacePinTargets, resolvePinTargets, verifyPinState, applyPinActions };', context);
  return context.__pin;
}

test('共享池同 ID 直接映射；同步会话模式会话走复制映射、工作区按同目录匹配', async () => {
  const pool = loadDaemonPinBlock({
    kind: 'workbuddy', pool: true, currentUid: 'target',
    query: async (sql) => (/FROM sessions WHERE id IN/.test(sql) ? [{ id: 's1', user_id: 'target' }]
      : /FROM spaces WHERE id IN/.test(sql) ? [{ id: 'sp1', user_id: 'source', name: 'WorkDaddy', primary_folder_path: 'E:/WorkDaddy' }] : []),
  });
  const poolResolved = await pool.resolvePinTargets('source', 'target', { sessionIds: ['s1'], spaceIds: ['sp1'] });
  assert.deepEqual(clone(poolResolved), { sessions: [{ sourceId: 's1', targetId: 's1' }], spaces: [{ sourceId: 'sp1', targetId: 'sp1' }] });
  const synced = loadDaemonPinBlock({
    kind: 'workbuddy', pool: false, currentUid: 'target',
    mapTarget: (source, target, id) => (source === 'source' && target === 'target' && id === 's1' ? 'copy1' : ''),
    query: async (sql) => {
      if (/FROM sessions WHERE id IN/.test(sql)) return [{ id: 's1', user_id: 'source' }, { id: 'copy1', user_id: 'target' }];
      if (/FROM spaces WHERE id IN/.test(sql)) {
        return [{ id: 'sp1', user_id: 'source', name: 'WorkDaddy', primary_folder_path: 'E:/WorkDaddy' }, { id: 'sp2', user_id: 'other', name: '课程', primary_folder_path: 'E:/课程' }];
      }
      if (/FROM spaces WHERE user_id = \?/.test(sql)) {
        return [{ id: 'tsp1', user_id: 'target', name: 'WorkDaddy 副本', primary_folder_path: 'e:/workdaddy' }, { id: 'tsp2', user_id: 'target', name: '课程', primary_folder_path: 'E:/课程' }];
      }
      return [];
    },
  });
  const resolved = await synced.resolvePinTargets('source', 'target', { sessionIds: ['s1', 'missing'], spaceIds: ['sp1', 'sp2'] });
  assert.deepEqual(clone(resolved.sessions), [{ sourceId: 's1', targetId: 'copy1' }]);
  assert.deepEqual(clone(resolved.spaces), [{ sourceId: 'sp1', targetId: 'tsp1' }], '同目录大小写可匹配，非源账号不映射');
});
test('写入校验拒绝归属不符，CodeDaddy 会话置顶与 WorkBuddy 工作区置顶落库后可回读', async () => {
  const rows = new Map([['s1', { id: 's1', user_id: 'target', pinned: 0, pinned_at: null }], ['s2', { id: 's2', user_id: 'other', pinned: 0, pinned_at: null }]]);
  const code = loadDaemonPinBlock({
    kind: 'codebuddy', pool: true, currentUid: 'target',
    query: async (sql, params) => {
      if (/pinned = 1 AND deleted_at IS NULL/.test(sql)) return [...rows.values()].filter((row) => row.user_id === params[0] && row.pinned === 1);
      if (/SELECT id, pinned FROM sessions WHERE id IN/.test(sql)) {
        return [...rows.values()].filter((row) => params.slice(0, -1).includes(row.id) && row.user_id === params.at(-1)).map((row) => ({ id: row.id, pinned: row.pinned }));
      }
      return [];
    },
    run: async (sql, params) => {
      if (/pinned = 0, pinned_at = NULL/.test(sql)) { const row = rows.get(params[0]); if (row && row.user_id === params[1]) { row.pinned = 0; row.pinned_at = null; } }
      else if (/pinned = 1, pinned_at = \?/.test(sql)) { const row = rows.get(params[1]); if (row && row.user_id === params[2]) { row.pinned = 1; row.pinned_at = params[0]; } }
    },
  });
  assert.equal(await code.applyPinActions('target', { pinSessions: ['s1'], unpinSessions: [], pinSpaces: [], unpinSpaces: [] }), true);
  assert.deepEqual([rows.get('s1').pinned, Number.isFinite(rows.get('s1').pinned_at)], [1, true]);
  assert.equal(await code.applyPinActions('target', { pinSessions: [], unpinSessions: ['s1'], pinSpaces: [], unpinSpaces: [] }), true);
  assert.deepEqual([rows.get('s1').pinned, rows.get('s1').pinned_at], [0, null]);
  assert.equal(await code.applyPinActions('target', { pinSessions: ['s2'], unpinSessions: [], pinSpaces: [], unpinSpaces: [] }), false, '归属不符必须失败');
  assert.equal(await code.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: ['sp1'], unpinSpaces: [] }), false, 'CodeDaddy 没有工作区置顶');
  assert.deepEqual(clone(await code.readPinSnapshotForAccount('target')), { sessions: [], spaces: [] });
  const spaces = new Map([['sp1', { id: 'sp1', user_id: 'source', pinned: 0 }]]);
  const pinRows = new Map([['s1', { id: 's1', user_id: 'target', pin_order: 0 }]]);
  const wb = loadDaemonPinBlock({
    kind: 'workbuddy', pool: true, currentUid: 'target',
    query: async (sql, params) => {
      if (/SELECT id FROM spaces WHERE user_id/.test(sql)) return [...spaces.values()].filter((row) => row.user_id === params[0] && row.pinned !== 0).map((row) => ({ id: row.id }));
      if (/SELECT id, pinned FROM spaces WHERE id IN/.test(sql)) return [...spaces.values()].filter((row) => params.slice(0, -1).includes(row.id) && row.user_id === params.at(-1)).map((row) => ({ id: row.id, pinned: row.pinned }));
      if (/SELECT COALESCE\(MAX\(pin_order\)/.test(sql)) return [{ maxPin: Math.max(0, ...[...pinRows.values()].filter((row) => row.user_id === params[0]).map((row) => row.pin_order)) }];
      if (/SELECT id, pin_order FROM sessions WHERE id IN/.test(sql)) return [...pinRows.values()].filter((row) => params.slice(0, -1).includes(row.id) && row.user_id === params.at(-1)).map((row) => ({ id: row.id, pin_order: row.pin_order }));
      if (/pin_order > 0/.test(sql)) return [...pinRows.values()].filter((row) => row.user_id === params[0] && row.pin_order > 0).map((row) => ({ id: row.id }));
      return [];
    },
    run: async (sql, params) => {
      if (/UPDATE spaces SET pinned/.test(sql)) { const row = spaces.get(params[2]); if (row && row.user_id === params[3]) row.pinned = params[0]; }
      else if (/UPDATE sessions SET pin_order = 0/.test(sql)) { const row = pinRows.get(params[0]); if (row && row.user_id === params[1]) row.pin_order = 0; }
      else if (/UPDATE sessions SET pin_order = \?/.test(sql)) { const row = pinRows.get(params[1]); if (row && row.user_id === params[2]) row.pin_order = params[0]; }
    },
  });
  assert.equal(await wb.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: ['sp1'], unpinSpaces: [] }), false, '归属未迁移写 0 行必须失败');
  spaces.get('sp1').user_id = 'target';
  assert.equal(await wb.applyPinActions('target', { pinSessions: [], unpinSessions: [], pinSpaces: ['sp1'], unpinSpaces: [] }), true);
  assert.deepEqual(clone(await wb.readPinSnapshotForAccount('target')), { sessions: [], spaces: ['sp1'] });
  assert.equal(await wb.applyPinActions('target', { pinSessions: ['s1'], unpinSessions: [], pinSpaces: [], unpinSpaces: [] }), true);
  assert.equal(pinRows.get('s1').pin_order, 1);
  assert.deepEqual(clone(await wb.readPinSnapshotForAccount('target')), { sessions: ['s1'], spaces: ['sp1'] });
});
test('CodeDaddy 会话存储视图暴露 pinned/pinned_at 并把置顶差异写回', async () => {
  const { createCodeBuddySessionStore } = require('../../codebuddy-session-store.js');
  const changes = [];
  const store = createCodeBuddySessionStore({
    readItems: async () => [{ key: 'session:one', value: JSON.stringify({ conversationId: 'one', userId: 'u1', title: '会话', status: 'Done', pinned: 0 }) }],
    writeChanges: async (list) => { changes.push(...list); return { changed: list.length, skipped: 0, moved: 0, outcomes: [] }; },
  });
  const before = await store.all('SELECT id, pinned FROM sessions WHERE user_id = ?;', ['u1']);
  assert.deepEqual([before.length, before[0].pinned], [1, 0]);
  await store.run('UPDATE sessions SET pinned = 1, pinned_at = ? WHERE id = ? AND user_id = ?;', [1700000000000, 'one', 'u1']);
  assert.deepEqual([changes.length, changes[0].before.pinned, changes[0].after.pinned, changes[0].after.pinnedAt], [1, 0, 1, 1700000000000]);
});
