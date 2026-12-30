#!/usr/bin/env node
/**
 * WorkDaddy Windows 启动器（macOS launcher 的 Windows 对应物，node 实现）
 *
 * 冷启动流程（独立应用模式，四产品一致）：
 *   1) 确保 daemon 运行 —— watchdog 常驻（崩溃自动拉起）；daemon 版本与内置不一致时强制重启
 *   2) 后台探测并正常启动宿主客户端（不带调试参数，不注入任何页面）
 *   3) 打开整窗独立应用窗口（原生启动器内嵌 WebView2 或系统浏览器应用窗口）
 *
 * 由 launcher.cmd 调用（cmd 负责兜底找 node），也可 node win-launcher.js 直接运行。
 * 默认按普通用户运行；用户明确以管理员身份启动时，先通过桌面 Shell
 * 重启为标准权限。仅无标准桌面令牌且安装时明确同意的会话可用管理员兼容模式。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const {
  assertAuthenticatedDaemonCapability,
  assertDaemonServiceIdentity,
  assertDaemonTerminationIdentity,
  assertProcessEnumerationComplete,
  assertSameProcessIdentity,
  createProcessEnumeration,
  describeProcessEnumerationState,
  detectWindowsPrivilege,
  detectNativeWindowsPrivilege,
  assertVerifiedNodeProcess,
  buildNativeProcessQuery,
  enumerationProcessList,
  filterProcessEnumeration,
  filterProcessList,
  filterVerifiedNodeProcesses,
  filterVerifiedWindowsProcesses,
  parseCimProcessResult,
  parseCimProcessResultDetailed,
  resolveWindowsExecutable,
  sameWindowsPath,
  sameWindowsInstall,
  isForeignProductInstall,
  sameWindowsInstallPath,
  selectRunningProfileBinary,
  selectPreferredDiscoveredBinary,
} = require('./windows-process-boundary.js');
let WINDOWS_PRIVILEGE = 'standard';
// --discover 是只读诊断入口（不启动客户端），必须在权限/安装授权校验之前放行：
// 便携包没有安装记录，先跑校验会让排障命令直接以「无法验证启动权限」退出。
if (process.platform === 'win32' && !process.argv.includes('--discover')) {
  try {
    WINDOWS_PRIVILEGE = process.env.WBSWITCH_NATIVE_LAUNCHER === '1'
      ? detectNativeWindowsPrivilege(path.resolve(__dirname, '..'), process.env.WBSWITCH_PROFILE || 'workbuddy-cn')
      : detectWindowsPrivilege();
  } catch (error) {
    console.error(error.message);
    process.exit(5);
  }
}
const { captureMessage, captureException } = require('./sentry-report.js');
const { getProfile, profileDataDir, isCodeBuddyBinary, PROFILES, currentAppName } = require('./profiles.js');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const { parseUiPortState, profileUiPortCandidates } = require('./ui-port.js');
const { getClientLaunchArgs } = require('./client-launch-settings.js');
const { getCodeBuddyLaunchWorkspaceArgs } = require('./codebuddy-launch-workspace.js');
const { getWorkBuddyLaunchEnv } = require('./workbuddy-launch-env.js');
const { runPendingClientTempCleanup } = require('./client-temp.js');
const { openStandaloneWindow } = require('./standalone-window.js');

const SCRIPTS_DIR = __dirname;
const WORKDADDY_APP_DIR = path.resolve(SCRIPTS_DIR, '..');
process.env.WBSWITCH_APP_DIR = WORKDADDY_APP_DIR;
const HOST = '127.0.0.1';
const PROFILE_ID = process.env.WBSWITCH_PROFILE || 'workbuddy-cn';
if (!process.env.WBSWITCH_PROFILE) process.env.WBSWITCH_PROFILE = PROFILE_ID;
const PROFILE = getProfile(PROFILE_ID);
// 四个产品统一为独立应用：不再使用调试端口，也不再向宿主客户端注入任何页面。
// 产品显示名的唯一来源是 PROFILES[id].appName（WorkDaddy / WorkDaddy AI / CodeDaddy CN /
// CodeDaddy）。启动器里所有面向用户的提示都走这里，不写死品牌名。优先级：显式
// profileId → WBSWITCH_PROFILE → workbuddy-cn。
const WBS_BRAND = PROFILE.appName || currentAppName(PROFILE.id); // 品牌显示名跟随 profile（WorkDaddy AI / WorkDaddy）
// 包内文件基名同样跟随产品：CodeDaddy 包必须是 CodeDaddyLauncher.exe / Start-CodeDaddy.cmd，
// 四个产品共用 WorkDaddy* 命名会让用户解压后分不清包与快捷方式属于哪个产品。
const FILE_BASE = PROFILE.fileBase || String(WBS_BRAND).replace(/\s+/g, '');
const LAUNCHER_FILE_NAME = FILE_BASE + 'Launcher.exe';
const DATA_DIR =
  process.env.WBSWITCH_DATA_DIR ||
  profileDataDir(PROFILE);
const API_TOKEN_FILE = path.join(DATA_DIR, '.api-token');
const DESKTOP_RELAUNCH_ARG = '--desktop-shell-relaunch';
const DEFAULT_UI_PORT = { 'workbuddy-cn': 47832, 'workbuddy-ai': 47833, 'codebuddy-cn': 47834, 'codebuddy-intl': 47835 }[PROFILE.id] || 47832;
const REQUESTED_UI_PORT = parseInt(process.env.WBSWITCH_PORT || String(DEFAULT_UI_PORT), 10);
let UI_PORT = REQUESTED_UI_PORT;
// Make the profile's initial UI port available to every child process immediately.
// configureUiPort() may replace it with a persisted fallback later.
process.env.WBSWITCH_PORT = String(UI_PORT);
// daemon 的 /api/status 可能等待后台客户端进程枚举（Windows 上旧实现曾达数秒）。
// 启动器的 UI 端口发现与 daemon 状态读取必须容忍这种慢响应：预算过短会把仍在
// 监听的 daemon 误判为不存在，进而误选备用端口并以「daemon 未绑定当前 UI 端口」
// 失败退出。与 daemon 侧 spawnSync 的 10s 进程查询预算保持同量级并留出余量。
const HTTP_GET_TIMEOUT_MS = 8000;
const UI_PORT_FILE = path.join(DATA_DIR, 'ui-port.json');
// 每个 profile 只查询自己的主程序镜像；其他 CodeBuddy/WorkBuddy profile 不参与退出判定。
const PROFILE_BINARY_NAME_LIST = PROFILE.binaryNames || (PROFILE.id === 'workbuddy-ai' ? ['workbuddyai.exe'] :
  PROFILE.id === 'workbuddy-cn' ? ['workbuddy.exe'] : ['codebuddy.exe']);
const PROFILE_PROCESS_NAMES = new Set(PROFILE_BINARY_NAME_LIST.map((name) => String(name).toLowerCase()));
const PROFILE_BINARY_NAMES = new Set(PROFILE_BINARY_NAME_LIST.map((name) => String(name).toLowerCase()));

function log(...args) {
  const line = `[launcher] ${new Date().toISOString()} [client=${PROFILE.name}] [profile=${PROFILE.id}] ${args.join(' ')}\n`;
  try { process.stdout.write(line); } catch (_) {}
  try { fs.appendFileSync(path.join(DATA_DIR, 'launcher.log'), line); } catch (_) {}
}

// ---------- 小工具 ----------
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function readApiToken() {
  try {
    const token = fs.readFileSync(API_TOKEN_FILE, 'utf8').trim();
    return /^[a-f0-9]{64}$/i.test(token) ? token : '';
  } catch (_) { return ''; }
}

function localApiHeaders() {
  const token = readApiToken();
  return token ? { 'X-WorkDaddy-Token': token } : {};
}

function readUiPortFile() {
  try { return parseUiPortState(fs.readFileSync(UI_PORT_FILE, 'utf8'), PROFILE.id); } catch (_) { return null; }
}

function writeUiPortFile(port) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  replaceFileWithRetry(UI_PORT_FILE, JSON.stringify({
    profileId: PROFILE.id,
    port,
    updatedAt: new Date().toISOString(),
  }) + '\n', 0o600);
}

function useUiPort(port) {
  UI_PORT = port;
  process.env.WBSWITCH_PORT = String(port);
  writeUiPortFile(port);
  return port;
}

async function configureUiPort() {
  const candidates = profileUiPortCandidates(PROFILE.id, {
    preferredPort: REQUESTED_UI_PORT,
    persistedPort: readUiPortFile(),
  });
  for (const port of candidates) {
    const response = await httpGet(port, '/api/status', localApiHeaders());
    if (!response || response.status !== 200) continue;
    let status;
    try { status = JSON.parse(response.body); } catch (_) { continue; }
    if (status && status.profile && status.profile.id === PROFILE.id &&
        status.dataDir && sameWindowsPath(status.dataDir, DATA_DIR)) {
      log('发现当前 profile daemon UI 端口: ' + port);
      return useUiPort(port);
    }
  }
  for (const port of candidates) {
    if (await isLocalPortAvailable(port)) {
      log((port === DEFAULT_UI_PORT ? '选择默认' : '选择备用') + ' daemon UI 端口: ' + port);
      return useUiPort(port);
    }
  }
  throw new Error('当前 profile 的 daemon UI 端口均不可绑定。请关闭占用端口的软件或 WSL2/Hyper-V 后重试');
}

function relaunchWithDesktopShell(nodeBin) {
  const helper = path.join(SCRIPTS_DIR, 'windows-relaunch-standard.ps1');
  if (!fs.existsSync(helper)) throw new Error('缺少标准权限重启脚本 windows-relaunch-standard.ps1');
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
  );
  const result = spawnSync(powershell, [
    '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
    '-File', helper, '-NodePath', nodeBin, '-LauncherPath', __filename,
  ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim();
    throw new Error(`无法通过桌面 Shell 重新启动${detail ? ': ' + detail : ''}`);
  }
}

function runHiddenPowerShell(script, options = {}) {
  if (process.platform !== 'win32') return;
  try {
    const encoded = Buffer.from(String(script), 'utf16le').toString('base64');
    // Resolve the system PowerShell explicitly. The managed Node runtime may
    // resolve a different shim when the shortcut is launched via wscript.
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encoded,
    ];
    if (options.detached) {
      const child = spawn(powershell, args, {
        stdio: 'ignore', windowsHide: true, detached: true,
      });
      child.once('error', (error) => log('Windows 本地提示调用失败: ' + error.message));
      child.unref();
      log('Windows 本地提示已异步派发');
      return;
    }
    const result = spawnSync(powershell, args, { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    if (result.error) log('Windows 本地提示调用失败: ' + result.error.message);
    else if (result.status !== 0) log('Windows 本地提示退出码: ' + result.status);
    else log('Windows 本地提示已完成');
  } catch (error) {
    log('Windows 本地提示调用失败: ' + error.message);
  }
}

function showWindowsMessageBox(title, message) {
  const ps = `$ErrorActionPreference='SilentlyContinue'; Add-Type -AssemblyName PresentationFramework; ` +
    `[System.Windows.MessageBox]::Show(${powershellQuote(message)},${powershellQuote(title)},'OK','Warning') | Out-Null`;
  runHiddenPowerShell(ps);
}

function showWindowsNotification(title, message) {
  const ps = `$ErrorActionPreference='SilentlyContinue'; Add-Type -AssemblyName System.Windows.Forms; ` +
    `Add-Type -AssemblyName System.Drawing; $n=New-Object System.Windows.Forms.NotifyIcon; ` +
    `$n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; ` +
    `$n.BalloonTipTitle=${powershellQuote(title)}; $n.BalloonTipText=${powershellQuote(message)}; ` +
    `$n.ShowBalloonTip(5000); Start-Sleep -Milliseconds 5500; $n.Dispose()`;
  // A balloon notification sleeps for 5.5s while it remains visible. It must
  // not hold up daemon/CDP startup or make a slow install look hung.
  runHiddenPowerShell(ps, { detached: true });
}

function powershellQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

async function reportAndExit(code, message, stage = 'windows-launcher') {
  try { await captureMessage(message, { stage, extra: { exitCode: code } }); } catch (_) {}
  process.exit(code);
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: HOST });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, 1200);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.on('error', () => { clearTimeout(t); resolve(false); });
  });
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

function httpGet(port, p, headers = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: p, headers, timeout: HTTP_GET_TIMEOUT_MS }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function strictPowerShellLines(cmd) {
  const utf8Command = '$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' + cmd;
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', utf8Command], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // 空 stderr 在真实机器上出现过（PowerShell 起不来/被安全软件拦），补上退出码与信号，
    // 否则日志里只剩「PowerShell 路径发现失败:」一句，完全无法定位。
    const stderr = String(result.stderr || '').trim();
    const detail = stderr || ('exit=' + result.status + (result.signal ? ' signal=' + result.signal : ''));
    throw new Error(`PowerShell 路径发现失败: ${detail}`);
  }
  return String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function bestEffortPowerShellLines(cmd, label) {
  try {
    return strictPowerShellLines(cmd);
  } catch (error) {
    log(`跳过 ${label} PowerShell 路径发现: ${error.message}`);
    return [];
  }
}

function powershellLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// reg.exe 兜底：内存紧张或受限环境里 PowerShell 可能起不来（实测超时被杀，日志只剩
// 一条空错误），但注册表里的安装路径仍然可读。reg.exe 启动只要几十毫秒，且不依赖
// PowerShell 运行时，所以排在 PowerShell 之后作为第二来源。
function regQueryLines(args) {
  try {
    const result = spawnSync('reg', args, { encoding: 'utf8', timeout: 8000, windowsHide: true });
    if (result.error || result.status !== 0) return [];
    return String(result.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch (_) { return []; }
}

function regAppPathCandidates(names) {
  const out = [];
  for (const name of names) {
    for (const root of [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\',
    ]) {
      for (const line of regQueryLines(['query', root + name, '/ve'])) {
        const match = line.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/i);
        if (match) out.push(match[1].trim().replace(/^"(.*)"$/, '$1'));
      }
    }
  }
  return out;
}

// 盘符一级目录扫描：绿色版/自定义安装路径（例如 E:\CodeBuddy CN\CodeBuddy CN.exe）
// 既不在 App Paths 也不在 %LOCALAPPDATA%\Programs，注册表也可能没写。只扫盘符根和
// 它的一级子目录，代价是每盘几十次 readdir，比全盘扫描快几个数量级。
function scanDriveRootsForClient(names) {
  const wanted = new Set(names.map((name) => String(name).toLowerCase()));
  const out = [];
  // 覆盖所有盘符：绿色版可能装在 P:\ 或 Z:\，只扫到 K: 会让六路探测全部落空。
  // A/B 是软驱，跳过避免无谓等待。
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = letter + ':\\';
    let entries;
    try {
      if (!fs.existsSync(root)) continue;
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) { continue; }
    for (const entry of entries) {
      try {
        if (!entry.isDirectory()) {
          if (wanted.has(entry.name.toLowerCase())) out.push(path.join(root, entry.name));
          continue;
        }
        const dir = path.join(root, entry.name);
        for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
          if (file.isFile() && wanted.has(file.name.toLowerCase())) out.push(path.join(dir, file.name));
        }
      } catch (_) {}
    }
  }
  return out;
}

// 通过 CIM 查询当前 profile 主程序的路径、父 PID 和命令行；命令行正文绝不写入日志/Sentry。
// 返回带完整性元信息的枚举结果：不可读的匹配行会标记 complete=false，绝不静默丢弃。
function enumerateWorkBuddyProcesses() {
  if (process.platform !== 'win32') {
    return createProcessEnumeration({ processes: [], skipped: 0, errors: [], complete: true });
  }
  const names = [...PROFILE_PROCESS_NAMES].map((name) => `\"${name}\"`).join(',');
  const command = buildNativeProcessQuery(
    path.join(SCRIPTS_DIR, 'windows-process-boundary.ps1'),
    `$names=@(${names}); Get-CimInstance Win32_Process -Filter (($names | ForEach-Object { "Name='$_'" }) -join ' OR ') -ErrorAction Stop | Where-Object { $names -contains $_.Name }`
  );
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  const enumeration = parseCimProcessResultDetailed(result, {
    requireCommandLine: true,
    requireCurrentOwner: true,
    requireNativeArguments: true,
    allowTransientNotFound: true,
  });
  if (PROFILE.kind !== 'codebuddy') return enumeration;
  // CodeBuddy profile 需要按品牌过滤；用枚举辅助函数保留 complete/skipped/errors。
  return filterProcessEnumeration(enumeration,
    (row) => isCodeBuddyBinary(row.ExecutablePath, PROFILE.id));
}

function getWorkBuddyProcesses() {
  const enumeration = enumerateWorkBuddyProcesses();
  // 兼容旧调用方：枚举不完整时直接失败关闭，避免把部分结果当成完整列表。
  assertProcessEnumerationComplete(enumeration);
  return enumerationProcessList(enumeration);
}

// 仅保留为本地端口诊断；daemon 启动成功必须走 exactDaemonStatus 完整身份校验。
function daemonRunning() {
  return portOpen(UI_PORT);
}

function isPrewarmProcess(process) {
  return /(?:^|\s)--prewarm(?:\s|$)/i.test(String(process && process.CommandLine || ''));
}

function workBuddyProcessEnumeration(binary = null) {
  // WorkBuddy AI keeps a headless prewarm helper alive between windows. It is
  // not the user-facing app and must not block a cold launch or be terminated.
  // 枚举辅助函数保留 complete/skipped/errors，避免直接 filter() 丢失完整性。
  const enumeration = filterProcessEnumeration(
    enumerateWorkBuddyProcesses(), (process) => !isPrewarmProcess(process)
  );
  if (!binary) return enumeration;
  const verified = filterVerifiedWindowsProcesses(
    // 官方安装版的实体进程是 versions/<版本>/WorkBuddy-app.exe，进程名白名单
    // 必须始终传入，不能只留给 customTarget。
    binary, enumeration.processes, fs.realpathSync.native, PROFILE_BINARY_NAMES
  );
  // 枚举本身不完整时不要先抛“安装目录不匹配”：交给 assertProcessEnumerationComplete
  // 给出统一的“无法确认客户端进程状态”提示。完整枚举下才检查目录归属。
  if (enumeration.complete === true && enumeration.processes.length !== verified.length) {
    throw new Error('存在当前 profile 进程，但没有进程属于已验证安装目录，请先手动退出后重试');
  }
  return createProcessEnumeration({
    processes: verified,
    skipped: enumeration.skipped,
    errors: enumeration.errors,
    complete: enumeration.complete,
  });
}

function workBuddyProcesses(binary = null) {
  const enumeration = workBuddyProcessEnumeration(binary);
  // 退出/重启/替换等破坏性路径都经过这里：枚举不完整时失败关闭。
  assertProcessEnumerationComplete(enumeration);
  return enumerationProcessList(enumeration);
}

// 只读诊断：tasklist 结果仅写入失败快照，绝不进入任何 taskkill 参数或退出判定。
function tasklistProcessIds(names = PROFILE_PROCESS_NAMES) {
  const ids = new Set();
  for (const name of names) {
    try {
      const result = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + name, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
      for (const line of String(result.stdout || '').split(/\r?\n/)) {
        const match = line.match(/^"[^"]+","(\d+)"/);
        if (match) ids.add(match[1]);
      }
    } catch (_) {}
  }
  return ids;
}

function diagnosticRows(processes) {
  return processes.map((p) => ({
    pid: Number(p.ProcessId),
    parentPid: Number(p.ParentProcessId) || null,
    name: String(p.Name || ''),
    executable: path.basename(String(p.ExecutablePath || '')),
    hasCommandLine: Boolean(String(p.CommandLine || '').trim()),
  }));
}

// 只读诊断：枚举不完整时明确报告“状态未知”，不能显示成“无匹配进程”。
function workBuddyProcessDiagnosticState(binary = null) {
  try {
    const enumeration = workBuddyProcessEnumeration(binary);
    return {
      state: describeProcessEnumerationState(enumeration),
      complete: enumeration.complete,
      skipped: enumeration.skipped,
      errors: enumeration.errors,
      rows: diagnosticRows(enumeration.processes),
    };
  } catch (error) {
    // CIM is a live snapshot. A process exiting between enumeration and parsing
    // must not turn the diagnostic path into a launcher failure. Lifecycle and
    // termination authorization still call workBuddyProcesses directly.
    return {
      state: 'unknown',
      complete: false,
      skipped: 0,
      errors: [{ code: String(error && error.code || 'query-failed'), message: String(error && error.message || error) }],
      rows: [],
    };
  }
}

function processDiagnostics(binary = null) {
  const state = workBuddyProcessDiagnosticState(binary);
  if (state.state === 'unknown') {
    log('WorkBuddy 进程状态未知（枚举不完整）: ' +
      (state.errors.map((item) => item.message).join('; ') || 'unknown'));
    return [];
  }
  return state.rows;
}

function logProcessDiagnostics(binary, prefix = 'WorkBuddy 进程诊断') {
  const state = workBuddyProcessDiagnosticState(binary);
  const detail = state.state === 'unknown'
    ? '状态未知（枚举不完整）'
    : (state.rows.length ? JSON.stringify(state.rows) : '无匹配进程');
  log(prefix + ' [' + state.state + ']: ' + detail);
  return state.rows;
}

// 仅保留给旧调用方的状态查询。真正的启动流程会在 findWorkBuddy() 后，
// 通过 quitWorkBuddy() 对当前 profile 的已验证进程做精确重启。
function requireWorkBuddyClosedBeforeLaunch() {
  if (process.platform !== 'win32') return false;
  const state = workBuddyProcessDiagnosticState();
  if (state.state === 'unknown') {
    log('无法确认 WorkBuddy 当前进程状态（枚举不完整）: ' +
      (state.errors.map((item) => item.message).join('; ') || 'unknown'));
    showWindowsMessageBox(WBS_BRAND, '无法确认 ' + PROFILE.name + ' 当前状态，请先完全退出 ' + PROFILE.name + ' 后再重试。');
    return true;
  }
  if (state.state === 'not-running') return false;
  log('检测到 WorkBuddy 已在运行，停止本次冷启动请求');
  showWindowsMessageBox(WBS_BRAND, '请先完全退出 ' + PROFILE.name + '，再重新点击桌面快捷方式。');
  return true;
}

function readDaemonVersion() {
  try {
    const src = fs.readFileSync(path.join(SCRIPTS_DIR, 'daemon.js'), 'utf8');
    const m = src.match(/DAEMON_VERSION\s*=\s*'([^']+)'/);
    return m ? m[1] : '';
  } catch (_) { return ''; }
}

function readDaemonIdentity() {
  try {
    const src = fs.readFileSync(path.join(SCRIPTS_DIR, 'daemon.js'), 'utf8');
    return {
      version: (src.match(/DAEMON_VERSION\s*=\s*'([^']+)'/) || [])[1] || '',
      buildId: (src.match(/DAEMON_BUILD_ID\s*=\s*'([^']+)'/) || [])[1] || '',
    };
  } catch (_) {
    return { version: '', buildId: '' };
  }
}

// ---------- 定位 node（安装包内置优先，WorkBuddy 托管运行时次之，最后 PATH） ----------
function findNode() {
  const bundled = path.join(SCRIPTS_DIR, 'runtime', 'node', 'node.exe');
  const base = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
  let verDirs = [];
  try {
    verDirs = fs.readdirSync(base)
      .map((d) => path.join(base, d, 'node.exe'))
      .filter((p) => fs.existsSync(p))
      .sort();
  } catch (_) {}

  // A stale watchdog.pid is not evidence that the daemon uses WorkBuddy's
  // managed Node. Select a runtime only when its exact daemon/watchdog process
  // is actually running; otherwise a stale PID file can make identity checks
  // reject a valid daemon started by the bundled runtime.
  const candidates = [];
  for (const candidate of [bundled, ...verDirs]) {
    try {
      const resolved = resolveWindowsExecutable(candidate);
      if (!candidates.some((item) => sameWindowsPath(item, resolved))) candidates.push(resolved);
    } catch (_) {}
  }
  for (const candidate of candidates) {
    try {
      if (uniqueNodeProcess(candidate, DAEMON_SCRIPT) || uniqueNodeProcess(candidate, WATCHDOG_SCRIPT)) {
        return candidate;
      }
    } catch (_) {}
  }
  if (candidates.length) return candidates[0];
  try {
    const r = spawnSync('where.exe', ['node.exe'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const candidate = String(r.stdout || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    if (r.status === 0 && candidate) return resolveWindowsExecutable(candidate);
  } catch (_) {}
  return null;
}

// ---------- 定位 WorkBuddy.exe（环境变量 > 运行进程 > App Paths/卸载注册表 > 常见便携路径） ----------
let wbBinaryCache = null;
function findWorkBuddy() {
  if (wbBinaryCache) return wbBinaryCache;
  const tryFile = (p) => {
    try {
      const candidate = String(p || '').trim().replace(/^"(.*)"(?:,\d+)?$/, '$1').replace(/,\d+$/, '');
      if (!candidate || !fs.existsSync(candidate)) return null;
      const resolved = resolveWindowsExecutable(candidate);
      return PROFILE_BINARY_NAMES.has(path.win32.basename(resolved).toLowerCase()) &&
        (PROFILE.kind !== 'codebuddy' || isCodeBuddyBinary(resolved,PROFILE.id)) ? resolved : null;
    } catch (_) {}
    return null;
  };
  const runningBin = selectRunningProfileBinary(
    [...PROFILE_BINARY_NAMES],
    filterProcessList(getWorkBuddyProcesses(), (process) => !isPrewarmProcess(process)),
    // 国内版与国际版共用 WorkBuddy-app.exe 进程名：另一产品目录下的同名进程不能
    // 被当成本产品的运行安装，否则启动器会用错目录去拉起或退出客户端。
    { acceptBinary: (binary) => !isForeignProductInstall(binary, { profileId: PROFILE.id, profiles: PROFILES }) }
  );
  const envCandidate = tryFile(process.env.WBSWITCH_WORKBUDDY_BIN);
  // 显式指定也不能指向另一产品的安装：那样会拉起、退出错的客户端。
  const envBin = envCandidate && !isForeignProductInstall(envCandidate, { profileId: PROFILE.id, profiles: PROFILES })
    ? envCandidate : null;
  if (process.env.WBSWITCH_WORKBUDDY_BIN && !envBin) {
    throw new Error('WBSWITCH_WORKBUDDY_BIN 不是可验证的当前 profile 主程序');
  }
  if (envBin) {
    // 官方安装版的启动桩与 versions/<版本>/ 实体进程属于同一次安装。
    if (runningBin && !sameWindowsInstall(runningBin, envBin)) {
      throw new Error('检测到当前 profile 正从另一安装目录运行，请先手动退出后重试');
    }
    return (wbBinaryCache = envBin);
  }
  if (runningBin) return (wbBinaryCache = runningBin);
  const discovered = [];
  const addCandidate = (candidate) => {
    const hit = tryFile(candidate);
    // 扫描根包含另一产品的安装目录，同名实体进程要按安装归属排除。
    if (hit && isForeignProductInstall(hit, { profileId: PROFILE.id, profiles: PROFILES })) {
      log('[target] 忽略另一产品安装目录下的同名程序: ' + hit);
      return;
    }
    if (hit) discovered.push(hit);
  };
  addCandidate(PROFILE.appPath);
  // 便携版通常没有卸载项，但可能注册了 App Paths；优先读取其真实可执行路径。
  const knownBinaryNames = Array.from(new Set(Object.values(PROFILES).flatMap((profile) => profile.binaryNames || [])));
  const knownAppPathKeys = knownBinaryNames.flatMap((name) => [
    `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
    `HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
  ]);
  const appPathCommand = "$k=@(" + knownAppPathKeys.map((key) => "'" + key.replace(/'/g, "''") + "'").join(',') + "); Get-ItemProperty $k -ErrorAction SilentlyContinue | ForEach-Object { if ($_.'(default)') { $_.'(default)' } elseif ($_.Path) { $_.Path } }";
  for (const candidate of bestEffortPowerShellLines(appPathCommand, 'App Paths')) {
    addCandidate(candidate);
  }
  const installNameList = knownBinaryNames.map((name) => "'" + String(name).replace(/'/g, "''") + "'").join(', ');
  const uninstallCommand = "$k=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); $names=@(" + installNameList + "); Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object { if($_.DisplayIcon){ ($_.DisplayIcon -replace ',.*$','').Trim() } elseif($_.InstallLocation){ foreach($n in $names){ Join-Path $_.InstallLocation $n } } }";
  for (const candidate of bestEffortPowerShellLines(uninstallCommand, '卸载注册表')) {
    addCandidate(candidate);
  }
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy AI', 'WorkBuddyAI.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy CN', 'CodeBuddy CN.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy CN', 'CodeBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.APPDATA || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.APPDATA || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy AI', 'WorkBuddyAI.exe'),
    path.join(process.env.ProgramFiles || '', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.ProgramFiles || '', 'CodeBuddy CN', 'CodeBuddy CN.exe'),
    path.join(process.env.ProgramFiles || '', 'CodeBuddy CN', 'CodeBuddy.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'CodeBuddy CN', 'CodeBuddy CN.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.APPDATA || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy', 'CodeBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy', 'WorkBuddy.exe'),
    path.join(process.env.USERPROFILE || '', 'scoop', 'apps', 'workbuddy', 'current', 'WorkBuddy.exe'),
    'D:\\workbuddy\\WorkBuddy.exe',
  ];
  if (PROFILE.id === 'workbuddy-ai') {
    roots.unshift(
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'WorkBuddyAI', 'WorkBuddyAI.exe')
    );
  }
  if (process.env.WBSWITCH_WORKBUDDY_DIR) {
    roots.push(path.join(process.env.WBSWITCH_WORKBUDDY_DIR, [...PROFILE_BINARY_NAMES][0]));
  }
  // 兼容类似 D:\\Software\\workbuddy\\WorkBuddy.exe 的便携目录，不递归扫描整盘。
  const driveRoots = bestEffortPowerShellLines('(Get-PSDrive -PSProvider FileSystem).Root', '磁盘根目录');
  for (const root of driveRoots) {
    roots.push(path.join(root, 'Software', 'workbuddy', 'WorkBuddy.exe'));
    roots.push(path.join(root, 'Software', 'workbuddy-ai', 'WorkBuddyAI.exe'));
    roots.push(path.join(root, 'Software', 'codebuddy', 'CodeBuddy.exe'));
    roots.push(path.join(root, 'workbuddy', 'WorkBuddy.exe'));
    roots.push(path.join(root, 'WorkBuddy', 'WorkBuddy.exe'));
    roots.push(path.join(root, 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'));
    roots.push(path.join(root, 'WorkBuddy Code', 'WorkBuddy Code.exe'));
  }
  for (const candidate of roots) addCandidate(candidate);
  // 兼容 Electron/Squirrel 的 app-<version> 子目录；收集全部命中后再要求唯一真实路径。
  const scanDirs = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy'),
    path.join(process.env.APPDATA || '', 'WorkBuddy'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy'),
    path.join(process.env.LOCALAPPDATA || '', 'CodeBuddy'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy CN'),
    path.join(process.env.LOCALAPPDATA || '', 'CodeBuddy CN'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy Code CN'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy Code CN'),
    path.join(process.env.APPDATA || '', 'WorkBuddy Code CN'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy Code'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy Code'),
    path.join(process.env.APPDATA || '', 'WorkBuddy Code'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddyAI'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy AI'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddyAI'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy AI'),
  ];
  const psLiteral = (value) => "'" + String(value).replace(/'/g, "''") + "'";
  const scanCommand = [
    '$roots=@(' + scanDirs.map(psLiteral).join(', ') + ')',
    '$names=@(' + [...PROFILE_BINARY_NAMES].map(psLiteral).join(', ') + ')',
    'foreach($root in $roots){',
    'if(-not (Test-Path -LiteralPath $root -PathType Container)){continue}',
    'Get-ChildItem -LiteralPath $root -File -Recurse -Depth 5 -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.Name } | Select-Object -ExpandProperty FullName',
    '}',
  ].join('; ');
  for (const candidate of bestEffortPowerShellLines(scanCommand, '安装目录扫描')) addCandidate(candidate);
  const selected = selectPreferredDiscoveredBinary(PROFILE_BINARY_NAMES, discovered);
  if (discovered.length > 1) {
    log('检测到多个 dormant WorkBuddy 安装目录，按发现优先级选择: ' + selected);
  }
  return selected ? (wbBinaryCache = selected) : null;
}

// ---------- 1. 确保 daemon 运行 ----------
const WATCHDOG_PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const WATCHDOG_SCRIPT = path.join(SCRIPTS_DIR, 'watchdog.js');
const DAEMON_SCRIPT = path.join(SCRIPTS_DIR, 'daemon.js');

function listenerPids(port) {
  const result = spawnSync('netstat', ['-ano', '-p', 'tcp'], {
    encoding: 'utf8', timeout: 8000, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error('无法查询 daemon 监听进程');
  const pids = new Set();
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 5 || !/LISTENING/i.test(fields[3]) || !fields[1].endsWith(':' + port)) continue;
    const pid = Number(fields[fields.length - 1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('daemon 监听 PID 无效');
    pids.add(pid);
  }
  return [...pids];
}

function queryNodeProcesses(nodeBin, pids = null, commandLineHint = '') {
  if (!nodeBin) throw new Error('Node 运行时路径缺失，无法验证进程');
  const expectedNode = powershellLiteral(nodeBin);
  let source = `Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" -ErrorAction Stop | Where-Object { $_.ExecutablePath -ieq ${expectedNode} }`;
  if (commandLineHint) {
    const hint = String(commandLineHint).replace(/'/g, "''");
    source += ` | Where-Object { $_.CommandLine -like '*${hint}*' }`;
  }
  if (pids !== null) {
    const safePids = [...new Set(pids.map(Number))];
    if (!safePids.length) return [];
    if (safePids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error('目标 Node PID 无效');
    source = `$ids=@(${safePids.join(',')}); ${source} | Where-Object { $ids -contains [int]$_.ProcessId }`;
  }
  const command = buildNativeProcessQuery(
    path.join(SCRIPTS_DIR, 'windows-process-boundary.ps1'), source
  );
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  return parseCimProcessResult(result, {
    requireCommandLine: true,
    requireCurrentOwner: true,
    requireNativeArguments: true,
  });
}

function uniqueNodeProcess(nodeBin, expectedScript) {
  const matches = filterVerifiedNodeProcesses(
    nodeBin,
    expectedScript,
    queryNodeProcesses(nodeBin, null, path.basename(expectedScript))
  );
  if (matches.length > 1) throw new Error(`目标 Node 入口存在多个进程: ${expectedScript}`);
  return matches[0] || null;
}

function readWatchdogPid() {
  try {
    const text = fs.readFileSync(WATCHDOG_PID_FILE, 'utf8').trim();
    const pid = Number(text);
    if (!Number.isSafeInteger(pid) || pid <= 0 || String(pid) !== text) throw new Error('watchdog.pid 内容无效');
    return pid;
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function watchdogState(nodeBin) {
  let pid = readWatchdogPid();
  let exact = uniqueNodeProcess(nodeBin, WATCHDOG_SCRIPT);
  if (!pid) {
    // A detached watchdog can be visible to CIM a moment before its atomic
    // PID-file write becomes visible. Give that startup race a short window;
    // after it expires, a single exact process can be recovered below while
    // ambiguous or duplicate instances still fail closed.
    for (let attempt = 0; attempt < 10 && !pid; attempt += 1) {
      if (attempt > 0) await sleep(250);
      pid = readWatchdogPid();
      if (pid) break;
      exact = uniqueNodeProcess(nodeBin, WATCHDOG_SCRIPT);
    }
  }
  if (!pid && exact) {
    // An installer/update can remove watchdog.pid after the exact watchdog
    // process has started but before that process exits. The executable path,
    // entry script, owner, and profile-specific scripts directory are already
    // stronger identity evidence than the user-writable PID file. Recreate the
    // file only for this single exact process, then re-read it and verify the
    // process again before allowing reuse.
    try {
      fs.writeFileSync(WATCHDOG_PID_FILE, String(exact.ProcessId), { flag: 'wx' });
      log(`通过精确身份恢复缺失的 watchdog.pid=${exact.ProcessId}`);
      pid = readWatchdogPid();
    } catch (error) {
      const current = readWatchdogPid();
      if (current !== Number(exact.ProcessId)) {
        throw new Error('当前 profile 的 watchdog.pid 缺失，且无法安全恢复: ' + error.message);
      }
      pid = current;
    }
  }
  if (!pid) return { kind: 'absent', pid: null };
  let processes;
  try {
    processes = queryNodeProcesses(nodeBin, [pid], path.basename(WATCHDOG_SCRIPT));
  } catch (error) {
    if (!exact || exact.ProcessId === pid) throw error;
    processes = [];
  }
  if (processes.length === 0) {
    if (exact) {
      const current = readWatchdogPid();
      if (current !== pid) throw new Error('watchdog.pid 在修复前发生变化');
      fs.writeFileSync(WATCHDOG_PID_FILE, String(exact.ProcessId), 'utf8');
      log(`watchdog.pid 已从陈旧 PID=${pid} 修复为精确 PID=${exact.ProcessId}`);
      return { kind: 'verified', pid: exact.ProcessId, process: exact };
    }
    return { kind: 'stale', pid };
  }
  const process = assertVerifiedNodeProcess(pid, nodeBin, WATCHDOG_SCRIPT, processes);
  if (!exact || exact.ProcessId !== pid) throw new Error('watchdog.pid 与枚举到的精确 watchdog 进程不一致');
  assertSameProcessIdentity(exact, process);
  return { kind: 'verified', pid, process };
}

function validateDaemonProcess(nodeBin, status = null) {
  const listeners = listenerPids(UI_PORT);
  if (listeners.length !== 1) throw new Error('daemon 监听 PID 不唯一或不存在');
  if (status && status.pid != null &&
      (!Number.isSafeInteger(status.pid) || status.pid <= 0 || status.pid !== listeners[0])) {
    throw new Error('daemon 状态 PID 无效或与监听 PID 不一致');
  }
  const processes = queryNodeProcesses(nodeBin, listeners);
  assertVerifiedNodeProcess(listeners[0], nodeBin, DAEMON_SCRIPT, processes);
  return { listenerPids: listeners, nodeProcesses: processes };
}

function exactDaemonStatus(nodeBin, status, allowPrivilegeMismatch = false) {
  const identity = readDaemonIdentity();
  const processIdentity = validateDaemonProcess(nodeBin, status);
  assertDaemonServiceIdentity({
    status,
    expectedVersion: identity.version,
    expectedBuildId: identity.buildId,
    expectedProfileId: PROFILE.id,
    listenerPids: processIdentity.listenerPids,
    expectedNode: nodeBin,
    expectedScript: DAEMON_SCRIPT,
    expectedPrivilege: allowPrivilegeMismatch ? '' : WINDOWS_PRIVILEGE,
    nodeProcesses: processIdentity.nodeProcesses,
  });
  return status;
}

async function readStatus() {
  const response = await httpGet(UI_PORT, '/api/status', localApiHeaders());
  if (!response) return null;
  if (response.status !== 200) throw new Error(`daemon 状态接口返回 ${response.status}`);
  try { return JSON.parse(response.body); } catch (_) { throw new Error('daemon 状态接口返回无效 JSON'); }
}

function authenticatedElevatedDaemonStatus(status) {
  const identity = readDaemonIdentity();
  return assertAuthenticatedDaemonCapability({
    status,
    expectedProfileId: PROFILE.id,
    expectedVersion: identity.version,
    expectedDataDir: DATA_DIR,
    listenerPids: listenerPids(UI_PORT),
    allowVersionMismatch: true,
  });
}

async function waitForExactDaemon(nodeBin, attempts) {
  for (let i = 0; i < attempts; i++) {
    await sleep(400);
    const status = await readStatus();
    const listeners = listenerPids(UI_PORT);
    // The daemon can bind its socket before /api/status is ready. Treat that
    // transient half-ready state like any other startup retry instead of
    // passing null into the identity validator and aborting cold launch.
    if (!status || listeners.length !== 1) continue;
    return exactDaemonStatus(nodeBin, status);
  }
  return null;
}

function killVerifiedNodeProcess(process, nodeBin, expectedScript) {
  const pid = Number(process.ProcessId);
  const rows = queryNodeProcesses(nodeBin, [pid]);
  if (rows.length === 0) return false;
  const current = assertVerifiedNodeProcess(pid, nodeBin, expectedScript, rows);
  assertSameProcessIdentity(process, current);
  const result = spawnSync('taskkill', ['/F', '/PID', String(pid)], {
    stdio: 'ignore', windowsHide: true, timeout: 10000,
  });
  if (result.error || result.status !== 0) {
    // taskkill can race with a process that exits after the final identity
    // check. Re-query the exact PID before failing; a missing PID means the
    // requested termination already happened.
    if (queryNodeProcesses(nodeBin, [pid]).length === 0) return true;
    throw new Error(`无法结束已验证进程 PID=${pid}`);
  }
  if (queryNodeProcesses(nodeBin, [pid]).length !== 0) throw new Error(`已验证进程 PID=${pid} 未退出`);
  return true;
}

function authorizeDaemonTermination(nodeBin, status, allowLowerPrivilege = false) {
  const processIdentity = validateDaemonProcess(nodeBin, status);
  return assertDaemonTerminationIdentity({
    status,
    expectedProfileId: PROFILE.id,
    listenerPids: processIdentity.listenerPids,
    expectedNode: nodeBin,
    expectedScript: DAEMON_SCRIPT,
    expectedPrivilege: allowLowerPrivilege ? '' : WINDOWS_PRIVILEGE,
    nodeProcesses: processIdentity.nodeProcesses,
  });
}

function removeWatchdogPidIf(pid) {
  const current = readWatchdogPid();
  if (current === null) return;
  if (current !== pid) throw new Error('watchdog.pid 在清理前发生变化');
  fs.unlinkSync(WATCHDOG_PID_FILE);
}

async function stopDaemonByPort(nodeBin, allowLowerPrivilege = false) {
  const watchdog = await watchdogState(nodeBin);
  if (watchdog.kind === 'untracked') {
    throw new Error('发现没有当前 profile PID 文件的 watchdog 进程，拒绝复用或结束');
  }
  if (watchdog.kind === 'stale') {
    removeWatchdogPidIf(watchdog.pid);
    log('已清理确认不存在的旧 watchdog.pid');
  }
  const listeners = listenerPids(UI_PORT);
  if (listeners.length > 1) throw new Error('daemon 监听 PID 不唯一');
  const daemon = uniqueNodeProcess(nodeBin, DAEMON_SCRIPT);
  let authorizedDaemon = null;
  if (daemon || listeners.length) {
    const status = await readStatus();
    if (!status || listeners.length !== 1) {
      throw new Error('daemon 未绑定当前 UI 端口与当前 profile 状态，拒绝结束');
    }
    authorizedDaemon = authorizeDaemonTermination(nodeBin, status, allowLowerPrivilege);
    if (!daemon || daemon.ProcessId !== authorizedDaemon.ProcessId) {
      throw new Error('daemon 监听 PID 与枚举到的精确 daemon 进程不一致');
    }
    const identity = readDaemonIdentity();
    if (!allowLowerPrivilege && status.version === identity.version && status.buildId === identity.buildId) {
      throw new Error('daemon 版本与构建已匹配，拒绝结束当前实例');
    }
  }
  if (watchdog.kind === 'verified') {
    killVerifiedNodeProcess(watchdog.process, nodeBin, WATCHDOG_SCRIPT);
    removeWatchdogPidIf(watchdog.pid);
  }
  if (authorizedDaemon) killVerifiedNodeProcess(authorizedDaemon, nodeBin, DAEMON_SCRIPT);
  await sleep(300);
  // 终止窗口内出现的 daemon 没有独立的端口与 status 绑定证据，绝不自动结束。
  const remainingDaemon = uniqueNodeProcess(nodeBin, DAEMON_SCRIPT);
  if (remainingDaemon) {
    throw new Error('发现未绑定当前 profile 状态的新 daemon 进程，拒绝结束');
  }
  await sleep(300);
  if (uniqueNodeProcess(nodeBin, DAEMON_SCRIPT) || listenerPids(UI_PORT).length || await portOpen(UI_PORT)) {
    throw new Error('daemon 停止失败，端口仍被占用');
  }
}

async function ensureDaemon(nodeBin) {
  fs.mkdirSync(path.join(DATA_DIR, 'accounts'), { recursive: true });
  const status = await readStatus();
  const listeners = listenerPids(UI_PORT);
  if (status || listeners.length) {
    let upgradedPrivilege = false;
    try {
      authorizeDaemonTermination(nodeBin, status);
    } catch (error) {
      // An explicitly elevated launcher may replace an older standard daemon.
      // The inverse transition is refused because a standard process cannot
      // safely terminate an elevated one.
      if (WINDOWS_PRIVILEGE === 'elevated' && status && status.privilege === 'standard') {
        log('检测到旧 daemon 为 standard，当前 launcher 为 elevated，准备升级权限模式');
        await stopDaemonByPort(nodeBin, true);
        upgradedPrivilege = true;
      } else if (WINDOWS_PRIVILEGE === 'standard' && status && status.privilege === 'elevated') {
        // Windows intentionally hides an elevated process's executable and
        // command line from this standard process. The per-profile API token
        // provides a non-termination capability proof for safe reuse.
        authenticatedElevatedDaemonStatus(status);
        log('普通权限 launcher 复用已验证的 elevated 服务；不会跨权限结束进程');
        return true;
      } else {
        throw error;
      }
    }
    if (!upgradedPrivilege) {
      const identity = readDaemonIdentity();
      if (status.version === identity.version && status.buildId === identity.buildId) {
        exactDaemonStatus(nodeBin, status);
        log('daemon 身份、版本、构建和权限均已验证，跳过启动');
        return true;
      }
      log('daemon 版本或构建不匹配，停止已绑定当前 profile 的旧进程');
      await stopDaemonByPort(nodeBin);
    }
  }

  let watchdog = await watchdogState(nodeBin);
  if (watchdog.kind === 'untracked') {
    throw new Error('发现没有当前 profile PID 文件的 watchdog 进程，拒绝复用或结束');
  }
  if (watchdog.kind === 'verified') {
    const ready = await waitForExactDaemon(nodeBin, 20);
    if (ready) return true;
    await stopDaemonByPort(nodeBin);
    watchdog = { kind: 'absent', pid: null };
  }
  if (watchdog.kind === 'stale') {
    removeWatchdogPidIf(watchdog.pid);
    log('已清理确认不存在的旧 watchdog.pid，继续启动');
    watchdog = { kind: 'absent', pid: null };
  }
  const orphanDaemon = uniqueNodeProcess(nodeBin, DAEMON_SCRIPT);
  if (orphanDaemon) {
    throw new Error('发现未绑定当前 UI 端口与当前 profile 状态的 daemon 进程，拒绝结束或启动重复实例');
  }
  log('启动 watchdog: ' + nodeBin);
  const child = spawn(nodeBin, [WATCHDOG_SCRIPT], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  if (await waitForExactDaemon(nodeBin, 30)) {
    log('daemon 已通过完整身份校验');
    return true;
  }
  throw new Error('等待 daemon 完整身份校验超时');
}

// ---------- 2/3. WorkBuddy CDP 处理 ----------
function workBuddyRunning(binary = null) {
  return workBuddyProcesses(binary).length > 0;
}

// 启动器带动宿主客户端正常启动（不注入页面；CodeDaddy 需要本地原生认证服务端口）。
// CodeDaddy 的登录态读写与切号走主进程调试端口上的官方认证服务（codebuddy-native.js
// 的 /json/list 与 Runtime 调用），必须带 --inspect=127.0.0.1:<nativeDebugPort>，
// 否则启动后无法连接 CodeBuddy 认证服务 备份/切号/登录全部失败。WorkBuddy 没有
// 该端口 也不带任何调试参数。
function launchWorkBuddyHost(wb) {
  const args = [...getClientLaunchArgs(DATA_DIR, PROFILE.id, process.platform)];
  if (PROFILE.nativeDebugPort) {
    args.push('--inspect=127.0.0.1:' + PROFILE.nativeDebugPort);
  }
  if (PROFILE.kind === 'codebuddy') {
    args.push(...getCodeBuddyLaunchWorkspaceArgs(PROFILE.userDataRoot, process.platform));
  }
  const env = getWorkBuddyLaunchEnv(PROFILE, DATA_DIR, process.platform, process.env);
  const child = spawn(wb, args, {
    cwd: path.dirname(wb), detached: true, stdio: 'ignore', windowsHide: false, env,
  });
  const state = { method: 'node-spawn', pid: Number.isSafeInteger(child.pid) ? child.pid : null };
  child.on('error', (e) => log('启动 ' + PROFILE.name + ' 失败: ' + e.message));
  child.unref();
  return state;
}

async function ensureHostClientForStandalone() {
  let running = false;
  try {
    running = nativeWorkBuddyRunning();
  } catch (e) {
    log('检测宿主运行状态失败: ' + (e && e.message || e));
  }
  if (running) {
    log(PROFILE.name + ' 已在运行 无需重复启动');
    return;
  }
  notifyFirstWorkBuddyDiscovery();
  let wb = null;
  try {
    wb = findWorkBuddyNative();
  } catch (e) {
    log('定位宿主客户端失败: ' + (e && e.message || e));
  }
  if (!wb) {
    log('未找到 ' + PROFILE.name + ' 客户端 跳过宿主启动');
    return;
  }
  const launched = launchWorkBuddyHost(wb);
  log(PROFILE.name + ' 启动请求已派发 method=' + launched.method + (launched.pid ? ' pid=' + launched.pid : ''));
}

// 宿主探测可能较慢（首次扫盘） 放到独立后台进程里做 不阻塞启动器弹出独立应用窗口。
function spawnHostClientInBackground() {
  try {
    const child = spawn(process.execPath, [path.join(SCRIPTS_DIR, 'win-launcher.js'), '--standalone-host-only'], {
      cwd: SCRIPTS_DIR, detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env },
    });
    child.on('error', () => {});
    child.unref();
    log('已派发后台宿主启动任务');
  } catch (e) {
    log('派发后台宿主启动任务失败: ' + (e && e.message || e));
  }
}

function hasElevatedSessionConsent() {
  try {
    return runNativeHelper([
      '--check-elevated-session', '--profile', PROFILE.id, '--app-dir', WORKDADDY_APP_DIR,
    ]).status === 0;
  } catch (_) { return false; }
}

function nativeHelperPath() {
  const roots = [WORKDADDY_APP_DIR, SCRIPTS_DIR];
  const names = [LAUNCHER_FILE_NAME, 'WorkDaddyLauncher.exe'];
  for (const root of roots) {
    for (const name of names) {
      const candidate = path.join(root, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  // 打包产物放在 app 根目录；源码树默认构建到 scripts/。两处都检查，
  // 找不到时仍返回首选路径，便于调用方给出明确的缺失错误。
  return path.join(WORKDADDY_APP_DIR, LAUNCHER_FILE_NAME);
}

function runNativeHelper(args, options = {}) {
  const helper = nativeHelperPath();
  if (!fs.existsSync(helper)) throw new Error('缺少原生启动器 ' + LAUNCHER_FILE_NAME);
  const result = spawnSync(helper, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout || 20000,
  });
  if (result.error) throw result.error;
  return result;
}

let nativeDiscoveryState = null;
let nativeWatchdogAttempts = [];
let nativeLaunchState = null;
// 每个启动器进程只提示一次首次启动较慢，避免重启/兜底路径重复打扰。
let firstLaunchHintShown = false;

function nativeWorkBuddyProcessSummary() {
  const summary = { queryStatus: null, count: 0, withPath: 0, uniquePathCount: 0 };
  try {
    const result = runNativeHelper(['--list-workbuddy', '--profile', PROFILE.id]);
    summary.queryStatus = result.status;
    if (result.status !== 0) return summary;
    const rows = JSON.parse(String(result.stdout || '[]'));
    if (!Array.isArray(rows)) return summary;
    const paths = [];
    summary.count = rows.length;
    for (const row of rows) {
      const value = String(row && row.path || '').trim();
      if (!value) continue;
      summary.withPath += 1;
      if (!paths.some((item) => sameWindowsPath(item, value))) paths.push(value);
    }
    summary.uniquePathCount = paths.length;
  } catch (error) {
    summary.errorCode = String(error && error.code || 'query-failed').slice(0, 80);
  }
  return summary;
}

function nativeWorkBuddyDiscoverySummary() {
  return nativeDiscoveryState ? { ...nativeDiscoveryState } : { completed: false };
}

function nativeWorkBuddyRunning() {
  const result = runNativeHelper(['--check-workbuddy', '--profile', PROFILE.id]);
  if (result.status === 10) return true;
  // 11 = 权限不足：客户端可能正在退出（窗口已关、进程收尾）或以管理员权限启动。
  // 先按运行中处理，交给 stopNativeWorkBuddy 的等待重试，避免把正常重启直接判死。
  if (result.status === 11) return true;
  if (result.status !== 0) throw new Error('原生 ' + PROFILE.name + ' 进程检测失败（错误码 ' + result.status + '）');
  return false;
}

// 用户关闭客户端后，进程往往还要收尾几秒；重启时先等它自己消失，
// 免得 TerminateProcess 撞上正在退出的进程报「无法以当前权限检查或关闭旧实例」。
async function waitForNativeWorkBuddyGone(timeoutMs) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    let running = true;
    try {
      running = nativeWorkBuddyRunning();
    } catch (_) {
      running = true;
    }
    if (!running) return true;
    if (Date.now() >= deadline) return false;
    await sleep(500);
  }
}

async function stopNativeWorkBuddy() {
  const result = runNativeHelper(['--terminate-workbuddy', '--profile', PROFILE.id], { timeout: 60000 });
  if (result.status === 0) return;
  if (result.status === 11 && await waitForNativeWorkBuddyGone(15000)) {
    log('旧 WorkBuddy 在权限错误后已自行退出，继续启动');
    return;
  }
  const detail = String(result.stderr || '').trim();
  const error = new Error('无法精确重启当前 ' + PROFILE.name + '（错误码 ' + result.status + '）' + (detail ? ': ' + detail : ''));
  error.exitCode = result.status;
  throw error;
}

function notifyFirstWorkBuddyDiscovery() {
  if (firstLaunchHintShown) return;
  firstLaunchHintShown = true;
  // 气泡提示以 detached PowerShell 派发，立即返回，不阻塞后续定位/启动。
  showWindowsNotification(WBS_BRAND, '首次加载较慢，正在启动并定位 ' + PROFILE.name + '，请稍候…');
}

function findWorkBuddyNative() {
  const candidates = [];
  const summary = {
    completed: false,
    nativeProcessCount: 0,
    explicitCandidateCount: 0,
    registeredCandidateCount: 0,
    portableCandidateCount: 0,
    scannedCandidateCount: 0,
    validCandidateCount: 0,
  };
  nativeDiscoveryState = summary;
  const add = (value, source) => {
    const candidate = String(value || '').trim().replace(/^"(.*)"(?:,\d+)?$/, '$1').replace(/,\d+$/, '');
    if (!candidate || candidates.some((item) => sameWindowsPath(item.path, candidate))) return;
    candidates.push({ path: candidate, source });
    const key = source + 'CandidateCount';
    if (Object.hasOwn(summary, key)) summary[key] += 1;
  };
  try {
    const result = runNativeHelper(['--list-workbuddy', '--profile', PROFILE.id]);
    summary.nativeProcessQueryStatus = result.status;
    if (result.status === 0) {
      const rows = JSON.parse(String(result.stdout || '[]'));
      if (Array.isArray(rows)) {
        summary.nativeProcessCount = rows.length;
        for (const row of rows) add(row && row.path, 'explicit');
      }
    }
  } catch (error) {
    summary.nativeProcessQueryError = String(error && error.code || 'query-failed').slice(0, 80);
  }
  add(process.env.WBSWITCH_WORKBUDDY_BIN, 'explicit');
  add(PROFILE.appPath, 'explicit');
  const local = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || '';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
  const expectedNames = [...PROFILE_BINARY_NAMES];
  const expectedName = expectedNames[0];
  const expectedNameList = expectedNames.map(powershellLiteral).join(', ');
  if (process.env.WBSWITCH_WORKBUDDY_DIR) {
    for (const name of expectedNames) add(path.join(process.env.WBSWITCH_WORKBUDDY_DIR, name), 'explicit');
  }
  if (!PROFILE.customTarget) {
    for (const appPath of PROFILE.appPaths || []) add(appPath, 'explicit');
  }
  // App Paths 查询名必须覆盖产品全部可执行名：CodeBuddy CN 的实际文件名是
  // "CodeBuddy CN.exe"，只查 "CodeBuddy.exe" 会漏掉 CN 版（本机实测）。
  const appPathNames = PROFILE.customTarget ? [] : PROFILE_BINARY_NAME_LIST.slice();
  const appPathKeys = [];
  for (const name of appPathNames) {
    appPathKeys.push(`HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`);
    appPathKeys.push(`HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`);
  }
  // App Paths 的默认值不能写成 $_.'(default)'：spawnSync 传给 powershell -Command 后
  // 这段会被重新解析，实测直接让整条命令失败（日志只剩一条空错误）。改用
  // Get-Item + GetValue('') 读默认值，语法稳定。
  const appPathCommand = "$k=@(" + appPathKeys.map(powershellLiteral).join(',') + "); foreach($p in $k){ $i=Get-Item -LiteralPath $p -ErrorAction SilentlyContinue; if($i){ $d=$i.GetValue(''); if($d){ $d } else { $q=$i.GetValue('Path'); if($q){ foreach($n in @(" + expectedNameList + ")){ Join-Path $q $n } } } } }";
  for (const candidate of bestEffortPowerShellLines(appPathCommand, 'App Paths')) add(candidate, 'registered');
  // PowerShell 起不来时（内存紧张会被 kill）用 reg.exe 再读一次同样的键，
  // 避免「客户端明明装了却报告找不到」。
  for (const candidate of regAppPathCandidates(appPathNames)) add(candidate, 'registered');
  const uninstallCommand = "$k=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object { if($_.DisplayIcon){ ($_.DisplayIcon -replace ',.*$','').Trim() } elseif($_.InstallLocation){ foreach($n in @(" + expectedNameList + ")){ Join-Path $_.InstallLocation $n } } }";
  for (const candidate of bestEffortPowerShellLines(uninstallCommand, '卸载注册表')) add(candidate, 'registered');
  // 官方客户端更名 WorkBuddy Code 后全新安装改用新目录与主程序名，旧版升级保留旧名。
  // 目录名取全部官方候选（新目录在前、旧目录在后），不能只按 appPath 的父目录扫描。
  const profilePaths = PROFILE.customTarget
    ? [PROFILE.appPath]
    : Array.from(new Set([PROFILE.appPath, ...(PROFILE.appPaths || [])].filter(Boolean)));
  const installDirNames = Array.from(new Set(profilePaths.map((value) => path.basename(path.dirname(value)))));
  for (const root of [path.join(local, 'Programs'), local, programFiles, programFilesX86]) {
    if (!root) continue;
    for (const dirName of installDirNames) {
      for (const name of expectedNames) add(path.join(root, dirName, name), 'portable');
    }
  }
  // 绿色版/自定义安装目录兜底（例如 E:\CodeBuddy CN\CodeBuddy CN.exe）：这类路径既不在
  // App Paths 也不在卸载表，更不在 %LOCALAPPDATA%\Programs。扫盘符一级目录，代价很小。
  for (const candidate of scanDriveRootsForClient(PROFILE_BINARY_NAME_LIST)) add(candidate, 'portable');
  const driveRoots = bestEffortPowerShellLines('(Get-PSDrive -PSProvider FileSystem).Root', '磁盘根目录');
  for (const root of driveRoots) {
    add(path.join(root, 'Software', PROFILE.id === 'workbuddy-ai' ? 'workbuddy-ai' : 'workbuddy', expectedName), 'portable');
    add(path.join(root, PROFILE.id === 'workbuddy-ai' ? 'WorkBuddyAI' : 'WorkBuddy', expectedName), 'portable');
  }
  const scanDirSet = new Set();
  for (const root of [path.join(local, 'Programs'), local, programFiles]) {
    for (const dirName of installDirNames) scanDirSet.add(path.join(root, dirName));
  }
  if (PROFILE.kind !== 'codebuddy') scanDirSet.add(path.join(process.env.APPDATA || '', 'WorkBuddy'));
  const scanDirs = Array.from(scanDirSet).filter(Boolean);
  const scanCommand = [
    '$roots=@(' + scanDirs.map(powershellLiteral).join(',') + ')',
    '$names=@(' + expectedNameList + ')',
    'foreach($root in $roots){',
    'if(-not (Test-Path -LiteralPath $root -PathType Container)){continue}',
    'Get-ChildItem -LiteralPath $root -File -Recurse -Depth 5 -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.Name } | Select-Object -ExpandProperty FullName',
    '}',
  ].join('; ');
  for (const candidate of bestEffortPowerShellLines(scanCommand, '安装目录扫描')) add(candidate, 'scanned');
  for (const item of candidates) {
    try {
      if (!fs.statSync(item.path).isFile()) continue;
      if (!PROFILE_BINARY_NAMES.has(path.win32.basename(item.path).toLowerCase())) continue;
      if (PROFILE.kind === 'codebuddy' && !isCodeBuddyBinary(item.path,PROFILE.id)) continue;
      if (PROFILE.configuredTarget &&
          !sameWindowsInstallPath(path.win32.dirname(item.path), path.win32.dirname(PROFILE.appPath))) continue;
      summary.validCandidateCount += 1;
      summary.selectedSource = item.source;
      summary.completed = true;
      return fs.realpathSync.native(item.path);
    } catch (_) {}
  }
  summary.completed = true;
  return null;
}

async function stopVerifiedLegacyManagedLifecycle(bundledNode) {
  const legacyNode = findNode();
  if (!legacyNode || sameWindowsPath(legacyNode, bundledNode)) return false;
  await stopDaemonByPort(legacyNode);
  log('已通过验证边界停止旧托管 Node 的当前 profile 生命周期');
  return true;
}

async function nativeDaemonDiagnostics() {
  const result = {
    uiPort: UI_PORT,
    watchdogAttempts: nativeWatchdogAttempts.map((item) => ({ ...item })),
    watchdogPidFile: { present: false, valid: false, pid: null },
    daemonLockFile: { present: false },
  };
  try {
    result.listeners = listenerPids(UI_PORT);
  } catch (error) {
    result.listenerErrorCode = String(error && error.code || 'query-failed').slice(0, 80);
  }
  try {
    const pid = readWatchdogPid();
    result.watchdogPidFile = { present: pid !== null, valid: pid !== null, pid };
  } catch (_) {
    result.watchdogPidFile = { present: true, valid: false, pid: null };
  }
  try { result.daemonLockFile.present = fs.existsSync(path.join(DATA_DIR, '.daemon.lock')); } catch (_) {}
  try {
    const status = await readStatus();
    const identity = readDaemonIdentity();
    result.status = status ? {
      reachable: true,
      ok: status.ok === true,
      pid: Number.isSafeInteger(status.pid) ? status.pid : null,
      profileMatches: Boolean(status.profile && status.profile.id === PROFILE.id),
      dataDirMatches: Boolean(status.dataDir && sameWindowsPath(status.dataDir, DATA_DIR)),
      versionMatches: status.version === identity.version,
      buildMatches: status.buildId === identity.buildId,
      privilege: String(status.privilege || 'unknown').slice(0, 32),
    } : { reachable: false };
    result.statusPidMatchesListener = Boolean(status && Array.isArray(result.listeners) && result.listeners.length === 1 && status.pid === result.listeners[0]);
  } catch (error) {
    result.status = { reachable: false, errorCode: String(error && error.code || 'invalid-response').slice(0, 80) };
  }
  return result;
}

function nativeDaemonStatusMatches(status) {
  const identity = readDaemonIdentity();
  return Boolean(
    status && status.ok === true &&
    status.profile && status.profile.id === PROFILE.id &&
    status.dataDir && sameWindowsPath(status.dataDir, DATA_DIR) &&
    status.appDir && sameWindowsPath(status.appDir, WORKDADDY_APP_DIR) &&
    status.version === identity.version &&
    status.buildId === identity.buildId &&
    status.privilege === WINDOWS_PRIVILEGE
  );
}

// 原生 helper/PowerShell/CIM 冷启动可能超过 10 秒；给 watchdog/daemon 60 秒完成初始化，
// 避免第一次等待失败后重复清理并制造第二个启动竞态。等待期间通过 detached
// NotifyIcon 报告进度，通知本身不能阻塞这条启动链。
const NATIVE_DAEMON_PROGRESS_INTERVALS_MS = [15 * 1000, 30 * 1000, 45 * 1000];
async function waitForNativeDaemon(attempts = 240, onProgress = null) {
  const startedAt = Date.now();
  const deadline = startedAt + attempts * 250;
  let nextProgressIndex = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(250);
    if (Date.now() >= deadline) break;
    const elapsed = Date.now() - startedAt;
    while (onProgress && nextProgressIndex < NATIVE_DAEMON_PROGRESS_INTERVALS_MS.length &&
      elapsed >= NATIVE_DAEMON_PROGRESS_INTERVALS_MS[nextProgressIndex]) {
      onProgress(NATIVE_DAEMON_PROGRESS_INTERVALS_MS[nextProgressIndex]);
      nextProgressIndex += 1;
    }
    const status = await readStatus();
    if (nativeDaemonStatusMatches(status)) return status;
  }
  return null;
}

function stopNativeLifecycle() {
  const result = runNativeHelper([
    '--stop-lifecycle', '--profile', PROFILE.id, '--app-dir', WORKDADDY_APP_DIR,
  ], { timeout: 30000 });
  if (result.status !== 0) {
    const detail = String(result.stderr || '').trim();
    throw new Error('无法停止旧版 ' + WBS_BRAND + ' 后台进程（错误码 ' + result.status + '）' + (detail ? ': ' + detail : ''));
  }
}

async function ensureDaemonNative(nodeBin) {
  fs.mkdirSync(path.join(DATA_DIR, 'accounts'), { recursive: true });
  let status = await readStatus();
  if (status && nativeDaemonStatusMatches(status)) {
    log('daemon profile、版本、构建和实际权限均已验证，跳过启动 privilege=' + WINDOWS_PRIVILEGE);
    return true;
  }
  if (status && status.appDir && !sameWindowsPath(status.appDir, WORKDADDY_APP_DIR)) {
    throw new Error('当前客户端 profile 已由另一目录的 ' + WBS_BRAND + ' 运行；请先从原目录停止后台服务');
  }
  if (status) {
    log('daemon 身份或版本不匹配，先检查旧托管 Node 生命周期');
    await stopVerifiedLegacyManagedLifecycle(nodeBin);
    stopNativeLifecycle();
    await sleep(800);
  }

  const startWatchdog = () => {
    log('通过内置 Node 启动无 CIM watchdog: ' + nodeBin);
    const attempt = { attempt: nativeWatchdogAttempts.length + 1, pid: null, errorCode: null, exitCode: null, signal: null };
    nativeWatchdogAttempts.push(attempt);
    const child = spawn(nodeBin, [WATCHDOG_SCRIPT], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
    attempt.pid = Number.isSafeInteger(child.pid) ? child.pid : null;
    child.once('error', (error) => { attempt.errorCode = String(error && error.code || 'spawn-error').slice(0, 80); });
    child.once('exit', (code, signal) => {
      attempt.exitCode = Number.isInteger(code) ? code : null;
      attempt.signal = signal ? String(signal).slice(0, 32) : null;
    });
    child.unref();
  };
  const waitWithProgress = () => waitForNativeDaemon(240, (elapsedMs) => {
    const seconds = Math.max(1, Math.round(elapsedMs / 1000));
    showWindowsNotification(WBS_BRAND, `后台服务仍在启动（已等待约 ${seconds} 秒），请勿重复点击。`);
  });
  showWindowsNotification(WBS_BRAND, '正在启动 ' + WBS_BRAND + ' 后台服务，请稍候……');
  startWatchdog();
  status = await waitWithProgress();
  if (status) return true;

  // A previous watchdog may own the OS lock while its daemon is unhealthy.
  // Stop only the PID whose executable path is the bundled node, then retry once.
  log('首次等待 daemon 超时，原生 helper 清理精确 lifecycle 后重试');
  await stopVerifiedLegacyManagedLifecycle(nodeBin);
  stopNativeLifecycle();
  await sleep(800);
  showWindowsNotification(WBS_BRAND, '正在重新启动 ' + WBS_BRAND + ' 后台服务，请稍候……');
  startWatchdog();
  status = await waitWithProgress();
  if (status) return true;
  const error = new Error('等待 ' + WBS_BRAND + ' 后台服务启动超时');
  error.sentryStage = 'windows-native-launcher-daemon-timeout';
  error.sentryExtra = { daemon: await nativeDaemonDiagnostics() };
  throw error;
}

function nativeLaunchFailed(state) {
  return Boolean(state && (
    state.errorCode ||
    (Number.isInteger(state.exitCode) && state.exitCode !== 0)
  ));
}

function nativeStartupExitCode(error) {
  return error && [11, 12, 13, 14, 15].includes(error.exitCode) ? error.exitCode : 4;
}

// 原生入口拉起 daemon 用的 node。内置运行时是构建产物（scripts/runtime/ 被
// .gitignore 忽略，只有打包时才生成），源码树里必然没有；此时沿用启动本脚本的
// 运行时（Go 启动器已按托管运行时/PATH 兜底选过）。发布包没有 .git，行为不变。
function resolveSpawnNode() {
  const bundled = path.join(SCRIPTS_DIR, 'runtime', 'node', 'node.exe');
  if (fs.existsSync(bundled)) return bundled;
  if (!fs.existsSync(path.join(WORKDADDY_APP_DIR, '.git'))) return '';
  return process.execPath;
}

async function nativeStartupMain() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  log('原生启动入口: scripts=' + SCRIPTS_DIR + ' data=' + DATA_DIR + ' pid=' + process.pid);
  const nodeBin = resolveSpawnNode();
  if (!nodeBin) throw new Error('未找到 Node 运行时');
  if (nodeBin !== path.join(SCRIPTS_DIR, 'runtime', 'node', 'node.exe')) log('未找到内置 Node.js，改用当前运行时: ' + nodeBin);

  await configureUiPort();
  // 先拉起后台 daemon 再探测客户端：CI 冒烟环境没有安装 WorkBuddy/CodeBuddy，
  // 仍应能通过 /api/status 验证便携包的后台服务。
  await ensureDaemonNative(nodeBin);
  spawnHostClientInBackground();
  if (process.env.WBSWITCH_NATIVE_WINDOW === '1') {
    log('独立应用由原生启动器窗口承载 跳过浏览器窗口');
    return 0;
  }
  const opened = openStandaloneWindow({ port: UI_PORT, dataDir: DATA_DIR, iconPath: path.join(SCRIPTS_DIR, FILE_BASE + '.ico') });
  log('独立应用窗口已打开: ' + JSON.stringify(opened));
  return opened.ok ? 0 : 6;
}

// ---------- legacy script entry ----------

// ---------- main ----------
// 诊断入口：只解析客户端路径并打印每个来源的发现摘要，不启动任何进程。
// 排障用 `node scripts/win-launcher.js --discover`，能直接看出是哪个来源找到了客户端、
// 哪些来源失败（PowerShell/注册表/盘符扫描），避免只能靠「启动失败 错误码 4」猜。
// 后台宿主启动入口：独立应用窗口弹出后 在后台探测并拉起宿主客户端（不阻塞窗口）。
if (require.main === module && process.argv.includes('--standalone-host-only')) {
  (async () => {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
    try {
      await ensureHostClientForStandalone();
    } catch (e) {
      log('后台启动宿主失败: ' + (e && e.message || e));
    }
    process.exit(0);
  })();
} else if (require.main === module && process.argv.includes('--discover')) {
  (async () => {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
    const found = findWorkBuddyNative();
    console.log(JSON.stringify({
      profile: PROFILE.id,
      brand: WBS_BRAND,
      fileBase: FILE_BASE,
      launcherFile: LAUNCHER_FILE_NAME,
      scriptsDir: SCRIPTS_DIR,
      dataDir: DATA_DIR,
      binaryNames: [...PROFILE_BINARY_NAME_LIST],
      found: found || null,
      discovery: nativeDiscoveryState,
    }, null, 2));
    process.exit(found ? 0 : 1);
  })();
} else if (require.main === module && process.env.WBSWITCH_NATIVE_LAUNCHER === '1') {
  nativeStartupMain().then((code) => process.exit(code)).catch((error) => {
    log('原生启动路径异常: ' + (error && error.stack || error));
    console.error(error && error.message || error);
    captureException(error, {
      stage: error && error.sentryStage || 'windows-native-launcher-uncaught',
      extra: error && error.sentryExtra || {},
    })
      .catch(() => {}).finally(() => process.exit(nativeStartupExitCode(error)));
  });
} else if (require.main === module) (async () => {
  // 入口级 breadcrumb 必须先于 Node/PowerShell/进程探测写出，避免管理员启动时
  // 探测耗时让 Windows Terminal 看起来像“空白无响应”；同一行也会落到 launcher.log。
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  log('启动入口: scripts=' + SCRIPTS_DIR + ' data=' + DATA_DIR + ' pid=' + process.pid);
  const nodeBin = findNode();
  if (!nodeBin) {
    log('未找到 Node.js（需 .workbuddy\\binaries 托管 node 或 PATH 中的 node）');
    console.error('错误：未找到 Node.js。请先安装 Node.js 或安装 ' + PROFILE.name + '（自带托管 node）。');
    await reportAndExit(1, '未找到 Node.js（WorkBuddy 托管运行时或 PATH）', 'windows-launcher-node');
    return;
  }
  if (process.platform === 'win32' && WINDOWS_PRIVILEGE === 'elevated') {
    if (hasElevatedSessionConsent()) {
      log('已验证管理员会话兼容安装选择，使用原生启动与精确进程管理');
      process.env.WBSWITCH_NATIVE_LAUNCHER = '1';
      process.exit(await nativeStartupMain());
    }
    if (!process.argv.includes(DESKTOP_RELAUNCH_ARG)) {
      relaunchWithDesktopShell(nodeBin);
      log('管理员入口已通过桌面 Shell 重新派发；当前 elevated launcher 退出');
      process.exit(0);
    }
    log('桌面 Shell 仍返回 elevated token（可能已关闭 UAC），拒绝继续启动管理员权限 ' + WBS_BRAND);
    showWindowsMessageBox(WBS_BRAND, '无法自动降回普通用户权限，已拒绝启动管理员权限 ' + WBS_BRAND + '。请重新运行新版安装程序确认兼容安装；普通电脑请开启 UAC 后双击快捷方式重试。');
    process.exit(5);
  }
  await configureUiPort();
  await ensureDaemon(nodeBin);
  spawnHostClientInBackground();
  if (process.env.WBSWITCH_NATIVE_WINDOW === '1') {
    log('独立应用由原生启动器窗口承载 跳过浏览器窗口');
    process.exit(0);
  }
  const opened = openStandaloneWindow({ port: UI_PORT, dataDir: DATA_DIR, iconPath: path.join(SCRIPTS_DIR, FILE_BASE + '.ico') });
  log('独立应用窗口已打开: ' + JSON.stringify(opened));
  process.exit(opened.ok ? 0 : 6);
})().catch((e) => {
  log('launcher 异常: ' + (e && e.stack || e));
  console.error(WBS_BRAND + ' 启动异常: ' + (e && e.message || e));
  showWindowsMessageBox(WBS_BRAND, '启动失败：' + (e && e.message || e) + '\n\n详细信息已写入 launcher.log。');
  captureException(e, { stage: 'windows-launcher-uncaught' }).catch(() => {}).finally(() => process.exit(4));
});

module.exports = {
  nativeLaunchFailed,
  nativeStartupExitCode,
  strictPowerShellLines,
  getWorkBuddyProcesses,
  workBuddyProcesses,
  requireWorkBuddyClosedBeforeLaunch,
  showWindowsMessageBox,
  showWindowsNotification,
  tasklistProcessIds,
  workBuddyRunning,
  httpGet,
};
