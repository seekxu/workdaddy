'use strict';

// 独立模式阻断能力判定与通知契约。
const assert = require('node:assert/strict');
const test = require('node:test');
const automation = require('../../automation.js');
const { normalizeToastOptions } = require('../../toast-options.js');

automation.configureAutomationRuntime({ version: 'test', profileId: 'workbuddy-cn', platform: process.platform });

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
  assert.doesNotThrow(() => makeTask([{ op: 'session.cloudCreate', message: '1+1=', model: 'deepseek-v4.1-flash', timeoutMs: 90000 }]));
  assert.throws(() => makeTask([{ op: 'logic.retry', steps: [{ op: 'session.cloudCreate', message: '1+1=' }] }]), /retry/);
  assert.throws(() => makeTask([{ op: 'logic.waitUntil', steps: [{ op: 'session.cloudCreate', message: '1+1=' }] }]), /waitUntil/);
});
