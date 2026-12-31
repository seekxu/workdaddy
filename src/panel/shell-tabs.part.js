    // ===== Tab 懒加载 =====
    // 集中登记每个 Tab 的 pane 与构建函数，只有用户真正切到该 Tab 时才构建，避免注入时提前渲染隐藏面板。
    var PANE_BY_TAB = {
      theme: themePane,
      sessions: sessionsPane,
      automations: automationPane,
      pc: pcPane,
      about: aboutPane,
    };
    var PANE_BUILDERS = {
      theme: buildThemePane,
      sessions: buildSessionsPane,
      automations: buildAutomationPane,
      pc: buildPcPane,
      about: buildAboutPane,
    };
    /** 按需构建指定 Tab：仅当 pane 存在且未构建时执行一次，返回本次是否真正触发了构建。 */
    function ensurePaneBuilt(name) {
      var pane = PANE_BY_TAB[name];
      var builder = PANE_BUILDERS[name];
      if (!pane || pane.dataset.built || typeof builder !== 'function') return false;
      var markTime = function () {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      };
      var startedAt = markTime();
      try {
        builder();
      } catch (error) {
        // 构建失败时清掉 built，允许下次切换重试；否则面板会永久空白。
        try { delete pane.dataset.built; } catch (_) {}
        try { console.error('[panel] tab=' + name + ' build failed: ' + (error && error.message || error)); } catch (_) {}
        return false;
      }
      try {
        var cost = markTime() - startedAt;
        console.log('[panel] tab=' + name + ' build=' + Math.round(cost) + 'ms');
      } catch (_) {}
      return true;
    }

    // ===== Tab 切换 =====
    function switchTab(name) {
      if (typeof closeAccountNotePopover === 'function') closeAccountNotePopover();
      var tabs = root.querySelectorAll('.wbs-tab');
      var panes = root.querySelectorAll('.wbs-pane');
      for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('active', tabs[i].getAttribute('data-tab') === name);
      for (var j = 0; j < panes.length; j++) panes[j].classList.toggle('active', panes[j].getAttribute('data-pane') === name);
      if (name === 'theme') {
        // 主题页有个壁纸卡片显隐必须跟随当前主题刷新，与是否首次构建无关。
        ensurePaneBuilt(name);
        syncWallpaperCardVisibility(currentThemeId);
        // CodeDaddy 的主题以官方 agents.settings 为准：每次打开主题页都重新对一次，
        // 避免官方设置改过之后面板仍显示旧选项。
      } else if (name === 'sessions' && sessionsPane) {
        // 首次构建自带首屏加载；已构建则只做静默刷新，不重复启动轮询。
        if (!ensurePaneBuilt(name)) refreshSessionsSilently();
        // 新增定时任务只在按钮上挂数字，不主动弹窗。
        if (typeof refreshOfficialTaskBadge === 'function') refreshOfficialTaskBadge();
      } else if (name === 'automations' && automationPane) {
        // 首次构建完成发现列表加载；已构建则复用现有发现刷新入口。
        if (!ensurePaneBuilt(name) && automationPane.__wbsRefreshDiscovery) automationPane.__wbsRefreshDiscovery();
      } else {
        // enhance/pc/about/settings 只按需构建，不做额外刷新。
        ensurePaneBuilt(name);
      }
    }
    var tabBtns = root.querySelectorAll('.wbs-tab');
    for (var ti = 0; ti < tabBtns.length; ti++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          switchTab(btn.getAttribute('data-tab'));
        });
      })(tabBtns[ti]);
    }

    function buildAutomationPane() {
      if (!automationPane) return;
      automationPane.dataset.built = '1';
      var automationState = { tasks: [], runs: [], examples: [], selected: {}, batchMode: false, editingId: null, reviewPollTimer: null, reviewingId: null, stopping: {}, agentDraft: '', agentCreating: false, discovery: null, discoveryLoading: true, discoveryError: '', accountContext: null, renderSignature: '', serverSignature: '', watchTimer: null, watchToken: 0, watchStopped: false, watchAbort: null };
      function comparePackageVersions(left, right) {
        var a = String(left || '').split('.').map(Number), b = String(right || '').split('.').map(Number);
        for (var i = 0; i < Math.max(3, a.length, b.length); i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0) ? 1 : -1; }
        return 0;
      }
      function importedPackage(task) {
        var info = task && task['x-workdaddy-import'];
        return info && info.kind === 'local-file' && info.packageId && info.packageVersion ? info : null;
      }
      function installedPackage(packageId) {
        if (!packageId) return null;
        for (var i = 0; i < automationState.tasks.length; i++) {
          var info = importedPackage(automationState.tasks[i]);
          if (info && info.packageId === packageId) return automationState.tasks[i];
        }
        return null;
      }
      function updateForTask(task) {
        var info = importedPackage(task);
        if (!info || !automationState.discovery) return null;
        var latest = (automationState.discovery.tasks || []).filter(function (item) { return item.packageId === info.packageId && item.compatible !== false; })[0];
        return latest && comparePackageVersions(latest.packageVersion, info.packageVersion) > 0 ? latest : null;
      }
      function defaultTask() {
        return { schemaVersion: 3, id: 'task_' + Date.now().toString(36), name: '新自动化任务', description: '', enabled: true, concurrency: { policy: 'skip' }, trigger: { type: 'manual', oncePerNavigation: true }, variables: {}, steps: [] };
      }
      function triggerBadgesHtml(task) {
        var trigger = task.trigger || {};
        var types = Array.isArray(trigger.types) ? trigger.types : [trigger.type || 'manual'];
        var names = types.filter(function (type) { return type !== 'manual'; }).map(function (type) { return ({ pageReady: '页面就绪', pageLoaded: '页面加载', accountSwitched: '账号切换后', clientLoaded: '客户端加载', panelOpened: '打开面板' })[type] || type; });
        var schedule = task.schedule || {};
        if (schedule.type === 'interval') names.push('每 ' + schedule.minutes + ' 分钟');
        if (schedule.type === 'daily') names.push('每天 ' + schedule.time);
        if (schedule.type === 'weekly') names.push((schedule.days || []).map(function (day) { return ['周日','周一','周二','周三','周四','周五','周六'][day]; }).join(' ') + ' ' + schedule.time);
        if (schedule.type === 'monthly') names.push('每月 ' + schedule.day + ' 日 ' + schedule.time);
        if (schedule.type === 'once') names.push('单次 ' + String(schedule.at || '').replace('T', ' '));
        if (!names.length) names.push('手动触发');
        return names.map(function (name) { return '<span class="wbs-auto-trigger-chip">' + esc(name) + '</span>'; }).join('');
      }
      var WBS_AUTO_BLOCK_LABELS = {
        'dom.find': '页面元素查找', 'dom.click': '页面元素点击', 'dom.wait': '页面元素等待',
        'dom.readText': '页面文本读取', 'dom.readAttribute': '页面属性读取',
        'session.create': '宿主会话创建', 'session.sendCurrent': '宿主会话发送',
        'session.waitReply': '宿主会话回复等待', 'session.wait': '宿主会话等待',
        'account.forEach.switch': '宿主账号切换', 'notify.session': '宿主会话通知',
        'notify.afterAllTasks': '全部任务完成汇报'
      };
      function standaloneOpLabel(op) {
        return wbsTranslateString(WBS_AUTO_BLOCK_LABELS[op] || '不支持的操作', WBS_LANGUAGE) + ' ' + String(op || '');
      }
      function standaloneBlockingOps(task) {
        var ops = task && Array.isArray(task.standaloneBlockingOps) ? task.standaloneBlockingOps : null;
        if (ops) return ops.filter(function (op) { return typeof op === 'string' && op; });
        return task && task.standaloneRunnable === false ? ['不支持的操作'] : [];
      }
      function taskStatusLabel(task, run, stopping) {
        if (task.compatible === false) return '任务不兼容';
        if (stopping) return '正在停止';
        if (run && run.status === 'running') {
          var phases = { queued: '排队中', 'waiting-sync': '等待会话同步', 'switching-account': '切换账号中', 'syncing-sessions': '同步会话中', 'restoring-account': '恢复原账号', stopping: '正在安全停止', 'stopping-sync': '等待同步安全收尾' };
          var label = phases[run.phase] || '执行中';
          return label + (run.sync ? ' ' + run.sync.processed + '/' + run.sync.total : '');
        }
        if (!task.enabled) return '已停用';
        if (WDD_STANDALONE && task.standaloneRunnable === false) return '独立应用暂不支持';
        var events = task.trigger && (Array.isArray(task.trigger.types) ? task.trigger.types : [task.trigger.type]) || [];
        if (task.schedule && task.schedule.type === 'once' && new Date(task.schedule.at).getTime() + 60000 <= Date.now() && !events.some(function (type) { return type && type !== 'manual'; })) return '定时已结束';
        return task.manualRunnable ? '手动运行' : '等待触发';
      }
      function runProgressInfo(run) {
        var p = run && run.progress;
        if (!p || typeof p !== 'object') return null;
        var total = Math.max(0, Number(p.total) || 0);
        var current = Math.max(0, Number(p.current) || 0);
        if (total > 0) current = Math.min(current, total);
        var label = String(p.label || '').trim();
        var account = String(p.account || '').trim();
        if (!total && !label && !account) return null;
        return { total: total, current: current, label: label, account: account, percent: total > 0 ? Math.max(0, Math.min(100, Math.round(current / total * 100))) : 0 };
      }
      function runMaskAccount(value) {
        var s = String(value == null ? '' : value).trim();
        if (!s || /\*/.test(s)) return s;
        if (/^\d{7,}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(-4);
        return s.length > 10 ? s.slice(0, 6) : s;
      }
      function runFailureReason(item) {
        return String(item && (item.reason || item.text) || '')
          .replace(/\r?\n/g, ' ')
          .replace(/bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer 已隐藏')
          .replace(/(authorization|cookie|token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1 已隐藏')
          .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '凭据已隐藏')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
      }
      function runStatsInfo(run) {
        var p = run && run.progress;
        var summary = run && run.summary && typeof run.summary === 'object' ? run.summary : null;
        var successItems = summary && Array.isArray(summary.success) ? summary.success : [];
        var failedItems = summary && Array.isArray(summary.failed) ? summary.failed.slice(0, 100) : [];
        var conversationIds = summary && Array.isArray(summary.conversationIds) ? summary.conversationIds.slice(0, 100) : [];
        var success = Math.max(0, Number(p && p.success) || 0, successItems.length);
        var failed = Math.max(0, Number(p && p.failed) || 0, failedItems.length);
        var progressFailures = p && Array.isArray(p.failures) ? p.failures.slice(0, 100) : [];
        var seenFailure = Object.create(null);
        var allFailures = failedItems.concat(progressFailures).filter(function (item) {
          var key = String(item && item.account || '') + '|' + runFailureReason(item);
          if (!key || seenFailure[key]) return false;
          seenFailure[key] = 1; return true;
        });
        var phoneFailures = allFailures.filter(function (item) {
          var acct = String(item && item.account || '').trim();
          return /\*/.test(acct) || /^\d{7,}$/.test(acct);
        });
        var failures = phoneFailures.length ? phoneFailures : allFailures;
        if (!failures.length && (Number(p && p.failed) > 0 || (run && (run.failureReason || run.error)))) {
          failures = [{ account: '', reason: String((run && (run.failureReason || run.error)) || '账号执行失败') }];
        }
        failed = failures.length || failed;
        if (!summary && !success && !failed && !failures.length && !conversationIds.length) return null;
        return { success: success, failed: failed, failures: failures, conversationIds: conversationIds };
      }
      function runStatsHtml(stats) {
        if (!stats || !stats.success) return '';
        return '<div class="wbs-auto-run-stats"><span class="wbs-auto-run-stat success">' +
          esc(wbsTranslateString('成功运行 ' + stats.success + ' 个账号', WBS_LANGUAGE)) + '</span></div>';
      }
      function runFailureReasonsHtml(stats) {
        var items = stats && Array.isArray(stats.failures) ? stats.failures : [];
        if (!items.length) return '';
        return '<div class="wbs-auto-run-reasons"><div class="wbs-auto-run-reasons-title">' + esc(wbsTranslateString('失败原因', WBS_LANGUAGE)) + '</div>' +
          items.map(function (item) {
            return '<div class="wbs-auto-run-reason failed"><span class="wbs-auto-run-reason-account">' + esc(runMaskAccount(item && item.account)) + '</span>' +
              '<span class="wbs-auto-run-reason-text">' + esc(wbsTranslateString(runFailureReason(item), WBS_LANGUAGE)) + '</span></div>';
          }).join('') + '</div>';
      }
      function runConversationIdsHtml(stats) {
        var items = stats && Array.isArray(stats.conversationIds) ? stats.conversationIds : [];
        if (!items.length) return '';
        var copyText = items.map(function (item) { return (item && item.account || '') + ' ' + (item && item.id || ''); }).join('\n');
        return '<div class="wbs-auto-run-reasons wbs-auto-run-conv"><div class="wbs-auto-run-reasons-title">' + esc(wbsTranslateString('云端会话 ID', WBS_LANGUAGE)) + '</div>' +
          items.map(function (item) {
            return '<div class="wbs-auto-run-reason"><span class="wbs-auto-run-reason-account">' + esc(runMaskAccount(item && item.account)) + '</span>' +
              '<span class="wbs-auto-run-reason-text">' + esc((item && item.id) || '') + '</span></div>';
          }).join('') +
          '<button type="button" class="wbs-auto-textbtn" data-auto-copy-conv="' + escAttr(copyText) + '">' + esc(wbsTranslateString('复制会话 ID', WBS_LANGUAGE)) + '</button></div>';
      }
      function lastRunLabel(run) {
        if (!run || run.status === 'running') return '';
        var label = ({ success: '上次已完成', failed: '上次失败', cancelled: '上次已停止' })[run.status] || '';
        var at = Number(run.finishedAt || run.startedAt);
        return label + (at ? ' ' + new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
      }
      function failureStageLabel(stage) {
        return ({ prepare_session: '准备会话', model_call: '调用模型', execute_task: '执行任务' })[String(stage || '')] || '';
      }
      function runFailureInfo(run) {
        if (!run || run.status !== 'failed') return null;
        var stage = failureStageLabel(run.failureStage);
        var reason = String(run.failureReason || '').trim();
        if (!reason && run.error) reason = String(run.error).replace(/\r\n?/g, '\n').split('\n')[0].trim().slice(0, 160);
        if (!stage && !reason) return null;
        return { stage: stage, reason: reason };
      }
      function consecutiveFailureCount(taskId) {
        var list = (automationState.runs || []).filter(function (item) { return item && item.taskId === taskId && item.status !== 'running'; })
          .sort(function (a, b) { return Number(b.startedAt || 0) - Number(a.startedAt || 0); });
        var count = 0;
        for (var i = 0; i < list.length; i++) {
          if (list[i].status === 'failed') count++;
          else break;
        }
        return count;
      }
      function runFor(taskId) { var latest = null; for (var i = 0; i < automationState.runs.length; i++) { var item = automationState.runs[i]; if (item.taskId !== taskId) continue; if (item.status === 'running') return item; if (!latest || Number(item.startedAt || 0) > Number(latest.startedAt || 0)) latest = item; } return latest; }
      function selectableAutomationTasks() {
        return automationState.tasks.filter(function (task) { return task && !wbsIsBuiltinAutomation(task); });
      }
      function selectedIds() {
        var selectable = {};
        selectableAutomationTasks().forEach(function (task) { selectable[task.id] = true; });
        return Object.keys(automationState.selected).filter(function (id) { return automationState.selected[id] && selectable[id]; });
      }
      function allSelected() {
        var list = selectableAutomationTasks();
        return list.length > 0 && list.every(function (task) { return automationState.selected[task.id]; });
      }
      function syncBatchControls() {
        var count = automationPane.querySelector('#wbs-auto-batch-count');
        var selectAll = automationPane.querySelector('#wbs-auto-select-all');
        if (count) count.textContent = '已选 ' + selectedIds().length;
        if (selectAll) selectAll.textContent = allSelected() ? '取消全选' : '全选';
        var exportButton = automationPane.querySelector('#wbs-auto-export');
        if (exportButton) exportButton.disabled = !selectedIds().length || !!automationState.exporting;
      }
      function automationAccountContextNotice(context) {
        if (!context || !context.unknown) return '';
        var scoped = Number(context.scoped) || 0;
        var scheduled = Number(context.runnableScopedTasks) || 0;
        var blocked = Number(context.blockedScopedTasks) || 0;
        // 有可用备份的范围任务会临时切号执行；只有确实缺备份的任务才需要提示跳过。
        if (scheduled > 0) return '账号未识别 ' + scheduled + ' 个任务将按原账号临时切号执行';
        if (blocked > 0) return '账号未识别 ' + blocked + ' 个任务缺少可用账号备份 暂不调度';
        if (scoped > 0) return '账号未识别 ' + scoped + ' 个任务暂不调度';
        return '';
      }
      function render() {
        var list = automationPane.querySelector('#wbs-auto-list');
        var count = automationPane.querySelector('#wbs-auto-count');
        if (!list) return;
        if (count) count.textContent = automationState.tasks.length ? String(automationState.tasks.length) : '';
        var noticeText = automationAccountContextNotice(automationState.accountContext);
        var blockedCount = WDD_STANDALONE ? automationState.tasks.filter(function (item) { return item && item.standaloneRunnable === false; }).length : 0;
        if (blockedCount > 0) {
          var blockedNotice = wbsTranslateString('独立应用暂不支持部分任务 请查看阻断原因', WBS_LANGUAGE);
          noticeText = noticeText ? noticeText + ' ' + blockedNotice : blockedNotice;
        }
        var notice = noticeText ? '<div class="wbs-auto-notice" role="note">' + esc(noticeText) + '</div>' : '';
        var scrollTop = list.scrollTop;
        list.innerHTML = notice;
        if (!automationState.tasks.length) { list.innerHTML = notice + '<div class="wbs-auto-empty">暂无自动化任务</div>'; applyI18n(list); syncBatchControls(); return; }
        automationState.tasks.forEach(function (task) {
          var row = document.createElement('div'); row.className = 'wbs-auto-row'; row.setAttribute('data-task-id', task.id);
          var run = runFor(task.id);
          var running = !!(run && run.status === 'running');
          // 清理已结束的“停止中”标记：run 不再 running 即视为停止完成
          if (automationState.stopping && Object.keys(automationState.stopping).length) {
            Object.keys(automationState.stopping).forEach(function (rid) {
              var still = automationState.runs.some(function (r2) { return r2.id === rid && r2.status === 'running'; });
              if (!still) delete automationState.stopping[rid];
            });
          }
          var stopping = running && run && !!(run.stopRequested || automationState.stopping[run.id]); // 已点停止、等待 daemon 确认结束
          var active = running || stopping;
          var builtin = wbsIsBuiltinAutomation(task);
          // 内置任务由程序维护且必须保留：不出现在批量勾选与删除入口。
          var check = automationState.batchMode && !builtin ? '<label class="wbs-auto-check"><input type="checkbox" data-auto-select="' + escAttr(task.id) + '"' + (automationState.selected[task.id] ? ' checked' : '') + '><span></span></label>' : '';
          var blockedOps = standaloneBlockingOps(task);
          var standaloneBlocked = WDD_STANDALONE && task.standaloneRunnable === false;
          var stateClass = active ? 'running' : !task.enabled || standaloneBlocked ? 'off' : 'idle';
          var action = running ? '<button type="button" class="wbs-auto-icon is-running' + (stopping ? ' is-stopping' : '') + '" data-auto-stop="' + escAttr(run.id) + '" title="' + (stopping ? '正在停止' : '停止本次执行') + '" aria-label="' + (stopping ? '正在停止' : '停止本次执行') + '" aria-busy="true"' + (stopping ? ' disabled' : '') + '>' + (stopping ? AUTO_STOPPING_SVG : AUTO_STOP_SVG) + '</button>'
            : (task.manualRunnable && (!WDD_STANDALONE || task.standaloneRunnable)) ? '<button type="button" class="wbs-auto-icon" data-auto-run="' + escAttr(task.id) + '" title="立即运行" aria-label="立即运行">' + MODEL_ENABLE_SVG + '</button>' : '';
          var update = typeof updateForTask === 'function' ? updateForTask(task) : null;
          var failInfo = runFailureInfo(run);
          var runStatsForFail = runStatsInfo(run);
          if (failInfo && runStatsForFail && /部分账号 Buddy 操作失败 请查看运行记录/.test(failInfo.reason || '')) failInfo = null;
          var failTitle = failInfo
            ? ((failInfo.stage ? '失败阶段 ' + failInfo.stage + ' ' : '') + (failInfo.reason ? '原因 ' + failInfo.reason : '')).trim()
            : '';
          var failLine = failInfo
            ? '<div class="wbs-auto-fail-line"' + (failTitle ? ' title="' + escAttr(failTitle) + '"' : '') + '>' +
              (failInfo.stage ? '<span class="wbs-auto-fail-stage">' + esc(failInfo.stage) + '</span>' : '') +
              (failInfo.reason ? '<span class="wbs-auto-fail-reason">' + esc(failInfo.reason) + '</span>' : '') + '</div>'
            : '';
          var streak = consecutiveFailureCount(task.id);
          var streakLine = streak >= 2
            ? '<span class="wbs-auto-fail-chip" title="' + escAttr('最近 ' + streak + ' 次运行连续失败') + '">' + esc('连续失败 ' + streak + ' 次') + '</span>'
            : '';
          var lastLabel = lastRunLabel(run);
          var lastRunHtml = lastLabel
            ? '<span class="wbs-auto-last-run' + (run.status === 'failed' ? ' failed' : '') + '"' + (failTitle ? ' title="' + escAttr(failTitle) + '"' : '') + '>' + esc(lastLabel) + '</span>'
            : '';
          var progressInfo = running && !stopping ? runProgressInfo(run) : null;
          var progressHtml = '';
          if (progressInfo) {
            progressHtml = '<div class="wbs-auto-progress"' + (progressInfo.total > 0 ? ' role="progressbar" aria-label="任务进度" aria-valuemin="0" aria-valuemax="' + progressInfo.total + '" aria-valuenow="' + progressInfo.current + '"' : '') + '>' +
              (progressInfo.total > 0 ? '<div class="wbs-auto-progress-track"><span style="width:' + progressInfo.percent + '%"></span></div>' : '') +
              '<div class="wbs-auto-progress-text">' +
              (progressInfo.total > 0 ? '<span class="wbs-auto-progress-count">' + esc(progressInfo.current + '/' + progressInfo.total) + '</span>' : '') +
              (progressInfo.account ? '<span class="wbs-auto-progress-account">' + esc(progressInfo.account) + '</span>' : '') +
              (progressInfo.label ? '<span class="wbs-auto-progress-label">' + esc(progressInfo.label) + '</span>' : '') +
              '</div></div>';
          }
          var runStats = runStatsForFail;
          var statsHtml = runStatsHtml(runStats) + runFailureReasonsHtml(runStats);
          var blockedLine = standaloneBlocked
            ? '<div class="wbs-auto-block-line" role="note">' + esc(wbsTranslateString('独立应用暂不支持以下操作', WBS_LANGUAGE)) + blockedOps.map(function (op) { return '<span class="wbs-auto-block-chip" title="' + escAttr(op) + '">' + esc(standaloneOpLabel(op)) + '</span>'; }).join('') + '</div>' +
              '<div class="wbs-auto-fix-guide" role="note">' + esc(wbsTranslateString('修复方法 在编辑里把宿主会话创建与会话等待换成云端发送步骤 关闭账号切换', WBS_LANGUAGE)) + '</div>' +
              '<div class="wbs-auto-fix-guide" role="note">' + esc(wbsTranslateString('可以在编辑里手动修改 也可以点升级为云端发送由你自己决定是否替换', WBS_LANGUAGE)) + '</div>'
            : '';
          var upgradeBtn = WDD_STANDALONE && task.hy3KeepAlive
            ? '<button type="button" class="wbs-auto-textbtn wbs-auto-hy3-upgrade" data-auto-hy3-upgrade="' + escAttr(task.id) + '" title="' + escAttr('升级为云端发送') + '">' + esc(wbsTranslateString('升级为云端发送', WBS_LANGUAGE)) + '</button>'
            : '';
          row.innerHTML = '<div class="wbs-auto-row-head">' + check + '<div class="wbs-auto-name"' + (wbsBuiltinAutomationText(task, 'name') ? '' : ' data-wbs-i18n-skip="1"') + ' title="' + escAttr(task.name) + '">' + esc(task.name) + (update ? '<span class="wbs-auto-update-badge">有新版</span>' : '') + '</div>' +
            (WDD_STANDALONE ? '' : '<button type="button" class="wbs-auto-review" data-auto-review="' + escAttr(task.id) + '" title="安全评估"' + (automationState.reviewingId ? ' disabled' : '') + '>' + (automationState.reviewingId === task.id ? '评估中' : '安全评估') + '</button>') +
            '<label class="wbs-switch wbs-auto-enabled" title="' + (task.manualRunnable ? '手动任务无需自动触发' : '启用自动触发') + '"' + (task.manualRunnable || task.compatible === false ? ' hidden' : '') + '><input type="checkbox" data-auto-enabled="' + escAttr(task.id) + '" aria-label="启用自动触发"' + (task.enabled ? ' checked' : '') + '><span class="wbs-switch-slider"></span></label></div>' +
            (task.description ? '<div class="wbs-auto-description"' + (wbsBuiltinAutomationText(task, 'description') ? '' : ' data-wbs-i18n-skip="1"') + ' title="' + escAttr(task.description) + '">' + esc(task.description) + '</div>' : '') +
            '<div class="wbs-auto-row-foot"><div class="wbs-auto-details"><div class="wbs-auto-triggers" aria-label="触发方式">' + triggerBadgesHtml(task) + '</div><div class="wbs-auto-state-line"><span class="wbs-auto-state ' + stateClass + '">' + esc(taskStatusLabel(task, run, stopping)) + '</span>' +
            lastRunHtml + streakLine + '</div>' + progressHtml + statsHtml + failLine + blockedLine + '</div><div class="wbs-auto-actions">' + upgradeBtn + action +
            '<button type="button" class="wbs-auto-icon" data-auto-logs="' + escAttr(task.id) + '" title="运行日志" aria-label="运行日志">' + AUTO_LOG_SVG + '</button><button type="button" class="wbs-auto-icon" data-auto-edit="' + escAttr(task.id) + '" title="编辑" aria-label="编辑">' + MODEL_EDIT_SVG + '</button><button type="button" class="wbs-auto-icon" data-auto-copy="' + escAttr(task.id) + '" title="复制" aria-label="复制">' + MODEL_COPY_SVG + '</button>' + (builtin ? '' : '<button type="button" class="wbs-auto-icon danger" data-auto-delete="' + escAttr(task.id) + '" title="删除" aria-label="删除">' + TRASH_SVG + '</button>') + '</div></div>';
          list.appendChild(row);
        });
        list.scrollTop = scrollTop;
        applyI18n(list);
        syncBatchControls();
      }
      function automationListSignature(tasks, runs, accountContext) {
        // 只比较影响列表展示的字段，忽略 runs.logs 等高频变化内容，避免空轮询触发整树重绘。
        return JSON.stringify([
          (tasks || []).map(function (task) {
            return [task.id, task.enabled, task.updatedAt, task.revision, task.name, task.description,
              task.compatible, task.manualRunnable, task.standaloneRunnable, task.standaloneBlockingOps, task.hy3KeepAlive, task.schedule, task.trigger];
          }),
          (runs || []).map(function (run) {
            return [run.id, run.taskId, run.status, run.phase, run.startedAt, run.finishedAt, run.error, run.failureStage, run.failureReason, run.stopRequested,
              run.progress ? [run.progress.current, run.progress.total, run.progress.account, run.progress.label, run.progress.success, run.progress.skipped, run.progress.failed, run.progress.failures, run.progress.skips] : null,
              run.summary ? [run.summary.success, run.summary.traveling, run.summary.skipped, run.summary.failed, run.summary.conversationIds] : null];
          }),
          accountContext ? [accountContext.unknown, accountContext.scoped, accountContext.reason, accountContext.degraded] : null,
        ]);
      }
      function applyAutomationResult(result) {
        var tasks = result.tasks || [];
        var runs = result.runs || [];
        var accountContext = result.accountContext || null;
        automationState.tasks = tasks;
        automationState.runs = runs;
        automationState.accountContext = accountContext;
        if (result.signature) automationState.serverSignature = result.signature;
        else automationState.serverSignature = automationListSignature(tasks, runs, accountContext);
        var signature = automationListSignature(tasks, runs, accountContext);
        if (signature === automationState.renderSignature) return;
        automationState.renderSignature = signature;
        render();
      }
      function scheduleAutomationWatch(delay) {
        if (automationState.watchStopped) return;
        if (automationState.watchTimer) clearTimeout(automationState.watchTimer);
        automationState.watchTimer = setTimeout(watchAutomations, delay || 0);
      }
      function watchAutomations() {
        automationState.watchTimer = null;
        if (automationState.watchStopped) return;
        if (document.visibilityState !== 'visible') { scheduleAutomationWatch(2000); return; }
        var token = ++automationState.watchToken;
        // 新请求前取消旧的在途长轮询，避免叠加悬挂请求。
        if (automationState.watchAbort) {
          try { automationState.watchAbort.abort(); } catch (e) {}
          automationState.watchAbort = null;
        }
        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        automationState.watchAbort = controller;
        api('/api/automations/watch?since=' + encodeURIComponent(automationState.serverSignature || '') + '&timeout=25000', controller ? { signal: controller.signal } : undefined)
          .then(function (result) {
            if (automationState.watchAbort === controller) automationState.watchAbort = null;
            if (automationState.watchStopped || token !== automationState.watchToken) return;
            if (result && result.signature) automationState.serverSignature = result.signature;
            if (result && result.changed) applyAutomationResult(result);
            scheduleAutomationWatch(0);
          })
          .catch(function (error) {
            if (automationState.watchAbort === controller) automationState.watchAbort = null;
            // 主动取消（停止/重启轮询）不算失败，不提示也不重试。
            if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) return;
            if (!automationState.watchStopped && token === automationState.watchToken) scheduleAutomationWatch(3000);
          });
      }
      function stopAutomationWatch() {
        automationState.watchStopped = true;
        automationState.watchToken++;
        if (automationState.watchTimer) { clearTimeout(automationState.watchTimer); automationState.watchTimer = null; }
        if (automationState.watchAbort) {
          try { automationState.watchAbort.abort(); } catch (e) {}
          automationState.watchAbort = null;
        }
      }
      function load() {
        if (document.visibilityState !== 'visible') return Promise.resolve();
        // 主动刷新时作废在途长轮询，避免旧快照覆盖刚提交的任务修改。
        var token = ++automationState.watchToken;
        return api('/api/automations').then(function (result) {
          if (automationState.watchStopped || token !== automationState.watchToken) return;
          applyAutomationResult(result);
          scheduleAutomationWatch(0);
        }).catch(function (e) { toast(e.message || '加载自动化失败', true, root); scheduleAutomationWatch(3000); });
      }
      function renderExamples() {
        var list = (panel || root).querySelector('#wbs-auto-examples');
        if (!list) return;
        list.innerHTML = '';
        automationState.examples.forEach(function (example) {
          var title = WBS_LANGUAGE === 'en' ? example.titleEn : example.titleZh;
          var button = document.createElement('button'); button.type = 'button'; button.className = 'wbs-auto-textbtn wbs-auto-example-fill';
          button.setAttribute('data-auto-example-fill', example.id);
          button.title = title;
          button.textContent = automationState.examples.length === 1 ? '示例' : title;
          list.appendChild(button);
        });
        applyI18n(list);
      }
      function loadAgentInfo() {
        return api('/api/automations/agent-info').then(function (result) { automationState.examples = result.examples || []; renderExamples(); }).catch(function (e) {
          var list = (panel || root).querySelector('#wbs-auto-examples');
          if (list) list.innerHTML = '<div class="wbs-auto-example-empty">' + esc(e.message || '加载示例失败') + '</div>';
        });
      }
      function fuzzyTaskName(name, query) {
        var value = String(name || '').toLocaleLowerCase();
        var wanted = String(query || '').trim().toLocaleLowerCase();
        if (!wanted || value.indexOf(wanted) >= 0) return true;
        var cursor = 0;
        for (var i = 0; i < value.length && cursor < wanted.length; i++) {
          if (/\s/.test(wanted[cursor])) { cursor++; i--; continue; }
          if (value[i] === wanted[cursor]) cursor++;
        }
        return cursor === wanted.length;
      }
      function discoverySourceLabel(source) {
        return (source.platform === 'github' ? 'GitHub' : 'Gitee') + ' ' + source.repository;
      }
      function renderAutomationDiscovery(mask) {
        var list = mask.querySelector('.wbs-auto-discovery-list');
        var query = mask.querySelector('.wbs-auto-discovery-search').value;
        var tasks = automationState.discovery && automationState.discovery.tasks || [];
        var favoritesOnly = mask.__wbsDiscoveryFavoritesOnly === true;
        var matches = tasks.filter(function (task) { return (!favoritesOnly || task.favorited === true) && fuzzyTaskName(task.name, query); });
        matches.sort(function (left, right) {
          return (Number(right.favoriteCount) || 0) - (Number(left.favoriteCount) || 0);
        });
        mask.querySelector('.wbs-auto-discovery-total').textContent = favoritesOnly ? '我的收藏 ' + matches.length + ' 个' : '共 ' + tasks.length + ' 个任务' + (query.trim() ? ' 匹配 ' + matches.length + ' 个' : '');
        list.innerHTML = '';
        if (!matches.length) {
          var empty = document.createElement('div'); empty.className = 'wbs-auto-discovery-empty';
          empty.textContent = favoritesOnly && tasks.length ? '暂无收藏的任务' : tasks.length ? '没有匹配的任务' : (automationState.discoveryError || '暂未发现公开任务');
          list.appendChild(empty); return;
        }
        matches.forEach(function (task, index) {
          var item = document.createElement('section'); item.className = 'wbs-auto-discovery-item';
          item.innerHTML = '<div class="wbs-auto-discovery-head"><span class="wbs-auto-discovery-number"></span><div class="wbs-auto-discovery-name" data-wbs-i18n-skip="1"></div><span class="wbs-auto-discovery-version"></span><span class="wbs-auto-discovery-update" hidden>新版</span><button class="wbs-auto-discovery-favorite" type="button" data-auto-discovery-favorite aria-label="收藏任务" title="收藏任务" aria-pressed="false">' + AUTO_FAVORITE_SVG + '<span data-auto-discovery-favorite-count>0</span></button></div><div class="wbs-auto-discovery-description" data-wbs-i18n-skip="1"></div><div class="wbs-auto-discovery-foot"><div class="wbs-auto-sources"></div><button class="wbs-modal-btn wbs-modal-ok" type="button" data-auto-discovery-import></button></div>';
          item.querySelector('.wbs-auto-discovery-number').textContent = String(index + 1);
          item.querySelector('.wbs-auto-discovery-name').textContent = task.name || '未命名任务';
          item.querySelector('.wbs-auto-discovery-version').textContent = task.packageVersion ? 'v' + task.packageVersion : 'API V' + (Number(task.schemaVersion) || 1);
          var installed = installedPackage(task.packageId);
          var installedInfo = importedPackage(installed);
          var hasUpdate = !!(installedInfo && task.packageVersion && comparePackageVersions(task.packageVersion, installedInfo.packageVersion) > 0);
          item.querySelector('.wbs-auto-discovery-update').hidden = !hasUpdate;
          var favoriteButton = item.querySelector('[data-auto-discovery-favorite]');
          var favoriteCount = Math.max(0, Number(task.favoriteCount) || 0);
          favoriteButton.setAttribute('data-auto-discovery-favorite', task.key || '');
          favoriteButton.classList.toggle('is-active', task.favorited === true);
          favoriteButton.setAttribute('aria-pressed', String(task.favorited === true));
          favoriteButton.setAttribute('aria-label', task.favorited === true ? '取消收藏' : '收藏任务');
          favoriteButton.title = task.favorited === true ? '取消收藏' : '收藏任务';
          favoriteButton.querySelector('[data-auto-discovery-favorite-count]').textContent = String(favoriteCount);
          var description = item.querySelector('.wbs-auto-discovery-description');
          description.textContent = task.description || '暂无说明';
          var sources = item.querySelector('.wbs-auto-sources');
          var seenRepositories = {};
          (task.sources || []).filter(function (source) {
            var repository = String(source.repository || '').toLocaleLowerCase();
            var key = source.platform + ':' + repository;
            if (['github', 'gitee'].indexOf(source.platform) < 0 || !repository || seenRepositories[key]) return false;
            seenRepositories[key] = true; return true;
          }).forEach(function (source) {
            var button = document.createElement('button'); button.type = 'button'; button.className = 'wbs-auto-source';
            button.setAttribute('data-auto-discovery-source', source.repositoryUrl || '');
            button.textContent = discoverySourceLabel(source); button.title = source.path || source.repository;
            sources.appendChild(button);
          });
          var importButton = item.querySelector('[data-auto-discovery-import]');
          importButton.setAttribute('data-auto-discovery-import', task.key || '');
          importButton.setAttribute('data-auto-discovery-replace', hasUpdate ? '1' : '0');
          importButton.disabled = task.compatible === false;
          importButton.textContent = task.compatible === false ? '不兼容' : hasUpdate ? '更新' : '导入';
          list.appendChild(item);
        });
      }
      function showAutomationDiscoveryGuide() {
        var mask = document.createElement('div'); mask.id = 'wbs-auto-discovery-guide'; mask.className = 'wbs-modal-mask wbs-usage-modal-mask wbs-auto-dialog-mask';
        mask.innerHTML = '<div class="wbs-modal wbs-auto-guide-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-auto-guide-title"><div class="wbs-auto-modal-head"><div class="wbs-modal-title" id="wbs-auto-guide-title">提交公开任务</div><button class="wbs-auto-modal-close" type="button" data-auto-close title="关闭" aria-label="关闭"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg></button></div><div class="wbs-auto-guide-body"><p>收录 GitHub 和 Gitee 公开仓库 参考 <button type="button" class="wbs-auto-textbtn" data-auto-discovery-example>seekxu/workdaddy-automations</button> </p><p>将任务 JSON 放在 tasks/ 目录 并在仓库描述中加入 WorkDaddyAutomationRepository </p></div><div class="wbs-modal-actions"><button class="wbs-modal-btn wbs-modal-ok" type="button" data-auto-discovery-example>查看示例仓库</button></div></div>';
        mask.querySelector('.wbs-auto-guide-body').innerHTML = '<p>收录 GitHub 和 Gitee 公开仓库 参考 <button type="button" class="wbs-auto-textbtn" data-auto-discovery-example>seekxu/workdaddy-automations</button> </p><ol><li>克隆示例仓库 <code>git clone https://github.com/seekxu/workdaddy-automations.git</code></li><li>删除 <code>tasks/</code> 目录中不需要的示例任务 </li><li>把你的自动化任务 JSON 放进 <code>tasks/</code> 目录 </li><li>提交改动并推送到 GitHub 或 Gitee </li><li>在仓库简介中加入关键词 <code>WorkDaddyAutomationRepository</code> </li></ol>';
        mountAutomationModal(mask);
        mask.addEventListener('click', function (event) {
          if (!event.target.closest || !event.target.closest('[data-auto-discovery-example]')) return;
          api('/api/open-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://github.com/seekxu/workdaddy-automations' }) }).catch(function (error) { toast(error.message || '无法打开仓库', true, root); });
        });
      }
      function showAutomationDiscovery() {
        closePanelModal(root.querySelector('#wbs-auto-discovery-mask'));
        var mask = document.createElement('div'); mask.id = 'wbs-auto-discovery-mask'; mask.className = 'wbs-modal-mask wbs-usage-modal-mask wbs-auto-dialog-mask';
        mask.innerHTML = '<div class="wbs-modal wbs-token-stats-modal wbs-auto-discovery-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-auto-discovery-title"><div class="wbs-usage-header wbs-auto-discovery-header"><div class="wbs-auto-modal-head"><div><div class="wbs-modal-title" id="wbs-auto-discovery-title">发现更多自动化任务</div><div class="wbs-auto-discovery-note">这些任务来自互联网公开仓库 均为第三方内容 与 ' + WBS_BRAND + ' 无归属关系 导入后默认停用 请先安全评估再启用</div><div class="wbs-auto-discovery-note wbs-auto-discovery-status" hidden>部分来源暂时无法访问 当前显示上次缓存的结果</div></div><div class="wbs-auto-discovery-head-actions"><button class="wbs-auto-textbtn" type="button" data-auto-discovery-guide>我也要出现在这里</button><button class="wbs-auto-modal-close" type="button" data-auto-close title="关闭" aria-label="关闭"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg></button></div></div><div class="wbs-auto-discovery-toolbar"><input class="wbs-auto-discovery-search" type="search" maxlength="120" aria-label="搜索任务名称" placeholder="搜索任务名称"><button class="wbs-auto-discovery-filter" type="button" data-auto-discovery-filter="favorites" aria-pressed="false">我的收藏</button></div></div><div class="wbs-usage-scroll wbs-auto-discovery-list"></div><div class="wbs-modal-actions wbs-auto-discovery-footer"><span class="wbs-auto-discovery-total" role="status"></span></div></div>';
        mask.querySelector('.wbs-auto-discovery-status').hidden = !(automationState.discovery && automationState.discovery.stale);
        mountAutomationModal(mask);
        renderAutomationDiscovery(mask);
        var search = mask.querySelector('.wbs-auto-discovery-search');
        search.addEventListener('input', function () { renderAutomationDiscovery(mask); mask.querySelector('.wbs-auto-discovery-list').scrollTop = 0; });
        mask.querySelector('[data-auto-discovery-filter="favorites"]').addEventListener('click', function (event) {
          mask.__wbsDiscoveryFavoritesOnly = !mask.__wbsDiscoveryFavoritesOnly;
          event.currentTarget.setAttribute('aria-pressed', String(mask.__wbsDiscoveryFavoritesOnly));
          event.currentTarget.classList.toggle('active', mask.__wbsDiscoveryFavoritesOnly);
          renderAutomationDiscovery(mask);
          mask.querySelector('.wbs-auto-discovery-list').scrollTop = 0;
        });
        mask.querySelector('[data-auto-discovery-guide]').addEventListener('click', showAutomationDiscoveryGuide);
        mask.querySelector('.wbs-auto-discovery-list').addEventListener('click', function (event) {
          var favoriteButton = event.target.closest && event.target.closest('[data-auto-discovery-favorite]');
          if (favoriteButton) {
            if (favoriteButton.disabled) return;
            var favoriteKey = favoriteButton.getAttribute('data-auto-discovery-favorite');
            var nextFavorite = favoriteButton.getAttribute('aria-pressed') !== 'true';
            favoriteButton.disabled = true;
            api('/api/automations/discovery/favorite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: favoriteKey, favorite: nextFavorite }) }).then(function (result) {
              var task = (automationState.discovery && automationState.discovery.tasks || []).filter(function (item) { return item.key === favoriteKey; })[0];
              if (task) { task.favorited = result.favorited === true; task.favoriteCount = Math.max(0, Number(result.favoriteCount) || 0); }
              renderAutomationDiscovery(mask);
            }).catch(function (error) {
              favoriteButton.disabled = false;
              toast(error.message || '收藏失败', true, root);
            });
            return;
          }
          var source = event.target.closest && event.target.closest('[data-auto-discovery-source]');
          if (source) {
            var url = source.getAttribute('data-auto-discovery-source');
            if (url) api('/api/open-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: url }) }).catch(function (error) { toast(error.message || '无法打开仓库', true, root); });
            return;
          }
          var button = event.target.closest && event.target.closest('[data-auto-discovery-import]');
          if (!button || button.disabled) return;
          var replaceExisting = button.getAttribute('data-auto-discovery-replace') === '1';
          var submitImport = function () {
            button.disabled = true; button.textContent = '导入中';
            api('/api/automations/discovery/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: button.getAttribute('data-auto-discovery-import'), replaceExisting: replaceExisting }) }).then(function (result) {
              closePanelModal(mask);
              toast(result.replaced ? '任务已更新' : result.imported ? '任务已导入 启用后生效' : '任务已存在 未重复导入', false, root);
              return load();
            }).catch(function (error) {
              button.disabled = false; button.textContent = replaceExisting ? '更新' : '导入';
              toast(error.message || '导入失败', true, root);
            });
          };
          if (replaceExisting) {
            showAutomationConfirm('更新自动化任务', '确认用公开仓库中的新版覆盖本地任务', submitImport, '覆盖');
            return;
          }
          submitImport();
        });
        search.focus();
      }
      function loadAutomationDiscovery() {
        var button = automationPane.querySelector('#wbs-auto-discover');
        automationState.discoveryLoading = true; automationState.discoveryError = '';
        if (button) { button.disabled = true; button.classList.add('is-loading'); button.querySelector('span').textContent = '正在发现'; }
        return preloadAutomationDiscovery().then(function (result) {
          automationState.discovery = result;
          render();
          return result;
        }).catch(function (error) {
          automationState.discoveryError = error.message || '公开任务加载失败';
        }).finally(function () {
          automationState.discoveryLoading = false;
          if (button) { button.disabled = false; button.classList.remove('is-loading'); button.querySelector('span').textContent = '发现更多自动化任务 (' + (automationState.discovery && automationState.discovery.tasks || []).length + ')'; }
        });
      }
      function exampleById(id) {
        return automationState.examples.filter(function (item) { return item.id === id; })[0] || null;
      }
      function generateAgentTask(mask) {
        if (automationState.agentCreating) return;
        var input = mask.querySelector('#wbs-auto-agent-prompt');
        var prompt = input.value.trim();
        if (!prompt || prompt.length > 6000) { input.focus(); return; }
        automationState.agentDraft = input.value;
        automationState.agentCreating = true;
        closePanelModal(mask);
        setOpen(false);
        api('/api/automations/agent-generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: prompt, language: WBS_LANGUAGE }) }).then(function () {
          automationState.agentCreating = false; automationState.agentDraft = '';
          toast('已创建新会话 ' + (CAPS.clientName || 'WorkBuddy') + ' 完成后任务会自动出现', false, root);
        }).catch(function (error) {
          automationState.agentCreating = false;
          setOpen(true, { automation: true }); switchTab('automations'); showExamples();
          toast('创建失败 ' + (CAPS.clientName || 'WorkBuddy') + ' 返回 ' + (error.message || error), true, root);
        });
      }
      function finishSafetyReview(error) {
        automationState.reviewingId = null;
        if (!alive) return;
        render();
        if (error) {
          setOpen(true, { automation: true }); switchTab('automations');
          toast('安全评估失败 ' + error, true, root);
        } else toast('安全评估会话已创建', false, root);
      }
      function pollSafetyReview(runId, startedAt) {
        api('/api/automations/run-status?id=' + encodeURIComponent(runId)).then(function (result) {
          if (!alive) return;
          var run = result.run || {};
          if (run.status === 'success') return finishSafetyReview(null);
          if (run.status === 'failed' || run.status === 'cancelled') return finishSafetyReview(run.error || '会话创建失败');
          if (Date.now() - startedAt >= 120000) {
            automationState.reviewingId = null;
            render();
            toast('评估会话仍在创建 请稍后在 ' + (CAPS.clientName || 'WorkBuddy') + ' 中查看', false, root);
            return;
          }
          automationState.reviewPollTimer = setTimeout(function () { pollSafetyReview(runId, startedAt); }, 800);
        }).catch(function (error) { if (alive) finishSafetyReview(error.message || '无法读取评估状态'); });
      }
      function startSafetyReview(task) {
        if (!task || automationState.reviewingId) return;
        automationState.reviewingId = task.id;
        render();
        setOpen(false);
        api('/api/automations/safety-review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: task.id }) }).then(function (result) {
          if (!alive) return;
          if (!result.runId) throw new Error('未返回安全评估运行记录');
          pollSafetyReview(result.runId, Date.now());
        }).catch(function (error) { if (alive) finishSafetyReview(error.message || '无法创建会话'); });
      }
      function closePanelModal(mask) {
        if (!mask) return;
        if (mask.__wbsKeyHandler) document.removeEventListener('keydown', mask.__wbsKeyHandler, true);
        mask.remove();
        if (mask.__wbsFocusBefore && mask.__wbsFocusBefore.isConnected) mask.__wbsFocusBefore.focus();
      }
      function showAutomationConfirm(title, bodyText, onConfirm, confirmText, okClass) {
        var mask = document.createElement('div');
        mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
        mask.setAttribute('data-wbs-panel-overlay', '');
        mask.innerHTML = '<div class="wbs-modal" role="dialog" aria-modal="true"><div class="wbs-modal-title"></div><div class="wbs-modal-body"></div><div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" data-auto-confirm="cancel">取消</button><button class="wbs-modal-btn wbs-modal-danger" type="button" data-auto-confirm="ok">删除</button></div></div>';
        mask.querySelector('.wbs-modal-title').textContent = title;
        mask.querySelector('.wbs-modal-body').textContent = bodyText;
        var okButton = mask.querySelector('[data-auto-confirm="ok"]');
        okButton.textContent = confirmText || '删除';
        if (okClass) okButton.className = 'wbs-modal-btn ' + okClass;
        (panel || root).appendChild(mask);
        function close() { closePanelModal(mask); }
        mask.addEventListener('click', function (event) {
          if (event.target === mask || (event.target.getAttribute && event.target.getAttribute('data-auto-confirm') === 'cancel')) { close(); return; }
          if (event.target.getAttribute && event.target.getAttribute('data-auto-confirm') === 'ok') { close(); onConfirm(); }
        });
        mask.__wbsKeyHandler = function (event) { if (event.key === 'Escape') close(); };
        document.addEventListener('keydown', mask.__wbsKeyHandler, true);
        applyI18n(mask);
      }
      function showAutomationLogs(task) {
        if (!task) return;
        var runs = automationState.runs.filter(function (run) { return run.taskId === task.id; }).sort(function (a, b) { return Number(b.startedAt || 0) - Number(a.startedAt || 0); });
        var mask = document.createElement('div');
        mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
        mask.innerHTML = '<div class="wbs-modal wbs-auto-log-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-auto-log-title"><div class="wbs-auto-modal-head"><div><div class="wbs-modal-title" id="wbs-auto-log-title">运行日志</div><div class="wbs-auto-modal-subtitle"></div></div><div class="wbs-auto-log-head-actions"><button class="wbs-auto-textbtn" type="button" id="wbs-auto-clear-logs">清除日志</button><button class="wbs-auto-modal-close" type="button" title="关闭" aria-label="关闭"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg></button></div></div><div class="wbs-auto-log-list"></div></div>';
        mask.querySelector('.wbs-auto-modal-subtitle').textContent = task.name || '';
        if (!wbsBuiltinAutomationText(task, 'name')) mask.querySelector('.wbs-auto-modal-subtitle').setAttribute('data-wbs-i18n-skip', '1');
        var list = mask.querySelector('.wbs-auto-log-list');
        if (!runs.length) {
          var empty = document.createElement('div'); empty.className = 'wbs-auto-log-empty'; empty.textContent = '暂无运行日志'; list.appendChild(empty);
        } else {
          runs.forEach(function (run) {
            var item = document.createElement('section'); item.className = 'wbs-auto-log-run';
            var head = document.createElement('div'); head.className = 'wbs-auto-log-head';
            var status = document.createElement('span'); status.className = 'wbs-auto-log-status ' + String(run.status || ''); status.textContent = ({ running: '运行中', success: '已成功', failed: '失败', cancelled: '已停止' })[run.status] || run.status || '未运行';
            var time = document.createElement('span'); time.className = 'wbs-auto-log-time'; time.textContent = new Date(Number(run.startedAt || 0)).toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN');
            head.appendChild(status); head.appendChild(time); item.appendChild(head);
            var facts = document.createElement('div'); facts.className = 'wbs-auto-log-facts';
            var started = document.createElement('span'); started.textContent = (WBS_LANGUAGE === 'en' ? 'Started: ' : '开始时间 ') + new Date(Number(run.startedAt || 0)).toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN'); facts.appendChild(started);
            var finished = document.createElement('span'); finished.textContent = (WBS_LANGUAGE === 'en' ? 'Finished: ' : '结束时间 ') + (run.finishedAt ? new Date(Number(run.finishedAt)).toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN') : (WBS_LANGUAGE === 'en' ? 'Still running' : '尚未结束')); facts.appendChild(finished);
            item.appendChild(facts);
            var logProgress = runProgressInfo(run);
            if (logProgress) {
              var bar = document.createElement('div'); bar.className = 'wbs-auto-progress';
              bar.innerHTML = (logProgress.total > 0 ? '<div class="wbs-auto-progress-track"><span style="width:' + logProgress.percent + '%"></span></div>' : '') +
                '<div class="wbs-auto-progress-text">' +
                (logProgress.total > 0 ? '<span class="wbs-auto-progress-count">' + esc(logProgress.current + '/' + logProgress.total) + '</span>' : '') +
                (logProgress.account ? '<span class="wbs-auto-progress-account">' + esc(logProgress.account) + '</span>' : '') +
                (logProgress.label ? '<span class="wbs-auto-progress-label">' + esc(logProgress.label) + '</span>' : '') + '</div>';
              item.appendChild(bar);
            }
            var runStats = runStatsInfo(run);
            if (runStatsHtml(runStats)) {
              var statsBox = document.createElement('div'); statsBox.innerHTML = runStatsHtml(runStats);
              item.appendChild(statsBox.firstElementChild);
            }
            if (runFailureReasonsHtml(runStats)) {
              var resultBox = document.createElement('div'); resultBox.innerHTML = runFailureReasonsHtml(runStats);
              while (resultBox.firstElementChild) item.appendChild(resultBox.firstElementChild);
            }
            if (runConversationIdsHtml(runStats)) {
              var convBox = document.createElement('div'); convBox.innerHTML = runConversationIdsHtml(runStats);
              item.appendChild(convBox.firstElementChild);
            }
            if (run.status === 'failed') {
              var failRun = runFailureInfo(run);
              if (failRun) {
                var failRow = document.createElement('div'); failRow.className = 'wbs-auto-log-fail';
                if (run.error) failRow.title = String(run.error);
                if (failRun.stage) {
                  var stageSpan = document.createElement('span'); stageSpan.className = 'wbs-auto-log-stage';
                  stageSpan.textContent = '失败阶段 ' + failRun.stage; failRow.appendChild(stageSpan);
                }
                if (failRun.reason) {
                  var reasonSpan = document.createElement('span'); reasonSpan.className = 'wbs-auto-log-reason';
                  reasonSpan.textContent = failRun.reason; failRow.appendChild(reasonSpan);
                }
                item.appendChild(failRow);
              }
            }
            var pre = document.createElement('pre'); pre.className = 'wbs-auto-log-output'; pre.textContent = (run.logs || []).map(function (entry) { return new Date(Number(entry.at || 0)).toLocaleTimeString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN') + '  ' + String(entry.message || ''); }).join('\n') || (WBS_LANGUAGE === 'en' ? 'No execution log entries' : '暂无执行日志'); item.appendChild(pre);
            list.appendChild(item);
          });
        }
        (panel || root).appendChild(mask);
        function close() { closePanelModal(mask); }
        mask.__wbsKeyHandler = function (event) { if (event.key === 'Escape') close(); };
        document.addEventListener('keydown', mask.__wbsKeyHandler, true);
        mask.querySelector('.wbs-auto-modal-close').addEventListener('click', close);
        mask.addEventListener('click', function (event) {
          var button = event.target && event.target.closest && event.target.closest('[data-auto-copy-conv]');
          if (!button) return;
          var text = button.getAttribute('data-auto-copy-conv') || '';
          var done = function () { toast(wbsTranslateString('会话 ID 已复制', WBS_LANGUAGE), false, root); };
          var failed = function () { toast(wbsTranslateString('复制失败', WBS_LANGUAGE), true, root); };
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') navigator.clipboard.writeText(text).then(done, failed);
          else failed();
        });
        mask.querySelector('#wbs-auto-clear-logs').addEventListener('click', function () {
          api('/api/automations/logs/clear', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskId: task.id, preview: true }) })
            .then(function (preview) {
              var items = (preview && Array.isArray(preview.items)) ? preview.items : [];
              if (!items.length) { toast('没有可清除的运行日志', false, root); return; }
              var shown = items.slice(0, 100).map(function (run) {
                var started = run.startedAt ? new Date(Number(run.startedAt)).toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN') : '';
                var finished = run.finishedAt ? new Date(Number(run.finishedAt)).toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN') : '';
                var statusLabel = ({ success: '已成功', failed: '失败', cancelled: '已停止' })[run.status] || '已结束';
                return {
                  title: wbsCleanupTr(statusLabel) + ' ' + started,
                  sub: finished ? wbsCleanupTr('结束时间') + ' ' + finished : wbsCleanupTr('未记录结束时间'),
                };
              });
              var more = items.length > shown.length
                ? wbsCleanupTr('仅列出前 ' + shown.length + ' 个 共 ' + items.length + ' 个')
                : '';
              wbsConfirm({
                title: wbsCleanupTr('清除运行日志'),
                lines: [wbsCleanupTr('仅清除已结束的运行记录')],
                list: shown,
                listMore: more,
                okText: wbsCleanupTr('清除'),
                onConfirm: function () {
                  api('/api/automations/logs/clear', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskId: task.id }) }).then(function () {
                    automationState.runs = automationState.runs.filter(function (run) { return run.taskId !== task.id || run.status === 'running'; });
                    close();
                    showAutomationLogs(task);
                  }).catch(function (error) { toast(error.message || '清除日志失败', true, root); });
                },
              });
            })
            .catch(function (error) { toast('读取运行日志失败 ' + (error.message || error), true, root); });
        });
        mask.addEventListener('click', function (event) { if (event.target === mask) close(); });
        applyI18n(mask);
      }
      function showEditor(task, options) {
        if (task && task.compatible === false) { toast('任务与当前 ' + WBS_BRAND + ' 不兼容 请升级或使用适配版本', true, root); return; }
        hideEditor();
        var builtin = wbsIsBuiltinAutomation(task);
        var mask = document.createElement('div');
        mask.id = 'wbs-auto-editor-mask';
        mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
        mask.setAttribute('data-wbs-panel-overlay', '');
        mask.innerHTML = '<div class="wbs-modal wbs-auto-editor-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-auto-editor-title"><div class="wbs-auto-modal-head"><div class="wbs-modal-title" id="wbs-auto-editor-title">编辑任务</div><button class="wbs-auto-modal-close" type="button" title="关闭" aria-label="关闭"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 3l10 10M13 3 3 13"/></svg></button></div><div class="wbs-auto-editor-body">' + (builtin ? '<div class="wbs-auto-schedule-hint wbs-auto-builtin-notice">内置任务由程序维护 不能直接修改 请复制后修改</div>' : '') + '<label class="wbs-auto-field"><span>任务名称</span><input data-auto-field="name" type="text" maxlength="120"></label><label class="wbs-auto-field"><span>任务说明</span><textarea data-auto-field="description" rows="3" maxlength="500"></textarea></label><label class="wbs-auto-field wbs-auto-host-field"><span>适用账号</span><select class="wbs-sess-select" data-auto-field="accountScope" aria-label="适用账号"><option value="current">当前账号</option><option value="global">所有账号</option></select></label><div class="wbs-auto-field wbs-auto-host-field"><span>事件触发 可多选</span><div class="wbs-auto-trigger-options" data-auto-field="trigger" role="group" aria-label="触发方式"><label><input type="checkbox" value="pageReady"><span>页面就绪</span></label><label><input type="checkbox" value="pageLoaded"><span>页面加载</span></label><label><input type="checkbox" value="accountSwitched"><span>账号切换后</span></label><label><input type="checkbox" value="clientLoaded"><span>客户端加载</span></label><label><input type="checkbox" value="panelOpened"><span>打开面板</span></label></div><div class="wbs-auto-schedule"><label>定时方式 <select data-auto-field="scheduleType" aria-label="定时方式"><option value="manual">不定时</option><option value="interval">按间隔</option><option value="daily">每天</option><option value="weekly">每周</option><option value="monthly">每月</option><option value="once">指定时间一次</option></select></label><label data-schedule-for="interval">每 <input type="number" data-auto-field="intervalValue" min="1" max="10080" step="1" aria-label="间隔数值"><select data-auto-field="intervalUnit" aria-label="间隔单位"><option value="1">分钟</option><option value="60">小时</option><option value="1440">天</option></select></label><label data-schedule-for="monthly">日期 <input type="number" data-auto-field="monthDay" min="1" max="31" aria-label="每月日期"></label><label data-schedule-for="daily weekly monthly">时间 <input type="time" data-auto-field="time" aria-label="执行时间"></label><label data-schedule-for="once">日期时间 <input type="datetime-local" data-auto-field="onceAt" aria-label="执行日期和时间"></label><div class="wbs-auto-weekdays" data-schedule-for="weekly"><label><input type="checkbox" data-auto-weekday="1"><span>周一</span></label><label><input type="checkbox" data-auto-weekday="2"><span>周二</span></label><label><input type="checkbox" data-auto-weekday="3"><span>周三</span></label><label><input type="checkbox" data-auto-weekday="4"><span>周四</span></label><label><input type="checkbox" data-auto-weekday="5"><span>周五</span></label><label><input type="checkbox" data-auto-weekday="6"><span>周六</span></label><label><input type="checkbox" data-auto-weekday="0"><span>周日</span></label><button type="button" class="wbs-auto-textbtn" data-auto-workdays>工作日</button></div><div class="wbs-auto-schedule-hint" data-schedule-for="interval daily weekly monthly once">按电脑本地时间执行 错过不补跑 运行中跳过</div><div class="wbs-auto-schedule-hint" data-schedule-for="monthly">当月没有该日期时跳过</div></div></div><label class="wbs-auto-field wbs-auto-steps-field"><span>步骤 JSON</span><textarea data-auto-field="steps" spellcheck="false"></textarea></label></div><div class="wbs-modal-actions wbs-auto-editor-actions"><button class="wbs-modal-btn" type="button" id="wbs-auto-cancel">取消</button>' + (builtin ? '' : '<button class="wbs-modal-btn wbs-modal-ok" type="button" id="wbs-auto-save">保存</button>') + '</div></div>';
        (panel || root).appendChild(mask);
        var editor = mask.querySelector('.wbs-auto-editor-modal');
        automationState.editingId = task && task.id || null;
        if (WDD_STANDALONE) {
          editor.querySelectorAll('.wbs-auto-host-field').forEach(function (field) { field.hidden = true; });
        }
        editor.querySelector('[data-auto-field="name"]').value = wbsAutomationText(task, 'name');
        editor.querySelector('[data-auto-field="description"]').value = wbsAutomationText(task, 'description');
        var fallbackScopeUid = typeof state !== 'undefined' && state && state.current ? state.current.uid : '';
        var scopeUid = wbsAutomationCurrentUid(automationState.accountContext, fallbackScopeUid);
        var scopeSelect = editor.querySelector('[data-auto-field="accountScope"]');
        var scopeChoice = wbsAutomationScopeChoice(task, scopeUid);
        if (scopeSelect) {
          if (scopeChoice === 'keep') {
            var keepScopeOption = document.createElement('option');
            keepScopeOption.value = 'keep';
            keepScopeOption.textContent = '保持原范围';
            scopeSelect.appendChild(keepScopeOption);
          }
          scopeSelect.value = scopeChoice;
        }
        var trigger = task && task.trigger || {};
        var triggerTypes = Array.isArray(trigger.types) ? trigger.types : [trigger.type || 'manual'];
        editor.querySelectorAll('[data-auto-field="trigger"] input').forEach(function (input) { input.checked = triggerTypes.indexOf(input.value) >= 0; });
        var schedule = task && task.schedule || { type: 'manual' };
        var scheduleType = editor.querySelector('[data-auto-field="scheduleType"]');
        scheduleType.value = schedule.type;
        var interval = Number(schedule.minutes) || 60;
        var unit = interval % 1440 === 0 ? 1440 : interval % 60 === 0 ? 60 : 1;
        editor.querySelector('[data-auto-field="intervalValue"]').value = interval / unit;
        editor.querySelector('[data-auto-field="intervalUnit"]').value = String(unit);
        editor.querySelector('[data-auto-field="time"]').value = schedule.time || '09:00';
        editor.querySelector('[data-auto-field="monthDay"]').value = schedule.day || 1;
        editor.querySelector('[data-auto-field="onceAt"]').value = schedule.at || '';
        editor.querySelectorAll('[data-auto-weekday]').forEach(function (input) { input.checked = (schedule.days || [1,2,3,4,5]).indexOf(Number(input.dataset.autoWeekday)) >= 0; });
        function syncScheduleFields() {
          editor.querySelectorAll('[data-schedule-for]').forEach(function (field) { field.hidden = field.dataset.scheduleFor.split(' ').indexOf(scheduleType.value) < 0; });
        }
        scheduleType.addEventListener('change', syncScheduleFields); syncScheduleFields();
        editor.querySelector('[data-auto-workdays]').addEventListener('click', function () { editor.querySelectorAll('[data-auto-weekday]').forEach(function (input) { input.checked = Number(input.dataset.autoWeekday) > 0 && Number(input.dataset.autoWeekday) < 6; }); });
        editor.querySelector('[data-auto-field="steps"]').value = JSON.stringify(task ? task.steps : [], null, 2);
        if (builtin) {
          // 内置任务由安装/升级流程维护：字段必须只读，且不能出现「可编辑但无保存入口」。
          editor.querySelectorAll('input, select, textarea, button').forEach(function (control) {
            if (control.classList.contains('wbs-auto-modal-close') || control.id === 'wbs-auto-cancel') return;
            control.disabled = true;
          });
        }
        mask.__wbsKeyHandler = function (event) { if (event.key === 'Escape') hideEditor(); };
        document.addEventListener('keydown', mask.__wbsKeyHandler, true);
        var saveButton = mask.querySelector('#wbs-auto-save');
        if (saveButton) saveButton.addEventListener('click', saveEditor);
        mask.querySelector('#wbs-auto-cancel').addEventListener('click', hideEditor);
        mask.querySelector('.wbs-auto-modal-close').addEventListener('click', hideEditor);
        mask.addEventListener('click', function (event) { if (event.target === mask) hideEditor(); });
        applyI18n(mask);
        if (!builtin) editor.querySelector('[data-auto-field="name"]').focus();
        else mask.querySelector('#wbs-auto-cancel').focus();
      }
      function hideEditor() { closePanelModal((panel || root).querySelector('#wbs-auto-editor-mask')); automationState.editingId = null; }
      function saveEditor() {
        var editor = (panel || root).querySelector('.wbs-auto-editor-modal');
        if (!editor) return;
        var current = automationState.tasks.filter(function (item) { return item.id === automationState.editingId; })[0];
        if (wbsIsBuiltinAutomation(current)) { toast('内置任务由程序维护 不能直接修改', true, root); return; }
        var steps;
        try { steps = JSON.parse(editor.querySelector('[data-auto-field="steps"]').value || '[]'); } catch (_) { toast('步骤 JSON 格式无效', true, root); return; }
        if (!Array.isArray(steps)) { toast('步骤 JSON 必须是数组', true, root); return; }
        var existing = automationState.tasks.filter(function (item) { return item.id === automationState.editingId; })[0];
        var task = existing ? JSON.parse(JSON.stringify(existing)) : defaultTask();
        var saveScopeSelect = editor.querySelector('[data-auto-field="accountScope"]');
        var hostScopeField = saveScopeSelect && saveScopeSelect.closest ? saveScopeSelect.closest('.wbs-auto-host-field') : null;
        if (saveScopeSelect && !(hostScopeField && hostScopeField.hidden)) {
          var fallbackSaveUid = typeof state !== 'undefined' && state && state.current ? state.current.uid : '';
          var saveScopeUid = wbsAutomationCurrentUid(automationState.accountContext, fallbackSaveUid);
          var saveScopeChoice = saveScopeSelect.value || wbsAutomationScopeChoice(existing, saveScopeUid);
          wbsAutomationApplyScopeChoice(task, saveScopeChoice, saveScopeUid);
        }
        var checkedTriggers = Array.from(editor.querySelectorAll('[data-auto-field="trigger"] input:checked')).map(function (input) { return input.value; });
        var selectedTriggers = WDD_STANDALONE && existing && existing.trigger
          ? (Array.isArray(existing.trigger.types) ? existing.trigger.types : [existing.trigger.type || 'manual'])
          : checkedTriggers;
        var scheduleType = editor.querySelector('[data-auto-field="scheduleType"]').value;
        var schedule = { type: scheduleType };
        if (scheduleType === 'interval') {
          schedule.minutes = Number(editor.querySelector('[data-auto-field="intervalValue"]').value) * Number(editor.querySelector('[data-auto-field="intervalUnit"]').value);
          if (!Number.isInteger(schedule.minutes) || schedule.minutes < 1 || schedule.minutes > 10080) { toast('定时间隔必须是 1–10080 分钟的整数', true, root); return; }
        }
        if (['daily', 'weekly', 'monthly'].indexOf(scheduleType) >= 0) {
          schedule.time = editor.querySelector('[data-auto-field="time"]').value;
          if (!schedule.time) { toast('请选择有效的执行时间', true, root); return; }
        }
        if (scheduleType === 'weekly') {
          schedule.days = Array.from(editor.querySelectorAll('[data-auto-weekday]:checked')).map(function (input) { return Number(input.dataset.autoWeekday); });
          if (!schedule.days.length) { toast('请至少选择一个星期', true, root); return; }
        }
        if (scheduleType === 'monthly') schedule.day = Number(editor.querySelector('[data-auto-field="monthDay"]').value);
        if (scheduleType === 'once') {
          schedule.at = editor.querySelector('[data-auto-field="onceAt"]').value;
          if (!schedule.at || (new Date(schedule.at).getTime() <= Date.now() && (!existing || !existing.schedule || existing.schedule.at !== schedule.at))) { toast('请选择将来的执行日期和时间', true, root); return; }
        }
        task.schedule = schedule;
        task.id = automationState.editingId || task.id; task.name = wbsAutomationEditedText(existing, 'name', editor.querySelector('[data-auto-field="name"]').value) || '未命名任务'; task.description = wbsAutomationEditedText(existing, 'description', editor.querySelector('[data-auto-field="description"]').value); task.enabled = existing ? existing.enabled !== false : true; task.trigger = Object.assign({}, task.trigger || {}, { type: selectedTriggers[0] || 'manual', types: selectedTriggers, oncePerNavigation: true }); task.steps = steps;
        api('/api/automations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task: task }) }).then(function () { hideEditor(); toast('任务已保存', false, root); return load(); }).catch(function (e) { toast(e.message || '保存失败', true, root); });
      }
      function mountAutomationModal(mask) {
        var viewport = mask.classList.contains('wbs-usage-modal-mask');
        if (viewport) mask.__wbsFocusBefore = document.activeElement;
        (viewport ? root : panel || root).appendChild(mask);
        var close = function () { closePanelModal(mask); };
        mask.querySelector('[data-auto-close]').addEventListener('click', close);
        mask.addEventListener('click', function (e) { if (viewport) e.stopPropagation(); if (e.target === mask) close(); });
        if (viewport) ['pointerdown', 'pointerup', 'keyup', 'keypress'].forEach(function (name) { mask.addEventListener(name, function (e) { e.stopPropagation(); }); });
        mask.__wbsKeyHandler = function (e) {
          var dialogs = root.querySelectorAll('.wbs-auto-dialog-mask');
          if (mask !== dialogs[dialogs.length - 1]) return;
          if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
          if (viewport && e.key === 'Tab') {
            var controls = Array.from(mask.querySelectorAll('button,input')).filter(function (el) { return !el.disabled && el.getClientRects().length; });
            var first = controls[0], last = controls[controls.length - 1];
            if (first && ((e.shiftKey && document.activeElement === first) || (!e.shiftKey && document.activeElement === last))) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
          }
        };
        document.addEventListener('keydown', mask.__wbsKeyHandler, true);
        applyI18n(mask);
        mask.querySelector('[data-auto-close]').focus();
      }
      function showCapabilities() {
        api('/api/automations/capabilities').then(function (result) {
          closePanelModal((panel || root).querySelector('#wbs-auto-protocol-mask'));
          var protocol = WBS_LANGUAGE === 'zh' ? result.protocolZh : result.protocolEn;
          var mask = document.createElement('div'); mask.id = 'wbs-auto-protocol-mask'; mask.className = 'wbs-modal-mask wbs-modal-mask-panel wbs-auto-dialog-mask';
          mask.innerHTML = '<div class="wbs-modal wbs-auto-cap-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-auto-protocol-title"><div class="wbs-modal-title" id="wbs-auto-protocol-title">自动化接口协议</div><pre class="wbs-auto-protocol"></pre><div class="wbs-modal-actions"><button class="wbs-modal-btn" data-auto-close type="button">关闭</button></div></div>';
          mask.querySelector('.wbs-auto-protocol').textContent = String(protocol || '');
          mountAutomationModal(mask);
        }).catch(function (e) { toast(e.message || '读取接口失败', true, root); });
      }
      function showExamples() {
        if (automationState.agentCreating) { toast('正在打开新任务', false, root); return; }
        closePanelModal((panel || root).querySelector('#wbs-auto-examples-mask'));
        var mask = document.createElement('div'); mask.id = 'wbs-auto-examples-mask'; mask.className = 'wbs-modal-mask wbs-modal-mask-panel wbs-auto-dialog-mask';
        mask.innerHTML = '<div class="wbs-modal wbs-auto-agent-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-auto-examples-title"><div class="wbs-modal-title" id="wbs-auto-examples-title">让 ' + esc(WBS_BRAND) + ' 帮我创建</div><p class="wbs-auto-agent-intro">描述触发时机和需要执行的操作 ' + esc(WBS_BRAND) + ' 会生成任务并添加到自动化列表</p><div class="wbs-auto-agent-input-head"><label for="wbs-auto-agent-prompt">自动化需求</label><div id="wbs-auto-examples"></div></div><textarea id="wbs-auto-agent-prompt" class="wbs-auto-agent-prompt" maxlength="6000" placeholder="例如 每次打开面板时 显示一条欢迎提示"></textarea><div class="wbs-auto-agent-hint">将在新的 ' + esc(WBS_BRAND) + ' 会话中创建</div><div class="wbs-modal-actions"><button class="wbs-modal-btn" data-auto-close type="button">取消</button><button class="wbs-modal-btn wbs-modal-ok" id="wbs-auto-agent-submit" type="button" disabled>交给 ' + esc(WBS_BRAND) + ' 创建</button></div></div>';
        mountAutomationModal(mask); renderExamples();
        var input = mask.querySelector('#wbs-auto-agent-prompt');
        var submit = mask.querySelector('#wbs-auto-agent-submit');
        input.value = automationState.agentDraft;
        function syncDraft() { automationState.agentDraft = input.value; submit.disabled = !input.value.trim(); }
        input.addEventListener('input', syncDraft); syncDraft(); input.focus();
        mask.querySelector('#wbs-auto-examples').addEventListener('click', function (e) {
          var button = e.target.closest('[data-auto-example-fill]');
          if (!button) return;
          var example = exampleById(button.getAttribute('data-auto-example-fill'));
          if (!example) return;
          input.value = WBS_LANGUAGE === 'en' ? example.promptEn : example.promptZh;
          syncDraft(); input.focus();
        });
        submit.addEventListener('click', function () { generateAgentTask(mask); });
      }
      function exportAutomationTasks() {
        var ids = selectedIds();
        if (!ids.length || automationState.exporting) return;
        automationState.exporting = true; syncBatchControls();
        api('/api/automations/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids }) }).then(function (result) {
          downloadTransfer(result, 'WorkDaddy-tasks.zip');
          toast('任务导出成功', false, root);
        }).catch(function (error) { toast(error.message || '导出失败', true, root); }).finally(function () { automationState.exporting = false; syncBatchControls(); });
      }
      function startPicker() {
        if (typeof window.__wbsStartAutomationPicker === 'function') window.__wbsStartAutomationPicker();
        else toast('元素拾取器尚未加载', true, root);
      }
      // CodeDaddy 的会话没有回收站（删除即消失），文案和清理方式都要按产品区分，
      // 否则会把 WorkBuddy 的「7 天后永久删除」原样搬过去，误导用户。
      var retentionIsCodeDaddy = CAPS.automationRecycleBin === false;
      var retentionTitle = retentionIsCodeDaddy
        ? '自动化任务新建的会话只保留最近几次 更早的直接删除 最近一次与运行中的会话不自动清理 失败会话最多保留最近 5 条 该客户端没有回收站'
        : '自动化任务新建的会话只保留最近几次 更早的移到回收站 7 天后永久删除 最近一次与运行中的会话不自动清理 失败会话最多保留最近 5 条';
      automationPane.innerHTML = '<div class="wbs-pcard wbs-auto-card"><div class="wbs-auto-toolbar"><div class="wbs-pcard-title">自动化<span class="wbs-pcard-sub" id="wbs-auto-count"></span></div><button type="button" class="wbs-auto-textbtn" id="wbs-auto-cap">自动化接口协议 V3</button><div class="wbs-auto-toolbar-actions"><div class="wbs-auto-normal-actions" id="wbs-auto-normal-actions"><button class="wbs-sess-bbtn wbs-auto-pick-btn is-loading" type="button" id="wbs-auto-discover" disabled>' + AUTO_DISCOVER_SVG + '<span>正在发现</span></button><button class="wbs-sess-bbtn wbs-auto-pick-btn" type="button" id="wbs-auto-pick">' + AUTO_PICK_SVG + '<span>拾取元素</span></button><div class="wbs-auto-right-actions"><button class="wbs-sess-bbtn" type="button" id="wbs-auto-create">让 ' + esc(WBS_BRAND) + ' 帮我创建</button><button class="wbs-sess-bbtn" type="button" id="wbs-auto-batch">批量操作</button></div></div><div class="wbs-auto-batch-actions" id="wbs-auto-batch-actions" style="display:none"><button class="wbs-sess-bbtn" type="button" id="wbs-auto-select-all">全选</button><span class="wbs-auto-batch-count" id="wbs-auto-batch-count">已选 0</span><button class="wbs-sess-bbtn" type="button" id="wbs-auto-export" disabled>' + EXPORT_ICON + '<span>导出</span></button><button class="wbs-sess-bbtn wbs-sess-delbtn" type="button" id="wbs-auto-batch-apply">' + TRASH_SVG + '<span>删除选中</span></button><button class="wbs-sess-bbtn wbs-auto-batch-cancel" type="button" id="wbs-auto-batch-cancel">取消</button></div></div></div><div class="wbs-sess-official-scope wbs-auto-retention" id="wbs-auto-retention"><span class="wbs-sess-flabel">自动化会话</span><select class="wbs-sess-select wbs-sess-scope-select" id="wbs-auto-retention-select" aria-label="自动化会话保留次数" title="' + escAttr(retentionTitle) + '"><option value="off">不自动清理</option><option value="0">保留最近 0 次 仅清成功旧会话</option><option value="1">保留最近 1 次</option><option value="2">保留最近 2 次</option><option value="3">保留最近 3 次</option><option value="4">保留最近 4 次</option><option value="5">保留最近 5 次</option></select><button class="wbs-sess-bbtn" type="button" id="wbs-auto-clean-empty" title="清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话">清理空壳会话</button></div><div class="wbs-auto-list" id="wbs-auto-list"></div></div>';
      if (WDD_STANDALONE) {
        // 独立应用没有宿主页面 元素拾取与让宿主会话创建任务都依赖注入 对应按钮移除
        var standaloneAutoRemoved = automationPane.querySelectorAll('#wbs-auto-pick, #wbs-auto-create');
        Array.prototype.forEach.call(standaloneAutoRemoved, function (node) { node.remove(); });
      }
      automationPane.querySelector('#wbs-auto-export').addEventListener('click', exportAutomationTasks);
      var autoPickBtn = automationPane.querySelector('#wbs-auto-pick');
      if (autoPickBtn) autoPickBtn.addEventListener('click', startPicker);
      automationPane.querySelector('#wbs-auto-cap').addEventListener('click', showCapabilities);
      var autoCreateBtn = automationPane.querySelector('#wbs-auto-create');
      if (autoCreateBtn) autoCreateBtn.addEventListener('click', showExamples);
      automationPane.querySelector('#wbs-auto-discover').addEventListener('click', showAutomationDiscovery);
      automationPane.querySelector('#wbs-auto-batch').addEventListener('click', function () { automationState.batchMode = true; automationPane.querySelector('#wbs-auto-normal-actions').style.display = 'none'; automationPane.querySelector('#wbs-auto-batch-actions').style.display = 'flex'; syncBatchControls(); render(); });
      automationPane.querySelector('#wbs-auto-select-all').addEventListener('click', function () { var selectable = selectableAutomationTasks(); var shouldSelect = selectable.length > 0 && !selectable.every(function (task) { return automationState.selected[task.id]; }); selectable.forEach(function (task) { automationState.selected[task.id] = shouldSelect; }); render(); syncBatchControls(); });
      automationPane.querySelector('#wbs-auto-batch-cancel').addEventListener('click', function () { automationState.batchMode = false; automationState.selected = {}; automationPane.querySelector('#wbs-auto-normal-actions').style.display = 'flex'; automationPane.querySelector('#wbs-auto-batch-actions').style.display = 'none'; render(); });
      automationPane.querySelector('#wbs-auto-batch-apply').addEventListener('click', function () { var ids = selectedIds(); if (!ids.length) { toast('请至少选择一项', true, root); return; } showAutomationConfirm('删除选中的自动化任务', '删除后无法恢复', function () { api('/api/automations/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: ids, action: 'delete' }) }).then(function () { automationState.selected = {}; automationState.batchMode = false; automationPane.querySelector('#wbs-auto-normal-actions').style.display = 'flex'; automationPane.querySelector('#wbs-auto-batch-actions').style.display = 'none'; return load(); }).catch(function (e) { toast(e.message || '批量操作失败', true, root); }); }); });
      // 自动化会话保留：任务每次新建的会话只留最近几次，更早的软删到回收站。
      // 档位是「每个任务各自保留几次」，不是全局总数。
      var retentionSelect = automationPane.querySelector('#wbs-auto-retention-select');
      var cleanEmptyButton = automationPane.querySelector('#wbs-auto-clean-empty');
      var retentionBusy = false;
      function applyRetentionState() {
        if (retentionSelect) retentionSelect.disabled = retentionBusy;
        if (cleanEmptyButton) cleanEmptyButton.disabled = retentionBusy;
      }
      function loadAutomationRetention() {
        return api('/api/automations/session-retention').then(function (result) {
          if (!result || !retentionSelect) return;
          retentionSelect.value = result.enabled ? String(Number(result.keep) || 0) : 'off';
          automationState.retentionValue = retentionSelect.value;
        }).catch(function () {});
      }
      function restoreRetentionSelection(previous) {
        if (retentionSelect) retentionSelect.value = previous;
        retentionBusy = false;
        applyRetentionState();
      }
      function commitAutomationRetention(enabled, keep, previous, confirmClean) {
        var payload = { enabled: enabled, keep: keep };
        if (confirmClean) payload.confirm = true;
        return api('/api/automations/session-retention', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(function (result) {
          if (!result || result.ok === false) throw new Error((result && result.error) || '请稍后重试');
          automationState.retentionValue = retentionSelect ? retentionSelect.value : previous;
          retentionBusy = false;
          applyRetentionState();
          toast(enabled ? '自动化会话保留最近 ' + keep + ' 次' : '已关闭自动化会话清理', false, root);
          if (result.skipped === 'busy') {
            toast(wbsCleanupTr('当前正在切换账号或同步会话 设置已保存 稍后会自动清理'), false, root);
          } else if (result.pruned) {
            toast('已清理 ' + result.pruned + ' 个旧会话', false, root);
            if (typeof refreshSessionsSilently === 'function') refreshSessionsSilently();
          }
        }).catch(function (error) {
          restoreRetentionSelection(previous);
          toast('保存自动化会话保留设置失败 ' + ((error && error.message) || error), true, root);
        });
      }
      function saveAutomationRetention() {
        if (!retentionSelect || retentionBusy) {
          if (retentionSelect) retentionSelect.value = automationState.retentionValue || 'off';
          return;
        }
        var raw = retentionSelect.value;
        var enabled = raw !== 'off';
        var keep = enabled ? Number(raw) || 0 : 0;
        var previous = automationState.retentionValue || 'off';
        retentionBusy = true;
        applyRetentionState();
        // 先预览会清理哪些会话，由用户确认后才真正保存并清理；没有待清理项时只保存设置。
        api('/api/automations/session-retention', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: enabled, keep: keep, preview: true }),
        }).then(function (preview) {
          if (!preview || preview.ok === false) throw new Error((preview && preview.error) || '请稍后重试');
          var items = Array.isArray(preview.items) ? preview.items : [];
          var total = Number(preview.total) || items.length;
          if (!items.length) return commitAutomationRetention(enabled, keep, previous, false);
          return previewEnsureAccounts().then(function (accounts) {
            var rows = items.map(function (item) {
              var modified = wbsFormatListTime(item && item.updatedAt);
              var label = previewAccountLabel(item && item.userId, accounts);
              var sub = wbsCleanupTr('所属账号') + ' ' + label + (modified ? ' ' + wbsCleanupTr('修改于') + ' ' + modified : '');
              if (item && item.cascade) sub += ' ' + wbsCleanupTr('同源副本');
              var rawTitle = item && (item.customTitle || item.title);
              var title = rawTitle ? String(rawTitle) : wbsCleanupTr('自动化任务会话 ' + String(item && item.id || ''));
              // 用户自定义标题保持原样，仅占位文案走翻译。
              return { title: title, sub: sub };
            });
            var lines = [
              wbsCleanupTr(retentionIsCodeDaddy
                ? '自动化任务新建的会话只保留最近几次 更早的直接删除 最近一次与运行中的会话不自动清理 失败会话最多保留最近 5 条 该客户端没有回收站'
                : '自动化任务新建的会话只保留最近几次 更早的移到回收站 7 天后永久删除 最近一次与运行中的会话不自动清理 失败会话最多保留最近 5 条'),
              wbsCleanupTr('仅清理自动化任务记录的旧会话 不影响手动创建的会话'),
              wbsCleanupTr('将清理 ' + total + ' 个旧会话'),
            ];
            if (keep === 0) lines.push(wbsCleanupTr('保留 0 次时只清理成功且非最近一次的旧会话'));
            var more = '';
            if (total > rows.length || (preview && (preview.listTruncated || preview.hasMore))) {
              more = wbsCleanupTr('仅列出前 ' + rows.length + ' 个 共 ' + total + ' 个');
            }
            wbsConfirm({
              title: wbsCleanupTr('调整自动化会话保留'),
              lines: lines,
              list: rows,
              listMore: more,
              okText: wbsCleanupTr('清理并保存'),
              onConfirm: function () { return commitAutomationRetention(enabled, keep, previous, true); },
              onCancel: function () { restoreRetentionSelection(previous); },
            });
          });
        }).catch(function (error) {
          restoreRetentionSelection(previous);
          toast('读取清理清单失败 ' + ((error && error.message) || error), true, root);
        });
      }
      function cleanupEmptySessions() {
        if (!cleanEmptyButton || retentionBusy) return;
        retentionBusy = true;
        applyRetentionState();
        cleanEmptyButton.textContent = wbsCleanupTr('核对中');
        api('/api/sessions/cleanup-empty', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ preview: true }),
        }).then(function (result) {
          var items = (result && Array.isArray(result.items)) ? result.items : [];
          var total = Number(result && result.total) || items.length;
          if (!items.length && !total) {
            toast('没有可清理的空壳会话', false, root);
            return null;
          }
          return previewEnsureAccounts().then(function (accounts) {
            var rows = items.map(function (item) {
              var created = wbsFormatListTime(item.createdAt);
              var label = previewAccountLabel(item.userId, accounts);
              var sub = wbsCleanupTr('所属账号') + ' ' + label + (created ? ' ' + wbsCleanupTr('创建于') + ' ' + created : '');
              return { title: wbsCleanupTr('空壳会话 ' + String(item.id || '')), sub: sub };
            });
            var lines = [retentionIsCodeDaddy
              ? wbsCleanupTr('只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后无法恢复')
              : wbsCleanupTr('只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后先进入回收站 7 天后永久删除')];
            lines.push(wbsCleanupTr('将清理 ' + total + ' 个空壳会话'));
            var more = '';
            if (total > rows.length) more = wbsCleanupTr('仅列出前 ' + rows.length + ' 个 共 ' + total + ' 个');
            else if (result && result.hasMore) more = wbsCleanupTr('本批之后还有更多空壳会话');
            wbsConfirm({
              title: wbsCleanupTr('清理空壳会话'),
              lines: lines,
              list: rows,
              listMore: more,
              okText: wbsCleanupTr('清理'),
              onConfirm: function () { cleanupEmptySessionsConfirmed(); },
            });
          });
        }).catch(function (error) {
          toast('读取空壳会话失败 ' + (error.message || error), true, root);
        }).then(function () {
          retentionBusy = false;
          applyRetentionState();
          cleanEmptyButton.textContent = '清理空壳会话';
        });
      }
      function cleanupEmptySessionsConfirmed() {
        if (!cleanEmptyButton || retentionBusy) return;
        retentionBusy = true;
        applyRetentionState();
        cleanEmptyButton.textContent = '清理中';
        api('/api/sessions/cleanup-empty', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirm: true }),
        }).then(function (result) {
          var count = Number(result && result.deleted) || 0;
          var more = !!(result && result.hasMore);
          if (count) toast(more ? '已清理 ' + count + ' 个空壳会话 还有更多请再点一次' : '已清理 ' + count + ' 个空壳会话', false, root);
          else toast(more ? '这一批没有空壳会话 还有更多请再点一次' : '没有可清理的空壳会话', false, root);
          if (typeof refreshSessionsSilently === 'function') refreshSessionsSilently();
        }).catch(function (error) {
          toast('清理空壳会话失败 ' + (error.message || error), true, root);
        }).finally(function () {
          retentionBusy = false;
          applyRetentionState();
          cleanEmptyButton.textContent = '清理空壳会话';
        });
      }
      if (retentionSelect) retentionSelect.addEventListener('change', saveAutomationRetention);
      if (cleanEmptyButton) cleanEmptyButton.addEventListener('click', cleanupEmptySessions);
      loadAutomationRetention();
      automationPane.querySelector('#wbs-auto-list').addEventListener('change', function (e) {
        var id = e.target.getAttribute('data-auto-select');
        if (id) {
          automationState.selected[id] = !!e.target.checked;
          syncBatchControls();
          return;
        }
        var enabledId = e.target.getAttribute('data-auto-enabled');
        if (!enabledId) return;
        e.stopPropagation();
        var next = !!e.target.checked;
        e.target.disabled = true;
        api('/api/automations/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [enabledId], action: next ? 'enable' : 'disable' }) })
          .then(function () { toast(next ? '任务已启用' : '任务已停用', false, root); return load(); })
          .catch(function (err) { e.target.checked = !next; toast(err.message || '设置失败', true, root); })
          .finally(function () { e.target.disabled = false; });
      });
      automationPane.querySelector('#wbs-auto-list').addEventListener('click', function (e) {
        var button = e.target.closest && e.target.closest('button[data-auto-run],button[data-auto-stop],button[data-auto-logs],button[data-auto-edit],button[data-auto-copy],button[data-auto-delete],button[data-auto-review],button[data-auto-hy3-upgrade]');
        if (!button || !automationPane.querySelector('#wbs-auto-list').contains(button)) return;
        e.preventDefault();
        e.stopPropagation();
        var id = button.getAttribute('data-auto-run') || button.getAttribute('data-auto-stop') || button.getAttribute('data-auto-logs') || button.getAttribute('data-auto-edit') || button.getAttribute('data-auto-copy') || button.getAttribute('data-auto-delete') || button.getAttribute('data-auto-review') || button.getAttribute('data-auto-hy3-upgrade');
        if (!id) return;
        var task = automationState.tasks.filter(function (item) { return item.id === id; })[0];
        if (button.hasAttribute('data-auto-hy3-upgrade')) {
          showAutomationConfirm('升级为云端发送', '会改写该任务并先自动备份 由你决定是否继续', function () {
            if (button.dataset.autoActionPending) return;
            button.dataset.autoActionPending = '1';
            api('/api/automations/hy3-upgrade', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id }) })
              .then(function () { toast('已升级为云端发送', false, root); return load(); })
              .catch(function (err) { toast(err.message || '升级失败 请重试', true, root); })
              .finally(function () { delete button.dataset.autoActionPending; });
          }, '确认升级', 'wbs-modal-ok');
        } else if (button.hasAttribute('data-auto-review')) startSafetyReview(task);
        else if (button.hasAttribute('data-auto-stop')) {
          if (button.dataset.autoActionPending) return;
          button.dataset.autoActionPending = '1';
          var stopRunId = String(button.getAttribute('data-auto-stop') || '');
          if (stopRunId) automationState.stopping[stopRunId] = true;
          render(); // 立即进入正在停止转圈 + 置灰态
          api('/api/automations/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: id }) })
            .then(function (result) { toast(result && result.run && result.run.status === 'running' ? '正在安全停止' : '任务已停止', false, root); return load(); })
            .catch(function (err) { toast(err.message || '停止失败', true, root); })
            .finally(function () {
              // 保持转圈至少一小段可感知窗口，再撤掉“停止中”标记，让按钮回到“运行”
              setTimeout(function () { if (stopRunId) delete automationState.stopping[stopRunId]; render(); }, 900);
              delete button.dataset.autoActionPending;
            });
        } else if (button.hasAttribute('data-auto-run')) {
          if (button.dataset.autoActionPending) return;
          button.dataset.autoActionPending = '1';
          api('/api/automations/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id }) })
            .then(function (result) { if (result && result.run) automationState.runs.unshift(result.run); toast('任务已开始运行', false, root); render(); return load(); })
            .catch(function (err) { toast(err.message || '运行失败', true, root); })
            .finally(function () { delete button.dataset.autoActionPending; });
        } else if (button.hasAttribute('data-auto-logs')) showAutomationLogs(task);
        else if (button.hasAttribute('data-auto-edit')) showEditor(task);
        else if (button.hasAttribute('data-auto-copy')) {
          var copy = JSON.parse(JSON.stringify(task));
          copy.id = 'task_' + Date.now().toString(36);
          copy.name = task.name + ' 副本';
          delete copy.builtinManaged;
          showEditor(copy);
        }
        else if (button.hasAttribute('data-auto-delete')) {
          if (wbsIsBuiltinAutomation(task)) { toast('内置任务由程序维护 不能删除', true, root); return; }
          showAutomationConfirm('删除该自动化任务', '删除后无法恢复', function () { api('/api/automations/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [id], action: 'delete' }) }).then(load).catch(function (err) { toast(err.message || '删除失败', true, root); }); });
        }
      });
      registerDisposer(function () { stopAutomationWatch(); if (automationState.reviewPollTimer) clearTimeout(automationState.reviewPollTimer); if (automationPane.__wbsRefreshDiscovery === loadAutomationDiscovery) delete automationPane.__wbsRefreshDiscovery; hideEditor(); root.querySelectorAll('.wbs-auto-dialog-mask').forEach(closePanelModal); });
      load();
      loadAgentInfo();
      loadAutomationDiscovery();
      automationPane.__wbsRefreshDiscovery = loadAutomationDiscovery;
      var automationVisibilityHandler = function () {
        if (document.visibilityState === 'visible') load();
      };
      document.addEventListener('visibilitychange', automationVisibilityHandler);
      registerDisposer(function () { document.removeEventListener('visibilitychange', automationVisibilityHandler); });
    }

