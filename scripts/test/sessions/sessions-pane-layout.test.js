'use strict';
// 会话页主界面排版与交互行为锁：菜单状态机、二次确认与关键结构契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function sliceSource(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `${label} 源码切片失败`);
  return injectSource.slice(start, end);
}

function fakeElement(id) {
  const listeners = {};
  return {
    id, hidden: true, attrs: { 'aria-expanded': 'false' }, focused: false, _items: [],
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name]; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(type, event) { (listeners[type] || []).forEach((fn) => fn(event)); },
    focus() { this.focused = true; },
    querySelectorAll() { return this._items; },
    contains() { return true; },
  };
}

function menuSandbox() {
  const code = sliceSource('    var sessMoreMenuOpen = false;', '    function wireSessionsPane() {', '其他设置菜单');
  const trigger = fakeElement('wbs-sess-other');
  const menu = fakeElement('wbs-sess-other-menu');
  const items = ['wbs-sess-restore-backup', 'wbs-sess-reclaim-owner', 'wbs-sess-import', 'wbs-sess-duplicates', 'wbs-sess-purge', 'wbs-sess-refresh']
    .map((id) => Object.assign(fakeElement(id), { hidden: false, disabled: false }));
  menu._items = items;
  const listeners = [];
  const sandbox = {
    sessionsPane: { querySelector: (sel) => (sel === '#wbs-sess-other-menu' ? menu : sel === '#wbs-sess-other' ? trigger : null) },
    document: { activeElement: null },
    listen: (target, type, fn, capture) => listeners.push({ target, type, fn, capture }),
    Array, Object,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'inject-sessMoreMenu.js' });
  sandbox.wireSessMoreMenu();
  return { trigger, menu, items, outsideClick: listeners.find((entry) => entry.type === 'pointerdown'), sandbox };
}

function fakeNode(id) {
  const node = { id, textContent: '', innerHTML: '', disabled: false, hidden: false, isConnected: true, focused: false, style: {}, attrs: {}, classes: {}, onclick: null };
  node.classList = {
    add: (name) => { node.classes[name] = true; },
    remove: (name) => { delete node.classes[name]; },
    toggle: (name, on) => { node.classes[name] = !!on; },
    contains: (name) => !!node.classes[name],
  };
  node.setAttribute = (name, value) => { node.attrs[name] = String(value); };
  node.removeAttribute = (name) => { delete node.attrs[name]; };
  node.focus = () => { node.focused = true; };
  return node;
}

function riskSource() {
  return sliceSource('    function confirmSessRisk(opts) {', '    function postSyncMode(mode, opts) {', 'confirmSessRisk');
}

function riskSandbox() {
  const nodes = { title: fakeNode('title'), body: fakeNode('body'), ok: fakeNode('ok'), cancel: fakeNode('cancel'), mask: fakeNode('mask'), settings: fakeNode('settings') };
  nodes.settings.hidden = true;
  const map = {
    '#wbs-sess-modal-title': nodes.title, '#wbs-sess-modal-body': nodes.body, '#wbs-sess-modal-ok': nodes.ok,
    '#wbs-sess-modal-cancel': nodes.cancel, '#wbs-sess-modal': nodes.mask, '#wbs-sess-settings-modal': nodes.settings,
  };
  const timers = [];
  const shown = [];
  const sandbox = {
    sessionsState: {},
    sessionsPane: { querySelector: (sel) => map[sel] || null },
    sessTr: (value) => value,
    esc: (value) => String(value),
    showSessModal: (on) => shown.push(on),
    closeSessPop: () => {},
    setBuildTimeout: (fn, ms) => timers.push({ fn, ms }),
  };
  vm.createContext(sandbox);
  vm.runInContext(riskSource(), sandbox, { filename: 'inject-confirmSessRisk.js' });
  return { nodes, timers, shown, sandbox };
}

test('其他设置菜单：打开聚焦第一项，点外与 Esc 收起，方向键移动，点项先收起', () => {
  const { trigger, menu, items, outsideClick, sandbox } = menuSandbox();
  const click = () => trigger.fire('click', { preventDefault() {}, stopPropagation() {} });
  click();
  assert.deepEqual([menu.hidden, trigger.getAttribute('aria-expanded'), items[0].focused], [false, 'true', true]);
  assert.equal(outsideClick && outsideClick.capture, true, '点外收起挂在捕获阶段');
  outsideClick.fn({ target: { closest: () => null } });
  assert.deepEqual([menu.hidden, trigger.getAttribute('aria-expanded')], [true, 'false']);

  click();
  let prevented = false;
  menu.fire('keydown', { key: 'Escape', preventDefault() { prevented = true; }, stopPropagation() {} });
  assert.deepEqual([prevented, menu.hidden, trigger.focused], [true, true, true]);

  click();
  sandbox.document.activeElement = items[0];
  const key = (name) => menu.fire('keydown', { key: name, preventDefault() {}, stopPropagation() {} });
  key('ArrowDown');
  assert.equal(items[1].focused, true);
  key('End');
  assert.equal(items[items.length - 1].focused, true);
  key('Escape');
  click();
  menu.fire('click', { target: { closest: (sel) => (sel === '[role="menuitem"]' ? items[2] : null) } });
  assert.equal(menu.hidden, true, '选中任一项要立刻收起');
});

