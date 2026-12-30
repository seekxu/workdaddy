'use strict';

// 会话删除失败：500 返回脱敏 detail 可重试，前端 toast 优先展示 detail。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const SCRIPT_DIR = path.join(__dirname, '..', '..');
const daemon = fs.readFileSync(path.join(SCRIPT_DIR, 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const inject = fs.readFileSync(path.join(SCRIPT_DIR, 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function deleteCatchSandbox() {
  const routeStart = daemon.indexOf("if (req.method === 'POST' && p === '/api/sessions/delete') {");
  const catchOpen = daemon.indexOf('      } catch (e) {', routeStart);
  const catchClose = daemon.indexOf('      } finally {', catchOpen);
  const redactStart = daemon.indexOf('function redactDiagnosticText(value, maxLength = 2500) {');
  const redactEnd = daemon.indexOf('\nfunction shouldPersistBreadcrumb', redactStart);
  assert.ok(routeStart > 0 && catchOpen > routeStart && catchClose > catchOpen, '必须能定位删除路由 catch');
  assert.ok(redactStart > 0 && redactEnd > redactStart, '必须能定位 redactDiagnosticText');
  const logs = [];
  let response = null;
  const sandbox = { log: (msg) => logs.push(String(msg)), json: (res, code, obj) => { response = { code, obj }; }, res: {} };
  vm.createContext(sandbox);
  const catchBody = daemon.slice(catchOpen + '      } catch (e) {'.length, catchClose);
  vm.runInContext(daemon.slice(redactStart, redactEnd) + '\nthis.__catchDelete = function (e) {' + catchBody + '};', sandbox);
  return (error) => { logs.length = 0; response = null; sandbox.__catchDelete(error); return { logs: logs.slice(), response }; };
}

test('删除路由错误响应：500 脱敏可重试，409 保持专用文案', () => {
  const run = deleteCatchSandbox();
  const error = new Error('database is locked token=secret123 Authorization: Bearer abcdef');
  error.rollbackError = '回滚写入失败 cookie=sessionid=xyz';
  error.cause = new Error('底层原因 password=hunter2');
  const { logs, response } = run(error);
  assert.equal(response.code, 500);
  assert.ok(response.obj.ok === false && response.obj.retryable === true);
  assert.match(response.obj.detail, /database is locked/);
  assert.doesNotMatch(response.obj.detail, /secret123|abcdef/);
  const line = logs.join('\n');
  assert.match(line, /删除失败: /);
  assert.match(line, /回滚错误=.*原因=/);
  assert.doesNotMatch(line, /secret123|abcdef|sessionid=xyz|hunter2/);
  const conflict = run(new Error('账号正在切换 请稍后'));
  assert.equal(conflict.response.code, 409);
  assert.equal(conflict.response.obj.error, '账号正在切换 请稍后重试');
  assert.ok(!('detail' in conflict.response.obj) && !('retryable' in conflict.response.obj));
});

function fakeEl() {
  const classes = new Set();
  return {
    textContent: '', innerHTML: '', disabled: false, onclick: null,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute() {}, removeAttribute() {}, focus() {},
  };
}

async function deleteFailureToasts(apiResult) {
  const els = {
    '#wbs-sess-modal-title': fakeEl(), '#wbs-sess-modal-body': fakeEl(),
    '#wbs-sess-modal-ok': fakeEl(), '#wbs-sess-modal-cancel': fakeEl(),
  };
  const block = inject.slice(inject.indexOf('    function openDeleteModal(ids) {'), inject.indexOf('    function selectedSessIds() {'));
  assert.ok(block, 'openDeleteModal 实现必须可定位');
  const toasts = [];
  const sandbox = {
    sessionsPane: { querySelector: (sel) => els[sel] || fakeEl() },
    api: (apiPath, opts) => {
      if (JSON.parse(opts.body).preview) return Promise.resolve({ total: 3, accounts: 2, bytes: 2048, keptDisconnected: 1, previewToken: 'tok' });
      return Promise.reject(Object.assign(new Error(apiResult.message), { payload: apiResult.payload, status: apiResult.status }));
    },
    toast: (message) => toasts.push(message),
    root: {}, showSessModal: () => {}, loadSessions: () => {},
    wbsTranslateString: (value) => value,
    sessionCopySizeText: (bytes) => (Number(bytes) || 0) + ' B',
    WBS_LANGUAGE: 'zh', setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(block + '\nthis.openDeleteModal = openDeleteModal;', sandbox);
  sandbox.openDeleteModal(['sess-1']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  els['#wbs-sess-modal-ok'].onclick();
  await new Promise((resolve) => setTimeout(resolve, 760));
  els['#wbs-sess-modal-ok'].onclick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  return toasts;
}

test('删除失败 toast 优先展示后端脱敏 detail，缺失时回退 error 文案', async () => {
  const cases = [
    { status: 500, message: '删除会话失败', payload: { ok: false, error: '删除会话失败', detail: '数据库被占用 请稍后重试', retryable: true }, toast: '删除失败: 数据库被占用 请稍后重试' },
    { status: 409, message: '账号正在切换 请稍后重试', payload: { ok: false, error: '账号正在切换 请稍后重试' }, toast: '删除失败: 账号正在切换 请稍后重试' },
  ];
  for (const item of cases) {
    assert.equal((await deleteFailureToasts(item)).includes(item.toast), true, item.toast);
  }
});
