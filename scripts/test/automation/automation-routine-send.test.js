'use strict';

// 逐账号例行发送：模型自动选择、内置模板安装与旧任务接管、云端发送执行与独立应用开始按钮。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const automation = require('../../automation.js');
const { PROFILES } = require('../../profiles.js');
const { DEFAULT_ROUTINE_MODEL, pickRoutineModel } = require('../../automation-model.js');

const root = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');
const builtinDir = path.join(root, 'builtin', 'automations');
const presetName = 'keep-accounts-active-hy3-skip-active-today.json';
const presetPath = path.join(builtinDir, presetName);
const legacyFixture = path.join(__dirname, '..', 'fixtures', 'legacy-keep-accounts-active-hy3-skip-active-today.json');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('例行发送选模型：有免费额度优先用免费行，耗尽或没有时用积分倍率最低的模型', () => {
  const catalog = {
    lines: [{ freeId: 'hy4.1-flash', paidId: 'hy4.1-flash-paid', displayName: 'Hy4.1 flash' }],
    models: [
      { id: 'hy4.1-flash', name: 'Hy4.1 flash', creditRate: 0 },
      { id: 'kimi-k3', name: 'Kimi K3', creditRate: 1.62 },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11 },
      { id: 'unknown-rate', name: 'Unknown', creditRate: null },
    ],
  };
  const free = pickRoutineModel(catalog, { now: 1000 });
  assert.deepEqual([free.id, free.name, free.source], ['hy4.1-flash', 'Hy4.1 flash', 'free'], '免费额度行优先');

  const normal = pickRoutineModel(catalog, {
    now: 1000,
    progress: [{ models: ['hy4.1-flash'], remainPercent: 80, status: 'normal', resetAt: 0 }],
  });
  assert.equal(normal.source, 'free', '免费额度未耗尽仍用免费模型');

  const exhausted = pickRoutineModel(catalog, {
    now: 1000,
    progress: [{ models: ['hy4.1-flash'], remainPercent: 0, status: 'exhausted', resetAt: 5000 }],
  });
  assert.deepEqual([exhausted.id, exhausted.source], ['deepseek-v4.1-flash', 'lowest'], '免费额度耗尽时选倍率最低的付费模型');

  const reset = pickRoutineModel(catalog, {
    now: 6000,
    progress: [{ models: ['hy4.1-flash'], remainPercent: 0, status: 'exhausted', resetAt: 5000 }],
  });
  assert.equal(reset.source, 'free', '已过解封时间的免费额度重新可用');

  const paidOnly = pickRoutineModel({ lines: [], models: catalog.models.slice(1) }, { now: 1000 });
  assert.deepEqual([paidOnly.id, paidOnly.creditRate, paidOnly.source], ['deepseek-v4.1-flash', 0.11, 'lowest']); const fallback = pickRoutineModel({ lines: [], models: [] }, { now: 1000 });
  assert.deepEqual([fallback.id, fallback.source], [DEFAULT_ROUTINE_MODEL, 'fallback'], '目录缺失时退回默认模型');
});

test('逐账号例行发送内置模板：手动可运行、独立应用可执行且只分发给国产产品', () => {
  automation.configureAutomationRuntime({ version: 'test', profileId: 'workbuddy-cn', platform: process.platform });
  const preset = readJson(presetPath);
  const task = automation.validateTask(preset, 'workbuddy-cn');
  assert.deepEqual([task.id, task.enabled, task.trigger.type, task.schedule.type], ['keep-accounts-active-hy3-skip-active-today', true, 'manual', 'manual']);
  assert.equal(automation.canManuallyRunTask(task), true, '手动任务可立即运行');
  assert.equal(automation.taskRunsWithoutHostPage(task), true, '不依赖宿主页面');
  assert.equal(automation.taskRunsWithoutHostPage({ steps: [{ op: 'session.cloudCreate', message: '1+1=' }] }), true);
  assert.equal(automation.taskRunsWithoutHostPage({ steps: [{ op: 'session.create', message: '你好' }] }), false);
  const cn = automation.builtinAutomationPresetFiles(PROFILES['workbuddy-cn']);
  assert.ok(cn.includes(presetName));
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['codebuddy-cn']), cn);
  assert.ok(!automation.builtinAutomationPresetFiles(PROFILES['workbuddy-ai']).includes(presetName));
  assert.ok(!automation.builtinAutomationPresetFiles(PROFILES['codebuddy-intl']).includes(presetName));
});

