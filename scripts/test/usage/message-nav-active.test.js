'use strict';

// 消息索引当前态：同名/重复 messageId 的定位与 DOM 顺序判活（含 CodeDaddy Agents 非虚拟列表）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const compatSource = fs.readFileSync(path.join(scriptsDir, 'workbuddy-compat.js'), 'utf8').replace(/\r\n/g, '\n');

function extract(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `${label} 片段必须可定位`);
  return injectSource.slice(start, end);
}

function makeNode(id, top = 100) {
  let scrolled = 0;
  return {
    id, isConnected: true,
    classList: { add() {}, remove() {}, contains: () => false },
    scrollIntoView() { scrolled += 1; },
    getBoundingClientRect: () => ({ top, bottom: top + 40, left: 0, right: 400 }),
    scrolledCount: () => scrolled,
  };
}

function navSandbox(options = {}) {
  const nodes = options.nodes || {};
  const allNodes = () => Object.values(nodes).flatMap((value) => (Array.isArray(value) ? value : [value]));
  const calls = { active: [], timers: [] };
  const sandbox = {
    document: {
      querySelector: (selector) => allNodes().find((node) => String(selector).includes(node.id)) || null,
      querySelectorAll: (selector) => allNodes().filter((node) => String(selector).includes(node.id)),
    },
    cssEscapeValue: (value) => String(value),
    setBuildTimeout(fn, ms) { calls.timers.push({ fn, ms }); return calls.timers.length; },
    setActive(id) { calls.active.push(id); },
    showTooltip() {}, hideTooltip() {},
    buttons: {}, turns: options.turns || [],
    surface: options.surface || { viewportElement: { getBoundingClientRect: () => ({ top: 0, bottom: 800 }) } },
    adapter: options.adapter || null,
  };
  vm.createContext(sandbox);
  vm.runInContext(extract('      function turnOccurrence(turn) {', '      function dragIndexAt(clientY) {', 'navigation helpers')
    + '\nthis.__nav = { turnOccurrence, domNodeForMessage, flashNavTarget, scrollNodeIntoView, virtualScrollToTurn, navigateToTurn };', sandbox);
  return { calls, api: sandbox.__nav };
}

test('同名/重复 messageId：按出现序号定位节点与轮次，不再落到第一条', () => {
  const first = makeNode('same', 200);
  const second = makeNode('same', 900);
  const turns = [{ id: 't1', messageId: 'same' }, { id: 't2', messageId: 'same' }];
  const box = navSandbox({ nodes: { same: [first, second] }, turns, adapter: {} });
  assert.deepEqual([box.api.turnOccurrence(turns[0]), box.api.turnOccurrence(turns[1])], [0, 1]);
  assert.deepEqual([box.api.domNodeForMessage('same', 0), box.api.domNodeForMessage('same', 1)], [first, second]);
  assert.equal(box.api.navigateToTurn(turns[1], false), true);
  assert.equal(second.scrolledCount(), 1, '第二条同名轮次定位到第二个同名节点');
  assert.equal(first.scrolledCount(), 0);
  assert.match(compatSource, /var wanted = 0;/);
  assert.match(compatSource, /if \(seen\+\+ !== wanted\) continue;/);
});

test('非虚拟列表（CodeDaddy Agents）按 DOM 顺序判当前态，同名消息不误落第一条', () => {
  const src = extract('      function updateActive() {', '      function scheduleActive() {', 'active detection');
  const node = (id, top) => ({
    getAttribute: (name) => (name === 'data-user-message-id' ? id : null),
    getBoundingClientRect: () => ({ top, bottom: top + 40 }),
  });
  const domNodes = [node('dup', -500), node('dup', -120), node('next', 260)];
  const active = [];
  const sandbox = {
    Date, navTargetUntil: 0,
    turns: [
      { id: 't1', messageId: 'dup', messageIndex: 0 },
      { id: 't2', messageId: 'dup', messageIndex: 3 },
      { id: 't3', messageId: 'next', messageIndex: 5 },
    ],
    setActive(id) { active.push(id); },
    surface: {
      scrollElement: { scrollHeight: 2000, clientHeight: 600, scrollTop: 800 },
      viewportElement: { getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
      conversationElement: { querySelectorAll: (selector) => (selector === '[data-user-message-id]' ? domNodes : []) },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__updateActive = updateActive;', sandbox);
  sandbox.__updateActive();
  assert.deepEqual(active, ['t2'], '视口锚线上最后一个同名节点对应第二条轮次，而非第一条');
});

test('当前态 id 失效时回退首轮，避免轮次重建后选中态悬空', () => {
  const src = extract('      function setActive(id) {', '      function hideTooltip(immediate) {', 'setActive');
  const btn = { attrs: {}, classList: { toggle() {} }, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  const row = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  const sandbox = { activeId: null, turns: [{ id: 't1' }], buttons: { t1: btn }, promptRows: { t1: row } };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__setActive = setActive;', sandbox);
  sandbox.__setActive('stale-id');
  assert.equal(sandbox.activeId, 't1');
  assert.equal(btn.attrs['aria-current'], 'true');
  assert.equal(row.attrs['aria-current'], 'true');
});
