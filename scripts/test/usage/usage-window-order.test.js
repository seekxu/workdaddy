'use strict';
// daddy 小窗默认布局与设置顺序：滑条在前，再上下文占用、模型选择、模型额度。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function pick(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start > 0 && end > start, '源码切片缺失: ' + startMarker);
  return injectSource.slice(start, end);
}

const orderCode = [
  pick("var USAGE_MODULE_ORDER_KEY = 'wbs-usage-module-order-v2';", '    function readUsageOrder(key, fallback) {'),
  pick('    function readUsageOrder(key, fallback) {', '    function usageModuleNodes(name) {'),
  pick('    function usageModuleNodes(name) {', '    function currentUsageModuleOrder() {'),
].join('\n');
const layoutCode = pick('    function applyUsageLayout() {', '    // 各套主题只有这一份视觉参数');
const settingsCode = pick('    var WBS_USAGE_MODULES = [', '    function usageModuleOn(key) {');

function createSandbox(savedOrder) {
  const store = new Map();
  if (savedOrder !== undefined) {
    store.set('wbs-usage-module-order-v2', JSON.stringify(savedOrder));
  }
  const children = [];
  const moduleNodes = {};
  const popover = {
    children,
    appendChild(node) {
      const at = children.indexOf(node);
      if (at >= 0) children.splice(at, 1);
      children.push(node);
    },
    querySelector(selector) {
      const match = /^\[data-usage-module="([^"]+)"\]$/.exec(selector || '');
      if (match) return moduleNodes[match[1]] || null;
      return null;
    },
  };
  ['context', 'model', 'quota', 'controls'].forEach((name) => {
    moduleNodes[name] = { name, setAttribute() {} };
  });
  const sandbox = {
    localStorage: {
      getItem(key) { return store.has(key) ? store.get(key) : null; },
      setItem(key, value) { store.set(key, String(value)); },
    },
    WBS_USAGE_TILES: [],
    conversationUsage: {
      popover, interacting: false, configuring: false, layoutSig: '',
    },
    wbsUsagePlacement() { return 'pop'; },
    usageVisibleWindowModules() { return ['contextSlider', 'thinkingSlider', 'context', 'models', 'quota']; },
    applyUsageSliderVisibility() {},
    syncUsageSliderConfig() {},
    syncUsageEmptyState() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(orderCode + '\n' + layoutCode + '\n' + settingsCode + `
    this.__api = {
      USAGE_MODULE_ORDER_KEY,
      usageModuleOrder,
      writeUsageOrder,
      applyUsageLayout,
      WBS_USAGE_MODULES,
    };
  `, sandbox, { filename: 'usage-window-order.extracted.js' });
  return { api: sandbox.__api, popover, moduleNodes, store };
}

test('小窗默认模块顺序：滑条在前，其后上下文占用、模型选择、模型额度', () => {
  const box = createSandbox();
  assert.deepEqual(
    Array.from(box.api.usageModuleOrder()),
    ['controls', 'context', 'model', 'quota'],
    '未保存顺序时默认从上到下为滑条、上下文占用、模型选择、模型额度'
  );
  box.api.applyUsageLayout();
  assert.deepEqual(
    box.popover.children.map((node) => node.name),
    ['controls', 'context', 'model', 'quota'],
    'applyUsageLayout 按默认顺序重排小窗模块'
  );
});

test('设置里的显示内容默认依次为上下文窗口、思考强度、上下文占用、模型选择、模型额度', () => {
  const box = createSandbox();
  const modules = Array.from(box.api.WBS_USAGE_MODULES);
  assert.deepEqual(
    modules.map((item) => item.key),
    ['contextSlider', 'thinkingSlider', 'context', 'models', 'quota'],
    '设置列表顺序与默认小窗布局一致'
  );
  assert.deepEqual(
    modules.map((item) => item.label),
    ['上下文窗口', '思考强度', '上下文占用', '模型选择', '模型额度']
  );
});

test('用户手动拖动保存的顺序继续生效', () => {
  const box = createSandbox(['quota', 'context', 'model', 'controls']);
  assert.deepEqual(
    Array.from(box.api.usageModuleOrder()),
    ['quota', 'context', 'model', 'controls'],
    '已保存的自定义顺序不被默认值覆盖'
  );
  box.api.applyUsageLayout();
  assert.deepEqual(
    box.popover.children.map((node) => node.name),
    ['quota', 'context', 'model', 'controls']
  );
});
