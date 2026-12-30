'use strict';

// 会话用量行为锁：缓存别名、上下文分母、轮次与实时增量、子智能体、请求级用量、速度口径。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('scripts/inject.js');
const userMsg = (id, at, extra) => Object.assign({ id, messageType: 'user', createTime: at }, extra || {});
const assistantMsg = (id, at, finishAt, usage, extra) => Object.assign({ id, messageType: 'assistant', complete: true, createTime: at },
  finishAt == null ? {} : { finishTime: finishAt }, usage ? { usage } : {}, extra || {});
const streamingMsg = (id, at, usage, extra) => Object.assign({ id, messageType: 'assistant', complete: false, createTime: at }, usage ? { usage } : {}, extra || {});
const compactDivider = (id, at, status) => ({ id, messageType: 'assistant', createTime: at, complete: true, content: [], extra: { isCompactDivider: true, compactStatus: status || 'completed' } });
const requestUsageFixture = (requests) => ({ found: true, requests, total: { calls: requests.length } });

function usageApi() {
  const start = injectSource.indexOf('var CONVERSATION_USAGE_THRESHOLDS');
  const end = injectSource.indexOf('function conversationUsageHeadline');
  assert.ok(start > 0 && end > start, '聚合函数与阈值常量必须可切片');
  const sandbox = {
    module: { exports: {} }, localStorage: { getItem: () => null, setItem: () => {} },
    window: { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} },
    CustomEvent: function CustomEvent() {}, document: { documentElement: { setAttribute() {} } }, isFinite, Math, Number, Object, Array, String, JSON,
  };
  vm.createContext(sandbox);
  const names = ['collectConversationUsage', 'applySubagentUsage', 'usageTurnWeightedSpeed', 'conversationUsageCacheRead', 'conversationUsageCacheWrite',
    'conversationUsagePromptTokens', 'conversationUsageCacheHitPct', 'conversationUsageReportsCache', 'conversationUsageContextTokens',
    'conversationUsageContextLimit', 'conversationUsageTime', 'conversationUsageFinishTime', 'conversationUsageTimeStart',
    'conversationUsageProcessingStarted', 'conversationUsageSyntheticMessage', 'conversationUsageMessageLive', 'conversationUsageInternalUser',
    'conversationUsageOutputChars', 'conversationUsageThinkingTokens', 'conversationUsageRole', 'CONVERSATION_USAGE_THRESHOLDS'];
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__usage = {' + names.join(',') + '};', sandbox, { filename: 'usage.extracted.js' });
  return sandbox.__usage;
}

test('缓存字段多别名容错，未回报缓存不算未命中', () => {
  const api = usageApi();
  for (const [usage, expected] of [[{ cache_read_input_tokens: 800 }, 800], [{ cacheReadTokens: 640 }, 640], [{ prompt_tokens_details: { cached_tokens: 320 } }, 320],
    [{ inputTokensDetails: [{ cached_tokens: 128 }] }, 128], [{ details: { promptCacheHitTokens: 96 } }, 96], [{}, 0]]) {
    assert.equal(api.conversationUsageCacheRead(usage), expected);
  }
  for (const [usage, expected] of [[{ cache_creation_input_tokens: 96 }, 96], [{ cacheWriteTokens: 48 }, 48], [{ details: { promptCacheWriteTokens: 32 } }, 32]]) {
    assert.equal(api.conversationUsageCacheWrite(usage), expected);
  }
  assert.deepEqual([
    api.conversationUsageCacheRead({}, { extra: { usage: { cache_read_input_tokens: 512 } } }), api.conversationUsageCacheRead({}, { usageMetadata: { cached_tokens: 256 } }),
    api.conversationUsageCacheWrite({}, { extra: { usage: { cache_creation_input_tokens: 64 } } }), api.conversationUsageReportsCache({ inputTokens: 5000, outputTokens: 50 }),
    api.conversationUsageReportsCache({ promptCacheHitTokens: 0 }),
  ], [512, 256, 64, false, true]);
});

