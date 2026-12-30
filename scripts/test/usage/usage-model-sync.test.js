'use strict';

// 会话用量模型：provider 读取、窗口与强度归一、按模型记忆、主题变量传播。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('scripts/inject.js');
function slice(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `无法提取 ${from}`);
  return injectSource.slice(start, end);
}
function run(source, sandbox, exposeExpr) {
  vm.createContext(sandbox);
  vm.runInContext(source + '\nthis.__value = ' + exposeExpr + ';', sandbox);
  return sandbox.__value;
}

const bridgeCode = slice('function usageFiberOf(node) {', 'function usageOfficialContext() {');
test('空会话只有 model provider 时也能读到模型选项', () => {
  const model = { options: [{ id: 'm-default', name: '默认模型' }, { id: 'm-fast', name: '快速模型' }], selectedModel: { id: 'm-default', name: '默认模型', supportsReasoning: true }, onChange() {} };
  const bridge = run(bridgeCode, { document: { querySelectorAll: (sel) => (sel === '[data-cr-input-toolbar]' ? [{ __reactFiber$t: { memoizedProps: { providers: { model } }, return: null } }] : []) } }, 'usageProviderBridge()');
  assert.equal(bridge.model.options.length, 2); assert.equal(bridge.contextUsage, undefined);
  const full = { contextUsage: { usageByCategory: {} }, model };
  const fullBridge = run(bridgeCode, { document: { querySelectorAll: () => [{ __reactFiber$t: { memoizedProps: { providers: full }, return: null } }] } }, 'usageProviderBridge()');
  assert.equal(fullBridge.contextUsage, full.contextUsage);
});
function officialFrom(providers) {
  const code = slice('function usageNumber(value) {', 'function usageEffortLevels(official) {');
  const node = { __reactFiber$t: { memoizedProps: { providers }, return: null } };
  return run(code, { conversationUsage: { domContextWindows: null, domContextWindowsAt: 0, lastEffort: '' }, document: { querySelectorAll: (sel) => (sel === '[data-cr-input-toolbar]' ? [node] : []) } }, 'usageOfficialContext()');
}
test('空会话按模型档位展开窗口，字符串档位归一为数字', () => {
  const empty = officialFrom({
    model: {
      options: [{ id: 'm-flash', name: 'Flash', supportedContextWindows: [300000, 600000, 1000000], defaultContextLength: 300000, supportsReasoning: true }],
      selectedModel: { id: 'm-flash', name: 'Flash', supportsReasoning: true, isThinking: true },
      onChange() {},
    },
  });
  assert.deepEqual(Array.from(empty.lengths), [300000, 600000, 1000000]); assert.equal(empty.selectedLength, 300000); assert.equal(empty.limit, 300000);
  const writes = [];
  const labeled = officialFrom({
    contextUsage: {
      contextWindowControl: { props: { lengths: ['300K', '600K', '1M'], selectedLength: '600K', onChange: (value) => writes.push(value) } },
      usageByCategory: {}, maxAllowedSize: '300K',
    },
    model: { selectedModel: { id: 'm1', name: '模型一' }, options: [{ id: 'm1', name: '模型一' }] },
  });
  assert.deepEqual(Array.from(labeled.lengths), [300000, 600000, 1000000]); assert.equal(labeled.selectedLength, 600000); assert.equal(labeled.limit, 300000);
  labeled.onContextWindow(600000); assert.deepEqual(writes, ['600K']);
});
function adapt(selector, innerProps) {
  const code = slice('function usageNumber(value) {', 'function usageProvidersFromNode(node) {');
  const expr = innerProps
    ? 'usageAdaptCodebuddyProviders({ inputProps: { modelSelector: selector } })'
    : 'usageAdaptCodebuddyProviders({ modelSelector: selector })';
  return run(code, { selector, document: { querySelectorAll: () => [] } }, expr);
}
test('模型选择器适配：CN 对象档位、国际版数字档位与合并去重', () => {
  const cnCalls = [];
  const cn = adapt({
    selectedId: 'hy4flash-free', selectedIsThinking: true, selectedReasoningEffort: 'high', selectedContextLength: '960K',
    selectedModel: { id: 'hy4flash-free', name: 'Hy4 flash', supportsReasoning: true, maxInputTokens: 960000, maxAllowedSize: 1000000 },
    options: [{
      id: 'hy4flash-free', label: 'Hy4 flash', supportsReasoning: true,
      contextLengths: [{ label: '300K', tokens: 300000 }, { label: '600K', tokens: 600000 }, { label: '960K', tokens: 960000 }],
    }],
    onChange: (id) => cnCalls.push(id),
    onThinkingPreferenceChange() {},
    onEffortPreferenceChange() {},
    onContextLengthChange(modelId, length) { cnCalls.push([modelId, length]); },
  });
  assert.equal(cn.model.selectedModel.id, 'hy4flash-free');
  assert.deepEqual(Array.from(cn.contextUsage.contextWindowControl.props.lengths), [300000, 600000, 960000]); assert.equal(cn.contextUsage.contextWindowControl.props.selectedLength, 960000); assert.equal(cn.contextUsage.maxAllowedSize, 960000);
  cn.model.onChange({ id: 'hy4std' }); cn.model.onContextWindowChange('hy4flash-free', 600000); assert.deepEqual(cnCalls, ['hy4std', ['hy4flash-free', '600K']]);

  const intlCalls = [];
  const intl = adapt({
    selectedId: 'claude-sonnet-4',
    selectedModel: { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', selectedContextWindow: 300000 },
    options: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', supportedContextWindows: [200000, 300000, 1000000], selectedContextWindow: 300000 }],
    onChange() {},
    onThinkingPreferenceChange() {},
    onEffortPreferenceChange() {},
    onContextLengthChange(modelId, value) { intlCalls.push([modelId, value]); },
  });
  assert.deepEqual(Array.from(intl.contextUsage.contextWindowControl.props.lengths), [200000, 300000, 1000000]); assert.equal(intl.contextUsage.contextWindowControl.props.selectedLength, 300000);
  intl.model.onContextWindowChange('claude-sonnet-4', 1000000); assert.deepEqual(intlCalls[0], ['claude-sonnet-4', 1000000]);

  const mergedCalls = [];
  const merged = adapt({
    selectedId: 'model-cn', selectedModel: { id: 'model-cn', name: 'CN 模型' },
    options: [{ id: 'model-cn', label: 'CN 模型', contextLengths: [{ label: '300K', tokens: 300000 }], supportedContextWindows: [300000, 1000000] }],
    onChange() {}, onThinkingPreferenceChange() {}, onEffortPreferenceChange() {},
    onContextLengthChange(modelId, value) { mergedCalls.push([modelId, value]); },
  }, true);
  assert.deepEqual(Array.from(merged.contextUsage.contextWindowControl.props.lengths), [300000, 1000000]);
  merged.model.onContextWindowChange('model-cn', 300000); assert.deepEqual(mergedCalls[0], ['model-cn', '300K']);
});
test('模型选择器字符串窗口值能解析为 token 上限', () => {
  const compat = require('../../workbuddy-compat.js');
  const element = {
    __reactFiber$t: {
      memoizedProps: {
        provider: { selectedModel: { id: 'm-str', name: '字符串窗口模型' }, selectedContextWindow: '600K', supportedContextWindows: ['300K', '600K'] },
      },
      return: null,
    },
  };
  const state = compat.findModelSelectorState({ querySelector: (sel) => (String(sel).indexOf('cr-model-selector') >= 0 ? element : null) });
  assert.ok(state);
  assert.equal(state.contextLimit, 600000);
  assert.deepEqual(Array.from(state.supportedContextWindows), ['300K', '600K']);
});
test('模型选择器档位从 DOM fiber 补读并缓存 1.5 秒', () => {
  const code = slice('function usageNumber(value) {', 'function usageProviderBridge() {');
  const provider = { selectedModel: { id: 'm-intl' }, supportedContextWindows: [200000, 1000000], selectedContextWindow: 200000 };
  const node = { __reactFiber$t: { memoizedProps: { provider }, return: null } };
  const readWindows = run(code, {
    conversationUsage: {},
    document: { querySelectorAll: (sel) => (String(sel).indexOf('model-selector') >= 0 ? [node] : []) },
  }, 'usageDomContextWindows');
  assert.deepEqual(Array.from(readWindows()), [200000, 1000000]);
  provider.supportedContextWindows = [500000];
  assert.deepEqual(Array.from(readWindows()), [200000, 1000000]);
});
test('按模型记住窗口与强度：落盘结构与字段清理', () => {
  const code = slice('var USAGE_MODEL_PREFS_KEY', '// 切模型只走宿主真实通道');
  const store = new Map();
  const api = run(code, {
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n > 0 ? n : 0; },
    localStorage: { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)) },
  }, '{ pref: usageModelPref, remember: rememberUsageModelPref, length: usageModelPrefLength, thinkIndex: usageModelPrefThinkIndex }');
  api.remember('m-a', { contextLength: 600000, effort: 'max', thinking: true });
  api.remember('m-b', { thinking: false });
  assert.deepEqual(JSON.parse(store.get('wbs-usage-model-prefs-v1')).models['m-a'], { contextLength: 600000, effort: 'max', thinking: true });
  assert.equal(api.length('m-a'), 600000);
  assert.equal(api.thinkIndex('m-a', [{ value: 'high', label: '高' }, { value: 'max', label: '极致' }]), 1);
  assert.equal(api.thinkIndex('m-a', [{ value: 'high', label: '高' }]), -1);
  assert.equal(api.thinkIndex('m-b', [{ value: 'off', label: '无' }, { value: 'high', label: '高' }]), 0);
  api.remember('m-a', { effort: '' });
  assert.equal(api.pref('m-a').effort, undefined);
  assert.equal(api.length('m-a'), 600000);
  api.remember('m-a', { contextLength: 0 });
  assert.equal(api.pref('m-a').contextLength, undefined);
});
function prefsLive(overrides = {}) {
  const calls = [];
  return {
    modelId: 'm-a', lengths: [300000, 600000], selectedLength: 300000, efforts: ['high', 'max'],
    isThinking: true, effort: 'high', canDisableThinking: true, calls,
    onContextWindow: (length) => calls.push(['context', length]), onEffort: (level) => calls.push(['effort', level]),
    onThinking: (on) => calls.push(['thinking', on]), ...overrides,
  };
}
function alignBox(pref, live, prefModelId = 'm-a') {
  const code = slice('function usageModelPrefAlign(official) {', '// 变更签名：流式期间');
  const calls = [];
  const drafts = [];
  const conversationUsage = { surfaceId: 's1', configuring: false, draggingSlider: '', modelSwitchAt: 0 };
  const align = run(code, {
    conversationUsage,
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
    usageHostStreaming: () => false,
    usageModelPref: (id) => (String(id) === String(prefModelId) ? pref : null),
    usageThinkStops: () => (pref && pref.thinking === false ? { stops: [{ value: 'off', label: '无' }, { value: 'high', label: '高' }], locked: false } : { stops: [{ value: 'high', label: '高' }, { value: 'max', label: '极致' }], locked: false }),
    usageThinkIndex: (official, stops) => { const i = stops.findIndex((stop) => stop.value === official.effort); return i < 0 ? stops.length - 1 : i; },
    usageModelPrefThinkIndex: (modelId, stops) => { const value = pref && (pref.thinking === false ? 'off' : String(pref.effort || '')); return value ? stops.findIndex((stop) => stop.value === value) : -1; },
    setUsageSliderDraft: (kind, value) => drafts.push([kind, value]),
    usageWindowLabel: (value) => Math.round(value / 1000) + 'K',
    usageOfficialContext: () => live,
    syncUsageOfficialViews: (delay) => calls.push(['sync', delay]),
  }, 'usageModelPrefAlign');
  return { align, calls, drafts, conversationUsage };
}
test('按模型自动对齐窗口与强度，同一会话只写一次', () => {
  const live = prefsLive();
  const box = alignBox({ contextLength: 600000, effort: 'max', thinking: true }, live);
  box.align(live);
  assert.deepEqual(live.calls, [['context', 600000], ['effort', 'max']]); assert.deepEqual(box.drafts, [['context', 600000], ['thinking', 'max']]);
  assert.deepEqual(box.calls.filter((c) => c[0] === 'sync'), [['sync', 300], ['sync', 900]]); assert.equal(box.conversationUsage.officialCacheAt, 0);
  live.calls.length = 0; box.align(live); assert.deepEqual(live.calls, []);
  box.conversationUsage.surfaceId = 's2'; box.align(live); assert.deepEqual(live.calls, [['context', 600000], ['effort', 'max']]);
});
test('对齐只写模型支持的档位，关思考偏好可恢复', () => {
  const unsupported = prefsLive({ lengths: [300000], selectedLength: 300000 });
  const a = alignBox({ contextLength: 960000, effort: 'max', thinking: true }, unsupported);
  a.align(unsupported);
  assert.deepEqual(unsupported.calls.filter((c) => c[0] === 'context'), []);
  const offLive = prefsLive();
  const b = alignBox({ thinking: false }, offLive);
  b.align(offLive);
  assert.deepEqual(offLive.calls, [['thinking', false]]);
  const other = prefsLive({ modelId: 'm-other' });
  const c = alignBox({ contextLength: 600000 }, other);
  c.align(other);
  assert.deepEqual(other.calls, []);
});
test('换模型时带上该模型记住的思考强度', () => {
  const code = slice('function usageSwitchModelTo(nextId) {', 'function closeUsageModelMenu() {');
  const changes = [];
  const switchTo = run(code, {
    conversationUsage: { modelOfficial: null },
    usageProviderBridge: () => ({
      model: {
        selectedModel: { id: 'm-old', reasoningEffort: 'high', isThinking: true },
        options: [
          { id: 'm-old', supportsReasoning: true },
          { id: 'm-new', supportsReasoning: true, supportedEfforts: ['low', 'max'], canDisableThinking: true },
        ],
        onChange: (next) => changes.push(next),
      },
    }),
    usageModelPref: (id) => (id === 'm-new' ? { effort: 'max', thinking: true } : null),
  }, 'usageSwitchModelTo');
  assert.equal(switchTo('m-new'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(changes[0])), { id: 'm-new', isThinking: true, reasoningEffort: 'max' });
});
test('主题强调色铺到机器人入口、模型菜单、样式面板与浮层变量', () => {
  const helper = slice('function panelThemeDarkFromMarkers() {', '\nif (typeof module !==');
  const code = helper + '\n' + slice('function usageAccentSoft(hex, alpha) {', 'function collapseUsageDetailIfIdle() {');
  const written = {};
  const makeNode = (owner) => ({ style: { setProperty(name, value) { (written[owner] = written[owner] || {})[name] = value; } }, setAttribute() {}, querySelector() { return { setAttribute() {} }; } });
  const theme = { key: 'claude', name: 'Claude', accent: '#d97757', star: '#ffedd5', fill: 'linear-gradient(90deg,#b45309,#d97757)', energy: 'linear-gradient(90deg,#b45309,#d97757)', rail: 'linear-gradient(90deg,#7c2d12,#d97757)' };
  run(code, {
    conversationUsage: { popover: makeNode('popover'), launcher: makeNode('launcher'), modelMenu: makeNode('menu'), sliderConfig: makeNode('config') },
    USAGE_SLIDER_THEMES: [theme], wbsUsagePref: () => 'claude',
    document: { documentElement: { getAttribute: () => '', className: '' }, body: null, querySelectorAll: () => [] },
    window: { getComputedStyle: () => ({ backgroundColor: '' }) },
  }, 'applyUsageSliderStyle()');
  for (const owner of ['launcher', 'menu', 'config']) { assert.equal(written[owner]['--wbs-usage-accent'], '#d97757'); assert.match(written[owner]['--wbs-usage-accent-soft'], /^rgba\(217,119,87,/); }
  assert.equal(written.popover['--wbs-usage-accent'], '#d97757'); assert.equal(written.popover['--wbs-slider-star'], '#ffedd5');
  assert.match(written.popover['--wbs-slider-fill'], /#b45309/); assert.match(written.popover['--wbs-slider-energy-bg'], /#b45309/); assert.match(written.popover['--wbs-usage-theme-rail'], /linear-gradient/);
});
