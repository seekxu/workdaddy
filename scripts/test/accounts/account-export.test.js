'use strict';

// 账号导出与导入：迁移导出（含凭据）与导出设置（不含令牌）拆分、备注与设置合并、
// 凭据导入统计、导出/导入弹窗交互与吊销诊断提示。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const lib = require('../../lib.js');
const { replaceFileWithRetry } = require('../../atomic-file-write.js');
const secureTransfer = require('../../secure-transfer.js');
const tokenRefreshSettings = require('../../token-refresh-settings.js');

const scriptsDir = path.join(__dirname, '..', '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function tempDataDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'workdaddy-transfer-'));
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

test('仅备注合并：只更新本机已有备注，不写凭据不改排序、不创建账号、不原型污染', (t) => {
  const dir = tempDataDir(t);
  const files = ['uid-a', 'uid-b', 'uid-c'].map((uid) => writeAccount(dir, uid));
  const before = files.map((file) => fs.readFileSync(file, 'utf8'));
  writeMeta(dir, {
    'uid-a': { uid: 'uid-a', note: '本机备注A', sort: 3 },
    'uid-b': { uid: 'uid-b', note: '本机备注B', sort: 1 },
    'uid-c': { uid: 'uid-c', note: '本机备注C' },
  });
  const result = lib.applyAccountNotes(dir, [
    { uid: 'uid-a', note: '导出备注A' }, { uid: 'uid-b', note: '导出备注B' },
    { uid: 'missing-uid', note: '本机没有' }, { uid: '__proto__', note: 'bad' }, { uid: '../escape', note: 'bad' },
  ]);
  assert.deepEqual(Array.from(result.applied).sort(), ['uid-a', 'uid-b']);
  assert.equal(result.skipped, 1);
  const meta = readMeta(dir);
  assert.equal(meta.accounts['uid-a'].note, '导出备注A');
  assert.equal(meta.accounts['uid-c'].note, '本机备注C');
  assert.equal(meta.accounts['uid-a'].sort, 3);
  assert.equal(meta.accountOrderMode, 'expiry');
  assert.equal(Object.prototype.note, undefined);
  assert.equal(fs.existsSync(path.join(dir, 'accounts', 'missing-uid.info')), false);
  files.forEach((file, index) => assert.equal(fs.readFileSync(file, 'utf8'), before[index]));
  lib.applyAccountNotes(dir, [{ uid: 'uid-a', note: '' }]);
  assert.equal(readMeta(dir).accounts['uid-a'].note, '');
  assert.deepEqual(lib.normalizeSyncPreferences({ language: 'zh', accountMask: true, bad: 1 }), { language: 'zh', accountMask: true });
});

test('导出拆分：迁移导出含凭据，导出设置不含令牌与排序，只带备注、偏好和设置', async (t) => {
  const dir = tempDataDir(t);
  writeAccount(dir, 'uid-a', { expiresAt: Date.now() - 1000 });
  writeAccount(dir, 'uid-b');
  writeMeta(dir, { 'uid-a': { uid: 'uid-a', note: '备注A', sort: 2 }, 'uid-b': { uid: 'uid-b', note: '备注B', sort: 1 } }, 'fixed');
  fs.writeFileSync(path.join(dir, 'mask.json'), JSON.stringify({ opacity: 0.25 }));
  fs.writeFileSync(path.join(dir, 'background-blur.json'), JSON.stringify({ blur: 0.5 }));
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shared', 'token-refresh-settings.json'), JSON.stringify({ advanceDays: 14 }));

  const migration = await invokeTransfer('/api/accounts/export', { password: 'pw', uids: ['uid-a', 'uid-b'] }, dir);
  assert.equal(migration.code, 200);
  assert.equal(migration.obj.mode, 'migration');
  assert.equal(migration.obj.count, 2);
  assert.match(migration.obj.filename, /^WorkDaddy-账号导出-/);
  const migrationPayload = secureTransfer.openEncryptedExport(migration.obj.content, 'accounts', 'pw', 'workbuddy-cn');
  assert.equal(migrationPayload.migration, true);
  assert.match(JSON.stringify(migrationPayload), /refresh-uid-a/);

  const settings = await invokeTransfer('/api/accounts/export', {
    password: 'pw', uids: ['uid-a', 'uid-b'], mode: 'settings',
    preferences: { language: 'zh', accountMask: true, accountNoteHover: false, growthPlanHover: true, creditDetailHover: true, tokenDetailHover: false, injected: 'x' },
  }, dir);
  assert.equal(settings.obj.mode, 'settings');
  assert.match(settings.obj.filename, /^WorkDaddy-账号设置-/);
  assert.match(settings.obj.content, /"exportType":"account-settings"/);
  const payload = secureTransfer.openEncryptedExport(settings.obj.content, 'account-settings', 'pw', 'workbuddy-cn');
  assert.equal(payload.exportType, 'WorkDaddy-account-settings');
  assert.deepEqual(JSON.parse(JSON.stringify(payload.notes)).sort((a, b) => a.uid.localeCompare(b.uid)),
    [{ uid: 'uid-a', note: '备注A' }, { uid: 'uid-b', note: '备注B' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(payload.preferences)),
    { language: 'zh', accountMask: true, accountNoteHover: false, growthPlanHover: true, creditDetailHover: true, tokenDetailHover: false });
  assert.deepEqual(JSON.parse(JSON.stringify(payload.settings)),
    {
      tokenRefreshAdvanceDays: 14, backgroundMaskOpacity: 0.25, backgroundBlur: 0.5,
      accountOrder: { mode: 'fixed', uids: ['uid-b', 'uid-a'] },
      checkinAutomationEnabled: false, sharedPoolEnabled: false,
    });
  const serialized = JSON.stringify(payload);
  for (const secret of ['access-uid-a', 'refresh-uid-a', 'access-uid-b', 'refresh-uid-b']) {
    assert.equal(serialized.includes(secret), false, '导出设置不能包含任何令牌');
  }
  assert.equal(serialized.includes('"sort"'), false);
  assert.equal(serialized.includes('accountOrderMode'), false);
});

test('导出设置导入只合并备注与设置，凭据导入统计过期账号并保留迁移标记', async (t) => {
  const source = tempDataDir(t);
  writeAccount(source, 'uid-a');
  writeAccount(source, 'uid-b');
  writeMeta(source, { 'uid-a': { uid: 'uid-a', note: '源设备备注A' }, 'uid-b': { uid: 'uid-b', note: '源设备备注B' } });
  fs.writeFileSync(path.join(source, 'mask.json'), JSON.stringify({ opacity: 0.3 }));
  fs.writeFileSync(path.join(source, 'background-blur.json'), JSON.stringify({ blur: 0.4 }));
  fs.mkdirSync(path.join(source, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(source, 'shared', 'token-refresh-settings.json'), JSON.stringify({ advanceDays: 3 }));
  const exported = await invokeTransfer('/api/accounts/export', {
    password: 'pw', mode: 'settings', preferences: { language: 'en', accountMask: true, accountNoteHover: false },
  }, source);

  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  const targetBefore = fs.readFileSync(path.join(target, 'accounts', 'uid-a.info'), 'utf8');
  writeMeta(target, { 'uid-a': { uid: 'uid-a', note: '新设备旧备注', sort: 7 } });
  const imported = await invokeTransfer('/api/accounts/import', { content: exported.obj.content, password: 'pw' }, target);
  assert.equal(imported.code, 200);
  assert.equal(imported.obj.mode, 'settings');
  assert.equal(imported.obj.count, 1);
  assert.equal(imported.obj.skipped, 1);
  assert.equal(imported.obj.pending, 1);
  assert.equal(imported.obj.settingsApplied, 3);
  assert.equal(readMeta(target).pendingAccountNotes['uid-b'].note, '源设备备注B');
  assert.deepEqual(JSON.parse(JSON.stringify(imported.obj.preferences)), { language: 'en', accountMask: true, accountNoteHover: false });
  const meta = readMeta(target);
  assert.equal(meta.accounts['uid-a'].note, '源设备备注A');
  assert.equal(meta.accounts['uid-a'].sort, 7);
  assert.equal(meta.accountOrderMode, 'expiry');
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'mask.json'), 'utf8')).opacity, 0.3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'background-blur.json'), 'utf8')).blur, 0.4);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'shared', 'token-refresh-settings.json'), 'utf8')).advanceDays, 3);
  assert.equal(fs.existsSync(path.join(target, 'accounts', 'uid-b.info')), false);
  assert.equal(fs.readFileSync(path.join(target, 'accounts', 'uid-a.info'), 'utf8'), targetBefore);

  const credSource = tempDataDir(t);
  writeAccount(credSource, 'uid-expired', { expiresAt: Date.now() - 1000 });
  writeAccount(credSource, 'uid-ok');
  writeMeta(credSource, {});
  const credExport = await invokeTransfer('/api/accounts/export', { password: 'pw' }, credSource);
  const credTarget = tempDataDir(t);
  const credImported = await invokeTransfer('/api/accounts/import', { content: credExport.obj.content, password: 'pw' }, credTarget);
  assert.equal(credImported.obj.count, 2);
  assert.equal(credImported.obj.stale, 1);
  assert.equal(credImported.obj.migration, true);
  assert.ok(fs.existsSync(path.join(credTarget, 'accounts', 'uid-expired.info')));
  assert.ok(fs.existsSync(path.join(credTarget, 'accounts', 'uid-ok.info')));
});

