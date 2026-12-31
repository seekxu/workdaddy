// ===== CodeDaddy 会话正文落点 =====
// 正文有两个落点：
//   1. 新版 <dataRoot>/projects/<cwd 编码>/<id>.jsonl：与 WorkDaddy 同构，
//      SESSION_SEARCH 默认的 projects 扫描即可命中；
//   2. 旧版 per-account 历史树 <historyRoot>/<owner>/CodeBuddyIDE/<owner>/
//      history/<cwd md5>/<id>/：index.json + messages/*.json。
// 默认扫描只认 projects，所以旧树里的会话始终只索引到标题，正文永远搜不到。
// 这里按会话 id 直接遍历历史树定位目录（不做 cwd 编码，不复制 codebuddy-files
// 的规则，也不在多账号目录间猜测归属）。
const CODEBUDDY_HISTORY_SCAN_TTL_MS = 60 * 1000;
const CODEBUDDY_TRANSCRIPT_FILES_MAX = 400;
let codeBuddyHistoryIndex = { at: 0, value: null };
function codeBuddySubdirectories(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()); }
  catch (_) { return []; }
}
// 目录名不一定是 uid（实测还有 default/CodeBuddyIDE/<cwd 的 base64>/history），
// 所以只做「任意 owner → 任意 CodeBuddyIDE 子目录 → history」的结构遍历。
function codeBuddyHistoryRoots() {
  const roots = [];
  if (!PROFILE.historyRoot) return roots;
  for (const owner of codeBuddySubdirectories(PROFILE.historyRoot)) {
    if (!/^[-A-Za-z0-9_]{1,200}$/.test(owner.name)) continue;
    for (const ide of codeBuddySubdirectories(path.join(PROFILE.historyRoot, owner.name, 'CodeBuddyIDE'))) {
      roots.push({ owner: owner.name, history: path.join(PROFILE.historyRoot, owner.name, 'CodeBuddyIDE', ide.name, 'history') });
    }
  }
  return roots;
}
// id -> [{owner, dir}]；默认节流复用 60 秒内的扫描结果，避免自动查找重复同步遍历；
// force 用于恢复/迁移后立即重扫，不吃 TTL。
function refreshCodeBuddySessionIndex(options) {
  const force = !!(options && options.force);
  if (!force && codeBuddyHistoryIndex.value &&
      Date.now() - codeBuddyHistoryIndex.at <= CODEBUDDY_HISTORY_SCAN_TTL_MS) {
    return codeBuddyHistoryIndex.value;
  }
  const index = new Map();
  for (const { owner, history } of codeBuddyHistoryRoots()) {
    for (const workspace of codeBuddySubdirectories(history)) {
      const base = path.join(history, workspace.name);
      for (const session of codeBuddySubdirectories(base)) {
        if (!isValidSessionId(session.name)) continue;
        const dir = path.join(base, session.name);
        const list = index.get(session.name);
        if (list) { if (!list.some(item => item.dir === dir)) list.push({ owner, dir }); }
        else index.set(session.name, [{ owner, dir }]);
      }
    }
  }
  codeBuddyHistoryIndex = { at: Date.now(), value: index };
  return codeBuddyHistoryIndex.value;
}
function codeBuddySessionDirectories(sessionId, refresh) {
  const stale = !codeBuddyHistoryIndex.value ||
      Date.now() - codeBuddyHistoryIndex.at > CODEBUDDY_HISTORY_SCAN_TTL_MS;
  if (refresh || stale) refreshCodeBuddySessionIndex({ force: true });
  return codeBuddyHistoryIndex.value.get(String(sessionId)) || [];
}
function codeBuddySessionTranscriptFiles(sessionId) {
  const files = [];
  for (const entry of codeBuddySessionDirectories(sessionId)) {
    let names = [];
    try { names = fs.readdirSync(entry.dir).sort(); } catch (_) { continue; }
    for (const name of names) {
      if (files.length >= CODEBUDDY_TRANSCRIPT_FILES_MAX) break;
      const full = path.join(entry.dir, name);
      let stat;
      try { stat = fs.lstatSync(full); } catch (_) { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isFile() && /\.json$/i.test(name)) { files.push(full); continue; }
      if (stat.isDirectory() && name === 'messages') {
        let inner = [];
        try { inner = fs.readdirSync(full).sort(); } catch (_) { continue; }
        for (const message of inner) {
          if (files.length >= CODEBUDDY_TRANSCRIPT_FILES_MAX) break;
          if (/\.json$/i.test(message)) files.push(path.join(full, message));
        }
      }
    }
  }
  return files;
}

