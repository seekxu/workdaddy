  if (req.method === 'POST' && p === '/api/credits') {
    return readBody(req).then(async (body) => {
      const uid = (body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      try {
        // 本地登录位若已出现同账号新链（用户重新登录宿主/共享登录位），先接回新凭据并解除旧拒绝，
        // 不要继续拿旧签名的拒绝记录把账号卡在「身份过期」。
        if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(uid);
        const file = accountBackupFile(uid);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '账号备份不存在' });
        const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
        const accountMeta = listAccountsWithRuntimeTokenCache().find(account => account.uid === uid);
        if (isAccountIdentityExpired(accountMeta) || (accountMeta && accountMeta.authRejected === true)) {
          const rejectedByServer = !!(accountMeta && accountMeta.authRejected === true);
          const body = rejectedByServer
            ? {
              ok: false, expired: true, authRejected: true, error: '账号凭据已被服务端吊销 请重新登录该账号',
              authRejectedReason: accountMeta.authRejectedReason || '', authRejectedAt: accountMeta.authRejectedAt || null,
            }
            : { ok: false, expired: true, error: '登录身份过期' };
          return json(res, 401, body);
        }
        const tk = wdCompatAuthToken(j.auth);
        if (!tk) return json(res, 400, { ok: false, error: '备份中无 accessToken' });
        const current = currentAccount();
        const shouldSyncUsage = !!(current && current.uid === uid);
        const usagePromise = shouldSyncUsage
          ? syncCurrentCreditUsage(uid, tk)
            .then((value) => ({ synced: true, value }))
            .catch((error) => {
              log('[credits-usage] 当前账号增量同步失败: ' + error.message);
              return { synced: false };
            })
          : Promise.resolve({ synced: false });
        // 401 = token 被官方注销：先强制续期一次再查，避免整条卡片一直「登录身份过期」。
        const r = await withAccountAuthRetry(uid, tk, (current) => fetchCredits(current, j.account));
        const usage = await usagePromise;
        const payload = {
          ok: true,
          uid,
          credits: r.credits,
          count: r.count,
          totalDosage: r.totalDosage,
          meterCredits: r.meterCredits,
          packageCredits: r.packageCredits,
          meterError: r.meterError,
          packageError: r.packageError,
          segments: r.segments,
          unlimited: !!r.unlimited,
          cycleResetTime: r.cycleResetTime || null,
        };
        // Cache failures must not turn a successful credit query into an error.
        try { accountCreditCache.set(uid, r); } catch (_) { log('[credits] 本地积分缓存写入失败'); }
        if (usage.synced) payload.todayUsage = usage.value;
        return json(res, 200, payload);
      } catch (e) {
        if (!(e && e.expired)) log(`[credits] 查询 ${uid} 积分失败: ${redactDiagnosticText(e && e.message || e, 160)}`);
        // token 被服务端拒绝（gateway HTML 401）：返回结构化 401，前端展示「登录身份过期」，不伪造积分
        if (e && e.expired) {
          if (typeof credentialRejectionPersisted === 'function' && credentialRejectionPersisted(uid)) {
            return json(res, 401, { ok: false, expired: true, authRejected: true, error: '账号凭据已被服务端吊销 请重新登录该账号' });
          }
          return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
        }
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  if (req.method === 'GET' && p === '/api/token-stats') {

    if (url.searchParams.get('cacheStatus') === '1') return json(res, 200, { ok: true, cacheReady: tokenStatsCacheReady(PROFILE.dataRoot, codeBuddyFiles ? {cacheFile:path.join(DATA_DIR,'token-stats-cache.json')} : {}) });
    const days = Math.max(1, Math.min(TOKEN_STATS_MAX_DAYS, Number(url.searchParams.get('days') || 7)));
    const accounts = listAccounts(DATA_DIR);
    // CodeDaddy history trees name their own owner, so its usage no longer
    // depends on the live session registry: conversations deleted in the client
    // keep their files, and history without a session record must not blank out
    // a day. Other clients keep resolving owners through the sessions table.
    const historyOptions = codeBuddyFiles ? codeBuddyFiles.tokenOptions({
      refresh: url.searchParams.get('refresh') === '1',
      excludeOwners: codeBuddyForeignOwnerIds(),
    }) : null;
    const owners = historyOptions ? Promise.resolve(historyOptions.sessionAccounts)
      : sqliteQuery('SELECT id, user_id FROM sessions WHERE deleted_at IS NULL;')
        .then((rows) => Object.fromEntries(rows.map((row) => [String(row.id || ''), String(row.user_id || '')]).filter((item) => item[0] && item[1])));
    // 归属时间段是 token 用量分账号的唯一历史证据：切号会改写 sessions.user_id，
    // 只有这里记下的「当时属于谁」还能把旧用量留在原账号。
    return Promise.all([owners, tokenOwnerPeriods(), tokenRequestOwners()])
      .then(([sessionAccounts, ownerPeriods, requestOwners]) => {
        const stats = scanTokenStatsCached(PROFILE.dataRoot, {
          ...(historyOptions || {}),
          ...(codeBuddyFiles ? {cacheFile:path.join(DATA_DIR,'token-stats-cache.json')} : {}),
          days,
          account: url.searchParams.get('account') || '',
          model: url.searchParams.get('model') || '',
          accountOptions: accounts,
          sessionAccounts,
          ownerPeriods,
          requestOwners,
          lineageOwners: tokenLineageOwners(),
        });
        return json(res, 200, { ok: true, stats, accounts: accounts.map((a) => ({ uid: a.uid, nickname: a.nickname || '', phone: a.phone || '' })) });
      })
      .catch((e) => {
      log('[token-stats] 统计失败: ' + e.message);
      const status = /日期范围|开始日期/.test(String(e && e.message)) ? 400 : 500;
      return json(res, status, { ok: false, error: e.message || '读取会话统计失败' });
      });
  }

  // 会话指标补子智能体 Token：宿主只把子智能体的积分并进主消息，
  // Token 与输出 Token 留在 projects/<...>/<sessionId>/subagents/*.jsonl。
  // 只读、失败返回空摘要，不打断面板。
  if (req.method === 'GET' && p === '/api/session-usage') {
    const conversationId = String(url.searchParams.get('conversationId') || '').trim();
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(conversationId)) {
      return json(res, 400, { ok: false, error: '会话标识无效' });
    }
    try {
      const subagents = readSessionSubagentUsage(PROFILE.dataRoot, conversationId);
      // 逐次 API 调用的真实用量与解码时长：渲染层 message.usage 只有「末次输入 + 输出累加」，
      // 没有每次调用的输入总量、调用次数与时长；这里从会话 JSONL 的 providerData 汇总。
      let requestUsage = null;
      try {
        requestUsage = readSessionRequestUsage(PROFILE.dataRoot, conversationId);
      } catch (e) {
        log('[session-usage] 读取请求级用量失败: ' + e.message);
      }
      return json(res, 200, { ok: true, conversationId, subagents, requestUsage });
    } catch (e) {
      log('[session-usage] 读取子智能体用量失败: ' + e.message);
      return json(res, 200, { ok: true, conversationId, subagents: { runs: [],
        total: { runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cacheRead: 0, credit: 0 } }, requestUsage: null });
    }
  }

  if (req.method === 'GET' && p === '/api/credit-stats') {
        try {
      const range = historyRange(url.searchParams.get('days') || 7);
      const accounts = listAccountsWithRuntimeTokenCache();
      const activeAccounts = accounts.filter(account => !isAccountIdentityExpired(account) && account.authRejected !== true);
      const uid = url.searchParams.get('account') || '';
      const selected = uid ? activeAccounts.filter(a => a.uid === uid) : activeAccounts;
      if (uid && !selected.length) return json(res, 400, { ok: false, error: '账号选择无效' });
      if (!selected.length) return json(res, 400, { ok: false, error: '没有可查询积分的有效账号' });
      creditHistorySync.start({ accounts: selected, days: range.days });
      return creditHistorySync.wait().then(result => json(res, 200, { ok: true, ...result,
        accounts: activeAccounts.map(a => ({ uid: a.uid, nickname: a.nickname || '' })) }));
    } catch (error) { return json(res, error.status || 400, { ok: false, error: error.message }); }
  }
  if (req.method === 'GET' && p === '/api/credit-stats/sync') {
    return json(res, 200, { ok: true, job: creditHistorySync.status() });
  }
  if (req.method === 'POST' && p === '/api/credit-stats') {
        return readBody(req).then((body) => {
      const range = historyRange(body && body.days !== undefined ? body.days : 7);
      const requested = body && body.uids;
      const accounts = listAccountsWithRuntimeTokenCache();
      if (requested !== undefined && (!Array.isArray(requested) || requested.some(uid =>
        typeof uid !== 'string' || !accounts.some(account => account.uid === uid)))) {
        return json(res, 400, { ok: false, error: '账号选择无效' });
      }
      const activeAccounts = accounts.filter(account => !isAccountIdentityExpired(account) && account.authRejected !== true);
      const selected = requested === undefined ? activeAccounts : activeAccounts.filter(account => requested.includes(account.uid));
      if (!selected.length) return json(res, 400, { ok: false, error: '请先选择账号' });
      return json(res, 202, { ok: true, job: creditHistorySync.start({ accounts: selected, days: range.days }),
        accounts: activeAccounts.map(a => ({ uid: a.uid, nickname: a.nickname || '' })) });
    }).catch(error => json(res, error.status || 400, { ok: false,
      error: error.status === 409 ? '另一个积分查询正在进行 请稍后重试' : '查询参数无效 请选择近 7 30 或 90 天' }));
  }

  // Read-only daily growth/reward/cat summary. Tokens and upstream payloads stay in the daemon.
  if (req.method === 'POST' && p === '/api/growth/daily-progress') {
    return readBody(req).then(async (body) => {
      if (PROFILE.capabilities.growthDaily !== true) return json(res, 400, { ok: false, error: '当前客户端不支持成长任务查询' });
      const accounts = listAccounts(DATA_DIR);
      const requested = body && body.uids;
      if (!Array.isArray(requested) || requested.length > 100 || requested.some((uid) => typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid))) {
        return json(res, 400, { ok: false, error: '账号选择无效' });
      }
      const wanted = new Set(requested);
      if (wanted.size !== requested.length || requested.some((uid) => !accounts.some((account) => account.uid === uid))) {
        return json(res, 400, { ok: false, error: '账号选择无效' });
      }
      const results = new Array(requested.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < requested.length) {
          const index = cursor++;
          const uid = requested[index];
          try {
            const [progress, streak] = await Promise.all([
              dailyProgressCache.get(uid, { force: body.force === true }),
              growthStreakCache.get(uid, { force: body.force === true }),
            ]);
            results[index] = { uid, ...progress, streak };
          }
          catch (error) {
            if (!(error && error.expired)) log(`[growth-daily] 查询 ${uid} 失败: ${String(error && error.message || error).slice(0, 160)}`);
            results[index] = { uid, status: 'unavailable', fetchedAt: Date.now() };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, requested.length) }, worker));
      return json(res, 200, { ok: true, results });
    });
  }

  // Read-only per-account continuous activity count; never creates a conversation or changes accounts.
  if (req.method === 'POST' && p === '/api/growth/streak') {
    return readBody(req).then(async (body) => {
      const uid = String(body && body.uid || '').trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      if (PROFILE.capabilities.growthDaily !== true) return json(res, 400, { ok: false, error: '当前客户端不支持成长活跃查询' });
      if (!fs.existsSync(accountBackupFile(uid))) return json(res, 404, { ok: false, error: '账号备份不存在' });
      const activityStreak = await growthStreakCache.get(uid);
      return json(res, 200, { ok: true, uid, activityStreak });
    });
  }

  // Claim one continuous-login tier reward with the account's own token. The
  // reward is granted to that account; the current login is never switched.
  if (req.method === 'POST' && p === '/api/growth/streak/claim') {
    return readBody(req).then(async (body) => {
      const uid = String(body && body.uid || '').trim();
      const tier = String(body && body.tier || '').trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      if (!/^(7d|14d|28d)$/.test(tier)) return json(res, 400, { ok: false, error: '连续登录奖励档位无效' });
      if (PROFILE.capabilities.growthDaily !== true) return json(res, 400, { ok: false, error: '当前客户端不支持成长计划奖励领取' });
      if (!fs.existsSync(accountBackupFile(uid))) return json(res, 404, { ok: false, error: '账号备份不存在' });
      let token = '';
      try {
        const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
        token = wdCompatAuthToken(j.auth);
      } catch (error) {
        log(`[growth] 读取 ${uid} 备份失败: ${redactDiagnosticText(error && error.message || error, 120)}`);
        return json(res, 500, { ok: false, error: '读取账号备份失败' });
      }
      if (!token) return json(res, 400, { ok: false, error: '备份中无 accessToken' });
      const refreshStreak = async () => {
        try { return await growthStreakCache.get(uid, { force: true }); }
        catch (_) { return null; }
      };
      try {
        const claim = await claimGrowthStreakReward(token, tier, {
          apiHost: typeof apiHostForToken === 'function' ? apiHostForToken(token, PROFILE.apiHost) : PROFILE.apiHost,
        });
        // Redeeming changes the tier status; refresh before the panel re-renders.
        const streak = await refreshStreak();
        log(`[growth] 账号 ${uid} 连续登录 ${tier} 奖励已领取`);
        return json(res, 200, { ok: true, uid, ...claim, streak });
      } catch (error) {
        // The official endpoint reports a repeat redeem as 409 duplicate; that is
        // a successful end state, so refresh the status and report it as claimed.
        if (error && error.duplicate) {
          const streak = await refreshStreak();
          const claimed = streak && streak.status === 'ready' && Array.isArray(streak.tiers) && streak.tiers.some(item => item.key === tier && item.status === 'claimed');
          if (!claimed) return json(res, 409, { ok: false, error: '领取状态未能确认 请刷新后重试' });
          log(`[growth] 账号 ${uid} 连续登录 ${tier} 奖励此前已领取`);
          return json(res, 200, { ok: true, uid, tier, alreadyClaimed: true, streak });
        }
        log(`[growth] 账号 ${uid} 领取连续登录 ${tier} 奖励失败: ${redactDiagnosticText(error && error.message || error, 160)}`);
        if (error && error.expired) return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
        return json(res, 500, { ok: false, uid, tier, error: error && error.message || '连续登录奖励领取失败' });
      }
    });
  }

  // 查询指定账号今日是否活跃（成长中心热力墙 is_active）
  if (req.method === 'POST' && p === '/api/growth/today-active') {
    return readBody(req).then(async (body) => {
      const uid = (body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      if (PROFILE.capabilities.growthDaily !== true) return json(res, 400, { ok: false, error: '当前客户端不支持成长活跃查询' });
      if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(uid);
      if (credentialRejectionKnown(uid)) {
        return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
      }
      try {
        const file = accountBackupFile(uid);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '账号备份不存在' });
        const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
        const tk = wdCompatAuthToken(j.auth);
        if (!tk) return json(res, 400, { ok: false, error: '备份中无 accessToken' });
        const today = await withAccountAuthRetry(uid, tk, (current) => fetchGrowthTodayActive(current, {
          apiHost: typeof apiHostForToken === 'function' ? apiHostForToken(current, PROFILE.apiHost) : PROFILE.apiHost,
        }));
        return json(res, 200, { ok: true, uid, ...today });
      } catch (e) {
        if (e && e.expired) return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
        log(`[growth] 查询 ${uid} 今日活跃失败: ${e.message}`);
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 导出账号：密码必填；v3 使用 gzip + AES-GCM，密码只在本次请求内存在。
  // mode=migration 导出含登录凭据的账号备份（默认，用于换电脑或重装）；
  // mode=settings 导出账号备注与通用设置，不含任何令牌，可放心导入多台设备。
  if (req.method === 'POST' && p === '/api/accounts/export') {
    return readBody(req).then((body) => {
      try {
        const enteredPassword = body && typeof body.password === 'string' ? body.password : '';
        const password = requiredPassword(enteredPassword);
        const mode = body && body.mode === 'settings' ? 'settings' : 'migration';
        let selectedUids = null;
        if (body && body.uids !== undefined) {
          if (!Array.isArray(body.uids)) return json(res, 400, { ok: false, error: '账号选择必须是数组' });
          if (body.uids.length > 500) return json(res, 400, { ok: false, error: '选择的账号过多' });
          selectedUids = new Set(body.uids.map((uid) => String(uid || '').trim()).filter(Boolean));
          if (!selectedUids.size) return json(res, 400, { ok: false, error: '请至少选择一个账号' });
        }
        const accounts = listAccounts(DATA_DIR).filter((account) => !selectedUids || selectedUids.has(String(account.uid)));
        if (mode === 'settings') {
          const notes = accounts.map((account) => ({
            uid: String(account.uid),
            note: typeof account.note === 'string' ? account.note : '',
          }));
          if (!notes.length) return json(res, 200, { ok: false, error: '没有可导出的账号与设置' });
          const readNumberSetting = (name, field, fallback) => {
            try {
              const file = path.join(DATA_DIR, name);
              if (!fs.existsSync(file)) return fallback;
              const value = Number(JSON.parse(fs.readFileSync(file, 'utf8'))[field]);
              return Number.isFinite(value) ? value : fallback;
            } catch (_) { return fallback; }
          };
          let tokenRefreshAdvanceDays = 7;
          try { tokenRefreshAdvanceDays = readTokenRefreshSettings(sharedDataDir()).advanceDays; } catch (_) {}
          const accountOrder = {
            mode: getAccountOrder(DATA_DIR).mode,
            uids: accounts.slice().sort((left, right) => {
              const a = Number(left.sort) > 0 ? Number(left.sort) : Number.MAX_SAFE_INTEGER;
              const b = Number(right.sort) > 0 ? Number(right.sort) : Number.MAX_SAFE_INTEGER;
              return a === b ? 0 : a - b;
            }).map((account) => String(account.uid)),
          };
          let primaryUid = '';
          try { if (typeof primaryAccountStore !== 'undefined' && primaryAccountStore) primaryUid = primaryAccountStore.get(); } catch (_) {}
          let checkinAutomationEnabled = false;
          try {
            if (typeof readCurrentAutomations === 'function' && typeof stepsContainCheckin === 'function') {
              // 与导入对称：只认程序安装的内置签到任务，用户自建签到任务不算进这个开关。
              const markers = typeof readBuiltinAutomationMarkers === 'function' ? readBuiltinAutomationMarkers() : {};
              const managed = new Set(Object.keys(markers || {}).filter((id) => {
                const marker = markers[id];
                return marker === true || !!(marker && marker.managed === true);
              }));
              checkinAutomationEnabled = readCurrentAutomations().some((task) => task && task.enabled && managed.has(String(task.id || '')) && stepsContainCheckin(task.steps));
            }
          } catch (_) {}
          let sharedPoolEnabled = false;
          try {
            if (PROFILE.capabilities && PROFILE.capabilities.sharedPool && typeof readSharedSessionPool === 'function') {
              sharedPoolEnabled = readSharedSessionPool(DATA_DIR).enabled === true;
            }
          } catch (_) {}
          let themeId = '';
          try {
            const themeFile = path.join(DATA_DIR, 'current-theme.json');
            if (fs.existsSync(themeFile)) {
              const saved = JSON.parse(fs.readFileSync(themeFile, 'utf8')).id;
              if (typeof saved === 'string' && saved) {
                const known = typeof isKnownThemeId === 'function' ? isKnownThemeId(saved)
                  : (typeof getTheme === 'function' ? !!getTheme(saved) : false);
                if (known) themeId = typeof normalizeThemeId === 'function' ? normalizeThemeId(saved) : saved;
              }
            }
          } catch (_) {}
          const settings = {
            tokenRefreshAdvanceDays,
            backgroundMaskOpacity: readNumberSetting('mask.json', 'opacity', 0.1),
            backgroundBlur: readNumberSetting('background-blur.json', 'blur', 0),
            accountOrder,
            checkinAutomationEnabled,
            sharedPoolEnabled,
          };
          if (primaryUid) settings.primaryUid = primaryUid;
          if (themeId) settings.themeId = themeId;
          // 导出设置可选附带自建自动化任务：沿用任务定义格式，去掉运行时字段与内置任务，不含账号凭据。
          const includeAutomations = !!(body && body.includeAutomations === true);
          let automationDefinitions = [];
          if (includeAutomations && typeof exportDefinitions === 'function') {
            try {
              const allTasks = typeof readAutomations === 'function' ? readAutomations(DATA_DIR)
                : (typeof readCurrentAutomations === 'function' ? readCurrentAutomations() : []);
              const markers = typeof readBuiltinAutomationMarkers === 'function' ? readBuiltinAutomationMarkers() : {};
              const builtinIds = new Set(Object.keys(markers || {}).filter((id) => {
                const marker = markers[id];
                return marker === true || !!(marker && marker.managed === true);
              }));
              automationDefinitions = exportDefinitions(allTasks, { excludeIds: builtinIds }).tasks;
            } catch (_) { automationDefinitions = []; }
          }
          const payload = {
            exportType: 'WorkDaddy-account-settings',
            version: 1,
            notes,
            preferences: normalizeSyncPreferences(body && body.preferences),
            settings,
          };
          if (includeAutomations) payload.automations = automationDefinitions;
          const envelope = createEncryptedExport('account-settings', payload, password);
          const filename = 'WorkDaddy-账号设置-' + new Date().toISOString().slice(0, 10) + '.json';
          log(`[export] 导出 ${notes.length} 个账号设置${includeAutomations ? ` 含 ${automationDefinitions.length} 个自动化任务` : ''} -> ${filename}`);
          return json(res, 200, { ok: true, filename, content: envelope, count: notes.length, mode: 'settings', automations: automationDefinitions.length });
        }
        const items = [];
        for (const a of accounts) {
          const file = backupPath(DATA_DIR, a.uid);
          if (!fs.existsSync(file)) continue;
          try {
            const raw = fs.readFileSync(file, 'utf8');
            JSON.parse(raw); // 跳过损坏备份
            items.push({ uid: a.uid, info: raw });
          } catch (_) { /* 跳过 */ }
        }
        if (!items.length) return json(res, 200, { ok: false, error: '没有可导出的账号备份' });
        const payload = { exportType: 'WorkDaddy-accounts', version: 2, migration: true, accounts: items };
        const envelope = createEncryptedExport('accounts', payload, password);
        const filename = 'WorkDaddy-账号导出-' + new Date().toISOString().slice(0, 10) + '.json';
        log(`[export] 导出 ${items.length} 个账号 -> ${filename}`);
        return json(res, 200, { ok: true, filename, content: envelope, count: items.length, mode: 'migration' });
      } catch (e) {
        log(`[export] 导出失败: ${e.message}`);
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 导入账号：v3/v2 必须输入密码；历史 v1 文件密码可留空（默认 workdaddy）
  if (req.method === 'POST' && p === '/api/accounts/import') {
    return readBody(req).then(async (body) => {
      let releaseAccountSwitch = null;
      const ensureAccountSwitchLock = async () => {
        if (!releaseAccountSwitch && typeof assertAccountSwitchIdle === 'function') releaseAccountSwitch = await assertAccountSwitchIdle();
      };
      try {
        // 只有「设置导出」的预览是只读不落盘的；正式导入与其它类型文件（迁移导出、明文 JSON）
        // 会改账号备份凭据，必须与切号互斥并等待在途刷新落盘，不能靠 preview 标志绕过。
        const previewOnly = !!(body && typeof body === 'object' && body.preview === true);
        if (!previewOnly) await ensureAccountSwitchLock();
        let text = '';
        if (typeof body === 'string') text = body;
        else if (body && typeof body.content === 'string') text = body.content;
        else if (body && typeof body.data === 'string') text = body.data;
        if (!text) throw new Error('未读取到有效内容 请选择导出文件');
        let envelope;
        try { envelope = JSON.parse(text); } catch (_) { throw new Error('文件不是有效的导出 JSON'); }
        const plainJson = body && body.format === 'plain-json';
        const settleImportedAccount = (uid, credentialChanged) => {
          try { if (typeof backupAuthRuntimeCache !== 'undefined' && backupAuthRuntimeCache.delete) backupAuthRuntimeCache.delete(uid); } catch (_) {}
          try {
            // 只有新凭据确实不同才清拒绝（含旧版本无指纹记录的兼容判断）；把同一份死链
            // 导出再导入仍保持需重新登录，避免重放已吊销的 refresh token。
            if (typeof credentialRejectionPersisted === 'function') {
              const stillRejected = credentialRejectionPersisted(uid);
              if ((credentialChanged === true || !stillRejected) && typeof clearTokenRejected === 'function') clearTokenRejected(uid);
            } else if (typeof clearTokenRejected === 'function') {
              clearTokenRejected(uid);
            }
          } catch (_) {}
          try { if (typeof notifyAccountsUpdated === 'function') notifyAccountsUpdated(); } catch (_) {}
        };
        /** 返回与本产品任一本地登录位（宿主/原生、官方 CLI、扩展共享登录文件）冲突的
         *  持有点；用于阻止导入与正在使用的链不一致的凭据。 */
        const findConflictingLocalCredential = (uid, incomingAuth) => {
          try {
            const holder = liveAccountHolder(uid);
            if (holder && holder.session && holder.session.auth && typeof sameSessionCredential === 'function'
              && !sameSessionCredential(holder.session.auth, incomingAuth)) return holder.file || 'live';
          } catch (_) {}
          // liveAccountHolder 只认仍有效未过期的会话；宿主文件里的凭据即使过期/解不开，
          // 只要账号 uid 一致就说明宿主正占着这个账号，导入不同链同样会与宿主抢跑。
          try {
            const host = typeof localHostLoginForUid === 'function' ? localHostLoginForUid(uid) : null;
            if (host) {
              if (host.unreadable || !host.auth) return host.file || 'host';
              if (typeof sameSessionCredential !== 'function' || !sameSessionCredential(host.auth, incomingAuth)) {
                return host.file || 'host';
              }
            }
          } catch (_) {}
          if (PROFILE && PROFILE.kind === 'codebuddy') {
            try {
              const cli = typeof readCodeBuddyCliAuthSession === 'function' ? readCodeBuddyCliAuthSession() : null;
              if (cli && cli.session && cli.session.account && accountIdentity(cli.session.account) === String(uid)
                && cli.session.auth && typeof sameSessionCredential === 'function'
                && !sameSessionCredential(cli.session.auth, incomingAuth)) return cli.file || 'cli';
            } catch (_) {}
            try {
              const shared = typeof readCodeBuddyOfficialSharedAuth === 'function' ? readCodeBuddyOfficialSharedAuth() : null;
              if (shared && shared.session && shared.session.account && accountIdentity(shared.session.account) === String(uid)
                && shared.session.auth && typeof sameSessionCredential === 'function'
                && !sameSessionCredential(shared.session.auth, incomingAuth)) return shared.file || 'shared';
            } catch (_) {}
          }
          return '';
        };
        if (plainJson) {
          if (previewOnly) await ensureAccountSwitchLock();
          const candidates = Array.isArray(envelope) ? envelope : (Array.isArray(envelope.accounts) ? envelope.accounts : [envelope]);
          if (!candidates.length) throw new Error('JSON 中没有账号数据');
          ensureDirs(DATA_DIR);
          const imported = [];
          let skippedLiveAccounts = 0;
          for (const candidate of candidates) {
            const normalizedImport = normalizeAccountImportJson(candidate);
            if (!normalizedImport) continue;
            const { normalized, authRecord } = normalizedImport;
            // accountId 可能来自 JSON 里的 rawUid/enterprise 字段，不能直接拼进备份路径。
            const uid = String(authRecord.accountId || '').trim();
            if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
              log('[import] 拒绝账号标识无效的条目');
              return json(res, 400, { ok: false, error: '账号标识无效' });
            }
            // 任意本地登录位正在持有的同账号只接受同链导入：导入旧链/死链到备份后，
            // 后台查询/刷新会与宿主/CLI 正在使用的链抢跑触发吊销。
            if (findConflictingLocalCredential(uid, normalized.auth)) {
              skippedLiveAccounts += 1;
              log(`[import] 跳过当前正在使用的账号 ${uid}: 导入凭据与本地登录链不同 请先假退出或切到其它账号再导入`);
              continue;
            }
            try {
              if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes && typeof accountTokenRefreshes.get === 'function') {
                const pendingRefresh = accountTokenRefreshes.get(uid);
                if (pendingRefresh) await pendingRefresh;
              }
            } catch (_) {}
            migrateAccountIdentities(DATA_DIR);
            const dest = backupPath(DATA_DIR, uid);
            const incomingKey = typeof accountCredentialKeyFromAuth === 'function'
              ? accountCredentialKeyFromAuth(normalized.auth || {}) : '';
            let previousKey = '';
            try {
              previousKey = fs.existsSync(dest) && typeof accountBackupCredentialKey === 'function'
                ? accountBackupCredentialKey(dest) : '';
            } catch (_) {}
            const credentialChanged = !!(incomingKey && (!previousKey || incomingKey !== previousKey));
            const tmp = dest + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(normalized), { mode: 0o600 });
            fs.renameSync(tmp, dest);
            try { fs.chmodSync(dest, 0o600); } catch (_) {}
            updateMeta(DATA_DIR, {
              ...authRecord,
              nickname: wdCompatText(normalized.account.nickname),
              uin: typeof normalized.account.uin === 'string' || typeof normalized.account.uin === 'number' ? normalized.account.uin : '',
              phone: wdCompatText(normalized.account.phoneNumber),
            });
            settleImportedAccount(uid, credentialChanged);
            imported.push(uid);
          }
          if (!imported.length) {
            throw new Error(skippedLiveAccounts
              ? '当前登录账号不能被不同凭据覆盖 请先假退出或切换账号后再导入'
              : '没有找到符合格式的账号 请先让 WorkBuddy 整理 JSON');
          }
          invalidateCurrentAccountCache();
          log(`[import] JSON 导入 ${imported.length}/${candidates.length} 个账号`);
          return json(res, 200, { ok: true, imported, count: imported.length });
        }
        if (!envelope || envelope.wbsExport !== 'WorkDaddy') throw new Error('不是 WorkDaddy 的账号导出文件');
        const enteredPassword = body && typeof body.password === 'string' ? body.password : '';
        const password = enteredPassword.trim() ? enteredPassword : '';
        if (password.length > 1024) throw new Error('密码不能超过 1024 个字符');
        const exportKind = envelope.exportType === 'account-settings' ? 'account-settings' : 'accounts';
        let payload;
        if (Number(envelope.version) >= 2) {
          payload = openEncryptedExport(text, exportKind, password, PROFILE.id);
        } else {
          if (exportKind !== 'accounts') throw new Error('导出文件版本不受支持');
          payload = JSON.parse(decryptLegacyExport(envelope.data, password || EXPORT_PASSPHRASE));
        }
        // 设置导出：合并账号备注并恢复通用设置，不写任何登录凭据，也不创建新账号。
        if (payload && payload.exportType === 'WorkDaddy-account-settings') {
          const notes = Array.isArray(payload.notes) ? payload.notes : [];
          if (!notes.length) throw new Error('导入文件中没有账号与设置');
          const incoming = payload.settings && typeof payload.settings === 'object' ? payload.settings : {};
          const incomingAutomations = Array.isArray(payload.automations) ? payload.automations : [];
          const clampUnit = (value) => Math.min(1, Math.max(0, value));
          const advanceDays = Number(incoming.tokenRefreshAdvanceDays);
          const advanceDaysValid = [3, 7, 14].includes(advanceDays);
          const maskOpacity = Number(incoming.backgroundMaskOpacity);
          const maskValid = incoming.backgroundMaskOpacity !== null && incoming.backgroundMaskOpacity !== undefined
            && incoming.backgroundMaskOpacity !== '' && Number.isFinite(maskOpacity);
          const blurStrength = Number(incoming.backgroundBlur);
          const blurValid = incoming.backgroundBlur !== null && incoming.backgroundBlur !== undefined
            && incoming.backgroundBlur !== '' && Number.isFinite(blurStrength);
          const orderInput = incoming.accountOrder;
          const orderValid = !!(orderInput && typeof orderInput === 'object'
            && ['expiry', 'fixed'].includes(orderInput.mode) && Array.isArray(orderInput.uids));
          const incomingPrimary = typeof incoming.primaryUid === 'string' ? incoming.primaryUid.trim() : '';
          const primaryValid = !!incomingPrimary && /^[A-Za-z0-9_-]{1,128}$/.test(incomingPrimary)
            && typeof primaryAccountStore !== 'undefined' && primaryAccountStore && typeof primaryAccountStore.set === 'function';
          const checkinValid = typeof incoming.checkinAutomationEnabled === 'boolean' && typeof setCheckinAutomationEnabled === 'function';
          const sharedPoolValid = typeof incoming.sharedPoolEnabled === 'boolean'
            && PROFILE.capabilities && PROFILE.capabilities.sharedPool
            && typeof readSharedSessionPool === 'function' && typeof writeSharedSessionPool === 'function';
          const incomingThemeRaw = typeof incoming.themeId === 'string' ? incoming.themeId.trim() : '';
          const incomingTheme = incomingThemeRaw
            ? (typeof normalizeThemeId === 'function' ? normalizeThemeId(incomingThemeRaw) : incomingThemeRaw)
            : '';
          const incomingThemeKnown = !!incomingTheme && (typeof isKnownThemeId === 'function' ? isKnownThemeId(incomingTheme)
            : (typeof getTheme === 'function' ? !!getTheme(incomingTheme) : false));
          const themeValid = !!incomingTheme && /^[A-Za-z0-9_-]{1,64}$/.test(incomingTheme) && incomingThemeKnown;
          // 预览：只解密并计算差异，不写备注、设置或任务；确认后前端再发正式导入。
          if (body && typeof body === 'object' && body.preview === true) {
            const preview = applyAccountNotes(DATA_DIR, notes, { dryRun: true });
            if (!preview.applied.length && !preview.skipped) throw new Error('导入文件中没有有效的账号与设置');
            const countAction = (action) => preview.details.filter((item) => item.action === action).length;
            const settingsPlan = [];
            if (advanceDaysValid) settingsPlan.push({ key: 'tokenRefreshAdvanceDays', value: advanceDays });
            if (maskValid) settingsPlan.push({ key: 'backgroundMaskOpacity', value: clampUnit(maskOpacity) });
            if (blurValid) settingsPlan.push({ key: 'backgroundBlur', value: clampUnit(blurStrength) });
            if (orderValid) settingsPlan.push({ key: 'accountOrder', value: { mode: orderInput.mode, count: orderInput.uids.length } });
            if (primaryValid) settingsPlan.push({ key: 'primaryUid', value: incomingPrimary, pending: !fs.existsSync(backupPath(DATA_DIR, incomingPrimary)) });
            if (checkinValid) settingsPlan.push({ key: 'checkinAutomationEnabled', value: incoming.checkinAutomationEnabled });
            if (sharedPoolValid) {
              let poolEnabled = false;
              try { poolEnabled = readSharedSessionPool(DATA_DIR).enabled === true; } catch (_) {}
              settingsPlan.push({ key: 'sharedPoolEnabled', value: incoming.sharedPoolEnabled, manual: incoming.sharedPoolEnabled === true && !poolEnabled });
            }
            if (themeValid) settingsPlan.push({ key: 'themeId', value: incomingTheme });
            if (incomingAutomations.length) settingsPlan.push({ key: 'automations', value: { count: Math.min(incomingAutomations.length, 200) } });
            return json(res, 200, {
              ok: true,
              mode: 'settings',
              preview: true,
              notes: {
                total: notes.length,
                applied: preview.applied.length,
                create: countAction('create'),
                overwrite: countAction('overwrite'),
                unchanged: countAction('unchanged'),
                pending: preview.pending,
                skipped: preview.skipped,
                conflicts: countAction('overwrite'),
                details: preview.details,
              },
              settingsPlan,
              preferences: normalizeSyncPreferences(payload.preferences),
            });
          }
          const keepLocal = !!(body && typeof body === 'object' && body.notePolicy === 'keep-local');
          const result = applyAccountNotes(DATA_DIR, notes, { keepLocal });
          if (!result.applied.length && !result.skipped && !result.kept.length) throw new Error('导入文件中没有有效的账号与设置');
          let settingsApplied = 0;
          const settingResults = [];
          const recordSetting = (key, ok, error, extra) => {
            if (ok) { settingResults.push(Object.assign({ key, ok: true }, extra || {})); return; }
            const message = String(error && error.message || error || '未知原因').slice(0, 160);
            settingResults.push({ key, ok: false, error: message });
            log(`[import] 设置写入失败 ${key}: ${message}`);
          };
          if (advanceDaysValid) {
            try { setTokenRefreshSettings(sharedDataDir(), { advanceDays }); settingsApplied += 1; recordSetting('tokenRefreshAdvanceDays', true); }
            catch (error) { recordSetting('tokenRefreshAdvanceDays', false, error); }
          }
          if (maskValid) {
            try {
              replaceFileWithRetry(path.join(DATA_DIR, 'mask.json'), JSON.stringify({ opacity: clampUnit(maskOpacity) }, null, 2), 0o600);
              settingsApplied += 1;
              recordSetting('backgroundMaskOpacity', true);
            } catch (error) { recordSetting('backgroundMaskOpacity', false, error); }
          }
          if (blurValid) {
            try {
              replaceFileWithRetry(path.join(DATA_DIR, 'background-blur.json'), JSON.stringify({ blur: clampUnit(blurStrength) }, null, 2), 0o600);
              settingsApplied += 1;
              recordSetting('backgroundBlur', true);
            } catch (error) { recordSetting('backgroundBlur', false, error); }
          }
          let accountOrderApplied = false;
          let accountOrderPending = 0;
          if (orderValid && typeof applyImportedAccountOrder === 'function') {
            try {
              const orderResult = applyImportedAccountOrder(DATA_DIR, orderInput);
              if (orderResult && orderResult.applied) {
                accountOrderApplied = true;
                accountOrderPending = Number(orderResult.pending) || 0;
                settingsApplied += 1;
                recordSetting('accountOrder', true);
              } else {
                recordSetting('accountOrder', false, '账号排序格式无效');
              }
            } catch (error) { recordSetting('accountOrder', false, error); }
          }
          let primaryApplied = false;
          let primaryPending = false;
          if (primaryValid) {
            try {
              if (fs.existsSync(backupPath(DATA_DIR, incomingPrimary))) {
                primaryAccountStore.set(incomingPrimary);
                primaryApplied = true;
              } else {
                primaryAccountStore.set(incomingPrimary, { allowPending: true });
                primaryPending = true;
              }
              settingsApplied += 1;
              recordSetting('primaryUid', true);
            } catch (error) { recordSetting('primaryUid', false, error); }
          }
          let checkinApplied = false;
          if (checkinValid) {
            try {
              const checkinResult = setCheckinAutomationEnabled(DATA_DIR, incoming.checkinAutomationEnabled);
              if (checkinResult && checkinResult.applied) {
                checkinApplied = true;
                settingsApplied += 1;
                recordSetting('checkinAutomationEnabled', true);
                if (typeof invalidateAutomationsCache === 'function') invalidateAutomationsCache();
                if (typeof wakeAutomationScheduler === 'function') wakeAutomationScheduler();
              } else if (checkinResult && checkinResult.skipped) {
                // 本机没有内置签到任务（不支持签到的产品 / 未安装内置任务）：按已跳过处理，不算失败。
                recordSetting('checkinAutomationEnabled', true, null, { skipped: true });
              } else {
                recordSetting('checkinAutomationEnabled', false, (checkinResult && checkinResult.reason) || '没有可切换的签到任务');
              }
            } catch (error) { recordSetting('checkinAutomationEnabled', false, error); }
          }
          let sharedPoolDisabled = false;
          let sharedPoolNeedsManual = false;
          if (sharedPoolValid) {
            try {
              const pool = readSharedSessionPool(DATA_DIR);
              if (incoming.sharedPoolEnabled === false && pool.enabled) {
                // 关闭只改开关不动会话数据；与正常关闭接口共用同一把并发锁，避免与在途开启/去重/恢复抢写。
                const releasePoolOperation = typeof acquireSharedPoolOperation === 'function' ? acquireSharedPoolOperation('disable') : null;
                try {
                  writeSharedSessionPool(DATA_DIR, { enabled: false, disabledAt: Date.now() });
                } finally {
                  if (releasePoolOperation) releasePoolOperation();
                }
                sharedPoolDisabled = true;
                settingsApplied += 1;
                recordSetting('sharedPoolEnabled', true);
                log('[shared-pool] 设置导入已关闭共享会话池 会话数据未改动');
              } else if (incoming.sharedPoolEnabled === true && !pool.enabled) {
                sharedPoolNeedsManual = true;
              } else {
                recordSetting('sharedPoolEnabled', true);
              }
            } catch (error) { recordSetting('sharedPoolEnabled', false, error); }
          }
          let themeApplied = false;
          if (themeValid) {
            try {
              replaceFileWithRetry(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id: incomingTheme, at: new Date().toISOString() }, null, 2), 0o600);
              themeApplied = true;
              settingsApplied += 1;
              recordSetting('themeId', true);
              if (typeof applyThemeByCdp === 'function') Promise.resolve(applyThemeByCdp(incomingTheme)).catch(() => {});
            } catch (error) { recordSetting('themeId', false, error); }
          }
          let automationsImported = 0;
          let automationsSkipped = 0;
          let automationsInvalid = 0;
          let automationsLimit = 0;
          if (incomingAutomations.length && typeof importDefinitions === 'function') {
            try {
              const markers = typeof readBuiltinAutomationMarkers === 'function' ? readBuiltinAutomationMarkers() : {};
              const builtinIds = new Set(Object.keys(markers || {}).filter((id) => {
                const marker = markers[id];
                return marker === true || !!(marker && marker.managed === true);
              }));
              const merged = importDefinitions(DATA_DIR, incomingAutomations, { profileId: PROFILE.id, excludeIds: builtinIds });
              automationsImported = merged.imported;
              automationsSkipped = merged.skippedExisting;
              automationsInvalid = merged.skippedInvalid;
              automationsLimit = merged.skippedLimit;
              recordSetting('automations', true);
              if (automationsImported > 0) {
                if (typeof invalidateAutomationsCache === 'function') invalidateAutomationsCache();
                if (typeof wakeAutomationScheduler === 'function') wakeAutomationScheduler();
              }
            } catch (error) { recordSetting('automations', false, error); }
          }
          // 让蒙版与毛玻璃在当前主题下尽快生效；主题重应用失败不阻塞导入结果。
          if (!themeApplied) {
            try {
              const themeFile = path.join(DATA_DIR, 'current-theme.json');
              const cur = fs.existsSync(themeFile) ? JSON.parse(fs.readFileSync(themeFile, 'utf8')).id : '';
              if (cur && cur !== 'default' && typeof applyThemeByCdp === 'function') {
                Promise.resolve(applyThemeByCdp(cur)).catch(() => {});
              }
            } catch (_) {}
          }
          invalidateCurrentAccountCache();
          try { if (typeof notifyAccountsUpdated === 'function') notifyAccountsUpdated(); } catch (_) {}
          const pendingNotes = Number(result.pending) || 0;
          const keptNotes = Array.isArray(result.kept) ? result.kept.length : 0;
          const settingFailures = settingResults.filter((item) => item.ok === false);
          log(`[import] 应用 ${result.applied.length} 个账号备注 保留本机 ${keptNotes} 个 与 ${settingsApplied} 项设置 失败 ${settingFailures.length} 项 跳过 ${result.skipped} 个本机没有的账号 待匹配 ${pendingNotes} 个 导入任务 ${automationsImported} 个`);
          return json(res, 200, {
            ok: true,
            mode: 'settings',
            imported: result.applied,
            count: result.applied.length,
            skipped: result.skipped,
            pending: pendingNotes,
            kept: keptNotes,
            settingsApplied,
            settingResults,
            settingFailures,
            accountOrderApplied,
            accountOrderPending,
            primaryApplied,
            primaryPending,
            checkinApplied,
            sharedPoolDisabled,
            sharedPoolNeedsManual,
            themeApplied,
            automationsImported,
            automationsSkipped,
            automationsInvalid,
            automationsLimit,
            preferences: normalizeSyncPreferences(payload.preferences),
          });
        }
        // 非设置导出不支持预览：即使带了 preview 标志也要先拿切号互斥再写入凭据。
        if (previewOnly) await ensureAccountSwitchLock();
        const list = Array.isArray(payload && payload.accounts) ? payload.accounts : [];
        if (!list.length) throw new Error('导入文件中没有账号数据');
        ensureDirs(DATA_DIR);
        const imported = [];
        let stale = 0;
        let skippedLiveAccounts = 0;
        for (const item of list) {
          const suppliedUid = String(item && item.uid || '').trim();
          const info = item && item.info;
          // 导出文件属于用户输入；UID 只能是账号文件名的一段，禁止路径分隔符和
          // 特殊目录名，避免导入请求把认证内容写到 accounts 目录之外。
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(suppliedUid) || typeof info !== 'string') continue;
          let j;
          try { j = JSON.parse(info); } catch (_) { continue; }
          const acct = j.account || (Array.isArray(j.accounts) && j.accounts[0]);
          if (!acct || !acct.uid) continue;
          const authRecord = parseAuthJson(j);
          if (!authRecord || (suppliedUid !== authRecord.uid && suppliedUid !== authRecord.accountId)) continue;
          // suppliedUid 已校验，但 accountId 由 accountIdentity(rawUid) 推导，可被 JSON 里的
          // rawUid 带到 accounts 目录之外；写入前必须再校验一次。
          const uid = String(authRecord.accountId || '').trim();
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) continue;
          // 任何本地登录位正在持有的同账号只接受同链导入：导入旧链/死链到备份后，
          // 后台查询/刷新会与宿主/CLI 正在使用的链抢跑触发吊销。
          if (findConflictingLocalCredential(uid, j.auth)) {
            skippedLiveAccounts += 1;
            log(`[import] 跳过当前正在使用的账号 ${uid}: 导入凭据与本地登录链不同 请先假退出或切到其它账号再导入`);
            continue;
          }
          try {
            if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes && typeof accountTokenRefreshes.get === 'function') {
              const pendingRefresh = accountTokenRefreshes.get(uid);
              if (pendingRefresh) await pendingRefresh;
            }
          } catch (_) {}
          // 旧导出里的登录态可能已过期（导出后旧设备又刷新过）：导入后需要提示重新登录。
          const authState = j.auth && typeof j.auth === 'object' ? j.auth : {};
          const toMs = (value) => {
            const n = Number(value);
            if (!Number.isFinite(n) || n <= 0) return 0;
            return n < 1e11 ? n * 1000 : n;
          };
          const now = Date.now();
          const expiresAt = toMs(authState.expiresAt ?? authState.expires_at);
          const refreshExpiresAt = toMs(authState.refreshExpiresAt ?? authState.refresh_expires_at);
          if ((expiresAt > 0 && expiresAt <= now) || (refreshExpiresAt > 0 && refreshExpiresAt <= now)) stale += 1;
          migrateAccountIdentities(DATA_DIR);
          const dest = backupPath(DATA_DIR, uid);
          const incomingKey = typeof accountCredentialKeyFromAuth === 'function'
            ? accountCredentialKeyFromAuth(j.auth && typeof j.auth === 'object' ? j.auth : {}) : '';
          let previousKey = '';
          try {
            previousKey = fs.existsSync(dest) && typeof accountBackupCredentialKey === 'function'
              ? accountBackupCredentialKey(dest) : '';
          } catch (_) {}
          const credentialChanged = !!(incomingKey && (!previousKey || incomingKey !== previousKey));
          const tmp = dest + '.tmp';
          fs.writeFileSync(tmp, info, { mode: 0o600 });
          fs.renameSync(tmp, dest);
          try { fs.chmodSync(dest, 0o600); } catch (_) {}
          updateMeta(DATA_DIR, {
            ...authRecord,
            nickname: wdCompatText(acct.nickname),
            uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '',
            phone: wdCompatText(acct.phoneNumber),
          });
          settleImportedAccount(uid, credentialChanged);
          imported.push(uid);
        }
        if (!imported.length && skippedLiveAccounts > 0) {
          // 全是活动账号的不同链导入：给出明确原因，不能谎报「没有账号数据」。
          throw new Error('当前登录账号不能被不同凭据覆盖 请先假退出或切换账号后再导入');
        }
        log(`[import] 成功导入 ${imported.length}/${list.length} 个账号${stale ? ` 其中 ${stale} 个登录态已过期` : ''}`);
        invalidateCurrentAccountCache();
        return json(res, 200, { ok: true, imported, count: imported.length, stale, migration: payload.migration === true });
      } catch (e) {
        log(`[import] 导入失败: ${e.message}`);
        return json(res, 200, { ok: false, error: e.message });
      } finally {
        if (releaseAccountSwitch) { try { releaseAccountSwitch(); } catch (_) {} }
      }
    });
  }

  // 主题列表（内置 + 用户自定义）
  if (req.method === 'GET' && p === '/api/themes') {
    try {
      return json(res, 200, { ok: true, themes: listThemes(), ...themeStatusSnapshot() });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  // Rotation routes share the authenticated local API; external paths never
  // appear in an image URL. Only an issued current/pending ticket can be read.
  if (p.startsWith('/api/wallpaper-rotation')) {
    if (!PROFILE.capabilities.theme) return json(res, 400, { ok: false, error: '当前客户端不支持壁纸轮换' });
    if (req.method === 'GET' && p === '/api/wallpaper-rotation') return json(res, 200, { ok: true, ...wallpaperRotation.status() });
    if (req.method === 'POST' && p === '/api/wallpaper-rotation') {
      return readBody(req).then(body => wallpaperRotation.configure(body))
        .then(info => json(res, 200, { ok: true, ...info }))
        .catch(e => json(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'POST' && p === '/api/wallpaper-rotation/pick') {
      return pickWallpaperDirectory().then(directory => json(res, 200, { ok: true, directory, cancelled: !directory }))
        .catch(e => json(res, 400, { ok: false, error: e.message }));
    }
    if (req.method === 'POST' && p === '/api/wallpaper-rotation/next') {
      return wallpaperRotation.next().then(info => json(res, 200, { ok: true, ...info }));
    }
    if (req.method === 'GET' && p === '/api/wallpaper-rotation/image') {
      return wallpaperRotation.openImage(url.searchParams.get('key')).then(image => {
        const headers = { 'Content-Type': image.mime, 'Content-Length': image.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
        if (res.__wbsCorsOrigin) { headers['Access-Control-Allow-Origin'] = res.__wbsCorsOrigin; headers.Vary = 'Origin'; }
        if (res.destroyed) { image.handle.close().catch(() => {}); return; }
        res.writeHead(200, headers);
        const stream = image.handle.createReadStream({ start: 0 });
        res.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      }).catch(() => { if (!res.headersSent) json(res, 404, { ok: false, error: '壁纸已失效或不可用' }); });
    }
  }

  // 官方背景图库列表（themes/wallpapers/*.webp），供面板「主题」页预览切换。
  // 附带 currentWallpaper：当前主题 background.webp 内容哈希匹配到的图库文件名（供面板高亮当前壁纸）
  // 附带 customWallpapers：用户上传的自定义壁纸（custom-*.webp），供面板分开展示
  if (req.method === 'GET' && p === '/api/wallpapers') {
    try {
      const files = fs.existsSync(WALLPAPERS_DIR)
        ? fs.readdirSync(WALLPAPERS_DIR).filter((f) => /\.webp$/i.test(f)).sort()
        : [];
      const official = files.filter((f) => !/^custom-/i.test(f));
      const custom = files.filter((f) => /^custom-/i.test(f));
      // 当前背景 = 当前主题目录的 background.webp（哈希对比图库）
      let currentWallpaper = null;
      try {
        const cur = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'current-theme.json'), 'utf8')).id || '';
        const bg = path.join(THEMES_DIR, String(cur).replace(/[^A-Za-z0-9_-]/g, '_'), 'background.webp');
        if (fs.existsSync(bg)) {
          const crypto = require('crypto');
          const want = crypto.createHash('md5').update(fs.readFileSync(bg)).digest('hex');
          for (const f of files) {
            const p2 = path.join(WALLPAPERS_DIR, f);
            if (crypto.createHash('md5').update(fs.readFileSync(p2)).digest('hex') === want) { currentWallpaper = f; break; }
          }
        }
      } catch (_) {}
      return json(res, 200, {
        ok: true,
        wallpapers: official.map((f) => ({ name: f, title: '官方壁纸 ' + String(f.replace(/\.webp$/i, '')).replace(/^wallpaper-?0*/, '') })),
        customWallpapers: custom.map((f) => ({ name: f, title: '自定义壁纸 ' + String(f.replace(/\.webp$/i, '')).replace(/^custom-/, '') })),
        currentWallpaper,
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  // 自定义壁纸管理（themes/wallpapers/custom-*.webp）：
  // GET  /api/custom-wallpapers —— 列表（冗余，主要随 /api/wallpapers 返回）
  // POST /api/custom-wallpapers —— 上传 body.dataUrl（base64），保存为 custom-<时间戳>.webp 并返回 name
  // DELETE /api/custom-wallpapers?name=x —— 删除指定自定义壁纸文件（仅 custom- 前缀，防误删官方壁纸）
  if (req.method === 'GET' && p === '/api/custom-wallpapers') {
    try {
      const files = fs.existsSync(WALLPAPERS_DIR)
        ? fs.readdirSync(WALLPAPERS_DIR).filter((f) => /^custom-[A-Za-z0-9_.-]+\.webp$/i.test(f)).sort()
        : [];
      return json(res, 200, { ok: true, wallpapers: files.map((f) => ({ name: f, title: '自定义壁纸 ' + String(f.replace(/\.webp$/i, '')).replace(/^custom-/, '') })) });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
  }
  if (req.method === 'POST' && p === '/api/custom-wallpapers') {
    return readBody(req).then((body) => {
      try {
        const dataUrl = String(body.dataUrl || '');
        const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(dataUrl);
        if (!m) return json(res, 400, { ok: false, error: '图片必须是 PNG/JPEG/WebP base64' });
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 10 * 1024 * 1024) return json(res, 400, { ok: false, error: '图片不能超过 10MB' });
        if (!sniffWallpaperImage(buf)) return json(res, 400, { ok: false, error: '图片内容不是有效的 PNG/JPEG/WebP/GIF' });
        fs.mkdirSync(WALLPAPERS_DIR, { recursive: true });
        const name = 'custom-' + Date.now().toString(36) + '.webp';
        fs.writeFileSync(path.join(WALLPAPERS_DIR, name), buf);
        log(`[theme] 上传自定义壁纸 -> ${name} (${buf.length}B)`);
        return json(res, 200, { ok: true, name });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'DELETE' && p === '/api/custom-wallpapers') {
    try {
      const raw = String(req.url.split('?')[1] || '');
      const name = decodeURIComponent(/name=([^&]+)/.exec(raw) ? RegExp.$1 : '');
      if (!/^custom-[A-Za-z0-9_.-]+\.webp$/i.test(name)) return json(res, 400, { ok: false, error: '仅支持删除自定义壁纸 custom-*.webp' });
      const file = path.join(WALLPAPERS_DIR, name);
      if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '壁纸不存在: ' + name });
      fs.unlinkSync(file);
      log('[theme] 删除自定义壁纸 -> ' + name);
      return json(res, 200, { ok: true, name });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  // 背景图全局蒙版透明度（0~1，默认 0.1）：GET 读取、POST 保存并重应用当前主题
  if (req.method === 'GET' && p === '/api/mask') {
    try {
      const f = path.join(DATA_DIR, 'mask.json');
      let opacity = 0.1;
      if (fs.existsSync(f)) {
        const v = parseFloat(JSON.parse(fs.readFileSync(f, 'utf8')).opacity);
        if (!Number.isNaN(v)) opacity = Math.min(1, Math.max(0, v));
      }
      return json(res, 200, { ok: true, opacity });
    } catch (e) {
      return json(res, 200, { ok: true, opacity: 0.1 });
    }
  }
  if (req.method === 'POST' && p === '/api/mask') {
    return readBody(req).then((body) => {
      try {
        const opacity = Math.min(1, Math.max(0, parseFloat(body.opacity)));
        if (Number.isNaN(opacity)) return json(res, 400, { ok: false, error: 'opacity 必须是数字' });
        fs.writeFileSync(path.join(DATA_DIR, 'mask.json'), JSON.stringify({ opacity }, null, 2));
        log('[theme] 背景蒙版透明度 -> ' + opacity);
        // 独立应用直接由页面轮询 /panel/theme 应用蒙版 不需要 CDP
        if (STANDALONE_WINDOW) return json(res, 200, { ok: true, opacity, applied: true });
        // 重应用当前主题使蒙版生效
        const cur = fs.existsSync(path.join(DATA_DIR, 'current-theme.json'))
          ? JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'current-theme.json'), 'utf8')).id
          : 'default';
        if (cur === 'default') return json(res, 200, { ok: true, opacity });
        return applyThemeByCdp(cur)
          .then((info) => json(res, 200, { ok: true, opacity, applied: info.ok }))
          .catch((e) => json(res, 500, { ok: false, error: '蒙版已保存但应用失败: ' + e.message }));
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 毛玻璃消息文字阴影：默认开启，关闭后随主题重应用移除样式。
  if (req.method === 'GET' && p === '/api/theme-text-shadow') {
    return json(res, 200, { ok: true, enabled: themeTextShadow.read() });
  }
  if (req.method === 'POST' && p === '/api/theme-text-shadow') {
    return readBody(req).then(async (body) => {
      let enabled;
      try { enabled = themeTextShadow.save(body); }
      catch (e) { return json(res, e.code ? 500 : 400, { ok: false, error: e.message }); }
      try {
        const currentFile = path.join(DATA_DIR, 'current-theme.json');
        const cur = fs.existsSync(currentFile) ? JSON.parse(fs.readFileSync(currentFile, 'utf8')).id : 'default';
        if (cur !== 'nebula') return json(res, 200, { ok: true, enabled, applied: false });
        const info = await applyThemeByCdp(cur);
        return json(res, 200, { ok: true, enabled, applied: info.ok });
      } catch (e) {
        return json(res, 500, { ok: false, error: '文字阴影已保存但应用失败: ' + e.message });
      }
    });
  }

  // 背景图毛玻璃模糊程度（0~1，默认 0）：GET 读取、POST 保存并重应用当前主题。
  // 百分比到像素的映射只在主题应用时执行，避免把 CSS 实现细节暴露给前端。
  if (req.method === 'GET' && p === '/api/blur') {
    return json(res, 200, { ok: true, blur: readBackgroundBlur() });
  }
  if (req.method === 'POST' && p === '/api/blur') {
    return readBody(req).then((body) => {
      try {
        const blur = Math.min(1, Math.max(0, parseFloat(body && body.blur)));
        if (Number.isNaN(blur)) return json(res, 400, { ok: false, error: 'blur 必须是数字' });
        fs.writeFileSync(BACKGROUND_BLUR_FILE, JSON.stringify({ blur }, null, 2));
        log('[theme] 背景毛玻璃模糊程度 -> ' + blur);
        // 独立应用直接由页面轮询 /panel/theme 应用模糊强度 不需要 CDP
        if (STANDALONE_WINDOW) return json(res, 200, { ok: true, blur, applied: true });
        const cur = fs.existsSync(path.join(DATA_DIR, 'current-theme.json'))
          ? JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'current-theme.json'), 'utf8')).id
          : 'default';
        if (cur === 'default') return json(res, 200, { ok: true, blur, applied: false });
        return applyThemeByCdp(cur)
          .then((info) => json(res, 200, { ok: true, blur, applied: info.ok }))
          .catch((e) => json(res, 500, { ok: false, error: '模糊设置已保存但应用失败: ' + e.message }));
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 电脑休眠控制：GET/POST /api/sleep-mode（三模式 allow/keep/until-done + 显示器开关）
  // 不提供手动立即休眠接口：自动睡眠只在 until-done 条件满足时由 daemon 内部触发。
  if (req.method === 'GET' && p === '/api/sleep-mode') {
    const st = readSleepModeSetting();
    return json(res, 200, {
      ok: true, mode: st.mode, displaySleep: st.displaySleep, preventing: st.mode === 'keep' || st.mode === 'until-done', active: !!(IS_WIN ? sleepPowershell : IS_LINUX ? sleepInhibit : sleepCaffeinate), antiLock: !!sleepUserActivityTimer, untilDoneWatching: !!sleepUntilDoneTimer,
      pendingSleep: !!sleepPendingProbeTimer,
      keepAwakeError: sleepKeepAwakeError || null,
      lastChange: sleepLastChange,
      status: sleepStatusSnapshot(Date.now()),
    });
  }
  if (req.method === 'POST' && p === '/api/sleep-mode') {
    return readBody(req).then((body) => {
      try {
        const setting = normalizeSleepSettings(body);
        cancelSleepPendingProbe();
        if (!applySleepMode(setting.mode, setting.displaySleep)) return json(res, 500, { ok: false, error: 'caffeinate 启动失败' });
        writeSleepModeSetting(setting.mode, setting.displaySleep);
        sleepUntilDoneCooldownUntil = 0;
        sleepLastChange = null;
        return json(res, 200, { ok: true, mode: setting.mode, displaySleep: setting.displaySleep, preventing: setting.mode === 'keep' || setting.mode === 'until-done' });
      } catch (e) { return json(res, 500, { ok: false, error: e.message }); }
    });
  }
  // 会话同步回滚备份：只返回占用与状态摘要，不返回备份内容。
  // Keep this expression self-contained because old renderer test harnesses
  // evaluate only handleApi without the daemon module's top-level imports.
  const syncBackupRoot = String(DATA_DIR || '') + (String(DATA_DIR || '').endsWith('/') || String(DATA_DIR || '').endsWith('\\') ? '' : '/') + 'session-sync-backups';
