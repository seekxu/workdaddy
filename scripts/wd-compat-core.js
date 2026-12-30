'use strict';

// WorkBuddy 5.6+ $wbEncrypted 字段信封解密适配与 Windows 客户端定位。
// 由 lib.js 注入平台标记与数据目录判断，保持 lib.js 的对外导出与 CLI 兼容。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// 被 wdCompatStaticKey 以 ELECTRON_RUN_AS_NODE=1 方式再次执行本文件时派生密钥并退出。
// 密钥只写父子进程管道；该绑定仅存在于 WorkBuddy 的 Electron 运行时内。
if (process.argv.includes('--wd-compat-print-key')) {
  try {
    const binding = process._linkedBinding('electron_browser_workbuddy_storage');
    const payload = JSON.parse(binding.loggerGet());
    if (payload && payload.version === 1 && typeof payload.atRestSecretKey === 'string') {
      const key = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest();
      process.stdout.write(`WD_COMPAT_KEY ${key.toString('base64')}\n`);
      key.fill(0);
      process.exit(0);
    }
    process.stderr.write('payload schema mismatch');
    process.exit(4);
  } catch (e) { process.stderr.write(String(e.message || e).slice(0, 200)); process.exit(3); }
}

function createWdCompatCore(deps) {
  const { IS_WIN, IS_MAC, PLATFORM_DATA_DIR, isLegacyDataDir } = deps;
// ===================== [wd-compat] WorkBuddy 5.6+ $wbEncrypted 字段信封解密适配 =====================
// WorkBuddy 5.6 起对 workbuddy.cn 域账号启用 at-rest 字段级加密（编译期策略，无用户开关）：
//   auth/account 文件中 nickname/phoneNumber/accessToken/refreshToken 等写为
//   {"$wbEncrypted":1,"envelope":"<base64(JSON)>"}，内层 AES-256-GCM（sym-v1 帧 + AAD）。
// 方案：读取端解密——经 WorkBuddy 自带 Electron（ELECTRON_RUN_AS_NODE=1）子进程调用原生
//   绑定取密钥负载并派生密钥；密钥只经管道回传、内存缓存、绝不落盘、绝不写日志。
// 失败语义：任何一步失败保留原值、60s 后允许重试——不阻断账号管理，界面以「(已加密)」占位降级。
const WD_COMPAT = {
  key: null,
  keyFingerprint: '',
  derivedAt: 0,
  keyFailAt: 0,
  keyFailReason: '',
  keyMismatchAt: 0,
  lastRotationAt: 0,
  decOk: 0,
  decFail: 0,
};
const WD_COMPAT_KEY_RETRY_MS = 60000;
// 磁盘上的信封 keyId 变过（客户端升级/换机）时，缓存的密钥会一直解不开；只有重新
// 取钥才可能恢复。取到的新密钥仍然解不开时按「密钥不匹配」冷却 5 分钟，避免每份
// 登录文件、每次轮询都去拉一个 Electron 子进程。
const WD_COMPAT_KEY_MISMATCH_TTL_MS = 5 * 60 * 1000;


function isWbEncryptedEnvelope(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && v.$wbEncrypted === 1 && typeof v.envelope === 'string';
}

function wdCompatContainsEncryptedFields(value) {
  if (isWbEncryptedEnvelope(value)) return true;
  if (Array.isArray(value)) return value.some(wdCompatContainsEncryptedFields);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).some(wdCompatContainsEncryptedFields);
}

/** 信封字段的展示兜底：取钥不可用时显示占位而非整段密文/[object Object]。 */
function wdCompatText(v) {
  if (typeof v === 'string') return v;
  return isWbEncryptedEnvelope(v) ? '(已加密)' : '';
}

/** 只返回可直接用于 HTTP 的明文 token；信封不可用时返回空字符串。 */
function wdCompatAuthToken(auth) {
  if (!auth || typeof auth !== 'object') return '';
  const value = auth.accessToken ?? auth.access_token ?? auth.token;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * WorkBuddy 5.8 may redact account.phoneNumber while the access-token claims
 * still carry the account's verified mobile as preferred_username. Keep only
 * a strict mainland mobile shape; never expose arbitrary token claims.
 */
function wdCompatTokenPhone(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const candidates = [payload.phone_number, payload.phoneNumber, payload.mobile, payload.preferred_username];
    return candidates.map((value) => String(value == null ? '' : value).trim()).find((value) => /^1\d{10}$/.test(value)) || '';
  } catch (_) {
    return '';
  }
}

