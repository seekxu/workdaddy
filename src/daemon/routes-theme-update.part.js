  if (req.method === 'POST' && p === '/api/theme-apply') {
    return readBody(req).then((body) => {
      const rawId = (body.id || 'default') + '';
      const id = normalizeThemeId(rawId);
      if (id !== 'default' && !isSystemThemeId(id) && !getTheme(id)) return json(res, 404, { ok: false, error: '主题不存在: ' + rawId });
      try {
        fs.writeFileSync(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id, at: new Date().toISOString() }, null, 2));
      } catch (error) {
        log('[theme] 保存当前主题失败: ' + error.message);
      }
      return json(res, 200, { ok: true, applied: true, standalone: true, id });
    });
  }

  // 保存自定义主题（用户上传/导入）
  if (req.method === 'POST' && p === '/api/theme-save') {
    return readBody(req).then((body) => {
      try {
        const id = String(body.id || '').replace(/[^A-Za-z0-9_-]/g, '_') || ('custom-' + Date.now());
        const theme = {
          id,
          name: String(body.name || id),
          author: String(body.author || 'unknown'),
          dark: !!body.dark,
          colors: body.colors || {},
        };
        if (body.image) theme.image = String(body.image);
        if (body.appearance) theme.appearance = String(body.appearance);
        if (!theme.colors || typeof theme.colors !== 'object' || !Object.keys(theme.colors).length) {
          return json(res, 400, { ok: false, error: 'colors 不能为空' });
        }
        fs.mkdirSync(THEMES_DIR, { recursive: true });
        fs.writeFileSync(path.join(THEMES_DIR, id + '.json'), JSON.stringify(theme, null, 2));
        log('[theme] 保存自定义主题 -> ' + id);
        return json(res, 200, { ok: true, id });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 上传主题背景图：multipart 或 JSON base64（dataURL），保存到 themes/<id>/<image>
  if (req.method === 'POST' && p === '/api/theme-image') {
    return readBody(req).then((body) => {
      try {
        const id = String(body.id || '').replace(/[^A-Za-z0-9_-]/g, '_');
        if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
        const dataUrl = String(body.dataUrl || '');
        const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(dataUrl);
        if (!m) return json(res, 400, { ok: false, error: '图片必须是 PNG/JPEG/WebP base64' });
        const ext = m[1].toLowerCase().replace('jpeg', 'jpg');
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 10 * 1024 * 1024) return json(res, 400, { ok: false, error: '图片不能超过 10MB' });
        const dir = path.join(THEMES_DIR, id);
        fs.mkdirSync(dir, { recursive: true });
        const imageName = 'background.' + ext;
        fs.writeFileSync(path.join(dir, imageName), buf);
        log('[theme] 保存背景图 -> ' + id + '/' + imageName + ' (' + buf.length + 'B)');
        return json(res, 200, { ok: true, image: imageName });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 替换主题背景图（保持主题配色不变）：存 background.webp + 更新 theme.json image 字段 +
  // 设 current 并立即应用。用于面板「图片」按钮——用户换背景图不生成新主题，reload 后恢复的就是新图。
  // 支持三种来源：body.dataUrl（用户上传 base64）/ body.wallpaper（官方图库文件名，从 wallpapers 目录复制）/
  //             body.custom（自定义壁纸文件名，从 wallpapers/custom-* 复制）
  // 独立应用由页面轮询 /panel/theme 应用主题：文件与 current-theme.json 已保存即视为生效。
  if (req.method === 'POST' && p === '/api/theme-bg') {
    return readBody(req).then(async (body) => {
      try {
        const id = String(body.id || '').replace(/[^A-Za-z0-9_-]/g, '_');
        if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
        let buf = null;
        const wpName = String(body.wallpaper || '');
        const customName = String(body.custom || '');
        if (wpName) {
          // 官方图库：从 wallpapers 目录读取（防路径穿越：只允许纯文件名）
          const safeName = path.basename(wpName).replace(/[^A-Za-z0-9._-]/g, '_');
          const src = path.join(WALLPAPERS_DIR, safeName);
          if (!fs.existsSync(src)) return json(res, 400, { ok: false, error: '壁纸不存在: ' + safeName });
          buf = fs.readFileSync(src);
        } else if (customName) {
          // 自定义壁纸：从 wallpapers/custom-* 读取（同样防路径穿越）
          const safeName = path.basename(customName).replace(/[^A-Za-z0-9._-]/g, '_');
          if (!/^custom-/i.test(safeName)) return json(res, 400, { ok: false, error: '壁纸不存在: ' + safeName });
          const src = path.join(WALLPAPERS_DIR, safeName);
          if (!fs.existsSync(src)) return json(res, 400, { ok: false, error: '壁纸不存在: ' + safeName });
          buf = fs.readFileSync(src);
        } else {
          const dataUrl = String(body.dataUrl || '');
          const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(dataUrl);
          if (!m) return json(res, 400, { ok: false, error: '图片必须是 PNG/JPEG/WebP base64' });
          buf = Buffer.from(m[2], 'base64');
        }
        if (buf.length > 10 * 1024 * 1024) return json(res, 400, { ok: false, error: '图片不能超过 10MB' });
        await wallpaperRotation.configure({ mode: 'manual' });
        const dir = path.join(THEMES_DIR, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'background.webp'), buf);
        // 更新 theme.json 的 image 字段（保证 getTheme 能找到新图）
        const tf = path.join(dir, 'theme.json');
        if (fs.existsSync(tf)) {
          try {
            const t = JSON.parse(fs.readFileSync(tf, 'utf8'));
            t.image = 'background.webp';
            // 旧版视频壁纸字段已停用，选图片时顺手清掉残留字段
            delete t.video;
            fs.writeFileSync(tf, JSON.stringify(t, null, 2));
          } catch (_) {}
        }
        // 顺手清掉旧版视频壁纸残留的文件，避免磁盘里留一份再也不会被引用的片子
        for (const ext of ['mp4', 'webm']) {
          try { fs.rmSync(path.join(dir, 'background.' + ext), { force: true }); } catch (_) {}
        }
        // 记录当前主题并应用（reload 后 1.5s 恢复的就是这张新图，不再"切回最早背景图"）
        try {
          fs.writeFileSync(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id, at: new Date().toISOString() }, null, 2));
        } catch (_) {}
        log('[theme] 替换背景图 -> ' + id + '/background.webp (' + buf.length + 'B)');
        // 独立应用由页面轮询 /panel/theme 自动换成新背景图 不需要 CDP
        if (STANDALONE_WINDOW) return json(res, 200, { ok: true, image: 'background.webp', applied: true, id });
        return applyThemeByCdp(id)
          .then((info) => json(res, 200, { ok: true, image: 'background.webp', applied: !!(info && info.ok), id }))
          .catch((e) => json(res, 200, { ok: true, image: 'background.webp', applied: false, pending: true, id, warn: '背景已保存 主题将在连接恢复后自动应用' }));
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 当前账号 uid（轻量，不触发签到），并捎带账号修订号供面板判断是否需要刷新账号卡片。
  if (req.method === 'GET' && (p === '/api/current' || p === '/api/current/')) {
    try {
      const c = currentAccount();
      return json(res, 200, { ok: true, uid: c ? c.uid : null, accountsRevision: accountsUpdateRevision });
    } catch (e) {
      return json(res, 200, { ok: true, uid: null, accountsRevision: accountsUpdateRevision });
    }
  }

  // 关于页：版本/许可/平台/原理/构建信息，面板「关于」tab 直接渲染
  if (req.method === 'GET' && (p === '/api/about' || p === '/api/about/')) {
    // scripts/ 目录里没有 package.json，也没有 plist-reader.js（打包同样不带），
    // 这两处 require 过去必然抛异常、相关字段恒为 null；版本事实源只有 DAEMON_VERSION。
    const build = { version: DAEMON_VERSION, commit: null, buildAt: null };
    let platform = { os: process.platform, arch: process.arch };
    let appVersion = null;
    try {
      const fsMod = require('fs');
      const plistPath = path.join(__dirname, '..', '..', 'Info.plist');
      if (fsMod.existsSync(plistPath)) {
        const buf = fsMod.readFileSync(plistPath, 'utf8');
        const m = buf.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
        if (m) appVersion = m[1];
      }
    } catch (_) { /* 解析失败忽略 */ }
    updateDebug('about-version', { daemonVersion: DAEMON_VERSION, appVersion, shownVersion: DAEMON_VERSION });
    return json(res, 200, {
      ok: true,
      name: WORKDADDY_INSTALL_NAME,
      tagline: PROFILE.name + ' 的多账号 主题 增强工具集',
      version: DAEMON_VERSION,
      appVersion: appVersion,
      license: 'AGPL-3.0',
      repository: 'https://github.com/seekxu/workdaddy',
      principle: '本机独立应用面板 不注入官方客户端 不改官方安装包',
      platform: IS_WIN ? 'Windows 10+ x64' : IS_MAC ? 'macOS 11+' : 'Linux',
      author: WORKDADDY_INSTALL_NAME,
      nodeVersion: process.version,
      ...platform,
      ...build,
    });
  }

  // 自动更新：检查（GET /api/update-check，force=1 手动刷新，受 60 秒最小间隔约束）→ 下载（POST /api/update-download）→ 状态（GET /api/update-status）→ 安装（POST /api/update-apply）
  if (req.method === 'GET' && p === '/api/update-check') {
    const force = url.searchParams.get('force') === '1';
    return Promise.resolve(checkUpdate(force)).then((st) =>
      json(res, 200, {
        ok: true,
        current: DAEMON_VERSION,
        latest: st.latest,
        hasUpdate: st.hasUpdate,
        status: st.status,
        phase: inferUpdatePhase(),
        jobId: st.jobId || null,
        targetBuildId: st.targetBuildId || null,
        downloaded: !!st.downloaded,
        verified: !!st.verified,
        progress: Number(st.progress) || 0,
        downloadedBytes: Number(st.downloadedBytes) || 0,
        totalBytes: Number(st.totalBytes) || 0,
        downloadRate: Number(st.downloadRate) || 0,
        etaSeconds: st.etaSeconds == null ? null : Number(st.etaSeconds),
        applyStage: st.applyStage || null,
        attemptId: st.attemptId || null,
        attempt: st.attempt || null,
        deadlineAt: st.attempt ? st.attempt.deadlineAt : null,
        stageDeadlineAt: st.attempt ? st.attempt.stageDeadlineAt : null,
        retryable: st.attempt ? st.attempt.retryable !== false : true,
        manualRequired: !!(st.attempt && st.attempt.manualRequired) || inferUpdatePhase() === UPDATE_PHASES.MANUAL_REQUIRED,
        progressKnown: !!(st.attempt && st.attempt.progressKnown),
        stageProgress: st.attempt ? st.attempt.progress : null,
        errorCode: st.errorCode || null,
        lastCheckError: st.lastCheckError || null,
        rollbackAttempted: !!st.rollbackAttempted,
        rollbackSucceeded: st.rollbackSucceeded === true,
        releaseUrl: releasePageUrlOf(st.releaseUrl, st.source),
        dmgUrl: st.dmgUrl,
        dmgSize: st.dmgSize,
        assetName: st.assetName,
        assetSize: Number(st.dmgSize) || 0,
        updateMode: st.updateMode === 'runtime' ? 'runtime' : 'full',
        notes: st.notes,
        publishedAt: st.publishedAt || null,
        message: st.message,
        error: st.error || null,
        checkedAt: st.checkedAt,
        source: st.source || null,
      })
    );
  }
  if (req.method === 'GET' && p === '/api/update-status') {
    const status = {
      ok: true,
      // 前端在 daemon 重启后通过版本变化结束等待；缺少该字段会永久停留在“重启中”。
      version: DAEMON_VERSION,
      daemonVersion: DAEMON_VERSION,
      buildId: DAEMON_BUILD_ID,
      // 「服务已换新」的判据：pid 与启动时刻每次重启都会变，版本号可能不变。
      pid: process.pid,
      startedAt: DAEMON_STARTED_AT,
      status: updateState.status,
      phase: inferUpdatePhase(),
      jobId: updateState.jobId || null,
      targetVersion: updateState.latest || null,
      targetBuildId: updateState.targetBuildId || null,
      progress: updateState.progress,
      message: updateState.message,
      error: updateState.error || null,
      errorCode: updateState.errorCode || null,
      lastCheckError: updateState.lastCheckError || null,
      rollbackAttempted: !!updateState.rollbackAttempted,
      rollbackSucceeded: updateState.rollbackSucceeded === true,
      latest: updateState.latest,
      hasUpdate: updateState.hasUpdate,
      source: updateState.source || null,
      releaseUrl: releasePageUrlOf(updateState.releaseUrl, updateState.source),
      publishedAt: updateState.publishedAt || null,
      assetName: updateState.assetName || null,
      assetSize: Number(updateState.dmgSize) || 0,
      updateMode: updateState.updateMode === 'runtime' ? 'runtime' : 'full',
      notes: updateState.notes || '',
      downloaded: updateState.downloaded,
      verified: !!updateState.verified,
      downloadedBytes: updateState.downloadedBytes,
      totalBytes: updateState.totalBytes,
      downloadRate: updateState.downloadRate,
      etaSeconds: updateState.etaSeconds,
      // 安装阶段（apply-update.ps1 的 STAGE 回执）：面板据此在「安装中」也画出真实进度，
      // 不再只有一句没有百分比的文案。
      applyStage: updateState.applyStage || null,
      attemptId: updateState.attemptId,
      // 统一更新尝试的时间与可恢复信息：前端据此展示真实阶段、剩余时间，
      // 并在关闭/重开面板后恢复为同一 attempt，而不是重新启动安装器。
      attempt: updateState.attempt || null,
      deadlineAt: updateState.attempt ? updateState.attempt.deadlineAt : null,
      stageDeadlineAt: updateState.attempt ? updateState.attempt.stageDeadlineAt : null,
      retryable: updateState.attempt ? updateState.attempt.retryable !== false : true,
      manualRequired: !!(updateState.attempt && updateState.attempt.manualRequired) || inferUpdatePhase() === UPDATE_PHASES.MANUAL_REQUIRED,
      progressKnown: !!(updateState.attempt && updateState.attempt.progressKnown),
      stageProgress: updateState.attempt ? updateState.attempt.progress : null,
    };
    if (hasApiToken(req)) {
      status.applyLog = path.join(UPDATE_DIR, 'apply.log');
      status.debugLog = UPDATE_DEBUG_LOG;
    }
    return json(res, 200, status);
  }
  if (req.method === 'POST' && p === '/api/update-download') {
    updateState.error = null;
    downloadUpdate().then(() => {
      log('[update] 后台下载任务完成');
    }).catch((e) => {
      if (!updateState.error) updateState.error = e.message;
      if (updateState.status !== 'error') {
        updateState.status = 'error';
        updateState.phase = UPDATE_PHASES.FAILED;
        updateState.errorCode = updateState.errorCode || 'download-failed';
        updateState.message = '下载失败';
        if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
      }
    });
    return json(res, 202, {
      ok: true,
      started: true,
      status: updateState.status,
      progress: updateState.progress,
      downloadedBytes: updateState.downloadedBytes,
      totalBytes: updateState.totalBytes,
    });
  }
  if (req.method === 'POST' && p === '/api/update-apply') {
    return applyUpdate()
      .then((r) => json(res, 200, { ...r, attemptId: updateState.attemptId, applyLog: path.join(UPDATE_DIR, 'apply.log'), debugLog: UPDATE_DEBUG_LOG }))
      .catch((e) => json(res, 200, {
        ok: false,
        error: e.message,
        status: updateState.status,
        phase: inferUpdatePhase(),
        attemptId: updateState.attemptId,
        releaseUrl: releasePageUrlOf(updateState.releaseUrl, updateState.source),
        applyLog: path.join(UPDATE_DIR, 'apply.log'),
        debugLog: UPDATE_DEBUG_LOG,
      }));
  }
  // 显式停止后台服务：同时结束 daemon 与 watchdog，任务管理器里不再残留 node.exe。
  // 需要当前 profile token（不在 PUBLIC_API_PATHS 中），避免任意网页停掉服务。
  if (req.method === 'POST' && p === '/api/shutdown') {
    req.resume();
    if (updateState.status === 'downloading' || updateState.status === 'verifying' || updateState.status === 'installing') {
      return json(res, 409, { ok: false, error: '更新正在进行中 请等待完成后再停止后台服务' });
    }
    json(res, 202, { ok: true, stopping: true, message: '后台服务正在停止' });
    setTimeout(() => requestDaemonStop('stop', { source: 'api' }), 200);
    return;
  }

  // 暂存卡死诊断：注入脚本上报的面包屑/错误栈，仅写 daemon 日志（崩溃排查用）
  if (req.method === 'POST' && p === '/api/breadcrumb') {
    return readBody(req).then((body) => {
      try {
        if (!shouldPersistBreadcrumb(body)) return json(res, 200, { ok: true });
        const details = body.extra ? ' ' + redactDiagnosticText(JSON.stringify(body.extra), 1500) : '';
        log('[breadcrumb] ' + redactDiagnosticText(body.msg || '?', 500) + details);
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 200, { ok: true });
      }
    });
  }

  if (req.method === 'GET' && p === '/api/open-dir') {
    try {
      if (IS_WIN) {
        require('child_process').execFile('explorer.exe', [DATA_DIR]);
      } else if (IS_LINUX) {
        require('child_process').execFile('xdg-open', [DATA_DIR]);
      } else {
        require('child_process').execFile('/usr/bin/open', [DATA_DIR]);
      }
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && p === '/api/backup') {
    try {
      if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
      const info = backupCurrent(DATA_DIR, log);
      return json(res, 200, {
        ok: true,
        uid: info.accountId || info.uid,
        nickname: info.nickname,
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && p === '/api/switch') {
    return readBody(req).then(async (body) => {
      const uid = (body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      // uid 会拼进 accounts/<uid>.info 的读取路径，必须与 /api/delete 同样限制字符集。
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      let releaseRendererReload = body.reload ? beginRendererReloadPriority() : null;
      let releaseAccountSwitch = null;
      let releasesDeferred = false;
      let deferredReload = null;
      try {
        // 只记录源账号；自动复制队列会在 renderer 刷新并完成组件注入后重新规划。
        // 不在这里预规划，否则大量会话的同步 SQLite/文件扫描会让切换界面长时间无响应。
        releaseAccountSwitch = await acquireAccountSwitchForUser();
        if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
        // 源账号缓存最长 5 分钟：切号前强制重新解析宿主登录位，避免用滞后身份误判同账号/无操作。
        if (typeof invalidateCurrentAccountCache === 'function') invalidateCurrentAccountCache();
        const sourceAccount = currentAccount() || {};
        const sourceUid = String(sourceAccount.uid || '').trim();
        if (sourceUid !== uid) log(`[switch] 请求切换 from=${sourceUid || 'unknown'} to=${uid} reload=${body.reload ? 1 : 0}`);
        // 切到当前已在使用的账号是无操作：拿备份重写宿主登录位只可能把后台刚刷新
        // 或刚导入的旧快照塞回宿主，与正在使用的链抢跑换发触发吊销。
        if (sourceUid && sourceUid === uid) {
          invalidateCurrentAccountCache(); alignSharedPersonaForSameAccount(uid);
          if (PROFILE.kind !== 'codebuddy') {
            return json(res, 200, {
              ok: true, uid, nickname: sourceAccount.nickname || '',
              unchanged: true, reloaded: false, hint: '当前已是该账号',
            });
          }
          const cliAlign = await alignCodeBuddyCliForSameAccount(uid);
          return json(res, 200, {
            ok: true, uid, nickname: sourceAccount.nickname || '',
            unchanged: true, reloaded: false,
            cliAuthSynced: cliAlign.cliAuthSynced,
            cliAuthFile: cliAlign.cliAuthFile,
            hint: '当前已是该账号',
          });
        }
        const sharedPool = (PROFILE.capabilities && PROFILE.capabilities.sharedPool) ? readSharedSessionPool(DATA_DIR) : { enabled: false };
        let currentConversationRow = null;
        let currentConversationId = isValidSessionId(String(body.currentConversationId || '').trim())
          ? String(body.currentConversationId).trim() : '';
        // Renderer projection state can briefly retain the destination id from
        // the previous rotation. Never carry an id into the next account unless
        // the session index proves it belongs to the account being replaced.
        if (currentConversationId && sourceUid && !sessionAccountAmbiguous(sourceUid)) {
          const ownerRows = await sqliteQuery(
            'SELECT user_id, cwd FROM sessions WHERE id = ? AND deleted_at IS NULL LIMIT 1;',
            [currentConversationId]
          );
          if (!ownerRows.length || String(ownerRows[0].user_id || '') !== sourceUid) {
            log(`[switch] 丢弃不属于源账号的当前会话 source=${sourceUid} session=${currentConversationId}`);
            currentConversationId = '';
          } else {
            currentConversationRow = { ...ownerRows[0], id: currentConversationId };
          }
        }
        if (sessionAccountAmbiguous(sourceUid)) currentConversationId = '';
        await alignOfficialAutomationWatermark(sourceUid, uid);
        const acct = await switchAccountForProfile(uid);
        const sharedPoolMigration = acct.sharedPoolMigration || null;
        const sharedPoolMigrationError = acct.sharedPoolMigrationError || '';
        invalidateCurrentAccountCache();
        invalidateAutomationsCache();
        wakeAutomationScheduler();
        const hint = acct.nativeSwitched ? '原生登录态已切换 无需重启客户端' : '登录文件已切换 请刷新窗口使新账号生效';
        let automationSync = { enabled: false, copied: 0, skipped: 0, total: 0 };
        let officialAutomationSync = { enabled: false, copied: 0, skipped: 0, total: 0 };
        if (sourceUid && sourceUid !== uid && typeof automationSyncEnabled === 'function' && automationSyncEnabled()) {
          automationSync.enabled = true;
          try {
            Object.assign(automationSync, syncAccountAutomations(sourceUid, uid));
          } catch (error) {
            automationSync.error = '定时任务同步失败';
            log(`[switch] 定时任务同步失败: ${error.message}`);
          }
          officialAutomationSync.enabled = true;
          try {
            Object.assign(officialAutomationSync, await syncOfficialAccountAutomations(sourceUid, uid));
          } catch (error) {
            officialAutomationSync.error = '官方定时任务同步失败';
            log(`[switch] 官方定时任务同步失败: ${error.message}`);
          }
        }
        let reloaded = false;
        if (body.reload) {
          // 先返回切换结果，再由延迟任务刷新页面。否则渲染进程被导航销毁时，
          // 发起切换的 fetch 会以 "Failed to fetch" 失败，面板误报切换失败。
          // The user-facing switch must not wait for the injected panel's
          // readiness promise (which can take the full 5s timeout on a slow
          // renderer). The pending injection remains in place and the copy
          // worker will yield on it before touching session files.
          pendingAutomationAccountSwitch = { account: { uid: acct.uid, nickname: acct.nickname } };
          reloaded = true;
          deferredReload = async () => {
            try {
              if (PROFILE.kind === 'codebuddy') {
                // 独立应用没有 IDE 窗口可刷新：登录文件切换后重载面板页即可。
                try {
                  await reloadWorkBuddyPage({ waitForInjection: false, account: acct });
                  log('[switch] 已刷新 CodeDaddy 面板页');
                } catch (error) {
                  log('[switch] 面板页刷新失败: ' + error.message);
                }
                verifySwitchAccountInRenderer(acct)
                  .catch((error) => log('[switch] 账号复核失败: ' + ((error && error.message) || error)));
              } else if (!cdp.connected && STANDALONE_WINDOW) {
                // 独立应用没有调试端口：宿主自己监听登录文件变化，写入后由宿主把新登录态应用到
                // 内存会话并广播给界面，不需要重启。重启宿主会打断正在进行的会话，也会整段占着
                // 切号互斥锁，导致刚切完一个账号短时间内再切其它账号只能收到「账号正在切换」。
                log('[switch] 独立应用登录文件已切换 宿主自动应用新账号');
              } else {
                await reloadWorkBuddyPage({ waitForInjection: false, account: acct });
                log('[switch] 已通过 CDP 刷新 WorkBuddy 窗口');
              }
              // 某些 renderer 不发送 Page.loadEventFired；给正常 load 事件
              // 留出时间后再兜底派发，避免在空白页面上启动自动化任务。
              const fallbackNavigationSerial = mainFrameNavigationSerial;
              setTimeout(() => {
                if (!pendingAutomationAccountSwitch) return;
                const switchEvent = pendingAutomationAccountSwitch;
                pendingAutomationAccountSwitch = null;
                dispatchAutomationEvent('pageReady', { navigationSerial: fallbackNavigationSerial, source: 'account-switch-fallback', account: switchEvent.account });
              }, 1500);
            } catch (e) {
              pendingAutomationAccountSwitch = null;
              log(`[switch] CDP 刷新失败: ${e.message}`);
            } finally {
              if (releaseRendererReload) { try { releaseRendererReload(); } catch (_) {} releaseRendererReload = null; }
              if (releaseAccountSwitch) { try { releaseAccountSwitch(); } catch (_) {} releaseAccountSwitch = null; }
            }
          };
        }
        // 空间规则可能因切换前后的会话索引时序暂时无法生成初始计划，但规则本身仍需触发复制任务；
        // 任务规则通常能直接命中，所以旧逻辑只表现为“任务能复制、空间不复制”。
        const sourceRules = sourceUid ? getAutoCopyRules(DATA_DIR, sourceUid) : { allSessions: false, sessionIds: [], workspaces: [] };
        // An unrelated workspace rule may start a job, but must never opt the
        // open conversation into copying. Use the planner's exact selection rule.
        const autoCopyOpenSessionId = currentConversationRow && isAutoCopySessionSelected(sourceRules, currentConversationRow)
          ? currentConversationId : '';
        const autoCopyJob = !sharedPool.enabled && shouldStartAutoCopyJob(sourceRules, hasPendingAutoCopyTo(sourceUid))
          ? startAutoCopyJob(sourceUid, uid, [], {
            sourceName: sourceAccount.nickname || '',
            targetName: acct.nickname || '',
            openSessionId: autoCopyOpenSessionId,
          })
          : null;
        const responsePayload = {
          ok: true,
          uid: acct.uid,
          nickname: acct.nickname,
          reloaded,
          cliAuthSynced: !!acct.cliAuthSynced,
          cliAuthFile: acct.cliAuthFile || '',
          autoCopy: autoCopyJob ? { jobId: autoCopyJob.id, total: autoCopyJob.total, openSessionId: autoCopyJob.openSessionId || '' } : { total: 0 },
          sharedPool: sharedPool.enabled
            ? { enabled: true, migrated: sharedPoolMigration, error: sharedPoolMigrationError }
            : { enabled: false },
          openSessionId: sharedPool.enabled ? currentConversationId : '',
          automationSync,
          officialAutomationSync,
          hint: reloaded ? '已切换并触发窗口刷新' : hint,
        };
        if (deferredReload) {
          json(res, 200, responsePayload);
          // 先把成功结果送回渲染进程，再延迟刷新；锁由 deferredReload 的 finally 释放。
          releasesDeferred = true;
          setTimeout(deferredReload, 250);
          return;
        }
        return json(res, 200, responsePayload);
      } catch (e) {
        const status = e && (e.code === 'ACCOUNT_CREDENTIAL_REVOKED' || e.code === 'ACCOUNT_HOST_DOMAIN_MISMATCH' || e.code === 'ACCOUNT_FOREIGN_CHAIN' || e.code === 'ACCOUNT_CREDENTIAL_PENDING') ? 409 : 500;
        return json(res, status, { ok: false, code: (e && e.code) || '', error: e.message });
      } finally {
        if (!releasesDeferred) {
          if (releaseRendererReload) { try { releaseRendererReload(); } catch (_) {} }
          if (releaseAccountSwitch) { try { releaseAccountSwitch(); } catch (_) {} }
        }
      }
    });
  }

  return json(res, 404, { ok: false, error: 'not found' });
}


// ===== 电脑休眠控制（三模式：allow/keep/until-done + 显示器开关）=====
// mode: 'allow' 允许电脑休眠（默认）| 'keep' 持续禁止休眠 | 'until-done' 会话结束后自动睡眠
// until-done 触发条件：所有会话已结束（成功或失败均视为结束）且用户连续 5 分钟无操作，
// 由 daemon 发起非强制睡眠（系统睡眠同时熄屏），并回到允许电脑休眠。
// displaySleep: 禁止休眠时是否允许显示器休眠（默认 false = 显示器也保持唤醒）
let sleepCaffeinate = null;
let sleepUserActivity = null; // 防锁屏：caffeinate -u -t 300（UserIsActive 断言，阻止屏保启动/空闲锁屏）
let sleepUserActivityTimer = null; // -u 断言每 240s 续期一次（-t 300 超时前续期，保持无间隙）
let sleepPowershell = null; // Windows: 常驻 powershell 进程持有 SetThreadExecutionState
let sleepInhibit = null; // Linux: systemd-inhibit 持有 sleep/idle inhibitor
let sleepUntilDoneTimer = null; // until-done（会话结束后自动睡眠）：daemon 侧看门狗，独立确认会话是否全部结束与用户空闲
let sleepUntilDoneUnknownSince = 0; // 连续无法确认（会话状态或用户空闲）的起始时间
let sleepUntilDoneEndedSince = 0; // 连续确认全部会话已结束的起始时间（出现忙碌或无法确认时重置，用于日志与状态判定）
let sleepUntilDoneChecking = false; // 防止探测耗时超过轮询间隔时并发重入
let sleepAutoSleepTimer = null; // 条件已满足，等待发起前的最终复核
let sleepIdleQueryWarned = false; // 空闲时长探测失败只记一次日志，恢复后重置
let sleepWatchPhase = 'idle'; // until-done 看门狗当前阶段：idle/busy/ended-waiting/unknown/sleeping/cooldown
let sleepActiveIdleMs = null; // 最近一次成功读取的用户空闲毫秒
let sleepActiveIdleAt = 0; // 读取到 sleepActiveIdleMs 的墙钟时间，用于把旧读数外推为当前值
let sleepUntilDoneCooldownUntil = 0; // 自动睡眠未生效后的重试冷却截止时间
let sleepPendingProbeTimer = null; // 已发起睡眠，等待唤醒校验（系统未真正挂起则判失败重试）
let sleepLastChange = null; // 最近一次由 daemon 发起的模式变化：{ type: 'auto-sleep' | 'fallback' | 'sleep-failed', reason, at }
let sleepKeepAwakeError = ''; // 保持唤醒进程启动失败或异常退出的原因，供界面提示
let sleepKeepAwakeRetryTimer = null; // 保持唤醒进程异常退出后的一次自动重启
let sleepKeepAwakeRetried = false; // 本轮模式设置内是否已用过自动重启，避免持续失败时反复拉起
// 渲染层每 3 秒同步状态，daemon 侧按较低频率独立探测；环境变量仅供测试与现场排障覆盖。
const SLEEP_UNTIL_DONE_POLL_MS = Math.max(1000, Number(process.env.WBS_SLEEP_UNTIL_DONE_POLL_MS) || 10000);
const SLEEP_UNTIL_DONE_UNKNOWN_LIMIT_MS = Math.max(1000, Number(process.env.WBS_SLEEP_UNTIL_DONE_UNKNOWN_LIMIT_MS) || 10 * 60 * 1000);
const sleepUntilDoneIdleEnvMs = Number(process.env.WBS_SLEEP_UNTIL_DONE_IDLE_MS);
const SLEEP_UNTIL_DONE_IDLE_MS = Number.isFinite(sleepUntilDoneIdleEnvMs) && sleepUntilDoneIdleEnvMs >= 0 ? sleepUntilDoneIdleEnvMs : 5 * 60 * 1000;
const SLEEP_IDLE_QUERY_TIMEOUT_MS = 5000;
const SLEEP_AUTO_SLEEP_RECHECK_MS = 500; // 条件满足后短暂等待再复核，缩小「刚好满足条件用户就操作」的临界竞态窗口
const SLEEP_WAKE_PROBE_DELAY_MS = 15000; // 发起睡眠后等待校验：进程挂起期间定时器暂停，唤醒后墙钟远大于计划延时说明确实睡过
const SLEEP_WAKE_PROBE_TOLERANCE_MS = 5000; // 超过计划延时这么多毫秒才触发，才认定系统真的挂起过
const SLEEP_RETRY_COOLDOWN_MS = 60 * 1000; // 自动睡眠未生效后等待重试，避免请求被挡时反复刷系统调用
const SLEEP_KEEP_AWAKE_RETRY_MS = 3000; // 保持唤醒进程异常退出后自动重启一次
function sleepStatusSnapshot(now) {
  const snap = { phase: sleepWatchPhase, idleMs: null, idleRemainingMs: null, unknownRemainingMs: null, cooldownRemainingMs: 0 };
  if (sleepWatchPhase === 'ended-waiting' && typeof sleepActiveIdleMs === 'number') {
    const aged = sleepActiveIdleMs + Math.max(0, now - sleepActiveIdleAt);
    snap.idleMs = aged;
    snap.idleRemainingMs = Math.max(0, SLEEP_UNTIL_DONE_IDLE_MS - aged);
  } else if (sleepWatchPhase === 'unknown' && sleepUntilDoneUnknownSince) {
    snap.unknownRemainingMs = Math.max(0, SLEEP_UNTIL_DONE_UNKNOWN_LIMIT_MS - (now - sleepUntilDoneUnknownSince));
  } else if (sleepWatchPhase === 'cooldown' && sleepUntilDoneCooldownUntil) {
    snap.cooldownRemainingMs = Math.max(0, sleepUntilDoneCooldownUntil - now);
  }
  return snap;
}
function normalizeSleepSettings(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const mode = raw.mode === 'keep' || raw.mode === 'until-done' ? raw.mode : 'allow';
  // 允许显示器休眠只在持续禁止休眠下生效；until-done / allow 一律关闭
  const displaySleep = mode === 'keep' && !!raw.displaySleep;
  return { mode, displaySleep };
}
function sleepModeFilePath() {
  return path.join(DATA_DIR, 'sleep-mode.json');
}
function readSleepModeSetting() {
  try {
    return normalizeSleepSettings(JSON.parse(fs.readFileSync(sleepModeFilePath(), 'utf8')));
  } catch (_) {
    return { mode: 'allow', displaySleep: false };
  }
}
function writeSleepModeSetting(mode, displaySleep) {
  const setting = normalizeSleepSettings({ mode, displaySleep });
  fs.writeFileSync(sleepModeFilePath(), JSON.stringify(setting, null, 2));
  return setting;
}
function stopCaffeinate() {
  if (sleepKeepAwakeRetryTimer) { clearTimeout(sleepKeepAwakeRetryTimer); sleepKeepAwakeRetryTimer = null; }
  sleepKeepAwakeError = '';
  if (IS_LINUX) {
    const c = sleepInhibit;
    sleepInhibit = null;
    // detached 子进程独占进程组；同时结束 inhibitor 和 sleep，避免遗留后台进程。
    if (c && c.pid) { try { process.kill(-c.pid, 'SIGTERM'); } catch (_) {} }
    return;
  }
  if (IS_WIN) {
    const c = sleepPowershell;
    sleepPowershell = null; // 先置 null 再 kill，避免 exit 回调把旧引用覆盖
    if (c) { try { c.kill(); } catch (_) {} }
    return;
  }
  const c = sleepCaffeinate;
  sleepCaffeinate = null; // 先置 null 再 kill，避免旧进程 exit 回调把新引用覆盖
  if (c) { try { c.kill(); } catch (_) {} }
  stopUserActivity(); // 同步停止防锁屏循环
}
// 停止防锁屏：清除续期定时器并杀掉 -u 进程（UserIsActive 断言随之释放）
function stopUserActivity() {
  if (sleepUserActivityTimer) { clearInterval(sleepUserActivityTimer); sleepUserActivityTimer = null; }
  const c = sleepUserActivity; sleepUserActivity = null;
  if (c) { try { c.kill(); } catch (_) {} }
}
// 防锁屏循环：持续声明「用户活跃」（caffeinate -u），等价 Amphetamine 的模拟用户活动机制，
// 系统认为用户一直在操作，屏保与空闲锁屏便不会触发；每 240s 重启一个 -t 300 的断言实现无间隙续期。
// 无需辅助功能权限（-u 走系统 IOKit 用户活动断言）。
