#!/usr/bin/env node
/**
 * WorkDaddy 独立应用守护进程
 *
 * 方案：四个产品统一为独立应用窗口，面板页面由本守护进程直接提供（/panel），
 *  不再向宿主客户端注入脚本或连接调试端口。守护进程监听登录信息文件变化，
 *  自动把登录态按 account.uid 备份到稳定目录；提供本地 Web 界面与独立应用页面
 *  一键切换登录账号，并在切换后重启宿主客户端让新登录态生效。
 *
 * 环境变量：
 *   WBSWITCH_AUTH_FILE   登录信息文件路径（默认 CodeBuddyExtension 下 auth/workbuddy-desktop.info）
 *   WBSWITCH_DATA_DIR    备份数据目录（默认 ~/Library/Application Support/WorkDaddy）
 *   WBSWITCH_PORT        Web 界面端口（显式指定时固定；未指定时从 47832 起尝试）
 *   WBSWITCH_WORKBUDDY_BIN / WBSWITCH_WORKBUDDY_VERSION
 *                         VPC/便携版目标程序路径与可选版本校验
 *
 * 用法: node scripts/daemon.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { accountIdentity, createSessionAccountResolver } = require('./account-identity');
const { sanitizeSessionCopyError } = require('./session-copy-error');
const { auditAutoCopyConfig, validateDuplicateMergeMembers } = require('./auto-copy-audit.js');
const {
  planSharedPoolDedupe,
  sharedPoolFingerprintTargets,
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
const { createOwnershipMigration } = require('./ownership-migration.js');
const sharedPoolRowRestore = require('./shared-pool-row-restore.js');
const {
  quarantineRoot,
  quarantineSessionDir,
  quarantineSessionFiles,
  restoreQuarantinedFiles,
} = require('./session-quarantine.js');
const sessionOps = require('./session-ops.js');
const { createSessionDeleteCleanupQueue, cleanupOrphanEditorSdkDirs } = require('./session-delete-cleanup.js');
const { snapshotSessionDbBeforeDelete } = require('./session-db-snapshot.js');
const { isAllowedApiHost } = require('./api-host.js');
const {
  compareVersions,
  releaseVersion,
  selectReleaseAsset,
  UPDATE_MANIFEST_ASSET,
  parseUpdateManifest,
  resolveReleaseAsset,
  releaseAssetPrefixesFor,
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
  buildPowerShellDownloadScript,
  interpretPowerShellDownloadResult,
  buildPowerShellGetScript,
  parsePowerShellGetOutput,
} = require('./update-service.js');
const { createSessionSearch } = require('./session-search.js');
const { normalizeSearchRequest } = require('./search-request.js');
const net = require('net');
const { inspectPersona, copyPersona, readPersonaSettings, listPersonaSources, configurePersona, dismissPersonaNotice, syncSharedPersonaForSwitch } = require('./persona.js');
let sessionSync = require('./session-sync.js');
const { createSessionPinSync } = require('./session-pin-sync');
const {createCodeBuddyFiles} = require('./codebuddy-files.js');
const { createAccountCreditCache } = require('./account-credit-cache.js');
const { spawn, spawnSync, execFile } = require('child_process');
const { createWallpaperRotation, pickWallpaperDirectory } = require('./wallpaper-rotation');
const { readClientLaunchSettings, setClientLaunchSettings, getClientLaunchArgs } = require('./client-launch-settings.js');
const { getWorkBuddyLaunchEnv } = require('./workbuddy-launch-env.js');
const { requestClientTempCleanup, runPendingClientTempCleanup } = require('./client-temp.js');
const { createStorageUsageService } = require('./storage-usage.js');
const { recordCloudSession, listCloudSessions, deleteCloudSession } = require('./cloud-session-ledger.js');
const PROBE_CLIENT_RUNNING = process.argv.includes('--probe-client-running');
const daemonExitIntent = require('./daemon-exit.js');
const {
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
    path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules', 'ws'),
  ];
  for (const c of cands) {
    try { wsLib = require(c); break; } catch (_) {}
  }
}
// Node 22 提供全局 WebSocket，但 macOS 用户常见的 Node 18/20 没有；app 内置 ws 作为统一兜底。
const WebSocketCtor = globalThis.WebSocket || (wsLib && (wsLib.WebSocket || wsLib));
const {
  AUTH_FILE: INITIAL_AUTH_FILE,
  resolveAuthFileNow,
  normalizeAuthDomain,
  tokenIssuerOrigin,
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
  setAutoCopySettings,
  setAutoCopyTargets,
  invalidateAutoCopyConfigCache,
  autoCopyTargetAllows,
  resolveAutoCopyTargets,
  isAutoCopySessionSelected,
  getAutoCopySession,
  getAutoCopySessionMembers,
  getAutoCopySessionMemberRecords,
  ensureAutoCopySessions,
  ensureAutoCopySession,
  normalizeAutoCopyLineages,
  mergeAutoCopyLineages,
  addAutoCopySessionMember,
  setAutoCopySessionMemberAndMapping,
  removeAutoCopySessionMember,
  removeAutoCopyLineageMembers,
  pruneAutoCopyStaleEntries,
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
  checkinDisplayValue,
  getAccountOrder,
  setAccountOrder,
  applyImportedAccountOrder,
  setAccountNote,
  normalizeSyncPreferences,
  applyAccountNotes,
  recoverCorruptMetaFromBackup,
} = require('./lib.js');
// 登录位路径必须随 WorkBuddy 5.13 的 auth/ 迁移动态更新：lib.js 导出的 INITIAL_AUTH_FILE
// 是进程启动时的解析结果，如果宿主在 daemon 运行期间才完成迁移，继续用旧常量会让
// 监听/备份/修复/持有者检测全部盯着旧文件（issue #117 的 47 次「未找到有效的登录信息文件」）。
let AUTH_FILE = INITIAL_AUTH_FILE;
const { extractCreditSegments, sortCreditSegments, mergeCreditSegments, parseEnterpriseUsage, ENTERPRISE_EDITIONS } = require('./credit-segments.js');
const { buildCreditResourceBody } = require('./credit-resource-queries.js');
const { fetchUsageSinceAnchor, startOfLocalDay } = require('./credit-request-usage.js');
const { createCreditHistorySync, historyRange } = require('./credit-history-sync.js');
const { createCreditUsageStore } = require('./credit-usage-store.js');
const { createCodeBuddyRateLimitLogWatcher, RATE_LIMIT_REASON_CODE } = require('./codebuddy-rate-limit-log.js');
const { scanTokenStatsCached, scanTokenWindow, tokenStatsCacheReady, readSessionSubagentUsage, readSessionRequestUsage, MAX_CACHE_DAYS: TOKEN_STATS_MAX_DAYS } = require('./token-stats.js');
const { planBackupPeriods } = require('./session-owner-ledger.js');
const { classifyCheckinResult, checkinEndpointsForToken, resolveCheckinIdentity } = require('./checkin-result.js');
const {
  DAY_MS: TOKEN_REFRESH_DAY_MS,
  refreshAuthToken,
  shouldRefreshAccessToken,
  isAuthRejectedError,
  normalizeTimestamp: normalizeTokenTimestamp,
} = require('./token-refresh.js');
const {
  readTokenRefreshSettings,
  setTokenRefreshSettings,
  tokenRefreshAdvanceMs,
} = require('./token-refresh-settings.js');
const { fetchGrowthTodayActive, activateGrowthAccount, deleteCloudConversation: deleteGrowthCloudConversation, fetchGrowthStreak, claimGrowthStreakReward, createGrowthStreakCache } = require('./growth-active.js');
const {
  createDailyProgressCache,
  fetchDailyProgress,
} = require('./growth-daily.js');
const {
  captureException,
  captureMessage,
  persistentInstallationId,
} = require('./sentry-report.js');
const { PROFILES, getProfile, profileDataDir, sharedDataDir, packageNameFor } = require('./profiles.js');
const plat = require('./platform.js');
const { readWorkBuddyTarget, writeWorkBuddyTarget, buildOfficialTargetFromBinary, officialProfileDefaults, resolveWorkBuddyAuthFile } = require('./workbuddy-target.js');
const { createCodeBuddyNative } = require('./codebuddy-native.js');
const { recoverNativeSession, recoveryBlockedUid, recordRecoveryAttempt } = require('./codebuddy-native-recovery.js');
const { createCodeBuddySessionStore } = require('./codebuddy-session-store.js');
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
const { writeSessionTransfer, writeLegacySessionTransfer, readSessionTransfer, receiveSessionUpload, createSessionExportJobs, isSessionRecordArchivePath } = require('./session-transfer.js');
const { forkedTitle, planForkAtMessage } = require('./session-fork.js');
const { pipeline: transferPipeline } = require('node:stream/promises');
const { replaceFileWithRetry, WINDOWS_TRANSIENT_CODES } = require('./atomic-file-write.js');
const { normalizeToastOptions } = require('./toast-options.js');
const { parseUiPortState, profileUiPortCandidates } = require('./ui-port.js');
const { renderStandaloneApp, HOST_DARK_COLORS, HOST_LIGHT_COLORS } = require('./standalone-app.js');
const {
  CAPABILITIES: AUTOMATION_CAPABILITIES,
  SCHEMA_VERSION: AUTOMATION_SCHEMA_VERSION,
  AGENT_EXAMPLES: AUTOMATION_AGENT_EXAMPLES,
  agentExamples: automationAgentExamples,
  capabilityText: automationCapabilityText,
  supportsAutomationCapability: automationSupportsCapability,
  accountStatusCapability: automationAccountStatusCapability,
  sessionCreateDescriptions: automationSessionCreateDescriptions,
  sessionCreateExample: automationSessionCreateExample,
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
  taskRunsWithoutHostPage,
  blockingOpsForStandalone,
  migrateHy3TasksForStandalone,
  isStandaloneHy3KeepAliveTask,
  stepsContainCheckin,
  setCheckinAutomationEnabled,
  taskIsPassiveCleanup,
  isSupportedTaskSchema,
  isTaskCompatible,
  configureAutomationRuntime,
  builtinAutomationPresetFiles,
  installBuiltinTask,
  removeBuiltinTasks,
  removeUnlistedBuiltinTasks,
  reAdmitBuiltinTask,
} = require('./automation.js');
const { pickRoutineModel, DEFAULT_ROUTINE_MODEL } = require('./automation-model.js');
const {
  ACCOUNT_SCOPE_KEY: AUTOMATION_ACCOUNT_SCOPE_KEY,
  readAccountAutomations,
  readAccountAutomationsForDisplay,
  taskAccountUids: automationTaskAccountUids,
  normalizeAccountScopeInput: automationNormalizeAccountScopeInput,
  applyTaskAccountScopeForSave: applyAutomationTaskAccountScopeForSave,
  selectScheduledTaskAccount,
  isScheduledTask: automationIsScheduledTask,
  readAutomationSyncSettings,
  writeAutomationSyncSettings,
  markOfficialAutomationsSeen,
  syncAutomationsToAccount,
  moveAutomationsToAccount,
  scopeTaskToAccount,
} = require('./automation-account-sync.js');

const { assertAccountRequestUrl, createTaskState } = require('./automation-runtime.js');

const { previewPackage, PACKAGE_FORMAT_VERSION } = require('./automation-packages.js');
const { exportTasks, importTasks, exportDefinitions, importDefinitions, readTransferBody } = require('./automation-transfer.js');
const { createAutomationDiscovery } = require('./automation-discovery.js');
const { createAutomationLikesClient } = require('./automation-likes.js');
const { createOfficialAutomationSync } = require('./official-automation-sync.js');
const automationSessionRetention = require('./automation-session-retention.js');
const automationFailure = require('./automation-failure.js');
const { buildTranscriptFileIndex } = require('./transcript-file-index.js');
const readline = require('node:readline');

const { createPrimaryAccountStore } = require('./primary-account.js');
const PROFILE = getProfile();
// 独立应用窗口模式（四产品统一）：不向宿主注入面板 不连接宿主调试端口 相关能力走本地文件与重启宿主兜底
const STANDALONE_WINDOW = true; // 四产品统一为独立应用窗口 面板由守护进程自己提供
/** 登录位路径动态解析：WorkBuddy 5.13 在宿主升级时把登录文件迁到 <数据根>/auth/，
 *  所有监听、备份、修复、持有者检测都必须跟随最新位置，而不是进程启动时的常量快照。 */
