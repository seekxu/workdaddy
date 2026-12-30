// ===== 共享会话池：单份会话 + 切换账号时转移所有权 =====
// 会话物理 id 全局唯一，sessions.user_id 决定归属。池模式开启后，任何账号
// 登录时都把全部会话/空间/模型切换事件归到当前账号，因此切换账号后仍看到
// 同一批会话与工作区，且磁盘上只有一份消息文件。

function sharedSessionPoolEnabled() {
  if (!PROFILE.capabilities || !PROFILE.capabilities.sharedPool) return false;
  try { return readSharedSessionPool(DATA_DIR).enabled === true; } catch (_) { return false; }
}

// 备份里的主库名：唯一来源是 capabilities.poolDbName（profiles.js 的 differences）。
// WorkDaddy 的会话在 workbuddy.db，CodeDaddy 的在 ~/.codebuddy/codebuddy.db（catalog）；
// 其余备份/恢复逻辑完全共用。
function sharedPoolDbFileName() {
  return PROFILE.capabilities.poolDbName;
}

// 会话表名：备份库、当前库、CodeDaddy 的 catalog 各写一遍必然漂移，收敛到这一处。
// WorkBuddy 的 workbuddy.db 是 sessions；CodeBuddy 的 codebuddy.db 是 conversations，
// 两表同形（都有 id 与 user_id），归属相关的只读查询可以直接互换。
function pickSessionTable(db) {
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => String(row && row.name || ''));
    for (const name of ['sessions', 'conversations']) {
      if (names.includes(name)) return name;
    }
  } catch (_) { /* 打不开时交给调用方按失败处理 */ }
  return '';
}

// 备份/恢复读写的主库路径：必须与 sharedPoolDbFileName() 同名同源。
// CodeDaddy 的会话库是 <dataRoot>/<poolDbName>（~/.codebuddy/codebuddy.db），
// profiles.js 的 sessionDb 指向 IDE 的会话索引库，不能拿来备份/恢复。
function sharedPoolSessionDbPath() {
  if (PROFILE.capabilities.poolDbName === 'codebuddy.db') return path.join(PROFILE.dataRoot, sharedPoolDbFileName());
  return resolveSessionDbPath();
}

// journal 只暴露摘要：阶段、操作、时间与失败原因，避免面板拿到完整删除清单。
function sharedPoolJournalSummary(journal) {
  if (!journal || typeof journal !== 'object') return null;
  return {
    stage: journal.stage || '',
    operationId: journal.operationId || '',
    startedAt: journal.startedAt || '',
    updatedAt: journal.updatedAt || '',
    error: journal.error || null,
    keepCount: Array.isArray(journal.keep) ? journal.keep.length : 0,
    removeCount: Array.isArray(journal.remove) ? journal.remove.length : 0,
    branchCount: Array.isArray(journal.branches) ? journal.branches.length : 0,
    backupDir: journal.backupDir || '',
  };
}

async function sharedPoolOwnershipSummary() {
  const account = currentAccount() || {};
  const currentUid = String(account.uid || '').trim();
  try {
    const rows = await sqliteQuery(
      "SELECT user_id, COUNT(*) AS count FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 GROUP BY user_id;",
      []
    );
    const owners = (rows || []).map((row) => ({
      uid: String(row.user_id || '').trim(),
      count: Number(row.count) || 0,
    })).filter((owner) => owner.uid).sort((a, b) => b.count - a.count);
    const total = owners.reduce((sum, owner) => sum + owner.count, 0);
    const currentCount = owners
      .filter((owner) => owner.uid === currentUid)
      .reduce((sum, owner) => sum + owner.count, 0);
    const otherOwners = owners.filter((owner) => owner.uid !== currentUid);
    const otherTotal = otherOwners.reduce((sum, owner) => sum + owner.count, 0);
    return {
      available: true,
      currentUid,
      total,
      currentCount,
      otherTotal,
      otherOwners,
      // 只在「当前账号完全看不到会话、但其他账号有会话」时提示修复，
      // 避免把共享池正常的多账号历史数据误判为异常。
      mismatch: total > 0 && currentCount === 0,
    };
  } catch (error) {
    return {
      available: false,
      currentUid,
      total: 0,
      currentCount: 0,
      otherTotal: 0,
      otherOwners: [],
      mismatch: false,
      reason: error.message,
    };
  }
}

function sharedPoolPublicStatus() {
  const settings = readSharedSessionPool(DATA_DIR);
  // 能力开关而不是客户端类型：CodeDaddy 与 WorkDaddy 共用同一套会话池语义，
  // 只是底层存储不同（catalog 的 conversations 表 vs workbuddy.db 的 sessions 表）。
  const supported = !!(PROFILE.capabilities && PROFILE.capabilities.sharedPool);
  let inspection = { recoveryRequired: false, journal: null, reason: '' };
  // journal 损坏时 inspectJournal 不抛错；这里再兜一层，状态接口不能因此失败。
  try { inspection = inspectJournal(DATA_DIR); } catch (_) {}
  // CodeDaddy 的迁移 journal 与去重 journal 是两套状态：前者记录文件搬移与
  // catalog 提交结果是否确认，必须同样暴露给面板，否则用户只会看到一条泛化告警。
  let codeBuddyMigration = { recoveryRequired: false, outcomes: [], reason: '' };
  try {
    if (codeBuddyFiles) codeBuddyMigration = codeBuddyFiles.inspectMigration();
  } catch (_) {}
  const codeBuddyRecoveryRequired = supported && PROFILE.kind === 'codebuddy'
    && codeBuddyMigration.recoveryRequired === true;
  return Object.assign({}, settings, {
    supported,
    recoveryRequired: supported && (inspection.recoveryRequired === true || codeBuddyRecoveryRequired),
    recoveryReason: inspection.reason
      || (codeBuddyRecoveryRequired ? (codeBuddyMigration.reason || '会话迁移结果未确认 等待恢复') : ''),
    journal: supported ? sharedPoolJournalSummary(inspection.journal) : null,
    migration: supported && PROFILE.kind === 'codebuddy'
      ? { recoveryRequired: codeBuddyRecoveryRequired, outcomes: codeBuddyMigration.outcomes || [] }
      : null,
    // 面板据此显示「恢复备份」入口；没有备份时按钮隐藏。
    backup: supported
      ? readSharedPoolBackupInfo(DATA_DIR, settings.backupDir, sharedPoolDbFileName())
      : { exists: false, dir: '', createdAt: null, files: [], bytes: 0 },
    // 上次恢复中断且无法回滚的原因（进程内状态）：面板据此提示需要用户手动处理。
    restoreInterrupted: sharedPoolRestoreBlocked || readSharedPoolRestoreError(),
  });
}

// ===== 共享池工作区去重 =====
// 多个账号各自会为同一个项目建一条 spaces 记录；会话归属合并后这些记录会
// 同时出现在侧边栏。这里按项目路径合并，保留一条并把会话、定时任务、
// 空间目录引用重新指向它。
function isGeneratedSpacePath(value) {
  const text = String(value || '').replace(/\\/g, '/').toLowerCase();
  return /(^|\/)\.workbuddy\/spaces\//.test(text);
}

function spaceProjectPath(space) {
  const primary = canonicalWorkspace(space && space.primary_folder_path);
  const create = canonicalWorkspace(space && space.create_folder_path);
  if (primary && !isGeneratedSpacePath(primary)) return primary;
  if (create && !isGeneratedSpacePath(create)) return create;
  // 只剩 .workbuddy/spaces/... 这类生成路径时不算「项目路径」：多个不同项目
  // 都可能落在同一生成目录，按它分组会把无关工作区并到一起。
  return '';
}

// 只按「项目路径 + 账号」分组。工作区没有路径时不能退化成按名称分组：两个不同
// 项目恰好同名（例如都叫「文档整理」）会被合并，用户会看到其中一个工作区「消失」。
// 同一路径但属于不同账号时也不能合并：共享池关闭的情况下那会删掉别人的工作区。
// 纯函数在 shared-session-pool.js 里，便于直接单元测试。
function spaceGroupKey(space) {
  return buildSpaceGroupKey(spaceProjectPath(space), space && space.user_id, IS_WIN);
}

async function dedupeSharedPoolSpaces(reason = 'shared-pool-spaces') {
  if (!PROFILE.capabilities.poolDedupe) return { groups: 0, removed: 0, sessions: 0, automations: 0, folders: 0 };
  const tables = await sqliteQuery("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('spaces', 'automations', 'space_folders');");
  const tableNames = new Set(tables.map((row) => String(row.name || '')));
  if (!tableNames.has('spaces')) return { groups: 0, removed: 0, sessions: 0, automations: 0, folders: 0 };
  const spaces = await sqliteQuery(
    'SELECT id, user_id, name, primary_folder_path, create_folder_path, pinned, sort_order, status, deleted_at, created_at, updated_at, last_activity_at FROM spaces;'
  );
  if (spaces.length < 2) return { groups: 0, removed: 0, sessions: 0, automations: 0, folders: 0 };
  const counts = new Map();
  const sessionCountRows = await sqliteQuery(
    "SELECT space_id, COUNT(*) AS n FROM sessions WHERE space_id IS NOT NULL AND space_id <> '' GROUP BY space_id;"
  );
  for (const row of sessionCountRows) counts.set(String(row.space_id || ''), Number(row.n) || 0);
  // transaction() 在 sqlite3 CLI 后端返回的 changes 恒为 null，所以移动了多少
  // 行只能靠事务前的 GROUP BY 预取；node:sqlite 后端也会用同一份数字，保持稳定。
  const automationCounts = new Map();
  if (tableNames.has('automations')) {
    const automationCountRows = await sqliteQuery(
      "SELECT space_id, COUNT(*) AS n FROM automations WHERE space_id IS NOT NULL AND space_id <> '' GROUP BY space_id;"
    );
    for (const row of automationCountRows) automationCounts.set(String(row.space_id || ''), Number(row.n) || 0);
  }
  const groups = new Map();
  for (const space of spaces) {
    const key = spaceGroupKey(space);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(space);
  }
  let mergedGroups = 0;
  let removed = 0;
  let sessionsMoved = 0;
  let automationsMoved = 0;
  let foldersMoved = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const sorted = list.slice().sort((left, right) => {
      const leftSessions = counts.get(String(left.id)) || 0;
      const rightSessions = counts.get(String(right.id)) || 0;
      if (leftSessions !== rightSessions) return rightSessions - leftSessions;
      const leftActive = String(left.status || '') === 'active' && Number(left.deleted_at) < 0 ? 1 : 0;
      const rightActive = String(right.status || '') === 'active' && Number(right.deleted_at) < 0 ? 1 : 0;
      if (leftActive !== rightActive) return rightActive - leftActive;
      const leftPinned = Number(left.pinned) || 0;
      const rightPinned = Number(right.pinned) || 0;
      if (leftPinned !== rightPinned) return rightPinned - leftPinned;
      return (Number(left.created_at) || 0) - (Number(right.created_at) || 0);
    });
    const keep = sorted[0];
    const keepId = String(keep.id || '');
    const removeIds = sorted.slice(1).map((item) => String(item.id || '')).filter((id) => id && id !== keepId);
    if (!keepId || !removeIds.length) continue;
    const placeholders = sqlPlaceholders(removeIds);
    const pinned = Math.max(...list.map((item) => Number(item.pinned) || 0));
    const sortValues = list
      .map((item) => item.sort_order)
      .filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))
      .map(Number);
    const sortOrder = sortValues.length ? Math.min(...sortValues) : null;
    const lastActivity = Math.max(...list.map((item) => Number(item.last_activity_at) || 0));
    const updatedAt = Math.max(...list.map((item) => Number(item.updated_at) || 0));
    // 同一合并组的所有写操作必须在一个 BEGIN IMMEDIATE 事务里：逐条提交时任何
    // 一步失败都会留下「spaces 已删但 sessions 仍指向它」这类孤儿引用。
    const statements = [
      {
        sql: 'UPDATE spaces SET pinned = ?, sort_order = ?, last_activity_at = ?, updated_at = ? WHERE id = ?;',
        params: [pinned, sortOrder, lastActivity || null, updatedAt || null, keepId],
      },
      {
        sql: 'UPDATE sessions SET space_id = ? WHERE space_id IN (' + placeholders + ');',
        params: [keepId, ...removeIds],
      },
    ];
    if (tableNames.has('automations')) {
      statements.push({
        sql: 'UPDATE automations SET space_id = ? WHERE space_id IN (' + placeholders + ');',
        params: [keepId, ...removeIds],
      });
    }
    if (tableNames.has('space_folders')) {
      // 不能「先 SELECT 再 INSERT」：transaction() 只回传 changes、不返回结果集，
      // 所以压成一条 INSERT ... SELECT，读写发生在同一事务内，没有中间窗口。
      const folderRows = await sqliteQuery(
        'SELECT space_id FROM space_folders WHERE space_id IN (' + placeholders + ');',
        removeIds
      );
      foldersMoved += folderRows.length;
      statements.push({
        sql: 'INSERT OR IGNORE INTO space_folders(space_id, path, sort_order) ' +
          'SELECT ?, path, sort_order FROM space_folders WHERE space_id IN (' + placeholders + ');',
        params: [keepId, ...removeIds],
      });
      statements.push({
        sql: 'DELETE FROM space_folders WHERE space_id IN (' + placeholders + ');',
        params: removeIds,
      });
    }
    statements.push({
      sql: 'DELETE FROM spaces WHERE id IN (' + placeholders + ');',
      params: removeIds,
    });
    try {
      await sqliteTransaction(statements);
      invalidateSpaceIndexCache();
    } catch (error) {
      throw new Error('合并工作区失败 该组已整组回滚: ' + error.message);
    }
    sessionsMoved += removeIds.reduce((sum, id) => sum + (counts.get(id) || 0), 0);
    automationsMoved += removeIds.reduce((sum, id) => sum + (automationCounts.get(id) || 0), 0);
    mergedGroups++;
    removed += removeIds.length;
  }
  if (removed) {
    log(`[${reason}] 合并重复工作区 groups=${mergedGroups} removed=${removed} sessions=${sessionsMoved} automations=${automationsMoved}`);
  }
  return { groups: mergedGroups, removed, sessions: sessionsMoved, automations: automationsMoved, folders: foldersMoved };
}

