'use strict';

// 同步设置配置读写：默认值与迁移、档位与目标账号解析、逐条连接规则、断联与开池。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const lib = require('../../lib.js');
const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function temporaryDataDir(t, autoCopy) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-sync-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  if (autoCopy !== undefined) fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy }, null, 2));
  return root;
}
const readRaw = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).autoCopy;
const writeRaw = (dir, autoCopy) => fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ accounts: {}, autoCopy }, null, 2));
const metaMtime = (dir) => fs.statSync(path.join(dir, 'meta.json')).mtimeMs;
const touchPast = (dir) => { const past = new Date(Date.now() - 60000); fs.utimesSync(path.join(dir, 'meta.json'), past, past); };
const legacyVersionTwo = (overrides) => Object.assign({
  version: 2, allSessions: false,
  sessions: { 'lineage-a': { enabled: true, createdAt: 1, members: [{ uid: 'uid-a', id: 'sess-a' }] }, 'lineage-b': { enabled: false, createdAt: 2, members: [{ uid: 'uid-a', id: 'sess-b' }] } },
  sessionIndex: { 'uid-a': { 'sess-a': 'lineage-a', 'sess-b': 'lineage-b' } }, workspaces: {}, copies: {},
}, overrides || {});
const legacyWithoutRules = (overrides) => legacyVersionTwo(Object.assign({ sessions: {}, sessionIndex: {}, workspaces: {} }, overrides || {}));
function deferred() {
  const out = {};
  out.promise = new Promise((resolve, reject) => Object.assign(out, { resolve, reject }));
  return out;
}

test('全新目录默认 off 且目标账号不限', (t) => {
  const config = lib.readAutoCopyConfig(temporaryDataDir(t));
  assert.deepEqual([config.mode, config.modeChosen, config.allSessions, config.targets.default, config.targets.workspaces, config.targets.sessions], ['off', false, false, null, {}, {}]);
});

test('旧 meta 补齐字段只回写一次，已有规则不丢', (t) => {
  const dir = temporaryDataDir(t, legacyWithoutRules());
  assert.deepEqual([lib.readAutoCopyConfig(dir).modeChosen, readRaw(dir).modeChosen], [false, false]);
  touchPast(dir);
  const before = metaMtime(dir);
  lib.readAutoCopyConfig(dir);
  assert.equal(metaMtime(dir), before, '补齐后不再回写');
  const withRules = temporaryDataDir(t, legacyVersionTwo());
  assert.equal(lib.readAutoCopyConfig(withRules).modeChosen, true, '已有规则视为做过首次选择');
  assert.equal(readRaw(withRules).sessions['lineage-a'].enabled, true);
  const allDir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  assert.equal(lib.readAutoCopyConfig(allDir).modeChosen, true, '全量档老用户视为选过');
  lib.setAutoCopySettings(dir, { mode: 'session' });
  assert.equal(lib.readAutoCopyConfig(dir).modeChosen, true);
  lib.setAutoCopySettings(dir, { modeChosen: false });
  assert.equal(readRaw(dir).modeChosen, false);
});

