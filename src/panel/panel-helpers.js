function createBrandClickAction(options) {
  var count = 0, timer = null, alive = true;
  return {
    click: function () {
      if (!alive) return;
      count++;
      if (timer !== null) options.clearTimeout(timer);
      timer = options.setTimeout(function () {
        timer = null;
        var open = count > 0 && count < 5;
        count = 0;
        if (alive && open) options.openWebsite();
      }, 1200);
      if (count === 5) options.unlockDebug();
    },
    destroy: function () {
      alive = false;
      if (timer !== null) options.clearTimeout(timer);
      timer = null;
      count = 0;
    },
  };
}

function createFabAppearance(options) {
  var styles = options.allowedStyles || ['white', 'black', 'glass'];
  var current = options.defaultStyle || 'black';
  try {
    var saved = options.storage.getItem(options.key);
    // 主题色外观已移除：旧存档里的 theme 迁到黑色并写回，避免面板里四个单选全不亮。
    if (saved === 'theme') {
      saved = 'black';
      options.storage.setItem(options.key, saved);
    }
    if (styles.indexOf(saved) >= 0) current = saved;
  } catch (_) {}
  if (styles.indexOf(current) < 0) current = styles[0] || 'black';
  function apply() {
    options.fab.setAttribute('data-wbs-robot-style', current);
    if (options.root) options.root.setAttribute('data-wbs-robot-style', current);
  }
  apply();
  return {
    get: function () { return current; },
    set: function (value) {
      if (styles.indexOf(value) < 0) return;
      current = value;
      try { options.storage.setItem(options.key, current); } catch (_) {}
      apply();
    },
  };
}

// 机器人闲置吸边：只监听指针位置，不拦截 WorkBuddy 事件；由 build lifecycle 清理。
function createFabQuietMode(options) {
  var fab = options.fab;
  var win = options.window;
  var doc = options.document;
  var timer = null;
  var near = false;
  var alive = true;
  var IDLE_MS = 5000;
  var enabled = false;
  try { enabled = options.storage.getItem(options.settingKey) === '1'; } catch (_) {}

  // 用未变换的尺寸计算，避免旋转/过渡中的包围盒让靠近区域来回跳动。
  function geometry() {
    var width = fab.offsetWidth * 0.5;
    var height = fab.offsetHeight * 0.5;
    var right = parseFloat(fab.style.right) || 22;
    var bottom = parseFloat(fab.style.bottom) || 22;
    var side = options.dockSide ? options.dockSide() : 'right';
    var bounds = options.bounds ? options.bounds() : { left: 0, right: win.innerWidth };
    var edge = side === 'left' ? bounds.left : bounds.right;
    var left = win.innerWidth - right - width;
    var rightX = left + width;
    // inset: 机器人距所贴会话区边缘的距离（停靠时为 FAB_EDGE_GAP）。
    var inset = side === 'left' ? left - edge : edge - rightX;
    return { width: width, height: height, side: side, edge: edge, left: left, right: rightX,
      bottom: bottom, inset: inset, centerY: win.innerHeight - bottom - height / 2 };
  }
  function applyQuietGeometry() {
    var box = geometry();
    // 贴右边时向右收出，贴左边时向左收出；只露头部 4px，多余部分由 clip 收起。
    var shift = box.inset + box.width / 2 + box.height / 2 - 4;
    fab.style.setProperty('--wbs-fab-quiet-shift', (box.side === 'left' ? -shift : shift) + 'px');
    // A chat edge inside the window cannot rely on viewport clipping.
    // Convert the overflow back to the robot's unscaled coordinates.
    fab.style.setProperty('--wbs-fab-quiet-clip', Math.max(0, box.width + box.height - 8) + 'px');
    fab.classList.toggle('is-dock-left', box.side === 'left');
  }
  function cancel() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  function wake() {
    if (!alive) return;
    cancel();
    fab.classList.remove('is-quiet');
    if ((fab.classList.contains('hidden') || fab.classList.contains('is-area-hidden'))) near = false;
    if (!enabled || near || (fab.classList.contains('hidden') || fab.classList.contains('is-area-hidden')) || options.isDragging()) return;
    timer = setTimeout(function () {
      timer = null;
      if (!alive || near || (fab.classList.contains('hidden') || fab.classList.contains('is-area-hidden')) || options.isDragging() || fab.contains(doc.activeElement)) return;
      applyQuietGeometry();
      fab.classList.add('is-quiet');
    }, IDLE_MS);
  }
  options.listen(win, 'pointermove', function (event) {
    if (!enabled || event.pointerType === 'touch' || (fab.classList.contains('hidden') || fab.classList.contains('is-area-hidden')) || options.isDragging()) return;
    var box = geometry();
    var docked = fab.classList.contains('is-quiet');
    // 停靠时只响应露出的头部附近；恢复后扩大保活范围，方便移向按钮点击。
    var next = box.side === 'left'
      ? event.clientX >= box.edge - 4 && event.clientX <= (docked ? box.edge + 18 : box.right + 24)
      : event.clientX >= (docked ? box.edge - 18 : box.left - 24) && event.clientX <= box.edge + 4;
    next = next && Math.abs(event.clientY - box.centerY) <= box.width / 2 + (docked ? 12 : 24);
    if (next !== near) { near = next; wake(); }
  }, { capture: true, passive: true });
  options.listen(win, 'pointerout', function (event) {
    if (!event.relatedTarget && near) { near = false; wake(); }
  }, { passive: true });
  options.listen(win, 'resize', function () { near = false; wake(); });
  options.listen(fab, 'pointerenter', function (event) {
    if (event.pointerType !== 'touch') near = true;
    wake();
  });
  options.listen(fab, 'focusin', wake);
  options.listen(fab, 'focusout', wake);
  wake();
  return {
    wake: wake,
    refresh: function () {
      fab.classList.toggle('is-dock-left', (options.dockSide ? options.dockSide() : 'right') === 'left');
      if (fab.classList.contains('is-quiet')) applyQuietGeometry();
    },
    isEnabled: function () { return enabled; },
    setEnabled: function (value) {
      enabled = !!value;
      try { options.storage.setItem(options.settingKey, enabled ? '1' : '0'); } catch (_) {}
      wake();
    },
    destroy: function () { alive = false; cancel(); fab.classList.remove('is-quiet'); },
  };
}