test('危险确认先置灰 700ms，焦点在取消，计时到了才能提交一次', () => {
  const { nodes, timers, sandbox } = riskSandbox();
  let submitted = 0;
  sandbox.confirmSessRisk({ title: '开启共享会话池', lines: ['会备份并合并重复副本'], okText: '备份并开启', danger: true, submit: () => { submitted += 1; } });
  assert.deepEqual([nodes.ok.disabled, nodes.ok.classes['wbs-modal-danger'], nodes.cancel.focused], [true, true, true]);
  nodes.ok.onclick();
  assert.equal(submitted, 0, '置灰期间点确定不能提交');
  const timer = timers.find((entry) => entry.ms === 700);
  assert.ok(timer, '要挂 700ms 冷却');
  timer.fn();
  assert.equal(nodes.ok.disabled, false);
  nodes.ok.onclick();
  assert.deepEqual([submitted, sandbox.sessionsState.syncRiskCancel], [1, null], '确认一次且先撤掉回退钩子');
});

test('普通确认不用等，取消与确认只执行各自一次', () => {
  const { nodes, timers, sandbox } = riskSandbox();
  let cancelled = 0;
  let submitted = 0;
  sandbox.confirmSessRisk({ title: '关闭同步', lines: ['新会话不再同步'], okText: '关闭同步', onCancel: () => { cancelled += 1; }, submit: () => { submitted += 1; } });
  assert.deepEqual([nodes.ok.disabled, timers.length, typeof sandbox.sessionsState.syncRiskCancel], [false, 0, 'function']);
  sandbox.sessionsState.syncRiskCancel();
  assert.equal(cancelled, 1, '取消执行回退');
  nodes.ok.onclick();
  assert.deepEqual([submitted, cancelled], [1, 1], '点确定之后回退钩子不能再跑');
});

