'use strict';

// 占用网格与悬浮明细行为锁。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'scripts/inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function gridApi() {
  const start = injectSource.indexOf('function usageDistributePercents(values, percentage)'), end = injectSource.indexOf('function usageGridNode()');
  const colorStart = injectSource.indexOf('var WBS_USAGE_CATEGORY_SLOT = {'), colorEnd = injectSource.indexOf('var USAGE_SLIDER_KNOB = 24;');
  assert.ok(start > 0 && end > start && colorStart > 0 && colorEnd > colorStart);
  const sandbox = { Math, Number, isFinite, Object, Array, String };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(colorStart, colorEnd) + '\n' + injectSource.slice(start, end) + '\nthis.grid = { usageDistributePercents, usageBreakdownModel, usageContextGridCells, usageGridCellBackground, usageContextGridLimit, usageContextGridCellCount, WBS_USAGE_GRID_COLUMNS, WBS_USAGE_GRID_FREE_KEY };', sandbox);
  return sandbox.grid;
}
const parts = (list) => list.map(([key, label, value]) => ({ key, label, value }));
const SAMPLE = parts([['conversation', '对话消息', 427], ['tools', '工具及子智能体', 101], ['mcp', '连接器及MCP', 15]]);
const PERCENTS = [42.7, 10.1, 1.5];

function keyNode(key) {
  const classes = {}, toggles = [];
  return { key, toggles, getAttribute: (name) => (name === 'data-key' ? key : null), classList: { toggle(name, on) { classes[name] = !!on; toggles.push([name, !!on]); }, contains: (name) => !!classes[name] } };
}
function footHarness() {
  const make = () => {
    const state = { textContent: '', style: {}, toggles: [], isFree: false };
    state.classList = { toggle(name, on) { state.toggles.push([name, !!on]); if (name === 'is-free') state.isFree = !!on; }, remove(name) { state.toggles.push([name, false]); if (name === 'is-free') state.isFree = false; } };
    return state;
  };
  const children = { '.wbs-session-usage-grid-chip': make(), '.wbs-session-usage-grid-label': make(), '.wbs-session-usage-grid-row-value': make(), '.wbs-session-usage-grid-row-pct': make() };
  const foot = make(); foot.hidden = true; foot.querySelector = (selector) => children[selector] || null;
  const info = { model: { pct: 54, parts: parts([['conversation', '对话消息', 128600], ['tools', '工具及子智能体', 16400]]), percents: [42.7, 10.1] }, freeTokens: 46000 };
  const cells = [keyNode('conversation'), keyNode('tools')], rows = [keyNode('conversation'), keyNode('tools')], i18n = [];
  const conversationUsage = { gridWindow: { querySelector: (selector) => (selector === '.wbs-session-usage-grid-foot' ? foot : null) }, gridCells: cells, gridCellsShown: 2, gridInfo: info };
  const sandbox = {
    Math, Number, String, WBS_USAGE_GRID_FREE_KEY: '__free', conversationUsage, document: { querySelectorAll: (selector) => (selector === '.wbs-session-usage-grid-row' ? rows : []) },
    formatUsageTokens: (value) => Math.round(value / 1000) + 'K', formatUsagePercent: (value) => Number(value).toFixed(1) + '%', usageSeriesColor: (key, index) => 'slot:' + key + ':' + index, applyI18n: (node) => i18n.push(node.textContent),
  };
  vm.createContext(sandbox);
  const src = injectSource.slice(injectSource.indexOf('function updateUsageGridFoot('), injectSource.indexOf('function renderUsageHeroBreakdown('));
  vm.runInContext(src + '\nthis.api = { updateFoot: updateUsageGridFoot, hoverKey: usageGridHoverKey, hot: usageGridHot };', sandbox);
  return { api: sandbox.api, foot, children, cells, rows, conversationUsage, i18n };
}

