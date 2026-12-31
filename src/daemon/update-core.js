/* ================= 自动更新（GitHub Releases 检查 + 下载 + 辅助脚本替换） =================
 * 业界标准（Sparkle 同款链路）：daemon 定时请求 GitHub Releases API 取最新 tag/资产，
 * 面板红点提示 → 用户点更新 → daemon 下载 dmg + SHA-256 校验 → 挂载拷贝出新 app →
 * 写 apply-update.sh 由独立脚本接管替换（运行中的 app 无法自删，必须由外部脚本完成）→ relaunch。
 */
const UPDATE_REPO = process.env.WBSWITCH_UPDATE_REPO || 'seekxu/workdaddy';
// CNB 仓库只镜像 GitHub Release 资产，用于国内加速下载和手动下载兜底。
const UPDATE_CNB_REPO = process.env.WBSWITCH_CNB_REPO || 'iseekxu/workdaddy';
// 远程更新元数据来自本仓库（seekxu/workdaddy）的 GitHub Releases：
// 只有 Release tag 版本严格高于 DAEMON_VERSION 才会提示更新，安装包与
// SHA256SUMS.txt 全部由本仓库发布流水线生成，不读取任何第三方地址。
// CNB 镜像使用同一份 Release 资产（同名文件、同一 SHA-256），作为优先下载源；
// GitHub 下载地址同时保留为备用镜像。
// 下载 URL 只允许从 GitHub / CNB 白名单 origin 派生，不信任响应里的任意 URL。
// 注意：GitHub Releases 404 表示仓库暂无可见 Release，属于「源上没有可供检查的
// 内容」而不是网络故障，必须静默并做冷却，避免每次检查都白打一次请求、写一条
// 失败日志，甚至把正常结果判成“所有源均不可用”。
const UPDATE_SOURCES = [
  { id: 'github', api: `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, downloadRoot: `https://github.com/${UPDATE_REPO}/releases/download` },
];
const UPDATE_CNB_SOURCE = {
  id: 'cnb',
  api: '',
  downloadRoot: `https://cnb.cool/${UPDATE_CNB_REPO}/-/releases/download`,
  releaseRoot: `https://cnb.cool/${UPDATE_CNB_REPO}/-/releases/tag`,
};
const UPDATE_API = UPDATE_SOURCES[0].api; // 首选元数据源（日志/调试兼容保留）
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
const UPDATE_JOB_FILE = path.join(UPDATE_DIR, 'job.json');
const UPDATE_DEBUG_LOG = path.join(UPDATE_DIR, 'update-debug.log');
// 更新任务阶段（持久化到 update/job.json，面板与状态接口以此为唯一事实源）。
// 不再依赖前端比较 pid 或内存标志判断是否完成；回滚与失败都有明确终态。
const UPDATE_JOB_SCHEMA = 1;
const UPDATE_PHASES = Object.freeze({
  IDLE: 'idle',
  CHECKING: 'checking',
  AVAILABLE: 'available',
  DOWNLOADING: 'downloading',
  VERIFYING: 'verifying',
  READY: 'ready',
  APPLYING: 'applying',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  ROLLED_BACK: 'rolled_back',
  MANUAL_REQUIRED: 'manual_required',
});
const UPDATE_PHASE_ACTIVE = new Set([
  UPDATE_PHASES.CHECKING,
  UPDATE_PHASES.DOWNLOADING,
  UPDATE_PHASES.VERIFYING,
  UPDATE_PHASES.APPLYING,
]);
const UPDATE_PHASE_TERMINAL = new Set([
  UPDATE_PHASES.SUCCEEDED,
  UPDATE_PHASES.FAILED,
  UPDATE_PHASES.ROLLED_BACK,
  UPDATE_PHASES.MANUAL_REQUIRED,
]);
// 轻量更新尝试标记：真正开始应用前写入；成功后新版 daemon 会清理，失败回滚后
// 旧 daemon 看到同版本标记就改用完整安装包，避免反复撞同一个失败的轻量更新。
const RUNTIME_FALLBACK_FILE = path.join(UPDATE_DIR, 'runtime-fallback.json');
// 更新状态机（面板轮询用）：idle | checking | downloading | verifying | installing | done | error
const updateState = {
  status: 'idle',
  phase: UPDATE_PHASES.IDLE,
  jobId: null,
  errorCode: null,
  rollbackAttempted: false,
  rollbackSucceeded: false,
  targetBuildId: null,
  lastCheckError: null,
  latest: null,
  hasUpdate: false,
  assetName: null,
  // 安装包是否来自 Release 里的 update-manifest.json（清单映射按 profile 精确给出，
  // 产品改名后无需靠资产名前缀白名单校验）；assetProfileId 记录清单选择时的 profile。
  assetFromManifest: false,
  assetProfileId: null,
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
  source: null, // 本次/上次检查成功的更新源（github | cnb），用于粘性优先与面板展示
  releaseUrl: null, // 对应 Release 页面地址：下载/校验/安装失败时供面板给出系统浏览器手动下载入口
  // 同一版本、同一安装包在各个源上的下载地址。下载失败时按这个列表换源，
  // 而不是在同一个被墙/404 的 URL 上重试到放弃。
  mirrors: [],
  // Windows 更新模式：runtime = 只下载轻量运行时包并替换 scripts/；full = 完整安装包。
  updateMode: 'full',
  // 选择轻量更新时保留完整安装包信息：下载失败或轻量应用回滚后自动回退完整包。
  fullUpdate: null,
};
let updateTimer = null;
let updateDownloadPromise = null;
// 检查更新的单飞 Promise：并发请求（启动检查 + 面板打开 + 手动点击）复用同一次网络请求，
// 避免多个源被打两遍、也避免后返回的旧结果覆盖新状态。
let updateCheckPromise = null;
// Node 自带 CA 无法验证代理/杀毒软件证书链时，只把「该主机」记入系统证书链通道。
// 不做全局布尔锁存：GitHub API 证书失败不能把本身直连正常的 CNB 下载也拖进 PowerShell。
const updatePowerShellHosts = new Set();
let updateApplyPromise = null;
// 返回 404 的更新源冷却表：sourceId -> 冷却截止时间（毫秒）。
// 记住已知没有 Release 的源，避免每 6 小时再打一次无效请求。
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

function readRuntimeFallbackMarker() {
  try {
    const marker = JSON.parse(fs.readFileSync(RUNTIME_FALLBACK_FILE, 'utf8'));
    const version = String((marker && marker.version) || '').replace(/^v/i, '').trim();
    if (!version) return null;
    if (semverCompare(version, DAEMON_VERSION) <= 0) {
      try { fs.rmSync(RUNTIME_FALLBACK_FILE, { force: true }); } catch (_) {}
      return null;
    }
    return { version, at: Number(marker.at) || 0 };
  } catch (_) {
    return null;
  }
}

function runtimeFallbackBlocked(version) {
  const latest = String(version || '').replace(/^v/i, '').trim();
  const marker = readRuntimeFallbackMarker();
  return !!(latest && marker && semverCompare(marker.version, latest) === 0);
}

function writeRuntimeFallbackMarker(version) {
  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    fs.writeFileSync(RUNTIME_FALLBACK_FILE, JSON.stringify({
      version: String(version || '').replace(/^v/i, '').trim(),
      at: Date.now(),
    }), { mode: 0o600 });
    return true;
  } catch (_) {
    return false;
  }
}

function fullUpdateFieldsFrom(full) {
  if (!full || !full.assetName || !full.dmgUrl) return null;
  const sha = normalizeAssetSha256(full.assetSha256) || normalizeAssetSha256(full.dmgSha256);
  return {
    assetName: full.assetName,
    dmgUrl: full.dmgUrl,
    dmgSize: Number(full.dmgSize) || 0,
    assetSha256: sha,
    dmgSha256: sha,
    assetFromManifest: full.assetFromManifest === true,
    assetProfileId: full.assetProfileId || PROFILE.id,
    checksumsUrl: full.checksumsUrl || null,
    mirrors: Array.isArray(full.mirrors) ? full.mirrors : [],
  };
}

function applyFullUpdateToState(full) {
  const fields = fullUpdateFieldsFrom(full);
  if (!fields) return false;
  Object.assign(updateState, fields, {
    updateMode: 'full',
    fullUpdate: null,
    downloaded: false,
    verified: false,
    packagePath: null,
    error: null,
  });
  return true;
}

function normalizeCachedUpdateMode(cache) {
  if (!cache || cache.updateMode !== 'runtime') return cache;
  const latest = String(cache.latest || '').replace(/^v/i, '').trim();
  if (!latest || !runtimeFallbackBlocked(latest)) return cache;
  const full = fullUpdateFieldsFrom(cache.fullUpdate);
  if (!full) return cache;
  return { ...cache, ...full, updateMode: 'full', fullUpdate: null };
}

function switchUpdateStateToFull() {
  const full = updateState.fullUpdate;
  if (!applyFullUpdateToState(full)) return false;
  updateState.phase = updateState.hasUpdate ? 'available' : 'idle';
  try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
  if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
  return true;
}

// 安装目录里的更新脚本必须真的认识 -RuntimePatch 与 -ExpectedVersion：旧版脚本
// 收到未知参数会在参数绑定阶段直接退出且写不出回执，面板只能干等到启动宽限超时。
function windowsRuntimePatchSupported() {
  try {
    const script = fs.readFileSync(path.join(WORKDADDY_DIR_WIN, 'scripts', 'apply-update.ps1'), 'utf8');
    return /\[switch\]\$RuntimePatch/i.test(script) && /\[string\]\$ExpectedVersion/i.test(script);
  } catch (_) {
    return false;
  }
}

// 轻量更新只有在本地脚本支持、且同一版本还没有失败回滚标记时才可用；
// 任一条件不满足就切回同一版本的完整安装包，避免重试链路反复下载并应用同一个失败包。
function switchUnavailableRuntimeToFull(reason) {
  if (updateState.updateMode !== 'runtime' || !updateState.fullUpdate) return false;
  const blocked = runtimeFallbackBlocked(updateState.latest);
  const unsupported = !windowsRuntimePatchSupported();
  if (!blocked && !unsupported) return false;
  if (!switchUpdateStateToFull()) return false;
  log('[update] 轻量更新' + (blocked ? '失败标记生效' : '不受本地更新脚本支持') + ' 改用完整安装包'
    + (reason ? ' (' + reason + ')' : ''));
  return true;
}

// 启动时读取上次成功的更新源（粘性源）与检查缓存/冷却状态：
// 这样 daemon 重启后 6 小时内的面板打开检查可以直接复用缓存，不再请求上游。
try {
  const c = JSON.parse(fs.readFileSync(UPDATE_CHECK_CACHE, 'utf8'));
  if (c && isKnownUpdateSource(c.source)) updateState.source = c.source;
  if (c) applyCachedUpdateCheck(c);
  if (c) mergeUpdateSourceCooldowns(c.sourceCooldowns);
} catch (_) {}

function isKnownUpdateSource(sourceId) {
  return UPDATE_SOURCES.some((source) => source.id === sourceId) || sourceId === UPDATE_CNB_SOURCE.id;
}

// 元数据源尝试顺序：优先上次成功的粘性源，处于 404 冷却期的源直接跳过
// （全部都在冷却时仍回退为全量尝试）。CNB 镜像无需单独请求 API，
// 每次拿到 GitHub Release 后由 applyMirrorCandidates 派生同名资产候选。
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
 * GitHub 能查到 Release、但资产被墙或 404 时，下载阶段可以直接换 CNB 上的
 * 同一份文件（CNB 镜像 GitHub Release 资产，字节一致，最终仍由 SHA-256 兜底）。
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

