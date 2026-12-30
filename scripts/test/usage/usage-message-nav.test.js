'use strict';

// 左侧消息导航：提示词清理、轮次收集（含合成空 user 消息过滤）、定位兜底与适配器返回。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const compat = require(path.join(scriptsDir, 'workbuddy-compat.js'));
const compatSource = fs.readFileSync(path.join(scriptsDir, 'workbuddy-compat.js'), 'utf8').replace(/\r\n/g, '\n');

function extract(from, to, label) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `${label} 片段必须可定位`);
  return injectSource.slice(start, end);
}

function promptSandbox() {
  const sandbox = { WBS_LANGUAGE: 'zh', wbsTranslateString: (value) => (value === '第 {n} 轮' ? 'Round {n}' : value) };
  vm.createContext(sandbox);
  vm.runInContext(extract('      function messageText(message, limit, preserveMarkdown) {', '      function ensureRoot() {', 'prompt helpers')
    + '\nthis.__prompt = { messageText, promptText, roundPlaceholder };', sandbox);
  return sandbox.__prompt;
}

function makeNode(id) {
  const classes = new Set();
  let scrolled = 0;
  let rect = { top: 100, bottom: 140, left: 0, right: 400 };
  const node = {
    id, isConnected: true,
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    scrollIntoView(options) { scrolled += 1; node.lastScroll = options; },
    getBoundingClientRect: () => rect,
    setRect(next) { rect = next; },
    scrolledCount: () => scrolled,
  };
  return node;
}

function navSandbox(options = {}) {
  const nodes = options.nodes || {};
  const calls = { active: [], timers: [], tooltipShown: 0, tooltipHidden: 0 };
  const allNodes = () => Object.values(nodes).flatMap((value) => (Array.isArray(value) ? value : [value]));
  const sandbox = {
    document: {
      querySelector: (selector) => allNodes().find((node) => String(selector).includes(node.id)) || null,
      querySelectorAll: (selector) => allNodes().filter((node) => String(selector).includes(node.id)),
    },
    cssEscapeValue: (value) => String(value),
    setBuildTimeout(fn, ms) { calls.timers.push({ fn, ms }); return calls.timers.length; },
    setActive(id) { calls.active.push(id); },
    showTooltip() { calls.tooltipShown += 1; },
    hideTooltip() { calls.tooltipHidden += 1; },
    buttons: {},
    turns: options.turns || [],
    surface: options.surface || { viewportElement: { getBoundingClientRect() { return { top: 0, bottom: 800 }; } } },
    adapter: options.adapter || null,
  };
  vm.createContext(sandbox);
  vm.runInContext(extract('      function turnOccurrence(turn) {', '      function dragIndexAt(clientY) {', 'navigation helpers')
    + '\nthis.__nav = { turnOccurrence, domNodeForMessage, flashNavTarget, scrollNodeIntoView, virtualScrollToTurn, navigateToTurn };', sandbox);
  return { calls, api: sandbox.__nav };
}

test('用户消息与提示词：多段文本提取、命令包装清理与轮次占位', () => {
  const p = promptSandbox();
  assert.equal(p.messageText({ content: 'hello' }), 'hello');
  assert.equal(p.messageText({ content: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'hidden' }, { type: 'tool-call', text: 'tool' }, { type: 'markdown', text: 'b' }] }, 0, true), 'a\nb');
  assert.equal(p.messageText({ content: [{ type: 'plain', children: [{ type: 'text', text: 'nested' }] }] }, 0, true), 'nested');
  assert.equal(p.messageText({ extra: { prompt: 'from extra' } }), 'from extra');
  assert.equal(p.messageText({ messageType: 'assistant', content: 'answer\n[wbs-reply-done]: done' }), 'answer', '助手完成标记不进预览');
  const cleaned = p.promptText({ content: '<command-name>/clear</command-name>\n请帮我总结进度' }, 0, true);
  assert.doesNotMatch(cleaned, /<\/?command/, '命令包装裸标签必须清掉');
  assert.match(cleaned, /请帮我总结进度/, '可读正文保留');
  assert.equal(p.promptText({ messageType: 'user', content: '   \n  ' }, 0, true), '', '纯空白视为无文本');
  assert.deepEqual([p.promptText({ content: 'abcdef' }, 4), p.roundPlaceholder(2)], ['abc…', 'Round 2']);
});