// 只扫描 projects/<项目>/<id>.jsonl，不读取正文。用于合并时避免把空草稿
// 选成 canonical 而误删唯一有消息的副本。
function collectSessionMessageIds(dataRoot, ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter((id) => isValidSessionId(id)));
  const result = new Set();
  if (!wanted.size) return result;
  let entries;
  try { entries = fs.readdirSync(path.join(dataRoot, 'projects'), { withFileTypes: true }); }
  catch (error) {
    // 目录不存在表示还没有消息文件；其他读取失败必须中止去重，不能把“读不到”
    // 当成“没有消息”而选错 canonical、误删唯一有正文的副本。
    if (error && error.code === 'ENOENT') return result;
    throw new Error('无法读取会话消息目录 已停止去重以保护数据: ' + error.message);
  }
  const projectDirs = entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name);
  if (!projectDirs.length) return result;
  for (const id of wanted) {
    for (const project of projectDirs) {
      const file = path.join(dataRoot, 'projects', project, id + '.jsonl');
      try {
        const stat = fs.lstatSync(file);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
          result.add(id);
          break;
        }
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw new Error('无法确认会话消息文件状态 已停止去重以保护数据: ' + error.message);
      }
    }
  }
  return result;
}

// 归属账本的写入意图先落盘再改 user_id：账本库 credit-usage.db 与会话库是两个
// 文件，无法共用事务，进程在两批之间被杀时只能靠这份意图补账。
// 一批一个文件：开启、切号、重试、手动迁移四条路径都会跑迁移，单文件会被后写覆盖。
function ownershipAccountingDir() {
  return path.join(DATA_DIR, 'ownership-accounting');
}

function writePendingOwnershipAccounting(record) {
  const dir = ownershipAccountingDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, String(record.at) + '-' + crypto.randomUUID() + '.json');
  const payload = JSON.stringify({
    targetUid: String(record.targetUid || ''),
    at: Number(record.at),
    reason: String(record.reason || ''),
    rows: (Array.isArray(record.rows) ? record.rows : [])
      .map((row) => ({ id: String(row && row.id || ''), uid: String(row && row.uid || '') })),
  });
  // wx 保证不覆盖同名文件；fsync 保证内容在改 user_id 之前已经落盘。
  const handle = fs.openSync(file, 'wx');
  try {
    fs.writeSync(handle, payload);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  return file;
}

function clearPendingOwnershipAccounting(file) {
  if (!file) return;
  try { fs.unlinkSync(file); }
  catch (error) { if (error && error.code !== 'ENOENT') log('[ownership] 清理待记账文件失败: ' + String(error.message || error)); }
}

// user_id 与归属账本分属两个文件，不能共用事务。先落待记账意图，再提交归属；
// 提交失败说明意图没有对应改动，直接丢弃；提交成功后记账失败必须保留意图并抛出。
async function commitSessionOwnershipTransfer(rows, targetUid, at, reason, commit) {
  const transferRows = (Array.isArray(rows) ? rows : [])
    .map((row) => ({ id: String(row && row.id || ''), uid: String(row && (row.uid || row.user_id) || '') }))
    .filter((row) => row.id && row.uid && row.uid !== targetUid);
  const pendingFile = transferRows.length
    ? writePendingOwnershipAccounting({ targetUid, at, reason, rows: transferRows })
    : '';
  try {
    await commit();
  } catch (error) {
    clearPendingOwnershipAccounting(pendingFile);
    throw error;
  }
  await recordSessionOwnershipTransfer(transferRows, targetUid, at, reason, { strict: true });
  clearPendingOwnershipAccounting(pendingFile);
}

// 结算崩溃留下的待记账意图。三个条件同时满足才补记，否则丢弃：
// 1. 意图里的旧 uid 非空且不等于目标账号（否则归属转移本来就不存在）；
// 2. 账本里没有 from_at >= at 的段（at 之后又发生过转移，补记会插到错误位置）；
// 3. at 时刻没有被别的段覆盖（那时属于谁已有证据，不能让这份意图改写它）。
// 「当前 user_id 已是目标账号」只用来判断这一跳确实发生过，不用它推导历史归属。
async function settlePendingOwnershipAccounting(reason = 'settle') {
  const dir = ownershipAccountingDir();
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) {
    if (error && error.code === 'ENOENT') return { settled: 0, dropped: 0 };
    log(`[${reason}] 读取待记账目录失败: ${String(error.message || error)}`);
    return { settled: 0, dropped: 0 };
  }
  if (!names.length) return { settled: 0, dropped: 0 };
  let settled = 0;
  let dropped = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let record = null;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { record = null; }
    const targetUid = String(record && record.targetUid || '').trim();
    const at = Number(record && record.at);
    const rows = (record && Array.isArray(record.rows) ? record.rows : [])
      .map((row) => ({ id: String(row && row.id || ''), uid: String(row && row.uid || '') }))
      .filter((row) => row.id && row.uid && row.uid !== targetUid);
    if (!targetUid || !Number.isSafeInteger(at) || at <= 0 || !rows.length) {
      clearPendingOwnershipAccounting(file);
      dropped++;
      continue;
    }
    try {
      const current = await sqliteQuery(
        'SELECT id, user_id FROM sessions WHERE id IN (' + sqlPlaceholders(rows.map((row) => row.id)) + ');',
        rows.map((row) => row.id)
      );
      const currentUid = new Map(current.map((row) => [String(row.id), String(row.user_id || '')]));
      const periods = await CREDIT_USAGE_STORE.listOwnerPeriods(rows.map((row) => row.id));
      // listOwnerPeriods 返回 Map<会话, 段[]>；按数组取会拿到空，守卫等于没生效。
      const periodsOf = (id) => {
        const value = periods && typeof periods.get === 'function' ? periods.get(id) : null;
        return Array.isArray(value) ? value : [];
      };
      const safe = [];
      let skipped = 0;
      for (const row of rows) {
        if (currentUid.get(row.id) !== targetUid) { skipped++; continue; }
        const list = periodsOf(row.id);
        if (list.some((period) => period.fromAt >= at)) { skipped++; continue; }
        if (list.some((period) => period.fromAt < at && (period.toAt === null || period.toAt > at))) { skipped++; continue; }
        safe.push(row);
      }
      if (safe.length) {
        await recordSessionOwnershipTransfer(safe, targetUid, at, reason + '-pending', { strict: true });
        settled += safe.length;
      }
      dropped += skipped;
      if (skipped) log(`[${reason}] 待记账意图有 ${skipped} 条证据不足 已丢弃`);
      clearPendingOwnershipAccounting(file);
    } catch (error) {
      // 结算失败保留文件：下次启动或下次迁移再试，不能把待记账当垃圾清掉。
      log(`[${reason}] 结算待记账失败 保留文件待重试: ${String(error && error.message || error).slice(0, 160)}`);
    }
  }
  if (settled || dropped) log(`[${reason}] 待记账结算 settled=${settled} dropped=${dropped}`);
  return { settled, dropped };
}

// 把 codeBuddyFiles.commit 抛出的错误归一成可核对的 outcomes 列表：
// 只有明确携带 submitted 结果（outcomes / migrationOutcomes）时才能证明哪些批已提交；
// 其它错误（含恢复状态错误）一律视为结果未知，不能清掉待记账意图。
function migrationCommitOutcomes(error) {
  if (!error || typeof error !== 'object') return null;
  const list = Array.isArray(error.outcomes) ? error.outcomes
    : (Array.isArray(error.migrationOutcomes) ? error.migrationOutcomes : null);
  if (!list) return null;
  return list.map((item) => ({ id: String(item && item.id || ''), status: String(item && item.status || 'unknown') }));
}

// CodeDaddy 的共享池迁移：会话行在 catalog 的 conversations 表，正文按
// <uid>/CodeBuddyIDE/<uid>/history/<workspaceHash>/<conversationId>/ 存放。
// 改 user_id 的同时必须搬移目录，否则新账号看得到行却读不到正文。
// CODEBUDDY_SESSIONS.run 会把 SQL diff 交给 codeBuddyFiles.commit：
// 先 rename 各账号目录、再改 catalog，任一步失败整批回滚。
async function migrateCodeBuddyPoolOwnership(target, reason = 'shared-pool') {
  // 已核对完成但尚未删除的 journal 也会让后续 commit 拒绝执行；这里先按
  // 已记录的结果结算并清掉，保证「切回当前账号」不会被一条陈旧记录卡住。
  if (codeBuddyFiles) {
    try {
      const inspection = codeBuddyFiles.inspectMigration();
      if (!inspection.recoveryRequired && inspection.journalPath) {
        await codeBuddyFiles.recoverMigrations(() => []);
      }
    } catch (error) {
      log(`[${reason}] 清理已结算迁移记录失败: ${error.message}`);
    }
  }
  let before;
  try {
    before = await sqliteQuery('SELECT id, user_id FROM sessions WHERE deleted_at IS NULL;');
  } catch (error) {
    if (!/no such table|does not exist/i.test(error.message || '')) throw error;
    // CodeBuddy 还没加载会话总线（客户端未登录/未打开会话页）时内存视图没有行，
    // 此时没有需要迁移的归属，下一次切换账号会再试。
    log(`[${reason}] ${PROFILE.name} 会话总线未就绪 跳过本次归属迁移`);
    return { sessions: 0, spaces: 0, events: 0, spaceDedupe: null };
  }
  const uidById = new Map(before.map((row) => [String(row.id), String(row.user_id || '').trim()]));
  // 没有归属账号的行不能迁移：改了 user_id 却没有旧 uid，账本无法记录这一段，
  // 历史用量会被当前归属兜底算给新账号。跳过并计数，等客户端自己补上归属。
  const ownerless = before.filter((row) => row.id && !uidById.get(String(row.id))).length;
  if (ownerless) log(`[${reason}] ${ownerless} 条会话没有归属账号 已跳过迁移`);
  const ids = before
    .filter((row) => row.id && uidById.get(String(row.id)) && uidById.get(String(row.id)) !== target)
    .map((row) => String(row.id));
  // 上次已经改过 user_id 但 lineage/检索归属还停在旧账号（账本失败或进程中断）：
  // 这些行不再进入 UPDATE 过滤，必须在本次迁移收尾时一起补偿。
  const alreadyTargetIds = before
    .filter((row) => row.id && uidById.get(String(row.id)) === target)
    .map((row) => String(row.id));
  const syncOwnership = async (syncIds) => {
    const list = Array.from(new Set(syncIds.filter(Boolean)));
    if (!list.length) return;
    try { adoptAutoCopySessions(DATA_DIR, target, list); }
    catch (error) { log(`[${reason}] 同步 lineage 归属失败 : ${String(error && error.message || error).slice(0, 160)}`); }
    try {
      await SESSION_SEARCH.initialize();
      SESSION_SEARCH.adoptOwner(list, target);
    } catch (error) {
      log(`[${reason}] 检索索引归属同步失败 不影响本次迁移 : ${String(error && error.message || error).slice(0, 160)}`);
    }
  };
  if (!ids.length) {
    await syncOwnership(alreadyTargetIds);
    return { sessions: 0, spaces: 0, events: 0, spaceDedupe: null };
  }
  // 分批走 UPDATE：CODEBUDDY_SESSIONS.run 每次都会重建视图并 diff，
  // 一批太大时 diff 与文件搬移都更慢，也更难在失败时定位。
  // 每批改完立刻记这一段账：整次迁移可能跑几分钟，账本等到最后才写的话，
  // 中途任何一批失败或进程被杀，已经提交的批就永久缺段。
  let moved = 0;
  const movedRows = [];
  try {
    for (let offset = 0; offset < ids.length; offset += 40) {
      const chunk = ids.slice(offset, offset + 40);
      const chunkRows = chunk
        .map((id) => ({ id, uid: uidById.get(id) || '' }))
        .filter((row) => row.uid && row.uid !== target);
      if (!chunkRows.length) continue;
      // at 取在每批开始：共用循环外的时刻会把这几分钟里的用量全算给新账号。
      const transferAt = Date.now();
      const pendingFile = writePendingOwnershipAccounting({ targetUid: target, at: transferAt, reason, rows: chunkRows });
      try {
        await sqliteRun(
          'UPDATE sessions SET user_id = ? WHERE id IN (' + sqlPlaceholders(chunk) + ');',
          [target, ...chunk]
        );
      } catch (error) {
        const outcomes = migrationCommitOutcomes(error);
        if (outcomes) {
          const statusById = new Map(outcomes.map((item) => [item.id, item.status]));
          const committedRows = chunkRows.filter((row) => statusById.get(String(row.id)) === 'committed');
          const uncertain = chunkRows.some((row) => {
            const status = statusById.get(String(row.id));
            return status !== 'committed' && status !== 'not_committed';
          });
          let ledgerRecorded = true;
          if (committedRows.length) {
            // 已经提交的批仍要记账并同步归属；账本失败保留 pending 供后续结算。
            try {
              await recordSessionOwnershipTransfer(committedRows, target, transferAt, reason, { strict: true });
            } catch (_) { ledgerRecorded = false; }
            moved += committedRows.length;
            movedRows.push(...committedRows);
          }
          if (!uncertain && ledgerRecorded) clearPendingOwnershipAccounting(pendingFile);
          throw error;
        }
        // 没有可核对 outcomes 的失败：既可能未提交也可能提交后抛错。
        // 普通 commit 失败（非恢复状态错误）由 codeBuddyFiles 整批回滚，按未提交处理；
        // 恢复状态/未知结果错误必须保留 pending，等下次结算核对。
        const unknownResult = error && (error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED'
          || error.code === 'CODEBUDDY_MIGRATION_FAILED' || error.migrationOutcomes);
        if (!unknownResult) clearPendingOwnershipAccounting(pendingFile);
        throw error;
      }
      // 本批已经提交，记账失败不能吞：保留 pending 供下次结算，并让调用方看到失败。
      try {
        await recordSessionOwnershipTransfer(chunkRows, target, transferAt, reason, { strict: true });
      } catch (error) {
        moved += chunk.length;
        movedRows.push(...chunkRows);
        throw error;
      }
      clearPendingOwnershipAccounting(pendingFile);
      moved += chunk.length;
      movedRows.push(...chunkRows);
    }
  } finally {
    if (moved) log(`[${reason}] 会话归属迁移 -> ${target.slice(0, 8)} sessions=${moved}`);
    // lineage 与检索索引必须跟着已提交的批换归属，即使后续批失败或账本失败；
    // 已提交但上次没同步的行（alreadyTargetIds）在这里一并补偿。
    await syncOwnership(movedRows.map((row) => row.id).concat(alreadyTargetIds));
  }
  // CodeDaddy 没有 workbuddy.db 的 spaces / session_model_switch_events 两张表，
  // 工作区去重交给客户端自己的 catalog（workspace_key 由它维护）。
  return { sessions: moved, spaces: 0, events: 0, spaceDedupe: null };
}