test('v1 重建清掉失效会话名单，档位写入校验并一次落盘', (t) => {
  const v1Dir = temporaryDataDir(t, {
    version: 1, mode: 'session',
    targets: { default: ['uid-a'], workspaces: { 'D:/work/proj': ['uid-b'] }, sessions: { 'old-lineage': ['uid-c'] } },
    sessions: { 'uid-a': { 'sess-a': { enabled: true } } }, workspaces: {}, copies: {},
  });
  const rebuilt = lib.readAutoCopyConfig(v1Dir);
  assert.deepEqual([rebuilt.mode, rebuilt.targets.default, rebuilt.targets.workspaces['D:/work/proj'], rebuilt.targets.sessions], ['session', ['uid-a'], ['uid-b'], {}]);
  assert.equal(readRaw(v1Dir).version, 2);
  const dir = temporaryDataDir(t, legacyVersionTwo());
  assert.throws(() => lib.setAutoCopySettings(dir, { mode: 'pool' }), /无效的同步模式/); assert.throws(() => lib.setAutoCopyMode(dir, 'bogus'), /无效的同步模式/);
  assert.deepEqual(lib.setAutoCopySettings(dir, { mode: 'session', allSessions: true }), { mode: 'session', allSessions: true, modeChosen: true });
  touchPast(dir);
  const before = metaMtime(dir);
  lib.setAutoCopySettings(dir, { mode: 'session', allSessions: true });
  assert.equal(metaMtime(dir), before, '值未变不写盘');
  lib.setAutoCopySettings(dir, { mode: 'off' });
  assert.deepEqual([readRaw(dir).mode, readRaw(dir).allSessions, metaMtime(dir) > before], ['off', true, true]);
  assert.deepEqual([lib.readAutoCopyConfig(dir).mode, lib.readAutoCopyConfig(dir).allSessions], ['off', true], '只给一半字段另一半保持原值');
  const extraTargets = { default: null, workspaces: {}, sessions: {} };
  assert.deepEqual([
    lib.readAutoCopyConfig(temporaryDataDir(t, legacyVersionTwo({ mode: 'session', modeChosen: true, targets: extraTargets }))).allSessions,
    lib.readAutoCopyConfig(temporaryDataDir(t, legacyVersionTwo({ mode: 'off', modeChosen: true, targets: extraTargets }))).allSessions,
  ], [true, false], '同步会话档读配置按全量生效，关闭档不继承');
  const badDir = temporaryDataDir(t, legacyVersionTwo({ mode: 'bogus', targets: extraTargets }));
  assert.deepEqual([lib.readAutoCopyConfig(badDir).mode, readRaw(badDir).mode], ['off', 'off']);
});

test('目标账号解析：会话 > 工作区 > default，空名单与全部账号哨兵不回落', (t) => {
  const dir = temporaryDataDir(t, legacyVersionTwo());
  let config = lib.readAutoCopyConfig(dir);
  assert.equal(lib.autoCopyTargetAllows(config, 'uid-x', { workspace: 'D:/x' }), true, 'default null 允许任何目标账号');
  lib.setAutoCopyTargets(dir, { scope: 'default', uids: [] });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.default, lib.autoCopyTargetAllows(config, 'uid-x', {})], [[], false]);
  lib.setAutoCopyTargets(dir, { scope: 'default', uids: ['uid-a'] }); lib.setAutoCopyTargets(dir, { scope: 'workspace', key: 'D:\\work\\proj', uids: ['uid-b'] });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.workspaces['D:/work/proj'], lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'D:/work/proj/' }),
    lib.autoCopyTargetAllows(config, 'uid-a', { workspace: 'D:/work/proj' }), lib.autoCopyTargetAllows(config, 'uid-a', { workspace: 'D:/other' }),
    lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'D:/other' })], [['uid-b'], true, false, true, false]);
  lib.setAutoCopyTargets(dir, { scope: 'session', key: 'lineage-a', uids: ['uid-c'] });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.sessions['lineage-a'], lib.autoCopyTargetAllows(config, 'uid-c', { lineageId: 'lineage-a', workspace: 'D:/work/proj' }),
    lib.autoCopyTargetAllows(config, 'uid-b', { lineageId: 'lineage-a', workspace: 'D:/work/proj' }), lib.autoCopyTargetAllows(config, 'uid-b', { lineageId: 'lineage-b', workspace: 'D:/work/proj' })],
  [['uid-c'], true, false, true]);
  assert.throws(() => lib.setAutoCopyTargets(dir, { scope: 'session', key: 'lineage-missing', uids: ['uid-a'] }), /会话同步规则不存在/);
  assert.throws(() => lib.setAutoCopyTargets(dir, { scope: 'other', uids: ['uid-a'] }), /无效的目标账号范围/);
  lib.setAutoCopyTargets(dir, { scope: 'workspace', key: 'D:/work/empty', uids: [] });
  assert.equal(lib.autoCopyTargetAllows(lib.readAutoCopyConfig(dir), 'uid-a', { workspace: 'D:/work/empty' }), false, '工作区空名单不回落 default');
  lib.setAutoCopyTargets(dir, { scope: 'session', key: 'lineage-a', uids: null });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.sessions['lineage-a'], lib.autoCopyTargetAllows(config, 'uid-z', { lineageId: 'lineage-a', workspace: 'D:/work/proj' })], [null, true], '会话 null 哨兵压过工作区');
  lib.setAutoCopyTargets(dir, { scope: 'workspace', key: 'D:/work/proj', uids: null });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.workspaces['D:/work/proj'], lib.autoCopyTargetAllows(config, 'uid-z', { workspace: 'D:/work/proj' }), lib.autoCopyTargetAllows(config, 'uid-b', { workspace: 'D:/other' })], [null, true, false], '工作区 null 压过 default');
  lib.setAutoCopyTargets(dir, { scope: 'workspace', key: 'D:/work/proj', clear: true }); lib.setAutoCopyTargets(dir, { scope: 'session', key: 'lineage-a', clear: true });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.workspaces['D:/work/proj'], config.targets.sessions['lineage-a'], lib.resolveAutoCopyTargets(config, { lineageId: 'lineage-a', workspace: 'D:/work/proj' })], [undefined, undefined, ['uid-a']], 'clear 回退继承');
  assert.deepEqual([lib.getAutoCopySession(dir, 'uid-a', 'sess-a').lineageId, lib.getAutoCopySession(dir, 'uid-a', 'sess-missing').lineageId], ['lineage-a', null]);
  lib.setAutoCopyTargets(dir, { scope: 'default', uids: null });
  config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets.default, lib.resolveAutoCopyTargets(config, {})], [null, null]);
});

