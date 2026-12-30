'use strict';

// 登录凭据解析：来源域名、降级规则、密钥轮换、明文回退、恢复快照与关键接线。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const lib = require('../../lib.js');
const sync = require('../../automation-account-sync.js');

lib.setWdCompatLogSink(() => {});
const PROFILE = lib.ACTIVE_PROFILE;
const REGION = PROFILE.region === 'intl' ? { roots: ['workbuddy.ai', 'codebuddy.ai'], other: 'https://www.workbuddy.cn' } : { roots: ['workbuddy.cn', 'codebuddy.cn'], other: 'https://www.workbuddy.ai' };
const OWN_WWW = `https://www.${REGION.roots[0]}`;
const UNDECRYPTABLE_TOKEN = { $wbEncrypted: 1, envelope: 'not-a-real-envelope' };

function sourceOf(relative) {
  return fs.readFileSync(path.join(__dirname, '..', '..', relative), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}

const authJson = ({ uid = 'user-a', domain = '', token = UNDECRYPTABLE_TOKEN } = {}) => ({
  account: { uid, nickname: 'nick', lastLogin: true }, auth: domain ? { accessToken: token, domain } : { accessToken: token },
});

function tokenWithIssuer(iss) {
  return [Buffer.from('{"alg":"ES256"}').toString('base64url'), Buffer.from(JSON.stringify({ iss, preferred_username: '13800000000' })).toString('base64url'), 'sig'].join('.');
}

const record = (file, extra = {}) => ({ file, uid: 'user-a', accountId: 'user-a', lastLogin: true, ...extra });

test('来源域名校验：官方根域通过，跨区域与仿冒域拒绝', () => {
  for (const root of REGION.roots) {
    for (const origin of [`https://${root}`, `https://www.${root}`, `https://auth.${root}`]) {
      assert.equal(lib.isAllowedAuthOrigin(origin, PROFILE), true, origin);
    }
  }
  if (PROFILE.region !== 'intl') assert.equal(lib.isAllowedAuthOrigin('https://auth.copilot.tencent.com', PROFILE), true);
  for (const origin of [
    REGION.other, 'https://evil-workbuddy.cn', 'https://workbuddy.cn.evil.com', 'https://notcodebuddy.cn',
    'https://www.workbuddy.cn@evil.com', 'https://copilot.tencent.com.evil.com', 'http://127.0.0.1:8080', '', 'not a url',
  ]) {
    assert.equal(lib.isAllowedAuthOrigin(origin, PROFILE), false, origin);
  }
  assert.deepEqual([lib.isOtherRegionAuthOrigin(REGION.other, PROFILE), lib.isOtherRegionAuthOrigin(OWN_WWW, PROFILE)], [true, false]);
});

test('strict 解析：只有官方固定登录文件允许「账号已确认、凭据不可用」降级', () => {
  const parse = (file, json, canonical) => lib.authRecordFromJson(file, json, { strict: true, canonical });
  const degraded = parse('/auth/workbuddy-desktop.info', authJson(), true);
  assert.deepEqual([degraded.uid, degraded.credentialVerified, degraded.degradedReason, degraded.tokenUsable], ['user-a', false, 'token-undecryptable', false]);
  assert.equal(parse('/auth/workbuddy-desktop.2026.info', authJson(), false), null, '历史存档解不开时拒绝');
  assert.equal(parse('/auth/workbuddy-desktop.info', authJson({ domain: REGION.other }), true), null, '跨区域名固定文件也拒绝');
  assert.equal(parse('/auth/workbuddy-desktop.info', authJson({ token: tokenWithIssuer(REGION.other) }), true), null, '凭据 issuer 跨区拒绝');
  const unrecognized = parse('/auth/workbuddy-desktop.info', authJson({ domain: 'https://login.example.invalid' }), true);
  assert.deepEqual([unrecognized && unrecognized.degradedReason, parse('/auth/workbuddy-desktop.2026.info', authJson({ domain: 'https://login.example.invalid' }), false)], ['origin-unrecognized', null]);
  const verified = parse('/auth/workbuddy-desktop.info', authJson({ domain: OWN_WWW, token: 'header.payload.signature' }), true);
  assert.deepEqual([verified.credentialVerified, verified.degradedReason], [true, '']);
  const half = parse('/auth/workbuddy-desktop.info', authJson({ domain: OWN_WWW }), true);
  assert.deepEqual([half.credentialVerified, half.degradedReason], [false, 'token-undecryptable'], '域名明文但凭据在信封里必须降级');
  assert.equal(lib.authRecordFromJson(lib.AUTH_FILE, authJson(), { strict: true }).degradedReason, 'token-undecryptable');
  assert.equal(lib.authRecordFromJson(path.join(path.dirname(lib.AUTH_FILE), 'other.info'), authJson(), { strict: true }), null);
});

test('当前登录解析：固定文件优先且可降级，多份冲突拒绝猜测', () => {
  const canonical = path.join('/auth', 'workbuddy-desktop.info');
  const backup = record(path.join('/auth', 'workbuddy-desktop.2026-01-01.info'));
  const resolved = lib.resolveAuthRecords([backup, record(canonical, { degradedReason: 'token-undecryptable' })], canonical);
  assert.deepEqual([resolved.file, resolved.reason, resolved.degraded, resolved.ambiguous], [canonical, 'canonical-degraded', true, false]);
  const unique = lib.resolveAuthRecords([backup], canonical);
  assert.deepEqual([unique.file, unique.reason], [backup.file, 'unique']);
  const marked = lib.resolveAuthRecords([record('/a/x.info', { lastLogin: false }), record('/a/y.info')], canonical);
  assert.deepEqual([marked.file, marked.reason], ['/a/y.info', 'last-login']);
  const conflict = lib.resolveAuthRecords([record('/a/x.info'), record('/a/y.info')], canonical);
  assert.deepEqual([conflict.file, conflict.reason, conflict.ambiguous], [null, 'conflict', true], '两份 lastLogin 冲突不能猜');
  assert.deepEqual([lib.resolveAuthRecords([], canonical).file, lib.resolveAuthRecords([], canonical).reason], [null, 'no-records']);
});

test('账号列表与备份凭据可用性：解不开的信封不算有效凭据', (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'accounts');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'uid-a.info'), JSON.stringify(authJson({ uid: 'uid-a', domain: OWN_WWW, token: 'header.payload.signature' })));
  fs.writeFileSync(path.join(dir, 'uid-b.info'), JSON.stringify(authJson({ uid: 'uid-b', domain: OWN_WWW })));
  const list = lib.listAccounts(root);
  const a = list.find((item) => item.uid === 'uid-a');
  const b = list.find((item) => item.uid === 'uid-b');
  assert.deepEqual([a.authValid, a.credentialVerified, a.tokenUsable], [true, true, true]);
  assert.deepEqual([b.authValid, b.credentialVerified, b.tokenUsable], [true, false, false], '来源可确认但本地凭据不可读');
  const usable = path.join(root, 'usable.info');
  const encrypted = path.join(root, 'encrypted.info');
  fs.writeFileSync(usable, JSON.stringify({ account: { uid: 'user-a' }, auth: { accessToken: 'header.payload.signature' } }));
  fs.writeFileSync(encrypted, JSON.stringify(authJson()));
  assert.deepEqual([
    lib.authBackupHasUsableCredential(usable), lib.authBackupHasUsableCredential(encrypted), lib.authBackupHasUsableCredential(path.join(root, 'missing.info')),
  ], [true, false, false], '解不开的信封不能算可用凭据');
});

