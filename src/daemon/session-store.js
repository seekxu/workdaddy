/* ================= 本地 Web 服务 ================= */


// ===== SESSIONS_API_MARK：会话管理（读 WorkBuddy workbuddy.db）=====
// 运行期间宿主数据目录仍可能被迁移：每次访问会话库时解析路径，缺失超过 30 秒
// 才重新做一次有界探测，避免高频轮询反复扫描目录。
let lastSessionDbProbeAt = 0;
function resolveSessionDbPath() {
  if (PROFILE.kind !== 'workbuddy') return PROFILE.sessionDb;
  try {
    if (fs.statSync(PROFILE.sessionDb).isFile()) return PROFILE.sessionDb;
  } catch (_) {}
  const now = Date.now();
  if (now - lastSessionDbProbeAt < 30000) return PROFILE.sessionDb;
  lastSessionDbProbeAt = now;
  const detected = detectWorkBuddyDataRoot(PROFILE);
  if (detected && detected !== PROFILE.dataRoot) {
    // 只修会话库路径，不动 dataRoot/modelsFile，避免污染共享的 PROFILES 配置。
    // 路径一变，旧路径的只读连接就不能再复用（否则会拿着上一个库的句柄读新数据）。
    const previousDbPath = PROFILE.sessionDb;
    PROFILE.sessionDb = path.join(detected, 'workbuddy.db');
    log('[sessions] 会话库位于数据目录的嵌套位置 已切换: ' + PROFILE.sessionDb);
    try {
      invalidateReadCache(previousDbPath);
      invalidateReadCache(PROFILE.sessionDb);
    } catch (_) {}
  }
  return PROFILE.sessionDb;
}
const SESSION_DB = createSessionDb({ dbPath: resolveSessionDbPath });
// 官方定时任务不一定在会话库里：CodeBuddy 把它放在用户数据目录的
// automations/automations.db，会话库只有会话表。按产品取库，读不到就由引擎报不支持。
const AUTOMATIONS_DB = createSessionDb({
  dbPath: () => String(PROFILE.automationsDb || resolveSessionDbPath()),
  // CodeBuddy 的 automations.db 是第三方客户端自己的库：长期持有只读连接会锁住
  // 用户文件（Windows 上连临时目录都删不掉）。这里按次开关连接，不进复用缓存。
  cacheReadConnections: false,
});
const officialAutomationSyncEngine = createOfficialAutomationSync({
  dataDir: DATA_DIR,
  db: AUTOMATIONS_DB,
  getAccountUids: () => listAccounts(DATA_DIR).map(account => assertSessionAccountIdentity(account.uid)),
  // 执行范围可能随面板设置随时变化；每次同步重新读，不缓存启动时的值。
  getScope: () => automationSyncScope(),
  // 对齐/补跑都会写宿主的 next_run_at，用户看不到这些写入；统一落到 daemon 日志。
  log: (message) => log('[official-automations] ' + message),
});
// CodeDaddy 每次新开对话都会在临时目录建一条 Pending 记录：标题为空、正文 0 字节，
// 官方 Agents 页看不到它。面板照单读出就会把每次草稿都列成一个空空间，用户看到的是
// 一堆「（无标题）空会话」。只有「Pending + 无标题 + 两处正文落点都是 0 字节」才隐藏，
// 一旦写了字并落盘，下个轮询立刻重新出现。体积读不出来时 fail open，宁可多显示。
async function hideCodeBuddyDraftSessions(items, parsed) {
  if (!PROFILE.capabilities || !PROFILE.capabilities.hideEmptyDraftSessions) return items;
  const drafts = items.filter(item => {
    const value = parsed.get(item);
    if (!value || !value.conversationId) return false;
    if (String(value.title || '').trim() || String(value.customTitle || '').trim()) return false;
    return String(value.status || '') === 'Pending';
  });
  if (!drafts.length) return items;
  let sizes;
  try { sizes = await codeBuddyFiles.sessionSizes(drafts.map(item => String(parsed.get(item).conversationId))); }
  catch (error) {
    log('[codebuddy-sessions] 空草稿会话体积读取失败 本次不隐藏: ' + (error && error.message));
    return items;
  }
  const hidden = new Set();
  for (const item of drafts) {
    if (sizes.get(String(parsed.get(item).conversationId)) === 0) hidden.add(item);
  }
  if (!hidden.size) return items;
  log('[codebuddy-sessions] 跳过 ' + hidden.size + ' 条空草稿会话');
  return items.filter(item => !hidden.has(item));
}
const CODEBUDDY_SESSIONS = PROFILE.kind === 'codebuddy' ? createCodeBuddySessionStore({
  readItems: async () => {
    const items=await codeBuddyNative.sessionItems();
    // 单条记录坏 JSON（原生服务返回半截/乱码）不应让整张会话表读不出来：
    // 跳过并计数，只有整体读取本身失败才上抛。
    let skipped = 0;
    const parsed = new Map();
    for(const item of items) {
      try {
        const r=JSON.parse(item.value);
        parsed.set(item, r);
        if(r.userId && r.cwd)codeBuddyFiles.register({id:r.conversationId,user_id:r.userId,cwd:r.cwd});
      } catch (error) {
        skipped++;
        log('[codebuddy-sessions] 跳过无法解析的会话记录: ' + String((item && item.id) || '') + ' (' + (error && error.message) + ')');
      }
    }
    if (skipped) log('[codebuddy-sessions] 本次读取共跳过 ' + skipped + ' 条坏记录');
    return hideCodeBuddyDraftSessions(items, parsed);
  },
  writeChanges: async changes => {
    await assertSessionSyncIdle(changes.map(change=>change.id));
    return codeBuddyFiles.commit(changes, () => codeBuddyNative.writeSessions(changes), {
      // 原生服务在写入后掉线时，靠真实归属核对提交结果；否则一条已提交的
      // 迁移会被误判为未知，journal 永久阻塞后续切回账号。
      reconcile: async records => {
        const outcomes = await codeBuddyNative.reconcileMigrations(records.map(record => ({
          id: record.id,
          userId: record.after && record.after.userId,
          fromUserId: record.before && record.before.userId,
        })));
        log('[shared-pool] 归属核对: ' + JSON.stringify((outcomes || []).map(item => ({
          id: String(item.id || '').slice(0, 8),
          status: item.status,
          reason: item.reason || '',
        }))));
        return outcomes;
      },
    });
  },
}) : null;

let sessionAccountResolverCache = null;
function sessionAccountResolver() {
  let fingerprint = '';
  for (const file of [path.join(DATA_DIR, 'accounts'), path.join(DATA_DIR, 'meta.json')]) {
    try { const stat = fs.statSync(file); fingerprint += stat.mtimeMs + ':' + stat.ctimeMs + ':' + stat.size + ';'; } catch (_) { fingerprint += '-;'; }
  }
  if (!sessionAccountResolverCache || sessionAccountResolverCache.fingerprint !== fingerprint) {
    const accounts = listAccounts(DATA_DIR);
    // Deleting a backup cannot make an already ambiguous official UID safe.
    for (const [rawUid, ids] of Object.entries(knownAccountIdentities(DATA_DIR))) {
      if (Array.isArray(ids)) ids.forEach(uid => accounts.push({ uid, rawUid }));
    }
    sessionAccountResolverCache = { fingerprint, resolver: createSessionAccountResolver(accounts) };
  }
  return sessionAccountResolverCache.resolver;
}
function assertSessionAccountIdentity(uid) {
  return sessionAccountResolver().assertUnambiguous(uid);
}
function sessionAccountAmbiguous(uid) {
  try { assertSessionAccountIdentity(uid); return false; } catch (_) { return true; }
}
function sessionDatabaseParams(sql, params) {
  const mapped = params.slice();
  // Match owner parameters only. Titles, cwd, session ids, etc. are never aliases.
  for (const match of sql.matchAll(/\buser_id\s*=\s*\?/gi)) {
    const at = parameterCount(sql.slice(0, match.index));
    mapped[at] = assertSessionAccountIdentity(params[at]);
  }
  const insert = sql.match(/INSERT\s+INTO\s+sessions\s*\(([^)]+)\)\s*VALUES\s*\(/i);
  if (insert) {
    const at = insert[1].split(',').map(column => column.trim()).indexOf('user_id');
    if (at >= 0) mapped[at] = assertSessionAccountIdentity(params[at]);
  }
  return mapped;
}

