'use strict';
// 自动化安全行为：限流过期兜底、waitUntil 限制、能力校验与内置任务安装/清理。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCreditUsageStore } = require('../../credit-usage-store.js');
const automation = require('../../automation.js');
const { PROFILES } = require('../../profiles.js');
const { validateTask, reAdmitBuiltinTask, capabilityText, CAPABILITIES, installBuiltinTask, removeUnlistedBuiltinTasks } = automation;
const builtinDir = path.join(__dirname, '..', '..', 'builtin', 'automations');
const readPreset = (name) => JSON.parse(fs.readFileSync(path.join(builtinDir, name), 'utf8').replace(/^\uFEFF/, ''));

function tempDir(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('reset_at 为 NULL 的限流记录按观察时间兜底过期，徽标可恢复健康', async (t) => {
  const root = tempDir(t, 'workdaddy-rate-limit-');
  const store = createCreditUsageStore({ dbPath: path.join(root, 'usage.db'), profileId: 'workbuddy-cn' });
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const stale = now - 6 * 60 * 60 * 1000 - 1000;
  const base = { modelName: '', source: 'test', reasonCode: 6004, uid: 'account-a' };
  await store.saveModelRateLimit({ ...base, modelId: 'stale-null', resetAt: null, observedAt: stale });
  await store.saveModelRateLimit({ ...base, modelId: 'fresh-null', resetAt: null, observedAt: now - 60 * 1000 });
  await store.saveModelRateLimit({ ...base, modelId: 'future', resetAt: now + 3600 * 1000, observedAt: now - 60 * 1000 });
  await store.saveModelRateLimit({ ...base, modelId: 'expired', resetAt: now - 1000, observedAt: now - 60 * 1000 });
  await store.saveModelRateLimit({ ...base, uid: 'account-b', modelId: 'other-stale-null', observedAt: stale });
  const limits = await store.listModelRateLimits(['account-a'], now);
  assert.deepEqual(limits['account-a'].map((record) => record.modelId).sort(), ['fresh-null', 'future']);
  const other = await store.listModelRateLimits(['account-b'], now - 2 * 60 * 60 * 1000);
  assert.deepEqual(other['account-b'].map((record) => record.modelId), ['other-stale-null'], '未被查询的账号不参与清理');
  await store.saveModelRateLimit({ ...base, uid: 'account-c', modelId: 'only-stale-null', observedAt: stale });
  assert.equal((await store.listModelRateLimits(['account-c'], now))['account-c'], undefined, '全部过期不再返回');
});
test('waitUntil 内的会话来发送/创建任务被校验拒绝', () => {
  const makeTask = (steps) => ({
    schemaVersion: 3, id: 'wait-until-safety', name: '等待条件安全测试', enabled: true, trigger: { type: 'manual' },
    steps: [{ op: 'logic.waitUntil', timeoutMs: 1000, intervalMs: 100, steps, condition: { left: '{{vars.ready}}', operator: 'truthy' } }],
    onSuccess: [], onFailure: [],
  });
  assert.throws(() => validateTask(makeTask([{ op: 'session.send', message: 'hi' }])), /waitUntil/);
  assert.throws(() => validateTask(makeTask([{ op: 'session.create' }])), /waitUntil/);
  assert.throws(() => validateTask(makeTask([{ op: 'session.sendCurrent', message: 'hi' }])), /waitUntil/);
  assert.throws(() => validateTask(makeTask([{ op: 'session.cloudCreate', message: '1+1=' }])), /waitUntil/);
  assert.doesNotThrow(() => validateTask(makeTask([{ op: 'vars.set', key: 'ready', value: true }])));
});
test('内置任务默认开启，升级采用新定时并按产品改写请求域名与清理旧副本', (t) => {
  const root = tempDir(t, 'workdaddy-builtin-');
  const file = path.join(builtinDir, 'buddy-travel.json');
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-cn']).status, 'installed');
  const storeFile = path.join(root, 'automations.json');
  const read = () => JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  let task = read().find((item) => item.id === 'daily-growth-and-buddy');
  assert.deepEqual([task.enabled, task.schedule.minutes], [true, 60]);
  assert.match(JSON.stringify(task.steps), /https:\/\/www\.workbuddy\.cn\/activity\/growth\/buddy\/info/);
  task.schedule = { type: 'interval', minutes: 10 };
  fs.writeFileSync(storeFile, JSON.stringify(read()));
  const markerFile = path.join(root, 'automation-builtins.json');
  const markers = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  markers['daily-growth-and-buddy'].revision = 1;
  fs.writeFileSync(markerFile, JSON.stringify(markers));
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-cn']).status, 'upgraded');
  task = read().find((item) => item.id === 'daily-growth-and-buddy');
  assert.deepEqual([task.schedule.minutes, task.enabled], [60, true], '升级采用新定时');
  const cnRoot = tempDir(t, 'workdaddy-builtin-cn-');
  assert.equal(installBuiltinTask(cnRoot, file, PROFILES['codebuddy-cn']).status, 'installed');
  const cnTask = JSON.parse(fs.readFileSync(path.join(cnRoot, 'automations.json'), 'utf8')).find((item) => item.id === 'daily-growth-and-buddy');
  assert.match(JSON.stringify(cnTask.steps), /https:\/\/www\.codebuddy\.cn\/activity\/growth\/buddy\/info/);
  for (const name of fs.readdirSync(builtinDir)) assert.equal(readPreset(name).enabled, true, name + ' 必须默认开启');
});
test('按预设名单清理旧版内置任务，用户任务与接管条目保留且幂等', (t) => {
  const root = tempDir(t, 'workdaddy-builtin-legacy-');
  const storeFile = path.join(root, 'automations.json');
  fs.writeFileSync(storeFile, JSON.stringify([
    { id: 'daily-account-checkin', name: '当前内置', schemaVersion: 3, enabled: true, steps: [] },
    { id: 'activity-close', name: '旧版关闭弹窗', schemaVersion: 3, enabled: false, steps: [] },
    { id: 'my-own-task', name: '用户自建', schemaVersion: 3, enabled: true, steps: [] },
    { id: 'adopted-task', name: '用户接管的内置', schemaVersion: 3, enabled: true, steps: [] },
  ]));
  fs.writeFileSync(path.join(root, 'automation-builtins.json'), JSON.stringify({
    'daily-account-checkin': { managed: true, revision: 2 },
    'activity-close': { managed: true, revision: 1 },
    'adopted-task': { managed: false },
  }));
  assert.deepEqual(removeUnlistedBuiltinTasks(root, ['daily-account-checkin']), ['activity-close']);
  assert.deepEqual(JSON.parse(fs.readFileSync(storeFile, 'utf8')).map((task) => task.id).sort(),
    ['adopted-task', 'daily-account-checkin', 'my-own-task']);
  assert.deepEqual(removeUnlistedBuiltinTasks(root, ['daily-account-checkin']), [], '清理是幂等的');
});
test('连续登录奖励任务结构合法，只装有两个国产产品，带每日闸门与请求冷却', () => {
  const streak = readPreset('daily-growth-streak-claim.json');
  assert.deepEqual([streak.id, streak.name, streak.enabled, streak.schemaVersion, streak.schedule.minutes],
    ['daily-growth-streak-claim', '每日领取连续登录奖励', true, 2, 60]);
  assert.equal(streak.trigger.type, 'clientLoaded');
  assert.deepEqual(streak.trigger.types, ['clientLoaded', 'panelOpened']);
  assert.equal(streak.trigger.oncePerNavigation, true);
  assert.doesNotThrow(() => validateTask(streak));
  const raw = JSON.stringify(streak);
  assert.match(raw, /https:\/\/www\.workbuddy\.cn\/activity\/growth\/streak/);
  assert.match(raw, /https:\/\/www\.workbuddy\.cn\/activity\/growth\/redeem/);
  for (const tier of ['7d', '14d', '28d']) assert.match(raw, new RegExp(`tier_${tier}_status`));
  assert.match(raw, /"key":"growthStreakClaimDay"|"key": "growthStreakClaimDay"/);
  assert.match(raw, /"scope":"account"|"scope": "account"/);
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['workbuddy-cn']),
    ['buddy-travel.json', 'daily-account-checkin.json', 'daily-growth-streak-claim.json', 'keep-accounts-active-hy3-skip-active-today.json']);
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['codebuddy-cn']), automation.builtinAutomationPresetFiles(PROFILES['workbuddy-cn']));
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['workbuddy-ai']), ['daily-account-checkin.json']);
  assert.deepEqual(automation.builtinAutomationPresetFiles(PROFILES['codebuddy-intl']), []);

  for (const [name, gateKey, retryKey] of [
    ['daily-account-checkin.json', '{{runtime.time.localDate}}', '{{vars.checkinRetryAt}}'],
    ['daily-growth-streak-claim.json', '{{runtime.time.localDate}}', '{{vars.growthStreakRetryAt}}'],
  ]) {
    const preset = readPreset(name);
    assert.doesNotThrow(() => validateTask(preset));
    const gate = preset.steps[0].steps[1];
    assert.equal(gate.condition.right, gateKey, name + ' 必须先过每日闸门');
    const retryGate = gate.then[1];
    assert.deepEqual([retryGate.condition.operator, retryGate.condition.right], ['lt', retryKey], name + ' 失败走 30 分钟冷却');
    const attempt = retryGate.else.find((step) => step.op === 'logic.catch');
    const stateKey = name.startsWith('daily-growth') ? 'growthStreakRetryAt' : 'checkinRetryAt';
    assert.ok(attempt.onError.some((step) => step.op === 'state.set' && step.key === stateKey));
    assert.deepEqual(attempt.onError.find((step) => step.op === 'value.number').values, ['{{runtime.time.epochMs}}', 1800000]);
  }
  const travel = readPreset('buddy-travel.json');
  assert.equal(travel.schedule.minutes, 60);
  assert.doesNotThrow(() => validateTask(travel));
  const pollGate = travel.steps[0].steps[1].then[1];
  assert.deepEqual([pollGate.condition.operator, pollGate.condition.right], ['lt', '{{vars.catNextCheckAt}}'], '旅行中限制轮询频率');
  assert.ok(pollGate.else.some((step) => step.op === 'state.set' && step.key === 'catNextCheckAt'));
  assert.deepEqual(pollGate.else.find((step) => step.op === 'value.number').values, ['{{runtime.time.epochMs}}', 3300000]);
});
test('WorkBuddy AI 首次分发每日签到模板时越过旧清场标记装上', (t) => {
  const root = tempDir(t, 'workdaddy-builtin-ai-');
  const file = path.join(builtinDir, 'daily-account-checkin.json');
  fs.writeFileSync(path.join(root, 'automation-builtins.json'), JSON.stringify({
    'daily-account-checkin': { managed: true, revision: 3, contentHash: 'old' },
  }));
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-ai']).status, 'skipped', '没有重新接纳会被旧标记挡住');
  assert.equal(reAdmitBuiltinTask(root, 'daily-account-checkin'), true, '任务本体不存在时清掉旧标记');
  assert.equal(installBuiltinTask(root, file, PROFILES['workbuddy-ai']).status, 'installed');
  const task = JSON.parse(fs.readFileSync(path.join(root, 'automations.json'), 'utf8')).find((item) => item.id === 'daily-account-checkin');
  assert.equal(task.enabled, true, '签到模板装上后默认开启');
  assert.equal(reAdmitBuiltinTask(root, 'daily-account-checkin'), false, '任务已存在时不得动标记');
});
test('CodeDaddy 拒绝为 session.create 指定工作目录，协议文案按产品如实说明', () => {
  const task = (step, wrapper) => ({
    schemaVersion: 3, id: 'cwd-capability', name: '工作目录能力校验', enabled: true, trigger: { type: 'manual' },
    steps: [wrapper ? { op: wrapper, steps: [{ op: 'session.create', message: '你好', ...step }] } : { op: 'session.create', message: '你好', ...step }],
    onSuccess: [], onFailure: [],
  });
  assert.doesNotThrow(() => validateTask(task({ cwd: '/tmp/project' })));
  assert.doesNotThrow(() => validateTask(task({ workspace: 'project' }), 'workbuddy-ai'));
  for (const profileId of ['codebuddy-cn', 'codebuddy-intl']) {
    for (const step of [{ cwd: '/tmp/project' }, { workspace: 'project' }, { cwd: '' }, { cwd: '/tmp/project', workspace: 'project' }]) {
      assert.throws(() => validateTask(task(step), profileId), /不支持为自动化新会话指定工作目录或工作区/);
    }
    assert.throws(() => validateTask(task({ cwd: '/tmp/project' }, 'logic.sequence'), profileId), /不支持为自动化新会话指定工作目录或工作区/);
    assert.doesNotThrow(() => validateTask(task({}), profileId), '不指定目录的 session.create 仍然可用');
  }
  const zhCn = capabilityText('zh', 'codebuddy-cn');
  assert.match(zhCn, /不支持为 session\.create 指定 cwd 或 workspace/);
  assert.doesNotMatch(zhCn, /"cwd": "\/Users\/me\/project"/);
  const enIntl = capabilityText('en', 'codebuddy-intl');
  assert.match(enIntl, /does not support cwd or workspace/);
  assert.doesNotMatch(enIntl, /"cwd": "\/Users\/me\/project"/);
  assert.match(capabilityText('zh', 'workbuddy-cn'), /"cwd": "\/Users\/me\/project"/);
  assert.ok(CAPABILITIES.find((entry) => entry.id === 'session.create').example.cwd, '能力清单示例保留 cwd');
});
test('国际版协议按能力矩阵裁剪：WorkBuddy AI 保留签到，CodeDaddy 国际版不宣称签到与成长', () => {
  const task = (steps) => ({
    schemaVersion: 3, id: 'capability-gate-test', name: '能力门禁测试', enabled: true, trigger: { type: 'manual' }, steps, onSuccess: [], onFailure: [],
  });
  const ai = 'workbuddy-ai';
  assert.doesNotThrow(() => validateTask(task([{ op: 'account.checkin' }]), ai));
  assert.doesNotThrow(() => validateTask(task([{ op: 'account.status', fields: ['checkin.today'] }]), ai));
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.today'] }]), ai), /当前客户端不支持成长活跃查询/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.streak'] }]), ai), /当前客户端不支持成长活跃查询/);
  for (const lang of ['zh', 'en']) assert.doesNotMatch(capabilityText(lang, ai), /activity\.today|activity\.streak/);
  assert.deepEqual(automation.accountStatusCapability(ai).example.fields, ['checkin.today']);
  assert.match(automation.agentExamples(ai)[0].titleZh, /积分/);
  assert.doesNotMatch(JSON.stringify(automation.agentExamples(ai)), /活跃天数|连续活跃|activity streak|active days/i);

  const intl = 'codebuddy-intl';
  assert.throws(() => validateTask(task([{ op: 'account.checkin' }]), intl), /当前客户端不支持账号签到/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['checkin.today'] }]), intl), /当前客户端不支持账号签到/);
  assert.throws(() => validateTask(task([{ op: 'account.status', fields: ['activity.today'] }]), intl), /当前客户端不支持成长活跃查询/);
  assert.doesNotThrow(() => validateTask(task([{ op: 'account.status', fields: ['credits'] }]), intl));
  for (const lang of ['zh', 'en']) {
    const text = capabilityText(lang, intl);
    assert.doesNotMatch(text, /account\.checkin/);
    assert.doesNotMatch(text, /checkin\.today|activity\.today|activity\.streak/);
  }
  assert.deepEqual(automation.accountStatusCapability(intl).example.fields, ['credits']);
  assert.match(automation.agentExamples(intl)[0].titleZh, /积分/);
  assert.doesNotMatch(JSON.stringify(automation.agentExamples(intl)), /活跃天数|连续活跃|activity streak|active days/i);

  for (const profileId of ['workbuddy-cn', 'codebuddy-cn']) {
    assert.doesNotThrow(() => validateTask(task([{ op: 'account.checkin' }]), profileId));
    assert.doesNotThrow(() => validateTask(task([{ op: 'account.status', fields: ['checkin.today', 'activity.today'] }]), profileId));
    assert.match(capabilityText('zh', profileId), /账号状态字段 checkin\.today activity\.today activity\.streak credits/);
    assert.match(automation.agentExamples(profileId)[0].titleZh, /活跃天数/);
  }
});