test('信封解密与密钥轮换：解不开保留原值，冷却期不重复取钥', () => {
  const key = crypto.randomBytes(32);
  const json = { auth: { accessToken: lib.wdCompatSealField('plain-token', key, { suite: 1, keyId: 'kid-1' }) } };
  lib.wdCompatDecryptAuthJson(json, { keyProvider: () => key });
  assert.equal(json.auth.accessToken, 'plain-token');
  const stuck = { auth: { accessToken: lib.wdCompatSealField('secret', crypto.randomBytes(32), { suite: 1, keyId: 'kid-2' }) } };
  const original = stuck.auth.accessToken.envelope;
  lib.wdCompatDecryptAuthJson(stuck, { keyProvider: () => key });
  assert.deepEqual([lib.isWbEncryptedEnvelope(stuck.auth.accessToken), stuck.auth.accessToken.envelope], [true, original], '解不开的字段保持原样');
  const now = 1_700_000_000_000;
  assert.deepEqual([
    lib.wdCompatShouldRefreshKey({ key: null }, now),
    lib.wdCompatShouldRefreshKey({ key: Buffer.alloc(32) }, now),
    lib.wdCompatShouldRefreshKey({ key: Buffer.alloc(32), keyMismatchAt: now - 60_000 }, now),
    lib.wdCompatShouldRefreshKey({ key: Buffer.alloc(32), keyMismatchAt: now - 6 * 60_000 }, now),
  ], [false, true, false, true]);
});

