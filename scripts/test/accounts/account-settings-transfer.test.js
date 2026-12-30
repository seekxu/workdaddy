'use strict';

// 导出设置覆盖面与未匹配暂存：排序、主账号、签到开关、共享池、主题导入导出，
// 以及新电脑先导设置后登录时备注/排序/主账号自动套用。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../../lib.js');
const automation = require('../../automation.js');
const { replaceFileWithRetry } = require('../../atomic-file-write.js');
const secureTransfer = require('../../secure-transfer.js');
const tokenRefreshSettings = require('../../token-refresh-settings.js');
const { createPrimaryAccountStore } = require('../../primary-account.js');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-settings-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'accounts'), { recursive: true });
  return dir;
}

function writeAccount(dir, uid) {
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'accounts', uid + '.info'), JSON.stringify({
    account: { uid, nickname: uid, phoneNumber: '13800000000' },
    auth: {
      accessToken: 'access-' + uid, refreshToken: 'refresh-' + uid,
      domain: 'https://workbuddy.cn', expiresAt: now + 86400000,
      refreshExpiresAt: now + 10 * 86400000, lastRefreshTime: now - 1000,
    },
  }));
}

function writeMeta(dir, accounts, extra) {
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ accounts, accountOrderMode: 'expiry', ...(extra || {}) }));
}
const readMeta = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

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
    DATA_DIR: dataDir, PROFILE: { id: 'workbuddy-cn', capabilities: { sharedPool: true } },
    sharedDataDir: () => path.join(dataDir, 'shared'),
    readBody: () => Promise.resolve(body), json: (res, code, obj) => { records.push({ code, obj }); return code; },
    requiredPassword: secureTransfer.requiredPassword, listAccounts: lib.listAccounts, backupPath: lib.backupPath,
    fs, path, replaceFileWithRetry, getAccountOrder: lib.getAccountOrder, setAccountOrder: lib.setAccountOrder,
    applyImportedAccountOrder: lib.applyImportedAccountOrder,
    createEncryptedExport: secureTransfer.createEncryptedExport, openEncryptedExport: secureTransfer.openEncryptedExport,
    normalizeAccountImportJson: lib.normalizeAccountImportJson, migrateAccountIdentities: lib.migrateAccountIdentities,
    wdCompatText: lib.wdCompatText, updateMeta: lib.updateMeta, invalidateCurrentAccountCache: () => {},
    parseAuthJson: lib.parseAuthJson, decryptLegacyExport: () => { throw new Error('legacy export should not be used'); },
    EXPORT_PASSPHRASE: 'workdaddy', normalizeSyncPreferences: lib.normalizeSyncPreferences, applyAccountNotes: lib.applyAccountNotes,
    readTokenRefreshSettings: tokenRefreshSettings.readTokenRefreshSettings,
    setTokenRefreshSettings: tokenRefreshSettings.setTokenRefreshSettings,
    applyThemeByCdp: () => Promise.resolve({ ok: true }), notifyAccountsUpdated: () => {}, ensureDirs: lib.ensureDirs,
    currentAccount: () => null, liveAccountHolder: () => null, sameSessionCredential: () => false,
    credentialRejectionPersisted: () => false, clearTokenRejected: () => {}, markAccountAuthRejected: () => {}, log: () => {},
    readSharedSessionPool: lib.readSharedSessionPool, writeSharedSessionPool: lib.writeSharedSessionPool,
    primaryAccountStore: createPrimaryAccountStore(dataDir, (uid) => fs.existsSync(lib.backupPath(dataDir, uid))),
    readCurrentAutomations: () => automation.readAutomations(dataDir),
    stepsContainCheckin: automation.stepsContainCheckin,
    setCheckinAutomationEnabled: automation.setCheckinAutomationEnabled,
    getTheme: (id) => (id === 'nebula' ? { id } : null),
    ...overrides,
  };
  const names = Object.keys(deps);
  const run = new Function(...names, 'req', 'res', 'p', 'return (async () => {\n' + transferRouteSource() + '\n})();');
  await run(...names.map((name) => deps[name]), { method: 'POST', headers: {} }, {}, pathname);
  assert.equal(records.length, 1);
  return records[0];
}

const settingsEnvelope = (payload) => secureTransfer.createEncryptedExport('account-settings', {
  exportType: 'WorkDaddy-account-settings', version: 1, ...payload,
}, 'pw');

