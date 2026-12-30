'use strict';
// CodeDaddy（Agents 页面）自动化适配：新建入口、输入区、发送按钮与回执探测。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { probeCodeBuddySessionReceipt, receiptState, receiptComplete } = require('../../automation-runtime.js');
const compat = require('../../workbuddy-compat.js');
function node(attrs, options = {}) {
  const attributes = { ...attrs };
  const has = (name) => Object.prototype.hasOwnProperty.call(attributes, name);
  return Object.assign({
    className: options.className || '', innerText: options.text || '', textContent: options.text || '',
    getAttribute: (name) => has(name) ? attributes[name] : null, hasAttribute: has,
    getBoundingClientRect: () => options.rect || { width: 300, height: 40, top: 500, left: 10, bottom: 540, right: 310 },
    focus() {}, closest: () => null,
  }, options.extra || {});
}
function queryMap(map) {
  return { querySelector: (selector) => (map[selector] || [])[0] || null, querySelectorAll: (selector) => map[selector] || [] };
}
function composer(text, placeholder) {
  const element = node({ 'data-slate-editor': 'true' }, { className: '_editable_3i84c_1' });
  element.tagName = 'DIV';
  element.innerText = text + (placeholder || '');
  element.cloneNode = () => ({
    textContent: '',
    querySelectorAll: (selector) => (!placeholder || selector.indexOf('data-slate-placeholder') < 0 ? []
      : [{ remove() { element.innerText = element.innerText.replace(placeholder, ''); } }]),
    get innerText() { return element.innerText; },
  });
  return element;
}
function surfaceDocument(options = {}) {
  const root = node({});
  const newTaskButton = node({}, {
    className: options.newTaskSelected ? 'agents-new-task-button is-selected' : 'agents-new-task-button',
    text: '新建任务', rect: { width: 255, height: 32, top: 80, left: 12, bottom: 112, right: 267 },
  });
  const editor = composer(options.composerText || '', '一起改变世界，@ 引用资源，/调用技能与指令');
  const main = Object.assign(node({}), { querySelector: (selector) => (/contenteditable|textarea/.test(selector) ? editor : null) });
  root.querySelector = (selector) => selector === 'button.agents-new-task-button' ? newTaskButton
    : selector === '[data-cb-composer-main]' ? main : null;
  const pane = options.conversationId ? node({ 'data-conversation-id': options.conversationId }) : null;
  const row = options.conversationId ? node({ 'data-conversation-id': options.conversationId }, { className: 'agents-conversation-row is-selected' }) : null;
  return { map: {
    '#codebuddy-agents-container': [root], '.agents-split-pane[data-conversation-id]': pane ? [pane] : [],
    '.agents-conversation-main[data-conversation-id]': [], '.agents-conversation-row.is-selected[data-conversation-id]': row ? [row] : [],
  } };
}
function receiptDocument(options = {}) {
  const root = node({});
  const users = (options.userIds || []).map((id) => node({ 'data-discussion-message-type': 'user', 'data-discussion-message-id': id }));
  const assistants = (options.assistants || []).map((item) => node({
    'data-discussion-message-type': 'assistant', 'data-discussion-message-id': item.id, 'data-message-request-id': item.requestId,
  }, { text: item.text || '' }));
  const stop = options.streaming ? [node({ 'aria-label': '点击停止 · 连按两次 Esc' })] : [];
  const messageQueries = (selector) => selector.includes('"user"') ? users
    : selector.includes('"assistant"') ? assistants : selector.includes('点击停止') ? stop : [];
  const pane = options.conversationId
    ? node({ 'data-conversation-id': options.conversationId }, { extra: { querySelectorAll: messageQueries } }) : null;
  const main = node({}, { extra: { closest: () => pane } });
  root.querySelector = (selector) => (selector === '[data-cb-composer-main]' ? main : null);
  root.querySelectorAll = messageQueries;
  return queryMap({
    '#codebuddy-agents-container': [root], '.agents-split-pane[data-conversation-id]': pane ? [pane] : [],
    '.agents-conversation-main[data-conversation-id]': [], '.agents-conversation-row.is-selected[data-conversation-id]': [],
  });
}
function probe(documentValue, expected = null) {
  return new Function('document', 'return (' + probeCodeBuddySessionReceipt.toString() + ')(' + JSON.stringify(expected) + ')')(documentValue);
}
test('CodeDaddy 回执：生成中 busy、完成后带助手标识，无助手或无容器不判完成', () => {
  const streaming = probe(receiptDocument({
    conversationId: 'conv-a', userIds: ['user-1'], streaming: true, assistants: [{ id: 'asst-1', requestId: 'req-1', text: '正在生成' }],
  }), { userMessageId: 'user-1', requestId: '' });
  assert.deepEqual({ conversationId: streaming.conversationId, userMessageId: streaming.userMessageId, assistantId: streaming.assistantId, requestId: streaming.requestId, busy: streaming.busy, complete: streaming.complete },
    { conversationId: 'conv-a', userMessageId: 'user-1', assistantId: 'asst-1', requestId: 'req-1', busy: true, complete: false });
  const done = probe(receiptDocument({
    conversationId: 'conv-a', userIds: ['user-1'], assistants: [{ id: 'asst-1', requestId: 'req-1', text: '2' }],
  }), { userMessageId: 'user-1', requestId: '' });
  assert.deepEqual({ busy: done.busy, complete: done.complete, hasText: done.textLength > 0 }, { busy: false, complete: true, hasText: true });
  assert.equal(receiptState({ conversationId: 'conv-a', userMessageId: 'user-1', requestId: '', baselineAssistantId: '' }, done).ok, true);
  const empty = probe(receiptDocument({ conversationId: 'conv-a', userIds: ['user-1'] }));
  assert.deepEqual({ assistantId: empty.assistantId, complete: empty.complete, missingContainer: probe(queryMap({})) },
    { assistantId: '', complete: false, missingContainer: null });
});
test('CodeDaddy 回执只读当前可见 pane 的消息，隐藏会话不混入', () => {
  const doc = receiptDocument({ conversationId: 'conv-a', userIds: ['user-a'], assistants: [{ id: 'asst-a', requestId: 'req-a', text: 'ok' }] });
  const root = doc.querySelector('#codebuddy-agents-container');
  const hiddenUser = node({ 'data-discussion-message-type': 'user', 'data-discussion-message-id': 'user-hidden' });
  const originalAll = root.querySelectorAll;
  root.querySelectorAll = (selector) => (selector.includes('"user"') ? [hiddenUser].concat(originalAll(selector)) : originalAll(selector));
  const snapshot = probe(doc, { userMessageId: 'user-a', requestId: '' });
  assert.deepEqual({ userMessageId: snapshot.userMessageId, conversationId: snapshot.conversationId }, { userMessageId: 'user-a', conversationId: 'conv-a' });
});
test('CodeDaddy 发送按钮：在输入区内按 aria-label 解析，忽略面板按钮', () => {
  const send = node({ role: 'button', 'aria-label': '发送 · Enter' });
  assert.equal(compat.findCodeBuddySendButton(queryMap({ '[data-cb-composer-main]': [node({}, { extra: { querySelectorAll: () => [send] } })] })), send);
  const panelSend = node({ role: 'button', 'aria-label': '发送 · Enter' });
  panelSend.closest = (selector) => (selector === '.wbs-root,.wbs-stash-inline' ? {} : null);
  assert.equal(compat.findCodeBuddySendButton(queryMap({ '[data-cb-composer-main]': [node({}, { extra: { querySelectorAll: () => [panelSend] } })] })), null);
});
// 回执状态机：空回执可重试、回复完成才算完成、换会话或失败即中断。
const RECEIPT = { accountUid: 'account-a', conversationId: 'conv-1', userMessageId: 'user-1', requestId: 'req-1', baselineAssistantId: '' };
const doneSnapshot = { conversationId: 'conv-1', userMessageId: 'user-1', requestId: 'req-1', assistantId: 'assistant-1', assistantRequestId: 'req-1', complete: true, busy: false, error: false, cancelled: false };

test('空回执快照是可重试的过渡态，不能当成会话消失', () => {
  assert.equal(receiptState(RECEIPT, null).reason, 'pending');
  assert.equal(receiptComplete(RECEIPT, null), false);
});

test('回复完成才算完成，仍在生成时继续等待', () => {
  assert.equal(receiptComplete(RECEIPT, doneSnapshot), true);
  assert.equal(receiptComplete(RECEIPT, { ...doneSnapshot, complete: false }), false);
  assert.equal(receiptComplete(RECEIPT, { ...doneSnapshot, busy: true }), false);
  assert.equal(receiptComplete(RECEIPT, { ...doneSnapshot, assistantId: '' }), false);
});

test('换了会话、换了请求或回复失败才中断等待', () => {
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, conversationId: 'conv-2' }).reason, 'conversation-changed');
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, userMessageId: 'user-2', requestId: 'req-2', assistantRequestId: 'req-2' }).reason, 'other-request');
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, error: true }).reason, 'failed');
  assert.equal(receiptState(RECEIPT, { ...doneSnapshot, cancelled: true }).reason, 'failed');
  assert.throws(() => receiptComplete(RECEIPT, { ...doneSnapshot, conversationId: 'conv-2' }), /目标会话不再可见/);
});
