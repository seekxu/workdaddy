// [log-sink] begin
// 日志按文件分层：daemon.log 只记 WorkDaddy 自身诊断；官方页面渲染进程的控制台/异常
// 噪声单独写 daemon-renderer.log，避免大量重复渲染输出把真实诊断在两天内轮转冲掉。
const LOG_ROTATE_MAX_BYTES = 10 * 1024 * 1024;
// 日志改为缓冲 + 异步批量写入：自动化高峰时避免每条日志一次同步 append 阻塞 event loop。
const LOG_FLUSH_DELAY = 120;
const LOG_BUFFER_MAX_CHARS = 256 * 1024;
const RENDERER_LOG_FILE_NAME = 'daemon-renderer.log';
const RENDERER_DUPLICATE_WINDOW_MS = 60 * 1000;
const RENDERER_DUPLICATE_MAX_ENTRIES = 256;
const RENDERER_SUMMARY_MAX_CHARS = 600;

function rendererLogFile(dataDir) {
  return path.join(dataDir, RENDERER_LOG_FILE_NAME);
}

function createLogSink(filePathFn) {
  let writeCount = 0;
  let nextRotateCheck = 100;
  let buffer = '';
  let timer = null;
  let inFlight = false;
  const countLines = (text) => {
    let count = 0;
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') count++;
    return count;
  };
  const rotateIfNeeded = () => {
    const file = filePathFn();
    try {
      if (fs.statSync(file).size < LOG_ROTATE_MAX_BYTES) return;
      for (let i = 2; i >= 1; i--) {
        const older = file + '.' + i;
        const newer = file + '.' + (i + 1);
        try { fs.unlinkSync(newer); } catch (_) {}
        try { fs.renameSync(older, newer); } catch (_) {}
      }
      fs.renameSync(file, file + '.1');
    } catch (_) {}
  };
  const maybeRotate = (lines) => {
    writeCount += lines;
    if (writeCount < nextRotateCheck) return;
    nextRotateCheck = writeCount + 100;
    rotateIfNeeded();
  };
  const flushSync = () => {
    if (!buffer) return;
    const text = buffer;
    buffer = '';
    try {
      maybeRotate(countLines(text));
      fs.appendFileSync(filePathFn(), text);
    } catch (_) {
      /* 忽略日志错误 */
    }
  };
  const flush = () => {
    if (inFlight || !buffer) return;
    const text = buffer;
    buffer = '';
    inFlight = true;
    try {
      maybeRotate(countLines(text));
      fs.appendFile(filePathFn(), text, () => {
        inFlight = false;
        if (buffer) flush();
      });
    } catch (_) {
      inFlight = false;
    }
  };
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, LOG_FLUSH_DELAY);
    timer.unref && timer.unref();
  };
  const write = (line) => {
    buffer += line;
    if (buffer.length >= LOG_BUFFER_MAX_CHARS) {
      if (timer) { clearTimeout(timer); timer = null; }
      flush();
    } else {
      schedule();
    }
  };
  return { write, flush, flushSync };
}

const mainLogSink = createLogSink(() => logFile(DATA_DIR));
const rendererLogSink = createLogSink(() => rendererLogFile(DATA_DIR));
function formatLogLine(message) {
  return `[${new Date().toISOString()}] [client=${PROFILE.name}] [profile=${PROFILE.id}] ${message}\n`;
}
function log(...args) {
  // launchd/nohup 已把 stdout 重定向到同一个文件；只写一次，避免每条日志重复。
  mainLogSink.write(formatLogLine(redactDiagnosticText(args.join(' '), 4000)));
}
function flushLogBuffer() {
  mainLogSink.flush();
}
// 进程退出时把缓冲写盘；async 写入不保证在 exit 前完成，因此这里用同步兜底。
function flushLogBufferSync() {
  mainLogSink.flushSync();
  rendererLogSink.flushSync();
}
// 渲染日志默认只写首行摘要：去掉 JS 调用堆栈，同内容在冷却窗口内只记一条并累计次数；
// 需要完整堆栈时设置 WORKDADDY_RENDERER_DEBUG=1，再按原样写入。
function rendererDebugEnabled() {
  return process.env.WORKDADDY_RENDERER_DEBUG === '1';
}
function summarizeRendererMessage(value) {
  const lines = String(value == null ? '' : value).split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^at\s+/.test(trimmed)) continue;
    kept.push(trimmed);
    if (kept.join(' ').length >= RENDERER_SUMMARY_MAX_CHARS) break;
  }
  return kept.join(' ').replace(/\s+/g, ' ').trim().slice(0, RENDERER_SUMMARY_MAX_CHARS);
}
const rendererDuplicateState = new Map();
function logRendererEvent(type, value) {
  const level = String(type || 'log');
  const full = redactDiagnosticText(value == null ? '' : value, 4000);
  if (rendererDebugEnabled()) {
    rendererLogSink.write(formatLogLine(`[renderer:${level}] ${full}`));
    return;
  }
  const summary = summarizeRendererMessage(full);
  if (!summary) return;
  const key = level + '\n' + summary;
  const existing = rendererDuplicateState.get(key);
  if (existing) {
    existing.count += 1;
    return;
  }
  if (rendererDuplicateState.size >= RENDERER_DUPLICATE_MAX_ENTRIES) {
    // 极端刷屏时限制合并表规模，超出后直接逐条写摘要，不再占用内存。
    rendererLogSink.write(formatLogLine(`[renderer:${level}] ${summary}`));
    return;
  }
  const record = { count: 1, timer: null };
  rendererDuplicateState.set(key, record);
  rendererLogSink.write(formatLogLine(`[renderer:${level}] ${summary}`));
  record.timer = setTimeout(() => {
    rendererDuplicateState.delete(key);
    if (record.count > 1) {
      rendererLogSink.write(formatLogLine(`[renderer:${level}] 冷却期内重复 ${record.count} 次: ${summary}`));
    }
  }, RENDERER_DUPLICATE_WINDOW_MS);
  record.timer.unref && record.timer.unref();
}
process.on('exit', flushLogBufferSync);
// [log-sink] end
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

const DAEMON_LOCK_FILE = path.join(DATA_DIR, '.daemon.lock');
// Windows 上旧版可能以不同权限创建锁文件，导致当前用户无法覆盖；临时锁按数据目录哈希隔离。
const DAEMON_LOCK_FALLBACK_FILE = path.join(
  os.tmpdir(),
  'WorkDaddy-daemon-' + crypto.createHash('sha256').update(path.resolve(DATA_DIR)).digest('hex').slice(0, 16) + '.lock'
);
let daemonLockFd = null;
let daemonLockPath = DAEMON_LOCK_FILE;

function isLockPermissionError(error) {
  return !!error && ['EACCES', 'EPERM', 'EROFS'].includes(error.code);
}

