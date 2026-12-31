'use strict';

// 官方 ACP 云端发送接口层：真实源码切片 + fetch/SSE 替身沙箱。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const readSource = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const { assertAccountRequestUrl } = require('../../automation-runtime.js');

const source = readSource('growth-active.js');
const exportsMarker = 'module.exports = {';
const sliceEnd = source.indexOf(exportsMarker);
assert.ok(sliceEnd > 0, 'growth-active.js 源码必须可切片');
const ACTIVE_SOURCE = source.slice(0, sliceEnd) +
  '\nthis.activateGrowthAccount = activateGrowthAccount;';

function loadActive() {
  const sandbox = {
    require: (id) => id === './automation-runtime.js' ? { assertAccountRequestUrl } : require(id),
    module: { exports: {} },
    URL, AbortController, AbortSignal, TextDecoder, setTimeout, clearTimeout,
    Map, Set, Number, String, Error, Promise, JSON, Object, Array, crypto, Date, RegExp,
  };
  vm.createContext(sandbox);
  vm.runInContext(ACTIVE_SOURCE, sandbox);
  return sandbox.activateGrowthAccount;
}
const activateGrowthAccount = loadActive();

const API_HOST = 'https://www.workbuddy.cn';
const CREATE_V2 = `${API_HOST}/console/as/conversations/v2`;
const CREATE_V1 = `${API_HOST}/console/as/conversations/`;
const OFFICIAL_ENDPOINT = `${API_HOST}/api/v1/acp`;
const encoder = new TextEncoder();
const json = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => String(name).toLowerCase() === 'content-type' ? 'application/json' : null },
  text: async () => JSON.stringify(payload),
  json: async () => payload,
});
const sseResponse = (events, headers = {}, status = 200) => {
  const chunks = events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
  let cursor = 0;
  const makeReader = () => ({
    read: async () => cursor < chunks.length
      ? { done: false, value: encoder.encode(chunks[cursor++]) }
      : { done: true },
    releaseLock: () => {},
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => {
      const key = String(name).toLowerCase();
      return key === 'content-type' ? 'text/event-stream' : (headers[key] || null);
    } },
    body: { getReader: makeReader },
    text: async () => chunks.join(''),
  };
};
const rpcResult = (id, result, notifications = []) => sseResponse([
  ...notifications,
  { jsonrpc: '2.0', id, result },
]);

function createHarness(overrides = {}) {
  const calls = [];
  let sessionVersion = 0;
  const endpointFor = () => overrides.endpoint || OFFICIAL_ENDPOINT;
  const fetchImpl = async (url, init = {}) => {
    const entry = {
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body || '',
      signal: init.signal,
    };
    calls.push(entry);
    const u = entry.url;
    const sessionPayload = () => ({
      link: endpointFor(),
      token: `rt-${sessionVersion}`,
      sessionId: 'sess-1',
    });
    if (u === CREATE_V2 && entry.method === 'POST') {
      if (overrides.v2Status) return json({ msg: 'v2 error' }, overrides.v2Status);
      if (overrides.createStatus) return json({ msg: 'unauthorized' }, overrides.createStatus);
      if (overrides.createCode) return json({ code: overrides.createCode, msg: 'biz error' });
      const data = { [overrides.idKey || 'conversationId']: 'conv-1', session: sessionPayload() };
      return json(overrides.flatCreate ? data : { code: 0, data });
    }
    if (u === CREATE_V1 && entry.method === 'POST') {
      if (overrides.v1Status) return json({ msg: 'v1 down' }, overrides.v1Status);
      return json({ id: 'conv-1', session: sessionPayload() });
    }
    if (u.includes('/console/as/conversations/') && u.endsWith('/session') && entry.method === 'GET') {
      if (overrides.sessionStatus) return json({ msg: 'unauthorized' }, overrides.sessionStatus);
      sessionVersion += 1;
      return json({ link: endpointFor(), token: `rt-${sessionVersion}`, sessionId: 'sess-1' });
    }
    if (u === endpointFor() && entry.method === 'GET') {
      if (overrides.connectStatus) return sseResponse([], {}, overrides.connectStatus);
      return sseResponse([], { 'acp-connection-id': `conn-${sessionVersion}` });
    }
    if (u === endpointFor() && entry.method === 'POST') {
      const message = JSON.parse(entry.body || '{}');
      if (message.method === 'initialize') {
        if (overrides.initializeStatus) return sseResponse([], {}, overrides.initializeStatus);
        return rpcResult(message.id, { protocolVersion: 1 });
      }
      if (message.method === 'session/prompt') {
        if (overrides.promptFetch) return overrides.promptFetch(entry, message);
        if (overrides.promptStatus) return sseResponse([], {}, overrides.promptStatus);
        const notifications = overrides.withMeta
          ? [{ jsonrpc: '2.0', method: 'session/update', params: {
            sessionUpdate: 'state_update',
            messageId: 'msg-42',
            _meta: { 'codebuddy.ai/requestId': 'req-77' },
          } }]
          : [];
        const stopReason = overrides.stopReason === undefined ? 'end_turn' : overrides.stopReason;
        const result = overrides.omitStopReason ? {} : { stopReason };
        if (overrides.resultMeta) result._meta = { 'codebuddy.ai/requestId': 'req-88' };
        return rpcResult(message.id, result, notifications);
      }
      if (message.method === 'session/cancel') return json({ ok: true });
    }
    if (entry.method === 'DELETE') return json({ ok: true });
    throw new Error(`意外的 fetch: ${entry.method} ${u}`);
  };
  const count = (predicate) => calls.filter(predicate).length;
  const prompts = () => calls.filter((c) => c.method === 'POST' && /"method":"session\/prompt"/.test(c.body));
  const v2Creates = () => calls.filter((c) => c.method === 'POST' && c.url === CREATE_V2);
  const v1Creates = () => calls.filter((c) => c.method === 'POST' && c.url === CREATE_V1);
  const creates = () => [...v2Creates(), ...v1Creates()];
  return { fetchImpl, calls, prompts, creates, v2Creates, v1Creates, count };
}

