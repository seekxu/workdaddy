    // ===== 调试：暴露内部状态到 window.__wbsDiag（控制台可调） =====
    // Alt+D 切换调试面板可见。诊断期临时功能，确认修复后可移除。
    window.__wbsDiag = {
      findSendButton: findSendButton,
      findComposer: findComposer,
      isSendDisabled: isSendDisabled,
      composerHasContent: composerHasContent,
      get sendInfo() { var s = findSendButton(); if (!s) return null; var r = s.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), cls: (s.className || '').toString(), dis: !!s.disabled, ariaDis: s.getAttribute('aria-disabled') || '' }; },
      get composerInfo() { var e = findComposer(); if (!e) return null; return { tag: e.tagName, cls: (e.className || '').toString().slice(0, 80), textLen: (e.innerText || e.textContent || '').length }; },
      get sessionHealth() { return { sessionId: sessionHealth.sessionId, observed: sessionHealth.observed, result: sessionHealth.result }; },
      // 会话用量链路的节流计数：正常 / 低负载 / 后台三种情况下的真实执行次数。
      get usagePerf() { return conversationUsage.perf; },
    };
    var debugPanel = document.createElement('div');
    debugPanel.id = 'wbs-debug-panel';
    debugPanel.style.cssText = 'display:none;position:fixed;right:8px;top:8px;z-index:2147483647;background:rgba(0,0,0,.86);color:#fff;font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;padding:9px 12px;border-radius:6px;max-width:420px;white-space:pre-wrap;box-shadow:0 6px 18px rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.1);';
    mountPersistentOverlay(debugPanel);
    function updateDebugPanel() {
      if (!alive) return;
      try {
        var sd = window.__wbsDiag.sendInfo, ed = window.__wbsDiag.composerInfo;
        var sendDis = window.__wbsDiag.isSendDisabled(findSendButton());
        debugPanel.textContent =
          '[WBS DEBUG  Alt+D 切换]\n' +
          'send:    x=' + (sd ? sd.x : '-') + '  dis=' + (sd ? sd.dis : '-') + '  ariaDis=' + (sd ? sd.ariaDis : '-') + '\n' +
          '         cls=' + (sd ? sd.cls.slice(0, 60) : 'null') + '\n' +
          'sendDisabled = ' + sendDis + '\n' +
          'editor:  tag=' + (ed ? ed.tag : '-') + '  textLen=' + (ed ? ed.textLen : '-') + '\n' +
          '         cls=' + (ed ? ed.cls : '-');
      } catch (e) { debugPanel.textContent = 'DEBUG ERR: ' + e.message; }
    }
    function onDebugKey(e) {
      if (e.altKey && (e.key === 'd' || e.key === 'D')) {
        debugPanel.style.display = debugPanel.style.display === 'block' ? 'none' : 'block';
        if (debugPanel.style.display === 'block') updateDebugPanel();
      }
    }
    listen(window, 'keydown', onDebugKey);
    debugTimer = setBuildInterval(updateDebugPanel, 500);
    setBuildTimeout(updateDebugPanel, 250);
    function markHealthGeneration() {
      sessionHealth.observed = true;
      sessionHealth.manualStop = false;
      sessionHealth.generationAt = Date.now();
      sessionHealth.lastBusyAt = Date.now();
      var baseline = readAssistantHealth();
      sessionHealth.baselineAssistantNode = baseline.node;
      sessionHealth.baselineAssistantTextLength = baseline.assistantTextLength;
    }
    function isHealthStopControl(button) {
      if (!button || !button.getAttribute) return false;
      var text = [button.innerText, button.getAttribute('aria-label'), button.getAttribute('title'), button.className].join(' ');
      return /(停止生成|停止|stop|cancel generation)/i.test(text);
    }
    function isHealthSendControl(button) {
      if (!button || !button.getAttribute || (button.closest && button.closest('.wbs-root'))) return false;
      var official = findSendButton();
      if (official && official === button) return true;
      var text = [button.innerText, button.getAttribute('aria-label'), button.getAttribute('title'), button.className].join(' ');
      return /(发送|send|提交)/i.test(text) && !/(重试|retry)/i.test(text);
    }
    listen(document, 'click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('button,[role="button"]') : null;
      if (!button) return;
      if (isHealthStopControl(button) && sessionHealth.observed) {
        sessionHealth.manualStop = true;
        return;
      }
      if (isHealthSendControl(button)) markHealthGeneration();
    }, true);
    listen(document, 'keydown', function (e) {
      if (!e || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      var composer = findComposer();
      if (composer && e.target && (e.target === composer || (e.target.closest && e.target.closest('[contenteditable="true"]') === composer))) {
        markHealthGeneration();
      }
    }, true);
    // The one-second poll is intentional here: observing the whole WorkBuddy body made
    // conversation-heavy pages pay for every React class mutation.
    // —— 会话健康检测已禁用（用户反馈误报「会话疑似异常停止」，见 2026-08-24 记录）：
    //     保留代码与元素，需要时恢复下面两行即可。
    // sessionHealthTimer = setBuildInterval(scanSessionHealth, 1000);
    // setBuildTimeout(scanSessionHealth, 250);
    // 初始同步防休眠状态（设置面板）
    syncSleepState();
    // Account switching reloads the renderer before the copy worker starts.
    // Start independently of the account pane so the floating notice is
    // visible even when the user never opens WorkDaddy's panel after switching.
    try { setBuildTimeout(pollActiveSessionCopyNotice, 250); } catch (e) {}
    // 定期同步（30s）：daemon 重启或外部状态变化后角标保持一致
    sleepSyncTimer = setBuildInterval(syncSleepState, 30000);
    var buildDiag = window.__wbsDiag;
    registerDisposer(function () {
      if (sendObserver) { try { sendObserver.disconnect(); } catch (e) {} sendObserver = null; }
      if (rowObserver) { try { rowObserver.disconnect(); } catch (e) {} rowObserver = null; }
      if (bodyObserver) { try { bodyObserver.disconnect(); } catch (e) {} bodyObserver = null; }
      sessionHealthTimer = null;
    });
    registerDisposer(function () {
      try { if (typeof window.__wbsStopAutomationPicker === 'function') window.__wbsStopAutomationPicker(); } catch (e) {}
      var automationInspector = document.getElementById('wbs-auto-inspector');
      if (automationInspector && automationInspector.__wbsClose) automationInspector.__wbsClose();
      else if (automationInspector) automationInspector.remove();
      var automationPickerStyle = document.getElementById('wbs-automation-picker-style');
      if (automationPickerStyle) automationPickerStyle.remove();
    });
    registerDisposer(function () {
      try { if (typeof window.__wbsStopPicked === 'function') window.__wbsStopPicked(); } catch (e) {}
      var inspector = document.getElementById('wbs-inspector');
      if (inspector && inspector.__wbsClose) inspector.__wbsClose();
      else if (inspector) inspector.remove();
    });
    registerDisposer(function () {
      restoreAvatarDom();
      closeSessionCopyNotice();
      closeSessionCopyDetails();
      if (state.sessionCopyNoticePollTimer) {
        clearTimeout(state.sessionCopyNoticePollTimer);
        state.sessionCopyNoticePollTimer = null;
      }
      root.remove();
      debugPanel.remove();
      document.querySelectorAll('.wbs-fork-button').forEach(function (button) { button.remove(); });
      if (css) css.remove();
      if (window.__wbsDiag === buildDiag) {
        try { delete window.__wbsDiag; } catch (e) { window.__wbsDiag = null; }
      }
    });

    var modelRateLimitObserver = createModelRateLimitObserver({
      discover: function () {
        if (!CAPS.accounts || !WBS_COMPAT || typeof WBS_COMPAT.findConversationControllers !== 'function') return [];
        // CodeDaddy 注入在 IDE workbench，聊天界面是它的 webview（跨进程不可见）。
        // 没有会话宿主节点时直接返回，避免每 5 秒对整页做一次 fiber 遍历；
        // IDE 下的限速由 daemon 读取宿主日志补上（capabilities.modelRateLimitSource=ide-log）。
        if (CAPS.modelRateLimitSource === 'ide-log' &&
            !document.querySelector('.cr-message-list,.conversation-shell,[data-slate-editor]')) return [];
        return WBS_COMPAT.findConversationControllers(document);
      },
      record: acRecordModelRateLimit,
      recordSuccess: acClearModelRateLimit,
      setInterval: setBuildInterval,
      clearInterval: function (timer) { clearInterval(timer); },
    });
    registerDisposer(function () { modelRateLimitObserver.destroy(); });

    // 按钮背景和图标始终跟随发送按钮的主题变量

    // 侧边栏索引分组：在工作目录之上再加一层纯索引，只收窄可见行，不动宿主数据
    // 分组映射来自会话库的 spaces 表；CAPS.sidebarGroups=false（CodeDaddy 无该表）时
    // 整块不挂载：既不打 /api/sidebar-groups/maps，也不会在侧边栏留下点不开的死入口。
    if (CAPS.sidebarGroups !== false) {
      try {
        var sidebarGroups = createSidebarGroups({
          document: document,
          api: api,
          openSession: openCopiedSession,
          normalize: canonicalWorkspaceUI,
          escape: esc,
          escapeAttr: escAttr,
          translate: function (value) {
            return typeof wbsTranslateString === 'function' ? wbsTranslateString(value, WBS_LANGUAGE) : value;
          },
        });
        var stopSidebarGroups = sidebarGroups.start();
        registerDisposer(function () {
          if (stopSidebarGroups) stopSidebarGroups();
          sidebarGroups.destroy();
        });
      } catch (e) {}
    }

    // 每次 WorkDaddy 启动（面板注入）都检查一次更新；结果通过关于页红点和更新卡片提示。
    // 非强制请求会命中 daemon 的 6 小时缓存，客户端频繁重启不会反复打 GitHub API。
    setBuildTimeout(function () {
      if (!lifecycle.alive()) return;
      try { checkForUpdate(false); } catch (_) {}
    }, 1500);

    return { destroy: lifecycle.destroy, alive: lifecycle.alive };
  }

  function registerBuild(instance) {
    if (!instance) return null;
    currentBuild = instance;
    window.__wbsBuilds = window.__wbsBuilds || [];
    window.__wbsBuilds.push(instance);
    return instance;
  }

  var pendingReady = null;