test('点击跳转后校正目标到视口内，160ms 复查补滚', () => {
  const node = makeNode('m1');
  node.setRect({ top: 900, bottom: 940, left: 0, right: 400 });
  const scrollElement = { scrollTop: 1000, getBoundingClientRect() { return { top: 0, bottom: 800 }; } };
  const box = navSandbox({
    nodes: { m1: node }, adapter: { navigationHandle: null },
    surface: { scrollElement, viewportElement: { getBoundingClientRect() { return { top: 0, bottom: 800 }; } } },
  });
  box.api.navigateToTurn({ id: 't1', messageId: 'm1', userMessage: { id: 'u1' } }, false);
  const check = box.calls.timers.find((item) => item.ms === 160);
  assert.ok(check, '160ms 复查定时器存在');
  check.fn();
  assert.equal(scrollElement.scrollTop, 1888, '目标在视口下方时按差值滚回视口顶部内侧');

  const node2 = makeNode('m2');
  const box2 = navSandbox({ nodes: { m2: node2 }, adapter: { navigationHandle: null } });
  box2.api.navigateToTurn({ id: 't2', messageId: 'm2', userMessage: { id: 'u2' } }, false);
  assert.equal(node2.scrolledCount(), 1);
  node2.setRect({ top: 900, bottom: 940, left: 0, right: 400 });
  const delayed = box2.calls.timers.find((item) => item.ms === 160);
  assert.ok(delayed, '注册 160ms 复查');
  delayed.fn();
  assert.equal(node2.scrolledCount(), 2, '节点被挤出视口下方时补滚');
});

test('找到 DOM 消息节点并高亮滚动', () => {
  const node = makeNode('m1');
  const { api } = navSandbox({ nodes: { m1: node } });
  assert.deepEqual([api.domNodeForMessage('m1'), api.domNodeForMessage(''), api.domNodeForMessage('missing')], [node, null, null]);
  api.flashNavTarget(node);
  assert.equal(node.classList.contains('wbs-message-nav-flash'), true);
  assert.deepEqual([api.scrollNodeIntoView(node), node.scrolledCount(), node.lastScroll.block], [true, 1, 'start']);
});

test('导航定位：宿主句柄优先，无句柄或抛错回退 DOM，高亮定时移除', () => {
  const node = makeNode('m1');
  const handleCalls = [];
  const turn = { id: 't1', messageId: 'm1', userMessage: { id: 'u1', requestId: 'r1' } };
  const box = navSandbox({ nodes: { m1: node }, adapter: { navigationHandle: { scrollToMessage(id) { handleCalls.push(id); } } } });
  assert.equal(box.api.navigateToTurn(turn, false), true);
  assert.deepEqual([handleCalls, node.scrolledCount(), node.classList.contains('wbs-message-nav-flash'), box.calls.active], [['m1'], 0, true, ['t1']], '先按 messageId 调宿主句柄，成功时不重复滚 DOM');
  const cleanup = box.calls.timers.find((item) => item.ms === 1400);
  assert.ok(cleanup, '高亮定时移除');
  cleanup.fn();
  assert.equal(node.classList.contains('wbs-message-nav-flash'), false);

  const fallback = makeNode('m1');
  const noHandle = navSandbox({ nodes: { m1: fallback }, adapter: { navigationHandle: null } });
  assert.deepEqual([noHandle.api.navigateToTurn(turn, false), fallback.scrolledCount(), fallback.lastScroll.block], [true, 1, 'start'], '无句柄靠 DOM 兜底');
  const throwing = makeNode('m1');
  const broken = navSandbox({ nodes: { m1: throwing }, adapter: { navigationHandle: { scrollToMessage() { throw new Error('stale fiber'); } } } });
  assert.deepEqual([broken.api.navigateToTurn(turn, false), throwing.scrolledCount()], [true, 1], '句柄抛错后仍由 DOM 兜底');
});