// 侧边栏分组映射包含全部会话 id/cwd 与标题，前端每 30 秒轮询一次；多开窗口时
// 会重复扫描同一份数据并重复序列化。短 TTL 缓存 + 会话写入即失效，既保证切换
// 账号/改名后立刻可见，又避免空闲时反复查询。
const SIDEBAR_MAPS_CACHE_MS = 15 * 1000;
// 官方空间索引：数据库被临时占用 / 账号身份暂时无法确认时保留最近一次可用值，
// 最多 5 分钟。立刻退化成空索引会让所有分组标题跳回目录名、空分组整批消失，
// 15 秒后又跳回来，用户看到的是面板在闪。
const SPACE_INDEX_STALE_MAX_MS = 5 * 60 * 1000;
let spaceIndexCache = { at: 0, value: null };
let spaceIndexStaleSince = 0;
let sessionSpaceColumnCache = null;
let sidebarMapsCache = null;
function invalidateSidebarMapsCache() { sidebarMapsCache = null; }
// spaces 表被改写（合并重复工作区、账号归属迁移）后空间 id / user_id / 排序 /
// 关联目录都会变，任何按旧索引下发的 spaces 都会是错的（例如当前账号的组被
// 滤掉）。写入事务成功后必须显式作废，不能等 15 秒 TTL。
function invalidateSpaceIndexCache() { spaceIndexCache = { at: 0, value: null }; spaceIndexStaleSince = 0; }
const sessionColumnCache = new Map();
// 老库缺少新增列时 SELECT 必须跳过它，否则整条列表查询会报错。探测结果缓存；
// 库被占用时不要缓存失败结果，下一次刷新还要能探测到。
async function sessionHasColumn(name) {
  const key = String(name || '');
  if (!key) return false;
  if (sessionColumnCache.has(key)) return sessionColumnCache.get(key);
  try {
    const columns = await sqliteQuery('PRAGMA table_info(sessions);');
    const has = columns.some((column) => String((column && column.name) || '') === key);
    sessionColumnCache.set(key, has);
    return has;
  } catch (_) {
    return false;
  }
}
// 官方首页任务卡在用户点击之前会先建一条占位会话：没有标题、没有正文、带
// conversationTags.wbHomeTaskPrewarm 标签。官方自己在回收它们（本机 19 条里 14 条
// 已被软删），剩下的会显示成「（无标题）0 B」，让组头计数虚高、批量全选选中空
// 记录，所以列表不显示这类空记录。
// 判据必须四重同时成立：标题与自定义标题都空、体积确认是 0、已过 24 小时宽限期、
// 带官方预热标签。任何一条不满足都保留。宁可多显示一条空记录，也不能把用户真正
// 的会话藏起来，所以体积未知（null）与读不出标签一律保留。
const PREWARM_DRAFT_GRACE_MS = 24 * 60 * 60 * 1000;
let lastPrewarmDroppedCount = -1;
// 标签解析单独抽出：同步计划侧拿不到体积，只能用「标签 + 空标题」判断占位会话，
// 列表侧再加体积与宽限期。
function hasPrewarmTag(row) {
  if (!row) return false;
  let settings = row.session_settings;
  if (typeof settings === 'string') {
    try { settings = JSON.parse(settings); } catch (_) { return false; }
  }
  const tags = settings && settings.conversationTags;
  if (!tags || typeof tags !== 'object') return false;
  return String(tags.wbHomeTaskPrewarm || '') === '1';
}
function isPrewarmPlaceholderRow(row) {
  if (!row) return false;
  if (String(row.title || '').trim() || String(row.custom_title || '').trim()) return false;
  return hasPrewarmTag(row);
}
function isPrewarmedEmptyDraft(row, bytes, now = Date.now()) {
  if (!row) return false;
  if (String(row.title || '').trim() || String(row.custom_title || '').trim()) return false;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes !== 0) return false;
  const stamp = Number(row.last_activity_at ?? row.updated_at ?? row.created_at);
  if (!Number.isSafeInteger(stamp) || stamp <= 0) return false;
  // 宽限期：刚新开、正在打字、标题还没生成的会话不能被藏掉。
  if (now - stamp < PREWARM_DRAFT_GRACE_MS) return false;
  return hasPrewarmTag(row);
}

function sqliteRun(sql, params = []) {
  const result = (CODEBUDDY_SESSIONS || SESSION_DB).run(sql, sessionDatabaseParams(sql, params));
  // 写操作可能改动 sessions/spaces；不要等 TTL 到期才让面板看到新数据。
  invalidateSidebarMapsCache();
  return result;
}
// 把一组写语句放进同一个 BEGIN IMMEDIATE 事务。与 sqliteRun 不同，transaction()
// 不会经过 sessionDatabaseParams()，所以这里逐条补上身份校验，否则 user_id 参数
// 会绕过账号归属校验。
//
// 后端必须与 sqliteRun / sqliteQuery 保持一致：两个 profile 下写操作分别落到
// WorkBuddy 的 SQLite 和 CodeBuddy 存储，混用会让「读到的行」和「写入的库」不是
// 同一个。CodeBuddy 存储没有事务实现，退化成逐条写入（与改造前行为一致）。
function sqliteTransaction(statements) {
  const store = CODEBUDDY_SESSIONS || SESSION_DB;
  const prepared = (Array.isArray(statements) ? statements : []).map((statement) => ({
    sql: statement.sql,
    params: sessionDatabaseParams(statement.sql, statement.params || []),
  }));
  if (!prepared.length) return Promise.resolve([]);
  invalidateSidebarMapsCache();
  if (typeof store.transaction === 'function') return store.transaction(prepared);
  return prepared.reduce(
    (chain, statement) => chain.then(() => store.run(statement.sql, statement.params)),
    Promise.resolve([])
  );
}
function sqlParamAt(textSql, params, questionIndex) {
  return params[parameterCount(textSql.slice(0, questionIndex + 1)) - 1];
}
async function sqliteQuery(sql, params = []) {
  const expectedParams = parameterCount(sql);
  if (expectedParams !== params.length) throw new Error(`sqlite 参数数量不匹配: SQL 需要 ${expectedParams} 个 实际收到 ${params.length} 个`);
  const rows = await (CODEBUDDY_SESSIONS || SESSION_DB).all(sql, sessionDatabaseParams(sql, params));
  // 一次查询共享同一份身份快照，避免每行重复 stat 账号目录与 meta.json。
  const resolver = sessionAccountResolver();
  rows.forEach(row => { if (row.user_id) resolver.assertUnambiguous(row.user_id); });
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key === 'user_id' ? resolver.identity(value == null ? '' : String(value).trim()) : value == null ? '' : String(value).trim()])));
}

// 会话体积缓存：内存 + 落盘。可见会话 10 分钟内复用，历史会话最多复用 24 小时，
// 这样 daemon 重启后首次打开会话面板也不需要递归扫描全部历史会话文件。
const SESSION_SIZE_CACHE_FILE = path.join(DATA_DIR, 'session-sizes-cache.json');
const SESSION_SIZE_VISIBLE_TTL = 10 * 60 * 1000;
const SESSION_SIZE_PERSISTED_TTL = 24 * 60 * 60 * 1000;
const SESSION_SIZE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
let sessionSizeCache = { loaded: false, sizes: new Map() };
let sessionSizeSaveTimer = null;
let sessionSizeSaveInFlight = false;
let sessionSizeSavePending = false;
function loadSessionSizeCache() {
  if (sessionSizeCache.loaded) return;
  sessionSizeCache.loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_SIZE_CACHE_FILE, 'utf8'));
    if (!raw || raw.version !== 1 || !raw.sizes || typeof raw.sizes !== 'object') return;
    for (const [id, entry] of Object.entries(raw.sizes)) {
      if (typeof id !== 'string' || !id || !entry || typeof entry !== 'object') continue;
      const bytes = entry.bytes === null ? null : Number(entry.bytes);
      const at = Number(entry.at);
      if (!Number.isFinite(at)) continue;
      if (bytes !== null && (!Number.isFinite(bytes) || bytes < 0)) continue;
      sessionSizeCache.sizes.set(id, { bytes, at });
    }
  } catch (_) { /* 缺失或损坏的缓存直接丢弃 */ }
}
function pruneSessionSizeCache(now) {
  for (const [id, entry] of sessionSizeCache.sizes) {
    if (!entry || now - Number(entry.at || 0) > SESSION_SIZE_MAX_AGE) sessionSizeCache.sizes.delete(id);
  }
}
function saveSessionSizeCache() {
  if (sessionSizeSaveInFlight) { sessionSizeSavePending = true; return; }
  sessionSizeSaveInFlight = true;
  const payload = { version: 1, updatedAt: Date.now(), sizes: Object.fromEntries(sessionSizeCache.sizes) };
  const tmp = SESSION_SIZE_CACHE_FILE + '.tmp-' + process.pid;
  fs.promises.mkdir(DATA_DIR, { recursive: true })
    .then(() => fs.promises.writeFile(tmp, JSON.stringify(payload), { mode: 0o600 }))
    .then(() => fs.promises.rename(tmp, SESSION_SIZE_CACHE_FILE))
    .catch(() => {})
    .finally(() => {
      sessionSizeSaveInFlight = false;
      if (sessionSizeSavePending) {
        sessionSizeSavePending = false;
        saveSessionSizeCache();
      }
    });
}
function scheduleSessionSizeCacheSave() {
  if (sessionSizeSaveTimer) return;
  sessionSizeSaveTimer = setTimeout(() => {
    sessionSizeSaveTimer = null;
    saveSessionSizeCache();
  }, 2000);
  sessionSizeSaveTimer.unref && sessionSizeSaveTimer.unref();
}
function invalidateSessionSize(id) {
  const key = String(id == null ? '' : id).trim();
  if (!key) return;
  loadSessionSizeCache();
  if (!sessionSizeCache.sizes.delete(key)) return;
  scheduleSessionSizeCacheSave();
}
function invalidateAllSessionSizes() {
  loadSessionSizeCache();
  if (!sessionSizeCache.sizes.size) return;
  sessionSizeCache.sizes.clear();
  scheduleSessionSizeCacheSave();
}
async function readSessionSizesCached(ids, options = {}) {
  loadSessionSizeCache();
  const wanted = [...new Set(ids.map((id) => String(id)))];
  const now = Date.now();
  const visible = options.visible instanceof Set ? options.visible : null;
  const activityById = options.activityById instanceof Map ? options.activityById : null;
  const missing = [];
  for (const id of wanted) {
    const entry = sessionSizeCache.sizes.get(id);
    const ttl = visible && visible.has(id) ? SESSION_SIZE_VISIBLE_TTL : SESSION_SIZE_PERSISTED_TTL;
    // 会话在缓存之后有新活动时强制重算，避免历史会话体积长期偏小。
    const activeAfterCache = entry && activityById && Number(activityById.get(id) || 0) > Number(entry.at || 0);
    if (!entry || now - Number(entry.at || 0) > ttl || activeAfterCache) missing.push(id);
  }
  if (missing.length) {
    const computed = await sessionSync.readSessionSizes(path.dirname(resolveSessionDbPath()), missing);
    for (const [id, bytes] of computed) {
      const key = String(id);
      sessionSizeCache.sizes.set(key, {
        bytes: typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : null,
        at: now,
      });
    }
    pruneSessionSizeCache(now);
    scheduleSessionSizeCacheSave();
  }
  return new Map(wanted.map((id) => {
    const entry = sessionSizeCache.sizes.get(id);
    return [id, entry && typeof entry.bytes === 'number' ? entry.bytes : null];
  }));
}

