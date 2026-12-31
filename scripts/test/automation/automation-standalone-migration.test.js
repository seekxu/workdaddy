'use strict';

// 独立模式阻断能力判定、通知契约与 hy3 保活任务保守迁移。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const automation = require('../../automation.js');
const { normalizeToastOptions } = require('../../toast-options.js');

automation.configureAutomationRuntime({ version: 'test', profileId: 'workbuddy-cn', platform: process.platform });
const legacyFixture = path.join(__dirname, '..', 'fixtures', 'legacy-keep-accounts-active-hy3-skip-active-today.json');
const readLegacy = () => JSON.parse(fs.readFileSync(legacyFixture, 'utf8').replace(/^\uFEFF/, ''));

function makeTask(steps, extra = {}) {
  return automation.validateTask({
    schemaVersion: 3,
    id: 'standalone-test',
    name: '独立模式测试',
    enabled: true,
    trigger: { type: 'manual' },
    steps,
    onSuccess: [],
    onFailure: [],
    ...extra,
  });
}

test('blockingOpsForStandalone 遍历主步骤与成功失败分支 去重排序并标出账号切换', () => {
  const { blockingOpsForStandalone, taskRunsWithoutHostPage } = automation;
  assert.deepEqual(blockingOpsForStandalone(null), []);
  assert.equal(taskRunsWithoutHostPage(null), false);
  assert.deepEqual(blockingOpsForStandalone({ steps: [{ op: 'notify.toast' }, { op: 'notify.dismiss', id: 'x' }] }), []);
  assert.deepEqual(blockingOpsForStandalone({
    steps: [{ op: 'account.forEach', switch: true, steps: [{ op: 'dom.click' }] }],
    onSuccess: [{ op: 'session.create', message: '1+1=' }],
    onFailure: [{ op: 'dom.click' }, { op: 'account.forEach', switchAccounts: true, steps: [] }],
  }), ['account.forEach.switch', 'dom.click', 'session.create']);
  assert.equal(taskRunsWithoutHostPage({ steps: [{ op: 'account.forEach', switchAccounts: true, steps: [] }] }), false);
  assert.equal(taskRunsWithoutHostPage({ steps: [{ op: 'notify.toast' }, { op: 'http.requestAsAccount', url: 'https://www.workbuddy.cn/api' }] }), true);
});

test('notify.dismiss 只接受 id 并以单参数调用 dismissToast', async () => {
  assert.deepEqual(normalizeToastOptions({ op: 'notify.dismiss', id: 'progress' }, true), { id: 'progress' });
  assert.throws(() => normalizeToastOptions({ id: 'bad id' }, false), /通知 id 格式无效/);
  assert.throws(() => normalizeToastOptions({ id: 'progress', duration: 1000 }, true), /关闭通知只接受 id/);
  assert.throws(() => makeTask([{ op: 'notify.dismiss' }]), /关闭通知需要 id/);
  const dismissed = [];
  const toasts = [];
  const task = makeTask([
    { op: 'notify.toast', id: 'progress', level: 'loading', message: '正在处理' },
    { op: 'notify.dismiss', id: 'progress' },
  ]);
  const run = await automation.executeTask(task, {
    notifyToast: async (level, message, detail) => {
      toasts.push([level, message, detail]);
      return { ok: true, id: detail.id };
    },
    dismissToast: async (...args) => {
      dismissed.push(args);
      return { ok: true };
    },
  });
  assert.equal(run.ok, true);
  assert.deepEqual(toasts, [['loading', '正在处理', { id: 'progress', level: 'loading' }]]);
  assert.deepEqual(dismissed, [['progress']], 'dismissToast 约定为单参数 id');
});

test('session.cloudCreate 拒绝 cwd 与 workspace 并保留 retry 和 waitUntil 发送限制', () => {
  for (const extra of [{ cwd: '/tmp/project' }, { workspace: 'project' }, { cwd: '', workspace: '' }]) {
    assert.throws(() => makeTask([{ op: 'session.cloudCreate', message: '1+1=', ...extra }]), /不支持指定工作目录或工作区/);
  }
  assert.doesNotThrow(() => makeTask([{ op: 'session.cloudCreate', message: '1+1=', model: 'hy3', timeoutMs: 90000 }]));
  assert.throws(() => makeTask([{ op: 'logic.retry', steps: [{ op: 'session.cloudCreate', message: '1+1=' }] }]), /retry/);
  assert.throws(() => makeTask([{ op: 'logic.waitUntil', steps: [{ op: 'session.cloudCreate', message: '1+1=' }] }]), /waitUntil/);
});

