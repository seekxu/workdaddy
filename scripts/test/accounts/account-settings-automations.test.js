'use strict';

// 导出设置附带自动化任务与导入设置预览确认：daemon 只读预览、保留本机策略与逐项写入结果。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../../lib.js');
const automation = require('../../automation.js');
const automationTransfer = require('../../automation-transfer.js');
const { replaceFileWithRetry } = require('../../atomic-file-write.js');
const secureTransfer = require('../../secure-transfer.js');
const tokenRefreshSettings = require('../../token-refresh-settings.js');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function tempDataDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'workdaddy-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
  return dir;
}

function writeAccount(dir, uid, overrides = {}) {
  const now = Date.now();
  const file = path.join(dir, 'accounts', uid + '.info');
  fs.writeFileSync(file, JSON.stringify({
    account: { uid, nickname: uid, phoneNumber: '13800000000' },
    auth: {
      accessToken: overrides.accessToken || 'access-' + uid,
      refreshToken: overrides.refreshToken || 'refresh-' + uid,
      domain: 'https://workbuddy.cn',
      expiresAt: overrides.expiresAt !== undefined ? overrides.expiresAt : now + 86400000,
      refreshExpiresAt: now + 10 * 86400000,
      lastRefreshTime: now - 1000,
    },
  }));
  return file;
}

function writeMeta(dir, accounts, orderMode) {
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ accounts, accountOrderMode: orderMode || 'expiry' }));
}
const readMeta = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));

function transferRouteSource() {
  const exportStart = daemonSource.indexOf('  // 导出账号：密码必填；v3 使用 gzip + AES-GCM');
  const importStart = daemonSource.indexOf('  // 导入账号：v3/v2 必须输入密码；');
  const importEnd = daemonSource.indexOf('  // 主题列表（内置 + 用户自定义）', importStart);
  assert.ok(exportStart > 0 && importStart > exportStart && importEnd > importStart, '账号导出/导入路由源码必须可定位');
  return daemonSource.slice(exportStart, importEnd);
}