test('取钥失败时从明文备份恢复同 uid 凭据，过期或不同账号不采用', (t) => {
  const root = tempDir(t);
  const [current, backup, expired, other] = ['current', 'backup', 'expired', 'other'].map((name) => path.join(root, name + '.info'));
  const token = tokenWithIssuer(OWN_WWW);
  fs.writeFileSync(current, JSON.stringify(authJson()));
  fs.writeFileSync(backup, JSON.stringify({ account: { uid: 'user-a' }, auth: { accessToken: token, domain: OWN_WWW, expiresAt: Date.now() + 3600_000 } }));
  fs.writeFileSync(expired, JSON.stringify({ account: { uid: 'user-a' }, auth: { accessToken: token, domain: OWN_WWW, expiresAt: Date.now() - 1000 } }));
  fs.writeFileSync(other, JSON.stringify({ account: { uid: 'user-b' }, auth: { accessToken: token, domain: OWN_WWW } }));
  const found = lib.wdCompatPlaintextCredentialFallback('user-a', { file: current, files: [current, backup, expired, other] });
  assert.deepEqual([found.token, found.file], [token, backup]);
  assert.equal(lib.wdCompatPlaintextCredentialFallback('user-c', { files: [current, backup, other] }), null);
  assert.equal(lib.wdCompatPlaintextCredentialFallback('user-a', { files: [current, expired] }), null, '过期 token 不能降级');
});

test('账号范围任务：上下文未知展示全部，调度按范围临时切号', (t) => {
  const root = tempDir(t);
  const task = (id, extra = {}) => ({ id, schedule: { type: 'interval', everyMinutes: 30 }, trigger: { types: ['manual'] }, steps: [], ...extra });
  const tasks = [
    task('task-global'),
    task('task-a', { 'x-workdaddy-account-uids': ['user-a'] }),
    task('task-b', { 'x-workdaddy-account-uids': ['user-b'] }),
  ];
  fs.writeFileSync(path.join(root, 'automations.json'), JSON.stringify(tasks));
  const known = sync.readAccountAutomationsForDisplay(root, 'user-a');
  assert.deepEqual([known.tasks.map((item) => item.id), known.accountContextUnknown], [['task-global', 'task-a'], false]);
  const unknown = sync.readAccountAutomationsForDisplay(root, '');
  assert.deepEqual([unknown.tasks.map((item) => item.id), unknown.accountContextUnknown, unknown.scoped], [['task-global', 'task-a', 'task-b'], true, 2], '面板不能藏任务');
  const accounts = [{ uid: 'user-a', authValid: true, isPrimary: true }, { uid: 'user-b', authValid: true }];
  const planA = sync.selectScheduledTaskAccount(tasks[1], '', accounts);
  assert.deepEqual([planA.uid, planA.reason], ['user-a', 'account-context-unknown']);
  assert.deepEqual([
    sync.selectScheduledTaskAccount(tasks[2], '', accounts).uid,
    sync.selectScheduledTaskAccount(tasks[0], '', accounts).uid,
    sync.selectScheduledTaskAccount(tasks[1], 'user-a', accounts).switched,
    sync.selectScheduledTaskAccount(tasks[1], '', []).uid,
    sync.selectScheduledTaskAccount(tasks[1], '', [{ uid: 'user-a', authValid: false }]).uid,
  ], ['user-b', '', false, '', ''], '无备份或备份无效时必须阻断');
});