function buildRuntimeMirrors(candidates, selectedCandidate) {
  const runtime = selectedCandidate && selectedCandidate.runtime;
  if (!runtime || !runtime.asset || !runtime.asset.name) return [];
  const assetName = runtime.asset.name;
  const mirrors = [];
  const push = (candidate) => {
    const entry = candidate && candidate.runtime;
    if (!entry || !entry.asset || entry.asset.name !== assetName) return;
    if (!entry.url || !validateAssetUrl(entry.url)) return;
    if (mirrors.some((item) => item.url === entry.url)) return;
    mirrors.push({
      source: candidate.source.id,
      assetName,
      url: entry.url,
      checksumsUrl: candidateChecksumsUrl(candidate),
      size: Number(entry.size) || 0,
      sha256: entry.sha256 || null,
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

// ---------------------------------------------------------------------------
// 持久化 Update Job：唯一事实源落在 DATA_DIR/update/job.json。
// updateState 是内存投影，所有阶段迁移都同步写入 job.json；daemon 重启后
// 通过 reconcileUpdateJobOnStartup() 根据目标版本、安装回执和当前运行版本
// 对账出 succeeded / rolled_back / failed / manual_required，绝不把 pid 变化
// 当成更新成功。
// ---------------------------------------------------------------------------
let updateJobState = null;

function atomicWriteJsonFile(file, value, mode) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', mode ? { mode } : undefined);
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw error;
  }
}

function inferUpdatePhase() {
  if (updateState.phase) return updateState.phase;
  if (updateState.status === 'checking') return UPDATE_PHASES.CHECKING;
  if (updateState.status === 'downloading') return UPDATE_PHASES.DOWNLOADING;
  if (updateState.status === 'verifying') return UPDATE_PHASES.VERIFYING;
  if (updateState.status === 'installing') return UPDATE_PHASES.APPLYING;
  if (updateState.status === 'error') return UPDATE_PHASES.FAILED;
  if (updateState.downloaded && updateState.verified) return UPDATE_PHASES.READY;
  if (updateState.hasUpdate) return UPDATE_PHASES.AVAILABLE;
  return UPDATE_PHASES.IDLE;
}

function ensureUpdateJobId() {
  if (!updateState.jobId) updateState.jobId = crypto.randomUUID();
  return updateState.jobId;
}

function buildUpdateJobSnapshot() {
  const phase = inferUpdatePhase();
  const prev = updateJobState && typeof updateJobState === 'object' ? updateJobState : {};
  const now = new Date().toISOString();
  const sameJob = prev.jobId && updateState.jobId && prev.jobId === updateState.jobId;
  const pkg = updateState.assetName || updateState.packagePath ? {
    assetName: updateState.assetName || null,
    size: Number(updateState.dmgSize) || 0,
    sha256: updateState.assetSha256 || updateState.dmgSha256 || null,
    path: updateState.packagePath || null,
    mode: updateState.updateMode === 'runtime' ? 'runtime' : 'full',
    fromManifest: updateState.assetFromManifest === true,
  } : (sameJob ? prev.package || null : null);
  return {
    schema: UPDATE_JOB_SCHEMA,
    jobId: updateState.jobId || prev.jobId || null,
    fromVersion: sameJob && prev.fromVersion ? prev.fromVersion : DAEMON_VERSION,
    targetVersion: updateState.latest || (sameJob ? prev.targetVersion : null) || null,
    targetBuildId: updateState.targetBuildId || (sameJob ? prev.targetBuildId : null) || null,
    phase,
    status: updateState.status,
    progress: Number(updateState.progress) || 0,
    message: updateState.message || '',
    error: updateState.error || null,
    errorCode: updateState.errorCode || null,
    lastCheckError: updateState.lastCheckError || null,
    retryable: updateState.attempt ? updateState.attempt.retryable !== false : !UPDATE_PHASE_TERMINAL.has(phase) || phase === UPDATE_PHASES.FAILED || phase === UPDATE_PHASES.ROLLED_BACK,
    manualRequired: phase === UPDATE_PHASES.MANUAL_REQUIRED || !!(updateState.attempt && updateState.attempt.manualRequired),
    package: pkg,
    attempt: updateState.attempt || (sameJob ? prev.attempt || null : null),
    attemptId: updateState.attemptId || (sameJob ? prev.attemptId || null : null),
    rollback: {
      attempted: !!updateState.rollbackAttempted,
      succeeded: updateState.rollbackSucceeded === true,
    },
    startedAt: sameJob && prev.startedAt ? prev.startedAt : now,
    updatedAt: now,
  };
}

function persistUpdateJob() {
  try {
    const snapshot = buildUpdateJobSnapshot();
    updateJobState = snapshot;
    atomicWriteJsonFile(UPDATE_JOB_FILE, snapshot, 0o600);
  } catch (error) {
    try { log('[update] 更新任务状态写入失败: ' + error.message); } catch (_) {}
  }
}

function setUpdatePhase(phase, fields) {
  if (phase === UPDATE_PHASES.DOWNLOADING || phase === UPDATE_PHASES.VERIFYING || phase === UPDATE_PHASES.READY || phase === UPDATE_PHASES.APPLYING) {
    ensureUpdateJobId();
  }
  updateState.phase = phase;
  if (fields && typeof fields === 'object') Object.assign(updateState, fields);
  persistUpdateJob();
}

function persistUpdateJobSafe() {
  if (typeof persistUpdateJob === 'function') {
    try { persistUpdateJob(); } catch (_) {}
  }
}

function readUpdateJobFile() {
  try {
    const job = JSON.parse(fs.readFileSync(UPDATE_JOB_FILE, 'utf8'));
    if (!job || typeof job !== 'object' || Array.isArray(job)) return null;
    if (Number(job.schema) !== UPDATE_JOB_SCHEMA) return null;
    return job;
  } catch (_) {
    return null;
  }
}

function readTailText(file, maxBytes) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return '';
    const length = Math.min(stat.size, maxBytes || 256 * 1024);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(length);
    fs.readSync(fd, buf, 0, length, stat.size - length);
    return buf.toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (typeof fd === 'number') { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function readApplyReceiptForAttempt(attemptId, applyLogPath) {
  if (!attemptId) return null;
  try {
    const file = path.join(UPDATE_DIR, 'apply-attempt.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.attemptId === attemptId) {
      const clean = sanitizeUpdateReceipt(raw);
      if (clean) return clean;
    }
  } catch (_) {}
  const logText = readTailText(applyLogPath || path.join(UPDATE_DIR, 'apply.log'), 256 * 1024);
  return sanitizeUpdateReceipt(parseUpdateAttemptReceipts(logText, attemptId));
}

function applyReconciledFailure(phase, error, extra) {
  const fields = extra || {};
  updateState.phase = phase;
  updateState.status = phase === UPDATE_PHASES.MANUAL_REQUIRED ? 'error' : 'error';
  updateState.error = error || updateState.error || '更新未完成';
  updateState.message = fields.message || (phase === UPDATE_PHASES.ROLLED_BACK
    ? '更新失败 已回滚到 v' + DAEMON_VERSION
    : '更新失败');
  updateState.errorCode = fields.errorCode || updateState.errorCode || null;
  updateState.rollbackAttempted = !!fields.rollbackAttempted;
  updateState.rollbackSucceeded = fields.rollbackSucceeded === true;
  if (fields.attempt) updateState.attempt = fields.attempt;
}

// daemon 启动时加载 job.json 并对账。必须在所有 update-core 常量初始化之后调用
// （server-lifecycle.js 启动阶段调用）。
function reconcileUpdateJobOnStartup() {
  const job = readUpdateJobFile();
  if (!job) return;
  updateJobState = job;
  const phase = String(job.phase || '');
  const targetVersion = String(job.targetVersion || '').replace(/^v/i, '').trim();
  const targetBuildId = String(job.targetBuildId || '').trim();
  const attemptId = job.attemptId || (job.attempt && job.attempt.attemptId) || '';
  const applyLog = path.join(UPDATE_DIR, 'apply.log');

  if (phase === UPDATE_PHASES.APPLYING) {
    const receipt = readApplyReceiptForAttempt(attemptId, applyLog);
    const versionMatches = !!targetVersion && compareVersions(DAEMON_VERSION, targetVersion) === 0 &&
      (!targetBuildId || targetBuildId === DAEMON_BUILD_ID);
    if (versionMatches && (!receipt || receipt.status !== 'error')) {
      updateState.phase = UPDATE_PHASES.SUCCEEDED;
      updateState.status = 'idle';
      updateState.latest = DAEMON_VERSION;
      updateState.hasUpdate = false;
      updateState.downloaded = false;
      updateState.verified = false;
      updateState.packagePath = null;
      updateState.error = null;
      updateState.errorCode = null;
      updateState.message = '已升级到 v' + DAEMON_VERSION;
      updateState.rollbackAttempted = false;
      updateState.rollbackSucceeded = false;
      if (job.package && job.package.assetName) {
        // 保留包信息供清理器识别当前版本遗留安装包。
        updateState.assetName = job.package.assetName;
      }
      persistUpdateJob();
      log('[update] 启动对账: 更新任务已完成 当前版本 v' + DAEMON_VERSION);
      return;
    }
    if (receipt && receipt.status === 'error') {
      const rollbackAttempted = receipt.rollbackAttempted === true || receipt.rollbackSucceeded === true;
      const rolledBack = rollbackAttempted && receipt.rollbackSucceeded === true;
      const failedPhase = rolledBack
        ? UPDATE_PHASES.ROLLED_BACK
        : (rollbackAttempted || receipt.manualRequired === true
          ? UPDATE_PHASES.MANUAL_REQUIRED
          : UPDATE_PHASES.FAILED);
      applyReconciledFailure(failedPhase, receipt.error || '更新失败', {
        errorCode: receipt.errorCode || null,
        rollbackAttempted,
        rollbackSucceeded: receipt.rollbackSucceeded === true,
        attempt: Object.assign({}, job.attempt || {}, receipt),
        message: rolledBack ? '更新失败 已回滚到 v' + DAEMON_VERSION : undefined,
      });
      updateState.attempt = Object.assign({}, job.attempt || {}, receipt, {
        status: 'error',
        retryable: receipt.retryable !== false,
        manualRequired: failedPhase === UPDATE_PHASES.MANUAL_REQUIRED,
      });
      updateState.attemptId = attemptId || updateState.attemptId;
      if (targetVersion) updateState.latest = targetVersion;
      updateState.hasUpdate = !!targetVersion && compareVersions(targetVersion, DAEMON_VERSION) > 0;
      persistUpdateJob();
      log('[update] 启动对账: 上次更新失败 phase=' + failedPhase + ' error=' + (receipt.error || ''));
      return;
    }
    // 执行器仍在运行（仅 Windows 脚本会写 apply-attempt.json）：重新附着。
    if (attemptId && applyScriptProcessAlive(attemptId)) {
      updateState.phase = UPDATE_PHASES.APPLYING;
      updateState.status = 'installing';
      updateState.attemptId = attemptId;
      updateState.attempt = Object.assign({}, job.attempt || {}, receipt && receipt.status === 'installing' ? receipt : {}, {
        attemptId,
        status: 'installing',
        stage: (receipt && receipt.status === 'installing' && receipt.stage) || (job.attempt && job.attempt.stage) || 'precheck',
        deadlineAt: (receipt && receipt.deadlineAt) || (job.attempt && job.attempt.deadlineAt) || new Date(Date.now() + UPDATE_ATTEMPT_TIMEOUT_MS).toISOString(),
        retryable: true,
        manualRequired: false,
      });
      updateState.applyStage = updateState.attempt.stage;
      updateState.latest = targetVersion || updateState.latest;
      updateState.hasUpdate = !!targetVersion && compareVersions(targetVersion, DAEMON_VERSION) > 0;
      updateState.error = null;
      updateState.message = '正在安装新版本';
      persistUpdateJob();
      log('[update] 启动对账: 安装脚本仍在运行 重新附着 attempt=' + attemptId);
      watchApplyOutcome(attemptId, applyLog);
      armInstallingWatchdog(attemptId, UPDATE_ATTEMPT_TIMEOUT_MS, applyLog);
      return;
    }
    // 没有回执、执行器已结束且当前仍是旧版本：不冒充成功，也不凭空断言回滚成功。
    const rollbackAttempted = !!(job.rollback && job.rollback.attempted);
    const rollbackSucceeded = !!(job.rollback && job.rollback.succeeded);
    const failedPhase = rollbackAttempted && rollbackSucceeded
      ? UPDATE_PHASES.ROLLED_BACK
      : (rollbackAttempted ? UPDATE_PHASES.MANUAL_REQUIRED : UPDATE_PHASES.FAILED);
    applyReconciledFailure(failedPhase, '上次更新未完成 当前运行 v' + DAEMON_VERSION + ' 可重试', {
      rollbackAttempted,
      rollbackSucceeded,
      attempt: Object.assign({}, job.attempt || {}, { status: 'error', retryable: true }),
      message: rollbackSucceeded ? '更新失败 已回滚到 v' + DAEMON_VERSION : '上次更新未完成 当前运行 v' + DAEMON_VERSION,
    });
    updateState.attemptId = attemptId || updateState.attemptId;
    if (targetVersion) updateState.latest = targetVersion;
    updateState.hasUpdate = !!targetVersion && compareVersions(targetVersion, DAEMON_VERSION) > 0;
    persistUpdateJob();
    log('[update] 启动对账: 上次更新未完成 phase=' + failedPhase + ' current=' + DAEMON_VERSION);
    return;
  }

  if (phase === UPDATE_PHASES.DOWNLOADING || phase === UPDATE_PHASES.VERIFYING || phase === UPDATE_PHASES.READY) {
    if (targetVersion) updateState.latest = targetVersion;
    updateState.hasUpdate = !!targetVersion && compareVersions(targetVersion, DAEMON_VERSION) > 0;
    if (phase === UPDATE_PHASES.READY && updateState.hasUpdate) {
      const restored = restoreDownloadedUpdateState();
      if (restored) {
        updateState.phase = UPDATE_PHASES.READY;
        updateState.status = 'idle';
      } else {
        updateState.phase = UPDATE_PHASES.AVAILABLE;
        updateState.status = 'idle';
        updateState.downloaded = false;
        updateState.verified = false;
        updateState.packagePath = null;
        updateState.message = '上次下载未完成 点击立即更新可续传';
      }
    } else if (updateState.hasUpdate) {
      updateState.phase = UPDATE_PHASES.AVAILABLE;
      updateState.status = 'idle';
      updateState.message = '上次下载未完成 点击立即更新可续传';
    } else {
      updateState.phase = UPDATE_PHASES.IDLE;
      updateState.status = 'idle';
    }
    persistUpdateJob();
    return;
  }

  if (phase === UPDATE_PHASES.SUCCEEDED) {
    const versionMatches = !!targetVersion && compareVersions(DAEMON_VERSION, targetVersion) === 0 &&
      (!targetBuildId || targetBuildId === DAEMON_BUILD_ID);
    if (versionMatches) {
      updateState.phase = UPDATE_PHASES.SUCCEEDED;
      updateState.status = 'idle';
      updateState.latest = DAEMON_VERSION;
      updateState.hasUpdate = false;
      updateState.message = '已升级到 v' + DAEMON_VERSION;
    } else {
      updateState.phase = updateState.hasUpdate ? UPDATE_PHASES.AVAILABLE : UPDATE_PHASES.IDLE;
    }
    return;
  }

  if (phase === UPDATE_PHASES.ROLLED_BACK || phase === UPDATE_PHASES.FAILED || phase === UPDATE_PHASES.MANUAL_REQUIRED) {
    const rollback = job.rollback || {};
    updateState.phase = phase;
    updateState.status = 'error';
    updateState.errorCode = job.errorCode || null;
    updateState.error = job.error || updateState.error || '更新未完成';
    updateState.message = job.message || updateState.message;
    updateState.rollbackAttempted = !!rollback.attempted;
    updateState.rollbackSucceeded = rollback.succeeded === true;
    if (job.attempt) updateState.attempt = job.attempt;
    if (job.attemptId || (job.attempt && job.attempt.attemptId)) updateState.attemptId = job.attemptId || job.attempt.attemptId;
    if (targetVersion) updateState.latest = targetVersion;
    updateState.hasUpdate = !!targetVersion && compareVersions(targetVersion, DAEMON_VERSION) > 0;
    updateState.downloaded = false;
    updateState.verified = false;
    updateState.packagePath = null;
    return;
  }
}

// 更新成功后清理历史安装包与过期回滚包：保留当前待安装目标包与正在使用的包。
function cleanupCompletedUpdateArtifacts() {
  let entries;
  try {
    entries = fs.readdirSync(UPDATE_DIR);
  } catch (_) {
    return;
  }
  const activePath = updateState.packagePath ? path.resolve(updateState.packagePath) : '';
  const activeAttemptId = updateState.attemptId || '';
  const keepVersion = updateState.hasUpdate && updateState.latest && compareVersions(updateState.latest, DAEMON_VERSION) > 0
    ? String(updateState.latest).replace(/^v/i, '')
    : null;
  const prefixes = []
    .concat(releaseAssetPrefixesFor(PROFILE.id), linuxDebPrefixesFor(PROFILE.id), [packageNameFor(PROFILE.id)])
    .filter(Boolean)
    .map((item) => String(item).toLowerCase());
  const now = Date.now();
  for (const name of entries) {
    const full = path.join(UPDATE_DIR, name);
    let stat = null;
    try { stat = fs.lstatSync(full); } catch (_) { continue; }
    if (!stat.isFile()) continue;
    if (/^rollback-.+\.tar\.gz$/i.test(name)) {
      if (activeAttemptId && name.includes(activeAttemptId)) continue;
      const old = now - stat.mtimeMs > 24 * 60 * 60 * 1000;
      if (updateState.phase === UPDATE_PHASES.SUCCEEDED || old) {
        try { fs.rmSync(full, { force: true }); log('[update] 清理历史回滚包 ' + name); } catch (_) {}
      }
      continue;
    }
    if (!/\.(exe|zip|dmg|deb)$/i.test(name)) continue;
    const lower = name.toLowerCase();
    const matchesProduct = prefixes.some((prefix) =>
      lower.startsWith(prefix + '-') || lower.startsWith(prefix + '_'));
    if (!matchesProduct) continue;
    if (activePath && path.resolve(full) === activePath) continue;
    const versionMatch = name.match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
    if (!versionMatch) continue;
    const version = versionMatch[1];
    if (keepVersion && version === keepVersion) continue;
    const obsolete = compareVersions(version, DAEMON_VERSION) <= 0 || (keepVersion && version !== keepVersion);
    if (!obsolete) continue;
    try {
      fs.rmSync(full, { force: true });
      log('[update] 清理历史安装包 ' + name);
    } catch (_) {}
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
    throw new Error(`缺少 apply-update.vbs 且运行时桥接创建失败: ${e.message}`);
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

function hostnameOfUrl(value) {
  try { return new URL(String(value || '')).hostname.toLowerCase(); } catch (_) { return ''; }
}

function rememberPowerShellHost(urlOrHost) {
  const raw = String(urlOrHost || '').trim().toLowerCase();
  const host = raw.includes('://') ? hostnameOfUrl(raw) : raw;
  if (!host || updatePowerShellHosts.has(host)) return false;
  updatePowerShellHosts.add(host);
  return true;
}

// Release 页面地址只接受 https 的 github.com / cnb.cool 官方主机与发布页路径，供系统浏览器手动下载兜底。
// 未指定源时默认给 CNB 发布页：国内用户手动下载兜底不依赖 GitHub 可达性。
function releasePageUrlOf(rawUrl, sourceId) {
  const value = String(rawUrl || '').trim();
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
        (!parsed.port || parsed.port === '443') &&
        (parsed.hostname === 'github.com' || parsed.hostname === 'cnb.cool') &&
        parsed.pathname.includes('/releases')) {
      return parsed.toString();
    }
  } catch (_) {}
  return sourceId === 'github'
    ? `https://github.com/${UPDATE_REPO}/releases`
    : `https://cnb.cool/${UPDATE_CNB_REPO}/-/releases`;
}

// Node 使用自带 CA，无法验证公司代理/杀毒软件注入的证书链时，
// 退回 Windows 系统证书链（HttpWebRequest）读取响应，返回契约与 httpsGet 完全一致。
function httpsGetPowerShell(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ms = Math.max(5000, Number(timeoutMs) || UPDATE_REQ_TIMEOUT);
    const script = buildPowerShellGetScript({
      url,
      timeoutMs: ms,
      userAgent: 'WorkDaddy/' + DAEMON_VERSION,
    });
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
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
      const parsed = parsePowerShellGetOutput(code, stdout, stderr);
      if (parsed.error) return finish(reject, parsed.error);
      finish(resolve, { status: parsed.status, body: parsed.body, headers: parsed.headers });
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish(reject, new Error('系统证书链请求超时'));
    }, ms + 10000);
    if (typeof timer.unref === 'function') timer.unref();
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

// 元数据请求（Releases API 与 update-manifest.json）：优先 Node 直连；Node 证书链失败时
// 只把该主机记入系统证书链通道并本次回退，不影响其它证书正常的源。
async function httpsGetWithFallback(url, timeoutMs) {
  const host = hostnameOfUrl(url);
  if (!(IS_WIN && host && updatePowerShellHosts.has(host))) {
    try {
      return await httpsGet(url, timeoutMs);
    } catch (error) {
      if (!IS_WIN || !isCertificateError(error)) throw error;
      rememberPowerShellHost(host || url);
      log('[update] Node TLS 证书链不可用 改用系统证书链请求 ' + (host || url) + ': ' + (error.message || error));
    }
  }
  return httpsGetPowerShell(url, timeoutMs);
}

// 从 Release body 解析 SHA-256（发布时把 `SHA256: <hex>` 写进 Release notes）
function parseSha256(body) {
  if (!body) return null;
  const m = String(body).match(/SHA-?256[:：]\s*([a-fA-F0-9]{64})/);
  return m ? m[1].toLowerCase() : null;
}

// 从 Release body 解析逐文件 SHA-256（sha256sum 格式行：`<hex64>  <文件名>`）。
// 多资产发布在 notes 里逐文件给哈希，供缺少 asset.digest 的镜像源兜底校验。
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
// Windows 更新链路（GitHub Releases 元数据 + GitHub / CNB 镜像 + SHA256SUMS.txt + apply-update.ps1）
// 检查只信任 GitHub 官方 API；下载与重定向地址必须通过 validateAssetUrl；
// 下载完成后必须与 SHA256SUMS.txt 中的哈希一致，安装只允许发生在校验成功之后。
// ---------------------------------------------------------------------------

function updateCachePayload() {
  return {
    latest: updateState.latest,
    source: updateState.source,
    releaseUrl: updateState.releaseUrl || null,
    dmgUrl: updateState.dmgUrl,
    dmgSize: updateState.dmgSize,
    assetName: updateState.assetName,
    assetFromManifest: updateState.assetFromManifest === true,
    assetProfileId: updateState.assetProfileId || null,
    assetSha256: updateState.assetSha256,
    dmgSha256: updateState.dmgSha256,
    checksumsUrl: updateState.checksumsUrl,
    mirrors: Array.isArray(updateState.mirrors) ? updateState.mirrors : [],
    updateMode: updateState.updateMode === 'runtime' ? 'runtime' : 'full',
    fullUpdate: updateState.fullUpdate || null,
    notes: updateState.notes,
    publishedAt: updateState.publishedAt,
    checkedAt: updateState.checkedAt,
    // 404 冷却与检查结果一起落盘：daemon 重启后不必立刻再打一次已知没有
    // Release 的源，也避免日志/调试文件被无意义的 404 刷满。
    sourceCooldowns: updateSourceCooldowns,
  };
}

function applyCachedUpdateCheck(rawCache) {
  const cache = normalizeCachedUpdateMode(rawCache);
  const cachedLatest = String((cache && cache.latest) || '').replace(/^v/i, '');
  if (!cachedLatest) return false;
  updateState.latest = cachedLatest;
  updateState.hasUpdate = compareVersions(cachedLatest, DAEMON_VERSION) > 0;
  updateState.dmgUrl = cache.dmgUrl || null;
  updateState.dmgSize = Number(cache.dmgSize) || 0;
  updateState.assetName = cache.assetName || null;
  updateState.assetFromManifest = cache.assetFromManifest === true;
  updateState.assetProfileId = cache.assetProfileId || null;
  updateState.assetSha256 = cache.assetSha256 || null;
  updateState.dmgSha256 = cache.dmgSha256 || cache.assetSha256 || null;
  updateState.checksumsUrl = cache.checksumsUrl || null;
  // 缓存里不带镜像列表也要能工作：退化成只用当前地址重试。
  updateState.mirrors = Array.isArray(cache.mirrors) ? cache.mirrors : [];
  updateState.updateMode = cache.updateMode === 'runtime' ? 'runtime' : 'full';
  updateState.fullUpdate = updateState.updateMode === 'runtime' ? (cache.fullUpdate || null) : null;
  updateState.notes = cache.notes || '';
  updateState.publishedAt = cache.publishedAt || null;
  updateState.checkedAt = cache.checkedAt || Date.now();
  updateState.releaseUrl = releasePageUrlOf(cache.releaseUrl, cache.source || updateState.source);
  updateState.message = updateState.hasUpdate ? '发现新版本 v' + cachedLatest : '已是最新版本';
  if (!updateState.phase || updateState.phase === UPDATE_PHASES.IDLE || updateState.phase === UPDATE_PHASES.CHECKING) {
    updateState.phase = updateState.hasUpdate ? UPDATE_PHASES.AVAILABLE : UPDATE_PHASES.IDLE;
  }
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
  cache = normalizeCachedUpdateMode(cache);
  const assetName = path.basename(String(cache.assetName || ''));
  if (!assetName || !/\.(exe|zip|dmg|deb)$/i.test(assetName)) return false;
  // 只恢复「本产品资产名 + 确实高于当前版本」的包。共享 WBSWITCH_DATA_DIR、
  // 便携版残留或已装完的旧缓存都不能被当成待安装更新，否则会误覆盖安装目录。
  const cachedLatest = String(cache.latest || '').replace(/^v/i, '');
  if (!cachedLatest || semverCompare(cachedLatest, DAEMON_VERSION) <= 0) return false;
  // Linux deb 资产名是 <资产前缀>_<版本>_<架构>.deb，与 Windows/macOS 的
  // <前缀>- 不同，必须按产品前缀白名单分别校验；Windows 现行资产名是统一后缀
  // （WorkDaddy-AI-Setup-…），历史旧名（WorkDaddy / 小写包名）也必须继续识别。
  const lowerAssetName = assetName.toLowerCase();
  // 清单选择的安装包按 assetProfileId 精确归属本产品，不再依赖资产名前缀；
  // 历史 Release（无清单）仍按前缀白名单校验。
  const manifestMatch = cache.assetFromManifest === true && cache.assetProfileId === PROFILE.id;
  const matchesProfile = releaseAssetPrefixesFor(PROFILE.id)
    .some((prefix) => lowerAssetName.startsWith(prefix.toLowerCase() + '-')) ||
    linuxDebPrefixesFor(PROFILE.id).some((prefix) => lowerAssetName.startsWith(prefix.toLowerCase() + '_')) ||
    manifestMatch;
  if (!matchesProfile) return false;
  const expectedSha = normalizeAssetSha256(cache.assetSha256) || normalizeAssetSha256(cache.dmgSha256);
  if (!expectedSha) return false;
  // 下载器把远端资产统一落盘为 <packageName>-<版本><ext>，与远端资产名不一定
  // 相同（例如远端 WorkDaddy-AI-Setup-… 落盘为 workdaddy-ai-5.2.0.16.exe）。
  const candidates = [path.join(UPDATE_DIR, assetName)];
  if (cachedLatest) {
    const extMatch = assetName.match(/\.(exe|zip|dmg|deb)$/i);
    const ext = extMatch ? '.' + extMatch[1].toLowerCase() : '';
    if (ext) {
      const derived = (packageNameFor(PROFILE.id)) + '-' + cachedLatest + ext;
      if (!candidates.includes(path.join(UPDATE_DIR, derived))) candidates.push(path.join(UPDATE_DIR, derived));
    }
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
      updateState.phase = UPDATE_PHASES.READY;
      updateState.message = '安装包已就绪 校验通过';
      if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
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
    log('[update] 磁盘上的更新包哈希不匹配 已删除: ' + path.basename(finalPath));
    updateDebug('download-restore-invalid', { assetName: path.basename(finalPath) });
  }
  return false;
}

// 404 表示该源上没有可供检查的 Release，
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
  // 同一版本刚回滚过轻量更新时，即使还在 60 秒检查冷却里也先把状态切到完整包，
  // 面板拿到的 assetName / updateMode 立刻就是完整安装包。
  switchUnavailableRuntimeToFull('check');
  const sinceLastCheck = Date.now() - (updateState.lastCheckAttemptAt || updateState.checkedAt || 0);
  // 非强制请求复用 6 小时缓存；即使 force=1（手动点检查）也至少间隔 60 秒，
  // 避免用户反复开关「关于」面板时每次都打 GitHub API 触发未认证限流。
  // lastCheckAttemptAt 在失败时同样更新，网络故障也不会在每次打开面板时重试。
  if (updateState.latest && sinceLastCheck < (force ? UPDATE_FORCE_MIN_INTERVAL : UPDATE_CHECK_INTERVAL)) {
    return Promise.resolve(updateState);
  }
  updateState.status = 'checking';
  updateState.phase = UPDATE_PHASES.CHECKING;
  updateState.message = '正在检查更新';
  updateState.error = null;
  updateState.errorCode = null;
  updateState.lastCheckAttemptAt = Date.now();
  const order = updateSourceOrder();
  updateDebug('check-start', {
    force: !!force,
    current: DAEMON_VERSION,
    sources: order.map((source) => source.id),
    portable: IS_PORTABLE_WIN,
  });
  let emptySources = 0;
  const attempts = order.map((source, orderIndex) => {
    const fetchRelease = () => httpsGetFollow(source.api, UPDATE_REQ_TIMEOUT);
    return fetchRelease()
      .then(({ status, body }) => {
        if (status !== 200) {
          throw new Error(source.id + ' Releases API ' + status + (status === 404 ? ' 仓库暂无 Release' : status === 403 ? ' 请求被限流' : ''));
        }
        let release;
        try {
          release = JSON.parse(body);
        } catch (_) {
          throw new Error(source.id + ' Releases 响应解析失败');
        }
        return applyMirrorCandidates(source, release, orderIndex);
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
    .then((groups) => {
      const candidates = groups.flatMap((group) => Array.isArray(group) ? group : [group]).filter(Boolean);
      const latestCandidate = selectBestUpdateCandidate(candidates);
      if (!latestCandidate) {
        if (emptySources >= order.length) {
          // 所有源都明确返回 404：说明当前没有任何可见 Release。不能沿用旧缓存继续
          // 报「发现新版本」，否则红点常亮、点下载必然 404；按已是最新处理，等源恢复后自动重新发现。
          updateState.latest = DAEMON_VERSION;
          updateState.hasUpdate = false;
          updateState.jobId = null;
          updateState.rollbackAttempted = false;
          updateState.rollbackSucceeded = false;
          updateState.dmgUrl = null;
          updateState.dmgSize = 0;
          updateState.assetName = null;
          updateState.assetFromManifest = false;
          updateState.assetProfileId = null;
          updateState.assetSha256 = null;
          updateState.dmgSha256 = null;
          updateState.checksumsUrl = null;
          updateState.mirrors = [];
          updateState.notes = '';
          updateState.checkedAt = Date.now();
          updateState.status = 'idle';
          updateState.phase = UPDATE_PHASES.IDLE;
          updateState.error = null;
          updateState.errorCode = null;
          updateState.lastCheckError = null;
          updateState.message = '已是最新版本';
          try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
          if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
          log('[update] 所有更新源均暂无 Release 按已是最新版本处理');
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
      const latest = latestCandidate.latest;
      const checksumsAsset = (selectedCandidate.rel.assets || []).find((item) =>
        item && item.name === 'SHA256SUMS.txt' &&
        typeof item.browser_download_url === 'string' &&
        item.browser_download_url.startsWith(selectedCandidate.source.downloadRoot + '/') &&
        validateAssetUrl(item.browser_download_url)
      ) || null;
      const runtime = IS_WIN && !IS_PORTABLE_WIN && selectedAsset &&
        windowsRuntimePatchSupported() &&
        selectedCandidate.runtime && selectedCandidate.runtime.asset ? selectedCandidate.runtime : null;
      // 轻量包不携带启动器/内置 Node/更新脚本/图标：目标版本保护文件哈希与本地
      // 安装目录不一致（或旧清单没有保护指纹）时，直接回退完整 Setup 包。
      const runtimeProtectedOk = !!(runtime && verifyRuntimeProtected(WORKDADDY_DIR_WIN, runtime.runtimeProtected));
      const runtimeBlocked = !!(runtime && (runtimeFallbackBlocked(latest) || !runtimeProtectedOk));
      const useRuntime = !!(runtime && !runtimeBlocked);
      const primaryAssetName = useRuntime
        ? runtime.asset.name
        : (selectedAsset ? selectedAsset.name : null);
      const previousLatest = updateState.latest;
      const previousAssetName = updateState.assetName;
      const sameDownloadedPackage = updateState.downloaded && updateState.verified &&
        updateState.packagePath && fs.existsSync(updateState.packagePath) &&
        previousLatest === latest && previousAssetName === primaryAssetName;
      const fullMirrors = buildUpdateMirrors(candidates, selectedCandidate, selectedAsset);
      const checksumsUrl = checksumsAsset ? checksumsAsset.browser_download_url : null;
      const fullUpdate = selectedAsset ? {
        assetName: selectedAsset.name,
        dmgUrl: selectedCandidate.dmgUrl,
        dmgSize: Number(selectedCandidate.dmgSize) || 0,
        assetSha256: selectedCandidate.dmgSha256 || null,
        dmgSha256: selectedCandidate.dmgSha256 || null,
        assetFromManifest: selectedCandidate.assetFromManifest === true,
        assetProfileId: PROFILE.id,
        checksumsUrl,
        mirrors: fullMirrors,
      } : null;
      updateState.latest = latest;
      updateState.hasUpdate = semverCompare(latest, DAEMON_VERSION) > 0;
      updateState.source = selectedCandidate.source.id;
      // 所有本次正常返回 Release 的源都解除 404 冷却（可能不是最终被选中的那个）。
      for (const candidate of candidates) {
        if (candidate && candidate.source) delete updateSourceCooldowns[candidate.source.id];
      }
      updateState.releaseUrl = releasePageUrlOf(selectedCandidate.rel.html_url, selectedCandidate.source.id);
      updateState.notes = String(latestCandidate.rel.body || '').slice(0, 4000);
      updateState.publishedAt = selectedCandidate.rel.published_at || selectedCandidate.rel.created_at || null;
      updateState.assetName = primaryAssetName;
      updateState.assetFromManifest = !!(selectedAsset && (useRuntime || selectedCandidate.assetFromManifest));
      updateState.assetProfileId = selectedAsset ? PROFILE.id : null;
      updateState.dmgUrl = useRuntime ? runtime.url : selectedCandidate.dmgUrl;
      updateState.dmgSize = useRuntime ? (Number(runtime.size) || 0) : (Number(selectedCandidate.dmgSize) || 0);
      updateState.checksumsUrl = useRuntime ? null : checksumsUrl;
      updateState.mirrors = useRuntime ? buildRuntimeMirrors(candidates, selectedCandidate) : fullMirrors;
      updateState.assetSha256 = (useRuntime ? runtime.sha256 : selectedCandidate.dmgSha256) ||
        (sameDownloadedPackage ? updateState.assetSha256 : null);
      updateState.dmgSha256 = updateState.assetSha256;
      updateState.updateMode = useRuntime ? 'runtime' : 'full';
      updateState.fullUpdate = useRuntime ? fullUpdate : null;
      if (!sameDownloadedPackage) {
        updateState.downloaded = false;
        updateState.verified = false;
        updateState.packagePath = null;
      }
      updateState.checkedAt = Date.now();
      updateState.status = 'idle';
      updateState.phase = updateState.hasUpdate
        ? (sameDownloadedPackage ? UPDATE_PHASES.READY : UPDATE_PHASES.AVAILABLE)
        : UPDATE_PHASES.IDLE;
      updateState.errorCode = null;
      updateState.lastCheckError = null;
      updateState.rollbackAttempted = false;
      updateState.rollbackSucceeded = false;
      if (!updateState.hasUpdate || !sameDownloadedPackage) updateState.jobId = crypto.randomUUID();
      if (!updateState.hasUpdate) {
        updateState.message = '已是最新版本';
      } else if (!selectedAsset) {
        updateState.message = '发现新版本 v' + latest + ' 但没有适用于当前版本和平台的安装包';
      } else if (sameDownloadedPackage) {
        updateState.message = '安装包已就绪 校验通过';
      } else {
        updateState.message = '发现新版本 v' + latest;
      }
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
      log(`[update] 检查完成: source=${updateState.source} latest=${latest} hasUpdate=${updateState.hasUpdate} asset=${updateState.assetName || 'none'} mode=${updateState.updateMode} (current=${DAEMON_VERSION})`);
      updateDebug('check-result', {
        source: updateState.source,
        current: DAEMON_VERSION,
        latest,
        hasUpdate: updateState.hasUpdate,
        assetName: updateState.assetName,
        assetSize: updateState.dmgSize,
        hasChecksums: !!updateState.checksumsUrl,
        publishedAt: updateState.publishedAt,
        updateMode: updateState.updateMode,
        runtimeBlocked,
      });
      return updateState;
    })
    .catch((error) => {
      updateState.status = 'idle';
      updateState.error = error.message;
      updateState.lastCheckError = error.message;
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
      updateState.phase = updateState.hasUpdate
        ? (updateState.downloaded && updateState.verified && updateState.packagePath ? UPDATE_PHASES.READY : UPDATE_PHASES.AVAILABLE)
        : UPDATE_PHASES.IDLE;
      // 失败也要落盘：否则本次产生的 404 冷却在 daemon 重启后丢失，又会重打已知无效的源。
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
      return updateState;
    })
    .finally(() => { updateCheckPromise = null; });
  return updateCheckPromise;
}

// 仅从白名单域下载，自动跟随 GitHub / CNB 302，硬限制单个文件大小。
// 系统证书链下载：PowerShell HttpWebRequest 用 Windows 证书存储过公司代理/杀软根证书，
// 脚本逻辑由 update-service.buildPowerShellDownloadScript 统一生成（支持续传、逐跳白名单、
// 206/Content-Length 对齐与状态码校验），这里负责落盘字节计数与按退出码清理残卷。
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
    let stallTimer = null;
    const stallMs = Math.max(500, Number(opts.stallTimeoutMs) ||
      (typeof UPDATE_STALL_TIMEOUT === 'number' ? UPDATE_STALL_TIMEOUT : 90000));
    const stallTick = Math.min(1000, Math.max(100, Math.floor(stallMs / 3)));
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (stallTimer) clearTimeout(stallTimer);
      fn(value);
    };
    const removePartial = () => {
      try { fs.rmSync(dest, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
    };
    const script = buildPowerShellDownloadScript({
      dest,
      existing,
      maxBytes,
      url,
      userAgent: 'WorkDaddy/' + DAEMON_VERSION,
    });
    let child;
    try {
      child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
    } catch (error) {
      return finish(reject, error);
    }
    // JS 侧无数据看门狗：与 Node 下载一致按「磁盘字节数是否变化」判定停滞。
    // 慢速滴流或 PowerShell 子进程自身挂起时不触发 ReadWriteTimeout，靠这里掐断并保留 .part 续传。
    let lastSize = existing;
    let lastChangeAt = Date.now();
    const checkStall = () => {
      if (settled) return;
      let size = lastSize;
      try {
        const st = fs.statSync(dest);
        if (st.isFile()) size = st.size;
      } catch (_) {}
      if (size !== lastSize) {
        lastSize = size;
        lastChangeAt = Date.now();
        if (typeof opts.onProgress === 'function') {
          try { opts.onProgress(size, 0); } catch (_) {}
        }
      } else if (Date.now() - lastChangeAt >= stallMs) {
        try { child.kill(); } catch (_) {}
        return finish(reject, new Error('系统证书链下载停滞超过 ' + Math.round(stallMs / 1000) + ' 秒'));
      }
      stallTimer = setTimeout(checkStall, stallTick);
    };
    // 不 unref：进行中的下载计时器应保持事件循环存活，所有收尾路径都会在 finish 里 clearTimeout。
    stallTimer = setTimeout(checkStall, stallTick);
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      let stat = null;
      try { stat = fs.statSync(dest); } catch (_) {}
      const size = stat && stat.isFile() ? stat.size : 0;
      // 脚本已做逐跳白名单，最终地址仍由 JS validateAssetUrl 复核（双保险）。
      // 只有完整下载才 resolve；传输中断即使已写部分字节也 reject 交给上层续传重试。
      const result = interpretPowerShellDownloadResult({ code, stdout, stderr, size, maxBytes });
      if (!result.ok) {
        if (result.deleteFile) removePartial();
        const error = new Error(result.error);
        if (result.fatal) error.fatal = true;
        return finish(reject, error);
      }
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress(result.size, result.totalBytes); } catch (_) {}
      }
      finish(resolve, { size: result.size, totalBytes: result.totalBytes, resumed: result.resumed });
    });
  });
}

async function downloadAssetWithFallback(url, dest, options) {
  const host = hostnameOfUrl(url);
  if (IS_WIN && host && updatePowerShellHosts.has(host)) {
    return downloadUrlToFilePowerShell(url, dest, options);
  }
  try {
    return await downloadUrlToFile(url, dest, options);
  } catch (error) {
    if (!IS_WIN || !isCertificateError(error)) throw error;
    const failingHost = (error && error.updateHost) || host || url;
    rememberPowerShellHost(failingHost);
    // 初始主机与跳转后 CDN 主机一起记忆：避免下次同一镜像下载先撞一次注定失败的 Node TLS。
    if (host) rememberPowerShellHost(host);
    log('[update] Node TLS 证书链不可用 改用系统证书链下载 ' + String(failingHost) + ': ' + (error.message || error));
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
    const isPart = /\.part$/i.test(name) || /\.part\.json$/i.test(name);
    const isTempDir = /^download-/i.test(name);
    if (!isPart && !isTempDir) continue;
    if (isPart && keep.has(name)) continue;
    if (/\.part\.json$/i.test(name) && keep.has(name.replace(/\.json$/i, ''))) continue;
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
              return fail(new Error('续传位置不匹配 本地 ' + existing + ' 字节 已丢弃重下'), false);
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
            return fail(new Error('更新包超过大小限制 500MB'), false);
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
            if (received > maxBytes) return abort(new Error('更新包超过大小限制 500MB'), false);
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
      req.on('error', (error) => {
        if (error && typeof error === 'object' && isCertificateError(error)) {
          try { error.updateHost = new URL(current).hostname.toLowerCase(); } catch (_) {}
        }
        fail(error, true);
      });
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
  // 上次轻量更新失败回滚后（或本地脚本不支持轻量模式）直接改成下载完整安装包，
  // 不能复用残留的 Runtime zip 再次撞同一个失败版本。
  switchUnavailableRuntimeToFull('download');
  updateDownloadPromise = Promise.resolve()
    .then(() => downloadUpdateWindowsInternal())
    .catch((error) => {
      // 轻量包下载失败（网络中断/镜像缺文件/哈希不符）不把用户卡死：
      // 自动切回同一版本的完整安装包重新下载，复用现有完整更新链路。
      if (updateState.updateMode === 'runtime' && updateState.fullUpdate) {
        log('[update] 轻量更新包下载失败 自动回退完整安装包: ' + (error && error.message ? error.message : error));
        updateDebug('runtime-download-fallback', {
          latest: updateState.latest,
          error: error && error.message ? error.message : String(error),
        });
        if (switchUpdateStateToFull()) return downloadUpdateWindowsInternal();
      }
      throw error;
    })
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
    throw new Error('没有可下载的更新包 请重新检查更新');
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
    throw new Error('发布缺少 SHA256SUMS.txt 也没有可用的 SHA-256 无法校验更新包');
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
    updateState.phase = 'downloading';
    updateState.message = '正在下载校验文件';
    if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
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
        const checksumSha = fetched.map[assetName];
        // 发布清单里的 SHA-256 与已缓存哈希是权威值：SHA256SUMS 只用于补齐缺失摘要，
        // 不一致时保留权威值并留下诊断记录，不能用它覆盖清单校验值。
        if (!expectedSha) {
          expectedSha = checksumSha;
        } else if (checksumSha && expectedSha !== checksumSha) {
          log('[update] SHA256SUMS 与发布清单/缓存哈希不一致 以清单哈希为准');
          updateDebug('checksum-manifest-mismatch', { assetName, manifestSha: expectedSha, sumsSha: checksumSha });
        }
        if (checksumsUrls.length > 1) {
          updateDebug('checksums-source', { url: fetched.url, candidates: checksumsUrls.length });
        }
      } catch (error) {
        // 离线/限流时取不到 SHA256SUMS，但上次检查已经把哈希缓存下来：
        // 只要缓存哈希还在，就仍然能校验已下载的包，不该让 40MB 白下。
        if (!expectedSha) throw error;
        log('[update] 取校验文件失败 改用上次缓存的 SHA-256 校验: ' + (error && error.message ? error.message : error));
      }
    } else {
      log('[update] 发布没有 SHA256SUMS.txt 改用 release notes 里的 SHA-256 校验');
    }
    updateState.assetSha256 = expectedSha;

    // 各更新源各自公布校验值；即使镜像理论上字节一致，每个镜像也只认「自己来源」
    // 公布的 SHA-256：换源后不得再拿另一个源的哈希校验，
    // 也不得把一个源下载了一半的残卷接到另一个源的字节后面续传。
    const shaOf = (value) => /\b[a-f0-9]{64}\b/i.test(String(value || ''))
      ? String(value).trim().toLowerCase()
      : null;
    // 没有清单哈希的镜像：按顺序补取它自己来源的 SHA256SUMS.txt，取不到再退回主校验值。
    for (const mirror of mirrors) {
      if (shaOf(mirror.sha256) || !mirror.checksumsUrl || mirror.checksumsUrl === checksumsUrls[0]) continue;
      if (checksumsUrls.includes(mirror.checksumsUrl)) {
        try {
          const own = await downloadChecksumsMap(checksumsTemp, [mirror.checksumsUrl], assetName);
          mirror.sha256 = shaOf(own.map[assetName]);
        } catch (_) {}
      }
    }
    for (const mirror of mirrors) {
      if (mirror.checksumsUrl && mirror.checksumsUrl === checksumsUrls[0] && !shaOf(mirror.sha256)) {
        mirror.sha256 = expectedSha;
      }
    }
    const mirrorShaOf = (mirror) => shaOf(mirror && mirror.sha256) || expectedSha;
    const knownShas = Array.from(new Set([expectedSha, ...mirrors.map(mirrorShaOf)].filter(Boolean)));
    if (knownShas.length > 1) {
      log('[update] 各更新源公布的安装包哈希不一致 将按各源自己的校验值分别校验 ' + knownShas.length + ' 组');
      updateDebug('mirror-hash-divergence', { assetName, hashes: knownShas.length });
    }
    const shaOfFile = (file) => {
      for (const sha of knownShas) {
        if (verifySha256(file, sha)) return sha;
      }
      return null;
    };
    // 残卷来源记录：<asset>.part.json 保存当前 .part 属于哪一组哈希，跨源换组时直接丢弃残卷。
    const partOriginPath = partPath + '.json';
    const readPartOrigin = () => {
      try { return shaOf(JSON.parse(fs.readFileSync(partOriginPath, 'utf8')).sha256); } catch (_) { return null; }
    };
    const dropPartial = () => {
      for (const file of [partPath, partOriginPath]) {
        try { fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 50 }); } catch (_) {}
      }
    };
    if (partialBytes() <= 0) dropPartial();

    const cachedFinalSha = fs.existsSync(finalPath) ? shaOfFile(finalPath) : null;
    if (cachedFinalSha) {
      expectedSha = cachedFinalSha;
      updateState.assetSha256 = expectedSha;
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
      updateState.phase = 'ready';
      updateState.message = '安装包已就绪 校验通过';
      if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
      updateDebug('download-cache-hit', { assetName, size, sha256: expectedSha });
      return finalPath;
    }
    if (fs.existsSync(finalPath)) {
      try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
    }
    // 残留的 .part 若已经超过所有源声明的包大小（换过版本的旧包），先丢掉再下。
    const declaredMaxSize = Math.max(expectedTotal, ...mirrors.map((item) => Number(item.size) || 0));
    if (declaredMaxSize && partialBytes() > declaredMaxSize) {
      dropPartial();
    }

    const resumedFrom = partialBytes();
    updateState.status = 'downloading';
    updateState.message = resumedFrom > 0
      ? '正在下载安装包 从 ' + formatMegabytes(resumedFrom) + ' 处续传'
      : '正在下载安装包';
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
      // SHA-256 校验放进重试环内：某源返回 HTML 跳转页/错误页或截断内容导致哈希不符时，
      // 删掉毒化的 .part 并轮换到下一个源重下，而不是跳出循环直接终结更新。
      const maxAttempts = Math.max(UPDATE_DOWNLOAD_ATTEMPTS, mirrors.length * 2);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const mirror = mirrors[(attempt - 1) % mirrors.length];
        const mirrorSha = mirrorShaOf(mirror);
        if (Number(mirror.size) > 0) expectedTotal = Number(mirror.size);
        // 残卷不属于当前镜像这一组哈希时不能续传，否则两份不同字节拼在一起永远校验失败。
        const partOrigin = readPartOrigin();
        if (partialBytes() > 0 && partOrigin && partOrigin !== mirrorSha) {
          log('[update] 残卷与源 ' + mirror.source + ' 的安装包不是同一份 已丢弃 ' + formatMegabytes(partialBytes()) + ' 重新下载');
          updateDebug('download-part-discarded', { source: mirror.source, bytes: partialBytes() });
          dropPartial();
        }
        try { fs.writeFileSync(partOriginPath, JSON.stringify({ sha256: mirrorSha })); } catch (_) {}
        if (attempt > 1) {
          const at = partialBytes();
          updateState.status = 'downloading';
          updateState.message = '下载中断 正在重试 ' + attempt + '/' + maxAttempts
            + ' 源 ' + mirror.source
            + (at > 0 ? ' 从 ' + formatMegabytes(at) + ' 处续传' : '');
          updateDebug('download-retry', { attempt, source: mirror.source, resumeFrom: at, error: lastError && lastError.message });
          await new Promise((r) => setTimeout(r, Math.min(5000, 1500 * (attempt - 1))));
        }
        try {
          await downloadAssetWithFallback(mirror.url, partPath, {
            maxBytes: UPDATE_MAX_DOWNLOAD_BYTES,
            resume: true,
            onResumeReset: (bytes) => log('[update] 服务端未返回 206 丢弃已下载 ' + bytes + ' 字节重下'),
          });
          updateState.status = 'verifying';
          updateState.phase = 'verifying';
          const downloadedStat = fs.statSync(partPath);
          if (!downloadedStat.isFile() || downloadedStat.size <= 0) {
            throw new Error('下载的安装包为空');
          }
          const matchedSha = shaOfFile(partPath);
          if (!matchedSha) {
            dropPartial();
            throw new Error('SHA-256 校验失败 已删除损坏的安装包');
          }
          expectedSha = matchedSha;
          updateState.assetSha256 = expectedSha;
          lastError = null;
          if (attempt > 1) log('[update] 换源下载成功: ' + mirror.source);
          break;
        } catch (error) {
          lastError = error;
          if (error && error.fatal) throw error;
          log('[update] 下载失败 第 ' + attempt + '/' + maxAttempts + ' 次 源 ' + mirror.source + ' '
            + (error && error.message ? error.message : error));
          updateDebug('download-attempt-failed', {
            attempt,
            source: mirror.source,
            error: error && error.message ? error.message : String(error),
            keptBytes: partialBytes(),
          });
          if (attempt >= maxAttempts) throw error;
          if (mirrors.length > 1) {
            const next = mirrors[attempt % mirrors.length];
            if (next.source !== mirror.source) {
              log('[update] ' + mirror.source + ' 不可用 改用 ' + next.source + ' 上的同一安装包');
              updateDebug('download-mirror-switch', { from: mirror.source, to: next.source, error: error && error.message });
            }
          }
        }
      }
    } finally {
      sampler.stop();
    }

    updateState.status = 'verifying';
    updateState.phase = 'verifying';
    updateState.progress = 100;
    updateState.message = '校验安装包';
    const stat = fs.statSync(partPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error('下载的安装包为空');
    }
    // 下载循环退出前已对 partPath 做过完整 SHA-256 校验，这里只做原子改名，避免整包重复读盘。
    try { fs.rmSync(finalPath, { force: true }); } catch (_) {}
    fs.renameSync(partPath, finalPath);
    try { fs.rmSync(partOriginPath, { force: true }); } catch (_) {}

    updateState.downloaded = true;
    updateState.verified = true;
    updateState.packagePath = finalPath;
    updateState.progress = 100;
    updateState.downloadedBytes = stat.size;
    updateState.totalBytes = stat.size;
    updateState.downloadRate = 0;
    updateState.etaSeconds = 0;
    updateState.status = 'idle';
    updateState.phase = 'ready';
    updateState.message = '安装包已就绪 校验通过';
    log(`[update] 下载并校验完成 ${assetName} sha256=${expectedSha}`);
    updateDebug('download-verified', { assetName, size: stat.size, sha256: expectedSha });
    // 把哈希一起缓存：下次 daemon 重启、或离线取不到 SHA256SUMS 时，
    // 仍能校验已下载的包并直接安装，不用重下 40MB。
    try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
    if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
    return finalPath;
  } catch (error) {
    updateState.status = 'error';
    updateState.phase = 'failed';
    updateState.error = error && error.message ? error.message : String(error);
    updateState.errorCode = 'download-failed';
    updateState.message = '更新包下载或校验失败';
    // 失败时不要假装「什么都没有」：把已保留的字节数报给面板，让用户知道可以续传。
    const kept = partialBytes();
    if (kept > 0) {
      updateState.downloadedBytes = kept;
      if (!updateState.totalBytes) updateState.totalBytes = expectedTotal || 0;
      updateState.message = '下载中断 已保留 ' + formatMegabytes(kept) + ' 点重试可从中断处续传';
    }
    log(`[update] 下载失败 ${assetName}: ${updateState.error}`);
    updateDebug('download-error', { assetName, error: updateState.error, keptBytes: kept });
    if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
    throw error;
  }
}

