'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { executeTask, validateTask } = require('../../automation.js');
const failure = require('../../automation-failure.js');
const scriptsDir = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');

function taskWithSteps(steps) {
  return validateTask({ schemaVersion: 3, id: 'failure-stage-test', name: '失败阶段测试', enabled: true, trigger: { type: 'manual' }, steps, onSuccess: [], onFailure: [] });
}

test('失败阶段按操作归类，内层阶段不被外层覆盖', () => {
  const expected = { 'session.create': 'prepare_session', 'session.send': 'prepare_session', 'session.wait': 'model_call', 'session.waitReply': 'model_call', 'logic.assert': 'execute_task', 'http.request': 'execute_task' };
  for (const [op, stage] of Object.entries(expected)) assert.equal(failure.stageForOperation(op), stage, op);
  assert.equal(failure.stageLabel('model_call'), '调用模型');
  const original = new Error('inner');
  failure.tagFailureStage(original, 'model_call');
  failure.tagFailureStage(original, 'execute_task');
  assert.equal(failure.failureStageOf(original), 'model_call');
  assert.equal(Object.keys(original).includes('automationStage'), false);
});

test('可读原因覆盖模型通道、无输出、网络、超时、429、401 与未知错误', () => {
  const cases = [
    [new Error('[ConversationProviderRouter] incomplete provider list'), {}, '模型通道返回不完整 请检查模型配置或稍后重试'],
    [new Error('Automation run finished without output'), { stage: 'execute_task' }, '任务执行完成但没有输出内容 请展开日志查看'],
    [new Error('账号的会话回复等待超时'), {}, /等待超时/],
    [new Error('未确认会话发送回执 请检查客户端 不会自动重发'), {}, /会话创建或发送失败/],
    [new Error('HTTP 429 Too Many Requests'), {}, /请求过于频繁/],
    [new Error('HTTP 401 Unauthorized'), {}, /登录状态失效/],
    [new Error('fetch failed ECONNRESET\nsecond line'), {}, /网络连接失败/],
    [new Error('Error: 第一行错误\n第二行细节'), {}, /第一行错误/],
    [{ message: '' }, { stage: 'prepare_session' }, '准备会话失败 请检查客户端后重试'],
  ];
  for (const [error, options, expected] of cases) {
    const actual = failure.readableFailureReason(error, options);
    if (expected instanceof RegExp) assert.match(actual, expected);
    else assert.equal(actual, expected);
  }
  assert.equal(failure.firstErrorLine('Error: 第一行错误\n第二行细节'), '第一行错误');
  assert.equal(failure.readableFailureReason({ message: '未知错误第一行\n第二行' }), '未知错误第一行');
  assert.equal(failure.failureStageOf({ message: '[ConversationProviderRouter] incomplete provider list' }), 'model_call');
});

test('executeTask 失败时标注阶段且不替换原始错误', async () => {
  const modelError = new Error('[ConversationProviderRouter] incomplete provider list');
  await assert.rejects(executeTask(taskWithSteps([{ op: 'logic.sequence', steps: [{ op: 'session.wait', receipt: 'x', timeoutMs: 1000 }] }]), { sessionAction: async () => { throw modelError; } }), (error) => error === modelError && error.automationStage === 'model_call');
  await assert.rejects(executeTask(taskWithSteps([{ op: 'session.create', message: '你好' }]), { sessionAction: async () => { throw new Error('未确认会话发送回执 请检查客户端 不会自动重发'); } }), (error) => error.automationStage === 'prepare_session');
  await assert.rejects(executeTask(taskWithSteps([{ op: 'logic.assert', condition: { left: false, operator: 'truthy' }, message: '条件不满足' }]), {}), (error) => error.automationStage === 'execute_task' && error.message === '条件不满足');
});

test('运行记录保留原始错误、失败阶段与可读原因', () => {
  const publicRun = daemonSource.match(/function automationPublicRun\(run\) \{[\s\S]*?\n\}/);
  assert.ok(publicRun, '缺少 automationPublicRun');
  for (const marker of ["error: run.error || ''", "failureStage: run.failureStage || ''", "failureReason: run.failureReason || ''"]) assert.ok(publicRun[0].includes(marker), '缺少字段 ' + marker);
  const catchAt = daemonSource.indexOf("run.error = String(error && error.message || error)");
  assert.ok(catchAt > 0, '找不到运行失败收尾');
  const catchBlock = daemonSource.slice(catchAt, catchAt + 1400);
  for (const re of [/automationFailure\.failureStageOf\(error, 'execute_task'\)/, /automationFailure\.readableFailureReason\(error, \{ stage: run\.failureStage \}\)/, /appendRunLog\(run\.error\)/]) assert.match(catchBlock, re);
  assert.match(daemonSource, /automationStateSignature[\s\S]{0,1400}run\.failureStage, run\.failureReason/);
});

test('自动化行展示失败阶段与可读原因，连续失败两次给出标记', () => {
  const start = injectSource.indexOf('      function failureStageLabel(stage) {');
  const end = injectSource.indexOf('      function selectedIds() {', start);
  assert.ok(start > 0 && end > start, '找不到失败展示辅助函数');
  const sandbox = { automationState: { runs: [] } };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__api = { failureStageLabel, runFailureInfo, consecutiveFailureCount };', sandbox);
  const api = sandbox.__api;
  const info = (run) => JSON.parse(JSON.stringify(api.runFailureInfo(run)));
  assert.deepEqual(info({ status: 'failed', failureStage: 'model_call', failureReason: '模型通道返回不完整 请检查模型配置或稍后重试' }), { stage: '调用模型', reason: '模型通道返回不完整 请检查模型配置或稍后重试' });
  assert.deepEqual(info({ status: 'failed', error: '第一行错误\n第二行细节' }), { stage: '', reason: '第一行错误' });
  assert.equal(api.runFailureInfo({ status: 'success', failureReason: '不应出现' }), null);
  sandbox.automationState.runs = [{ taskId: 'a', status: 'failed', startedAt: 300 }, { taskId: 'a', status: 'failed', startedAt: 200 }, { taskId: 'a', status: 'success', startedAt: 100 }, { taskId: 'b', status: 'failed', startedAt: 400 }];
  assert.equal(api.consecutiveFailureCount('a'), 2);
  assert.equal(api.consecutiveFailureCount('b'), 1);
  assert.match(injectSource, /class="wbs-auto-fail-chip"/);
  assert.match(injectSource, /streak >= 2/);
});