test('上下文分母只认宿主窗口，token 口径完整', () => {
  const api = usageApi();
  assert.equal(api.conversationUsageContextTokens({ lastTokens: 104221, inputTokens: 104221 }), 104221);
  assert.deepEqual([api.conversationUsageContextLimit({ maxAllowedSize: 300000 }), api.conversationUsageContextLimit({ maxAllowedSize: '300K' }),
    api.conversationUsageContextLimit({ contextWindow: '1M' }), api.conversationUsageContextLimit({}),
    api.conversationUsagePromptTokens(1000, 2000, 500), api.conversationUsagePromptTokens(1000, 0, 0),
    api.conversationUsageCacheHitPct(2000, 3500), api.conversationUsageCacheHitPct(0, 1000)], [300000, 300000, 1000000, 0, 3500, 1000, 57.1, null]);
  assert.deepEqual([api.conversationUsageTime({ finishTime: 1796780087659 }), api.conversationUsageTimeStart({ createTime: 1796780031677 }),
    api.CONVERSATION_USAGE_THRESHOLDS.contextCriticalPct, api.CONVERSATION_USAGE_THRESHOLDS.contextWarnPct], [1796780087659, 1796780031677, 90, undefined]);
  assert.equal(api.conversationUsageOutputChars({ content: [{ type: 'thinking', text: '思考一二三' }, { type: 'text', text: '正文' },
    { type: 'tool-call', tool: { name: 'read', arguments: '{"path":"x"}' } }, { type: 'image', url: 'https://e.com/a.png' }] }), 7);
  assert.doesNotMatch(injectSource, /300000/, '上下文分母禁止硬编码 300K 兜底');
});

test('聚合只收终态并统计缓存、思考与耗时', () => {
  const api = usageApi();
  const state = api.collectConversationUsage([
    userMsg('u1', 1796780000000),
    assistantMsg('a1', 1796780000000, 1796780003000, { inputTokens: 1000, outputTokens: 200, reasoning_tokens: 300, cache_read_input_tokens: 800 }),
    assistantMsg('a2', 1796780005000, 1796780008000, { inputTokens: 2000, outputTokens: 100, completion_tokens_details: { reasoning_tokens: 150 } }),
    streamingMsg('b', 1796780009000, { inputTokens: 9000, outputTokens: 0 }),
  ]);
  assert.deepEqual([state.calls, state.cacheRead, state.cacheReported, state.thinkingTokens], [2, 800, true, 450]);
  assert.deepEqual([state.records[0].durationMs, state.turns.length, state.turns[0].calls, state.turns[0].tokens], [3000, 1, 2, 3300]);
  const miss = api.collectConversationUsage([
    assistantMsg('c', 1, null, { inputTokens: 5000, outputTokens: 50 }),
    assistantMsg('d', 2, null, { inputTokens: 5000, outputTokens: 60, promptCacheHitTokens: 0 }),
  ]);
  assert.equal(miss.cacheMissCount, 1);
});

test('实时阶段区分等待、流式、终态，取消状态按终态处理', () => {
  const api = usageApi();
  const now = Date.now();
  const user = userMsg('u1', now - 6000);
  const waiting = api.collectConversationUsage([userMsg('u1', now - 4000)]);
  assert.deepEqual([waiting.live.phase, waiting.calls], ['waiting', 0]);
  const assistant = streamingMsg('a1', now - 3000, { inputTokens: 2000, outputTokens: 120 });
  const streaming = api.collectConversationUsage([user, assistant]);
  assert.deepEqual([streaming.live.phase, streaming.live.outputTokens, streaming.tokens, streaming.calls], ['streaming', 120, 0, 0]);
  const done = api.collectConversationUsage([user, Object.assign({}, assistant, { complete: true })]);
  assert.deepEqual([done.live, done.tokens], [null, 2120]);
  for (const extra of [{ extra: { isCancelled: true } }, { isCancelled: true }, { extra: { status: 'cancelled' } }, { extra: { protocolStatus: 'completed' } }]) {
    assert.equal(api.collectConversationUsage([user, Object.assign({}, assistant, extra)]).live, null, '取消与完成终态都结束 live');
  }
  assert.equal(api.collectConversationUsage([user, Object.assign({}, assistant, { extra: { status: 'running' } })]).live.phase, 'streaming');
  const subagentLive = api.collectConversationUsage([user, Object.assign({}, assistant, { complete: true })], { sessionRunning: true });
  assert.deepEqual([subagentLive.live.subagentOnly, subagentLive.tokens], [true, 2120]);
});

