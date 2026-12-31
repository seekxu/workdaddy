'use strict';
// 会话连接图行为锁：点击状态机、批量连接与断开、图层聚焦与关键只读/产品隔离契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function slice(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, label + ' 源码切片失败');
  return injectSource.slice(start, end);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function graphSandbox() {
  const box = {
    connGraphPicked: null, connGraphPending: null, connEdgeSel: [], connEdgeBusy: false, connMarquee: null, connPan: null,
    connConfirmBox: { w: 0, h: 0 }, connModel: null, hitEdge: null, effectiveUids: undefined, root: {},
    connGraphSelAnchor: -1, connGraphAccAnchor: -1, connLayerSelAnchor: -1, focus: [], submits: [], toasts: [],
    refreshes: { sessions: 0, settings: 0, list: 0 }, sessionsState: { syncSettingsAt: 1 },
    connGraphOrder: ['workspace:E:\\proj', 'account:uid-a', 'account:uid-b', 'account:all', 'session:sess-1', 'session:sess-2', 'session:s1', 'session:sess-9'],
    connGraphTargetOrder: ['workspace:E:////proj', 'session:sess-1', 'session:sess-2', 'session:s1', 'session:sess-9'],
    connGraphAccOrder: ['account:uid-a', 'account:uid-b', 'account:all'],
    renderSessions: () => { box.refreshes.sessions += 1; }, loadSyncSettings: () => { box.refreshes.settings += 1; },
    loadSessions: () => { box.refreshes.list += 1; }, renderConnGraph: () => {}, connRefreshSelectionVisual: () => {},
    connGraphHitEdge: () => box.hitEdge || null, connGraphReadOnly: () => box.readOnly === true,
    connGraphUidLabel: (uid) => (uid === 'all' ? '全部账号' : '账号' + uid),
    connGraphSessionExplicit: () => undefined, connGraphWorkspaceExplicit: () => undefined,
    syncTargetUidsFor: () => (box.effectiveUids === undefined ? null : box.effectiveUids),
    syncSettingsAccounts: () => [{ uid: 'uid-a' }, { uid: 'uid-b' }],
    toast: (message) => box.toasts.push(message), sessTr: (value) => String(value),
    connLayerId: (kind, key) => kind + ':' + String(key), connFocusIds: () => box.focus.slice(),
    connFocusSet: (ids) => { box.focus = (ids || []).slice(); },
    connFocusOnly: (id) => { box.focus = box.focus.length === 1 && box.focus[0] === id ? [] : [id]; },
    connFocusToggle: (id) => { const next = box.focus.slice(); const at = next.indexOf(id); if (at >= 0) next.splice(at, 1); else next.push(id); box.focus = next; },
    connFocusRange: (order, a, b) => { box.focus = order.slice(Math.min(a, b), Math.max(a, b) + 1); },
    submitSessConnection: (target, enabled, uids, opts) => {
      box.submits.push({ key: target.key, mode: target.mode, ids: target.ids, enabled, uids, quiet: !!(opts && opts.quiet) });
      return Promise.resolve(typeof box.submitHandler === 'function' ? box.submitHandler(target, enabled, uids, opts) : true);
    },
  };
  vm.createContext(box);
  vm.runInContext(slice('    // 手里选中的是哪一侧：两侧永远只有一侧有选中', '    function wireSessPop() {', 'connGraphClick')
    + '\nthis.click = connGraphClick; this.apply = connGraphApply; this.disconnect = connGraphDisconnectSelected; this.edgeIdOf = connEdgeIdOf;', box);
  return box;
}

function nodeTarget(kind, attrs) {
  const map = Object.assign({ 'data-conn-kind': kind }, attrs || {});
  const el = {
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null),
    closest: (selector) => (selector === '[data-conn-kind]' ? el : null),
  };
  return el;
}
const blank = { closest: () => null };
const sessionNode = (key, extra) => nodeTarget('session', Object.assign({ 'data-conn-key': key, 'data-conn-label': '会话' + key, 'data-conn-uids': '', 'data-conn-owner': 'uid-a', 'data-conn-cwd': 'E:\\x' }, extra || {}));
const accountNode = (uid) => nodeTarget('account', { 'data-conn-key': uid, 'data-conn-uid': uid });
const click = (box, target, opts) => box.click(Object.assign({ target }, opts || {}));