const run = (harness, extra = {}) => activateGrowthAccount('access-token', Object.assign({
  apiHost: API_HOST,
  fetchImpl: harness.fetchImpl,
  prompt: '1+1=',
  model: 'hy3',
  purpose: 'routine',
  timeoutMs: 3000,
}, extra));

test('非官方 ACP 域名被拒绝且 runtimeToken 不发往任意主机', async () => {
  for (const endpoint of [
    'https://evil.example/api/v1/acp',
    'https://www.workbuddy.cn@evil.example/api/v1/acp',
    'http://evil.example/api/v1/acp',
    'https://workbuddy.agentos-worker.net.evil.example/api/v1/acp',
    'https://user@65225-1.workbuddy.agentos-worker.net/acp',
  ]) {
    const harness = createHarness({ endpoint });
    const error = await run(harness).then(() => null, (err) => err);
    assert.ok(error, `${endpoint} 必须拒绝`);
    assert.match(error.message, /官方 HTTPS/);
    assert.equal(harness.prompts().length, 0, '不得发送 session/prompt');
    assert.equal(harness.calls.filter((c) => c.url.includes('evil.example')).length, 0, '不得连接恶意主机');
    assert.equal(harness.calls.some((c) => String(c.headers.authorization || '').includes('rt-')), false, '不得泄露 runtimeToken');
  }
  // 官方同系域名放行（CN 与 codebuddy.cn 互为官方域）。
  const ok = createHarness({ endpoint: 'https://www.codebuddy.cn/api/v1/acp' });
  const receipt = await run(ok);
  assert.equal(receipt.stopReason, 'end_turn');
  // 官方创建会话响应返回的 worker 子域 ACP 地址放行。
  const worker = createHarness({ endpoint: 'https://65225-2138123336663724032.workbuddy.agentos-worker.net/acp' });
  const workerReceipt = await run(worker);
  assert.equal(workerReceipt.stopReason, 'end_turn');
  assert.equal(worker.prompts().length, 1);
});

test('外部 signal 中止中断在途 fetch 并尽力发送 session/cancel 且不重复发消息', async () => {
  const controller = new AbortController();
  let promptSignal = null;
  const harness = createHarness({
    promptFetch: (entry) => new Promise((resolve, reject) => {
      promptSignal = entry.signal;
      entry.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }),
  });
  const pending = run(harness, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const error = await pending.then(() => null, (err) => err);
  assert.ok(error && error.aborted === true && error.name === 'AbortError', '中止抛中止错误');
  assert.ok(promptSignal && promptSignal.aborted, '在途 fetch 的 signal 必须被中止');
  assert.equal(harness.prompts().length, 1, '不得重复发消息');
  assert.equal(harness.creates().length, 1, '不得重复建会话');
  const cancel = harness.calls.filter((c) => c.method === 'POST' && /"method":"session\/cancel"/.test(c.body));
  assert.equal(cancel.length, 1, '中止时尽力发送 session/cancel');
  assert.equal(cancel[0].body.includes('"sessionId":"sess-1"'), true);
});

test('建会话前 401 标记 expired 且不进入 ACP、不回退 v1', async () => {
  const harness = createHarness({ createStatus: 401 });
  const error = await run(harness).then(() => null, (err) => err);
  assert.ok(error && error.expired === true);
  assert.equal(error.status, 401);
  assert.equal(harness.prompts().length, 0);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.v1Creates().length, 0);
});

