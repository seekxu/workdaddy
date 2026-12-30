/* ================= CDP 客户端（Node 22 内置 WebSocket，零依赖） ================= */

// 四产品统一为独立应用：面板页面由守护进程自己提供，不再连接宿主调试端口，也不再向宿主页面注入脚本。
// 这里只保留断开状态的占位对象，供尚未迁移的宿主调试调用方安全失败。
const cdp = { ws: null, connected: false, port: null, endpointReachable: false, targetUrl: null, targetTitle: null, error: '独立应用模式不连接宿主调试端口', id: 0, pending: new Map() };
const cdpPageSessionId = '';
let mainFrameNavigationSerial = 0;
const automationEventKeys = new Set();
let pendingAutomationAccountSwitch = null;
function cdpSend() { return Promise.reject(new Error('独立应用模式不连接宿主调试端口')); }
// 独立应用的面板与 daemon 同进程分离运行：用单调递增修订号通知面板刷新账号卡片。
let accountsUpdateRevision = 0;
function notifyAccountsUpdated() {
  accountsUpdateRevision += 1;
  return Promise.resolve();
}
function reloadIdeWorkbenchWindows() { return 0; }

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

async function rasterizeAvatarSvg() { throw new Error('独立应用模式不支持通过客户端页面渲染图标'); }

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

async function reloadWorkBuddyPage() { return true; }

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
function windowsWorkBuddyQueryCommand() {
  const names = [...PROFILE_BINARY_NAMES].map((name) => `"${name}"`).join(',');
  const helper = path.join(__dirname, 'windows-process-boundary.ps1');
  return buildNativeProcessQuery(helper,
    `$names=@(${names}); Get-CimInstance Win32_Process -Filter (($names | ForEach-Object { "Name='$_'" }) -join ' OR ') -ErrorAction Stop | Where-Object { $names -contains $_.Name }`);
}
function normalizeWindowsWorkBuddyProcessResult(result) {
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
function enumerateWindowsWorkBuddyProcesses() {
  const result = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', windowsWorkBuddyQueryCommand()], {
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  return normalizeWindowsWorkBuddyProcessResult(result);
}
/** 异步枚举：退出/重启客户端时不能同步等 PowerShell（每次 2-6 秒，会把整个 daemon 的事件循环
 *  卡住，面板轮询与页面刷新全部停摆）。语义与同步版一致：超时或失败按不完整结果返回。 */
function enumerateWindowsWorkBuddyProcessesAsync() {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child = null;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(normalizeWindowsWorkBuddyProcessResult(result));
    };
    timer = setTimeout(() => {
      try { if (child) child.kill(); } catch (_) {}
      finish({ stdout, stderr, status: null, error: new Error('CIM process query timed out') });
    }, 10000);
    if (timer.unref) timer.unref();
    try {
      child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', windowsWorkBuddyQueryCommand()], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ stdout: '', stderr: '', status: null, error });
      return;
    }
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ stdout, stderr, status: null, error }));
    child.on('exit', (code) => finish({ stdout, stderr, status: code, error: null }));
  });
}

function queryWindowsWorkBuddyProcesses() {
  return enumerationProcessList(enumerateWindowsWorkBuddyProcesses());
}