// 归属迁移必须串行：开启共享池、切号、重试队列与手动迁移四条路径都会调它。
// 两条迁移交错时各自拿着过期的 before 快照去记账，会写出与实际不符的归属段；
// 分批改 user_id 时还会互相看到对方改了一半的行。
let ownershipMigrationTail = Promise.resolve();
function runOwnershipMigrationExclusive(task) {
  const previous = ownershipMigrationTail;
  const current = previous.catch(() => {}).then(task);
  ownershipMigrationTail = current.catch(() => {});
  return current;
}

async function migrateSharedPoolOwnership(targetUid, reason = 'shared-pool') {
  return runOwnershipMigrationExclusive(() => migrateSharedPoolOwnershipExclusive(targetUid, reason));
}

async function migrateSharedPoolOwnershipExclusive(targetUid, reason = 'shared-pool') {
  const target = assertSessionAccountIdentity(targetUid);
  // 先把上次崩溃留下的待记账意图结算掉，再开始本次迁移：新旧意图混在一起时
  // 无法判断哪一段该由谁补记。
  await settlePendingOwnershipAccounting(reason);
  if (PROFILE.kind === 'codebuddy') return migrateCodeBuddyPoolOwnership(target, reason);
  const before = await sqliteQuery('SELECT id, user_id FROM sessions;');
  const ids = before.map((row) => String(row.id || '')).filter(isValidSessionId);
  const sessionMoves = before.filter((row) => String(row.user_id || '') !== target).length;
  const spaceRows = await sqliteQuery('SELECT COUNT(*) AS n FROM spaces WHERE user_id <> ?;', [target]);
  const spaceMoves = Number(spaceRows[0] && spaceRows[0].n) || 0;
  let eventMoves = 0;
  if (await hasSessionModelSwitchEventsTable()) {
    try {
      const eventRows = await sqliteQuery(
        'SELECT COUNT(*) AS n FROM session_model_switch_events WHERE user_id <> ? AND session_id IN (SELECT id FROM sessions);',
        [target]
      );
      eventMoves = Number(eventRows[0] && eventRows[0].n) || 0;
    } catch (error) {
      if (!/no such table/i.test(String(error && error.message || ''))) throw error;
    }
  }
  const transferAt = Date.now();
  // 三张表的 user_id 必须在同一个事务里改完：逐条 UPDATE 时中途失败会让归属
  // 只迁了一半（例如 sessions 已归新账号、automations 还挂在旧账号上）。
  const statements = [];
  if (sessionMoves) {
    statements.push({ sql: 'UPDATE sessions SET user_id = ? WHERE user_id <> ?;', params: [target, target] });
  }
  if (spaceMoves) {
    statements.push({ sql: 'UPDATE spaces SET user_id = ? WHERE user_id <> ?;', params: [target, target] });
  }
  if (eventMoves) {
    statements.push({
      sql: 'UPDATE session_model_switch_events SET user_id = ? WHERE user_id <> ? AND session_id IN (SELECT id FROM sessions);',
      params: [target, target],
    });
  }
  // spaces.user_id 已经改成新账号：旧的按账号过滤的索引必须立刻作废。
  // 无论提交是否因账本失败抛错、语句是否为空，都要在确认提交后失效一次缓存。
  try {
    if (statements.length) {
      await commitSessionOwnershipTransfer(before, target, transferAt, reason, () => sqliteTransaction(statements));
    }
  } finally {
    try { invalidateSpaceIndexCache(); } catch (_) {}
  }
  adoptAutoCopySessions(DATA_DIR, target, ids);
  if (ids.length) {
    // 索引库里的账号标签也要跟着迁移，否则搜索结果会显示旧账号。
    try {
      await SESSION_SEARCH.initialize();
      SESSION_SEARCH.adoptOwner(ids, target);
    } catch (_) {}
  }
  if (sessionMoves || spaceMoves || eventMoves) {
    log(`[${reason}] 会话归属迁移 -> ${target.slice(0, 8)} sessions=${sessionMoves} spaces=${spaceMoves} events=${eventMoves}`);
  }
  let spaceDedupe = null;
  try {
    spaceDedupe = await dedupeSharedPoolSpaces(reason + '-spaces');
  } catch (error) {
    log(`[${reason}] 重复工作区合并失败: ${error.message}`);
  }
  return { sessions: sessionMoves, spaces: spaceMoves, events: eventMoves, spaceDedupe };
}

// CodeDaddy 的开启流程比 WorkBuddy 短：会话正文本来就按账号分目录存放
// （<uid>/CodeBuddyIDE/<uid>/history/...），同一个会话不存在多份副本，
// 所以没有去重步骤，只要备份 + 落盘开关 + 把归属迁到当前账号。
async function enableCodeBuddySharedPool(options = {}) {
  const existing = readSharedSessionPool(DATA_DIR);
  if (existing.enabled) {
    return { settings: existing, alreadyEnabled: true, deduped: existing.deduped, migrated: null, backupDir: existing.backupDir };
  }
  // 上次迁移结果未确认时必须先恢复：继续开启只会在未知状态上再搬一次目录。
  let pending = null;
  try { pending = codeBuddyFiles ? codeBuddyFiles.inspectMigration() : null; } catch (_) {}
  if (pending && pending.recoveryRequired) {
    throw new Error('上次会话迁移结果未确认 请先在会话页使用恢复备份完成恢复后再开启');
  }
  const account = currentAccount() || {};
  const uid = String(account.uid || '').trim();
  if (!uid) throw new Error('当前账号不可用 无法开启共享会话池');
  assertSessionAccountIdentity(uid);
  let release = null;
  try {
    if (typeof assertAccountSwitchIdle === 'function') release = await assertAccountSwitchIdle();
    // 备份必须先于任何写入；失败则整个开启流程中止。
    const backup = backupSharedPoolState({
      appDataDir: DATA_DIR,
      sessionDbPath: sharedPoolSessionDbPath(),
      metaPath: path.join(DATA_DIR, 'meta.json'),
      dbFileName: sharedPoolDbFileName(),
    });
    const deduped = { removed: 0, kept: 0, branches: 0, freedBytes: 0, at: Date.now() };
    // 池模式下每个账号看到的是同一批会话，全量镜像没有意义。
    // mode 同步落成 off，并与池开关一次写盘：只写 allSessions 会留下
    // mode:'session' + 全量关的不一致态，分两次写崩在中间则两者都不对。
    const settings = writeSharedSessionPool(DATA_DIR, {
      enabled: true,
      enabledAt: Date.now(),
      disabledAt: null,
      backupDir: backup.dir,
      autoCopyAllDisabled: true,
      deduped,
    }, { autoCopy: { mode: 'off', allSessions: false }, resetConnections: true });
    // 归属迁移可重入（每次账号切换都会再跑一次），但「结果未知」不能当作可自动
    // 重试：journal 会保留，面板必须引导用户先恢复备份，避免重复搬移/错误回滚。
    let migrated = null;
    let warning = '';
    let recoveryRequired = false;
    try {
      migrated = await migrateCodeBuddyPoolOwnership(uid, 'shared-pool-enable');
    } catch (error) {
      recoveryRequired = error && error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED';
      warning = recoveryRequired
        ? '归属迁移结果未确认 请在会话页使用恢复备份完成恢复 ' + error.message
        : '归属迁移失败 将在下次账号切换时自动重试 ' + error.message;
      log('[shared-pool] ' + warning);
    }
    log('[shared-pool] 已开启 CodeDaddy 会话按账号目录迁移 磁盘只保留一份');
    return { settings, alreadyEnabled: false, deduped, migrated, backupDir: backup.dir, warning, recoveryRequired };
  } finally {
    if (release) { try { release(); } catch (_) {} }
  }
}

// 池里只有一种连接关系：所有会话和工作区都在全部账号里。逐条名单、工作区名单、
// 默认名单与「这条不连」的标记在这里一律没有意义，进池时必须一次清干净，图上
// 才会只剩「全部账号」一个汇点，而不是继承同步会话那套复杂的账号扇出。
// 幂等：已经在池里再点一次开启、或 daemon 重启后都按同一份规则归一；没有可清理
// 的东西时不写盘，避免每次启动都改一次 meta.json。
function normalizeSharedPoolConnections() {
  const config = readAutoCopyConfig(DATA_DIR);
  const targets = config.targets || {};
  const needsReset = targets.default !== null ||
    Object.keys(targets.workspaces || {}).length > 0 ||
    Object.keys(targets.sessions || {}).length > 0 ||
    Object.values(config.sessions || {}).some((lineage) =>
      lineage && typeof lineage === 'object' && (lineage.enabled !== true || lineage.userDisabled === true));
  if (!needsReset) return false;
  writeSharedSessionPool(DATA_DIR, {}, { resetConnections: true });
  return true;
}

// 进池的最后一步：连接归一成全部账号，归属收回当前账号。两件事一起做，
// 「所有会话连到全部账号」和「当前账号能看到全部会话」才不会只落一半。
async function adoptSharedPoolNow(reason) {
  const account = currentAccount() || {};
  const uid = String(account.uid || '').trim();
  if (!uid) throw new Error('当前账号不可用 无法切换共享会话池');
  assertSessionAccountIdentity(uid);
  let releaseSwitch = null;
  try {
    if (typeof assertAccountSwitchIdle === 'function') releaseSwitch = await assertAccountSwitchIdle();
    const normalized = normalizeSharedPoolConnections();
    const migrated = await migrateSharedPoolOwnership(uid, reason);
    return { migrated, normalized };
  } finally {
    if (releaseSwitch) releaseSwitch();
  }
}

