'use strict';

// 切会话后的读数缓存失效与官方读数 TTL 分档。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function slice(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start);
  assert.ok(start > 0 && end > start, `无法提取 ${from}`);
  return injectSource.slice(start, end);
}

const bridgeSource = slice('function usageFiberOf(node) {', 'function usageOfficialContext() {');
const ttlSource = slice('function usageOfficialCacheTtl() {', 'function usageOfficialContextCached() {');

function usageState() {
  return {
    surfaceId: 'S1', state: null, popover: { hidden: true }, providerSubtree: null,
    domContextWindows: null, domContextWindowsAt: 0, limitCache: { id: 'S1', value: 300000, at: Date.now() },
    modelState: { contextLimit: 300000 }, officialCache: { modelId: 'old-model' }, officialCacheAt: Date.now(),
    metricsDirty: false,
  };
}

function seedHost(modelId) {
  const providers = () => ({ contextUsage: { usageByCategory: {} }, model: { selectedModel: { id: modelId }, options: [] } });
  const child = { memoizedProps: { providers: providers() }, child: null, sibling: null, return: null };
  const rootFiber = { memoizedProps: {}, child, sibling: null, return: null };
  child.return = rootFiber;
  return {
    seed: { __reactFiber$test: rootFiber },
    swap(newId) { modelId = newId; child.memoizedProps = { providers: providers() }; },
  };
}

function loadBridge(state, seed) {
  const sandbox = {
    conversationUsage: state,
    document: { querySelectorAll: (selector) => (selector === '[data-cr-input-toolbar]' ? [seed] : []) },
    wbsLiteModeActive: () => false,
    usageNumber: (value) => (typeof value === 'number' && isFinite(value) ? value : 0),
    USAGE_PROVIDER_SEEDS: ['[data-cr-input-toolbar]'],
  };
  vm.createContext(sandbox);
  vm.runInContext(bridgeSource + '\nthis.bridge = usageProviderBridge; this.reset = resetUsageProviderCaches;', sandbox);
  return sandbox;
}

test('切会话重读子树 provider，reset 清空全部读数缓存', () => {
  const state = usageState();
  const host = seedHost('old-model');
  const sandbox = loadBridge(state, host.seed);
  assert.equal(sandbox.bridge().model.selectedModel.id, 'old-model');
  host.swap('new-model');
  assert.equal(sandbox.bridge().model.selectedModel.id, 'old-model', '同一会话命中缓存');
  state.surfaceId = 'S2';
  assert.equal(sandbox.bridge().model.selectedModel.id, 'new-model', '切会话必须重读');
  assert.ok(state.providerSubtree);
  sandbox.reset();
  for (const key of ['providerSubtree', 'domContextWindows', 'limitCache', 'modelState', 'officialCache']) {
    assert.equal(state[key], null, key + ' 必须作废');
  }
  assert.equal(state.domContextWindowsAt, 0);
  assert.equal(state.officialCacheAt, 0);
  assert.equal(state.metricsDirty, true);
});

test('官方读数缓存 TTL：展开或生成 400ms，空闲 1200ms，低负载 5000ms', () => {
  const state = usageState();
  let lite = false;
  const sandbox = { conversationUsage: state, wbsLiteModeActive: () => lite };
  vm.createContext(sandbox);
  vm.runInContext(ttlSource + '\nthis.ttl = usageOfficialCacheTtl;', sandbox);
  state.popover = { hidden: false };
  assert.equal(sandbox.ttl(), 400);
  state.popover = { hidden: true };
  state.state = { live: { phase: 'streaming' } };
  assert.equal(sandbox.ttl(), 400);
  state.state = null;
  assert.equal(sandbox.ttl(), 1200);
  lite = true;
  assert.equal(sandbox.ttl(), 5000);
});