test('无目标节点且无句柄时返回未导航但仍更新当前轮次', () => {
  const box = navSandbox({ adapter: { navigationHandle: null } });
  assert.equal(box.api.navigateToTurn({ id: 't9', messageId: 'none', userMessage: { id: 'u9' } }, false), false);
  assert.deepEqual([box.calls.active, box.calls.tooltipShown, box.calls.tooltipHidden >= 1], [['t9'], 0, true]);
});

test('补历史轮次未挂载时按虚拟帧索引推进滚动，挂载后精确对齐', () => {
  const frame = (index, offset) => ({
    getAttribute: (name) => (name === 'data-index' ? String(index) : null),
    style: { transform: `translateY(${offset}px)` },
    getBoundingClientRect: () => ({ top: offset, height: 400 }),
  });
  const nodes = {};
  const scrollElement = { scrollTop: 3000, scrollHeight: 4000, getBoundingClientRect: () => ({ top: 0, height: 600 }) };
  const box = navSandbox({
    nodes,
    adapter: { navigationHandle: null },
    surface: {
      scrollElement,
      viewportElement: { getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }) },
      conversationElement: { querySelectorAll: () => [frame(8, 3040), frame(9, 3440)] },
    },
  });
  const turn = { id: 't0', messageId: 'm0', messageIndex: 0, userMessage: { id: 'u0' } };
  assert.equal(box.api.navigateToTurn(turn, false), true, '目标未挂载时靠虚拟帧推进仍判定为可导航');
  assert.equal(scrollElement.scrollTop, 0, '按 data-index 与 translateY 外推目标偏移');
  const check360 = box.calls.timers.find((item) => item.ms === 360);
  assert.ok(check360, '注册 360ms 复查');
  const node = makeNode('m0');
  node.setRect({ top: 900, bottom: 940, left: 0, right: 400 });
  nodes.m0 = node;
  check360.fn();
  assert.equal(scrollElement.scrollTop, 888, '目标帧挂载后按真实位置精校到视口顶部内侧');
  assert.equal(node.classList.contains('wbs-message-nav-flash'), true, '挂载后高亮目标提问');
});

test('轮次收集认 extra.messageId，跳过纯 req-* 发送中消息并去重', () => {
  const turns = compat.collectMessageNavigationTurnsFromMessages([
    { messageType: 'user', id: 'u1', content: 'hi' }, { messageType: 'assistant', id: 'a1', content: 'yo' },
    { messageType: 'user', requestId: 'req-1', extra: {} },
    { messageType: 'user', extra: { messageId: 'u2' }, content: [{ type: 'text', text: 'next' }] },
    { messageType: 'assistant', id: 'a2' }, { messageType: 'user', id: 'u1', content: 'again' },
  ]);
  assert.deepEqual(Array.from(turns, (t) => [t.id, t.messageId]), [['u1', 'u1'], ['u2', 'u2'], ['u1-2', 'u1']]);
  assert.deepEqual([turns[0].assistantMessage.id, turns[1].assistantMessage.id, turns[2].assistantMessage, turns[2].userMessage.id], ['a1', 'a2', null, 'u1']);
});

test('轮次收集跳过宿主合成的空 user 消息，不显示用户没发过的轮次', () => {
  const turns = compat.collectMessageNavigationTurnsFromMessages([
    { messageType: 'user', id: 'u1', content: 'hi' }, { messageType: 'assistant', id: 'a1', content: 'yo' },
    { messageType: 'user', id: 'u-synth', content: [], extra: { opensAfterTeamReport: true, regenerationSourceRequestId: 'u0' } },
    { messageType: 'user', id: 'u-regen', content: [], extra: { regenerationSourceRequestId: 'u0' } },
    { messageType: 'user', id: 'u-empty', content: '   ' },
    { messageType: 'user', id: 'u-img', content: [], extra: { attachments: [{ type: 'image' }] } },
  ]);
  assert.deepEqual(Array.from(turns, (t) => t.id), ['u1', 'u-img']);
});

