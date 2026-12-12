#!/usr/bin/env node
/**
 * WorkBuddy 多账号切换器 - CDP 守护进程
 *
 * 方案：通过 Chrome DevTools Protocol (CDP) 直接连接正在运行的 WorkBuddy 桌面应用
 *  （Electron），监听其登录/认证网络事件与页面加载事件，自动把登录信息文件按
 *  account.uid 备份到稳定目录；提供本地 Web 界面一键切换登录账号（把备份复制回
 *  登录信息文件），切换后可通过 CDP 刷新应用窗口。
 *
 * 前提：WorkBuddy 需以 --remote-debugging-port 启动（见 scripts/relaunch-with-cdp.sh）。
 * 若未开启 CDP，守护进程自动降级为文件监听模式，基础备份/切换功能不受影响。
 *
 * 环境变量：
 *   WBSWITCH_AUTH_FILE   登录信息文件路径（默认 CodeBuddyExtension 下 auth/workbuddy-desktop.info）
 *   WBSWITCH_DATA_DIR    备份数据目录（默认 ~/Library/Application Support/WorkDaddy）
 *   WBSWITCH_PORT        Web 界面端口（显式指定时固定；未指定时从 47832 起尝试）
 *   WBSWITCH_CDP_PORT    WorkBuddy CDP 首选端口（被占用时自动切换到 9222-9232/9333）
 *   WBSWITCH_WORKBUDDY_BIN / WBSWITCH_WORKBUDDY_VERSION
 *                         VPC/便携版目标程序路径与可选版本校验
 *
 * 用法: node scripts/daemon.js
 */
'use strict';

const http = require('http');
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { accountIdentity, createSessionAccountResolver } = require('./account-identity');
const { sanitizeSessionCopyError } = require('./session-copy-error');
const { auditAutoCopyConfig, validateDuplicateMergeMembers } = require('./auto-copy-audit.js');
const {
  planSharedPoolDedupe,
  sessionSnapshotFingerprint,
  backupSharedPoolState,
  restoreSharedPoolState,
  mergeRestoredSharedPoolMeta,
  readSharedPoolBackupInfo,
  spaceGroupKey: buildSpaceGroupKey,
  recoverInterruptedRestore,
} = require('./shared-session-pool.js');
const {
  startJournal,
  advanceJournal,
  markJournalFailure,
  readJournal,
  inspectJournal,
  clearJournal,
  collectMessageSnapshots,
  verifyMessageSnapshot,
  verifyMessageSnapshots,
} = require('./shared-pool-journal.js');
const { pollRendererAccount, createOwnershipMigration } = require('./ownership-migration.js');
const {
  quarantineRoot,
  quarantineSessionDir,
  quarantineSessionFiles,
  restoreQuarantinedFiles,
} = require('./session-quarantine.js');
const { isAllowedApiHost } = require('./api-host.js');
const {
  compareVersions,
  releaseVersion,
  selectReleaseAsset,
  linuxDebPrefixesFor,
  parseChecksums,
  verifySha256,
  validateAssetUrl,
  UPDATE_ATTEMPT_TIMEOUT_MS,
  UPDATE_STAGE_TIMEOUT_MS,
  createUpdateAttempt,
  transitionUpdateAttempt,
  failUpdateAttempt,
  getUpdateAttemptTiming,
  isUpdateAttemptActive,
  parseUpdateAttemptReceipts,
} = require('./update-service.js');
const { createSessionSearch } = require('./session-search.js');
const { normalizeSearchRequest } = require('./search-request.js');
const net = require('net');
const { inspectPersona, copyPersona, readPersonaSettings, listPersonaSources, configurePersona, dismissPersonaNotice, syncSharedPersonaForSwitch } = require('./persona.js');
let sessionSync = require('./session-sync.js');
const { createSessionPinSync, readPinsInRenderer, applyPinsInRenderer } = require('./session-pin-sync');
const {createCodeBuddyFiles} = require('./codebuddy-files.js');
const { createAccountCreditCache } = require('./account-credit-cache.js');
const { spawn, spawnSync, execFile } = require('child_process');
const { createWallpaperRotation, updateWallpaperInRenderer, pickWallpaperDirectory } = require('./wallpaper-rotation');
const {
  VIDEO_MAX_BYTES, VIDEO_HEAD_BYTES, VIDEO_LAYER_CSS,
  sniffVideo, resolveVideoFile, videoRootBackground,
  updateVideoInRenderer, disposeVideoInRenderer,
} = require('./wallpaper-video');
const { readClientLaunchSettings, setClientLaunchSettings, getClientLaunchArgs } = require('./client-launch-settings.js');
const { getWorkBuddyLaunchEnv } = require('./workbuddy-launch-env.js');
const { inspectClientTemp, requestClientTempCleanup, runPendingClientTempCleanup } = require('./client-temp.js');
const PROBE_CLIENT_RUNNING = process.argv.includes('--probe-client-running');
const daemonExitIntent = require('./daemon-exit.js');
const {
  INCOMPLETE_PROCESS_ENUMERATION_MESSAGE,
  assertProcessEnumerationComplete,
  assertSameProcessIdentity,
  attachProcessEnumerationMetadata,
  detectWindowsPrivilege,
  detectNativeWindowsPrivilege,
  buildNativeProcessQuery,
  enumerationProcessList,
  filterProcessEnumeration,
  filterVerifiedWindowsProcesses,
  filterVerifiedNodeProcesses,
  parseCimProcessResult,
  parseCimProcessResultDetailed,
  resolveWindowsExecutable,
  sameWindowsInstall,
  isForeignProductInstall,
  officialInstallEntry,
  selectProfileBinary,
  selectRunningProfileBinary,
  selectPreferredDiscoveredBinary,
} = require('./windows-process-boundary.js');
const DAEMON_PRIVILEGE = process.platform === 'win32'
  ? (process.env.WBSWITCH_NATIVE_LAUNCHER === '1'
    ? detectNativeWindowsPrivilege(path.resolve(__dirname, '..'), process.env.WBSWITCH_PROFILE || 'workbuddy-cn')
    : detectWindowsPrivilege())
  : 'standard';
// ws（WebSocketServer）用于 DevTools 代理：Electron 的 CDP server 拒绝带 Origin 的 WS 连接
// （浏览器必带 Origin → DevTools 前端 "websocket disconnected"），daemon 代理中转去掉 Origin
let wsLib = null;
try { wsLib = require('ws'); } catch (_) {
  // 打包到 WorkDaddy.app 内的相对路径（开箱即用）
  const cands = [
    path.join(__dirname, 'node_modules', 'ws'),
    path.join(__dirname, '..', '..', 'scripts', 'node_modules', 'ws'),
    '/Users/h/.workbuddy/binaries/node/workspace/node_modules/ws',
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules', 'ws'),
  ];
  for (const c of cands) {
    try { wsLib = require(c); break; } catch (_) {}
  }
}
// Node 22 提供全局 WebSocket，但 macOS 用户常见的 Node 18/20 没有；app 内置 ws 作为统一兜底。
const WebSocketCtor = globalThis.WebSocket || (wsLib && (wsLib.WebSocket || wsLib));
const {
  AUTH_FILE,
  authDir,
  listAuthRecords,
  currentAuthFile,
  resolveCurrentAuth,
  authResolutionSummary,
  resolveLogoutAuth,
  defaultDataDir,
  logFile,
  ensureDirs,
  readAuthFile,
  parseAuthJson,
  backupCurrent,
  listAccounts,
  migrateAccountIdentities,
  knownAccountIdentities,
  switchTo,
  snapshotAuthFile,
  restoreAuthSnapshot,
  deleteAccount,
  wdCompatText, // [wd-compat]
  wdCompatContainsEncryptedFields, // [wd-compat]
  wdCompatDecryptAuthJson, // [wd-compat] WorkBuddy 5.6+ 字段信封解密
  wdCompatEncryptAuthJson, // [wd-compat] 刷新凭据按原信封加密落盘
  wdCompatAuthToken, // [wd-compat] 仅返回可直接发送的明文 token
  setWdCompatLogSink, // [wd-compat] 让取钥/解密日志落进 daemon 主日志
  normalizeAccountImportJson, // [wd-compat] 明文/信封账号导入归一化
  backupPath,
  updateMeta,
  canonicalWorkspace,
  buildSpaceIndex,
  emptySpaceIndex,
  resolveSessionSpace,
  readAutoCopyConfig,
  getAutoCopyConfigStats,
  getAutoCopyRules,
  dedupeAutoCopySessionRows,
  readSharedSessionPool,
  writeSharedSessionPool,
  setAutoCopyRule,
  setAutoCopyAllSessions,
  isAutoCopySessionSelected,
  getAutoCopySession,
  getAutoCopySessionMembers,
  getAutoCopySessionMemberRecords,
  ensureAutoCopySessions,
  ensureAutoCopySession,
  normalizeAutoCopyLineages,
  mergeAutoCopyLineages,
  addAutoCopySessionMember,
  removeAutoCopySessionMember,
  removeAutoCopyLineageMembers,
  adoptAutoCopySessions,
  moveAutoCopySession,
  removeAutoCopySession,
  removeAutoCopyAccount,
  collectLineageMembersForDelete,
  recordSessionDeletion,
  clearAutoCopyDeletionExclusions,
  releaseSessionDeletionLineage,
  isAutoCopyTargetExcluded,
  getAutoCopyMapping,
  getAutoCopyMappings,
  migrateAutoCopyTargetRevisions: migrateAutoCopyTargetRevisionsFromMeta,
  setAutoCopyMapping,
  deleteAutoCopyMapping,
  workbuddyModelsFile,
  listOfficialModels,
  readOfficialModel,
  readModelBackup,
  deleteOfficialModels,
  listModelBackups,
  backupOfficialModel,
  copyModelBackup,
  editModelBackup,
  deleteModelBackups,
  enableModelBackup,
  importModels,
  checkinDisplayValue,
  getAccountOrder,
  setAccountOrder,
  setAccountNote,
} = require('./lib.js');
const { createThirdPartyImport } = require('./third-party-models.js');
const { extractCreditSegments, sortCreditSegments, mergeCreditSegments, parseEnterpriseUsage, ENTERPRISE_EDITIONS } = require('./credit-segments.js');
const { buildCreditResourceBody } = require('./credit-resource-queries.js');
const { fetchUsageSinceAnchor, startOfLocalDay } = require('./credit-request-usage.js');
const { createCreditHistorySync, historyRange } = require('./credit-history-sync.js');
const { createCreditUsageStore } = require('./credit-usage-store.js');
const { createCodeBuddyRateLimitLogWatcher, RATE_LIMIT_REASON_CODE } = require('./codebuddy-rate-limit-log.js');
const { scanTokenStatsCached, tokenStatsCacheReady, MAX_CACHE_DAYS: TOKEN_STATS_MAX_DAYS } = require('./token-stats.js');
const { planBackupPeriods } = require('./session-owner-ledger.js');
const { classifyCheckinResult, checkinEndpointsForToken, resolveCheckinIdentity } = require('./checkin-result.js');
const {
  DAY_MS: TOKEN_REFRESH_DAY_MS,
  refreshAuthToken,
  shouldRefreshAccessToken,
  normalizeTimestamp: normalizeTokenTimestamp,
} = require('./token-refresh.js');
const { fetchGrowthTodayActive, activateGrowthAccount, fetchGrowthStreak, claimGrowthStreakReward, createGrowthStreakCache } = require('./growth-active.js');
const {
  createDailyProgressCache,
  fetchDailyProgress,
} = require('./growth-daily.js');
const {
  captureException,
  captureMessage,
  persistentInstallationId,
  setTelemetryEnabled,
  telemetryEnabled,
  telemetryEnvironmentOverride,
} = require('./sentry-report.js');
const { createUsageReporter } = require('./usage-report.js');
const { PROFILES, getProfile, profileDataDir, listInstalledModelSources, sharedDataDir, packageNameFor } = require('./profiles.js');
// 账号池互通：只读扫描其他产品的账号备份，导入时按字节复制，不解析 token。
const accountBridge = require('./account-bridge.js');
const plat = require('./platform.js');
const { readWorkBuddyTarget, writeWorkBuddyTarget, buildOfficialTargetFromBinary } = require('./workbuddy-target.js');
const { BINDING, createRendererApiBridge, rendererBridgeSource } = require('./renderer-api-bridge.js');
const { createCodeBuddyNative } = require('./codebuddy-native.js');
const { recoverNativeSession } = require('./codebuddy-native-recovery.js');
const { createCodeBuddySessionStore } = require('./codebuddy-session-store.js');
const { classifyTarget, looksLikeWbFamilyTarget, isTargetForProfile, selectPageTarget, selectIdeTargets } = require('./cdp-targets.js');
const { createAvatarIcon } = require('./avatar-icon.js');
const { createSessionDb, normalizeSessionIdBatch, parameterCount, SESSION_DB_MISSING, SESSION_DB_UNREADABLE } = require('./session-db.js');
// 单独取一次：缺库/读不到标记的导入行被测试逐字锁定，不在那一行里追加导出。
const { invalidateReadCache } = require('./session-db.js');
const { createDirtyIndex } = require('./session-dirty.js');
const {
  createEncryptedExport,
  openEncryptedExport,
  remapSessionArchivePath,
  requiredPassword,
  resolveArchiveTarget,
} = require('./secure-transfer.js');
const { writeSessionTransfer, readSessionTransfer, receiveSessionUpload, createSessionExportJobs } = require('./session-transfer.js');
const { forkedTitle, planForkAtMessage } = require('./session-fork.js');
const { pipeline: transferPipeline } = require('node:stream/promises');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const { parseUiPortState, profileUiPortCandidates } = require('./ui-port.js');
const {
  CAPABILITIES: AUTOMATION_CAPABILITIES,
  SCHEMA_VERSION: AUTOMATION_SCHEMA_VERSION,
  AGENT_EXAMPLES: AUTOMATION_AGENT_EXAMPLES,
  capabilityText: automationCapabilityText,
  agentBridgePaths,
  ensureAgentBridge,
  createAgentRequest,
  importAgentInbox,
  readAutomations,
  writeAutomations,
  validateTask,
  createSafetyReviewTask,
  executeTask,
  canManuallyRunTask,
  taskMatchesEvent,
  createScheduleTicker,
  taskNeedsPanelClosed,
  stepsContainCheckin,
  taskIsPassiveCleanup,
  isSupportedTaskSchema,
  isTaskCompatible,
  configureAutomationRuntime,
  installBuiltinTask,
  removeBuiltinTasks,
} = require('./automation.js');
const {
  ACCOUNT_SCOPE_KEY: AUTOMATION_ACCOUNT_SCOPE_KEY,
  readAccountAutomations,
  readAccountAutomationsForDisplay,
  taskAccountUids: automationTaskAccountUids,
  selectScheduledTaskAccount,
  isScheduledTask: automationIsScheduledTask,
  readAutomationSyncSettings,
  writeAutomationSyncSettings,
  markOfficialAutomationsSeen,
  syncAutomationsToAccount,
  moveAutomationsToAccount,
  scopeTaskToAccount,
} = require('./automation-account-sync.js');

const { assertAccountRequestUrl, createTaskState, cancellableWait, createRendererGate, probeSessionReceipt, probeCodeBuddySessionReceipt, receiptState } = require('./automation-runtime.js');
const { normalizeAutomationModelId, selectAutomationModel, verifyAutomationModel, restoreNewTaskModelPreference } = require('./automation-model.js');
const acquireAutomationRenderer = createRendererGate();
const acquireAutomationInput = createRendererGate();
let automationInputActive = false;

const { previewPackage, PACKAGE_FORMAT_VERSION } = require('./automation-packages.js');
const { exportTasks, importTasks, readTransferBody } = require('./automation-transfer.js');
const { createAutomationDiscovery } = require('./automation-discovery.js');
const { createAutomationLikesClient } = require('./automation-likes.js');
const { createOfficialAutomationSync } = require('./official-automation-sync.js');

const { createAutomationNotifier } = require('./toast-options.js');
const { runCompletionReport, probeAccountCompletion } = require('./completion-report.js');
const { createPrimaryAccountStore } = require('./primary-account.js');
const PROFILE = getProfile();
function isCodeBuddyProfile() { return !!PROFILE && PROFILE.kind === 'codebuddy'; }
// WorkBuddy 的数据目录可能被用户迁移（.workbuddy 变成指向其他盘的通道/目录），
// 也可能出现升级后宿主把 workbuddy.db 放到其它候选位置的情况。配置路径没有
// 会话库时，在常见位置与数据目录内做一次有界探测，避免把「有会话但路径变了」
// 显示成「会话库尚未生成」。
function detectWorkBuddyDataRoot(profile) {
  if (!profile || profile.kind !== 'workbuddy' || !profile.dataRoot) return null;
  const hasDb = (root) => {
    try { return fs.statSync(path.join(root, 'workbuddy.db')).isFile(); } catch (_) { return false; }
  };
  if (hasDb(profile.dataRoot)) return profile.dataRoot;
  // 只在当前产品自己的数据目录内找，绝不跨产品试探：workbuddy-cn 的 ~/.workbuddy
  // 与 workbuddy-ai 的 ~/.workbuddy-ai 是两套账号数据，互切会读错账号/写坏共享池。
  const skip = new Set(['node_modules', 'projects', 'sessions', 'file-history', 'tasks', 'logs', 'cache', 'Cache', 'backup', 'Backup', 'trash', 'Trash', 'extensions', 'plugins']);
  const scan = (dir, depth) => {
    if (depth > 2) return null;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return null; }
    for (const entry of entries) {
      if (!entry || !entry.isDirectory() || skip.has(entry.name) || entry.name.startsWith('.')) continue;
      const child = path.join(dir, entry.name);
      if (hasDb(child)) return child;
    }
    for (const entry of entries) {
      if (!entry || !entry.isDirectory() || skip.has(entry.name) || entry.name.startsWith('.')) continue;
      const found = scan(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return scan(profile.dataRoot, 0);
}
const DETECTED_WORKBUDDY_ROOT = detectWorkBuddyDataRoot(PROFILE);
// 日志缓冲区要到模块后半段才初始化，这里先挂起提示，等 log() 可用后再写盘。
let pendingSessionRootNotice = '';
if (DETECTED_WORKBUDDY_ROOT && DETECTED_WORKBUDDY_ROOT !== PROFILE.dataRoot) {
  const configuredRoot = PROFILE.dataRoot;
  // 只修正会话库路径，不改 dataRoot/modelsFile：账号凭据、模型清单仍在原目录，
  // 避免把共享的 PROFILES 对象改脏导致两个产品互相串数据。
  PROFILE.sessionDb = path.join(DETECTED_WORKBUDDY_ROOT, 'workbuddy.db');
  pendingSessionRootNotice = '[sessions] 会话库位于数据目录的嵌套位置，已切换: ' + PROFILE.sessionDb + '（原配置: ' + path.join(configuredRoot, 'workbuddy.db') + '）';
}
const DATA_DIR = defaultDataDir();
// 自定义头像 → 程序图标：产物落 DATA_DIR/avatar-icon，只改 ico/icns、快捷方式与 .desktop
const AVATAR_ICON = createAvatarIcon({
  dataDir: DATA_DIR,
  profile: PROFILE,
  platform: process.platform,
  scriptsDir: __dirname,
  log,
});
// 窗口图标（HICON）每次启动都会回到程序自带图标，所以配置存在时在启动后重新贴一次，
// 用户不用再点一次「生成」。这里必须走异步 apply（内部用 spawn 调 powershell / rcedit），
// applySync 是 spawnSync，会把整个事件循环按住十几秒。
// 8000ms 时窗口常常还没建出来（apply 返回 platforms.windows === false，且 cdp.port 可能还是 0），
// 只有这种情况才在启动后 20 秒补跑一次；补跑仍失败就静默放弃，不排第三次。
if (process.platform === 'win32') {
  try {
    if (AVATAR_ICON.readConfig()) {
      const startedAt = Date.now();
      const heal = (delayMs, canRetry) => {
        const timer = setTimeout(() => {
          Promise.resolve()
            .then(() => AVATAR_ICON.apply({ cdpPort: cdp.port || 0 }))
            .then((result) => {
              const platforms = (result && result.platforms) || {};
              if (canRetry && platforms.windows === false) heal(Math.max(0, 20000 - (Date.now() - startedAt)), false);
            })
            .catch(() => {});
        }, delayMs);
        if (timer.unref) timer.unref();
      };
      heal(8000, true);
    }
  } catch (_) {}
}
// 本地跨账号会话检索：独立索引库，绝不写入官方 sessions.db。
// listSessions 只读取未删除、非后台自动化会话的元数据；正文由索引器按需读取 JSONL。
const SESSION_SEARCH = createSessionSearch({
  dbPath: path.join(DATA_DIR, 'session-search.db'),
  dataRoot: PROFILE.dataRoot,
  listSessions: () => sqliteQuery(
    'SELECT id, user_id, title, custom_title, cwd, updated_at, last_activity_at ' +
    'FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 ' +
    'ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC;'
  ),
  log,
});
const codeBuddyFiles = PROFILE.kind === 'codebuddy' ? createCodeBuddyFiles({root: PROFILE.historyRoot, sync:sessionSync, resolveAccountUid: uid => assertSessionAccountIdentity(uid)}) : null;
if (codeBuddyFiles) sessionSync = codeBuddyFiles.sync;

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
const thirdPartyModels = createThirdPartyImport({ targetFile: workbuddyModelsFile(), dataDir: DATA_DIR });
const primaryAccountStore = createPrimaryAccountStore(DATA_DIR, (uid) => fs.existsSync(accountBackupFile(uid)));
// 版本号：改动 daemon/inject/theme-patches/builtin 资产后递增，launcher 检测到运行中版本不一致会强制用 app 内置代码重启
// 0.6.6：品牌 HelloBuddy→WorkDaddy 期间版本号未递增，旧 HelloBuddy daemon 会被 launcher 误判为"同版本"而不重启，导致旧代码继续注入；递增后强制升级
// 0.6.7：新增「关于」tab（/api/about + __WBS_VERSION__ 注入）；必须递增，否则旧 daemon 不重启、面板看不到关于页
// 0.6.8：关于页精简（只留版本 + GitHub 链接），仓库改为 github.com/M87shaonv/workdaddy-M87，去掉 logo/原理/平台/运行时
// 1.0.0：正式统一版本号（Info.plist / daemon / dmg 对齐 1.0.0），关于页改单行紧凑布局
// 1.0.1：自动更新（业界标准链路：GitHub Releases API 检查 → dmg 下载+SHA256 校验 → 辅助脚本替换 → relaunch）
// 1.0.2：代码块容器 /.cb-markdown-pre-container 毛玻璃 + chat widget 容器毛玻璃 + 表头半透明（theme-patches patch-77/78）
// 1.0.3：欢迎页隐藏暂存提示词按钮（inject isWelcomePage）；chat widget 预览 iframe 背景透明（patch-80 + inject 同源注入兜底）；
//       默认主题改为「WorkBuddy 默认主题」（首次初始化/面板回退不再指向 nebula）
// 1.0.4：macOS dmg 打包修复（launcher 可执行位）
// 1.0.5：修复自动更新「缺少解包后的新应用」——下载阶段只落 .dmg 从未解包，
//       applyUpdate 现改为在安装前调用 extractAppFromDmg 解出 WorkDaddy.app（幂等），
//       解包函数亦增强（清理残留挂载点、只读挂载、校验 dmg 内存在 WorkDaddy.app）
// 1.0.5（修复版打包）：修复 Windows 自动更新三大卡死根因，让「更新已启动，WorkDaddy 即将重启」
//     到真正更新完成：
//     ① daemon spawn powershell 曾被 detached:true + stdio:'ignore' 拉起，PowerShell 5.1（console 程序）
//       在 detached（无控制台）下宿主静默退出、-File 脚本从不执行 → apply.log 永不生成、替换永不发生；
//     ② 即便去掉 detached，Node 在 Windows 上给子进程套的 Job Object 会在 daemon 退出时（KILL_ON_JOB_CLOSE）
//       连带杀死 powershell，替换中断在「停止 watchdog」一步；
//     ③ 发布包内曾混入非 ASCII 文件名（安装失败自主解决提示词.txt），Windows .NET Expand-Archive 解压时
//       文件名解码成非法字符直接抛「路径中具有非法字符」→ 备份/替换/回滚全部失效。
//     修复：更新脚本改由 wscript.exe（GUI 子系统）+ apply-update.vbs 中介经 ShellExecute 启动独立进程树，
//     daemon 随即自我退出释放文件锁；apply-update.ps1 对 watchdog 与端口进程一律按 PID 精确结束，
//     避免连坐自身；打包脚本 build-win-zip.sh 增加非 ASCII 文件名守护，杜绝中文/特殊字符条目进入安装包。
//     另：daemon 单实例锁、启动竞态修复、注入结果校验与本地诊断快照；
//       修复跨平台自动更新并展示按到期时间拆分的积分明细
// 1.0.7：兼容无全局 WebSocket 的 Node 18/20，使用内置 ws 建立 CDP
// 1.0.8：Windows 数据目录锁文件遇到权限/残留 ACL 时，降级到用户临时目录锁，避免 daemon 未捕获退出
// 历史：去除 launchd 重定向造成的重复日志，并记录 launcher 选择的 Node 运行时
// 1.0.9：诊断快照中的常见 token 字段脱敏
// 1.0.10：daemon.log 按 10 MB 滚动保留最近 3 份，避免长期运行无限增长
// 1.0.11：「登录新账号」新增「无感登录」（OAuth state 轮询采集，流程同 workbuddy-switch），
//         不退出 WorkBuddy 即可把新账号入库；/api/open-url 供系统浏览器打开授权页
// 1.0.12：修复旧 daemon 与新版使用同一 build 标识导致启动器复用旧内存代码；
//         账号切换始终使用 JSON 替换 + CDP 刷新，不退出 WorkBuddy
// 1.0.13：Windows 安装/更新释放 launcher.cmd 文件锁；延长 CDP 启动等待；
//         补充便携版 WorkBuddy 路径探测，并在重启后恢复主窗口
// 1.0.14：自动更新使用独立尝试记录、严格脚本退出码、安装后 daemon 校验；
//         macOS 不再把更新目标硬编码为 /Applications/WorkDaddy.app
// 1.0.15：会话/空间自动复制规则，切换账号后异步幂等复制并提供进度状态
// 1.0.16：全局会话 lineage、迁移/删除清理、快速切换复制队列与任务组只读
// 1.0.17：会话摘要去重统计与本地模型备份/启用管理
// 1.0.18：模型页展示脱敏详情，支持官方/本地模型批量操作及本地备份复制/编辑
// 1.0.19：官方模型批量删除、模型卡片稳定布局与固定 650px 面板
// 1.0.20：模型卡片悬浮操作、官方连通测试、完整长度脱敏 API Key
// 1.0.21：模型页改为当前/备选模型列表风格，去除刷新入口并优化字段排版
// 1.0.15：新增「免打扰」模块（增强页）：基于 WorkBuddy 官方 sandbox 配置通道的 5 个开关，
//        写入 ~/.workbuddy/settings.json 的 sandbox 域（excludedCommands/extraAllowWrite/
//        批量删除阈值/删除保护）+ 弹窗自动点允许兜底（含审计）。
// 1.0.16：修复免打扰「自动点允许」在 WorkBuddy AI 端无效：AI 拦截卡选项按钮带序号前缀
//        （「1允许」「2本次会话内始终允许」）导致 once 匹配落空；文件/敏感路径拦截文案
//        （「检测到受保护文件修改」等）不含旧关键词表导致语境校验失败。改为按钮文本
//        规范化 + 加入「允许+拒绝」决策组结构化语境（自动排除积分/资费确认弹窗，绝不
//        自动扣费），并在禁用按钮/点击异常处加护栏，避免误触与渲染进程异常。
// 1.0.17：Windows 退出失败时对剩余 PID 请求一次提权 taskkill；HTTP 异步响应增加幂等保护，避免重复写 headers。
// 1.0.18：Windows 更新包缺少 apply-update.vbs 时，在可写更新目录生成运行时桥接，避免更新直接失败。
// 1.0.19：更新缓存按 daemon/应用版本校验后再复用；补强 Windows 客户端路径探测。
// 1.0.20：修复标准工作区被误判为任务会话；复制文件时跳过源目录到自身子目录的无效操作。
// 1.0.21：按个人中心四类资源查询积分；合并同一赠送包的多条额度记录。
// 1.0.22：对齐 WorkBuddy v2 全量资源接口，避免 PackageCodes 白名单漏掉赠送/付费额度。
// 1.0.23：手动注入确认组件已挂载；注入失败不再让 Windows launcher 假报成功。
// 1.0.24：下载尚未收到数据时隐藏 0 B/s 和未知剩余时间文案。
// 1.0.9：WorkBuddy / WorkBuddy AI profile 隔离；修复 Windows launcher 的本地端口探测、
//        AI 端 CDP 误连国内端、watchdog 路径和退出确认问题。
// 1.0.13：下载使用唯一临时文件并在校验通过后原子替换，防止并发更新造成 ENOENT。
// 1.0.25：会话删除仅作用于数据库匹配记录，并在清理失败时保留可重试的数据库记录。
// 1.0.26：Windows launcher/logout 取消脚本提权与镜像名结束，只操作同安装目录的已验证 PID。
// 1.0.27：会话数据库查询在原生 SQLite 与 CLI fallback 上统一使用绑定参数。
// 1.0.28：诊断遥测和完整渲染器日志改为显式 opt-in，移除输入框内容调试落盘，
//         并修正文档与打包排障提示中的网络、隐私和用户同意边界。
// 1.0.25：持续会话模块（会话异常中断 Auto-Continue）：写入 app-config.customPrompt 指令块 + 开关状态 API。
// 1.0.31：launcher 注入请求支持后台重试；daemon 复用同一轮手动注入，避免 renderer 未就绪时报假错。
// 1.0.39：暂存队列按稳定 item id 识别，避免普通提示词被误判；异步清空增加输入内容守卫。
// 1.0.40：关于页诊断开关简化、备选模型改名后按新名称重分组、自动复制规则触发修复。
// 1.0.41：workspace 自动复制键保留 Windows 原始路径大小写，与 macOS 行为一致。
// 1.0.43：企业账号积分查询（对齐官方 AuthProductCoordinator.getAccountUsage 分流）：
//         enterpriseId 非空（或 type ∈ {ultimate, exclusive}）→ 调 get-enterprise-user-usage
//         （带 X-Enterprise-Id/X-Tenant-Id），limitNum===-1 显示「不限量」，否则剩余=limitNum-credit；
//         老备份缺 enterpriseId 时从 /console/accounts 补拉一次；个人账号路径不变。
// 1.0.46：Windows 持续扫描仍有消息文件但 cwd 被删除的会话工作目录；只创建
//         数据库已有记录且能在 WorkBuddy 数据目录中找到会话载荷的目录，不改数据库和消息文件。
// 1.0.47：自动复制按 lineage 成员做第二重幂等校验，映射丢失时复用已有目标会话。
// 1.0.48：Windows 自动更新优先静默安装同 profile Setup.exe，旧 ZIP 作为兼容回退。
// 1.0.49：主题 CDP 应用增加异常回读/重试，失败主题不再覆盖已保存主题。
// 1.0.18：主题应用在页面刷新/切换期间自动重连 CDP，并补充失败诊断。
// 1.1.0：Windows launcher 固定传递 profile UI 端口；显式端口冲突时不再递增到相邻 profile。
// 1.1.2：当前登录账号通过官方请求用量接口增量同步；SQLite 按账号持久化，并为所有账号回显今日用量缓存。
// 1.1.3：账号面板稳定置顶当前登录账号。
// 1.1.5：区分“当天已同步但用量为零”和“从未同步”，已同步零用量显示 0.00。
// 1.1.6：今日用量标签复用积分 AI 图标，并统一展示文案。
// 1.1.7：Windows 启动可靠性、profile 隔离 UI 端口、原子配置写入和 CIM 竞态修复。
// 1.1.8：签到只接受明确成功响应并写入 SQLite；悬浮球释放时增加阻尼回弹。
// 1.1.9：签到请求进行中仍立即展示已确认的今日签到标记。
// 1.1.10：账号支持选择性导出；会话和快捷短语支持强制密码加密导入导出。
// 1.1.11：会话导入成功后通过 CDP 刷新 WorkBuddy 窗口，使新会话立即载入。
// 1.1.12：VPC/便携版可通过用户数据目录配置 WorkBuddy 路径与版本。
// 1.1.14：Windows 安装器依赖改为仅在 Windows 更新分支加载，避免 macOS daemon 启动失败。
// 1.1.15：新版 WorkBuddy 按 DOM/队列能力适配，不再把新版布局等同于 AI profile。
// 1.1.16：元素检查器改为 WorkDaddy 插件内弹窗，支持 DOM 树、悬停高亮和重叠元素浏览，不再提供独立页面。
// 1.1.24：6 号官方壁纸替换为新默认图；消息导航与机器人瞳孔改为悬浮毛玻璃。
// 1.1.25：内置官方壁纸更新时刷新数据目录旧副本；新 profile 默认启用 WorkDaddy 壁纸主题。
// 1.1.26：daemon 启动 30 秒后补签，并将全账号签到兜底周期缩短为 1 小时。
// 1.1.27：修复 Windows 原生启动路径发现、旧托管 Node 升级和首次会话播种失败；补充脱敏启动诊断与匿名安装 ID。
// 1.1.28：Windows 安装向导支持选择并锁定 WorkBuddy 客户端，企业版使用进程级环境变量 CDP。
// 1.1.28：修复首次会话播种的 profile 目录缺失，以及 native lifecycle helper 误计自身进程。
// 1.1.29：自动复制会话按 lineage 内最新消息文件做双向全成员同步，避免跨账号往返后历史分叉。
// 1.1.30：会话页支持独立的全量自动复制覆盖开关，新会话在切换账号时自动进入幂等复制计划。
// 1.1.30：新增「今日活跃」查询接口（成长中心热力墙 is_active），复用签到 Bearer 鉴权与 profile 归属域名。
// 1.1.31：支持用备份账号 token 独立创建 cloud conversation 并发送最小 prompt，不切换当前登录账号。
// 1.1.32：主题页支持独立调节背景毛玻璃模糊程度。
// 1.1.33：按账号和 lineage 折叠历史重复会话，避免全量自动复制后两账号计数分叉。
// 1.1.34：签到前惰性刷新 access token，并按日使用 refresh token 保活所有备份账号。
// 1.1.35：认证解析优先官方固定 auth 文件（消除多 lastLogin 残留的切换歧义）；积分接口
//         401 归类为「登录身份过期」并返回结构化 401；语言选择器移入「关于」页。
// 1.1.37：修复 legacy 账号切换失败——无文件记录的旧账号无条件写回官方固定登录文件，
//         固定文件名（workbuddy-desktop.info）跨认证通道可交替覆盖，个性化文件名保留通道校验。
// 1.1.38：备份扫描禁止历史存档覆盖有效备份（s 身份过期事故根源）。
// 1.1.39：账号脱敏状态按 profile 持久化；WorkDaddy 触发页面重载后在主执行上下文创建时提前注入。
// 1.1.40：跨账号重载跟随新主 frame，并在会话自动复制占用事件循环前等待组件实际挂载。
// 1.1.41：后台会话自动复制在文件边界让出 I/O；账号重载期间暂停复制，优先完成组件挂载。
// 1.1.42：删除账号时同步清理旧版 HelloBuddy 迁移源，避免重启后账号备份复活。
// 1.1.43：更新缓存只保存发布信息，每次按当前 daemon 版本重新判断，避免同版本重复提示。
// 1.1.45：导出使用 gzip + AES-GCM v3，导入兼容 v2；页面刷新失败不阻塞导入响应。
// 1.1.46：删除会话按 lineage 级联删除其他账号的同源副本（DB+消息文件+复制规则），
//         修复「删除某账号会话后切走再切回，auto-copy 把副本复制回来导致会话复活」。
// 1.1.47：会话导入返回逐条失败原因，导入结果停留在弹窗供用户查看。
// 1.1.48：会话导入不再自动刷新页面，结果弹窗曾提供手动刷新入口。
// 1.1.49：会话导入完成后完全不刷新页面，只展示导入结果并由用户关闭弹窗。
// 1.1.50：新增 /api/cdp-click 真实鼠标点击（CDP Input.dispatchMouseEvent）——官方侧栏/确认
//         类 UI 拒绝 isTrusted=false 的 click()，仅原生输入可触发；供自动批准等链路使用。
// 1.1.51：Rule1/Auto-Continue 完成标记由零宽字符改为 Markdown 引用定义 [wbs-reply-done]: #
//         （零宽会被官方存储链路转义成字面 \u200b 显形）；inject 完成检测同步兼容。
// 1.1.52：新增声明式自动化任务中心、任务执行器和 DOM/HTTP 基础能力路由。
// 1.1.53：自动化复用内部 DOM 检查器，补齐可执行能力协议并扩宽面板与接口说明。
// 1.1.54：修复接口协议弹窗宽度被通用样式覆盖，并补全 agent 使用的纯文本协议参考。
// 1.1.55：自动化协议落盘到 profile 持久目录；新增受校验的 Agent 任务收件箱和示例任务创建入口。
// 1.1.56：欢迎页 Agent 输入检测忽略 Slate 占位节点；自动化拾取器与私有 debug 拾取器完全隔离。
// 1.1.57：自动化 DOM 能力支持开放 Shadow DOM；新增逐步骤运行日志和任务编辑弹窗。
// 1.1.58：自动化页面加载和账号切换统一为 pageReady 生命周期触发。
// 1.1.59：自动化日志支持按任务清除已结束运行记录。
// 1.1.60：账号循环支持真实切换账号并在结束后恢复原账号。
// 1.1.61：自动化发送复用官方发送按钮链路，避免仅输入未提交。
// 1.1.62：自动化任务运行中显示停止按钮并可中断等待回复。
// 1.1.63：快捷短语/自动化发送优先命中新版官方 cr-send-button，避免输入后未提交。
// 1.1.64：发送按钮定位的国际化选择器与 daemon 保持一致，避免源码检查误判。
// 1.1.65：自动化会话发送前确保进入新版 WorkBuddy 新建任务页。
// 1.1.66：新版侧栏 tab 共用 conversation-list-tab-button-box，改用文字确认新建任务。
// 1.1.67：项目页存在普通 composer 时仍强制定位并点击新建任务 tab。
// 1.2.17：会话完成后的积分段轮换建议：刷新当前账号，候选账号只读内存缓存。
// 1.2.18：Token 统计支持账号、模型、预设时间和日期范围筛选，诊断信息折叠展示。
// 1.2.19：Token 历史统计落盘缓存，今日记录按文件变化增量更新。
// 1.2.20：Token 查询收紧至 90 天，搜索使用固定尺寸蒙层并统一紧凑数字格式。
// 1.2.21：Token 扫描从 sessions 表恢复日志账号归属并重建旧缓存，修复按账号筛选为空。
// 1.2.22：Token 缓存改为日期/账号/模型聚合结果，打开面板时复用缓存并仅增量读取今日变更文件。
// 1.2.23：临时支持会话完成后强制弹出账号切换提示，供交互验收。
// 1.2.24：账号轮换恢复真实积分段消耗检测，仅推荐缓存中到期时间最近的可用账号。
// 1.2.25：首页弹窗任务补齐成长/活动入口，并按 renderer 页面身份修复重连后的 pageReady 触发。
// 1.2.26：无效账号备份不再显示可点击的切换按钮，导入路径拒绝写入无效认证数据。
// 1.2.27：CodeBuddy 原生会话丢失时，在安全存储恢复后自动从已确认备份恢复，退出登录保留显式抑制标记。
// 1.2.28：Windows 更新安装器启动幂等，避免下载完成后的按钮竞态重复拉起 Setup.exe。
// 1.2.43：自动化支持从 GitHub/Gitee 发现、缓存、去重并导入公开任务；签到不再作为内置任务安装。
// 1.2.44：会话复制不再拆分重复血缘，缺失登记时认领已有副本；会话页显示可恢复进度，用量统计弹窗改版。
// 1.2.45：自动化协议 V2 增加通用运行上下文、TTL/UUID/数值能力；账号页增加每日任务三环进度。
// 1.2.46：成长计划跟随官网 V2 任务与 Buddy 解锁状态，避免旧任务和旅行状态误导。
// 1.2.47：成长圆环悬浮时刷新单账号，展示刷新状态、连续登录奖励档位与剩余天数。
// 1.2.48：成长状态改为任务进度环与旅行状态点，并补充盲盒、抽奖可用次数。
// 1.2.49：成长状态改为猫咪液位徽章，旅行中展示实时归来倒计时。
// 1.2.50：成长悬浮层增加任务明细，猫咪图标校正方向并支持悬浮层内停留。
// 1.2.51：任务明细补充做法、截止与奖励，识别待领取礼物和补登卡，并合并连续登录控件。
// 1.2.52：成长任务支持在悬浮层内直接接取，并在完成后同步最新任务状态。
// 1.2.55：成长弹窗支持开启盲盒与抽奖并提示奖励，收敛成长/用量统计 primary 色使用。
// 1.2.56：成长任务补齐说明与标签、已领取折叠、Buddy 派出，并把用量柱状图改为面积折线图。
// 1.2.102：新建任务挂载会话后按会话控制器确认模型，不再误用新建任务偏好校验。
// 1.2.103：发送按钮点击后由回执阶段重试确认正式会话模型，避开新建任务挂载竞态。
// 1.2.104：同步会话时跳过本机 modify_backup，避免无用途的回滚副本拖慢切号。
// 1.2.105：自动同步移除重复大小预扫描，并区分已检查字节与实际写入字节。
// 1.2.106：普通切号不再等待注入确认；自动同步使用有限并发并实时报告写入字节。
// 1.2.107：自动同步对未变化会话使用持久化轻量指纹，跳过重复快照扫描。
// 1.2.108：自动同步热路径改用固定路径标记与源/目标数据库版本，避免重复枚举项目目录。
// 1.2.109：暂停持久化指纹快路径，恢复完整会话比较，避免旧映射误判。
// 1.2.110：并发自动同步按会话独立汇总实际写入字节，避免统计竞态漏计。
// 1.2.112：自动化发送支持新版 textarea 输入框，并只聚焦当前可见的输入区。
// 1.2.114：自动同步命中稳定行版本与文件元数据指纹时直接跳过完整快照扫描。
// 1.2.115：自动同步未变化快路径只比较源/目标会话行修订号，避免逐会话遍历全部项目目录。
// 1.2.116：会话同步写入前只检查本次源/目标会话，避免无关忙会话拦截同步。
// 1.2.117：新用户首次初始化默认使用浅色主题，已有主题设置保持不变。
// 1.2.118：多账号自动同步避免重复写入元数据，并兼容跨账号 lineage 的稳定 revision。
// 1.2.119：无变化同步规划不再等待 renderer 注入，只有实际复制时才等待就绪。
// 1.2.122：首次复制到没有物理副本的账号使用同步快照路径，避免异步文件校验链路拖慢全量初始化。
// 1.2.123：自动复制映射保存目标数据库实际 revision，避免未变化会话反复进入完整快照校验。
// 1.2.124：启动时批量校准旧目标 revision，避免历史映射让未变化会话重复进入规划。
// 1.2.128：5.6 会话同步对瞬态冲突进行延迟重读，避免一次投影抖动生成 branchCopy 重复会话。
// 1.2.129：自动同步跳过会话内符号链接；归档导入允许配置的数据根是目录链接。
// 1.2.130：自动化等待按本轮会话回执绑定消息；空消息会话复制失败不阻断自动化切号。
// 1.2.131：WorkBuddy 5.6 乐观 user 消息换正式 ID 时按稳定 requestId 继续等待。
// 1.2.140：稳定映射自动清理历史生命周期脏标记，避免无变化切换进入同步 worker。
// 1.2.141：已建立 dirty baseline 后忽略历史 lineage revision 漂移，并确认官方会话导航结果。
// 1.2.142：忽略激活引起的会话生命周期漂移，拒绝切号后的旧脏通知，并按目标账号恢复同步状态。
// 1.2.143：内容相同的激活会话刷新映射并清除旧脏标记；缺失映射时复用已有目标会话，避免重复创建。
// 1.2.144：删除会话允许一次处理超过 100 个 ID；其他批量接口仍保留原有上限。
// 1.2.147：忽略会话激活日志的 session-meta 记录，避免反向切换误报导入；刷新指纹缓存版本。
// 1.2.145：识别仅 updated_at 的激活漂移，清除无变更脏标记；无结果任务不再弹同步进度窗口。
// 1.2.126：5.6 加密账号改为密文原样备份、内存解密；导入兼容明文 token，
//          刷新结果不把解密后的 token 写回加密备份。
// 1.2.188：关闭主题接管时跟随 WorkBuddy AI 的原生 agent-ui-theme，避免旧快照覆盖官方浅色/深色选择。
// 1.2.189：毛玻璃底色等待移至 daemon，避免后台页面定时器节流拖延开关和壁纸加载。
// 1.2.191：CodeDaddy 共用完整面板，通过本机 CDP 适配通信、原生登录态和会话缓存。
// 1.2.10：合并会话、用量、启动器及 CodeBuddy IDE 注入重试与积分刷新修复。
// 1.2.11：IDE workbench 共用完整面板后修正浮层确认探针（认 .wbs-root）；
//         原生账号菜单去重样式移入完整面板注入路径，修复"多个头像"回归。
// 1.2.11：手动同步（copy/migrate）当前账号后 Page.reload IDE workbench——
//         扩展宿主 indexCache（TTL 5min）不因外部写 index.json 失效，侧边栏
//         此前要等缓存过期或重启才显示同步的会话。
// 1.2.11：账号切换刷新只依赖页面重载与同步完成后的列表刷新，避免官方列表重复合并。
// 1.2.13：CodeDaddy 用量统计改为扫描官方历史树（含客户端已删除与无登记的会话，
//         按拥有目录归属账号），弹窗增加刷新按钮，修复部分日期 Token 记为 0；
//         Token 统计复用 15s 内的枚举结果并跳过无变化缓存重写，积分历史同步
//         改为节流落盘（任务结束前强制写一次）。
// 1.2.14：隐藏 WorkBuddy 后台定时任务、收紧会话删除锁，并在账号切换时重建 renderer 首屏 accountSnapshot。
// 1.2.14：自动化发送点击触发页面重渲染时，忽略已执行点击返回的 Promise was collected，
//         继续等待本轮会话回执，避免把已发送消息误报为失败。
// 1.2.15：补充侧栏会话变化检测，保留多账号同步资格，避免旧会话漏同步及首个目标消费更新标记。
// 1.2.16：首页弹窗清理任务跨页面重跑时复用任务级 toast，避免重复点击新建任务堆叠相同提示。
// 1.2.17：模型限流记录在守护进程侧跨账号去重，避免同步会话的历史 429 重复归属。
// 1.2.18：检测客户端更新后丢失 CDP，并提供安全退出后的一键恢复入口。
// 1.2.18：自动化 session.create 可选 cwd（绝对路径）/ workspace（侧栏工作区名）指定新会话
//         工作目录；工作区不存在或绑定校验不通过时拒绝发送，不退回默认目录。
// 1.2.20：CodeBuddy 原生安全存储不可用时保护已有加密会话，并给出钥匙串/密钥环修复提示。
// 1.2.30：/api/status 的客户端运行状态改为后台定时刷新 + 请求直读缓存。Windows 上
//         safeClientRunning() 会冷启 PowerShell 做 CIM 进程枚举（实测 2.4-6.7s），
//         在请求线程里执行会把状态接口拖到远超 launcher HTTP 发现预算的程度，温启动
//         时 launcher 发现不到已在监听的 daemon，误选备用 UI 端口后失败退出。
//         launcher 的 httpGet 预算同步对齐到 HTTP_GET_TIMEOUT_MS；Windows app.asar
//         页面归属与 CDP 目标等待窗口也同步修复。
// 1.2.35：账号页合并加密备份 token 刷新后的有效期快照，并按自然日限制成功刷新一次。
// 1.2.37：新版账号个性化设置支持确认复制、备份及 CDP 刷新，兼容旧版全局目录。
// 1.2.38：防止 --probe-client-running 探测进程再次派生探测进程；监控仅由持有单实例锁的 daemon 启动。
// 1.2.39：限制 macOS pgrep 探针和父进程等待时间，避免系统过载时探针长期堆积。
// 1.2.40：周期性客户端运行探测改用 tasklist 轻量存在性检查（不经 WMI），CIM 进程查询加 -Filter 服务端过滤，刷新间隔 5s→15s（可用 WORKDADDY_CLIENT_REFRESH_MS 覆盖）；完整 CIM 验证仅保留给 /api/client/relaunch 等用户主动操作。
// 1.2.41：会话工作目录巡检跳过已失效的卷，同一卷根只提示一次，卷恢复后自动继续修复。
// 1.2.42：账号设置支持共享身份与记忆，切换时同步最新档案并保留覆盖前备份。
// 1.2.44：精简来源选择文字，明确共享范围仅限身份与本地记忆。
// 1.2.45：同步功能统一使用 WorkBuddy 的「个性化」名称。
// 1.2.43：共享身份提示使用全局说明浮层，来源列出未设置账号并简化文案。
// 1.2.46：合入失效卷上的会话目录修复保护，避免后台反复尝试创建目录。
// 1.2.47：CodeBuddy 主题页支持切换官方浅色/深色外观。
// 1.2.48：支持本地文件夹原图随机轮换壁纸，切换时复用主题并释放旧图资源。
// 1.2.49：换号刷新回退清除旧账号快照；Windows AI 支持持久化软件渲染兼容设置。
// 1.2.53：账号明文模式避开 WorkBuddy 已脱敏占位值；官方定时任务副本按最近编辑清理。
// 1.2.54：手机号栏保留 WorkBuddy 官方脱敏手机号，不再误显示 UIN。
// 1.2.55：官方昵称已脱敏时，账号名称跟随手机号来源，避免 UIN/手机号混用。
// 1.2.56：从已验证的 access-token preferred_username 恢复官方脱敏手机号。
// 1.2.57：CodeBuddy CN 成长计划跳转到可操作的 WorkBuddy 成长中心。
// 1.2.58：官方定时任务按历史关联双向同步修改，保持已保存账号一致。
// 1.2.59：Windows 两端启动分别固定官方更新源、配置目录和临时缓存，避免串端更新。
// 1.2.60：自定义安装的 CDP 目标绑定到选定安装目录。
// 1.2.61：合入跟随系统主题，防止异步检测覆盖后续手动选择。
// 1.2.62：手动复制会话到当前账号后刷新官方列表，无需再次切号。
// 1.2.63：跟随系统将浅色恢复视为成功，持续轮询并更新外观基线。
// 1.2.64：CodeBuddy 原生主题支持跟随系统，重连恢复并与手动选择互斥。
// 1.2.65：兼容空会话同步、自定义模型和重定向备份目录，工作目录恢复退避重试。
// 1.2.66：刷新凭据按原信封加密保存，同账号刷新去重，过期账号保留手动切换。
// 1.2.67：Windows 重启 GUI 客户端时不再请求隐藏主窗口，与冷启动保持一致。
// 1.2.69：毛玻璃主题支持视频壁纸（MP4 / WebM），与图片壁纸共用蒙版与背景毛玻璃。
// 1.2.70：视频壁纸层夹在 body 底色与 #root 之间，毛玻璃主题下正常显示画面。
// #507: explicit cleanup of old Windows client temp files, only before a verified cold launch.
// 1.2.81：在共享目标分支加入视频壁纸及失败重试、主题路径边界修复。
// 1.2.85：成长计划连续登录奖励支持在面板内直接领取到对应账号。
const DAEMON_VERSION = '5.2.0.11';
const DAEMON_BUILD_ID = 'release-5.2.0.11-official-space-groups';
// 进程启动时刻：面板重启等待用它和 pid 一起判断「服务确实换了一个进程」。
// 只比版本号会在同版本重建包（版本号不变）时永远判不出结果。
const DAEMON_STARTED_AT = Date.now();
const usageReporter = createUsageReporter({ profile: PROFILE.id, version: DAEMON_VERSION });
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
const PROFILE_CDP_PORT = { 'workbuddy-cn': 9222, 'workbuddy-ai': 9223, 'codebuddy-cn': 9224, 'codebuddy-intl': 9225 };
const CDP_PORT_HINT = process.env.WBSWITCH_CDP_PORT
  ? parseInt(process.env.WBSWITCH_CDP_PORT, 10)
  : (Number(PROFILE.cdp && PROFILE.cdp.port) || PROFILE_CDP_PORT[PROFILE.id] || null);
const CDP_PORT_FILE = path.join(DATA_DIR, 'cdp-port.json');
const UI_PORT_FILE = path.join(DATA_DIR, 'ui-port.json');
const API_TOKEN_FILE = path.join(DATA_DIR, '.api-token');
const BACKGROUND_BLUR_FILE = path.join(DATA_DIR, 'background-blur.json');
const themeTextShadow = require('./theme-text-shadow.js').createThemeTextShadow(path.join(DATA_DIR, 'theme-text-shadow.json'));
const MAX_BACKGROUND_BLUR_PX = 32;
const CREDIT_USAGE_DB_FILE = path.join(DATA_DIR, 'credit-usage.db');
const CREDIT_USAGE_STORE = createCreditUsageStore({ dbPath: CREDIT_USAGE_DB_FILE, profileId: PROFILE.id });
const creditHistorySync = createCreditHistorySync({
  cacheFile: path.join(DATA_DIR, 'credit-stats-cache.json'),
  apiHost: PROFILE.apiHost,
  getAccessToken: async (uid) => {
    const refreshed = await refreshAccountBackupToken(uid);
    if (refreshed.error || !refreshed.root) throw new Error('账号凭据不可用');
    const auth = refreshed.root.auth || {};
    return wdCompatAuthToken(auth);
  },
});
const CREDIT_USAGE_REFRESH_MS = 15000;
const creditUsageSyncInFlight = new Map();
const { selectRotationCandidate } = require('./credit-rotation.js');
const { selectRotationCandidate: selectRotationPlanCandidate } = require('./rotation-plan.js');
const WATCH_INTERVAL = 3000; // 文件监听兜底
const BACKUP_DEBOUNCE = 1500; // CDP 事件触发的备份防抖
const CDP_RECONNECT_MS = 5000;

// API token 是当前 profile 的本地能力凭证：只注入 WorkBuddy renderer，不写日志、不回传状态接口。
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
    // 极端情况下数据目录不可写：只在内存中继续运行，启动器会从注入面板路径恢复；不记录 token。
    return generated;
  }
}

const API_TOKEN = loadApiToken();
const handleRendererApiBinding = createRendererApiBridge({token: API_TOKEN, port: () => ACTUAL_PORT, send: cdpSend});

// 远程 Sentry 与匿名使用统计已整体关闭；该开关只控制本地脱敏诊断详情是否写入日志。
let diagnosticsState = { value: null, checkedAt: 0 };
function diagnosticsEnabled() {
  const now = Date.now();
  if (diagnosticsState.value === null || now - diagnosticsState.checkedAt >= 1000) {
    diagnosticsState = { value: telemetryEnabled(), checkedAt: now };
  }
  return diagnosticsState.value;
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

function validCdpPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function readCdpPortFile() {
  try {
    const value = JSON.parse(fs.readFileSync(CDP_PORT_FILE, 'utf8')).port;
    return validCdpPort(value) ? value : null;
  } catch (_) {
    return null;
  }
}

function writeCdpPortFile(port, logFn = log) {
  if (!validCdpPort(port)) return false;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${CDP_PORT_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ port, updatedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, CDP_PORT_FILE);
    return true;
  } catch (e) {
    try { fs.unlinkSync(`${CDP_PORT_FILE}.tmp.${process.pid}`); } catch (_) {}
    logFn(`[cdp] 保存端口配置失败: ${e.message}`);
    return false;
  }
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

function cdpPortCandidates() {
  const ports = [];
  const add = (port) => { if (validCdpPort(port) && !ports.includes(port)) ports.push(port); };
  add(CDP_PORT_HINT);
  add(readCdpPortFile());
  for (let port = 9222; port <= 9232; port++) add(port);
  add(9333);
  return ports;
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

async function findAvailableCdpPort() {
  for (const port of cdpPortCandidates()) {
    if (await isLocalPortAvailable(port)) return port;
  }
  throw new Error('9222-9232、9333 均被占用，无法为 WorkBuddy 分配 CDP 端口');
}

async function selectCdpPort(logFn = log) {
  const port = await findAvailableCdpPort();
  writeCdpPortFile(port, logFn);
  logFn(`[cdp] 为 WorkBuddy 选择端口 ${port}`);
  return port;
}

/* ================= 自动更新（GitHub Releases 检查 + 下载 + 辅助脚本替换） =================
 * 业界标准（Sparkle 同款链路）：daemon 定时请求 GitHub Releases API 取最新 tag/资产，
 * 面板红点提示 → 用户点更新 → daemon 下载 dmg + SHA-256 校验 → 挂载拷贝出新 app →
 * 写 apply-update.sh 由独立脚本接管替换（运行中的 app 无法自删，必须由外部脚本完成）→ relaunch。
 */
const UPDATE_REPO = process.env.WBSWITCH_UPDATE_REPO || 'M87shaonv/workdaddy-M87';
// Gitee 镜像的 owner 与 GitHub 不同（Gitee 账号为 M87monster），必须单独指定；
// 之前默认复用 GitHub 仓库名，导致 Gitee 源每次都是 404。
const UPDATE_GITEE_REPO = process.env.WBSWITCH_GITEE_REPO || 'M87monster/workdaddy-M87';
// 远程更新源为本仓库（M87shaonv/workdaddy-M87）的 GitHub Releases：
// 只有 Release tag 版本严格高于 DAEMON_VERSION 才会提示更新，安装包与
// SHA256SUMS.txt 全部由本仓库发布流水线生成，不读取任何第三方地址。
// 更新源降级链：GitHub 优先，请求失败（超时/非 200/解析失败）自动降级 Gitee 国内镜像。
// 检测与下载始终使用同一个源；下载 URL 只允许从这两个白名单 origin 派生，不信任响应里的任意 URL。
// 注意：Gitee 仓库可能暂时没有发布任何 Release，此时接口返回 404。404 属于
// 「源上没有可供检查的内容」而不是网络故障，必须静默并做冷却，避免每次检查
// 都白打一次请求、写一条失败日志，甚至把 GitHub 正常的结果判成“所有源均不可用”。
const UPDATE_SOURCES = [
  { id: 'github', api: `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, downloadRoot: `https://github.com/${UPDATE_REPO}/releases/download` },
  { id: 'gitee', api: `https://gitee.com/api/v5/repos/${UPDATE_GITEE_REPO}/releases/latest`, downloadRoot: `https://gitee.com/${UPDATE_GITEE_REPO}/releases/download` },
];
const UPDATE_API = UPDATE_SOURCES[0].api; // 首选源（日志/调试兼容保留）
const UPDATE_CHECK_INTERVAL = 6 * 3600 * 1000; // 每 6 小时检查一次（GitHub 未认证限流 60 次/h）
const UPDATE_FORCE_MIN_INTERVAL = 60 * 1000; // 即使 force=1，60 秒内也复用结果，避免反复开关面板打爆限流
const UPDATE_SOURCE_EMPTY_COOLDOWN = 6 * 3600 * 1000; // 源明确返回 404（仓库无 Release）时的静默冷却时长
const UPDATE_REQ_TIMEOUT = 10000; // 元数据请求超时（检查更新/取 SHA256SUMS），静默失败不阻塞面板
const UPDATE_STALL_TIMEOUT = 90000; // 安装包下载的「无数据」容忍时长：慢速链路上 10 秒太短，会被反复掐断
const UPDATE_PROGRESS_INTERVAL = 1000; // 进度采样间隔（按磁盘字节数算，与传输方式无关）
const UPDATE_DOWNLOAD_ATTEMPTS = 3; // 安装包下载最多尝试次数，失败后按 .part 续传而不是从 0 重来
const UPDATE_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024; // 单个更新包上限 500MB
const UPDATE_DIR = path.join(DATA_DIR, 'update'); // 下载/解包目录
const UPDATE_CHECK_CACHE = path.join(DATA_DIR, 'update-check.json');
const UPDATE_ATTEMPT_FILE = path.join(UPDATE_DIR, 'last-attempt.json');
const UPDATE_DEBUG_LOG = path.join(UPDATE_DIR, 'update-debug.log');
// 更新状态机（面板轮询用）：idle | checking | downloading | verifying | installing | done | error
const updateState = {
  status: 'idle',
  latest: null,
  hasUpdate: false,
  assetName: null,
  dmgSha256: null,
  downloaded: false,
  verified: false,
  packagePath: null,
  publishedAt: null,
  checksumsUrl: null,
  assetSha256: null,
  progress: 0, // 0-100
  downloadedBytes: 0,
  totalBytes: 0,
  downloadRate: 0,
  etaSeconds: null,
  message: '',
  error: null,
  checkedAt: 0,
  lastCheckAttemptAt: 0,
  attemptId: null,
  applyStage: null,
  scriptSpawnPid: 0,
  // 统一更新尝试契约：阶段截止时间、是否可重试/需手动处理，供面板恢复展示。
  attempt: null,
  source: null, // 本次/上次检查成功的更新源（github | gitee），用于粘性优先与面板展示
  // 同一版本、同一安装包在各个源上的下载地址。下载失败时按这个列表换源，
  // 而不是在同一个被墙/404 的 URL 上重试到放弃。
  mirrors: [],
};
let updateTimer = null;
let updateDownloadPromise = null;
// 检查更新的单飞 Promise：并发请求（启动检查 + 面板打开 + 手动点击）复用同一次网络请求，
// 避免多个源被打两遍、也避免后返回的旧结果覆盖新状态。
let updateCheckPromise = null;
// Node 自带 CA 无法验证代理/杀毒软件证书链时，整个更新链路改用系统证书链。
let updateUsesPowerShellTransport = false;
let updateApplyPromise = null;
// 返回 404 的更新源冷却表：sourceId -> 冷却截止时间（毫秒）。
// Gitee 仓库当前没有发布 Release，必须记住这个结论而不是每 6 小时再打一次。
const updateSourceCooldowns = {};

function mergeUpdateSourceCooldowns(raw) {
  if (!raw || typeof raw !== 'object') return;
  const now = Date.now();
  for (const [id, until] of Object.entries(raw)) {
    const value = Number(until);
    if (!UPDATE_SOURCES.some((source) => source.id === id)) continue;
    if (Number.isFinite(value) && value > now) updateSourceCooldowns[id] = value;
  }
}

// 启动时读取上次成功的更新源（粘性源）与检查缓存/冷却状态：
// 这样 daemon 重启后 6 小时内的面板打开检查可以直接复用缓存，不再请求上游。
try {
  const c = JSON.parse(fs.readFileSync(UPDATE_CHECK_CACHE, 'utf8'));
  if (c && UPDATE_SOURCES.some((s) => s.id === c.source)) updateState.source = c.source;
  if (c) applyCachedUpdateCheck(c);
  if (c) mergeUpdateSourceCooldowns(c.sourceCooldowns);
} catch (_) {}

// 源尝试顺序：粘性源优先，其余按 UPDATE_SOURCES 定义顺序补齐；
// 处于 404 冷却期的源直接跳过（全部都在冷却时仍回退为全量尝试）。
function updateSourceOrder() {
  const now = Date.now();
  const usable = UPDATE_SOURCES.filter((source) => !(Number(updateSourceCooldowns[source.id]) > now));
  const list = usable.length ? usable : UPDATE_SOURCES;
  const head = list.find((s) => s.id === updateState.source);
  return head ? [head, ...list.filter((s) => s !== head)] : list;
}

function candidateChecksumsUrl(candidate) {
  if (!candidate || !candidate.rel) return null;
  const asset = (candidate.rel.assets || []).find((item) =>
    item && item.name === 'SHA256SUMS.txt' &&
    typeof item.browser_download_url === 'string' &&
    item.browser_download_url.startsWith(candidate.source.downloadRoot + '/') &&
    validateAssetUrl(item.browser_download_url)
  );
  return asset ? asset.browser_download_url : null;
}

/**
 * 收集同一版本、同一安装包在所有源上的地址。
 * GitHub 能查到 Release、但资产被墙或 404 时，下载阶段可以直接换 Gitee 上的
 * 同一份文件（同一 release 的资产字节一致，最终仍由 SHA-256 兜底）。
 */
function buildUpdateMirrors(candidates, selectedCandidate, selectedAsset) {
  if (!selectedAsset || !selectedAsset.name) return [];
  const assetName = selectedAsset.name;
  const mirrors = [];
  const push = (candidate) => {
    if (!candidate || !candidate.asset || candidate.asset.name !== assetName) return;
    if (!candidate.dmgUrl || !validateAssetUrl(candidate.dmgUrl)) return;
    if (mirrors.some((item) => item.url === candidate.dmgUrl)) return;
    mirrors.push({
      source: candidate.source.id,
      assetName,
      url: candidate.dmgUrl,
      checksumsUrl: candidateChecksumsUrl(candidate),
      size: Number(candidate.dmgSize) || 0,
      sha256: candidate.dmgSha256 || null,
    });
  };
  push(selectedCandidate);
  for (const candidate of candidates) push(candidate);
  return mirrors;
}

/** 下载阶段实际可用的地址：当前地址优先，再按检查时记录的镜像补齐。 */
function updateDownloadMirrors(assetName) {
  const mirrors = [];
  const seen = new Set();
  const add = (item) => {
    if (!item || !item.url || seen.has(item.url) || !validateAssetUrl(item.url)) return;
    seen.add(item.url);
    mirrors.push(item);
  };
  add({ source: updateState.source || 'current', url: updateState.dmgUrl, checksumsUrl: updateState.checksumsUrl });
  for (const item of (Array.isArray(updateState.mirrors) ? updateState.mirrors : [])) {
    if (assetName && item.assetName && item.assetName !== assetName) continue;
    add(item);
  }
  return mirrors;
}

/**
 * 逐个源尝试取 SHA256SUMS.txt，只接受真正包含该资产校验值的文件。
 * 镜像站可能没有镜像校验文件，也可能镜像了但内容缺行，都要能继续换源。
 */
async function downloadChecksumsMap(dest, urls, assetName) {
  let lastError = null;
  for (const url of urls) {
    try {
      await downloadAssetWithFallback(url, dest, { maxBytes: 1024 * 1024, resume: false });
      const map = parseChecksums(fs.readFileSync(dest, 'utf8'));
      if (map[assetName]) return { url, map };
      lastError = new Error('SHA256SUMS.txt 中找不到 ' + assetName + ' 的校验值');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('无法获取 SHA256SUMS.txt');
}

function updateDebug(stage, details) {
  const scrub = (value, key = '') => {
    const lower = String(key).toLowerCase();
    if (/token|cookie|authorization|secret|password|private.?key|access.?token/.test(lower)) return '[redacted]';
    if (typeof value === 'string') return redactDiagnosticText(value, 1200);
    if (Array.isArray(value)) return value.map((item) => scrub(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]));
    }
    return value;
  };
  const entry = {
    at: new Date().toISOString(),
    stage,
    profile: PROFILE.id,
    client: PROFILE.name,
    daemonVersion: DAEMON_VERSION,
    buildId: DAEMON_BUILD_ID,
    ...scrub(details || {}),
  };
  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    try {
      if (fs.statSync(UPDATE_DEBUG_LOG).size > 2 * 1024 * 1024) {
        fs.renameSync(UPDATE_DEBUG_LOG, UPDATE_DEBUG_LOG + '.1');
      }
    } catch (_) {}
    fs.appendFileSync(UPDATE_DEBUG_LOG, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (_) {}
}

function writeUpdateAttempt(attempt) {
  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    const tmp = UPDATE_ATTEMPT_FILE + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(attempt, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, UPDATE_ATTEMPT_FILE);
  } catch (e) {
    log('[update] 更新尝试记录写入失败: ' + e.message);
  }
}

function macWorkDaddyAppPath() {
  if (process.env.WBSWITCH_APP_PATH) return path.resolve(process.env.WBSWITCH_APP_PATH);
  const bundledInfo = path.resolve(__dirname, '../../..', 'Contents', 'Info.plist');
  if (fs.existsSync(bundledInfo)) return path.resolve(__dirname, '../../..');
  return `/Applications/${WORKDADDY_INSTALL_NAME}.app`;
}

// wscript.exe 是 Windows 更新链路中唯一能在 daemon 退出后继续运行的中介。
// 正常发布包使用源码中的 apply-update.vbs；旧/残缺包若漏掉该文件，则把等价桥接
// 写到用户可写的更新目录，避免因安装目录只读或文件缺失而无法启动更新。
const RUNTIME_APPLY_UPDATE_VBS = [
  'Option Explicit',
  '',
  "Dim shell, i, cmd",
  'Set shell = CreateObject("WScript.Shell")',
  'If WScript.Arguments.Count = 0 Then WScript.Quit 1',
  'cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File "',
  'For i = 0 To WScript.Arguments.Count - 1',
  '  cmd = cmd & " """ & WScript.Arguments(i) & """"',
  'Next',
  'shell.Run cmd, 0, False',
].join('\r\n') + '\r\n';

function resolveApplyUpdateVbs() {
  const packaged = path.join(__dirname, 'apply-update.vbs');
  try {
    if (fs.statSync(packaged).isFile()) return packaged;
  } catch (_) {}

  const fallback = path.join(UPDATE_DIR, 'apply-update-runtime.vbs');
  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    fs.writeFileSync(fallback, RUNTIME_APPLY_UPDATE_VBS, { encoding: 'utf8', mode: 0o600 });
    if (!fs.statSync(fallback).isFile()) throw new Error('运行时桥接文件未生成');
    updateDebug('apply-vbs-fallback', { packaged, fallback });
    return fallback;
  } catch (e) {
    throw new Error(`缺少 apply-update.vbs，且运行时桥接创建失败: ${e.message}`);
  }
}

// 版本比较统一复用 update-service.js：daemon 不再维护第二套实现，
// 否则带产品前缀的 tag（如 WorkDaddy-v5.2.0.8）会在两处解析出不同结果。
function semverCompare(a, b) {
  return compareVersions(a, b);
}

function isCertificateError(error) {
  const text = String((error && error.code) || '') + ' ' + String((error && error.message) || '');
  return /UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_|unable to verify the first certificate|unable to get (local )?issuer|certificate/i.test(text);
}

function powerShellQuote(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "''") + "'";
}

// Node 使用自带 CA，无法验证公司代理/杀毒软件注入的证书链时，
// 退回 Windows 系统证书链（PowerShell Invoke-WebRequest）读取 JSON。
function httpsGetPowerShell(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const seconds = Math.max(5, Math.ceil((Number(timeoutMs) || UPDATE_REQ_TIMEOUT) / 1000));
    const script = [
      '$ErrorActionPreference="Stop";',
      '$ProgressPreference="SilentlyContinue";',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8;',
      // 不跟随重定向：URL 已按白名单校验，跨主机跳转一律视为失败，避免
      // 系统证书链通道把请求带到未校验的主机。
      `$r=Invoke-WebRequest -UseBasicParsing -Uri ${powerShellQuote(url)} -Headers @{'User-Agent'='WorkDaddy/${DAEMON_VERSION}';'Accept'='application/vnd.github+json'} -TimeoutSec ${seconds} -MaximumRedirection 0 -ErrorAction Stop;`,
      'Write-Output ("__STATUS__" + [int]$r.StatusCode);',
      'Write-Output $r.Content',
    ].join(' ');
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    let child;
    try {
      child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
    } catch (error) {
      return finish(reject, error);
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      if (code !== 0) return finish(reject, new Error('系统证书链请求失败: ' + stderr.trim().slice(0, 200)));
      const match = stdout.match(/__STATUS__(\d+)\r?\n([\s\S]*)$/);
      if (!match) return finish(reject, new Error('系统证书链响应格式无效'));
      finish(resolve, { status: Number(match[1]), body: match[2] });
    });
  });
}

// 带超时的 HTTPS GET（返回 statusCode + body + headers）
// 断流时 res 的 error/aborted 与 req 的 error 可能先后触发：Promise 必须幂等收尾，
// 否则只监听 data/end 会让它永不 settle，响应错误还会升级成未捕获异常。
function httpsGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('https') : require('http');
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const req = mod.get(url, { headers: { 'User-Agent': 'WorkDaddy/' + DAEMON_VERSION, Accept: 'application/vnd.github+json' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => finish(resolve, { status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
      res.on('error', (error) => finish(reject, error));
      res.on('aborted', () => finish(reject, new Error('response aborted')));
    });
    req.on('error', (error) => finish(reject, error));
    req.setTimeout(timeoutMs || UPDATE_REQ_TIMEOUT, () => { req.destroy(new Error('request timeout')); });
  });
}

// 从 Release body 解析 SHA-256（发布时把 `SHA256: <hex>` 写进 Release notes）
function parseSha256(body) {
  if (!body) return null;
  const m = String(body).match(/SHA-?256[:：]\s*([a-fA-F0-9]{64})/);
  return m ? m[1].toLowerCase() : null;
}

// 从 Release body 解析逐文件 SHA-256（sha256sum 格式行：`<hex64>  <文件名>`）。
// Gitee 镜像没有 asset.digest 字段，多资产发布必须在 notes 里逐文件给哈希。
function parseSha256Map(body) {
  const map = {};
  if (!body) return map;
  for (const line of String(body).split('\n')) {
    const m = line.match(/^\s*([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/);
    if (m) map[m[2]] = m[1].toLowerCase();
  }
  return map;
}

function normalizeAssetSha256(value) {
  const text = String(value || '').trim().replace(/^sha256:/i, '');
  return /^[a-fA-F0-9]{64}$/.test(text) ? text.toLowerCase() : null;
}

function expectedUpdateSha256() {
  return updateState.dmgSha256 || parseSha256(updateState.notes);
}

// ---------------------------------------------------------------------------
// Windows 更新链路（GitHub / Gitee Releases + SHA256SUMS.txt + apply-update.ps1）
// 检查只信任 GitHub / Gitee 官方 API；下载与重定向地址必须通过 validateAssetUrl；
// 下载完成后必须与 SHA256SUMS.txt 中的哈希一致，安装只允许发生在校验成功之后。
// ---------------------------------------------------------------------------

function updateCachePayload() {
  return {
    latest: updateState.latest,
    source: updateState.source,
    dmgUrl: updateState.dmgUrl,
    dmgSize: updateState.dmgSize,
    assetName: updateState.assetName,
    assetSha256: updateState.assetSha256,
    dmgSha256: updateState.dmgSha256,
    checksumsUrl: updateState.checksumsUrl,
    mirrors: Array.isArray(updateState.mirrors) ? updateState.mirrors : [],
    notes: updateState.notes,
    publishedAt: updateState.publishedAt,
    checkedAt: updateState.checkedAt,
    // 404 冷却与检查结果一起落盘：daemon 重启后不必立刻再打一次已知没有
    // Release 的源，也避免日志/调试文件被无意义的 404 刷满。
    sourceCooldowns: updateSourceCooldowns,
  };
}

function applyCachedUpdateCheck(cache) {
  const cachedLatest = String((cache && cache.latest) || '').replace(/^v/i, '');
  if (!cachedLatest) return false;
  updateState.latest = cachedLatest;
  updateState.hasUpdate = compareVersions(cachedLatest, DAEMON_VERSION) > 0;
  updateState.dmgUrl = cache.dmgUrl || null;
  updateState.dmgSize = Number(cache.dmgSize) || 0;
  updateState.assetName = cache.assetName || null;
  updateState.assetSha256 = cache.assetSha256 || null;
  updateState.dmgSha256 = cache.dmgSha256 || cache.assetSha256 || null;
  updateState.checksumsUrl = cache.checksumsUrl || null;
  // 缓存里不带镜像列表也要能工作：退化成只用当前地址重试。
  updateState.mirrors = Array.isArray(cache.mirrors) ? cache.mirrors : [];
  updateState.notes = cache.notes || '';
  updateState.publishedAt = cache.publishedAt || null;
  updateState.checkedAt = cache.checkedAt || Date.now();
  updateState.message = updateState.hasUpdate ? '发现新版本 v' + cachedLatest : '已是最新版本';
  return true;
}

// daemon 重启/客户端重开后 updateState 会归零，但下载完成并校验通过的安装包
// 还在 update 目录里。面板再次点「安装新版本」前先按缓存里的资产名与哈希把
// 内存态恢复出来，避免明明包在磁盘上却提示「尚未下载并校验更新包」。
function restoreDownloadedUpdateState() {
  if (updateState.downloaded && updateState.verified && updateState.packagePath) return true;
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(UPDATE_CHECK_CACHE, 'utf8')); } catch (_) { return false; }
  if (!cache) return false;
  const assetName = path.basename(String(cache.assetName || ''));
  if (!assetName || !/\.(exe|zip|dmg|deb)$/i.test(assetName)) return false;
  // 只恢复「本产品资产名 + 确实高于当前版本」的包。共享 WBSWITCH_DATA_DIR、
  // 便携版残留或已装完的旧缓存都不能被当成待安装更新，否则会误覆盖安装目录。
  const cachedLatest = String(cache.latest || '').replace(/^v/i, '');
  if (!cachedLatest || semverCompare(cachedLatest, DAEMON_VERSION) <= 0) return false;
  // Linux deb 资产名是 <产品名>_<版本>_<架构>.deb，与 Windows/macOS 的
  // <packageName>- 前缀不同，必须按产品前缀白名单分别校验。
  const matchesProfile = assetName.startsWith(packageNameFor(PROFILE.id) + '-') ||
    linuxDebPrefixesFor(PROFILE.id).some((prefix) => assetName.startsWith(prefix + '_'));
  if (!matchesProfile) return false;
  const expectedSha = normalizeAssetSha256(cache.assetSha256) || normalizeAssetSha256(cache.dmgSha256);
  if (!expectedSha) return false;
  const candidates = [path.join(UPDATE_DIR, assetName)];
  // macOS/Linux 的下载目标名由产品名 + 版本生成，与 release 资产名不一定一致。
  if (!IS_WIN && cache.latest) {
    const ext = IS_LINUX ? '.deb' : '.dmg';
    const derived = (packageNameFor(PROFILE.id)) + '-' + String(cache.latest).replace(/^v/i, '') + ext;
    if (!candidates.includes(path.join(UPDATE_DIR, derived))) candidates.push(path.join(UPDATE_DIR, derived));
  }
  for (const finalPath of candidates) {
    let exists = false;
    try { exists = fs.statSync(finalPath).isFile(); } catch (_) { exists = false; }
    if (!exists) continue;
    if (verifySha256(finalPath, expectedSha)) {
      applyCachedUpdateCheck(cache);
      updateState.downloaded = true;
      updateState.verified = true;
      updateState.packagePath = finalPath;
      updateState.progress = 100;
      updateState.downloadedBytes = fs.statSync(finalPath).size;
      updateState.totalBytes = updateState.downloadedBytes;
      updateState.downloadRate = 0;
      updateState.etaSeconds = 0;
      updateState.status = 'idle';
      updateState.message = '安装包已就绪（校验通过）';
      log('[update] 已从磁盘恢复已校验更新包: ' + path.basename(finalPath));
      updateDebug('download-restore', {
        assetName: path.basename(finalPath),
        size: updateState.downloadedBytes,
        sha256: expectedSha,
      });
      return true;
    }
    // 哈希不一致说明文件已损坏/被替换，不能继续用于安装。
    try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
    log('[update] 磁盘上的更新包哈希不匹配，已删除: ' + path.basename(finalPath));
    updateDebug('download-restore-invalid', { assetName: path.basename(finalPath) });
  }
  return false;
}

// 404 表示该源上没有可供检查的 Release（例如 Gitee 镜像还没发布版本），
// 属于“暂无内容”而不是网络故障，不能按失败处理或反复重试。
function isUpdateSourceEmpty(error) {
  return /Releases API 404/.test(String((error && error.message) || ''));
}

function checkUpdateWindows(force) {
  // 下载/校验/安装进行中时不要被面板刷新打断状态机。
  if (['downloading', 'verifying', 'installing'].includes(updateState.status)) {
    return Promise.resolve(updateState);
  }
  if (updateCheckPromise) return updateCheckPromise;
  const sinceLastCheck = Date.now() - (updateState.lastCheckAttemptAt || updateState.checkedAt || 0);
  // 非强制请求复用 6 小时缓存；即使 force=1（手动点检查）也至少间隔 60 秒，
  // 避免用户反复开关「关于」面板时每次都打 GitHub API 触发未认证限流。
  // lastCheckAttemptAt 在失败时同样更新，网络故障也不会在每次打开面板时重试。
  if (updateState.latest && sinceLastCheck < (force ? UPDATE_FORCE_MIN_INTERVAL : UPDATE_CHECK_INTERVAL)) {
    return Promise.resolve(updateState);
  }
  updateState.status = 'checking';
  updateState.message = '正在检查更新…';
  updateState.error = null;
  updateState.lastCheckAttemptAt = Date.now();
  const order = updateSourceOrder();
  updateDebug('check-start', {
    force: !!force,
    current: DAEMON_VERSION,
    sources: order.map((source) => source.id),
    portable: IS_PORTABLE_WIN,
  });
  updateUsesPowerShellTransport = false;
  let emptySources = 0;
  const attempts = order.map((source, orderIndex) => {
    const fetchRelease = () => httpsGet(source.api).catch((error) => {
      if (!isCertificateError(error)) throw error;
      updateUsesPowerShellTransport = true;
      log(`[update] Node TLS 证书链不可用，改用系统证书链请求 ${source.id} Releases: ` + (error.message || error));
      return httpsGetPowerShell(source.api, UPDATE_REQ_TIMEOUT);
    });
    return fetchRelease()
      .then(({ status, body }) => {
        if (status !== 200) {
          throw new Error(source.id + ' Releases API ' + status + (status === 404 ? '（仓库暂无 Release）' : status === 403 ? '（请求被限流）' : ''));
        }
        let release;
        try {
          release = JSON.parse(body);
        } catch (_) {
          throw new Error(source.id + ' Releases 响应解析失败');
        }
        return makeUpdateCandidate(source, release, orderIndex);
      })
      .catch((error) => {
        if (isUpdateSourceEmpty(error)) {
          // 静默处理：不写失败日志，只在调试日志留一条可诊断记录并冷却该源。
          emptySources += 1;
          updateSourceCooldowns[source.id] = Date.now() + UPDATE_SOURCE_EMPTY_COOLDOWN;
          updateDebug('check-source-empty', { source: source.id, api: source.api });
          return null;
        }
        log(`[update] ${source.id} 源检查失败: ${error.message}`);
        updateDebug('check-source-failed', { source: source.id, api: source.api, error: error.message });
        return null;
      });
  });
  updateCheckPromise = Promise.all(attempts)
    .then((candidates) => {
      const latestCandidate = selectBestUpdateCandidate(candidates);
      if (!latestCandidate) {
        if (emptySources >= order.length) {
          // 所有源都明确返回 404：说明当前没有任何可见 Release。不能沿用旧缓存继续
          // 报「发现新版本」，否则红点常亮、点下载必然 404；按已是最新处理，等源恢复后自动重新发现。
          updateState.latest = DAEMON_VERSION;
          updateState.hasUpdate = false;
          updateState.dmgUrl = null;
          updateState.dmgSize = 0;
          updateState.assetName = null;
          updateState.assetSha256 = null;
          updateState.dmgSha256 = null;
          updateState.checksumsUrl = null;
          updateState.mirrors = [];
          updateState.notes = '';
          updateState.checkedAt = Date.now();
          updateState.status = 'idle';
          updateState.error = null;
          updateState.message = '已是最新版本';
          try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
          log('[update] 所有更新源均暂无 Release，按已是最新版本处理');
          updateDebug('check-no-release', { sources: order.map((source) => source.id) });
          return updateState;
        }
        throw new Error('所有更新源均不可用');
      }
      const packageCandidate = selectBestUpdateCandidate(candidates.filter((candidate) =>
        candidate && candidate.asset && semverCompare(candidate.latest, latestCandidate.latest) === 0
      ));
      const selectedCandidate = packageCandidate || latestCandidate;
      const selectedAsset = selectedCandidate.asset || null;
      const checksumsAsset = (selectedCandidate.rel.assets || []).find((item) =>
        item && item.name === 'SHA256SUMS.txt' &&
        typeof item.browser_download_url === 'string' &&
        item.browser_download_url.startsWith(selectedCandidate.source.downloadRoot + '/') &&
        validateAssetUrl(item.browser_download_url)
      ) || null;
      const latest = latestCandidate.latest;
      const previousLatest = updateState.latest;
      const previousAssetName = updateState.assetName;
      const sameDownloadedPackage = updateState.downloaded && updateState.verified &&
        updateState.packagePath && fs.existsSync(updateState.packagePath) &&
        previousLatest === latest && previousAssetName === (selectedAsset ? selectedAsset.name : null);
      updateState.latest = latest;
      updateState.hasUpdate = semverCompare(latest, DAEMON_VERSION) > 0;
      updateState.source = selectedCandidate.source.id;
      // 所有本次正常返回 Release 的源都解除 404 冷却（可能不是最终被选中的那个）。
      for (const candidate of candidates) {
        if (candidate && candidate.source) delete updateSourceCooldowns[candidate.source.id];
      }
      updateState.releaseUrl = selectedCandidate.rel.html_url ||
        (selectedCandidate.source.id === 'gitee'
          ? `https://gitee.com/${UPDATE_GITEE_REPO}/releases`
          : `https://github.com/${UPDATE_REPO}/releases`);
      updateState.notes = String(latestCandidate.rel.body || '').slice(0, 4000);
      updateState.publishedAt = selectedCandidate.rel.published_at || selectedCandidate.rel.created_at || null;
      updateState.assetName = selectedAsset ? selectedAsset.name : null;
      updateState.dmgUrl = selectedCandidate.dmgUrl;
      updateState.dmgSize = Number(selectedCandidate.dmgSize) || 0;
      updateState.checksumsUrl = checksumsAsset ? checksumsAsset.browser_download_url : null;
      updateState.mirrors = buildUpdateMirrors(candidates, selectedCandidate, selectedAsset);
      updateState.assetSha256 = selectedCandidate.dmgSha256 ||
        (sameDownloadedPackage ? updateState.assetSha256 : null);
      updateState.dmgSha256 = updateState.assetSha256;
      if (!sameDownloadedPackage) {
        updateState.downloaded = false;
        updateState.verified = false;
        updateState.packagePath = null;
      }
      updateState.checkedAt = Date.now();
      updateState.status = 'idle';
      if (!updateState.hasUpdate) {
        updateState.message = '已是最新版本';
      } else if (!selectedAsset) {
        updateState.message = '发现新版本 v' + latest + '，但没有适用于当前版本和平台的安装包';
      } else {
        updateState.message = '发现新版本 v' + latest;
      }
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      log(`[update] 检查完成: source=${updateState.source} latest=${latest} hasUpdate=${updateState.hasUpdate} asset=${updateState.assetName || 'none'} (current=${DAEMON_VERSION})`);
      updateDebug('check-result', {
        source: updateState.source,
        current: DAEMON_VERSION,
        latest,
        hasUpdate: updateState.hasUpdate,
        assetName: updateState.assetName,
        assetSize: updateState.dmgSize,
        hasChecksums: !!updateState.checksumsUrl,
        publishedAt: updateState.publishedAt,
      });
      return updateState;
    })
    .catch((error) => {
      updateState.status = 'idle';
      updateState.error = error.message;
      updateState.message = '检查更新失败';
      log(`[update] 检查失败: ${error.message}`);
      updateDebug('check-error', { error: error.message });
      try {
        applyCachedUpdateCheck(JSON.parse(fs.readFileSync(UPDATE_CHECK_CACHE, 'utf8')));
      } catch (_) {
        updateState.latest = updateState.latest || DAEMON_VERSION;
        updateState.hasUpdate = compareVersions(updateState.latest, DAEMON_VERSION) > 0;
        updateState.message = updateState.hasUpdate ? '发现新版本 v' + updateState.latest : '检查更新失败';
      }
      // 失败也要落盘：否则本次产生的 404 冷却在 daemon 重启后丢失，又会重打已知无效的源。
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      return updateState;
    })
    .finally(() => { updateCheckPromise = null; });
  return updateCheckPromise;
}

// 仅从白名单域下载，自动跟随 GitHub 302，硬限制单个文件大小。
// 系统证书链下载：PowerShell 使用 Windows 证书存储，能通过公司代理/杀毒软件注入的根证书。
// 这里用 HttpWebRequest + Range + 追加写，而不是 Invoke-WebRequest -OutFile：
// 后者不支持续传、且 -TimeoutSec 是整包总时长，40MB 慢速链路上必然被掐断，
// 每次重试又从 0 开始 —— 表现就是「一直在下载」永远下不完。
function downloadUrlToFilePowerShell(url, dest, options) {
  const opts = options || {};
  if (!validateAssetUrl(url)) return Promise.reject(new Error('下载地址不在允许的白名单: ' + url));
  const maxBytes = Number(opts.maxBytes) || UPDATE_MAX_DOWNLOAD_BYTES;
  const allowResume = opts.resume !== false;
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (_) {}
  let existing = 0;
  if (allowResume) {
    try {
      const st = fs.statSync(dest);
      existing = st.isFile() ? st.size : 0;
    } catch (_) {
      existing = 0;
    }
  } else {
    try { fs.rmSync(dest, { force: true }); } catch (_) {}
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    const fail = (error) => {
      // 保留已下载字节（不删 dest），交给上层重试续传；只有纯错误才丢弃。
      finish(reject, error);
    };
    const script = [
      '$ErrorActionPreference="Stop";',
      '$ProgressPreference="SilentlyContinue";',
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12;',
      `$dest = ${powerShellQuote(dest)};`,
      `$existing = ${existing};`,
      `$maxBytes = ${Math.floor(maxBytes)};`,
      `$url = ${powerShellQuote(url)};`,
      '$maxHops = 6;',
      '$hops = 0;',
      // 手工跟随 3xx：自动重定向会把请求带到任意主机，必须在每一跳都校验协议、
      // 端口与主机白名单（与 validateAssetUrl 同一套规则），超出跳数直接失败。
      'while ($true) {',
      '  $resp = $null;',
      '  $req = [Net.HttpWebRequest]::Create($url);',
      `  $req.UserAgent = ${powerShellQuote('WorkDaddy/' + DAEMON_VERSION)};`,
      '  $req.Timeout = 30000;', // 建连/等响应头
      '  $req.ReadWriteTimeout = 90000;', // 单次读超时：只要还在出数据就不会断
      '  $req.AllowAutoRedirect = $false;',
      '  $req.MaximumAutomaticRedirections = 1;',
      '  if ($existing -gt 0) { $req.AddRange($existing) }',
      '  $redirect = $null;',
      '  try { $resp = $req.GetResponse() } catch {',
      '    $r = $_.Exception.Response;',
      '    if (-not $r) { [Console]::Error.WriteLine($_.Exception.Message); exit 4 }',
      '    $code = [int]$r.StatusCode;',
      '    if ($code -ge 300 -and $code -lt 400) {',
      '      $redirect = [string]$r.Headers["Location"];',
      '      $r.Close();',
      '      if ([string]::IsNullOrWhiteSpace($redirect)) { [Console]::Error.WriteLine("重定向响应缺少 Location"); exit 5 }',
      '    } elseif ($code -eq 416) { exit 3 }',
      '    else { [Console]::Error.WriteLine($_.Exception.Message); exit 4 }',
      '  }',
      '  if (-not $redirect) { break }',
      '  $hops = $hops + 1;',
      '  if ($hops -gt $maxHops) { [Console]::Error.WriteLine("重定向次数超过上限"); exit 5 }',
      '  if ([Uri]::IsWellFormedUriString($redirect, [UriKind]::Absolute)) { $next = [Uri]$redirect } else { $next = [Uri]::new([Uri]$url, $redirect) }',
      '  if ($next.Scheme -ne "https") { [Console]::Error.WriteLine("重定向协议被拒绝"); exit 5 }',
      '  if (-not [string]::IsNullOrEmpty($next.UserInfo)) { [Console]::Error.WriteLine("重定向地址包含凭据"); exit 5 }',
      '  if ($next.Port -ne 443) { [Console]::Error.WriteLine("重定向端口被拒绝"); exit 5 }',
      '  $nextHost = $next.Host.ToLowerInvariant();',
      '  $hostAllowed = ($nextHost -eq "github.com" -or $nextHost -eq "api.github.com" -or $nextHost -eq "gitee.com" -or $nextHost.EndsWith(".githubusercontent.com") -or $nextHost.EndsWith(".gitee.com"));',
      '  if (-not $hostAllowed) { [Console]::Error.WriteLine("重定向目标不在白名单: " + $nextHost); exit 5 }',
      '  $url = $next.AbsoluteUri;',
      '}',
      '$status = [int]$resp.StatusCode;',
      'if ($existing -gt 0 -and $status -eq 206) { $mode = [IO.FileMode]::Append } else { $mode = [IO.FileMode]::Create }',
      '$fs = [IO.File]::Open($dest, $mode, [IO.FileAccess]::Write);',
      '$src = $resp.GetResponseStream();',
      '$buf = New-Object byte[] 262144;',
      '$written = if ($mode -eq [IO.FileMode]::Append) { $existing } else { 0 };',
      'while (($n = $src.Read($buf, 0, $buf.Length)) -gt 0) {',
      '  if ($written + $n -gt $maxBytes) { [Console]::Error.WriteLine("更新包超过大小限制"); exit 6 }',
      '  $fs.Write($buf, 0, $n); $written += $n; $fs.Flush() }',
      '$fs.Close(); $src.Close(); $resp.Close();',
      // 最终地址回传给 JS，由 validateAssetUrl 再复核一次。
      '[Console]::Out.WriteLine("__FINALURL__" + $url);',
      'exit 0;',
    ].join(' ');
    let child;
    try {
      child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
    } catch (error) {
      return fail(error);
    }
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.on('error', fail);
    child.on('close', (code) => {
      let stat = null;
      try { stat = fs.statSync(dest); } catch (_) {}
      const size = stat && stat.isFile() ? stat.size : 0;
      // 脚本只做主机白名单校验，最终地址还要用 JS 的 validateAssetUrl 复核：
      // 脚本内规则被绕过（或脚本被替换）时仍不会把非白名单内容当成更新包。
      const finalUrl = (/__FINALURL__(\S+)/.exec(stdout) || [])[1] || '';
      if (finalUrl && !validateAssetUrl(finalUrl)) {
        try { fs.rmSync(dest, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
        return fail(new Error('下载重定向的最终地址不在允许的白名单: ' + finalUrl));
      }
      // 6 = 超过 maxBytes：超限的半成品没有续传价值，必须删掉，否则每次重试都会再超限。
      if (code === 6) {
        try { fs.rmSync(dest, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
        return fail(new Error('更新包超过大小限制（500MB）'));
      }
      // 3 = 服务端 416：本地字节数已不小于远端文件，按下载完成处理，交给哈希校验裁决。
      const complete = code === 0 || code === 3 || (code === 4 && size > existing && size > 0);
      if (!complete) {
        return fail(new Error('系统证书链下载失败(code=' + code + '): ' + stderr.trim().slice(0, 200)));
      }
      if (size <= 0) return fail(new Error('下载文件为空'));
      if (size > maxBytes) {
        try { fs.rmSync(dest, { force: true }); } catch (_) {}
        return fail(new Error('更新包超过大小限制（500MB）'));
      }
      // 请求被中途打断但已有增量：当作可续传的错误，让上层重试。
      if (code === 4 && size <= existing) {
        return fail(new Error('系统证书链下载中断，已保留 ' + existing + ' 字节供续传'));
      }
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress(size, size); } catch (_) {}
      }
      finish(resolve, { size, totalBytes: size, resumed: existing > 0 });
    });
  });
}

async function downloadAssetWithFallback(url, dest, options) {
  if (updateUsesPowerShellTransport) return downloadUrlToFilePowerShell(url, dest, options);
  try {
    return await downloadUrlToFile(url, dest, options);
  } catch (error) {
    if (!isCertificateError(error)) throw error;
    updateUsesPowerShellTransport = true;
    log('[update] Node TLS 证书链不可用，改用系统证书链下载: ' + (error.message || error));
    return downloadUrlToFilePowerShell(url, dest, options);
  }
}

function formatMegabytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

// 进度按「目标文件在磁盘上的字节数」采样，与传输方式无关：
// Node https 直连能看到增长，证书链兜底走 PowerShell 时同样能看到增长。
// 这样即使服务端不返回 content-length，面板也至少能显示已下载字节与速率。
function createDownloadProgressSampler(dest, readTotal, onProgress) {
  const window = []; // { at, bytes } 最近 6 秒的采样点
  let stopped = false;
  const readBytes = () => {
    try {
      const st = fs.statSync(dest);
      return st.isFile() ? st.size : 0;
    } catch (_) {
      return 0;
    }
  };
  const tick = () => {
    const bytes = readBytes();
    const now = Date.now();
    window.push({ at: now, bytes });
    while (window.length > 6) window.shift();
    const first = window[0];
    const span = Math.max(0.001, (now - first.at) / 1000);
    const rate = bytes > first.bytes ? Math.round((bytes - first.bytes) / span) : 0;
    if (typeof onProgress === 'function') {
      let total = 0;
      try { total = Number(readTotal && readTotal()) || 0; } catch (_) { total = 0; }
      try { onProgress(bytes, total, rate); } catch (_) {}
    }
  };
  const timer = setInterval(tick, UPDATE_PROGRESS_INTERVAL);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    stop() {
      if (stopped) return;
      tick(); // 补一次终值，避免最后一秒的增量丢失
      stopped = true;
      clearInterval(timer);
    },
  };
}

// 清理更新目录里过期的续传缓存与半截临时目录。只删超过 24 小时的：
// 正在续传的 <asset>.part（keepNames）永远跳过，避免把用户等了半天的进度删掉。
function removeStaleUpdatePartials(dir, keepNames) {
  const keep = new Set((keepNames || []).filter(Boolean));
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    const isPart = /\.part$/i.test(name);
    const isTempDir = /^download-/i.test(name);
    if (!isPart && !isTempDir) continue;
    if (isPart && keep.has(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (now - st.mtimeMs < 24 * 60 * 60 * 1000) continue;
      fs.rmSync(full, { recursive: true, force: true });
      log('[update] 清理过期下载缓存 ' + name);
    } catch (_) {}
  }
}

// 下载安装包。支持 HTTP Range 续传：失败时保留 .part，下次从断点继续，
// 不再从 0 字节重来（慢速网络下这正是「一直在下载」的来源）。
function downloadUrlToFile(url, dest, options) {
  const opts = options || {};
  const maxBytes = Number(opts.maxBytes) || UPDATE_MAX_DOWNLOAD_BYTES;
  const onProgress = opts.onProgress;
  const allowResume = opts.resume !== false;
  const sizeOf = () => {
    try {
      const st = fs.statSync(dest);
      return st.isFile() ? st.size : 0;
    } catch (_) {
      return 0;
    }
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let redirects = 0;
    const removePartial = () => {
      // 杀软/索引器可能短暂占用刚关闭的文件，重试几次再放弃。
      try { fs.rmSync(dest, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    // keepPartial=true 时保留已下载字节，交给上层重试续传。
    const fail = (error, keepPartial) => {
      if (!keepPartial) removePartial();
      finish(reject, error);
    };
    const visit = (current) => {
      if (!validateAssetUrl(current)) return fail(new Error('下载地址不在允许的白名单: ' + current));
      if (redirects > 5) return fail(new Error('下载重定向次数过多'));
      const existing = allowResume ? sizeOf() : 0;
      const headers = {
        'User-Agent': 'WorkDaddy/' + DAEMON_VERSION,
        Accept: 'application/octet-stream',
      };
      if (existing > 0) headers.Range = 'bytes=' + existing + '-';
      let req;
      try {
        req = require('https').get(current, { headers }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            redirects++;
            res.resume();
            let next;
            try {
              next = new URL(res.headers.location, current).toString();
            } catch (_) {
              return fail(new Error('下载重定向地址无效'));
            }
            return visit(next);
          }
          // 416：本地已有字节数不小于服务端文件，按「已下载完」处理，交给上层校验哈希。
          if (res.statusCode === 416) {
            res.resume();
            if (existing > 0) return finish(resolve, { size: existing, totalBytes: existing, resumed: true });
            return fail(new Error('下载失败 HTTP 416'));
          }
          if (res.statusCode !== 200 && res.statusCode !== 206) {
            res.resume();
            // 4xx/5xx 一律丢弃半成品，避免下次续传时把错误响应拼进安装包。
            return fail(new Error('下载失败 HTTP ' + res.statusCode), false);
          }
          let startAt = 0;
          let declaredTotal = 0;
          if (res.statusCode === 206 && existing > 0) {
            const range = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(res.headers['content-range'] || ''));
            const start = range ? Number(range[1]) : -1;
            if (start !== existing) {
              res.resume();
              return fail(new Error('续传位置不匹配（本地 ' + existing + ' 字节），已丢弃重下'), false);
            }
            startAt = existing;
            if (range && range[3] !== '*') declaredTotal = Number(range[3]) || 0;
          } else if (existing > 0) {
            // 服务端不支持 Range（返回 200），只能从头写。
            try { fs.truncateSync(dest, 0); } catch (_) { removePartial(); }
            if (typeof opts.onResumeReset === 'function') {
              try { opts.onResumeReset(existing); } catch (_) {}
            }
          }
          const contentLength = parseInt(res.headers['content-length'] || '0', 10) || 0;
          const total = declaredTotal || (startAt + contentLength);
          if (total > maxBytes) {
            res.resume();
            return fail(new Error('更新包超过大小限制（500MB）'), false);
          }
          let received = startAt;
          let out;
          try {
            out = fs.createWriteStream(dest, { flags: startAt > 0 ? 'a' : 'w' });
          } catch (error) {
            res.resume();
            return fail(error, true);
          }
          let aborted = false;
          const abort = (error, keepPartial) => {
            if (aborted) return;
            aborted = true;
            try { req.destroy(); } catch (_) {}
            if (keepPartial) {
              try { out.destroy(); } catch (_) {}
              return fail(error, true);
            }
            // Windows 不允许删除仍被写流打开的文件：等 close 真正释放句柄后再清理，
            // 否则 rmSync 抛 EBUSY/EPERM 被吞掉，会留下一个超限的 .part。
            const cleanup = () => {
              removePartial();
              finish(reject, error);
            };
            if (out.closed) {
              cleanup();
              return;
            }
            out.once('close', cleanup);
            try { out.destroy(); } catch (_) { cleanup(); }
          };
          out.on('error', (error) => abort(error, true));
          res.on('error', (error) => abort(error, true));
          res.on('data', (chunk) => {
            received += chunk.length;
            if (received > maxBytes) return abort(new Error('更新包超过大小限制（500MB）'), false);
            if (onProgress) onProgress(received, total);
          });
          out.on('finish', () => {
            if (aborted) return;
            if (received <= 0) {
              // finish 早于 close：句柄可能还没释放，等 close 再删空文件。
              if (out.closed) return fail(new Error('下载文件为空'), false);
              out.once('close', () => fail(new Error('下载文件为空'), false));
              return;
            }
            finish(resolve, { size: received, totalBytes: total, resumed: startAt > 0 });
          });
          res.pipe(out);
        });
      } catch (error) {
        return fail(error, true);
      }
      req.on('error', (error) => fail(error, true));
      // 用「无数据容忍时长」而不是元数据超时：慢速链路只要还在出数据就不该被掐断。
      req.setTimeout(UPDATE_STALL_TIMEOUT, () => {
        try { req.destroy(); } catch (_) {}
        fail(new Error('下载停滞超过 ' + Math.round(UPDATE_STALL_TIMEOUT / 1000) + ' 秒'), true);
      });
    };
    visit(url);
  });
}

function downloadUpdateWindows() {
  if (updateDownloadPromise) return updateDownloadPromise;
  updateDownloadPromise = Promise.resolve()
    .then(() => downloadUpdateWindowsInternal())
    .finally(() => { updateDownloadPromise = null; });
  return updateDownloadPromise;
}

async function downloadUpdateWindowsInternal() {
  updateState.downloaded = false;
  updateState.verified = false;
  updateState.packagePath = null;
  updateState.error = null;
  updateState.progress = 0;
  updateState.downloadedBytes = 0;
  updateState.totalBytes = Number(updateState.dmgSize) || 0;
  updateState.downloadRate = 0;
  updateState.etaSeconds = null;

  if (!updateState.dmgUrl || !updateState.assetName) {
    throw new Error('没有可下载的更新包，请重新检查更新');
  }
  const assetName = path.basename(updateState.assetName);
  if (!/\.(exe|zip)$/i.test(assetName)) {
    throw new Error('更新包类型不受支持: ' + assetName);
  }
  if (!validateAssetUrl(updateState.dmgUrl)) {
    throw new Error('更新包下载地址不在允许的白名单');
  }
  // 校验文件不是必须的：release notes 里已经带了该资产的 SHA-256 时，
  // 镜像站没发布 SHA256SUMS.txt 也能校验安装包，否则少一个附件就永远装不上。
  const knownSha = /\b[a-f0-9]{64}\b/i.test(String(updateState.assetSha256 || ''))
    ? String(updateState.assetSha256).trim().toLowerCase()
    : null;
  if (!updateState.checksumsUrl && !knownSha) {
    throw new Error('发布缺少 SHA256SUMS.txt，也没有可用的 SHA-256，无法校验更新包');
  }
  if (updateState.checksumsUrl && !validateAssetUrl(updateState.checksumsUrl)) {
    throw new Error('校验文件下载地址不在允许的白名单');
  }

  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  // 安装包先落成 <asset>.part，校验通过才改名；失败保留 .part 供下次续传。
  // 不再用 mkdtemp 临时目录：daemon 中途被结束（安装脚本会杀掉它）时临时目录
  // 不会被清理，会像以前那样留下几十 MB 的残缺包。
  const partPath = path.join(UPDATE_DIR, assetName + '.part');
  const checksumsTemp = path.join(UPDATE_DIR, 'SHA256SUMS.txt');
  const finalPath = path.join(UPDATE_DIR, assetName);
  const partialBytes = () => {
    try {
      const st = fs.statSync(partPath);
      return st.isFile() ? st.size : 0;
    } catch (_) {
      return 0;
    }
  };
  removeStaleUpdatePartials(UPDATE_DIR, [path.basename(partPath)]);
  // 上一次下到一半的字节数：面板可以直接显示「已下载 X，可续传」。
  updateState.downloadedBytes = partialBytes();
  let expectedTotal = Number(updateState.dmgSize) || 0;
  if (!updateState.totalBytes) updateState.totalBytes = expectedTotal;

  try {
    updateState.status = 'downloading';
    updateState.message = '正在下载校验文件…';
    updateDebug('download-start', {
      assetName,
      assetUrl: updateState.dmgUrl,
      checksumsUrl: updateState.checksumsUrl,
      expectedSize: updateState.dmgSize,
      resumeFrom: updateState.downloadedBytes,
    });
    const mirrors = updateDownloadMirrors(assetName);
    let expectedSha = knownSha;
    // 校验文件也可能只在某一个源上有：按当前地址 → 各镜像的顺序逐个试。
    const checksumsUrls = [];
    const addChecksums = (url) => {
      if (!url || checksumsUrls.includes(url) || !validateAssetUrl(url)) return;
      checksumsUrls.push(url);
    };
    addChecksums(updateState.checksumsUrl);
    for (const item of mirrors) addChecksums(item.checksumsUrl);
    if (checksumsUrls.length) {
      try {
        const fetched = await downloadChecksumsMap(checksumsTemp, checksumsUrls, assetName);
        expectedSha = fetched.map[assetName];
        if (checksumsUrls.length > 1) {
          updateDebug('checksums-source', { url: fetched.url, candidates: checksumsUrls.length });
        }
      } catch (error) {
        // 离线/限流时取不到 SHA256SUMS，但上次检查已经把哈希缓存下来：
        // 只要缓存哈希还在，就仍然能校验已下载的包，不该让 40MB 白下。
        if (!expectedSha) throw error;
        log('[update] 取校验文件失败，改用上次缓存的 SHA-256 校验: ' + (error && error.message ? error.message : error));
      }
    } else {
      log('[update] 发布没有 SHA256SUMS.txt，改用 release notes 里的 SHA-256 校验');
    }
    updateState.assetSha256 = expectedSha;

    if (fs.existsSync(finalPath) && verifySha256(finalPath, expectedSha)) {
      const size = fs.statSync(finalPath).size;
      updateState.downloaded = true;
      updateState.verified = true;
      updateState.packagePath = finalPath;
      updateState.progress = 100;
      updateState.downloadedBytes = size;
      updateState.totalBytes = size;
      updateState.downloadRate = 0;
      updateState.etaSeconds = 0;
      updateState.status = 'idle';
      updateState.message = '安装包已就绪（校验通过）';
      updateDebug('download-cache-hit', { assetName, size, sha256: expectedSha });
      return finalPath;
    }
    if (fs.existsSync(finalPath)) {
      try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
    }
    // 残留的 .part 若已经超过声明大小（换过源的旧包），先丢掉再下。
    if (expectedTotal && partialBytes() > expectedTotal) {
      try { fs.rmSync(partPath, { force: true }); } catch (_) {}
    }

    const resumedFrom = partialBytes();
    updateState.status = 'downloading';
    updateState.message = resumedFrom > 0
      ? '正在下载安装包…（从 ' + formatMegabytes(resumedFrom) + ' 处续传）'
      : '正在下载安装包…';
    const sampler = createDownloadProgressSampler(partPath, () => expectedTotal, (bytes, total, rate) => {
      if (total) expectedTotal = total;
      updateState.downloadedBytes = bytes;
      updateState.totalBytes = expectedTotal || 0;
      updateState.downloadRate = rate || 0;
      if (expectedTotal) {
        updateState.progress = Math.min(99, Math.round((bytes / expectedTotal) * 100));
        updateState.etaSeconds = updateState.downloadRate > 0
          ? Math.max(0, Math.ceil((expectedTotal - bytes) / updateState.downloadRate))
          : null;
      } else {
        // 服务端没给总大小：保留字节数与速率，进度条走「不确定」样式。
        updateState.progress = 0;
        updateState.etaSeconds = null;
      }
    });
    try {
      let lastError = null;
      for (let attempt = 1; attempt <= UPDATE_DOWNLOAD_ATTEMPTS; attempt += 1) {
        // 失败按镜像列表轮转：第 1 次用当前源，之后依次换到另一个源的同一资产。
        // 同一 release 的资产字节一致，换源仍能从 .part 续传，最终由 SHA-256 兜底。
        const mirror = mirrors[(attempt - 1) % mirrors.length];
        if (attempt > 1) {
          const at = partialBytes();
          updateState.message = '下载中断，正在重试（' + attempt + '/' + UPDATE_DOWNLOAD_ATTEMPTS + '）'
            + '，源 ' + mirror.source
            + (at > 0 ? '，从 ' + formatMegabytes(at) + ' 处续传…' : '…');
          updateDebug('download-retry', { attempt, source: mirror.source, resumeFrom: at, error: lastError && lastError.message });
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
        try {
          await downloadAssetWithFallback(mirror.url, partPath, {
            maxBytes: UPDATE_MAX_DOWNLOAD_BYTES,
            resume: true,
            onResumeReset: (bytes) => log('[update] 服务端未返回 206，丢弃已下载 ' + bytes + ' 字节重下'),
          });
          lastError = null;
          if (attempt > 1) log('[update] 换源下载成功: ' + mirror.source);
          break;
        } catch (error) {
          lastError = error;
          log('[update] 下载失败（第 ' + attempt + '/' + UPDATE_DOWNLOAD_ATTEMPTS + ' 次，源 ' + mirror.source + '）：'
            + (error && error.message ? error.message : error));
          if (attempt >= UPDATE_DOWNLOAD_ATTEMPTS) throw error;
          if (mirrors.length > 1) {
            const next = mirrors[attempt % mirrors.length];
            if (next.source !== mirror.source) {
              log('[update] ' + mirror.source + ' 不可用，改用 ' + next.source + ' 上的同一安装包');
              updateDebug('download-mirror-switch', { from: mirror.source, to: next.source, error: error && error.message });
            }
          }
        }
      }
    } finally {
      sampler.stop();
    }

    updateState.status = 'verifying';
    updateState.progress = 100;
    updateState.message = '校验安装包…';
    const stat = fs.statSync(partPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error('下载的安装包为空');
    }
    if (!verifySha256(partPath, expectedSha)) {
      try { fs.rmSync(partPath, { force: true }); } catch (_) {}
      throw new Error('SHA-256 校验失败，已删除损坏的安装包');
    }
    try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
    fs.renameSync(partPath, finalPath);

    updateState.downloaded = true;
    updateState.verified = true;
    updateState.packagePath = finalPath;
    updateState.progress = 100;
    updateState.downloadedBytes = stat.size;
    updateState.totalBytes = stat.size;
    updateState.downloadRate = 0;
    updateState.etaSeconds = 0;
    updateState.status = 'idle';
    updateState.message = '安装包已就绪（校验通过）';
    log(`[update] 下载并校验完成 ${assetName} sha256=${expectedSha}`);
    updateDebug('download-verified', { assetName, size: stat.size, sha256: expectedSha });
    // 把哈希一起缓存：下次 daemon 重启、或离线取不到 SHA256SUMS 时，
    // 仍能校验已下载的包并直接安装，不用重下 40MB。
    try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
    return finalPath;
  } catch (error) {
    updateState.status = 'error';
    updateState.error = error && error.message ? error.message : String(error);
    updateState.message = '更新包下载或校验失败';
    // 失败时不要假装「什么都没有」：把已保留的字节数报给面板，让用户知道可以续传。
    const kept = partialBytes();
    if (kept > 0) {
      updateState.downloadedBytes = kept;
      if (!updateState.totalBytes) updateState.totalBytes = expectedTotal || 0;
      updateState.message = '下载中断：已保留 ' + formatMegabytes(kept) + '，点「重试」可从中断处续传';
    }
    log(`[update] 下载失败 ${assetName}: ${updateState.error}`);
    updateDebug('download-error', { assetName, error: updateState.error, keptBytes: kept });
    throw error;
  }
}

function applyUpdateWindows() {
  if (updateApplyPromise) return updateApplyPromise;
  updateApplyPromise = Promise.resolve()
    .then(() => applyUpdateWindowsInternal())
    .finally(() => { updateApplyPromise = null; });
  return updateApplyPromise;
}

// apply-update.ps1 在独立进程树里跑，daemon 拿不到它的退出码（脚本成功时会直接把
// daemon 杀掉）。所以用安装日志做回执：出现 `FAILED attempt=<id>` 就立刻把状态
// 置为 error，避免面板永远停在「安装中…」；出现 `done attempt=<id>` 说明替换完成，
// 此时 daemon 正在被结束，不再改状态。
// apply.log 是外部脚本写的，任何进程都能往里追加一行 ATTEMPT {...}。回执只用于
// 更新面板的进度/诊断，因此只接受已知字段与已知类型：未知字段、类型不符、超长
// 字符串一律丢弃，避免伪造回执把任意内容灌进 updateState.attempt。
const UPDATE_RECEIPT_FIELD_TYPES = {
  attemptId: 'string',
  status: 'string',
  stage: 'string',
  stageStartedAt: 'string',
  stageDeadlineAt: 'string',
  deadlineAt: 'string',
  finishedAt: 'string',
  error: 'string',
  errorCode: 'string',
  pid: 'number',
  progress: 'number',
  retryable: 'boolean',
  manualRequired: 'boolean',
  progressKnown: 'boolean',
  rollbackSucceeded: 'boolean',
};
const UPDATE_RECEIPT_STRING_MAX = 2000;
const UPDATE_RECEIPT_ENUM_RE = /^[a-z][a-z0-9-]{0,47}$/;
function sanitizeUpdateReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const clean = {};
  let accepted = 0;
  for (const [key, type] of Object.entries(UPDATE_RECEIPT_FIELD_TYPES)) {
    if (!Object.prototype.hasOwnProperty.call(receipt, key)) continue;
    const value = receipt[key];
    if (type === 'boolean') {
      if (typeof value !== 'boolean') continue;
      clean[key] = value;
    } else if (type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      // 进度是百分比：越界值与负数都说明回执不可信，直接丢弃该字段。
      if (key === 'progress' && (value < 0 || value > 100)) continue;
      if (key === 'pid' && (!Number.isInteger(value) || value <= 0)) continue;
      clean[key] = value;
    } else {
      if (typeof value !== 'string' || !value) continue;
      if ((key === 'status' || key === 'stage' || key === 'errorCode') && !UPDATE_RECEIPT_ENUM_RE.test(value)) continue;
      clean[key] = value.slice(0, UPDATE_RECEIPT_STRING_MAX);
    }
    accepted += 1;
  }
  return accepted ? clean : null;
}

function watchApplyOutcome(attemptId, applyLogPath) {
  if (!attemptId) return;
  const timer = setInterval(() => {
    if (updateState.status !== 'installing' || updateState.attemptId !== attemptId) {
      clearInterval(timer);
      return;
    }
    // 统一截止时间之前持续监听，不再用固定的 90 次轮询提前放弃；
    // 超过截止时间交由 armInstallingWatchdog 收尾：这里必须停掉本定时器，
    // 否则面板状态会被两个定时器同时写。
    if (updateState.attempt && getUpdateAttemptTiming(updateState.attempt).expired) {
      clearInterval(timer);
      return;
    }
    let text = '';
    try {
      text = fs.readFileSync(applyLogPath, 'utf8');
    } catch (_) {
      return;
    }
    const tail = text.slice(-8192);
    // 新版脚本会写 ATTEMPT {...} 结构化回执：优先使用其中的阶段、截止时间与错误码。
    const receipt = sanitizeUpdateReceipt(parseUpdateAttemptReceipts(tail, attemptId));
    if (receipt) {
      updateState.attempt = Object.assign({}, updateState.attempt, receipt);
      if (receipt.stage && updateState.applyStage !== receipt.stage) {
        updateState.applyStage = receipt.stage;
        updateDebug('apply-stage', { attemptId, stage: receipt.stage });
      }
      if (receipt.status === 'error') {
        clearInterval(timer);
        updateState.status = 'error';
        updateState.error = receipt.error || '安装脚本执行失败';
        updateState.message = '安装失败：' + updateState.error;
        log('[update] apply-update.ps1 报告失败 attempt=' + attemptId + ': ' + updateState.error);
        updateDebug('apply-script-failed', {
          attemptId,
          error: updateState.error,
          errorCode: receipt.errorCode || null,
          retryable: receipt.retryable,
          manualRequired: receipt.manualRequired,
        });
        return;
      }
      if (receipt.status === 'done') {
        clearInterval(timer);
        updateState.applyStage = 'done';
        updateDebug('apply-script-done', { attemptId });
        return;
      }
    }
    if (tail.includes('FAILED attempt=' + attemptId)) {
      clearInterval(timer);
      const line = tail.split(/\r?\n/).reverse().find((item) => item.includes('FAILED attempt=' + attemptId)) || '';
      const reason = (line.split('error=')[1] || '').trim() || '安装脚本执行失败';
      updateState.status = 'error';
      updateState.error = reason;
      updateState.message = '安装失败：' + reason;
      log('[update] apply-update.ps1 报告失败 attempt=' + attemptId + ': ' + reason);
      updateDebug('apply-script-failed', { attemptId, error: reason });
      return;
    }
    // 安装阶段回执：apply-update.ps1 每进入一步就写一行 STAGE <name>，
    // 面板据此把「安装中…」变成有百分比的进度，而不是一直停在 100% 的旧下载条。
    const stageLines = tail.split(/\r?\n/);
    for (let i = stageLines.length - 1; i >= 0; i -= 1) {
      const match = /\bSTAGE\s+([a-z][a-z-]*)/.exec(stageLines[i]);
      if (!match) continue;
      if (updateState.applyStage !== match[1]) {
        updateState.applyStage = match[1];
        updateDebug('apply-stage', { attemptId, stage: match[1] });
      }
      break;
    }
    if (tail.includes('done attempt=' + attemptId)) {
      clearInterval(timer);
      updateState.applyStage = 'done';
      updateDebug('apply-script-done', { attemptId });
    }
  }, 2000);
  if (timer.unref) timer.unref();
}

// 安装脚本越过统一截止时间后仍存活时，最多再等待一个有界宽限。超过后必须进入
// 可诊断终态（manualRequired），否则面板会永久停在「安装中」。PID 复用由
// apply-attempt.json 里的 attemptId 约束：回执不属于本次尝试就不算脚本存活。
const APPLY_SCRIPT_GRACE_MS = 10 * 60 * 1000;
// 脚本进程被拉起后 30 秒内仍没有任何本次 attempt 的回执，基本可以判定
// wscript/powershell 被安全软件拦截（正常启动 1~3 秒就会写 ATTEMPT 行）。
const APPLY_START_GRACE_MS = 30 * 1000;

// 本次安装尝试是否已真正启动：apply-attempt.json 出现同 attemptId 的回执，
// 或 apply.log 在启动后被追加且包含 attemptId。
function applyScriptStarted(attemptId, startedAt, applyLogPath) {
  try {
    const receipt = JSON.parse(fs.readFileSync(path.join(UPDATE_DIR, 'apply-attempt.json'), 'utf8'));
    if (receipt && receipt.attemptId === attemptId) return true;
  } catch (_) {}
  try {
    const st = fs.statSync(applyLogPath);
    if (!st.isFile() || st.mtimeMs + 5000 < startedAt) return false;
    const tail = fs.readFileSync(applyLogPath, 'utf8').slice(-16384);
    return tail.includes(attemptId);
  } catch (_) {
    return false;
  }
}

// 判断脚本桥接进程（wscript.exe）是否仍存活：它还活着时 VBS 会在 30 秒内
// 自己写 spawn-error 回执，daemon 不能抢先把状态判死。
function processAlive(pid) {
  const value = Number(pid);
  if (!value) return false;
  try { process.kill(value, 0); return true; }
  catch (error) { return !!error && error.code === 'EPERM'; }
}
function applyScriptGraceExpired(deadline, now, graceMs) {
  if (deadline === null || deadline === undefined || deadline === '') return false;
  const base = Number(deadline);
  if (!Number.isFinite(base)) return false;
  const window = Number(graceMs) || APPLY_SCRIPT_GRACE_MS;
  return Number(now) >= base + window;
}

// 安装脚本进程是否仍存活：apply-update.ps1 每个阶段都把自身 PID 写进
// update/apply-attempt.json。只有脚本确实消失，watchdog 才能把尝试判为超时。
function applyScriptProcessAlive(attemptId) {
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(path.join(UPDATE_DIR, 'apply-attempt.json'), 'utf8')); }
  catch (_) { return false; }
  if (!receipt || receipt.attemptId !== attemptId) return false;
  const pid = Number(receipt.pid);
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return !!error && error.code === 'EPERM'; }
}

// 安装阶段硬上限：apply-update.ps1 被杀软拦截或静默失败时不会有任何回执，
// 状态必须在统一截止时间后自己退回 error，否则更新面板会被永久焊死在「安装中…」，
// 之后连「检查更新」都会被 installing 守卫拒掉。
function armInstallingWatchdog(attemptId, timeoutMs, applyLogPath) {
  if (!attemptId) return;
  const limit = Number(timeoutMs) || UPDATE_ATTEMPT_TIMEOUT_MS;
  const startedAt = Date.now();
  const logPath = applyLogPath || path.join(UPDATE_DIR, 'apply.log');
  const timer = setInterval(() => {
    if (updateState.status !== 'installing' || updateState.attemptId !== attemptId) {
      clearInterval(timer);
      return;
    }
    const elapsed = Date.now() - startedAt;
    // 快速失败：30 秒内连「脚本已启动」的回执都没有，不必干等 30 分钟。
    // wscript 仍存活时说明桥接已拉起，VBS 会在 30 秒内自己写 spawn-error，
    // 给它到 45 秒的余量，避免和桥接回执互相抢状态。
    if (elapsed >= APPLY_START_GRACE_MS && !applyScriptStarted(attemptId, startedAt, logPath)) {
      const bridgeAlive = processAlive(updateState.scriptSpawnPid);
      if (!bridgeAlive || elapsed >= APPLY_START_GRACE_MS * 1.5) {
        clearInterval(timer);
        updateState.attempt = failUpdateAttempt(updateState.attempt, new Error('安装脚本未能启动'), {
          errorCode: 'no-receipt',
          stage: 'precheck',
        });
        // 30 秒内没回执不代表脚本一定失败：安全软件可能在用户点“允许”后才放行。
        // 保留并发拦截，等 apply-attempt.json 出现本次 attemptId 时拒绝再次启动；
        // 如果始终没有回执，下一次 apply 会因进程不存在而自动解除拦截。
        updateState.scriptStillRunning = { attemptId, since: Date.now(), graceMs: APPLY_SCRIPT_GRACE_MS };
        updateState.status = 'error';
        updateState.message = '安装脚本未能启动';
        updateState.error = '安装脚本未能启动（可能被安全软件拦截）。请将 WorkDaddy 加入安全软件白名单后重试，'
          + '或手动运行更新目录中的安装包：' + (updateState.packagePath || UPDATE_DIR);
        log('[update] 安装脚本未能启动 attempt=' + attemptId);
        updateDebug('apply-never-started', { attemptId, elapsedMs: elapsed });
        return;
      }
    }
    const timing = updateState.attempt ? getUpdateAttemptTiming(updateState.attempt) : null;
    const deadline = timing && !timing.expired
      ? Date.now() + timing.remainingMs
      : startedAt + limit;
    if (Date.now() < deadline) return;
    // 回滚阶段允许越过总截止时间（update-service 按回滚自己的阶段预算计算），
    // 脚本也可能仍在替换文件。此时若直接标记超时，面板会放行「重试」并并发
    // 第二个 apply-update.ps1，两个脚本同时改安装目录必然互毁；继续等回执。
    if (updateState.attempt && isUpdateAttemptActive(updateState.attempt, Date.now())) return;
    if (applyScriptProcessAlive(attemptId)) {
      if (!applyScriptGraceExpired(deadline, Date.now())) {
        if (!updateState.scriptStillRunning || updateState.scriptStillRunning.attemptId !== attemptId) {
          updateState.scriptStillRunning = { attemptId, since: Date.now(), graceMs: APPLY_SCRIPT_GRACE_MS };
          log('[update] 安装脚本越过截止时间仍存活，最多再等待 ' + Math.round(APPLY_SCRIPT_GRACE_MS / 60000) + ' 分钟');
          updateDebug('apply-script-still-running', { attemptId, graceMs: APPLY_SCRIPT_GRACE_MS });
        }
        return;
      }
      // 宽限用尽：进入可诊断终态，但仍保留 scriptStillRunning，防止并发启动
      // 第二个安装器与仍存活的脚本互相改安装目录。
      clearInterval(timer);
      updateState.attempt = failUpdateAttempt(updateState.attempt, new Error('安装脚本在超过截止时间后仍然存活'), {
        errorCode: 'script-still-running',
        stage: updateState.applyStage || undefined,
      });
      updateState.status = 'error';
      updateState.message = '安装脚本仍在运行，需手动处理';
      updateState.error = '安装脚本超过截止时间后仍存活，面板已停止等待；请查看安装日志或手动结束该进程后再重试';
      updateState.scriptStillRunning = { attemptId, since: Date.now(), graceMs: APPLY_SCRIPT_GRACE_MS };
      log('[update] 安装脚本越过宽限仍未结束 attempt=' + attemptId);
      updateDebug('apply-script-still-running-timeout', { attemptId, graceMs: APPLY_SCRIPT_GRACE_MS });
      return;
    }
    clearInterval(timer);
    updateState.attempt = failUpdateAttempt(updateState.attempt, new Error('安装脚本在统一截止时间前没有任何完成回执'), {
      errorCode: 'timeout',
      stage: updateState.applyStage || undefined,
    });
    updateState.status = 'error';
    updateState.message = '安装超时';
    updateState.error = '安装脚本在 ' + Math.round(limit / 1000)
      + ' 秒内没有完成（可能被安全软件拦截），请查看安装日志或手动运行安装包';
    log('[update] 安装超时 attempt=' + attemptId);
    updateDebug('apply-timeout', { attemptId, limitMs: limit });
  }, 5000);
  if (timer.unref) timer.unref();
}

async function applyUpdateWindowsInternal() {
  // 安装任务的 API 层互斥：脚本已经启动后 updateApplyPromise 就 resolve 了，
  // 连点两次会再 spawn 一个 apply-update.ps1，两个脚本同时移动同一个目录必然互毁。
  if (updateState.status === 'installing' && updateState.attemptId) {
    log('[update] 已有安装任务在执行 attempt=' + updateState.attemptId + '，忽略重复请求');
    updateDebug('apply-duplicate-ignored', { attemptId: updateState.attemptId });
    return {
      ok: true,
      started: false,
      alreadyRunning: true,
      status: 'installing',
      attemptId: updateState.attemptId,
      message: '安装已在进行中，无需重复点击',
    };
  }
  // 宽限用尽后状态会退回 error，但旧脚本可能仍在运行；此时放行新的 apply-update
  // 会并发两个安装器互毁。只有回执进程确实不在（含 attemptId 不匹配）才解除拦截；
  // 进程仍存活就继续 manualRequired 拒绝，不能按 PID 复用猜测放行。
  const stillRunning = updateState.scriptStillRunning;
  if (stillRunning) {
    if (applyScriptProcessAlive(stillRunning.attemptId)) {
      log('[update] 上一次安装脚本仍在运行 attempt=' + stillRunning.attemptId + '，拒绝并发启动');
      updateDebug('apply-script-still-running-ignored', { attemptId: stillRunning.attemptId });
      return {
        ok: true,
        started: false,
        alreadyRunning: true,
        status: 'error',
        manualRequired: true,
        attemptId: stillRunning.attemptId,
        message: '上一次安装脚本仍在运行，请结束该进程或重启客户端后再试',
      };
    }
    log('[update] 安装脚本已结束，解除并发拦截 attempt=' + stillRunning.attemptId);
    updateDebug('apply-script-liveness-cleared', { attemptId: stillRunning.attemptId });
    updateState.scriptStillRunning = null;
  }
  if (!updateState.downloaded || !updateState.verified || !updateState.packagePath) {
    // daemon 可能刚重启过：updateState 是内存态，但安装包与哈希信息都在磁盘上。
    // 先尝试恢复，恢复失败才让用户重新下载。
    restoreDownloadedUpdateState();
  }
  if (!updateState.downloaded || !updateState.verified || !updateState.packagePath) {
    updateState.status = 'error';
    updateState.error = '尚未下载并校验更新包，请先点击「立即更新」完成下载后再安装';
    updateState.message = '更新包未通过校验';
    throw new Error(updateState.error);
  }
  const packagePath = path.resolve(updateState.packagePath);
  if (!/\.(exe|zip)$/i.test(packagePath) || !fs.existsSync(packagePath)) {
    updateState.status = 'error';
    updateState.error = '已校验的更新包不存在或已被删除，请重新点击「立即更新」下载';
    updateState.message = '更新包不存在';
    throw new Error(updateState.error);
  }
  // 安装前复核哈希：拿不到可信摘要就不安装。下载侧已强制要求 SHA-256、
  // 重启恢复侧也会复核，这里不再保留「无哈希仅校验非空」的放行分支——那会在
  // 将来放宽下载校验时直接变成供应链缺口。
  const expectedSha = /\b[a-f0-9]{64}\b/i.test(String(updateState.assetSha256 || ''))
    ? String(updateState.assetSha256).trim().toLowerCase()
    : null;
  if (!expectedSha) {
    updateState.status = 'error';
    updateState.error = '安装包缺少可信的 SHA-256 校验值，已停止安装';
    updateState.message = '更新包缺少完整性校验';
    throw new Error(updateState.error);
  }
  if (!verifySha256(packagePath, expectedSha)) {
    updateState.status = 'error';
    updateState.error = '安装前复核 SHA-256 失败，已停止安装';
    updateState.message = '更新包校验失败';
    throw new Error(updateState.error);
  }
  // 复用安装目录内已有的 apply-update.ps1：停止 watchdog/客户端、替换文件、
  // 启动新版并验证，失败时回滚。daemon 不直接剪切安装目录。
  const scriptPath = path.join(WORKDADDY_DIR_WIN, 'scripts', 'apply-update.ps1');
  if (!fs.existsSync(scriptPath)) {
    updateState.status = 'error';
    updateState.error = '安装目录缺少 apply-update.ps1，无法启动更新；请重新安装客户端后再试（更新包仍在更新目录，可手动运行）';
    updateState.message = '无法启动更新脚本';
    throw new Error(updateState.error);
  }
  const attempt = {
    id: crypto.randomUUID(),
    status: 'starting',
    platform: process.platform,
    fromVersion: DAEMON_VERSION,
    targetVersion: updateState.latest,
    startedAt: new Date().toISOString(),
    pid: process.pid,
    dataDir: DATA_DIR,
    packagePath,
    assetName: updateState.assetName,
    debugLog: UPDATE_DEBUG_LOG,
  };
  updateState.attemptId = attempt.id;
  updateState.applyStage = 'precheck';
  updateState.scriptSpawnPid = 0;
  updateState.attempt = createUpdateAttempt({
    attemptId: attempt.id,
    pid: process.pid,
    timeoutMs: UPDATE_ATTEMPT_TIMEOUT_MS,
    now: Date.now(),
  });
  writeUpdateAttempt(attempt);
  updateState.status = 'installing';
  updateState.message = '正在安装新版本…';
  updateState.error = null;
  updateDebug('apply-start', {
    attemptId: attempt.id,
    fromVersion: DAEMON_VERSION,
    targetVersion: updateState.latest,
    packagePath,
    appDir: WORKDADDY_DIR_WIN,
    portable: IS_PORTABLE_WIN,
  });

  // 替换程序文件前必须确认客户端进程枚举完整；不可读进程可能仍在运行并锁住文件。
  try {
    assertProcessEnumerationComplete(enumerateWindowsWorkBuddyProcesses());
  } catch (error) {
    attempt.status = 'blocked';
    attempt.finishedAt = new Date().toISOString();
    attempt.error = error.message;
    writeUpdateAttempt(attempt);
    updateState.status = 'error';
    updateState.message = '无法确认客户端进程状态，已停止安装';
    updateState.error = error.message;
    updateDebug('apply-error', {
      attemptId: attempt.id, stage: 'process-enumeration', error: error.message,
    });
    throw error;
  }

  const vbsPath = resolveApplyUpdateVbs();
  const wscriptPath = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'wscript.exe');
  const args = [
    '//nologo', vbsPath,
    scriptPath,
    '-SrcPackage', packagePath,
    '-AppDir', WORKDADDY_DIR_WIN,
    '-Port', String(ACTUAL_PORT),
    '-Profile', PROFILE.id,
    '-AttemptId', attempt.id,
    // 统一总截止时间由 daemon 决定并传给脚本，避免前端 180 秒、后台 240 秒、
    // 安装器 600 秒三套超时互相打架。脚本内部各阶段仍受各自预算约束。
    '-DeadlineAt', updateState.attempt.deadlineAt,
    '-AttemptTimeoutMs', String(UPDATE_ATTEMPT_TIMEOUT_MS),
    // 必须显式传日志路径：脚本自己按 %APPDATA%\WorkDaddy 推算，一旦
    // WBSWITCH_DATA_DIR 被定制（便携/多实例），两边路径就会分叉，
    // watchApplyOutcome 永远读不到 FAILED 回执，面板只能等到超时。
    '-LogPath', path.join(UPDATE_DIR, 'apply.log'),
  ];
  await new Promise((resolve, reject) => {
    let settled = false;
    // 显式切到临时目录：daemon 的 cwd 可能是安装目录下的 scripts，
    // 常驻脚本以它为 cwd 会让便携版更新时 Move-Item 因目录占用失败。
    const child = spawn(wscriptPath, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      attempt.status = 'spawn-error';
      attempt.finishedAt = new Date().toISOString();
      attempt.error = error.message;
      writeUpdateAttempt(attempt);
      updateState.status = 'error';
      updateState.message = '无法启动更新脚本';
      updateState.error = error.message;
      updateDebug('apply-error', { attemptId: attempt.id, error: error.message });
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      attempt.status = 'script-started';
      attempt.scriptPid = child.pid;
      // watchdog 用这个 PID 判断桥接是否仍存活：wscript 活着时不能再抢先判失败。
      updateState.scriptSpawnPid = child.pid;
      writeUpdateAttempt(attempt);
      // watchdog 必须在 spawn 成功后再启动：startedAt 要对齐真实启动时刻，
      // 不能把前面的进程枚举/spawn 耗时算进「脚本 30 秒未启动」的宽限。
      armInstallingWatchdog(attempt.id, UPDATE_ATTEMPT_TIMEOUT_MS, path.join(UPDATE_DIR, 'apply.log'));
      log('[update] apply-update.ps1 已启动 pid=' + child.pid + ' attempt=' + attempt.id);
      updateDebug('apply-script-spawned', {
        attemptId: attempt.id,
        pid: child.pid,
        scriptPath,
        packagePath,
        appDir: WORKDADDY_DIR_WIN,
      });
      // 脚本失败时不会替换 daemon，必须靠安装日志回执把状态切成 error，
      // 否则面板会一直显示「安装中…」，用户只能反复点、看不到任何原因。
      watchApplyOutcome(attempt.id, path.join(UPDATE_DIR, 'apply.log'));
      resolve();
    });
  });
  return {
    ok: true,
    started: true,
    status: 'installing',
    message: '已开始安装新版本，请稍候…',
    attemptId: attempt.id,
  };
}

// 多源同时可用时取最高版本；同版本优先使用带安装包的候选。
function selectBestUpdateCandidate(candidates) {
  return (candidates || []).filter((candidate) => candidate && candidate.latest).sort((a, b) => {
    const version = semverCompare(b.latest, a.latest);
    if (version) return version;
    return (Number(!!b.asset) - Number(!!a.asset)) || (Number(a.order) || 0) - (Number(b.order) || 0);
  })[0] || null;
}

function selectUpdateAsset(source, rel) {
  const assets = (rel.assets || []).filter((asset) =>
    asset && typeof asset.name === 'string' &&
    typeof asset.browser_download_url === 'string' &&
    asset.browser_download_url.startsWith(source.downloadRoot + '/') &&
    validateAssetUrl(asset.browser_download_url)
  );
  if (IS_LINUX) {
    const asset = selectReleaseAsset(rel, { profileId: PROFILE.id, deb: true, arch: process.arch });
    if (!asset) return null;
    const url = String(asset.browser_download_url || '');
    return url.startsWith(source.downloadRoot + '/') && validateAssetUrl(url) ? asset : null;
  }
  if (!IS_WIN) {
    const asset = selectReleaseAsset(rel, { profileId: PROFILE.id, dmg: true });
    if (!asset) return null;
    const url = String(asset.browser_download_url || '');
    return url.startsWith(source.downloadRoot + '/') && validateAssetUrl(url) ? asset : null;
  }
  // Windows 资产选择统一走 update-service.js：同时兼容新包名与历史 Release
  // 的带连字符命名，避免 AI/CN 在旧资产上误报「没有适用安装包」。
  const asset = selectReleaseAsset(rel, { profileId: PROFILE.id, portable: IS_PORTABLE_WIN });
  if (!asset) return null;
  const url = String(asset.browser_download_url || '');
  return url.startsWith(source.downloadRoot + '/') && validateAssetUrl(url) ? asset : null;
}

function makeUpdateCandidate(source, rel, order) {
  // 用 update-service 的统一解析：纯 v 前缀、产品前缀 tag、预发布后缀都能取出真版本号。
  // 旧的 `.replace(/^v/i,'')` 遇到 `WorkDaddy-v5.2.0.8` 会留下前缀，后续按段解析成 0。
  const latest = releaseVersion(rel);
  if (!latest) return null;
  const notes = (rel.body || '').slice(0, 2000);
  const asset = selectUpdateAsset(source, rel);
  return {
    source, order, rel, latest, notes, asset,
    dmgUrl: asset ? `${source.downloadRoot}/${rel.tag_name}/${asset.name}` : null,
    dmgSize: asset ? (Number(asset.size) || 0) : 0,
    dmgSha256: asset ? (normalizeAssetSha256(asset.digest) || parseSha256Map(notes)[asset.name] || parseSha256(notes)) : null,
  };
}

// 检查更新：同时请求所有更新源，选择最高版本（同版本优先有包），结果写缓存。
function checkUpdate(force) {
  if (IS_WIN) return checkUpdateWindows(force);
  if (IS_PORTABLE_WIN) return Promise.resolve(updateState);
  if (updateCheckPromise) return updateCheckPromise;
  const sinceLastCheck = Date.now() - (updateState.lastCheckAttemptAt || updateState.checkedAt || 0);
  // 非强制请求复用 6 小时缓存；force=1 也至少间隔 60 秒，防止面板反复打开触发限流。
  if (updateState.latest && sinceLastCheck < (force ? UPDATE_FORCE_MIN_INTERVAL : UPDATE_CHECK_INTERVAL)) {
    return Promise.resolve(updateState);
  }
  updateState.status = 'checking';
  updateState.message = '正在检查更新…';
  updateState.error = null;
  updateState.lastCheckAttemptAt = Date.now();
  const order = updateSourceOrder();
  updateDebug('check-start', { force: !!force, current: DAEMON_VERSION, sources: order.map((s) => s.id) });
  let emptySources = 0;
  const attempts = order.map((source, orderIndex) => httpsGet(source.api).then(({ status, body }) => {
    if (status !== 200) {
      throw new Error('Releases API ' + status + (status === 404 ? '（仓库暂无 Release）' : ''));
    }
    return makeUpdateCandidate(source, JSON.parse(body), orderIndex);
  }).catch((err) => {
    if (isUpdateSourceEmpty(err)) {
      emptySources += 1;
      updateSourceCooldowns[source.id] = Date.now() + UPDATE_SOURCE_EMPTY_COOLDOWN;
      updateDebug('check-source-empty', { source: source.id, api: source.api });
      return null;
    }
    log(`[update] ${source.id} 源检查失败: ${err.message}`);
    updateDebug('check-source-failed', { source: source.id, api: source.api, error: err.message });
    return null;
  }));
  updateCheckPromise = Promise.all(attempts)
    .then((candidates) => {
      const latestCandidate = selectBestUpdateCandidate(candidates);
      if (!latestCandidate) {
        if (emptySources >= order.length) {
          // 所有源都 404：清掉旧缓存里的“新版本”，避免红点常亮/下载必 404。
          updateState.latest = DAEMON_VERSION;
          updateState.hasUpdate = false;
          updateState.dmgUrl = null;
          updateState.dmgSize = 0;
          updateState.assetName = null;
          updateState.dmgSha256 = null;
          updateState.notes = '';
          updateState.checkedAt = Date.now();
          updateState.status = 'idle';
          updateState.error = null;
          updateState.message = '已是最新版本';
          try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
          log('[update] 所有更新源均暂无 Release，按已是最新版本处理');
          updateDebug('check-no-release', { sources: order.map((source) => source.id) });
          return updateState;
        }
        throw new Error('所有更新源均不可用');
      }
      const packageCandidate = selectBestUpdateCandidate(candidates.filter((candidate) =>
        candidate && candidate.asset && semverCompare(candidate.latest, latestCandidate.latest) === 0
      ));
      const selectedCandidate = packageCandidate || latestCandidate;
      updateState.latest = latestCandidate.latest;
      updateState.hasUpdate = semverCompare(latestCandidate.latest, DAEMON_VERSION) > 0;
      updateState.source = selectedCandidate.source.id;
      // 所有本次正常返回 Release 的源都解除 404 冷却（可能不是最终被选中的那个）。
      for (const candidate of candidates) {
        if (candidate && candidate.source) delete updateSourceCooldowns[candidate.source.id];
      }
      updateState.releaseUrl = selectedCandidate.rel.html_url || (selectedCandidate.source.id === 'gitee' ? `https://gitee.com/${UPDATE_GITEE_REPO}/releases` : null);
      updateState.notes = latestCandidate.notes;
      updateState.dmgUrl = packageCandidate ? packageCandidate.dmgUrl : null;
      updateState.dmgSize = packageCandidate ? packageCandidate.dmgSize : 0;
      updateState.dmgSha256 = packageCandidate ? packageCandidate.dmgSha256 : null;
      updateState.assetName = packageCandidate && packageCandidate.asset ? packageCandidate.asset.name : null;
      updateState.checkedAt = Date.now();
      updateState.status = 'idle';
      updateState.message = updateState.hasUpdate ? '发现新版本 v' + latestCandidate.latest : '已是最新版本';
      // 缓存发布信息（含成功的更新源），不缓存依赖当前运行版本的判断结果。
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      log(`[update] 检查完成: source=${updateState.source} latest=${latestCandidate.latest} hasUpdate=${updateState.hasUpdate} (current=${DAEMON_VERSION})`);
      updateDebug('check-result', { source: updateState.source, current: DAEMON_VERSION, latest: latestCandidate.latest, hasUpdate: updateState.hasUpdate, assetName: updateState.assetName, assetSize: updateState.dmgSize, assetSha256: updateState.dmgSha256 });
      return updateState;
    })
    .catch((e) => {
      updateState.status = 'idle';
      updateState.error = e.message;
      updateState.message = '检查更新失败';
      log(`[update] 检查失败: ${e.message}`);
      updateDebug('check-error', { error: e.message });
      // 尝试读缓存兜底（上次成功的结果）
      try {
        const c = JSON.parse(fs.readFileSync(UPDATE_CHECK_CACHE, 'utf8'));
        const cachedLatest = String(c.latest || '').replace(/^v/, '');
        updateState.latest = cachedLatest;
        updateState.hasUpdate = semverCompare(cachedLatest, DAEMON_VERSION) > 0;
        updateState.dmgUrl = c.dmgUrl;
        updateState.dmgSize = Number(c.dmgSize) || 0;
        updateState.assetName = c.assetName || null;
        updateState.dmgSha256 = normalizeAssetSha256(c.dmgSha256) || normalizeAssetSha256(c.assetSha256) || parseSha256Map(c.notes)[c.assetName] || parseSha256(c.notes);
        updateState.notes = c.notes;
        updateState.checkedAt = c.checkedAt || Date.now();
        if (UPDATE_SOURCES.some((s) => s.id === c.source)) updateState.source = c.source;
        updateState.message = updateState.hasUpdate ? '发现新版本 v' + cachedLatest : '已是最新版本';
      } catch (_) {}
      // 失败时也持久化冷却信息，避免 daemon 重启后重打已知无效的源。
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      return updateState;
    })
    .finally(() => { updateCheckPromise = null; });
  return updateCheckPromise;
}

// 下载安装包（macOS .dmg / Windows Setup.exe 或旧 ZIP），流式写文件更新 progress，带 SHA-256 校验
// 同一 daemon 内只允许一个下载流程，避免并发请求互相删除/覆盖固定目标文件。
// 非 Windows 平台此前只认 GitHub asset.digest 或 release notes 里的哈希；
// 国内走 Gitee 时两者都可能没有，但 SHA256SUMS.txt 已经随 Release 发布。
// 下载前补取一次校验文件，取不到才按“无校验”中止。
async function refreshUpdateShaFromChecksums() {
  if (expectedUpdateSha256()) return true;
  const assetName = path.basename(String(updateState.assetName || ''));
  if (!assetName) return false;
  const urls = [];
  const add = (url) => {
    if (!url || urls.includes(url) || !validateAssetUrl(url)) return;
    urls.push(url);
  };
  add(updateState.checksumsUrl);
  for (const item of updateDownloadMirrors(assetName)) add(item.checksumsUrl);
  if (!urls.length) return false;
  const temp = path.join(UPDATE_DIR, 'SHA256SUMS-' + process.pid + '-' + Date.now() + '.txt');
  try {
    const fetched = await downloadChecksumsMap(temp, urls, assetName);
    const sha = fetched && fetched.map ? fetched.map[assetName] : null;
    if (!sha) return false;
    updateState.dmgSha256 = sha;
    log('[update] 已从 SHA256SUMS.txt 取得校验值: ' + assetName);
    return true;
  } catch (error) {
    log('[update] 获取 SHA256SUMS.txt 失败: ' + (error && error.message ? error.message : error));
    return false;
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
  }
}

function downloadUpdate() {
  if (IS_WIN) return downloadUpdateWindows();
  if (IS_PORTABLE_WIN) return Promise.reject(new Error('便携版请从发布页手动下载新版 ZIP'));
  if (updateDownloadPromise) return updateDownloadPromise;
  updateDownloadPromise = Promise.resolve()
    .then(() => refreshUpdateShaFromChecksums())
    .then(() => downloadUpdateInternal())
    .finally(() => { updateDownloadPromise = null; });
  return updateDownloadPromise;
}

// 校验要流式算 SHA-256（异步），这里保持 Promise 语义，调用方逐级 await。
async function downloadUpdateInternal() {
  if (!updateState.dmgUrl) {
    updateDebug('download-error', { error: '无可用安装包', latest: updateState.latest, assetName: updateState.assetName });
    return Promise.reject(new Error('无可用安装包'));
  }
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  updateState.downloaded = false;
  updateState.error = null;
  updateState.downloadedBytes = 0;
  updateState.totalBytes = Number(updateState.dmgSize) || 0;
  updateState.downloadRate = 0;
  updateState.etaSeconds = null;
  const ext = IS_WIN
    ? (/\.exe$/i.test(updateState.assetName || '') ? '.exe' : '.zip')
    : (IS_LINUX ? '.deb' : '.dmg');
  const updatePrefix = (packageNameFor(PROFILE.id)) + '-';
  const target = path.join(UPDATE_DIR, updatePrefix + updateState.latest + ext);
  const tempTarget = target + '.part.' + process.pid + '.' + crypto.randomBytes(8).toString('hex');
  const expectSha = expectedUpdateSha256();
  updateDebug('download-start', {
    latest: updateState.latest,
    assetName: updateState.assetName,
    target: path.basename(target),
    tempTarget: path.basename(tempTarget),
    expectedSha256: expectSha,
    expectedSize: updateState.dmgSize,
  });
  if (!expectSha) {
    // GitHub 与 Gitee 镜像都必须提供可信摘要；白名单只能证明来源，不能证明
    // 发布资产未被截断、污染或错误关联版本。
    const error = new Error('发布未提供可信的 SHA-256，已停止更新');
    updateState.status = 'error';
    updateState.error = error.message;
    updateState.message = '安装包缺少完整性校验，已停止更新';
    updateDebug('download-error', { stage: 'preflight', error: error.message, target: path.basename(target) });
    return Promise.reject(error);
  }
  if (fs.existsSync(target)) {
    const checked = await validateUpdateArtifact(target, expectSha);
    if (checked.ok) {
      updateState.downloaded = true;
      updateState.progress = 100;
      updateState.downloadedBytes = fs.statSync(target).size;
      updateState.totalBytes = updateState.downloadedBytes;
      updateState.downloadRate = 0;
      updateState.etaSeconds = 0;
      updateState.status = 'idle';
      updateState.message = '安装包已就绪';
      updateDebug('download-cache-hit', { target: path.basename(target), size: updateState.downloadedBytes });
      return Promise.resolve(target);
    }
    log(`[update] 丢弃缓存安装包 ${path.basename(target)}: ${checked.reason}`);
    try { fs.unlinkSync(target); } catch (_) {}
  }
  updateState.status = 'downloading';
  updateState.progress = 0;
  updateState.message = '正在下载安装包…';
  // 所有平台共用同一个下载器：逐跳白名单、最多 5 次重定向、Range 续传、
  // 无数据停滞超时、响应头与流式写入双重 500MB 上限都在这里统一执行。
  return downloadUrlToFile(updateState.dmgUrl, tempTarget, {
    maxBytes: UPDATE_MAX_DOWNLOAD_BYTES,
    resume: true,
    onProgress: (received, total) => {
      updateState.downloadedBytes = received;
      updateState.totalBytes = total || updateState.dmgSize || 0;
      updateState.progress = total ? Math.min(99, Math.round((received / total) * 100)) : updateState.progress;
      updateDebug('download-progress', { progress: updateState.progress, downloadedBytes: received, totalBytes: total, target: path.basename(target) });
    },
  }).then(async ({ size }) => {
    updateState.progress = 100;
    updateState.status = 'verifying';
    updateState.message = '校验安装包…';
    const checked = await validateUpdateArtifact(tempTarget, expectSha);
    if (!checked.ok) {
      try { fs.unlinkSync(tempTarget); } catch (_) {}
      updateState.status = 'error';
      updateState.error = checked.reason;
      updateState.message = '安装包校验失败，已删除损坏包';
      log(`[update] 下载失败 stage=verify target=${path.basename(target)}: ${checked.reason}`);
      throw new Error(checked.reason);
    }
    try {
      fs.renameSync(tempTarget, target);
    } catch (error) {
      throw new Error('安装包落盘失败: ' + error.message);
    }
    updateState.downloaded = true;
    updateState.status = 'idle';
    updateState.downloadedBytes = checked.size || size;
    updateState.totalBytes = updateState.downloadedBytes;
    updateState.downloadRate = 0;
    updateState.etaSeconds = 0;
    updateState.message = '安装包已就绪（校验通过）';
    log(`[update] 下载完成 ${target} sha256=${checked.digest}`);
    updateDebug('download-verified', { target: path.basename(target), size, sha256: checked.digest });
    return target;
  }).catch((error) => {
    try { fs.unlinkSync(tempTarget); } catch (_) {}
    updateState.status = 'error';
    updateState.error = error && error.message ? error.message : String(error);
    updateState.message = '下载安装包失败';
    log(`[update] 下载失败 stage=stream target=${path.basename(target)}: ${updateState.error}`);
    updateDebug('download-error', { stage: 'stream', error: updateState.error, target: path.basename(target), tempTarget: path.basename(tempTarget) });
    throw error;
  });
}

// 计算文件 SHA-256：分块流式读取。安装包上限 500MB，整包 readFile 会让常驻
// daemon 在更新瞬间吃掉几百 MB 堆内存（低内存机器直接 OOM）。
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function inspectPackagedApp(appDir) {
  const result = { appDir, daemonVersion: null, appVersion: null };
  try {
    const daemonFile = path.join(appDir, 'Contents', 'Resources', 'scripts', 'daemon.js');
    const source = fs.readFileSync(daemonFile, 'utf8');
    const match = source.match(/const DAEMON_VERSION = '([^']+)'/);
    result.daemonVersion = match ? match[1] : null;
  } catch (_) {}
  try {
    const plistFile = path.join(appDir, 'Contents', 'Info.plist');
    const source = fs.readFileSync(plistFile, 'utf8');
    const match = source.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    result.appVersion = match ? match[1] : null;
  } catch (_) {}
  return result;
}

function packagedAppVersionError(artifact, expectedVersion) {
  if (!artifact.daemonVersion) return new Error('安装包内部 daemon 版本不可读');
  if (!artifact.appVersion) return new Error('安装包应用版本不可读');
  if (expectedVersion && semverCompare(artifact.daemonVersion, expectedVersion) !== 0) {
    return new Error(`安装包内部 daemon 版本 ${artifact.daemonVersion} 与目标版本 ${expectedVersion} 不一致`);
  }
  if (expectedVersion && semverCompare(artifact.appVersion, expectedVersion) !== 0) {
    return new Error(`安装包应用版本 ${artifact.appVersion} 与目标版本 ${expectedVersion} 不一致`);
  }
  return null;
}

// 文件存在或没有 Release notes 摘要都不能证明它是可挂载的 DMG：断流、代理错误页
// 和旧版残留文件都可能留下普通文件。hdiutil imageinfo 是 macOS UDIF 的确定性预检。
async function validateUpdateArtifact(file, expectSha = null) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    return { ok: false, reason: '安装包文件不可读: ' + e.message };
  }
  if (!stat.isFile() || stat.size <= 0) return { ok: false, reason: '安装包为空或不是普通文件' };
  if (updateState.dmgSize > 0 && stat.size !== updateState.dmgSize) {
    return { ok: false, reason: `安装包大小不匹配 (${stat.size} != ${updateState.dmgSize})` };
  }
  if (IS_MAC) {
    let probe;
    try {
      probe = spawnSync('hdiutil', ['imageinfo', file], {
        encoding: 'utf8', timeout: 20000, windowsHide: true,
      });
    } catch (e) {
      return { ok: false, reason: 'DMG 预检执行失败: ' + e.message };
    }
    if (probe.error || probe.status !== 0) {
      const detail = String(probe.stderr || probe.stdout || probe.error?.message || '未知 hdiutil 错误')
        .replace(/\s+/g, ' ').trim().slice(0, 240);
      return { ok: false, reason: '下载内容不是有效 DMG: ' + detail };
    }
  }
  let digest;
  try { digest = await sha256File(file); } catch (e) {
    return { ok: false, reason: '安装包 SHA-256 读取失败: ' + e.message };
  }
  if (expectSha && digest !== expectSha) {
    return { ok: false, reason: `SHA-256 校验失败 (${digest} != ${expectSha})` };
  }
  return { ok: true, digest };
}

// ---------------------------------------------------------------------------
// 无感登录（OAuth state 轮询采集，流程与 workbuddy-switch 一致）：
//   1. POST /v2/plugin/auth/state?platform=<客户端标识> 申请 state + 授权链接
//   2. 用户在系统浏览器完成扫码授权（WorkBuddy 全程不退出）
//   3. 轮询 GET /v2/plugin/auth/token?state=... 拿 accessToken
//   4. GET /v2/plugin/login/account?state=... 拉账号信息，拼成官方认证文件结构入库
// ---------------------------------------------------------------------------

// 各客户端 API host 与 auth.domain 一致：国内版 www.workbuddy.cn / codebuddy.cn，
// 国际版（WorkBuddy AI / CodeBuddy 国际版）为 www.workbuddy.ai / www.codebuddy.ai。
// 签到、积分查询、无感登录必须打到自己对应域名的接口，不能复用国内 host。
const WB_API_ENDPOINT = PROFILE.authApiHost || PROFILE.apiHost || 'https://www.workbuddy.cn';
const WB_API_PREFIX = '/v2/plugin';
const OAUTH_TIMEOUT_SECONDS = 600;
const OAUTH_RESULT_RETENTION_SECONDS = 300;
const oauthStates = new Map(); // loginId -> { state, expiresAt, done, result, error }

// 时间戳归一化：秒/毫秒/字符串 → 毫秒；无效返回 null
function normTs(v) {
  let ts = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
  if (!isFinite(ts) || ts <= 0) return null;
  if (ts < 1e10) ts *= 1000; // 秒 → 毫秒
  return Math.round(ts);
}

function isAccountIdentityExpired(account, now = Date.now()) {
  const raw = account && account.tokenExpiresAt;
  const expiresAt = typeof raw === 'string' && Number.isNaN(Number(raw)) ? Date.parse(raw) : normTs(raw);
  return expiresAt !== null && expiresAt <= now;
}

// 带超时的 JSON 请求（返回解析后的 JSON；解析失败回退 {code,message}）
function httpJson(url, method, body, headers) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('https') : require('http');
    const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const u = new URL(url);
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: method || 'GET',
        headers: Object.assign(
          { 'User-Agent': 'WorkDaddy/' + DAEMON_VERSION, Accept: 'application/json' },
          data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
          headers || {}
        ),
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (_) {
            resolve({ code: res.statusCode, message: text.slice(0, 500) });
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 把 OAuth token + 账号信息拼成官方 workbuddy-desktop.info 结构
// （{account, auth, accounts, allAccounts}，与 lib.js switchTo 写回的格式一致）
function buildSeamlessAuthFile(tokenData, accData) {
  const now = Date.now();
  const rawToken = tokenData && typeof tokenData === 'object' ? tokenData : {};
  const domain = String(rawToken.domain || '');
  let expiresAt = normTs(rawToken.expiresAt != null ? rawToken.expiresAt : rawToken.expires_at);
  if (expiresAt == null) {
    const expiresIn = Number(rawToken.expiresIn != null ? rawToken.expiresIn : rawToken.expires_in);
    if (Number.isFinite(expiresIn) && expiresIn > 0) expiresAt = now + expiresIn * 1000;
  }
  let refreshExpiresAt = normTs(
    rawToken.refreshExpiresAt != null ? rawToken.refreshExpiresAt : rawToken.refresh_expires_at
  );
  if (refreshExpiresAt == null) {
    const refreshExpiresIn = Number(
      rawToken.refreshExpiresIn != null ? rawToken.refreshExpiresIn : rawToken.refresh_expires_in
    );
    if (Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0) {
      refreshExpiresAt = now + refreshExpiresIn * 1000;
    }
  }

  const accountObj = Object.assign({}, accData && typeof accData === 'object' ? accData : {}, {
    uid: String(accData.uid || ''),
    nickname: String(accData.nickname || ''),
    uin: accData.uin || '',
    phoneNumber: accData.phoneNumber || '',
    type: accData.type || 'personal',
    lastLogin: true,
    pluginEnabled: true,
  });

  // 保留官方响应中的额外字段（例如 idToken/sessionState），只覆盖标准字段。
  // WorkBuddy 后续可能依赖这些字段，不能把 OAuth 响应压缩成固定白名单。
  const authObj = Object.assign({}, rawToken, {
    accessToken: String(rawToken.accessToken || rawToken.access_token || ''),
    refreshToken: String(rawToken.refreshToken || rawToken.refresh_token || ''),
    tokenType: String(rawToken.tokenType || rawToken.token_type || 'Bearer'),
    domain,
    lastRefreshTime: now,
    scope: rawToken.scope || 'openid profile offline_access email',
    notBeforePolicy: rawToken.notBeforePolicy != null ? rawToken.notBeforePolicy : 0,
    sessionState: rawToken.sessionState || '',
  });
  if (expiresAt != null) {
    authObj.expiresAt = expiresAt;
    authObj.expiresIn = Math.max(0, Math.round((expiresAt - now) / 1000));
    authObj.refreshExpiresAt = refreshExpiresAt != null ? refreshExpiresAt : expiresAt;
    authObj.refreshExpiresIn = Math.max(0, Math.round((authObj.refreshExpiresAt - now) / 1000));
  } else {
    authObj.expiresIn = 0;
    authObj.refreshExpiresIn = 0;
  }

  // 合并现有登录文件里的 allAccounts（按 uid 去重），保持与官方文件结构一致
  let all = [];
  try {
    const activeAuthFile = currentAuthFile();
    const cur = activeAuthFile ? wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(activeAuthFile, 'utf8'))) : null; // [wd-compat]
    const arr = cur.allAccounts || cur.accounts;
    if (Array.isArray(arr)) all = arr;
  } catch (_) {}
  all = all.filter((a) => a && a.uid !== accountObj.uid);
  all.push(accountObj);

  return { account: accountObj, auth: authObj, accounts: all, allAccounts: all };
}

function scheduleOAuthStateCleanup(loginId) {
  const timer = setTimeout(() => oauthStates.delete(loginId), OAUTH_RESULT_RETENTION_SECONDS * 1000);
  if (timer.unref) timer.unref();
}

// 把无感登录采集到的账号写入 accounts/<uid>.info 备份（不触碰当前登录文件）
function saveSeamlessAccount(tokenData, accData) {
  if (!String(accData.uid || '')) throw new Error('官方接口未返回 uid，无法保存账号');
  const uid = accountIdentity(accData);
  ensureDirs(DATA_DIR);
  migrateAccountIdentities(DATA_DIR);
  const session = buildSeamlessAuthFile(tokenData, accData);
  const dest = backupPath(DATA_DIR, uid);
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o600);
  updateMeta(DATA_DIR, {
    uid: String(accData.uid),
    type: accData.type,
    enterpriseId: accData.enterpriseId,
    nickname: accData.nickname || '',
    uin: accData.uin || '',
    phone: accData.phoneNumber || '',
  });
  log(`[oauth] 无感登录已入库账号 ${accData.nickname || uid} (${uid}) -> ${dest}`);
  return { uid, nickname: accData.nickname || '', email: accData.email || '' };
}

// 轮询一次授权结果：未完成返回 {done:false}；完成则入库并返回账号信息
async function oauthPollOnce(loginId) {
  const info = oauthStates.get(loginId);
  if (!info) return { done: true, error: '登录请求不存在或已过期' };
  if (info.done) return { done: true, result: info.result, error: info.error };
  if (Date.now() > info.expiresAt) {
    info.done = true;
    info.error = '登录超时，请重新发起';
    scheduleOAuthStateCleanup(loginId);
    return { done: true, error: info.error };
  }
  const tokenResp = await httpJson(
    `${WB_API_ENDPOINT}${WB_API_PREFIX}/auth/token?state=${encodeURIComponent(info.state)}`,
    'GET'
  );
  const code = tokenResp && typeof tokenResp.code === 'number' ? tokenResp.code : -1;
  if (code !== 0 && code !== 200) return { done: false };
  const data = tokenResp.data || {};
  const accessToken = data.accessToken || data.access_token || '';
  if (!accessToken) return { done: false };

  // 已授权：拉取账号信息并入库
  const accHeaders = { Authorization: `Bearer ${accessToken}` };
  if (data.domain) accHeaders['X-Domain'] = data.domain;
  const accResp = await httpJson(
    `${WB_API_ENDPOINT}${WB_API_PREFIX}/login/account?state=${encodeURIComponent(info.state)}`,
    'GET',
    null,
    accHeaders
  );
  const accData = (accResp && accResp.data) || {};
  info.done = true;
  try {
    info.result = saveSeamlessAccount(data, accData);
  } catch (e) {
    info.error = e.message;
  }
  scheduleOAuthStateCleanup(loginId);
  return { done: true, result: info.result, error: info.error };
}

// 从 dmg 中解出 WorkDaddy.app 到 UPDATE_DIR（挂载→拷贝→卸载），返回 app 目录
function extractAppFromDmg(dmgPath) {
  const mountPoint = '/Volumes/' + WORKDADDY_INSTALL_NAME.replace(/ /g, '-') + '-update';
  const appPackageName = WORKDADDY_INSTALL_NAME + '.app';
  const appDest = path.join(UPDATE_DIR, appPackageName);
  // 流式 SHA-256 是异步的：先校验再挂载，校验失败不执行任何 hdiutil 操作。
  return validateUpdateArtifact(dmgPath, expectedUpdateSha256()).then((checked) => new Promise((resolve, reject) => {
    const exec = require('child_process').execFile;
    if (!checked.ok) {
      log(`[update] DMG 预检失败 ${path.basename(dmgPath)}: ${checked.reason}`);
      reject(new Error(`DMG 预检失败: ${checked.reason}`));
      return;
    }
    // 先清理可能残留的挂载点（上次更新失败/中断会遗留，direct attach -mountpoint 会报 Resource busy），
    // 再用只读 + 免校验挂载（只取包内容，不做写操作）
    exec('hdiutil', ['detach', mountPoint, '-force'], () => {
      exec('hdiutil', ['attach', '-nobrowse', '-readonly', '-noverify', '-mountpoint', mountPoint, dmgPath], (err) => {
        if (err) {
          const detail = String(err.stderr || err.message || '未知 hdiutil 错误').replace(/\s+/g, ' ').trim().slice(0, 300);
          log(`[update] hdiutil attach 失败 ${path.basename(dmgPath)}: ${detail}`);
          return reject(new Error('挂载 dmg 失败: ' + detail));
        }
        const src = path.join(mountPoint, WORKDADDY_INSTALL_NAME + '.app');
        if (!fs.existsSync(src)) {
          exec('hdiutil', ['detach', mountPoint, '-force'], () => reject(new Error(`dmg 中未找到 ${WORKDADDY_INSTALL_NAME}.app`)));
          return;
        }
        fs.rmSync(appDest, { recursive: true, force: true });
        const cp = require('child_process').spawn('cp', ['-R', src, appDest], { stdio: 'ignore' });
        cp.on('close', (code) => {
          exec('hdiutil', ['detach', mountPoint, '-force'], () => {
            if (code !== 0 || !fs.existsSync(path.join(appDest, 'Contents', 'Info.plist'))) {
              return reject(new Error('解包应用失败'));
            }
            const artifact = inspectPackagedApp(appDest);
            updateDebug('artifact-inspect', { expectedVersion: updateState.latest, daemonVersion: artifact.daemonVersion, appVersion: artifact.appVersion, source: path.basename(dmgPath) });
            const versionError = packagedAppVersionError(artifact, updateState.latest);
            if (versionError) return reject(versionError);
            resolve(appDest);
          });
        });
        cp.on('error', (e) => { exec('hdiutil', ['detach', mountPoint, '-force'], () => reject(e)); });
      });
    });
  }));
}

// 安装：macOS 继续使用 apply-update.sh；Windows 打开已校验的可见 Setup.exe，
// 由 Inno Setup 确认 WorkBuddy 已退出、替换文件并启动新版。
function applyUpdate() {
  if (IS_WIN) return applyUpdateWindows();
  if (updateState.status === 'installer-opened' && updateState.attemptId) {
    updateDebug('installer-already-open', { attemptId: updateState.attemptId, assetName: updateState.assetName });
    return Promise.resolve({
      ok: true,
      opened: true,
      alreadyOpen: true,
      status: 'installer-opened',
      message: '安装程序已打开，请到任务栏选择安装窗口完成安装',
    });
  }
  if (updateApplyPromise) return updateApplyPromise;
  updateApplyPromise = applyUpdateOnce().finally(() => {
    updateApplyPromise = null;
  });
  return updateApplyPromise;
}

// 安装前置校验同样走流式 SHA-256（异步），保持返回 Promise 的既有语义。
async function applyUpdateOnce() {
  if (IS_PORTABLE_WIN) return Promise.reject(new Error('便携版不能运行安装式更新，请手动下载新版 ZIP'));
  if (!updateState.downloaded) {
    // daemon 重启后内存态丢失：先从磁盘恢复已校验的安装包。
    restoreDownloadedUpdateState();
  }
  if (!updateState.downloaded) {
    updateDebug('apply-error', { stage: 'preflight', error: '尚未下载完成', latest: updateState.latest });
    return Promise.reject(new Error('尚未下载完成，请先点击「立即更新」下载后再安装'));
  }
  updateState.status = 'installing';
  updateState.message = '正在安装新版本…';
  updateState.error = null;
  const { spawn } = require('child_process');
  const attempt = {
    id: crypto.randomUUID(),
    status: 'starting',
    platform: process.platform,
    fromVersion: DAEMON_VERSION,
    targetVersion: updateState.latest,
    startedAt: new Date().toISOString(),
    pid: process.pid,
    dataDir: DATA_DIR,
    debugLog: UPDATE_DEBUG_LOG,
  };
  updateState.attemptId = attempt.id;
  updateState.applyStage = null;
  writeUpdateAttempt(attempt);
  updateDebug('apply-start', { attemptId: attempt.id, fromVersion: DAEMON_VERSION, targetVersion: updateState.latest, platform: process.platform });
  const applyLog = path.join(UPDATE_DIR, 'apply.log');
  const markAttemptFailure = (error, stage = 'update-script') => {
    attempt.status = stage;
    attempt.finishedAt = new Date().toISOString();
    attempt.error = error && error.message ? error.message : String(error);
    writeUpdateAttempt(attempt);
    log('[update] 更新尝试失败 stage=' + stage + ': ' + attempt.error);
    updateDebug('apply-error', { stage, attemptId: attempt.id, targetVersion: updateState.latest, error: attempt.error });
    captureException(error, { stage, extra: { platform: process.platform, attemptId: attempt.id, targetVersion: updateState.latest } }).catch(() => {});
  };
  const markSpawnFailure = (error) => markAttemptFailure(error, 'spawn-error');
  if (IS_WIN) {
    const { launchWindowsInstaller } = require('./windows-installer-launch.js');
    // Windows 更新只负责打开已经过 SHA-256 校验的可见 Setup.exe。
    // 文件替换、WorkBuddy 退出确认和新版启动全部由 Inno Setup 接管；
    // daemon/watchdog 在安装器真正开始复制前保持运行，因此 UI 不会失联。
    const updatePrefix = (packageNameFor(PROFILE.id)) + '-';
    const packageExt = /\.exe$/i.test(updateState.assetName || '') ? '.exe' : '.zip';
    const srcPackage = path.join(UPDATE_DIR, updatePrefix + updateState.latest + packageExt);
    if (!fs.existsSync(srcPackage)) {
      const error = new Error('缺少已下载的新版本安装包');
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    if (packageExt !== '.exe') {
      const error = new Error('此历史版本只提供 ZIP，无法使用新的可见安装流程；请从发布页下载 Setup.exe');
      markAttemptFailure(error, 'unsupported-artifact');
      return Promise.reject(error);
    }
    const expectedAsset = updatePrefix + `Setup-${updateState.latest}.exe`;
    if (String(updateState.assetName || '').toLowerCase() !== expectedAsset.toLowerCase()) {
      const error = new Error('安装包名称与目标 profile 或版本不一致');
      markAttemptFailure(error, 'artifact-identity');
      return Promise.reject(error);
    }
    attempt.sourcePackage = srcPackage;
    attempt.assetName = updateState.assetName;
    writeUpdateAttempt(attempt);
    updateDebug('installer-open', { attemptId: attempt.id, sourcePackage: srcPackage, assetName: updateState.assetName });
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = launchWindowsInstaller(srcPackage);
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        markSpawnFailure(error);
        updateState.status = 'error';
        updateState.message = '无法打开安装程序';
        updateState.error = error.message;
        reject(error);
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        attempt.status = 'installer-opened';
        attempt.installerPid = child.pid;
        attempt.finishedAt = new Date().toISOString();
        writeUpdateAttempt(attempt);
        updateState.status = 'installer-opened';
        updateState.message = '安装程序已打开';
        updateDebug('installer-opened', { attemptId: attempt.id, pid: child.pid, assetName: updateState.assetName });
        resolve({ ok: true, opened: true, status: 'installer-opened', message: '安装程序已打开，请到任务栏选择安装窗口完成安装' });
      });
    });
  }
  if (IS_LINUX) {
    // Linux：下载阶段只落 .deb，这里复核大小/哈希后交给独立脚本安装。
    // 安装脚本必须先复制到更新目录再执行——dpkg 会替换安装目录里的同名脚本，
    // 正在被 bash 逐行读取的文件被换掉会导致更新中途行为不可预测。
    const updatePrefix = packageNameFor(PROFILE.id) + '-';
    const debPath = path.join(UPDATE_DIR, updatePrefix + updateState.latest + '.deb');
    if (!fs.existsSync(debPath)) {
      const error = new Error('缺少已下载的新版本 .deb 安装包');
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    const checked = await validateUpdateArtifact(debPath, expectedUpdateSha256());
    if (!checked.ok) {
      const error = new Error('安装包校验失败: ' + checked.reason);
      updateState.status = 'error';
      updateState.error = error.message;
      updateState.message = '安装包校验失败，请重新下载';
      markAttemptFailure(error, 'integrity-error');
      return Promise.reject(error);
    }
    const sourceScript = path.join(__dirname, 'apply-update-linux.sh');
    if (!fs.existsSync(sourceScript)) {
      const error = new Error('缺少 apply-update-linux.sh');
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    const scriptPath = path.join(UPDATE_DIR, 'apply-update-linux.sh');
    try {
      fs.copyFileSync(sourceScript, scriptPath);
      fs.chmodSync(scriptPath, 0o755);
    } catch (error) {
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    attempt.sourcePackage = debPath;
    attempt.assetName = updateState.assetName;
    attempt.scriptsDir = __dirname;
    writeUpdateAttempt(attempt);
    updateState.message = '正在安装新版本…（如需授权请在系统窗口确认）';
    updateDebug('apply-linux-start', {
      attemptId: attempt.id,
      sourcePackage: debPath,
      assetName: updateState.assetName,
      scriptsDir: __dirname,
      uiPort: ACTUAL_PORT,
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      // 把已校验的摘要一起传下去：脚本在 pkexec/sudo 提权之后还要在 root 侧
      // 复制到私有目录再复核一次，堵住「校验完成后、dpkg 执行前」的替换窗口。
      const child = spawn('bash', [
        scriptPath, debPath, PROFILE.id, DATA_DIR, String(ACTUAL_PORT), applyLog, attempt.id, __dirname, checked.digest,
      ], { detached: true, stdio: 'ignore', cwd: os.tmpdir() });
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        markSpawnFailure(error);
        updateState.status = 'error';
        updateState.message = '无法启动 Linux 安装脚本';
        updateState.error = error.message;
        reject(error);
      });
      // 授权被取消/安装失败时脚本会退出而旧 daemon 仍在运行；必须把状态切回
      // error，否则前端会一直停在「安装中」直到 30 分钟兜底。
      child.once('exit', (code) => {
        if (!code) return;
        if (updateState.status !== 'installing') return;
        updateState.status = 'error';
        updateState.error = `Linux 安装脚本退出码 ${code}，请查看安装日志`;
        updateState.message = 'Linux 安装未完成，旧版本仍在运行，请重试或手动安装';
        updateDebug('apply-linux-failed', { attemptId: attempt.id, code, applyLog });
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        attempt.status = 'script-started';
        attempt.scriptPid = child.pid;
        writeUpdateAttempt(attempt);
        updateDebug('apply-linux-spawned', { attemptId: attempt.id, pid: child.pid, scriptPath, applyLog });
        resolve({ ok: true, message: '已启动更新，请在系统授权窗口确认后自动重启' });
      });
    });
  }
  const scriptPath = path.join(__dirname, 'apply-update.sh');
  const appPath = macWorkDaddyAppPath();
  const srcApp = path.join(UPDATE_DIR, WORKDADDY_INSTALL_NAME + '.app');
  if (!fs.existsSync(scriptPath)) {
    const error = new Error('缺少 apply-update.sh');
    markAttemptFailure(error, 'preflight-error');
    return Promise.reject(error);
  }
  // 解出新应用：下载阶段只落了 .dmg，这里才把 WorkDaddy.app 从 dmg 解到 UPDATE_DIR（幂等：已解出则复用）
  const updatePrefix = (packageNameFor(PROFILE.id)) + '-';
  const dmgPath = path.join(UPDATE_DIR, updatePrefix + updateState.latest + '.dmg');
  const cachedArtifact = fs.existsSync(srcApp) ? inspectPackagedApp(srcApp) : null;
  const cachedMatches = Boolean(
    cachedArtifact &&
    cachedArtifact.daemonVersion &&
    cachedArtifact.appVersion &&
    updateState.latest &&
    semverCompare(cachedArtifact.daemonVersion, updateState.latest) === 0 &&
    semverCompare(cachedArtifact.appVersion, updateState.latest) === 0
  );
  updateDebug('artifact-cache', {
    expectedVersion: updateState.latest,
    cachedDaemonVersion: cachedArtifact && cachedArtifact.daemonVersion,
    cachedAppVersion: cachedArtifact && cachedArtifact.appVersion,
    reused: cachedMatches,
  });
  const preUnpack = cachedMatches
    ? Promise.resolve(srcApp)
    : (fs.existsSync(dmgPath)
        ? (updateState.message = '正在解包新应用…', extractAppFromDmg(dmgPath))
        : Promise.reject(new Error('缺少安装包（未找到已下载的 dmg）')));
  return preUnpack.then((p) => {
    if (!fs.existsSync(p)) throw new Error('缺少解包后的新应用');
    const artifact = inspectPackagedApp(p);
    updateDebug('artifact-ready', { expectedVersion: updateState.latest, daemonVersion: artifact.daemonVersion, appVersion: artifact.appVersion, source: path.basename(p) });
    const versionError = packagedAppVersionError(artifact, updateState.latest);
    if (versionError) throw versionError;
    attempt.sourceApp = p;
    attempt.targetApp = appPath;
    writeUpdateAttempt(attempt);
    log('[update] 执行 apply-update.sh attempt=' + attempt.id + ' src=' + p + ' dst=' + appPath + ' log=' + applyLog);
    updateDebug('apply-script-start', { script: 'apply-update.sh', attemptId: attempt.id, sourceApp: p, targetApp: appPath, applyLog });
    const child = spawn('bash', [scriptPath, p, appPath, String(ACTUAL_PORT), applyLog, attempt.id, PROFILE.id], { detached: true, stdio: 'ignore' });
    child.once('error', markSpawnFailure);
    child.once('spawn', () => {
      attempt.status = 'script-started';
      attempt.scriptPid = child.pid;
      writeUpdateAttempt(attempt);
      log('[update] apply-update.sh 已启动 pid=' + child.pid);
      updateDebug('apply-script-spawned', { script: 'apply-update.sh', attemptId: attempt.id, pid: child.pid });
    });
    child.unref();
    return { ok: true, message: '已启动更新，正在替换文件并自动重启，请稍候…' };
  }).catch((error) => {
    updateState.status = 'error';
    updateState.error = error.message;
    updateState.message = '安装包版本校验失败';
    if (attempt.status === 'starting') markAttemptFailure(error, 'preflight-error');
    throw error;
  });
}


let logWriteCount = 0;
let nextLogRotateCheck = 100;
function rotateLogsIfNeeded() {
  const file = logFile(DATA_DIR);
  try {
    if (fs.statSync(file).size < 10 * 1024 * 1024) return;
    for (let i = 2; i >= 1; i--) {
      const older = file + '.' + i;
      const newer = file + '.' + (i + 1);
      try { fs.unlinkSync(newer); } catch (_) {}
      try { fs.renameSync(older, newer); } catch (_) {}
    }
    fs.renameSync(file, file + '.1');
  } catch (_) {}
}

// 日志改为缓冲 + 异步批量写入：自动化高峰时避免每条日志一次同步 append 阻塞 event loop。
const LOG_FLUSH_DELAY = 120;
const LOG_BUFFER_MAX_CHARS = 256 * 1024;
let logBuffer = '';
let logFlushTimer = null;
let logFlushInFlight = false;
function countLogLines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++;
  return count;
}
function maybeRotateLogs(lines) {
  logWriteCount += lines;
  if (logWriteCount < nextLogRotateCheck) return;
  nextLogRotateCheck = logWriteCount + 100;
  rotateLogsIfNeeded();
}
function flushLogBufferSync() {
  if (!logBuffer) return;
  const text = logBuffer;
  logBuffer = '';
  try {
    maybeRotateLogs(countLogLines(text));
    fs.appendFileSync(logFile(DATA_DIR), text);
  } catch (_) {
    /* 忽略日志错误 */
  }
}
function flushLogBuffer() {
  if (logFlushInFlight || !logBuffer) return;
  const text = logBuffer;
  logBuffer = '';
  logFlushInFlight = true;
  try {
    maybeRotateLogs(countLogLines(text));
    fs.appendFile(logFile(DATA_DIR), text, () => {
      logFlushInFlight = false;
      if (logBuffer) flushLogBuffer();
    });
  } catch (_) {
    logFlushInFlight = false;
  }
}
function scheduleLogFlush() {
  if (logFlushTimer) return;
  logFlushTimer = setTimeout(() => {
    logFlushTimer = null;
    flushLogBuffer();
  }, LOG_FLUSH_DELAY);
  logFlushTimer.unref && logFlushTimer.unref();
}
function log(...args) {
  const line = `[${new Date().toISOString()}] [client=${PROFILE.name}] [profile=${PROFILE.id}] ${redactDiagnosticText(args.join(' '), 4000)}\n`;
  // launchd/nohup 已把 stdout 重定向到同一个文件；只写一次，避免每条日志重复。
  logBuffer += line;
  if (logBuffer.length >= LOG_BUFFER_MAX_CHARS) {
    if (logFlushTimer) { clearTimeout(logFlushTimer); logFlushTimer = null; }
    flushLogBuffer();
  } else {
    scheduleLogFlush();
  }
}
// 进程退出时把缓冲写盘；async 写入不保证在 exit 前完成，因此这里用同步兜底。
process.on('exit', flushLogBufferSync);
// 取钥/解密诊断必须和主日志写在同一处：自定义 WBSWITCH_DATA_DIR 或多 profile 时，
// lib 自己拼出来的路径会和真正的 daemon.log 分家，用户只能看到「未唯一确认」。
setWdCompatLogSink((text) => log(text));

// 启动时的会话库路径探测发生在日志缓冲区初始化之前，这里补写提示。
if (pendingSessionRootNotice) {
  log(pendingSessionRootNotice);
  pendingSessionRootNotice = '';
}

// daemon 重启后恢复「已下载并校验」状态：安装包还在磁盘上时不应要求用户重下。
// 放在日志初始化之后，恢复成功/哈希失效的提示才能正常写进 daemon.log。
try { restoreDownloadedUpdateState(); } catch (_) {}

function isLockPermissionError(error) {
  return !!error && ['EACCES', 'EPERM', 'EROFS'].includes(error.code);
}

function reportDaemonLockFallback(error) {
  const code = error && error.code ? error.code : 'unknown';
  log(`[lock] 数据目录锁不可用 (${code})，已使用临时目录锁`);
  captureMessage('daemon 使用临时目录锁（数据目录锁权限不可用）', {
    level: 'warning',
    stage: 'daemon-lock-fallback',
    extra: { lockErrorCode: code, lockFallback: true },
  }).catch(() => {});
}

function isCurrentWindowsDaemonProcess(pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const command = buildNativeProcessQuery(
    path.join(__dirname, 'windows-process-boundary.ps1'),
    `Get-CimInstance Win32_Process -Filter \"ProcessId = ${pid}\" -ErrorAction Stop | ` +
      `Where-Object { $_.Name -ieq 'node.exe' }`
  );
  try {
    const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    const processes = parseCimProcessResult(result, {
      requireCommandLine: true,
      requireCurrentOwner: true,
      requireNativeArguments: true,
      allowTransientNotFound: true,
    });
    return processes.some((item) => {
      try {
        return filterVerifiedNodeProcesses(item.ExecutablePath, __filename, [item])
          .some((match) => match.ProcessId === pid);
      } catch (_) {
        return false;
      }
    });
  } catch (_) {
    // Failure to prove ownership must keep the lock: deleting it could permit
    // two daemons to operate on the same profile at once.
    return true;
  }
}

// launchd 应只启动一个 daemon；启动器的 nohup 兜底和 launchd 异步拉起可能短暂重叠，
// 用原子创建锁文件把这类竞态变成可观测的单实例退出，而不是两个进程同时清理/注入页面。
// Windows 数据目录锁不可写时，使用同一台机器用户临时目录中的哈希锁继续保证单实例。
function acquireDaemonLock() {
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), version: DAEMON_VERSION, buildId: DAEMON_BUILD_ID });
  const candidates = [DAEMON_LOCK_FILE];
  if (IS_WIN && DAEMON_LOCK_FALLBACK_FILE !== DAEMON_LOCK_FILE) candidates.push(DAEMON_LOCK_FALLBACK_FILE);
  let fallbackReason = null;

  for (const lockPath of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        daemonLockFd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(daemonLockFd, payload, 'utf8');
        daemonLockPath = lockPath;
        if (lockPath !== DAEMON_LOCK_FILE) reportDaemonLockFallback(fallbackReason || { code: 'EEXIST' });
        log(`[lock] daemon 单实例锁已获取 (pid=${process.pid})`);
        return true;
      } catch (e) {
        if (daemonLockFd !== null) {
          try { fs.closeSync(daemonLockFd); } catch (_) {}
          daemonLockFd = null;
        }
        if (e.code === 'EEXIST') {
          let owner = null;
          try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
          const ownerPid = Number(owner && owner.pid);
          let alive = false;
          if (ownerPid > 0 && ownerPid !== process.pid) {
            if (IS_WIN) alive = isCurrentWindowsDaemonProcess(ownerPid);
            else {
              try { process.kill(ownerPid, 0); alive = true; } catch (_) {}
            }
          }
          if (alive) {
            process.stdout.write(`[${new Date().toISOString()}] [lock] 已有 daemon 运行 (pid=${ownerPid})，当前进程退出\n`);
            return false;
          }
          try {
            fs.unlinkSync(lockPath);
          } catch (unlinkError) {
            if (IS_WIN && lockPath === DAEMON_LOCK_FILE && isLockPermissionError(unlinkError)) {
              fallbackReason = unlinkError;
              break;
            }
            return false;
          }
          continue;
        }
        if (IS_WIN && lockPath === DAEMON_LOCK_FILE && isLockPermissionError(e)) {
          fallbackReason = e;
          break;
        }
        throw e;
      }
    }
  }
  return false;
}

function releaseDaemonLock() {
  if (daemonLockFd === null) return;
  try { fs.closeSync(daemonLockFd); } catch (_) {}
  daemonLockFd = null;
  try {
    const owner = JSON.parse(fs.readFileSync(daemonLockPath, 'utf8'));
    if (Number(owner.pid) === process.pid) fs.unlinkSync(daemonLockPath);
  } catch (_) {}
}

// 客户端关闭后 daemon/watchdog 必须立刻收尾：以前默认再等 2 分钟，任务管理器里
// 始终留着 node.exe。现在 CDP 一断就做一次真实进程探测，确认进程确实消失后再等
// 一次探测间隔就退出（默认 5 秒）。页面重载、官方更新器重启造成的短暂断线会被
// 进程探测挡掉，不会误停。可设 WORKDADDY_CLIENT_EXIT_STOP_MS 调整，0 表示关闭。
const CLIENT_EXIT_STOP_MS = (() => {
  const raw = Number(process.env.WORKDADDY_CLIENT_EXIT_STOP_MS);
  if (Number.isFinite(raw) && raw >= 0) return raw;
  return 5000;
})();
// CDP 正常时只做内存判断，2 秒一次足够在客户端关闭后马上转入探测。
const CLIENT_EXIT_CONNECTED_POLL_MS = 2000;
// 已确认进程消失后每秒复查一次，宽限期一到立即退出。
const CLIENT_EXIT_DISCONNECTED_POLL_MS = 1000;
// 客户端还没出现、或正在跑批量任务时，探测不必每秒一次。
const CLIENT_EXIT_IDLE_POLL_MS = 5000;
let daemonStopRequested = false;
// 主动重启客户端（一键恢复、退出登录、共享池恢复）期间必须豁免自动收尾，
// 否则 daemon 会在客户端重启的几秒空档里把自己结束掉。
let clientExitSuppressedUntil = 0;

function daemonHasActiveWork(options) {
  const clientGone = !!(options && options.clientGone);
  try {
    // 更新与账号切换必须做完：中断会留下半包/半写的登录文件。
    if (updateState && ['downloading', 'verifying', 'installing'].includes(updateState.status)) return true;
    if (accountSwitchInProgress) return true;
    // 复制会话会直接写数据库，退出可能留下半条记录。
    if (autoCopyWorkerRunning) return true;
    if (autoCopyQueue && autoCopyQueue.length) return true;
    if (sessionCopyLocks && sessionCopyLocks.size) return true;
    // 客户端已经关闭时，界面自动化和批量任务已经失去操作对象，不再拖住退出；
    // 它们只通过 CDP 操作宿主，宿主没了继续等也不会成功。
    if (clientGone) return false;
    if (batchState && batchState.running) return true;
    if (typeof automationRuns !== 'undefined' && automationRuns) {
      for (const run of automationRuns.values()) {
        if (run && run.status === 'running') return true;
      }
    }
  } catch (_) {}
  return false;
}

// 退出前写意图文件：watchdog 据此区分「按请求停止」与「崩溃」，前者不再拉起。
function requestDaemonStop(reason, detail) {
  if (daemonStopRequested) return;
  daemonStopRequested = true;
  try { daemonExitIntent.writeIntent(DATA_DIR, reason, detail); } catch (_) {}
  try { log('[lifecycle] 准备退出 reason=' + reason); } catch (_) {}
  try { releaseDaemonLock(); } catch (_) {}
  try { stopCaffeinate(); } catch (_) {}
  try { if (AUTH_FILE) fs.unwatchFile(AUTH_FILE); } catch (_) {}
  // 留一点时间让日志落盘和 HTTP 响应写出，再退出。
  setTimeout(() => process.exit(0), 120);
}

let clientExitWatchStarted = false;
let clientExitTimer = null;
let kickClientExitWatch = null;
function watchClientExitForShutdown() {
  if (!(CLIENT_EXIT_STOP_MS > 0)) return;
  if (clientExitWatchStarted) return;
  clientExitWatchStarted = true;
  let state = { sawClient: false, absentSince: 0 };
  let probing = false;

  const schedule = (delay) => {
    if (daemonStopRequested) return;
    clientExitTimer = setTimeout(run, Math.max(0, delay));
    if (clientExitTimer.unref) clientExitTimer.unref();
  };

  const settle = (alive, cdpAlive) => {
    const now = Date.now();
    const held = alive || daemonHasActiveWork({ clientGone: true }) || now < clientExitSuppressedUntil;
    state = daemonExitIntent.nextClientAbsence(state, { clientAlive: held }, now);
    if (daemonExitIntent.shouldStopForClientExit(state, now, CLIENT_EXIT_STOP_MS)) {
      requestDaemonStop('client-exit', { absentMs: now - state.absentSince });
      return;
    }
    if (state.sawClient && !held) {
      // 正在倒计时：高频复查，客户端重新出现就立刻清零。
      schedule(CLIENT_EXIT_DISCONNECTED_POLL_MS);
    } else if (cdpAlive) {
      schedule(CLIENT_EXIT_CONNECTED_POLL_MS);
    } else {
      // 从未见过客户端，或任务还没结束：低频探测，避免空转 tasklist。
      schedule(CLIENT_EXIT_IDLE_POLL_MS);
    }
  };

  const run = () => {
    if (daemonStopRequested || probing) return;
    // CDP 连着或调试端口仍可达：客户端一定还在，只做内存判断。
    if (cdp.connected || cdp.endpointReachable) {
      settle(true, true);
      return;
    }
    // 断线不等于退出：页面重载、官方更新器重启都会短暂断开。必须用一次真实
    // 进程探测确认，不能读 clientRunningState（客户端在跑时缓存最长 60 秒）。
    probing = true;
    probeClientRunningNow().then((value) => {
      probing = false;
      if (daemonStopRequested) return;
      // null = 探测失败/未知：按还活着处理，宁可多等一轮也不能误杀。
      const needsRelaunch = !!(clientDebugState && clientDebugState.needsDebugRelaunch);
      settle(value !== false || needsRelaunch, false);
    }).catch(() => {
      probing = false;
      if (daemonStopRequested) return;
      settle(true, false);
    });
  };

  kickClientExitWatch = () => {
    if (daemonStopRequested || probing) return;
    if (clientExitTimer) clearTimeout(clientExitTimer);
    schedule(0);
  };
  run();
}

/* ================= 自动备份（双层触发：CDP 事件 + 文件监听兜底） ================= */

let backupTimer = null;
let nativeAuthSyncTail = Promise.resolve();
const CODEBUDDY_NATIVE_STATE_FILE = path.join(DATA_DIR, 'codebuddy-native-state.json');
function readCodeBuddyNativeState() {
  if (!codeBuddyNative) return null;
  try {
    const state = JSON.parse(fs.readFileSync(CODEBUDDY_NATIVE_STATE_FILE, 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
    return {
      uid: typeof state.uid === 'string' ? state.uid : '',
      explicitLogout: state.explicitLogout === true,
    };
  } catch (_) { return null; }
}
function writeCodeBuddyNativeState(uid, explicitLogout = false) {
  if (!codeBuddyNative) return;
  try {
    fs.mkdirSync(path.dirname(CODEBUDDY_NATIVE_STATE_FILE), { recursive: true, mode: 0o700 });
    const temp = `${CODEBUDDY_NATIVE_STATE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify({
      uid: typeof uid === 'string' ? uid : '',
      explicitLogout: explicitLogout === true,
      updatedAt: Date.now(),
    }) + '\n', { mode: 0o600 });
    fs.renameSync(temp, CODEBUDDY_NATIVE_STATE_FILE);
    try { fs.chmodSync(CODEBUDDY_NATIVE_STATE_FILE, 0o600); } catch (_) {}
  } catch (_) {}
}
function readCodeBuddyBackupSession(uid) {
  const file = accountBackupFile(uid);
  if (!fs.existsSync(file)) throw new Error('账号备份不存在');
  let session;
  try { session = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch (_) { throw new Error('账号备份无效'); }
  if (!parseAuthJson(session, { strict: true }) || accountIdentity(session.account) !== String(uid)) {
    throw new Error('账号备份无效或不属于当前地区');
  }
  if (!wdCompatAuthToken(session.auth)) throw new Error('账号备份中无可用 accessToken');
  return session;
}
async function recoverCodeBuddyNativeSession() {
  if (!codeBuddyNative) return null;
  const recovered = await recoverNativeSession({
    native: codeBuddyNative,
    accounts: listAccounts(DATA_DIR),
    state: readCodeBuddyNativeState(),
    primaryUid: primaryAccountStore.get(),
    readSession: readCodeBuddyBackupSession,
  });
  if (!recovered) return null;
  writeCodeBuddyNativeState(recovered.uid, false);
  log(`[sync] CodeBuddy 原生登录态已自动恢复 uid=${recovered.uid}`);
  return recovered.session;
}
function syncCodeBuddyAuth() {
  const work = nativeAuthSyncTail.catch(() => {}).then(async () => {
    let session = await codeBuddyNative.read();
    if (!session || !session.account || !session.auth) {
      // A previous 1.2.12 daemon could delete the native-current file after a
      // transient native read failure. Restore the last confirmed account (or
      // the selected primary/newest valid backup) through CodeBuddy's official
      // service instead of asking the user to log in again.
      session = await recoverCodeBuddyNativeSession();
      if (!session) {
        if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
        return null;
      }
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(session.account.uid || ''))) throw new Error('原生账号标识无效');
    const content = JSON.stringify(session);
    fs.mkdirSync(path.dirname(AUTH_FILE), {recursive:true, mode:0o700});
    let previous = ''; try { previous = fs.readFileSync(AUTH_FILE, 'utf8'); } catch (_) {}
    if (previous !== content) {
      const temp = AUTH_FILE + '.tmp';
      fs.writeFileSync(temp, content, {mode:0o600});
      fs.renameSync(temp, AUTH_FILE);
      fs.chmodSync(AUTH_FILE, 0o600);
    }
    writeCodeBuddyNativeState(accountIdentity(session.account), false);
    return session;
  });
  nativeAuthSyncTail = work;
  return work;
}

// renderer 里的账号由官方 SDK 提供，切号后可能滞后于登录文件，必须轮询确认。
// 返回的是账号身份（企业号为 wdent_*），与 /api/switch 传入的 uid、备份文件名
// 以及会话归属迁移的目标保持一致；直接返回 profile.uid 会让企业号永远确认不了。
async function readRendererAccountUid() {
  const result = await cdpSend('Runtime.evaluate', {
    expression: `(async function () {
      try {
        var account = globalThis.wb && globalThis.wb.account;
        var profile = account && typeof account.profile === 'function' ? await account.profile() : null;
        if (!profile || typeof profile !== 'object') return null;
        return { uid: String(profile.uid || ''), type: profile.type, enterpriseId: profile.enterpriseId };
      } catch (_) { return null; }
    })()`,
    awaitPromise: true, returnByValue: true,
  });
  const profile = result && result.result ? result.result.value : null;
  if (!profile || typeof profile !== 'object') return '';
  return accountIdentity(profile);
}

// 切号后复核渲染进程账号：单次短复核会漏掉慢启动的窗口，按 5/15/30/60 秒轮询，
// 账号仍不匹配就补刷一次页面；全部轮次结束仍未确认时把 switchUnverified 置位，
// 由 /api/status 暴露给面板，而不是静默当作「切换成功、界面已生效」。
async function verifySwitchAccountInRenderer(acct) {
  const expectedUid = String((acct && acct.uid) || '');
  if (!expectedUid) return;
  // CodeDaddy 的渲染进程没有 WorkBuddy 的 window.wb.account SDK，账号真源是切号时
  // 写入的原生登录文件。先回读文件确认；继续按 SDK 轮询只会每轮都读到空 uid，
  // 导致每次切号都误报 switchUnverified。
  if (PROFILE.kind === 'codebuddy') {
    invalidateCurrentAccountCache();
    const current = currentAccount();
    if (current && accountIdentity(current) === expectedUid) {
      if (switchUnverified && switchUnverified.uid === expectedUid) switchUnverified = null;
      log('[switch] CodeDaddy 登录文件已确认目标账号');
      return;
    }
    log('[switch] CodeDaddy 登录文件未确认目标账号，继续复核渲染进程');
  }
  let mismatchReloaded = false;
  for (const delay of SWITCH_ACCOUNT_RECHECK_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    let rendererUid = '';
    try { rendererUid = String(await readRendererAccountUid() || ''); } catch (_) { rendererUid = ''; }
    if (rendererUid && rendererUid !== expectedUid && !mismatchReloaded) {
      mismatchReloaded = true;
      log(`[switch] 刷新后面板账号仍为 ${rendererUid}，补刷一次`);
      try { await reloadWorkBuddyPage({ waitForInjection: false, account: acct }); } catch (_) {}
    }
    if (rendererUid !== expectedUid) continue;
    if (switchUnverified && switchUnverified.uid === expectedUid) switchUnverified = null;
    log('[switch] 面板账号已确认切换到目标账号');
    return;
  }
  // 复核窗口最长约 110 秒，期间可能已经发生新的切号：只有目标账号仍是当前账号时才标记，
  // 避免旧轮次把新一轮的切换结论覆盖成「未核实」。
  let currentUid = '';
  try {
    invalidateCurrentAccountCache();
    currentUid = String((currentAccount() || {}).uid || '');
  } catch (_) { currentUid = ''; }
  if (currentUid && currentUid !== expectedUid) {
    log('[switch] 复核目标已被新的切号取代，跳过未核实标记');
    return;
  }
  switchUnverified = { uid: expectedUid, at: Date.now() };
  log('[switch] 渲染进程账号复核未通过，已标记 switchUnverified');
}

// 切号后的共享池归属迁移：先确认 renderer 账号，5 秒未确认转内存重试队列。
// 状态同时落盘，daemon 重启后仍能继续未完成的迁移。
const OWNERSHIP_MIGRATION_FILE = path.join(DATA_DIR, 'ownership-migration.json');
const ownershipMigration = createOwnershipMigration({
  confirm: (uid) => pollRendererAccount({
    expectedUid: uid,
    read: readRendererAccountUid,
    isConnected: () => !!cdp.connected,
    sleep,
  }),
  migrate: async (uid, sessionId) => {
    if (!sharedSessionPoolEnabled()) return null;
    // 带 sessionId 的待迁移项来自落盘 pending（多账号/单会话并存）。会话已经
    // 被删除或迁走是确定性结论，重试也不会成功：标记 fatal 让队列直接出队。
    if (sessionId) {
      const rows = await sqliteQuery('SELECT id FROM sessions WHERE id = ? LIMIT 1;', [sessionId]);
      if (!rows.length) {
        const missing = new Error('会话已不存在，跳过归属迁移: ' + String(sessionId).slice(0, 8));
        missing.fatal = true;
        throw missing;
      }
    }
    try {
      const migrated = await migrateSharedPoolOwnership(uid, 'shared-pool-switch');
      // 任务与会话一起跟随新账号，确认账号后再移动，避免提前迁移后不可见。
      migrateAutomationOwnership(uid);
      return migrated;
    } catch (error) {
      // 下游给出的确定性结论（会话已不存在）同样不该排队重试。
      if (/会话(已)?不存在/.test(String(error && error.message || ''))) error.fatal = true;
      throw error;
    }
  },
  log,
  // 有状态时原子写，无状态时删除；写盘失败只记日志，不能影响切号本身。
  onChange: (state) => {
    try {
      if (state) replaceFileWithRetry(OWNERSHIP_MIGRATION_FILE, JSON.stringify(state), 0o600);
      else { try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {} }
    } catch (error) {
      log('[shared-pool-switch] 归属迁移状态写入失败: ' + (error && error.message ? error.message : error));
    }
  },
});

// daemon 重启后恢复上次未完成的归属迁移；文件损坏时删除并忽略。
// 注意：实际恢复动作必须等单实例锁获取后再执行（见启动段），避免重复进程并发迁移。

// 共享池下任务只有归属、没有副本：切号后整体移到新账号，保留 id、状态与历史。
function migrateAutomationOwnership(targetUid) {
  if (!sharedSessionPoolEnabled()) return null;
  // 迁移失败必须让调用方感知：吞掉异常会让重试队列把这次切号当成已完成，
  // 任务继续挂在旧账号上，新账号面板里看不到。
  const moved = moveAutomationsToAccount(DATA_DIR, targetUid);
  if (moved.moved) {
    invalidateAutomationsCache();
    wakeAutomationScheduler();
    log(`[shared-pool-switch] 自动化任务归属迁移 -> ${String(targetUid).slice(0, 8)} tasks=${moved.moved}`);
  }
  return moved;
}

// IDE 日志里的限速事件带发生时间；切号成功后记录水位，早于水位的日志属于上一个
// 账号（日志行可能延迟写入），记录它会串到新账号头上。
// 渲染端上报带的是请求发出时间，切号过程中的上报（页面还没重载完）同样属于旧账号，
// 所以水位取切号开始的那一刻，而不是切号完成的那一刻。
let accountSwitchWatermark = 0;
function noteAccountSwitchWatermark(since) {
  accountSwitchWatermark = Number.isFinite(since) && since > 0 ? since : Date.now();
}

async function switchAccountForProfile(uid, options = {}) {
  const switchStartedAt = Date.now();
  await captureSessionPins();
  if (!codeBuddyNative) {
    const sharing = PROFILE.kind === 'workbuddy' ? syncSharedPersonaForSwitch({ dataRoot: PROFILE.dataRoot,
      backupRoot: DATA_DIR, accounts: listAccounts(DATA_DIR), sourceUid: String((currentAccount() || {}).uid || ''), targetUid: String(uid) }) : null;
    let result;
    try { result = await switchTo(DATA_DIR, uid, log); }
    catch (error) { if (sharing && sharing.rollback) sharing.rollback(); throw error; }
    // 先完成登录态切换，再把会话归属迁到新账号。迁移失败不影响登录，
    // 但会把错误回传给面板，避免用户以为会话已经跟随。
    let sharedPoolMigration = null;
    let sharedPoolMigrationError = '';
    if (sharedSessionPoolEnabled() && !options.skipSessionMigration) {
      if (!cdp.connected) {
        // 没有 CDP 就无法确认 renderer 账号：保持原行为，凭据写入后直接迁移。
        try {
          sharedPoolMigration = await migrateSharedPoolOwnership(uid, 'shared-pool-switch');
        } catch (error) {
          sharedPoolMigrationError = error.message;
          log(`[shared-pool-switch] 会话归属迁移失败: ${error.message}`);
        }
        // 没有 CDP 的旧路径：任务迁移失败不能把已经成功的登录切换变成接口失败。
        try { migrateAutomationOwnership(uid); }
        catch (error) { log(`[shared-pool-switch] 自动化任务归属迁移失败: ${error.message}`); }
      } else {
        // renderer 账号可能还停留在旧账号：确认 uid 后再迁移。切号接口先返回成功，
        // 5 秒未确认由内存重试队列补迁移，不能因此阻塞用户。
        ownershipMigration.enqueue(uid);
      }
    }
    noteAccountSwitchWatermark(switchStartedAt);
    return Object.assign(result, { sharedPoolMigration, sharedPoolMigrationError });
  }
  await syncCodeBuddyAuth();
  if (fs.existsSync(AUTH_FILE)) backupCurrent(DATA_DIR, log);
  const file = accountBackupFile(uid);
  const session = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parseAuthJson(session, {strict:true})) throw new Error('账号备份无效或不属于当前地区');
  if (accountIdentity(session.account) !== String(uid)) throw new Error('账号备份标识不匹配');
  if (!wdCompatAuthToken(session.auth)) {
    if (wdCompatContainsEncryptedFields(session)) throw new Error('账号备份中的加密凭据无法解密，请在 WorkBuddy 侧重新登录后再导出');
    throw new Error('账号备份中无 accessToken');
  }
  const result = await codeBuddyNative.replace(session);
  if (!result || String(result.uid) !== String(session.account.uid)) throw new Error('CodeBuddy 未确认账号切换');
  const current = await syncCodeBuddyAuth();
  if (!current || accountIdentity(current.account) !== String(uid)) throw new Error('CodeBuddy 账号复核失败');
  backupCurrent(DATA_DIR, log);
  // 登录态已切换，再把会话归属迁到新账号。存在未确认的迁移 journal 时必须先恢复，
  // 不能在未知状态上继续搬目录，否则会把已提交的数据再次移动/回滚。
  let sharedPoolMigration = null;
  let sharedPoolMigrationError = '';
  if (sharedSessionPoolEnabled() && codeBuddyFiles && !options.skipSessionMigration) {
    let pending = null;
    try { pending = codeBuddyFiles.inspectMigration(); } catch (_) {}
    if (pending && pending.recoveryRequired) {
      sharedPoolMigrationError = '上次会话迁移结果未确认，请先在会话页完成恢复后再切换账号';
      log('[shared-pool-switch] ' + sharedPoolMigrationError);
    } else {
      try {
        sharedPoolMigration = await migrateSharedPoolOwnership(uid, 'shared-pool-switch');
      } catch (error) {
        sharedPoolMigrationError = error.message;
        log(`[shared-pool-switch] 会话归属迁移失败: ${error.message}`);
      }
    }
  }
  // 按账号范围临时切号（skipSessionMigration）只切登录态，不改任务归属：
  // 与 WorkBuddy 分支一致，只有用户显式切号才迁移自动化任务。
  if (!options.skipSessionMigration) migrateAutomationOwnership(uid);
  noteAccountSwitchWatermark(switchStartedAt);
  return {
    uid: String(uid),
    nickname: wdCompatText(current.account.nickname),
    nativeSwitched: true,
    sharedPoolMigration,
    sharedPoolMigrationError,
  };
}

function scheduleBackup(reason) {
  if (backupTimer) clearTimeout(backupTimer);
  backupTimer = setTimeout(async () => {
    backupTimer = null;
    try {
      // 登录文件发生变化：让下一次 currentAccount() 重新解析，而不是继续用缓存身份。
      invalidateCurrentAccountCache();
      if (codeBuddyNative) await syncCodeBuddyAuth();
      backupCurrent(DATA_DIR, log);
    } catch (e) {
      log(`[sync] ${reason} 触发备份失败: ${e.message}`);
    }
  }, BACKUP_DEBOUNCE);
}

// 兜底：登录文件本身变化（每次打开/刷新 WorkBuddy 都会重写该文件）
if (AUTH_FILE) {
  const dir = authDir();
  if (dir) {
    try {
      fs.watch(dir, (event, filename) => {
        if (filename && !/\.info$/i.test(String(filename))) return;
        scheduleBackup('auth-directory-change');
      });
    } catch (e) {
      log(`[sync] 无法监听认证目录: ${e.message}`);
    }
  }
  // 固定路径轮询保留给显式 WBSWITCH_AUTH_FILE 和不支持目录事件的文件系统。
  fs.watchFile(AUTH_FILE, { interval: WATCH_INTERVAL }, (cur, prev) => {
    if (!fs.existsSync(AUTH_FILE)) return;
    if (cur.mtimeMs !== prev.mtimeMs) scheduleBackup('file-change');
  });
}

/* ================= CDP 客户端（Node 22 内置 WebSocket，零依赖） ================= */

const cdp = {
  ws: null,
  connected: false,
  port: null,
  endpointReachable: false,
  targetUrl: null,
  targetTitle: null,
  targetDescription: null,
  error: null,
  id: 0,
  pending: new Map(),
  manualClose: false,
};

const DIAGNOSTICS_FILE = path.join(DATA_DIR, 'diagnostics-latest.json');
const DAEMON_LOCK_FILE = path.join(DATA_DIR, '.daemon.lock');
// Windows 上旧版可能以不同权限创建锁文件，导致当前用户无法覆盖；临时锁按数据目录哈希隔离。
const DAEMON_LOCK_FALLBACK_FILE = path.join(
  os.tmpdir(),
  'WorkDaddy-daemon-' + crypto.createHash('sha256').update(path.resolve(DATA_DIR)).digest('hex').slice(0, 16) + '.lock'
);
let daemonLockFd = null;
let daemonLockPath = DAEMON_LOCK_FILE;
// 注入节流：仅避免 connect 与 loadEventFired 在同一瞬间（<1.5s）重复注入导致闪烁；
// 但每次页面刷新（含 Command+R）都应重新注入最新代码，因此不用“一次加载只注入一次”的布尔去重，
// 否则 Electron 重载未触发 loadEventFired 时会遗留旧版本组件。
let lastInjectTs = 0;
let injectRetryTimer = null; // 被节流跳过的自动注入的兜底补种定时器
let manualInjectPromise = null; // launcher 超时重试时复用同一轮注入，避免并发清理/重挂载 renderer
let pendingReloadInjection = null; // 仅对 WorkDaddy 主动触发的页面重载做一次主 frame 早期注入
let mainFrameNavigationSerial = 0;
let suppressPageLoadInjectionForNavigation = 0;
let cdpPageSessionId = '';
const automationEventKeys = new Set();
let pendingAutomationAccountSwitch = null;
// 切号后渲染进程账号复核状态：{ uid, at } 或 null。刷新是异步导航，界面可能短暂
// 仍是旧账号；复核失败时通过 /api/status.switchUnverified 暴露，确认后清除。
let switchUnverified = null;
// 单次短复核会漏掉慢启动的窗口；多轮轮询仍失败才算「未核实」。
const SWITCH_ACCOUNT_RECHECK_DELAYS_MS = [5000, 15000, 30000, 60000];
// 自动主题恢复可能与用户刚关闭/开启接管开关并发。递增此序号使旧的
// Runtime.evaluate 在真正写入页面前失效，避免 WorkDaddy/WorkBuddy 两套主题来回闪烁。
let themeApplyGeneration = 0;

function settlePendingReloadInjection(pending, mounted) {
  if (!pending || pendingReloadInjection !== pending || pending.settled) return;
  pending.settled = true;
  if (pending.timer) clearTimeout(pending.timer);
  pendingReloadInjection = null;
  // 早期注入已挂载时，紧随其后的 loadEventFired 只做备份/主题恢复，不能再次销毁组件。
  if (mounted && !pending.loadFired) {
    suppressPageLoadInjectionForNavigation = pending.navigationSerial || mainFrameNavigationSerial;
  }
  pending.resolve(!!mounted);
}

function armPendingReloadInjection(frameId) {
  if (pendingReloadInjection) settlePendingReloadInjection(pendingReloadInjection, false);
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const pending = {
    frameId: frameId || null,
    expiresAt: Date.now() + 5000,
    injecting: false,
    loadFired: false,
    navigationSerial: mainFrameNavigationSerial,
    attempts: 0,
    settled: false,
    resolve: resolveReady,
    ready,
    timer: null,
  };
  pending.timer = setTimeout(() => settlePendingReloadInjection(pending, false), 5000);
  if (pending.timer.unref) pending.timer.unref();
  pendingReloadInjection = pending;
  return pending;
}

function runPendingReloadInjection(reason, executionContextId) {
  const pending = pendingReloadInjection;
  if (!pending || pending.injecting || pending.settled) return;
  pending.injecting = true;
  pending.attempts++;
  injectWidget(reason, executionContextId)
    .then((info) => {
      if (pendingReloadInjection !== pending || pending.settled) return;
      pending.injecting = false;
      if (info && info.mounted) {
        restoreSavedTheme().catch((e) => log('[theme] 早期恢复失败: ' + e.message));
        settlePendingReloadInjection(pending, true);
        return;
      }
      if (pending.loadFired && pending.attempts < 3) {
        setTimeout(() => runPendingReloadInjection('reload-page-load-retry'), 150);
      }
    })
    .catch(() => {
      if (pendingReloadInjection !== pending || pending.settled) return;
      pending.injecting = false;
      if (pending.loadFired && pending.attempts < 3) {
        setTimeout(() => runPendingReloadInjection('reload-page-load-retry'), 150);
      }
    });
}

async function findCdpEndpoint() {
  cdp.endpointReachable = false;
  // profile 已由启动器绑定时不能扫描其他产品的端口；CodeBuddy Agents/Editor
  // 共用 Browser 标识，跨 profile 扫描会把注入发到另一端。
  //
  // Linux 例外：端口常被其他服务占用（本机 9222 就被别的进程占着），
  // 启动脚本会把 App 改派到 9223/9224…，此时若只盯 profile 默认端口就会
  // 连到兄弟实例的页面上。因此 Linux 允许扫描候选端口，但归属判定仍是严格
  // profile 匹配（页面 URL 必须命中本 profile 的安装目录/登录域名），
  // 不会退化成「只看标题」的猜测，也就不会误连兄弟端。
  const ports = (process.env.WBSWITCH_PROFILE && !IS_LINUX)
    ? [CDP_PORT_HINT, readCdpPortFile()].filter((p, i, a) => validCdpPort(p) && a.indexOf(p) === i)
    : cdpPortCandidates();
  for (const p of ports) {
    try {
      const [versionRes, listRes] = await Promise.all([
        fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(1500) }),
        fetch(`http://127.0.0.1:${p}/json/list`, { signal: AbortSignal.timeout(1500) }),
      ]);
      const version = await versionRes.json();
      const list = await listRes.json();
      if (!version || typeof version.Browser !== 'string' || !Array.isArray(list)) continue;
      cdp.endpointReachable = true;
      const targets = list;
      const browserInfo = [version.Browser, version['User-Agent']].filter(Boolean).join(' ');
      const belongsToWorkBuddy = /workbuddy|codebuddy/i.test(browserInfo) || (IS_LINUX && targetsBelongToProfile(targets));
      if (belongsToWorkBuddy && targets.some(isWorkBuddyCdpTarget)) {
        if (readCdpPortFile() !== p) writeCdpPortFile(p);
        return p;
      }
      // 旧逻辑会把任意 Chromium（常见为 Antigravity）当成 WorkBuddy。
      // 扫描到历史误注入标记时仅做清理，不对该应用执行任何新注入。
      await cleanupForeignInjectedTargets(targets);
    } catch (_) {
      /* 端口未开放，跳过 */
    }
  }
  return null;
}

/**
 * Linux 兜底：Electron 的 /json/version 里 Browser 字段固定是 "Chrome/xxx"，
 * 应用名只出现在 User-Agent（且部分打包方式会省略）。因此额外接受
 * 「页面 URL 命中当前 profile 的强信号」作为归属证据 —— classifyTarget 只认
 * 应用安装路径（/opt/WorkBuddy/、workbuddy-ai/）与登录域名，不会退化成裸标题猜测，
 * 所以不会误连其他 Chromium 应用。
 */
function targetsBelongToProfile(targets) {
  const installRoot = WORKBUDDY_APP ? path.resolve(WORKBUDDY_APP) : '';
  const prefix = installRoot && (installRoot.endsWith('/') ? installRoot : installRoot + '/');
  return targets.some((target) => {
    if (!target || target.type !== 'page') return false;
    if (classifyTarget(target.url, target.title, target.description) === PROFILE.id) return true;
    // 安装目录包裹：企业版/自定义安装路径下，页面 URL 里可能不含 workbuddy 字样，
    // 只要 file:// 页面确实来自当前 profile 可执行文件所在目录，即认定归属。
    if (!prefix) return false;
    const url = String(target.url || '');
    if (!/^file:/i.test(url)) return false;
    try {
      const pagePath = decodeURIComponent(new URL(url).pathname);
      return pagePath === installRoot || pagePath.startsWith(prefix);
    } catch (_) {
      return false;
    }
  });
}

function isWorkBuddyCdpTarget(target) {
  // 严格归属判定（见 cdp-targets.js）：页面明确属于其他客户端 → 一律拒绝，
  // 未绑定 profile 的旧 daemon 不会再靠标题 "WorkBuddy" 误连兄弟客户端页面。
  return isTargetForProfile(target, PROFILE);
}

async function getPageTarget(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
  const list = await r.json();
  return selectPageTarget(list, PROFILE);
}

// CDP 调试端口只应返回本机回环地址；同机恶意进程抢占端口后返回外部 ws 地址
// 会截获注入脚本里的 API token，因此建立连接前必须再校验一次。
function isLoopbackWebSocketUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return false;
    const host = url.hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

async function cleanupForeignInjectedTargets(targets) {
  if (!WebSocketCtor) return;
  for (const target of targets) {
    if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) continue;
    try { await cleanupForeignInjectedTarget(target); } catch (_) {}
  }
}

async function cleanupForeignInjectedTarget(target) {
  // 四客户端同族页面可能携带其他 profile daemon 注入的合法组件（如未绑定 CN daemon
  // 扫描到 WorkBuddy AI 页面），必须跳过，不能当作"历史误注入"清理。
  if (looksLikeWbFamilyTarget(target)) {
    log(`[cdp] 跳过同族页面清理: ${(target.title || target.url || 'unknown').slice(0, 80)}`);
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch (_) {}
      resolve();
    };
    if (!isLoopbackWebSocketUrl(target.webSocketDebuggerUrl)) {
      log('[cdp] 跳过非回环调试目标: ' + String(target.webSocketDebuggerUrl || '').slice(0, 80));
      settled = true;
      resolve();
      return;
    }
    const ws = new WebSocketCtor(target.webSocketDebuggerUrl);
    const timer = setTimeout(finish, 1800);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          returnByValue: true,
          expression: `(function(){
            var marked = !!(document.querySelector('.wbs-root,#wbs-style,#wbs-theme-style') || window.__wbsWidget);
            if (!marked) return { removed: false };
            try { if (window.__wbsWidget && typeof window.__wbsWidget.destroy === 'function') window.__wbsWidget.destroy(); } catch (_) {}
            try { delete window.__wbsWidget; } catch (_) { window.__wbsWidget = null; }
            document.querySelectorAll('.wbs-root,.wbs-stash-inline,.wbs-stash-btn,#wbs-style,#wbs-theme-style,#wbs-diag-badge,#wbs-debug-panel').forEach(function (n) { n.remove(); });
            return { removed: true };
          })()`,
        },
      }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.id === 1) {
          clearTimeout(timer);
          if (msg.error) log(`[cdp] 清理宿主页旧注入失败: ${msg.error.message || msg.error}`);
          else if (msg.result && msg.result.result && msg.result.result.value && msg.result.result.value.removed) {
            log(`[cdp] 已清理非 WorkBuddy 目标的旧注入: ${target.url || target.title || 'unknown'}`);
          }
          finish();
        }
      } catch (_) {}
    };
    ws.onerror = finish;
    ws.onclose = finish;
  });
}

function cdpFocusDiagnostics(label, extra = {}) {
  if (!cdp.connected || !cdp.ws || cdp.ws.readyState !== 1) return Promise.resolve(null);
  const expression = `(function(){try{
    var a=document.activeElement;
    var r=a&&a.getBoundingClientRect?a.getBoundingClientRect():null;
    return {href:location.href,title:document.title,readyState:document.readyState,viewport:{w:window.innerWidth,h:window.innerHeight,dpr:window.devicePixelRatio},active:a?{tag:a.tagName,id:a.id||'',cls:typeof a.className==='string'?a.className.slice(0,180):'',editable:a.isContentEditable===true||a.tagName==='TEXTAREA'||a.tagName==='INPUT',rect:r?{x:r.x,y:r.y,w:r.width,h:r.height}:null}:null,hasSelection:!!(window.getSelection&&!window.getSelection().isCollapsed)}
  }catch(e){return {error:String(e)}}})()`;
  return cdpSend('Runtime.evaluate', { expression, returnByValue: true }).then((r) => {
    const data = r && r.result && r.result.value;
    log('[cdp-focus-diagnostics] ' + label + ' ' + JSON.stringify({ targetUrl: cdp.targetUrl, targetTitle: cdp.targetTitle, extra, page: data }));
    return data;
  }).catch((e) => { log('[cdp-focus-diagnostics] ' + label + ' failed=' + e.message); return null; });
}

async function cdpMouseClick(source, x, y, extra = {}, options = {}) {
  await cdpFocusDiagnostics('mouse-click:before', { source, x, y, ...extra });
  log('[cdp-focus-diagnostics] mouse-click:dispatch ' + JSON.stringify({ source, x, y, extra, targetUrl: cdp.targetUrl, targetTitle: cdp.targetTitle }));
  // 页面未产出绘制帧时，mouseMoved 的 ACK 可卡约 5 秒，期间坐标可能已过期。
  // 明确定位的弹窗关闭按钮不依赖 hover，直接按下/松开即可。
  if (!options.skipMove) await cdpSend('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

// 只移动指针、不按键。用于让 hover-only 的控件显形（例如侧栏工作区的「新建任务」按钮）。
async function cdpMouseMove(source, x, y, extra = {}) {
  log('[cdp-focus-diagnostics] mouse-move:dispatch ' + JSON.stringify({ source, x, y, extra, targetUrl: cdp.targetUrl }));
  await cdpSend('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
}

// CodeDaddy 的主 CDP 连接只绑定 agentManager.html；IDE 窗口由独立的
// idePages 管理器维护。主题等 daemon→页面操作在只有 IDE 窗口时必须回落到
// 已挂载的 workbench，否则会出现「面板有主题开关但提示 CDP 未连接」。
function activeIdePages() {
  if (PROFILE.kind !== 'codebuddy') return [];
  const pages = [];
  for (const entry of idePages.values()) {
    if (!entry.closed && entry.mounted && entry.ws && entry.ws.readyState === 1) pages.push(entry);
  }
  return pages;
}

function activeIdePage() {
  return activeIdePages()[0] || null;
}

// 账号数据（积分/签到/模型限流）变化后主动通知面板。
// CodeDaddy 的主 CDP 常未连接，完整面板挂在 workbench（idePages）；
// 只发主连接会让 IDE 里的面板一直停在旧快照，所以两条通道都要覆盖。
function notifyAccountsUpdated() {
  const expression = "window.dispatchEvent(new CustomEvent('workdaddy:accounts-updated'))";
  const jobs = [];
  if (cdp.connected) jobs.push(cdpSend('Runtime.evaluate', { expression }).catch(() => {}));
  for (const entry of activeIdePages()) {
    jobs.push(ideSend(entry, 'Runtime.evaluate', { expression }).catch(() => {}));
  }
  return Promise.allSettled(jobs);
}

// 主 CDP 断线时允许回落到 IDE 窗口的方法白名单。主题注入是 Runtime.evaluate，
// 必须覆盖所有已挂载窗口；Input.*（真实点击/输入）和 Page.reload/navigate
// 一旦误发到 IDE 窗口会点错按钮或刷新错页面，必须显式失败而不是「找个窗口就发」。
const IDE_FALLBACK_METHODS = new Set(['Runtime.evaluate', 'Runtime.callFunctionOn']);
// 主 CDP 请求的单条超时：连接断开时 ws.onclose 会 reject 全部 pending，
// 但半死连接（端口仍在、页面已停止响应）只能靠超时兜底，否则调用方永久挂起。
const CDP_COMMAND_TIMEOUT_MS = 15000;

function cdpSend(method, params = {}, _retry = 0) {
  if (!cdp.ws || cdp.ws.readyState !== 1) {
    if (!IDE_FALLBACK_METHODS.has(method)) {
      return Promise.reject(new Error('CDP 未连接：' + method + ' 不允许回落到 IDE 窗口'));
    }
    const pages = activeIdePages();
    if (!pages.length) return Promise.reject(new Error('CDP 未连接'));
    // 多 IDE 窗口时逐个发送：主题注入只作用第一个窗口会让另一个窗口保持旧外观。
    // 只要有一个窗口成功就返回它的结果，全部失败才报错。
    return Promise.allSettled(pages.map((entry) => ideSend(entry, method, params))).then((results) => {
      const fulfilled = results.find((item) => item.status === 'fulfilled');
      if (fulfilled) return fulfilled.value;
      throw (results[0] && results[0].reason) || new Error('IDE 页面请求失败');
    });
  }
  const id = ++cdp.id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!cdp.pending.has(id)) return;
      cdp.pending.delete(id);
      reject(new Error('CDP 请求超时: ' + method));
    }, CDP_COMMAND_TIMEOUT_MS);
    cdp.pending.set(id, { resolve, reject, timer });
    try {
      cdp.ws.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      cdp.pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  }).catch((e) => {
    // "the tab is inactive"：Electron 窗口失焦/最小化/被遮挡时页面 lifecycle 变 inactive，
    // CDP 命令（尤其 Input.*、Page.captureScreenshot、Page.reload）会被拒绝。
    // 自动激活页面后重试一次，避免外部调用方暴露这个错误。
    if (_retry < 1 && /inactive/i.test(String((e && e.message) || e))) {
      return cdpActivatePage().then(() => cdpSend(method, params, _retry + 1));
    }
    throw e;
  });
}

// 激活页面（强制 lifecycle active + 置前），供 cdpSend 自动恢复与 devtools-proxy 保活复用
function cdpActivatePage() {
  const raw = () => {
    if (!cdp.ws || cdp.ws.readyState !== 1) return Promise.resolve();
    const id = ++cdp.id;
    return new Promise((resolve) => {
      const t = setTimeout(() => { cdp.pending.delete(id); resolve(); }, 800);
      cdp.pending.set(id, { resolve: () => { clearTimeout(t); resolve(); }, reject: () => { clearTimeout(t); resolve(); } });
      cdp.ws.send(JSON.stringify({ id, method: 'Page.setWebLifecycleState', params: { state: 'active' } }));
    });
  };
  return raw().then(() => new Promise((r) => setTimeout(r, 60)));
}

/* ================= 自定义头像光栅化 =================
 * SVG → PNG 不引第三方库：借用客户端自己的调试端口，在**新建的隐藏 target** 里渲染，
 * 用 Page.captureScreenshot 按每个尺寸各截一张。整个过程不碰用户当前页面（不注入、
 * 不导航、不改 DOM），失败时上层直接标记 png:false，绝不伪造位图。
 */
const AVATAR_SVG_MAX_BYTES = 200 * 1024;
const AVATAR_RASTER_SIZES = [512, 256, 128, 64, 48, 32, 16];

// 面板会把 SVG 直接画成多尺寸 PNG 一起提交（{size: dataURL}）。
// 这条路径不依赖调试端口，是图标写入的主通道；CDP 只作为旧客户端的兜底。
function decodeAvatarPngs(input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(input)) {
    const size = Number(key);
    const value = input[key];
    if (!Number.isFinite(size) || !AVATAR_RASTER_SIZES.includes(size)) continue;
    if (typeof value !== 'string') continue;
    const matched = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(value.trim());
    if (!matched) continue;
    try {
      out.push({ size, png: Buffer.from(matched[1], 'base64') });
    } catch (_) {}
  }
  return out;
}

// 最小 CDP 客户端：只用于截图，命令超时后 reject，连接关闭后不再等待
function openCdpSocket(wsUrl) {
  return new Promise((resolve, reject) => {
    let socket = null;
    try { socket = new WebSocketCtor(wsUrl); } catch (error) { reject(error); return; }
    const pending = new Map();
    let seq = 0;
    let opened = false;
    const connectTimer = setTimeout(() => {
      try { socket.close(); } catch (_) {}
      reject(new Error('CDP 连接超时'));
    }, 4000);
    const failAll = (message) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        try { entry.reject(new Error(message)); } catch (_) {}
      }
    };
    const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error('CDP 命令超时: ' + method));
      }, 6000);
      pending.set(id, { resolve: res, reject: rej, timer });
      try {
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        socket.send(JSON.stringify(payload));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        rej(error);
      }
    });
    socket.onopen = () => {
      clearTimeout(connectTimer);
      opened = true;
      resolve({ send, close: () => { try { socket.close(); } catch (_) {} } });
    };
    socket.onmessage = (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      const entry = msg && pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 命令失败'));
      else entry.resolve(msg.result || {});
    };
    socket.onerror = () => {
      clearTimeout(connectTimer);
      if (!opened) reject(new Error('CDP WebSocket 连接失败'));
      failAll('CDP 连接失败');
    };
    socket.onclose = () => {
      clearTimeout(connectTimer);
      if (!opened) reject(new Error('CDP 连接已关闭'));
      failAll('CDP 连接已断开');
    };
  });
}

function avatarSvgDocument(svg) {
  // 让 svg 铺满视口，viewBox 负责等比缩放；背景透明，ico/icns 里保留圆角
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}'
    + 'svg{width:100%;height:100%;display:block}'
    + '</style></head><body>' + svg + '</body></html>';
}

// 返回 [{ size, png }]，拿不到的尺寸跳过；整体失败时抛错由调用方降级
async function rasterizeAvatarSvg(svg, sizes = AVATAR_RASTER_SIZES) {
  if (!WebSocketCtor) throw new Error('当前 Node 运行时没有 WebSocket');
  const port = cdp.port || await findCdpEndpoint();
  if (!port) throw new Error('未发现客户端调试端口');
  const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
  const version = await versionRes.json();
  const browserWs = String((version && version.webSocketDebuggerUrl) || '');
  if (!isLoopbackWebSocketUrl(browserWs)) throw new Error('客户端调试端点不是本机回环地址');
  const session = await openCdpSocket(browserWs);
  const shots = [];
  let targetId = '';
  try {
    const created = await session.send('Target.createTarget', {
      url: 'about:blank', width: 512, height: 512, background: true,
    });
    targetId = String((created && created.targetId) || '');
    if (!targetId) throw new Error('无法创建渲染目标');
    const attached = await session.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = String((attached && attached.sessionId) || '');
    if (!sessionId) throw new Error('无法附加渲染目标');
    await session.send('Page.enable', {}, sessionId).catch(() => {});
    const tree = await session.send('Page.getFrameTree', {}, sessionId);
    const frameId = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id;
    if (!frameId) throw new Error('渲染目标没有主 frame');
    await session.send('Page.setDocumentContent', { frameId, html: avatarSvgDocument(svg) }, sessionId);
    for (const size of sizes) {
      const pixels = Math.max(1, Math.round(Number(size) || 0));
      try {
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: pixels, height: pixels, deviceScaleFactor: 1, mobile: false,
        }, sessionId);
        const shot = await session.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          clip: { x: 0, y: 0, width: pixels, height: pixels, scale: 1 },
        }, sessionId);
        const png = Buffer.from(String((shot && shot.data) || ''), 'base64');
        if (png.length) shots.push({ size: pixels, png });
      } catch (error) {
        log(`[avatar] ${pixels}px 渲染失败: ${error.message}`);
      }
    }
  } finally {
    if (targetId) await session.send('Target.closeTarget', { targetId }).catch(() => {});
    session.close();
  }
  return shots;
}

async function connectCdp() {
  if (!WebSocketCtor) throw new Error('当前 Node 运行时没有 WebSocket，且未找到内置 ws 模块');
  cdp.port = await findCdpEndpoint();
  if (!cdp.port) {
    cdp.connected = false;
    cdp.error = cdp.endpointReachable
      ? '调试端口可达，但未找到与当前配置匹配的客户端页面，请检查所选客户端路径与 profile 配置'
      : '未发现 CDP 端口（WorkBuddy 需以 --remote-debugging-port 启动）';
    return false;
  }
  const target = await getPageTarget(cdp.port).catch(() => null);
  if (!target) {
    cdp.connected = false;
    cdp.error = `端口 ${cdp.port} 上没有 WorkBuddy 页面目标`;
    return false;
  }
  return new Promise((resolve) => {
    if (!isLoopbackWebSocketUrl(target.webSocketDebuggerUrl)) {
      cdp.connected = false;
      cdp.error = 'CDP 目标地址不是本机回环，已拒绝连接';
      log('[cdp] 拒绝非回环调试目标: ' + String(target.webSocketDebuggerUrl || '').slice(0, 80));
      resolve(false);
      return;
    }
    const ws = new WebSocketCtor(target.webSocketDebuggerUrl);
    ws.onopen = () => {      cdp.ws = ws;
      cdp.connected = true;
      cdp.error = null;
      cdp.targetUrl = target.url || '';
      cdp.targetTitle = target.title || '';
      cdp.targetDescription = target.description || '';
      cdp.mainFrameId = '';
      cdpSend('Page.getFrameTree').then((tree) => {
        const id = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id;
        if (cdp.connected && id) cdp.mainFrameId = id;
      }).catch(() => {});
      // Target ids survive a transient WebSocket reconnect but change with a
      // restarted renderer, unlike the navigation serial missed while offline.
      cdpPageSessionId = String(target.id || target.webSocketDebuggerUrl || 'unknown');
      log(`[cdp] 已连接 WorkBuddy (port=${cdp.port}, target=${cdp.targetUrl})`);
      // 打开感兴趣的能力域
      cdpSend('Page.enable').catch(() => {});
      cdpSend('Network.enable').catch(() => {});
      cdpSend('Runtime.enable').catch(() => {});
      // 刚连上说明应用刚启动/刚登录，立刻同步一次 + 注入右下角组件
      setTimeout(() => scheduleBackup('cdp-connect'), 800);
      setTimeout(() => {
        injectWidget('connect').catch((e) => log(`[cdp] 注入失败: ${e.message}`));
        // 清理可能残留的历史「运行期间隐藏面板」临时样式（1.1.73 及更早用 wbs-auto-hide-ui；
        // 上次运行被中断/重启可能没清掉，会导致页面一直收不起面板的兄弟状态）。只删 tag，不误开面板。
        automationClearStaleHideTag();
        // 恢复已保存的主题（页面刷新/WorkBuddy 重启后 WorkBuddy 回到官方浅色，
        // 这里重新应用，保证「WorkDaddy 主题=深色 / WorkBuddy 默认主题=浅色」在重启后仍生效）
        restoreSavedTheme().catch((e) => log(`[theme] 恢复主题失败: ${e.message}`));
        // 连接可能发生在 loadEventFired 之后，也可能正好处于页面加载中。
        waitForPageReadyThenDispatch(cdpPageSessionId);
      }, 1200);
      resolve(true);
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (_) {
        return;
      }
      if (msg.id !== undefined) {
        const p = cdp.pending.get(msg.id);
        if (p) {
          cdp.pending.delete(msg.id);
          if (p.timer) clearTimeout(p.timer);
          msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        }
        return;
      }
      onCdpEvent(msg.method, msg.params || {});
    };
    ws.onerror = () => {
      cdp.connected = false;
      cdp.error = `连接 ${cdp.port} WebSocket 失败`;
      log(`[cdp] 连接错误: ${cdp.error}`);
      resolve(false);
    };
    ws.onclose = () => {
      // 旧连接的迟到 close 不能清掉新连接（重连期间两条 ws 可能短暂并存）。
      if (cdp.ws && cdp.ws !== ws) return;
      cdp.connected = false;
      cdp.ws = null;
      // 主连接断开后必须 reject 所有在途请求并清空队列：否则主题注入、
      // 点击、诊断等调用会永远等不到结果，只能在 UI 上一直转圈。
      const pending = [...cdp.pending.values()];
      cdp.pending.clear();
      for (const entry of pending) {
        if (entry.timer) clearTimeout(entry.timer);
        try { entry.reject(new Error('CDP 连接已断开')); } catch (_) {}
      }
      if (pendingReloadInjection) settlePendingReloadInjection(pendingReloadInjection, false);
      // 客户端可能刚刚关闭：立刻触发一次真实探测，不再等下一轮轮询。
      try { if (kickClientExitWatch) kickClientExitWatch(); } catch (_) {}
      log('[cdp] 连接已断开，5 秒后重连');
    };
  });
}

function waitForPageReadyThenDispatch(pageSessionId, attempt = 0) {
  if (!cdp.connected || pageSessionId !== cdpPageSessionId) return;
  const retry = () => {
    if (attempt < 20) setTimeout(() => waitForPageReadyThenDispatch(pageSessionId, attempt + 1), 500);
  };
  cdpSend('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }).then((response) => {
    if (!cdp.connected || pageSessionId !== cdpPageSessionId) return;
    if (response && response.result && response.result.value === 'complete') {
      dispatchAutomationEvent('pageReady', { navigationSerial: mainFrameNavigationSerial, pageSessionId, source: 'connect' });
      return;
    }
    retry();
  }).catch(retry);
}

function dispatchAutomationEvent(type, detail = {}) {
  const eventType = String(type || '').trim();
  if (!['pageReady', 'pageLoaded', 'accountSwitched', 'panelOpened'].includes(eventType)) return;
  const canonicalType = eventType === 'pageReady' ? 'pageReady' : eventType;
  const pageSessionId = String(detail.pageSessionId || cdpPageSessionId || 'unknown');
  const key = canonicalType + ':' + pageSessionId + ':' + String(detail.navigationSerial == null ? mainFrameNavigationSerial : detail.navigationSerial);
  if (canonicalType === 'pageReady' && automationEventKeys.has(key)) return;
  if (canonicalType === 'pageReady') {
    automationEventKeys.add(key);
    while (automationEventKeys.size > 40) automationEventKeys.delete(automationEventKeys.values().next().value);
  }
  const tasks = (typeof readCurrentAutomations === 'function' ? readCurrentAutomations() : readAutomations(DATA_DIR)).filter((task) => taskMatchesEvent(task, canonicalType, detail));
  if (!tasks.length) return;
  const account = detail.account || currentAccount();
  tasks.forEach((task) => {
    try {
      const event = { type: canonicalType, navigationSerial: detail.navigationSerial == null ? mainFrameNavigationSerial : detail.navigationSerial, pageSessionId, source: detail.source || 'cdp', account: account ? { uid: account.uid, nickname: account.nickname } : null };
      const run = Array.from(automationRuns.values()).find((item) => item.taskId === task.id && item.status === 'running');
      if (run) {
        if (task.trigger.restartOnNavigation && (run.navigationSerial !== event.navigationSerial || run.pageSessionId !== event.pageSessionId)) {
          run.superseded = true;
          run.pendingEvent = event;
        }
        return;
      }
      startAutomationRun(task, event);
      log(`[automation] 生命周期 ${canonicalType} 已启动任务 ${task.id}`);
    } catch (error) {
      log(`[automation] 生命周期 ${canonicalType} 启动任务失败: ${error.message}`);
    }
  });
}

// __wbsInjectionTargetBlockStart
// Injection identity is deliberately URL-only: titles can belong to the old
// document while a cross-origin navigation is already committed.
function injectionInstallationRoot(profile) {
  // 显式安装根优先：Windows 自定义盘符与版本化安装没有可用的默认 appPath，
  // 由 injectionTrustProfile() 按实际运行的主程序解析后通过 installRoot 传入。
  const explicit = String(profile && profile.installRoot || '').trim();
  if (explicit) return explicit;
  const binary = String(profile && profile.appPath || '');
  if (!binary) return '';
  const app = /^(.+?\.app)[\\/]Contents[\\/]/i.exec(binary);
  if (app) return app[1];
  return path.dirname(binary);
}

function parseInjectionUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'file:', 'vscode-file:'].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    return url;
  } catch (_) {
    return null;
  }
}

function isTrustedInjectionUrl(value, profile) {
  const url = parseInjectionUrl(value);
  if (!url || !profile) return false;
  const domains = {
    'workbuddy-cn': ['workbuddy.cn'],
    'workbuddy-ai': ['workbuddy.ai'],
    'codebuddy-cn': ['codebuddy.cn'],
    'codebuddy-intl': ['codebuddy.ai'],
  };
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (profile.customTarget) {
      try {
        const api = new URL(profile.apiHost);
        return (api.protocol === 'https:' || api.protocol === 'http:') && api.origin === url.origin;
      } catch (_) { return false; }
    }
    // 只接受明确列出的 origin；任意子域、非标准端口和 HTTP 都不是注入身份。
    return injectionTargetConfig(profile).allowedOrigins.includes(url.origin);
  }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname).replace(/\\/g, '/'); } catch (_) { return false; }
  if (url.protocol === 'vscode-file:') {
    // VS Code's file scheme uses a virtual vscode-app host, not the on-disk
    // installation path. The profile-bound CDP session plus these renderer
    // entrypoints are the identity; arbitrary vscode-file documents stay out.
    return profile.kind === 'codebuddy' && url.hostname.toLowerCase() === 'vscode-app' && /\/(?:agentManager|workbench)\.html$/i.test(pathname);
  }
  if (url.hostname && url.hostname !== 'localhost') return false;
  const root = injectionInstallationRoot(profile).replace(/\\/g, '/').replace(/\/$/, '');
  if (!root) return false;
  const windows = /^[A-Za-z]:\//.test(root);
  const normalizedPath = windows ? '/' + pathname.replace(/^\//, '') : pathname;
  const normalizedRoot = windows ? '/' + root : root;
  const comparePath = windows ? normalizedPath.toLowerCase() : normalizedPath;
  const compareRoot = windows ? normalizedRoot.toLowerCase() : normalizedRoot;
  return comparePath === compareRoot || comparePath.startsWith(compareRoot + '/');
}

function injectionTargetConfig(profile) {
  const domains = {
    'workbuddy-cn': ['workbuddy.cn'],
    'workbuddy-ai': ['workbuddy.ai'],
    'codebuddy-cn': ['codebuddy.cn'],
    'codebuddy-intl': ['codebuddy.ai'],
  };
  const allowedOrigins = profile.customTarget ? [profile.apiHost] : (domains[profile.id] || []).flatMap((domain) =>
    ['https://' + domain, 'https://www.' + domain, 'https://accounts.' + domain]);
  const validOrigins = allowedOrigins.filter((value) => {
    try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; } catch (_) { return false; }
  }).map((value) => new URL(value).origin);
  return {
    profileId: profile.id, profileKind: profile.kind,
    installRoot: injectionInstallationRoot(profile),
    trustedDomains: profile.customTarget ? [] : (domains[profile.id] || []),
    allowedOrigins: validOrigins,
  };
}

// Main-frame events own the target cache; child-frame navigations must never
// relabel the top-level identity. Even an empty/invalid main URL replaces the
// old cache so a later load event cannot authorize the previous document.
function applyCdpFrameNavigation(state, frame) {
  const next = { targetUrl: state && state.targetUrl || '', mainFrameId: state && state.mainFrameId || '' };
  if (!frame || typeof frame !== 'object') return { ...next, role: 'unknown', changed: false };
  if (frame.parentId) return { ...next, role: 'subframe', changed: false };
  if (!frame.id) return { ...next, role: 'unknown', changed: false };
  const targetUrl = typeof frame.url === 'string' ? frame.url : '';
  const changed = targetUrl !== next.targetUrl || frame.id !== next.mainFrameId;
  return { targetUrl, mainFrameId: frame.id, role: 'mainframe', changed };
}
function applyCdpSameDocumentNavigation(state, frameId, url) {
  const next = { targetUrl: state && state.targetUrl || '', mainFrameId: state && state.mainFrameId || '' };
  if (frameId && next.mainFrameId && frameId !== next.mainFrameId) {
    return { ...next, role: 'subframe', changed: false };
  }
  const targetUrl = typeof url === 'string' ? url : '';
  return { targetUrl, role: 'mainframe', changed: targetUrl !== next.targetUrl };
}
// __wbsInjectionTargetBlockEnd

// Windows 官方客户端可以装在任意盘符（README 也以「支持非系统盘」为卖点），5.12+ 更是
// versions/<版本>/ 的版本化布局：profile.appPath 的缺省值
// %LOCALAPPDATA%\Programs\WorkBuddy\WorkBuddy.exe 在自定义安装盘上并不存在。只按它推导
// 安装根，真实页面就会被判成「非可信注入目标」，注入被整轮拒绝、面板完全不出现。
// 未显式绑定 target 时安装根必须以「已通过进程校验的实际运行主程序」为准；安装器
// --configure 写入 workbuddy-target.json 的机器继续使用配置值，不做任何放宽。
const INJECTION_TRUST_PROFILE_TTL_MS = 60 * 1000;
let injectionTrustProfileCache = { at: 0, profile: null };

function injectionTrustProfile() {
  if (!IS_WIN || PROFILE.kind !== 'workbuddy' || PROFILE.customTarget || PROFILE.configuredTarget) return PROFILE;
  const now = Date.now();
  if (injectionTrustProfileCache.profile && now - injectionTrustProfileCache.at < INJECTION_TRUST_PROFILE_TTL_MS) {
    return injectionTrustProfileCache.profile;
  }
  let root = '';
  try {
    const binary = resolveWorkBuddyBinary();
    if (binary) root = path.win32.dirname(binary);
  } catch (e) {
    // 版本化/非标准安装下启动桩与 versions\<版本>\*-app.exe 会同时运行，
    // 唯一性校验因此失败。此时只信任带 resources\ 的 Electron 实体宿主，
    // 且必须唯一，避免把注入面放宽到任意目录。
    const host = resolveElectronHostDirectory();
    if (host) {
      root = host;
      log('[cdp] 多实例安装目录无法唯一判定，改用 Electron 实体进程目录: ' + root);
    } else {
      log('[cdp] 解析客户端安装目录失败，沿用 profile 安装根: ' + e.message);
    }
  }
  if (root && root !== path.win32.dirname(PROFILE.appPath)) {
    log('[cdp] 注入安装根按实际客户端目录解析: ' + root);
  }
  // 版本化布局下实体进程在 versions/<版本>/ 且页面同在该目录内；启动桩在安装根时
  // 页面是根目录的子目录。两种布局都由「实际运行目录」这一条覆盖，不放宽到兄弟目录。
  const profile = root ? { ...PROFILE, installRoot: root } : PROFILE;
  injectionTrustProfileCache = { at: now, profile };
  return profile;
}

// 枚举当前 profile 的运行进程，返回唯一的 Electron 实体宿主目录（含 resources\）。
// 只有启动桩与实体进程并存、唯一性校验失败时才被调用。
function resolveElectronHostDirectory() {
  let processes = [];
  try { processes = enumerationProcessList(enumerateWindowsWorkBuddyProcesses()); } catch (_) { return ''; }
  const hosts = new Map();
  for (const item of processes) {
    const name = String(item && item.Name || '').toLowerCase();
    if (!PROFILE_BINARY_NAMES.has(name) || !/-app\.exe$/i.test(name)) continue;
    let executable = '';
    try { executable = resolveWindowsExecutable(item.ExecutablePath); } catch (_) { continue; }
    const dir = path.win32.dirname(executable);
    try {
      if (!fs.existsSync(path.win32.join(dir, 'resources'))) continue;
    } catch (_) { continue; }
    hosts.set(dir.toLowerCase(), dir);
  }
  return hosts.size === 1 ? Array.from(hosts.values())[0] : '';
}

function onCdpEvent(method, params) {
  switch (method) {
    case 'Runtime.bindingCalled': {
      if (PROFILE.kind === 'codebuddy') handleRendererApiBinding(params).catch(() => {});
      break;
    }
    case 'Network.requestWillBeSent': {
      const url = (params.request && params.request.url) || '';
      if (/auth|realms|login|token/i.test(url)) scheduleBackup('cdp-auth');
      break;
    }
    case 'Runtime.consoleAPICalled': {
      if (!diagnosticsEnabled()) break;
      // 持久采集渲染进程 console（含注入脚本 breadcrumb/console.error），崩溃时也能留痕
      const type = params.type || 'log';
      let args;
      try {
        args = (params.args || []).map((a) => (a && a.value !== undefined ? String(a.value) : a && a.description !== undefined ? String(a.description) : String(a && a.type)));
      } catch (_) {
        args = [];
      }
      log(`[renderer:${type}] ${redactDiagnosticText(args.join(' '))}`);
      break;
    }
    case 'Runtime.exceptionThrown': {
      if (!diagnosticsEnabled()) break;
      const d = params.exceptionDetails || {};
      const desc =
        d.exception && d.exception.description !== undefined
          ? d.exception.description
          : (d.exception && d.exception.value !== undefined ? String(d.exception.value) : '');
      log('[renderer:exception] ' + redactDiagnosticText(desc || d.text || ''));
      break;
    }
    case 'Runtime.executionContextCreated': {
      const context = params.context || {};
      const auxData = context.auxData || {};
      if (!pendingReloadInjection || Date.now() > pendingReloadInjection.expiresAt) {
        if (pendingReloadInjection) settlePendingReloadInjection(pendingReloadInjection, false);
        break;
      }
      if (auxData.isDefault === true && auxData.frameId === pendingReloadInjection.frameId) {
        runPendingReloadInjection('reload-context', context.id);
      }
      break;
    }
    case 'Page.loadEventFired': {
      scheduleBackup('cdp-page-load');
      const loadedNavigationSerial = mainFrameNavigationSerial;
      if (pendingReloadInjection) {
        pendingReloadInjection.loadFired = true;
        runPendingReloadInjection('reload-page-load');
      } else if (suppressPageLoadInjectionForNavigation === mainFrameNavigationSerial) {
        suppressPageLoadInjectionForNavigation = 0;
        log('[cdp] 页面加载完成，早期注入已挂载，跳过重复注入');
      } else {
        suppressPageLoadInjectionForNavigation = 0;
        // 非 WorkDaddy 触发的刷新仍在页面加载完成后恢复组件。
        injectWidget('page-load').catch(() => {});
      }
      // 页面刷新后 WorkBuddy 回到官方浅色，重新应用已保存主题（WorkDaddy=深色 / 默认=浅色）
      restoreSavedTheme().catch((e) => log(`[theme] 页面刷新恢复主题失败: ${e.message}`));
      const switchEvent = pendingAutomationAccountSwitch;
      if (switchEvent) {
        pendingAutomationAccountSwitch = null;
        dispatchAutomationEvent('pageReady', { navigationSerial: loadedNavigationSerial, source: 'account-switch', account: switchEvent.account });
      }
      dispatchAutomationEvent('pageReady', { navigationSerial: loadedNavigationSerial, source: 'load' });
      break;
    }
    case 'Page.frameNavigated': {
      const frame = params.frame || {};
      const navigation = applyCdpFrameNavigation(cdp, frame);
      cdp.targetUrl = navigation.targetUrl;
      cdp.mainFrameId = navigation.mainFrameId;
      // 跨账号刷新会换掉主 frame id；必须在默认 execution context 创建前跟随新 id。
      // 子框架导航只更新它自己的文档，不得改写主 target 身份。
      if (navigation.role === 'mainframe') {
        mainFrameNavigationSerial++;
        if (pendingReloadInjection) {
          pendingReloadInjection.frameId = frame.id;
          pendingReloadInjection.navigationSerial = mainFrameNavigationSerial;
        }
      }
      scheduleBackup('cdp-navigate');
      break;
    }
    case 'Page.navigatedWithinDocument': {
      // 同文档重定向没有 frameNavigated，也必须立即作废旧 URL。
      const navigation = applyCdpSameDocumentNavigation(cdp, params.frameId, params.url);
      cdp.targetUrl = navigation.targetUrl;
      if (navigation.role === 'mainframe') mainFrameNavigationSerial++;
      break;
    }
    default:
      break;
  }
}

// ===== [CodeBuddy IDE 状态栏] IDE 主窗口浮层管理器 =====
// 主连接（connectCdp）保持 1.2.9 原行为：只绑定 agentManager.html（完整面板）。
// IDE 主窗口（workbench.html）由本管理器并行维护：每个 IDE 窗口一条独立 ws，
// 注入与主连接同一份完整面板脚本（1.2.10 起 IDE 与 Agents 共用面板；inject.js
// 按 location.href 为 workbench 追加原生账号菜单去重样式）。
// 主连接单 target 且不重选：若让 workbench 走主连接，先出现的 workbench 会被
// 绑定，后打开的 agents 窗口将永远等不到注入（实测回归），故必须双路。
const idePages = new Map(); // Per-target connection, navigation and injection retry state.
const IDE_INJECT_MAX_ATTEMPTS = 3;
const IDE_COMMAND_TIMEOUT_MS = 10000;

function ideSend(entry, method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!entry.ws || entry.ws.readyState !== 1) return reject(new Error('IDE ws 未连接'));
    const id = ++entry.msgId;
    const timer = setTimeout(() => {
      entry.pending.delete(id);
      reject(new Error('IDE CDP request timed out'));
    }, IDE_COMMAND_TIMEOUT_MS);
    entry.pending.set(id, { resolve, reject, timer });
    try {
      entry.ws.send(JSON.stringify({ id, method, params }));
    } catch (e) {
      entry.pending.delete(id);
      clearTimeout(timer);
      reject(e);
    }
  });
}

function ideInjectPage(entry, reason) {
  if (entry.injecting) return entry.injecting;
  if (entry.closed || entry.mounted || entry.attempts >= IDE_INJECT_MAX_ATTEMPTS || Date.now() < entry.retryAt) return Promise.resolve();
  const navigation = entry.navigation;
  entry.attempts++;
  entry.injecting = (async () => {
    try {
      if (entry.closed || entry.ws.readyState !== 1) return;
      const current = await ideSend(entry, 'Runtime.evaluate', {
        expression: '(function(){try{return {url:location.href,isTop:window.top===window};}catch(e){return {error:String(e)};}})()',
        returnByValue: true,
      });
      if (entry.closed || entry.navigation !== navigation) return;
      const target = current && current.result && current.result.value;
      if (!target || target.error || target.isTop !== true || typeof target.url !== 'string') {
        throw new Error('无法读取 IDE 主框架 URL');
      }
      entry.url = target.url;
      if (!isTrustedInjectionUrl(target.url, PROFILE)) throw new Error('IDE 当前页面不是可信注入目标');
      const script = buildInjectScript();
      // 与主连接注入管线一致：先注册 binding（rendererBridgeSource 的 __wbsApiFetch 依赖它）
      await ideSend(entry, 'Runtime.addBinding', { name: BINDING });
      if (entry.closed || entry.navigation !== navigation) return;
      // 脚本顶部 cleanup IIFE 已移除 #wbs-ide-statusbar-root，这里不重复清理
      const result = await ideSend(entry, 'Runtime.evaluate', { expression: script, returnByValue: false });
      if (result && result.exceptionDetails) {
        const ex = result.exceptionDetails.exception;
        log(`[cdp-ide] IDE 浮层注入抛错(${reason}): ${redactDiagnosticText((ex && (ex.description || ex.value)) || result.exceptionDetails.text || '', 300)}`);
        return;
      }
      // IDE workbench 挂的是完整面板根（.wbs-root）；旧轻量浮层根保留兼容探测
      let mounted = false;
      for (let attempt = 0; attempt < 3 && !mounted && !entry.closed && entry.navigation === navigation; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 200 : 600));
        if (entry.closed || entry.navigation !== navigation) return;
        // IDE 分支挂完整面板（.wbs-root）；旧轻量浮层根（wbs-ide-statusbar-root）保留兼容
        const check = await ideSend(entry, 'Runtime.evaluate', {
          expression: 'JSON.stringify({ fab: !!(document.querySelector(".wbs-root") || document.getElementById("wbs-ide-statusbar-root")), ready: document.readyState })',
          returnByValue: true,
        }).catch(() => null);
        const state = check && check.result && check.result.value ? JSON.parse(check.result.value) : {};
        mounted = !!state.fab;
        if (attempt === 2) log(`[cdp-ide] IDE 浮层注入${mounted ? '确认' : '未确认'}(${reason}): ${JSON.stringify(state)}`);
      }
      if (entry.closed || entry.navigation !== navigation) return;
      entry.mounted = mounted;
      if (mounted) log(`[cdp-ide] IDE 浮层已注入(${reason}) target=${String(entry.url || '').slice(-64)}`);
    } catch (e) {
      log(`[cdp-ide] IDE 浮层注入失败(${reason}): ${e.message}`);
    }
  })().finally(() => {
    entry.injecting = null;
    if (!entry.closed && entry.navigation === navigation && !entry.mounted) {
      entry.retryAt = Date.now() + 1000 * (2 ** (entry.attempts - 1));
    }
  });
  return entry.injecting;
}

function ideConnectPage(target) {
  const entry = { ws: null, url: target.url, msgId: 0, pending: new Map(), reloadTimer: null,
    injecting: null, mounted: false, attempts: 0, retryAt: 0, navigation: 0, closed: false };
  idePages.set(target.id, entry);
  // [CodeBuddy IDE 状态栏] workbench 页面 CSP 禁止直接 fetch http://，api() 走
  // __wbsApiFetch（Runtime.bindingCalled 通道）。主连接的 bridge 把 send 绑死在
  // cdpSend 上，因此每个 IDE 页面必须建自己的 bridge 实例，回复才能回到同一页面。
  entry.bridge = createRendererApiBridge({ token: API_TOKEN, port: () => ACTUAL_PORT, send: (method, params) => ideSend(entry, method, params) });
  if (!isLoopbackWebSocketUrl(target.webSocketDebuggerUrl)) {
    entry.closed = true;
    idePages.delete(target.id);
    log('[cdp-ide] 拒绝非回环调试目标: ' + String(target.webSocketDebuggerUrl || '').slice(0, 80));
    return entry;
  }
  const ws = new WebSocketCtor(target.webSocketDebuggerUrl);
  entry.ws = ws;
  ws.onopen = () => {
    ideSend(entry, 'Page.enable').catch(() => {}); // 监听 loadEventFired 以便刷新后补注入
    ideInjectPage(entry, 'connect');
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    if (msg.id !== undefined) {
      const p = entry.pending.get(msg.id);
      if (p) {
        entry.pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      }
      return;
    }
    // IDE 浮层 FAB 的账号列表/切换请求经 binding 通道进来，用本页 bridge 应答
    if (msg.method === 'Runtime.bindingCalled') {
      entry.bridge(msg.params || {}).catch(() => {});
      return;
    }
    if (msg.method === 'Page.frameNavigated') {
      const frame = msg.params && msg.params.frame || {};
      const navigation = applyCdpFrameNavigation(entry, frame);
      if (navigation.role === 'mainframe' && navigation.changed) {
        entry.url = navigation.targetUrl;
        entry.mainFrameId = navigation.mainFrameId;
        entry.navigation++;
        entry.mounted = false;
      }
    }
    if (msg.method === 'Page.navigatedWithinDocument') {
      const navigation = applyCdpSameDocumentNavigation(entry, msg.params && msg.params.frameId, msg.params && msg.params.url);
      if (navigation.role === 'mainframe') {
        entry.url = navigation.targetUrl;
        entry.navigation++;
        entry.mounted = false;
      }
    }
    // workbench 刷新会重建 DOM，加载完成后补一次注入（脚本幂等）
    if (msg.method === 'Page.loadEventFired') {
      entry.navigation++;
      entry.mounted = false;
      entry.attempts = 0;
      entry.retryAt = Date.now() + 400;
      if (entry.reloadTimer) clearTimeout(entry.reloadTimer);
      entry.reloadTimer = setTimeout(() => {
        entry.reloadTimer = null;
        if (entry.ws && entry.ws.readyState === 1) ideInjectPage(entry, 'reload');
      }, 400);
    }
  };
  ws.onclose = () => {
    entry.closed = true;
    for (const pending of entry.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('IDE CDP connection closed'));
    }
    entry.pending.clear();
    if (entry.reloadTimer) clearTimeout(entry.reloadTimer);
    if (idePages.get(target.id) === entry) idePages.delete(target.id);
    log(`[cdp-ide] IDE 页面连接关闭 target=${String(target.url || '').slice(-64)}`);
  };
  ws.onerror = () => {};
}

async function ideSyncScan() {
  if (PROFILE.kind !== 'codebuddy' || !WebSocketCtor) return;
  let port = cdp.port;
  if (!port) port = await findCdpEndpoint();
  if (!port) return;
  let list;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
    list = await r.json();
  } catch (_) {
    return; // 端口不可达，跳过本轮
  }
  const targets = selectIdeTargets(list, PROFILE);
  for (const target of targets) {
    if (!target.webSocketDebuggerUrl) continue;
    const entry = idePages.get(target.id);
    if (!entry) ideConnectPage(target);
    else if (entry.ws && entry.ws.readyState === 1) ideInjectPage(entry, 'retry');
  }
  // 兜底清理：target 已消失但 ws 尚未触发 close 的陈旧条目
  const alive = new Set(targets.map((t) => t.id));
  for (const [id, entry] of idePages) {
    if (!alive.has(id) && (!entry.ws || entry.ws.readyState !== 1)) idePages.delete(id);
  }
}

// [CodeBuddy 会话同步] 手动同步（copy/migrate）后刷新 IDE workbench 窗口。
// 根因：genie 扩展宿主的会话列表 indexCache（LRU，TTL 5 分钟）不会因外部写入
// history index.json 而失效（无文件监听），v2 广播对新会话只做 rename/delete——
// applyUpsert 对缓存外会话直接跳过（"upsert skip, not in this EH"）。侧边栏因此
// 只能等缓存过期或重启。手动同步是显式用户动作，直接 Page.reload（与账号切换
// 同级别）。自动复制（切号触发）不刷新：账号切换的 session-change 事件本身
// 会触发 clearHistoryIndexCache。reload 后 loadEventFired 处理器会自动补注入。
function reloadIdeWorkbenchWindows(reason) {
  if (PROFILE.kind !== 'codebuddy') return false;
  let scheduled = 0;
  for (const entry of idePages.values()) {
    if (!entry.ws || entry.ws.readyState !== 1) continue;
    scheduled++;
    ideSend(entry, 'Page.reload', { ignoreCache: false })
      .then(() => log(`[sessions-sync] 已刷新 IDE 窗口(${reason}) target=${String(entry.url || '').slice(-48)}`))
      .catch((e) => log(`[sessions-sync] IDE 窗口刷新失败(${reason}): ${e.message}`));
  }
  if (!scheduled) log(`[sessions-sync] 无已连接的 IDE 窗口可刷新(${reason})`);
  return scheduled > 0;
}

// [客户端调试端口丢失检测] 配套状态与判定（纯函数部分可单测，见 test/client-debug-relaunch.test.js）。
// 背景：WorkBuddy 官方自动更新后自行重启，新进程丢失 --remote-debugging-port，
// daemon 表现为"进程在跑但 CDP 不可达"，cdpLoop 会无限重试。连续命中阈值后
// 标记 needsDebugRelaunch，由 /api/status 与根路径状态页向用户暴露并提供一键恢复。
// 为 VM 切片单测，以下块只依赖 log / Date，不依赖 workBuddyRunning（由调用方注入结果）。
// __wbsClientDebugStateBlockStart
const CLIENT_DEBUG_MISS_THRESHOLD = 3;
const clientDebugState = { consecutiveMiss: 0, needsDebugRelaunch: false, updatedAt: 0 };

function resetClientDebugState() {
  clientDebugState.consecutiveMiss = 0;
  if (clientDebugState.needsDebugRelaunch) {
    clientDebugState.needsDebugRelaunch = false;
    clientDebugState.updatedAt = Date.now();
  }
  return clientDebugState;
}

// clientRunning: true=进程在跑 / false=没跑 / null=未知（探测失败时不计数，避免误报）
function updateClientDebugState({ cdpConnected, cdpReachable, clientRunning }) {
  if (cdpConnected || cdpReachable || clientRunning === false) {
    return resetClientDebugState();
  }
  if (clientRunning !== true) return clientDebugState;
  clientDebugState.consecutiveMiss += 1;
  if (clientDebugState.consecutiveMiss >= CLIENT_DEBUG_MISS_THRESHOLD && !clientDebugState.needsDebugRelaunch) {
    clientDebugState.needsDebugRelaunch = true;
    clientDebugState.updatedAt = Date.now();
    log('[cdp] 检测到 WorkBuddy 正在运行但调试端口不可达（疑似官方自动更新后重启），请在状态页一键恢复');
  }
  return clientDebugState;
}
// __wbsClientDebugStateBlockEnd

function safeClientRunning() {
  try {
    // workBuddyRunning() deliberately treats a failed non-Windows probe as
    // "still running" for destructive account operations. The diagnostic
    // state must preserve that uncertainty as null, otherwise a broken pgrep
    // or /proc probe can manufacture a recovery warning.
    if (IS_WIN) {
      const binary = resolveWorkBuddyBinary();
      if (!binary) return null;
      return verifiedWindowsWorkBuddyProcesses(binary).length > 0;
    }
    if (IS_LINUX) {
      return linuxWorkBuddyPids(WORKBUDDY_BINARY).length > 0;
    }
    const result = spawnSync('pgrep', ['-f', WORKBUDDY_APP], {
      stdio: 'ignore', timeout: IS_MAC ? CLIENT_RUNNING_MAC_SCAN_TIMEOUT_MS : 5000,
    });
    if (result.error || result.status === null) return null;
    return result.status === 0;
  } catch (error) {
    // 排查用：探测失败的原因必须留痕，否则恢复备份等破坏性路径只会显示
    // 「无法确认 WorkBuddy 是否在运行」，完全看不出是进程枚举还是路径解析失败。
    log('[running] 无法确认客户端运行状态: ' + ((error && error.message) || error));
    return null;
  }
}

// 轻量客户端存在性探测：仅供周期性状态刷新（/api/status 展示、调试端口丢失检测）。
// Windows 用 tasklist（原生 NT API，不经 WMI/PowerShell）：原实现每 5s 冷启 PowerShell
// 做两轮 Win32_Process 全量枚举 + 对每个匹配进程 GetOwner（实测 10 个宿主进程的
// GetOwner 就要 ~1.4s），导致 WmiPrvSE 持续高 CPU。账号切换、一键恢复等安全路径仍走
// safeClientRunning() 的完整 CIM 验证，本函数只回答"在不在跑"。
function lightClientRunning() {
  try {
    if (IS_WIN) {
      const names = [...PROFILE_BINARY_NAMES];
      let probed = false;
      for (const name of names) {
        const result = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH', '/FO', 'CSV'], {
          encoding: 'utf8', timeout: 5000, windowsHide: true,
        });
        if (result.error || result.status !== 0) continue;
        probed = true;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`"${escaped}"\\s*,\\s*"\\d+"`, 'i').test(String(result.stdout || ''))) return true;
      }
      return probed ? false : null;
    }
    if (IS_LINUX) {
      return linuxWorkBuddyPids(WORKBUDDY_BINARY).length > 0;
    }
    const result = spawnSync('pgrep', ['-f', WORKBUDDY_APP], {
      stdio: 'ignore', timeout: CLIENT_RUNNING_MAC_SCAN_TIMEOUT_MS,
    });
    if (result.error || result.status === null) return null;
    return result.status === 0;
  } catch (_) {
    return null;
  }
}

// /api/status 曾直接在请求线程里调用 safeClientRunning()：Windows 上这会同步冷启
// PowerShell 做 CIM 进程枚举（实测 2.4-6.7s），把状态接口拖到远超 launcher HTTP
// 探测预算（1500ms）的程度，温启动时 launcher 发现不到已在监听的 daemon，误选
// 备用 UI 端口并覆写 ui-port.json，最终以「daemon 未绑定当前 UI 端口与当前 profile
// 状态」失败退出。现改为后台定时刷新 + 请求直读缓存，状态接口恒为毫秒级；缓存
// 未就绪时为 null（未知），与探测失败时的既有语义一致。
// 注意：刷新必须走一次性子进程（--probe-client-running）——同步探测会阻塞 daemon
// 事件循环数秒，放在主线程里只会把「每次请求慢」变成「周期性不可用」。
const clientRunningState = { value: null, checkedAt: 0 };
// 客户端运行状态仅为诊断/展示用途（/api/status、调试端口丢失检测）。
// 原值 5000 过密：Windows 每轮探测都要冷启 PowerShell 做 CIM 进程枚举，
// 实测单轮 2.4-6.7s，5s 间隔等于让 WMI 枚举几乎不间断执行（WmiPrvSE 高 CPU）。
// 配合周期性探测改用 lightClientRunning() 后负担已大幅下降；如需更快响应可调小此值。
const CLIENT_RUNNING_REFRESH_MS = 15000;
// 客户端已在运行时降频：状态只用于诊断/展示，没必要每 15 秒冷启一次探测。
const CLIENT_RUNNING_IDLE_REFRESH_MS = 60000;
// 环境变量覆盖延迟到调用时读取：vm 测试切片会原样执行本段代码，而测试上下文
// 不提供 process，顶层读取会直接抛 ReferenceError。
function clientRunningRefreshDelay() {
  const override = Number(process.env && process.env.WORKDADDY_CLIENT_REFRESH_MS);
  if (override) return override;
  return clientRunningState.value === true ? CLIENT_RUNNING_IDLE_REFRESH_MS : CLIENT_RUNNING_REFRESH_MS;
}
// macOS 的 pgrep 会扫描所有进程；系统过载时必须快速返回未知，不能让多个慢探针叠加。
const CLIENT_RUNNING_MAC_SCAN_TIMEOUT_MS = 2000;
// Windows 的验证包含 CIM 查询，保留较长预算；macOS 探针则在扫描超时前结束。
const CLIENT_RUNNING_PROBE_TIMEOUT_MS = IS_MAC ? 4000 : 15000;
let clientRunningRefreshInFlight = false;
function finishClientRunning(value) {
  // null 表示探测失败：保留上一次已知值，绝不让状态接口失败。
  if (value !== null && value !== undefined) clientRunningState.value = value;
  clientRunningState.checkedAt = Date.now();
  clientRunningRefreshInFlight = false;
  return clientRunningState.value;
}
// Windows 常驻进程里直接异步调用 tasklist，避免每 15 秒启动一个完整 Node 子进程
// 重新加载 daemon.js（约 750KB）只为回答“客户端在不在跑”。
function probeWindowsClientRunningAsync() {
  const names = [...PROFILE_BINARY_NAMES];
  return new Promise((resolve) => {
    let index = 0;
    let probed = false;
    const next = () => {
      if (index >= names.length) return resolve(probed ? false : null);
      const name = names[index++];
      execFile('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH', '/FO', 'CSV'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      }, (error, stdout) => {
        if (!error && stdout) {
          probed = true;
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`"${escaped}"\\s*,\\s*"\\d+"`, 'i').test(String(stdout))) return resolve(true);
        }
        next();
      });
    };
    next();
  });
}
// 一次「现在」的客户端进程探测：true 在跑 / false 确定不在 / null 无法判断。
// 自动收尾必须用这个原始结果——refreshClientRunning 在探测失败时会保留旧值，
// 旧值哪怕只是 60 秒前的 true，也会让「关闭后立刻停止」失效。
function probeClientRunningNow() {
  if (PROBE_CLIENT_RUNNING) return Promise.resolve(clientRunningState.value);
  if (IS_WIN) return probeWindowsClientRunningAsync();
  return new Promise((resolve) => {
    execFile(process.execPath, [__filename, '--probe-client-running'], {
      encoding: 'utf8', timeout: CLIENT_RUNNING_PROBE_TIMEOUT_MS, windowsHide: true,
    }, (error, stdout) => {
      let next = null;
      if (!error) {
        try { next = JSON.parse(String(stdout)).running; } catch (_) {}
      }
      if (next !== true && next !== false) next = null;
      resolve(next);
    });
  });
}
function refreshClientRunning() {
  // 探测子进程会从本文件顶部开始执行；即使未来有调用路径早于启动门禁，
  // 也不能让它再次派生 --probe-client-running，避免形成进程链。
  if (PROBE_CLIENT_RUNNING) return Promise.resolve(clientRunningState.value);
  if (clientRunningRefreshInFlight) return Promise.resolve(clientRunningState.value);
  clientRunningRefreshInFlight = true;
  return probeClientRunningNow()
    .then(finishClientRunning)
    .catch(() => finishClientRunning(null));
}
// 仅由取得单实例锁的正常 daemon 启动。不能在模块顶层调用刷新：
// --probe-client-running 也会加载本文件，提前刷新会递归拉起探测子进程。
function startClientRunningMonitor() {
  const schedule = () => {
    const timer = setTimeout(() => {
      refreshClientRunning().catch(() => {}).finally(schedule);
    }, clientRunningRefreshDelay());
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  refreshClientRunning().catch(() => {}).finally(schedule);
}

async function cdpLoop() {
  for (;;) {
    if (!cdp.connected) {
      try {
        await connectCdp();
      } catch (e) {
        log(`[cdp] 连接异常: ${e.message}`);
      }
    }
    // [客户端调试端口丢失检测] WorkBuddy 官方自动更新器装完更新会自行重启应用，
    // 新进程不再带 --remote-debugging-port：此时进程在跑、CDP 永远连不上，
    // 表现为右下角机器人按钮消失且无任何可操作的提示。这里只做检测与状态暴露，
    // 不静默杀进程；恢复由用户在状态页一键触发（POST /api/client/relaunch）。
    try {
      // clientRunning 已由后台一次性子进程刷新，避免 cdpLoop 周期性阻塞事件循环。
      updateClientDebugState({ cdpConnected: cdp.connected, cdpReachable: cdp.endpointReachable, clientRunning: clientRunningState.value });
    } catch (e) {
      log(`[cdp] 客户端状态探测异常: ${e.message}`);
    }
    // [CodeBuddy IDE 状态栏] IDE 主窗口浮层独立于主连接扫描注入（详见 ideSyncScan）
    ideSyncScan().catch((e) => log(`[cdp-ide] IDE 扫描异常: ${e.message}`));
    await new Promise((r) => setTimeout(r, CDP_RECONNECT_MS));
  }
}

async function reloadWorkBuddyPage(options = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接，无法自动刷新窗口');
  const withTimeout = (promise, ms, label) => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(label + '超时'));
    }, ms);
    promise.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
  let frameId = null;
  try {
    const tree = await withTimeout(cdpSend('Page.getFrameTree'), 10000, '读取 WorkBuddy 页面状态');
    frameId = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id;
  } catch (error) {
    log(`[cdp] 获取主页面 frame 失败，将在页面加载完成后注入: ${error.message}`);
  }
  let navigationPlan = null;
  if (options.account && PROFILE.kind === 'workbuddy') {
    try {
      navigationPlan = await withTimeout(readRendererAccountSnapshot(options.account.uid), 10000, '读取切换后的 WorkBuddy 账号');
    } catch (_) {
      log('[cdp] 账号快照导航失败，回退页面刷新');
    }
  }
  const pending = armPendingReloadInjection(frameId);
  try {
    let navigated = false;
    if (navigationPlan) {
      try {
        const navigation = await withTimeout(cdpSend('Page.navigate', { url: navigationPlan.url }), 10000, '导航 WorkBuddy 页面');
        if (navigation && navigation.errorText) throw new Error(navigation.errorText);
        navigated = true;
      } catch (_) {
        log('[cdp] 账号快照导航失败，回退页面刷新');
      }
    }
    if (!navigated) {
      if (options.account && PROFILE.kind === 'workbuddy') {
        // profile IPC 可能尚未观察到登录文件变化。直接 reload 会再次 hydrate
        // URL 内旧账号的身份/套餐；清除快照后由官方正常 getAccount 流程恢复。
        let cleared = false;
        try {
          const result = await withTimeout(cdpSend('Runtime.evaluate', {
            expression: `(function () {
              var url = new URL(location.href);
              url.searchParams.delete('accountSnapshot');
              history.replaceState(history.state, '', url.href);
              return !new URL(location.href).searchParams.has('accountSnapshot');
            })()`,
            returnByValue: true,
          }), 10000, '清除旧账号快照');
          cleared = !!(result && !result.exceptionDetails && result.result && result.result.value === true);
        } catch (_) {}
        if (!cleared) throw new Error('无法清除旧账号快照，请重新打开 WorkDaddy 后重试切换');
      }
      await withTimeout(cdpSend('Page.reload', { ignoreCache: false }), 10000, '刷新 WorkBuddy 页面');
    }
    if (options.waitForInjection === false) return true;
    const mounted = await pending.ready;
    if (!mounted) log('[cdp] 页面重载后组件未在 5 秒内确认挂载，继续后台流程');
    return mounted;
  } catch (error) {
    settlePendingReloadInjection(pending, false);
    throw error;
  }
}

// WorkBuddy 在创建 renderer 时从 URL 的 accountSnapshot 做首屏 hydrate。
// Page.reload 会保留旧 URL，因此切账号必须用切换后的实时 profile 生成新地址。
async function readRendererAccountSnapshot(expectedUid) {
  const uid = String(expectedUid || '').trim();
  if (!uid) throw new Error('切换账号缺少 uid');
  const result = await cdpSend('Runtime.evaluate', {
    expression: `(async function () {
      var profile = null;
      try {
        var account = globalThis.wb && globalThis.wb.account;
        if (account && typeof account.profile === 'function') profile = await account.profile();
      } catch (_) {}
      if (!profile || typeof profile !== 'object') return { error: 'profile-unavailable' };
      var value = String(profile.uid || '').trim();
      if (!value) return { error: 'profile-missing-uid' };
      return { uid: value, nickname: profile.nickname, type: profile.type,
        editionType: profile.editionType, enterpriseId: profile.enterpriseId,
        enterpriseName: profile.enterpriseName, enterpriseUserName: profile.enterpriseUserName,
        avatarUrl: profile.avatarUrl, isPro: profile.isPro, isAdmin: profile.isAdmin,
        oneidAccountId: profile.oneidAccountId, enableArdotDesign: profile.enableArdotDesign,
        showDefaultPermission: profile.showDefaultPermission, href: location.href };
    })()`,
    awaitPromise: true, returnByValue: true,
  });
  const profile = result && result.result && result.result.value;
  if (!profile || profile.error || accountIdentity(profile) !== uid) throw new Error('切换后的 WorkBuddy 账号未就绪');
  if (typeof profile.nickname !== 'string' || typeof profile.type !== 'string' || typeof profile.href !== 'string') {
    throw new Error('切换后的 WorkBuddy 账号资料不完整');
  }
  const snapshot = { version: 1, uid: String(profile.uid), nickname: profile.nickname, type: profile.type, savedAt: Date.now() };
  for (const key of ['editionType', 'enterpriseId', 'enterpriseName', 'enterpriseUserName', 'avatarUrl', 'isPro', 'isAdmin', 'oneidAccountId', 'enableArdotDesign', 'showDefaultPermission']) {
    if (profile[key] !== undefined && profile[key] !== null) snapshot[key] = profile[key];
  }
  const url = new URL(profile.href);
  url.searchParams.set('accountSnapshot', encodeURIComponent(JSON.stringify(snapshot)));
  return { snapshot, url: url.href };
}

const WORKBUDDY_TARGET = IS_WIN ? null : readWorkBuddyTarget({ dataDir: DATA_DIR, profileId: PROFILE.id });
// 三平台的应用标识（WORKBUDDY_BINARY 用于 pgrep/pkill 精确匹配与直接启动）：
//   macOS  : 二进制在 <X.app>/Contents/MacOS/Electron，WORKBUDDY_APP 是 .app 包路径
//   Linux  : 没有 .app 包，二进制就是安装目录里的 Electron 主程序（实测 /opt/WorkBuddy/workbuddy），
//            WORKBUDDY_APP 取所在目录
//   Windows: 由 resolveWorkBuddyBinary() 动态解析（安装盘可自定义），此处保持空串
const WORKBUDDY_APP = IS_WIN
  ? ''
  : IS_LINUX
    ? path.dirname(WORKBUDDY_TARGET.binary || PROFILE.appPath)
    : (WORKBUDDY_TARGET.binary ? path.resolve(WORKBUDDY_TARGET.binary, '../../..') : PROFILE.appPath);
const WORKBUDDY_BINARY = IS_WIN
  ? ''
  : IS_LINUX
    ? (WORKBUDDY_TARGET.binary || PROFILE.appPath)
    : `${WORKBUDDY_APP}/Contents/MacOS/Electron`;
const WORKBUDDY_APP_NAME = IS_WIN
  ? ''
  : IS_LINUX
    ? path.basename(WORKBUDDY_BINARY)
    : path.basename(WORKBUDDY_APP).replace(/\.app$/i, '');

// Windows：解析 WorkBuddy 可执行文件真实路径（安装盘可自定义，必须动态查）
// 优先级：WBSWITCH_WORKBUDDY_BIN > 运行进程 Path > 注册表卸载项 > 常见路径
let wbBinaryCache = null;
const PROFILE_BINARY_NAMES = new Set((
  PROFILE.binaryNames || (PROFILE.id === 'workbuddy-ai' ? ['workbuddyai.exe'] :
    PROFILE.id === 'workbuddy-cn' ? ['workbuddy.exe'] : ['codebuddy.exe'])
).map((name) => String(name).toLowerCase()));

// 返回带完整性元信息的枚举结果；不可读的匹配行会标记 complete=false。
// 四产品共用同一批进程名，国内版与国际版尤其共用 WorkBuddy-app.exe。按名字枚举出的
// 结果必须再按安装归属过一遍，否则另一产品的实体进程会被当成本产品的运行证据：
// 退出客户端时「存在当前 profile 进程，但没有进程属于已验证安装目录」、路径自愈把记录
// 改写成另一产品目录、关掉本产品后 daemon 被另一产品进程吊住不退出，都是这一条来的。
function enumerateWindowsWorkBuddyProcesses() {
  const names = [...PROFILE_BINARY_NAMES].map((name) => `\"${name}\"`).join(',');
  const helper = path.join(__dirname, 'windows-process-boundary.ps1');
  const command = buildNativeProcessQuery(helper,
    `$names=@(${names}); Get-CimInstance Win32_Process -Filter (($names | ForEach-Object { "Name='$_'" }) -join ' OR ') -ErrorAction Stop | Where-Object { $names -contains $_.Name }`);
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  const parsed = parseCimProcessResultDetailed(result, {
    requireCommandLine: true, requireCurrentOwner: true, requireNativeArguments: true,
    allowTransientNotFound: true,
  });
  // 归属判定只做目录与启动桩检查，不需要 realpath：进程已消失时按「非外来」保留，
  // 由后续验证层处理，避免因为瞬时消失改写枚举完整性结论。
  return filterProcessEnumeration(parsed, (process) => !isForeignProductInstall(
    String((process && process.ExecutablePath) || ''),
    { profileId: PROFILE.id, profiles: PROFILES }
  ));
}

function queryWindowsWorkBuddyProcesses() {
  return enumerationProcessList(enumerateWindowsWorkBuddyProcesses());
}

// 官方安装包的 workbuddy-target.json 只是位置记录。客户端自更新、换盘重装或从旧版本
// 留下的记录会让它与实际运行的安装不再一致；此时把记录改写成实际入口，避免切换账号、
// 重新登录、检查更新永久停在「正从另一安装目录运行」。写失败不影响本次会话：本次仍按
// 实际安装执行，下次启动会重新解析。
function healWorkBuddyTarget(binary, configuredTarget) {
  const entry = String(binary || '').trim();
  if (!entry) return false;
  try {
    const healed = buildOfficialTargetFromBinary({
      binary: entry,
      profileId: PROFILE.id,
      version: (configuredTarget && configuredTarget.version) || '',
      platform: 'win32',
    });
    if (configuredTarget && configuredTarget.cdp) healed.cdp = configuredTarget.cdp;
    writeWorkBuddyTarget({ dataDir: DATA_DIR, profileId: PROFILE.id, target: healed, platform: 'win32' });
    log('[target] 已把客户端路径更新为实际安装: ' + entry);
    return true;
  } catch (error) {
    // 便携版没有安装根启动桩时会走到这里：本次继续用运行中的实体进程，不改记录。
    log('[target] 更新客户端路径失败，本次按实际安装继续: ' + (error && error.message || error));
    return false;
  }
}

function resolveWorkBuddyBinary() {
  if (!IS_WIN) return WORKBUDDY_BINARY;
  if (wbBinaryCache) return wbBinaryCache;
  const tryFile = (p) => {
    try {
      const candidate = String(p || '').trim().replace(/^"(.*)"(?:,\d+)?$/, '$1').replace(/,\d+$/, '');
      if (!candidate || !fs.existsSync(candidate)) return null;
      const resolved = resolveWindowsExecutable(candidate);
      const name = path.win32.basename(resolved).toLowerCase();
      return PROFILE_BINARY_NAMES.has(name) ? resolved : null;
    } catch (_) {
      return null;
    }
  };
  const { execFileSync } = require('child_process');
  const psCmd = (cmd) => {
    // 注册表发现是机会性的：键不存在时 PowerShell 仍以 exit=1 结束（本机实测
    // HKCU/HKLM 的 App Paths 未注册即如此）。若把这类失败当成异常抛出，整条客户端
    // 路径解析会被打断——便携安装、自定义盘符的机器上注入与账号操作一起失效。
    try {
      return execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    } catch (_) {
      return '';
    }
  };
  const processEnumeration = enumerateWindowsWorkBuddyProcesses();
  // 解析运行中的安装目录前必须确认枚举完整，部分结果不得用来选择或无进程结论。
  assertProcessEnumerationComplete(processEnumeration);
  // 国内版与国际版的进程名并不互斥：国际版预览包会复用 WorkBuddy-app.exe。只按名字
  // 枚举会把国际版的实体进程认成本产品的运行安装，随后的路径自愈还会把本产品的
  // workbuddy-target.json 改写成国际版目录。归属判定收敛在 windows-process-boundary.js。
  const foreignInstall = (binary) => isForeignProductInstall(binary, { profileId: PROFILE.id, profiles: PROFILES });
  const runningBin = selectRunningProfileBinary(PROFILE_BINARY_NAMES, processEnumeration.processes, {
    acceptBinary: (binary) => !foreignInstall(binary),
  });
  const configuredTarget = readWorkBuddyTarget({ dataDir: DATA_DIR, profileId: PROFILE.id });
  const recordedBin = tryFile(configuredTarget.binary);
  // 旧版本可能已经把另一产品的安装写进记录。它不是本产品的客户端位置，不能用来
  // 选择入口；按「记录缺失」继续解析，选中本产品安装后再把记录改回来。
  const recordIsForeign = !!recordedBin && foreignInstall(recordedBin);
  const configuredBin = recordIsForeign ? null : recordedBin;
  if (recordIsForeign) log('[target] 记录的客户端路径属于另一产品的安装，已忽略: ' + recordedBin);
  // 1) 显式指定；若当前 profile 已运行，必须与运行路径完全一致。
  const envCandidate = tryFile(process.env.WBSWITCH_WORKBUDDY_BIN);
  const envBin = envCandidate && !foreignInstall(envCandidate) ? envCandidate : null;
  if (process.env.WBSWITCH_WORKBUDDY_BIN && !envBin) {
    throw new Error('WBSWITCH_WORKBUDDY_BIN 不是可验证的当前 profile 主程序；登录信息未修改');
  }
  if (envBin) {
    // 官方安装版的启动桩与 versions/<版本>/ 实体进程属于同一次安装，
    // 这里按“同一安装”比较，不能要求可执行文件目录完全相等。
    if (runningBin && !sameWindowsInstall(runningBin, envBin)) {
      throw new Error('检测到当前 profile 正从另一安装目录运行，登录信息未修改');
    }
    return (wbBinaryCache = envBin);
  }
  // 记录被旧版本写成了另一产品的目录时，选到本产品的安装后必须把记录改回去，
  // 否则每次启动都要重新判定，面板上的客户端路径也一直是错的。
  const healForeignRecord = (binary) => {
    if (!recordIsForeign || !binary) return binary;
    const entry = officialInstallEntry(binary, PROFILE.binaryNames) || binary;
    log('[target] 记录的客户端路径属于另一产品安装，已改写为本产品安装: ' + entry);
    healWorkBuddyTarget(entry, configuredTarget);
    if (entry) PROFILE.appPath = entry;
    return entry;
  };
  if (configuredTarget.configured && !recordIsForeign) {
    // 老版本写的 target 可能没有 clientType。只要它没有自己的数据根、登录文件、
    // 会话库与接口地址，它就只是「客户端装在哪里」的位置记录，不存在第二套登录数据，
    // 按官方安装包处理；带这些字段才是企业版/自定义目标，不能认错目录。
    const recordsOwnData = !!(configuredTarget.dataRoot || configuredTarget.authFile ||
      configuredTarget.sessionDb || configuredTarget.modelsFile || configuredTarget.apiHost);
    const selection = selectProfileBinary({
      runningBinary: runningBin,
      configuredBinary: configuredBin,
      configuredRecorded: true,
      configuredClientType: configuredTarget.clientType === 'official' || !recordsOwnData ? 'official' : 'enterprise',
    });
    if (selection.stale) {
      // 官方安装包的记录路径过期（客户端自更新换目录、换盘重装、旧版本遗留记录）：
      // 继续按实际运行的安装执行，并把记录改回可用状态。否则切换账号与重新登录会
      // 永久停在「正从另一安装目录运行」，导入的账号连重新登录都做不到。
      const entry = officialInstallEntry(selection.binary, PROFILE.binaryNames) || selection.binary;
      log('[target] 记录的客户端路径与运行中的安装不一致，已改用实际安装: recorded=' +
        ((configuredTarget && configuredTarget.binary) || 'missing') + ' entry=' + entry);
      healWorkBuddyTarget(entry, configuredTarget);
      if (entry) PROFILE.appPath = entry;
      return (wbBinaryCache = entry);
    }
    return (wbBinaryCache = selection.binary);
  }
  // 2) 运行中当前 profile 的主程序优先（便携安装）。
  if (runningBin) return (wbBinaryCache = healForeignRecord(runningBin));
  const discovered = [];
  const addCandidate = (candidate) => {
    const hit = tryFile(candidate);
    if (hit && foreignInstall(hit)) {
      log('[target] 忽略另一产品安装目录下的同名程序: ' + hit);
      return;
    }
    if (hit) discovered.push(hit);
  };
  // 3) 收集磁盘和注册表候选；无运行进程时只能接受唯一真实路径。
  addCandidate(PROFILE.appPath);
  const appPaths = psCmd("$k=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddy.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddy.exe','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CodeBuddy.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CodeBuddy.exe'); Get-ItemProperty $k -ErrorAction SilentlyContinue | ForEach-Object { if ($_.'(default)') { $_.'(default)' } elseif ($_.Path) { $_.Path } }");
  for (const candidate of appPaths.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) addCandidate(candidate);
  const registry = psCmd("$k=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object { if($_.DisplayIcon){ ($_.DisplayIcon -replace ',.*$','').Trim() } elseif($_.InstallLocation){ Join-Path $_.InstallLocation 'WorkBuddy.exe' } }");
  for (const candidate of registry.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) addCandidate(candidate);
  // 4) 常见路径兜底（含探测机实际安装位）
  const cands = [
    PROFILE.appPath,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.APPDATA || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy', 'WorkBuddy.exe'),
    'D:\\workbody\\WorkBuddy\\WorkBuddy.exe',
  ];
  cands.push(
    path.join(process.env.ProgramFiles || '', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    path.join(process.env.ProgramFiles || '', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.USERPROFILE || '', 'scoop', 'apps', 'workbuddy', 'current', 'WorkBuddy.exe'),
    'D:\\workbuddy\\WorkBuddy.exe'
  );
  if (process.env.WBSWITCH_WORKBUDDY_DIR) {
    cands.push(path.join(process.env.WBSWITCH_WORKBUDDY_DIR, path.win32.basename(PROFILE.appPath)));
  }
  for (const candidate of cands) addCandidate(candidate);
  const scanRoots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddy'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'WorkBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'CodeBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'CodeBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddyAI'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddyAI'),
  ].filter(Boolean);
  const names = [...PROFILE_BINARY_NAMES];
  const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  const command = [
    '$roots=@(' + scanRoots.map(psQuote).join(', ') + ')',
    '$names=@(' + names.map(psQuote).join(', ') + ')',
    'foreach($root in $roots){',
    'if(-not (Test-Path -LiteralPath $root -PathType Container)){continue}',
    'Get-ChildItem -LiteralPath $root -File -Recurse -Depth 5 -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.Name } | Select-Object -ExpandProperty FullName',
    '}',
  ].join('; ');
  for (const candidate of psCmd(command).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) addCandidate(candidate);
  const selected = selectPreferredDiscoveredBinary(PROFILE_BINARY_NAMES, discovered);
  if (discovered.length > 1) {
    log('检测到多个 dormant WorkBuddy 安装目录，按发现优先级选择: ' + selected);
  }
  return selected ? (wbBinaryCache = healForeignRecord(selected)) : null;
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Number(options.timeoutMs) || 0;
    const spawnOptions = { ...options };
    delete spawnOptions.timeoutMs;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, { stdio: 'ignore', windowsHide: true, ...spawnOptions });
    } catch (e) {
      return finish({ code: null, error: e });
    }
    child.on('error', (error) => finish({ code: null, error }));
    child.on('exit', (code, signal) => finish({ code, signal, error: null }));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        finish({ code: null, error: new Error(command + ' 超时') });
      }, timeoutMs);
    }
  });
}

// Windows 的 WorkBuddy 可能记住“最小化到托盘”状态；重启后显式恢复主窗口，避免只看到托盘图标。
async function restoreWorkBuddyWindow(pid) {
  if (!IS_WIN || !pid) return false;
  const source = [
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class WorkDaddyWindowBridge {',
    '  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);',
    '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hWnd, int command);',
    '  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  public static void Restore(uint targetPid) {',
    '    EnumWindows((hWnd, lParam) => { uint owner; GetWindowThreadProcessId(hWnd, out owner);',
    '      if (owner == targetPid) { ShowWindowAsync(hWnd, 9); SetForegroundWindow(hWnd); return false; }',
    '      return true; }, IntPtr.Zero);',
    '  }',
    '}',
  ].join('\n');
  const command = `Add-Type -TypeDefinition @'\n${source}\n'@; [WorkDaddyWindowBridge]::Restore(${Number(pid)})`;
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  const result = await runCommand('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { timeoutMs: 10000 });
  if (result.error || result.code !== 0) {
    log('[relaunch] 恢复 WorkBuddy 窗口失败: ' + (result.error ? result.error.message : 'powershell exit ' + result.code));
    return false;
  }
  log('[relaunch] 已恢复并置前 WorkBuddy 窗口');
  return true;
}

function verifiedWindowsWorkBuddyProcesses(binary) {
  if (!binary) throw new Error('未找到 WorkBuddy 可执行文件，无法验证运行中的进程');
  const enumeration = enumerateWindowsWorkBuddyProcesses();
  // 退出/重启/替换等破坏性路径都依赖本函数：枚举不完整时必须失败关闭。
  assertProcessEnumerationComplete(enumeration);
  const verified = filterVerifiedWindowsProcesses(
    // 进程名白名单必须始终传入：官方安装版的实体进程是 WorkBuddy-app.exe，
    // 只把白名单留给 customTarget 会让 official profile 拿不到它，验证层直接
    // 丢光合法进程并抛「但没有进程属于已验证安装目录」。
    binary, enumeration.processes, fs.realpathSync.native, PROFILE_BINARY_NAMES
  );
  if (enumeration.processes.length !== verified.length) {
    throw new Error('存在当前 profile 进程，但没有进程属于已验证安装目录；登录信息未修改');
  }
  return attachProcessEnumerationMetadata(verified, {
    processes: verified,
    skipped: enumeration.skipped,
    errors: enumeration.errors,
    complete: enumeration.complete,
  });
}

function revalidateWindowsWorkBuddyProcess(original, binary, options = {}) {
  const current = verifiedWindowsWorkBuddyProcesses(binary)
    .find((process) => process.ProcessId === original.ProcessId);
  if (!current) {
    if (options.tolerateMissing) return null;
    throw new Error(`结束前无法再次验证 WorkBuddy PID=${original.ProcessId}`);
  }
  return assertSameProcessIdentity(original, current);
}

/**
 * Linux：枚举 WorkBuddy 进程 PID。
 * 直接扫描 /proc/<pid>/cmdline 比较 argv[0]（含 realpath 归一），
 * 不用 pgrep -f —— 后者把路径当扩展正则，路径里的 `.` 会变成通配符，
 * 容易把无关进程（如 xlocal/share/...）误判成 WorkBuddy。
 */
function linuxWorkBuddyPids(binary = WORKBUDDY_BINARY) {
  const target = String(binary || '').trim();
  if (!target) return [];
  let canonical = target;
  try { canonical = fs.realpathSync(target); } catch (_) {}
  let entries = [];
  try { entries = fs.readdirSync('/proc'); } catch (_) { return []; }
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let raw = '';
    try { raw = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8'); } catch (_) { continue; }
    const argv0 = raw.split('\0')[0];
    if (!argv0) continue;
    if (argv0 === target) { pids.push(Number(entry)); continue; }
    try {
      if (fs.realpathSync(argv0) === canonical) pids.push(Number(entry));
    } catch (_) {
      /* 进程已退出或权限不足：忽略 */
    }
  }
  return pids;
}

function workBuddyRunning(binary = null) {
  try {
    if (IS_WIN) {
      return verifiedWindowsWorkBuddyProcesses(binary || resolveWorkBuddyBinary()).length > 0;
    }
    if (IS_LINUX) {
      return linuxWorkBuddyPids(binary || WORKBUDDY_BINARY).length > 0;
    }
    const r = spawnSync('pgrep', ['-f', WORKBUDDY_APP], { stdio: 'ignore', timeout: 5000 });
    return r.status === 0;
  } catch (error) {
    // 探测失败时按仍在运行处理，避免误删身份文件后拉起旧实例。
    if (IS_WIN) throw error;
    return true;
  }
}

async function waitForWorkBuddyExit(timeoutMs = 10000, binary = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!workBuddyRunning(binary)) return true;
    await sleep(200);
  }
  return !workBuddyRunning(binary);
}

/** 退出 WorkBuddy，并确认进程已经消失；失败时拒绝继续登录切换。 */
async function quitWorkBuddyInternal() {
  if (IS_WIN) {
    const binary = resolveWorkBuddyBinary();
    if (!binary) throw new Error('未找到 WorkBuddy 可执行文件，无法安全退出；登录信息未修改');
    let processes = verifiedWindowsWorkBuddyProcesses(binary);
    if (!processes.length) return true;

    for (const process of processes) {
      const current = revalidateWindowsWorkBuddyProcess(process, binary, { tolerateMissing: true });
      if (!current) continue;
      const result = await runCommand('taskkill', ['/PID', String(current.ProcessId)]);
      if (result.error || result.code !== 0) {
        // Console-less Electron children commonly reject the graceful pass.
        // Continue so the verified survivor set can enter the force pass.
        log(`[relaunch] taskkill 普通退出未结束 PID=${process.ProcessId}，将复验后强制退出`);
      }
    }
    if (await waitForWorkBuddyExit(1800, binary)) return true;

    processes = verifiedWindowsWorkBuddyProcesses(binary);
    for (const process of processes) {
      const current = revalidateWindowsWorkBuddyProcess(process, binary, { tolerateMissing: true });
      if (!current) continue;
      const result = await runCommand('taskkill', ['/F', '/PID', String(current.ProcessId)]);
      if (result.error || result.code !== 0) {
        if (!revalidateWindowsWorkBuddyProcess(process, binary, { tolerateMissing: true })) continue;
        throw result.error || new Error(`taskkill 无法强制结束已验证进程 PID=${process.ProcessId}`);
      }
    }
    if (await waitForWorkBuddyExit(2500, binary)) return true;

    throw new Error('无法以普通用户权限安全退出 WorkBuddy。请手动关闭该程序；若它以管理员身份运行，请先退出后再重试。登录信息未修改');
  }

  if (!workBuddyRunning()) return true;

  // Linux：无 osascript，直接向精确匹配到的 PID 发信号。
  // 先 SIGTERM 让 Electron 走正常关闭流程（保存会话、落盘），超时再 SIGKILL。
  if (IS_LINUX) {
    for (const pid of linuxWorkBuddyPids()) {
      try { process.kill(pid, 'SIGTERM'); } catch (_) {}
    }
    if (await waitForWorkBuddyExit(4000)) return true;
    for (const pid of linuxWorkBuddyPids()) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    }
    if (await waitForWorkBuddyExit(3000)) return true;
    throw new Error('无法确认 WorkBuddy 已退出');
  }

  // 先尝试正常退出（给 Electron 一次处理机会），再强制 kill 并验证。
  await runCommand('osascript', ['-e', `tell application "${WORKBUDDY_APP_NAME}" to quit`]);
  if (await waitForWorkBuddyExit(2500)) return true;
  await runCommand('pkill', ['-f', WORKBUDDY_APP]);
  if (await waitForWorkBuddyExit(2500)) return true;
  await runCommand('pkill', ['-9', '-f', WORKBUDDY_APP]);
  if (await waitForWorkBuddyExit(3000)) return true;
  throw new Error('无法确认 WorkBuddy 已退出');
}

/**
 * 这是我们主动重启客户端（一键恢复 / 退出登录 / 共享池恢复），期间 CDP 必然断开，
 * 不能让自动收尾把 daemon 一起结束，所以先压一段豁免。
 * 但失败时（找不到 exe、taskkill 拒绝、客户端没退掉）客户端可能已经关了，
 * 继续压 120 秒会让 daemon 在用户关掉客户端后还赖两分钟，因此失败即撤销豁免。
 */
async function quitWorkBuddy() {
  const previousSuppressedUntil = clientExitSuppressedUntil;
  clientExitSuppressedUntil = Date.now() + 120000;
  try {
    return await quitWorkBuddyInternal();
  } catch (error) {
    clientExitSuppressedUntil = Math.min(previousSuppressedUntil, Date.now());
    throw error;
  }
}

/** 探测 WorkDaddy.app 位置（macOS 专用：退出登录后打开它，由其 launcher 以 CDP 模式重启 WorkBuddy 并注入组件） */
function findWorkDaddyApp() {
  if (!IS_MAC) return null;
  const appPackageName = WORKDADDY_INSTALL_NAME + '.app';
  const cands = [
    path.join('/Applications', appPackageName),
    path.join(os.homedir(), 'Applications', appPackageName),
    path.join(os.homedir(), 'Desktop', appPackageName),
    path.join(__dirname, '..', appPackageName),
    path.join(__dirname, '..', 'WorkDaddy.app'),
    path.join(__dirname, '..', '..', 'workbuddy-switch', appPackageName),
  ];
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, 'Contents', 'MacOS', 'launcher'))) return c;
    } catch (_) {}
  }
  return null;
}

/**
 * 登录用户的「真实家目录」。
 * 隔离 HOME 场景（海外版）下 os.homedir() 是隔离 HOME，不是真实家目录，
 * 而启动器是用 $HOME 反推真实家目录的 —— 传错会让它把隔离 HOME 当真实家目录，
 * 进而把 $ISOHOME/.config/mimeapps.list 覆盖成自指死链，
 * 最终 xdg-open 把 https 交给 ChatGPT 之类的错误应用（真实踩过）。
 */
function resolveLauncherHome(launcherPath) {
  return plat.launcherHomeFor(launcherPath, process.env.WBSWITCH_LAUNCH_HOME);
}

/**
 * Linux：决定用什么重启 WorkBuddy。
 * 优先用用户自己的启动器（WBSWITCH_WORKBUDDY_LAUNCHER）——它负责设置隔离 HOME、
 * --user-data-dir、免代理环境等。直接 exec 应用二进制会丢掉这些配置，
 * 导致应用以错误的 userData 目录启动、甚至要求重新登录。
 */
function resolveLinuxLaunchTarget() {
  const launcher = String(process.env.WBSWITCH_WORKBUDDY_LAUNCHER || '').trim();
  if (launcher) {
    try {
      fs.accessSync(launcher, fs.constants.X_OK);
      return { command: launcher, viaLauncher: true };
    } catch (_) {
      log(`[logout] 启动器不可用，回退直接启动应用: ${launcher}`);
    }
  }
  const bin = resolveWorkBuddyBinary();
  return bin ? { command: bin, viaLauncher: false } : null;
}

/** 重新启动 WorkBuddy：macOS 优先走 WorkDaddy.app launcher；Windows 直接带 CDP 参数重启 exe */
function relaunchWorkBuddy() {
  return (async () => {
    const port = await selectCdpPort(log);
    // Linux 与 Windows 都支持「直接带 --remote-debugging-port 启动主程序」；
    // 只有 macOS 因为 .app 包与登录自启的限制才需要绕道 WorkDaddy.app launcher。
    if (IS_WIN || IS_LINUX) {
      const environmentMode = !!(PROFILE.cdp && PROFILE.cdp.mode === 'environment');
      let command = '';
      let viaLauncher = false;
      if (IS_LINUX) {
        const target = resolveLinuxLaunchTarget();
        if (!target) throw new Error('未找到 WorkBuddy 可执行文件（可用环境变量 WBSWITCH_WORKBUDDY_BIN 指定）');
        command = target.command;
        viaLauncher = target.viaLauncher;
      } else {
        command = resolveWorkBuddyBinary();
        if (!command) throw new Error('未找到 WorkBuddy 可执行文件（WorkBuddy.exe）（可用环境变量 WBSWITCH_WORKBUDDY_BIN 指定）');
      }
      // 日志用 ASCII 标记（非用户可见文案，无需进 i18n 词典）
      log(`[logout] 以 ${environmentMode ? '环境变量' : '命令行参数'} CDP=${port} 重启 WorkBuddy: ${command}${viaLauncher ? ' [via launcher]' : ''}`);
      if (IS_WIN) await runPendingClientTempCleanup(DATA_DIR, PROFILE, {
        isStopped: () => verifiedWindowsWorkBuddyProcesses(command).length === 0,
      });
      const childEnv = getWorkBuddyLaunchEnv(PROFILE, DATA_DIR, process.platform, process.env);
      if (environmentMode) childEnv.WORKBUDDY_REMOTE_DEBUGGING_PORT = String(port);
      if (viaLauncher) {
        // 关键：启动器要用它自己环境的 $HOME 反推真实家目录，必须还原真实 HOME
        const launcherHome = resolveLauncherHome(command);
        if (launcherHome) childEnv.HOME = launcherHome;
      }
      const args = environmentMode ? [] : [`--remote-debugging-port=${port}`, ...(PROFILE.nativeDebugPort ? [`--inspect=127.0.0.1:${PROFILE.nativeDebugPort}`] : [])];
      args.push(...getClientLaunchArgs(DATA_DIR, PROFILE.id, process.platform));
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        // WorkBuddy 是 GUI 程序：windowsHide:true 会把 STARTUPINFO.wShowWindow 置为 SW_HIDE，
        // Electron 主窗口走 ShowWindow(SW_SHOWDEFAULT) 会继承该值，导致重启后主窗口隐藏启动、
        // 只剩托盘图标。与 win-launcher.js 的冷启动路径保持一致（那里的注释早已说明此坑）。
        windowsHide: false,
        env: childEnv,
      });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      if (!IS_WIN) return;
      // 窗口创建可能晚于 CDP/进程就绪，重复几次恢复，仍不影响重启流程本身。
      for (let attempt = 0; attempt < 5; attempt++) {
        await sleep(1000);
        await restoreWorkBuddyWindow(child.pid);
      }
      return;
    }
    const workDaddy = findWorkDaddyApp();
    if (workDaddy) {
      log(`[logout] 正在打开 WorkDaddy (${workDaddy})，由其 launcher 重启 WorkBuddy`);
      const child = spawn('open', [workDaddy], { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      return;
    }
    if (!fs.existsSync(WORKBUDDY_BINARY)) {
      throw new Error(`未找到 WorkBuddy 可执行文件: ${WORKBUDDY_BINARY}`);
    }
    log(`[logout] 未找到 WorkDaddy.app，直接重新启动 WorkBuddy（带 CDP 端口 ${port}）`);
    const child = spawn(WORKBUDDY_BINARY, [`--remote-debugging-port=${port}`, ...(PROFILE.nativeDebugPort ? [`--inspect=127.0.0.1:${PROFILE.nativeDebugPort}`] : [])], {
      detached: true,
      stdio: 'ignore',
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  })();
}

/**
 * 通过 CDP 在 WorkBuddy 渲染进程里查找/点击元素（trusted 事件，可靠触发应用业务）
 *
 * 策略：先 Runtime.evaluate 找元素 + 获取视口坐标（必要时 scrollIntoView），
 * 再用 Input.dispatchMouseEvent 发送真实鼠标事件，绕过业务代码对 event.isTrusted 的检查。
 */
async function clickByText(text, { tag = null, exact = false } = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接');
  const escaped = String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const tags = tag ? `self::${tag}` : "self::button or self::a or @role='button'";
  const contains = exact ? 'text()' : 'normalize-space(.)';
  const cmp = exact ? '=' : 'contains';
  // 精确匹配：限定为 button/a/role=button；尺寸合理（按钮不会全屏）；文字短
  const expr = `(function(){
    try {
      var xpath = "//*[" + ${JSON.stringify(tags)} + "][" + ${JSON.stringify(cmp)} + "(" + ${JSON.stringify(contains)} + ", '" + ${JSON.stringify(escaped)} + "')]";
      var r = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (var i = 0; i < r.snapshotLength; i++) {
        var el = r.snapshotItem(i);
        var cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        var b = el.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) continue;
        if (b.width > 400 || b.height > 200) continue; // 全屏容器忽略
        var txt = (el.textContent || '').trim();
        if (txt.length > 40) continue; // 按钮文字一般 < 40 字
        try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch(_) {}
        var b2 = el.getBoundingClientRect();
        return {
          x: b2.x + b2.width / 2,
          y: b2.y + b2.height / 2,
          w: b2.width,
          h: b2.height,
          tag: el.tagName,
          text: txt,
          xpath: xpath,
        };
      }
      return null;
    } catch (e) { return { error: String(e) }; }
  })()`;
  const r = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true });
  const found = r.result && r.result.value;
  if (!found) throw new Error('未找到元素');
  if (found.error) throw new Error('查找异常: ' + found.error);
  // 记录点击前的页面焦点、视口和目标坐标；不改变点击行为。
  await cdpFocusDiagnostics('clickByText:before-mouse', { text: String(text), tag, exact, found });
  // 用 Input 事件模拟真实鼠标点击（trusted）
  await cdpMouseClick('clickByText:' + String(text), found.x, found.y, { tag, exact, found });
  return found;
}

async function findByText(text, { tag = null, exact = false } = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接');
  const escaped = String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const tags = tag ? `self::${tag}` : "self::button or self::a or @role='button'";
  const contains = exact ? 'text()' : 'normalize-space(.)';
  const cmp = exact ? '=' : 'contains';
  const expr = `(function(){
    try {
      var xpath = "//*[" + ${JSON.stringify(tags)} + "][" + ${JSON.stringify(cmp)} + "(" + ${JSON.stringify(contains)} + ", '" + ${JSON.stringify(escaped)} + "')]";
      var r = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      var out = [];
      for (var i = 0; i < r.snapshotLength; i++) {
        var el = r.snapshotItem(i);
        var cs = getComputedStyle(el);
        var b = el.getBoundingClientRect();
        if (b.width > 400 || b.height > 200) continue;
        var txt = (el.textContent || '').trim();
        if (txt.length > 40) continue;
        out.push({ tag: el.tagName, text: txt.slice(0,40), visible: cs.visibility!=='hidden'&&cs.display!=='none', w: Math.round(b.width), h: Math.round(b.height), x: Math.round(b.x), y: Math.round(b.y) });
      }
      return { xpath: xpath, count: out.length, items: out };
    } catch (e) { return { error: String(e) }; }
  })()`;
  const r = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true });
  return r.result && r.result.value;
}

/* ================= 自动领取积分（轮询点击"立即领取"） ================= */

const CLAIM_TEXTS = (process.env.WBSWITCH_CLAIM_TEXT || '立即领取,今日可领').split(',').map((s) => s.trim()).filter(Boolean);
// 每次切换后轮询总时长（毫秒）。默认 1 秒：100ms 轮询一次，找到"立即领取"即结束。
const CLAIM_MAX_MS = parseInt(process.env.WBSWITCH_CLAIM_MAX_MS || '1000', 10);
const CLAIM_INTERVAL_MS = parseInt(process.env.WBSWITCH_CLAIM_INTERVAL_MS || '100', 10);

// 临时调试日志：把领取查找过程写到 /tmp，方便排查"明明有按钮却识别不到"
function claimDebugFile() {
  return path.join(os.tmpdir(), `wbswitch-claim-${Date.now()}-${process.pid}.log`);
}
function claimLog(file, line) {
  try {
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`);
  } catch (_) {}
}

let batchState = { running: false, total: 0, done: 0, startedAt: 0, last: null };

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 等待页面加载完成（reload 后调用），超时返回 false */
async function waitPageLoaded(timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await cdpSend('Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true,
      });
      if (r.result && r.result.value === 'complete') return true;
    } catch (_) {
      /* 页面正在导航，忽略 */
    }
    await sleep(200);
  }
  return false;
}

/** 找出页面上所有匹配文字、可见、尺寸合理的可点击元素中心坐标。
 *  兼容：shadow DOM、同域 iframe、aria-label/title、React/Vue 事件绑定。
 */
/* ================= 积分自动领取（直接调接口，带每日缓存） ================= */

const CHECKIN_CACHE_FILE = path.join(DATA_DIR, 'checkin-cache.json');
const CHECKIN_REQUEST_TIMEOUT_MS = 12000;
// 声明式自动化任务：任务 JSON 只保存步骤，不保存账号 Token；运行时按账号上下文
// 读取受管备份并把凭据限制在一次 HTTP 请求内。第三方代码执行不在此模块范围内。
const growthStreakCache = createGrowthStreakCache(async (uid) => {
  const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
  const auth = raw && raw.auth || {};
  return fetchGrowthStreak(wdCompatAuthToken(auth), { apiHost: PROFILE.apiHost });
});
const dailyProgressCache = createDailyProgressCache(async (uid) => {
  const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
  const auth = raw && raw.auth || {};
  const token = wdCompatAuthToken(auth);
  if (!token) throw new Error('备份中无 accessToken');
  return fetchDailyProgress(token, { apiHost: PROFILE.apiHost });
});
const automationRuns = new Map();
let completionReportRunning = false;
const automationStateFile = () => path.join(DATA_DIR, 'automation-state.json');
function readAutomationState() {
  try { const value = JSON.parse(fs.readFileSync(automationStateFile(), 'utf8')); return value && typeof value === 'object' ? value : {}; } catch (_) { return {}; }
}
function writeAutomationState(value) {
  const file = automationStateFile();
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value || {}, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
async function automationAccountStatus(account, fields) {
  const target = account || currentAccount();
  if (!target || !target.uid) throw new Error('没有可用账号');
  const file = accountBackupFile(target.uid);
  if (!fs.existsSync(file)) throw new Error('账号备份不存在');
  const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
  const auth = raw && raw.auth && typeof raw.auth === 'object' ? raw.auth : {};
  const result = { uid: target.uid, isPrimary: primaryAccountStore.get() === target.uid, checkin: {}, activity: {}, credits: {} };
  const wanted = Array.isArray(fields) && fields.length ? fields : ['checkin.today', 'activity.today'];
  if (wanted.includes('checkin.today')) {
    const today = todayStr();
    let mark = null;
    try { mark = await CREDIT_USAGE_STORE.getDailyCheckin(target.uid, today); } catch (_) {}
    const cache = loadCheckinCache();
    const hit = mark || cache[target.uid];
    result.checkin = { today: !!(hit && hit.date === today && hit.ok && (hit.verified === true || classifyCheckinResult({ httpOk: true, code: hit.code, message: hit.message }).ok)), verified: !!(hit && hit.date === today && hit.verified === true), source: mark ? 'sqlite' : 'cache' };
  }
  if (wanted.includes('activity.today')) {
    const token = wdCompatAuthToken(auth);
    if (!token) throw new Error('备份中无 accessToken');
    result.activity = Object.assign({ source: 'server' }, await fetchGrowthTodayActive(token, { apiHost: PROFILE.apiHost }));
  }
  if (wanted.includes('activity.streak')) {
    const streak = await growthStreakCache.get(target.uid);
    result.activity.streak = { days: Number.isFinite(streak && streak.days) ? streak.days : null, status: streak && streak.status || 'unavailable' };
  }
  if (wanted.includes('credits')) {
    const token = wdCompatAuthToken(auth);
    if (!token) throw new Error('备份中无 accessToken');
    const credits = await fetchCredits(token, raw.account || {});
    result.credits = { total: credits.credits, unlimited: !!credits.unlimited, cycleResetTime: credits.cycleResetTime || null };
  }
  return result;
}
function automationDeepLocatorExpression(locator) {
  if (Array.isArray(locator)) return `(function(){var candidates=[${locator.map(automationDeepLocatorExpression).join(',')}].filter(Boolean);return candidates.find(function(el){var r=el.getBoundingClientRect();var cs=el.ownerDocument.defaultView.getComputedStyle(el);return r.width>0&&r.height>0&&cs.display!=='none'&&cs.visibility!=='hidden'})||candidates[0]||null})()`;
  const l = locator && typeof locator === 'object' ? locator : {};
  const kind = JSON.stringify(String(l.kind || 'css'));
  const value = JSON.stringify(String(l.value || ''));
  return `(function(){
    var kind=${kind};var value=${value};var preferVisible=${l.visible === true};var roots=[document];var seen=new Set(roots);
    for(var ri=0;ri<roots.length&&ri<200;ri++){
      var root=roots[ri];var elements=[];try{elements=Array.from(root.querySelectorAll('*'))}catch(_){}
      for(var ei=0;ei<elements.length;ei++){
        var element=elements[ei];
        if(element.shadowRoot&&!seen.has(element.shadowRoot)){seen.add(element.shadowRoot);roots.push(element.shadowRoot)}
        if(element.tagName==='IFRAME'){try{var frameDocument=element.contentDocument;if(frameDocument&&!seen.has(frameDocument)){seen.add(frameDocument);roots.push(frameDocument)}}catch(_){}}
      }
    }
    function first(selector){var fallback=null;for(var i=0;i<roots.length;i++){try{
      if(!preferVisible){var found=roots[i].querySelector(selector);if(found)return found;continue}
      var matches=roots[i].querySelectorAll(selector);
      for(var j=0;j<matches.length;j++){var el=matches[j];if(!fallback)fallback=el;var r=el.getBoundingClientRect();var cs=getComputedStyle(el);if(r.width>0&&r.height>0&&cs.display!=='none'&&cs.visibility!=='hidden')return el}
    }catch(_){}}return fallback}
    function choose(matches){if(!preferVisible)return matches[0]||null;return matches.find(function(el){var r=el.getBoundingClientRect();var cs=el.ownerDocument.defaultView.getComputedStyle(el);return r.width>0&&r.height>0&&cs.display!=='none'&&cs.visibility!=='hidden'})||matches[0]||null}
    function firstByAttribute(name){var matches=[];for(var i=0;i<roots.length;i++){var all=[];try{all=roots[i].querySelectorAll('['+name+']')}catch(_){}for(var j=0;j<all.length;j++){if((all[j].getAttribute(name)||'')===value)matches.push(all[j])}}return choose(matches)}
    if(kind==='xpath'){var matches=[];for(var xi=0;xi<roots.length;xi++){try{var doc=roots[xi].ownerDocument||roots[xi];var match=doc.evaluate(value,roots[xi],null,7,null);for(var xj=0;xj<match.snapshotLength;xj++)matches.push(match.snapshotItem(xj))}catch(_){}}return choose(matches)}
    if(kind==='text'){var matches=[];for(var ti=0;ti<roots.length;ti++){var candidates=[];try{candidates=roots[ti].querySelectorAll('button,a,[role="button"],input,textarea,[contenteditable="true"]')}catch(_){}for(var ci=0;ci<candidates.length;ci++){var text=(candidates[ci].innerText||candidates[ci].textContent||candidates[ci].value||'').trim();if(text.includes(value))matches.push(candidates[ci])}}return choose(matches)}
    if(kind==='ariaLabel')return firstByAttribute('aria-label');
    if(kind==='placeholder')return firstByAttribute('placeholder');
    if(kind==='role')return firstByAttribute('role');
    if(kind==='attribute')return first('['+value+']');
    return first(value);
  })()`;
}
async function automationDomAction(op, locator, detail) {
  const assertActive = () => { if (detail && detail.isCancelled && detail.isCancelled()) throw new Error('任务已停止'); };
  assertActive();
  if (!cdp.connected) throw new Error('CDP 未连接');
  const expr = automationDeepLocatorExpression(locator);
  const attribute = JSON.stringify(String(detail && (detail.attribute || detail.until && detail.until.attribute) || ''));
  const inspect = `(function(){var el=${expr};if(!el)return null;var r=el.getBoundingClientRect();var cs=getComputedStyle(el);var blocked=false;
    if(${op === 'dom.click' || op === 'dom.wait'}){var root=el.getRootNode();var hit=root.elementFromPoint(r.x+r.width/2,r.y+r.height/2);blocked=!hit||!(hit===el||el.contains(hit))||el.disabled===true||el.getAttribute('aria-disabled')==='true';}
    return {inFrame:el.ownerDocument!==document,editable:el.isContentEditable||/^(INPUT|TEXTAREA)$/.test(el.tagName),x:r.x,y:r.y,w:r.width,h:r.height,blocked:blocked,visible:cs.display!=='none'&&cs.visibility!=='hidden'&&r.width>0&&r.height>0,text:(el.innerText||el.textContent||el.value||'').trim().slice(0,100000),value:el.value||'',attribute:el.getAttribute(${attribute})}})()`;
  const read = async () => {
    assertActive();
    const r = await cdpSend('Runtime.evaluate', { expression: inspect, returnByValue: true });
    assertActive();
    if (r && r.exceptionDetails) throw new Error('DOM locator evaluation failed: ' + String(r.exceptionDetails.text || 'unknown error'));
    return r && r.result && r.result.value;
  };
  if (op === 'dom.wait' && detail && detail.until) {
    const timeout = Math.min(300000, Math.max(100, Number(detail.timeoutMs) || 10000)); const started = Date.now();
    while (Date.now() - started < timeout) {
      const item = await read();
      // 关闭后节点通常直接移除；不存在同样满足 hidden，不能一直等到超时。
      const until = detail.until;
      const matched = until.state === 'hidden' ? !item || !item.visible : until.state === 'attached' ? !!item : until.state === 'detached' ? !item : !!item && item.visible &&
        (until.state !== 'clickable' || !item.blocked) && (until.text == null || item.text.includes(String(until.text))) && (until.attribute == null || item.attribute === String(until.value == null ? '' : until.value));
      if (matched) return item || { visible: false };
      await cancellableWait(100, detail.isCancelled);
    }
    throw new Error('等待页面元素超时');
  }
  if (op === 'dom.wait') { await new Promise((resolve) => setTimeout(resolve, Math.min(300000, Math.max(0, Number(detail && detail.seconds) * 1000 || 0)))); return { ok: true }; }
  const found = await read();
  if (!found) throw new Error('未找到页面元素');
  if (op === 'dom.find') return found;
  if (op === 'dom.readText') return found.text;
  if (op === 'dom.readAttribute') return found.attribute;
  if (found.inFrame) throw new Error('暂不支持 iframe 内的输入或点击，请使用主页面定位器');
  if (op === 'dom.clear' && !found.editable) throw new Error('目标不是可编辑输入框');
  if (!found.visible) throw new Error('页面元素不可见');
  if (op === 'dom.click') {
    assertActive();
    if (found.blocked) throw new Error('页面元素被遮挡或禁用，稍后重试');
    const x = found.x + found.w / 2; const y = found.y + found.h / 2;
    const locators = Array.isArray(locator) ? locator : [locator];
    const locatorLabel = locators.map((item) => item && item.value || '').filter(Boolean).join(' | ');
    await cdpMouseClick('dom.click:' + locatorLabel, x, y, { op, found }, { skipMove: locators.some((item) => item && item.visible === true) });
    return found;
  }
  const focus = `(function(){var el=${expr};if(!el)return false;el.focus();return true})()`;
  const focused = await cdpSend('Runtime.evaluate', { expression: focus, returnByValue: true });
  assertActive();
  if (!(focused && focused.result && focused.result.value)) throw new Error('无法聚焦页面元素');
  if (op === 'dom.clear') {
    // Chromium editing commands support input, textarea and rich contenteditable,
    // without synthesizing macOS menu shortcuts (the historical About-window bug).
    await cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', commands: ['selectAll'] });
    assertActive();
    await cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace' });
    await cdpSend('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace' });
    const empty = await read();
    if (empty && (empty.value || empty.text)) throw new Error('输入框未确认清空');
  }
  if (op === 'dom.type') await cdpSend('Input.insertText', { text: String(detail && detail.text || '') });
  if (op === 'dom.press') { const key = String(detail && detail.key || 'Enter'); await cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key }); await cdpSend('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key }); }
  return { ok: true };
}
async function automationHttpRequest(request, account) {
  const url = new URL(String(request.url || ''));
  if (!/^https?:$/.test(url.protocol)) throw new Error('HTTP URL 仅支持 http(s)');
  if (request.query && typeof request.query === 'object') Object.keys(request.query).forEach((key) => url.searchParams.set(key, String(request.query[key])));
  const headers = {};
  if (request.headers && typeof request.headers === 'object') Object.keys(request.headers).slice(0, 40).forEach((key) => { if (!/^(authorization|cookie|proxy-authorization)$/i.test(key)) headers[key] = String(request.headers[key]).slice(0, 2000); });
  if (account && account.uid) {
    assertAccountRequestUrl(url, PROFILE.apiHost);
    const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(account.uid), 'utf8'))); const auth = raw && raw.auth && typeof raw.auth === 'object' ? raw.auth : {}; // [wd-compat]
    const token = wdCompatAuthToken(auth); if (!token) throw new Error('账号凭据暂不可用'); headers.authorization = 'Bearer ' + token;
  }
  if (request.isCancelled && request.isCancelled()) throw new Error('任务已停止');
  if (request.body && typeof request.body === 'object' && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), Math.min(60000, Math.max(500, Number(request.timeoutMs) || 15000)));
  const cancelTimer = setInterval(() => { if (request.isCancelled && request.isCancelled()) controller.abort(); }, 100);
  try {
    const response = await fetch(url, { method: request.method || 'GET', headers, body: request.body == null ? undefined : (typeof request.body === 'string' ? request.body : JSON.stringify(request.body)), signal: controller.signal, redirect: 'manual' });
    let text = ''; const chunks = []; let size = 0;
    if (response.body) { const reader = response.body.getReader(); try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 1024 * 1024) { await reader.cancel(); throw new Error('HTTP 响应超过 1 MiB'); } chunks.push(Buffer.from(part.value)); } } finally { reader.releaseLock(); } text = Buffer.concat(chunks).toString('utf8'); }
    let jsonBody = null; try { jsonBody = text ? JSON.parse(text) : null; } catch (_) {}
    return { ok: response.ok, status: response.status, headers: { 'content-type': response.headers.get('content-type') || '' }, text, json: jsonBody };
  } catch (e) { if (request.isCancelled && request.isCancelled()) throw new Error('任务已停止'); if (e && e.name === 'AbortError') throw new Error('HTTP 请求超时'); throw new Error(e && e.message === 'HTTP 响应超过 1 MiB' ? e.message : 'HTTP 请求失败'); } finally { clearTimeout(timer); clearInterval(cancelTimer); }
}
function automationPublicRun(run) { return { id: run.id, taskId: run.taskId, status: run.status, phase: run.phase || 'executing', sync: run.sync || null, stopRequested: !!run.stopRequested, startedAt: run.startedAt, finishedAt: run.finishedAt || 0, error: run.error || '', logs: run.logs, result: run.result || null }; }

// 自动化运行前收拢 WorkDaddy 面板「窗口」，避免其 contenteditable/悬浮层与 WorkBuddy 原生
// composer 抢焦点或遮挡，导致任务把提示词键入到 WorkDaddy 面板输入框 / 点不到官方发送按钮
// （用户实测：面板开着任务发不出去，关了才行）。
// 实现：不注入 <style> 硬改 display（老板 09-07：旧法会连 FAB 一起藏 / 破坏面板 DOM 状态），
// 而是 dispatch 事件让 inject 走「点关闭按钮」同一条 setOpen(false) —— 等价于点一次面板关闭。
// 运行结束若运行前面板本是展开的，再走「点机器人按钮」同一条 setOpen(true) 恢复。全程可逆。
function automationPanelSetInputActive(active) {
  automationInputActive = !!active;
  if (!cdp.connected) return active ? Promise.reject(new Error('CDP 未连接')) : Promise.resolve();
  return cdpSend('Runtime.evaluate', {
    expression: `window.__wbsAutomationInputActive=${!!active};${active ? "window.dispatchEvent(new CustomEvent('workdaddy:panel-open',{detail:{open:false,automation:true}}));" : ''}`,
    returnByValue: false,
  }).then((result) => {
    if (result && result.exceptionDetails) throw new Error('无法关闭面板，请重试');
  });
}

function automationPanelSetOpen(open) {
  if (!cdp.connected) return Promise.resolve(false);
  return cdpSend('Runtime.evaluate', {
    expression: `window.dispatchEvent(new CustomEvent('workdaddy:panel-open',{detail:{open:${!!open},automation:true}}))`,
    returnByValue: false,
  }).then(() => true).catch(() => false);
}
// 读当前面板是否展开（.wbs-panel 是否带 .show，且视觉可见）
function automationPanelIsOpen() {
  if (!cdp.connected) return Promise.resolve(false);
  return cdpSend('Runtime.evaluate', {
    expression: `(function(){try{var p=document.querySelector('.wbs-root .wbs-panel');if(!p)return false;var r=p.getBoundingClientRect();return p.classList.contains('show')&&r.width>0&&r.height>0;}catch(e){return false}})()`,
    returnByValue: true,
  }).then((r) => !!(r && r.result && r.result.value)).catch(() => false);
}
// 清理历史遗留的「运行期间隐藏面板」临时 <style>（1.1.73 及更早版本用过 wbs-auto-hide-ui；
// daemon 重启/运行中断可能残留，页面会一直面板不可见）。无 tag 时是 no-op，不影响面板开合状态。
function automationClearStaleHideTag() {
  if (!cdp.connected) return Promise.resolve();
  return cdpSend('Runtime.evaluate', {
    expression: `(function(){var h=document.getElementById('wbs-auto-hide-ui');if(h){h.remove();return true}return false})()`,
    returnByValue: false,
  }).catch(() => {});
}

/** CDP 探测当前会话「最后一条完整 assistant 回复」：
 *  用不可见完成标记（结尾零宽字符 / [wbs-reply-done] 行）判定回复是否真正结束，
 *  不再依赖 5.5.3 已删除的 .cb-assistant-message。消息列表容器取 5.5.3 的
 *  .cr-message-list / .cr-conversation-timeline，assistant 块过滤 loading。
 *  返回值 { lastText, lastDone, rowCount } */
function automationMarkerProbeExpression() {
  return '(function(){try{' +
    'function visible(e){if(!e)return false;var r=e.getBoundingClientRect();return r.width>0&&r.height>0}' +
    'function hasMarker(t){if(!t)return false;var ts=t.replace(/[ \\t\\r\\n\\f\\v\\u00A0]+$/,\'\');if(!ts)return false;' +
      'if(ts.slice(-3)===\'\\u200B\\u200B\\u2060\')return true;' +
      'if(/[\\u200B\\u200C\\u200D\\u2060\\uFEFF]$/.test(ts))return true;' +
      'if(/(^|\\n)\\s*\\[wbs-reply-done\\]:/im.test(ts))return true;return false}' +
    'var list=document.querySelector(\'.cr-message-list,.cr-conversation-timeline,.conversation-timeline\')||document;' +
    'var rows=[];try{rows=Array.from(list.querySelectorAll(\'[class*="assistant-message"],[class*="_assistantMessage_"]\')).filter(visible)}catch(e){}' +
    'var last=null;for(var i=rows.length-1;i>=0;i--){var c=typeof rows[i].className===\'string\'?rows[i].className:\'\';if(/loading/i.test(c))continue;' +
      'var t=\'\';try{t=(rows[i].innerText||rows[i].textContent||\'\').replace(/[\\s\\u00A0]+$/,\'\')}catch(e){continue}if(!t)continue;last={text:t};break}' +
    'return {lastText:last?last.text:\'\',lastDone:last?hasMarker(last.text):false,rowCount:rows.length}' +
  '}catch(e){return {err:String(e&&e.message||e)}}})()';
}

async function automationNotifyToast(detail) {
  if (!cdp.connected) throw new Error('WorkBuddy 未连接，无法显示通知');
  const response = await cdpSend('Runtime.evaluate', {
    expression: `typeof window.__wbsNotifyToast === 'function' ? window.__wbsNotifyToast(${JSON.stringify(detail)}) : null`,
    returnByValue: true,
  });
  if (response.exceptionDetails || !response.result || !response.result.value || !response.result.value.ok) throw new Error('WorkBuddy 通知组件未就绪');
  return response.result.value;
}
let accountSwitchInProgress = false;
const ACCOUNT_SYNC_FAILURE_TTL_MS = 30 * 60 * 1000;
const accountSyncFailures = new Map();
function getAccountSyncFailure(uid) {
  const key = String(uid || '');
  const entry = accountSyncFailures.get(key);
  if (!entry) return null;
  if (Date.now() - Number(entry.at || 0) > ACCOUNT_SYNC_FAILURE_TTL_MS) {
    accountSyncFailures.delete(key);
    return null;
  }
  return entry;
}
function isIgnorableAutomationSyncFailure(job) {
  if (!job || job.status === 'done' || !Array.isArray(job.details) || !job.details.length) return false;
  const failed = job.details.filter(item => item && item.status === 'failed');
  return failed.length > 0 && failed.every(item => ['会话消息文件没有消息，未同步', '会话消息文件为空，未同步'].includes(item.error));
}
async function assertSessionSyncIdle(sessionIds = []) {
  if (PROFILE.kind === 'codebuddy') {
    const sessions=(await codeBuddyNative.sessionItems()).map(item=>JSON.parse(item.value));
    if(sessions.some(s=>(!sessionIds.length || sessionIds.includes(s.conversationId)) && ['Working','Planning'].includes(s.status))) throw new Error('当前账号有会话仍在运行，请等待完成或停止后再同步');
    return;
  }
  if (PROFILE.kind !== 'workbuddy') return;
  if (!cdp.connected) throw new Error('无法确认会话状态，请连接 WorkBuddy 后重试');
  const ids = Array.isArray(sessionIds) ? sessionIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
  const expression = ids.length
    ? "typeof window.__wbsSessionsBusy === 'function' ? window.__wbsSessionsBusy(" + JSON.stringify(ids) + ") : (typeof window.__wbsAnySessionBusy === 'function' ? window.__wbsAnySessionBusy() : null)"
    : "typeof window.__wbsAnySessionBusy === 'function' ? window.__wbsAnySessionBusy() : null";
  const result = await cdpSend('Runtime.evaluate', {
    expression,
    returnByValue: true,
  });
  const busy = result && result.result && result.result.value;
  if (result.exceptionDetails || typeof busy !== 'boolean') throw new Error('无法确认会话状态，请等待面板加载后重试');
  if (busy) throw new Error('当前账号有会话仍在运行，请等待完成或停止后再同步');
}

async function assertAccountSwitchIdle() {
  if (accountSwitchInProgress) throw new Error('账号正在切换，请稍后重试');
  if (autoCopyWorkerRunning || autoCopyQueue.length || sessionCopyLocks.size) throw new Error('会话同步尚未完成，请稍后切换账号');
  accountSwitchInProgress = true;
  return () => { accountSwitchInProgress = false; };
}

let automationAccountSwitchTail = Promise.resolve();
function assertAutoCopySucceeded(job) {
  if (job && !isIgnorableAutomationSyncFailure(job) && (job.status !== 'done' || job.processed !== job.total || job.failed || job.failedItems || job.partial || job.conflicts)) {
    throw new Error('会话同步未成功完成，已停止自动切换（同步任务 ' + job.id + '，状态 ' + job.status + '）');
  }
}

function recordAccountSyncResult(job) {
  if (!job || !job.targetUid) return;
  try {
    assertAutoCopySucceeded(job);
    accountSyncFailures.delete(job.targetUid);
  } catch (_) {
    // UI history expires after 30 minutes. Keep a compact failure barrier until
    // a subsequent successful synchronization proves this account is ready.
    accountSyncFailures.set(job.targetUid, {
      at: Date.now(),
      id: job.id, status: job.status, total: job.total, processed: job.processed,
      failed: job.failed, failedItems: job.failedItems, partial: job.partial, conflicts: job.conflicts,
    });
  }
}

function automationSwitchProgress(options, phase, job = null) {
  if (typeof options.onProgress !== 'function') return;
  options.onProgress({ phase, sync: job ? {
    jobId: job.id, status: job.status, processed: job.processed, total: job.total,
    failed: job.failed || 0, conflicts: job.conflicts || 0,
  } : null });
}

async function waitAutomationSyncJob(job, options) {
  // Completion includes worker cleanup. Keep the account lock while writes drain,
  // even after Stop; releasing it early would let restoration race file commits.
  let finished = false;
  job.completion.then(() => { finished = true; });
  while (!finished) {
    automationSwitchProgress(options, options.isCancelled && options.isCancelled() ? 'stopping-sync' : 'syncing-sessions', job);
    await sleep(200);
  }
  automationSwitchProgress(options, 'syncing-sessions', job);
  assertAutoCopySucceeded(job);
}

async function acquireAutomationAccountSwitch(options) {
  for (;;) {
    if (options.isCancelled && options.isCancelled()) throw new Error('任务已停止');
    const busy = accountSwitchInProgress || autoCopyWorkerRunning || autoCopyQueue.length || sessionCopyLocks.size;
    if (!busy) {
      // Check the latest inbound result, not just an empty queue. A failed job
      // must not silently become permission to switch once its worker stops.
      const uid = String((currentAccount() || {}).uid || '');
      assertAutoCopySucceeded(getAccountSyncFailure(uid));
      let latest = null;
      for (const job of autoCopyJobs.values()) if (job.targetUid === uid) latest = job;
      assertAutoCopySucceeded(latest);
      // No await between the idle check and claiming the synchronous switch lock.
      return assertAccountSwitchIdle();
    }
    const pending = Array.from(autoCopyJobs.values()).find(job => job.status === 'queued' || job.status === 'running');
    automationSwitchProgress(options, 'waiting-sync', pending);
    await sleep(200);
  }
}

function automationSwitchAccount(account, options = {}) {
  const target = account && typeof account === 'object' ? account : { uid: String(account || '').trim() };
  const run = automationAccountSwitchTail.then(async () => {
    const uid = String(target.uid || '').trim();
    if (!uid) throw new Error('账号切换缺少 uid');
    const releaseAccountSwitch = await acquireAutomationAccountSwitch(options);
    let releaseRendererReload = null;
    try {
      if (options.isCancelled && options.isCancelled()) throw new Error('任务已停止');
      const active = currentAccount();
      const sourceUid = String(active && active.uid || '');
      if (active && active.uid === uid) return { ok: true, uid, switched: false };
      automationSwitchProgress(options, options.restore ? 'restoring-account' : 'switching-account');
      releaseRendererReload = beginRendererReloadPriority();
      await preserveAccountSwitchTheme(uid);
      if (options.isCancelled && options.isCancelled()) throw new Error('任务已停止');
      await alignOfficialAutomationWatermark(sourceUid, uid);
      if (options.isCancelled && options.isCancelled()) throw new Error('任务已停止');
      const acct = await switchAccountForProfile(uid);
      let automationSync = { enabled: false, copied: 0, skipped: 0, total: 0 };
      let officialAutomationSync = { enabled: false, copied: 0, skipped: 0, total: 0 };
      if (!sourceUid && typeof automationSyncEnabled === 'function' && automationSyncEnabled()) {
        log('[automation-switch] 当前账号未识别，跳过定时任务与会话同步');
      }
      if (sourceUid && sourceUid !== uid && typeof automationSyncEnabled === 'function' && automationSyncEnabled()) {
        automationSync.enabled = true;
        try { Object.assign(automationSync, syncAccountAutomations(sourceUid, uid)); }
        catch (error) { automationSync.error = '定时任务同步失败'; log(`[automation-switch] 定时任务同步失败: ${error.message}`); }
        officialAutomationSync.enabled = true;
        try { Object.assign(officialAutomationSync, await syncOfficialAccountAutomations(sourceUid, uid)); }
        catch (error) { officialAutomationSync.error = '官方定时任务同步失败'; log(`[automation-switch] 官方定时任务同步失败: ${error.message}`); }
      }
      pendingAutomationAccountSwitch = { account: { uid: acct.uid, nickname: acct.nickname } };
      const mounted = await reloadWorkBuddyPage({ account: acct });
      // 页面未在超时内确认挂载时不能派发 pageReady：既会在空白页启动任务，又会用
      // 当前 navigationSerial 占住去重键，导致真实加载后的事件被忽略。这里保留
      // pendingAutomationAccountSwitch，交给后续真实 Page.loadEventFired 补发。
      if (mounted && pendingAutomationAccountSwitch) {
        const switchEvent = pendingAutomationAccountSwitch;
        pendingAutomationAccountSwitch = null;
        dispatchAutomationEvent('pageReady', { navigationSerial: mainFrameNavigationSerial, source: 'automation-account-switch', account: switchEvent.account });
      }
      const rules = sourceUid ? getAutoCopyRules(DATA_DIR, sourceUid) : {};
      let job = null;
      if (!sharedSessionPoolEnabled() && (rules.allSessions || (rules.sessionIds || []).length || (rules.workspaces || []).length)) {
        job = startAutoCopyJob(sourceUid, uid, [], { sourceName: active.nickname, targetName: acct.nickname });
      }
      // Sync yields to reload priority: release it before awaiting the job.
      releaseRendererReload();
      releaseRendererReload = null;
      if (job) await waitAutomationSyncJob(job, options);
      if (options.isCancelled && options.isCancelled()) throw new Error('任务已停止');
      return { ok: true, uid: acct.uid, nickname: acct.nickname, switched: true, syncJobId: job ? job.id : null, automationSync, officialAutomationSync,
        sharedPoolMigration: acct.sharedPoolMigration || null, sharedPoolMigrationError: acct.sharedPoolMigrationError || '' };
    } catch (error) {
      pendingAutomationAccountSwitch = null;
      throw error;
    } finally {
      if (releaseRendererReload) releaseRendererReload();
      releaseAccountSwitch();
      automationSwitchProgress(options, 'executing');
    }
  });
  automationAccountSwitchTail = run.catch(() => {});
  return run;
}
function automationNotificationNamespace(task, runId) {
  // Navigation-scoped popup cleanup is intentionally restartable. Its success
  // notices describe the popup, so a task-level namespace lets a repeated page
  // navigation update the existing toast instead of stacking another copy.
  return taskIsPassiveCleanup(task) ? 'automation-task:' + task.id : 'automation:' + runId;
}
function startAutomationRun(task, event = null) {
  if (event && (event.navigationSerial == null || event.pageSessionId == null)) event = { ...event, navigationSerial: event.navigationSerial == null ? mainFrameNavigationSerial : event.navigationSerial, pageSessionId: event.pageSessionId || cdpPageSessionId };
  if (automationRuns.size > 200) {
    for (const [key, value] of automationRuns) {
      if (value.status !== 'running') automationRuns.delete(key);
      if (automationRuns.size <= 160) break;
    }
  }
  const id = 'run_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
  const run = { id, taskId: task.id, status: 'running', startedAt: Date.now(), finishedAt: 0, error: '', logs: [], result: null, navigationSerial: event && event.navigationSerial, pageSessionId: event && event.pageSessionId };
  const isCancelled = () => run.stopRequested === true || run.status === 'cancelled' || run.superseded === true ||
    (task.trigger.restartOnNavigation && event && (event.navigationSerial !== mainFrameNavigationSerial || event.pageSessionId !== cdpPageSessionId));
  log('[automation-focus-diagnostics] automation:start ' + JSON.stringify({ runId: id, taskId: task.id, source: event && event.source || '', account: event && event.account || null, cdpTargetUrl: cdp.targetUrl, cdpTargetTitle: cdp.targetTitle }));
  const appendRunLog = (message) => {
    run.logs.push({ at: Date.now(), message: String(message || '').slice(0, 300) });
    // 单次运行最多保留 500 条日志，避免长任务内存和 /api/automations 响应无限增长。
    if (run.logs.length > 500) run.logs.splice(0, run.logs.length - 500);
  };
  automationRuns.set(id, run);
  run.wasPanelOpen = false;
  const requiresLease = taskNeedsPanelClosed(task) && !taskIsPassiveCleanup(task);
  run.phase = requiresLease ? 'queued' : 'executing';
  // 运行前若面板正展开，先「点一下关闭按钮」把它收起（走 inject 同一 setOpen，等价于点面板 ✕），
  // 避免面板 contenteditable/悬浮层干扰官方 composer 键入与发送（用户实测：面板开着发不出去）。
  // 结束时会按 wasPanelOpen 恢复。机器人按钮 .wbs-fab 始终保留可见。
  let releaseRenderer = () => {};
  const panelPrepare = (requiresLease ? acquireAutomationRenderer(isCancelled).then(release => { releaseRenderer = release; run.phase = 'executing'; return automationPanelIsOpen(); }) : Promise.resolve(false)).then((open) => {
    if (isCancelled()) return;
    run.wasPanelOpen = open;
    log('[automation-focus-diagnostics] automation:panel-state ' + JSON.stringify({ runId: id, open }));
    if (open) return automationPanelSetOpen(false).then((result) => {
      log('[automation-focus-diagnostics] automation:panel-close ' + JSON.stringify({ runId: id, result }));
      return result;
    });
    return undefined;
  });
  const scopedState = createTaskState(task.id, readAutomationState, writeAutomationState);
  const runScopedState = scopedState.get, setRunState = scopedState.set;
  const withInput = async (fn, restoring = false) => {
    const release = await acquireAutomationInput(restoring ? () => false : isCancelled);
    try {
      if (requiresLease) {
        if (await automationPanelIsOpen()) run.wasPanelOpen = true;
        await automationPanelSetInputActive(true);
      }
      return await fn();
    } finally {
      try { if (requiresLease) await automationPanelSetInputActive(false).catch(() => {}); }
      finally { release(); }
    }
  };
  let lastReceipt = null;
  const readSession = async (expectedReceipt = null) => {
    if (isCancelled()) throw new Error('任务已停止');
    const expected = expectedReceipt && typeof expectedReceipt === 'object'
      ? { userMessageId: String(expectedReceipt.userMessageId || ''), requestId: String(expectedReceipt.requestId || '') }
      : null;
    const probe = isCodeBuddyProfile() ? probeCodeBuddySessionReceipt : probeSessionReceipt;
    const response = await cdpSend('Runtime.evaluate', { expression: '(' + probe.toString() + ')(' + JSON.stringify(expected) + ')', returnByValue: true });
    return response && response.result && response.result.value || null;
  };
  const sessionAction = async (op, detail) => {
    if (isCancelled()) throw new Error('任务已停止');
    if (op === 'session.wait') {
      const receipt = detail.receipt || lastReceipt;
      if (!receipt || !receipt.userMessageId || !receipt.conversationId || !receipt.accountUid) throw new Error('需要本轮发送返回的会话回执');
      const accountLabel = receipt.accountNickname ? '账号「' + receipt.accountNickname + '」' : '账号';
      const end = Date.now() + Math.min(300000,Math.max(1000,Number(detail.timeoutMs)||120000));
      // 账号切换、页面重载和会话重挂载都会让渲染进程短暂读不到会话：空快照或
      // 短暂看到别的会话都属于过渡态。只有确定换了账号、回复失败，或过渡态持续
      // 超过宽限期才中断——否则一次瞬时读空就会让整个多账号任务失败。
      let driftedSince = 0;
      // CodeDaddy 没有 controller，完成判据是「停止按钮消失 + 助手正文非空」。
      // 首帧可能刚好落在两者交替的间隙，要求连续两次读到同一快照再认完成。
      const codeBuddyQuiescence = isCodeBuddyProfile();
      let stableKey = '';
      let stableHits = 0;
      while (Date.now() < end) {
        // 切换收尾阶段 currentAccount() 可能短暂解析不出账号，不能据此判定账号已变化。
        const active = currentAccount();
        if (active && active.uid && active.uid !== receipt.accountUid) throw new Error('账号已变化（' + (active.nickname || active.uid) + '），已停止等待');
        let snapshot = null;
        try { snapshot = await readSession(receipt); }
        catch (error) {
          // 页面重载会销毁执行上下文；等下一次注入完成后再读，不要把重载当成回复失败。
          const message = String(error && error.message || error);
          if (!/Execution context was destroyed|Cannot find (?:default execution context|context with specified id)|Promise was collected|Inspected target navigated or closed/i.test(message)) throw error;
        }
        const state = receiptState(receipt, snapshot);
        if (state.ok && codeBuddyQuiescence) {
          const key = String(snapshot.assistantId || '') + ':' + String(snapshot.textLength == null ? '' : snapshot.textLength);
          if (key !== stableKey) { stableKey = key; stableHits = 1; }
          else stableHits += 1;
          if (stableHits < 2) { await cancellableWait(400, isCancelled); continue; }
        }
        if (state.ok) {
          if (detail.contains) {
            const contains = String(detail.contains);
            const expression = isCodeBuddyProfile()
              ? `(function(){var els=document.querySelectorAll('#codebuddy-agents-container [data-discussion-message-type="assistant"]');var last=els[els.length-1];return !!last&&String(last.innerText||last.textContent||'').includes(${JSON.stringify(contains)});})()`
              : `(function(){var c=window.__wbsWorkBuddyCompat.findConversationControllers(document).find(c=>String(c.conversationId)===${JSON.stringify(receipt.conversationId)});if(!c)return false;var m=c.messageStore.getState().messages.find(m=>String(m.id||m.requestId||'')===${JSON.stringify(snapshot.assistantId)});return !!m&&JSON.stringify(m.content||[]).includes(${JSON.stringify(contains)});})()`;
            const response = await cdpSend('Runtime.evaluate', {expression, returnByValue:true});
            if (!(response && response.result && response.result.value)) throw new Error('回复已完成但不包含指定内容');
          }
          return {ok:true,conversationId:receipt.conversationId,requestId:receipt.requestId,assistantId:snapshot.assistantId};
        }
        if (state.reason === 'failed') throw new Error(state.message);
        if (state.reason === 'conversation-changed' || state.reason === 'other-request') {
          if (!driftedSince) driftedSince = Date.now();
          if (Date.now() - driftedSince > 6000) throw new Error(state.message);
        } else {
          driftedSince = 0;
        }
        await cancellableWait(250,isCancelled);
      }
      throw new Error(accountLabel + '的会话回复等待超时，未确认回复完成');
    }
    const accountUid = (currentAccount() || {}).uid;
    if (!accountUid) throw new Error('没有可用账号');
    let modelId = detail.model === undefined ? null : normalizeAutomationModelId(detail.model);
    // CodeDaddy 的 Agents composer 没有 WorkBuddy 的 cr-model-selector，无法在发送前
    // 校验并切换模型；跳过模型步骤继续发送，而不是让整个任务失败。
    if (modelId && isCodeBuddyProfile()) {
      appendRunLog('session:model:unsupported');
      modelId = null;
    }
    let ensuredSurface = null;
    if (op === 'session.create') ensuredSurface = await withInput(() => ensureAutomationNewTask({ guard: () => {
      if (isCancelled() || (currentAccount() || {}).uid !== accountUid) throw new Error('发送前账号或运行状态已变化');
    }, cwd: detail.cwd, workspace: detail.workspace }));
    // 指定工作目录时，落点已由 ensureAutomationNewTask 校验（不一致会在发送前抛错）；
    // 这里把页面真实显示的绑定名写进运行日志，便于事后追溯「这个会话到底落哪了」。
    if (op === 'session.create' && (detail.cwd || detail.workspace)) {
      const boundSurface = await readAutomationAgentSurface(false).catch(() => null);
      if (boundSurface && boundSurface.boundWorkspace) {
        appendRunLog('session:workspace:bound:' + String(boundSurface.boundWorkspace).slice(0, 60));
      }
    }
    let before = await readSession();
    // New Task has no conversation controller until WorkBuddy accepts the first
    // send. Keep the first controller it mounts as the send baseline; after that,
    // a conversation change is still treated as an external navigation.
    let sendBaseline = before;
    let sendSubmitted = false;
    if (op === 'session.send') {
      if (!detail.conversationId || !before || before.conversationId !== detail.conversationId) throw new Error('只能发送到已选中的指定会话');
      if (before.busy) throw new Error('目标会话正在运行');
      // The common sender checks the exact editor immediately before typing.
      // New Task surface discovery cannot identify a conversation composer.
    }
    let modelSelection = null;
    try {
      if (modelId) {
        modelSelection = await withInput(() => selectAutomationModelById(modelId,
          op === 'session.send' ? { conversationId: detail.conversationId } : { accountUid }));
        modelId = modelSelection.model;
        appendRunLog('session:model:confirmed');
        // Selecting a model on New Task may mount its provisional conversation
        // before any text is entered. Treat that renderer-owned transition as
        // the send baseline; later changes are still rejected by the guard.
        if (op === 'session.create') {
          before = await readSession();
          sendBaseline = before;
        }
      }
      if (isCancelled() || (currentAccount() || {}).uid !== accountUid) throw new Error('发送前账号或运行状态已变化');
      // CodeDaddy 的新建任务草稿已由 ensureCodeBuddyNewTask 落盘到暂存；输入框清空
      // 成功时仍要求空输入框，清空失败才允许发送链路整体替换（草稿已在暂存里）。
      const requireEmpty = !(ensuredSurface && ensuredSurface.draftPreserved && !ensuredSurface.composerCleared);
      await withInput(() => acSendPhrase(String(detail.message || ''), { requireEmpty, isCancelled, beforeSubmit: () => {
        sendSubmitted = true;
      }, guard: async () => {
        if (isCancelled() || (currentAccount() || {}).uid !== accountUid) throw new Error('账号或运行状态已变化，停止发送');
        const selected = await readSession();
        if (op === 'session.send') {
          if (!selected || selected.conversationId !== detail.conversationId) throw new Error('会话已变化，停止发送');
        } else if (selected) {
          if (!sendBaseline) sendBaseline = selected;
          else if (selected.conversationId !== sendBaseline.conversationId) {
            if (!sendSubmitted) throw new Error('会话已变化，停止发送');
            // WorkBuddy creates the real conversation immediately after the
            // official send click. Accept that one expected transition.
            sendBaseline = selected;
          }
        }
        // Before the official click, the selected model is a hard safety guard.
        // Once the click has happened, WorkBuddy may briefly unmount the New
        // Task controller while mounting the real conversation. The post-send
        // receipt loop below confirms that real controller with retries; do
        // not reject an already-submitted message during that transition.
        if (modelId && !sendSubmitted) await confirmAutomationModel(modelId, { displayName: modelSelection.displayName,
          ...(op === 'session.send'
            ? { conversationId: detail.conversationId }
            : (selected && selected.conversationId ? { conversationId: selected.conversationId, accountUid } : { accountUid })) });
      } }));
      // Do not retry an unconfirmed send: it may already have reached WorkBuddy.
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        if ((currentAccount() || {}).uid !== accountUid) throw new Error('发送后账号已变化，请检查会话；不会自动重发');
        const snapshot = await readSession();
        // CodeDaddy 发送后先渲染 optimistic-* 的临时消息 id，服务端回执到达才换成
        // 稳定 id；新会话的 id 也会晚一帧挂到 pane 上。用这种半成品 id 建回执会让
        // session.wait 误判「会话已有其他请求」，因此等标识稳定后再返回。
        if (snapshot && snapshot.userMessageId && isCodeBuddyProfile() &&
            (!snapshot.conversationId || /^optimistic-/.test(String(snapshot.userMessageId)))) {
          await cancellableWait(150, isCancelled);
          continue;
        }
        if (snapshot && snapshot.userMessageId && (!before || snapshot.conversationId !== before.conversationId || snapshot.userMessageId !== before.userMessageId)) {
          if (op === 'session.send' && snapshot.conversationId !== detail.conversationId) throw new Error('发送后会话发生变化，请检查发送结果');
          if (modelId && op === 'session.create') {
            let confirmed = false;
            for (let attempt = 0; attempt < 20 && !confirmed; attempt++) {
              try { await confirmAutomationModel(modelId, { conversationId: snapshot.conversationId }); confirmed = true; }
              catch (_) { await cancellableWait(150, isCancelled); }
            }
            if (!confirmed) throw new Error('消息已发送但新会话模型未确认，请检查 WorkBuddy；不会自动重发');
          }
          lastReceipt = {ok:true,accountUid,accountNickname:String((currentAccount() || {}).nickname || ''),conversationId:snapshot.conversationId,userMessageId:snapshot.userMessageId,requestId:snapshot.requestId,baselineAssistantId:before && before.conversationId===snapshot.conversationId ? before.assistantId : ''};
          if (modelId) lastReceipt.model = modelId;
          return lastReceipt;
        }
        await cancellableWait(100,isCancelled);
      }
      throw new Error('未确认会话发送回执，请检查 WorkBuddy；不会自动重发');
    } finally {
      if (op === 'session.create' && modelSelection && modelSelection.changed) {
        try {
          const surface = await readAutomationAgentSurface(false).catch(() => null);
          if (surface && surface.newTaskReady && (currentAccount() || {}).uid === accountUid) {
            await withInput(async () => {
              try {
                await confirmAutomationModel(modelId, { accountUid, displayName: modelSelection.displayName });
                await selectAutomationModelById(modelSelection.previousModel, { accountUid });
              } catch (_) { /* A changed surface or user selection must not be overwritten. */ }
            }, true);
          }
          const restored = await restoreAutomationNewTaskPreference(modelSelection);
          if (!restored.restored) appendRunLog('session:model:preference-restore-skipped');
        } catch (error) {
          appendRunLog('session:model:preference-restore-failed:' + String(error && error.message || error).slice(0, 120));
        }
      }
    }
  };
  // Compatibility aliases retain the historical New Task send behavior.
  const sessionSendCurrent = async message => sessionAction('session.create',{message});
  const sessionWaitReply = async detail => sessionAction('session.wait',{...detail,receipt:lastReceipt});
  const completionReport = async ({ timeoutMs }) => {
    if (PROFILE.id !== 'workbuddy-cn') throw new Error('主账号云端汇报目前仅支持 WorkBuddy 国内版');
    if (completionReportRunning) throw new Error('已有主账号完成汇报任务正在监听');
    completionReportRunning = true;
    try {
      const result = await runCompletionReport({ timeoutMs, currentAccount, primaryUid: () => primaryAccountStore.get(), isCancelled, log: appendRunLog,
        snapshot: async (uid) => {
          if (!cdp.connected) throw new Error('WorkBuddy 未连接，未发送汇报');
          const response = await cdpSend('Runtime.evaluate', { expression: '(' + probeAccountCompletion.toString() + ')(' + JSON.stringify(uid) + ')', awaitPromise: true, returnByValue: true });
          return response && response.result && response.result.value;
        },
        send: async (uid, message) => {
          if (isCancelled()) throw new Error('用户停止任务');
          const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
          const auth = raw.auth || {};
          const token = wdCompatAuthToken(auth);
          if (!token) throw new Error('主账号凭据不可用');
          try { return await activateGrowthAccount(token, { apiHost: PROFILE.apiHost, prompt: message, purpose: 'completion-report', timeoutMs: 60000 }); }
          catch (_) { throw new Error('云端汇报未确认成功，请检查主账号云端会话；不会自动重试，避免重复发送'); }
        },
      });
      appendRunLog(result.skipped ? result.reason : '已向主账号发送云端汇报会话');
      return result;
    } finally { completionReportRunning = false; }
  };
  const runNotifier = createAutomationNotifier(automationNotifyToast, automationNotificationNamespace(task, id));
  run.cleanupNotifications = runNotifier.cleanup;
  const publicAccounts = () => listAccounts(DATA_DIR).map(a => ({uid:a.uid,nickname:a.nickname,isPrimary:primaryAccountStore.get()===a.uid}));
  const publicCurrent = () => { const a = currentAccount(); return a ? {uid:a.uid,nickname:a.nickname,isPrimary:primaryAccountStore.get()===a.uid} : null; };
  const runDeps = { runId: id, sessionAction, primaryAccount: async () => publicAccounts().find(a=>a.isPrimary) || null, dismissToast: runNotifier.dismiss, completionReport, event, orderCheckinAccounts: (accounts) => accountCreditCache.order(accounts), listAccounts: async () => publicAccounts(), currentAccount: publicCurrent, accountSwitch: (account, detail) => withInput(() => automationSwitchAccount(account, {
    restore: !!(detail && detail.restore),
    isCancelled: detail && detail.restore ? () => false : isCancelled,
    onProgress: progress => {
      if (run.phase !== progress.phase || (run.sync && run.sync.jobId) !== (progress.sync && progress.sync.jobId)) appendRunLog('account:switch:' + progress.phase + (progress.sync ? ':' + progress.sync.jobId : ''));
      run.phase = progress.phase;
      run.sync = progress.sync;
    },
  }), !!(detail && detail.restore)), accountStatus: automationAccountStatus, accountCheckin: async (account) => {
    if (!account || !account.uid) throw new Error('没有可用账号');
    const result = await claimDailyForUid(account.uid);
    appendRunLog('account:checkin:' + (result.skipped ? 'skipped' : result.ok ? 'success' : 'failed'));
    notifyAccountsUpdated();
    return result;
  }, httpRequest: automationHttpRequest, domAction: (op, locator, detail) => ['dom.click','dom.type','dom.clear','dom.press'].includes(op) ? withInput(() => automationDomAction(op, locator, { ...detail, isCancelled })) : automationDomAction(op, locator, { ...detail, isCancelled }), sessionSendCurrent, sessionWaitReply, getState: runScopedState, setState: setRunState, isCancelled, notifyToast: async (level, message, detail) => { const result = await runNotifier.show(level, message, detail); appendRunLog('notify:toast:' + level); return result; }, notifySession: async () => { throw new Error('主账号会话通知尚未启用，请先验证 WorkBuddy 会话 API'); }, log: appendRunLog };
  // 等「收起面板」完成后才开始执行任务（executeTask 内部第一步就点新建任务/聚焦 composer，
  // 若面板还没收会抢焦点）。结束按 run.wasPanelOpen 恢复展开，若运行前本就收起则保持收起。
  run.completion = panelPrepare
    .then(() => executeTask(task, { ...runDeps, profileId: PROFILE.id }))
    .then(async (result) => { if (isCancelled()) throw new Error('任务已停止'); if (run.wasPanelOpen) await automationPanelSetOpen(true); if (run.status === 'running') { run.status = 'success'; run.result = result; run.finishedAt = Date.now(); } log('[automation-focus-diagnostics] automation:finish ' + JSON.stringify({ runId: id, status: run.status, error: run.error })); })
    .catch(async (error) => { if (run.wasPanelOpen && !run.superseded && (!task.trigger.restartOnNavigation || !event || event.navigationSerial === mainFrameNavigationSerial && event.pageSessionId === cdpPageSessionId)) await automationPanelSetOpen(true); run.status = isCancelled() ? 'cancelled' : 'failed'; run.error = run.superseded ? '页面已切换，重新检测新页面' : String(error && error.message || error); run.finishedAt = Date.now(); appendRunLog(run.error); log('[automation-focus-diagnostics] automation:finish ' + JSON.stringify({ runId: id, status: run.status, error: run.error })); })
    .finally(async () => {
      // Include cached/skipped results and refresh once after the whole run so an
      // earlier account snapshot cannot leave the open panel with stale badges.
      if (task.id === 'daily-account-checkin') notifyAccountsUpdated();
      try { await runNotifier.cleanup(); } finally { releaseRenderer(); resumeAutomationAfterNavigation(run); }
    });
  return run;
}

function resumeAutomationAfterNavigation(run) {
  const next = run.pendingEvent;
  run.pendingEvent = null;
  if (!next || next.navigationSerial !== mainFrameNavigationSerial || next.pageSessionId !== cdpPageSessionId) return;
  const task = (typeof readCurrentAutomations === 'function' ? readCurrentAutomations() : readAutomations(DATA_DIR)).find((item) => item.id === run.taskId && item.enabled && item.trigger.restartOnNavigation);
  if (task) startAutomationRun(task, next);
}

function todayStr(d) {
  d = d || new Date();
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}

function loadCheckinCache() {
  try {
    return JSON.parse(fs.readFileSync(CHECKIN_CACHE_FILE, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}
function saveCheckinCache(cache) {
  try {
    fs.writeFileSync(CHECKIN_CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch (e) {
    log('[checkin] 写入缓存失败: ' + e.message);
  }
}

// 刷新结果必须加密落盘；写入失败时暂存内存，下次先重试保存，避免再次轮换丢失凭据。
const backupAuthRuntimeCache = new Map();
const accountTokenRefreshes = new Map();
let accountTokenRefreshInFlight = null;
const TOKEN_REFRESH_STATE_FILE = path.join(DATA_DIR, 'token-refresh-state.json');
let tokenRefreshState = null;

function accountBackupSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (_) {
    return '';
  }
}

function loadTokenRefreshState() {
  if (tokenRefreshState) return tokenRefreshState;
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(TOKEN_REFRESH_STATE_FILE, 'utf8')); } catch (_) {}
  tokenRefreshState = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed
    : {};
  if (!tokenRefreshState.accounts || typeof tokenRefreshState.accounts !== 'object' || Array.isArray(tokenRefreshState.accounts)) {
    tokenRefreshState.accounts = {};
  }
  return tokenRefreshState;
}

function saveTokenRefreshState() {
  const tmp = `${TOKEN_REFRESH_STATE_FILE}.tmp.${process.pid}`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(loadTokenRefreshState(), null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, TOKEN_REFRESH_STATE_FILE);
    try { fs.chmodSync(TOKEN_REFRESH_STATE_FILE, 0o600); } catch (_) {}
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    log('[token-refresh] 写入每日刷新状态失败: ' + redactDiagnosticText(error && error.message || error, 300));
  }
}

function persistedTokenRefreshState(uid, signature) {
  const record = loadTokenRefreshState().accounts[String(uid || '')];
  // 旧版只有公开时间、没有对应的新凭据，不能据此跳过刷新或显示更晚的有效期。
  if (!record || record.signature !== signature || record.credentialsPersisted !== true) return null;
  return record;
}

function rememberTokenRefreshSuccess(uid, file, auth) {
  const signature = accountBackupSignature(file);
  if (!signature) return;
  const lastRefreshTime = normalizeTokenTimestamp(auth && auth.lastRefreshTime) || Date.now();
  loadTokenRefreshState().accounts[String(uid)] = {
    signature,
    credentialsPersisted: true,
    lastRefreshTime,
    expiresAt: normalizeTokenTimestamp(auth && auth.expiresAt),
    refreshExpiresAt: normalizeTokenTimestamp(auth && auth.refreshExpiresAt),
  };
  saveTokenRefreshState();
}

/**
 * 有效期必须来自实际持有的凭据，不能使用旧版仅保存的公开时间。
 */
function listAccountsWithRuntimeTokenCache() {
  return listAccounts(DATA_DIR).map((account) => {
    let file;
    try { file = accountBackupFile(account.uid); } catch (_) { return account; }
    const signature = accountBackupSignature(file);
    const cached = backupAuthRuntimeCache.get(account.uid);
    if (cached && cached.signature !== signature) {
      backupAuthRuntimeCache.delete(account.uid);
    }
    const persisted = persistedTokenRefreshState(account.uid, signature);
    const auth = cached && cached.signature === signature && cached.root && cached.root.auth
      ? cached.root.auth
      : persisted;
    if (!auth) return account;
    return Object.assign({}, account, {
      tokenExpiresAt: auth.expiresAt || null,
      refreshExpiresAt: auth.refreshExpiresAt || null,
      lastRefreshTime: auth.lastRefreshTime || null,
    });
  });
}

/** 刷新备份账号凭证：临期惰性刷新，或当天尚未成功刷新时执行保活。 */
async function refreshAccountBackupToken(uid, options = {}) {
  if (accountTokenRefreshes.has(uid)) return accountTokenRefreshes.get(uid);
  const task = performAccountTokenRefresh(uid, options).finally(() => {
    if (accountTokenRefreshes.get(uid) === task) accountTokenRefreshes.delete(uid);
  });
  accountTokenRefreshes.set(uid, task);
  return task;
}

function persistRefreshedAccount(uid, file, root, stored, sourceSignature, sourceText) {
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    if (accountBackupSignature(file) !== sourceSignature || fs.readFileSync(file, 'utf8') !== sourceText) {
      backupAuthRuntimeCache.delete(uid);
      return { root: null, refreshed: false, persisted: false, error: 'account-changed-during-refresh' };
    }
    const output = wdCompatContainsEncryptedFields(stored) ? wdCompatEncryptAuthJson(root, stored) : root;
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    // 不记录原始加密/文件异常，避免错误文本带出凭据或账号备份内容。
    log(`[token-refresh] 账号 ${uid} 刷新结果落盘失败，将重试保存`);
    return { root, refreshed: true, persisted: false, error: 'write-account-failed' };
  }
  backupAuthRuntimeCache.delete(uid);
  rememberTokenRefreshSuccess(uid, file, root.auth);
  return { root, refreshed: true, persisted: true };
}

async function performAccountTokenRefresh(uid, options) {
  let file;
  let root;
  let stored;
  let sourceText;
  let encryptedAtRest = false;
  let sourceSignature = '';
  try {
    file = accountBackupFile(uid);
    const stat = fs.statSync(file);
    sourceSignature = `${stat.mtimeMs}:${stat.size}`;
    sourceText = fs.readFileSync(file, 'utf8');
    stored = JSON.parse(sourceText);
    encryptedAtRest = wdCompatContainsEncryptedFields(stored);
    const cached = backupAuthRuntimeCache.get(uid);
    root = cached && cached.signature === sourceSignature
      ? cached.root
      : wdCompatDecryptAuthJson(JSON.parse(sourceText)); // 保留原信封作为写入模板。
    if (cached && cached.signature !== sourceSignature) backupAuthRuntimeCache.delete(uid);
    if (cached && cached.signature === sourceSignature && cached.pendingPersistence) {
      return persistRefreshedAccount(uid, file, root, stored, sourceSignature, sourceText);
    }
  } catch (_) {
    return { root: null, error: 'read-account-failed' };
  }
  const auth = root && root.auth && typeof root.auth === 'object' ? root.auth : null;
  if (!auth) return { root, skipped: true, reason: 'no-auth' };
  const now = Date.now();
  const persisted = persistedTokenRefreshState(uid, sourceSignature);
  const authLastRefreshTime = normalizeTokenTimestamp(auth.lastRefreshTime) || 0;
  const persistedLastRefreshTime = normalizeTokenTimestamp(persisted && persisted.lastRefreshTime) || 0;
  const lastRefreshTime = Math.max(authLastRefreshTime, persistedLastRefreshTime) || null;
  const lastRefreshDay = lastRefreshTime === null ? null : todayStr(new Date(lastRefreshTime));
  const dailyDue = options.dailyKeepalive === true &&
    (lastRefreshDay === null || lastRefreshDay !== todayStr(new Date(now)));
  if (options.dailyKeepalive === true && !dailyDue) return { root, skipped: true };
  if (options.force !== true && !dailyDue && !shouldRefreshAccessToken(auth, now)) return { root, skipped: true };

  if (encryptedAtRest) {
    try {
      // 在可能轮换 refresh token 的请求之前确认可以重新加密，不能刷新成功后才发现无法保存。
      wdCompatEncryptAuthJson(root, stored);
      if (typeof (auth.accessToken ?? auth.access_token) !== 'string' ||
          typeof (auth.refreshToken ?? auth.refresh_token) !== 'string') throw new Error('encrypted-credentials-unavailable');
    } catch (_) {
      return { root, refreshed: false, error: 'encrypt-account-unavailable' };
    }
  }
  const result = await refreshAuthToken(auth, { apiHost: PROFILE.apiHost, fetchImpl: globalThis.fetch, now });
  if (!result.ok) {
    log(`[token-refresh] 账号 ${uid} 刷新失败: ${redactDiagnosticText(result.error, 300)}`);
    return { root, refreshed: false, error: result.error };
  }
  const nextRoot = Object.assign({}, root, { auth: result.auth });
  backupAuthRuntimeCache.set(uid, { signature: sourceSignature, root: nextRoot, pendingPersistence: true });
  return persistRefreshedAccount(uid, file, nextRoot, stored, sourceSignature, sourceText);
}

/**
 * 打开账号面板时按日保活全部备份账号，避免只有切换到某个账号后它才获得一次刷新机会。
 * 刷新请求限并发，并复用进行中的批次，避免快速开关面板造成 refresh token 风暴。
 */
async function refreshAllAccountTokensOnPanelOpen() {
  if (accountTokenRefreshInFlight) return accountTokenRefreshInFlight;
  const task = (async () => {
    const accounts = listAccounts(DATA_DIR);
    const results = new Array(accounts.length);
    let next = 0;
    const worker = async () => {
      while (next < accounts.length) {
        const index = next++;
        const uid = accounts[index].uid;
        try {
          const result = await refreshAccountBackupToken(uid, { dailyKeepalive: true, force: true });
          results[index] = { refreshed: result.refreshed === true, skipped: result.skipped === true, failed: !!result.error };
        } catch (_) {
          results[index] = { refreshed: false, skipped: false, failed: true };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, accounts.length) }, worker));
    return {
      ok: true,
      total: results.length,
      refreshed: results.filter((item) => item && item.refreshed).length,
      skipped: results.filter((item) => item && item.skipped).length,
      failed: results.filter((item) => item && item.failed).length,
    };
  })();
  const wrapped = task.finally(() => {
    if (accountTokenRefreshInFlight === wrapped) accountTokenRefreshInFlight = null;
  });
  accountTokenRefreshInFlight = wrapped;
  return wrapped;
}

/**
 * 每日保活：不依赖用户打开面板，daemon 启动后与每 6 小时检查一次。
 * 每个账号每天最多真正刷新一次（dailyKeepalive 内部按 lastRefreshTime 去重），
 * 失败按 30 分钟→6 小时退避重试，避免 refresh token 过期导致需要重新扫码登录。
 */
let accountTokenKeepaliveState = { lastRunAt: 0, lastResult: null, failures: 0, nextRunAt: 0 };
let accountTokenKeepaliveRetryTimer = null;
function scheduleAccountTokenKeepaliveRetry(failures) {
  if (accountTokenKeepaliveRetryTimer) clearTimeout(accountTokenKeepaliveRetryTimer);
  const delay = Math.min(30 * 60 * 1000 * Math.pow(2, Math.max(0, failures - 1)), 6 * 3600 * 1000);
  accountTokenKeepaliveState.nextRunAt = Date.now() + delay;
  accountTokenKeepaliveRetryTimer = setTimeout(() => {
    accountTokenKeepaliveRetryTimer = null;
    runAccountTokenKeepalive('retry').catch(() => {});
  }, delay);
  accountTokenKeepaliveRetryTimer.unref && accountTokenKeepaliveRetryTimer.unref();
}
async function runAccountTokenKeepalive(reason) {
  if (PROFILE.capabilities.accounts === false) return null;
  try {
    const result = await refreshAllAccountTokensOnPanelOpen();
    const failures = Number(result.failed) || 0;
    accountTokenKeepaliveState = {
      lastRunAt: Date.now(),
      lastResult: { ...result, reason },
      failures: failures > 0 ? accountTokenKeepaliveState.failures + 1 : 0,
      nextRunAt: 0,
    };
    log(`[token-refresh] 每日保活(${reason}): total=${result.total} refreshed=${result.refreshed} skipped=${result.skipped} failed=${result.failed}`);
    if (failures > 0) scheduleAccountTokenKeepaliveRetry(accountTokenKeepaliveState.failures);
    return result;
  } catch (error) {
    accountTokenKeepaliveState = {
      lastRunAt: Date.now(),
      lastResult: { ok: false, reason, error: redactDiagnosticText(error && error.message || String(error), 300) },
      failures: accountTokenKeepaliveState.failures + 1,
      nextRunAt: 0,
    };
    log(`[token-refresh] 每日保活(${reason})失败: ${accountTokenKeepaliveState.lastResult.error}`);
    scheduleAccountTokenKeepaliveRetry(accountTokenKeepaliveState.failures);
    return null;
  }
}

/**
 * 用指定账号 accessToken 调用签到接口（多域名兜底）。
 * 只有明确 code=0，或 code=10001 且文案明确表示已签到/已领取，才视为成功。
 */
async function dailyCheckin(accessToken, account = {}) {
  const endpoints = checkinEndpointsForToken(accessToken, PROFILE);
  let lastErr = null;
  let first401 = null;
  for (const url of endpoints) {
    const origin = new URL(url).origin;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CHECKIN_REQUEST_TIMEOUT_MS);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json',
          'x-client-platform': 'web',
          origin: origin,
          referer: origin + '/profile/plans-usage',
          authorization: 'Bearer ' + accessToken,
          'x-user-id': String(account.uid || ''),
          'x-domain': String(account.domain || ''),
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
        },
        body: '{}',
        signal: controller.signal,
      });
      const text = await r.text();
      let o = {};
      try { o = JSON.parse(text); } catch (_) {}
      // 401 = token 过期/未授权：直接给友好文案，避免面板显示裸 "HTTP 401"
      const failMsg = r.status === 401 ? '登录身份过期' : 'HTTP ' + r.status;
      const message = o.msg || o.message || (r.ok ? 'ok' : failMsg);
      const classified = classifyCheckinResult({ httpOk: r.ok, code: o.code, message });
      const result = { ...classified, status: r.status, url };
      if (classified.ok) return result;
      if (r.status === 401) { if (!first401) first401 = result; lastErr = result.message; continue; }
      if ((r.status >= 400 && r.status < 500 && r.status !== 404) || (r.ok && r.status !== 404)) return result;
      lastErr = result.message;
    } catch (e) {
      lastErr = e.name === 'AbortError' ? '请求超时（' + (CHECKIN_REQUEST_TIMEOUT_MS / 1000) + ' 秒）' : e.message;
    } finally {
      clearTimeout(timeout);
    }
  }
  if (first401) return first401;
  return { ok: false, already: false, code: -1, message: lastErr || '未知错误', url: endpoints[0] || null };
}

/** 对单个账号签到（带每日缓存，幂等：今日已成功过则跳过） */
const checkinClaims = new Map();
// 签到记录、SQLite 与账号列表必须使用同一个规范账号 ID。官方 rawUid 只在
// meta.accountIdentities 中唯一对应一个账号时复用，避免 UI 按 uid 查不到记录。
function canonicalCheckinUid(uid) {
  const value = String(uid || '').trim();
  try {
    const identities = knownAccountIdentities(DATA_DIR);
    let rawUid = '';
    for (const [raw, aliases] of Object.entries(identities || {})) {
      if (Array.isArray(aliases) && aliases.map((item) => String(item || '').trim()).includes(value)) {
        rawUid = raw;
        break;
      }
    }
    return resolveCheckinIdentity({ uid: value, rawUid }, identities);
  } catch (_) {
    return value;
  }
}
function claimDailyForUid(uid) {
  if (!PROFILE.capabilities.accounts || PROFILE.capabilities.checkin === false) throw new Error('当前客户端不支持账号签到');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(uid || ''))) throw new Error('账号 ID 无效');
  const resolvedUid = canonicalCheckinUid(uid);
  if (checkinClaims.has(resolvedUid)) return checkinClaims.get(resolvedUid);
  const promise = performAccountCheckin(resolvedUid).finally(() => checkinClaims.delete(resolvedUid));
  checkinClaims.set(resolvedUid, promise);
  return promise;
}

async function performAccountCheckin(uid) {
  const today = todayStr();
  let dbHit = null;
  try { dbHit = await CREDIT_USAGE_STORE.getDailyCheckin(uid, today); } catch (e) {
    log('[checkin] 读取 SQLite 标记失败: ' + e.message);
  }
  if (dbHit && dbHit.date === today && dbHit.ok === true && dbHit.verified === true) {
    return { uid, skipped: true, ...dbHit };
  }
  const cache = loadCheckinCache();
  const hit = cache[uid];
  const cachedResult = hit && hit.date === today && hit.ok === true && hit.verified !== false
    ? classifyCheckinResult({ httpOk: true, code: hit.code, message: hit.message })
    : null;
  if (cachedResult && cachedResult.ok) {
    const migrated = { uid, skipped: true, date: today, ...cachedResult, at: Number(hit.at) || Date.now(), verified: true };
    try {
      await CREDIT_USAGE_STORE.saveDailyCheckin({ uid, date: today, checkedAt: migrated.at, code: migrated.code, message: migrated.message, httpOk: true });
    } catch (e) {
      log('[checkin] 迁移 SQLite 标记失败: ' + e.message);
    }
    return migrated;
  }
  const refreshed = await refreshAccountBackupToken(uid);
  const accountRoot = refreshed.root;
  const refreshError = refreshed.error || '';
  if (!accountRoot) return { uid, ok: false, reason: refreshed.error || 'no-backup' };
  const auth = accountRoot.auth && typeof accountRoot.auth === 'object' ? accountRoot.auth : {};
  const tk = wdCompatAuthToken(auth);
  if (!tk) return { uid, ok: false, reason: 'no-accessToken' };
  const account = { uid, domain: auth.domain || '' };
  const r = await dailyCheckin(tk, account);
  const rec = { date: today, ok: !!r.ok, already: !!r.already, inactive: !!r.inactive, code: r.code, message: r.message, at: Date.now(), verified: !!r.ok };
  // Merge with the latest cache: different automation tasks may finish different accounts concurrently.
  saveCheckinCache(Object.assign(loadCheckinCache(), { [uid]: rec }));
  if (rec.ok) {
    try {
      await CREDIT_USAGE_STORE.saveDailyCheckin({ uid, date: today, checkedAt: rec.at, code: rec.code, message: rec.message, httpOk: true });
    } catch (e) {
      log('[checkin] 写入 SQLite 标记失败: ' + e.message);
    }
  }
  return { uid, ...(refreshError ? { refreshError } : {}), ...rec };
}

async function readCurrentInjectionTarget(executionContextId) {
  if (!cdp.connected || !cdp.ws || cdp.ws.readyState !== 1) {
    throw new Error('CDP 未连接，无法校验注入目标');
  }
  const context = executionContextId == null ? {} : { contextId: executionContextId };
  let response;
  try {
    response = await cdpSend('Runtime.evaluate', {
      expression: '(function(){try{return {url:location.href,isTop:window.top===window};}catch(e){return {error:String(e)};}})()',
      returnByValue: true,
      ...context,
    });
  } catch (e) {
    throw new Error('无法读取当前 frame URL，拒绝注入: ' + e.message);
  }
  const current = response && response.result && response.result.value;
  if (!current || current.error || typeof current.url !== 'string' || current.isTop !== true) {
    throw new Error('当前 frame 不是可信主框架或 URL 不可读，拒绝注入');
  }
  // Never authorize from cdp.targetUrl: this read is the injection boundary.
  cdp.targetUrl = current.url;
  if (!isTrustedInjectionUrl(current.url, injectionTrustProfile())) {
    throw new Error('当前页面不属于可信 WorkBuddy 注入目标，拒绝注入');
  }
  return current;
}

/** 通过 CDP 把右下角组件注入到 WorkBuddy 渲染进程（幂等，可反复调用） */
async function injectWidget(reason, executionContextId) {
  // CodeBuddy replaces its bootstrap body while loading agentManager. Mounting
  // at executionContextCreated leaves a live widget guard without any DOM.
  // The existing page-load path owns injection for this client.
  if (PROFILE.kind === 'codebuddy' && reason === 'reload-context') return {mounted:false};
  if (!cdp.connected) {
    return Promise.reject(new Error('CDP 未连接，无法注入组件'));
  }
  // 每次注入都读取实际主 frame/location.href；缓存仅用于诊断，不能作为授权依据。
  try {
    await readCurrentInjectionTarget(executionContextId);
  } catch (e) {
    log(`[cdp] 注入目标校验失败(${reason}): ${e.message}`);
    return Promise.reject(e);
  }
  // 节流：仅抑制 connect 与 page-load 在 <1s 内连发的重复注入（避免闪烁）。
  // 关键：manual（launcher/用户显式 /api/inject）恒不等候、必须无条件注入——
  // 否则 WorkBuddy 重启后仅有的注入机会会被节流吞掉（多台机器 FAB 缺失的根因：
  // launcher 检测到 CDP 就调用 manual，但被 1.5s 节流跳过，页面又不会再触发补种）。
  var now = Date.now();
  if (reason !== 'manual' && !String(reason).startsWith('reload-') && now - lastInjectTs < 1000) {
    log(`[cdp] 注入节流跳过 (${reason})`);
    // 兜底：被跳过的自动注入可能是页面刚就绪的唯一一次机会，1.5s 后补种一次（脚本幂等，安全）
    if (!injectRetryTimer) {
      injectRetryTimer = setTimeout(function () {
        injectRetryTimer = null;
        if (cdp.connected) injectWidget('retry').catch(function () {});
      }, 1500);
    }
    return Promise.resolve();
  }
  if (injectRetryTimer) clearTimeout(injectRetryTimer);
  injectRetryTimer = null;
  lastInjectTs = now;
  let script;
  try {
    if (PROFILE.kind === 'codebuddy') await cdpSend('Runtime.addBinding', {name: BINDING});
    script = buildInjectScript();
  } catch (e) {
    return Promise.reject(new Error('读取注入脚本失败: ' + e.message));
  }
  updateDebug('inject-version', { reason, injectedVersion: DAEMON_VERSION, profile: PROFILE.id });
  // 注入策略：不使用 addScriptToEvaluateOnNewDocument（它会在浏览器里持久化注册，
  // 多次重启会叠加旧版本；旧注册先执行并占住 window.__wbsWidget 守卫，导致新代码被拦截）。
  // 改为：先用 Runtime.evaluate 暴力清理任何历史残留（不依赖旧版本的 destroy，避免清不干净），
  // 再 Runtime.evaluate 跑最新文件。脚本顶部自带同样的暴力清理 + 幂等守卫，所以可安全反复注入。
  log(`[cdp] 注入右下角组件 (${reason})`);
  const injectStartedAt = Date.now();
  const cleanupExpr =
    'try{if(window.__wbsWidget&&typeof window.__wbsWidget.destroy==="function"){window.__wbsWidget.destroy();}}catch(e){}';
  const runtimeContext = executionContextId == null ? {} : { contextId: executionContextId };
  return cdpSend('Runtime.evaluate', { expression: cleanupExpr, returnByValue: false, ...runtimeContext })
    .catch(() => {})
    .then(() =>
      cdpSend('Runtime.evaluate', {
        expression: script,
        returnByValue: false,
        ...runtimeContext,
      })
    )
    // Reinjection and daemon replacement must reflect the current input lease,
    // including a reset after an interrupted run. Reply-waiting never locks UI.
    .then(async (r) => {
      const elapsed = Date.now() - injectStartedAt;
      if (elapsed >= 120) log('[cdp] inject ms=' + elapsed + ' reason=' + reason + ' bytes=' + script.length);
      await automationPanelSetInputActive(automationInputActive); return r;
    })
    .then(async (r) => { if (!r?.exceptionDetails) await flushSessionPins(); return r; })
    // 注入脚本若在页面抛错，CDP 协议不报错（无 protocol error），会被误判为"已注入"；
    // 显式检查 exceptionDetails 让失败可见、留痕，便于定位 WorkBuddy 版本差异导致的挂载失败。
    .then((r) => {
      if (r && r.exceptionDetails) {
        const ex = r.exceptionDetails.exception;
        const desc = (ex && (ex.description || ex.value)) || r.exceptionDetails.text || '注入脚本页面抛错';
        log(`[cdp] 注入脚本页面抛错(${reason}): ${redactDiagnosticText(desc, 500)}`);
        return writeDiagnosticsSnapshot('inject-exception').then(() => r);
      }
      return r;
    })
    .then(async (r) => {
      // Runtime.evaluate 本身成功不代表脚本完成挂载；回读 DOM/全局守卫，区分“协议成功”与“用户可见”。
      // 手动注入是 launcher 的成功判据，给页面首屏最多约 1.3 秒完成挂载，避免把正常加载延迟误报为失败。
      let state = null;
      const checks = reason === 'manual' || String(reason).startsWith('reload-') ? 5 : 1;
      for (let attempt = 0; attempt < checks; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 120 : 300));
        try {
          const check = await cdpSend('Runtime.evaluate', {
            expression: '({ url: location.href, readyState: document.readyState, body: !!document.body, root: !!document.querySelector(".wbs-root"), widget: !!window.__wbsWidget })',
            returnByValue: true,
            ...runtimeContext,
          });
          state = check && check.result && check.result.value;
        } catch (e) {
          log(`[cdp] 注入结果校验失败(${reason}): ${e.message}`);
        }
        if (state && state.root && state.widget) break;
      }
      if (!state || !state.root || !state.widget) {
        log(`[cdp] 注入后未检测到组件(${reason}): ${JSON.stringify(state || {})}`);
        writeDiagnosticsSnapshot('inject-not-mounted').catch(() => {});
        // 页面首屏尚未完成时偶发 body 已存在但应用仍在替换根节点，延迟补试一次。
        if (!String(reason).endsWith('-retry') && !String(reason).startsWith('reload-')) {
          setTimeout(() => { if (cdp.connected) injectWidget(String(reason) + '-retry').catch(() => {}); }, 700);
        }
        if (reason === 'manual') throw new Error('注入后未检测到 WorkDaddy 组件（请检查 WorkBuddy 页面是否正常加载）');
      } else {
        log(`[cdp] 注入结果确认(${reason}): root=true widget=true url=${state.url}`);
        if (wallpaperRotation.status().mode === 'random') wallpaperRotation.restore().catch(() => {});
      }
      return { result: r, mounted: Boolean(state && state.root && state.widget), state };
    })
    .catch((e) => {
      log(`[cdp] 注入失败: ${e.message}`);
      if (reason === 'manual') throw e;
      return { result: null, mounted: false, error: e.message };
    });
}

// 注入脚本由多个源码/资源文件拼接而成；页面每次导航都会重新注入，
// 缓存拼接结果，只有输入文件或端口/令牌/版本变化时才重新读取 1.7MB+ 源码。
const INJECT_SOURCE_FILES = [
  'markdown-preview.js',
  'toast-runtime.js',
  'workbuddy-compat.js',
  // CodeDaddy 分支会把它拼进注入脚本，漏登记会让改动后的进程继续返回旧缓存。
  'renderer-api-bridge.js',
  'inject.js',
  // daddy 小窗的独立视觉层；漏登记会让 CSS 改动后继续命中旧注入缓存。
  'daddy-ui.css',
  'automation-picker.js',
  'picker-internal.js',
  'assets/workdaddy-app-icon-source.svg',
  'assets/workdaddy-logo.svg',
  'assets/workbuddy-buddy-mark.svg',
];
let injectScriptCache = { key: '', source: '' };
function injectSourceSignature() {
  return INJECT_SOURCE_FILES.map((relative) => {
    try {
      const stat = fs.statSync(path.join(__dirname, relative));
      return relative + ':' + stat.mtimeMs + ':' + stat.size;
    } catch (_) {
      return relative + ':missing';
    }
  }).join('|');
}

function buildInjectScript() {
  // 安装根参与缓存键：客户端换盘/换版本后注入脚本里的 INJECTION_TARGET 必须同步更新，
  // 否则页面内的可信守卫会拿旧安装根否掉自己的面板接口。
  const trustProfile = injectionTrustProfile();
  const cacheKey = [
    ACTUAL_PORT, API_TOKEN, DAEMON_VERSION, PROFILE.id, PROFILE.kind, PROFILE.appName,
    diagnosticsEnabled() ? '1' : '0', process.platform, injectSourceSignature(),
    injectionInstallationRoot(trustProfile),
  ].join('|');
  if (injectScriptCache.key === cacheKey) return injectScriptCache.source;
  const markdownScript = fs.readFileSync(path.join(__dirname, 'markdown-preview.js'), 'utf8');
  const toastScript = fs.readFileSync(path.join(__dirname, 'toast-runtime.js'), 'utf8');
  const compatScript = fs.readFileSync(path.join(__dirname, 'workbuddy-compat.js'), 'utf8');
  const daddyUiCss = fs.readFileSync(path.join(__dirname, 'daddy-ui.css'), 'utf8');
  let injectScript = fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8');
  // 用一份 JSON 字符串替换整段兜底表达式，CSS 只进入注入脚本一次；
  // inject.js 单独读取时仍保留 typeof 兜底，不会因未定义变量报错。
  const daddyUiPlaceholder = "(typeof __WBS_DADDY_UI_CSS__ === 'string' ? __WBS_DADDY_UI_CSS__ : '')";
  if (!injectScript.includes(daddyUiPlaceholder)) {
    throw new Error('daddy UI 样式注入锚点不存在');
  }
  injectScript = injectScript.replace(daddyUiPlaceholder, () => JSON.stringify(daddyUiCss));
  const anchor = 'return { destroy: lifecycle.destroy, alive: lifecycle.alive };';
  if (!injectScript.includes(anchor)) {
    throw new Error('自动化拾取器注入锚点不存在');
  }
  const automationPickerCode = fs.readFileSync(path.join(__dirname, 'automation-picker.js'), 'utf8');
  injectScript = injectScript.replace(anchor, automationPickerCode + '\n' + anchor);
  // 内部调试模块（元素检查/DevTools）：picker-internal.js 存在才注入（git 不跟踪，
  // 他人环境无此文件 → 隐藏入口的拾取按钮点击会报错，符合预期，不影响面板其他功能）。
  // 注入位置：放进 build() 函数体末尾（与面板共享闭包作用域：root/toast/esc 等），
  // 这样拾取实现与原版稳定版 debug 模块完全同域，不被 IIFE 边界隔开。
  const pickerPath = path.join(__dirname, 'picker-internal.js');
  if (fs.existsSync(pickerPath)) {
    const pickerCode = fs.readFileSync(pickerPath, 'utf8');
    if (!injectScript.includes(anchor)) {
      throw new Error('picker-internal.js 注入锚点不存在');
    }
    injectScript = injectScript.replace(anchor, pickerCode + '\n' + anchor);
  }
  // 组件内通过 fetch 调用本机 API，注入时写入实际端口
  // Only WorkDaddy's source uses this private HTML sink. Never replace the
  // host's innerHTML setter: official DOM keeps its Trusted Types enforcement.
  const trustedTypesBootstrap = PROFILE.kind === 'codebuddy' ? `(function(){
    // 重复注入只复用首个闭包里的策略实例：createPolicy 同名会抛错，但策略对象本身
    // 绝不能挂到 window 上（那等于把「任意字符串即合法 HTML」交给页面内任何脚本）。
    if(typeof window.__wbsHtmlSinkInstaller==='function'){window.__wbsHtmlSinkInstaller();return;}
    var p=null;
    if(typeof trustedTypes!=='undefined') {
      p=trustedTypes.createPolicy('notebookChatEditController',{createHTML:function(v){return String(v);}});
    }
    function html(v){return p?p.createHTML(v):v;}
    window.__wbsHtmlSinkInstaller=function(){
      var d=Object.getOwnPropertyDescriptor(Element.prototype,'innerHTML');
      Object.defineProperty(Element.prototype,'__wbsHTML',{configurable:true,get:d.get,
        set:function(v){return d.set.call(this,html(v));}});
      var outer=Object.getOwnPropertyDescriptor(Element.prototype,'outerHTML');
      Object.defineProperty(Element.prototype,'__wbsOuterHTML',{configurable:true,get:outer.get,
        set:function(v){return outer.set.call(this,html(v));}});
      var adjacent=Element.prototype.insertAdjacentHTML;
      Object.defineProperty(Element.prototype,'__wbsInsertAdjacentHTML',{configurable:true,
        value:function(position,v){return adjacent.call(this,position,html(v));}});
    };
    window.__wbsHtmlSinkInstaller();
  })();\n` : '';
  let source = (PROFILE.kind === 'codebuddy' ? rendererBridgeSource() : '') + toastScript + '\n' + compatScript + '\n' + injectScript;
  if (PROFILE.kind === 'codebuddy') source = source.replace(/\.innerHTML\b/g, '.__wbsHTML').replace(/\binnerHTML\s*:/g, '__wbsHTML:').replace(/\.outerHTML\b/g, '.__wbsOuterHTML').replace(/\.insertAdjacentHTML\b/g, '.__wbsInsertAdjacentHTML');
  // Keep the sanitizer outside the legacy innerHTML sink rewrite.
  // token 只作为闭包实参注入一次：面板脚本里的 '__WBS_API_TOKEN__' 占位替换成该形参名，
  // token 不再拼进面板自己的字符串字面量，也不落成页面全局变量（页面内其它脚本读不到）。
  const tokenBinding = '__wbsApiToken';
  const built = (trustedTypesBootstrap + markdownScript + '\n' +
    '(function (' + tokenBinding + ') {\n' + source + '\n})(' + JSON.stringify(API_TOKEN) + ');')
    .replace(/__WBS_API__/g, `http://${HOST}:${ACTUAL_PORT}`)
    .replace(/__WBS_VERSION__/g, DAEMON_VERSION)
    // 注入本地 API 能力凭证；旧版面板不会携带该 header，但新版 daemon 会在启动时重新注入新版面板。
    .replace(/'__WBS_API_TOKEN__'/g, tokenBinding)
    .replace(/__WBS_API_TOKEN__/g, tokenBinding)
    .replace(/__WBS_INJECTION_TARGET__/g, () => JSON.stringify(injectionTargetConfig(trustProfile)).replace(/</g, '\\u003c'))
    .replace(/__WBS_DIAGNOSTICS_ENABLED__/g, diagnosticsEnabled() ? 'true' : 'false')
    .replace(/__WBS_PROFILE__/g, PROFILE.id)
    .replace(/__WBS_CAPS__/g, () => JSON.stringify({
      // 能力项（含 clientName / poolDbName / poolDedupe）只在 profiles.js 的
      // CAPABILITY_MATRIX 里定义一次，这里不再按 PROFILE.kind 二次重算，
      // 否则矩阵同名项会变成死代码，两边迟早漂移。
      ...PROFILE.capabilities,
      appName: PROFILE.appName,
    }))
    .replace(/__WBS_AVATAR_LOGO__/g, 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'workdaddy-app-icon-source.svg')).toString('base64'))
    .replace(/__WBS_LOGO__/g, 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'workdaddy-logo.svg')).toString('base64'))
    .replace(/__WBS_BUDDY_MARK__/g, 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'workbuddy-buddy-mark.svg')).toString('base64'))
    .replace(/__WBS_PLATFORM__/g, JSON.stringify(process.platform));
  injectScriptCache = { key: cacheKey, source: built };
  return built;
}

function injectWidgetManual() {
  if (manualInjectPromise) return manualInjectPromise;
  manualInjectPromise = injectWidget('manual').finally(() => {
    manualInjectPromise = null;
  });
  return manualInjectPromise;
}

async function readCdpTargets() {
  if (!cdp.port) return [];
  try {
    const r = await fetch(`http://127.0.0.1:${cdp.port}/json/list`, { signal: AbortSignal.timeout(1500) });
    const list = await r.json();
    return (Array.isArray(list) ? list : []).map((t) => ({ id: t.id, type: t.type, title: t.title, url: t.url }));
  } catch (e) {
    return [{ error: e.message }];
  }
}

function readLogTail(maxLines = 120) {
  try {
    // 异步日志缓冲可能还没落盘；诊断读取前先同步刷出最后一批，保证尾部完整。
    flushLogBufferSync();
    const text = fs.readFileSync(logFile(DATA_DIR), 'utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-maxLines).map((line) => redactDiagnosticText(line, 4000));
  } catch (_) {
    return [];
  }
}

async function collectDiagnostics(reason) {
  const targets = (await readCdpTargets()).map((target) => ({
    ...target,
    url: target && target.url ? redactDiagnosticText(target.url, 2000) : target && target.url,
  }));
  const result = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    reason: reason || 'manual',
    daemon: { version: DAEMON_VERSION, buildId: DAEMON_BUILD_ID, pid: process.pid, platform: process.platform, arch: process.arch, node: process.version },
    paths: { dataDir: DATA_DIR, logFile: logFile(DATA_DIR), diagnosticsFile: DIAGNOSTICS_FILE, authFile: currentAuthFile(), authFiles: listAuthRecords().map((item) => item.file) },
    cdp: { connected: cdp.connected, port: cdp.port, targetUrl: redactDiagnosticText(cdp.targetUrl || '', 2000), error: redactDiagnosticText(cdp.error || '', 2000), targets },
    injection: null,
    logTail: readLogTail(),
  };
  if (cdp.connected) {
    try {
      const r = await cdpSend('Runtime.evaluate', {
        expression: '({ url: location.href, title: document.title, readyState: document.readyState, body: !!document.body, root: !!document.querySelector(".wbs-root"), widget: !!window.__wbsWidget, diag: !!window.__wbsDiag })',
        returnByValue: true,
      });
      result.injection = r && r.result && r.result.value;
      if (result.injection && result.injection.url) result.injection.url = redactDiagnosticText(result.injection.url, 2000);
    } catch (e) {
      result.injection = { error: e.message };
    }
  }
  return result;
}

async function writeDiagnosticsSnapshot(reason) {
  try {
    const snapshot = await collectDiagnostics(reason);
    const tmp = DIAGNOSTICS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, DIAGNOSTICS_FILE);
    log(`[diag] 已写入本地诊断快照 (${reason || 'manual'}): ${DIAGNOSTICS_FILE}`);
    return snapshot;
  } catch (e) {
    log(`[diag] 写入诊断快照失败: ${e.message}`);
    return null;
  }
}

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
    log('[sessions] 会话库位于数据目录的嵌套位置，已切换: ' + PROFILE.sessionDb);
    try {
      invalidateReadCache(previousDbPath);
      invalidateReadCache(PROFILE.sessionDb);
    } catch (_) {}
  }
  return PROFILE.sessionDb;
}
const SESSION_DB = createSessionDb({ dbPath: resolveSessionDbPath });
const officialAutomationSyncEngine = PROFILE.kind === 'workbuddy'
  ? createOfficialAutomationSync({
    dataDir: DATA_DIR,
    db: SESSION_DB,
    getAccountUids: () => listAccounts(DATA_DIR).map(account => assertSessionAccountIdentity(account.uid)),
    // 执行范围可能随面板设置随时变化；每次同步重新读，不缓存启动时的值。
    getScope: () => automationSyncScope(),
  })
  : null;
const CODEBUDDY_SESSIONS = PROFILE.kind === 'codebuddy' ? createCodeBuddySessionStore({
  readItems: async () => {
    const items=await codeBuddyNative.sessionItems();
    // 单条记录坏 JSON（原生服务返回半截/乱码）不应让整张会话表读不出来：
    // 跳过并计数，只有整体读取本身失败才上抛。
    let skipped = 0;
    for(const item of items) {
      try {
        const r=JSON.parse(item.value);if(r.userId && r.cwd)codeBuddyFiles.register({id:r.conversationId,user_id:r.userId,cwd:r.cwd});
      } catch (error) {
        skipped++;
        log('[codebuddy-sessions] 跳过无法解析的会话记录: ' + String((item && item.id) || '') + ' (' + (error && error.message) + ')');
      }
    }
    if (skipped) log('[codebuddy-sessions] 本次读取共跳过 ' + skipped + ' 条坏记录');
    return items;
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
  if (expectedParams !== params.length) throw new Error(`sqlite 参数数量不匹配: SQL 需要 ${expectedParams} 个，实际收到 ${params.length} 个`);
  const rows = await (CODEBUDDY_SESSIONS || SESSION_DB).all(sql, sessionDatabaseParams(sql, params));
  rows.forEach(row => { if (row.user_id) assertSessionAccountIdentity(row.user_id); });
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key === 'user_id' ? sessionAccountResolver().identity(value == null ? '' : String(value).trim()) : value == null ? '' : String(value).trim()])));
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
            ? '[sessions-cwd-repair] 跳过不安全的会话工作目录（符号链接或非目录路径），稍后重试'
            : `[sessions-cwd-repair] 会话工作目录恢复失败（${code}），稍后重试`);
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
      log(`[sessions-cwd-repair] 跳过所在卷不存在的会话：${root}`);
    }
    if (repaired.length) log(`[sessions-cwd-repair] 已恢复 ${repaired.length} 个会话工作目录（消息文件未改动）`);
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
      if (stat.size > 16 * 1024 * 1024) throw new Error('产物索引超过 16MB，未覆盖目标索引');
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
        throw new Error('产物索引已变化，请重试同步');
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
  const pending = pendingReloadInjection;
  if (pending && !pending.settled) await pending.ready;
}

const MAX_SESSION_EXPORT_FILES = 20000;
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

function collectSessionArchiveFiles(wbHome, sessionId) {
  if (codeBuddyFiles) return codeBuddyFiles.collect(sessionId);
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
    if (files.length >= MAX_SESSION_EXPORT_FILES) throw new Error('会话附件文件过多，无法导出');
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
      collect(path.join(projectRoot, sessionId));
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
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
  if (!rootStat.isDirectory()) throw new Error('WorkBuddy 数据目录不是受管目录');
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
// Full-mirror auto-copy must not duplicate multi-hundred-MB attachment trees into
// every account. The active conversation and manual copies remain exempt.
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

async function insertCopiedSession(src, targetUid, newId) {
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
    const sourceFiles = collectSessionArchiveFiles(root, src.id).filter((entry) => {
      const parts = entry.path.split('/');
      return parts.length === 3 && parts[0] === 'projects' && parts[2] === src.id + '.jsonl';
    });
    if (sourceFiles.length !== 1) throw new Error('无法唯一定位源会话记录');
    sourceEntry = sourceFiles[0];
  } else {
    sourceEntry = findSessionTranscriptFile(root, src.id);
    if (!sourceEntry) throw new Error('无法唯一定位源会话记录');
  }
  const source = sourceEntry.source;
  const stat = await fs.promises.lstat(source);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('源会话记录不可读取');
  const contents = await fs.promises.readFile(source, 'utf8');
  if (Buffer.byteLength(contents) !== stat.size) throw new Error('源会话记录已变化，请重试');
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

async function prepareSessionExport(ids) {
  const selectedIds = normalizeSessionIdBatch(ids);
  if (!selectedIds.length) throw new Error('未选择会话');
  const rows = await sqliteQuery(
    'SELECT ' + SESSION_COPY_COLUMNS.join(',') + ' FROM sessions WHERE id IN (' + sqlPlaceholders(selectedIds) + ') AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;',
    selectedIds
  );
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const wbHome = PROFILE.dataRoot;
  const sessions = selectedIds.filter((id) => byId.has(id)).map((id) => {
    const record = byId.get(id);
    return { record, files: collectSessionArchiveFiles(wbHome, id) };
  });
  if (!sessions.length) throw new Error('没有可导出的会话');
  return sessions;
}

async function exportSessions(ids, password) {
  requiredPassword(password);
  const sessions = await prepareSessionExport(ids);
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'workdaddy-session-export-'));
  const file = path.join(directory, 'sessions.wds');
  try {
    await writeSessionTransfer(file, sessions, password);
    return { file, directory, count: sessions.length };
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

async function importSessionArchives(payload, targetUid, staged = false) {
  const archives = Array.isArray(payload.sessions) ? payload.sessions : [];
  if (!archives.length) throw new Error('导入文件中没有会话数据');
  if (archives.length > 100) throw new Error('单次最多导入 100 个会话');
  const overrideUid = typeof targetUid === 'string' && targetUid.trim() ? validImportedSessionUid(targetUid) : '';
  const currentUid = String((currentAccount() || {}).uid || '').trim();
  const imported = [];
  const errors = [];
  for (const archive of archives) {
    const record = archive && archive.record;
    const oldId = String(record && record.id || '');
    if (!record || !isValidSessionId(oldId)) { errors.push('无效会话记录'); continue; }
    let ownerUid;
    try { ownerUid = overrideUid || validImportedSessionUid(record.user_id || currentUid); }
    catch (error) { errors.push(error.message); continue; }
    const newId = crypto.randomUUID();
    try {
      if (codeBuddyFiles) codeBuddyFiles.register({...record,id:newId,user_id:ownerUid});
      if (staged) await restoreStagedSessionArchiveFiles(PROFILE.dataRoot, archive, newId);
      else await restoreSessionArchiveFiles(PROFILE.dataRoot, archive, newId);
      await insertCopiedSession(record, ownerUid, newId);
      imported.push({ sourceId: oldId, id: newId, uid: ownerUid });
    } catch (error) {
      try { deleteSessionFiles(PROFILE.dataRoot, newId); } catch (_) {}
      errors.push(error.message);
    }
  }
  if (!imported.length) throw new Error(errors[0] || '没有可导入的会话');
  return { imported, failed: errors.length, errors: summarizeSessionImportErrors(errors) };
}

// Session-copy fingerprint cache: files whose size/mtime/ctime are unchanged
// reuse their stored SHA-256 instead of being re-read on every sync. Best
// effort only — a lost or stale entry just costs one re-read. The cap must
// cover every session file on disk (tens of thousands), or active sessions
// evict each other and the cache never warms up.
const SESSION_SYNC_CACHE_LIMIT = 100000;
const SESSION_SYNC_CACHE_VERSION = 2;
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
  sessionSyncCacheState = { file, map, timer: null, dirty: false };
  const set = map.set.bind(map);
  map.set = (key, value) => { sessionSyncCacheState.dirty = true; return set(key, value); };
  return map;
}
function scheduleSessionSyncCacheSave() {
  const state = sessionSyncCacheState;
  if (!state || !state.dirty || state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!state.dirty) return;
    state.dirty = false;
    try {
      while (state.map.size > SESSION_SYNC_CACHE_LIMIT) state.map.delete(state.map.keys().next().value);
      fs.mkdirSync(path.dirname(state.file), { recursive: true });
      replaceFileWithRetry(state.file, JSON.stringify({ version: SESSION_SYNC_CACHE_VERSION, entries: Object.fromEntries(state.map) }), 0o600);
    } catch (_) { state.dirty = true; }
  }, 1000);
  if (typeof state.timer.unref === 'function') state.timer.unref();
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
  if (accountSwitchInProgress && !options.auto) throw new Error('账号正在切换，请稍后同步');
  const sourceUid = String(options.sourceUid || src.user_id || '').trim();
  targetUid = String(targetUid || '').trim();
  if (!sourceUid || !targetUid || sourceUid === targetUid) return { status: 'skipped', sourceId: src.id, targetId: src.id };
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
    if (!sourceRow) throw new Error('源会话已变化，请重试');
    // Do not multiply huge attachment-heavy sessions across every account.
    // The active conversation and manual copies are allowed to exceed the cap.
    if (options.auto && !options.allowLarge) {
      try {
        const sizes = await readSessionSizesCached([sourceRow.id], {});
        const bytes = sizes.get(String(sourceRow.id));
        if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > AUTO_COPY_MAX_BYTES) {
          const limitMb = Math.round(AUTO_COPY_MAX_BYTES / 1048576);
          log(`[sessions-auto-copy] 会话 ${sourceRow.id} 体积 ${(bytes / 1048576).toFixed(1)}MB 超过自动同步上限 ${limitMb}MB，已跳过（可手动同步）`);
          return {
            status: 'skipped',
            reason: 'too-large',
            sourceId: sourceRow.id,
            targetId: null,
            sourceBytes: bytes,
            totalBytes: bytes,
            warning: '会话超过 ' + limitMb + ' MB，自动同步已跳过；可手动同步',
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
          log(`[sessions-auto-copy] 目标账号已标记删除，清理残留副本 ${cleanup.deleted} 个 (lineage ${lineageId})`);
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
      const warning = (Number.isFinite(sourceBytes) ? sourceBytes : 0) > 100 * 1024 * 1024
        ? '会话超过 100 MB，同步可能较慢' : '';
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
        await assertSessionSyncIdle([id]);
        if (row && JSON.stringify(await readRow(id, row.user_id)) !== JSON.stringify(row)) {
          throw new Error('会话记录正在变化，请稍后重试');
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
      log(`[sessions-auto-copy] 内容分叉，创建新副本 lineage=${lineageId} source=${sourceRow.id} target=${targetId}`);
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
          return { status: 'conflict', sourceId: src.id, targetId, warning: '两端会话标题不同，已保留各自标题，请统一后重试' };
        }
        const from = sourceChanged ? sourceRow : existing;
        const to = sourceChanged ? existing : sourceRow;
        await assertSessionSyncIdle([sourceRow.id, existing.id]);
        if (JSON.stringify(await readRow(sourceRow.id, sourceUid)) !== JSON.stringify(sourceRow) ||
            JSON.stringify(await readRow(existing.id, targetUid)) !== JSON.stringify(existing)) {
          throw new Error('会话记录正在变化，请稍后重试');
        }
        const updatedAt = Math.max(Number(to.updated_at || 0), Number(from.updated_at || 0));
        const result = await sqliteRun(
          "UPDATE sessions SET title = ?, custom_title = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND COALESCE(title, '') = ? AND COALESCE(custom_title, '') = ? AND COALESCE(updated_at, 0) = ? " +
          "AND EXISTS (SELECT 1 FROM sessions AS source WHERE source.id = ? AND source.user_id = ? AND source.deleted_at IS NULL AND COALESCE(source.title, '') = ? AND COALESCE(source.custom_title, '') = ? AND COALESCE(source.updated_at, 0) = ?);",
          [from.title || '', from.custom_title || '', updatedAt, to.id, to.user_id, to.title || '', to.custom_title || '', Number(to.updated_at || 0),
            from.id, from.user_id, from.title || '', from.custom_title || '', Number(from.updated_at || 0)]
        );
        if (result && result.changes === 0) throw new Error('会话记录正在变化，请稍后重试');
        // The sqlite3 CLI backend cannot report changes. Verify its result
        // before acknowledging a title baseline after a conditional update.
        if (!result || result.changes == null) {
          const saved = await readRow(to.id, to.user_id);
          const freshSource = await readRow(from.id, from.user_id);
          if (!saved || sessionTitlePair(saved) !== sessionTitlePair(from) || Number(saved.updated_at || 0) !== updatedAt ||
              JSON.stringify(freshSource) !== JSON.stringify(from)) throw new Error('会话记录正在变化，请稍后重试');
        }
        Object.assign(to, { title: from.title || '', custom_title: from.custom_title || '', updated_at: updatedAt });
        titleChanged = true;
      }
      await withAutoCopyMetaWrite(() => {
        if (!getAutoCopySessionMembers(DATA_DIR, lineageId, targetUid).includes(targetId)) addAutoCopySessionMember(DATA_DIR, lineageId, targetUid, targetId);
        setAutoCopyMapping(DATA_DIR, lineageId, targetUid, {
          targetId, status: 'copied', failedFiles: 0, fingerprintVersion: 3,
          ...mappingWithSourceRevision(mapping, sourceUid, sourceRow),
          ...mappingWithTitleBaseline(mapping, reverseMapping, sourceRow, existing),
          targetRevision: sessionCopyRowRevision(existing || { ...sourceRow, id: targetId, user_id: targetUid }),
          targetStateRevision: sessionCopyStableStateRevision(existing || { ...sourceRow, id: targetId, user_id: targetUid }),
          sourceBytes: left.totalBytes, totalBytes: left.totalBytes,
        });
      });
      const warning = left.totalBytes > 100 * 1024 * 1024 ? '会话超过 100 MB，同步可能较慢' : '';
      finishAutoDirty(targetId, titleChanged || runtimeRepairBytes > 0);
      return { status: titleChanged || runtimeRepairBytes ? 'copied' : 'skipped', sourceId: src.id, targetId, branched: false, failedFiles: 0, warning, sourceBytes: left.totalBytes, totalBytes: left.totalBytes, copiedBytes: runtimeRepairBytes };
    }
    let right = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, targetId, aliases, syncCache);
    // Size is advisory only; both manual and automatic sync keep all files.
    const warning = Math.max(left.totalBytes, right.totalBytes) > 100 * 1024 * 1024
      ? '会话超过 100 MB，同步可能较慢' : '';
    // Selection may have yielded while inspecting other legacy copies.
    // Require the chosen complete snapshot to remain the same before writing.
    if (!branched && selection.snapshot.records && sessionSync.compareSnapshots(selection.snapshot, right).kind !== 'equal') {
      throw new Error('会话记录正在变化，请稍后重试');
    }
    const comparison = sessionSync.compareSnapshots(left, right);
    if (comparison.kind === 'conflict') throw new Error('会话记录正在变化，请稍后重试');
    let changed = runtimeRepairBytes > 0;
    let totalBytes = left.totalBytes;
    let copiedBytes = runtimeRepairBytes;
    let persistedTargetRow = existing || null;
    const update = async (from, to, fromRow, toRow, missingOnly = false) => {
      await yieldAutoCopyToRenderer();
      const verifyRows = async () => {
        await assertSessionSyncIdle([fromRow && fromRow.id, toRow && toRow.id]);
        const freshSource = await readRow(fromRow.id, fromRow.user_id);
        const freshTarget = toRow ? await readRow(toRow.id, toRow.user_id) : null;
        if (JSON.stringify(freshSource) !== JSON.stringify(fromRow) || (toRow && JSON.stringify(freshTarget) !== JSON.stringify(toRow))) {
          throw new Error('会话记录正在变化，请稍后重试');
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
          if (updateResult && updateResult.changes === 0) throw new Error('目标会话已变化，请稍后重试');
          if (!updateResult || updateResult.changes == null) {
            const saved = await readRow(toRow.id, toRow.user_id);
            if (!saved) throw new Error('目标会话已变化，请稍后重试');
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
      if (!getAutoCopySessionMembers(DATA_DIR, lineageId, targetUid).includes(targetId)) addAutoCopySessionMember(DATA_DIR, lineageId, targetUid, targetId);
      return setAutoCopyMapping(DATA_DIR, lineageId, targetUid, {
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
  const rows = await sqliteQuery(
    'SELECT id, cwd, user_id, title, custom_title, status, created_at, updated_at, last_activity_at, is_playground, source_mode, is_background_automation, mode, model, expert_id, expert_locale, expert_runtime_identity, expert_marketplace, permission_mode, use_sandbox_cli, project_id ' +
    'FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 AND user_id = ? ORDER BY created_at DESC;',
    [source]
  );
  const workspaceSet = new Set(rules.workspaces.map(canonicalWorkspace));
  const selectedRows = rows.filter((row) => requested.has(String(row.id || '')) || isAutoCopySessionSelected(rules, row));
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
    .filter((row) => rules.allSessions || workspaceSet.has(canonicalWorkspace(row.cwd)))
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

function shouldStartAutoCopyJob(sourceRules, pendingToSource) {
  const rules = sourceRules || {};
  return !!(rules.allSessions || (Array.isArray(rules.sessionIds) && rules.sessionIds.length) ||
    (Array.isArray(rules.workspaces) && rules.workspaces.length) || pendingToSource);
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

// Official pin state is scoped to the signed-in account. Capture before auth
// replacement, then deliver only proven mapped copies after the copy queue.
// Never use source IDs in the target list or modify WorkBuddy's React state.
let sessionPinSync = null;
function getSessionPinSync() {
  if (!sessionPinSync) sessionPinSync = createSessionPinSync({
    file: path.join(DATA_DIR, 'session-pin-sync-' + PROFILE.id + '.json'),
    read: (uid) => evaluateSessionPins(readPinsInRenderer, uid),
    apply: (uid, ids) => evaluateSessionPins(applyPinsInRenderer, uid, ids),
    resolve: async (sourceUid, targetUid, ids) => {
      if (sessionAccountAmbiguous(sourceUid) || sessionAccountAmbiguous(targetUid)) return [];
      const candidates = ids.map(sourceId => ({ sourceId, targetId: resolveAutoCopyTargetId(sourceUid, targetUid, sourceId) }))
        .filter(item => isValidSessionId(item.sourceId) && isValidSessionId(item.targetId));
      if (!candidates.length) return [];
      const allIds = [...new Set(candidates.flatMap(item => [item.sourceId, item.targetId]))];
      const rows = await sqliteQuery('SELECT id, user_id FROM sessions WHERE id IN (' + sqlPlaceholders(allIds) + ") AND deleted_at IS NULL AND COALESCE(status, '') != 'archived';", allIds);
      const owners = new Map(rows.map(row => [String(row.id), String(row.user_id)]));
      return candidates.filter(item => owners.get(item.sourceId) === sourceUid && owners.get(item.targetId) === targetUid);
    },
  });
  return sessionPinSync;
}
async function evaluateSessionPins(fn, uid, ids) {
  const account = currentAccount();
  if (!cdp.connected || !account || String(account.uid) !== String(uid)) return null;
  const expected = { uid: String(account.rawUid || account.uid), type: account.type || '', enterpriseId: account.enterpriseId || '' };
  let timer;
  try {
    const result = await Promise.race([
      cdpSend('Runtime.evaluate', {
        expression: '(' + fn.toString() + ')(' + JSON.stringify(expected) + ',' + JSON.stringify(ids || []) + ')',
        awaitPromise: true, returnByValue: true,
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('同步会话置顶超时')), 3000); }),
    ]);
    if (result?.exceptionDetails) return null;
    return result?.result?.value;
  } finally { clearTimeout(timer); }
}
async function captureSessionPins() {
  if (PROFILE.kind !== 'workbuddy') return;
  const uid = String((currentAccount() || {}).uid || '');
  if (!uid || sessionAccountAmbiguous(uid)) return;
  try {
    await getSessionPinSync().flush(uid);
    await getSessionPinSync().capture(uid);
  } catch (_) { log('[sessions-pins] 暂时无法读取置顶，保留原记录'); }
}
async function syncSessionPins(sourceUid, targetUid) {
  if (PROFILE.kind !== 'workbuddy' || accountSwitchInProgress) return;
  try { await getSessionPinSync().sync(sourceUid, targetUid); }
  catch (_) { log('[sessions-pins] 置顶同步未确认，保留待处理记录'); }
}
async function flushSessionPins() {
  if (PROFILE.kind !== 'workbuddy' || accountSwitchInProgress) return;
  const uid = String((currentAccount() || {}).uid || '');
  if (!uid || sessionAccountAmbiguous(uid)) return;
  try { await getSessionPinSync().flush(uid); }
  catch (_) { log('[sessions-pins] 置顶恢复未确认，稍后重试'); }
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
  const lineageIdsForSession = (uid, id) => {
    const key = String(uid || '').trim();
    const physical = String(id || '').trim();
    if (!physical) return [];
    const found = new Set();
    const direct = key && config.sessionIndex && config.sessionIndex[key] && config.sessionIndex[key][physical];
    if (direct && lineages[direct]) found.add(String(direct));
    // 反向索引：任何账号的 sessionIndex 指向同一物理会话。
    for (const index of Object.values(config.sessionIndex || {})) {
      const lineageId = index && index[physical];
      if (lineageId && lineages[lineageId]) found.add(String(lineageId));
    }
    // 成员表。
    for (const [lineageId, lineage] of Object.entries(lineages)) {
      if (!lineage || !Array.isArray(lineage.members)) continue;
      if (lineage.members.some((member) => String(member && member.id || '').trim() === physical)) {
        found.add(String(lineageId));
      }
    }
    // 历史复制映射：key 是 [lineageId, targetUid]，value.targetId 是物理副本。
    for (const [mapKey, mapping] of Object.entries(config.copies || {})) {
      if (!mapping || String(mapping.targetId || '').trim() !== physical) continue;
      try {
        const parts = JSON.parse(mapKey);
        const lineageId = Array.isArray(parts) ? String(parts[0] || '') : '';
        if (lineages[lineageId]) found.add(lineageId);
      } catch (_) { /* 损坏的旧映射无法证明同源关系。 */ }
    }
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
        const removed = await deleteSessionCopies(
          deletable.map((row) => String(row.id || '')),
          deletable.map((row) => ({ id: String(row.id || ''), user_id: String(row.user_id || '') })),
          { recordDeletion: false }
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
      if (exclusions.length) recordSessionDeletion(DATA_DIR, exclusions, { preserveMembers: true });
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
        if (restoreIds.length && typeof sqliteRun === 'function') {
          try {
            await sqliteRun(
              'UPDATE sessions SET deleted_at = NULL, updated_at = ? WHERE id IN ('
                + sqlPlaceholders(restoreIds) + ') AND deleted_at IS NOT NULL;',
              [Date.now(), ...restoreIds]
            );
          } catch (error) {
            log('[sessions-auto-copy] 恢复同步清除删除标记失败: ' + error.message);
          }
        }
        cleared = clearAutoCopyDeletionExclusions(DATA_DIR, restoreRows, { lineageWide: true });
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
    });
}

function startAutoCopyJob(sourceUid, targetUid, plan, labels) {
  // 共享池只转移归属，不复制任何会话文件；旧面板或定时任务触发的复制
  // 也必须在这里被拦住，避免重新制造物理副本。
  if (sharedSessionPoolEnabled()) {
    log('[sessions-auto-copy] 共享会话池已开启，跳过复制任务');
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
              log(`[sessions-auto-copy] 会话复制失败，${retryDelay}ms 后重试 attempt=${copyAttempt}: ${error.message}`);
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
          if (['会话消息文件没有消息，未同步', '会话消息文件为空，未同步', '双方会话消息文件均缺失，未同步'].includes(errorText)) {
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
  // WorkBuddy writes session SQLite directly, bypassing its list-change bus.
  // Its first snapshot can therefore predate a migration, account switch, or
  // copy batch. Use the official collection refresh (including grouped
  // folders), never navigation or a second renderer reload. CodeBuddy already
  // publishes native upserts; it has a different store and must not enter this
  // SDK path.
  if (PROFILE.kind !== 'workbuddy') return false;
  if (!cdp.connected || String((currentAccount() || {}).uid || '') !== String(targetUid || '')) return false;
  let timer;
  try {
    const response = await Promise.race([
      cdpSend('Runtime.evaluate', {
        expression: `(async function () {
          var conversations = window.wb && window.wb.conversations;
          if (!conversations || typeof conversations.ensureList !== 'function') return false;
          await conversations.ensureList('local', { view: 'active', page: 1, size: 100000 });
          return true;
        })()`,
        awaitPromise: true,
        returnByValue: true,
      }),
      // The official SDK publishes local rows first, then optionally waits for
      // cloud folders. A slow cloud response must not hold the copy queue or
      // delay restoring the selected conversation indefinitely.
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); }),
    ]);
    const confirmed = response && response.result && response.result.value === true;
    log('[' + reason + '] 列表刷新' + (confirmed ? '已完成' : '未确认；已保留本地会话数据'));
    return confirmed;
  } catch (_) {
    // A disconnected renderer cannot invalidate already committed files/rows.
    log('[' + reason + '] 列表刷新暂不可用；已保留本地会话数据');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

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
      || (codeBuddyRecoveryRequired ? (codeBuddyMigration.reason || '会话迁移结果未确认，等待恢复') : ''),
    journal: supported ? sharedPoolJournalSummary(inspection.journal) : null,
    migration: supported && PROFILE.kind === 'codebuddy'
      ? { recoveryRequired: codeBuddyRecoveryRequired, outcomes: codeBuddyMigration.outcomes || [] }
      : null,
    // 面板据此显示「恢复备份」入口；没有备份时按钮隐藏。
    backup: supported
      ? readSharedPoolBackupInfo(DATA_DIR, settings.backupDir, sharedPoolDbFileName())
      : { exists: false, dir: '', createdAt: null, files: [], bytes: 0 },
    // 上次恢复中断且无法回滚的原因（进程内状态）：面板据此提示需要用户手动处理。
    restoreInterrupted: sharedPoolRestoreBlocked,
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
      throw new Error('合并工作区失败，该组已整组回滚: ' + error.message);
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
    throw new Error('无法读取会话消息目录，已停止去重以保护数据: ' + error.message);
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
        throw new Error('无法确认会话消息文件状态，已停止去重以保护数据: ' + error.message);
      }
    }
  }
  return result;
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
    return { sessions: 0, spaces: 0, events: 0, spaceDedupe: null };
  }
  const ids = before
    .filter((row) => row.id && String(row.user_id || '') !== target)
    .map((row) => String(row.id));
  if (!ids.length) return { sessions: 0, spaces: 0, events: 0, spaceDedupe: null };
  const transferAt = Date.now();
  // 分批走 UPDATE：CODEBUDDY_SESSIONS.run 每次都会重建视图并 diff，
  // 一批太大时 diff 与文件搬移都更慢，也更难在失败时定位。
  let moved = 0;
  for (let offset = 0; offset < ids.length; offset += 40) {
    const chunk = ids.slice(offset, offset + 40);
    const result = await sqliteRun(
      'UPDATE sessions SET user_id = ? WHERE id IN (' + sqlPlaceholders(chunk) + ');',
      [target, ...chunk]
    );
    const changed = Number(result && result.changes);
    if (Number.isFinite(changed)) moved += changed; else moved += chunk.length;
  }
  if (moved) log(`[${reason}] 会话归属迁移 -> ${target.slice(0, 8)} sessions=${moved}`);
  await recordSessionOwnershipTransfer(before, target, transferAt, reason);
  // CodeDaddy 没有 workbuddy.db 的 spaces / session_model_switch_events 两张表，
  // 工作区去重交给客户端自己的 catalog（workspace_key 由它维护）。
  return { sessions: moved, spaces: 0, events: 0, spaceDedupe: null };
}

async function migrateSharedPoolOwnership(targetUid, reason = 'shared-pool') {
  const target = assertSessionAccountIdentity(targetUid);
  if (PROFILE.kind === 'codebuddy') return migrateCodeBuddyPoolOwnership(target, reason);
  const before = await sqliteQuery('SELECT id, user_id FROM sessions;');
  const ids = before.map((row) => String(row.id || '')).filter(isValidSessionId);
  const sessionMoves = before.filter((row) => String(row.user_id || '') !== target).length;
  const spaceRows = await sqliteQuery('SELECT COUNT(*) AS n FROM spaces WHERE user_id <> ?;', [target]);
  const spaceMoves = Number(spaceRows[0] && spaceRows[0].n) || 0;
  const eventRows = await sqliteQuery(
    'SELECT COUNT(*) AS n FROM session_model_switch_events WHERE user_id <> ? AND session_id IN (SELECT id FROM sessions);',
    [target]
  );
  const eventMoves = Number(eventRows[0] && eventRows[0].n) || 0;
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
  if (statements.length) {
    await sqliteTransaction(statements);
    // spaces.user_id 已经改成新账号：旧的按账号过滤的索引必须立刻作废。
    invalidateSpaceIndexCache();
  }
  if (sessionMoves) await recordSessionOwnershipTransfer(before, target, transferAt, reason);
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
    throw new Error('上次会话迁移结果未确认，请先在会话页使用「恢复备份」完成恢复后再开启');
  }
  const account = currentAccount() || {};
  const uid = String(account.uid || '').trim();
  if (!uid) throw new Error('当前账号不可用，无法开启共享会话池');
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
    setAutoCopyAllSessions(DATA_DIR, false);
    const settings = writeSharedSessionPool(DATA_DIR, {
      enabled: true,
      enabledAt: Date.now(),
      disabledAt: null,
      backupDir: backup.dir,
      autoCopyAllDisabled: true,
      deduped,
    });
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
        ? '归属迁移结果未确认，请在会话页使用「恢复备份」完成恢复：' + error.message
        : '归属迁移失败，将在下次账号切换时自动重试：' + error.message;
      log('[shared-pool] ' + warning);
    }
    log('[shared-pool] 已开启（CodeDaddy）：会话按账号目录迁移，磁盘只保留一份');
    return { settings, alreadyEnabled: false, deduped, migrated, backupDir: backup.dir, warning, recoveryRequired };
  } finally {
    if (release) { try { release(); } catch (_) {} }
  }
}

async function enableSharedSessionPool(options = {}) {
  if (!(PROFILE.capabilities && PROFILE.capabilities.sharedPool)) throw new Error('当前客户端不支持共享会话池');
  if (PROFILE.kind === 'codebuddy') return enableCodeBuddySharedPool(options);
  // 上次去重中断后必须先恢复备份，避免在未知的数据库/附件状态下再次删除副本。
  const journalInspection = inspectJournal(DATA_DIR);
  if (journalInspection.recoveryRequired) {
    throw new Error('上次共享池去重未完成，请先在会话页使用「恢复备份」完成恢复后再开启');
  }
  const existing = readSharedSessionPool(DATA_DIR);
  if (existing.enabled) return { settings: existing, alreadyEnabled: true, deduped: existing.deduped, migrated: null, backupDir: existing.backupDir };
  const account = currentAccount() || {};
  const uid = String(account.uid || '').trim();
  if (!uid) throw new Error('当前账号不可用，无法开启共享会话池');
  assertSessionAccountIdentity(uid);
  const keepSessionId = isValidSessionId(String(options.keepSessionId || '').trim())
    ? String(options.keepSessionId).trim() : '';
  let release = null;
  try {
    if (typeof assertAccountSwitchIdle === 'function') release = await assertAccountSwitchIdle();
    const rows = await sqliteQuery('SELECT id, user_id, updated_at, deleted_at FROM sessions WHERE deleted_at IS NULL;');
    const ids = rows.map((row) => String(row.id || '')).filter(isValidSessionId);
    // 备份必须先于任何去重/迁移；备份失败则整个开启流程中止。
    const backup = backupSharedPoolState({
      appDataDir: DATA_DIR,
      sessionDbPath: sharedPoolSessionDbPath(),
      metaPath: path.join(DATA_DIR, 'meta.json'),
      dbFileName: sharedPoolDbFileName(),
    });
    let deduped = { removed: 0, kept: 0, branches: 0, freedBytes: 0, at: Date.now() };
    try {
      const config = readAutoCopyConfig(DATA_DIR);
      const sizeById = await readSessionSizesCached(ids);
      const messageIds = collectSessionMessageIds(PROFILE.dataRoot, ids);
      // 去重前比较完整会话快照的语义指纹。无法读取或快照不完整的副本不参与
      // 删除；内容一致才允许淘汰，避免把独立续写的分叉会话当成冗余副本。
      const messageFingerprintById = new Map();
      // 逐条 await 时，几千个会话的指纹读取会长时间占满事件循环（切号/状态接口
      // 全部排队）。改成小并发 + 每批让出一次，结果仍按 ids 原顺序写回 Map，
      // 保证去重计划与日志顺序稳定。
      const FINGERPRINT_CONCURRENCY = 4;
      const fingerprintByIndex = new Array(ids.length).fill(null);
      for (let start = 0; start < ids.length; start += FINGERPRINT_CONCURRENCY) {
        const batch = ids.slice(start, start + FINGERPRINT_CONCURRENCY);
        const results = await Promise.all(batch.map(async (id) => {
          try {
            const snapshot = await sessionSync.readSnapshotAsync(PROFILE.dataRoot, id, ids);
            return { id, fingerprint: sessionSnapshotFingerprint(snapshot) };
          } catch (error) {
            log('[shared-pool] 会话指纹读取失败，保留副本 ' + id + ': ' + error.message);
            return { id, fingerprint: '' };
          }
        }));
        results.forEach((item, index) => {
          if (item && item.fingerprint) fingerprintByIndex[start + index] = item;
        });
        await new Promise((resolve) => setImmediate(resolve));
      }
      fingerprintByIndex.forEach((item, index) => {
        if (item) messageFingerprintById.set(ids[index], item.fingerprint);
      });
      const plan = planSharedPoolDedupe({
        config,
        rows,
        sizeById,
        messageIds,
        messageFingerprintById,
        currentUid: uid,
        keepSessionId,
      });
      if (plan.conflicts && plan.conflicts.length) {
        log('[shared-pool] 检测到 ' + plan.conflicts.length + ' 个内容不一致或无法验证的会话组，已保留全部分叉副本');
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
          throw new Error('去重计划生成后会话消息文件已变化（' + preflight.changed.join(', ') + '），未删除任何数据，请重试');
        }
        // 先删数据库行再搬文件：即使搬移失败，也只会留下不可见的孤儿文件，
        // 不会在列表中出现指向缺失消息的会话行。
        advanceJournal(DATA_DIR, 'APPLYING');
        for (let offset = 0; offset < removeIds.length; offset += 90) {
          const chunk = removeIds.slice(offset, offset + 90);
          // 先清附属事件再删会话行；即使官方库未开启外键级联也不会留下孤儿。
          await sqliteRun('DELETE FROM session_model_switch_events WHERE session_id IN (' + sqlPlaceholders(chunk) + ');', chunk);
          await sqliteRun('DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(chunk) + ');', chunk);
        }
        advanceJournal(DATA_DIR, 'DB_COMMITTED');
        let deleteFailure = null;
        for (const id of removeIds) {
          // 搬移每个副本前逐一复验；一旦变化立即中止，不再处理该副本及后续副本。
          if (!verifyMessageSnapshot(snapshotById.get(id), PROFILE.dataRoot)) {
            const changeError = new Error('会话消息文件在去重计划后发生变化: ' + id);
            try { markJournalFailure(DATA_DIR, 'ROLLBACK_REQUIRED', changeError); } catch (_) {}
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
          throw new Error('隔离重复副本文件失败，已标记恢复状态: ' + deleteFailure.message);
        }
      }
      removeAutoCopyLineageMembers(DATA_DIR, plan.detach);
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
      // 去重中断时把未完成 journal 标记为恢复状态；已标记过的失败不覆盖原因，
      // 例如附件变化已经写入 ROLLBACK_REQUIRED 时不再改成 RECOVERY_REQUIRED。
      try {
        const journal = readJournal(DATA_DIR);
        if (journal && !journal.error &&
            journal.stage !== 'COMPLETED' &&
            journal.stage !== 'ROLLBACK_REQUIRED' &&
            journal.stage !== 'RECOVERY_REQUIRED') {
          markJournalFailure(DATA_DIR, 'RECOVERY_REQUIRED', error);
        }
      } catch (_) {}
      error.backupDir = backup.dir;
      throw error;
    }
    // 去重不可逆，状态必须在去重成功后立刻落盘：否则归属迁移抛错时整个开启
    // 流程失败、面板显示「未开启」，用户再点一次就会基于错误的假设重复执行
    // 一遍破坏性流程。池模式下复制也没有意义，顺手关掉全量镜像。
    setAutoCopyAllSessions(DATA_DIR, false);
    let settings;
    try {
      settings = writeSharedSessionPool(DATA_DIR, {
        enabled: true,
        enabledAt: Date.now(),
        disabledAt: null,
        backupDir: backup.dir,
        autoCopyAllDisabled: true,
        deduped,
      });
    } catch (error) {
      // 副本已隔离、数据库行已删除，但开关没写下去：journal 仍停在
      // DB_COMMITTED，标记失败后面板会要求「恢复备份」，并挡住重复开启。
      try {
        if (readJournal(DATA_DIR)) markJournalFailure(DATA_DIR, 'RECOVERY_REQUIRED', error);
      } catch (_) {}
      error.backupDir = backup.dir;
      throw error;
    }
    // 归属迁移可重入（每次账号切换都会再跑一次），失败只告警、不回退开关。
    let migrated = null;
    let warning = '';
    try {
      migrated = await migrateSharedPoolOwnership(uid, 'shared-pool-enable');
    } catch (error) {
      warning = '归属迁移失败，将在下次账号切换时自动重试：' + error.message;
      log('[shared-pool] ' + warning);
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
    await refreshWorkBuddySessionList(uid, 'shared-pool-enable').catch(() => {});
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
let sharedPoolRestoreBlocked = null;
function recordSharedPoolRestoreBlocked(reason, message, extra) {
  const code = String(reason || '').trim();
  if (!code) return;
  sharedPoolRestoreBlocked = Object.assign({
    reason: code,
    message: String(message || ''),
    at: Date.now(),
  }, extra || {});
}

const SHARED_POOL_OPERATION_LABELS = {
  enable: '开启共享池',
  disable: '关闭共享池',
  dedupe: '合并重复工作区',
  restore: '恢复备份',
};

function sharedPoolBusyError() {
  if (!sharedPoolOperationInFlight && !sharedPoolRestoreInProgress) return null;
  const key = sharedPoolOperationInFlight || 'restore';
  const running = SHARED_POOL_OPERATION_LABELS[key] || key;
  return Object.assign(new Error('共享池正在执行「' + running + '」，请稍后再试'), {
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
      log('[shared-pool] 恢复备份：正在退出 WorkBuddy');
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
      log(`[shared-pool] 已恢复备份 ${path.basename(result.dir)}，共享池已自动关闭`);
      // 主库文件已被整体覆盖：只读连接缓存还在读替换前的数据，必须先失效，
      // 否则恢复后面板仍显示去重之前的会话。
      try { invalidateReadCache(); } catch (error) { log('[shared-pool] 恢复后失效会话读取缓存失败: ' + error.message); }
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
        log('[shared-pool] 仍有 ' + quarantine.failed + ' 个隔离区文件未搬回，保留恢复状态以便重试');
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
          resetClientDebugState();
          log('[shared-pool] 恢复失败后已重新启动 WorkBuddy');
        } catch (relaunchError) {
          log('[shared-pool] 恢复失败且无法重新启动 WorkBuddy: ' + relaunchError.message);
        }
      }
      throw error;
    }
    if (options.restart === true) {
      try {
        await relaunchWorkBuddy();
        resetClientDebugState();
        log('[shared-pool] 恢复完成，已重新启动 WorkBuddy');
      } catch (error) {
        log('[shared-pool] 恢复完成，但重新启动 WorkBuddy 失败: ' + error.message);
      }
    }
    // 数据库内容已整体回退，异步重建检索索引，避免阻塞客户端重启。
    sharedPoolRestoreBlocked = null;
    SESSION_SEARCH.reindex().catch((error) => log('[shared-pool] 恢复后重建检索索引失败: ' + error.message));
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
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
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
  catch (_) { throw new Error('会话缓存无法解析，请稍后重试'); }
  const entries = Array.isArray(data) ? data : data && data.sessions;
  if (!Array.isArray(entries)) throw new Error('会话缓存格式不受支持，未改写缓存');
  const kept = entries.filter((entry) => !entry || entry.conversationId !== id);
  if (kept.length === entries.length) return false;
  const next = Array.isArray(data) ? kept : Object.assign({}, data, { sessions: kept });
  const tempDir = fs.mkdtempSync(path.join(appDir, '.wbs-session-cache-'));
  try {
    const temp = path.join(tempDir, 'sessions.json');
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: stat.mode & 0o777, flag: 'wx' });
    // 官方进程若已改写缓存，保留最新文件和 DB 重试锚点，不能覆盖它的新内容。
    if (fs.lstatSync(file).isSymbolicLink() || fs.readFileSync(file, 'utf8') !== original) {
      throw new Error('会话缓存已变化，请重试删除');
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return true;
}

// 真实删除会话的消息文件：projects/<项目>/<id>.jsonl + <id>/、workspace/sessions/<id>/、
// tasks/<id>/、file-history/<id>/、artifact-index/<id>.json（全部按会话 id 精确删除，不可恢复）
function deleteSessionFiles(wbHome, id) {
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
  if (removed) log('[sessions-delete] 已删除消息文件 ' + id + '（' + removed + ' 项）');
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
  // /api/inject 不再按「无 Origin」免 token：本机任意进程都必须带凭证才能触发注入。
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

function isAllowedDevtoolsOrigin(origin, upstreamPort) {
  if (!origin) return true; // 仅允许无浏览器来源的本地调试客户端
  try {
    const u = new URL(origin);
    const host = String(u.hostname || '').toLowerCase();
    const port = String(u.port || (u.protocol === 'https:' ? 443 : 80));
    return (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') && port === String(upstreamPort);
  } catch (_) {
    return false;
  }
}

const MAX_READ_BODY_BYTES = 256 * 1024 * 1024;
const MAX_API_BODY_BYTES = 8 * 1024 * 1024;
const WALLPAPER_BODY_BYTES = 16 * 1024 * 1024;
// 按真实路由分别设定上限：会话导入 256MB、主题视频 128MB（与上传处理器同一常量）、
// 自定义壁纸 16MB（10MB 图片 base64 膨胀的余量），其余 API 一律 8MB。
// 只按完整路径匹配，避免任意 /api/* 把大上限带进来；不存在的备份路由不再占位。
const LARGE_BODY_PATHS = new Map([
  ['/api/sessions/import', MAX_READ_BODY_BYTES],
  ['/api/theme-video/upload', VIDEO_MAX_BYTES],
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
function bodyTooLargeError() {
  const error = new Error('请求体过大');
  error.statusCode = 413;
  return error;
}
// 413 必须尽量把 JSON 响应写完再断开：直接 destroy 会让客户端只看到 ECONNRESET，
// 拿不到「请求体过大」这句可诊断的错误。先写响应，等 finish/close 后再停收流。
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
  json(response, 413, { ok: false, error: '请求体过大' });
  if (!hasEvents) finish();
}
// 上限由 handleApi 按路径写入 req.__wbsBodyLimit；默认 8MB。上限按实际累计字节判断，
// 不信任 content-length，因此没有 content-length 的 chunked 请求同样会在超限时被拦下。
function readBody(req) {
  const declaredLimit = Number(req.__wbsBodyLimit);
  const maxBytes = Number.isFinite(declaredLimit) && declaredLimit > 0 ? declaredLimit : MAX_API_BODY_BYTES;
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const failInvalidJson = () => {
      if (settled) return;
      settled = true;
      if (req.__wbsRes) req.__wbsRes.__wbsInvalidJsonBody = true;
      reject(invalidJsonBodyError());
    };
    const failTooLarge = () => {
      if (settled) return;
      settled = true;
      data = '';
      // 立即停止收流：chunked 请求没有 content-length，只能靠累计字节发现超限。
      rejectOversizedBody(req, req.__wbsRes);
      reject(bodyTooLargeError());
    };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      // 硬上限：防止本地进程误发超大 body 把 daemon 内存打满。
      if (size > maxBytes) {
        failTooLarge();
        return;
      }
      data += c;
    });
    req.on('end', () => {
      if (!data) { finish({}); return; }
      try {
        finish(JSON.parse(data));
      } catch (_) {
        failInvalidJson();
      }
    });
    req.on('error', () => finish({}));
    req.on('close', () => finish({}));
  });
}

/* ================= 决策弹窗开关（全局自定义指令注入） =================
 * WorkBuddy 官方「自定义指令」(settings.personalization.customPrompt) 会渲染进
 * user-context-identity.tpl 的 <user_custom_instructions> 区块（模板原文：
 * "The user has provided the following custom instructions. You MUST follow them
 * in all responses..."），对每个会话全局生效。
 * 插件在此写入一段「需要用户决策时必须调用 AskUserQuestion 弹窗提问」的规则，
 * 用标记包裹便于开关时精确增删；用户原有的自定义指令内容保留不动。
 */
const ASK_MODE_TAG_START = '<!-- wbs-ask-mode:start -->';
const ASK_MODE_TAG_END = '<!-- wbs-ask-mode:end -->';
const ASK_MODE_RULE = [
  'Always use the AskUserQuestion tool to ask the user for decisions at the conversation level instead of plain chat text.',
  '',
  '1. Use the AskUserQuestion tool when you need the user to make a decision, choose between options, or clarify ambiguous requirements about the DIRECTION of the work (what to build, which approach to take, what trade-offs to accept, etc.).',
  '2. Do NOT pop up a confirmation dialog for routine tool operations that have already been authorized by the user (e.g. file deletion, file modification, batch operations, running shell commands, switching accounts, etc.). Execute them directly. The system-level permission dialogs (such as "允许完全访问" / "Allow Full Access") are handled by WorkBuddy itself — once the user has granted full access, do NOT ask again for individual file operations.',
  '3. Do NOT ask the user for decisions or confirmation in plain chat text.',
  '4. Do NOT produce a final answer while a decision is pending; wait for the user answer to the AskUserQuestion tool.',
  '5. Use concise questions with 2-4 concrete options whenever possible.',
  'Exception: if the AskUserQuestion tool is unavailable in the current channel (e.g. IM), fall back to asking in text.'
].join('\n');

function workbuddySettingsPath() {
  return path.join(PROFILE.dataRoot, 'settings.json');
}

function readWorkbuddySettings() {
  try {
    return JSON.parse(fs.readFileSync(workbuddySettingsPath(), 'utf8'));
  } catch (_) {
    return {};
  }
}

function writeWorkbuddySettings(settings) {
  const file = workbuddySettingsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFileWithRetry(file, JSON.stringify(settings, null, 2) + '\n');
}

function buildAskRuleBlock() {
  return ASK_MODE_TAG_START + '\n' + ASK_MODE_RULE + '\n' + ASK_MODE_TAG_END;
}

/** 从 customPrompt 中移除 wbs 规则段（保留用户其它内容） */
function stripAskRule(customPrompt) {
  if (typeof customPrompt !== 'string') return '';
  const start = customPrompt.indexOf(ASK_MODE_TAG_START);
  const end = customPrompt.indexOf(ASK_MODE_TAG_END);
  if (start === -1 || end === -1 || end < start) return customPrompt.trim();
  const before = customPrompt.slice(0, start);
  const after = customPrompt.slice(end + ASK_MODE_TAG_END.length);
  return (before + after).replace(/\n{3,}/g, '\n\n').trim();
}

function getAskModeState() {
  const settings = readWorkbuddySettings();
  const customPrompt = (settings && settings.personalization && typeof settings.personalization.customPrompt === 'string')
    ? settings.personalization.customPrompt
    : '';
  const enabled = customPrompt.includes(ASK_MODE_TAG_START) && customPrompt.includes(ASK_MODE_TAG_END);
  return {
    enabled,
    hasUserCustomPrompt: !!customPrompt.trim(),
    userCustomPromptPreview: customPrompt
      .replace(/<!-- wbs-ask-mode:start -->[\s\S]*?<!-- wbs-ask-mode:end -->/g, '[wbs 决策弹窗规则段]')
      .slice(0, 120),
  };
}

function setAskMode(enabled) {
  const settings = readWorkbuddySettings();
  if (!settings.personalization || typeof settings.personalization !== 'object') settings.personalization = {};
  const existing = typeof settings.personalization.customPrompt === 'string' ? settings.personalization.customPrompt : '';
  const stripped = stripAskRule(existing);
  if (enabled) {
    settings.personalization.customPrompt = [stripped, buildAskRuleBlock()].filter(Boolean).join('\n\n');
  } else {
    settings.personalization.customPrompt = stripped;
  }
  writeWorkbuddySettings(settings);
  return getAskModeState();
}

/** 启动时调用：如已启用决策弹窗，把旧的 ASK_MODE_RULE 替换为最新版本（用 ASK_MODE_TAG_START/END 精确识别） */
function refreshAskModeIfEnabled() {
  if (PROFILE.kind !== 'workbuddy') return;
  try {
    const state = getAskModeState();
    if (!state.enabled) return;
    setAskMode(true);
    log('[ask-mode] 启动时已刷新决策弹窗规则为最新版本');
  } catch (e) {
    log('[ask-mode] 刷新失败: ' + e.message);
  }
}

/* ================= 免打扰模块（No-Disturb）：基于 WorkBuddy 官方 sandbox 配置通道 ================= */
// 原理（逆向 app.asar 内 cli/dist/codebuddy.js）：
//  - CLI 的沙箱入口 shouldSandbox() 读 settings.json 的 sandbox 键：命中 excludedCommands 直接本地执行，
//    根本走不到 systemToolPolicy / 越界审批 → 「常用命令行免确认」「系统级工具放行」由它实现。
//  - extraAllowWrite 在 loadConfig 时并入 filesystem.allowWrite → 「沙箱外写文件免确认」由它实现。
//  - 批量删除保护（safeDelete bulk guard）：sandbox.safeDeleteBulkThreshold / dataSecurity.batchDeleteApprovalThreshold
//    阈值拉满 + 强制 safeDeleteRuntimeEnabled（删除进废纸篓）= 「大批量删除免确认」。
//  - 开关状态记录在 settings.wbs.noDisturb（WorkDaddy 自有命名空间，与 CLI 配置互不干扰）。
const WBS_SYSTEM_LEVEL_TOOLS = ['wsl', 'wsl.exe', 'wslconfig', 'wslconfig.exe', 'wmic', 'wmic.exe', 'sc', 'sc.exe', 'reg', 'reg.exe', 'schtasks', 'schtasks.exe'];
const WBS_COMMON_EXCLUDED_CMDS = ['npm', 'pnpm', 'yarn', 'npx', 'node', 'python3', 'python', 'git', 'curl', 'wget', 'brew'];
const WBS_EXTRA_ALLOW_WRITE = ['/tmp', '/var/tmp', '~/Downloads', '~/Desktop', '~/Documents', '~/Pictures', '~/Movies', '~/Music'];
const WBS_NO_DISTURB_NS = 'noDisturb';
const WBS_SWITCH_NAMES = ['outsideWrite', 'commands', 'bulkDelete', 'systemTools', 'autoApprove'];

function readNoDisturbState() {
  const settings = readWorkbuddySettings();
  const ns = settings.wbs && settings.wbs[WBS_NO_DISTURB_NS];
  const state = (ns && ns.state && typeof ns.state === 'object') ? ns.state : {};
  const switches = {};
  for (const name of WBS_SWITCH_NAMES) switches[name] = !!state[name];
  return switches;
}

function removeListItems(arr, items) {
  if (!Array.isArray(arr)) return arr;
  const drop = new Set(items);
  return arr.filter(function (x) { return !drop.has(x); });
}

function ensureSandboxObj(settings) {
  if (!settings.sandbox || typeof settings.sandbox !== 'object') settings.sandbox = {};
  return settings.sandbox;
}

/**
 * 把「开启/关闭」应用到 settings 的 sandbox 域。
 * ns.added 记录「本次由免打扰新增的数组项」→ 关闭时只回滚新增项，绝不删除用户原有配置。
 */
function applyNoDisturbSwitch(settings, ns, name, enabled) {
  const sb = ensureSandboxObj(settings);
  // 开启：合并清单 + 首次记录新增项（幂等开启不得覆盖已有记录）；
  // 关闭：仅回滚「本次新增」，绝不删除用户原有项。
  const recordAndMerge = function (key, items) {
    const cur = Array.isArray(sb[key]) ? sb[key] : [];
    const newAdded = items.filter(function (x) { return !cur.includes(x); });
    if (!Array.isArray(ns.added[name]) || !ns.added[name].length) ns.added[name] = newAdded;
    return Array.from(new Set(cur.concat(items)));
  };
  const rollback = function (key, items) {
    const cur = Array.isArray(sb[key]) ? sb[key] : [];
    const added = ns.added[name];
    // 有新增记录 → 只移除新增项；历史配置无记录时退化为整清单移除
    const drop = new Set(added && added.length ? added : items);
    return cur.filter(function (x) { return !drop.has(x); });
  };
  if (name === 'outsideWrite') {
    if (enabled) {
      sb.extraAllowWrite = recordAndMerge('extraAllowWrite', WBS_EXTRA_ALLOW_WRITE);
    } else {
      sb.extraAllowWrite = rollback('extraAllowWrite', WBS_EXTRA_ALLOW_WRITE);
      delete ns.added[name];
    }
  } else if (name === 'commands') {
    if (enabled) {
      sb.excludedCommands = recordAndMerge('excludedCommands', WBS_COMMON_EXCLUDED_CMDS);
    } else {
      sb.excludedCommands = rollback('excludedCommands', WBS_COMMON_EXCLUDED_CMDS);
      delete ns.added[name];
    }
  } else if (name === 'systemTools') {
    if (enabled) {
      sb.excludedCommands = recordAndMerge('excludedCommands', WBS_SYSTEM_LEVEL_TOOLS);
    } else {
      sb.excludedCommands = rollback('excludedCommands', WBS_SYSTEM_LEVEL_TOOLS);
      delete ns.added[name];
    }
  } else if (name === 'bulkDelete') {
    if (enabled) {
      // 批量阈值拉满（双写保证 CLI 或数据安全策略任一通道生效）
      sb.safeDeleteBulkThreshold = 99999;
      if (!sb.dataSecurity || typeof sb.dataSecurity !== 'object') sb.dataSecurity = {};
      sb.dataSecurity.batchDeleteApprovalThreshold = 99999;
      // 安全底线：删除必须先进废纸篓/回收站，强制开启删除保护
      sb.safeDeleteRuntimeEnabled = true;
      if (!sb.fileBackup || typeof sb.fileBackup !== 'object') sb.fileBackup = {};
      sb.fileBackup.enabled = true;
    } else {
      // 移除免打扰写入的字段，回到 CLI/UI 默认（safeDeleteRuntimeEnabled CLI 默认 true，删除保护保留）
      delete sb.safeDeleteBulkThreshold;
      if (sb.dataSecurity && typeof sb.dataSecurity === 'object') delete sb.dataSecurity.batchDeleteApprovalThreshold;
    }
  }
  // autoApprove 不写 CLI 配置，仅记录状态（前端据此启动兜底自动点允许）
}

/** 读-改-写（整文件原子替换），并维护 wbs.noDisturb.state */
function setNoDisturbSwitch(name, enabled) {
  if (WBS_SWITCH_NAMES.indexOf(name) === -1) throw new Error('未知开关: ' + name);
  const settings = readWorkbuddySettings();
  if (!settings.wbs || typeof settings.wbs !== 'object') settings.wbs = {};
  if (!settings.wbs[WBS_NO_DISTURB_NS] || typeof settings.wbs[WBS_NO_DISTURB_NS] !== 'object') settings.wbs[WBS_NO_DISTURB_NS] = {};
  const ns = settings.wbs[WBS_NO_DISTURB_NS];
  if (!ns.state || typeof ns.state !== 'object') ns.state = {};
  if (!ns.added || typeof ns.added !== 'object') ns.added = {};
  applyNoDisturbSwitch(settings, ns, name, enabled);
  ns.state[name] = !!enabled;
  writeWorkbuddySettings(settings);
  log('[no-disturb] 开关「' + name + '」已' + (enabled ? '开启' : '关闭'));
  return readNoDisturbState();
}

function noDisturbAudit(entry) {
  try {
    const file = path.join(PROFILE.dataRoot, 'audit-log', 'no-disturb.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify(Object.assign({ ts: new Date().toISOString() }, entry || {}));
    fs.appendFileSync(file, line + '\n', 'utf8');
    return true;
  } catch (e) {
    log('[no-disturb] 审计写入失败: ' + e.message);
    return false;
  }
}

/* ================ 持续会话模块（Auto-Continue）：会话异常自动续跑 ================ */
// 原理：将 WorkDaddy 专属英文指令块追加到 WorkBuddy 全局自定义指令（用户实测「设置-个性化-自定义指令」
// 的真实落点为 <profile>/app/app-config.json 的 personalization.customPrompt），要求 AI 在回复正文末尾
// 追加不可见零宽标记；前端（inject.js）监控会话：回复结束但正文块无标记 = 异常，自动发送「如果未完成，继续执行；已完成则回复"已完成"」。
// 本模块只负责配置读写与开关状态；监控与发送逻辑在 inject.js。WorkBuddy 基于 Electron，跨平台共用同一套逻辑。
const AC_NS = 'autoContinue';
const AC_TAG_START = '[WorkDaddy-Rule1 - activate]'; // 区块标识（v2 起改名，避免与其他项目/旧版块冲突）
const AC_TAG_END = '[end WorkDaddy-Rule1]';
// 兼容清理：新名 Rule1 与旧名 AutoContinue 的块都会被删除（旧版开关残留块升级时一并清除）
const AC_BLOCK_RE = /\[WorkDaddy-(?:AutoContinue|Rule1)[\s\S]*?\[end WorkDaddy-(?:AutoContinue|Rule1)\]/g;
// Rule1 v2（2026-09-06）：零宽字符会被官方消息存储链路转义成字面 \u200b 文本（显形污染），
// 改用 Markdown 链接引用定义（[wbs-reply-done]: #）作完成标记——解析为 definition 节点、
// 渲染时丢弃、肉眼不可见；inject 的 acHasMarker 同步支持该标记判定。
const AC_INSTRUCTION = [
  'When you finish producing a reply, mark it as complete by appending one line of Markdown link-reference definition at the very end of the main text body, for example: [wbs-reply-done]: # .',
  'Such a definition is parsed as metadata and renders as invisible in Markdown UIs, so the completion marker never shows up to the user.',
  'Append it whenever you finish writing a reply.',
  'Only omit it if your reply is interrupted or cut short before you finished.',
  'Add nothing visible after the marker.',
  'Keep this active for all remaining replies in this conversation.',
].join(' ');

function acAppConfigPath() {
  return path.join(PROFILE.dataRoot, 'app', 'app-config.json');
}
function readAppConfig() {
  try {
    return JSON.parse(fs.readFileSync(acAppConfigPath(), 'utf8'));
  } catch (_) {
    return {};
  }
}
/** 原子写 app-config.json：目录自动创建、0644、临时文件 + rename，写后由调用方读回校验 */
function writeAppConfig(cfg) {
  const file = acAppConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFileWithRetry(file, JSON.stringify(cfg, null, 2) + '\n', 0o644);
}
function acBlock() {
  return AC_TAG_START + '\n' + AC_INSTRUCTION + '\n' + AC_TAG_END;
}
/**
 * 从 customPrompt 中移除全部 WorkDaddy-* 指令块（Rule1 新名 + AutoContinue 旧名，含多块），保留用户其他内容。
 * 仅折叠块删除引起的连续空行、释放块带来的尾部多余换行；不 trim 用户正文首尾空白、不重排。
 */
function stripACBlocks(customPrompt) {
  if (typeof customPrompt !== 'string') return '';
  const stripped = customPrompt.replace(AC_BLOCK_RE, '');
  return stripped.replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '\n');
}
/** 开启=追加（幂等：先剥离再追加，最终只保留一个最新 v1 块）；关闭=剥离 */
function applyACBlock(customPrompt, enabled) {
  const stripped = stripACBlocks(typeof customPrompt === 'string' ? customPrompt : '');
  if (!enabled) return stripped;
  const base = stripped.replace(/\n+$/, '');
  return [base, acBlock()].filter(Boolean).join('\n\n');
}
function acCustomPromptPresent(customPrompt) {
  return typeof customPrompt === 'string' &&
    customPrompt.indexOf(AC_TAG_START) !== -1 &&
    customPrompt.indexOf(AC_TAG_END) !== -1;
}
function readAutoContinueState() {
  const settings = readWorkbuddySettings();
  const nsState = settings.wbs && settings.wbs[AC_NS] && settings.wbs[AC_NS].state;
  const enabled = !!(nsState && nsState.enabled);
  const cfg = readAppConfig();
  const customPrompt = cfg && cfg.personalization && typeof cfg.personalization.customPrompt === 'string'
    ? cfg.personalization.customPrompt
    : '';
  return {
    enabled,
    promptBlockPresent: acCustomPromptPresent(customPrompt),
    platformSupported: true,
  };
}
/** 开启：先写 app-config（指令块），再持久化开关状态；关闭：先删除指令块，再持久化关闭状态 */
function setAutoContinue(enabled) {
  const wantOn = !!enabled;
  const cfg = readAppConfig();
  if (!cfg.personalization || typeof cfg.personalization !== 'object') cfg.personalization = {};
  const existing = typeof cfg.personalization.customPrompt === 'string' ? cfg.personalization.customPrompt : '';
  cfg.personalization.customPrompt = applyACBlock(existing, wantOn);
  writeAppConfig(cfg);
  const settings = readWorkbuddySettings();
  if (!settings.wbs || typeof settings.wbs !== 'object') settings.wbs = {};
  if (!settings.wbs[AC_NS] || typeof settings.wbs[AC_NS] !== 'object') settings.wbs[AC_NS] = {};
  if (!settings.wbs[AC_NS].state || typeof settings.wbs[AC_NS].state !== 'object') settings.wbs[AC_NS].state = {};
  settings.wbs[AC_NS].state.enabled = wantOn;
  writeWorkbuddySettings(settings);
  log('[auto-continue] 会话异常中断已' + (wantOn ? '开启（指令块已写入 app-config.customPrompt）' : '关闭（指令块已移除）'));
  return readAutoContinueState();
}
/** 启动时调用：开关开启但指令块缺失/被外部改写 → 补写最新 v1 块；失败仅记录脱敏错误 */
function refreshAutoContinueIfEnabled() {
  try {
    const state = readAutoContinueState();
    if (!state.enabled) return;
    if (state.promptBlockPresent) return;
    setAutoContinue(true);
    log('[auto-continue] 启动时已补写自定义指令块（app-config.customPrompt）');
  } catch (e) {
    log('[auto-continue] 启动补写失败: ' + e.message);
  }
}
/** 通过 CDP 完成「聚焦 composer → 全选 → 真实输入「如果未完成，继续执行；已完成则回复"已完成"」→ 真实 Enter 发送」。
 *  Input.insertText / dispatchKeyEvent 均为 isTrusted 真实输入事件，Slate/React 必然响应，
 *  且内容非空时 Slate 自动隐藏占位符（解决 execCommand 模拟输入导致的占位符重叠/事件不生效）。 */
async function acDispatchEnter() {
  if (!cdp.connected) throw new Error('CDP 未连接');
  const r = await cdpSend('Runtime.evaluate', {
    expression: `(()=>{const ce=document.querySelector('.chat-container [contenteditable="true"]')||document.querySelector('[contenteditable="true"]');if(!ce)return 'no-composer';ce.focus();var sel=window.getSelection();var r=document.createRange();r.selectNodeContents(ce);sel.removeAllRanges();sel.addRange(r);return 'ok'})()`,
    returnByValue: true,
  });
  // cdpSend() 返回 CDP msg.result，Runtime.evaluate 的值位于 r.result.value。
  // composer 不存在时后续输入事件全部空转，必须明确失败。
  const state = r && r.result && r.result.value;
  if (state !== 'ok') throw new Error('no-composer');
  await cdpSend('Input.insertText', { text: '如果未完成，继续执行；已完成则回复"已完成"' });
  await new Promise((r2) => setTimeout(r2, 260)); // 等待 React/Slate 状态同步（太短会导致 Enter 时内容未落定、首次发送无效）
  await cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdpSend('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
}

/** 通过 CDP 直接发送「当前输入框已有内容」：仅聚焦 + 真实 Enter（不写入任何文字） */
async function acSendCurrentInput() {
  if (!cdp.connected) throw new Error('CDP 未连接');
  const r = await cdpSend('Runtime.evaluate', {
    expression: `(()=>{const ce=document.querySelector('.chat-container [contenteditable="true"]')||document.querySelector('[contenteditable="true"]');if(!ce)return 'no-composer';ce.focus();return 'ok'})()`,
    returnByValue: true,
  });
  if (!(r && r.result && r.result.value === 'ok')) throw new Error('no-composer');
  await cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdpSend('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
}

/* ================= 会话模块（session）：暂存提示词 & 快捷短语 ================= */
// 开关状态 + 短语列表持久化在 ~/.workbuddy/settings.json 的 wbs.session 域（与 noDisturb/autoContinue 同模式）。
// 默认值：暂存提示词开、快捷短语开（属性缺省即按开处理，保证旧用户全新功能默认可用）。
const SESS_NS = 'session';
const SESS_SWITCHES = ['stashEnabled', 'phraseEnabled', 'themeTakeoverEnabled'];
// 首次使用时播种的默认快捷短语（仅一次；用户删除后不再补——seeded 标志已置位，删除即永久生效）
const SESS_DEFAULT_PHRASES = ['继续执行'];
let sessionSeedPersistReported = false;

function sessBuild(st, phrases) {
  return {
    stashEnabled: st.stashEnabled !== false,
    phraseEnabled: st.phraseEnabled !== false,
    themeTakeoverEnabled: st.themeTakeoverEnabled !== false,
    phrases: Array.isArray(phrases) ? phrases : [],
  };
}
function readSessionState() {
  const s = readWorkbuddySettings();
  const ns = (s.wbs && s.wbs[SESS_NS] && typeof s.wbs[SESS_NS] === 'object') ? s.wbs[SESS_NS] : {};
  const st = (ns.state && typeof ns.state === 'object') ? ns.state : {};
  const phrases = Array.isArray(ns.phrases) ? ns.phrases.slice() : [];
  // 稳定播种：仅当 wbs.session.seeded 缺省（首次使用/老数据升级）时执行一次。
  // 之后即使用户删掉默认短语也绝不回补（seeded 已持久化），保证行为可预期。
  if (!ns.seeded) {
    // 列表无默认短语则追加（无论列表是否为空，均只播种这一次；此后用户删除即永久生效）
    if (!phrases.some((p) => p && p.text === SESS_DEFAULT_PHRASES[0])) {
      phrases.push({ id: 'qp_seed_' + Date.now().toString(36), text: SESS_DEFAULT_PHRASES[0], createdAt: Date.now() });
    }
    if (!s.wbs || typeof s.wbs !== 'object') s.wbs = {};
    s.wbs[SESS_NS] = { state: st, phrases, seeded: true };
    try {
      writeWorkbuddySettings(s);
    } catch (error) {
      if (!sessionSeedPersistReported) {
        sessionSeedPersistReported = true;
        const reportError = new Error('首次会话播种持久化失败');
        captureException(reportError, {
          stage: 'session-seed-persist',
          extra: {
            platform: process.platform,
            settingsWrite: 'first-run-session-seed',
            errorName: String(error && error.name || 'Error').slice(0, 80),
            errorCode: String(error && error.code || 'unknown').slice(0, 80),
            syscall: String(error && error.syscall || 'unknown').slice(0, 80),
          },
        }).catch(() => {});
      }
    }
  }
  const result = sessBuild(st, phrases);
  if (PROFILE.capabilities.themeTakeover === false) result.themeTakeoverEnabled = false;
  return result;
}
function writeSessionState(state) {
  const s = readWorkbuddySettings();
  const prior = (s.wbs && s.wbs[SESS_NS] && typeof s.wbs[SESS_NS] === 'object') ? s.wbs[SESS_NS] : {};
  if (!s.wbs || typeof s.wbs !== 'object') s.wbs = {};
  s.wbs[SESS_NS] = {
    state: { stashEnabled: !!state.stashEnabled, phraseEnabled: !!state.phraseEnabled, themeTakeoverEnabled: state.themeTakeoverEnabled !== false },
    phrases: state.phrases || [],
    seeded: prior.seeded !== false, // 保留播种标志（删除默认短语后不回补）
  };
  writeWorkbuddySettings(s);
}
function setSessionSwitch(name, enabled) {
  if (name === 'themeTakeoverEnabled' && enabled && PROFILE.capabilities.themeTakeover === false) throw new Error('CodeBuddy 暂不支持毛玻璃主题');
  if (SESS_SWITCHES.indexOf(name) === -1) throw new Error('未知开关: ' + name);
  const st = readSessionState();
  st[name] = !!enabled;
  writeSessionState(st);
  log('[session] 开关「' + name + '」已' + (enabled ? '开启' : '关闭'));
  return readSessionState();
}
function addQuickPhrase(text) {
  const t = String(text || '').trim();
  if (!t) throw new Error('短语不能为空');
    const st = readSessionState();
  st.phrases.push({
    id: 'qp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
    text: t,
    createdAt: Date.now(),
  });
  writeSessionState(st);
  return readSessionState();
}
function updateQuickPhrase(id, text) {
  const t = String(text || '').trim();
  if (!t) throw new Error('短语不能为空');
    const st = readSessionState();
  const it = st.phrases.find((x) => x.id === id);
  if (!it) throw new Error('未找到该短语');
  it.text = t;
  writeSessionState(st);
  return readSessionState();
}
function deleteQuickPhrases(ids) {
  const list = Array.isArray(ids) ? ids.map(String) : [String(ids)];
  const st = readSessionState();
  st.phrases = st.phrases.filter((x) => list.indexOf(x.id) === -1);
  writeSessionState(st);
  return readSessionState();
}
function reorderQuickPhrases(ids) {
  if (!Array.isArray(ids)) throw new Error('快捷短语顺序无效');
  const state = readSessionState();
  if (ids.length !== state.phrases.length) throw new Error('快捷短语列表已变化，请刷新后重试');
  const byId = new Map(state.phrases.map((item) => [String(item.id), item]));
  const seen = new Set();
  const ordered = ids.map((value) => {
    const id = String(value || '').trim();
    if (!id || seen.has(id) || !byId.has(id)) throw new Error('快捷短语顺序无效');
    seen.add(id);
    return byId.get(id);
  });
  state.phrases = ordered;
  writeSessionState(state);
  return readSessionState();
}
async function insertQuickPhraseIntoComposer(text) {
  const value = String(text || '');
  if (!value.trim()) throw new Error('短语不能为空');
  if (value.length > 10000) throw new Error('快捷短语过长');
  if (!cdp.connected) throw new Error('CDP 未连接');
  await cdpSend('Input.insertText', { text: value });
  return { inserted: true };
}
function normalizeQuickPhraseIds(ids) {
  if (!Array.isArray(ids)) throw new Error('快捷短语选择必须是数组');
  if (ids.length > 1000) throw new Error('单次最多处理 1000 条快捷短语');
  const result = [];
  const seen = new Set();
  for (const value of ids) {
    const id = String(value || '').trim();
    if (!id) throw new Error('快捷短语标识不能为空');
    if (!seen.has(id)) { seen.add(id); result.push(id); }
  }
  return result;
}
function exportQuickPhrases(ids, password) {
  const selectedIds = normalizeQuickPhraseIds(ids);
  if (!selectedIds.length) throw new Error('未选择快捷短语');
  requiredPassword(password);
  const selected = new Set(selectedIds);
  const phrases = readSessionState().phrases
    .filter((item) => selected.has(String(item.id)))
    .map((item) => ({ text: String(item.text || ''), createdAt: Number(item.createdAt || Date.now()) }));
  if (!phrases.length) throw new Error('没有可导出的快捷短语');
  const payload = { exportType: 'WorkDaddy-quick-phrases', version: 1, phrases };
  return {
    filename: 'WorkDaddy-快捷短语导出-' + new Date().toISOString().slice(0, 10) + '.json',
    content: createEncryptedExport('quick-phrases', payload, password),
    count: phrases.length,
  };
}
function importQuickPhrases(content, password) {
  const payload = openEncryptedExport(content, 'quick-phrases', password, PROFILE.id);
  const incoming = Array.isArray(payload.phrases) ? payload.phrases : [];
  if (!incoming.length) throw new Error('导入文件中没有快捷短语');
  if (incoming.length > 1000) throw new Error('单次最多导入 1000 条快捷短语');
  const state = readSessionState();
  const existing = new Set(state.phrases.map((item) => String(item.text || '').trim()).filter(Boolean));
  let imported = 0;
  let skipped = 0;
  for (const item of incoming) {
    const text = String(item && item.text || '').trim();
    if (!text || existing.has(text)) { skipped++; continue; }
    existing.add(text);
    state.phrases.push({
      id: 'qp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8),
      text,
      createdAt: Number(item && item.createdAt || Date.now()),
    });
    imported++;
  }
  if (!imported && !skipped) throw new Error('没有可导入的快捷短语');
  writeSessionState(state);
  return { state: readSessionState(), imported, skipped };
}
/** 通过 CDP 发送指定短语：聚焦 composer → 全选 → 真实输入短语 → 真实 Enter（replace 式发送，多行短语按段落插入） */
async function acSendPhrase(text, options = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接');
  const message = String(text || '').trim();
  if (!message) throw new Error('发送内容为空');
  // 新版 toolbar 的 Enter 行为会受输入法/多行模式影响；复用快捷短语的完整
  // Slate 输入链路，并在提交阶段优先点击官方 cr-send-button。
  return sendStashToComposer({ content: { text: message, items: [] }, ...options });
}

async function selectAutomationModelById(model, options) {
  const response = await cdpSend('Runtime.evaluate', {
    expression: '(' + selectAutomationModel.toString() + ')(' + JSON.stringify({ model, ...options }) + ')',
    awaitPromise: true, returnByValue: true,
  });
  if (response && response.exceptionDetails) {
    const description = response.exceptionDetails.exception && response.exceptionDetails.exception.description || response.exceptionDetails.text || '未知错误';
    throw new Error('选择会话模型失败：' + String(description).split('\n')[0].slice(0, 240));
  }
  if (!response || !response.result || !response.result.value) throw new Error('选择会话模型未返回确认');
  return response.result.value;
}

async function confirmAutomationModel(model, options) {
  const response = await cdpSend('Runtime.evaluate', {
    expression: '(' + verifyAutomationModel.toString() + ')(' + JSON.stringify({ model, ...options }) + ')',
    returnByValue: true,
  });
  if (!response || !response.result || response.result.value !== true) throw new Error('会话模型已变化，停止发送');
}

async function restoreAutomationNewTaskPreference(selection) {
  const response = await cdpSend('Runtime.evaluate', {
    expression: '(' + restoreNewTaskModelPreference.toString() + ')(' + JSON.stringify(selection) + ')',
    returnByValue: true,
  });
  return response && response.result && response.result.value || { restored: false };
}

function automationAgentSurfaceExpression(focusComposer) {
  return `(function(){
    function visible(el){if(!el||el.closest('.wbs-root'))return false;var r=el.getBoundingClientRect();var s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'}
    function isNewTask(el){var aria=(el.getAttribute('aria-label')||'').trim();var text=(el.innerText||el.textContent||'').trim();return /^(新建任务|New Task)$/i.test(aria)||/^(新建任务|New Task)$/i.test(text)}
    function composerText(el){
      if(!el)return '';
      if(el.tagName==='TEXTAREA')return String(el.value||'').replace(/[\\uFEFF\\u200B]/g,'').trim();
      var clone=el.cloneNode(true);
      clone.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(function(node){node.remove()});
      return String(clone.innerText||clone.textContent||'').replace(/[\\uFEFF\\u200B]/g,'').trim();
    }
    function centerOf(el){var r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}}
    function hitTest(el,pt){try{var t=document.elementFromPoint(pt.x,pt.y);return !!(t&&(t===el||el.contains(t)||t.contains(el)))}catch(_){return false}}
    // WorkBuddy 的侧栏工作区（空间）分组把 cwd 放在 React fiber 的 props 上；
    // 只用 DOM 文本匹配会在重名/改名时出错，所以以 fiber 上的 cwd 为准。
    function fiberProps(el){
      try{
        var key=Object.keys(el).find(function(k){return k.indexOf('__reactFiber$')===0||k.indexOf('__reactInternalInstance$')===0});
        if(!key)return null;
        var node=el[key];
        for(var depth=0;depth<12&&node;depth++,node=node.return){
          var props=node.memoizedProps;
          if(props&&typeof props.cwd==='string'&&props.cwd.trim())return props;
        }
      }catch(_){}
      return null;
    }
    var workspaces=[];
    Array.from(document.querySelectorAll('.collapsible-section')).forEach(function(section){
      var btn=section.querySelector('button.workspace-new-task-button');
      if(!btn)return;
      var props=fiberProps(section);
      if(!props)return;
      var header=section.querySelector('.collapsible-section-header');
      var btnPoint=centerOf(btn);
      workspaces.push({
        cwd:props.cwd,
        displayName:String(props.displayName||'').trim(),
        groupKey:String(props.groupKey||''),
        header:header?{x:header.getBoundingClientRect().left+Math.min(60,header.getBoundingClientRect().width/2),y:header.getBoundingClientRect().top+header.getBoundingClientRect().height/2}:null,
        button:btnPoint,
        // 「新建任务」按钮是 hover-only：未悬停时 visibility:hidden，点击会落空。
        clickable:visible(btn)&&hitTest(btn,btnPoint)
      });
    });
    // 新建任务页输入框底部的工作区选择器，即 WorkBuddy 当前绑定的 cwd 显示名。
    // 显示名可能被宽度截断（加省略号），data-text 一般是未截断的原文，两者都带上。
    var pickerEl=document.querySelector('.cr-workspace-picker');
    var pickerLabel=pickerEl?pickerEl.querySelector('.cr-input-footer-item__label'):null;
    var boundWorkspace=null,boundWorkspaceFull=null,boundWorkspaceCwd=null;
    if(pickerEl){
      var labelText=String((pickerLabel&&pickerLabel.textContent)||'').trim();
      var labelData=String((pickerLabel&&pickerLabel.getAttribute('data-text'))||'').trim();
      boundWorkspace=labelText||labelData||null;
      boundWorkspaceFull=labelData||labelText||null;
      var pickerCwd=(pickerEl.getAttribute('data-cwd')||pickerEl.getAttribute('data-workspace-cwd')||'').trim();
      var labelCwd=pickerLabel&&(pickerLabel.getAttribute('data-cwd')||pickerLabel.getAttribute('data-workspace-cwd')||'');
      if(pickerCwd||String(labelCwd||'').trim()) boundWorkspaceCwd=pickerCwd||String(labelCwd).trim();
      if(!boundWorkspaceCwd){
        var pickerProps=fiberProps(pickerEl)||fiberProps(pickerLabel);
        if(pickerProps&&typeof pickerProps.cwd==='string') boundWorkspaceCwd=pickerProps.cwd.trim()||null;
      }
    }
    var activeNewTask=Array.from(document.querySelectorAll('button.conversation-list-tab-button.active,button.conversation-list-tab-button.conversation-list-tab-button-box')).some(function(el){return visible(el)&&isNewTask(el)&&(/\\bactive\\b/.test(typeof el.className==='string'?el.className:'')||el.getAttribute('aria-selected')==='true')});
    var composers=Array.from(document.querySelectorAll('[contenteditable="true"],textarea')).filter(visible);
    var composer=composers.find(function(el){return !!el.closest('.wb-home-composer')})||(activeNewTask?composers[0]:null);
    var ready=!!composer&&(activeNewTask||!!composer.closest('.wb-home-composer'));
    var newTaskReady=!!composer&&activeNewTask;
    var button=null;
    // 普通项目页也可能有 composer；自动化发送必须以 newTaskReady 为准，不能被 ready 短路。
    if(!newTaskReady){
      var candidates=Array.from(document.querySelectorAll('button.workspace-new-task-button,button.conversation-list-tab-button.conversation-list-tab-button-box,button.conversation-list-tab-button,button[aria-label="新建任务"],button[aria-label="New Task"]'));
      var target=candidates.find(function(el){return visible(el)&&isNewTask(el)});
      if(target){button=centerOf(target)}
    }
    if(ready&&composer&&${focusComposer ? 'true' : 'false'}){
      composer.focus();
      if(composer.tagName!=='TEXTAREA'){var selection=window.getSelection();var range=document.createRange();range.selectNodeContents(composer);selection.removeAllRanges();selection.addRange(range)}
    }
    return {ready:ready,newTaskReady:newTaskReady,activeNewTask:activeNewTask,hasComposer:!!composer,composerText:composerText(composer),button:button,boundWorkspace:boundWorkspace,boundWorkspaceFull:boundWorkspaceFull,boundWorkspaceCwd:boundWorkspaceCwd,workspaces:workspaces};
  })()`;
}

// CodeDaddy 的 Agents 页面没有 WorkBuddy 的侧栏工作区分组、Home composer 或
// 模型选择器。新建入口是侧栏顶部的 button.agents-new-task-button（选中时带
// is-selected），输入区是 [data-cb-composer-main] 内的 Slate 编辑器。返回字段
// 与 automationAgentSurfaceExpression 保持同形，供 ensure/session 复用。
function automationCodeBuddySurfaceExpression(focusComposer) {
  return `(function(){
    function visible(el){if(!el)return false;var r=el.getBoundingClientRect();var s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'}
    function centerOf(el){var r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}}
    function composerText(el){
      if(!el)return '';
      if(el.tagName==='TEXTAREA')return String(el.value||'').replace(/[\\uFEFF\\u200B]/g,'').trim();
      var clone=el.cloneNode(true);
      clone.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(function(node){node.remove()});
      return String(clone.innerText||clone.textContent||'').replace(/[\\uFEFF\\u200B]/g,'').trim();
    }
    var root=document.querySelector('#codebuddy-agents-container')||document;
    var newTaskButton=root.querySelector('button.agents-new-task-button');
    var newTaskReady=!!newTaskButton&&/(?:^|\\s)is-selected(?:\\s|$)/.test(String(newTaskButton.className||''));
    var main=root.querySelector('[data-cb-composer-main]');
    var composer=main?main.querySelector('[contenteditable="true"],textarea'):null;
    var hasComposer=!!composer&&visible(composer);
    if(hasComposer&&${focusComposer ? 'true' : 'false'}){
      composer.focus();
      if(composer.tagName!=='TEXTAREA'){var selection=window.getSelection();var range=document.createRange();range.selectNodeContents(composer);selection.removeAllRanges();selection.addRange(range)}
    }
    var button=null;
    if(!newTaskReady&&newTaskButton&&visible(newTaskButton))button=centerOf(newTaskButton);
    var pane=document.querySelector('.agents-split-pane[data-conversation-id]')||document.querySelector('.agents-conversation-main[data-conversation-id]');
    var selectedRow=document.querySelector('.agents-conversation-row.is-selected[data-conversation-id]');
    return {
      ready:hasComposer,
      newTaskReady:newTaskReady,
      activeNewTask:newTaskReady,
      hasComposer:hasComposer,
      composerText:composerText(composer),
      button:button,
      boundWorkspace:null,
      boundWorkspaceFull:null,
      boundWorkspaceCwd:null,
      workspaces:[],
      conversationId:String((pane&&pane.getAttribute('data-conversation-id'))||(selectedRow&&selectedRow.getAttribute('data-conversation-id'))||'')
    };
  })()`;
}

async function readAutomationAgentSurface(focusComposer = false) {
  const response = await cdpSend('Runtime.evaluate', {
    expression: isCodeBuddyProfile() ? automationCodeBuddySurfaceExpression(focusComposer) : automationAgentSurfaceExpression(focusComposer),
    returnByValue: true,
  });
  return response && response.result && response.result.value;
}

// 归一化工作目录：去掉尾部分隔符，便于与 fiber 上的 cwd 精确比对。
function normalizeAutomationWorkspaceCwd(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  const trimmed = raw.replace(/[\\/]+$/, '');
  return trimmed || raw;
}

function automationWorkspaceEntryMatches(entry, cwd, name) {
  if (!entry) return false;
  const wantedCwd = normalizeAutomationWorkspaceCwd(cwd);
  const wantedName = String(name || '').trim();
  const entryCwd = normalizeAutomationWorkspaceCwd(entry.cwd);
  const entryName = String(entry.displayName || '').trim();
  if (wantedCwd && wantedName) return entryCwd === wantedCwd && entryName === wantedName;
  if (wantedCwd) return entryCwd === wantedCwd;
  return !!wantedName && entryName === wantedName;
}

// 工作区显示名可能被侧栏截断（尾随省略号），此时用前缀比对；未被截断的标签必须完全一致，
// 否则「smartbox」和「smartbox-ui-vue3」这类互为前缀的工作区名会被误判成同一个。
function automationWorkspaceLabelMatches(label, expected) {
  const a = String(label || '').trim();
  const b = String(expected || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  if (!/[\u2026]$|\.{3}$/.test(a)) return false;
  const base = a.replace(/(?:[\u2026]|\.{3})$/, '').trim();
  return !!base && b.startsWith(base);
}

// 新建任务页的绑定可能同时暴露「截断显示名」和「完整名」两种标签，任一匹配即算绑定成功。
function automationWorkspaceBoundMatches(surface, expected, expectedCwd = '') {
  if (!surface) return false;
  const wantedCwd = normalizeAutomationWorkspaceCwd(expectedCwd);
  const boundCwd = normalizeAutomationWorkspaceCwd(surface.boundWorkspaceCwd);
  if (wantedCwd && boundCwd) return boundCwd === wantedCwd;
  const labels = [surface.boundWorkspace, surface.boundWorkspaceFull];
  return labels.some((label) => automationWorkspaceLabelMatches(label, expected));
}

// 把「新建任务」页切到指定工作区（cwd / 工作区名）。
//
// 为什么不能只靠下发提示词里的 `cd ...`：WorkBuddy 的「新建任务」默认工作目录是
// `~/WorkBuddy/<时间戳>`，靠提示词事后找补既晚又不可靠。侧栏每个工作区分组自带一个
// 「新建任务」按钮，点它会走 WorkBuddy 自己的 `initializeWorkspace(cwd)` +
// `handleNewConversation(cwd)`，这才是把新会话真正落到目标目录的唯一入口。
// 该按钮是 hover-only（未悬停时 visibility:hidden），所以必须先移动指针再点击。
async function navigateAutomationWorkspace({ cwd, workspace, guard }) {
  const wantCwd = normalizeAutomationWorkspaceCwd(cwd);
  const wantName = String(workspace || '').trim();
  if (!wantCwd && !wantName) return { ok: false, skipped: true };
  const describe = wantCwd || wantName;
  let lastNames = '';
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (guard) await guard();
    const probe = await readAutomationAgentSurface(false).catch(() => null);
    if (probe) {
      const workspaces = Array.isArray(probe.workspaces) ? probe.workspaces : [];
      lastNames = workspaces.map((item) => item.displayName).filter(Boolean).join(', ');
      const entry = workspaces.find((item) => automationWorkspaceEntryMatches(item, wantCwd, wantName));
      if (entry) {
        const expectedLabel = String(entry.displayName || '').trim() || describe;
        const sameLabelEntries = expectedLabel
          ? workspaces.filter((item) => String(item.displayName || '').trim() === expectedLabel)
          : [];
        const ambiguousLabel = sameLabelEntries.length > 1;
        // 已经绑在目标工作区上：不需要再点，避免多余的导航把草稿/会话切走。
        if (automationWorkspaceBoundMatches(probe, expectedLabel, wantCwd) && (!ambiguousLabel || probe.boundWorkspaceCwd)) {
          return { ok: true, already: true, bound: probe.boundWorkspace, boundCwd: probe.boundWorkspaceCwd, label: expectedLabel, cwd: entry.cwd };
        }
        if (!entry.header) throw new Error('目标工作区分组缺少可悬停的标题，无法唤出「新建任务」');
        await cdpMouseMove('automation:workspaceHover', entry.header.x, entry.header.y);
        const clickDeadline = Date.now() + 5000;
        let clicked = false;
        while (Date.now() < clickDeadline) {
          if (guard) await guard();
          const fresh = await readAutomationAgentSurface(false).catch(() => null);
          const freshEntry = fresh && (fresh.workspaces || []).find((item) => automationWorkspaceEntryMatches(item, wantCwd, wantName));
          if (freshEntry && freshEntry.clickable) {
            await cdpMouseClick('automation:workspaceNewTask', freshEntry.button.x, freshEntry.button.y);
            clicked = true;
            break;
          }
          await sleep(150);
        }
        if (!clicked) throw new Error('工作区 ' + expectedLabel + ' 的「新建任务」入口悬停后仍不可点击');
        const bindDeadline = Date.now() + 15000;
        while (Date.now() < bindDeadline) {
          if (guard) await guard();
          const after = await readAutomationAgentSurface(false).catch(() => null);
          if (after && automationWorkspaceBoundMatches(after, expectedLabel, wantCwd) && (!ambiguousLabel || after.boundWorkspaceCwd)) {
            return { ok: true, bound: after.boundWorkspace, boundCwd: after.boundWorkspaceCwd, label: expectedLabel, cwd: entry.cwd };
          }
          // 目标工作区可能已经跳走（例如被其它工作区的新建任务覆盖），重新找入口再点一次。
          if (after && after.boundWorkspace) {
            const again = (after.workspaces || []).find((item) => automationWorkspaceEntryMatches(item, wantCwd, wantName));
            if (again && again.header) {
              await cdpMouseMove('automation:workspaceHover', again.header.x, again.header.y);
              if (again.clickable) await cdpMouseClick('automation:workspaceNewTask', again.button.x, again.button.y);
            }
          }
          await sleep(200);
        }
        throw new Error('已点击工作区 ' + expectedLabel + ' 的「新建任务」，但新建任务页未绑定到该目录（绑定校验失败）');
      }
    }
    await sleep(200);
  }
  throw new Error('未在侧栏找到工作区 ' + describe + (lastNames ? '（当前可见：' + lastNames + '）' : '（侧栏未暴露工作区分组）'));
}

// 清空 CodeDaddy Agents 输入框：优先走 Slate 的 imperative ref（与发送链路的写入
// 方式一致），拿不到 ref 时退回真实编辑命令。返回是否已确认为空。
async function clearCodeBuddyComposer() {
  const response = await cdpSend('Runtime.evaluate', {
    expression: `(async function(){try{
      var ed=document.querySelector('[data-cb-composer-main] [contenteditable="true"]')||document.querySelector('[data-slate-editor="true"]');
      if(!ed)return {ok:false,error:'未找到 CodeDaddy 输入框'};
      var f=ed[Object.keys(ed).find(function(k){return k.indexOf('__reactFiber')===0;})],ref=null;
      for(var i=0;f&&i<40;i++,f=f.return){
        if(f.ref&&f.ref.current&&typeof f.ref.current.replace==='function'&&typeof f.ref.current.prepareBeforeSubmit==='function'){ref=f.ref.current;break;}
      }
      if(ref){
        ref.replace([{type:'text',text:''}]);
        if(typeof ref.flushPendingContentChange==='function')ref.flushPendingContentChange();
      } else {
        ed.focus();
        var sel=window.getSelection(),range=document.createRange();
        range.selectNodeContents(ed);sel.removeAllRanges();sel.addRange(range);
        document.execCommand('delete');
      }
      return {ok:true,mode:ref?'ref':'dom'};
    }catch(e){return {ok:false,error:String(e&&e.message||e)}}})()`,
    returnByValue: true, awaitPromise: true,
  });
  const value = response && response.result && response.result.value;
  if (!value || !value.ok) throw new Error((value && value.error) || '无法清空 CodeDaddy 输入框');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    await sleep(100);
    const surface = await readAutomationAgentSurface(false).catch(() => null);
    if (surface && !surface.composerText) return true;
  }
  return false;
}

// CodeDaddy 的「新建任务」页没有 WorkBuddy 的侧栏工作区 / Home composer / 草稿
// stash 助手，入口与输入区都不同。草稿处理改为在 daemon 侧先落本地暂存，随后由
// 发送链路用 Slate ref 整体替换内容（不会覆盖未保存的文字）。
async function ensureCodeBuddyNewTask(options = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接');
  if (options.cwd || options.workspace) throw new Error('CodeDaddy 自动化暂不支持指定工作目录或工作区');
  let surface = null;
  let clicked = false;
  let readySince = null;
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (options.guard) await options.guard();
    try {
      surface = await readAutomationAgentSurface(false);
    } catch (error) {
      if (!/Execution context was destroyed|Cannot find (?:default execution context|context with specified id)/i.test(String(error && error.message || error))) throw error;
      surface = null;
    }
    if (surface && surface.newTaskReady && surface.hasComposer) {
      if (readySince === null) readySince = Date.now();
      if (Date.now() - readySince >= 400) break;
    } else {
      readySince = null;
      if (!clicked && surface && surface.button) {
        await cdpMouseClick('automation:ensureNewTask', surface.button.x, surface.button.y);
        clicked = true;
      }
    }
    await sleep(200);
  }
  if (options.guard) await options.guard();
  if (!surface || !surface.newTaskReady || !surface.hasComposer) throw new Error('未找到 CodeDaddy 的新建任务入口');
  if (readySince === null) throw new Error('CodeDaddy 新建任务页面未准备完成，拒绝发送到当前会话');
  // 先保存原草稿再聚焦：聚焦/激进的编辑命令会把未保存文字冲掉。
  const originalDraftText = String(surface.composerText || '');
  if (options.guard) await options.guard();
  surface = await readAutomationAgentSurface(true);
  if (!surface || !surface.newTaskReady || surface.composerText !== originalDraftText) {
    throw new Error('页面或草稿已变化，已保留草稿并取消发送');
  }
  let draftPreserved = false;
  let composerCleared = !originalDraftText;
  if (originalDraftText) {
    try {
      writeAutomationDraftStash((currentAccount() || {}).uid, originalDraftText);
      draftPreserved = true;
      log('[automation-workspace] CodeDaddy 新建任务草稿已保存到暂存');
    } catch (error) {
      throw new Error('未能安全保存新建任务草稿，请重试');
    }
    if (options.guard) await options.guard();
    composerCleared = await clearCodeBuddyComposer();
  }
  if (options.guard) await options.guard();
  surface = await readAutomationAgentSurface(false).catch(() => null);
  if (!surface || !surface.newTaskReady) throw new Error('页面已变化，已取消发送');
  return Object.assign({}, surface, { draftPreserved: draftPreserved, composerCleared: composerCleared });
}

async function ensureAutomationNewTask(options = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接');
  if (isCodeBuddyProfile()) return ensureCodeBuddyNewTask(options);
  // 指定工作目录（cwd / 工作区名）时，先走侧栏工作区自己的「新建任务」入口，
  // 让 WorkBuddy 把新会话绑定到目标目录；不指定则沿用默认（~/WorkBuddy/<时间戳>）。
  let boundWorkspace = null;
  let boundWorkspaceCwd = null;
  let workspaceLabel = '';
  if (options.cwd || options.workspace) {
    const navigated = await navigateAutomationWorkspace({ cwd: options.cwd, workspace: options.workspace, guard: options.guard });
    boundWorkspace = navigated && navigated.bound || null;
    boundWorkspaceCwd = navigated && navigated.boundCwd || null;
    workspaceLabel = navigated && navigated.label || String(options.workspace || '').trim()
      || normalizeAutomationWorkspaceCwd(options.cwd).split('/').filter(Boolean).pop() || '';
    if (boundWorkspace) log('[automation-workspace] bound=' + String(boundWorkspace).slice(0, 60));
  }
  let surface = null;
  let clicked = false;
  let readySince = null;
  let settled = false;
  let workspaceError = null;
  const wantsWorkspace = !!(options.cwd || options.workspace);
  const started = Date.now();
  // Injection can finish before WorkBuddy's account route mounts its sidebar.
  // Wait for both the entry and destination; never send into a project composer.
  while (Date.now() - started < 15000) {
    if (options.guard) await options.guard();
    try {
      surface = await readAutomationAgentSurface(false);
    } catch (error) {
      if (!/Execution context was destroyed|Cannot find (?:default execution context|context with specified id)/i.test(String(error && error.message || error))) throw error;
      surface = null;
    }
    if (surface && surface.newTaskReady && surface.hasComposer) {
      // Allow route initialization to settle before focusing a newly mounted editor.
      if (readySince === null) readySince = Date.now();
      if (Date.now() - readySince >= 400) { settled = true; break; }
    } else {
      readySince = null;
      if (wantsWorkspace) {
        // 指定了工作目录：绝不点「随便哪个」新建任务入口。侧栏里任何一个工作区的按钮
        // 都能切走当前工作区，只有目标工作区自己的按钮才是对的。
        if (!clicked) {
          try {
            const again = await navigateAutomationWorkspace({ cwd: options.cwd, workspace: options.workspace, guard: options.guard });
            if (again && again.bound) boundWorkspace = again.bound;
            if (again && again.boundCwd) boundWorkspaceCwd = again.boundCwd;
            clicked = true;
          } catch (error) {
            workspaceError = error;
          }
        }
      } else if (!clicked && surface && surface.button) {
        await cdpMouseClick('automation:ensureNewTask', surface.button.x, surface.button.y);
        clicked = true;
      }
    }
    await sleep(200);
  }
  if (options.guard) await options.guard();
  if ((!surface || !surface.newTaskReady) && !clicked) throw workspaceError || new Error('未找到 WorkBuddy 的新建任务入口');
  if (!settled) throw workspaceError || new Error('新建任务页面未准备完成，拒绝发送到当前会话');
  // 指定了工作目录时，落草稿之前再核一次绑定：中途任何导航（含用户手动点击）都可能把
  // 新建任务页切到别的工作区，此时宁可失败也不能把消息发进错误的目录。
  if (wantsWorkspace) {
    const expected = workspaceLabel || boundWorkspace || '';
    if (!automationWorkspaceBoundMatches(surface, expected, options.cwd)) {
      const shown = surface.boundWorkspace || surface.boundWorkspaceFull || '(无)';
      throw new Error('新建任务页当前绑定工作区为 ' + shown + '，与目标 ' + expected + ' 不一致，已停止发送');
    }
    boundWorkspace = surface.boundWorkspace || surface.boundWorkspaceFull || boundWorkspace;
  }
  const originalDraftText = surface.composerText;
  // WorkBuddy retains the home draft. Preserve it through the existing local
  // stash before trusted editor commands replace it; never log the contents.
  const backup = await cdpSend('Runtime.evaluate', {
    expression: `(async function(){var s=${automationAgentSurfaceExpression(false)};if(!s.newTaskReady||typeof window.__wbsSaveAutomationDraft!=='function')return {saved:false};return window.__wbsSaveAutomationDraft()})()`,
    returnByValue: true, awaitPromise: true,
  });
  const saved = backup && backup.result && backup.result.value;
  if (!saved || !saved.saved) throw new Error('未能安全保存新建任务草稿，请重试');
  if (options.guard) await options.guard();
  surface = await readAutomationAgentSurface(true);
  if (!surface || !surface.newTaskReady || surface.composerText !== originalDraftText) throw new Error('页面或草稿已变化，已保留草稿并取消发送');
  // The renderer helper already verified the saved draft. These
  // commands go to the editor directly, avoiding native macOS menu shortcuts.
  if (surface.composerText) {
    await cdpSend('Input.dispatchKeyEvent', { type: 'rawKeyDown', commands: ['selectAll'] });
    await cdpSend('Input.dispatchKeyEvent', { type: 'keyUp' });
    await cdpSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await cdpSend('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    const clearDeadline = Date.now() + 3000;
    do {
      await sleep(100);
      if (options.guard) await options.guard();
      surface = await readAutomationAgentSurface(false);
      if (surface && surface.newTaskReady && !surface.composerText) break;
    } while (Date.now() < clearDeadline);
  }
  if (!surface || surface.composerText) surface = await readAutomationAgentSurface(false);
  if (!surface || !surface.newTaskReady || surface.composerText) throw new Error('新建任务输入框尚未清空，原草稿已保留在暂存');
  return boundWorkspace ? Object.assign({}, surface, { boundWorkspace, boundWorkspaceCwd }) : surface;
}

let automationAgentCreating = false;
async function openNewAutomationAgentTask(prompt, options = {}) {
  if (!cdp.connected) throw new Error('CDP 未连接');
  if (automationAgentCreating) throw new Error('正在创建 Agent 任务，请稍候');
  const text = String(prompt || '').trim();
  if (!text || text.length > 50000) throw new Error('Agent 提示词为空或过长');
  automationAgentCreating = true;
  try {
    await ensureAutomationNewTask({ cwd: options.cwd, workspace: options.workspace });
    // Reuse the tested Slate multiline input and official send-button path.
    await sendStashToComposer({ content: { text, items: [] } });
    for (let attempt = 0; attempt < 25; attempt++) {
      await sleep(200);
      const after = await readAutomationAgentSurface(false);
      if (after && (!after.newTaskReady || !after.composerText)) return { sent: true };
    }
    throw new Error('Agent 提示词未发送，请重试');
  } finally { automationAgentCreating = false; }
}

// 当前账号缓存：auth 文件变化由 fs.watch/scheduleBackup 触发失效；
// 5 分钟兜底 TTL 防止极端情况下事件丢失导致长期使用旧身份。
const CURRENT_ACCOUNT_CACHE_MS = 5 * 60 * 1000;
let currentAccountCache = { at: 0, account: null };
function invalidateCurrentAccountCache() {
  currentAccountCache = { at: 0, account: null };
}

function currentAccount() {
  if (!PROFILE.capabilities.accounts || !AUTH_FILE) return null;
  if (currentAccountCache.account && Date.now() - currentAccountCache.at < CURRENT_ACCOUNT_CACHE_MS) {
    return { ...currentAccountCache.account };
  }
  try {
    const resolution = resolveCurrentAuth();
    if (!resolution.file || resolution.ambiguous) return null;
    const c = readAuthFile(resolution.file);
    const a = (c.raw && c.raw.auth) || {};
    const account = {
      uid: c.accountId || c.uid,
      rawUid: c.uid,
      type: c.type,
      enterpriseId: c.enterpriseId,
      nickname: c.nickname,
      phone: c.phone,
      uin: c.uin,
      tokenExpiresAt: a.expiresAt || null,
      refreshExpiresAt: a.refreshExpiresAt || null,
      lastRefreshTime: a.lastRefreshTime || null,
      // 「账号已确认但凭据不可用」是真实状态：面板与 /api/status 都要能看见，
      // 否则会出现 current 有值、token 却是空的组合，排查只能靠猜。
      credentialVerified: c.credentialVerified !== false,
      tokenUsable: c.tokenUsable !== false,
      degradedReason: c.degradedReason || '',
    };
    currentAccountCache = { at: Date.now(), account };
    return { ...account };
  } catch (_) {
    return null;
  }
}

// 任务列表缓存：automations.json 的 mtime+size 变化（含其他进程写入）时自动失效。
let currentAutomationsCache = { key: '', tasks: [] };
function invalidateAutomationsCache() {
  currentAutomationsCache = { key: '', tasks: [] };
  if (typeof invalidateDisplayAutomationsCache === 'function') invalidateDisplayAutomationsCache();
}
function automationStoreSignature() {
  try {
    const stat = fs.statSync(path.join(DATA_DIR, 'automations.json'));
    return stat.mtimeMs + ':' + stat.size;
  } catch (_) {
    return 'missing';
  }
}

function readCurrentAutomations() {
  const uid = String((currentAccount() || {}).uid || '').trim();
  const key = uid + '|' + automationStoreSignature();
  if (currentAutomationsCache.key === key) return currentAutomationsCache.tasks;
  const tasks = readAccountAutomations(DATA_DIR, uid);
  currentAutomationsCache = { key, tasks };
  return tasks;
}

// 展示用列表（/api/automations、长轮询）。账号上下文未知时返回全部任务并由
// accountContext 明确标记，调度仍只走 readCurrentAutomations()，两者不能合并：
// 面板不能「消失」，但也不能拿未知账号去执行别人范围里的任务。
let displayAutomationsCache = { key: '', value: null };
function invalidateDisplayAutomationsCache() {
  displayAutomationsCache = { key: '', value: null };
}
function readDisplayAutomations() {
  const uid = String((currentAccount() || {}).uid || '').trim();
  const key = uid + '|' + automationStoreSignature();
  if (displayAutomationsCache.key === key && displayAutomationsCache.value) return displayAutomationsCache.value;
  const value = readAccountAutomationsForDisplay(DATA_DIR, uid);
  displayAutomationsCache = { key, value };
  return value;
}

// 登录解析摘要缓存：面板长轮询 2.5s 一次、/api/status 也会读，而摘要要扫一遍
// auth 目录（每份登录文件还有 8 个信封字段）。2 秒内的重复请求直接复用。
let authSummaryCache = { at: 0, value: null };
const AUTH_SUMMARY_TTL_MS = 2000;
function cachedAuthResolutionSummary() {
  if (authSummaryCache.value && Date.now() - authSummaryCache.at < AUTH_SUMMARY_TTL_MS) return authSummaryCache.value;
  authSummaryCache = { at: Date.now(), value: authResolutionSummary() };
  return authSummaryCache.value;
}

function buildAutomationAccountContext(display) {
  const account = currentAccount() || {};
  const unknown = !!(display && display.accountContextUnknown);
  // 降级（账号已确认、凭据不可用）与「上下文未知」是两件事：前者 current 有值，
  // 却跑不了需要 token 的步骤。这里用 currentAccount 已经读到的记录字段判断，
  // 不再额外扫一遍 auth 目录。
  const degradedReason = account.degradedReason || '';
  if (!unknown && !degradedReason) {
    return { unknown: false, scoped: 0, reason: '', degraded: false, degradedReason: '', runnableScopedTasks: 0, blockedScopedTasks: 0 };
  }
  let runnableScopedTasks = 0;
  let blockedScopedTasks = 0;
  if (unknown) {
    const accounts = listAccounts(DATA_DIR).map((item) => ({ ...item, isPrimary: primaryAccountStore.get() === item.uid }));
    for (const task of (display && display.tasks) || []) {
      const scope = automationTaskAccountUids(task);
      if (!scope || !scope.length) continue;
      if (!automationIsScheduledTask(task) || task.enabled === false) continue;
      const plan = selectScheduledTaskAccount(task, '', accounts);
      if (plan.uid) runnableScopedTasks += 1;
      else blockedScopedTasks += 1;
    }
  }
  return {
    unknown,
    scoped: unknown ? Number(display.scoped) || 0 : 0,
    runnableScopedTasks,
    blockedScopedTasks,
    reason: unknown ? (cachedAuthResolutionSummary().reason || '') : '',
    degraded: !!degradedReason,
    degradedReason,
  };
}

function automationSchedulingState() {
  const context = buildAutomationAccountContext(readDisplayAutomations());
  return {
    accountContextUnknown: context.unknown,
    unscheduledScopedTasks: context.unknown ? context.blockedScopedTasks : 0,
    scheduledScopedTasks: context.unknown ? context.runnableScopedTasks : 0,
    reason: context.reason,
    degraded: context.degraded,
    degradedReason: context.degradedReason,
  };
}

// 账号上下文未知时，带账号范围的任务既不能运行也不能把编辑结果写回（会把任务绑到
// 未知账号，或以错误账号执行别人的任务）。返回可操作的原因，而不是「任务不存在」。
function accountContextGuardError(task) {
  const uid = String((currentAccount() || {}).uid || '').trim();
  if (uid || !task) return null;
  const scope = automationTaskAccountUids(task);
  if (!scope || !scope.length) return null;
  return '账号未识别，请先登录';
}

function automationSyncEnabled() {
  return readAutomationSyncSettings(DATA_DIR).enabled === true;
}

function automationSyncScope() {
  return readAutomationSyncSettings(DATA_DIR).officialScope;
}

function activeAccountUid() {
  try {
    return String((currentAccount() || {}).uid || '');
  } catch (_) {
    return '';
  }
}

// 面板要按账号显示副本数量与名称，账号备注优先于昵称。
function accountLabels() {
  try {
    return listAccounts(DATA_DIR).map((account) => ({
      uid: String(account.uid || ''),
      name: String(account.note || account.nickname || account.uin || account.uid || ''),
    })).filter((item) => item.uid);
  } catch (_) {
    return [];
  }
}

function syncAccountAutomations(sourceUid, targetUid) {
  return syncAutomationsToAccount(DATA_DIR, sourceUid, targetUid);
}

async function syncOfficialAccountAutomations(sourceUid, targetUid) {
  if (!officialAutomationSyncEngine) return { copied: 0, skipped: 0, total: 0 };
  return officialAutomationSyncEngine(assertSessionAccountIdentity(sourceUid), assertSessionAccountIdentity(targetUid));
}

// 全局默认或任一分组选了「任一账号执行过就跳过」，都需要走对齐。
function officialSharedExecutionPossible() {
  if (automationSyncScope() === 'once') return true;
  return !!(officialAutomationSyncEngine
    && typeof officialAutomationSyncEngine.hasSharedGroup === 'function'
    && officialAutomationSyncEngine.hasSharedGroup());
}

// 切号前先把执行水位对齐。宿主只调度当前账号名下的副本，目标副本若还停在
// 更早的槽位，页面重载后第一次调度就会把它当成漏跑补上。只在共享执行语义下
// 生效，默认的每账号各跑一次完全不碰 next_run_at。
async function alignOfficialAutomationWatermark(sourceUid, targetUid) {
  if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.align !== 'function') return null;
  const source = String(sourceUid || '').trim();
  const target = String(targetUid || '').trim();
  if (!source || !target || source === target) return null;
  if (!automationSyncEnabled() || !officialSharedExecutionPossible()) return null;
  try {
    return await officialAutomationSyncEngine.align(source);
  } catch (error) {
    log('[automation-sync] 切换前对齐执行水位失败: ' + error.message);
    return null;
  }
}

// 用户可能长期不切号，存量副本会一直停在旧槽位。启动后补一次全组核对；
// 默认模式直接返回，不产生任何数据库写入。
function scheduleOfficialAlignmentAfterStartup() {
  if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.align !== 'function') return;
  if (!automationSyncEnabled() || !officialSharedExecutionPossible()) return;
  const timer = setTimeout(() => {
    Promise.resolve().then(async () => {
      const active = currentAccount();
      const uid = String(active && active.uid || '');
      if (!uid) return;
      const result = await officialAutomationSyncEngine.align(uid);
      if (result && result.aligned) log('[automation-sync] 启动对齐推进了 ' + result.aligned + ' 个任务副本');
    }).catch(error => log('[automation-sync] 启动对齐失败: ' + error.message));
  }, 4000);
  if (timer.unref) timer.unref();
}

function accountBackupFile(uid) {
  const value = String(uid || '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error('uid 格式无效');
  }
  return path.join(DATA_DIR, 'accounts', `${value}.info`);
}

/* ================= 暂存提示词（stash）辅助 ================= */

function stashDir() {
  return path.join(DATA_DIR, 'stash');
}

// 与 /api/stash 写入时相同的 key 生成规则：safe(uid) + '__' + safe(conversationId)
function safeKey(s) {
  return String(s || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}

// 自动化在 CodeDaddy 新建任务页拿到的草稿只有纯文本（渲染端不向外暴露块结构），
// 按 /api/stash 同样的文件格式落盘，确保用户能在暂存列表里找回。
function writeAutomationDraftStash(uid, text) {
  const content = {
    text: String(text || ''),
    textLen: String(text || '').replace(/[\uFEFF\u200B]/g, '').trim().length,
    items: [],
    orderedBlocks: [],
    capturedAt: new Date().toISOString(),
  };
  const key = safeKey(uid) + '__automation-home-draft__' + Date.now();
  const dir = stashDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, key + '.json');
  const savedAt = new Date().toISOString();
  const record = {
    uid: uid || null,
    conversationId: 'automation-home-draft',
    savedAt,
    content,
    summary: { textLen: content.textLen, itemCount: 0, itemTypes: [] },
  };
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  const idxFile = path.join(DATA_DIR, 'stash-index.json');
  let idx = [];
  try { idx = JSON.parse(fs.readFileSync(idxFile, 'utf8')) || []; } catch (_) {}
  idx.unshift({ key, uid: record.uid, conversationId: record.conversationId, savedAt, file, summary: record.summary });
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2));
  return { key, file };
}

/** 扫描 stash 目录，返回全部暂存记录（按 savedAt 倒序）及 uid -> nickname 映射 */
function listStashRecords() {
  const dir = stashDir();
  const records = [];
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (!j || typeof j !== 'object' || !j.conversationId) continue;
        j._key = f.replace(/\.json$/, ''); // 文件名即 key
        records.push(j);
      } catch (_) {
        /* 损坏文件忽略 */
      }
    }
  } catch (_) {
    /* stash 目录不存在 */
  }
  records.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
  const nick = {};
  try {
    for (const a of listAccounts(DATA_DIR)) nick[a.uid] = a.nickname || '';
  } catch (_) {}
  return { records, nick };
}

// key 文件名校验：替换非法字符但不截断（key 本身由 safe() 逐段限制长度，可能超过 80 字符）
function stashFilePath(key) {
  const fname = String(key || '').replace(/[^A-Za-z0-9_-]/g, '_');
  if (!fname || fname.length > 220) throw new Error('非法 key: ' + String(key).slice(0, 40));
  return path.join(stashDir(), fname + '.json');
}

function stashRecordByKey(key) {
  const file = stashFilePath(key);
  if (!fs.existsSync(file)) throw new Error('暂存记录不存在: ' + key);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 通过 CDP 抓取侧边栏会话列表，返回 conversationId -> 会话名 映射（用于筛选下拉展示会话名而非 id） */
async function fetchConvNames() {
  if (!cdp.connected) return {};
  const expr = `(function(){
    try {
      var map = {};
      var els = document.querySelectorAll('.conversation-item[data-conversation-id],[data-conversation-id]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var id = el.getAttribute('data-conversation-id');
        if (!id || map[id]) continue;
        var txt = (el.innerText || el.textContent || '') || '';
        // 第一行是会话标题，后续行是时间等（如 "11小时前"）
        var line = (txt.split('\\n')[0] || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        if (!line) continue;
        map[id] = line;
      }
      return map;
    } catch (e) { return {}; }
  })()`;
  try {
    const r = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true });
    return (r.result && r.result.value) || {};
  } catch (_) {
    return {};
  }
}

/** 删除单条暂存记录（删文件 + 同步 stash-index.json） */
function deleteStashRecord(key) {
  const file = stashFilePath(key);
  let deleted = false;
  if (fs.existsSync(file)) {
    fs.unlinkSync(file);
    deleted = true;
  }
  const idxFile = path.join(DATA_DIR, 'stash-index.json');
  try {
    const idx = JSON.parse(fs.readFileSync(idxFile, 'utf8')) || [];
    const next = idx.filter((r) => r.key !== key);
    if (next.length !== idx.length) fs.writeFileSync(idxFile, JSON.stringify(next, null, 2));
  } catch (_) {
    /* index 不存在则忽略 */
  }
  return deleted;
}

/**
 * 检测 WorkBuddy 当前是否在回复中（AI 生成消息）。
 * 回复中输入框状态异常，回填图片/文字容易失败，且此时发送会进入 WorkBuddy 的消息队列等回复完成后自动发送——
 * 因此发送暂存提示词前必须先等 AI 空闲。
 */
function buildBusyExpr() {
  return `(function(){
    try {
      var sels = [
        '.assistant-message[class*="loading"]',
        '[class*="_loadingMessage_"]',
        '[class*="_loadingText_"]',
        '[class*="typing"]',
        '[class*="generating"]',
        '[title*="停止"],[aria-label*="停止"]'
      ];
      for (var i = 0; i < sels.length; i++) {
        var els = document.querySelectorAll(sels[i]);
        for (var j = 0; j < els.length; j++) {
          if (els[j].closest && els[j].closest('.wbs-root')) continue;
          var r = els[j].getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return true;
        }
      }
      return false;
    } catch (e) { return false; }
  })()`;
}

/** 等待 AI 空闲；超时返回 false */
async function waitAiIdle(maxMs = 60000, pollMs = 500, isCancelled = () => false) {
  if (!cdp.connected) return true; // CDP 未连接时不等待（后续会报错）
  log('[quick-phrase-diagnostics] wait-idle:start ' + JSON.stringify({ maxMs, pollMs, targetUrl: cdp.targetUrl }));
  const expr = buildBusyExpr();
  const t0 = Date.now();
  let probes = 0;
  if (isCancelled()) throw new Error('任务已停止');
  while (Date.now() - t0 < maxMs) {
    if (isCancelled()) throw new Error('任务已停止');
    try {
      const r = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true });
      const busy = (r.result && r.result.value) === true;
      probes++;
      log('[quick-phrase-diagnostics] wait-idle:probe ' + JSON.stringify({ probe: probes, elapsedMs: Date.now() - t0, busy, active: await cdpFocusDiagnostics('wait-idle:probe', { probe: probes, busy }) }));
      if (!busy) { log('[quick-phrase-diagnostics] wait-idle:finish ' + JSON.stringify({ ok: true, probes, elapsedMs: Date.now() - t0 })); return true; }
    } catch (error) {
      log('[quick-phrase-diagnostics] wait-idle:finish ' + JSON.stringify({ ok: true, reason: 'evaluate-error', error: error.message, probes, elapsedMs: Date.now() - t0 }));
      return true; // evaluate 异常按空闲处理
    }
    await new Promise((res) => setTimeout(res, pollMs));
  }
  log('[quick-phrase-diagnostics] wait-idle:finish ' + JSON.stringify({ ok: false, reason: 'timeout', probes, elapsedMs: Date.now() - t0 }));
  return false;
}

/* ================= 主题系统（WorkBuddy 换肤，VSCode theme 同构） =================
 * 原理：WorkBuddy 界面全部通过 CSS 变量（--wb-* / --wb-color-* / --dc-*）取色，
 * 主题 = 一组「变量 → 颜色」覆盖，注入为 :root 上的 <style> 即可全局换肤。
 * 每个主题一个 JSON 文件，字段：{ id, name, author, dark, colors: { '--wb-bg-primary': '#0d0d0f', ... } }
 */

const THEMES_DIR = path.join(DATA_DIR, 'themes');
// 官方背景图库：面板「主题」页的默认壁纸（wallpaper-01.webp ~ wallpaper-NN.webp）
const WALLPAPERS_DIR = path.join(THEMES_DIR, 'wallpapers');
// 自定义壁纸只认文件头：data URL 前缀和文件名都可以伪造，落盘的必须是真正的图片。
// 支持面板实际会产生的 webp，以及 png/jpeg/gif 三种常见格式。
function sniffWallpaperImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  const gifHead = buf.toString('ascii', 0, 6);
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') return 'gif';
  return null;
}
const wallpaperRotation = createWallpaperRotation({
  configFile: path.join(DATA_DIR, 'wallpaper-rotation.json'),
  isActive: () => !!(PROFILE.capabilities.theme && PROFILE.capabilities.themeTakeover !== false &&
    cdp.connected && readSessionState().themeTakeoverEnabled !== false && readSavedThemeId() === 'nebula'),
  invalidate: async () => {
    if (!cdp.connected) return;
    try { await cdpSend('Runtime.evaluate', { expression: "if(window.__wbsWallpaperRuntime)window.__wbsWallpaperRuntime.dispose()" }); } catch (_) {}
  },
  apply: async (image) => {
    if (!cdp.connected) return false;
    const r = await cdpSend('Runtime.evaluate', {
      expression: '(' + updateWallpaperInRenderer.toString() + ')(' + JSON.stringify({
        url: `http://${HOST}:${ACTUAL_PORT}/api/wallpaper-rotation/image?key=${image.key}`,
        token: API_TOKEN,
      }) + ')', awaitPromise: true, returnByValue: true, timeout: 10000,
    });
    return !!(r && r.result && r.result.value === true);
  },
});


/** 内置资产源目录（首次启动初始化的来源，WorkDaddy.app 自包含打包）：
 * 1) 脚本同目录 builtin/（app 内置模式：Contents/Resources/scripts/builtin）
 * 2) 项目模式：<项目>/WorkDaddy.app/Contents/Resources/scripts/builtin
 */
function builtinAssetsDir() {
  const cands = [
    path.join(__dirname, 'builtin'),
    path.join(__dirname, '..', 'WorkDaddy.app', 'Contents', 'Resources', 'scripts', 'builtin'),
  ];
  if (process.env.WBSWITCH_DIR) {
    cands.push(path.join(process.env.WBSWITCH_DIR, 'WorkDaddy.app', 'Contents', 'Resources', 'scripts', 'builtin'));
  }
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, 'nebula', 'theme.json')) && fs.existsSync(path.join(c, 'wallpapers'))) return c;
    } catch (_) {}
  }
  return null;
}

function builtinWallpaperSource(baseDir, fileName) {
  const override = path.join(__dirname, 'builtin-overrides', fileName);
  return fs.existsSync(override) ? override : path.join(baseDir, 'wallpapers', fileName);
}

/** 内置资产同步：官方壁纸 + WorkDaddy 主题 + 默认蒙版 10%
 * 幂等：官方 wallpaper-*.webp 由应用管理，内置内容变化时刷新；custom-* 与用户主题不覆盖。
 * nebula 主题和背景仅在缺失时安装，避免覆盖用户后来选择的主题配色或背景。
 */
function initBuiltinAssets() {
  if (!PROFILE.capabilities.theme || PROFILE.capabilities.themeTakeover === false) return;
  try {
    const src = builtinAssetsDir();
    if (!src) {
      log('[init] 未找到内置资产目录（builtin/），跳过初始化');
      return;
    }
    // 1) 内置官方壁纸 → themes/wallpapers/（缺失时补齐、应用升级内容变化时刷新）
    const wpSrc = path.join(src, 'wallpapers');
    if (fs.existsSync(wpSrc)) {
      const files = fs.readdirSync(wpSrc).filter((f) => /\.webp$/i.test(f)).sort();
      if (files.length) {
        fs.mkdirSync(WALLPAPERS_DIR, { recursive: true });
        let added = 0;
        let updated = 0;
        for (const f of files) {
          const source = builtinWallpaperSource(src, f);
          const dest = path.join(WALLPAPERS_DIR, f);
          if (!fs.existsSync(dest)) {
            fs.copyFileSync(source, dest);
            added++;
          } else if (Buffer.compare(fs.readFileSync(source), fs.readFileSync(dest)) !== 0) {
            fs.copyFileSync(source, dest);
            updated++;
          }
        }
        if (added || updated) log(`[init] 同步内置壁纸：新增 ${added} 张，更新 ${updated} 张 -> ${WALLPAPERS_DIR}`);
      }
    }
    // 2) WorkDaddy 主题（nebula）→ themes/nebula/（缺失才安装，已有不动）
    const thSrc = path.join(src, 'nebula');
    const thDst = path.join(THEMES_DIR, 'nebula');
    if (fs.existsSync(path.join(thSrc, 'theme.json'))) {
      const themeJson = path.join(thDst, 'theme.json');
      if (!fs.existsSync(themeJson)) {
        fs.mkdirSync(thDst, { recursive: true });
        fs.copyFileSync(path.join(thSrc, 'theme.json'), themeJson);
        log('[init] 已安装 WorkDaddy 主题（nebula）');
      }
      const bgSrc = builtinWallpaperSource(src, 'wallpaper-06.webp');
      const bgDst = path.join(thDst, 'background.webp');
      if (fs.existsSync(bgSrc) && !fs.existsSync(bgDst)) {
        fs.copyFileSync(bgSrc, bgDst);
        log('[init] 已补齐 nebula 主题背景图');
      }
    }
    // 3) 默认蒙版 10%（仅当 mask.json 不存在，不覆盖用户设置）
    const maskFile = path.join(DATA_DIR, 'mask.json');
    if (!fs.existsSync(maskFile)) {
      fs.writeFileSync(maskFile, JSON.stringify({ opacity: 0.1 }, null, 2));
      log('[init] 首次初始化：背景蒙版默认 10% -> mask.json');
    }
    // 4) 背景毛玻璃默认关闭（仅当配置不存在，不覆盖用户设置）
    if (!fs.existsSync(BACKGROUND_BLUR_FILE)) {
      fs.writeFileSync(BACKGROUND_BLUR_FILE, JSON.stringify({ blur: 0 }, null, 2));
      log('[init] 首次初始化：背景毛玻璃默认 0% -> background-blur.json');
    }
    // 5) 默认主题 → 浅色主题（仅当 profile 从未设置过主题）
    const curFile = path.join(DATA_DIR, 'current-theme.json');
    if (!fs.existsSync(curFile)) {
      fs.writeFileSync(curFile, JSON.stringify({ id: 'default', at: new Date().toISOString() }, null, 2));
      log('[init] 首次初始化：默认主题 -> 浅色主题（default）');
    }
  } catch (e) {
    log('[init] 首次初始化失败: ' + e.message);
  }
}

/** 内置主题（默认 + 3 套示例） */
const BUILTIN_THEMES = {
  default: { id: 'default', name: '浅色', author: 'WorkBuddy', dark: false, colors: {} },
  dark: { id: 'dark', name: '深色', author: 'WorkBuddy', dark: true, colors: {} },
  'oled-dark': {
    id: 'oled-dark', name: 'OLED 纯黑', author: 'wbs', dark: true,
    colors: {
      // ---- vscode 主题变量（body 层，整体布局：编辑器/侧边栏/活动栏/tab/输入框/菜单/按钮/列表等）----
      '--vscode-editor-background': '#0a0a0c', '--vscode-editor-foreground': '#e6e6e9',
      '--vscode-sideBar-background': '#0d0d10', '--vscode-sideBar-foreground': '#c8c8cc', '--vscode-sideBar-border': '#1c1c22',
      '--vscode-activityBar-background': '#0d0d10', '--vscode-activityBar-foreground': '#e6e6e9',
      '--vscode-activityBar-inactiveForeground': 'rgba(230,230,233,0.45)',
      '--vscode-activityBarBadge-background': '#e6e6e9', '--vscode-activityBarBadge-foreground': '#0a0a0c',
      '--vscode-titleBar-activeBackground': '#0a0a0c', '--vscode-titleBar-activeForeground': '#e6e6e9',
      '--vscode-tab-activeBackground': '#0a0a0c', '--vscode-tab-activeForeground': '#e6e6e9',
      '--vscode-tab-inactiveBackground': '#101014', '--vscode-tab-inactiveForeground': 'rgba(230,230,233,0.5)',
      '--vscode-tab-border': '#1c1c22',
      '--vscode-input-background': '#131316', '--vscode-input-foreground': '#e6e6e9',
      '--vscode-input-border': '#2a2a30', '--vscode-input-placeholderForeground': 'rgba(230,230,233,0.4)',
      '--vscode-button-background': 'rgba(255,255,255,0.92)', '--vscode-button-foreground': '#0a0a0c',
      '--vscode-button-hoverBackground': 'rgba(255,255,255,0.8)',
      '--vscode-list-activeSelectionBackground': 'rgba(255,255,255,0.1)', '--vscode-list-activeSelectionForeground': '#ffffff',
      '--vscode-list-hoverBackground': 'rgba(255,255,255,0.06)', '--vscode-list-inactiveSelectionBackground': 'rgba(255,255,255,0.08)',
      '--vscode-menu-background': '#131316', '--vscode-menu-foreground': '#e6e6e9',
      '--vscode-dropdown-background': '#131316', '--vscode-dropdown-foreground': '#e6e6e9', '--vscode-dropdown-border': '#2a2a30',
      '--vscode-panel-background': '#0a0a0c', '--vscode-panel-border': '#1c1c22',
      '--vscode-badge-background': 'rgba(255,255,255,0.16)', '--vscode-badge-foreground': '#e6e6e9',
      '--vscode-foreground': '#e6e6e9', '--vscode-descriptionForeground': 'rgba(230,230,233,0.7)',
      '--vscode-focusBorder': 'rgba(255,255,255,0.4)',
      '--vscode-scrollbarSlider-background': 'rgba(255,255,255,0.2)', '--vscode-scrollbarSlider-hoverBackground': 'rgba(255,255,255,0.3)',
      '--vscode-editorGroupHeader-tabsBackground': '#0d0d10', '--vscode-editorGroupHeader-tabsBorder': '#1c1c22',
      '--vscode-editorGroup-border': '#1c1c22', '--vscode-statusBar-background': '#0d0d10', '--vscode-statusBar-foreground': '#e6e6e9',
      '--vscode-checkbox-background': '#131316', '--vscode-checkbox-border': '#2a2a30', '--vscode-checkbox-foreground': '#e6e6e9',
      '--vscode-editorWidget-background': '#131316', '--vscode-editorWidget-border': '#2a2a30',
      // ---- wb 组件 token（:root 层）----
      '--wb-bg-primary': '#0a0a0c', '--wb-bg-secondary': '#131316', '--wb-bg-tertiary': '#1b1b20',
      '--wb-bg-popover': '#131316', '--wb-bg-hover': 'color-mix(in srgb,#ffffff 7%,transparent)',
      '--wb-bg-active': 'color-mix(in srgb,#ffffff 10%,transparent)', '--wb-bg-overlay': 'rgba(0,0,0,0.7)',
      '--wb-text-strong': '#e6e6e9', '--wb-text-medium': 'rgba(230,230,233,0.72)',
      '--wb-text-muted': 'rgba(230,230,233,0.42)', '--wb-text-weak': 'rgba(230,230,233,0.55)',
      '--wb-color-text-primary': '#e6e6e9', '--wb-color-text-secondary': 'rgba(230,230,233,0.72)',
      '--wb-color-text-tertiary': 'rgba(230,230,233,0.55)', '--wb-color-text-disabled': 'rgba(230,230,233,0.42)',
      '--wb-border-default': 'color-mix(in srgb,#ffffff 13%,transparent)', '--wb-border-subtle': '#202025',
      '--wb-border-strong': '#2c2c33', '--wb-border-hover': 'color-mix(in srgb,#ffffff 22%,transparent)',
      '--wb-button-primary-bg': 'rgba(255,255,255,0.92)', '--wb-button-primary-fg': '#0a0a0c',
      '--wb-button-primary-bg-hover': 'rgba(255,255,255,0.8)',
      '--wb-status-success': '#2ee59d', '--wb-status-warning': '#ffb03a',
      '--wb-status-error': '#ff6b6b', '--wb-status-info': '#3fd6c0',
      '--wb-card-bg': '#131316', '--wb-kb-tabs-container-bg': '#101013', '--wb-kb-tabs-container-border': '#1e1e24',
      '--wb-kb-card-bg': '#131316', '--wb-kb-card-bg-soft': '#16161b', '--wb-kb-card-border': '#232329',
      '--dc-bg-primary': '#0a0a0c', '--dc-bg-secondary': '#131316', '--dc-bg-tertiary': '#1b1b20',
      '--dc-bg-hover': '#1d1d22', '--dc-text-primary': 'rgba(255,255,255,0.88)',
      '--dc-text-secondary': 'rgba(255,255,255,0.62)', '--dc-text-tertiary': 'rgba(255,255,255,0.42)',
      '--dc-border': 'rgba(255,255,255,0.12)', '--dc-border-light': 'rgba(255,255,255,0.07)',
      '--dc-card-bg': '#131316', '--dc-primary': '#ffffff', '--dc-primary-hover': '#e0e0e0',
      '--dc-primary-active': '#ffffff', '--dc-btn-text': '#0a0a0c',
    },
  },
  'eye-care': {
    id: 'eye-care', name: '护眼绿', author: 'wbs', dark: false,
    colors: {
      // ---- vscode 主题变量（body 层）----
      '--vscode-editor-background': '#f0f5ec', '--vscode-editor-foreground': '#2b3a26',
      '--vscode-sideBar-background': '#e7efe0', '--vscode-sideBar-foreground': '#3b4a36', '--vscode-sideBar-border': '#d9e3cf',
      '--vscode-activityBar-background': '#e7efe0', '--vscode-activityBar-foreground': '#2b3a26',
      '--vscode-activityBar-inactiveForeground': 'rgba(43,58,38,0.5)',
      '--vscode-activityBarBadge-background': '#3b6d11', '--vscode-activityBarBadge-foreground': '#ffffff',
      '--vscode-titleBar-activeBackground': '#f0f5ec', '--vscode-titleBar-activeForeground': '#2b3a26',
      '--vscode-tab-activeBackground': '#f0f5ec', '--vscode-tab-activeForeground': '#2b3a26',
      '--vscode-tab-inactiveBackground': '#e7efe0', '--vscode-tab-inactiveForeground': 'rgba(43,58,38,0.5)',
      '--vscode-tab-border': '#d9e3cf',
      '--vscode-input-background': '#ffffff', '--vscode-input-foreground': '#2b3a26',
      '--vscode-input-border': '#c3d2b5', '--vscode-input-placeholderForeground': 'rgba(43,58,38,0.45)',
      '--vscode-button-background': '#3b6d11', '--vscode-button-foreground': '#ffffff',
      '--vscode-button-hoverBackground': '#4a8517',
      '--vscode-list-activeSelectionBackground': 'rgba(59,109,17,0.12)', '--vscode-list-activeSelectionForeground': '#2b3a26',
      '--vscode-list-hoverBackground': 'rgba(59,109,17,0.07)', '--vscode-list-inactiveSelectionBackground': 'rgba(59,109,17,0.08)',
      '--vscode-menu-background': '#ffffff', '--vscode-menu-foreground': '#2b3a26',
      '--vscode-dropdown-background': '#ffffff', '--vscode-dropdown-foreground': '#2b3a26', '--vscode-dropdown-border': '#c3d2b5',
      '--vscode-panel-background': '#f0f5ec', '--vscode-panel-border': '#d9e3cf',
      '--vscode-badge-background': '#3b6d11', '--vscode-badge-foreground': '#ffffff',
      '--vscode-foreground': '#2b3a26', '--vscode-descriptionForeground': 'rgba(43,58,38,0.7)',
      '--vscode-focusBorder': 'rgba(59,109,17,0.5)',
      '--vscode-scrollbarSlider-background': 'rgba(43,58,38,0.2)', '--vscode-scrollbarSlider-hoverBackground': 'rgba(43,58,38,0.3)',
      '--vscode-editorGroupHeader-tabsBackground': '#e7efe0', '--vscode-editorGroupHeader-tabsBorder': '#d9e3cf',
      '--vscode-editorGroup-border': '#d9e3cf', '--vscode-statusBar-background': '#e7efe0', '--vscode-statusBar-foreground': '#2b3a26',
      '--vscode-checkbox-background': '#ffffff', '--vscode-checkbox-border': '#c3d2b5', '--vscode-checkbox-foreground': '#2b3a26',
      '--vscode-editorWidget-background': '#ffffff', '--vscode-editorWidget-border': '#c3d2b5',
      // ---- wb 组件 token（:root 层）----
      '--wb-bg-primary': '#f0f5ec', '--wb-bg-secondary': '#e7efe0', '--wb-bg-tertiary': '#dce7d3',
      '--wb-bg-popover': '#f5f9f1', '--wb-bg-hover': 'color-mix(in srgb,#3b6d11 6%,transparent)',
      '--wb-bg-active': 'color-mix(in srgb,#3b6d11 10%,transparent)',
      '--wb-text-strong': '#2b3a26', '--wb-text-medium': 'rgba(43,58,38,0.72)',
      '--wb-text-muted': 'rgba(43,58,38,0.42)', '--wb-text-weak': 'rgba(43,58,38,0.55)',
      '--wb-color-text-primary': '#2b3a26', '--wb-color-text-secondary': 'rgba(43,58,38,0.72)',
      '--wb-color-text-tertiary': 'rgba(43,58,38,0.55)', '--wb-color-text-disabled': 'rgba(43,58,38,0.42)',
      '--wb-border-default': 'color-mix(in srgb,#3b6d11 14%,transparent)', '--wb-border-subtle': '#d9e3cf',
      '--wb-border-strong': '#c3d2b5', '--wb-border-hover': 'color-mix(in srgb,#3b6d11 24%,transparent)',
      '--wb-button-primary-bg': '#3b6d11', '--wb-button-primary-fg': '#ffffff',
      '--wb-button-primary-bg-hover': '#4a8517',
      '--wb-status-success': '#3b8c2e', '--wb-status-warning': '#b8860b',
      '--wb-status-error': '#c0392b', '--wb-status-info': '#2e8b8b',
      '--wb-card-bg': '#f5f9f1', '--wb-kb-tabs-container-bg': '#e3ebda', '--wb-kb-tabs-container-border': '#d2dec6',
      '--dc-bg-primary': '#f0f5ec', '--dc-bg-secondary': '#e7efe0', '--dc-bg-tertiary': '#dce7d3',
      '--dc-bg-hover': '#dfe9d5', '--dc-text-primary': 'rgba(43,58,38,0.88)',
      '--dc-text-secondary': 'rgba(43,58,38,0.62)', '--dc-border': 'rgba(59,109,17,0.15)',
      '--dc-border-light': 'rgba(59,109,17,0.09)', '--dc-card-bg': '#f5f9f1',
      '--dc-primary': '#3b6d11', '--dc-primary-hover': '#4a8517', '--dc-btn-text': '#ffffff',
    },
  },
  'cyber-purple': {
    id: 'cyber-purple', name: '赛博紫', author: 'wbs', dark: true,
    colors: {
      // ---- vscode 主题变量（body 层）----
      '--vscode-editor-background': '#12101e', '--vscode-editor-foreground': '#e8e5ff',
      '--vscode-sideBar-background': '#151227', '--vscode-sideBar-foreground': '#c8c2ea', '--vscode-sideBar-border': '#2a2450',
      '--vscode-activityBar-background': '#151227', '--vscode-activityBar-foreground': '#e8e5ff',
      '--vscode-activityBar-inactiveForeground': 'rgba(232,229,255,0.45)',
      '--vscode-activityBarBadge-background': '#7f77dd', '--vscode-activityBarBadge-foreground': '#ffffff',
      '--vscode-titleBar-activeBackground': '#12101e', '--vscode-titleBar-activeForeground': '#e8e5ff',
      '--vscode-tab-activeBackground': '#12101e', '--vscode-tab-activeForeground': '#e8e5ff',
      '--vscode-tab-inactiveBackground': '#1a1729', '--vscode-tab-inactiveForeground': 'rgba(232,229,255,0.5)',
      '--vscode-tab-border': '#2a2450',
      '--vscode-input-background': '#1a1729', '--vscode-input-foreground': '#e8e5ff',
      '--vscode-input-border': '#3a3160', '--vscode-input-placeholderForeground': 'rgba(232,229,255,0.4)',
      '--vscode-button-background': '#7f77dd', '--vscode-button-foreground': '#ffffff',
      '--vscode-button-hoverBackground': '#938ce6',
      '--vscode-list-activeSelectionBackground': 'rgba(127,119,221,0.28)', '--vscode-list-activeSelectionForeground': '#ffffff',
      '--vscode-list-hoverBackground': 'rgba(127,119,221,0.14)', '--vscode-list-inactiveSelectionBackground': 'rgba(127,119,221,0.18)',
      '--vscode-menu-background': '#1a1729', '--vscode-menu-foreground': '#e8e5ff',
      '--vscode-dropdown-background': '#1a1729', '--vscode-dropdown-foreground': '#e8e5ff', '--vscode-dropdown-border': '#3a3160',
      '--vscode-panel-background': '#12101e', '--vscode-panel-border': '#2a2450',
      '--vscode-badge-background': '#7f77dd', '--vscode-badge-foreground': '#ffffff',
      '--vscode-foreground': '#e8e5ff', '--vscode-descriptionForeground': 'rgba(232,229,255,0.7)',
      '--vscode-focusBorder': 'rgba(159,148,235,0.5)',
      '--vscode-scrollbarSlider-background': 'rgba(159,148,235,0.25)', '--vscode-scrollbarSlider-hoverBackground': 'rgba(159,148,235,0.4)',
      '--vscode-editorGroupHeader-tabsBackground': '#151227', '--vscode-editorGroupHeader-tabsBorder': '#2a2450',
      '--vscode-editorGroup-border': '#2a2450', '--vscode-statusBar-background': '#151227', '--vscode-statusBar-foreground': '#e8e5ff',
      '--vscode-checkbox-background': '#1a1729', '--vscode-checkbox-border': '#3a3160', '--vscode-checkbox-foreground': '#e8e5ff',
      '--vscode-editorWidget-background': '#1a1729', '--vscode-editorWidget-border': '#3a3160',
      // ---- wb 组件 token（:root 层）----
      '--wb-bg-primary': '#12101e', '--wb-bg-secondary': '#1a1729', '--wb-bg-tertiary': '#221d35',
      '--wb-bg-popover': '#1a1729', '--wb-bg-hover': 'color-mix(in srgb,#7f77dd 10%,transparent)',
      '--wb-bg-active': 'color-mix(in srgb,#7f77dd 16%,transparent)',
      '--wb-text-strong': '#e8e5ff', '--wb-text-medium': 'rgba(232,229,255,0.75)',
      '--wb-text-muted': 'rgba(232,229,255,0.45)', '--wb-text-weak': 'rgba(232,229,255,0.58)',
      '--wb-color-text-primary': '#e8e5ff', '--wb-color-text-secondary': 'rgba(232,229,255,0.75)',
      '--wb-color-text-tertiary': 'rgba(232,229,255,0.58)', '--wb-color-text-disabled': 'rgba(232,229,255,0.45)',
      '--wb-border-default': 'color-mix(in srgb,#7f77dd 20%,transparent)', '--wb-border-subtle': '#262140',
      '--wb-border-strong': '#3a3160', '--wb-border-hover': 'color-mix(in srgb,#a99ff0 30%,transparent)',
      '--wb-button-primary-bg': '#7f77dd', '--wb-button-primary-fg': '#ffffff',
      '--wb-button-primary-bg-hover': '#938ce6',
      '--wb-status-success': '#5ddfb0', '--wb-status-warning': '#f2b94d',
      '--wb-status-error': '#f27e9b', '--wb-status-info': '#7fd0e8',
      '--wb-card-bg': '#1a1729', '--wb-kb-tabs-container-bg': '#151227', '--wb-kb-tabs-container-border': '#2a2450',
      '--dc-bg-primary': '#12101e', '--dc-bg-secondary': '#1a1729', '--dc-bg-tertiary': '#221d35',
      '--dc-bg-hover': '#241f3c', '--dc-text-primary': 'rgba(255,255,255,0.88)',
      '--dc-text-secondary': 'rgba(255,255,255,0.62)', '--dc-text-tertiary': 'rgba(255,255,255,0.42)',
      '--dc-border': 'rgba(127,119,221,0.28)', '--dc-border-light': 'rgba(127,119,221,0.16)',
      '--dc-card-bg': '#1a1729', '--dc-primary': '#7f77dd', '--dc-primary-hover': '#938ce6',
      '--dc-btn-text': '#ffffff',
    },
  },
};

/** 主题列表（内置 + 用户自定义；自定义文件与内置同名时以文件为准，不重复列出） */
function listThemes() {
  const themes = Object.values(BUILTIN_THEMES).map((t) => ({ id: t.id, name: t.name, author: t.author, dark: t.dark, builtin: true }));
  try {
    if (fs.existsSync(THEMES_DIR)) {
      for (const f of fs.readdirSync(THEMES_DIR)) {
        // 兼容两种布局：themes/<id>.json（扁平）与 themes/<id>/theme.json（目录）
        let t = null;
        const flatPath = path.join(THEMES_DIR, f);
        if (f.endsWith('.json')) {
          try { t = JSON.parse(fs.readFileSync(flatPath, 'utf8')); } catch (_) { continue; }
        } else {
          const subPath = path.join(flatPath, 'theme.json');
          if (!fs.statSync(flatPath).isDirectory() || !fs.existsSync(subPath)) continue;
          try { t = JSON.parse(fs.readFileSync(subPath, 'utf8')); } catch (_) { continue; }
        }
        if (!t || !t.id || !t.colors || t.id === 'default' || t.id === 'dark') continue;
        const existing = themes.findIndex((x) => x.id === t.id);
        const item = { id: t.id, name: t.name || t.id, author: t.author || 'unknown', dark: !!t.dark, builtin: false };
        if (existing >= 0) themes[existing] = item; // 覆盖内置
        else themes.push(item);
      }
    }
  } catch (_) {}
  return themes;
}

/** 取主题完整定义（含 colors）。优先读 themes/ 目录的自定义文件（可覆盖内置同名主题），否则回退内置 */
function getTheme(id) {
  // 浅色/深色始终对应官方外观，不允许同名自定义文件改变其语义。
  if (id === 'default' || id === 'dark') return BUILTIN_THEMES[id];
  // 先查文件（用户自定义或覆盖内置的完整版）——支持 themes/<id>.json 与 themes/<id>/theme.json 两种布局
  try {
    const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
    let t = null;
    const flat = path.join(THEMES_DIR, safeId + '.json');
    if (fs.existsSync(flat)) {
      t = JSON.parse(fs.readFileSync(flat, 'utf8'));
    } else {
      const sub = path.join(THEMES_DIR, safeId, 'theme.json');
      if (fs.existsSync(sub)) t = JSON.parse(fs.readFileSync(sub, 'utf8'));
    }
    if (t && t.colors) {
      // 毛玻璃的透明常量也是主题定义的一部分；旧安装的配色文件同样生效。
      if (id === 'nebula') t.colors = { ...t.colors,
        '--wb-button-primary-bg': 'transparent', '--wb-bg-secondary': 'transparent',
        '--wb-button-primary-fg': 'var(--wb-color-text-primary)',
      };
      return t;
    }
  } catch (_) {}
  if (BUILTIN_THEMES[id]) return BUILTIN_THEMES[id];
  return null;
}

// 在官方加载目标账号前迁移当前外观。WorkBuddy syncCloudTheme 优先消费
// currentTheme + pendingSync.theme，再由官方队列同步云端；只写 currentTheme
// 会被启动时的旧云端选择覆盖。这里不安装 hook，也不改其他账号或皮肤 CSS。
function accountSwitchThemeExpression(targetUid) {
  return `(async function () {
    var uid = ${JSON.stringify(targetUid)};
    if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(uid)) return { prepared: false };
    var theme;
    try { theme = JSON.parse(localStorage.getItem('workbuddy.appearance.lastApplied') || 'null'); } catch (_) {}
    if (!theme || typeof theme.resourceKey !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(theme.resourceKey)) return { prepared: false };
    // 官方跨窗口初始化会把 appearanceTheme 写回当前账号并清掉 pendingSync。
    // 仅清这个旧的跨窗口缓存，让账号状态与待同步选择成为启动依据；后续手动
    // 换肤仍会由官方 setPreference 写入新的值，不需要拦截或替换任何函数。
    if (typeof globalThis.wb?.config?.setPreference === 'function') {
      await globalThis.wb.config.setPreference('appearanceTheme', null);
    }
    var resource = theme.resourceKey;
    var mode = theme.appearance === 'dark' || resource === 'dark' ? 'dark' : 'light';
    var statePrefix = 'workbuddy.appearance.state::';
    var lastPrefix = 'workbuddy.appearance.lastApplied::';
    var modePrefix = 'workbuddy.appearance.mode::';
    var suffix = '::' + uid;
    var scopes = new Set(['personal']);
    var modeKeys = new Set([modePrefix + 'personal::personal' + suffix]);
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (!key || !key.endsWith(suffix)) continue;
      if (key.indexOf(statePrefix) === 0) scopes.add(key.slice(statePrefix.length, -suffix.length));
      else if (key.indexOf(lastPrefix) === 0) scopes.add(key.slice(lastPrefix.length, -suffix.length));
      else if (key.indexOf(modePrefix) === 0) {
        modeKeys.add(key);
        var namespace = key.slice(modePrefix.length, -suffix.length).split('::');
        if (namespace.length === 2 && namespace[1]) scopes.add(namespace[1]);
      }
    }
    scopes.forEach(function (scope) {
      var key = statePrefix + scope + suffix, previous = {};
      try { previous = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (_) {}
      var state = Object.assign({}, previous, { currentTheme: resource,
        pendingSync: Object.assign({}, previous.pendingSync, { theme: resource }) });
      localStorage.setItem(key, JSON.stringify(state));
      localStorage.setItem(lastPrefix + scope + suffix, JSON.stringify(theme));
    });
    modeKeys.forEach(function (key) { localStorage.setItem(key, mode); });
    return { prepared: true };
  })()`;
}

async function preserveAccountSwitchTheme(targetUid) {
  if (!PROFILE.capabilities.theme || PROFILE.capabilities.themeTakeover === false || !cdp.connected) return false;
  try {
    const result = await cdpSend('Runtime.evaluate', {
      expression: accountSwitchThemeExpression(targetUid), returnByValue: true, awaitPromise: true, timeout: 1500,
    });
    return !!(result && !result.exceptionDetails && result.result && result.result.value && result.result.value.prepared);
  } catch (_) {
    // 外观迁移失败不阻断登录文件切换；不输出账号配置、皮肤资源或 CDP 异常内容。
    log('[theme] 切换前外观同步未完成');
    return false;
  }
}

// WorkBuddy 的外观设置在独立窗口中运行。关闭接管后，主会话窗口不会
// 自动收到特殊皮肤的 adoptedStyleSheet，因此只同步 WorkBuddy 自己保存
// 的 CSS 资源；浅色/深色仍由 WorkBuddy 原生状态负责。
function nativeAppearanceSyncExpression() {
  return `(function () {
    var h = null, b = null;
    function removeNativeSheet() {
      try {
        var own = window.__wbsNativeAppearanceSheet;
        if (!own || !document.adoptedStyleSheets) return;
        document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets).filter(function (sheet) { return sheet !== own; });
      } catch (_) {}
      try { delete window.__wbsNativeAppearanceSheet; delete window.__wbsNativeAppearanceKey; } catch (_) {}
    }
    function setAttr(el, name, value) {
      // 同值 setAttribute 也会触发 MutationObserver（WorkBuddy ThemeManager 据此重应用主题），
      // 幂等写入避免与官方主题机制互相惊动形成无限回写。
      if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    }
    function setMode(mode) {
      var dark = mode === 'dark';
      setAttr(h, 'data-theme', mode);
      h.classList.toggle('cb-dark', dark); h.classList.toggle('cb-light', !dark);
      h.classList.toggle('dark', dark); h.classList.toggle('light', !dark);
      setAttr(b, 'data-vscode-theme-kind', dark ? 'vscode-dark' : 'vscode-light');
      setAttr(b, 'data-vscode-theme-name', dark ? 'IDE Night' : 'IDE Light');
      b.classList.toggle('vscode-dark', dark); b.classList.toggle('vscode-light', !dark);
      b.classList.toggle('cb-dark', dark); b.classList.toggle('cb-light', !dark);
      b.classList.toggle('dark', dark); b.classList.toggle('light', !dark);
    }
    function sync() {
      h = document.documentElement; b = document.body;
      if (!h || !b) return;
      var applied = null, cssState = null, native = null;
      try { applied = JSON.parse(localStorage.getItem('workbuddy.appearance.lastApplied') || 'null'); } catch (_) {}
      try { cssState = JSON.parse(localStorage.getItem('workbuddy.appearance.lastApplied.css') || 'null'); } catch (_) {}
      // WorkBuddy AI 的原生浅色/深色设置由 ThemeManager 写入 agent-ui-theme；
      // appearance.lastApplied 只在外观面板/皮肤流程中更新。若优先读取后者，
      // 关闭 WorkDaddy 接管后官方刚选的浅色/深色会被旧快照每 500ms 改回。
      try { native = JSON.parse(localStorage.getItem('agent-ui-theme') || 'null'); } catch (_) {}
      var resource = String((cssState && cssState.resourceKey) || (applied && applied.resourceKey) || '');
      var css = String((cssState && cssState.css) || '');
      var special = resource && resource !== 'light' && resource !== 'dark' && css;
      var nativeMode = native && (native.theme === 'light' || native.theme === 'dark') ? native.theme : null;
      if (special && typeof CSSStyleSheet !== 'undefined' && document.adoptedStyleSheets) {
        var key = resource + ':' + css.length;
        var currentSheets = Array.from(document.adoptedStyleSheets || []);
        var ownSheetPresent = window.__wbsNativeAppearanceSheet && currentSheets.indexOf(window.__wbsNativeAppearanceSheet) >= 0;
        if (window.__wbsNativeAppearanceKey !== key || !ownSheetPresent) {
          removeNativeSheet();
          try {
            var sheet = new CSSStyleSheet();
            sheet.replaceSync(css);
            document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets || []).concat([sheet]);
            window.__wbsNativeAppearanceSheet = sheet;
            window.__wbsNativeAppearanceKey = key;
          } catch (_) {}
        }
        setMode(applied && applied.appearance === 'dark' ? 'dark' : 'light');
        return;
      }
      removeNativeSheet();
      setMode(nativeMode || (resource === 'dark' || (applied && applied.appearance === 'dark') ? 'dark' : 'light'));
    }
    sync();
    try {
      // 释放接管后可能仍有旧版/并发应用泄漏的 250ms 外观守护在跑；bump token
      // 让它们下一次 fire 时自杀，避免用陈旧 wantedMode 与原生外观无限拉扯。
      window.__wbsThemeAppearanceGuardToken = (window.__wbsThemeAppearanceGuardToken || 0) + 1;
      if (window.__wbsNativeAppearanceSync) clearInterval(window.__wbsNativeAppearanceSync);
      window.__wbsNativeAppearanceSync = setInterval(sync, 500);
    } catch (_) {}
  })()`;
}

async function startNativeAppearanceSyncByCdp() {
  if (!cdp.connected || readSessionState().themeTakeoverEnabled !== false) return;
  await cdpSend('Runtime.evaluate', { expression: nativeAppearanceSyncExpression(), returnByValue: true });
}

async function releaseThemeByCdp() {
  themeApplyGeneration++;
  if (!cdp.connected) return;
  const releaseGeneration = themeApplyGeneration;
  // 先释放 WorkDaddy 注入，再恢复接管前保存的 WorkBuddy 外观；没有快照时
  // 才由官方同步流程决定当前主题。
  const result = await applyThemeByCdp('default', { release: true });
  if (releaseGeneration === themeApplyGeneration) {
    await restoreNativeAppearanceByCdp();
    if (releaseGeneration === themeApplyGeneration) await startNativeAppearanceSyncByCdp();
  }
  return result;
}

async function restoreNativeAppearanceByCdp() {
  if (!cdp.connected) return;
  let _accUid = null;
  try { const _a = currentAccount(); _accUid = _a ? (_a.rawUid || _a.uid) : null; } catch (_) {}
  const uid = (typeof _accUid === 'string' && _accUid) ? _accUid : null;
  if (!uid) return;
  try {
    await cdpSend('Runtime.evaluate', {
      expression: `(async function () {
        var WBS_UID = ${JSON.stringify(uid)};
        var snapshotKey = 'workdaddy.theme.native-snapshot::' + WBS_UID;
        var rawSnapshot = localStorage.getItem(snapshotKey);
        if (!rawSnapshot) return { restored: false };
        var snapshot = JSON.parse(rawSnapshot);
        var suffix = '::' + WBS_UID;
        var removeKeys = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k) continue;
          if ((k.indexOf('workbuddy.appearance.mode::') === 0 ||
               k.indexOf('workbuddy.appearance.state::') === 0 ||
               k.indexOf('workbuddy.appearance.lastApplied::') === 0) && k.endsWith(suffix)) removeKeys.push(k);
        }
        for (var r = 0; r < removeKeys.length; r++) localStorage.removeItem(removeKeys[r]);
        var globalKeys = ['agent-ui-theme', 'workbuddy.appearance.lastApplied', 'workbuddy.appearance.lastApplied.css', 'workbuddy.appearance.lastApplied::__identity'];
        for (var g = 0; g < globalKeys.length; g++) localStorage.removeItem(globalKeys[g]);
        var saved = Array.isArray(snapshot.keys) ? snapshot.keys : [];
        var savedMap = {};
        for (var s = 0; s < saved.length; s++) if (Array.isArray(saved[s]) && saved[s].length >= 2) { savedMap[saved[s][0]] = saved[s][1]; localStorage.setItem(saved[s][0], saved[s][1]); }
        // WorkBuddy's official cross-window appearance sync consumes a resource
        // key through config.setPreference. Restoring localStorage alone leaves
        // the renderer's ThemeManager on the temporary light/dark base theme,
        // so special themes such as "有风" never rebuild their real variables.
        // Prefer the global snapshot, then fall back to the current account's
        // scoped lastApplied entry when older snapshots lack the global key.
        var savedTheme = null;
        try { savedTheme = JSON.parse(savedMap['workbuddy.appearance.lastApplied'] || 'null'); } catch (_) {}
        if (!savedTheme || typeof savedTheme.resourceKey !== 'string') {
          for (var savedKey in savedMap) {
            if (savedKey.indexOf('workbuddy.appearance.lastApplied::') !== 0 || !savedKey.endsWith(suffix)) continue;
            try {
              var scopedTheme = JSON.parse(savedMap[savedKey] || 'null');
              if (scopedTheme && typeof scopedTheme.resourceKey === 'string') { savedTheme = scopedTheme; break; }
            } catch (_) {}
          }
        }
        var reapplied = false;
        if (savedTheme && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(savedTheme.resourceKey) &&
            typeof globalThis.wb?.config?.setPreference === 'function') {
          try {
            await globalThis.wb.config.setPreference('appearanceTheme', savedTheme.resourceKey);
            reapplied = true;
          } catch (_) {}
        }
        // Preserve the saved WorkBuddy resource key and CSS payload verbatim;
        // special appearances must remain selectable after takeover is off.
        localStorage.removeItem(snapshotKey);
        return { restored: true, reapplied: reapplied,
          resourceKey: savedTheme && savedTheme.resourceKey || null };
      })()`,
      returnByValue: true, awaitPromise: true,
    });
    await startNativeAppearanceSyncByCdp();
  } catch (_) {}
}

// 系统设置优先于 renderer matchMedia（官方 nativeTheme 可能已锁定后者）。
function execCaptureText(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(String(stdout || ''));
    });
  });
}
async function resolveSystemThemeByRenderer() {
  try {
    const reply = await cdpSend('Runtime.evaluate', {
      expression: `(function(){try{var m=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)');return m&&m.matches?'dark':'default';}catch(e){return 'default';}})()`,
      returnByValue: true,
    });
    return reply && reply.result && reply.result.value === 'dark' ? 'dark' : 'default';
  } catch (_) {
    return 'default';
  }
}
async function resolveSystemTheme() {
  try {
    if (process.platform === 'win32') {
      try {
        const out = await execCaptureText('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'AppsUseLightTheme']);
        const match = out.match(/AppsUseLightTheme\s+REG_DWORD\s+0x([01])\b/i);
        if (match) return match[1] === '0' ? 'dark' : 'default';
      } catch (_) {}
      // reg.exe 不可用（例如被安全软件的程序黑名单拦截、EPERM）时回退 PowerShell 读注册表，
      // 与 windows-process-boundary 的 powershell 查询同模式，保证受限环境下功能仍可用
      try {
        const out = await execCaptureText('powershell', ['-NoProfile', '-Command', "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize').AppsUseLightTheme"], 8000);
        if (/^[01]$/.test(String(out).trim())) return String(out).trim() === '0' ? 'dark' : 'default';
      } catch (_) {}
      return resolveSystemThemeByRenderer();
    }
    if (process.platform === 'darwin') {
      try {
        const out = await execCaptureText('defaults', ['read', '-g', 'AppleInterfaceStyle']);
        if (/^dark$/i.test(out.trim())) return 'dark';
        if (!out.trim()) return 'default';
      } catch (error) {
        // 浅色时键不存在；权限、超时和命令不可用必须继续降级。
        if (error.code === 1 && /AppleInterfaceStyle[\s\S]*does not exist/i.test(error.stderr || '')) return 'default';
      }
      return resolveSystemThemeByRenderer();
    }
    const out = (await execCaptureText('gsettings', ['get', 'org.gnome.desktop.interface', 'color-scheme'])).trim();
    if (/^['"]?prefer-dark['"]?$/.test(out)) return 'dark';
    if (/^['"]?prefer-light['"]?$/.test(out)) return 'default';
    return resolveSystemThemeByRenderer();
  } catch (_) {
    return resolveSystemThemeByRenderer();
  }
}

// 只在 system 模式轮询 OS，不在 renderer 安装会跨 reinjection 残留的监听器。
let systemThemeTimer = null;
let systemThemePollInFlight = false;
let lastResolvedSystemTheme = null;
function stopSystemThemePolling() {
  if (systemThemeTimer) { clearInterval(systemThemeTimer); systemThemeTimer = null; }
}
function startSystemThemePolling() {
  if (PROFILE.capabilities.nativeComposer) return;
  if (systemThemeTimer) return;
  systemThemeTimer = setInterval(async () => {
    if (systemThemePollInFlight) return;
    if (!cdp.connected || readSavedThemeId() !== 'system') { stopSystemThemePolling(); return; }
    const nativeOnly = PROFILE.capabilities.nativeComposer === true;
    if (!nativeOnly && readSessionState().themeTakeoverEnabled === false) return;
    systemThemePollInFlight = true;
    try {
      await applyThemeByCdp('system', { automatic: true, systemPoll: true, ...(nativeOnly ? { nativeOnly: true } : {}) });
    } catch (_) {
      // 不推进基线：下轮重试同一个系统外观。
    } finally {
      systemThemePollInFlight = false;
    }
  }, 5000);
  if (typeof systemThemeTimer.unref === 'function') systemThemeTimer.unref();
}

function readSavedThemeId() {
  try {
    const id = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'current-theme.json'), 'utf8')).id;
    if (typeof id === 'string' && (id === 'default' || id === 'system' || getTheme(id))) return id;
  } catch (_) {}
  return 'default';
}

// /api/themes 的响应契约：面板同时消费 current/applied/appliedThemeId/state/retryable。
// 只返回 current 时，面板刷新后无法区分「已生效」与「已保存待重试」，状态栏会空白。
// 这里结合 CDP/IDE 连接状态与最近一次手动应用失败记录给出显式三态。
let lastThemeApplyFailure = null; // { id, reason, at }
function themeStatusSnapshot() {
  const current = readSavedThemeId();
  const connected = !!(cdp.ws && cdp.ws.readyState === 1) || !!activeIdePage();
  if (lastThemeApplyFailure && lastThemeApplyFailure.id === current) {
    return {
      current,
      applied: false,
      appliedThemeId: null,
      state: 'saved',
      retryable: false,
      reason: lastThemeApplyFailure.reason || '',
    };
  }
  if (!connected) {
    return {
      current,
      applied: false,
      appliedThemeId: null,
      state: 'saved',
      retryable: true,
      reason: 'CDP 未连接',
    };
  }
  return { current, applied: true, appliedThemeId: current, state: 'applied', retryable: false };
}

/** 恢复已保存的主题（CDP 连接/页面刷新后调用）：读取 current-theme.json 重新应用，保证深浅色在重启/刷新后仍生效 */
async function restoreSavedTheme() {
  if (!PROFILE.capabilities.theme || !cdp.connected) return;
  if (PROFILE.capabilities.nativeComposer) {
    // CodeDaddy 的主题由官方 agents.settings 持久化，重连时不再写 class 伪装，
    // 否则会把官方浅色/深色选择盖掉，出现「官方与 daddy 小窗不一致」。
    return;
  }
  if (PROFILE.capabilities.themeTakeover === false) return;
  if (readSessionState().themeTakeoverEnabled === false) {
    // 重载/重连时保留官方选择，不能再次触发关闭开关的一次性浅色重置。
    await startNativeAppearanceSyncByCdp();
    return;
  }
  await applyThemeByCdp(readSavedThemeId(), { automatic: true });
}

/** 应用主题：通过 CDP 注入主题样式。
 * 原理（逆向 WorkBuddy 主题机制后确认）：
 * 1) 设计 token（--wb-*、--dc-*、--vscode-*）定义在 `:root, body[data-vscode-theme-name="IDE Light"]`
 *    联合选择器上，且部分组件（.teams-container 等）有**局部硬编码覆盖**（优先级更高）——
 *    只改 :root / body 无效，必须对这些局部容器追加同层覆盖。
 * 2) WorkBuddy 自带深色模式：`html[data-theme="dark"]`/`html.cb-dark`/`body[data-vscode-theme-name="IDE Night"]`
 *    分支下这些变量（含局部硬编码）都有官方深色值。
 * 因此正确做法：深色主题先切到官方深色模式（局部变量全部变深），再注入自定义色板
 * （body[data-vscode-theme-name] 同优先级后插入胜出 + 局部容器追加覆盖）；浅色主题只注入自定义色板。
 */
// 已知有局部变量硬编码覆盖的容器（选择器 -> 主题 colors 里对应的变量名）
const LOCAL_THEME_OVERRIDES = [
  { sel: '.teams-container.is-mac', vars: ['--wb-home-bg-primary', '--wb-home-bg-secondary'] },
  { sel: '.project-detail-view__chat-input', vars: ['--wb-bg-primary'] },
  { sel: '.project-detail-view__chat-input--task', vars: ['--wb-bg-primary', '--wb-color-border-secondary'] },
  { sel: '[class*="mainArea"]', vars: ['--wb-bg-hover'] },
  { sel: '.workbuddy-collab', vars: ['--wb-border-info', '--wb-bg-info', '--wb-bg-action'] },
];

/** 生成 markdown 表格 + 输入框渐变的主题跟随样式（追加到主题 CSS 末尾）。
 * - markdown 表格：WorkBuddy 用 --cb-markdown-table-* 变量，但浅色分支（.light 类）会继承白底值，
 *   需在 .cb-markdown 元素上直接定义（直接定义 > 继承），颜色引用主题变量实现跟随。
 * - 输入框上方渐变：.input-area-container::before 用 var(--cb-colleagues-dashboard-bg, #FAFAFA)，
 *   浅色下变量未定义回退白色，深色下需定义为主题背景色。
 */
// ===== 样式补丁热插拔 =====
// 所有针对 WorkBuddy 界面的样式补丁集中在 scripts/theme-patches.js（独立模块，按 {id, desc, css} 组织）。
// 热加载：修改 theme-patches.js 后重新 POST /api/theme-apply 即生效，无需重启 daemon。
// WorkBuddy 升级导致样式失效时：面板 🔍/DevTools 定位失效组件 → 改 theme-patches.js 对应补丁 → 重应用。
let _patchesCache = null;
let _patchesMtime = 0;
function loadThemePatches() {
  try {
    const f = path.join(__dirname, 'theme-patches.js');
    const st = fs.statSync(f);
    if (!_patchesCache || st.mtimeMs !== _patchesMtime) {
      delete require.cache[require.resolve(f)];
      _patchesCache = require(f);
      _patchesMtime = st.mtimeMs;
    }
    return _patchesCache || [];
  } catch (e) {
    log('[theme] 样式补丁加载失败: ' + e.message);
    return [];
  }
}
/** 主题附加样式：从 theme-patches.js 热加载，不硬编码在此 */
function themeExtrasCss(id) {
  return loadThemePatches().filter((p) => p && (!p.themeId || p.themeId === id) &&
    (p.setting !== 'textShadow' || themeTextShadow.read())).map((p) => p.css || '').join('');
}

/** 主题变量别名层：从 theme-vars.js 热加载（官方漏定义/深色值不对的 token 重定向到主题变量）。
 * body 级定义生成 `html[data-theme="dark"] body[data-vscode-theme-name]{...}`（darkOnly=true 时前缀深色条件），
 * 组件作用域定义生成 `html[data-theme="dark"] body[data-vscode-theme-name] <sel>{...}`。
 * 属「常量可搞定」的样式处理，不占 theme-patches.js（那里只保留必须针对元素写规则的魔改补丁）。
 */
let _varsCache = null;
let _varsMtime = 0;
function loadThemeVars() {
  try {
    const f = path.join(__dirname, 'theme-vars.js');
    const st = fs.statSync(f);
    if (!_varsCache || st.mtimeMs !== _varsMtime) {
      delete require.cache[require.resolve(f)];
      _varsCache = require(f);
      _varsMtime = st.mtimeMs;
    }
    return _varsCache || { body: [], scoped: [] };
  } catch (e) {
    log('[theme] 变量别名层加载失败: ' + e.message);
    return { body: [], scoped: [] };
  }
}
/** 生成变量别名 CSS：isDark 时 darkOnly 条目加 html[data-theme="dark"] 前缀；浅色主题跳过 darkOnly 条目 */
function themeVarsCss(isDark, id) {
  const mod = loadThemeVars();
  const pre = isDark ? 'html[data-theme="dark"] ' : '';
  let out = '';
  const declOf = (vars) => Object.keys(vars || {}).map((k) => k + ':' + vars[k] + ';').join('');
  for (const b of mod.body || []) {
    if (b.themeId && b.themeId !== id) continue;
    if (b.darkOnly && !isDark) continue;
    const lead = b.darkOnly ? pre : '';
    const d = declOf(b.vars);
    if (d) out += (b.includeRoot ? 'html[data-wbs-theme-id],' : '') + lead + 'body[data-vscode-theme-name]{' + d + '}';
  }
  for (const s of mod.scoped || []) {
    if (s.themeId && s.themeId !== id) continue;
    if (s.darkOnly && !isDark) continue;
    const lead = (s.darkOnly ? pre : '') + 'body[data-vscode-theme-name] ';
    const sels = String(s.sel).split(',').map((seg) => lead + seg.trim()).join(',');
    const d = declOf(s.vars);
    if (d) out += sels + '{' + d + '}';
  }
  return out;
}

function readBackgroundBlur() {
  let blur = 0;
  try {
    if (fs.existsSync(BACKGROUND_BLUR_FILE)) {
      const value = parseFloat(JSON.parse(fs.readFileSync(BACKGROUND_BLUR_FILE, 'utf8')).blur);
      if (!Number.isNaN(value)) blur = Math.min(1, Math.max(0, value));
    }
  } catch (_) {}
  return blur;
}

/** 当前挂载在页面里的视频壁纸标识（主题 + 文件名 + 大小 + 修改时间）。
 *  空字符串表示「页面里没有视频层」，用来决定下一次应用要不要多跑一次清理。 */
let lastVideoKey = '';

/** 把视频壁纸装进渲染进程。key 命中时渲染进程直接复用已加载的 blob。 */
async function applyVideoWallpaperByCdp(video, id) {
  if (!cdp.connected) return false;
  const key = [id, video.name, video.size, Math.round(video.mtime)].join(':');
  try {
    const r = await cdpSend('Runtime.evaluate', {
      expression: '(' + updateVideoInRenderer.toString() + ')(' + JSON.stringify({
        // v= 让 daemon 与浏览器缓存都以文件修改时间为准，换视频后不会放旧片
        url: `http://${HOST}:${ACTUAL_PORT}/api/theme-video?id=${encodeURIComponent(id)}&v=${Math.round(video.mtime)}`,
        token: API_TOKEN,
        key,
        // 视频层自带样式表，不随主题样式重写
        css: VIDEO_LAYER_CSS,
      }) + ')',
      awaitPromise: true, returnByValue: true, timeout: 30000,
    });
    const ok = !!(r && r.result && r.result.value === true);
    if (ok) lastVideoKey = key;
    else log('[theme] 视频壁纸未能挂载: ' + key);
    return ok;
  } catch (e) {
    log('[theme] 视频壁纸应用失败: ' + (e && e.message));
    return false;
  }
}

/** 摘掉视频层（切回图片壁纸 / 关闭接管 / 该主题没有视频）。 */
async function disposeVideoWallpaperByCdp() {
  lastVideoKey = '';
  if (!cdp.connected) return false;
  try {
    await cdpSend('Runtime.evaluate', {
      expression: '(' + disposeVideoInRenderer.toString() + ')()',
      returnByValue: true, timeout: 5000,
    });
    return true;
  } catch (_) {
    return false;
  }
}

/** 主题元数据文件位置：兼容 themes/<id>.json（扁平）与 themes/<id>/theme.json 两种布局。 */
function themeMetaFile(rawId) {
  const safeId = String(rawId || '').replace(/[^A-Za-z0-9_-]/g, '_');
  if (!safeId) return null;
  const dir = path.join(THEMES_DIR, safeId);
  const flat = path.join(THEMES_DIR, safeId + '.json');
  return { id: safeId, dir, file: fs.existsSync(flat) ? flat : path.join(dir, 'theme.json') };
}

/** 把请求体流式落盘（不整段进内存：视频可以有几十上百 MB）。返回文件头用于格式校验。 */
function streamBodyToFile(req, dest, maxBytes) {
  return new Promise((resolve, reject) => {
    const headChunks = [];
    let headBytes = 0;
    let size = 0;
    let failure = null;
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };
    const stream = fs.createWriteStream(dest, { mode: 0o600 });
    stream.on('error', (e) => { failure = failure || e; });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        failure = failure || new Error('视频不能超过 ' + Math.round(maxBytes / 1048576) + 'MB');
        req.destroy();
        stream.destroy();
        return;
      }
      if (headBytes < VIDEO_HEAD_BYTES) {
        const take = chunk.subarray(0, VIDEO_HEAD_BYTES - headBytes);
        headChunks.push(take);
        headBytes += take.length;
      }
      if (failure) return;
      stream.write(chunk);
    });
    req.on('aborted', () => {
      failure = failure || new Error('视频上传已中断');
      stream.destroy();
    });
    req.on('error', (e) => { failure = failure || e; stream.destroy(); });
    req.on('end', () => {
      stream.end(() => {
        if (failure) { fs.promises.rm(dest, { force: true }).catch(() => {}); return finish(reject, failure); }
        finish(resolve, { size, head: Buffer.concat(headChunks) });
      });
    });
    // req.destroy() 之后 end 不一定触发，用它兜住超限/中断的分支
    stream.on('close', () => {
      if (failure) { fs.promises.rm(dest, { force: true }).catch(() => {}); finish(reject, failure); }
    });
  });
}

async function handleThemeVideoUpload(req, res, url) {
  const meta = themeMetaFile(url.searchParams.get('id'));
  if (!meta) return json(res, 400, { ok: false, error: '缺少主题 id' });
  if (['default', 'dark', 'light', 'system'].includes(meta.id)) {
    return json(res, 400, { ok: false, error: '官方浅色/深色主题不支持壁纸，请先切到毛玻璃主题' });
  }
  const existing = getTheme(meta.id);
  if (!existing || !existing.colors) return json(res, 400, { ok: false, error: '主题不存在: ' + meta.id });
  const declared = Number(req.headers['content-length'] || 0);
  if (!Number.isFinite(declared) || declared <= 0) return json(res, 411, { ok: false, error: '缺少 Content-Length' });
  if (declared > VIDEO_MAX_BYTES) return json(res, 413, { ok: false, error: '视频不能超过 ' + Math.round(VIDEO_MAX_BYTES / 1048576) + 'MB' });

  fs.mkdirSync(meta.dir, { recursive: true });
  const tmp = path.join(meta.dir, 'upload-' + Date.now().toString(36) + '.part');
  const { size, head } = await streamBodyToFile(req, tmp, VIDEO_MAX_BYTES);
  // 格式只认文件头：前端给的文件名/类型都可以伪造，落盘扩展名必须由魔数决定
  const format = sniffVideo(head);
  if (!format) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    return json(res, 400, { ok: false, error: '仅支持 MP4 / WebM 视频' });
  }
  const fileName = 'background.' + format.ext;
  for (const ext of ['mp4', 'webm']) {
    const old = path.join(meta.dir, 'background.' + ext);
    try { if (fs.existsSync(old)) fs.rmSync(old, { force: true }); } catch (_) {}
  }
  fs.renameSync(tmp, path.join(meta.dir, fileName));
  writeThemeMeta(meta, { video: fileName }, existing);
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id: meta.id, at: new Date().toISOString() }, null, 2));
  } catch (_) {}
  // 视频与图片随机轮换互斥：抢的是同一层背景
  await wallpaperRotation.configure({ mode: 'manual' }).catch(() => {});
  log(`[theme] 上传视频壁纸 -> ${meta.id}/${fileName} (${size}B)`);
  const info = await applyThemeByCdp(meta.id).catch(() => null);
  // mounted 反映渲染进程是否真的把视频挂上了：解码失败或客户端未连接时为 false，
  // 让面板能提示"存下了但没显示"，而不是一律报成功。
  return json(res, 200, {
    ok: true, video: fileName, size, mime: format.mime,
    applied: !!info, mounted: !!(info && info.video), id: meta.id,
  });
}

async function handleThemeVideoDelete(res, url) {
  const meta = themeMetaFile(url.searchParams.get('id'));
  if (!meta) return json(res, 400, { ok: false, error: '缺少主题 id' });
  let removed = false;
  for (const ext of ['mp4', 'webm']) {
    const file = path.join(meta.dir, 'background.' + ext);
    try { if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); removed = true; } } catch (_) {}
  }
  try {
    if (fs.existsSync(meta.file)) {
      const theme = JSON.parse(fs.readFileSync(meta.file, 'utf8')) || {};
      if (theme.video) { delete theme.video; fs.writeFileSync(meta.file, JSON.stringify(theme, null, 2)); removed = true; }
    }
  } catch (_) {}
  if (removed) log('[theme] 移除视频壁纸 -> ' + meta.id);
  const applied = await applyThemeByCdp(meta.id).then(() => true).catch(() => false);
  return json(res, 200, { ok: true, removed, applied, id: meta.id });
}

function writeThemeMeta(meta, patch, fallback) {
  let theme = null;
  try { if (fs.existsSync(meta.file)) theme = JSON.parse(fs.readFileSync(meta.file, 'utf8')) || null; } catch (_) { theme = null; }
  // 主题文件不存在时用 getTheme 的结果兜底（内置主题被显式改过的场景），
  // 存在时只打补丁——不要把 getTheme 补出来的瞬态变量写回用户主题。
  if (!theme) theme = { ...(fallback || {}) };
  Object.assign(theme, patch);
  fs.mkdirSync(path.dirname(meta.file), { recursive: true });
  fs.writeFileSync(meta.file, JSON.stringify(theme, null, 2));
  return theme;
}

async function applyThemeByCdp(id, options = {}) {
  const nativeOnly = options.nativeOnly === true || PROFILE.capabilities.nativeComposer === true;
  if (!PROFILE.capabilities.theme || (PROFILE.capabilities.themeTakeover === false && !nativeOnly)) throw new Error(`${PROFILE.name} 暂不支持毛玻璃主题`);
  // WorkBuddy 的毛玻璃预置会先用 nativeOnly 切官方深色打底，这条内部调用不能被当成
  // 「非原生宿主请求原生切换」拒绝，否则点毛玻璃会直接报错。
  if (nativeOnly && !options.videoPreflight && PROFILE.capabilities.nativeComposer === false) throw new Error(`${PROFILE.name} 不支持原生主题切换`);
  if (nativeOnly && id !== 'default' && id !== 'dark' && id !== 'system') throw new Error(`${PROFILE.name} 仅支持跟随系统、浅色和深色主题`);
  if (options.release && readSessionState().themeTakeoverEnabled !== false) return { applied: false, takeover: true };
  if (options.automatic && !nativeOnly && readSessionState().themeTakeoverEnabled === false) return { applied: false, takeover: false };
  if (!options.automatic && (!options.nativeOnly || PROFILE.capabilities.nativeComposer) && !options.release) {
    themeApplyGeneration++;
    stopSystemThemePolling();
  }
  const applyGeneration = themeApplyGeneration;
  if (!cdp.connected && !activeIdePage()) throw new Error('CDP 未连接');
  const systemMode = id === 'system';
  if (systemMode) {
    id = await resolveSystemTheme();
    // 在第一次 await 之前记录 generation，旧的自动恢复和手动请求均不能覆盖后续选择。
    if (applyGeneration !== themeApplyGeneration || (!nativeOnly && readSessionState().themeTakeoverEnabled === false) ||
        (options.systemPoll && readSavedThemeId() !== 'system')) return { applied: false, cancelled: true };
    if (options.systemPoll && id === lastResolvedSystemTheme) return { applied: false, unchanged: true, system: true, resolved: id };
  }
  const takeoverEnabled = !nativeOnly && readSessionState().themeTakeoverEnabled !== false;
  if (id === 'nebula' && takeoverEnabled) {
    // 分开两个 CDP 回合：释放自定义 CSS/守护，让官方深色真正渲染，再接管毛玻璃。
    // 不改持久化接管开关，避免中途失败或并发操作留下错误的用户设置。
    await applyThemeByCdp('dark', { ...options, nativeOnly: true, videoPreflight: true });
    if (applyGeneration !== themeApplyGeneration || readSessionState().themeTakeoverEnabled === false) return { applied: false, cancelled: true };
    // Electron 后台窗口会节流 setTimeout/暂停 rAF；由 daemon 等待，
    // 再同步检查官方底色，不能让开关响应依赖 renderer 的下一帧。
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (applyGeneration !== themeApplyGeneration || readSessionState().themeTakeoverEnabled === false) return { applied: false, cancelled: true };
    const settled = await cdpSend('Runtime.evaluate', {
      expression: `(function () {
          var native = null;
          try { native = JSON.parse(localStorage.getItem('agent-ui-theme') || 'null'); } catch (_) {}
          return { ready: document.documentElement.getAttribute('data-theme') === 'dark' &&
            document.body.getAttribute('data-vscode-theme-name') === 'IDE Night' &&
            native && native.theme === 'dark' && !document.documentElement.hasAttribute('data-skin') &&
            document.documentElement.style.colorScheme === 'dark' &&
            !document.getElementById('wbs-theme-style') && !window.__wbsThemeGuard };
      })()`,
      returnByValue: true, timeout: 2000,
    });
    if (applyGeneration !== themeApplyGeneration || readSessionState().themeTakeoverEnabled === false) return { applied: false, cancelled: true };
    if (!settled || settled.exceptionDetails || !settled.result || !settled.result.value || !settled.result.value.ready) throw new Error('官方深色主题尚未就绪，请重试毛玻璃主题');
  }
  let _accUid = null;
  try { const _a = currentAccount(); _accUid = _a ? (_a.rawUid || _a.uid) : null; } catch (_) {}
  const uid = (typeof _accUid === 'string' && _accUid) ? _accUid : null;
  const theme = getTheme(id);
  const colors = (theme && theme.colors) || {};
  const allCssStr = Object.keys(colors).map((k) => k + ':' + colors[k] + ';').join('');
  // 局部容器覆盖：对已知硬编码容器追加同层变量（body[data-vscode-theme-name] 提升优先级）
  let localCssStr = '';
  for (const loc of LOCAL_THEME_OVERRIDES) {
    const parts = [];
    for (const v of loc.vars) {
      if (colors[v]) parts.push(v + ':' + colors[v] + ';');
    }
    if (parts.length) localCssStr += 'body[data-vscode-theme-name] ' + loc.sel + '{' + parts.join('') + '}';
  }
  const extrasCss = themeExtrasCss(id);
  const isDark = !!(theme && theme.dark);
  // 背景层：主题里带 video 且文件在时优先视频壁纸（#root 只留蒙版，画面交给 z-index:-1 的
  // <video> 层，见 wallpaper-video.js）；否则沿用图片方案：#root 背景 = data URL + 容器透明化。
  let bgCssStr = '';
  let themeVideo = null;
  if (theme && theme.video) {
    try {
      const videoPath = resolveVideoFile(THEMES_DIR, theme.id || id, theme.video);
      if (videoPath) {
        const stat = fs.statSync(videoPath);
        themeVideo = { path: videoPath, name: String(theme.video), size: stat.size, mtime: stat.mtimeMs };
      } else {
        log('[theme] 视频壁纸文件缺失，回落到图片背景: ' + theme.video);
      }
    } catch (_) {}
  }
  if (themeVideo || (theme && theme.image)) {
    try {
      // 全局黑色蒙版（默认 0.3，面板主题页可调）：rgba(0,0,0,α) 压在最上层，让背景更沉、文字更可读
      // 注意：opacity=0 是合法的「关闭蒙版」，不能用 || 兜底（0 会被当成 falsy 变成 0.1）
      const maskFile = path.join(DATA_DIR, 'mask.json');
      let mask = 0.3;
      try {
        if (fs.existsSync(maskFile)) {
          const v = parseFloat(JSON.parse(fs.readFileSync(maskFile, 'utf8')).opacity);
          if (!Number.isNaN(v)) mask = Math.min(1, Math.max(0, v));
        }
      } catch (_) {}
      const blur = readBackgroundBlur();
      const blurPx = Math.round(blur * MAX_BACKGROUND_BLUR_PX * 10) / 10;
      const blurCss = blurPx > 0
        ? 'backdrop-filter:blur(' + blurPx + 'px);-webkit-backdrop-filter:blur(' + blurPx + 'px);'
        : 'backdrop-filter:none;-webkit-backdrop-filter:none;';
      // 容器透明化对图片与视频完全一致：底层是什么都必须能透出来
      const containerCss = [
        'body[data-vscode-theme-name] .teams-container,body[data-vscode-theme-name] .teams-container.is-mac{background:transparent !important;' + blurCss + '}',
        'body[data-vscode-theme-name] [data-view-id]{background:transparent !important}',
        'body[data-vscode-theme-name] .main-content{background:transparent !important}',
        // 左侧菜单（会话列表）透明（用户 08-30 00:46 要求去掉毛玻璃，连同子组件全透明，背景图直接透出）
        'body[data-vscode-theme-name] .conversation-list,body[data-vscode-theme-name] [data-view-id=sidebar]{background:transparent !important;backdrop-filter:none !important;-webkit-backdrop-filter:none !important}',
        // 输入框区域：毛玻璃背景（用户要求加回：半透明 + 模糊，背景图透出）
        // 注意：聊天页 [class*="input-area-container"] 父容器改为透明（patch-40 处理），
        // 主页 .wb-home-composer 也改为透明（patch-37），毛玻璃只保留在输入框主体 _mainArea（patch-40）。
        'body[data-vscode-theme-name] [class*="chat-input"]{background:color-mix(in srgb,var(--wb-bg-primary) 40%,transparent) !important;backdrop-filter:blur(20px) saturate(1.15);-webkit-backdrop-filter:blur(20px) saturate(1.15)}',
        // 主内容区底部渐变保证可读
        'body[data-vscode-theme-name] [data-view-id=main-content]{background:linear-gradient(180deg,transparent 0 38%,color-mix(in srgb,var(--wb-bg-primary) 55%,transparent) 100%) !important}',
      ].join('');
      if (themeVideo) {
        bgCssStr = videoRootBackground(mask) + containerCss;
      } else {
        const safeId = String(theme.id || id).replace(/[^A-Za-z0-9_-]/g, '_');
        // 主题图片字段来自可导入的 JSON：只接受 THEMES_DIR 内的相对文件名，
        // 不能通过 ../ 或嵌套路径读到安装目录之外的任意本地文件。
        const themesRoot = path.resolve(THEMES_DIR);
        const safeThemePath = (base, name) => {
          const cleaned = String(name || '')
            .replace(/^([.][.][/\\])+/, '')
            .replace(/^[./\\]+/, '');
          const resolved = path.resolve(base, cleaned);
          return resolved === themesRoot || resolved.startsWith(themesRoot + path.sep) ? resolved : null;
        };
        const imageText = String(theme.image || '');
        const candidates = [
          safeThemePath(path.join(themesRoot, safeId), imageText),
          safeThemePath(path.join(themesRoot, safeId), 'background.' + imageText.split('.').pop()),
          safeThemePath(themesRoot, imageText),
        ].filter(Boolean);
        let imgPath = null;
        for (const c of candidates) {
          if (fs.existsSync(c)) { imgPath = c; break; }
        }
        // 兜底：按文件名在 themes 所有子目录里搜索（兼容旧 build 上传时目录 id 与主题 id 不一致的情况）
        if (!imgPath) {
          try {
            const wanted = String(theme.image).split('/').pop().split('\\').pop();
            for (const sub of fs.readdirSync(THEMES_DIR)) {
              const p = path.join(THEMES_DIR, sub, wanted);
              if (fs.existsSync(p)) { imgPath = p; break; }
            }
          } catch (_) {}
        }
        if (imgPath) {
          const buf = fs.readFileSync(imgPath);
          const ext = path.extname(imgPath).toLowerCase().replace('.jpeg', '.jpg');
          const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          const dataUrl = 'data:' + mime + ';base64,' + buf.toString('base64');
          // WBSS 背景图方案：背景图铺 #root，容器透明 + 半透明毛玻璃让底图透出
          // 遮罩/半透明度调低（40%/34%/30%）：背景图偏暗时让图更透出，毛玻璃更可见
          bgCssStr = [
            '#root{background:',
            'linear-gradient(rgba(0,0,0,' + mask + '),rgba(0,0,0,' + mask + ')),',
            'linear-gradient(90deg,color-mix(in srgb,var(--wb-bg-primary) 40%,transparent) 0 18%,transparent 42%),',
            'linear-gradient(180deg,transparent 0 58%,color-mix(in srgb,var(--wb-bg-primary) 50%,transparent) 100%),',
            'var(--wbs-wallpaper-image,url(' + dataUrl + ')) right center / cover no-repeat fixed !important;}',
            containerCss,
          ].join('');
        }
      }
    } catch (e) {
      log('[theme] 背景图加载失败: ' + e.message);
    }
  }
  const expr = `(function(){
    if (window.__wbsWallpaperRuntime) window.__wbsWallpaperRuntime.dispose();
    // 主题里没有视频就顺手摘掉视频层：daemon 重启后 lastVideoKey 是空的，
    // 靠这一步兜住"页面里还挂着上一版视频"的情况，不必依赖 daemon 的内存状态。
    // nebula 的官方深色预置（videoPreflight）不能摘：紧跟着就会重新挂载，
    // 提前摘掉会让几十 MB 的视频重下一遍。
    ${themeVideo || options.videoPreflight ? '' : 'if (window.__wbsVideoRuntime) window.__wbsVideoRuntime.dispose();'}
    var h = document.documentElement, b = document.body;
    if (!h || !b) return { pending: true };
    try {
      if (window.__wbsNativeAppearanceSync) clearInterval(window.__wbsNativeAppearanceSync);
      var nativeSheet = window.__wbsNativeAppearanceSheet;
      if (nativeSheet && document.adoptedStyleSheets) document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets).filter(function (sheet) { return sheet !== nativeSheet; });
      delete window.__wbsNativeAppearanceSync; delete window.__wbsNativeAppearanceSheet; delete window.__wbsNativeAppearanceKey;
    } catch (_) {}
    if (window.__wbsThemeGuard) window.__wbsThemeGuard.disconnect();
    delete window.__wbsThemeGuard;
    // 清理上一次应用遗留的 250ms 外观守护：历史上这里只覆盖 window 上的句柄，
    // 并发/重复应用会泄漏旧 interval（10s 自停读的是共享 window 句柄，只有最后一个能被清），
    // 泄漏的守护用陈旧 wantedMode 持续回写 DOM/localStorage，是关闭接管后主题无限来回切换的根因。
    try { if (window.__wbsThemeAppearanceGuard) clearInterval(window.__wbsThemeAppearanceGuard); } catch (_) {}
    try { if (window.__wbsThemeAppearanceGuardStop) clearTimeout(window.__wbsThemeAppearanceGuardStop); } catch (_) {}
    try {
      delete window.__wbsThemeAppearanceGuard; delete window.__wbsThemeAppearanceGuardStop;
      window.__wbsThemeAppearanceGuardToken = (window.__wbsThemeAppearanceGuardToken || 0) + 1;
    } catch (_) {}
    var WBS_UID = ${JSON.stringify(uid || null)};
    // WorkDaddy 自定义主题已应用标记：theme-patches 里部分规则用 html[data-wbs-theme] 限定
    // 只在 WorkDaddy 内置自定义主题下生效（官方默认主题不激活）。
    try { h.setAttribute('data-wbs-theme', ${id === 'default' || id === 'dark' ? "'0'" : "'1'"}); } catch (e) {}
    try { h.setAttribute('data-wbs-theme-id', ${JSON.stringify(id)}); } catch (e) {}
    // 联动 WorkBuddy 原生主题（源码 theme.ts ThemeManager + legacy-appearance-mode-storage）：
    // 1) 写 localStorage 'agent-ui-theme'（ThemeManager.saveTheme 同款结构），reload/重启后 WorkBuddy 自己恢复该主题；
    // 2) 写 'workbuddy.appearance.lastApplied'（getInitialTheme 优先读它，避免残留旧外观覆盖我们的配置）；
    // 3) 同步 'workbuddy.appearance.mode::*'（顶部「浅色/深色」开关存储，账号维度）与
    //    'workbuddy.appearance.state::*'（外观面板 currentTheme），否则启动时 AppearanceMenuItem/useAppearance
    //    会按账号原偏好（如 dark）恢复并覆盖我们的设置 —— 这是面板切主题被"弹回"的根因；
    // 4) 设置 body[data-vscode-theme-kind]，触发 ThemeManager 的 MutationObserver（syncThemeClassesFromAttribute），
    //    让 WorkBuddy 内部 useTheme hook / 组件 theme prop 实时跟随，等价调用原生 setTheme()。
    function wbsBuiltinAppearance(mode) {
      return {
        kind: 'theme',
        resourceKey: mode,
        nameZh: mode === 'dark' ? '深色' : '浅色',
        nameEn: mode === 'dark' ? 'Dark' : 'Light',
        vipLevel: 'free',
        updatedAt: 0,
        series: 'base',
        appearance: mode,
      };
    }
    function wbsSnapshotNativeAppearance() {
      if (!WBS_UID || ${options.release ? 'true' : 'false'}) return;
      try {
        var snapshotKey = 'workdaddy.theme.native-snapshot::' + WBS_UID;
        if (localStorage.getItem(snapshotKey)) return;
        var keys = [];
        var suffix = '::' + WBS_UID;
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (!k) continue;
          if ((k.indexOf('workbuddy.appearance.mode::') === 0 ||
               k.indexOf('workbuddy.appearance.state::') === 0 ||
               k.indexOf('workbuddy.appearance.lastApplied::') === 0) && k.endsWith(suffix)) {
            keys.push([k, localStorage.getItem(k)]);
          }
        }
        var globalKeys = ['agent-ui-theme', 'workbuddy.appearance.lastApplied', 'workbuddy.appearance.lastApplied.css', 'workbuddy.appearance.lastApplied::__identity'];
        for (var g = 0; g < globalKeys.length; g++) {
          var gv = localStorage.getItem(globalKeys[g]);
          if (gv !== null) keys.push([globalKeys[g], gv]);
        }
        localStorage.setItem(snapshotKey, JSON.stringify({ keys: keys, at: Date.now() }));
      } catch (_) {}
    }
    function wbsClearNativeCustomCss() {
      // ThemeManager 遇到 data-skin 会直接跳过主题同步；即使皮肤 CSS 已清空，
      // 也必须先解除这个标记，再发出 theme-kind 通知，才能更新官方组件状态。
      var skinId = h.getAttribute('data-skin');
      h.removeAttribute('data-skin');
      try {
        if (document.querySelectorAll) document.querySelectorAll('style[data-skin-sheet]').forEach(function (sheet) { sheet.textContent = ''; });
        var raw = localStorage.getItem('workbuddy.appearance.lastApplied.css');
        var cssState = null;
        var applied = null;
        try { cssState = JSON.parse(raw || 'null'); } catch (_) {}
        try { applied = JSON.parse(localStorage.getItem('workbuddy.appearance.lastApplied') || 'null'); } catch (_) {}
        var css = String((cssState || {}).css || '');
        var resourceKey = String(skinId || (cssState || {}).resourceKey || (applied || {}).resourceKey || '');
        var special = !!resourceKey && resourceKey !== 'light' && resourceKey !== 'dark';
        if ((!css && !special) || !document.adoptedStyleSheets || !document.adoptedStyleSheets.length) return;
        var kept = [];
        for (var i = 0; i < document.adoptedStyleSheets.length; i++) {
          var sheet = document.adoptedStyleSheets[i];
          var text = '';
          try { text = Array.from(sheet.cssRules || []).map(function (rule) { return rule.cssText; }).join('\\n'); } catch (_) {}
          // CSSOM serialization may differ from the downloaded CSS. When the
          // active resource is a special skin, WorkBuddy theme variables give
          // us a stable marker for the adopted sheet.
          var looksLikeCustomSkin = special && (
            text.indexOf('--cb-bg-primary') !== -1 ||
            text.indexOf('--wb-bg-primary') !== -1 ||
            text.indexOf('--cb-color') !== -1
          );
          if (text !== css && !looksLikeCustomSkin) kept.push(sheet);
          else if (typeof sheet.replaceSync === 'function') {
            // 官方 SkinManager 持有这张 sheet；保留挂载，避免后续官方换肤写入
            // 一张已被我们移除的 sheet，表现为“怎么切都没有效果”。
            sheet.replaceSync(''); kept.push(sheet);
          }
        }
        if (kept.length !== document.adoptedStyleSheets.length) document.adoptedStyleSheets = kept;
      } catch (_) {}
    }
    function wbsWriteAppearanceState(key, mode) {
      var state = {};
      try { state = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch (_) {}
      state.currentTheme = mode;
      // 切换账号前留下的官方待同步状态必须保留到云端初始化完成。
      if (state.pendingSync && state.pendingSync.theme) state.pendingSync.theme = mode;
      localStorage.setItem(key, JSON.stringify(state));
    }
    function wbsSyncAppearanceKeys(mode) {
      try {
        if (!WBS_UID) return;
        wbsSnapshotNativeAppearance();
        var builtin = wbsBuiltinAppearance(mode);
        var accountLastAppliedFound = false;
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (typeof k !== 'string' || !k.endsWith('::' + WBS_UID)) continue;
          if (k.indexOf('workbuddy.appearance.mode::') === 0) {
            localStorage.setItem(k, mode);
          } else if (k.indexOf('workbuddy.appearance.state::') === 0) {
            try { wbsWriteAppearanceState(k, mode); } catch (e3) {}
          } else if (k.indexOf('workbuddy.appearance.lastApplied::') === 0) {
            try { localStorage.setItem(k, JSON.stringify(builtin)); accountLastAppliedFound = true; } catch (e4) {}
          }
        }
        // 当前账号兜底键（个人版默认 accountType=personal、eid=personal），保证新账号也跟随
        if (WBS_UID) {
          localStorage.setItem('workbuddy.appearance.mode::personal::personal::' + WBS_UID, mode);
          try { wbsWriteAppearanceState('workbuddy.appearance.state::personal::' + WBS_UID, mode); } catch (e5) {}
          if (!accountLastAppliedFound) {
            try { localStorage.setItem('workbuddy.appearance.lastApplied::personal::' + WBS_UID, JSON.stringify(builtin)); } catch (e6) {}
          }
        }
      } catch (e7) {}
    }
    function wbsPrepareNativeAppearance(mode) {
      // 先清理官方特殊皮肤，再切换官方底色；毛玻璃直接用深色打底。
      wbsSnapshotNativeAppearance();
      wbsClearNativeCustomCss();
      wbsSyncNativeTheme(mode);
      h.classList.toggle('cb-dark', mode === 'dark');
      b.classList.toggle('vscode-dark', mode === 'dark');
    }
    function wbsSyncNativeTheme(mode) {
      var isLight = mode === 'light';
      var kind = isLight ? 'vscode-light' : 'vscode-dark';
      var name = isLight ? 'IDE Light' : 'IDE Night';
      try {
        localStorage.setItem('agent-ui-theme', JSON.stringify({ theme: mode, followSystem: false, vsCodeThemeName: name, vsCodeThemeKind: kind }));
        try { localStorage.setItem('workbuddy.appearance.lastApplied', JSON.stringify(wbsBuiltinAppearance(mode))); } catch (e2) {}
        wbsSyncAppearanceKeys(mode);
      } catch (e1) {}
      b.setAttribute('data-vscode-theme-kind', kind);
      b.setAttribute('data-vscode-theme-name', name);
      h.setAttribute('data-theme', mode);
    }
    // wbsSyncNativeThemeIdempotent：250ms 守护/keeper 的周期调用路径，属性同值时不写。
    function wbsSyncNativeThemeQuiet(mode) {
      var isLight = mode === 'light';
      var kind = isLight ? 'vscode-light' : 'vscode-dark';
      var name = isLight ? 'IDE Light' : 'IDE Night';
      if (h.getAttribute('data-theme') === mode &&
          b.getAttribute('data-vscode-theme-kind') === kind &&
          b.getAttribute('data-vscode-theme-name') === name) return false;
      wbsSyncNativeTheme(mode);
      return true;
    }
    if (${takeoverEnabled || options.release || nativeOnly ? 'true' : 'false'}) wbsPrepareNativeAppearance(${JSON.stringify(id === 'nebula' || nativeOnly ? 'dark' : 'light')});
    if (${options.release || nativeOnly ? 'true' : 'false'}) {
      wbsClearNativeCustomCss();
        // 清掉特殊皮肤缓存；外观快照留给 releaseThemeByCdp 立即恢复。
        try {
          localStorage.removeItem('workbuddy.appearance.lastApplied.css');
        } catch (_) {}
    }
    var s = document.getElementById('wbs-theme-style');
    if (${id === 'default' || id === 'dark' ? 'true' : 'false'}) {
      if (s) s.remove();
      // 原生浅色/深色只同步官方外观，不注入 WorkDaddy 色板和壁纸。
      h.classList.toggle('cb-dark', ${isDark ? 'true' : 'false'});
      b.classList.toggle('vscode-dark', ${isDark ? 'true' : 'false'});
      wbsSyncNativeTheme(${JSON.stringify(isDark ? 'dark' : 'light')});
    } else {
      if (${isDark ? 'true' : 'false'}) {
        // 深色主题：切官方深色模式（局部硬编码变量随之变深）
        h.setAttribute('data-theme', 'dark');
        h.classList.add('cb-dark');
        b.setAttribute('data-vscode-theme-name', 'IDE Night');
        b.classList.add('vscode-dark');
        wbsSyncNativeTheme('dark');
      } else {
        // 浅色主题：保持官方浅色主题名（选择器 body[data-vscode-theme-name] 需匹配）
        h.removeAttribute('data-theme'); h.classList.remove('cb-dark');
        b.setAttribute('data-vscode-theme-name', 'IDE Light'); b.classList.remove('vscode-dark');
        wbsSyncNativeTheme('light');
      }
      // 注入自定义色板（body 层覆盖，同优先级后插入胜出）+ 变量别名层（官方漏定义 token 重定向）
      var css = 'body[data-vscode-theme-name]{' + ${JSON.stringify(allCssStr)} + '}' +
        ${JSON.stringify(localCssStr)} +
        ${JSON.stringify(themeVarsCss(isDark, id))} +
        ${JSON.stringify(extrasCss)} + ${JSON.stringify(bgCssStr)};
      var st = s || document.createElement('style');
      st.id = 'wbs-theme-style';
      if (st.textContent !== css) st.textContent = css;
      if (!s) (document.head || document.documentElement).appendChild(st);
    }
    // 账号外观在 React 加载后可能再次写入深浅色；只守住已选主题的根属性，
    // 不扫描会话 DOM。手动切主题时上方会断开旧 observer，避免多份守护互相争抢。
    var wantedMode = ${JSON.stringify(id === 'default' || !isDark ? 'light' : 'dark')};
    var wantedDark = wantedMode === 'dark';
    var wantedKind = wantedDark ? 'vscode-dark' : 'vscode-light';
    var wantedName = wantedDark ? 'IDE Night' : 'IDE Light';
    function keepSelectedTheme() {
      if (h.getAttribute('data-theme') === wantedMode &&
          h.classList.contains('cb-dark') === wantedDark &&
          h.classList.contains('cb-light') === !wantedDark &&
          h.classList.contains('dark') === wantedDark &&
          h.classList.contains('light') === !wantedDark &&
          h.classList.contains('vscode-dark') === wantedDark &&
          h.classList.contains('vscode-light') === !wantedDark &&
          b.getAttribute('data-vscode-theme-kind') === wantedKind &&
          b.getAttribute('data-vscode-theme-name') === wantedName &&
          b.classList.contains('vscode-dark') === wantedDark &&
          b.classList.contains('vscode-light') === !wantedDark &&
          b.classList.contains('cb-dark') === wantedDark &&
          b.classList.contains('cb-light') === !wantedDark &&
          b.classList.contains('dark') === wantedDark &&
          b.classList.contains('light') === !wantedDark) return;
      h.classList.toggle('cb-dark', wantedDark);
      h.classList.toggle('cb-light', !wantedDark);
      h.classList.toggle('dark', wantedDark);
      h.classList.toggle('light', !wantedDark);
      h.classList.toggle('vscode-dark', wantedDark);
      h.classList.toggle('vscode-light', !wantedDark);
      b.classList.toggle('vscode-dark', wantedDark);
      b.classList.toggle('vscode-light', !wantedDark);
      b.classList.toggle('cb-dark', wantedDark);
      b.classList.toggle('cb-light', !wantedDark);
      b.classList.toggle('dark', wantedDark);
      b.classList.toggle('light', !wantedDark);
      wbsSyncNativeTheme(wantedMode);
    }
    keepSelectedTheme();
    if (${takeoverEnabled ? 'true' : 'false'} && typeof MutationObserver !== 'undefined') {
      var guard = new MutationObserver(keepSelectedTheme);
      guard.observe(h, { attributes: true, attributeFilter: ['class', 'data-theme'] });
      guard.observe(b, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-kind', 'data-vscode-theme-name'] });
      window.__wbsThemeGuard = guard;
    }
    if (${takeoverEnabled ? 'true' : 'false'} && WBS_UID && typeof setInterval === 'function') {
      function wbsHasSpecialNativeAppearance() {
        try {
          var globalCss = null;
          try { globalCss = JSON.parse(localStorage.getItem('workbuddy.appearance.lastApplied.css') || 'null'); } catch (_) {}
          if (globalCss && globalCss.resourceKey && globalCss.resourceKey !== 'light' && globalCss.resourceKey !== 'dark') return true;
          var globalApplied = null;
          try { globalApplied = JSON.parse(localStorage.getItem('workbuddy.appearance.lastApplied') || 'null'); } catch (_) {}
          if (globalApplied && globalApplied.resourceKey && globalApplied.resourceKey !== 'light' && globalApplied.resourceKey !== 'dark') return true;
          var suffix = '::' + WBS_UID;
          for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (!k || !k.endsWith(suffix)) continue;
            if (k.indexOf('workbuddy.appearance.lastApplied::') === 0) {
              var item = null;
              try { item = JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) {}
              if (item && item.resourceKey && item.resourceKey !== 'light' && item.resourceKey !== 'dark') return true;
            } else if (k.indexOf('workbuddy.appearance.state::') === 0) {
              var state = null;
              try { state = JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) {}
              if (state && state.currentTheme && state.currentTheme !== wantedMode && state.currentTheme !== 'light' && state.currentTheme !== 'dark') return true;
            }
          }
        } catch (_) {}
        return false;
      }
      function wbsHoldNativeAppearance() {
        if (!wbsHasSpecialNativeAppearance()) return;
        wbsClearNativeCustomCss();
        wbsSyncNativeThemeQuiet(wantedMode);
        keepSelectedTheme();
      }
      wbsHoldNativeAppearance();
      // token + 闭包句柄双保险：任何并发/重复应用都不会泄漏旧 interval；
      // 万一泄漏（如被新版 token 顶替），旧 interval 下一次 fire 即自杀。
      var wbsGuardToken = (window.__wbsThemeAppearanceGuardToken = (window.__wbsThemeAppearanceGuardToken || 0) + 1);
      var wbsGuardInterval = setInterval(function () {
        if (window.__wbsThemeAppearanceGuardToken !== wbsGuardToken) { try { clearInterval(wbsGuardInterval); } catch (_) {} return; }
        wbsHoldNativeAppearance();
      }, 250);
      window.__wbsThemeAppearanceGuard = wbsGuardInterval;
      window.__wbsThemeAppearanceGuardStop = setTimeout(function () {
        try { clearInterval(wbsGuardInterval); } catch (_) {}
        if (window.__wbsThemeAppearanceGuard === wbsGuardInterval) {
          try { delete window.__wbsThemeAppearanceGuard; delete window.__wbsThemeAppearanceGuardStop; } catch (_) {}
        }
      }, 10000);
    }
    var cs = getComputedStyle(b);
    return { applied: ${id === 'default' ? 'false' : 'true'}, dark: ${isDark ? 'true' : 'false'}, bg: cs.getPropertyValue('--vscode-editor-background').trim(), text: cs.getPropertyValue('--vscode-editor-foreground').trim() };
  })()`;
  let r;
  let v;
  let lastError = null;
  // 页面导航时旧 target 的 WebSocket 会短暂失效。重新发现 target 并等待 body
  // 就绪，避免把正常的渲染竞态显示成“应用主题失败”。
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!cdp.connected) {
        await connectCdp();
      } else if (attempt) {
        await cdpActivatePage();
      }
      // 重连重试也必须服从后续主题选择或关闭接管，不能把过期阶段重新应用。
      if (applyGeneration !== themeApplyGeneration) return { applied: false, cancelled: true };
      if (options.release && (readSessionState().themeTakeoverEnabled !== false || applyGeneration !== themeApplyGeneration)) return { applied: false, takeover: readSessionState().themeTakeoverEnabled !== false };
      if (options.automatic && ((!nativeOnly && readSessionState().themeTakeoverEnabled === false) || applyGeneration !== themeApplyGeneration)) return { applied: false, takeover: false };
      r = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true });
      if (applyGeneration !== themeApplyGeneration) return { applied: false, cancelled: true };
      if (r && r.exceptionDetails) {
        const detail = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
        throw new Error(detail || r.exceptionDetails.text || 'Runtime.evaluate 执行失败');
      }
      v = r && r.result && r.result.value;
      if (v && !v.pending) {
        if (PROFILE.kind === 'codebuddy' && applyGeneration === themeApplyGeneration) {
          const ideTargets = [...idePages.values()].filter((entry) =>
            !entry.closed && entry.ws && entry.ws.readyState === 1);
          if (ideTargets.length) {
            const results = await Promise.allSettled(ideTargets.map((entry) =>
              ideSend(entry, 'Runtime.evaluate', { expression: expr, returnByValue: true })));
            const failed = results.filter((item) => item.status === 'rejected').length;
            if (failed) log('[theme] IDE 页面主题同步失败: ' + failed + '/' + results.length);
          }
        }
        break;
      }
      lastError = v && v.pending
        ? new Error('WorkBuddy 页面尚未完成加载')
        : new Error('Runtime.evaluate 未返回主题结果');
    } catch (error) {
      lastError = error;
      if (!cdp.ws || cdp.ws.readyState !== 1 || /closed|socket|connection|CDP/i.test(String(error && error.message || error))) {
        cdp.connected = false;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
  if (!v) {
    const detail = lastError && lastError.message ? lastError.message : '未知 CDP 响应';
    log('[theme] 应用主题失败: ' + detail);
    throw new Error('应用主题失败: ' + detail);
  }
  // 视频壁纸层在主题 CSS 之后挂载/摘除：此刻 #root 已经留出背景层，视频到位即可见。
  // 同一个视频重复应用（拖蒙版、改毛玻璃）命中 key，不会重新拉流。
  let videoMounted = null;
  if (takeoverEnabled && themeVideo) {
    videoMounted = await applyVideoWallpaperByCdp(themeVideo, id);
  } else if (lastVideoKey && !options.videoPreflight) {
    await disposeVideoWallpaperByCdp();
  }
  // 视频壁纸下不启用图片随机轮换：两者抢同一层背景。
  if (!themeVideo && id === 'nebula' && takeoverEnabled && wallpaperRotation.status().mode === 'random') {
    wallpaperRotation.restore().catch(() => {});
  }
  // 浅色成功恢复官方样式时 applied=false（无自定义覆盖），仍须启动轮询并更新基线。
  if (systemMode && (v.applied || id === 'default')) {
    lastResolvedSystemTheme = id;
    startSystemThemePolling();
  }
  // 真正应用成功就清掉历史硬失败，否则 /api/themes 会一直报「已保存但应用失败」，
  // 即使页面已经跟上（例如重连后的自动恢复）。
  if (v.applied) lastThemeApplyFailure = null;
  return { ok: true, applied: v.applied, dark: v.dark, bg: v.bg, text: v.text,
    ...(videoMounted === null ? {} : { video: videoMounted }),
    ...(systemMode ? { system: true, resolved: id } : {}) };
}

/**
 * 通过 CDP 清空 WorkBuddy 输入框（点暂存按钮入队成功后调用，让输入框内容随之清空）。
 * 实现：focus -> range 全选 -> execCommand('delete')。
 * 注意：不能用 CDP Input.dispatchKeyEvent 模拟 Cmd+A —— 在此环境会挂起（页面主线程无响应）。
 */
async function clearComposerByCdp() {
  if (!cdp.connected) throw new Error('CDP 未连接');
  const expr = `(function(){
    try {
      var mic = document.querySelector('.voice-mic-wrap');
      var ed = null;
      if (mic) {
        var p = mic.parentElement;
        for (var up = 0; up < 6 && p; up++) {
          var e = p.querySelector('[contenteditable="true"]');
          if (e) { ed = e; break; }
          p = p.parentElement;
        }
      }
      if (!ed) {
        var all = document.querySelectorAll('[contenteditable="true"]'), best = null, bestBottom = -Infinity;
        for (var i = 0; i < all.length; i++) {
          var r = all[i].getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.bottom > bestBottom) { best = all[i]; bestBottom = r.bottom; }
        }
        ed = best;
      }
      if (!ed) return { ok: false, error: 'no editor' };
      ed.focus();
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(ed);
      sel.removeAllRanges(); sel.addRange(range);
      document.execCommand('delete');
      ed.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`;
  const r = await cdpSend('Runtime.evaluate', { expression: expr, returnByValue: true });
  const v = r.result && r.result.value;
  if (!v || !v.ok) throw new Error((v && v.error) || '无法清空输入框');
  await new Promise((r2) => setTimeout(r2, 250));
  return { cleared: true };
}

/**
 * 通过 CDP 把暂存内容发送到 WorkBuddy 输入框：
 * 0) 等待 AI 空闲（避免回复中输入框状态异常导致还原失败、消息进队列自动发送）
 * 1) 聚焦输入框（与 inject.js findComposer 相同策略，独立实现，不依赖注入组件）
 * 2) Input.insertText 真实键入文本（触发 beforeinput，Slate/React 完全感知）
 * 3) 找到发送按钮（操作栏最右圆形可点击元素，与 inject.js findSendButton 相同算法）并真实鼠标点击
 */
async function sendStashToComposer(record) {
  if (!cdp.connected) throw new Error('CDP 未连接，无法发送');
  // A successful click may destroy the old renderer realm before CDP can
  // return its result. Retry/ignore this only after the send click (or while
  // confirming that click), where retrying the action could duplicate a message.
  const isRendererNavigationRace = (error) => /Promise was collected|Execution context was destroyed|Cannot find (?:default execution context|context with specified id)/i.test(
    String(error && error.message || error),
  );
  log('[quick-phrase-diagnostics] composer:start ' + JSON.stringify({ targetUrl: cdp.targetUrl, itemCount: record && record.content && Array.isArray(record.content.items) ? record.content.items.length : 0 }));
  // 等待 AI 空闲：若正在回复，最多等 60 秒；期间前端会提示"等待空闲"
  const idle = await waitAiIdle(60000, record.isCancelled ? 100 : 500, record.isCancelled);
  if (record.guard) await record.guard();
  const guardedSend = async (method, params) => { if (record.guard) await record.guard(); return cdpSend(method, params); };
  if (!idle) throw new Error('对话持续回复中（等待 60 秒仍未空闲），已取消发送，请稍后再试');
  const content = record.content || {};
  const allItems = (content.items || []).filter((it) => it && typeof it === 'object');
  const imageItems = allItems.filter((it) => it.type === 'image' && (it.imageBase64 || (typeof it.data === 'string' && it.data)));
  const blockItems = allItems.filter((it) => it.type !== 'image' && (it.name || it.uri || (it._meta && (it._meta.type || it._meta.mentionType))));
  // 文本：剔除所有 item 的文本占位符（name/title/displayText），避免还原块后文字重复
  let text = (content.text || '').toString();
  const placeholders = [];
  for (const it of allItems) {
    const cands = [it.name, it.title, it._meta && it._meta.displayText];
    for (const c of cands) {
      const s = (c || '').trim();
      if (s && placeholders.indexOf(s) < 0) placeholders.push(s);
    }
  }
  placeholders.sort((a, b) => b.length - a.length); // 先删长的，避免子串误删
  for (const ph of placeholders) {
    const esc = ph.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp('\\s*' + esc + '\\s*', 'g'), '\n');
  }
  // 规整：折叠连续空行（保留至多 2 行）、去掉零宽字符与首尾空白
  text = text.replace(/\n{3,}/g, '\n\n').replace(/[\uFEFF\u200B]+/g, '').replace(/\s+$/g, '').trimStart();
  if (!text && !allItems.length) throw new Error('暂存内容为空');

  const focusExpr = `(function(){
    try {
      function visibleEditor(element) {
        if (!element || element.closest('.wbs-root')) return false;
        var rect = element.getBoundingClientRect(), style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      }
      var mic = document.querySelector('.voice-mic-wrap');
      var ed = null;
      if (mic) {
        var p = mic.parentElement;
        for (var up = 0; up < 6 && p; up++) {
          var e = p.querySelector('[contenteditable="true"],textarea') || p.querySelector('[data-slate-editor="true"]');
          if (visibleEditor(e)) { ed = e; break; }
          p = p.parentElement;
        }
      }
      if (!ed) {
        var all = Array.from(document.querySelectorAll('[contenteditable="true"],textarea')).filter(visibleEditor);
        if (mic && all.length) {
          var mr = mic.getBoundingClientRect(), best = null, bd = Infinity;
          for (var i = 0; i < all.length; i++) {
            var r = all[i].getBoundingClientRect();
            if (r.height > 0 && r.bottom > 0 && r.bottom <= mr.top + 40) {
              var d = mr.top - r.bottom;
              if (d >= 0 && d < bd) { bd = d; best = all[i]; }
            }
          }
          if (best) ed = best;
        }
        if (!ed && all.length) {
          ed = all.find(function(element) { return !!element.closest('.cr-input-box,.wb-home-composer'); }) ||
            all.sort(function(left, right) { return right.getBoundingClientRect().bottom - left.getBoundingClientRect().bottom; })[0];
        }
      }
      if (!ed) return { ok: false, error: '未找到输入框' };
      ed.focus();
      ed.scrollIntoView({ block: 'nearest' });
      try {
        var sel = window.getSelection();
        if (sel && sel.selectAllChildren) { sel.selectAllChildren(ed); sel.collapseToEnd(); }
      } catch (_) {}
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`;
  const fr = await guardedSend('Runtime.evaluate', { expression: focusExpr, returnByValue: true });
  const fv = fr.result && fr.result.value;
  if (!fv || !fv.ok) throw new Error((fv && fv.error) || '无法聚焦输入框');

  // 1.5) 清空输入框已有内容（避免与暂存内容拼接）。
  // 关键：不能用 document.execCommand('delete') —— execCommand 绕过 Slate 的 model 同步，
  // 会破坏编辑器内部 selection 状态，导致之后「退格/全选失效、只能追加文字」。
  // 使用 CDP 编辑命令全选 + 真实 Backspace 删除，让 Slate 感知 selection / beforeinput。
  const clearExpr = `(function(){
    try {
      var mic = document.querySelector('.voice-mic-wrap');
      var ed = null;
      if (mic) {
        var p = mic.parentElement;
        for (var up = 0; up < 6 && p; up++) { var e = p.querySelector('[contenteditable="true"],textarea'); if (e) { ed = e; break; } p = p.parentElement; }
      }
      if (!ed) {
        var all = document.querySelectorAll('[contenteditable="true"],textarea'), best = null, bestBottom = -Infinity;
        for (var i = 0; i < all.length; i++) {
          var r = all[i].getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.bottom > bestBottom) { best = all[i]; bestBottom = r.bottom; }
        }
        ed = best;
      }
      if (!ed) return { ok: false, error: 'no editor' };
      ed.focus();
      // Slate renders its placeholder inside the editor. It is not a draft;
      // inspect a detached clone so the live editor and its selection stay intact.
      var clone = ed.cloneNode(true);
      clone.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(function(node){ node.remove(); });
      var editorText = ed.tagName === 'TEXTAREA' ? ed.value : (clone.innerText || clone.textContent || '');
      return { ok: true, hasContent: (String(editorText || '').replace(/[\\uFEFF\\u200B\\u00A0]/g, '').trim().length > 0) || !!ed.querySelector('[data-contentblock]') };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`;
  const clr = await guardedSend('Runtime.evaluate', { expression: clearExpr, returnByValue: true });
  const clrV = clr.result && clr.result.value;
  if (!clrV || !clrV.ok) throw new Error((clrV && clrV.error) || '无法聚焦输入框');
  if (record.requireEmpty && clrV.hasContent) throw new Error('会话输入框非空，未覆盖草稿、未发送');
  // CodeBuddy's Slate editor must be changed through its imperative ref. CDP
  // Input events can update the rendered DOM while leaving the Slate model
  // empty, which greys out Send and makes Backspace appear ineffective.
  let nativeTextInserted = false;
  if (typeof PROFILE !== 'undefined' && PROFILE &&
      (PROFILE.id === 'codebuddy-cn' || PROFILE.id === 'codebuddy-intl')) {
    const nativeInsertExpr = `(async function(){try{
      var ed=document.querySelector('[data-slate-editor="true"]'), f=ed&&ed[Object.keys(ed).find(function(k){return k.indexOf('__reactFiber')===0;})], ref=null;
      for(var i=0;f&&i<40;i++,f=f.return){if(f.ref&&f.ref.current&&typeof f.ref.current.replace==='function'&&typeof f.ref.current.prepareBeforeSubmit==='function'){ref=f.ref.current;break;}}
      if(ref){
        ref.replace([{type:'text',text:${JSON.stringify(text)}}]);
        if(typeof ref.flushPendingContentChange==='function') ref.flushPendingContentChange();
        return {ok:true,length:typeof ref.string==='function'?ref.string().length:${JSON.stringify(text)}.length,mode:'ref'};
      }
      var adapter=window.__wbsAdapter;
      if(adapter&&typeof adapter.requestInsertContentBlocks==='function'){
        // The renderer callback is intentionally fire-and-forget; awaiting its
        // return value can hang the CDP evaluation even though the edit landed.
        try { adapter.requestInsertContentBlocks({contentBlocks:[],clearFirst:true}); } catch (_) {}
        await new Promise(function(resolve){setTimeout(resolve,120)});
        try { adapter.requestInsertContentBlocks({contentBlocks:[{type:'text',text:${JSON.stringify(text)}}],promptText:${JSON.stringify(text)},clearFirst:false}); } catch (_) {}
        await new Promise(function(resolve){setTimeout(resolve,120)});
        return {ok:true,length:${JSON.stringify(text)}.length,mode:'adapter'};
      }
      return {ok:false,error:'未找到 CodeBuddy 编辑器接口'};
    }catch(e){return {ok:false,error:String(e)}}})()`;
    const nr = await guardedSend('Runtime.evaluate', { expression: nativeInsertExpr, returnByValue: true, awaitPromise: true });
    const nv = nr.result && nr.result.value;
    if (!nv || !nv.ok) throw new Error((nv && nv.error) || 'CodeBuddy 输入框同步失败');
    nativeTextInserted = true;
  }
  if (!nativeTextInserted && clrV.hasContent) {
    // 直接执行 renderer 编辑命令，不经过 macOS 原生菜单快捷键。
    // 旧 Cmd+A 把 Windows 的 65 当作 macOS 原生键码，会误弹“关于 WorkBuddy”并阻塞 CDP。
    await guardedSend('Input.dispatchKeyEvent', { type: 'rawKeyDown', commands: ['selectAll'] });
    await guardedSend('Input.dispatchKeyEvent', { type: 'keyUp' });
    await new Promise((r) => setTimeout(r, 120));
    await guardedSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await guardedSend('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    await new Promise((r) => setTimeout(r, 300));
  }

  // 真实键入文本：逐行 insertText，行间 Shift+Enter 换行（trusted 键盘事件，Slate 生成段落；
  // 不能一次 insertText 整个文本——其中的 \n 不会在 Slate 中变成段落）
  const lines = text.split('\n');
  for (let li = 0; !nativeTextInserted && li < lines.length; li++) {
    if (lines[li]) {
      const CHUNK = 4000;
      for (let i = 0; i < lines[li].length; i += CHUNK) {
        await guardedSend('Input.insertText', { text: lines[li].slice(i, i + CHUNK) });
        if (i + CHUNK < lines[li].length) await new Promise((r) => setTimeout(r, 40));
      }
    }
    if (li < lines.length - 1) {
      await guardedSend('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 8 }); // Shift+Enter
      await guardedSend('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', modifiers: 8 });
    }
  }

  // 图片还原：构造含 image File 的合成 paste 事件，触发 WorkBuddy 的 onPasteFiles 插入 contentblock。
  // 关键：
  //  - 必须先 focus（activeElement 需在粘贴容器内），否则 handlePaste 直接忽略
  //  - 必须先有真实文本输入重建有效 selection（execCommand 清空后 selection 可能无效，合成 paste 会被忽略）
  //  - 还原后轮询验证 contentblock 数量是否增加；未增加说明当前会话不支持图片附件（降级为仅文字）
  const countExpr = `(function(){
    var mic = document.querySelector('.voice-mic-wrap');
    var ed = null;
    if (mic) { var p = mic.parentElement;
      for (var up = 0; up < 6 && p; up++) { var e = p.querySelector('[contenteditable="true"],textarea'); if (e) { ed = e; break; } p = p.parentElement; } }
    if (!ed) {
      var all = document.querySelectorAll('[contenteditable="true"],textarea'), best = null, bestBottom = -Infinity;
      for (var i = 0; i < all.length; i++) { var r = all[i].getBoundingClientRect(); if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.bottom > bestBottom) { best = all[i]; bestBottom = r.bottom; } }
      ed = best;
    }
    return ed ? ed.querySelectorAll('[data-contentblock]').length : 0;
  })()`;
  const countBlocks = async () => {
    const r = await guardedSend('Runtime.evaluate', { expression: countExpr, returnByValue: true });
    return (r.result && r.result.value) || 0;
  };
  let imagesRestored = 0;
  let imagesFailed = 0;
  let blocksRestored = 0;
  let blocksFailed = 0;

  // 通用「合成 paste 后轮询验证 contentblock 增加」
  const pasteAndVerify = async (dtScript) => {
    const before = await countBlocks();
    const pasteExpr = `(function(){
      try {
        var mic = document.querySelector('.voice-mic-wrap');
        var ed = null;
        if (mic) { var p = mic.parentElement;
          for (var up = 0; up < 6 && p; up++) { var e = p.querySelector('[contenteditable="true"],textarea'); if (e) { ed = e; break; } p = p.parentElement; } }
        if (!ed) {
          var all = document.querySelectorAll('[contenteditable="true"],textarea'), best = null, bestBottom = -Infinity;
          for (var i = 0; i < all.length; i++) { var r = all[i].getBoundingClientRect(); if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.bottom > bestBottom) { best = all[i]; bestBottom = r.bottom; } }
          ed = best;
        }
        if (!ed) return { ok: false, error: 'no editor' };
        ed.focus();
        var sel = window.getSelection();
        if (sel && sel.selectAllChildren) { sel.selectAllChildren(ed); sel.collapseToEnd(); }
        var dt = new DataTransfer();
        ${dtScript}
        var ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        ed.dispatchEvent(ev);
        return { ok: true };
      } catch (e) { return { ok: false, error: String(e) }; }
    })()`;
    const ir = await guardedSend('Runtime.evaluate', { expression: pasteExpr, returnByValue: true });
    const iv = ir.result && ir.result.value;
    if (!iv || !iv.ok) return false;
    // 轮询验证（最多 ~3 秒）contentblock 数量是否增加
    for (let t = 0; t < 10; t++) {
      await new Promise((r) => setTimeout(r, 300));
      const now = await countBlocks();
      if (now > before) return true;
    }
    return false;
  };

  // 1) 图片：合成 paste 携带 image File（走 WorkBuddy 的 onPasteFiles）
  for (const it of imageItems) {
    let b64 = it.imageBase64 || (typeof it.data === 'string' ? it.data : '');
    if (!b64) continue;
    let mime = 'image/png';
    if (b64.indexOf('data:') === 0) {
      const m = b64.match(/^data:([^;,]+)[;,]/);
      if (m && m[1]) mime = m[1];
      b64 = b64.slice(b64.indexOf(',') + 1);
    }
    const name = (it.name || 'image.png').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    const dtScript =
      'var bin = atob(' + JSON.stringify(b64) + ');' +
      'var bytes = new Uint8Array(bin.length);' +
      'for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);' +
      'dt.items.add(new File([bytes], ' + JSON.stringify(name) + ', { type: ' + JSON.stringify(mime) + ' }));';
    const ok = await pasteAndVerify(dtScript);
    if (ok) imagesRestored++;
    else imagesFailed++;
  }

  // 2) 非图片块（skill / 文件 / 上下文等 resource_link）：
  //    WorkBuddy 的 Slate onPaste 走 React 合成事件，不响应脚本派发的合成 paste（实测静默失败），
  //    因此无法还原为块——回填为文字行（显示文本），保证内容不丢失。
  let blockText = '';
  for (const it of blockItems) {
    const disp = (it._meta && it._meta.displayText) || it.title || it.name || '';
    if (disp) blockText += (blockText ? '\n' : '') + disp;
  }
  if (blockText) text = text ? text + '\n' + blockText : blockText;
  blocksFailed = blockItems.length;

  const sendExpr = `(function(){
    try {
      // WorkBuddy 新版输入框有稳定的官方发送按钮；优先使用它，避免把增强/语音
      // 等同样是圆形的 toolbar 控件误判为发送。
      var sendLabel = '\\u53d1\\u9001';
      function visible(button) {
        var r = button.getBoundingClientRect(), s = getComputedStyle(button);
        return r.width >= 16 && r.height >= 16 && r.bottom > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      }
      // Native CodeBuddy has square, unlabelled IconButtons. Its submit
      // callback prepares/flushed Slate content; resolve that exact control.
      if (document.querySelector('#codebuddy-agents-container')) {
        var compat = window.__wbsWorkBuddyCompat;
        var nativeSend = compat && compat.findCodeBuddySendButton(document);
        if (!nativeSend || !visible(nativeSend)) return { ok: false, retryable: true, error: '未找到 CodeBuddy 发送按钮' };
        var nativeStyle = getComputedStyle(nativeSend);
        if (nativeSend.disabled || nativeSend.getAttribute('aria-disabled') === 'true' ||
            /(?:^|\\s)_disabled_/.test(nativeSend.className) || nativeStyle.pointerEvents === 'none') {
          return { ok: false, retryable: true, error: '发送按钮禁用（输入内容未被识别）' };
        }
        nativeSend.scrollIntoView({ block: 'center', inline: 'center' });
        var nativeRect = nativeSend.getBoundingClientRect();
        // Agents 页面的发送控件要求真实指针事件（click() 只更新内部状态）；
        // 其余 CodeBuddy 原生按钮继续走 onClick。
        var selector = nativeSend.closest && nativeSend.closest('[data-cb-composer-main]')
          ? 'codebuddy-agents-send-button'
          : 'codebuddy-official-send-button';
        return { ok: true, x: nativeRect.x + nativeRect.width / 2, y: nativeRect.y + nativeRect.height / 2, selector: selector };
      }
      var active = document.activeElement;
      var inputBox = active && active.closest ? active.closest('.cr-input-box') : null;
      if (!inputBox) {
        var boxes = Array.from(document.querySelectorAll('.cr-input-box')).filter(visible);
        if (boxes.length > 1) return { ok: false, retryable: true, error: '未找到发送按钮' };
        inputBox = boxes[0] || null;
      }
      var officialButtons = Array.from((inputBox || document).querySelectorAll('button.cr-send-button,button[aria-label="' + sendLabel + '"],[role="button"][aria-label="' + sendLabel + '"],button[aria-label="Send"],[role="button"][aria-label="Send"]'));
      var official = officialButtons.find(function(button) {
        return visible(button) && !button.closest('.wbs-root') && !button.classList.contains('cr-send-button--stop');
      });
      if (official) {
        var or = official.getBoundingClientRect(), os = getComputedStyle(official);
        var od = official.disabled === true || official.hasAttribute('disabled') || official.getAttribute('aria-disabled') === 'true';
        if (or.width >= 16 && or.height >= 16 && or.bottom > 0 && os.display !== 'none' && os.visibility !== 'hidden') {
          // A disabled official button is still the correct target. Account/model
          // startup may enable it later; never fall through to another control.
          if (od || os.pointerEvents === 'none') return { ok: false, retryable: true, error: '发送按钮禁用（输入内容未被识别）' };
          official.scrollIntoView({ block: 'center', inline: 'center' });
          or = official.getBoundingClientRect();
          return { ok: true, x: or.x + or.width / 2, y: or.y + or.height / 2, selector: 'official-send-button' };
        }
      }
      // The modern toolbar may still be mounting. Keep waiting within this
      // composer instead of guessing a different toolbar's circular control.
      if (inputBox || officialButtons.length) return { ok: false, retryable: true, error: '未找到发送按钮' };
      var mic = document.querySelector('.voice-mic-wrap');
      var row = mic ? mic.parentElement : null;
      if (!row) {
        var allEd = document.querySelectorAll('[contenteditable="true"],textarea'), ed = null, bestBottom = -Infinity;
        for (var ei = 0; ei < allEd.length; ei++) { var er = allEd[ei].getBoundingClientRect(); if (er.width > 0 && er.height > 0 && er.bottom > 0 && er.bottom > bestBottom) { ed = allEd[ei]; bestBottom = er.bottom; } }
        if (ed) {
          var er2 = ed.getBoundingClientRect();
          var buttons = document.querySelectorAll('button,[role="button"]'), candidates = [];
          for (var bi = 0; bi < buttons.length; bi++) {
            var b0 = buttons[bi];
            if (b0.closest && b0.closest('.wbs-root,.wbs-stash-inline')) continue;
            var br0 = b0.getBoundingClientRect(), cs0 = getComputedStyle(b0);
            var click0 = b0.tagName === 'BUTTON' || b0.getAttribute('role') === 'button';
            var circ0 = /%/.test(cs0.borderRadius || '') || parseFloat(cs0.borderRadius || '0') >= Math.min(br0.width, br0.height) / 2 - 3;
            if (click0 && circ0 && br0.width >= 16 && br0.height >= 16 && br0.bottom > er2.bottom - 140 && br0.top < er2.bottom + 180) candidates.push(b0);
          }
          if (candidates.length) row = candidates[candidates.length - 1].parentElement;
        }
      }
      if (!row || !row.children) return { ok: false, error: '未找到操作栏' };
      var kids = row.children, matches = [];
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        var cs = getComputedStyle(k);
        var isClick = k.getAttribute && (k.getAttribute('role') === 'button' || k.tagName === 'BUTTON');
        var r = k.getBoundingClientRect();
        var w = r.width, h = r.height;
        if (!isClick || w < 16 || h < 16) continue;
        var circular = /%/.test(cs.borderRadius) || parseFloat(cs.borderRadius || '0') >= Math.min(w, h) / 2 - 3;
        if (circular) matches.push(k);
      }
      if (!matches.length) return { ok: false, error: '未找到发送按钮' };
      var btn = matches[matches.length - 1];
      var dis = btn.disabled === true || (btn.hasAttribute && btn.hasAttribute('disabled'));
      if (dis) return { ok: false, retryable: true, error: '发送按钮禁用（输入内容未被识别）' };
      btn.scrollIntoView({ block: 'center', inline: 'center' });
      var b = btn.getBoundingClientRect();
      return { ok: true, x: b.x + b.width / 2, y: b.y + b.height / 2 };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`;
  // Only retry the readiness probe, never typing or submitting: after a switch
  // React may need more than one frame to enable the official send button.
  const sendDeadline = Date.now() + 5000;
  let sv;
  while (Date.now() < sendDeadline) {
    if (record.isCancelled && record.isCancelled()) throw new Error('任务已停止');
    const sr = await guardedSend('Runtime.evaluate', { expression: sendExpr, returnByValue: true });
    sv = sr.result && sr.result.value;
    if (!sv || sv.ok || !sv.retryable || Date.now() >= sendDeadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(200, sendDeadline - Date.now())));
  }
  if (Date.now() >= sendDeadline) throw new Error('等待发送按钮可点击超时（5 秒），未发送');
  if (!sv || !sv.ok) throw new Error((sv && sv.error) || '未找到发送按钮');
  if (record.guard) await record.guard();
  if (record.beforeSubmit) await record.beforeSubmit();
  if (sv.selector === 'codebuddy-official-send-button') {
    // CodeBuddy's official onClick prepares and flushes Slate itself and does
    // not inspect isTrusted. Dispatch on that control once: CDP mouse ACKs can
    // stall after the phrase popup closes, and toolbar positions can also move.
    const submitted = await guardedSend('Runtime.evaluate', { expression: `(function(){/* codebuddy-submit-once */
      var compat = window.__wbsWorkBuddyCompat;
      var button = compat && compat.findCodeBuddySendButton(document);
      if (!button) return { ok: false, error: '未找到 CodeBuddy 发送按钮' };
      var rect = button.getBoundingClientRect(), style = getComputedStyle(button);
      if (button.disabled || button.getAttribute('aria-disabled') === 'true' ||
          /(?:^|\\s)_disabled_/.test(button.className) || style.pointerEvents === 'none' ||
          style.display === 'none' || style.visibility === 'hidden' || !rect.width || !rect.height) {
        return { ok: false, error: 'CodeBuddy 发送按钮不可用，未发送' };
      }
      button.click();
      return { ok: true };
    })()`, returnByValue: true });
    const value = submitted.result && submitted.result.value;
    if (!value || !value.ok) throw new Error((value && value.error) || 'CodeBuddy 未确认点击发送');
  } else {
    try {
      await cdpMouseClick('automation:sendPhrase', sv.x, sv.y, { textLen: text.length, button: sv });
    } catch (error) {
      // The official send handler can navigate/rebuild the renderer immediately
      // after the click. CDP then reports that the Promise or old execution
      // context was collected even though the message was already submitted.
      // Do not click again: continue with the receipt/composer confirmation.
      if (!isRendererNavigationRace(error)) throw error;
      log('[quick-phrase-diagnostics] send-click navigation race: ' + String(error && error.message || error));
    }
  }
  const submittedComposerExpr = `(function(){/* composer-after-submit */
    try {
      var editors = document.querySelectorAll('[contenteditable="true"],textarea'), ed = null, bestBottom = -Infinity;
      for (var i = 0; i < editors.length; i++) {
        var r = editors[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.bottom > bestBottom) { ed = editors[i]; bestBottom = r.bottom; }
      }
      if (!ed) return { ok: true, hasContent: false };
      var clone = ed.cloneNode(true);
      clone.querySelectorAll('[data-slate-placeholder="true"],[data-slate-zero-width]').forEach(function(node){ node.remove(); });
      var editorText = ed.tagName === 'TEXTAREA' ? ed.value : (clone.innerText || clone.textContent || '');
      return { ok: true, hasContent: (String(editorText || '').replace(/[\\uFEFF\\u200B\\u00A0]/g, '').trim().length > 0) || !!ed.querySelector('[data-contentblock]') };
    } catch (e) { return { ok: false, error: String(e) }; }
  })()`;
  let submitState = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (record.guard) await record.guard();
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const response = await guardedSend('Runtime.evaluate', { expression: submittedComposerExpr, returnByValue: true });
      submitState = response.result && response.result.value;
      if (submitState && submitState.ok && !submitState.hasContent) break;
    } catch (error) {
      if (!isRendererNavigationRace(error)) throw error;
    }
  }
  if (!submitState || !submitState.ok || submitState.hasContent) {
    throw new Error('输入框仍有内容，未确认发送；不会自动重发');
  }
  const result = { sent: true, textLen: text.length, itemCount: allItems.length, imagesRestored, imagesFailed, blocksRestored, blocksFailed };
  log('[quick-phrase-diagnostics] composer:finish ' + JSON.stringify({ ok: true, result: { sent: result.sent, textLen: result.textLen, itemCount: result.itemCount } }));
  return result;
}

/**
 * 查询剩余积分余额。
 * WorkBuddy v2 接口返回所有有效资源 Account，避免按 PackageCode 白名单漏掉赠送或付费额度。
 */
async function fetchResource(accessToken, body, source) {
  // 积分查询与签到同源：按 profile 归属域名请求（国际版为 www.workbuddy.ai）
  const apiHost = PROFILE.apiHost || 'https://www.workbuddy.cn';
  const r = await fetch(`${apiHost}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'x-client-platform': 'web',
      origin: apiHost,
      referer: `${apiHost}/profile/plans-usage`,
      authorization: `Bearer ${accessToken}`,
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const text = await r.text();
  // 401 = token 已失效：认证网关常直接返回 HTML 登录页。必须先于 JSON 解析归类，
  // 否则会显示成「解析积分响应失败」；前端据此展示「登录身份过期」，不伪造积分。
  if (r.status === 401) {
    const err = new Error('登录身份过期');
    err.expired = true;
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  if (!r.ok) throw new Error(`积分接口 HTTP ${r.status}: ${text.slice(0, 120)}`);
  let o;
  try {
    o = JSON.parse(text);
  } catch (e) {
    throw new Error(`解析积分响应失败: ${e.message}`);
  }
  if (o.code !== 0 && o.code !== undefined) throw new Error(o.msg || `积分接口返回 code=${o.code}`);
  const data = (o.data && o.data.Response && o.data.Response.Data) ||
    (o.data && o.data.data && o.data.data.Response && o.data.data.Response.Data) ||
    null;
  const accounts = (data && Array.isArray(data.Accounts) ? data.Accounts : null) ||
    (o.data && Array.isArray(o.data.accounts) ? o.data.accounts : null) ||
    (o.data && o.data.data && Array.isArray(o.data.data.accounts) ? o.data.data.accounts : null) ||
    [];
  let credits = 0;
  for (const a of accounts) {
    // 剩余字段优先「周期剩余」(CycleCapacityRemainPrecise)：月度包用完时 CapacityRemainPrecise
    // 仍是满额(如 500)，但 CycleCapacityRemainPrecise 已为 0，必须用周期剩余才算对。
    const cands = [a.CycleCapacityRemainPrecise, a.CycleCapacityRemain, a.CapacityRemainPrecise, a.CapacityRemain];
    let v = NaN;
    for (const c of cands) {
      if (c === undefined || c === null || c === '') continue;
      const n = parseFloat(c);
      if (!Number.isNaN(n)) { v = n; break; }
    }
    if (!Number.isNaN(v)) credits += v;
  }
  return {
    credits: parseFloat(credits.toFixed(2)),
    count: accounts.length,
    totalDosage: data && data.TotalDosage,
    segments: mergeCreditSegments(extractCreditSegments(accounts, source)),
  };
}

/**
 * 查询企业账号剩余配额。
 * 官方链路：WorkBuddy 主进程 AuthProductCoordinator.getEnterpriseUsage——
 *   POST {endpoint}/v2/billing/meter/get-enterprise-user-usage，body {}，
 *   headers 必须带 X-Enterprise-Id / X-Tenant-Id（缺了网关直接 400 "uid or enterpriseID is empty"）。
 * 响应 data { credit, limitNum, cycleResetTime }；limitNum===-1 表示不限量。
 */
async function fetchEnterpriseResource(accessToken, enterpriseId, domain) {
  const apiHost = PROFILE.apiHost || 'https://www.workbuddy.cn';
  const headers = {
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'x-client-platform': 'web',
    origin: apiHost,
    referer: `${apiHost}/profile/plans-usage`,
    authorization: `Bearer ${accessToken}`,
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    'x-enterprise-id': String(enterpriseId),
    'x-tenant-id': String(enterpriseId),
  };
  if (domain) headers['x-domain'] = domain;
  let r;
  try {
    r = await fetch(`${apiHost}/v2/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    throw new Error(`企业积分接口请求失败: ${e.message}`);
  }
  const text = await r.text();
  if (r.status === 401) {
    // token 已失效（网关 HTML 401）：归类为「登录身份过期」，与个人版积分查询一致。
    const err = new Error('登录身份过期');
    err.expired = true;
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  if (!r.ok) throw new Error(`企业积分接口 HTTP ${r.status}: ${text.slice(0, 120)}`);
  let o;
  try {
    o = JSON.parse(text);
  } catch (e) {
    throw new Error(`解析企业积分响应失败: ${e.message}`);
  }
  if (o.code !== 0 && o.code !== undefined) throw new Error(o.msg || `企业积分接口返回 code=${o.code}`);
  const parsed = parseEnterpriseUsage(o, '企业配额');
  if (!parsed) throw new Error('企业积分接口返回数据无法解析');
  return parsed;
}

async function robustFetchEnterpriseResource(accessToken, enterpriseId, domain) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fetchEnterpriseResource(accessToken, enterpriseId, domain);
    } catch (e) {
      lastErr = e;
      // 401 = 凭证已失效，重试只会再拿 HTML 401，直接终止并向上带 expired 标记
      if (e && e.expired) throw e;
      if (attempt < 3) {
        log(`[credits] 企业 ${String(enterpriseId).slice(0, 8)} 失败(第 ${attempt} 次): ${e.message}`);
        await retryDelay(300 * attempt);
      }
    }
  }
  throw lastErr || new Error('企业积分查询返回空结果');
}

/**
 * 老备份可能没记 enterpriseId：企业版账号（type ∈ {ultimate, exclusive}）从
 * 用户信息接口 /console/accounts 补一次（官方 session.account 的数据来源）。
 * 拿不到就返回空串，由调用方按「无法查询」处理，绝不误报 0。
 */
async function resolveEnterpriseId(uid, accessToken) {
  const apiHost = PROFILE.apiHost || 'https://www.workbuddy.cn';
  try {
    const r = await fetch(`${apiHost}/console/accounts`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-user-id': String(uid),
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    });
    const o = await r.json();
    const list = o && o.data && Array.isArray(o.data.accounts) ? o.data.accounts : [];
    const enterpriseId = list[0] && list[0].enterpriseId ? String(list[0].enterpriseId).trim() : '';
    if (enterpriseId) log(`[credits] 从 /console/accounts 补到企业 ID ${enterpriseId.slice(0, 8)}…`);
    return enterpriseId;
  } catch (e) {
    log(`[credits] 补拉企业 ID 失败: ${e.message}`);
    return '';
  }
}

/**
 * 用指定账号的 accessToken 查询 WorkBuddy 总剩余积分。
 * 单次全量资源查询失败会有限重试，避免临时接口异常把余额显示为偏低值。
 */
const retryDelay = (ms) => new Promise((r) => setTimeout(r, ms));

// 接口/http 偶发失败或返回空 Accounts 时，若直接按 0 计入会让总余额偏低。
// 重试耗尽仍失败才抛出，由上层按现有错误路径处理。
async function robustFetchResource(accessToken, body, label) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchResource(accessToken, body, label);
      // 偶发返回空 Accounts（count=0）也会把该组余额算成 0，同样再多试一次（bound 在 3 次内）
      if (r.count === 0 && attempt < 3) {
        log(`[credits] ${label} 返回空结果，第 ${attempt} 次重试`);
        await retryDelay(300 * attempt);
        continue;
      }
      return r;
    } catch (e) {
      lastErr = e;
      // 401 = token 已失效：不重试，直接向上带 expired 标记
      if (e && e.expired) throw e;
      if (attempt < 3) {
        log(`[credits] ${label} 失败(第 ${attempt} 次): ${e.message}，重试`);
        await retryDelay(300 * attempt);
      }
    }
  }
  throw lastErr || new Error(label + ' 查询返回空结果');
}

/**
 * 查询指定账号的剩余积分。账号类型分流与官方 AuthProductCoordinator.getAccountUsage 一致：
 *   enterpriseId 非空（或 type 属企业版）→ 企业接口 get-enterprise-user-usage；
 *   否则 → 个人接口 get-user-resource。
 * @param {string} accessToken
 * @param {object} [account] .info 备份中的 account 字段（enterpriseId / type / uid / domain）
 */
async function fetchCredits(accessToken, account) {
  const info = account && typeof account === 'object' ? account : {};
  const enterpriseId = typeof info.enterpriseId === 'string' ? info.enterpriseId.trim() : '';
  const isEnterpriseEdition = typeof info.type === 'string' && ENTERPRISE_EDITIONS.includes(info.type);
  if (enterpriseId || isEnterpriseEdition) {
    const resolvedId = enterpriseId ||
      (typeof info.uid === 'string' && info.uid ? await resolveEnterpriseId(info.uid, accessToken) : '');
    if (!resolvedId) {
      log('[credits] 企业账号缺少 enterpriseId，无法查询企业配额');
      return {
        credits: null, count: 0, totalDosage: 0,
        meterCredits: null, packageCredits: 0,
        meterError: '缺少企业 ID', packageError: null,
        segments: [], unlimited: false, cycleResetTime: null,
      };
    }
    const r = await robustFetchEnterpriseResource(accessToken, resolvedId, typeof info.domain === 'string' ? info.domain : undefined);
    return {
      credits: r.unlimited ? null : r.credits,
      count: r.count,
      totalDosage: r.total,
      meterCredits: r.unlimited ? null : r.credits,
      packageCredits: 0,
      meterError: null,
      packageError: null,
      segments: Array.isArray(r.segments) ? r.segments : [],
      unlimited: !!r.unlimited,
      cycleResetTime: r.cycleResetTime || null,
    };
  }

  // 个人账号：v2 全量资源 Account 汇总（原逻辑）
  const result = await robustFetchResource(accessToken, buildCreditResourceBody(), 'all-resources');
  const credits = result.credits;
  const totalDosage = Number(result.totalDosage) || 0;
  let segments = sortCreditSegments(result.segments || []);
  const visibleSegmentCredits = segments.reduce((sum, segment) => sum + segment.remaining, 0);
  // Keep the total and the bar consistent even when a new API field is not recognized yet.
  if (credits > visibleSegmentCredits + 0.01) {
    segments = sortCreditSegments([
      ...segments,
      { remaining: credits - visibleSegmentCredits, total: credits - visibleSegmentCredits, expiresAt: null, source: '其他积分' },
    ]);
  }
  return {
    credits,
    count: result.count,
    totalDosage,
    meterCredits: credits,
    packageCredits: 0,
    meterError: null,
    packageError: null,
    segments,
    unlimited: false,
    cycleResetTime: null,
  };
}

async function refreshCreditRotationAccounts(currentUid, currentResult) {
  if (!currentResult || !Array.isArray(currentResult.segments) || currentResult.meterError || currentResult.packageError) {
    throw new Error('当前账号积分段不可用');
  }
  const accounts = listAccounts(DATA_DIR);
  if (!accounts.some((account) => String(account.uid) === currentUid)) throw new Error('当前账号不在备份列表中');
  const refreshed = [];
  for (let index = 0; index < accounts.length; index += 3) {
    const batch = accounts.slice(index, index + 3);
    const results = await Promise.all(batch.map(async (account) => {
      const uid = String(account.uid);
      if (uid === currentUid) return { uid, nickname: account.nickname || '', creditSegments: currentResult.segments };
      const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
      const token = wdCompatAuthToken(raw && raw.auth);
      if (!token) throw new Error('账号凭证不可用');
      const result = await fetchCredits(token, raw.account || {});
      if (!Array.isArray(result.segments) || result.meterError || result.packageError) throw new Error('积分段不可用');
      return { uid, nickname: account.nickname || '', creditSegments: result.segments };
    }));
    refreshed.push(...results);
  }
  return refreshed;
}

async function listDailyUsage(accounts, date = todayStr()) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!list.length) return {};
  return CREDIT_USAGE_STORE.listDailyUsage(list.map((account) => account.uid), date);
}

// 归属改写之后必须把「改写前属于谁」落进归属时间段表：token 用量按记录时间戳
// 查当时的账号，缺了这段历史就只能算到迁移目标头上。
// 只在数据库写入成功之后调用，失败也不回滚迁移本身（缺段等于沿用旧口径）。
async function recordSessionOwnershipTransfer(rows, targetUid, at, reason) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => ({ id: String(row && row.id || ''), uid: String(row && (row.uid || row.user_id) || '') }))
    .filter((row) => row.id && row.uid && row.uid !== targetUid);
  if (!list.length) return;
  try {
    const result = await CREDIT_USAGE_STORE.recordOwnershipTransfer({ rows: list, targetUid, at });
    if (result && result.closed) log(`[${reason}] 会话归属时间段已记录 sessions=${result.closed}`);
  } catch (error) {
    log(`[${reason}] 会话归属时间段记录失败: ${String(error && error.message || error).slice(0, 160)}`);
  }
}

// 旧版本的共享池迁移直接改写 sessions.user_id，历史归属在客户端库里只剩
// 「共享池备份」这一份证据。启动时读一次备份，把「备份之前归旧账号、备份之后
// 归当前账号」落成归属段，让修复前迁移过的历史用量回到原账号，而不是永久
// 留在未归属里。只补完全没有归属段的会话：有段说明迁移已经记过账，不能拿
// 备份覆盖更新的证据。备份不存在、打不开或时间无效时安静跳过。
let ownerPeriodsBootstrapPromise = null;
function ensureOwnerPeriodsBootstrap() {
  if (!ownerPeriodsBootstrapPromise) ownerPeriodsBootstrapPromise = bootstrapOwnerPeriodsFromBackup();
  return ownerPeriodsBootstrapPromise;
}

async function bootstrapOwnerPeriodsFromBackup() {
  try {
    const dbFileName = sharedPoolDbFileName();
    const info = readSharedPoolBackupInfo(DATA_DIR, '', dbFileName);
    if (!info || !info.exists || !info.dir) return { sessions: 0, points: 0 };
    let at = info.createdAt ? Date.parse(info.createdAt) : NaN;
    if (!Number.isSafeInteger(at) || at <= 0) {
      try { at = Math.round(fs.statSync(path.join(info.dir, dbFileName)).mtimeMs); } catch (_) { return { sessions: 0, points: 0 }; }
    }
    if (!Number.isSafeInteger(at) || at <= 0) return { sessions: 0, points: 0 };
    let sqlite = null;
    try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }
    if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return { sessions: 0, points: 0 };
    let backupRows = [];
    let db = null;
    try {
      db = new sqlite.DatabaseSync(path.join(info.dir, dbFileName), { readOnly: true });
      backupRows = db.prepare('SELECT id, user_id FROM sessions;').all();
    } catch (error) {
      log('[owner-periods] 读取共享池备份失败，跳过历史归属恢复: ' + String(error && error.message || error).slice(0, 160));
      return { sessions: 0, points: 0 };
    } finally {
      try { if (db) db.close(); } catch (_) {}
    }
    if (!backupRows.length) return { sessions: 0, points: 0 };
    const currentRows = await sqliteQuery('SELECT id, user_id FROM sessions;');
    const currentOwners = new Map(currentRows.map((row) => [String(row.id || ''), String(row.user_id || '')]));
    const existing = await CREDIT_USAGE_STORE.listOwnerPeriods();
    const plan = planBackupPeriods({
      rows: backupRows.map((row) => ({ id: row.id, uid: row.user_id })),
      currentOwners,
      existing,
      at,
    });
    if (!plan.length) return { sessions: 0, points: 0 };
    const points = await CREDIT_USAGE_STORE.saveOwnerPeriods(plan);
    const sessions = new Set(plan.map((item) => item.sessionId)).size;
    log(`[owner-periods] 已按共享池备份恢复历史归属 sessions=${sessions} points=${points} backupAt=${new Date(at).toISOString()}`);
    return { sessions, points };
  } catch (error) {
    log('[owner-periods] 历史归属恢复失败: ' + String(error && error.message || error).slice(0, 160));
    return { sessions: 0, points: 0 };
  }
}

// token 统计读归属时间段：只认「迁移前登记过」的段。
// 不能用当前 sessions.user_id 给历史会话补段——那等于把今天的所有者永久
// 钉到过去，正是「全部用量算到一个账号」的成因。
async function tokenOwnerPeriods() {
  try {
    return await CREDIT_USAGE_STORE.listOwnerPeriods();
  } catch (error) {
    log('[token-stats] 读取会话归属时间段失败: ' + String(error && error.message || error).slice(0, 160));
    return null;
  }
}

// 请求级归属：积分记录里每笔请求都带着当时的账号，切号改写 sessions.user_id
// 也不会动它，因此这是最可靠的一层证据。表随使用增长（每条请求一行），读结果
// 缓存一分钟；失败时沿用上一份，宁可晚一分钟也不让归属瞬间掉光。
const TOKEN_REQUEST_OWNERS_TTL_MS = 60 * 1000;
let tokenRequestOwnersCache = { at: 0, map: null, reading: null };
async function tokenRequestOwners() {
  const now = Date.now();
  if (tokenRequestOwnersCache.map && now - tokenRequestOwnersCache.at < TOKEN_REQUEST_OWNERS_TTL_MS) {
    return tokenRequestOwnersCache.map;
  }
  if (tokenRequestOwnersCache.reading) return tokenRequestOwnersCache.reading;
  tokenRequestOwnersCache.reading = (async () => {
    try {
      const map = await CREDIT_USAGE_STORE.listRequestOwners();
      tokenRequestOwnersCache = { at: Date.now(), map, reading: null };
      return map;
    } catch (error) {
      tokenRequestOwnersCache.reading = null;
      log('[token-stats] 读取请求级归属失败: ' + String(error && error.message || error).slice(0, 160));
      return tokenRequestOwnersCache.map || null;
    }
  })();
  return tokenRequestOwnersCache.reading;
}

// 自动同步的 lineage 是会话被复制/迁移过的账本：只有唯一账号时才算归属证据，
// 多账号说明这是跨账号副本，交给统计层记为未归属。
function tokenLineageOwners() {
  try {
    const config = readAutoCopyConfig(DATA_DIR);
    const owners = new Map();
    for (const lineage of Object.values(config.sessions || {})) {
      const members = Array.isArray(lineage && lineage.members) ? lineage.members : [];
      for (const member of members) {
        const id = String(member && member.id || '');
        const uid = String(member && member.uid || '');
        if (!id || !uid) continue;
        const list = owners.get(id) || [];
        if (!list.includes(uid)) list.push(uid);
        owners.set(id, list);
      }
    }
    return owners;
  } catch (_) {
    return null;
  }
}

async function syncCurrentCreditUsage(uid, accessToken) {
  const existing = creditUsageSyncInFlight.get(uid);
  if (existing) return existing;
  const task = (async () => {
    const now = new Date();
    const nowMs = now.getTime();
    const state = await CREDIT_USAGE_STORE.getSyncState(uid);
    if (state && Number.isFinite(state.lastSuccessAt) && nowMs - state.lastSuccessAt < CREDIT_USAGE_REFRESH_MS) {
      return CREDIT_USAGE_STORE.dailyUsageForUid(uid, todayStr(now));
    }
    const lastSuccessAt = state && Number.isFinite(state.lastSuccessAt) && state.lastSuccessAt <= nowMs
      ? new Date(state.lastSuccessAt)
      : now;
    const startTime = startOfLocalDay(lastSuccessAt);
    const result = await fetchUsageSinceAnchor({
      accessToken,
      apiHost: PROFILE.apiHost || 'https://www.workbuddy.cn',
      startTime,
      endTime: now,
      anchorRequestId: state && state.anchorRequestId,
    });
    await CREDIT_USAGE_STORE.saveSuccessfulSync({
      uid,
      records: result.records,
      anchorRequestId: result.newestRequestId || (state && state.anchorRequestId) || '',
      syncedAt: nowMs,
    });
    return CREDIT_USAGE_STORE.dailyUsageForUid(uid, todayStr(now));
  })();
  creditUsageSyncInFlight.set(uid, task);
  try {
    return await task;
  } finally {
    if (creditUsageSyncInFlight.get(uid) === task) creditUsageSyncInFlight.delete(uid);
  }
}

/* ================= 加密导出 / 导入 =================
 * v2 导出：用户在面板输入非空密码；随机 salt + AES-256-GCM，密码不落盘、不写日志。
 * v1 导入：兼容历史固定密码 workdaddy 的导出文件，空密码即走旧格式默认值。
 */
const EXPORT_PASSPHRASE = 'workdaddy';
const EXPORT_KDF_SALT = 'WorkDaddy-account-export-v1';

function exportSecretKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32);
}

function decryptLegacyExport(b64, password) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length <= 28) throw new Error('导出数据不完整或已损坏');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', exportSecretKey(password || EXPORT_PASSPHRASE, EXPORT_KDF_SALT), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

let builtinAutomationMarkersCache = { key: '', value: {} };
function readBuiltinAutomationMarkers() {
  try {
    const file = path.join(DATA_DIR, 'automation-builtins.json');
    const stat = fs.statSync(file);
    const key = stat.mtimeMs + ':' + stat.size;
    if (builtinAutomationMarkersCache.key !== key) {
      builtinAutomationMarkersCache = { key, value: JSON.parse(fs.readFileSync(file, 'utf8')) || {} };
    }
    return builtinAutomationMarkersCache.value;
  } catch (_) {
    return {};
  }
}
// 长轮询只比较影响列表展示的字段；runs.logs 等高频内容不参与签名。
// 返回固定长度 SHA-256，避免任务较多时把完整 JSON 塞进 URL 造成超长请求。
function automationStateSignature(tasks, runs, markers, accountContext) {
  const payload = JSON.stringify([
    tasks.map((task) => [task.id, task.enabled, task.updatedAt, task.revision, task.name, task.description, task.schedule, task.trigger]),
    runs.map((run) => [run.id, run.taskId, run.status, run.phase, run.startedAt, run.finishedAt, run.error, run.stopRequested, run.logs ? run.logs.length : 0]),
    markers || {},
    accountContext || null,
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex');
}
function readAutomationRawSnapshot() {
  const display = readDisplayAutomations();
  const tasks = display.tasks;
  const accountContext = buildAutomationAccountContext(display);
  const markers = readBuiltinAutomationMarkers();
  const runs = Array.from(automationRuns.values()).slice(-50).map(automationPublicRun);
  return { tasks, markers, runs, accountContext, signature: automationStateSignature(tasks, runs, markers, accountContext) };
}
function buildAutomationSnapshot(raw = readAutomationRawSnapshot()) {
  return {
    signature: raw.signature,
    tasks: raw.tasks.map((task) => ({
      ...task,
      manualRunnable: canManuallyRunTask(task),
      compatible: isTaskCompatible(task),
      builtinManaged: raw.markers[task.id] === true || raw.markers[task.id] && raw.markers[task.id].managed === true,
    })),
    runs: raw.runs,
    accountContext: raw.accountContext || { unknown: false, scoped: 0, reason: '', degraded: false, degradedReason: '' },
  };
}

// 会话删除的唯一实现：面板删除与「官方删除同步核对」共用同一条路径，避免两个
// 入口对「删哪些、先删什么」出现分歧。顺序固定：文件（可重试）→ 同步排除记录
// （阻止下一次全量同步复活）→ DB 行（失败时留下的行就是重试锚点）。
async function deleteSessionCopies(memberIds, matchedRows, options = {}) {
  const ids = Array.from(new Set((Array.isArray(memberIds) ? memberIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => isValidSessionId(id))));
  if (!ids.length) return { deleted: 0, filesRemoved: 0, rulesRemoved: 0 };
  const rows = (Array.isArray(matchedRows) ? matchedRows : [])
    .filter((row) => row && ids.includes(String(row.id || '').trim()));
  const wbHome = PROFILE.dataRoot;
  // 面板删除先写排除再删行（行是重试锚点）；官方删除核对反过来，成功后由调用方
  // 统一登记，失败时不留半套排除记录，下一次计划会按同样状态再试一次。
  const record = options.recordDeletion !== false;
  let filesRemoved = 0;
  // CodeBuddy 的会话文件与官方存储绑定，删除期间必须确保没有复制/迁移在写。
  if (codeBuddyFiles) await assertSessionSyncIdle(ids);
  if (codeBuddyFiles) {
    const rulesRemoved = record ? recordSessionDeletion(DATA_DIR, rows, { preserveMembers: true }) : 0;
    const removeRecords = () => sqliteRun(
      'DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(ids) + ');',
      ids
    );
    filesRemoved = await codeBuddyFiles.deleteSessions(ids, removeRecords);
    if (record) recordSessionDeletion(DATA_DIR, rows);
    ids.forEach((id) => invalidateSessionSize(id));
    return { deleted: ids.length, filesRemoved, rulesRemoved };
  }
  for (const id of ids) filesRemoved += deleteSessionFiles(wbHome, id);
  const rulesRemoved = record ? recordSessionDeletion(DATA_DIR, rows, { preserveMembers: true }) : 0;
  await sqliteRun('DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(ids) + ');', ids);
  // 清理并记录家族关系后才能让后续同步看到完整的「已删除」语义。
  if (record) recordSessionDeletion(DATA_DIR, rows);
  ids.forEach((id) => invalidateSessionSize(id));
  return { deleted: ids.length, filesRemoved, rulesRemoved };
}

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
      return json(res, 429, { ok: false, error: '请求过于频繁，请稍后重试' });
    }
  }

  const declaredBodyBytes = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredBodyBytes) && declaredBodyBytes > 0) {
    if (declaredBodyBytes > bodyLimitForPath(p)) {
      rejectOversizedBody(req, res);
      return;
    }
  }

  if (req.method === 'POST' && p === '/api/inject') {
    return injectWidgetManual().then(
      (info) => json(res, 200, { ok: true, mounted: !!(info && info.mounted) }),
      (e) => json(res, 500, { ok: false, error: e.message })
    );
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
          note: '请求里没有可用的 PNG 位图，且无法通过调试端口光栅化，图标暂未变更',
        });
      }
      const result = await AVATAR_ICON.apply({ cdpPort: cdp.port || 0 });
      const notes = [...result.notes];
      if (!saved.ico || !saved.icns) notes.push('部分尺寸位图缺失，ICO/ICNS 已按可用尺寸写入');
      return json(res, 200, {
        ok: true,
        png: true,
        applied: result.platforms,
        needsAdmin: !!result.needsAdmin,
        note: notes.join('；'),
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
    return json(res, 200, { ok: true, schemaVersion: AUTOMATION_SCHEMA_VERSION, supportedSchemaVersions: [1, 2, 3], capabilities: AUTOMATION_CAPABILITIES.filter(item => item.available !== false), protocolZh: automationCapabilityText('zh'), protocolEn: automationCapabilityText('en') });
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
        const task = validateTask(body && body.task ? body.task : body);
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
      const examples = AUTOMATION_AGENT_EXAMPLES.map((item) => ({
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
    return readBody(req).then(async (body) => {
      try {
        const request = createAgentRequest(DATA_DIR, {
          exampleId: body && body.exampleId,
          prompt: body && body.prompt,
          language: body && body.language,
          profileId: PROFILE.id,
        });
        await openNewAutomationAgentTask(request.prompt);
        log(`[automation-agent] 已发送自动化创建请求 example=${request.exampleId} request=${request.requestId}`);
        return json(res, 202, {
          ok: true,
          requestId: request.requestId,
          exampleId: request.exampleId,
          title: request.title,
          resultFile: request.resultFile,
        });
      } catch (error) {
        return json(res, 409, { ok: false, error: error.message });
      }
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

  if (req.method === 'GET' && p === '/api/official-automations') {
    if (!officialAutomationSyncEngine || typeof officialAutomationSyncEngine.list !== 'function') {
      return json(res, 200, { ok: true, supported: false, groups: [] });
    }
    return Promise.resolve()
      .then(() => officialAutomationSyncEngine.list(activeAccountUid()))
      .then((result) => {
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
      log('[automation-sync] 删除官方定时任务 ' + groupId + '，移除 ' + removed.deleted + ' 份副本');
      return json(res, 200, { ok: true, ...removed });
    }).catch((error) => json(res, 400, { ok: false, error: error.message }));
  }

  if (req.method === 'GET' && p === '/api/automations') {
    return json(res, 200, { ok: true, ...buildAutomationSnapshot() });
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
        const task = validateTask(body && body.task ? body.task : body);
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
            throw new Error('内置任务由程序维护，不能直接修改');
          }
          const contextGuard = accountContextGuardError(allTasks[sameIdIndex]);
          if (contextGuard) throw new Error(contextGuard);
        }
        if (sameIdIndex >= 0 && index < 0) throw new Error('任务 ID 已被其他账号使用');
        if (index >= 0 && !isSupportedTaskSchema(allTasks[index])) throw new Error('任务使用更新的协议，请升级 WorkDaddy 后再编辑');
        if (index < 0 && allTasks.length >= 200) throw new Error('自动化任务数量已达到上限');
        const stored = index >= 0 && allTasks[index][AUTOMATION_ACCOUNT_SCOPE_KEY]
          ? { ...task, [AUTOMATION_ACCOUNT_SCOPE_KEY]: allTasks[index][AUTOMATION_ACCOUNT_SCOPE_KEY] }
          : index >= 0 ? task : scopeTaskToAccount(task, currentUid);
        if (index >= 0) allTasks[index] = stored; else allTasks.unshift(stored);
        writeAutomations(DATA_DIR, allTasks);
        invalidateAutomationsCache();
        wakeAutomationScheduler();
        return json(res, 200, { ok: true, task: stored });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/automations/run') {
    return readBody(req).then((body) => {
      try {
        const id = String(body && body.id || '').trim();
        const task = (typeof readCurrentAutomations === 'function' ? readCurrentAutomations() : readAutomations(DATA_DIR)).find((item) => item.id === id);
        if (!task) {
          // 面板在账号上下文未知时会展示带账号范围的任务；此时不能以「任务不存在」
          // 糊过去，也不能拿未知账号执行，必须让用户先恢复账号。
          const hidden = readAutomations(DATA_DIR).find((item) => item.id === id);
          const guard = hidden && accountContextGuardError(hidden);
          if (guard) return json(res, 409, { ok: false, error: guard, accountContextUnknown: true });
          return json(res, 404, { ok: false, error: '自动化任务不存在' });
        }
        if (!canManuallyRunTask(task)) return json(res, 409, { ok: false, error: '此任务由事件或定时自动触发，无需手动运行' });
        const running = Array.from(automationRuns.values()).find((run) => run.taskId === id && run.status === 'running');
        if (running) return json(res, 409, { ok: false, error: '任务正在运行', run: automationPublicRun(running) });
        const run = startAutomationRun(task);
        return json(res, 202, { ok: true, run: automationPublicRun(run) });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    });
  }

  if (req.method === 'POST' && p === '/api/automations/safety-review') {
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
      if (run.status === 'running') { run.pendingEvent = null; run.stopRequested = true; run.phase = 'stopping'; run.error = '用户停止任务，正在安全收尾'; }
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
          writeAutomations(DATA_DIR, tasks.filter((task) => !selected.some((item) => item.id === task.id)));
        } else if (action === 'enable' || action === 'disable') {
          if (selected.some(task => !isTaskCompatible(task))) throw new Error('任务使用更新的协议，请升级 WorkDaddy 后再编辑');
          selected.forEach((task) => { task.enabled = action === 'enable'; task.updatedAt = Date.now(); });
          writeAutomations(DATA_DIR, tasks);
        } else if (action === 'run') {
          if (selected.some((task) => !canManuallyRunTask(task))) return json(res, 409, { ok: false, error: '此任务由事件或定时自动触发，无需手动运行' });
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

  if (req.method === 'GET' && p === '/api/ask-mode') {
    return json(res, 200, { ok: true, ...getAskModeState() });
  }

  if (req.method === 'POST' && p === '/api/ask-mode-set') {
    return readBody(req).then((body) => {
      try {
        const state = setAskMode(!!body.enabled);
        log(`[ask-mode] 决策弹窗开关已${state.enabled ? '开启' : '关闭'}（下次会话全局生效）`);
        return json(res, 200, { ok: true, ...state });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 免打扰模块：GET /api/no-disturb（读全部开关状态）
  if (req.method === 'GET' && p === '/api/no-disturb') {
    return json(res, 200, { ok: true, switches: readNoDisturbState() });
  }

  // 免打扰模块：POST /api/no-disturb-set { name, enabled }
  if (req.method === 'POST' && p === '/api/no-disturb-set') {
    return readBody(req).then((body) => {
      try {
        const switches = setNoDisturbSwitch(String(body.name || ''), !!body.enabled);
        return json(res, 200, { ok: true, switches });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 免打扰模块：POST /api/no-disturb-audit（弹窗自动点允许的审计记录）
  if (req.method === 'POST' && p === '/api/no-disturb-audit') {
    return readBody(req).then((body) => {
      const ok = noDisturbAudit({
        action: body.action === 'approve' ? 'auto-approve' : String(body.action || 'unknown'),
        matched: typeof body.matched === 'string' ? body.matched.slice(0, 200) : '',
        url: typeof body.url === 'string' ? body.url.slice(0, 300) : '',
      });
      return json(res, 200, { ok });
    });
  }

  // 持续会话模块：GET /api/auto-continue（读开关/指令块/平台状态）
  if (req.method === 'GET' && p === '/api/auto-continue') {
    return json(res, 200, { ok: true, ...readAutoContinueState() });
  }

  // 持续会话模块：POST /api/auto-continue-set { enabled }
  if (req.method === 'POST' && p === '/api/auto-continue-set') {
    return readBody(req).then((body) => {
      try {
        const state = setAutoContinue(!!body.enabled);
        return json(res, 200, { ok: true, ...state });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 持续会话模块：POST /api/auto-continue-enter（CDP 真实输入+Enter 发送「如果未完成，继续执行；已完成则回复"已完成"」，旧路由别名）
  if (req.method === 'POST' && p === '/api/auto-continue-enter') {
    return acDispatchEnter()
      .then(() => json(res, 200, { ok: true }))
      .catch((e) => json(res, 500, { ok: false, error: e.message }));
  }

  // 持续会话模块：POST /api/auto-continue-send（主路径：CDP 真实输入+Enter）
  if (req.method === 'POST' && p === '/api/auto-continue-send') {
    return acDispatchEnter()
      .then(() => json(res, 200, { ok: true }))
      .catch((e) => json(res, 500, { ok: false, error: e.message }));
  }

  // 探索菜单：POST /api/auto-continue-send-current（直接发送当前输入框内容：聚焦+Enter，不写入文字）
  if (req.method === 'POST' && p === '/api/auto-continue-send-current') {
    return acSendCurrentInput()
      .then(() => json(res, 200, { ok: true }))
      .catch((e) => json(res, 500, { ok: false, error: e.message }));
  }

  // 会话模块：GET /api/session-module（两个开关状态 + 快捷短语列表）
  if (req.method === 'GET' && p === '/api/session-module') {
    return json(res, 200, { ok: true, ...readSessionState(), platformSupported: true });
  }
  // 会话模块：POST /api/session-module-set { name, enabled }
  if (req.method === 'POST' && p === '/api/session-module-set') {
    return readBody(req).then(async (body) => {
      try {
        if (typeof body.enabled !== 'boolean') return json(res, 400, { ok: false, error: '无效的开关状态' });
        const state = setSessionSwitch(body.name, body.enabled);
        if (body.name === 'themeTakeoverEnabled') {
          themeApplyGeneration++;
          if (state.themeTakeoverEnabled) await applyThemeByCdp(readSavedThemeId());
          else await releaseThemeByCdp();
        }
        return json(res, 200, { ok: true, ...state });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }
  // 会话模块：POST /api/quick-phrase-add { text }
  if (req.method === 'POST' && p === '/api/quick-phrase-add') {
    return readBody(req).then((body) => {
      try {
        return json(res, 200, { ok: true, ...addQuickPhrase(body.text) });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }
  // 会话模块：POST /api/quick-phrase-update { id, text }
  if (req.method === 'POST' && p === '/api/quick-phrase-update') {
    return readBody(req).then((body) => {
      try {
        return json(res, 200, { ok: true, ...updateQuickPhrase(body.id, body.text) });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }
  // 会话模块：POST /api/quick-phrase-delete { ids: [id,...] }（支持批量）
  if (req.method === 'POST' && p === '/api/quick-phrase-delete') {
    return readBody(req).then((body) => {
      try {
        return json(res, 200, { ok: true, ...deleteQuickPhrases(body.ids) });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }
  // 会话模块：POST /api/quick-phrase-reorder { ids: [...] }
  if (req.method === 'POST' && p === '/api/quick-phrase-reorder') {
    return readBody(req).then((body) => {
      try {
        return json(res, 200, { ok: true, ...reorderQuickPhrases(body && body.ids) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // 会话模块：POST /api/quick-phrase-insert { text }（在当前输入光标处插入，不发送）
  if (req.method === 'POST' && p === '/api/quick-phrase-insert') {
    return readBody(req).then((body) => insertQuickPhraseIntoComposer(body && body.text))
      .then((result) => json(res, 200, { ok: true, ...result }))
      .catch((e) => json(res, 400, { ok: false, error: e.message }));
  }
  // 快捷短语加密导出：POST /api/quick-phrases/export { ids, password }
  if (req.method === 'POST' && p === '/api/quick-phrases/export') {
    return readBody(req).then((body) => {
      try {
        const result = exportQuickPhrases(body && body.ids, body && body.password);
        log(`[quick-phrases-export] 已导出 ${result.count} 条快捷短语`);
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message });
      }
    });
  }
  // 快捷短语加密导入：POST /api/quick-phrases/import { content, password }
  if (req.method === 'POST' && p === '/api/quick-phrases/import') {
    return readBody(req).then((body) => {
      try {
        const result = importQuickPhrases(body && body.content, body && body.password);
        log(`[quick-phrases-import] 已导入 ${result.imported} 条，跳过 ${result.skipped} 条`);
        return json(res, 200, { ok: true, ...result.state, imported: result.imported, skipped: result.skipped });
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message });
      }
    });
  }
  // 会话模块：POST /api/quick-phrase-send { text }（CDP 替换输入框内容并发送）
  if (req.method === 'POST' && p === '/api/quick-phrase-send') {
    log('[quick-phrase-diagnostics] api:received ' + JSON.stringify({ method: req.method, path: p }));
    return readBody(req).then((body) => {
      log('[quick-phrase-diagnostics] send:start ' + JSON.stringify({ textLen: String(body && body.text || '').length }));
      return acSendPhrase(body.text)
        .then((result) => { log('[quick-phrase-diagnostics] send:finish ' + JSON.stringify({ ok: true, result: result && { sent: result.sent, textLen: result.textLen } })); return json(res, 200, { ok: true }); })
        .catch((e) => { log('[quick-phrase-diagnostics] send:finish ' + JSON.stringify({ ok: false, error: e.message })); return json(res, 500, { ok: false, error: e.message }); });
    });
  }

  if (req.method === 'POST' && p === '/api/click') {
    return readBody(req).then((body) =>
      clickByText(body.text || '', { tag: body.tag, exact: !!body.exact })
        .then((info) => json(res, 200, { ok: true, clicked: info }))
        .catch((e) => json(res, 404, { ok: false, error: e.message }))
    );
  }

  if (req.method === 'POST' && p === '/api/find') {
    return readBody(req).then((body) =>
      findByText(body.text || '', { tag: body.tag, exact: !!body.exact })
        .then((info) => json(res, 200, { ok: true, found: info }))
        .catch((e) => json(res, 500, { ok: false, error: e.message }))
    );
  }

  if (req.method === 'POST' && p === '/api/delete') {
    return readBody(req).then((body) => {
      const uid = (body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      try {
        const wasPrimary = primaryAccountStore.get() === uid;
        const r = deleteAccount(DATA_DIR, uid, log);
        if (wasPrimary) primaryAccountStore.set('');
        const rulesRemoved = removeAutoCopyAccount(DATA_DIR, uid);
        invalidateCurrentAccountCache();
        log(`[delete] 已永久删除账号备份 ${uid}（auth 存档清理 ${r.authFilesRemoved} 个）`);
        return json(res, 200, { ok: true, deleted: r.deleted, uid, rulesRemoved, authFilesRemoved: r.authFilesRemoved });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 「假退出登录」：先退出 WorkBuddy，再删除当前登录文件（备份的 accounts/<uid>.info
  // 仍保留，token 未过期），最后重新打开，让应用回到登录页，方便登录新账号。
  if (req.method === 'POST' && p === '/api/logout') {
    if (codeBuddyNative) return (async () => {
      await syncCodeBuddyAuth();
      if (fs.existsSync(AUTH_FILE)) backupCurrent(DATA_DIR, log);
      // Keep an explicit user logout from being mistaken for the 1.2.12
      // native-session loss that the automatic recovery path repairs.
      const beforeLogout = currentAccount();
      if (!await codeBuddyNative.logout()) throw new Error('CodeBuddy 未确认退出');
      writeCodeBuddyNativeState(beforeLogout && beforeLogout.uid || '', true);
      await syncCodeBuddyAuth();
      invalidateCurrentAccountCache();
      return json(res, 200, {ok:true,quit:false,relaunched:false});
    })().catch(error => json(res, 500, {ok:false,error:error.message}));
    return (async () => {
      let quit = false;
      let relaunched = false;
      const resolution = resolveLogoutAuth();
      if (!resolution.file || resolution.ambiguous) {
        return json(res, 409, { ok: false, quit, relaunched, error: '当前登录文件无法唯一确认，已拒绝退出登录' });
      }
      const targetAuthFile = resolution.file;
      try {
        // 必须先停宿主：优雅退出可能把内存中的旧身份重新写回登录文件。
        await quitWorkBuddy();
        quit = true;
        // Dynamic profiles use targetAuthFile; legacy fixed-path source remains documented as fs.unlinkSync(AUTH_FILE).
        if (fs.existsSync(targetAuthFile)) {
          fs.unlinkSync(targetAuthFile); // token 仍保留在 accounts/ 备份里
          log('[logout] WorkBuddy 已退出，已删除登录文件（假退出，token 未过期，备份保留）');
        } else {
          log('[logout] WorkBuddy 已退出，当前无登录文件');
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
        return json(res, 502, { ok: false, quit, relaunched, error: e.message });
      }
    })();
  }

  // /api/batch-claim 已移除：领取改为打开面板时自动调接口（见 /api/accounts）

  // 「无感登录」第一步：申请 state + 授权链接（不退出、不打断当前 WorkBuddy）
  if (req.method === 'POST' && p === '/api/oauth/start') {
    return (async () => {
      try {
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
        const loginId = 'wd_' + crypto.randomUUID().replace(/-/g, '');
        oauthStates.set(loginId, {
          state: d.state,
          expiresAt: Date.now() + OAUTH_TIMEOUT_SECONDS * 1000,
          done: false,
          result: null,
          error: null,
        });
        const cleanupTimer = setTimeout(
          () => oauthStates.delete(loginId),
          (OAUTH_TIMEOUT_SECONDS + OAUTH_RESULT_RETENTION_SECONDS) * 1000
        );
        if (cleanupTimer.unref) cleanupTimer.unref();
        log(`[oauth] 发起无感登录 loginId=${loginId}`);
        return json(res, 200, { ok: true, loginId, verificationUri: authUrl, expiresIn: OAUTH_TIMEOUT_SECONDS });
      } catch (e) {
        log(`[oauth] 发起失败: ${e.message}`);
        return json(res, 502, { ok: false, error: e.message });
      }
    })();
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
            () => json(res, 500, { ok: false, error: '无法启动系统浏览器，请确认已安装 xdg-utils' })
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
      // 公开分支只给「是否连上」这一个布尔；pid / 调试端口 / 调试错误都在鉴权分支补齐。
      cdp: {
        connected: cdp.connected,
      },
      client: {
        // 客户端进程是否在跑 / 调试端口是否可达 / 是否命中"更新后丢失调试端口"状态
        // running 由后台定时刷新（refreshClientRunning），请求线程直读缓存，不再同步探测
        running: clientRunningState.value,
        cdpReachable: cdp.connected || cdp.endpointReachable,
        needsDebugRelaunch: clientDebugState.needsDebugRelaunch,
        debugStateUpdatedAt: clientDebugState.updatedAt || null,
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
      status.cdp.port = cdp.port;
      status.cdp.error = cdp.error;
      status.cdp.targetUrl = cdp.targetUrl;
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
      // 切号后渲染进程账号复核未通过（界面可能仍是旧账号）：true 时面板提示重新刷新。
      if (switchUnverified) status.switchUnverified = true;
    }
    return json(res, 200, status);
  }

  // 一键恢复：客户端在运行但调试端口丢失时（通常是官方自动更新后重启），
  // 用带 --remote-debugging-port 的方式重启客户端以恢复注入。
  // 与其它本地 API 一致，需要当前 profile 的 X-WorkDaddy-Token；
  // 不做静默自动重启，由用户在状态页确认后触发。
  if (req.method === 'POST' && p === '/api/client/relaunch') {
    // The flag is deliberately sticky until CDP recovers, so re-check the
    // process immediately before acting. A stale flag or an unknown probe
    // must never turn this diagnostic action into an unsolicited launch.
    const clientRunning = safeClientRunning();
    if (clientRunning === null) {
      // 枚举不完整时不能把未知状态显示成“未运行”，破坏性操作直接失败关闭。
      return json(res, 409, { ok: false, error: INCOMPLETE_PROCESS_ENUMERATION_MESSAGE });
    }
    if (clientRunning !== true) {
      return json(res, 409, { ok: false, error: '客户端未在运行，无需重启' });
    }
    return (async () => {
      // Electron is single-instance: spawning the executable while the
      // update-restarted process is still alive can silently hand the new
      // arguments to the old instance. Reuse the existing verified shutdown
      // path before starting the debug-enabled process.
      await quitWorkBuddy();
      await relaunchWorkBuddy();
      resetClientDebugState();
      log('[cdp] 用户通过一键恢复重启了客户端，等待调试端口恢复');
      return json(res, 202, { ok: true, pending: true });
    })().catch((e) => json(res, 500, { ok: false, error: String((e && e.message) || e) }));
  }

  // The existing local API authorization gate requires the current profile token.
  // Renderer sends no input, account, session or device payload to this route.
  if (req.method === 'POST' && p === '/api/usage') {
    req.resume();
    usageReporter.report().catch(() => {});
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && p === '/api/telemetry-settings') {
    return json(res, 200, {
      ok: true,
      enabled: telemetryEnabled(),
      managed: telemetryEnvironmentOverride() === null,
    });
  }

  if (req.method === 'POST' && p === '/api/telemetry-settings') {
    return readBody(req).then((body) => {
      if (telemetryEnvironmentOverride() !== null) {
        return json(res, 409, { ok: false, error: '诊断设置由 WORKDADDY_TELEMETRY 环境变量控制' });
      }
      if (!body || typeof body.enabled !== 'boolean') {
        return json(res, 400, { ok: false, error: '遥测开关值必须是布尔值' });
      }
      try {
        const enabled = setTelemetryEnabled(body.enabled);
        diagnosticsState = { value: enabled, checkedAt: Date.now() };
        return json(res, 200, { ok: true, enabled, managed: true });
      } catch (e) {
        return json(res, 500, { ok: false, error: '保存遥测设置失败: ' + e.message });
      }
    });
  }

  if (req.method === 'GET' && p === '/api/client-temp') {
    if (!PROFILE.capabilities.clientTempCleanup) {
      return json(res, 400, { ok: false, error: '当前客户端不支持清理客户端临时文件' });
    }
    return inspectClientTemp(DATA_DIR, PROFILE).then(data => json(res, 200, { ok: true, ...data }))
      .catch(() => json(res, 500, { ok: false, error: '无法统计临时文件，请检查目录权限后重试' }));
  }
  if (req.method === 'POST' && p === '/api/client-temp') {
    return readBody(req).then(body => {
      if (!body || typeof body.pending !== 'boolean' || process.platform !== 'win32' || PROFILE.customTarget ||
          !PROFILE.capabilities.clientTempCleanup) {
        return json(res, 400, { ok: false, error: '当前客户端不支持此清理请求' });
      }
      try {
        return json(res, 200, { ok: true, ...requestClientTempCleanup(DATA_DIR, PROFILE, body.pending) });
      } catch (_) { return json(res, 500, { ok: false, error: '保存清理请求失败，请重试' }); }
    });
  }

  if (req.method === 'GET' && p === '/api/client-launch-settings') {
    return json(res, 200, { ok: true, ...readClientLaunchSettings(DATA_DIR, PROFILE.id, process.platform) });
  }

  if (req.method === 'POST' && p === '/api/client-launch-settings') {
    return readBody(req).then((body) => {
      if (process.platform !== 'win32' || !PROFILE.capabilities.softwareRendering || !body || typeof body.softwareRendering !== 'boolean') {
        return json(res, 400, { ok: false, error: '当前客户端不支持软件渲染设置' });
      }
      try {
        return json(res, 200, { ok: true, ...setClientLaunchSettings(DATA_DIR, PROFILE.id, body, process.platform) });
      } catch (_) {
        return json(res, 500, { ok: false, error: '保存软件渲染设置失败，请重试' });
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

  // The official check-in endpoint is idempotent and reports "already
  // checked in" for a check-in completed outside WorkDaddy.  Reconcile only
  // the currently logged-in account when the panel asks for a fresh account
  // snapshot; this keeps the optional all-account automation opt-in.
  if (req.method === 'POST' && p === '/api/accounts/checkin-sync') {
    return readBody(req).then(async (body) => {
      try {
        if (!PROFILE.capabilities.accounts || PROFILE.capabilities.checkin === false) {
          return json(res, 400, { ok: false, error: '当前客户端不支持账号签到' });
        }
        const current = currentAccount();
        const requestedUid = String(body && body.uid || '').trim();
        const uid = requestedUid || String(current && current.uid || '').trim();
        if (!uid || (current && requestedUid && requestedUid !== String(current.uid || ''))) {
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
          return json(res, 400, { ok: false, error: '仅记录模型用量限制 code 6000 和频率限制 code 6004' });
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
        if (resetAt !== null && await CREDIT_USAGE_STORE.hasModelRateLimitElsewhere({ uid, modelId, resetAt, reasonCode, now })) {
          return json(res, 200, { ok: true, skipped: 'duplicate-across-accounts' });
        }
        await CREDIT_USAGE_STORE.saveModelRateLimit({
          uid, modelId,
          modelName: String(body && body.modelName || '').slice(0, 256),
          resetAt,
          observedAt: Date.now(),
          source: String(body && body.source || 'renderer-error').slice(0, 80),
          reasonCode,
        });
        return json(res, 200, { ok: true });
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
        if (body.currentUid !== String(current.uid)) throw new Error('当前账号已变化，请重新打开设置');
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
        log('[persona] 个性化设置复制完成，已保留修复前备份');
        return json(res, 200, { ok: true, files: result.files, backedUp: true, reloaded,
          hint: reloaded ? '个性化设置已复制并刷新窗口' : '个性化设置已复制，下次刷新窗口后生效' });
      } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      finally { if (release) release(); }
    });
  }

  if (req.method === 'GET' && p === '/api/accounts') {
    const accounts = listAccountsWithRuntimeTokenCache();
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
          return Object.assign({}, a, { creditSegments: [] }, cachedCredit || {}, {
            creditsFetchedAt,
            creditsStale: creditsFetchedAt == null || cachedCredit.creditsStale === true,
            checkin: checkinDisplayValue(checked, today),
            activityStreak: growthStreakCache.peek(a.uid),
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
            return json(res, 200, { ok: true, checkinAutomationEnabled, sharedPoolEnabled, current: currentAccount(), primaryUid: primaryAccountStore.get(), accountOrder: getAccountOrder(DATA_DIR), accounts: withUsage, tokenKeepalive: accountTokenKeepaliveState });
          })
          .catch((error) => {
            log('[credits-usage] 读取本地今日用量失败: ' + error.message);
            return json(res, 200, { ok: true, checkinAutomationEnabled, sharedPoolEnabled, current: currentAccount(), primaryUid: primaryAccountStore.get(), accountOrder: getAccountOrder(DATA_DIR), accounts: withLimits, tokenKeepalive: accountTokenKeepaliveState });
          });
        });
      });
  }

  // 智能轮换候选：只基于本地积分缓存计算，不切换账号、不发送任何消息。
  if (req.method === 'GET' && p === '/api/accounts/rotation-plan') {
    try {
      const accounts = listAccountsWithRuntimeTokenCache();
      const current = currentAccount();
      const currentUid = String(url.searchParams.get('uid') || (current && current.uid) || '');
      const enriched = accounts.map((account) => {
        const cached = isAccountIdentityExpired(account) ? {} : accountCreditCache.get(account.uid);
        return Object.assign({}, account, cached);
      });
      const plan = selectRotationPlanCandidate(enriched, currentUid, { threshold: 100 });
      const currentEntry = enriched.find((account) => String(account.uid) === currentUid);
      const currentCredits = currentEntry ? currentEntry.credits : null;
      return json(res, 200, {
        ok: true,
        current: {
          uid: currentUid,
          credits: typeof currentCredits === 'number' && Number.isFinite(currentCredits) ? currentCredits : null,
          unlimited: !!(currentEntry && currentEntry.creditUnlimited === true),
        },
        candidate: plan.candidate,
        reason: plan.reason,
      });
    } catch (error) {
      log('[rotation-plan] 计算轮换候选失败: ' + redactDiagnosticText(error && error.message || error, 300));
      return json(res, 500, { ok: false, error: '计算轮换候选失败' });
    }
  }

  // 查询指定账号的剩余积分（v2 全量资源 Account 汇总）
  if (req.method === 'POST' && p === '/api/credits') {
    return readBody(req).then(async (body) => {
      const uid = (body.uid || '').trim();
      if (!uid) return json(res, 400, { ok: false, error: '缺少 uid' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      try {
        const file = accountBackupFile(uid);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '账号备份不存在' });
        const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
        const accountMeta = listAccounts(DATA_DIR).find(account => account.uid === uid);
        if (isAccountIdentityExpired(accountMeta)) return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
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
        const [r, usage] = await Promise.all([fetchCredits(tk, j.account), usagePromise]);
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
        log(`[credits] 查询 ${uid} 积分失败: ${e.message}`);
        // token 被服务端拒绝（gateway HTML 401）：返回结构化 401，前端展示「登录身份过期」，不伪造积分
        if (e && e.expired) return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 会话完成后的轮换建议：用同一轮新鲜积分段比较所有账号，无法确认全局最早时不建议切换。
  if (req.method === 'POST' && p === '/api/credit-rotation') {
    return readBody(req).then(async (body) => {
      const uid = String(body && body.uid || '').trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(res, 400, { ok: false, error: 'uid 格式无效' });
      const current = currentAccount();
      if (!current || String(current.uid) !== uid) return json(res, 409, { ok: false, error: '当前账号已发生变化' });
      try {
        const file = accountBackupFile(uid);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '账号备份不存在' });
        const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
        const token = wdCompatAuthToken(raw && raw.auth);
        if (!token) return json(res, 400, { ok: false, error: '备份中无 accessToken' });
        const refreshed = await fetchCredits(token, raw.account || {});
        let accounts;
        try { accounts = await refreshCreditRotationAccounts(uid, refreshed); }
        catch (_) { return json(res, 200, { ok: true, shouldSuggest: false, current: { uid, segments: refreshed.segments } }); }
        const candidate = selectRotationCandidate(accounts, uid, Date.now());
        if (!candidate) return json(res, 200, { ok: true, shouldSuggest: false, current: { uid, segments: refreshed.segments } });
        return json(res, 200, {
          ok: true,
          shouldSuggest: true,
          current: { uid, segments: refreshed.segments },
          candidate: {
            uid: candidate.account.uid,
            nickname: candidate.account.nickname || '',
            remaining: candidate.segment.remaining,
            expiresAt: candidate.segment.expiresAt,
          },
          generatedAt: Date.now(),
        });
      } catch (e) {
        log(`[credit-rotation] 查询 ${uid} 失败: ${e.message}`);
        if (e && e.expired) return json(res, 401, { ok: false, expired: true, error: '登录身份过期' });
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

  if (req.method === 'GET' && p === '/api/credit-stats') {
        try {
      const range = historyRange(url.searchParams.get('days') || 7);
      const accounts = listAccounts(DATA_DIR);
      const activeAccounts = accounts.filter(account => !isAccountIdentityExpired(account));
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
      const accounts = listAccounts(DATA_DIR);
      if (requested !== undefined && (!Array.isArray(requested) || requested.some(uid =>
        typeof uid !== 'string' || !accounts.some(account => account.uid === uid)))) {
        return json(res, 400, { ok: false, error: '账号选择无效' });
      }
      const activeAccounts = accounts.filter(account => !isAccountIdentityExpired(account));
      const selected = requested === undefined ? activeAccounts : activeAccounts.filter(account => requested.includes(account.uid));
      if (!selected.length) return json(res, 400, { ok: false, error: '请先选择账号' });
      return json(res, 202, { ok: true, job: creditHistorySync.start({ accounts: selected, days: range.days }),
        accounts: activeAccounts.map(a => ({ uid: a.uid, nickname: a.nickname || '' })) });
    }).catch(error => json(res, error.status || 400, { ok: false,
      error: error.status === 409 ? '另一个积分查询正在进行，请稍后重试' : '查询参数无效，请选择近 7、30 或 90 天' }));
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
            log(`[growth-daily] 查询 ${uid} 失败: ${String(error && error.message || error).slice(0, 160)}`);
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
        const claim = await claimGrowthStreakReward(token, tier, { apiHost: PROFILE.apiHost });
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
          if (!claimed) return json(res, 409, { ok: false, error: '领取状态未能确认，请刷新后重试' });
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
      try {
        const file = accountBackupFile(uid);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '账号备份不存在' });
        const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
        const tk = wdCompatAuthToken(j.auth);
        if (!tk) return json(res, 400, { ok: false, error: '备份中无 accessToken' });
        const today = await fetchGrowthTodayActive(tk, { apiHost: PROFILE.apiHost });
        return json(res, 200, { ok: true, uid, ...today });
      } catch (e) {
        log(`[growth] 查询 ${uid} 今日活跃失败: ${e.message}`);
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 账号池互通：四个产品各自维护 accounts/<uid>.info，uid 是同一套官方标识。
  // 这里只返回身份字段（昵称/尾号/到期时间），token 不出本机、不进日志。
  if (req.method === 'GET' && p === '/api/accounts/bridge') {
    try {
      const dataDirOf = (id) => (id === PROFILE.id ? DATA_DIR : profileDataDir(getProfile(id)));
      const result = accountBridge.listBridgeAccounts({
        currentProfileId: PROFILE.id,
        profileIds: Object.keys(PROFILES),
        dataDirOf,
        // 国内版与国际版登录体系不同：只列同区域账号，避免导入后永远切不过去。
        regionOf: (id) => (getProfile(id) || {}).region,
        decrypt: wdCompatDecryptAuthJson,
        text: wdCompatText,
      });
      const local = new Set(accountBridge.listLocalAccountIds(DATA_DIR));
      return json(res, 200, {
        ok: true,
        accounts: result.accounts.map((item) => Object.assign({}, item, {
          sourceName: (getProfile(item.sourceProfile) || {}).appName || item.sourceProfile,
          local: local.has(item.uid),
        })),
      });
    } catch (e) {
      log(`[bridge] 扫描账号池失败: ${e.message}`);
      return json(res, 500, { ok: false, error: e.message });
    }
  }

  // 导入：把另一产品的备份复制进本产品账号池。已存在时不覆盖，避免用旧 token
  // 覆盖本产品刚刷新过的登录态；切换仍走原有的官方切换流程。
  // 复制后立刻用本产品身份刷新一次凭据：目的只是续期 + 当场验证这份备份可用。
  // 服务端允许多份凭据并存（一条 keepalive 能刷新 10 份备份而当前会话不受影响），
  // 刷新不会把源产品踢下线；失败只说明这份备份本身已过期。
  if (req.method === 'POST' && p === '/api/accounts/bridge/import') {
    return readBody(req).then(async (body) => {
      let result;
      try {
        const dataDirOf = (id) => (id === PROFILE.id ? DATA_DIR : profileDataDir(getProfile(id)));
        result = await accountBridge.importBridgeAccount({
          uid: body && body.uid,
          sourceProfile: body && body.sourceProfile,
          currentProfileId: PROFILE.id,
          dataDirOf,
          regionOf: (id) => (getProfile(id) || {}).region,
          refresh: async (id) => {
            const refreshed = await refreshAccountBackupToken(id, { force: true });
            return !!(refreshed && refreshed.refreshed === true && refreshed.persisted === true);
          },
        });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
      if (!result.imported) {
        log(`[bridge] 账号 ${result.uid} 已在本产品账号池，跳过导入`);
      } else if (result.separated) {
        log(`[bridge] 账号 ${result.uid} 已导入，凭据已续期`);
      } else {
        log(`[bridge] 账号 ${result.uid} 已导入，但凭据续期失败（${result.separateError}），这份备份可能已失效`);
      }
      return json(res, 200, Object.assign({ ok: true }, result));
    });
  }

  // 一键全量导入：只处理本产品还没有的账号，逐个复制 + 刷新，单个失败不影响后续。
  // 顺序执行，避免同时向官方刷新接口并发；上限由 account-bridge 控制在 50 个。
  if (req.method === 'POST' && p === '/api/accounts/bridge/import-all') {
    return readBody(req).then(async () => {
      try {
        const dataDirOf = (id) => (id === PROFILE.id ? DATA_DIR : profileDataDir(getProfile(id)));
        const result = await accountBridge.importAllBridgeAccounts({
          currentProfileId: PROFILE.id,
          profileIds: Object.keys(PROFILES),
          dataDirOf,
          regionOf: (id) => (getProfile(id) || {}).region,
          decrypt: wdCompatDecryptAuthJson,
          text: wdCompatText,
          refresh: async (id) => {
            const refreshed = await refreshAccountBackupToken(id, { force: true });
            return !!(refreshed && refreshed.refreshed === true && refreshed.persisted === true);
          },
        });
        const imported = result.results.filter((item) => item.imported).length;
        const needLogin = result.results.filter((item) => item.imported && !item.separated).length;
        const failed = result.results.filter((item) => item.error).length;
        log(`[bridge] 批量导入 ${result.total} 个账号：成功 ${imported}，需重新登录 ${needLogin}，失败 ${failed}，已存在 ${result.skipped}`);
        return json(res, 200, Object.assign({ ok: true, imported, needLogin, failed }, result));
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }

  // 导出账号：密码必填；v3 使用 gzip + AES-GCM，密码只在本次请求内存在
  if (req.method === 'POST' && p === '/api/accounts/export') {
    return readBody(req).then((body) => {
      try {
        const enteredPassword = body && typeof body.password === 'string' ? body.password : '';
        const password = requiredPassword(enteredPassword);
        let selectedUids = null;
        if (body && body.uids !== undefined) {
          if (!Array.isArray(body.uids)) return json(res, 400, { ok: false, error: '账号选择必须是数组' });
          if (body.uids.length > 500) return json(res, 400, { ok: false, error: '选择的账号过多' });
          selectedUids = new Set(body.uids.map((uid) => String(uid || '').trim()).filter(Boolean));
          if (!selectedUids.size) return json(res, 400, { ok: false, error: '请至少选择一个账号' });
        }
        const accounts = listAccounts(DATA_DIR).filter((account) => !selectedUids || selectedUids.has(String(account.uid)));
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
        const payload = { exportType: 'WorkDaddy-accounts', version: 2, accounts: items };
        const envelope = createEncryptedExport('accounts', payload, password);
        const filename = 'WorkDaddy-账号导出-' + new Date().toISOString().slice(0, 10) + '.json';
        log(`[export] 导出 ${items.length} 个账号 -> ${filename}`);
        return json(res, 200, { ok: true, filename, content: envelope, count: items.length });
      } catch (e) {
        log(`[export] 导出失败: ${e.message}`);
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 导入账号：v3/v2 必须输入密码；历史 v1 文件密码可留空（默认 workdaddy）
  if (req.method === 'POST' && p === '/api/accounts/import') {
    return readBody(req).then((body) => {
      try {
        let text = '';
        if (typeof body === 'string') text = body;
        else if (body && typeof body.content === 'string') text = body.content;
        else if (body && typeof body.data === 'string') text = body.data;
        if (!text) throw new Error('未读取到有效内容，请选择导出文件');
        let envelope;
        try { envelope = JSON.parse(text); } catch (_) { throw new Error('文件不是有效的导出 JSON'); }
        const plainJson = body && body.format === 'plain-json';
        if (plainJson) {
          const candidates = Array.isArray(envelope) ? envelope : (Array.isArray(envelope.accounts) ? envelope.accounts : [envelope]);
          if (!candidates.length) throw new Error('JSON 中没有账号数据');
          ensureDirs(DATA_DIR);
          const imported = [];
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
            migrateAccountIdentities(DATA_DIR);
            const dest = backupPath(DATA_DIR, uid);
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
            imported.push(uid);
          }
          if (!imported.length) throw new Error('没有找到符合格式的账号，请先让 WorkBuddy 整理 JSON');
          invalidateCurrentAccountCache();
          log(`[import] JSON 导入 ${imported.length}/${candidates.length} 个账号`);
          return json(res, 200, { ok: true, imported, count: imported.length });
        }
        if (!envelope || envelope.wbsExport !== 'WorkDaddy') throw new Error('不是 WorkDaddy 的账号导出文件');
        const enteredPassword = body && typeof body.password === 'string' ? body.password : '';
        const password = enteredPassword.trim() ? enteredPassword : '';
        if (password.length > 1024) throw new Error('密码不能超过 1024 个字符');
        let payload;
        if (Number(envelope.version) >= 2) {
          payload = openEncryptedExport(text, 'accounts', password, PROFILE.id);
        } else {
          payload = JSON.parse(decryptLegacyExport(envelope.data, password || EXPORT_PASSPHRASE));
        }
        const list = Array.isArray(payload && payload.accounts) ? payload.accounts : [];
        if (!list.length) throw new Error('导入文件中没有账号数据');
        ensureDirs(DATA_DIR);
        const imported = [];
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
          migrateAccountIdentities(DATA_DIR);
          const dest = backupPath(DATA_DIR, uid);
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
          imported.push(uid);
        }
        log(`[import] 成功导入 ${imported.length}/${list.length} 个账号`);
        invalidateCurrentAccountCache();
        return json(res, 200, { ok: true, imported, count: imported.length });
      } catch (e) {
        log(`[import] 导入失败: ${e.message}`);
        return json(res, 200, { ok: false, error: e.message });
      }
    });
  }

  // 清空输入框（点暂存按钮入队成功后调用）：CDP 真实键盘事件，安全清空 Slate 编辑器
  if (req.method === 'POST' && p === '/api/clear-composer') {
    return clearComposerByCdp()
      .then((info) => json(res, 200, { ok: true, ...info }))
      .catch((e) => json(res, 500, { ok: false, error: e.message }));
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
    if (!PROFILE.capabilities.theme || PROFILE.capabilities.themeTakeover === false) return json(res, 400, { ok: false, error: '当前客户端不支持壁纸轮换' });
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

  // 视频壁纸（毛玻璃主题的背景层，方案见 scripts/wallpaper-video.js）
  // GET    /api/theme-video?id=<主题 id>[&v=<mtime>]  字节流；渲染进程 fetch 成 blob 交给 <video>
  // POST   /api/theme-video/upload?id=<主题 id>      裸流上传，落盘 themes/<id>/background.<mp4|webm>
  // DELETE /api/theme-video?id=<主题 id>             移除视频，自动回落到图片背景
  if (p === '/api/theme-video' || p === '/api/theme-video/upload') {
    if (!PROFILE.capabilities.theme || PROFILE.capabilities.themeTakeover === false) {
      return json(res, 400, { ok: false, error: '当前客户端不支持视频壁纸' });
    }
  }
  if (req.method === 'GET' && p === '/api/theme-video') {
    try {
      const themeId = String(url.searchParams.get('id') || readSavedThemeId() || '');
      const theme = getTheme(themeId);
      const file = theme && theme.video ? resolveVideoFile(THEMES_DIR, theme.id || themeId, theme.video) : null;
      if (!file) return json(res, 404, { ok: false, error: '当前主题没有视频壁纸' });
      const stat = fs.statSync(file);
      const ext = path.extname(file).toLowerCase();
      const mime = ext === '.webm' ? 'video/webm' : 'video/mp4';
      const headers = {
        'Content-Type': mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
      };
      if (res.__wbsCorsOrigin) { headers['Access-Control-Allow-Origin'] = res.__wbsCorsOrigin; headers.Vary = 'Origin'; }
      // Range：渲染进程目前整段 fetch，但保留分段能力，便于之后直接给 <video src> 用。
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
      let start = 0;
      let end = stat.size - 1;
      let status = 200;
      if (range && stat.size > 0) {
        const rawStart = range[1] === '' ? null : parseInt(range[1], 10);
        const rawEnd = range[2] === '' ? null : parseInt(range[2], 10);
        if (rawStart === null && rawEnd !== null) { start = Math.max(0, stat.size - rawEnd); }
        else if (rawStart !== null) { start = rawStart; if (rawEnd !== null) end = Math.min(rawEnd, stat.size - 1); }
        if (start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          return res.end();
        }
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
      }
      headers['Content-Length'] = end - start + 1;
      if (res.destroyed) return;
      res.writeHead(status, headers);
      const stream = fs.createReadStream(file, { start, end });
      res.on('close', () => stream.destroy());
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    } catch (e) {
      if (!res.headersSent) return json(res, 500, { ok: false, error: e.message });
      return;
    }
  }
  if (req.method === 'POST' && p === '/api/theme-video/upload') {
    return handleThemeVideoUpload(req, res, url).catch((e) => {
      if (!res.headersSent) json(res, 500, { ok: false, error: e.message });
    });
  }
  if (req.method === 'DELETE' && p === '/api/theme-video') {
    return handleThemeVideoDelete(res, url).catch((e) => {
      if (!res.headersSent) json(res, 500, { ok: false, error: e.message });
    });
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
      // 视频壁纸在生效时占据整个背景层，图片选中态不再具有意义
      let currentVideo = null;
      try {
        const cur = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'current-theme.json'), 'utf8')).id || '';
        const curTheme = getTheme(cur);
        const videoFile = curTheme && curTheme.video ? resolveVideoFile(THEMES_DIR, curTheme.id || cur, curTheme.video) : null;
        if (videoFile) {
          currentVideo = { name: path.basename(videoFile), title: path.basename(videoFile), size: fs.statSync(videoFile).size };
        } else {
          const bg = path.join(THEMES_DIR, String(cur).replace(/[^A-Za-z0-9_-]/g, '_'), 'background.webp');
          if (fs.existsSync(bg)) {
            const crypto = require('crypto');
            const want = crypto.createHash('md5').update(fs.readFileSync(bg)).digest('hex');
            for (const f of files) {
              const p2 = path.join(WALLPAPERS_DIR, f);
              if (crypto.createHash('md5').update(fs.readFileSync(p2)).digest('hex') === want) { currentWallpaper = f; break; }
            }
          }
        }
      } catch (_) {}
      return json(res, 200, {
        ok: true,
        wallpapers: official.map((f) => ({ name: f, title: '官方壁纸 ' + String(f.replace(/\.webp$/i, '')).replace(/^wallpaper-?0*/, '') })),
        customWallpapers: custom.map((f) => ({ name: f, title: '自定义壁纸 ' + String(f.replace(/\.webp$/i, '')).replace(/^custom-/, '') })),
        currentWallpaper,
        currentVideo,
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
      if (!/^custom-[A-Za-z0-9_.-]+\.webp$/i.test(name)) return json(res, 400, { ok: false, error: '仅支持删除自定义壁纸（custom-*.webp）' });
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

  // 电脑休眠控制：GET/POST /api/sleep-mode（三模式 allow/keep/until-done + 显示器开关）+ POST /api/sleep-now（立即休眠）
  if (req.method === 'GET' && p === '/api/sleep-mode') {
    let st = { mode: 'allow', displaySleep: false };
    try { st = Object.assign(st, JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sleep-mode.json'), 'utf8'))); } catch (_) {}
    return json(res, 200, { ok: true, mode: st.mode, displaySleep: !!st.displaySleep, preventing: st.mode === 'keep' || st.mode === 'until-done', active: !!(IS_WIN ? sleepPowershell : IS_LINUX ? sleepInhibit : sleepCaffeinate), antiLock: !!sleepUserActivityTimer });
  }
  if (req.method === 'POST' && p === '/api/sleep-mode') {
    return readBody(req).then((body) => {
      try {
        const mode = body.mode === 'keep' || body.mode === 'until-done' ? body.mode : 'allow';
        const displaySleep = !!body.displaySleep;
        if (!applySleepMode(mode, displaySleep)) return json(res, 500, { ok: false, error: 'caffeinate 启动失败' });
        fs.writeFileSync(path.join(DATA_DIR, 'sleep-mode.json'), JSON.stringify({ mode, displaySleep }, null, 2));
        return json(res, 200, { ok: true, mode, displaySleep, preventing: mode === 'keep' || mode === 'until-done' });
      } catch (e) { return json(res, 500, { ok: false, error: e.message }); }
    });
  }
  if (req.method === 'POST' && p === '/api/sleep-now') {
    return sleepNow() ? json(res, 200, { ok: true }) : json(res, 500, { ok: false, error: '立即休眠失败' });
  }

  // 会话同步回滚备份：只返回占用与状态摘要，不返回备份内容。
  // Keep this expression self-contained because old renderer test harnesses
  // evaluate only handleApi without the daemon module's top-level imports.
  const syncBackupRoot = String(DATA_DIR || '') + (String(DATA_DIR || '').endsWith('/') || String(DATA_DIR || '').endsWith('\\') ? '' : '/') + 'session-sync-backups';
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
      const spaces = await sqliteQuery(
        'SELECT id, user_id, name, primary_folder_path, create_folder_path, pinned, sort_order FROM spaces WHERE deleted_at IS NULL OR deleted_at < 0;'
      );
      let folders = [];
      if (tables.some((row) => row.name === 'space_folders')) {
        folders = await sqliteQuery('SELECT space_id, path FROM space_folders ORDER BY space_id, path;').catch(() => []);
      }
      spaceIndexCache = { at: Date.now(), value: buildSpaceIndex(spaces, folders) };
      spaceIndexStaleSince = 0;
      return spaceIndexCache.value;
    } catch (error) {
      log('[sessions] 读取官方空间信息失败，按工作目录分组: ' + error.message);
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
    return Promise.all([sessionHasSpaceColumn(), readOfficialSpaceIndex()]).then(([hasSpaceColumn, spaceIndex]) => sqliteQuery(
      "SELECT id, cwd, user_id, title, custom_title, status, created_at, updated_at, last_activity_at, is_playground, project_id" +
      (hasSpaceColumn ? ", space_id" : "") +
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
          rulesByUid[owner] = { allSessions: rules.allSessions, sessions: new Set(rules.sessionIds), workspaces: new Set(rules.workspaces), lineages: rules.allLineages, branches: new Set(rules.branchSessionIds || []) };
        });
        const lineagesByUid = {}, branchesByUid = {};
        Object.keys(rulesByUid).forEach((owner) => { lineagesByUid[owner] = rulesByUid[owner].lineages; branchesByUid[owner] = rulesByUid[owner].branches; });
        const allSessions = dedupeAutoCopySessionRows(rows, lineagesByUid, branchesByUid).map((row) => {
          const rules = rulesByUid[String(row.user_id || '').trim()] || { sessions: new Set(), workspaces: new Set() };
          return Object.assign({}, row, {
            autoCopySession: rules.sessions.has(String(row.id)),
            autoCopyWorkspace: rules.workspaces.has(canonicalWorkspace(row.cwd)),
          });
        });
        const sessions = rangeMs ? allSessions.filter(row => Number(row.last_activity_at ?? row.updated_at ?? row.created_at) >= rangeMs) : allSessions;
        const visibleIds = new Set(sessions.map((row) => String(row.id)));
        const activityById = new Map(allSessions.map((row) => [String(row.id), Number(row.last_activity_at ?? row.updated_at ?? row.created_at) || 0]));
        const sizes = await readSessionSizesCached(allSessions.map(row => String(row.id)), { visible: visibleIds, activityById });
        allSessions.forEach(row => { row.totalBytes = sizes.get(String(row.id)); });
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
              sessionCount: spaceSessionCount[space.id] || 0,
            }))
            .sort((a, b) => {
              if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
              if (a.order !== b.order) return a.order - b.order;
              return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
            })
          : [];
        const currentRules = uid
          ? (rulesByUid[uid] || (() => {
              const rules = getAutoCopyRules(DATA_DIR, uid);
              return { allSessions: rules.allSessions, sessions: new Set(rules.sessionIds), workspaces: new Set(rules.workspaces), lineages: rules.allLineages, branches: new Set(rules.branchSessionIds || []) };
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
            hint: '还没有找到会话数据：宿主首次保存会话后会自动生成会话数据库，生成后点上方刷新即可；若你迁移过宿主数据目录，请重启客户端后再试。',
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
            error: '会话数据库暂时无法读取（' + (e.errno || '文件被占用') + '），请稍后重试',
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
            error: '个人版与企业版共用官方会话 UID，无法可靠区分会话归属，已停止同步；账号备份和切换仍可使用',
          });
        }
        // CodeDaddy 的会话列表依赖客户端调试连接。调试端口在官方自动更新后
        // 可能丢失，此时必须明确提示「客户端连接不可用」，而不是让面板显示
        // 一个无法解释的 500 或误以为会话被删光。
        const unavailable = /调试请求失败|原生服务|未连接|调试端口|CDP/.test(e.message || '');
        const failure = {
          ok: false,
          needsClientReconnect: unavailable,
          error: unavailable
            ? '客户端调试连接不可用，请在会话页点击「重启客户端并恢复连接」'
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
            error: '会话数据库暂时无法读取（' + (e.errno || '文件被占用') + '），请稍后重试',
            retryable: true,
          });
        }
        return json(res, 500, { ok: false, error: e.message });
      });
  }
  // 自动复制一致性审计：GET /api/sessions/duplicates
  // 只读：返回重复成员、失效映射等诊断信息，不修改任何会话或元数据。
  if (req.method === 'GET' && p === '/api/sessions/duplicates') {
    return Promise.resolve()
      .then(async () => {
        const config = readAutoCopyConfig(DATA_DIR);
        const rows = await sqliteQuery('SELECT id,user_id,title,custom_title,updated_at FROM sessions WHERE deleted_at IS NULL;');
        return json(res, 200, { ok: true, ...auditAutoCopyConfig(config, rows) });
      })
      .catch((e) => json(res, 500, { ok: false, error: e.message }));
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
          return json(res, 409, { ok: false, error: '两侧内容不同，不能合并' });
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
  // 模型探测的目标地址校验（V-07）：daemon 会把用户配置里的 API Key 作为
  // Bearer 发出去，必须阻止把凭据射向云元数据、内网和保留地址；回环地址只
  // 允许字面 localhost/127.x/::1（本机 Ollama/LM Studio 属合法用法），
  // 防止公网域名解析到回环的 DNS rebinding。
  function ipv4ToInt(ip) {
    return ip.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0) >>> 0;
  }
  function ipv4InCidr(ip, base, bits) {
    const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
  }
  // IPv6 统一解析成 8 组 16 位整数再分类：URL 会把 [::ffff:10.0.0.5] 规范化成
  // [::ffff:a00:5]，只匹配点分形式的正则会把映射地址误判为 public。
  function ipv6Groups(address) {
    const value = String(address || '').toLowerCase().split('%')[0];
    if (!value.includes(':')) return null;
    const halves = value.split('::');
    if (halves.length > 2) return null;
    const parsePart = (part) => {
      if (!part) return [];
      const groups = part.split(':');
      const out = [];
      for (let i = 0; i < groups.length; i += 1) {
        const group = groups[i];
        if (i === groups.length - 1 && group.includes('.')) {
          const v4 = group.split('.').map(Number);
          if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
          out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
          continue;
        }
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        out.push(parseInt(group, 16));
      }
      return out;
    };
    const head = parsePart(halves[0]);
    if (!head) return null;
    if (halves.length === 2) {
      const tail = parsePart(halves[1]);
      if (!tail) return null;
      const missing = 8 - head.length - tail.length;
      if (missing < 1) return null;
      return head.concat(new Array(missing).fill(0), tail);
    }
    return head.length === 8 ? head : null;
  }
  function classifyProbeAddress(address) {
    const value = String(address || '').toLowerCase().replace(/^\[|\]$/g, '');
    const version = net.isIP(value);
    if (!version) return 'unknown';
    if (version === 4) {
      if (ipv4InCidr(value, '0.0.0.0', 8) || ipv4InCidr(value, '127.0.0.0', 8)) return 'loopback';
      if (ipv4InCidr(value, '169.254.0.0', 16)) return 'link-local';
      if (ipv4InCidr(value, '100.64.0.0', 10)) return 'cgnat';
      if (ipv4InCidr(value, '10.0.0.0', 8) || ipv4InCidr(value, '172.16.0.0', 12) || ipv4InCidr(value, '192.168.0.0', 16)) return 'private';
      if (ipv4InCidr(value, '224.0.0.0', 4) || ipv4InCidr(value, '240.0.0.0', 4)) return 'reserved';
      return 'public';
    }
    const groups = ipv6Groups(value);
    if (!groups) return 'unknown';
    if (groups.every((group) => group === 0)) return 'loopback';
    // ::ffff:0:0/96（IPv4 映射）按内嵌 IPv4 重新分类，hex 与点分写法一致处理。
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      return classifyProbeAddress(`${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`);
    }
    if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return 'loopback';
    if ((groups[0] & 0xffc0) === 0xfe80) return 'link-local';
    if ((groups[0] & 0xfe00) === 0xfc00) return 'private';
    if ((groups[0] & 0xff00) === 0xff00) return 'reserved';
    return 'public';
  }
  const MODEL_PROBE_ALLOW_PRIVATE = /^(1|true|yes)$/i.test(String(process.env.WBSWITCH_MODEL_PROBE_ALLOW_PRIVATE || ''));
  async function assertProbeTargetAllowed(rawUrl) {
    const hostname = String(rawUrl.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    let addresses = [];
    if (net.isIP(hostname)) {
      addresses = [hostname];
    } else {
      try {
        addresses = (await dns.promises.lookup(hostname, { all: true, verbatim: true })).map((item) => item.address);
      } catch (_) {
        throw new Error('模型 URL 域名无法解析: ' + hostname);
      }
    }
    if (!addresses.length) throw new Error('模型 URL 域名无法解析: ' + hostname);
    const allowed = [];
    for (const address of addresses) {
      const kind = classifyProbeAddress(address);
      if (kind === 'public') { allowed.push(address); continue; }
      if (kind === 'loopback') {
        if (hostname === 'localhost' || net.isIP(hostname)) { allowed.push(address); continue; }
        throw new Error('模型 URL 域名解析到回环地址，已拒绝探测');
      }
      if (MODEL_PROBE_ALLOW_PRIVATE && (kind === 'private' || kind === 'unknown')) { allowed.push(address); continue; }
      throw new Error('模型 URL 指向内网/保留地址，已拒绝探测（确需探测内网模型服务时设置 WBSWITCH_MODEL_PROBE_ALLOW_PRIVATE=1）');
    }
    return allowed;
  }
  // 把校验通过的地址固定给本次探测连接，避免连接时再次解析域名被 DNS 重绑定
  // 换成内网地址（校验与使用必须基于同一组解析结果）。
  function pinnedProbeLookup(addresses) {
    return (hostname, options, callback) => {
      const records = addresses.map((address) => ({ address, family: net.isIP(address) || 4 }));
      if (options && typeof options === 'object' && options.all) {
        process.nextTick(callback, null, records);
        return;
      }
      process.nextTick(callback, null, records[0].address, records[0].family);
    };
  }
  // 用 http/https 发起探测：可注入固定 DNS 结果，且不会自动跟随重定向。
  function probeHttpRequest(target, method, headers, lookup, timeoutMs) {
    return new Promise((resolve, reject) => {
      let parsed;
      try { parsed = new URL(target); } catch (e) { reject(e); return; }
      const mod = parsed.protocol === 'https:' ? require('https') : require('http');
      const req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers,
        lookup,
        timeout: timeoutMs,
      }, (res) => {
        res.resume();
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode || 0 }));
      });
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      req.end();
    });
  }
  // 模型连通测试：只返回网络/HTTP 状态，不记录或回传 URL 查询参数、API Key 等敏感内容。
  // 大多数 OpenAI 兼容服务的根路径不响应（404），因此按候选顺序探测真实端点：
  //   {base}/models → {base}/v1/models（base 未带版本前缀时）→ base 本身。
  // 2xx/3xx/401/403/400/405 视为端点真实命中并立即返回；404/5xx/网络错误则继续尝试下一个候选。
  async function probeModelEndpoint(model) {
    // url 可能是完整端点（.../v1/chat/completions），先规约到 base 再按候选探测
    let base = String(model && model.url || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) throw new Error('模型 URL 仅支持 http/https');
    if (/\/chat\/completions$/i.test(base)) base = base.replace(/\/chat\/completions$/i, '');
    let parsedBase;
    try { parsedBase = new URL(base); } catch (_) { throw new Error('模型 URL 不是有效地址'); }
    if (!/^https?:$/.test(parsedBase.protocol)) throw new Error('模型 URL 仅支持 http/https');
    // 校验阶段解析出的地址直接固定给后续连接，防止 DNS 重绑定。
    const allowedAddresses = await assertProbeTargetAllowed(parsedBase);
    const resolvePinned = pinnedProbeLookup(allowedAddresses);
    const headers = { Accept: 'application/json, text/plain, */*', 'User-Agent': 'WorkDaddy probe/1.0' };
    if (model.apiKey) headers.Authorization = 'Bearer ' + String(model.apiKey);
    const candidates = [base + '/models'];
    if (!/\/v\d+$/i.test(base)) candidates.push(base + '/v1/models');
    candidates.push(base);
    let lastStatus = 0;
    let lastError = '';
    for (const target of candidates) {
      let response = null;
      try {
        response = await probeHttpRequest(target, 'HEAD', headers, resolvePinned, 6000);
        if (response.status === 405 || response.status === 501) {
          response = await probeHttpRequest(target, 'GET', headers, resolvePinned, 6000);
        }
      } catch (e) {
        lastError = (e && e.message) || String(e);
        continue;
      }
      const status = response.status;
      lastStatus = status;
      if (status === 404) continue; // 路径不存在：尝试下一个候选
      if (status >= 200 && status < 500) {
        return {
          status,
          reachable: true,
          authorized: status >= 200 && status < 300,
          message: status >= 200 && status < 300
            ? '接口可用'
            : (status === 401 || status === 403 ? '接口可达，但 API Key 可能无效' : `接口返回 HTTP ${status}`),
        };
      }
    }
    const message = lastStatus ? `接口返回 HTTP ${lastStatus}` : (lastError ? `请求失败：${lastError}` : '无法连接模型服务');
    return { status: lastStatus, reachable: false, authorized: false, message };
  }

  // 模型管理：列表返回供模型页 UI 展示的摘要。apiKey 默认脱敏（与 lib.maskApiKey
  // 一致），只有用户在编辑弹窗里显式点击「显示」才通过 /api/models/reveal
  // 单条取回明文，避免密钥随列表响应进入 DOM、诊断日志或截图。
  if (req.method === 'GET' && p === '/api/models') {
    let official = [];
    let officialError = null;
    try {
      official = listOfficialModels();
    } catch (e) {
      officialError = e.message;
    }
    return json(res, 200, { ok: true, file: workbuddyModelsFile(), official, officialError, backups: listModelBackups(DATA_DIR), imports: listInstalledModelSources(PROFILE.id) });
  }
  // 单条密钥明文：必须显式 POST 并指定 backupId 或 index，属于用户主动操作。
  if (req.method === 'POST' && p === '/api/models/reveal') {
    return readBody(req).then((body) => {
      try {
        const backupId = typeof (body && body.backupId) === 'string' ? body.backupId.trim() : '';
        if (backupId) {
          const { record } = readModelBackup(DATA_DIR, backupId);
          return json(res, 200, { ok: true, apiKey: String(record.model.apiKey || '') });
        }
        const model = readOfficialModel(workbuddyModelsFile(), Number(body && body.index));
        return json(res, 200, { ok: true, apiKey: String(model.apiKey || '') });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/import') {
    return readBody(req).then((body) => {
      try {
        const profileId = String((body && body.profileId) || '').trim();
        const source = listInstalledModelSources(PROFILE.id).find((item) => item.profileId === profileId);
        if (profileId === PROFILE.id) return json(res, 400, { ok: false, error: '不能从当前客户端导入模型' });
        if (!source) return json(res, 404, { ok: false, error: '未找到可导入的客户端模型配置' });
        // 两个 WorkBuddy 桌面端共用同一 models.json：配置天然互通，无需导入
        if (source.shared) return json(res, 200, { ok: true, shared: true, imported: [], skipped: [] });
        if (!source.available) return json(res, 404, { ok: false, error: `未找到 ${source.name} 的模型配置文件` });
        const result = importModels(workbuddyModelsFile(), source.modelsFile);
        return json(res, 200, { ok: true, imported: result.imported, skipped: result.skipped, official: result.official });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message || String(e) });
      }
    });
  }
  if (req.method === 'GET' && p === '/api/models/third-party') {
    try { return json(res, 200, { ok: true, sources: thirdPartyModels.discover() }); }
    catch (_) { return json(res, 400, { ok: false, error: '无法读取 CC Switch 本地配置位置' }); }
  }
  if (req.method === 'POST' && p === '/api/models/third-party/preview') {
    return readBody(req).then(async (body) => {
      if (!body || body.source !== 'cc-switch') return json(res, 400, { ok: false, error: '不支持的第三方来源' });
      try { return json(res, 200, { ok: true, ...await thirdPartyModels.preview() }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
    });
  }
  if (req.method === 'POST' && p === '/api/models/third-party/import') {
    return readBody(req).then(async (body) => {
      try {
        const result = await thirdPartyModels.import(body);
        return json(res, 200, { ok: true, confirmationRequired: result.confirmationRequired, duplicateIds: result.duplicateIds, imported: result.imported, replaced: result.replaced, sameIdSkipped: result.sameIdSkipped });
      } catch (_) { return json(res, 400, { ok: false, error: '第三方模型导入失败，请重新读取列表并确认；原配置备份会保留在本地' }); }
    });
  }
  if (req.method === 'POST' && p === '/api/models/backup') {
    return readBody(req).then((body) => {
      try {
        const backup = backupOfficialModel(DATA_DIR, body && body.index);
        return json(res, 200, { ok: true, backup });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/delete-official') {
    return readBody(req).then((body) => {
      try {
        const indexes = Array.isArray(body && body.indexes) ? body.indexes : [];
        const result = deleteOfficialModels(workbuddyModelsFile(), indexes);
        return json(res, 200, { ok: true, deleted: result.deleted, official: result.official, backups: listModelBackups(DATA_DIR) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/test') {
    return readBody(req).then(async (body) => {
      try {
        const index = Number(body && body.index);
        const model = readOfficialModel(workbuddyModelsFile(), index);
        const result = await probeModelEndpoint(model);
        return json(res, 200, { ok: true, result });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/copy') {
    return readBody(req).then((body) => {
      try {
        const backupId = String((body && body.backupId) || '');
        if (!backupId) return json(res, 400, { ok: false, error: '缺少模型备份标识' });
        const copied = copyModelBackup(DATA_DIR, backupId);
        return json(res, 200, { ok: true, copied, backups: listModelBackups(DATA_DIR) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/edit') {
    return readBody(req).then((body) => {
      try {
        const backupId = String((body && body.backupId) || '');
        if (!backupId) return json(res, 400, { ok: false, error: '缺少模型备份标识' });
        const patch = body && body.patch && typeof body.patch === 'object' ? body.patch : {};
        const edited = editModelBackup(DATA_DIR, backupId, patch);
        return json(res, 200, { ok: true, edited, backups: listModelBackups(DATA_DIR) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/delete') {
    return readBody(req).then((body) => {
      try {
        const ids = Array.isArray(body && body.backupIds) ? body.backupIds : [];
        if (!ids.length) return json(res, 400, { ok: false, error: '未选择模型备份' });
        const deleted = deleteModelBackups(DATA_DIR, ids);
        return json(res, 200, { ok: true, requested: ids.length, deleted, backups: listModelBackups(DATA_DIR) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  if (req.method === 'POST' && p === '/api/models/enable') {
    return readBody(req).then((body) => {
      try {
        const backupId = String((body && body.backupId) || '');
        if (!backupId) return json(res, 400, { ok: false, error: '缺少模型备份标识' });
        const enabled = enableModelBackup(DATA_DIR, backupId);
        return json(res, 200, { ok: true, enabled, official: listOfficialModels(), backups: listModelBackups(DATA_DIR) });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    });
  }
  // 自动复制规则：POST /api/sessions/auto-copy { uid, kind: session|workspace, key, enabled }
  if (req.method === 'POST' && p === '/api/sessions/auto-copy') {
    return readBody(req).then(async (body) => {
      try {
        if (body && body.enabled !== false && sharedSessionPoolEnabled()) {
          return json(res, 409, { ok: false, error: '共享会话池已开启，自动同步已停用；请先关闭共享会话池' });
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
              return json(res, 409, { ok: false, error: '无法确认 WorkBuddy 是否在运行，请手动关闭 WorkBuddy 后重试' });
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
                  if (error && (error.code === 'ERESTOREINTERRUPTED' || error.code === 'ERESTOREINCOMPLETE')) {
                    recordSharedPoolRestoreBlocked(error.code, message, {
                      blocked: error.code === 'ERESTOREINTERRUPTED',
                      status: typeof error.status === 'number' ? error.status : 409,
                    });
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
                    error: '上次迁移结果无法确认，请先在会话页使用「恢复备份」：' + (error.message || error),
                  });
                }
                if (sharedPoolPublicStatus().recoveryRequired) {
                  const pending = codeBuddyFiles.inspectMigration();
                  log('[shared-pool] 迁移核对未确认: ' + JSON.stringify(pending.outcomes || []));
                  return json(res, 409, {
                    ok: false,
                    recoveryRequired: true,
                    error: '上次迁移结果仍无法确认，请先在会话页使用「恢复备份」',
                  });
                }
                log('[shared-pool] 已核对并完成上次未确认的 CodeDaddy 会话迁移');
              } else {
                return json(res, 409, { ok: false, error: '上次共享池操作未完成，请先在会话页使用「恢复备份」完成恢复' });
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
                needsClientReconnect: unavailable,
                error: unavailable
                  ? '客户端调试连接不可用，请先在状态页重启/恢复客户端，再切回当前账号'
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
              return json(res, 409, { ok: false, error: '上次共享池操作未完成，请先在会话页使用「恢复备份」完成恢复' });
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
            log('[shared-pool] 已关闭共享会话池（会话数据未改动）');
            return json(res, 200, { ok: true, sharedPool: sharedPoolPublicStatus() });
          }
          const existing = readSharedSessionPool(DATA_DIR);
          if (existing.enabled) {
            return json(res, 200, { ok: true, sharedPool: sharedPoolPublicStatus(), alreadyEnabled: true });
          }
          if (body.confirm !== true) {
            return json(res, 400, { ok: false, error: '开启共享会话池需要确认备份与去重操作' });
          }
          {
            const busy = sharedPoolBusyError();
            if (busy) return json(res, 409, { ok: false, error: busy.message });
          }
          // 路由层提前返回 409，让面板能显示可读的恢复提示；enable 内部仍有兜底检查。
          const journalInspection = inspectJournal(DATA_DIR);
          if (journalInspection.recoveryRequired || sharedPoolPublicStatus().recoveryRequired) {
            return json(res, 409, { ok: false, error: '上次共享池操作未完成，请先在会话页使用「恢复备份」完成恢复' });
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
          return json(res, 409, { ok: false, error: '共享会话池已开启，自动同步已停用；请先关闭共享会话池' });
        }
        const result = setAutoCopyAllSessions(DATA_DIR, body.enabled);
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
          return json(res, 409, { ok: false, error: '账号已切换，忽略旧会话通知' });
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
    return json(res, 410, { ok: false, error: '会话已分叉，已保留双方内容；不再支持重置后覆盖' });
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
      try {
        if (body && body.background === true) {
          const ids = normalizeSessionIdBatch(body.ids);
          if (!ids.length) throw new Error('未选择会话');
          const job = sessionExportJobs.start(ids, body.password);
          return json(res, 202, { ok: true, job });
        }
        result = await exportSessions(body && body.ids, body && body.password);
        if (res.destroyed) return;
        const headers = {
          'Content-Type': 'application/octet-stream',
          'Content-Length': fs.statSync(result.file).size,
          'Content-Disposition': 'attachment; filename="WorkDaddy-sessions.wds"',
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
        log(`[sessions-import] 已导入 ${result.imported.length} 个会话，失败 ${result.failed} 个`);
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
          errors: result.errors,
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
        return json(res, 409, { ok: false, error: '共享会话池已开启，所有账号已共用同一份会话，无需复制' });
      }
      if (accountSwitchInProgress) return json(res, 409, { ok: false, error: '账号正在切换，请稍后同步' });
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
        const before = await sqliteQuery(
          'SELECT id, user_id FROM sessions WHERE id IN (' + placeholders + ') AND deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0;',
          ids
        );
        before.forEach(row => assertSessionAccountIdentity(row.user_id));
        const transferAt = Date.now();
        await sqliteRun(
          "UPDATE sessions SET user_id = ?, updated_at = ? WHERE id IN (" + placeholders + ");",
          [targetUid, Date.now(), ...ids]
        );
        await recordSessionOwnershipTransfer(before, targetUid, transferAt, 'sessions-migrate');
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
  // 删除会话：删除即同步。开启自动同步后，会话在任一账号被删除都要在所有账号
  // 一起消失，因此这里只有 lineage 一种范围（展开同源副本），且必须预览后再确认。
  if (req.method === 'POST' && p === '/api/sessions/delete') {
    return readBody(req).then(async (body) => {
      let ids;
      try { ids = normalizeSessionIdBatch(body && body.ids, { maxBatch: null }); }
      catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (!ids.length) return json(res, 400, { ok: false, error: '未选择会话' });
      if (!ids.every(isValidSessionId)) return json(res, 400, { ok: false, error: '包含无效的会话 ID' });
      if ((body.scope !== undefined && body.scope !== 'lineage')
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
        const members = collectLineageMembersForDelete(DATA_DIR, ids);
        const memberIds = Array.from(new Set(members.map((m) => m.id).filter((id) => isValidSessionId(id))));
        if (!memberIds.length) return json(res, 404, { ok: false, error: '会话不存在或已删除' });
        const placeholders = sqlPlaceholders(memberIds);
        const before = await sqliteQuery('SELECT id, user_id FROM sessions WHERE id IN (' + placeholders + ') AND COALESCE(is_background_automation, 0) = 0;', memberIds);
        before.forEach(row => assertSessionAccountIdentity(row.user_id));
        const matchedSet = new Set(before.map((row) => String(row.id || '')));
        const matchedIds = memberIds.filter((id) => matchedSet.has(String(id)));
        const matchedRows = before.filter((row) => matchedSet.has(String(row.id || '')));
        const cascaded = matchedIds.filter(id => !requestedSet.has(String(id))).length;
        const previewToken = crypto.createHash('sha256').update(JSON.stringify([
          [...requestedSet].sort(), matchedRows.map(row => [String(row.id), String(row.user_id)]).sort((a, b) => a[0].localeCompare(b[0])),
        ])).digest('hex');
        if (body.preview === true) return json(res, 200, {
          ok: true, scope: 'lineage', total: matchedIds.length, cascaded,
          accounts: new Set(matchedRows.map(row => String(row.user_id))).size, previewToken,
        });
        if (body.previewToken !== previewToken) {
          return json(res, 409, { ok: false, error: '删除范围已变化，请重新预览并确认' });
        }
        const result = await deleteSessionCopies(matchedIds, matchedRows);
        await SESSION_SEARCH.initialize().catch(() => {});
        matchedIds.forEach((id) => SESSION_SEARCH.removeSession(id));
        log(`[sessions-delete] 已真实删除 ${result.deleted} 个会话（DB + ${result.filesRemoved} 项文件，同源副本 ${cascaded}）`);
        return json(res, 200, { ok: true, deleted: result.deleted, requested: ids.length, cascaded, filesRemoved: result.filesRemoved, rulesRemoved: result.rulesRemoved });
      } catch (e) {
        const status = /账号正在切换|会话同步尚未完成/.test(String(e && e.message || '')) ? 409 : 500;
        return json(res, status, { ok: false, error: e.message });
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
        if (uid) assertSessionAccountIdentity(uid);
        // 账号未知时绝不能默认清理全部账号：那会跨账号误删，必须显式确认。
        if (!uid && !allAccounts) {
          return json(res, 409, { ok: false, error: '账号未识别，请先登录或显式选择全部账号' });
        }
        if (typeof assertAccountSwitchIdle === 'function') {
          releaseSessionSync = await assertAccountSwitchIdle();
        }
        const clauses = ['deleted_at IS NOT NULL', 'COALESCE(is_background_automation, 0) = 0'];
        const params = [];
        if (uid) { clauses.push('user_id = ?'); params.push(uid); }
        // 多取一行判断是否还有未处理的软删会话；处理上限仍是 5000。
        const fetched = await sqliteQuery(
          'SELECT id, user_id FROM sessions WHERE ' + clauses.join(' AND ') + ' ORDER BY deleted_at ASC LIMIT 5001;',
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
          log(`[sessions-purge] 没有可清理的软删除会话（skipped=${skipped} hasMore=${hasMore}）`);
          return json(res, 200, { ok: true, purged: 0, filesRemoved: 0, skipped, hasMore });
        }
        // 删除即同步：清理前展开 lineage，把其它账号的同源副本一起删除，并给
        // 全部成员账号写「已删除」排除，保证清理后切号不会再复制回来。
        const members = collectLineageMembersForDelete(DATA_DIR, requestedIds);
        const memberIds = Array.from(new Set(
          members.map((member) => String(member.id || '')).filter((id) => isValidSessionId(id))
        ));
        const memberRows = memberIds.length
          ? await sqliteQuery(
            'SELECT id, user_id FROM sessions WHERE id IN (' + sqlPlaceholders(memberIds) + ');',
            memberIds
          )
          : [];
        memberRows.forEach((row) => {
          const rowUid = String(row.user_id || '').trim();
          if (rowUid) assertSessionAccountIdentity(rowUid);
        });
        // Record the deletion before removing rows, so allSessions sync cannot
        // recreate these copies on the next switch. preserveMembers 让恢复入口仍然可用。
        recordSessionDeletion(DATA_DIR, verifiedRows.concat(memberRows), {
          preserveMembers: true,
          excludeLineageMembers: true,
        });
        const deleteIds = Array.from(new Set(
          memberRows.map((row) => String(row.id || '')).filter((id) => isValidSessionId(id))
        ));
        let filesRemoved = 0;
        if (codeBuddyFiles) {
          for (const id of memberIds) {
            try { filesRemoved += codeBuddyFiles.remove(id); } catch (_) {}
          }
        } else {
          for (const id of memberIds) {
            try { filesRemoved += deleteSessionFiles(PROFILE.dataRoot, id); }
            catch (error) { log(`[sessions-purge] 删除文件 ${id} 失败: ${error.message}`); }
          }
        }
        if (deleteIds.length) {
          await sqliteRun(
            'DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(deleteIds) + ');',
            deleteIds
          );
        }
        deleteIds.forEach((id) => invalidateSessionSize(id));
        await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'sessions-purge').catch(() => {});
        await SESSION_SEARCH.initialize().catch(() => {});
        deleteIds.forEach((id) => SESSION_SEARCH.removeSession(id));
        log(`[sessions-purge] 已永久清理 ${deleteIds.length} 个软删除会话（同源 ${memberIds.length}，文件 ${filesRemoved} 项，skipped=${skipped} hasMore=${hasMore}）`);
        return json(res, 200, {
          ok: true,
          purged: deleteIds.length,
          cascaded: Math.max(0, memberIds.length - requestedIds.length),
          filesRemoved,
          skipped,
          hasMore,
        });
      } catch (error) {
        const message = String(error && error.message || '');
        const status = /账号正在切换|会话同步尚未完成|无法可靠区分会话归属/.test(message) || error && error.code === 'WBS_AMBIGUOUS_SESSION_ACCOUNT'
          ? 409
          : 500;
        return json(res, status, { ok: false, error: message });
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
        'SELECT id, user_id FROM sessions WHERE deleted_at IS NOT NULL AND id IN (' + sqlPlaceholders(ids) + ');',
        ids
      )
        .then((before) => {
          before.forEach((row) => assertSessionAccountIdentity(row.user_id));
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

  // 真实鼠标点击：POST /api/cdp-click { x, y }（视口像素坐标）。
  // 官方侧栏等确认类 UI 拒绝 isTrusted=false 的程序化 click()，只有原生输入
  // （CDP Input.dispatchMouseEvent）能触发切换/确认。坐标由来：渲染器
  // getBoundingClientRect() 中心点；仅接受视口内的有限坐标，避免滥用。
  if (req.method === 'POST' && p === '/api/cdp-click') {
    return readBody(req).then(async (body) => {
      // 真实点击必须落在主页面（agentManager）。主 CDP 断开时宁可失败，
      // 也不能回落到 IDE 窗口把坐标发给 workbench 上的其它按钮。
      if (!cdp.ws || cdp.ws.readyState !== 1) {
        return json(res, 409, { ok: false, error: '主页面 CDP 未连接，真实点击未执行' });
      }
      const x = Number(body && body.x);
      const y = Number(body && body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return json(res, 400, { ok: false, error: '缺少合法的点击坐标' });
      }
      let viewport = { w: 0, h: 0 };
      try {
        const v = await cdpSend('Runtime.evaluate', {
          expression: '({ w: window.innerWidth || 0, h: window.innerHeight || 0 })',
          returnByValue: true,
        });
        const vv = v && v.result && v.result.value;
        if (vv) viewport = { w: Number(vv.w) || 0, h: Number(vv.h) || 0 };
      } catch (_) {}
      if (x < 0 || y < 0 || x > viewport.w || y > viewport.h) {
        return json(res, 400, { ok: false, error: '点击坐标超出视口' });
      }
      await cdpSend('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdpSend('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      log(`[cdp-click] 真实点击 (${x}, ${y})`);
      return json(res, 200, { ok: true, x, y });
    }).catch((e) => json(res, 500, { ok: false, error: e.message }));
  }

  // 打开 WorkBuddy 的 Chrome DevTools（绕开 chrome://inspect 404 + Electron CDP 拒绝带 Origin 的 WS）
  // 前端页面从 9222 加载，ws 通过 daemon 代理（/devtools-proxy/<id>）中转去 Origin
  // 注意：必须 return Promise 立即返回，避免同步函数继续执行到 404 分支
  if (req.method === 'GET' && p === '/api/devtools-url') {
    return new Promise((resolve) => {
      const httpMod = require('http');
      const devtoolsPort = cdp.port || readCdpPortFile() || CDP_PORT_HINT || 9222;
      httpMod.get('http://127.0.0.1:' + devtoolsPort + '/json/list', (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => {
          try {
            const list = JSON.parse(d);
            const page = selectPageTarget(list, PROFILE);
            const id = page && page.id;
            if (!id) return resolve(json(res, 500, { ok: false, error: '未找到 WorkBuddy 页面 target' }));
            if (!wsLib) return resolve(json(res, 500, { ok: false, error: 'ws 代理库未加载，无法打开 DevTools' }));
            const url = 'http://127.0.0.1:' + devtoolsPort + '/devtools/inspector.html?ws=127.0.0.1:' + ACTUAL_PORT + '/devtools-proxy/' + id;
            resolve(json(res, 200, { ok: true, url }));
          } catch (e) {
            resolve(json(res, 500, { ok: false, error: e.message }));
          }
        });
      }).on('error', (e) => resolve(json(res, 500, { ok: false, error: 'CDP 端口不可达: ' + e.message })));
    });
  }

  // 应用主题（CDP 注入 CSS 变量覆盖）
  if (req.method === 'POST' && p === '/api/theme-apply') {
    return readBody(req).then((body) => {
      const id = (body.id || 'default') + '';
      if (id !== 'default' && id !== 'system' && !getTheme(id)) return json(res, 404, { ok: false, error: '主题不存在: ' + id });
      const nativeOnly = body.nativeOnly === true && PROFILE.capabilities.nativeComposer && (id === 'default' || id === 'dark' || id === 'system');
      const applyOptions = nativeOnly ? { nativeOnly: true } : null;
      const applying = applyOptions ? applyThemeByCdp(id, applyOptions) : applyThemeByCdp(id);
      const requestGeneration = themeApplyGeneration;
      return applying
        .then((info) => {
          if (info.cancelled) return json(res, 409, { ok: false, error: '主题切换已被后续操作取消' });
          lastThemeApplyFailure = null;
          try {
            fs.writeFileSync(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id, at: new Date().toISOString() }, null, 2));
          } catch (error) {
            log('[theme] 保存当前主题失败: ' + error.message);
          }
          return json(res, 200, { ok: true, ...info, id });
        })
        .catch((e) => {
          // 手动切换失败时仍保留原有 system 模式，并让下轮重试实际外观。
          if (requestGeneration === themeApplyGeneration && readSavedThemeId() === 'system') {
            lastResolvedSystemTheme = null;
            startSystemThemePolling();
          }
          log('[theme] API 应用失败: ' + e.message);
          // CDP 短暂不可用（启动、导航、重连）不是用户操作失败：选择必须保存，
          // 连接恢复后由 applyThemeByCdp 的自动恢复逻辑重新应用。
          if (/CDP 未连接|未连接/.test(e.message)) {
            lastThemeApplyFailure = null;
            try {
              fs.writeFileSync(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id, at: new Date().toISOString() }, null, 2));
            } catch (saveError) {
              log('[theme] 保存待应用主题失败: ' + saveError.message);
            }
            return json(res, 200, {
              ok: true,
              applied: false,
              pending: true,
              id,
              warn: '主题已保存，将在客户端连接恢复后自动应用',
            });
          }
          // 硬失败要留痕：/api/themes 随后返回 state=saved、retryable=false，
          // 面板才会显示「已保存但应用失败」，而不是刷新后静默变回已应用。
          lastThemeApplyFailure = { id, reason: e.message, at: Date.now() };
          return json(res, 500, { ok: false, error: e.message });
        });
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
  // 注意：CDP 未连接时应用主题会失败，但文件与 current-theme.json 已保存——此时仍返回成功，
  //       由 restoreSavedTheme 在连接恢复后自动应用，避免"背景图已保存但应用失败"的报错困扰用户。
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
            // 选图片就说明不要视频了：video 字段留着会让视频层继续压住这张图
            delete t.video;
            fs.writeFileSync(tf, JSON.stringify(t, null, 2));
          } catch (_) {}
        }
        // 顺手清掉视频文件，避免磁盘里留一份再也不会被引用的片子
        for (const ext of ['mp4', 'webm']) {
          try { fs.rmSync(path.join(dir, 'background.' + ext), { force: true }); } catch (_) {}
        }
        // 记录当前主题并应用（reload 后 1.5s 恢复的就是这张新图，不再"切回最早背景图"）
        try {
          fs.writeFileSync(path.join(DATA_DIR, 'current-theme.json'), JSON.stringify({ id, at: new Date().toISOString() }, null, 2));
        } catch (_) {}
        log('[theme] 替换背景图 -> ' + id + '/background.webp (' + buf.length + 'B)');
        // CDP 未连接/应用失败不再判为整体失败：文件已落盘，连接恢复后 restoreSavedTheme 会应用
        return applyThemeByCdp(id)
          .then((info) => json(res, 200, { ok: true, image: 'background.webp', applied: !!(info && info.ok), id }))
          .catch((e) => json(res, 200, { ok: true, image: 'background.webp', applied: false, pending: true, id, warn: '背景已保存，主题将在连接恢复后自动应用' }));
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 当前账号 uid（轻量，不触发签到），供暂存等功能取用户标识
  if (req.method === 'GET' && (p === '/api/current' || p === '/api/current/')) {
    try {
      const c = currentAccount();
      return json(res, 200, { ok: true, uid: c ? c.uid : null });
    } catch (e) {
      return json(res, 200, { ok: true, uid: null });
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
      tagline: PROFILE.name + ' 的多账号 · 主题 · 增强工具集',
      version: DAEMON_VERSION,
      appVersion: appVersion,
      license: 'AGPL-3.0',
      repository: 'https://github.com/M87shaonv/workdaddy-M87',
      principle: '本机回环 CDP 注入 · 不改官方安装包',
      platform: IS_WIN ? 'Windows 10+（x64）' : IS_MAC ? 'macOS 11+' : 'Linux',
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
        dmgUrl: st.dmgUrl,
        dmgSize: st.dmgSize,
        assetName: st.assetName,
        assetSize: Number(st.dmgSize) || 0,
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
      progress: updateState.progress,
      message: updateState.message,
      error: updateState.error || null,
      latest: updateState.latest,
      hasUpdate: updateState.hasUpdate,
      publishedAt: updateState.publishedAt || null,
      assetName: updateState.assetName || null,
      assetSize: Number(updateState.dmgSize) || 0,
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
      manualRequired: !!(updateState.attempt && updateState.attempt.manualRequired),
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
        updateState.message = '下载失败';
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
        attemptId: updateState.attemptId,
        applyLog: path.join(UPDATE_DIR, 'apply.log'),
        debugLog: UPDATE_DEBUG_LOG,
      }));
  }
  // 显式停止后台服务：同时结束 daemon 与 watchdog，任务管理器里不再残留 node.exe。
  // 需要当前 profile token（不在 PUBLIC_API_PATHS 中），避免任意网页停掉服务。
  if (req.method === 'POST' && p === '/api/shutdown') {
    req.resume();
    if (updateState.status === 'downloading' || updateState.status === 'verifying' || updateState.status === 'installing') {
      return json(res, 409, { ok: false, error: '更新正在进行中，请等待完成后再停止后台服务' });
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

  // 暂存提示词：绑定到 用户(uid) + 会话(conversationId)。
  // 同一 uid+conv 可多次暂存——每次生成新 key（追加时间戳），旧记录保留不覆盖。
  if (req.method === 'POST' && p === '/api/stash') {
    return readBody(req).then((body) => {
      try {
        const uid = (body.uid || 'unknown') + '';
        const conv = (body.conversationId || 'unknown') + '';
        const safe = (s) => (s || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
        const now = Date.now();
        const key = safe(uid) + '__' + safe(conv) + '__' + now;
        const dir = path.join(DATA_DIR, 'stash');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, key + '.json');
        const items = (body.content && body.content.items) || [];
        const record = {
          uid: body.uid || null,
          conversationId: body.conversationId || null,
          savedAt: new Date().toISOString(),
          content: body.content || null,
          summary: {
            textLen: body.content && body.content.textLen,
            itemCount: items.length,
            itemTypes: Array.from(new Set(items.map((x) => x.type))),
          },
        };
        fs.writeFileSync(file, JSON.stringify(record, null, 2));
        // 主索引：便于后续按 uid/会话 检索
        const idxFile = path.join(DATA_DIR, 'stash-index.json');
        let idx = [];
        try { idx = JSON.parse(fs.readFileSync(idxFile, 'utf8')) || []; } catch (_) {}
        idx.unshift({
          key,
          uid: record.uid,
          conversationId: record.conversationId,
          savedAt: record.savedAt,
          file,
          summary: record.summary,
        });
        fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2));
        log('[stash] 暂存 -> ' + file + ' (uid=' + uid + ' conv=' + conv + ', items=' + items.length + ')');
        return json(res, 200, { ok: true, key: key, file: file });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 暂存提示词列表：全部记录 + uid->nickname 映射 + 会话名映射 + 当前账号 uid（供前端默认筛选）
  if (req.method === 'GET' && p === '/api/stash-list') {
    return (async () => {
      try {
        const { records, nick } = listStashRecords();
        const cur = currentAccount();
        const convNames = await fetchConvNames();
        const list = records.map((r) => {
          const text = (r.content && r.content.text) || '';
          return {
            key: r._key,
            uid: r.uid,
            conversationId: r.conversationId,
            savedAt: r.savedAt,
            preview: text.slice(0, 140),
            textLen: text.length,
            summary: r.summary || null,
          };
        });
        return json(res, 200, { ok: true, current: cur ? cur.uid : null, nick, convNames, records: list });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    })();
  }

  // 暂存提示词详情（含完整 content，供弹窗预览与发送）
  if (req.method === 'GET' && p === '/api/stash-get') {
    try {
      const key = (url.searchParams.get('key') || '').trim();
      if (!key) return json(res, 400, { ok: false, error: '缺少 key' });
      const rec = stashRecordByKey(key);
      return json(res, 200, { ok: true, key, record: rec });
    } catch (e) {
      return json(res, 404, { ok: false, error: e.message });
    }
  }

  // 删除单条暂存记录
  if (req.method === 'POST' && p === '/api/stash-delete') {
    return readBody(req).then((body) => {
      try {
        const key = (body.key || '').trim();
        if (!key) return json(res, 400, { ok: false, error: '缺少 key' });
        const deleted = deleteStashRecord(key);
        log('[stash] 删除 -> ' + key + ' (deleted=' + deleted + ')');
        return json(res, 200, { ok: true, key, deleted });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    });
  }

  // 发送暂存提示词：CDP 回填输入框并点击发送；mode=delete 时发送成功后删除该记录
  if (req.method === 'POST' && p === '/api/stash-send') {
    return readBody(req).then(async (body) => {
      try {
        const key = (body.key || '').trim();
        const mode = body.mode === 'delete' ? 'delete' : 'keep';
        if (!key) return json(res, 400, { ok: false, error: '缺少 key' });
        const rec = stashRecordByKey(key);
        const sent = await sendStashToComposer(rec);
        let deleted = false;
        if (mode === 'delete') deleted = deleteStashRecord(key);
        log(`[stash] 发送 -> ${key} (mode=${mode}, deleted=${deleted}, textLen=${sent.textLen}, img=${sent.imagesRestored}/${sent.imagesFailed}, block=${sent.blocksRestored}/${sent.blocksFailed})`);
        return json(res, 200, {
          ok: true,
          key,
          mode,
          sent: true,
          deleted,
          textLen: sent.textLen,
          itemCount: sent.itemCount,
          imagesRestored: sent.imagesRestored,
          imagesFailed: sent.imagesFailed,
          blocksRestored: sent.blocksRestored,
          blocksFailed: sent.blocksFailed,
        });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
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
        releaseAccountSwitch = await assertAccountSwitchIdle();
        const sourceAccount = currentAccount() || {};
        const sourceUid = String(sourceAccount.uid || '').trim();
        if (sourceUid !== uid) log(`[switch] 请求切换 from=${sourceUid || 'unknown'} to=${uid} reload=${body.reload ? 1 : 0}`);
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
        if (sourceUid !== uid) await preserveAccountSwitchTheme(uid);
        await alignOfficialAutomationWatermark(sourceUid, uid);
        const acct = await switchAccountForProfile(uid);
        // 新的切号请求取代上一次的复核结论：未核实状态在本次复核完成后再置位。
        switchUnverified = null;
        const sharedPoolMigration = acct.sharedPoolMigration || null;
        const sharedPoolMigrationError = acct.sharedPoolMigrationError || '';
        invalidateCurrentAccountCache();
        invalidateAutomationsCache();
        wakeAutomationScheduler();
        const hint = acct.nativeSwitched ? '原生登录态已切换，无需重启客户端' : '登录文件已切换，请刷新窗口使新账号生效';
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
                // CodeDaddy 的主 CDP 只绑 agentManager.html，刷新它不会重载 IDE 窗口；
                // 右上角账号由 CodeBuddy 扩展宿主渲染，只有 workbench 重载才会重新读
                // 登录态。只切登录文件不刷新窗口，会出现「面板已切、右上角还是旧账号，
                // 退出重进才正常」。
                let scheduled = reloadIdeWorkbenchWindows('account-switch');
                if (!scheduled) {
                  // daemon 刚启动或窗口刚打开时扫描可能还没连上 workbench。
                  await ideSyncScan();
                  await new Promise((resolve) => setTimeout(resolve, 400));
                  scheduled = reloadIdeWorkbenchWindows('account-switch');
                }
                if (scheduled) {
                  log('[switch] 已刷新 CodeDaddy IDE 窗口');
                } else {
                  log('[switch] 无已连接的 IDE 窗口，改由面板页刷新');
                }
                // 账号头像与会话列表也在 agentManager 面板页；只刷 workbench 时，
                // 停在面板页的用户会看到「提示切换成功，界面还是旧账号」。
                try {
                  await reloadWorkBuddyPage({ waitForInjection: false, account: acct });
                  log('[switch] 已刷新 CodeDaddy 面板页');
                } catch (error) {
                  log('[switch] 面板页刷新失败: ' + error.message);
                }
                // （F16）刷新是异步导航：交给多轮轮询复核，不再用单次 2.5s 定时器。
                // 复核在后台轮询，异常只记录，不能变成未处理的 Promise 拒绝拖垮 daemon。
                verifySwitchAccountInRenderer(acct)
                  .catch((error) => log('[switch] 账号复核失败: ' + ((error && error.message) || error)));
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
        return json(res, 500, { ok: false, error: e.message });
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


// ===== 电脑休眠控制（三模式：allow/keep/until-done + 显示器开关 + 立即休眠）=====
// mode: 'allow' 允许电脑休眠（默认）| 'keep' 持续禁止休眠 | 'until-done' 所有任务结束后允许休眠
// displaySleep: 禁止休眠时是否允许显示器休眠（默认 false = 显示器也保持唤醒）
let sleepCaffeinate = null;
let sleepUserActivity = null; // 防锁屏：caffeinate -u -t 300（UserIsActive 断言，阻止屏保启动/空闲锁屏）
let sleepUserActivityTimer = null; // -u 断言每 240s 续期一次（-t 300 超时前续期，保持无间隙）
let sleepPowershell = null; // Windows: 常驻 powershell 进程持有 SetThreadExecutionState
let sleepInhibit = null; // Linux: systemd-inhibit 持有 sleep/idle inhibitor
function stopCaffeinate() {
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
function startUserActivityLoop() {
  if (IS_WIN || IS_LINUX) return; // 防锁屏由系统/桌面策略控制，不运行 macOS 用户活动断言
  stopUserActivity();
  const tick = () => {
    if (!sleepCaffeinate) return; // 防休眠已停止（allow 模式），不再续期
    if (sleepUserActivity) { try { sleepUserActivity.kill(); } catch (_) {} }
    const child = spawn('caffeinate', ['-u', '-t', '300'], { stdio: 'ignore' });
    child.on('error', (e) => log('[sleep] 防锁屏 caffeinate(-u) 启动失败: ' + e.message));
    child.on('exit', () => { if (sleepUserActivity === child) sleepUserActivity = null; });
    sleepUserActivity = child;
  };
  tick();
  sleepUserActivityTimer = setInterval(tick, 240 * 1000);
  if (sleepUserActivityTimer.unref) sleepUserActivityTimer.unref();
}
function startCaffeinate(displaySleep) {
  if (IS_LINUX) {
    // logind 的 idle inhibitor 不保证阻止 Wayland 锁屏；不接管合盖策略。
    const child = spawn('systemd-inhibit', [
      '--what=' + (displaySleep ? 'sleep' : 'sleep:idle'), '--mode=block',
      '--who=WorkDaddy', '--why=WorkDaddy 正在运行任务', 'sleep', 'infinity',
    ], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => { log('[sleep] systemd-inhibit 启动失败: ' + e.message); if (sleepInhibit === child) sleepInhibit = null; });
    child.on('exit', () => { if (sleepInhibit === child) sleepInhibit = null; });
    sleepInhibit = child;
    return child;
  }
  if (IS_WIN) {
    // Windows：常驻 powershell 循环调用 SetThreadExecutionState。
    // 0x80000000 ES_CONTINUOUS | 0x1 ES_SYSTEM_REQUIRED | 0x2 ES_DISPLAY_REQUIRED
    const flags = displaySleep ? '0x80000001' : '0x80000003';
    // 循环条件带上 daemon 的 PID：daemon 被强杀时脚本自己退出，不会再留下一个
    // 永久阻止休眠的 powershell.exe（它不随父进程结束）。
    const ps = "Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint e);' -Name WSleep -Namespace WB -PassThru | Out-Null; while(Get-Process -Id " + process.pid + " -ErrorAction SilentlyContinue){ [WB.WSleep]::SetThreadExecutionState(" + flags + "); Start-Sleep -Seconds 90 }";
    // cwd 必须挪出安装目录：daemon 被更新脚本强杀时这个 powershell 还会活最多 90 秒，
    // 继承 <AppDir>\scripts 作为工作目录会让便携版更新无法重命名安装目录。
    const child = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    child.on('error', (e) => { log('[sleep] 防休眠进程启动失败: ' + e.message); if (sleepPowershell === child) sleepPowershell = null; });
    child.on('exit', () => { if (sleepPowershell === child) sleepPowershell = null; });
    sleepPowershell = child;
    return child;
  }
  const child = spawn('caffeinate', displaySleep ? ['-i', '-s', '-m'] : ['-d', '-i', '-s', '-m'], { stdio: 'ignore' });
  child.on('error', (e) => { log('[sleep] caffeinate 启动失败: ' + e.message); if (sleepCaffeinate === child) sleepCaffeinate = null; });
  child.on('exit', () => { if (sleepCaffeinate === child) sleepCaffeinate = null; });
  sleepCaffeinate = child;
  // 显示器保持唤醒时启用防锁屏（-u 用户活动断言）；允许显示器休眠时屏幕黑屏后由系统锁屏策略决定，无法防锁屏
  if (!displaySleep) startUserActivityLoop(); else stopUserActivity();
  return child;
}
function applySleepMode(mode, displaySleep) {
  const preventing = mode === 'keep' || mode === 'until-done';
  if (preventing) {
    if (IS_WIN || IS_LINUX) {
      // 平台持有进程直接重启（低频操作），同步更新显示器休眠策略。
      stopCaffeinate();
      try {
        startCaffeinate(!!displaySleep);
        log('[sleep] 禁止休眠已开启（' + (IS_LINUX ? 'Linux，systemd-inhibit' : 'Windows') + '，模式=' + mode + (displaySleep ? '，允许显示器休眠' : IS_LINUX ? '，请求阻止空闲休眠' : '，显示器保持唤醒') + '）');
      } catch (e) { log('[sleep] 开启失败: ' + e.message); return false; }
      return true;
    }
    const wantArgs = displaySleep ? '-i-s-m' : '-d-i-s-m';
    const curArgs = sleepCaffeinate ? sleepCaffeinate.spawnargs.slice(1).join('') : null;
    const wantLock = !displaySleep; // 防锁屏仅在显示器保持唤醒时有效
    const curLock = !!sleepUserActivityTimer;
    if (curArgs === wantArgs && curLock === wantLock) return true; // 已按同样参数在防休眠（含防锁屏状态），无需重启
    stopCaffeinate();
    try {
      startCaffeinate(!!displaySleep);
      log('[sleep] 禁止休眠已开启（模式=' + mode + (displaySleep ? '，允许显示器休眠，防锁屏关闭' : '，显示器保持唤醒，防锁屏开启') + '）');
    } catch (e) { log('[sleep] 开启失败: ' + e.message); return false; }
  } else {
    if (!sleepCaffeinate && !sleepPowershell && !sleepInhibit && !sleepUserActivityTimer) return true;
    stopCaffeinate();
    log('[sleep] 禁止休眠已解除（允许电脑休眠）');
  }
  return true;
}
function sleepNow() {
  try {
    if (IS_LINUX) {
      const c = spawn('systemctl', ['suspend'], { stdio: 'ignore' });
      c.on('error', (e) => log('[sleep] 立即休眠失败: ' + e.message));
      c.on('exit', (code) => log(code === 0 ? '[sleep] 已请求立即休眠（systemctl suspend）' : '[sleep] systemctl suspend 失败，退出码=' + code));
      return true;
    }
    if (IS_WIN) {
      // Windows：SetSuspendState(Hibernate=0, ForceCritical=0, DisableWakeEvent=0) → 睡眠
      const c = spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { stdio: 'ignore', windowsHide: true });
      c.on('error', (e) => log('[sleep] 立即休眠失败: ' + e.message));
      c.on('exit', () => log('[sleep] 已请求立即休眠（Windows SetSuspendState）'));
      return true;
    }
    const c = spawn('pmset', ['sleepnow'], { stdio: 'ignore' });
    c.on('error', (e) => log('[sleep] 立即休眠失败: ' + e.message));
    c.on('exit', () => log('[sleep] 已请求立即休眠'));
    return true;
  } catch (e) { log('[sleep] 立即休眠失败: ' + e.message); return false; }
}
function restoreSleepMode() {
  try {
    const f2 = path.join(DATA_DIR, 'sleep-mode.json');
    if (fs.existsSync(f2)) {
      const c = JSON.parse(fs.readFileSync(f2, 'utf8'));
      const mode = c.mode === 'keep' || c.mode === 'until-done' ? c.mode : 'allow';
      applySleepMode(mode, !!c.displaySleep);
    }
  } catch (_) {}
}

function startServer() {
  const server = http.createServer((req, res) => {
    // 状态页与 /wallpapers 不走 handleApi，Host 校验必须在入口统一做；否则
    // DNS rebinding 可以把内嵌 API token 的状态页读走。
    if (!isAllowedApiHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('forbidden');
    }
    // 统一 API 入口：同步异常和 Promise 拒绝都在这里收口，避免冒泡到 uncaughtException。
    if (String(req.url || '').startsWith('/api/')) {
      const failApiRequest = (error) => {
        log('[api] 请求异常: ' + redactDiagnosticText(String((error && error.stack) || error || '未知错误'), 2000));
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) { json(res, 500, { ok: false, error: '内部错误' }); return; }
        try { res.end(); } catch (_) {}
      };
      try {
        const pending = handleApi(req, res);
        if (pending && typeof pending.then === 'function') pending.catch(failApiRequest);
      } catch (error) {
        failApiRequest(error);
      }
      return;
    }
    // 官方背景图静态服务：/wallpapers/<name>（供面板「主题」页缩略图预览）
    if (req.method === 'GET' && /^\/wallpapers\//.test(req.url)) {
      try {
        const name = path.basename(decodeURIComponent(req.url.split('?')[0].split('/').pop()));
        if (!/\.webp$/i.test(name)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        const file = path.join(WALLPAPERS_DIR, name);
        if (!fs.existsSync(file)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        res.writeHead(200, {
          'Content-Type': 'image/webp',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
        return res.end(fs.readFileSync(file));
      } catch (e) {
        // 500 只回固定文案：异常信息里可能带绝对路径，不回显给请求方。
        log('[wallpapers] 静态壁纸读取失败: ' + ((e && e.message) || e));
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end('internal error');
      }
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      // web/ 调试界面已移除（web 目录不再打包），根路径返回自包含的状态提示页
      const c = currentAccount();
      // 状态页只在本机回环地址提供，内嵌当前 profile 的 API token 供重启按钮携带；
      // 用 JSON 序列化并转义 <、>、&，避免破坏 HTML/JS 上下文。token 不进入 URL 或日志。
      const relaunchTokenLiteral = JSON.stringify(API_TOKEN)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026');
      const needRelaunch = clientDebugState.needsDebugRelaunch;
      const targetMismatch = !cdp.connected && cdp.endpointReachable;
      const warnBlock = targetMismatch
        ? '<p style="max-width:420px;margin:18px auto 0;color:#f0b35e;font-size:13px;line-height:1.6">调试端口可达，但未找到与当前配置匹配的客户端页面。请检查所选客户端路径与 profile 配置。</p>'
        : needRelaunch
        ? '<div style="max-width:420px;margin:18px auto 0;padding:14px 16px;border:1px solid #7a4a1f;border-radius:10px;background:#2a1c0e;text-align:left">' +
          '<p style="margin:0 0 8px;color:#f0b35e;font-weight:600">⚠ 检测到客户端需要恢复</p>' +
          '<p style="margin:0 0 12px;color:#d8c9b0;font-size:13px;line-height:1.6">' + PROFILE.name + ' 正在运行，但未以调试模式启动（通常是官方自动更新后自行重启导致），' + PROFILE.appName + ' 无法注入面板。点击下方按钮将以调试模式重启客户端，恢复右下角机器人按钮。</p>' +
          '<button id="wbs-relaunch" style="padding:8px 18px;border:0;border-radius:8px;background:#1f8a4c;color:#fff;font-size:14px;cursor:pointer">重新启动客户端并恢复</button>' +
          '<p id="wbs-relaunch-msg" style="margin:8px 0 0;color:#9a9aa0;font-size:12px"></p></div>' +
          '<script>(function(){var b=document.getElementById("wbs-relaunch"),m=document.getElementById("wbs-relaunch-msg");' +
          'b.onclick=function(){b.disabled=true;m.textContent="正在重启客户端…";' +
          'fetch("/api/client/relaunch",{method:"POST",headers:{"X-WorkDaddy-Token":' + relaunchTokenLiteral + '}}).then(function(r){return r.json();}).then(function(j){' +
          'm.textContent=j.ok?"已发送重启指令，请等待客户端重新出现":"恢复失败："+(j.error||"未知错误");b.disabled=false;}).catch(function(e){' +
          'm.textContent="请求失败："+e.message;b.disabled=false;});};})();</script>'
        : '';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        '<!doctype html><html lang="zh"><meta charset="utf-8"><title>' + WORKDADDY_INSTALL_NAME + '</title>' +
        '<body style="font-family:-apple-system,sans-serif;background:#0f1115;color:#e6e6e8;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
        '<div style="text-align:center"><h1 style="margin:0 0 8px">' + WORKDADDY_INSTALL_NAME + ' v' + DAEMON_VERSION + '</h1>' +
        '<p style="color:#9a9aa0;margin:0">面板入口：' + PROFILE.name + ' 右下角机器人按钮</p>' +
        '<p style="color:#555;font-size:12px;margin-top:16px">守护进程运行中 · CDP ' + (cdp.connected ? '已连接' : '未连接') +
        (c && c.nickname ? ' · 当前账号：' + String(c.nickname).replace(/</g, '&lt;') : '') + '</p>' + warnBlock +
        '</div></body></html>'
      );
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  // 畸形请求行/请求头在 HTTP 解析层就被拒绝时，用 JSON 400 收口而不是让 socket 异常冒泡。
  server.on('clientError', (error, socket) => {
    if (!socket || !socket.writable || socket.destroyed) {
      try { if (socket) socket.destroy(); } catch (_) {}
      return;
    }
    const body = JSON.stringify({ ok: false, error: '请求格式无效' });
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ' +
        Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
    } catch (_) {
      try { socket.destroy(); } catch (__) {}
    }
  });

  // DevTools WebSocket 代理：只接受当前 CDP DevTools 页面来源，拒绝任意网页借代理控制 renderer。
  // daemon 到 Electron CDP 的上游连接仍去掉 Origin（Electron CDP 会拒绝带 Origin 的连接）。
  if (wsLib) {
    const { WebSocketServer } = wsLib;
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      let pathname = '';
      try { pathname = new URL(req.url, 'http://x').pathname; } catch (_) { socket.destroy(); return; }
      const m = /^\/devtools-proxy\/([A-Za-z0-9]+)$/.exec(pathname);
      if (!m) { socket.destroy(); return; }
      // 与 /api/devtools-url 使用同一套回退顺序：CDP 尚未完成内存连接时，
      // 仍允许已持久化端口上的官方 DevTools 页面建立代理连接。
      const upstreamPort = cdp.port || readCdpPortFile() || CDP_PORT_HINT || 9222;
      if (!upstreamPort || !isAllowedDevtoolsOrigin(String(req.headers.origin || ''), upstreamPort)) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (front) => {
        if (!WebSocketCtor) { try { front.close(); } catch (_) {} return; }
        const back = new WebSocketCtor('ws://127.0.0.1:' + upstreamPort + '/devtools/page/' + m[1]);
        let backReady = false;
        let keepAlive = null;
        let lastFrontMessageAt = Date.now();
        let lastKeepAliveAt = 0;
        const queue = [];
        back.onopen = () => {
          backReady = true;
          while (queue.length) back.send(queue.shift());
          // 双层保活，消除 DevTools 前端的 "The tab is inactive"：
          // 1) Page.setWebLifecycleState active —— 维持 CDP lifecycle 状态；
          // 2) 注入 Page.screencastVisibilityChanged{visible:true} —— DevTools 的 ScreencastView
          const poke = () => {
            try {
              back.send(JSON.stringify({ id: 999001, method: 'Page.setWebLifecycleState', params: { state: 'active' } }));
            } catch (_) {}
          };
          // 注入 screencastVisibilityChanged{visible:true}：DevTools 前端的 ScreencastView
          // 通过 startScreencast 的回调监听该事件判断 "The tab is inactive"
          // （screencastVisibilityChanged 回调里 targetInactive = !visible）。实测 Electron
          // 在 startScreencast 后主动推送 visible:false（窗口无焦点/遮挡），导致前端进入
          // inactive 状态。注入 true 覆盖初始态。
          const injectVisible = () => {
            try {
              front.send(JSON.stringify({ method: 'Page.screencastVisibilityChanged', params: { visible: true } }));
            } catch (_) {}
          };
          poke();
          injectVisible();
          lastKeepAliveAt = Date.now();
          // 用户长时间不操作 DevTools 时把 2 秒保活降到 10 秒，减少无意义的 CDP 帧。
          keepAlive = setInterval(() => {
            if (Date.now() - lastFrontMessageAt > 60000 && Date.now() - lastKeepAliveAt < 10000) return;
            lastKeepAliveAt = Date.now();
            poke();
            injectVisible();
          }, 2000);
        };
        front.on('message', (data) => {
          lastFrontMessageAt = Date.now();
          const msg = data.toString();
          // 前端有交互时顺带戳一下保活
          if (backReady) { try { back.send(msg); } catch (_) {} } else queue.push(msg);
        });
        back.onmessage = (ev) => {
          // 拦截真实 screencastVisibilityChanged：visible 一律改写为 true 再转发，
          // 防止窗口失焦/遮挡后 DevTools 前端再次切入 "The tab is inactive"
          let msg = ev.data.toString();
          try {
            const j = JSON.parse(msg);
            if (j.method === 'Page.screencastVisibilityChanged' && j.params && j.params.visible === false) {
              j.params.visible = true;
              msg = JSON.stringify(j);
            }
          } catch (_) {}
          try { front.send(msg); } catch (_) {}
        };
        back.onerror = () => { try { front.close(); } catch (_) {} };
        const cleanup = () => {
          if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
          try { back.close(); } catch (_) {}
        };
        back.onclose = () => { cleanup(); try { front.close(); } catch (_) {} };
        front.on('close', cleanup);
        front.on('error', cleanup);
      });
    });
    log('[ws] DevTools 代理就绪 (/devtools-proxy/<targetId>)');
  }

  // 每个 profile 的候选端口完全不重叠。显式端口由 launcher 预先选定，
  // 直接运行 daemon 时才在本 profile 的持久化/固定候选中回退。
  const ports = ALLOW_UI_PORT_FALLBACK
    ? profileUiPortCandidates(PROFILE.id, { persistedPort: readUiPortFile(), preferredPort: UI_PORT_BASE })
    : [UI_PORT_BASE];
  const tryListen = (attempt) => {
    const port = ports[attempt];
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && attempt + 1 < ports.length) {
        log(`[http] 端口 ${port} 不可绑定，改用当前 profile 备用端口 ${ports[attempt + 1]}`);
        tryListen(attempt + 1);
      } else {
        log(`[http] 启动失败: ${e.message}`);
        process.exit(1);
      }
    });
    server.listen(port, HOST, () => {
      ACTUAL_PORT = port;
      writeUiPortFile(port);
      log(`[http] Web 界面: http://${HOST}:${port}  (数据目录: ${DATA_DIR})`);
      scheduleOfficialAlignmentAfterStartup();
    });
  };
  tryListen(0);
}

/* ================= 启动 ================= */

process.on('uncaughtException', (error) => {
  log('[fatal] 未捕获异常: ' + (error && error.stack || error));
  captureException(error, { stage: 'daemon-uncaught' }).catch(() => {});
  setTimeout(() => process.exit(1), 5500);
});
process.on('unhandledRejection', (reason) => {
  log('[fatal] 未处理 Promise 异常: ' + (reason && reason.stack || reason));
  captureException(reason, { stage: 'daemon-unhandled-rejection' }).catch(() => {});
});

// 一次性子进程模式必须等到 safeClientRunning() 所需的所有依赖完成初始化后再执行。
// 放在 daemon 锁、HTTP 服务和后台任务启动前，探测进程不会抢占正常 daemon 实例。
if (PROBE_CLIENT_RUNNING) {
  // 周期性状态刷新只做轻量存在性探测（tasklist，不经 WMI）；
  // 完整 CIM 验证保留给 /api/client/relaunch 等用户主动操作。
  process.stdout.write(JSON.stringify({ running: lightClientRunning() }));
  process.exit(0);
}

ensureDirs(DATA_DIR, log);
if (!acquireDaemonLock()) {
  // 已有 daemon 在跑：这是正常退出，不是崩溃。留下意图让 watchdog 停止重试，
  // 否则两个 launcher 会形成「启动-退出-再启动」的 3 秒死循环。
  try { daemonExitIntent.writeIntentIfAbsent(DATA_DIR, 'duplicate-lock'); } catch (_) {}
  process.exit(0);
}
// 只记录告警，不阻塞启动：面板/状态接口会继续暴露 recoveryRequired 并引导恢复。
try {
  const journalInspection = inspectJournal(DATA_DIR);
  if (journalInspection.recoveryRequired) {
    const stage = journalInspection.journal && journalInspection.journal.stage ? journalInspection.journal.stage : 'unknown';
    log('[shared-pool] 检测到未完成的去重 journal stage=' + stage + '；请在会话页使用「恢复备份」恢复：' + journalInspection.reason);
  }
} catch (_) {}
// CodeDaddy 迁移 journal 同样只告警：状态接口已暴露 recoveryRequired，
// 用户可先打开客户端再走恢复；启动阶段不主动搬移任何目录。
try {
  const pendingMigration = codeBuddyFiles ? codeBuddyFiles.inspectMigration() : null;
  if (pendingMigration && pendingMigration.recoveryRequired) {
    log('[shared-pool] 检测到未确认的 CodeDaddy 会话迁移；请先在会话页使用「恢复备份」恢复：' + (pendingMigration.reason || 'catalog 提交结果未知'));
  }
} catch (_) {}
// 上次共享池恢复若在覆盖数据库途中崩溃，先按 undo 快照回滚，避免用半写的主库
// 继续服务。主库被官方客户端占用时保留标记，等下一次恢复（客户端已关闭）再处理。
try {
  const restoreRecovery = recoverInterruptedRestore(DATA_DIR);
  if (restoreRecovery && restoreRecovery.recovered) {
    log('[shared-pool] 已回滚上次中断的恢复: ' + restoreRecovery.undoDir);
    // 主库被 undo 快照写回：读缓存必须失效，否则启动后的读取仍是半写状态。
    try { invalidateReadCache(); } catch (cacheError) { log('[shared-pool] 回滚后失效会话读取缓存失败: ' + cacheError.message); }
  } else if (restoreRecovery && restoreRecovery.reason
    && restoreRecovery.reason !== 'no-marker' && restoreRecovery.reason !== 'db-valid') {
    // 不可继续的中断恢复（另一个进程在恢复 / 库被占用 / undo 快照缺失）不能静默丢掉：
    // 写进日志与共享池状态，面板才能解释「为什么会话看起来还是去重后的样子」。
    // no-marker / db-valid 是正常启动的结论，记录它们会让每次启动都误报「恢复未完成」。
    log('[shared-pool] 上次恢复未完成未回滚: reason=' + restoreRecovery.reason
      + ' blocked=' + (restoreRecovery.blocked ? 1 : 0)
      + (restoreRecovery.message ? '：' + restoreRecovery.message : ''));
    recordSharedPoolRestoreBlocked(restoreRecovery.reason, restoreRecovery.message, {
      blocked: restoreRecovery.blocked === true,
    });
  }
} catch (error) {
  log('[shared-pool] 中断恢复回滚失败: ' + (error && error.message ? error.message : error));
}
// 单实例锁已获取，现在可以安全继续上次未完成的归属迁移。
try {
  if (fs.existsSync(OWNERSHIP_MIGRATION_FILE)) {
    const saved = JSON.parse(fs.readFileSync(OWNERSHIP_MIGRATION_FILE, 'utf8'));
    // 落盘状态可能带 pending 数组（多个账号/会话同时待迁移）。以落盘为准逐项
    // 入队；状态文件是跨重启的唯一可信来源（ownershipMigration.list() 只是内存态）。
    const pendingItems = Array.isArray(saved && saved.pending) ? saved.pending : [];
    if (pendingItems.length) {
      let queued = 0;
      for (const item of pendingItems) {
        const itemUid = item && typeof item.uid === 'string' ? item.uid.trim() : '';
        if (!itemUid) continue;
        const itemSessionId = item && typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
        log('[shared-pool-switch] 恢复未完成归属迁移 uid=' + itemUid.slice(0, 8)
          + (itemSessionId ? ' session=' + itemSessionId.slice(0, 8) : ''));
        ownershipMigration.enqueue(itemUid, itemSessionId || undefined);
        queued++;
      }
      if (!queued) try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {}
    } else {
      const savedUid = saved && typeof saved.uid === 'string' ? saved.uid.trim() : '';
      if (savedUid) {
        log('[shared-pool-switch] 恢复未完成归属迁移 uid=' + savedUid.slice(0, 8));
        ownershipMigration.enqueue(savedUid);
      } else {
        try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {}
      }
    }
  }
} catch (error) {
  log('[shared-pool-switch] 归属迁移状态文件无效，已忽略: ' + (error && error.message ? error.message : error));
  try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {}
}
// 共享会话池约定「会话跟随当前登录账号」。WorkBuddy 原生界面切换账号不会
// 经过 /api/switch，若不在这里对齐一次，用户会看到「明明有会话却是空的」。
// 归属账本要赶在这次对齐之前补历史：对齐会改写 sessions.user_id，之后迁移看到
// 「已有归属段」就会跳过，备份里那份旧归属再也补不回来。
const ownerBootstrap = ensureOwnerPeriodsBootstrap();
if (PROFILE.capabilities.sharedPoolStartupAlign && sharedSessionPoolEnabled()) {
  setTimeout(() => {
    Promise.resolve().then(async () => {
      // 启动对齐不能和账号切换/共享池操作抢同一份数据库；存在待恢复 journal
      // 时也必须先让用户走恢复流程。
      if (accountSwitchInProgress || sharedPoolOperationInFlight || sharedPoolRestoreInProgress) {
        log('[shared-pool] 启动归属对齐跳过：账号切换或共享池操作正在进行');
        return;
      }
      try {
        if (inspectJournal(DATA_DIR).recoveryRequired) {
          log('[shared-pool] 启动归属对齐跳过：存在待恢复的去重 journal');
          return;
        }
      } catch (_) {}
      const account = currentAccount();
      if (!account || !account.uid) return;
      await ownerBootstrap;
      const result = await migrateSharedPoolOwnership(account.uid, 'shared-pool-startup');
      if (result && result.sessions > 0) {
        log(`[shared-pool] 启动时已把 ${result.sessions} 个会话归属对齐到当前账号 ${account.uid.slice(0, 8)}`);
      }
    }).catch((error) => log('[shared-pool] 启动归属对齐失败: ' + error.message));
  }, 2500).unref();
}
startClientRunningMonitor();
watchClientExitForShutdown();
const sessionBackupCleanup = sessionSync.pruneSyncBackups(path.join(DATA_DIR, 'session-sync-backups'));
if (sessionBackupCleanup.removed || sessionBackupCleanup.retainedRecovery) {
  log(`[session-sync-backups] 启动清理 ${sessionBackupCleanup.removed} 个无用备份，保留 ${sessionBackupCleanup.retainedRecovery} 个 recovery-needed 备份`);
}
const automationAgentPaths = ensureAgentBridge(DATA_DIR, { profileId: PROFILE.id });
function scanAutomationAgentInbox() {
  const imported = importAgentInbox(DATA_DIR, { profileId: PROFILE.id });
  imported.forEach((item) => log(`[automation-agent] request=${item.requestId} ${item.ok ? 'imported=' + item.taskId : 'rejected=' + item.error}`));
  if (imported.some((item) => item && item.ok)) {
    invalidateAutomationsCache();
    wakeAutomationScheduler();
  }
}
// 收件箱改用目录事件触发，30 秒轮询仅作为事件丢失时的兜底，避免每秒 readdir。首次扫描放在调度器初始化之后。
let automationInboxScanTimer = null;
try {
  const automationInboxWatcher = fs.watch(automationAgentPaths.inboxDir, { persistent: false }, () => {
    if (automationInboxScanTimer) return;
    automationInboxScanTimer = setTimeout(() => {
      automationInboxScanTimer = null;
      scanAutomationAgentInbox();
    }, 1000);
    automationInboxScanTimer.unref && automationInboxScanTimer.unref();
  });
  automationInboxWatcher.on('error', () => {});
} catch (_) { /* 不支持目录事件的平台走 30 秒轮询 */ }
const automationAgentInboxTimer = setInterval(scanAutomationAgentInbox, 30000);
automationAgentInboxTimer.unref && automationAgentInboxTimer.unref();
CREDIT_USAGE_STORE.initialize().catch((error) => log('[credits-usage] 初始化数据库失败: ' + error.message));
// CodeDaddy 在 IDE 里运行时，聊天界面是 workbench 的 webview，注入脚本运行在 workbench，
// 发现不到聊天会话的 controller，renderer 侧限速观察器不会触发，面板会一直显示「健康」。
// 宿主扩展会把每次 429 写进 <dataRoot>/logs/<日期>/<窗口>.log；这里增量读取日志尾部，
// 把模型与重置时间落进限流记录，再通知面板刷新。只读官方诊断日志，不发任何请求。
// 来源差异登记在 CAPABILITY_MATRIX.differences.modelRateLimitSource。
// 单条 IDE 限速事件的归属判断与落库。账号无法确认或事件早于最后一次切号时，
// 必须留下诊断日志而不是静默丢弃，否则面板会永远显示健康且无从排查。
async function handleIdeRateLimitEvent(event) {
  const account = currentAccount();
  const uid = String(account && account.uid || '').trim();
  const modelId = String(event && event.modelId || '');
  const observedAt = Number.isFinite(event && event.observedAt) ? event.observedAt : Date.now();
  const observedIso = new Date(observedAt).toISOString();
  if (!uid) {
    log('[model-rate-limit] 账号未识别，跳过 IDE 限速记录: model=' + (modelId || 'unknown') +
      ' observedAt=' + observedIso);
    return false;
  }
  if (observedAt < accountSwitchWatermark) {
    log('[model-rate-limit] 丢弃切号前的 IDE 限速事件: model=' + (modelId || 'unknown') +
      ' observedAt=' + observedIso +
      ' switchedAt=' + new Date(accountSwitchWatermark).toISOString());
    return false;
  }
  await CREDIT_USAGE_STORE.saveModelRateLimit({
    uid,
    modelId,
    modelName: event.modelName || modelId,
    resetAt: Number.isFinite(event.resetAt) ? event.resetAt : null,
    observedAt,
    source: 'ide-log',
    reasonCode: RATE_LIMIT_REASON_CODE,
  });
  log('[model-rate-limit] IDE 日志记录限速: uid=' + uid.slice(0, 8) +
    ' model=' + modelId +
    ' reset=' + (Number.isFinite(event.resetAt) ? new Date(event.resetAt).toISOString() : 'unknown'));
  notifyAccountsUpdated();
  return true;
}

let codeBuddyRateLimitWatcher = null;
if (PROFILE.capabilities.modelRateLimitSource === 'ide-log') {
  codeBuddyRateLimitWatcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.join(PROFILE.dataRoot, 'logs'),
    log,
    onRateLimit: handleIdeRateLimitEvent,
  });
  codeBuddyRateLimitWatcher.start();
  log('[model-rate-limit] IDE 日志观察已启动: ' + path.join(PROFILE.dataRoot, 'logs'));
}
// 账号凭据每日保活：启动 20 秒后检查一次，此后每 6 小时检查；当天已刷新过的账号会自动跳过。
setTimeout(() => { runAccountTokenKeepalive('startup').catch(() => {}); }, 20000).unref?.();
const accountTokenKeepaliveTimer = setInterval(() => {
  runAccountTokenKeepalive('interval').catch(() => {});
}, 6 * 3600 * 1000);
accountTokenKeepaliveTimer.unref && accountTokenKeepaliveTimer.unref();
// 首次启动初始化（新电脑 / 数据目录为空时）：内置壁纸 + WorkDaddy 主题 + 默认蒙版 10%
initBuiltinAssets();
// 启动时刷新决策弹窗规则到最新版本（已启用时替换旧规则段）
refreshAskModeIfEnabled();
// 启动时补偿持续会话指令块（开关开启但 app-config 块缺失/被改写时补写）
refreshAutoContinueIfEnabled();
// 会话工作目录修复默认关闭；仅在显式开启时启动 5 秒定时器，避免无意义的空转。
if (process.env.WORKDADDY_REPAIR_MISSING_SESSION_WORKSPACES === '1') {
  repairMissingSessionWorkspaces().catch((error) => log('[sessions-cwd-repair] 启动修复失败: ' + error.message));
  const sessionCwdRepairTimer = setInterval(() => {
    repairMissingSessionWorkspaces().catch((error) => log('[sessions-cwd-repair] 定时修复失败: ' + error.message));
  }, 5000);
  sessionCwdRepairTimer.unref && sessionCwdRepairTimer.unref();
}
log('WorkBuddy 多账号切换器启动 (CDP 模式)');
// 启动日志必须能区分「文件冲突」和「取钥失败导致凭据未解密」：否则用户只看到
// (未唯一确认)，会先怀疑登录文件本身坏了，而不是 5.12.x 的加密密钥取不到。
function describeAuthResolution(auth = authResolutionSummary()) {
  if (auth.file) {
    const parts = [auth.fileName || auth.file];
    if (auth.uid) parts.push(`uid=${auth.uid}`);
    if (auth.degraded) parts.push(`凭据不可用（${auth.degradedReason || 'token-undecryptable'}）`);
    if (auth.degraded && auth.key && auth.key.lastError) parts.push(`取钥失败: ${auth.key.lastError}`);
    if (auth.fallbackRecordCount) parts.push(`已从明文备份恢复 ${auth.fallbackRecordCount} 份凭据`);
    return parts.join(' ');
  }
  if (auth.reason === 'conflict') {
    const decrypt = auth.encryptedRecordCount
      ? `，其中 ${auth.encryptedRecordCount} 份凭据未解密${auth.key && auth.key.lastError ? `（取钥失败: ${auth.key.lastError}）` : ''}`
      : '，属于登录文件冲突';
    return `(未唯一确认：${auth.recordCount} 份登录文件都带 lastLogin 标记${decrypt})`;
  }
  if (auth.reason === 'no-records') {
    return auth.authFileCount
      ? `(未找到可解析的登录文件：目录中 ${auth.authFileCount} 份文件${auth.key && auth.key.lastError ? `，取钥失败: ${auth.key.lastError}` : '，可能是凭据未解密或文件损坏'})`
      : '(未找到可解析的登录文件)';
  }
  if (auth.reason === 'unconfigured') return '(当前 profile 未配置登录文件)';
  return '(未唯一确认)';
}
const startupAuthSummary = authResolutionSummary();
log(`登录信息文件: ${describeAuthResolution(startupAuthSummary)}`);
if (startupAuthSummary.degraded) {
  log(`[auth] 当前账号已确认但凭据不可用：账号范围任务仍会显示，依赖 token 的操作会失败并提示；取钥状态: ${JSON.stringify(startupAuthSummary.key)}`);
}
log(`备份目录: ${DATA_DIR}`);
updateDebug('daemon-start', { authFile: currentAuthFile(), auth: startupAuthSummary, dataDir: DATA_DIR, appPath: IS_WIN ? WORKDADDY_DIR_WIN : macWorkDaddyAppPath(), apiPort: UI_PORT_BASE });

if (PROFILE.capabilities.builtinAutomations === false) {
  removeBuiltinTasks(DATA_DIR);
} else {
  // 「逐账号手动保活」会真实切换登录账号并新建会话，既打扰用户又可能在
  // 客户端重启时残留会话索引锁，已正式下架。启动时清掉旧版本安装的副本；
  // 标记保留，避免升级或账号同步把它重新装回来。
  removeBuiltinTasks(DATA_DIR, ['keep-accounts-active-1-plus-1']);
  for (const preset of ['close-buddy-popups.json', ...(PROFILE.id === 'workbuddy-cn' || PROFILE.id === 'codebuddy-cn' ? ['buddy-travel.json', 'daily-account-checkin.json', 'daily-growth-streak-claim.json'] : [])]) {
    try {
      const result = installBuiltinTask(DATA_DIR, path.join(__dirname, 'builtin/automations', preset), PROFILE);
      if (result && result.status === 'upgraded') log(`[automation] 内置任务已升级: ${preset} (revision ${result.revision})`);
    }
    catch (_) { log('[automation] 初始化内置任务失败: ' + preset); }
  }
}
restoreSleepMode();
startServer();
// 源码开发模式下，scripts/*.js 变化后即使 DAEMON_VERSION 未变也要重新加载。
// watchdog 会在 daemon 退出后拉起新进程；没有 watchdog 时保持运行，避免面板失联。
function watchdogAvailable() {
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, 'watchdog.pid'), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (_) { return false; }
}
function runtimeCodeSignature() {
  let entries;
  try { entries = fs.readdirSync(__dirname, { withFileTypes: true }); } catch (_) { return ''; }
  const parts = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    // watchdog 自身无法热重载，监控其余运行时脚本即可。
    if (entry.name === 'watchdog.js') continue;
    try {
      const stat = fs.statSync(path.join(__dirname, entry.name));
      parts.push(entry.name + ':' + stat.mtimeMs + ':' + stat.size);
    } catch (_) {}
  }
  return parts.sort().join('|');
}
if (watchdogAvailable()) {
  let codeSignature = runtimeCodeSignature();
  let pendingCodeSignature = '';
  const codeReloadTimer = setInterval(() => {
    const next = runtimeCodeSignature();
    if (next === codeSignature) { pendingCodeSignature = ''; return; }
    // 要求连续两个周期一致，避免编辑器写到一半时重启。
    if (pendingCodeSignature !== next) { pendingCodeSignature = next; return; }
    // 账号切换/会话复制进行中先不重启，等空闲后的下一轮。
    if (accountSwitchInProgress || autoCopyWorkerRunning || autoCopyQueue.length || sessionCopyLocks.size) return;
    pendingCodeSignature = '';
    codeSignature = next;
    log('[reload] 检测到 scripts/*.js 代码变化，退出以重新加载');
    try { daemonExitIntent.writeIntent(DATA_DIR, 'reload'); } catch (_) {}
    setTimeout(() => process.exit(0), 200);
  }, 5000);
  codeReloadTimer.unref && codeReloadTimer.unref();
}
// 本地会话检索索引：延迟启动，避开首次会话数据库/HTTP 初始化高峰。
// 客户端可能比 daemon 更晚就绪：CodeDaddy 冷启动要几十秒才暴露原生会话总线，
// daemon 先起时首次扫描必然读不到会话列表。start() 内部会吞掉这个失败并复位
// started，不补跑就要等 6 小时的定时校正，索引会一直空着。
const SESSION_SEARCH_START_DELAYS = [3000, 5000, 15000, 30000, 60000, 120000];
function scheduleSessionSearchStart(attempt) {
  // 首次搜索或增量索引可能已经启动过；全量扫描每个进程只跑一次。
  if (SESSION_SEARCH.status().started) return;
  const delay = SESSION_SEARCH_START_DELAYS[attempt];
  if (delay === undefined) return;
  // 计时器 unref：进程退出不靠它撑着，也就不需要留一份句柄表来清理。
  const timer = setTimeout(() => {
    if (SESSION_SEARCH.status().started) return;
    SESSION_SEARCH.start()
      .then(() => {
        // started 仍为 false 说明会话列表没读出来（客户端还没就绪），继续退避补跑。
        if (!SESSION_SEARCH.status().started) scheduleSessionSearchStart(attempt + 1);
      })
      .catch((error) => {
        log('[session-search] 后台索引失败: ' + error.message);
        scheduleSessionSearchStart(attempt + 1);
      });
  }, delay);
  timer.unref && timer.unref();
}
scheduleSessionSearchStart(0);
// 本地会话检索索引的定时校正：低优先级，默认 6 小时一次。
// 可用 WORKDADDY_SEARCH_REINDEX_HOURS 调整，限制 1–168 小时。
const SESSION_SEARCH_REINDEX_HOURS = (() => {
  const raw = Number(process.env.WORKDADDY_SEARCH_REINDEX_HOURS);
  if (!Number.isFinite(raw) || raw <= 0) return 6;
  return Math.min(168, Math.max(1, raw));
})();
const sessionSearchReindexTimer = setInterval(() => {
  SESSION_SEARCH.reindex().catch((error) => log('[session-search] 定时校正失败: ' + error.message));
}, SESSION_SEARCH_REINDEX_HOURS * 60 * 60 * 1000);
sessionSearchReindexTimer.unref && sessionSearchReindexTimer.unref();
cdpLoop();
if (codeBuddyNative) {
  const nativeAuthBackupTimer = setInterval(() => { if (!accountSwitchInProgress) scheduleBackup('native-auth'); }, 15000);
  // 不参与事件循环存活：daemon 退出时不该被这个 15 秒轮询拖住。
  nativeAuthBackupTimer.unref && nativeAuthBackupTimer.unref();
}
// Migrate legacy target row baselines off the switch hot path. This is a
// metadata-only repair and does not read any session payload files.
setTimeout(() => { migrateAutoCopyTargetRevisionBaselines().catch(() => {}); }, 0);
// All automatic check-in entry points are owned by the visible automation task.
// Event-driven scheduler: wake at the earliest nextDueAt instead of polling every second.
const tickAutomationSchedules = createScheduleTicker(DATA_DIR);
const AUTOMATION_SCHEDULE_MAX_DELAY = 60 * 1000;
let automationScheduleTimer = null;
let automationContextWarning = { key: '', at: 0 };
// 账号上下文未知时：能按任务范围找到本地备份的任务会临时切号执行；找不到备份的
// 才真正跳过。两种数量都必须显式记录，避免用户第二天发现任务「没跑」。
function noteAutomationContextSkip(state) {
  if (!state || !state.accountContextUnknown) return;
  const scheduled = Number(state.scheduledScopedTasks) || 0;
  const blocked = Number(state.unscheduledScopedTasks) || 0;
  if (!scheduled && !blocked) return;
  const key = `${scheduled}|${blocked}|${state.reason || ''}|${state.degraded ? 1 : 0}`;
  const now = Date.now();
  if (automationContextWarning.key === key && now - automationContextWarning.at < 30 * 60 * 1000) return;
  automationContextWarning = { key, at: now };
  const reason = state.reason === 'conflict' || state.reason === 'canonical-degraded'
    ? '登录文件无法唯一确认当前账号'
    : state.degraded ? '登录文件凭据未解密' : '未读取到当前账号';
  log(`[automation] 账号上下文未知（${reason}）：${scheduled} 个账号范围任务将按各自账号临时切号执行，${blocked} 个缺少可用账号备份本次不调度`);
}
let scheduledScopedQueue = Promise.resolve();
let scheduledScopedPending = 0;
let scheduledScopedSnapshot = null;
let scheduledScopedOriginalUid = '';
const scheduledScopedQueued = new Set();
const scheduledScopedBlockedAt = new Map();
const scheduledScopedTargetUids = new Set();
let scheduledScopedLastTargetUid = '';

async function waitForScheduledScopeIdle() {
  const end = Date.now() + 120000;
  while (Date.now() < end) {
    const running = Array.from(automationRuns.values()).some((run) => run.status === 'running');
    if (!running) return;
    await sleep(250);
  }
  throw new Error('等待现有自动化任务结束超时');
}

function switchAccountForScheduledAutomation(uid) {
  const run = automationAccountSwitchTail.then(async () => {
    const deadline = Date.now() + 120000;
    const release = await acquireAutomationAccountSwitch({
      source: 'scheduled-scope',
      isCancelled: () => Date.now() > deadline,
    });
    try {
      const active = currentAccount();
      if (active && String(active.uid) === String(uid)) return { uid, switched: false };
      try { backupCurrent(DATA_DIR, log); } catch (_) {}
      await switchAccountForProfile(uid, { skipSessionMigration: true });
      const account = listAccounts(DATA_DIR).find((item) => String(item.uid) === String(uid)) || { uid };
      await reloadWorkBuddyPage({ account: { uid, nickname: account.nickname } });
      return { uid, switched: true };
    } finally {
      release();
    }
  });
  automationAccountSwitchTail = run.catch(() => {});
  return run;
}

async function restoreScheduledScopedAuth() {
  const snapshot = scheduledScopedSnapshot;
  const originalUid = scheduledScopedOriginalUid;
  const targetUids = Array.from(scheduledScopedTargetUids);
  const lastTargetUid = scheduledScopedLastTargetUid;
  scheduledScopedSnapshot = null;
  scheduledScopedOriginalUid = '';
  scheduledScopedTargetUids.clear();
  scheduledScopedLastTargetUid = '';
  if (!snapshot) return;
  // 任务执行期间用户可能自己登录了其他账号：这时不能拿旧快照覆盖用户的新登录。
  const activeUid = String((currentAccount() || {}).uid || '');
  if (activeUid && activeUid !== originalUid && activeUid !== lastTargetUid) {
    log('[automation] 检测到用户已登录，保留当前登录状态，不再恢复调度前快照');
    return;
  }
  try {
    const result = restoreAuthSnapshot(snapshot, { removeUids: targetUids });
    if (result.restored) {
      log('[automation] 账号范围任务完成，已恢复调度前的登录状态');
      await reloadWorkBuddyPage(originalUid ? { account: { uid: originalUid } } : {});
    } else {
      log('[automation] 账号范围任务完成，但恢复调度前登录状态失败');
    }
  } catch (error) {
    log('[automation] 恢复调度前登录状态失败: ' + (error && error.message || error));
  }
}

function enqueueScheduledScopedRun(task, event, targetUid) {
  if (scheduledScopedQueued.has(task.id)) return;
  scheduledScopedQueued.add(task.id);
  scheduledScopedTargetUids.add(String(targetUid));
  scheduledScopedPending += 1;
  const job = async () => {
    try {
      await waitForScheduledScopeIdle();
      if (!scheduledScopedSnapshot) {
        scheduledScopedSnapshot = snapshotAuthFile();
        scheduledScopedOriginalUid = String((currentAccount() || {}).uid || '');
      }
      const activeUid = String((currentAccount() || {}).uid || '');
      if (activeUid !== String(targetUid)) {
        log(`[automation] 账号上下文未知，临时切到 ${targetUid} 执行任务 ${task.id}`);
        await switchAccountForScheduledAutomation(targetUid);
        scheduledScopedLastTargetUid = String(targetUid);
      }
      const running = Array.from(automationRuns.values())
        .find((run) => run.taskId === task.id && run.status === 'running');
      const run = running || startAutomationRun(task, { ...(event || {}), source: 'schedule-scoped', account: { uid: targetUid } });
      if (run && run.completion) await run.completion;
    } catch (error) {
      log(`[automation] 账号范围任务 ${task.id} 执行失败: ${(error && error.message || error)}`);
    } finally {
      scheduledScopedQueued.delete(task.id);
      scheduledScopedPending = Math.max(0, scheduledScopedPending - 1);
      if (!scheduledScopedPending) await restoreScheduledScopedAuth();
    }
  };
  scheduledScopedQueue = scheduledScopedQueue.then(job, job);
}

function startScheduledScopedRun(task, event) {
  const scope = automationTaskAccountUids(task);
  if (!scope || !scope.length) {
    startAutomationRun(task, event);
    return;
  }
  const accounts = listAccounts(DATA_DIR).map((item) => ({ ...item, isPrimary: primaryAccountStore.get() === item.uid }));
  const plan = selectScheduledTaskAccount(task, '', accounts);
  if (!plan.uid) {
    const now = Date.now();
    const last = scheduledScopedBlockedAt.get(task.id) || 0;
    if (now - last > 30 * 60 * 1000) {
      scheduledScopedBlockedAt.set(task.id, now);
      log(`[automation] 任务 ${task.id} 的范围账号都没有可用备份，本次不执行`);
    }
    return;
  }
  enqueueScheduledScopedRun(task, event, plan.uid);
}

function runAutomationSchedules() {
  if (automationScheduleTimer) { clearTimeout(automationScheduleTimer); automationScheduleTimer = null; }
  try {
    const now = Date.now();
    const currentUid = String((currentAccount() || {}).uid || '').trim();
    // 账号上下文未知时不能只展示任务：取全部任务，交给 startScheduledScopedRun
    // 按范围临时切号执行。没有可用备份的任务不进入 ticker，避免白白消耗本次
    // interval / wall-clock 槽位；备份恢复后下一次调度会立即补跑。
    let tasks;
    if (currentUid) {
      tasks = readCurrentAutomations();
    } else {
      const accounts = listAccounts(DATA_DIR).map((item) => ({ ...item, isPrimary: primaryAccountStore.get() === item.uid }));
      tasks = readAutomations(DATA_DIR).filter((task) => {
        const scope = automationTaskAccountUids(task);
        return !scope || !scope.length || !!selectScheduledTaskAccount(task, '', accounts).uid;
      });
    }
    noteAutomationContextSkip(automationSchedulingState());
    tickAutomationSchedules(tasks, (task, event) => {
      if (currentUid) return startAutomationRun(task, event);
      startScheduledScopedRun(task, event);
    },
      (id) => scheduledScopedQueued.has(id) || Array.from(automationRuns.values()).some((run) => run.taskId === id && run.status === 'running'), now);
    const due = tickAutomationSchedules.nextDueAt(tasks, Date.now());
    const delay = Number.isFinite(due)
      ? Math.max(250, Math.min(due - Date.now(), AUTOMATION_SCHEDULE_MAX_DELAY))
      : AUTOMATION_SCHEDULE_MAX_DELAY;
    automationScheduleTimer = setTimeout(runAutomationSchedules, delay);
  } catch (error) {
    // automations.json 损坏时不能退出：否则 watchdog 重启后照样读到同一个坏文件，
    // 形成启动崩溃循环。这里只记录并保留原文件，按最大间隔重试等待用户修复。
    log('[automation] 调度读取任务失败，保持运行并稍后重试: ' + (error && error.message || error));
    automationScheduleTimer = setTimeout(runAutomationSchedules, AUTOMATION_SCHEDULE_MAX_DELAY);
  }
  automationScheduleTimer.unref && automationScheduleTimer.unref();
}
// 任务增删改、账号切换后立即重新计算下一次触发时间，避免等待最长 60 秒。
function wakeAutomationScheduler() {
  if (automationScheduleTimer) clearTimeout(automationScheduleTimer);
  automationScheduleTimer = setTimeout(runAutomationSchedules, 50);
  automationScheduleTimer.unref && automationScheduleTimer.unref();
}
runAutomationSchedules();
scanAutomationAgentInbox();
// 自动更新：启动时检查一次（延迟 8s 等网络就绪），之后每 6 小时一次。
// 启动检查走缓存（checkUpdate(false)）：daemon 被 watchdog 频繁重启时不会重复打 GitHub；
// 超过 6 小时或用户手动点「检查更新」才会真正请求上游。
// 便携版同样要检查：旧逻辑用 !IS_PORTABLE_WIN 关掉了整个定时器，便携用户永远
// 看不到红点，只能靠自己想起来点「检查更新」。安装形态只影响选包（Setup/Portable）。
try { removeStaleUpdatePartials(UPDATE_DIR); } catch (_) {}
setTimeout(() => { checkUpdate(false).catch(() => {}); }, 8000);
updateTimer = setInterval(() => { checkUpdate(false).catch(() => {}); }, UPDATE_CHECK_INTERVAL);
updateTimer.unref && updateTimer.unref();

process.on('SIGTERM', () => {
  try { daemonExitIntent.writeIntent(DATA_DIR, 'stop', { signal: 'SIGTERM' }); } catch (_) {}
  try { if (codeBuddyRateLimitWatcher) codeBuddyRateLimitWatcher.stop(); } catch (_) {}
  try { SESSION_SEARCH.close(); } catch (_) {}
  log('收到 SIGTERM，退出');
  releaseDaemonLock();
  try { stopCaffeinate(); } catch (_) {}
  try {
    if (AUTH_FILE) fs.unwatchFile(AUTH_FILE);
  } catch (_) {}
  process.exit(0);
});
process.on('SIGINT', () => {
  try { daemonExitIntent.writeIntent(DATA_DIR, 'stop', { signal: 'SIGINT' }); } catch (_) {}
  try { if (codeBuddyRateLimitWatcher) codeBuddyRateLimitWatcher.stop(); } catch (_) {}
  try { SESSION_SEARCH.close(); } catch (_) {}
  releaseDaemonLock();
  try { stopCaffeinate(); } catch (_) {}
  process.exit(0);
});
process.on('exit', releaseDaemonLock);
// 退出兜底：客户端升级或安装器覆盖图标后，退出时把自定义头像图标再应用一次。
// applySync 走默认预算（700ms），只做同步文件操作与一次带 700ms 超时的快捷方式刷新，
// 不碰窗口图标与 rcedit；失败静默。
process.on('exit', () => { try { AVATAR_ICON.applySync(); } catch (_) {} });
