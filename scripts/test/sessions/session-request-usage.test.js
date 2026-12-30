'use strict';
// 请求级真实用量：按 conversationRequestId 聚合会话 JSONL 的逐步用量与增量缓存。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readSessionRequestUsage, scanTokenWindow } = require('../../token-stats.js');

const root = path.join(__dirname, '..', '..', '..');
const readFile = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '');

function temporaryRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-request-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function step(requestId, seq, input, output, options = {}) {
  const { duration = 3000, ttft = 1000, type = 'function_call', timestamp = 1000 + seq } = options;
  return {
    type, id: 'rec-' + requestId + '-' + seq, timestamp,
    providerData: {
      conversationRequestId: requestId, messageId: options.messageId || (requestId + '-m' + seq), stepSeq: seq,
      model: 'deepseek-v4.1-flash', requestModelId: 'deepseek-v4.1-flash', requestModelName: 'DeepSeek-V4.1-Flash',
      usage: {
        inputTokens: input, outputTokens: output,
        inputTokensDetails: [{ cached_tokens: options.cached == null ? Math.min(input, 100) : options.cached }], outputTokensDetails: [{ reasoning_tokens: options.reasoning || 0 }],
      },
      rawUsage: { credit: options.credit || 0,
        model_calls: options.calls || [{ attempt_no: 1, duration_ms: duration, time_to_first_token_ms: ttft, output_tokens: output, result: options.result || 'success' }] },
    },
  };
}

function writeTranscript(base, project, sessionId, records, trailingNewline = true) {
  const dir = path.join(base, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, sessionId + '.jsonl');
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + (trailingNewline ? '\n' : ''), 'utf8');
  return file;
}

test('按请求汇总真实用量：去重、失败尝试不计、多请求互不判重', (t) => {
  const temp = temporaryRoot(t);
  writeTranscript(temp, 'demo', 'session-abc', [
    step('req-a', 1, 1000, 100, { duration: 2000, ttft: 1000, credit: 0.2, reasoning: 30 }),
    step('req-a', 2, 2000, 200, { duration: 4000, ttft: 1500, credit: 0.3, reasoning: 50 }),
    step('req-a', 2, 2000, 200, { duration: 4000, ttft: 1500, credit: 0.3, reasoning: 50 }),
    step('req-a', 3, 500, 20, { duration: 1000, ttft: 200, credit: 0.1, calls: [
      { attempt_no: 1, duration_ms: 99999, time_to_first_token_ms: 1, result: 'error' },
      { attempt_no: 2, duration_ms: 1000, time_to_first_token_ms: 200, result: 'success' },
    ] }),
    step('req-b', 1, 4000, 400, { type: 'message', duration: 3000, ttft: 1000, credit: 0.4 }),
  ]);
  const state = readSessionRequestUsage(temp, 'session-abc');
  assert.deepEqual([state.found, state.requests.length], [true, 2], '按 conversationRequestId 分请求，message 类型同样计入');
  const [first, second] = state.requests;
  assert.deepEqual(
    [first.requestId, first.calls, first.inputTokens, first.outputTokens, first.cacheRead, first.decodeMs, first.thinkingTokens, Math.round(first.credit * 100) / 100, first.modelName],
    ['req-a', 3, 3500, 320, 300, 4300, 80, 0.6, 'DeepSeek-V4.1-Flash']
  );
  assert.deepEqual([second.requestId, second.calls, state.total.calls, state.total.tokens, state.total.decodeMs], ['req-b', 1, 4, 8220, 6300]);

  const firstNoId = step('req-c', 1, 1000, 100), secondNoId = step('req-d', 1, 2000, 200);
  delete firstNoId.providerData.messageId; delete secondNoId.providerData.messageId;
  writeTranscript(temp, 'demo', 'session-seq', [firstNoId, secondNoId]);
  const noId = readSessionRequestUsage(temp, 'session-seq');
  assert.deepEqual([noId.requests.length, noId.total.calls, noId.total.inputTokens], [2, 2, 3000], '不同请求 stepSeq 同为 1 不判重');
});