// 「daddy 小窗取代原版读数」契约：
//   1. 进新会话 / 切会话后小窗必须自己读取并显示，不能等用户点一下模型；
//   2. 官方读数（上下文、模型、档位）变了要立刻重画，不能沿用上一拍的缓存；
//   3. 打开小窗就要现读一次，不能先画上一拍（甚至上一个会话）的数值。
test('官方读数可以按「同一拍快照」构建指标，避免每次重绘都沿 fiber 重找', () => {
  assert.match(injectSource, /function buildUsageMetrics\(state, officialSnapshot\) \{/,
    '指标构建接受官方读数快照');
  assert.match(injectSource, /var official = arguments\.length > 1 \? officialSnapshot : usageOfficialContext\(\);/,
    '传了快照就用快照，不传才现读');
  assert.match(injectSource, /var metrics = buildUsageMetrics\(state, usageOfficialContextCached\(\)\);/,
    '整窗重绘用 2 秒缓存的那一份，和签名比对同一口径');
});

test('小窗分区渲染按官方快照变化自动重建指标', () => {
  const body = slice('function renderUsageOverlaySections(state) {', 'function applyUsageOverlayBudget(state) {');
  assert.match(body, /var officialNow = usageOfficialContextCached\(\);/, '每拍取官方快照');
  assert.match(body, /metrics\.official !== officialNow/, '快照换了就重建');
  assert.match(body, /conversationUsage\.metricsDirty/, '外部要求现读时也能重建');
  assert.match(body, /metrics = buildUsageMetrics\(state, officialNow\);/, '用当前快照重建指标');
  assert.doesNotMatch(body, /var metrics = conversationUsage\.metrics \|\| buildUsageMetrics\(state\);/,
    '不再无条件复用上一拍缓存的指标');
});

test('打开小窗就现读：作废官方缓存、重取消息、整窗重画', () => {
  const open = slice('function setUsageDetailOpen(open, options) {', 'function applyUsagePinState(pinned) {');
  assert.match(open, /conversationUsage\.officialCacheAt = 0;/, '开窗必须作废官方读数缓存');
  assert.match(open, /conversationUsage\.metricsDirty = true;/, '开窗标记指标需要重建');
  assert.match(open, /refreshUsageMessagesFromStore\(\);/, '开窗直接从 store 取一次最新消息');
  assert.match(open, /renderConversationUsage\(conversationUsage\.state\);/, '开窗整窗重画，不只刷分区');
  assert.doesNotMatch(open, /renderUsageOverlaySections\(conversationUsage\.state\);/,
    '只刷分区会沿用旧 metrics，正是「点一下模型才更新」的根因');
});

test('切换会话立刻作废官方缓存，并在官方读数挂稳前多补几拍', () => {
  const sync = slice('function syncConversationUsage(force) {', 'function setConversationUsageEnabled(enabled) {');
  // 只清官方读数快照不够：providerSubtree / domContextWindows / limitCache /
  // modelState 都按 DOM 落点缓存，输入区被宿主复用时不会自己失效，必须一起清。
  assert.match(sync, /resetUsageProviderCaches\(\);/, '切会话要把所有落点缓存一起作废');
  assert.match(sync, /setBuildTimeout\(repaintAfterSwitch, 180\);/, '切会话后立刻补一拍并强制重画');
  assert.match(sync, /conversationUsage\.lastSig = '';/, '强制重画要放过签名门槛');
  assert.match(sync, /renderConversationUsage\(conversationUsage\.state\);[\s\S]{0,120}syncMessageUsageCards\(conversationUsage\.state\);/,
    '补拍要同时重画小窗与消息卡');
  for (const delay of [180, 360, 700, 1200, 2000]) {
    assert.match(sync, new RegExp(`setBuildTimeout\\(repaintAfterSwitch, ${delay}\\);`),
      `切会话后 ${delay}ms 补一拍，新会话输入区挂载慢也不会停在空态`);
  }
});

test('store 取消息有独立入口，开窗与订阅回调共用同一份来源', () => {
  const body = slice('function refreshUsageMessagesFromStore() {', 'function bindUsageController(controller) {');
  assert.match(body, /conversationUsage\.controller/, '读当前会话 controller');
  assert.match(body, /controller\.messageStore\.getState\(\)/, '从 messageStore 取快照');
  assert.match(body, /Array\.isArray\(snapshot\.messages\)/, '没有消息数组就不渲染');
  assert.match(body, /maybeRenderUsage\(snapshot\.messages\);/, '取到就交给统一渲染入口');
});
