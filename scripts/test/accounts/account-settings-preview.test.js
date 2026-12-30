'use strict';

// 导出设置附带自动化任务与导入设置预览确认：弹窗交互与提示文案。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

test('导出弹窗：默认迁移导出并提示多设备，切换导出设置时只发偏好并可附带自动化任务', async () => {
  const start = injectSource.indexOf('function onExportAccounts() {');
  const end = injectSource.indexOf('function settingsImportNoteLabel(detail) {', start);
  assert.ok(start > 0 && end > start, '找不到导出弹窗逻辑');
  const calls = { modals: [], api: [], downloads: [], toasts: [] };
  const sandbox = {
    Promise, JSON, String, WBS_LANGUAGE: 'zh',
    state: { accounts: [{ uid: 'uid-a', nickname: 'Alice', phone: '13800000001', uin: '330****5088', note: '主号' }] },
    accountMaskOn: () => false, accountNoteHoverEnabled: () => false,
    growthPlanHoverEnabled: () => true, creditDetailHoverEnabled: () => true, tokenDetailHoverEnabled: () => true,
    localAccountByUid: () => ({ uid: 'uid-a', phone: '13800000001' }),
    maskAccountLabel: (value) => value, maskAccountId: (value) => value, looksOfficiallyMasked: () => false,
    resolveAccountLabel: (account, fallback) => account.nickname || fallback,
    accountDisplayId: (account) => account.phone || account.uid,
    openAccountExportModal: (options) => { calls.modals.push(options); },
    readAccountExportPreferences: () => ({ language: 'zh', accountMask: false, accountNoteHover: false, growthPlanHover: true, creditDetailHover: true, tokenDetailHover: true }),
    api: (url, init) => {
      calls.api.push({ url, init });
      if (url === '/api/automations') return Promise.resolve({ ok: true, tasks: [{ id: 'task-a' }, { id: 'task-b' }, { id: 'task-builtin', builtinManaged: true }] });
      const sent = init && init.body ? JSON.parse(init.body) : {};
      return Promise.resolve({ ok: true, count: 2, automations: sent.includeAutomations ? 2 : 0 });
    },
    downloadTransfer: (result, fallback) => { calls.downloads.push({ result, fallback }); },
    toast: (msg, isErr) => { calls.toasts.push({ msg, isErr }); },
    root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.onExportAccounts = onExportAccounts;', sandbox);
  const exportCalls = () => calls.api.filter((item) => item.url === '/api/accounts/export');

  sandbox.onExportAccounts();
  await new Promise((resolve) => setImmediate(resolve));
  const modal = calls.modals[0];
  assert.deepEqual(JSON.parse(JSON.stringify(modal.items)), [{ id: 'uid-a', note: '主号', phone: '13800000001' }]);
  assert.equal(modal.automationCount, 2, '只统计非内置自建任务');

  await modal.onConfirm('pw', ['uid-a'], { scope: 'settings', includeAutomations: true });
  assert.equal(exportCalls()[0].url, '/api/accounts/export');
  const sentSettings = JSON.parse(exportCalls()[0].init.body);
  assert.equal(sentSettings.mode, 'settings');
  assert.equal(sentSettings.password, 'pw');
  assert.equal(sentSettings.includeAutomations, true);
  assert.deepEqual(sentSettings.preferences,
    { language: 'zh', accountMask: false, accountNoteHover: false, growthPlanHover: true, creditDetailHover: true, tokenDetailHover: true });
  assert.equal(calls.downloads[0].fallback, 'WorkDaddy-account-settings.json');
  assert.equal(calls.toasts[0].msg, '已导出 2 个账号设置 含 2 个自动化任务 已加密');

  sandbox.onExportAccounts();
  await new Promise((resolve) => setImmediate(resolve));
  await calls.modals[1].onConfirm('pw', ['uid-a'], { scope: 'settings', includeAutomations: false });
  const sentSettingsNoTasks = JSON.parse(exportCalls()[1].init.body);
  assert.equal(sentSettingsNoTasks.includeAutomations, false);
  assert.equal(calls.toasts[1].msg, '已导出 2 个账号设置 已加密');

  sandbox.onExportAccounts();
  await new Promise((resolve) => setImmediate(resolve));
  await calls.modals[2].onConfirm('pw', ['uid-a'], { scope: 'migration' });
  const sentMigration = JSON.parse(exportCalls()[2].init.body);
  assert.equal(sentMigration.mode, 'migration');
  assert.equal(sentMigration.preferences, undefined);
  assert.equal(sentMigration.includeAutomations, undefined);
  assert.equal(calls.downloads[2].fallback, 'WorkDaddy-accounts.json');
  assert.equal(calls.toasts[2].msg, '已导出 2 个账号 已加密');
});

function fakeImportDom() {
  const created = [];
  function stub() {
    const node = { textContent: '', disabled: false, listeners: {}, addEventListener(type, fn) { node.listeners[type] = fn; }, focus() {} };
    return node;
  }
  function makeMask() {
    const mask = {
      className: '', id: '', innerHTML: '', removed: false, listeners: {}, _children: {},
      appendChild() {},
      remove() { mask.removed = true; },
      addEventListener(type, fn) { mask.listeners[type] = fn; },
      focus() {},
      querySelector(sel) {
        if (sel === 'input[name="wbs-settings-note-policy"]:checked') return mask._policy || null;
        if (!mask._children[sel]) mask._children[sel] = stub();
        return mask._children[sel];
      },
    };
    return mask;
  }
  return {
    created,
    document: { activeElement: null, createElement: () => makeMask() },
    panel: { appendChild(node) { created.push(node); return node; } },
    root: { querySelector: () => null },
  };
}

function importSandbox(content, response, options = {}) {
  const start = injectSource.indexOf('function applyImportedSyncPreferences(prefs) {');
  const end = injectSource.indexOf('function openAccountImportChoice() {', start);
  assert.ok(start > 0 && end > start, '找不到导入弹窗逻辑');
  const calls = { modals: [], api: [], toasts: [], refreshed: 0, language: '', masked: 0, hoverApplied: 0, tokenHoverApplied: 0 };
  const store = {};
  const dom = fakeImportDom();
  const sandbox = {
    Promise, JSON, String, accountImportMode: 'encrypted', WBS_LANGUAGE: 'zh',
    WBS_ACCOUNT_MASK_KEY: 'workdaddy.account.mask.workbuddy-cn',
    WBS_ACCOUNT_NOTE_HOVER_KEY: 'workdaddy.account.noteHover.workbuddy-cn',
    WBS_GROWTH_PLAN_HOVER_KEY: 'workdaddy.account.growthPlanHover.workbuddy-cn',
    WBS_CREDIT_DETAIL_HOVER_KEY: 'workdaddy.account.creditDetailHover.workbuddy-cn',
    WBS_TOKEN_DETAIL_HOVER_KEY: 'workdaddy.account.tokenDetailHover.workbuddy-cn',
    localStorage: {
      setItem: (key, value) => { store[key] = String(value); },
      getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
    },
    state: { mask: false, accounts: options.accounts || [] },
    setLanguage: (value) => { calls.language = value; },
    applyAccountMask: () => { calls.masked += 1; },
    applyAccountNoteHoverState: () => { calls.hoverApplied += 1; },
    applyTokenHoverState: () => { calls.tokenHoverApplied += 1; },
    readTransferFile: () => Promise.resolve(content),
    openSecureTransferModal: (options) => { calls.modals.push(options); },
    api: (url, init) => {
      calls.api.push({ url, init });
      return Promise.resolve(typeof options.api === 'function' ? options.api(url, init) : response);
    },
    toast: (msg, isErr) => { calls.toasts.push({ msg, isErr }); },
    refresh: () => { calls.refreshed += 1; },
    esc: (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    resolveAccountLabel: (account, fallback) => account.nickname || fallback,
    accountMaskOn: () => false, maskAccountLabel: (value) => value,
    themeDisplayName: (id) => (id === 'nebula' ? '星云' : id),
    applyI18n: () => {}, setBuildTimeout: (fn) => fn(),
    document: dom.document, panel: dom.panel, root: dom.root,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.onImportFile = onImportFile;', sandbox);
  return { sandbox, calls, store, dom };
}

test('导入弹窗：识别导出设置文件并应用本地偏好，凭据导入提示旧设备停用与过期账号', async () => {
  const settingsContent = JSON.stringify({ wbsExport: 'WorkDaddy', version: 3, exportType: 'account-settings' });
  const prefs = { language: 'en', accountMask: true, accountNoteHover: false, growthPlanHover: true, creditDetailHover: false, tokenDetailHover: false };
  const settingsCtx = importSandbox(settingsContent, { ok: true, mode: 'settings', count: 1, skipped: 1, pending: 1, preferences: prefs });
  const event = { target: { files: [{}], value: 'x' } };
  settingsCtx.sandbox.onImportFile(event);
  assert.equal(event.target.value, '', '选择文件后清空输入框');
  await new Promise((resolve) => setImmediate(resolve));
  const modal = settingsCtx.calls.modals[0];
  assert.equal(modal.title, '导入设置');
  assert.match(modal.hint, /只合并账号备注 排序 主账号 常用设置与自动化任务 不会写入登录凭据 下一步可预览确认 本机没有的账号会先保存 登录或迁入后自动套用/);
  await modal.onConfirm('pw');
  assert.equal(JSON.parse(settingsCtx.calls.api[0].init.body).format, 'encrypted');
  assert.equal(JSON.parse(settingsCtx.calls.api[0].init.body).preview, true);
  assert.equal(settingsCtx.calls.toasts[0].msg, '已应用 1 个账号设置\n待匹配 1 个账号 登录后自动套用');
  assert.equal(settingsCtx.calls.language, 'en');
  assert.equal(settingsCtx.calls.masked, 1);
  assert.equal(settingsCtx.sandbox.state.mask, true);
  assert.equal(settingsCtx.store['workdaddy.account.mask.workbuddy-cn'], '1');
  assert.equal(settingsCtx.store['workdaddy.account.creditDetailHover.workbuddy-cn'], '0');
  assert.equal(settingsCtx.store['workdaddy.account.tokenDetailHover.workbuddy-cn'], '0');
  assert.equal(settingsCtx.calls.tokenHoverApplied, 1);
  assert.equal(settingsCtx.calls.refreshed, 1);

  const credContent = JSON.stringify({ wbsExport: 'WorkDaddy', version: 3, exportType: 'accounts' });
  let ctx = importSandbox(credContent, { ok: true, mode: 'migration', count: 2, stale: 1, migration: true });
  ctx.sandbox.onImportFile({ target: { files: [{}], value: '' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.calls.modals[0].title, '导入账号');
  assert.match(ctx.calls.modals[0].hint, /导入后请在旧设备停用这些账号/);
  await ctx.calls.modals[0].onConfirm('pw');
  assert.equal(ctx.calls.toasts[0].msg, '成功导入 2 个账号 其中 1 个登录态已过期 请在当前设备重新登录');

  ctx = importSandbox(credContent, { ok: true, mode: 'migration', count: 2, stale: 0, migration: true });
  ctx.sandbox.onImportFile({ target: { files: [{}], value: '' } });
  await new Promise((resolve) => setImmediate(resolve));
  await ctx.calls.modals[0].onConfirm('pw');
  assert.equal(ctx.calls.toasts[0].msg, '成功导入 2 个账号 请在旧设备停用这些账号');
});

test('导入设置先预览确认，备注冲突可选保留本机，失败项列出原因并标红', async () => {
  const settingsContent = JSON.stringify({ wbsExport: 'WorkDaddy', version: 3, exportType: 'account-settings' });
  const preview = {
    ok: true, mode: 'settings', preview: true,
    notes: {
      total: 4, applied: 3, create: 1, overwrite: 1, unchanged: 1, pending: 1, skipped: 1, conflicts: 1,
      details: [
        { uid: 'uid-a', nickname: 'Alice', phone: '13800000001', action: 'overwrite', before: '旧备注', after: '新备注' },
        { uid: 'uid-b', nickname: 'Bob', phone: '13800000002', action: 'create', before: '', after: '新增备注' },
        { uid: 'uid-c', nickname: 'Cara', phone: '13800000003', action: 'unchanged', before: '同备注', after: '同备注' },
        { uid: 'uid-missing', action: 'pending', before: '', after: '待匹配备注' },
        { uid: 'uid-gone', action: 'skipped', before: '', after: '' },
      ],
    },
    settingsPlan: [
      { key: 'tokenRefreshAdvanceDays', value: 7 },
      { key: 'backgroundMaskOpacity', value: 0.3 },
      { key: 'backgroundBlur', value: 0.4 },
      { key: 'accountOrder', value: { mode: 'fixed', count: 2 } },
      { key: 'primaryUid', value: 'uid-a', pending: false },
      { key: 'checkinAutomationEnabled', value: true },
      { key: 'sharedPoolEnabled', value: true, manual: true },
      { key: 'themeId', value: 'nebula' },
      { key: 'automations', value: { count: 2 } },
    ],
    preferences: { language: 'en' },
  };
  const imported = {
    ok: true, mode: 'settings', count: 2, kept: 1, pending: 1, settingsApplied: 2,
    settingResults: [
      { key: 'tokenRefreshAdvanceDays', ok: true },
      { key: 'backgroundMaskOpacity', ok: true },
      { key: 'backgroundBlur', ok: false, error: '磁盘只读' },
    ],
    settingFailures: [{ key: 'backgroundBlur', error: '磁盘只读' }],
    automationsImported: 1, automationsSkipped: 0, automationsInvalid: 0,
    preferences: { language: 'en' },
  };
  const ctx = importSandbox(settingsContent, null, {
    accounts: [{ uid: 'uid-a', nickname: 'Alice', phone: '13800000001' }],
    api: (url, init) => (JSON.parse(init.body).preview === true ? preview : imported),
  });
  ctx.sandbox.onImportFile({ target: { files: [{}], value: '' } });
  await new Promise((resolve) => setImmediate(resolve));
  await ctx.calls.modals[0].onConfirm('pw');
  const previewBody = JSON.parse(ctx.calls.api[0].init.body);
  assert.equal(previewBody.preview, true);
  assert.equal(ctx.dom.created.length, 1, '预览弹窗必须打开');
  const previewMask = ctx.dom.created[0];
  assert.equal(previewMask.id, 'wbs-settings-import-preview');
  for (const expected of ['覆盖备注', '新增备注', '保持不变', '待匹配', '跳过', '旧备注', '→', '新备注', '用文件覆盖', '保留本机',
    '自动续期', '提前 7 天', '透明度 30%', '强度 40%', '固定排序 含 2 个账号', 'Alice', '开启 需在会话页手动开启', '星云',
    '含 2 个任务 导入后默认停用', '本机没有该账号']) {
    assert.ok(previewMask.innerHTML.includes(expected), '预览缺少 ' + expected);
  }
  assert.equal(ctx.calls.api.length, 1, '预览阶段不能触发正式写入');
  previewMask._policy = { value: 'keep' };
  previewMask._children['[data-settings-import-confirm]'].listeners.click();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const importBody = JSON.parse(ctx.calls.api[1].init.body);
  assert.equal(importBody.preview, undefined);
  assert.equal(importBody.notePolicy, 'keep-local');
  assert.equal(ctx.calls.toasts[0].isErr, true);
  assert.equal(ctx.calls.toasts[0].msg, '已应用 2 个账号设置\n设置项 2 项已应用\n设置项 1 项失败');
  assert.equal(ctx.calls.refreshed, 1);
  assert.equal(previewMask.removed, true, '确认后预览弹窗关闭');
  const resultMask = ctx.dom.created[1];
  assert.equal(resultMask.id, 'wbs-settings-import-result');
  for (const expected of ['导入设置部分失败', 'is-warn', '背景模糊', '磁盘只读', '自动化任务导入 1 个', '保留本机备注 1 个']) {
    assert.ok(resultMask.innerHTML.includes(expected), '结果弹窗缺少 ' + expected);
  }
});