test('定位条优先使用宿主渲染投影后的消息，末尾幽灵条不再出现', () => {
  const conversationEl = { getAttribute: (name) => (name === 'data-root-id' ? 'conv-1' : null) };
  const raw = [
    { messageType: 'user', id: 'u1', content: '第一条' },
    { messageType: 'assistant', id: 'a1' },
    { messageType: 'user', id: 'u2', content: '最后一条用户消息' },
    { messageType: 'assistant', id: 'a2' },
    { messageType: 'user', id: 'u-ghost', content: '宿主界面不显示的尾条' },
    { messageType: 'assistant', id: 'a-ghost' },
  ];
  const projected = raw.slice(0, 4);
  const controller = {
    conversationId: 'conv-1',
    messageStore: { getState: () => ({ messages: raw, version: 1 }), subscribe: () => () => {} },
    getSessionViewState: () => ({}),
  };
  const projectedFiber = { memoizedProps: { messages: projected }, return: null };
  const messageList = {
    __reactFiber$test: { memoizedProps: { value: controller }, return: projectedFiber },
    parentElement: { __reactFiber$none: { memoizedProps: {}, return: null } },
    getAttribute: () => null,
    closest: (selector) => (selector === '.cr-document[data-root-id]' ? conversationEl : null),
  };
  const doc = {
    querySelector(selector) {
      if (selector === 'div.cr-message-list') return messageList;
      if (selector === '.cr-document[data-root-id]') return conversationEl;
      return null;
    },
  };
  const adapter = compat.findMessageNavigationAdapter(doc);
  assert.ok(adapter && typeof adapter.getProjectedMessages === 'function', '适配器暴露渲染投影消息');
  assert.equal(adapter.getProjectedMessages(), projected, '拿到界面投影数组');
  const turns = compat.collectMessageNavigationTurnsFromMessages(adapter.getProjectedMessages());
  assert.deepEqual(Array.from(turns, (t) => t.id), ['u1', 'u2'], '尾部界面不显示的 user 不建条');
});

test('宿主没有暴露 scrollToMessage 句柄时仍返回导航适配器', () => {
  const conversationEl = { getAttribute: (name) => (name === 'data-root-id' ? 'conv-1' : null) };
  const controller = { conversationId: 'conv-1', messageStore: { getState: () => ({ messages: [] }), subscribe: () => () => {} }, getSessionViewState: () => ({}) };
  const messageList = {
    __reactFiber$test: { memoizedProps: { value: controller }, return: null },
    parentElement: { __reactFiber$none: { memoizedProps: {}, return: null } },
    getAttribute: () => null,
    closest: (selector) => (selector === '.cr-document[data-root-id]' ? conversationEl : null),
  };
  const doc = {
    querySelector: (selector) => (selector === 'div.cr-message-list' ? messageList : (selector === '.cr-document[data-root-id]' ? conversationEl : null)),
  };
  const adapter = compat.findMessageNavigationAdapter(doc);
  assert.deepEqual([adapter && adapter.controller, adapter && adapter.messageStore, adapter && adapter.navigationHandle], [controller, controller.messageStore, null], '句柄缺失不挡导航');
});