test('逐条规则：enabled 哨兵不等于用户关闭，关闭与重开对称', (t) => {
  const dir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  let rules = lib.getAutoCopyRules(dir, 'uid-a');
  assert.deepEqual([rules.disabledSessionIds, lib.isAutoCopySessionSelected(rules, { id: 'sess-b', cwd: 'D:/x' })], [[], true], 'enabled:false 哨兵在全量档仍同步');
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: false });
  assert.deepEqual([readRaw(dir).sessions['lineage-a'].userDisabled, readRaw(dir).sessions['lineage-a'].enabled], [true, true], '用户关闭只写 userDisabled');
  rules = lib.getAutoCopyRules(dir, 'uid-a');
  assert.deepEqual([rules.disabledSessionIds, lib.isAutoCopySessionSelected(rules, { id: 'sess-a', cwd: 'D:/x' })], [['sess-a'], false]);
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'session', key: 'sess-new', enabled: false });
  const config = lib.readAutoCopyConfig(dir), newLineage = config.sessionIndex['uid-a']['sess-new'];
  assert.ok(newLineage && config.sessions[newLineage], '全量档关闭新会话也要建档');
  assert.deepEqual([config.sessions[newLineage].userDisabled, config.sessions[newLineage].enabled], [true, false]);
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  rules = lib.getAutoCopyRules(dir, 'uid-a');
  assert.deepEqual([rules.disabledSessionIds, lib.isAutoCopySessionSelected(rules, { id: 'sess-a', cwd: 'D:/x' })], [['sess-new'], true]);
});

test('索引悬空时重新建档，规则对象带回 mode/targets 且修改不落盘', (t) => {
  const dir = temporaryDataDir(t, {
    version: 2, mode: 'session', allSessions: false, targets: { default: null, workspaces: {}, sessions: {} },
    sessions: {}, sessionIndex: { 'uid-a': { 'sess-a': 'lineage-gone' } }, workspaces: {}, copies: {},
  });
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  const config = lib.readAutoCopyConfig(dir), lineageId = config.sessionIndex['uid-a']['sess-a'];
  assert.notEqual(lineageId, 'lineage-gone');
  assert.deepEqual(config.sessions[lineageId].members, [{ uid: 'uid-a', id: 'sess-a' }]);
  assert.equal(lib.isAutoCopySessionSelected(lib.getAutoCopyRules(dir, 'uid-a'), { id: 'sess-a', cwd: 'D:/x' }), true);
  lib.setAutoCopyTargets(dir, { scope: 'default', uids: ['uid-a'] });
  const rules = lib.getAutoCopyRules(dir, 'uid-a');
  assert.deepEqual([rules.mode, rules.targets.default], ['session', ['uid-a']]);
  rules.targets.default.push('uid-mutated');
  assert.deepEqual(lib.readAutoCopyConfig(dir).targets.default, ['uid-a']);
});

