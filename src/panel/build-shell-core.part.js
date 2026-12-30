  function build() {
    initWbsUsagePrefs();
    var lifecycle = createBuildLifecycle();
    var registerDisposer = lifecycle.registerDisposer;
    // 灵感「填入输入框后手动发送」的自动删除依赖两个 document 级捕获监听，必须在注入时
    // 无条件接线：灵感图标常驻输入框、任意页签都能填入并发送，而默认激活的是账号页，
    // 用户可能从不切到会话页；若只在 buildSessionsPane 里接线，这类用户填入灵感后手动
    // 点发送不会触发 deleteInspirationAfterSend，灵感残留在暂存里。guard 变量放这里，
    // 保证先于调用初始化，且接线全程只做一次。
    var inspGlobalListenersWired = false;
    function mountPersistentOverlay(node) {
      node.setAttribute('data-wbs-panel-overlay', '');
      // 所有产品都写 profile：挂 body 的浮层按产品套深色变量与层级规则。
      node.setAttribute('data-wbs-profile', PROFILE_ID);
      document.body.appendChild(node);
    }
    // 统一自绘确认弹窗：替代所有原生 window.confirm，视觉与图 1 的确认框同一套组件。
    // 挂在面板内继承主题变量；Esc、点遮罩、取消都算放弃，只有确定才执行 onConfirm。
    // lines 支持字符串或 { text, value }，后者把动态值单独放跳过翻译的节点里。
    // list 用于清理类确认先列出将清理的条目，listMore 说明截断与总数。
    // 打开期间 .wbs-modal-mask 会被 canRefreshSessions 识别并暂停会话轮询。
    function wbsCleanupTr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
    function wbsFormatListTime(ms) {
      var n = Number(ms);
      if (!isFinite(n) || n <= 0) return '';
      var date = new Date(n < 1e12 ? n * 1000 : n);
      if (isNaN(date.getTime())) return '';
      return date.toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      });
    }
    // 清理清单要显示账号名：先确保账号列表可用，再统一走 resolveAccountLabel 脱敏口径。
    function previewEnsureAccounts() {
      if (typeof sessionsState !== 'undefined' && sessionsState && Array.isArray(sessionsState.accounts) && sessionsState.accounts.length) {
        return Promise.resolve(sessionsState.accounts);
      }
      return api('/api/accounts').then(function (data) {
        var accounts = (data && data.accounts) || [];
        if (typeof sessionsState !== 'undefined' && sessionsState) sessionsState.accounts = accounts;
        return accounts;
      }).catch(function () { return []; });
    }
    function previewAccountLabel(uid, accounts) {
      var key = String(uid || '').trim();
      if (!key) return wbsCleanupTr('未知账号');
      var list = Array.isArray(accounts) ? accounts : [];
      for (var i = 0; i < list.length; i++) {
        if (String((list[i] && list[i].uid) || '') === key) return resolveAccountLabel(list[i], key);
      }
      return resolveAccountLabel({ uid: key }, key);
    }
    function wbsConfirm(opts) {
      var o = opts || {};
      var mask = document.createElement('div');
      // 挂到面板内并复用面板遮罩：只覆盖当前面板、居中于面板，不盖住整个窗口。
      mask.className = 'wbs-modal-mask wbs-modal-mask-panel wbs-confirm-mask';
      var lines = (o.lines || []).map(function (line) {
        if (line && typeof line === 'object') {
          return '<div>' + esc(line.text) + ' <span data-wbs-i18n-skip="1">' + esc(line.value) + '</span></div>';
        }
        return '<div>' + esc(String(line)) + '</div>';
      }).join('');
      var listHtml = '';
      if (Array.isArray(o.list) && o.list.length) {
        listHtml = '<div class="wbs-confirm-list" role="list">' + o.list.map(function (item) {
          var title = item && typeof item === 'object' ? item.title : item;
          var sub = item && typeof item === 'object' ? item.sub : '';
          return '<div class="wbs-confirm-list-item" role="listitem">' +
            '<div class="wbs-confirm-list-main" data-wbs-i18n-skip="1">' + esc(String(title == null ? '' : title)) + '</div>' +
            (sub ? '<div class="wbs-confirm-list-sub" data-wbs-i18n-skip="1">' + esc(String(sub)) + '</div>' : '') +
            '</div>';
        }).join('') + '</div>';
      }
      if (o.listMore) {
        listHtml += '<div class="wbs-confirm-list-more" data-wbs-i18n-skip="1">' + esc(String(o.listMore)) + '</div>';
      }
      mask.innerHTML = '<div class="wbs-modal wbs-confirm-modal" role="dialog" aria-modal="true">' +
        '<div class="wbs-modal-title">' + esc(o.title || '确定') + '</div>' +
        '<div class="wbs-modal-body">' + lines + listHtml + '</div>' +
        '<div class="wbs-modal-actions">' +
          (o.hideCancel ? '' : '<button class="wbs-modal-btn" type="button" data-wbs-confirm="cancel">' + esc(o.cancelText || '取消') + '</button>') +
          '<button class="wbs-modal-btn wbs-modal-ok" type="button" data-wbs-confirm="ok">' + esc(o.okText || '确定') + '</button>' +
        '</div></div>';
      (panel || root || document.body).appendChild(mask);
      applyI18n(mask);
      var okBtn = mask.querySelector('[data-wbs-confirm="ok"]');
      var cancelBtn = mask.querySelector('[data-wbs-confirm="cancel"]');
      var returnFocus = document.activeElement;
      var settled = false;
      function finish(accepted) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', keyHandler, true);
        mask.remove();
        // 先执行回调恢复控件（如取消时解除 disabled、确认时等保存请求收尾），
        // 再归还焦点；回调返回 Promise 时等它落定后焦点才落得到可用控件上。
        var result = null;
        if (accepted && typeof o.onConfirm === 'function') result = o.onConfirm();
        if (!accepted && typeof o.onCancel === 'function') result = o.onCancel();
        var restoreFocus = function () {
          if (returnFocus && returnFocus.isConnected && typeof returnFocus.focus === 'function') returnFocus.focus();
        };
        if (result && typeof result.then === 'function') result.then(restoreFocus, restoreFocus);
        else restoreFocus();
      }
      function keyHandler(event) {
        if (event.key === 'Escape' && o.dismissible !== false) { event.stopPropagation(); finish(false); }
      }
      mask.addEventListener('click', function (event) {
        if (event.target === mask) { if (o.dismissible !== false) finish(false); return; }
        var act = event.target && event.target.getAttribute && event.target.getAttribute('data-wbs-confirm');
        if (act === 'cancel') finish(false);
        else if (act === 'ok') finish(true);
      });
      document.addEventListener('keydown', keyHandler, true);
      (cancelBtn || okBtn).focus();
    }
    var alive = true;
    var buildTimeouts = [];
    var buildIntervals = [];
    var buildFrames = [];
    var sleepSyncTimer = null;
    var avatarTimer = null;
    var debugTimer = null;
    var sessionHealthTimer = null;
    var sessionHealth = {
      sessionId: null,
      observed: false,
      generationAt: 0,
      lastBusyAt: 0,
      baselineAssistantNode: null,
      baselineAssistantTextLength: 0,
      lastStatus: 'idle',
      result: { status: 'idle', confidence: 'none', reason: 'not-observed' },
    };

    function removeTimer(list, id) {
      var index = list.indexOf(id);
      if (index >= 0) list.splice(index, 1);
    }
    function setBuildTimeout(fn, delay) {
      var id = setTimeout(function () {
        removeTimer(buildTimeouts, id);
        if (alive) fn();
      }, delay);
      buildTimeouts.push(id);
      return id;
    }
    function setBuildInterval(fn, delay) {
      var id = setInterval(function () {
        if (alive) fn();
      }, delay);
      buildIntervals.push(id);
      return id;
    }
    function requestBuildFrame(fn) {
      var request = window.requestAnimationFrame || function (callback) { return setTimeout(callback, 40); };
      var id = request(function () {
        removeTimer(buildFrames, id);
        if (alive) fn();
      });
      buildFrames.push(id);
      return id;
    }
    function listen(target, type, handler, options) {
      target.addEventListener(type, handler, options);
      registerDisposer(function () { target.removeEventListener(type, handler, options); });
    }

    // 会话用量：数据来自官方 ConversationController 的 messageStore，
    // 入口是输入工具条里的机器人图标，明细浮层常驻 body，不再有折叠小窗。
    var conversationUsage = {
      surface: null,
      controller: null,
      unsubscribe: null,
      launcher: null,
      openMode: 'hover',
      // 钉住与位置跨会话持久化：刷新、更新、重进都保持上次状态。
      pinned: (function () {
        try { return localStorage.getItem('wbs-usage-pinned') === '1'; } catch (_) { return false; }
      })(),
      popover: null,
      configuring: false,
      // 用户本次会话亲手拖过/调过宽：记忆落点即便压住正文也不再自动挪走。
      // 新落点带 origin 标记，重启后不会再被「压住正文」的旧规则否掉。
      userPlaced: false,
      // 旧格式落点（没有 origin 标记）只做一次「压住正文」校验：
      // 判定用的会话矩形与面板高度会随会话切换、设置面板开合变化，
      // 反复校验会让窗口在记忆位与停靠位之间来回弹跳。
      posChecked: false,
      // 旧落点判否后本次运行不再使用它：只把 base 置空的话，下一拍又会从
      // localStorage 读回来，窗口在停靠位与旧落点之间来回跳。
      // 存储本身保留，下次启动按当时的布局再判一次，不会永久丢掉用户位置。
      posRejected: false,
      hoverTimer: null,
      closeTimer: null,
      // 主题样式面板：闲置收起计时 + 最后一次「面板内操作」的时间戳。
      // 切换样式会重写面板 DOM，指针下的节点被换掉、:hover 会闪断，
      // 所以判「用户还在挑」只看这个时间戳，不看 hover。
      stylePanelTimer: null,
      stylePanelTouchedAt: 0,
      // 指针离开面板的时刻：离开满 STYLE_PANEL_LEAVE_MS 也算「停止操作」。
      stylePanelLeftAt: 0,
      restoringUsageFocus: false,
      state: null,
      messages: null,
      // 会话指标当前挂在哪条消息上：id 用 base id，turnIndex 用于只在更新轮次到来时才搬。
      sessionHost: null,
      // 上下文分母、计时与模型只读信息的短期缓存
      limitCache: null,
      modelState: null,
      timing: Object.create(null),
      timingSession: null,
      // 会话切走时留下的快照，切回直接采用，避免历史整段重扫。
      timingSnapshots: Object.create(null),
      lastDoneAt: 0,
      metrics: null,
      // metrics 是按哪一份 state 算出来的：心跳只补卡片、不重画浮层时，
      // 用旧 metrics 会让「会话指标」落后一拍，会话合计看起来没有实时跟。
      metricsState: null,
      // 性能缓存：避免 800ms 轮询反复全量扫描
      ctrlCacheId: null,
      ctrlCache: null,
      ctrlScanTick: 0,
      lastSig: '',
      // 子智能体用量摘要：宿主只把子智能体的积分并进主消息，Token 与输出
      // Token 留在会话目录的 subagents/*.jsonl，由守护进程按会话只读汇总。
      subagentUsage: null,
      // 请求级真实用量（逐次 API 调用汇总），与子智能体摘要同一次 /api/session-usage 拉回：
      // Token 按各次调用输入+输出之和、速度按真实解码时长，不再用宿主 message.usage 凑。
      requestUsage: null,
      requestUsageForce: false,
      subagentFor: '',
      subagentAt: 0,
      subagentPending: false,
      subagentPendingAt: 0,
      // 性能计数：只做整数累加，供 __wbsDiag.usagePerf 在控制台核对节流是否生效。
      perf: { syncTicks: 0, syncRuns: 0, syncSkippedHidden: 0, syncSkippedGap: 0, cardSyncs: 0, cardSkippedHidden: 0, cardRebuilds: 0 },
      // 首次注入即使窗口在后台也允许挂载一次入口/卡片，之后隐藏状态不再扫描。
      mountedOnce: false,
      cardsMounted: false,
      // 性能节流：最后一次真正执行的同步 / tick / 计时扫描时间。
      // 800ms 心跳只负责唤醒，空闲时按 usagePollGap() 拉开实际工作量。
      lastSyncAt: 0,
      tickAt: 0,
      timingAt: 0,
      // 主题变量签名：主题、深浅色与节点存在性都没变时不重复全量刷样式。
      styleSig: '',
      darkCache: null,
      // 消息卡强调色缓存：避免每拍 getComputedStyle 强制样式重算。
      cardAccent: null,
      // 折扣窗口按「规则 + 模型 + 分钟」缓存，600ms 轮询不会反复做 1500 次分钟探测。
      discountCache: null,
      // 浮层：秒级刷新句柄、是否固定、拖拽后的落点
      tickTimer: null,
      dragLeft: null,
      dragTop: null,
      // 落点基准：{left, top, vw, vh} = 用户松手那一刻的像素 + 当时的视口尺寸。
      // 视口变化时按比例换算，夹紧只作用于渲染，不回写基准（否则缩小再放大就回不到原处）。
      pos: null,
      posLoaded: false,
      // 默认停靠落点：首次算出的停靠位在同一视口内原样复用。
      // 切会话、新建会话都会换掉正文与输入区矩形，重算会把窗口挪到别处；
      // 这里记下「这次打开停在哪」，视口尺寸变了才重新停靠。
      dockPlacement: null,
      // 同一时间只允许一个拖拽/调宽会话；指针事件丢失时靠它复位，避免卡死或叠加位移。
      interactionKind: '',
      dragCleanup: null,
      resizeCleanup: null,
      // 滑条本地占位：拖动/提交后宿主回包前，渲染一律以本地值为准，避免来回跳。
      sliderDraft: { context: null, thinking: null },
      draggingSlider: '',
      lastSliderCommit: null,
      // 模型下拉：菜单挂 body，官方上下文每次渲染刷新。
      modelMenu: null,
      modelOfficial: null,
      // 模型列表由模型行悬浮展开：只有悬停打开的菜单在指针离开「模型行 + 列表」联合区后立即收起，
      // 键盘聚焦打开的菜单交给 Esc 与点外关闭，不被鼠标移动误伤。
      modelMenuHoverOpen: false,
      // 「已删除」分组默认收起，展开状态只在本轮菜单打开期间保留。
      modelRemovedOpen: false,
      // 模型悬浮说明：浮层与指针位置同样挂在本实例上，重注入/关闭菜单时一起摘掉。
      modelTip: null,
      modelTipRow: null,
      modelTipSig: '',
      modelTipPointer: null,
    };
    var CONVERSATION_USAGE_ENABLED_KEY = 'workdaddy.session.conversationUsageEnabled';
    var conversationUsageEnabled = true;
    try { conversationUsageEnabled = localStorage.getItem(CONVERSATION_USAGE_ENABLED_KEY) !== '0'; } catch (_) {}
    // 每条回答末尾的会话指标卡总开关，主题设置里可随时关掉。
    var MESSAGE_USAGE_ENABLED_KEY = 'workdaddy.messageUsageEnabled';
    var messageUsageEnabled = true;
    try { messageUsageEnabled = localStorage.getItem(MESSAGE_USAGE_ENABLED_KEY) !== '0'; } catch (_) {}
    // 会话指标的固定状态：切换会话会重建消息卡，只改 DOM 类会丢；
    // 记在 localStorage 里，下一次渲染、下一个会话都按上次的选择展开。
    var MESSAGE_USAGE_PINNED_KEY = 'workdaddy.messageUsagePinned';
    var messageUsagePinned = false;
    try { messageUsagePinned = localStorage.getItem(MESSAGE_USAGE_PINNED_KEY) === '1'; } catch (_) {}
    function setMessageUsagePinned(pinned) {
      messageUsagePinned = !!pinned;
      try { localStorage.setItem(MESSAGE_USAGE_PINNED_KEY, messageUsagePinned ? '1' : '0'); } catch (_) {}
    }
    function setMessageUsageEnabled(enabled) {
      messageUsageEnabled = !!enabled;
      try { localStorage.setItem(MESSAGE_USAGE_ENABLED_KEY, messageUsageEnabled ? '1' : '0'); } catch (_) {}
      if (!messageUsageEnabled) {
        removeUsageMessageCards();
        if (!conversationUsageEnabled) stopUsageTicker();
        return;
      }
      syncMessageUsageCards(conversationUsage.state);
      // 之前小窗与会话指标同时关闭时整条数据链路是停的，重新打开要立刻补一拍。
      conversationUsage.lastSyncAt = 0;
      syncConversationUsage(true);
    }
    // 消息卡是一整块：本轮指标、会话指标、模型列表都跟着上面那一个开关走。
    // 不再拆成三个可关的子项——本轮指标就是会话指标的首行，拆开只会出现
    // 「本轮关了、会话还能开」这种自相矛盾的组合。
    // 「进行中」提示只存在于工具条那一整块（图标 + 呼吸环），
    // 小窗里不再重复一条提示条，所以也不再需要它自己的开关。
    function usageNumber(value) {
      var number = Number(value);
      return isFinite(number) && number >= 0 ? number : 0;
    }
    function formatUsageTokens(value) {
      value = usageNumber(value);
      if (value >= 1000000000) return (value / 1000000000).toFixed(1).replace(/\.0$/, '') + 'B';
      if (value >= 1000000) return (value / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
      if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
      return String(Math.round(value));
    }
    function formatUsageCredit(value, known) {
      var formatted = usageNumber(value).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
      if (known) return formatted;
      return usageNumber(value) > 0 ? '≥' + formatted : '—';
    }
    // 卡片与模型表里的积分永远是「已知」口径：未知值由调用方先判成「—」，
    // 这里不再重复传 known，也避免每拍都现造一个闭包当格式化器。
    function usageCreditText(value) {
      return formatUsageCredit(value, true);
    }
    function formatUsagePercent(value) {
      if (value === null || value === undefined) return '';
      return (Math.round(Number(value) * 10) / 10).toFixed(1).replace(/\.0$/, '') + '%';
    }
    function formatUsageSpeed(value) {
      if (value === null || value === undefined) return '';
      return (Math.round(Number(value) * 10) / 10).toFixed(1) + ' tok/s';
    }
    // 回答耗时：不足一分钟给一位小数的秒，之后按「分秒 / 时分」补零，读起来比 128s 直观。
    function formatUsageDuration(ms) {
      var total = usageNumber(ms);
      if (!isFinite(total) || total <= 0) return '';
      var seconds = total / 1000;
      if (seconds < 60) return (Math.round(seconds * 10) / 10).toFixed(1) + 's';
      var totalSeconds = Math.round(seconds);
      var pad = function (value) { return ('0' + value).slice(-2); };
      var hours = Math.floor(totalSeconds / 3600);
      var minutes = Math.floor((totalSeconds % 3600) / 60);
      var rest = totalSeconds % 60;
      if (hours > 0) return hours + ' 时 ' + pad(minutes) + ' 分';
      return minutes + ' 分 ' + pad(rest) + ' 秒';
    }
    function usagePercentLevel(pct) {
      if (pct === null || pct === undefined) return '';
      // 只有到 90% 才标红，之前一律正常色；不再有中间的黄色档。
      if (pct >= CONVERSATION_USAGE_THRESHOLDS.contextCriticalPct) return 'is-crit';
      return 'is-ok';
    }
    function usageSpeedLevel(tps, doneAt) {
      if (tps === null || tps === undefined) return '';
      if (doneAt && Date.now() - doneAt > CONVERSATION_USAGE_THRESHOLDS.speedIdleMs) return 'is-idle';
      if (tps < CONVERSATION_USAGE_THRESHOLDS.speedLowTps) return 'is-crit';
      if (tps < CONVERSATION_USAGE_THRESHOLDS.speedHighTps) return 'is-warn';
      return 'is-ok';
    }
    // 上下文分母只认宿主当前选中的窗口：会话行 → 模型选择器 props → 放弃。
    // 绝不硬编码 300K 兜底，取不到就只显示已用 token。
    function resolveContextLimit() {
      var controller = conversationUsage.controller;
      var id = String(controller && controller.conversationId || conversationUsage.surface && conversationUsage.surface.id || '');
      var cached = conversationUsage.limitCache;
      if (cached && cached.id === id && Date.now() - cached.at < 1500) return cached.value;
      var value = 0;
      try {
        var store = controller && controller.sessionStore;
        var state = store && typeof store.getState === 'function' ? store.getState() : null;
        if (state) {
          value = usageLengthValue(state.contextWindow || state.context_window || state.maxInputTokens ||
            state.selectedContextWindow || state.maxTokens);
        }
      } catch (_) { value = 0; }
      if (!value && WBS_COMPAT && typeof WBS_COMPAT.findModelSelectorState === 'function') {
        try {
          var modelState = WBS_COMPAT.findModelSelectorState(document);
          if (modelState) {
            conversationUsage.modelState = modelState;
            value = usageLengthValue(modelState.contextLimit);
          }
        } catch (_) { value = 0; }
      }
      conversationUsage.limitCache = { id: id, value: value, at: Date.now() };
      return value;
    }
    function usageRequestKey(message, index) {
      var extra = message && message.extra || {};
      return String(extra.conversationRequestId || message && message.requestId || message && message.id || ('message:' + index));
    }
    function usageMessageTerminal(message) {
      var extra = message && message.extra || {};
      return !!(message && (message.complete === true || extra.isRequestTerminal === true ||
        extra.isEnd === true || message.isEnd === true));
    }
    // 计速记录的有效区间：起止时间、输出量与 tok/s。只服务「最近一次请求」与波动，
    // 会话平均速度改由轮次直接加权（usageTurnWeightedSpeed），不再共用这张表。
    function usageTimingStats(item) {
      if (!item) return null;
      var start = item.fieldStart || item.first;
      var end = item.done || item.fieldDone;
      var output = usageNumber(item.output);
      if (!start || !end || end <= start || output < 15) return null;
      // 速度分母优先用「首输出 → 终态」的实际输出时长（已剔除输入等待与工具间隙）；
      // 只有没观察到首输出时才退回首见→终态的墙钟区间。
      // 实际输出可以持续数分钟（长思考/长正文），不再被墙钟那条 240 秒上限误杀。
      var observedMs = usageNumber(item.outputMs);
      var seconds = observedMs > 0 ? observedMs / 1000 : (end - start) / 1000;
      var maxSeconds = observedMs > 0 ? 3600 : 240;
      if (seconds < 0.25 || seconds > maxSeconds) return null;
      var tps = output / seconds;
      if (!(tps >= 1 && tps <= 400)) return null;
      return { output: output, seconds: seconds, tps: tps };
    }
    // 切走会话时留一份快照，切回直接采用，省掉一次历史全量重扫。
    function stashUsageTimingSnapshot() {
      var id = conversationUsage.timingSession;
      if (!id) return;
      conversationUsage.timingSnapshots[id] = {
        timing: conversationUsage.timing,
        lastDoneAt: conversationUsage.lastDoneAt,
      };
      // 只留最近 8 个会话，长时间运行时反复切换也不会无限增长。
      var ids = Object.keys(conversationUsage.timingSnapshots);
      for (var i = 0; i < ids.length - 8; i++) delete conversationUsage.timingSnapshots[ids[i]];
    }
    function restoreUsageTimingSnapshot(sessionId) {
      var snapshot = conversationUsage.timingSnapshots[sessionId];
      if (!snapshot) return false;
      conversationUsage.timingSession = sessionId;
      conversationUsage.timing = snapshot.timing || Object.create(null);
      conversationUsage.lastDoneAt = usageNumber(snapshot.lastDoneAt);
      return true;
    }
    function resetUsageTiming(sessionId) {
      conversationUsage.timingSession = sessionId;
      conversationUsage.timing = Object.create(null);
      conversationUsage.lastDoneAt = 0;
    }
    // 记录「模型首次产出」的时刻：思考/正文出现，或输出 Token 首次大于 0，都算开始输出。
    // 速度分母 = 首输出时刻 → 请求终态（一段连续区间），与 Ollama 的 eval_duration、
    // 推理框架的 decode 阶段口径一致：中间短暂静默算在生成里，输入/prefill 与工具
    // 之间（各自是独立请求）都不进来。不逐拍累加「有增长的拍」，避免宿主刷新慢半拍
    // 或思考期不吐文本时整段漏计，让速度虚高。
    function noteUsageOutputObserved(item, message, now, terminal) {
      if (!item || !message) return;
      // 终态才第一次见到这条回答时已经错过首输出，不能拿「现在」当起点，
      // 否则会把整段生成算成 0 时长；保持 0，由调用方退回宿主 elapsedMs / 墙钟。
      if (terminal && !item.outputFirstAt) return;
      var usage = message.usage || (message.extra && message.extra.usage) || {};
      var chars = conversationUsageOutputChars(message);
      var tokens = (Number(usage.outputTokens) || 0) + (conversationUsageThinkingTokens(usage) || 0);
      if (chars > 0 || tokens > 0) {
        item.outputSeen = true;
        if (!item.outputFirstAt) {
          // 首次看到时输出已经很大，或距离消息开始已经过了很久：说明观察是从中途
          // 才接上的（页面隐藏后恢复、重注入重建计时表、切回会话）。拿此刻当首输出
          // 会让分母从 0 起步，速度瞬间冲到几万 tok/s 再一路往下掉——宁可放弃这一段
          // 观察，交给宿主耗时 / 墙钟兜底，也不产出假读数。
          var startedAt = conversationUsageTimeStart(message);
          var lateBy = startedAt > 0 && now - startedAt > 5000;
          var alreadyLarge = tokens >= 200 || chars >= 800;
          if (lateBy || (startedAt <= 0 && alreadyLarge)) item.outputLate = true;
          else item.outputFirstAt = now;
        }
      }
    }
    // 只在内存里记「本轮首次出现 → 终态」的时间差，用来估算 tok/s；
    // 宿主自带 startedAt/finishedAt 时优先用字段。
    function noteUsageTiming(messages, sessionId) {
      if (conversationUsage.timingSession !== sessionId) {
        stashUsageTimingSnapshot();
        if (!restoreUsageTimingSnapshot(sessionId)) resetUsageTiming(sessionId);
      }
      var now = Date.now();
      var source = Array.isArray(messages) ? messages : [];
      var previousDone = 0;
      for (var i = 0; i < source.length; i++) {
        var message = source[i];
        if (!message) continue;
        var role = conversationUsageRole(message);
        // 输出观察不依赖 usage：流式早期宿主可能还没写输出 Token，但思考/正文已在涨。
        if (!message.usage && role !== 'assistant') continue;
        var key = usageRequestKey(message, i);
        var item = conversationUsage.timing[key];
        var fieldStart = conversationUsageTimeStart(message);
        var fieldDone = conversationUsageFinishTime(message);
        // 重开历史会话时没有内存里的首见时间，用上一条回答的完成时间补齐
        // 本轮起点；否则 done - first 恒为 0，速度与耗时整列空白。
        if (!fieldStart && fieldDone && previousDone && fieldDone > previousDone) {
          fieldStart = previousDone;
        }
        if (!item) {
          item = { first: fieldStart || previousDone || now, done: 0, fieldStart: fieldStart, fieldDone: fieldDone, output: 0 };
          conversationUsage.timing[key] = item;
        }
        var output = usageNumber(message.usage && message.usage.outputTokens);
        if (output > 0) item.output = output;
        if (!item.fieldStart) item.fieldStart = fieldStart;
        if (!item.fieldDone) item.fieldDone = fieldDone;
        if (fieldDone > previousDone) previousDone = fieldDone;
        var terminal = usageMessageTerminal(message);
        if (role === 'assistant' && !terminal) {
          noteUsageOutputObserved(item, message, now);
        }
        if (terminal && !item.done) {
          if (role === 'assistant') noteUsageOutputObserved(item, message, now, true);
          // 完成时间字段早于首输出说明字段不可靠（例如只落到 createTime），退回当前时刻。
          var doneAt = item.fieldDone;
          if (!doneAt || (item.outputFirstAt && doneAt < item.outputFirstAt)) doneAt = now;
          item.done = doneAt;
          if (item.done > conversationUsage.lastDoneAt) conversationUsage.lastDoneAt = item.done;
        }
        // 速度分母：首输出 → 终态（进行中用当前时刻）的连续区间。没有首输出
        // 记录（终态才首次见到/重开历史会话）保持 0，不拿墙钟凑。
        if (item.outputFirstAt) {
          var spanEnd = item.done || now;
          item.outputMs = spanEnd > item.outputFirstAt ? spanEnd - item.outputFirstAt : 0;
        }
      }
      var keys = Object.keys(conversationUsage.timing);
      if (keys.length > 40) {
        for (var k = 0; k < keys.length - 40; k++) delete conversationUsage.timing[keys[k]];
      }
    }
    // 官方上下文口径：输入工具栏的 contextUsage provider 就是宿主「上下文用量」
    // 面板的数据源，直接读它，百分比与五类分解才能和官方逐位一致。
    // 空会话（首页输入框）还没有消息，部分宿主不挂 contextUsage，只剩 model；
    // 这时仍然要能读到模型与思考档位，否则空态连模型都选不了。
    function usageFiberOf(node) {
      if (!node) return null;
      var names;
      try { names = Object.keys(node); } catch (_) { return null; }
      for (var i = 0; i < names.length; i++) {
        if (names[i].indexOf('__reactFiber$') === 0) return node[names[i]];
      }
      return null;
    }
    // CodeBuddy CN 新版输入区（agents-chat）没有 providers：模型与上下文
    // 直接以 props 形式挂在输入组件上（modelSelector / contextUsage），
    // 旧版 CN 则包在 inputProps 里，两种形状都要认。
    // 这里翻译成和国际版一致的官方桥结构，后续读写逻辑完全复用，不再出现
    // 「国际版能调、CN 版整块隐藏」的差异。
    // CN 的窗口长度是「960K」这种展示串，档位表是 {label,tokens} 对象；
    // 官方桥只认数字 token，先在入口统一解析。
    function usageLengthValue(value) {
      if (typeof value === 'number') return usageNumber(value);
      var text = String(value == null ? '' : value).trim();
      if (!text) return 0;
      var match = text.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?/);
      if (!match) return usageNumber(text);
      var number = Number(match[1]);
      var unit = (match[2] || '').toLowerCase();
      if (unit === 'k') number *= 1000;
      else if (unit === 'm') number *= 1000000;
      return isFinite(number) && number >= 0 ? number : 0;
    }
    // 上下文窗口档位在不同宿主版本里换了名字：CN 用 contextLengths（带 label），
    // 国际版把 supportedContextWindows 直接挂在模型或选择器上。只认 contextLengths
    // 会让有多档窗口的模型退化成「只有当前一档」，滑条被锁死在 300K。
    function usageContextLengthSources(option, selected, selector) {
      var owners = [option, selected, selector];
      var keys = ['contextLengths', 'supportedContextWindows', 'contextWindows', 'contextWindowOptions'];
      var entries = [];
      for (var i = 0; i < owners.length; i++) {
        var owner = owners[i];
        if (!owner || typeof owner !== 'object') continue;
        for (var k = 0; k < keys.length; k++) {
          var list = owner[keys[k]];
          if (!Array.isArray(list)) continue;
          for (var j = 0; j < list.length; j++) entries.push(list[j]);
        }
      }
      return entries;
    }
    function usageContextLengthEntryValue(entry) {
      if (entry && typeof entry === 'object') {
        return usageLengthValue(entry.tokens || entry.value || entry.contextWindow ||
          entry.context_window || entry.window || entry.size || entry.length || entry.label);
      }
      return usageLengthValue(entry);
    }
    function usageContextLengthValues(entries) {
      var values = [];
      for (var i = 0; i < entries.length; i++) {
        var value = usageContextLengthEntryValue(entries[i]);
        if (value && values.indexOf(value) < 0) values.push(value);
      }
      values.sort(function (a, b) { return a - b; });
      return values;
    }
    function usageAdaptCodebuddyProviders(source) {
      var selector = source && (source.modelSelector || (source.inputProps && source.inputProps.modelSelector));
      if (!selector || typeof selector !== 'object' || !Array.isArray(selector.options)) return null;
      var options = selector.options;
      var selected = selector.selectedModel || {};
      var selectedId = String(selector.selectedId || selected.id || '');
      var mappedOptions = [];
      var option = null;
      for (var i = 0; i < options.length; i++) {
        var item = options[i];
        if (!item || typeof item !== 'object' || !item.id) continue;
        // 保留原对象字段（倍率、图标、busyLevel 等），只补齐旧桥使用的名字
        if (!item.name && item.label) item.name = item.label;
        if (!Array.isArray(item.supportedEfforts)) item.supportedEfforts = [];
        mappedOptions.push(item);
        if (String(item.id) === selectedId) option = item;
      }
      if (!mappedOptions.length) return null;
      var pickEfforts = function (source, fallback) {
        if (source && Array.isArray(source.supportedEfforts) && source.supportedEfforts.length) {
          return source.supportedEfforts.slice();
        }
        return fallback && Array.isArray(fallback.supportedEfforts) ? fallback.supportedEfforts.slice() : [];
      };
      var selectedEfforts = pickEfforts(selected, option);
      var supportsReasoning = selected.supportsReasoning === true ||
        (selected.supportsReasoning !== false && !!(option && option.supportsReasoning));
      var rawLengths = usageContextLengthSources(option, selected, selector);
      var lengthList = usageContextLengthValues(rawLengths);
      // CN 的 onContextLengthChange 保存的是档位标签（"960K"），不是数字 token；
      // 传数字会写进非法配置，随后模型重启失败并弹「模型切换失败」。
      // 国际版只给数字档位，这时必须回传数字，不能把 "600000" 当标签。
      var lengthLabelOf = function (value) {
        var target = usageNumber(value);
        for (var i = 0; i < rawLengths.length; i++) {
          var entry = rawLengths[i];
          if (usageContextLengthEntryValue(entry) !== target) continue;
          if (typeof entry === 'string') return entry;
          if (entry && typeof entry === 'object') {
            if (entry.label != null) return String(entry.label);
            if (typeof entry.value === 'string') return entry.value;
          }
          return '';
        }
        return '';
      };
      var selectedLength = usageLengthValue(selector.selectedContextLength) ||
        usageLengthValue(selector.selectedContextWindow) ||
        usageLengthValue(option && option.selectedContextWindow) ||
        usageLengthValue(option && option.defaultContextLength) ||
        usageLengthValue(selected.selectedContextWindow) ||
        usageLengthValue(selected.maxInputTokens) || usageLengthValue(selected.maxAllowedSize);
      if (!lengthList.length && selectedLength) lengthList = [selectedLength];
      var bridgedUsage = {};
      var rawUsage = (source && (source.contextUsage || (source.inputProps && source.inputProps.contextUsage))) || {};
      for (var key in rawUsage) {
        if (Object.prototype.hasOwnProperty.call(rawUsage, key)) bridgedUsage[key] = rawUsage[key];
      }
      // 旧桥从 contextWindowControl 读档位表与当前长度；CN 把它放在模型目录里。
      if (lengthList.length || selectedLength) {
        if (!usageLengthValue(bridgedUsage.maxAllowedSize)) {
          // 官方上下文档位是 960K 时，上限必须跟着 960K 走；
          // selected.maxAllowedSize 在部分版本是 1M 的模型硬上限，不能优先。
          bridgedUsage.maxAllowedSize = usageLengthValue(bridgedUsage.maxInputTokens) || selectedLength ||
            usageLengthValue(selected.maxAllowedSize);
        }
        bridgedUsage.contextWindowControl = {
          props: { lengths: lengthList, selectedLength: selectedLength },
        };
      }
      // 偏好回调的参数个数各版本不一，按 arity 分派，避免把 modelId 当开关传进去。
      var callPref = function (fn, value) {
        if (typeof fn !== 'function') return;
        try {
          if (fn.length >= 2) fn(selectedId, value); else fn(value);
        } catch (_) {}
      };
      return {
        contextUsage: bridgedUsage,
        model: {
          selectedModel: {
            id: selectedId,
            name: selected.name || (option && option.name) || selectedId,
            supportsReasoning: supportsReasoning,
            isThinking: selector.selectedIsThinking !== false,
            reasoningEffort: String(selector.selectedReasoningEffort || (option && option.reasoningEffort) || ''),
            canDisableThinking: !!(selected.canDisableThinking || (option && option.canDisableThinking)),
            defaultEffort: String(selected.defaultEffort || (option && option.defaultEffort) || ''),
            supportedEfforts: selectedEfforts,
            maxInputTokens: usageLengthValue(selected.maxInputTokens),
            maxAllowedSize: usageLengthValue(selected.maxAllowedSize),
          },
          options: mappedOptions,
          // 旧桥把「切模型 / 思考开关 / 强度」都汇到 onChange 上
          onChange: function (next) {
            if (!next) return;
            var nextId = next.id != null ? String(next.id) : '';
            if (nextId && nextId !== selectedId) {
              if (typeof selector.onChange === 'function') {
                // 官方模型行只传 modelId 一个参数；多传思考/强度会被 CN
                // 当成一次带配置的模型重启，生成中直接报「模型切换失败」。
                // 思考与强度由宿主按模型偏好自行恢复，这里只切模型。
                selector.onChange(nextId);
              }
              return;
            }
            if (typeof next.isThinking === 'boolean' && next.isThinking !== (selector.selectedIsThinking !== false)) {
              callPref(selector.onThinkingPreferenceChange, next.isThinking);
            }
            if (next.reasoningEffort && next.reasoningEffort !== String(selector.selectedReasoningEffort || '')) {
              callPref(selector.onEffortPreferenceChange, next.reasoningEffort);
            }
          },
          onThinkingPreferenceChange: function (id, on) {
            callPref(selector.onThinkingPreferenceChange, !!on);
          },
          onEffortPreferenceChange: function (id, level) {
            callPref(selector.onEffortPreferenceChange, level);
          },
          onContextWindowChange: function (id, length) {
            var label = lengthLabelOf(length);
            callPref(selector.onContextLengthChange, label || usageLengthValue(length));
          },
        },
      };
    }
    function usageProvidersFromNode(node) {
      var fiber = usageFiberOf(node);
      var modelOnly = null;
      var hops = 0;
      while (fiber && hops++ < 80) {
        var props = fiber.memoizedProps;
        if (props && props.providers && props.providers.model) {
          if (props.providers.contextUsage) return props.providers;
          if (!modelOnly) modelOnly = props.providers;
        }
        // CodeBuddy CN 新版输入区：没有 providers，数据直接挂在输入组件 props
        // 或旧版的 inputProps 上，两种形状都交给同一个适配器。
        if (props) {
          var adaptSource = props.modelSelector ? props : (props.inputProps && props.inputProps.modelSelector ? props.inputProps : null);
          if (adaptSource) {
            var adapted = usageAdaptCodebuddyProviders(adaptSource);
            if (adapted) return adapted;
          }
        }
        fiber = fiber.return;
      }
      return modelOnly;
    }
    // CodeBuddy 的 Agents 窗口把模型选择器挂在输入区**内部**的子组件上
    // （props.modelSelector，options 里带 icon 与倍率），不在输入区祖先链上。
    // 只向上找永远读不到模型目录，面板的模型行只能退化成首字母牌。
    // 这里从落点向下补一次有界遍历：只认子树内的节点，预算封顶避免扫全页。
    function usageProvidersInSubtree(node) {
      var root = usageFiberOf(node);
      if (!root) return null;
      var stack = [];
      if (root.child) stack.push(root.child);
      var visited = 0;
      while (stack.length && visited++ < 900) {
        var fiber = stack.pop();
        if (!fiber) continue;
        var props = fiber.memoizedProps;
        if (props && typeof props === 'object') {
          if (props.providers && props.providers.model) {
            if (props.providers.contextUsage) return props.providers;
          }
          var adaptSource = props.modelSelector ? props : (props.inputProps && props.inputProps.modelSelector ? props.inputProps : null);
          if (adaptSource) {
            var adapted = usageAdaptCodebuddyProviders(adaptSource);
            if (adapted) return adapted;
          }
        }
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
      }
      return null;
    }
    // 落点按「一定存在」排序：工具条 → 上下文触发器 → 输入区 → 输入框本身；
    // 空会话里前两个可能整块不渲染，最后一层才是稳定兜底。
    var USAGE_PROVIDER_SEEDS = [
      '[data-cr-input-toolbar]',
      '.cr-input-toolbar__right',
      '.cr-input-toolbar',
      '.cr-context-usage',
      '[data-cr-context-usage]',
      '.conversation-input-area__input-stack',
      '.conversation-input-area',
      '.conversation-input',
      // CodeBuddy CN agents 新版输入区的稳定锚点
      '[data-cb-composer-main]',
      '[data-cb-composer-surface]',
      '[data-cb-composer-anchor]',
      '[data-cb-input-area]',
      '[data-cb-chat-root]',
      '.agents-chat-input',
      '[contenteditable="true"]',
    ];
    // 国际版 CodeDaddy 把窗口档位挂在模型选择器组件的 props（provider）上，
    // 不在输入区 toolbar 的 provider 树里。模型目录拿不到档位时，沿选择器
    // 的 fiber 链补一次，避免滑条只剩当前一档。1.5 秒缓存，避免每帧回溯。
    function usageDomContextWindows() {
      var now = Date.now();
      var cached = conversationUsage.domContextWindows;
      if (cached && now - usageNumber(conversationUsage.domContextWindowsAt) < 1500) return cached.slice();
      var found = [];
      try {
        // 只认宿主模型选择器的类名，不能用 [class*="model-selector"]：
        // 会把我们自己面板里的同名类也扫进来，误读成宿主档位。
        var nodes = document.querySelectorAll('.cr-model-selector__trigger, .cr-model-selector');
        for (var i = 0; i < nodes.length && i < 4 && !found.length; i++) {
          var fiber = usageFiberOf(nodes[i]);
          var hops = 0;
          while (fiber && hops++ < 90) {
            var props = fiber.memoizedProps;
            if (props && typeof props === 'object') {
              found = usageContextLengthValues(usageContextLengthSources(
                props.provider || props.model || null, null, props));
              if (found.length) break;
            }
            fiber = fiber.return;
          }
        }
      } catch (_) {}
      conversationUsage.domContextWindows = found;
      conversationUsage.domContextWindowsAt = now;
      return found.slice();
    }
    // 浮层展开或生成中，读数直接决定用户看到的数字，缓存要短；空闲时放宽。
    // 子树命中缓存必须带会话 id：切会话时输入区常被宿主复用成同一个节点，
    // 只比节点身份会把上一个会话的模型与档位表当成新会话的。
    function usageSubtreeCacheTtl() {
      var live = !!(conversationUsage.state && conversationUsage.state.live);
      var open = !!(conversationUsage.popover && !conversationUsage.popover.hidden);
      if (live || open) return 300;
      return wbsLiteModeActive() ? 5000 : 1500;
    }
    // 会话切换或换模型后，所有「按 DOM 落点缓存」的读数一并作废：
    // providerSubtree 与 domContextWindows 按节点身份缓存，输入区被宿主复用时
    // 不会自己失效，新会话第一帧就会沿用上一个会话的模型、档位表与窗口；
    // limitCache 与 modelState 同理。表现就是「进新会话小窗还是旧模型、
    // 旧上下文，点一下模型才对」。
    function resetUsageProviderCaches() {
      conversationUsage.providerSubtree = null;
      conversationUsage.domContextWindows = null;
      conversationUsage.domContextWindowsAt = 0;
      conversationUsage.limitCache = null;
      conversationUsage.modelState = null;
      conversationUsage.officialCache = null;
      conversationUsage.officialCacheAt = 0;
      conversationUsage.metricsDirty = true;
    }
    function usageProviderBridge() {
      var seedNodes = [];
      for (var i = 0; i < USAGE_PROVIDER_SEEDS.length; i++) {
        var nodes = document.querySelectorAll(USAGE_PROVIDER_SEEDS[i]);
        for (var j = 0; j < nodes.length && j < 4; j++) {
          var providers = usageProvidersFromNode(nodes[j]);
          if (providers) return providers;
          if (seedNodes.length < 8) seedNodes.push(nodes[j]);
        }
      }
      if (!seedNodes.length) return null;
      // 祖先链读不到才向下补一次，落点逐个试、命中为止。
      var cached = conversationUsage.providerSubtree;
      var surfaceKey = String(conversationUsage.surfaceId || '');
      var ttl = cached ? usageSubtreeCacheTtl() : 400;
      if (cached && cached.key === surfaceKey && cached.node === seedNodes[0] && Date.now() - cached.at < ttl) return cached.providers;
      var found = null;
      for (var s = 0; s < seedNodes.length && !found; s++) {
        found = usageProvidersInSubtree(seedNodes[s]);
      }
      conversationUsage.providerSubtree = { node: seedNodes[0], key: surfaceKey, at: Date.now(), providers: found };
      return found;
    }
    // 官方模型选择器给部分模型附带免费额度：{status, remainPercent, resetAt}。
    // remainPercent 是「剩余」百分比，0 到 100；status 有 normal / low / exhausted / creditUsing。
    // 宿主没有这个字段时返回 null，界面整块隐藏，不做任何猜测。
    function usageModelFreeQuota(option) {
      var raw = option && option.freeQuota;
      if (!raw || typeof raw !== 'object') return null;
      var percent = Number(raw.remainPercent);
      if (!isFinite(percent)) return null;
      var resetAt = Number(raw.resetAt);
      var status = String(raw.status || '');
      return {
        status: status,
        percent: Math.max(0, Math.min(100, Math.floor(percent))),
        resetAt: isFinite(resetAt) && resetAt > 0 ? resetAt : 0,
        exhausted: status === 'exhausted' || percent <= 0,
        creditUsing: status === 'creditUsing',
      };
    }
    // 只读当前模型与额度：不展开上下文长度计算，模型页轮询时开销最小。
    function usageModelQuotaSnapshot() {
      var bridge = usageProviderBridge();
      var model = bridge && bridge.model;
      if (!model) return null;
      var selected = model.selectedModel || model.selected || model.currentModel || model.current || {};
      var options = model.options || model.models || model.availableModels || model.modelOptions || [];
      var option = null;
      for (var i = 0; i < options.length; i++) {
        if (options[i] && String(options[i].id) === String(selected.id)) { option = options[i]; break; }
      }
      var quota = usageModelFreeQuota(option);
      var fromOfficial = false;
      if (!quota) {
        quota = usageModelQuotaFromOfficial(usageModelQuotaLine(selected.id));
        fromOfficial = !!quota;
      }
      if (!quota) return null;
      var id = String(selected.id || (option && option.id) || '');
      return {
        modelId: id,
        modelName: String(selected.name || selected.label || (option && (option.name || option.label)) || id || ''),
        quota: quota,
        fromOfficial: fromOfficial,
      };
    }
    function usageQuotaResetParts(resetAt, now) {
      var at = Number(resetAt);
      var from = Number(now);
      if (!isFinite(at) || at <= 0 || !isFinite(from)) return null;
      var diff = at - from;
      if (diff <= 0) return { unit: 'soon', n: 0, m: 0 };
      var minute = 60 * 1000;
      var hour = 60 * minute;
      var day = 24 * hour;
      if (diff < hour) return { unit: 'minutes', n: Math.max(1, Math.ceil(diff / minute)), m: 0 };
      if (diff < day) {
        var hours = Math.floor(diff / hour);
        var minutes = Math.ceil((diff - hours * hour) / minute);
        if (minutes >= 60) { hours += 1; minutes = 0; }
        return { unit: 'hours', n: hours, m: minutes };
      }
      return { unit: 'days', n: Math.ceil(diff / day), m: 0 };
    }
    function usageQuotaResetText(quota, now) {
      // 允许传 0 做「以某个时刻为基准」的计算，不能用 || 回退到 Date.now()。
      var base = now === undefined || now === null ? Date.now() : now;
      var parts = usageQuotaResetParts(quota && quota.resetAt, base);
      if (!parts) return '';
      if (parts.unit === 'soon') return wbsTranslateString('即将重置', WBS_LANGUAGE);
      if (parts.unit === 'minutes') return wbsTranslateString('约 {n} 分钟后重置', WBS_LANGUAGE).replace('{n}', parts.n);
      if (parts.unit === 'hours' && parts.m) {
        return wbsTranslateString('约 {h} 小时 {m} 分后重置', WBS_LANGUAGE).replace('{h}', parts.n).replace('{m}', parts.m);
      }
      if (parts.unit === 'hours') return wbsTranslateString('约 {n} 小时后重置', WBS_LANGUAGE).replace('{n}', parts.n);
      return wbsTranslateString('约 {n} 天后重置', WBS_LANGUAGE).replace('{n}', parts.n);
    }
    // 官方模型目录只对免费行下发百分比，其余模型按积分计费。守护进程把官方额度、
    // 按用量反推的额度与限流状态拼成一张表，面板按行显示，不再只看当前模型。
    // 面板只认这一种数据结构；宿主 freeQuota 只在整张表读不到时顶单行。
    var modelQuotaOfficial = { at: 0, retryAt: 0, models: [], account: null, pending: false };
    function usageModelQuotaLine(id) {
      var key = String(id || '');
      if (!key) return null;
      var models = modelQuotaOfficial.models || [];
      for (var i = 0; i < models.length; i++) {
        var line = models[i];
        if (line && line.freeId && String(line.freeId) === key) return line;
      }
      return null;
    }
    function usageModelQuotaFromOfficial(line) {
      if (!line) return null;
      var percent = Number(line.remainPercent);
      if (!isFinite(percent)) return null;
      var resetAt = Number(line.resetAt);
      var status = String(line.status || '');
      return {
        status: status,
        percent: Math.max(0, Math.min(100, Math.floor(percent))),
        resetAt: isFinite(resetAt) && resetAt > 0 ? resetAt : 0,
        exhausted: status === 'exhausted' || percent <= 0,
        creditUsing: status === 'creditUsing',
      };
    }
    function usageModelQuotaRefresh(force) {
      if (modelQuotaOfficial.pending) return;
      var now = Date.now();
      // 小窗开着时把节流从 30 秒收到 5 秒：花积分切到积分额度后能及时换热值；
      // 打开小窗、切换模型或当前模型换档时走 force，绕开成功态节流立刻取一次；
      // 空表/失败后的冷却（retryAt）对 force 同样生效，避免接口不可达时连续打请求。
      var minGap = (conversationUsage.popover && !conversationUsage.popover.hidden) ? 5000 : 30000;
      if (modelQuotaOfficial.retryAt && now < modelQuotaOfficial.retryAt) return;
      if (!force && modelQuotaOfficial.at && now - modelQuotaOfficial.at < minGap) return;
      modelQuotaOfficial.pending = true;
      api('/api/model-quota').then(function (result) {
        var models = result && Array.isArray(result.models) ? result.models : [];
        modelQuotaOfficial = {
          at: Date.now(),
          // 整张表为空说明这个账号没有可展示的额度数据，十分钟内不必再问。
          retryAt: models.length ? 0 : Date.now() + 10 * 60 * 1000,
          models: models,
          account: result && result.account ? result.account : null,
          pending: false,
        };
      }).catch(function () {
        // 官方接口不可达时不猜数：保留上次结果，一分钟后再试，避免轮询变成连续请求。
        modelQuotaOfficial = {
          at: modelQuotaOfficial.at,
          retryAt: Date.now() + 60000,
          models: modelQuotaOfficial.models || [],
          account: modelQuotaOfficial.account || null,
          pending: false,
        };
      }).then(function () {
        // 小窗开着时同一份额度也要立刻换热值；新块进来后要重新量一次高度，
        // 否则第一次拿到数据会把浮层顶出视口。
        try {
          renderUsagePopoverQuota();
          // 额度数据回来后同步模型选择器与已展开的模型列表标签：
          // 免费额度耗尽/转积分后「限时免费 / 免费额度」标签要立刻收掉。
          if (conversationUsage.modelOfficial) renderUsageModelSelector(conversationUsage.popover, conversationUsage.modelOfficial);
          if (conversationUsage.modelMenu && !conversationUsage.modelMenu.hidden) renderUsageModelMenu(false);
          applyUsageOverlayBudget(conversationUsage.state);
        } catch (_) {}
      });
    }
    function usageOfficialContext() {
      var providers = usageProviderBridge();
      if (!providers) return null;
      var cu = providers.contextUsage || {};
      var model = providers.model || {};
      // 字段名各宿主版本不一致：当前模型与可选列表都可能换名字，
      // 只认一个键会让图标/倍率/名称整列变成「未知模型」。
      var selected = model.selectedModel || model.selected || model.currentModel || model.current || {};
      var options = model.options || model.models || model.availableModels || model.modelOptions || [];
      // 官方模型目录原始对象留着：倍率、折扣标签这些字段名各版本不一样，
      // 只有拿到原对象才能按字段扫描，而不能只依赖映射后的几个已知键。
      if (options.length) conversationUsage.rawModelOptions = options;
      var option = null;
      for (var i = 0; i < options.length; i++) {
        if (options[i] && String(options[i].id) === String(selected.id)) { option = options[i]; break; }
      }
      var categories = cu.usageByCategory || {};
      var control = cu.contextWindowControl && cu.contextWindowControl.props ? cu.contextWindowControl.props : null;
      // 宿主给的档位可能是数字、'600K' 字符串或 {label,tokens} 对象；统一归一成数字，
      // 否则 usageWindowLabel 会把 '600K' 显示成 0K，提交时 usageNumber 也拿不到值。
      var controlLengths = control && Array.isArray(control.lengths) ? control.lengths.slice() : [];
      var lengths = usageContextLengthValues(controlLengths.concat(
        usageContextLengthSources(option, selected, model)));
      if (!lengths.length) lengths = usageDomContextWindows();
      // 写回宿主时优先用宿主原本的档位值（字符串标签），避免把数字塞进只认标签的控件。
      var rawControlLength = function (value) {
        var target = usageNumber(value);
        for (var i = 0; i < controlLengths.length; i++) {
          if (usageContextLengthEntryValue(controlLengths[i]) === target) return controlLengths[i];
        }
        return value;
      };
      var efforts = option && Array.isArray(option.supportedEfforts) ? option.supportedEfforts.slice() : [];
      var modelId = String(selected.id || selected.modelId || selected.key || '');
      var currentThinking = selected.isThinking !== false;
      var currentEffort = String(selected.reasoningEffort || '');
      // 关掉思考后宿主会清空强度，这里记住最后一次，重新打开时按原档恢复。
      if (currentEffort) conversationUsage.lastEffort = currentEffort;
      var fallbackEffort = currentEffort || String(conversationUsage.lastEffort || '') ||
        String(option && option.defaultEffort || '') || (efforts.length ? efforts[efforts.length - 1] : '');
      // 宿主的 onThinking/onEffort 包装器在部分输入实例上找不到回调，会静默失败；
      // onChange 走的是真实模型切换通道，带同样的 id 就是改思考模式。
      var changeModel = typeof model.onChange === 'function'
        ? function (next) {
          model.onChange({ id: modelId, isThinking: next.isThinking, reasoningEffort: next.reasoningEffort });
        }
        : null;
      // 切换模型沿用宿主真实通道；思考开关沿用当前偏好，新模型不支持思考时自动关闭。
      var changeModelById = typeof model.onChange === 'function'
        ? function (nextId) {
          var nextIdText = String(nextId || '');
          // 上一次 render 之后用户可能又改过思考开关或强度；换模型时按宿主当前值续用，
          // 否则会把「刚刚关掉的思考」按旧快照重新打开。
          var liveProviders = usageProviderBridge();
          var liveModel = liveProviders && liveProviders.model || null;
          var liveSelected = liveModel && liveModel.selectedModel || null;
          var liveSame = !!liveSelected && String(liveSelected.id || '') === modelId;
          var baseThinking = liveSame && liveSelected.isThinking === false ? false : currentThinking;
          var baseEffort = liveSame ? String(liveSelected.reasoningEffort || '') : currentEffort;
          if (!baseEffort) baseEffort = fallbackEffort;
          var nextOption = null;
          var liveOptions = liveModel ? (liveModel.options || liveModel.models || liveModel.availableModels || []) : [];
          var nextOptions = liveModel && Array.isArray(liveOptions) && liveOptions.length
            ? liveOptions : options;
          for (var n = 0; n < nextOptions.length; n++) {
            if (nextOptions[n] && String(nextOptions[n].id) === nextIdText) { nextOption = nextOptions[n]; break; }
          }
          if (!nextOption) return;
          // 这个小窗给目标模型记住过的强度优先：用户把某个模型拨到过最高，
          // 切走再切回来不该又掉回宿主的默认「高」。
          var savedPref = usageModelPref(nextIdText);
          var nextThinking = !!nextOption.supportsReasoning;
          if (savedPref && savedPref.thinking === false && nextOption.canDisableThinking) nextThinking = false;
          else if (nextThinking && baseThinking === false && nextOption.canDisableThinking) nextThinking = false;
          var nextEfforts = Array.isArray(nextOption.supportedEfforts) ? nextOption.supportedEfforts : [];
          var nextEffort = savedPref && savedPref.effort ? savedPref.effort : baseEffort;
          if (nextEfforts.length && nextEfforts.indexOf(nextEffort) < 0) nextEffort = nextEfforts[nextEfforts.length - 1];
          model.onChange({ id: nextIdText, isThinking: nextThinking, reasoningEffort: nextThinking ? nextEffort : baseEffort });
        }
        : null;
      var selectedLength = (control && usageLengthValue(control.selectedLength)) ||
        usageLengthValue(selected.selectedContextWindow) || usageLengthValue(selected.contextWindow) ||
        usageLengthValue(option && option.selectedContextWindow) ||
        usageLengthValue(model.selectedContextWindow) || usageLengthValue(option && option.defaultContextLength);
      var categoryTotal = usageNumber(categories.systemPrompt) + usageNumber(categories.tools) +
        usageNumber(categories.conversation) + usageNumber(categories.mcp) + usageNumber(categories.skills);
      var lastTokens = usageNumber(cu.lastTokens) || usageNumber(cu.totalTokens) || categoryTotal;
      return {
        used: lastTokens,
        // 分母必须和宿主「上下文用量」面板同源：maxAllowedSize 就是那一栏
        // 显示的 /300.0K，百分比才能逐位一致。以前优先取滑条已选长度，
        // 用户把窗口拨到 600K 而未发出下一条消息时，小窗显示 35.9%、
        // 官方面板仍是 71.8%（215.4K/300K），看起来就是「上下文不一致」。
        // 取不到官方上限时才退回已选窗口，最后才用其他旧字段。
        limit: usageLengthValue(cu.maxAllowedSize) || selectedLength || usageLengthValue(cu.contextWindow) ||
          usageLengthValue(cu.maxInputTokens),
        categories: {
          systemPrompt: usageNumber(categories.systemPrompt),
          tools: usageNumber(categories.tools),
          conversation: usageNumber(categories.conversation),
          mcp: usageNumber(categories.mcp),
          skills: usageNumber(categories.skills),
        },
        lengths: lengths,
        selectedLength: selectedLength,
        onContextWindow: typeof model.onContextWindowChange === 'function'
          ? function (length) { model.onContextWindowChange(modelId, length); }
          : (control && typeof control.onChange === 'function'
            ? function (length) { control.onChange(rawControlLength(length)); } : null),
        modelId: modelId,
        modelName: String(selected.name || selected.displayName || selected.label || ''),
        quota: usageModelFreeQuota(option),
        modelOptions: options.map(function (item) {
          return {
            id: String(item && (item.id || item.modelId || item.key) || ''),
            name: String(item && (item.name || item.displayName || item.label || item.title) || item && item.id || ''),
            supportsReasoning: !!(item && item.supportsReasoning),
            canDisableThinking: !!(item && item.canDisableThinking),
            defaultEffort: String(item && item.defaultEffort || ''),
            // 图标原样带着走：宿主给的是 React 元素，序列化在我们自己手里做。
            option: item || null,
          };
        }).filter(function (item) { return !!item.id; }),
        onModelChange: changeModelById,
        isThinking: selected.isThinking !== false,
        supportsThinking: !!selected.supportsReasoning,
        canDisableThinking: !!(option && option.canDisableThinking),
        effort: currentEffort,
        efforts: efforts,
        onThinking: changeModel
          ? function (on) { changeModel({ isThinking: !!on, reasoningEffort: on ? (currentEffort || fallbackEffort) : currentEffort }); }
          : (typeof model.onThinkingPreferenceChange === 'function'
            ? function (on) { model.onThinkingPreferenceChange(modelId, !!on); } : null),
        onEffort: changeModel
          ? function (level) { changeModel({ isThinking: true, reasoningEffort: level }); }
          : (typeof model.onEffortPreferenceChange === 'function'
            ? function (level) { model.onEffortPreferenceChange(modelId, level); } : null),
        isRequesting: !!cu.isRequesting,
      };
    }
    // 思考强度档位：取模型声明的 supportedEfforts，按从浅到深排序。
    var WBS_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    var WBS_EFFORT_LABEL = { minimal: '低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '极致' };
    function usageEffortLevels(official) {
      var efforts = official && official.efforts && official.efforts.length ? official.efforts.slice() : [];
      efforts.sort(function (a, b) { return WBS_EFFORT_ORDER.indexOf(a) - WBS_EFFORT_ORDER.indexOf(b); });
      return efforts;
    }
    function usageEffortLabel(value) {
      return WBS_EFFORT_LABEL[String(value || '')] || '';
    }
    // 思考滑条：最左是「无思考」，之后按模型声明的档位逐个排开。
    // 单档模型没有可选项，滑条固定在最右并置灰。
    function usageThinkStops(official) {
      var levels = usageEffortLevels(official);
      var stops = [];
      if (official && official.canDisableThinking) stops.push({ value: 'off', label: '无' });
      levels.forEach(function (level) {
        stops.push({ value: level, label: usageEffortLabel(level) || level });
      });
      if (!stops.length) {
        stops.push({ value: 'off', label: '无' });
        stops.push({ value: 'on', label: '高' });
      }
      return { stops: stops, levels: levels, locked: levels.length <= 1 };
    }
    function usageThinkIndex(official, stops) {
      if (!official) return 0;
      if (official.isThinking) {
        for (var i = 0; i < stops.length; i++) {
          if (stops[i].value === official.effort) return i;
        }
        return stops.length - 1;
      }
      for (var j = 0; j < stops.length; j++) {
        if (stops[j].value === 'off') return j;
      }
      return 0;
    }
    // 图例颜色按分类固定，排序后也不串色；未知分类才按序号兜底。
    // 分类配色向 Claude 品牌与 Claude Code /context 收敛：低饱和、同明度带撞色，
    // 暖灰只给系统提示词与不可操作项，Claude 赤陶给占比最大的对话消息，橄榄绿给工具，
    // 雾蓝给 MCP，灰紫给技能；浅深两套色值（不再深色沿用浅色高饱和）。
    // 颜色只落在小色块、网格格子与明细行选中淡洗上，文字与数字始终回正文色。
    var WBS_USAGE_CATEGORY_SLOT = {
      systemPrompt: 1, input: 1,
      tools: 2, cacheWrite: 2,
      conversation: 3, cacheRead: 3,
      mcp: 4, thinking: 5,
      skills: 5
    };
    function usageSeriesColor(key, index) {
      var slot = WBS_USAGE_CATEGORY_SLOT[key] || ((index || 0) % 5) + 1;
      return 'var(--wbs-cat-' + slot + ')';
    }
    // 胶囊几何保留 agy-capsule 的填充/手柄对齐思路（MIT，见 NOTICE），
    // 视觉层由 daddy-ui.css 收敛为 24px 轨道 + 24px 手柄 + 渐变漂移。
    // 手柄直径必须等于轨道高度：小于轨道时填充末端的半圆会从手柄上下露出一个尖角，
    // 看起来像胶囊右端被切了一刀（18px 手柄时代的真实缺陷）。
    var USAGE_SLIDER_KNOB = 24;
    var USAGE_SLIDER_STAR_COUNT = 22;
    var USAGE_SLIDER_GOLDEN = 0.6180339887498949;
    function usageStarHash(index, salt) {
      var value = ((index + 1) * (salt || 1) * 2654435761) % 4294967296;
      return ((value >>> 8) % 1000) / 1000;
    }
    var USAGE_SLIDER_STARS = (function () {
      var out = [];
      for (var i = 0; i < USAGE_SLIDER_STAR_COUNT; i++) {
        out.push({
          y: Math.round((8 + ((i * 8) % USAGE_SLIDER_STAR_COUNT) / (USAGE_SLIDER_STAR_COUNT - 1) * 84) * 100) / 100,
          phase: ((i + 1) * USAGE_SLIDER_GOLDEN) % 1,
          brightness: Math.round((0.5 + 0.5 * usageStarHash(i, 61)) * 1000) / 1000,
        });
      }
      return out;
    })();
    // 满档粒子：移植 dsh-reasoning-glow（MIT，Copyright (c) 2026 The dsh-reasoning-glow authors）
    // 的 18 颗上浮粒子参数，left / top / 尺寸 / 延迟基数 / 周期。
    var USAGE_SLIDER_SPARKS = [
      [5, 32, 2.4, 0.20, 4.8], [9, 62, 1.8, 0.70, 5.6], [14, 34, 2.8, 0.45, 4.2],
      [19, 70, 1.6, 0.90, 5.9], [24, 44, 2.2, 0.10, 5.2], [29, 76, 2.6, 0.60, 4.6],
      [34, 33, 1.8, 0.35, 6.1], [39, 58, 2.4, 0.80, 4.4], [44, 38, 1.6, 0.05, 5.4],
      [50, 68, 2.8, 0.55, 4.9], [55, 34, 1.8, 0.95, 5.8], [60, 52, 2.2, 0.30, 4.3],
      [65, 74, 1.6, 0.70, 6.2], [70, 36, 2.6, 0.15, 5.1], [75, 60, 1.8, 0.50, 4.7],
      [81, 34, 2.2, 0.85, 5.5], [86, 66, 2.6, 0.40, 4.1], [92, 42, 1.8, 0.60, 5.0],
    ];
    // 填充宽度与手柄圆心共用一段位移，保证两者始终对齐。
    function usageSliderOffset(ratio) {
      var value = Math.max(0, Math.min(1, ratio));
      return 'calc(' + (USAGE_SLIDER_KNOB / 2) + 'px + (100% - ' + USAGE_SLIDER_KNOB + 'px) * ' +
        (Math.round(value * 10000) / 10000) + ')';
    }
    // 填充层与手柄共用同一段位移：填充右端停在手柄圆心，24px 手柄把圆角头
    // 整块盖住。以前填充停在手柄左缘，圆角头与圆形手柄在顶端/底端各留一道
    // 月牙形的轨道底色，拉满时看起来「没填满、有空隙」。
    function usageSliderFillWidth(ratio) {
      var value = Math.max(0, Math.min(1, ratio));
      // 最低档必须真的是 0，否则白手柄盖不住左端会漏出一截颜色。
      if (value <= 0) return '0px';
      // 满档直接铺满整条轨道（含手柄身位），右端不留任何缝。
      if (value >= 1) return '100%';
      return usageSliderOffset(value);
    }
    // 星尘层：越接近最高档星越多、越亮、越快；低档保持干净。
    // 单档位锁定只是不可调，不是「没有能量」：星尘照常按满档播放。
    function syncUsageSliderStars(host, level) {
      var stars = host.querySelector('.wbs-session-usage-slider-stars');
      if (!stars) return;
      // 低负载：星尘层由 CSS 整层停绘。
      if (wbsLiteModeActive()) return;
      // 思考强度星尘不按档位 level 画，改由液面沸腾的 boil 驱动，
      // 与气泡共用 rate/reach 曲线，在 usageSyncThinkStars 里逐帧更新。
      if (host.hasAttribute && host.hasAttribute('data-usage-think-slider')) {
        usageSyncThinkStars(conversationUsage.boil, conversationUsage.slosh);
        return;
      }
      var energy = Math.max(0, Math.min(1, level));
      var visible = Math.round(energy * USAGE_SLIDER_STAR_COUNT);
      var speed = Math.max(0.35, Math.min(2, 2 * energy));
      stars.style.opacity = energy > 0 ? String(Math.round((0.6 + 0.4 * energy) * 1000) / 1000) : '0';
      stars.setAttribute('data-count', String(visible));
      // 22 条星带各自错位：速度随档位，相位用黄金比例 + 哈希错开，与原型 renderSlider 对齐。
      var rows = stars.children;
      for (var si = 0; si < rows.length; si++) {
        if (si >= visible) { rows[si].style.display = 'none'; continue; }
        rows[si].style.display = '';
        var starDur = (1.5 * 2 / speed) * (0.92 + 0.16 * usageStarHash(si, 29));
        var starPhase = USAGE_SLIDER_STARS[si].phase;
        rows[si].style.animationDuration = starDur.toFixed(3) + 's';
        rows[si].style.animationDelay = (-((starPhase + usageStarHash(si, 53) * 0.03) % 1) * starDur).toFixed(3) + 's';
      }
    }
    // 档位刻度：只保留还没滑到的圆点，已经滑过的档位不再显示圆点。
    function syncUsageSliderTicks(host, count, index, locked) {
      var ticks = host.querySelector('.wbs-session-usage-slider-ticks');
      if (!ticks) return;
      if (locked || count <= 1) {
        ticks.hidden = true;
        ticks.textContent = '';
        ticks.removeAttribute('data-count');
        return;
      }
      ticks.hidden = false;
      if (usageNumber(ticks.getAttribute('data-count')) !== count) {
        ticks.setAttribute('data-count', String(count));
        ticks.textContent = '';
        for (var i = 0; i < count; i++) {
          var tick = el('i', 'wbs-session-usage-slider-tick');
          tick.style.left = usageSliderOffset(i / (count - 1));
          ticks.appendChild(tick);
        }
      }
      var nodes = ticks.children;
      for (var j = 0; j < nodes.length; j++) {
        nodes[j].className = 'wbs-session-usage-slider-tick' + (j <= index ? ' is-done' : '');
      }
    }
    // 原生 range 只负责交互与键盘；可见的胶囊轨道、能量层、星尘与手柄画在同层。
    function syncUsageSliderRail(host, input, count, index, locked, offFirst) {
      if (!host || !input) return;
      // 「—」占位（连档位都没有）和「只有一个档位」是两回事：前者保持空轨，
      // 后者只是不可调，仍按满档播放星尘、粒子与渐变漂移，置灰只表达不可交互。
      var placeholder = host.getAttribute('data-has-options') === '0';
      // 首尾各占一端：单选或锁定时直接顶到最右，避免停在半格上。
      var ratio = locked || count <= 1 ? 1 : index / (count - 1);
      ratio = Math.max(0, Math.min(1, ratio));
      // 上下文滑条拖动期间位置由指针的连续比例决定：档位吸附只影响读数与落档，
      // 不能让轮询重绘把手柄从指针底下拉回档位。
      var dragAttr = host.getAttribute('data-drag-ratio');
      var dragRatio = dragAttr === null ? NaN : Number(dragAttr);
      if (isFinite(dragRatio)) ratio = Math.max(0, Math.min(1, dragRatio));
      // 档位、锁定与比例都没变时直接早退：轮询每秒都会重渲染，
      // 但不该每秒把填充/能量/星尘/手柄的宽度与位移再写一遍（每次都会让样式树失效）。
      var railKey = count + '|' + index + '|' + (locked ? 1 : 0) + '|' + (offFirst ? 1 : 0) +
        '|' + Math.round(ratio * 10000) + '|' + (placeholder ? 1 : 0);
      if (host.getAttribute('data-rail-key') === railKey) return;
      host.setAttribute('data-rail-key', railKey);
      // 低负载期间跳过了装饰层创建：关闭低负载后的第一次布局在这里补建。
      ensureUsageSliderDecor(host);
      var offset = usageSliderOffset(ratio);
      var fillWidth = usageSliderFillWidth(ratio);
      host.classList.toggle('is-disabled', !!locked);
      var fill = host.querySelector('.wbs-session-usage-slider-fill');
      if (fill) fill.style.width = fillWidth;
      var energyLayer = host.querySelector('.wbs-session-usage-slider-energy');
      if (energyLayer) energyLayer.style.width = fillWidth;
      var stars = host.querySelector('.wbs-session-usage-slider-stars');
      if (stars) stars.style.width = fillWidth;
      // 粒子层跟着填充宽度走，否则满档时会有一颗粒子漂在未填充的轨道上。
      var sparks = host.querySelector('.wbs-session-usage-slider-sparks');
      if (sparks) sparks.style.width = fillWidth;
      var knob = host.querySelector('.wbs-session-usage-slider-knob');
      if (knob) knob.style.left = offset;
      // 最低档就是「什么都没开」：轨道上不能残留任何填充色与辉光。
      host.classList.toggle('is-empty', ratio <= 0);
      // 有「无」档时能量从第二档起算，和 agy-capsule 的 energyStopsFor 口径一致。
      var start = offFirst && count > 1 ? 1 / (count - 1) : 0;
      var level = start >= 1 ? 0 : (ratio - start) / (1 - start);
      // 单档位锁定只是不可调，不是没有能量：只有「—」占位才归零动效。
      level = placeholder ? 0 : Math.max(0, Math.min(1, level));
      host.style.setProperty('--wbs-slider-energy', String(Math.round(level * 1000) / 1000));
      host.classList.toggle('is-charged', level > 0);
      // 满档（含单档位锁定）拿星尘加速、粒子与辉光；用 ratio 判定，
      // 不受配置模式下 input.disabled 的临时锁定干扰。
      host.classList.toggle('is-max', !placeholder && ratio >= 1);
      syncUsageSliderStars(host, level);
      syncUsageSliderTicks(host, count, index, locked);
    }
    // 方向键与 Home/End 由原生 range 自己改值，抬起时补一次提交，避免只有 input 没有 change。
    function usageSliderKeySteps(key) {
      return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown' ||
        key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown';
    }

    // 会话累计积分跟客户端一样实时：进行中的那一轮只要宿主写了 usage.credit 就先加上，
    // 这一轮结束时它变成终态记录、实时值同时退出，数字既不跳变也不会重复累加。
    function usageLiveCredit(state) {
      var add = usageLiveSessionAdd(state);
      return add && add.creditKnown ? usageNumber(add.credit) : 0;
    }
    // Token 与耗时同理：实时增量由聚合层算好（liveSession），已经作为终态记录计过的
    // 请求不再加。会话指标因此和本轮指标同步变化，而不是等这一轮落定才刷新。
    function usageLiveSessionAdd(state) {
      var add = state && state.liveSession;
      return add && state.live ? add : null;
    }
    function usageLiveTokens(state) {
      var add = usageLiveSessionAdd(state);
      return add ? usageNumber(add.tokens) : 0;
    }
    function usageLiveDurationMs(state) {
      var add = usageLiveSessionAdd(state);
      return add ? usageNumber(add.durationMs) : 0;
    }
    function usageLiveCalls(state) {
      var add = usageLiveSessionAdd(state);
      return add ? usageNumber(add.calls) : 0;
    }
    // officialSnapshot 允许传入「同一拍」的官方读数快照：小窗重绘时复用它，
    // 免得每次重绘都重新沿 fiber 找一遍 provider。不传则现读一次。
    function buildUsageMetrics(state, officialSnapshot) {
      var last = state && state.lastRecord || null;
      var official = arguments.length > 1 ? officialSnapshot : usageOfficialContext();
      var used = last ? (usageNumber(last.lastTokens) || usageNumber(last.promptTokens)) : 0;
      var limit = last ? usageLengthValue(last.maxAllowedSize) : 0;
      if (official && official.limit > 0) {
        // provider 刚挂载时 used 可能还是 0，此时保留 usage 里的已用量，
        // 不能把已知的上下文读数覆盖成 0/“—”。
        var officialUsed = usageNumber(official.used);
        if (officialUsed > 0 || !used) used = officialUsed;
        limit = official.limit;
      } else if (!limit) limit = resolveContextLimit();
      // 宿主只在回合结束回写上下文占用；生成中按「本轮开始时的基线」算增量，
      // 读数、液面与气泡随流式输出实时前进，不等回合收尾。
      // outputTokens 是本次生成会话的累计值，不是单轮产出，直接相加会把整段历史重复计入。
      // 子智能体的产出不进父会话的上下文：父会话只收到它的一份汇报，把整段产出加进来，
      // 总量就会明显大于明细五项之和，读数与明细互相矛盾。
      var liveDelta = 0;
      if (state && state.live) {
        var liveNow = state.liveSession || null;
        var liveRaw = liveNow ? Math.max(0, usageNumber(liveNow.outputTokens) || 0) : 0;
        var liveLastRaw = usageNumber(conversationUsage.liveRawLast);
        if (!conversationUsage.liveTurnActive || liveRaw < liveLastRaw) {
          // 新一轮开始或计数归零：当前值就是基线。
          conversationUsage.liveTurnActive = true;
          conversationUsage.liveTurnBase = liveRaw;
          conversationUsage.livePeak = 0;
          conversationUsage.livePeakAt = 0;
        }
        conversationUsage.liveRawLast = liveRaw;
        liveDelta = Math.max(0, liveRaw - usageNumber(conversationUsage.liveTurnBase));
      } else {
        conversationUsage.liveTurnActive = false;
        conversationUsage.liveRawLast = 0;
        conversationUsage.liveTurnBase = 0;
      }
      if (liveDelta > 0) {
        used += liveDelta;
        // 记下本轮实时峰值：回合刚结束、宿主还没回写完整用量时用它兜住，避免读数回落再弹回。
        conversationUsage.livePeak = Math.max(usageNumber(conversationUsage.livePeak) || 0, used);
        conversationUsage.livePeakAt = Date.now();
      } else {
        var livePeak = usageNumber(conversationUsage.livePeak);
        if (livePeak > used && Date.now() - usageNumber(conversationUsage.livePeakAt) < 10000 && livePeak - used < Math.max(2000, livePeak * 0.25)) {
          used = livePeak;
        } else if (livePeak && livePeak <= used) {
          conversationUsage.livePeak = used;
        }
      }
      var contextPct = limit > 0 && used > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null;
      var speeds = [];
      var lastTps = null;
      var lastSpeedAt = 0;
      var recentDurationMs = null;
      Object.keys(conversationUsage.timing).forEach(function (key) {
        var item = conversationUsage.timing[key];
        var stats = usageTimingStats(item);
        if (!stats) return;
        var end = item.done || item.fieldDone;
        speeds.push(stats.tps);
        if (end >= lastSpeedAt) {
          lastSpeedAt = end;
          lastTps = stats.tps;
          recentDurationMs = Math.round(stats.seconds * 1000);
        }
      });
      // 进行中的这一轮也算一条实时样本：会话平均速度与本轮速度同一口径，
      // 生成过程中就跟着涨，不必等这一轮落定。阈值与 usageTimingStats 一致。
      var liveAdd = state && state.liveSession || null;
      // 速度按「实际输出耗时」算：输入等待与工具间隙不进分母，除出来的 tok/s 才准。
      var liveGenMs = liveAdd ? usageNumber(liveAdd.generationMs) : 0;
      // 进行中的子智能体输出并进实时样本：并行任务的总吞吐会高于单条流，
      // 上限跟着放宽，但只放宽到仍然可解释的量级。请求级真实解码时长没有
      // 「首输出被重置」的问题，上限与 completed 轮次一致放宽到 2000。
      var liveSubagentOutput = state && state.subagent ? Math.max(0, usageNumber(state.subagent.liveOutput) || 0) : 0;
      var liveOutputTokens = liveAdd ? liveAdd.outputTokens + liveSubagentOutput : 0;
      var liveSpeedCap = liveSubagentOutput > 0 || (state && state.live && state.live.requestUsage) ? 2000 : 400;
      var liveSpeedStat = null;
      if (liveAdd && liveOutputTokens >= 15 && liveGenMs >= 250) {
        var liveSeconds = liveGenMs / 1000;
        var liveTpsValue = liveOutputTokens / liveSeconds;
        if (liveTpsValue >= 1 && liveTpsValue <= liveSpeedCap) {
          liveSpeedStat = { output: liveOutputTokens, seconds: liveSeconds, tps: liveTpsValue };
        }
      }
      // 会话平均速度按轮次加权：与「本轮速度」同一个分子分母口径。
      // 不再从内存计时表里拼累计值——那张表按 240 秒上限丢弃长轮次，
      // 只剩零星短样本时就会除出一个几百 tok/s 的假读数，轮次结束后还会变回「—」。
      var baseCount = speeds.length;
      var baseTpsSum = speeds.reduce(function (sum, value) { return sum + value; }, 0);
      if (liveSpeedStat) {
        // 分子分母一起加：多算一轮实时样本，平均速度不会因此虚高。
        baseCount += 1;
        baseTpsSum += liveSpeedStat.tps;
      }
      var averageTps = baseCount > 0 ? baseTpsSum / baseCount : null;
      var weightedTps = usageTurnWeightedSpeed(state && state.turns, liveSpeedStat);
      var tpsStdDev = null;
      if (speeds.length > 1 && averageTps !== null) {
        var variance = speeds.reduce(function (sum, value) { return sum + (value - averageTps) * (value - averageTps); }, 0) / speeds.length;
        tpsStdDev = Math.sqrt(variance);
      }
      var live = state && state.live || null;
      if (live) {
        live = {
          active: true,
          phase: live.phase === 'streaming' ? 'streaming' : 'waiting',
          startedAt: usageNumber(live.startedAt),
          outputTokens: usageNumber(live.outputTokens) + liveSubagentOutput,
          modelName: live.modelName || '',
          elapsedMs: live.startedAt ? Math.max(0, Date.now() - live.startedAt) : 0,
          tps: null,
        };
        if (live.outputTokens >= 15 && liveGenMs > 1000) {
          var liveTps = live.outputTokens / (liveGenMs / 1000);
          if (liveTps >= 1 && liveTps <= liveSpeedCap) live.tps = liveTps;
        }
      }
      return {
        usedTokens: used,
        limitTokens: limit,
        contextPct: contextPct,
        contextLevel: usagePercentLevel(contextPct),
        lastTps: lastTps,
        averageTps: averageTps,
        weightedTps: weightedTps,
        tpsStdDev: tpsStdDev,
        speedLevel: usageSpeedLevel(lastTps, lastSpeedAt),
        speedAt: lastSpeedAt,
        recentDurationMs: recentDurationMs,
        thinkingTokens: state ? usageNumber(state.thinkingTokens) : 0,
        // 上下文明细直接取官方的五类分桶，和宿主面板逐项一致；
        // 官方够不着时退回最近一次请求的输入/缓存构成。
        breakdownParts: official ? [
          { key: 'systemPrompt', label: '系统提示词', value: official.categories.systemPrompt },
          { key: 'tools', label: '工具及子智能体', value: official.categories.tools },
          { key: 'conversation', label: '对话消息', value: official.categories.conversation },
          { key: 'mcp', label: '连接器及MCP', value: official.categories.mcp },
          { key: 'skills', label: '技能', value: official.categories.skills },
        ] : (last ? [
          { key: 'input', label: '输入', value: usageNumber(last.inputTokens) },
          { key: 'cacheRead', label: '缓存读取', value: usageNumber(last.cacheRead) },
          { key: 'cacheWrite', label: '缓存写入', value: usageNumber(last.cacheWrite) },
          { key: 'thinking', label: '思考', value: usageNumber(last.thinking) },
        ] : []),
        official: official,
        toolSummary: state && state.toolSummary ? state.toolSummary : null,
        cumulativeCalls: state ? usageNumber(state.calls) + usageLiveCalls(state) : 0,
        // 会话合计 = 已完成记录 + 进行中这一轮的实时值：卡片与浮层的会话指标
        // 和本轮指标一起走，落定后实时值退出、终态记录补进来，不会重复累加。
        cumulativeTokens: state ? usageNumber(state.tokens) + usageLiveTokens(state) : 0,
        cumulativeDurationMs: state ? usageNumber(state.durationMs) + usageLiveDurationMs(state) : 0,
        cumulativeCredit: state ? usageNumber(state.credit) + usageLiveCredit(state) : 0,
        cumulativeCreditKnown: !state || state.creditKnown !== false,
        cumulativeRounds: state ? usageNumber(state.rounds) : 0,
        live: live,
        modelState: conversationUsage.modelState,
      };
    }
    // CodeBuddy CN 切上下文窗口会重启当前模型；生成中宿主会拒绝并弹
    // 「模型切换失败」。窗口滑条在生成中锁住，等本轮结束再允许切换。
    function usageHostStreaming() {
      var composer = document.querySelector('[data-cb-composer-main]');
      if (!composer) return false;
      var fiber = usageFiberOf(composer);
      var hops = 0;
      while (fiber && hops++ < 28) {
        var props = fiber.memoizedProps;
        if (props && typeof props.isStreaming === 'boolean') return props.isStreaming;
        fiber = fiber.return;
      }
      return !!document.querySelector('[data-cb-composer-main] [aria-label*="停止"]');
    }
    function usageSurface() {
      var selectedId = '';
      try { selectedId = String(WBS_COMPAT.getSelectedConversationId(document) || ''); } catch (_) {}
      var docs = document.querySelectorAll('.cr-document[data-root-id]');
      var fallback = null;
      for (var i = 0; i < docs.length; i++) {
        var conversation = docs[i];
        var content = conversation.closest('.cr-message-list__content');
        if (!content) continue;
        var id = String(conversation.getAttribute('data-root-id') || '');
        if (selectedId && id === selectedId) return { conversation: conversation, content: content, id: id };
        var rect = conversation.getBoundingClientRect();
        if (!fallback && rect.width > 0 && rect.height > 0) fallback = { conversation: conversation, content: content, id: id };
      }
      if (fallback) return fallback;
      // CodeBuddy CN 的聊天是 agents-chat 单页结构，没有 .cr-document。
      // 没有会话壳时整条 usage 链路会判定为「无会话」，模型选择与会话指标
      // 都被直接隐藏；这里用聊天根节点兜底，会话 id 优先取选中行。
      var chatRoot = document.querySelector('[data-cb-chat-root]') || document.querySelector('.agents-chat-surface');
      if (!chatRoot) return null;
      if (!selectedId) {
        var selectedRow = document.querySelector('.agents-conversation-row.is-selected[data-conversation-id]');
        if (!selectedRow) selectedRow = document.querySelector('[data-conversation-id].is-selected');
        if (selectedRow) selectedId = String(selectedRow.getAttribute('data-conversation-id') || '');
      }
      if (!selectedId) {
        // 会话行还没渲染时，从聊天根的 React props 读 sessionId。
        var fiber = usageFiberOf(chatRoot);
        var hops = 0;
        while (fiber && hops++ < 60) {
          var props = fiber.memoizedProps;
          var sid = props && (props.sessionId || props.conversationId);
          if (sid) { selectedId = String(sid); break; }
          fiber = fiber.return;
        }
      }
      return { conversation: chatRoot, content: chatRoot, id: selectedId };
    }
    // CodeBuddy CN 的聊天 controller 只有发送/取消方法，没有 messageStore，
    // 官方用量数据却完整挂在消息列表组件的 props.messages 上。
    // 从消息节点沿 fiber 向上找，拿到的就是当前会话的官方消息数组。
    function usageFiberMessages() {
      var seeds = ['.cb-assistant-message', '.group-messages', '[data-cb-chat-root]'];
      for (var s = 0; s < seeds.length; s++) {
        var nodes = document.querySelectorAll(seeds[s]);
        for (var n = 0; n < nodes.length && n < 4; n++) {
          var fiber = usageFiberOf(nodes[n]);
          var hops = 0;
          while (fiber && hops++ < 80) {
            var props = fiber.memoizedProps;
            if (props && Array.isArray(props.messages) && props.messages.length) return props.messages;
            fiber = fiber.return;
          }
        }
      }
      return null;
    }
    function usageController(id) {
      if (!WBS_COMPAT || typeof WBS_COMPAT.findConversationControllers !== 'function') return null;
      var key = String(id || '');
      // 缓存命中：同会话且 controller 仍有效时跳过全文档 React 扫描（每 12 tick 强制重扫兜底）
      conversationUsage.ctrlScanTick++;
      var cached = conversationUsage.ctrlCache;
      if (cached && conversationUsage.ctrlCacheId === key && cached.messageStore && conversationUsage.ctrlScanTick % 12 !== 0) {
        return cached;
      }
      var controllers = [];
      try { controllers = WBS_COMPAT.findConversationControllers(document) || []; } catch (_) {}
      for (var i = 0; i < controllers.length; i++) {
        if (!id || String(controllers[i].conversationId || '') === String(id)) {
          conversationUsage.ctrlCache = controllers[i];
          conversationUsage.ctrlCacheId = String(controllers[i].conversationId || '');
          return controllers[i];
        }
      }
      conversationUsage.ctrlCache = null;
      conversationUsage.ctrlCacheId = null;
      return null;
    }
    function writeConversationClipboard(text) {
      var clipboard = window.navigator && window.navigator.clipboard;
      if (clipboard && typeof clipboard.writeText === 'function') return clipboard.writeText(text);
      return new Promise(function (resolve, reject) {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.left = '-9999px';
        area.style.top = '0';
        document.body.appendChild(area);
        area.select();
        var copied = false;
        try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
        area.remove();
        if (copied) resolve();
        else reject(new Error('剪贴板不可用'));
      });
    }
    function copyConversation(button) {
      var state = null;
      try {
        if (conversationUsage.controller && conversationUsage.controller.messageStore) {
          state = conversationUsage.controller.messageStore.getState();
        }
      } catch (_) {}
      if (!state) state = conversationUsage.state;
      var messages = state && Array.isArray(state.messages) && state.messages.length ? state.messages : conversationUsage.messages;
      var text = conversationMessagesToMarkdown(messages);
      if (!text) {
        toast('当前会话暂无可复制内容', true);
        return;
      }
      button.disabled = true;
      writeConversationClipboard(text).then(function () {
        button.classList.add('is-copied');
        toast('会话已复制到剪贴板', false, null, 'success');
        setBuildTimeout(function () {
          button.disabled = false;
          button.classList.remove('is-copied');
        }, 1400);
      }).catch(function (error) {
        button.disabled = false;
        toast('复制失败: ' + (error && error.message ? error.message : '剪贴板不可用'), true);
      });
    }
    function usageDetailRows(state) {
      // 会话明细里的模型列表和消息卡用同一套口径：按真实对话次数排序，
      // 但列上显示的是倍率而不是次数（原来的 `×3` 是调用次数，看起来像倍率，
      // 和官方模型面板的「×0.11」完全不是一回事）。
      var models = (state && state.models || []).slice().sort(function (a, b) {
        return (usageNumber(b.calls) - usageNumber(a.calls)) || (usageNumber(b.tokens) - usageNumber(a.tokens));
      });
      if (!models.length) return [el('div', 'wbs-session-usage-empty', wbsTranslateString('暂无已完成用量', WBS_LANGUAGE))];
      var rows = [];
      for (var i = 0; i < models.length; i++) {
        var model = models[i];
        var info = usageModelRowInfo(model);
        var row = el('div', 'wbs-session-usage-detail-row');
        var glyph = el('span', 'wbs-session-usage-model-glyph');
        glyph.innerHTML = info.icon;
        row.appendChild(glyph);
        var name = el('span', 'wbs-session-usage-model', info.modelName);
        row.appendChild(name);
        var rate = el('span', 'wbs-session-usage-rate', usageModelRateText(info.meta, { rate: info.rate }) || '—');
        if (info.discount && info.discount.active) rate.classList.add('is-discount');
        row.appendChild(rate);
        row.appendChild(el('span', 'wbs-session-usage-tokens', formatUsageTokens(model.tokens)));
        row.appendChild(el('span', 'wbs-session-usage-credit', formatUsageCredit(model.credit, model.creditKnown)));
        rows.push(row);
      }
      return rows;
    }
    // 新建任务还没有任何对话与用量：上下文模块只留标题与液罐，
    // 大数字读数与下方统计默认收起；开始任务（live）或已有历史用量后再显示。
    function usageTaskStarted(state, metrics) {
      if (state) {
        if (state.live || state.liveSession || state.liveTurn) return true;
        if (Array.isArray(state.records) && state.records.length) return true;
        if (Array.isArray(state.turns) && state.turns.length) return true;
        if (Array.isArray(state.models) && state.models.length) return true;
        if (usageNumber(state.calls) > 0 || usageNumber(state.tokens) > 0) return true;
      }
      return !!(metrics && usageNumber(metrics.usedTokens) > 0);
    }
    // 浮层顶部：上下文大数字 + 已用 / 上限，类目配色只用在分段条与图例上。
    function renderUsageContextHero(state, metrics) {
      var popover = conversationUsage.popover;
      if (!popover) return;
      metrics = metrics || buildUsageMetrics(state);
      conversationUsage.metrics = metrics;
      var hero = popover.querySelector('[data-usage-section="context"]');
      if (!hero) return;
      // 只在用户关掉这项时隐藏：新建对话还没有任何用量时也显示 0 / 窗口长度，
      // 不能等到第一句话发出去才凭空冒出来。
      var heroVisible = wbsUsagePlacement('context') !== 'off';
      hero.hidden = !heroVisible;
      hero.className = 'wbs-session-usage-hero ' + metrics.contextLevel + (metrics.contextPct === null ? ' is-unknown' : '') + (metrics.contextPct !== null && metrics.contextPct >= 100 ? ' is-full' : '');
      // 新任务还没有开始：读数与下方统计先不显示，发出第一条消息或有用量后再显示。
      hero.classList.toggle('is-task-idle', !usageTaskStarted(state, metrics));
      var pct = hero.querySelector('.wbs-session-usage-hero-pct');
      if (pct) {
        pct.textContent = metrics.contextPct === null
          ? formatUsageTokens(metrics.usedTokens)
          : formatUsagePercent(metrics.contextPct);
      }
      // 大数字与会话指标同一套滚字：只滚变了的数字位，方向恒向上；未知时落一个破折号。
      // 「已用 xxx / yyy」那一行已经删掉：窗口容量在滑条读数里有，这里只留百分比与液面。
      usageRollContextText(hero.querySelector('.wbs-session-usage-hero-pct-roll'),
        metrics.contextPct === null ? '—' : Math.round(metrics.contextPct) + '%');
    }
    function usageSection(popover, key) {
      return popover && popover.querySelector('[data-usage-section="' + key + '"]');
    }
    function setUsageSectionHidden(popover, key, hidden) {
      var section = usageSection(popover, key);
      if (section) section.hidden = !!hidden;
    }
    // 把总占比按各项数值等比拆分，保证五项相加正好等于总占比，不会出现 123%。
    // 口径与官方 UsageByCategoryPopover 的 distributeSegPercents 一致。
    function usageDistributePercents(values, percentage) {
      var total = 0;
      var i;
      for (i = 0; i < values.length; i++) total += Math.max(0, Number(values[i]) || 0);
      var out = [];
      for (i = 0; i < values.length; i++) out.push(0);
      if (!(total > 0) || !(percentage > 0)) return out;
      var tenths = Math.round(Math.max(0, Math.min(100, percentage)) * 10);
      var raw = [];
      var floors = [];
      var used = 0;
      for (i = 0; i < values.length; i++) {
        var share = Math.max(0, Number(values[i]) || 0) / total * tenths;
        raw.push(share);
        floors.push(Math.floor(share));
        used += Math.floor(share);
      }
      var remain = tenths - used;
      var ranked = [];
      for (i = 0; i < raw.length; i++) ranked.push({ index: i, frac: raw[i] - floors[i] });
      ranked.sort(function (a, b) { return b.frac - a.frac; });
      for (i = 0; i < remain && ranked.length; i++) floors[ranked[i % ranked.length].index]++;
      for (i = 0; i < floors.length; i++) out[i] = floors[i] / 10;
      return out;
    }
    // 展开项里的“设置”跳转：宿主设置挂在左下角用户菜单里。
    // 菜单的展开状态在 React fiber 上，直接调 onOpenChange(true) 最稳；
    // 菜单项再用原生 click 触发，设置窗口会作为独立窗口打开。
    function openWbsHostSettings(kind) {
      var labels = {
        mcp: ['MCP', '连接器', '智能体'],
        skills: ['技能', '智能体'],
        systemPrompt: ['规则', '个性化', '记忆与进化'],
        tools: ['智能体', '工具'],
      };
      var targets = labels[kind] || [];
      var stale = ['.wbs-root', '.wbs-session-usage-popover', '.wbs-usage-slider-config', '.wbs-usage-model-menu', '.wbs-usage-launcher'];
      var ignored = function (node) {
        for (var i = 0; i < stale.length; i++) {
          if (node.closest && node.closest(stale[i])) return true;
        }
        return false;
      };
      var fire = function (node) {
        if (!node) return false;
        var rect = node.getBoundingClientRect();
        var opts = {
          bubbles: true, cancelable: true, view: window, button: 0, buttons: 1,
          clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
        };
        var types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'];
        for (var i = 0; i < types.length; i++) {
          var event;
          try { event = new PointerEvent(types[i], opts); } catch (_) { event = new MouseEvent(types[i], opts); }
          try { node.dispatchEvent(event); } catch (_) {}
        }
        return true;
      };
      var fiberOf = function (node) {
        if (!node) return null;
        var names = Object.keys(node);
        for (var i = 0; i < names.length; i++) {
          if (names[i].indexOf('__reactFiber$') === 0) return node[names[i]];
        }
        return null;
      };
      var textOf = function (node) {
        return String(node && node.textContent || '').replace(/\s+/g, ' ').trim();
      };
      var exactByText = function (words) {
        var nodes = document.querySelectorAll('button,[role="button"],[role="tab"],[role="menuitem"],a,div,span');
        for (var i = 0; i < nodes.length; i++) {
          var node = nodes[i];
          if (ignored(node)) continue;
          var rect = node.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          if (node.tagName !== 'BUTTON' && node.tagName !== 'A' &&
            !/nav|item|menu|tab|link|entry|cell/i.test(String(node.className || ''))) continue;
          var text = textOf(node);
          for (var w = 0; w < words.length; w++) {
            if (text === words[w] || text.indexOf(words[w] + '设置') === 0) {
              if (fire(node)) return true;
            }
          }
        }
        return false;
      };
      var settingsOpen = function () {
        if (document.querySelector('.settings-window-close, .settings, [class*="settings-page"], [class*="settings-container"], [data-testid*="settings"]')) return true;
        var inputs = document.querySelectorAll('input[placeholder]');
        for (var i = 0; i < inputs.length; i++) {
          if (/搜索设置/.test(String(inputs[i].getAttribute('placeholder') || ''))) return true;
        }
        return false;
      };
      var openUserMenu = function () {
        var trigger = document.querySelector('.user-menu-trigger');
        if (!trigger) return false;
        var fiber = fiberOf(trigger);
        var hops = 0;
        while (fiber && hops++ < 40) {
          var props = fiber.memoizedProps;
          if (props && typeof props.onOpenChange === 'function') {
            props.onOpenChange(true);
            return true;
          }
          fiber = fiber.return;
        }
        fire(trigger);
        return true;
      };
      var clickSettingsItem = function () {
        var items = document.querySelectorAll('.user-menu-item');
        for (var i = 0; i < items.length; i++) {
          if (textOf(items[i]).indexOf('设置') === 0) {
            if (typeof items[i].click === 'function') items[i].click();
            else fire(items[i]);
            return true;
          }
        }
        return false;
      };
      var switchTab = function () {
        if (!targets.length) return;
        exactByText(targets);
      };
      if (settingsOpen()) {
        switchTab();
        return;
      }
      if (clickSettingsItem()) return;
      if (!openUserMenu()) return;
      setTimeout(function () {
        if (!clickSettingsItem()) setTimeout(clickSettingsItem, 260);
      }, 420);
    }
    // 上下文明细与占用网格共用一份拆分：分类按占比从高到低，五项之和正好等于总占比。
    function usageBreakdownModel(metrics) {
      var parts = (metrics.breakdownParts || []).filter(function (part) { return part.value > 0; })
        .slice()
        .sort(function (a, b) { return b.value - a.value; });
      var total = parts.reduce(function (sum, part) { return sum + part.value; }, 0);
      var pct = metrics.contextPct === null ? (total > 0 ? 100 : 0) : metrics.contextPct;
      var percents = usageDistributePercents(parts.map(function (part) { return part.value; }), pct);
      return { parts: parts, total: total, pct: pct, percents: percents };
    }
