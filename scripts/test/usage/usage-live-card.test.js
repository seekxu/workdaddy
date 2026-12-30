'use strict';

// 消息卡与工具条的真实执行回归：滚字动效、图钉持久化、开关解耦、压缩续写挂卡与主机粘性。
const assert = require('node:assert/strict');

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function makeDom() {
  const makeText = (value) => ({
    nodeType: 3, _text: String(value), parentNode: null,
    get textContent() { return this._text; }, set textContent(v) { this._text = String(v); },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
  });
  const makeNode = (tag) => {
    const node = {
      nodeType: 1, tagName: String(tag).toUpperCase(), className: '', children: [], _text: '', attrs: {}, listeners: {}, parentNode: null,
      get firstElementChild() { return this.children.find((child) => child.nodeType === 1) || null; },
      get firstChild() { return this.children[0] || null; },
      get textContent() { return this.children.length ? this.children.map((child) => child.textContent).join('') : this._text; },
      set textContent(value) { this.children.length = 0; this._text = value === null || value === undefined ? '' : String(value); },
      appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.children.push(child); return child; },
      removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; return child; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn); },
      dispatch(type, event) { (this.listeners[type] || []).forEach((fn) => fn(event)); },
      querySelectorAll(selector) {
        const cls = String(selector).replace(/^\./, '');
        const found = [];
        const walk = (parent) => parent.children.forEach((child) => {
          if (child.nodeType !== 1) return;
          if (child.classList.contains(cls)) found.push(child);
          walk(child);
        });
        walk(this);
        return found;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      closest(selector) {
        const cls = String(selector).replace(/^\./, '');
        for (let cur = this; cur; cur = cur.parentNode) if (cur.nodeType === 1 && cur.classList.contains(cls)) return cur;
        return null;
      },
      get classList() {
        const self = this;
        const list = () => self.className.split(/\s+/).filter(Boolean);
        return {
          contains: (name) => list().includes(name),
          add: (name) => { if (!list().includes(name)) self.className = (self.className + ' ' + name).trim(); },
          remove: (name) => { self.className = list().filter((n) => n !== name).join(' '); },
          toggle(name, force) {
            const on = force === undefined ? !list().includes(name) : !!force;
            if (on) this.add(name); else this.remove(name);
            return on;
          },
        };
      },
    };
    return node;
  };
  const documentElement = makeNode('html');
  return { documentElement, document: { documentElement, createElement: (tag) => makeNode(tag), createTextNode: (value) => makeText(value) } };
}
function elFactory(document) {
  return (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
}
function rollSandbox() {
  const { document, documentElement } = makeDom();
  const window = { matchMedia: () => ({ matches: false }) };
  const start = injectSource.indexOf('function usageMessageSetText(node, value) {');
  const end = injectSource.indexOf('function patchUsageMessageCard(', start);
  assert.ok(start > 0 && end > start, '滚字实现边界');
  const sandbox = { document, window, isFinite, String, Number, el: elFactory(document) };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.api = { usageAnimateStatNumber, usagePatchStat };', sandbox);
  return { document, documentElement, api: sandbox.api };
}
function fireAnimationEnd(wrap) {
  wrap.querySelectorAll('.wbs-stat-cell').forEach((cell) => {
    wrap.dispatch('animationend', { target: cell.querySelector('.wbs-stat-roll-to') });
  });
}

test('滚字动效：只滚变化位，单位不动，动画结束与关闭动效时清理滚层', () => {
  const { document, documentElement, api } = rollSandbox();
  const node = document.createElement('strong');
  const fmt = (value) => String(Math.round(value));
  api.usageAnimateStatNumber(node, 1200, fmt);
  assert.equal(node.textContent, '1200'); assert.equal(node.querySelector('.wbs-stat-roll'), null);
  api.usageAnimateStatNumber(node, 1300, fmt);
  const wrap = node.querySelector('.wbs-stat-roll');
  let cells = node.querySelectorAll('.wbs-stat-cell');
  assert.equal(cells.length, 1); assert.ok(cells[0].classList.contains('is-up'));
  assert.equal(cells[0].querySelector('.wbs-stat-roll-to').textContent, '3');
  assert.equal(cells[0].querySelector('.wbs-stat-roll-from').textContent, '2');
  api.usageAnimateStatNumber(node, 900, fmt);
  cells = node.querySelectorAll('.wbs-stat-cell');
  assert.equal(cells.length, 1); assert.equal(cells[0].querySelector('.wbs-stat-roll-to').textContent, '900');
  fireAnimationEnd(wrap);
  assert.equal(cells[0].classList.contains('is-up'), false); assert.equal(node.querySelector('.wbs-stat-roll-from'), null);
  assert.equal(node.textContent, '900');
  api.usageAnimateStatNumber(node, 900, fmt);
  assert.equal(node.querySelector('.wbs-stat-roll'), wrap);
  const kNode = document.createElement('strong');
  const kfmt = (value) => (value / 1000).toFixed(1) + 'K';
  api.usageAnimateStatNumber(kNode, 240800, kfmt); api.usageAnimateStatNumber(kNode, 240900, kfmt);
  const kCells = kNode.querySelectorAll('.wbs-stat-cell');
  assert.equal(kCells.length, 1); assert.equal(kCells[0].querySelector('.wbs-stat-roll-from').textContent, '8');
  fireAnimationEnd(kNode.querySelector('.wbs-stat-roll'));
  assert.equal(kNode.textContent, '240.9K');
  const unitNode = document.createElement('strong');
  const ufmt = (value) => value + ' 分';
  api.usageAnimateStatNumber(unitNode, 1, ufmt); api.usageAnimateStatNumber(unitNode, 2, ufmt);
  const unitWrap = unitNode.querySelector('.wbs-stat-roll');
  assert.equal(unitNode.querySelectorAll('.wbs-stat-cell').length, 1);
  assert.equal(unitWrap.children.filter((child) => child.nodeType === 3).map((child) => child.textContent).join(''), ' 分');
  fireAnimationEnd(unitWrap); assert.equal(unitNode.textContent, '2 分');
  documentElement.setAttribute('data-wbs-usage-motion', 'off');
  api.usageAnimateStatNumber(node, 1000, fmt);
  assert.equal(node.querySelector('.wbs-stat-roll'), null); assert.equal(node.textContent, '1000');
});
test('图钉固定状态持久化，复用卡片按存储状态对齐', () => {
  const store = Object.create(null);
  const build = () => {
    const { document } = makeDom();
    const card = document.createElement('div');
    card.className = 'wbs-message-usage';
    const start = injectSource.indexOf('var MESSAGE_USAGE_PINNED_KEY');
    const end = injectSource.indexOf('function setMessageUsageEnabled', start);
    const bStart = injectSource.indexOf('function buildUsageMessageMore(');
    const bEnd = injectSource.indexOf('function buildUsageMessageCard(', bStart);
    assert.ok(start > 0 && end > start && bStart > 0 && bEnd > bStart, '图钉实现边界');
    const sandbox = {
      localStorage: {
        getItem: (key) => (key in store ? store[key] : null),
        setItem: (key, value) => { store[key] = String(value); },
      },
      el: elFactory(document),
      listen: (node, type, handler) => node.addEventListener(type, handler),
      usageIcon: () => '<svg></svg>', String,
    };
    vm.createContext(sandbox);
    vm.runInContext(injectSource.slice(start, end) + '\n' + injectSource.slice(bStart, bEnd) +
      '\nthis.api = { buildUsageMessageMore, syncUsageMessagePin, getPinned: () => messageUsagePinned };', sandbox);
    return { card, api: sandbox.api };
  };
  const first = build();
  const more = first.api.buildUsageMessageMore(false);
  first.card.appendChild(more);
  assert.equal(more.attrs['aria-pressed'], 'false'); assert.equal(more.attrs['aria-label'], '固定会话指标');
  more.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  assert.equal(store['workdaddy.messageUsagePinned'], '1'); assert.ok(first.card.classList.contains('is-open'));
  assert.equal(more.attrs['aria-pressed'], 'true'); assert.equal(first.api.getPinned(), true);
  first.card.classList.remove('is-open'); first.api.syncUsageMessagePin(first.card);
  assert.ok(first.card.classList.contains('is-open'));
  const second = build(); assert.equal(second.api.getPinned(), true);
  const rebuilt = second.api.buildUsageMessageMore(true);
  assert.equal(rebuilt.attrs['aria-pressed'], 'true'); assert.equal(rebuilt.title, '取消固定');
  more.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  assert.equal(store['workdaddy.messageUsagePinned'], '0'); assert.equal(more.attrs['aria-pressed'], 'false');
  first.card.classList.add('is-open'); first.api.syncUsageMessagePin(first.card);
  assert.equal(first.card.classList.contains('is-open'), false);
});
test('关闭小窗不清空消息卡，两个开关都关才停秒表', () => {
  const start = injectSource.indexOf('function renderConversationUsage(state) {');
  const end = injectSource.indexOf('// 本轮生成速度：', start);
  assert.ok(start > 0 && end > start, 'renderConversationUsage 可切片');
  const counts = { startTicker: 0, stopTicker: 0, removeCards: 0 };
  const box = (hidden) => ({ hidden: !!hidden, classList: { toggle() {}, remove() {}, add() {} } });
  const sandbox = {
    conversationUsage: { state: null, metrics: null, metricsState: null, pinned: false, popover: box(false), launcher: box(true), launcherUnit: box(true) },
    conversationUsageEnabled: false, messageUsageEnabled: true,
    buildUsageMetrics: () => ({ live: true, official: null }), usageOfficialContextCached: () => null,
    applyUsageSliderStyle() {}, ensureUsageLauncher: () => false, setUsageDetailOpen() {},
    stopUsageTicker() { counts.stopTicker += 1; }, startUsageTicker() { counts.startTicker += 1; },
    removeUsageMessageCards() { counts.removeCards += 1; },
    usageModelPrefAlign() {}, renderUsageOverlaySections() {}, ensureUsageLauncherLiveState() {}, applyI18n() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const state = { turns: [], liveTurn: { streaming: true } };
  sandbox.__state = state;
  vm.runInContext('renderConversationUsage(__state)', sandbox);
  assert.equal(counts.removeCards, 0); assert.equal(counts.stopTicker, 0); assert.equal(counts.startTicker, 1);
  assert.equal(sandbox.conversationUsage.launcher.hidden, true); assert.equal(sandbox.conversationUsage.state, state);
  sandbox.messageUsageEnabled = false; counts.startTicker = 0;
  vm.runInContext('renderConversationUsage(__state)', sandbox);
  assert.equal(counts.stopTicker, 1);
  const sync = injectSource.slice(injectSource.indexOf('function syncConversationUsage(force) {'), injectSource.indexOf('function setConversationUsageEnabled(enabled) {'));
  const stopAt = sync.indexOf('if (!conversationUsageEnabled && !messageUsageEnabled) {');
  assert.ok(stopAt > 0 && sync.indexOf('syncMessageUsageCards(conversationUsage.state);') > stopAt);
  assert.doesNotMatch(sync.slice(0, stopAt), /removeUsageMessageCards\(\);/);
});
function syncSandbox(state, agents) {
  const sync = injectSource.slice(injectSource.indexOf('function syncMessageUsageCards('), injectSource.indexOf('// 单条滑条骨架'));
  const block = sync.slice(sync.indexOf('var liveTurn = state.liveTurn || null;'), sync.indexOf('var lastAgent = null;'));
  assert.ok(block.includes('assignments.length < turns.length'), 'id 只命中一部分时也补配剩余轮次');
  const sandbox = { state, turns: (state.turns || []).filter(Boolean), agents, Math, Number, String, Object, Array };
  vm.createContext(sandbox);
  vm.runInContext(block, sandbox);
  return sandbox;
}
test('消息节点配对：部分 id 缺失仍配对，压缩续写只挂每轮最终节点', () => {
  const node = (id, attr) => ({ id, getAttribute: (name) => (name === attr ? id : null) });
  const a0 = node(null, 'data-message-id');
  const a1 = node('m2', 'data-message-id');
  const partial = syncSandbox({ liveTurn: null, turns: [{ lastAssistantId: '' }, { lastAssistantId: 'm2' }] }, [a0, a1]);
  assert.equal(partial.assignments.length, 2); assert.equal(partial.assignments.find((entry) => entry.turn.lastAssistantId === '').agent, a0);
  const attr = 'data-discussion-message-id';
  const ids = ['acp-asst-t3', 'acp-asst-t4', 'acp-asst-t4::ccmp_740', 'acp-asst-t4::ccmp_5e54', 'acp-asst-t5', 'acp-asst-t5::ccmp_423', 'acp-asst-t6', 'acp-asst-t6::ccmp_5c92'];
  const turns = [
    { index: 3, lastAssistantId: 'acp-asst-t3', completed: true },
    { index: 4, lastAssistantId: 'acp-asst-t4::ccmp_5e54', completed: true },
    { index: 5, lastAssistantId: 'acp-asst-t5::ccmp_423', completed: true },
    { index: 6, lastAssistantId: 'acp-asst-t6', completed: true },
  ];
  const liveTurn = { index: 6, lastAssistantId: 'acp-asst-t6::ccmp_5c92', streaming: true, calls: 1, tokens: 100 };
  const compacted = syncSandbox({ turns, liveTurn }, ids.map((id) => node(id, attr)));
  assert.deepEqual(Array.from(compacted.assignments, (entry) => entry.agent.id).sort(),
    ['acp-asst-t3', 'acp-asst-t4::ccmp_5e54', 'acp-asst-t5::ccmp_423', 'acp-asst-t6::ccmp_5c92']);
  assert.equal(compacted.assignments.find((entry) => entry.agent.id === liveTurn.lastAssistantId).turn, liveTurn);
  assert.equal(compacted.turns.some((turn) => turn.index === 6), false); });
test('会话指标主机带粘性：候选回退不搬卡，更新轮次或原卡消失才切换', () => {
  const start = injectSource.indexOf('function usageMessageCardId(');
  const end = injectSource.indexOf('function syncUsageMessageCardExtras(');
  assert.ok(start > 0 && end > start, '主机选择逻辑可切片');
  const sandbox = { String, Number, Array };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const a = { id: 'A' };
  const b = { id: 'B' };
  const list = [
    { agent: a, turn: { lastAssistantId: 'm1', index: 4 } },
    { agent: b, turn: { lastAssistantId: 'm2::ccmp_1', index: 5 } },
  ];
  const host = (assignments, candidate, previous) => {
    const entry = sandbox.usageResolveSessionHost(assignments, candidate, previous);
    return entry ? entry.turn.lastAssistantId : null;
  };
  assert.equal(host(list, b, null), 'm2::ccmp_1'); assert.equal(host(list, a, { id: 'm2', turnIndex: 5 }), 'm2::ccmp_1');
  assert.equal(host(list, a, { id: 'm2', turnIndex: 4 }), 'm2::ccmp_1');
  const newer = { agent: a, turn: { lastAssistantId: 'm3', index: 6 } }; assert.equal(host(list.concat([newer]), a, { id: 'm2', turnIndex: 5 }), 'm3');
  assert.equal(host([{ agent: a, turn: { lastAssistantId: 'm9', index: 3 } }], a, { id: 'gone', turnIndex: 5 }), 'm9');
});