test('进行中给会话实时增量，同一请求续写只补差额', () => {
  const api = usageApi();
  const now = Date.now();
  const user = userMsg('u1', now - 6000);
  const live = streamingMsg('a1', now - 3000, { inputTokens: 2000, outputTokens: 120, credit: 3, elapsedMs: 2800, modelId: 'm1', modelName: '模型一' });
  const streaming = api.collectConversationUsage([user, live]);
  assert.deepEqual([streaming.tokens, streaming.liveSession.tokens, streaming.liveSession.calls, streaming.liveSession.credit, streaming.liveSession.generationMs, streaming.liveTurn.tokens, streaming.models[0].tokens], [0, 2120, 1, 3, 2800, 2120, 2120]);
  const done = api.collectConversationUsage([user, Object.assign({}, live, { complete: true })]);
  assert.deepEqual([done.liveSession, done.tokens, done.models[0].tokens], [null, 2120, 2120]);
  const snapshot = api.collectConversationUsage([userMsg('u1', now - 8000),
    assistantMsg('a1', now - 5000, now - 4000, { inputTokens: 2000, outputTokens: 120, credit: 3, modelId: 'm1', modelName: '模型一' }, { extra: { conversationRequestId: 'r1' } }),
    streamingMsg('a2', now - 3000, { inputTokens: 2000, outputTokens: 130, credit: 3, modelId: 'm1', modelName: '模型一' }, { extra: { conversationRequestId: 'r1' } })]);
  assert.deepEqual([snapshot.calls, snapshot.tokens, snapshot.liveSession.tokens, snapshot.liveSession.calls, snapshot.models[0].tokens, snapshot.liveTurn.tokens], [1, 2120, 10, 0, 2130, 2130]);
});

test('轮次边界：压缩、自动继续与排队不切轮，终端回复算一轮', () => {
  const api = usageApi();
  const now = Date.now();
  const compact = api.collectConversationUsage([
    userMsg('u1', now - 90000),
    assistantMsg('a1', now - 88000, now - 60000, { inputTokens: 1000, outputTokens: 200, credit: 2 }),
    compactDivider('timeline:cmp_1', now - 59000),
    assistantMsg('a2', now - 58000, now - 40000, { inputTokens: 2000, outputTokens: 300, credit: 3 }),
    compactDivider('timeline:cmp_2', now - 39000),
    assistantMsg('a3', now - 38000, now - 20000, { inputTokens: 3000, outputTokens: 400, credit: 4 }),
  ]);
  assert.deepEqual([compact.turns.length, compact.turns[0].tokens, compact.turns[0].credit, compact.turns[0].userStartedAt, compact.durationMs], [1, 6900, 9, now - 90000, 70000]);
  const cancelled = api.collectConversationUsage([
    userMsg('u1', 1000), assistantMsg('a1', 1000, 2000, { outputTokens: 100 }),
    compactDivider('cmp_x', 2500, 'cancelled'), assistantMsg('a2', 3000, 4000, { outputTokens: 100 }),
  ]);
  assert.deepEqual([cancelled.turns.length, cancelled.turns[0].tokens], [1, 200]);
  const auto = api.collectConversationUsage([
    userMsg('u1', now - 90000),
    assistantMsg('a1', now - 88000, now - 70000, { inputTokens: 1000, outputTokens: 100, credit: 1 }),
    userMsg('u-auto', now - 69000, { content: [{ type: 'text', text: '如果未完成 继续执行 已完成则停止' }] }),
    assistantMsg('a2', now - 68000, now - 50000, { inputTokens: 1200, outputTokens: 120, credit: 1.2 }),
  ]);
  assert.deepEqual([auto.rounds, auto.turns[0].calls, auto.turns[0].tokens], [1, 2, 2420]);
  const queued = api.collectConversationUsage([
    userMsg('u1', now - 60000),
    assistantMsg('a1', now - 58000, null, null, { complete: false, content: [{ type: 'tool-call', name: 'tool' }] }),
    userMsg('u-queued', now - 50000, { content: [{ type: 'text', text: '排队补充的一条要求' }] }),
    assistantMsg('a2', now - 48000, now - 40000, { inputTokens: 1500, outputTokens: 150, credit: 2 }),
    userMsg('u2', now - 30000), assistantMsg('a3', now - 28000, now - 20000, { inputTokens: 800, outputTokens: 80, credit: 1 }),
  ]);
  assert.equal(queued.rounds, 2);
  const terminal = api.collectConversationUsage([
    userMsg('u1', now - 20000),
    assistantMsg('a-err', now - 18000, now - 15000, null, { content: [{ type: 'text', text: '当前使用量已超出频率限制' }] }),
  ]);
  assert.deepEqual([terminal.rounds, terminal.turns[0].calls, terminal.turns[0].lastAssistantId, terminal.turns[0].finishedAt - terminal.turns[0].userStartedAt], [1, 0, 'a-err', 5000]);
  assert.equal(api.collectConversationUsage([userMsg('u1', now - 3000)]).rounds, 0);
  const durations = api.collectConversationUsage([
    userMsg('u1', now - 60000), assistantMsg('a1', now - 57000, now - 50000, { inputTokens: 1000, outputTokens: 200 }),
    userMsg('u2', now - 40000), assistantMsg('a2', now - 36000, now - 25000, { inputTokens: 2000, outputTokens: 300 }),
  ]);
  assert.deepEqual([durations.records[0].durationMs, durations.turns[0].finishedAt - durations.turns[0].userStartedAt, durations.turns[1].finishedAt - durations.turns[1].userStartedAt, durations.durationMs], [7000, 10000, 15000, 25000]);
});