test('未匹配备注暂存并在账号出现后自动套用，本机备注优先且手工设置清除暂存', (t) => {
  const dir = tempDataDir(t);
  writeAccount(dir, 'uid-a');
  writeMeta(dir, { 'uid-a': { uid: 'uid-a', note: '' } });
  const result = lib.applyAccountNotes(dir, [
    { uid: 'uid-a', note: '导出备注A' }, { uid: 'uid-b', note: '旧电脑备注B' }, { uid: 'uid-c', note: '' },
    { uid: '__proto__', note: 'bad' }, { uid: 'uid-c', note: '备注C' },
  ]);
  assert.deepEqual(Array.from(result.applied), ['uid-a']);
  assert.equal(result.skipped, 3, '缺失账号按条目计数，保持原有 skipped 语义');
  assert.equal(result.pending, 2, 'uid-b 与 uid-c 各写入一条暂存');
  const meta = readMeta(dir);
  assert.equal(meta.accounts['uid-a'].note, '导出备注A');
  assert.equal(meta.pendingAccountNotes['uid-b'].note, '旧电脑备注B');
  assert.equal(meta.pendingAccountNotes['uid-c'].note, '备注C');
  assert.equal(Object.prototype.note, undefined);

  writeAccount(dir, 'uid-b');
  lib.updateMeta(dir, { accountId: 'uid-b', uid: 'uid-b', nickname: 'B' });
  assert.equal(readMeta(dir).accounts['uid-b'].note, '旧电脑备注B');
  assert.equal(readMeta(dir).pendingAccountNotes?.['uid-b'], undefined);

  // 本机已有备注时不被暂存覆盖，且暂存被清理。
  writeMeta(dir, { 'uid-a': { uid: 'uid-a', note: '' }, 'uid-d': { uid: 'uid-d', note: '本机备注D' } }, { pendingAccountNotes: { 'uid-d': { note: '旧暂存', at: 1 } } });
  writeAccount(dir, 'uid-d');
  lib.updateMeta(dir, { accountId: 'uid-d', uid: 'uid-d', nickname: 'D' });
  assert.equal(readMeta(dir).accounts['uid-d'].note, '本机备注D');
  assert.equal(readMeta(dir).pendingAccountNotes, undefined);

  // 手工保存备注清除暂存。
  writeAccount(dir, 'uid-e');
  writeMeta(dir, { 'uid-a': { uid: 'uid-a' } }, { pendingAccountNotes: { 'uid-e': { note: '暂存E', at: 1 } } });
  lib.setAccountNote(dir, { uid: 'uid-e', note: '手写E' });
  assert.equal(readMeta(dir).pendingAccountNotes, undefined);
  assert.equal(readMeta(dir).accounts['uid-e'].note, '手写E');

  // 暂存备注在 listAccounts 里只读可见。
  writeAccount(dir, 'uid-f');
  writeMeta(dir, { 'uid-a': { uid: 'uid-a' } }, { pendingAccountNotes: { 'uid-f': { note: '暂存F', at: 1 } } });
  assert.equal(lib.listAccounts(dir).find((item) => item.uid === 'uid-f').note, '暂存F');
});

