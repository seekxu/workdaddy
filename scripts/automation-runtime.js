'use strict';

// No credential is read until this policy has accepted the final request URL.
function assertAccountRequestUrl(url, apiHost) {
  const base = new URL(apiHost);
  const allowed = new Set([base.origin]);
  // 国内版新旧登录域（workbuddy.cn / codebuddy.cn）与海外版（workbuddy.ai / codebuddy.ai）
  // 互为同产品官方域名：token 签发域可能是其中任意一个，不能只按单一 apiHost 放行。
  if (/(^|\.)(workbuddy|codebuddy)\.cn$/.test(base.hostname)) {
    allowed.add('https://www.workbuddy.cn');
    allowed.add('https://workbuddy.cn');
    allowed.add('https://www.codebuddy.cn');
    allowed.add('https://codebuddy.cn');
  }
  if (/(^|\.)(workbuddy|codebuddy)\.ai$/.test(base.hostname)) {
    allowed.add('https://www.workbuddy.ai');
    allowed.add('https://workbuddy.ai');
    allowed.add('https://www.codebuddy.ai');
    allowed.add('https://codebuddy.ai');
  }
  if (url.protocol !== 'https:' || url.username || url.password || !allowed.has(url.origin)) {
    throw new Error('账号请求仅允许当前客户端的官方 HTTPS 接口');
  }
}
const STATE_V2_MARKER = '__workdaddyAutomationStateV2';
function createTaskState(taskId, read, write, now = Date.now) {
  const keyFor = (scope, uid, key) => {
    if (!['task','account'].includes(scope) || !String(key || '').trim()) throw new Error('状态 scope 或 key 无效');
    if (scope === 'account' && !uid) throw new Error('账号状态需要账号上下文');
    return JSON.stringify(['v2', taskId, scope, scope === 'account' ? String(uid) : '', key]);
  };
  return {
    get: async (scope,uid,key) => {
      const storageKey = keyFor(scope,uid,key);
      const state = read();
      const stored = state[storageKey];
      if (!stored || typeof stored !== 'object' || stored[STATE_V2_MARKER] !== true) return stored;
      if (Number.isFinite(stored.expiresAt) && now() >= stored.expiresAt) {
        delete state[storageKey];
        write(state);
        return undefined;
      }
      return stored.value;
    },
    set: async (scope,uid,key,value,detail = {}) => {
      // Each synchronous read/merge/write sees other runs' latest changes.
      const state = read();
      const ttlMs = Number(detail.ttlMs);
      state[keyFor(scope,uid,key)] = Number.isFinite(ttlMs) && ttlMs > 0
        ? { [STATE_V2_MARKER]: true, value, expiresAt: now() + ttlMs }
        : value;
      write(state);
    },
  };
}
async function cancellableWait(ms, isCancelled = () => false) {
  const end = Date.now() + ms;
  do {
    if (isCancelled()) throw new Error('任务已停止');
    await new Promise(resolve => setTimeout(resolve, Math.min(100,Math.max(0,end-Date.now()))));
  } while (Date.now() < end);
  if (isCancelled()) throw new Error('任务已停止');
}
function createRendererGate() {
  let busy = false;
  const queue = [];
  return async isCancelled => {
    const ticket = {}; queue.push(ticket);
    try {
      while (busy || queue[0] !== ticket) await cancellableWait(50,isCancelled);
      if (isCancelled()) throw new Error('任务已停止');
      queue.shift(); busy = true;
      let released = false;
      return () => { if (!released) { released = true; busy = false; } };
    } catch (error) { const index = queue.indexOf(ticket); if (index >= 0) queue.splice(index,1); throw error; }
  };
}

