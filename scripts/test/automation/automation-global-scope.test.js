'use strict';

// 自动化任务全局范围（x-workdaddy-account-uids: []）：同步/切号/保存都不把它绑定到某个账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const automation = require('../../automation.js');
const sync = require('../../automation-account-sync.js');

const { readAutomations, writeAutomations, validateTask, isSupportedTaskSchema } = automation;
const {
  ACCOUNT_SCOPE_KEY, taskAccountUids, taskAccountScopeKind, isExplicitGlobalTask, normalizeAccountScopeInput,
  applyTaskAccountScopeForSave, scopeTaskToAccount, taskVisibleToAccount, readAccountAutomations,
  readAccountAutomationsForDisplay, countScopedTasks, syncAutomationsToAccount, moveAutomationsToAccount, selectScheduledTaskAccount,
} = sync;

const daemonSource = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const hasScope = (task) => Object.prototype.hasOwnProperty.call(task, ACCOUNT_SCOPE_KEY);

function temporaryDataDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-global-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const makeTask = (id, extra = {}) => ({
  schemaVersion: 3, id, name: '任务 ' + id, enabled: true, trigger: { type: 'manual' }, schedule: { type: 'manual' }, steps: [], ...extra,
});
const scheduledTask = (id, extra = {}) => makeTask(id, { schedule: { type: 'daily', time: '09:00' }, ...extra });

test('显式 [] 是全局范围：同步与切号不绑定，历史缺失范围仍按原语义绑定', (t) => {
  const dataDir = temporaryDataDir(t);
  writeAutomations(dataDir, [scheduledTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }), scheduledTask('task_legacy'), scheduledTask('task_a', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] })]);
  assert.deepEqual([
    taskAccountScopeKind({ [ACCOUNT_SCOPE_KEY]: [] }), isExplicitGlobalTask({ [ACCOUNT_SCOPE_KEY]: [] }),
    taskAccountScopeKind({}), isExplicitGlobalTask({}), taskAccountUids({ [ACCOUNT_SCOPE_KEY]: [] }),
  ], ['global', true, 'legacy', false, []]);
  assert.deepEqual([
    scopeTaskToAccount({ id: 'g', [ACCOUNT_SCOPE_KEY]: [] }, 'uid-a')[ACCOUNT_SCOPE_KEY],
    scopeTaskToAccount({ id: 'legacy' }, 'uid-a')[ACCOUNT_SCOPE_KEY],
  ], [[], ['uid-a']]);

  assert.equal(syncAutomationsToAccount(dataDir, 'uid-a', 'uid-b').copied, 2, '只同步历史全局任务和指定账号任务');
  let byId = new Map(readAutomations(dataDir).map((task) => [task.id, task]));
  assert.deepEqual([
    byId.get('task_global')[ACCOUNT_SCOPE_KEY], byId.get('task_legacy')[ACCOUNT_SCOPE_KEY], byId.get('task_a')[ACCOUNT_SCOPE_KEY],
  ], [[], ['uid-a', 'uid-b'], ['uid-a', 'uid-b']], '显式全局保持 []，历史任务沿用旧绑定');
  assert.equal(syncAutomationsToAccount(dataDir, 'uid-a', 'uid-b').copied, 0, '重复同步幂等');

  assert.equal(moveAutomationsToAccount(dataDir, 'uid-c').moved, 2);
  byId = new Map(readAutomations(dataDir).map((task) => [task.id, task]));
  assert.deepEqual([
    byId.get('task_global')[ACCOUNT_SCOPE_KEY], byId.get('task_legacy')[ACCOUNT_SCOPE_KEY], byId.get('task_a')[ACCOUNT_SCOPE_KEY],
  ], [[], ['uid-c'], ['uid-c']], '切号保持全局');
  assert.equal(readAccountAutomations(dataDir, 'uid-c').length, 3);
  const unknownDisplay = readAccountAutomationsForDisplay(dataDir, '');
  assert.deepEqual([unknownDisplay.accountContextUnknown, unknownDisplay.tasks.length, unknownDisplay.scoped, countScopedTasks(readAutomations(dataDir))], [true, 3, 2, 2], '全局任务不计入带范围任务');
  const plan = selectScheduledTaskAccount(byId.get('task_global'), '', []);
  assert.deepEqual([plan.uid, plan.scoped, plan.switched], ['', false, false]);
});