async function invokeTransfer(pathname, body, dataDir, overrides = {}) {
  const records = [];
  const deps = {
    DATA_DIR: dataDir, PROFILE: { id: 'workbuddy-cn' }, sharedDataDir: () => path.join(dataDir, 'shared'),
    readBody: () => Promise.resolve(body), json: (res, code, obj) => { records.push({ code, obj }); return code; },
    requiredPassword: secureTransfer.requiredPassword, listAccounts: lib.listAccounts, backupPath: lib.backupPath,
    fs, path, replaceFileWithRetry, getAccountOrder: lib.getAccountOrder,
    createEncryptedExport: secureTransfer.createEncryptedExport, openEncryptedExport: secureTransfer.openEncryptedExport,
    normalizeAccountImportJson: lib.normalizeAccountImportJson, migrateAccountIdentities: lib.migrateAccountIdentities,
    wdCompatText: lib.wdCompatText, updateMeta: lib.updateMeta, invalidateCurrentAccountCache: () => {},
    parseAuthJson: lib.parseAuthJson, decryptLegacyExport: () => { throw new Error('legacy export should not be used'); },
    EXPORT_PASSPHRASE: 'workdaddy', normalizeSyncPreferences: lib.normalizeSyncPreferences, applyAccountNotes: lib.applyAccountNotes,
    readTokenRefreshSettings: tokenRefreshSettings.readTokenRefreshSettings,
    setTokenRefreshSettings: tokenRefreshSettings.setTokenRefreshSettings,
    readAutomations: automation.readAutomations, writeAutomations: automation.writeAutomations,
    validateTask: automation.validateTask, exportDefinitions: automationTransfer.exportDefinitions,
    importDefinitions: automationTransfer.importDefinitions, readBuiltinAutomationMarkers: () => ({}),
    invalidateAutomationsCache: () => {}, wakeAutomationScheduler: () => {},
    applyThemeByCdp: () => Promise.resolve({ ok: true }), notifyAccountsUpdated: () => {}, ensureDirs: lib.ensureDirs,
    currentAccount: () => null, liveAccountHolder: () => null, sameSessionCredential: () => false,
    credentialRejectionPersisted: () => false, clearTokenRejected: () => {}, markAccountAuthRejected: () => {}, log: () => {},
    ...overrides,
  };
  const names = Object.keys(deps);
  const run = new Function(...names, 'req', 'res', 'p', 'return (async () => {\n' + transferRouteSource() + '\n})();');
  await run(...names.map((name) => deps[name]), { method: 'POST', headers: {} }, {}, pathname);
  assert.equal(records.length, 1);
  return records[0];
}
test('导出设置可附带自建自动化任务，导入跳过相同 ID 且新任务保持停用', async (t) => {
  const source = tempDataDir(t);
  writeAccount(source, 'uid-a');
  writeMeta(source, { 'uid-a': { uid: 'uid-a', note: '备注A' } });
  const taskA = { schemaVersion: 3, id: 'my-task-a', name: '我的任务A', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] };
  const taskB = { schemaVersion: 3, id: 'my-task-b', name: '我的任务B', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] };
  const builtin = { schemaVersion: 3, id: 'builtin-task', name: '内置任务', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] };
  automation.writeAutomations(source, [taskA, taskB, builtin]);
  const markers = { 'builtin-task': { managed: true } };

  const withTasks = await invokeTransfer('/api/accounts/export', { password: 'pw', mode: 'settings', includeAutomations: true }, source, { readBuiltinAutomationMarkers: () => markers });
  assert.equal(withTasks.obj.automations, 2);
  const withPayload = secureTransfer.openEncryptedExport(withTasks.obj.content, 'account-settings', 'pw', 'workbuddy-cn');
  assert.deepEqual(Array.from(withPayload.automations, (task) => task.id).sort(), ['my-task-a', 'my-task-b']);
  assert.equal(JSON.stringify(withPayload).includes('builtin-task'), false, '内置任务不能随导出设置带出');
  assert.equal(JSON.stringify(withPayload).includes('compatible'), false);

  const withoutTasks = await invokeTransfer('/api/accounts/export', { password: 'pw', mode: 'settings' }, source, { readBuiltinAutomationMarkers: () => markers });
  assert.equal(withoutTasks.obj.automations, 0);
  assert.equal(secureTransfer.openEncryptedExport(withoutTasks.obj.content, 'account-settings', 'pw', 'workbuddy-cn').automations, undefined);

  const migration = await invokeTransfer('/api/accounts/export', { password: 'pw', uids: ['uid-a'] }, source, { readBuiltinAutomationMarkers: () => markers });
  assert.equal(secureTransfer.openEncryptedExport(migration.obj.content, 'accounts', 'pw', 'workbuddy-cn').automations, undefined, '迁移导出不附带自动化任务');

  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  writeMeta(target, { 'uid-a': { uid: 'uid-a', note: '旧备注' } });
  automation.writeAutomations(target, [Object.assign({}, taskA, { name: '本机已有的A', enabled: true })]);
  const imported = await invokeTransfer('/api/accounts/import', { content: withTasks.obj.content, password: 'pw' }, target, { readBuiltinAutomationMarkers: () => markers });
  assert.equal(imported.code, 200);
  assert.equal(imported.obj.automationsImported, 1);
  assert.equal(imported.obj.automationsSkipped, 1);
  assert.equal(imported.obj.automationsInvalid, 0);
  assert.ok(imported.obj.settingResults.some((item) => item.key === 'automations' && item.ok === true));
  const tasksAfter = automation.readAutomations(target);
  assert.equal(tasksAfter.find((task) => task.id === 'my-task-a').name, '本机已有的A', '相同 ID 跳过不覆盖本机任务');
  assert.equal(tasksAfter.find((task) => task.id === 'my-task-b').enabled, false, '新导入任务默认停用');
  assert.equal(tasksAfter.find((task) => task.id === 'my-task-b').name, '我的任务B');
});