test('新电脑先导设置后登录：备注、排序与主账号在账号出现后自动套用', async (t) => {
  const content = settingsEnvelope({
    notes: [{ uid: 'uid-b', note: '备注B' }, { uid: 'uid-c', note: '备注C' }],
    settings: {
      accountOrder: { mode: 'fixed', uids: ['uid-c', 'uid-b'] },
      primaryUid: 'uid-c',
    },
  });
  const target = tempDataDir(t);
  writeMeta(target, {});
  const imported = await invokeTransfer('/api/accounts/import', { content, password: 'pw' }, target);
  assert.equal(imported.code, 200);
  assert.equal(imported.obj.pending, 2);
  assert.equal(imported.obj.accountOrderApplied, true);
  assert.equal(imported.obj.accountOrderPending, 2);
  assert.equal(imported.obj.primaryPending, true);
  assert.equal(imported.obj.primaryApplied, false);
  assert.equal(readMeta(target).pendingAccountOrder.mode, 'fixed');
  assert.deepEqual(Array.from(readMeta(target).pendingAccountOrder.uids), ['uid-c', 'uid-b']);

  // 先登录 uid-b：备注套用、排序只落位已出现的账号，主账号仍待匹配。
  writeAccount(target, 'uid-b');
  lib.updateMeta(target, { accountId: 'uid-b', uid: 'uid-b', nickname: 'B' });
  assert.equal(readMeta(target).accounts['uid-b'].note, '备注B');
  assert.equal(readMeta(target).accounts['uid-b'].sort, 1);
  assert.deepEqual(Array.from(readMeta(target).pendingAccountOrder.uids), ['uid-c']);

  // 再登录 uid-c：排序按导出顺序落位并清掉暂存，主账号自动转正。
  writeAccount(target, 'uid-c');
  lib.updateMeta(target, { accountId: 'uid-c', uid: 'uid-c', nickname: 'C' });
  const meta = readMeta(target);
  assert.equal(meta.accounts['uid-c'].note, '备注C');
  assert.equal(meta.accounts['uid-c'].sort, 1);
  assert.equal(meta.accounts['uid-b'].sort, 2);
  assert.equal(meta.pendingAccountOrder, undefined);
  assert.equal(meta.pendingAccountNotes, undefined);
  const store = createPrimaryAccountStore(target, (uid) => fs.existsSync(lib.backupPath(target, uid)));
  assert.equal(store.get(), 'uid-c');
  assert.equal(readJson(path.join(target, 'primary-account.json')).pending, undefined);
});

test('导出设置包含排序 主账号 签到 共享池与主题，导入按安全边界应用', async (t) => {
  const source = tempDataDir(t);
  writeAccount(source, 'uid-a');
  writeAccount(source, 'uid-b');
  writeMeta(source, { 'uid-a': { uid: 'uid-a', note: '备注A', sort: 2 }, 'uid-b': { uid: 'uid-b', note: '备注B', sort: 1 } }, { accountOrderMode: 'fixed' });
  fs.writeFileSync(path.join(source, 'current-theme.json'), JSON.stringify({ id: 'nebula' }));
  lib.writeSharedSessionPool(source, { enabled: true, enabledAt: Date.now() });
  automation.writeAutomations(source, [
    { schemaVersion: 3, id: 'daily-account-checkin', name: '每日签到', enabled: false, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] },
  ]);
  fs.writeFileSync(path.join(source, 'automation-builtins.json'), JSON.stringify({ 'daily-account-checkin': { managed: true } }));
  const store = createPrimaryAccountStore(source, (uid) => fs.existsSync(lib.backupPath(source, uid)));
  store.set('uid-a');
  const exported = await invokeTransfer('/api/accounts/export', { password: 'pw', mode: 'settings' }, source);
  const payload = secureTransfer.openEncryptedExport(exported.obj.content, 'account-settings', 'pw', 'workbuddy-cn');
  assert.deepEqual(JSON.parse(JSON.stringify(payload.settings.accountOrder)), { mode: 'fixed', uids: ['uid-b', 'uid-a'] });
  assert.equal(payload.settings.primaryUid, 'uid-a');
  assert.equal(payload.settings.checkinAutomationEnabled, false);
  assert.equal(payload.settings.sharedPoolEnabled, true);
  assert.equal(payload.settings.themeId, 'nebula');

  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  writeAccount(target, 'uid-b');
  writeMeta(target, { 'uid-a': { uid: 'uid-a', note: '旧A' }, 'uid-b': { uid: 'uid-b', note: '旧B' } }, { accountOrderMode: 'expiry' });
  fs.writeFileSync(path.join(target, 'current-theme.json'), JSON.stringify({ id: 'default' }));
  lib.writeSharedSessionPool(target, { enabled: true, enabledAt: Date.now() });
  automation.writeAutomations(target, [
    { schemaVersion: 3, id: 'daily-account-checkin', name: '每日签到', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] },
  ]);
  fs.writeFileSync(path.join(target, 'automation-builtins.json'), JSON.stringify({ 'daily-account-checkin': { managed: true } }));
  const themeCalls = [];
  const imported = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: payload.notes, settings: { ...payload.settings, sharedPoolEnabled: false } }),
    password: 'pw',
  }, target, { applyThemeByCdp: (id) => { themeCalls.push(id); return Promise.resolve({ ok: true }); } });
  assert.equal(imported.code, 200);
  assert.equal(imported.obj.accountOrderApplied, true);
  assert.equal(imported.obj.primaryApplied, true);
  assert.equal(imported.obj.checkinApplied, true);
  assert.equal(imported.obj.sharedPoolDisabled, true);
  assert.equal(imported.obj.themeApplied, true);
  const meta = readMeta(target);
  assert.equal(meta.accountOrderMode, 'fixed');
  assert.equal(meta.accounts['uid-b'].sort, 1);
  assert.equal(meta.accounts['uid-a'].sort, 2);
  assert.equal(readJson(path.join(target, 'primary-account.json')).uid, 'uid-a');
  assert.equal(automation.readAutomations(target).find((task) => task.id === 'daily-account-checkin').enabled, false);
  assert.equal(lib.readSharedSessionPool(target).enabled, false);
  assert.equal(readJson(path.join(target, 'current-theme.json')).id, 'nebula');
  assert.deepEqual(themeCalls, ['nebula']);

  // 导出为开启但本机未开启：不自动开启，只提示手动。
  const manual = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '备注A' }], settings: { sharedPoolEnabled: true } }),
    password: 'pw',
  }, target);
  assert.equal(manual.obj.sharedPoolNeedsManual, true);
  assert.equal(lib.readSharedSessionPool(target).enabled, false);

  // 本机不存在的主题不覆盖当前主题。
  const unknownTheme = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '备注A' }], settings: { themeId: 'custom-missing' } }),
    password: 'pw',
  }, target);
  assert.equal(unknownTheme.obj.themeApplied, false);
  assert.equal(readJson(path.join(target, 'current-theme.json')).id, 'nebula');
});

