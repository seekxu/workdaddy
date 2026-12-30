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
      reject(bodyTooLargeError(req));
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

// 当前账号缓存：auth 文件变化由 fs.watch/scheduleBackup 触发失效；
// 5 分钟兜底 TTL 防止极端情况下事件丢失导致长期使用旧身份。
const CURRENT_ACCOUNT_CACHE_MS = 5 * 60 * 1000;
let currentAccountCache = { at: 0, account: null };
// 登录解析摘要（/api/status 的 auth）另有 2 秒缓存；账号缓存失效时必须一起失效，
// 否则切号后紧跟着的 /api/status 还会报上一个账号的 uid。
let resetAuthSummaryCache = () => {};
function invalidateCurrentAccountCache() {
  currentAccountCache = { at: 0, account: null };
  resetAuthSummaryCache();
}

function currentAccount() {
  if (!PROFILE.capabilities.accounts || !AUTH_FILE) return null;
  // 缓存按登录文件 mtime+size 校验：宿主直接登录/切号写了新登录文件后 下一次查询立刻
  // 看到新账号 不会因为 5 分钟缓存把面板的选中态停在旧账号或空账号上。
  let stamp = '';
  try {
    const stat = fs.statSync(AUTH_FILE);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch (_) {}
  if (currentAccountCache.account && currentAccountCache.stamp === stamp && Date.now() - currentAccountCache.at < CURRENT_ACCOUNT_CACHE_MS) {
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
    currentAccountCache = { at: Date.now(), account, stamp };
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
resetAuthSummaryCache = () => { authSummaryCache = { at: 0, value: null }; };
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
  const accountUid = unknown ? '' : String(account.uid || '').trim();
  if (!unknown && !degradedReason) {
    return { unknown: false, uid: accountUid, scoped: 0, reason: '', degraded: false, degradedReason: '', runnableScopedTasks: 0, blockedScopedTasks: 0 };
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
    uid: accountUid,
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
  return '账号未识别 请先登录';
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

// #138 启动后兜底清理：daemon 复用安装目录内的旧 apply-update.ps1 跑轻量更新时，
// 旧脚本本身没有清理逻辑；新 daemon 启动并对外服务后再做同一份幂等清理。
// 延迟 20 秒避开安装脚本 verify 窗口，绝不阻塞 /api/status 就绪验证；失败只记日志。
function schedulePackageCleanupAfterStartup() {
  if (!IS_WIN) return;
  const timer = setTimeout(() => {
    Promise.resolve().then(async () => {
      const { cleanupStalePackageFiles } = require('./package-cleanup.js');
      return cleanupStalePackageFiles({
        appDir: WORKDADDY_DIR_WIN,
        dataDir: DATA_DIR,
        mode: 'startup',
        currentVersion: DAEMON_VERSION,
        logger: (line) => log(line),
      });
    }).catch((error) => {
      try { log('[cleanup] 启动后旧脚本清理异常已忽略: ' + String(error && error.message || error)); } catch (_) {}
    });
  }, 20000);
  if (timer.unref) timer.unref();
}

function accountBackupFile(uid) {
  const value = String(uid || '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new Error('uid 格式无效');
  }
  return path.join(DATA_DIR, 'accounts', `${value}.info`);
}