function applyUpdateWindows() {
  if (updateApplyPromise) return updateApplyPromise;
  updateApplyPromise = Promise.resolve()
    .then(() => applyUpdateWindowsInternal())
    .catch((error) => {
      // applyUpdateWindowsInternal 在 spawn 安装脚本前抛错（包格式无效、SHA-256 复核失败、
      // 进程枚举失败等）时脚本从未启动，安装目录未被改动。此时若仍处于轻量模式，
      // 记录该版本轻量包失败标记并切到完整安装包，避免用户点「重试」反复撞同一个坏轻量包。
      if (updateState.updateMode === 'runtime' && updateState.fullUpdate) {
        writeRuntimeFallbackMarker(updateState.latest);
        if (switchUpdateStateToFull()) {
          log('[update] 轻量更新安装前置校验失败 已切回完整安装包重试');
          updateDebug('runtime-apply-fallback', {
            latest: updateState.latest,
            error: error && error.message ? error.message : String(error),
          });
        }
      }
      throw error;
    })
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
  rollbackAttempted: 'boolean',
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
      const previousStage = updateState.applyStage;
      updateState.attempt = Object.assign({}, updateState.attempt, receipt);
      if (receipt.stage && updateState.applyStage !== receipt.stage) {
        updateState.applyStage = receipt.stage;
        updateDebug('apply-stage', { attemptId, stage: receipt.stage });
      }
      if (receipt.status === 'error') {
        clearInterval(timer);
        const rollbackAttempted = receipt.rollbackAttempted === true || receipt.rollbackSucceeded === true;
        const rollbackSucceeded = receipt.rollbackSucceeded === true;
        const failurePhase = rollbackAttempted && rollbackSucceeded
          ? UPDATE_PHASES.ROLLED_BACK
          : (rollbackAttempted || receipt.manualRequired === true
            ? UPDATE_PHASES.MANUAL_REQUIRED
            : UPDATE_PHASES.FAILED);
        updateState.attempt = Object.assign({}, updateState.attempt, receipt, {
          status: 'error',
          retryable: failurePhase === UPDATE_PHASES.FAILED || receipt.retryable === true,
          manualRequired: failurePhase === UPDATE_PHASES.MANUAL_REQUIRED,
        });
        updateState.status = 'error';
        updateState.phase = failurePhase;
        updateState.errorCode = receipt.errorCode || null;
        updateState.rollbackAttempted = rollbackAttempted;
        updateState.rollbackSucceeded = rollbackSucceeded;
        updateState.error = receipt.error || '安装脚本执行失败';
        updateState.message = failurePhase === UPDATE_PHASES.ROLLED_BACK
          ? '更新失败 已回滚到 v' + DAEMON_VERSION
          : '安装失败 ' + updateState.error;
        persistUpdateJob();
        log('[update] 安装脚本报告失败 attempt=' + attemptId + ' phase=' + failurePhase + ': ' + updateState.error);
        updateDebug('apply-script-failed', {
          attemptId,
          phase: failurePhase,
          error: updateState.error,
          errorCode: receipt.errorCode || null,
          rollbackAttempted,
          rollbackSucceeded,
          retryable: updateState.attempt.retryable,
          manualRequired: updateState.attempt.manualRequired,
        });
        return;
      }
      if (receipt.status === 'done') {
        clearInterval(timer);
        updateState.applyStage = 'done';
        persistUpdateJob();
        updateDebug('apply-script-done', { attemptId });
        return;
      }
      if (receipt.status === 'installing' && receipt.stage && receipt.stage !== previousStage) {
        persistUpdateJob();
      }
    }
    if (tail.includes('FAILED attempt=' + attemptId)) {
      clearInterval(timer);
      const line = tail.split(/\r?\n/).reverse().find((item) => item.includes('FAILED attempt=' + attemptId)) || '';
      const reason = (line.split('error=')[1] || '').trim() || '安装脚本执行失败';
      updateState.status = 'error';
      updateState.phase = UPDATE_PHASES.FAILED;
      updateState.errorCode = 'install-failed';
      updateState.error = reason;
      updateState.message = '安装失败 ' + reason;
      persistUpdateJob();
      log('[update] 安装脚本报告失败 attempt=' + attemptId + ': ' + reason);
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
        updateState.phase = UPDATE_PHASES.MANUAL_REQUIRED;
        updateState.errorCode = 'no-receipt';
        updateState.message = '安装脚本未能启动';
        updateState.error = '安装脚本未能启动 可能被安全软件拦截 请将 WorkDaddy 加入安全软件白名单后重试 '
          + '或手动运行更新目录中的安装包 ' + (updateState.packagePath || UPDATE_DIR);
        persistUpdateJob();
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
          log('[update] 安装脚本越过截止时间仍存活 最多再等待 ' + Math.round(APPLY_SCRIPT_GRACE_MS / 60000) + ' 分钟');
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
      updateState.phase = UPDATE_PHASES.MANUAL_REQUIRED;
      updateState.errorCode = 'script-still-running';
      updateState.message = '安装脚本仍在运行 需手动处理';
      updateState.error = '安装脚本超过截止时间后仍存活 面板已停止等待 请查看安装日志或手动结束该进程后再重试';
      updateState.scriptStillRunning = { attemptId, since: Date.now(), graceMs: APPLY_SCRIPT_GRACE_MS };
      persistUpdateJob();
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
    updateState.phase = UPDATE_PHASES.FAILED;
    updateState.errorCode = 'timeout';
    updateState.message = '安装超时';
    updateState.error = '安装脚本在 ' + Math.round(limit / 1000)
      + ' 秒内没有完成 可能被安全软件拦截 请查看安装日志或手动运行安装包';
    persistUpdateJob();
    log('[update] 安装超时 attempt=' + attemptId);
    updateDebug('apply-timeout', { attemptId, limitMs: limit });
  }, 5000);
  if (timer.unref) timer.unref();
}

