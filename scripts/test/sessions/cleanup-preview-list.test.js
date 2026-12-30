'use strict';

// 清理类操作先只读预览列清单，确认后才执行；临时文件预览不下发真实文件名。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const clientTemp = require('../../client-temp.js');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function sliceInject(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, '找不到源码片段: ' + from);
  return injectSource.slice(start, end);
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function makeElement() {
  return {
    isConnected: true, textContent: '', innerHTML: '', disabled: false, style: {}, attrs: {},
    classList: { _s: {}, add(k) { this._s[k] = true; }, remove(k) { delete this._s[k]; }, contains(k) { return !!this._s[k]; } },
    setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; }, focus() {},
  };
}
function writeOld(base, rel, size, old) {
  const target = path.join(base, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.alloc(size, 1));
  fs.utimesSync(target, old, old);
  for (let dir = path.dirname(target); dir !== base; dir = path.dirname(dir)) fs.utimesSync(dir, old, old);
}
const accounts = () => Promise.resolve([{ uid: 'U1', nickname: '甲' }]);
const accountLabel = (uid, list) => (list.find((a) => a.uid === uid) || {}).nickname || '未知账号';
const listTime = (ms) => (ms ? '2026/12/01 10:00' : '');
const BUILTINS = { Promise, JSON, Number, String, Array, Object, Error };

test('客户端临时文件预览返回匿名清单，两个产品互不混入', async (t) => {
  const dataDir = tempDir(t, 'wd-client-temp-');
  const systemTemp = tempDir(t, 'wd-client-temp-sys-');
  const old = new Date(Date.now() - 10 * 86400000);
  const wdRoot = path.join(dataDir, 'client-tmp', 'workbuddy-cn');
  writeOld(wdRoot, 'secret-temp-upload.txt', 1536, old);
  fs.mkdirSync(wdRoot, { recursive: true }); fs.writeFileSync(path.join(wdRoot, 'fresh.txt'), 'new');
  writeOld(wdRoot, 'old-cache-dir/data.bin', 2048, old); writeOld(wdRoot, 'workbuddy-update-123/Setup.exe', 4096, old);
  const wd = await clientTemp.inspectClientTemp(dataDir, { id: 'workbuddy-cn' }, 'win32', { systemTempDir: systemTemp });
  assert.equal(wd.supported, true); assert.equal(wd.cleanableCount, 2); assert.ok(wd.cleanableBytes > 0);
  for (const item of wd.cleanableItems) assert.ok(typeof item.bytes === 'number' && item.modifiedAt > 0 && item.name === undefined);
  assert.deepEqual(Object.keys(wd.cleanableItems[0]).sort(), ['bytes', 'modifiedAt']);
  assert.doesNotMatch(JSON.stringify(wd), /secret-temp-upload|old-cache-dir|workbuddy-update-123|fresh\.txt/);
  const cdRoot = path.join(dataDir, 'client-tmp', 'codebuddy-cn');
  writeOld(cdRoot, 'secret-code-artifact.bin', 4096, old); writeOld(cdRoot, 'codebuddy-update-42/Setup.exe', 2048, old);
  fs.writeFileSync(path.join(cdRoot, 'fresh.tmp'), 'new');
  writeOld(systemTemp, 'codebuddy-system-cache/secret-system.bin', 1024, old); writeOld(systemTemp, 'workbuddy-other/other.bin', 512, old);
  const cd = await clientTemp.inspectClientTemp(dataDir, { id: 'codebuddy-cn' }, 'win32', { systemTempDir: systemTemp });
  assert.equal(cd.cleanableCount, 2); assert.equal(cd.cleanableBytes, 4096 + 1024); assert.equal(cd.files, 4);
  assert.doesNotMatch(JSON.stringify(cd), /secret-code-artifact|codebuddy-update-42|fresh\.tmp|secret-system|workbuddy-other/);
});
test('不支持的平台或目标不扫描目录', async (t) => {
  const dataDir = tempDir(t, 'wd-client-temp-');
  for (const [profile, platform] of [[{ id: 'codebuddy-cn' }, 'darwin'], [{ id: 'codebuddy-cn', customTarget: true }, 'win32'], [{ id: 'unknown' }, 'win32']]) {
    const data = await clientTemp.inspectClientTemp(dataDir, profile, platform);
    assert.equal(data.supported, false);
    assert.equal(data.cleanableItems, undefined);
  }
});
function cleanupEmptyHarness(options = {}) {
  const calls = { api: [], toasts: [], confirms: [] };
  const button = makeElement();
  button.textContent = '清理空壳会话';
  const select = makeElement();
  select.value = 'off';
  const sandbox = {
    cleanEmptyButton: button, retentionSelect: select, retentionBusy: false,
    retentionIsCodeDaddy: options.codeDaddy === true,
    automationState: { retentionValue: options.retentionValue || 'off' },
    wbsCleanupTr: (value) => value,
    api(url, opts) {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url, body });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (url === '/api/automations/session-retention') return Promise.resolve(body && body.preview ? options.retentionPreview || {} : options.retentionConfirm || { ok: true });
      if (body && body.preview) return Promise.resolve(options.preview || {});
      return Promise.resolve(options.confirm || { deleted: 2 });
    },
    toast(msg, isError) { calls.toasts.push({ msg, isError }); }, root: {},
    previewEnsureAccounts: accounts, previewAccountLabel: accountLabel, wbsFormatListTime: listTime,
    wbsConfirm: (opts) => calls.confirms.push(opts), refreshSessionsSilently() {}, ...BUILTINS,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject('function applyRetentionState() {', "if (retentionSelect) retentionSelect.addEventListener('change', saveAutomationRetention);"), sandbox, { filename: 'inject-cleanup-empty.js' });
  return { sandbox, calls };
}