test('关闭档带断联清空连接并保留 lineage 身份，重复关闭不写盘', (t) => {
  const dir = temporaryDataDir(t, legacyVersionTwo());
  lib.setAutoCopySettings(dir, { mode: 'off', allSessions: false });
  lib.setAutoCopyTargets(dir, { scope: 'default', uids: ['uid-a'] });
  lib.setAutoCopyTargets(dir, { scope: 'workspace', key: 'D:/work/proj', uids: ['uid-b'] });
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'workspace', key: 'D:/work/proj', enabled: true });
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'session', key: 'sess-b', enabled: true });
  const before = lib.getAutoCopyRules(dir, 'uid-a');
  assert.deepEqual([before.sessionIds.length, before.workspaces], [2, ['D:/work/proj']]);
  lib.setAutoCopySettings(dir, { mode: 'off', allSessions: false });
  assert.deepEqual([readRaw(dir).targets.default, readRaw(dir).sessions['lineage-a'].enabled], [['uid-a'], true], '不带 disconnectAll 只改档位保留旧名单');
  lib.setAutoCopySettings(dir, { mode: 'off', allSessions: false, disconnectAll: true });
  const raw = readRaw(dir);
  assert.deepEqual([raw.mode, raw.allSessions, raw.targets, raw.workspaces], ['off', false, { default: null, workspaces: {}, sessions: {} }, {}]);
  for (const lineage of Object.values(raw.sessions)) assert.deepEqual([lineage.enabled, lineage.userDisabled, lineage.members.length > 0], [false, undefined, true]);
  assert.deepEqual([lib.getAutoCopyRules(dir, 'uid-a').sessionIds, lib.getAutoCopyRules(dir, 'uid-a').workspaces], [[], []]);
  touchPast(dir);
  const beforeMtime = metaMtime(dir);
  lib.setAutoCopySettings(dir, { mode: 'off', allSessions: false, disconnectAll: true });
  assert.equal(metaMtime(dir), beforeMtime, '没有可断的连接不写盘');
  lib.setAutoCopyRule(dir, { uid: 'uid-a', kind: 'session', key: 'sess-a', enabled: true });
  lib.setAutoCopySettings(dir, { mode: 'off', allSessions: false, disconnectAll: true });
  assert.deepEqual([metaMtime(dir) > beforeMtime, lib.getAutoCopyRules(dir, 'uid-a').sessionIds], [true, []]);
});

test('开池把逐条连接清成全部账号，lineage 保持已连接且身份不丢', (t) => {
  const dir = temporaryDataDir(t, legacyVersionTwo({
    mode: 'session', allSessions: true, targets: { default: ['uid-a'], workspaces: { 'D:/proj': ['uid-b'] }, sessions: { 'lineage-a': ['uid-c'] } },
  }));
  const raw = readRaw(dir); raw.sessions['lineage-b'].userDisabled = true; writeRaw(dir, raw);
  const before = lib.readAutoCopyConfig(dir);
  lib.writeSharedSessionPool(dir, { enabled: true }, { autoCopy: { mode: 'off', allSessions: false }, resetConnections: true });
  const config = lib.readAutoCopyConfig(dir);
  assert.deepEqual([config.targets, config.mode, config.allSessions], [{ default: null, workspaces: {}, sessions: {} }, 'off', false]);
  for (const lineage of Object.values(config.sessions)) assert.deepEqual([lineage.enabled, lineage.userDisabled], [true, undefined]);
  assert.deepEqual([config.sessions['lineage-a'].members, config.sessionIndex['uid-a']['sess-a']], [before.sessions['lineage-a'].members, 'lineage-a']);
});

test('删除 lineage 或账号时清掉 targets.sessions 与连接', (t) => {
  const dir = temporaryDataDir(t, legacyVersionTwo({ allSessions: true }));
  lib.setAutoCopyTargets(dir, { scope: 'session', key: 'lineage-a', uids: ['uid-b'] });
  lib.setAutoCopyTargets(dir, { scope: 'session', key: 'lineage-b', uids: ['uid-c'] });
  assert.equal(lib.removeAutoCopySession(dir, 'uid-a', 'sess-a'), true);
  let raw = readRaw(dir);
  assert.deepEqual([raw.sessions['lineage-a'], raw.targets.sessions], [undefined, { 'lineage-b': ['uid-c'] }]);
  lib.removeAutoCopyAccount(dir, 'uid-a');
  raw = readRaw(dir);
  assert.deepEqual([raw.sessions, raw.targets.sessions], [{}, {}]);
});