async function enableSharedSessionPool(options = {}) {
  if (!(PROFILE.capabilities && PROFILE.capabilities.sharedPool)) throw new Error('当前客户端不支持共享会话池');
  if (PROFILE.kind === 'codebuddy') return enableCodeBuddySharedPool(options);
  // 上次去重中断后不直接拒绝：先原地补回被删的行与隔离文件，补回成功就继续开启。
  // 一次崩溃把「开启」永久卡在「请先恢复备份」，等于让用户为一次内存溢出付出
  // 退出客户端、整体回滚的代价，而补回本身只是一条 INSERT。
  let journalInspection = inspectJournal(DATA_DIR);
  if (journalInspection.recoveryRequired) {
    const repair = await repairInterruptedSharedPoolDedupe('enable-precheck');
    if (!repair || !repair.repaired) {
      throw new Error('上次去重中断的会话还没补回 请先在会话页使用恢复备份完成恢复后再开启');
    }
    log('[shared-pool] 开启前已补回上次中断的去重 rows=' + (repair.rows || 0) + ' files=' + (repair.files || 0));
    journalInspection = inspectJournal(DATA_DIR);
    if (journalInspection.recoveryRequired) {
      throw new Error('上次去重中断的会话还没补回 请先在会话页使用恢复备份完成恢复后再开启');
    }
  }
  const existing = readSharedSessionPool(DATA_DIR);
  if (existing.enabled) return { settings: existing, alreadyEnabled: true, deduped: existing.deduped, migrated: null, backupDir: existing.backupDir };
  const account = currentAccount() || {};
  const uid = String(account.uid || '').trim();
  if (!uid) throw new Error('当前账号不可用 无法开启共享会话池');
  assertSessionAccountIdentity(uid);
  const keepSessionId = isValidSessionId(String(options.keepSessionId || '').trim())
    ? String(options.keepSessionId).trim() : '';
  let release = null;
  try {
    if (typeof assertAccountSwitchIdle === 'function') release = await assertAccountSwitchIdle();
    // space_id / 标题 / 创建时间 / session_settings 供跨 lineage 的逻辑去重使用：
    // 同一次执行被各账号各存一份时，只有这些字段能把它们认成同一条会话。
    // 老版本 WorkBuddy 的 sessions 表没有 space_id / session_settings，无条件 SELECT
    // 会直接报 no such column，开启共享池在备份之前就中断。缺列时按缺省处理：
    // 没有 space_id 就无法证明「同空间」，第二层会自动跳过（见 logicalIdentityOf）；
    // 没有 session_settings 时 automationId 一律为空。
    const spaceColumn = (await sessionHasColumn('space_id')) ? ', space_id' : '';
    const settingsColumn = (await sessionHasColumn('session_settings')) ? ', session_settings' : '';
    const rows = await sqliteQuery('SELECT id, user_id, updated_at, created_at, deleted_at'
      + spaceColumn + ', custom_title, title' + settingsColumn
      + ' FROM sessions WHERE deleted_at IS NULL;');
    const ids = rows.map((row) => String(row.id || '')).filter(isValidSessionId);
    // 备份必须先于任何去重/迁移；备份失败则整个开启流程中止。
    const backup = backupSharedPoolState({
      appDataDir: DATA_DIR,
      sessionDbPath: sharedPoolSessionDbPath(),
      metaPath: path.join(DATA_DIR, 'meta.json'),
      dbFileName: sharedPoolDbFileName(),
    });
    // 进池的状态必须先于去重落盘。进池的语义只有一条：全部会话连全部账号、
    // 归属收回当前账号；去重只是随后的可选清理。以前先删副本再写开关，去重
    // 一旦崩溃（大会话读指纹会把堆撑爆，进程直接以 0xC0000409 退出），开关
    // 永远是关的、归属也永远没迁移，用户看到的就是「开启失败、会话还是旧账号」。
    let settings = writeSharedSessionPool(DATA_DIR, {
      enabled: true,
      enabledAt: Date.now(),
      disabledAt: null,
      backupDir: backup.dir,
      autoCopyAllDisabled: true,
    }, { autoCopy: { mode: 'off', allSessions: false }, resetConnections: true });
    // 归属迁移紧跟开关：这一步只改 user_id，可重入，失败也不回退开关，
    // 下次启动的对齐会再跑一次。
    let migrated = null;
    let warning = '';
    try {
      migrated = await migrateSharedPoolOwnership(uid, 'shared-pool-enable');
    } catch (error) {
      warning = '归属迁移失败 将在下次启动或切号时自动重试: ' + error.message;
      log('[shared-pool] ' + warning);
    }
    let dedupeWarning = '';
    let deduped = { removed: 0, kept: 0, branches: 0, freedBytes: 0, at: Date.now() };
    try {
      const config = readAutoCopyConfig(DATA_DIR);
      // planSharedPoolDedupe 对 candidates.length < 2 的 lineage 直接跳过，单副本会话
      // 的内容永远不参与判定。只给多副本 lineage 的成员读正文，避免为「证明没有副本」
      // 扫描全部 jsonl（27 个会话、261MB 正文时，这一步就是开启慢的主因）。
      // 候选判定与 plan 同源实现，避免两处口径漂移：少读一份 → 指纹缺失 → 假冲突。
      const { candidateIds, membersById: candidatesById } = sharedPoolFingerprintTargets(config, rows);
      log(`[shared-pool] 去重候选副本会话 ${candidateIds.length} / 全部 ${ids.length}`);
      // 去重前比较完整会话快照的语义指纹。无法读取或快照不完整的副本不参与
      // 删除；内容一致才允许淘汰，避免把独立续写的分叉会话当成冗余副本。
      const messageFingerprintById = new Map();
      // 快照会把整份正文（含历史文件）读进内存再逐行解析。单个会话可能上百 MB、
      // 两千多个文件，四个并发就能把 daemon 的堆打爆：进程直接以 0xC0000409
      // 消失，journal 停在 DB_COMMITTED，用户看到的是「开启失败、会话没归属」。
      // 所以先按体积筛：超限的会话不读指纹，plan 会把它判成无法验证并整组保留，
      // 代价只是少合并一份重复副本，不会有任何删除风险。
      const FINGERPRINT_MAX_BYTES = 32 * 1024 * 1024;
      const sizeById = new Map();
      try {
        const known = await readSessionSizesCached(candidateIds);
        for (const [id, bytes] of known) {
          const key = String(id);
          if (Number.isFinite(bytes) && bytes >= 0) sizeById.set(key, bytes);
        }
      } catch (error) {
        log('[shared-pool] 读取候选会话体积失败 将跳过本次指纹判定: ' + error.message);
      }
      const fingerprintIds = [];
      let oversized = 0;
      for (const id of candidateIds) {
        const bytes = sizeById.get(id);
        if (Number.isFinite(bytes) && bytes > FINGERPRINT_MAX_BYTES) { oversized++; continue; }
        fingerprintIds.push(id);
      }
      if (oversized) {
        log('[shared-pool] 跳过 ' + oversized + ' 个超过 ' + Math.round(FINGERPRINT_MAX_BYTES / 1048576)
          + 'MB 的会话指纹读取 这些会话整组保留不合并');
      }
      // 逐条 await 时，几千个会话的指纹读取会长时间占满事件循环（切号/状态接口
      // 全部排队）。改成小并发 + 每批让出一次。并发压到 2：单份快照的瞬时内存
      // 是正文的数倍，2 份已经足够摊平磁盘等待。
      const FINGERPRINT_CONCURRENCY = 2;
      const syncCache = typeof getSessionSyncCache === 'function' ? getSessionSyncCache() : null;
      for (let start = 0; start < fingerprintIds.length; start += FINGERPRINT_CONCURRENCY) {
        const batch = fingerprintIds.slice(start, start + FINGERPRINT_CONCURRENCY);
        log('[shared-pool] 指纹批次 ' + (start + 1) + '-' + (start + batch.length) + '/' + fingerprintIds.length
          + ' ' + batch.map((id) => String(id).slice(0, 8)).join(','));
        const results = await Promise.all(batch.map(async (id) => {
          try {
            // 别名只给同一 lineage 的成员：别名的作用是让同源副本复用已读文件，
            // 传全库 id 会让每个会话都去比对几十个可能的文件名。缩小范围后若有
            // 跨 lineage 的历史别名找不到，snapshot 会不完整 → 指纹为空 →
            // plan 判 missing-message-fingerprint → 整组保留，属于安全方向。
            const snapshot = await sessionSync.readSnapshotAsync(
              PROFILE.dataRoot, id, candidatesById.get(id) || [], syncCache, { cacheWrites: false });
            return { id, fingerprint: sessionSnapshotFingerprint(snapshot), totalBytes: snapshot.totalBytes };
          } catch (error) {
            log('[shared-pool] 会话指纹读取失败 保留副本 ' + id + ': ' + error.message);
            return { id, fingerprint: '' };
          }
        }));
        for (const item of results) {
          if (!item) continue;
          if (item.fingerprint) messageFingerprintById.set(item.id, item.fingerprint);
          const bytes = Number(item.totalBytes);
          if (Number.isFinite(bytes) && bytes >= 0) sizeById.set(item.id, bytes);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      const sizeFallbackIds = candidateIds.filter((id) => !sizeById.has(id));
      if (sizeFallbackIds.length) {
        const fallbackSizes = await readSessionSizesCached(sizeFallbackIds);
        for (const [id, bytes] of fallbackSizes) sizeById.set(id, bytes);
      }
      log('[shared-pool] 指纹完成 ' + messageFingerprintById.size + ' 份');
      const messageIds = collectSessionMessageIds(PROFILE.dataRoot, candidateIds);
      log('[shared-pool] 消息文件确认 ' + messageIds.size);
      const plan = planSharedPoolDedupe({
        config,
        rows,
        sizeById,
        messageIds,
        messageFingerprintById,
        currentUid: uid,
        keepSessionId,
      });
      log('[shared-pool] 去重计划 remove=' + plan.remove.length + ' keep=' + plan.keep.length
        + ' detach=' + plan.detach.length + ' conflicts=' + ((plan.conflicts && plan.conflicts.length) || 0));
      if (plan.conflicts && plan.conflicts.length) {
        log('[shared-pool] 检测到 ' + plan.conflicts.length + ' 个内容不一致或无法验证的会话组 已保留全部分叉副本');
      }
      const removeIds = Array.from(new Set(plan.remove.map((item) => item.id)));
      let quarantineDir = '';
      if (removeIds.length) {
        // 任何数据库行或消息文件被修改前先落盘计划与附件快照；这是崩溃后
        // 识别恢复状态的唯一依据，必须早于破坏性写入。
        const snapshots = collectMessageSnapshots(PROFILE.dataRoot, removeIds);
        const snapshotById = new Map(snapshots.map((item) => [item.id, item]));
        // 副本的消息文件不再直接删除，而是搬进备份目录内的隔离区：备份本身只
        // 覆盖数据库，正文一旦删掉，「恢复备份」就还原不回来。
        const operationId = typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : crypto.randomBytes(16).toString('hex');
        quarantineDir = quarantineRoot(backup.dir, operationId);
        startJournal(DATA_DIR, {
          operationId,
          backupDir: backup.dir,
          quarantineDir,
          keep: plan.keep,
          remove: plan.remove.map((item) => Object.assign({}, item, {
            file: snapshotById.get(item.id) || { path: '', size: 0, mtimeMs: 0, exists: false },
          })),
          branches: plan.branches,
        });
        // 写库前预检：此时尚未修改任何数据，附件变化只需丢弃 journal 并重试，
        // 不要留下需要用户恢复的 recoveryRequired 状态。
        const preflight = verifyMessageSnapshots(snapshots, PROFILE.dataRoot);
        if (!preflight.ok) {
          clearJournal(DATA_DIR);
          throw new Error('去重计划生成后会话消息文件已变化 ' + preflight.changed.join(', ') + ' 未删除任何数据 请重试');
        }
        // 先删数据库行再搬文件：即使搬移失败，也只会留下不可见的孤儿文件，
        // 不会在列表中出现指向缺失消息的会话行。
        advanceJournal(DATA_DIR, 'APPLYING');
        const eventsTable = await hasSessionModelSwitchEventsTable();
        for (let offset = 0; offset < removeIds.length; offset += 90) {
          const chunk = removeIds.slice(offset, offset + 90);
          // 先清附属事件再删会话行；旧库没有事件表时只删会话行。
          if (eventsTable) {
            try {
              await sqliteRun('DELETE FROM session_model_switch_events WHERE session_id IN (' + sqlPlaceholders(chunk) + ');', chunk);
            } catch (error) {
              if (!/no such table/i.test(String(error && error.message || ''))) throw error;
            }
          }
          await sqliteRun('DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(chunk) + ');', chunk);
        }
        advanceJournal(DATA_DIR, 'DB_COMMITTED');
        let deleteFailure = null;
        for (const id of removeIds) {
          // 搬移每个副本前逐一复验；一旦变化立即中止，不再处理该副本及后续副本。
          if (!verifyMessageSnapshot(snapshotById.get(id), PROFILE.dataRoot)) {
            // 行已经在 DB_COMMITTED 前删掉了，这里必须标记恢复状态而不是可回滚：
            // ROLLBACK_REQUIRED 会被当作「一条行都没删」直接清掉 journal，已删的
            // 会话就再也补不回来了。
            const changeError = new Error('会话消息文件在去重计划后发生变化: ' + id);
            try { markJournalFailure(DATA_DIR, 'RECOVERY_REQUIRED', changeError); } catch (_) {}
            throw changeError;
          }
          try { quarantineSessionFiles(PROFILE.dataRoot, id, quarantineSessionDir(backup.dir, operationId, id)); }
          catch (error) {
            log(`[shared-pool] 隔离重复副本文件失败 ${id}: ${error.message}`);
            if (!deleteFailure) deleteFailure = error;
          }
          // 消息窗口缓存不在隔离范围内（它是共享的单个 JSON），条目留着会让
          // 界面出现指向已删会话的幽灵项；缓存本身可重建，失败只记录。
          try { removeSessionAppCache(PROFILE.dataRoot, id); }
          catch (cacheError) { log(`[shared-pool] 清理会话缓存条目失败 ${id}: ${cacheError.message}`); }
          invalidateSessionSize(id);
          try { SESSION_SEARCH.removeSession(id); } catch (_) {}
        }
        // 数据库行已删除但文件未全部搬走时，必须停留为恢复状态，不能标记完成。
        if (deleteFailure) {
          try { markJournalFailure(DATA_DIR, 'RECOVERY_REQUIRED', deleteFailure); } catch (_) {}
          throw new Error('隔离重复副本文件失败 已标记恢复状态: ' + deleteFailure.message);
        }
      }
      removeAutoCopyLineageMembers(DATA_DIR, plan.detach);
      log('[shared-pool] lineage 脱离完成 ' + plan.detach.length);
      const freedBytes = plan.remove.reduce((sum, item) => {
        const bytes = Number(sizeById.get(item.id));
        return sum + (Number.isFinite(bytes) && bytes > 0 ? bytes : 0);
      }, 0);
      deduped = {
        removed: removeIds.length,
        kept: plan.keep.length,
        branches: plan.branches.length,
        freedBytes,
        at: Date.now(),
      };
      log(`[shared-pool] 去重完成 removed=${deduped.removed} groups=${deduped.kept} branches=${deduped.branches} freed=${freedBytes}`);
    } catch (error) {
      // 去重中断时把未完成 journal 标记为恢复状态；已标记过的失败不覆盖原因。
      try {
        const journal = readJournal(DATA_DIR);
        if (journal && !journal.error &&
            journal.stage !== 'COMPLETED' &&
            journal.stage !== 'ROLLBACK_REQUIRED' &&
            journal.stage !== 'RECOVERY_REQUIRED') {
          markJournalFailure(DATA_DIR, 'RECOVERY_REQUIRED', error);
        }
      } catch (_) {}
      // 行已删、文件已搬走的中断状态在这里直接补回，不等下次启动也不逼用户退出客户端。
      try {
        const repair = await repairInterruptedSharedPoolDedupe('dedupe-interrupted');
        if (repair && repair.repaired && (repair.rows || repair.files)) {
          error.repaired = true;
          error.message = String(error.message || '') + ' 去重删掉的会话已全部补回';
        }
      } catch (_) {}
      // 去重失败只降级为告警：池已开启、归属已迁移，用户该看到的会话一条不少。
      // 重复副本原样保留（未删除的组下次开启还有机会合并），不能把「少清理了
      // 一份副本」报成「开启失败」。
      dedupeWarning = '重复副本未清理: ' + String((error && error.message) || error);
      log('[shared-pool] ' + dedupeWarning);
    }
    if (dedupeWarning) warning = warning ? warning + ' ' + dedupeWarning : dedupeWarning;
    // 去重统计只回写统计本身，开关与连接保持上面那一份值。
    try {
      settings = writeSharedSessionPool(DATA_DIR, { deduped });
    } catch (error) {
      log('[shared-pool] 去重统计写入失败: ' + error.message);
    }
    // 状态已落盘，去重 journal 才算真正完成；残留的 COMPLETED 也会在下次
    // inspectJournal 时被自动清理，所以这里的失败只记录、不上抛。
    try {
      if (readJournal(DATA_DIR)) {
        advanceJournal(DATA_DIR, 'COMPLETED');
        clearJournal(DATA_DIR);
        log('[shared-pool] 去重 journal 已完成并清理');
      }
    } catch (error) {
      log('[shared-pool] 清理去重 journal 失败: ' + error.message);
    }
    // 客户端列表刷新是一次 CDP 往返，可能慢到几秒，但返回体里的
    // deduped/migrated/backupDir 与它无关，所以默认 fire-and-forget：先把结果还给
    // 前端，刷新失败只记日志（客户端下次自己拉列表也会自洽）。
    // 例外：keepSessionId 非空时前端拿到响应 800ms 后就会 openCopiedSession(
    // result.openSessionId)，而刚去重完的会话可能还没回到客户端列表里，直接打开
    // 会得到「开启成功但会话打不开」。这条路径必须 await 刷新（最多 2 秒），代价
    // 是开启响应慢一点，远小于打不开会话的代价。
    if (keepSessionId) {
      try {
        await refreshWorkBuddySessionList(uid, 'shared-pool-enable');
      } catch (refreshError) {
        log('[shared-pool] 客户端会话列表刷新失败 不影响开启结果 会话可能需重开列表 : '
          + String(refreshError && refreshError.message || refreshError).slice(0, 160));
      }
    } else {
      void refreshWorkBuddySessionList(uid, 'shared-pool-enable').catch((refreshError) => {
        log('[shared-pool] 客户端会话列表刷新失败 不影响开启结果 : '
          + String(refreshError && refreshError.message || refreshError).slice(0, 160));
      });
    }
    try { reloadIdeWorkbenchWindows('shared-pool-enable'); } catch (_) {}
    return { settings, deduped, migrated, warning, backupDir: backup.dir, openSessionId: keepSessionId };
  } catch (error) {
    if (release) { try { release(); } catch (_) {} release = null; }
    throw error;
  } finally {
    if (release) { try { release(); } catch (_) {} }
  }
}

// 恢复是“退出客户端 → 覆盖数据库 → 重启客户端”的异步流程；用一个进程内标记
// 阻止用户在 400ms 响应窗口内重复触发，避免两个恢复任务同时写同一个数据库。
let sharedPoolRestoreInProgress = false;

// 开启 / 关闭 / 去重 / 恢复四条路径共用一把进程内锁。原先只有恢复有标记位，
// 于是「去重」能在「开启」的迁移中途插进来，「关闭」能在去重写到一半时把状态
// 改成关闭，结果是状态下说没开、数据却已经被删。锁只能加在路由层：
// migrateSharedPoolOwnership 内部会调用 dedupeSharedPoolSpaces，加在函数上会自锁。
let sharedPoolOperationInFlight = '';

// 上次恢复没做完、又无法回滚时的原因（启动期 recoverInterruptedRestore 或恢复接口
// 返回 ERESTOREINTERRUPTED / ERESTOREINCOMPLETE）。写进日志之外还要进状态接口，
// 否则用户只会看到「会话怎么还是去重后的样子」。进程内状态，重启后由磁盘标记重算。
// 失败原因同时落一份小文件：退出客户端再拉起后 daemon 会重开，只留进程内存
// 的话用户回到面板只看到「请恢复备份」，看不到上次为什么失败，只能反复重试。
const SHARED_POOL_RESTORE_ERROR_FILE = 'shared-pool-restore-error.json';
let sharedPoolRestoreBlocked = null;
function readSharedPoolRestoreError() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, SHARED_POOL_RESTORE_ERROR_FILE), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const reason = String(parsed.reason || '').trim();
    if (!reason) return null;
    return {
      reason,
      message: String(parsed.message || ''),
      at: Number(parsed.at) || 0,
      blocked: parsed.blocked === true,
      status: Number.isFinite(parsed.status) ? Number(parsed.status) : 409,
    };
  } catch (_) {
    return null;
  }
}
function clearSharedPoolRestoreError() {
  sharedPoolRestoreBlocked = null;
  try { fs.unlinkSync(path.join(DATA_DIR, SHARED_POOL_RESTORE_ERROR_FILE)); } catch (_) {}
}
function recordSharedPoolRestoreBlocked(reason, message, extra) {
  const code = String(reason || '').trim();
  if (!code) return;
  sharedPoolRestoreBlocked = Object.assign({
    reason: code,
    message: String(message || ''),
    at: Date.now(),
  }, extra || {});
  try {
    replaceFileWithRetry(
      path.join(DATA_DIR, SHARED_POOL_RESTORE_ERROR_FILE),
      JSON.stringify(sharedPoolRestoreBlocked, null, 2) + '\n',
      0o600
    );
  } catch (error) {
    log('[shared-pool] 记录恢复失败原因失败: ' + error.message);
  }
}