// Keep the decision logic independent from DOM selectors so it can be regression-tested.
// `suspected` is intentionally conservative: it asks for human review instead of sending
// another prompt automatically when a provider stops without an explicit error.
function classifySessionHealth(snapshot) {
  var s = snapshot || {};
  if (s.blocked) return { status: 'blocked', confidence: 'high', reason: 'decision-prompt' };
  if (s.error || s.networkFailure) return { status: 'error', confidence: 'high', reason: s.networkFailure ? 'network-failure' : 'error-ui' };
  if (!s.observed) return { status: 'idle', confidence: 'none', reason: 'not-observed' };
  if (s.busy) return { status: 'running', confidence: 'high', reason: 'generation-active' };
  if (s.manualStop) return { status: 'stopped', confidence: 'high', reason: 'manual-stop' };
  if (Number(s.idleForMs || 0) < 2500) return { status: 'settling', confidence: 'low', reason: 'settling' };
  if (s.completionMarker) return { status: 'completed', confidence: 'high', reason: 'completion-marker' };
  if (s.hasAssistant && s.assistantChanged !== false && s.hasCompletionActions && Number(s.assistantTextLength || 0) > 0) {
    return { status: 'completed', confidence: 'medium', reason: 'assistant-actions' };
  }
  if ((!s.hasAssistant || Number(s.assistantTextLength || 0) === 0) && Number(s.idleForMs || 0) >= 8000) {
    return { status: 'suspected', confidence: 'medium', reason: 'empty-assistant' };
  }
  if (s.looksTruncated || Number(s.idleForMs || 0) >= 8000) {
    return { status: 'suspected', confidence: 'low', reason: s.looksTruncated ? 'truncated-assistant' : 'idle-without-completion' };
  }
  return { status: 'settling', confidence: 'low', reason: 'no-completion-evidence' };
}

var MODEL_QUOTA_REASON_CODES = { 14012: true, 14014: true, 14018: true, 14019: true, 6000: true, 6004: true };