// WorkBuddy 将会话正文保存在 ~/.workbuddy*/projects 等系统目录，同时在 sessions.cwd
// 保存该会话所属的工作目录。cwd 被用户移动/清理后，官方会话页仍能列出记录，但打开时
// 会报“工作目录可能已被重命名或删除”。仅凭数据库记录创建目录过于宽松，因此这里要求
// 会话载荷确实存在，并逐级拒绝符号链接/普通文件后再创建缺失目录。
function sessionPayloadExists(wbHome, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id || !/^[0-9a-f-]{16,}$/i.test(id)) return false;
  const projects = path.join(wbHome, 'projects');
  try {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (fs.existsSync(path.join(projects, entry.name, id + '.jsonl')) ||
          fs.existsSync(path.join(projects, entry.name, id))) return true;
    }
  } catch (_) {}
  return [
    path.join(wbHome, 'workspace', 'sessions', id),
    path.join(wbHome, 'tasks', id),
    path.join(wbHome, 'file-history', id),
    path.join(wbHome, 'artifact-index', id + '.json'),
  ].some((target) => fs.existsSync(target));
}

function createDirectoryNoFollow(directory) {
  const target = path.resolve(String(directory || ''));
  if (!path.isAbsolute(target)) throw new Error('cwd 不是绝对路径');
  const parsed = path.parse(target);
  if (!parsed.root || target === parsed.root) throw new Error('拒绝在文件系统根目录创建会话空间');
  let current = parsed.root;
  for (const part of path.relative(parsed.root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('cwd 路径包含符号链接或普通文件');
    } catch (error) {
      if (error && error.code === 'ENOENT') fs.mkdirSync(current);
      else throw error;
    }
  }
}

let sessionCwdRepairInFlight = null;
// 只去重提示；每轮仍检查卷状态，盘符或共享恢复后无需重启 daemon。
const reportedMissingCwdRoots = new Set();
const sessionCwdRepairFailures = new Map();
function repairMissingSessionWorkspaces() {
  if (sessionCwdRepairInFlight) return sessionCwdRepairInFlight;
  sessionCwdRepairInFlight = (async () => {
    if (!IS_WIN || PROFILE.kind !== 'workbuddy' || process.env.WORKDADDY_REPAIR_MISSING_SESSION_WORKSPACES !== '1') return { repaired: [], skipped: 0 };
    const wbHome = path.dirname(resolveSessionDbPath());
    const rows = await sqliteQuery("SELECT id, cwd FROM sessions WHERE deleted_at IS NULL AND cwd IS NOT NULL AND cwd != '';" );
    const repaired = [];
    const missingCwdRoots = new Set();
    const activeCwds = new Set();
    let skipped = 0;
    for (const row of rows.slice(0, 2000)) {
      const cwd = String(row.cwd || '').trim();
      if (!cwd) { skipped++; continue; }
      const key = path.resolve(cwd).toLowerCase();
      if (fs.existsSync(cwd)) {
        sessionCwdRepairFailures.delete(key);
        skipped++;
        continue;
      }
      if (!sessionPayloadExists(wbHome, row.id)) { skipped++; continue; }
      activeCwds.add(key);
      const root = path.parse(cwd).root;
      if (root && !fs.existsSync(root)) {
        skipped++;
        missingCwdRoots.add(root);
        continue;
      }
      const previous = sessionCwdRepairFailures.get(key);
      if (previous && Date.now() < previous.nextRetryAt) { skipped++; continue; }
      try {
        createDirectoryNoFollow(cwd);
        if (fs.statSync(cwd).isDirectory()) {
          repaired.push(cwd);
          sessionCwdRepairFailures.delete(key);
        }
      } catch (error) {
        skipped++;
        // Retry transient failures with bounded backoff. Do not persist/log the
        // filesystem error message: it may contain a private workspace path.
        const code = ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EEXIST'].includes(error.code) ? error.code : 'UNSAFE_PATH';
        const attempts = previous ? Math.min(previous.attempts + 1, 5) : 1;
        sessionCwdRepairFailures.set(key, { attempts, code,
          nextRetryAt: Date.now() + Math.min(30000 * Math.pow(2, attempts - 1), 300000) });
        if (!previous || previous.code !== code) {
          log(code === 'UNSAFE_PATH'
            ? '[sessions-cwd-repair] 跳过不安全的会话工作目录 符号链接或非目录路径 稍后重试'
            : `[sessions-cwd-repair] 会话工作目录恢复失败 ${code} 稍后重试`);
        }
      }
    }
    for (const key of sessionCwdRepairFailures.keys()) {
      if (!activeCwds.has(key)) sessionCwdRepairFailures.delete(key);
    }
    // 缺失卷的提示只记录卷根，避免写入完整会话路径。
    for (const root of missingCwdRoots) {
      if (reportedMissingCwdRoots.has(root)) continue;
      reportedMissingCwdRoots.add(root);
      log(`[sessions-cwd-repair] 跳过所在卷不存在的会话 ${root}`);
    }
    if (repaired.length) log(`[sessions-cwd-repair] 已恢复 ${repaired.length} 个会话工作目录 消息文件未改动`);
    return { repaired, skipped };
  })();
  sessionCwdRepairInFlight.finally(() => { sessionCwdRepairInFlight = null; }).catch(() => {});
  return sessionCwdRepairInFlight;
}

