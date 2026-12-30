'use strict';

// 模型悬浮说明：清洗链接与 HTML，按语言取官方说明/活动文案，浮层挂 body 并自适应定位。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function createNode(tag, className, text) {
  const node = {
    tagName: tag, className: className || '', children: [], attributes: {}, hidden: false, isConnected: true, parentNode: null,
    style: { values: {}, setProperty(k, v) { this.values[k] = String(v); }, getPropertyValue(k) { return this.values[k] || ''; } },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    remove() { this.isConnected = false; if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((item) => item !== this); },
    getBoundingClientRect: () => (node.className === 'wbs-usage-model-info'
      ? { left: 0, top: 0, right: 240, bottom: 70, width: 240, height: 70 }
      : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  };
  let textValue = text === undefined ? '' : String(text);
  Object.defineProperty(node, 'textContent', { get: () => textValue, set(value) { textValue = String(value); if (!textValue) node.children = []; } });
  return node;
}
function createRow(id, name, rect) {
  const attrs = { 'data-usage-model-id': String(id), 'data-usage-model-name': String(name) };
  return {
    isConnected: true, parentNode: null, closest() { return this; }, contains: () => false,
    getAttribute: (key) => (Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null),
    setAttribute: (key, value) => { attrs[key] = String(value); },
    getBoundingClientRect: () => rect || { left: 20, top: 140, right: 240, bottom: 172, width: 220, height: 32 },
  };
}
function loadHoverInfo() {
  const start = injectSource.indexOf('// ── 模型悬浮说明：');
  const end = injectSource.indexOf('// 模型下拉的额度灯：', start);
  assert.ok(start > 0 && end > start, '模型悬浮说明段落必须保持独立边界');
  const mounted = [];
  const menu = {
    hidden: false, children: [], hit: null,
    contains(node) { return node === this.hit; },
    getBoundingClientRect: () => ({ left: 400, top: 80, right: 660, bottom: 380, width: 260, height: 300 }),
  };
  const popover = { hidden: false, getBoundingClientRect: () => ({ left: 670, top: 60, right: 970, bottom: 520, width: 300, height: 460 }) };
  const sandbox = {
    conversationUsage: { popover }, modelQuotaOfficial: { models: [] }, nativeTitlebarInset: () => 30, WBS_LANGUAGE: 'zh',
    document: { querySelector: () => null, elementFromPoint: () => menu.hit },
    window: {
      innerWidth: 1200, innerHeight: 800,
      getComputedStyle: () => ({ getPropertyValue: (name) => ({ '--wbs-usage-surface': '#1b1c21', '--wbs-usage-text': '#f2f3f5' }[name] || '') }),
    },
    Math, String, Array, Object, RegExp, Number, isFinite, el: createNode,
    mountPersistentOverlay(node) { mounted.push(node); node.isConnected = true; },
    usageModelRowInfo: (item) => (item && item.modelId === 'discount-only' ? { note: '已按 50% 计价 今天 14:00 结束' } : { note: '' }),
    usageDiscountRule(modelId, modelName) {
      if (!/deepseek/i.test(String(modelId || '') + ' ' + String(modelName || ''))) return null;
      return {
        infoZh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
        infoEn: 'Peak hours are Mon–Fri 09:00–12:00 and 14:00–18:00 at full price; 50% off at other times',
      };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__api = {' +
    'usageModelInfoClean, usageModelCatalogEntry, usageModelInfoLines, usageModelInfoTipNode,' +
    'hideUsageModelInfoTip, showUsageModelInfoTip, syncUsageModelInfoTip, positionUsageModelInfoTip, copyUsageModelInfoVars' +
    '}; this.__state = conversationUsage;', sandbox, { filename: 'model-hover-info.extracted.js' });
  sandbox.__state.modelMenu = menu;
  return {
    api: sandbox.__api, state: sandbox.__state, menu, mounted,
    setModels: (models) => { sandbox.modelQuotaOfficial.models = models; }, setLanguage: (language) => { sandbox.WBS_LANGUAGE = language; },
  };
}
const catalog = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: '', paidId: '', aliases: [],
    descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    descriptionEn: 'DeepSeek flagship model, supporting 1M context window, native multimodal model',
    promotions: [{ zh: '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折', en: 'Peak hours are full price; off-peak is 50% off' }] },
  { id: 'hy4flash-free', name: 'Hy4 flash', freeId: 'hy4flash-free', paidId: 'hy4flash', aliases: ['hy4free'],
    descriptionZh: '更轻量、更高效的日常主力模型', descriptionEn: 'A leaner, more efficient everyday workhorse', promotions: [] },
];
test('说明清洗：删除链接段、标签与裸链接，保留纯文本', () => {
  const { api } = loadHoverInfo();
  for (const [input, expected] of [
    ['非高峰期积分5折去使用', '非高峰期积分5折'], ['<a href="https://x.test/a">去使用</a>限时免费', '限时免费'],
    ['见 https://x.test/doc 查看', '见 查看'], ['[去使用](https://x.test) 原生多模态', '原生多模态'],
    ['<p>第一行</p><p>第二行 &amp; 更多</p>', '第一行\n第二行 & 更多'], [null, ''],
  ]) assert.equal(api.usageModelInfoClean(input), expected);
});
test('悬浮说明按语言输出，无活动文案用时段规则兜底，别名与冒号后缀可查目录', () => {
  const { api, setModels, setLanguage } = loadHoverInfo();
  setModels(catalog);
  const lines = () => Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' }));
  assert.deepEqual(lines(), [catalog[0].descriptionZh, catalog[0].promotions[0].zh]);
  setLanguage('en');
  assert.deepEqual(lines(), [catalog[0].descriptionEn, catalog[0].promotions[0].en]);
  setLanguage('zh');
  assert.equal(api.usageModelCatalogEntry('hy4free', '').id, 'hy4flash-free');
  assert.equal(api.usageModelCatalogEntry('hy4flash', '').id, 'hy4flash-free');
  assert.deepEqual(Array.from(api.usageModelInfoLines({ modelId: 'hy4flash-free', modelName: 'Hy4 flash' })), [catalog[1].descriptionZh]);
  assert.equal(api.usageModelCatalogEntry('custom-local:kimi-k3.1-pro', ''), null);
  setModels(catalog.concat([{ id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', descriptionZh: 'Kimi 旗舰', descriptionEn: 'Kimi flagship', promotions: [] }]));
  assert.equal(api.usageModelCatalogEntry('custom-local:kimi-k3.1-pro', 'Kimi · kimi-k3.1-pro:kimi-k3.1-pro').id, 'kimi-k3.1-pro');

  setModels(catalog.map((row) => ({ ...row, promotions: [] })));
  assert.equal(lines()[1], '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折');
  setLanguage('en');
  assert.equal(lines()[1], 'Peak hours are Mon–Fri 09:00–12:00 and 14:00–18:00 at full price; 50% off at other times');
  setModels([]);
  assert.deepEqual(Array.from(api.usageModelInfoLines({ modelId: 'discount-only', modelName: '折扣模型' })), ['已按 50% 计价 今天 14:00 结束']);
  assert.deepEqual(Array.from(api.usageModelInfoLines({ modelId: 'unknown', modelName: '未知' })), []);
});

test('活动文案与时段规则同时显示，链接去掉且同一句不重复', () => {
  const { api, setModels, setLanguage } = loadHoverInfo();
  setModels([{
    id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: '', paidId: '', aliases: [],
    descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    descriptionEn: 'Updated to the latest V4.1-Flash-1214, featuring a 1M-token context window and native multimodal capabilities.',
    promotions: [{ zh: '<a href="https://x.test/promo">去使用</a>12月1日–12月31日 限时免费使用', en: 'Dec 1–31: Free to use for a limited time.' }],
  }]);
  const zh = Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' }));
  assert.deepEqual(zh, [
    '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    '周一至周五 09:00–12:00 14:00–18:00 属高峰原价 非高峰期积分5折',
    '12月1日–12月31日 限时免费使用',
  ]);
  assert.ok(zh.every((line) => !/去使用/.test(line)), '活动动作链接文字不进悬浮说明');
  setLanguage('en');
  assert.deepEqual(Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' })), [
    'Updated to the latest V4.1-Flash-1214, featuring a 1M-token context window and native multimodal capabilities.',
    'Peak hours are Mon–Fri 09:00–12:00 and 14:00–18:00 at full price; 50% off at other times',
    'Dec 1–31: Free to use for a limited time.',
  ]);
  // 活动文案已经写了高峰时段规则时，时段规则不再重复追加一行。
  setLanguage('zh');
  setModels([{
    id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: '', paidId: '', aliases: [],
    descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    descriptionEn: 'Updated to the latest V4.1-Flash-1214, featuring a 1M-token context window and native multimodal capabilities.',
    promotions: [{ zh: '工作日高峰时段原价 其余时段5折', en: 'Peak hours are full price; off-peak is 50% off' }],
  }]);
  const deduped = Array.from(api.usageModelInfoLines({ modelId: 'deepseek-v4.1-flash', modelName: 'DeepSeek-V4.1-Flash' }));
  assert.deepEqual(deduped, ['已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态', '工作日高峰时段原价 其余时段5折']);
});

test('悬浮说明按行块排版并自动换行，不截断长说明', () => {
  const css = injectSource.slice(injectSource.indexOf("'.wbs-usage-model-info{"), injectSource.indexOf("'.wbs-usage-model-info[hidden]'"));
  assert.match(css, /max-width:min\(320px,calc\(100vw - 16px\)\)/, '浮层宽度上限要夹在视口内');
  assert.match(css, /white-space:normal/, '长说明要按宽度自动换行');
  assert.match(injectSource, /\.wbs-usage-model-info-line\{[^}]*overflow-wrap:break-word/, '长英文与模型名要允许断行');
  const { api, state, setModels, menu } = loadHoverInfo();
  setModels([{
    id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', freeId: '', paidId: '', aliases: [],
    descriptionZh: '已更新至 V4.1-Flash-1214最新版，支持1M上下文窗口，原生多模态',
    descriptionEn: 'Updated to the latest V4.1-Flash-1214.',
    promotions: [{ zh: '12月1日–12月31日，限时免费使用。', en: 'Dec 1–31: Free to use for a limited time.' }],
  }]);
  const row = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash');
  menu.hit = row;
  api.showUsageModelInfoTip(row);
  assert.deepEqual(state.modelTip.children.map((child) => child.className), [
    'wbs-usage-model-info-line', 'wbs-usage-model-info-line', 'wbs-usage-model-info-line',
  ], '每条说明独立成行块，由行块内部按宽度换行');
  assert.ok(state.modelTip.children.every((child) => child.getAttribute('data-wbs-i18n-skip') === '1'));
});

test('悬浮模型行显示说明浮层，未知模型与移出后隐藏', () => {
  const { api, state, setModels, mounted, menu } = loadHoverInfo();
  setModels(catalog);
  const row = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash');
  menu.hit = row;
  api.showUsageModelInfoTip(row);
  const tip = state.modelTip;
  assert.ok(tip && tip.id === 'wbs-usage-model-info' && tip.hidden === false);
  assert.deepEqual(mounted, [tip]);
  assert.equal(state.modelTipRow, row);
  assert.deepEqual(tip.children.map((child) => child.textContent), [catalog[0].descriptionZh, catalog[0].promotions[0].zh]);
  assert.ok(tip.children.every((child) => child.getAttribute('data-wbs-i18n-skip') === '1'));
  assert.equal(tip.style.getPropertyValue('--wbs-usage-surface'), '#1b1c21');
  assert.deepEqual([tip.style.left, tip.style.top], ['152px', '121px']);
  state.modelTipPointer = { x: 40, y: 150 };
  api.syncUsageModelInfoTip();
  assert.equal(state.modelTipRow, row);
  api.showUsageModelInfoTip(createRow('unknown-model', 'Unknown Model'));
  assert.equal(tip.hidden, true);
  menu.hit = null;
  api.syncUsageModelInfoTip();
  assert.equal(tip.hidden, true);
});

test('说明浮层左放不下翻到右侧，纵向夹回安全区且不压小窗', () => {
  const { api, state, menu } = loadHoverInfo();
  const row = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash');
  menu.hit = row;
  menu.getBoundingClientRect = () => ({ left: 10, top: 80, right: 270, bottom: 380, width: 260, height: 300 });
  api.showUsageModelInfoTip(row);
  const tip = state.modelTip;
  assert.equal(tip.style.left, '278px');
  menu.getBoundingClientRect = () => ({ left: 400, top: 20, right: 660, bottom: 320, width: 260, height: 300 });
  const highRow = createRow('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', { left: 420, top: 22, right: 640, bottom: 42, width: 220, height: 20 });
  menu.hit = highRow;
  api.showUsageModelInfoTip(highRow);
  assert.deepEqual([tip.style.left, tip.style.top], ['152px', '30px']);
  state.popover.getBoundingClientRect = () => ({ left: 40, top: 60, right: 340, bottom: 520, width: 300, height: 460 });
  menu.getBoundingClientRect = () => ({ left: 350, top: 80, right: 610, bottom: 380, width: 260, height: 300 });
  menu.hit = row;
  api.showUsageModelInfoTip(row);
  assert.equal(tip.style.left, '618px');
});
