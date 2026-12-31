'use strict';
// 会话按官方空间分组：索引解析、空空间渲染、批量勾选与排序行为。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const lib = require('../../lib.js');

const B = String.fromCharCode(92);
const spaces = [
  { id: 'space-workdaddy', name: 'WorkDaddy', primary_folder_path: null, create_folder_path: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_12_07_20-03-23', pinned: 0, sort_order: 1 },
  { id: 'space-course', name: '课程学习', primary_folder_path: 'E:' + B + '课程学习', create_folder_path: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_11_24_14-13-38', pinned: 1, sort_order: 3 },
];
const folders = [
  { space_id: 'space-workdaddy', path: 'E:' + B + 'WorkDaddy' },
  { space_id: 'space-course', path: 'E:' + B + '课程学习' },
  { space_id: 'space-course', path: 'E:' + B + '旁听课程' },
  { space_id: 'space-deleted', path: 'E:' + B + '已删除空间' },
];

test('空间索引保留显示名与排序，按目录反查且以官方 space_id 为准', () => {
  const index = lib.buildSpaceIndex(spaces, folders);
  assert.equal(index.supported, true);
  assert.equal(index.byId['space-workdaddy'].name, 'WorkDaddy');
  assert.deepEqual([index.byId['space-course'].order, index.byId['space-course'].pinned], [3, true]);
  assert.equal(index.byId['space-course'].path, 'E:' + B + '课程学习');
  assert.equal(index.byId['space-workdaddy'].path, 'E:' + B + 'WorkDaddy');
  const createOnly = lib.buildSpaceIndex([
    { id: 'space-new', name: '新建空间', primary_folder_path: null, create_folder_path: 'E:' + B + 'WorkBuddy' + B + 'spaces' + B + '2026_12_09_13-00-00', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(createOnly.byId['space-new'].path, 'E:' + B + 'WorkBuddy' + B + 'spaces' + B + '2026_12_09_13-00-00');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:' + B + '旁听课程' }, index).id, 'space-course');
  assert.equal(lib.resolveSessionSpace({ cwd: 'e:/workdaddy' }, index).id, 'space-workdaddy', '斜杠方向与大小写不拆组');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_12_07_20-03-23' }, index).id, 'space-workdaddy');
  assert.equal(lib.resolveSessionSpace({ cwd: 'D:' + B + '独立项目' }, index), null);
  assert.equal(lib.resolveSessionSpace({ cwd: '' }, index), null);
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-course', cwd: 'D:' + B + '别的地方' }, index).id, 'space-course', 'space_id 是权威归属');
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-deleted', cwd: 'E:' + B + 'WorkDaddy' }, index).id, 'space-workdaddy', '已删除空间退回目录反查');
  const empty = lib.emptySpaceIndex();
  assert.equal(empty.supported, false);
  assert.equal(lib.resolveSessionSpace({ space_id: 'x', cwd: 'E:' + B + 'WorkDaddy' }, empty), null);
});

test('官方 seed 空壳空间按 WorkBuddy 侧边栏口径隐藏', () => {
  const { createSharedPoolConfig } = require('../../../scripts/shared-pool-config.js');
  const config = createSharedPoolConfig({ path, readMeta: () => ({}), writeMeta() {}, ensureAutoCopyMeta: (meta) => meta || {} });
  const index = config.buildSpaceIndex([
    { id: 'seed-empty', source_kind: 'seed', name: 'CodeBin', create_folder_path: 'D:\\proj' },
    { id: 'seed-folder', source_kind: 'seed', name: '课程', create_folder_path: 'D:\\course' },
    { id: 'user-empty', source_kind: 'user', name: '我的分组', create_folder_path: 'D:\\mine' },
  ], [{ space_id: 'seed-folder', path: 'D:\\course' }]);
  assert.deepEqual([index.byId['seed-empty'].sourceKind, index.byId['seed-empty'].folderCount], ['seed', 0]);
  assert.deepEqual([index.byId['seed-folder'].folderCount, index.byId['user-empty'].sourceKind], [1, 'user']);
  assert.equal(config.isHiddenEmptySeedSpace({ sourceKind: 'seed', folderCount: 0, sessionCount: 0, pinned: false }), true);
  assert.equal(config.isHiddenEmptySeedSpace({ sourceKind: 'seed', folderCount: 0, sessionCount: 1, pinned: false }), false);
  assert.equal(config.isHiddenEmptySeedSpace({ sourceKind: 'seed', folderCount: 1, sessionCount: 0, pinned: false }), false);
  assert.equal(config.isHiddenEmptySeedSpace({ sourceKind: 'seed', folderCount: 0, sessionCount: 0, pinned: true }), false);
  assert.equal(config.isHiddenEmptySeedSpace({ sourceKind: 'user', folderCount: 0, sessionCount: 0, pinned: false }), false);
});

test('多个账号共用同一目录时按账号分域取各自空间名', () => {
  const index = lib.buildSpaceIndex([
    { id: 'space-a', user_id: 'uid-a', name: 'A 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
    { id: 'space-b', user_id: 'uid-b', name: 'B 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:////Shared', user_id: 'uid-a' }, index).name, 'A 的项目');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:/shared', user_id: 'uid-b' }, index).name, 'B 的项目');
  const onlyA = lib.buildSpaceIndex([
    { id: 'space-a', user_id: 'uid-a', name: 'A 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:/shared', user_id: 'uid-b' }, onlyA), null, '严格分域不能借用他人空间');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:////Shared' }, onlyA).name, 'A 的项目', '无 user_id 历史行走全局兜底');
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-a', cwd: 'D:' + B + 'elsewhere', user_id: 'uid-b' }, onlyA).name, 'A 的项目');
});

function renderSessions(sessions, spaceRows, stateExtra, hooks) {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('    function isTaskSessionRecordUI(s) {');
  const end = source.indexOf('    function updateAutoCopyAllButton() {');
  assert.ok(start > 0 && end > start, 'renderSessions 源码切片失败');
  const code = source.slice(start, end);
  assert.match(code, /function sessionSpacesUI\(\) \{/);
  const listEl = { innerHTML: '', querySelector: () => null };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: spaceRows, selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0, sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const esc = (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sandbox = {
    sessionsState: state, esc, escAttr: esc, sessTr: (value) => value, fmtHumanTime: () => '刚刚',
    sessionCopySizeText: () => '1 KB', EXPORT_ICON: '<svg class="wbs-sess-export-icon" aria-hidden="true"></svg>',
    sessionCopyCountText: (n) => String(n), shortWs: (w) => String(w || '').split(/[\\/]/).pop() || '',
    updateAutoCopyAllButton() {}, updateAutomationSyncButton() {}, updateSharedPoolButton() {}, updateSessionSummary() {}, bindSessEvents() {},
    sessionsPane: { querySelector: (selector) => (selector === '#wbs-sess-list' ? listEl : selector === '#wbs-sess-count' ? countEl : null) },
    root: {}, toast() {}, ...(hooks || {}),
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

test('空空间渲染为空分组，区分空间为空与筛选挡住，归属提示优先', () => {
  const { html } = renderSessions([], [
    { id: 'space-empty', uid: 'uid-a', name: 'TraeDaddy', order: 1, pinned: false, path: 'E:\\TraeDaddy', sessionCount: 0 },
    { id: 'space-filtered', uid: 'uid-a', name: '课程学习', order: 3, pinned: false, path: 'E:\\课程学习', sessionCount: 4 },
    { id: 'space-other', uid: 'uid-b', name: '别的账号的空间', order: 0, pinned: true, path: 'D:\\x', sessionCount: 0 },
  ]);
  assert.match(html, /TraeDaddy/);
  assert.match(html, /该空间还没有会话/);
  assert.match(html, /当前筛选下没有会话/);
  assert.equal((html.match(/wbs-sess-row-empty/g) || []).length, 2);
  assert.doesNotMatch(html, /别的账号的空间/, '不能铺入别的账号空间');
  assert.equal((html.match(/class="wbs-ws-check"/g) || []).length, 0, '空组没有整组勾选框');

  const mismatch = renderSessions([], [
    { id: 'space-empty', uid: 'uid-a', name: '空空间', order: 1, pinned: false, path: 'E:\\空空间', sessionCount: 0 },
  ], { sharedPool: { enabled: true }, ownership: { mismatch: true, otherTotal: 3 } });
  assert.match(mismatch.html, /归属其他账号/);
  assert.doesNotMatch(mismatch.html, /该空间还没有会话/);
});

test('批量模式下整组勾选框只出现在含会话空间，半选与全选状态正确', () => {
  const spaceRows = [
    { id: 'space-work', uid: 'uid-a', name: 'WorkDaddy', order: 1, pinned: false, path: 'E:\\WorkDaddy', sessionCount: 2 },
    { id: 'space-empty', uid: 'uid-a', name: '空空间', order: 2, pinned: false, path: 'E:\\空空间', sessionCount: 0 },
  ];
  const rows = [
    { id: 's1', user_id: 'uid-a', title: '会话一', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', totalBytes: 10, last_activity_at: 2 },
    { id: 's2', user_id: 'uid-a', title: '会话二', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', totalBytes: 20, last_activity_at: 1 },
  ];
  const wsTag = (html) => (/<input type="checkbox" class="wbs-ws-check"[^>]*>/.exec(html) || [''])[0];
  const partial = renderSessions(rows, spaceRows, { batchMode: true, selected: { s1: true } });
  assert.equal((partial.html.match(/class="wbs-ws-check"/g) || []).length, 1, '空空间没有整组勾选框');
  assert.equal((partial.html.match(/wbs-sess-group-head"/g) || []).length, 2, '有会话的空间不重复补空组');
  assert.match(partial.html, /该空间还没有会话/);
  const tag = wsTag(partial.html);
  assert.match(tag, /data-indeterminate="1"/, '部分选中显示半选');
  assert.match(tag, /aria-checked="mixed"/);
  assert.doesNotMatch(tag, /\schecked(?=\s|>)/);
  assert.match(wsTag(renderSessions(rows, spaceRows, { batchMode: true, selected: { s1: true, s2: true } }).html), /\schecked(?=\s|>)/);
  const noneTag = wsTag(renderSessions(rows, spaceRows, { batchMode: true, selected: {} }).html);
  assert.doesNotMatch(noneTag, /\schecked(?=\s|>)|data-indeterminate/);
  const headStart = partial.html.indexOf('wbs-sess-group-head');
  const head = partial.html.slice(headStart, partial.html.indexOf('</div>', headStart));
  assert.ok(head.indexOf('wbs-sess-group-activity') < head.indexOf('wbs-ws-check'), '组头勾选框在最右');
});

test('按最近活动倒序，空组按后端顺序垫底；任务组按活动参与排序', () => {
  const { html } = renderSessions([
    { id: 's1', user_id: 'uid-a', title: '会话一', cwd: 'E:\\has', spaceId: 'space-has', spaceName: '有会话', spaceOrder: 0, spacePinned: false, totalBytes: 10, last_activity_at: 1 },
  ], [
    { id: 'space-empty-first', uid: 'uid-a', name: '空一', order: 0, pinned: false, path: 'E:\\a', sessionCount: 0 },
    { id: 'space-has', uid: 'uid-a', name: '有会话', order: 0, pinned: false, path: 'E:\\has', sessionCount: 1 },
    { id: 'space-empty-second', uid: 'uid-a', name: '空二', order: 0, pinned: false, path: 'E:\\b', sessionCount: 0 },
  ]);
  const active = html.indexOf('有会话');
  assert.ok(active >= 0 && html.indexOf('空一') > active && html.indexOf('空二') > html.indexOf('空一'), '空组垫底并保持后端顺序');

  const spaceRows = [{ id: 'space-work', uid: 'uid-a', name: 'WorkDaddy', order: 1, pinned: false, path: 'E:\\WorkDaddy', sessionCount: 1 }];
  const workSession = { id: 's1', user_id: 'uid-a', title: '刚用过的会话', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', spaceOrder: 1, spacePinned: false, totalBytes: 10, last_activity_at: 900 };
  const older = renderSessions([
    { id: 'task-1', user_id: 'uid-a', title: '旧的一次性任务', is_playground: 1, totalBytes: 10, last_activity_at: 100 }, workSession,
  ], spaceRows);
  assert.ok(older.html.indexOf('刚用过的会话') >= 0 && older.html.indexOf('wbs-sess-tasks') > older.html.indexOf('刚用过的会话'), '任务组较旧排在空间后');
  const newer = renderSessions([
    { id: 'task-1', user_id: 'uid-a', title: '刚跑过的一次性任务', is_playground: 1, totalBytes: 10, last_activity_at: 990 }, workSession,
  ], spaceRows);
  assert.ok(newer.html.indexOf('wbs-sess-tasks') >= 0 && newer.html.indexOf('wbs-sess-tasks') < newer.html.indexOf('刚用过的会话'), '任务组较新排在空间前');
});

test('无会话无空间保留空态，空列表仍刷新概要行', () => {
  const plain = renderSessions([], [], {});
  assert.match(plain.html, /wbs-empty/);
  assert.match(plain.html, /当前筛选下没有会话/);
  let countCalls = 0;
  renderSessions([], [], {}, { updateSessCount: () => { countCalls += 1; } });
  assert.equal(countCalls, 1, '空列表分支也要走 updateSessCount');
});

test('空空间删除按钮携带分组信息，非空或被筛选挡住不按分组删除', () => {
  const empty = renderSessions([], [
    { id: 'space-empty', uid: 'uid-a', name: '空分组', order: 1, pinned: false, path: 'E:\\empty', sessionCount: 0 },
  ]);
  assert.match(empty.html, /data-sess-part="group-delete"[^>]*data-space-id="space-empty"[^>]*data-space-delete="1"/);
  assert.match(empty.html, /删除该分组/);
  const filtered = renderSessions([], [
    { id: 'space-filtered', uid: 'uid-a', name: '被筛选挡住', order: 1, pinned: false, path: 'E:\\filtered', sessionCount: 4 },
  ]);
  assert.match(filtered.html, /data-space-id="space-filtered"/);
  assert.doesNotMatch(filtered.html, /data-space-delete="1"/);
  assert.match(filtered.html, /删除该工作区下全部会话/);
});

test('空分组删除调用空间删除接口并刷新列表', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('    function deleteEmptySpaceGroup(spaceId, groupKey) {');
  const end = source.indexOf('    // 确认框里把落点写成人能核对的名单', start);
  assert.ok(start > 0 && end > start, '删除空分组源码切片失败');
  const calls = [], toasts = [];
  const sandbox = {
    api: (url, opts) => { calls.push({ url, opts }); return Promise.resolve({ ok: true }); },
    sessionsState: { spaces: [{ id: 'space-empty', name: '空分组' }], wsExpanded: { 'uid-a::space:space-empty': 6 } },
    loadSessions: () => { calls.push({ url: 'reload' }); return Promise.resolve({ ok: true }); },
    toast: (message, isErr) => toasts.push({ message, isErr: !!isErr }), root: {},
    confirmSessRisk: (opts) => opts.submit(),
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.del = deleteEmptySpaceGroup;', sandbox);
  sandbox.del('space-empty', 'uid-a::space:space-empty');
  await new Promise((resolve) => setImmediate(resolve));
  const req = calls.find((item) => item.url === '/api/sessions/space-delete');
  assert.ok(req && req.opts.method === 'POST');
  assert.deepEqual(JSON.parse(req.opts.body), { id: 'space-empty' });
  assert.equal(calls.some((item) => item.url === 'reload'), true);
  assert.equal(sandbox.sessionsState.spaces.length, 0);
  assert.equal(sandbox.sessionsState.wsExpanded['uid-a::space:space-empty'], undefined);
  assert.equal(toasts.some((item) => item.message === '已删除分组' && !item.isErr), true);
});

test('工作区半选状态随单条勾选实时更新', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('    function syncSessWsChecks() {');
  const end = source.indexOf('    // 全选按钮', start);
  assert.ok(start > 0 && end > start, 'syncSessWsChecks 源码切片失败');
  const check = {
    checked: true, indeterminate: false, attrs: { 'data-ws': 'ws-key' },
    getAttribute(name) { return this.attrs[name] || null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
  };
  const state = { uid: 'uid-a', batchMode: true, minBytes: 0, selected: { s1: true },
    list: [{ id: 's1', user_id: 'uid-a', cwd: 'E:\\WorkDaddy', totalBytes: 10 }, { id: 's2', user_id: 'uid-a', cwd: 'E:\\WorkDaddy', totalBytes: 20 }] };
  const sandbox = {
    sessionsState: state,
    sessionsPane: { querySelector: (sel) => (sel === '#wbs-sess-list' ? { querySelectorAll: (s) => (s === '.wbs-ws-check' ? [check] : []) } : null) },
    filteredSessions: () => state.list, isTaskSessionRecordUI: () => false, sessionGroupKeyUI: () => 'ws-key',
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  sandbox.syncSessWsChecks();
  assert.deepEqual([check.checked, check.indeterminate, check.getAttribute('aria-checked')], [false, true, 'mixed']);
  state.selected = { s1: true, s2: true };
  sandbox.syncSessWsChecks();
  assert.deepEqual([check.checked, check.indeterminate], [true, false]);
  state.selected = {};
  sandbox.syncSessWsChecks();
  assert.deepEqual([check.checked, check.indeterminate], [false, false]);
});