test('v2 建会话携带官方 origin/cloud 类型与唯一 clientCreateRequestId 并解包 {code,data}', async () => {
  const harness = createHarness();
  const receipt = await run(harness);
  assert.equal(receipt.conversationId, 'conv-1');
  assert.equal(receipt.stopReason, 'end_turn');
  assert.equal(harness.v2Creates().length, 1);
  assert.equal(harness.v1Creates().length, 0);
  const first = JSON.parse(harness.v2Creates()[0].body);
  assert.equal(first.type, 'cloud');
  assert.equal(first.conversationOrigin, 'workbuddy-app');
  assert.equal(first.prompt, '1+1=');
  assert.equal(first.model, 'hy3');
  assert.deepEqual(first.plugins, [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }]);
  assert.match(first.extraInfo.clientCreateRequestId, /^growth-[0-9a-f-]{36}$/);
  assert.equal(harness.v2Creates()[0].headers.authorization, 'Bearer access-token');
  const secondHarness = createHarness();
  await run(secondHarness);
  assert.notEqual(JSON.parse(secondHarness.v2Creates()[0].body).extraInfo.clientCreateRequestId,
    first.extraInfo.clientCreateRequestId, '每次建会话必须生成新的 clientCreateRequestId');
});

test('v2 明确 404 才保守回退一次 v1，其它错误如实抛出', async () => {
  const fallback = createHarness({ v2Status: 404 });
  const receipt = await run(fallback);
  assert.equal(receipt.conversationId, 'conv-1');
  assert.equal(receipt.stopReason, 'end_turn');
  assert.equal(fallback.v2Creates().length, 1);
  assert.equal(fallback.v1Creates().length, 1, '仅回退一次 v1');
  assert.equal(fallback.prompts().length, 1, '不得重复发消息');
  assert.deepEqual(JSON.parse(fallback.v1Creates()[0].body), {
    prompt: '1+1=', model: 'hy3',
    plugins: [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }],
  });
  for (const override of [{ v2Status: 500 }, { createCode: 1 }]) {
    const other = createHarness(override);
    const error = await run(other).then(() => null, (err) => err);
    assert.ok(error, '非 404 错误必须抛出');
    assert.equal(other.v1Creates().length, 0, '非 404 不得回退 v1');
    assert.equal(other.prompts().length, 0);
  }
});

test('创建响应同时兼容 data.conversationId / data.id 与无信封旧形状', async () => {
  for (const override of [{}, { idKey: 'id' }, { flatCreate: true }]) {
    const receipt = await run(createHarness(override));
    assert.equal(receipt.conversationId, 'conv-1');
    assert.equal(receipt.stopReason, 'end_turn');
  }
});

test('ACP 连接阶段 401 复用已建 conversationId 续期重连且只发一次消息', async () => {
  let connects = 0;
  const harness = createHarness();
  const originalFetch = harness.fetchImpl;
  harness.fetchImpl = async (url, init = {}) => {
    if (String(url) === OFFICIAL_ENDPOINT && (init.method || 'GET') === 'GET' && connects++ === 0) {
      harness.calls.push({ url: String(url), method: 'GET', headers: init.headers || {} });
      return sseResponse([], {}, 401);
    }
    return originalFetch(url, init);
  };
  const receipt = await run(harness);
  assert.equal(receipt.conversationId, 'conv-1');
  assert.equal(receipt.stopReason, 'end_turn');
  assert.equal(harness.creates().length, 1, '不得重复建会话');
  assert.equal(harness.prompts().length, 1, '只发一次消息');
  assert.equal(harness.calls.filter((c) => c.url.endsWith('/session')).length, 1, '复用已有 conversationId 重新 GET session 一次');
  const tokens = harness.calls.filter((c) => c.url === OFFICIAL_ENDPOINT)
    .map((c) => String(c.headers.authorization || ''));
  assert.equal(tokens[0], 'Bearer rt-0', '首次连接使用原 runtimeToken');
  assert.ok(tokens.includes('Bearer rt-1'), '重连使用续期后的 runtimeToken');
});