function sessionRangeMs(range) {
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  if (range === 'today') { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
  if (range === '7d') return now - 7 * day;
  if (range === '30d') return now - 30 * day;
  return 0;
}

// 复制会话的消息文件：projects/<项目>/<id>.jsonl + <id>/、workspace/sessions/<id>/、
// tasks/<id>/、file-history/<id>/、artifact-index/<id>.json（全部以新 id 命名复制）
// 异步实现：切号复制大批会话时，同步 cpSync 会阻塞主线程几十秒，把注入定时器、
// 面板响应全部饿死（切号后 FAB 迟迟不出现的根因之一）。
async function copySessionFiles(wbHome, oldId, newId, lineageIds = []) {
  const fsMod = fs;
  const result = { copied: 0, failed: 0 };
  const copyOne = async (from, to) => {
    try {
      if (!fsMod.existsSync(from)) return;
      const fromResolved = path.resolve(from);
      const toResolved = path.resolve(to);
      if (fromResolved === toResolved) return;
      const relative = path.relative(fromResolved, toResolved);
      const targetInsideSource = relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
      if (targetInsideSource) {
        log('[sessions-copy] 跳过源目录内复制 ' + from + ' -> ' + to);
        return;
      }
      fsMod.mkdirSync(path.dirname(to), { recursive: true });
      await fsMod.promises.cp(from, to, { recursive: true, force: true, preserveTimestamps: true });
      result.copied++;
    } catch (e) {
      result.failed++;
      log('[sessions-copy] 复制文件失败 ' + from + ': ' + e.message);
    }
  };
  // 1) projects/<项目hash>/<id>.jsonl 与 <id>/ 目录（消息正文核心）
  const projDir = path.join(wbHome, 'projects');
  try {
    if (fsMod.existsSync(projDir)) {
      const projs = fsMod.readdirSync(projDir);
      for (const pj of projs) {
        const pjPath = path.join(projDir, pj);
        if (!fsMod.statSync(pjPath).isDirectory()) continue;
        await copyOne(path.join(pjPath, oldId + '.jsonl'), path.join(pjPath, newId + '.jsonl'));
        await copyOne(path.join(pjPath, oldId), path.join(pjPath, newId));
      }
    }
  } catch (_) {}
  // 2) workspace/sessions/<id>/
  await copyOne(path.join(wbHome, 'workspace', 'sessions', oldId), path.join(wbHome, 'workspace', 'sessions', newId));
  // 3) tasks/<id>/
  await copyOne(path.join(wbHome, 'tasks', oldId), path.join(wbHome, 'tasks', newId));
  // 4) file-history/<id>/
  await copyOne(path.join(wbHome, 'file-history', oldId), path.join(wbHome, 'file-history', newId));
  // 5) artifact-index/<id>.json
  // 官方按 _meta.ownerConversationId 校验跨工作目录交付文件。仅重映射确属源会话的 owner，
  // 保留 requestId/URI/其他会话归属；原样 cp 会让目标会话过滤掉这些产物。
  const fromIndex = path.join(wbHome, 'artifact-index', oldId + '.json');
  const toIndex = path.join(wbHome, 'artifact-index', newId + '.json');
  if (fsMod.existsSync(fromIndex)) {
    let temporary;
    try {
      const stat = await fsMod.promises.stat(fromIndex);
      if (stat.size > 16 * 1024 * 1024) throw new Error('产物索引超过 16MB 未覆盖目标索引');
      const original = await fsMod.promises.readFile(fromIndex, 'utf8');
      let index;
      try { index = JSON.parse(original); }
      catch (_) { throw new Error('产物索引格式不受支持'); }
      const artifacts = Array.isArray(index) ? index : index && index.artifacts;
      if (!Array.isArray(artifacts)) throw new Error('产物索引格式不受支持');
      const owners = new Set([oldId, ...lineageIds]);
      let changed = false;
      for (const artifact of artifacts) {
        if (artifact && artifact._meta && owners.has(artifact._meta.ownerConversationId) && artifact._meta.ownerConversationId !== newId) {
          changed = true;
          artifact._meta.ownerConversationId = newId;
        }
      }
      if (oldId === newId && !changed) return result;
      await fsMod.promises.mkdir(path.dirname(toIndex), { recursive: true });
      temporary = await fsMod.promises.mkdtemp(path.join(path.dirname(toIndex), '.wbs-artifact-'));
      const staged = path.join(temporary, 'index.json');
      await fsMod.promises.writeFile(staged, JSON.stringify(index), { mode: stat.mode & 0o777, flag: 'wx' });
      // 复制时间不能伪装成新内容，否则下一次切号会错选较旧的副本为同步来源。
      await fsMod.promises.utimes(staged, stat.atime, stat.mtime);
      // 就地修复旧来源时，官方进程若已落盘新产物，保留它的新内容供下次同步。
      if (oldId === newId && await fsMod.promises.readFile(fromIndex, 'utf8') !== original) {
        throw new Error('产物索引已变化 请重试同步');
      }
      await fsMod.promises.rename(staged, toIndex);
      result.copied++;
    } catch (error) {
      result.failed++;
      log('[sessions-copy] 产物索引复制失败: ' + error.message);
    } finally {
      if (temporary) await fsMod.promises.rm(temporary, { recursive: true, force: true });
    }
  }
  log('[sessions-copy] 已复制消息文件 ' + oldId + ' -> ' + newId);
  return result;
}

function sessionContentMtime(wbHome, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return 0;
  let latest = 0;
  const visit = (target) => {
    let stat;
    try { stat = fs.lstatSync(target); } catch (_) { return; }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) { latest = Math.max(latest, Number(stat.mtimeMs || 0)); return; }
    if (!stat.isDirectory()) return;
    let entries;
    try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      visit(path.join(target, entry.name));
    }
  };
  const projects = path.join(wbHome, 'projects');
  try {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      visit(path.join(projects, entry.name, id + '.jsonl'));
      visit(path.join(projects, entry.name, id));
    }
  } catch (_) {}
  for (const target of [
    path.join(wbHome, 'workspace', 'sessions', id),
    path.join(wbHome, 'tasks', id),
    path.join(wbHome, 'file-history', id),
    path.join(wbHome, 'artifact-index', id + '.json'),
  ]) visit(target);
  return latest;
}

// Yield between session pairs so renderer reloads and UI events can complete.
async function yieldAutoCopyToRenderer(options = {}) {
  await new Promise((resolve) => setImmediate(resolve));
  if (options && options.waitForInjection === false) return;
  const reloadPriority = rendererReloadPriorityPromise;
  if (reloadPriority) await reloadPriority;
}

// 手动导出配套 1GB 上限放宽文件数；仍超限时降级为仅会话记录而不是拒绝。
const MAX_SESSION_EXPORT_FILES_ENV = Number(process.env.WORKDADDY_SESSION_EXPORT_MAX_FILES);
const MAX_SESSION_EXPORT_FILES = Number.isFinite(MAX_SESSION_EXPORT_FILES_ENV) && MAX_SESSION_EXPORT_FILES_ENV > 0
  ? Math.floor(MAX_SESSION_EXPORT_FILES_ENV) : 100000;
const MAX_SESSION_IMPORT_ERRORS = 20;
const MAX_SESSION_IMPORT_ERROR_LENGTH = 240;

function summarizeSessionImportErrors(errors) {
  const list = Array.isArray(errors) ? errors : [];
  return list.slice(0, MAX_SESSION_IMPORT_ERRORS).map((message) => {
    const text = String(message || '导入失败');
    return text.length > MAX_SESSION_IMPORT_ERROR_LENGTH
      ? text.slice(0, MAX_SESSION_IMPORT_ERROR_LENGTH) + '…'
      : text;
  });
}

function archiveRelativePath(wbHome, target) {
  return path.relative(wbHome, target).split(path.sep).join('/');
}

function collectSessionArchiveFiles(wbHome, sessionId, options = {}) {
  const recordsOnly = !!(options && options.withoutAttachments);
  if (codeBuddyFiles) {
    // CodeBuddy 正文兼容新版 projects/<工作区>/<id>.jsonl 与旧版 workspace/sessions；
    // 不含附件时走轻量定位，不调用 snapshot()，也不遍历附件目录。
    return codeBuddyFiles.collect(sessionId, { recordsOnly });
  }
  if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID');
  const files = [];
  const collect = (target) => {
    let stat;
    try { stat = fs.lstatSync(target); }
    catch (error) { if (error && error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        collect(path.join(target, entry.name));
      }
      return;
    }
    if (!stat.isFile()) return;
    if (files.length >= MAX_SESSION_EXPORT_FILES) throw new Error('会话附件文件过多 无法导出');
    const relative = archiveRelativePath(wbHome, target);
    // Validate every exported path with the same mapper used during import.
    remapSessionArchivePath(relative, sessionId, sessionId);
    files.push({ path: relative, source: target, size: stat.size });
  };

  const projects = path.join(wbHome, 'projects');
  try {
    const projectEntries = fs.readdirSync(projects, { withFileTypes: true });
    for (const project of projectEntries) {
      if (!project.isDirectory() || project.isSymbolicLink()) continue;
      const projectRoot = path.join(projects, project.name);
      collect(path.join(projectRoot, sessionId + '.jsonl'));
      // 不含附件时连附件目录都不遍历：大工作区能少走几万个文件。
      if (!recordsOnly) collect(path.join(projectRoot, sessionId));
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (recordsOnly) return files;
  collect(path.join(wbHome, 'workspace', 'sessions', sessionId));
  collect(path.join(wbHome, 'tasks', sessionId));
  collect(path.join(wbHome, 'file-history', sessionId));
  collect(path.join(wbHome, 'artifact-index', sessionId + '.json'));
  return files;
}

function ensureArchiveParentNoFollow(wbHome, target) {
  // The configured WorkBuddy root may itself be a junction/symlink. Resolve
  // only that boundary; every managed child component remains no-follow.
  const configuredRoot = path.resolve(wbHome);
  const root = fs.realpathSync(configuredRoot);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory()) throw new Error('客户端数据目录不是受管目录');
  const relativeTarget = archiveRelativePath(configuredRoot, path.resolve(target));
  const parent = path.dirname(resolveArchiveTarget(root, relativeTarget));
  const relative = path.relative(root, parent);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('会话归档目标包含符号链接或普通文件');
    } catch (error) {
      if (error && error.code === 'ENOENT') fs.mkdirSync(current, { mode: 0o700 });
      else throw error;
    }
  }
}