test('逐账号例行发送跳过今日已活跃账号，单账号发送失败不中断其余账号', async () => {
  automation.configureAutomationRuntime({ version: 'test', profileId: 'workbuddy-cn', platform: process.platform });
  const task = automation.validateTask(readJson(presetPath), 'workbuddy-cn');
  const sent = [];
  const checked = [];
  const progress = [];
  const result = await automation.executeTask(task, {
    profileId: 'workbuddy-cn',
    listAccounts: async () => [{ uid: 'a', nickname: '甲' }, { uid: 'b', nickname: '乙' }, { uid: 'c', nickname: '丙' }, { uid: 'd', nickname: '丁' }],
    accountStatus: async (account, fields) => {
      checked.push([account.uid, ...fields]);
      return { activity: { is_active: account.uid === 'a' } };
    },
    sessionCloudCreate: async (account, detail) => {
      sent.push([account.uid, detail.message, detail.timeoutMs]);
      if (account.uid === 'c') throw new Error('模拟发送失败');
      return { model: 'hy4.1-flash', modelSource: 'free', active: true };
    },
    onProgress: (item) => progress.push({ ...item }),
    log: () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(checked, [['a', 'activity.today'], ['b', 'activity.today'], ['c', 'activity.today'], ['d', 'activity.today']]);
  assert.deepEqual(sent, [['b', '1+1=', 90000], ['c', '1+1=', 90000], ['d', '1+1=', 90000]], '已活跃账号不发送，失败账号后续继续');
  assert.equal(progress[0].label, '正在准备执行');
  assert.ok(progress.some((item) => item.current === 1 && item.total === 4 && item.account === '甲' && item.label === '正在查询账号状态'), '进度包含账号序号 总数 账号名与当前步骤');
  for (const [index, name] of [[2, '乙'], [3, '丙'], [4, '丁']]) {
    assert.ok(progress.some((item) => item.current === index && item.total === 4 && item.account === name && item.label === '正在云端发送消息'), name + ' 发送阶段有进度');
  }
});

test('旧版公开任务未登记时被接管升级，其它内置模板的用户任务保持原样', (t) => {
  const legacy = readJson(legacyFixture);
  const dir = tempDir(t, 'wbs-routine-adopt-');
  const store = path.join(dir, 'automations.json');
  fs.writeFileSync(store, JSON.stringify([{ ...legacy, updatedAt: 123 }]));
  const installed = automation.installBuiltinTask(dir, presetPath, PROFILES['workbuddy-cn']);
  assert.equal(installed.status, 'upgraded', '历史版本被接管为当前内置模板');
  const tasks = JSON.parse(fs.readFileSync(store, 'utf8'));
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, legacy.id);
  assert.equal(JSON.stringify(tasks[0].steps).includes('session.cloudCreate'), true, '升级后改用云端发送与自动选模型');
  const markers = JSON.parse(fs.readFileSync(path.join(dir, 'automation-builtins.json'), 'utf8'));
  assert.equal(markers[legacy.id].managed, true);

  const editedDir = tempDir(t, 'wbs-routine-edited-');
  const editedStore = path.join(editedDir, 'automations.json');
  const edited = { ...legacy, name: '逐账号例行发送（DeepSeek-V4.1-Flash，跳过活跃地图今日已活跃的账号）', enabled: false, updatedAt: 456 };
  fs.writeFileSync(editedStore, JSON.stringify([edited]));
  assert.equal(automation.installBuiltinTask(editedDir, presetPath, PROFILES['workbuddy-cn']).status, 'upgraded', '用户改名或换模型后的同 ID 旧任务也恢复为内置模板');
  const upgraded = JSON.parse(fs.readFileSync(editedStore, 'utf8'))[0];
  assert.equal(JSON.stringify(upgraded.steps).includes('session.cloudCreate'), true);
  assert.equal(upgraded.enabled, false, '保留用户停用状态');

  const customDir = tempDir(t, 'wbs-routine-custom-');
  const customStore = path.join(customDir, 'automations.json');
  const custom = { ...legacy, id: 'daily-growth-and-buddy', steps: [{ op: 'logic.delay', ms: 1000 }], updatedAt: 789 };
  fs.writeFileSync(customStore, JSON.stringify([custom]));
  assert.equal(automation.installBuiltinTask(customDir, path.join(builtinDir, 'buddy-travel.json'), PROFILES['workbuddy-cn']).status, 'skipped');
  assert.deepEqual(JSON.parse(fs.readFileSync(customStore, 'utf8')), [custom], '用户任务不被覆盖');
  const customMarkers = JSON.parse(fs.readFileSync(path.join(customDir, 'automation-builtins.json'), 'utf8'));
  assert.equal(customMarkers['daily-growth-and-buddy'].managed, false);
});

function routineDaemonSandbox(overrides = {}) {
  const start = daemonSource.indexOf('async function selectRoutineSendModel(uid, token) {');
  const end = daemonSource.indexOf('\nlet accountSwitchInProgress = false;', start);
  assert.ok(start > 0 && end > start, '例行发送函数必须可切片');
  const calls = { activate: [], catalogs: 0, ledger: [] };
  const sandbox = {
    Date, Number, String, Object, Array, Error, Promise, Math, AbortController,
    pickRoutineModel,
    DEFAULT_ROUTINE_MODEL,
    DATA_DIR: '/data',
    recordCloudSession: (dir, entry) => { calls.ledger.push({ dir, entry }); if (overrides.ledgerError) throw new Error(overrides.ledgerError); },
    PROFILE: { apiHost: 'https://www.workbuddy.cn' },
    apiHostForToken: (token, fallback) => fallback,
    credentialRejectionKnown: () => false,
    recoverRejectedAccountFromLocalChain: () => false,
    accountBackupFile: (uid) => 'backup-' + uid,
    fs: { existsSync: () => true },
    readAccountBackupToken: () => ({ token: 'tk' }),
    withAccountAuthRetry: async (uid, token, run) => run(token),
    log: () => {},
    loadModelQuotaCatalog: async () => {
      calls.catalogs += 1;
      if (overrides.catalogError) throw new Error('catalog down');
      return overrides.catalog || { lines: [], models: [] };
    },
    loadModelQuotaProgress: async () => overrides.progress || [],
    activateGrowthAccount: async (token, options) => {
      calls.activate.push({ token, ...options });
      if (overrides.sendError) throw new Error(overrides.sendError);
      if (overrides.stopReason === 'refuse') return { conversationId: 'conv-1', sessionId: 'sess-1', stopReason: 'refuse', ok: false };
      return { conversationId: 'conv-1', sessionId: 'sess-1', stopReason: 'end_turn', ok: true, messageId: 'msg-1', requestId: 'req-1' };
    },
    fetchGrowthTodayActive: async () => ({ is_active: overrides.active !== false }),
    setTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) +
    '\nthis.selectRoutineSendModel = selectRoutineSendModel;' +
    '\nthis.routineCloudSend = routineCloudSend;', sandbox);
  return { sandbox, calls };
}

