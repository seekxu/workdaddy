    var displaySleepSwitch = null; // 允许显示器休眠开关（电脑 pane，wirePcPane 赋值）
    var sleepMode = 'allow'; // 当前休眠模式（内存缓存，syncSleepState 更新）
    var sleepUntilDoneCheck = null; // until-done 模式下的空闲检测定时器
    var sleepSessionCache = Object.create(null); // until-done 独立发现的控制器缓存（仅内存）


    // Session sync uses this lightweight lifecycle feed as its dirty source.
    // It is intentionally independent from the optional auto-continue switch:
    // switching accounts must still know which sessions changed when that
    // feature is disabled.
    var sessionDirtyResource = null;
    var sessionDirtyUnsubscribe = null;
    var sessionDirtyRetryTimer = null;
    var sessionDirtyUid = '';
    var sessionDirtyDisposed = false;
    api('/api/current').then(function (current) {
      sessionDirtyUid = String(current && current.uid || '').trim();
    }).catch(function () {});
    function sendSessionDirtyEvents(payload) {
      if (sessionDirtyDisposed) return;
      var body = payload && Array.isArray(payload) ? { events: payload } : (payload || {});
      if (sessionDirtyUid) body.uid = sessionDirtyUid;
      api('/api/sessions/dirty', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).catch(function () {});
    }
    var sessionDirtyTracker = createSessionDirtyTracker(sendSessionDirtyEvents);
    // WorkBuddy 5.7.6 can expose an empty, silent sessionsResource. Keep the
    // sidebar baseline separate so late resource snapshots cannot reset it.
    var sessionDirtySidebarTracker = createSessionDirtyTracker(sendSessionDirtyEvents);
    var sessionDirtySidebarSeen = Object.create(null);
    var sessionDirtySidebarPrimed = false;
    function pollSessionDirtySidebar() {
      if (sessionDirtyDisposed || !WBS_COMPAT || typeof WBS_COMPAT.findConversationListRecords !== 'function') return;
      if (document.visibilityState !== 'visible') return;
      var records;
      try { records = WBS_COMPAT.findConversationListRecords(document); } catch (_) { return; }
      if (!Array.isArray(records) || !records.length) return;
      var updates = records.map(function (record) {
        var value = record || {};
        return {
          id: String(value.id || value.sessionId || value.conversationId || '').trim(),
          title: String(value.title || value.name || ''),
          customTitle: String(value.customTitle || value.custom_title || ''),
          updatedAt: Number(value.sortAt || value.updatedAt || value.updated_at || 0),
        };
      }).filter(function (update) { return !!update.id; });
      if (!updates.length) return;
      if (!sessionDirtySidebarPrimed) {
        sessionDirtySidebarTracker.baseline(updates);
        sessionDirtySidebarPrimed = true;
      } else {
        updates.forEach(function (update) {
          update.event = sessionDirtySidebarSeen[update.id] ? 'sessionUpdated' : 'sessionCreated';
          sessionDirtySidebarTracker.observe(update);
        });
      }
      updates.forEach(function (update) { sessionDirtySidebarSeen[update.id] = true; });
    }
    function sessionDirtyResourceRecords(resource) {
      if (!resource || typeof resource.list !== 'function') return null;
      try {
        var result = resource.list();
        return Promise.resolve(result).then(function (value) {
          if (Array.isArray(value)) return value;
          if (!value || typeof value !== 'object') return [];
          return value.agents || value.sessions || value.conversations || value.records || [];
        });
      } catch (_) { return null; }
    }
    function bindSessionDirtyMonitor() {
      if (sessionDirtyResource || !WBS_COMPAT || typeof WBS_COMPAT.findSessionsResource !== 'function') return !!sessionDirtyResource;
      var resource = null;
      try { resource = WBS_COMPAT.findSessionsResource(document); } catch (_) {}
      if (!resource) {
        if (!sessionDirtyRetryTimer) sessionDirtyRetryTimer = setTimeout(function () {
          sessionDirtyRetryTimer = null;
          bindSessionDirtyMonitor();
        }, 1500);
        return false;
      }
      sessionDirtyResource = resource;
      sessionDirtyUnsubscribe = subscribeSessionMonitorResource(resource, function (update) {
        sessionDirtyTracker.observe(update);
      });
      var snapshot = sessionDirtyResourceRecords(resource);
      if (snapshot) snapshot.then(function (records) {
        if (!sessionDirtyDisposed) sessionDirtyTracker.baseline(records);
      }).catch(function () {});
      return true;
    }
    bindSessionDirtyMonitor();
    pollSessionDirtySidebar();
    var sessionDirtySidebarLastPoll = Date.now();
    var sessionDirtySidebarTimer = setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      // 低负载模式下降频：心跳不变，真正遍历会话列表的间隔拉到 15 秒。
      var now = Date.now();
      if (now - sessionDirtySidebarLastPoll < wbsLitePollGap(5000)) return;
      sessionDirtySidebarLastPoll = now;
      pollSessionDirtySidebar();
    }, 5000);
    registerDisposer(function () {
      sessionDirtyDisposed = true;
      clearInterval(sessionDirtySidebarTimer);
      sessionDirtySidebarTracker.destroy();
      sessionDirtySidebarSeen = Object.create(null);
      if (sessionDirtyRetryTimer) { clearTimeout(sessionDirtyRetryTimer); sessionDirtyRetryTimer = null; }
      if (typeof sessionDirtyUnsubscribe === 'function') {
        try { sessionDirtyUnsubscribe(); } catch (_) {}
      }
      sessionDirtyUnsubscribe = null;
      sessionDirtyResource = null;
      sessionDirtyTracker.destroy();
    });


    // ===== 模型限流上报（renderer 侧结构化错误 -> daemon 限流表）=====
    var acRateLimitRecorded = Object.create(null);
    var acCurrentUidPromise = null;
    function currentAccountUidForLimit() {
      if (!acCurrentUidPromise) {
        acCurrentUidPromise = api('/api/current').then(function (current) {
          var uid = String(current && current.uid || '').trim();
          if (!uid) throw new Error('Current account is not ready');
          return uid;
        }).catch(function (error) { acCurrentUidPromise = null; throw error; });
      }
      return acCurrentUidPromise;
    }
    function acRecordModelRateLimit(snapshot) {
      if (!snapshot) return;
      var code = Number(snapshot.errorCode);
      if ((code !== 6000 && code !== 6004) || (code === 6000 && !snapshot.rateLimited) ||
          (code === 6004 && snapshot.limitType !== 'usage')) return;
      var modelId = String(snapshot.errorRequestModelId || 'unknown-model').slice(0, 160);
      var errorStartedAt = Number(snapshot.errorStartedAt);
      if (!Number.isSafeInteger(errorStartedAt) || errorStartedAt <= 0) errorStartedAt = 0;
      var signature = [snapshot.conversationId, snapshot.assistantId, modelId, code, snapshot.errorResetAt || ''].join('|');
      if (acRateLimitRecorded[signature]) return;
      acRateLimitRecorded[signature] = 'pending';
      currentAccountUidForLimit().then(function (uid) {
        return api('/api/model-rate-limit', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            uid: uid,
            modelId: modelId,
            modelName: snapshot.errorModelName || modelId,
            resetAt: snapshot.errorResetAt || null,
            errorStartedAt: errorStartedAt || null,
            reasonCode: code,
            source: 'renderer-error',
          }),
        }).then(function () {
          acRateLimitRecorded[signature] = true;
          try { window.dispatchEvent(new Event('workdaddy:accounts-updated')); } catch (_) {}
        });
      }).catch(function () { delete acRateLimitRecorded[signature]; });
    }
    function acClearModelRateLimit(modelId) {
      var model = String(modelId || '').trim().slice(0, 160);
      if (!model) return;
      currentAccountUidForLimit().then(function (uid) {
        return api('/api/model-rate-limit/clear', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uid: uid, modelId: model }),
        });
      }).then(function (result) {
        if (!result || !result.removed) return;
        try { window.dispatchEvent(new Event('workdaddy:accounts-updated')); } catch (_) {}
      }).catch(function () {});
    }

    // ===== 当前激活会话 / 切换前会话 ID =====
    function acActiveConversationId() {
      try {
        var conversations = window.wb && window.wb.conversations;
        var officialId = conversations && conversations.currentId;
        if (officialId) return String(officialId);
        if (conversations && 'currentId' in conversations) return '';
      } catch (e) {}
      if (PROFILE_ID === 'codebuddy-cn' || PROFILE_ID === 'codebuddy-intl') {
        try {
          var nativeAdapter = WBS_COMPAT.findQueueAdapter(document);
          var nativeId = nativeAdapter && nativeAdapter.adapter && nativeAdapter.adapter.currentActiveSessionId;
          if (nativeId) return String(nativeId);
        } catch (_) {}
        try { return String(WBS_COMPAT.getSelectedConversationId(document) || ''); } catch (_) {}
        return '';
      }
      try {
        var a = window.__wbsAdapter;
        if (a && a.currentActiveSessionId) return a.currentActiveSessionId;
      } catch (e) {}
      try {
        var u = new URL(location.href);
        var q = u.searchParams.get('conversationId') || u.searchParams.get('conversation_id');
        if (q) return q;
      } catch (e) {}
      try {
        var sel = document.querySelector(
          '[data-conversation-id].active,[data-conversation-id][aria-selected="true"],' +
          '[class*="conversation"][class*="active"],[data-conversation-id][class*="active"]'
        );
        var id = sel && (sel.getAttribute('data-conversation-id') || sel.getAttribute('data-id'));
        if (id) return id;
      } catch (e) {}
      return '';
    }
    function acSwitchConversationId() {
      var id = acActiveConversationId();
      if (id) return String(id);
      try {
        var root = document.querySelector('.cr-document[data-root-id]');
        id = root && root.getAttribute('data-root-id');
        if (id) return String(id);
      } catch (_) {}
      try {
        var selected = document.querySelector(
          '[data-conversation-id].active,[data-conversation-id][aria-selected="true"],' +
          '[data-conversation-id][class*="active"]'
        );
        id = selected && (selected.getAttribute('data-conversation-id') || selected.getAttribute('data-id'));
        if (id) return String(id);
      } catch (_) {}
      return '';
    }

    // ===== ConversationController 运行态快照（供休眠看门狗与模型限流使用）=====
    function acControllerSnapshot(controller) {
      if (!controller) return null;
      try {
        var session = typeof controller.getSessionViewState === 'function' ? controller.getSessionViewState() : null;
        var messageState = controller.messageStore && typeof controller.messageStore.getState === 'function'
          ? controller.messageStore.getState() : {};
        return {
          conversationId: String(controller.conversationId || ''),
          blocked: !!(session && (session.isPending || session.state === 'pending')),
          busy: !!(session && (session.isBusy || session.isRunActive || session.isTurnActive || session.isSending || session.isPending)) ||
            !!messageState.streamingRequestId || !!messageState.streamingMessageId,
          hydrating: !!(session && (session.isHydrating || (session.viewHistoryRestorePhase && session.viewHistoryRestorePhase !== 'idle'))),
        };
      } catch (_) { return null; }
    }


    function getSleepMode() {
      var r = pcPane && pcPane.querySelector('input[name="wbs-sleep-mode"]:checked');
      return r ? r.value : sleepMode;
    }
    // POST 休眠设置（模式 + 显示器开关）
    function postSleepMode(mode, displaySleep) {
      return api('/api/sleep-mode', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: mode, displaySleep: displaySleep }),
      }).then(function (d) {
      var map = { allow: '允许电脑睡眠 系统默认', keep: '持续禁止睡眠 保持唤醒', 'until-done': '会话结束后自动睡眠 暂禁睡眠' };
      toast('睡眠模式已切换为 ' + (map[mode] || mode) + '' + (displaySleep ? ' 显示器可单独睡眠' : ''), false, root);
        syncSleepState();
        return d;
      }).catch(function (e) {
        toast('设置失败: ' + (e.message || e), true, root);
        syncSleepState();
      });
    }
    // 旧客户端无控制器时的休眠兜底：只检查当前激活会话的 DOM 信号。
    // 正常路径由 isAnySessionBusy() 通过所有已发现 ConversationController 判断，
    // 因此这里只保留兼容旧版 DOM 的最后降级分支。
    function isSessionBusy(lockedId) {
      try {
        var activeId = acActiveConversationId();
        // 无任何激活会话（或锁定的会话已不是当前会话）→ 视为该会话已结束
        if (!activeId) return { busy: false, sessionId: activeId || '' };
        if (lockedId && String(lockedId) !== String(activeId)) return { busy: false, sessionId: activeId };
        // 停止按钮（5.4.4 实测）：发送按钮在生成中变身为 cr-send-button--sending/--stop，aria-label=「停止」，
        // 位于输入区 cr-input-toolbar（全局唯一当前会话输入区）；兜底 cr-btn-stop/cb-stop/_stop_。
        var stops = document.querySelectorAll(
          '.cr-send-button.cr-send-button--sending,' +
          '.cr-send-button[class*="--stop"],' +
          '[aria-label*="停止"],[aria-label*="stop"],' +
          '[class*="cr-btn-stop"],[class*="cb-stop"],[class*="_stop_"]'
        );
        // 只认可见的（生成中场必然可见）
        for (var si = 0; si < stops.length; si++) {
          var rc = stops[si].getBoundingClientRect();
          if (rc.height > 0 && rc.width > 0) return { busy: true, sessionId: activeId };
        }
        // 兜底：当前会话消息区内 reasoning streaming 存在
        var rootEl = document.querySelector('.cr-message-list, .cr-conversation-timeline, .conversation-timeline');
        var container = rootEl || document;
        var secs = container.querySelectorAll ? container.querySelectorAll(
          'section[class*=_assistantReasoning_][class*=_streaming_],' +
          '[class*="_assistantReasoning_"][data-wbs-theme-state="streaming"]'
        ) : [];
        if (secs.length > 0) return { busy: true, sessionId: activeId };
        return { busy: false, sessionId: activeId };
      } catch (e) { return { busy: false, sessionId: acActiveConversationId ? acActiveConversationId() : '' }; }
    }
    // until-done（会话结束后自动睡眠）模式：探测所有已发现会话的运行状态，供 daemon 判定会话是否全部结束。
    var sleepUntilDoneSession = null; // 兼容旧字段；全量模式不再锁定单一会话
    function discoverSleepSessionBusy() {
      var wantedIds = arguments[0];
      var controllers = [];
      try {
        if (WBS_COMPAT && typeof WBS_COMPAT.findConversationControllers === 'function') {
          controllers = WBS_COMPAT.findConversationControllers(document) || [];
        }
      } catch (_) {}
      var seen = Object.create(null);
      var busy = false;
      var now = Date.now();
      for (var i = 0; i < controllers.length; i++) {
        var controller = controllers[i];
        var id = controller && controller.conversationId ? String(controller.conversationId) : '';
        if (!id) continue;
        seen[id] = true;
        var cached = sleepSessionCache[id] || (sleepSessionCache[id] = { controller: controller, lastSeen: now, wasBusy: false });
        cached.controller = controller;
        cached.lastSeen = now;
        var snapshot = acControllerSnapshot(controller);
        cached.wasBusy = !!(snapshot && (snapshot.busy || snapshot.blocked || snapshot.hydrating));
        if (cached.wasBusy && (!wantedIds || wantedIds[id])) busy = true;
      }
      Object.keys(sleepSessionCache).forEach(function (id) {
        var cached = sleepSessionCache[id];
        if (seen[id]) return;
        // Virtualized background conversations may be absent for one scan.
        if (cached.wasBusy && (!wantedIds || wantedIds[id]) && now - cached.lastSeen < 15000) busy = true;
        else if (now - cached.lastSeen >= 15000) delete sleepSessionCache[id];
      });
      return busy;
    }
    function isAnySessionBusy() {
      if (discoverSleepSessionBusy()) return true;
      return !!isSessionBusy(null).busy;
    }
    function isAnySessionBusyForIds(ids) {
      var wanted = Object.create(null);
      if (Array.isArray(ids)) {
        for (var i = 0; i < ids.length; i++) {
          var id = String(ids[i] || '').trim();
          if (id) wanted[id] = true;
        }
      }
      if (!Object.keys(wanted).length) return isAnySessionBusy();
      if (discoverSleepSessionBusy(wanted)) return true;
      var activeId = typeof acActiveConversationId === 'function' ? acActiveConversationId() : '';
      return !!(activeId && wanted[String(activeId)] && isSessionBusy(activeId).busy);
    }
    var sessionBusyProbe = function () { return alive ? isAnySessionBusy() : null; };
    var sessionBusyIdsProbe = function (ids) { return alive ? isAnySessionBusyForIds(ids) : null; };
    window.__wbsAnySessionBusy = sessionBusyProbe;
    window.__wbsSessionsBusy = sessionBusyIdsProbe;
    registerDisposer(function () { if (window.__wbsAnySessionBusy === sessionBusyProbe) delete window.__wbsAnySessionBusy; });
    registerDisposer(function () { if (window.__wbsSessionsBusy === sessionBusyIdsProbe) delete window.__wbsSessionsBusy; });
    // until-done（会话结束后自动睡眠）：会话探测、空闲计时、自动睡眠与恢复统一由 daemon 看门狗判定；
    // 前端只同步模式变化并提示一次，避免绕过空闲计时或与 daemon 重复提交。
    function startUntilDoneCheck() {
      if (sleepUntilDoneCheck) return;
      sleepUntilDoneSession = null;
      sleepUntilDoneCheck = setBuildInterval(function () {
        if (!alive) { stopUntilDoneCheck(); return; }
        if (sleepMode !== 'until-done') { stopUntilDoneCheck(); return; }
        api('/api/sleep-mode').then(function (d) {
          if (!alive || !d || !d.mode) return;
          // 已发起睡眠、等待唤醒校验：模式文件先写成了 allow，这里不能当成已切换，
          // 保持 until-done 界面直到 daemon 确认真正睡过或判定未生效
          if (d.pendingSleep) { updateSleepStatus(d); return; }
          if (d.mode === sleepMode) { updateSleepStatus(d); return; }
          var previous = sleepMode;
          var change = d.lastChange;
          sleepMode = d.mode;
          stopUntilDoneCheck();
          updateSleepStatus(d);
          syncSleepState();
          if (previous === 'until-done' && d.mode === 'allow') {
            if (change && change.type === 'fallback') {
              toast('无法确认会话状态或用户空闲 已恢复允许电脑睡眠 本次未主动睡眠', false, root);
            } else {
              toast('已自动睡眠 当前为允许电脑睡眠', false, root);
            }
          }
        }).catch(function () {});
      }, 3000);
    }
    function stopUntilDoneCheck() {
      if (sleepUntilDoneCheck) { clearInterval(sleepUntilDoneCheck); sleepUntilDoneCheck = null; }
      sleepUntilDoneSession = null;
      sleepSessionCache = Object.create(null);
    }
    registerDisposer(function () { stopUntilDoneCheck(); });
    function formatSleepRemain(ms) {
      var total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
      var m = Math.floor(total / 60);
      var s = total % 60;
      return m > 0 ? (m + ' 分 ' + s + ' 秒') : (s + ' 秒');
    }
    // 休眠状态行：让用户看到监控是否真的在运行、当前在等什么、异常或回退原因
    function updateSleepStatus(d) {
      var el = pcPane && pcPane.querySelector('#wbs-sleep-status');
      if (!el) return;
      var text = '';
      var warn = false;
      var phase = d && d.status ? d.status.phase : '';
      if (d && d.pendingSleep) {
        text = '条件已满足 正在进入睡眠';
      } else if (d && d.mode === 'until-done') {
        if (!d.active || d.keepAwakeError) {
          text = d.keepAwakeError ? '保持唤醒进程异常退出 请重新选择模式' : '保持唤醒未生效 请重新选择模式';
          warn = true;
        } else if (phase === 'busy') {
          text = '监控中 会话运行中 保持唤醒';
        } else if (phase === 'ended-waiting') {
          var remain = d.status ? d.status.idleRemainingMs : null;
          text = (typeof remain === 'number' && remain > 0)
            ? ('全部会话已结束 距自动睡眠还差 ' + formatSleepRemain(remain))
            : '全部会话已结束 即将自动睡眠';
        } else if (phase === 'unknown') {
          var unknownRemain = d.status ? d.status.unknownRemainingMs : null;
          text = (typeof unknownRemain === 'number')
            ? ('无法确认会话状态或空闲 保持唤醒 将在 ' + formatSleepRemain(unknownRemain) + ' 后回退')
            : '无法确认会话状态或空闲 保持唤醒';
        } else if (phase === 'cooldown') {
          var cooldown = d.status ? d.status.cooldownRemainingMs : 0;
          text = '自动睡眠未生效 保持唤醒 将在 ' + formatSleepRemain(cooldown) + ' 后重试';
          warn = true;
        } else if (phase === 'sleeping') {
          text = '条件已满足 正在进入睡眠';
        } else {
          text = '监控中';
        }
      } else if (d && d.mode === 'keep' && (!d.active || d.keepAwakeError)) {
        text = d.keepAwakeError ? '保持唤醒进程异常退出 请重新选择模式' : '保持唤醒未生效 请重新选择模式';
        warn = true;
      }
      el.textContent = text ? wbsTranslateString(text, WBS_LANGUAGE) : '';
      el.style.display = text ? '' : 'none';
      el.classList.toggle('is-warn', !!warn);
    }
    // 同步防休眠状态：三模式 radio + 显示器开关 + 状态文字（daemon 重启/状态变化后保持一致）
    function syncSleepState() {
      api('/api/sleep-mode')
        .then(function (d) {
          if (!d || !d.mode) return;
          if (d.pendingSleep) { updateSleepStatus(d); return; }
          sleepMode = d.mode;
          if (pcPane) {
            var r = pcPane.querySelector('input[name="wbs-sleep-mode"][value="' + d.mode + '"]');
            if (r) r.checked = true;
            syncSleepSegActive();
            if (displaySleepSwitch) displaySleepSwitch.checked = !!d.displaySleep;
            // 允许显示器休眠仅在「持续禁止休眠」下展示，其余模式（含 until-done）不展示
            var drow = pcPane.querySelector('#wbs-display-sleep-row');
            if (drow) drow.style.display = d.mode === 'keep' ? '' : 'none';
          }
          var fab = root.querySelector('.wbs-fab');
          if (fab) fab.setAttribute('title', WBS_BRAND);
          // until-done 模式：开启任务空闲检测；其他模式关闭
          if (d.mode === 'until-done') startUntilDoneCheck(); else stopUntilDoneCheck();
          updateSleepStatus(d);
        })
        .catch(function () {});
    }
