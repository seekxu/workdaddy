function handleApi(req, res) {
  if (!isAllowedApiHost(req.headers.host)) {
    return json(res, 403, { ok: false, error: 'Host 不被允许' });
  }
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || HOST}`);
  } catch (_) {
    return json(res, 400, { ok: false, error: '请求 URL 无效' });
  }
  const p = url.pathname;
  const origin = String(req.headers.origin || '');
  // null 来源只用于通过 isAllowedApiOrigin 的放行判断，绝不回写 ACAO。
  res.__wbsCorsOrigin = origin && origin !== 'null' && isAllowedApiOrigin(origin) ? origin : '';
  req.__wbsRes = res;
  // readBody 只按实际累计字节执行一次硬上限；上限由路径白名单决定，不信任 content-length。
  req.__wbsBodyLimit = bodyLimitForPath(p);

  // CORS 预检（注入到 WorkBuddy 页面里的组件需要跨域调用本机 API）
  if (req.method === 'OPTIONS') {
    if (origin && !isAllowedApiOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('forbidden origin');
    }
    const headers = {
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-WorkDaddy-Token',
      'Access-Control-Max-Age': '86400',
    };
    if (res.__wbsCorsOrigin) {
      headers['Access-Control-Allow-Origin'] = res.__wbsCorsOrigin;
      headers.Vary = 'Origin';
    }
    res.writeHead(204, headers);
    return res.end();
  }

  if (!isApiRequestAuthorized(req, p)) {
    return json(res, 401, { ok: false, error: '本地 API 未授权' });
  }
  // 公开路径免 token，但必须有频次上限；带 token 的面板/客户端请求不进限流。
  if (PUBLIC_API_PATHS.has(p) && !hasApiToken(req)) {
    const retryAfter = publicRateLimitRetryAfter(req, p);
    if (retryAfter > 0) {
      res.setHeader('Retry-After', String(retryAfter));
      return json(res, 429, { ok: false, error: '请求过于频繁 请稍后重试' });
    }
  }

  const declaredBodyBytes = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredBodyBytes) && declaredBodyBytes > 0) {
    if (declaredBodyBytes > bodyLimitForPath(p)) {
      rejectOversizedBody(req, res);
      return;
    }
  }

  // 自定义头像 → 程序图标（ico/icns + 快捷方式/桌面条目）
  if (req.method === 'GET' && p === '/api/avatar-icon') {
    try {
      return json(res, 200, { ok: true, ...AVATAR_ICON.readState() });
    } catch (_) {
      return json(res, 200, { ok: true, config: null, png: null });
    }
  }

  if (req.method === 'POST' && p === '/api/avatar-icon') {
    return readBody(req).then(async (body) => {
      const payload = body && typeof body === 'object' ? body : {};
      const svg = typeof payload.svg === 'string' ? payload.svg : '';
      const trimmed = svg.trim();
      if (!trimmed) return json(res, 400, { ok: false, error: '缺少头像 SVG 内容' });
      if (!trimmed.startsWith('<svg')) return json(res, 400, { ok: false, error: '头像内容不是 SVG' });
      if (Buffer.byteLength(svg, 'utf8') >= AVATAR_SVG_MAX_BYTES) {
        return json(res, 400, { ok: false, error: '头像 SVG 超过 200KB 上限' });
      }
      const config = {
        expr: typeof payload.expr === 'string' ? payload.expr : '',
        shell: typeof payload.shell === 'string' ? payload.shell : '',
        ball: typeof payload.ball === 'string' ? payload.ball : '',
        avatarId: typeof payload.avatarId === 'string' ? payload.avatarId : '',
      };
      // 优先用面板自己画好的位图；只有旧客户端没带 pngs 时才回落到调试端口截图
      let shots = decodeAvatarPngs(payload.pngs);
      if (!shots.length) {
        try {
          shots = await rasterizeAvatarSvg(trimmed, AVATAR_RASTER_SIZES);
        } catch (error) {
          log('[avatar] SVG 光栅化失败: ' + error.message);
        }
      }
      const saved = AVATAR_ICON.save({ svg, config, pngs: shots });
      if (!saved.png) {
        return json(res, 200, {
          ok: true,
          png: false,
          applied: {},
          needsAdmin: false,
          note: '请求里没有可用的 PNG 位图 且无法通过调试端口光栅化 图标暂未变更',
        });
      }
      const result = await AVATAR_ICON.apply({ cdpPort: cdp.port || 0 });
      const notes = [...result.notes];
      if (!saved.ico || !saved.icns) notes.push('部分尺寸位图缺失 ICO/ICNS 已按可用尺寸写入');
      return json(res, 200, {
        ok: true,
        png: true,
        applied: result.platforms,
        needsAdmin: !!result.needsAdmin,
        note: notes.join(' '),
      });
    }).catch((error) => json(res, 400, { ok: false, error: (error && error.message) || '头像图标生成失败' }));
  }

  if (req.method === 'POST' && p === '/api/avatar-icon/reset') {
    // 重置失败不向前端抛错：原始图标恢复是尽力而为，界面只需知道已清除自定义产物
    return AVATAR_ICON.reset({ cdpPort: cdp.port || 0 })
      .catch((error) => { log('[avatar] 重置失败: ' + ((error && error.message) || error)); })
      .then(() => json(res, 200, { ok: true }));
  }

  if (req.method === 'POST' && p === '/api/avatar-icon/restart-explorer') {
    // Windows 专用：重建资源管理器以清 exe 图标缓存；其它平台直接返回成功
    return AVATAR_ICON.restartExplorer()
      .then((r) => json(res, 200, { ok: !!(r && r.ok), skipped: !!(r && r.skipped) }))
      .catch((error) => json(res, 200, { ok: false, error: (error && error.message) || String(error) }));
  }

  if (req.method === 'GET' && p === '/api/automations/capabilities') {
    // session.create 的说明与示例按当前产品能力动态生成：不支持工作区选择器的
    // 产品不能宣称支持 cwd/workspace，否则会把实际被 validateTask 拒绝的字段发出去。
    // 国际版没有签到与成长服务，account.checkin 不能出现在能力列表里；
    // account.status 的示例字段也要按能力收窄，不能引导模型生成注定被拒的任务。
    const capabilities = AUTOMATION_CAPABILITIES.filter(item => item.available !== false && automationSupportsCapability(item.id, PROFILE.id)).map((item) => {
      if (item.id === 'session.create') {
        const descriptions = automationSessionCreateDescriptions(PROFILE.id);
        return Object.assign({}, item, {
          descriptionZh: descriptions.zh,
          descriptionEn: descriptions.en,
          example: automationSessionCreateExample(PROFILE.id),
        });
      }
      if (item.id === 'account.status') {
        const copy = automationAccountStatusCapability(PROFILE.id);
        return Object.assign({}, item, {
          descriptionZh: copy.descriptionZh,
          descriptionEn: copy.descriptionEn,
          example: copy.example,
        });
      }
      return item;
    }).filter(item => !STANDALONE_WINDOW || standaloneCapabilityAllowed(item))
      .map(item => STANDALONE_WINDOW ? standaloneCapabilityItem(item) : item);
    const standalone = !!STANDALONE_WINDOW;
    return json(res, 200, {
      ok: true,
      standalone,
      schemaVersion: AUTOMATION_SCHEMA_VERSION,
      supportedSchemaVersions: [1, 2, 3],
      capabilities,
      protocolZh: standalone ? standaloneProtocolText('zh', capabilities) : automationCapabilityText('zh', PROFILE.id),
      protocolEn: standalone ? standaloneProtocolText('en', capabilities) : automationCapabilityText('en', PROFILE.id),
    });
  }

  if (req.method === 'GET' && p === '/api/automations/discovery') {
    return automationDiscovery.getCatalog({ force: url.searchParams.get('refresh') === '1' })
      .then(result => automationLikes.decorate(result))
      .then(result => json(res, 200, { ok: true, ...result }))
      .catch(error => json(res, 503, { ok: false, error: error.message || '公开任务加载失败' }));
  }

  if (req.method === 'POST' && p === '/api/automations/discovery/favorite') {
    return readBody(req).then(body => {
      if (!body || typeof body.key !== 'string' || typeof body.favorite !== 'boolean') throw new Error('收藏请求参数无效');
      return automationLikes.toggle(body.key, body.favorite);
    })
      .then(result => json(res, 200, { ok: true, ...result }))
      .catch(error => json(res, 400, { ok: false, error: error.message || '收藏失败' }));
  }

  if (req.method === 'POST' && p === '/api/automations/discovery/import') {
    return readBody(req).then((body) => {
      const content = automationDiscovery.getTaskContent(body && body.key);
      const runtime = { version: DAEMON_VERSION, profileId: PROFILE.id, platform: process.platform };
      return importTasks(DATA_DIR, { content, selected: ['0'], replaceExisting: body && body.replaceExisting === true }, runtime);
    }).then(result => {
      invalidateAutomationsCache();
      wakeAutomationScheduler();
      return json(res, 200, { ok: true, ...result });
    })
      .catch(error => json(res, 400, { ok: false, error: error.message }));
  }

  if (req.method === 'POST' && p === '/api/automations/export') {
    return readTransferBody(req).then(body => {
      // 导出按「面板看到的任务」取：账号上下文未知时面板仍展示全部任务，
      // 用严格可见集会让用户勾选后静默导出 0 条。
      return exportTasks(readDisplayAutomations().tasks, body && body.ids);
    }).then(result => json(res, 200, { ok: true, ...result }))
      .catch(error => json(res, 400, { ok: false, error: error.message }));
  }

  if (req.method === 'POST' && p === '/api/automations/packages/preview') {
    return readBody(req).then(body => {
      try {
        const preview = previewPackage(body && body.document, { values: body && body.values, runtime: { version: DAEMON_VERSION, profileId: PROFILE.id, platform: process.platform } });
        return json(res,200,{ok:true,packageFormatVersion:PACKAGE_FORMAT_VERSION,...preview});
      } catch(error) { return json(res,400,{ok:false,error:error.message}); }
    });
  }

  if (req.method === 'POST' && ['/api/automations/validate','/api/automations/dry-run'].includes(p)) {
    return readBody(req).then(body => {
      try {
        if (body && body.kind != null) throw new Error('任务包或索引不能作为本地任务执行');
        const task = validateTask(body && body.task ? body.task : body, PROFILE.id);
        const operations = [];
        const walk = value => { if (Array.isArray(value)) value.forEach(walk); else if (value && typeof value === 'object') { if (value.op) operations.push(value.op); Object.values(value).forEach(walk); } };
        walk([task.steps,task.onSuccess,task.onFailure]);
        return json(res,200,{ok:true,taskId:task.id,mode:'static',executed:false,requiresRenderer:taskNeedsPanelClosed(task),operations,warnings:[...new Set(operations.filter(op=>AUTOMATION_CAPABILITIES.some(c=>c.id===op&&c.deprecated)).map(op=>'Deprecated: '+op))]});
      } catch(error) { return json(res,400,{ok:false,error:error.message}); }
    });
  }

  if (req.method === 'GET' && p === '/api/automations/agent-info') {
    try {
      const paths = ensureAgentBridge(DATA_DIR, { profileId: PROFILE.id });
      const examples = automationAgentExamples(PROFILE.id).map((item) => ({
        id: item.id,
        titleZh: item.titleZh,
        titleEn: item.titleEn,
        descriptionZh: item.descriptionZh,
        descriptionEn: item.descriptionEn,
        promptZh: item.promptZh,
        promptEn: item.promptEn,
      }));
      return json(res, 200, { ok: true, profileId: PROFILE.id, examples, protocolZh: paths.protocolZh, protocolEn: paths.protocolEn });
    } catch (error) { return json(res, 500, { ok: false, error: error.message }); }
  }

  if (req.method === 'POST' && p === '/api/automations/agent-generate') {
    return readBody(req).then(async () => {
      // 独立应用没有宿主聊天页 无法把创建请求发给 Agent 会话 请改用 Agent 桥接文件
      return json(res, 409, { ok: false, error: '独立应用模式不支持通过宿主会话创建任务 请使用 Agent 桥接文件' });
    });
  }

  if (req.method === 'POST' && p === '/api/automations/events') {
    return readBody(req).then((body) => {
      if (!body || body.type !== 'panelOpened') return json(res, 400, { ok: false, error: '不支持的面板事件' });
      dispatchAutomationEvent('panelOpened', { source: 'panel' });
      return json(res, 200, { ok: true });
    });
  }

  if (req.method === 'GET' && p === '/api/automations/auto-sync') {
    const settings = readAutomationSyncSettings(DATA_DIR);
    return json(res, 200, { ok: true, enabled: settings.enabled, officialScope: settings.officialScope,
      officialAutomations: !!officialAutomationSyncEngine });
  }
  if (req.method === 'POST' && p === '/api/automations/auto-sync') {
    return readBody(req).then((body) => {
      if (!body || typeof body.enabled !== 'boolean') return json(res, 400, { ok: false, error: '缺少定时任务同步开关状态' });
      const scope = body.officialScope === 'once' || body.officialScope === 'per-account' ? body.officialScope : undefined;
      const saved = writeAutomationSyncSettings(DATA_DIR, body.enabled, scope);
      // 切到「任一账号执行过就跳过」，或已有分组单独选了共享执行时，立刻对齐一次，
      // 用户不用再切一次号才生效。
      if (saved.enabled && officialSharedExecutionPossible()
        && officialAutomationSyncEngine && typeof officialAutomationSyncEngine.align === 'function') {
        const active = currentAccount();
        const uid = String(active && active.uid || '');
        if (uid) officialAutomationSyncEngine.align(uid).catch(error => log('[automation-sync] 保存执行范围后对齐失败: ' + error.message));
      }
      return json(res, 200, { ok: true, ...saved });
    }).catch((error) => json(res, 400, { ok: false, error: error.message }));
  }

  if (req.method === 'GET' && p === '/api/automations/session-retention') {
    const settings = automationSessionRetentionSettings();
    let tracked = 0;
    try {
      const tracking = automationSessionRetention.readTracking(DATA_DIR);
      tracked = Object.values(tracking.sessions).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
    } catch (_) {}
    return json(res, 200, {
      ok: true,
      enabled: settings.enabled,
      keep: settings.keep,
      tracked,
      maxKeep: automationSessionRetention.MAX_KEEP,
    });
  }
  // 保存档位。接口契约：
  // - preview:true 只按拟用 {enabled, keep} 返回将清理会话清单（最多 100 条 + total/hasMore/listTruncated），不保存；
  // - 普通保存不清理；只有显式 confirm:true 才按同一规划执行清理。
  if (req.method === 'POST' && p === '/api/automations/session-retention') {
    return readBody(req).then(async (body) => {
      if (!body || typeof body.enabled !== 'boolean') {
        return json(res, 400, { ok: false, error: '缺少自动化会话保留开关' });
      }
      if (body.preview === true) {
        const proposed = { enabled: body.enabled, keep: automationSessionRetention.normalizeKeep(body.keep) };
        const preview = await buildAutomationRetentionPreview(proposed);
        return json(res, 200, { ok: true, preview: true, ...preview });
      }
      const saved = automationSessionRetention.writeSettings(DATA_DIR, { enabled: body.enabled, keep: body.keep });
      if (body.confirm !== true) {
        log('[automation-retention] 保存设置 ' + (saved.enabled ? '保留最近 ' + saved.keep + ' 次' : '不自动清理') + ' 未确认清理');
        return json(res, 200, { ok: true, ...saved, pruned: 0, skippedPrune: true });
      }
      let pruned = { deleted: 0 };
      if (saved.enabled) {
        pruned = await pruneAllAutomationSessions('设置变更');
        if (pruned.deleted) {
          await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'automation-retention').catch(() => {});
        }
      }
      log('[automation-retention] 保存设置 ' + (saved.enabled ? '保留最近 ' + saved.keep + ' 次' : '不自动清理')
        + (pruned.deleted ? ' 已清理 ' + pruned.deleted + ' 个旧会话' : '')
        + (pruned.skipped === 'busy' ? ' 因账号切换/会话同步忙碌跳过清理' : ''));
      const payload = { ok: true, ...saved, pruned: pruned.deleted };
      if (body.confirm === true && pruned.skipped === 'busy') {
        payload.skipped = 'busy';
        payload.skippedPrune = true;
        payload.warning = '当前正在切换账号或同步会话 设置已保存 稍后会自动清理';
      }
      return json(res, 200, payload);
    }).catch((error) => json(res, 400, { ok: false, error: error.message }));
  }

  // 补跑错过的官方定时任务：把分组执行槽位推到现在，由宿主调度器跑一次。
  // 只改 next_run_at，不伪造运行记录；共享执行语义下只推一份副本，避免多账号同时补跑。
  if (req.method === 'POST' && p === '/api/official-automations/run-now') {
    if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.runNow !== 'function') {
      return json(res, 400, { ok: false, error: '当前产品不支持官方定时任务' });
    }
    return readBody(req).then(async (body) => {
      if (!body || body.confirm !== true) return json(res, 400, { ok: false, error: '需要确认后才能补跑' });
      const groupId = String(body.groupId || '').trim();
      if (!groupId) return json(res, 400, { ok: false, error: '缺少定时任务分组' });
      const result = await officialAutomationSyncEngine.runNow(groupId, activeAccountUid());
      return json(res, 200, { ok: true, ...result });
    }).catch((error) => json(res, error && error.code === 'WBS_RERUN_ALREADY_DONE' ? 409 : 400, { ok: false, error: error.message }));
  }
  if (req.method === 'GET' && p === '/api/official-automations') {
    if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.list !== 'function') {
      return json(res, 200, { ok: true, supported: false, groups: [] });
    }
    return Promise.resolve()
      // 先探测本产品的任务表：CodeDaddy 的表在独立库里，旧客户端或未开过定时任务时
      // 可能根本不存在，这时按不支持返回，面板隐藏整行而不是一直报错。
      .then(() => (typeof officialAutomationSyncEngine.supports === 'function'
        ? officialAutomationSyncEngine.supports() : true))
      .then((supported) => {
        if (!supported) return json(res, 200, { ok: true, supported: false, groups: [] });
        return Promise.resolve(officialAutomationSyncEngine.list(activeAccountUid()));
      })
      .then((result) => {
        if (!result) return undefined;
        // 「新增」= 用户上次打开这份列表之后才登记的组。水位为 0 表示从没打开过，
        // 此时所有组都算没看过：红点只在真的进过列表后才清，刷新和重进都不该丢。
        const ackAt = Number(readAutomationSyncSettings(DATA_DIR).officialAckAt) || 0;
        const groups = (result.groups || []).map((group) => ({
          ...group,
          isNew: typeof group.firstSeenAt === 'number' && group.firstSeenAt > ackAt,
        }));
        return json(res, 200, {
          ok: true,
          supported: true,
          syncEnabled: automationSyncEnabled(),
          scope: automationSyncScope(),
          accounts: accountLabels(),
          groups,
          newCount: groups.filter(group => group.isNew).length,
        });
      })
      .catch((error) => json(res, 500, { ok: false, error: error.message }));
  }
  if (req.method === 'POST' && p === '/api/official-automations/ack') {
    return json(res, 200, { ok: true, ...markOfficialAutomationsSeen(DATA_DIR) });
  }
  if (req.method === 'POST' && p === '/api/official-automations/scope') {
    if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.setGroupScope !== 'function') {
      return json(res, 400, { ok: false, error: '当前产品不支持官方定时任务' });
    }
    return readBody(req).then(async (body) => {
      const batch = Array.isArray(body && body.groups) ? body.groups : null;
      if (batch) {
        const entries = batch
          .map(item => ({ groupId: String(item && item.groupId || '').trim(), scope: item && item.scope }))
          .filter(item => item.groupId);
        if (!entries.length) return json(res, 400, { ok: false, error: '缺少定时任务分组' });
        const saved = await officialAutomationSyncEngine.setGroupsScope(entries, activeAccountUid());
        return json(res, 200, { ok: true, ...saved });
      }
      const groupId = body && String(body.groupId || '').trim();
      if (!groupId) return json(res, 400, { ok: false, error: '缺少定时任务分组' });
      const scope = body.scope === 'once' || body.scope === 'per-account' ? body.scope : '';
      const saved = await officialAutomationSyncEngine.setGroupScope(groupId, scope, activeAccountUid());
      return json(res, 200, { ok: true, ...saved });
    }).catch((error) => json(res, 400, { ok: false, error: error.message }));
  }
  if (req.method === 'POST' && p === '/api/official-automations/delete') {
    if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.removeGroup !== 'function') {
      return json(res, 400, { ok: false, error: '当前产品不支持官方定时任务' });
    }
    return readBody(req).then(async (body) => {
      const groupId = body && String(body.groupId || '').trim();
      if (!groupId) return json(res, 400, { ok: false, error: '缺少定时任务分组' });
      const removed = await officialAutomationSyncEngine.removeGroup(groupId, activeAccountUid());
      log('[automation-sync] 删除官方定时任务 ' + groupId + ' 移除 ' + removed.deleted + ' 份副本');
      return json(res, 200, { ok: true, ...removed });
    }).catch((error) => json(res, 400, { ok: false, error: error.message }));
  }

  if (req.method === 'GET' && p === '/api/automations') {
    return json(res, 200, { ok: true, ...buildAutomationSnapshot() });
  }

  // 面板拉取自动化通知事件：daemon 只排队事件，不把通知正文写进日志。
  if (req.method === 'GET' && p === '/api/notify/poll') {
    const since = Number(url.searchParams.get('since')) || 0;
    return json(res, 200, { ok: true, cursor: pendingToastSeq, events: pendingToastEvents.filter((event) => event.seq > since) });
  }

  // 长轮询：前端带着当前签名等待，数据变化或超时（默认 25 秒）后返回，
  // 避免自动化面板每 2.5 秒重复拉取全部任务和运行日志。
  if (req.method === 'GET' && p === '/api/automations/watch') {
    const since = url.searchParams.get('since') || '';
    const requested = Number(url.searchParams.get('timeout'));
    const timeoutMs = Number.isFinite(requested) ? Math.max(1000, Math.min(requested, 30000)) : 25000;
    const deadline = Date.now() + timeoutMs;
    let stopped = false;
    res.on('close', () => { stopped = true; });
    const poll = () => {
      if (stopped || res.writableEnded || res.destroyed) return;
      const raw = readAutomationRawSnapshot();
      if (raw.signature !== since) {
        return json(res, 200, { ok: true, changed: true, ...buildAutomationSnapshot(raw) });
      }
      if (Date.now() >= deadline) {
        // 无变化时只回签名，避免每次长轮询超时都重复传输全部任务和日志。
        return json(res, 200, { ok: true, changed: false, signature: raw.signature });
      }
      const timer = setTimeout(poll, 1000);
      timer.unref && timer.unref();
    };
    return poll();
  }

  if (req.method === 'POST' && p === '/api/automations/logs/clear') {
    return readBody(req).then((body) => {
      const taskId = String(body && body.taskId || '').trim();
      if (!taskId) return json(res, 400, { ok: false, error: '自动化任务 ID 不能为空' });
      if (body && body.preview === true) {
        const items = [];
        for (const [runId, run] of automationRuns) {
          if (run.taskId === taskId && run.status !== 'running') {
            items.push({
              runId,
              status: String(run.status || ''),
              startedAt: Number(run.startedAt) || 0,
              finishedAt: Number(run.finishedAt) || 0,
              logCount: Array.isArray(run.logs) ? run.logs.length : 0,
            });
          }
        }
        items.sort((a, b) => a.startedAt - b.startedAt);
        const total = items.length;
        return json(res, 200, {
          ok: true, preview: true, taskId, total,
          items: items.slice(0, 100), hasMore: total > 100, listTruncated: total > 100,
        });
      }
      let cleared = 0;
      for (const [runId, run] of automationRuns) {
        if (run.taskId === taskId && run.status !== 'running') {
          automationRuns.delete(runId);
          cleared += 1;
        }
      }
      return json(res, 200, { ok: true, taskId, cleared });
    });
  }

  if (req.method === 'POST' && p === '/api/automations') {
    return readBody(req).then((body) => {
      try {
        if (body && body.kind != null) throw new Error('任务包或索引不能作为本地任务执行');
        const inputTask = body && body.task ? body.task : body;
        const hasInputScope = !!(inputTask && typeof inputTask === 'object' && Object.prototype.hasOwnProperty.call(inputTask, AUTOMATION_ACCOUNT_SCOPE_KEY));
        const hasBodyScope = !!(body && body !== inputTask && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, AUTOMATION_ACCOUNT_SCOPE_KEY));
        const scopeInput = automationNormalizeAccountScopeInput(
          hasInputScope ? inputTask[AUTOMATION_ACCOUNT_SCOPE_KEY] : hasBodyScope ? body[AUTOMATION_ACCOUNT_SCOPE_KEY] : undefined
        );
        const task = validateTask(inputTask, PROFILE.id);
        const allTasks = readAutomations(DATA_DIR);
        const currentUid = String((currentAccount() || {}).uid || '').trim();
        const index = allTasks.findIndex((item) => item.id === task.id && readAccountAutomations(DATA_DIR, currentUid).some((visible) => visible.id === item.id));
        const sameIdIndex = allTasks.findIndex((item) => item.id === task.id);
        // 账号上下文未知时，改存一个带账号范围的任务等于把它绑到未知账号：拒绝并说明原因。
        if (sameIdIndex >= 0) {
          // 内置任务由安装/升级流程维护：UI 已只读，API 也必须拒绝覆盖，
          // 否则一次本地认证请求就能把 managed 标记改成 managed:false。
          const marker = readBuiltinAutomationMarkers()[task.id];
          if (marker === true || (marker && marker.managed === true)) {
            throw new Error('内置任务由程序维护 不能直接修改');
          }
          const contextGuard = accountContextGuardError(allTasks[sameIdIndex]);
          if (contextGuard) throw new Error(contextGuard);
        }
        if (sameIdIndex >= 0 && index < 0) throw new Error('任务 ID 已被其他账号使用');
        if (index >= 0 && !isSupportedTaskSchema(allTasks[index])) throw new Error('任务使用更新的协议 请升级 WorkDaddy 后再编辑');
        if (index < 0 && allTasks.length >= 200) throw new Error('自动化任务数量已达到上限');
        const stored = applyAutomationTaskAccountScopeForSave(task, index >= 0 ? allTasks[index] : null, currentUid, scopeInput);
        if (index >= 0) allTasks[index] = stored; else allTasks.unshift(stored);
        writeAutomations(DATA_DIR, allTasks);
        invalidateAutomationsCache();
        wakeAutomationScheduler();
        const blockingOps = STANDALONE_WINDOW && typeof blockingOpsForStandalone === 'function' ? blockingOpsForStandalone(stored) : [];
        const repair = standaloneRepairInfo(stored, blockingOps);
        return json(res, 200, {
          ok: true,
          task: stored,
          standaloneRunnable: blockingOps.length === 0,
          standaloneBlockingOps: blockingOps,
          standaloneRepairHint: repair ? repair.message : '',
          standaloneRepair: repair,
        });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/automations/run') {
    return readBody(req).then((body) => {
      try {
        const id = String(body && body.id || '').trim();
        const task = (typeof readCurrentAutomations === 'function' ? readCurrentAutomations() : readAutomations(DATA_DIR)).find((item) => item.id === id);
        if (STANDALONE_WINDOW && task) {
          const blockingOps = typeof blockingOpsForStandalone === 'function' ? blockingOpsForStandalone(task) : (taskRunsWithoutHostPage(task) ? [] : ['dom.*']);
          if (blockingOps.length) return json(res, 409, { ok: false, error: '独立应用暂不支持 ' + blockingOps.join(' '), blockingOps, standaloneBlockingOps: blockingOps });
        }
        if (!task) {
          // 面板在账号上下文未知时会展示带账号范围的任务；此时不能以「任务不存在」
          // 糊过去，也不能拿未知账号执行，必须让用户先恢复账号。
          const hidden = readAutomations(DATA_DIR).find((item) => item.id === id);
          const guard = hidden && accountContextGuardError(hidden);
          if (guard) return json(res, 409, { ok: false, error: guard, accountContextUnknown: true });
          return json(res, 404, { ok: false, error: '自动化任务不存在' });
        }
        if (!canManuallyRunTask(task)) return json(res, 409, { ok: false, error: '此任务由事件或定时自动触发 无需手动运行' });
        const running = Array.from(automationRuns.values()).find((run) => run.taskId === id && run.status === 'running');
        if (running) return json(res, 409, { ok: false, error: '任务正在运行', run: automationPublicRun(running) });
        const run = startAutomationRun(task);
        return json(res, 202, { ok: true, run: automationPublicRun(run) });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/automations/safety-review') {
    if (STANDALONE_WINDOW) return json(res, 409, { ok: false, error: '独立应用模式暂不支持自动执行任务' });
    return readBody(req).then((body) => {
      try {
        const id = String(body && body.id || '').trim();
        const visible = (typeof readCurrentAutomations === 'function' ? readCurrentAutomations() : readAutomations(DATA_DIR)).some(task => task.id === id);
        if (!visible) {
          const hidden = readAutomations(DATA_DIR).find((item) => item.id === id);
          const guard = hidden && accountContextGuardError(hidden);
          if (guard) return json(res, 409, { ok: false, error: guard, accountContextUnknown: true });
          return json(res, 404, { ok: false, error: '自动化任务不存在' });
        }
        if (Array.from(automationRuns.values()).some(run => run.safetyReviewTaskId === id && run.status === 'running')) {
          return json(res, 409, { ok: false, error: '该任务正在安全评估中' });
        }
        const review = createSafetyReviewTask(DATA_DIR, id);
        const run = startAutomationRun(review);
        run.safetyReviewTaskId = id;
        return json(res, 202, { ok: true, runId: run.id });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'GET' && p === '/api/automations/run-status') {
    const run = automationRuns.get(String(url.searchParams.get('id') || ''));
    return run ? json(res, 200, { ok: true, run: automationPublicRun(run) }) : json(res, 404, { ok: false, error: '运行记录不存在' });
  }

  if (req.method === 'POST' && p === '/api/automations/stop') {
    return readBody(req).then(async (body) => {
      const run = automationRuns.get(String(body && body.runId || ''));
      if (!run) return json(res, 404, { ok: false, error: '运行记录不存在' });
      // 当前执行器的网络/CDP调用由超时控制；停止请求先标记状态，避免新的批量运行进入。
      if (run.status === 'running') { run.pendingEvent = null; run.stopRequested = true; run.phase = 'stopping'; run.error = '用户停止任务 正在安全收尾'; }
      if (run.cleanupNotifications) await run.cleanupNotifications();
      return json(res, 200, { ok: true, run: automationPublicRun(run) });
    });
  }

  if (req.method === 'POST' && p === '/api/automations/bulk') {
    return readBody(req).then((body) => {
      try {
        const ids = Array.isArray(body && body.ids) ? body.ids.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 200) : [];
        const action = String(body && body.action || '').trim();
        const tasks = readAutomations(DATA_DIR);
        // 批量操作按「面板看到的任务」判定：账号上下文未知时面板仍会展示带账号
        // 范围的任务，用严格可见集会导致勾选无效却毫无提示。运行分支单独拦截。
        const visibleIds = new Set(readDisplayAutomations().tasks.map((task) => task.id));
        const selected = tasks.filter((task) => visibleIds.has(task.id) && ids.includes(task.id));
        if (!selected.length) return json(res, 400, { ok: false, error: '未选择自动化任务' });
        if (action === 'delete') {
          const markers = readBuiltinAutomationMarkers();
          const builtin = selected.find((task) => {
            const marker = markers[task.id];
            return marker === true || (marker && marker.managed === true);
          });
          if (builtin) throw new Error('内置任务由程序维护 不能删除');
          writeAutomations(DATA_DIR, tasks.filter((task) => !selected.some((item) => item.id === task.id)));
        } else if (action === 'enable' || action === 'disable') {
          if (selected.some(task => !isTaskCompatible(task))) throw new Error('任务使用更新的协议 请升级 WorkDaddy 后再编辑');
          selected.forEach((task) => { task.enabled = action === 'enable'; task.updatedAt = Date.now(); });
          writeAutomations(DATA_DIR, tasks);
        } else if (action === 'run') {
          if (STANDALONE_WINDOW && action === 'run') {
            const blockingOps = [...new Set(selected.flatMap((task) => typeof blockingOpsForStandalone === 'function' ? blockingOpsForStandalone(task) : (taskRunsWithoutHostPage(task) ? [] : ['dom.*'])))].sort();
            if (blockingOps.length) return json(res, 409, { ok: false, error: '所选任务包含独立应用暂不支持的操作 ' + blockingOps.join(' '), blockingOps, standaloneBlockingOps: blockingOps });
          }
          if (selected.some((task) => !canManuallyRunTask(task))) return json(res, 409, { ok: false, error: '此任务由事件或定时自动触发 无需手动运行' });
          const blocked = selected.filter((task) => accountContextGuardError(task));
          if (blocked.length) return json(res, 409, { ok: false, error: accountContextGuardError(blocked[0]), accountContextUnknown: true });
          selected.forEach((task) => { if (!Array.from(automationRuns.values()).some((run) => run.taskId === task.id && run.status === 'running')) startAutomationRun(task); });
        } else return json(res, 400, { ok: false, error: '不支持的批量操作' });
        invalidateAutomationsCache();
        wakeAutomationScheduler();
        // 返回与面板一致的展示集：用严格集会让刚批量操作过的跨账号任务瞬间“消失”，
        // 下一次长轮询再冒出来，看起来像数据丢失。
        return json(res, 200, { ok: true, action, count: selected.length, tasks: readDisplayAutomations().tasks, accountContext: buildAutomationAccountContext(readDisplayAutomations()) });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/delete') {
    return readBody(req).then(async (body) => {
      const uid = (body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      let releaseAccountSwitch = null;
      try {
        // 与切号/同步互斥，并等该账号在途刷新落盘后再删：否则刷新任务稍后落盘会把
        // 已删除的备份重新写回来，甚至把旧 token 留回池里。
        if (typeof assertAccountSwitchIdle === 'function') releaseAccountSwitch = await assertAccountSwitchIdle();
        try {
          if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes && typeof accountTokenRefreshes.get === 'function') {
            const pendingRefresh = accountTokenRefreshes.get(uid);
            if (pendingRefresh) await pendingRefresh;
          }
        } catch (_) {}
        // 当前正在使用的账号不能直接删除：会删掉宿主正在读写的登录文件，宿主下一次
        // 刷新/写盘又把账号“复活”，或被写回旧链。必须先假退出或切换到其它账号。
        const active = currentAccount();
        if (active && String(active.uid || '') === uid) {
          return json(res, 409, { ok: false, code: 'ACCOUNT_ACTIVE', error: '当前正在使用该账号 请先假退出或切换到其它账号后再删除' });
        }
        // currentAccount() 在解析冲突/凭据降级时为 null，但宿主、官方 CLI 或扩展共享登录位
        // 可能仍真实持有该账号：直接核对各登录位，避免误删宿主正在使用的登录文件。
        let activeElsewhere = false;
        try {
          if (typeof localHostLoginForUid === 'function' && localHostLoginForUid(uid)) activeElsewhere = true;
        } catch (_) {}
        if (!activeElsewhere && PROFILE.kind === 'codebuddy') {
          try {
            const cli = typeof readCodeBuddyCliAuthSession === 'function' ? readCodeBuddyCliAuthSession() : null;
            if (cli && cli.session && cli.session.account && accountIdentity(cli.session.account) === String(uid)) activeElsewhere = true;
          } catch (_) {}
          if (!activeElsewhere) {
            try {
              const shared = typeof readCodeBuddyOfficialSharedAuth === 'function' ? readCodeBuddyOfficialSharedAuth() : null;
              if (shared && shared.session && shared.session.account && accountIdentity(shared.session.account) === String(uid)) activeElsewhere = true;
            } catch (_) {}
          }
        }
        if (activeElsewhere) {
          return json(res, 409, { ok: false, code: 'ACCOUNT_ACTIVE', error: '当前正在使用该账号 请先假退出或切换到其它账号后再删除' });
        }
        const wasPrimary = primaryAccountStore.get() === uid;
        const r = deleteAccount(DATA_DIR, uid, log);
        try { if (typeof backupAuthRuntimeCache !== 'undefined' && backupAuthRuntimeCache.delete) backupAuthRuntimeCache.delete(uid); } catch (_) {}
        if (wasPrimary) primaryAccountStore.set('');
        const rulesRemoved = removeAutoCopyAccount(DATA_DIR, uid);
        invalidateCurrentAccountCache();
        log(`[delete] 已永久删除账号备份 ${uid} auth 存档清理 ${r.authFilesRemoved} 个`);
        return json(res, 200, { ok: true, deleted: r.deleted, uid, rulesRemoved, authFilesRemoved: r.authFilesRemoved });
      } catch (e) {
        const message = (e && e.message) || String(e);
        const busy = /正在切换|会话同步尚未完成/.test(message);
        return json(res, busy ? 409 : 500, { ok: false, error: message });
      } finally {
        if (releaseAccountSwitch) { try { releaseAccountSwitch(); } catch (_) {} }
      }
    });
  }

  // 「假退出登录」：先退出 WorkBuddy，再删除当前登录文件（备份的 accounts/<uid>.info
  // 仍保留，token 未过期），最后重新打开，让应用回到登录页，方便登录新账号。
  if (req.method === 'POST' && p === '/api/logout') {
    if (codeBuddyNative) return (async () => {
      let quit = false;
      let relaunched = false;
      let releaseAccountSwitch = null;
      try {
        if (typeof assertAccountSwitchIdle === 'function') releaseAccountSwitch = await assertAccountSwitchIdle();
        // 用户主动退出必须取消待生效的 CLI 离线切号：同步链会把它写成 explicitLogout=false 并重新登回。
        try { if (typeof clearPendingCodeBuddySwitch === 'function') clearPendingCodeBuddySwitch(); } catch (_) {}
        // 等当前账号在途换发落盘：假退出期间不能再并发刷新凭据或覆盖备份。
        try {
          if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes && typeof accountTokenRefreshes.get === 'function') {
            const activeUid = String((currentAccount() || {}).uid || '');
            const pending = activeUid ? accountTokenRefreshes.get(activeUid) : null;
            if (pending) await pending;
          }
        } catch (_) {}
        // 原生认证服务不可用（未运行 由其它入口启动不带原生认证端口 或刚启动）时，先由启动器
        // 带着原生认证端口重新拉起客户端；已在运行但端口不可达的先退出再重开 避免旧进程占位。
        let relaunchedByLogout = false;
        let nativeReady = false;
        try { await codeBuddyNative.read(); nativeReady = true; } catch (_) {}
        if (!nativeReady) {
          let clientRunning = false;
          try { clientRunning = await workBuddyRunningAsync(); } catch (_) {}
          if (clientRunning) await quitWorkBuddy();
          await relaunchWorkBuddy();
          relaunchedByLogout = true;
          if (!await waitForCodeBuddyNativeReady(45000)) throw new Error('客户端启动后认证服务暂不可用 请稍后重试');
        }
        await syncCodeBuddyAuth();
        if (fs.existsSync(AUTH_FILE)) backupCurrent(DATA_DIR, log);
        // Keep an explicit user logout from being mistaken for the 1.2.12
        // native-session loss that the automatic recovery path repairs.
        const beforeLogout = currentAccount();
        const logoutUid = String((beforeLogout && beforeLogout.uid) || '');
        // 先隐藏旧客户端窗口：清掉登录态后旧窗口会立刻显示登录页 用户若在旧窗口点登录打开浏览器
        // 授权 随后旧进程被退出 这次授权就丢了（浏览器显示登录成功 宿主却没有登录）。
        let windowsHidden = false;
        try {
          if (typeof codeBuddyNative.hideWindows === 'function') {
            windowsHidden = (await codeBuddyNative.hideWindows()) > 0;
            if (windowsHidden) log('[logout] 已最小化旧客户端窗口 避免旧窗口显示登录页被误点登录');
          }
        } catch (_) {}
        try {
          if (!await codeBuddyNative.logout()) throw new Error('CodeBuddy 未确认退出');
        } catch (error) {
          if (windowsHidden) { try { await codeBuddyNative.showWindows(); } catch (_) {} }
          throw error;
        }
        // 原生客户端是本次刚拉起、已经停在登录页时无需再退出；否则立刻退出旧客户端
        // （窗口已隐藏 用户没法在旧窗口里发起登录），清完状态后再重开客户端到登录页。
        if (!relaunchedByLogout) {
          try {
            await quitWorkBuddy();
            quit = true;
          } catch (error) {
            if (windowsHidden) { try { await codeBuddyNative.showWindows(); } catch (_) {} }
            throw error;
          }
        }
        // 扩展共享登录文件也要一起清掉：否则重启后的扩展宿主会把残留会话 adopted 写回
        // Electron 存储 客户端又回到已登录状态。必须在重启客户端之前完成清理。
        try { clearCodeBuddyOfficialSharedAuthForLogout(log); }
        catch (error) { log(`[logout] 清理扩展共享登录文件失败: ${error.message}`); }
        // 退出状态必须确认落盘：写失败时下次同步会把账号自动恢复/重新登回。
        let logoutStateConfirmed = false;
        for (let attempt = 0; attempt < 3 && !logoutStateConfirmed; attempt++) {
          writeCodeBuddyNativeState(logoutUid, true);
          try {
            const state = readCodeBuddyNativeState();
            logoutStateConfirmed = !!(state && state.explicitLogout === true);
          } catch (_) {}
        }
        if (!logoutStateConfirmed) throw new Error('写入 CodeDaddy 退出状态失败 已中止假退出');
        // 旧客户端已退出时原生服务不可再读 镜像登录位与退出标记在这里直接清掉落盘。
        if (quit) {
          try {
            if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
            if (typeof writeLogoutMarkerForAuth === 'function') writeLogoutMarkerForAuth(AUTH_FILE, log);
          } catch (_) {}
        }
        try { await syncCodeBuddyAuth(); } catch (_) {}
        invalidateCurrentAccountCache();
        if (!relaunchedByLogout) {
          await relaunchWorkBuddy();
          relaunched = true;
        } else if (windowsHidden) {
          try { await codeBuddyNative.showWindows(); } catch (_) {}
        }
        log('[logout] CodeDaddy 已退出 客户端停在登录页 假退出 token 未过期 备份保留');
        return json(res, 200, {ok:true,quit,relaunched});
      } catch (error) {
        // 旧客户端已退出但后续落盘/重开失败时补一次重开 不把用户留在程序关闭状态。
        if (quit && !relaunched) {
          try { await relaunchWorkBuddy(); relaunched = true; } catch (_) {}
        }
        log(`[logout] CodeDaddy 退出/重启失败: ${error.message}`);
        return json(res, 500, {ok:false,quit,relaunched,error:error.message});
      } finally {
        if (releaseAccountSwitch) { try { releaseAccountSwitch(); } catch (_) {} }
      }
    })().catch(error => json(res, 500, {ok:false,error:error.message}));
    return (async () => {
      let quit = false;
      let relaunched = false;
      let releaseAccountSwitch = null;
      try {
        // 假退出与切号/同步互斥：避免退出期间后台刷新把旧凭据写回备份或宿主。
        if (typeof assertAccountSwitchIdle === 'function') releaseAccountSwitch = await assertAccountSwitchIdle();
        if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
        if (typeof invalidateCurrentAccountCache === 'function') invalidateCurrentAccountCache();
        const activeBefore = currentAccount();
        const activeUid = String((activeBefore && activeBefore.uid) || '');
        try {
          if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes && typeof accountTokenRefreshes.get === 'function') {
            const pending = activeUid ? accountTokenRefreshes.get(activeUid) : null;
            if (pending) await pending;
          }
        } catch (_) {}
        const resolution = resolveLogoutAuth();
        if (!resolution.file || resolution.ambiguous) {
          return json(res, 409, { ok: false, quit, relaunched, error: '当前登录文件无法唯一确认 已拒绝退出登录' });
        }
        const targetAuthFile = resolution.file;
        let clientRunning = true;
        try { clientRunning = await workBuddyRunningAsync(); } catch (_) { clientRunning = true; }
        const authFilePresent = fs.existsSync(targetAuthFile);
        const logoutMarkerActive = typeof isLogoutMarkerActive === 'function'
          ? isLogoutMarkerActive(targetAuthFile)
          : fs.existsSync(targetAuthFile + '.logged-out');
        if (clientRunning && !authFilePresent && logoutMarkerActive) {
          // 上一次假退出后客户端已经停在登录页：不要再退出重启一遍，直接返回让
          // 登录弹窗继续轮询新账号即可。
          invalidateCurrentAccountCache();
          log('[logout] 客户端已停在登录页 无需重复退出重启');
          return json(res, 200, { ok: true, quit: false, relaunched: false, alreadyAtLogin: true });
        }
        // 先停宿主：优雅退出可能把内存中的旧身份重新写回登录文件。
        // 客户端本来就没有运行时跳过多余的退出流程，直接清理登录文件后拉起登录页。
        if (clientRunning) {
          await quitWorkBuddy();
          quit = true;
        } else {
          log('[logout] 客户端未运行 跳过退出等待');
        }
        const logoutSnapshot = fs.existsSync(targetAuthFile) ? fs.readFileSync(targetAuthFile) : null;
        // Dynamic profiles use targetAuthFile; legacy fixed-path source remains documented as fs.unlinkSync(AUTH_FILE).
        if (fs.existsSync(targetAuthFile)) {
          fs.unlinkSync(targetAuthFile); // token 仍保留在 accounts/ 备份里
          log('[logout] WorkBuddy 已退出 已删除登录文件 假退出 token 未过期 备份保留');
        } else {
          log('[logout] WorkBuddy 已退出 当前无登录文件');
        }
        // 官方宿主仅凭 .logged-out 判断「用户主动退出」：缺少标记时下次启动会迁移旧
        // CodeBuddyExtension 认证文件或把内存旧会话写回，假退出后反而登回旧账号。
        // 标记写失败必须回滚刚删除的登录文件并报错，不能留下「文件没了但没标记」的状态。
        if (!writeLogoutMarkerForAuth(targetAuthFile, log)) {
          if (logoutSnapshot) {
            try {
              fs.writeFileSync(targetAuthFile, logoutSnapshot, { mode: 0o600 });
              try { fs.chmodSync(targetAuthFile, 0o600); } catch (_) {}
            } catch (_) {}
          }
          throw new Error('写入退出标记失败 已中止假退出');
        }
        try {
          const canonicalLogoutFile = (typeof resolveAuthFileNow === 'function' ? resolveAuthFileNow() : '') || targetAuthFile;
          if (canonicalLogoutFile !== targetAuthFile && !fs.existsSync(canonicalLogoutFile)) {
            if (!writeLogoutMarkerForAuth(canonicalLogoutFile, log)) {
              try { fs.unlinkSync(targetAuthFile + '.logged-out'); } catch (_) {}
              if (logoutSnapshot) {
                try { fs.writeFileSync(targetAuthFile, logoutSnapshot, { mode: 0o600 }); } catch (_) {}
              }
              throw new Error('写入退出标记失败 已中止假退出');
            }
          }
        } catch (error) {
          if (error && /写入退出标记失败/.test(String(error.message || ''))) throw error;
          log(`[logout] 写入迁移登录位退出标记失败: ${(error && error.message) || error}`);
        }
        if (fs.existsSync(targetAuthFile)) {
          throw new Error('删除登录文件后仍然存在');
        }
        invalidateCurrentAccountCache();
        await relaunchWorkBuddy();
        relaunched = true;
        return json(res, 200, { ok: true, quit, relaunched });
      } catch (e) {
        log(`[logout] 退出/删除/重启 WorkBuddy 失败: ${e.message}`);
        return json(res, e && e.message === '当前登录文件无法唯一确认 已拒绝退出登录' ? 409 : 502, { ok: false, quit, relaunched, error: e.message });
      } finally {
        if (releaseAccountSwitch) { try { releaseAccountSwitch(); } catch (_) {} }
      }
    })();
  }

  // /api/batch-claim 已移除：领取改为打开面板时自动调接口（见 /api/accounts）

  // 「无感登录」第一步：四个产品统一由客户端自己的登录流程完成——先重启到登录页
  // 由用户在客户端里登录 登录位换成新会话后由轮询采集；只有能力项关闭时才回落到
  // 申请 state + 授权链接由 WorkDaddy 采集入库。
  if (req.method === 'POST' && p === '/api/oauth/start') {
    return (async () => {
      const loginId = 'wd_' + crypto.randomUUID().replace(/-/g, '');
      const cleanupTimer = setTimeout(
        () => oauthStates.delete(loginId),
        (OAUTH_TIMEOUT_SECONDS + OAUTH_RESULT_RETENTION_SECONDS) * 1000
      );
      if (cleanupTimer.unref) cleanupTimer.unref();
      try {
        // 能力项 hostDrivenLogin：登录必须由宿主自己的登录流程完成 签发的会话才带宿主设备绑定。
        if (PROFILE.capabilities && PROFILE.capabilities.hostDrivenLogin) {
          // 只保留最新一次登录请求：之前还在等待或正在重启的请求直接作废 避免并发退出重启
          // 第二次撞上切号锁报「账号正在切换」。
          for (const [previousId, previous] of oauthStates) {
            if (!previous || previous.mode !== 'host' || previous.done) continue;
            previous.superseded = true;
            previous.cancelled = true;
            previous.done = true;
            previous.error = '登录请求已被新的登录取代';
            scheduleOAuthStateCleanup(previousId);
          }
          const started = await prepareHostDrivenLogin();
          const info = {
            mode: 'host',
            startedAt: Date.now(),
            expiresAt: Date.now() + HOST_LOGIN_TIMEOUT_SECONDS * 1000,
            done: false,
            result: null,
            error: null,
            fromUid: started.fromUid,
            liveFile: started.liveFile,
            beforeKey: started.beforeKey,
            loginPage: started.loginPage === true,
            restored: false,
            settleSince: 0,
            liveSignature: '',
            liveKey: '',
            // 先把结果还给面板 再由后台把客户端重启到登录页：退出加重新打开要几十秒，
            // 不能让弹窗一直停在「正在发起授权」。
            phase: 'restarting',
            readyAt: 0,
            cancelled: false,
            superseded: false,
          };
          oauthStates.set(loginId, info);
          log(`[oauth] 发起无感登录 loginId=${loginId} 授权由客户端登录流程完成`);
          startHostLoginRestart(loginId, info);
          return json(res, 200, {
            ok: true, loginId, hostDriven: true, loginPage: info.loginPage,
            verificationUri: '', expiresIn: HOST_LOGIN_TIMEOUT_SECONDS,
          });
        }
        const oauthPlatform = PROFILE.oauthPlatform || (PROFILE.id === 'workbuddy-ai' ? 'workbuddy-ai' : 'workbuddy');
        const resp = await httpJson(
          `${WB_API_ENDPOINT}${WB_API_PREFIX}/auth/state?platform=${oauthPlatform}`,
          'POST',
          {}
        );
        const d = (resp && resp.data) || {};
        if (!d.state) throw new Error('auth/state 响应缺少 state');
        const authUrl =
          d.authUrl || d.auth_url || d.url || `${WB_API_ENDPOINT}/login/started?platform=${oauthPlatform}&state=${encodeURIComponent(d.state)}`;
        oauthStates.set(loginId, {
          state: d.state,
          expiresAt: Date.now() + OAUTH_TIMEOUT_SECONDS * 1000,
          done: false,
          result: null,
          error: null,
        });
        log(`[oauth] 发起无感登录 loginId=${loginId}`);
        return json(res, 200, { ok: true, loginId, verificationUri: authUrl, expiresIn: OAUTH_TIMEOUT_SECONDS });
      } catch (e) {
        clearTimeout(cleanupTimer);
        log(`[oauth] 发起失败: ${e.message}`);
        return json(res, 502, { ok: false, error: e.message });
      }
    })();
  }

  // 「无感登录」取消：面板关闭登录弹窗时停止客户端里等待中的授权，避免稍后扫码
  // 又把客户端切到别的账号。
  if (req.method === 'POST' && p === '/api/oauth/cancel') {
    const reply = () => json(res, 200, { ok: true });
    return readBody(req).then((body) => {
      const loginId = String((body && body.loginId) || '');
      const info = oauthStates.get(loginId);
      if (!info || info.done || info.mode !== 'host') return reply();
      // 客户端还在重启到登录页：先记下取消 重启完成后由启动任务统一按取消流程收尾
      // （期间用户已登录成功按完成处理 否则切回原账号），避免在重启途中并发切号。
      if (info.phase === 'restarting' && !info.readyAt) {
        info.cancelled = true;
        info.error = '登录已取消';
        return reply();
      }
      info.done = true;
      info.error = '登录已取消';
      // 登录页方式下客户端已被重启到登录页 取消时切回原账号
      if (!info.loginPage || info.restored) return reply();
      return endHostLoginPageLogin(loginId, info, '登录已取消').then(reply, reply);
    }, reply);
  }

  // 「无感登录」第二步：轮询授权结果，完成即自动入库
  if (req.method === 'GET' && p === '/api/oauth/poll') {
    const loginId = url.searchParams.get('loginId') || '';
    return oauthPollOnce(loginId).then(
      (r) => json(res, 200, Object.assign({ ok: true }, r)),
      (e) => json(res, 502, { ok: false, error: e.message })
    );
  }

  // 在系统浏览器打开链接（无感登录授权页等）
  if (req.method === 'POST' && p === '/api/open-url') {
    return readBody(req).then((body) => {
      const u = String((body && body.url) || '');
      if (!/^https?:\/\//i.test(u)) return json(res, 400, { ok: false, error: '仅支持 http(s) 链接' });
      try {
        if (IS_LINUX) {
          return new Promise((resolve, reject) => {
            const child = spawn('xdg-open', [u], { detached: true, stdio: 'ignore' });
            // 不记录 URL：授权链接可能包含登录 state。缺少命令时也不能让 error 事件退出 daemon。
            child.once('error', reject);
            child.once('spawn', () => {
              child.unref();
              resolve();
            });
          }).then(
            () => json(res, 200, { ok: true }),
            () => json(res, 500, { ok: false, error: '无法启动系统浏览器 请确认已安装 xdg-utils' })
          );
        }
        if (IS_WIN) {
          spawn('rundll32', ['url.dll,FileProtocolHandler', u], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn('open', [u], { detached: true, stdio: 'ignore' }).unref();
        }
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  if (req.method === 'GET' && p === '/api/status') {
    const authenticated = hasApiToken(req);
    const status = {
      ok: true,
      version: DAEMON_VERSION,
      buildId: DAEMON_BUILD_ID,
      privilege: DAEMON_PRIVILEGE,
      profile: { id: PROFILE.id, name: PROFILE.name, kind: PROFILE.kind, mode: PROFILE.mode,
        capabilities: PROFILE.capabilities },
      client: {
        // 客户端进程是否在跑；由后台定时刷新（refreshClientRunning），请求线程直读缓存，不再同步探测
        running: clientRunningState.value,
      },
      batch: {
        running: batchState.running,
        total: batchState.total,
        done: batchState.done,
        startedAt: batchState.startedAt,
        last: batchState.last,
      },
    };
    if (authenticated) {
      status.pid = process.pid;
      status.current = currentAccount();
      status.dataDir = DATA_DIR;
      if (IS_WIN) status.appDir = WORKDADDY_DIR_WIN;
      // 登录解析摘要：current 为空时能直接看出是「文件冲突」还是「取钥失败/凭据
      // 未解密」，不用再去翻日志猜测；不含任何令牌内容。authFile 直接取自同一份
      // 摘要，避免状态接口每次都把 auth 目录多扫一遍。
      const authSummary = cachedAuthResolutionSummary();
      status.authFile = authSummary.file;
      status.auth = authSummary;
      status.automations = automationSchedulingState();
      // 切号后 renderer 账号尚未确认时的待迁移归属：{ uid, startedAt } 或 null。
      status.pendingOwnershipMigration = ownershipMigration.status();
    }
    return json(res, 200, status);
  }

  if (req.method === 'GET' && p === '/api/client-temp') {
    if (!PROFILE.capabilities.clientTempCleanup) {
      return json(res, 400, { ok: false, error: '当前客户端不支持清理客户端临时文件' });
    }
    try {
      const data = storageUsage.getClientTemp({ refresh: url.searchParams.get('refresh') === '1' });
      if (data.error && !data.updatedAt) {
        return json(res, 500, { ok: false, error: '无法统计临时文件 请检查目录权限后重试' });
      }
      return json(res, 200, { ok: true, ...data });
    } catch (_) {
      return json(res, 500, { ok: false, error: '无法统计临时文件 请检查目录权限后重试' });
    }
  }
  if (req.method === 'POST' && p === '/api/client-temp') {
    return readBody(req).then(body => {
      if (!body || typeof body.pending !== 'boolean' || process.platform !== 'win32' || PROFILE.customTarget ||
          !PROFILE.capabilities.clientTempCleanup) {
        return json(res, 400, { ok: false, error: '当前客户端不支持此清理请求' });
      }
      try {
        return json(res, 200, { ok: true, ...requestClientTempCleanup(DATA_DIR, PROFILE, body.pending) });
      } catch (_) { return json(res, 500, { ok: false, error: '保存清理请求失败 请重试' }); }
    });
  }

  if (req.method === 'GET' && p === '/api/storage/overview') {
    try {
      const refresh = url.searchParams.get('refresh') === '1';
      const category = String(url.searchParams.get('category') || '');
      const refreshable = ['clientTemp', 'logs', 'backups', 'clientData'];
      if (refresh && refreshable.includes(category) && typeof storageUsage.refresh === 'function') {
        // 单项重试：立即重扫指定分类；其余分类在缓存有效期内继续复用。
        storageUsage.refresh(category);
      }
      const data = storageUsage.getOverview({ refresh: refresh && !refreshable.includes(category) });
      return json(res, 200, { ok: true, ...data });
    } catch (error) {
      return json(res, 500, { ok: false, error: error && error.message || '读取存储占用失败 请重试' });
    }
  }
  if (req.method === 'POST' && p === '/api/storage/auto-cleanup') {
    return readBody(req).then((body) => {
      try {
        const autoCleanup = storageUsage.setAutoCleanup(body);
        return json(res, 200, { ok: true, autoCleanup });
      } catch (error) {
        return json(res, 400, { ok: false, error: (error && error.message) || '自动清理设置无效' });
      }
    }).catch(() => json(res, 400, { ok: false, error: '自动清理设置无效' }));
  }
  if (req.method === 'POST' && p === '/api/storage/logs/cleanup') {
    return readBody(req).then((body) => {
      if (!body || (body.preview !== true && body.confirm !== true)) {
        return json(res, 400, { ok: false, error: '清理请求无效' });
      }
      if (body.preview === true) return json(res, 200, { ok: true, preview: true, ...storageUsage.previewLogCleanup() });
      return json(res, 200, { ok: true, ...storageUsage.runLogCleanup() });
    }).catch((error) => json(res, 500, { ok: false, error: error && error.message || '清理旧日志失败 请重试' }));
  }
  if (req.method === 'POST' && p === '/api/storage/backups/cleanup') {
    return readBody(req).then((body) => {
      if (!body || (body.preview !== true && body.confirm !== true)) {
        return json(res, 400, { ok: false, error: '清理请求无效' });
      }
      const cleanupOptions = {};
      if (body.keepCount !== undefined) {
        const rawKeepCount = body.keepCount;
        if (rawKeepCount === null || rawKeepCount === '' || typeof rawKeepCount === 'boolean') {
          return json(res, 400, { ok: false, error: '保留份数必须是 0 到 100 的整数' });
        }
        const keepCount = Number(rawKeepCount);
        if (!Number.isInteger(keepCount) || keepCount < 0 || keepCount > 100) {
          return json(res, 400, { ok: false, error: '保留份数必须是 0 到 100 的整数' });
        }
        cleanupOptions.keepCount = keepCount;
      }
      if (body.maxAgeDays !== undefined) {
        const maxAgeDays = Number(body.maxAgeDays);
        if (!Number.isFinite(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 365) {
          return json(res, 400, { ok: false, error: '保留天数必须在 1 到 365 之间' });
        }
        cleanupOptions.maxAgeDays = maxAgeDays;
      }
      if (body.preview === true) {
        return json(res, 200, { ok: true, preview: true, ...storageUsage.previewSyncBackupCleanup(cleanupOptions) });
      }
      return json(res, 200, { ok: true, ...storageUsage.runSyncBackupCleanup(cleanupOptions) });
    }).catch((error) => json(res, 500, { ok: false, error: error && error.message || '清理旧备份失败 请重试' }));
  }
  if (req.method === 'POST' && p === '/api/storage/client-temp/cleanup') {
    return readBody(req).then((body) => {
      if (!body || (body.preview !== true && body.confirm !== true)) {
        return json(res, 400, { ok: false, error: '清理请求无效' });
      }
      if (process.platform !== 'win32' || PROFILE.customTarget || !PROFILE.capabilities || !PROFILE.capabilities.clientTempCleanup) {
        return json(res, 400, { ok: false, error: '当前客户端不支持清理客户端临时文件' });
      }
      if (body.preview === true) {
        return Promise.resolve(storageUsage.previewClientTempCleanup())
          .then((data) => json(res, 200, { ok: true, preview: true, ...data }));
      }
      return Promise.resolve(storageUsage.runClientTempCleanup())
        .then((result) => json(res, 200, { ok: true, ...result }));
    }).catch((error) => json(res, 500, { ok: false, error: error && error.message || '清理临时文件失败 请重试' }));
  }

  if (req.method === 'POST' && p === '/api/storage/open-client-dir') {
    try {
      const root = storageUsage && storageUsage.layout && Array.isArray(storageUsage.layout.clientDataRoots)
        ? storageUsage.layout.clientDataRoots.find((item) => item && item.key === 'dataRoot' && item.path)
        : null;
      const dir = root ? path.resolve(root.path) : '';
      if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return json(res, 404, { ok: false, error: '未找到客户端数据目录' });
      }
      if (IS_WIN) spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
      else if (IS_LINUX) spawn('xdg-open', [dir], { detached: true, stdio: 'ignore' }).unref();
      else spawn('open', [dir], { detached: true, stdio: 'ignore' }).unref();
      return json(res, 200, { ok: true });
    } catch (error) {
      return json(res, 500, { ok: false, error: (error && error.message) || '无法打开客户端数据目录' });
    }
  }

  if (req.method === 'GET' && p === '/api/client-launch-settings') {
    return json(res, 200, { ok: true, ...readClientLaunchSettings(DATA_DIR, PROFILE.id, process.platform) });
  }

  if (req.method === 'POST' && p === '/api/client-launch-settings') {
    return readBody(req).then((body) => {
      try {
        return json(res, 200, { ok: true, ...setClientLaunchSettings(DATA_DIR, PROFILE.id, body, process.platform) });
      } catch (error) {
        if (error && error.statusCode === 400) return json(res, 400, { ok: false, error: error.message });
        return json(res, 500, { ok: false, error: '保存设置失败 请重试' });
      }
    });
  }

  // 诊断：保存一份不含 token 的本地快照，便于用户在异常机器上直接提供文件排查。
  if (req.method === 'GET' && p === '/api/diagnostics') {
    return writeDiagnosticsSnapshot('api-get').then((snapshot) => json(res, 200, { ok: true, file: DIAGNOSTICS_FILE, diagnostics: snapshot }));
  }
  if (req.method === 'POST' && p === '/api/diagnostics') {
    return writeDiagnosticsSnapshot('api-post').then((snapshot) => json(res, 200, { ok: true, file: DIAGNOSTICS_FILE, diagnostics: snapshot }));
  }

  if (req.method === 'POST' && p === '/api/accounts/primary') {
    return readBody(req).then((body) => {
      try { return json(res, 200, { ok: true, primaryUid: primaryAccountStore.set(body.uid) }); }
      catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/accounts/note') {
    return readBody(req).then((body) => {
      try { return json(res, 200, { ok: true, account: setAccountNote(DATA_DIR, body) }); }
      catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/accounts/order') {
    return readBody(req).then((body) => {
      try { return json(res, 200, { ok: true, accountOrder: setAccountOrder(DATA_DIR, body) }); }
      catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  // 导入本机官方客户端当前登录态：不重启客户端、不代换票，只把已经存在于本机的
  // 登录文件同步进账号池，适合官方客户端已经登录但 WorkDaddy 还没有该账号的场景。
  if (req.method === 'POST' && p === '/api/accounts/import-local') {
    return (async () => {
      try {
        if (!PROFILE.capabilities || !PROFILE.capabilities.accounts) {
          return json(res, 400, { ok: false, error: '当前客户端不支持账号管理' });
        }
        const before = listAccounts(DATA_DIR).map((account) => String(account.uid));
        if (PROFILE.kind === 'codebuddy' && typeof syncCodeBuddyAuth === 'function') {
          try { await syncCodeBuddyAuth(); }
          catch (error) { log(`[import-local] 同步宿主登录态失败: ${error.message}`); }
        }
        if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
        if (typeof invalidateCurrentAccountCache === 'function') invalidateCurrentAccountCache();
        const info = backupCurrent(DATA_DIR, log);
        const after = listAccounts(DATA_DIR);
        const added = after.filter((account) => !before.includes(String(account.uid)));
        const currentNow = currentAccount();
        // 本机登录态可能来自重新登录后的官方客户端：清掉旧链留下的运行期缓存与
        // 失效/吊销结论，否则账号卡片仍会按旧的拒绝记录显示不可用。
        const refreshedUids = new Set(added.map((account) => String(account.uid)));
        if (currentNow && currentNow.uid) refreshedUids.add(String(currentNow.uid));
        for (const uid of refreshedUids) {
          if (!uid) continue;
          try {
            if (typeof backupAuthRuntimeCache !== 'undefined' && backupAuthRuntimeCache && typeof backupAuthRuntimeCache.delete === 'function') {
              backupAuthRuntimeCache.delete(uid);
            }
          } catch (_) {}
          try { if (typeof clearTokenRejected === 'function') clearTokenRejected(uid); } catch (_) {}
        }
        if (added.length) {
          try { notifyAccountsUpdated(); } catch (_) {}
        }
        log(`[import-local] 已备份本机登录态 新增账号 ${added.length} 个`);
        return json(res, 200, {
          ok: true,
          added: added.length,
          total: after.length,
          addedUids: added.map((account) => String(account.uid)),
          current: currentNow,
          backedUp: Number(info && info.backedUp) || 0,
        });
      } catch (error) {
        return json(res, 400, { ok: false, error: (error && error.message) || String(error) });
      }
    })();
  }

  // The official check-in endpoint is idempotent and reports "already
  // checked in" for a check-in completed outside WorkDaddy.  Reconcile the
  // currently logged-in account by default; after a new day, also reconcile
  // other accounts with unknown status when all-account check-in automation is
  // enabled so every card updates without waiting for the hourly task.
  if (req.method === 'POST' && p === '/api/accounts/checkin-sync') {
    return readBody(req).then(async (body) => {
      try {
        if (!PROFILE.capabilities.accounts || PROFILE.capabilities.checkin === false) {
          return json(res, 400, { ok: false, error: '当前客户端不支持账号签到' });
        }
        const current = currentAccount();
        const currentUid = String(current && current.uid || '').trim();
        const requestedUids = Array.isArray(body && body.uids)
          ? Array.from(new Set(body.uids.map((value) => String(value || '').trim()).filter(Boolean)))
          : null;
        if (requestedUids && requestedUids.length) {
          if (requestedUids.some((uid) => !/^[A-Za-z0-9_-]{1,128}$/.test(uid))) {
            return json(res, 400, { ok: false, error: 'uid 格式无效' });
          }
          const accounts = listAccountsWithRuntimeTokenCache();
          const byUid = new Map(accounts.map((account) => [String(account.uid || ''), account]));
          if (requestedUids.some((uid) => !byUid.has(uid))) {
            return json(res, 404, { ok: false, error: '账号不存在' });
          }
          if (requestedUids.some((uid) => uid !== currentUid)) {
            const automationEnabled = readCurrentAutomations().some((task) => task && task.enabled && stepsContainCheckin(task.steps));
            if (!automationEnabled) {
              return json(res, 400, { ok: false, error: '未开启签到自动化时仅支持同步当前账号' });
            }
          }
          const results = new Array(requestedUids.length);
          let next = 0;
          const worker = async () => {
            for (;;) {
              const index = next++;
              if (index >= requestedUids.length) return;
              const uid = requestedUids[index];
              const account = byUid.get(uid);
              if (account && account.authRejected === true) {
                results[index] = { uid, ok: false, reason: 'auth-expired', code: 401, message: '登录身份过期' };
                continue;
              }
              try {
                const result = await claimDailyForUid(uid);
                results[index] = Object.assign({ uid }, result || { ok: false, reason: 'empty' });
              } catch (error) {
                results[index] = { uid, ok: false, reason: 'error', message: (error && error.message) || String(error) };
              }
            }
          };
          const concurrency = Math.min(3, Math.max(requestedUids.length, 1));
          await Promise.all(Array.from({ length: concurrency }, () => worker()));
          if (results.some((item) => item && (item.ok || item.skipped))) notifyAccountsUpdated();
          return json(res, 200, { ok: true, results });
        }
        const requestedUid = String(body && body.uid || '').trim();
        const uid = requestedUid || currentUid;
        if (!uid || (current && requestedUid && requestedUid !== currentUid)) {
          return json(res, 400, { ok: false, error: '签到状态同步仅支持当前账号' });
        }
        const result = await claimDailyForUid(uid);
        // 签到成功后主动通知面板刷新，避免账号卡片等下一轮长轮询才更新。
        if (result && result.ok) notifyAccountsUpdated();
        return json(res, 200, { ok: true, result });
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message });
      }
    });
  }

  // Renderer reports only the structured model-rate-limit fields. Never accept
  // raw provider errors, prompts, response bodies, or credentials here.
  if (req.method === 'POST' && p === '/api/model-rate-limit') {
    return readBody(req).then(async (body) => {
      try {
        const uid = String(body && body.uid || '').trim();
        const modelId = String(body && body.modelId || '').trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
          log('[model-rate-limit] WARN 拒绝上报: invalid-uid');
          return json(res, 400, { ok: false, error: 'uid 格式无效' });
        }
        if (!/^[^\x00-\x1F\x7F]{1,160}$/.test(modelId)) {
          log('[model-rate-limit] WARN 拒绝上报: invalid-model-id');
          return json(res, 400, { ok: false, error: '模型 ID 无效' });
        }
        const account = listAccounts(DATA_DIR).find((item) => String(item.uid) === uid);
        if (!account) {
          log('[model-rate-limit] WARN 拒绝上报: account-not-found');
          return json(res, 404, { ok: false, error: '账号不存在' });
        }
        const reasonCode = body && body.reasonCode === null ? null : Number(body && body.reasonCode);
        if (![6000, 6004].includes(reasonCode)) {
          log('[model-rate-limit] WARN 拒绝上报: unsupported-reason-code');
          return json(res, 400, { ok: false, error: '仅记录用量限制 code 6004 和请求受限 code 6000' });
        }
        const now = Date.now();
        const resetAt = body && body.resetAt === null ? null : Number(body && body.resetAt);
        if (resetAt !== null && (!Number.isSafeInteger(resetAt) || resetAt < now - 86400000 || resetAt > now + 90 * 86400000)) {
          log('[model-rate-limit] WARN 拒绝上报: invalid-reset-time');
          return json(res, 400, { ok: false, error: '解封时间无效' });
        }
        // 渲染端报错自带「请求发出时间」。切号后重新注入或刷新页面，会把上个账号留在
        // 会话记录里的 429 一起带回来，此时登录态已经是新账号，按当前 uid 归档就会记错人。
        // 请求发出时间早于最后一次切号，说明这次报错是旧账号发出的，丢弃并留下诊断日志。
        const errorStartedAt = Number(body && body.errorStartedAt);
        if (Number.isFinite(errorStartedAt) && errorStartedAt > 0) {
          if (!Number.isSafeInteger(errorStartedAt) || errorStartedAt > now + 300000 || errorStartedAt < now - 90 * 86400000) {
            log('[model-rate-limit] WARN 拒绝上报: invalid-error-start-time');
            return json(res, 400, { ok: false, error: '报错时间无效' });
          }
          if (accountSwitchWatermark && errorStartedAt < accountSwitchWatermark) {
            log('[model-rate-limit] 丢弃切号前的渲染端限速事件: uid=' + uid.slice(0, 8) +
              ' model=' + modelId +
              ' errorStartedAt=' + new Date(errorStartedAt).toISOString() +
              ' switchedAt=' + new Date(accountSwitchWatermark).toISOString());
            return json(res, 200, { ok: true, skipped: 'before-account-switch' });
          }
        }
        // 跨账号去重只压面板重复限流提示与切号带来的旧 429，不挡本账号自己的额度反推：
        // 反推按本账号账单隔离、落在自己 uid 下，别的账号触发不能代替本账号学习额度。
        const duplicateElsewhere = resetAt !== null && await CREDIT_USAGE_STORE.hasModelRateLimitElsewhere({ uid, modelId, resetAt, reasonCode, now });
        const observedAt = Date.now();
        if (!duplicateElsewhere) {
          await CREDIT_USAGE_STORE.saveModelRateLimit({
            uid, modelId,
            modelName: String(body && body.modelName || '').slice(0, 256),
            resetAt,
            observedAt,
            source: String(body && body.source || 'renderer-error').slice(0, 80),
            reasonCode,
          });
        }
        if (reasonCode === MODEL_QUOTA_EXHAUST_REASON) {
          // 撞到今日用量上限就当场反推额度并落库：账单此刻最完整，也免得必须切过去
          // 打开额度面板才生成估值，导致别的账号共享不到这份结果。反推失败不能影响限流记录。
          // 即使这次被判跨账号重复，也要反推——否则本账号永远只能借用别人的估值。
          try {
            await refreshAccountBilling(uid, { from: Date.now() - 2 * MODEL_QUOTA_PERIOD_MS });
            await saveModelQuotaEstimateForLimit({ uid, modelId, observedAt, resetAt });
          } catch (error) {
            log('[quota] 上报时反推额度失败: ' + String(error && error.message || error).slice(0, 160));
          }
        }
        return json(res, 200, duplicateElsewhere
          ? { ok: true, skipped: 'duplicate-across-accounts' }
          : { ok: true });
      } catch (error) {
        log('[model-rate-limit] WARN 写入失败: storage-error');
        return json(res, 400, { ok: false, error: error.message });
      }
    });
  }

  // 渲染端看到某模型刚刚跑完一次正常回复时，用成功回执解除该模型的限流标记：
  // 能被成功调用就不是「限流中」，切号错记和官方提前解封都会留下这种过期记录。
  if (req.method === 'POST' && p === '/api/model-rate-limit/clear') {
    return readBody(req).then(async (body) => {
      try {
        const uid = String(body && body.uid || '').trim();
        const modelId = String(body && body.modelId || '').trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
          log('[model-rate-limit] WARN 拒绝解除: invalid-uid');
          return json(res, 400, { ok: false, error: 'uid 格式无效' });
        }
        if (!/^[^\x00-\x1F\x7F]{1,160}$/.test(modelId)) {
          log('[model-rate-limit] WARN 拒绝解除: invalid-model-id');
          return json(res, 400, { ok: false, error: '模型 ID 无效' });
        }
        if (!listAccounts(DATA_DIR).some((item) => String(item.uid) === uid)) {
          log('[model-rate-limit] WARN 拒绝解除: account-not-found');
          return json(res, 404, { ok: false, error: '账号不存在' });
        }
        const removed = await CREDIT_USAGE_STORE.clearModelRateLimit({ uid, modelId, clearedAt: Date.now() });
        log('[model-rate-limit] 成功回执解除限流: uid=' + uid.slice(0, 8) + ' model=' + modelId + ' removed=' + removed);
        if (removed > 0) notifyAccountsUpdated();
        return json(res, 200, { ok: true, removed });
      } catch (error) {
        log('[model-rate-limit] WARN 解除失败: storage-error');
        return json(res, 400, { ok: false, error: error.message });
      }
    });
  }

  if (req.method === 'POST' && p === '/api/accounts/refresh-tokens') {
    return refreshAllAccountTokensOnPanelOpen()
      .then((result) => json(res, 200, result))
      .catch((error) => {
        log('[token-refresh] 打开账号面板时刷新全部账号失败: ' + redactDiagnosticText(error && error.message || error, 300));
        return json(res, 500, { ok: false, error: '账号 token 刷新失败' });
      });
  }

  // 账号设置里的凭据续期提前量：3 / 7 / 14 天，默认 7 天。
  // 存在四个产品共用的数据根目录，任一端修改后其余产品下次读取立即生效。
  if (req.method === 'GET' && p === '/api/token-refresh-settings') {
    return json(res, 200, { ok: true, ...readTokenRefreshSettings(sharedDataDir()) });
  }
  if (req.method === 'POST' && p === '/api/token-refresh-settings') {
    return readBody(req).then((body) => {
      try {
        return json(res, 200, { ok: true, ...setTokenRefreshSettings(sharedDataDir(), body) });
      } catch (error) {
        if (error && error.statusCode === 400) return json(res, 400, { ok: false, error: error.message });
        return json(res, 500, { ok: false, error: '保存设置失败 请重试' });
      }
    });
  }

  // 每日登录态保活的状态查询与手动触发（仍走官方 refresh 接口，按账号当天去重）。
  if (req.method === 'GET' && p === '/api/token-keepalive') {
    return json(res, 200, { ok: true, state: accountTokenKeepaliveState });
  }
  if (req.method === 'POST' && p === '/api/token-keepalive') {
    return runAccountTokenKeepalive('manual')
      .then((result) => json(res, 200, { ok: true, result, state: accountTokenKeepaliveState }))
      .catch((error) => json(res, 500, { ok: false, error: redactDiagnosticText(error && error.message || error, 300) }));
  }

  // Persona contents stay on disk. Only status/source labels reach the panel.
  if (req.method === 'GET' && p === '/api/persona') {
    try {
      if (PROFILE.kind !== 'workbuddy' || !PROFILE.capabilities.accounts) return json(res, 200, { ok: true, eligible: false, status: 'unsupported', sources: [] });
      const current = currentAccount();
      const uid = url.searchParams.get('uid') || String(current && current.uid || '');
      if (!uid) return json(res, 200, { ok: true, eligible: false, status: 'no-account', sources: [] });
      const accounts = listAccounts(DATA_DIR);
      if (current && !accounts.some(a => String(a.uid) === String(current.uid))) accounts.push(current);
      return json(res, 200, { ok: true, ...inspectPersona({ dataRoot: PROFILE.dataRoot, targetUid: uid, accounts }) });
    } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
  }

  if (req.method === 'GET' && p === '/api/persona/settings') {
    try {
      if (PROFILE.kind !== 'workbuddy' || !PROFILE.capabilities.accounts) return json(res, 200, { ok: true, supported: false });
      const current = currentAccount();
      const accounts = listAccounts(DATA_DIR);
      if (current && !accounts.some(a => String(a.uid) === String(current.uid))) accounts.push(current);
      return json(res, 200, { ok: true, supported: true, ...readPersonaSettings(DATA_DIR),
        currentUid: String(current && current.uid || ''), sources: listPersonaSources({ dataRoot: PROFILE.dataRoot, accounts }) });
    } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
  }

  if (req.method === 'POST' && p === '/api/persona/settings') {
    return readBody(req).then(async body => {
      let release = null;
      try {
        if (PROFILE.kind !== 'workbuddy' || !PROFILE.capabilities.accounts) throw new Error('当前客户端不支持同步个性化');
        release = await assertAccountSwitchIdle();
        if (body.dismissNotice === true) return json(res, 200, { ok: true, ...dismissPersonaNotice(DATA_DIR) });
        const current = currentAccount();
        if (!current) throw new Error('请先登录账号');
        if (body.currentUid !== String(current.uid)) throw new Error('当前账号已变化 请重新打开设置');
        const accounts = listAccounts(DATA_DIR);
        if (!accounts.some(a => String(a.uid) === String(current.uid))) accounts.push(current);
        const result = configurePersona({ dataRoot: PROFILE.dataRoot, backupRoot: DATA_DIR, accounts,
          currentUid: String(current.uid), mode: body.mode, sourceUid: body.sourceUid, revision: body.revision });
        let reloaded = false;
        if (result.changed) {
          try { await reloadWorkBuddyPage({ waitForInjection: false, account: current }); reloaded = true; } catch (_) {}
        }
        return json(res, 200, { ok: true, ...result.settings, reloaded, reloadRequired: result.changed && !reloaded });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      finally { if (release) release(); }
    });
  }

  if (req.method === 'POST' && p === '/api/persona-copy') {
    return readBody(req).then(async (body) => {
      let release = null;
      try {
        if (PROFILE.kind !== 'workbuddy' || !PROFILE.capabilities.accounts) throw new Error('当前客户端不支持个性化设置修复');
        release = await assertAccountSwitchIdle();
        const current = currentAccount();
        const accounts = listAccounts(DATA_DIR);
        if (current && !accounts.some(a => String(a.uid) === String(current.uid))) accounts.push(current);
        if (readPersonaSettings(DATA_DIR).mode === 'shared') throw new Error('共享模式下请在账号设置中选择来源');
        const result = copyPersona({ dataRoot: PROFILE.dataRoot, backupRoot: DATA_DIR, accounts,
          targetUid: body.uid, sourceUid: body.sourceUid, confirmed: body.confirmed, revision: body.revision });
        let reloaded = false;
        if (current && String(current.uid) === body.uid) {
          try { await reloadWorkBuddyPage({ waitForInjection: false, account: current }); reloaded = true; }
          catch (_) { /* The disk repair is complete; report reload separately. */ }
        }
        log('[persona] 个性化设置复制完成 已保留修复前备份');
        return json(res, 200, { ok: true, files: result.files, backedUp: true, reloaded,
          hint: reloaded ? '个性化设置已复制并刷新窗口' : '个性化设置已复制 下次刷新窗口后生效' });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      finally { if (release) release(); }
    });
  }

  // 官方 CodeBuddy CLI 插件（scripts/codebuddy-cli-bridge.js）接口：不打开客户端也能签到、查状态与切号。
  // /api/cli/challenge 是唯一公开的握手：用 API_TOKEN 对客户端随机数做 HMAC，让桥接先确认对端身份再发送 token。
  if (req.method === 'GET' && p === '/api/cli/challenge') {
    const nonce = String(url.searchParams.get('nonce') || '').trim();
    if (!/^[a-f0-9]{16,128}$/i.test(nonce)) return json(res, 400, { ok: false, error: 'nonce 无效' });
    const signature = crypto.createHmac('sha256', API_TOKEN).update(nonce).digest('hex');
    return json(res, 200, { ok: true, cli: 1, profile: PROFILE.id, nonce, signature });
  }
  // 其余 /api/cli/* 全部需要当前 profile 的 X-WorkDaddy-Token。
  if (req.method === 'GET' && p === '/api/cli/ping') {
    return json(res, 200, {
      ok: true,
      cli: 1,
      profile: PROFILE.id,
      profileName: PROFILE.name,
      appName: PROFILE.appName,
      kind: PROFILE.kind,
      version: DAEMON_VERSION,
      dataDir: DATA_DIR,
      authFile: AUTH_FILE,
    });
  }

  if (req.method === 'POST' && p === '/api/cli/checkin') {
    return readBody(req).then(async (body) => {
      try {
        if (!PROFILE.capabilities.accounts || PROFILE.capabilities.checkin === false) {
          return json(res, 400, { ok: false, error: '当前客户端不支持账号签到' });
        }
        const requestedUid = String(body && body.uid || '').trim();
        if (requestedUid && !/^[A-Za-z0-9_-]{1,128}$/.test(requestedUid)) {
          return json(res, 400, { ok: false, error: 'uid 格式无效' });
        }
        const accounts = listAccountsWithRuntimeTokenCache();
        if (requestedUid && !accounts.some((account) => String(account.uid) === requestedUid)) {
          return json(res, 404, { ok: false, error: '账号不存在' });
        }
        const targets = requestedUid
          ? accounts.filter((account) => String(account.uid) === requestedUid)
          : accounts;
        const results = new Array(targets.length);
        let next = 0;
        const worker = async () => {
          for (;;) {
            const index = next++;
            if (index >= targets.length) return;
            const account = targets[index];
            const uid = String(account.uid);
            // 已确认失效的凭据不再打官方接口：直接返回过期状态，面板/CLI 展示需要重新登录。
            if (account.authRejected === true) {
              results[index] = { uid, ok: false, reason: 'auth-expired', code: 401, message: '登录身份过期' };
              continue;
            }
            try {
              const result = await claimDailyForUid(uid);
              results[index] = Object.assign({ uid }, result || { ok: false, reason: 'empty' });
            } catch (error) {
              results[index] = { uid, ok: false, reason: 'error', message: (error && error.message) || String(error) };
            }
          }
        };
        const concurrency = Math.min(3, Math.max(targets.length, 1));
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        if (results.some((item) => item && (item.ok || item.skipped))) notifyAccountsUpdated();
        return json(res, 200, { ok: true, results });
      } catch (error) {
        return json(res, 500, { ok: false, error: (error && error.message) || String(error) });
      }
    });
  }

  if (req.method === 'POST' && p === '/api/cli/switch') {
    return readBody(req).then(async (body) => {
      const uid = String(body && body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      // CLI 切号与面板切号/假退出/删除/导入共用同一把互斥锁：避免两个切号事务并发
      // 写宿主与 CLI 登录文件，或切号途中被其它入口用旧快照覆盖（issue #117）。
      let releaseCliSwitch = null;
      try {
        if (typeof assertAccountSwitchIdle === 'function') releaseCliSwitch = await assertAccountSwitchIdle();
      } catch (error) {
        return json(res, 409, { ok: false, error: (error && error.message) || '账号正在切换 请稍后重试' });
      }
      try {
      const current = currentAccount();
      const exists = listAccountsWithRuntimeTokenCache().some((account) => String(account.uid) === uid)
        || !!(current && String(current.uid) === uid);
      if (!exists) return json(res, 404, { ok: false, error: '账号不存在' });
      // CodeDaddy 未连接宿主时无法调用原生认证服务：直接走离线登录文件切换 + 下次打开自动应用。
      if (PROFILE.kind === 'codebuddy' && !codeBuddyClientConnected()) {
        try {
          return json(res, 200, await writeOfflineCodeBuddySwitch(uid));
        } catch (error) {
          return json(res, 409, { ok: false, code: (error && error.code) || '', error: (error && error.message) || String(error) });
        }
      }
      // 已经是当前账号（幂等切号）：不重放完整切号事务，只把官方 CLI 登录文件按官方格式对齐到
      // 当前账号（保留 id/converted/扁平字段）。不能交给桥接做原始字节覆盖，否则 CLI 文件
      // 会被写成 CodeDaddy 的 native-current 结构，丢掉官方 CLI 需要的顶层字段。
      if (PROFILE.kind === 'codebuddy' && current && String(current.uid) === uid) {
        try {
          const synced = await syncCodeBuddyAuth();
          if (synced && synced.account && accountIdentity(synced.account) === uid) {
            let cliSync = null;
            try {
              let session = synced;
              if (typeof adoptNewerPeerSession === 'function') session = adoptNewerPeerSession(session);
              if (typeof reconcileCodeBuddyCliAuth === 'function') cliSync = reconcileCodeBuddyCliAuth(session, { clearLogoutMarker: true });
            } catch (_) {}
            let cliAuthSynced = false;
            try {
              const cli = readCodeBuddyCliAuthSession();
              cliAuthSynced = !!(cli && cli.session && cli.session.account
                && accountIdentity(cli.session.account) === uid
                && sessionDomainMatchesProfile(cli.session));
            } catch (_) {}
            return json(res, 200, {
              ok: true,
              uid,
              nickname: wdCompatText((synced.account && synced.account.nickname) || (current && current.nickname) || ''),
              offline: false,
              unchanged: true,
              nativeSwitched: false,
              cliAuthSynced,
              cliAuthFile: (cliSync && cliSync.file) || resolveCodeBuddyCliAuthFile(),
              hint: '已是当前账号 官方 CLI 登录文件已对齐',
            });
          }
        } catch (_) {}
      }
      try {
        const acct = await switchAccountForProfile(uid);
        invalidateCurrentAccountCache();
        invalidateAutomationsCache();
        wakeAutomationScheduler();
        return json(res, 200, {
          ok: true,
          uid,
          nickname: (acct && acct.nickname) || '',
          offline: false,
          nativeSwitched: !!(acct && acct.nativeSwitched),
          cliAuthSynced: !!(acct && acct.cliAuthSynced),
          cliAuthFile: (acct && acct.cliAuthFile) || '',
          hint: acct && acct.nativeSwitched ? '已切换账号 原生登录态已生效' : '已切换账号',
        });
      } catch (error) {
        const message = (error && error.message) || String(error);
        const code = (error && error.code) || '';
        if (isCodeBuddyOfflineSwitchError(error)) {
          try {
            return json(res, 200, await writeOfflineCodeBuddySwitch(uid));
          } catch (offlineError) {
            return json(res, 409, { ok: false, code: (offlineError && offlineError.code) || '', error: (offlineError && offlineError.message) || String(offlineError) });
          }
        }
        const status = code === 'ACCOUNT_CREDENTIAL_REVOKED' || code === 'ACCOUNT_HOST_DOMAIN_MISMATCH' || code === 'ACCOUNT_FOREIGN_CHAIN' || code === 'ACCOUNT_CREDENTIAL_PENDING' ? 409 : 500;
        return json(res, status, { ok: false, code, error: message });
      }
      } finally {
        if (releaseCliSwitch) { try { releaseCliSwitch(); } catch (_) {} }
      }
    });
  }

  if (req.method === 'GET' && p === '/api/accounts') {
    const accounts = listAccountsWithRuntimeTokenCache();
    const accountsRevision = accountsUpdateRevision;
    const tokenRefresh = readTokenRefreshSettings(sharedDataDir());
    const checkinAutomationEnabled = readCurrentAutomations().some(task => task.enabled && stepsContainCheckin(task.steps));
    const sharedPoolEnabled = !!(PROFILE.capabilities && PROFILE.capabilities.sharedPool) && readSharedSessionPool(DATA_DIR).enabled;
    const cache = loadCheckinCache();
    const today = todayStr();
    return CREDIT_USAGE_STORE.listDailyCheckins(accounts.map((a) => a.uid), today)
      .catch((error) => {
        log('[checkin] 读取 SQLite 标记失败: ' + error.message);
        return {};
      })
      .then((dbCheckins) => {
        const enriched = accounts.map((a) => {
          const c = dbCheckins[a.uid] || cache[a.uid];
          const checked = c && c.ok && (c.verified === true || classifyCheckinResult({ httpOk: true, code: c.code, message: c.message }).ok)
            ? c
            : null;
          const cachedCredit = isAccountIdentityExpired(a) ? {} : accountCreditCache.get(a.uid);
          const creditsFetchedAt = cachedCredit && cachedCredit.creditsFetchedAt != null ? cachedCredit.creditsFetchedAt : null;
          // 凭据本地解不开或服务端拒过：签到/连登都查不了，卡片不能一直显示读取中。
          // 服务端拒绝包括内存里刚被 401 拒的，以及刷新接口持久标记为失效的备份。
          const authRejected = a.authRejected === true || isTokenRejected(a.uid);
          return Object.assign({}, a, { creditSegments: [] }, cachedCredit || {}, {
            authRejected,
            checkinUnavailable: authRejected || a.tokenUsable === false || a.credentialVerified === false,
            creditsFetchedAt,
            creditsStale: creditsFetchedAt == null || cachedCredit.creditsStale === true,
            // 今天还没有任何签到查询记录时不下发 checkin（JSON 省略该键）：面板据此显示
            // 「读取中」，不能把没查过的账号谎报成未签到。查过但今天没签到才发 null。
            checkin: c && c.date === today ? checkinDisplayValue(checked, today) : undefined,
            activityStreak: growthStreakCache.peek(a.uid) ||
              (authRejected || a.tokenUsable === false || a.credentialVerified === false ? { status: 'unavailable' } : null),
          });
        });
        return CREDIT_USAGE_STORE.listModelRateLimits(accounts.map((a) => a.uid), Date.now()).catch((error) => {
            log('[model-rate-limit] 读取 SQLite 标记失败: ' + error.message);
            return {};
          })
        .then((modelRateLimits) => {
          const withLimits = enriched.map((account) => Object.assign({}, account, { modelRateLimits: modelRateLimits[account.uid] || [] }));
          return listDailyUsage(withLimits, today)
          .then((summaries) => {
            const withUsage = withLimits.map((account) => summaries[account.uid]
              ? Object.assign({}, account, { todayUsage: summaries[account.uid] })
              : account);
            return json(res, 200, { ok: true, accountsRevision, checkinAutomationEnabled, sharedPoolEnabled, current: currentAccount(), primaryUid: primaryAccountStore.get(), accountOrder: getAccountOrder(DATA_DIR), accounts: withUsage, tokenRefresh, tokenKeepalive: accountTokenKeepaliveState });
          })
          .catch((error) => {
            log('[credits-usage] 读取本地今日用量失败: ' + error.message);
            return json(res, 200, { ok: true, accountsRevision, checkinAutomationEnabled, sharedPoolEnabled, current: currentAccount(), primaryUid: primaryAccountStore.get(), accountOrder: getAccountOrder(DATA_DIR), accounts: withLimits, tokenRefresh, tokenKeepalive: accountTokenKeepaliveState });
          });
        });
      });
  }

  // 查询指定账号的剩余积分（v2 全量资源 Account 汇总）