function normalizeModelRateLimitError(error) {
  if (!error || typeof error !== 'object') return null;
  var terminal = error.terminal && typeof error.terminal === 'object' ? error.terminal : {};
  var details = terminal.details && typeof terminal.details === 'object' ? terminal.details : {};
  function numberValue() {
    for (var i = 0; i < arguments.length; i++) {
      if (arguments[i] === null || arguments[i] === undefined || arguments[i] === '' || typeof arguments[i] === 'boolean') continue;
      var n = Number(arguments[i]);
      if (Number.isSafeInteger(n)) return n;
    }
    return null;
  }
  // Official model limits use terminal.bizCode even when the outer request
  // reports a transport error.
  var code = Number(terminal.bizCode) === 6000 || Number(terminal.bizCode) === 6004
    ? Number(terminal.bizCode) : numberValue(error.code, error.bizCode, terminal.bizCode, details.code);
  var statusCode = numberValue(error.statusCode, error.status, error.httpStatus);
  var requestModelId = String(error.requestModelId || error.modelId || details.requestModelId || '').slice(0, 160);
  var category = String(error.category || error.type || details.category || '').slice(0, 80).toLowerCase();
  var message = String(error.message || terminal.message || details.message || '').slice(0, 240);
  // WorkBuddy 5.8's terminal.details is text, and may contain the only reset
  // date. Match its banner's reset source without retaining provider text.
  var resetTextSource = [terminal.details, terminal.message, error.message].filter(function (value) {
    return typeof value === 'string';
  }).map(function (value) { return value.slice(0, 4096); }).join(' ');
  var rateLimited = code === 6000 || statusCode === 429 || /rate.?limit|频率|限流/i.test(category + ' ' + message);
  var usageLimited = code === 6004;
  var quotaExhausted = code === 14018 || code === 14012 || code === 14014 || code === 14019 || /quota|credit|额度|积分|余额/i.test(category + ' ' + message);
  var authFailure = statusCode === 401 || statusCode === 403 || /auth|credential|登录|认证/i.test(category + ' ' + message);
  var resetAt = null;
  var resetSource = details.resetAt || details.reset_at || terminal.resetAt || error.resetAt;
  if (resetSource === undefined || resetSource === null || resetSource === '') {
    var resetMatch = /(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\s*\(?UTC[+-]\d{1,2}\)?)?)/i.exec(resetTextSource);
    if (resetMatch) resetSource = resetMatch[1];
  }
  if (resetSource !== undefined && resetSource !== null && resetSource !== '') {
    var resetNumber = Number(resetSource);
    if (Number.isFinite(resetNumber)) resetAt = resetNumber < 1e12 ? Math.round(resetNumber * 1000) : Math.round(resetNumber);
    else {
      var resetText = String(resetSource).trim();
      resetText = resetText.replace(/\s*\(?UTC\+0?8(?:00)?\)?$/i, '+08:00').replace(' ', 'T');
      // Official cap dates are Shanghai wall clock, even on non-China hosts.
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(resetText)) resetText += '+08:00';
      var parsed = Date.parse(resetText);
      if (Number.isFinite(parsed)) resetAt = parsed;
    }
  }
  // 一次 429 属于某个具体请求。报错自带的时间优先，拿不到时由调用方补上消息开始时间：
  // 判断这条报错是不是上个账号留下的，要看「请求什么时候发出」，不是「我们什么时候读到」。
  function parseMoment(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'boolean') return 0;
    if (typeof value === 'object') {
      if (typeof value.getTime !== 'function') return 0;
      var timeValue = Number(value.getTime());
      return isFinite(timeValue) && timeValue > 0 ? Math.round(timeValue) : 0;
    }
    var moment = Number(value);
    if (isFinite(moment) && moment > 0) return moment < 1e12 ? Math.round(moment * 1000) : Math.round(moment);
    var parsedMoment = Date.parse(String(value));
    return isFinite(parsedMoment) && parsedMoment > 0 ? parsedMoment : 0;
  }
  var startedAt = 0;
  var startedSource = [error.createdAt, error.createTime, error.at, error.timestamp,
    terminal.createdAt, terminal.createTime, terminal.at, terminal.timestamp,
    details.createdAt, details.createTime, details.at, details.timestamp];
  for (var startedIndex = 0; startedIndex < startedSource.length; startedIndex++) {
    var momentValue = parseMoment(startedSource[startedIndex]);
    if (momentValue) { startedAt = momentValue; break; }
  }
  return {
    code: code,
    statusCode: statusCode,
    category: category,
    requestModelId: requestModelId,
    resetAt: resetAt,
    startedAt: startedAt,
    rateLimited: rateLimited,
    usageLimited: usageLimited,
    quotaExhausted: quotaExhausted,
    authFailure: authFailure,
    nonRetryable: rateLimited || usageLimited || quotaExhausted || authFailure || MODEL_QUOTA_REASON_CODES[code] === true,
    terminal: terminal === error.terminal || terminal.isTerminal === true,
  };
}