test('内置任务保留：界面隐藏删除入口 批量选择跳过 服务端也拒绝删除', () => {
  const scriptsDir = path.join(__dirname, '..', '..');
  const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
  const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const daemonSlice = (from, to) => {
    const start = daemonSource.indexOf(from);
    const end = daemonSource.indexOf(to, start + from.length);
    assert.ok(start > 0 && end > start, `找不到 daemon 片段: ${from}`);
    return daemonSource.slice(start, end);
  };
  const bulk = daemonSlice("if (req.method === 'POST' && p === '/api/automations/bulk')", "if (req.method === 'POST' && p === '/api/delete')");
  assert.match(bulk, /action === 'delete'[\s\S]{0,500}readBuiltinAutomationMarkers\(\)[\s\S]{0,500}内置任务由程序维护 不能删除/, '批量删除接口必须拒绝 managed 内置任务');

  assert.match(injectSource, /function selectableAutomationTasks\(\)[\s\S]{0,200}!wbsIsBuiltinAutomation\(task\)/);
  assert.match(injectSource, /automationState\.batchMode && !builtin \? '<label class="wbs-auto-check"/, '批量模式不给内置任务勾选框');
  assert.match(injectSource, /\(builtin \? '' : '<button type="button" class="wbs-auto-icon danger" data-auto-delete=/, '内置任务不渲染单条删除按钮');
  assert.match(injectSource, /data-auto-delete[\s\S]{0,500}wbsIsBuiltinAutomation\(task\)[\s\S]{0,120}不能删除/, '删除入口仍保留前端防御');
});
