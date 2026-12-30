'use strict';
// 小窗新任务态隐藏统计，上下文模块自带折叠，最窄宽度下标题与操作按钮同排。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '..', '..');
const read = (name) => fs.readFileSync(path.join(root, 'scripts', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('inject.js');
const daddyUiCss = read('daddy-ui.css');
function slice(start, end) {
  const from = injectSource.indexOf(start);
  const to = injectSource.indexOf(end, from);
  assert.ok(from > 0 && to > from, `切片必须可定位：${start}`);
  return injectSource.slice(from, to);
}
function makeHero() {
  const classes = new Set();
  const pct = { textContent: '' }, roll = { textContent: '', _wbsStatText: '' };
  const classList = { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }, contains: (name) => classes.has(name) };
  const hero = { classList, querySelector: (selector) => selector === '.wbs-session-usage-hero-pct' ? pct : selector === '.wbs-session-usage-hero-pct-roll' ? roll : null };
  return { hero, roll, classes };
}
function heroSandbox() {
  const box = {
    conversationUsage: {}, Math, Number, String, Array, Object, isFinite, wbsUsagePlacement: () => 'pop',
    usageNumber: (value) => Number(value) || 0,
    formatUsageTokens: (value) => Math.round(Number(value) / 1000) + 'K',
    formatUsagePercent: (value) => Number(value).toFixed(1) + '%',
    usageRollContextText: (node, text) => { node._wbsStatText = text; node.textContent = text; },
  };
  vm.createContext(box);
  vm.runInContext(slice('function usageTaskStarted(', 'function usageSection(') +
    '\nthis.renderHero = renderUsageContextHero; this.taskStarted = usageTaskStarted;',
    box, { filename: 'usage-hero-idle.extracted.js' });
  return box;
}
test('新任务默认隐藏上下文统计，开始任务或已有用量后显示', () => {
  const box = heroSandbox();
  const { hero, roll, classes } = makeHero();
  const empty = { contextPct: null, usedTokens: 0, limitTokens: 300000, contextLevel: 'is-ok' }, used = { ...empty, contextPct: 1, usedTokens: 1000 };
  box.conversationUsage.popover = { querySelector: (selector) => (selector === '[data-usage-section="context"]' ? hero : null) };
  box.renderHero(null, empty);
  assert.equal(classes.has('is-task-idle'), true, '新任务默认收起统计');
  assert.equal(roll.textContent, '—', '读数占位仍留在视觉隐藏节点');
  const cases = [
    [{ records: [], turns: [], models: [], calls: 0, tokens: 0, live: null }, empty, true, '空记录仍视为新任务'],
    [{ live: { phase: 'waiting' } }, empty, false, '发出第一条消息即显示统计'],
    [{ records: [{ lastTokens: 1000 }], calls: 1, tokens: 1000 }, used, false, '有历史用量时显示统计'],
    [null, used, false, '只有已用 token 时也显示统计'],
  ];
  for (const [data, metrics, idle, label] of cases) {
    box.renderHero(data, metrics);
    assert.equal(classes.has('is-task-idle'), idle, label);
  }
  assert.match(injectSource, /\.wbs-session-usage-hero\.is-task-idle \.wbs-session-usage-hero-head,\.wbs-session-usage-hero\.is-task-idle \.wbs-session-usage-hero-breakdown\{display:none\}/);
});
test('新任务悬浮上下文模块不弹出空占用网格', () => {
  let opened = 0;
  const box = {
    conversationUsage: { configuring: false, popover: { hidden: false }, metrics: { usedTokens: 0 } },
    usageGridNode() { opened += 1; return { hidden: true }; },
    renderUsageContextGrid() {}, positionUsageContextGrid() {},
  };
  vm.createContext(box);
  vm.runInContext(slice('function showUsageContextGrid()', 'function usageWindowLabel(') + '\nthis.showGrid = showUsageContextGrid;', box);
  box.conversationUsage.popover.querySelector = () => ({ classList: { contains: (name) => name === 'is-task-idle' } });
  box.showGrid();
  assert.equal(opened, 0, '新任务不弹网格');
  box.conversationUsage.popover.querySelector = () => ({ classList: { contains: () => false } });
  box.showGrid();
  assert.equal(opened, 1, '开始任务后悬浮照常弹网格');
});
test('全局折叠按钮已移除，折叠入口放进上下文模块且最窄档仍显示按钮', () => {
  assert.doesNotMatch(injectSource, /wbs-session-usage-minimize/);
  assert.doesNotMatch(daddyUiCss, /wbs-session-usage-minimize/);
  assert.match(injectSource, /var heroCollapseButton = el\('button', 'wbs-session-usage-hero-collapse'\)/);
  assert.match(injectSource, /hero\.appendChild\(heroCollapseButton\)/);
  assert.match(injectSource, /listen\(heroCollapseButton, 'click'[\s\S]{0,180}toggleUsageContextCollapsed\(\)/);
  assert.match(injectSource, /@container wbs-usage \(max-width:152px\)[\s\S]{0,1200}\.wbs-session-usage-copy\{display:inline-flex\}/);
  assert.doesNotMatch(injectSource, /\.wbs-session-usage-detail-title\{display:none\}/, '任何档位都不隐藏标题');
});
test('上下文折叠真实切换类名与按钮状态，不改宽度和位置', () => {
  let gridHidden = 0;
  let tankKicked = 0;
  const box = {
    Math, Number, String, Array, Object, isFinite, parseFloat,
    conversationUsage: {}, usageIcon: (name) => 'icon:' + name,
    hideUsageContextGrid: () => { gridHidden += 1; }, keepUsagePopoverInView() {},
    usageKickTank: () => { tankKicked += 1; },
  };
  const classes = new Set();
  const button = { title: '', innerHTML: '', attrs: {}, setAttribute(key, value) { this.attrs[key] = String(value); } };
  const style = { width: '168px', left: '1256px', top: '117px', maxHeight: '735px' };
  const popover = {
    style,
    classList: {
      toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    querySelector: (selector) => (selector === '.wbs-session-usage-hero-collapse' ? button : null),
  };
  box.conversationUsage = { popover, contextCollapsed: false };
  vm.createContext(box);
  vm.runInContext(slice('function applyUsageContextCollapsedState()', 'function pinUsageDetail()') +
    '\nthis.api = { applyUsageContextCollapsedState, setUsageContextCollapsed, toggleUsageContextCollapsed };',
    box, { filename: 'usage-collapse.extracted.js' });
  const state = () => ({ title: button.title, expanded: button.attrs['aria-expanded'], icon: button.innerHTML, collapsed: classes.has('is-context-collapsed') });
  box.api.applyUsageContextCollapsedState();
  assert.deepEqual(state(), { title: '折叠上下文占用', expanded: 'true', icon: 'icon:chevron-up', collapsed: false });
  assert.equal(box.api.toggleUsageContextCollapsed(), true);
  assert.deepEqual(state(), { title: '展开上下文占用', expanded: 'false', icon: 'icon:chevron-down', collapsed: true });
  assert.equal(gridHidden, 1, '折叠时收起占用网格');
  assert.deepEqual(style, { width: '168px', left: '1256px', top: '117px', maxHeight: '735px' });
  assert.equal(box.api.toggleUsageContextCollapsed(), false);
  assert.deepEqual(state(), { title: '折叠上下文占用', expanded: 'true', icon: 'icon:chevron-up', collapsed: false });
  assert.equal(tankKicked, 1, '展开后重新拉起液面循环');
  assert.equal(style.width, '168px');
});
test('上下文折叠按钮带完整 i18n 文案', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {'), end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  assert.equal(sandbox.wbsTranslateString('折叠', 'en'), 'Collapse');
  assert.equal(sandbox.wbsTranslateString('展开上下文占用', 'en'), 'Expand context usage');
});