test('云端例行发送按模型目录选免费模型或最低倍率，并把所选模型交给云端会话', async () => {
  const catalog = {
    lines: [{ freeId: 'hy4.1-flash', paidId: 'hy4.1-flash-paid', displayName: 'Hy4.1 flash' }],
    models: [
      { id: 'hy4.1-flash', name: 'Hy4.1 flash', creditRate: 0 },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', creditRate: 0.11 },
      { id: 'kimi-k3', name: 'Kimi K3', creditRate: 1.62 },
    ],
  };
  const free = routineDaemonSandbox({ catalog, progress: [] });
  const receipt = await free.sandbox.routineCloudSend({ uid: 'u1' }, { message: '1+1=', timeoutMs: 90000 }, { taskId: 'keep-active', runId: 'run-1' });
  assert.deepEqual([receipt.model, receipt.modelSource, receipt.active, receipt.conversationId], ['hy4.1-flash', 'free', true, 'conv-1']); assert.deepEqual([receipt.messageId, receipt.requestId, receipt.stopReason], ['msg-1', 'req-1', 'end_turn']);
  assert.deepEqual(JSON.parse(JSON.stringify(free.calls.ledger)), [{ dir: '/data', entry: { accountUid: 'u1', conversationId: 'conv-1', sessionId: 'sess-1', model: 'hy4.1-flash', stopReason: 'end_turn', taskId: 'keep-active', runId: 'run-1' } }]); assert.doesNotMatch(JSON.stringify(free.calls.ledger), /token|link|Bearer/i, '账本只记元数据不含 token/link 凭据');
  assert.deepEqual([free.calls.activate[0].model, free.calls.activate[0].prompt, free.calls.activate[0].purpose], ['hy4.1-flash', '1+1=', 'routine']);
  assert.ok(free.calls.activate[0].signal && typeof free.calls.activate[0].signal.addEventListener === 'function', '把取消信号交给云端发送');

  const lowest = routineDaemonSandbox({
    catalog,
    progress: [{ models: ['hy4.1-flash'], remainPercent: 0, status: 'exhausted', resetAt: Date.now() + 3600000 }],
  });
  const fallbackReceipt = await lowest.sandbox.routineCloudSend({ uid: 'u2' }, { message: '1+1=' });
  assert.deepEqual([fallbackReceipt.model, fallbackReceipt.modelSource], ['deepseek-v4.1-flash', 'lowest']);

  const explicit = routineDaemonSandbox({ catalog });
  const explicitReceipt = await explicit.sandbox.routineCloudSend({ uid: 'u3' }, { message: '1+1=', model: 'hy3' });
  assert.deepEqual([explicitReceipt.model, explicitReceipt.modelSource, explicit.calls.catalogs], ['hy3', 'specified', 0]);

  const broken = routineDaemonSandbox({ catalogError: true, ledgerError: '账本只读' });
  const brokenReceipt = await broken.sandbox.routineCloudSend({ uid: 'u4' }, { message: '1+1=' });
  assert.deepEqual([brokenReceipt.model, brokenReceipt.modelSource], [DEFAULT_ROUTINE_MODEL, 'fallback']); assert.equal(broken.calls.ledger.length, 1, '账本写入失败不影响任务成功判定');
});