test('设置导入忽略空值与缺失的蒙版毛玻璃，避免把已有设置清零', async (t) => {
  const content = secureTransfer.createEncryptedExport('account-settings', {
    exportType: 'WorkDaddy-account-settings',
    version: 1,
    notes: [{ uid: 'uid-a', note: '备注A' }],
    settings: { backgroundMaskOpacity: null, backgroundBlur: '' },
  }, 'pw');
  const target = tempDataDir(t);
  writeAccount(target, 'uid-a');
  fs.writeFileSync(path.join(target, 'mask.json'), JSON.stringify({ opacity: 0.3 }));
  fs.writeFileSync(path.join(target, 'background-blur.json'), JSON.stringify({ blur: 0.4 }));
  const imported = await invokeTransfer('/api/accounts/import', { content, password: 'pw' }, target);
  assert.equal(imported.code, 200);
  assert.equal(imported.obj.settingsApplied, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'mask.json'), 'utf8')).opacity, 0.3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'background-blur.json'), 'utf8')).blur, 0.4);
});

test('刷新被服务端吊销时日志提示跨设备共用导出的可能', () => {
  const start = daemonSource.indexOf('function markAccountAuthRejected(');
  const end = daemonSource.indexOf('/* [account-token-state] end */', start);
  assert.ok(start > 0 && end > start, '找不到 markAccountAuthRejected');
  const logs = [];
  let notified = 0;
  const sandbox = {
    Date, String, Object,
    loadTokenRefreshState: () => ({ accounts: {} }),
    saveTokenRefreshState: () => {},
    accountBackupCredentialKey: () => 'cred-key',
    accountBackupFile: (uid) => 'C:/data/accounts/' + uid + '.info',
    redactDiagnosticText: (value) => String(value),
    log: (line) => logs.push(String(line)),
    notifyAccountsUpdated: () => { notified += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.mark = markAccountAuthRejected;', sandbox);
  sandbox.mark('uid-a', 'sig-1', '12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)');
  assert.equal(notified, 1);
  assert.ok(logs.some((line) => line.includes('可能另一台设备正在使用同一份导出备份') && line.includes('请在各设备分别官方登录')));
});