const SHARED_POOL_OPERATION_LABELS = {
  enable: '开启共享池',
  disable: '关闭共享池',
  dedupe: '合并重复工作区',
  normalize: '整理全部账号连接',
  restore: '恢复备份',
  repair: '原地修复会话',
};

function sharedPoolBusyError() {
  if (!sharedPoolOperationInFlight && !sharedPoolRestoreInProgress && !sharedPoolRowRepairInFlight) return null;
  const key = sharedPoolOperationInFlight || (sharedPoolRestoreInProgress ? 'restore' : 'repair');
  const running = SHARED_POOL_OPERATION_LABELS[key] || key;
  return Object.assign(new Error('共享池正在执行' + running + ' 请稍后再试'), {
    status: 409,
    code: 'SHARED_POOL_BUSY',
  });
}

// 成功返回释放函数（幂等）；已有操作在跑时抛 status=409。
function acquireSharedPoolOperation(name) {
  const key = String(name || '');
  if (!key) throw new Error('缺少共享池操作名称');
  const busy = sharedPoolBusyError();
  if (busy) throw busy;
  sharedPoolOperationInFlight = key;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (sharedPoolOperationInFlight === key) sharedPoolOperationInFlight = '';
  };
}

// 把某份备份里隔离出来的消息文件搬回数据根。隔离区放在备份目录内、随备份的
// 原子替换一起淘汰，所以「恢复哪份备份」天然决定「搬回哪一批正文」；journal
// 里的 quarantineDir 只作兜底（journal 已完成清理、备份仍被保留的场景）。
function restoreSharedPoolQuarantine(backupDir) {
  const total = { restored: 0, skipped: 0, failed: 0, errors: [] };
  const dirs = new Set();
  const base = backupDir ? path.join(String(backupDir), 'quarantine') : '';
  if (base) {
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.add(path.join(base, entry.name));
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') log('[shared-pool] 读取隔离区失败: ' + error.message);
    }
  }
  try {
    const journal = readJournal(DATA_DIR);
    if (journal && journal.quarantineDir) dirs.add(journal.quarantineDir);
  } catch (_) {}
  for (const dir of dirs) {
    try {
      const result = restoreQuarantinedFiles(dir, PROFILE.dataRoot);
      total.restored += result.restored;
      total.skipped += result.skipped;
      total.failed += result.failed;
      if (Array.isArray(result.errors)) total.errors.push(...result.errors);
    } catch (error) {
      total.failed++;
      total.errors.push({ relative: dir, message: error.message });
      log('[shared-pool] 搬回隔离区失败 ' + dir + ': ' + error.message);
    }
  }
  return total;
}

// ===== 去重中断的原地修复 =====
// 开启共享池的顺序是「先删重复副本的数据库行（APPLYING/DB_COMMITTED），再搬文件」。
// 两步之间进程一旦中断，官方客户端里就「少了一批会话」：行已经不在主库，而正文与
// 备份都还在。用户能看到的只是「会话没了」，还要被迫走「恢复备份」整体回滚。
// 这里只做行级补回：按 id 从去重前的备份库取回缺失行插回主库，把隔离区文件搬回，
// 最后清 journal。不覆盖主库文件，所以不需要退出官方客户端。
function planSharedPoolRowRestore(journal) {
  const ids = [];
  // 只补回去重时真正删除的副本；keep 里的会话没被删过，纳入计划会把用户已删的
  // keep 会话按备份旧行复活，也会让复验误报缺失。
  const items = Array.isArray(journal && journal.remove) ? journal.remove : [];
  for (const item of items) {
    const id = String((item && item.id) || '').trim();
    if (id) ids.push(id);
  }
  return sharedPoolRowRestore.planRowRestore({
    ids,
    backupDbPath: journal && journal.backupDir
      ? path.join(String(journal.backupDir), sharedPoolDbFileName())
      : '',
    liveDbPath: sharedPoolSessionDbPath(),
  });
}

// 把缺失行插回主库。官方客户端可能正占着库，所以给 busy_timeout 并整批一个事务：
// 要么全部补回，要么一行不写，不会留下「补了一半」的列表。
function writeSharedPoolRowRestore(plan) {
  return sharedPoolRowRestore.applyRowRestore({ plan, liveDbPath: sharedPoolSessionDbPath() });
}

