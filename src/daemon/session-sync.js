function getSessionDirtyIndex() {
  if (sessionDirtyState) return sessionDirtyState.index;
  let raw = null;
  try { if (SESSION_DIRTY_FILE) raw = JSON.parse(fs.readFileSync(SESSION_DIRTY_FILE, 'utf8')); } catch (_) {}
  const index = typeof createDirtyIndex === 'function'
    ? createDirtyIndex(raw)
    : { get: () => null, mark: () => null, markBaseline: () => false, clear: () => false, shouldSync: () => true, isInitialized: () => false, state: {} };
  sessionDirtyState = { index, timer: null, dirty: false };
  return index;
}
function scheduleSessionDirtySave() {
  const state = sessionDirtyState;
  if (!state || !state.dirty || state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!state.dirty) return;
    state.dirty = false;
    try {
      if (!SESSION_DIRTY_FILE) return;
      fs.mkdirSync(path.dirname(SESSION_DIRTY_FILE), { recursive: true });
      replaceFileWithRetry(SESSION_DIRTY_FILE, JSON.stringify(state.index.state), 0o600);
    } catch (_) { state.dirty = true; }
  }, 250);
  if (typeof state.timer.unref === 'function') state.timer.unref();
}
function markSessionDirty(uid, sessionId, event, at) {
  const state = sessionDirtyState || (getSessionDirtyIndex(), sessionDirtyState);
  const before = state.index.get(uid, sessionId);
  const marker = state.index.mark(uid, sessionId, event, at);
  if (marker && (!before || before.at !== marker.at || before.event !== marker.event)) {
    state.dirty = true;
    scheduleSessionDirtySave();
  }
  return marker;
}
function markSessionDirtyBaseline(uid) {
  const state = sessionDirtyState || (getSessionDirtyIndex(), sessionDirtyState);
  if (state.index.markBaseline(uid)) {
    state.dirty = true;
    scheduleSessionDirtySave();
  }
}
function clearSessionDirty(uid, sessionId, expectedAt) {
  const state = sessionDirtyState || (getSessionDirtyIndex(), sessionDirtyState);
  if (!state.index.clear(uid, sessionId, expectedAt)) return false;
  state.dirty = true;
  scheduleSessionDirtySave();
  return true;
}

function mappingSourceRevisionMatches(mapping, sourceUid, sourceRow) {
  if (!mapping) return false;
  const sourceRevision = sessionCopyRowRevision(sourceRow);
  const sourceRevisions = mapping.sourceRevisions;
  if (sourceRevisions && typeof sourceRevisions === 'object' &&
      sourceRevisions[String(sourceUid || '')] === sourceRevision) return true;
  if (mapping.sourceUid && String(mapping.sourceUid) === String(sourceUid || '') &&
      mapping.sourceRevision === sourceRevision) return true;
  const contentRevision = sessionCopyContentRevision(sourceRow);
  if (mapping.sourceStateRevision === sessionCopyStableStateRevision(sourceRow)) return true;
  if (mapping.sourceContentRevision === contentRevision) return true;
  // Mappings written before sourceStateRevision existed contain the same
  // content tuple after the id/user fields. Accept that tuple for migration.
  try {
    const legacy = JSON.parse(mapping.sourceRevision);
    if (Array.isArray(legacy) && JSON.stringify(legacy.slice(2)) === sessionCopyStableStateRevision(sourceRow)) return true;
  } catch (_) {}
  return false;
}

// WorkBuddy may advance only updated_at while restoring/activating a
// conversation. That row change is a renderer lifecycle event; a real message
// edit also advances last_activity_at (or changes status/title metadata). Keep
// this narrower check separate from the full revision check so message edits
// still enter the snapshot worker.
function mappingSourceLifecycleRevisionMatches(mapping, sourceRow) {
  if (!mapping || !sourceRow) return false;
  const candidates = [];
  if (typeof mapping.sourceRevision === 'string') candidates.push(mapping.sourceRevision);
  if (typeof mapping.sourceStateRevision === 'string') candidates.push(mapping.sourceStateRevision);
  if (typeof mapping.sourceContentRevision === 'string') candidates.push(mapping.sourceContentRevision);
  const current = JSON.stringify([
    Number(sourceRow.last_activity_at || 0), String(sourceRow.status || ''),
    String(sourceRow.title || ''), String(sourceRow.custom_title || ''),
  ]);
  for (const value of candidates) {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed)) continue;
      const offset = parsed.length >= 7 ? 2 : 0;
      if (parsed.length >= offset + 5 && JSON.stringify(parsed.slice(offset + 1, offset + 5)) === current) return true;
    } catch (_) {}
  }
  return false;
}

function mappingWithSourceRevision(mapping, sourceUid, sourceRow) {
  const sourceRevision = sessionCopyRowRevision(sourceRow);
  const sourceRevisions = mapping && mapping.sourceRevisions && typeof mapping.sourceRevisions === 'object'
    ? Object.assign({}, mapping.sourceRevisions)
    : {};
  sourceRevisions[String(sourceUid || '')] = sourceRevision;
  return {
    sourceRevision,
    sourceUid: String(sourceUid || ''),
    sourceContentRevision: sessionCopyContentRevision(sourceRow),
    sourceStateRevision: sessionCopyStableStateRevision(sourceRow),
    sourceRevisions,
    ...(mapping && mapping.titleBaselines ? { titleBaselines: mapping.titleBaselines } : {}),
  };
}

function mappingTargetRevisionMatches(mapping, targetRow) {
  if (!mapping || !targetRow) return false;
  const stable = sessionCopyStableStateRevision(targetRow);
  if (mapping.targetStateRevision === stable) return true;
  try {
    const legacy = JSON.parse(mapping.targetRevision);
    if (Array.isArray(legacy) && JSON.stringify(legacy.slice(2)) === stable) return true;
  } catch (_) {}
  return mapping.targetRevision === sessionCopyRowRevision(targetRow);
}

// Opening a copied conversation can refresh its status/last-activity fields
// without changing any session files. Treat that lifecycle-only drift as a
// stable target when planning incremental sync; actual content/title revision
// changes still go through the normal worker path.
function mappingTargetLifecycleRevisionMatches(mapping, targetRow) {
  if (!mapping || !targetRow) return false;
  const candidates = [];
  if (typeof mapping.targetRevision === 'string') candidates.push(mapping.targetRevision);
  if (typeof mapping.targetStateRevision === 'string') candidates.push(mapping.targetStateRevision);
  for (const value of candidates) {
    try {
      const parsed = JSON.parse(value);
      if (!Array.isArray(parsed) || parsed.length < 5) continue;
      // Revisions are [updatedAt, lastActivityAt, status, title, customTitle]
      // or their row form with the id/user prefix. Activation can rewrite all
      // lifecycle fields; title/custom title remain the user-facing identity.
      const offset = parsed.length >= 7 ? 2 : 0;
      const comparable = JSON.stringify([parsed[offset + 3], parsed[offset + 4]]);
      const now = JSON.stringify([String(targetRow.title || ''), String(targetRow.custom_title || '')]);
      if (comparable === now) return true;
    } catch (_) {}
  }
  return false;
}