// Cap statistics have their own read-only subscription. Auto-continue may be
// disabled or detach a finished reply before its terminal error arrives.
function createModelRateLimitObserver(options) {
  var bindings = new Map();
  var alive = true;
  function inspect(controller, binding) {
    if (!alive) return;
    try {
      var state = controller.sessionStore.getState() || {};
      var messages = controller.messageStore && typeof controller.messageStore.getState === 'function'
        ? controller.messageStore.getState() : null;
      var assistant = messages ? selectLatestAssistantMessage(messages) : null;
      // 报错所属请求的开始时间。切号后重新注入会把上个账号留在会话记录里的 429 一起带回来，
      // 只有请求发出时间能说明这次报错是谁发出来的；同一份报错沿用它第一次算出的时间，
      // 后续心跳不能把时间刷新成「现在」（更早的时间更可信，出现即采信）。
      var requestStartedAt = conversationUsageTimeStart(assistant);
      [state.error, state.warning].forEach(function (error) {
        var normalized = normalizeModelRateLimitError(error);
        if (!normalized || (normalized.code !== 6004 && normalized.code !== 6000)) return;
        var modelId = normalized.requestModelId || String(state.model || state.modelId || '');
        if (!modelId) return;
        var limitKey = [modelId, normalized.code, normalized.resetAt || ''].join('|');
        var candidateStart = normalized.startedAt || requestStartedAt || 0;
        if (binding.limitKey !== limitKey) {
          binding.limitKey = limitKey;
          binding.errorStartedAt = candidateStart;
        } else if (candidateStart && (!binding.errorStartedAt || candidateStart < binding.errorStartedAt)) {
          binding.errorStartedAt = candidateStart;
        }
        binding.latest = {
          conversationId: String(controller.conversationId || ''),
          assistantId: String(error.requestId || ''),
          rateLimited: normalized.code === 6000,
          limitType: normalized.code === 6004 ? 'usage' : 'frequency',
          errorCode: normalized.code,
          errorRequestModelId: modelId,
          errorModelName: modelId,
          errorResetAt: normalized.resetAt,
          errorStartedAt: binding.errorStartedAt || 0,
        };
      });
      // Keep the sanitized cap after WorkBuddy clears a transient error, so a
      // temporary local API failure can retry on the next discovery heartbeat.
      if (binding.latest) options.record(binding.latest);
      // 反向证据：同一个模型刚刚跑完一次正常回复，就是「现在能用」的直接证据。
      // 只认本页亲眼看到从运行中变成完成的那一次，历史消息和恢复出来的旧回复不算，
      // 否则每次注入都会把真实存在的限流记录误删。
      if (assistant) {
        var assistantId = String(assistant.id || assistant.requestId || '');
        var extra = assistant.extra && typeof assistant.extra === 'object' ? assistant.extra : {};
        var finished = assistant.complete === true || extra.isRequestTerminal === true;
        if (binding.messageId !== assistantId) {
          binding.messageId = assistantId;
          binding.messageFinished = finished;
        } else if (finished && !binding.messageFinished) {
          binding.messageFinished = true;
          var successModel = String(extra.modelId || extra.model || assistant.modelId || assistant.model || '').slice(0, 160);
          var terminalError = normalizeModelRateLimitError(state.error || state.warning);
          var limitError = !!terminalError && (terminalError.code === 6000 || terminalError.code === 6004);
          if (successModel && extra.isCancelled !== true && !limitError && typeof options.recordSuccess === 'function') {
            options.recordSuccess(successModel);
          }
        }
      }
    } catch (_) {}
  }
  function refresh() {
    if (!alive) return;
    var controllers;
    try { controllers = options.discover() || []; } catch (_) { return; }
    var seen = new Set(controllers);
    bindings.forEach(function (binding, controller) {
      if (seen.has(controller)) return;
      try { if (binding.unsubscribe) binding.unsubscribe(); } catch (_) {}
      bindings.delete(controller);
    });
    controllers.forEach(function (controller) {
      if (!controller || !controller.sessionStore || typeof controller.sessionStore.getState !== 'function') return;
      var binding = bindings.get(controller);
      if (!binding) {
        binding = {};
        bindings.set(controller, binding);
        try {
          binding.unsubscribe = controller.sessionStore.subscribe(function () { inspect(controller, binding); });
        } catch (_) {}
      }
      inspect(controller, binding);
    });
  }
  refresh();
  var lastPollAt = 0;
  var timer = options.setInterval(function () {
    // 页面不可见时模型状态不会变，暂停轮询，避免后台窗口持续读取 store。
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    // 低负载模式把实际读取降到 1/3（心跳仍是 5 秒，切换开关后立即生效，不用重建定时器）。
    var now = Date.now();
    if (now - lastPollAt < wbsLitePollGap(5000)) return;
    lastPollAt = now;
    refresh();
  }, 5000);
  return { refresh: refresh, destroy: function () {
    alive = false;
    options.clearInterval(timer);
    bindings.forEach(function (binding) { try { if (binding.unsubscribe) binding.unsubscribe(); } catch (_) {} });
    bindings.clear();
  } };
}