test('整窗格数随上下文窗口放大，分母与百分比共用生效上限', () => {
  const api = gridApi();
  assert.equal(api.WBS_USAGE_GRID_COLUMNS, 24);
  assert.equal(api.usageContextGridCellCount(300000), 216); assert.equal(api.usageContextGridCellCount(1000000), 672); assert.equal(api.usageContextGridCellCount(128000), 120); assert.equal(api.usageContextGridCellCount(0), 240);
  assert.equal(api.usageContextGridCells(parts([['conversation', '对话消息', 1]]), [50], 216).length, 216); assert.equal(api.usageContextGridCells(parts([['conversation', '对话消息', 1]]), [50], 672).length, 672);
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 1000000 }, limitTokens: 300000 }), 300000);
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 600000, limit: 960000 }, limitTokens: 0 }), 960000);
  assert.equal(api.usageContextGridLimit({ official: { selectedLength: 600000 }, limitTokens: 0 }), 600000);
  assert.ok(api.usageContextGridLimit({ official: { selectedLength: 300000 }, limitTokens: 1000000 }) > api.usageContextGridLimit({ official: { selectedLength: 300000 }, limitTokens: 600000 }));
});

test('占用从第一行连续铺满，一格一色，剩余与空数据都落在底部', () => {
  const api = gridApi(), cells = api.usageContextGridCells(SAMPLE, PERCENTS, 240), firstFree = cells.findIndex((cell) => cell.free);
  assert.equal(firstFree, 130); assert.equal(cells[0].key, 'conversation'); assert.equal(cells[101].key, 'conversation'); assert.equal(cells[102].key, 'tools'); assert.equal(cells[126].key, 'tools'); assert.equal(cells[127].key, 'mcp'); assert.equal(cells[129].full, true);
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    if (i < firstFree) { assert.equal(cell.free, false); assert.equal(cell.segments.length, 1); assert.ok(!/gradient|transparent/.test(api.usageGridCellBackground(cell))); }
    else { assert.equal(cell.free, true); assert.equal(cell.key, api.WBS_USAGE_GRID_FREE_KEY); assert.equal(cell.segments.length, 0); assert.equal(api.usageGridCellBackground(cell), ''); }
  }
  assert.equal(api.usageGridCellBackground(cells[0]), 'var(--wbs-cat-3)'); assert.equal(api.usageGridCellBackground(cells[110]), 'var(--wbs-cat-2)'); assert.equal(api.usageGridCellBackground(cells[128]), 'var(--wbs-cat-4)');
  const model = api.usageBreakdownModel({ contextPct: 54, breakdownParts: parts([['systemPrompt', '系统提示词', 2900], ['tools', '工具及子智能体', 16400], ['conversation', '对话消息', 128600], ['mcp', '连接器及MCP', 13800], ['skills', '技能', 1400]]) });
  assert.equal(model.parts[0].key, 'conversation'); assert.equal(Math.round(model.percents.reduce((a, b) => a + b, 0) * 10) / 10, 54);
  const owned = api.usageContextGridCells(model.parts, model.percents, 200); assert.equal(owned.filter((cell) => !cell.free).length, 108); assert.ok(owned.slice(0, 108).every((cell) => !cell.free) && owned.slice(108).every((cell) => cell.free));
  assert.ok(api.usageContextGridCells([], [], 200).every((cell) => cell.free)); const empty = api.usageBreakdownModel({ contextPct: null, breakdownParts: [] }); assert.equal(empty.pct, 0); assert.equal(empty.percents.length, 0);
});