// 返回 { repaired, rows, files, reason, detail }。任何一步没修好都保留 journal，
// 用户仍可走「恢复备份」整体回滚，绝不把没补全的状态当成成功清掉。
// 同一时刻只允许一次补回：启动期、开池失败与面板按钮可能同时触发，重复插入
// 虽然幂等，但两次搬隔离区会互相抢文件。
let sharedPoolRowRepairInFlight = null;
function repairInterruptedSharedPoolDedupe(reason) {
  if (sharedPoolRowRepairInFlight) return sharedPoolRowRepairInFlight;
  const run = (async () => {
    let releaseSwitch = null;
    try {
      if (typeof assertAccountSwitchIdle === 'function') releaseSwitch = await assertAccountSwitchIdle();
      return await repairInterruptedSharedPoolDedupeOnce(reason);
    } finally {
      if (releaseSwitch) releaseSwitch();
    }
  })().finally(() => {
    if (sharedPoolRowRepairInFlight === run) sharedPoolRowRepairInFlight = null;
  });
  sharedPoolRowRepairInFlight = run;
  return run;
}
async function repairInterruptedSharedPoolDedupeOnce(reason) {
  if (!(PROFILE.capabilities && PROFILE.capabilities.sharedPool)) return { repaired: false, reason: 'unsupported' };
  let journal = null;
  try { journal = readJournal(DATA_DIR); } catch (_) { return { repaired: false, reason: 'journal-unreadable' }; }
  if (!journal) return { repaired: false, reason: 'no-journal' };
  const stage = String(journal.stage || '');
  if (stage === 'COMPLETED') {
    try { clearJournal(DATA_DIR); } catch (_) {}
    return { repaired: false, reason: 'completed' };
  }
  // ROLLBACK_REQUIRED 不能直接当作「一条行都没删」清掉 journal：旧版本在
  // DB_COMMITTED 之后标记的失败也落在这个阶段，删掉的行与隔离的文件需要按计划补回。
  // 统一走下面的原地补回；一条都没删时计划为空、隔离区为空，同样会安全清掉 journal。
  const plan = planSharedPoolRowRestore(journal);
  if (plan.error) {
    log('[shared-pool] 原地修复跳过 读不到备份库 ' + plan.error + ' 需要整体恢复备份');
    return { repaired: false, reason: 'backup-unreadable', detail: plan.error };
  }
  let inserted = 0;
  const hasEventRows = Array.isArray(plan.eventRows) && plan.eventRows.length > 0;
  if (plan.rows.length || hasEventRows) {
    try {
      const restored = writeSharedPoolRowRestore(plan);
      if (restored && restored.error) {
        log('[shared-pool] 原地修复补回会话行失败: ' + restored.error);
        return { repaired: false, reason: 'row-write-failed', detail: restored.error };
      }
      inserted = Number(restored && restored.inserted) || 0;
    } catch (error) {
      log('[shared-pool] 原地修复补回会话行失败: ' + error.message);
      return { repaired: false, reason: 'row-write-failed', detail: error.message };
    }
  }
  // 复验：还有缺失就不能清 journal，否则下次启动再也找不到补回的线索。
  const verify = planSharedPoolRowRestore(journal);
  const missingEvents = Array.isArray(verify.eventRows) ? verify.eventRows.length : 0;
  if (verify.error || verify.missing.length || missingEvents) {
    log('[shared-pool] 原地修复后仍有 ' + (verify.error ? '读取失败 ' + verify.error : (verify.missing.length || missingEvents) + ' 条会话或事件缺失') + ' 保留恢复状态');
    return {
      repaired: false,
      reason: verify.error ? 'verify-failed' : verify.missing.length ? 'rows-missing' : 'events-missing',
      detail: verify.error || verify.missing.slice(0, 5).join(',') || ('events:' + missingEvents),
    };
  }
  const quarantine = restoreSharedPoolQuarantine(String(journal.backupDir || ''));
  if (quarantine.failed) {
    log('[shared-pool] 原地修复仍有 ' + quarantine.failed + ' 个隔离文件未搬回 保留恢复状态');
    return { repaired: false, reason: 'quarantine-failed', files: quarantine.restored };
  }
  try { clearJournal(DATA_DIR); } catch (error) {
    return { repaired: false, reason: 'journal-clear-failed', detail: error.message };
  }
  // 主库被直接写入：读缓存、空间索引与检索都要失效，否则面板还会按旧结果下发。
  try { invalidateReadCache(); } catch (_) {}
  try { invalidateReadCache(sharedPoolSessionDbPath()); } catch (_) {}
  try { invalidateSidebarMapsCache(); } catch (_) {}
  try { invalidateSpaceIndexCache(); } catch (_) {}
  try { SESSION_SEARCH.invalidate('共享池原地修复'); } catch (_) {}
  try { clearSharedPoolRestoreError(); } catch (_) {}
  sharedPoolRestoreBlocked = null;
  log('[shared-pool] 已原地修复中断的去重 rows=' + inserted + ' files=' + quarantine.restored + ' reason=' + (reason || 'manual'));
  return { repaired: true, rows: inserted, files: quarantine.restored, reason: reason || 'manual' };
}

// 读恢复后的会话归属。必须直接打开文件：sqliteQuery 走 CODEBUDDY_SESSIONS 的
// 内存视图（官方客户端/CDP），恢复时客户端已退出，读到的是覆盖前的归属。
function readRestoredSessionRows() {
  let sqlite = null;
  try { sqlite = require('node:sqlite'); } catch (_) { return null; }
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return null;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(sharedPoolSessionDbPath(), { readOnly: true });
    const table = pickSessionTable(db);
    if (!table) return null;
    // 旧版 conversations 可能没有 workspace/cwd 列（只有 display_cwd 或都没有）：
    // 先探测实际列再用可用表达式，不能因为缺列让恢复后的归属读取整体失败。
    const columns = new Set();
    try {
      for (const info of db.prepare(`PRAGMA table_info(${table});`).all()) columns.add(String(info && info.name || ''));
    } catch (_) {}
    const cwdExpr = table === 'conversations'
      ? (columns.has('display_cwd') ? 'display_cwd' : columns.has('workspace') ? 'workspace' : "''")
      : (columns.has('cwd') ? 'cwd'
        : columns.has('display_cwd') ? 'display_cwd'
          : columns.has('workspace') ? 'workspace' : "''");
    // 已删除的会话没有正文需求（且旧版本 catalog 可能没有 deleted_at）。
    let rows;
    try {
      rows = db.prepare(`SELECT id, user_id, ${cwdExpr} AS cwd FROM ${table} WHERE deleted_at IS NULL;`).all();
    } catch (_) {
      rows = db.prepare(`SELECT id, user_id, ${cwdExpr} AS cwd FROM ${table};`).all();
    }
    // 归属库是外部文件，id / userId 直接拼进历史目录路径前必须校验格式与账号身份；
    // 非法行跳过并留日志，绝不把路径分隔符或越界账号交给后续搬移。
    const valid = [];
    let rejected = 0;
    for (const row of rows) {
      const id = String(row && row.id || '');
      const userId = String(row && row.user_id || '');
      if (!isValidSessionId(id) || !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) { rejected += 1; continue; }
      try { assertSessionAccountIdentity(userId); } catch (_) { rejected += 1; continue; }
      valid.push({ id, userId, cwd: String(row && row.cwd || '') });
    }
    if (rejected) log('[shared-pool] 恢复会话归属含非法记录 已跳过 count=' + rejected);
    return valid;
  } catch (error) {
    log('[shared-pool] 读取恢复后的会话归属失败: ' + String(error && error.message || error).slice(0, 160));
    return null;
  } finally {
    try { if (db) db.close(); } catch (_) {}
  }
}