test('旧格式设置导入不覆盖本机排序 主账号 签到 共享池与主题', async (t) => {
  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  writeMeta(target, { 'uid-a': { uid: 'uid-a', note: '', sort: 5 } }, { accountOrderMode: 'fixed' });
  fs.writeFileSync(path.join(target, 'current-theme.json'), JSON.stringify({ id: 'default' }));
  lib.writeSharedSessionPool(target, { enabled: true, enabledAt: Date.now() });
  automation.writeAutomations(target, [
    { schemaVersion: 3, id: 'daily-account-checkin', name: '每日签到', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] },
  ]);
  createPrimaryAccountStore(target, (uid) => fs.existsSync(lib.backupPath(target, uid))).set('uid-a');
  const imported = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '新备注' }], settings: { tokenRefreshAdvanceDays: 7 } }),
    password: 'pw',
  }, target);
  assert.equal(imported.code, 200);
  assert.equal(imported.obj.accountOrderApplied, false);
  assert.equal(imported.obj.primaryApplied, false);
  assert.equal(imported.obj.checkinApplied, false);
  assert.equal(imported.obj.themeApplied, false);
  const meta = readMeta(target);
  assert.equal(meta.accounts['uid-a'].note, '新备注');
  assert.equal(meta.accounts['uid-a'].sort, 5);
  assert.equal(meta.accountOrderMode, 'fixed');
  assert.equal(readJson(path.join(target, 'primary-account.json')).uid, 'uid-a');
  assert.equal(automation.readAutomations(target)[0].enabled, true);
  assert.equal(lib.readSharedSessionPool(target).enabled, true);
  assert.equal(readJson(path.join(target, 'current-theme.json')).id, 'default');
});

test('签到自动化开关只切换内置签到任务，不碰用户自建任务', (t) => {
  const dir = tempDataDir(t);
  automation.writeAutomations(dir, [
    { schemaVersion: 3, id: 'daily-account-checkin', name: '每日签到', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] },
    { schemaVersion: 3, id: 'my-checkin', name: '自建签到', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] },
    { schemaVersion: 3, id: 'other-task', name: '其他任务', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'session.list' }] },
  ]);
  fs.writeFileSync(path.join(dir, 'automation-builtins.json'), JSON.stringify({ 'daily-account-checkin': { managed: true } }));
  const off = automation.setCheckinAutomationEnabled(dir, false);
  assert.equal(off.applied, true);
  const tasks = automation.readAutomations(dir);
  assert.equal(tasks.find((task) => task.id === 'daily-account-checkin').enabled, false);
  assert.equal(tasks.find((task) => task.id === 'my-checkin').enabled, true, '用户自建签到任务不能被设置导入改动');
  assert.equal(tasks.find((task) => task.id === 'other-task').enabled, true);
  assert.equal(automation.setCheckinAutomationEnabled(dir, 'yes').applied, false);
  const empty = automation.setCheckinAutomationEnabled(tempDataDir(t), true);
  assert.equal(empty.applied, false);
  assert.equal(empty.skipped, true, '没有内置签到任务时按已跳过处理');
  const noMarker = tempDataDir(t);
  automation.writeAutomations(noMarker, [
    { schemaVersion: 3, id: 'daily-account-checkin', name: '每日签到', enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [{ op: 'account.checkin' }] },
  ]);
  assert.equal(automation.setCheckinAutomationEnabled(noMarker, false).applied, false, '没有内置标记的任务不当作内置任务切换');
});