test('范围规范化区分未传、显式 [] 与非空数组，并拒绝非法值', () => {
  assert.deepEqual([normalizeAccountScopeInput(undefined), normalizeAccountScopeInput([]), normalizeAccountScopeInput([' uid-a ', 'uid-b', 'uid-a'])], [
    { provided: false, uids: [] }, { provided: true, uids: [] }, { provided: true, uids: ['uid-a', 'uid-b'] },
  ]);
  for (const bad of [null, 'uid-a', 123, {}]) assert.throws(() => normalizeAccountScopeInput(bad), /适用账号必须是账号 UID 数组/);
  for (const bad of [[1], [null], ['bad uid'], ['a/b'], ['']]) assert.throws(() => normalizeAccountScopeInput(bad), /适用账号 UID 格式无效/);
  assert.throws(() => normalizeAccountScopeInput(new Array(201).fill('uid-a')), /适用账号数量不能超过 200 个/);
});

test('保存范围决策：新建默认当前账号，显式 [] 全局，更新未传保留原范围', () => {
  const save = (existing, uid, input) => applyTaskAccountScopeForSave(makeTask('t'), existing, uid, input);
  assert.deepEqual(save(null, 'uid-a', { provided: false, uids: [] })[ACCOUNT_SCOPE_KEY], ['uid-a']);
  assert.equal(hasScope(save(null, '', { provided: false, uids: [] })), false, '账号未知不能误绑');
  assert.deepEqual(save(null, 'uid-a', { provided: true, uids: [] })[ACCOUNT_SCOPE_KEY], []);
  const scoped = makeTask('old', { [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] });
  assert.deepEqual(save(scoped, 'uid-a', { provided: false, uids: [] })[ACCOUNT_SCOPE_KEY], ['uid-a', 'uid-b'], '更新未传保留原范围');
  assert.deepEqual(save(scoped, 'uid-a', { provided: true, uids: [] })[ACCOUNT_SCOPE_KEY], []);
  assert.deepEqual(save(makeTask('old', { [ACCOUNT_SCOPE_KEY]: [] }), 'uid-a', { provided: true, uids: ['uid-a'] })[ACCOUNT_SCOPE_KEY], ['uid-a']);
  assert.equal(hasScope(save(makeTask('old'), 'uid-a', { provided: false, uids: [] })), false, '历史任务不误绑');
  assert.deepEqual([validateTask(makeTask('v', { [ACCOUNT_SCOPE_KEY]: [] }))[ACCOUNT_SCOPE_KEY], validateTask(makeTask('v', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }))[ACCOUNT_SCOPE_KEY]], [[], ['uid-a']]);
});