test('子智能体用量并入本轮与会话，积分保持宿主值', () => {
  const api = usageApi();
  const base = api.collectConversationUsage([
    userMsg('u1', 1000),
    assistantMsg('a1', 1000, 4000, { inputTokens: 1000, outputTokens: 200, credit: 2 }, { extra: { conversationRequestId: 'req-1', modelId: 'm1', modelName: 'M1' } }),
  ]);
  const baseOutputMs = base.turns[0].outputMs;
  api.applySubagentUsage(base, { runs: [
    { modelId: 'm1', modelName: 'M1', parentRequestId: 'req-1', inputTokens: 3000, outputTokens: 400, tokens: 3400, calls: 2, decodeMs: 1200 },
    { modelId: 'm1', modelName: 'M1', parentRequestId: 'req-1', inputTokens: 500, outputTokens: 50, tokens: 550, calls: 1, decodeMs: 300 },
  ] });
  assert.deepEqual([base.tokens, base.calls, base.apiCalls, base.credit, base.models.length, base.models[0].tokens, base.models[0].credit, base.turns[0].tokens, base.turns[0].apiCalls, base.turns[0].outputMs], [1200 + 3950, 4, 3, 2, 1, 1200 + 3950, 2, 1200 + 3950, 3, baseOutputMs + 1500]);
  const ignored = api.collectConversationUsage([
    userMsg('u1', 1000), assistantMsg('a1', 1000, 2000, { inputTokens: 1000, outputTokens: 200 }, { extra: { conversationRequestId: 'req-1' } }),
  ]);
  api.applySubagentUsage(ignored, { runs: [{ modelId: 'm1', modelName: 'M1', parentRequestId: 'req-old', inputTokens: 800, outputTokens: 80, tokens: 880 }] });
  assert.equal(ignored.tokens, 1200, '父请求不在当前窗口时不计入');
  const live = api.collectConversationUsage([
    userMsg('u1', Date.now() - 5000),
    streamingMsg('a1', Date.now() - 4000, { inputTokens: 1000, outputTokens: 100 }, { extra: { conversationRequestId: 'req-live', modelId: 'm1', modelName: 'M1' } }),
  ]);
  api.applySubagentUsage(live, null);
  api.applySubagentUsage(live, { runs: [{ modelId: 'm1', modelName: 'M1', parentRequestId: 'req-live', inputTokens: 2000, outputTokens: 200, tokens: 2200, calls: 2, decodeMs: 2000 }] });
  assert.deepEqual([live.liveTurn.tokens, live.liveTurn.apiCalls, live.liveTurn.outputMs, live.liveSession.generationMs, live.tokens, live.liveSession.tokens], [1100 + 2200, 2, 2000, 2000, 2200, 1100]);
});