test('空壳会话清理先预览再确认，空清单或失败不弹确认', async () => {
  const h = cleanupEmptyHarness({
    preview: { items: [{ id: 's1', userId: 'U1', createdAt: 1764554400000 }], total: 12, hasMore: true },
    confirm: { deleted: 3 },
  });
  h.sandbox.cleanupEmptySessions();
  await flush();
  assert.deepEqual(h.calls.api[0], { url: '/api/sessions/cleanup-empty', body: { preview: true } });
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理空壳会话');
  assert.ok(confirm.lines[0].includes('回收站 7 天后永久删除') && confirm.lines.includes('将清理 12 个空壳会话'));
  assert.equal(confirm.listMore, '仅列出前 1 个 共 12 个');
  assert.match(confirm.list[0].sub, /所属账号 甲 创建于 2026\/12\/01 10:00/);
  assert.equal(h.calls.api.length, 1);
  confirm.onConfirm();
  await flush();
  assert.deepEqual(h.calls.api[1], { url: '/api/sessions/cleanup-empty', body: { confirm: true } });
  assert.equal(h.calls.toasts[0].msg, '已清理 3 个空壳会话');
  const code = cleanupEmptyHarness({ codeDaddy: true, preview: { items: [{ id: 's1', userId: 'U1', createdAt: 1764554400000 }], total: 1, hasMore: true } });
  code.sandbox.cleanupEmptySessions(); await flush();
  assert.ok(code.calls.confirms[0].lines[0].includes('删除后无法恢复')); assert.equal(code.calls.confirms[0].listMore, '本批之后还有更多空壳会话');
  const empty = cleanupEmptyHarness({ preview: { items: [], total: 0 } });
  empty.sandbox.cleanupEmptySessions(); await flush();
  assert.equal(empty.calls.confirms.length, 0); assert.equal(empty.calls.toasts[0].msg, '没有可清理的空壳会话');
  const failed = cleanupEmptyHarness({ fail: true });
  failed.sandbox.cleanupEmptySessions(); await flush();
  assert.equal(failed.calls.confirms.length, 0); assert.equal(failed.calls.toasts[0].isError, true);
});
function pruneHarness(options = {}) {
  const calls = { api: [], toasts: [], confirms: [], loaded: 0, rendered: [] };
  const mask = makeElement();
  const button = makeElement();
  button.textContent = '清理失效记录';
  const sandbox = {
    WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => value,
    previewEnsureAccounts: accounts, previewAccountLabel: accountLabel,
    api(url, opts) {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url, body, buttonDisabled: button.disabled, buttonText: button.textContent });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (body && body.preview) return Promise.resolve(options.plan || {});
      if (url === '/api/sessions/duplicates') return Promise.resolve(options.after || {});
      return Promise.resolve({ ok: true });
    },
    toast(msg, isError) { calls.toasts.push({ msg, isError }); }, root: {},
    wbsConfirm: (opts) => calls.confirms.push(opts), loadSessions: () => { calls.loaded += 1; },
    sessionDuplicateIssueCount: (data) => (typeof options.issueCount === 'function' ? options.issueCount(data) : options.issueCount || 0),
    closeSessionDuplicatesModal() {}, renderSessionDuplicatesModal: (data) => calls.rendered.push(data), ...BUILTINS,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject('function pruneSessionDuplicateEntries(mask, button) {', 'function mergeSessionDuplicateMember(mask, button) {'), sandbox, { filename: 'inject-prune.js' });
  return { sandbox, calls, mask, button };
}