function restoreSessionArchiveFiles(wbHome, sessionArchive, newId) {
  if (codeBuddyFiles) return codeBuddyFiles.restore(sessionArchive,newId,false);
  const oldId = String(sessionArchive && sessionArchive.record && sessionArchive.record.id || '');
  if (!isValidSessionId(oldId) || !isValidSessionId(newId)) throw new Error('会话归档包含无效 ID');
  const sourceFiles = Array.isArray(sessionArchive.files) ? sessionArchive.files : [];
  if (sourceFiles.length > MAX_SESSION_EXPORT_FILES) throw new Error('会话归档附件文件过多');
  const targets = new Set();
  for (const entry of sourceFiles) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.data !== 'string' || entry.data.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.data)) {
      throw new Error('会话归档包含无效附件');
    }
    const relative = remapSessionArchivePath(entry.path, oldId, newId);
    const target = resolveArchiveTarget(wbHome, relative);
    if (targets.has(target)) throw new Error('会话归档包含重复附件路径');
    targets.add(target);
    const content = Buffer.from(entry.data, 'base64');
    ensureArchiveParentNoFollow(wbHome, target);
    fs.writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
  }
  return sourceFiles.length;
}

// Only readSessionTransfer creates these private staging paths. Never accept them
// from a JSON API payload or an unverified archive entry.
async function restoreStagedSessionArchiveFiles(wbHome, archive, newId) {
  if (codeBuddyFiles) return codeBuddyFiles.restore(archive,newId,true);
  const oldId = String(archive.record.id);
  const targets = new Set();
  for (const entry of archive.files) {
    const relative = remapSessionArchivePath(entry.path, oldId, newId);
    const target = resolveArchiveTarget(wbHome, relative);
    if (targets.has(target)) throw new Error('会话归档包含重复附件路径');
    targets.add(target);
    ensureArchiveParentNoFollow(wbHome, target);
    await fs.promises.copyFile(entry.source, target, fs.constants.COPYFILE_EXCL);
    await fs.promises.chmod(target, 0o600);
  }
}

const SESSION_COPY_COLUMNS = [
  'id', 'cwd', 'user_id', 'title', 'custom_title', 'status', 'created_at', 'updated_at',
  'last_activity_at', 'is_playground', 'source_mode', 'is_background_automation', 'mode', 'model',
  'expert_id', 'expert_locale', 'expert_runtime_identity', 'expert_marketplace', 'permission_mode',
  'use_sandbox_cli', 'project_id',
];
// 自动同步保持 100MB：全量镜像不应把大附件树复制到每个账号。
// 当前会话、手动同步与手动导出/导入豁免，手动上限 1GB（session-transfer.js）。
const AUTO_COPY_MAX_MB = Number(process.env.WORKDADDY_AUTO_COPY_MAX_MB);
const AUTO_COPY_MAX_BYTES = Number.isFinite(AUTO_COPY_MAX_MB) && AUTO_COPY_MAX_MB > 0
  ? AUTO_COPY_MAX_MB * 1024 * 1024 : 100 * 1024 * 1024;
const sessionCopyLocks = new Map();

function isTaskSessionRecord(cwd) {
  // WorkBuddy 的普通工作区也使用 WorkBuddy\\YYYY-MM-DD-HH-MM-SS；仅凭 cwd 无法可靠区分任务会话。
  return false;
}

function sqlPlaceholders(values) {
  return values.map(() => '?').join(',');
}

// ---------------------------------------------------------------------------
// 目标账号的工作区登记
//
// 会话复制过去只是「几条会话」，官方客户端并不认那是工作区：工作区是 spaces
// 表里的一行（id / user_id / name / primary_folder_path）。这里在目标账号名下
// 幂等登记同目录空间，并把副本的 space_id 指过去；CodeDaddy 没有这张表，
// 按目录分组是它的真实边界。
// ---------------------------------------------------------------------------
let spacesColumnsCache; // undefined=未探测；null=没有 spaces 表

async function probeSpacesColumns() {
  if (spacesColumnsCache !== undefined) return spacesColumnsCache;
  try {
    const rows = await sqliteQuery('PRAGMA table_info(spaces);');
    spacesColumnsCache = Array.isArray(rows) && rows.length ? new Set(rows.map((row) => String(row.name))) : null;
  } catch (_) {
    // 数据库被占用时不缓存失败结果，下一次还要能探测到。
    return null;
  }
  return spacesColumnsCache;
}

async function probeSessionSpaceColumn() {
  if (sessionSpaceColumnCache !== null) return sessionSpaceColumnCache;
  try {
    const rows = await sqliteQuery('PRAGMA table_info(sessions);');
    sessionSpaceColumnCache = Array.isArray(rows) && rows.some((row) => String(row.name) === 'space_id');
  } catch (_) {
    return false;
  }
  return sessionSpaceColumnCache;
}

function workspaceKeyOf(value) {
  return canonicalWorkspace(value).toLowerCase();
}

async function ensureAccountSpaceForWorkspace(targetUid, cwd) {
  if (codeBuddyFiles) return null;
  const uid = String(targetUid || '').trim();
  const folder = String(cwd || '').trim();
  const key = workspaceKeyOf(folder);
  if (!uid || !key) return null;
  const columns = await probeSpacesColumns();
  if (!columns || !columns.has('id') || !columns.has('user_id') || !columns.has('primary_folder_path')) return null;
  const own = await sqliteQuery('SELECT id, primary_folder_path FROM spaces WHERE user_id = ?;', [uid]).catch(() => []);
  const hit = (Array.isArray(own) ? own : []).find((row) => workspaceKeyOf(row.primary_folder_path) === key);
  if (hit) return { id: String(hit.id), created: false };
  // 名称沿用源账号同目录的空间：换号后看到的还是同一个工作区名，而不是目录名。
  const all = await sqliteQuery('SELECT id, user_id, name, primary_folder_path, create_folder_path, pinned, sort_order FROM spaces;').catch(() => []);
  const source = (Array.isArray(all) ? all : []).find((row) => workspaceKeyOf(row.primary_folder_path) === key && String(row.name || '').trim());
  const id = crypto.randomUUID();
  const values = {
    id,
    user_id: uid,
    name: source ? String(source.name) : (path.basename(folder.replace(/[\\/]+$/, '')) || '工作区'),
    primary_folder_path: folder,
    create_folder_path: source && source.create_folder_path ? String(source.create_folder_path) : null,
    pinned: source && Number(source.pinned) ? 1 : 0,
    sort_order: source ? Number(source.sort_order) || 0 : 0,
    created_at: Date.now(),
    updated_at: Date.now(),
    last_activity_at: Date.now(),
  };
  const cols = Object.keys(values).filter((col) => columns.has(col));
  try {
    await sqliteRun('INSERT INTO spaces (' + cols.join(',') + ') VALUES (' + sqlPlaceholders(cols) + ');', cols.map((col) => values[col]));
    return { id, created: true };
  } catch (error) {
    // 唯一约束/触发器拒绝：退回按目录分组，不让分组元数据把一次同步拖失败。
    log('[sessions-copy] 目标账号工作区登记失败 按目录分组: ' + error.message);
    return null;
  }
}

async function assignSessionSpace(id, spaceId) {
  if (!spaceId) return;
  if (!(await probeSessionSpaceColumn())) return;
  try {
    await sqliteRun('UPDATE sessions SET space_id = ? WHERE id = ?;', [spaceId, id]);
  } catch (error) {
    log('[sessions-copy] 会话空间归属写入失败 按目录分组: ' + error.message);
  }
}

async function insertCopiedSession(src, targetUid, newId, options = {}) {
  let rollbackNativeIndex = null;
  if (codeBuddyFiles) {
    codeBuddyFiles.register({...src,id:newId,user_id:targetUid});
    rollbackNativeIndex = await codeBuddyFiles.publish(newId,src.id);
  }
  const updatedAt = Date.now();
  const lastActivityAt = Number(src.last_activity_at || src.updated_at || updatedAt);
  const vals = [
    newId,
    src.cwd || '',
    targetUid,
    src.title || '',
    src.custom_title || '',
    src.status || 'Pending',
    Number(src.created_at || Date.now()),
    updatedAt,
    lastActivityAt,
    Number(src.is_playground || 0),
    src.source_mode || null,
    src.is_background_automation === null || src.is_background_automation === undefined || src.is_background_automation === '' ? null : Number(src.is_background_automation),
    src.mode || null,
    src.model || null,
    src.expert_id || null,
    src.expert_locale || null,
    src.expert_runtime_identity || null,
    src.expert_marketplace || null,
    src.permission_mode || null,
    src.use_sandbox_cli === null || src.use_sandbox_cli === undefined || src.use_sandbox_cli === '' ? null : Number(src.use_sandbox_cli),
    src.project_id || null,
  ];
  try {
  await sqliteRun(
    'INSERT INTO sessions (' + SESSION_COPY_COLUMNS.join(',') + ') VALUES (' + sqlPlaceholders(vals) + ');',
    vals
  );
  } catch(error) {
    if(rollbackNativeIndex) await rollbackNativeIndex();
    throw error;
  }
  // 工作区登记：目标账号名下补一条同目录空间，副本才在官方客户端里出现成工作区。
  // 失败只回退到按目录分组，不回滚整次复制——分组元数据不该拖垮数据本体。
  try {
    const space = await ensureAccountSpaceForWorkspace(targetUid, src.cwd);
    if (space && space.id) {
      await assignSessionSpace(newId, space.id);
      // 本次新建的空间登记要能被调用方回滚：导入整包失败时删掉，不留空工作区。
      if (space.created && options.createdSpaces) options.createdSpaces.push(space.id);
    }
  } catch (error) {
    log('[sessions-copy] 工作区登记异常 按目录分组 : ' + error.message);
  }
  // The inserted row intentionally gets a fresh updated_at. Persisting the
  // source revision here would make every later switch look dirty.
  return Object.assign({}, src, {
    id: newId, user_id: targetUid, updated_at: updatedAt, last_activity_at: lastActivityAt,
  });
}