test('会话速度按轮次加权，分母只认实际输出时长', () => {
  const api = usageApi();
  const turns = [{ outputTokens: 3000, outputMs: 60000, durationMs: 600000 }, { outputTokens: 1000, outputMs: 10000, durationMs: 300000 }];
  assert.deepEqual([api.usageTurnWeightedSpeed(turns),
    api.usageTurnWeightedSpeed([{ outputTokens: 9000, outputMs: 0, durationMs: 30000 }, { outputTokens: 1000, outputMs: 10000 }]),
    api.usageTurnWeightedSpeed([{ outputTokens: 9000, outputMs: 0, durationMs: 30000 }]),
    api.usageTurnWeightedSpeed(turns, { output: 500, seconds: 5 })], [4000 / 70, 100, null, 4500 / 75]);
  const now = Date.now();
  const messages = [userMsg('u1', now - 60000), assistantMsg('a1', now - 50000, now - 10000, { inputTokens: 1000, outputTokens: 200 })];
  const observed = api.collectConversationUsage(messages, null, { a1: { outputMs: 2000 } });
  assert.deepEqual([observed.records[0].outputMs, observed.records[0].durationMs, api.usageTurnWeightedSpeed(observed.turns)], [2000, 40000, 100]);
  assert.equal(api.collectConversationUsage(messages).records[0].outputMs, 40000, '无观察时回退墙钟');
  const byHost = api.collectConversationUsage([userMsg('u1', now - 60000),
    assistantMsg('a1', now - 50000, now - 10000, { inputTokens: 1000, outputTokens: 200, elapsedMs: 3000 })]);
  assert.equal(byHost.records[0].outputMs, 3000);
  const think = api.collectConversationUsage([userMsg('u1', 1000),
    assistantMsg('a1', 1000, 2000, { inputTokens: 22159, outputTokens: 140, reasoning_tokens: 70 })], null, { a1: { outputMs: 1000 } });
  assert.deepEqual([think.turns[0].outputTokens, think.records[0].thinking, api.usageTurnWeightedSpeed(think.turns)], [140, 70, 140]);
});

test('请求级用量按调用累计，速度用真实解码时长，续写不重复计', () => {
  const api = usageApi();
  const now = 1797409000000;
  const state = api.collectConversationUsage([userMsg('u1', now - 60000),
    assistantMsg('a1', now - 59000, now - 1000, { inputTokens: 1000, outputTokens: 40000, lastTokens: 120000, maxAllowedSize: 300000, credit: 1.5 },
      { extra: { conversationRequestId: 'req-1', modelId: 'm1', modelName: 'M1' } })], null, null, requestUsageFixture([{
    requestId: 'req-1', modelId: 'm1', modelName: 'M1', calls: 3, inputTokens: 100000, outputTokens: 40000,
    cacheRead: 90000, cacheWrite: 500, credit: 0.9, decodeMs: 25000, thinkingTokens: 1200, firstAt: now - 58000, lastAt: now - 2000,
  }]));
  const record = state.records[0];
  assert.deepEqual([record.tokens, record.promptTokens, record.lastTokens, record.outputMs, record.thinking, record.apiCalls, record.credit, state.turns[0].tokens, state.models[0].apiCalls, state.cacheReported],
    [140500, 100000, 120000, 25000, 1200, 3, 1.5, 140500, 3, true]);
  assert.ok(record.outputTokens / (record.outputMs / 1000) > 1500 && record.outputTokens / (record.outputMs / 1000) < 1700);
  const liveMessages = [userMsg('u1', Date.now() - 60000),
    streamingMsg('a1', Date.now() - 50000, { inputTokens: 1200, outputTokens: 300, credit: 0.5 }, { extra: { conversationRequestId: 'req-live', modelId: 'm1', modelName: 'M1' } })];
  const liveFirst = api.collectConversationUsage(liveMessages, null, null, requestUsageFixture([{
    requestId: 'req-live', calls: 2, inputTokens: 60000, outputTokens: 2100, cacheRead: 50000, decodeMs: 10000, firstAt: Date.now() - 45000,
  }]));
  assert.deepEqual([liveFirst.liveTurn.tokens, liveFirst.liveTurn.outputMs, liveFirst.liveSession.tokens, liveFirst.liveTurn.credit], [62100, 10000, 62100, 0.5]);
  const liveSecond = api.collectConversationUsage(liveMessages, null, null, requestUsageFixture([{
    requestId: 'req-live', calls: 5, inputTokens: 100000, outputTokens: 3600, cacheRead: 85000, decodeMs: 15000, firstAt: Date.now() - 45000,
  }]));
  assert.deepEqual([liveSecond.liveTurn.tokens > liveFirst.liveTurn.tokens, liveSecond.liveTurn.tokens], [true, 103600]);
  const snapshot = api.collectConversationUsage([userMsg('u1', now - 60000),
    assistantMsg('snap', now - 59000, now - 10000, { inputTokens: 3000, outputTokens: 1000, credit: 1 }, { extra: { conversationRequestId: 'req-c', modelId: 'm1', modelName: 'M1' } }),
    streamingMsg('more', now - 9000, { inputTokens: 4000, outputTokens: 1500, credit: 1.2 }, { extra: { conversationRequestId: 'req-c', modelId: 'm1', modelName: 'M1' } })],
  null, null, requestUsageFixture([{ requestId: 'req-c', calls: 4, inputTokens: 20000, outputTokens: 3000, cacheRead: 15000, decodeMs: 20000, firstAt: now - 59000 }]));
  assert.deepEqual([snapshot.tokens, snapshot.liveSession.tokens, snapshot.liveTurn.tokens, snapshot.models[0].tokens], [23000, 0, 23000, 23000]);
});