test('增量读取只聚合新增步骤，半行挂起，重写或截断后缓存失效', (t) => {
  const temp = temporaryRoot(t);
  const file = writeTranscript(temp, 'demo', 'session-inc', [step('req-a', 1, 1000, 100, { duration: 2000, ttft: 1000 })]);
  assert.equal(readSessionRequestUsage(temp, 'session-inc').total.calls, 1);
  fs.appendFileSync(file, JSON.stringify(step('req-a', 2, 2000, 200, { duration: 3000, ttft: 1000 })) + '\n', 'utf8');
  let state = readSessionRequestUsage(temp, 'session-inc');
  assert.deepEqual([state.total.calls, state.total.inputTokens, state.total.decodeMs], [2, 3000, 3000], '旧步骤不重复计入');
  const line = JSON.stringify(step('req-a', 3, 3000, 300, { duration: 2500, ttft: 500 }));
  fs.appendFileSync(file, line.slice(0, 40), 'utf8');
  assert.equal(readSessionRequestUsage(temp, 'session-inc').total.calls, 2, '尾部半行不解析');
  fs.appendFileSync(file, line.slice(40) + '\n', 'utf8');
  state = readSessionRequestUsage(temp, 'session-inc');
  assert.deepEqual([state.total.calls, state.total.outputTokens], [3, 600]);

  fs.writeFileSync(file, [step('req-new', 1, 9000, 900), step('req-new', 2, 8000, 800)].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  state = readSessionRequestUsage(temp, 'session-inc');
  assert.deepEqual(state.requests.map((item) => item.requestId), ['req-new'], '重写后不混入旧请求');
  assert.deepEqual([state.total.calls, state.total.inputTokens], [2, 17000]);
  fs.writeFileSync(file, JSON.stringify(step('req-short', 1, 500, 50)) + '\n', 'utf8');
  state = readSessionRequestUsage(temp, 'session-inc');
  assert.deepEqual([state.requests.map((item) => item.requestId), state.total.calls], [['req-short'], 1], '截断后缓存重置');
});

test('窗口扫描按 mtime 与大小缓存，文件变更或删除后失效', (t) => {
  const temp = temporaryRoot(t);
  const dir = path.join(temp, 'projects', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session-window.jsonl');
  const now = Date.now();
  const line = (input) => JSON.stringify({
    type: 'message', id: 'msg-' + input, sessionId: 'session-window', timestamp: now - 1000, model: 'deepseek-v4.1-flash',
    message: { role: 'assistant', usage: { input_tokens: input, output_tokens: 0 } },
  });
  fs.writeFileSync(file, line(100) + '\n', 'utf8');
  const options = { from: now - 3600000, to: now + 1000, now, accountOptions: [{ uid: 'account-a' }], sessionAccounts: { 'session-window': 'account-a' } };
  assert.equal(scanTokenWindow(temp, options).total, 100);
  assert.equal(scanTokenWindow(temp, options).total, 100, '未变化直接复用缓存');
  fs.writeFileSync(file, line(100) + '\n' + line(200) + '\n', 'utf8');
  assert.equal(scanTokenWindow(temp, options).total, 300, '文件变更后重新解析');
  fs.rmSync(file);
  assert.equal(scanTokenWindow(temp, options).total, 0, '文件删除后不返回旧记录');
});

test('多项目取最新文件，非法标识与缺失目录返回空摘要，读取失败不崩溃', (t) => {
  const temp = temporaryRoot(t);
  const old = writeTranscript(temp, 'old', 'session-abc', [step('req-old', 1, 100, 10)]);
  writeTranscript(temp, 'fresh', 'session-abc', [step('req-new', 1, 5000, 500, { duration: 2000, ttft: 1000 })]);
  const past = new Date(Date.now() - 60000); fs.utimesSync(old, past, past);
  assert.equal(readSessionRequestUsage(temp, 'session-abc').requests[0].requestId, 'req-new', '取 mtime 最新的会话文件');
  assert.deepEqual([readSessionRequestUsage(temp, '../x').found, readSessionRequestUsage(temp, '').found], [false, false]);
  assert.equal(readSessionRequestUsage(path.join(temp, 'missing'), 'session-abc').total.calls, 0);

  writeTranscript(temp, 'demo', 'session-open-fail', [step('req-a', 1, 1000, 100)]);
  const originalOpenSync = fs.openSync;
  fs.openSync = function patchedOpenSync(target) {
    if (String(target).includes('session-open-fail')) { const error = new Error('simulated open failure'); error.code = 'EIO'; throw error; }
    return originalOpenSync.apply(fs, arguments);
  };
  let state;
  try { state = readSessionRequestUsage(temp, 'session-open-fail'); } finally { fs.openSync = originalOpenSync; }
  assert.deepEqual([state.found, state.requests, state.total.calls, state.total.tokens], [false, [], 0, 0]);
});

test('守护进程下发请求级用量，注入脚本保存使用', () => {
  assert.match(readFile('scripts/daemon.js'), /requestUsage \}\);/);
  assert.match(readFile('scripts/inject.js'), /conversationUsage\.requestUsage = result && result\.requestUsage/);
});