// fork 只需要会话主记录 JSONL，不能为了定位它去遍历整个附件目录
// （大工作区可能超过 MAX_SESSION_EXPORT_FILES，导致误报“附件文件过多”）。
function findSessionTranscriptFile(wbHome, sessionId) {
  if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID');
  const projects = path.join(wbHome, 'projects');
  let projectEntries;
  try { projectEntries = fs.readdirSync(projects, { withFileTypes: true }); }
  catch (error) { if (error && error.code === 'ENOENT') return null; throw error; }
  let found = null;
  for (const project of projectEntries) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const file = path.join(projects, project.name, sessionId + '.jsonl');
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (found) return null; // 多个项目目录命中时拒绝猜测
      found = { source: file, path: 'projects/' + project.name + '/' + sessionId + '.jsonl', size: stat.size };
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
  }
  return found;
}

async function createForkSession(src, selection) {
  const root = PROFILE.dataRoot;
  let sourceEntry;
  if (codeBuddyFiles) {
    const located = codeBuddyFiles.locateSessionRecordFiles(src.id);
    const transcripts = located && Array.isArray(located.transcripts) ? located.transcripts : [];
    if (transcripts.length !== 1) throw new Error('无法唯一定位源会话记录');
    sourceEntry = transcripts[0];
  } else {
    sourceEntry = findSessionTranscriptFile(root, src.id);
    if (!sourceEntry) throw new Error('无法唯一定位源会话记录');
  }
  const source = sourceEntry.source;
  const stat = await fs.promises.lstat(source);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('源会话记录不可读取');
  const contents = await fs.promises.readFile(source, 'utf8');
  if (Buffer.byteLength(contents) !== stat.size) throw new Error('源会话记录已变化 请重试');
  const plan = planForkAtMessage(contents, selection);
  if (!plan.ok) throw new Error(plan.reason);

  const id = crypto.randomUUID();
  const target = path.join(path.dirname(source), id + '.jsonl');
  // Resume restores runtime identity from the records, not the new filename.
  // Rebind only the source envelope; message IDs, payloads and child sessions
  // must keep their original identities.
  const text = plan.records.slice(0, plan.keptRecords).map(({ line, value }) => {
    if (!value || value.sessionId !== src.id) return line;
    return JSON.stringify(Object.assign({}, value, { sessionId: id }));
  }).join('\n') + '\n';
  ensureArchiveParentNoFollow(root, target);
  await fs.promises.writeFile(target, text, { flag: 'wx', mode: 0o600 });
  try {
    const now = Date.now();
    const title = forkedTitle(src.custom_title || src.title);
    await insertCopiedSession(Object.assign({}, src, {
      title, custom_title: title, status: 'Pending', is_background_automation: 0,
      created_at: now, updated_at: now, last_activity_at: now,
    }), src.user_id, id);
  } catch (error) {
    await fs.promises.unlink(target).catch(() => {});
    throw error;
  }
  return { id, sourceId: src.id, keptMessages: plan.keep, droppedMessages: plan.drop };
}

async function prepareSessionExport(ids, options = {}) {
  const selectedIds = normalizeSessionIdBatch(ids);
  if (!selectedIds.length) throw new Error('未选择会话');
  const rows = await sqliteQuery(
    'SELECT ' + SESSION_COPY_COLUMNS.join(',') + ' FROM sessions WHERE id IN (' + sqlPlaceholders(selectedIds) + ') AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;',
    selectedIds
  );
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const wbHome = PROFILE.dataRoot;
  let warning = '';
  const sessions = selectedIds.filter((id) => byId.has(id)).map((id) => {
    const record = byId.get(id);
    let files;
    try {
      files = collectSessionArchiveFiles(wbHome, id, options);
    } catch (error) {
      if (!/会话附件文件过多 无法导出|会话归档附件文件过多/.test(String(error && error.message || ''))) throw error;
      files = collectSessionArchiveFiles(wbHome, id, { ...options, withoutAttachments: true });
      warning = '附件文件超过 ' + MAX_SESSION_EXPORT_FILES + ' 个 已改为仅导出会话记录';
    }
    return { record, files };
  });
  if (!sessions.length) throw new Error('没有可导出的会话');
  if (warning) sessions.warning = warning;
  return sessions;
}

async function exportSessions(ids, password, options = {}) {
  // 不设密码的备份：密文与认证照旧，只是密钥来自公开口令，导入端自动识别。
  // 兼容旧版走的是旧客户端也要能解的路径，所以旧版仍必须给密码。
  const passwordless = options.passwordless === true && options.legacy !== true;
  if (!passwordless) requiredPassword(password);
  const legacy = options.legacy === true;
  const sessions = await prepareSessionExport(ids, options);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'workdaddy-session-export-'));
  const file = path.join(directory, legacy ? 'sessions.json' : 'sessions.wds');
  try {
    await (legacy ? writeLegacySessionTransfer : writeSessionTransfer)(file, sessions, password, { ...options, passwordless });
    return { file, directory, count: sessions.length, legacy, passwordless };
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function validImportedSessionUid(value) {
  const uid = String(value || '').trim();
  if (!uid || uid.length > 200 || /[\x00-\x1f\x7f]/.test(uid)) throw new Error('会话归档缺少有效的账号归属');
  return uid;
}

async function importSessions(content, password, targetUid) {
  return importSessionArchives(openEncryptedExport(content, 'sessions', password, PROFILE.id), targetUid);
}

async function sessionExistsForOwner(id, uid) {
  const rows = await sqliteQuery('SELECT id FROM sessions WHERE id = ? AND user_id = ?;', [String(id), String(uid)]);
  return Array.isArray(rows) && rows.length > 0;
}

// 归档导入来源映射：oldId -> 随机生成的新 id。导入不能再用 oldId 判断重复，
// 否则同一个归档每次都会生成新的副本；按目标账号分别记录来源，归档跨账号导入也不互相混淆。
function sessionImportMapFile() {
  return path.join(DATA_DIR, 'session-import-map.json');
}
function readSessionImportMap() {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionImportMapFile(), 'utf8'));
    if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
      const entries = {};
      for (const [key, value] of Object.entries(raw.entries)) {
        if (value && typeof value === 'object' && isValidSessionId(String(value.id || ''))) {
          entries[key] = { id: String(value.id), at: Number(value.at) || 0 };
        }
      }
      return { version: 1, entries };
    }
  } catch (_) {}
  return { version: 1, entries: {} };
}
function writeSessionImportMap(map) {
  const file = sessionImportMapFile();
  const payload = JSON.stringify(map, null, 2) + '\n';
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (_) {}
  if (typeof replaceFileWithRetry === 'function') replaceFileWithRetry(file, payload, 0o600);
  else fs.writeFileSync(file, payload, { mode: 0o600 });
}

// 导入失败时把已经写进去的会话全部撤掉：行、文件、搜索索引、CodeDaddy 注册。
// 先删行再删文件，避免中途失败留下「行在、文件没了」的可见空会话。
async function rollbackImportedSessions(created, createdSpaces) {
  const failures = [];
  for (const item of (Array.isArray(created) ? created.slice().reverse() : [])) {
    try {
      await sqliteRun('DELETE FROM sessions WHERE id = ?;', [item.id]);
      if (codeBuddyFiles) codeBuddyFiles.remove(item.id);
      deleteSessionFiles(PROFILE.dataRoot, item.id);
      invalidateSessionSize(item.id);
      try { SESSION_SEARCH.removeSession(item.id); } catch (_) {}
    } catch (error) {
      failures.push(error);
    }
  }
  // 本次导入顺手新建的工作区登记也要撤掉：失败后留下空工作区同样算半包。
  for (const spaceId of (Array.isArray(createdSpaces) ? createdSpaces.slice().reverse() : [])) {
    try {
      const left = await sqliteQuery('SELECT COUNT(*) AS n FROM sessions WHERE space_id = ?;', [spaceId]);
      if (!left.length || Number(left[0].n) === 0) await sqliteRun('DELETE FROM spaces WHERE id = ?;', [spaceId]);
    } catch (error) {
      log('[sessions-import] 回滚工作区登记失败: ' + error.message);
    }
  }
  if (failures.length) {
    sessionOps.writeRecovery(DATA_DIR, {
      opId: '',
      kind: 'import',
      title: '导入回滚',
      stage: 'RECOVERY_REQUIRED',
      at: Date.now(),
      error: '导入回滚失败 ' + String(failures[0] && failures[0].message || failures[0]),
      // 没有操作日志时，重试补偿按这份清单清理已创建的会话与工作区。
      created: (Array.isArray(created) ? created : []).map((item) => ({ id: String(item.id), uid: String(item.uid || '') })),
      createdSpaces: (Array.isArray(createdSpaces) ? createdSpaces : []).map(String),
    });
    throw new Error('导入失败且回滚未完成 请恢复备份或重试补偿 ' + String((failures[0] || {}).message || ''));
  }
}