test('导入设置预览只读不落盘，保留本机备注与逐项写入失败原因可返回', async (t) => {
  const content = secureTransfer.createEncryptedExport('account-settings', {
    exportType: 'WorkDaddy-account-settings',
    version: 1,
    notes: [{ uid: 'uid-a', note: '文件备注A' }, { uid: 'uid-b', note: '文件备注B' }],
    settings: { tokenRefreshAdvanceDays: 7, backgroundMaskOpacity: 0.5, backgroundBlur: 0.6 },
    preferences: { language: 'en' },
  }, 'pw');
  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  writeMeta(target, { 'uid-a': { uid: 'uid-a', note: '本机旧备注', sort: 3 } });

  const preview = await invokeTransfer('/api/accounts/import', { content, password: 'pw', preview: true }, target);
  assert.equal(preview.code, 200);
  assert.equal(preview.obj.preview, true);
  assert.equal(preview.obj.notes.create, 0);
  assert.equal(preview.obj.notes.overwrite, 1);
  assert.equal(preview.obj.notes.pending, 1);
  assert.equal(preview.obj.notes.skipped, 1);
  assert.equal(preview.obj.notes.conflicts, 1);
  const overwriteDetail = preview.obj.notes.details.find((item) => item.uid === 'uid-a');
  assert.deepEqual({ action: overwriteDetail.action, before: overwriteDetail.before, after: overwriteDetail.after },
    { action: 'overwrite', before: '本机旧备注', after: '文件备注A' });
  assert.deepEqual(Array.from(preview.obj.settingsPlan, (item) => item.key),
    ['tokenRefreshAdvanceDays', 'backgroundMaskOpacity', 'backgroundBlur']);
  assert.equal(readMeta(target).accounts['uid-a'].note, '本机旧备注', '预览不能改本机备注');
  assert.equal(readMeta(target).pendingAccountNotes, undefined, '预览不能写暂存备注');
  assert.equal(fs.existsSync(path.join(target, 'mask.json')), false, '预览不能落盘通用设置');

  const kept = await invokeTransfer('/api/accounts/import', { content, password: 'pw', notePolicy: 'keep-local' }, target, {
    replaceFileWithRetry: (file, data, mode) => {
      if (String(file).includes('background-blur')) throw new Error('磁盘只读');
      return replaceFileWithRetry(file, data, mode);
    },
  });
  assert.equal(kept.code, 200);
  assert.equal(kept.obj.count, 0);
  assert.equal(kept.obj.kept, 1);
  assert.equal(kept.obj.pending, 1);
  assert.equal(kept.obj.settingsApplied, 2);
  assert.equal(readMeta(target).accounts['uid-a'].note, '本机旧备注', '保留本机策略不能覆盖本机备注');
  assert.equal(readMeta(target).pendingAccountNotes['uid-b'].note, '文件备注B');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'mask.json'), 'utf8')).opacity, 0.5);
  assert.equal(fs.existsSync(path.join(target, 'background-blur.json')), false);
  const blurResult = kept.obj.settingResults.find((item) => item.key === 'backgroundBlur');
  assert.deepEqual({ ok: blurResult.ok, error: blurResult.error }, { ok: false, error: '磁盘只读' });
  assert.equal(kept.obj.settingFailures.length, 1);
  assert.equal(kept.obj.settingFailures[0].key, 'backgroundBlur');

  const overwrite = await invokeTransfer('/api/accounts/import', { content, password: 'pw', notePolicy: 'overwrite' }, target);
  assert.equal(overwrite.obj.count, 1);
  assert.equal(readMeta(target).accounts['uid-a'].note, '文件备注A');
});