test('首输出观察只在首次产出时记录，输出时长按首输出到终态算', () => {
  const api = usageApi();
  const start = injectSource.indexOf('function usageRequestKey(');
  const end = injectSource.indexOf('// 官方上下文口径', start);
  assert.ok(start > 0 && end > start);
  const usageNumber = (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; };
  const conversationUsage = { timing: Object.create(null), timingSession: 's1', timingSnapshots: Object.create(null), lastDoneAt: 0 };
  const clock = { now: 0 };
  const sandbox = {
    usageNumber, conversationUsage, conversationUsageRole: api.conversationUsageRole, conversationUsageOutputChars: api.conversationUsageOutputChars,
    conversationUsageThinkingTokens: api.conversationUsageThinkingTokens, conversationUsageTimeStart: api.conversationUsageTimeStart,
    conversationUsageTime: api.conversationUsageTime, conversationUsageFinishTime: api.conversationUsageFinishTime, Date: { now: () => clock.now },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__api = { noteUsageTiming, usageTimingStats, noteUsageOutputObserved };', sandbox);
  const observe = sandbox.__api.noteUsageOutputObserved;
  const msg = (text, outputTokens) => ({ content: [{ type: 'thinking', text }], usage: outputTokens == null ? {} : { outputTokens } });
  const item = {};
  observe(item, msg('a'), 1000);
  observe(item, msg('ab'), 2000);
  const tokenOnly = {}; observe(tokenOnly, { usage: { outputTokens: 20 } }, 5000);
  const late = {}; observe(late, msg('done'), 6000, true);
  const mid = {}; observe(mid, { createTime: 1797409000000, content: [{ type: 'text', text: 'x'.repeat(1000) }], usage: { outputTokens: 5000 } }, 1797409060000);
  assert.deepEqual([item.outputFirstAt, tokenOnly.outputFirstAt, late.outputFirstAt, mid.outputFirstAt, mid.outputLate], [1000, 5000, undefined, undefined, true]);
  const streaming = (text, outputTokens) => ({ id: 'a1', messageType: 'assistant', complete: false, content: [{ type: 'text', text }], usage: { outputTokens } });
  const base = 1700000000000;
  const user = userMsg('u1', base + 2000);
  clock.now = base + 10000; sandbox.__api.noteUsageTiming([user, streaming('a', 5)], 's1');
  assert.equal(conversationUsage.timing.a1.outputMs, 0);
  clock.now = base + 13000; sandbox.__api.noteUsageTiming([user, streaming('ab', 40)], 's1');
  assert.equal(conversationUsage.timing.a1.outputMs, 3000);
  clock.now = base + 25000; sandbox.__api.noteUsageTiming([user, assistantMsg('a1', base + 3000, base + 20000, { outputTokens: 100 }, { content: [{ type: 'text', text: 'ab' }] })], 's1');
  assert.deepEqual([conversationUsage.timing.a1.outputMs, sandbox.__api.usageTimingStats(conversationUsage.timing.a1).tps], [10000, 10]);
  clock.now = base + 40000; sandbox.__api.noteUsageTiming([assistantMsg('a2', base + 30000, null, { outputTokens: 50 })], 's1'); assert.deepEqual([conversationUsage.timing.a2.fieldDone, conversationUsage.timing.a2.done], [0, base + 40000]);
});

test('宿主 state 未回落时不维持 live，只有子 agent 或团队在跑才维持', () => {
  const start = injectSource.indexOf('function usageLiveHints()');
  const end = injectSource.indexOf('function maybeRenderUsage(', start);
  assert.ok(start > 0 && end > start);
  const sandbox = { conversationUsage: { controller: null } };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__hints = usageLiveHints;', sandbox);
  const hints = (view, controller = { getSessionViewState: () => view }) => { sandbox.conversationUsage.controller = controller; return sandbox.__hints(); };
  assert.deepEqual([
    hints({ state: 'working', isBusy: true, isRunActive: true, isTurnActive: true, hasActiveChildAgents: false, hasUnsettledTeamRuntime: false, teamTaskStatus: 'idle' }),
    hints({ state: 'pending', isPending: true }), hints(null), hints({}, null),
  ], [null, null, null, null]);
  for (const view of [{ state: 'working', hasActiveChildAgents: true }, { state: 'working', teamTaskStatus: 'running' }, { state: 'working', hasUnsettledTeamRuntime: true }]) assert.equal(hints(view).sessionRunning, true);
  // 团队标记残留：侧边栏会话记录已是终态（completed/cancelled…）时不再维持 live，记录仍是运行态或查不到才按标记维持。
  sandbox.document = {};
  sandbox.WBS_COMPAT = { findConversationListRecords: () => [{ id: 'done', status: 'completed' }, { id: 'run', status: 'working' }, { id: 'cancel', status: 'cancelled' }] };
  const stale = { state: 'idle', hasActiveChildAgents: true, hasUnsettledTeamRuntime: true, teamTaskStatus: 'running' };
  const liveOf = (id) => { const h = hints(stale, { conversationId: id, getSessionViewState: () => stale }); return h ? h.sessionRunning : null; };
  assert.deepEqual(['done', 'cancel', 'run', 'missing'].map(liveOf), [null, null, true, true]);
});

test('压缩分隔符追加在消息末尾时仍保持 live，耗时不再冻结（issue 131）', () => {
  const api = usageApi();
  const now = Date.now();
  const user = userMsg('u1', now - 60000);
  const live = streamingMsg('a1', now - 59000, { inputTokens: 168065, outputTokens: 196156, credit: 0, elapsedMs: 18500 },
    { extra: { conversationRequestId: 'req-131', processingStartedAt: now - 60000, modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' } });
  // 宿主实测形状：流式回答之后追加两条时间线压缩分隔符（complete:true、无 usage）。
  const dividerA = compactDivider('timeline:context-compaction:cmp_a', now - 42000);
  const dividerB = compactDivider('timeline:context-compaction:cmp_b', now - 41000);
  const state = api.collectConversationUsage([user, live, dividerA, dividerB]);
  assert.deepEqual([state.live.phase, state.turns.length, state.calls, state.rounds], ['streaming', 0, 0, 1]);
  assert.deepEqual([state.liveTurn.index, state.liveTurn.lastAssistantId, state.liveTurn.streaming, state.liveTurn.userStartedAt, state.liveTurn.tokens],
    [1, 'a1', true, now - 60000, 364221]);
  assert.deepEqual([state.live.startedAt, state.live.tokens], [now - 60000, 364221]);
  // 续写快照 complete:true 但请求未结束（isRequestTerminal:false）时同样不能当终态收起秒表。
  const snapshot = Object.assign({}, live, { complete: true, isEnd: true,
    extra: Object.assign({}, live.extra, { isRequestTerminal: false }) });
  const continued = api.collectConversationUsage([user, snapshot, dividerA]);
  assert.deepEqual([continued.calls, continued.turns.length, continued.live.phase, continued.liveTurn.lastAssistantId, continued.liveTurn.streaming],
    [0, 0, 'streaming', 'a1', true]);
  // 压缩摘要/自动续写投影出的内部 user 消息落在回答之后，也不能把 live 退化成等待态。
  const summaryUser = userMsg('cmp_70ddfb3f', now - 40000, { content: [{ type: 'text', text: '<conversation_history_summary>摘要</conversation_history_summary>' }] });
  const withSummary = api.collectConversationUsage([user, snapshot, summaryUser, dividerA]);
  assert.deepEqual([withSummary.live.phase, withSummary.liveTurn.lastAssistantId, withSummary.liveTurn.userStartedAt, withSummary.rounds],
    ['streaming', 'a1', now - 60000, 1]);
  assert.equal(api.conversationUsageMessageLive(snapshot), true);
  assert.equal(api.conversationUsageMessageLive(Object.assign({}, snapshot, { extra: { isRequestTerminal: true } })), false);
  assert.equal(api.conversationUsageMessageLive(streamingMsg('a2', now - 1000)), true);
});

test('处理起点兜底与完成时间不拿创建时刻充数', () => {
  const api = usageApi();
  const now = Date.now();
  // 用户消息不在当前窗口：用回答消息上的 processingStartedAt 锚定本轮起点。
  const trimmed = api.collectConversationUsage([
    streamingMsg('a1', now - 5000, { outputTokens: 80 }, { extra: { processingStartedAt: now - 60000, conversationRequestId: 'req-t' } }),
  ]);
  assert.deepEqual([trimmed.live.phase, trimmed.live.startedAt, trimmed.liveTurn.userStartedAt], ['streaming', now - 60000, now - 60000]);
  // 终态消息没有 finishTime 时不能用 createTime 充当完成时刻（会把建消息延迟算成耗时）。
  const noFinish = api.collectConversationUsage([
    userMsg('u1', 1700000100000),
    assistantMsg('a1', 1700000118700, null, { outputTokens: 100 }, { extra: { isRequestTerminal: true, processingStartedAt: 1700000100000 } }),
  ]);
  assert.deepEqual([noFinish.records[0].finishedAt, noFinish.records[0].durationMs, noFinish.turns[0].finishedAt, noFinish.turns[0].userStartedAt],
    [0, 0, 0, 1700000100000]);
  // 有真实 finishTime 时优先用处理起点计算整轮墙钟耗时。
  const finished = api.collectConversationUsage([
    assistantMsg('a2', 1700000150000, 1700000172000, { outputTokens: 200 }, { extra: { isRequestTerminal: true, processingStartedAt: 1700000100000 } }),
  ]);
  assert.deepEqual([finished.turns[0].userStartedAt, finished.turns[0].finishedAt, finished.durationMs], [1700000100000, 1700000172000, 72000]);
});

test('流式签名逐秒变化并识别 complete:true + isRequestTerminal:false', () => {
  const api = usageApi();
  const start = injectSource.indexOf('function usageSignature(');
  const end = injectSource.indexOf('// 主对话消息落终态后，只有子智能体', start);
  assert.ok(start > 0 && end > start, 'usageSignature 必须可切片');
  const clock = { now: 1700000000000 };
  const conversationUsage = { state: null, surfaceId: 's1' };
  const sandbox = {
    conversationUsage, usageOfficialContextCached: () => null, resolveContextLimit: () => 0,
    conversationUsageRole: api.conversationUsageRole, conversationUsageMessageLive: api.conversationUsageMessageLive,
    conversationUsageSyntheticMessage: api.conversationUsageSyntheticMessage, conversationUsageThinkingTokens: api.conversationUsageThinkingTokens,
    conversationUsageCacheRead: api.conversationUsageCacheRead, conversationUsageCacheWrite: api.conversationUsageCacheWrite,
    conversationUsageContextTokens: api.conversationUsageContextTokens, conversationUsageContextLimit: api.conversationUsageContextLimit,
    conversationUsageTimeStart: api.conversationUsageTimeStart, conversationUsageTime: api.conversationUsageTime,
    conversationUsageProcessingStarted: api.conversationUsageProcessingStarted,
    Date: { now: () => clock.now }, Math, Number, Object, Array, String, JSON, isFinite,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__sig = usageSignature;', sandbox, { filename: 'usage-signature.extracted.js' });
  const signature = sandbox.__sig;
  const at = (ms) => clock.now + ms;
  const streaming = streamingMsg('a1', at(-5000), { inputTokens: 1000, outputTokens: 50 });
  const divider = compactDivider('timeline:context-compaction:cmp_x', at(-1000));
  const snapshot = Object.assign({}, streaming, { complete: true, isEnd: true, extra: { isRequestTerminal: false } });
  const terminal = Object.assign({}, streaming, { complete: true, isEnd: true, extra: { isRequestTerminal: true } });
  for (const messages of [[userMsg('u1', at(-9000)), streaming, divider], [userMsg('u1', at(-9000)), snapshot, divider]]) {
    const sig = signature(messages);
    assert.match(sig, /\|live\d+/);
    const first = sig;
    clock.now += 1000;
    assert.notEqual(signature(messages), first, '流式期间签名必须每秒变化');
    clock.now -= 1000;
  }
  const ended = signature([userMsg('u1', at(-9000)), terminal, divider]);
  assert.doesNotMatch(ended, /\|live\d+/);
  clock.now += 1000;
  assert.equal(signature([userMsg('u1', at(-9000)), terminal, divider]), ended, '终态后签名不再逐秒抖动');
  assert.match(injectSource, /tailRole === 'assistant' && conversationUsageMessageLive\(tail\)/);
  assert.doesNotMatch(injectSource, /tail\.complete !== true && tail\.isEnd !== true/);
});

test('浮层挂到持久层，缓存命中项移除', () => {
  assert.doesNotMatch(injectSource, /data-usage-metric="cache"/);
  assert.doesNotMatch(injectSource, /applyUsageCacheRow|cacheLastPct|cacheTotalPct/);
  assert.match(injectSource, /conversationUsage\.popover = popover;\s*mountPersistentOverlay\(popover\)/);
  assert.match(injectSource, /slot\.parentNode\.insertBefore\(unit, slot\)/);
});
