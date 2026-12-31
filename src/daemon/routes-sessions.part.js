  if (req.method === 'GET' && p === '/api/sessions/sync-backups') {
    return json(res, 200, { ok: true, backups: sessionSync.inspectSyncBackups(syncBackupRoot) });
  }
  if (req.method === 'POST' && p === '/api/sessions/sync-backups/cleanup') {
    return readBody(req).then((body) => {
      const requestedDays = Number(body && body.maxAgeDays);
      const maxAgeDays = Number.isFinite(requestedDays) ? Math.min(365, Math.max(1, requestedDays)) : 30;
      const result = sessionSync.pruneSyncBackups(syncBackupRoot, { maxAgeMs: maxAgeDays * 24 * 60 * 60 * 1000 });
      return json(res, 200, { ok: true, removed: result.removed, retainedRecovery: result.retainedRecovery, maxAgeDays, backups: sessionSync.inspectSyncBackups(syncBackupRoot) });
    }).catch((error) => json(res, 400, { ok: false, error: error.message }));
  }

  // 会话列表：GET /api/sessions?uid=<账号uid>&range=today|7d|30d|all（uid 缺省=当前账号；uid=空=全部账号）
  // 官方 WorkBuddy 关闭客户端后 spaces 表仍然可读；这里只读，不写任何结构。
  // 15 秒缓存与侧边栏映射一致：新建/重命名空间不需要立刻反映到面板，但也不能每次
  // 刷新都查三张表。
  async function readOfficialSpaceIndex() {
    if (spaceIndexCache.value && Date.now() - spaceIndexCache.at < SIDEBAR_MAPS_CACHE_MS) return spaceIndexCache.value;
    try {
      const tables = await sqliteQuery("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('spaces', 'space_folders');");
      if (!tables.some((row) => row.name === 'spaces')) {
        spaceIndexCache = { at: Date.now(), value: emptySpaceIndex() };
        return spaceIndexCache.value;
      }
      let spaces;
      try {
        spaces = await sqliteQuery(
          'SELECT id, user_id, name, primary_folder_path, create_folder_path, pinned, sort_order, source_kind FROM spaces WHERE deleted_at IS NULL OR deleted_at < 0;'
        );
      } catch (_) {
        // 老版本 WorkBuddy 的 spaces 表没有 source_kind 列。
        spaces = await sqliteQuery(
          'SELECT id, user_id, name, primary_folder_path, create_folder_path, pinned, sort_order FROM spaces WHERE deleted_at IS NULL OR deleted_at < 0;'
        );
      }
      let folders = [];
      if (tables.some((row) => row.name === 'space_folders')) {
        folders = await sqliteQuery('SELECT space_id, path FROM space_folders ORDER BY space_id, path;').catch(() => []);
      }
      spaceIndexCache = { at: Date.now(), value: buildSpaceIndex(spaces, folders) };
      spaceIndexStaleSince = 0;
      return spaceIndexCache.value;
    } catch (error) {
      log('[sessions] 读取官方空间信息失败 按工作目录分组: ' + error.message);
      if (!spaceIndexStaleSince) spaceIndexStaleSince = Date.now();
      const previous = spaceIndexCache.value;
      const keepPrevious = previous && previous.supported && Date.now() - spaceIndexStaleSince < SPACE_INDEX_STALE_MAX_MS;
      spaceIndexCache = { at: Date.now(), value: keepPrevious ? previous : emptySpaceIndex() };
      return spaceIndexCache.value;
    }
  }

  // 老版本 WorkBuddy 的 sessions 表没有 space_id；探测一次后缓存，避免每条查询都
  // 依赖可能不存在的列。
  async function sessionHasSpaceColumn() {
    if (sessionSpaceColumnCache !== null) return sessionSpaceColumnCache;
    try {
      const columns = await sqliteQuery('PRAGMA table_info(sessions);');
      sessionSpaceColumnCache = columns.some((column) => column.name === 'space_id');
      return sessionSpaceColumnCache;
    } catch (_) {
      // 数据库被占用时不要缓存失败结果，下一次刷新还要能探测到 space_id。
      return false;
    }
  }

  if (req.method === 'GET' && p === '/api/sessions') {
    normalizeAutoCopyLineages(DATA_DIR);
    const sharedPool = (PROFILE.capabilities && PROFILE.capabilities.sharedPool) ? readSharedSessionPool(DATA_DIR) : { enabled: false };
    const uidParam = url.searchParams.get('uid');
    const uid = uidParam === null ? (((currentAccount() || {}).uid || '').trim()) : uidParam.trim();
    // 「同步所有会话」偏好与会话库是否可读无关：提前算好，缺库空态也能原样回传，
    // 避免面板因为库暂时缺失就把用户的勾选自动取消。
    let autoCopyAll = false;
    try { autoCopyAll = !!getAutoCopyRules(DATA_DIR, uid).allSessions; } catch (_) { autoCopyAll = false; }
    const range = url.searchParams.get('range') || '7d';
    // 面板主动刷新（非静默轮询）时强制丢弃空间索引的 15 秒缓存，下一次读取直接以
    // 官方 spaces 表为准；只重置时间戳，读取失败仍可回退到上一份有效索引。
    // 静默轮询与共享池/账号同步路径的失效逻辑保持不变。
    if (url.searchParams.get('refreshSpaces') === '1') spaceIndexCache.at = 0;
    const rangeMs = sessionRangeMs(range);
    const clauses = ["deleted_at IS NULL", "COALESCE(is_background_automation, 0) = 0"];
    const params = [];
    if (uid) { clauses.push('user_id = ?'); params.push(uid); }
    // 时间筛选和排序按最近活动/修改时间；旧记录缺字段时回退到创建时间。
    // 官方空间（spaces）是分组标题的唯一来源：老库没有 space_id 列时仍按 cwd 兜底。
    return Promise.all([sessionHasSpaceColumn(), readOfficialSpaceIndex(), sessionHasColumn('session_settings')]).then(([hasSpaceColumn, spaceIndex, hasSettingsColumn]) => sqliteQuery(
      "SELECT id, cwd, user_id, title, custom_title, status, created_at, updated_at, last_activity_at, is_playground, project_id" +
      (hasSpaceColumn ? ", space_id" : "") +
      (hasSettingsColumn ? ", session_settings" : "") +
      " FROM sessions WHERE " + clauses.join(' AND ') + " ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC, created_at DESC;",
      params
    )
      .then(async (rows) => {
        // 分组元数据只用于展示：空间被删除或会话还没有 space_id 时保留 cwd 兜底。
        rows.forEach((row) => {
          const space = resolveSessionSpace(row, spaceIndex);
          if (!space) return;
          row.spaceId = space.id;
          row.spaceName = space.name;
          row.spaceOrder = space.order;
          row.spacePinned = space.pinned;
        });
        const rulesByUid = {};
        rows.forEach((row) => {
          const owner = String(row.user_id || '').trim();
          if (!owner || rulesByUid[owner]) return;
          const rules = getAutoCopyRules(DATA_DIR, owner);
          // sessions/workspaces 的 Set 供工作区列判定；判定会话行必须走
          // isAutoCopySessionSelected 用同一份数组口径（含 disabledSessionIds），
          // 否则全量档下 enabled:false 的哨兵与 userDisabled 两种情况都会显示反。
          rulesByUid[owner] = { allSessions: rules.allSessions, sessions: new Set(rules.sessionIds), sessionIds: rules.sessionIds, workspaces: new Set(rules.workspaces.map(workspaceKeyOf)), workspaceList: rules.workspaces, disabledSessionIds: rules.disabledSessionIds || [], lineages: rules.allLineages, branches: new Set(rules.branchSessionIds || []) };
        });
        const lineagesByUid = {}, branchesByUid = {};
        Object.keys(rulesByUid).forEach((owner) => { lineagesByUid[owner] = rulesByUid[owner].lineages; branchesByUid[owner] = rulesByUid[owner].branches; });
        const allSessions = dedupeAutoCopySessionRows(rows, lineagesByUid, branchesByUid).map((row) => {
          const rules = rulesByUid[String(row.user_id || '').trim()] || { allSessions: false, sessions: new Set(), sessionIds: [], workspaces: new Set(), workspaceList: [], disabledSessionIds: [] };
          return Object.assign({}, row, {
            autoCopySession: isAutoCopySessionSelected(
              { allSessions: rules.allSessions, disabledSessionIds: rules.disabledSessionIds, sessionIds: rules.sessionIds, workspaces: rules.workspaceList },
              row
            ),
            autoCopyWorkspace: rules.workspaces.has(workspaceKeyOf(row.cwd)),
          });
        });
        // 时间筛选先算一遍，只用于给体积读取排优先级；真正的列表在剔除预热空会话
        // 之后重新算，否则会出现「组头计数含空记录、列表不含」的口径分裂。
        const rangeRows = rangeMs ? allSessions.filter(row => Number(row.last_activity_at ?? row.updated_at ?? row.created_at) >= rangeMs) : allSessions;
        const visibleIds = new Set(rangeRows.map((row) => String(row.id)));
        const activityById = new Map(allSessions.map((row) => [String(row.id), Number(row.last_activity_at ?? row.updated_at ?? row.created_at) || 0]));
        const sizes = await readSessionSizesCached(allSessions.map(row => String(row.id)), { visible: visibleIds, activityById });
        allSessions.forEach(row => { row.totalBytes = sizes.get(String(row.id)); });
        // 官方预热的空会话在这里一次收口：列表、总大小、空间会话数都由 allSessions
        // 派生，只在前端藏会留下「组头写着 12 条、列表里只有 11 条」的错账。
        const prewarmDropped = [];
        for (let index = allSessions.length - 1; index >= 0; index -= 1) {
          if (isPrewarmedEmptyDraft(allSessions[index], allSessions[index].totalBytes)) prewarmDropped.push(allSessions.splice(index, 1)[0]);
        }
        // 只在数量变化时记一行：静默轮询每几秒一次，逐次记会把 daemon.log 刷满。
        if (prewarmDropped.length !== lastPrewarmDroppedCount) {
          lastPrewarmDroppedCount = prewarmDropped.length;
          if (prewarmDropped.length) log('[sessions] 已隐藏官方预热的空会话 sessions=' + prewarmDropped.length);
        }
        const sessions = rangeMs ? allSessions.filter(row => Number(row.last_activity_at ?? row.updated_at ?? row.created_at) >= rangeMs) : allSessions;
        // Account totals deliberately include sessions hidden by either filter.
        const totalBytes = allSessions.every(row => typeof row.totalBytes === 'number' && Number.isFinite(row.totalBytes))
          ? allSessions.reduce((sum, row) => sum + row.totalBytes, 0) : null;
        // 官方空间列表（含还没有会话的空空间）：用户需要看到侧边栏里的全部空间，
        // 否则新建的空间要等第一条会话才出现在面板里。sessionCount 用未按时间筛选
        // 的 allSessions 统计，前端据此区分「空间本来就是空的」与「当前筛选下没有
        // 会话」——后者不能给用户「空间不存在」的错觉。
        const spaceSessionCount = Object.create(null);
        allSessions.forEach((row) => {
          // 任务会话（is_playground=1）在面板里单独归入「任务」组，不算空间里的
          // 会话；否则只有任务会话的空间会被误标成「当前筛选下没有会话」。
          if (Number(row.is_playground) === 1) return;
          const spaceId = String(row.spaceId || '').trim();
          if (spaceId) spaceSessionCount[spaceId] = (spaceSessionCount[spaceId] || 0) + 1;
        });
        const spaces = spaceIndex.supported
          ? Object.keys(spaceIndex.byId)
            .map((id) => spaceIndex.byId[id])
            .filter((space) => !uid || !space.uid || space.uid === uid)
            .map((space) => ({
              id: space.id,
              uid: space.uid || '',
              name: space.name || '',
              order: space.order || 0,
              pinned: !!space.pinned,
              path: space.path || '',
              sourceKind: space.sourceKind || '',
              folderCount: Number(space.folderCount) || 0,
              sessionCount: spaceSessionCount[space.id] || 0,
            }))
            .filter((space) => !isHiddenEmptySeedSpace(space))
            .sort((a, b) => {
              if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
              if (a.order !== b.order) return a.order - b.order;
              return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
            })
          : [];
        const currentRules = uid
          ? (rulesByUid[uid] || (() => {
              const rules = getAutoCopyRules(DATA_DIR, uid);
              return { allSessions: rules.allSessions, sessions: new Set(rules.sessionIds), workspaces: new Set(rules.workspaces.map(workspaceKeyOf)), lineages: rules.allLineages, branches: new Set(rules.branchSessionIds || []) };
            })())
          : null;
        // 只有当前列表为空时才统计归属，避免每次会话刷新都做一次全表分组。
        const ownership = sharedPool.enabled && sessions.length === 0
          ? await sharedPoolOwnershipSummary()
          : null;
        return json(res, 200, {
          ok: true,
          sessions,
          spaces,
          count: sessions.length,
          totalBytes,
          uid,
          range,
          autoCopyAll,
          ownership,
          sharedPool: (PROFILE.capabilities && PROFILE.capabilities.sharedPool)
            ? sharedPoolPublicStatus()
            : { enabled: false, supported: false },
          autoCopy: currentRules ? { sessionIds: Array.from(currentRules.sessions), workspaces: Array.from(currentRules.workspaces) } : null,
        });
      })
      .catch((e) => {
        // 新装或尚未产生会话时，宿主的会话库文件可能根本不存在。node:sqlite 以
        // 只读方式打开只会报“unable to open database file”，直接透传会让面板显示
        // “会话加载失败”，用户容易误以为会话被删光。这里改成明确的空态。
        if (e && e.code === SESSION_DB_MISSING) {
          log('[sessions] 会话数据库尚未生成: ' + (e.dbPath || ''));
          return json(res, 200, {
            ok: true, sessions: [], count: 0, totalBytes: null, uid, range,
            autoCopy: null, autoCopyAll, ownership: null,
            sharedPool: (PROFILE.capabilities && PROFILE.capabilities.sharedPool)
              ? sharedPoolPublicStatus()
              : { enabled: false, supported: false },
            sessionDbMissing: true,
            sessionDbPath: e.dbPath || '',
            hint: '还没有找到会话数据 宿主首次保存会话后会自动生成会话数据库 生成后点上方刷新即可 若你迁移过宿主数据目录 请重启客户端后再试',
          });
        }
        // 库存在、只是此刻读不到（被占用 / 权限 / 句柄耗尽）。这跟“没有会话”
        // 是两件事：必须报错并允许重试，否则面板又把故障画成空态。
        if (e && e.code === SESSION_DB_UNREADABLE) {
          log('[sessions] 会话数据库暂时无法读取 errno=' + (e.errno || '-') + ': ' + (e.dbPath || ''));
          return json(res, 503, {
            ok: false,
            sessionDbUnreadable: true,
            sessionDbPath: e.dbPath || '',
            error: '会话数据库暂时无法读取 ' + (e.errno || '文件被占用') + ' 请稍后重试',
            retryable: true,
          });
        }
        // 账号归属歧义（个人版与企业版共用官方会话 UID）不是「客户端断连」，也
        // 不能被 500 吞掉：把错误码原样回传，面板按 status=409 / payload.code 提示
        // 原因且不清空列表，避免用户以为会话被删光。
        if (e && e.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT') {
          return json(res, 409, {
            ok: false,
            code: e.code,
            error: '个人版与企业版共用官方会话 UID 无法可靠区分会话归属 已停止同步 账号备份和切换仍可使用',
          });
        }
        // CodeDaddy 的会话列表依赖客户端调试连接。调试端口在官方自动更新后
        // 可能丢失，此时必须明确提示「客户端连接不可用」，而不是让面板显示
        // 一个无法解释的 500 或误以为会话被删光。
        const unavailable = /调试请求失败|原生服务|未连接|调试端口|CDP/.test(e.message || '');
        const failure = {
          ok: false,
          error: unavailable
            ? '客户端调试连接不可用 请稍后重试'
            : e.message,
        };
        // 其余错误同样转发已知 code（例如存储层错误），前端据此区分可重试状态。
        if (e && e.code) failure.code = e.code;
        return json(res, unavailable ? 503 : 500, failure);
      }));
  }
  // 本地跨账号会话检索：GET /api/search?q=&account=&workspace=&from=&to=&limit=&offset=
  // 只读本地索引库；不返回 token、不访问网络。q 为空时返回索引状态供 UI 判断。
  if (req.method === 'GET' && p === '/api/search') {
    const normalized = normalizeSearchRequest(url.searchParams);
    if (!normalized.ok) return json(res, 400, { ok: false, error: normalized.error });
    const { q, account, workspace, from, to, limit, offset } = normalized.params;
    // 搜索索引存官方原始 user_id；界面传的是账号身份（企业号 wdent_*），
    // 不映射会让企业账号的搜索结果永远为空。
    const searchAccount = account ? sessionAccountResolver().raw(account) : account;
    // 首次搜索时顺手启动后台全量索引，避免用户必须先等启动定时器。
    // 用 started 而不是 state 判断：增量索引可能已先打开数据库。
    if (!SESSION_SEARCH.status().started) {
      SESSION_SEARCH.start().catch((error) => log('[session-search] 启动索引失败: ' + error.message));
    }
    const result = SESSION_SEARCH.search({ q, account: searchAccount, workspace, from, to, limit, offset });
    if (result && result.ok === false) {
      return json(res, 500, Object.assign({}, result, { error: '本地搜索索引读取失败' }));
    }
    if (result.state === 'idle') result.state = 'building';
    return json(res, 200, result);
  }
  // 手动重建本地检索索引：POST /api/search/reindex（走私有 API token 校验）
  // 与定时校正共用同一重入保护，并发请求返回同一次重建结果。
  if (req.method === 'POST' && p === '/api/search/reindex') {
    return SESSION_SEARCH.reindex().then(
      (result) => {
        const ok = result.ok !== false;
        return json(res, ok ? 200 : 503, {
          ok,
          indexed: result.indexed,
          removed: result.removed,
          total: result.total,
          failures: result.failures,
          durationMs: result.durationMs,
          state: result.state,
          ...(ok ? {} : { error: '本地搜索索引暂不可用或重建失败' }),
        });
      },
      (error) => {
        log('[session-search] 手动重建失败: ' + error.message);
        return json(res, 500, { ok: false, error: '本地搜索索引重建失败' });
      }
    );
  }
  // Lightweight sidebar index: no session payload or filesystem size scans.
  if (req.method === 'GET' && p === '/api/sidebar-groups/maps') {
    if (!PROFILE.capabilities.sidebarGroups) return json(res, 400, { ok: false, error: '当前客户端不支持侧边栏分组' });
    const withTitles = url.searchParams.get('titles') === '1';
    const uid = String((currentAccount() || {}).uid || '').trim();
    const cacheKey = (withTitles ? 'titles:' : 'plain:') + uid;
    const cached = sidebarMapsCache;
    if (cached && cached.key === cacheKey && Date.now() - cached.at < SIDEBAR_MAPS_CACHE_MS) {
      return json(res, 200, cached.value);
    }
    return Promise.all([
      sqliteQuery("SELECT id, cwd FROM sessions WHERE deleted_at IS NULL;"),
      sqliteQuery("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('spaces', 'workspaces');"),
    ]).then(async ([sessions, tables]) => {
      let spaces = [];
      if (tables.some(row => row.name === 'spaces')) {
        const rows = await sqliteQuery("SELECT id, primary_folder_path, create_folder_path FROM spaces WHERE deleted_at IS NULL OR deleted_at < 0;");
        spaces = rows.map(row => ({ id: row.id, path: row.primary_folder_path || row.create_folder_path || '' }));
      } else if (tables.some(row => row.name === 'workspaces')) {
        // Some WorkBuddy clients record workspace paths without sidebar space IDs.
        spaces = await sqliteQuery("SELECT '' AS id, path FROM workspaces WHERE path IS NOT NULL AND TRIM(path) != '';");
      }
      const result = { ok: true, sessions, spaces };
      if (withTitles) {
        result.sessionTitles = uid ? await sqliteQuery(
          "SELECT id, cwd, COALESCE(NULLIF(TRIM(custom_title), ''), NULLIF(TRIM(title), ''), '') AS title " +
          "FROM sessions WHERE user_id = ? AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 " +
          "AND cwd IS NOT NULL AND TRIM(cwd) != '' ORDER BY title COLLATE NOCASE, id;",
          [uid],
        ).catch(() => null) : [];
      }
      sidebarMapsCache = { key: cacheKey, at: Date.now(), value: result };
      return json(res, 200, result);
    }).catch(() => json(res, 500, { ok: false, error: '读取侧边栏目录失败' }));
  }
  // 会话空间列表：GET /api/sessions/workspaces
  if (req.method === 'GET' && p === '/api/sessions/workspaces') {
      return sqliteQuery("SELECT DISTINCT cwd FROM sessions WHERE deleted_at IS NULL AND cwd IS NOT NULL AND cwd != '' ORDER BY cwd;")
      .then((rows) => json(res, 200, { ok: true, workspaces: rows.map((r) => r.cwd) }))
      .catch((e) => {
        // 宿主会话库尚未生成时筛选器应当为空，而不是把 500 抛给面板。
        if (e && e.code === SESSION_DB_MISSING) {
          return json(res, 200, { ok: true, workspaces: [], sessionDbMissing: true });
        }
        if (e && e.code === SESSION_DB_UNREADABLE) {
          return json(res, 503, {
            ok: false,
            sessionDbUnreadable: true,
            error: '会话数据库暂时无法读取 ' + (e.errno || '文件被占用') + ' 请稍后重试',
            retryable: true,
          });
        }
        return json(res, 500, { ok: false, error: e.message });
      });
  }
  // 删除空分组：只隐藏官方 spaces 表里的空空间，不删除目录文件，也不碰仍有活会话的分组。
  if (req.method === 'POST' && p === '/api/sessions/space-delete') {
    return readBody(req).then(async (body) => {
      try {
        const id = String((body && body.id) || '').trim();
        if (!id || id.length > 128 || /[^\x20-\x7e]/.test(id) || id.includes('/') || id.includes('\\') ||
            id === '__proto__' || id === 'constructor' || id === 'prototype') {
          return json(res, 400, { ok: false, error: '无效的分组 ID' });
        }
        const tables = await sqliteQuery("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'spaces';");
        if (!tables.some((row) => row && row.name === 'spaces')) {
          return json(res, 404, { ok: false, error: '当前客户端没有分组数据' });
        }
        const spaces = await sqliteQuery(
          'SELECT id, user_id, name FROM spaces WHERE id = ? AND (deleted_at IS NULL OR deleted_at < 0) LIMIT 1;',
          [id]
        );
        if (!spaces.length) return json(res, 404, { ok: false, error: '分组不存在或已删除' });
        const active = await sqliteQuery(
          "SELECT COUNT(*) AS n FROM sessions WHERE space_id = ? AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;",
          [id]
        );
        if (Number(active[0] && active[0].n) > 0) {
          return json(res, 409, { ok: false, error: '分组内还有会话 请先删除或移出会话' });
        }
        const now = Date.now();
        await sqliteRun(
          'UPDATE spaces SET deleted_at = ?, updated_at = ? WHERE id = ? AND (deleted_at IS NULL OR deleted_at < 0);',
          [now, now, id]
        );
        spaceIndexCache.at = 0;
        return json(res, 200, { ok: true, id, deleted: true });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // 自动复制一致性审计：GET /api/sessions/duplicates
  // 只读：返回重复成员、失效映射等诊断信息，不修改任何会话或元数据。
  // 必须带上软删行：只查活会话会把「可恢复的软删副本」误报成目标不存在。
  if (req.method === 'GET' && p === '/api/sessions/duplicates') {
    return Promise.resolve()
      .then(async () => {
        const config = readAutoCopyConfig(DATA_DIR);
        const rows = await sqliteQuery('SELECT id,user_id,title,custom_title,updated_at,deleted_at FROM sessions;');
        return json(res, 200, { ok: true, ...auditAutoCopyConfig(config, rows) });
      })
      .catch((e) => json(res, 500, { ok: false, error: e.message }));
  }
  // 清理失效同步记录：POST /api/sessions/duplicates/prune
  // 只摘掉指向已不存在会话的成员、索引与复制账本，不删除任何会话文件。
  // 必须与切号/复制互斥：切号过程中会话库可能只反映部分账号，按那一刻的快照
  // 清理会把其它账号仍有效的成员误判成失效。
  if (req.method === 'POST' && p === '/api/sessions/duplicates/prune') {
    return readBody(req).then(async (body) => {
      let releaseSessionSync = null;
      try {
        const preview = !!(body && body.preview === true);
        if (!body || (body.confirm !== true && body.preview !== true)) return json(res, 400, { ok: false, error: '需要确认后才能清理' });
        if (typeof assertAccountSwitchIdle === 'function') {
          releaseSessionSync = await assertAccountSwitchIdle();
        }
        const rows = await sqliteQuery('SELECT id FROM sessions;');
        const existingIds = new Set(rows.map((row) => String(row && row.id || '').trim()).filter(Boolean));
        if (preview) {
          const plan = pruneAutoCopyStaleEntries(DATA_DIR, existingIds, { dryRun: true });
          const items = [];
          (Array.isArray(plan.lineages) ? plan.lineages : []).forEach((id) => items.push({ kind: 'lineage', id }));
          (Array.isArray(plan.members) ? plan.members : []).forEach((member) => items.push({ kind: 'member', id: String(member.id || ''), userId: String(member.uid || ''), lineageId: String(member.lineageId || '') }));
          (Array.isArray(plan.copies) ? plan.copies : []).forEach((copy) => items.push({ kind: 'copy', id: String(copy.targetId || ''), userId: String(copy.targetUid || ''), lineageId: String(copy.lineageId || '') }));
          (Array.isArray(plan.indexes) ? plan.indexes : []).forEach((index) => items.push({ kind: 'index', id: String(index.id || ''), userId: String(index.uid || '') }));
          const total = items.length;
          return json(res, 200, {
            ok: true, preview: true, ...plan,
            total, items: items.slice(0, 100), hasMore: total > 100, listTruncated: total > 100,
          });
        }
        const result = pruneAutoCopyStaleEntries(DATA_DIR, existingIds);
        if (result.changed) {
          log(`[sessions-duplicates] 已清理失效同步记录 成员 ${result.removedMembers} 会话组 ${result.removedLineages} 复制记录 ${result.removedCopies} 索引 ${result.removedIndexes}`);
        }
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        const message = String(e && e.message || '');
        const status = /账号正在切换|会话同步尚未完成/.test(message) ? 409 : 500;
        log('[sessions-duplicates] 清理失败: ' + (typeof redactDiagnosticText === 'function' ? redactDiagnosticText(message, 200) : message.slice(0, 120)));
        return json(res, status, { ok: false, error: status === 409 ? '账号正在切换或会话同步尚未完成 请稍后重试' : '清理失效同步记录失败' });
      } finally {
        if (releaseSessionSync) releaseSessionSync();
      }
    });
  }
  // 合并重复成员：POST /api/sessions/duplicates/merge
  // 仅在两侧快照完全一致时把 removeId 从 lineage 中摘除；不删除会话文件，
  // 也不修改 keepId 的内容。
  if (req.method === 'POST' && p === '/api/sessions/duplicates/merge') {
    return readBody(req).then(async (body) => {
      try {
        if (!body || body.confirm !== true) return json(res, 400, { ok: false, error: '需要确认后才能合并' });
        const lineageId = typeof body.lineageId === 'string' ? body.lineageId.trim() : '';
        const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
        const keepId = typeof body.keepId === 'string' ? body.keepId.trim() : '';
        const removeId = typeof body.removeId === 'string' ? body.removeId.trim() : '';
        if (!lineageId) return json(res, 400, { ok: false, error: '缺少合并参数' });
        const config = readAutoCopyConfig(DATA_DIR);
        const lineage = config.sessions[lineageId];
        const validation = validateDuplicateMergeMembers(lineage, uid, keepId, removeId);
        if (!validation.ok) return json(res, validation.status, { ok: false, error: validation.error });
        const members = Array.isArray(lineage.members) ? lineage.members : [];
        const aliases = Array.from(new Set(members.map((member) => String(member && member.id || '').trim()).filter(Boolean)));
        const cache = getSessionSyncCache();
        const keepSnapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, keepId, aliases, cache);
        const removeSnapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, removeId, aliases, cache);
        if (sessionSync.compareSnapshots(keepSnapshot, removeSnapshot).kind !== 'equal') {
          return json(res, 409, { ok: false, error: '两侧内容不同 不能合并' });
        }
        if (!removeAutoCopySessionMember(DATA_DIR, lineageId, uid, removeId)) {
          return json(res, 409, { ok: false, error: '重复成员已不存在' });
        }
        invalidateSessionSize(removeId);
        return json(res, 200, { ok: true, kept: keepId, removed: removeId });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }

  // 模型额度：宿主模型目录不带 freeQuota、也不带全部模型的倍率，由守护进程按同一份
  // 官方目录与进度代查。查询失败只返回空列表，让面板整块隐藏，不猜测剩余百分比。
  if (req.method === 'GET' && p === '/api/model-quota') {
    return resolveModelQuotaForCurrentAccount()
      .then((result) => json(res, 200, { ok: true, ...result }))
      .catch((error) => {
        log('[quota] 额度查询失败: ' + redactDiagnosticText(String(error && error.message || error || ''), 200));
        return json(res, 502, { ok: false, uid: '', models: [], account: null, error: '额度查询失败' });
      });
  }
  // 自动复制规则：POST /api/sessions/auto-copy { uid, kind: session|workspace, key, enabled }
  if (req.method === 'POST' && p === '/api/sessions/auto-copy') {
    return readBody(req).then(async (body) => {
      try {
        if (body && body.enabled !== false && sharedSessionPoolEnabled()) {
          return json(res, 409, { ok: false, error: '共享会话池已开启 自动同步已停用 请先关闭共享会话池' });
        }
        const uid = String(body.uid || '').trim();
        const kind = body.kind === 'workspace' ? 'workspace' : 'session';
        const key = String(body.key || '').trim();
        if (!uid || !key) return json(res, 400, { ok: false, error: '缺少自动复制规则参数' });
        if (kind === 'session') {
          const rows = await sqliteQuery(
            'SELECT user_id FROM sessions WHERE id = ? AND deleted_at IS NULL LIMIT 1;',
            [key]
          );
          if (!rows.length || String(rows[0].user_id || '') !== uid) return json(res, 404, { ok: false, error: '会话不存在或不属于该账号' });
        }
        assertSessionAccountIdentity(uid);
        const rules = setAutoCopyRule(DATA_DIR, { uid, kind, key, enabled: body.enabled !== false });
        return json(res, 200, { ok: true, uid, kind, key: kind === 'workspace' ? canonicalWorkspace(key) : key, rules });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // 同步设置：GET 读三档与目标账号；POST { mode } 或 { targets: { scope, key, uids } }
  if (p === '/api/sessions/sync-settings') {
    // GET 与 POST 复用同一份状态，避免两处各拼一遍字段漂移。
    const syncSettingsPayload = () => {
      const config = readAutoCopyConfig(DATA_DIR);
      const poolEnabled = sharedSessionPoolEnabled();
      const currentUid = String((currentAccount() || {}).uid || '');
      // 前端列表行只有 sessionId、没有 lineageId，所以除了按 lineageId 索引的
      // targets.sessions 之外，再给两份映射：sessionTargets 只列显式设置过目标
      // 账号的 lineage，sessionLineages 让前端把 (uid, sessionId) 换成 lineageId。
      // 后者只遍历 sessionIndex（有 lineage 的会话），不做全表扫描。
      const sessionLineages = {};
      const index = config.sessionIndex || {};
      for (const uid of Object.keys(index)) {
        const bucket = index[uid];
        if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
        const mapped = {};
        for (const sessionId of Object.keys(bucket)) {
          const lineageId = bucket[sessionId];
          if (lineageId && config.sessions[lineageId]) mapped[sessionId] = lineageId;
        }
        if (Object.keys(mapped).length) sessionLineages[uid] = mapped;
      }
      // 会话列表行上的 autoCopySession 用的是「显式关闭优先」判定，前端要纠正
      // 显示就必须拿到同一份禁用名单；只给 sessionIds 会把全量档下 userDisabled
      // 的会话重新标成「已同步」。
      const disabledSessionIds = [];
      const seenDisabled = new Set();
      for (const ownerUid of Object.keys(index)) {
        const bucket = index[ownerUid];
        if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
        for (const sessionId of Object.keys(bucket)) {
          const lineage = config.sessions[bucket[sessionId]];
          if (!lineage || lineage.userDisabled !== true || seenDisabled.has(sessionId)) continue;
          seenDisabled.add(sessionId);
          disabledSessionIds.push(sessionId);
        }
      }
      return {
        ok: true,
        mode: poolEnabled ? 'pool' : (config.mode === 'session' ? 'session' : 'off'),
        // 首次进入的三选一卡片靠这个字段判断是否已经选过；开池走同一写入口也会置 true。
        modeChosen: config.modeChosen === true,
        allSessions: config.allSessions === true,
        disabledSessionIds,
        targets: {
          default: config.targets.default,
          workspaces: config.targets.workspaces,
          sessions: config.targets.sessions,
        },
        sessionTargets: config.targets.sessions,
        sessionLineages,
        accounts: listAccounts(DATA_DIR).map((account) => ({
          uid: account.uid,
          nickname: account.nickname || account.uid,
          current: account.uid === currentUid,
        })),
        sharedPool: {
          enabled: poolEnabled,
          supported: !!(PROFILE.capabilities && PROFILE.capabilities.sharedPool),
        },
      };
    };
    if (req.method === 'GET') return json(res, 200, syncSettingsPayload());
    if (req.method === 'POST') {
      return readBody(req).then((body) => {
        try {
          const payload = body && typeof body === 'object' ? body : {};
          if (payload.mode !== undefined) {
            // 开池是破坏性的合并，只走共享池自己的开关与确认流程。
            if (payload.mode === 'pool') return json(res, 409, { ok: false, error: '切换到共享会话池请用共享池开关' });
            if (payload.mode !== 'off' && payload.mode !== 'session') return json(res, 400, { ok: false, error: '无效的同步模式' });
            // 池开着时 GET 的档位恒为 pool，写进去的 off/session 会被读掩盖：当时的界面
            // 看不出问题，等用户关池那一刻自动同步忽然按这个档位开始复制全部会话。
            // 写入必须显式失败，不能把「写成功但读不到」留成一个延迟生效的开关。
            if (sharedSessionPoolEnabled()) {
              return json(res, 409, { ok: false, error: '共享会话池开启时档位固定为共享会话池 请先关闭共享池' });
            }
            // 同步会话档＝默认全量：选它就是要所有已有会话和新会话都同步，逐行只是
            // 在这之上断开（userDisabled）或单独连接。关闭档才把全量开关收回去。
            // 关闭档同时断联所有连接（名单/工作区/逐条 lineage），不把旧名单留到下次
            // 开同步时悄悄生效；档位、全量开关与连接一次写盘，避免读到中途态。
            setAutoCopySettings(DATA_DIR, {
              mode: payload.mode,
              allSessions: payload.mode === 'session',
              disconnectAll: payload.mode === 'off',
            });
          }
          if (payload.targets && typeof payload.targets === 'object') {
            let targetKey = payload.targets.key;
            if (payload.targets.scope === 'session') {
              // 前端只有 sessionId，没有 lineageId：key 不是已存在的 lineageId
              // 且带了源账号 uid 时，按 (uid, sessionId) 解析出 lineageId。
              // key 本身就是 lineageId 时保持原行为。
              const wanted = String(targetKey || '').trim();
              const sourceUid = String(payload.targets.uid || '').trim();
              const config = readAutoCopyConfig(DATA_DIR);
              // 缺 uid 时无法把 sessionId 换成 lineageId，直接带着 sessionId 走下去
              // 会被 setAutoCopyTargets 当成 lineageId，报「规则不存在」误导用户。
              if (wanted && !sourceUid && !config.sessions[wanted]) {
                return json(res, 400, { ok: false, error: '缺少源账号 uid' });
              }
              if (wanted && sourceUid && !config.sessions[wanted]) {
                const resolved = getAutoCopySession(DATA_DIR, sourceUid, wanted);
                if (!resolved || !resolved.lineageId) {
                  return json(res, 400, { ok: false, error: '会话还没有同步规则' });
                }
                targetKey = resolved.lineageId;
              }
            }
            setAutoCopyTargets(DATA_DIR, {
              scope: payload.targets.scope,
              key: targetKey,
              uids: payload.targets.uids,
              // 显式 clear 才是「取消这一层限定、回退继承」；uids:null 是这一层明确全部账号。
              clear: payload.targets.clear === true,
            });
          }
          return json(res, 200, syncSettingsPayload());
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      });
    }
  }
  // 会话 / 工作区连接：一次请求同时写「是否连接」与「连接哪些账号」。
  // 面板上的连接胶囊与断开都走这里，避免前端连发两条请求时留下
  // 「规则已开、目标账号还是旧名单」的中途态。
  if (req.method === 'POST' && p === '/api/sessions/connection') {
    return readBody(req).then(async (body) => {
      try {
        const payload = body && typeof body === 'object' ? body : {};
        const scope = payload.scope;
        if (scope !== 'session' && scope !== 'workspace' && scope !== 'task') return json(res, 400, { ok: false, error: '无效的连接范围' });
        if (sharedSessionPoolEnabled()) {
          // 池开着时列表不复制文件，连接规则只会在关池那一刻忽然生效。
          return json(res, 409, { ok: false, error: '共享会话池已开启 请先关闭共享会话池' });
        }
        const enabled = payload.enabled !== false;
        const uid = String(payload.uid || '').trim();
        const key = String(payload.key || '').trim();
        const dangerousConnectionKey = (value) => value === '__proto__' || value === 'constructor' || value === 'prototype';
        const validConnectionUid = (value) => /^[A-Za-z0-9_-]{1,128}$/.test(value) && !dangerousConnectionKey(value);
        if (scope !== 'task' && !key) return json(res, 400, { ok: false, error: '缺少连接对象' });
        // uids:null 表示不限账号并清掉该范围的显式名单；数组是白名单。
        // 断开默认传 null：规则已经 userDisabled / 已移除，名单留着只会在
        // 下次连接时悄悄沿用旧账号，不如清掉。
        const rawUids = payload.uids === undefined ? null : payload.uids;
        if (rawUids !== null && !Array.isArray(rawUids)) return json(res, 400, { ok: false, error: '目标账号名单无效' });
        // 任务组：一次请求把整组一次性任务逐条落地。规则与名单按行各写一次，
        // 中途任何一条失败就把 meta.json 还原成进来时的字节，不留「连了一半」。
        if (scope === 'task') {
          const rawIds = Array.isArray(payload.ids) ? payload.ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
          const ids = [...new Set(rawIds)];
          if (!ids.length) return json(res, 400, { ok: false, error: '缺少连接对象' });
          if (!ids.every((id) => isValidSessionId(id) && !dangerousConnectionKey(id))) {
            return json(res, 400, { ok: false, error: '包含无效的会话 ID' });
          }
          if (ids.length > 200) return json(res, 400, { ok: false, error: '任务组一次最多连接 200 条会话' });
          const rows = await sqliteQuery(
            "SELECT id, user_id, is_playground FROM sessions WHERE id IN (" + sqlPlaceholders(ids) + ") AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;",
            ids
          );
          if (!rows.length) return json(res, 404, { ok: false, error: '任务会话不存在或已删除' });
          const foundIds = new Set(rows.map((row) => String(row.id || '')));
          if (rows.length !== ids.length || foundIds.size !== ids.length || ids.some((id) => !foundIds.has(id))) {
            return json(res, 404, { ok: false, error: '任务会话不存在或已删除' });
          }
          if (rows.some((row) => Number(row.is_playground) !== 1)) {
            return json(res, 400, { ok: false, error: '任务组里包含非任务会话' });
          }
          const metaPath = path.join(DATA_DIR, 'meta.json');
          let metaBefore = null;
          try { metaBefore = fs.readFileSync(metaPath); } catch (_) { metaBefore = null; }
          let total = 0;
          try {
            for (const row of rows) {
              const ownerUid = String(row.user_id || '').trim();
              if (!ownerUid) throw new Error('任务会话缺少归属账号');
              assertSessionAccountIdentity(ownerUid);
              const sessionId = String(row.id);
              setAutoCopyRule(DATA_DIR, { uid: ownerUid, kind: 'session', key: sessionId, enabled });
              const lineageId = getAutoCopySession(DATA_DIR, ownerUid, sessionId).lineageId || '';
              if (lineageId) {
                // 断开才清名单；连接写 null 是「全部账号」显式哨兵，必须压过工作区限制。
                setAutoCopyTargets(DATA_DIR, { scope: 'session', key: lineageId, uids: rawUids, clear: !enabled });
              }
              total += 1;
            }
          } catch (error) {
            try {
              if (metaBefore) fs.writeFileSync(metaPath, metaBefore);
              else fs.rmSync(metaPath, { force: true });
            } catch (_) {}
            invalidateAutoCopyConfigCache(DATA_DIR);
            throw error;
          }
          invalidateAutoCopyConfigCache(DATA_DIR);
          return json(res, 200, { ok: true, scope: 'task', enabled, total });
        }
        let lineageId = '';
        const metaPath = path.join(DATA_DIR, 'meta.json');
        let metaBefore = null;
        try { metaBefore = fs.readFileSync(metaPath); } catch (_) { metaBefore = null; }
        try {
          if (scope === 'session') {
            if (!uid) return json(res, 400, { ok: false, error: '缺少源账号 uid' });
            if (!validConnectionUid(uid)) return json(res, 400, { ok: false, error: '源账号 uid 无效' });
            if (!isValidSessionId(key) || dangerousConnectionKey(key)) {
              return json(res, 400, { ok: false, error: '包含无效的会话 ID' });
            }
            const resolved = getAutoCopySession(DATA_DIR, uid, key);
            lineageId = resolved.lineageId || '';
            // enabled:true 会清掉 userDisabled；false 也可能需要新建 lineage 记录
            // 「这条会话被用户显式关闭」，否则全量档下从没碰过的会话断开是空操作。
            setAutoCopyRule(DATA_DIR, { uid, kind: 'session', key, enabled });
            lineageId = getAutoCopySession(DATA_DIR, uid, key).lineageId || lineageId;
            if (lineageId) setAutoCopyTargets(DATA_DIR, { scope: 'session', key: lineageId, uids: rawUids, clear: !enabled });
          } else {
            if (uid && !validConnectionUid(uid)) return json(res, 400, { ok: false, error: '源账号 uid 无效' });
            if (dangerousConnectionKey(key)) return json(res, 400, { ok: false, error: '无效的工作区路径' });
            const workspace = canonicalWorkspace(key);
            if (!workspace || dangerousConnectionKey(workspace)) return json(res, 400, { ok: false, error: '缺少工作区路径' });
            setAutoCopyRule(DATA_DIR, { uid, kind: 'workspace', key, enabled });
            setAutoCopyTargets(DATA_DIR, { scope: 'workspace', key: workspace, uids: rawUids, clear: !enabled });
          }
        } catch (error) {
          try {
            if (metaBefore) fs.writeFileSync(metaPath, metaBefore);
            else fs.rmSync(metaPath, { force: true });
          } catch (_) {}
          invalidateAutoCopyConfigCache(DATA_DIR);
          throw error;
        }
        return json(res, 200, { ok: true, scope, lineageId, enabled });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // 共享会话池：GET 读取状态；POST { enabled, confirm, keepSessionId }。
  // 开启是破坏性的一次性合并：先备份，再删除历史重复副本，最后把全部会话
  // 归属迁到当前账号；同时合并同一项目的重复工作区。关闭只改开关，不动会话。
  if (p === '/api/sessions/shared-pool') {
    if (!(PROFILE.capabilities && PROFILE.capabilities.sharedPool)) {
      return json(res, 400, { ok: false, error: '当前客户端不支持共享会话池' });
    }
    if (req.method === 'GET') {
      return sharedPoolOwnershipSummary().then((ownership) => json(res, 200, {
        ok: true,
        supported: true,
        sharedPool: sharedPoolPublicStatus(),
        ownership,
        autoCopyAll: readAutoCopyConfig(DATA_DIR).allSessions === true,
        // 面板据此置灰按钮；GET 不加锁，否则状态轮询会互相 409。
        operation: sharedPoolOperationInFlight || '',
      }));
    }
    if (req.method === 'POST') {
      return readBody(req).then(async (body) => {
        try {
          // 原地修复：去重中断时数据库行已删、正文已进隔离区，这里按 id 从备份库
          // 把行补回并搬回正文。不退出客户端、不覆盖主库，用户点一下会话就回来。
          if (body && body.action === 'repair') {
            const busy = sharedPoolBusyError();
            if (busy) return json(res, 409, { ok: false, error: busy.message });
            const releaseRepair = acquireSharedPoolOperation('repair');
            let result;
            try {
              result = await repairInterruptedSharedPoolDedupe('manual');
            } finally {
              releaseRepair();
            }
            if (!result || !result.repaired) {
              return json(res, 409, {
                ok: false,
                error: result && result.reason === 'no-journal' ? '没有需要修复的去重记录' : '原地修复未完成 请使用恢复备份',
                result,
                sharedPool: sharedPoolPublicStatus(),
              });
            }
            return json(res, 200, { ok: true, result, sharedPool: sharedPoolPublicStatus() });
          }
          // 用共享池备份恢复会话数据库：先回复请求，再退出客户端、覆盖数据库并自动重启。
          if (body && body.action === 'restore-backup') {
            const busy = sharedPoolBusyError();
            if (busy) return json(res, 409, { ok: false, error: busy.message });
            const settings = readSharedSessionPool(DATA_DIR);
            const info = readSharedPoolBackupInfo(DATA_DIR, settings.backupDir, sharedPoolDbFileName());
            if (!info.exists) return json(res, 404, { ok: false, error: '没有可恢复的共享池备份' });
            if (body.confirm !== true) return json(res, 400, { ok: false, error: '恢复备份需要确认' });
            const running = safeClientRunning();
            if (running === null) {
              return json(res, 409, { ok: false, error: '无法确认 WorkBuddy 是否在运行 请手动关闭 WorkBuddy 后重试' });
            }
            // 锁要跨后台任务持有：先占用，再在恢复任务结束时释放。
            sharedPoolRestoreInProgress = true;
            sharedPoolOperationInFlight = 'restore';
            try {
              json(res, 202, {
                ok: true,
                pending: true,
                restarting: running === true,
                backup: info,
                sharedPool: sharedPoolPublicStatus(),
              });
            } catch (respondError) {
              // 响应写不出去（面板已断开）时不能把锁留在原地：那会让开启/关闭/
              // 去重/恢复四条路径永远 409，只能重启 daemon 才能恢复。
              sharedPoolRestoreInProgress = false;
              if (sharedPoolOperationInFlight === 'restore') sharedPoolOperationInFlight = '';
              throw respondError;
            }
            // 留出时间让面板收到响应并提示用户，再执行退出/恢复。
            setTimeout(() => {
              restoreSharedPoolBackup(info.dir, { restart: running === true })
                .catch((error) => {
                  const message = String((error && error.message) || error || '');
                  log('[shared-pool] 恢复备份失败: ' + message);
                  // ERESTOREINTERRUPTED（另一个进程在恢复 / 库被占用）与
                  // ERESTOREINCOMPLETE（恢复不完整）都不可继续：把原因回传共享池
                  // 状态，并失效读缓存——主库可能已经被写过一半。
                  // ECODEBUDDY_RESTORE_ALIGN：catalog 已回退但正文目录没能搬回，
                  // 同样是「恢复成功但打不开」，必须让面板看到而不是只写日志。
                  if (error && (error.code === 'ERESTOREINTERRUPTED' || error.code === 'ERESTOREINCOMPLETE' ||
                      error.code === 'ECODEBUDDY_RESTORE_ALIGN')) {
                    recordSharedPoolRestoreBlocked(error.code, message, {
                      blocked: error.code === 'ERESTOREINTERRUPTED',
                      status: typeof error.status === 'number' ? error.status : 409,
                    });
                  } else {
                    // 其他失败（客户端没能退出、进程状态无法确认、覆盖被占用）同样
                    // 会把用户留在「恢复备份」这一步：面板要能看到真实原因，否则
                    // 只能反复点恢复、每次都只看到同一句「请恢复备份」。
                    recordSharedPoolRestoreBlocked(
                      (error && error.code) || 'erestorefailed',
                      message,
                      { blocked: false, status: typeof (error && error.status) === 'number' ? error.status : 500 }
                    );
                  }
                  try { invalidateReadCache(); } catch (_) {}
                })
                .finally(() => {
                  sharedPoolRestoreInProgress = false;
                  if (sharedPoolOperationInFlight === 'restore') sharedPoolOperationInFlight = '';
                });
            }, 400);
            return;
          }
          // 归属修复：共享池开启但会话仍挂在旧账号时，把归属切回当前登录账号。
          if (body && body.action === 'reclaim') {
            const busy = sharedPoolBusyError();
            if (busy) return json(res, 409, { ok: false, error: busy.message });
            if (sharedPoolPublicStatus().recoveryRequired) {
              // CodeDaddy 旧版本可能留下「catalog 提交结果未知」的 journal。
              // 用户主动点击「切回当前账号」时先向原生服务核对真实结果：
              // 已提交则补发布，未提交则回滚，核对完成后继续迁移。
              // 无法核对时仍然失败关闭，引导使用「恢复备份」。
              if (PROFILE.kind === 'codebuddy' && codeBuddyFiles) {
                try {
                  await codeBuddyFiles.recoverMigrations(records => codeBuddyNative.reconcileMigrations(records));
                } catch (error) {
                  return json(res, 409, {
                    ok: false,
                    recoveryRequired: true,
                    error: '上次迁移结果无法确认 请先在会话页使用恢复备份 ' + (error.message || error),
                  });
                }
                if (sharedPoolPublicStatus().recoveryRequired) {
                  const pending = codeBuddyFiles.inspectMigration();
                  log('[shared-pool] 迁移核对未确认: ' + JSON.stringify(pending.outcomes || []));
                  return json(res, 409, {
                    ok: false,
                    recoveryRequired: true,
                    error: '上次迁移结果仍无法确认 请先在会话页使用恢复备份',
                  });
                }
                log('[shared-pool] 已核对并完成上次未确认的 CodeDaddy 会话迁移');
              } else {
                return json(res, 409, { ok: false, error: '上次共享池操作未完成 请先在会话页使用恢复备份完成恢复' });
              }
            }
            const account = currentAccount() || {};
            if (!account.uid) return json(res, 400, { ok: false, error: '当前没有可用的登录账号' });
            const releaseOperation = acquireSharedPoolOperation('reclaim');
            try {
              const migrated = await migrateSharedPoolOwnership(account.uid, 'shared-pool-reclaim');
              log(`[shared-pool] 已按用户请求把会话归属切回当前账号 ${String(account.uid).slice(0, 8)}`);
              return json(res, 200, {
                ok: true,
                migrated,
                ownership: await sharedPoolOwnershipSummary(),
                sharedPool: sharedPoolPublicStatus(),
              });
            } catch (error) {
              // CodeDaddy 的原生会话服务依赖客户端调试连接；断开时不能谎称
              // 「没有会话」，要明确提示先恢复客户端连接。
              const unavailable = /调试请求失败|原生服务|未连接|调试端口|CDP/.test(error.message || '');
              return json(res, unavailable ? 409 : 500, {
                ok: false,
                error: unavailable
                  ? '客户端调试连接不可用 请稍后重试'
                  : (error.message || '归属切换失败'),
              });
            } finally {
              releaseOperation();
            }
          }
          // 手动清理合并后产生的重复工作区（同一项目路径只保留一条 spaces）。
          if (body && body.action === 'dedupe-spaces') {
            // 先报「谁在跑」，再看 journal：两条都是 409，但提示要准确。
            const busy = sharedPoolBusyError();
            if (busy) return json(res, 409, { ok: false, error: busy.message });
            const journalInspection = inspectJournal(DATA_DIR);
            if (journalInspection.recoveryRequired || sharedPoolPublicStatus().recoveryRequired) {
              return json(res, 409, { ok: false, error: '上次共享池操作未完成 请先在会话页使用恢复备份完成恢复' });
            }
            const releaseOperation = acquireSharedPoolOperation('dedupe');
            try {
              const result = await dedupeSharedPoolSpaces('shared-pool-dedupe-spaces');
              return json(res, 200, { ok: true, ...result, sharedPool: sharedPoolPublicStatus() });
            } finally {
              releaseOperation();
            }
          }
          if (!body || typeof body.enabled !== 'boolean') {
            return json(res, 400, { ok: false, error: '缺少共享会话池开关状态' });
          }
          if (body.enabled === false) {
            const releaseOperation = acquireSharedPoolOperation('disable');
            try {
              writeSharedSessionPool(DATA_DIR, { enabled: false, disabledAt: Date.now() });
            } finally {
              releaseOperation();
            }
            log('[shared-pool] 已关闭共享会话池 会话数据未改动');
            return json(res, 200, { ok: true, sharedPool: sharedPoolPublicStatus() });
          }
          const existing = readSharedSessionPool(DATA_DIR);
          if (existing.enabled) {
            // 已经在池里时重复开启不备份也不删文件，只把状态重新归位：
            // 连接一律回到「全部账号」，归属一律收回当前账号。上次迁移失败、
            // 或从旧版本升上来留着逐条连接时，这一下就能修好。
            if (body.confirm !== true) {
              return json(res, 200, { ok: true, sharedPool: sharedPoolPublicStatus(), alreadyEnabled: true });
            }
            const journalInspection = inspectJournal(DATA_DIR);
            if (journalInspection.recoveryRequired || sharedPoolPublicStatus().recoveryRequired) {
              return json(res, 409, { ok: false, error: '上次共享池操作未完成 请先在会话页使用恢复备份完成恢复' });
            }
            const releaseOperation = acquireSharedPoolOperation('normalize');
            try {
              const adopted = await adoptSharedPoolNow('shared-pool-normalize');
              return json(res, 200, {
                ok: true,
                sharedPool: sharedPoolPublicStatus(),
                alreadyEnabled: true,
                deduped: existing.deduped,
                migrated: adopted.migrated,
                normalized: adopted.normalized,
              });
            } finally {
              releaseOperation();
            }
          }
          if (body.confirm !== true) {
            return json(res, 400, { ok: false, error: '开启共享会话池需要确认备份与去重操作' });
          }
          {
            const busy = sharedPoolBusyError();
            if (busy) return json(res, 409, { ok: false, error: busy.message });
          }
          // 有未完成的 journal 时先原地补回再继续：补得回来就不该让用户为了
          // 一次崩溃去退出客户端整体回滚。补不回来才退回「恢复备份」。
          let journalInspection = inspectJournal(DATA_DIR);
          if (journalInspection.recoveryRequired || sharedPoolPublicStatus().recoveryRequired) {
            const repair = await repairInterruptedSharedPoolDedupe('enable-route');
            if (!repair || !repair.repaired) {
              return json(res, 409, {
                ok: false,
                repairRequired: true,
                error: '上次去重中断的会话还没补回 请先在会话页点立即补回会话 失败再用恢复备份',
              });
            }
            log('[shared-pool] 开启路由已补回上次中断的去重 rows=' + (repair.rows || 0) + ' files=' + (repair.files || 0));
            journalInspection = inspectJournal(DATA_DIR);
            if (journalInspection.recoveryRequired) {
              return json(res, 409, {
                ok: false,
                repairRequired: true,
                error: '上次去重中断的会话还没补回 请先在会话页点立即补回会话 失败再用恢复备份',
              });
            }
          }
          const releaseOperation = acquireSharedPoolOperation('enable');
          let result;
          try {
            result = await enableSharedSessionPool({
              keepSessionId: typeof body.keepSessionId === 'string' ? body.keepSessionId : '',
            });
          } finally {
            releaseOperation();
          }
          return json(res, 200, {
            ok: true,
            sharedPool: sharedPoolPublicStatus(),
            deduped: result.deduped,
            migrated: result.migrated,
            // 归属迁移失败只是告警：去重已完成且状态已落盘，数据本身是自洽的。
            // 但「结果未知」必须同时标记 recoveryRequired，面板只能引导恢复，不能自动重试。
            warning: result.warning || '',
            recoveryRequired: result.recoveryRequired === true,
            backupDir: result.backupDir || '',
            openSessionId: result.openSessionId || '',
            alreadyEnabled: result.alreadyEnabled === true,
          });
        } catch (error) {
          // 操作锁冲突要映射成 409，面板才能显示「稍后再试」而不是「服务异常」。
          const status = error && (error.status === 409 || error.code === 'SHARED_POOL_BUSY') ? 409 : 500;
          return json(res, status, {
            ok: false,
            error: error.message,
            backupDir: error.backupDir || '',
          });
        }
      });
    }
  }
  // 全量自动复制覆盖：独立于逐会话/空间规则，关闭后原规则原样恢复。
  if (req.method === 'POST' && p === '/api/sessions/auto-copy-all') {
    return readBody(req).then((body) => {
      try {
        if (!body || typeof body.enabled !== 'boolean') return json(res, 400, { ok: false, error: '缺少全量自动复制开关状态' });
        if (body.enabled && sharedSessionPoolEnabled()) {
          return json(res, 409, { ok: false, error: '共享会话池已开启 自动同步已停用 请先关闭共享会话池' });
        }
        // mode 与 allSessions 必须一次写盘：只写 allSessions 会留下
        // mode:'session' + allSessions:false 的不一致态。
        const result = setAutoCopySettings(DATA_DIR, { mode: body.enabled ? 'session' : 'off', allSessions: body.enabled });
        return json(res, 200, { ok: true, autoCopyAll: result.allSessions });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // Renderer lifecycle feed for incremental auto-copy planning. The payload is
  // deliberately limited to session ids and event names; message contents
  // never leave WorkBuddy and the local API token remains the only auth gate.
  if (req.method === 'POST' && p === '/api/sessions/dirty') {
    return readBody(req).then(async (body) => {
      try {
        const currentUid = String((currentAccount() || {}).uid || '').trim();
        const claimedUid = String(body && body.uid || '').trim();
        // A renderer can flush a debounced dirty batch while an account switch
        // is replacing its auth file. Never let that old page mark the newly
        // active account (or keep the old account dirty) after the switch.
        if (currentUid && claimedUid && claimedUid !== currentUid) {
          return json(res, 409, { ok: false, error: '账号已切换 忽略旧会话通知' });
        }
        const uid = currentUid ||
          (/^[A-Za-z0-9_-]{1,128}$/.test(claimedUid) && fs.existsSync(accountBackupFile(claimedUid)) ? claimedUid : '');
        if (!uid) return json(res, 409, { ok: false, error: '当前账号不可用' });
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, error: '脏会话通知格式无效' });
        assertSessionAccountIdentity(uid);
        if (body.ready === true) markSessionDirtyBaseline(uid);
        const events = Array.isArray(body.events) ? body.events : [];
        if (events.length > 500) return json(res, 400, { ok: false, error: '脏会话通知过多' });
        let marked = 0;
        for (const event of events) {
          const id = String(event && event.id || '').trim();
          if (!isValidSessionId(id)) continue;
          markSessionDirty(uid, id, String(event.event || 'sessionUpdated'));
          SESSION_SEARCH.scheduleSession(id);
          marked++;
        }
        // Lifecycle notifications are indexing hints, not cross-account delete
        // authority. Historical deleted_at values cannot establish new intent
        // after an upgrade (#505); preserve the 1.2.18 behavior here.
        return json(res, 200, { ok: true, marked, initialized: getSessionDirtyIndex().isInitialized(uid) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // 自动复制任务状态：GET /api/sessions/auto-copy/status?id=<jobId>
  if (req.method === 'GET' && p === '/api/sessions/auto-copy/status') {
    const job = autoCopyJobs.get(url.searchParams.get('id') || '');
    return job ? json(res, 200, { ok: true, job: publicAutoCopyJob(job) }) : json(res, 404, { ok: false, error: '自动复制任务不存在' });
  }
  // Old injected panels may still call this route. Never restore the former
  // baseline-clearing overwrite behavior, even with a stale UI.
  if (req.method === 'POST' && p === '/api/sessions/auto-copy/reset') {
    return json(res, 410, { ok: false, error: '会话已分叉 已保留双方内容 不再支持重置后覆盖' });
  }
  // 当前任务或刚完成的任务：renderer 重载后仍可恢复复制进度。
  if (req.method === 'GET' && p === '/api/sessions/auto-copy/active') {
    const currentUid = String((currentAccount() || {}).uid || '').trim();
    return json(res, 200, { ok: true, job: publicAutoCopyJob(activeAutoCopyJob(currentUid)) });
  }
  if (req.method === 'GET' && p === '/api/sessions/export') {
    const id = url.searchParams.get('id');
    const job = sessionExportJobs.get(id);
    if (id && !job) return json(res, 404, { ok: false, code: 'EXPORT_JOB_NOT_FOUND', error: '导出任务不存在' });
    return json(res, 200, { ok: true, job });
  }
  if (req.method === 'POST' && p === '/api/sessions/export/cancel') {
    return readBody(req).then(body => {
      const job = body && typeof body.id === 'string' && sessionExportJobs.cancel(body.id);
      return json(res, job ? 200 : 404, job ? { ok: true, job } : { ok: false, error: '导出任务不存在' });
    });
  }
  if (req.method === 'POST' && p === '/api/sessions/export/open') {
    return readBody(req).then(async body => {
      const job = body && typeof body.id === 'string' && sessionExportJobs.get(body.id);
      if (!job || job.status !== 'completed' || !job.file) return json(res, 400, { ok: false, error: '导出尚未完成' });
      // The renderer supplies a job ID, never an arbitrary filesystem path.
      const command = IS_WIN ? 'explorer.exe' : IS_LINUX ? 'xdg-open' : '/usr/bin/open';
      const result = await runCommand(command, [path.dirname(job.file)]);
      if (result.error || (result.code !== 0 && !IS_WIN)) return json(res, 500, { ok: false, error: '无法打开导出目录' });
      return json(res, 200, { ok: true });
    });
  }
  // Older clients can still stream the completed archive. New panels request
  // a background job, which publishes directly to Downloads without a browser Blob.
  if (req.method === 'POST' && p === '/api/sessions/export') {
    return readBody(req).then(async (body) => {
      let result;
      const withoutAttachments = !!(body && body.withoutAttachments === true);
      // 兼容旧版只影响本次导出：产出 v2 加密 JSON，旧版客户端能直接导入。
      const legacy = !!(body && body.legacy === true);
      // 不设密码只对新版流式包有效：旧版客户端必须输入密码才能解开。
      const passwordless = !!(body && body.passwordless === true) && !legacy;
      try {
        if (body && body.background === true) {
          const ids = normalizeSessionIdBatch(body.ids);
          if (!ids.length) throw new Error('未选择会话');
          const job = sessionExportJobs.start(ids, body.password, { withoutAttachments, legacy, passwordless });
          return json(res, 202, { ok: true, job });
        }
        result = await exportSessions(body && body.ids, body && body.password, { withoutAttachments, legacy, passwordless });
        if (res.destroyed) return;
        const headers = {
          'Content-Type': legacy ? 'application/json' : 'application/octet-stream',
          'Content-Length': fs.statSync(result.file).size,
          'Content-Disposition': 'attachment; filename="' + (legacy ? 'WorkDaddy-sessions.json' : 'WorkDaddy-sessions.wds') + '"',
          'X-WorkDaddy-Count': String(result.count),
          'Access-Control-Expose-Headers': 'X-WorkDaddy-Count',
          'Cache-Control': 'no-store',
        };
        if (res.__wbsCorsOrigin) { headers['Access-Control-Allow-Origin'] = res.__wbsCorsOrigin; headers.Vary = 'Origin'; }
        res.writeHead(200, headers);
        await transferPipeline(fs.createReadStream(result.file), res);
        log(`[sessions-export] 已导出 ${result.count} 个会话`);
      } catch (error) {
        if (!res.headersSent && !res.destroyed) json(res, 400, { ok: false, error: error.message });
        else res.destroy();
      } finally {
        if (result) await fs.promises.rm(result.directory, { recursive: true, force: true });
      }
    });
  }
  // Binary uploads carry a small length-prefixed JSON request followed by the
  // archive. Legacy v2/v3 JSON imports keep their existing authenticated API.
  if (req.method === 'POST' && p === '/api/sessions/import') {
    return (async () => {
      let directory;
      try {
        let result;
        if (String(req.headers['content-type'] || '').split(';')[0] === 'application/octet-stream') {
          directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'workdaddy-session-import-'));
          const body = await receiveSessionUpload(req, directory);
          const payload = await readSessionTransfer(body.file, body.password, path.join(directory, 'staged'));
          result = await importSessionArchives(payload, body.targetUid, true);
        } else {
          const body = await readBody(req);
          result = await importSessions(body && body.content, body && body.password, body && body.targetUid);
        }
        log(`[sessions-import] 已导入 ${result.imported.length} 个会话 失败 ${result.failed} 个`);
        // 导入会生成新的物理会话 ID，清掉可能残留的旧体积记录。
        for (const item of result.imported) {
          if (!item) continue;
          invalidateSessionSize(item.id);
          invalidateSessionSize(item.sourceId);
          if (item.id) SESSION_SEARCH.scheduleSession(item.id);
        }
        return json(res, 200, {
          ok: true,
          count: result.imported.length,
          imported: result.imported,
          failed: result.failed,
          skipped: Array.isArray(result.skipped) ? result.skipped : [],
          errors: result.errors,
          withoutAttachments: result.withoutAttachments === true,
        });
      } catch (error) {
        return json(res, Number(error && error.statusCode) || 400, { ok: false, error: error.message });
      } finally {
        if (directory) await fs.promises.rm(directory, { recursive: true, force: true });
      }
    })();
  }
  // 从当前账号的消息位置创建同工作区会话，不修改原会话。
  if (req.method === 'POST' && p === '/api/sessions/fork') {
    return readBody(req).then(async (body) => {
      const id = body && body.id;
      const uid = String((currentAccount() || {}).uid || '').trim();
      if (!PROFILE.capabilities.sessionFork) {
        return json(res, 400, { ok: false, error: '当前客户端不支持分支会话' });
      }
      if (!uid || !isValidSessionId(id)) {
        return json(res, 400, { ok: false, error: '无法分支当前会话' });
      }
      try {
        const rows = await sqliteQuery(
          'SELECT ' + SESSION_COPY_COLUMNS.join(',') +
            " FROM sessions WHERE id = ? AND (user_id = ? OR user_id = '') AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 LIMIT 1;",
          [id, uid]
        );
        if (!rows.length) return json(res, 404, { ok: false, error: '当前账号下没有该会话' });
        const result = await createForkSession(rows[0], body);
        if (result && result.id) SESSION_SEARCH.scheduleSession(result.id);
        return json(res, 200, Object.assign({ ok: true }, result));
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message });
      }
    });
  }
  // 复制会话：POST /api/sessions/copy { ids, targetUid }（保留原会话，复制记录+消息文件到目标账号）
  if (req.method === 'POST' && p === '/api/sessions/copy') {
    return readBody(req).then(async (body) => {
      let ids;
      try { ids = normalizeSessionIdBatch(body && body.ids); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      const targetUid = (body.targetUid || '').trim();
      if (!ids.length) return json(res, 400, { ok: false, error: '未选择会话' });
      if (!targetUid) return json(res, 400, { ok: false, error: '未指定目标账号' });
      if (sharedSessionPoolEnabled()) {
        return json(res, 409, { ok: false, error: '共享会话池已开启 所有账号已共用同一份会话 无需复制' });
      }
      if (accountSwitchInProgress) return json(res, 409, { ok: false, error: '账号正在切换 请稍后同步' });
      const copyOperation = Symbol('manual-session-copy');
      sessionCopyLocks.set(copyOperation, true);
      try {
        await captureSessionPins();
        // 1) 取出源会话（含 cwd 用于定位消息文件）
        const srcRows = await sqliteQuery(
          "SELECT id, cwd, user_id, title, custom_title, status, created_at, updated_at, last_activity_at, is_playground, source_mode, is_background_automation, mode, model, expert_id, expert_locale, expert_runtime_identity, expert_marketplace, permission_mode, use_sandbox_cli, project_id FROM sessions WHERE id IN (" + sqlPlaceholders(ids) + ") AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;",
          ids
        );
        if (!srcRows.length) return json(res, 404, { ok: false, error: '源会话不存在' });
        let copied = 0, skipped = 0, conflicts = 0;
        let warning = '';
        for (const src of srcRows) {
          const result = await copySessionRecord(src, targetUid);
          SESSION_SEARCH.scheduleSession(result.sourceId);
          SESSION_SEARCH.scheduleSession(result.targetId);
          if (result.warning) warning = result.warning;
          if (result.status === 'conflict') conflicts++;
          else if (result.status === 'skipped') skipped++;
          else copied++;
        }
        for (const sourceUid of new Set(srcRows.map(row => String(row.user_id || '')))) await syncSessionPins(sourceUid, targetUid);
        // [CodeBuddy 会话同步] 同步到当前账号时刷新 IDE workbench：扩展宿主的
        // indexCache 不因外部写 index.json 失效，侧边栏要等 TTL/重启才显示（详见
        // reloadIdeWorkbenchWindows 注释）。同步到其他账号无需刷新——切号时
        // session-change 会清缓存。
        if (copied > 0 && targetUid === String((currentAccount() || {}).uid || '')) {
          // SQLite copies bypass WorkBuddy's collection notifications. Publish
          // the completed batch before success, as automatic sync already does.
          await refreshWorkBuddySessionList(targetUid, 'sessions-copy');
          reloadIdeWorkbenchWindows('sessions-copy');
        }
        return json(res, 200, { ok: true, copied, skipped, conflicts, targetUid, warning });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      } finally { sessionCopyLocks.delete(copyOperation); }
    });
  }
  // 迁移会话：POST /api/sessions/migrate { ids, targetUid }
  if (req.method === 'POST' && p === '/api/sessions/migrate') {
    return readBody(req).then(async (body) => {
      let ids;
      try { ids = normalizeSessionIdBatch(body && body.ids); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      const targetUid = (body.targetUid || '').trim();
      if (!ids.length) return json(res, 400, { ok: false, error: '未选择会话' });
      if (!targetUid) return json(res, 400, { ok: false, error: '未指定目标账号' });
      try {
        const placeholders = sqlPlaceholders(ids);
        // 手动迁移与共享池迁移共用一把锁：两边都在改 sessions.user_id 并各自记账，
        // 交错时后写的一方会用过期快照覆盖前者的归属段。
        const before = await runOwnershipMigrationExclusive(async () => {
          await settlePendingOwnershipAccounting('sessions-migrate');
          const rows = await sqliteQuery(
            'SELECT id, user_id FROM sessions WHERE id IN (' + placeholders + ') AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;',
            ids
          );
          rows.forEach(row => assertSessionAccountIdentity(row.user_id));
          const transferAt = Date.now();
          await commitSessionOwnershipTransfer(rows, targetUid, transferAt, 'sessions-migrate', () => sqliteRun(
            "UPDATE sessions SET user_id = ?, updated_at = ? WHERE id IN (" + placeholders + ");",
            [targetUid, Date.now(), ...ids]
          ));
          return rows;
        });
        before.forEach(row => SESSION_SEARCH.scheduleSession(row.id));
        let rulesMoved = 0;
        for (const row of before) {
          if (String(row.user_id || '') === targetUid) continue;
          try {
            if (moveAutoCopySession(DATA_DIR, row.user_id, targetUid, row.id)) rulesMoved++;
          } catch (e) {
            // The DB move is complete; surface rule maintenance separately so it can be retried.
            log(`[sessions-auto-copy] 迁移规则 ${row.id} 失败: ${e.message}`);
          }
        }
        // The migration changes ownership in SQLite without going through
        // WorkBuddy's collection store. Refresh the visible account's list so
        // a migrated history row is hydrated by the official controller.
        await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'sessions-migrate');
        // [CodeBuddy 会话同步] 迁入或迁出当前账号都刷新 IDE workbench：扩展宿主的
        // indexCache 不因外部写 index.json 失效（详见 reloadIdeWorkbenchWindows 注释），
        // 迁入需让新会话出现，迁出需让旧条目消失。
        const migrateCurrentUid = String((currentAccount() || {}).uid || '');
        if (before.length && (targetUid === migrateCurrentUid
            || before.some((row) => String(row.user_id || '') === migrateCurrentUid))) {
          reloadIdeWorkbenchWindows('sessions-migrate');
        }
        return json(res, 200, { ok: true, moved: before.length, requested: ids.length, targetUid, rulesMoved });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }
  // 删除会话：删除即同步。范围只含当前仍连接的账号副本（断联那份保留），
  // 必须预览后再确认。旧面板缓存脚本还会发 scope:'lineage'，按同一语义处理。
  if (req.method === 'GET' && p === '/api/sessions/recovery') {
    return json(res, 200, { ok: true, recovery: sessionOps.readRecovery(DATA_DIR) || null });
  }
  if (req.method === 'POST' && p === '/api/sessions/recovery') {
    return readBody(req).then(async () => {
      try {
        const result = await retrySessionOperationRecovery('manual');
        if (!result.ok) return json(res, 409, { ok: false, error: result.error });
        return json(res, 200, result);
      } catch (error) {
        return json(res, 500, { ok: false, error: String(error && error.message || error) });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/sessions/delete') {
    return readBody(req).then(async (body) => {
      let ids;
      try { ids = normalizeSessionIdBatch(body && body.ids, { maxBatch: null }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!ids.length) return json(res, 400, { ok: false, error: '未选择会话' });
      if (!ids.every(isValidSessionId)) return json(res, 400, { ok: false, error: '包含无效的会话 ID' });
      if ((body.scope !== undefined && body.scope !== 'connected' && body.scope !== 'lineage')
        || (body.preview !== undefined && typeof body.preview !== 'boolean')) {
        return json(res, 400, { ok: false, error: '无效的删除范围' });
      }
      let releaseSessionSync = null;
      try {
        // A copy worker may have already read the source row and be about to
        // insert/update the destination. Hold the same operation gate used by
        // account switching so deletion cannot race that write and resurrect
        // an old task or title after the delete request completes.
        if (typeof assertAccountSwitchIdle === 'function') {
          releaseSessionSync = await assertAccountSwitchIdle();
        }
        const requestedSet = new Set(ids.map(String));
        // 范围只含「当前仍连接」的副本：断联的账号自己那份保留，删它等于替用户
        // 做了「断联还要一起删」的决定，和连接语义相反。
        const scope = await resolveDeleteScope(ids);
        if (!scope.rows.length) return json(res, 404, { ok: false, error: '会话不存在或已删除' });
        scope.rows.forEach((row) => assertSessionAccountIdentity(row.user_id));
        const matchedIds = scope.rows.map((row) => String(row.id));
        const cascaded = matchedIds.filter(id => !requestedSet.has(String(id))).length;
        const previewToken = crypto.createHash('sha256').update(JSON.stringify([
          [...requestedSet].sort(), scope.rows.map(row => [String(row.id), String(row.user_id)]).sort((a, b) => a[0].localeCompare(b[0])),
        ])).digest('hex');
        if (body.preview === true) return json(res, 200, {
          ok: true, scope: 'connected', total: matchedIds.length, cascaded,
          accounts: scope.accounts.length, accountNames: scope.accounts.map((item) => item.nickname),
          bytes: scope.bytes,
          // 断联副本数让确认框能说明「这几份会留下」，而不是悄悄少删。
          keptDisconnected: scope.kept.length, previewToken,
        });
        if (body.previewToken !== previewToken) {
          return json(res, 409, { ok: false, error: '删除范围已变化 请重新预览并确认' });
        }
        // 动手前预检：结构不符（官方更新改表）或上次回滚未完成，一律不写。
        const ready = await sessionDataPreflight();
        if (!ready.ok) {
          return json(res, 409, { ok: false, error: sessionPreflightErrorMessage(ready), checks: ready.checks });
        }
        const result = await deleteSessionCopiesTransactional(scope.rows);
        // 断联副本保留并独立：从 lineage 摘除，避免它们继续作为同源成员被
        // 下一次核对/同步当作「已登记删除后又恢复」而复活或回写。
        for (const row of scope.kept) {
          if (!row.lineageId || typeof removeAutoCopySessionMember !== 'function') continue;
          try {
            removeAutoCopySessionMember(DATA_DIR, row.lineageId, String(row.user_id || ''), String(row.id || ''));
          } catch (_) {}
        }
        // 面板删除直接改会话库与消息文件，宿主自己的列表不会感知：WorkBuddy 走
        // 官方 collection 刷新，CodeDaddy 重载 IDE workbench（扩展宿主 indexCache
        // 不因外部写入 index.json 失效）。不刷新时删掉的会话仍留在宿主侧边栏里。
        await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'sessions-delete').catch(() => {});
        try { reloadIdeWorkbenchWindows('sessions-delete'); } catch (_) {}
        await SESSION_SEARCH.initialize().catch(() => {});
        log(`[sessions-delete] 已删除 ${result.deleted} 个会话 DB + ${result.filesRemoved} 项文件 级联 ${cascaded} 保留断联副本 ${scope.kept.length}`);
        return json(res, 200, {
          ok: true, deleted: result.deleted, requested: ids.length, cascaded,
          filesRemoved: result.filesRemoved, rulesRemoved: result.rulesRemoved,
          keptDisconnected: scope.kept.length,
        });
      } catch (e) {
        const message = String(e && e.message || '');
        const status = /账号正在切换|会话同步尚未完成|无法可靠区分会话归属/.test(message) || e && e.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT' ? 409 : 500;
        const redact = (value) => (typeof redactDiagnosticText === 'function'
          ? redactDiagnosticText(String(value == null ? '' : value), 200)
          : String(value == null ? '' : value).slice(0, 120));
        const detail = redact(message);
        const extra = [];
        if (e && e.rollbackError) extra.push('回滚错误=' + redact(e.rollbackError));
        if (e && e.cause) extra.push('原因=' + redact(e.cause && e.cause.message || e.cause));
        log('[sessions-delete] 删除失败: ' + detail + (extra.length ? ' ' + extra.join(' ') : ''));
        return json(res, status, status === 409
          ? {
            ok: false,
            error: /账号正在切换/.test(message) ? '账号正在切换 请稍后重试'
              : /会话同步尚未完成/.test(message) ? '会话同步尚未完成 请稍后重试' : '无法可靠区分会话归属 请稍后重试',
          }
          : {
            ok: false,
            error: '删除会话失败',
            // 500 的原因不再只埋在 daemon.log：脱敏后随响应返回，前端 toast 优先展示。
            detail,
            retryable: true,
          });
      } finally {
        if (releaseSessionSync) releaseSessionSync();
      }
    });
  }
  // 清理空壳会话：POST /api/sessions/cleanup-empty
  // 只处理「没有标题、没有任何正文」的会话记录（自动化失败留下的空任务、
  // 新建后没发出去的草稿）。软删，不删消息文件，可从回收站恢复。
  if (req.method === 'POST' && p === '/api/sessions/cleanup-empty') {
    return readBody(req).then(async (body) => {
      const preview = !!(body && body.preview === true);
      if (!body || (body.confirm !== true && body.preview !== true)) return json(res, 400, { ok: false, error: '需要确认后才能清理空壳会话' });
      let releaseSessionSync = null;
      if (!preview) {
        try {
          if (typeof assertAccountSwitchIdle === 'function') {
            releaseSessionSync = await assertAccountSwitchIdle();
          }
        } catch (error) {
          const message = String(error && error.message || '');
          log('[sessions-cleanup-empty] 获取切号互斥失败: ' + (typeof redactDiagnosticText === 'function' ? redactDiagnosticText(message, 120) : message.slice(0, 120)));
          const busyMessage = /账号正在切换/.test(message) ? '账号正在切换 请稍后重试'
            : /会话同步尚未完成/.test(message) ? '会话同步尚未完成 请稍后重试' : '当前会话操作忙碌 请稍后重试';
          return json(res, 409, { ok: false, error: busyMessage });
        }
      }
      try {
        // 多取一行判断是否还有下一批；单次上限 5000（与永久清理同口径），
        // 避免一次请求锁库太久。
        const fetched = await sqliteQuery(
          "SELECT id, user_id, title, custom_title, created_at, updated_at, is_background_automation, deleted_at FROM sessions "
          + "WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 "
          + "AND TRIM(COALESCE(title, '')) = '' AND TRIM(COALESCE(custom_title, '')) = '' "
          + "ORDER BY created_at ASC LIMIT 5001;"
        );
        const hasMore = fetched.length > 5000;
        const rows = fetched.slice(0, 5000);
        const shellIds = await findShellSessionIds(rows);
        if (preview) {
          const shellSet = new Set(shellIds.map((id) => String(id)));
          const items = rows.filter((row) => shellSet.has(String(row.id || ''))).map((row) => ({
            id: String(row.id || ''),
            userId: String(row.user_id || ''),
            title: String(row.title || ''),
            customTitle: String(row.custom_title || ''),
            createdAt: Number(row.created_at) || 0,
            updatedAt: Number(row.updated_at) || 0,
          }));
          return json(res, 200, {
            ok: true, preview: true, scanned: rows.length,
            total: items.length, items: items.slice(0, 100), listTruncated: items.length > 100, hasMore,
          });
        }
        if (!shellIds.length) {
          log('[sessions-cleanup-empty] 没有可清理的空壳会话 候选 ' + rows.length + ' hasMore=' + hasMore);
          return json(res, 200, { ok: true, scanned: rows.length, deleted: 0, hasMore });
        }
        const result = await softDeleteAutomationSessions(shellIds, '清理空壳会话');
        if (result.deleted) {
          // 空壳会话同样进回收站账本（CodeDaddy 直接删除，不登记）：留 7 天可恢复，
          // 之后永久删除，避免行一直累积。
          if (!result.hard) {
            try { automationSessionRetention.recordPruned(DATA_DIR, result.ids, Date.now()); }
            catch (error) { log('[sessions-cleanup-empty] 登记回收站账本失败: ' + error.message); }
          }
          await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'sessions-cleanup-empty').catch(() => {});
          await SESSION_SEARCH.initialize().catch(() => {});
        }
        log('[sessions-cleanup-empty] 已清理 ' + result.deleted + ' 个空壳会话 候选 ' + rows.length + ' hasMore=' + hasMore);
        return json(res, 200, {
          ok: true,
          scanned: rows.length,
          deleted: result.deleted,
          skipped: Math.max(0, rows.length - result.deleted),
          hasMore,
        });
      } catch (error) {
        const message = String(error && error.message || '');
        const status = /账号正在切换|会话同步尚未完成|无法可靠区分会话归属/.test(message)
          || error && error.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT' ? 409 : 500;
        log('[sessions-cleanup-empty] 清理失败: ' + (typeof redactDiagnosticText === 'function' ? redactDiagnosticText(message, 200) : message.slice(0, 120)));
        const clientError = status === 409
          ? (/账号正在切换/.test(message) ? '账号正在切换 请稍后重试'
            : /会话同步尚未完成/.test(message) ? '会话同步尚未完成 请稍后重试' : '无法可靠区分会话归属 请稍后重试')
          : '清理空壳会话失败';
        return json(res, status, { ok: false, error: clientError });
      } finally {
        if (releaseSessionSync) releaseSessionSync();
      }
    });
  }
  // 永久清理官方客户端已软删除的会话：WorkBuddy 的删除只写 deleted_at，
  // 行和消息/附件文件仍留在本机。这里只处理 deleted_at IS NOT NULL 的会话。
  if (req.method === 'POST' && p === '/api/sessions/purge-deleted') {
    return readBody(req).then(async (body) => {
      let releaseSessionSync = null;
      try {
        const uid = String(body && body.uid || '').trim();
        const allAccounts = !!(body && body.allAccounts === true);
        const preview = !!(body && body.preview === true);
        if (uid) assertSessionAccountIdentity(uid);
        // 账号未知时绝不能默认清理全部账号：那会跨账号误删，必须显式确认。
        if (!uid && !allAccounts) {
          return json(res, 409, { ok: false, error: '账号未识别 请先登录或显式选择全部账号' });
        }
        if (typeof assertAccountSwitchIdle === 'function') {
          releaseSessionSync = await assertAccountSwitchIdle();
        }
        const clauses = ['deleted_at IS NOT NULL', 'COALESCE(is_background_automation, 0) = 0'];
        const params = [];
        if (uid) { clauses.push('user_id = ?'); params.push(uid); }
        // 多取一行判断是否还有未处理的软删会话；处理上限仍是 5000。
        const fetched = await sqliteQuery(
          'SELECT id, user_id, title, custom_title, updated_at, deleted_at FROM sessions WHERE ' + clauses.join(' AND ') + ' ORDER BY deleted_at ASC LIMIT 5001;',
          params
        );
        const hasMore = fetched.length > 5000;
        const rows = fetched.slice(0, 5000);
        // 逐行校验归属账号；user_id 为空的脏行跳过并计入 skipped，不参与任何
        // 跨账号清理（静默丢弃会让面板误以为全部清完）。
        let skipped = 0;
        const verifiedRows = rows.filter((row) => {
          const rowUid = String(row.user_id || '').trim();
          if (!rowUid) { skipped++; return false; }
          assertSessionAccountIdentity(rowUid);
          return true;
        });
        const requestedIds = verifiedRows.map((row) => String(row.id || '')).filter((id) => isValidSessionId(id));
        if (!requestedIds.length) {
          if (preview) {
            return json(res, 200, {
              ok: true, preview: true, purged: 0, cascaded: 0, skipped, hasMore,
              total: 0, items: [], listTruncated: false,
            });
          }
          log(`[sessions-purge] 没有可清理的软删除会话 skipped=${skipped} hasMore=${hasMore}`);
          return json(res, 200, { ok: true, purged: 0, filesRemoved: 0, skipped, hasMore });
        }
        // 删除即同步：清理前展开 lineage，只永久清理已软删的同源副本（其它账号
        // 的活副本保留并独立），同时给全部成员账号写「已删除」排除，保证清理后
        // 切号不会再复制回来。
        const members = collectLineageMembersForDelete(DATA_DIR, requestedIds);
        const memberIds = Array.from(new Set(
          members.map((member) => String(member.id || '')).filter((id) => isValidSessionId(id))
        ));
        const memberRows = memberIds.length
          ? await sqliteQuery(
            'SELECT id, user_id, title, custom_title, updated_at, deleted_at FROM sessions WHERE deleted_at IS NOT NULL AND id IN (' + sqlPlaceholders(memberIds) + ');',
            memberIds
          )
          : [];
        memberRows.forEach((row) => {
          const rowUid = String(row.user_id || '').trim();
          if (rowUid) assertSessionAccountIdentity(rowUid);
        });
        const deleteIds = Array.from(new Set(
          memberRows.map((row) => String(row.id || '')).filter((id) => isValidSessionId(id))
        ));
        if (preview) {
          const requestedSet = new Set(requestedIds);
          const rowById = new Map();
          verifiedRows.forEach((row) => rowById.set(String(row.id || ''), row));
          memberRows.forEach((row) => rowById.set(String(row.id || ''), row));
          const items = deleteIds.map((id) => {
            const row = rowById.get(id) || {};
            return {
              id,
              userId: String(row.user_id || ''),
              title: String(row.title || ''),
              customTitle: String(row.custom_title || ''),
              updatedAt: row.updated_at || null,
              deletedAt: row.deleted_at || null,
              cascade: !requestedSet.has(id),
            };
          });
          return json(res, 200, {
            ok: true, preview: true, purged: items.length,
            cascaded: Math.max(0, deleteIds.length - requestedIds.length),
            filesRemoved: 0, skipped, hasMore,
            total: items.length,
            items: items.slice(0, 100),
            listTruncated: items.length > 100,
          });
        }
        // Record the deletion before removing rows, so allSessions sync cannot
        // recreate these copies on the next switch. preserveMembers 让恢复入口仍然可用。
        recordSessionDeletion(DATA_DIR, verifiedRows.concat(memberRows), {
          preserveMembers: true,
          excludeLineageMembers: true,
        });
        // 同源成员里仍然活着的其它账号副本必须保留并独立：从 lineage 摘除，
        // 否则它们会带着排除标记被下一次核对误判成「用户恢复」。
        const deleteSet = new Set(deleteIds);
        if (typeof removeAutoCopySessionMember === 'function') {
          for (const member of members) {
            const mid = String(member && member.id || '');
            if (!mid || deleteSet.has(mid) || !isValidSessionId(mid)) continue;
            const lineageId = String(member && member.lineageId || '');
            if (!lineageId) continue;
            try { removeAutoCopySessionMember(DATA_DIR, lineageId, String(member.uid || ''), mid); } catch (_) {}
          }
        }
        let filesRemoved = 0;
        if (codeBuddyFiles) {
          for (const id of deleteIds) {
            try { filesRemoved += codeBuddyFiles.remove(id); } catch (_) {}
          }
        } else {
          for (const id of deleteIds) {
            try { filesRemoved += deleteSessionFiles(PROFILE.dataRoot, id); }
            catch (error) { log(`[sessions-purge] 删除文件 ${id} 失败: ${error.message}`); }
          }
        }
        if (deleteIds.length) {
          await sqliteRun(
            'DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(deleteIds) + ');',
            deleteIds
          );
          // 硬删成功后按会话表收敛一次同步元数据：只保留删除排除（上面那次
          // preserveMembers）会让血缘成员与复制账本一直指向已不存在的会话，
          // 面板就会长期列出失效项。墓碑仍在，恢复入口照样能按 lineage 解除排除。
          try {
            const remaining = await sqliteQuery('SELECT id FROM sessions;');
            const existingIds = new Set(remaining.map((row) => String(row && row.id || '').trim()).filter(Boolean));
            const pruned = pruneAutoCopyStaleEntries(DATA_DIR, existingIds);
            if (pruned.changed) {
              log(`[sessions-purge] 同步清理失效记录 成员 ${pruned.removedMembers} 会话组 ${pruned.removedLineages} 复制记录 ${pruned.removedCopies}`);
            }
          } catch (error) {
            log(`[sessions-purge] 清理失效同步记录失败: ${error.message}`);
          }
        }
        deleteIds.forEach((id) => invalidateSessionSize(id));
        await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'sessions-purge').catch(() => {});
        await SESSION_SEARCH.initialize().catch(() => {});
        deleteIds.forEach((id) => SESSION_SEARCH.removeSession(id));
        log(`[sessions-purge] 已永久清理 ${deleteIds.length} 个软删除会话 同源软删 ${Math.max(0, deleteIds.length - requestedIds.length)} 保留活副本 ${Math.max(0, members.length - memberIds.length)} 文件 ${filesRemoved} 项 skipped=${skipped} hasMore=${hasMore}`);
        return json(res, 200, {
          ok: true,
          purged: deleteIds.length,
          cascaded: Math.max(0, deleteIds.length - requestedIds.length),
          filesRemoved,
          skipped,
          hasMore,
        });
      } catch (error) {
        const message = String(error && error.message || '');
        const status = /账号正在切换|会话同步尚未完成|无法可靠区分会话归属/.test(message) || error && error.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT'
          ? 409
          : 500;
        log(`[sessions-purge] 清理失败: ${typeof redactDiagnosticText === 'function' ? redactDiagnosticText(message, 200) : message.slice(0, 120)}`);
        const clientError = status === 409
          ? (/账号正在切换/.test(message) ? '账号正在切换 请稍后重试'
            : /会话同步尚未完成/.test(message) ? '会话同步尚未完成 请稍后重试' : '无法可靠区分会话归属 请稍后重试')
          : '清理已删除会话失败';
        return json(res, status, { ok: false, error: clientError });
      } finally {
        if (releaseSessionSync) releaseSessionSync();
      }
    });
  }
  // 恢复会话：POST /api/sessions/restore { ids }
  if (req.method === 'POST' && p === '/api/sessions/restore') {
    return readBody(req).then((body) => {
      let ids;
      try { ids = normalizeSessionIdBatch(body && body.ids); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!ids.length) return json(res, 400, { ok: false, error: '未选择会话' });
      // 删除是按 lineage 级联到所有账号的，恢复同样按 lineage 撤销「已删除」
      // 排除：会话重新出现就会在下次同步时回到其它账号，而不是只在当前账号存在。
      // 已不在删除态（deleted_at IS NULL）的行不算恢复：否则未知/活着的 id 会得到
      // 一个「看起来成功」的回执，前端会误以为撤销了删除。
      return sqliteQuery(
        'SELECT id, user_id, cwd FROM sessions WHERE deleted_at IS NOT NULL AND id IN (' + sqlPlaceholders(ids) + ');',
        ids
      )
        .then((before) => {
          before.forEach((row) => assertSessionAccountIdentity(row.user_id));
          // CodeDaddy 面板删除会永久清理文件但目录层只留下 deleted_at 标记；
          // 恢复前必须确认正文/附件还在，不能把空壳会话悄悄放回列表。
          if (typeof codeBuddyFiles !== 'undefined' && codeBuddyFiles
            && before.some((row) => !codeBuddyFiles.hasContent(row))) {
            return json(res, 409, { ok: false, error: '会话正文已随删除清理 无法恢复' });
          }
          return sqliteRun(
            "UPDATE sessions SET deleted_at = NULL, updated_at = ? WHERE deleted_at IS NOT NULL AND id IN (" + sqlPlaceholders(ids) + ");",
            [Date.now(), ...ids]
          ).then((updateResult) => {
            // 以真实影响行数为准；存储层不支持 changes（CodeBuddy 存储）时退回
            // 上面 SELECT 命中的删除态行数，避免把 0 行当成成功。
            const changedRows = updateResult && updateResult.changes != null ? Number(updateResult.changes) : null;
            const restored = Number.isFinite(changedRows) ? changedRows : before.length;
            if (!restored) {
              return json(res, 404, { ok: false, error: '会话不存在或未处于删除状态' });
            }
            try { clearAutoCopyDeletionExclusions(DATA_DIR, before, { lineageWide: true }); }
            catch (error) { log('[sessions-restore] 解除同步排除失败: ' + error.message); }
            // 删除时记录的 lineage 状态（excludedUids / deletedMembers / enabled）
            // 必须一起撤销，否则重新出现的历史会话仍被判定为「已删除」而跳过同步。
            const releasedLineages = [];
            before.forEach((row) => {
              try {
                const released = releaseSessionDeletionLineage(DATA_DIR, row.user_id, row.id);
                if (released && released.released && released.lineageId && !releasedLineages.includes(released.lineageId)) {
                  releasedLineages.push(released.lineageId);
                }
              } catch (error) {
                log('[sessions-restore] 撤销删除 lineage 失败: ' + error.message);
              }
            });
            ids.forEach((id) => SESSION_SEARCH.clearRemoved(id));
            ids.forEach((id) => SESSION_SEARCH.scheduleSession(id));
            return json(res, 200, { ok: true, restored, requested: ids.length, releasedLineages });
          });
        })
        .catch((e) => json(res, 500, { ok: false, error: e.message }));
    });
  }

  // 应用主题：独立应用页面自己按 /panel/theme 应用整窗主题 这里只保存选择