async function importSessionArchives(payload, targetUid, staged = false) {
  const archives = Array.isArray(payload.sessions) ? payload.sessions : [];
  if (!archives.length) throw new Error('导入文件中没有会话数据');
  if (archives.length > 100) throw new Error('单次最多导入 100 个会话');
  // 动手前预检：官方更新改了表结构、或上次回滚未完成，一个字节都不写。
  const ready = await sessionDataPreflight({ spaces: true, bytes: 0 });
  if (!ready.ok) {
    const error = new Error(sessionPreflightErrorMessage(ready));
    error.statusCode = 409;
    error.checks = ready.checks;
    throw error;
  }
  const overrideUid = typeof targetUid === 'string' && targetUid.trim() ? validImportedSessionUid(targetUid) : '';
  const currentUid = String((currentAccount() || {}).uid || '').trim();
  const imported = [];
  const skipped = [];
  const created = [];
  // 导入过程中顺手新建的目标账号工作区登记，失败时一并撤掉。
  const createdSpaces = [];
  const importMap = readSessionImportMap();
  let importMapChanged = false;
  try {
    for (const archive of archives) {
      const record = archive && archive.record;
      const oldId = String(record && record.id || '');
      if (!record || !isValidSessionId(oldId)) throw new Error('导入文件包含无效的会话记录');
      // 抛错而不是继续：整包要么全进、要么全不进，不能留下半包。
      const ownerUid = overrideUid || validImportedSessionUid(record.user_id || currentUid);
      const mapKey = ownerUid + '\0' + oldId;
      const previous = importMap.entries[mapKey];
      // 同一账号里同一来源已经导入过且目标副本仍在：跳过，不算失败。
      // overrideUid 只改变目标账号，不能绕过重复导入检测。
      if (previous && await sessionExistsForOwner(previous.id, ownerUid)) {
        skipped.push({ sourceId: oldId, id: previous.id, uid: ownerUid });
        continue;
      }
      if (!overrideUid && await sessionExistsForOwner(oldId, ownerUid)) {
        skipped.push({ sourceId: oldId, id: oldId, uid: ownerUid });
        continue;
      }
      const newId = crypto.randomUUID();
      if (codeBuddyFiles) codeBuddyFiles.register({ ...record, id: newId, user_id: ownerUid });
      // 先登记再落文件：失败时回滚清单里已经有它，不会留下无人认领的目录。
      created.push({ id: newId, uid: ownerUid });
      if (staged) await restoreStagedSessionArchiveFiles(PROFILE.dataRoot, archive, newId);
      else await restoreSessionArchiveFiles(PROFILE.dataRoot, archive, newId);
      await insertCopiedSession(record, ownerUid, newId, { createdSpaces });
      imported.push({ sourceId: oldId, id: newId, uid: ownerUid });
      importMap.entries[mapKey] = { id: newId, at: Date.now() };
      importMapChanged = true;
    }
    if (importMapChanged) {
      try { writeSessionImportMap(importMap); } catch (error) {
        log('[sessions-import] 写入导入来源映射失败: ' + String(error && error.message || error).slice(0, 160));
      }
    }
    if (!imported.length && skipped.length) {
      return { imported: [], failed: 0, skipped, errors: [], withoutAttachments: payload && payload.withoutAttachments === true };
    }
    return {
      imported, failed: 0, skipped,
      errors: [],
      withoutAttachments: payload && payload.withoutAttachments === true,
    };
  } catch (error) {
    await rollbackImportedSessions(created, createdSpaces);
    throw error;
  }
}