function wdCompatHasAuthCredential(auth) {
  if (!auth || typeof auth !== 'object') return false;
  const value = auth.accessToken ?? auth.access_token ?? auth.token;
  return typeof value === 'string' ? value.trim().length > 0 : isWbEncryptedEnvelope(value);
}

// wd-compat 的诊断默认写到「数据目录/daemon.log」。daemon 启动后会注入自己的 log
// 函数（见 setWdCompatLogSink），这样自定义 WBSWITCH_DATA_DIR / 多 profile 时，
// 取钥与解密失败日志和 daemon 的主日志在同一份文件里，不会再各写一处。
let WD_COMPAT_LOG_SINK = null;

function setWdCompatLogSink(sink) {
  WD_COMPAT_LOG_SINK = typeof sink === 'function' ? sink : null;
}

function wdCompatLogFile() {
  const configured = String(process.env.WBSWITCH_DATA_DIR || '').trim();
  const root = configured && !isLegacyDataDir(configured) ? configured : PLATFORM_DATA_DIR;
  return path.join(root, 'daemon.log');
}

function wdCompatLog(msg) {
  const text = String(msg == null ? '' : msg)
    .replace(/([?&](?:wbSeedToken|seedToken|access_token|refresh_token|token)=)[^&\s"']+/ig, '$1[redacted]')
    .replace(/(^|[^\d])(1[3-9]\d{9})(?!\d)/g, (match, prefix, phone) => prefix + phone.slice(0, 3) + '****' + phone.slice(-4));
  try {
    if (WD_COMPAT_LOG_SINK) { WD_COMPAT_LOG_SINK(text); return; }
    fs.appendFileSync(wdCompatLogFile(), `[wd-compat] ${text}\n`);
  } catch (_) {}
}

// Windows 安装目录可以由用户选择，不能只依赖默认的 %LOCALAPPDATA% 路径。
// profiles.js 会读取当前 profile 的 workbuddy-target.json，并返回已经过 profile
// 校验的主程序路径；只在 Node/daemon 侧读取，注入到 renderer 的 compat 脚本不会触发。
function wdCompatConfiguredExe() {
  if (!IS_WIN || typeof module === 'undefined' || !module.exports) return '';
  try {
    const { getProfile } = require('./profiles.js');
    const profile = getProfile(process.env.WBSWITCH_PROFILE || 'workbuddy-cn', {
      dataDir: process.env.WBSWITCH_DATA_DIR || undefined,
      env: process.env,
      platform: process.platform,
    });
    return profile && typeof profile.appPath === 'string' ? profile.appPath : '';
  } catch (_) {
    return '';
  }
}

// WorkBuddy 5.12+ 采用版本化安装：根目录 WorkBuddy.exe 只是启动桩，真正的
// Electron 可执行文件是 versions/<版本>/WorkBuddy-app.exe。启动桩不响应
// ELECTRON_RUN_AS_NODE，直接退出（exit=0）且不输出密钥，导致所有加密账号
// 解密失败。这里优先返回版本目录中的真实 Electron 可执行文件。
function wdCompatVersionedAppCandidates(rootDir, appNames) {
  const pathApi = path.win32;
  const base = String(rootDir || '').trim();
  if (!base) return [];
  const versionsDir = pathApi.join(base, 'versions');
  let versions = [];
  try {
    versions = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      .slice(0, 5);
  } catch (_) {
    return [];
  }
  const names = new Set(appNames);
  const result = [];
  for (const version of versions) {
    for (const name of names) result.push(pathApi.join(versionsDir, version, name));
    // 兜底：版本目录里的 Electron 入口偶尔会改名，扫描一次 *-app.exe。
    try {
      for (const file of fs.readdirSync(pathApi.join(versionsDir, version))) {
        if (/-app\.exe$/i.test(file) && !names.has(file)) result.push(pathApi.join(versionsDir, version, file));
      }
    } catch (_) {}
  }
  return result;
}

// ===== Windows 客户端全局定位（任意盘符/安装目录） =====
// 账号解密必须用「当前正在使用的那份 WorkBuddy」取 at-rest 密钥。除了显式配置和
// C 盘默认目录，还依次尝试：运行中进程映像、注册表安装记录、固定磁盘有限深度扫描。
// 结果缓存 5 分钟，避免每次读取账号都拉起 PowerShell 或遍历磁盘。
const WD_COMPAT_DISCOVERY = { at: 0, key: '', paths: [] };
const WD_COMPAT_DISCOVERY_TTL_MS = 5 * 60 * 1000;

function wdCompatPowerShell(script, timeoutMs) {
  try {
    const result = require('child_process').spawnSync('powershell', [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + script,
    ], { encoding: 'utf8', timeout: timeoutMs || 12000, windowsHide: true });
    if (!result || result.error || result.status !== 0) return '';
    return String(result.stdout || '');
  } catch (_) {
    return '';
  }
}

function wdCompatOutputLines(output) {
  return String(output || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function wdCompatRunningExePaths() {
  const script = "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | " +
    "Where-Object { $_.ExecutablePath -and ($_.Name -match '^(WorkBuddy|WorkBuddyAI|CodeBuddy)') } | " +
    'Select-Object -ExpandProperty ExecutablePath';
  return wdCompatOutputLines(wdCompatPowerShell(script, 12000));
}

function wdCompatRegistryExePaths() {
  const script = [
    '$out=@();',
    "$appKeys=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddy.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddy.exe','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddyAI.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WorkBuddyAI.exe','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CodeBuddy.exe','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\CodeBuddy.exe');",
    "foreach($k in $appKeys){ $p=Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue; if($p){ if($p.'(default)'){ $out += $p.'(default)' }; if($p.Path){ $out += $p.Path } } };",
    "$uninstall=@('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "Get-ItemProperty -Path $uninstall -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object { if($_.DisplayIcon){ $out += ($_.DisplayIcon -replace ',.*$','').Trim() }; if($_.InstallLocation){ $out += (Join-Path $_.InstallLocation 'WorkBuddy.exe'); $out += (Join-Path $_.InstallLocation 'WorkBuddyAI.exe') } };",
    '$out | Where-Object { $_ } | Select-Object -Unique',
  ].join(' ');
  return wdCompatOutputLines(wdCompatPowerShell(script, 15000));
}

function wdCompatFixedDriveRoots() {
  const output = wdCompatPowerShell(
    "(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue).DeviceID",
    8000
  );
  return [...new Set(wdCompatOutputLines(output)
    .filter((item) => /^[A-Za-z]:$/.test(item))
    .map((item) => item.toUpperCase() + '\\'))];
}

// 有限深度扫描所有固定磁盘。只在前两种方式都失败时调用，并设 6 秒预算，
// 跳过系统/缓存目录，避免在装有大量文件的机器上长时间阻塞取钥。
function wdCompatScanFixedDrives(appNames) {
  const targets = new Set(appNames.map((name) => String(name).toLowerCase()));
  const skip = new Set([
    'windows', 'programdata', '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
    'appdata', 'node_modules', '.git', '.svn', '.cache', 'cache', 'temp', 'tmp', 'logs',
  ]);
  const common = [
    'Program Files', 'Program Files (x86)', 'Programs', 'Apps', 'Software', 'Tools',
    'WorkBuddy', 'WorkBuddyAI', 'workbuddy', 'workbuddy-ai',
  ];
  const queue = [];
  for (const root of wdCompatFixedDriveRoots()) {
    queue.push({ dir: root, depth: 0 });
    for (const name of common) queue.push({ dir: path.win32.join(root, name), depth: 0 });
  }
  const visited = new Set();
  const found = [];
  const deadline = Date.now() + 6000;
  while (queue.length && Date.now() < deadline) {
    const item = queue.shift();
    const visitKey = String(item.dir || '').toLowerCase();
    if (!visitKey || visited.has(visitKey)) continue;
    visited.add(visitKey);
    let entries;
    try { entries = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (entry.isFile() && targets.has(entry.name.toLowerCase())) {
        found.push(path.win32.join(item.dir, entry.name));
      }
    }
    if (item.depth >= 3) continue;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (skip.has(lower) || lower.startsWith('.')) continue;
      queue.push({ dir: path.win32.join(item.dir, entry.name), depth: item.depth + 1 });
    }
  }
  return found;
}

function wdCompatAllowedExeNames(appNames) {
  const names = new Set(appNames.map((name) => String(name).toLowerCase()));
  for (const name of appNames) {
    // 版本化安装的根目录只有启动桩（WorkBuddy.exe），也允许它，
    // 后续会从所在目录继续找 versions/<版本>/ 下的真实 Electron 入口。
    if (/-app\.exe$/i.test(name)) names.add(name.replace(/-app\.exe$/i, '.exe').toLowerCase());
  }
  return names;
}

// 显式配置/发现的路径若是 versions/<版本>/<exe>，dirname 只是版本目录；
// 回到安装根才能枚举 versions/ 找到当前实际安装的实体进程（官方更新会删除旧版本目录）。
function wdCompatInstallRootForBinary(file) {
  const pathApi = path.win32;
  const text = String(file || '').trim();
  if (!text) return '';
  const normalized = pathApi.normalize(text);
  const dir = pathApi.dirname(normalized);
  if (!/^\d+(?:\.\d+){1,3}$/.test(pathApi.basename(dir))) return dir;
  const versionsDir = pathApi.dirname(dir);
  if (pathApi.basename(versionsDir).toLowerCase() !== 'versions') return dir;
  return pathApi.dirname(versionsDir);
}

function wdCompatExpandDiscoveredExe(exe, appNames) {
  const pathApi = path.win32;
  // 注册表 DisplayIcon 可能是 "C:\...\WorkBuddy.exe",0 或 C:\...\WorkBuddy.exe,-1，
  // 统一去掉引号和图标索引，再做文件名白名单判断。
  const normalized = pathApi.normalize(
    String(exe || '').trim()
      .replace(/^"(.*)"\s*(?:,\s*-?\d+)?$/, '$1')
      .replace(/\s*,\s*-?\d+$/, '')
      .trim()
  );
  if (!normalized) return [];
  const allowed = wdCompatAllowedExeNames(appNames);
  if (!allowed.has(pathApi.basename(normalized).toLowerCase())) return [];
  return [
    ...wdCompatVersionedAppCandidates(wdCompatInstallRootForBinary(normalized), appNames),
    normalized,
  ];
}

function wdCompatDiscoveredWindowsExeCandidates(appNames, options = {}) {
  const now = Date.now();
  const allowDriveScan = options.allowDriveScan !== false;
  const cacheKey = appNames.map((name) => String(name).toLowerCase()).sort().join('|') +
    (allowDriveScan ? '|scan' : '|no-scan');
  if (WD_COMPAT_DISCOVERY.key === cacheKey && WD_COMPAT_DISCOVERY.at &&
      now - WD_COMPAT_DISCOVERY.at < WD_COMPAT_DISCOVERY_TTL_MS) {
    return WD_COMPAT_DISCOVERY.paths.slice();
  }
  const candidates = [];
  const add = (paths) => {
    for (const exe of paths) {
      for (const expanded of wdCompatExpandDiscoveredExe(exe, appNames)) {
        if (expanded && !candidates.includes(expanded)) candidates.push(expanded);
      }
    }
  };
  add(wdCompatRunningExePaths());
  add(wdCompatRegistryExePaths());
  // 进程和注册表都没命中时才做全盘扫描；已有显式配置时跳过，避免白等 6 秒。
  if (!candidates.length && allowDriveScan) add(wdCompatScanFixedDrives(appNames));
  WD_COMPAT_DISCOVERY.at = now;
  WD_COMPAT_DISCOVERY.key = cacheKey;
  WD_COMPAT_DISCOVERY.paths = candidates;
  return candidates.slice();
}

function wdCompatWindowsExeCandidates(options = {}) {
  const pathApi = path.win32;
  const localAppData = String(options.localAppData || process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'));
  const profileId = String(options.profileId || process.env.WBSWITCH_PROFILE || 'workbuddy-cn').trim().toLowerCase();
  const configured = String(options.configured || '').trim();
  const appNames = profileId === 'workbuddy-ai'
    ? ['WorkBuddyAI-app.exe', 'WorkBuddy-app.exe']
    : ['WorkBuddy-app.exe'];
  const candidates = [];
  // 运行中/注册表/全盘发现的客户端优先级最高：机器上可能同时存在多份安装，
  // 只有当前运行的那份掌握账号密文对应的 at-rest 密钥；显式 target 次之。
  candidates.push(...wdCompatDiscoveredWindowsExeCandidates(appNames, { allowDriveScan: !configured }));
  // 真正的 Electron 入口优先于根目录启动桩，避免每次取钥都拉起一个客户端实例。
  // 配置指向已删除的旧版本目录时，回到安装根枚举当前 versions/。
  if (configured) candidates.push(...wdCompatVersionedAppCandidates(wdCompatInstallRootForBinary(configured), appNames));
  // CodeBuddy cannot expose WorkBuddy's storage binding. Keep both official
  // WorkBuddy binaries available as key providers when importing their
  // encrypted account backups into a CodeBuddy profile.
  if (profileId === 'workbuddy-cn' || profileId === 'workbuddy-ai') {
    if (configured) candidates.push(configured);
  }
  for (const root of [
    pathApi.join(localAppData, 'Programs', 'WorkBuddy'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddyAI'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddy AI'),
  ]) candidates.push(...wdCompatVersionedAppCandidates(root, appNames));
  candidates.push(
    pathApi.join(localAppData, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    pathApi.join(localAppData, 'Programs', 'WorkBuddy AI', 'WorkBuddyAI.exe'),
  );
  return [...new Set(candidates.filter(Boolean))];
}

function wdCompatExeCandidates() {
  if (process.env.WORKDADDY_WB_EXE) return [process.env.WORKDADDY_WB_EXE];
  const home = os.homedir();
  if (IS_MAC) {
    const apps = [];
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      for (const name of ['WorkBuddy.app', 'WorkBuddy AI.app']) {
        apps.push(path.join(root, name, 'Contents', 'MacOS', 'Electron'));
      }
    }
    return apps;
  }
  if (IS_WIN) {
    const configured = wdCompatConfiguredExe();
    return wdCompatWindowsExeCandidates({
      localAppData: process.env.LOCALAPPDATA || '',
      profileId: process.env.WBSWITCH_PROFILE || 'workbuddy-cn',
      configured,
    });
  }
  return ['/opt/WorkBuddy/workbuddy', '/opt/WorkBuddy/workbuddy-ai'];
}

// 解密失败日志节流：备份每 15 秒扫一次 auth 目录，逐字段/逐次打日志会把主日志冲掉。
const WD_COMPAT_DECRYPT_LOG_MIN_MS = 5 * 60 * 1000;
let wdCompatDecryptLog = { key: '', at: 0 };

function wdCompatKeyFingerprint(key) {
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : '';
}

function wdCompatStaticKey() {
  if (WD_COMPAT.key) return WD_COMPAT.key;
  if (WD_COMPAT.keyFailAt && Date.now() - WD_COMPAT.keyFailAt < WD_COMPAT_KEY_RETRY_MS) {
    throw new Error(WD_COMPAT.keyFailReason || '取钥暂不可用');
  }
  let lastErr = '未找到 WorkBuddy 可执行文件';
  for (const exe of wdCompatExeCandidates()) {
    if (!fs.existsSync(exe)) continue;
    const r = require('child_process').spawnSync(exe, [__filename, '--wd-compat-print-key'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 15000, encoding: 'utf8',
      // daemon 常由启动器/计划任务在无控制台会话里拉起，不隐藏窗口的 spawn
      // 在部分环境会直接失败（拿不到 stdout），表现为「独立跑可以、daemon 里不行」。
      windowsHide: true,
    });
    const m = r.stdout && r.stdout.match(/WD_COMPAT_KEY ([A-Za-z0-9+/=]+)/);
    if (m) {
      WD_COMPAT.key = Buffer.from(m[1], 'base64');
      WD_COMPAT.keyFingerprint = wdCompatKeyFingerprint(WD_COMPAT.key);
      WD_COMPAT.derivedAt = Date.now();
      WD_COMPAT.keyFailAt = 0;
      WD_COMPAT.keyFailReason = '';
      WD_COMPAT.keyMismatchAt = 0;
      return WD_COMPAT.key;
    }
    lastErr = (r.stderr && String(r.stderr).trim().slice(0, 120)) || r.error && String(r.error.message || r.error).slice(0, 120) || `exit=${r.status}`;
  }
  WD_COMPAT.keyFailAt = Date.now();
  WD_COMPAT.keyFailReason = lastErr;
  wdCompatLog(`取钥失败 60s 后重试 : ${lastErr}`);
  throw new Error(lastErr);
}

/** 只有「已有缓存密钥 + 不在不匹配冷却期」时，重新取钥才有意义。 */
function wdCompatShouldRefreshKey(state = WD_COMPAT, now = Date.now()) {
  if (!state || !state.key) return false;
  if (state.keyMismatchAt && now - state.keyMismatchAt < WD_COMPAT_KEY_MISMATCH_TTL_MS) return false;
  return true;
}

// 解密失败最常见的原因是客户端升级后 at-rest 密钥轮换：缓存密钥仍然「看起来有效」，
// 于是永远不会重新取钥。这里按需清缓存、重新发现可执行文件并取钥一次；新密钥
// 仍然解不开就进入 5 分钟冷却，避免反复拉起 Electron 子进程。
function wdCompatRotateKeyOnDecryptFailure() {
  if (!wdCompatShouldRefreshKey()) return false;
  const previous = WD_COMPAT.keyFingerprint;
  WD_COMPAT.key = null;
  WD_COMPAT.keyFingerprint = '';
  WD_COMPAT.keyFailAt = 0;
  WD_COMPAT.keyFailReason = '';
  WD_COMPAT_DISCOVERY.key = '';
  WD_COMPAT_DISCOVERY.at = 0;
  try {
    wdCompatStaticKey();
  } catch (e) {
    wdCompatLog(`重新取钥失败 按未解密降级: ${String(e.message || e).slice(0, 120)}`);
    return false;
  }
  if (WD_COMPAT.keyFingerprint === previous) {
    WD_COMPAT.keyMismatchAt = Date.now();
    wdCompatLog('密钥与登录文件信封不匹配 客户端可能更换了 at-rest 密钥 5 分钟内不再重试取钥');
    return false;
  }
  WD_COMPAT.lastRotationAt = Date.now();
  wdCompatLog('检测到 at-rest 密钥轮换 已重新取钥并重试解密');
  return true;
}

function wdCompatSealField(value, key, env) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(wdCompatEnvelopeAAD(env));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify({
    suite: env.suite, keyId: env.keyId || '', nonce: nonce.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  })).toString('base64') };
}

function wdCompatEnvelopeAAD(env) {
  const FRAMING_FIELD = 2, FMT_FIELD = 'WBEV1', AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');
  const lp = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return Buffer.concat([
    AAD_DOMAIN, Buffer.from([1]), lp(FMT_FIELD), lp('sym-v1'), u32(env.suite || 1),
    lp(env.keyId || ''), Buffer.from([FRAMING_FIELD]), Buffer.from([0]), Buffer.from([0]),
  ]);
}

function wdCompatOpenEnvelope(env, key) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 });
  d.setAAD(wdCompatEnvelopeAAD(env));
  d.setAuthTag(Buffer.from(env.authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
}

/**
 * 原地解密 JSON 中的全部 $wbEncrypted 信封字段；失败字段保留原值，不抛错。
 * options.keyProvider 仅供诊断/测试注入密钥来源；正常路径使用客户端取钥。
 */
function wdCompatDecryptAuthJson(json, options = {}) {
  if (!json || typeof json !== 'object') return json;
  const keyProvider = typeof options.keyProvider === 'function' ? options.keyProvider : null;
  let firstFail = '';
  let failKeyId = '';
  const walk = () => {
    let failures = 0;
    const visit = (node) => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== 'object') return;
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (isWbEncryptedEnvelope(v)) {
          let env = null;
          try {
            env = JSON.parse(Buffer.from(v.envelope, 'base64').toString('utf8'));
            node[k] = wdCompatOpenEnvelope(env, keyProvider ? keyProvider() : wdCompatStaticKey());
            WD_COMPAT.decOk++;
          } catch (e) {
            failures++;
            WD_COMPAT.decFail++;
            if (!firstFail) {
              firstFail = `${k}: ${String(e.message || e).slice(0, 80)}`;
              failKeyId = env && typeof env.keyId === 'string' ? env.keyId : '';
            }
          }
        } else if (v && typeof v === 'object') visit(v);
      }
    };
    visit(json);
    return failures;
  };
  let failures = walk();
  if (failures && !keyProvider && wdCompatRotateKeyOnDecryptFailure()) {
    failures = walk();
    if (failures) WD_COMPAT.keyMismatchAt = Date.now();
  }
  if (failures) {
    // 一次调用只记一条，并按「失败字段数 + keyId」节流到 5 分钟一次：
    // 一份登录文件有 8 个信封字段，备份扫描每 15 秒就会重新解析一次。
    const logKey = `${failures}|${failKeyId}`;
    const now = Date.now();
    if (wdCompatDecryptLog.key !== logKey || now - wdCompatDecryptLog.at > WD_COMPAT_DECRYPT_LOG_MIN_MS) {
      wdCompatDecryptLog = { key: logKey, at: now };
      wdCompatLog(`解密失败 ${failures} 个字段${failKeyId ? ` (keyId=${failKeyId})` : ''}: 首次 ${firstFail}`);
    }
  }
  return json;
}