function reportDaemonLockFallback(error) {
  const code = error && error.code ? error.code : 'unknown';
  log(`[lock] 数据目录锁不可用 (${code}) 已使用临时目录锁`);
  captureMessage('daemon 使用临时目录锁 数据目录锁权限不可用', {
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
            process.stdout.write(`[${new Date().toISOString()}] [lock] 已有 daemon 运行 (pid=${ownerPid}) 当前进程退出\n`);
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

let daemonStopRequested = false;
// 主动重启客户端（一键恢复、退出登录、共享池恢复）期间必须豁免自动收尾，
// 否则 daemon 会在客户端重启的几秒空档里把自己结束掉。
let clientExitSuppressedUntil = 0;

// 退出前写意图文件：watchdog 据此区分「按请求停止」与「崩溃」，前者不再拉起。
function requestDaemonStop(reason, detail) {
  if (daemonStopRequested) return;
  daemonStopRequested = true;
  try { daemonExitIntent.writeIntent(DATA_DIR, reason, detail); } catch (_) {}
  try { log('[lifecycle] 准备退出 reason=' + reason); } catch (_) {}
  try { releaseDaemonLock(); } catch (_) {}
  try { stopCaffeinate(); } catch (_) {}
  try { for (const file of new Set([AUTH_FILE, INITIAL_AUTH_FILE])) if (file) fs.unwatchFile(file); } catch (_) {}
  // 留一点时间让日志落盘和 HTTP 响应写出，再退出。
  setTimeout(() => process.exit(0), 120);
}

/* ================= 自动备份（双层触发：CDP 事件 + 文件监听兜底） ================= */

let backupTimer = null;
let nativeAuthSyncTail = Promise.resolve();
let nativeAuthUnreadableLoggedAt = 0;
// 最近一次观察到的宿主登录账号，用于识别「用户在登录页直接登录新账号」这种非切号接口的换号。
let lastSeenLiveUid = '';
// 最近一次看到宿主登录账号的时间：宿主文件写盘/迁移瞬间暂时消失时，若宿主仍在运行且
// 刚刚还持有该账号，按「可能仍被宿主持有」处理，本轮不抢跑换发。
let lastSeenLiveAt = 0;
// 最近一次走切号接口的时间：宿主换号检测在切号后 30 秒内不重复做会话归属迁移。
let lastAccountSwitchAt = 0;
const codeBuddyRecoveryNotified = new Set();
const CODEBUDDY_NATIVE_STATE_FILE = path.join(DATA_DIR, 'codebuddy-native-state.json');
function readCodeBuddyNativeState() {
  if (!codeBuddyNative) return null;
  try {
    const state = JSON.parse(fs.readFileSync(CODEBUDDY_NATIVE_STATE_FILE, 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
    return {
      uid: typeof state.uid === 'string' ? state.uid : '',
      explicitLogout: state.explicitLogout === true,
      recovery: state.recovery && typeof state.recovery === 'object' ? state.recovery : null,
    };
  } catch (_) { return null; }
}
function writeCodeBuddyNativeState(uid, explicitLogout = false, recovery) {
  if (!codeBuddyNative) return false;
  try {
    // 保留文件里的其它字段：自动恢复熔断记录写在同一份状态里，不能因为写 uid 被清掉。
    let previous = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(CODEBUDDY_NATIVE_STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) previous = parsed;
    } catch (_) {}
    const next = Object.assign({}, previous, {
      uid: typeof uid === 'string' ? uid : '',
      explicitLogout: explicitLogout === true,
      updatedAt: Date.now(),
    });
    if (recovery && typeof recovery === 'object') next.recovery = recovery;
    if (recovery === null) delete next.recovery;
    fs.mkdirSync(path.dirname(CODEBUDDY_NATIVE_STATE_FILE), { recursive: true, mode: 0o700 });
    const temp = `${CODEBUDDY_NATIVE_STATE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600 });
    fs.renameSync(temp, CODEBUDDY_NATIVE_STATE_FILE);
    try { fs.chmodSync(CODEBUDDY_NATIVE_STATE_FILE, 0o600); } catch (_) {}
    return true;
  } catch (_) {
    return false;
  }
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
function nativeLoginFileUid() {
  try {
    // 跟随最新登录位：迁移后仍读旧路径会永远得到空 uid，自动恢复会选错账号。
    const file = (typeof liveSessionPath === 'function' && PROFILE ? liveSessionPath(PROFILE) : '') || AUTH_FILE;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const account = parsed && (parsed.account || (Array.isArray(parsed.accounts) ? parsed.accounts[0] : null));
    return account ? accountIdentity(account) : '';
  } catch (_) { return ''; }
}
async function recoverCodeBuddyNativeSession() {
  if (!codeBuddyNative) return null;
  const state = readCodeBuddyNativeState();
  const accounts = listAccountsWithRuntimeTokenCache();
  const recovered = await recoverNativeSession({
    native: codeBuddyNative,
    accounts,
    state,
    // 只许恢复登录位上原本那个账号：宿主清空登录态时绝不能换成另一个账号，
    // 否则会话归属留在原账号，用户看到的是「过期后账号自己变了、对话也没了」。
    lastUid: nativeLoginFileUid(),
    readSession: (id) => {
      let session = readCodeBuddyBackupSession(id);
      try {
        // 备份可能落后于官方 CLI / 扩展共享登录位（它们自己刷新过）：先采用同账号更新的
        // 凭据，再把 lastRefreshTime 刷成当前时间——否则恢复写回原生服务后宿主/CLI 立即
        // 拿已被轮换掉的旧 refresh token 换发，触发复用检测整链吊销。
        if (typeof adoptNewerPeerSession === 'function') session = adoptNewerPeerSession(session);
        if (typeof freshenSessionRefreshTimestamp === 'function') freshenSessionRefreshTimestamp(session);
      } catch (_) {}
      return session;
    },
  });
  if (!recovered) {
    // 同一份凭据被宿主连续拒绝时不再写回：否则每 15 秒恢复一次、宿主清空一次，
    // 等于持续用已吊销的凭据打官方认证，并把共用同一会话的其它产品一起拖成过期。
    const blockedUid = recoveryBlockedUid(state);
    if (blockedUid && !codeBuddyRecoveryNotified.has(blockedUid)) {
      codeBuddyRecoveryNotified.add(blockedUid);
      log(`[sync] 自动恢复已熔断 uid=${blockedUid} 需重新登录`);
    }
    return null;
  }
  codeBuddyRecoveryNotified.clear();
  writeCodeBuddyNativeState(recovered.uid, false, recordRecoveryAttempt(state, recovered.uid));
  log(`[sync] CodeBuddy 原生登录态已自动恢复 uid=${recovered.uid}`);
  return recovered.session;
}
function readCodeBuddyOfficialSharedAuth(profile = PROFILE) {
  // 新版 WorkBuddy Code IDE（genie 5.x）把登录态同步写到扩展共享文件：
  // <扩展数据根>/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.genie-ide-*.info
  // 文件名 scope 随安装变体变化，按区域域名匹配。返回解析后的会话、文件路径与原文：
  // 原生服务读空时用作只读兜底，liveAccountHolder 也靠它识别 IDE 正在持有的刷新链。
  const dir = plat.extensionAuth;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^Tencent-Cloud\.genie-ide-.+\.info$/.test(name));
  } catch (_) { return null; }
  const expectedHosts = (typeof profileAuthHosts === 'function'
    ? profileAuthHosts(profile)
    : [profile && profile.apiHost, profile && profile.authApiHost])
    .map((value) => String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase())
    .filter(Boolean);
  let best = null;
  let bestMtime = -1;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      // 官方登出留下的 .logged-out 生效时，共享文件里的残留会话不是当前登录态。
      if (typeof isLogoutMarkerActive === 'function' && isLogoutMarkerActive(file)) continue;
      const stat = fs.statSync(file);
      if (stat.mtimeMs <= bestMtime) continue;
      const content = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== 'object' || !parsed.account || !parsed.auth) continue;
      if (!parseAuthJson(parsed, { strict: true })) continue;
      const uid = accountIdentity(parsed.account);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) continue;
      if (!wdCompatAuthToken(parsed.auth)) continue;
      const rawDomain = String(parsed.auth.domain || parsed.domain || '').toLowerCase();
      const host = rawDomain ? rawDomain.replace(/^https?:\/\//, '').split('/')[0] : '';
      if (expectedHosts.length && host && !expectedHosts.includes(host)) continue;
      best = { session: parsed, file, content };
      bestMtime = stat.mtimeMs;
    } catch (_) {}
  }
  return best;
}
function readCodeBuddyOfficialSharedSession() {
  const found = readCodeBuddyOfficialSharedAuth();
  return found ? found.session : null;
}
/** 假退出时清掉官方扩展共享登录文件并写 .logged-out：CodeDaddy 重启后新的扩展宿主启动时
 *  SharedAuthFileWatcher 只要看到共享文件里还有会话就会直接 adopted 写回 Electron 存储，
 *  等于把刚退出的账号又自动登回去（扩展宿主被重启 已来不及由它自己清理共享文件）。
 *  只清单个本产品区域域名对应的 genie-ide 共享文件 其它产品的登录位一律不动。 */
function clearCodeBuddyOfficialSharedAuthForLogout(log = () => {}) {
  const dir = (typeof plat !== 'undefined' && plat && plat.extensionAuth) ? plat.extensionAuth : '';
  if (!dir) return 0;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^Tencent-Cloud\.genie-ide-.+\.info$/.test(name));
  } catch (error) {
    try { log(`[logout] 读取扩展共享登录目录失败: ${error.message}`); } catch (_) {}
    return 0;
  }
  const expectedHosts = (typeof profileAuthHosts === 'function'
    ? profileAuthHosts(PROFILE)
    : [PROFILE && PROFILE.apiHost, PROFILE && PROFILE.authApiHost])
    .map((value) => String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase())
    .filter(Boolean);
  let cleared = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rawDomain = String((parsed && parsed.auth && parsed.auth.domain) || (parsed && parsed.domain) || '').toLowerCase();
      const host = rawDomain ? rawDomain.replace(/^https?:\/\//, '').split('/')[0] : '';
      if (expectedHosts.length && host && !expectedHosts.includes(host)) continue;
    } catch (_) {
      // 解析不出的残留文件不会被宿主当会话采用 不做处理
      continue;
    }
    try { fs.unlinkSync(file); } catch (_) {}
    if (typeof writeLogoutMarkerForAuth === 'function' && writeLogoutMarkerForAuth(file, log)) cleared += 1;
  }
  if (cleared > 0) {
    try { log(`[logout] 已清理扩展共享登录文件 ${cleared} 个并写入退出标记`); } catch (_) {}
  }
  return cleared;
}

/* [cli-offline-switch] begin 命令行离线切换（CodeDaddy 客户端未运行时排队，下次宿主持有可用会话时自动应用）。 */
const PENDING_CODEBUDDY_SWITCH_FILE = path.join(DATA_DIR, 'pending-codebuddy-switch.json');
const PENDING_CODEBUDDY_SWITCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
let pendingCodeBuddyApplying = null;

function writeCodeBuddySessionFile(session) {
  const content = JSON.stringify(session);
  fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true, mode: 0o700 });
  let previous = '';
  try { previous = fs.readFileSync(AUTH_FILE, 'utf8'); } catch (_) {}
  if (previous === content) return;
  const temp = AUTH_FILE + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(temp, content, { mode: 0o600 });
  fs.renameSync(temp, AUTH_FILE);
  try { fs.chmodSync(AUTH_FILE, 0o600); } catch (_) {}
  // 新镜像写盘即解除假退出标记 再作废当前账号缓存 让面板下一次查询就看到新账号。
  try { fs.unlinkSync(AUTH_FILE + '.logged-out'); } catch (_) {}
  try { if (typeof invalidateCurrentAccountCache === 'function') invalidateCurrentAccountCache(); } catch (_) {}
}

function readPendingCodeBuddySwitch() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(PENDING_CODEBUDDY_SWITCH_FILE, 'utf8')); } catch (_) { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const uid = String(raw.uid || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0 || Date.now() - at > PENDING_CODEBUDDY_SWITCH_TTL_MS) {
    try { fs.unlinkSync(PENDING_CODEBUDDY_SWITCH_FILE); } catch (_) {}
    return null;
  }
  return { uid, at };
}

function writePendingCodeBuddySwitch(uid) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  const temp = PENDING_CODEBUDDY_SWITCH_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ uid: String(uid), at: Date.now() }) + '\n', { mode: 0o600 });
  fs.renameSync(temp, PENDING_CODEBUDDY_SWITCH_FILE);
}

function clearPendingCodeBuddySwitch() {
  try { fs.unlinkSync(PENDING_CODEBUDDY_SWITCH_FILE); } catch (_) {}
}

/** 宿主会话可读时把排队的离线切换落到 CodeDaddy 原生认证服务；宿主未打开则保留待下次。 */
async function applyPendingCodeBuddySwitch() {
  const pending = readPendingCodeBuddySwitch();
  if (!pending || PROFILE.kind !== 'codebuddy') return null;
  // 重入保护：switchAccountForProfile 内部会调用 syncCodeBuddyAuth，不能让同步链嵌套调用自己。
  if (pendingCodeBuddyApplying) return null;
  if (accountSwitchInProgress) return null;
  // 同步占住切号锁：待生效切换同样会写宿主/CLI 登录文件，不能与面板切号/假退出并发。
  accountSwitchInProgress = true;
  pendingCodeBuddyApplying = (async () => {
    try {
      const native = await codeBuddyNative.read().catch(() => null);
      if (!native || !native.account) return null;
      const nativeUid = accountIdentity(native.account);
      if (nativeUid === pending.uid) {
        clearPendingCodeBuddySwitch();
        // 宿主已是目标账号，但官方 CLI 登录文件可能停在别的账号（离线切换后 CLI 又被
        // 单独登录/改过）：按同一套规则对齐一次，账号与凭据都以更新的一份为准。
        try {
          if (typeof reconcileCodeBuddyCliAuth === 'function' && native.account && native.auth) {
            let session = native;
            if (typeof adoptNewerPeerSession === 'function') session = adoptNewerPeerSession(session);
            reconcileCodeBuddyCliAuth(session, { clearLogoutMarker: true });
          }
        } catch (_) {}
        return { applied: true, uid: pending.uid };
      }
      await switchAccountForProfile(pending.uid);
      clearPendingCodeBuddySwitch();
      log(`[cli] 已应用待生效的账号切换 uid=${pending.uid}`);
      return { applied: true, uid: pending.uid };
    } catch (error) {
      const code = error && error.code;
      if (code === 'ACCOUNT_CREDENTIAL_REVOKED' || code === 'ACCOUNT_HOST_DOMAIN_MISMATCH' || code === 'ACCOUNT_FOREIGN_CHAIN') {
        clearPendingCodeBuddySwitch();
        log(`[cli] 待生效的账号切换已取消: ${(error && error.message) || error}`);
      } else {
        log(`[cli] 应用待生效的账号切换失败: ${(error && error.message) || error}`);
      }
      return { error: (error && error.message) || String(error) };
    } finally {
      pendingCodeBuddyApplying = null;
      accountSwitchInProgress = false;
    }
  })();
  return pendingCodeBuddyApplying;
}

/** CodeDaddy 未运行时由 CLI 直接切登录文件并排队，等宿主可读时自动应用（官方 CLI 立即可用新账号）。 */
async function writeOfflineCodeBuddySwitch(uid) {
  const id = String(uid || '');
  if (PROFILE.kind !== 'codebuddy') throw new Error('离线切换仅适用于 CodeDaddy');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('uid 格式无效');
  const file = accountBackupFile(id);
  if (!fs.existsSync(file)) throw new Error('账号备份不存在');
  try { if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(id); } catch (_) {}
  // 目标账号若正在换发，等它落盘后再成对写 CLI/宿主，避免旧快照覆盖新凭据。
  try {
    if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes && typeof accountTokenRefreshes.get === 'function') {
      const pendingRefresh = accountTokenRefreshes.get(id);
      if (pendingRefresh) {
        const pendingResult = await pendingRefresh;
        if (pendingResult && pendingResult.persisted === false) {
          const retried = typeof refreshAccountBackupToken === 'function'
            ? await refreshAccountBackupToken(id, { force: true })
            : null;
          if (!retried || retried.persisted === false) {
            const error = new Error('该账号刷新结果尚未写入备份 请稍后重试');
            error.code = 'ACCOUNT_CREDENTIAL_PENDING';
            throw error;
          }
        }
      }
    }
  } catch (error) {
    if (error && error.code === 'ACCOUNT_CREDENTIAL_PENDING') throw error;
  }
  if (typeof flushPendingRefreshPersistence === 'function' && !flushPendingRefreshPersistence(id)) {
    const error = new Error('该账号刷新结果尚未写入备份 请稍后重试');
    error.code = 'ACCOUNT_CREDENTIAL_PENDING';
    throw error;
  }
  if (persistedAccountRejection(id, accountBackupSignature(file))) {
    const error = new Error('该账号凭据已失效 请先重新登录该账号');
    error.code = 'ACCOUNT_CREDENTIAL_REVOKED';
    throw error;
  }
  let session = readCodeBuddyBackupSession(id);
  // CLI / 扩展共享登录文件里若就是这个账号且凭据更新（官方自己刷新过），采用它再写回：
  // 用旧备份覆盖会把刚轮换出来的 refresh token 丢掉，CLI 下次刷新直接 401 整链吊销。
  try {
    if (typeof adoptNewerPeerSession === 'function') session = adoptNewerPeerSession(session);
    else if (typeof adoptCodeBuddyCliSession === 'function') session = adoptCodeBuddyCliSession(session);
  } catch (_) {}
  if (!sessionDomainMatchesProfile(session)) {
    const error = new Error('该账号凭据不是当前客户端登录域签发 请用 登录新账号 按钮重新授权 登录会新建一条链');
    error.code = 'ACCOUNT_HOST_DOMAIN_MISMATCH';
    throw error;
  }
  // 同一条刷新链的遗留副本若由其它产品优先持有，离线切号同样拦下，避免两个产品抢跑换发。
  const foreignOfflineOwner = typeof foreignChainOwner === 'function' ? foreignChainOwner(session, id) : null;
  if (foreignOfflineOwner) {
    const error = new Error('该账号登录态已在其它产品使用 请点登录新账号在本产品重新授权');
    error.code = 'ACCOUNT_FOREIGN_CHAIN';
    throw error;
  }
  try { backupCurrent(DATA_DIR, log); } catch (_) {}
  // 离线切号也要让 CodeDaddy 原生登录文件与官方 CLI 登录文件成对切换：先快照两边原内容，
  // 先写 CLI（CLI 可能正在运行），CLI 没写成目标账号就直接取消，不动宿主文件；宿主文件写失败
  // 则把 CLI 回滚，绝不留下一个账号新一个账号旧的错位登录态。
  const offlineCliAuthTarget = typeof resolveCodeBuddyCliAuthFile === 'function' ? resolveCodeBuddyCliAuthFile() : '';
  const offlineHostSnapshot = typeof snapshotFileContent === 'function' ? snapshotFileContent(AUTH_FILE) : null;
  const offlineCliSnapshot = typeof snapshotFileContent === 'function' ? snapshotFileContent(offlineCliAuthTarget) : null;
  const offlinePendingSnapshot = typeof snapshotFileContent === 'function' ? snapshotFileContent(PENDING_CODEBUDDY_SWITCH_FILE) : null;
  // 先落一个待生效标记：万一切换过程中进程意外退出（CLI 已写新账号、宿主文件还没写），
  // 下次启动会按标记把宿主也收敛到目标账号，不会长期停在两边不同账号的错位状态。
  try { if (typeof writePendingCodeBuddySwitch === 'function') writePendingCodeBuddySwitch(id); } catch (_) {}
  let cliSync = null;
  try {
    if (typeof reconcileCodeBuddyCliAuth === 'function') cliSync = reconcileCodeBuddyCliAuth(session, { force: true });
  } catch (_) {}
  // 已经一致（already-synced/current-newer）也算「CLI 登录文件就是这个账号」，不能回报 false
  // 让桥接退回原始字节覆盖，把 CLI 文件的 id/converted/扁平字段格式破坏掉。
  let cliAuthSynced = !!(cliSync && cliSync.synced === true);
  if (!cliAuthSynced) {
    try {
      const cli = typeof readCodeBuddyCliAuthSession === 'function' ? readCodeBuddyCliAuthSession() : null;
      cliAuthSynced = !!(cli && cli.session && cli.session.account
        && accountIdentity(cli.session.account) === id
        && sessionDomainMatchesProfile(cli.session));
    } catch (_) {}
  }
  if (!cliAuthSynced) {
    try { if (typeof restoreFileContent === 'function') restoreFileContent(offlineCliSnapshot); } catch (_) {}
    try { if (typeof restoreFileContent === 'function') restoreFileContent(offlinePendingSnapshot); } catch (_) {}
    const error = new Error('官方 CLI 登录文件同步失败 已取消离线切号 请重试');
    error.code = 'CODEBUDDY_CLI_SYNC_FAILED';
    throw error;
  }
  // 写入登录文件前把 lastRefreshTime 刷到当前（同切号/CLI 对齐）：CodeDaddy 下次启动或
  // 官方 CLI 读到文件时不会立即拿刚写入的 refresh token 抢跑换发。
  try { if (typeof freshenSessionRefreshTimestamp === 'function') freshenSessionRefreshTimestamp(session); } catch (_) {}
  try {
    writeCodeBuddySessionFile(session);
  } catch (error) {
    // 原生登录文件没写成：CLI 登录文件回滚到切换前，桌面端与 CLI 仍一起停在原账号。
    try { if (typeof restoreFileContent === 'function') restoreFileContent(offlineCliSnapshot); } catch (_) {}
    try { if (typeof restoreFileContent === 'function') restoreFileContent(offlineHostSnapshot); } catch (_) {}
    try { if (typeof restoreFileContent === 'function') restoreFileContent(offlinePendingSnapshot); } catch (_) {}
    throw error;
  }
  invalidateCurrentAccountCache();
  clearTokenRejected(id);
  writeCodeBuddyNativeState(id, false);
  log(`[cli] 离线选择账号 ${id} 已写入登录文件 下次打开 CodeDaddy 自动应用`);
  return {
    ok: true,
    uid: id,
    nickname: wdCompatText((session.account && session.account.nickname) || ''),
    offline: true,
    cliAuthSynced,
    cliAuthFile: (cliSync && cliSync.file) || resolveCodeBuddyCliAuthFile(),
    hint: '已切换登录文件 CodeDaddy 下次打开时自动生效 官方 CLI 已可使用该账号积分',
  };
}

function codeBuddyClientConnected() {
  // 独立应用不连接宿主调试端口与 IDE 窗口：宿主是否在线无法由本进程直接确认。
  return false;
}

function isCodeBuddyOfflineSwitchError(error) {
  if (PROFILE.kind !== 'codebuddy') return false;
  if (error && error.code) return false;
  if (codeBuddyClientConnected()) return false;
  const message = String((error && error.message) || error || '');
  return /CodeBuddy|原生|认证|CDP|主进程|连接|超时|未确认|无法连接/i.test(message);
}
/* [cli-offline-switch] end */

/* [codebuddy-switch-guard] begin
   切号事务保护：CodeDaddy 桌面端与官方 CLI 共用同一套账号体系，两者都能发起切换。
   切换前先停掉当前账号仍在生成的对话，再把两边的登录文件成对切到目标账号；任一步失败按
   宿主实际登录态回滚/对齐 CLI，杜绝账号不同步导致的两边各拿一条链刷新、触发复用吊销。 */
// 桌面端成对切号事务进行中：pending 标记只做崩溃兜底，不允许 syncCodeBuddyAuth 把事务中的
// 宿主读取当成离线排队去重写登录文件，否则会掩盖宿主写入失败并留下错位状态。
let codeBuddyPairedSwitchInProgress = false;

function snapshotFileContent(file) {
  if (!file) return null;
  try {
    const exists = fs.existsSync(file);
    return { file, exists, text: exists ? fs.readFileSync(file, 'utf8') : '' };
  } catch (_) {
    return null;
  }
}

function restoreFileContent(snapshot) {
  if (!snapshot || !snapshot.file) return false;
  try {
    if (!snapshot.exists) {
      try { fs.unlinkSync(snapshot.file); } catch (_) {}
      return true;
    }
    fs.mkdirSync(path.dirname(snapshot.file), { recursive: true, mode: 0o700 });
    const tmp = snapshot.file + '.wdd-restore.' + process.pid + '.' + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, snapshot.text, { mode: 0o600 });
    fs.renameSync(tmp, snapshot.file);
    try { fs.chmodSync(snapshot.file, 0o600); } catch (_) {}
    return true;
  } catch (_) {
    return false;
  }
}

/** 独立应用没有可注入的 IDE 窗口：切号前无需停止宿主对话，直接放行。 */
async function stopActiveCodeBuddyConversations() {
  return { stopped: true, pages: 0, clicked: 0 };
}

/** 宿主切号失败或复核失败后，把 CLI 登录文件对齐到宿主实际状态（绝不改写宿主，避免覆盖
 *  用户观察窗内自己新登录的账号）：宿主在目标账号→强制对齐目标；宿主退回/变成其它账号→
 *  用宿主当前会话重写 CLI；读不到宿主→恢复切换前的 CLI 快照。 */
async function reconcileCodeBuddyCliAfterFailedSwitch(cliSnapshot, targetSession) {
  const targetUid = targetSession && targetSession.account ? accountIdentity(targetSession.account) : '';
  const targetAuth = targetSession && targetSession.auth && typeof targetSession.auth === 'object' ? targetSession.auth : null;
  const targetToken = targetAuth ? String(targetAuth.refreshToken || targetAuth.refresh_token || targetAuth.accessToken || targetAuth.access_token || '') : '';
  let live = null;
  try { live = codeBuddyNative && typeof codeBuddyNative.read === 'function' ? await codeBuddyNative.read() : null; } catch (_) { live = null; }
  const liveUid = live && live.account ? accountIdentity(live.account) : '';
  const liveOnTarget = (() => {
    if (!liveUid || liveUid !== targetUid) return false;
    if (!targetToken) return true;
    const liveAuth = live && live.auth && typeof live.auth === 'object' ? live.auth : null;
    if (!liveAuth) return false;
    if (typeof sameSessionCredential === 'function') return sameSessionCredential(liveAuth, targetAuth || {});
    const liveToken = String(liveAuth.refreshToken || liveAuth.refresh_token || liveAuth.accessToken || liveAuth.access_token || '');
    return liveToken === targetToken;
  })();
  if (liveOnTarget) {
    try {
      if (targetSession && typeof writeCodeBuddyCliAuthSession === 'function') {
        const synced = writeCodeBuddyCliAuthSession(targetSession, { force: true });
        if (synced && synced.synced === true) return { aligned: true, uid: liveUid, action: 'keep-target' };
      }
    } catch (_) {}
    restoreFileContent(cliSnapshot);
    return { aligned: false, uid: liveUid, action: 'restore-cli' };
  }
  if (live && live.account && live.auth && sessionDomainMatchesProfile(live)
    && typeof writeCodeBuddyCliAuthSession === 'function') {
    try {
      const synced = writeCodeBuddyCliAuthSession(live, { force: true });
      if (synced && synced.synced === true) {
        try { log(`[switch] 宿主切号未完成 已将官方 CLI 登录文件对齐到宿主当前账号 ${liveUid || '未知'}`); } catch (_) {}
        return { aligned: true, uid: liveUid, action: 'follow-host' };
      }
    } catch (_) {}
  }
  restoreFileContent(cliSnapshot);
  return { aligned: false, uid: liveUid, action: 'restore-cli' };
}
/* [codebuddy-switch-guard] end */

function syncCodeBuddyAuth() {
  const work = nativeAuthSyncTail.catch(() => {}).then(async () => {
    // CLI 离线切换排队：在 CodeDaddy 宿主重新可用前保留所选登录文件，
    // 不能被旧宿主会话或共享登录文件覆盖；宿主可读后自动应用并清除排队。
    if (PROFILE.kind === 'codebuddy') {
      const pending = readPendingCodeBuddySwitch();
      if (pending) {
        let pendingHost = null;
        try { pendingHost = await codeBuddyNative.read(); } catch (_) {}
        const pendingHostMatches = !!(pendingHost && pendingHost.account && accountIdentity(pendingHost.account) === pending.uid);
        if (pendingHostMatches) {
          // 宿主原生会话已经是排队的目标账号：说明排队切换已经生效，清除标记继续正常同步。
          clearPendingCodeBuddySwitch();
        } else if (!codeBuddyPairedSwitchInProgress) {
          let pendingSession = null;
          try { pendingSession = readCodeBuddyBackupSession(pending.uid); } catch (_) {}
          if (pendingSession) {
            // 每一轮同步都重写登录文件会不断刷新 lastRefreshTime 并惊动宿主/CLI 重载；
            // 登录文件已经是排队账号且凭据一致时不再重复写盘。
            const liveNow = readSessionFile(AUTH_FILE);
            const liveUid = liveNow && liveNow.account ? accountIdentity(liveNow.account) : '';
            const liveAuth = liveNow && liveNow.auth && typeof liveNow.auth === 'object' ? liveNow.auth : null;
            const alreadyQueued = !!liveNow && liveUid === pending.uid && !!liveAuth
              && sameSessionCredential(liveAuth, pendingSession.auth || {});
            if (!alreadyQueued) {
              try { if (typeof freshenSessionRefreshTimestamp === 'function') freshenSessionRefreshTimestamp(pendingSession); } catch (_) {}
              writeCodeBuddySessionFile(pendingSession);
              writeCodeBuddyNativeState(pending.uid, false);
              // 排队目标就是 CodeDaddy 将要使用的账号：CLI 登录文件也必须停在同一个账号，
              // 不能因为排队期间 CLI 被单独改过就留成两个账号。
              try {
                if (typeof reconcileCodeBuddyCliAuth === 'function') reconcileCodeBuddyCliAuth(pendingSession, { clearLogoutMarker: true });
              } catch (_) {}
            }
          }
          if (pendingHost && pendingHost.account) applyPendingCodeBuddySwitch().catch(() => {});
          return pendingSession;
        }
      }
    }
    let session = await codeBuddyNative.read();
    if (!session || !session.account || !session.auth) {
      // A previous 1.2.12 daemon could delete the native-current file after a
      // transient native read failure. Restore the last confirmed account (or
      // the selected primary/newest valid backup) through CodeBuddy's official
      // service instead of asking the user to log in again.
      session = await recoverCodeBuddyNativeSession();
      if (!session) {
        const nativeState = readCodeBuddyNativeState();
        if (!nativeState || nativeState.explicitLogout !== true) {
          try { session = readCodeBuddyOfficialSharedSession(); } catch (_) { session = null; }
        }
        if (!session) {
          // 只有用户显式退出才清空登录文件。重启客户端、调试端口暂不可达时原生会话
          // 会短暂读空，删掉登录文件会让后续备份全部报“未找到有效的登录信息文件”，
          // 并把最后一份可用凭据从当前登录位弄丢，切号后新账号随之失效（Issue #96）。
          if (nativeState && nativeState.explicitLogout === true) {
            if (fs.existsSync(AUTH_FILE)) fs.unlinkSync(AUTH_FILE);
          } else if (fs.existsSync(AUTH_FILE)) {
            // 15 秒一轮的兜底备份会反复走到这里；同一提示 10 分钟内只记一次，避免把日志冲掉。
            if (Date.now() - nativeAuthUnreadableLoggedAt > 10 * 60 * 1000) {
              nativeAuthUnreadableLoggedAt = Date.now();
              log('[sync] CodeDaddy 原生登录态暂不可读 保留现有登录文件等待恢复');
            }
          }
          return null;
        }
      }
    }
    // 新版 WorkBuddy Code IDE 换发成功后会把新凭据写到扩展共享文件，原生内存服务可能
    // 暂时仍返回旧会话；同一 uid 时取更新的一份，避免 daemon 拿着旧 refresh token 续期
    // 触发服务端复用检测（整条链 revoked），也让备份与宿主最新凭据保持一致。
    if (session && session.account && session.auth && typeof readCodeBuddyOfficialSharedSession === 'function') {
      try {
        const shared = readCodeBuddyOfficialSharedSession();
        if (shared && shared.account && shared.auth && accountIdentity(shared.account) === accountIdentity(session.account)) {
          const sessionStamp = sessionTimestamps(session.auth);
          const sharedStamp = sessionTimestamps(shared.auth);
          if (sharedStamp.lastRefresh > sessionStamp.lastRefresh
            || (sharedStamp.lastRefresh === sessionStamp.lastRefresh && sharedStamp.expiresAt > sessionStamp.expiresAt)) {
            session = shared;
          }
        }
      } catch (_) {}
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(session.account.uid || ''))) throw new Error('原生账号标识无效');
    // 官方 CodeBuddy CLI 与 CodeDaddy 是同一个账号体系：CLI 登录文件里若已是同一账号且
    // 凭据更新（CLI 自己刷新过），采用它，避免 daemon 拿旧值续期触发复用检测。
    if (typeof adoptCodeBuddyCliSession === 'function') {
      try { session = adoptCodeBuddyCliSession(session); } catch (_) {}
    }
    writeCodeBuddySessionFile(session);
    writeCodeBuddyNativeState(accountIdentity(session.account), false);
    // 强制对齐：CodeDaddy 当前账号变了（宿主页登录/切号/刷新）时，官方 CLI 登录文件必须
    // 立刻跟到同一个账号，不能让 CodeDaddy 与 CLI 各自停在两个账号上。
    if (typeof reconcileCodeBuddyCliAuth === 'function' && typeof codeBuddyClientConnected === 'function' && codeBuddyClientConnected()) {
      try {
        const cliSync = reconcileCodeBuddyCliAuth(session);
        if (cliSync && cliSync.synced === true) {
          log(`[cli-sync] 官方 CLI 登录文件已同步为 CodeDaddy 当前账号 ${accountIdentity(session.account)}`);
        }
      } catch (_) {}
    }
    return session;
  });
  nativeAuthSyncTail = work;
  return work;
}

// 独立应用没有渲染进程账号可轮询：登录文件写入后 currentAccount() 即权威结果。
async function verifySwitchAccountInRenderer(acct) {
  const expectedUid = String((acct && acct.uid) || '');
  if (!expectedUid) return;
  invalidateCurrentAccountCache();
  const current = currentAccount();
  if (current && accountIdentity(current) === expectedUid) {
    log('[switch] CodeDaddy 登录文件已确认目标账号');
    return;
  }
  log('[switch] CodeDaddy 登录文件未确认目标账号');
}

// 切号后的共享池归属迁移：先确认 renderer 账号，5 秒未确认转内存重试队列。
// 状态同时落盘，daemon 重启后仍能继续未完成的迁移。
const OWNERSHIP_MIGRATION_FILE = path.join(DATA_DIR, 'ownership-migration.json');
const ownershipMigration = createOwnershipMigration({
  confirm: async (uid) => {
    // 独立应用没有渲染进程账号可轮询：登录位写入后 currentAccount() 就是权威结果。
    invalidateCurrentAccountCache();
    const current = currentAccount();
    if (!current) return 'unavailable';
    return accountIdentity(current) === String(uid) ? 'confirmed' : 'timeout';
  },
  migrate: async (uid, sessionId) => {
    if (!sharedSessionPoolEnabled()) return null;
    // 带 sessionId 的待迁移项来自落盘 pending（多账号/单会话并存）。会话已经
    // 被删除或迁走是确定性结论，重试也不会成功：标记 fatal 让队列直接出队。
    if (sessionId) {
      const rows = await sqliteQuery('SELECT id FROM sessions WHERE id = ? LIMIT 1;', [sessionId]);
      if (!rows.length) {
        const missing = new Error('会话已不存在 跳过归属迁移: ' + String(sessionId).slice(0, 8));
        missing.fatal = true;
        throw missing;
      }
    }
    try {
      const migrated = await migrateSharedPoolOwnership(uid, 'shared-pool-switch');
      // 归属迁移完成后目标账号才拥有同一批会话/工作区行，补投一次切号时暂存的置顶状态。
      try { await flushSessionPins(); } catch (_) {}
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

const CODEBUDDY_SWITCH_STABLE_DELAYS_MS = [500, 600, 900];
const CODEBUDDY_SWITCH_MAX_CORRECTIONS = 2;

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 快速连续切号时，CodeBuddy 扩展宿主可能还在为由旧账号发起的 token 刷新收尾；
// 刷新结果晚到后会写回共享登录文件，主进程照单全收把刚切好的账号又切回去。
// 切号事务里给目标账号留一段稳定观察窗：发现回写就用已校验备份重写一次，
// 稳定通过才继续后续归属迁移，避免在漂移的登录态上搬会话目录。
async function ensureCodeBuddySwitchStable(session, expectedUid, options = {}) {
  const expected = String(expectedUid || '');
  if (!expected) throw new Error('缺少目标账号标识');
  const previousUid = String(options.previousUid || '');
  const allowCorrect = options.allowCorrect !== false;
  const deadline = Date.now() + 8000;
  let corrections = 0;
  let index = 0;
  while (index < CODEBUDDY_SWITCH_STABLE_DELAYS_MS.length) {
    if (Date.now() > deadline) throw new Error('账号切换后登录态复核超时');
    await waitMs(CODEBUDDY_SWITCH_STABLE_DELAYS_MS[index]);
    let current = null;
    try { current = await codeBuddyNative.read(); } catch (_) { current = null; }
    const currentUid = current && current.account ? String(current.account.uid || '') : '';
    if (currentUid === expected) { index += 1; continue; }
    // 只有「登录态退回切号前已知账号」或「短暂读空」才是宿主晚到刷新写回；
    // 读到其它账号视为用户在观察窗内新登录，绝不能覆盖。
    const revertedToKnown = currentUid === '' || (previousUid !== '' && currentUid === previousUid);
    if (!allowCorrect || !revertedToKnown) {
      const error = new Error(allowCorrect
        ? '检测到切换期间登录了其他账号 已停止切换 请确认登录态后重试'
        : '账号范围任务发现登录态变为其他账号 已停止本次切换');
      error.code = 'CODEBUDDY_SWITCH_USER_LOGIN';
      throw error;
    }
    corrections += 1;
    if (corrections > CODEBUDDY_SWITCH_MAX_CORRECTIONS) throw new Error('账号切换后被宿主反复回写为其他账号');
    log(`[switch] 登录态被宿主回写为 ${currentUid || '空账号'} 重新写入目标账号 ${expected}`);
    const replaced = await codeBuddyNative.replace(session);
    if (!replaced || String(replaced.uid) !== expected) throw new Error('CodeBuddy 未确认账号重新写入');
    const synced = await syncCodeBuddyAuth();
    if (!synced || accountIdentity(synced.account) !== expected) throw new Error('CodeBuddy 账号复核失败');
    backupCurrent(DATA_DIR, log);
    index = 0;
  }
  const finalSession = await syncCodeBuddyAuth();
  if (!finalSession || accountIdentity(finalSession.account) !== expected) throw new Error('CodeBuddy 账号最终复核失败');
  return finalSession;
}

/** CodeDaddy 面板点击当前已是目标账号时：只把官方 CLI 登录文件按官方格式对齐到当前账号，
 *  不重放完整切号事务，也不覆盖宿主正在使用的链（issue #117 同账号切号边界）。 */
async function alignCodeBuddyCliForSameAccount(uid) {
  if (PROFILE.kind !== 'codebuddy') return { cliAuthSynced: false, cliAuthFile: '' };
  try {
    // 若该账号还有上次刷新成功后未落盘的新凭据，先补写备份：否则后面同步 CLI 会拿到旧 refresh token。
    if (typeof flushPendingRefreshPersistence === 'function' && !flushPendingRefreshPersistence(String(uid))) {
      return { cliAuthSynced: false, cliAuthFile: typeof resolveCodeBuddyCliAuthFile === 'function' ? resolveCodeBuddyCliAuthFile() : '' };
    }
    const synced = await syncCodeBuddyAuth();
    if (!synced || !synced.account || accountIdentity(synced.account) !== String(uid)) {
      return { cliAuthSynced: false, cliAuthFile: typeof resolveCodeBuddyCliAuthFile === 'function' ? resolveCodeBuddyCliAuthFile() : '' };
    }
    let session = synced;
    if (typeof adoptNewerPeerSession === 'function') session = adoptNewerPeerSession(session);
    const cliSync = typeof reconcileCodeBuddyCliAuth === 'function'
      ? reconcileCodeBuddyCliAuth(session, { clearLogoutMarker: true })
      : null;
    let cliAuthSynced = !!(cliSync && cliSync.synced === true);
    const cliAuthFile = (cliSync && cliSync.file)
      || (typeof resolveCodeBuddyCliAuthFile === 'function' ? resolveCodeBuddyCliAuthFile() : '');
    if (!cliAuthSynced) {
      try {
        const cli = typeof readCodeBuddyCliAuthSession === 'function' ? readCodeBuddyCliAuthSession() : null;
        cliAuthSynced = !!(cli && cli.session && cli.session.account
          && accountIdentity(cli.session.account) === String(uid)
          && (typeof sessionDomainMatchesProfile !== 'function' || sessionDomainMatchesProfile(cli.session)));
      } catch (_) {}
    }
    return { cliAuthSynced, cliAuthFile };
  } catch (_) {
    return { cliAuthSynced: false, cliAuthFile: '' };
  }
}

/** 同账号无操作切号时顺带把共享个性化归属对齐到当前账号，避免外部登录导致 activeUid 漂移后阻断下次切号。 */
function alignSharedPersonaForSameAccount(uid) {
  if (PROFILE.kind !== 'workbuddy') return;
  try {
    syncSharedPersonaForSwitch({ dataRoot: PROFILE.dataRoot, backupRoot: DATA_DIR, accounts: listAccounts(DATA_DIR), sourceUid: String(uid), targetUid: String(uid) });
  } catch (error) {
    log(`[switch] 对齐共享个性化归属失败: ${error.message}`);
  }
}

async function switchAccountForProfile(uid, options = {}) {
  const switchStartedAt = Date.now();
  lastAccountSwitchAt = switchStartedAt;
  if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
  // 源账号缓存最长 5 分钟：切号前强制重新解析宿主登录位，避免拿滞后身份误判「同账号」或无操作。
  if (typeof invalidateCurrentAccountCache === 'function') invalidateCurrentAccountCache();
  // 目标账号若正在后台换发（面板保活/401 自愈），先等它落盘再切：否则切号把刷新前的
  // 旧快照写进宿主，宿主立即刷新会与在途换发撞车，触发服务端复用检测吊销整链。
  try {
    if (typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes
      && typeof accountTokenRefreshes.get === 'function') {
      const pendingRefresh = accountTokenRefreshes.get(String(uid));
      if (pendingRefresh) {
        const pendingResult = await pendingRefresh;
        if (pendingResult && pendingResult.persisted === false) {
          // 服务端已轮换但结果没落盘：先重试落盘；仍失败就中止切号，绝不把旧 refresh token 写进宿主。
          const retried = typeof refreshAccountBackupToken === 'function'
            ? await refreshAccountBackupToken(String(uid), { force: true })
            : null;
          if (!retried || retried.persisted === false) {
            const error = new Error('该账号刷新结果尚未写入备份 请稍后重试');
            error.code = 'ACCOUNT_CREDENTIAL_PENDING';
            throw error;
          }
        }
      }
    }
  } catch (error) {
    if (error && error.code === 'ACCOUNT_CREDENTIAL_PENDING') throw error;
  }
  if (typeof flushPendingRefreshPersistence === 'function' && !flushPendingRefreshPersistence(String(uid))) {
    const error = new Error('该账号刷新结果尚未写入备份 请稍后重试');
    error.code = 'ACCOUNT_CREDENTIAL_PENDING';
    throw error;
  }
  const switchingFromUid = String((currentAccount() || {}).uid || '').trim();
  // 切走的源账号若也有在途换发（面板保活/401 自愈），先等它落盘再 backupCurrent，
  // 否则切号完成后那次换发才落盘，备份与宿主会短暂各持一条链。
  try {
    if (switchingFromUid && typeof accountTokenRefreshes !== 'undefined' && accountTokenRefreshes
      && typeof accountTokenRefreshes.get === 'function') {
      const pendingSourceRefresh = accountTokenRefreshes.get(switchingFromUid);
      if (pendingSourceRefresh) {
        const sourceResult = await pendingSourceRefresh;
        if (sourceResult && sourceResult.persisted === false
          && typeof flushPendingRefreshPersistence === 'function' && !flushPendingRefreshPersistence(switchingFromUid)) {
          const error = new Error('源账号刷新结果尚未写入备份 请稍后重试');
          error.code = 'ACCOUNT_CREDENTIAL_PENDING';
          throw error;
        }
      }
    }
  } catch (error) {
    if (error && error.code === 'ACCOUNT_CREDENTIAL_PENDING') throw error;
  }
  await captureSessionPins();
  let switchBackupFile = '';
  try { switchBackupFile = accountBackupFile(uid); } catch (_) {}
  // 旧拒绝记录只对旧签名有效：若本产品登录位/官方同账号登录文件里已有新链（重新登录），
  // 先安全接回新凭据再判断，避免拿已过期的拒绝记录拦住本来可用的账号。
  try { if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(uid); } catch (_) {}
  // 宿主登录域校验：WorkBuddy 5.13 只刷新自身登录域签发的链，把其它产品域名签发的
  // 备份写进登录位会被宿主立刻判失效并退出登录。域不匹配只允许重新登录新建一条链。
  let switchBackupSession = null;
  if (switchBackupFile) {
    try { switchBackupSession = readSessionFile(switchBackupFile); } catch (_) { switchBackupSession = null; }
  }
  if (switchBackupSession && !sessionDomainMatchesProfile(switchBackupSession)) {
    const error = new Error('该账号凭据不是当前客户端登录域签发 请用 登录新账号 按钮重新授权 登录会新建一条链');
    error.code = 'ACCOUNT_HOST_DOMAIN_MISMATCH';
    throw error;
  }
  // 切号时绝不主动换发。accessToken 有 28 天有效期，提前换发只会和宿主自己的刷新撞车：
  // 宿主先读到旧 refresh token，我们抢先换发把它作废，宿主随后用旧值刷新就触发复用检测，
  // 服务端把整条链（含我们刚换到的那份）一起吊销。实测 10:04:32 切号，10:05:36 熔断，
  // 整段只有本产品的两次刷新和宿主的自动刷新。
  // 服务端明确拒绝过这份凭据（同签名）就直接拦下：死链写进宿主只会被清空，而且绝不能再
  // 拿它换发一次——重放死 refresh token 会触发账号级吊销，把同账号在其它产品正在使用的
  // 会话一起踢下线。刷新救不回已吊销的链，只有重新登录新建一条链（备份签名变化）能解除。
  const rejectedNow = !!switchBackupFile
    && !!persistedAccountRejection(uid, accountBackupSignature(switchBackupFile));
  if (rejectedNow) {
    const error = new Error('该账号凭据已失效 请用 登录新账号 按钮以该账号重新授权 登录会新建一条链');
    error.code = 'ACCOUNT_CREDENTIAL_REVOKED';
    throw error;
  }
  // 这条刷新链若被优先级更高的其它产品副本持有（旧版跨产品镜像或手动导入留下的同链副本），
  // 切进去会让两个产品拿同一条链抢跑换发触发账号级吊销：直接拦下，请用户在本产品重新登录。
  const foreignOwner = switchBackupSession && typeof foreignChainOwner === 'function'
    ? foreignChainOwner(switchBackupSession, uid)
    : null;
  if (foreignOwner) {
    const error = new Error('该账号登录态已在其它产品使用 请点登录新账号在本产品重新授权');
    error.code = 'ACCOUNT_FOREIGN_CHAIN';
    throw error;
  }
  if (!codeBuddyNative) {
    // 目标账号若就是宿主登录位当前正在使用的账号（宿主直接登录了新链、currentAccount 缓存
    // 滞后）：先把宿主当前链同步进备份。否则后面 freshen 时间戳后，switchTo 的新鲜度守卫会
    // 被刷新的时间戳误导，用旧备份反向覆盖宿主刚换到的新链。
    try {
      const liveTargetFile = liveSessionPath(PROFILE);
      const liveTarget = liveTargetFile ? readSessionFile(liveTargetFile) : null;
      const liveTargetUid = liveTarget && liveTarget.account ? accountIdentity(liveTarget.account) : '';
      if (liveTarget && liveTargetUid === String(uid) && liveTarget.auth
        && switchBackupSession && switchBackupSession.auth
        && typeof sameSessionCredential === 'function'
        && !sameSessionCredential(liveTarget.auth, switchBackupSession.auth)
        && typeof adoptLiveAccountSession === 'function') {
        adoptLiveAccountSession(uid, { profileId: PROFILE.id, file: liveTargetFile, session: liveTarget }, { preferLive: true });
        switchBackupSession = readSessionFile(switchBackupFile) || switchBackupSession;
      }
    } catch (_) {}
    // 切走前先把宿主当前登录态（可能刚刷新轮换过）同步回备份：防抖 1.5s 内的新 token
    // 只存在于宿主文件，切走后备份仍是旧 refresh token，之后再拿它刷新会触发复用检测。
    if (switchingFromUid && switchingFromUid !== String(uid)) {
      try { if (typeof backupCurrent === 'function') backupCurrent(DATA_DIR, log); } catch (_) {}
    }
    let sharing = null;
    if (PROFILE.kind === 'workbuddy') {
      try {
        sharing = syncSharedPersonaForSwitch({ dataRoot: PROFILE.dataRoot, backupRoot: DATA_DIR,
          accounts: listAccounts(DATA_DIR), sourceUid: String((currentAccount() || {}).uid || ''), targetUid: String(uid) });
      } catch (error) {
        // 个性化同步失败不能阻断账号切换：applySharedPersona 失败时已自行回滚，这里只记录并继续切号。
        log(`[switch] 同步个性化设置失败 已继续切换: ${error.message}`);
      }
    }
    // 同账号的官方 CLI / 扩展共享登录文件里若凭据比备份新（CLI 自己刷新过），先采用回备份
    // 再写入登录位：拿被轮换掉的旧 refresh token 切号，宿主一刷新就触发整链吊销。
    try { if (typeof adoptNewerPeerSessionIntoBackup === 'function') adoptNewerPeerSessionIntoBackup(uid); } catch (_) {}
    // switchTo 逐字节复制备份：备份里若还带宿主文件采集来的旧扁平副本，会把刷新前的
    // refresh token 写回宿主登录位。写入前先清理（加密信封文件移除残留，明文文件对齐）。
    try { if (typeof repairFlatCredentialFile === 'function' && switchBackupFile) repairFlatCredentialFile(switchBackupFile); } catch (_) {}
    // 再把备份的 lastRefreshTime 刷成当前时间：宿主与 hosted CLI 恢复该会话后的立即刷新会被
    // 30 秒 success-cooldown 跳过，避免两个认证源同时拿刚写入的 refresh token 抢跑换发。
    try { if (typeof freshenBackupRefreshTimestamp === 'function' && switchBackupFile) freshenBackupRefreshTimestamp(switchBackupFile); } catch (_) {}
    let result;
    try { result = await switchTo(DATA_DIR, uid, log); }
    catch (error) { if (sharing && sharing.rollback) sharing.rollback(); throw error; }
    // 登录位写完后兜底清理顶层扁平副本残留：只动 token/refreshToken 等顶层副本键，不动 auth 与信封。
    try { if (result && typeof repairFlatCredentialFile === 'function') repairFlatCredentialFile(result.authFile || AUTH_FILE); } catch (_) {}
    // 登录位已切到新账号：官方 CLI 登录文件只归 CodeDaddy 的账号体系对齐，
    // WorkDaddy 与其它产品各自独立登录，不再动其它产品的登录文件。
    if (PROFILE.kind === 'codebuddy') {
      try {
        if (result && typeof syncCodeBuddyCliAuthForUid === 'function') {
          syncCodeBuddyCliAuthForUid(uid, result.authFile || AUTH_FILE);
        }
      } catch (_) {}
    }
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
    if (!options.skipSessionMigration && switchingFromUid && switchingFromUid !== String(uid)) {
      invalidateCurrentAccountCache();
      await syncSessionPins(switchingFromUid, uid);
    }
    return Object.assign(result, { sharedPoolMigration, sharedPoolMigrationError });
  }
  await syncCodeBuddyAuth();
  if (fs.existsSync(AUTH_FILE)) backupCurrent(DATA_DIR, log);
  const file = accountBackupFile(uid);
  let session = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parseAuthJson(session, {strict:true})) throw new Error('账号备份无效或不属于当前地区');
  if (accountIdentity(session.account) !== String(uid)) throw new Error('账号备份标识不匹配');
  if (!wdCompatAuthToken(session.auth)) {
    if (wdCompatContainsEncryptedFields(session)) throw new Error('账号备份中的加密凭据无法解密 请重新登录后再导出');
    throw new Error('账号备份中无 accessToken');
  }
  // 目标账号若在官方 CLI / 扩展共享登录文件里且凭据更新（官方自己刷新过），必须用那份去切：
  // 拿备份里的旧 refresh token 写进宿主，宿主随后一刷新就 401 并触发复用检测把整链吊销。
  try {
    if (typeof adoptNewerPeerSession === 'function') session = adoptNewerPeerSession(session);
  } catch (_) {}
  // 采用官方 CLI/共享登录位里更新的凭据后会话可能换了链或时间戳，再判一次同链副本归属。
  const foreignAfterAdopt = typeof foreignChainOwner === 'function' ? foreignChainOwner(session, uid) : null;
  if (foreignAfterAdopt) {
    const error = new Error('该账号登录态已在其它产品使用 请点登录新账号在本产品重新授权');
    error.code = 'ACCOUNT_FOREIGN_CHAIN';
    throw error;
  }
  if (!sessionDomainMatchesProfile(session)) {
    const error = new Error('该账号凭据不是当前客户端登录域签发 请用 登录新账号 按钮重新授权 登录会新建一条链');
    error.code = 'ACCOUNT_HOST_DOMAIN_MISMATCH';
    throw error;
  }
  // 目标备份若带顶层扁平凭据副本（从 WorkBuddy 宿主文件采集来的），写入宿主前先清理：明文
  // 文件对齐到 auth，加密信封文件移除旧格式残留，避免把刷新前的旧 refresh token 交给宿主。
  try { if (typeof syncFlatCredentialFields === 'function' && session && session.auth) syncFlatCredentialFields(session, session, session.auth, session.account); } catch (_) {}
  const previousUid = switchingFromUid || String((currentAccount() || {}).uid || '');
  // 切换前先停掉当前账号仍在生成的对话：旧账号的流式回复/工具执行还在跑时切走登录态，
  // 后续收尾请求会用旧凭据触发 401，或把消息与归属写乱；停不下来直接拒绝切换。
  if (previousUid !== String(uid) && typeof stopActiveCodeBuddyConversations === 'function') {
    await stopActiveCodeBuddyConversations('account-switch');
  }
  // CodeDaddy 与官方 CLI 共用同一条链，必须一起切到目标账号：先快照并写入官方 CLI 登录文件
  // （CLI 可能正运行），失败则宿主尚未改动直接取消；宿主写入/复核失败时按宿主实际登录态
  // 回滚或对齐 CLI，绝不允许出现桌面端与 CLI 各停在一个账号的错位状态。
  const pairedCliAuthFile = typeof resolveCodeBuddyCliAuthFile === 'function' ? resolveCodeBuddyCliAuthFile() : '';
  const pairedCliSnapshot = typeof snapshotFileContent === 'function' ? snapshotFileContent(pairedCliAuthFile) : null;
  const pairedPendingSnapshot = typeof snapshotFileContent === 'function' && typeof PENDING_CODEBUDDY_SWITCH_FILE !== 'undefined'
    ? snapshotFileContent(PENDING_CODEBUDDY_SWITCH_FILE) : null;
  // 成对写入前先落待生效标记：切号中途进程意外退出（CLI 已写新账号、宿主还没写）时，
  // 下次启动会按标记把宿主也收敛到目标账号，不会长期停在两边不同账号的错位状态。
  codeBuddyPairedSwitchInProgress = true;
  try { if (typeof writePendingCodeBuddySwitch === 'function') writePendingCodeBuddySwitch(String(uid)); } catch (_) {}
  let pairedCliSynced = false;
  if (pairedCliAuthFile && typeof writeCodeBuddyCliAuthSession === 'function') {
    let cliPre = null;
    try { cliPre = writeCodeBuddyCliAuthSession(session, { force: true }); } catch (_) { cliPre = null; }
    pairedCliSynced = !!(cliPre && cliPre.synced === true);
    if (!pairedCliSynced) {
      try {
        const cli = typeof readCodeBuddyCliAuthSession === 'function' ? readCodeBuddyCliAuthSession() : null;
        pairedCliSynced = !!(cli && cli.session && cli.session.account
          && accountIdentity(cli.session.account) === String(uid)
          && sessionDomainMatchesProfile(cli.session));
      } catch (_) {}
    }
    if (!pairedCliSynced) {
      try { if (typeof restoreFileContent === 'function') restoreFileContent(pairedCliSnapshot); } catch (_) {}
      try { if (typeof restoreFileContent === 'function') restoreFileContent(pairedPendingSnapshot); } catch (_) {}
      codeBuddyPairedSwitchInProgress = false;
      const error = new Error('官方 CLI 登录文件同步失败 已停止切换 请重试');
      error.code = 'CODEBUDDY_CLI_SYNC_FAILED';
      throw error;
    }
  }
  // 写入前把时间戳刷到当前时间，让宿主与 CLI 的立即刷新都被 30s success-cooldown 跳过
  // （与 WorkBuddy 分支一致），避免双方拿同一 refresh token 抢跑换发触发复用吊销。
  try { if (typeof freshenSessionRefreshTimestamp === 'function') freshenSessionRefreshTimestamp(session); } catch (_) {}
  let result;
  try {
    result = await codeBuddyNative.replace(session);
    if (!result || String(result.uid) !== String(session.account.uid)) throw new Error('CodeBuddy 未确认账号切换');
  } catch (error) {
    // 宿主没切成功：按宿主实际登录态回滚/对齐官方 CLI 登录文件，不能只切了 CLI 留下两个账号。
    try { if (typeof reconcileCodeBuddyCliAfterFailedSwitch === 'function') await reconcileCodeBuddyCliAfterFailedSwitch(pairedCliSnapshot, session); } catch (_) {}
    try { if (typeof restoreFileContent === 'function') restoreFileContent(pairedPendingSnapshot); } catch (_) {}
    codeBuddyPairedSwitchInProgress = false;
    throw error;
  }
  let current;
  try {
    current = await syncCodeBuddyAuth();
    if (!current || accountIdentity(current.account) !== String(uid)) throw new Error('CodeBuddy 账号复核失败');
    backupCurrent(DATA_DIR, log);
    await ensureCodeBuddySwitchStable(session, uid, {
      previousUid,
      allowCorrect: options.skipSessionMigration !== true,
    });
  } catch (error) {
    // 复核/稳定窗失败（含用户在观察窗内自己登录了其它账号）：不改写宿主，按宿主当前账号
    // 对齐官方 CLI 登录文件，保证桌面端与 CLI 仍指向同一个账号后再把失败抛给上层。
    try { if (typeof reconcileCodeBuddyCliAfterFailedSwitch === 'function') await reconcileCodeBuddyCliAfterFailedSwitch(pairedCliSnapshot, session); } catch (_) {}
    try { if (typeof restoreFileContent === 'function') restoreFileContent(pairedPendingSnapshot); } catch (_) {}
    codeBuddyPairedSwitchInProgress = false;
    throw error;
  }
  // 宿主与 CLI 都已稳定在目标账号上：收尾清掉本次成对切换的待生效标记。
  try {
    if (typeof readPendingCodeBuddySwitch === 'function' && typeof clearPendingCodeBuddySwitch === 'function') {
      const leftPending = readPendingCodeBuddySwitch();
      if (leftPending && String(leftPending.uid) === String(uid)) clearPendingCodeBuddySwitch();
    }
  } catch (_) {}
  codeBuddyPairedSwitchInProgress = false;
  // CodeDaddy 与官方 CodeBuddy CLI 必须是同一个账号：宿主切换/复核完成后，强制把官方 CLI
  // 登录文件对齐到目标账号（含把刚刷新出的凭据写过去），避免 CLI 还停在旧账号或拿着旧
  // refresh token 换发，触发服务端复用检测把整条链一起吊销。
  let cliAuthSynced = false;
  let cliAuthFile = '';
  try {
    const targetSession = readSessionFile(accountBackupFile(uid)) || current;
    const cliSync = reconcileCodeBuddyCliAuth(targetSession, { clearLogoutMarker: true });
    cliAuthFile = (cliSync && cliSync.file) || resolveCodeBuddyCliAuthFile();
    if (cliSync && cliSync.synced === true) {
      cliAuthSynced = true;
      log(`[cli-sync] CodeDaddy 与官方 CLI 登录态已同步为 ${uid}`);
    } else {
      const cli = readCodeBuddyCliAuthSession();
      cliAuthSynced = !!(cli && cli.session && cli.session.account
        && accountIdentity(cli.session.account) === String(uid));
    }
  } catch (_) {}
  // 登录态已切换，再把会话归属迁到新账号。存在未确认的迁移 journal 时必须先恢复，
  // 不能在未知状态上继续搬目录，否则会把已提交的数据再次移动/回滚。
  let sharedPoolMigration = null;
  let sharedPoolMigrationError = '';
  if (sharedSessionPoolEnabled() && codeBuddyFiles && !options.skipSessionMigration) {
    let pending = null;
    try { pending = codeBuddyFiles.inspectMigration(); } catch (_) {}
    if (pending && pending.recoveryRequired) {
      sharedPoolMigrationError = '上次会话迁移结果未确认 请先在会话页完成恢复后再切换账号';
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
  if (!options.skipSessionMigration && switchingFromUid && switchingFromUid !== String(uid)) {
    invalidateCurrentAccountCache();
    await syncSessionPins(switchingFromUid, uid);
  }
  // 按账号范围临时切号（skipSessionMigration）只切登录态，不改任务归属：
  // 与 WorkBuddy 分支一致，只有用户显式切号才迁移自动化任务。
  if (!options.skipSessionMigration) migrateAutomationOwnership(uid);
  noteAccountSwitchWatermark(switchStartedAt);
  return {
    uid: String(uid),
    nickname: wdCompatText(current.account.nickname),
    nativeSwitched: true,
    cliAuthSynced,
    cliAuthFile,
    sharedPoolMigration,
    sharedPoolMigrationError,
  };
}

function scheduleBackup(reason) {
  if (backupTimer) clearTimeout(backupTimer);
  backupTimer = setTimeout(async () => {
    backupTimer = null;
    try {
      if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
      // 登录文件发生变化：让下一次 currentAccount() 重新解析，而不是继续用缓存身份。
      invalidateCurrentAccountCache();
      if (codeBuddyNative) await syncCodeBuddyAuth();
      // 宿主主认证刷新只写 auth，宿主文件顶层旧格式的扁平副本会停在刷新前的旧 refresh token；
      // 每次登录文件变化/定时备份都把残留清掉（加密信封文件移除、明文 CLI 文件对齐）。
      try { if (typeof repairFlatCredentialFile === 'function') repairFlatCredentialFile(AUTH_FILE); } catch (_) {}
      backupCurrent(DATA_DIR, log);
      scheduleBackup.quietAuthAbsentLogged = false;
      // 用户在客户端登录页直接登录新账号时不走切号接口，这里补上切号后的会话归属处理，
      // 否则新账号登录后看到的还是空的会话列表。切号接口自己会迁移，30 秒内不重复处理。
      const liveUid = String((currentAccount() || {}).uid || '');
      if (/^[A-Za-z0-9_-]{1,128}$/.test(liveUid)) {
        lastSeenLiveAt = Date.now();
        const fromUid = lastSeenLiveUid;
        if (liveUid !== fromUid) {
          lastSeenLiveUid = liveUid;
          if (fromUid && Date.now() - lastAccountSwitchAt > 30000) {
            log(`[sync] 检测到宿主直接换号为 ${liveUid} 开始迁移会话归属`);
            if (sharedSessionPoolEnabled()) {
              migrateSharedPoolOwnership(liveUid, 'host-login').catch((error) => {
                log(`[shared-pool-switch] 宿主换号后归属迁移失败: ${error.message}`);
              });
            }
            syncSessionPins(fromUid, liveUid).catch(() => {});
            noteAccountSwitchWatermark(Date.now());
          }
        }
      }
    } catch (e) {
      const message = String((e && e.message) || e);
      // 宿主退出登录（clean 删除登录文件并写 .logged-out）、宿主迁移/写盘的瞬间没有可解析的
      // 登录文件属于正常状态：静默等待下一次登录或文件变化，不反复刷失败日志。
      if (/未找到有效的登录信息文件|未找到可解析的登录文件/.test(message)) {
        if (!scheduleBackup.quietAuthAbsentLogged) {
          scheduleBackup.quietAuthAbsentLogged = true;
          log(`[sync] ${reason} 登录文件暂不可用 已等待宿主登录或写入完成`);
        }
        return;
      }
      log(`[sync] ${reason} 触发备份失败: ${message}`);
    }
  }, BACKUP_DEBOUNCE);
}

// 兜底：登录文件本身变化（每次打开/刷新 WorkBuddy 都会重写该文件）
// 监听与轮询都跟随最新登录位：WorkBuddy 5.13 迁移到 <数据根>/auth/ 后旧目录的监听不再
// 覆盖真实文件，这里同时覆盖旧目录、动态解析目录与数据根 auth/，定时任务会补挂新目录。
const watchedAuthDirs = new Map();
const watchedAuthFiles = new Set();
function refreshAuthWatchers() {
  if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile();
  if (!AUTH_FILE && !(PROFILE && PROFILE.authFile)) return;
  const dirs = [];
  const files = [];
  const addDir = (dir) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  const addAuthFile = (file) => {
    if (!file) return;
    const resolved = path.resolve(file);
    if (!files.includes(resolved)) files.push(resolved);
    try { addDir(authDir(file)); } catch (_) {}
  };
  addAuthFile(AUTH_FILE);
  try { addAuthFile(resolveAuthFileNow()); } catch (_) {}
  if (PROFILE && PROFILE.kind === 'workbuddy' && PROFILE.dataRoot) {
    addDir(path.join(PROFILE.dataRoot, 'auth'));
  }
  for (const dir of dirs) {
    if (watchedAuthDirs.has(dir)) continue;
    try {
      const watcher = fs.watch(dir, (event, filename) => {
        if (filename && !/\.info$/i.test(String(filename))) return;
        scheduleBackup('auth-directory-change');
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch (_) {}
        watchedAuthDirs.delete(dir);
      });
      watchedAuthDirs.set(dir, watcher);
    } catch (e) {
      if (!watchedAuthDirs.has('warn:' + dir)) {
        watchedAuthDirs.set('warn:' + dir, null);
        log(`[sync] 无法监听认证目录: ${e.message}`);
      }
    }
  }
  for (const file of files) {
    if (watchedAuthFiles.has(file)) continue;
    watchedAuthFiles.add(file);
    try {
      // 固定路径轮询保留给显式 WBSWITCH_AUTH_FILE 和不支持目录事件的文件系统。
      fs.watchFile(file, { interval: WATCH_INTERVAL }, (cur, prev) => {
        if (!fs.existsSync(file)) return;
        if (cur.mtimeMs !== prev.mtimeMs) scheduleBackup('file-change');
      });
    } catch (_) {}
  }
}
refreshAuthWatchers();