test('两个方向都能连，名单累加、可摘除与取消选中', () => {
  const box = graphSandbox();
  click(box, sessionNode('sess-1', { 'data-conn-uids': 'uid-a' }));
  assert.equal(box.connGraphPicked.mode, 'session');
  assert.deepEqual(Array.from(box.connGraphPicked.uids), ['uid-a']);
  click(box, accountNode('uid-b'));
  assert.equal(box.connGraphPending.action, 'link');
  assert.deepEqual(Array.from(box.connGraphPending.uids), ['uid-a', 'uid-b']);
  assert.equal(box.connGraphPending.accountUid, 'uid-b');
  assert.equal(box.connGraphPicked.mode, 'session');

  const box2 = graphSandbox();
  click(box2, accountNode('uid-b'));
  assert.equal(box2.connGraphPicked.mode, 'account');
  assert.equal(box2.connGraphPending, null, '选账号只选中');
  click(box2, sessionNode('sess-2'));
  assert.equal(box2.connGraphPending.action, 'link');
  assert.deepEqual(Array.from(box2.connGraphPending.uids), ['uid-b']);
  assert.equal(box2.connGraphPending.targets[0].key, 'sess-2');

  const box3 = graphSandbox();
  click(box3, accountNode('uid-a'));
  click(box3, accountNode('uid-a'));
  assert.equal(box3.connGraphPicked, null, '同账号再点取消选中');
  click(box3, sessionNode('sess-1'));
  click(box3, blank);
  assert.equal(box3.connGraphPicked, null);
  assert.equal(box3.connGraphPending, null);
  click(box3, sessionNode('sess-1'));
  click(box3, sessionNode('sess-1'));
  assert.equal(box3.connGraphPicked, null, '会话再点取消选中');
  assert.deepEqual(Array.from(box3.focus), []);

  const box4 = graphSandbox();
  click(box4, accountNode('uid-a'));
  click(box4, sessionNode('sess-1'));
  click(box4, sessionNode('sess-2'));
  assert.equal(box4.connGraphPending.targets.length, 2, '多选目标进入同一批确认');
  click(box4, sessionNode('sess-2'));
  assert.equal(box4.connGraphPending.targets.length, 1, '再点从待确认摘除');
  click(box4, sessionNode('sess-1'));
  assert.equal(box4.connGraphPending, null);
  assert.deepEqual(Array.from(box4.focus), ['account:uid-a'], '账号选中保留');
});

test('多选目标批量连接：逐条静默提交，全部收尾后只刷新一次', async () => {
  const box = graphSandbox();
  box.connModel = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: [], y: 0, h: 20 },
      'session:b': { kind: 'session', key: 'b', label: 'B', uids: ['uid-a'], y: 20, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 }, allY: 60, accX: 600,
  };
  click(box, sessionNode('a', { 'data-conn-label': 'A' }));
  click(box, sessionNode('b', { 'data-conn-label': 'B', 'data-conn-uids': 'uid-a' }), { ctrlKey: true });
  assert.deepEqual(Array.from(box.focus), ['session:a', 'session:b'], '同侧 Ctrl 多选');
  click(box, accountNode('uid-b'));
  assert.equal(box.connGraphPending.targets.length, 2);
  box.apply();
  await tick();
  const first = box.submits.find((item) => item.key === 'a');
  const second = box.submits.find((item) => item.key === 'b');
  assert.equal(box.submits.length, 2);
  assert.deepEqual(Array.from(first.uids), ['uid-b'], '原本没名单的只补这颗');
  assert.deepEqual(Array.from(second.uids), ['uid-a', 'uid-b'], '已有名单继续累加');
  assert.equal(first.enabled && second.enabled, true);
  assert.equal(first.quiet && second.quiet, true);
  assert.deepEqual(box.refreshes, { sessions: 1, settings: 1, list: 1 }, '收尾只刷新一次');
  assert.deepEqual(box.toasts, ['已连接 2 项 切换账号时会同步过去']);
});