function createRouteSandbox(t, currentUid) {
  const dataDir = temporaryDataDir(t);
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/automations') {");
  const end = daemonSource.indexOf("\n  }\n\n  if (req.method === 'POST' && p === '/api/automations/hy3-upgrade') {", start);
  const guard = daemonSource.match(/function accountContextGuardError\(task\) \{[\s\S]*?\n\}/);
  assert.ok(start > 0 && end > start && guard, 'POST /api/automations 路由与守卫必须可定位');
  const sandbox = {
    validateTask, readAutomations, readAccountAutomations, writeAutomations,
    currentAccount: () => (currentUid ? { uid: currentUid } : null), readBuiltinAutomationMarkers: () => ({}),
    isSupportedTaskSchema, applyAutomationTaskAccountScopeForSave: applyTaskAccountScopeForSave, automationNormalizeAccountScopeInput: normalizeAccountScopeInput,
    AUTOMATION_ACCOUNT_SCOPE_KEY: ACCOUNT_SCOPE_KEY, scopeTaskToAccount, automationTaskAccountUids: taskAccountUids, PROFILE: { id: 'workbuddy-ai' }, DATA_DIR: dataDir,
    STANDALONE_WINDOW: true, blockingOpsForStandalone: () => [], isStandaloneHy3KeepAliveTask: () => false, standaloneRepairInfo: () => null,
    invalidateAutomationsCache: () => {}, wakeAutomationScheduler: () => {}, log: () => {}, json: (res, code, obj) => { res.code = code; res.body = obj; return { code, body: obj }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(guard[0], sandbox);
  vm.runInContext('this.handle = function (req, res, p, readBody) {' + daemonSource.slice(start, end + 4) + '\n};', sandbox);
  return {
    dataDir,
    readAll: () => readAutomations(dataDir),
    run: async (body) => {
      const res = {};
      const result = await sandbox.handle({ method: 'POST' }, res, '/api/automations', async () => body);
      return result && typeof result.code === 'number' ? result : { code: res.code, body: res.body };
    },
  };
}

test('POST 新建：未传范围绑当前账号，显式 [] 全局，非空数组清洗后保存', async (t) => {
  const box = createRouteSandbox(t, 'uid-a');
  const defaultSaved = await box.run({ task: makeTask('task_default') });
  assert.deepEqual([defaultSaved.code, defaultSaved.body.task[ACCOUNT_SCOPE_KEY]], [200, ['uid-a']]);
  const globalSaved = await box.run({ task: makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }) });
  assert.deepEqual([globalSaved.code, globalSaved.body.task[ACCOUNT_SCOPE_KEY], box.readAll().find((task) => task.id === 'task_global')[ACCOUNT_SCOPE_KEY]], [200, [], []]);
  assert.ok(readAccountAutomations(box.dataDir, 'uid-b').some((task) => task.id === 'task_global'), '全局任务切到其他账号仍可见');
  const multiSaved = await box.run({ task: makeTask('task_multi', { [ACCOUNT_SCOPE_KEY]: [' uid-b ', 'uid-c', 'uid-b'] }) });
  assert.deepEqual(multiSaved.body.task[ACCOUNT_SCOPE_KEY], ['uid-b', 'uid-c']);
  const invalidArray = await box.run({ task: makeTask('task_bad1', { [ACCOUNT_SCOPE_KEY]: ['bad uid'] }) });
  assert.deepEqual([invalidArray.code, /适用账号 UID 格式无效/.test(invalidArray.body.error)], [400, true]);
  const invalidType = await box.run({ task: makeTask('task_bad2', { [ACCOUNT_SCOPE_KEY]: 'uid-a' }) });
  assert.deepEqual([invalidType.code, /适用账号必须是账号 UID 数组/.test(invalidType.body.error)], [400, true]);
  assert.equal(box.readAll().some((task) => task.id === 'task_bad1' || task.id === 'task_bad2'), false, '非法范围不能落盘');
});

test('POST 编辑：显式传范围按值更新，未传保留原范围', async (t) => {
  const box = createRouteSandbox(t, 'uid-a');
  writeAutomations(box.dataDir, [makeTask('task_scoped', { [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] }), makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }), makeTask('task_legacy')]);
  assert.deepEqual((await box.run({ task: makeTask('task_scoped') })).body.task[ACCOUNT_SCOPE_KEY], ['uid-a', 'uid-b'], '未传字段保留原范围');
  assert.deepEqual((await box.run({ task: makeTask('task_scoped', { [ACCOUNT_SCOPE_KEY]: [] }) })).body.task[ACCOUNT_SCOPE_KEY], []);
  assert.deepEqual(box.readAll().find((task) => task.id === 'task_scoped')[ACCOUNT_SCOPE_KEY], []);
  assert.deepEqual((await box.run({ task: makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }) })).body.task[ACCOUNT_SCOPE_KEY], ['uid-a']);
  assert.equal(taskVisibleToAccount(box.readAll().find((task) => task.id === 'task_global'), 'uid-b'), false, '从全局改回指定账号后对其他账号不可见');
  assert.equal(hasScope((await box.run({ task: makeTask('task_legacy') })).body.task), false, '历史任务未被误绑');
});

test('账号未知时：全局任务可保存，带范围任务仍被拦截，新建不误绑', async (t) => {
  const box = createRouteSandbox(t, '');
  writeAutomations(box.dataDir, [makeTask('task_scoped', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }), makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] })]);
  const newGlobal = await box.run({ task: makeTask('task_new_global', { [ACCOUNT_SCOPE_KEY]: [] }) });
  assert.deepEqual([newGlobal.code, newGlobal.body.task[ACCOUNT_SCOPE_KEY]], [200, []]);
  assert.equal((await box.run({ task: makeTask('task_global', { [ACCOUNT_SCOPE_KEY]: [] }) })).code, 200, '账号未知编辑全局任务不拦截');
  const editScoped = await box.run({ task: makeTask('task_scoped') });
  assert.deepEqual([editScoped.code, /账号未识别 请先登录/.test(editScoped.body.error)], [400, true]);
  const newDefault = await box.run({ task: makeTask('task_new_default') });
  assert.deepEqual([newDefault.code, hasScope(newDefault.body.task)], [200, false], '账号未知新建默认任务不写范围');
});

