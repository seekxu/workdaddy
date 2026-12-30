'use strict';

// 会话单条/批量同步：共享池门禁、目标账号筛选、行内入口与英文译文。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function sliceSource(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, '源码切片失败: ' + from);
  return injectSource.slice(start, end);
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
const escapeHtml = (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const normalSession = { id: 'sess-1', user_id: 'uid-a', title: '普通会话', cwd: 'E:\\WorkDaddy', spaceId: 'space-1', spaceName: 'WorkDaddy', spaceOrder: 1, totalBytes: 10, last_activity_at: 1 };
const taskSession = { id: 'task-1', user_id: 'uid-a', title: '单一任务', cwd: '', is_playground: 1, totalBytes: 0, last_activity_at: 1 };

function renderSessionsInSandbox(sessions, stateExtra) {
  const code = sliceSource('    function isTaskSessionRecordUI(s) {', '    function updateAutoCopyAllButton() {');
  const listEl = { innerHTML: '', querySelector: () => null };
  const countEl = { innerHTML: '' };
  const state = { uid: 'uid-a', list: sessions, spaces: [], selected: {}, wsExpanded: {}, minBytes: 0, batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0, sharedPool: { enabled: false }, accounts: [], ...stateExtra };
  const sandbox = {
    sessionsState: state, esc: escapeHtml, escAttr: escapeHtml, sessTr: (v) => v, fmtHumanTime: () => '刚刚',
    sessionCopySizeText: () => '1 KB', EXPORT_ICON: '<svg class="wbs-sess-export-icon" aria-hidden="true"></svg>',
    sessionCopyCountText: (n) => String(n), shortWs: (w) => String(w || '').split(/[\\/]/).pop() || '',
    updateAutoCopyAllButton() {}, updateAutomationSyncButton() {}, updateSharedPoolButton() {}, updateSessionSummary() {}, bindSessEvents() {},
    sessionsPane: { querySelector: (sel) => (sel === '#wbs-sess-list' ? listEl : sel === '#wbs-sess-count' ? countEl : null) },
    root: {}, toast() {}, canonicalWorkspaceUI: (value) => String(value || ''),
    syncTargetUidsFor: (kind, key, uid, cwd) => {
      const s = state.syncSettings || {}, t = s.targets || {};
      const map = kind === 'session' && s.sessionLineages && s.sessionLineages[String(uid || '')];
      const hit = map && s.sessionTargets ? s.sessionTargets[map[String(key)]] : null;
      if (Array.isArray(hit)) return hit.map(String);
      const ws = t.workspaces && t.workspaces[String(cwd || key)];
      if (Array.isArray(ws)) return ws.map(String);
      return Array.isArray(t.default) ? t.default.map(String) : null;
    },
    syncTargetAccounts: (uids) => {
      const accounts = state.syncSettings && Array.isArray(state.syncSettings.accounts) ? state.syncSettings.accounts : [];
      return uids ? accounts.filter((a) => uids.map(String).indexOf(String(a.uid)) >= 0) : accounts.slice();
    },
    syncChipLabel: (account) => String((account && account.nickname) || 'A').slice(0, 1),
    resolveAccountLabel: (account, fallback) => String((account && (account.nickname || account.uid)) || fallback || ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

function syncTagMarkup(html, kind) {
  const at = html.indexOf('data-link-kind="' + kind + '"');
  if (at < 0) return '';
  const end = html.indexOf('</button>', at);
  return html.slice(html.lastIndexOf('<button', at), end < 0 ? html.length : end);
}
const firstSyncTag = (html) => (html.match(/<button class="wbs-sess-link[^"]*"[^>]*data-link-kind="session"[^>]*>/) || [''])[0];

test('共享会话池开启时逐条连接胶囊收起，删除与导出仍在', () => {
  const { html } = renderSessionsInSandbox([normalSession, taskSession], { sharedPool: { enabled: true } });
  assert.equal((html.match(/<button class="wbs-sess-link[^"]*"[^>]*>/g) || []).length, 0);
  assert.equal((html.match(/data-sess-part="row-delete"/g) || []).length, 2);
  assert.equal((html.match(/data-sess-part="row-export"/g) || []).length, 2);
});
test('同步设置未到时按未连接渲染，读到后按账号名单重画', () => {
  const single = Object.assign({}, normalSession, { autoCopySession: true });
  const empty = renderSessionsInSandbox([single], { sharedPool: { enabled: false }, syncSettings: null });
  assert.doesNotMatch(firstSyncTag(empty.html), /is-on/);
  assert.doesNotMatch(empty.html, /wbs-sess-link-none/);
  const linked = renderSessionsInSandbox([single], { sharedPool: { enabled: false }, syncSettings: { mode: 'session', accounts: [{ uid: 'uid-b', nickname: '贝塔' }], targets: { default: null, workspaces: {}, sessions: {} } } });
  assert.match(firstSyncTag(linked.html), /is-on/);
  assert.match(linked.html, /class="wbs-sess-link-av wbs-sess-link-all"/);
  assert.equal((linked.html.match(/class="wbs-sess-link-av"/g) || []).length, 0);
  const named = renderSessionsInSandbox([single], { sharedPool: { enabled: false }, syncSettings: { mode: 'session', accounts: [{ uid: 'uid-b', nickname: '贝塔' }, { uid: 'uid-c', nickname: '西塔' }], targets: { default: ['uid-b'], workspaces: {}, sessions: {} } } });
  assert.equal((syncTagMarkup(named.html, 'session').match(/class="wbs-sess-link-av"/g) || []).length, 1);
  assert.match(named.html, /已同步到 贝塔/);
});
test('同步会话把整组带到同一批账号时组头按已连接画', () => {
  const settings = { mode: 'session', accounts: [{ uid: 'uid-b', nickname: '贝塔' }], targets: { default: null, workspaces: {}, sessions: {} } };
  const synced = [Object.assign({}, normalSession, { autoCopySession: true }), Object.assign({}, normalSession, { id: 'sess-2', autoCopySession: true })];
  const head = syncTagMarkup(renderSessionsInSandbox(synced, { sharedPool: { enabled: false }, syncSettings: settings }).html, 'workspace');
  assert.match(head, /is-on/);
  assert.match(head, /wbs-sess-link-all/);
  assert.match(head, /data-link-linked="0"/);
  assert.match(head, /已随同步设置同步到全部账号/);
  const partly = renderSessionsInSandbox([synced[0], Object.assign({}, normalSession, { id: 'sess-2' })], { sharedPool: { enabled: false }, syncSettings: settings });
  assert.doesNotMatch(syncTagMarkup(partly.html, 'workspace'), /is-on/);
});

function makeEl(extra) {
  return Object.assign({
    style: {}, textContent: '', innerHTML: '', disabled: false, onclick: null,
    classList: { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); }, contains(c) { return this._set.has(c); }, toggle() {} },
    querySelector: () => null,
  }, extra || {});
}

function updateSessCountInSandbox(options) {
  const code = sliceSource('    function updateSessCount() {', '    // 全选按钮');
  const state = { uid: 'uid-a', list: options.list, selected: options.selected, totalBytes: 0, batchMode: true, minBytes: 0, autoCopyAll: false, sharedPool: options.sharedPool };
  const els = { '#wbs-sess-count': makeEl(), '#wbs-sess-batch-count': makeEl(), '#wbs-sess-copy': makeEl(), '#wbs-sess-export': makeEl(), '#wbs-sess-delete': makeEl(), '#wbs-sess-batch': makeEl() };
  const sandbox = {
    sessionsState: state,
    filteredSessions: () => state.list.filter((s) => Number(s.totalBytes) >= state.minBytes),
    isSharedPoolEnabledUI: () => !!(state.sharedPool && state.sharedPool.enabled),
    updateSessionSummary() {}, syncCheckAllBtn() {}, sessionsPane: { querySelector: (sel) => els[sel] || null },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nupdateSessCount();', sandbox, { filename: 'inject-updateSessCount.js' });
  return els;
}

test('共享池开启时选中单条任务仍可点批量同步按钮', () => {
  const withSelection = updateSessCountInSandbox({ list: [normalSession, taskSession], selected: { 'task-1': true }, sharedPool: { enabled: true } });
  assert.equal(withSelection['#wbs-sess-copy'].disabled, false);
  assert.equal(withSelection['#wbs-sess-batch-count'].textContent, '已选 1');
  assert.equal(withSelection['#wbs-sess-delete'].disabled, false);
  const withoutSelection = updateSessCountInSandbox({ list: [normalSession, taskSession], selected: {}, sharedPool: { enabled: true } });
  assert.equal(withoutSelection['#wbs-sess-copy'].disabled, true);
  assert.equal(withoutSelection['#wbs-sess-delete'].disabled, true);
  assert.equal(withoutSelection['#wbs-sess-copy'].style.display, undefined);
});

function makeModalSandbox(options = {}) {
  const code = sliceSource('    function openPoolSyncGate(ids) {', '    function openPurgeDeletedModal() {');
  const titleEl = makeEl();
  const bodyEl = makeEl();
  const okBtn = makeEl();
  const targetSelect = { value: '' };
  Object.defineProperty(bodyEl, 'innerHTML', {
    get() { return this._html || ''; },
    set(value) { this._html = value; this._hasTarget = /id="wbs-sess-target"/.test(String(value)); },
  });
  bodyEl.querySelector = (sel) => (sel === '#wbs-sess-target' && bodyEl._hasTarget ? targetSelect : null);
  const pane = { __wbsCopyReqSerial: 0, querySelector: (sel) => ({ '#wbs-sess-modal-title': titleEl, '#wbs-sess-modal-body': bodyEl, '#wbs-sess-modal-ok': okBtn })[sel] || null };
  const state = { list: options.sessions || [normalSession, taskSession], selected: { 'task-1': true }, sharedPool: { enabled: !!options.sharedPoolEnabled }, accounts: [], uid: 'uid-a' };
  const record = { api: [], toast: [], modal: [], render: 0, count: 0, poolBtn: 0, load: 0 };
  const sandbox = {
    sessionsState: state, sessionsPane: pane, root: {}, document: { title: '' }, WBS_LANGUAGE: 'zh-CN',
    wbsTranslateString: (v) => v, tr: (s) => s, esc: escapeHtml, escAttr: escapeHtml, sessTr: (v) => v,
    isSharedPoolEnabledUI: () => !!state.sharedPool.enabled,
    showSessModal(show) { record.modal.push(!!show); if (!show) pane.__wbsCopyReqSerial += 1; },
    toast(msg, danger) { record.toast.push({ msg: String(msg), danger: !!danger }); },
    api(url, opts) {
      record.api.push({ url, opts: opts || null });
      if (url === '/api/sessions/shared-pool') return Promise.resolve({ ok: true, sharedPool: { enabled: false } });
      if (url === '/api/accounts') return Promise.resolve({ ok: true, accounts: options.accounts || [{ uid: 'uid-a', nickname: '账号 A' }, { uid: 'uid-b', nickname: '账号 B' }], current: { uid: 'uid-a' } });
      if (url === '/api/sessions/copy') return Promise.resolve(options.copyResult || { ok: true, copied: 1, skipped: 0, conflicts: 0 });
      return Promise.reject(new Error('unexpected ' + url));
    },
    updateSharedPoolButton() { record.poolBtn += 1; }, renderSessions() { record.render += 1; }, updateSessCount() { record.count += 1; },
    loadSessions() { record.load += 1; }, sessionCopySummaryText: () => '同步完成',
    resolveAccountLabel: (account, fallback) => String((account && (account.nickname || account.uid)) || fallback || ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'inject-openCopyModal.js' });
  return { sandbox, state, els: { titleEl, bodyEl, okBtn, targetSelect }, record };
}

test('共享池开启时点击同步先说明原因并关闭后继续', async () => {
  const { sandbox, state, els, record } = makeModalSandbox({ sharedPoolEnabled: true });
  vm.runInContext("openCopyModal(['task-1']);", sandbox);
  assert.equal(els.titleEl.textContent, '同步前需要关闭共享会话池');
  assert.match(els.bodyEl.innerHTML, /共享会话池开启时所有账号共用同一份会话/);
  assert.equal(els.okBtn.textContent, '关闭并继续');
  assert.equal(els.okBtn.disabled, false);
  assert.equal(record.api.length, 0);
  assert.deepEqual(record.modal, [true]);
  els.okBtn.onclick();
  await flush(); await flush();
  const poolCall = record.api.find((item) => item.url === '/api/sessions/shared-pool');
  assert.ok(poolCall);
  assert.equal(poolCall.opts.method, 'POST');
  assert.deepEqual(JSON.parse(poolCall.opts.body), { enabled: false });
  assert.equal(state.sharedPool.enabled, false);
  assert.equal(record.poolBtn, 1);
  assert.ok(record.render >= 1 && record.count >= 1);
  assert.ok(record.toast.some((t) => /共享会话池已关闭 可以继续同步/.test(t.msg)));
  assert.ok(record.api.some((item) => item.url === '/api/accounts'));
  assert.match(els.bodyEl.innerHTML, /id="wbs-sess-target"/);
  assert.equal(els.okBtn.disabled, false);
});
test('共享池关闭时单条同步直接进入目标账号弹窗并提交复制', async () => {
  const { sandbox, els, record } = makeModalSandbox({ sharedPoolEnabled: false });
  vm.runInContext("openCopyModal(['task-1']);", sandbox);
  assert.equal(els.okBtn.disabled, true);
  assert.equal(record.api.length, 1);
  await flush(); await flush();
  assert.match(els.bodyEl.innerHTML, /id="wbs-sess-target"/);
  assert.equal(els.okBtn.disabled, false);
  els.targetSelect.value = 'uid-b';
  els.okBtn.onclick();
  await flush(); await flush();
  const copyCall = record.api.find((item) => item.url === '/api/sessions/copy');
  assert.deepEqual(JSON.parse(copyCall.opts.body), { ids: ['task-1'], targetUid: 'uid-b' });
  assert.ok(record.toast.some((t) => /同步完成/.test(t.msg)));
});
test('目标账号筛选：同账号排除所属账号，跨账号都可承接', async () => {
  const same = makeModalSandbox({ sharedPoolEnabled: false });
  vm.runInContext("openCopyModal(['task-1']);", same.sandbox);
  await flush(); await flush();
  assert.match(same.els.bodyEl.innerHTML, /value="uid-b"/);
  assert.doesNotMatch(same.els.bodyEl.innerHTML, /value="uid-a"/);
  assert.doesNotMatch(same.els.bodyEl.innerHTML, /wbs-sess-copy-note/);
  const sessionB = { id: 'sess-b', user_id: 'uid-b', title: '账号 B 会话', cwd: 'E:\\B', totalBytes: 10, last_activity_at: 1 };
  const cross = makeModalSandbox({ sharedPoolEnabled: false, sessions: [normalSession, taskSession, sessionB], accounts: [{ uid: 'uid-a', nickname: '账号 A' }, { uid: 'uid-b', nickname: '账号 B' }, { uid: 'uid-c', nickname: '账号 C' }], copyResult: { ok: true, copied: 1, skipped: 1, conflicts: 0 } });
  vm.runInContext("openCopyModal(['task-1', 'sess-b']);", cross.sandbox);
  await flush(); await flush();
  for (const uid of ['uid-a', 'uid-b', 'uid-c']) assert.match(cross.els.bodyEl.innerHTML, new RegExp('value="' + uid + '"'));
  assert.match(cross.els.bodyEl.innerHTML, /已选会话来自 2 个账号/);
  cross.els.targetSelect.value = 'uid-b';
  cross.els.okBtn.onclick();
  await flush(); await flush();
  const copyCall = cross.record.api.find((item) => item.url === '/api/sessions/copy');
  assert.deepEqual(JSON.parse(copyCall.opts.body), { ids: ['task-1', 'sess-b'], targetUid: 'uid-b' });
  assert.ok(cross.record.toast.some((t) => /跳过 1 个已在目标账号的会话/.test(t.msg)));
});
test('共享池同步说明文案具备英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  for (const key of ['同步前需要关闭共享会话池', '关闭并继续', '共享会话池已关闭 可以继续同步', '已选会话来自 2 个账号 属于目标账号的会话会自动跳过', '跳过 1 个已在目标账号的会话']) {
    const translated = sandbox.wbsTranslateString(key, 'en');
    assert.notEqual(translated, key);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/);
  }
});