// 本地跨账号会话检索：独立索引库，绝不写入官方 sessions.db。
// listSessions 只读取未删除、非后台自动化会话的元数据；正文由索引器按需读取 JSONL。
// 只有 CodeDaddy 额外注入旧历史树的正文定位；WorkDaddy 完全不传这两个参数，
// 默认 dataRoot/projects 行为保持不变。
const SESSION_SEARCH = createSessionSearch({
  dbPath: path.join(DATA_DIR, 'session-search.db'),
  dataRoot: PROFILE.dataRoot,
  ...(PROFILE.kind === 'codebuddy' ? { resolveTranscriptFiles: (sessionId) => codeBuddySessionTranscriptFiles(sessionId) } : {}),
  listSessions: () => sqliteQuery(
    'SELECT id, user_id, title, custom_title, cwd, updated_at, last_activity_at ' +
    'FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 ' +
    'ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC;'
  ),
  log,
});

// CN and international CodeBuddy share the history tree, but their WorkDaddy
// account stores are profile-specific. Exclude owners known to the sibling
// profile so local Token statistics do not mix the two clients. Unknown owners
// stay eligible because they may be deleted or left by an older installation
// of the active profile.
function codeBuddyProfileOwnerIds(profileId) {
  try {
    const accountsDir = path.join(profileDataDir(getProfile(profileId)), 'accounts');
    return new Set(fs.readdirSync(accountsDir)
      .filter(name => /^[-A-Za-z0-9_]{1,200}\.info$/.test(name))
      .map(name => name.slice(0, -5)));
  } catch (_) {
    return new Set();
  }
}
function codeBuddyForeignOwnerIds() {
  if (PROFILE.kind !== 'codebuddy') return [];
  const sibling = PROFILE.id === 'codebuddy-cn' ? 'codebuddy-intl' :
    PROFILE.id === 'codebuddy-intl' ? 'codebuddy-cn' : '';
  if (!sibling) return [];
  const currentOwners = codeBuddyProfileOwnerIds(PROFILE.id);
  return [...codeBuddyProfileOwnerIds(sibling)].filter(owner => !currentOwners.has(owner));
}
const codeBuddyNative = PROFILE.kind === 'codebuddy' ? createCodeBuddyNative({profile: PROFILE, WebSocketCtor}) : null;
const accountCreditCache = createAccountCreditCache(DATA_DIR);
const primaryAccountStore = createPrimaryAccountStore(DATA_DIR, (uid) => fs.existsSync(accountBackupFile(uid)));
// 改动 daemon/inject/theme-patches/builtin 等运行资产后递增版本号，launcher 检测到版本不一致会强制重启内置代码。
// 模型页额度：宿主不下发 freeQuota 时按官方 rate-limit progress 代查。
const DAEMON_VERSION = '1.8.2';
const DAEMON_BUILD_ID = 'release-1.8.2-standalone-app';
// 进程启动时刻：面板重启等待用它和 pid 一起判断「服务确实换了一个进程」。
// 只比版本号会在同版本重建包（版本号不变）时永远判不出结果。
const DAEMON_STARTED_AT = Date.now();
configureAutomationRuntime({version: DAEMON_VERSION, profileId: PROFILE.id, platform: process.platform});
const automationDiscovery = createAutomationDiscovery({
  // Public source metadata is shared; compatibility and installed tasks stay profile-specific.
  dataDir: sharedDataDir(),
  runtime: { version: DAEMON_VERSION, profileId: PROFILE.id, platform: process.platform },
});
const automationLikes = createAutomationLikesClient({
  endpoint: process.env.WORKDADDY_AUTOMATION_LIKES_ENDPOINT || '',
  getActorId: persistentInstallationId,
});
const HOST = '127.0.0.1';
// 平台分支开关。上游历史代码把「非 Windows」一律当 macOS，Linux 适配时拆成
// IS_MAC / IS_LINUX 两个显式常量，避免 Linux 走进 /Applications、osascript 等分支。
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
// Windows 安装目录（install.ps1 铺、launcher 用、更新替换目标），对应 macOS 的 /Applications/WorkDaddy.app
const WORKDADDY_INSTALL_NAME = PROFILE.appName || (PROFILE.id === 'workbuddy-ai' ? 'WorkDaddy AI' : 'WorkDaddy');
const sessionExportJobs = createSessionExportJobs({
  prepare: prepareSessionExport,
  directory: () => path.join(process.env.WBSWITCH_LAUNCH_HOME || os.homedir(), 'Downloads', WORKDADDY_INSTALL_NAME),
  brand: WORKDADDY_INSTALL_NAME,
});
const WORKDADDY_DIR_WIN = process.env.WBSWITCH_APP_DIR || path.resolve(__dirname, '..');
// 便携标记文件名跟随产品（CodeDaddy.portable / CodeDaddyCN.portable / WorkDaddyAI.portable）。
// 旧包只有 WorkDaddy.portable，保留兼容，避免升级后的旧目录被判成安装版。
const PORTABLE_MARKER_NAMES = [...new Set([(PROFILE.fileBase || 'WorkDaddy') + '.portable', 'WorkDaddy.portable'])];
const IS_PORTABLE_WIN = IS_WIN && PORTABLE_MARKER_NAMES.some((name) => {
  try { return fs.existsSync(path.join(WORKDADDY_DIR_WIN, name)); } catch (_) { return false; }
});
const UI_PORT_BASE = parseInt(process.env.WBSWITCH_PORT || String(profileUiPortCandidates(PROFILE.id)[0]), 10);
const ALLOW_UI_PORT_FALLBACK = !process.env.WBSWITCH_PORT;
let ACTUAL_PORT = UI_PORT_BASE; // 实际监听端口（可能回退到当前 profile 的备用端口）
const UI_PORT_FILE = path.join(DATA_DIR, 'ui-port.json');
const API_TOKEN_FILE = path.join(DATA_DIR, '.api-token');
const DIAGNOSTICS_FILE = path.join(DATA_DIR, 'diagnostics-latest.json');
// 独立面板访问票据：/panel 内嵌完整 API token，任何本机进程直接打开都能拿到；
// 用票据把入口限定为启动器带过来的导航。票据落在数据目录（0600），面板刷新与
// 守护进程重启后仍可用；文件不可写时退回仅 Host 校验，避免把用户锁在面板外。
const PANEL_TICKET_FILE = path.join(DATA_DIR, '.panel-ticket');
function loadPanelTicket() {
  const valid = (value) => /^[a-f0-9]{64}$/i.test(String(value || '').trim());
  try {
    const current = fs.readFileSync(PANEL_TICKET_FILE, 'utf8').trim();
    if (valid(current)) return current;
  } catch (_) {}
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(PANEL_TICKET_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(PANEL_TICKET_FILE, 0o600); } catch (_) {}
    return generated;
  } catch (_) {}
  try {
    const current = fs.readFileSync(PANEL_TICKET_FILE, 'utf8').trim();
    if (valid(current)) return current;
  } catch (_) {}
  // 文件存在但内容损坏：覆盖成新票据，避免一次坏文件让面板永久不可用。
  try {
    fs.writeFileSync(PANEL_TICKET_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(PANEL_TICKET_FILE, 0o600); } catch (_) {}
    return generated;
  } catch (_) {}
  return '';
}
const PANEL_TICKET = loadPanelTicket();
function panelTicketMatches(value) {
  if (!PANEL_TICKET) return true;
  const expected = Buffer.from(PANEL_TICKET, 'utf8');
  const actual = Buffer.from(String(value || ''), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
const BACKGROUND_BLUR_FILE = path.join(DATA_DIR, 'background-blur.json');
const themeTextShadow = require('./theme-text-shadow.js').createThemeTextShadow(path.join(DATA_DIR, 'theme-text-shadow.json'));
const MAX_BACKGROUND_BLUR_PX = 32;
const CREDIT_USAGE_DB_FILE = path.join(DATA_DIR, 'credit-usage.db');
const CREDIT_USAGE_STORE = createCreditUsageStore({ dbPath: CREDIT_USAGE_DB_FILE, profileId: PROFILE.id });
const creditHistorySync = createCreditHistorySync({
  cacheFile: path.join(DATA_DIR, 'credit-stats-cache.json'),
  // 每个账号的 token 签发域可能不同（workbuddy.cn 新链 / codebuddy.cn 旧链）：
  // 按 token 选同域 API host，避免拿错域名被网关统一判 401。
  apiHost: (uid, token) => (typeof apiHostForToken === 'function' ? apiHostForToken(token, PROFILE.apiHost) : PROFILE.apiHost),
  getAccessToken: async (uid) => {
    const refreshed = await refreshAccountBackupToken(uid);
    if (refreshed.error || !refreshed.root || refreshed.rejected === true) throw new Error('账号凭据不可用');
    const auth = refreshed.root.auth || {};
    return wdCompatAuthToken(auth);
  },
});
const CREDIT_USAGE_REFRESH_MS = 15000;
const creditUsageSyncInFlight = new Map();
const WATCH_INTERVAL = 3000; // 文件监听兜底
const BACKUP_DEBOUNCE = 1500; // 备份防抖

// API token 是当前 profile 的本地能力凭证：只注入本地面板页面，不写日志、不回传状态接口。
// 用 wx + 重读避免两个 watchdog 进程启动竞态时各自生成一枚 token。
function loadApiToken() {
  const valid = (value) => /^[a-f0-9]{64}$/i.test(String(value || '').trim());
  try {
    const current = fs.readFileSync(API_TOKEN_FILE, 'utf8').trim();
    if (valid(current)) return current;
  } catch (_) {}
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(API_TOKEN_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(API_TOKEN_FILE, 0o600); } catch (_) {}
    return generated;
  } catch (_) {
    try {
      const existing = fs.readFileSync(API_TOKEN_FILE, 'utf8').trim();
      if (valid(existing)) return existing;
    } catch (_) {}
    // 极端情况下数据目录不可写：只在内存中继续运行；不记录 token。
    return generated;
  }
}

const API_TOKEN = loadApiToken();

// 远程 Sentry 已关闭；本地脱敏诊断详情始终写入日志，不再提供上报开关。
function diagnosticsEnabled() {
  return true;
}

function redactDiagnosticText(value, maxLength = 2500) {
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 2500;
  return String(value == null ? '' : value)
    .replace(/(authorization\s*[:=]\s*)(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s,"']+/ig, '$1[redacted]')
    .replace(/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/ig, '$1[redacted]')
    .replace(/([?&](?:wbSeedToken|seedToken|access_token|refresh_token|token)=)[^&\s"']+/ig, '$1[redacted]')
    // accountSnapshot 是 WorkBuddy 首屏 hydrate 的身份 JSON（uid/昵称/企业信息），
    // 会随导航 URL 进入日志与诊断；整段按查询参数脱敏，不留可还原的片段。
    .replace(/([?&](?:accountSnapshot|oneidAccountId|enterpriseId|enterpriseName|enterpriseUserName|nickname)=)[^&\s"']+/ig, '$1[redacted]')
    .replace(/(["']?(?:accountSnapshot|oneidAccountId|enterpriseId|enterpriseName|enterpriseUserName|nickname)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/ig, '$1[redacted]')
    .replace(/(["']?(?:wbSeedToken|seedToken)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/ig, '$1[redacted]')
    .replace(/(^|[^\d])(1[3-9]\d{9})(?!\d)/g, (match, prefix, phone) => prefix + phone.slice(0, 3) + '****' + phone.slice(-4))
    .replace(/(["']?(?:access.?token|refresh.?token|token|cookie|password|api.?key|secret)["']?\s*[:=]\s*)"[^"\r\n]*"/ig, '$1"[redacted]"')
    .replace(/(["']?(?:access.?token|refresh.?token|token|cookie|password|api.?key|secret)["']?\s*[:=]\s*)'[^'\r\n]*'/ig, "$1'[redacted]'")
    .replace(/(["']?(?:access.?token|refresh.?token|token|cookie|password|api.?key|secret)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/ig, '$1[redacted]')
    .replace(/\b(?:sk|key)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted]')
    .replace(/(\[redacted\])+\]+/g, '[redacted]')
    .slice(0, limit);
}

function shouldPersistBreadcrumb(body, diagnosticsEnabledOverride = diagnosticsEnabled()) {
  const msg = String(body && body.msg || '');
  const includesExceptionDetails = !!(body && body.extra) || /^crash:/i.test(msg);
  return !!diagnosticsEnabledOverride || !includesExceptionDetails;
}

function readUiPortFile() {
  try { return parseUiPortState(fs.readFileSync(UI_PORT_FILE, 'utf8'), PROFILE.id); } catch (_) { return null; }
}

function writeUiPortFile(port, logFn = log) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    replaceFileWithRetry(UI_PORT_FILE, JSON.stringify({
      profileId: PROFILE.id,
      port,
      updatedAt: new Date().toISOString(),
    }) + '\n', 0o600);
    return true;
  } catch (error) {
    logFn(`[http] 保存 UI 端口配置失败: ${error.message}`);
    return false;
  }
}

function isLocalPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      if (available) {
        try { server.close(() => resolve(true)); } catch (_) { resolve(true); }
      } else {
        try { server.close(); } catch (_) {}
        resolve(false);
      }
    };
    server.once('error', () => finish(false));
    server.listen({ host: HOST, port }, () => finish(true));
  });
}