test('云端例行发送按 stopReason 与活跃地图严格判成败 取消时中止 ACP 请求且不自动重发', async () => {
  const badStop = routineDaemonSandbox({ stopReason: 'refuse' });
  await assert.rejects(() => badStop.sandbox.routineCloudSend({ uid: 'u1' }, { message: '1+1=' }), /云端发送未完成/);
  assert.equal(badStop.calls.activate.length, 1, '失败不自动重发'); assert.equal(badStop.calls.ledger.length, 1, '已建会话记账本交给运行结束清理'); assert.equal(badStop.calls.ledger[0].entry.stopReason, 'refuse');
  assert.equal(badStop.calls.activate[0].signal.aborted, true, '异常时中止 ACP 请求');

  const inactive = routineDaemonSandbox({ active: false });
  await assert.rejects(() => inactive.sandbox.routineCloudSend({ uid: 'u2' }, { message: '1+1=' }), /活跃地图未更新/);
  assert.equal(inactive.calls.activate.length, 1, '活跃地图未点亮不算成功且不重发'); assert.equal(inactive.calls.ledger.length, 1, '活跃地图未确认也记录已建云端会话'); assert.equal(inactive.calls.ledger[0].entry.conversationId, 'conv-1');

  const cancelled = routineDaemonSandbox();
  await assert.rejects(() => cancelled.sandbox.routineCloudSend({ uid: 'u3' }, { message: '1+1=', isCancelled: () => true }), /任务已停止/);
  assert.equal(cancelled.calls.activate.length, 0, '已取消不发起云端发送');
});

