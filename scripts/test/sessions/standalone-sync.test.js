'use strict';

// 独立应用下不依赖 CDP 的会话同步、置顶跟随与纯 HTTP 自动化行为。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');

function daemonSource() {
  return fs.readFileSync(path.join(ROOT, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

test('独立应用忙碌判定不把纯 HTTP 自动化和其它会话写入算成忙', async (t) => {
  const src = daemonSource();
  const start = src.indexOf('function workBuddyStandaloneSessionBusy(sessionIds = []) {');
  const end = src.indexOf('// 会话忙碌时先轮询等待空闲', start);
  assert.ok(start > 0 && end > start);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-busy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const proj = path.join(home, 'projects', 'p1');
  fs.mkdirSync(proj, { recursive: true });
  const target = path.join(proj, 's-target.jsonl');
  const other = path.join(proj, 's-other.jsonl');
  fs.writeFileSync(target, '{}');
  fs.writeFileSync(other, '{}');
  const stale = new Date(Date.now() - 60000);
  fs.utimesSync(target, stale, stale);
  const sandbox = {
    STANDALONE_WINDOW: true,
    automationRuns: new Map([['r1', { status: 'running', standaloneSafe: true }]]),
    PROFILE: { dataRoot: home },
    fs, path,
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.workBuddyStandaloneSessionBusy = workBuddyStandaloneSessionBusy;', sandbox);
  assert.equal(await sandbox.workBuddyStandaloneSessionBusy(['s-target']), false);
  assert.equal(await sandbox.workBuddyStandaloneSessionBusy(['s-other']), true);
  fs.utimesSync(target, new Date(), new Date());
  assert.equal(await sandbox.workBuddyStandaloneSessionBusy(['s-target']), true);
});

test('独立应用置顶跟随同步直接读写官方 sessions.pin_order', async () => {
  const src = daemonSource();
  const start = src.indexOf('// 独立应用没有调试端口：官方 5.14 起会话置顶的权威已在 sessions.pin_order');
  const end = src.indexOf('async function readPinSnapshotForAccount(uid) {', start);
  assert.ok(start > 0 && end > start);
  const calls = [];
  const sandbox = {
    sessionHasColumn: async () => true,
    sqlPlaceholders: (arr) => arr.map(() => '?').join(','),
    sqliteRun: async (sql, params) => { calls.push({ sql, params }); },
    sqliteQuery: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('COALESCE(MAX(pin_order)')) {
        return [{ maxPin: calls.filter((item) => /UPDATE sessions SET pin_order = \?/.test(item.sql)).length }];
      }
      if (sql.includes('SELECT id, pin_order')) return [{ id: 's1', pin_order: 3 }, { id: 's2', pin_order: 2 }];
      if (sql.includes('pin_order > 0')) return [{ id: 's1' }, { id: 's2' }];
      if (sql.includes('pinned <> 0')) return [{ id: 'space1' }];
      return [];
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) +
    '\nthis.readStandalonePinSnapshotForAccount = readStandalonePinSnapshotForAccount;' +
    '\nthis.applyStandalonePinActions = applyStandalonePinActions;', sandbox);
  const snap = await sandbox.readStandalonePinSnapshotForAccount('u1');
  assert.deepEqual({ sessions: Array.from(snap.sessions), spaces: Array.from(snap.spaces) }, { sessions: ['s1', 's2'], spaces: ['space1'] });
  assert.equal(await sandbox.applyStandalonePinActions('u1', ['s2', 's1'], []), true);
  const pins = calls.filter((item) => /UPDATE sessions SET pin_order = \?/.test(item.sql));
  assert.deepEqual(pins.map((item) => item.params[1]), ['s1', 's2'], '逆序投递以还原源置顶顺序');
  assert.ok(!calls.some((item) => /updated_at/.test(item.sql)), '置顶同步不应改 updated_at 干扰会话同步');
});

test('独立应用放行纯 HTTP 自动化调度并把阻断任务转为可见 skipped 记录', () => {
  const src = daemonSource();
  assert.ok(src.includes('const blockingOps = typeof blockingOpsForStandalone === \'function\' ? blockingOpsForStandalone(task)'));
  assert.ok(!src.includes('if (STANDALONE_WINDOW) tasks = tasks.filter(taskRunsWithoutHostPage);'), '不再静默过滤阻断任务');
  assert.ok(src.includes("status: 'skipped', phase: 'skipped'"), '阻断任务按触发槽位生成明确的 skipped 记录');
  assert.ok(src.includes('if (STANDALONE_WINDOW && task) {') && src.includes('blockingOps, standaloneBlockingOps: blockingOps'), '手动运行 409 附具体阻断 op');
  assert.ok(src.includes("if (STANDALONE_WINDOW && action === 'run') {") && src.includes('所选任务包含独立应用暂不支持的操作 '), '批量运行 409 附具体阻断 op');
  assert.ok(src.includes('standaloneRepairHint: repair ? repair.message : \'\'') && src.includes('standaloneBlockingOps: blockingOps,'), '保存阻断任务允许落盘并附修复指引');
  assert.ok(!src.includes('/api/automations/standalone-template'), '不再提供新建云端任务模板接口');
  assert.ok(src.includes("if (req.method === 'GET' && p === '/api/automations/capabilities') {") && src.includes('standaloneCapabilityAllowed(item)'), '独立模式能力子集运行时过滤');
  assert.ok(src.includes("if (PROFILE.kind === 'workbuddy') return readStandalonePinSnapshotForAccount(who);"));
});

test('通知只排队推送到面板内 run.logs 绝不写入插值后的 message 也不弹原生气泡', async () => {
  const src = daemonSource();
  const { normalizeToastOptions } = require('../../toast-options.js');
  assert.ok(!src.includes("wddWindowAction('notify'") && !src.includes("wddWindowAction('dismiss'"), '不调用原生托盘气泡');
  assert.ok(!src.includes('native: true'), '事件队列只供面板展示');
  const start = src.indexOf('  const runDeps = {');
  const end = src.indexOf('  run.completion = executeTask', start);
  assert.ok(start > 0 && end > start, 'runDeps 必须可切片');
  const logs = [];
  const events = [];
  const sandbox = {
    Date, String, Object, Error, normalizeToastOptions,
    id: 'run_test_1',
    event: null,
    runToastSeq: 0,
    updateRunProgress: () => {},
    publicAccounts: () => [],
    publicCurrent: () => null,
    accountCreditCache: { order: (accounts) => accounts },
    claimDailyForUid: async () => ({}),
    notifyAccountsUpdated: () => {},
    automationHttpRequest: async () => ({}),
    automationAccountStatus: async () => ({}),
    routineCloudSend: async () => ({}),
    runScopedState: () => {},
    setRunState: () => {},
    isCancelled: () => false,
    appendRunLog: (line) => logs.push(String(line)),
    pushToastEvent: (event) => events.push(event),
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.runDeps = runDeps;', sandbox);
  const secret = 'Bearer SENSITIVE-CREDENTIAL-9f8e7d';
  const shown = await sandbox.runDeps.notifyToast('success', secret, { duration: 4000 });
  assert.deepEqual([shown.ok, shown.id], [true, 'notice-run_test_1-1']);
  const dismissed = await sandbox.runDeps.dismissToast(shown.id);
  assert.deepEqual([dismissed.ok, dismissed.id], [true, shown.id]);
  assert.deepEqual(logs, ['notify:toast:success', 'notify:dismiss:notice-run_test_1-1'], '日志只写级别与 id');
  assert.ok(!logs.join('\n').includes(secret), '凭据不得写入 run.logs');
  assert.deepEqual(events.map((event) => [event.action, event.id, event.message]),
    [['show', shown.id, secret], ['dismiss', shown.id, undefined]], '通知正文只进面板内事件队列');
});

test('独立应用阻断任务生成去重 skipped 记录 不污染失败统计 且按任务与阻断组合变化记日志', () => {
  const src = daemonSource();
  const start = src.indexOf('// 按任务 id + 触发槽位去重独立应用的能力边界跳过记录');
  const end = src.indexOf('  if (automationRuns.size > 200) {', start);
  assert.ok(start > 0 && end > start, '独立应用跳过分支必须可切片');
  const automationRuns = new Map();
  const logs = [];
  let ops = ['dom.click', 'session.create'];
  const sandbox = {
    STANDALONE_WINDOW: true, Date, Math, String, Object,
    crypto: require('node:crypto'),
    taskRunsWithoutHostPage: () => false,
    blockingOpsForStandalone: () => ops,
    automationRuns,
    log: (line) => logs.push(line),
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\n}\nthis.startAutomationRun = startAutomationRun;', sandbox);
  const task = { id: 't_blocked', schedule: { type: 'daily', time: '09:00' } };
  const first = sandbox.startAutomationRun(task, { type: 'schedule', source: 'daily' });
  assert.equal(first.status, 'skipped', '阻断任务不生成 failed 记录');
  assert.deepEqual(first.blockingOps, ops);
  assert.equal(first.failureStage, '');
  assert.equal(sandbox.startAutomationRun(task, { type: 'schedule', source: 'daily' }), null, '同一任务同一触发槽位去重');
  assert.equal(automationRuns.size, 1);
  assert.equal(Array.from(automationRuns.values()).filter((run) => run.status === 'failed').length, 0, '不计入失败统计');
  assert.equal(logs.length, 1, '同组合不重复刷日志');
  ops = ['dom.click'];
  sandbox.startAutomationRun(task, { type: 'schedule', source: 'daily' });
  assert.equal(logs.length, 2, '任务与阻断组合变化时立即记录 不做全局节流');
});

test('定时调度逐账号写入进度统计与脱敏失败原因 跳过不污染失败统计', async () => {
  const src = daemonSource();
  const reasonStart = src.indexOf('// 逐账号失败原因脱敏');
  const start = src.indexOf('function startAutomationRun(');
  const end = src.indexOf('\nfunction todayStr(', start);
  assert.ok(reasonStart > 0 && start > reasonStart && end > start, '逐账号进度统计切片必须可定位');
  const secret = 'Bearer SENSITIVE-CREDENTIAL-9f8e7d eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc';
  const automationRuns = new Map();
  let cloudCleanupCalls = 0;
  const sandbox = {
    Date, Math, String, Object, Number, Array, JSON, Error, RegExp, crypto: require('node:crypto'),
    STANDALONE_WINDOW: true, blockingOpsForStandalone: () => [],
    standaloneScheduleSlot: () => 'slot', standaloneSkippedSlots: new Map(), standaloneBlockLog: new Map(),
    automationRuns, noteStandaloneBlockedRun: () => {}, log: () => {},
    createTaskState: () => ({ get: async () => undefined, set: async () => {} }),
    readAutomationState: () => ({}), writeAutomationState: () => {},
    DATA_DIR: '', listAccounts: () => [], primaryAccountStore: { get: () => '' }, currentAccount: () => null,
    accountCreditCache: { order: (accounts) => accounts }, claimDailyForUid: async () => ({}),
    notifyAccountsUpdated: () => {}, automationHttpRequest: async () => ({}),
    automationAccountStatus: async () => ({}), routineCloudSend: async () => ({}),
    normalizeToastOptions: (options) => ({ level: 'info', id: '', duration: 4000, ...options }), pushToastEvent: () => {},
    usageAnalytics: { track: () => {} },
    automationFailure: { failureStageOf: () => 'execute_task', readableFailureReason: () => '任务执行失败' },
    automationSessionRetention: { markRunResult: () => {} },
    pruneAutomationSessionsForTask: async () => ({ deleted: 0 }),
    cleanupRoutineCloudSessionsForRun: async (runId) => { cloudCleanupCalls += 1; assert.equal(runId, run.id); return { cleaned: 0, failed: 0 }; },
    refreshWorkBuddySessionList: async () => {},
    PROFILE: { id: 'workbuddy-ai' },
    executeTask: async (task, opts) => {
      opts.log('task:start:' + task.id);
      opts.onProgress({ current: 1, total: 3, account: '甲', label: '正在检查账号' });
      opts.log('step:complete:1:account.status');
      opts.log('step:complete:2:session.cloudCreate');
      opts.onProgress({ current: 1, total: 3, account: '甲', label: '正在云端发送消息' });
      opts.onProgress({ current: 2, total: 3, account: '乙', label: '正在检查账号' });
      opts.log('account:checkin:skipped');
      opts.onProgress({ current: 3, total: 3, account: '丙', label: '正在云端发送消息' });
      opts.log('step:error:4:session.cloudCreate:HTTP 401 ' + secret);
      throw new Error('HTTP 401');
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(reasonStart, end) + '\nthis.startAutomationRun = startAutomationRun;', sandbox);
  const run = sandbox.startAutomationRun({ id: 't_scheduled' }, { type: 'schedule', source: 'interval' });
  await run.completion.catch(() => {});
  assert.equal(cloudCleanupCalls, 1, '运行结束自动清理本次新建的云端会话');
  const p = run.progress;
  assert.equal(p.current, 3);
  assert.equal(p.total, 3);
  assert.equal(p.success, 1, '成功账号计数');
  assert.equal(p.skipped, 1, '跳过账号计数');
  assert.equal(p.failed, 1, '失败账号计数');
  assert.equal(JSON.stringify(p.skips.map((item) => [item.account, item.op])), JSON.stringify([['乙', 'account.checkin']]), '跳过记录写明账号与阻断操作');
  assert.equal(p.failures.length, 1);
  assert.equal(p.failures[0].account, '丙');
  assert.equal(p.failures[0].op, 'session.cloudCreate');
  assert.ok(!p.failures[0].reason.includes('SENSITIVE-CREDENTIAL') && !p.failures[0].reason.includes('eyJhbGci'), '失败原因不含凭据与整段响应');
  assert.ok(p.failures[0].reason.length <= 120, '失败原因限长');
  assert.equal(Array.from(automationRuns.values()).filter((item) => item.status === 'failed').length, 1, '跳过不污染失败统计');
});

test('启动不自动改写用户旧任务 仅主动升级做完整备份且签名不符的用户任务不动', () => {
  const src = daemonSource();
  assert.ok(!src.includes('try { migrateStandaloneHy3Tasks(); }'), '启动路径绝不自动迁移旧任务');
  assert.ok(!src.includes('STANDALONE_HY3_MIGRATION_MARKER'), '不写任何迁移幂等标记');
  assert.equal(src.split('migrateStandaloneHy3Tasks(').length - 1, 2, '迁移函数只定义一次且仅被主动升级接口调用');
  const start = src.indexOf('// 仅用户主动点击「升级为云端发送」时才调用');
  const end = src.indexOf('function runAutomationSchedules()', start);
  assert.ok(start > 0 && end > start, '迁移函数必须可切片');
  const automation = require('../../automation.js');
  const legacy = { ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy-keep-accounts-active-hy3-skip-active-today.json'), 'utf8')), updatedAt: 456 };
  const custom = { ...legacy, id: 'custom-task', name: '自定义任务', updatedAt: 123, steps: [{ op: 'session.create', message: 'hello', model: 'hy3' }] };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-hy3-migrate-'));
  const store = path.join(home, 'automations.json');
  automation.writeAutomations(home, [legacy, custom]);
  const beforeContent = fs.readFileSync(store, 'utf8');
  const before = automation.readAutomations(home);
  const sandbox = {
    STANDALONE_WINDOW: true, DATA_DIR: home, Date, String, Object, Array,
    fs, path, log: () => {},
    readAutomations: (dir) => automation.readAutomations(dir),
    writeAutomations: (dir, items) => automation.writeAutomations(dir, items),
    migrateHy3TasksForStandalone: automation.migrateHy3TasksForStandalone,
    isStandaloneHy3KeepAliveTask: automation.isStandaloneHy3KeepAliveTask,
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.migrateStandaloneHy3Tasks = migrateStandaloneHy3Tasks;', sandbox);
  const first = sandbox.migrateStandaloneHy3Tasks();
  assert.equal(first.skipped, false);
  assert.deepEqual(first.migrated, [legacy.id]);
  const backups = fs.readdirSync(home).filter((name) => name.includes('.hy3-migration-') && name.endsWith('.bak'));
  assert.equal(backups.length, 1, '迁移前保留完整备份文件');
  assert.equal(fs.readFileSync(path.join(home, backups[0]), 'utf8'), beforeContent, '备份与迁移前内容逐字节一致');
  const after = JSON.parse(fs.readFileSync(store, 'utf8'));
  assert.equal(after.length, 2);
  assert.equal(after[0].id, legacy.id);
  assert.equal(after[0].enabled, legacy.enabled);
  assert.equal(after[0].schedule.type, legacy.schedule.type);
  assert.ok(automation.taskRunsWithoutHostPage(after[0]), '迁移后任务在独立应用可执行');
  assert.deepEqual(after[1], before[1], '签名不符的用户任务完全不动');
  assert.equal(fs.readdirSync(home).filter((name) => name.includes('migration.json')).length, 0, '不生成迁移标记文件');
  assert.equal(sandbox.migrateStandaloneHy3Tasks().skipped, true, '已升级任务不再匹配签名 重复调用自然跳过');
  assert.equal(fs.readdirSync(home).filter((name) => name.includes('.hy3-migration-') && name.endsWith('.bak')).length, 1, '重复调用不新增备份');
});

test('独立应用阻断任务保留启用停用开关与编辑复制删除批量操作', () => {
  const inject = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = inject.indexOf('      var WBS_AUTO_BLOCK_LABELS = {');
  const end = inject.indexOf('      function runProgressInfo(run) {', start);
  assert.ok(start > 0 && end > start, '状态标签必须可切片');
  const sandbox = { WDD_STANDALONE: true, WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => value };
  vm.createContext(sandbox);
  vm.runInContext(inject.slice(start, end) + '\nthis.taskStatusLabel = taskStatusLabel;\nthis.standaloneOpLabel = standaloneOpLabel;', sandbox);
  assert.equal(sandbox.taskStatusLabel({ enabled: false, standaloneRunnable: false }, null, false), '已停用', '已停用任务优先显示已停用');
  assert.equal(sandbox.taskStatusLabel({ enabled: true, standaloneRunnable: false }, null, false), '独立应用暂不支持', '无需 manualRunnable 前提');
  assert.equal(sandbox.standaloneOpLabel('dom.click'), '页面元素点击 dom.click', '阻断原因含可读中文与具体 op');
  const switchLine = inject.split('\n').find((line) => line.includes('data-auto-enabled=')) || '';
  assert.ok(switchLine.includes('data-auto-enabled=') && !switchLine.includes(' disabled'), '启用停用开关不被 disable');
  assert.ok(inject.includes('data-auto-edit=') && inject.includes('data-auto-copy=') && inject.includes('data-auto-delete=') && inject.includes('data-auto-select='), '编辑复制删除与批量选择保留可用');
});

test('独立应用能力子集与协议只保留云端安全 op 并采用免费模型优先口径', () => {
  const src = daemonSource();
  const automation = require('../../automation.js');
  const start = src.indexOf('// 独立模式只改运行时返回的能力子集');
  const end = src.indexOf('// 会话删除的唯一实现', start);
  assert.ok(start > 0 && end > start, '独立模式模板与能力辅助函数必须可切片');
  const sandbox = {
    STANDALONE_WINDOW: true, Date, String, Object, Array, Error, JSON,
    PROFILE: { id: 'workbuddy-cn', capabilities: { growthDaily: true } },
    blockingOpsForStandalone: automation.blockingOpsForStandalone,
    isStandaloneHy3KeepAliveTask: automation.isStandaloneHy3KeepAliveTask,
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) +
    '\nthis.standaloneCapabilityAllowed = standaloneCapabilityAllowed;' +
    '\nthis.standaloneCapabilityItem = standaloneCapabilityItem;' +
    '\nthis.standaloneProtocolText = standaloneProtocolText;' +
    '\nthis.standaloneRepairInfo = standaloneRepairInfo;', sandbox);
  assert.ok(!src.slice(start, end).includes('buildStandaloneCloudTemplate'), '不再提供独立应用新建云端任务模板');
  // 独立模式能力子集不含任何宿主页面与会话操作，协议收窄为云端发送口径
  const allowed = automation.CAPABILITIES.filter((item) => sandbox.standaloneCapabilityAllowed(item));
  const ids = allowed.map((item) => item.id);
  assert.ok(ids.includes('session.cloudCreate') && ids.includes('account.forEach') && ids.includes('account.status'), '保留独立安全能力');
  assert.ok(!ids.some((id) => /^(dom\.|session\.create|session\.send|session\.wait|notify\.afterAllTasks|event\.)/.test(id)), '剔除宿主页面与宿主会话能力');
  const forEach = allowed.find((item) => item.id === 'account.forEach');
  assert.equal(sandbox.standaloneCapabilityItem(forEach).example.switch, undefined, 'account.forEach 示例无 switch');
  const cloudCapability = sandbox.standaloneCapabilityItem(allowed.find((item) => item.id === 'session.cloudCreate'));
  assert.equal(Object.hasOwn(cloudCapability.example, 'model'), false, '云端发送示例不写死模型');
  assert.match(cloudCapability.descriptionZh, /免费额度/);
  for (const language of ['zh', 'en']) {
    const protocol = sandbox.standaloneProtocolText(language, allowed.map((item) => sandbox.standaloneCapabilityItem(item)));
    assert.ok(protocol.includes('session.cloudCreate'), '明确云端发送口径');
    assert.ok(language === 'zh' ? /免费额度/.test(protocol) : /free-quota/.test(protocol), '协议说明免费模型优先');
    assert.ok(!protocol.includes('hy3'), '协议不再要求 hy3');
    assert.doesNotMatch(protocol, /session\.create|session\.wait|dom\.click|switch:\s*true/);
  }
  const legacy = { ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy-keep-accounts-active-hy3-skip-active-today.json'), 'utf8')), updatedAt: 456 };
  const hy3Repair = sandbox.standaloneRepairInfo(legacy, automation.blockingOpsForStandalone(legacy));
  assert.equal(hy3Repair.upgradeable, true);
  assert.equal(hy3Repair.endpoint, '/api/automations/hy3-upgrade');
  assert.equal(Object.hasOwn(hy3Repair, 'templateEndpoint'), false, '不再返回新建云端任务模板地址');
  const domRepair = sandbox.standaloneRepairInfo({ steps: [{ op: 'dom.click' }] }, ['dom.click']);
  assert.equal(domRepair.upgradeable, false);
  assert.equal(domRepair.action, 'edit-task');
});

test('结束态逐账号结果归集四类并保留脱敏原因与云端会话 ID 且不写官方会话库或托盘气泡', () => {
  const src = daemonSource();
  const start = src.indexOf('// 逐账号失败原因脱敏');
  const end = src.indexOf('function startAutomationRun(', start);
  assert.ok(start > 0 && end > start, '结果归集函数必须可切片');
  const secret = 'Bearer SENSITIVE-CREDENTIAL-9f8e7d eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc';
  const sandbox = { String, Array, Map, Set, RegExp, Number };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.buildAutomationRunSummary = buildAutomationRunSummary;', sandbox);
  const run = {
    status: 'failed', failureReason: '部分账号 Buddy 操作失败 请查看运行记录',
    logs: [
      { message: '任务日志: 账号 u1 尚未领养 Buddy 跳过旅行 请先在官网同意领养协议并解锁' },
      { message: '任务日志: 账号 u2 已选择拥有的 Buddy' },
      { message: '任务日志: 账号 u2 当前旅行状态 traveling' },
      { message: '任务日志: 账号 u3 旅行礼物领取成功' },
      { message: '任务日志: 账号 u4 Buddy 查询或选择失败 HTTP 401 ' + secret },
      { message: '任务日志: 账号 182****8537 连续登录奖励检查失败 30 分钟内不再重试 登录身份过期' }, { message: '任务日志: 账号 182****8537 今天已检查过连续奖励 跳过' },
      { message: '[routine-send] 账号 u3 已发送 会话=conv-u3 模型=hy4.1-flash stopReason=end_turn' },
      { message: 'notify:toast:error' },
    ],
    progress: { failures: [{ account: 'u5', op: 'account.forEach', reason: '账号执行异常 ' + secret }], skips: [] },
  };
  const summary = sandbox.buildAutomationRunSummary(run);
  assert.equal(JSON.stringify(summary.success), JSON.stringify([{ account: 'u3', text: '旅行礼物领取成功' }]));
  assert.equal(JSON.stringify(summary.traveling), JSON.stringify([{ account: 'u2', text: '当前旅行状态 traveling' }]), '旅行中单独分类');
  assert.equal(JSON.stringify(summary.skipped.map((item) => [item.account, item.reason.includes('尚未领养 Buddy')])), JSON.stringify([['u1', true]]), '未领养 Buddy 带账号可定位');
  assert.equal(JSON.stringify(summary.failed.map((item) => item.account)), JSON.stringify(['u4', '182****8537', 'u5']), '失败与登录身份过期及异常兜底带账号'); assert.ok(summary.failed[1].reason.includes('登录身份过期'), '登录身份过期归失败且不被后续跳过覆盖'); assert.ok(!summary.skipped.some((item) => item.account === '182****8537'), '过期账号不因后续跳过日志丢失失败');
  assert.equal(JSON.stringify(summary.conversationIds), JSON.stringify([{ account: 'u3', id: 'conv-u3' }]), '云端会话 ID 归集到账号');
  const flat = JSON.stringify(summary);
  assert.ok(!flat.includes('SENSITIVE-CREDENTIAL') && !flat.includes('eyJhbGci'), '脱敏不含 token 与 JWT');
  assert.ok(!flat.includes('部分账号 Buddy 操作失败 请查看运行记录') && flat.length < 1200, '笼统 toast 不代替具体原因');
  for (const item of [...summary.failed, ...summary.skipped, ...summary.traveling, ...summary.success]) assert.ok(item.reason ? item.reason.length <= 120 : item.text.length <= 120, '原因限长 120');
  const pubStart = src.indexOf('function automationPublicRun(run) {'), pubEnd = src.indexOf('\n', pubStart);
  const pub = {}; vm.createContext(pub);
  vm.runInContext(src.slice(pubStart, pubEnd) + '\nthis.automationPublicRun = automationPublicRun;', pub);
  assert.equal(JSON.stringify(pub.automationPublicRun({ ...run, summary }).summary), JSON.stringify(summary), '公开运行记录输出 summary');
  assert.ok(src.includes('run.summary = buildAutomationRunSummary(run);'), '完成路径与进度更新收敛 summary');
  assert.ok(src.includes('run.summary ? [run.summary.success, run.summary.traveling, run.summary.skipped, run.summary.failed, run.summary.conversationIds] : null'), 'summary 纳入长轮询签名');
  assert.ok(!src.slice(start, end).includes('sessions') && !src.slice(start, end).includes('sqlite') && !src.slice(start, end).includes('notify'), '归集只读内存日志 不写官方库或气泡');
  const ui = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8');
  const uiSlice = ui.slice(ui.indexOf('      function runMaskAccount(value) {'), ui.indexOf('      function lastRunLabel(run) {'));
  assert.ok(uiSlice.includes('成功运行 ') && uiSlice.includes('runFailureReason') && uiSlice.includes('****'), '面板只消费成功数量与脱敏失败账号原因');
  assert.doesNotMatch(uiSlice, /跳过原因|正在旅行|跳过账号|成功账号|runResultReasonsHtml/, '面板不渲染跳过与旅行分组');
});

test('上次失败冷却期跳过本次检查只归跳过不计入失败原因', () => {
  const src = daemonSource();
  const start = src.indexOf('// 逐账号失败原因脱敏');
  const end = src.indexOf('function startAutomationRun(', start);
  const sandbox = { String, Array, Map, Set, RegExp, Number };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.automationResultCategory = automationResultCategory;\nthis.buildAutomationRunSummary = buildAutomationRunSummary;', sandbox);
  assert.equal(sandbox.automationResultCategory('上次签到失败未满 30 分钟 跳过本次检查'), 'skipped');
  assert.equal(sandbox.automationResultCategory('签到失败 30 分钟内不再重试 登录身份过期'), 'failed');
  const summary = sandbox.buildAutomationRunSummary({ logs: [
    { message: '任务日志: 账号 80423d 上次签到失败未满 30 分钟 跳过本次检查' },
    { message: '任务日志: 账号 80423e 上次连续奖励检查失败未满 30 分钟 跳过本次检查' },
  ] });
  assert.equal(summary.failed.length, 0, '冷却期跳过不产生失败原因卡片');
  assert.equal(JSON.stringify(summary.skipped.map((item) => item.account)), '["80423d","80423e"]', '冷却期跳过逐账号归集为跳过');
});