function selectLatestAssistantMessage(messageState) {
  var state = messageState || {};
  var messages = Array.isArray(state.messages) ? state.messages : [];
  var streamingMessageId = state.streamingMessageId == null ? '' : String(state.streamingMessageId);
  var streamingRequestId = state.streamingRequestId == null ? '' : String(state.streamingRequestId);
  if (streamingMessageId || streamingRequestId) {
    for (var si = messages.length - 1; si >= 0; si--) {
      var streaming = messages[si];
      if (!streaming || streaming.messageType !== 'assistant') continue;
      if ((streamingMessageId && String(streaming.id || '') === streamingMessageId) ||
          (streamingRequestId && String(streaming.requestId || '') === streamingRequestId)) return streaming;
    }
  }
  for (var mi = messages.length - 1; mi >= 0; mi--) {
    var message = messages[mi];
    if (!message || message.messageType !== 'assistant') continue;
    var id = String(message.id || message.requestId || '');
    if (/^timeline:/.test(id)) continue; // context-compaction 等时间线合成项不是一次助手回复
    return message;
  }
  return null;
}

function parseComposerContentBlock(node) {
  if (!node || !node.getAttribute) return null;
  try {
    var raw = node.getAttribute('data-contentblock') || '';
    return JSON.parse(raw.indexOf('&quot;') >= 0 ? raw.replace(/&quot;/g, '"') : raw);
  } catch (e) {
    return null;
  }
}

// Preserve the DOM order of text and inline content blocks. Reading innerText
// separately from querySelectorAll loses that order when quotes are interleaved.
function composerBlocksFromTree(editor) {
  if (!editor || !editor.childNodes) return [];

  function appendText(output, value) {
    var text = String(value || '').replace(/[\uFEFF\u200B]/g, '');
    if (!text) return;
    var last = output[output.length - 1];
    if (last && last.type === 'text') last.text += text;
    else output.push({ type: 'text', text: text });
  }

  function collect(node, output) {
    if (!node) return;
    if (node.nodeType === 3) {
      appendText(output, node.nodeValue || '');
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.hasAttribute && node.hasAttribute('data-slate-placeholder')) return;
    if (node.hasAttribute && node.hasAttribute('data-contentblock')) {
      var item = parseComposerContentBlock(node);
      if (item && item.type) output.push(item);
      return;
    }
    var children = node.childNodes || [];
    for (var i = 0; i < children.length; i++) collect(children[i], output);
  }

  var blocks = [];
  for (var i = 0; i < editor.childNodes.length; i++) {
    var part = [];
    collect(editor.childNodes[i], part);
    if (!part.length) continue;
    if (blocks.length) appendText(blocks, '\n');
    for (var j = 0; j < part.length; j++) {
      if (part[j].type === 'text') appendText(blocks, part[j].text);
      else blocks.push(part[j]);
    }
  }
  while (blocks.length && blocks[0].type === 'text' && !blocks[0].text) blocks.shift();
  while (blocks.length && blocks[blocks.length - 1].type === 'text' && !blocks[blocks.length - 1].text) blocks.pop();
  return blocks;
}