async function copySessionRecord(src, targetUid, options = {}) {
  if (accountSwitchInProgress && !options.auto) throw new Error('账号正在切换 请稍后同步');
  const sourceUid = String(options.sourceUid || src.user_id || '').trim();
  targetUid = String(targetUid || '').trim();
  if (!sourceUid || !targetUid || sourceUid === targetUid) return { status: 'skipped', sourceId: src.id, targetId: src.id };
  // 任务传入取消钩子时，等待运行中会话空闲期间可被用户停止及时中断。
  const idleWaitOptions = typeof options.isCancelled === 'function' ? { isCancelled: options.isCancelled } : {};
  assertSessionAccountIdentity(sourceUid);
  assertSessionAccountIdentity(targetUid);
  // Provenance, not matching titles/timestamps, identifies an existing copy.
  const lineageId = options.lineageId || getAutoCopySession(DATA_DIR, sourceUid, src.id).lineageId ||
    ensureAutoCopySession(DATA_DIR, sourceUid, src.id, { enabled: false });
  // Multiple session workers may finish together. Serialize only the shared
  // meta.json read-modify-write operations; filesystem snapshots stay parallel.
  const withAutoCopyMetaWrite = (task) => {
    const previous = copySessionRecord._metaWriteTail || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    copySessionRecord._metaWriteTail = current.catch(() => {});
    return current;
  };
  const perform = async () => {
    await yieldAutoCopyToRenderer();
    const readRow = async (id, uid) => (await sqliteQuery(
      'SELECT ' + SESSION_COPY_COLUMNS.join(',') + ' FROM sessions WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 LIMIT 1;', [id, uid]
    ))[0];
    const sourceRow = await readRow(src.id, sourceUid);
    if (!sourceRow) throw new Error('源会话已变化 请重试');
    // Do not multiply huge attachment-heavy sessions across every account.
    // The active conversation and manual copies are allowed to exceed the cap.
    if (options.auto && !options.allowLarge) {
      try {
        const sizes = await readSessionSizesCached([sourceRow.id], {});
        const bytes = sizes.get(String(sourceRow.id));
        if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > AUTO_COPY_MAX_BYTES) {
          const limitMb = Math.round(AUTO_COPY_MAX_BYTES / 1048576);
          log(`[sessions-auto-copy] 会话 ${sourceRow.id} 体积 ${(bytes / 1048576).toFixed(1)}MB 超过自动同步上限 ${limitMb}MB 已跳过 可手动同步`);
          return {
            status: 'skipped',
            reason: 'too-large',
            sourceId: sourceRow.id,
            targetId: null,
            sourceBytes: bytes,
            totalBytes: bytes,
            warning: '会话超过 ' + limitMb + ' MB 自动同步已跳过 可手动同步',
          };
        }
      } catch (_) { /* size lookup is advisory */ }
    }
    const sourceContextWindow = await readSessionContextWindow(sourceRow.id);
    const dirtyIndex = typeof getSessionDirtyIndex === 'function' ? getSessionDirtyIndex() : null;
    const dirtyMarker = options.auto && dirtyIndex ? dirtyIndex.get(sourceUid, sourceRow.id) : null;
    const finishAutoDirty = (targetId, changed = false) => {
      if (!options.auto) return;
      if (changed && typeof markSessionDirty === 'function') {
        // A pairwise copy is not an acknowledgement from every account. Keep
        // both updated members eligible for other destinations, including a
        // later return through an already-synchronised account. Per-target
        // mapping revisions still suppress workers for completed pairs.
        const retain = (uid, id) => {
          const current = dirtyIndex && dirtyIndex.get(uid, id);
          if (!current || current.event !== 'sessionSynced') {
            // Preserve the timestamp of a concurrent renderer update.
            markSessionDirty(uid, id, 'sessionSynced', current ? current.at : undefined);
          }
        };
        retain(sourceUid, sourceRow.id);
        if (targetId) retain(targetUid, targetId);
        return;
      }
      if (dirtyMarker && dirtyMarker.event !== 'sessionSynced' && typeof clearSessionDirty === 'function') {
        clearSessionDirty(sourceUid, sourceRow.id, dirtyMarker.at);
      }
    };
    const mapping = getAutoCopyMapping(DATA_DIR, lineageId, targetUid);
    const reverseMapping = getAutoCopyMapping(DATA_DIR, lineageId, sourceUid);
    const ids = new Set(getAutoCopySessionMembers(DATA_DIR, lineageId, targetUid));
    if (mapping && mapping.targetId) ids.add(mapping.targetId);
    const candidates = [];
    for (const id of ids) {
      const row = await readRow(id, targetUid);
      if (row) candidates.push(row);
    }
    const targetExcluded = options.auto && isAutoCopyTargetExcluded(DATA_DIR, lineageId, targetUid);
    if (targetExcluded) {
      // 排除判断优先于「还有候选副本」：目标账号已判定删除时不能再复制/更新，
      // 否则下一次切号会把官方删除的会话重新写回来。残留的活副本转入清理
      // （与官方删除核对同一套删除语义，不重复登记排除）。
      if (candidates.length) {
        try {
          const cleanup = await deleteSessionCopies(
            candidates.map((row) => String(row.id || '')),
            candidates.map((row) => ({ id: String(row.id || ''), user_id: targetUid })),
            { recordDeletion: false }
          );
          log(`[sessions-auto-copy] 目标账号已标记删除 清理残留副本 ${cleanup.deleted} 个 (lineage ${lineageId})`);
        } catch (error) {
          log('[sessions-auto-copy] 清理已删除会话的残留副本失败: ' + error.message);
        }
      }
      return { status: 'skipped', reason: 'target-excluded', sourceId: src.id, targetId: null };
    }
    // A previous daemon could have created the target row and crashed before
    // persisting its lineage member/mapping. Repeated account switches must
    // recover that exact content instead of allocating another physical row.
    // Restrict the recovery probe to the same workspace/title so unrelated
    // sessions are never merged by a fuzzy match; the snapshot comparison
    // below remains the final proof of identity.
    if (!candidates.length && (!mapping || !mapping.targetId) && sourceRow.cwd) {
      try {
        const fallbackRows = await sqliteQuery(
          'SELECT ' + SESSION_COPY_COLUMNS.join(',') + ' FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 AND user_id = ? AND cwd = ? AND title = ? AND custom_title = ?;',
          [targetUid, sourceRow.cwd, sourceRow.title || '', sourceRow.custom_title || '']
        );
        for (const row of fallbackRows || []) {
          if (row && String(row.id || '') !== String(sourceRow.id || '')) candidates.push(row);
        }
      } catch (_) {}
    }
    const targetIds = candidates.length ? candidates.map(row => row.id) : [crypto.randomUUID()];
    // Native history paths require ownership even before a destination row exists.
    if (codeBuddyFiles) {
      codeBuddyFiles.register(sourceRow);
      for (const id of targetIds) codeBuddyFiles.register(candidates.find(row => row.id === id) || {...sourceRow,id,user_id:targetUid});
    }
    const aliases = getAutoCopySessionMemberRecords(DATA_DIR, lineageId).map(member => member.id).concat(targetIds);
    const syncCache = getSessionSyncCache();
    const existingMappingTarget = mapping && mapping.targetId ? candidates.find(row => row.id === mapping.targetId) : null;
    // Automatic switching revisits the same source/target pairs frequently.
    // WorkBuddy updates the session row whenever its content changes. Validate
    // the persisted source/target row revisions before paying for a complete
    // recursive snapshot and hash comparison. Do not scan projects/ here:
    // there can be thousands of unrelated project directories, and doing that
    // once per unchanged session made account switching slower than copying.
    // Fast path is opt-in by fingerprintVersion so mappings written before
    // revision persistence are revalidated once through the normal snapshot
    // comparison path.
    if (options.auto && existingMappingTarget && mapping.fingerprintVersion === 3 &&
        sessionTitlePair(sourceRow) === sessionTitlePair(existingMappingTarget) &&
        mappingSourceRevisionMatches(mapping, sourceUid, sourceRow) &&
        mappingTargetRevisionMatches(mapping, existingMappingTarget)) {
      if (!titleBaselineEntry(mapping, sourceRow, existingMappingTarget)) {
        await withAutoCopyMetaWrite(() => setAutoCopyMapping(DATA_DIR, lineageId, targetUid, {
          ...mapping, ...mappingWithTitleBaseline(mapping, reverseMapping, sourceRow, existingMappingTarget),
        }));
      }
      const sourceBytes = Number(mapping.sourceBytes);
      const totalBytes = Number(mapping.totalBytes);
      const warning = (Number.isFinite(sourceBytes) ? sourceBytes : 0) > 1024 * 1024 * 1024
        ? '会话超过 1 GB 同步可能较慢' : '';
      finishAutoDirty(existingMappingTarget.id);
      return {
        status: 'skipped', sourceId: sourceRow.id, targetId: existingMappingTarget.id,
        branched: false, failedFiles: 0, warning,
        sourceBytes: Number.isFinite(sourceBytes) ? sourceBytes : 0,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : (Number.isFinite(sourceBytes) ? sourceBytes : 0),
        copiedBytes: 0,
      };
    }
    // Version 3 proves transcript runtime IDs were rebound, not merely that
    // two accounts have equal messages. Revalidate legacy mappings once.
    let runtimeRepairBytes = 0;
    const readAndRepairSnapshot = async id => {
      let snapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, id, aliases, syncCache);
      if (PROFILE.kind !== 'workbuddy') return snapshot;
      const row = id === sourceRow.id ? sourceRow : candidates.find(candidate => candidate.id === id);
      const guard = async () => {
        await assertSessionSyncIdle([id], idleWaitOptions);
        if (row && JSON.stringify(await readRow(id, row.user_id)) !== JSON.stringify(row)) {
          throw new Error('会话记录正在变化 请稍后重试');
        }
      };
      const repaired = await sessionSync.repairRuntimeIdentity(snapshot, {
        backupRoot: path.join(DATA_DIR, 'session-sync-backups'), guard,
        commit: async verify => { await guard(); await verify(); },
      });
      runtimeRepairBytes += repaired.copiedBytes;
      if (repaired.copied) snapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, id, aliases, syncCache);
      return snapshot;
    };
    let left = await readAndRepairSnapshot(sourceRow.id);
    const selection = await sessionSync.selectTargetSnapshot(left, targetIds, async id => {
      await yieldAutoCopyToRenderer();
      return readAndRepairSnapshot(id);
    }, mapping && mapping.targetId);
    // A divergent source still needs to reach the destination. Publish it as
    // a new physical session in the same lineage, so later scans find it by
    // content and do not create another copy on every switch.
    const branched = selection.comparison.kind === 'conflict';
    if (branched && targetExcluded) return { status: 'skipped', sourceId: src.id, targetId: null };
    const targetId = branched ? crypto.randomUUID() : selection.targetId;
    if (branched) {
      // 分叉会在目标账号新增一条物理会话；记录完整 lineage/源/目标，
      // 便于事后区分“正常分叉”与“投影抖动导致的重复副本”。
      log(`[sessions-auto-copy] 内容分叉 创建新副本 lineage=${lineageId} source=${sourceRow.id} target=${targetId}`);
      aliases.push(targetId);
      if (codeBuddyFiles) codeBuddyFiles.register({...sourceRow,id:targetId,user_id:targetUid});
    }
    const existing = candidates.find(row => row.id === targetId) || null;
    // Equal message snapshots still need independent title synchronization.
    // The trimmed selection is enough; no message file rewrite is needed.
    if (!branched && selection.comparison.kind === 'equal') {
      let titleChanged = false;
      if (existing && sessionTitlePair(sourceRow) !== sessionTitlePair(existing)) {
        const baseline = sharedTitleBaseline(mapping, reverseMapping, sourceRow, existing);
        const sourceChanged = baseline !== null && baseline !== sessionTitlePair(sourceRow);
        const targetChanged = baseline !== null && baseline !== sessionTitlePair(existing);
        // Activation timestamps do not prove which title was edited.
        if (baseline === null || sourceChanged === targetChanged) {
          return { status: 'conflict', sourceId: src.id, targetId, warning: '两端会话标题不同 已保留各自标题 请统一后重试' };
        }
        const from = sourceChanged ? sourceRow : existing;
        const to = sourceChanged ? existing : sourceRow;
        await assertSessionSyncIdle([sourceRow.id, existing.id], idleWaitOptions);
        if (JSON.stringify(await readRow(sourceRow.id, sourceUid)) !== JSON.stringify(sourceRow) ||
            JSON.stringify(await readRow(existing.id, targetUid)) !== JSON.stringify(existing)) {
          throw new Error('会话记录正在变化 请稍后重试');
        }
        const updatedAt = Math.max(Number(to.updated_at || 0), Number(from.updated_at || 0));
        const result = await sqliteRun(
          "UPDATE sessions SET title = ?, custom_title = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND COALESCE(title, '') = ? AND COALESCE(custom_title, '') = ? AND COALESCE(updated_at, 0) = ? " +
          "AND EXISTS (SELECT 1 FROM sessions AS source WHERE source.id = ? AND source.user_id = ? AND source.deleted_at IS NULL AND COALESCE(source.title, '') = ? AND COALESCE(source.custom_title, '') = ? AND COALESCE(source.updated_at, 0) = ?);",
          [from.title || '', from.custom_title || '', updatedAt, to.id, to.user_id, to.title || '', to.custom_title || '', Number(to.updated_at || 0),
            from.id, from.user_id, from.title || '', from.custom_title || '', Number(from.updated_at || 0)]
        );
        if (result && result.changes === 0) throw new Error('会话记录正在变化 请稍后重试');
        // The sqlite3 CLI backend cannot report changes. Verify its result
        // before acknowledging a title baseline after a conditional update.
        if (!result || result.changes == null) {
          const saved = await readRow(to.id, to.user_id);
          const freshSource = await readRow(from.id, from.user_id);
          if (!saved || sessionTitlePair(saved) !== sessionTitlePair(from) || Number(saved.updated_at || 0) !== updatedAt ||
              JSON.stringify(freshSource) !== JSON.stringify(from)) throw new Error('会话记录正在变化 请稍后重试');
        }
        Object.assign(to, { title: from.title || '', custom_title: from.custom_title || '', updated_at: updatedAt });
        titleChanged = true;
      }
      await withAutoCopyMetaWrite(() => {
        // 成员与映射一次落盘：分两次写会留下「成员已加、映射未写」的持久态，
        // 崩溃后要等下次计划重算，面板在这期间把这条会话显示成未同步。
        setAutoCopySessionMemberAndMapping(DATA_DIR, lineageId, targetUid, targetId, {
          targetId, status: 'copied', failedFiles: 0, fingerprintVersion: 3,
          ...mappingWithSourceRevision(mapping, sourceUid, sourceRow),
          ...mappingWithTitleBaseline(mapping, reverseMapping, sourceRow, existing),
          targetRevision: sessionCopyRowRevision(existing || { ...sourceRow, id: targetId, user_id: targetUid }),
          targetStateRevision: sessionCopyStableStateRevision(existing || { ...sourceRow, id: targetId, user_id: targetUid }),
          sourceBytes: left.totalBytes, totalBytes: left.totalBytes,
        });
      });
      const warning = left.totalBytes > 1024 * 1024 * 1024 ? '会话超过 1 GB 同步可能较慢' : '';
      finishAutoDirty(targetId, titleChanged || runtimeRepairBytes > 0);
      return { status: titleChanged || runtimeRepairBytes ? 'copied' : 'skipped', sourceId: src.id, targetId, branched: false, failedFiles: 0, warning, sourceBytes: left.totalBytes, totalBytes: left.totalBytes, copiedBytes: runtimeRepairBytes };
    }
    let right = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, targetId, aliases, syncCache);
    // Size is advisory only; both manual and automatic sync keep all files.
    const warning = Math.max(left.totalBytes, right.totalBytes) > 1024 * 1024 * 1024
      ? '会话超过 1 GB 同步可能较慢' : '';
    // Selection may have yielded while inspecting other legacy copies.
    // Require the chosen complete snapshot to remain the same before writing.
    if (!branched && selection.snapshot.records && sessionSync.compareSnapshots(selection.snapshot, right).kind !== 'equal') {
      throw new Error('会话记录正在变化 请稍后重试');
    }
    const comparison = sessionSync.compareSnapshots(left, right);
    if (comparison.kind === 'conflict') throw new Error('会话记录正在变化 请稍后重试');
    let changed = runtimeRepairBytes > 0;
    let totalBytes = left.totalBytes;
    let copiedBytes = runtimeRepairBytes;
    let persistedTargetRow = existing || null;
    const update = async (from, to, fromRow, toRow, missingOnly = false) => {
      await yieldAutoCopyToRenderer();
      const verifyRows = async () => {
        await assertSessionSyncIdle([fromRow && fromRow.id, toRow && toRow.id], idleWaitOptions);
        const freshSource = await readRow(fromRow.id, fromRow.user_id);
        const freshTarget = toRow ? await readRow(toRow.id, toRow.user_id) : null;
        if (JSON.stringify(freshSource) !== JSON.stringify(fromRow) || (toRow && JSON.stringify(freshTarget) !== JSON.stringify(toRow))) {
          throw new Error('会话记录正在变化 请稍后重试');
        }
      };
      const commit = async (verifyPublished) => {
        await verifyRows();
        await verifyPublished();
        if (!toRow) {
          // Reserve provenance before the row becomes visible, so a crash
          // after insertion cannot create an untracked duplicate on retry.
          await withAutoCopyMetaWrite(() => addAutoCopySessionMember(DATA_DIR, lineageId, targetUid, targetId, { branchCopy: branched }));
          persistedTargetRow = await insertCopiedSession(fromRow, targetUid, targetId);
          await writeSessionContextWindow(targetId, sourceContextWindow);
          await copySessionUsage(fromRow.id, targetId);
        }
        else if (!missingOnly) {
          const updatedAt = Number(fromRow.updated_at || 0);
          const lastActivityAt = Number(fromRow.last_activity_at || fromRow.updated_at || 0);
          const updateResult = await sqliteRun(
            'UPDATE sessions SET title = ?, custom_title = ?, status = ?, updated_at = ?, last_activity_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL;',
            [fromRow.title || '', fromRow.custom_title || '', fromRow.status || 'Pending',
              updatedAt, lastActivityAt, toRow.id, toRow.user_id]
          );
          // 目标行可能在快照比较之后被删除/切换账号；0 行更新说明这次同步
          // 不能算成功，否则会把旧 mapping 当成已同步，下一次切换再建副本。
          if (updateResult && updateResult.changes === 0) throw new Error('目标会话已变化 请稍后重试');
          if (!updateResult || updateResult.changes == null) {
            const saved = await readRow(toRow.id, toRow.user_id);
            if (!saved) throw new Error('目标会话已变化 请稍后重试');
          }
          await writeSessionContextWindow(toRow.id, sourceContextWindow);
          await copySessionUsage(fromRow.id, toRow.id);
          persistedTargetRow = Object.assign({}, toRow, {
            title: fromRow.title || '', custom_title: fromRow.custom_title || '', status: fromRow.status || 'Pending',
            updated_at: updatedAt, last_activity_at: lastActivityAt,
          });
        }
      };
      const applied = await sessionSync.applySnapshotAsync(from, to, {
        backupRoot: path.join(DATA_DIR, 'session-sync-backups'), metadata: toRow,
        missingOnly, guard: verifyRows,
        onProgress: options.onProgress,
        commit,
      });
      totalBytes = applied.totalBytes;
      copiedBytes += applied.copiedBytes;
      changed = true;
    };
    if (comparison.kind === 'left-extends') await update(left, right, sourceRow, existing);
    else if (comparison.kind === 'right-extends') await update(right, left, existing, sourceRow);
    else if (comparison.kind === 'repair') {
      if (comparison.missingRight) await update(left, right, sourceRow, existing, true);
      if (comparison.missingLeft) {
        // Re-read after the first repair, so race detection uses current bytes.
        left = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, sourceRow.id, aliases, syncCache);
        right = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, targetId, aliases, syncCache);
        await update(right, left, existing, sourceRow, true);
      }
    }
    const mappingTarget = persistedTargetRow || existing || { ...sourceRow, id: targetId, user_id: targetUid };
    await withAutoCopyMetaWrite(() => {
      // 同 existing 回退路径：成员与映射一次落盘，不留「有成员无映射」的持久态。
      return setAutoCopySessionMemberAndMapping(DATA_DIR, lineageId, targetUid, targetId, {
        targetId, status: 'copied', failedFiles: 0, fingerprintVersion: 3,
        ...mappingWithSourceRevision(mapping, sourceUid, sourceRow),
        ...mappingWithTitleBaseline(mapping, reverseMapping, sourceRow, mappingTarget),
        targetRevision: sessionCopyRowRevision(mappingTarget),
        targetStateRevision: sessionCopyStableStateRevision(mappingTarget),
        sourceBytes: left.totalBytes, totalBytes,
      });
    });
    finishAutoDirty(targetId, changed);
    return { status: changed ? 'copied' : 'skipped', sourceId: src.id, targetId, branched: branched && changed, failedFiles: 0, warning, sourceBytes: left.totalBytes, totalBytes, copiedBytes };
  };
  // One lineage lock also serializes manual copy and reverse-direction updates.
  const lockKey = lineageId;
  const previous = sessionCopyLocks.get(lockKey) || Promise.resolve();
  const current = previous.catch(() => {}).then(perform);
  sessionCopyLocks.set(lockKey, current);
  try {
    const result = await current;
    // 成功写入源/目标会话后，体积缓存立即失效，避免列表继续展示复制前的大小。
    if (result) {
      invalidateSessionSize(result.sourceId || src.id);
      if (result.targetId) invalidateSessionSize(result.targetId);
    }
    return result;
  }
  finally {
    if (sessionCopyLocks.get(lockKey) === current) sessionCopyLocks.delete(lockKey);
    scheduleSessionSyncCacheSave();
  }
}