function markApplyPreflightFailure(errorMessage, messageText, errorCode) {
  updateState.status = 'error';
  updateState.phase = UPDATE_PHASES.FAILED;
  updateState.error = errorMessage;
  updateState.errorCode = errorCode || 'preflight-error';
  updateState.message = messageText || '无法开始安装';
  updateState.rollbackAttempted = false;
  updateState.rollbackSucceeded = false;
  try { persistUpdateJob(); } catch (_) {}
}

async function applyUpdateWindowsInternal() {
  // 安装任务的 API 层互斥：脚本已经启动后 updateApplyPromise 就 resolve 了，
  // 连点两次会再 spawn 一个 apply-update.ps1，两个脚本同时移动同一个目录必然互毁。
  if (updateState.status === 'installing' && updateState.attemptId) {
    log('[update] 已有安装任务在执行 attempt=' + updateState.attemptId + ' 忽略重复请求');
    updateDebug('apply-duplicate-ignored', { attemptId: updateState.attemptId });
    return {
      ok: true,
      started: false,
      alreadyRunning: true,
      status: 'installing',
      attemptId: updateState.attemptId,
      message: '安装已在进行中 无需重复点击',
    };
  }
  // 宽限用尽后状态会退回 error，但旧脚本可能仍在运行；此时放行新的 apply-update
  // 会并发两个安装器互毁。只有回执进程确实不在（含 attemptId 不匹配）才解除拦截；
  // 进程仍存活就继续 manualRequired 拒绝，不能按 PID 复用猜测放行。
  const stillRunning = updateState.scriptStillRunning;
  if (stillRunning) {
    if (applyScriptProcessAlive(stillRunning.attemptId)) {
      log('[update] 上一次安装脚本仍在运行 attempt=' + stillRunning.attemptId + ' 拒绝并发启动');
      updateDebug('apply-script-still-running-ignored', { attemptId: stillRunning.attemptId });
      return {
        ok: true,
        started: false,
        alreadyRunning: true,
        status: 'error',
        manualRequired: true,
        attemptId: stillRunning.attemptId,
        message: '上一次安装脚本仍在运行 请结束该进程或重启客户端后再试',
      };
    }
    log('[update] 安装脚本已结束 解除并发拦截 attempt=' + stillRunning.attemptId);
    updateDebug('apply-script-liveness-cleared', { attemptId: stillRunning.attemptId });
    updateState.scriptStillRunning = null;
  }
  // 回滚标记存在时不得再次应用同一个轻量包：切到完整包后需要重新下载校验。
  switchUnavailableRuntimeToFull('apply');
  if (!updateState.downloaded || !updateState.verified || !updateState.packagePath) {
    // daemon 可能刚重启过：updateState 是内存态，但安装包与哈希信息都在磁盘上。
    // 先尝试恢复，恢复失败才让用户重新下载。
    restoreDownloadedUpdateState();
  }
  if (!updateState.downloaded || !updateState.verified || !updateState.packagePath) {
    markApplyPreflightFailure('尚未下载并校验更新包 请先点击立即更新完成下载后再安装', '更新包未通过校验', 'not-ready');
    throw new Error(updateState.error);
  }
  const packagePath = path.resolve(updateState.packagePath);
  if (!/\.(exe|zip)$/i.test(packagePath) || !fs.existsSync(packagePath)) {
    markApplyPreflightFailure('已校验的更新包不存在或已被删除 请重新点击立即更新下载', '更新包不存在', 'package-missing');
    throw new Error(updateState.error);
  }
  // 安装前复核哈希：拿不到可信摘要就不安装。下载侧已强制要求 SHA-256、
  // 重启恢复侧也会复核，这里不再保留「无哈希仅校验非空」的放行分支——那会在
  // 将来放宽下载校验时直接变成供应链缺口。
  const expectedSha = /\b[a-f0-9]{64}\b/i.test(String(updateState.assetSha256 || ''))
    ? String(updateState.assetSha256).trim().toLowerCase()
    : null;
  if (!expectedSha) {
    markApplyPreflightFailure('安装包缺少可信的 SHA-256 校验值 已停止安装', '更新包缺少完整性校验', 'integrity-error');
    throw new Error(updateState.error);
  }
  if (!verifySha256(packagePath, expectedSha)) {
    markApplyPreflightFailure('安装前复核 SHA-256 失败 已停止安装', '更新包校验失败', 'integrity-error');
    throw new Error(updateState.error);
  }
  const runtimeMode = updateState.updateMode === 'runtime';
  if (runtimeMode && !/\.zip$/i.test(packagePath)) {
    markApplyPreflightFailure('轻量更新包格式无效 已停止安装', '更新包格式无效', 'integrity-error');
    throw new Error(updateState.error);
  }
  // 复用安装目录内已有的 apply-update.ps1：停止 watchdog/客户端、替换文件、
  // 启动新版并验证，失败时回滚。daemon 不直接剪切安装目录。
  const scriptPath = path.join(WORKDADDY_DIR_WIN, 'scripts', 'apply-update.ps1');
  if (!fs.existsSync(scriptPath)) {
    markApplyPreflightFailure('安装目录缺少 apply-update.ps1 无法启动更新 请重新安装客户端后再试 更新包仍在更新目录 可手动运行', '无法启动更新脚本', 'preflight-error');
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
    mode: runtimeMode ? 'runtime' : 'full',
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
  updateState.phase = UPDATE_PHASES.APPLYING;
  updateState.message = '正在安装新版本';
  updateState.error = null;
  updateState.errorCode = null;
  updateState.rollbackAttempted = false;
  updateState.rollbackSucceeded = false;
  ensureUpdateJobId();
  persistUpdateJob();
  updateDebug('apply-start', {
    attemptId: attempt.id,
    fromVersion: DAEMON_VERSION,
    targetVersion: updateState.latest,
    packagePath,
    appDir: WORKDADDY_DIR_WIN,
    portable: IS_PORTABLE_WIN,
    updateMode: runtimeMode ? 'runtime' : 'full',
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
    updateState.phase = UPDATE_PHASES.FAILED;
    updateState.errorCode = 'process-enumeration';
    updateState.message = '无法确认客户端进程状态 已停止安装';
    updateState.error = error.message;
    updateState.attempt = failUpdateAttempt(updateState.attempt, error, { errorCode: 'unknown', stage: 'precheck' });
    persistUpdateJob();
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
    // 显式传数据目录：脚本按 profile 自行推算的目录一旦与 daemon（自定义
    // WBSWITCH_DATA_DIR / 便携实例）不一致，就读不到 .api-token，verify 拿不到 pid。
    '-DataDir', DATA_DIR,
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
  if (runtimeMode) {
    if (!writeRuntimeFallbackMarker(updateState.latest)) {
      log('[update] 轻量更新回退标记写入失败 仍继续应用轻量更新');
    }
    args.push('-RuntimePatch', '-ExpectedVersion', String(updateState.latest));
  }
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
      updateState.phase = UPDATE_PHASES.FAILED;
      updateState.errorCode = 'spawn-error';
      updateState.message = '无法启动更新脚本';
      updateState.error = error.message;
      updateState.attempt = failUpdateAttempt(updateState.attempt, error, { errorCode: 'spawn-error', stage: 'precheck' });
      persistUpdateJob();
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
    message: '已开始安装新版本 请稍候',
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
    assetFromManifest: false,
    runtime: null,
  };
}

// CNB 只镜像 GitHub Release 资产，没有可供匿名读取的 Release API；
// 因此把 GitHub Release 元数据映射成 CNB 下载地址，生成一个同名候选作为优先下载源。
function makeCnbMirrorRelease(rel) {
  const tag = String((rel && rel.tag_name) || '').trim();
  if (!tag) return null;
  const downloadRoot = UPDATE_CNB_SOURCE.downloadRoot;
  const assets = Array.isArray(rel.assets) ? rel.assets.map((asset) => {
    if (!asset || typeof asset.name !== 'string' || !asset.name) return asset;
    return { ...asset, browser_download_url: `${downloadRoot}/${tag}/${asset.name}` };
  }) : [];
  return {
    ...rel,
    html_url: `${UPDATE_CNB_SOURCE.releaseRoot}/${tag}`,
    assets,
  };
}

async function applyMirrorCandidates(source, release, orderIndex) {
  const primaryCandidate = makeUpdateCandidate(source, release, orderIndex + 1);
  if (!source || source.id !== 'github') {
    return [await applyManifestCandidate(source, release, primaryCandidate)];
  }
  const cnbRelease = makeCnbMirrorRelease(release);
  if (!cnbRelease) {
    return [await applyManifestCandidate(source, release, primaryCandidate)];
  }
  const mirrorCandidate = makeUpdateCandidate(UPDATE_CNB_SOURCE, cnbRelease, orderIndex);
  // 清单只拉取一次并同时用于 GitHub / CNB 两个候选：优先 CNB（国内主下载源），
  // 失败再回退 GitHub。避免原来两个候选各自请求一次清单、且被较慢一侧拖住检查结果。
  let manifest = null;
  try { manifest = await fetchUpdateManifest(UPDATE_CNB_SOURCE, cnbRelease); } catch (_) { manifest = null; }
  if (!manifest) {
    try { manifest = await fetchUpdateManifest(source, release); } catch (_) { manifest = null; }
  }
  const hint = { fetched: true, manifest };
  const [mirror, primary] = await Promise.all([
    applyManifestCandidate(UPDATE_CNB_SOURCE, cnbRelease, mirrorCandidate, hint),
    applyManifestCandidate(source, release, primaryCandidate, hint),
  ]);
  return [mirror, primary];
}

// 清单文件很小，但 Release 资产地址会 302 到对象存储；每一跳都重新按
// validateAssetUrl 校验协议、端口与主机白名单，最多 5 跳，禁止循环。
function httpsGetFollow(url, timeoutMs, maxHops = 5) {
  return new Promise((resolve, reject) => {
    const visited = [];
    const hop = (current, left) => {
      if (!validateAssetUrl(current)) {
        reject(new Error('更新清单地址不在允许的白名单'));
        return;
      }
      if (visited.includes(current)) {
        reject(new Error('更新清单重定向循环'));
        return;
      }
      visited.push(current);
      httpsGetWithFallback(current, timeoutMs).then(({ status, body, headers }) => {
        if (status >= 300 && status < 400 && headers && headers.location) {
          if (left <= 0) {
            reject(new Error('更新清单重定向次数超过上限'));
            return;
          }
          let next;
          try {
            next = new URL(headers.location, current).toString();
          } catch (_) {
            reject(new Error('更新清单重定向地址无效'));
            return;
          }
          hop(next, left - 1);
          return;
        }
        resolve({ status, body, finalUrl: current });
      }).catch(reject);
    };
    hop(String(url || ''), maxHops);
  });
}

// 读取 Release 里的 update-manifest.json。没有清单（5.2.0.16 之前的 Release）、
// 网络失败、内容不合法或版本不匹配时返回 null，调用方回退旧的前缀白名单。
async function fetchUpdateManifest(source, rel) {
  const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
  const manifestAsset = assets.find((asset) =>
    asset && asset.name === UPDATE_MANIFEST_ASSET &&
    typeof asset.browser_download_url === 'string' &&
    asset.browser_download_url.startsWith(source.downloadRoot + '/') &&
    validateAssetUrl(asset.browser_download_url)
  );
  if (!manifestAsset) return null;
  try {
    const { status, body } = await httpsGetFollow(manifestAsset.browser_download_url, UPDATE_REQ_TIMEOUT);
    if (status !== 200) {
      updateDebug('manifest-fetch-failed', { source: source.id, status });
      return null;
    }
    const manifest = parseUpdateManifest(body);
    const expectedVersion = releaseVersion(rel);
    if (!manifest || manifest.version !== expectedVersion) {
      updateDebug('manifest-invalid', {
        source: source.id, expected: expectedVersion, got: manifest && manifest.version,
      });
      return null;
    }
    updateDebug('manifest-loaded', { source: source.id, version: manifest.version });
    return manifest;
  } catch (error) {
    updateDebug('manifest-fetch-failed', {
      source: source.id, error: error && error.message ? error.message : String(error),
    });
    return null;
  }
}

// 清单优先的候选补充：有清单时按 profile/平台/架构直接取资产名、体积与 SHA-256，
// 不再要求资产名符合任何正则；清单缺失则保留 makeUpdateCandidate 的前缀匹配结果。
async function applyManifestCandidate(source, rel, candidate, manifestHint) {
  if (!candidate) return candidate;
  const fetchedBefore = !!(manifestHint && manifestHint.fetched === true);
  const manifest = fetchedBefore ? manifestHint.manifest : await fetchUpdateManifest(source, rel);
  if (!manifest) return candidate;
  const resolved = resolveReleaseAsset(rel, {
    profileId: PROFILE.id,
    portable: IS_PORTABLE_WIN,
    deb: IS_LINUX,
    dmg: !IS_WIN && !IS_LINUX,
    arch: process.arch,
    manifest,
  });
  const empty = { ...candidate, asset: null, dmgUrl: null, dmgSize: 0, dmgSha256: null, assetFromManifest: false, runtime: null };
  if (!resolved) {
    // 清单存在且版本匹配时以清单为准：没有本产品/平台条目说明该源没提供对应
    // 安装包（例如镜像未同步某平台资产），不再按旧正则猜测。
    return empty;
  }
  const url = `${source.downloadRoot}/${rel.tag_name}/${resolved.asset.name}`;
  if (!url.startsWith(source.downloadRoot + '/') || !validateAssetUrl(url)) return empty;
  const notes = candidate.notes || '';
  let runtime = null;
  if (IS_WIN && !IS_PORTABLE_WIN) {
    const runtimeResolved = resolveReleaseAsset(rel, {
      profileId: PROFILE.id,
      runtime: true,
      arch: process.arch,
      manifest,
    });
    if (runtimeResolved && runtimeResolved.fromManifest && runtimeResolved.asset) {
      const runtimeUrl = `${source.downloadRoot}/${rel.tag_name}/${runtimeResolved.asset.name}`;
      if (runtimeUrl.startsWith(source.downloadRoot + '/') && validateAssetUrl(runtimeUrl)) {
        const runtimeSha = runtimeResolved.sha256 ||
          normalizeAssetSha256(runtimeResolved.asset.digest) ||
          parseSha256Map(notes)[runtimeResolved.asset.name] ||
          parseSha256(notes);
        if (runtimeSha) {
          runtime = {
            asset: runtimeResolved.asset,
            url: runtimeUrl,
            size: Number(runtimeResolved.size) || Number(runtimeResolved.asset.size) || 0,
            sha256: runtimeSha,
            runtimeProtected: runtimeResolved.runtimeProtected || null,
          };
        }
      }
    }
  }
  return {
    ...candidate,
    asset: resolved.asset,
    dmgUrl: url,
    dmgSize: Number(resolved.size) || Number(resolved.asset.size) || 0,
    dmgSha256: resolved.sha256 ||
      normalizeAssetSha256(resolved.asset.digest) ||
      parseSha256Map(notes)[resolved.asset.name] ||
      parseSha256(notes),
    assetFromManifest: resolved.fromManifest === true,
    runtime,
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
  updateState.phase = UPDATE_PHASES.CHECKING;
  updateState.message = '正在检查更新';
  updateState.error = null;
  updateState.errorCode = null;
  updateState.lastCheckAttemptAt = Date.now();
  const order = updateSourceOrder();
  updateDebug('check-start', { force: !!force, current: DAEMON_VERSION, sources: order.map((s) => s.id) });
  let emptySources = 0;
  const attempts = order.map((source, orderIndex) => httpsGet(source.api).then(({ status, body }) => {
    if (status !== 200) {
      throw new Error('Releases API ' + status + (status === 404 ? ' 仓库暂无 Release' : ''));
    }
    const release = JSON.parse(body);
    return applyMirrorCandidates(source, release, orderIndex);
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
    .then((groups) => {
      const candidates = groups.flatMap((group) => Array.isArray(group) ? group : [group]).filter(Boolean);
      const latestCandidate = selectBestUpdateCandidate(candidates);
      if (!latestCandidate) {
        if (emptySources >= order.length) {
          // 所有源都 404：清掉旧缓存里的“新版本”，避免红点常亮/下载必 404。
          updateState.latest = DAEMON_VERSION;
          updateState.hasUpdate = false;
          updateState.jobId = null;
          updateState.rollbackAttempted = false;
          updateState.rollbackSucceeded = false;
          updateState.dmgUrl = null;
          updateState.dmgSize = 0;
          updateState.assetName = null;
          updateState.assetFromManifest = false;
          updateState.assetProfileId = null;
          updateState.dmgSha256 = null;
          updateState.mirrors = [];
          updateState.updateMode = 'full';
          updateState.fullUpdate = null;
          updateState.notes = '';
          updateState.checkedAt = Date.now();
          updateState.status = 'idle';
          updateState.phase = UPDATE_PHASES.IDLE;
          updateState.error = null;
          updateState.errorCode = null;
          updateState.lastCheckError = null;
          updateState.message = '已是最新版本';
          try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
          if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
          log('[update] 所有更新源均暂无 Release 按已是最新版本处理');
          updateDebug('check-no-release', { sources: order.map((source) => source.id) });
          return updateState;
        }
        throw new Error('所有更新源均不可用');
      }
      const packageCandidate = selectBestUpdateCandidate(candidates.filter((candidate) =>
        candidate && candidate.asset && semverCompare(candidate.latest, latestCandidate.latest) === 0
      ));
      const selectedCandidate = packageCandidate || latestCandidate;
      const selectedAsset = packageCandidate && packageCandidate.asset ? packageCandidate.asset : null;
      updateState.latest = latestCandidate.latest;
      updateState.hasUpdate = semverCompare(latestCandidate.latest, DAEMON_VERSION) > 0;
      updateState.source = selectedCandidate.source.id;
      // 所有本次正常返回 Release 的源都解除 404 冷却（可能不是最终被选中的那个）。
      for (const candidate of candidates) {
        if (candidate && candidate.source) delete updateSourceCooldowns[candidate.source.id];
      }
      updateState.releaseUrl = releasePageUrlOf(selectedCandidate.rel.html_url, selectedCandidate.source.id);
      updateState.notes = latestCandidate.notes;
      updateState.dmgUrl = packageCandidate ? packageCandidate.dmgUrl : null;
      updateState.dmgSize = packageCandidate ? packageCandidate.dmgSize : 0;
      updateState.dmgSha256 = packageCandidate ? packageCandidate.dmgSha256 : null;
      updateState.assetName = selectedAsset ? selectedAsset.name : null;
      updateState.assetFromManifest = !!(selectedAsset && packageCandidate.assetFromManifest);
      updateState.assetProfileId = selectedAsset ? PROFILE.id : null;
      updateState.mirrors = selectedAsset ? buildUpdateMirrors(candidates, selectedCandidate, selectedAsset) : [];
      updateState.checkedAt = Date.now();
      updateState.status = 'idle';
      const readyPackage = updateState.hasUpdate && updateState.downloaded && updateState.verified && !!updateState.packagePath;
      updateState.phase = updateState.hasUpdate
        ? (readyPackage ? UPDATE_PHASES.READY : UPDATE_PHASES.AVAILABLE)
        : UPDATE_PHASES.IDLE;
      updateState.errorCode = null;
      updateState.lastCheckError = null;
      updateState.rollbackAttempted = false;
      updateState.rollbackSucceeded = false;
      if (!readyPackage) updateState.jobId = crypto.randomUUID();
      updateState.message = updateState.hasUpdate ? (readyPackage ? '安装包已就绪 校验通过' : '发现新版本 v' + latestCandidate.latest) : '已是最新版本';
      // 缓存发布信息（含成功的更新源），不缓存依赖当前运行版本的判断结果。
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
      log(`[update] 检查完成: source=${updateState.source} latest=${latestCandidate.latest} hasUpdate=${updateState.hasUpdate} (current=${DAEMON_VERSION})`);
      updateDebug('check-result', { source: updateState.source, current: DAEMON_VERSION, latest: latestCandidate.latest, hasUpdate: updateState.hasUpdate, assetName: updateState.assetName, assetSize: updateState.dmgSize, assetSha256: updateState.dmgSha256 });
      return updateState;
    })
    .catch((e) => {
      updateState.status = 'idle';
      updateState.error = e.message;
      updateState.lastCheckError = e.message;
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
        updateState.assetFromManifest = c.assetFromManifest === true;
        updateState.assetProfileId = c.assetProfileId || null;
        updateState.dmgSha256 = normalizeAssetSha256(c.dmgSha256) || normalizeAssetSha256(c.assetSha256) || parseSha256Map(c.notes)[c.assetName] || parseSha256(c.notes);
        updateState.notes = c.notes;
        updateState.checkedAt = c.checkedAt || Date.now();
        if (isKnownUpdateSource(c.source)) updateState.source = c.source;
        updateState.releaseUrl = releasePageUrlOf(c.releaseUrl, updateState.source);
        updateState.message = updateState.hasUpdate ? '发现新版本 v' + cachedLatest : '已是最新版本';
      } catch (_) {}
      updateState.phase = updateState.hasUpdate
        ? (updateState.downloaded && updateState.verified && updateState.packagePath ? UPDATE_PHASES.READY : UPDATE_PHASES.AVAILABLE)
        : UPDATE_PHASES.IDLE;
      // 失败时也持久化冷却信息，避免 daemon 重启后重打已知无效的源。
      try { fs.writeFileSync(UPDATE_CHECK_CACHE, JSON.stringify(updateCachePayload())); } catch (_) {}
      if (typeof persistUpdateJob === 'function') { try { persistUpdateJob(); } catch (_) {} }
      return updateState;
    })
    .finally(() => { updateCheckPromise = null; });
  return updateCheckPromise;
}

// 下载安装包（macOS .dmg / Windows Setup.exe 或旧 ZIP），流式写文件更新 progress，带 SHA-256 校验
// 同一 daemon 内只允许一个下载流程，避免并发请求互相删除/覆盖固定目标文件。
// 非 Windows 平台此前只认 GitHub asset.digest 或 release notes 里的哈希；
// 镜像产物可能没有 asset.digest，但 SHA256SUMS.txt 已经随 Release 发布。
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
    // GitHub 与 CNB 镜像都必须提供可信摘要；白名单只能证明来源，不能证明
    // 发布资产未被截断、污染或错误关联版本。
    const error = new Error('发布未提供可信的 SHA-256 已停止更新');
    updateState.status = 'error';
    updateState.phase = UPDATE_PHASES.FAILED;
    updateState.errorCode = 'integrity-error';
    updateState.error = error.message;
    updateState.message = '安装包缺少完整性校验 已停止更新';
    persistUpdateJob();
    updateDebug('download-error', { stage: 'preflight', error: error.message, target: path.basename(target) });
    return Promise.reject(error);
  }
  if (fs.existsSync(target)) {
    const checked = await validateUpdateArtifact(target, expectSha);
    if (checked.ok) {
      updateState.downloaded = true;
      updateState.verified = true;
      updateState.progress = 100;
      updateState.downloadedBytes = fs.statSync(target).size;
      updateState.totalBytes = updateState.downloadedBytes;
      updateState.downloadRate = 0;
      updateState.etaSeconds = 0;
      updateState.status = 'idle';
      updateState.phase = UPDATE_PHASES.READY;
      updateState.message = '安装包已就绪';
      persistUpdateJob();
      updateDebug('download-cache-hit', { target: path.basename(target), size: updateState.downloadedBytes });
      return Promise.resolve(target);
    }
    log(`[update] 丢弃缓存安装包 ${path.basename(target)}: ${checked.reason}`);
    try { fs.unlinkSync(target); } catch (_) {}
  }
  updateState.status = 'downloading';
  updateState.phase = UPDATE_PHASES.DOWNLOADING;
  updateState.progress = 0;
  updateState.message = '正在下载安装包';
  persistUpdateJob();
  const mirrors = updateDownloadMirrors(path.basename(String(updateState.assetName || '')));
  const downloadUrls = mirrors.map((item) => item.url).filter(Boolean);
  if (!downloadUrls.includes(updateState.dmgUrl)) downloadUrls.unshift(updateState.dmgUrl);
  let lastError = null;
  try {
    let size = 0;
    for (let index = 0; index < downloadUrls.length; index += 1) {
      const url = downloadUrls[index];
      if (index > 0) {
        updateState.status = 'downloading';
        updateState.message = '下载中断 正在切换备用源';
        updateState.progress = 0;
        updateState.downloadedBytes = 0;
        updateDebug('download-mirror-switch', {
          from: downloadUrls[index - 1],
          to: url,
          error: lastError && lastError.message,
        });
      }
      try {
        // 所有平台共用同一个下载器：逐跳白名单、最多 5 次重定向、Range 续传、
        // 无数据停滞超时、响应头与流式写入双重 500MB 上限都在这里统一执行。
        let lastProgressDebugAt = 0;
        const result = await downloadUrlToFile(url, tempTarget, {
          maxBytes: UPDATE_MAX_DOWNLOAD_BYTES,
          resume: true,
          onProgress: (received, total) => {
            updateState.downloadedBytes = received;
            updateState.totalBytes = total || updateState.dmgSize || 0;
            updateState.progress = total ? Math.min(99, Math.round((received / total) * 100)) : updateState.progress;
            const nowMs = Date.now();
            if (nowMs - lastProgressDebugAt >= 1000) {
              lastProgressDebugAt = nowMs;
              updateDebug('download-progress', { progress: updateState.progress, downloadedBytes: received, totalBytes: total, target: path.basename(target) });
            }
          },
        });
        size = Number(result && result.size) || (fs.existsSync(tempTarget) ? fs.statSync(tempTarget).size : 0);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        try { fs.unlinkSync(tempTarget); } catch (_) {}
        log(`[update] 下载失败 ${url}: ${error && error.message ? error.message : error}`);
        if (error && error.fatal) break;
        if (index >= downloadUrls.length - 1) break;
      }
    }
    if (lastError) throw lastError;
    updateState.progress = 100;
    updateState.status = 'verifying';
    updateState.phase = UPDATE_PHASES.VERIFYING;
    updateState.message = '校验安装包';
    const checked = await validateUpdateArtifact(tempTarget, expectSha);
    if (!checked.ok) {
      try { fs.unlinkSync(tempTarget); } catch (_) {}
      updateState.status = 'error';
      updateState.phase = UPDATE_PHASES.FAILED;
      updateState.errorCode = 'integrity-error';
      updateState.error = checked.reason;
      updateState.message = '安装包校验失败 已删除损坏包';
      persistUpdateJob();
      log(`[update] 下载失败 stage=verify target=${path.basename(target)}: ${checked.reason}`);
      throw new Error(checked.reason);
    }
    try {
      fs.renameSync(tempTarget, target);
    } catch (error) {
      throw new Error('安装包落盘失败: ' + error.message);
    }
    updateState.downloaded = true;
    updateState.verified = true;
    updateState.packagePath = target;
    updateState.status = 'idle';
    updateState.phase = UPDATE_PHASES.READY;
    updateState.downloadedBytes = checked.size || size;
    updateState.totalBytes = updateState.downloadedBytes;
    updateState.downloadRate = 0;
    updateState.etaSeconds = 0;
    updateState.message = '安装包已就绪 校验通过';
    persistUpdateJob();
    log(`[update] 下载完成 ${target} sha256=${checked.digest}`);
    updateDebug('download-verified', { target: path.basename(target), size, sha256: checked.digest });
    return target;
  } catch (error) {
    try { fs.unlinkSync(tempTarget); } catch (_) {}
    updateState.status = 'error';
    updateState.phase = UPDATE_PHASES.FAILED;
    updateState.errorCode = 'download-failed';
    updateState.error = error && error.message ? error.message : String(error);
    updateState.message = '下载安装包失败';
    persistUpdateJob();
    log(`[update] 下载失败 stage=stream target=${path.basename(target)}: ${updateState.error}`);
    updateDebug('download-error', { stage: 'stream', error: updateState.error, target: path.basename(target), tempTarget: path.basename(tempTarget) });
    throw error;
  }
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