function composerTextFromTree(editor) {
  return composerBlocksFromTree(editor).filter(function (block) {
    return block && block.type === 'text';
  }).map(function (block) { return block.text; }).join('');
}

var SESSION_MONITOR_ACTIVE_STATUSES = {
  planning: true, preparing: true, connecting: true, working: true, running: true,
  tool_start: true, tool_end: true, handoff: true, summarizing: true,
  waiting_team_members: true, model_requesting: true, model_streaming: true,
  model_done: true, tool_executing: true, await_input: true, awaitinput: true,
  waiting_input: true, waiting_user_input: true,
};
var SESSION_MONITOR_TERMINAL_STATUSES = {
  completed: true, cancelled: true, canceled: true, done: true, failed: true,
  error: true, terminated: true, archived: true, deleted: true, killed: true,
};
function normalizeSessionMonitorStatus(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
}

// WorkBuddy's session resource is the authoritative cross-session lifecycle
// source. Prefer any terminal token across status/protocolStatus/state so a
// stale working field cannot mask a newer completed protocol status.
function normalizeSessionMonitorResourceRecord(record, eventName) {
  var value = record && typeof record === 'object' ? record : {};
  var id = String(value.id || value.sessionId || value.conversationId || '').trim();
  if (!id) return null;
  var tokens = [value.protocolStatus, value.status, value.state].map(normalizeSessionMonitorStatus).filter(Boolean);
  if (eventName === 'sessionDeleted') tokens.unshift('deleted');
  var terminalStatus = '';
  for (var i = 0; i < tokens.length; i++) {
    if (SESSION_MONITOR_TERMINAL_STATUSES[tokens[i]]) { terminalStatus = tokens[i]; break; }
  }
  var status = terminalStatus || tokens[0] || '';
  var pendingInputKind = normalizeSessionMonitorStatus(value.pendingInputKind);
  // 官方侧栏「待确认」= status 'pending'（cb-agent-card__status-tag「待确认」，
  // pending.fallback.waiting 文案；列表分运行中/规划中 vs 待确认）。store 未推
  // pendingInputKind 时，用该语义把 pending 视作待批准信号。
  if (!pendingInputKind && String(value.status || '') === 'pending') pendingInputKind = 'permission';
  var queueRuntime = value.messageQueueRuntime && typeof value.messageQueueRuntime === 'object' ? value.messageQueueRuntime : null;
  var queueActive = !!(queueRuntime && queueRuntime.paused !== true &&
    (queueRuntime.inflightItemId || Number(queueRuntime.pendingItemCount || 0) > 0 ||
      Number(queueRuntime.sendingItemCount || 0) > 0));
  var promptActive = typeof value.activePromptStartedAt === 'number' && Number.isFinite(value.activePromptStartedAt);
  var active = !terminalStatus && (!!SESSION_MONITOR_ACTIVE_STATUSES[status] ||
    pendingInputKind === 'permission' || pendingInputKind === 'question' || pendingInputKind === 'user_input' ||
    queueActive || promptActive);
  return {
    id: id,
    title: String(value.name || value.title || '').slice(0, 120),
    status: status,
    pendingInputKind: pendingInputKind,
    protocolStatus: normalizeSessionMonitorStatus(value.protocolStatus),
    state: normalizeSessionMonitorStatus(value.state),
    activePromptStartedAt: promptActive ? Number(value.activePromptStartedAt) : 0,
    queueRevision: queueRuntime ? [
      String(queueRuntime.inflightItemId || ''), Number(queueRuntime.pendingItemCount || 0),
      Number(queueRuntime.sendingItemCount || 0), queueRuntime.paused === true,
    ] : null,
    updatedAt: Number(value.updatedAt || value.updated_at || 0) || 0,
    lastActivityAt: Number(value.lastActivityAt || value.last_activity_at || 0) || 0,
    active: active,
    terminal: !!terminalStatus,
    event: String(eventName || 'sessionUpdated'),
  };
}