// CodeDaddy 恢复备份的正文对齐。共享池备份只含 codebuddy.db + meta.json，正文
// 却在切号时被 codeBuddyFiles.commit 物理搬到了另一个账号目录下。只回滚 catalog
// 会让会话「恢复成功但打不开」：行属于备份时的账号，正文留在别的账号目录里。
// 这里复用 codeBuddyFiles 自己的迁移引擎（同一套目录编码 + journal + 回滚）把
// 正文搬回 catalog 指定的账号目录，搬不动就明确失败，不假装成功。
async function alignCodeBuddyRestoredBodies() {
  const code = 'ECODEBUDDY_RESTORE_ALIGN';
  const blocked = (message) => Object.assign(new Error(message), { status: 409, code });
  if (!codeBuddyFiles) return { moved: 0, rolledBack: 0, skipped: 0 };
  const rawRows = readRestoredSessionRows();
  if (!rawRows) throw blocked('恢复后的会话归属无法读取 已停止 请重试恢复备份');
  // 逐行复核归属：后续会按 row.id / row.userId 拼历史目录并搬移，非法行直接跳过，
  // 不允许带着路径分隔符或越界账号进入 mkdir/rename/cp/rm。
  const rows = [];
  let invalidRows = 0;
  for (const row of rawRows) {
    const id = String(row && row.id || '');
    const userId = String(row && row.userId || '');
    if (!isValidSessionId(id) || !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) { invalidRows += 1; continue; }
    try { assertSessionAccountIdentity(userId); } catch (_) { invalidRows += 1; continue; }
    rows.push({ id, userId, cwd: String(row.cwd || '') });
  }
  if (invalidRows) log('[shared-pool] 恢复正文对齐跳过非法归属记录 count=' + invalidRows);
  const owners = new Map(rows.map(row => [String(row.id), row]));
  let rolledBack = 0;
  // 1) 迁移 journal 还在：按恢复后的 catalog 判定每条记录。catalog 仍是旧账号的
  //    记录会被回滚，也就是把正文目录搬回备份时的位置；已确认结算的记录先清掉。
  let pending = null;
  try { pending = codeBuddyFiles.inspectMigration(); }
  catch (error) { throw blocked('会话迁移状态无法读取 ' + String(error && error.message || error).slice(0, 160)); }
  if (pending && pending.journalPath) {
    if (!pending.recoveryRequired) {
      try { await codeBuddyFiles.recoverMigrations(() => []); }
      catch (error) { throw blocked('结算已完成迁移记录失败 ' + String(error && error.message || error).slice(0, 160)); }
    } else {
      let recovered;
      try {
        // recoverMigrations 下发给核对回调的是 {id, userId, fromUserId}，
        // 不是 journal 里的 {before, after}：按后者的形状读会 TypeError，
        // 把「按恢复后的 catalog 判定」变成一条永远失败的阻断。
        recovered = await codeBuddyFiles.recoverMigrations(records => records.map(record => {
          const row = owners.get(String(record.id));
          if (!row) return { id: record.id, status: 'not_committed' };
          if (row.userId === String(record.userId)) return { id: record.id, status: 'committed' };
          if (row.userId === String(record.fromUserId)) return { id: record.id, status: 'not_committed' };
          return { id: record.id, status: 'unknown' };
        }));
      } catch (error) {
        throw blocked('会话正文目录回滚失败 ' + String(error && error.message || error).slice(0, 160));
      }
      rolledBack = Number(recovered && recovered.recovered) || 0;
      const unknown = ((recovered && recovered.outcomes) || []).filter(item => item.status === 'unknown');
      if (unknown.length) {
        throw blocked('仍有 ' + unknown.length + ' 条会话正文目录归属未确认 恢复未完成 请稍后重试');
      }
    }
  }
  // 2) journal 已清掉（迁移曾成功落盘）的会话：正文可能整棵留在旧账号目录。
  refreshCodeBuddySessionIndex({ force: true });
  const changes = [];
  const manualRows = [];
  const manualMoves = [];
  const historyRoot = (typeof PROFILE !== 'undefined' && PROFILE && PROFILE.historyRoot)
    ? path.resolve(String(PROFILE.historyRoot)) : '';
  const canMoveDirect = historyRoot && typeof fs !== 'undefined' && typeof path !== 'undefined' && typeof crypto !== 'undefined';
  const isWithinHistoryRoot = (candidate) => {
    if (!historyRoot) return false;
    const resolved = path.resolve(String(candidate || ''));
    const relative = path.relative(historyRoot, resolved);
    return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  let skipped = invalidRows;
  for (const row of rows) {
    if (!row.id || !row.userId || !row.cwd) { skipped++; continue; }
    const dirs = codeBuddySessionDirectories(row.id);
    // 没有旧历史树目录：正文只在新版 projects/<cwd>/<id>.jsonl，与账号目录无关。
    if (!dirs.length) continue;
    // 已有一个目录就在 catalog 指定的账号下：视为已对齐，多份副本不自动合并。
    if (dirs.some(item => item.owner === row.userId)) { skipped++; continue; }
    const owner = String(dirs[0] && dirs[0].owner || '');
    // 历史目录 owner 可能不是合法账号（例如旧版 default/）：交给 commit 当 before.userId
    // 会在源路径推导/账号校验时失败，改为直接按真实目录安全搬移。
    const ownerInvalid = typeof sessionAccountAmbiguous === 'function' && owner && sessionAccountAmbiguous(owner);
    if (ownerInvalid && canMoveDirect) {
      manualRows.push({ row, dirs });
      continue;
    }
    changes.push({
      id: row.id,
      before: { id: row.id, userId: owner, cwd: row.cwd },
      after: { id: row.id, userId: row.userId, cwd: row.cwd },
    });
  }
  const rollbackManualMoves = () => {
    for (const move of manualMoves.slice().reverse()) {
      try {
        if (fs.existsSync(move.to) && !fs.existsSync(move.from)) {
          fs.mkdirSync(path.dirname(move.from), { recursive: true, mode: 0o700 });
          fs.renameSync(move.to, move.from);
        }
      } catch (_) {}
    }
  };
  let manualMoved = 0;
  try {
    for (const item of manualRows) {
      const first = item.dirs[0] || {};
      const sourceDir = path.resolve(String(first.dir || ''));
      if (!isWithinHistoryRoot(sourceDir)) continue;
      const rel = path.relative(historyRoot, sourceDir);
      if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const parts = rel.split(path.sep).filter(Boolean);
      if (parts.length < 6 || parts[1] !== 'CodeBuddyIDE') continue;
      const sourceWorkspace = parts[4];
      const targetWorkspace = crypto.createHash('md5').update(path.normalize(item.row.cwd)).digest('hex');
      let touched = false;
      for (const category of ['history', 'plan-task', 'check-point', 'file-tree']) {
        const source = path.join(historyRoot, parts[0], 'CodeBuddyIDE', parts[2], category, sourceWorkspace, item.row.id);
        const target = path.join(historyRoot, item.row.userId, 'CodeBuddyIDE', item.row.userId, category, targetWorkspace, item.row.id);
        // 构造出源/目标后再做一次 resolves + 相对路径校验，确保都在 historyRoot 内。
        if (!isWithinHistoryRoot(source) || !isWithinHistoryRoot(target)) continue;
        if (!fs.existsSync(source)) continue;
        if (fs.existsSync(target)) { touched = true; continue; }
        const stat = fs.lstatSync(source);
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        try {
          fs.renameSync(source, target);
        } catch (error) {
          if (!error || error.code !== 'EXDEV') throw error;
          fs.cpSync(source, target, { recursive: true });
          fs.rmSync(source, { recursive: true, force: true });
        }
        manualMoves.push({ from: source, to: target });
        touched = true;
      }
      if (touched) manualMoved += 1;
    }
    // catalog 已经是恢复后的归属，这里只需要搬目录 + 补回目标账号的工作区索引。
    if (changes.length) {
      await codeBuddyFiles.commit(changes, async () => ({ changed: changes.length }), {});
    }
  } catch (error) {
    rollbackManualMoves();
    throw blocked('会话正文目录搬回失败 ' + String(error && error.message || error).slice(0, 160));
  }
  // commit 对「推导出的源目录不存在」的记录会静默跳过（continue），按条数报成功
  // 等于把「恢复成功但打不开」又放回来。必须重新扫描逐条复核：每条正文都要真的
  // 落在 catalog 指定的账号目录下，否则明确失败，让用户可以重试。
  refreshCodeBuddySessionIndex({ force: true });
  const targetUidById = new Map(rows.map(row => [String(row.id), String(row.userId || '')]));
  const alignedIds = changes.map(change => change.id).concat(manualRows.map(item => item.row.id));
  const unaligned = alignedIds.filter(id =>
    !codeBuddySessionDirectories(id).some(item => item.owner === targetUidById.get(String(id))));
  if (unaligned.length) {
    rollbackManualMoves();
    throw blocked('仍有 ' + unaligned.length + ' 条会话正文目录未能搬回 恢复未完成 请稍后重试');
  }
  return { moved: changes.length + manualMoved, rolledBack, skipped };
}

// 恢复共享池备份：必须保证 WorkBuddy 已退出，避免在客户端持有数据库时覆盖文件。
// 只还原会话数据库与自动同步配置，保留当前账号列表和账号身份数据；共享池自动关闭。
async function restoreSharedPoolBackup(backupDir, options = {}) {
  if (!(PROFILE.capabilities && PROFILE.capabilities.sharedPool)) throw new Error('当前客户端不支持共享会话池');
  let release = null;
  let clientQuit = false;
  try {
    // 先取得切换锁再退出客户端：同步任务仍在跑时保持客户端运行并直接报错。
    if (typeof assertAccountSwitchIdle === 'function') release = await assertAccountSwitchIdle();
    if (options.restart === true) {
      log('[shared-pool] 恢复备份 正在退出 ' + PROFILE.name);
      await quitWorkBuddy();
      clientQuit = true;
    }
    let result;
    try {
      result = restoreSharedPoolState({
        appDataDir: DATA_DIR,
        sessionDbPath: sharedPoolSessionDbPath(),
        backupDir,
        dbFileName: sharedPoolDbFileName(),
      });
      const now = Date.now();
      mergeRestoredSharedPoolMeta(path.join(DATA_DIR, 'meta.json'), result.meta, {
        enabled: false,
        enabledAt: null,
        disabledAt: now,
        backupDir: result.dir,
        autoCopyAllDisabled: false,
        deduped: { removed: 0, kept: 0, branches: 0, freedBytes: 0, at: null },
      });
      log(`[shared-pool] 已恢复备份 ${path.basename(result.dir)} 共享池已自动关闭`);
      // 主库文件已被整体覆盖：只读连接缓存还在读替换前的数据，必须先失效，
      // 否则恢复后面板仍显示去重之前的会话。
      try { invalidateReadCache(); } catch (error) { log('[shared-pool] 恢复后失效会话读取缓存失败: ' + error.message); }
      // catalog 已整体回退：检索索引里的账号标签/正文很可能全部过期，先标记失效。
      // 所有产品都要失效；放在正文对齐之前，后面即使对齐失败也不能按旧账号返回结果。
      try { SESSION_SEARCH.invalidate('恢复共享池备份'); } catch (_) {}
      // CodeDaddy 的正文不在备份里：切号时正文目录被物理搬到了另一个账号目录下，
      // 只回滚 catalog 会让会话「恢复成功但打不开」。必须把目录搬回与 catalog 一致，
      // 搬不动就明确失败（抛出 409），绝不静默报成功。
      if (PROFILE.kind === 'codebuddy') {
        const aligned = await alignCodeBuddyRestoredBodies();
        log(`[shared-pool] ${PROFILE.appName} 会话正文目录已对齐 moved=${aligned.moved} rolledBack=${aligned.rolledBack} skipped=${aligned.skipped}`);
      }
      // 数据库覆盖成功后再把去重时搬进隔离区的消息文件搬回：备份本身不含正文，
      // 只还原数据库会让被删副本的会话行指向不存在的 .jsonl。
      // 隔离区就在备份目录内，所以「恢复哪份备份」天然决定「搬回哪一批文件」；
      // journal 里的 quarantineDir 只作为兜底（journal 完成清理后仍在的场景）。
      const quarantine = restoreSharedPoolQuarantine(result.dir);
      if (quarantine.restored || quarantine.skipped || quarantine.failed) {
        log(`[shared-pool] 隔离区文件已搬回 restored=${quarantine.restored} skipped=${quarantine.skipped} failed=${quarantine.failed}`);
      }
      // 有文件没搬回来时保留 journal：面板会继续提示「恢复备份」，用户可以重试，
      // 而不会误以为数据已经完整。
      if (quarantine.failed) {
        log('[shared-pool] 仍有 ' + quarantine.failed + ' 个隔离区文件未搬回 保留恢复状态以便重试');
      } else {
        // 数据库与正文都已恢复成功，去重 journal 不再有意义；清理后解除恢复状态。
        try { clearJournal(DATA_DIR); }
        catch (clearError) { log('[shared-pool] 清理去重 journal 失败: ' + clearError.message); }
      }
    } catch (error) {
      // 覆盖失败/回滚/ERESTOREINCOMPLETE 时磁盘上的主库可能已被改写或恢复不完整，
      // 读缓存同样不可信：再失效一次，下一次读取重新按真实文件判断。
      try { invalidateReadCache(); } catch (_) {}
      // 数据库覆盖失败时客户端已经退出；仍然拉起客户端，避免用户被留在程序关闭状态。
      if (options.restart === true && clientQuit) {
        try {
          await relaunchWorkBuddy();
          log('[shared-pool] 恢复失败后已重新启动 ' + PROFILE.name);
        } catch (relaunchError) {
          log('[shared-pool] 恢复失败且无法重新启动 ' + PROFILE.name + ': ' + relaunchError.message);
        }
      }
      throw error;
    }
    if (options.restart === true) {
      try {
        await relaunchWorkBuddy();
        log('[shared-pool] 恢复完成 已重新启动 ' + PROFILE.name);
      } catch (error) {
        log('[shared-pool] 恢复完成 但重新启动 ' + PROFILE.name + ' 失败: ' + error.message);
      }
    }
    // 数据库内容已整体回退，异步重建检索索引，避免阻塞客户端重启。
    clearSharedPoolRestoreError();
    SESSION_SEARCH.reindex()
      .then((report) => {
        if (report && report.ok === false) {
          log('[shared-pool] 恢复后检索索引未重建 ' + (report.state || 'unknown') +
            ' 将在下次定时校正时重试 期间搜索结果可能为空');
        }
      })
      .catch((error) => log('[shared-pool] 恢复后重建检索索引失败: ' + error.message));
    return Object.assign({ settings: readSharedSessionPool(DATA_DIR) }, result);
  } finally {
    if (release) { try { release(); } catch (_) {} }
  }
}

async function refreshCopiedSessionList(job) {
  if (job) await syncSessionPins(job.sourceUid, job.targetUid);
  if (!job || !(job.copied || job.partial || job.conflicts || job.openSessionId)) return false;
  return refreshWorkBuddySessionList(job.targetUid, 'sessions-auto-copy');
}

function publicAutoCopyJob(job) {
  if (!job) return null;
  const copiedBytes = typeof job.copiedBytes === 'number' && Number.isFinite(job.copiedBytes) ? Math.max(0, job.copiedBytes) : null;
  const elapsedMs = job.copyStartedAt == null ? 0 : Math.max(0, (job.finishedAt == null ? Date.now() : job.finishedAt) - job.copyStartedAt);
  return {
    id: job.id,
    status: job.status,
    total: job.total,
    processed: job.processed,
    copied: job.copied,
    copiedBytes,
    processedBytes: typeof job.processedBytes === 'number' ? Math.max(0, job.processedBytes) : null,
    totalBytes: typeof job.totalBytes === 'number' && Number.isFinite(job.totalBytes) ? Math.max(0, job.totalBytes) : null,
    averageBytesPerSecond: copiedBytes == null || !elapsedMs ? null : Math.round(copiedBytes * 1000 / elapsedMs),
    skipped: job.skipped,
    partial: job.partial,
    failed: job.failed,
    failedItems: job.failedItems,
    warning: job.warning || '',
    conflicts: job.conflicts,
    details: Array.isArray(job.details) ? job.details.slice(0, 500) : [],
    taskFailed: job.status === 'error',
    error: job.error,
    sourceUid: job.sourceUid,
    targetUid: job.targetUid,
    openSessionId: job.openSessionTargetId || '',
    sourceName: job.sourceName,
    targetName: job.targetName,
    currentLabel: job.currentLabel,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function activeAutoCopyJob(targetUid = '') {
  const wantedTarget = String(targetUid || '').trim();
  const jobs = Array.from(autoCopyJobs.values());
  const active = jobs
    .filter((job) => !wantedTarget || String(job.targetUid || '') === wantedTarget)
    .filter((job) => job.status === 'running' || job.status === 'queued')
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'running' ? -1 : 1;
      return Number(a.startedAt || 0) - Number(b.startedAt || 0);
    })[0];
  if (active) return active;
  const recent = jobs
    .filter((job) => !wantedTarget || String(job.targetUid || '') === wantedTarget)
    .filter((job) => job.finishedAt && Date.now() - job.finishedAt < 15000)
    .sort((a, b) => Number(b.finishedAt || 0) - Number(a.finishedAt || 0))[0];
  return recent || null;
}

const MAX_SESSION_ID_LENGTH = 200;

function isValidSessionId(id) {
  if (typeof id !== 'string' || !id || id.length > MAX_SESSION_ID_LENGTH) return false;
  if (id === '.' || id === '..' || /[\\/\x00-\x1f\x7f]/.test(id)) return false;
  if (/^[ .]|[ .]$/.test(id) || /[<>:"|?*]/.test(id)) return false;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) return false;
  if (/^[A-Za-z]:/.test(id) || path.posix.isAbsolute(id) || path.win32.isAbsolute(id)) return false;
  return true;
}

function matchedSessionIds(requestedIds, rows) {
  const selected = new Set((rows || []).map((row) => String(row && row.id || '')));
  return Array.from(new Set(requestedIds)).filter((id) => selected.has(id));
}

function resolveManagedSessionTarget(parent, leaf) {
  if (typeof leaf !== 'string' || !leaf || leaf === '.' || leaf === '..' || /[\\/\x00]/.test(leaf)) {
    throw new Error('无效的会话文件目标');
  }
  const managedParent = path.resolve(parent);
  const target = path.resolve(managedParent, leaf);
  const relative = path.relative(managedParent, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('会话文件目标不在 managed parent 内');
  }
  return target;
}

function isManagedDirectoryNoFollow(wbHome, directory) {
  const root = path.resolve(wbHome);
  const target = path.resolve(directory);
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('managed directory escaped the WorkBuddy data root');
  }
  let current = root;
  // 数据根本身允许是 Windows junction/符号链接（用户把 .workbuddy 挂到别的盘），
  // 只对根以下的每一级目录拒绝链接，和 deleteSessionFiles 的约定保持一致。
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (error && error.code === 'ENOENT') return false;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('managed directory contains a symbolic link or non-directory: ' + current);
    }
  }
  return true;
}