test('主账号暂存：账号出现前不返回，出现后自动转正，缺失账号默认仍报错', (t) => {
  const dir = tempDataDir(t);
  const store = createPrimaryAccountStore(dir, (uid) => fs.existsSync(lib.backupPath(dir, uid)));
  assert.throws(() => store.set('uid-a'), /账号备份不存在/);
  store.set('uid-a', { allowPending: true });
  assert.equal(store.get(), '');
  assert.equal(readJson(path.join(dir, 'primary-account.json')).pending, true);
  writeAccount(dir, 'uid-a');
  assert.equal(store.get(), 'uid-a');
  assert.equal(readJson(path.join(dir, 'primary-account.json')).pending, undefined);
  store.set('');
  assert.equal(store.get(), '');
});

test('只有设置导出预览不占切号互斥，迁移与明文文件带 preview 仍持锁', async (t) => {
  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  let locks = 0;
  let releases = 0;
  const lock = async () => { locks += 1; return () => { releases += 1; }; };
  const preview = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '新备注' }], settings: {} }),
    password: 'pw', preview: true,
  }, target, { assertAccountSwitchIdle: lock });
  assert.equal(preview.obj.preview, true);
  assert.equal(locks, 0, '设置预览只读不占切号互斥');
  const migration = await invokeTransfer('/api/accounts/import', {
    content: secureTransfer.createEncryptedExport('accounts', { exportType: 'WorkDaddy-accounts', accounts: [] }, 'pw'),
    password: 'pw', preview: true,
  }, target, { assertAccountSwitchIdle: lock });
  assert.equal(migration.obj.ok, false);
  assert.equal(locks, 1, '迁移文件不能借 preview 绕过切号互斥');
  assert.equal(releases, 1, '异常路径也要释放互斥');
  const plain = await invokeTransfer('/api/accounts/import', {
    content: '[]', format: 'plain-json', preview: true,
  }, target, { assertAccountSwitchIdle: lock });
  assert.equal(plain.obj.ok, false);
  assert.equal(locks, 2, '明文 JSON 导入不能借 preview 绕过切号互斥');
  assert.equal(releases, 2);
});

test('导入关闭共享池与正常关闭共用并发锁，忙碌时记为失败且不改开关', async (t) => {
  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  lib.writeSharedSessionPool(target, { enabled: true, enabledAt: Date.now() });
  const busy = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '' }], settings: { sharedPoolEnabled: false } }),
    password: 'pw',
  }, target, {
    acquireSharedPoolOperation: () => { throw Object.assign(new Error('共享池正在执行开启 请稍后再试'), { status: 409 }); },
  });
  assert.equal(busy.obj.sharedPoolDisabled, false);
  assert.equal(busy.obj.settingFailures[0].key, 'sharedPoolEnabled');
  assert.equal(lib.readSharedSessionPool(target).enabled, true, '锁被占用时不能关掉共享池');
  let released = 0;
  const ok = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '' }], settings: { sharedPoolEnabled: false } }),
    password: 'pw',
  }, target, {
    acquireSharedPoolOperation: () => () => { released += 1; },
  });
  assert.equal(ok.obj.sharedPoolDisabled, true);
  assert.equal(released, 1, '关闭后要释放并发锁');
  assert.equal(lib.readSharedSessionPool(target).enabled, false);
});

test('导入签到开关在没有内置签到任务时记为已跳过而非失败', async (t) => {
  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  const imported = await invokeTransfer('/api/accounts/import', {
    content: settingsEnvelope({ notes: [{ uid: 'uid-a', note: '' }], settings: { checkinAutomationEnabled: true } }),
    password: 'pw',
  }, target);
  assert.equal(imported.obj.checkinApplied, false);
  assert.equal(imported.obj.settingFailures.length, 0);
  assert.equal(imported.obj.settingResults.find((item) => item.key === 'checkinAutomationEnabled').skipped, true);
});
