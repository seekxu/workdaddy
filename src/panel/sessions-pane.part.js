    // ===== 会话 pane（构建：账号/时间筛选 + 按空间分组[默认6条/展开全部] + 刷新 + 批量操作[迁移/删除]）=====
    var sessionsState = {
      uid: undefined, currentUid: '', range: 'all', minBytes: 0, totalBytes: null, list: [], spaces: [], selected: {}, wsExpanded: {}, accounts: [],
      batchMode: false, autoCopy: null, autoCopyAll: false, autoCopyBusy: {}, autoSyncAutomations: false, autoSyncAutomationsBusy: false, officialScope: 'per-account', officialAutomations: null, officialScopeBusy: false, officialTasks: [], officialAccounts: [], officialTaskQuery: '', officialTaskExpanded: {}, officialNewCount: 0, officialBadgeAt: 0, officialTaskBusy: false, officialTaskSupported: true, autoCopyJob: null, autoCopyPollTimer: null,
      sharedPool: null, sharedPoolBusy: false, restoreBackupBusy: false, ownership: null,
      syncSettings: null, syncSettingsAt: 0, syncSettingsBusy: false, syncModeBusy: false, syncModePending: null, syncSettingsSerial: 0, syncSettingsPending: null, syncSettingsLiveBusy: false, syncTargetsBusy: false, syncTargetsPending: 0, linkFingerprint: '',
      modalReturnFocus: null,
      searchQuery: '', searchResults: [], searchState: '', searchMode: '', searchIndexed: 0, searchSessions: 0, searchHitTotal: 0, searchTimer: null, searchSerial: 0, searching: false
    };
    function isTaskSessionRecordUI(s) {
      // 任务（未选择项目/一次性）会话：以官方 is_playground=1 为准。
      // 普通工作区也用 WorkBuddy\\YYYY-MM-DD-HH-MM-SS 命名，仅凭 cwd 无法区分。
      return !!(s && Number(s.is_playground) === 1);
    }
    // 分组键优先用官方空间 id：同一空间下的 D:\x 与 D:/x、以及一个空间的多个
    // 关联目录都会落进同一组；旧库 / CodeDaddy 没有空间信息时退回 cwd。
    function sessionGroupKeyUI(s) {
      var owner = String((s && s.user_id) || sessionsState.uid || '');
      var spaceId = String((s && s.spaceId) || '').trim();
      return spaceId ? owner + '::space:' + spaceId : owner + '::' + (canonicalWorkspaceUI(s && s.cwd) || '(未指定空间)');
    }
    // 官方空间列表里也包括还没有任何会话的空空间：用户需要完整看到客户端侧边栏
    // 里的全部空间（新建的空间往往先是空的），不能只显示「有会话的」那几个。
    // 指定账号时只保留该账号的空间，避免多账号视图串组。
    function sessionSpacesUI() {
      var list = Array.isArray(sessionsState.spaces) ? sessionsState.spaces : [];
      var uid = String(sessionsState.uid || '');
      return list.filter(function (space) {
        if (!space || !space.id) return false;
        var owner = String(space.uid || '');
        if (uid && owner && owner !== uid) return false;
        return true;
      });
    }
    function canonicalWorkspaceUI(cwd) {
      var value = String(cwd || '').trim().replace(/\\/g, '/');
      if (!value) return '';
      value = value.replace(/\/+/g, '/');
      var parts = value.split('/');
      var out = [];
      parts.forEach(function (part) {
        if (!part || part === '.') return;
        if (part === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); return; }
        out.push(part);
      });
      value = (value.charAt(0) === '/' ? '/' : '') + out.join('/');
      if (value.length > 1) value = value.replace(/\/+$/, '');
      return value;
    }
    var SESS_WS_INIT = 6;    // 每个空间默认显示条数
    function sessionCopyAccountLabel(uid, fallbackName) {
      var key = String(uid || '');
      var account = localAccountByUid(key);
      if (account) return resolveAccountLabel(account, fallbackName || '未命名账号');
      if (fallbackName) return resolveAccountLabel({ uid: key, nickname: fallbackName }, fallbackName);
      return key ? '账号 ' + key.slice(0, 6) : '账号';
    }
    function renderSessionCopyProgress(job) {
      sessionsState.autoCopyJob = job || null;
      var box = sessionsPane && sessionsPane.querySelector('#wbs-sess-copy-progress');
      if (!box) return;
      if (!job) { box.hidden = true; return; }
      var active = job.status === 'queued' || job.status === 'running';
      // The sessions page is a live progress surface. Do not leave a stale
      // completion card visible after the next status poll.
      if (!active && job.status !== 'error') { box.hidden = true; return; }
      var total = Math.max(0, Number(job.total) || 0);
      var processed = Math.min(total, Math.max(0, Number(job.processed) || 0));
      var percent = total ? Math.round(processed / total * 100) : (active ? 0 : 100);
      var title = job.status === 'queued' ? '会话同步等待中' : job.status === 'running' ? '正在同步会话' : '会话同步失败';
      var route = sessionCopyAccountLabel(job.sourceUid, job.sourceName) + ' → ' + sessionCopyAccountLabel(job.targetUid, job.targetName);
      var detail = route;
      if (active && job.currentLabel) detail += ' ' + job.currentLabel;
      else if (job.status === 'done') detail += ' 新同步 ' + (Number(job.copied) || 0) + ' 跳过 ' + (Number(job.skipped) || 0) + ' 空会话 超大会话 已存在';
      else if (job.status === 'conflict') detail += ' ' + (Number(job.conflicts) || 1) + ' 个会话已分叉 已保留双方内容';
      else if (job.status === 'partial') detail += ' 有 ' + ((Number(job.failed) || 0) + (Number(job.partial) || 0)) + ' 项需要留意';
      else if (job.status === 'error') detail += ' ' + (job.error || '同步任务异常中断 请稍后重新同步');
      if (job.warning) detail += ' ' + job.warning;
      box.className = 'wbs-sess-copy-progress is-' + String(job.status || 'running');
      box.querySelector('.wbs-sess-copy-title').textContent = title;
      box.querySelector('.wbs-sess-copy-detail').textContent = detail;
      var progress = box.querySelector('.wbs-sess-copy-track');
      progress.setAttribute('aria-valuenow', String(percent));
      progress.setAttribute('aria-valuetext', title + ' ' + processed + '/' + total);
      box.querySelector('.wbs-sess-copy-fill').style.width = percent + '%';
      box.hidden = false;
    }
    function scheduleSessionCopyProgressPoll(delay) {
      if (sessionsState.autoCopyPollTimer) clearTimeout(sessionsState.autoCopyPollTimer);
      sessionsState.autoCopyPollTimer = setBuildTimeout(pollActiveSessionCopyJob, delay);
    }
    function pollActiveSessionCopyJob() {
      sessionsState.autoCopyPollTimer = null;
      api('/api/sessions/auto-copy/active').then(function (result) {
        var job = result && result.job;
        renderSessionCopyProgress(job);
        scheduleSessionCopyProgressPoll(job && (job.status === 'queued' || job.status === 'running') ? 700 : 2500);
      }).catch(function () { scheduleSessionCopyProgressPoll(3000); });
    }
    function buildSessionsPane() {
      if (!sessionsPane) return;
      sessionsPane.dataset.built = '1';
      sessionsPane.innerHTML =
        '<div class="wbs-pcard">' +
        '<div class="wbs-sess-search-row">' +
        '<input class="wbs-sess-search" id="wbs-sess-search" type="search" placeholder="搜索全部账号的会话内容" aria-label="搜索全部账号的会话内容" autocomplete="off" spellcheck="false">' +
        '<button class="wbs-sess-bbtn wbs-sess-search-clear" type="button" id="wbs-sess-search-clear" title="清除搜索" hidden>清除搜索</button>' +
        '<span class="wbs-sess-search-status" id="wbs-sess-search-status" role="status" aria-live="polite"></span>' +
        // 全局折叠按钮挪到列表概要行最左，与组头折叠三角同一套图标和点击语义；
        // 工具栏这一行只留搜索与低频入口。
        // 其他设置改成下拉菜单：低频工具不需要单独占一个弹窗，也不需要遮住列表。
        '<div class="wbs-sess-morewrap">' +
        '<button class="wbs-sess-bbtn" type="button" id="wbs-sess-other" aria-haspopup="menu" aria-expanded="false">其他设置</button>' +
        '<div class="wbs-sess-morelist" id="wbs-sess-other-menu" role="menu" aria-labelledby="wbs-sess-other" hidden>' +
        '<button class="wbs-sess-moreopt" type="button" role="menuitem" id="wbs-sess-restore-backup" hidden title="用最近一次共享池备份恢复会话数据">恢复备份</button>' +
        '<button class="wbs-sess-moreopt" type="button" role="menuitem" id="wbs-sess-reclaim-owner" hidden title="把归属其他账号的会话切回当前登录账号 不复制文件">切回当前账号</button>' +
        '<button class="wbs-sess-moreopt" type="button" role="menuitem" id="wbs-sess-import" title="从加密文件导入会话">导入</button>' +
        '<button class="wbs-sess-moreopt" type="button" role="menuitem" id="wbs-sess-duplicates" title="检查重复同步副本">重复副本</button>' +
        '<button class="wbs-sess-moreopt" type="button" role="menuitem" id="wbs-sess-purge" title="永久清理官方客户端已标记删除的会话">清理已删除</button>' +
        '<button class="wbs-sess-moreopt" type="button" role="menuitem" id="wbs-sess-refresh" title="重新读取会话列表">刷新</button>' +
        '</div>' +
        '</div>' +
        '</div>' +
        '<div class="wbs-sess-search-results" id="wbs-sess-search-results" hidden></div>' +
        '<div class="wbs-sess-filters">' +
        '<div class="wbs-sess-filter-row wbs-sess-account-filter"><span class="wbs-sess-flabel">账号</span><select class="wbs-sess-select" id="wbs-sess-account-select" title="选择要查看的账号"><option value="">加载中</option></select></div>' +
        '<div class="wbs-sess-filter-row wbs-sess-time-filter"><span class="wbs-sess-flabel">时间</span><select class="wbs-sess-select" id="wbs-sess-range-select" title="筛选会话时间范围">' +
        '<option value="all" data-range="all" selected>全部</option>' +
        '<option value="today" data-range="today">今天</option>' +
        '<option value="7d" data-range="7d">近 7 天</option>' +
        '<option value="30d" data-range="30d">近 30 天</option>' +
        '</select></div>' +
        '<div class="wbs-sess-filter-row wbs-sess-size-filter"><span class="wbs-sess-flabel">大小</span><select class="wbs-sess-select" id="wbs-sess-size-select" title="筛选会话大小">' +
        '<option value="0" data-min-bytes="0" selected>全部</option>' +
        '<option value="10485760" data-min-bytes="10485760">10 MB 以上</option>' +
        '<option value="104857600" data-min-bytes="104857600">100 MB 以上</option>' +
        '</select></div>' +
        '</div>' +
        // 同步方式从弹窗改成一行常驻工具栏；三档是切换按钮，不用下拉：
        // 只有三个互斥档位，展开下拉反而多一次点击、也看不出当前档。
        '<div class="wbs-sess-syncbar wbs-sess-linkbar" id="wbs-sess-linkbar">' +
        '<span class="wbs-sess-flabel">同步方式</span>' +
        '<div class="wbs-sess-seg" id="wbs-sess-mode-seg" role="group" aria-label="同步方式">' +
        '<button class="wbs-sess-seg-btn" type="button" data-mode="off" aria-pressed="false" title="关闭后不再自动同步 行内仍可单独连接">关闭</button>' +
        '<button class="wbs-sess-seg-btn" type="button" data-mode="session" aria-pressed="false" title="每个会话单独连接 可指定同步到哪些账号">同步会话</button>' +
        '<button class="wbs-sess-seg-btn" type="button" data-mode="pool" aria-pressed="false" title="共享会话池 所有账号共用一份">共享会话池</button>' +
        '</div>' +
        '<div class="wbs-sess-targetswrap" id="wbs-sess-targetswrap" hidden>' +
        '<button class="wbs-sess-bbtn wbs-sess-targets-btn" type="button" id="wbs-sess-targets-btn" aria-haspopup="dialog" aria-expanded="false" title="选择这个范围要连接同步到哪些账号">' +
        '<span class="wbs-sess-targets-label" id="wbs-sess-targets-label">目标账号</span>' +
        '<svg class="wbs-sess-caret" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>' +
        '</button>' +
        '</div>' +
        // 会话连接图入口：连线在图的窗口里做，行上只留结果。
        '<button class="wbs-sess-bbtn wbs-sess-graph-btn" type="button" id="wbs-sess-graph-btn" title="打开会话连接图 查看或连接账号">' +
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.4"/><circle cx="18" cy="12" r="2.4"/><circle cx="6" cy="18" r="2.4"/><path d="M8.2 7.2 15.8 11M8.2 16.8 15.8 13"/></svg>' +
        '<span class="wbs-sess-graph-label">会话连接图</span>' +
        '</button>' +
        '<span class="wbs-sess-sync-error" id="wbs-sess-sync-error" role="alert" hidden>' +
        '<span>同步设置读取失败</span>' +
        '<button class="wbs-sess-bbtn" type="button" id="wbs-sess-sync-retry">重试</button>' +
        '</span>' +
        '</div>' +
        // 上次共享池操作没做完时，三档里只有「恢复备份」能往下走。把入口和真实
        // 失败原因放在档位下面，用户不用去其他设置里找，也不会只看到一句结果未知。
        '<div class="wbs-sess-pool-notice" id="wbs-sess-pool-notice" role="alert" hidden>' +
        '<span class="wbs-sess-pool-notice-text" id="wbs-sess-pool-notice-text"></span>' +
        // 去重中断时行已删、正文在隔离区：点这一颗当场补回，不退出客户端。
        '<button class="wbs-sess-bbtn" type="button" id="wbs-sess-pool-notice-repair" hidden>立即补回会话</button>' +
        '<button class="wbs-sess-bbtn" type="button" id="wbs-sess-pool-notice-restore">恢复备份</button>' +
        '</div>' +
        // 同步定时任务是切号行为本身，放在主界面常驻一行，不再塞进同步设置弹窗。
        '<div class="wbs-sess-syncbar" id="wbs-sess-syncbar">' +
        '<button class="wbs-sess-auto-all" type="button" id="wbs-sess-auto-automations" role="checkbox" aria-checked="false" aria-label="同步定时任务" title="切换账号时保持所有已保存账号的定时任务一致 包括重命名和删除">' +
        '<span class="wbs-sess-auto-all-box" aria-hidden="true"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="12" height="12" rx="2"/><path class="wbs-sess-auto-all-check" d="m4.5 8 2.2 2.2L11.5 5.5"/></svg></span>' +
        '<span class="wbs-sess-auto-all-label">同步定时任务</span>' +
        '</button>' +
        '<div class="wbs-sess-official-scope" id="wbs-sess-official-scope" hidden>' +
        '<span class="wbs-sess-flabel">执行范围</span>' +
        '<select class="wbs-sess-select wbs-sess-scope-select" id="wbs-sess-official-scope-select" aria-label="定时任务执行范围" title="会话定时任务的执行范围">' +
        '<option value="per-account">每个账号各执行一次</option>' +
        '<option value="once">任一账号执行过就跳过</option>' +
        '</select>' +
        '</div>' +
        // 任务列表入口是这一行自己的按钮，不放执行范围那格里：窄档下两者会一起换行，
        // 把「执行范围」和下拉拆到两行；拆开后窄档只多占一行。
        '<button class="wbs-sess-bbtn wbs-sess-official-list" type="button" id="wbs-sess-official-list" aria-label="定时任务列表" title="定时任务列表">' +
        '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6 4h8M6 8h8M6 12h8M2.6 4h.01M2.6 8h.01M2.6 12h.01"/></svg>' +
        '<span class="wbs-sess-official-label">定时任务列表</span><span class="wbs-sess-newdot" id="wbs-sess-official-new" hidden></span></button>' +
        '</div>' +
        // 概要行：最左是全局折叠三角（与组头同一套 svg），右侧只报两个数——
        // 会话条数与总大小；连接状态在图和行内胶囊上看，这里不再统计。
        '<div class="wbs-sess-status" id="wbs-sess-status">' +
        '<button class="wbs-sess-grouptoggle wbs-sess-fold" type="button" id="wbs-sess-fold" aria-expanded="true" title="折叠全部" aria-label="折叠全部">' +
        '<svg class="wbs-sess-fold-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.6 6 8 10.4 12.4 6"/></svg>' +
        '</button>' +
        '<span class="wbs-sess-count" id="wbs-sess-count"></span>' +
        // 批量动作入口与「批量选择」同组靠右：进入选择后显示导出 / 删除，未选中时置灰。
        '<span class="wbs-sess-actiongrp" id="wbs-sess-actiongrp">' +
        // 批量动作图标按钮：导出（上箭头入托盘）与删除（垃圾桶），文字走 title 与 aria-label。
        '<button class="wbs-sess-bbtn wbs-sess-batchbtn wbs-sess-batchicon" type="button" id="wbs-sess-export" title="导出所选会话" aria-label="导出所选会话" hidden>' + EXPORT_ICON + '</button>' +
        '<button class="wbs-sess-bbtn wbs-sess-batchbtn wbs-sess-batchicon wbs-sess-batchdel" type="button" id="wbs-sess-delete" title="删除所选会话" aria-label="删除所选会话" hidden>' +
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>' +
        '<button class="wbs-sess-bbtn wbs-sess-pickbtn" type="button" id="wbs-sess-batch" aria-pressed="false">批量选择</button>' +
        '</span>' +
        '</div>' +
        '<div class="wbs-sess-copy-progress" id="wbs-sess-copy-progress" role="status" aria-live="polite" hidden>' +
        '<div class="wbs-sess-copy-head"><span class="wbs-sess-copy-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></span><strong class="wbs-sess-copy-title">正在同步会话</strong></div>' +
        '<div class="wbs-sess-copy-detail"></div><div class="wbs-sess-copy-track" role="progressbar" aria-label="会话同步进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="wbs-sess-copy-fill"></span></div>' +
        '</div>' +
        '<input type="file" id="wbs-sess-import-file" accept=".wds,.json,application/json,application/octet-stream" style="display:none">' +
        // 首次进入会话页、还没做过同步方式选择时，列表位置显示这张三选一卡片。
        // role=group + aria-labelledby：卡片是一组并列选项而不是弹窗，读屏要能先报出组名。
        '<div class="wbs-pcard wbs-sess-onboarding" id="wbs-sess-onboarding" role="group" aria-labelledby="wbs-sess-onboarding-title" hidden>' +
        '<div class="wbs-sess-onboarding-title" id="wbs-sess-onboarding-title">选择同步方式</div>' +
        '<div class="wbs-sess-onboarding-note">同一份会话如何在账号之间共用</div>' +
        '<div class="wbs-sess-onboarding-opts">' +
        '<button class="wbs-sess-onboarding-opt" type="button" data-sync-choice="pool">' +
        '<span class="wbs-sess-onboarding-opt-name">共享会话池</span>' +
        '<span class="wbs-sess-onboarding-opt-desc">所有账号共用一份 切换账号不复制文件</span>' +
        '</button>' +
        '<button class="wbs-sess-onboarding-opt" type="button" data-sync-choice="session">' +
        '<span class="wbs-sess-onboarding-opt-name">同步会话</span>' +
        '<span class="wbs-sess-onboarding-opt-desc">每个会话单独选择 可以指定账号</span>' +
        '</button>' +
        '<button class="wbs-sess-onboarding-opt" type="button" data-sync-choice="off">' +
        '<span class="wbs-sess-onboarding-opt-name">暂不开启</span>' +
        '<span class="wbs-sess-onboarding-opt-desc">新会话不再同步 随时可以改</span>' +
        '</button>' +
        '</div>' +
        '</div>' +
        '<div class="wbs-sess-list" id="wbs-sess-list" tabindex="-1"></div>' +
        '</div>' +
        // 灵感暂存不在会话页面板占卡片：它与会话绑定，只出现在输入框的灵感图标浮层里。
        // 目标账号与单条连接共用同一个浮层：打开时挂到 body，面板与列表的 overflow 裁不到。
        '<div class="wbs-sess-pop" id="wbs-sess-pop" role="dialog" aria-labelledby="wbs-sess-pop-title" hidden>' +
        '<div class="wbs-sess-pop-title" id="wbs-sess-pop-title">目标账号</div>' +
        '<div class="wbs-sess-pop-note" id="wbs-sess-pop-note" hidden></div>' +
        '<div class="wbs-sess-pop-list" id="wbs-sess-pop-list" role="group" aria-labelledby="wbs-sess-pop-title"></div>' +
        '<div class="wbs-sess-pop-actions">' +
        '<button class="wbs-sess-bbtn wbs-sess-pop-disconnect" type="button" id="wbs-sess-pop-disconnect" hidden>断开连接</button>' +
        '<button class="wbs-sess-bbtn wbs-sess-pop-cancel" type="button" id="wbs-sess-pop-cancel">取消</button>' +
        '<button class="wbs-sess-bbtn wbs-sess-pop-apply" type="button" id="wbs-sess-pop-apply">应用</button>' +
        '</div>' +
        '</div>' +
        '<div class="wbs-modal-mask wbs-modal-mask-panel wbs-sess-export-progress" id="wbs-sess-export-progress" hidden>' +
        '<div class="wbs-modal wbs-sess-export-dialog" role="dialog" aria-modal="true" aria-labelledby="wbs-export-title" aria-describedby="wbs-export-detail">' +
        '<div class="wbs-modal-title" id="wbs-export-title" data-export-title></div>' +
        '<div class="wbs-modal-body" aria-live="polite"><progress data-export-progress max="100" aria-label="导出进度"></progress><div id="wbs-export-detail" data-export-detail></div></div>' +
        '<div class="wbs-modal-actions"><button type="button" class="wbs-modal-btn" data-export-cancel>取消导出</button><button type="button" class="wbs-modal-btn" data-export-close>关闭</button><button type="button" class="wbs-modal-btn wbs-modal-ok" data-export-open hidden>打开导出目录</button></div></div></div>' +
        '<div class="wbs-modal-mask" id="wbs-sess-modal" hidden>' +
        '<div class="wbs-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-sess-modal-title">' +
        '<div class="wbs-modal-title" id="wbs-sess-modal-title">操作会话</div>' +
        '<div class="wbs-modal-body" id="wbs-sess-modal-body"></div>' +
        '<div class="wbs-modal-actions">' +
        '<button class="wbs-modal-btn" type="button" id="wbs-sess-modal-cancel">取消</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" id="wbs-sess-modal-ok">确定</button>' +
        '</div>' +
        '</div>' +
        '</div>';
      wireSessionsPane();
      loadSessionAccounts();
      loadSessions();
      // 进入会话页就读一次同步设置：首次进入的三选一卡片不能等用户打开同步设置弹窗。
      loadSyncSettings();
      // 低负载模式：心跳仍是 5 秒，实际刷新降到 15 秒（切开关立即生效）。
      var sessionsSilentLastPoll = Date.now();
      setBuildInterval(function () {
        var now = Date.now();
        if (now - sessionsSilentLastPoll < wbsLitePollGap(5000)) return;
        sessionsSilentLastPoll = now;
        refreshSessionsSilently();
        // 连接图开着时同步规则单独补一次：切号前后新联/断联要立刻反映到线上。
        if (typeof connGraphOpen === 'function' && connGraphOpen()) connGraphLiveTick();
        // 新建定时任务的提示搭同一条心跳：最长晚一分钟出现，不另开定时器。
        if (typeof refreshOfficialTaskBadge === 'function') refreshOfficialTaskBadge();
      }, 5000);
      loadAutomationSyncSetting();
      pollActiveSessionCopyJob();
      pollSessionExport();
      registerDisposer(function () { if (sessionsState.autoCopyPollTimer) clearTimeout(sessionsState.autoCopyPollTimer); });
      registerDisposer(function () { if (sessionsState.exportPollTimer) clearTimeout(sessionsState.exportPollTimer); });
      registerDisposer(function () {
        if (sessionsState.duplicateKeyHandler) {
          document.removeEventListener('keydown', sessionsState.duplicateKeyHandler, true);
          sessionsState.duplicateKeyHandler = null;
        }
      });
    }

    function renderSessionExport(job) {
      var card = sessionsState.exportModal || (sessionsPane && sessionsPane.querySelector('#wbs-sess-export-progress'));
      if (!card) return;
      sessionsState.exportJob = job;
      var wasHidden = card.hidden;
      card.hidden = !job || sessionsState.exportDismissed === job.id + ':' + (job.running ? 'running' : job.status);
      var button = sessionsPane.querySelector('#wbs-sess-export');
      if (button) button.disabled = !!(job && job.running);
      if (!job) return;
      card.querySelector('[data-export-title]').textContent = ({ preparing: '正在准备导出', writing: '正在导出会话', cancelling: '正在取消导出', cancelled: '会话导出已取消', completed: '会话导出完成', failed: '会话导出失败' })[job.status] || '正在准备导出';
      var progress = card.querySelector('[data-export-progress]');
      progress.hidden = !job.running;
      if (job.status === 'preparing') progress.removeAttribute('value'); else progress.value = job.percent || 0;
      var exportDetail = job.file || job.error ||
        (job.totalBytes ? sessionCopySizeText(job.processedBytes) + ' / ' + sessionCopySizeText(job.totalBytes) + ' ' + job.percent + '%' : '');
      if (job.warning) exportDetail = (exportDetail ? exportDetail + ' ' : '') + job.warning;
      card.querySelector('[data-export-detail]').textContent = exportDetail;
      card.querySelector('[data-export-cancel]').hidden = !job.running;
      card.querySelector('[data-export-cancel]').disabled = job.status === 'cancelling';
      card.querySelector('[data-export-open]').hidden = job.status !== 'completed';
      var closeBtn = card.querySelector('[data-export-close]');
      closeBtn.textContent = job.running ? wbsTranslateString('后台运行', WBS_LANGUAGE) : wbsTranslateString('关闭', WBS_LANGUAGE);
      // 运行中「后台运行」是唯一的继续动作，用主按钮；完成后主按钮让给「打开导出目录」。
      closeBtn.classList.toggle('wbs-modal-ok', !!job.running);
      if (wasHidden && !card.hidden) setBuildTimeout(function () {
        if (alive && !card.hidden) card.querySelector('[data-export-close]').focus();
      }, 0);
    }

    function dismissSessionExport() {
      var job = sessionsState.exportJob;
      if (!job) return;
      sessionsState.exportDismissed = job.id + ':' + (job.running ? 'running' : job.status);
      renderSessionExport(job);
      var button = sessionsPane && sessionsPane.querySelector('#wbs-sess-export');
      if (button && !button.disabled) button.focus();
    }

    function pollSessionExport(id) {
      if (sessionsState.exportPollTimer) clearTimeout(sessionsState.exportPollTimer);
      sessionsState.exportPollTimer = null;
      var serial = sessionsState.exportReadSerial = (sessionsState.exportReadSerial || 0) + 1;
      return api('/api/sessions/export' + (id ? '?id=' + encodeURIComponent(id) : '')).then(function (result) {
        if (!alive || serial !== sessionsState.exportReadSerial) return;
        renderSessionExport(result.job);
        if (result.job && result.job.running) sessionsState.exportPollTimer = setBuildTimeout(function () { pollSessionExport(result.job.id); }, 800);
      }).catch(function (error) {
        if (!alive || serial !== sessionsState.exportReadSerial) return;
        if (error.payload && error.payload.code === 'EXPORT_JOB_NOT_FOUND') return pollSessionExport();
        var detail = sessionsState.exportModal && sessionsState.exportModal.querySelector('[data-export-detail]');
        if (detail && sessionsState.exportJob) detail.textContent = '导出进度暂时无法读取 正在重试';
        sessionsState.exportPollTimer = setBuildTimeout(function () { pollSessionExport(id); }, 2500);
      });
    }

    function sortSessionAccounts(accounts, accountOrder) {
      var ordered = (accounts || []).slice();
      return ordered.map(function (account, index) {
        var expiry = Infinity;
        (Array.isArray(account.creditSegments) ? account.creditSegments : []).forEach(function (segment) {
          if (!segment || Number(segment.remaining) <= 0 || segment.expiresAt === null || segment.expiresAt === undefined || segment.expiresAt === '') return;
          var value = Number(segment.expiresAt);
          if (isFinite(value) && value < expiry) expiry = value;
        });
        return { account: account, index: index, expiry: expiry };
      }).sort(function (a, b) {
        if (accountOrder && accountOrder.mode === 'fixed') {
          var left = Number(a.account.sort) > 0 ? Number(a.account.sort) : Infinity;
          var right = Number(b.account.sort) > 0 ? Number(b.account.sort) : Infinity;
          return left === right ? a.index - b.index : left - right;
        }
        return a.expiry === b.expiry ? a.index - b.index : a.expiry - b.expiry;
      }).map(function (item) {
        return item.account;
      });
    }

    // 加载账号下拉（当前账号 + 全部备份账号 + 全部账号）
    function loadSessionAccounts() {
      var sel = sessionsPane.querySelector('#wbs-sess-account-select');
      if (!sel) return;
      // 连点重试会并发两次请求：后到的旧响应不能覆盖新结果
      var serial = (sessionsState.accountsReadSerial || 0) + 1;
      sessionsState.accountsReadSerial = serial;
      api('/api/accounts').then(function (d) {
        if (serial !== sessionsState.accountsReadSerial) return;
        var accts = sortSessionAccounts((d && d.accounts) || [], d && d.accountOrder);
        sessionsState.accounts = accts;
        var curUid = (d && d.current && d.current.uid) || '';
        sessionsState.currentUid = curUid;
        // 识别不出当前账号时（多份登录态无法判定 / 账号能力关闭），不传 uid 拿到
        // 的其实是全部账号；下拉首项必须如实写明，否则「当前账号」会显示成别人
        // 的会话与空分组，看起来像串号。
        var curName = curUid ? '当前账号' : '全部账号 未识别当前账号';
        for (var i = 0; i < accts.length; i++) if (accts[i].uid === curUid) curName = resolveAccountLabel(accts[i], curName);
        var html = '<option value="">' + esc(curName) + '</option>';
        accts.forEach(function (a) {
          if (a.uid === curUid) return;
          html += '<option value="' + escAttr(a.uid) + '">' + esc(resolveAccountLabel(a, '账号' + String(a.uid || '').slice(0, 4))) + '</option>';
        });
        // 识别不出当前账号时首项已经等于「全部账号」，不再重复一个同义选项。
        if (curUid) html += '<option value="*">全部账号</option>';
        sel.innerHTML = html;
        sel.disabled = false;
        // 恢复当前筛选：uid=undefined(当前账号,value="") / ''(全部,value="*") / 具体 uid
        sel.value = sessionsState.uid === '' ? '*' : (sessionsState.uid || '');
        sel.onchange = function () {
          var v = sel.value;
          // 约定：空字符串=当前账号(不传 uid)，星号→传空串=全部账号
          sessionsState.uid = (v === '') ? undefined : (v === '*' ? '' : v);
          sessionsState.selected = {};
          loadSessions();
          if (sessionsState.searchQuery) scheduleSessionSearch(0);
        };
      }).catch(function () {
        if (serial !== sessionsState.accountsReadSerial) return;
        // 账号接口失败不能让下拉停住：首项说明状态，次项可重试，change 监听负责重拉。
        // 首项保持 value="" 并被选中，重试项每次都算一次真实切换，失败后还能再点。
        if (!sel) return;
        sel.innerHTML = '<option value="">账号读取失败</option>' +
          '<option value="__retry__">点击重试</option>';
        sel.value = '';
        sel.disabled = false;
      });
    }

    function canRefreshSessions() {
      return alive && state.open && !document.hidden && sessionsPane && sessionsPane.classList.contains('active') &&
        !sessionsState.batchMode && !Object.keys(sessionsState.selected || {}).some(function (id) { return sessionsState.selected[id]; }) &&
        !sessionsState.autoCopyAllBusy && !sessionsState.autoSyncAutomationsBusy && !sessionsState.sharedPoolBusy &&
        !(sessionsState.exportJob && sessionsState.exportJob.running) &&
        !(sessionsState.autoCopyJob && /^(queued|running)$/.test(sessionsState.autoCopyJob.status)) &&
        !Array.from(root.querySelectorAll('.wbs-modal-mask, .wbs-panel-modal-mask')).some(function (mask) {
          // 连接图与前后的连线本来就要跟着真实数据走：它自己挡不住会话轮询，
          // 否则切号期间新联/断联的规则要等关窗才更新。
          if (mask.id === 'wbs-conn-graph') return false;
          return !mask.hidden && mask.getClientRects().length > 0;
        });
    }
    function refreshSessionsSilently() {
      if (!canRefreshSessions() || sessionsState.loading) return;
      return loadSessions({ silent: true });
    }
    function loadSessions(options) {
      if (!sessionsPane) return;
      var listEl = sessionsPane.querySelector('#wbs-sess-list');
      if (!listEl) return;
      var silent = !!(options && options.silent);
      if (silent && (!canRefreshSessions() || sessionsState.loading)) return;
      var snapshot = silent ? JSON.stringify([sessionsState.list, sessionsState.totalBytes, sessionsState.autoCopy, sessionsState.autoCopyAll, sharedPoolUiStateKey(sessionsState.sharedPool), sessionsState.ownership, sessionsState.spaces]) : null;
      var serial = sessionsState.readSerial = (sessionsState.readSerial || 0) + 1;
      sessionsState.loading = true;
      if (!silent) listEl.innerHTML = '<div class="wbs-empty">加载中</div>';
      // uid: undefined=当前账号(不传)，''=全部账号，具体值=指定账号
      var url = '/api/sessions?range=' + (sessionsState.range || '7d');
      if (sessionsState.uid !== undefined) url += '&uid=' + encodeURIComponent(sessionsState.uid);
      // 用户主动刷新时让 daemon 重新读取官方 spaces 表，修正陈旧的空间映射；
      // 静默轮询不带这个参数，避免高频查询三张表。
      if (!silent) url += '&refreshSpaces=1';
      return api(url).then(function (d) {
        if (!alive || serial !== sessionsState.readSerial || (silent && !canRefreshSessions())) return;
        // 宿主还没生成会话库时 daemon 返回空态（sessionDbMissing）。这不是加载
        // 失败，也不该把列表清成空白：给出可操作的说明，等客户端产生会话后刷新。
        if (d && d.sessionDbMissing) {
          if (!silent) {
            sessionsState.list = [];
            sessionsState.totalBytes = null;
            sessionsState.autoCopy = null;
            // 会话库缺失不代表用户关掉了自动同步：沿用 daemon 回传的已保存偏好，
            // 不能在这里把勾选状态强制重置为关闭。
            sessionsState.autoCopyAll = !!(d && d.autoCopyAll);
            sessionsState.ownership = null;
            sessionsState.spaces = [];
            sessionsState.selected = {};
            updateSessCount();
            listEl.innerHTML = '<div class="wbs-empty">' +
              esc(d.hint || '尚未找到会话数据 宿主客户端保存首个会话后会自动生成会话数据库') +
              (d.sessionDbPath ? '<br>' + esc(d.sessionDbPath) : '') + '</div>';
          }
          return;
        }
        // A local rule toggle may finish before this older read returns.
        if (silent && snapshot !== JSON.stringify([sessionsState.list, sessionsState.totalBytes, sessionsState.autoCopy, sessionsState.autoCopyAll, sharedPoolUiStateKey(sessionsState.sharedPool), sessionsState.ownership, sessionsState.spaces])) return;
        var nextList = (d && d.sessions) || [];
        var nextAutoCopy = (d && d.autoCopy) || null;
        var nextSpaces = (d && d.spaces) || [];
        if (silent && snapshot === JSON.stringify([nextList, d && d.totalBytes, nextAutoCopy, !!(d && d.autoCopyAll), sharedPoolUiStateKey(d && d.sharedPool), d && d.ownership, nextSpaces])) return;
        // Capture at response time so scrolling during the request is retained.
        var listScroll = listEl.scrollTop, bodyScroll = body.scrollTop;
        // 任务会话（is_playground=1）保留在列表中，由渲染层归入「任务」分组展示与操作。
        sessionsState.list = nextList;
        sessionsState.spaces = nextSpaces;
        sessionsState.totalBytes = d && d.totalBytes;
        sessionsState.autoCopy = nextAutoCopy;
        sessionsState.autoCopyAll = !!(d && d.autoCopyAll);
        sessionsState.sharedPool = (d && d.sharedPool) || { enabled: false };
        sessionsState.ownership = (d && d.ownership) || null;
        if (!silent) {
          sessionsState.selected = {};
          sessionsState.wsExpanded = {};
          // 筛选 / 账号变化后退出批量模式：先改状态再重画，避免勾选框残留。
          if (sessionsState.batchMode) {
            sessionsState.batchMode = false;
            setSessBatchBar(false);
          }
        }
        renderSessions();
        if (silent) {
          listEl.scrollTop = listScroll;
          body.scrollTop = bodyScroll;
        }
        // 图开着就跟着这份新数据重画：切号期间新建或断开的会话在图上就是新的。
        if (typeof connGraphMaybeRefresh === 'function') connGraphMaybeRefresh();
        updateSessCount();
        // 未完成提示与失败原因也在这一份快照里：静默刷新拿到状态变化后要跟着重画，
        // 否则恢复失败回到面板仍然只看到旧提示。
        if (typeof updateSharedPoolButton === 'function') updateSharedPoolButton();
      }).catch(function (e) {
        if (!silent && alive && serial === sessionsState.readSerial) {
          var failure = (e && e.payload) || {};
          var unreadable = failure.sessionDbUnreadable === true;
          // 归属歧义（个人版与企业版共用官方 UID）是「拒绝执行」，不是加载失败：
          // 后端用 409 + 专用 code 表达；后端还没升级时按同一句错误文案识别。
          // 两种入口都必须保留上次结果，不能清空列表、也不能退化成通用错误条。
          var failureCode = String(failure.code || failure.errorCode || '');
          var ownershipAmbiguous = failureCode === 'WBS_AMBIGUOUS_SESSION_ACCOUNT' ||
            (e && e.status === 409) ||
            /无法可靠区分会话归属/.test(String(failure.error || (e && e.message) || ''));
          if (ownershipAmbiguous) {
            if ((sessionsState.list || []).length) {
              renderSessions();
              updateSessCount();
              toast('无法唯一确认会话归属 已保留上次结果', true, root);
            } else {
              listEl.innerHTML = '<div class="wbs-empty">无法唯一确认会话归属 已停止同步 请在账号页确认当前登录账号后再刷新</div>';
            }
            return;
          }
          // 库暂时读不到时不要把已有列表清空：用户会以为会话被删光了。
          if (unreadable && (sessionsState.list || []).length) {
            // 请求开始时列表已被替换成「加载中」，这里必须把旧列表画回去，
            // 否则提示说“已保留”但界面只剩加载占位。
            renderSessions();
            updateSessCount();
            toast('会话数据库暂时无法读取 已保留上次结果', true, root);
            return;
          }
          listEl.innerHTML = '<div class="wbs-empty">会话加载失败 ' + esc(e.message || e) +
            '<br><button class="wbs-btn" id="wbs-sess-retry" type="button">重试</button>' +
            '</div>';
          var retryBtn = listEl.querySelector('#wbs-sess-retry');
          if (retryBtn) retryBtn.addEventListener('click', function () { loadSessions(); });
        }
      }).finally(function () {
        if (serial === sessionsState.readSerial) sessionsState.loading = false;
      });
    }

    function searchRangeFrom() {
      var range = sessionsState.range || 'all';
      if (range === 'today') { var d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
      if (range === '7d') return Date.now() - 7 * 24 * 3600 * 1000;
      if (range === '30d') return Date.now() - 30 * 24 * 3600 * 1000;
      return 0;
    }
    function setSessionSearchStatus(text) {
      var node = sessionsPane && sessionsPane.querySelector('#wbs-sess-search-status');
      if (node) node.textContent = text || '';
    }
    function clearSessionSearch() {
      if (sessionsState.searchTimer) { clearTimeout(sessionsState.searchTimer); sessionsState.searchTimer = null; }
      sessionsState.searchSerial++;
      sessionsState.searchQuery = '';
      sessionsState.searchResults = [];
      sessionsState.searching = false;
      var input = sessionsPane && sessionsPane.querySelector('#wbs-sess-search');
      if (input && input.value) input.value = '';
      var clearBtn = sessionsPane && sessionsPane.querySelector('#wbs-sess-search-clear');
      if (clearBtn) clearBtn.hidden = true;
      var box = sessionsPane && sessionsPane.querySelector('#wbs-sess-search-results');
      if (box) { box.hidden = true; box.innerHTML = ''; }
      var list = sessionsPane && sessionsPane.querySelector('#wbs-sess-list');
      if (list) list.hidden = false;
      setSessionSearchStatus('');
    }
    function scheduleSessionSearch(delay) {
      if (sessionsState.searchTimer) clearTimeout(sessionsState.searchTimer);
      sessionsState.searchTimer = setBuildTimeout(runSessionSearch, typeof delay === 'number' ? delay : 300);
    }
    function runSessionSearch() {
      if (!sessionsPane) return;
      sessionsState.searchTimer = null;
      var input = sessionsPane.querySelector('#wbs-sess-search');
      var raw = input ? String(input.value || '') : '';
      var q = raw.trim();
      var clearBtn = sessionsPane.querySelector('#wbs-sess-search-clear');
      if (clearBtn) clearBtn.hidden = !raw;
      if (!q) { clearSessionSearch(); return; }
      if (q.length > 200) { setSessionSearchStatus('搜索关键词过长'); return; }
      sessionsState.searchQuery = q;
      var serial = ++sessionsState.searchSerial;
      sessionsState.searching = true;
      setSessionSearchStatus('搜索中');
      var url = '/api/search?q=' + encodeURIComponent(q) + '&limit=50';
      if (sessionsState.uid) url += '&account=' + encodeURIComponent(sessionsState.uid);
      var from = searchRangeFrom();
      if (from) url += '&from=' + from;
      api(url).then(function (result) {
        if (!alive || serial !== sessionsState.searchSerial || !sessionsState.searchQuery) return;
        sessionsState.searching = false;
        sessionsState.searchResults = (result && result.results) || [];
        sessionsState.searchState = String(result && result.state || '');
        sessionsState.searchMode = String(result && result.mode || '');
        sessionsState.searchIndexed = Number(result && result.indexed) || 0;
        sessionsState.searchSessions = Number(result && result.sessions) || 0;
        sessionsState.searchHitTotal = Number(result && result.total) || 0;
        renderSessionSearchResults();
      }).catch(function (error) {
        if (!alive || serial !== sessionsState.searchSerial) return;
        sessionsState.searching = false;
        setSessionSearchStatus('搜索失败 ' + (error.message || error));
      });
    }
    function openSessionSearchResult(id, uid) {
      var sessionId = String(id || '').trim();
      if (!sessionId) return;
      // 共享池内所有会话都属于当前账号，索引里的旧 uid 不应再触发切号。
      if (isSharedPoolEnabledUI()) {
        openCopiedSession(sessionId);
        return;
      }
      var owner = String(uid || '').trim();
      var currentUid = String(sessionsState.currentUid || (state.current && state.current.uid) || '');
      if (!owner || owner === currentUid) {
        openCopiedSession(sessionId);
        return;
      }
      try {
        sessionStorage.setItem(SEARCH_OPEN_KEY, JSON.stringify({ id: sessionId, at: Date.now() }));
      } catch (_) {
        toast('无法自动打开其他账号的会话 请先切换到该账号', true, root);
        return;
      }
      toast('正在切换到会话所属账号', false, root);
      // 定时任务会在哪个账号重跑，由「定时任务列表」的新增提示负责，切号本身不拦截。
      api('/api/switch', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uid: owner, reload: true }),
      }).catch(function (error) {
        try { sessionStorage.removeItem(SEARCH_OPEN_KEY); } catch (_) {}
        toast('切换失败 ' + (error.message || error), true, root);
      });
    }
    function renderSessionSearchResults() {
      var box = sessionsPane && sessionsPane.querySelector('#wbs-sess-search-results');
      var list = sessionsPane && sessionsPane.querySelector('#wbs-sess-list');
      if (!box || !list) return;
      var q = sessionsState.searchQuery;
      if (!q) { box.hidden = true; box.innerHTML = ''; list.hidden = false; setSessionSearchStatus(''); return; }
      list.hidden = true;
      box.hidden = false;
      var status = '';
      if (sessionsState.searchState === 'building') {
        status = '索引构建中 结果可能不完整' + (sessionsState.searchIndexed ? ' 已索引 ' + sessionCopyCountText(sessionsState.searchIndexed) + ' 个会话' : '');
      } else if (sessionsState.searchState === 'degraded') {
        status = '索引不可用';
      } else if (sessionsState.searchMode === 'simple') {
        status = '简单匹配 仅标题或工作区 共 ' + sessionCopyCountText(sessionsState.searchHitTotal) + ' 条结果';
      } else {
        status = '共 ' + sessionCopyCountText(sessionsState.searchHitTotal) + ' 条结果';
      }
      setSessionSearchStatus(status);
      var results = sessionsState.searchResults || [];
      if (!results.length) {
        var emptyText = sessionsState.searchState === 'degraded' ? '索引不可用 暂时无法检索会话内容'
          : (sessionsState.searchState === 'building' ? '索引构建中 请稍后重试' : '没有匹配的会话');
        box.innerHTML = '<div class="wbs-sess-search-empty">' + esc(emptyText) + '</div>';
        return;
      }
      var groups = {}, order = [];
      results.forEach(function (item) {
        if (!item || !item.sessionId) return;
        var uid = String(item.uid || '');
        var cwd = String(item.cwd || '');
        var key = uid + '::' + cwd;
        if (!groups[key]) { groups[key] = { uid: uid, cwd: cwd, items: [] }; order.push(key); }
        groups[key].items.push(item);
      });
      var html = '';
      order.forEach(function (key) {
        var group = groups[key];
        html += '<div class="wbs-sess-search-group">' +
          '<div class="wbs-sess-search-group-head">' +
          '<span class="wbs-sess-search-group-name" data-wbs-i18n-skip="1" title="' + escAttr(group.cwd) + '">' + esc(sessionCopyAccountLabel(group.uid)) + (group.cwd ? ' ' + esc(shortWs(group.cwd)) : '') + '</span>' +
          '<span class="wbs-sess-group-count">' + group.items.length + '</span>' +
          '</div>';
        group.items.forEach(function (item) {
          var title = item.customTitle || item.title || '(无标题)';
          html += '<button class="wbs-sess-search-hit" type="button" data-search-id="' + escAttr(item.sessionId) + '" data-search-uid="' + escAttr(item.uid || '') + '" title="打开会话">' +
            '<span class="wbs-sess-search-hit-title" data-wbs-i18n-skip="1">' + esc(title) + '</span>' +
            '<span class="wbs-sess-search-hit-snippet" data-wbs-i18n-skip="1">' + esc(item.snippet || '') + '</span>' +
            '<span class="wbs-sess-search-hit-meta">' + esc(fmtHumanTime(item.updatedAt)) + '</span>' +
            '</button>';
        });
        html += '</div>';
      });
      box.innerHTML = html;
      box.onclick = function (event) {
        var hit = event.target && event.target.closest ? event.target.closest('.wbs-sess-search-hit') : null;
        if (!hit) return;
        event.preventDefault();
        openSessionSearchResult(hit.getAttribute('data-search-id'), hit.getAttribute('data-search-uid'));
      };
    }

    function loadAutomationSyncSetting() {
      api('/api/automations/auto-sync').then(function (result) {
        sessionsState.autoSyncAutomations = !!(result && result.enabled);
        sessionsState.officialScope = result && result.officialScope === 'once' ? 'once' : 'per-account';
        sessionsState.officialAutomations = !!(result && result.officialAutomations);
        updateAutomationSyncButton();
        refreshOfficialTaskBadge(true);
      }).catch(function () { updateAutomationSyncButton(); });
    }

    function filteredSessions() {
      var minBytes = Number(sessionsState.minBytes) || 0;
      return sessionsState.list.filter(function (session) {
        return !minBytes || (typeof session.totalBytes === 'number' && isFinite(session.totalBytes) && session.totalBytes > minBytes);
      });
    }
    // 任务组整组连接的对象：当前筛选下的全部一次性任务会话（不止展开的那些）。
    // 服务端按 id 逐条核对归属再写规则，前端只负责把范围说清楚。
    function taskGroupSessionIds() {
      return filteredSessions().filter(isTaskSessionRecordUI).map(function (s) { return String(s.id); });
    }

    // 共享池开启后，如果会话仍挂在旧账号（例如在 WorkBuddy/CodeBuddy 原生界面
    // 切过账号），当前账号会看到空列表。这里提供一次显式修复：把归属切回当前账号。
    function reclaimSharedPoolOwnership() {
      if (sessionsState.sharedPoolBusy) return;
      sessionsState.sharedPoolBusy = true;
      var listEl = sessionsPane && sessionsPane.querySelector('#wbs-sess-list');
      if (listEl) listEl.innerHTML = '<div class="wbs-empty">正在把会话归属切回当前账号</div>';
      api('/api/sessions/shared-pool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'reclaim' }),
      }).then(function (result) {
        if (!result || !result.ok) throw new Error((result && result.error) || '归属切换失败');
        var migrated = result.migrated || {};
        toast('已把 ' + (migrated.sessions || 0) + ' 个会话切回当前账号', false, root);
        return loadSessions({});
      }).catch(function (error) {
        // 409 里的结构化字段就是用户下一步该做什么：recoveryRequired 要先恢复备份。
        // 只显示一条通用失败会让用户反复点「重试」，永远走不出迁移未完成的状态。
        var payload = error && error.payload && typeof error.payload === 'object' ? error.payload : {};
        var recoveryRequired = payload.recoveryRequired === true;
        var message = (error && error.message) || String(error);
        var hint = recoveryRequired
          ? '上次迁移未完成 请到其他设置里点恢复备份完成恢复'
          : '';
        toast('切回当前账号失败 ' + message, true, root);
        if (listEl) {
          listEl.innerHTML = '<div class="wbs-empty">切回当前账号失败 ' + esc(message) +
            (hint ? '<br>' + esc(hint) : '') +
            '<br><button class="wbs-btn" id="wbs-sess-reclaim" type="button">重试</button>' +
            (recoveryRequired ? '<button class="wbs-btn" id="wbs-sess-reclaim-restore" type="button">恢复备份</button>' : '') +
            '</div>';
          var retry = listEl.querySelector('#wbs-sess-reclaim');
          if (retry) retry.addEventListener('click', reclaimSharedPoolOwnership);
          var restore = listEl.querySelector('#wbs-sess-reclaim-restore');
          if (restore) restore.addEventListener('click', function () {
            var button = sessionsPane && sessionsPane.querySelector('#wbs-sess-restore-backup');
            if (button) button.click();
            else toast('请在共享会话池设置中使用恢复备份', true, root);
          });
        }
      }).finally(function () {
        sessionsState.sharedPoolBusy = false;
        if (typeof updateSharedPoolButton === 'function') updateSharedPoolButton();
      });
    }

    // 按空间分组渲染：每个空间默认显示 INIT 条，可一次展开全部。
    function renderSessions() {
      var listEl = sessionsPane.querySelector('#wbs-sess-list');
      var countEl = sessionsPane.querySelector('#wbs-sess-count');
      if (!listEl) return;
      // 工作区 / 任务组的勾选态：全选打勾，选了一部分用横线半选，一个没选空框。
      function sessPickState(items) {
        var total = 0, selected = 0;
        (items || []).forEach(function (s) {
          total += 1;
          if (sessionsState.selected && sessionsState.selected[s.id]) selected += 1;
        });
        return { total: total, selected: selected, all: total > 0 && selected === total, mixed: selected > 0 && selected < total };
      }
      updateAutoCopyAllButton();
      if (typeof updateAutomationSyncButton === 'function') updateAutomationSyncButton();
      if (typeof updateSharedPoolButton === 'function') updateSharedPoolButton();
      // 没有会话但官方空间不为空时不能显示「当前筛选下没有会话」就结束：空格
      // 空间本身也是用户要知道的信息（可以在这里新建、重命名、删除）。
      var spaceList = sessionSpacesUI();
      // 共享池的「会话归属其他账号」提示优先于空分组：当前账号只要有一个空空间
      // 就改显示「该空间还没有会话」，会把真正可修复的归属问题盖掉。
      var ownership = sessionsState.ownership;
      var mismatch = !!(ownership && ownership.mismatch && isSharedPoolEnabledUI());
      if (!filteredSessions().length && (mismatch || !spaceList.length)) {
        if (mismatch) {
          listEl.innerHTML = '<div class="wbs-empty">当前账号没有会话 检测到 ' + esc(String(ownership.otherTotal || 0)) +
            ' 个会话归属其他账号 共享会话池可以把它们切回当前账号<br>' +
            '<button class="wbs-btn" id="wbs-sess-reclaim" type="button">切回当前账号</button></div>';
          var reclaimBtn = listEl.querySelector('#wbs-sess-reclaim');
          if (reclaimBtn) reclaimBtn.addEventListener('click', reclaimSharedPoolOwnership);
        } else {
          listEl.innerHTML = '<div class="wbs-empty">当前筛选下没有会话</div>';
        }
        if (typeof updateSessCount === 'function') updateSessCount();
        else {
          updateSessionSummary(countEl);
          if (typeof syncSessStatusRail === 'function') syncSessStatusRail();
        }
        return;
      }
      // 同一批落点：null 与 null 算相同，数组按集合比，顺序不参与判定。
      function sameSyncTargets(a, b) {
        if (a === null || b === null) return a === b;
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        var seen = Object.create(null);
        for (var i = 0; i < a.length; i++) seen[String(a[i])] = true;
        for (var j = 0; j < b.length; j++) if (!seen[String(b[j])]) return false;
        return true;
      }
      // [会话 / 工作区连接] 行内控件：已连接时画目标账号头像堆叠，未连接时画同步箭头。
      // 点击统一打开浮层勾选一个或多个账号，保存后建立连接；断开也在同一个浮层里。
      // SVG 内联保持自包含（测试 VM 按 renderSessions 源码切片执行，闭包外变量不可见）。
      // inherited：这条对象自己没写规则，但同步设置已经把它整体带到同一批账号（全量档下
      // 每个工作区都是这样）。这种组头不能再摆同步箭头，否则看着像没连上。
      function sessLinkControl(kind, key, uid, cwd, linked, inherited) {
        // 共享会话池：所有账号共用同一份会话，逐条连接没有意义（后端也会 409 拒绝），
        // 直接把按钮收起来，不留一个点了就报错的控件。
        if (isSharedPoolEnabledUI()) return '';
        // 设置还没读到时按未连接画：拿不到账号名单时画「0 个账号」会读成已断开，
        // 读到设置后 renderSyncSettings 会按指纹重绘这一行。
        if (!sessionsState.syncSettings) { linked = false; inherited = false; }
        var on = !!linked || !!inherited;
        var targetUids = on ? syncTargetUidsFor(kind, key, uid, cwd) : [];
        var targets = on ? syncTargetAccounts(targetUids) : [];
        // 「全部账号」时不再逐个头像堆叠：全量档是默认状态，每行挂 2 个头像 + 计数
        // 会把列表塞满噪声。用一枚「全」标签说明范围，点开浮层仍能逐项确认。
        var allAccounts = on && targetUids === null;
        var title;
        if (on) {
          if (allAccounts) {
            title = (inherited && !linked ? '已随同步设置同步到全部账号 点击修改' : '已同步到全部账号 点击修改');
          } else {
            var names = targets.map(function (account) { return resolveAccountLabel(account, account.uid || ''); }).filter(Boolean).join(' ');
            title = names ? '已同步到 ' + names + ' 点击修改' : '已连接但未选账号 点击修改';
          }
        } else {
          title = kind === 'workspace' ? '把这个工作区同步到账号'
            : (kind === 'task' ? '把这组任务同步到账号' : '把这个会话同步到账号');
        }
        var chips = '';
        if (allAccounts) {
          chips = '<span class="wbs-sess-link-av wbs-sess-link-all" aria-hidden="true">全</span>';
        } else if (on) {
          if (!targets.length) {
            chips = '<span class="wbs-sess-link-av wbs-sess-link-none" aria-hidden="true">0</span>';
          } else {
            targets.slice(0, 2).forEach(function (account, index) {
              chips += '<span class="wbs-sess-link-av" style="--i:' + index + '" aria-hidden="true">' + esc(syncChipLabel(account)) + '</span>';
            });
            if (targets.length > 2) chips += '<span class="wbs-sess-link-av wbs-sess-link-more" aria-hidden="true">+' + (targets.length - 2) + '</span>';
          }
        }
        return '<button class="wbs-sess-link' + (on ? ' is-on' : '') + '" type="button"' +
          ' data-link-kind="' + kind + '" data-link-key="' + escAttr(key) + '" data-link-uid="' + escAttr(uid || '') + '"' +
          ' data-link-cwd="' + escAttr(cwd || '') + '" data-link-linked="' + (linked ? '1' : '0') + '"' +
          ' data-sess-part="row-link" aria-haspopup="dialog" aria-expanded="false"' +
          ' aria-label="' + escAttr(title) + '" title="' + escAttr(title) + '">' +
          (on
            ? '<span class="wbs-sess-link-stack">' + chips + '</span>'
            : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3l4 4-4 4"/><path d="M20 7H8"/><path d="M8 21l-4-4 4-4"/><path d="M4 17h12"/></svg>') +
          '</button>';
      }
      // 省略号菜单换成直接删除：删除本来是这个菜单里唯一不可替代的动作，
      // 收在二级菜单里只是多一次点击。删除仍走原来的两级确认。
      function sessRowDelete(s) {
        return '<button class="wbs-sess-rowdel" type="button" data-id="' + escAttr(s.id) + '" data-sess-part="row-delete"' +
          ' title="删除该会话及当前连接账号的同源副本 已断联的副本保留" aria-label="删除该会话">' +
          '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>';
      }
      // 行内导出：与删除同为图标按钮，落在删除左侧；批量栏撤掉后逐条导出仍要能点。
      function sessRowExport(s) {
        return '<button class="wbs-sess-rowexport" type="button" data-id="' + escAttr(s.id) + '" data-sess-part="row-export"' +
          ' title="导出该会话 可带密码并可选择旧版格式" aria-label="导出该会话">' +
          EXPORT_ICON + '</button>';
      }
      // 组内会话大小合计：空间的体量，不随筛选跳数字（与概要行「总大小」同口径）。
      function sessGroupBytes(items) {
        var total = 0;
        (items || []).forEach(function (s) { total += Number(s.totalBytes) || 0; });
        return total;
      }
      function sessGroupSize(items) {
        return '<span class="wbs-sess-groupsize" data-sess-part="group-size" title="该工作区全部会话的大小 消息和附件合计">' +
          esc(sessionCopySizeText(sessGroupBytes(items))) + '</span>';
      }
      // 工作区整组导出/删除：操作对象是该组当前全部会话，命中符号只留图标。
      function sessGroupExport(key, kind) {
        return '<button class="wbs-sess-groupbtn" type="button" data-sess-part="group-export" data-ws="' + escAttr(key) + '" data-gkind="' + escAttr(kind) + '"' +
          ' title="把该工作区全部会话打包导出 可重新导入" aria-label="导出该工作区">' + EXPORT_ICON + '</button>';
      }
      function sessGroupDelete(key, kind, spaceId, emptySpace) {
        var canDeleteEmptySpace = kind === 'workspace' && !!spaceId && !!emptySpace;
        return '<button class="wbs-sess-groupbtn wbs-sess-groupdel" type="button" data-sess-part="group-delete" data-ws="' + escAttr(key) + '" data-gkind="' + escAttr(kind) + '"' +
          ' data-space-id="' + escAttr(spaceId || '') + '"' + (canDeleteEmptySpace ? ' data-space-delete="1"' : '') +
          ' title="' + escAttr(canDeleteEmptySpace ? '删除该分组 不会删除目录中的文件' : '删除该工作区下全部会话 已断联的账号副本保留') + '"' +
          ' aria-label="' + escAttr(canDeleteEmptySpace ? '删除该分组' : '删除该工作区') + '">' +
          '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>';
      }
      // 组头类型图标：文字徽章换成 14px 图标，名称含义走 title 与 aria-label。
      // role=img 让 aria-label 真的被读出来（裸 span 的 aria-label 常被忽略）。
      function sessGroupIcon(kind) {
        var label = kind === 'task' ? '任务' : '空间';
        var svg = kind === 'task'
          ? '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.2 1.8 3.6 9.1h3.3l-.7 5.1 5.7-7.3H8.6z"/></svg>'
          : '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.9 4.3a1.3 1.3 0 0 1 1.3-1.3h2.5l1.4 1.6h5.4a1.3 1.3 0 0 1 1.3 1.3v5.8a1.3 1.3 0 0 1-1.3 1.3H3.2a1.3 1.3 0 0 1-1.3-1.3z"/></svg>';
        return '<span class="wbs-sess-group-type" role="img" title="' + label + '" aria-label="' + label + '">' + svg + '</span>';
      }
      // 折叠三角：wsExpanded[key] === 0 表示收起，点一次在 0 与默认条数之间切换。
      // 每个有会话的组头都有这个按钮，落在最左；收起后正文给出「再显示 N 条」。
      function sessGroupToggle(key, expanded) {
        return '<button class="wbs-sess-grouptoggle" type="button" data-sess-part="group-toggle" data-ws="' + escAttr(key) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '" aria-label="' + (expanded ? '收起该组' : '展开该组') + '">' +
          '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          (expanded ? '<path d="M3.6 6 8 10.4 12.4 6"/>' : '<path d="M6 3.6 10.4 8 6 12.4"/>') +
          '</svg></button>';
      }
      // 组内最近活动：取该组最新一条会话的时间，窄档由样式隐藏。
      function sessGroupActivity(items) {
        var latest = 0;
        (items || []).forEach(function (s) {
          var ts = Number(s.last_activity_at || s.updated_at || s.created_at) || 0;
          if (ts > latest) latest = ts;
        });
        return '<span class="wbs-sess-group-activity" data-sess-part="group-activity">' + esc(latest ? fmtHumanTime(latest) : '-') + '</span>';
      }
      var tasks = [];
      var groups = {};
      var wsOrder = [];
      filteredSessions().forEach(function (s) {
        if (isTaskSessionRecordUI(s)) { tasks.push(s); return; }
        var cwd = s.cwd || '(未指定空间)';
        var owner = String(s.user_id || sessionsState.uid || '');
        var groupKey = sessionGroupKeyUI(s);
        if (!groups[groupKey]) {
          groups[groupKey] = {
            cwd: cwd,
            uid: owner,
            items: [],
            seen: wsOrder.length,
            spaceId: String(s.spaceId || '').trim(),
            spaceName: String(s.spaceName || '').trim(),
            spaceOrder: Number(s.spaceOrder) || 0,
            spacePinned: !!s.spacePinned,
            cwds: Object.create(null),
          };
          wsOrder.push(groupKey);
        }
        groups[groupKey].cwds[canonicalWorkspaceUI(cwd)] = true;
        var stamp = Number(s.last_activity_at || s.updated_at || s.created_at) || 0;
        if (stamp > (groups[groupKey].latest || 0)) groups[groupKey].latest = stamp;
        groups[groupKey].items.push(s);
      });
      // 官方空间里还没有可见会话的也列出来：组头照常显示空间名与排序，正文给出
      // 「没有会话」的说明。sessionCount 来自未按时间筛选的会话数，用来区分
      // 「空间本来就是空的」和「有会话但被当前筛选挡住了」。
      var existingSpaceIds = Object.create(null);
      Object.keys(groups).forEach(function (key) { existingSpaceIds[String(groups[key].spaceId || '')] = true; });
      spaceList.forEach(function (space) {
        var owner = String(space.uid || sessionsState.uid || '');
        var groupKey = owner + '::space:' + String(space.id);
        // 空间 id 在全库唯一：已经有同 id 的组就跳过，避免历史空间缺 user_id 时
        // 与有会话的组用不同的键拼出两个同名空组。
        if (existingSpaceIds[String(space.id)]) return;
        groups[groupKey] = {
          cwd: String(space.path || ''),
          uid: owner,
          items: [],
          seen: wsOrder.length,
          spaceId: String(space.id),
          spaceName: String(space.name || '').trim(),
          spaceOrder: Number(space.order) || 0,
          spacePinned: !!space.pinned,
          cwds: Object.create(null),
          spaceSessionCount: Number(space.sessionCount) || 0,
        };
        existingSpaceIds[String(space.id)] = true;
        wsOrder.push(groupKey);
      });
      // 排序：置顶空间仍然在最前（这是用户显式设的），其余按组内最近活动时间
      // 从新到旧排列，刚用过的空间排在最上面；活动时间相同才按后端 spaces 顺序，
      // 没有会话的空组排在最后。旧数据没有官方空间归属，按同一把时间尺子排。
      var spaceRank = Object.create(null);
      spaceList.forEach(function (space, index) { spaceRank[String(space.id)] = index; });
      // 「任务」桶是没有工作区的会话，它也是一组：按自己的最近活动时间参与排序，
      // 不能固定钉在列表顶部，否则刚用过的空间会被它挤到下面。
      var TASK_KEY = '__TASKS__';
      var taskLatest = 0;
      tasks.forEach(function (s) {
        var at = Number(s.last_activity_at || s.updated_at || s.created_at) || 0;
        if (at > taskLatest) taskLatest = at;
      });
      // 任务组用同形状的假组参与比较，排序规则只写一处。
      function groupOrderMeta(key) {
        if (key === TASK_KEY) return { spacePinned: false, latest: taskLatest, spaceId: null, spaceOrder: 0, seen: -1 };
        return groups[key];
      }
      function sortSessGroups(a, b) {
        var ga = groupOrderMeta(a);
        var gb = groupOrderMeta(b);
        var pa = ga.spacePinned ? 0 : ((ga.latest || 0) > 0 ? 1 : 2);
        var pb = gb.spacePinned ? 0 : ((gb.latest || 0) > 0 ? 1 : 2);
        if (pa !== pb) return pa - pb;
        if ((gb.latest || 0) !== (ga.latest || 0)) return (gb.latest || 0) - (ga.latest || 0);
        if (pa < 2) {
          var ra = spaceRank[ga.spaceId];
          var rb = spaceRank[gb.spaceId];
          if (ra === undefined) ra = 100000 + ga.spaceOrder;
          if (rb === undefined) rb = 100000 + gb.spaceOrder;
          if (ra !== rb) return ra - rb;
        }
        return ga.seen - gb.seen;
      }
      wsOrder.sort(sortSessGroups);
      // 任务组没有空间归属，位置也由最近活动决定：并进同一份顺序再排一次。
      var renderOrder = wsOrder.slice();
      if (tasks.length) {
        renderOrder.push(TASK_KEY);
        renderOrder.sort(sortSessGroups);
      }
      var html = '';
      var batch = sessionsState.batchMode;
      // 任务桶的组头与行一起渲染：它和其它组共用一条排序，位置不再固定在最上面。
      function sessTasksGroupHtml() {
        var out = '';
        var taskKey = TASK_KEY;
        var taskExpanded = sessionsState.wsExpanded[taskKey];
        // 折叠到 0 条是有效状态，不能用 || 回落到默认条数
        var taskShown = taskExpanded === undefined || taskExpanded === null ? SESS_WS_INIT : taskExpanded;
        var taskVis = tasks.slice(0, taskShown);
        var taskMore = tasks.length - taskVis.length;
        var taskPick = sessPickState(tasks);
        var taskAllChecked = taskPick.all;
        var taskMixed = taskPick.mixed;
        // 任务组是「一堆没有空间的一次性会话」，组头连接按整组会话落地（逐条写规则，
        // 一次请求提交），和空间组的单目录规则不是一回事。
        var taskMarked = tasks.some(function (s) { return !!s.autoCopySession || !!s.autoCopyWorkspace; });
        // 空组和「被折叠的小组」都不是展开状态：aria-expanded 必须与真的能看见行一致。
        var taskExpandedNow = taskVis.length > 0 && taskShown !== 0;
        out += '<div class="wbs-sess-group wbs-sess-tasks">' +
          '<div class="wbs-sess-group-head">' +
          sessGroupToggle(taskKey, taskExpandedNow) +
          '<span class="wbs-sess-group-name">' + sessGroupIcon('task') + '<span data-wbs-i18n-skip="1" title="未选择项目的一次性任务或临时会话">' + esc(sessTr('任务')) + '</span></span>' +
          (batch ? '' : sessLinkControl('task', taskKey, '', '', taskMarked) + sessGroupExport(taskKey, 'task') + sessGroupDelete(taskKey, 'task')) + sessGroupSize(tasks) +
          sessGroupActivity(tasks) +
          (batch ? '<input type="checkbox" class="wbs-ws-check" data-ws="__TASKS__" data-sess-part="ws-check"' + (taskAllChecked ? ' checked' : '') + (taskMixed ? ' data-indeterminate="1" aria-checked="mixed"' : '') + ' title="' + escAttr(sessTr('全选该任务组')) + '" aria-label="' + escAttr(sessTr('全选该任务组')) + '">' : '') +
          '</div>';
        taskVis.forEach(function (s) {
          var title = s.custom_title || s.title || '(无标题)';
          var sel = sessionsState.selected[s.id] ? ' checked' : '';
          var inherited = !!s.autoCopyWorkspace;
          var marked = !!s.autoCopySession || inherited;
          out += '<div class="wbs-sess-row"' + (batch ? '' : ' tabindex="0" role="button"') + ' data-id="' + escAttr(s.id) + '">' +
            '<span class="wbs-sess-main"><span class="wbs-sess-title" data-wbs-i18n-skip="1">' + esc(title) + '</span>' +
            '<span class="wbs-sess-meta">' + esc(fmtHumanTime(s.last_activity_at || s.updated_at || s.created_at)) + '</span></span>' +
            (batch ? '' : sessLinkControl('session', s.id, s.user_id, s.cwd, marked) + sessRowExport(s) + sessRowDelete(s)) +
            '<span class="wbs-sess-size" title="会话大小 消息和附件">' + sessionCopySizeText(s.totalBytes) + '</span>' +
            (batch ? '<input type="checkbox" class="wbs-sess-check" data-id="' + escAttr(s.id) + '" data-sess-part="row-check"' + sel + '>' : '') +
            '</div>';
        });
        if (taskMore > 0) out += '<button class="wbs-sess-more" type="button" data-action="expand" data-ws="__TASKS__">再显示 ' + taskMore + ' 条</button>';
        out += '</div>';
        return out;
      }
      renderOrder.forEach(function (groupKey) {
        if (groupKey === TASK_KEY) {
          html += sessTasksGroupHtml();
          return;
        }
        var group = groups[groupKey];
        var arr = group.items;
        var expandedTo = sessionsState.wsExpanded[groupKey];
        // 折叠到 0 条是有效状态，不能用 || 回落到默认条数
        var shown = expandedTo === undefined || expandedTo === null ? SESS_WS_INIT : expandedTo;
        var vis = arr.slice(0, shown);
        var more = arr.length - vis.length;
        var wsPick = sessPickState(arr);
        var checkedAll = wsPick.all;
        var wsMixed = wsPick.mixed;
        var workspaceMarked = arr.some(function (s) { return !!s.autoCopyWorkspace; });
        // 空间级连接按目录存规则：一个空间关联多个目录时不提供整组连接，
        // 避免一次点击只改到其中一部分目录。
        var groupCwds = Object.keys(group.cwds || {});
        var singleCwd = groupCwds.length === 1 ? groupCwds[0] : '';
        var workspaceLink = '';
        if (singleCwd && singleCwd !== '(未指定空间)') {
          // 「同步会话」全量档下每个工作区本来就会同步：整组会话都落在同一批账号时
          // 组头按已连接画，只有真的还没连上的组才留同步箭头。设置没读到时按未连接画，
          // 不凭「没有规则」推断已同步。
          var workspaceTargets = sessionsState.syncSettings
            ? syncTargetUidsFor('workspace', singleCwd, group.uid, group.cwd)
            : [];
          var workspaceInherited = !!sessionsState.syncSettings && arr.length > 0 && arr.every(function (s) {
            return (!!s.autoCopySession || !!s.autoCopyWorkspace) &&
              sameSyncTargets(syncTargetUidsFor('session', s.id, s.user_id, s.cwd), workspaceTargets);
          });
          workspaceLink = sessLinkControl('workspace', singleCwd, group.uid, group.cwd, workspaceMarked, workspaceInherited);
        }
        // 标题用官方空间名（两边一致）；悬停补充实际目录，方便定位。
        var groupLabel = group.spaceName || shortWs(group.cwd) || '未命名空间';
        var groupTitle = group.spaceName
          ? (group.cwd && group.cwd !== '(未指定空间)' ? group.spaceName + ' ' + group.cwd : group.spaceName)
          : group.cwd;
        var groupExpandedNow = vis.length > 0 && shown !== 0;
        // 折叠三角常驻在组头最左：每个有会话的空间都能点开合，不再只有超过默认条数的组才有。
        // 空分组没有可折叠的行，按钮会变成点不动的假控件，所以只在有行时出现。
        var groupToggleHtml = arr.length ? sessGroupToggle(groupKey, groupExpandedNow) : '';
        html += '<div class="wbs-sess-group">' +
          '<div class="wbs-sess-group-head">' +
          groupToggleHtml +
          '<span class="wbs-sess-group-name">' + sessGroupIcon('space') + '<span data-wbs-i18n-skip="1" title="' + escAttr(groupTitle) + '">' + esc(groupLabel) + '</span></span>' +
          (batch ? '' : workspaceLink + sessGroupExport(groupKey, 'workspace') + sessGroupDelete(groupKey, 'workspace', group.spaceId, arr.length === 0 && Number(group.spaceSessionCount || 0) === 0)) +
          sessGroupSize(arr) +
          sessGroupActivity(arr) +
          (batch && arr.length ? '<input type="checkbox" class="wbs-ws-check" data-ws="' + escAttr(groupKey) + '" data-sess-part="ws-check"' + (checkedAll ? ' checked' : '') + (wsMixed ? ' data-indeterminate="1" aria-checked="mixed"' : '') + ' title="' + escAttr(sessTr('全选该工作区')) + '" aria-label="' + escAttr(sessTr('全选该工作区')) + '">' : '') +
          '</div>';
        vis.forEach(function (s) {
          var title = s.custom_title || s.title || '(无标题)';
          var sel = sessionsState.selected[s.id] ? ' checked' : '';
          var inherited = !!s.autoCopyWorkspace;
          // 显式关闭（userDisabled）已被服务端算进 autoCopySession=false；此时工作区规则
          // 仍为 true，不能再 OR 回来把已断开的会话画成「已连接」。行状态以 autoCopySession 为准。
          var marked = !!s.autoCopySession;
          html += '<div class="wbs-sess-row"' + (batch ? '' : ' tabindex="0" role="button"') + ' data-id="' + escAttr(s.id) + '">' +
            '<span class="wbs-sess-main"><span class="wbs-sess-title" data-wbs-i18n-skip="1">' + esc(title) + '</span>' +
            '<span class="wbs-sess-meta">' + esc(fmtHumanTime(s.last_activity_at || s.updated_at || s.created_at)) + '</span></span>' +
            (batch ? '' : sessLinkControl('session', s.id, s.user_id, s.cwd, marked) + sessRowExport(s) + sessRowDelete(s)) +
            '<span class="wbs-sess-size" title="会话大小 消息和附件">' + sessionCopySizeText(s.totalBytes) + '</span>' +
            (batch ? '<input type="checkbox" class="wbs-sess-check" data-id="' + escAttr(s.id) + '" data-sess-part="row-check"' + sel + '>' : '') +
            '</div>';
        });
        if (!arr.length) {
          // 空空间也保留一行说明：有会话但被时间/大小筛选挡住时不要误导成空空间。
          var emptyHint = group.spaceSessionCount > 0 ? '当前筛选下没有会话' : '该空间还没有会话';
          html += '<div class="wbs-sess-row wbs-sess-row-empty"><span class="wbs-sess-main"><span class="wbs-sess-meta">' + esc(emptyHint) + '</span></span></div>';
        }
        if (more > 0) html += '<button class="wbs-sess-more" type="button" data-action="expand" data-ws="' + escAttr(groupKey) + '">再显示 ' + more + ' 条</button>';
        html += '</div>';
      });
      // 重绘保持位置：写 innerHTML 之前先记住滚动位置与当前焦点的行，
      // 重绘后按「data-sess-part + data-id」还原焦点，找不到就落在列表容器上。
      var keepScrollTop = Number(listEl.scrollTop) || 0;
      var keepFocusId = '';
      var keepFocusPart = '';
      var keepFocusGroup = '';
      var activeEl = listEl.ownerDocument && listEl.ownerDocument.activeElement;
      if (activeEl && listEl.contains && listEl.contains(activeEl) && activeEl.getAttribute) {
        keepFocusId = String(activeEl.getAttribute('data-id') || '');
        keepFocusPart = String(activeEl.getAttribute('data-sess-part') || '');
        // 折叠三角没有 data-id：按组键还原，键盘连续开合不会丢焦点。
        if (!keepFocusId && keepFocusPart === 'group-toggle') {
          keepFocusGroup = String(activeEl.getAttribute('data-ws') || '');
        }
      }
      listEl.innerHTML = html;
      // indeterminate 是 DOM 属性不是 HTML 属性：半选的工作区框要在写入后补上横线态。
      var wsBoxes = listEl.querySelectorAll ? listEl.querySelectorAll('.wbs-ws-check') : [];
      for (var wbi = 0; wbi < wsBoxes.length; wbi++) {
        var wsBox = wsBoxes[wbi];
        if (wsBox && wsBox.getAttribute && wsBox.getAttribute('data-indeterminate') === '1') wsBox.indeterminate = true;
      }
      listEl.scrollTop = keepScrollTop;
      if (keepFocusId || keepFocusGroup) {
        var focusTarget = null;
        var focusRows = listEl.querySelectorAll ? listEl.querySelectorAll('[data-id],[data-sess-part="group-toggle"]') : [];
        for (var fi = 0; fi < focusRows.length; fi++) {
          var candidate = focusRows[fi];
          var candidatePart = String(candidate.getAttribute('data-sess-part') || '');
          if (keepFocusId) {
            if (String(candidate.getAttribute('data-id') || '') !== keepFocusId) continue;
            // 行内控件（同步/复选/菜单）与整行同 id，必须靠 part 区分：只按 data-id
            // 还原会把焦点落到整行上，再按 Enter 就误开会话了。
            if (candidatePart !== keepFocusPart) continue;
            focusTarget = candidate; break;
          }
          if (candidatePart === 'group-toggle' &&
              String(candidate.getAttribute('data-ws') || '') === keepFocusGroup) { focusTarget = candidate; break; }
        }
        if (!focusTarget) focusTarget = listEl;
        if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
      }
      if (typeof syncSessNarrowUI === 'function') syncSessNarrowUI(listEl);
      updateSessionSummary(countEl);
      if (typeof syncSessStatusRail === 'function') syncSessStatusRail();
      bindSessEvents(listEl);
      // 折叠按钮在 renderSessions 之后定义：沙箱只切这一段时按存在性调用。
      if (typeof updateFoldAllButton === 'function') updateFoldAllButton();
    }
    // 概要行右缘跟下方列表内容右缘对齐：列表出纵向滚动条时按滚动条宽度内收，
    // 避免「批量选择 / 导出 / 删除」比下面的分组卡片多探出一截。
    function syncSessStatusRail() {
      if (!sessionsPane) return;
      var listEl = sessionsPane.querySelector('#wbs-sess-list');
      var statusRow = sessionsPane.querySelector('#wbs-sess-status');
      if (!listEl || !statusRow || !statusRow.style || !listEl.offsetWidth) return;
      var gutter = Math.max(0, (Number(listEl.offsetWidth) || 0) - (Number(listEl.clientWidth) || 0));
      statusRow.style.paddingRight = gutter ? gutter + 'px' : '';
    }
    function sessSelectedLabel(count) {
      if (typeof sessTr === 'function') return sessTr('已选 {n} 个会话').replace('{n}', String(count));
      return '已选 ' + count;
    }
    function updateSessionSummary(countEl) {
      if (!countEl) return;
      // 只报两个数：会话条数与总大小；连接状态在行内胶囊和会话连接图上看，
      // 这里再统计一遍只会和行上的状态打架。共享池开启时补两个状态标签。
      var selectedNow = sessionsState.batchMode
        ? filteredSessions().filter(function (s) { return sessionsState.selected && sessionsState.selected[s.id]; }).length
        : 0;
      countEl.innerHTML = '<span class="wbs-sess-summary-tag">共 <strong>' + sessionCopyCountText(filteredSessions().length) + '</strong> 个会话</span>' +
        '<span class="wbs-sess-summary-tag wbs-sess-summary-size" title="所选账号全部会话的大小 不受时间和大小筛选影响">总大小 <strong>' + sessionCopySizeText(sessionsState.totalBytes) + '</strong></span>' +
        (isSharedPoolEnabledUI()
          ? '<span class="wbs-sess-summary-tag wbs-sess-summary-pool">共享池已开启</span>' +
            '<span class="wbs-sess-summary-tag wbs-sess-summary-pool">只保留单份存储</span>'
          : '') +
        (sessionsState.batchMode
          ? '<span class="wbs-sess-summary-selected" id="wbs-sess-batch-count" role="status">' + esc(sessSelectedLabel(selectedNow)) + '</span>'
          : '');
    }
    function isSharedPoolEnabledUI() {
      return !!(sessionsState.sharedPool && sessionsState.sharedPool.enabled);
    }
    // 静默刷新只在快照变化时重绘：恢复状态和备份时间也必须纳入，否则
    // recoveryRequired 变化后按钮/恢复入口要等到下一次非静默加载才更新。
    function sharedPoolUiStateKey(pool) {
      pool = pool || {};
      var backup = pool.backup || {};
      var interrupted = pool.restoreInterrupted || {};
      return [!!pool.enabled, !!pool.recoveryRequired, backup.exists === true, backup.createdAt || '',
        String(interrupted.message || '')];
    }
    function updateAutoCopyAllButton() {
      // 兼容保留：原来的「自动同步所有会话」按钮已并入同步方式三档，
      // #wbs-sess-auto-all 在 DOM 里已不存在，这里查不到就直接返回，调用点保留不动。
      if (!sessionsPane) return;
      var button = sessionsPane.querySelector('#wbs-sess-auto-all');
      if (!button) return;
      var poolEnabled = isSharedPoolEnabledUI();
      var enabled = !!sessionsState.autoCopyAll;
      button.hidden = !!poolEnabled;
      button.disabled = poolEnabled || !!sessionsState.batchMode || !!sessionsState.autoCopyAllBusy;
      button.classList.toggle('active', enabled);
      button.setAttribute('aria-checked', enabled ? 'true' : 'false');
    }
    function updateSharedPoolButton() {
      if (!sessionsPane) return;
      // 第三档 seg 接管「共享会话池」入口后这个按钮可能不存在：全部按空值降级，
      // 但恢复备份 / 切回当前账号的可见性仍要跟着共享池状态更新，不能提前 return。
      var button = sessionsPane.querySelector('#wbs-sess-shared-pool');
      if (button && sessionsState.sharedPool && sessionsState.sharedPool.supported === false) {
        button.hidden = true;
        button = null;
      }
      var enabled = isSharedPoolEnabledUI();
      var recoveryRequired = !!(sessionsState.sharedPool && sessionsState.sharedPool.recoveryRequired);
      if (button) {
        button.hidden = false;
        // 上次去重中断时禁止再次开启，必须先恢复备份解除异常状态。
        button.disabled = recoveryRequired || !!sessionsState.batchMode || !!sessionsState.sharedPoolBusy || !!sessionsState.restoreBackupBusy;
        button.classList.toggle('active', enabled);
        button.setAttribute('aria-checked', enabled ? 'true' : 'false');
        button.setAttribute('title', recoveryRequired
          ? '上次去重未完成 可在提示行立即补回会话'
          : (enabled
            ? '共享池已开启 自动同步已停用 点击关闭不会改动会话数据'
            : '所有账号共用同一套会话和工作区 切换账号时只转移归属 不复制文件'));
      }
      updateRestoreBackupButton();
      updateSharedPoolNotice();
      var reclaimBtn = sessionsPane.querySelector('#wbs-sess-reclaim-owner');
      if (reclaimBtn) {
        reclaimBtn.hidden = !enabled;
        reclaimBtn.disabled = !!sessionsState.batchMode || !!sessionsState.sharedPoolBusy || !!sessionsState.restoreBackupBusy;
      }
    }
    /* ---------- 同步设置：同步方式三档 + 目标账号 ---------- */
    function sessTr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
    function syncSettingsMode() {
      // 共享池是实时状态（写接口的响应就有），同步设置缓存是懒读的：刚开池时缓存里
      // 的 mode 还停在上一档，三档就会高亮「同步会话」，目标账号也留在行上。池开着
      // 时档位由池决定，先按实时状态回答，缓存只用来区分池外的 session / off。
      if (isSharedPoolEnabledUI()) return 'pool';
      var settings = sessionsState.syncSettings;
      var mode = settings && settings.mode;
      return mode === 'pool' || mode === 'session' ? mode : 'off';
    }
    function syncSettingsPoolSupported() {
      var settings = sessionsState.syncSettings;
      var pool = (settings && settings.sharedPool) || sessionsState.sharedPool || {};
      return pool.supported !== false;
    }
    // 首次进入的三选一：只在「服务端明确说没选过」且当前不在共享池时出现。
    // 读不到设置（syncSettings 为空）一律不显示，避免把读取失败误判成首次进入。
    function syncOnboardingNeeded() {
      var settings = sessionsState.syncSettings;
      if (!settings) return false;
      if (settings.modeChosen !== false) return false;
      // 开池后服务端档位是 pool，且开池成功时缓存未必已刷新：直接看共享池实时状态。
      if (isSharedPoolEnabledUI()) return false;
      return syncSettingsMode() !== 'pool';
    }
    function syncOnboardingBusy() {
      return !!(sessionsState.syncModeBusy || sessionsState.sharedPoolBusy || sessionsState.syncSettingsBusy);
    }
    function updateSyncOnboarding() {
      if (!sessionsPane) return;
      var card = sessionsPane.querySelector('#wbs-sess-onboarding');
      if (!card) return;
      var show = syncOnboardingNeeded();
      card.hidden = !show;
      // 列表与状态行让位给卡片：搜索行、筛选行、搜索结果面板保持可用，
      // 用户可以先看看有哪些会话再决定。搜索清空时会把 list.hidden 置回 false，
      // 所以真正压住列表的是 pane 上的 is-sync-onboarding 样式。
      if (sessionsPane.classList) sessionsPane.classList.toggle('is-sync-onboarding', show);
      var listEl = sessionsPane.querySelector('#wbs-sess-list');
      var resultsEl = sessionsPane.querySelector('#wbs-sess-search-results');
      if (listEl) listEl.hidden = show || !!(resultsEl && !resultsEl.hidden);
      var busy = syncOnboardingBusy();
      if (busy) card.setAttribute('aria-busy', 'true');
      else card.removeAttribute('aria-busy');
      var opts = card.querySelectorAll('[data-sync-choice]');
      for (var i = 0; i < opts.length; i++) opts[i].disabled = busy;
      if (show) {
        var statusRow = sessionsPane.querySelector('.wbs-sess-status');
        if (statusRow) statusRow.hidden = true;
      } else if (typeof updateSessCount === 'function') {
        // 卡片收起时不能把状态行留在 hidden 上：显隐交回 updateSessCount 按统计内容重算。
        updateSessCount();
      }
    }
    // 三选一落档：卡片本身就是确认，三条路径都不再弹确认框。
    // pool 走共享池开关（自带进度）；session/off 直接走发请求的那条路径。
    // 不能经过 setSyncMode：它在「目标档 == 当前档」时直接 return，而默认档正好是 off，
    // 点「暂不开启」会既不 POST 也不置 modeChosen，卡片永远停在原地。
    function chooseSyncOnboarding(choice) {
      if (!sessionsPane || syncOnboardingBusy()) return;
      if (choice !== 'pool' && choice !== 'session' && choice !== 'off') return;
      if (choice === 'pool' && !syncSettingsPoolSupported()) { toast('当前客户端不支持共享会话池', true, root); return; }
      updateSyncOnboarding();
      if (choice === 'pool') {
        // 上次操作没做完时开启必然失败：直接把恢复确认递过去。
        if (openSharedPoolRecoveryIfBlocked()) return null;
        return toggleSharedPool(true).then(function (opened) {
          // 开池成功先把设置重读一遍：缓存里的 modeChosen 还是 false，留着会让卡片
          // 在其他入口重画时又冒出来。
          if (opened === true) return loadSyncSettings(true).then(function () { updateSyncOnboarding(); });
          updateSyncOnboarding();
          return null;
        });
      }
      // 池开着时后端会拒 off/session（档位恒为 pool），必须先关池再改档；
      // 没开池就直接 POST。成功/失败后的列表、设置与 toast 都由 postSyncMode 统一负责：
      // 成功后 syncSettings.modeChosen 为 true，updateSyncOnboarding 会把卡片收起；
      // 失败保留卡片，syncModeBusy 复位后按钮由 renderSyncSettings 恢复可点并 toast 错误。
      var pending = isSharedPoolEnabledUI() ? switchSyncModeAfterPool(choice) : postSyncMode(choice);
      return pending.then(function (done) {
        updateSyncOnboarding();
        return done;
      });
    }
    function wireSyncOnboarding() {
      var card = sessionsPane && sessionsPane.querySelector('#wbs-sess-onboarding');
      if (!card) return;
      card.addEventListener('click', function (event) {
        var target = event && event.target;
        var button = target && target.closest ? target.closest('[data-sync-choice]') : null;
        if (!button || !card.contains(button)) return;
        chooseSyncOnboarding(String(button.getAttribute('data-sync-choice') || ''));
      });
    }
    function setSyncSettingsErrorVisible(visible) {
      var row = sessionsPane && sessionsPane.querySelector('#wbs-sess-sync-error');
      if (!row) return;
      row.hidden = !visible;
    }
    function flushSyncSettingsPending() {
      var pending = sessionsState.syncSettingsPending;
      if (!pending) return;
      sessionsState.syncSettingsPending = null;
      loadSyncSettings(true).then(function (data) {
        pending.resolve(data || sessionsState.syncSettings || null);
      }, function () {
        pending.resolve(sessionsState.syncSettings || null);
      });
    }
    function loadSyncSettings(force) {
      if (!sessionsPane) return Promise.resolve(null);
      var now = Date.now();
      // 30 秒内已读过就直接重画，弹窗反复打开不重复打接口。
      if (!force && sessionsState.syncSettings && now - (sessionsState.syncSettingsAt || 0) < 30000) {
        renderSyncSettings();
        return Promise.resolve(sessionsState.syncSettings);
      }
      if (sessionsState.syncSettingsBusy) {
        if (!force) return Promise.resolve(sessionsState.syncSettings);
        // 强制刷新撞上在飞请求：记下挂起项，等在飞请求 settle 后补发一次，而不是直接返回旧缓存。
        if (!sessionsState.syncSettingsPending) {
          var pending = { resolve: null, promise: null };
          pending.promise = new Promise(function (resolve) { pending.resolve = resolve; });
          sessionsState.syncSettingsPending = pending;
        }
        return sessionsState.syncSettingsPending.promise;
      }
      sessionsState.syncSettingsBusy = true;
      // 请求序号：弹窗打开时的 GET 可能在改档 POST 之后才回来，没有序号就会用
      // 「改档前」的快照覆盖「改档后」的快照，三档停在旧档最多 30 秒。
      var serial = sessionsState.syncSettingsSerial = (sessionsState.syncSettingsSerial || 0) + 1;
      setSyncSettingsErrorVisible(false);
      // 读取期间三档禁用：连点不会落到一个还没确认的档位上。
      renderSyncSettings();
      return api('/api/sessions/sync-settings').then(function (data) {
        if (serial !== sessionsState.syncSettingsSerial) {
          sessionsState.syncSettingsBusy = false;
          renderSyncSettings();
          flushSyncSettingsPending();
          return sessionsState.syncSettings;
        }
        sessionsState.syncSettingsBusy = false;
        if (!data || data.ok === false) throw new Error('同步设置读取失败');
        sessionsState.syncSettings = data;
        sessionsState.syncSettingsAt = Date.now();
        renderSyncSettings();
        if (typeof connGraphMaybeRefresh === 'function') connGraphMaybeRefresh();
        flushSyncSettingsPending();
        return data;
      }).catch(function () {
        if (serial !== sessionsState.syncSettingsSerial) {
          sessionsState.syncSettingsBusy = false;
          renderSyncSettings();
          flushSyncSettingsPending();
          return sessionsState.syncSettings || null;
        }
        sessionsState.syncSettingsBusy = false;
        // 读失败不能静默：弹窗里留一行错误与重试入口，旧状态继续显示。
        // 先重画（会把三档按现有数据恢复可点），再亮错误行，否则重画会把错误行又藏起来。
        renderSyncSettings();
        setSyncSettingsErrorVisible(true);
        flushSyncSettingsPending();
        return null;
      });
    }
    /* ---------- 同步设置：同步方式下拉 + 目标账号 + 行内连接浮层 ---------- */
    // 连接胶囊与浮层都只读这一份设置：会话名单 > 工作区名单 > default。
    function syncSettingsAccounts() {
      var settings = sessionsState.syncSettings;
      return settings && Array.isArray(settings.accounts) ? settings.accounts : [];
    }
    function syncTargetAccounts(uids) {
      var accounts = syncSettingsAccounts();
      if (!uids) return accounts.slice();
      var byUid = {};
      uids.forEach(function (uid) { byUid[String(uid)] = true; });
      return accounts.filter(function (account) { return byUid[String(account.uid)]; });
    }
    var hasOwn = Object.prototype.hasOwnProperty;
    // 返回 null 表示不限账号（全部账号），数组表示显式名单。
    // 会话/工作区的 targets 里显式写 null 是「这一层就是全部账号」，必须停在这里，
    // 不能再落到工作区或 default 的名单上。
    function syncTargetUidsFor(kind, key, uid, cwd) {
      var settings = sessionsState.syncSettings || {};
      var targets = settings.targets || {};
      var uids = null;
      var decided = false;
      if (kind === 'session') {
        var owner = String(uid || '');
        var map = settings.sessionLineages && settings.sessionLineages[owner];
        var lineageId = map && map[String(key)];
        if (lineageId && settings.sessionTargets && hasOwn.call(settings.sessionTargets, lineageId)) {
          var explicit = settings.sessionTargets[lineageId];
          if (explicit === null) decided = true;
          else if (Array.isArray(explicit)) { uids = explicit.map(String); decided = true; }
        }
      }
      if (!decided) {
        var wsKey = canonicalWorkspaceUI(cwd || key);
        var wsMap = targets.workspaces || {};
        if (hasOwn.call(wsMap, wsKey)) {
          var wsList = wsMap[wsKey];
          if (wsList === null) decided = true;
          else if (Array.isArray(wsList)) { uids = wsList.map(String); decided = true; }
        }
      }
      if (!decided && Array.isArray(targets.default)) uids = targets.default.map(String);
      return uids;
    }
    function syncDefaultTargetUids() {
      var targets = (sessionsState.syncSettings && sessionsState.syncSettings.targets) || {};
      return Array.isArray(targets.default) ? targets.default.map(String) : null;
    }
    function syncSettingsFingerprint() {
      var settings = sessionsState.syncSettings;
      if (!settings) return '';
      try {
        return JSON.stringify([settings.mode, settings.allSessions === true, settings.targets || null,
          settings.sessionTargets || null, settings.sessionLineages || null, settings.disabledSessionIds || []]);
      } catch (_) {
        return String(settings.syncSettingsAt || 0);
      }
    }
    // 行 / 组头共用：有连接就画堆叠头像，没连接就画同步箭头。
    function syncChipLabel(account) {
      var label = resolveAccountLabel(account, account && (account.nickname || account.uid));
      return label ? label.slice(0, 1).toUpperCase() : '?';
    }
    function sessPopEl() {
      return typeof document !== 'undefined' && document.getElementById ? document.getElementById('wbs-sess-pop') : null;
    }
    function mountSessPop(pop) {
      if (!pop || !document.body || typeof document.body.appendChild !== 'function') return;
      // 与根节点同为最高层时按 DOM 顺序绘制：浮层必须是 body 的最后一个元素，
      // 否则会被挂在 2147483647 的根节点整个盖住（面板背景把浮层吃掉）。
      if (pop.parentNode === document.body && !pop.nextElementSibling) return;
      // 面板的 backdrop-filter 会成为固定定位包含块，浮层必须挂到 body 才能
      // 超出面板与列表的裁剪；外观属性跟着带过去，深浅色才不会丢。
      pop.setAttribute('data-wbs-panel-overlay', '');
      document.body.appendChild(pop);
    }
    function unmountSessPop(pop) {
      if (!pop) return;
      pop.removeAttribute('data-wbs-panel-overlay');
      pop.removeAttribute('data-wbs-appearance');
      pop.removeAttribute('data-wbs-profile');
      // 摘回面板原位：面板重建时跟着一起走，浮层不会以任何形式留在 body 里。
      if (sessionsPane && pop.parentNode !== sessionsPane && typeof sessionsPane.appendChild === 'function') {
        sessionsPane.appendChild(pop);
      }
    }
    function positionSessPop(button, pop) {
      if (!button || !pop) return;
      pop.hidden = false;
      pop.style.visibility = 'hidden';
      pop.style.left = '0px';
      pop.style.top = '0px';
      var box = pop.getBoundingClientRect();
      var rect = button.getBoundingClientRect();
      var width = box.width || pop.offsetWidth || 240;
      var height = box.height || pop.offsetHeight || 0;
      var vw = window.innerWidth || document.documentElement.clientWidth || 1024;
      var vh = window.innerHeight || document.documentElement.clientHeight || 768;
      var left = Math.max(8, Math.min(rect.right - width, vw - width - 8));
      var top = rect.bottom + 6;
      if (top + height > vh - 8 && rect.top - height - 6 > 8) top = rect.top - height - 6;
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(top) + 'px';
      pop.style.visibility = '';
    }
    // 浮层里的账号名与账号卡片同一口径：备注 > 手机号 > 昵称，官方已经脱敏的昵称
    // 不顶到名称上。脱敏只认账号页那个眼睛，没点就显示明文全称。
    function sessPopAccountLabel(account) {
      return resolveAccountLabel(account, account && (account.nickname || account.uid));
    }
    function sessPopAccountsHtml(selected) {
      var accounts = syncSettingsAccounts();
      if (!accounts.length) return '<div class="wbs-sess-pop-empty">' + esc(sessTr('没有可选的账号')) + '</div>';
      return accounts.map(function (account) {
        var uid = String(account.uid || '');
        var checked = selected === null || selected.indexOf(uid) !== -1;
        return '<label class="wbs-sess-pop-row">' +
          '<input type="checkbox" data-pop-uid="' + escAttr(uid) + '"' + (checked ? ' checked' : '') + '>' +
          '<span class="wbs-sess-pop-name" data-wbs-i18n-skip="1">' + esc(sessPopAccountLabel(account)) + '</span>' +
          (account.current ? '<span class="wbs-sess-summary-tag">' + esc(sessTr('当前')) + '</span>' : '') +
          '</label>';
      }).join('');
    }
    function sessPopCheckedUids() {
      var pop = sessPopEl();
      if (!pop) return [];
      return Array.prototype.filter.call(pop.querySelectorAll('input[data-pop-uid]'), function (input) {
        return input.checked;
      }).map(function (input) { return String(input.getAttribute('data-pop-uid')); });
    }
    // mode：targets 改默认目标账号；session / workspace 连接单条对象。
    function openSessPop(mode, ctx, button) {
      var pop = sessPopEl();
      if (!pop || !button) return;
      if (sessPopPopOpen && sessPopButton === button) { closeSessPop(true); return; }
      closeSessPop(false);
      var isItem = mode === 'session' || mode === 'workspace' || mode === 'task';
      sessPopPopOpen = { mode: mode, key: String(ctx.key || ''), uid: String(ctx.uid || ''),
        cwd: String(ctx.cwd || ''), linked: !!ctx.linked,
        ids: Array.isArray(ctx.ids) ? ctx.ids.map(String) : null };
      sessPopButton = button;
      var selected = isItem ? syncTargetUidsFor(mode, ctx.key, ctx.uid, ctx.cwd) : syncDefaultTargetUids();
      var titleEl = pop.querySelector('#wbs-sess-pop-title');
      if (titleEl) titleEl.textContent = sessTr(isItem ? '同步到账号' : '目标账号');
      var note = pop.querySelector('#wbs-sess-pop-note');
      if (note) {
        note.textContent = sessTr(isItem ? '保存后切换账号时自动同步过去' : '连接的会话和工作区都同步到这些账号');
        note.hidden = false;
      }
      var list = pop.querySelector('#wbs-sess-pop-list');
      if (list) list.innerHTML = sessPopAccountsHtml(selected);
      var disconnect = pop.querySelector('#wbs-sess-pop-disconnect');
      if (disconnect) disconnect.hidden = !isItem || !ctx.linked;
      var apply = pop.querySelector('#wbs-sess-pop-apply');
      if (apply) {
        apply.disabled = false;
        apply.textContent = sessTr(isItem && !ctx.linked ? '连接' : '应用');
      }
      var busy = !!sessionsState.syncTargetsBusy;
      if (busy) {
        if (apply) apply.disabled = true;
        if (disconnect) disconnect.disabled = true;
      }
      mountSessPop(pop);
      positionSessPop(button, pop);
      button.setAttribute('aria-expanded', 'true');
      var first = pop.querySelector('input[data-pop-uid]');
      if (first && typeof first.focus === 'function') first.focus();
    }
    var sessPopPopOpen = null;
    var sessPopButton = null;
    function closeSessPop(restoreFocus) {
      var pop = sessPopEl();
      if (!pop || pop.hidden) {
        sessPopPopOpen = null;
        return;
      }
      pop.hidden = true;
      unmountSessPop(pop);
      if (sessPopButton) sessPopButton.setAttribute('aria-expanded', 'false');
      if (restoreFocus && sessPopButton && sessPopButton.isConnected !== false && typeof sessPopButton.focus === 'function') {
        sessPopButton.focus();
      }
      sessPopButton = null;
      sessPopPopOpen = null;
    }
    function applySessPop() {
      var ctx = sessPopPopOpen;
      if (!ctx) return;
      var checked = sessPopCheckedUids();
      if (ctx.mode === 'targets') {
        if (!checked.length) { toast('至少保留一个账号', true, root); return; }
        var all = checked.length >= syncSettingsAccounts().length;
        var uids = all ? null : checked;
        var current = syncDefaultTargetUids();
        var same = uids === null
          ? current === null
          : (current !== null && current.length === checked.length && checked.every(function (uid) { return current.indexOf(uid) !== -1; }));
        if (same) { closeSessPop(true); return; }
        confirmSessRisk({
          title: '修改同步目标账号',
          lines: ['新会话会同步到这些账号', syncTargetScopeText(uids)],
          okText: '应用',
          submit: function () { closeSessPop(false); saveSyncTargets(uids); },
        });
        return;
      }
      if (!checked.length) { toast('至少选择一个账号 或直接断开连接', true, root); return; }
      if (ctx.mode === 'task' && !(ctx.ids && ctx.ids.length)) {
        toast('任务组里没有可连接的会话', true, root);
        return;
      }
      // 全选等价于「全部账号」：写 null 哨兵，不能逐条列完整名单（新账号或父级限制时口径就不对了）。
      var itemUids = checked.length >= syncSettingsAccounts().length ? null : checked;
      confirmSessRisk({
        title: ctx.mode === 'session' ? '连接会话到账号'
          : (ctx.mode === 'task' ? '连接任务组到账号' : '连接工作区到账号'),
        lines: [
          ctx.mode === 'session' ? '此后切换账号时这条会话会同步过去'
            : (ctx.mode === 'task'
              ? '此后这组 ' + ctx.ids.length + ' 条任务都会同步过去'
              : '此后这个工作区里的会话都会同步过去'),
          syncTargetScopeText(itemUids),
        ],
        okText: ctx.linked ? '保存' : '连接',
        submit: function () { closeSessPop(false); submitSessConnection(ctx, true, itemUids); },
      });
    }
    function disconnectSessPop() {
      var ctx = sessPopPopOpen;
      if (!ctx || ctx.mode === 'targets') return;
      confirmSessRisk({
        title: ctx.mode === 'session' ? '断开会话连接'
          : (ctx.mode === 'task' ? '断开任务组连接' : '断开工作区连接'),
        lines: ['断开后切换账号不再同步过去', '已经复制到其他账号的会话保留'],
        okText: '断开',
        submit: function () { closeSessPop(false); submitSessConnection(ctx, false, null); },
      });
    }
    // 批量提交时多个请求并发在飞，busy 用计数收口：首个返回不能提前复位，
    // 否则后续请求期间浮层/控件又变成可点状态。
    function beginSyncTargetsBusy() {
      sessionsState.syncTargetsPending = (sessionsState.syncTargetsPending || 0) + 1;
      sessionsState.syncTargetsBusy = true;
    }
    function endSyncTargetsBusy() {
      sessionsState.syncTargetsPending = Math.max(0, (sessionsState.syncTargetsPending || 0) - 1);
      sessionsState.syncTargetsBusy = sessionsState.syncTargetsPending > 0;
    }
    // 规则与目标账号一次写盘：分两条请求会留下「已连接但名单还是旧的」中途态。
    function submitSessConnection(ctx, enabled, uids, opts) {
      if (!ctx) return Promise.resolve(null);
      var quiet = !!(opts && opts.quiet);
      var onError = opts && typeof opts.onError === 'function' ? opts.onError : null;
      beginSyncTargetsBusy();
      return api('/api/sessions/connection', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: ctx.mode,
          key: ctx.key,
          uid: ctx.uid || '',
          uids: enabled ? uids : null,
          enabled: !!enabled,
          // 任务组是整组落地：服务端按 id 核对归属后一次写完，避免逐条请求留下一半。
          ids: ctx.mode === 'task' ? ctx.ids : undefined,
        }),
      }).then(function (data) {
        endSyncTargetsBusy();
        if (!data || data.ok === false) throw new Error((data && data.error) || '连接失败');
        // 写成功即作废旧设置在飞的 GET，避免旧快照回写把新连接状态盖回去。
        sessionsState.syncSettingsSerial = (sessionsState.syncSettingsSerial || 0) + 1;
        sessionsState.syncSettingsAt = 0;
        if (!quiet) {
          renderSessions();
          loadSyncSettings(true);
          loadSessions();
          toast(enabled ? '已连接 切换账号时会同步过去' : '已断开连接 以后不再同步过去', false, root);
        }
        return data;
      }).catch(function (error) {
        endSyncTargetsBusy();
        if (onError) { try { onError(error); } catch (_) {} }
        if (!quiet) {
          renderSessions();
          toast(String((error && error.message) || '连接失败'), true, root);
        }
        return null;
      });
    }
    /* ---------- 连接图：一个大窗口，用连线表示会话/工作区与账号的连接 ---------- */
    var connGraphPicked = null;
    // 图层面板当前渲染顺序（工作区 → 账号 → 会话），Shift 连选按这份顺序取区间；
    // anchor 是上一次点眼睛的位置，重画后仍按 id 找回来。
    var connLayerOrder = [];
    var connLayerAnchor = -1;
    // 多选的连选锚点与图上的渲染顺序：节点列表、画布、键盘三种入口共用同一份顺序，
    // Shift 才不会在面板和图里选出两段不同的区间。
    var connLayerSelAnchor = -1;
    var connGraphOrder = [];
    var connGraphSelAnchor = -1;
    // 挑账号时的连选锚点：Shift 点第二颗账号把中间一段一起加进待确认名单。
    var connGraphAccAnchor = -1;
    // 账号侧与目标侧（工作区、会话）各自一套顺序：两侧不混选，Shift 只在同一侧内连选。
    var connGraphTargetOrder = [];
    var connGraphAccOrder = [];
    var connGraphPending = null;
    // 线条选中集合与节点 focus 分离：只存稳定线条 id，不落 connLayerState/localStorage。
    var connEdgeSel = [];
    // 多条线条批量断开的独立 busy 锁：不依赖 sessionsState.syncTargetsBusy 的布尔并发。
    var connEdgeBusy = false;
    // 左键框选、待定左键与右键平移共用一套手势状态，任意时刻只允许一个活动手势。
    var connMarquee = null;
    var connPress = null;
    var connSuppressClick = false;
    var connLastReadOnly = null;
    // 手势或批量任务期间被暂停的整图重绘先记下来，等手势落定后补画一次。
    var connRenderPending = false;
    var connRenderRetryTimer = 0;
    // 图里的确认条实测一次尺寸，之后跟着变换走不再读布局。
    var connConfirmBox = { w: 0, h: 0 };
    // 视图变换落定后写在内部 svg 的 <g> 上（矢量重绘，放大不发虚）；手势期间只对世界层做
    // 合成层 CSS 变换，落定后再把视图写回 SVG 与 Canvas。connView 是目标视图，
    // connShownView 是当前真正画进 DOM/Canvas 的视图。
    var connView = { x: 0, y: 0, k: 1 };
    var connShownView = { x: 0, y: 0, k: 1 };
    // 世界层比画布四周多铺 CONN_PAD 像素：拖出去一点、缩小时四边不会立刻露白，
    // 合成层自己的纹理也覆盖这圈余量，预览平移时边缘是连着的。
    var CONN_PAD = 192;
    var CONN_SETTLE_MS = 120;
    // 手势预览最大放大到 1.45 倍再落定重画：滚轮一格约 1.2 倍，两格才提交一次，
    // 中间帧只走合成层；停手 120ms 后立刻按矢量重画回清晰态。
    var CONN_PREVIEW_MAX = 1.45;
    var connPreviewActive = false;
    var connPreviewFrame = 0;
    var connViewSettleTimer = 0;
    var connZoomLabelAt = 0;
    // 画布视口尺寸与 dpr 缓存：绘制与命中不再每帧读 clientWidth/clientHeight 逼同步布局。
    var connMetrics = { vw: 0, vh: 0, dpr: 1 };
    // 热路径用的 DOM 引用缓存：避免每帧 getElementById/querySelector。
    var connRefs = { canvas: null, world: null, cv: null, svg: null, stage: null, box: null, zoom: null, confirm: null, tip: null, selbar: null };
    var connZoomTextNode = null;
    // 最近一次指针位置：手势落定后按这里重新判断悬停，免得不点不动时高亮停在旧节点上。
    var connPointerX = NaN;
    var connPointerY = NaN;
    // 每个账号一种颜色：连线与账号节点同色，一眼能看出这条线连的是哪个账号。
    // 同一颗账号在深浅主题下保持同一个色相、同一个位置，只换明度与彩度，不换身份：
    // 浅色主题用深一档的实色（白底对比 4.5 以上），深色主题用亮一档的色（深底对比 7.8 以上）。
    // 色板 12 色按蓝、青绿、琥珀、紫、珊瑚、湖蓝、草绿、玫瑰、青柠、靛蓝、橙、兰紫排开，
    // 相邻两颗账号永远不撞色；20 个账号靠明度错开补齐。
    var CONN_ACC_COLORS = ['#1e75c7', '#068673', '#a06303', '#7e5cbc', '#bb4746', '#028290', '#667e02', '#ab4b88', '#8e6e02', '#5a69c7', '#b7500e', '#9652ab'];
    var CONN_ACC_COLORS_DARK = ['#77b7fe', '#4fcab3', '#eba148', '#bd9ffd', '#fe8d87', '#36c7da', '#a4c058', '#ee8ec8', '#d5ad43', '#9badff', '#fb9462', '#d895ec'];
    function connGraphMask() { return document.getElementById('wbs-conn-graph'); }
    function connCanvasEl() {
      if (connRefs.canvas && connRefs.canvas.isConnected) return connRefs.canvas;
      return document.getElementById('wbs-conn-canvas');
    }
    function connWorldEl() {
      if (connRefs.world && connRefs.world.isConnected) return connRefs.world;
      var canvas = connCanvasEl();
      return canvas ? canvas.querySelector('.wbs-conn-world') : null;
    }
    function connViewSvg() {
      if (connRefs.svg && connRefs.svg.isConnected) return connRefs.svg;
      var canvas = document.getElementById('wbs-conn-canvas');
      return canvas ? canvas.querySelector('.wbs-conn-svg') : null;
    }
    function connViewStage() {
      if (connRefs.stage && connRefs.stage.isConnected) return connRefs.stage;
      var canvas = document.getElementById('wbs-conn-canvas');
      return canvas ? canvas.querySelector('#wbs-conn-stage') : null;
    }
    // 量一次画布视口：只在打开、重排与尺寸变化时读布局，后续绘制全用缓存。
    function connMeasureViewport(canvas) {
      var el = canvas || connCanvasEl();
      if (el) {
        connMetrics.vw = Math.max(0, Math.round(el.clientWidth || 0));
        connMetrics.vh = Math.max(0, Math.round(el.clientHeight || 0));
      }
      connMetrics.dpr = Math.min(2, window.devicePixelRatio || 1);
      return connMetrics;
    }
    // 缩放读数改文字节点的 data（characterData），不替换子节点：宿主的 body 观察者只看 childList，
    // 不跟着每帧把 onDomChange 整条链叫起来。
    function connUpdateZoomLabel(force) {
      var zoom = connRefs.zoom && connRefs.zoom.isConnected ? connRefs.zoom : document.getElementById('wbs-conn-zoom');
      if (!zoom) return;
      connRefs.zoom = zoom;
      var text = Math.round(connView.k * 100) + '%';
      var prevText = connZoomTextNode && connZoomTextNode.nodeType === 3 ? connZoomTextNode.data : (zoom.textContent || '');
      if (prevText === text) return;
      // 手势滚轮时百分比按 80ms 节流刷新：数字每跳一次都要重排头部那一行，
      // 预览帧里不跟着每次 wheel 重排；落定重画时 force 一定同步到最终值。
      var now = Date.now();
      if (!force && connGestureActive() && now - connZoomLabelAt < 80) return;
      connZoomLabelAt = now;
      if (!connZoomTextNode || connZoomTextNode.parentNode !== zoom) connZoomTextNode = zoom.firstChild;
      if (connZoomTextNode && connZoomTextNode.nodeType === 3) {
        connZoomTextNode.data = text;
        return;
      }
      zoom.textContent = text;
      connZoomTextNode = zoom.firstChild;
    }
    function connGestureActive() { return connPreviewActive || !!connMarquee || !!connPress || !!(connPan && connPan.moved); }
    // 手势期间不重建节点、不重描 Canvas：只把世界层按「当前视图相对落定视图」做合成层变换。
    function connApplyWorldTransform() {
      var world = connWorldEl();
      if (!world) return;
      var shown = connShownView;
      var s = connView.k / shown.k;
      var tx = connView.x + CONN_PAD - s * (shown.x + CONN_PAD);
      var ty = connView.y + CONN_PAD - s * (shown.y + CONN_PAD);
      var next = 'translate3d(' + (Math.round(tx * 100) / 100) + 'px,' + (Math.round(ty * 100) / 100) + 'px,0) scale(' + (Math.round(s * 1000) / 1000) + ')';
      if (world.style.transform !== next) world.style.transform = next;
    }
    function connResetWorldPreview() {
      if (connPreviewFrame) { cancelAnimationFrame(connPreviewFrame); connPreviewFrame = 0; }
      if (connViewSettleTimer) { clearTimeout(connViewSettleTimer); connViewSettleTimer = 0; }
      var world = connWorldEl();
      if (world && world.style.transform) world.style.transform = '';
      var canvas = connCanvasEl();
      if (canvas) canvas.classList.remove('is-gesturing');
      connPreviewActive = false;
    }
    function connPreviewNow() {
      if (connPreviewFrame) return;
      connPreviewFrame = requestAnimationFrame(function () { connPreviewFrame = 0; connApplyPreview(); });
    }
    // 预览缩放下限：再缩世界层就盖不满画布、四边露底，这时必须先落定重画一帧。
    function connPreviewMinScale() {
      var m = connMetrics;
      var vw = m.vw || 1;
      var vh = m.vh || 1;
      return Math.max(vw / (vw + CONN_PAD * 2), vh / (vh + CONN_PAD * 2)) * 0.97;
    }
    function connApplyPreview() {
      if (!connPreviewActive) return;
      connUpdateZoomLabel(false);
      var s = connView.k / connShownView.k;
      // 预览偏离已落定视图太远（缩小露白、放大发糊）或拖出余量：就地落定重画一帧，
      // 之后继续用新底图做预览。LOD 与节点裁剪不在这里切：手势中不重建节点 DOM，
      // 停手落定时一起按最终视图刷新。
      if (s < connPreviewMinScale() || s > CONN_PREVIEW_MAX ||
          Math.abs(connView.x - connShownView.x) > CONN_PAD * 0.95 ||
          Math.abs(connView.y - connShownView.y) > CONN_PAD * 0.95) {
        connPaintFrame();
        return;
      }
      connApplyWorldTransform();
      if (connGraphPending && connGraphPending.anchor) connPlaceConfirm();
    }
    function connBeginGesture() {
      if (connViewSettleTimer) clearTimeout(connViewSettleTimer);
      connViewSettleTimer = setTimeout(connEndGesture, CONN_SETTLE_MS);
      if (connPreviewActive) return;
      if (connViewFrame) { cancelAnimationFrame(connViewFrame); connViewFrame = 0; }
      connPreviewActive = true;
      var canvas = connCanvasEl();
      if (canvas) canvas.classList.add('is-gesturing');
    }
    function connEndGesture() {
      connViewSettleTimer = 0;
      if (connPan && connPan.moved) return;
      connPaintFrame();
      connResyncHoverSoon();
    }
    // 手势结束落定后，按最近指针位置重算一次悬停：节点在手势中不接指针事件，高亮不会卡在旧节点。
    function connResyncHoverSoon() {
      if (!isFinite(connPointerX) || !isFinite(connPointerY)) return;
      setBuildTimeout(function () {
        if (!connGraphOpen() || connGestureActive()) return;
        var canvas = connCanvasEl();
        if (!canvas) return;
        var rect = canvas.getBoundingClientRect();
        var inside = connPointerX >= rect.left && connPointerX <= rect.right && connPointerY >= rect.top && connPointerY <= rect.bottom;
        if (!inside) { if (connHoverId) connGraphHot(null); return; }
        var el = document.elementFromPoint(connPointerX, connPointerY);
        var node = el && el.closest ? el.closest('.wbs-conn-node') : null;
        if (node) {
          var id = connLayerId(node.getAttribute('data-conn-kind'), node.getAttribute('data-conn-key'));
          if (id !== connHoverId) connGraphHot(node);
        } else if (connHoverId) {
          connGraphHot(null);
        }
      }, 0);
    }
    // 变换落在内部 <g> 上（SVG 属性，不是 CSS）：矢量重绘，放大不会发虚。
    // 落定时一帧只写一次变换：Canvas、节点裁剪与确认条都跟着这一次一起落定。
    var connViewFrame = 0;
    function connPaintFrame() {
      if (connViewFrame) { cancelAnimationFrame(connViewFrame); connViewFrame = 0; }
      connResetWorldPreview();
      var stage = connViewStage();
      if (stage) {
        stage.setAttribute('transform', 'translate(' + Math.round(connView.x * 100) / 100 + ' ' + Math.round(connView.y * 100) / 100 + ') scale(' + connView.k.toFixed(3) + ')');
      }
      connUpdateZoomLabel(true);
      var canvas = connCanvasEl();
      if (canvas) canvas.classList.toggle('is-block', connLodLevel(connView.k) === 'block');
      connRefreshNodes(false);
      paintConnEdges();
      connPlaceConfirm();
      connShownView = { x: connView.x, y: connView.y, k: connView.k };
    }
    function paintConnView(now) {
      if (now) {
        if (connViewFrame) { cancelAnimationFrame(connViewFrame); connViewFrame = 0; }
        connPaintFrame();
        return;
      }
      if (connViewFrame) return;
      connViewFrame = requestAnimationFrame(function () { connViewFrame = 0; connPaintFrame(); });
    }
    // 打开窗口或尺寸变化后按内容铺满：内容比窗口小就不放大，四周留 12px 边距。
    // 尺寸取自模型而不是 svg 属性：读 svg 会再触发一次同步布局。
    function resetConnView(repaint, fitAll) {
      connResetWorldPreview();
      var canvas = document.getElementById('wbs-conn-canvas');
      var w = canvas ? canvas.clientWidth : 0;
      var h = canvas ? canvas.clientHeight : 0;
      var sw = connModel ? connModel.width : 0;
      var sh = connModel ? connModel.height : 0;
      if (!w || !h || !sw || !sh) {
        connView = { x: 0, y: 0, k: 1 };
        if (repaint) paintConnView();
        return;
      }
      // 打开就按 100% 顶格显示：一进来名字要看得清，往下拖就能看更多。
      // 点全览才按窗口铺满，那时缩得小，字让位给色块。
      var k = fitAll ? Math.min(1, (w - 24) / sw, (h - 24) / sh) : 1;
      var x = sw * k <= w - 24 ? (w - sw * k) / 2 : 12;
      connView = { k: k, x: x, y: 12 };
      if (repaint) paintConnView();
    }
    var connPan = null;
    var connPanMoved = false;
    // 以某点为锚点缩放：滚轮、键盘与按钮共用，指针/中心下的节点不跑掉。
    function zoomConnView(factor, px, py) {
      var canvas = document.getElementById('wbs-conn-canvas');
      if (!canvas || !connViewSvg()) return;
      var live = arguments.length > 3 ? !!arguments[3] : false;
      var ax = px === undefined ? ((connMetrics.vw || canvas.clientWidth || 0) / 2) : px;
      var ay = py === undefined ? ((connMetrics.vh || canvas.clientHeight || 0) / 2) : py;
      var next = Math.min(3, Math.max(0.3, connView.k * factor));
      if (next === connView.k && factor !== 1) return;
      var ratio = next / connView.k;
      connView.x = ax - (ax - connView.x) * ratio;
      connView.y = ay - (ay - connView.y) * ratio;
      connView.k = next;
      if (live) {
        connBeginGesture();
        connPreviewNow();
        return;
      }
      paintConnView();
    }
