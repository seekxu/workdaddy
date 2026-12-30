'use strict';

// 子智能体用量：按运行目录聚合、去重、缓存与非法输入兜底。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readSessionSubagentUsage } = require('../../token-stats.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-subagent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRun(temp, project, sessionId, name, records) {
  const dir = path.join(temp, 'projects', project, sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
  return dir;
}

function usageRecord(timestamp, input, output, credit, requestId, stepSeq = 0) {
  return {
    type: 'function_call', timestamp,
    _meta: { baggage: `workbuddy.client_send_time=${timestamp},codebuddy.conversation_request_id=${requestId}` },
    providerData: {
      model: 'deepseek-v4.1-flash', requestModelId: 'deepseek-v4.1-flash', requestModelName: 'DeepSeek-V4.1-Flash', stepSeq,
      rawUsage: { credit, model_calls: [
        { attempt_no: 1, duration_ms: 1500, time_to_first_token_ms: 500, output_tokens: output, result: 'success' },
        { attempt_no: 2, duration_ms: 900, time_to_first_token_ms: 100, output_tokens: 0, result: 'error' },
      ] },
    },
    message: { usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: Math.min(input, 500) } },
  };
}

test('子智能体用量按运行目录聚合 Token、调用次数与解码时长', (t) => {
  const temp = tempDir(t);
  writeRun(temp, 'demo', 'session-1', 'agent-a.jsonl', [
    { type: 'session-meta', timestamp: 1000 },
    usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
    {
      type: 'message', timestamp: 1200, _meta: { baggage: 'codebuddy.conversation_request_id=req-1' },
      providerData: {
        model: 'deepseek-v4.1-flash', requestModelId: 'deepseek-v4.1-flash', requestModelName: 'DeepSeek-V4.1-Flash', stepSeq: 2,
        rawUsage: { credit: 0.2, model_calls: [{ attempt_no: 1, duration_ms: 1500, time_to_first_token_ms: 500, output_tokens: 300, result: 'success' }] },
      },
      message: { usage: { input_tokens: 3000, output_tokens: 300, cache_read_input_tokens: 500 } },
    },
  ]);
  writeRun(temp, 'demo', 'session-1', 'agent-b.jsonl', [usageRecord(1300, 500, 50, 0.1, 'req-2', 1)]);
  const state = readSessionSubagentUsage(temp, 'session-1');
  assert.deepEqual(
    [state.total.runs, state.total.calls, state.total.inputTokens, state.total.outputTokens, state.total.tokens, state.total.cacheRead, state.total.decodeMs],
    [2, 3, 4500, 450, 4950, 1500, 3000]
  );
  assert.deepEqual(
    [state.runs[0].parentRequestId, state.runs[0].modelId, state.runs[0].modelName, state.runs[0].steps, state.runs[0].calls, state.runs[0].decodeMs],
    ['req-1', 'deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 2, 2, 2000]
  );
  assert.equal(Math.round(state.runs[0].credit * 100) / 100, 0.6);
});

test('同一运行被复制到多个项目目录只算一次并保留最新完整副本', (t) => {
  const temp = tempDir(t);
  const records = [usageRecord(1100, 1000, 100, 0.4, 'req-1')];
  writeRun(temp, 'demo', 'session-1', 'agent-a.jsonl', records);
  writeRun(temp, 'copy', 'session-1', 'agent-a.jsonl', records);
  const copied = readSessionSubagentUsage(temp, 'session-1');
  assert.deepEqual([copied.total.runs, copied.total.tokens], [1, 1100]);
  const oldDir = writeRun(temp, 'a-old', 'session-2', 'agent-a.jsonl', [usageRecord(1100, 1000, 100, 0.4, 'req-1', 1)]);
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(oldDir, 'agent-a.jsonl'), past, past);
  writeRun(temp, 'z-new', 'session-2', 'agent-a.jsonl', [
    usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
    usageRecord(1200, 1500, 150, 0.3, 'req-2', 1),
  ]);
  const latest = readSessionSubagentUsage(temp, 'session-2');
  assert.deepEqual([latest.total.runs, latest.total.tokens], [1, 2750]);
});

test('文件未变命中缓存并在追加后重算，跨请求 stepSeq 不互相判重', (t) => {
  const temp = tempDir(t);
  const dir = writeRun(temp, 'demo', 'session-1', 'agent-a.jsonl', [usageRecord(1100, 1000, 100, 0.4, 'req-1')]);
  const first = readSessionSubagentUsage(temp, 'session-1');
  assert.equal(readSessionSubagentUsage(temp, 'session-1').runs[0], first.runs[0]);
  fs.appendFileSync(path.join(dir, 'agent-a.jsonl'), JSON.stringify(usageRecord(1200, 1200, 200, 0.2, 'req-1')) + '\n', 'utf8');
  const third = readSessionSubagentUsage(temp, 'session-1');
  assert.deepEqual([third.total.outputTokens, third.total.tokens], [300, 2500]);
  writeRun(temp, 'demo', 'session-seq', 'agent-a.jsonl', [
    usageRecord(1100, 1000, 100, 0.4, 'req-1', 1),
    usageRecord(1200, 2000, 200, 0.5, 'req-2', 1),
  ]);
  const seq = readSessionSubagentUsage(temp, 'session-seq');
  assert.deepEqual([seq.total.calls, seq.total.inputTokens, seq.runs[0].steps], [2, 3000, 2]);
});

test('非法会话标识与缺失目录返回空摘要', (t) => {
  const temp = tempDir(t);
  assert.deepEqual(
    [
      readSessionSubagentUsage(temp, '../x').total.runs,
      readSessionSubagentUsage(temp, '').total.runs,
      readSessionSubagentUsage(path.join(temp, 'missing'), 'session-1').total.runs,
    ],
    [0, 0, 0]
  );
});