test('查询账号状态用备份凭据读活跃地图且不切换当前账号', async () => {
  const start = daemonSource.indexOf('async function automationAccountStatus(account, fields) {');
  const end = daemonSource.indexOf('\n// 例行发送自动选模型', start);
  assert.ok(start > 0 && end > start, '账号状态函数必须可切片');
  let activityCalls = 0;
  const sandbox = {
    Error, Number, String, Object, Array, Promise,
    PROFILE: { capabilities: { checkin: true, growthDaily: true }, apiHost: 'https://www.workbuddy.cn' },
    primaryAccountStore: { get: () => 'u1' },
    currentAccount: () => ({ uid: 'u1' }),
    recoverRejectedAccountFromLocalChain: () => false,
    credentialRejectionKnown: () => false,
    accountBackupFile: () => 'backup-u1',
    fs: { existsSync: () => true, readFileSync: () => '{"auth":{}}' },
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatAuthToken: () => 'tk',
    todayStr: () => '2026-12-30',
    CREDIT_USAGE_STORE: { getDailyCheckin: async () => ({ date: '2026-12-30', ok: true, verified: true }) },
    loadCheckinCache: () => ({}),
    classifyCheckinResult: () => ({ ok: true }),
    withAccountAuthRetry: async (uid, token, run) => run(token),
    fetchGrowthTodayActive: async () => {
      activityCalls += 1;
      return { is_active: true, date: '2026-12-30', score: 1, status_text: '' };
    },
    apiHostForToken: (token, fallback) => fallback,
    growthStreakCache: { get: async () => ({ days: 3, status: 'ready' }) },
    fetchCredits: async () => ({ credits: 12, unlimited: false, cycleResetTime: null }),
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.automationAccountStatus = automationAccountStatus;', sandbox);
  const status = await sandbox.automationAccountStatus({ uid: 'u1' }, ['activity.today']);
  assert.equal(status.activity.is_active, true);
  assert.equal(status.activity.source, 'server');
  assert.equal(activityCalls, 1);
});

test('独立应用快照附阻断能力与 hy3 升级标记 面板展示能力边界且保留开关编辑操作', () => {
  const start = daemonSource.indexOf('function buildAutomationSnapshot(raw = readAutomationRawSnapshot()) {');
  const end = daemonSource.indexOf('\n}\n', start) + 3;
  const sandbox = {
    canManuallyRunTask: () => true,
    isTaskCompatible: () => true,
    taskRunsWithoutHostPage: (task) => task.standalone === true,
    blockingOpsForStandalone: (task) => task.standalone === true ? [] : ['dom.click', 'session.create'],
    isStandaloneHy3KeepAliveTask: (task) => task.hy3 === true,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.buildAutomationSnapshot = buildAutomationSnapshot;', sandbox);
  const snapshot = sandbox.buildAutomationSnapshot({
    signature: 's', runs: [], accountContext: null, markers: {},
    tasks: [{ id: 'routine', standalone: true }, { id: 'host-only', standalone: false, hy3: true }],
  });
  assert.deepEqual(snapshot.tasks.map((task) => [task.id, task.standaloneRunnable, task.standaloneBlockingOps, task.hy3KeepAlive]),
    [['routine', true, [], false], ['host-only', false, ['dom.click', 'session.create'], true]]);
  assert.ok(injectSource.includes('task.manualRunnable && (!WDD_STANDALONE || task.standaloneRunnable)'), '独立应用按 standaloneRunnable 渲染立即运行按钮');
  assert.ok(!injectSource.includes('if (WDD_STANDALONE && task.manualRunnable && task.standaloneRunnable === false)'), '状态说明不再以 manualRunnable 为前提');
  assert.ok(injectSource.includes('if (WDD_STANDALONE && task.standaloneRunnable === false) return \'独立应用暂不支持\''), '所有阻断任务都给出状态说明');
  assert.ok(injectSource.includes('data-wbs-panel-overlay') && injectSource.includes('[data-wbs-panel-overlay],'), '弹层覆盖层纳入英文翻译作用域');
  assert.ok(injectSource.includes('data-auto-hy3-upgrade') && injectSource.includes('升级为云端发送'), 'hy3 保活任务提供升级入口');
  assert.ok(injectSource.includes('"独立应用暂不支持部分任务 请查看阻断原因": "Some tasks are not supported in the standalone app. See the blocking reasons below"'), '顶部汇总提示条有英文译文');

  // 运行进度：daemon 下发 run.progress，面板按进度条与当前步骤渲染。
  const publicStart = daemonSource.indexOf('function automationPublicRun(run) {');
  const publicEnd = daemonSource.indexOf('\n', publicStart);
  const publicSandbox = {};
  vm.createContext(publicSandbox);
  vm.runInContext(daemonSource.slice(publicStart, publicEnd) + '\nthis.automationPublicRun = automationPublicRun;', publicSandbox);
  const publicRun = publicSandbox.automationPublicRun({
    id: 'r1', taskId: 't1', status: 'running', phase: 'executing', startedAt: 1,
    progress: { current: 2, total: 5, account: '甲', label: '正在云端发送消息', updatedAt: 2 }, logs: [],
  });
  assert.deepEqual(publicRun.progress, { current: 2, total: 5, account: '甲', label: '正在云端发送消息', updatedAt: 2 });
  assert.ok(daemonSource.includes('onProgress: updateRunProgress'), '执行器把进度写入运行记录'); assert.ok(daemonSource.includes("const { recordCloudSession, listCloudSessions, deleteCloudSession } = require('./cloud-session-ledger.js')") && !daemonSource.includes('/api/cloud-sessions') && !injectSource.includes('/api/cloud-sessions'), '云端会话账本只供跨账号保活内部使用 不开放面板入口与接口');
  assert.ok(daemonSource.includes('run.progress ? [run.progress.current, run.progress.total, run.progress.account, run.progress.label, run.progress.success, run.progress.skipped, run.progress.failed, run.progress.failures, run.progress.skips] : null'), '进度与账号统计变化触发面板长轮询刷新');
  assert.ok(injectSource.includes('wbs-auto-progress-track') && injectSource.includes('run.progress ? [run.progress.current, run.progress.total, run.progress.account, run.progress.label, run.progress.success, run.progress.skipped, run.progress.failed, run.progress.failures, run.progress.skips] : null'), '面板渲染进度条与当前步骤');

  const infoStart = injectSource.indexOf('      function runProgressInfo(run) {');
  const infoEnd = injectSource.indexOf('      function lastRunLabel(run) {', infoStart);
  assert.ok(infoStart > 0 && infoEnd > infoStart, '进度解析函数必须可切片');
  const infoSandbox = { Math, Number, String };
  vm.createContext(infoSandbox);
  vm.runInContext(injectSource.slice(infoStart, infoEnd) + '\nthis.runProgressInfo = runProgressInfo;', infoSandbox);
  assert.equal(infoSandbox.runProgressInfo(null), null);
  assert.deepEqual(JSON.parse(JSON.stringify(infoSandbox.runProgressInfo({ progress: { current: 3, total: 9, account: '甲', label: '正在云端发送消息' } }))),
    { total: 9, current: 3, label: '正在云端发送消息', account: '甲', percent: 33 });
  assert.equal(infoSandbox.runProgressInfo({ progress: { current: 12, total: 9, label: '正在收尾' } }).percent, 100, '进度不超过 100');

  const dictStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const dictEnd = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  const i18n = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(i18n);
  vm.runInContext(injectSource.slice(dictStart, dictEnd), i18n);
  const name = readJson(presetPath).name;
  assert.ok(injectSource.includes('"keep-accounts-active-hy3-skip-active-today": {'), '内置模板文案已登记');
  const translated = i18n.wbsTranslateString(name, 'en');
  assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, '内置任务名称有英文译文');
  assert.equal(i18n.wbsTranslateString('独立应用暂不支持', 'en'), 'Not supported in the standalone app');
  assert.equal(i18n.wbsTranslateString('升级为云端发送', 'en'), 'Upgrade to cloud sending');
  assert.equal(i18n.wbsTranslateString('独立应用暂不支持以下操作', 'en'), 'Not supported in the standalone app');
  assert.equal(i18n.wbsTranslateString('正在查询账号状态', 'en'), 'Checking account status');
  assert.equal(i18n.wbsTranslateString('正在云端发送消息', 'en'), 'Sending cloud message');
});

test('定时调度结果只显示成功数量与失败账号原因 跳过与旅行中不呈现且不泄漏凭据', () => {
  const start = injectSource.indexOf('      function runMaskAccount(value) {'), end = injectSource.indexOf('      function lastRunLabel(run) {', start);
  assert.ok(start > 0 && end > start, '账号统计渲染函数必须可切片');
  const helperSource = injectSource.slice(start, end);
  const i18n = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(i18n);
  vm.runInContext(injectSource.slice(injectSource.indexOf('var WBS_I18N_EN = {'), injectSource.indexOf('function wbsIsBuiltinAutomation(')), i18n);
  const esc = (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sandbox = { Math, Number, String, Array, WBS_LANGUAGE: 'zh', esc, wbsTranslateString: i18n.wbsTranslateString,
    escAttr: (value) => esc(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;') };
  vm.createContext(sandbox);
  vm.runInContext(helperSource + '\nthis.runStatsInfo = runStatsInfo;\nthis.runStatsHtml = runStatsHtml;\nthis.runFailureReasonsHtml = runFailureReasonsHtml;\nthis.runConversationIdsHtml = runConversationIdsHtml;\nthis.runMaskAccount = runMaskAccount;', sandbox);
  const secret = 'Bearer SENSITIVE-CREDENTIAL-9f8e7d eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc';
  assert.equal(sandbox.runMaskAccount('18285378537'), '182****8537', '手机号失败账号脱敏'); assert.equal(sandbox.runMaskAccount('1a2b3c4d5e6f7890'), '1a2b3c', '长账号按短 uid 规则显示');
  const run = {
    status: 'failed',
    progress: {
      current: 4, total: 4, success: 1, skipped: 1, failed: 2,
      failures: [
        { account: '丙', op: 'session.cloudCreate', reason: 'HTTP 401 凭据已隐藏' },
        { account: '乙', op: 'account.checkin', reason: '当天已确认签到 跳过请求' },
      ],
      skips: [{ account: '乙', op: 'account.checkin', reason: '今天已处理过猫猫旅行 跳过' }],
    },
    summary: {
      success: [{ account: 'u3', text: '旅行礼物领取成功' }],
      traveling: [{ account: 'u2', text: '当前旅行状态 traveling' }],
      skipped: [{ account: 'u1', reason: '距上次检查不足 55 分钟 跳过本次猫猫旅行检查' }],
      failed: [
        { account: '18285378537', reason: '登录身份过期 ' + secret },
        { account: '1a2b3c4d5e6f7890', reason: 'Buddy 查询或选择失败 HTTP 401 凭据已隐藏' },
        { account: 'u4', reason: '账号执行异常 请检查账号状态' },
      ],
      conversationIds: [{ account: 'u3', id: 'conv-u3' }],
    },
  };
  const stats = sandbox.runStatsInfo(run);
  assert.deepEqual([stats.success, stats.failed, stats.failures.length], [1, 1, 1], '成功计数与手机号失败原因');
  const html = sandbox.runStatsHtml(stats) + sandbox.runFailureReasonsHtml(stats) + sandbox.runConversationIdsHtml(stats);
  assert.ok(html.includes('成功运行 1 个账号'), '成功只显示一句运行数量');
  assert.ok(html.includes('182****8537') && html.includes('登录身份过期') && !html.includes('18285378537'), '失败账号脱敏且带具体原因');
  assert.ok(!html.includes('1a2b3c') && !html.includes('u4') && !html.includes('账号执行异常') && !html.includes(secret), '只保留手机号失败行且不泄漏凭据'); var fallbackStats = sandbox.runStatsInfo({ progress: { failures: [{ account: '1a2b3c4d5e6f7890', reason: '账号执行异常' }] } }); assert.equal(fallbackStats.failures.length, 1, '无手机号账号时回退显示全部失败原因'); var emptyStats = sandbox.runStatsInfo({ status: 'failed', error: '登录身份过期', progress: { failed: 1 } }); assert.equal(emptyStats.failures.length, 1, '无逐条原因时用整体失败原因兜底'); assert.equal(sandbox.runStatsInfo({ progress: { failures: [{ account: '182****8537', reason: '登录身份过期' }] } }).failures.length, 1, '已脱敏手机号直接识别');
  for (const banned of ['跳过账号', '跳过原因', '正在旅行', '今天已处理过猫猫旅行', '距上次检查不足 55 分钟', '成功账号', '旅行礼物领取成功', '当前旅行状态']) {
    assert.ok(!html.includes(banned), `结果不展示 ${banned}`);
  }
  assert.ok(html.includes('conv-u3') && html.includes('复制会话 ID'), '云端会话 ID 可查看与复制');
  assert.ok(injectSource.includes('var statsHtml = runStatsHtml(runStats) + runFailureReasonsHtml(runStats);') && injectSource.includes('if (runFailureReasonsHtml(runStats)) {') && injectSource.includes('runConversationIdsHtml(runStats)'), '卡片与运行日志弹窗只渲染成功数量全量失败原因与云端会话 ID');
  assert.doesNotMatch(helperSource, /runAccountReasonsHtml|runResultReasonsHtml|跳过原因|正在旅行|跳过账号/, '收敛后不再渲染跳过与旅行分组');
  const labels = {
    '成功运行 {n} 个账号': 'Ran {n} account(s) successfully',
    '失败原因': 'Failure reason',
    '云端会话 ID': 'Cloud conversation IDs',
    '复制会话 ID': 'Copy conversation IDs',
    '会话 ID 已复制': 'Conversation IDs copied',
    '云端会话已创建': 'Cloud conversation created',
  };
  for (const [zh, enText] of Object.entries(labels)) {
    assert.equal(i18n.WBS_I18N_EN[zh], enText, `新文案译文：${zh}`);
    assert.equal(i18n.wbsTranslateString(zh, 'en'), enText, `整句翻译不被抢占：${zh}`);
  }
  assert.equal(i18n.wbsTranslateString('成功运行 1 个账号', 'en'), 'Ran 1 account(s) successfully', '成功数量文案英文完整');
});