test('daemon 快照的 accountContext 暴露当前 uid，未知时不暴露过期 uid', () => {
  const match = daemonSource.match(/function buildAutomationAccountContext\(display\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'buildAutomationAccountContext 必须存在');
  let account = { uid: 'uid-a' };
  const sandbox = {
    DATA_DIR: '', currentAccount: () => account, listAccounts: () => [], primaryAccountStore: { get: () => '' },
    cachedAuthResolutionSummary: () => ({ reason: 'no-auth' }), automationTaskAccountUids: taskAccountUids,
    selectScheduledTaskAccount, automationIsScheduledTask: sync.isScheduledTask,
  };
  vm.createContext(sandbox);
  vm.runInContext(match[0], sandbox);
  const known = sandbox.buildAutomationAccountContext({ accountContextUnknown: false, tasks: [], scoped: 0 });
  assert.deepEqual([known.unknown, known.uid], [false, 'uid-a']);
  account = null;
  const unknown = sandbox.buildAutomationAccountContext({ accountContextUnknown: true, tasks: [], scoped: 0 });
  assert.deepEqual([unknown.unknown, unknown.uid], [true, '']);
});

function loadInjectHelpers() {
  const start = injectSource.indexOf('var WBS_AUTOMATION_ACCOUNT_SCOPE_KEY');
  const end = injectSource.indexOf('// ===== 全局错误钩子', start);
  assert.ok(start > 0 && end > start, 'inject 自动化范围辅助函数必须可定位');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.scopeChoice = wbsAutomationScopeChoice; this.applyScopeChoice = wbsAutomationApplyScopeChoice; this.currentUid = wbsAutomationCurrentUid;', sandbox);
  return sandbox;
}

test('面板范围选择：新任务默认当前账号，全局任务显示所有账号，未知账号不误绑', () => {
  const helpers = loadInjectHelpers();
  assert.deepEqual([
    helpers.scopeChoice(undefined, 'uid-a'), helpers.scopeChoice(makeTask('legacy'), 'uid-a'),
    helpers.scopeChoice(makeTask('global', { [ACCOUNT_SCOPE_KEY]: [] }), 'uid-a'), helpers.scopeChoice(makeTask('mine', { [ACCOUNT_SCOPE_KEY]: ['uid-a'] }), 'uid-a'),
    helpers.scopeChoice(makeTask('shared', { [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] }), 'uid-a'),
  ], ['current', 'global', 'global', 'current', 'keep']);
  assert.deepEqual(Array.from(helpers.applyScopeChoice({}, 'global', 'uid-a')[ACCOUNT_SCOPE_KEY]), []);
  assert.deepEqual(Array.from(helpers.applyScopeChoice({}, 'current', ' uid-a ')[ACCOUNT_SCOPE_KEY]), ['uid-a']);
  assert.equal(hasScope(helpers.applyScopeChoice({ [ACCOUNT_SCOPE_KEY]: [] }, 'current', '')), false, '当前账号未知清除范围');
  assert.equal(hasScope(helpers.applyScopeChoice({}, 'current', '../bad')), false, '非法 uid 不写入');
  assert.deepEqual(Array.from(helpers.applyScopeChoice({ [ACCOUNT_SCOPE_KEY]: ['uid-a', 'uid-b'] }, 'keep', 'uid-a')[ACCOUNT_SCOPE_KEY]), ['uid-a', 'uid-b']);
  assert.deepEqual([
    helpers.currentUid({ unknown: false, uid: 'uid-a' }, 'uid-fallback'),
    helpers.currentUid({ unknown: true, uid: 'uid-a' }, 'uid-fallback'),
    helpers.currentUid(null, 'uid-fallback'),
  ], ['uid-a', '', 'uid-fallback'], '上下文未知不信任旧 uid');
});

test('范围选择新增界面文案在英文词典有对应译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(', start);
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  for (const [source, expected] of [['适用账号', 'Applies to'], ['所有账号', 'All accounts'], ['保持原范围', 'Keep current scope'], ['当前账号', 'Current account']]) {
    assert.equal(sandbox.wbsTranslateString(source, 'en'), expected, source);
  }
});