test('session/prompt 阶段 401 带 expired 与 noReplay 标记且绝不自动重发', async () => {
  const harness = createHarness({ promptStatus: 401 });
  const error = await run(harness).then(() => null, (err) => err);
  assert.ok(error && error.expired === true);
  assert.equal(error.acpStage, 'session/prompt');
  assert.equal(error.acpSessionExpired, true);
  assert.equal(error.noReplay, true);
  assert.equal(error.conversationId, 'conv-1');
  assert.equal(harness.creates().length, 1);
  assert.equal(harness.prompts().length, 1, '已发起的消息绝不自动重发');
  assert.equal(harness.calls.filter((c) => c.url.endsWith('/session')).length, 0, '已发消息后不重新取 session 重发');
});

test('stopReason 按官方枚举原样透传，异常 reason 不判为成功', async () => {
  for (const stopReason of ['end_turn', 'max_tokens', 'max_turn_requests']) {
    const receipt = await run(createHarness({ stopReason }));
    assert.equal(receipt.stopReason, stopReason);
    assert.equal(receipt.ok, true);
  }
  for (const stopReason of ['cancelled', 'refusal', 'unknown_reason', '']) {
    const receipt = await run(createHarness({ stopReason }));
    assert.equal(receipt.stopReason, stopReason);
    assert.equal(receipt.ok, false, `${stopReason || '缺失'} 不能伪装成成功`);
  }
  const missing = await run(createHarness({ omitStopReason: true }));
  assert.equal(missing.stopReason, '');
  assert.equal(missing.ok, false);
});

test('messageId 与 requestId 从 state_update 或 ack 透传，缺失时置空字符串', async () => {
  const withState = await run(createHarness({ withMeta: true }));
  assert.deepEqual([withState.messageId, withState.requestId], ['msg-42', 'req-77']);
  const withAck = await run(createHarness({ resultMeta: true }));
  assert.deepEqual([withAck.messageId, withAck.requestId], ['', 'req-88']);
  const absent = await run(createHarness());
  assert.deepEqual([absent.messageId, absent.requestId], ['', '']);
  assert.deepEqual([absent.conversationId, absent.sessionId], ['conv-1', 'sess-1']);
});

test('内置模板默认自动选免费模型并保持手动无定时', () => {
  const preset = JSON.parse(fs.readFileSync(
    path.join(scriptsDir, 'builtin', 'automations', 'keep-accounts-active-hy3-skip-active-today.json'), 'utf8'));
  assert.equal(preset.trigger.type, 'manual');
  assert.equal(preset.schedule.type, 'manual');
  assert.doesNotMatch(preset.description, /[，。；：、！？…（）「」『』“”‘’《》【】]/);
  assert.doesNotMatch(preset.description, /hy3/);
  assert.match(preset.description, /免费额度/);
  const cloud = preset.steps[0].steps[2].then[0].steps.find((step) => step.op === 'session.cloudCreate');
  assert.equal(cloud.model, 'auto');
  assert.equal(cloud.message, '1+1=');
});

test('删除云端会话走官方 delete 接口 404 与 410 视为已删除 401 标过期', async () => {
  const { deleteCloudConversation } = require('../../growth-active.js');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
    const value = String(url);
    if (value.endsWith('/conv-404/delete')) return { status: 404, ok: false, text: async () => '' };
    if (value.endsWith('/conv-410/delete')) return { status: 410, ok: false, text: async () => '' };
    if (value.endsWith('/conv-401/delete')) return { status: 401, ok: false, text: async () => 'unauthorized' };
    if (value.endsWith('/conv-biz/delete')) return { status: 200, ok: true, text: async () => JSON.stringify({ code: 500, msg: '删除失败' }) };
    return { status: 200, ok: true, text: async () => JSON.stringify({ code: 0 }) };
  };
  const options = { apiHost: API_HOST, fetchImpl };
  assert.deepEqual(await deleteCloudConversation('tk', { ...options, conversationId: 'conv-1' }), { ok: true, alreadyDeleted: false });
  assert.equal(calls[0].url, `${API_HOST}/console/as/conversations/conv-1/delete`);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.authorization, 'Bearer tk');
  assert.equal(calls[0].body, undefined, '删除请求不携带正文');
  assert.deepEqual(await deleteCloudConversation('tk', { ...options, conversationId: 'conv-404' }), { ok: true, alreadyDeleted: true });
  assert.deepEqual(await deleteCloudConversation('tk', { ...options, conversationId: 'conv-410' }), { ok: true, alreadyDeleted: true });
  await assert.rejects(() => deleteCloudConversation('tk', { ...options, conversationId: 'conv-401' }), (error) => error.expired === true);
  await assert.rejects(() => deleteCloudConversation('tk', { ...options, conversationId: 'conv-biz' }), /删除失败/);
});