function syncActiveAuthFile() {
  try {
    if (PROFILE && PROFILE.kind === 'workbuddy' && typeof resolveAuthFileNow === 'function') {
      const next = resolveAuthFileNow();
      if (next) AUTH_FILE = next;
    }
  } catch (_) {}
  return AUTH_FILE;
}
syncActiveAuthFile();
/** 假退出后写入官方宿主认识的退出标记（<登录文件>.logged-out）：宿主下次启动据此
 *  跳过旧 CodeBuddyExtension 认证迁移与内存旧会话回写，直到用户重新登录/切号时清除。 */
function writeLogoutMarkerForAuth(file, log = () => {}) {
  if (!file) return false;
  try {
    const marker = `${file}.logged-out`;
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    const temp = `${marker}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(temp, new Date().toISOString(), { mode: 0o600 });
    fs.renameSync(temp, marker);
    try { fs.chmodSync(marker, 0o600); } catch (_) {}
    return true;
  } catch (e) {
    try { log(`[logout] 写入退出标记失败: ${e.message}`); } catch (_) {}
    return false;
  }
}
// 业务接口的官方 API host：以 token 自身的签发域为准（workbuddy-cn 新链是 www.workbuddy.cn，
// 旧版遗留链可能是 www.codebuddy.cn），避免拿 workbuddy.cn 的 token 去打 codebuddy.cn 被网关
// 判 401 后再触发强制换发、和宿主抢同一条刷新链（issue #117）。测试夹具没有真实 JWT 时回退
// PROFILE.apiHost。
const API_HOST_ROOT_DOMAINS = {
  cn: [['workbuddy.cn', 'https://www.workbuddy.cn'], ['codebuddy.cn', 'https://www.codebuddy.cn']],
  intl: [['workbuddy.ai', 'https://www.workbuddy.ai'], ['codebuddy.ai', 'https://www.codebuddy.ai']],
};
function apiHostForToken(token, fallbackHost) {
  const fallback = String(fallbackHost || (PROFILE && PROFILE.apiHost) || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  try {
    const issuer = typeof tokenIssuerOrigin === 'function' ? normalizeAuthDomain(tokenIssuerOrigin(token)) : '';
    if (issuer) {
      const host = new URL(issuer).hostname.toLowerCase().replace(/\.$/, '');
      const roots = (PROFILE && PROFILE.region === 'intl') ? API_HOST_ROOT_DOMAINS.intl : API_HOST_ROOT_DOMAINS.cn;
      const bare = host.replace(/^www\./, '');
      // 只映射到官方固定 API host，不直接把任意子域/裸域当作业务接口地址。
      for (const [root, canonical] of roots) {
        if (bare === root || bare.endsWith('.' + root)) return canonical;
      }
    }
  } catch (_) {}
  return fallback;
}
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
  pendingSessionRootNotice = '[sessions] 会话库位于数据目录的嵌套位置 已切换: ' + PROFILE.sessionDb + ' 原配置: ' + path.join(configuredRoot, 'workbuddy.db');
}
const DATA_DIR = defaultDataDir();
// 删除会话时被占用的消息文件延迟清理队列：数据库行先删掉，残留文件定时重试清理。
const sessionDeleteCleanup = createSessionDeleteCleanupQueue({
  dataDir: DATA_DIR,
  removeFiles: (id) => {
    let skipped = null;
    deleteSessionFiles(PROFILE.dataRoot, id, {
      deferCleanup: false,
      onSkip: (info) => { skipped = info; },
    });
    if (skipped) {
      const error = new Error('会话文件仍被占用或无法删除: ' + String(skipped.path || id));
      error.code = skipped.code || 'EBUSY';
      throw error;
    }
  },
  isAlive: async (id) => {
    const rows = await sqliteQuery('SELECT id FROM sessions WHERE id = ? LIMIT 1;', [id]);
    return Array.isArray(rows) && rows.length > 0;
  },
  log: (message) => log('[sessions-delete-cleanup] ' + message),
});
function queueSessionDeleteCleanup(id, reason) {
  const value = String(id || '').trim();
  if (!value) return;
  try {
    if (sessionDeleteCleanup.enqueue(value)) {
      log('[sessions-delete] 已登记延迟清理残留文件 ' + value + (reason ? ' (' + reason + ')' : ''));
    }
  } catch (error) {
    log('[sessions-delete] 登记延迟清理失败 ' + value + ': ' + (error && error.message || error));
  }
}
// 回收官方内嵌编辑器遗留的 editor-sdk-* 孤立工作区目录：先读取会话库现有 id，
// 查不到会话库时本次跳过（宁可不删），只清理名称匹配、不在库且超过保留天数的目录。
async function cleanupOrphanWorkspaceSessions(reason) {
  const wbHome = String(PROFILE.dataRoot || '').trim();
  if (!wbHome) return null;
  // 没有 workspace/sessions 布局的产品直接跳过，避免无意义的会话库查询与失败日志。
  if (!fs.existsSync(path.join(wbHome, 'workspace', 'sessions'))) return null;
  let liveIds;
  try {
    const rows = await sqliteQuery('SELECT id FROM sessions;');
    liveIds = new Set((Array.isArray(rows) ? rows : [])
      .map((row) => String(row && row.id || '').trim())
      .filter(Boolean));
  } catch (error) {
    log('[workspace-orphans] 查询会话库失败 本次跳过: ' + (error && error.message || error));
    return null;
  }
  try {
    const result = cleanupOrphanEditorSdkDirs({
      wbHome,
      dataDir: DATA_DIR,
      liveSessionIds: liveIds,
      now: Date.now(),
      log: (message) => log('[workspace-orphans] ' + message),
    });
    if (result.removed || result.archived) {
      log(`[workspace-orphans] ${reason || '定期清理'} 已回收 ${result.removed + result.archived} 个孤立工作区目录 (删除 ${result.removed} 备份 ${result.archived})`);
    }
    if (result.errors) {
      log(`[workspace-orphans] ${reason || '定期清理'} 有 ${result.errors} 个目录未能回收 下次重试`);
    }
    return result;
  } catch (error) {
    log('[workspace-orphans] 孤立工作区目录回收失败: ' + (error && error.message || error));
    return null;
  }
}
const storageUsage = createStorageUsageService({
  dataDir: DATA_DIR,
  profile: PROFILE,
  platform: process.platform,
  sharedDataDir: () => sharedDataDir(),
});
// 启动后后台预热存储统计缓存，用户打开电脑页与点击清理核对时直接命中缓存毫秒返回。
try {
  const storageWarmTimer = setTimeout(() => {
    try { if (typeof storageUsage.warm === 'function') storageUsage.warm(); } catch (_) {}
  }, 1200);
  if (storageWarmTimer.unref) storageWarmTimer.unref();
  const runStorageAutoCleanup = () => {
    try {
      const result = typeof storageUsage.runAutoCleanup === 'function' ? storageUsage.runAutoCleanup() : null;
      if (result && result.skipped !== 'disabled' && result.skipped !== 'already-ran') {
        log('[storage] 自动清理完成: ' + JSON.stringify(result));
      }
    } catch (error) {
      log('[storage] 自动清理失败: ' + ((error && error.message) || error));
    }
  };
  const storageAutoTimer = setTimeout(runStorageAutoCleanup, 3000);
  if (storageAutoTimer.unref) storageAutoTimer.unref();
  const storageAutoInterval = setInterval(runStorageAutoCleanup, 6 * 3600 * 1000);
  if (storageAutoInterval.unref) storageAutoInterval.unref();
} catch (_) {}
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
// 本地跨账号会话检索的装配在 codeBuddyFiles 之后（CodeDaddy 需要注入正文解析器）。
const codeBuddyFiles = PROFILE.kind === 'codebuddy' ? createCodeBuddyFiles({root: PROFILE.historyRoot, dataRoot: PROFILE.dataRoot, sync:sessionSync, resolveAccountUid: uid => assertSessionAccountIdentity(uid)}) : null;
if (codeBuddyFiles) sessionSync = codeBuddyFiles.sync;