function subscribeSessionMonitorResource(resource, listener) {
  if (!resource || typeof resource.on !== 'function' || typeof listener !== 'function') return function () {};
  var subscriptions = [];
  function recordsFromPayload(eventName, payload) {
    if (eventName !== 'sessionsChanged') return [payload];
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return [];
    return payload.agents || payload.sessions || payload.conversations || payload.records || [];
  }
  ['sessionUpdated', 'sessionCreated', 'sessionDeleted', 'sessionsChanged'].forEach(function (eventName) {
    var handler = function (payload) {
      var records = recordsFromPayload(eventName, payload);
      for (var i = 0; i < records.length; i++) {
        var update = normalizeSessionMonitorResourceRecord(records[i], eventName);
        if (update) listener(update);
      }
    };
    try {
      resource.on(eventName, handler);
      subscriptions.push([eventName, handler]);
    } catch (_) {}
  });
  return function () {
    if (typeof resource.off !== 'function') return;
    for (var i = 0; i < subscriptions.length; i++) {
      try { resource.off(subscriptions[i][0], subscriptions[i][1]); } catch (_) {}
    }
    subscriptions = [];
  };
}

// Keep a renderer-local baseline so a broad sessionsChanged snapshot only
// marks records whose observable state actually changed. The daemon receives
// ids and event names, never message text or session contents.
function createSessionDirtyTracker(send, options) {
  var opts = options || {};
  var seen = Object.create(null);
  var pending = Object.create(null);
  var timer = null;
  var delay = Math.max(0, Number(opts.delay == null ? 120 : opts.delay));
  function signature(update) {
    var value = update && typeof update === 'object' ? update : {};
    // Account reloads emit status/state/active/terminal churn for every row.
    // Those fields describe the renderer lifecycle, not session content. Keep
    // only the persisted metadata revisions that can represent an edit; the
    // daemon still uses its row-revision fallback when a content event is
    // missed.
    return JSON.stringify([
      String(value.id || ''), String(value.title || ''), String(value.customTitle || ''),
      // Opening/activating a copied conversation updates lastActivityAt on
      // some WorkBuddy builds. That is renderer lifecycle churn, not a
      // message edit; updatedAt remains the content-side revision fallback.
      Number(value.updatedAt || 0),
    ]);
  }
  function flush() {
    timer = null;
    var batch = Object.keys(pending).map(function (id) { return pending[id]; });
    pending = Object.create(null);
    if (batch.length && typeof send === 'function') send(batch);
  }
  function queue(update) {
    var id = String(update && update.id || '').trim();
    if (!id) return false;
    // Do not let a trailing lifecycle update overwrite an explicit deletion.
    if (!pending[id] || pending[id].event !== 'sessionDeleted') {
      pending[id] = { id: id, event: String(update.event || 'sessionUpdated').slice(0, 40) };
    }
    if (timer == null) timer = setTimeout(flush, delay);
    return true;
  }
  function observe(update) {
    var id = String(update && update.id || '').trim();
    if (!id) return false;
    if (update.event === 'sessionDeleted') {
      delete seen[id];
      return queue(update);
    }
    var next = signature(update);
    if (seen[id] === undefined) {
      seen[id] = next;
      return String(update.event || '') === 'sessionCreated' ? queue(update) : false;
    }
    if (seen[id] === next) return false;
    seen[id] = next;
    return queue(update);
  }
  function baseline(records) {
    var list = Array.isArray(records) ? records : [];
    for (var i = 0; i < list.length; i++) {
      var id = String(list[i] && (list[i].id || list[i].sessionId || '') || '').trim();
      if (id) seen[id] = signature(list[i]);
    }
    if (typeof send === 'function') send({ ready: true });
  }
  function destroy() {
    if (timer != null) clearTimeout(timer);
    timer = null;
    pending = Object.create(null);
    seen = Object.create(null);
  }
  return { observe: observe, baseline: baseline, flush: flush, destroy: destroy };
}