async function buildAutoCopyPlanInner(sourceUid, targetUid, requestedSessionIds = []) {
  const source = String(sourceUid || '').trim();
  const target = String(targetUid || '').trim();
  if (!source || !target || source === target) return [];
  assertSessionAccountIdentity(source);
  assertSessionAccountIdentity(target);
  normalizeAutoCopyLineages(DATA_DIR);
  const rules = getAutoCopyRules(DATA_DIR, source);
  const requested = new Set((Array.isArray(requestedSessionIds) ? requestedSessionIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => id && id.length <= 200 && id !== '.' && id !== '..' &&
      !/[\\/\x00-\x1f\x7f]/.test(id) && !/^[ .]|[ .]$/.test(id) && !/[<>:"|?*]/.test(id)));
  if (!rules.allSessions && !rules.sessionIds.length && !rules.workspaces.length && !requested.size) return [];
  // session_settings 只有新版会话库才有；老库缺列时整条查询会报错，必须按实际列拼接。
  const planSettingsColumn = (await sessionHasColumn('session_settings')) ? ', session_settings' : '';
  const rows = await sqliteQuery(
    'SELECT id, cwd, user_id, title, custom_title, status, created_at, updated_at, last_activity_at, is_playground, source_mode, is_background_automation, mode, model, expert_id, expert_locale, expert_runtime_identity, expert_marketplace, permission_mode, use_sandbox_cli, project_id' + planSettingsColumn +
    ' FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 AND user_id = ? ORDER BY created_at DESC;',
    [source]
  );
  const workspaceSet = new Set(rules.workspaces.map(workspaceKeyOf));
  // 目标账号名单：自动路径按 会话 lineage > 工作区 > default 解析。
  // 用户手点同步（requested）直接放行，不受名单限制。
  const targetRules = rules.targets;
  // 计划侧不能只凭「预热标签 + 空标题」跳过会话：标题生成前可能已经有正文。
  // 只对疑似占位会话读一次体积，再用与列表相同的宽限期判据确认，读不出体积时放行。
  const prewarmIds = rows.filter((row) => {
    if (requested.has(String(row.id || ''))) return false;
    const knownLineageId = rules.allLineages && rules.allLineages[String(row.id || '')];
    return !knownLineageId && isPrewarmPlaceholderRow(row);
  }).map((row) => String(row.id || ''));
  const prewarmSizes = prewarmIds.length ? await readSessionSizesCached(prewarmIds, {}) : new Map();
  const selectedRows = rows.filter((row) => {
    if (requested.has(String(row.id || ''))) return true;
    // 官方预热的空会话不新建同步副本：它没有标题也没有正文，复制过去只是给别的
    // 账号多一份空记录，而官方回收它时还会连带删掉目标副本并写永久排除标记。
    // 已经有 lineage 的会话不在此列，既有同步关系保持不动，手动同步也不受影响。
    const knownLineageId = rules.allLineages && rules.allLineages[String(row.id || '')];
    if (!knownLineageId && isPrewarmedEmptyDraft(row, prewarmSizes.get(String(row.id || '')))) return false;
    if (!isAutoCopySessionSelected(rules, row)) return false;
    const lineageId = rules.allLineages && rules.allLineages[String(row.id || '')];
    return autoCopyTargetAllows(targetRules, target, { lineageId, workspace: row.cwd });
  });
  const mappings = getAutoCopyMappings(
    DATA_DIR,
    selectedRows.map((row) => {
      const known = rules.allLineages && rules.allLineages[String(row.id)];
      if (known) return known;
      if (!requested.has(String(row.id || '')) || typeof getAutoCopySession !== 'function') return null;
      try { return getAutoCopySession(DATA_DIR, source, row.id).lineageId; } catch (_) { return null; }
    }).filter(Boolean),
    target
  );
  const dirtyIndex = typeof getSessionDirtyIndex === 'function'
    ? getSessionDirtyIndex()
    : { shouldSync: () => true };
  // 目标账号已删除（excludedUids）的同源会话不进入自动复制计划：官方删除之后
  // 又在目标账号重建副本，正是「删掉后切回来又被同步一次」的来源。手动同步
  // （options.auto=false）仍然允许恢复，保留用户显式补救的通道。
  const targetExcludedLineages = new Set();
  try {
    const config = readAutoCopyConfig(DATA_DIR);
    for (const [lineageId, lineage] of Object.entries(config.sessions || {})) {
      if (lineage && Array.isArray(lineage.excludedUids) && lineage.excludedUids.includes(target)) {
        targetExcludedLineages.add(lineageId);
      }
    }
  } catch (_) { /* 元数据不可读时按未排除处理，复制前的排除检查仍然生效 */ }
  const clearStableDirtyMarker = (row, mapping, provenEqual = false) => {
    if (!mapping || mapping.fingerprintVersion !== 3 || !mapping.targetId ||
        (!provenEqual && !mappingSourceRevisionMatches(mapping, source, row))) return false;
    // A soft-deleted target is an explicit WorkBuddy deletion, not a missing
    // copy. Clear the marker and skip instead of resurrecting the session.
    if (targetDeletedIds && targetDeletedIds.has(String(mapping.targetId))) {
      const marker = typeof dirtyIndex.get === 'function' ? dirtyIndex.get(source, row.id) : null;
      if (marker && typeof clearSessionDirty === 'function') clearSessionDirty(source, row.id, marker.at);
      return true;
    }
    // A persisted mapping is not proof that the target row still exists: the
    // target account may have deleted it. Never clear the dirty marker (or skip
    // the copy) while the referenced target is missing.
    if (targetById && !targetById.has(String(mapping.targetId))) return false;
    if (typeof dirtyIndex.get !== 'function' || typeof clearSessionDirty !== 'function') return false;
    const marker = dirtyIndex.get(source, row.id);
    if (!marker) return false;
    // This target is current, but other members may still need the synced
    // content. Retain that eligibility while skipping this completed pair.
    if (marker.event === 'sessionSynced') return true;
    // Markers written by the pre-1.2.139 lifecycle signature can survive a
    // reload even though both persisted revisions prove the mapping is clean.
    // Clear only that proven no-op; a changed source revision remains dirty.
    clearSessionDirty(source, row.id, marker.at);
    return true;
  };
  const refreshStableMappedPayload = async (row, mapping, targetRow, lineageId) => {
    if (mappingSourceTitleChanged(mapping, source, row) || sessionTitlePair(row) !== sessionTitlePair(targetRow)) return false;
    if (!mapping || !mapping.targetId || !targetRow || !lineageId ||
        typeof sessionSync === 'undefined' || typeof sessionSync.readSnapshotAsync !== 'function' ||
        typeof sessionSync.compareSnapshots !== 'function') return false;
    try {
      const members = typeof getAutoCopySessionMemberRecords === 'function'
        ? getAutoCopySessionMemberRecords(DATA_DIR, lineageId).map((member) => member && member.id).filter(Boolean)
        : [];
      const aliases = Array.from(new Set([String(row.id), String(targetRow.id), ...members]));
      const cache = typeof getSessionSyncCache === 'function' ? getSessionSyncCache() : null;
      const sourceSnapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, row.id, aliases, cache);
      const targetSnapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, targetRow.id, aliases, cache);
      if (sessionSync.compareSnapshots(sourceSnapshot, targetSnapshot).kind !== 'equal') return false;
      setAutoCopyMapping(DATA_DIR, lineageId, target,
        Object.assign({}, mapping, mappingWithSourceRevision(mapping, source, row), {
          targetRevision: sessionCopyRowRevision(targetRow),
          targetStateRevision: sessionCopyStableStateRevision(targetRow),
          sourceBytes: sourceSnapshot.totalBytes,
          totalBytes: sourceSnapshot.totalBytes,
        }));
      return true;
    } catch (_) {
      return false;
    }
  };
  // A requested active session still needs its target id for post-switch
  // navigation, but it must not force a full snapshot when the renderer did
  // not report that session as dirty. Read target rows only for this narrow
  // requested-session check; regular no-op plans keep the original hot path.
  let targetRows = null;
  let targetById = null;
  let targetDeletedIds = null;
  const loadTargetRows = async () => {
    if (targetRows) return;
    // Keep soft-deleted rows in a separate set: they are intentional deletions
    // in WorkBuddy and must not be recreated by the full-mirror repair path.
    const allTargetRows = await sqliteQuery(
      'SELECT ' + SESSION_COPY_COLUMNS.join(',') + ', deleted_at FROM sessions WHERE user_id = ?;',
      [target]
    );
    targetRows = [];
    targetDeletedIds = new Set();
    for (const row of allTargetRows) {
      if (row.deleted_at) targetDeletedIds.add(String(row.id));
      else targetRows.push(row);
    }
    targetById = new Map(targetRows.map((row) => [String(row.id), row]));
  };
  if (requested.size) await loadTargetRows();
  // allSessions is a full-mirror mode. Load target rows even when every source
  // row is clean, so a missing/deleted target copy can be rebuilt on this switch.
  if (!targetRows && rules.allSessions) await loadTargetRows();
  const hasDirtyMarker = (row) => typeof dirtyIndex.get === 'function' && !!dirtyIndex.get(source, row.id);
  const initializedClean = (row) => typeof dirtyIndex.isInitialized === 'function' &&
    dirtyIndex.isInitialized(source) && !hasDirtyMarker(row);
  const stableTargetExists = (mapping) => !!(mapping && mapping.targetId && targetById &&
    targetById.has(String(mapping.targetId)) && (() => {
      const targetRow = targetById.get(String(mapping.targetId));
      return mappingTargetRevisionMatches(mapping, targetRow) ||
        mappingTargetLifecycleRevisionMatches(mapping, targetRow);
    })());
  // A lineage may contain several historical physical copies. Their persisted
  // source revision can refer to a different member even though the renderer
  // has established a clean baseline for the current account. Resolve target
  // rows once so that this legacy drift can stay on the metadata-only path.
  if (!targetRows && typeof dirtyIndex.isInitialized === 'function' && dirtyIndex.isInitialized(source)) {
    const hasRevisionDrift = selectedRows.some((row) => {
      if (!initializedClean(row)) return false;
      const lineageId = rules.allLineages && rules.allLineages[String(row.id)];
      const mapping = lineageId ? mappings.get(String(lineageId)) : null;
      return mapping && mapping.fingerprintVersion === 3 && mapping.targetId &&
        !mappingSourceRevisionMatches(mapping, source, row);
    });
    if (hasRevisionDrift) await loadTargetRows();
  }
  // Dirty lifecycle notifications need the target row to prove that the
  // mapped copy still exists before they can be cleared without a worker.
  if (!targetRows && selectedRows.some((row) => {
    if (!dirtyIndex.shouldSync(source, row.id)) return false;
    const lineageId = rules.allLineages && rules.allLineages[String(row.id)];
    const mapping = lineageId ? mappings.get(String(lineageId)) : null;
    return !!(mapping && mapping.targetId);
  })) await loadTargetRows();
  // Once the renderer has established a baseline, only sessions reported by
  // its lifecycle feed enter the copy worker. Before that first baseline the
  // conservative fallback keeps existing installations fully synchronised.
  // Do the source-side check before reading the target account: the common
  // no-op switch should be a single sessions query plus metadata lookup.
  // Keep the array realm of the SQLite result. Some embedders execute this
  // planner in a VM context; returning a foreign-realm array breaks callers'
  // strict structural comparisons even when the plan is empty. `filter`
  // preserves the source array's realm in both the daemon and VM harness.
  const dirtyRows = selectedRows.filter(() => false);
  for (const row of selectedRows) {
    const requestedRow = requested.has(String(row.id || ''));
    if (requestedRow) {
      const lineageId = (rules.allLineages && rules.allLineages[String(row.id)]) ||
        (typeof getAutoCopySession === 'function' && getAutoCopySession(DATA_DIR, source, row.id)?.lineageId);
      const mapping = lineageId ? mappings.get(String(lineageId)) : null;
      // 排除优先级高于 requested：目标账号已判定删除的会话不能被「当前会话」标记
      // 重新复制/更新回来，残留副本交给清理任务。
      if (lineageId && targetExcludedLineages.has(String(lineageId))) continue;
      if (mapping && targetDeletedIds && targetDeletedIds.has(String(mapping.targetId))) continue;
      if (mappingSourceTitleChanged(mapping, source, row) || mappingHasUnequalTitles(mapping) ||
          (targetById && mapping && targetById.has(String(mapping.targetId)) &&
           sessionTitlePair(row) !== sessionTitlePair(targetById.get(String(mapping.targetId))))) { dirtyRows.push(row); continue; }
      // The target mapping is enough to restore the active view. Only enter
      // the worker when it is missing, its row disappeared, or the renderer
      // explicitly marked the source session dirty.
      if (!mapping || mapping.fingerprintVersion !== 3 || !mapping.targetId ||
          !targetById || !targetById.has(String(mapping.targetId))) {
        dirtyRows.push(row);
        continue;
      }
      if (mappingSourceRevisionMatches(mapping, source, row) &&
          mappingTargetRevisionMatches(mapping, targetById.get(String(mapping.targetId)))) {
        clearStableDirtyMarker(row, mapping);
        continue;
      }
      if (mappingSourceLifecycleRevisionMatches(mapping, row) && stableTargetExists(mapping)) {
        clearStableDirtyMarker(row, mapping, true);
        continue;
      }
      if (!mappingSourceRevisionMatches(mapping, source, row) && stableTargetExists(mapping)) {
        const refreshed = await refreshStableMappedPayload(
          row, mapping, targetById.get(String(mapping.targetId)), lineageId
        );
        // 只有快照比较确认“内容仍然一致”时才跳过。dirty baseline 只能证明
        // 渲染器之后没看到变化，不能证明 daemon 离线期间没有真实编辑。
        if (refreshed) {
          clearStableDirtyMarker(row, mapping, true);
          continue;
        }
      }
      dirtyRows.push(row);
      continue;
    }
    const lineageId = rules.allLineages && rules.allLineages[String(row.id)];
    const mapping = lineageId ? mappings.get(String(lineageId)) : null;
    // 目标账号明确删除过的同源会话不再自动复制回来（含映射已随删除丢失的旧记录）。
    if (lineageId && targetExcludedLineages.has(String(lineageId))) continue;
    if (mappingSourceTitleChanged(mapping, source, row) || mappingHasUnequalTitles(mapping) ||
          (targetById && mapping && targetById.has(String(mapping.targetId)) &&
           sessionTitlePair(row) !== sessionTitlePair(targetById.get(String(mapping.targetId))))) { dirtyRows.push(row); continue; }
    if (mapping && mapping.fingerprintVersion !== 3) { dirtyRows.push(row); continue; }
    if (dirtyIndex.shouldSync(source, row.id)) {
      if (clearStableDirtyMarker(row, mapping)) continue;
      if (mappingSourceLifecycleRevisionMatches(mapping, row) && targetById && stableTargetExists(mapping)) {
        clearStableDirtyMarker(row, mapping, true);
        continue;
      }
      dirtyRows.push(row);
      continue;
    }
    if (!mapping || mapping.fingerprintVersion !== 3 || !mapping.targetId) { dirtyRows.push(row); continue; }
    // Stale mapping repair: the target row was hard-deleted after the last
    // copy. A soft-deleted target is an explicit WorkBuddy deletion and must
    // stay deleted. Revision equality alone must not suppress a real repair.
    if (rules.allSessions && targetById) {
      if (targetDeletedIds && targetDeletedIds.has(String(mapping.targetId))) continue;
      if (!targetById.has(String(mapping.targetId))) {
        dirtyRows.push(row);
        continue;
      }
    }
    if (mappingSourceRevisionMatches(mapping, source, row)) continue;
    // 仅 updated_at 漂移（last_activity/status/标题均未变）属于打开/激活会话的
    // 生命周期噪声，可以安全跳过；last_activity 或标题变化则可能是 daemon 离线
    // 期间的真实编辑，即使没有 dirty 事件也必须进入 worker，避免漏同步。
    if (!(mappingSourceLifecycleRevisionMatches(mapping, row) && stableTargetExists(mapping))) dirtyRows.push(row);
  }
  if (!dirtyRows.length) return [];

  // Only dirty/new source rows need target state to resolve an existing copy,
  // repair a missing row, or detect a divergent continuation.
  if (!targetRows) {
    await loadTargetRows();
  }
  // Full-copy and workspace matches need stable hidden lineages for idempotent
  // repeated switches. Prepare the whole batch with one metadata write.
  const lineageSessionIds = dirtyRows
    .filter((row) => rules.allSessions || workspaceSet.has(workspaceKeyOf(row.cwd)))
    .map((row) => row.id);
  // `getAutoCopyRules` already loaded the lineage index. On the hot path all
  // selected sessions are normally indexed, so avoid reparsing and rewriting
  // the large metadata file just to confirm that nothing needs to be created.
  const missingLineageIds = lineageSessionIds.filter((id) => !rules.allLineages[String(id)]);
  const ensuredLineages = missingLineageIds.length
    ? ensureAutoCopySessions(DATA_DIR, source, missingLineageIds, { enabled: !rules.allSessions })
    : {};
  const lineageRows = dirtyRows.map((row) => Object.assign({}, row, {
    lineageId: rules.allLineages[String(row.id)] || ensuredLineages[String(row.id)] || null,
  }));
  if (!lineageRows.length) return lineageRows;

  // Filter the hot path in one batch. The persisted mapping and the target
  // session row already carry the same revisions used by copySessionRecord;
  // unchanged sessions do not need to enter the worker pool at all.
  return lineageRows.filter((row) => {
    const mapping = row.lineageId ? mappings.get(String(row.lineageId)) : null;
    if (!mapping || mapping.fingerprintVersion !== 3 || !mapping.targetId) return true;
    const targetRow = targetById.get(String(mapping.targetId));
    return !targetRow || sessionTitlePair(row) !== sessionTitlePair(targetRow) || !mappingSourceRevisionMatches(mapping, source, row) ||
      (!mappingTargetRevisionMatches(mapping, targetRow) &&
       !mappingTargetLifecycleRevisionMatches(mapping, targetRow));
  });
}

let autoCopyTargetRevisionMigrationStarted = false;
async function migrateAutoCopyTargetRevisionBaselines() {
  if (autoCopyTargetRevisionMigrationStarted) return;
  autoCopyTargetRevisionMigrationStarted = true;
  try {
    const rows = await sqliteQuery(
      'SELECT id, user_id, updated_at, last_activity_at, status, title, custom_title FROM sessions WHERE deleted_at IS NULL;'
    );
    const rowsByKey = new Map(rows.map((row) => [JSON.stringify([String(row.id || ''), String(row.user_id || '')]), row]));
    const changed = migrateAutoCopyTargetRevisionsFromMeta(DATA_DIR, rowsByKey);
    if (changed) log(`[sessions-auto-copy] 已校准 ${changed} 条历史目标 revision`);
  } catch (error) {
    log(`[sessions-auto-copy] 历史目标 revision 校准失败: ${error.message}`);
  }
}

const autoCopyJobs = new Map();
const autoCopyQueue = [];
let autoCopyWorkerRunning = false;
const rendererReloadPriorityTokens = new Set();
let rendererReloadPriorityPromise = null;
let resolveRendererReloadPriority = null;

function beginRendererReloadPriority() {
  const token = {};
  if (!rendererReloadPriorityTokens.size) {
    rendererReloadPriorityPromise = new Promise((resolve) => { resolveRendererReloadPriority = resolve; });
  }
  rendererReloadPriorityTokens.add(token);
  return () => {
    if (!rendererReloadPriorityTokens.delete(token) || rendererReloadPriorityTokens.size) return;
    const resolve = resolveRendererReloadPriority;
    rendererReloadPriorityPromise = null;
    resolveRendererReloadPriority = null;
    if (resolve) resolve();
  };
}

function hasPendingAutoCopyTo(uid) {
  const target = String(uid || '').trim();
  if (!target) return false;
  for (const job of autoCopyJobs.values()) {
    if (job.targetUid === target && (job.status === 'queued' || job.status === 'running')) return true;
  }
  return false;
}

// 「还有规则要同步吗」不能用 sessionIds.length 判断：用户逐条关掉会话后
// sessionIds 仍然保留（关的是 userDisabled），长度非 0 会起一个 0 条计划的任务
// 并弹同步提示。显式关闭的会话必须先排除。
function hasRunnableAutoCopy(rules) {
  const r = rules || {};
  const disabled = new Set((Array.isArray(r.disabledSessionIds) ? r.disabledSessionIds : []).map((id) => String(id)));
  const sessionIds = (Array.isArray(r.sessionIds) ? r.sessionIds : []).map((id) => String(id));
  if (Array.isArray(r.workspaces) && r.workspaces.length) return true;
  // 全量档下未建档的新会话同样会被同步；不能只看已索引会话是否全被关闭就判定无任务。
  if (r.allSessions === true) return true;
  return sessionIds.some((id) => !disabled.has(id));
}

function shouldStartAutoCopyJob(sourceRules, pendingToSource) {
  const rules = sourceRules || {};
  return !!(hasRunnableAutoCopy(rules) || pendingToSource);
}

function pruneAutoCopyJobs() {
  const completed = Array.from(autoCopyJobs.values())
    .filter((job) => job.status === 'done' || job.status === 'partial' || job.status === 'conflict' || job.status === 'error')
    .sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
  while (completed.length > 100) {
    const oldest = completed.shift();
    autoCopyJobs.delete(oldest.id);
  }
}

// 官方置顶状态按账号隔离：会话置顶（WorkBuddy 官方置顶列表 / CodeDaddy 的
// conversations.pinned）与工作区置顶（WorkBuddy 的 spaces.pinned）都要在切号、
// 同步会话（复制）与共享会话池模式之间跟随。捕获源账号快照 → 切号/复制后按
// 对应关系（共享池：同一 ID；复制模式：lineage 副本与同目录工作区）投递到目标
// 账号，写入前重新读取目标当前状态并只改差异；写入失败保留队列重试。
let sessionPinSync = null;
function getSessionPinSync() {
  if (!sessionPinSync) sessionPinSync = createSessionPinSync({
    file: path.join(DATA_DIR, 'session-pin-sync-' + PROFILE.id + '.json'),
    read: (uid) => readPinSnapshotForAccount(uid),
    resolve: (sourceUid, targetUid, ids) => resolvePinTargets(sourceUid, targetUid, ids),
    apply: (uid, actions) => applyPinActions(uid, actions),
  });
  return sessionPinSync;
}

function sessionPinAccountReady(uid) {
  const account = currentAccount();
  return !!(account && String(account.uid || '') === String(uid || '') && !sessionAccountAmbiguous(uid));
}

// 独立应用没有调试端口：官方 5.14 起会话置顶的权威已在 sessions.pin_order
// （0=未置顶，>0=置顶且值越大越靠前），工作区置顶在 spaces.pinned；直接读写 SQLite。
async function readStandalonePinSnapshotForAccount(who) {
  try {
    if (typeof sessionHasColumn === 'function' && !(await sessionHasColumn('pin_order'))) return null;
    const sessions = await sqliteQuery(
      'SELECT id FROM sessions WHERE user_id = ? AND pin_order > 0 AND (deleted_at IS NULL OR deleted_at < 0) ORDER BY pin_order DESC, id ASC;',
      [who]
    );
    const spaces = await sqliteQuery(
      'SELECT id FROM spaces WHERE user_id = ? AND pinned <> 0 AND (deleted_at IS NULL OR deleted_at < 0);',
      [who]
    );
    return {
      sessions: sessions.map((row) => String(row.id || '')).filter(Boolean),
      spaces: spaces.map((row) => String(row.id || '')).filter(Boolean),
    };
  } catch (_) { return null; }
}

async function applyStandalonePinActions(uid, pinSessions, unpinSessions) {
  if (typeof sessionHasColumn === 'function' && !(await sessionHasColumn('pin_order'))) return false;
  try {
    for (const id of unpinSessions) {
      await sqliteRun('UPDATE sessions SET pin_order = 0 WHERE id = ? AND user_id = ?;', [id, uid]);
    }
    // 与官方一致按 MAX(pin_order)+1 递增；逆序投递以还原源列表的前后顺序。
    for (const id of pinSessions.slice().reverse()) {
      const rows = await sqliteQuery('SELECT COALESCE(MAX(pin_order), 0) AS maxPin FROM sessions WHERE user_id = ?;', [uid]);
      const nextPin = Number(rows && rows[0] && rows[0].maxPin || 0) + 1;
      await sqliteRun('UPDATE sessions SET pin_order = ? WHERE id = ? AND user_id = ? AND (deleted_at IS NULL OR deleted_at < 0);', [nextPin, id, uid]);
    }
    const check = async (ids, expected) => {
      if (!ids.length) return true;
      const rows = await sqliteQuery('SELECT id, pin_order FROM sessions WHERE id IN (' + sqlPlaceholders(ids) + ') AND user_id = ?;', [...ids, uid]);
      const actual = new Map(rows.map((row) => [String(row.id || ''), Number(row.pin_order || 0)]));
      return ids.every((id) => expected === 0 ? actual.get(id) === 0 : actual.get(id) > 0);
    };
    return (await check(pinSessions, 1)) && (await check(unpinSessions, 0));
  } catch (_) { return false; }
}

async function readPinSnapshotForAccount(uid) {
  const who = String(uid || '');
  if (!who || !sessionPinAccountReady(who)) return null;
  if (PROFILE.kind === 'workbuddy') return readStandalonePinSnapshotForAccount(who);
  if (PROFILE.kind === 'codebuddy') {
    // CodeDaddy 的置顶存在 catalog 的 conversations.pinned；没有工作区置顶字段。
    try {
      const rows = await sqliteQuery(
        'SELECT id FROM sessions WHERE user_id = ? AND pinned = 1 AND deleted_at IS NULL;',
        [who]
      );
      return { sessions: rows.map((row) => String(row.id || '')).filter(Boolean), spaces: [] };
    } catch (_) { return null; }
  }
  return null;
}

async function resolveSpacePinTargets(source, target, spaceIds, pool) {
  const pairs = [];
  if (PROFILE.kind !== 'workbuddy' || !spaceIds.length) return pairs;
  const sourceRows = await sqliteQuery(
    'SELECT id, user_id, name, primary_folder_path FROM spaces WHERE id IN (' + sqlPlaceholders(spaceIds) + ') AND (deleted_at IS NULL OR deleted_at < 0);',
    spaceIds
  ).catch(() => []);
  const byId = new Map(sourceRows.map((row) => [String(row.id || ''), row]));
  if (pool) {
    for (const id of spaceIds) {
      const row = byId.get(id);
      if (!row) continue;
      const owner = String(row.user_id || '');
      // 共享池里工作区是同一行：归属迁移可能还在队列里，源/目标任一侧拥有都算有效。
      if (owner === source || owner === target) pairs.push({ sourceId: id, targetId: id });
    }
    return pairs;
  }
  const targetRows = await sqliteQuery(
    'SELECT id, user_id, name, primary_folder_path FROM spaces WHERE user_id = ? AND (deleted_at IS NULL OR deleted_at < 0);',
    [target]
  ).catch(() => []);
  const targetByKey = new Map();
  const targetByName = new Map();
  for (const row of targetRows) {
    const key = workspaceKeyOf(row.primary_folder_path);
    if (key) { if (!targetByKey.has(key)) targetByKey.set(key, String(row.id)); continue; }
    const name = String(row.name || '').trim();
    if (!name) continue;
    const list = targetByName.get(name) || [];
    list.push(String(row.id));
    targetByName.set(name, list);
  }
  for (const id of spaceIds) {
    const row = byId.get(id);
    if (!row || String(row.user_id || '') !== source) continue;
    const key = workspaceKeyOf(row.primary_folder_path);
    if (key) {
      const targetId = targetByKey.get(key);
      if (targetId) pairs.push({ sourceId: id, targetId });
      continue;
    }
    // 没有目录路径的工作区（云端 / 旧数据）按同名唯一匹配。
    const name = String(row.name || '').trim();
    const matches = name ? (targetByName.get(name) || []) : [];
    if (matches.length === 1) pairs.push({ sourceId: id, targetId: matches[0] });
  }
  return pairs;
}

async function resolvePinTargets(sourceUid, targetUid, ids) {
  const source = String(sourceUid || '').trim();
  const target = String(targetUid || '').trim();
  const result = { sessions: [], spaces: [] };
  if (!source || !target || source === target) return result;
  if (sessionAccountAmbiguous(source) || sessionAccountAmbiguous(target)) return result;
  const sessionIds = [...new Set((ids && Array.isArray(ids.sessionIds) ? ids.sessionIds : []).map(String).filter(isValidSessionId))];
  const spaceIds = [...new Set((ids && Array.isArray(ids.spaceIds) ? ids.spaceIds : []).map(String).filter(Boolean))];
  const pool = sharedSessionPoolEnabled();
  if (sessionIds.length) {
    const targetIds = new Map();
    if (pool) {
      for (const id of sessionIds) targetIds.set(id, id);
    } else {
      for (const id of sessionIds) {
        const targetId = resolveAutoCopyTargetId(source, target, id);
        if (targetId && isValidSessionId(targetId)) targetIds.set(id, targetId);
      }
    }
    if (targetIds.size) {
      const all = [...new Set([...targetIds.keys(), ...targetIds.values()])];
      const rows = await sqliteQuery(
        'SELECT id, user_id FROM sessions WHERE id IN (' + sqlPlaceholders(all) + ") AND deleted_at IS NULL AND COALESCE(status, '') != 'archived';",
        all
      ).catch(() => []);
      const owners = new Map(rows.map((row) => [String(row.id || ''), String(row.user_id || '')]));
      for (const [sourceId, targetId] of targetIds) {
        if (pool) {
          const owner = owners.get(targetId);
          if (owner && (owner === target || owner === source)) result.sessions.push({ sourceId, targetId });
        } else if (owners.get(sourceId) === source && owners.get(targetId) === target) {
          result.sessions.push({ sourceId, targetId });
        }
      }
    }
  }
  if (spaceIds.length && PROFILE.kind === 'workbuddy') {
    result.spaces = await resolveSpacePinTargets(source, target, spaceIds, pool);
  }
  return result;
}

async function verifyPinState(sql, ids, who, value) {
  if (!ids.length) return true;
  const rows = await sqliteQuery(sql, [...ids, who]);
  const actual = new Map(rows.map((row) => [String(row.id || ''), String(row.pinned ?? '').trim()]));
  return ids.every((id) => actual.has(id) && actual.get(id) === String(value));
}

async function applyPinActions(uid, actions) {
  const who = String(uid || '');
  if (!who || !sessionPinAccountReady(who)) return false;
  const pinSessions = (actions && Array.isArray(actions.pinSessions) ? actions.pinSessions : []).filter(isValidSessionId);
  const unpinSessions = (actions && Array.isArray(actions.unpinSessions) ? actions.unpinSessions : []).filter(isValidSessionId);
  const pinSpaces = (actions && Array.isArray(actions.pinSpaces) ? actions.pinSpaces : []).map(String).filter(Boolean);
  const unpinSpaces = (actions && Array.isArray(actions.unpinSpaces) ? actions.unpinSpaces : []).map(String).filter(Boolean);
  if (PROFILE.kind === 'workbuddy') {
    if (pinSessions.length || unpinSessions.length) {
      const ok = await applyStandalonePinActions(who, pinSessions, unpinSessions);
      if (ok !== true) return false;
    }
    if (pinSpaces.length || unpinSpaces.length) {
      try {
        for (const [list, value] of [[pinSpaces, 1], [unpinSpaces, 0]]) {
          for (const id of list) {
            await sqliteRun('UPDATE spaces SET pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?;', [value, Date.now(), id, who]);
          }
          const ok = await verifyPinState(
            'SELECT id, pinned FROM spaces WHERE id IN (' + sqlPlaceholders(list) + ') AND user_id = ?;',
            list, who, value
          );
          if (!ok) return false;
        }
        invalidateSpaceIndexCache();
      } catch (_) { return false; }
    }
    return true;
  }
  if (PROFILE.kind === 'codebuddy') {
    if (pinSpaces.length || unpinSpaces.length) return false;
    if (!pinSessions.length && !unpinSessions.length) return true;
    try {
      const now = Date.now();
      for (const id of unpinSessions) {
        await sqliteRun('UPDATE sessions SET pinned = 0, pinned_at = NULL WHERE id = ? AND user_id = ?;', [id, who]);
      }
      for (const id of pinSessions) {
        await sqliteRun('UPDATE sessions SET pinned = 1, pinned_at = ? WHERE id = ? AND user_id = ?;', [now, id, who]);
      }
      if (pinSessions.length) {
        const pinnedOk = await verifyPinState(
          'SELECT id, pinned FROM sessions WHERE id IN (' + sqlPlaceholders(pinSessions) + ') AND user_id = ?;',
          pinSessions, who, 1
        );
        if (!pinnedOk) return false;
      }
      if (unpinSessions.length) {
        const unpinnedOk = await verifyPinState(
          'SELECT id, pinned FROM sessions WHERE id IN (' + sqlPlaceholders(unpinSessions) + ') AND user_id = ?;',
          unpinSessions, who, 0
        );
        if (!unpinnedOk) return false;
      }
    } catch (_) { return false; }
    return true;
  }
  return false;
}

async function captureSessionPins() {
  const uid = String((currentAccount() || {}).uid || '');
  if (!uid || sessionAccountAmbiguous(uid)) return;
  try {
    await getSessionPinSync().flush(uid);
    await getSessionPinSync().capture(uid);
  } catch (_) { log('[sessions-pins] 暂时无法读取置顶 保留原记录'); }
}
async function syncSessionPins(sourceUid, targetUid) {
  try { await getSessionPinSync().sync(sourceUid, targetUid); }
  catch (_) { log('[sessions-pins] 置顶同步未确认 保留待处理记录'); }
}
async function flushSessionPins() {
  const uid = String((currentAccount() || {}).uid || '');
  if (!uid || sessionAccountAmbiguous(uid)) return;
  try { await getSessionPinSync().flush(uid); }
  catch (_) { log('[sessions-pins] 置顶恢复未确认 稍后重试'); }
}

function resolveAutoCopyTargetId(sourceUid, targetUid, sessionId) {
  const source = String(sourceUid || '').trim();
  const target = String(targetUid || '').trim();
  const id = String(sessionId || '').trim();
  if (!source || !target || !id || typeof getAutoCopyRules !== 'function' || typeof getAutoCopyMapping !== 'function') return '';
  try {
    const rules = getAutoCopyRules(DATA_DIR, source);
    const lineageId = (rules.allLineages && rules.allLineages[id]) ||
      (typeof getAutoCopySession === 'function' && getAutoCopySession(DATA_DIR, source, id)?.lineageId);
    const mapping = lineageId ? getAutoCopyMapping(DATA_DIR, lineageId, target) : null;
    return mapping && mapping.targetId ? String(mapping.targetId) : '';
  } catch (_) {
    return '';
  }
}

// ── 官方客户端删除的会话：删除要像新增一样跨账号生效 ──────────────────────
// 用户在官方侧边栏删除会话时，WorkBuddy 只写 sessions.deleted_at，既不会经过
// WorkDaddy 的删除接口，也不会清理自动同步元数据。开着「切换账号自动同步所有
// 会话」就代表新增与删除都该同步，所以这里在生成复制计划前核对一次：
//   1) 官方已软删除且存在同源关系 → 按 lineage 把其它账号的活副本一起真实删除
//      （与面板删除同一个 deleteSessionCopies），并给 lineage 里每个账号登记
//      「已删除」排除，防止本次或下一次全量同步把它复制回来；
//   2) 某个已排除的副本重新变成未删除（官方撤销删除 / 面板恢复）→ 按 lineage
//      解除排除，让它重新参与同步。
// 只处理已有同源关系（lineage）的会话：独立会话删除后本来就不会被复制回来，
// 不存在需要级联的副本。触发删除的那一行（官方自己软删的）保留不动，官方侧的
// 回收/撤销仍然可用。
async function reconcileOfficialSessionDeletions() {
  if (sharedSessionPoolEnabled()) return { deleted: 0, cleared: 0 };
  let config;
  try { config = readAutoCopyConfig(DATA_DIR); } catch (_) { return { deleted: 0, cleared: 0 }; }
  const lineages = config.sessions || {};
  if (!Object.keys(lineages).length) return { deleted: 0, cleared: 0 };
  // 定位物理会话所属 lineage。只查 sessionIndex 会漏掉旧数据里只登记在别的账号、
  // 或者仅存在于成员表 / 旧 copies 映射的同源关系，导致官方删除无法级联。
  // 每次核对只遍历一遍同步元数据构建反向索引（物理会话 id -> lineageId 集合），
  // 避免「已删会话数 × 同步规模」的重复扫描；插入顺序保持「各账号 sessionIndex →
  // lineage 成员 → 历史 copies」，查找时仍先补直接 sessionIndex 命中，保证命中
  // 顺序与去重结果和逐条遍历一致。
  const lineageIndex = new Map();
  const indexLineageId = (sessionId, lineageId) => {
    const physical = String(sessionId || '');
    if (!physical || physical !== physical.trim()) return;
    const lineageKey = lineageId && lineages[lineageId] ? String(lineageId) : '';
    if (!lineageKey) return;
    let set = lineageIndex.get(physical);
    if (!set) { set = new Set(); lineageIndex.set(physical, set); }
    set.add(lineageKey);
  };
  for (const index of Object.values(config.sessionIndex || {})) {
    if (!index || typeof index !== 'object') continue;
    for (const [sessionId, lineageId] of Object.entries(index)) indexLineageId(sessionId, lineageId);
  }
  for (const [lineageId, lineage] of Object.entries(lineages)) {
    if (!lineage || !Array.isArray(lineage.members)) continue;
    for (const member of lineage.members) indexLineageId(String(member && member.id || '').trim(), lineageId);
  }
  // 历史复制映射：key 是 [lineageId, targetUid]，value.targetId 是物理副本。
  for (const [mapKey, mapping] of Object.entries(config.copies || {})) {
    if (!mapping) continue;
    const targetId = String(mapping.targetId || '').trim();
    if (!targetId) continue;
    try {
      const parts = JSON.parse(mapKey);
      const lineageId = Array.isArray(parts) ? String(parts[0] || '') : '';
      if (lineages[lineageId]) indexLineageId(targetId, lineageId);
    } catch (_) { /* 损坏的旧映射无法证明同源关系。 */ }
  }
  const lineageIdsForSession = (uid, id) => {
    const key = String(uid || '').trim();
    const physical = String(id || '').trim();
    if (!physical) return [];
    const found = new Set();
    const direct = key && config.sessionIndex && config.sessionIndex[key] && config.sessionIndex[key][physical];
    if (direct && lineages[direct]) found.add(String(direct));
    const indexed = lineageIndex.get(physical);
    if (indexed) for (const lineageId of indexed) found.add(lineageId);
    return Array.from(found);
  };
  const lineagesOf = (uid, id) => lineageIdsForSession(uid, id)
    .map((lineageId) => ({ lineageId, lineage: lineages[lineageId] }));
  const lineageMembers = (lineage) => (Array.isArray(lineage && lineage.members) ? lineage.members : [])
    .map((member) => ({ id: String(member && member.id || '').trim(), user_id: String(member && member.uid || '').trim() }))
    .filter((member) => member.id && member.user_id);
  // 已登记排除的成员：用于判断「是不是又被恢复了」。
  const excludedMembers = new Map(); // 物理会话 id -> Set(uid)
  for (const lineage of Object.values(lineages)) {
    if (!lineage || !Array.isArray(lineage.excludedUids) || !lineage.excludedUids.length) continue;
    const uids = new Set(lineage.excludedUids.map((uid) => String(uid || '').trim()).filter(Boolean));
    for (const member of lineageMembers(lineage)) {
      if (!uids.has(member.user_id)) continue;
      if (!excludedMembers.has(member.id)) excludedMembers.set(member.id, new Set());
      excludedMembers.get(member.id).add(member.user_id);
    }
  }
  let deleted = 0;
  let cleared = 0;
  try {
    // 按 (deleted_at, id) 游标分页取空，而不是固定 LIMIT 5000：老库超过 5000 条
    // 软删记录后，排在前面的批次会永远是同一批，后面的官方删除永远不被级联。
    const deletedRows = [];
    const DELETION_PAGE_SIZE = 2000;
    let deletionCursor = null;
    for (;;) {
      const pageRows = deletionCursor
        ? await sqliteQuery(
          'SELECT id, user_id, deleted_at FROM sessions WHERE deleted_at IS NOT NULL AND COALESCE(is_background_automation, 0) = 0'
            + ' AND (deleted_at < ? OR (deleted_at = ? AND id < ?)) ORDER BY deleted_at DESC, id DESC LIMIT ' + DELETION_PAGE_SIZE + ';',
          [deletionCursor.deletedAt, deletionCursor.deletedAt, deletionCursor.id]
        )
        : await sqliteQuery(
          'SELECT id, user_id, deleted_at FROM sessions WHERE deleted_at IS NOT NULL AND COALESCE(is_background_automation, 0) = 0'
            + ' ORDER BY deleted_at DESC, id DESC LIMIT ' + DELETION_PAGE_SIZE + ';',
          []
        );
      if (!pageRows.length) break;
      deletedRows.push(...pageRows);
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor = { deletedAt: lastRow.deleted_at, id: String(lastRow.id || '') };
      // 游标推进不了（缺字段 / 同一行重复返回）就停：宁可少核对一轮也不能死循环。
      if (!nextCursor.deletedAt || !nextCursor.id) break;
      if (deletionCursor && nextCursor.deletedAt === deletionCursor.deletedAt && nextCursor.id === deletionCursor.id) break;
      deletionCursor = nextCursor;
      if (pageRows.length < DELETION_PAGE_SIZE) break;
    }
    if (deletedRows.length) {
      // 官方侧只写 deleted_at 的会话同样视为已删除：按会话 id 全局清掉对应灵感。
    }
    const cascadeIds = new Set();
    const cascadeLineages = new Set();   // 仍需写「已删除」排除的 lineage
    const cleanupIds = new Set();        // 需要清掉残留活副本的全部成员（含已登记的）
    for (const row of deletedRows) {
      const hits = lineagesOf(row.user_id, row.id);
      if (!hits.length) continue;
      for (const hit of hits) {
        for (const member of lineageMembers(hit.lineage)) cleanupIds.add(member.id);
      }
      const uid = String(row.user_id || '').trim();
      const alreadyExcluded = hits.some((hit) => Array.isArray(hit.lineage.excludedUids)
        && hit.lineage.excludedUids.includes(uid));
      if (alreadyExcluded) continue;
      for (const hit of hits) {
        cascadeLineages.add(hit.lineageId);
        for (const member of lineageMembers(hit.lineage)) cascadeIds.add(member.id);
      }
    }
    if (cleanupIds.size) {
      const ids = Array.from(cleanupIds);
      // 只删「仍然活着」的副本：已经软删的行留给官方客户端自己回收。
      const live = await sqliteQuery(
        'SELECT id, user_id FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 AND id IN (' + sqlPlaceholders(ids) + ');',
        ids
      );
      // 已登记排除的账号重新出现「活副本」= 用户手动恢复了会话：不得再次级联删除，
      // 否则恢复动作会被下一次核对抹掉；交给下面的恢复分支解除排除。
      // 判定必须用 uid + '\0' + id 复合键：同一个物理 id 在 A 账号已恢复、B 账号
      // 仍被跳过时，只用 id 做键会把 B 的活副本一起算成已恢复而漏删。
      const copyKey = (uid, id) => String(uid || '').trim() + '\0' + String(id || '').trim();
      const restoredIds = new Set(live
        .filter((row) => {
          const id = String(row.id || '').trim();
          const uid = String(row.user_id || '').trim();
          return excludedMembers.get(id) && excludedMembers.get(id).has(uid);
        })
        .map((row) => copyKey(row.user_id, row.id)));
      const deletable = live.filter((row) => !restoredIds.has(copyKey(row.user_id, row.id)));
      if (deletable.length) {
        // 与面板删除共用同一事务路径（预检 + 隔离区 + 失败补偿），先别直接删文件再删行。
        const removed = await deleteSessionCopiesTransactional(
          deletable.map((row) => ({ id: String(row.id || ''), user_id: String(row.user_id || '') }))
        );
        deleted = removed.deleted;
        // 搜索索引与体积缓存不经过复制流程，这里补一次，避免已删会话还能被搜到。
        deletable.forEach((row) => {
          const id = String(row.id || '');
          try { if (typeof invalidateSessionSize === 'function') invalidateSessionSize(id); } catch (_) {}
          try { SESSION_SEARCH.removeSession(id); } catch (_) {}
        });
      }
      // 触发删除的账号自己不删（保留官方软删行），但同样要登记排除，否则会被
      // 别的账号当作「目标缺失」再复制回来。已登记过的 lineage 不重复写盘，
      // 但仍参与上面的残留副本清理：文件删除失败留下的活副本下次会被收掉。
      const exclusions = [];
      for (const lineageId of cascadeLineages) {
        for (const member of lineageMembers(lineages[lineageId])) exclusions.push(member);
      }
      if (exclusions.length) recordSessionDeletion(DATA_DIR, exclusions, { preserveMembers: true, excludeLineageMembers: true });
    }
    if (excludedMembers.size) {
      const restoreRows = [];
      const ids = Array.from(excludedMembers.keys());
      for (let offset = 0; offset < ids.length; offset += 400) {
        const batch = ids.slice(offset, offset + 400);
        const live = await sqliteQuery(
          'SELECT id, user_id FROM sessions WHERE deleted_at IS NULL AND id IN (' + sqlPlaceholders(batch) + ');',
          batch
        );
        for (const row of live) {
          const id = String(row.id || '').trim();
          const uid = String(row.user_id || '').trim();
          if (!excludedMembers.get(id) || !excludedMembers.get(id).has(uid)) continue;
          restoreRows.push({ id, user_id: uid });
        }
      }
      // 恢复按 lineage 生效：会话重新出现就该在所有账号重新同步。
      if (restoreRows.length) {
        // 手动恢复的副本不能再被下一次核对硬删：同步解除官方侧的软删除标记
        // （与恢复接口语义一致），否则触发账号的软删行仍会让 lineage 再次级联。
        const restoreMemberIds = new Set();
        for (const row of restoreRows) {
          for (const lineageId of lineageIdsForSession(row.user_id, row.id)) {
            for (const member of lineageMembers(lineages[lineageId])) restoreMemberIds.add(member.id);
          }
        }
        const restoreIds = Array.from(restoreMemberIds).filter(Boolean);
        let restoreFailed = false;
        if (restoreIds.length && typeof sqliteRun === 'function') {
          try {
            await sqliteRun(
              'UPDATE sessions SET deleted_at = NULL, updated_at = ? WHERE id IN ('
                + sqlPlaceholders(restoreIds) + ') AND deleted_at IS NOT NULL;',
              [Date.now(), ...restoreIds]
            );
          } catch (error) {
            restoreFailed = true;
            log('[sessions-auto-copy] 恢复同步清除删除标记失败 已中止解除排除: ' + error.message);
          }
        }
        // 只有全部软删标记都清掉成功后才解除排除；否则下一次核对仍会按官方删除
        // 把刚恢复的活副本再次级联删除。
        if (!restoreFailed) {
          cleared = clearAutoCopyDeletionExclusions(DATA_DIR, restoreRows, { lineageWide: true });
        }
      }
    }
  } catch (error) {
    // 会话库被占用或结构不一致时不能影响计划本身：跳过本次核对，下次切换再试。
    log('[sessions-auto-copy] 官方删除核对跳过: ' + error.message);
    return { deleted: 0, cleared: 0 };
  }
  if (deleted || cleared) {
    log(`[sessions-auto-copy] 官方删除核对 deleted=${deleted} cleared=${cleared}`);
  }
  return { deleted, cleared };
}

// Thin wrapper so every plan can report how much meta.json parsing it caused.
// Only counters are logged; conversation titles and account names never appear.
async function buildAutoCopyPlan(sourceUid, targetUid, requestedSessionIds = []) {
  // 官方删除必须先级联，否则这一次计划就会把已删除的会话复制回来。
  const deletionSync = await reconcileOfficialSessionDeletions();
  const before = getAutoCopyConfigStats();
  const plan = await buildAutoCopyPlanInner(sourceUid, targetUid, requestedSessionIds);
  const after = getAutoCopyConfigStats();
  log('[sessions-auto-copy] plan source=' + String(sourceUid || '').trim() +
    ' target=' + String(targetUid || '').trim() +
    ' metaReads=' + (after.calls - before.calls) +
    ' misses=' + (after.misses - before.misses) +
    (deletionSync && (deletionSync.deleted || deletionSync.cleared)
      ? ' deletionSync=' + deletionSync.deleted + '/' + deletionSync.cleared
      : ''));
  // 级联删除没有走过复制流程，官方列表不会自己感知：等任务结束后补一次刷新。
  if (deletionSync && deletionSync.deleted > 0) {
    const uid = String((currentAccount() || {}).uid || '').trim();
    const refresh = setTimeout(() => {
      refreshWorkBuddySessionList(uid, 'sessions-delete-sync').catch(() => {});
    }, 3000);
    if (refresh.unref) refresh.unref();
  }
  return plan;
}

function runAutoCopyQueue() {
  if (autoCopyWorkerRunning || !autoCopyQueue.length) return;
  autoCopyWorkerRunning = true;
  const item = autoCopyQueue.shift();
  item.run()
    .catch((e) => {
      const job = item.job;
      job.status = 'error';
      job.error = sanitizeSessionCopyError(e, PROFILE.id);
      job.taskFailed = true;
      job.finishedAt = Date.now();
      log(`[sessions-auto-copy] 任务失败: ${job.error}`);
      const cleanup = setTimeout(() => autoCopyJobs.delete(job.id), 30 * 60 * 1000);
      if (cleanup.unref) cleanup.unref();
      pruneAutoCopyJobs();
    })
    .finally(() => {
      recordAccountSyncResult(item.job);
      autoCopyWorkerRunning = false;
      if (item.complete) item.complete(item.job);
      runAutoCopyQueue();
      // Queue drained (or stays busy with the next item): once idle, persist
      // fingerprints right away instead of waiting for the background throttle.
      if (!autoCopyWorkerRunning) flushSessionSyncCacheSave().catch(() => {});
    });
}

function startAutoCopyJob(sourceUid, targetUid, plan, labels) {
  // 共享池只转移归属，不复制任何会话文件；旧面板或定时任务触发的复制
  // 也必须在这里被拦住，避免重新制造物理副本。
  if (sharedSessionPoolEnabled()) {
    log('[sessions-auto-copy] 共享会话池已开启 跳过复制任务');
    return null;
  }
  const id = crypto.randomUUID();
  const accountLabels = labels && typeof labels === 'object' ? labels : {};
  const job = {
    id,
    status: 'queued',
    sourceUid,
    targetUid,
    sourceName: String(accountLabels.sourceName || ''),
    targetName: String(accountLabels.targetName || ''),
    openSessionId: String(accountLabels.openSessionId || '').trim(),
    openSessionTargetId: '',
    plan: Array.isArray(plan) ? plan : [],
    total: Array.isArray(plan) ? plan.length : 0,
    processed: 0,
    copied: 0,
    skipped: 0,
    failed: 0,
    partial: 0,
    conflicts: 0,
    failedItems: 0,
    details: [],
    error: null,
    currentLabel: '',
    copiedBytes: 0,
    processedBytes: 0,
    totalBytes: null,
    copyStartedAt: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  autoCopyJobs.set(id, job);
  const run = async () => {
    job.status = 'running';
    // 账号切换响应、CDP 导航和注入事件必须先有机会完成；Node SQLite 与文件复制
    // 的 Promise 可能同步结算，连续微任务会在 macOS 上长期饿死 I/O 事件。
    // Planning only reads SQLite and auto-copy metadata. Do not make a
    // no-op synchronization wait for the renderer's post-reload injection.
    await yieldAutoCopyToRenderer({ waitForInjection: false });
    // A rapid switch chain may enqueue this job before the previous copy has
    // created the target rows. Re-plan after the queue reaches this job.
    job.copyStartedAt = Date.now();
    job.plan = await buildAutoCopyPlan(sourceUid, targetUid, job.openSessionId ? [job.openSessionId] : []);
    job.total = job.plan.length;
    if (job.openSessionId && !job.plan.some((row) => String(row && row.id || '') === job.openSessionId)) {
      job.openSessionTargetId = resolveAutoCopyTargetId(sourceUid, targetUid, job.openSessionId);
    }
    // Each source snapshot already computes its byte total. Avoid a separate
    // full directory walk here: the old pre-scan doubled metadata I/O before
    // the per-session snapshot pass, especially on Windows with many files.
    job.totalBytes = null;
    // Session snapshots are independent across lineages. A small worker pool
    // prevents hundreds of "already equal" sessions from serialising all
    // directory metadata I/O, while keeping the disk pressure bounded on
    // lower-end Windows machines.
    const concurrency = Math.min(4, Math.max(1, job.plan.length));
    // The active conversation is still flushed by WorkBuddy for a short
    // period after account navigation. Give that one requested session a
    // bounded backoff retry window; ordinary sessions remain fail-fast.
    const activeSessionRetryDelays = [350, 700, 1200];
    const isRetryableCopyError = (error) => /正在变化|稍后重试|忙|busy|EBUSY|EPERM|EACCES|ENOENT/i.test(String(error && error.message || ''));
    let nextIndex = 0;
    const recoverOpenSessionTarget = (src) => {
      if (!job.openSessionId || String(src && src.id || '') !== job.openSessionId || job.openSessionTargetId) return;
      if (typeof DATA_DIR === 'undefined' || typeof getAutoCopyMapping !== 'function') return;
      try {
        let lineageId = src && src.lineageId;
        if (!lineageId && typeof getAutoCopySession === 'function') {
          const record = getAutoCopySession(DATA_DIR, sourceUid, src.id);
          lineageId = record && record.lineageId;
        }
        const mapping = lineageId ? getAutoCopyMapping(DATA_DIR, lineageId, targetUid) : null;
        if (mapping && mapping.targetId) {
          job.openSessionTargetId = String(mapping.targetId);
          log(`[sessions-auto-copy] 已恢复当前会话目标映射 source=${src.id} target=${job.openSessionTargetId}`);
        }
      } catch (error) {
        log(`[sessions-auto-copy] 恢复当前会话目标映射失败: ${error.message}`);
      }
    };
    const processNext = async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= job.plan.length) return;
        const src = job.plan[index];
        job.currentLabel = String(src.custom_title || src.title || src.cwd || '未命名会话');
        const detail = {
          id: String(src.id || ''),
          label: job.currentLabel,
          status: 'running',
          failedFiles: 0,
          conflicts: 0,
        };
        await yieldAutoCopyToRenderer();
        try {
          // Keep this counter local to the session. Other workers may publish
          // bytes while this one is awaiting the copy, so a shared before/after
          // comparison can mistake another worker's progress for this one's.
          let reportedBytes = 0;
          const activeSession = job.openSessionId && String(src.id || '') === job.openSessionId;
          let result;
          let copyAttempt = 0;
          for (;;) {
            try {
              result = await copySessionRecord(src, targetUid, {
                sourceUid, lineageId: src.lineageId, auto: true,
                allowLarge: activeSession,
                onProgress: (progress) => {
                  const bytes = Math.max(0, Number(progress && progress.bytes) || 0);
                  reportedBytes += bytes;
                  job.copiedBytes += bytes;
                },
              });
              break;
            } catch (error) {
              // 当前会话失败会阻塞切换后的视图，多试几次；其他会话只对
              // 明确属于“文件/记录正在变化”的瞬态错误重试一次，避免把
              // 真正的格式/权限错误拖成长时间重试。
              const retryLimit = activeSession ? activeSessionRetryDelays.length : 1;
              if (copyAttempt >= retryLimit || (!activeSession && !isRetryableCopyError(error))) throw error;
              const retryDelay = activeSession ? activeSessionRetryDelays[copyAttempt] : 500;
              copyAttempt++;
              log(`[sessions-auto-copy] 会话复制失败 ${retryDelay}ms 后重试 attempt=${copyAttempt}: ${error.message}`);
              await new Promise((resolve) => setTimeout(resolve, retryDelay));
              await yieldAutoCopyToRenderer();
            }
          }
          SESSION_SEARCH.scheduleSession(result.sourceId);
          SESSION_SEARCH.scheduleSession(result.targetId);
          detail.status = result.status === 'partial' ? 'partial'
            : result.status === 'conflict' ? 'conflict'
            : result.status === 'skipped' ? 'skipped' : 'copied';
          detail.branched = result.branched === true;
          if (result.reason) detail.skipReason = result.reason;
          if (job.openSessionId && String(result.sourceId || '') === job.openSessionId) {
            job.openSessionTargetId = String(result.targetId || '');
          }
          detail.totalBytes = result.totalBytes;
          // Test doubles and older adapters may not call onProgress. Add only
          // the unreported remainder so a real callback is never double-counted.
          const resultBytes = Math.max(0, Number(result.copiedBytes) || 0);
          if (resultBytes > reportedBytes) job.copiedBytes += resultBytes - reportedBytes;
          job.processedBytes += Math.max(0, Number(result.sourceBytes) || 0);
          detail.warning = result.warning || '';
          if (detail.warning) job.warning = detail.warning;
          detail.failedFiles = Number(result.failedFiles) || 0;
          detail.conflicts = Number(result.conflicts) || 0;
          if (result.status === 'skipped') job.skipped++;
          else if (result.status === 'partial') { job.partial++; job.failedItems++; }
          else if (result.status === 'conflict') job.conflicts += Number(result.conflicts) || 1;
          else job.copied++;
          if (result.failedFiles) job.failed += result.failedFiles;
        } catch (e) {
          recoverOpenSessionTarget(src);
          const errorText = String(e.message || e).slice(0, 240);
          if (['会话消息文件没有消息 未同步', '会话消息文件为空 未同步', '双方会话消息文件均缺失 未同步'].includes(errorText)) {
            // Empty metadata-only sessions are normal transient WorkBuddy
            // rows (for example a newly opened draft). Both sides can also be
            // missing the transcript; that is still an empty draft, not a
            // failed real conversation.
            if (typeof getSessionDirtyIndex === 'function' && typeof clearSessionDirty === 'function') {
              const dirty = getSessionDirtyIndex().get(sourceUid, src.id);
              if (dirty) clearSessionDirty(sourceUid, src.id, dirty.at);
            }
            detail.status = 'skipped';
            detail.skipReason = 'empty-message-file';
            job.skipped++;
            log(`[sessions-auto-copy] ${sourceUid} -> ${targetUid} 会话 ${src.id} 跳过: ${errorText}`);
          } else {
            job.failed++;
            job.failedItems++;
            detail.status = 'failed';
            detail.error = errorText;
            log(`[sessions-auto-copy] ${sourceUid} -> ${targetUid} 会话 ${src.id} 失败: ${e.message}`);
          }
        }
        if (index < 500) job.details[index] = detail;
        job.processed++;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => processNext()));
    await refreshCopiedSessionList(job);
    job.details = job.details.filter(Boolean);
    job.status = job.conflicts ? 'conflict' : (job.failed || job.partial ? 'partial' : 'done');
    job.finishedAt = Date.now();
    log(`[sessions-auto-copy] ${sourceUid} -> ${targetUid} 完成 total=${job.total} copied=${job.copied} skipped=${job.skipped} partial=${job.partial} conflicts=${job.conflicts} failed=${job.failed}`);
    const cleanup = setTimeout(() => autoCopyJobs.delete(id), 30 * 60 * 1000);
    if (cleanup.unref) cleanup.unref();
    pruneAutoCopyJobs();
  };
  // Serialising jobs makes a chain such as h -> s -> x observe the sessions
  // created by the preceding job, even when the user switches rapidly.
  let complete;
  Object.defineProperty(job, 'completion', { value: new Promise(resolve => { complete = resolve; }) });
  autoCopyQueue.push({ job, run, complete });
  runAutoCopyQueue();
  return job;
}

async function refreshWorkBuddySessionList(targetUid, reason = 'sessions') {
  // 独立应用直接读写 SQLite，面板按页面轮询刷新，不需要通知宿主渲染进程重取列表。
  if (PROFILE.kind !== 'workbuddy') return false;
  log('[' + reason + '] 独立应用直接读写 SQLite 无需宿主刷新列表');
  return false;
}