test('全部账号写 null，具体账号收窄原本不限名单的会话', async () => {
  const model = {
    nodeByKey: {
      'session:a': { kind: 'session', key: 'a', label: 'A', uids: null, explicit: false, y: 0, h: 20 },
      'session:b': { kind: 'session', key: 'b', label: 'B', uids: ['uid-a'], explicit: true, y: 20, h: 20 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 }, allY: 60, accX: 600,
  };
  const narrow = graphSandbox();
  narrow.connModel = model;
  click(narrow, accountNode('uid-a'));
  click(narrow, sessionNode('a', { 'data-conn-label': 'A', 'data-conn-uids': 'all' }));
  narrow.apply();
  await tick();
  assert.deepEqual(Array.from(narrow.submits[0].uids), ['uid-a'], '原本不限账号的会话收窄成所选账号');

  const all = graphSandbox();
  all.connModel = model;
  click(all, sessionNode('a', { 'data-conn-label': 'A', 'data-conn-uids': 'all' }));
  click(all, sessionNode('b', { 'data-conn-label': 'B', 'data-conn-uids': '' }), { ctrlKey: true });
  click(all, accountNode('all'));
  assert.equal(all.connGraphPending.uids, null);
  all.apply();
  await tick();
  assert.equal(all.submits.length, 2);
  assert.ok(all.submits.every((item) => item.uids === null), '全部账号就是不限名单');
});

test('点线只选中连接，只读可查看但不能断开', async () => {
  const box = graphSandbox();
  click(box, accountNode('uid-b'));
  box.hitEdge = { kind: 'session', key: 'sess-9', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  click(box, blank);
  assert.equal(box.connGraphPending, null, '点线不生成旧待确认');
  assert.equal(box.connGraphPicked, null); assert.deepEqual(Array.from(box.focus), [], '选线清掉节点选择');
  const edgeId = box.edgeIdOf('session', 'sess-9', 'uid-a', 'uid-b');
  assert.deepEqual(Array.from(box.connEdgeSel), [edgeId], '只把这条线放进选中集合');
  assert.equal(box.submits.length, 0, '选线不发请求');
  click(box, blank, { ctrlKey: true });
  assert.deepEqual(Array.from(box.connEdgeSel), [], 'Ctrl 再点同一条取消');
  click(box, blank);
  box.hitEdge = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  click(box, blank, { ctrlKey: true });
  assert.equal(box.connEdgeSel.length, 2, 'Ctrl 点另一条累加');

  const ro = graphSandbox();
  ro.readOnly = true;
  ro.hitEdge = { kind: 'session', key: 'sess-9', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  click(ro, blank);
  const roId = ro.edgeIdOf('session', 'sess-9', 'uid-a', 'uid-b');
  assert.deepEqual(Array.from(ro.connEdgeSel), [roId], '只读也能选线查看');
  ro.disconnect();
  await tick();
  assert.equal(ro.submits.length, 0, '只读不发请求');
  assert.deepEqual(Array.from(ro.connEdgeSel), [roId], '只读不清掉查看中的线');
});

test('批量断开：继承名单只减一颗、同目标聚合与混合选中优先断线', async () => {
  const single = graphSandbox();
  const inherited = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E://x', uid: 'uid-b', y0: 0, y1: 0 };
  single.connModel = { edges: [inherited], nodeByKey: {} };
  single.effectiveUids = ['uid-b', 'uid-c'];
  single.hitEdge = inherited;
  click(single, blank);
  single.disconnect();
  await tick();
  assert.equal(single.submits.length, 1);
  assert.deepEqual(Array.from(single.submits[0].uids), ['uid-c'], '按有效名单减被点掉的账号，不通成全部账号');
  assert.equal(single.connEdgeSel.length, 0); assert.deepEqual(single.toasts, ['已断开 1 条连接']);

  const multi = graphSandbox();
  const e1 = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  const e2 = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-c' };
  multi.connModel = { edges: [e1, e2], nodeByKey: {} };
  multi.effectiveUids = ['uid-a', 'uid-b', 'uid-c'];
  multi.hitEdge = e1; click(multi, blank);
  multi.hitEdge = e2; click(multi, blank, { ctrlKey: true });
  multi.disconnect();
  await tick();
  assert.equal(multi.submits.length, 1, '同目标两条线合并一次提交');
  assert.deepEqual(Array.from(multi.submits[0].uids), ['uid-a']); assert.equal(multi.submits[0].quiet, true);

  const mixed = graphSandbox();
  const me = { kind: 'session', key: 'sess-1', owner: 'uid-a', cwd: 'E:\\x', uid: 'uid-b' };
  mixed.connModel = { edges: [me], nodeByKey: {} };
  mixed.effectiveUids = ['uid-a', 'uid-b'];
  mixed.focus = ['session:sess-1'];
  mixed.connEdgeSel = [mixed.edgeIdOf('session', 'sess-1', 'uid-a', 'uid-b')];
  let deletes = 0;
  mixed.openDeleteModal = () => { deletes += 1; };
  mixed.disconnect();
  await tick();
  assert.equal(mixed.submits.length, 1, '混合选中只提交断线');
  assert.deepEqual(Array.from(mixed.submits[0].uids), ['uid-a']); assert.equal(deletes, 0, '不触发删除会话');
  assert.deepEqual(Array.from(mixed.focus), [], '清掉节点选中避免二次误删');
});

test('图层聚焦按有效名单高亮：继承工作区就亮工作区账号，不误亮全部账号', () => {
  const code = [
    slice('    function connLayerFilter(groups, accounts) {', '    function renderConnLayers(groups, accounts) {', 'connLayerFilter'),
    slice('    function connSessionUids(s, group) {', '    function connGroupUids(group) {', 'connSessionUids'),
    slice('    function connGroupUids(group) {', '    // 键盘选中后把节点带到视野中间', 'connGroupUids'),
  ].join('\n');
  const state = { hidden: {}, focus: [] };
  const sandbox = {
    readConnLayerState: () => state,
    connLayerId: (kind, key) => kind + ':' + String(key),
    connGraphUidLabel: (uid) => (uid === 'all' ? '全部账号' : '账号' + uid),
    connGraphReadOnly: () => false,
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nthis.filter = connLayerFilter;', sandbox);
  const groups = [{ key: 'E:/p', label: 'P', uids: ['uid-a'], sessions: [
    { id: 's1', __connUids: ['uid-b'] }, { id: 's2' }, { id: 's3', __connUids: [] },
  ] }];
  const accounts = [{ uid: 'uid-a' }, { uid: 'uid-b' }];
  const related = (focus) => { state.focus = focus; return sandbox.filter(groups, accounts).nodeRelated; };
  let rel = related([{ id: 'session:s2', kind: 'session', key: 's2' }]);
  assert.equal(rel('account', 'uid-a'), true, '继承工作区名单');
  assert.equal(rel('account', 'all'), false, '继承名单不亮全部账号');
  rel = related([{ id: 'account:uid-a', kind: 'account', key: 'uid-a' }]);
  assert.equal(rel('session', 's2'), true);
  assert.equal(rel('session', 's1'), false, '显式名单不含它');
  assert.equal(rel('session', 's3'), false, '空名单不同步');
  rel = related([{ id: 'account:all', kind: 'account', key: 'all' }]);
  assert.equal(rel('session', 's2'), false, '工作区名单限制时不连全部账号');
  groups[0].uids = null;
  assert.equal(related([{ id: 'account:all', kind: 'account', key: 'all' }])('session', 's2'), true, '工作区不限账号时继承会话连全部账号');
  groups[0].sessions.push({ id: 's4', __connUids: null });
  groups[0].uids = ['uid-a'];
  rel = related([{ id: 'session:s4', kind: 'session', key: 's4' }]);
  assert.equal(rel('account', 'all'), true, '显式全部账号不被工作区收窄');
  assert.equal(rel('account', 'uid-a'), false);
});

test('任务组节点连线按 mode=task 携带整组会话 id 提交', async () => {
  const box = graphSandbox();
  box.connModel = {
    nodeByKey: {
      'task:__TASKS__': { kind: 'task', key: '__TASKS__', label: '任务', uids: ['uid-a'], ids: ['task-1', 'task-2'], y: 0, h: 28 },
      'account:uid-b': { kind: 'account', key: 'uid-b', y: 30, h: 28 },
    },
    accY: { 'uid-a': 0, 'uid-b': 30 }, allY: 60, accX: 600,
  };
  const taskNode = nodeTarget('task', {
    'data-conn-key': '__TASKS__', 'data-conn-label': '任务', 'data-conn-uids': 'uid-a', 'data-conn-ids': 'task-1,task-2',
  });
  click(box, taskNode);
  click(box, accountNode('uid-b'));
  assert.equal(box.connGraphPending.targets[0].mode, 'task');
  assert.deepEqual(Array.from(box.connGraphPending.targets[0].ids), ['task-1', 'task-2']);
  box.apply();
  await tick();
  assert.equal(box.submits.length, 1);
  assert.equal(box.submits[0].mode, 'task');
  assert.equal(box.submits[0].key, '__TASKS__');
  assert.deepEqual(Array.from(box.submits[0].ids), ['task-1', 'task-2']);
  assert.deepEqual(Array.from(box.submits[0].uids), ['uid-a', 'uid-b']);
});

test('只读、产品隔离与重注入的关键源码契约', () => {
  assert.match(injectSource, /function connGraphReadOnly\(\) \{ return isSharedPoolEnabledUI\(\); \}/, '共享池开启时只读');
  assert.match(injectSource, /'workdaddy\.connLayers\.v1\.' \+ String\(PROFILE_ID \|\| 'default'\)/, '图层键按产品分开');
  assert.match(injectSource, /'workdaddy\.exportFormat\.v1\.' \+ String\(PROFILE_ID \|\| 'default'\)/, '导出格式键按产品分开');
  assert.doesNotMatch(injectSource, /connPaintEdges/, '画线函数名不带 conn 前缀');
  assert.match(injectSource, /querySelectorAll\('\.wbs-conn-mask, #wbs-conn-graph'\)/, '重注入全量清理旧遮罩');
});