test('失效记录清理先预览列清单，超过 100 条截断，确认后重新审计', async () => {
  const members = Array.from({ length: 101 }, (_, i) => ({ id: 'M' + i, uid: 'U1', lineageId: 'L1' }));
  const plan = {
    removedMembers: 101, removedLineages: 1, removedCopies: 1, removedIndexes: 1,
    plan: { lineages: ['L1'], members, copies: [{ targetId: 'T1', targetUid: 'U1', lineageId: 'L1' }], indexes: [{ id: 'I1', uid: 'U1', lineageId: 'L1' }] },
  };
  const h = pruneHarness({ plan, after: { lineages: ['L2'] }, issueCount: 1 });
  h.sandbox.pruneSessionDuplicateEntries(h.mask, h.button);
  assert.equal(h.calls.api.length, 0);
  await flush();
  assert.deepEqual(h.calls.api[0], { url: '/api/sessions/duplicates/prune', body: { preview: true }, buttonDisabled: true, buttonText: '核对中' });
  const confirm = h.calls.confirms[0];
  assert.equal(confirm.title, '清理失效同步记录');
  assert.ok(confirm.lines.includes('将移除失效成员 101 个 失效会话组 1 个 映射 1 个 索引 1 个'));
  assert.equal(confirm.list.length, 100); assert.equal(confirm.listMore, '仅列出前 100 个 共 104 个'); assert.equal(confirm.list[0].title, '空会话组 L1');
  confirm.onConfirm(); await flush();
  assert.deepEqual(h.calls.api[1], { url: '/api/sessions/duplicates/prune', body: { confirm: true }, buttonDisabled: true, buttonText: '清理中' });
  assert.equal(h.calls.toasts[0].msg, '已清理失效记录'); assert.deepEqual(h.calls.rendered, [{ lineages: ['L2'] }]); assert.equal(h.calls.loaded, 1);
});
test('失效记录预览为空或失败不弹确认', async () => {
  const empty = pruneHarness({ plan: { plan: { members: [], lineages: [], copies: [], indexes: [] } } });
  empty.sandbox.pruneSessionDuplicateEntries(empty.mask, empty.button); await flush();
  assert.equal(empty.calls.confirms.length, 0); assert.equal(empty.calls.toasts[0].msg, '没有可清理的失效同步记录');
  const failed = pruneHarness({ fail: true });
  failed.sandbox.pruneSessionDuplicateEntries(failed.mask, failed.button); await flush();
  assert.equal(failed.calls.confirms.length, 0); assert.equal(failed.calls.toasts[0].isError, true); assert.equal(failed.button.disabled, false);
});
function purgeHarness(options = {}) {
  const calls = { api: [], toasts: [], modal: [], loaded: 0 };
  const titleEl = makeElement();
  const body = makeElement();
  const okBtn = makeElement();
  const cancelBtn = makeElement();
  const sandbox = {
    sessionsPane: { querySelector: (sel) => ({ '#wbs-sess-modal-title': titleEl, '#wbs-sess-modal-body': body, '#wbs-sess-modal-ok': okBtn, '#wbs-sess-modal-cancel': cancelBtn })[sel] || null },
    sessionsState: { uid: 'U1', currentUid: 'U1' }, WBS_LANGUAGE: 'zh', WBS_BRAND: 'WorkDaddy',
    wbsTranslateString: (value) => value, esc: (value) => String(value == null ? '' : value),
    showSessModal: (open) => calls.modal.push(open),
    previewEnsureAccounts: accounts, previewAccountLabel: accountLabel, wbsFormatListTime: listTime,
    api(url, opts) {
      const bodyJson = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.api.push({ url, body: bodyJson });
      if (options.fail) return Promise.reject(new Error('网络断开'));
      if (bodyJson && bodyJson.preview) return Promise.resolve(options.preview || {});
      return Promise.resolve(options.confirm || { purged: 3, filesRemoved: 5, skipped: 0, hasMore: false });
    },
    toast(msg, isError) { calls.toasts.push({ msg, isError }); }, root: {}, loadSessions: () => { calls.loaded += 1; }, ...BUILTINS,
  };
  vm.createContext(sandbox);
  vm.runInContext(sliceInject('function openPurgeDeletedModal() {', '// 删除即同步'), sandbox, { filename: 'inject-purge.js' });
  return { sandbox, calls, titleEl, body, okBtn };
}