test('高亮按分类自身颜色联动格子、明细行与底部单行，未命中回全览', () => {
  const h = footHarness(), api = h.api;
  api.hot('tools');
  assert.equal(h.conversationUsage.gridHotKey, 'tools'); assert.equal(h.cells[1].classList.contains('is-hot'), true); assert.equal(h.cells[0].classList.contains('is-dim'), true); assert.equal(h.rows[1].classList.contains('is-hot'), true);
  assert.equal(h.foot.hidden, false); assert.equal(h.foot.isFree, false); assert.equal(h.children['.wbs-session-usage-grid-chip'].style.background, 'slot:tools:1'); assert.equal(h.children['.wbs-session-usage-grid-label'].textContent, '工具及子智能体');
  assert.equal(h.children['.wbs-session-usage-grid-row-value'].textContent, '16K'); assert.equal(h.children['.wbs-session-usage-grid-row-pct'].textContent, '10.1%'); assert.deepEqual(h.i18n, ['工具及子智能体']);
  const toggles = h.cells[0].toggles.length; api.hot('tools'); assert.equal(h.cells[0].toggles.length, toggles); assert.equal(h.i18n.length, 1);
  api.hot('__free'); assert.equal(h.foot.isFree, true); assert.equal(h.children['.wbs-session-usage-grid-label'].textContent, '剩余'); assert.equal(h.children['.wbs-session-usage-grid-row-value'].textContent, '46K'); assert.equal(h.children['.wbs-session-usage-grid-row-pct'].textContent, '46.0%'); assert.equal(h.children['.wbs-session-usage-grid-chip'].style.background, '');
  api.hot(''); assert.equal(h.foot.hidden, true); assert.equal(h.foot.isFree, false); assert.equal(h.cells[1].classList.contains('is-hot'), false);
  const hit = (key) => ({ closest: (selector) => (selector.includes(',') ? { getAttribute: () => key } : null) });
  assert.equal(api.hoverKey(hit('conversation')), 'conversation'); assert.equal(api.hoverKey(hit('')), ''); assert.equal(api.hoverKey({ closest: (selector) => (selector.includes('grid-cells') ? {} : null) }), null); assert.equal(api.hoverKey({ closest: () => null }), ''); assert.equal(api.hoverKey(null), '');
});

test('设置模式与空任务不弹网格，收起时先隐藏再清选中并缩回读数', () => {
  const src = injectSource.slice(injectSource.indexOf('function hideUsageContextGrid()'), injectSource.indexOf('function usageWindowLabel(length)'));
  const head = { classList: { remove(name) { this.removed = name; } } }, order = [], node = { hidden: true }, hero = { idle: true, classList: { contains: (name) => name === 'is-task-idle' && hero.idle } };
  const popover = { hidden: false, querySelector: (selector) => (selector === '.wbs-session-usage-hero' ? hero : selector === '.wbs-session-usage-hero-head' ? head : null) };
  const conversationUsage = { configuring: true, popover, metrics: {}, gridWindow: node };
  const sandbox = { conversationUsage, popover, usageGridNode: () => node, renderUsageContextGrid: () => order.push('render'), positionUsageContextGrid: () => order.push('position'), usageGridHot: (key) => order.push('hot:' + key + ':' + node.hidden) };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.api = { hide: hideUsageContextGrid, show: showUsageContextGrid };', sandbox);
  sandbox.api.show(); assert.equal(node.hidden, true, '设置模式下悬浮不弹出');
  conversationUsage.configuring = false; sandbox.api.show(); assert.equal(node.hidden, true, '空任务不弹空网格'); assert.deepEqual(order, []);
  hero.idle = false; sandbox.api.show(); assert.equal(node.hidden, false); assert.deepEqual(order, ['render', 'position']);
  order.length = 0; sandbox.api.hide(); assert.equal(node.hidden, true); assert.equal(head.classList.removed, 'is-active'); assert.deepEqual(order, ['hot::true']);
});

test('联合悬浮区包含模块与外侧网格，短间隙保持不收起', () => {
  const src = injectSource.slice(injectSource.indexOf('function usageRectGapContains('), injectSource.indexOf('function usageGridNode()'));
  const box = { Math, Number, conversationUsage: { popover: null, gridWindow: null } };
  vm.createContext(box); vm.runInContext(src + '\nthis.contains = usageContextHoverZoneContains;', box);
  const hero = { getBoundingClientRect: () => ({ left: 100, top: 100, right: 300, bottom: 140, width: 200, height: 40 }) }, grid = { hidden: false, getBoundingClientRect: () => ({ left: 310, top: 90, right: 500, bottom: 300, width: 190, height: 210 }) };
  box.conversationUsage.popover = { querySelector: () => hero }; box.conversationUsage.gridWindow = grid;
  assert.equal(box.contains(150, 120), true); assert.equal(box.contains(305, 120), true); assert.equal(box.contains(510, 120), false);
  grid.hidden = true; assert.equal(box.contains(350, 200), false); assert.equal(box.contains(200, 160), false);
});

