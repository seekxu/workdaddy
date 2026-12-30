    function closeSessionCopyNotice() {
      var notice = state.sessionCopyNotice;
      if (!notice) return;
      if (notice.timer) clearTimeout(notice.timer);
      if (notice.countdownTimer) clearInterval(notice.countdownTimer);
      if (notice.place) window.removeEventListener('resize', notice.place);
      if (notice.node && notice.node.parentNode) notice.node.remove();
      state.sessionCopyNotice = null;
    }

    function closeSessionCopyDetails() {
      var mask = state.sessionCopyDetailsModal;
      if (!mask) return;
      if (mask.__wbsKeyHandler) document.removeEventListener('keydown', mask.__wbsKeyHandler, true);
      if (mask.parentNode) mask.remove();
      state.sessionCopyDetailsModal = null;
    }

    function sessionCopyFailedItems(job) {
      if (!job) return 0;
      var explicit = Number(job.failedItems);
      if (Number.isFinite(explicit)) return Math.max(0, explicit);
      return Math.max(0, (Number(job.partial) || 0) + (Number(job.failed) || 0));
    }

    function sessionCopyIsNoop(job) {
      if (!job || job.status !== 'done') return false;
      if ((Number(job.copied) || 0) || (Number(job.failed) || 0) ||
          (Number(job.failedItems) || 0) || (Number(job.partial) || 0) ||
          (Number(job.conflicts) || 0)) return false;
      var details = Array.isArray(job.details) ? job.details : [];
      return !details.some(function (item) {
        var status = String(item && item.status || '');
        return status === 'copied' || status === 'failed' || status === 'partial' || status === 'conflict';
      });
    }

    function sessionCopySummaryText(job) {
      return '同步 ' + (Number(job && job.copied) || 0) +
        (job && job.status === 'error' ? ' 任务失败' : ' 失败 ' + (sessionCopyFailedItems(job) + (Number(job && job.conflicts) || 0))) +
        (job && job.warning ? ' ' + job.warning : '');
    }

    function sessionCopyItemFailed(item) {
      var status = String(item && item.status || '');
      return status === 'failed' || status === 'partial' || status === 'conflict';
    }

    function sessionCopyNoticeGroups(job) {
      var details = Array.isArray(job && job.details) ? job.details.slice() : [];
      if (job && job.status === 'error') details.push({ status: 'failed', label: '同步任务', error: job.error || '同步任务异常中断 请稍后重新同步', taskFailure: true });
      return {
        copied: details.filter(function (item) {
          return String(item && item.status || '') === 'copied';
        }),
        failed: details.filter(function (item) {
          return sessionCopyItemFailed(item);
        }),
      };
    }

    function renderSessionCopyNoticeSummary(node, job) {
      node.textContent = '';
      var groups = sessionCopyNoticeGroups(job);
      [
        { key: 'copied', label: '同步成功', className: 'is-copied' },
        { key: 'failed', label: '同步失败', className: 'is-failed' },
      ].forEach(function (definition) {
        var items = groups[definition.key];
        if (!items.length) return;
        var group = document.createElement('div');
        group.className = 'wbs-session-copy-summary-group ' + definition.className;
        var badge = document.createElement('div');
        badge.className = 'wbs-session-copy-summary-label';
        badge.textContent = definition.label + ' ' + items.length;
        group.appendChild(badge);
        items.slice(0, 3).forEach(function (item) {
          var line = document.createElement('div');
          var label = String(item && item.label || '未命名会话');
          line.className = 'wbs-session-copy-summary-line ' + definition.className;
          line.textContent = label;
          line.title = label;
          group.appendChild(line);
        });
        node.appendChild(group);
      });
      node.hidden = !groups.copied.length && !groups.failed.length;
      return groups;
    }

    function sessionCopySizeText(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
      var units = ['B', 'KB', 'MB', 'GB', 'TB'];
      var unit = 0;
      while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
      return (unit ? bytes.toFixed(1) : String(bytes)) + ' ' + units[unit];
    }

    function sessionCopyTransferText(job) {
      // Transfer byte details are intentionally hidden from the user-facing
      // sync notice; the session count and status already communicate progress.
      return '';
    }

    function sessionCopyCountText(value) {
      var number = Number(value);
      return Number.isFinite(number) ? Math.max(0, Math.round(number)).toLocaleString('en-US') : '0';
    }

    function showSessionCopyDetails(job) {
      if (!job) return;
      closeSessionCopyDetails();
      var mask = document.createElement('div');
      mask.className = 'wbs-modal-mask wbs-session-copy-details-modal';
      mask.setAttribute('role', 'presentation');
      var groups = sessionCopyNoticeGroups(job);
      var details = groups.copied.concat(groups.failed);
      var statusLabels = { copied: '已同步', skipped: '已跳过', partial: '部分失败', failed: '失败', conflict: '未同步', running: '处理中' };
      var tabDefs = [
        { id: 'copied', label: '成功', count: details.filter(function (item) { return item && item.status === 'copied'; }).length },
        { id: 'failed', label: '失败', count: details.filter(function (item) { return item && (item.status === 'failed' || item.status === 'partial' || item.status === 'conflict'); }).length },
      ];
      mask.innerHTML = '<div class="wbs-modal wbs-session-copy-details" role="dialog" aria-modal="true" aria-labelledby="wbs-session-copy-details-title">' +
        '<div class="wbs-auto-modal-head"><div><div class="wbs-modal-title" id="wbs-session-copy-details-title">会话同步明细</div><div class="wbs-session-copy-details-summary"></div></div>' +
        '<button type="button" class="wbs-auto-modal-close" data-session-copy-details-close title="关闭" aria-label="关闭"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg></button></div>' +
        '<div class="wbs-model-tabs wbs-session-copy-detail-tabs" role="tablist" aria-label="会话同步结果筛选">' + tabDefs.map(function (tab, index) {
          return '<button type="button" class="wbs-model-tab' + (index === 0 ? ' active' : '') + '" role="tab" aria-selected="' + (index === 0 ? 'true' : 'false') + '" data-session-copy-tab="' + tab.id + '">' + tab.label + ' <span class="wbs-model-tab-count">' + tab.count + '</span></button>';
        }).join('') + '</div>' +
        '<div class="wbs-session-copy-detail-list" role="tabpanel"></div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn wbs-modal-ok" type="button" data-session-copy-details-close>关闭</button></div></div>';
      mask.querySelector('.wbs-session-copy-details-summary').textContent = sessionCopySummaryText(job);
      // 这个弹窗挂在 body（不在 .wbs-root 内），必须走统一挂载入口，
      // 否则低负载模式不会关它的毛玻璃，CodeDaddy 也拿不到面板深色变量。
      mountPersistentOverlay(mask);
      state.sessionCopyDetailsModal = mask;
      var list = mask.querySelector('.wbs-session-copy-detail-list');
      var renderTab = function (tabId) {
        var filtered = details.filter(function (item) {
          var status = String(item && item.status || 'running');
          return tabId === 'failed' ? (status === 'failed' || status === 'partial' || status === 'conflict') : status === tabId;
        });
        var rows = filtered.map(function (item) {
          var status = String(item && item.status || 'running');
          var note = status === 'copied' && item && item.branched ? '已复制分叉副本 原会话已保留' : status === 'conflict' ? '分叉会话尚未同步 请重试' : status === 'partial' ? '部分文件失败' : (item && item.error ? item.error : '');
          if (item && item.warning) note += (note ? ' ' : '') + item.warning;
          return '<div class="wbs-session-copy-detail-row is-' + escAttr(status) + '">' +
            '<span class="wbs-session-copy-detail-status">' + esc(statusLabels[status] || status) + '</span>' +
            '<span class="wbs-session-copy-detail-label" title="' + escAttr(item && item.label || '') + '">' + esc(item && item.label || '未命名会话') + '</span>' +
            (note ? '<span class="wbs-session-copy-detail-note">' + esc(note) + '</span>' : '') +
            (status === 'copied' ? '<span class="wbs-session-copy-detail-size">' + sessionCopySizeText(item && item.totalBytes) + '</span>' : '') +
            '</div>';
        }).join('');
        list.innerHTML = rows || '<div class="wbs-session-copy-detail-empty">当前分类没有会话</div>';
        mask.querySelectorAll('[data-session-copy-tab]').forEach(function (tab) {
          var active = tab.getAttribute('data-session-copy-tab') === tabId;
          tab.classList.toggle('active', active);
          tab.setAttribute('aria-selected', active ? 'true' : 'false');
        });
      };
      renderTab(job.status === 'error' ? 'failed' : 'copied');
      mask.querySelectorAll('[data-session-copy-tab]').forEach(function (tab) {
        tab.addEventListener('click', function () { renderTab(tab.getAttribute('data-session-copy-tab')); });
      });
      var close = function () { closeSessionCopyDetails(); };
      mask.querySelectorAll('[data-session-copy-details-close]').forEach(function (button) { button.addEventListener('click', close); });
      mask.addEventListener('click', function (event) { if (event.target === mask) close(); });
      mask.__wbsKeyHandler = function (event) { if (event.key === 'Escape') close(); };
      document.addEventListener('keydown', mask.__wbsKeyHandler, true);
    }

    function sessionCopyAccountLabel(uid, fallbackName) {
      var key = String(uid || '');
      var account = localAccountByUid(key);
      if (account) return resolveAccountLabel(account, fallbackName || '未命名账号');
      if (fallbackName) return resolveAccountLabel({ uid: key, nickname: fallbackName }, fallbackName);
      return key ? '账号 ' + key.slice(0, 6) : '账号';
    }

    function placeSessionCopyNotice() {
      var notice = state.sessionCopyNotice;
      if (!notice || !notice.node) return;
      var node = notice.node;
      var width = Math.min(348, Math.max(270, window.innerWidth - 24));
      node.style.width = width + 'px';
      var right = parseFloat(fab.style.right);
      var bottom = parseFloat(fab.style.bottom);
      if (!Number.isFinite(right)) right = 22;
      if (!Number.isFinite(bottom)) bottom = 22;
      // Keep the notice aligned with the account panel/floating button even
      // while the panel is open; the panel itself is anchored to the same edge.
      var anchorRight = window.innerWidth - right;
      var anchorTop = state.open ? window.innerHeight - 20 : window.innerHeight - bottom - (fab.offsetHeight || 64) * 0.5;
      var left = Math.max(12, Math.min(window.innerWidth - width - 12, anchorRight - width));
      node.style.left = left + 'px';
      node.style.top = Math.max(12, Math.min(window.innerHeight - node.offsetHeight - 12, anchorTop - node.offsetHeight - 12)) + 'px';
    }

    function renderSessionCopyNotice(job, accountName) {
      if (!job) return;
      if (!state.sessionCopyNotice || state.sessionCopyNotice.jobId !== job.id) {
        closeSessionCopyNotice();
        var node = document.createElement('div');
        node.className = 'wbs-session-copy-notice';
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        node.innerHTML = '<div class="wbs-session-copy-head"><span class="wbs-session-copy-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 1v1"/></svg></span><strong class="wbs-session-copy-title">正在同步会话</strong><button type="button" class="wbs-session-copy-close" aria-label="关闭" title="关闭">×</button></div>' +
          '<div class="wbs-session-copy-route"></div><div class="wbs-session-copy-track" role="progressbar" aria-label="会话同步进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="wbs-session-copy-fill"></span></div><div class="wbs-session-copy-transfer" title="同步数据量"></div><div class="wbs-session-copy-status"></div><div class="wbs-session-copy-summary"></div><div class="wbs-session-copy-actions" hidden><button type="button" class="wbs-session-copy-details-btn" data-session-copy-details>查看明细</button><span class="wbs-session-copy-countdown"></span></div>';
        document.body.appendChild(node);
        state.sessionCopyNotice = { node: node, jobId: job.id, job: null, timer: null, countdownTimer: null, closeScheduled: false, place: placeSessionCopyNotice };
        node.querySelector('.wbs-session-copy-close').addEventListener('click', closeSessionCopyNotice);
        node.querySelector('[data-session-copy-details]').addEventListener('click', function () { showSessionCopyDetails(state.sessionCopyNotice && state.sessionCopyNotice.job); });
        window.addEventListener('resize', placeSessionCopyNotice);
      }
      var notice = state.sessionCopyNotice;
      var node = notice.node;
      notice.job = job;
      var active = job.status === 'queued' || job.status === 'running';
      var total = Math.max(0, Number(job.total) || 0);
      var processed = Math.min(total, Math.max(0, Number(job.processed) || 0));
      var percent = total ? Math.round(processed / total * 100) : (active ? 0 : 100);
      var title = job.status === 'queued' ? '同步等待中' : active ? '正在同步会话' : job.status === 'done' ? '同步完成' : job.status === 'conflict' ? '同步完成 已保留分叉' : job.status === 'partial' ? '同步完成 部分失败' : '同步失败';
      var sourceLabel = sessionCopyAccountLabel(job.sourceUid, job.sourceName);
      var targetLabel = accountName || sessionCopyAccountLabel(job.targetUid, job.targetName);
      var status = active ? '正在把已标记的会话从 ' + sourceLabel + '同步到 ' + targetLabel + '' :
        job.status === 'error' ? (job.error || '同步任务异常中断 请稍后重新同步') : '';
      node.className = 'wbs-session-copy-notice is-' + String(job.status || 'running');
      node.querySelector('.wbs-session-copy-title').textContent = title;
      node.querySelector('.wbs-session-copy-route').textContent = sourceLabel + ' → ' + targetLabel;
      node.querySelector('.wbs-session-copy-status').textContent = status;
      node.querySelector('.wbs-session-copy-status').hidden = !active && job.status !== 'error';
      var summary = node.querySelector('.wbs-session-copy-summary');
      var noticeGroups = null;
      if (active) {
        summary.textContent = '';
        summary.hidden = true;
      } else {
        noticeGroups = renderSessionCopyNoticeSummary(summary, job);
        var hasResultDetails = noticeGroups.copied.length > 0 || noticeGroups.failed.length > 0;
        node.querySelector('[data-session-copy-details]').hidden = !hasResultDetails;
      }
      var transfer = node.querySelector('.wbs-session-copy-transfer');
      transfer.textContent = sessionCopyTransferText(job);
      transfer.hidden = !transfer.textContent;
      var actions = node.querySelector('.wbs-session-copy-actions');
      actions.hidden = active || !(noticeGroups && (noticeGroups.copied.length || noticeGroups.failed.length));
      var track = node.querySelector('.wbs-session-copy-track');
      track.setAttribute('aria-valuenow', String(percent));
      track.setAttribute('aria-valuetext', title + ' ' + processed + '/' + total);
      node.querySelector('.wbs-session-copy-fill').style.width = percent + '%';
      placeSessionCopyNotice();
      if (job.status === 'error') node.querySelector('.wbs-session-copy-countdown').textContent = '请查看明细';
      if (!active && job.status !== 'error' && !notice.closeScheduled) {
        notice.closeScheduled = true;
        var copiedCount = Math.max(0, Number(job && job.copied) || 0);
        var failedCount = sessionCopyFailedItems(job) + (Number(job && job.conflicts) || 0);
        var countdownSeconds = copiedCount || failedCount ? 5 : 3;
        var remaining = countdownSeconds;
        var countdown = node.querySelector('.wbs-session-copy-countdown');
        countdown.textContent = remaining + ' 秒后自动关闭';
        notice.countdownTimer = setInterval(function () {
          remaining--;
          if (remaining > 0) countdown.textContent = remaining + ' 秒后自动关闭';
        }, 1000);
        notice.timer = setBuildTimeout(closeSessionCopyNotice, countdownSeconds * 1000);
      }
    }

    function pollSessionCopyNotice(jobId, accountName) {
      if (state.sessionCopyNoticePollTimer) clearTimeout(state.sessionCopyNoticePollTimer);
      state.sessionCopyNoticePollTimer = null;
      var endpoint = jobId ? '/api/sessions/auto-copy/status?id=' + encodeURIComponent(jobId) : '/api/sessions/auto-copy/active';
      api(endpoint).then(function (result) {
        if (state.open) {
          closeSessionCopyNotice();
          if (state.sessionCopyNoticePollTimer) {
            clearTimeout(state.sessionCopyNoticePollTimer);
            state.sessionCopyNoticePollTimer = null;
          }
          return;
        }
        var job = result && result.job;
        if (!job) {
          // Account switching reloads the renderer before the daemon enqueues
          // its copy job. Keep a short retry window so the new page can catch
          // that job instead of permanently treating the switch as empty.
          if (!jobId && !state.sessionCopyNoticeChecked && state.sessionCopyNoticeActiveAttempts < 10) {
            state.sessionCopyNoticeActiveAttempts++;
            state.sessionCopyNoticePollTimer = setBuildTimeout(function () { pollSessionCopyNotice('', ''); }, 700);
            return;
          }
          state.sessionCopyNoticeChecked = true;
          closeSessionCopyNotice();
          return;
        }
        state.sessionCopyNoticeChecked = true;
        state.sessionCopyNoticeActiveAttempts = 0;
        if (sessionCopyIsNoop(job)) {
          closeSessionCopyNotice();
          if (job.openSessionId) setBuildTimeout(function () { openCopiedSession(job.openSessionId); }, 1000);
          setBuildTimeout(refresh, 900);
          return;
        }
        renderSessionCopyNotice(job, accountName);
        renderSessionCopyProgress(job);
        if (job.status === 'queued' || job.status === 'running') {
          state.sessionCopyNoticePollTimer = setBuildTimeout(function () { pollSessionCopyNotice(job.id, accountName); }, 700);
        } else {
          // Give the newly switched renderer one turn to finish session
          // hydration before invoking the official navigation handler.
          if (job.openSessionId) setBuildTimeout(function () { openCopiedSession(job.openSessionId); }, 1000);
          setBuildTimeout(refresh, 900);
        }
      }).catch(function () {
        if (state.open) return;
        state.sessionCopyNoticePollTimer = setBuildTimeout(function () { pollSessionCopyNotice(jobId, accountName); }, 1200);
      });
    }

    function pollActiveSessionCopyNotice() {
      if (state.sessionCopyNoticeChecked || state.sessionCopyNotice || state.sessionCopyNoticePollTimer) return;
      state.sessionCopyNoticeActiveAttempts = 0;
      pollSessionCopyNotice('', '');
    }

    function pollAutoCopyJob(jobId, accountName) {
      if (!jobId) return;
      pollSessionCopyNotice(jobId, accountName);
    }

    function openCopiedSession(sessionId, startedAt) {
      var id = String(sessionId || '').trim();
      var started = Number(startedAt) || Date.now();
      var attempt = Number(arguments[2]) || 0;
      // A copied row can become visible only after the post-reload session
      // store hydrates. Keep this bounded, but do not treat an emitted jump
      // event as success until the renderer reports the requested session.
      var OPEN_SESSION_TIMEOUT = 15000;
      function shortId(value) {
        var text = String(value || '');
        return text.length > 12 ? text.slice(0, 8) + '…' + text.slice(-4) : text;
      }
      function activationLog(event, extra) {
        try {
          var payload = Object.assign({ event: event, target: shortId(id), attempt: attempt, elapsedMs: Math.max(0, Date.now() - started) }, extra || {});
          console.log('[session-activation] ' + JSON.stringify(payload));
        } catch (_) {}
      }
      if (!id) {
        activationLog('skip-empty-id');
        return;
      }
      if (Date.now() - started >= OPEN_SESSION_TIMEOUT) {
        activationLog('timeout');
        return;
      }

      function isActive() {
        try {
          if (typeof acActiveConversationId === 'function' && String(acActiveConversationId() || '') === id) return true;
        } catch (_) {}
        try {
          var root = document.querySelector('.cr-document[data-root-id]');
          if (root && String(root.getAttribute('data-root-id') || '') === id) return true;
        } catch (_) {}
        // CodeDaddy 的 Agents 页面两个旧投影都没有：选中的会话只体现在宿主侧栏行
        // （agents-conversation-row.is-selected）。不认这一项会把已经切过去的会话当成
        // 没切成功，每隔 350ms 重插一轮点击，持续到 15 秒超时。
        try {
          if (WBS_COMPAT && typeof WBS_COMPAT.getSelectedConversationId === 'function' &&
            String(WBS_COMPAT.getSelectedConversationId(document) || '') === id) return true;
        } catch (_) {}
        return false;
      }

      function currentIds() {
        var sdk = '', dom = '', sel = '';
        try { sdk = typeof acActiveConversationId === 'function' ? String(acActiveConversationId() || '') : ''; } catch (_) {}
        try {
          var root = document.querySelector('.cr-document[data-root-id]');
          dom = root ? String(root.getAttribute('data-root-id') || '') : '';
        } catch (_) {}
        try {
          if (WBS_COMPAT && typeof WBS_COMPAT.getSelectedConversationId === 'function') {
            sel = String(WBS_COMPAT.getSelectedConversationId(document) || '');
          }
        } catch (_) {}
        return { sdk: shortId(sdk), dom: shortId(dom), sel: shortId(sel) };
      }

      // The official adapter owns route/state activation. Its session resource
      // becomes aware of copied rows slightly after the daemon reports done, so
      // poll that API before considering any DOM fallback.
      var activationApi = null;
      try {
        activationApi = WBS_COMPAT && typeof WBS_COMPAT.findConversationActivationApi === 'function'
          ? WBS_COMPAT.findConversationActivationApi(document, {profileId:PROFILE_ID}) : null;
      } catch (_) {}
      function confirmActivation() {
        setBuildTimeout(function () {
          var active = isActive();
          activationLog(active ? 'confirmed' : 'not-confirmed', { current: currentIds() });
          if (active) return;
          if (Date.now() - started < OPEN_SESSION_TIMEOUT) openCopiedSession(id, started, attempt + 1);
        }, 350);
      }
      activationLog('probe', { activationApi: !!activationApi, current: currentIds() });
      if (activationApi) {
        Promise.resolve(activationApi.hasSession(id)).then(function (found) {
          activationLog('has-session', { found: found, current: currentIds() });
          if (found === true || found === null) {
            if (isActive()) {
              activationLog('already-active', { current: currentIds() });
              return;
            }
            var activated = false;
            try { activated = activationApi.activate(id); } catch (_) { activated = false; }
            activationLog('activate-called', { returned: activated, current: currentIds() });
            if (activated && activationApi.authoritative === true) {
              // The official navigation handler emits the renderer's session
              // switch itself. Older WorkBuddy builds do not expose the active
              // id through either projection used by this injector, so a
              // second call is only attempted when a modern resource claimed
              // the target but the active projection did not confirm it.
              activationLog('official-dispatched', { current: currentIds() });
              if (found === true) confirmActivation();
              return;
            }
            // Navigation handlers update the SDK/DOM asynchronously. Confirm
            // the resulting current ID before stopping; otherwise a no-op
            // adapter.emit can make account switching appear successful.
            confirmActivation();
            return;
          }
          if (found === false && activationApi.authoritative === true && attempt >= 4) {
            var lateActivated = false;
            try { lateActivated = activationApi.activate(id); } catch (_) { lateActivated = false; }
            activationLog(lateActivated ? 'official-dispatched-unverified' : 'activate-failed', { current: currentIds() });
            if (lateActivated) {
              // A false resource probe can race session hydration. Confirm the
              // dispatch and retry if the target is still not active.
              confirmActivation();
              return;
            }
          }
          if (Date.now() - started < OPEN_SESSION_TIMEOUT) {
            setBuildTimeout(function () { openCopiedSession(id, started, attempt + 1); }, 500);
          }
        }).catch(function () {
          activationLog('has-session-error', { current: currentIds() });
          if (Date.now() - started < OPEN_SESSION_TIMEOUT) {
            setBuildTimeout(function () { openCopiedSession(id, started, attempt + 1); }, 500);
          }
        });
        return;
      }

      // Older clients have no activation event; retain the narrow DOM fallback
      // for those versions, with the same five-second readiness budget.
      // 优先点宿主侧栏的会话行按钮：行本身只是 draggable 容器、没有 onClick，
      // 点它什么都不会发生；CodeDaddy Agents 页真正的切换入口是行内的
      // .agents-conversation-main 按钮。会话主体节点同样带 data-conversation-id，
      // 点它也不会切换。
      var rowNodes = document.querySelectorAll('.agents-conversation-row[data-conversation-id],.conversation-item[data-conversation-id]');
      var nodes = rowNodes && rowNodes.length ? rowNodes : document.querySelectorAll('[data-conversation-id]');
      for (var i = 0; i < nodes.length; i++) {
        if (String(nodes[i].getAttribute('data-conversation-id') || '') !== id) continue;
        var clickable = nodes[i];
        if (typeof clickable.querySelector === 'function') {
          var mainBtn = clickable.querySelector('.agents-conversation-main');
          if (mainBtn) clickable = mainBtn;
        }
        var rect = clickable.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          var clicked = false;
          try { clickable.click(); clicked = true; } catch (_) {}
          activationLog('dom-click', { returned: clicked, current: currentIds() });
          setBuildTimeout(function () {
            var active = isActive();
            activationLog(active ? 'confirmed' : 'not-confirmed', { source: 'dom', current: currentIds() });
            if (!active && Date.now() - started < OPEN_SESSION_TIMEOUT) openCopiedSession(id, started, attempt + 1);
          }, 350);
          return;
        }
      }
      if (Date.now() - started < OPEN_SESSION_TIMEOUT) {
        activationLog('target-not-mounted', { current: currentIds() });
        setBuildTimeout(function () { openCopiedSession(id, started, attempt + 1); }, 500);
      }
    }

    // token 过期状态：续期窗口阈值跟随账号设置里的提前续期天数（3 / 7 / 14 天，默认 7），