// 官方安装包的 workbuddy-target.json 只是位置记录。客户端自更新、换盘重装或从旧版本
// 留下的记录会让它与实际运行的安装不再一致；此时把记录改写成实际入口，避免切换账号、
// 重新登录、检查更新永久停在「正从另一安装目录运行」。写失败不影响本次会话：本次仍按
// 实际安装执行，下次启动会重新解析。
function healWorkBuddyTarget(binary, configuredTarget, options = {}) {
  const entry = String(binary || '').trim();
  if (!entry) return false;
  const runningBinary = options && typeof options === 'object' ? options.runningBinary : '';
  try {
    const healed = buildOfficialTargetFromBinary({
      binary: entry,
      profileId: PROFILE.id,
      // 版本由实际安装目录与 install-manifest.json 解析，不能沿用旧记录或启动桩版本；
      // 多个版本目录并存时优先认运行中的可执行文件所在版本。
      version: '',
      platform: 'win32',
      runningBinary,
    });
    if (configuredTarget && configuredTarget.cdp) healed.cdp = configuredTarget.cdp;
    writeWorkBuddyTarget({ dataDir: DATA_DIR, profileId: PROFILE.id, target: healed, platform: 'win32' });
    log('[target] 已把客户端路径更新为实际安装: ' + entry);
    return true;
  } catch (error) {
    // 便携版没有安装根启动桩时会走到这里：本次继续用运行中的实体进程，不改记录。
    log('[target] 更新客户端路径失败 本次按实际安装继续: ' + (error && error.message || error));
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
  const configuredTarget = readWorkBuddyTarget({ dataDir: DATA_DIR, profileId: PROFILE.id, runningBinary: runningBin });
  const recordedBin = tryFile(configuredTarget.binary);
  // 旧版本可能已经把另一产品的安装写进记录。它不是本产品的客户端位置，不能用来
  // 选择入口；按「记录缺失」继续解析，选中本产品安装后再把记录改回来。
  const recordIsForeign = !!recordedBin && foreignInstall(recordedBin);
  const configuredBin = recordIsForeign ? null : recordedBin;
  if (recordIsForeign) log('[target] 记录的客户端路径属于另一产品的安装 已忽略: ' + recordedBin);
  // 1) 显式指定；若当前 profile 已运行，必须与运行路径完全一致。
  const envCandidate = tryFile(process.env.WBSWITCH_WORKBUDDY_BIN);
  const envBin = envCandidate && !foreignInstall(envCandidate) ? envCandidate : null;
  if (process.env.WBSWITCH_WORKBUDDY_BIN && !envBin) {
    throw new Error('WBSWITCH_WORKBUDDY_BIN 不是可验证的当前 profile 主程序 登录信息未修改');
  }
  if (envBin) {
    // 官方安装版的启动桩与 versions/<版本>/ 实体进程属于同一次安装，
    // 这里按“同一安装”比较，不能要求可执行文件目录完全相等。
    if (runningBin && !sameWindowsInstall(runningBin, envBin)) {
      throw new Error('检测到当前 profile 正从另一安装目录运行 登录信息未修改');
    }
    return (wbBinaryCache = envBin);
  }
  // 记录被旧版本写成了另一产品的目录时，选到本产品的安装后必须把记录改回去，
  // 否则每次启动都要重新判定，面板上的客户端路径也一直是错的。
  const healForeignRecord = (binary) => {
    if (!recordIsForeign || !binary) return binary;
    const entry = officialInstallEntry(binary, PROFILE.binaryNames) || binary;
    log('[target] 记录的客户端路径属于另一产品安装 已改写为本产品安装: ' + entry);
    healWorkBuddyTarget(entry, configuredTarget, { runningBinary: binary });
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
      log('[target] 记录的客户端路径与运行中的安装不一致 已改用实际安装: recorded=' +
        ((configuredTarget && configuredTarget.binary) || 'missing') + ' entry=' + entry);
      healWorkBuddyTarget(entry, configuredTarget, { runningBinary: selection.binary || runningBin });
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
  for (const candidate of PROFILE.appPaths || []) addCandidate(candidate);
  const knownExecutableNames = Array.from(new Set(Object.values(PROFILES)
    .flatMap((profile) => profile.binaryNames || [])));
  const psQuotedNames = knownExecutableNames.map((name) => "'" + String(name).replace(/'/g, "''") + "'").join(',');
  const appPathKeys = knownExecutableNames.flatMap((name) => [
    `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
    `HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
  ]).map((key) => "'" + key.replace(/'/g, "''") + "'").join(',');
  const appPaths = psCmd("$k=@(" + appPathKeys + "); Get-ItemProperty $k -ErrorAction SilentlyContinue | ForEach-Object { if ($_.'(default)') { $_.'(default)' } elseif ($_.Path) { $_.Path } }");
  for (const candidate of appPaths.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) addCandidate(candidate);
  const registry = psCmd("$k=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); Get-ItemProperty $k -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object { if($_.DisplayIcon){ ($_.DisplayIcon -replace ',.*$','').Trim() } elseif($_.InstallLocation){ foreach($n in @(" + psQuotedNames + ")){ Join-Path $_.InstallLocation $n } } }");
  for (const candidate of registry.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) addCandidate(candidate);
  // 4) 常见路径兜底（含探测机实际安装位）
  const cands = [
    PROFILE.appPath,
    ...Object.values(PROFILES).flatMap((profile) => profile.appPaths || []),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy AI', 'WorkBuddyAI.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy CN', 'CodeBuddy CN.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy CN', 'CodeBuddy.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy AI', 'WorkBuddyAI.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env.ProgramFiles || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
    path.join(process.env.ProgramFiles || '', 'CodeBuddy CN', 'CodeBuddy CN.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy', 'WorkBuddy.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy Code CN', 'WorkBuddy Code CN.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'WorkBuddy Code', 'WorkBuddy Code.exe'),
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
    for (const name of PROFILE_BINARY_NAMES) {
      cands.push(path.join(process.env.WBSWITCH_WORKBUDDY_DIR, name));
    }
  }
  for (const candidate of cands) addCandidate(candidate);
  const scanRoots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddy'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'WorkBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'CodeBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'CodeBuddy'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'CodeBuddy CN'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'CodeBuddy CN'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy Code CN'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddy Code CN'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'WorkBuddy Code CN'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy Code'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddy Code'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'WorkBuddy Code'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddyAI'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkBuddy AI'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddyAI'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'WorkBuddy AI'),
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
    log('检测到多个 dormant WorkBuddy 安装目录 按发现优先级选择: ' + selected);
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

// Windows 的 WorkBuddy 可能记住“最小化到托盘”状态；重启后在后台等待并恢复主窗口，避免只看到托盘图标。
// 只启动一次 PowerShell：脚本内部轮询等待窗口出现，不能每 1 秒重新编译一次 Add-Type。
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
    '  public static bool Restore(uint targetPid) {',
    '    bool restored = false;',
    '    EnumWindows((hWnd, lParam) => { uint owner; GetWindowThreadProcessId(hWnd, out owner);',
    '      if (owner == targetPid) { ShowWindowAsync(hWnd, 9); SetForegroundWindow(hWnd); restored = true; return false; }',
    '      return true; }, IntPtr.Zero);',
    '    return restored;',
    '  }',
    '}',
  ].join('\n');
  const targetPid = Number(pid);
  const command = `Add-Type -TypeDefinition @'\n${source}\n'@; $deadline=(Get-Date).AddSeconds(12); while((Get-Date) -lt $deadline){ if(-not (Get-Process -Id ${targetPid} -ErrorAction SilentlyContinue)){ exit 2 }; if([WorkDaddyWindowBridge]::Restore(${targetPid})){ exit 0 }; Start-Sleep -Milliseconds 300 }; exit 1`;
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  const result = await runCommand('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { timeoutMs: 18000 });
  if (result.error || result.code !== 0) {
    log('[relaunch] 恢复 WorkBuddy 窗口失败: ' + (result.error ? result.error.message : 'powershell exit ' + result.code));
    return false;
  }
  log('[relaunch] 已恢复并置前 WorkBuddy 窗口');
  return true;
}

function verifiedWindowsWorkBuddyProcesses(binary) {
  if (!binary) throw new Error('未找到客户端可执行文件 无法验证运行中的进程');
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
    throw new Error('存在当前 profile 进程 但没有进程属于已验证安装目录 登录信息未修改');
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
    throw new Error(`结束前无法再次验证客户端 PID=${original.ProcessId}`);
  }
  return assertSameProcessIdentity(original, current);
}

async function verifiedWindowsWorkBuddyProcessesAsync(binary) {
  if (!binary) throw new Error('未找到客户端可执行文件 无法验证运行中的进程');
  const enumeration = await enumerateWindowsWorkBuddyProcessesAsync();
  assertProcessEnumerationComplete(enumeration);
  const verified = filterVerifiedWindowsProcesses(
    binary, enumeration.processes, fs.realpathSync.native, PROFILE_BINARY_NAMES
  );
  if (enumeration.processes.length !== verified.length) {
    throw new Error('存在当前 profile 进程 但没有进程属于已验证安装目录 登录信息未修改');
  }
  return attachProcessEnumerationMetadata(verified, {
    processes: verified,
    skipped: enumeration.skipped,
    errors: enumeration.errors,
    complete: enumeration.complete,
  });
}

async function revalidateWindowsWorkBuddyProcessAsync(original, binary, options = {}) {
  const current = (await verifiedWindowsWorkBuddyProcessesAsync(binary))
    .find((process) => process.ProcessId === original.ProcessId);
  if (!current) {
    if (options.tolerateMissing) return null;
    throw new Error(`结束前无法再次验证客户端 PID=${original.ProcessId}`);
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

async function workBuddyRunningAsync(binary = null) {
  try {
    if (IS_WIN) return (await verifiedWindowsWorkBuddyProcessesAsync(binary || resolveWorkBuddyBinary())).length > 0;
    return workBuddyRunning(binary);
  } catch (error) {
    if (IS_WIN) throw error;
    return true;
  }
}

/** 进程是否仍存活（仅用于刚由已验证进程列表拿到的 PID 复验退出；不依赖 PowerShell 枚举）。 */
function pidAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try { process.kill(value, 0); return true; } catch (error) { return !!(error && error.code === 'EPERM'); }
}

async function waitForWorkBuddyExit(timeoutMs = 10000, binary = null, knownPids = null) {
  const pids = Array.isArray(knownPids) ? knownPids.filter(Boolean) : [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.length ? !pids.some(pidAlive) : !(await workBuddyRunningAsync(binary))) return true;
    await sleep(150);
  }
  return pids.length ? !pids.some(pidAlive) : !(await workBuddyRunningAsync(binary));
}

/** 退出 WorkBuddy，并确认进程已经消失；失败时拒绝继续登录切换。 */
async function quitWorkBuddyInternal() {
  if (IS_WIN) {
    const binary = resolveWorkBuddyBinary();
    if (!binary) throw new Error('未找到客户端可执行文件 无法安全退出 登录信息未修改');
    let processes = await verifiedWindowsWorkBuddyProcessesAsync(binary);
    if (!processes.length) return true;

    // 已通过一次枚举确认过进程身份（可执行路径 启动参数 归属目录），同一批进程不再逐个
    // 重新枚举 PowerShell：每次枚举 2-6 秒 会产生几十秒的空窗（旧客户端还开着 用户能在里面
    // 登录 随后又被重启杀掉）。这里并行普通退出，未必退掉的留给强制退出。
    const pids = processes.map((process) => process.ProcessId);
    await Promise.all(processes.map((process) => runCommand('taskkill', ['/PID', String(process.ProcessId)], { timeoutMs: 2000 })
      .then((result) => {
        // Console-less Electron children commonly reject the graceful pass.
        // Continue so the verified survivor set can enter the force pass.
        if (result.error || result.code !== 0) {
          log(`[relaunch] taskkill 普通退出未结束 PID=${process.ProcessId} 将复验后强制退出`);
        }
      })));
    if (await waitForWorkBuddyExit(700, binary, pids)) return true;

    let survivors = processes.filter((process) => pidAlive(process.ProcessId));
    // 强制退出前再枚举一次确认身份：优雅退出期间 PID 可能被系统复用，只按旧 PID 发 /F
    // 会杀掉无关进程。整批只查一次，不再像原来那样逐个同步枚举。
    if (survivors.length) {
      const alive = await verifiedWindowsWorkBuddyProcessesAsync(binary);
      const aliveIds = new Set(alive.map((process) => process.ProcessId));
      survivors = survivors.filter((process) => aliveIds.has(process.ProcessId));
    }
    const forceResults = await Promise.all(survivors.map((process) => runCommand('taskkill', ['/F', '/PID', String(process.ProcessId)], { timeoutMs: 4000 })
      .then((result) => ({ process, result }))));
    for (const { process, result } of forceResults) {
      if (result.error || result.code !== 0) {
        if (!pidAlive(process.ProcessId)) continue;
        const current = await revalidateWindowsWorkBuddyProcessAsync(process, binary, { tolerateMissing: true });
        if (!current) continue;
        throw result.error || new Error(`taskkill 无法强制结束已验证进程 PID=${process.ProcessId}`);
      }
    }
    if (await waitForWorkBuddyExit(2500, binary, pids)) return true;

    throw new Error('无法以普通用户权限安全退出客户端 请手动关闭该程序 若它以管理员身份运行 请先退出后再重试 登录信息未修改');
  }

  if (!(await workBuddyRunningAsync())) return true;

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
    throw new Error('无法确认客户端已退出');
  }

  // 先尝试正常退出（给 Electron 一次处理机会），再强制 kill 并验证。
  await runCommand('osascript', ['-e', `tell application "${WORKBUDDY_APP_NAME}" to quit`]);
  if (await waitForWorkBuddyExit(2500)) return true;
  await runCommand('pkill', ['-f', WORKBUDDY_APP]);
  if (await waitForWorkBuddyExit(2500)) return true;
  await runCommand('pkill', ['-9', '-f', WORKBUDDY_APP]);
  if (await waitForWorkBuddyExit(3000)) return true;
  throw new Error('无法确认客户端已退出');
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

/** 探测 WorkDaddy.app 位置（macOS 专用：退出登录后打开它，由其 launcher 重启 WorkBuddy） */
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
      log(`[logout] 启动器不可用 回退直接启动应用: ${launcher}`);
    }
  }
  const bin = resolveWorkBuddyBinary();
  return bin ? { command: bin, viaLauncher: false } : null;
}

/** 重新启动 WorkBuddy：macOS 优先走 WorkDaddy.app launcher；Windows 直接带 CDP 参数重启 exe */
/** 重新启动客户端进程（不再附加任何远程调试端口参数） */
function relaunchWorkBuddy() {
  return (async () => {
    if (IS_WIN || IS_LINUX) {
      let command = '';
      let viaLauncher = false;
      if (IS_LINUX) {
        const target = resolveLinuxLaunchTarget();
        if (!target) throw new Error('未找到客户端可执行文件 可用环境变量 WBSWITCH_WORKBUDDY_BIN 指定');
        command = target.command;
        viaLauncher = target.viaLauncher;
      } else {
        command = resolveWorkBuddyBinary();
        if (!command) throw new Error('未找到 WorkBuddy 可执行文件 WorkBuddy.exe 可用环境变量 WBSWITCH_WORKBUDDY_BIN 指定');
      }
      log(`[logout] 重启客户端: ${command}${viaLauncher ? ' [via launcher]' : ''}`);
      if (IS_WIN) await runPendingClientTempCleanup(DATA_DIR, PROFILE, {
        isStopped: async () => (await verifiedWindowsWorkBuddyProcessesAsync(command)).length === 0,
      });
      const childEnv = getWorkBuddyLaunchEnv(PROFILE, DATA_DIR, process.platform, process.env);
      if (viaLauncher) {
        // 关键：启动器要用它自己环境的 $HOME 反推真实家目录，必须还原真实 HOME
        const launcherHome = resolveLauncherHome(command);
        if (launcherHome) childEnv.HOME = launcherHome;
      }
      const args = [...(PROFILE.nativeDebugPort ? [`--inspect=127.0.0.1:${PROFILE.nativeDebugPort}`] : [])];
      args.push(...getClientLaunchArgs(DATA_DIR, PROFILE.id, process.platform));
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env: childEnv,
      });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      if (!IS_WIN) return;
      // 窗口恢复放到后台：/api/logout 在客户端进程成功拉起后即可返回，面板随即进入
      // 「等待登录」；原实现串行 sleep 5 秒并重复启动 PowerShell 编译 Add-Type，
      // 会把用户挡在「正在重启客户端」状态。这里只安排一次后台恢复，由单一 PowerShell
      // 进程内部轮询等待窗口出现。
      const restoreTimer = setTimeout(() => {
        restoreWorkBuddyWindow(child.pid).catch((error) => {
          log('[relaunch] 恢复 WorkBuddy 窗口失败: ' + ((error && error.message) || error));
        });
      }, 600);
      if (restoreTimer && typeof restoreTimer.unref === 'function') restoreTimer.unref();
      return;
    }
    const workDaddy = findWorkDaddyApp();
    if (workDaddy) {
      log(`[logout] 正在打开 WorkDaddy (${workDaddy}) 由其 launcher 重启 WorkBuddy`);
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
    log('[logout] 未找到 WorkDaddy.app 直接重新启动 WorkBuddy');
    const child = spawn(WORKBUDDY_BINARY, [...(PROFILE.nativeDebugPort ? [`--inspect=127.0.0.1:${PROFILE.nativeDebugPort}`] : [])], {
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