test('锚点：内部合成消息过滤与 DeepSeek 刻度长短', () => {
  const turns = compat.collectMessageNavigationTurnsFromMessages([
    { messageType: 'user', id: 'u1', content: '开始实现' },
    { messageType: 'assistant', id: 'a1' },
    { messageType: 'user', id: 'u-compact', content: '压缩摘要', extra: { isCompactInternal: true } },
    { messageType: 'user', id: 'u-continue', content: '继续写', extra: { isCompactContinue: true } },
    { messageType: 'user', id: 'u-auto', content: '如果未完成，继续执行；已完成则停止', extra: {} },
    { messageType: 'user', id: 'u-steer', content: '插个需求', extra: { acpPromptMode: 'steer' } },
  ]);
  assert.deepEqual(Array.from(turns, (t) => t.id), ['u1', 'u-steer']);
  assert.match(injectSource, /\.wbs-message-nav-marker\{[^']*justify-content:flex-start;padding:0 0 0 6px/);
  assert.match(injectSource, /html\[data-wbs-message-nav\] aside\.conversation-history-navigation\{display:none!important\}/);
  assert.match(injectSource, /setOfficialConversationHistoryNavigationHidden\(sessState\.messageNav\)/);
  assert.match(injectSource, /setOfficialConversationHistoryNavigationHidden\(false\)/);
  assert.match(injectSource, /\.wbs-message-nav-list\{padding:8px 0\}/);
  assert.match(injectSource, /\.wbs-message-nav-row\{[^']*padding:0 12px 0 6px;border:0;border-radius:0/);
  assert.match(injectSource, /\.wbs-message-nav-row\[aria-current="true"\]\{background:var\(--wb-bg-hover,rgba\(0,0,0,\.06\)\)/);
  assert.match(injectSource, /\.wbs-message-nav-row-indicator::before\{[^']*left:0;top:50%/);
  assert.match(injectSource, /\.wbs-message-nav-dot\{[^']*width:7px;height:2px/);
  assert.match(injectSource, /\.wbs-message-nav-marker\.is-active \.wbs-message-nav-dot\{width:12px;height:2px/);
  assert.match(injectSource, /\.wbs-message-nav-row-indicator::before\{[^']*width:7px;height:2px/);
  assert.match(injectSource, /\.wbs-message-nav-row\[aria-current="true"\] \.wbs-message-nav-row-indicator::before\{width:12px;height:2px;opacity:1\}/);
});

test('宿主历史翻页入口有上限查找并读取当前 props', () => {
  let loads = 0;
  const historyProps = { hasMoreHistory: true, loadingMoreHistory: false, onLoadMoreHistory() { loads++; } };
  const targetFiber = { memoizedProps: historyProps, child: null, sibling: null };
  const rootFiber = {
    memoizedProps: {},
    child: { memoizedProps: {}, child: null, sibling: targetFiber },
    sibling: null,
  };
  assert.equal(compat.findMessageNavigationHistoryFiber(rootFiber, 1), null, '超过遍历上限直接放弃');
  assert.equal(compat.findMessageNavigationHistoryFiber(rootFiber, 8), targetFiber);

  const conversationEl = { getAttribute: (name) => (name === 'data-root-id' ? 'conv-1' : null) };
  const controller = { conversationId: 'conv-1', messageStore: { getState: () => ({ messages: [] }), subscribe: () => () => {} }, getSessionViewState: () => ({}) };
  const messageList = {
    __reactFiber$test: { memoizedProps: { value: controller }, return: { memoizedProps: {}, return: rootFiber } },
    parentElement: { __reactFiber$none: { memoizedProps: {}, return: null } },
    getAttribute: () => null,
    closest: (selector) => (selector === '.cr-document[data-root-id]' ? conversationEl : null),
  };
  const doc = {
    querySelector: (selector) => (selector === 'div.cr-message-list' ? messageList : (selector === '.cr-document[data-root-id]' ? conversationEl : null)),
  };
  const adapter = compat.findMessageNavigationAdapter(doc);
  const controls = adapter.getHistoryControls();
  assert.deepEqual([controls.hasMore, controls.isLoading], [true, false]);
  controls.loadMore();
  assert.equal(loads, 1);
  historyProps.loadingMoreHistory = true;
  assert.equal(adapter.getHistoryControls().isLoading, true, '读取实时 props 而不是旧快照');
});

test('渐进补历史：展开按预算补页、单飞锁与手动重试', () => {
  const src = extract('      function historyControls() {', '      function showTooltip(', 'history load helpers');
  let loads = 0;
  const controls = { hasMore: true, isLoading: false, loadMore() { loads++; } };
  const button = { hidden: true, textContent: '', disabled: false };
  const sandbox = {
    adapter: { getHistoryControls: () => controls },
    historyButton: button,
    tooltip: { hidden: false },
    hidden: false,
    historyLoading: false,
    historyLoadingTimer: null,
    historyScheduleTimer: null,
    historyAutoBudget: 2,
    WBS_LANGUAGE: 'en',
    wbsTranslateString: (value) => (value === '加载更早消息' ? 'Load earlier messages' : 'Loading earlier messages'),
    flushReveal() {},
    setBuildTimeout() { return 1; },
    clearTimeout() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__api = { updateHistoryButton, requestHistoryLoad, scheduleHistoryLoad, get loading() { return historyLoading; }, set loading(v) { historyLoading = v; }, get budget() { return historyAutoBudget; }, set budget(v) { historyAutoBudget = v; } };', sandbox);
  const api = sandbox.__api;
  assert.equal(api.requestHistoryLoad(true), true);
  assert.deepEqual([loads, api.loading, api.budget, button.hidden, button.textContent, button.disabled],
    [1, true, 1, false, 'Loading earlier messages', true], '补页一次并进入单飞加载态');
  assert.equal(api.requestHistoryLoad(true), false, '加载中不再重复触发');
  api.loading = false;
  assert.equal(api.requestHistoryLoad(true), true, '回执后按预算补第二页');
  assert.equal(api.requestHistoryLoad(true), false, '预算耗尽停止自动补页');
  api.loading = false;
  assert.equal(api.requestHistoryLoad(false), true, '手动按钮不受自动预算限制');
  assert.equal(loads, 3);
  controls.hasMore = false;
  api.loading = false;
  api.updateHistoryButton();
  assert.equal(button.hidden, true, '没有更早历史时隐藏按钮');
  assert.equal(api.requestHistoryLoad(false), false);
  controls.hasMore = true;
  api.scheduleHistoryLoad();
  assert.equal(loads, 3, '下一页延迟调度，不立即与上一页一起涌出');
});

test('补历史新增行逐批显示并同步补偿滚动位置', () => {
  const src = extract('      // 补入更早轮次时按小批显示', '      function render(preserveOpen) {', 'reveal helpers');
  const timers = [];
  const rows = [0, 1, 2, 3, 4, 5].map(() => ({ style: { display: 'none' }, offsetHeight: 40 }));
  const tooltip = { hidden: false, scrollTop: 500 };
  const sandbox = {
    tooltip,
    revealQueue: rows.map((row) => ({ row })),
    revealTimer: null,
    setBuildTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__api = { flushReveal, clearReveal, get queue() { return revealQueue.length; } };', sandbox);
  const api = sandbox.__api;
  api.flushReveal(false, true);
  assert.deepEqual([rows.filter((row) => row.style.display === '').length, tooltip.scrollTop, api.queue],
    [3, 620, 3], '每批显示 3 行并补回高度，视线不跳动');
  assert.equal(timers.length, 1, '剩余行继续排队');
  timers[0].fn();
  assert.deepEqual([rows.filter((row) => row.style.display === '').length, tooltip.scrollTop, api.queue],
    [6, 740, 0], '下一批显示剩余行');
  api.clearReveal();
});

test('CodeDaddy Agents 页：隐藏官方 _column_ 索引并适配自绘索引数据源', () => {
  assert.match(injectSource, /html\[data-wbs-message-nav\] \[class\*="_column_"\]:has\(> nav\[class\*="_rail_"\]\)\{display:none!important\}/);
  assert.match(compatSource, /_chatMessageContainer_/);
  assert.match(compatSource, /findIdeMessageNavigationAdapter/);
  assert.match(compatSource, /nav\.onJumpTo\(item\)/);
  assert.deepEqual(compat.parseNavigationContent('[{"type":"text","text":"继续执行"}]'), [{ type: 'text', text: '继续执行' }]);
  assert.equal(compat.parseNavigationContent('纯文本'), '纯文本');
  const turns = compat.collectMessageNavigationTurnsFromMessages([
    { messageType: 'user', id: 'u1', content: '[{"type":"text","text":"修复问题"}]' },
    { messageType: 'assistant', id: 'a1', content: '[]' },
    { messageType: 'user', id: 'u2', content: '[{"type":"text","text":"如果未完成，继续执行；已完成则停止"}]' },
  ]);
  assert.deepEqual(Array.from(turns, (t) => t.id), ['u1'], 'JSONL 序列化内容可读且自动继续仍被过滤');
});
