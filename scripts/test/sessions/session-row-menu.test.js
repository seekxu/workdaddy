'use strict';
// 会话列表行尾控件、连接胶囊、组头折叠与筛选空态契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
const escapeHtml = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function sliceSource(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + 1);
  assert.ok(start > 0 && end > start, `源码切片失败：${from}`);
  return injectSource.slice(start, end);
}
function renderSessionsInSandbox(sessions, stateExtra) {
  const code = sliceSource('    function isTaskSessionRecordUI(s) {', '    function updateAutoCopyAllButton() {');
  const listEl = { innerHTML: '', querySelector: () => null };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: [], selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0,
    sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const noop = () => {};
  const sandbox = {
    sessionsState: state, esc: escapeHtml, escAttr: escapeHtml, root: {}, toast: noop,
    sessTr: (value) => value, fmtHumanTime: () => '刚刚', sessionCopySizeText: () => '1 KB', sessionCopyCountText: (n) => String(n),
    EXPORT_ICON: '<svg class="wbs-sess-export-icon" aria-hidden="true"></svg>',
    shortWs: (w) => { const parts = String(w || '').split(/[\\/]/); return parts[parts.length - 1] || ''; },
    updateAutoCopyAllButton: noop, updateAutomationSyncButton: noop, updateSharedPoolButton: noop,
    updateSessionSummary: noop, bindSessEvents: noop,
    sessionsPane: { querySelector: (selector) => (selector === '#wbs-sess-list' ? listEl : selector === '#wbs-sess-count' ? countEl : null) },
    canonicalWorkspaceUI: (value) => String(value || ''),
    syncTargetUidsFor: (kind, key, uid, cwd) => {
      const targets = (state.syncSettings || {}).targets || {};
      return targets.sessions && targets.sessions[key] || targets.workspaces && targets.workspaces[cwd || key] || targets.default || null;
    },
    syncTargetAccounts: (uids) => {
      const settings = state.syncSettings;
      if (!settings || !Array.isArray(settings.accounts) || !state.syncLinked) return [];
      if (!uids) return settings.accounts.slice();
      return settings.accounts.filter((account) => uids.map(String).includes(String(account.uid)));
    },
    syncChipLabel: (account) => String((account && account.nickname) || 'A').slice(0, 1),
    resolveAccountLabel: (account, fallback) => String((account && (account.nickname || account.uid)) || fallback || ''),
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}
function spaceSession(id, extra) {
  return Object.assign({
    id, user_id: 'uid-a', title: '会话 ' + id, cwd: 'E:\\WorkDaddy',
    spaceId: 'space-1', spaceName: 'WorkDaddy', spaceOrder: 1, totalBytes: 10, last_activity_at: 1,
  }, extra || {});
}
function firstRow(html) {
  const start = html.indexOf('<div class="wbs-sess-row"');
  assert.ok(start >= 0, '列表里必须有会话行');
  const end = html.indexOf('<div class="wbs-sess-row"', start + 1);
  return html.slice(start, end < 0 ? html.length : end);
}

test('行内顺序为标题 → 连接胶囊 → 导出 → 删除 → 大小，省略号菜单已移除', () => {
  const { html } = renderSessionsInSandbox([spaceSession('sess-1'), spaceSession('sess-2')]);
  const row = firstRow(html);
  const order = ['wbs-sess-title', 'data-sess-part="row-link"', 'data-sess-part="row-export"', 'data-sess-part="row-delete"', 'wbs-sess-size']
    .map((marker) => row.indexOf(marker));
  for (let i = 1; i < order.length; i += 1) assert.ok(order[i] > order[i - 1], `行内顺序错误：第 ${i} 段`);
  assert.doesNotMatch(html, /wbs-sess-rowmenu|row-menu|data-row-open/, '省略号菜单不能再渲染');
  assert.match(row, /data-sess-part="row-link"[^>]*aria-haspopup="dialog"/);
  assert.match(row, /data-id="sess-1"[^>]*data-sess-part="row-delete"/);
  assert.match(html, /class="wbs-sess-group-type" role="img" title="空间" aria-label="空间"/);
});
test('已连接会话画目标账号头像堆叠，未连接画同步入口', () => {
  const { html } = renderSessionsInSandbox([spaceSession('sess-1', { autoCopySession: true })], {
    syncLinked: true,
    syncSettings: {
      mode: 'session', accounts: [{ uid: 'uid-a', nickname: '阿伟', current: true }, { uid: 'uid-b', nickname: '贝塔' }],
      targets: { default: ['uid-a', 'uid-b'], workspaces: {}, sessions: {} },
    },
  });
  const row = firstRow(html);
  assert.match(row, /class="wbs-sess-link is-on"/, '已连接要标记选中态');
  assert.equal((row.match(/class="wbs-sess-link-av"/g) || []).length, 2, '每个目标账号一颗头像');
  assert.match(row, /已同步到 阿伟 贝塔/);
  const { html: plain } = renderSessionsInSandbox([spaceSession('sess-1')]);
  assert.match(firstRow(plain), /class="wbs-sess-link"[^>]*data-sess-part="row-link"/);
  assert.doesNotMatch(firstRow(plain), /wbs-sess-link-stack/, '未连接不画头像堆叠');
});
test('批量模式下不渲染行内连接胶囊与删除按钮', () => {
  const { html } = renderSessionsInSandbox([spaceSession('sess-1')], { batchMode: true, selected: {} });
  assert.equal((html.match(/data-sess-part="row-link"/g) || []).length, 0);
  assert.equal((html.match(/data-sess-part="row-delete"/g) || []).length, 0);
  assert.match(html, /class="wbs-sess-check"[^>]*data-sess-part="row-check"/);
});
test('组头不显示会话计数，折叠三角常驻组头最左', () => {
  const sessions = Array.from({ length: 8 }, (_, i) => spaceSession('sess-' + (i + 1)));
  const { html } = renderSessionsInSandbox(sessions);
  assert.doesNotMatch(html, /wbs-sess-group-count|data-sess-part="group-count"/, '组头不再渲染计数');
  const headStart = html.indexOf('wbs-sess-group-head');
  const head = html.slice(headStart, html.indexOf('</div>', headStart));
  assert.ok(head.indexOf('wbs-sess-grouptoggle') >= 0 && head.indexOf('wbs-sess-group-name') > head.indexOf('wbs-sess-grouptoggle'));
  assert.match(html, /data-sess-part="group-toggle"[^>]*aria-expanded="true"/);
});
test('折叠到 0 条时三角朝右，正文给出再显示入口', () => {
  const sessions = Array.from({ length: 8 }, (_, i) => spaceSession('sess-' + (i + 1)));
  const expanded = renderSessionsInSandbox(sessions);
  const key = /data-sess-part="group-toggle" data-ws="([^"]+)"/.exec(expanded.html);
  assert.ok(key, '有会话的组必须有折叠三角');
  const collapsed = renderSessionsInSandbox(sessions, { wsExpanded: { [key[1]]: 0 } });
  assert.match(collapsed.html, /data-sess-part="group-toggle"[^>]*aria-expanded="false"/);
  assert.match(collapsed.html, /再显示 8 条/);
});
test('条数不超过默认展示量的组也有折叠三角，空组没有', () => {
  const small = renderSessionsInSandbox([spaceSession('sess-1'), spaceSession('sess-2')]);
  assert.equal((small.html.match(/wbs-sess-grouptoggle/g) || []).length, 1);
  const empty = renderSessionsInSandbox([], { spaces: [{ id: 'space-9', name: '空空间', path: 'E:////空空间', sessionCount: 0 }] });
  assert.equal((empty.html.match(/wbs-sess-grouptoggle/g) || []).length, 0, '空组没有可折叠行');
});
test('筛选清空后正文区分「筛选挡住」与「空间本来就空」', () => {
  const { html } = renderSessionsInSandbox([], { spaces: [{ id: 'space-1', name: 'WorkDaddy', path: 'E:////WorkDaddy', sessionCount: 5 }] });
  assert.match(html, /当前筛选下没有会话/);
  const { html: emptySpace } = renderSessionsInSandbox([], { spaces: [{ id: 'space-2', name: '空空间', path: 'E:////空空间', sessionCount: 0 }] });
  assert.match(emptySpace, /该空间还没有会话/);
});