test('已删除会话清理先预览再渲染清单，连点只提交一次', async () => {
  const h = purgeHarness({ preview: { items: [{ id: 's1', title: '旧会话', userId: 'U1', deletedAt: 1764554400000, cascade: true }], total: 40, cascaded: 2 } });
  h.sandbox.openPurgeDeletedModal();
  assert.equal(h.titleEl.textContent, '永久清理已删除会话');
  assert.equal(h.body.textContent, '正在核对删除范围');
  assert.equal(h.okBtn.disabled, true);
  assert.deepEqual(h.calls.modal, [true]);
  await flush();
  assert.deepEqual(h.calls.api[0], { url: '/api/sessions/purge-deleted', body: { uid: 'U1', allAccounts: false, preview: true } });
  assert.equal(h.okBtn.disabled, false);
  assert.match(h.body.innerHTML, /wbs-confirm-list-main" data-wbs-i18n-skip="1">旧会话</);
  assert.match(h.body.innerHTML, /所属账号 甲 删除于 2026\/12\/01 10:00 同源副本 s1/);
  assert.match(h.body.innerHTML, /仅列出前 1 个 共 40 个/); assert.match(h.body.innerHTML, /将永久清理 40 个会话 其中同源副本 2 个/);
  h.okBtn.onclick(); h.okBtn.onclick(); await flush();
  assert.equal(h.calls.api.length, 2); assert.deepEqual(h.calls.api[1], { url: '/api/sessions/purge-deleted', body: { uid: 'U1', allAccounts: false } });
  assert.match(h.calls.toasts[0].msg, /^已永久清理 3 个会话 5 项文件/); assert.deepEqual(h.calls.modal, [true, false]); assert.equal(h.calls.loaded, 1);
});
test('已删除会话为空或预览失败时禁用清理', async () => {
  const empty = purgeHarness({ preview: { items: [], total: 0 } });
  empty.sandbox.openPurgeDeletedModal(); await flush();
  assert.equal(empty.body.textContent, '没有需要清理的已删除会话'); assert.equal(empty.okBtn.disabled, true);
  empty.okBtn.onclick(); await flush(); assert.equal(empty.calls.api.length, 1);
  const failed = purgeHarness({ fail: true });
  failed.sandbox.openPurgeDeletedModal(); await flush();
  assert.equal(failed.body.textContent, '无法核对删除范围 请关闭后重试'); assert.equal(failed.okBtn.disabled, true);
  failed.okBtn.onclick(); await flush(); assert.equal(failed.calls.api.length, 1); assert.match(failed.calls.toasts[0].msg, /^读取清理范围失败/);
});