test('hasRunnableAutoCopy：全量档恒可运行，逐条档全关后不再起任务', () => {
  const start = daemonSource.indexOf('function hasRunnableAutoCopy(rules) {'), end = daemonSource.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start);
  const sandbox = {}; vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end + 2) + '\nthis.__fn = hasRunnableAutoCopy;', sandbox);
  assert.deepEqual([
    sandbox.__fn({ allSessions: true, sessionIds: ['sess-a'], disabledSessionIds: ['sess-a'], workspaces: [] }),
    sandbox.__fn({ allSessions: false, sessionIds: ['sess-a', 'sess-b'], disabledSessionIds: ['sess-a', 'sess-b'], workspaces: [] }),
    sandbox.__fn({ allSessions: false, sessionIds: ['sess-a', 'sess-b'], disabledSessionIds: ['sess-b'], workspaces: [] }),
    sandbox.__fn({ allSessions: false, sessionIds: [], disabledSessionIds: [], workspaces: ['D:/work'] }),
    sandbox.__fn({}),
  ], [true, false, true, true, false]);
});

test('同步设置读取有序号守卫，busy 时强制刷新排队补发', async () => {
  const pending = [];
  const sandbox = {
    Promise, Date, JSON, Error, String, Math, pending, sessionsPane: {}, errors: [],
    sessionsState: { syncSettings: { ok: true, mode: 'old' }, syncSettingsAt: 0, syncSettingsBusy: false, syncSettingsSerial: 0, syncSettingsPending: null },
    renderSyncSettings() {}, connGraphMaybeRefresh() {}, setSyncSettingsErrorVisible(visible) { sandbox.errors.push(visible); },
    api() { const d = deferred(); pending.push(d); return d.promise; },
  };
  const start = injectSource.indexOf('function flushSyncSettingsPending() {');
  const end = injectSource.indexOf('\n    function syncSettingsAccounts(', start);
  assert.ok(start > 0 && end > start);
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.load = loadSyncSettings;', sandbox);
  const first = sandbox.load(true);
  assert.deepEqual([pending.length, sandbox.sessionsState.syncSettingsBusy], [1, true]);
  const queued = sandbox.load(true);
  assert.equal(pending.length, 1, 'busy 时强制刷新只排队');
  assert.equal((await sandbox.load(false)).mode, 'old', 'busy 时非强制读直接返回缓存');
  sandbox.sessionsState.syncSettingsSerial += 1; pending[0].resolve({ ok: true, mode: 'stale' });
  await first;
  assert.deepEqual([sandbox.sessionsState.syncSettings.mode, pending.length], ['old', 2], '旧响应不覆盖缓存并补发挂起刷新');
  pending[1].resolve({ ok: true, mode: 'fresh' }); assert.equal((await queued).mode, 'fresh');
  assert.deepEqual([sandbox.sessionsState.syncSettings.mode, sandbox.sessionsState.syncSettingsBusy, sandbox.sessionsState.syncSettingsPending, sandbox.errors.includes(false)], ['fresh', false, null, true]);
});

test('后端写档位：同步会话档带全量、关闭档带断联，开池时先拦截', () => {
  const start = daemonSource.indexOf("if (payload.mode !== undefined) {");
  assert.ok(start > 0);
  const body = daemonSource.slice(start, start + 1800);
  assert.match(body, /setAutoCopySettings\(DATA_DIR, \{\s*mode: payload\.mode,\s*allSessions: payload\.mode === 'session',\s*disconnectAll: payload\.mode === 'off',?\s*\}\)/);
  assert.ok(body.indexOf('if (sharedSessionPoolEnabled())') > 0 && body.indexOf('if (sharedSessionPoolEnabled())') < body.indexOf('setAutoCopySettings(DATA_DIR, {'), '池开着时先拦截再写盘');
  const listStart = daemonSource.indexOf('const allSessions = dedupeAutoCopySessionRows('), list = daemonSource.slice(listStart, daemonSource.indexOf('const sessions = rangeMs', listStart));
  assert.match(list, /autoCopySession: isAutoCopySessionSelected\(/);
  assert.match(list, /disabledSessionIds: rules\.disabledSessionIds/);
  assert.ok(!list.includes('rules.sessions.has('), '列表行不得再用 sessionIds 集合判定');
  const payloadStart = daemonSource.indexOf('const syncSettingsPayload = () => {');
  const payload = daemonSource.slice(payloadStart, daemonSource.indexOf("if (req.method === 'GET') return json(res, 200, syncSettingsPayload());", payloadStart));
  assert.match(payload, /^\s*disabledSessionIds,$/m);
});