// app/sessions.json 是共享窗口缓存，只移除所选会话的条目，不删除整个文件或 app 目录。
function removeSessionAppCache(wbHome, id) {
  const appDir = path.join(wbHome, 'app');
  if (!isManagedDirectoryNoFollow(wbHome, appDir)) return false;
  const file = resolveManagedSessionTarget(appDir, 'sessions.json');
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('会话缓存必须是普通文件');
  const original = fs.readFileSync(file, 'utf8');
  let data;
  try { data = JSON.parse(original); }
  catch (_) { throw new Error('会话缓存无法解析 请稍后重试'); }
  const entries = Array.isArray(data) ? data : data && data.sessions;
  if (!Array.isArray(entries)) throw new Error('会话缓存格式不受支持 未改写缓存');
  const kept = entries.filter((entry) => !entry || entry.conversationId !== id);
  if (kept.length === entries.length) return false;
  const next = Array.isArray(data) ? kept : Object.assign({}, data, { sessions: kept });
  const tempDir = fs.mkdtempSync(path.join(appDir, '.wbs-session-cache-'));
  try {
    const temp = path.join(tempDir, 'sessions.json');
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: stat.mode & 0o777, flag: 'wx' });
    // 官方进程若已改写缓存，保留最新文件和 DB 重试锚点，不能覆盖它的新内容。
    if (fs.lstatSync(file).isSymbolicLink() || fs.readFileSync(file, 'utf8') !== original) {
      throw new Error('会话缓存已变化 请重试删除');
    }
    fs.renameSync(temp, file);
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  }
  return true;
}

// 真实删除会话的消息文件：projects/<项目>/<id>.jsonl + <id>/、workspace/sessions/<id>/、
// tasks/<id>/、file-history/<id>/、artifact-index/<id>.json（全部按会话 id 精确删除，不可恢复）
function deleteSessionFiles(wbHome, id, options = {}) {
  if (codeBuddyFiles) return codeBuddyFiles.remove(id);
  if (!isValidSessionId(id)) throw new Error('无效的会话 ID');
  // 配置的数据根允许是 Windows junction；仅解析这一层，内部 managed parent 仍逐级拒绝链接。
  try { wbHome = fs.realpathSync(wbHome); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let removed = removeSessionAppCache(wbHome, id) ? 1 : 0;
  const delOne = (parent, leaf) => {
    let target;
    try {
      if (!isManagedDirectoryNoFollow(wbHome, parent)) return false;
      target = resolveManagedSessionTarget(parent, leaf);
      const targetStat = fs.lstatSync(target);
      if (targetStat.isSymbolicLink()) fs.unlinkSync(target);
      else fs.rmSync(target, { recursive: true, force: true });
      return true;
    } catch (e) {
      if (e && e.code === 'ENOENT') return false;
      // 客户端备份/索引服务会短暂锁住会话文件；整轮删除不能因此回滚到「永远删不掉」。
      // 跳过这一项并把会话 id 交给延迟清理队列，其它错误照旧向上抛由调用方回滚。
      if (e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES')) {
        const info = { id, path: String(target || parent || ''), code: e.code, message: String(e && e.message || e) };
        log('[sessions-delete] 跳过被占用文件 ' + info.path + ': ' + info.message);
        if (typeof options.onSkip === 'function') {
          try { options.onSkip(info); } catch (_) {}
        } else if (options.deferCleanup !== false) {
          queueSessionDeleteCleanup(id, 'delete-file');
        }
        return false;
      }
      log('[sessions-delete] 删除文件失败 ' + (target || parent) + ': ' + e.message);
      throw e;
    }
  };
  // 1) projects/<项目hash>/<id>.jsonl 与 <id>/ 目录（消息正文核心）
  const projDir = path.join(wbHome, 'projects');
  try {
    if (isManagedDirectoryNoFollow(wbHome, projDir)) {
      const projs = fs.readdirSync(projDir, { withFileTypes: true });
      for (const entry of projs) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const pjPath = resolveManagedSessionTarget(projDir, entry.name);
        const projectStat = fs.lstatSync(pjPath);
        if (!projectStat.isDirectory() || projectStat.isSymbolicLink()) continue;
        if (delOne(pjPath, id + '.jsonl')) removed++;
        if (delOne(pjPath, id)) removed++;
      }
    }
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  // 2) workspace/sessions/<id>/
  if (delOne(path.join(wbHome, 'workspace', 'sessions'), id)) removed++;
  // 3) tasks/<id>/
  if (delOne(path.join(wbHome, 'tasks'), id)) removed++;
  // 4) file-history/<id>/
  if (delOne(path.join(wbHome, 'file-history'), id)) removed++;
  // 5) artifact-index/<id>.json
  if (delOne(path.join(wbHome, 'artifact-index'), id + '.json')) removed++;
  if (removed) log('[sessions-delete] 已删除消息文件 ' + id + ' ' + removed + ' 项');
  return removed;
}

function json(res, code, obj) {
  // 异步路由的成功/失败分支可能在响应已结束后再次进入 catch；响应只能写一次。
  if (res.writableEnded || res.destroyed) return false;
  if (res.headersSent) {
    try { res.end(); } catch (_) {}
    return false;
  }
  if (res.__wbsInvalidJsonBody) {
    code = 400;
    obj = { ok: false, error: '请求体不是合法的 JSON' };
  }
  const body = JSON.stringify(obj);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  };
  // 只回显经过来源校验的 Origin；绝不再使用 *，避免恶意网页读取账号/会话响应。
  // Origin: null 永远不回写 ACAO：null 来源本身不可信，回显会让 sandbox iframe /
  // file:// 页面拿到跨源读取能力。
  if (res.__wbsCorsOrigin && res.__wbsCorsOrigin !== 'null') {
    headers['Access-Control-Allow-Origin'] = res.__wbsCorsOrigin;
    headers.Vary = 'Origin';
  }
  res.writeHead(code, headers);
  res.end(body);
}

const PUBLIC_API_PATHS = new Set([
  '/api/status',
  '/api/about',
  '/api/about/',
  '/api/update-check',
  '/api/update-status',
  '/api/cli/challenge',
]);

// 当前产品的官方网页来源：与 isTrustedInjectionUrl/injectionTargetConfig 的域名单一致，
// 只放行本产品自己的根域（含子域）。之前四类域全部放行，任何产品页面都能读其他产品的
// 本地 API；收敛后跨产品来源一律拒绝。
const PRODUCT_ORIGIN_DOMAINS = {
  'workbuddy-cn': ['workbuddy.cn'],
  'workbuddy-ai': ['workbuddy.ai'],
  'codebuddy-cn': ['codebuddy.cn'],
  'codebuddy-intl': ['codebuddy.ai'],
};

function isAllowedApiOrigin(origin) {
  if (!origin) return true; // 本地 CLI/启动器请求没有 Origin
  if (origin === 'null') return true; // Electron file:// renderer / CodeDaddy IDE 工作台
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = String(u.hostname || '').toLowerCase();
    // WorkBuddy 的 renderer 可能是官方网页来源，也可能是 loopback DevTools 页面。
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    if (loopback) return true;
    if (PROFILE.customTarget) return !!PROFILE.apiHost && u.origin === PROFILE.apiHost;
    return (PRODUCT_ORIGIN_DOMAINS[PROFILE.id] || [])
      .some(domain => host === domain || host.endsWith('.' + domain));
  } catch (_) {
    return false;
  }
}

function hasApiToken(req) {
  const supplied = String(req.headers['x-workdaddy-token'] || '');
  const expected = Buffer.from(API_TOKEN, 'utf8');
  const actual = Buffer.from(supplied, 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function isApiRequestAuthorized(req, p) {
  const origin = String(req.headers.origin || '');
  if (origin && !isAllowedApiOrigin(origin)) return false;
  // Origin: null 来自 sandbox iframe / file:// 页面，浏览器不会给 null 来源回写
  // ACAO，这里再叠一层凭证要求：null 来源必须带当前 profile 的 token 才放行。
  if (origin === 'null') return hasApiToken(req);
  if (PUBLIC_API_PATHS.has(p)) return true;
  return hasApiToken(req);
}

// 公开路径（免 token）的固定窗口限流：本机任意进程都能高频打 /api/about
// （同步读 Info.plist）与 /api/update-check（发起外网请求）。按 IP + 路径计数，
// 过期窗口只在请求线程内惰性清理，不额外持有定时器；带 token 的面板请求不受影响。
const PUBLIC_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const PUBLIC_RATE_LIMIT_MAX = 120;
const PUBLIC_RATE_LIMIT_MAX_KEYS = 256;
const publicRateLimitBuckets = new Map(); // `${ip}\n${path}` -> { windowStart, count }

function publicRateLimitRetryAfter(req, p) {
  const ip = String((req.socket && req.socket.remoteAddress) || '');
  const key = ip + '\n' + p;
  const now = Date.now();
  if (publicRateLimitBuckets.size > PUBLIC_RATE_LIMIT_MAX_KEYS) {
    for (const [entryKey, entry] of publicRateLimitBuckets) {
      if (now - entry.windowStart >= PUBLIC_RATE_LIMIT_WINDOW_MS) publicRateLimitBuckets.delete(entryKey);
    }
  }
  let bucket = publicRateLimitBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= PUBLIC_RATE_LIMIT_WINDOW_MS) {
    bucket = { windowStart: now, count: 0 };
    publicRateLimitBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count <= PUBLIC_RATE_LIMIT_MAX) return 0;
  return Math.max(1, Math.ceil((bucket.windowStart + PUBLIC_RATE_LIMIT_WINDOW_MS - now) / 1000));
}

const MAX_READ_BODY_BYTES = 1024 * 1024 * 1024;
const MAX_API_BODY_BYTES = 8 * 1024 * 1024;
const WALLPAPER_BODY_BYTES = 16 * 1024 * 1024;
// 按真实路由分别设定上限：会话导入 1GB（与 session-transfer.js 的手动上限一致）、
// 自定义壁纸 16MB（10MB 图片 base64 膨胀的余量），其余 API 一律 8MB。
// 只按完整路径匹配，避免任意 /api/* 把大上限带进来；不存在的备份路由不再占位。
const LARGE_BODY_PATHS = new Map([
  ['/api/sessions/import', MAX_READ_BODY_BYTES],
  ['/api/custom-wallpapers', WALLPAPER_BODY_BYTES],
]);
function bodyLimitForPath(p) {
  const pathname = String(p || '');
  const limit = LARGE_BODY_PATHS.get(pathname);
  return limit || MAX_API_BODY_BYTES;
}
function invalidJsonBodyError() {
  const error = new Error('请求体不是合法的 JSON');
  error.statusCode = 400;
  return error;
}
function bodyTooLargeError(req) {
  const error = new Error(oversizedBodyErrorText(req));
  error.statusCode = 413;
  return error;
}
// 旧版 JSON 备份仍走 readBody 的 256MB 上限，超限时要给出可执行的下一步；
// 新版 .wds 走二进制分片上传，不经过这里。
function oversizedBodyErrorText(req) {
  const raw = String((req && req.url) || '');
  const cut = raw.indexOf('?');
  const pathname = cut >= 0 ? raw.slice(0, cut) : raw;
  if (pathname === '/api/sessions/import') return '旧版 JSON 备份不能超过 1 GB 请用当前版本重新导出为 .wds 备份';
  return '请求体过大';
}
// 413 必须尽量把 JSON 响应写完再断开：直接 destroy 会让客户端只看到 ECONNRESET，
// 拿不到可诊断的错误。先写响应，等 finish/close 后再停收流。
function rejectOversizedBody(req, res) {
  const response = res || (req && req.__wbsRes);
  const destroy = () => { try { if (req) req.destroy(); } catch (_) {} };
  if (!response || response.writableEnded || response.destroyed) {
    setImmediate(destroy);
    return;
  }
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    setImmediate(destroy);
  };
  // 真实响应以 finish/close 为「写完」信号；假响应（单测）没有事件系统，直接放行。
  const hasEvents = typeof response.once === 'function';
  if (hasEvents) {
    response.once('finish', finish);
    response.once('close', finish);
  }
  json(response, 413, { ok: false, error: oversizedBodyErrorText(req) });
  if (!hasEvents) finish();
}
// 上限由 handleApi 按路径写入 req.__wbsBodyLimit；默认 8MB。上限按实际累计字节判断，
// 不信任 content-length，因此没有 content-length 的 chunked 请求同样会在超限时被拦下。