// In-memory state for background-session monitors. This deliberately has no
// persistence or daemon transport: the About-page viewer is a live diagnostic
// surface and must not turn conversation activity into a local log file.
function findLatestManualAutomationRun(tasks, runs) {
  var taskById = Object.create(null);
  (Array.isArray(tasks) ? tasks : []).forEach(function (task) {
    if (task && task.id) taskById[task.id] = task;
  });
  return (Array.isArray(runs) ? runs : []).filter(function (run) {
    return run && run.status === 'running' && taskById[run.taskId] && taskById[run.taskId].manualRunnable === true;
  }).sort(function (a, b) {
    return Number(b.startedAt || 0) - Number(a.startedAt || 0);
  })[0] || null;
}

// 宿主深浅色标记：WorkDaddy 的 data-wbs-theme-id、VS Code 的 cb-dark / 主题名。
function panelThemeDarkFromMarkers() {
  try {
    var html = document.documentElement || {};
    var themeId = String(html.getAttribute('data-wbs-theme-id') || '');
    if (themeId === 'dark' || themeId === 'nebula' || /-dark$/.test(themeId) ||
        themeId === 'gemini' || themeId === 'deepseek' || themeId === 'minimax') return true;
    if (String(html.getAttribute('data-theme') || '') === 'dark') return true;
    if (/\bcb-dark\b/.test(String(html.className || ''))) return true;
    var name = document.body ? String(document.body.getAttribute('data-vscode-theme-name') || '') : '';
    return /dark/i.test(name);
  } catch (_) { return false; }
}

// 浮层定位：优先贴宿主左右外侧，放不下再上下翻，最后夹回视口安全区。
function placeFloatNearRect(rect, anchor, width, height) {
  var margin = 8;
  var gap = 10;
  var vw = Math.max(320, window.innerWidth);
  var vh = Math.max(240, window.innerHeight);
  var box = anchor || rect;
  var left;
  var top = box.top;
  if (rect.left - gap - width >= margin) left = rect.left - gap - width;
  else if (rect.right + gap + width <= vw - margin) left = rect.right + gap;
  else if (rect.top - gap - height >= margin) { left = rect.left; top = rect.top - gap - height; }
  else if (rect.bottom + gap + height <= vh - margin) { left = rect.left; top = rect.bottom + gap; }
  else left = Math.max(margin, Math.min(rect.left, vw - width - margin));
  return {
    left: Math.round(Math.max(margin, Math.min(left, vw - width - margin))),
    top: Math.round(Math.max(margin, Math.min(top, vh - height - margin))),
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    collectConversationUsage: collectConversationUsage,
    conversationUsageHeadline: conversationUsageHeadline,
    conversationUsageCacheRead: conversationUsageCacheRead,
    conversationUsageCacheWrite: conversationUsageCacheWrite,
    conversationUsagePromptTokens: conversationUsagePromptTokens,
    conversationUsageCacheHitPct: conversationUsageCacheHitPct,
    conversationUsageTime: conversationUsageTime,
    CONVERSATION_USAGE_THRESHOLDS: CONVERSATION_USAGE_THRESHOLDS,
    WBS_USAGE_PREFS: WBS_USAGE_PREFS,
    usageStackBuckets: usageStackBuckets,
    conversationMessagesToMarkdown: conversationMessagesToMarkdown,
    createUsageActivity: createUsageActivity,
    createBuildLifecycle: createBuildLifecycle,
    createBrandClickAction: createBrandClickAction,
    createFabAppearance: createFabAppearance,
    classifySessionHealth: classifySessionHealth,
    normalizeModelRateLimitError: normalizeModelRateLimitError,
    createModelRateLimitObserver: createModelRateLimitObserver,
    selectLatestAssistantMessage: selectLatestAssistantMessage,
    composerBlocksFromTree: composerBlocksFromTree,
    composerTextFromTree: composerTextFromTree,
    normalizeSessionMonitorResourceRecord: normalizeSessionMonitorResourceRecord,
    subscribeSessionMonitorResource: subscribeSessionMonitorResource,
    createSessionDirtyTracker: createSessionDirtyTracker,
    findLatestManualAutomationRun: findLatestManualAutomationRun,
    panelThemeDarkFromMarkers: panelThemeDarkFromMarkers,
    placeFloatNearRect: placeFloatNearRect,
  };
}