// Executed read-only inside the renderer. Never returns composer or message text.
function probeSessionReceipt(expectedReceipt) {
  const compat = window.__wbsWorkBuddyCompat;
  if (!compat) return null;
  const selected = compat.getSelectedConversationId(document);
  const controller = (compat.findConversationControllers(document) || []).find(c => String(c.conversationId) === String(selected));
  if (!controller) return null;
  try {
    const state = controller.messageStore.getState();
    const session = controller.getSessionViewState();
    const messages = Array.isArray(state.messages) ? state.messages : [];
    const users = messages.filter(m => (m.messageType || m.role) === 'user');
    const expectedUserMessageId = String(expectedReceipt && expectedReceipt.userMessageId || '');
    const expectedRequestId = String(expectedReceipt && expectedReceipt.requestId || '');
    const user = (expectedUserMessageId || expectedRequestId)
      ? users.find(m => String(m.id || m.requestId || '') === expectedUserMessageId || String(m.requestId || '') === expectedRequestId) || users[users.length-1]
      : users[users.length-1];
    const userRequestId = String(user && user.requestId || expectedRequestId || '');
    const assistants = messages.filter(m => (m.messageType || m.role) === 'assistant' && !/^timeline:/.test(String(m.id || '')));
    const last = (expectedRequestId || userRequestId)
      ? [...assistants].reverse().find(m => String(m.requestId || '') === (expectedRequestId || userRequestId)) || assistants[assistants.length-1]
      : assistants[assistants.length-1];
    const error = typeof controller.getErrorViewState === 'function' ? controller.getErrorViewState() : {};
    const extra = last && last.extra || {};
    return {
      conversationId:String(selected || ''),
      userMessageId:String(user && (user.id || user.requestId) || ''),
      requestId:String(state.streamingRequestId || user && user.requestId || ''),
      assistantId:String(last && (last.id || last.requestId) || ''),
      assistantRequestId:String(last && last.requestId || ''),
      complete:!!(last && (Object.prototype.hasOwnProperty.call(extra,'isRequestTerminal') ? extra.isRequestTerminal === true : last.complete === true)),
      cancelled:extra.isCancelled === true,
      error:!!(error && (error.error || error.hasError)),
      busy:!!((state.streamingRequestId && (!userRequestId || String(state.streamingRequestId) === userRequestId)) || (state.streamingMessageId && (!userRequestId || String(state.streamingMessageId) === userRequestId)) || last && !((Object.prototype.hasOwnProperty.call(extra,'isRequestTerminal') ? extra.isRequestTerminal === true : last.complete === true)) || !user && session && (session.isBusy || session.isRunActive || session.isTurnActive || session.isSending || session.isPending || session.isHydrating)),
    };
  } catch (_) { return null; }
}
// CodeDaddy 的 Agents 页面不向注入端暴露会话 controller（findConversationControllers
// 恒返回空），但消息节点带有稳定的 data-* 标识。这里只按这些标识读取当前会话、
// 本轮用户消息、最后一条助手消息与「正在生成」指示器，不返回任何正文。
// 消息必须限定在当前可见的 .agents-split-pane 内：同一个窗口会同时挂载多个会话，
// 直接查 document 会把隐藏会话的消息混进来。
// CodeDaddy 没有 per-request controller，complete 用「停止按钮可见」和助手正文
// 非空近似；调用方还需要连续两次读到同一快照才认作完成（避免首帧误判）。
function probeCodeBuddySessionReceipt(expectedReceipt) {
  const container = document.querySelector('#codebuddy-agents-container');
  if (!container) return null;
  const main = container.querySelector('[data-cb-composer-main]');
  const pane = (main && main.closest && main.closest('.agents-split-pane[data-conversation-id]')) ||
    document.querySelector('.agents-split-pane[data-conversation-id]');
  const selected = document.querySelector('.agents-conversation-row.is-selected[data-conversation-id]');
  const conversationId = String(
    (pane && pane.getAttribute('data-conversation-id')) ||
    (selected && selected.getAttribute('data-conversation-id')) || '',
  );
  const scope = pane || null;
  const users = scope ? Array.from(scope.querySelectorAll('[data-discussion-message-type="user"][data-discussion-message-id]')) : [];
  const assistants = scope ? Array.from(scope.querySelectorAll('[data-discussion-message-type="assistant"][data-discussion-message-id]')) : [];
  const expectedUserMessageId = String(expectedReceipt && expectedReceipt.userMessageId || '');
  const expectedRequestId = String(expectedReceipt && expectedReceipt.requestId || '');
  const user = (expectedUserMessageId || expectedRequestId)
    ? users.find(m => String(m.getAttribute('data-discussion-message-id') || '') === expectedUserMessageId ||
        (!!expectedRequestId && String(m.getAttribute('data-message-request-id') || '') === expectedRequestId)) ||
      users[users.length - 1]
    : users[users.length - 1];
  const last = assistants[assistants.length - 1] || null;
  const streaming = !!(scope && Array.from(scope.querySelectorAll('[aria-label*="点击停止"]')).some(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }));
  let textLength = 0;
  try { textLength = last ? String(last.innerText || last.textContent || '').length : 0; } catch (_) { textLength = 0; }
  const requestId = String(last && last.getAttribute('data-message-request-id') || '');
  return {
    conversationId,
    userMessageId: String(user && user.getAttribute('data-discussion-message-id') || ''),
    requestId,
    assistantId: String(last && last.getAttribute('data-discussion-message-id') || ''),
    assistantRequestId: requestId,
    textLength,
    complete: !!last && !streaming && textLength > 0,
    cancelled: false,
    error: false,
    busy: streaming,
  };
}

// 判定一次回执快照的状态，供等待循环区分「还没好」和「已经不能等」。
// 空快照表示渲染进程暂时读不到会话（账号切换、路由切换、重新挂载都会出现），
// 这是可重试的过渡态，不能当成失败：否则一次瞬时读空就会让整个多账号任务中断。
function receiptState(receipt, snapshot) {
  if (!snapshot) return { ok: false, reason: 'pending' };
  if (snapshot.conversationId !== receipt.conversationId) return { ok: false, reason: 'conversation-changed', message: '目标会话不再可见 已停止等待' };
  const snapshotRequestId = snapshot.requestId || snapshot.assistantRequestId || '';
  if (snapshot.userMessageId !== receipt.userMessageId && snapshotRequestId !== receipt.requestId) return { ok: false, reason: 'other-request', message: '会话已有其他请求 已停止等待' };
  if (snapshot.error || snapshot.cancelled) return { ok: false, reason: 'failed', message: '会话回复失败或已取消' };
  if (receipt.requestId && snapshot.assistantRequestId && snapshot.assistantRequestId !== receipt.requestId) return { ok: false, reason: 'pending' };
  return { ok: !!snapshot.assistantId && snapshot.assistantId !== receipt.baselineAssistantId && snapshot.complete && !snapshot.busy, reason: 'pending' };
}
function receiptComplete(receipt, snapshot) {
  const state = receiptState(receipt, snapshot);
  if (state.message) throw new Error(state.message);
  return state.ok;
}
module.exports = {assertAccountRequestUrl,createTaskState,cancellableWait,createRendererGate,probeSessionReceipt,probeCodeBuddySessionReceipt,receiptState,receiptComplete};