test('恢复登录快照：有原始字节写回，原本没有登录文件时删除', (t) => {
  const file = path.join(tempDir(t), 'auth.info');
  fs.writeFileSync(file, 'temporary-account');
  lib.restoreAuthSnapshot({ file, bytes: Buffer.from('original-account') });
  assert.equal(fs.readFileSync(file, 'utf8'), 'original-account');
  lib.restoreAuthSnapshot({ file, bytes: null });
  assert.equal(fs.existsSync(file), false, '原本未登录时不能把临时账号留在登录位');
});

test('原本未登录时恢复仍按 uid 清理临时切号生成的登录文件', (t) => {
  const root = tempDir(t);
  const authFile = path.join(root, 'auth', 'workbuddy-desktop.info');
  const script = `
const fs = require('node:fs'); const path = require('node:path');
const lib = require(${JSON.stringify(path.join(__dirname, '..', '..', 'lib.js'))});
const authFile = process.env.WBSWITCH_AUTH_FILE; const dir = path.dirname(authFile);
fs.mkdirSync(dir, { recursive: true });
const tempFile = path.join(dir, 'workbuddy-desktop.tmp-login.info');
fs.writeFileSync(tempFile, JSON.stringify({ account: { uid: 'uid-temp' }, auth: { accessToken: 'header.payload.signature' } }));
const result = lib.restoreAuthSnapshot({ file: '', bytes: null, files: [] }, { removeUids: ['uid-temp'] });
process.stdout.write(JSON.stringify({ restored: result.restored, tempExists: fs.existsSync(tempFile), authExists: fs.existsSync(authFile) }));`;
  const run = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, WBSWITCH_AUTH_FILE: authFile, WBSWITCH_DATA_DIR: path.join(root, 'data') }, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.deepEqual(JSON.parse(run.stdout), { restored: true, tempExists: false, authExists: false });
});

test('关键接线与提示文案契约', () => {
  const libSource = sourceOf('lib.js');
  const compatSource = sourceOf('wd-compat-core.js');
  const daemon = sourceOf('daemon.js');
  const inject = sourceOf('inject.js');
  const matches = [
    [libSource, /function resolveAuthFileNow\(\)/],
    [libSource, /for \(const dir of authSearchDirs\(\)\)/],
    [compatSource, /function wdCompatVersionedAppCandidates\(/],
    [compatSource, /versionsDir = pathApi\.join\(base, 'versions'\)/],
    [libSource, /WD_COMPAT\.keyFailAt > 0 \|\| WD_COMPAT\.keyMismatchAt > 0/],
    [daemon, /degradedReason: c\.degradedReason \|\| ''/],
    [daemon, /accountContextGuardError\(/],
    [daemon, /属于登录文件冲突/],
    [inject, /automationAccountContextNotice/],
    [inject, /automationState\.accountContext = accountContext/],
    [inject, /'凭据不可读': 'Credentials unreadable'/],
  ];
  for (const [source, pattern] of matches) assert.match(source, pattern, String(pattern));
  assert.doesNotMatch(inject, /账号上下文未知：任务数据完好/, '旧的长句提示必须删掉');
});