function wdCompatKeyState() {
  return {
    ready: !!WD_COMPAT.key,
    derivedAt: WD_COMPAT.derivedAt || null,
    failedAt: WD_COMPAT.keyFailAt || null,
    lastError: WD_COMPAT.keyFailReason || '',
    mismatchAt: WD_COMPAT.keyMismatchAt || null,
    lastRotationAt: WD_COMPAT.lastRotationAt || null,
    decryptedFields: WD_COMPAT.decOk,
    failedFields: WD_COMPAT.decFail,
  };
}

/** 按原备份的字段信封加密刷新结果；密钥或模板不可用时拒绝写入，绝不降级明文。 */
function wdCompatEncryptAuthJson(json, template) {
  if (!wdCompatContainsEncryptedFields(template)) throw new Error('missing-encryption-template');
  const key = wdCompatStaticKey();
  let fallbackEnvelope = null;
  const envelopes = new Map();
  const inspect = (node) => {
    if (isWbEncryptedEnvelope(node)) {
      const env = JSON.parse(Buffer.from(node.envelope, 'base64').toString('utf8'));
      if (env.suite !== 1) throw new Error('unsupported-encryption-suite');
      wdCompatOpenEnvelope(env, key); // 先验证原信封及密钥，再允许刷新/写入。
      envelopes.set(node, env);
      if (!fallbackEnvelope) fallbackEnvelope = env;
    } else if (node && typeof node === 'object') Object.values(node).forEach(inspect);
  };
  inspect(template);
  const seal = (value, env) => wdCompatSealField(value, key, env);
  const credentialKeys = new Set(['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token', 'token']);
  const walk = (value, original, inAuth = false, field = '') => {
    if (isWbEncryptedEnvelope(original)) {
      if (isWbEncryptedEnvelope(value) && value.envelope === original.envelope) return { ...original };
      if (typeof value !== 'string') throw new Error('invalid-encrypted-field-type');
      return seal(value, envelopes.get(original));
    }
    if (inAuth && credentialKeys.has(field) && typeof value === 'string') return seal(value, fallbackEnvelope);
    if (Array.isArray(value)) return value.map((item, index) => walk(item, original && original[index], inAuth));
    if (value && typeof value === 'object') {
      const result = {};
      for (const name of Object.keys(value)) result[name] = walk(value[name], original && original[name], inAuth || name === 'auth', name);
      return result;
    }
    return value;
  };
  return walk(json, template);
}
// ===================== [wd-compat] 适配层结束 =====================
  return {
    WD_COMPAT,
    isWbEncryptedEnvelope,
    wdCompatContainsEncryptedFields,
    wdCompatText,
    wdCompatAuthToken,
    wdCompatTokenPhone,
    wdCompatHasAuthCredential,
    setWdCompatLogSink,
    wdCompatInstallRootForBinary,
    wdCompatWindowsExeCandidates,
    wdCompatExeCandidates,
    wdCompatShouldRefreshKey,
    wdCompatSealField,
    wdCompatDecryptAuthJson,
    wdCompatKeyState,
    wdCompatEncryptAuthJson,
  };
}

module.exports = { createWdCompatCore };