test('会话页结构：组头无计数，批量动作只在概要行，其他设置是下拉菜单', () => {
  const render = sliceSource('    function isTaskSessionRecordUI(s) {', '    function updateAutoCopyAllButton() {', 'renderSessions');
  assert.doesNotMatch(render, /data-sess-part="group-count"|groupCountText/);
  assert.match(render, /groupToggleHtml \+[\s\S]{0,20}'<span class="wbs-sess-group-name">/);

  assert.doesNotMatch(injectSource, /id="wbs-sess-batchbar"|id="wbs-sess-check-all"/);
  assert.doesNotMatch(injectSource, /id="wbs-sess-copy"[^>]*>同步<\/button>/);
  assert.match(injectSource, /id="wbs-sess-export"[^>]*title="导出所选会话"[^>]*hidden>/);
  assert.match(injectSource, /id="wbs-sess-delete"[^>]*title="删除所选会话"[^>]*hidden>/);
  assert.match(injectSource, /ex\.hidden = !sessionsState\.batchMode;/);
  assert.match(injectSource, /dl\.disabled = !n;/);
  assert.match(injectSource, /openSessionExportDialog\(ids, ''\)/);
  assert.match(injectSource, /openDeleteModal\(ids\)/);
  const rowAt = injectSource.indexOf("(batch ? '' : sessLinkControl('session'");
  const row = injectSource.slice(rowAt, rowAt + 420);
  assert.ok(rowAt > 0 && /sessLinkControl\('session'[\s\S]*sessRowExport\(s\) \+ sessRowDelete\(s\)/.test(row));
  assert.ok(row.indexOf('wbs-sess-size') < row.indexOf('wbs-sess-check'), '勾选框在最右');
  assert.match(injectSource, /workspaceLink \+ sessGroupExport\(groupKey, 'workspace'\) \+ sessGroupDelete\(groupKey, 'workspace', group\.spaceId, arr\.length === 0 && Number\(group\.spaceSessionCount \|\| 0\) === 0\)/);

  assert.doesNotMatch(injectSource, /wbs-sess-other-modal|wbs-sess-other-dialog|wbs-sess-settings-modal/);
  const menu = injectSource.slice(injectSource.indexOf('id="wbs-sess-other-menu"'), injectSource.indexOf('id="wbs-sess-import-file"'));
  for (const id of ['wbs-sess-restore-backup', 'wbs-sess-reclaim-owner', 'wbs-sess-import', 'wbs-sess-duplicates', 'wbs-sess-purge', 'wbs-sess-refresh']) {
    assert.match(menu, new RegExp('id="' + id + '"'), '菜单项缺失: ' + id);
  }
  assert.match(injectSource, /sessionsPane\.querySelector\('#wbs-sess-restore-backup'\)/);
});

test('概要行常驻折叠与统计，同步方式为切换按钮，任务入口不塞进执行范围', () => {
  const statusStart = injectSource.indexOf('<div class="wbs-sess-status" id="wbs-sess-status">');
  const status = injectSource.slice(statusStart, injectSource.indexOf('id="wbs-sess-copy-progress"', statusStart));
  assert.ok(statusStart > 0);
  assert.match(status, /id="wbs-sess-fold"[^>]*aria-expanded="true"/);
  assert.ok(status.indexOf('wbs-sess-fold') < status.indexOf('wbs-sess-count') && status.indexOf('wbs-sess-count') < status.indexOf('id="wbs-sess-batch"'));
  assert.doesNotMatch(status, /<div class="wbs-sess-status" hidden>/);
  assert.match(injectSource, /if \(statusRow\) statusRow\.hidden = false;/);
  const summary = sliceSource('    function updateSessionSummary(countEl) {', '    function isSharedPoolEnabledUI() {', 'summary');
  assert.match(summary, /共 <strong>' \+ sessionCopyCountText/);
  assert.match(summary, /总大小 <strong>' \+ sessionCopySizeText/);
  assert.doesNotMatch(summary, /已连接/);

  const bar = sliceSource('id="wbs-sess-syncbar"', 'id="wbs-sess-copy-progress"', 'syncbar');
  assert.match(bar, /id="wbs-sess-auto-automations"/);
  assert.match(bar, /<option value="per-account">[\s\S]*<option value="once">/);
  const linkbar = sliceSource('id="wbs-sess-linkbar"', 'id="wbs-sess-syncbar"', 'linkbar');
  assert.match(linkbar, /id="wbs-sess-mode-seg" role="group" aria-label="同步方式"/);
  for (const mode of ['off', 'session', 'pool']) assert.match(linkbar, new RegExp('data-mode="' + mode + '"'));
  assert.match(linkbar, /id="wbs-sess-targets-btn"[\s\S]*id="wbs-sess-graph-btn"/);
  assert.match(linkbar, /id="wbs-sess-targetswrap" hidden/);
  assert.match(injectSource, /targetsWrap\.hidden = loading \|\| mode !== 'session';/);
  assert.doesNotMatch(injectSource, /wbs-sess-mode-select/);

  const scope = bar.indexOf('id="wbs-sess-official-scope"');
  const btn = bar.indexOf('<button class="wbs-sess-bbtn wbs-sess-official-list"', scope);
  const between = bar.slice(scope, btn);
  assert.ok(scope > 0 && btn > scope);
  assert.equal((between.match(/<\/div>/g) || []).length, 1);
  assert.ok(!between.includes('<button'), '任务入口不能在执行范围那格里');
  assert.match(injectSource, /listBtn\.hidden = !sessionsState\.officialAutomations;/);
});

test('下拉弹层与选中行只用主题令牌，同步栏标签不折行且箭头跟随主题色', () => {
  const base = sliceSource('@supports (appearance:base-select)', "'.wbs-sess-seg-btn{", 'base-select');
  assert.doesNotMatch(base, /--wb-accent-blue/);
  assert.match(base, /option:checked\{background:color-mix\(in srgb,var\(--wb-color-text-primary/);
  assert.doesNotMatch(injectSource, /\.wbs-sess-select:focus\{outline:none;border-color:var\(--wb-accent-blue/);
  assert.match(injectSource, /\.wbs-sess-row:has\(input:checked\)\{background:color-mix\(in srgb,var\(--wb-color-text-primary/);
  assert.match(injectSource, /\.wbs-sess-row input\{margin:2px 0 0;accent-color:var\(--wb-button-primary-bg/);
  assert.match(injectSource, /\.wbs-sess-linkbar \.wbs-sess-flabel,\.wbs-sess-syncbar>\.wbs-sess-flabel\{width:auto;[^']*white-space:nowrap\}/);
  const render = sliceSource('function renderSyncSettings(', 'function linkedCounts(', 'renderSyncSettings');
  assert.match(render, /targetsBtn\.querySelector\('\.wbs-sess-targets-label'\)/);
  assert.ok(!/targetsBtn\.textContent =/.test(render), '不得整块覆盖按钮内容');
  const caret = injectSource.match(/\.wbs-sess-caret\{[^']*\}/);
  assert.ok(caret && /color:var\(--wb-icon-tertiary/.test(caret[0]));
});

test('同步档位切换与目标账号应用都走二次确认', () => {
  const setMode = sliceSource('    function setSyncMode(next) {', '    // 关池后再改档：', 'setSyncMode');
  assert.doesNotMatch(setMode, /toggleSharedPool\(true\)/, '池档不能绕过确认直接开池');
  assert.match(setMode, /confirmSharedPoolEnable\(\{ onCancel: function \(\) \{ renderSyncSettings\(\); \} \}\)/);
  assert.equal((setMode.match(/onCancel: function \(\) \{ renderSyncSettings\(\); \}/g) || []).length, 3);
  const apply = sliceSource('    function applySessPop() {', '    function disconnectSessPop() {', 'applySessPop');
  assert.match(apply, /confirmSessRisk\(\{/);
  assert.match(apply, /syncTargetScopeText\(itemUids\)/);
  assert.match(apply, /submitSessConnection\(ctx, true, itemUids\)/);
  const disconnect = sliceSource('    function disconnectSessPop() {', '    function submitSessConnection(', 'disconnectSessPop');
  assert.match(disconnect, /confirmSessRisk\(\{/);
});