test('上下文折叠后网格纵向贴着折叠行，展开后回到液罐顶边', () => {
  const src = injectSource.slice(injectSource.indexOf('function positionUsageContextGrid()'), injectSource.indexOf('function hideUsageContextGrid()'));
  const node = { hidden: false, offsetHeight: 200, style: { setProperty(name, value) { this[name] = value; } }, querySelector: () => ({ children: new Array(240) }) };
  const rects = { popover: { left: 1633, top: 80, right: 1912, bottom: 554, width: 279, height: 474 }, bar: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }, hero: { left: 1646, top: 266, right: 1899, bottom: 298, width: 253, height: 32 } };
  const popover = { getBoundingClientRect: () => rects.popover, querySelector: (selector) => selector === '.wbs-session-usage-hero-bar' ? { getBoundingClientRect: () => rects.bar } : selector === '.wbs-session-usage-hero' ? { getBoundingClientRect: () => rects.hero } : null };
  const box = { Math, Number, isFinite, Object, Array, String, WBS_USAGE_GRID_COLUMNS: 24, conversationUsage: { gridWindow: node, popover }, window: { innerWidth: 1920, innerHeight: 1032, getComputedStyle: () => ({ getPropertyValue: () => '' }) } };
  const helperStart = injectSource.indexOf('function placeFloatNearRect(');
  const helperEnd = injectSource.indexOf('\nif (typeof module !==', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, '缺少 placeFloatNearRect');
  vm.createContext(box); vm.runInContext(injectSource.slice(helperStart, helperEnd) + '\n' + src + '\nthis.position = positionUsageContextGrid;', box);
  box.position(); assert.equal(node.style.left, '1315px'); assert.equal(node.style.top, '266px'); assert.equal(node.style.width, '308px'); assert.equal(node.style['--wbs-grid-cell'], '10px');
  rects.hero = { ...rects.hero, top: 430, bottom: 462 }; box.position(); assert.equal(node.style.top, '430px');
  rects.bar = { left: 1654, top: 274, right: 1704, bottom: 417, width: 50, height: 143 }; box.position(); assert.equal(node.style.top, '274px');
});

function dragHarness(from, to, name) {
  const src = injectSource.slice(injectSource.indexOf(from), injectSource.indexOf(to)), handlers = { doc: {}, handle: {} }, grid = { hidden: false };
  const popover = { hidden: false, style: {}, classList: { add() {}, remove() {} }, getBoundingClientRect: () => ({ left: 100, top: 100, width: 240, height: 300 }) };
  const handle = { addEventListener(type, fn) { handlers.handle[type] = fn; }, removeEventListener(type) { delete handlers.handle[type]; }, setPointerCapture() {}, releasePointerCapture() {} };
  const box = {
    Math, Date, isFinite, parseFloat, conversationUsage: { interacting: false }, popover, handle, localStorage: { setItem() {} },
    document: { addEventListener(type, fn) { handlers.doc[type] = fn; }, removeEventListener(type) { delete handlers.doc[type]; } },
    window: { innerWidth: 1440, innerHeight: 900, getComputedStyle: () => ({ left: '100px', top: '100px', width: '240px', height: '300px' }) },
    listen(target, type, fn) { (target === handle ? handlers.handle : handlers.doc)[type] = fn; },
    hideUsageContextGrid() { grid.hidden = true; }, pinUsageDetail() {}, scheduleHideUsageDetail() {}, positionUsageSliderConfig() {}, clampUsagePopover(left, top) { return { left, top }; }, usageSyncWidthClasses() {}, saveUsagePopoverPos() {}, positionUsagePopover() {}, clearUsagePopoverPos() {}, USAGE_POPOVER_MIN_WIDTH: 140, USAGE_POPOVER_MAX_WIDTH: 420, USAGE_POPOVER_WIDTH_KEY: 'wbs-usage-width',
  };
  vm.createContext(box); vm.runInContext(src + '\nthis.start = ' + name + ';', box); box.start(popover, handle);
  return { handlers, grid };
}