test('hy3 保活任务严格匹配时保守迁移为云端发送 保留定时账号范围与变量定义', () => {
  const legacy = readLegacy();
  const custom = {
    ...legacy,
    id: 'retry-0540',
    name: '自建保活重试',
    description: '自建保活任务描述',
    schedule: { type: 'weekly', days: [1, 3], time: '05:40' },
    trigger: { type: 'manual' },
    enabled: false,
    variables: { retryLimit: 2 },
    steps: JSON.parse(JSON.stringify(legacy.steps)),
  };
  custom.steps[1].accounts = ['u1', 'u2'];
  custom.steps[1].condition = { left: '{{vars.shouldSend}}', operator: 'truthy' };
  const other = makeTask([{ op: 'log.write', message: '普通任务' }], { id: 'plain-task' });
  const before = JSON.stringify([custom, other]);

  assert.equal(automation.isStandaloneHy3KeepAliveTask(custom), true);
  assert.deepEqual(automation.blockingOpsForStandalone(custom), ['account.forEach.switch', 'session.create', 'session.wait']);
  const result = automation.migrateHy3TasksForStandalone([custom, other]);
  assert.equal(JSON.stringify([custom, other]), before, '纯函数不修改入参');
  assert.deepEqual(result.migrated, ['retry-0540']);
  assert.equal(result.tasks.length, 2);

  const migrated = result.tasks[0];
  assert.deepEqual(result.tasks[1], other, '非匹配任务原样深拷贝返回');
  assert.equal(automation.isStandaloneHy3KeepAliveTask(migrated), false, '迁移后幂等');
  assert.equal(automation.taskRunsWithoutHostPage(migrated), true);
  assert.deepEqual(
    [migrated.id, migrated.name, migrated.description, migrated.schedule, migrated.trigger, migrated.enabled, migrated.variables],
    [custom.id, custom.name, custom.description, custom.schedule, custom.trigger, custom.enabled, custom.variables],
  );
  assert.deepEqual(migrated.steps[1].accounts, ['u1', 'u2']);
  assert.deepEqual(migrated.steps[1].prepare, custom.steps[1].prepare);
  assert.deepEqual(migrated.steps[1].condition, custom.steps[1].condition);
  assert.equal(migrated.steps[1].switch, false);
  assert.equal(Object.hasOwn(migrated.steps[1], 'switchAccounts'), false);
  const catchSteps = migrated.steps[1].steps[0].steps;
  assert.equal(catchSteps.length, 2, 'session.create 与 session.wait 合并为一个步骤');
  assert.deepEqual(catchSteps[1], { op: 'session.cloudCreate', message: '1+1=', model: 'auto', timeoutMs: 90000, saveAs: 'receipt' });
  assert.equal(JSON.stringify(migrated.steps).includes('session.create'), false);
  assert.equal(JSON.stringify(migrated.steps).includes('session.wait'), false);
  assert.doesNotThrow(() => automation.validateTask(migrated, 'workbuddy-cn'), '迁移结果通过任务校验');

  const single = automation.migrateHy3TasksForStandalone(custom);
  assert.equal(Array.isArray(single.tasks), false, '单任务入参返回单任务');
  assert.deepEqual(single.migrated, ['retry-0540']);
  assert.deepEqual(single.tasks, migrated);
});

test('签名不符的保活任务一律原样返回', () => {
  const legacy = readLegacy();
  const variants = [
    { ...legacy, steps: JSON.parse(JSON.stringify(legacy.steps)).map((step, index) => index === 1 ? { ...step, steps: [{ op: 'logic.catch', steps: [{ op: 'session.create', message: '1+1=', model: 'hy3' }] }] } : step) },
    { ...legacy, steps: JSON.parse(JSON.stringify(legacy.steps)).map((step, index) => index === 1 ? { ...step, steps: [{ op: 'logic.catch', steps: [{ op: 'session.create', message: '1+1=', model: 'deepseek-v4.1-flash' }, { op: 'session.wait', timeoutMs: 90000 }] }] } : step) },
    { ...legacy, steps: JSON.parse(JSON.stringify(legacy.steps)).map((step, index) => index === 1 ? { ...step, steps: [{ op: 'logic.catch', steps: [{ op: 'session.create', message: '你好', model: 'hy3' }, { op: 'session.wait', timeoutMs: 90000 }] }] } : step) },
    { ...legacy, steps: JSON.parse(JSON.stringify(legacy.steps)).map((step, index) => index === 1 ? { ...step, switch: false, steps: [{ op: 'logic.catch', steps: [{ op: 'session.create', message: '1+1=', model: 'hy3' }, { op: 'session.wait', timeoutMs: 90000 }] }] } : step) },
    { ...legacy, onFailure: [{ op: 'dom.click', locator: '#x' }] },
    { ...legacy, steps: [{ op: 'account.forEach', switch: true, steps: [{ op: 'session.cloudCreate', message: '1+1=' }] }] },
  ];
  for (const task of variants) {
    assert.equal(automation.isStandaloneHy3KeepAliveTask(task), false);
  }
  const result = automation.migrateHy3TasksForStandalone(variants);
  assert.deepEqual(result.migrated, []);
  assert.deepEqual(result.tasks, variants);
});