// Session-copy fingerprint cache: files whose size/mtime/ctime are unchanged
// reuse their stored SHA-256 instead of being re-read on every sync. Best
// effort only — a lost or stale entry just costs one re-read. The cap must
// cover every session file on disk (tens of thousands), or active sessions
// evict each other and the cache never warms up.
const SESSION_SYNC_CACHE_LIMIT = 100000;
const SESSION_SYNC_CACHE_VERSION = 2;
// Background flushes are throttled: one sync can touch hundreds of sessions,
// and rewriting the whole (tens of MB) JSON file after every copy blocks the
// daemon event loop. Idle queue flushes below still write immediately.
const SESSION_SYNC_CACHE_SAVE_INTERVAL_MS = 15000;
// Windows antivirus/indexers briefly hold the destination; keep async rename
// retries bounded so a stuck rename cannot stall the daemon forever.
const SESSION_SYNC_CACHE_RENAME_ATTEMPTS = 40;
const SESSION_SYNC_CACHE_RENAME_RETRY_DELAY_MS = 10;
let sessionSyncCacheState = null;
function getSessionSyncCache() {
  if (sessionSyncCacheState) return sessionSyncCacheState.map;
  const file = path.join(DATA_DIR, 'session-sync-cache.json');
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.version === SESSION_SYNC_CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
      for (const [key, entry] of Object.entries(raw.entries)) {
        if (!entry || typeof entry !== 'object') continue;
        if (typeof entry.hash !== 'string' || !entry.hash) continue;
        if (![entry.size, entry.mtimeMs, entry.ctimeMs].every(Number.isFinite)) continue;
        map.set(key, entry);
      }
    }
  } catch (_) {}
  while (map.size > SESSION_SYNC_CACHE_LIMIT) map.delete(map.keys().next().value);
  sessionSyncCacheState = { file, map, timer: null, dirty: false, saving: null, lastWriteAt: Date.now() };
  const set = map.set.bind(map);
  map.set = (key, value) => { sessionSyncCacheState.dirty = true; return set(key, value); };
  return map;
}
async function renameSessionSyncCacheAsync(from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      const retryable = process.platform === 'win32' &&
        WINDOWS_TRANSIENT_CODES.has(error && error.code);
      if (!retryable || attempt >= SESSION_SYNC_CACHE_RENAME_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, SESSION_SYNC_CACHE_RENAME_RETRY_DELAY_MS));
    }
  }
}
// Async atomic replace: temp file -> fsync -> rename. Never synchronously
// writes/fsyncs the whole cache on the daemon event loop.
async function writeSessionSyncCacheFileAsync(file, content, mode = 0o600) {
  const tmp = `${file}.wbs-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let handle = null;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    handle = await fs.promises.open(tmp, 'w', mode);
    await handle.writeFile(content, 'utf8');
    if (typeof handle.chmod === 'function') { try { await handle.chmod(mode); } catch (_) {} }
    await handle.sync();
    await handle.close();
    handle = null;
    await renameSessionSyncCacheAsync(tmp, file);
  } catch (error) {
    if (handle) { try { await handle.close(); } catch (_) {} }
    try { await fs.promises.unlink(tmp); } catch (_) {}
    throw error;
  }
}
function runSessionSyncCacheSave() {
  const state = sessionSyncCacheState;
  if (!state || !state.dirty) return Promise.resolve(false);
  if (state.saving) return state.saving;
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  state.dirty = false;
  state.lastWriteAt = Date.now();
  state.saving = (async () => {
    let ok = false;
    try {
      while (state.map.size > SESSION_SYNC_CACHE_LIMIT) state.map.delete(state.map.keys().next().value);
      const payload = JSON.stringify({ version: SESSION_SYNC_CACHE_VERSION, entries: Object.fromEntries(state.map) });
      await writeSessionSyncCacheFileAsync(state.file, payload, 0o600);
      ok = true;
    } catch (_) {
      state.dirty = true;
    } finally {
      state.saving = null;
      // Changes made while the write was in flight (or a failed write) keep
      // dirty set; retry at the next throttled slot.
      if (state.dirty) scheduleSessionSyncCacheSave();
    }
    return ok;
  })();
  return state.saving;
}
function scheduleSessionSyncCacheSave() {
  const state = sessionSyncCacheState;
  if (!state || !state.dirty || state.timer || state.saving) return;
  const elapsed = Date.now() - state.lastWriteAt;
  const delay = Math.max(0, SESSION_SYNC_CACHE_SAVE_INTERVAL_MS - elapsed);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!state.dirty) return;
    runSessionSyncCacheSave().catch(() => {});
  }, delay);
  if (typeof state.timer.unref === 'function') state.timer.unref();
}
// Idle flush: called when the auto-copy queue drains and before daemon exit.
// Bypasses the background throttle and waits for any in-flight write first so
// acknowledged fingerprints are not left unwritten after a task finishes.
async function flushSessionSyncCacheSave() {
  const state = sessionSyncCacheState;
  if (!state) return false;
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  while (state.saving) {
    try { await state.saving; } catch (_) {}
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  }
  if (!state.dirty) return false;
  return runSessionSyncCacheSave();
}
// Normal shutdown keeps the existing signal hooks but waits (bounded) for the
// async cache write instead of abandoning it on process.exit.
function exitAfterSessionSyncCacheFlush() {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    process.exit(0);
  };
  const timer = setTimeout(finish, 2000);
  try {
    Promise.resolve(flushSessionSyncCacheSave()).catch(() => {}).then(finish, finish);
  } catch (_) {
    finish();
  }
}

function sessionCopyRowRevision(row) {
  return JSON.stringify([
    String(row && row.id || ''), String(row && row.user_id || ''),
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0),
    String(row && row.status || ''), String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

// The physical session id and account id intentionally differ between members
// of one shared lineage. Keep the content portion separately so a mapping
// created from another account can still prove that an unchanged member is a
// no-op without entering the filesystem snapshot path.
function sessionCopyContentRevision(row) {
  return JSON.stringify([
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0),
    String(row && row.status || ''), String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

function sessionTitlePair(row) {
  return JSON.stringify([String(row && row.title || ''), String(row && row.custom_title || '')]);
}

function mappingTitlePair(mapping, side, uid) {
  if (!mapping) return null;
  const revisions = side === 'source'
    ? [mapping.sourceRevisions && mapping.sourceRevisions[uid], mapping.sourceRevision, mapping.sourceStateRevision]
    : [mapping.targetRevision, mapping.targetStateRevision];
  for (const revision of revisions) {
    try {
      const parsed = JSON.parse(revision);
      if (Array.isArray(parsed) && [5, 7].includes(parsed.length)) return JSON.stringify(parsed.slice(-2));
    } catch (_) {}
  }
  return null;
}

// Title baselines are pairwise: a later A→B copy must not acknowledge B's
// new title on behalf of C. Keep the last equal title for each physical pair,
// and consult the reverse mapping so switching direction keeps that baseline.
function titleBaselineEntry(mapping, source, target) {
  const key = JSON.stringify([String(source.user_id), String(source.id)]);
  const entry = mapping && mapping.titleBaselines && mapping.titleBaselines[key];
  return entry && entry.targetId === String(target.id) && typeof entry.title === 'string' ? entry : null;
}

function sharedTitleBaseline(mapping, reverse, source, target) {
  const entries = [titleBaselineEntry(mapping, source, target), titleBaselineEntry(reverse, target, source)].filter(Boolean);
  if (entries.length) {
    entries.sort((a, b) => b.at - a.at);
    if (entries.length === 2 && entries[0].at === entries[1].at && entries[0].title !== entries[1].title) return null;
    return entries[0].title;
  }
  // Legacy mappings are safe only if they prove this exact pair last had the
  // same title. An old unequal-title skip is not a synchronization baseline.
  for (const [candidate, from, to] of [[mapping, source, target], [reverse, target, source]]) {
    if (!candidate || candidate.targetId !== String(to.id)) continue;
    try {
      const revision = JSON.parse(candidate.sourceRevisions && candidate.sourceRevisions[from.user_id] || candidate.sourceRevision);
      const targetRevision = JSON.parse(candidate.targetRevision);
      if (revision[0] !== String(from.id) || revision[1] !== String(from.user_id) ||
          targetRevision[0] !== String(to.id) || targetRevision[1] !== String(to.user_id)) continue;
      const left = mappingTitlePair(candidate, 'source', from.user_id);
      if (left !== null && left === mappingTitlePair(candidate, 'target', to.user_id)) return left;
    } catch (_) {}
  }
  return null;
}

function mappingWithTitleBaseline(mapping, reverse, source, target) {
  const titleBaselines = Object.assign({}, mapping && mapping.titleBaselines);
  if (target && sessionTitlePair(source) === sessionTitlePair(target)) {
    const previous = titleBaselineEntry(mapping, source, target);
    const backwards = titleBaselineEntry(reverse, target, source);
    titleBaselines[JSON.stringify([String(source.user_id), String(source.id)])] = {
      targetId: String(target.id), title: sessionTitlePair(source),
      at: Math.max(Date.now(), Number(previous && previous.at || 0) + 1, Number(backwards && backwards.at || 0) + 1),
    };
  }
  return { titleBaselines };
}

function mappingHasUnequalTitles(mapping) {
  const source = mappingTitlePair(mapping, 'source', mapping && mapping.sourceUid);
  const target = mappingTitlePair(mapping, 'target');
  return source !== null && target !== null && source !== target;
}

function mappingSourceTitleChanged(mapping, uid, row) {
  const baseline = mappingTitlePair(mapping, 'source', uid);
  return baseline !== null && baseline !== sessionTitlePair(row);
}

// WorkBuddy stores the context-window denominator on the session row and the
// usage ring data in session_usage. Both are optional across client versions;
// a missing column/table must not break account switching for older clients.
let sessionContextWindowState = typeof PROFILE !== 'undefined' && PROFILE.kind === 'workbuddy' ? 'unknown' : 'unsupported';
let sessionUsageState = typeof PROFILE !== 'undefined' && PROFILE.kind === 'workbuddy' ? 'unknown' : 'unsupported';

function isMissingSessionStorageError(error) {
  return /no such (table|column)/i.test(String(error && error.message || error || ''));
}

async function readSessionContextWindow(id) {
  if (sessionContextWindowState === 'unsupported') return null;
  try {
    const rows = await sqliteQuery('SELECT context_window FROM sessions WHERE id = ? LIMIT 1;', [id]);
    sessionContextWindowState = 'supported';
    const value = rows && rows[0] && rows[0].context_window;
    if (value === '' || value === null || value === undefined) return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
  } catch (error) {
    if (isMissingSessionStorageError(error)) {
      sessionContextWindowState = 'unsupported';
      return null;
    }
    throw error;
  }
}

async function writeSessionContextWindow(id, value) {
  if (sessionContextWindowState === 'unsupported' || value === null || value === undefined) return;
  try {
    await sqliteRun(
      'UPDATE sessions SET context_window = ? WHERE id = ? AND deleted_at IS NULL;',
      [value, id]
    );
    sessionContextWindowState = 'supported';
  } catch (error) {
    if (isMissingSessionStorageError(error)) {
      sessionContextWindowState = 'unsupported';
      return;
    }
    throw error;
  }
}

async function copySessionUsage(sourceId, targetId) {
  if (sessionUsageState === 'unsupported') return;
  let sourceRows;
  try {
    sourceRows = await sqliteQuery(
      'SELECT used, size, updated_at, credit_json FROM session_usage WHERE session_id = ? LIMIT 1;',
      [sourceId]
    );
    sessionUsageState = 'supported';
  } catch (error) {
    if (isMissingSessionStorageError(error)) {
      sessionUsageState = 'unsupported';
      return;
    }
    throw error;
  }
  if (!sourceRows || !sourceRows.length) return;
  const source = sourceRows[0];
  const used = source.used === '' ? null : Number(source.used);
  const size = source.size === '' ? null : Number(source.size);
  if (![used, size].every(value => value === null || Number.isFinite(value))) return;
  let targetRows;
  try {
    targetRows = await sqliteQuery(
      'SELECT used, size, updated_at, credit_json FROM session_usage WHERE session_id = ? LIMIT 1;',
      [targetId]
    );
  } catch (error) {
    if (isMissingSessionStorageError(error)) {
      sessionUsageState = 'unsupported';
      return;
    }
    throw error;
  }
  const target = targetRows && targetRows[0];
  if (target && String(target.used || '') === String(source.used || '') &&
      String(target.size || '') === String(source.size || '') &&
      String(target.updated_at || '') === String(source.updated_at || '') &&
      String(target.credit_json || '') === String(source.credit_json || '')) return;
  try {
    await sqliteRun(
      'INSERT OR REPLACE INTO session_usage (session_id, used, size, updated_at, credit_json) VALUES (?, ?, ?, ?, ?);',
      [
        targetId,
        used,
        size,
        source.updated_at === '' ? null : Number(source.updated_at),
        source.credit_json === '' ? null : String(source.credit_json),
      ]
    );
  } catch (error) {
    if (isMissingSessionStorageError(error)) {
      sessionUsageState = 'unsupported';
      return;
    }
    throw error;
  }
}

// This revision is the cheap fallback used when the renderer event was
// missed. WorkBuddy advances updated_at for edits that do not necessarily
// change the sidebar lifecycle payload, so it is part of the observable
// session state. The fallback still avoids filesystem snapshots and hashes.
function sessionCopyStableStateRevision(row) {
  return JSON.stringify([
    Number(row && row.updated_at || 0), Number(row && row.last_activity_at || 0), String(row && row.status || ''),
    String(row && row.title || ''), String(row && row.custom_title || ''),
  ]);
}

const SESSION_DIRTY_FILE = typeof DATA_DIR !== 'undefined' && typeof path !== 'undefined'
  ? path.join(DATA_DIR, 'session-dirty.json') : '';
let sessionDirtyState = null;