test('拖动或调宽小窗立即收起网格，单击与抖动不误收', () => {
  const drag = dragHarness('function wireUsagePopoverDrag(', 'function wireUsagePopoverResize(', 'wireUsagePopoverDrag');
  drag.handlers.handle.pointerdown({ button: 0, clientX: 200, clientY: 110, pointerId: 1, cancelable: true, preventDefault() {}, target: {} }); assert.equal(drag.grid.hidden, false);
  drag.handlers.doc.pointermove({ clientX: 201, clientY: 110, cancelable: true, preventDefault() {} }); assert.equal(drag.grid.hidden, false);
  drag.handlers.doc.pointermove({ clientX: 260, clientY: 110, cancelable: true, preventDefault() {} }); assert.equal(drag.grid.hidden, true);
  const resize = dragHarness('function wireUsagePopoverResize(', '// 布局顺序：模块顺序与瓦片顺序各自落盘', 'wireUsagePopoverResize');
  resize.handlers.handle.pointerdown({ button: 0, clientX: 100, clientY: 200, pointerId: 1, cancelable: true, preventDefault() {}, target: {} }); assert.equal(resize.grid.hidden, false);
  resize.handlers.doc.pointermove({ clientX: 60, clientY: 200, cancelable: true, preventDefault() {} }); assert.equal(resize.grid.hidden, true);
});

test('网格样式、悬浮绑定与重绘重放高亮守住关键契约', () => {
  const rule = (selector) => (injectSource.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "\\{[^']*'")) || [''])[0];
  const cellRule = rule('.wbs-session-usage-grid-cell'), hotCell = rule('.wbs-session-usage-grid-cell.is-hot'), hotFree = rule('.wbs-session-usage-grid-cell.is-free.is-hot'), gridRule = rule('.wbs-session-usage-grid');
  assert.match(cellRule, /border-radius:0/); assert.match(cellRule, /transition:none/);
  assert.match(hotCell, /opacity:1/); assert.doesNotMatch(hotCell, /box-shadow:(?!none)/); assert.match(hotFree, /var\(--wbs-usage-text/); assert.match(hotFree, /box-shadow:none/);
  assert.match(gridRule, /overflow:hidden/); assert.match(gridRule, /cursor:default/);
  assert.match(injectSource, /\.wbs-session-usage-grid-cells\{display:grid;flex:0 0 auto;grid-template-columns:repeat\(24,var\(--wbs-grid-cell\)\);gap:2px;contain:layout paint\}/);
  assert.match(injectSource, /\.wbs-session-usage-grid-cell\.is-dim\{opacity:\.16\}/);
  assert.match(injectSource, /listen\(hero, 'mouseenter', function \(\) \{\s*showUsageContextGrid\(\);\s*\}\);/);
  assert.match(injectSource, /heroHead\.classList\.add\('is-active'\);\s*usageGridHot\(''\);/);
  assert.match(injectSource, /listen\(document, 'mousemove', function \(event\) \{\s*var node = conversationUsage\.gridWindow;\s*if \(!node \|\| node\.hidden\) return;/);
  assert.doesNotMatch(injectSource, /scheduleHideUsageContextGrid|WBS_USAGE_GRID_HIDE_MS/);
  const heroBlock = injectSource.slice(injectSource.indexOf("var heroBar = el('div', 'wbs-session-usage-hero-bar');"), injectSource.indexOf("var heroSide = el('div', 'wbs-session-usage-hero-side');"));
  assert.doesNotMatch(heroBlock, /\.title\s*=|setAttribute\('title'/);
  assert.match(injectSource, /if \(codes\[i\] === code\) continue;/); assert.match(injectSource, /if \(changed\) usageGridHot\(hotKey, true\);\s*else updateUsageGridFoot\(hotKey, conversationUsage\.gridInfo\);/); assert.match(injectSource, /if \(rebuilt\) positionUsageContextGrid\(\);/);
});
