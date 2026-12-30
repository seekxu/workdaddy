    // ===== chat widget 预览 iframe 背景透明（用户要求）=====
    // 场景：AI 生成的 widget（_widgetRendererWrapper/_widgetContainer 内的 iframe）在深色主题下
    // 自带黑底，与毛玻璃主题不协调；且元素拾取器无法进入 iframe 内部定位样式来源。
    // 两层兜底：
    //  1) iframe 元素级背景透明 —— 由 theme-patches.js 的 CSS 补丁处理（html[data-theme="dark"]）；
    //  2) 本 JS 对同源 iframe（srcdoc/blob，contentDocument 可访问）注入 html,body 透明样式，
    //     覆盖 iframe 内部文档自带的黑底（跨域 iframe 无法注入内部，仅靠元素级 CSS）。
    var WIDGET_IFRAME_STYLE_ID = 'wbs-iframe-transparent';
    function fixWidgetIframeBg() {
      if (!alive) return;
      try {
        var h = document.documentElement;
        var dark = h && (h.getAttribute('data-theme') === 'dark' || h.classList.contains('cb-dark'));
        if (!dark) return; // 仅深色主题需要处理（浅色下 widget 保持自身渲染）
        var frames = document.querySelectorAll('[class*="_widgetRendererWrapper_"] iframe,[class*="_widgetContainer_"] iframe');
        for (var i = 0; i < frames.length; i++) {
          try {
            var doc = frames[i].contentDocument;
            if (!doc || !doc.documentElement) continue;
            if (doc.getElementById(WIDGET_IFRAME_STYLE_ID)) continue;
            var st = doc.createElement('style');
            st.id = WIDGET_IFRAME_STYLE_ID;
            st.textContent = 'html,body{background:transparent !important;background-color:transparent !important;}';
            (doc.head || doc.documentElement).appendChild(st);
          } catch (_) {}
        }
      } catch (_) {}
    }
    setBuildInterval(fixWidgetIframeBg, 1500);
    setBuildTimeout(fixWidgetIframeBg, 800);

    var fab = root.querySelector('.wbs-fab');
    var automationStop = root.querySelector('.wbs-automation-stop');
    var automationStopState = { runId: '', stopping: false };
    function syncAutomationStopPosition() {
      if (!automationStop || !fab || automationStop.hidden) return;
      var rect = fab.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var height = automationStop.offsetHeight || 32;
      var centerY = rect.top + rect.height / 2;
      automationStop.style.right = Math.max(8, window.innerWidth - rect.left + 8) + 'px';
      automationStop.style.bottom = Math.max(8, window.innerHeight - centerY - height / 2) + 'px';
    }
    function renderAutomationStop(run) {
      if (!automationStop) return;
      var visible = !!run && !state.open;
      automationStop.hidden = !visible;
      if (!visible) {
        automationStopState.runId = '';
        automationStopState.stopping = false;
        automationStop.classList.remove('is-stopping');
        automationStop.disabled = false;
        automationStop.innerHTML = AUTO_TAB_SVG + '<span class="wbs-automation-stop-label">停止运行</span>';
        return;
      }
      automationStopState.runId = String(run.id || '');
      var stopping = automationStopState.stopping || !!run.stopRequested;
      automationStop.classList.toggle('is-stopping', stopping);
      automationStop.disabled = stopping;
      automationStop.title = stopping ? '正在停止' : '停止运行';
      automationStop.setAttribute('aria-label', stopping ? '正在停止' : '停止运行');
      automationStop.innerHTML = AUTO_TAB_SVG + '<span class="wbs-automation-stop-label">' + (stopping ? '正在停止' : '停止运行') + '</span>';
      syncAutomationStopPosition();
    }
    function refreshAutomationStop() {
      if (!automationStop || state.open) return Promise.resolve();
      return api('/api/automations').then(function (result) {
        var run = findLatestManualAutomationRun(result && result.tasks, result && result.runs);
        renderAutomationStop(run);
      }).catch(function () {});
    }
    if (automationStop) {
      automationStop.addEventListener('click', function (event) {
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        var runId = automationStopState.runId;
        if (!runId || automationStopState.stopping) return;
        automationStopState.stopping = true;
        automationStop.classList.add('is-stopping');
        automationStop.disabled = true;
        automationStop.title = '正在停止';
        automationStop.setAttribute('aria-label', '正在停止');
        automationStop.innerHTML = AUTO_TAB_SVG + '<span class="wbs-automation-stop-label">正在停止</span>';
        api('/api/automations/stop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId: runId }),
        }).then(function (result) {
          toast(result && result.run && result.run.status === 'running' ? '正在安全停止' : '任务已停止', false, root);
          return refreshAutomationStop();
        }).catch(function (error) {
          automationStopState.stopping = false;
          toast(error.message || '停止失败', true, root);
          renderAutomationStop({ id: runId, status: 'running' });
        }).finally(function () {
          setBuildTimeout(function () { automationStopState.stopping = false; refreshAutomationStop(); }, 900);
        });
      });
      setBuildInterval(refreshAutomationStop, 2500);
      setBuildInterval(syncAutomationStopPosition, 250);
      setBuildTimeout(refreshAutomationStop, 700);
    }
    var fabAppearance = createFabAppearance({
      fab: fab, root: root, storage: localStorage, key: 'wbs-fab-style-' + PROFILE_ID,
      defaultStyle: 'black',
      // 毛玻璃外观的开关是 glassRobot（与图标卡的 programIcon 早已拆开），不再借用 nativeComposer。
      allowedStyles: CAPS.glassRobot === false ? ['white', 'black'] : undefined,
    });
    var panel = root.querySelector('.wbs-panel');
    // 面板高度：贴底停靠，往上拖就是变高。高度按产品落盘，重开面板 / 重载页面都沿用，
    // 落盘值只存像素数，视口变小时按统一上限收回（与 CSS 的 max-height 同口径）。
    var PANEL_HEIGHT_KEY = 'wbs-panel-height-v1';
    var PANEL_HEIGHT_MIN = 360;
    var PANEL_HEIGHT_DEFAULT = 650;
    function panelHeightLimit() {
      return Math.max(PANEL_HEIGHT_MIN, Math.round(window.innerHeight - 110));
    }
    function clampPanelHeight(value) {
      var height = Math.round(Number(value) || 0);
      return Math.min(Math.max(height, PANEL_HEIGHT_MIN), panelHeightLimit());
    }
    function readPanelHeight() {
      try {
        var raw = Number(localStorage.getItem(PANEL_HEIGHT_KEY));
        return isFinite(raw) && raw > 0 ? clampPanelHeight(raw) : 0;
      } catch (_) { return 0; }
    }
    function applyPanelHeight(height, persist) {
      var next = clampPanelHeight(height);
      panel.style.height = next + 'px';
      var handle = panel.querySelector('.wbs-panel-resize');
      if (handle) handle.setAttribute('aria-valuenow', String(next));
      if (persist) { try { localStorage.setItem(PANEL_HEIGHT_KEY, String(next)); } catch (_) {} }
      return next;
    }
    function currentPanelHeight() {
      return Math.round(panel.getBoundingClientRect().height) || PANEL_HEIGHT_DEFAULT;
    }
    function wirePanelHeightResize() {
      var handle = panel.querySelector('.wbs-panel-resize');
      if (!handle) return;
      handle.setAttribute('aria-valuemin', String(PANEL_HEIGHT_MIN));
      handle.setAttribute('aria-valuemax', String(panelHeightLimit()));
      var saved = readPanelHeight();
      if (saved) applyPanelHeight(saved, false);
      else handle.setAttribute('aria-valuenow', String(PANEL_HEIGHT_DEFAULT));
      var drag = null;
      var startHeight = 0;
      function startDrag(event) {
        if (event.button != null && event.button !== 0) return;
        drag = { y: event.clientY, id: event.pointerId };
        startHeight = currentPanelHeight();
        panel.classList.add('is-resizing');
        try { handle.setPointerCapture(event.pointerId); } catch (_) {}
        event.preventDefault();
        event.stopPropagation();
      }
      function moveDrag(event) {
        if (!drag || event.pointerId !== drag.id) return;
        // 面板贴着底边：指针往上（clientY 变小）就是变高。
        applyPanelHeight(startHeight + drag.y - event.clientY, false);
        event.preventDefault();
      }
      function endDrag(event) {
        if (!drag || (event.pointerId != null && event.pointerId !== drag.id)) return;
        drag = null;
        panel.classList.remove('is-resizing');
        try { handle.releasePointerCapture(event.pointerId); } catch (_) {}
        applyPanelHeight(currentPanelHeight(), true);
      }
      handle.addEventListener('pointerdown', startDrag);
      handle.addEventListener('pointermove', moveDrag);
      handle.addEventListener('pointerup', endDrag);
      handle.addEventListener('pointercancel', endDrag);
      // 键盘同样能调：焦点落在抓手上时上下键各走 24px。
      handle.addEventListener('keydown', function (event) {
        var step = event.key === 'ArrowUp' ? 24 : (event.key === 'ArrowDown' ? -24 : 0);
        if (!step) return;
        event.preventDefault();
        applyPanelHeight(currentPanelHeight() + step, true);
      });
      // 双击回到默认高度，省得用户自己拖回来。
      handle.addEventListener('dblclick', function (event) {
        event.preventDefault();
        applyPanelHeight(PANEL_HEIGHT_DEFAULT, true);
      });
      listen(window, 'resize', function () {
        handle.setAttribute('aria-valuemax', String(panelHeightLimit()));
        // 视口变矮时把落盘值一起收进合法区间，换回大屏才不会带着越界的高度。
        var stored = readPanelHeight();
        if (stored) applyPanelHeight(stored, true);
      });
    }
    wirePanelHeightResize();
    var body = root.querySelector('.wbs-body');
    var accountsPane = root.querySelector('[data-pane="account"]');
    var themePane = root.querySelector('[data-pane="theme"]');
    var sessionsPane = root.querySelector('[data-pane="sessions"]');
    var automationPane = root.querySelector('[data-pane="automations"]');
    var pcPane = root.querySelector('[data-pane="pc"]');
    var aboutPane = root.querySelector('[data-pane="about"]');
    var hiddenToolsUnlocked = false;
    var logoutBtn = root.querySelector('[data-act="logout"]');
    var statusPopover = null;
    var statusPopoverOwner = null;
    var closeDailyProgressPopover = null;
    var closeAccountNotePopover = null;
    var refreshDailyProgressPopover = null;
    var dailyProgressRefreshPromises = {};
    var creditTooltipSegment = null;
    var automationDiscoveryPromise = null;
    function preloadAutomationDiscovery() {
      if (automationDiscoveryPromise) return automationDiscoveryPromise;
      automationDiscoveryPromise = api('/api/automations/discovery?refresh=1').finally(function () { automationDiscoveryPromise = null; });
      return automationDiscoveryPromise;
    }

    function findCreditSegment(target) {
      var node = target;
      while (node && node !== accountsPane) {
        if (node.nodeType === 1 && node.classList && node.classList.contains('wbs-credit-segment')) return node;
        node = node.parentNode;
      }
      return null;
    }

    function ensureStatusPopover() {
      if (statusPopover) return statusPopover;
      statusPopover = document.createElement('div');
      statusPopover.id = 'wbs-status-popover';
      statusPopover.className = 'wbs-status-popover wbs-daily-popover';
      statusPopover.setAttribute('role', 'tooltip');
      statusPopover.hidden = true;
      mountPersistentOverlay(statusPopover);
      return statusPopover;
    }

    function hideStatusPopover(owner) {
      if (owner && statusPopoverOwner && owner !== statusPopoverOwner) return;
      statusPopoverOwner = null;
      if (statusPopover) statusPopover.hidden = true;
    }

    function positionStatusPopover(anchor, placement) {
      if (!statusPopover || !anchor) return;
      var rect = anchor.getBoundingClientRect();
      var tipRect = statusPopover.getBoundingClientRect();
      var gap = 8;
      var left;
      var top;
      if (placement === 'side') {
        left = rect.left - tipRect.width - gap;
        if (left < 8) left = rect.right + gap;
        top = rect.top - 8;
      } else if (placement === 'below') {
        left = rect.left + rect.width / 2 - tipRect.width / 2;
        top = rect.bottom + gap;
      } else {
        top = rect.top - tipRect.height - gap;
        if (top < 8) top = rect.bottom + gap;
        left = rect.left + rect.width / 2 - tipRect.width / 2;
      }
      left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
      top = Math.max(8, Math.min(top, window.innerHeight - tipRect.height - 8));
      statusPopover.style.left = Math.round(left) + 'px';
      statusPopover.style.top = Math.round(top) + 'px';
    }

    function showStatusPopover(anchor, html, kind, placement) {
      var popup = ensureStatusPopover();
      statusPopoverOwner = anchor;
      popup.className = 'wbs-status-popover wbs-daily-popover is-' + kind + (kind === 'credit' || kind === 'token' ? ' is-passive' : '');
      popup.innerHTML = html;
      popup.hidden = false;
      positionStatusPopover(anchor, placement);
      applyI18n(popup);
      return popup;
    }

    function creditPopoverHtml(segment) {
      var lines = String(segment.getAttribute('data-tip') || '').split('\n');
      return '<div class="wbs-daily-popover-head"><strong>' + esc(lines[0] || '积分') + '</strong></div>' +
        (lines[3] ? '<div class="wbs-credit-tip-account">' + esc(lines[3]) + '</div>' : '') +
        '<div class="wbs-credit-tip-value"><i class="credit"></i><b>' + esc(lines[1] || '') + '</b></div>' +
        '<div class="wbs-daily-manual">' + esc(lines[2] || '有效期未知') + '</div>';
    }

    function hideCreditTooltip() {
      var previous = creditTooltipSegment;
      creditTooltipSegment = null;
      // 没有自己的属主时不能碰共享浮层：关掉开关后 mouseout 仍会走到这里，
      // hideStatusPopover(null) 会无条件收起已固定的成长计划/模型限制浮层。
      if (!previous) return;
      hideStatusPopover(previous);
    }

    function showCreditTooltip(segment) {
      if (!segment || !segment.getAttribute('data-tip') || !creditDetailHoverEnabled()) return;
      // 共享浮层已有别的属主（尤其是点击固定的成长计划/模型限制浮层）时不抢占：
      // 抢占会换掉内容并改掉属主，aria-expanded 仍为 true，键盘与 Esc 关闭被挡。
      if (statusPopoverOwner && statusPopoverOwner !== segment) return;
      creditTooltipSegment = segment;
      showStatusPopover(segment, creditPopoverHtml(segment), 'credit', 'above');
    }

    // 有效期格悬浮详情：提前续期天数与上次检查结果；同样是共享浮层的被动内容，
    // 不拦截指针，也不抢占已固定的成长计划 / 模型限制浮层。
    var tokenTooltipCell = null;
    function findTokenCell(target) {
      var node = target;
      while (node && node !== accountsPane) {
        if (node.nodeType === 1 && node.classList && node.classList.contains('wbs-token-cell')) return node;
        node = node.parentNode;
      }
      return null;
    }
    function hideTokenTooltip() {
      var previous = tokenTooltipCell;
      tokenTooltipCell = null;
      if (!previous) return;
      hideStatusPopover(previous);
    }
    function hideTokenTooltipWithin(node) {
      if (!tokenTooltipCell || !node || !node.contains) return;
      if (node.contains(tokenTooltipCell)) hideTokenTooltip();
    }
    function showTokenTooltip(cell) {
      if (!cell || !tokenDetailHoverEnabled()) return;
      if (statusPopoverOwner && statusPopoverOwner !== cell) return;
      var uid = cell.getAttribute('data-token-uid') || '';
      var account = null;
      for (var i = 0; i < state.accounts.length; i++) {
        if (String(state.accounts[i].uid) === uid) { account = state.accounts[i]; break; }
      }
      if (!account) return;
      tokenTooltipCell = cell;
      showStatusPopover(cell, tokenDetailHtml(account), 'token', 'above');
    }

    if (accountsPane) {
      var accountImportMode = 'encrypted';
      // 卡片积分条：悬浮哪个分段就显示哪个分段自己的积分与有效期，不整条汇总。
      listen(accountsPane, 'mouseover', function (event) {
        var segment = findCreditSegment(event.target);
        if (!segment || segment === creditTooltipSegment) return;
        showCreditTooltip(segment);
      });
      listen(accountsPane, 'mouseout', function (event) {
        var from = findCreditSegment(event.target);
        var to = findCreditSegment(event.relatedTarget);
        if (from && from !== to) hideCreditTooltip();
      });
      listen(accountsPane, 'scroll', hideCreditTooltip, true);
      listen(window, 'resize', hideCreditTooltip);
      // 有效期格：悬浮显示自动续期设置与上次检查结果。
      listen(accountsPane, 'mouseover', function (event) {
        var cell = findTokenCell(event.target);
        if (!cell || cell === tokenTooltipCell) return;
        showTokenTooltip(cell);
      });
      listen(accountsPane, 'mouseout', function (event) {
        var from = findTokenCell(event.target);
        var to = findTokenCell(event.relatedTarget);
        if (from && from !== to) hideTokenTooltip();
      });
      listen(accountsPane, 'scroll', hideTokenTooltip, true);
      listen(window, 'resize', hideTokenTooltip);
      registerDisposer(function () {
        hideCreditTooltip();
        hideTokenTooltip();
        if (statusPopover) { statusPopover.remove(); statusPopover = null; }
      });
    }

    function accountNoteHoverEnabled() {
      try { return localStorage.getItem(WBS_ACCOUNT_NOTE_HOVER_KEY) !== '0'; } catch (_) { return true; }
    }
    function growthPlanHoverEnabled() {
      try { return localStorage.getItem(WBS_GROWTH_PLAN_HOVER_KEY) !== '0'; } catch (_) { return true; }
    }
    function creditDetailHoverEnabled() {
      try { return localStorage.getItem(WBS_CREDIT_DETAIL_HOVER_KEY) !== '0'; } catch (_) { return true; }
    }
    // 关闭「鼠标悬浮显示账号备注」后，悬浮账号名不应再露出编辑铅笔与提示底框，
    // 否则悬浮看起来仍在响应。点击（aria-expanded）与键盘聚焦仍保留该操作提示。
    function applyAccountNoteHoverState() {
      if (!root) return;
      root.classList.toggle('wbs-acct-note-hover-off', !accountNoteHoverEnabled());
    }
    function tokenDetailHoverEnabled() {
      try { return localStorage.getItem(WBS_TOKEN_DETAIL_HOVER_KEY) !== '0'; } catch (_) { return true; }
    }
    // 关闭「鼠标悬浮显示自动续期」后，有效期格恢复默认光标且不再弹出续期详情。
    function applyTokenHoverState() {
      if (!root) return;
      root.classList.toggle('wbs-acct-token-hover-off', !tokenDetailHoverEnabled());
    }
    applyAccountNoteHoverState();
    applyTokenHoverState();
    // 账号 pane 初始化：顶部 导出/导入 工具栏 + 列表容器 + 底部退出登录按钮（原 foot 的 logout 迁移到账号 tab）
    if (accountsPane) {
      accountsPane.innerHTML =
        '<div class="wbs-acct-toolbar">' +
        '<div class="wbs-acct-summary" aria-label="账号汇总">' +
        '<div class="wbs-acct-stat"><span>账号数</span><strong id="wbs-acct-count">-</strong></div>' +
        '<button class="wbs-acct-eye" type="button" title="隐藏敏感信息" aria-label="隐藏敏感信息">' + EYE_SVG + '</button>' +
        '<span class="wbs-acct-stat-divider"></span>' +
        '<div class="wbs-acct-stat"><span>总积分</span><strong id="wbs-acct-total">-</strong></div>' +
        '<button class="wbs-acct-eye" type="button" data-act="credit-summary" aria-label="积分汇总" aria-expanded="false">' + CREDIT_SUMMARY_ICON + '</button>' +
        '<button class="wbs-acct-eye" type="button" data-act="model-rate-limit-summary" aria-label="模型限制" aria-expanded="false">' + MODEL_RATE_LIMIT_ICON + '</button>' +
        '</div>' +
        '<div class="wbs-acct-actions">' +
        '<button class="wbs-acct-io wbs-acct-icon" type="button" data-act="account-sort" title="积分过期排序" aria-label="排序方式">' + ACCOUNT_SORT_ICON + '</button>' +
        '<button class="wbs-acct-io wbs-acct-icon" type="button" data-act="token-stats" title="用量统计" aria-label="用量统计">' + TOKEN_STATS_ICON + '</button>' +
        '<button class="wbs-acct-io wbs-acct-icon" type="button" data-act="export" title="选择账号并输入密码后导出备份" aria-label="导出账号">' + EXPORT_ICON + '</button>' +
        '<button class="wbs-acct-io wbs-acct-icon" type="button" data-act="import" title="从加密导出文件导入账号备份" aria-label="导入账号">' + IMPORT_ICON + '</button>' +
        '<button class="wbs-acct-io wbs-acct-icon" type="button" data-act="account-more" title="账号设置" aria-label="账号设置"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.75a2 2 0 0 1 2 1.4l.4 1.1 1.15.47 1.06-.48a2 2 0 0 1 2.4.45l.8.8a2 2 0 0 1 .45 2.4l-.48 1.06.47 1.15 1.1.4a2 2 0 0 1 0 3.8l-1.1.4-.47 1.15.48 1.06a2 2 0 0 1-.45 2.4l-.8.8a2 2 0 0 1-2.4.45l-1.06-.48-1.15.47-.4 1.1a2 2 0 0 1-3.8 0l-.4-1.1-1.15-.47-1.06.48a2 2 0 0 1-2.4-.45l-.8-.8a2 2 0 0 1-.45-2.4l.48-1.06-.47-1.15-1.1-.4a2 2 0 0 1 0-3.8l1.1-.4.47-1.15-.48-1.06a2 2 0 0 1 .45-2.4l.8-.8a2 2 0 0 1 2.4-.45l1.06.48 1.15-.47.4-1.1A2 2 0 0 1 12 2.75Z"/><circle cx="12" cy="12.5" r="3"/></svg></button>' +
        '</div>' +
        '</div>' +
        '<div class="wbs-persona-notice" hidden><span class="wbs-persona-notice-label"><span>同步个性化</span><button type="button" class="wbs-acct-eye wbs-persona-help" aria-label="了解同步个性化" aria-expanded="false">' + MODEL_TIP_SVG + '</button></span><span class="wbs-persona-notice-actions"><button type="button" class="wbs-modal-btn" data-act="persona-settings">设置</button><button type="button" class="wbs-persona-dismiss" data-act="persona-dismiss">不再提醒</button></span></div>' +
        '<div class="wbs-acct-list"></div>' +
        '<button class="wbs-logout-btn" type="button" data-act="logout">' + LOGOUT_SVG + '<span>登录新账号</span></button>' +
        '<input type="file" id="wbs-import-file" accept=".json,application/json" style="display:none">';
      root.querySelector('[data-act="account-more"]').addEventListener('click', openAccountOrderModal);
      setupCreditSummary();
      setupDailyProgressPopover();
      setupAccountNotePopover();
      setupModelRateLimitPopover();
      logoutBtn = root.querySelector('[data-act="logout"]');
      var eyeBtn = root.querySelector('.wbs-acct-eye');
      if (eyeBtn) eyeBtn.addEventListener('click', toggleAccountMask);
      root.querySelector('[data-act="export"]').addEventListener('click', onExportAccounts);
      root.querySelector('[data-act="token-stats"]').addEventListener('click', onTokenStats);
      var accountSortButton = root.querySelector('[data-act="account-sort"]');
      if (accountSortButton) {
        accountSortButton.addEventListener('click', function () {
          // 悬浮文字始终说明当前排序口径：默认积分过期排序，点击切到积分存量排序。
          state.accountSortMode = state.accountSortMode === 'stock' ? 'expiry' : 'stock';
          accountSortButton.setAttribute('title', state.accountSortMode === 'stock' ? '积分存量排序' : '积分过期排序');
          sortAccountsByCreditExpiry();
          reorderAccountCards();
        });
      }
      root.querySelector('[data-act="import"]').addEventListener('click', function () {
        openAccountImportChoice();
      });
      root.querySelector('#wbs-import-file').addEventListener('change', onImportFile);
    }

    if (accountsPane && CAPS.accounts) {
      var personaHelp = accountsPane.querySelector('.wbs-persona-help');
      var personaHelpPinned = false;
      function hidePersonaHelp() {
        personaHelpPinned = false;
        personaHelp.setAttribute('aria-expanded', 'false');
        personaHelp.removeAttribute('aria-describedby');
        hideStatusPopover(personaHelp);
      }
      function showPersonaHelp() {
        showStatusPopover(personaHelp, '<div class="wbs-daily-popover-head"><strong>同步个性化设置</strong></div><div class="wbs-persona-help-copy">让所有账号使用同一份个性化设置 修改后随账号切换一起更新 原有设置会自动备份 不包含管理记忆中的云端记忆</div>', 'persona', 'below');
        personaHelp.setAttribute('aria-describedby', 'wbs-status-popover');
        personaHelp.setAttribute('aria-expanded', 'true');
      }
      listen(personaHelp, 'mouseenter', showPersonaHelp);
      listen(personaHelp, 'mouseleave', function () { if (!personaHelpPinned && document.activeElement !== personaHelp) hidePersonaHelp(); });
      listen(personaHelp, 'focus', showPersonaHelp);
      listen(personaHelp, 'blur', hidePersonaHelp);
      listen(personaHelp, 'click', function () { personaHelpPinned = !personaHelpPinned; if (personaHelpPinned) showPersonaHelp(); else hidePersonaHelp(); });
      listen(document, 'pointerdown', function (event) { if (!personaHelp.contains(event.target)) hidePersonaHelp(); }, true);
      listen(document, 'keydown', function (event) {
        if (event.key === 'Escape' && statusPopoverOwner === personaHelp) { event.stopPropagation(); event.preventDefault(); hidePersonaHelp(); }
      }, true);
      listen(accountsPane, 'scroll', hidePersonaHelp, true);
      listen(window, 'resize', hidePersonaHelp);
      listen(accountsPane.querySelector('[data-act="persona-settings"]'), 'click', function () { hidePersonaHelp(); openAccountOrderModal(); });
      listen(accountsPane.querySelector('[data-act="persona-dismiss"]'), 'click', function () {
        hidePersonaHelp();
        var button = accountsPane.querySelector('[data-act="persona-dismiss"]');
        button.disabled = true;
        api('/api/persona/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dismissNotice: true }) })
          .then(function () { if (alive) { state.personaRefreshId = (state.personaRefreshId || 0) + 1; accountsPane.querySelector('.wbs-persona-notice').hidden = true; } })
          .catch(function (error) { if (alive) toast(error.message, true, root); })
          .finally(function () { if (alive) button.disabled = false; });
      });
    }
    function refreshPersonaNotice() {
      var notice = accountsPane && accountsPane.querySelector('.wbs-persona-notice');
      if (!notice) return;
      var requestId = state.personaRefreshId = (state.personaRefreshId || 0) + 1;
      api('/api/persona/settings').then(function (info) {
        if (alive && requestId === state.personaRefreshId) notice.hidden = !info.supported || info.noticeDismissed || info.mode !== 'unset' || !info.currentUid;
      }).catch(function () { if (alive && requestId === state.personaRefreshId) notice.hidden = true; });
    }
    function setupPersonaSettings(mask) {
      var section = mask.querySelector('[data-persona-settings]');
      var info = null, mode = 'independent', needsSource = false;
      var select = section.querySelector('select');
      var save = mask.querySelector('[data-order-save]');
      save.disabled = true;
      function sync() {
        needsSource = !!info && mode === 'shared' && (info.mode !== 'shared' || info.activeUid !== info.currentUid);
        section.querySelector('[data-persona-source]').hidden = !needsSource;
        section.querySelector('[data-persona-description]').textContent = mode === 'shared'
          ? '所有账号使用同一份个性化设置'
          : '每个账号使用各自的个性化设置 已同步的内容会保留';
        var sourceHint = section.querySelector('[data-persona-source-hint]');
        sourceHint.textContent = info && !info.sources.some(function (source) { return source.available; })
          ? '请先在任一账号设置个性化'
          : select.value === 'legacy' ? '这是升级前所有账号共用的设置' : '';
        sourceHint.hidden = !sourceHint.textContent;
        applyI18n(section);
      }
      section.addEventListener('change', function (event) { if (event.target.name === 'wbs-persona-mode') { mode = event.target.value; sync(); } });
      var loaded = api('/api/persona/settings').then(function (result) {
        if (!alive || !mask.isConnected) return;
        info = result;
        save.disabled = false;
        if (!info.supported) { section.hidden = true; return; }
        mode = info.mode === 'shared' ? 'shared' : 'independent';
        section.querySelectorAll('[name="wbs-persona-mode"]').forEach(function (radio) { radio.disabled = false; radio.checked = radio.value === mode; });
        info.sources.forEach(function (source) {
          var option = document.createElement('option'); option.value = source.uid;
          var name = source.uid === 'legacy' ? wbsTranslateString('升级前共用的设置', WBS_LANGUAGE) : personaSourceLabel(source);
          option.textContent = name + (source.available ? '' : ' ' + wbsTranslateString('未设置', WBS_LANGUAGE));
          option.disabled = !source.available;
          option.setAttribute('data-wbs-i18n-skip', '');
          select.appendChild(option);
        });
        var initialSource = info.sources.find(function (source) { return source.available && source.uid === info.currentUid; }) || info.sources.find(function (source) { return source.available; });
        select.value = initialSource ? initialSource.uid : '';
        select.addEventListener('change', sync);
        section.querySelector('[data-persona-loading]').hidden = true;
        sync();
      }).catch(function (error) {
        if (mask.isConnected) section.querySelector('[data-persona-loading]').textContent = '个性化设置加载失败 请重新打开';
        throw error;
      });
      // Keep the rejection handled even if the user cancels instead of saving.
      loaded.catch(function () {});
      return function () {
        return loaded.then(function () {
          if (!info || !info.supported) return;
          var source = needsSource && info.sources.find(function (item) { return item.uid === select.value && item.available; });
          if (needsSource && !source) throw new Error('请选择已完成设置的账号');
          if (info.mode === mode && !needsSource) return;
          return api('/api/persona/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: mode, currentUid: info.currentUid, sourceUid: source ? source.uid : undefined, revision: source ? source.revision : undefined })
          }).then(function (result) {
            info.mode = result.mode; info.activeUid = result.activeUid;
            refreshPersonaNotice();
            if (result.reloadRequired) toast('设置已保存 刷新 ' + (CAPS.clientName || 'WorkBuddy') + ' 后生效', false, root);
          });
        });
      };
    }

    function setupTokenRefreshSettings(mask) {
      var section = mask.querySelector('[data-token-refresh-settings]');
      var inputs = Array.prototype.slice.call(section.querySelectorAll('input[name="wbs-token-refresh-days"]'));
      var options = [3, 7, 14];
      function normalize(value) {
        var days = Number(value);
        return options.indexOf(days) >= 0 ? days : 7;
      }
      var selected = 7, saved = 7, loaded = false;
      function render() {
        inputs.forEach(function (input) {
          var active = Number(input.value) === selected;
          input.checked = active;
          input.disabled = !loaded;
          var label = input.closest('.wbs-theme-opt');
          if (label) label.classList.toggle('active', active);
        });
      }
      inputs.forEach(function (input) {
        input.disabled = true;
        input.addEventListener('change', function () {
          if (!loaded || !input.checked) return;
          selected = normalize(input.value);
          render();
        });
      });
      var load = api('/api/token-refresh-settings').then(function (result) {
        selected = saved = normalize(result && result.advanceDays);
        loaded = true;
        render();
      }).catch(function () {
        if (mask.isConnected) mask.querySelector('[role="alert"]').textContent = '设置读取失败 请重新打开面板';
      });
      return {
        load: load,
        save: function () {
          if (!loaded || selected === saved) return Promise.resolve();
          return api('/api/token-refresh-settings', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ advanceDays: selected }),
          }).then(function (result) {
            selected = saved = normalize(result && result.advanceDays);
            render();
          });
        },
      };
    }

    function openAccountOrderModal() {      var existing = root.querySelector('#wbs-account-order-mask');
      if (existing) return;
      var previousFocus = document.activeElement;
      var mask = el('div', 'wbs-modal-mask wbs-modal-mask-panel');
      mask.id = 'wbs-account-order-mask';
      mask.innerHTML = '<div class="wbs-modal wbs-account-order-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-account-order-title">' +
        '<div class="wbs-account-order-head"><div class="wbs-modal-title" id="wbs-account-order-title">账号设置</div>' +
        '<button class="wbs-account-order-close" type="button" data-order-close aria-label="关闭" title="关闭">×</button></div>' +
        '<div class="wbs-account-order-body">' +
        '<section data-persona-settings><div class="wbs-account-settings-section">同步个性化</div>' +
        '<div class="wbs-account-order-modes"><label><input type="radio" name="wbs-persona-mode" value="independent" disabled>各账号独立</label><label><input type="radio" name="wbs-persona-mode" value="shared" disabled>所有账号共享</label></div>' +
        '<div class="wbs-persona-description" data-persona-loading role="status">加载中</div><div class="wbs-persona-description" data-persona-description></div>' +
        '<div data-persona-source hidden><label class="wbs-persona-source-label"><select aria-label="共享设置来源"></select></label>' +
        '<div class="wbs-persona-description" data-persona-source-hint hidden></div></div></section>' +
        '<div class="wbs-account-settings-section">悬浮窗口</div>' +
        '<div class="wbs-account-settings-hint">鼠标悬浮在账号卡片上时显示的内容</div>' +
        '<div class="wbs-account-settings-group">' +
        '<label class="wbs-account-settings-toggle"><span>鼠标悬浮显示账号备注</span><span class="wbs-switch"><input type="checkbox" data-account-note-hover><span class="wbs-switch-slider"></span></span></label>' +
        (CAPS.growthDaily !== false ? '<label class="wbs-account-settings-toggle"><span>鼠标悬浮显示成长计划</span><span class="wbs-switch"><input type="checkbox" data-growth-plan-hover><span class="wbs-switch-slider"></span></span></label>' : '') +
        '<label class="wbs-account-settings-toggle"><span>鼠标悬浮显示积分明细</span><span class="wbs-switch"><input type="checkbox" data-credit-detail-hover><span class="wbs-switch-slider"></span></span></label>' +
        '<label class="wbs-account-settings-toggle"><span>鼠标悬浮显示自动续期</span><span class="wbs-switch"><input type="checkbox" data-token-detail-hover><span class="wbs-switch-slider"></span></span></label>' +
        '</div>' +
        '<section data-token-refresh-settings><div class="wbs-account-settings-section">自动续期</div>' +
        '<div class="wbs-account-settings-hint">登录凭据到期前提前续期</div>' +
        '<div class="wbs-theme-seg wbs-account-settings-segment" role="radiogroup" aria-label="提前续期天数">' +
        '<label class="wbs-theme-opt wbs-theme-option"><input type="radio" name="wbs-token-refresh-days" value="3" disabled><span>3 天</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option"><input type="radio" name="wbs-token-refresh-days" value="7" disabled><span>7 天</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option"><input type="radio" name="wbs-token-refresh-days" value="14" disabled><span>14 天</span></label>' +
        '</div></section></div>' +
        '<div class="wbs-password-error" role="alert"></div><div class="wbs-modal-actions">' +
        '<button class="wbs-modal-btn" type="button" data-order-cancel>取消</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" data-order-save>保存</button></div></div>';
      panel.appendChild(mask);
      applyI18n(mask);
      var savePersonaSettings = setupPersonaSettings(mask);
      var tokenRefreshSettings = setupTokenRefreshSettings(mask);
      var growthToggle = mask.querySelector('[data-growth-plan-hover]');
      mask.querySelector('[data-account-note-hover]').checked = accountNoteHoverEnabled();
      if (growthToggle) growthToggle.checked = growthPlanHoverEnabled();
      mask.querySelector('[data-credit-detail-hover]').checked = creditDetailHoverEnabled();
      mask.querySelector('[data-token-detail-hover]').checked = tokenDetailHoverEnabled();
      var busy = false;
      function close() {
        if (busy) return;
        mask.remove();
        if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      }
      mask.addEventListener('keydown', function (event) {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Tab') {
          var focusable = Array.from(mask.querySelectorAll('button,input,select')).filter(function (node) { return !node.disabled && node.getClientRects().length; });
          var first = focusable[0], last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      });
      ['click','dblclick','pointerdown','pointerup','mousedown','mouseup','keyup','keypress','wheel','touchstart','touchmove'].forEach(function (type) {
        mask.addEventListener(type, function (event) { event.stopPropagation(); });
      });
      mask.addEventListener('click', function (event) { if (event.target === mask) close(); });
      mask.querySelector('[data-order-cancel]').addEventListener('click', close);
      mask.querySelector('[data-order-close]').addEventListener('click', close);
      mask.querySelector('[data-order-save]').addEventListener('click', function () {
        if (busy) return;
        var noteHover = mask.querySelector('[data-account-note-hover]').checked;
        var growthHover = growthToggle ? growthToggle.checked : growthPlanHoverEnabled();
        var creditHover = mask.querySelector('[data-credit-detail-hover]').checked;
        var tokenHover = mask.querySelector('[data-token-detail-hover]').checked;
        busy = true;
        mask.querySelectorAll('button,input,select').forEach(function (node) { node.disabled = true; });
        mask.querySelector('[data-order-save]').textContent = '保存中';
        tokenRefreshSettings.save().then(savePersonaSettings).then(function () {
          try { localStorage.setItem(WBS_ACCOUNT_NOTE_HOVER_KEY, noteHover ? '1' : '0'); } catch (_) {}
          try { localStorage.setItem(WBS_GROWTH_PLAN_HOVER_KEY, growthHover ? '1' : '0'); } catch (_) {}
          try { localStorage.setItem(WBS_CREDIT_DETAIL_HOVER_KEY, creditHover ? '1' : '0'); } catch (_) {}
          try { localStorage.setItem(WBS_TOKEN_DETAIL_HOVER_KEY, tokenHover ? '1' : '0'); } catch (_) {}
          applyAccountNoteHoverState();
          applyTokenHoverState();
          if (!noteHover && typeof closeAccountNotePopover === 'function') closeAccountNotePopover();
          if (!growthHover && typeof closeDailyProgressPopover === 'function') closeDailyProgressPopover();
          if (!creditHover) hideCreditTooltip();
          if (!tokenHover) hideTokenTooltip();
          busy = false; close();
          // 自动续期档位保存在共享目录，保存后立刻重读账号快照，让有效期格按新阈值重绘。
          if (CAPS.accounts) refresh();
        }).catch(function (error) {
          busy = false;
          mask.querySelectorAll('button,input,select').forEach(function (node) { node.disabled = false; });
          mask.querySelector('[data-order-save]').textContent = '保存';
          mask.querySelector('[role="alert"]').textContent = error.message || '保存失败';
        });
      });
      var firstFocusable = mask.querySelector('input:checked') || mask.querySelector('button,input,select');
      if (firstFocusable) firstFocusable.focus();
    }

    function setupCreditSummary() {
      var button = accountsPane.querySelector('[data-act="credit-summary"]');
      var popup = el('div', 'wbs-credit-summary-popover');
      popup.id = 'wbs-credit-summary-popover';
      popup.setAttribute('role', 'region'); popup.setAttribute('aria-label', '按剩余天数汇总积分');
      popup.hidden = true;
      button.setAttribute('aria-controls', popup.id);
      mountPersistentOverlay(popup);
      var hideTimer;
      var scrollIdleTimer, scrollingNode;
      function clearSummaryScrolling() {
        clearTimeout(scrollIdleTimer);
        scrollIdleTimer = null;
        if (scrollingNode) scrollingNode.classList.remove('is-scrolling');
        scrollingNode = null;
      }
      function hide() { clearTimeout(hideTimer); clearSummaryScrolling(); popup.hidden = true; button.setAttribute('aria-expanded', 'false'); }
      function deferHide() { clearTimeout(hideTimer); hideTimer = setBuildTimeout(hide, 160); }
      function show() {
        clearTimeout(hideTimer);
        var summary = summarizeCreditDays(state.accounts, Date.now(), resolveAccountLabel);
        var max = Math.max.apply(null, summary.rows.map(function (row) { return row.credits; }).concat([1]));
        popup.innerHTML = '<div class="wbs-credit-summary-head"><strong>积分到期分布</strong></div>' +
          '<div class="wbs-credit-summary-chart">' + (summary.rows.map(function (row) {
            var label = row.days === 0 ? '已到期' : row.days + ' 天';
            var total = row.credits || 1;
            var rowAlpha = creditOpacity(row.days);
            var nodes = (row.segments || []).map(function (segment) {
              var amount = Math.max(0, Number(segment.remaining) || 0);
              var tip = creditSummaryTip(segment);
              var attrTip = esc(tip).replace(/"/g, '&quot;');
              var daysLeft = segment.expiresAt === null || segment.expiresAt === undefined || segment.expiresAt === '' ? null : (Number(segment.expiresAt) - Date.now()) / 86400000;
              return '<span class="wbs-credit-segment" style="--wbs-credit-alpha:' + creditOpacity(daysLeft).toFixed(5) + ';flex:' + Math.max(0.008, amount / total).toFixed(4) + ' 1 0" data-tip="' + attrTip + '" aria-label="' + attrTip + '"></span>';
            }).join('');
            return '<div class="wbs-credit-summary-row"><span>' + esc(label) + '</span><span class="wbs-credit-summary-icon" aria-hidden="true">' + CREDIT_ICON + '</span><b>' + esc(fmtCredits(row.credits)) + '</b><div class="wbs-credit-summary-track" style="--wbs-credit-alpha:' + rowAlpha.toFixed(5) + '">' + nodes + '</div></div>';
          }).join('') || '<div class="wbs-empty">暂无可汇总积分</div>') + '</div>';
        popup.hidden = false; button.setAttribute('aria-expanded', 'true');
        var rect = button.getBoundingClientRect();
        popup.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - popup.offsetWidth - 8)) + 'px';
        popup.style.top = (rect.bottom + 6) + 'px';
        popup.style.maxHeight = Math.max(80, window.innerHeight - rect.bottom - 14) + 'px';
        applyI18n(popup);
      }
      listen(button, 'mouseenter', show); listen(button, 'mouseleave', deferHide);
      listen(button, 'focus', show); listen(button, 'blur', deferHide);
      listen(button, 'click', show);
      listen(button, 'keydown', function (event) { if (event.key === 'Escape') { event.stopPropagation(); hide(); } });
      listen(popup, 'mouseover', function (event) {
        var segment = findCreditSegment(event.target);
        if (!segment || segment === creditTooltipSegment) return;
        showCreditTooltip(segment);
      });
      listen(popup, 'mouseout', function (event) {
        var from = findCreditSegment(event.target);
        var to = findCreditSegment(event.relatedTarget);
        if (from && from !== to) hideCreditTooltip();
      });
      listen(popup, 'mouseenter', function () { clearTimeout(hideTimer); });
      listen(popup, 'mouseleave', deferHide);
      listen(popup, 'wheel', function (event) { event.stopPropagation(); });
      listen(popup, 'scroll', function (event) {
        hideCreditTooltip();
        clearSummaryScrolling();
        scrollingNode = event.target;
        scrollingNode.classList.add('is-scrolling');
        scrollIdleTimer = setBuildTimeout(clearSummaryScrolling, 700);
      }, true);
      listen(popup, 'pointerdown', function (event) { event.stopPropagation(); });
      listen(window, 'resize', hide);
      listen(accountsPane, 'scroll', hide, true);
      listen(document, 'keydown', function (event) { if (event.key === 'Escape') hide(); });
      listen(root, 'click', function (event) { if (event.target !== button && !button.contains(event.target)) hide(); });
      registerDisposer(function () { hide(); popup.remove(); });
    }

    var OFFICIAL_GROWTH_TARGET = '/profile/growth-center?fromSource=gwzcw.15291246.15291246.15291246&utm_medium=cpc&utm_id=gwzcw.15291246.15291246.15291246';

    function officialWebsiteOrigin() {
      // 官网入口跟随 profile 能力表（profiles.js 的 officialWebsite），不在注入
      // 脚本里按 PROFILE_ID 写死域名；旧 daemon 未下发时再按产品兜底。
      var configured = CAPS.officialWebsite;
      if (typeof configured === 'string' && /^https:\/\//i.test(configured)) {
        return configured.replace(/\/+$/, '');
      }
      if (PROFILE_ID === 'workbuddy-ai') return 'https://www.workbuddy.ai';
      if (PROFILE_ID === 'codebuddy-intl') return 'https://www.codebuddy.ai';
      // CodeBuddy CN exposes the growth APIs on codebuddy.cn, but its web
      // growth-center route is only implemented by the WorkBuddy site. Keep
      // the device-code login flow while opening that operable host.
      if (PROFILE_ID === 'codebuddy-cn') return 'https://www.workbuddy.cn';
      return 'https://www.workbuddy.cn';
    }

    function openGrowthViaApi(url) {
      return api('/api/open-url', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: url })
      }).catch(function (error) { toast(error.message || '无法打开官方成长中心', true, root); });
    }

    function openOfficialGrowthCenter() {
      return openGrowthViaApi(officialWebsiteOrigin() + OFFICIAL_GROWTH_TARGET);
    }

    function confirmCurrentGrowthAccount(uid) {
      return api('/api/accounts').then(function (data) {
        if (data && data.current && String(data.current.uid) === String(uid)) return true;
        toast('请先切换到该账号再操作', true, root);
        return false;
      }).catch(function () {
        toast('无法确认当前登录账号', true, root);
        return false;
      });
    }

    function setupAccountNotePopover() {
      if (!accountsPane) return;
      var popup = el('div', 'wbs-account-note-popover');
      popup.id = 'wbs-account-note-popover';
      popup.hidden = true;
      popup.setAttribute('role', 'dialog');
      popup.setAttribute('aria-label', '账号备注');
      popup.innerHTML = '<div class="wbs-account-note-head"><label for="wbs-account-note-input">账号备注</label><button type="button" class="wbs-icon-btn" data-note-close title="关闭" aria-label="关闭"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m4 4 8 8m0-8-8 8"/></svg></button></div>' +
        '<textarea id="wbs-account-note-input" maxlength="2000" placeholder="暂无备注 点击添加" rows="4"></textarea>' +
        '<div class="wbs-account-note-footer"><span role="status" aria-live="polite"></span><button type="button" class="wbs-modal-btn" data-note-cancel>取消</button><button type="button" class="wbs-modal-btn primary" data-note-save>保存</button></div>';
      mountPersistentOverlay(popup);
      var input = popup.querySelector('textarea');
      var save = popup.querySelector('[data-note-save]');
      var cancel = popup.querySelector('[data-note-cancel]');
      var status = popup.querySelector('[role="status"]');
      var owner = null, uid = '', saved = '', saving = false, hideTimer = null, restoringFocus = false;
      var drafts = Object.create(null);
      function trigger(target) { return target && target.closest ? target.closest('.wbs-account-name') : null; }
      function dirty() { return input.value !== saved; }
      function update() {
        save.disabled = saving || !dirty();
        cancel.disabled = saving;
        input.readOnly = saving;
        save.textContent = saving ? '保存中' : '保存';
        status.textContent = saving ? '正在保存' : dirty() ? '未保存 ' + input.value.length + '/2000' : '';
      }
      function hide(returnFocus) {
        clearTimeout(hideTimer);
        if (!owner) return;
        if (dirty()) drafts[uid] = input.value;
        else delete drafts[uid];
        var previous = owner;
        previous.setAttribute('aria-expanded', 'false');
        owner = null;
        popup.hidden = true;
        if (returnFocus && previous.isConnected) {
          restoringFocus = true;
          previous.focus();
          restoringFocus = false;
        }
      }
      function position() {
        if (!owner) return;
        var rect = owner.getBoundingClientRect();
        var bounds = accountsPane.getBoundingClientRect();
        if (!owner.isConnected || !rect.width || rect.bottom < bounds.top || rect.top > bounds.bottom) { hide(false); return; }
        var box = popup.getBoundingClientRect();
        var left = Math.max(8, Math.min(rect.left - 5, window.innerWidth - box.width - 8));
        var top = rect.bottom + 8;
        if (top + box.height > window.innerHeight - 8) top = rect.top - box.height - 8;
        popup.style.left = Math.round(left) + 'px';
        popup.style.top = Math.round(Math.max(8, top)) + 'px';
      }
      function show(button, edit) {
        clearTimeout(hideTimer);
        if (restoringFocus) return;
        if (owner !== button) {
          // Hovering a different name must not replace an in-progress edit.
          if (owner && (saving || dirty() || popup.contains(document.activeElement)) && !edit) return;
          if (saving) return;
          hide(false);
          uid = button.getAttribute('data-uid');
          var account = state.accounts.filter(function (a) { return String(a.uid) === uid; })[0];
          if (!account) return;
          saved = account.note || '';
          input.value = Object.prototype.hasOwnProperty.call(drafts, uid) ? drafts[uid] : saved;
          owner = button;
          owner.setAttribute('aria-expanded', 'true');
          popup.hidden = false;
          update();
          position();
        }
        if (edit && owner) input.focus();
      }
      function deferHide() {
        clearTimeout(hideTimer);
        hideTimer = setBuildTimeout(function () {
          if (saving || dirty() || popup.matches(':hover') || popup.contains(document.activeElement) ||
              (owner && (owner.matches(':hover') || owner === document.activeElement))) return;
          hide(false);
        }, 220);
      }
      function submit() {
        if (!owner || saving || !dirty()) return;
        var savingUid = uid, value = input.value;
        saving = true;
        update();
        api('/api/accounts/note', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: savingUid, note: value }) })
          .then(function () {
            if (!alive) return;
            var updated = null;
            state.accounts.forEach(function (a) {
              if (String(a.uid) !== savingUid) return;
              a.note = value;
              updated = a;
            });
            delete drafts[savingUid];
            saved = value;
            saving = false;
            update();
            status.textContent = '已保存';
            // 标题就是备注，保存后要立刻跟着变，否则用户以为没保存上。
            if (updated) {
              var cards = accountsPane.querySelectorAll('.wbs-card');
              for (var ci = 0; ci < cards.length; ci++) {
                if (String(cards[ci].getAttribute('data-uid')) !== savingUid) continue;
                var nameEl = cards[ci].querySelector('.wbs-name');
                if (nameEl) nameEl.textContent = accountDisplayName(updated, state.mask);
                break;
              }
            }
          }).catch(function () {
            if (!alive) return;
            saving = false;
            update();
            status.textContent = '保存失败 请重试';
          });
      }
      listen(accountsPane, 'mouseover', function (event) {
        var button = trigger(event.target);
        if (accountNoteHoverEnabled() && button && !button.contains(event.relatedTarget)) show(button, false);
      });
      listen(accountsPane, 'mouseout', function (event) {
        var button = trigger(event.target);
        if (button && !button.contains(event.relatedTarget)) deferHide();
      });
      listen(accountsPane, 'focusin', function (event) { var button = trigger(event.target); if (button) show(button, false); });
      listen(accountsPane, 'focusout', deferHide);
      listen(accountsPane, 'click', function (event) {
        var button = trigger(event.target);
        if (!button) return;
        event.stopPropagation();
        show(button, true);
      });
      listen(accountsPane, 'keydown', function (event) {
        var button = trigger(event.target);
        if (!button) return;
        if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey && owner === button)) {
          event.preventDefault(); event.stopPropagation(); show(button, true);
        }
      });
      listen(popup, 'mouseenter', function () { clearTimeout(hideTimer); });
      listen(popup, 'mouseleave', deferHide);
      listen(popup, 'focusout', deferHide);
      ['pointerdown', 'mousedown', 'mouseup', 'dblclick', 'keyup', 'keypress', 'wheel'].forEach(function (type) {
        listen(popup, type, function (event) { event.stopPropagation(); });
      });
      listen(popup, 'input', function (event) { event.stopPropagation(); update(); });
      listen(popup, 'keydown', function (event) {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); hide(true); }
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); submit(); }
      });
      listen(popup, 'click', function (event) {
        event.stopPropagation();
        if (event.target.closest('[data-note-save]')) submit();
        if (event.target.closest('[data-note-cancel]') && !saving) { input.value = saved; hide(true); }
        if (event.target.closest('[data-note-close]')) hide(true);
      });
      listen(document, 'pointerdown', function (event) {
        if (owner && !popup.contains(event.target) && !owner.contains(event.target)) hide(false);
      }, true);
      listen(document, 'keydown', function (event) { if (owner && event.key === 'Escape') { event.stopPropagation(); hide(true); } });
      listen(panel, 'scroll', position, true);
      listen(window, 'resize', position);
      closeAccountNotePopover = function () { hide(false); };
      registerDisposer(function () { hide(false); popup.remove(); closeAccountNotePopover = null; });
    }

    function setupDailyProgressPopover() {
      if (!accountsPane || !CAPS.growthDaily) return;
      var popup = ensureStatusPopover();
      var activeRing = null;
      var pinned = false;
      var dailyPopoverHovered = false;
      var hideTimer = null;
      function findRing(target) {
        var node = target;
        while (node && node !== accountsPane) {
          if (node.nodeType === 1 && node.classList && node.classList.contains('wbs-daily-rings')) return node;
          node = node.parentNode;
        }
        return null;
      }
      function hide(force) {
        clearTimeout(hideTimer);
        if ((pinned || dailyPopoverHovered) && !force) return;
        var previous = activeRing;
        if (previous) previous.setAttribute('aria-expanded', 'false');
        activeRing = null;
        pinned = false;
        dailyPopoverHovered = false;
        hideStatusPopover(previous);
      }
      function deferHide() {
        clearTimeout(hideTimer);
        hideTimer = setBuildTimeout(function () {
          if (popup && popup.matches && popup.matches(':hover')) {
            dailyPopoverHovered = true;
            return;
          }
          hide(false);
        }, 220);
      }
      function show(ring, shouldPin) {
        clearTimeout(hideTimer);
        if (!ring) return;
        if (activeRing && activeRing !== ring) activeRing.setAttribute('aria-expanded', 'false');
        activeRing = ring;
        pinned = !!shouldPin;
        ring.setAttribute('aria-expanded', 'true');
        var uid = ring.getAttribute('data-uid');
        var account = state.accounts.filter(function (item) { return String(item.uid) === String(uid); })[0];
        popup = showStatusPopover(ring, dailyProgressPopoverHtml(account), 'daily', 'side');
        refreshDailyProgressAccount(uid);
      }
      refreshDailyProgressPopover = function (uid) {
        if (!activeRing || String(activeRing.getAttribute('data-uid')) !== String(uid)) return;
        var account = state.accounts.filter(function (item) { return String(item.uid) === String(uid); })[0];
        popup = showStatusPopover(activeRing, dailyProgressPopoverHtml(account), 'daily', 'side');
      };
      function updateDailyTravelCountdowns() {
        if (!activeRing || !popup || popup.hidden) return;
        var nodes = popup.querySelectorAll('[data-wbs-travel-countdown]');
        for (var i = 0; i < nodes.length; i++) {
          nodes[i].textContent = dailyTravelCountdownText(Number(nodes[i].getAttribute('data-wbs-travel-countdown')));
        }
      }
      setBuildInterval(updateDailyTravelCountdowns, 1000);
      listen(accountsPane, 'mouseover', function (event) {
        var ring = findRing(event.target);
        if (!growthPlanHoverEnabled() || !ring || ring === activeRing) return;
        show(ring, false);
      });
      listen(accountsPane, 'mouseout', function (event) {
        var from = findRing(event.target);
        var to = findRing(event.relatedTarget);
        if (from && from !== to) deferHide();
      });
      listen(accountsPane, 'focusin', function (event) {
        var ring = findRing(event.target);
        if (ring) show(ring, false);
      });
      listen(accountsPane, 'focusout', function (event) {
        if (findRing(event.target)) deferHide();
      });
      listen(accountsPane, 'click', function (event) {
        var ring = findRing(event.target);
        if (!ring) return;
        event.preventDefault();
        event.stopPropagation();
        if (activeRing === ring && pinned) hide(true);
        else show(ring, true);
      });
      listen(accountsPane, 'keydown', function (event) {
        var ring = findRing(event.target);
        if (ring && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          if (activeRing === ring && pinned) hide(true);
          else show(ring, true);
        }
        if (event.key === 'Escape') hide(true);
      });
      listen(popup, 'mouseenter', function () { dailyPopoverHovered = true; clearTimeout(hideTimer); });
      listen(popup, 'mouseleave', function () { dailyPopoverHovered = false; deferHide(); });
      listen(popup, 'pointerdown', function (event) { event.stopPropagation(); });
      listen(popup, 'click', function (event) {
        var closeButton = event.target && event.target.closest ? event.target.closest('[data-wbs-daily-close]') : null;
        if (closeButton && popup.contains(closeButton) && (!closeButton.hasAttribute || closeButton.hasAttribute('data-wbs-daily-close'))) {
          event.preventDefault();
          event.stopPropagation();
          hide(true);
          return;
        }
        var button = event.target && event.target.closest ? event.target.closest('[data-wbs-growth-official],[data-wbs-claimed-toggle],[data-wbs-streak-claim]') : null;
        if (!button || !popup.contains(button)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!activeRing || button.disabled) return;
        var uid = activeRing.getAttribute('data-uid');
        // Streak rewards are claimed with that account's own token, so the
        // current login does not have to be switched first.
        if (button.hasAttribute('data-wbs-streak-claim')) {
          claimStreakTierReward(uid, button.getAttribute('data-wbs-streak-claim'));
          return;
        }
        confirmCurrentGrowthAccount(uid).then(function (isCurrent) {
          if (!isCurrent) return;
          if (button.hasAttribute('data-wbs-claimed-toggle')) {
            if (!activeRing || activeRing.getAttribute('data-uid') !== uid) return;
            var popupScrollTop = popup.scrollTop;
            var listScrollTop = popup.querySelector('.wbs-growth-task-list') && popup.querySelector('.wbs-growth-task-list').scrollTop;
            state.dailyClaimedExpanded[uid] = !state.dailyClaimedExpanded[uid];
            refreshDailyProgressPopover(uid);
            var nextList = popup.querySelector('.wbs-growth-task-list');
            if (nextList) nextList.scrollTop = listScrollTop || 0;
            popup.scrollTop = popupScrollTop;
          }
          else if (button.hasAttribute('data-wbs-growth-official')) openOfficialGrowthCenter();
        });
      });
      listen(window, 'resize', function () { hide(true); });
      listen(accountsPane, 'scroll', function () { hide(true); }, true);
      listen(document, 'keydown', function (event) { if (event.key === 'Escape') hide(true); });
      closeDailyProgressPopover = function () { hide(true); };
      registerDisposer(function () { hide(true); closeDailyProgressPopover = null; refreshDailyProgressPopover = null; });
    }

    function setupModelRateLimitPopover() {
      if (!accountsPane) return;
      var popup = ensureStatusPopover();
      var activeBadge = null;
      var pinned = false;
      var popoverHovered = false;
      var hideTimer = null;
      function findBadge(target) {
        var node = target;
        while (node && node !== accountsPane) {
          if (node.nodeType === 1 && node.classList &&
              (node.classList.contains('wbs-model-rate-limit') || node.classList.contains('wbs-health-model-limit'))) return node;
          node = node.parentNode;
        }
        return null;
      }
      function hide(force) {
        clearTimeout(hideTimer);
        if ((pinned || popoverHovered) && !force) return;
        var previous = activeBadge;
        if (previous) previous.setAttribute('aria-expanded', 'false');
        activeBadge = null;
        pinned = false;
        popoverHovered = false;
        hideStatusPopover(previous);
      }
      function deferHide() {
        clearTimeout(hideTimer);
        hideTimer = setBuildTimeout(function () {
          if (popup && popup.matches && popup.matches(':hover')) {
            popoverHovered = true;
            return;
          }
          hide(false);
        }, 220);
      }
      function show(badge, shouldPin) {
        clearTimeout(hideTimer);
        if (!badge) return;
        if (activeBadge && activeBadge !== badge) activeBadge.setAttribute('aria-expanded', 'false');
        activeBadge = badge;
        pinned = !!shouldPin;
        badge.setAttribute('aria-expanded', 'true');
        var uid = badge.getAttribute('data-uid');
        var account = state.accounts.filter(function (item) { return String(item.uid) === String(uid); })[0];
        popup = showStatusPopover(badge, modelRateLimitPopoverHtml(account), 'rate-limit', 'side');
      }
      var summaryButton = accountsPane.querySelector('[data-act="model-rate-limit-summary"]');
      function showSummary(shouldPin) {
        if (!summaryButton) return;
        clearTimeout(hideTimer);
        if (activeBadge && activeBadge !== summaryButton) activeBadge.setAttribute('aria-expanded', 'false');
        activeBadge = summaryButton;
        pinned = !!shouldPin;
        summaryButton.setAttribute('aria-expanded', 'true');
        popup = showStatusPopover(summaryButton, modelRateLimitSummaryPopoverHtml(state.accounts), 'rate-limit-summary', 'below');
      }
      listen(accountsPane, 'mouseover', function (event) {
        var badge = findBadge(event.target);
        if (!badge || badge === activeBadge) return;
        show(badge, false);
      });
      listen(accountsPane, 'mouseout', function (event) {
        var from = findBadge(event.target);
        var to = findBadge(event.relatedTarget);
        if (from && from !== to) deferHide();
      });
      listen(accountsPane, 'focusin', function (event) {
        var badge = findBadge(event.target);
        if (badge) show(badge, false);
      });
      listen(accountsPane, 'focusout', function (event) {
        if (findBadge(event.target)) deferHide();
      });
      listen(accountsPane, 'click', function (event) {
        var badge = findBadge(event.target);
        if (!badge) return;
        event.preventDefault();
        event.stopPropagation();
        if (activeBadge === badge && pinned) hide(true);
        else show(badge, true);
      });
      listen(accountsPane, 'keydown', function (event) {
        var badge = findBadge(event.target);
        if (badge && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          if (activeBadge === badge && pinned) hide(true);
          else show(badge, true);
        }
        if (event.key === 'Escape') hide(true);
      });
      if (summaryButton) {
        listen(summaryButton, 'mouseenter', function () { showSummary(false); });
        listen(summaryButton, 'mouseleave', deferHide);
        listen(summaryButton, 'focus', function () { showSummary(false); });
        listen(summaryButton, 'blur', deferHide);
        listen(summaryButton, 'click', function (event) {
          event.preventDefault();
          event.stopPropagation();
          if (activeBadge === summaryButton && pinned) hide(true);
          else showSummary(true);
        });
        listen(summaryButton, 'keydown', function (event) {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (activeBadge === summaryButton && pinned) hide(true);
            else showSummary(true);
          }
        });
      }
      listen(popup, 'mouseenter', function () { popoverHovered = true; clearTimeout(hideTimer); });
      listen(popup, 'mouseleave', function () { popoverHovered = false; deferHide(); });
      listen(popup, 'pointerdown', function (event) { event.stopPropagation(); });
      listen(window, 'resize', function () { hide(true); });
      listen(accountsPane, 'scroll', function () { hide(true); }, true);
      listen(document, 'keydown', function (event) { if (event.key === 'Escape') hide(true); });
      registerDisposer(function () { hide(true); });
    }

    function closeSecureTransferModal(mask) {
      if (mask && mask.parentNode) mask.parentNode.removeChild(mask);
    }

    // 导出格式记忆：新版是默认，旧版只给还在用旧客户端的机器。键按产品分开，
    // 免得 CodeDaddy 与 WorkDaddy 互相覆盖对方的选择。产品 id 只从注入常量取，
    // sessionsState 没有 profileId 字段，退回 'default' 会让四产品共用一份设置。
    function exportFormatKey() {
      return 'workdaddy.exportFormat.v1.' + String(PROFILE_ID || 'default');
    }
    function readExportFormat() {
      try {
        var value = window.localStorage && window.localStorage.getItem(exportFormatKey());
        return value === 'legacy' ? 'legacy' : 'new';
      } catch (_) { return 'new'; }
    }
    function rememberExportFormat(value) {
      try { if (window.localStorage) window.localStorage.setItem(exportFormatKey(), value === 'legacy' ? 'legacy' : 'new'); } catch (_) {}
    }
    // 导出一个或多个会话（行内 / 组头 / 连接图共用）：加密新版与兼容旧版二选一，
    // 默认新版并写清它强在哪，旧版的意义也点明，不让人靠猜。
    function openSessionExportDialog(ids, label) {
      var list = (Array.isArray(ids) ? ids : []).filter(Boolean);
      if (!list.length) { toast('没有可导出的会话', true, root); return; }
      openSecureTransferModal({
        title: label ? ('导出 ' + label) : '导出会话',
        requirePassword: true,
        passwordOptional: true,
        confirmText: '导出',
        hint: (list.length > 1 ? '导出 ' + list.length + ' 个会话' : '导出 1 个会话') + ' 后台完成并保存到下载目录',
        switches: [
          { id: 'withoutAttachments', label: '不含附件', sub: '只导出会话记录' },
        ],
        choices: {
          id: 'format',
          label: '格式',
          value: readExportFormat(),
          options: [
            { value: 'new', label: '加密备份', sub: '任意大小 导入更快' },
            { value: 'legacy', label: '兼容旧版', sub: '上限 160 MB', forcePassword: true },
          ],
        },
        onConfirm: function (password, _selected, extras) {
          var legacy = !!(extras && extras.format === 'legacy');
          rememberExportFormat(legacy ? 'legacy' : 'new');
          return api('/api/sessions/export', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ids: list, password: password, background: true,
              withoutAttachments: !!(extras && extras.withoutAttachments),
              legacy: legacy,
              // 旧版格式必须带密码：前端在选旧版时会锁定密码开关。
              passwordless: !legacy && !password,
            }),
          }).then(function (result) {
            sessionsState.exportReadSerial = (sessionsState.exportReadSerial || 0) + 1;
            renderSessionExport(result.job);
            pollSessionExport(result.job.id);
          });
        },
      });
    }
    // 组头导出/删除的对象是该组当前全部会话（受账号过滤影响，不受折叠影响）。
    function groupSessionsForKey(key, kind) {
      return filteredSessions().filter(function (s) {
        if (kind === 'task' || key === '__TASKS__') return isTaskSessionRecordUI(s);
        return sessionGroupKeyUI(s) === key;
      });
    }

    // 安全传输弹窗（导出会话 / 导出账号 / 导入）：标题与一句说明、分段选项、密码、动作。
    // 密码开关只在调用方标记 passwordOptional 时出现；账号导出仍必填，导入按文件类型判断。
    function openSecureTransferModal(options) {
      options = options || {};
      closeSecureTransferModal(panel && panel.querySelector('#wbs-secure-transfer-modal'));
      var items = Array.isArray(options.items) ? options.items : [];
      var requirePassword = options.requirePassword !== false;
      var passwordOptional = requirePassword && options.passwordOptional === true;
      // 附加开关（如「不含附件」）：只作用于本次操作，不记忆、不影响密码字段。
      var switches = Array.isArray(options.switches) ? options.switches : [];
      var selected = {};
      var itemHtml = '';
      for (var i = 0; i < items.length; i++) {
        selected[String(items[i].id)] = true;
        // 账号导出项：手机号气泡在前、备注在后，同一行左对齐；勾选框放到最右，
        // 悬停与选中态沿用会话页多选的整行底色与左侧高亮条。
        var itemCopy = (items[i].phone !== undefined || items[i].note !== undefined)
          ? '<span class="wbs-transfer-copy wbs-transfer-copy-inline">' +
            (items[i].phone ? '<span class="wbs-transfer-phone">' + esc(items[i].phone) + '</span>' : '') +
            '<span class="wbs-transfer-note">' + esc(items[i].note || '') + '</span></span>'
          : '<span class="wbs-transfer-copy"><span class="wbs-transfer-title">' + esc(items[i].title || '') + '</span>' +
            (items[i].sub ? '<span class="wbs-transfer-sub">' + esc(items[i].sub) + '</span>' : '') + '</span>';
        itemHtml += '<label class="wbs-transfer-option selected">' + itemCopy +
          '<input type="checkbox" data-transfer-id="' + escAttr(items[i].id) + '" checked></label>';
      }
      var switchHtml = '';
      for (var sw = 0; sw < switches.length; sw++) {
        var swChecked = !!(switches[sw] && switches[sw].checked);
        switchHtml += '<label class="wbs-transfer-row">' +
          '<span class="wbs-transfer-row-copy"><span class="wbs-transfer-row-title">' + esc(switches[sw].label || '') + '</span>' +
          (switches[sw].sub ? '<span class="wbs-transfer-row-sub">' + esc(switches[sw].sub) + '</span>' : '') + '</span>' +
          '<input class="wbs-transfer-switch" type="checkbox" data-transfer-switch="' + escAttr(switches[sw].id) + '"' + (swChecked ? ' checked' : '') + '>' +
          '</label>';
      }
      // 格式二选一（加密新版 / 兼容旧版）：互斥选择用 radio，选中项默认记在本机，
      // 一次导出流过百万个会话的人不该每次重新勾。
      // layout=stack 时按整行卡片显示，配合 badge 与 tags 让选项差异一眼看清。
      var choiceGroup = options.choices && Array.isArray(options.choices.options) ? options.choices : null;
      var choiceHtml = '';
      if (choiceGroup) {
        var chosen = String(choiceGroup.value || (choiceGroup.options[0] && choiceGroup.options[0].value) || '');
        for (var ci = 0; ci < choiceGroup.options.length; ci++) {
          var opt = choiceGroup.options[ci] || {};
          var isOn = String(opt.value) === chosen;
          var badgeHtml = opt.badge
            ? '<span class="wbs-transfer-choice-badge ' + (opt.badgeTone === 'safe' ? 'safe' : 'warn') + '">' + esc(opt.badge) + '</span>'
            : '';
          var tagsHtml = '';
          if (Array.isArray(opt.tags) && opt.tags.length) {
            tagsHtml = '<span class="wbs-transfer-choice-tags">';
            for (var ti = 0; ti < opt.tags.length; ti++) {
              tagsHtml += '<span class="wbs-transfer-tag">' + esc(opt.tags[ti]) + '</span>';
            }
            tagsHtml += '</span>';
          }
          choiceHtml += '<label class="wbs-transfer-choice' + (isOn ? ' selected' : '') + '">' +
            '<input type="radio" name="wbs-transfer-choice-' + escAttr(choiceGroup.id) + '" data-transfer-choice="' + escAttr(choiceGroup.id) + '" value="' + escAttr(opt.value) + '"' + (isOn ? ' checked' : '') + '>' +
            '<span class="wbs-transfer-choice-body"><span class="wbs-transfer-choice-head">' +
            '<span class="wbs-transfer-choice-title">' + esc(opt.label || '') + '</span>' + badgeHtml + '</span>' +
            (opt.sub ? '<span class="wbs-transfer-choice-sub">' + esc(opt.sub) + '</span>' : '') +
            tagsHtml + '</span></label>';
        }
      }
      var passwordRowHtml = passwordOptional
        ? '<label class="wbs-transfer-row">' +
          '<span class="wbs-transfer-row-copy"><span class="wbs-transfer-row-title">密码保护</span>' +
          '<span class="wbs-transfer-row-sub" id="wbs-transfer-password-sub">不设密码 拿到文件即可导入</span></span>' +
          '<input class="wbs-transfer-switch" type="checkbox" id="wbs-transfer-password-toggle" aria-label="密码保护">' +
          '</label>'
        : '';
      // 密码输入框始终存在：不设密码时整块收起，切换后立即展开并聚焦。
      // 无密码备份（WDSU）连这块都不显示，别让人对着用不到的输入框猜。
      var passwordHidden = options.passwordHidden === true;
      var passwordBlock = '<div class="wbs-transfer-password" id="wbs-transfer-password-wrap"' + (passwordOptional || passwordHidden ? ' hidden' : '') + '>' +
        '<input id="wbs-transfer-password" type="password" autocomplete="new-password" aria-label="密码"' + (passwordHidden ? ' disabled' : '') + ' placeholder="' +
        escAttr(options.passwordPlaceholder || (requirePassword ? '设置导出密码' : '请输入密码')) + '">' +
        '<div class="wbs-transfer-password-note">' + (requirePassword ? '密码无法找回 请自行保存' : '没有密码的备份可直接导入') + '</div></div>';
      var hintText = options.hint || (requirePassword
        ? (passwordOptional ? '不设密码的备份导入时不再询问密码' : '密码不能为空 且无法找回')
        : '无密码的备份可直接导入');
      var itemsSectionHtml = items.length ? '<div class="wbs-transfer-section">' +
        '<div class="wbs-transfer-label"><span>' + esc(options.selectionLabel || '选择内容') + '</span>' +
        '<button class="wbs-transfer-toggle" type="button" id="wbs-transfer-toggle">取消全选</button></div>' +
        '<div class="wbs-transfer-list">' + itemHtml + '</div></div>' : '';
      var choiceSectionHtml = choiceHtml ? '<div class="wbs-transfer-section">' +
        '<div class="wbs-transfer-label"><span>' + esc(choiceGroup.label || '格式') + '</span></div>' +
        '<div class="wbs-transfer-grid' + (choiceGroup.layout === 'stack' ? ' stack' : '') + '">' + choiceHtml + '</div></div>' : '';
      var mask = document.createElement('div');
      mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
      mask.id = 'wbs-secure-transfer-modal';
      mask.innerHTML =
        '<div class="wbs-password-modal wbs-transfer-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-transfer-title">' +
        '<div class="wbs-transfer-head"><div class="wbs-transfer-heading" id="wbs-transfer-title">' + esc(options.title || '安全传输') + '</div>' +
        '<div class="wbs-transfer-hint">' + esc(hintText) + '</div></div>' +
        (options.choiceFirst === true ? (choiceSectionHtml + itemsSectionHtml) : (itemsSectionHtml + choiceSectionHtml)) +
        ((switchHtml || passwordOptional) ? '<div class="wbs-transfer-section">' +
          '<div class="wbs-transfer-label"><span>' + esc(options.switchesLabel || '选项') + '</span></div>' +
          switchHtml + passwordRowHtml + '</div>' : '') +
        passwordBlock +
        '<div class="wbs-password-error" id="wbs-transfer-error" role="alert"></div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" id="wbs-transfer-cancel">取消</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" id="wbs-transfer-confirm">' + esc(options.confirmText || '确定') + '</button></div>' +
        '</div>';
      (panel || root).appendChild(mask);
      var input = mask.querySelector('#wbs-transfer-password');
      var error = mask.querySelector('#wbs-transfer-error');
      var confirm = mask.querySelector('#wbs-transfer-confirm');
      var cancelButton = mask.querySelector('#wbs-transfer-cancel');
      var close = function () { closeSecureTransferModal(mask); };
      var completed = false;
      var completeAction = null;
      var successText = '';
      function selectedIds() { return Object.keys(selected).filter(function (id) { return selected[id]; }); }
      function switchValues() {
        var values = {};
        var nodes = mask.querySelectorAll('[data-transfer-switch]');
        for (var n = 0; n < nodes.length; n++) {
          var key = nodes[n].getAttribute('data-transfer-switch');
          values[key] = !!nodes[n].checked;
          var label = nodes[n].closest('.wbs-transfer-row');
          if (label) label.classList.toggle('on', !!nodes[n].checked);
        }
        var radios = mask.querySelectorAll('[data-transfer-choice]');
        for (var r = 0; r < radios.length; r++) {
          var rk = radios[r].getAttribute('data-transfer-choice');
          var rl = radios[r].closest('.wbs-transfer-choice');
          if (rl) rl.classList.toggle('selected', radios[r].checked);
          if (radios[r].checked) values[rk] = radios[r].value;
        }
        return values;
      }
      function syncSelection() {
        var checks = mask.querySelectorAll('[data-transfer-id]');
        for (var c = 0; c < checks.length; c++) {
          var id = checks[c].getAttribute('data-transfer-id');
          checks[c].checked = !!selected[id];
          checks[c].closest('.wbs-transfer-option').classList.toggle('selected', !!selected[id]);
        }
        var toggle = mask.querySelector('#wbs-transfer-toggle');
        if (toggle) toggle.textContent = selectedIds().length === items.length ? '取消全选' : '全选';
      }
      var optionChecks = mask.querySelectorAll('[data-transfer-id]');
      for (var oi = 0; oi < optionChecks.length; oi++) {
        optionChecks[oi].addEventListener('change', function () {
          selected[this.getAttribute('data-transfer-id')] = !!this.checked;
          syncSelection();
        });
      }
      // 密码开关与格式联动：旧版格式（forcePassword）必须设密码，开关锁定为开。
      var passwordToggle = mask.querySelector('#wbs-transfer-password-toggle');
      var passwordSub = mask.querySelector('#wbs-transfer-password-sub');
      var passwordWrap = mask.querySelector('#wbs-transfer-password-wrap');
      var passwordForced = false;
      function passwordInUse() {
        if (passwordHidden) return false;
        if (!passwordOptional) return requirePassword;
        return passwordForced || !!(passwordToggle && passwordToggle.checked);
      }
      function syncPassword() {
        if (passwordHidden) return; // 无密码备份：输入框整块不出现
        if (!passwordOptional) return; // 必填或可留空：密码框常显，不参与折叠
        var on = passwordInUse();
        if (passwordWrap) passwordWrap.hidden = !on;
        if (passwordToggle) {
          passwordToggle.checked = on;
          passwordToggle.disabled = passwordForced;
        }
        if (passwordSub) passwordSub.textContent = passwordForced
          ? '兼容旧版要求设置密码'
          : (on ? '导入时需要输入此密码' : '不设密码 拿到文件即可导入');
      }
      function syncChoicePolicy() {
        var values = switchValues();
        passwordForced = false;
        if (passwordOptional && choiceGroup) {
          var current = String(values[choiceGroup.id] || '');
          for (var pi = 0; pi < choiceGroup.options.length; pi++) {
            if (String(choiceGroup.options[pi].value) === current && choiceGroup.options[pi].forcePassword) passwordForced = true;
          }
        }
        syncPassword();
      }
      if (passwordToggle) passwordToggle.addEventListener('change', function () {
        syncPassword();
        if (passwordInUse() && input && !input.disabled) setBuildTimeout(function () { input.focus(); }, 0);
      });
      // 格式二选一：切换时把选中底色挪过去（radio 已经互斥），并更新密码是否必须。
      var choiceRadios = mask.querySelectorAll('[data-transfer-choice]');
      for (var ric = 0; ric < choiceRadios.length; ric++) {
        choiceRadios[ric].addEventListener('change', function () { syncChoicePolicy(); });
      }
      syncChoicePolicy();
      var toggle = mask.querySelector('#wbs-transfer-toggle');
      if (toggle) toggle.addEventListener('click', function () {
        var selectAll = selectedIds().length !== items.length;
        for (var t = 0; t < items.length; t++) selected[String(items[t].id)] = selectAll;
        syncSelection();
      });
      mask.querySelector('#wbs-transfer-cancel').addEventListener('click', close);
      mask.addEventListener('click', function (ev) { if (ev.target === mask) close(); });
      confirm.addEventListener('click', function () {
        if (completed) {
          if (!completeAction) {
            close();
            return;
          }
          if (completeAction.running) return;
          completeAction.running = true;
          confirm.disabled = true;
          confirm.textContent = completeAction.busyLabel || '处理中';
          Promise.resolve().then(function () { return completeAction.callback(); }).then(function () {
            completeAction = null;
            confirm.disabled = false;
            confirm.textContent = options.successDoneLabel || '关闭';
            error.className = 'wbs-password-error wbs-password-success';
            error.textContent = successText + '\n页面刷新成功';
          }).catch(function (err) {
            completeAction.running = false;
            confirm.disabled = false;
            confirm.textContent = completeAction.label || '刷新页面';
            error.className = 'wbs-password-error';
            error.textContent = successText + '\n页面刷新失败 ' + ((err && err.message) || String(err || '未知原因'));
          });
          return;
        }
        var value = input.value;
        if (items.length && !selectedIds().length) {
          error.textContent = '请至少选择一项';
          return;
        }
        var needPassword = passwordInUse();
        if (needPassword && !String(value || '').trim()) {
          error.textContent = '密码不能为空';
          input.focus();
          return;
        }
        if (!needPassword && passwordOptional) value = '';
        error.textContent = '';
        confirm.disabled = true;
        confirm.textContent = options.busyText || '处理中';
        Promise.resolve().then(function () {
          return options.onConfirm(value, selectedIds(), switchValues());
        }).then(function (result) {
          if (!options.keepOpenOnSuccess) {
            close();
            return;
          }
          completed = true;
          successText = typeof options.successMessage === 'function'
            ? options.successMessage(result)
            : (options.successMessage || '操作成功');
          input.disabled = true;
          if (passwordToggle) passwordToggle.disabled = true;
          if (cancelButton) cancelButton.style.display = 'none';
          error.className = 'wbs-password-error wbs-password-success';
          error.textContent = successText;
          var configuredAction = typeof options.successAction === 'function'
            ? options.successAction(result)
            : options.successAction;
          if (configuredAction && typeof configuredAction.callback === 'function') {
            completeAction = {
              callback: configuredAction.callback,
              label: configuredAction.label || '刷新页面',
              busyLabel: configuredAction.busyLabel || '处理中',
              running: false,
            };
            confirm.textContent = completeAction.label;
          } else {
            confirm.textContent = options.successDoneLabel || '关闭';
          }
          confirm.disabled = false;
        }).catch(function (err) {
          if (options.closeOnError) {
            completed = true;
            input.disabled = true;
            if (cancelButton) cancelButton.style.display = 'none';
            completeAction = null;
            error.className = 'wbs-password-error';
            error.textContent = (err && err.message) || String(err || '操作失败');
            confirm.disabled = false;
            confirm.textContent = options.errorDoneLabel || '关闭';
            return;
          }
          error.className = 'wbs-password-error';
          error.textContent = (err && err.message) || String(err || '操作失败');
          confirm.disabled = false;
          confirm.textContent = options.confirmText || '确定';
          input.disabled = passwordHidden;
          syncPassword();
          if (passwordHidden) confirm.focus(); else input.focus();
        });
      });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') confirm.click();
        if (ev.key === 'Escape') close();
      });
      // 没设密码时焦点落在第一个开关，避免对着收起的输入框。
      setBuildTimeout(function () {
        if (passwordHidden) confirm.focus();
        else if (passwordOptional && !passwordInUse() && passwordToggle) passwordToggle.focus();
        else input.focus();
      }, 0);
    }

    function downloadTransfer(result, fallbackName) {
      var content = result.content;
      if (result.encoding === 'base64') {
        var binary = atob(content);
        content = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) content[i] = binary.charCodeAt(i);
      }
      var blob = new Blob([content], { type: result.mimeType || 'application/json' });
      var url = URL.createObjectURL(blob);
      var anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename || fallbackName;
      document.body.appendChild(anchor);
      anchor.click();
      setTimeout(function () { document.body.removeChild(anchor); URL.revokeObjectURL(url); }, 300);
    }

    function readTransferFile(file) {
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(String(reader.result || '')); };
        reader.onerror = function () { reject(new Error('读取文件失败')); };
        reader.readAsText(file);
      });
    }

    function copyPlainText(text) {
      text = String(text);
      function copyWithSelection() {
        return new Promise(function (resolve, reject) {
          var previousFocus = document.activeElement;
          var textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'fixed';
          textarea.style.left = '-9999px';
          textarea.style.top = '0';
          textarea.style.opacity = '0';
          var copied = false;
          try {
            document.body.appendChild(textarea);
            textarea.select();
            copied = document.execCommand('copy');
          } catch (_) {
          } finally {
            textarea.remove();
            if (previousFocus && typeof previousFocus.focus === 'function') {
              try { previousFocus.focus({ preventScroll: true }); } catch (_) {}
            }
          }
          if (copied) resolve(); else reject(new Error('复制失败'));
        });
      }
      // Electron may expose the Clipboard API while denying write permission.
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return Promise.resolve(navigator.clipboard.writeText(text)).catch(copyWithSelection);
        }
      } catch (_) {}
      return copyWithSelection();
    }

    // 可放心多设备同步的本地偏好：只导出白名单字段，不含任何登录凭据。
    function readAccountExportPreferences() {
      var prefs = {};
      try { if (typeof WBS_LANGUAGE === 'string') prefs.language = WBS_LANGUAGE === 'en' ? 'en' : 'zh'; } catch (_) {}
      try { if (typeof accountMaskOn === 'function') prefs.accountMask = !!accountMaskOn(); } catch (_) {}
      try { if (typeof accountNoteHoverEnabled === 'function') prefs.accountNoteHover = !!accountNoteHoverEnabled(); } catch (_) {}
      try { if (typeof growthPlanHoverEnabled === 'function') prefs.growthPlanHover = !!growthPlanHoverEnabled(); } catch (_) {}
      try { if (typeof creditDetailHoverEnabled === 'function') prefs.creditDetailHover = !!creditDetailHoverEnabled(); } catch (_) {}
      try { if (typeof tokenDetailHoverEnabled === 'function') prefs.tokenDetailHover = !!tokenDetailHoverEnabled(); } catch (_) {}
      return prefs;
    }

    function applyImportedSyncPreferences(prefs) {
      if (!prefs || typeof prefs !== 'object') return;
      if (prefs.language === 'zh' || prefs.language === 'en') {
        try { if (typeof setLanguage === 'function') setLanguage(prefs.language); } catch (_) {}
      }
      if (typeof prefs.accountMask === 'boolean') {
        try { state.mask = prefs.accountMask; } catch (_) {}
        try { localStorage.setItem(WBS_ACCOUNT_MASK_KEY, prefs.accountMask ? '1' : '0'); } catch (_) {}
        try { if (typeof applyAccountMask === 'function') applyAccountMask(); } catch (_) {}
      }
      if (typeof prefs.accountNoteHover === 'boolean') {
        try { localStorage.setItem(WBS_ACCOUNT_NOTE_HOVER_KEY, prefs.accountNoteHover ? '1' : '0'); } catch (_) {}
      }
      if (typeof prefs.growthPlanHover === 'boolean') {
        try { localStorage.setItem(WBS_GROWTH_PLAN_HOVER_KEY, prefs.growthPlanHover ? '1' : '0'); } catch (_) {}
      }
      if (typeof prefs.creditDetailHover === 'boolean') {
        try { localStorage.setItem(WBS_CREDIT_DETAIL_HOVER_KEY, prefs.creditDetailHover ? '1' : '0'); } catch (_) {}
      }
      if (typeof prefs.tokenDetailHover === 'boolean') {
        try { localStorage.setItem(WBS_TOKEN_DETAIL_HOVER_KEY, prefs.tokenDetailHover ? '1' : '0'); } catch (_) {}
      }
      try { if (typeof applyAccountNoteHoverState === 'function') applyAccountNoteHoverState(); } catch (_) {}
      try { if (typeof applyTokenHoverState === 'function') applyTokenHoverState(); } catch (_) {}
      if (prefs.tokenDetailHover === false) {
        try { if (typeof hideTokenTooltip === 'function') hideTokenTooltip(); } catch (_) {}
      }
    }

    // 导出账号弹窗：账号导出专用的极简布局（方案 A）
    // 顶部胶囊分段切换迁移导出 / 导出设置，选中态 1:1 对齐会话页 .wbs-sess-row
    // 文案零标点空格分隔；自动化任务开关仅在导出设置态出现；密码必填
    function accountExportScopeCopy(scope) {
      return scope === 'settings'
        ? { l1: '不含登录凭据 可多设备导入 不改变登录状态', l2: '包含备注 排序 主账号 签到与续期 脱敏及外观偏好 不含共享池开启', warn: false }
        : { l1: '包含登录凭据 适合换电脑或重装系统', l2: '多设备请各自官方登录 不要共用迁移文件 导入后请在旧设备停用', warn: true };
    }
    var accountExportEyeSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
    var accountExportEyeOffSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
    function accountExportHtml(options, state) {
      var items = Array.isArray(options.items) ? options.items : [];
      var isSettings = state.scope === 'settings';
      var copy = accountExportScopeCopy(state.scope);
      var count = 0;
      var rowsHtml = '';
      for (var i = 0; i < items.length; i++) {
        var item = items[i] || {};
        var id = String(item.id);
        var on = !!state.selected[id];
        if (on) count++;
        rowsHtml += '<label class="wbs-acctx-row">' +
          '<span class="wbs-acctx-phone">' + esc(item.phone || '') + '</span>' +
          (item.note ? '<span class="wbs-acctx-note">' + esc(item.note) + '</span>' : '') +
          '<input class="wbs-acctx-check" type="checkbox" data-acctx-id="' + escAttr(id) + '"' + (on ? ' checked' : '') + '>' +
        '</label>';
      }
      var allOn = items.length > 0 && count === items.length;
      var l2Html = copy.warn
        ? '<span class="wbs-acctx-warn">多设备请各自官方登录</span> <span>不要共用迁移文件 导入后请在旧设备停用</span>'
        : '<span>' + esc(copy.l2) + '</span>';
      var taskCount = Number(options.automationCount) || 0;
      var pwTr = function (value) { return wbsTranslateString(value, WBS_LANGUAGE); };
      return '<div class="wbs-acctx-modal wbs-password-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-acctx-title">' +
        '<div class="wbs-acctx-head">' +
          '<div class="wbs-acctx-title" id="wbs-acctx-title">导出账号</div>' +
          '<button class="wbs-acctx-close" type="button" aria-label="关闭" data-acctx-close="1">' +
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="wbs-acctx-seg" role="tablist">' +
          '<button class="wbs-acctx-segbtn' + (isSettings ? '' : ' on') + '" type="button" role="tab" aria-selected="' + (!isSettings ? 'true' : 'false') + '" data-acctx-scope="migration">迁移导出</button>' +
          '<button class="wbs-acctx-segbtn' + (isSettings ? ' on' : '') + '" type="button" role="tab" aria-selected="' + (isSettings ? 'true' : 'false') + '" data-acctx-scope="settings">导出设置</button>' +
        '</div>' +
        '<div class="wbs-acctx-copy">' +
          '<div class="wbs-acctx-l1" id="wbs-acctx-l1">' + esc(copy.l1) + '</div>' +
          '<div class="wbs-acctx-l2" id="wbs-acctx-l2">' + l2Html + '</div>' +
        '</div>' +
        '<div class="wbs-acctx-section">' +
          '<div class="wbs-acctx-labelrow">' +
            '<span class="wbs-acctx-label">选择账号</span>' +
            '<div class="wbs-acctx-meta"><span id="wbs-acctx-selected">' + pwTr('已选 {n}').replace('{n}', String(count)) + '</span>' +
              '<label class="wbs-acctx-all"><span>全选</span><input class="wbs-acctx-allcheck" type="checkbox" id="wbs-acctx-allcheck"' + (allOn ? ' checked' : '') + '></label>' +
            '</div>' +
          '</div>' +
          '<div class="wbs-acctx-list">' + rowsHtml + '</div>' +
        '</div>' +
        '<div class="wbs-acctx-setting"' + (isSettings ? '' : ' hidden') + ' id="wbs-acctx-setting">' +
          '<div class="wbs-acctx-settingcopy">' +
            '<div class="wbs-acctx-settingtitle">附带自动化任务</div>' +
            '<div class="wbs-acctx-settinginfo">' + (taskCount > 0
              ? pwTr('含 {n} 个自建任务 导入后默认停用').replace('{n}', String(taskCount))
              : '本机没有可导出的自动化任务') + '</div>' +
          '</div>' +
          '<label class="wbs-switch"><input type="checkbox" id="wbs-acctx-taskswitch"' + (taskCount > 0 ? ' checked' : ' disabled') + '><span class="wbs-switch-slider"></span></label>' +
        '</div>' +
        '<div class="wbs-acctx-section">' +
          '<div class="wbs-acctx-labelrow">' +
            '<span class="wbs-acctx-label">导出密码</span>' +
            '<span class="wbs-acctx-meta">密码无法找回 请妥善保存</span>' +
          '</div>' +
          '<div class="wbs-acctx-pwwrap">' +
            '<input class="wbs-acctx-pwinput" id="wbs-acctx-pw" type="' + (state.pwVisible ? 'text' : 'password') + '" autocomplete="new-password" aria-label="密码" placeholder="设置导出密码"' + (state.pwError ? ' data-err="1"' : '') + '>' +
            '<button class="wbs-acctx-eye" type="button" id="wbs-acctx-eye" aria-label="' + (state.pwVisible ? '隐藏密码' : '显示密码') + '">' +
              (state.pwVisible ? accountExportEyeOffSvg : accountExportEyeSvg) +
            '</button>' +
          '</div>' +
          '<div class="wbs-acctx-pwerr" id="wbs-acctx-pwerr"' + (state.pwError ? '' : ' hidden') + '>' + esc(state.pwError || '') + '</div>' +
        '</div>' +
        '<div class="wbs-acctx-actions">' +
          '<span class="wbs-acctx-footmeta">加密导出 保存至下载目录</span>' +
          '<div class="wbs-acctx-btns">' +
            '<button class="wbs-acctx-btn" type="button" data-acctx-close="1">取消</button>' +
            '<button class="wbs-acctx-btn primary" type="button" id="wbs-acctx-confirm"' + (count === 0 ? ' disabled' : '') + '>' + pwTr('导出 ({n})').replace('{n}', String(count)) + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }
    function openAccountExportModal(options) {
      options = options || {};
      var items = Array.isArray(options.items) ? options.items : [];
      closeSecureTransferModal(panel && panel.querySelector('#wbs-account-export-modal'));
      var state = { scope: 'migration', selected: {}, pwVisible: false, pwError: '' };
      for (var i = 0; i < items.length; i++) state.selected[String(items[i].id)] = true;
      var mask = document.createElement('div');
      mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
      mask.id = 'wbs-account-export-modal';
      mask.innerHTML = accountExportHtml(options, state);
      (panel || root).appendChild(mask);
      applyI18n(mask);
      var confirm = mask.querySelector('#wbs-acctx-confirm');
      var pwInput = mask.querySelector('#wbs-acctx-pw');
      var close = function () { closeSecureTransferModal(mask); };
      var completed = false;
      function selectedIds() { return Object.keys(state.selected).filter(function (id) { return state.selected[id]; }); }
      function selectedCount() { return selectedIds().length; }
      function syncSelection() {
        var selectedEl = mask.querySelector('#wbs-acctx-selected');
        var allCheck = mask.querySelector('#wbs-acctx-allcheck');
        var count = selectedCount();
        if (selectedEl) selectedEl.textContent = wbsTranslateString('已选 {n}', WBS_LANGUAGE).replace('{n}', String(count));
        if (allCheck) {
          allCheck.checked = items.length > 0 && count === items.length;
          allCheck.indeterminate = count > 0 && count < items.length;
        }
        if (confirm) {
          confirm.disabled = count === 0 || completed;
          confirm.textContent = wbsTranslateString('导出 ({n})', WBS_LANGUAGE).replace('{n}', String(count));
        }
      }
      function syncScope() {
        var isSettings = state.scope === 'settings';
        var copy = accountExportScopeCopy(state.scope);
        var l1 = mask.querySelector('#wbs-acctx-l1');
        var l2 = mask.querySelector('#wbs-acctx-l2');
        var setting = mask.querySelector('#wbs-acctx-setting');
        if (l1) l1.textContent = copy.l1;
        if (l2) {
          if (copy.warn) {
            l2.innerHTML = '<span class="wbs-acctx-warn">多设备请各自官方登录</span> <span>不要共用迁移文件 导入后请在旧设备停用</span>';
          } else {
            l2.innerHTML = '<span>' + esc(copy.l2) + '</span>';
          }
        }
        if (setting) setting.hidden = !isSettings;
        var segBtns = mask.querySelectorAll('[data-acctx-scope]');
        for (var s = 0; s < segBtns.length; s++) {
          var on = segBtns[s].getAttribute('data-acctx-scope') === state.scope;
          segBtns[s].classList.toggle('on', on);
          segBtns[s].setAttribute('aria-selected', on ? 'true' : 'false');
        }
        applyI18n(mask);
      }
      var segBtns = mask.querySelectorAll('[data-acctx-scope]');
      for (var sb = 0; sb < segBtns.length; sb++) {
        segBtns[sb].addEventListener('click', function () {
          state.scope = this.getAttribute('data-acctx-scope');
          syncScope();
        });
      }
      var checks = mask.querySelectorAll('[data-acctx-id]');
      for (var c = 0; c < checks.length; c++) {
        checks[c].addEventListener('change', function () {
          state.selected[this.getAttribute('data-acctx-id')] = !!this.checked;
          syncSelection();
        });
      }
      var allCheck = mask.querySelector('#wbs-acctx-allcheck');
      if (allCheck) allCheck.addEventListener('change', function () {
        var selectAll = !!this.checked;
        for (var k = 0; k < items.length; k++) state.selected[String(items[k].id)] = selectAll;
        var rowChecks = mask.querySelectorAll('[data-acctx-id]');
        for (var r = 0; r < rowChecks.length; r++) rowChecks[r].checked = selectAll;
        syncSelection();
      });
      var taskSwitch = mask.querySelector('#wbs-acctx-taskswitch');
      var eyeBtn = mask.querySelector('#wbs-acctx-eye');
      if (eyeBtn) eyeBtn.addEventListener('click', function () {
        state.pwVisible = !state.pwVisible;
        pwInput.type = state.pwVisible ? 'text' : 'password';
        eyeBtn.innerHTML = state.pwVisible ? accountExportEyeOffSvg : accountExportEyeSvg;
        eyeBtn.setAttribute('aria-label', state.pwVisible ? '隐藏密码' : '显示密码');
        applyI18n(eyeBtn);
        pwInput.focus();
      });
      pwInput.addEventListener('input', function () {
        if (state.pwError) {
          state.pwError = '';
          var errEl = mask.querySelector('#wbs-acctx-pwerr');
          if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
          pwInput.removeAttribute('data-err');
        }
      });
      pwInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') confirm.click();
        if (ev.key === 'Escape') close();
      });
      mask.addEventListener('click', function (ev) { if (ev.target === mask) close(); });
      var closeBtns = mask.querySelectorAll('[data-acctx-close]');
      for (var b = 0; b < closeBtns.length; b++) closeBtns[b].addEventListener('click', close);
      syncSelection();
      setBuildTimeout(function () { pwInput.focus(); }, 0);
      confirm.addEventListener('click', function () {
        if (completed) { close(); return; }
        var count = selectedCount();
        if (!count) return;
        var value = String(pwInput.value || '').trim();
        if (!value) {
          state.pwError = '请输入导出密码';
          var errEl = mask.querySelector('#wbs-acctx-pwerr');
          if (errEl) { errEl.hidden = false; errEl.textContent = state.pwError; }
          pwInput.setAttribute('data-err', '1');
          applyI18n(errEl);
          pwInput.focus();
          return;
        }
        var errEl = mask.querySelector('#wbs-acctx-pwerr');
        if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
        pwInput.removeAttribute('data-err');
        var extras = {
          scope: state.scope,
          includeAutomations: state.scope === 'settings' && !!(taskSwitch && taskSwitch.checked),
        };
        completed = true;
        confirm.disabled = true;
        confirm.textContent = wbsTranslateString('处理中', WBS_LANGUAGE);
        Promise.resolve().then(function () {
          return options.onConfirm(value, selectedIds(), extras);
        }).then(function () {
          close();
        }).catch(function (err) {
          completed = false;
          confirm.disabled = false;
          confirm.textContent = wbsTranslateString('导出 ({n})', WBS_LANGUAGE).replace('{n}', String(selectedCount()));
          if (errEl) { errEl.hidden = false; errEl.textContent = (err && err.message) || String(err || '导出失败'); applyI18n(errEl); }
        });
      });
    }

    // 导出账号：密码必填，daemon 使用随机 salt 加密后触发浏览器下载。
    // 多选行只展示手机号与备注，与账号页/会话页保持一致；脱敏开启时按账号规则脱敏。
    // 导出设置可选附带本机自建自动化任务，弹窗里显示任务数量。
    function onExportAccounts() {
      var masked = accountMaskOn();
      var items = state.accounts.map(function (account) {
        var local = localAccountByUid(account.uid) || {};
        var note = String(account.note || '').trim();
        var phone = String(account.phone || local.phone || '').trim();
        if (masked) {
          if (note) note = maskAccountLabel(note);
          if (phone) phone = looksOfficiallyMasked(phone) ? phone : maskAccountId(phone);
        }
        if (!note && !phone) note = resolveAccountLabel(account, '');
        return { id: account.uid, note: note, phone: phone };
      });
      if (!items.length) { toast('没有可导出的账号备份', true, root); return; }
      function openModal(automationCount) {
        openAccountExportModal({
          items: items,
          automationCount: automationCount,
          onConfirm: function (password, uids, extras) {
            var scope = extras && extras.scope === 'settings' ? 'settings' : 'migration';
            var includeAutomations = scope === 'settings' && !!(extras && extras.includeAutomations);
            var body = { password: password, uids: uids, mode: scope };
            if (scope === 'settings') {
              body.preferences = readAccountExportPreferences();
              body.includeAutomations = includeAutomations;
            }
            return api('/api/accounts/export', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }).then(function (r) {
              downloadTransfer(r, scope === 'settings' ? 'WorkDaddy-account-settings.json' : 'WorkDaddy-accounts.json');
              if (scope === 'settings') {
                var exportedAutomations = Number(r.automations) || 0;
                toast(exportedAutomations > 0
                  ? '已导出 ' + r.count + ' 个账号设置 含 ' + exportedAutomations + ' 个自动化任务 已加密'
                  : '已导出 ' + r.count + ' 个账号设置 已加密', false, root);
              } else {
                toast('已导出 ' + r.count + ' 个账号 已加密', false, root);
              }
            });
          },
        });
      }
      api('/api/automations').then(function (result) {
        var tasks = result && Array.isArray(result.tasks) ? result.tasks : [];
        var count = tasks.filter(function (task) { return task && task.builtinManaged !== true; }).length;
        openModal(count);
      }).catch(function () { openModal(0); });
    }

    function settingsImportNoteLabel(detail) {
      var uid = String(detail && detail.uid || '');
      var label = uid;
      try {
        label = resolveAccountLabel({ nickname: detail && detail.nickname, phone: detail && detail.phone }, uid);
      } catch (_) { label = uid; }
      try {
        if (typeof accountMaskOn === 'function' && accountMaskOn()) label = maskAccountLabel(label);
      } catch (_) {}
      return label || uid;
    }

    function settingsImportSettingLabel(key) {
      if (key === 'tokenRefreshAdvanceDays') return '自动续期';
      if (key === 'backgroundMaskOpacity') return '背景蒙版透明度';
      if (key === 'backgroundBlur') return '背景模糊';
      if (key === 'accountOrder') return '账号排序';
      if (key === 'primaryUid') return '主账号';
      if (key === 'checkinAutomationEnabled') return '签到自动化';
      if (key === 'sharedPoolEnabled') return '共享会话池';
      if (key === 'themeId') return '主题外观';
      if (key === 'automations') return '自动化任务';
      return String(key || '');
    }

    function settingsImportSettingValue(item) {
      if (!item || !item.key) return '';
      var value = item.value;
      if (item.key === 'tokenRefreshAdvanceDays') return '提前 ' + value + ' 天';
      if (item.key === 'backgroundMaskOpacity') return '透明度 ' + Math.round(Number(value) * 100) + '%';
      if (item.key === 'backgroundBlur') return '强度 ' + Math.round(Number(value) * 100) + '%';
      if (item.key === 'accountOrder') {
        var order = value && typeof value === 'object' ? value : {};
        var count = Number(order.count) || 0;
        return order.mode === 'fixed' ? '固定排序 含 ' + count + ' 个账号' : '到期时间排序 含 ' + count + ' 个账号';
      }
      if (item.key === 'primaryUid') {
        var local = null;
        try {
          local = state.accounts.filter(function (account) { return String(account.uid) === String(value); })[0] || null;
        } catch (_) {}
        var name = local ? settingsImportNoteLabel({ uid: value, nickname: local.nickname, phone: local.phone }) : String(value || '');
        return item.pending ? name + ' 待匹配 登录或迁入后套用' : name;
      }
      if (item.key === 'checkinAutomationEnabled') return value ? '开启' : '关闭';
      if (item.key === 'sharedPoolEnabled') return value ? '开启' + (item.manual ? ' 需在会话页手动开启' : '') : '关闭';
      if (item.key === 'themeId') {
        try { if (typeof themeDisplayName === 'function') return themeDisplayName(value); } catch (_) {}
        return String(value || '');
      }
      if (item.key === 'automations') return '含 ' + (Number(value && value.count) || 0) + ' 个任务 导入后默认停用';
      return String(value == null ? '' : value);
    }

    function settingsImportPreviewHtml(preview) {
      var notes = preview && preview.notes && typeof preview.notes === 'object' ? preview.notes : {};
      var details = Array.isArray(notes.details) ? notes.details : [];
      var html = '';
      var summary = '';
      [['create', '新增'], ['overwrite', '覆盖'], ['unchanged', '保持不变'], ['pending', '待匹配'], ['skipped', '跳过']].forEach(function (pair) {
        var count = Number(notes[pair[0]]) || 0;
        if (count > 0) summary += '<span>' + esc(pair[1] + ' ' + count + ' 个') + '</span>';
      });
      if (summary) html += '<div class="wbs-account-settings-section">账号备注变更</div><div class="wbs-settings-import-summary">' + summary + '</div>';
      if (details.length) {
        html += '<div class="wbs-settings-import-list">';
        details.forEach(function (detail) {
          if (!detail || typeof detail !== 'object') return;
          var action = String(detail.action || '');
          var tag = action === 'overwrite' ? '覆盖备注' : action === 'create' ? '新增备注' : action === 'unchanged' ? '保持不变' : action === 'keep' ? '保留本机' : action === 'pending' ? '待匹配' : '跳过';
          var before = String(detail.before || '') || '无备注';
          var after = String(detail.after || '') || '无备注';
          var valueHtml = '';
          if (action === 'overwrite') {
            valueHtml = '<span class="wbs-settings-import-diff"><span class="wbs-settings-import-old">' + esc(before) + '</span><span>→</span><span>' + esc(after) + '</span></span>';
          } else if (action === 'create' || action === 'pending') {
            valueHtml = '<span>' + esc(after) + '</span>';
          } else if (action === 'keep' || action === 'unchanged') {
            valueHtml = '<span>' + esc(before) + '</span>';
          } else {
            valueHtml = '<span>' + esc('本机没有该账号') + '</span>';
          }
          html += '<div class="wbs-settings-import-row"><span>' + esc(settingsImportNoteLabel(detail)) + '</span>' +
            '<span class="wbs-settings-import-value">' + valueHtml + '</span><span class="wbs-settings-import-tag">' + esc(tag) + '</span></div>';
        });
        html += '</div>';
      }
      if (Number(notes.conflicts) > 0) {
        html += '<div class="wbs-account-settings-section">已存在备注</div>' +
          '<div class="wbs-settings-import-policy" role="radiogroup" aria-label="已存在备注处理">' +
          '<label><input type="radio" name="wbs-settings-note-policy" value="overwrite" checked><span>用文件覆盖</span></label>' +
          '<label><input type="radio" name="wbs-settings-note-policy" value="keep"><span>保留本机</span></label></div>';
      }
      var plan = Array.isArray(preview && preview.settingsPlan) ? preview.settingsPlan : [];
      if (plan.length) {
        html += '<div class="wbs-account-settings-section">通用设置</div><div class="wbs-settings-import-list">';
        plan.forEach(function (item) {
          html += '<div class="wbs-settings-import-row"><span>' + esc(settingsImportSettingLabel(item && item.key)) + '</span>' +
            '<span class="wbs-settings-import-value">' + esc(settingsImportSettingValue(item)) + '</span></div>';
        });
        html += '</div>';
      } else {
        html += '<div class="wbs-account-settings-section">通用设置</div><div class="wbs-settings-import-summary"><span>没有通用设置需要应用</span></div>';
      }
      return html;
    }

    // 导入设置预览：先展示备注新增/覆盖/跳过与通用设置清单，确认后再真正写入。
    function openSettingsImportPreview(preview, onConfirm) {
      var existing = root.querySelector('#wbs-settings-import-preview');
      if (existing) existing.remove();
      var previousFocus = document.activeElement;
      var mask = document.createElement('div');
      mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
      mask.id = 'wbs-settings-import-preview';
      mask.innerHTML = '<div class="wbs-modal wbs-settings-import-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-settings-import-preview-title">' +
        '<div class="wbs-modal-title" id="wbs-settings-import-preview-title">确认导入设置</div>' +
        '<div class="wbs-settings-import-body">' + settingsImportPreviewHtml(preview) + '</div>' +
        '<div class="wbs-password-error" role="alert"></div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" data-settings-import-cancel>取消</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" data-settings-import-confirm>确认导入</button></div></div>';
      (panel || root).appendChild(mask);
      applyI18n(mask);
      var confirm = mask.querySelector('[data-settings-import-confirm]');
      var cancel = mask.querySelector('[data-settings-import-cancel]');
      var error = mask.querySelector('[role="alert"]');
      var busy = false;
      function close() {
        if (busy) return;
        mask.remove();
        if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      }
      cancel.addEventListener('click', close);
      mask.addEventListener('click', function (ev) { if (ev.target === mask) close(); });
      mask.addEventListener('keydown', function (ev) {
        ev.stopPropagation();
        if (ev.key === 'Escape') { ev.preventDefault(); close(); }
      });
      confirm.addEventListener('click', function () {
        if (busy) return;
        var selected = mask.querySelector('input[name="wbs-settings-note-policy"]:checked');
        var policy = selected && selected.value === 'keep' ? 'keep-local' : 'overwrite';
        busy = true;
        confirm.disabled = true;
        cancel.disabled = true;
        error.textContent = '';
        Promise.resolve().then(function () { return onConfirm(policy); }).then(function () {
          busy = false;
          close();
        }).catch(function (err) {
          busy = false;
          confirm.disabled = false;
          cancel.disabled = false;
          error.className = 'wbs-password-error';
          error.textContent = (err && err.message) || String(err || '导入失败');
        });
      });
      setBuildTimeout(function () { confirm.focus(); }, 0);
    }

    function settingsImportResultHtml(result) {
      var summary = '';
      if (Number(result && result.count) > 0) summary += '<span>' + esc('已应用备注 ' + result.count + ' 个') + '</span>';
      if (Number(result && result.kept) > 0) summary += '<span>' + esc('保留本机备注 ' + result.kept + ' 个') + '</span>';
      if (Number(result && result.pending) > 0) summary += '<span>' + esc('待匹配备注 ' + result.pending + ' 个') + '</span>';
      if (Number(result && result.automationsImported) > 0) summary += '<span>' + esc('自动化任务导入 ' + result.automationsImported + ' 个') + '</span>';
      if (Number(result && result.automationsSkipped) > 0) summary += '<span>' + esc('自动化任务跳过 ' + result.automationsSkipped + ' 个') + '</span>';
      if (Number(result && result.automationsInvalid) > 0) summary += '<span>' + esc('自动化任务无效 ' + result.automationsInvalid + ' 个') + '</span>';
      var html = summary ? '<div class="wbs-settings-import-summary">' + summary + '</div>' : '';
      var results = Array.isArray(result && result.settingResults) ? result.settingResults : [];
      var rows = '';
      results.forEach(function (item) {
        if (!item || !item.key) return;
        var failed = item.ok === false;
        var value = failed ? '写入失败 ' + String(item.error || '') : (item.skipped ? '已跳过' : '已应用');
        rows += '<div class="wbs-settings-import-row' + (failed ? ' is-warn' : '') + '"><span>' + esc(settingsImportSettingLabel(item.key)) + '</span>' +
          '<span class="wbs-settings-import-value">' + esc(value) + '</span></div>';
      });
      if (rows) html += '<div class="wbs-account-settings-section">通用设置</div><div class="wbs-settings-import-list">' + rows + '</div>';
      return html;
    }

    // 导入设置出现写入失败时列出逐项结果，失败项标红并带原因。
    function openSettingsImportResultModal(result) {
      var existing = root.querySelector('#wbs-settings-import-result');
      if (existing) existing.remove();
      var failures = Array.isArray(result && result.settingFailures) ? result.settingFailures : [];
      var mask = document.createElement('div');
      mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
      mask.id = 'wbs-settings-import-result';
      mask.innerHTML = '<div class="wbs-modal wbs-settings-import-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-settings-import-result-title">' +
        '<div class="wbs-modal-title" id="wbs-settings-import-result-title">' + (failures.length ? '导入设置部分失败' : '导入设置完成') + '</div>' +
        '<div class="wbs-settings-import-body">' + settingsImportResultHtml(result) + '</div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn wbs-modal-ok" type="button" data-settings-import-result-close>关闭</button></div></div>';
      (panel || root).appendChild(mask);
      applyI18n(mask);
      var close = function () { mask.remove(); };
      mask.querySelector('[data-settings-import-result-close]').addEventListener('click', close);
      mask.addEventListener('click', function (ev) { if (ev.target === mask) close(); });
      mask.addEventListener('keydown', function (ev) { ev.stopPropagation(); if (ev.key === 'Escape') { ev.preventDefault(); close(); } });
    }

    // 导入账号：读文件后输入密码；空密码仅对历史 workdaddy 格式有效。
    // 外层信封的 exportType 决定导入登录凭据还是合并账号备注与通用设置。
    function onImportFile(ev) {
      var file = ev.target && ev.target.files && ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      readTransferFile(file).then(function (content) {
        var settingsImport = false;
        try {
          var envelope = JSON.parse(content);
          settingsImport = !!(envelope && envelope.exportType === 'account-settings');
        } catch (_) {}
        function runSettingsImport(password, notePolicy) {
          return api('/api/accounts/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: content, password: password, format: accountImportMode, notePolicy: notePolicy }),
          }).then(function (r) {
            applyImportedSyncPreferences(r.preferences);
            var failures = Array.isArray(r.settingFailures) ? r.settingFailures : [];
            var settingsCount = Number(r.settingsApplied) || 0;
            var automationCount = Number(r.automationsImported) || 0;
            var keptCount = Number(r.kept) || 0;
            if (failures.length) {
              var failLines = ['已应用 ' + r.count + ' 个账号设置'];
              if (settingsCount > 0) failLines.push('设置项 ' + settingsCount + ' 项已应用');
              failLines.push('设置项 ' + failures.length + ' 项失败');
              toast(failLines.join('\n'), true, root);
              openSettingsImportResultModal(r);
            } else {
              var lines = ['已应用 ' + r.count + ' 个账号设置'];
              if (r.pending) lines.push('待匹配 ' + r.pending + ' 个账号 登录后自动套用');
              else if (r.sharedPoolNeedsManual) lines.push('共享会话池需在会话页手动开启');
              if (settingsCount > 0) lines.push('设置项 ' + settingsCount + ' 项已应用');
              if (automationCount > 0) lines.push('含 ' + automationCount + ' 个自动化任务 导入后默认停用');
              if (keptCount > 0) lines.push('保留本机备注 ' + keptCount + ' 个');
              toast(lines.join('\n'), false, root);
            }
            refresh();
            return r;
          });
        }
        openSecureTransferModal({
          title: settingsImport ? '导入设置' : '导入账号',
          requirePassword: false,
          passwordPlaceholder: '新版文件请输入密码',
          hint: settingsImport
            ? '只合并账号备注 排序 主账号 常用设置与自动化任务 不会写入登录凭据 下一步可预览确认 本机没有的账号会先保存 登录或迁入后自动套用'
            : '新版文件必须输入密码 旧版导出文件可留空 导入后请在旧设备停用这些账号 多设备请分别官方登录',
          confirmText: '导入',
          onConfirm: function (password) {
            if (!settingsImport) {
              return api('/api/accounts/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: content, password: password, format: accountImportMode }),
              }).then(function (r) {
                var message = '成功导入 ' + r.count + ' 个账号';
                if (r.stale > 0) message += ' 其中 ' + r.stale + ' 个登录态已过期 请在当前设备重新登录';
                else if (r.migration) message += ' 请在旧设备停用这些账号';
                toast(message, false, root);
                refresh();
                return r;
              });
            }
            // 设置导入：先用同一密码向 daemon 要一份只读变更预览，确认后再真正写入。
            return api('/api/accounts/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ content: content, password: password, format: accountImportMode, preview: true }),
            }).then(function (preview) {
              if (!preview || preview.mode !== 'settings' || preview.preview !== true) {
                return runSettingsImport(password, 'overwrite');
              }
              openSettingsImportPreview(preview, function (policy) {
                return runSettingsImport(password, policy);
              });
              return preview;
            });
          },
        });
      }).catch(function (e) { toast(e.message || '读取文件失败', true, root); });
    }

    function openAccountImportChoice() {
      var existing = root.querySelector('#wbs-account-import-choice');
      if (existing) existing.remove();
      var mask = document.createElement('div');
      mask.className = 'wbs-panel-modal-mask';
      mask.id = 'wbs-account-import-choice';
      mask.innerHTML = '<div class="wbs-login-modal wbs-import-choice-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-account-import-choice-title">' +
        '<div class="wbs-login-modal-title" id="wbs-account-import-choice-title">导入账号</div>' +
        '<div class="wbs-login-body" role="radiogroup" aria-label="导入方式">' +
        '<label class="wbs-login-option selected" data-import-way="encrypted"><input type="radio" name="wbs-import-way" value="encrypted" checked><span class="wbs-login-option-copy"><span class="wbs-login-option-title">导入 ' + esc(WBS_BRAND) + ' 加密文件</span><span class="wbs-login-option-desc">导入 ' + esc(WBS_BRAND) + ' 导出的账号备份或设置 选择文件后输入导出密码 迁移后请在旧设备停用这些账号</span></span></label>' +
        '<label class="wbs-login-option" data-import-way="plain-json"><input type="radio" name="wbs-import-way" value="plain-json"><span class="wbs-login-option-copy"><span class="wbs-login-option-title">导入 JSON 文件</span><span class="wbs-login-option-desc">可以导入其他工具导出的明文账号 请先让 ' + esc(WBS_BRAND) + ' 按指定格式整理 再选择生成的 JSON 文件</span></span></label>' +
        '</div>' +
        '<div class="wbs-import-json-hint" hidden>把其他工具导出的账号文本发给 ' + esc(WBS_BRAND) + ' 让它只输出符合 ' + esc(WBS_BRAND) + ' 格式的 JSON 然后复制保存为文件</div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" data-import-copy>复制提示词</button><button class="wbs-modal-btn" type="button" data-import-cancel>取消</button><button class="wbs-modal-btn wbs-modal-ok" type="button" data-import-confirm>选择文件</button></div>' +
        '</div>';
      (panel || root).appendChild(mask);
      var options = mask.querySelectorAll('.wbs-login-option');
      var hint = mask.querySelector('.wbs-import-json-hint');
      var copyBtn = mask.querySelector('[data-import-copy]');
      var prompt = '\u8bf7\u628a\u6211\u63d0\u4f9b\u7684\u5176\u4ed6\u5de5\u5177\u8d26\u53f7\u6587\u672c\u6574\u7406\u6210 WorkDaddy \u53ef\u5bfc\u5165\u7684 JSON\u3002\u53ea\u8f93\u51fa JSON\uff0c\u4e0d\u8981 Markdown\uff0c\u4e0d\u8981\u89e3\u91ca\u3002\u683c\u5f0f\u5fc5\u987b\u662f\u5bf9\u8c61\u6570\u7ec4\uff0c\u6bcf\u9879\u5305\u542b account \u5bf9\u8c61\u548c auth \u5bf9\u8c61\uff1baccount.uid \u4e3a\u5b57\u6bcd\u3001\u6570\u5b57\u3001\u4e0b\u5212\u7ebf\u6216\u77ed\u6a2a\u7ebf\uff0cauth.accessToken \u4e3a\u5b57\u7b26\u4e32\uff0c\u5176\u4ed6\u5b57\u6bb5\u6309\u539f\u6587\u4fdd\u7559\u3002\u793a\u4f8b\uff1a[{"account":{"uid":"...","nickname":"..."},"auth":{"accessToken":"...","refreshToken":"..."}}]';
      function sync() {
        var selected = mask.querySelector('input[name="wbs-import-way"]:checked');
        accountImportMode = selected ? selected.value : 'encrypted';
        for (var i = 0; i < options.length; i++) options[i].classList.toggle('selected', options[i].querySelector('input').checked);
        hint.hidden = accountImportMode !== 'plain-json';
        copyBtn.hidden = accountImportMode !== 'plain-json';
      }
      for (var i = 0; i < options.length; i++) {
        options[i].addEventListener('click', sync);
        options[i].querySelector('input').addEventListener('change', sync);
      }
      copyBtn.addEventListener('click', function () { copyPlainText(prompt).then(function () { toast('提示词已复制', false, root); }).catch(function () { toast('复制失败', true, root); }); });
      mask.querySelector('[data-import-cancel]').addEventListener('click', function () { mask.remove(); });
      mask.addEventListener('click', function (ev) { if (ev.target === mask) mask.remove(); });
      mask.querySelector('[data-import-confirm]').addEventListener('click', function () {
        accountImportMode = (mask.querySelector('input[name="wbs-import-way"]:checked') || {}).value || 'encrypted';
        mask.remove();
        root.querySelector('#wbs-import-file').click();
      });
      sync();
    }

    function formatTokenCount(value) {
      var number = Number(value) || 0;
      var units = [[1000000000000, 'T'], [1000000000, 'B'], [1000000, 'M'], [1000, 'K']];
      for (var i = 0; i < units.length; i++) {
        if (number >= units[i][0]) return (number / units[i][0]).toFixed(2).replace(/\.?0+$/, '') + units[i][1];
      }
      return String(Math.round(number));
    }

    function usageTrendChartHtml(label, hasModels) {
      return '<div class="wbs-trend-panel"><div class="wbs-trend-controls"><div class="wbs-usage-segment wbs-trend-modes" role="group" aria-label="趋势分组">' +
        '<button type="button" data-trend-mode="total" aria-pressed="true">总览</button><button type="button" data-trend-mode="account" aria-pressed="false">按账号</button>' +
        (hasModels ? '<button type="button" data-trend-mode="model" aria-pressed="false">按模型</button>' : '') +
        '</div><div class="wbs-trend-legend" role="group" aria-label="筛选折线"></div></div>' +
        '<div class="wbs-credit-chart wbs-token-stats-chart wbs-usage-trend"><canvas class="wbs-usage-trend-canvas" role="img" tabindex="0" aria-label="' + escAttr(label || '每日趋势') + '"></canvas><div class="wbs-status-popover wbs-usage-trend-tooltip" role="tooltip" hidden><span></span><div data-trend-values></div></div></div></div>';
    }

    function usageStackHtml() {
      return '<div class="wbs-token-stats-section wbs-usage-stack-section"><div class="wbs-token-stats-section-title">模型堆叠</div>' +
        '<div class="wbs-stack-head"><div class="wbs-usage-segment wbs-stack-grains" role="group" aria-label="堆叠粒度">' +
        '<button type="button" data-stack-grain="day" aria-pressed="true" class="active">按日</button>' +
        '<button type="button" data-stack-grain="week" aria-pressed="false">按周</button>' +
        '<button type="button" data-stack-grain="month" aria-pressed="false">按月</button></div>' +
        '<div class="wbs-stack-legend"></div></div>' +
        '<div class="wbs-token-stats-chart wbs-usage-stack"><canvas class="wbs-usage-stack-canvas" role="img" tabindex="0" aria-label="按模型堆叠的每日 Token"></canvas>' +
        '<div class="wbs-token-stats-empty wbs-stack-empty" hidden>暂无堆叠数据</div>' +
        '<div class="wbs-status-popover wbs-usage-trend-tooltip" role="tooltip" hidden><span></span><div data-trend-values></div></div></div></div>';
    }

    function usageHeatSectionHtml() {
      return '<div class="wbs-token-stats-section wbs-usage-heat-section">' +
        '<div class="wbs-stack-head"><div class="wbs-token-stats-section-title wbs-heat-title">活跃热力图</div>' +
        '<div class="wbs-usage-segment wbs-heat-ranges" role="group" aria-label="热力图范围">' +
        '<button type="button" data-heat-range="window" aria-pressed="false">当前区间</button>' +
        '<button type="button" class="active" data-heat-range="year" aria-pressed="true">近 1 年</button></div>' +
        '<div class="wbs-usage-segment wbs-heat-grains" role="group" aria-label="热力图粒度">' +
        '<button type="button" class="active" data-heat-grain="day" aria-pressed="true">按日</button>' +
        '<button type="button" data-heat-grain="week" aria-pressed="false">按周</button></div></div>' +
        '<div class="wbs-heatmap-body"></div></div>';
    }

    function usageTrendColors() {
      return ['var(--wbs-trend-series-1)', 'var(--wbs-trend-series-2)', 'var(--wbs-trend-series-3)',
        'var(--wbs-trend-series-4)', 'var(--wbs-trend-series-5)', 'var(--wbs-trend-series-6)',
        'var(--wbs-trend-series-7)', 'var(--wbs-trend-series-8)', 'var(--wbs-trend-series-9)',
        'var(--wbs-trend-series-10)', 'var(--wbs-trend-series-11)', 'var(--wbs-trend-series-12)'];
    }

    function resolveUsageColor(value, owner) {
      if (!value) return '';
      var probe = document.createElement('span');
      probe.style.position = 'absolute';
      probe.style.width = '0';
      probe.style.height = '0';
      probe.style.color = value;
      (owner || document.body).appendChild(probe);
      var resolved = getComputedStyle(probe).color;
      probe.remove();
      return resolved;
    }

    function usagePieData(rows) {
      var sorted = (rows || []).map(function (row) {
        return { label: String(row.label || '未知'), value: Number(row.value), calls: Math.max(0, Number(row.calls) || 0) };
      }).filter(function (row) { return Number.isFinite(row.value) && row.value > 0; })
        .sort(function (a, b) { return b.value - a.value || a.label.localeCompare(b.label); });
      var total = sorted.reduce(function (sum, row) { return sum + row.value; }, 0);
      var segments = sorted.slice(0, 7);
      if (sorted.length > 8) {
        var rest = sorted.slice(7);
        segments.push({ label: '其他', value: rest.reduce(function (sum, row) { return sum + row.value; }, 0),
          calls: rest.reduce(function (sum, row) { return sum + row.calls; }, 0), children: rest });
      } else segments = sorted;
      return { total: total, segments: segments };
    }

    function usagePieHtml(rows, title, unit, formatValue, emptyText) {
      var data = usagePieData(rows);
      var heading = '<div class="wbs-token-stats-section wbs-usage-pie-section"><div class="wbs-token-stats-section-title">' + esc(title) + '</div>';
      if (!data.total) return heading + '<div class="wbs-token-stats-empty">' + esc(emptyText) + '</div></div>';
      var colors = usageTrendColors(), offset = -Math.PI / 2;
      function percent(value) { var p = value / data.total * 100; return p < 0.1 ? '<0.1%' : p.toFixed(1) + '%'; }
      function description(row) { return row.label + ' ' + formatValue(row.value) + ' ' + unit + ' ' + percent(row.value); }
      function legendRow(row, color, index) {
        return '<div class="wbs-pie-row" data-pie-index="' + index + '" title="' + escAttr(description(row)) + '"><i style="background:' + color + '" aria-hidden="true"></i>' +
          '<span class="wbs-pie-name">' + esc(row.label) + '<small>' + esc(formatTokenCount(row.calls)) + ' 次</small></span>' +
          '<b>' + esc(formatValue(row.value)) + '</b><span class="wbs-pie-percent">' + esc(percent(row.value)) + '</span></div>';
      }
      var arcs = data.segments.map(function (row, index) {
        var angle = row.value / data.total * Math.PI * 2;
        var end = offset + angle;
        var startX = 64 + 58 * Math.cos(offset), startY = 64 + 58 * Math.sin(offset);
        var endX = 64 + 58 * Math.cos(end), endY = 64 + 58 * Math.sin(end);
        var shape = data.segments.length === 1 ? '<circle cx="64" cy="64" r="58"' :
          '<path d="M64 64 L' + startX + ' ' + startY + ' A58 58 0 ' + (angle > Math.PI ? 1 : 0) + ' 1 ' + endX + ' ' + endY + ' Z"';
        offset = end;
        return shape + ' class="wbs-pie-slice" data-pie-index="' + index + '" tabindex="0" role="img" aria-label="' + escAttr(description(row)) + '"' +
          ' data-pie-label="' + escAttr(row.label) + '" data-pie-value="' + escAttr(formatValue(row.value) + ' ' + unit) + '" data-pie-percent="' + escAttr(percent(row.value)) + '" data-pie-calls="' + escAttr(formatTokenCount(row.calls)) + '"' +
          ' style="--wbs-pie-color:' + colors[index] + '"></' + (data.segments.length === 1 ? 'circle' : 'path') + '>';
      }).join('');
      var legend = data.segments.map(function (row, index) {
        var line = legendRow(row, colors[index], index);
        return row.children ? '<details class="wbs-pie-other"><summary>' + line + '</summary><div class="wbs-pie-details">' + row.children.map(function (child) { return legendRow(child, colors[index], index); }).join('') + '</div></details>' : line;
      }).join('');
      return heading + '<div class="wbs-pie-subtitle"><strong>' + esc(formatValue(data.total)) + '</strong><span>' + esc(unit) + '</span></div>' +
        '<div class="wbs-usage-pie"><div class="wbs-pie-plot"><svg viewBox="0 0 128 128" aria-label="' + escAttr(title) + '">' + arcs + '</svg></div>' +
        '<div class="wbs-pie-legend">' + legend + '</div></div>' +
        '<div class="wbs-pie-tooltip" role="tooltip" hidden><strong></strong><div data-pie-tip-value></div><div data-pie-tip-detail></div></div></div>';
    }

    function wireUsagePies(container) {
      container.querySelectorAll('.wbs-usage-pie-section').forEach(function (section) {
        var tooltip = section.querySelector('.wbs-pie-tooltip');
        if (!tooltip) return;
        function clear() {
          section.classList.remove('has-pie-preview');
          section.querySelectorAll('[data-pie-index]').forEach(function (el) { el.classList.remove('is-preview'); });
          tooltip.hidden = true;
        }
        function preview(target, event) {
          var item = target && target.closest && target.closest('[data-pie-index]');
          if (!item) { clear(); return; }
          var index = item.getAttribute('data-pie-index');
          var slice = section.querySelector('.wbs-pie-slice[data-pie-index="' + index + '"]');
          if (!slice) return;
          section.classList.add('has-pie-preview');
          section.querySelectorAll('[data-pie-index]').forEach(function (el) { el.classList.toggle('is-preview', el.getAttribute('data-pie-index') === index); });
          tooltip.querySelector('strong').textContent = slice.getAttribute('data-pie-label');
          tooltip.querySelector('[data-pie-tip-value]').textContent = slice.getAttribute('data-pie-value');
          tooltip.querySelector('[data-pie-tip-detail]').textContent = slice.getAttribute('data-pie-percent') + ' ' + slice.getAttribute('data-pie-calls') + ' 次';
          tooltip.hidden = false;
          var bounds = item.getBoundingClientRect();
          var x = event && Number.isFinite(event.clientX) ? event.clientX : bounds.left + bounds.width / 2;
          var y = event && Number.isFinite(event.clientY) ? event.clientY : bounds.bottom;
          var tip = tooltip.getBoundingClientRect();
          tooltip.style.left = Math.max(8, Math.min(window.innerWidth - tip.width - 8, x + 12)) + 'px';
          tooltip.style.top = Math.max(8, y + tip.height + 20 > window.innerHeight ? y - tip.height - 12 : y + 12) + 'px';
        }
        section.addEventListener('pointermove', function (event) { preview(event.target, event); });
        section.addEventListener('pointerleave', clear);
        section.addEventListener('focusin', function (event) { preview(event.target); });
        section.addEventListener('focusout', clear);
        section.addEventListener('keydown', function (event) { if (event.key === 'Escape' && !tooltip.hidden) { clear(); event.stopPropagation(); } });
        section.addEventListener('scroll', clear, true);
      });
    }


    function usageTrendGroups(days, records, dimension, names) {
      var groups = new Map();
      (records || []).forEach(function (row) {
        // Credit trends share account-total and model-detail records. A row
        // without the active dimension belongs to the other view and must not
        // become a synthetic "未识别模型"/"未关联账号" group.
        if (!Object.prototype.hasOwnProperty.call(row, dimension)) return;
        var key = String(row[dimension] || '');
        var group = groups.get(key);
        if (!group) {
          group = { key: key, label: (names && names[key]) || key || (dimension === 'model' ? '未识别模型' : '未关联账号'), values: Object.create(null), total: 0 };
          groups.set(key, group);
        }
        var amount = Math.max(0, Number(row.value) || 0);
        group.values[row.day] = (group.values[row.day] || 0) + amount;
        group.total += amount;
      });
      return Array.from(groups.values()).filter(function (group) { return group.total > 0; }).sort(function (a, b) { return b.total - a.total || a.label.localeCompare(b.label); }).map(function (group) {
        group.values = days.map(function (day) { return group.values[day.title] || 0; });
        return group;
      });
    }

    function renderUsageBreakdown(panel, days, records, modes, state, formatValue) {
      if (!panel) return;
      var colors = usageTrendColors();
      var mode = state.mode;
      var groups = mode === 'total' ? [] : usageTrendGroups(days, records, mode, modes[mode]);
      if (mode !== 'total' && !state.selected[mode]) state.selected[mode] = new Set(groups.map(function (group) { return group.key; }));
      var selected = state.selected[mode];
      if (!state.colorSlots) state.colorSlots = {};
      var slots = state.colorSlots[mode] || (state.colorSlots[mode] = new Map());
      if (mode !== 'total') {
        var available = new Set(groups.map(function (group) { return group.key; }));
        var previousCount = selected.size;
        selected.forEach(function (key) { if (!available.has(key)) selected.delete(key); });
        if (previousCount && !selected.size) groups.forEach(function (group) { selected.add(group.key); });
        slots.forEach(function (_, key) { if (!selected.has(key)) slots.delete(key); });
        groups.forEach(function (group) {
          if (!selected.has(group.key) || slots.has(group.key)) return;
          var used = new Set(slots.values());
          var slot = 0;
          while (used.has(slot)) slot++;
          slots.set(group.key, slot);
        });
      }
      panel.querySelectorAll('[data-trend-mode]').forEach(function (button) {
        var active = button.dataset.trendMode === mode;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
        button.onclick = function () { state.mode = button.dataset.trendMode; renderUsageBreakdown(panel, days, records, modes, state, formatValue); };
      });
      var legend = panel.querySelector('.wbs-trend-legend');
      legend.innerHTML = mode === 'total' ? '' : groups.map(function (group) {
        var active = selected.has(group.key);
        return '<button type="button" data-trend-series="' + escAttr(group.key) + '" aria-pressed="' + active + '" class="' + (active ? 'active' : '') + '" title="' + escAttr(group.label) + '"><i style="--wbs-series-color:' + (active ? colors[slots.get(group.key) % colors.length] : 'var(--wb-icon-tertiary)') + '"></i><span>' + esc(group.label) + '</span></button>';
      }).join('') || '<span class="wbs-trend-no-series">暂无分组数据</span>';
      legend.querySelectorAll('[data-trend-series]').forEach(function (button) {
        button.onclick = function () {
          var key = button.dataset.trendSeries;
          if (selected.has(key)) selected.delete(key);
          else selected.add(key);
          renderUsageBreakdown(panel, days, records, modes, state, formatValue);
        };
      });
      var series = mode === 'total' ? [{ label: '总量', values: days.map(function (day) { return day.value; }), color: getComputedStyle(panel).getPropertyValue('--wbs-trend-series-1').trim() || colors[0] }] :
        groups.filter(function (group) { return selected.has(group.key); }).map(function (group, index) {
          var dot = Array.from(legend.querySelectorAll('[data-trend-series]')).find(function (button) { return button.dataset.trendSeries === group.key; }).querySelector('i');
          return { label: group.label, values: group.values, color: getComputedStyle(dot).color, dash: index % 3 };
        });
      renderUsageTrendChart(panel.querySelector('.wbs-usage-trend'), days, formatValue, series);
    }

    function renderUsageTrendChart(container, points, formatValue, series) {
      if (!container) return;
      var canvas = container.querySelector('.wbs-usage-trend-canvas');
      if (!canvas || !canvas.getContext) return;
      if (canvas.__wbsTrendListeners) canvas.__wbsTrendListeners.abort();
      var trendListeners = new AbortController();
      canvas.__wbsTrendListeners = trendListeners;
      canvas.removeAttribute('title');
      var tooltip = container.querySelector('.wbs-usage-trend-tooltip');
      var values = (Array.isArray(points) ? points : []).map(function (point) {
        return { label: String(point && point.label || ''), value: Math.max(0, Number(point && point.value) || 0), title: String(point && point.title || '') };
      });
      series = Array.isArray(series) ? series : [{ label: '总量', values: values.map(function (point) { return point.value; }), color: '' }];
      var cssWidth = Math.max(container.clientWidth - 24, values.length * 42, 320);
      var cssHeight = 166;
      var ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      canvas.style.width = cssWidth + 'px';
      canvas.style.height = cssHeight + 'px';
      canvas.width = Math.round(cssWidth * ratio);
      canvas.height = Math.round(cssHeight * ratio);
      var context = canvas.getContext('2d');
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, cssWidth, cssHeight);
      var styles = getComputedStyle(container);
      var primary = resolveUsageColor(styles.getPropertyValue('--wbs-trend-series-1').trim(), container) || styles.getPropertyValue('--wb-color-text-primary').trim();
      var muted = styles.getPropertyValue('--wb-icon-tertiary').trim() || styles.getPropertyValue('--wb-color-text-secondary').trim();
      var border = styles.getPropertyValue('--wb-border-subtle').trim() || styles.getPropertyValue('--wb-border-default').trim();
      // Canvas APIs do not resolve CSS var()/color-mix() values themselves.
      // Resolve every theme-token color against the chart container first so
      // both the total line and grouped lines render in the selected theme.
      series = series.map(function (line) {
        var color = resolveUsageColor(line.color, container) || primary;
        return Object.assign({}, line, { color: color });
      });
      // Keep endpoint labels inside the canvas. Centered labels at x=18 used to
      // clip the first/last value when a credit amount had more than a few digits.
      context.font = '600 11px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif';
      var edgeLabelWidth = 0;
      if (values.length && values.length <= 14 && series.length === 1) {
        series[0].values.forEach(function (value) { edgeLabelWidth = Math.max(edgeLabelWidth, context.measureText(formatValue(value)).width); });
      }
      if (values.length) {
        edgeLabelWidth = Math.max(edgeLabelWidth, context.measureText(values[0].label).width, context.measureText(values[values.length - 1].label).width);
      }
      var chartInset = Math.max(24, Math.ceil(edgeLabelWidth / 2) + 6);
      var chartLeft = chartInset, chartRight = cssWidth - chartInset, chartTop = 28, chartBottom = 132;
      var max = Math.max.apply(null, series.flatMap(function (line) { return line.values; }).concat([1]));
      var x = function (index) { return values.length <= 1 ? (chartLeft + chartRight) / 2 : chartLeft + (chartRight - chartLeft) * index / (values.length - 1); };
      var y = function (value) { return chartBottom - (chartBottom - chartTop) * value / max; };

      context.strokeStyle = border;
      context.lineWidth = 1;
      [0, .5, 1].forEach(function (part) {
        var gy = chartTop + (chartBottom - chartTop) * part;
        context.beginPath(); context.moveTo(chartLeft, gy); context.lineTo(chartRight, gy); context.stroke();
      });
      if (values.length && series.length === 1) {
        var area = context.createLinearGradient(0, chartTop, 0, chartBottom);
        area.addColorStop(0, series[0].color || primary);
        area.addColorStop(1, 'transparent');
        context.beginPath();
        series[0].values.forEach(function (value, index) { var px = x(index), py = y(value); if (!index) context.moveTo(px, py); else context.lineTo(px, py); });
        context.lineTo(x(values.length - 1), chartBottom); context.lineTo(x(0), chartBottom); context.closePath();
        context.save(); context.globalAlpha = .28; context.fillStyle = area; context.fill(); context.restore();
      }
      series.forEach(function (line) {
        context.beginPath();
        line.values.forEach(function (value, index) { var px = x(index), py = y(value); if (!index) context.moveTo(px, py); else context.lineTo(px, py); });
        context.strokeStyle = line.color || primary;
        context.lineWidth = 2; context.lineJoin = 'round'; context.lineCap = 'round';
        context.setLineDash(line.dash === 1 ? [6, 3] : line.dash === 2 ? [2, 3] : []); context.stroke(); context.setLineDash([]);
        line.values.forEach(function (value, index) {
          context.beginPath(); context.arc(x(index), y(value), 2.5, 0, Math.PI * 2); context.fillStyle = context.strokeStyle; context.fill();
        });
      });
      context.fillStyle = muted;
      context.font = '11px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'top';
      var labelStep = Math.max(1, Math.ceil(values.length / 12));
      values.forEach(function (point, index) {
        if (index % labelStep && index !== values.length - 1) return;
        context.fillText(point.label, x(index), chartBottom + 10);
      });
      if (values.length && values.length <= 14 && series.length === 1) {
        context.textBaseline = 'bottom';
        context.font = '600 11px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif';
        series[0].values.forEach(function (value, index) { context.fillText(formatValue(value), x(index), Math.max(12, y(value) - 6)); });
      }
      var selectedIndex = values.length - 1;
      function hideTooltip() { if (tooltip) tooltip.hidden = true; }
      function showTooltip(index) {
        if (!tooltip || !values.length) return;
        selectedIndex = Math.max(0, Math.min(values.length - 1, index));
        var point = values[selectedIndex];
        tooltip.querySelector('span').textContent = point.title || point.label;
        var tooltipValues = tooltip.querySelector('[data-trend-values]');
        tooltipValues.replaceChildren();
        series.forEach(function (line) {
          var row = document.createElement('div');
          var label = document.createElement('span'); label.textContent = line.label;
          var amount = document.createElement('strong'); amount.textContent = formatValue(line.values[selectedIndex]);
          row.append(label, amount); tooltipValues.appendChild(row);
        });
        tooltip.hidden = false;
        var rect = canvas.getBoundingClientRect();
        var desiredLeft = rect.left + x(selectedIndex) - tooltip.offsetWidth / 2;
        tooltip.style.left = Math.round(Math.max(8, Math.min(desiredLeft, window.innerWidth - tooltip.offsetWidth - 8))) + 'px';
        tooltip.style.top = Math.round(Math.max(8, rect.top + chartTop - tooltip.offsetHeight - 12)) + 'px';
      }
      canvas.addEventListener('pointermove', function (event) {
        var rect = canvas.getBoundingClientRect();
        var distance = Math.max(1, chartRight - chartLeft);
        var relativeX = Math.max(chartLeft, Math.min(chartRight, event.clientX - rect.left));
        showTooltip(Math.round((relativeX - chartLeft) / distance * (values.length - 1)));
      }, { signal: trendListeners.signal });
      canvas.addEventListener('pointerleave', hideTooltip, { signal: trendListeners.signal });
      canvas.addEventListener('focus', function () { showTooltip(selectedIndex); }, { signal: trendListeners.signal });
      canvas.addEventListener('blur', hideTooltip, { signal: trendListeners.signal });
      canvas.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          showTooltip(selectedIndex + (event.key === 'ArrowRight' ? 1 : -1));
        } else if (event.key === 'Escape') hideTooltip();
      }, { signal: trendListeners.signal });
      container.addEventListener('scroll', hideTooltip, { signal: trendListeners.signal });
      var scrollPane = container.closest('.wbs-usage-scroll');
      if (scrollPane) scrollPane.addEventListener('scroll', hideTooltip, { signal: trendListeners.signal });
      window.addEventListener('resize', hideTooltip, { signal: trendListeners.signal });
      container.scrollLeft = container.scrollWidth;
    }

    // 把聚合结果铺成连续的每日数组：趋势、热力图与每日统计共用同一份口径。
    function tokenDaysFromStats(stats, count) {
      var total = Math.max(1, Number(count) || 7);
      var dailyByDate = Object.create(null);
      ((stats && stats.daily) || []).forEach(function (item) { dailyByDate[item.day] = item; });
      var list = [], date = new Date();
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() - (total - 1));
      for (var index = 0; index < total; index++) {
        var key = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
        var row = dailyByDate[key] || { input: 0, output: 0 };
        list.push({
          title: key,
          label: key.slice(5),
          calls: Math.max(0, Number(row.calls) || 0),
          input: Math.max(0, Number(row.input) || 0),
          output: Math.max(0, Number(row.output) || 0),
          cacheRead: Math.max(0, Number(row.cacheRead) || 0),
          cacheWrite: Math.max(0, Number(row.cacheWrite) || 0),
          value: row.total == null ? (row.input || 0) + (row.output || 0) + (row.cacheWrite || 0) : row.total,
        });
        date.setDate(date.getDate() + 1);
      }
      return list;
    }

    // 热力图按周一列对齐：先把区间内的日期铺成 7 行，再按列切开，
    // 首列缺失的周几用空单元补齐，避免日期整体错位一格。
    function usageHeatmapData(days) {
      var list = [];
      (Array.isArray(days) ? days : []).forEach(function (day) {
        var key = String(day && day.title || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
        var parts = key.split('-');
        var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        list.push({
          key: key,
          value: Math.max(0, Number(day.value) || 0),
          calls: Math.max(0, Number(day.calls) || 0),
          input: Math.max(0, Number(day.input) || 0),
          output: Math.max(0, Number(day.output) || 0),
          cacheRead: Math.max(0, Number(day.cacheRead) || 0),
          cacheWrite: Math.max(0, Number(day.cacheWrite) || 0),
          weekday: (date.getDay() + 6) % 7,
        });
      });
      var max = 0, activeDays = 0, peak = null;
      list.forEach(function (item) {
        if (item.value > 0) {
          activeDays++;
          if (!peak || item.value > peak.value) peak = item;
        }
        if (item.value > max) max = item.value;
      });
      var columns = [], column = null;
      list.forEach(function (item) {
        if (!column || item.weekday === 0) { column = []; columns.push(column); }
        while (column.length < item.weekday) column.push(null);
        column.push(item);
      });
      return { columns: columns, max: max, activeDays: activeDays, total: list.length, peak: peak };
    }

    // 按周视图以周一为键，一格代表一周；跨年也按自然周合并。
    function usageHeatmapWeeksData(days) {
      var map = Object.create(null), order = [];
      (Array.isArray(days) ? days : []).forEach(function (day) {
        var key = String(day && day.title || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
        var parts = key.split('-');
        var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        var monday = new Date(date);
        monday.setDate(monday.getDate() - ((date.getDay() + 6) % 7));
        var weekKey = monday.getFullYear() + '-' + String(monday.getMonth() + 1).padStart(2, '0') + '-' + String(monday.getDate()).padStart(2, '0');
        var row = map[weekKey];
        if (!row) {
          row = { key: weekKey, label: weekKey.slice(5) + ' 起', value: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeDays: 0 };
          map[weekKey] = row;
          order.push(weekKey);
        }
        var value = Math.max(0, Number(day.value) || 0);
        row.value += value;
        row.calls += Math.max(0, Number(day.calls) || 0);
        row.input += Math.max(0, Number(day.input) || 0);
        row.output += Math.max(0, Number(day.output) || 0);
        row.cacheRead += Math.max(0, Number(day.cacheRead) || 0);
        row.cacheWrite += Math.max(0, Number(day.cacheWrite) || 0);
        if (value > 0) row.activeDays++;
      });
      var weeks = order.map(function (key) { return map[key]; });
      var max = 0, activeWeeks = 0, peak = null;
      weeks.forEach(function (row) {
        if (row.value > 0) {
          activeWeeks++;
          if (!peak || row.value > peak.value) peak = row;
        }
        if (row.value > max) max = row.value;
      });
      return { weeks: weeks, max: max, activeWeeks: activeWeeks, total: weeks.length, peak: peak };
    }

    function usageHeatLevel(value, max) {
      if (!value) return 0;
      var ratio = value / max;
      return ratio > .75 ? 4 : ratio > .5 ? 3 : ratio > .25 ? 2 : 1;
    }

    function heatCellDetailText(item) {
      return '调用 ' + formatTokenCount(item.calls) + ' 输入 ' + formatTokenCount(item.input) + ' 输出 ' + formatTokenCount(item.output) +
        ' 缓存读取 ' + formatTokenCount(item.cacheRead) + ' 缓存写入 ' + formatTokenCount(item.cacheWrite);
    }

    function bindHeatmapTooltip(container) {
      if (!container || container.__wbsHeatmapBound) return;
      // 切换区间/粒度会重建 innerHTML，但容器本身不变；监听只绑一次，
      // tooltip 节点在 paint/hide 时重新查询，避免闭包指向已移除的旧节点。
      container.__wbsHeatmapBound = true;
      var frame = 0;
      var pending = null;
      var lastCell = null;
      function tooltipNode() { return container.querySelector('.wbs-heatmap-tooltip'); }
      function hide() {
        var tooltip = tooltipNode();
        if (tooltip) tooltip.hidden = true;
        lastCell = null;
      }
      function paint(target, x, y) {
        var cell = target && target.closest && target.closest('[data-heat-label]');
        var tooltip = tooltipNode();
        if (!cell || !tooltip) { hide(); return; }
        if (cell !== lastCell) {
          lastCell = cell;
          tooltip.querySelector('strong').textContent = cell.getAttribute('data-heat-label');
          tooltip.querySelector('[data-heat-tip-value]').textContent = cell.getAttribute('data-heat-value');
          tooltip.querySelector('[data-heat-tip-detail]').textContent = cell.getAttribute('data-heat-detail');
          tooltip.hidden = false;
        }
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          var bounds = cell.getBoundingClientRect();
          x = bounds.left + bounds.width / 2;
          y = bounds.bottom;
        }
        var tip = tooltip.getBoundingClientRect();
        tooltip.style.left = Math.max(8, Math.min(window.innerWidth - tip.width - 8, x + 12)) + 'px';
        tooltip.style.top = Math.max(8, Math.min(window.innerHeight - tip.height - 8, y + 12)) + 'px';
      }
      // pointermove 会连续触发；用 rAF 合并写入，避免每次移动都读写布局导致抖动。
      container.addEventListener('pointermove', function (event) {
        pending = { target: event.target, x: event.clientX, y: event.clientY };
        if (frame) return;
        var raf = window.requestAnimationFrame || function (cb) { return window.setTimeout(cb, 16); };
        frame = raf(function () {
          frame = 0;
          var next = pending;
          pending = null;
          if (next) paint(next.target, next.x, next.y);
        });
      });
      container.addEventListener('pointerleave', hide);
      var scrollPane = container.closest('.wbs-usage-scroll');
      if (scrollPane) scrollPane.addEventListener('scroll', hide);
    }

    function renderUsageHeatmap(container, days, formatValue) {
      if (!container) return;
      var data = usageHeatmapData(days);
      if (!data.total) { container.innerHTML = '<div class="wbs-token-stats-empty">暂无热力图数据</div>'; return; }
      var cells = data.columns.map(function (column) {
        return '<div class="wbs-heatmap-week">' + [0, 1, 2, 3, 4, 5, 6].map(function (row) {
          var item = column && column[row];
          if (!item) return '<span class="wbs-heatmap-cell is-blank" aria-hidden="true"></span>';
          var detail = heatCellDetailText(item);
          return '<span class="wbs-heatmap-cell" role="img" data-heat-level="' + usageHeatLevel(item.value, data.max) + '"' +
            ' data-heat-label="' + escAttr(item.key) + '" data-heat-value="' + escAttr(formatValue(item.value) + ' Token') + '"' +
            ' data-heat-detail="' + escAttr(detail) + '" aria-label="' + escAttr(item.key + ' ' + formatValue(item.value) + ' Token ' + detail) + '"></span>';
        }).join('') + '</div>';
      }).join('');
      container.innerHTML = '<div class="wbs-heatmap-layout"><div class="wbs-heatmap-weeks">' + cells + '</div>' +
        '<div class="wbs-heatmap-summary"><div><span>活跃天数</span><strong>' + data.activeDays + ' / ' + data.total + '</strong></div>' +
        '<div><span>最高单日</span><strong>' + esc(data.peak ? data.peak.key + ' ' + formatValue(data.peak.value) : '—') + '</strong></div></div></div>' +
        '<div class="wbs-pie-tooltip wbs-heatmap-tooltip" role="tooltip" hidden><strong></strong><div data-heat-tip-value></div><div data-heat-tip-detail></div></div>';
      bindHeatmapTooltip(container);
      var weeks = container.querySelector('.wbs-heatmap-weeks');
      if (weeks) weeks.scrollLeft = weeks.scrollWidth;
    }

    // 近一周 / 近一月 用 7 列的方格矩阵，近一年仍按周列铺开；
    // 三档共用同一份 365 天数据，只做切片，不重复请求。
    function renderUsageWeeklyHeatmap(container, days, formatValue) {
      if (!container) return;
      var data = usageHeatmapWeeksData(days);
      if (!data.total) { container.innerHTML = '<div class="wbs-token-stats-empty">暂无热力图数据</div>'; return; }
      var cells = data.weeks.map(function (item) {
        var detail = heatCellDetailText(item);
        return '<span class="wbs-heatmap-cell wbs-heatmap-weekcell" role="img" data-heat-level="' + usageHeatLevel(item.value, data.max) + '"' +
          ' data-heat-label="' + escAttr(item.label) + '" data-heat-value="' + escAttr(formatValue(item.value) + ' Token') + '"' +
          ' data-heat-detail="' + escAttr(detail + ' 活跃 ' + item.activeDays + ' 天') + '" aria-label="' +
          escAttr(item.label + ' ' + formatValue(item.value) + ' Token ' + detail) + '"></span>';
      }).join('');
      container.innerHTML = '<div class="wbs-heatmap-layout wbs-heatmap-layout-week"><div class="wbs-heatmap-weekcells">' + cells + '</div>' +
        '<div class="wbs-heatmap-summary"><div><span>活跃周数</span><strong>' + data.activeWeeks + ' / ' + data.total + '</strong></div>' +
        '<div><span>最高单周</span><strong>' + esc(data.peak ? data.peak.label + ' ' + formatValue(data.peak.value) : '—') + '</strong></div></div></div>' +
        '<div class="wbs-pie-tooltip wbs-heatmap-tooltip" role="tooltip" hidden><strong></strong><div data-heat-tip-value></div><div data-heat-tip-detail></div></div>';
      bindHeatmapTooltip(container);
    }

    function renderUsageStack(panel, days, records, state, formatValue) {
      if (!panel) return;
      var colors = usageTrendColors();
      var grain = state.grain === 'week' || state.grain === 'month' ? state.grain : 'day';
      var data = usageStackBuckets(days, records, grain, 6);
      panel.querySelectorAll('[data-stack-grain]').forEach(function (button) {
        var active = button.dataset.stackGrain === grain;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
        button.onclick = function () {
          state.grain = button.dataset.stackGrain;
          renderUsageStack(panel, days, records, state, formatValue);
        };
      });
      var legend = panel.querySelector('.wbs-stack-legend');
      legend.innerHTML = data.series.map(function (line, index) {
        return '<span class="wbs-stack-chip" title="' + escAttr(line.label) + '"><i style="--wbs-series-color:' + colors[index % colors.length] + '"></i><span>' + esc(line.label) + '</span></span>';
      }).join('');
      var chart = panel.querySelector('.wbs-usage-stack');
      var canvas = chart.querySelector('.wbs-usage-stack-canvas');
      var empty = chart.querySelector('.wbs-stack-empty');
      var hasData = data.series.length > 0 && data.buckets.some(function (bucket) { return bucket.total > 0; });
      empty.hidden = hasData;
      canvas.hidden = !hasData;
      if (!hasData) {
        var tooltip = chart.querySelector('.wbs-usage-trend-tooltip');
        if (tooltip) tooltip.hidden = true;
        return;
      }
      renderUsageStackChart(chart, data, colors, formatValue);
    }

    function renderUsageStackChart(container, data, colors, formatValue) {
      var canvas = container.querySelector('.wbs-usage-stack-canvas');
      if (!canvas || !canvas.getContext) return;
      if (canvas.__wbsStackListeners) canvas.__wbsStackListeners.abort();
      var listeners = new AbortController();
      canvas.__wbsStackListeners = listeners;
      canvas.removeAttribute('title');
      var tooltip = container.querySelector('.wbs-usage-trend-tooltip');
      var buckets = data.buckets || [], series = data.series || [];
      var cssWidth = Math.max(container.clientWidth - 24, buckets.length * 18, 320);
      var cssHeight = 166;
      var ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      canvas.style.width = cssWidth + 'px';
      canvas.style.height = cssHeight + 'px';
      canvas.width = Math.round(cssWidth * ratio);
      canvas.height = Math.round(cssHeight * ratio);
      var context = canvas.getContext('2d');
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      var styles = getComputedStyle(container);
      var primary = styles.getPropertyValue('--wbs-primary').trim();
      var muted = styles.getPropertyValue('--wb-icon-tertiary').trim() || styles.getPropertyValue('--wb-color-text-secondary').trim() || '#8a8f98';
      var border = styles.getPropertyValue('--wb-border-subtle').trim() || styles.getPropertyValue('--wb-border-default').trim() || 'rgba(0,0,0,.08)';
      // 画布不解析 var()/color-mix()，先把每个序列色解析成实际颜色再画。
      var palette = series.map(function (line, index) {
        return resolveUsageColor(colors[index % colors.length], container) || resolveUsageColor(primary, container) || muted;
      });
      var max = Math.max.apply(null, buckets.map(function (bucket) { return bucket.total; }).concat([1]));
      var chartLeft = 26, chartRight = Math.max(chartLeft + 80, cssWidth - 12), chartTop = 24, chartBottom = 132;
      var slot = (chartRight - chartLeft) / Math.max(1, buckets.length);
      var barWidth = Math.max(2, Math.min(26, slot * .62));
      function centerX(index) { return chartLeft + slot * index + slot / 2; }
      function paint(highlight) {
        context.clearRect(0, 0, cssWidth, cssHeight);
        context.strokeStyle = border;
        context.lineWidth = 1;
        [0, .5, 1].forEach(function (part) {
          var gy = chartTop + (chartBottom - chartTop) * part;
          context.beginPath(); context.moveTo(chartLeft, gy); context.lineTo(chartRight, gy); context.stroke();
        });
        if (highlight >= 0 && highlight < buckets.length) {
          context.save();
          context.globalAlpha = .08;
          context.fillStyle = muted;
          context.fillRect(chartLeft + slot * highlight, chartTop - 4, slot, chartBottom - chartTop + 4);
          context.restore();
        }
        buckets.forEach(function (bucket, index) {
          var x = centerX(index) - barWidth / 2;
          if (!bucket.total) {
            context.save();
            context.globalAlpha = .35;
            context.fillStyle = border;
            context.fillRect(x, chartBottom - 2, barWidth, 2);
            context.restore();
            return;
          }
          var cursor = chartBottom;
          series.forEach(function (line, seriesIndex) {
            var value = bucket.values[line.key] || 0;
            if (!value) return;
            var height = (chartBottom - chartTop) * value / max;
            var top = cursor - height;
            context.fillStyle = palette[seriesIndex];
            context.fillRect(x, Math.max(chartTop, top), barWidth, Math.max(.5, height));
            cursor = top;
          });
        });
        context.fillStyle = muted;
        context.font = '11px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'top';
        var labelStep = Math.max(1, Math.ceil(buckets.length / 12), Math.ceil(36 / Math.max(1, slot)));
        buckets.forEach(function (bucket, index) {
          if (index % labelStep && index !== buckets.length - 1) return;
          context.fillText(bucket.label, centerX(index), chartBottom + 10);
        });
        context.textAlign = 'left';
        context.font = '600 11px -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif';
        context.fillText(formatValue(max), 0, 6);
      }
      paint(-1);
      var selectedIndex = buckets.length - 1, hovered = -1;
      function hideTooltip() { if (tooltip) tooltip.hidden = true; }
      function showTooltip(index) {
        if (!tooltip || !buckets.length) return;
        selectedIndex = Math.max(0, Math.min(buckets.length - 1, index));
        var bucket = buckets[selectedIndex];
        tooltip.querySelector('span').textContent = bucket.title;
        var rows = tooltip.querySelector('[data-trend-values]');
        rows.replaceChildren();
        series.forEach(function (line) {
          var value = bucket.values[line.key] || 0;
          if (!value) return;
          var row = document.createElement('div');
          var label = document.createElement('span'); label.textContent = line.label;
          var amount = document.createElement('strong'); amount.textContent = formatValue(value);
          row.append(label, amount);
          rows.appendChild(row);
        });
        if (bucket.total > 0) {
          var totalRow = document.createElement('div');
          var totalLabel = document.createElement('span'); totalLabel.textContent = '合计';
          var totalAmount = document.createElement('strong'); totalAmount.textContent = formatValue(bucket.total);
          totalRow.append(totalLabel, totalAmount);
          rows.appendChild(totalRow);
        }
        tooltip.hidden = false;
        var rect = canvas.getBoundingClientRect();
        var desiredLeft = rect.left + centerX(selectedIndex) - tooltip.offsetWidth / 2;
        tooltip.style.left = Math.round(Math.max(8, Math.min(desiredLeft, window.innerWidth - tooltip.offsetWidth - 8))) + 'px';
        tooltip.style.top = Math.round(Math.max(8, rect.top + chartTop - tooltip.offsetHeight - 12)) + 'px';
      }
      canvas.addEventListener('pointermove', function (event) {
        var rect = canvas.getBoundingClientRect();
        var index = Math.floor((event.clientX - rect.left - chartLeft) / slot);
        index = Math.max(0, Math.min(buckets.length - 1, index));
        if (index !== hovered) { hovered = index; paint(hovered); }
        showTooltip(index);
      }, { signal: listeners.signal });
      canvas.addEventListener('pointerleave', function () { hovered = -1; paint(-1); hideTooltip(); }, { signal: listeners.signal });
      canvas.addEventListener('focus', function () { paint(selectedIndex); showTooltip(selectedIndex); }, { signal: listeners.signal });
      canvas.addEventListener('blur', function () { hovered = -1; paint(-1); hideTooltip(); }, { signal: listeners.signal });
      canvas.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          hovered = Math.max(0, Math.min(buckets.length - 1, selectedIndex + (event.key === 'ArrowRight' ? 1 : -1)));
          paint(hovered);
          showTooltip(hovered);
        } else if (event.key === 'Escape') hideTooltip();
      }, { signal: listeners.signal });
      container.addEventListener('scroll', hideTooltip, { signal: listeners.signal });
      var scrollPane = container.closest('.wbs-usage-scroll');
      if (scrollPane) scrollPane.addEventListener('scroll', hideTooltip, { signal: listeners.signal });
      window.addEventListener('resize', hideTooltip, { signal: listeners.signal });
      container.scrollLeft = container.scrollWidth;
    }

    function usageTimeSegmentHtml(kind) {
      return '<div class="wbs-usage-period"><span>时间</span><div class="wbs-usage-segment" role="group" aria-label="统计时间">' +
        [1, 7, 30, 90].map(function (days) {
          return '<button type="button" data-' + kind + '-days="' + days + '" aria-pressed="' + (days === 7) + '"' + (days === 7 ? ' class="active"' : '') + '>' +
            ({ 1: '今天', 7: '近 7 天', 30: '近 30 天', 90: '近 90 天' })[days] + '</button>';
        }).join('') + '</div></div>';
    }

    function onTokenStats() {
      if (typeof hideCreditTooltip === 'function') hideCreditTooltip();
      if (typeof closeDailyProgressPopover === 'function') closeDailyProgressPopover();
      var existing = document.getElementById('wbs-token-stats-modal');
      if (existing) { if (existing.__wbsClose) existing.__wbsClose(); else existing.remove(); }
      var mask = document.createElement('div');
      mask.id = 'wbs-token-stats-modal';
      mask.className = 'wbs-modal-mask wbs-usage-modal-mask';
      mask.innerHTML = '<div class="wbs-modal wbs-token-stats-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-token-stats-title">' +
        '<div class="wbs-usage-header"><div class="wbs-token-stats-head"><div class="wbs-modal-title" id="wbs-token-stats-title">用量统计</div>' +
        '<button class="wbs-icon-btn wbs-usage-refresh" type="button" data-usage-refresh title="刷新统计" aria-label="刷新统计">' + USAGE_REFRESH_ICON + '</button></div>' +
        '<div class="wbs-usage-tabs"><button type="button" class="active" data-usage-tab="credit">积分</button><button type="button" data-usage-tab="token">Token</button></div></div><div class="wbs-usage-scroll wbs-usage-dashboard">' +
        '<div data-usage-pane="token" hidden>' + usageTimeSegmentHtml('token') +
        '<div class="wbs-token-source-note">Token 用量仅统计本机记录 在不同电脑上查看的数据可能不一致</div>' +
        '<div class="wbs-token-stats-content"><div class="wbs-token-stats-body"></div><div class="wbs-token-stats-overlay" role="status" aria-label="正在读取统计"><div class="wbs-token-stats-spinner"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle></svg><span hidden>首次加载时间较长 请等候</span></div></div></div></div>' +
        '<div data-usage-pane="credit">' + usageTimeSegmentHtml('credit') +
        '<div data-credit-result role="status" class="wbs-credit-stats-note" hidden></div>' +
        '<div class="wbs-credit-query-content"><div class="wbs-credit-stats-body wbs-token-stats-body"></div><div class="wbs-credit-sync-overlay" hidden><div class="wbs-credit-sync-progress" role="status" aria-live="polite"><strong>正在查询积分用量</strong><span data-credit-progress-copy>正在连接</span><progress data-credit-progress max="100" value="0" aria-label="积分查询进度"></progress><span data-credit-progress-detail></span></div></div></div></div></div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" data-token-close>关闭</button></div></div>';
      root.appendChild(mask);
      var body = mask.querySelector('.wbs-token-stats-body');
      var refreshButton = mask.querySelector('[data-usage-refresh]');
      var creditPollTimer = null;
      var focusBefore = document.activeElement;
      function closeStats() {
        if (!mask.isConnected) return;
        if (creditPollTimer) clearTimeout(creditPollTimer);
        if (firstLoadTimer) clearTimeout(firstLoadTimer);
        tokenReadSerial++;
        mask.remove();
        if (focusBefore && focusBefore.isConnected) focusBefore.focus();
      }
      mask.__wbsClose = closeStats;
      mask.addEventListener('scroll', function () {
        mask.querySelectorAll('.wbs-pie-tooltip').forEach(function (tooltip) { tooltip.hidden = true; });
        mask.querySelectorAll('.has-pie-preview').forEach(function (section) { section.classList.remove('has-pie-preview'); });
        mask.querySelectorAll('.is-preview[data-pie-index]').forEach(function (item) { item.classList.remove('is-preview'); });
      }, true);
      registerDisposer(closeStats);
      mask.querySelector('[data-token-close]').addEventListener('click', closeStats);
      // 刷新重跑当前页签的查询：Token 重新统计本机记录，积分重新查询官方用量。
      refreshButton.addEventListener('click', function () {
        if (mask.querySelector('[data-usage-tab].active').getAttribute('data-usage-tab') === 'credit') loadCredits();
        else load(true);
      });
      mask.addEventListener('click', function (event) { event.stopPropagation(); if (event.target === mask) closeStats(); });
      ['pointerdown', 'pointerup', 'keyup', 'keypress'].forEach(function (name) { mask.addEventListener(name, function (event) { event.stopPropagation(); }); });
      mask.addEventListener('keydown', function (event) {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); closeStats(); }
        if (event.key === 'Tab') {
          var controls = Array.from(mask.querySelectorAll('button,select,input,summary,[tabindex="0"]')).filter(function (el) { return !el.disabled && el.getClientRects().length; });
          var first = controls[0], last = controls[controls.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      });
      mask.querySelector('[data-token-close]').focus();
      function usageDays(kind) { return Number(mask.querySelector('[data-' + kind + '-days][aria-pressed="true"]').dataset[kind + 'Days']); }
      var overlay = mask.querySelector('.wbs-token-stats-overlay');
      var hasStats = false;
      var tokenBusy = false;
      var firstLoadTimer = null;
      var tokenReadSerial = 0;
      var tokenTrendState = { mode: 'total', selected: {} };
      var tokenStackState = { grain: 'day' };
      var tokenHeatState = { range: 'year', grain: 'day' };
      var tokenHeatDays = null;
      var tokenHeatBusy = false;
      var tokenHeatSerial = 0;
      var creditTrendState = { mode: 'total', selected: {} };
      var creditLoaded = false;
      var creditBody = mask.querySelector('.wbs-credit-stats-body');
      var creditSyncOverlay = mask.querySelector('.wbs-credit-sync-overlay');
      var creditResult = mask.querySelector('[data-credit-result]');
      var creditData = null;
      var creditReadSerial = 0;
      var creditAccounts = [];
      // 热力图独立于统计区间：默认看最近一年，可切换到当前区间；粒度可按日/按周。
      function syncHeatControls() {
        if (!body) return;
        body.querySelectorAll('[data-heat-range]').forEach(function (button) {
          var active = button.getAttribute('data-heat-range') === tokenHeatState.range;
          button.classList.toggle('active', active);
          button.setAttribute('aria-pressed', String(active));
        });
        body.querySelectorAll('[data-heat-grain]').forEach(function (button) {
          var active = button.getAttribute('data-heat-grain') === tokenHeatState.grain;
          button.classList.toggle('active', active);
          button.setAttribute('aria-pressed', String(active));
        });
      }
      function usageHeatHost() { return body && body.querySelector('.wbs-heatmap-body'); }
      function renderUsageHeat(windowDays) {
        var host = usageHeatHost();
        if (!host) return;
        if (tokenHeatState.range === 'year' && !tokenHeatDays) {
          host.innerHTML = '<div class="wbs-token-stats-empty">正在读取近一年数据</div>';
          loadUsageHeatYear(windowDays);
          return;
        }
        var source = tokenHeatState.range === 'year' ? tokenHeatDays : windowDays;
        if (tokenHeatState.grain === 'week') renderUsageWeeklyHeatmap(host, source, formatTokenCount);
        else renderUsageHeatmap(host, source, formatTokenCount);
      }
      function loadUsageHeatYear(windowDays) {
        if (tokenHeatBusy) return;
        tokenHeatBusy = true;
        var serial = ++tokenHeatSerial;
        api('/api/token-stats?days=365').then(function (result) {
          if (!mask.isConnected || serial !== tokenHeatSerial) return;
          tokenHeatDays = tokenDaysFromStats(result && result.stats, 365);
          renderUsageHeat(windowDays);
        }).catch(function (error) {
          if (!mask.isConnected || serial !== tokenHeatSerial) return;
          var host = usageHeatHost();
          if (host) host.innerHTML = '<div class="wbs-token-stats-empty">读取失败 ' + esc(error.message || error) + '</div>';
        }).finally(function () {
          if (serial === tokenHeatSerial) tokenHeatBusy = false;
        });
      }
      function wireUsageHeat(windowDays) {
        if (!body) return;
        body.querySelectorAll('[data-heat-range]').forEach(function (button) {
          button.addEventListener('click', function () {
            var next = button.getAttribute('data-heat-range');
            if (tokenHeatState.range === next) return;
            tokenHeatState.range = next;
            syncHeatControls();
            renderUsageHeat(windowDays);
          });
        });
        body.querySelectorAll('[data-heat-grain]').forEach(function (button) {
          button.addEventListener('click', function () {
            var next = button.getAttribute('data-heat-grain');
            if (tokenHeatState.grain === next) return;
            tokenHeatState.grain = next;
            syncHeatControls();
            renderUsageHeat(windowDays);
          });
        });
        syncHeatControls();
        renderUsageHeat(windowDays);
      }
      var creditBusy = false;
      var creditJobId = '';
      function renderCredits() {
        if (!creditData) return;
        var selected = creditAccounts;
        var ids = selected.map(function (a) { return a.uid; });
        var byDay = Object.create(null), byAccount = Object.create(null), accountCalls = Object.create(null), total = 0, calls = 0;
        (creditData.daily || []).forEach(function (item) {
          if (ids.indexOf(item.uid) < 0) return;
          var value = Number(item.used) || 0;
          var day = byDay[item.date] || (byDay[item.date] = { used: 0, complete: 0 });
          day.used += value; if (item.complete) day.complete++;
          byAccount[item.uid] = (byAccount[item.uid] || 0) + value;
          accountCalls[item.uid] = (accountCalls[item.uid] || 0) + (Number(item.count) || 0);
          total += value; calls += Number(item.count) || 0;
        });
        var days = [], parts = creditData.from.split('-');
        var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        for (var i = 0; i < usageDays('credit'); i++) {
          var key = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
          days.push({ title: key, label: key.slice(5), value: byDay[key] ? byDay[key].used : 0 });
          date.setDate(date.getDate() + 1);
        }
        var byModel = Object.create(null);
        var modelRecords = [];
        (creditData.daily || []).forEach(function (item) {
          if (ids.indexOf(item.uid) < 0) return;
          var models = item.models && typeof item.models === 'object' ? item.models : {};
          Object.keys(models).forEach(function (model) {
            var detail = models[model] || {};
            var used = Number(detail.used) || 0;
            var count = Number(detail.count) || 0;
            if (!used && !count) return;
            if (!byModel[model]) byModel[model] = { used: 0, count: 0 };
            byModel[model].used += used;
            byModel[model].count += count;
            modelRecords.push({ day: item.date, model: model, value: used });
          });
        });
        creditBody.innerHTML = '<div class="wbs-token-stats-grid wbs-credit-stats-grid"><div><span>积分消耗</span><strong>' + (creditData.daily.length ? esc(fmtCredits(total)) : '—') + '</strong></div><div><span>调用</span><strong>' + (creditData.daily.length ? esc(formatTokenCount(calls)) : '—') + '</strong></div></div>' +
          '<div class="wbs-token-stats-section"><div class="wbs-token-stats-section-title">每日趋势</div>' + usageTrendChartHtml('每日积分趋势', true) + ((creditData.failures || []).length ? '<div class="wbs-credit-stats-note">部分账号查询失败 横线表示查询失败 暂无数据</div>' : '') + '</div>' +
          '<div class="wbs-usage-columns">' +
          usagePieHtml(selected.map(function (a) { return { label: resolveAccountLabel(a, a.uid), value: byAccount[a.uid] || 0, calls: accountCalls[a.uid] || 0 }; }), '账号用量', '积分', fmtCredits, '暂无账号数据') +
          usagePieHtml(Object.keys(byModel).map(function (model) { return { label: model, value: byModel[model].used, calls: byModel[model].count }; }), '模型用量', '积分', fmtCredits, '暂无模型数据') + '</div>';
        wireUsagePies(creditBody);
        var creditNames = Object.create(null);
        creditAccounts.forEach(function (account) { creditNames[account.uid] = resolveAccountLabel(account, account.uid); });
        renderUsageBreakdown(creditBody.querySelector('.wbs-trend-panel'), days, (creditData.daily || []).map(function (row) {
          return { day: row.date, account: row.uid, value: Number(row.used) || 0 };
        }).concat(modelRecords), { account: creditNames, model: Object.keys(byModel).reduce(function (out, model) { out[model] = model; return out; }, {}) }, creditTrendState, fmtCredits);

      }
      function setCreditBusy(busy, showOverlay) {
        creditBusy = busy;
        if (!busy) creditBody.style.visibility = '';
        creditSyncOverlay.hidden = !busy || !showOverlay;
        mask.querySelectorAll('[data-credit-days]').forEach(function (button) { button.disabled = busy; });
        refreshButton.disabled = busy;
        mask.querySelector('.wbs-credit-query-content').setAttribute('aria-busy', String(busy));
      }
      function creditQueryFailed(message) {
        setCreditBusy(false);
        creditData = null;
        creditResult.hidden = false;
        creditResult.textContent = message;
        creditBody.innerHTML = '<div class="wbs-token-stats-empty">查询失败 请重新选择时间重试</div>';
      }
      function showCreditJob(job) {
        mask.querySelector('[data-credit-progress]').value = job.percent || 0;
        mask.querySelector('[data-credit-progress-copy]').textContent = '已查询 ' + job.completed + '/' + job.total + ' 个账号 ' + (job.percent || 0) + '%';
        mask.querySelector('[data-credit-progress-detail]').textContent = job.current ? job.current + (job.pages ? ' 第 ' + job.page + '/' + job.pages + ' 页 已读取 ' + job.records + ' 条记录' : ' 正在连接') : '';
        setCreditBusy(job.running, !job.hasCachedData && !job.cacheHit);
        creditData = job;
        creditBody.style.visibility = '';
        if (!job.hasCachedData && job.running) creditBody.innerHTML = '';
        if (job.running) {
          creditResult.hidden = true;
          if (job.hasCachedData) renderCredits();
        } else {
          var failures = job.failures || [];
          creditResult.hidden = !failures.length;
          creditResult.textContent = failures.length
            ? '查询成功 ' + job.synced + '/' + job.total + ' 个账号 结果不完整' + failures.map(function (a) { return resolveAccountLabel(a, a.nickname) + ' ' + a.error; }).join(' ') : '';
          renderCredits();
        }
      }

      function pollCreditJob(serial) {
        creditPollTimer = null;
        api('/api/credit-stats/sync').then(function (result) {
          if (!mask.isConnected || serial !== creditReadSerial) return;
          var job = result.job || {};
          if (job.id !== creditJobId) { creditQueryFailed('查询已中断 请重新选择时间重试'); return; }
          showCreditJob(job);
          if (job.running) creditPollTimer = setTimeout(function () { pollCreditJob(serial); }, 400);
        }).catch(function () {
          if (!mask.isConnected || serial !== creditReadSerial) return;
          creditQueryFailed('无法读取查询进度 请重新选择时间重试');
        });
      }
      function loadCredits() {
        if (creditBusy) return;
        if (creditPollTimer) clearTimeout(creditPollTimer);
        var serial = ++creditReadSerial;
        creditLoaded = true; creditResult.textContent = ''; creditResult.hidden = true;
        creditBody.style.visibility = 'hidden';
        setCreditBusy(true, false);
        mask.querySelector('[data-credit-progress]').removeAttribute('value');
        mask.querySelector('[data-credit-progress-copy]').textContent = '正在连接';
        mask.querySelector('[data-credit-progress-detail]').textContent = '';
        mask.querySelector('.wbs-usage-scroll').scrollTop = 0;
        var request = { days: usageDays('credit') };
        api('/api/credit-stats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) }).then(function (result) {
          if (!mask.isConnected || serial !== creditReadSerial) return;
          creditAccounts = result.accounts || [];
          creditJobId = result.job.id;
          showCreditJob(result.job);
          if (result.job.running) pollCreditJob(serial);
        }).catch(function (error) {
          if (!mask.isConnected || serial !== creditReadSerial) return;
          creditQueryFailed(error.message || '查询失败 请重新选择时间重试');
        });
      }
      mask.querySelectorAll('[data-usage-tab]').forEach(function (button) {
        button.addEventListener('click', function () {
          var tab = button.getAttribute('data-usage-tab');
          var changed = !button.classList.contains('active');
          mask.querySelectorAll('[data-usage-tab]').forEach(function (b) { b.classList.toggle('active', b === button); });
          mask.querySelectorAll('[data-usage-pane]').forEach(function (pane) { pane.hidden = pane.getAttribute('data-usage-pane') !== tab; });
          mask.querySelector('.wbs-usage-scroll').scrollTop = 0;
          if (tab === 'credit' && (changed || !creditLoaded)) loadCredits();
          if (tab === 'token' && !hasStats && !tokenBusy) load();
        });
      });
      ['token', 'credit'].forEach(function (kind) {
        mask.querySelectorAll('[data-' + kind + '-days]').forEach(function (button) {
          button.addEventListener('click', function () {
            if (button.getAttribute('aria-pressed') === 'true') return;
            mask.querySelectorAll('[data-' + kind + '-days]').forEach(function (option) {
              var active = option === button;
              option.classList.toggle('active', active);
              option.setAttribute('aria-pressed', String(active));
            });
            if (kind === 'credit') loadCredits(); else load();
          });
        });
      });
      function load(force) {
        if (tokenBusy) return;
        tokenBusy = true;
        var serial = ++tokenReadSerial;
        mask.querySelectorAll('[data-token-days]').forEach(function (button) { button.disabled = true; });
        refreshButton.disabled = true;
        overlay.hidden = false;
        body.innerHTML = '<div class="wbs-token-stats-loading" role="status">正在读取 Token 用量</div>';
        if (firstLoadTimer) { clearTimeout(firstLoadTimer); firstLoadTimer = null; }
        var loadingLabel = overlay.querySelector('span');
        loadingLabel.hidden = true;
        var query = '/api/token-stats?days=' + encodeURIComponent(usageDays('token')) + (force ? '&refresh=1' : '');
        api('/api/token-stats?cacheStatus=1').then(function (metadata) {
          if (!mask.isConnected || serial !== tokenReadSerial) return null;
          if (!metadata.cacheReady) {
            overlay.hidden = false;
            firstLoadTimer = setTimeout(function () { if (!overlay.hidden) loadingLabel.hidden = false; }, 350);
          }
          return api(query);
        }).then(function (result) {
          if (!result || !mask.isConnected || serial !== tokenReadSerial) return;
          var stats = result && result.stats || {};
          loadingLabel.hidden = true;
          var totals = stats.totals || {};
          var tokenDays = tokenDaysFromStats(stats, usageDays('token'));
          var accountRows = (stats.accounts || []).filter(function (item) { return (item.total == null ? (item.input || 0) + (item.output || 0) + (item.cacheWrite || 0) : item.total) > 0; });
          // 未归属用量必须单独成片：只把已归属部分画成 100% 会让单个账号看起来吃满了全部用量。
          // 老版本接口不带 unattributed，这里按「总量减去已归属」兜底，别把差额藏起来。
          var attributedTotal = accountRows.reduce(function (sum, item) {
            return sum + (item.total == null ? (item.input || 0) + (item.output || 0) + (item.cacheWrite || 0) : Number(item.total) || 0);
          }, 0);
          var attributedCalls = accountRows.reduce(function (sum, item) { return sum + (Number(item.calls) || 0); }, 0);
          var unattributed = stats.unattributed && typeof stats.unattributed === 'object'
            ? stats.unattributed
            : { total: Math.max(0, (Number(totals.total) || 0) - attributedTotal),
              calls: Math.max(0, (Number(totals.calls) || 0) - attributedCalls) };
          var unattributedTotal = Math.max(0, Number(unattributed.total) || 0);
          if (unattributedTotal > 0) {
            accountRows = accountRows.concat([{ nickname: wbsTranslateString('未归属', WBS_LANGUAGE), total: unattributedTotal, calls: Number(unattributed.calls) || 0 }]);
          }
          var tokenBreakdown = (stats.dailyBreakdown || []).map(function (row) {
            return { day: row.day, account: row.account, model: row.model, value: row.total == null ? (row.input || 0) + (row.output || 0) + (row.cacheWrite || 0) : row.total };
          });
          body.innerHTML = '<div class="wbs-token-stats-grid">' +
            '<div><span>调用</span><strong>' + esc(formatTokenCount(totals.calls)) + '</strong></div>' +
            '<div><span>输入</span><strong>' + esc(formatTokenCount(totals.input)) + '</strong></div>' +
            '<div><span>输出</span><strong>' + esc(formatTokenCount(totals.output)) + '</strong></div>' +
            '<div><span>缓存读取</span><strong>' + esc(formatTokenCount(totals.cacheRead)) + '</strong></div>' +
            '<div><span>缓存写入</span><strong>' + esc(formatTokenCount(totals.cacheWrite)) + '</strong></div>' +
            '</div><div class="wbs-token-stats-section"><div class="wbs-token-stats-section-title">每日趋势</div>' + usageTrendChartHtml('每日 Token 趋势', true) + '</div>' +
            usageStackHtml() +
            usageHeatSectionHtml() +
            '<div class="wbs-usage-columns">' +
            usagePieHtml((stats.models || []).map(function (item) { return { label: item.model, value: item.total == null ? (item.input || 0) + (item.output || 0) + (item.cacheWrite || 0) : item.total, calls: item.calls }; }), '模型用量', 'Token 总量', formatTokenCount, '暂无模型数据') +
            usagePieHtml(accountRows.map(function (item) { return { label: resolveAccountLabel({ uid: item.uid || item.account, nickname: item.nickname, phone: item.phone, note: item.note }, item.nickname || item.account), value: item.total == null ? (item.input || 0) + (item.output || 0) + (item.cacheWrite || 0) : item.total, calls: item.calls }; }), '账号用量', 'Token 总量', formatTokenCount, '暂无账号数据') + '</div>' +
            (unattributedTotal > 0 ? '<div class="wbs-credit-stats-note">未归属用量来自已删除会话或跨账号副本 切换账号会转移本机会话归属</div>' : '');
          wireUsagePies(body);
          var tokenNames = Object.create(null);
          ((result && result.accounts) || []).forEach(function (item) { tokenNames[item.uid] = resolveAccountLabel(item, item.uid); });
          if (unattributedTotal > 0) tokenNames[''] = wbsTranslateString('未归属', WBS_LANGUAGE);
          renderUsageBreakdown(body.querySelector('.wbs-trend-panel'), tokenDays, tokenBreakdown, { account: tokenNames, model: Object.create(null) }, tokenTrendState, formatTokenCount);
          renderUsageStack(body.querySelector('.wbs-usage-stack-section'), tokenDays, tokenBreakdown, tokenStackState, formatTokenCount);
          wireUsageHeat(tokenDays);

          hasStats = true;
        }).catch(function (error) { if (!mask.isConnected || serial !== tokenReadSerial) return; if (hasStats) toast('读取失败 ' + (error.message || error), true, root); else body.innerHTML = '<div class="wbs-token-stats-empty">读取失败 ' + esc(error.message || error) + '</div>'; }).finally(function () { if (!mask.isConnected || serial !== tokenReadSerial) return; tokenBusy = false; if (firstLoadTimer) { clearTimeout(firstLoadTimer); firstLoadTimer = null; } mask.querySelectorAll('[data-token-days]').forEach(function (button) { button.disabled = false; }); refreshButton.disabled = false; overlay.hidden = true; });
      }
      if (mask.querySelector('[data-usage-tab].active').getAttribute('data-usage-tab') === 'credit') loadCredits(); else load();
    }

