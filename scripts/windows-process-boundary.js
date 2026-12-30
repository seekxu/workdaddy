'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// 产品显示名的唯一来源是 profiles.js 的 PROFILES[id].appName。这里只解析名字，
// 不抄任何品牌字符串：显式 profileId → WBSWITCH_PROFILE → workbuddy-cn。
function currentAppName(profileId) {
  return require('./profiles.js').currentAppName(profileId);
}

// Electron 版的真实进程是同目录的 <产品>-app.exe（WorkBuddy.exe 只是启动桩，
// 不持有窗口也不响应 CDP）。这份家族名单决定“哪些可执行文件允许进入退出/重启/
// 切号等破坏性路径”，必须覆盖 profiles.js binaryNames 里的全部实体进程名。
// 漏掉 -app 变体时 filterVerifiedWindowsProcesses 会抛
// "Expected executable is not a WorkBuddy-family binary"，而 safeClientRunning()
// 会把它吞成 null，于是「一键恢复」只能回 409「无法确认客户端进程状态」。
const ALLOWED_WORKBUDDY_PROCESS_NAMES = new Set([
  'workbuddy.exe',
  'workbuddy-app.exe',
  'workbuddyai.exe',
  'workbuddyai-app.exe',
  'codebuddy.exe',
  'codebuddy cn.exe',
  // 官方 5.1.0 更名 WorkBuddy Code 后全新安装使用的新主程序名。
  'workbuddy code cn.exe',
  'workbuddy code.exe',
]);

function detectWindowsPrivilege(run = spawnSync) {
  const command = "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
  let result;
  try {
    result = run('powershell', ['-NoProfile', '-Command', command], {
      encoding: 'utf8', windowsHide: true, timeout: 8000,
    });
  } catch (error) {
    throw new Error(`无法确认 Windows 进程权限: ${error.message}`);
  }
  if (!result || result.error) {
    throw (result && result.error) || new Error('无法确认 Windows 进程权限');
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || '').trim();
    throw new Error(`无法确认 Windows 进程权限${detail ? ': ' + detail : ''}`);
  }
  const value = String(result.stdout || '').trim().toLowerCase();
  if (value === 'false') return 'standard';
  if (value === 'true') return 'elevated';
  throw new Error('无法确认 Windows 进程是否为普通用户权限');
}

// Native children inherit the real Windows token. Ask the installed helper to
// verify it (including saved consent for elevated sessions), never an env flag.
// 原生启动器文件名跟随产品（WorkDaddyLauncher.exe / CodeDaddyCNLauncher.exe …）；
// 写死旧名会让 CodeDaddy 包启动时直接报「无法验证 Windows 启动权限」。
function nativeLauncherFileName(profile) {
  // 延迟 require：本模块被 daemon / 安装器脚本共用，保持加载期无额外依赖。
  let base = '';
  try {
    base = require('./profiles.js').productFileBaseFor(profile) || '';
  } catch (_) { /* 老安装包可能没有 profiles.js，退回旧名 */ }
  return base ? `${base}Launcher.exe` : 'WorkDaddyLauncher.exe';
}

function readStagedProfileId(appDir) {
  try {
    return fs.readFileSync(path.join(appDir, 'scripts', 'profile-id.txt'), 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function resolveNativeLauncher(appDir, profile) {
  const preferred = nativeLauncherFileName(profile);
  // 旧包没有按产品改名的启动器，允许回退到 WorkDaddyLauncher.exe。
  const candidates = [preferred];
  if (preferred !== 'WorkDaddyLauncher.exe') candidates.push('WorkDaddyLauncher.exe');
  // 便携版常被解压到同一个目录，那里可能同时存在另一个产品的启动器。
  // 用 scripts/profile-id.txt 确认目录归属：不属于当前 profile 就不许回退，
  // 否则 CodeDaddy 会执行 WorkDaddy 的启动器，--launch-context 回来的是别人的身份。
  const stagedProfile = readStagedProfileId(appDir);
  for (const name of candidates) {
    const candidate = path.join(appDir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
    } catch (_) { continue; }
    if (name !== preferred && stagedProfile && stagedProfile !== profile) continue;
    return candidate;
  }
  // 都不存在时返回首选名，让 spawn 的错误信息指向正确的产品文件。
  return path.join(appDir, preferred);
}

function detectNativeWindowsPrivilege(appDir, profile, run = spawnSync) {
  const result = run(resolveNativeLauncher(appDir, profile), [
    '--launch-context', '--profile', profile, '--app-dir', appDir,
  ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (!result || result.error || result.status !== 0) {
    throw new Error(
      `无法验证 Windows 启动权限或兼容安装授权（${path.basename(resolveNativeLauncher(appDir, profile))}）；` +
      '请重新解压完整的安装包后重试'
    );
  }
  let context;
  try { context = JSON.parse(result.stdout); } catch (_) {
    throw new Error('Windows 启动权限检测返回无效数据');
  }
  if (!context || context.profile !== profile ||
      !['standard', 'elevated'].includes(context.privilege)) {
    throw new Error('Windows 启动权限或客户端身份不匹配');
  }
  return context.privilege;
}

function assertStandardWindowsPrivilege(run = spawnSync, profileId) {
  const privilege = detectWindowsPrivilege(run);
  if (privilege !== 'standard') throw new Error('拒绝以管理员或 elevated 权限运行 ' + currentAppName(profileId));
  return privilege;
}

function validateProcessRecord(row, options = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error('CIM process query returned an invalid process record');
  }
  const pid = row.ProcessId;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('CIM process record has an invalid PID');
  const name = typeof row.Name === 'string' ? row.Name.trim() : '';
  if (!name) throw new Error(`CIM process record ${pid} has no Name`);
  const executable = typeof row.ExecutablePath === 'string' ? row.ExecutablePath.trim() : '';
  if (!executable || !path.win32.isAbsolute(executable)) {
    throw new Error(`CIM process record ${pid} has no absolute executable path`);
  }
  if (options.requireCommandLine && (typeof row.CommandLine !== 'string' || !row.CommandLine.trim())) {
    throw new Error(`CIM process record ${pid} has no command line`);
  }
  let nativeArguments;
  if (options.requireNativeArguments) {
    if (row.ArgumentsSource !== 'CommandLineToArgvW' || !Array.isArray(row.Arguments) || !row.Arguments.length) {
      throw new Error(`CIM process record ${pid} has no trusted native Arguments`);
    }
    if (row.Arguments.some((argument) => typeof argument !== 'string' || argument.includes('\0'))) {
      throw new Error(`CIM process record ${pid} has invalid native Arguments`);
    }
    nativeArguments = [...row.Arguments];
  }
  const owner = typeof row.Owner === 'string' ? row.Owner.trim() : '';
  if (options.requireCurrentOwner) {
    if (!owner) throw new Error(`CIM process record ${pid} has no owner`);
    if (row.OwnerIsCurrent !== true) {
      throw new Error(`CIM process record ${pid} is not owned by the current user`);
    }
  }
  return {
    ...row,
    ProcessId: pid,
    Name: name,
    ExecutablePath: executable,
    ...(owner ? { Owner: owner } : {}),
    ...(nativeArguments ? { Arguments: nativeArguments } : {}),
  };
}

// 进程枚举结果必须携带完整性元信息：只有确认进程不存在才允许得到完整空列表；
// 任何无法读取/验证的匹配行都要计入 skipped/errors 并标记 complete=false，
// 不能被静默丢弃后误判为“没有进程在运行”。
const PROCESS_ENUMERATION_METADATA = new WeakMap();
const INCOMPLETE_PROCESS_ENUMERATION_MESSAGE = '无法确认客户端进程状态，已中止操作以保护数据';

function normalizeEnumerationError(error) {
  if (typeof error === 'string') return { code: 'invalid-process-record', message: error };
  if (error && typeof error === 'object') {
    return {
      code: String(error.code || 'invalid-process-record'),
      message: String(error.message || error.code || '进程记录无法验证'),
      ...(Number.isSafeInteger(error.pid) && error.pid > 0 ? { pid: error.pid } : {}),
      ...(typeof error.name === 'string' && error.name.trim() ? { name: error.name.trim() } : {}),
    };
  }
  return { code: 'invalid-process-record', message: String(error) };
}

function createProcessEnumeration(input = {}) {
  const source = Array.isArray(input.processes) ? input.processes.slice() : [];
  const errors = Array.isArray(input.errors) ? input.errors.map(normalizeEnumerationError) : [];
  const reportedSkipped = Number.isSafeInteger(input.skipped) && input.skipped > 0 ? input.skipped : 0;
  const skipped = Math.max(reportedSkipped, errors.length);
  const complete = input.complete === true && skipped === 0 && errors.length === 0;
  const enumeration = { processes: source, skipped, errors, complete };
  PROCESS_ENUMERATION_METADATA.set(source, enumeration);
  return enumeration;
}

// 元信息挂在数组实例上（非 JSON 字段），二次 filter() 会生成新数组并丢失它；
// 调用方必须使用下面的 filter 辅助函数，而不是直接调用 Array.prototype.filter。
function attachProcessEnumerationMetadata(list, enumeration) {
  if (!Array.isArray(list)) return list;
  const metadata = enumeration && typeof enumeration === 'object'
    ? createProcessEnumeration(enumeration)
    : createProcessEnumeration({ processes: list });
  PROCESS_ENUMERATION_METADATA.set(list, metadata);
  return list;
}

function processEnumerationFromList(list) {
  if (Array.isArray(list) && PROCESS_ENUMERATION_METADATA.has(list)) {
    return PROCESS_ENUMERATION_METADATA.get(list);
  }
  return createProcessEnumeration({ processes: Array.isArray(list) ? list : [] });
}

function enumerationProcessList(enumeration) {
  return createProcessEnumeration(enumeration).processes;
}

function filterProcessEnumeration(enumerationOrList, predicate) {
  if (typeof predicate !== 'function') throw new Error('process enumeration filter requires a predicate');
  const source = Array.isArray(enumerationOrList)
    ? processEnumerationFromList(enumerationOrList)
    : createProcessEnumeration(enumerationOrList);
  const filtered = source.processes.filter((process, index) => predicate(process, index, source.processes));
  return createProcessEnumeration({
    processes: filtered,
    skipped: source.skipped,
    errors: source.errors,
    complete: source.complete,
  });
}

function filterProcessList(list, predicate) {
  return enumerationProcessList(filterProcessEnumeration(list, predicate));
}

function processEnumerationError(enumeration, message = INCOMPLETE_PROCESS_ENUMERATION_MESSAGE) {
  const metadata = Array.isArray(enumeration)
    ? processEnumerationFromList(enumeration)
    : createProcessEnumeration(enumeration);
  const detail = metadata.errors.map((item) => item.message).filter(Boolean).join('; ');
  const error = new Error(message + (detail ? `（${detail}）` : ''));
  error.code = 'INCOMPLETE_PROCESS_ENUMERATION';
  error.enumeration = metadata;
  return error;
}

// 破坏性操作（退出、重启、替换文件、清理）必须调用本函数；枚举不完整时失败关闭。
function assertProcessEnumerationComplete(enumeration, message) {
  const metadata = Array.isArray(enumeration)
    ? processEnumerationFromList(enumeration)
    : createProcessEnumeration(enumeration);
  if (metadata.complete !== true) throw processEnumerationError(metadata, message);
  return metadata;
}

// 只读诊断只能区分 unknown / running / not-running，未知状态绝不能显示成“未运行”。
function describeProcessEnumerationState(enumeration) {
  const metadata = Array.isArray(enumeration)
    ? processEnumerationFromList(enumeration)
    : createProcessEnumeration(enumeration);
  if (metadata.complete !== true) return 'unknown';
  return metadata.processes.length ? 'running' : 'not-running';
}

function cimProcessRecordError(row, error) {
  const pid = row && Number.isSafeInteger(row.ProcessId) && row.ProcessId > 0 ? row.ProcessId : null;
  const name = row && typeof row.Name === 'string' && row.Name.trim() ? row.Name.trim() : '';
  return {
    code: 'unreadable-process',
    message: error && error.message ? error.message : '进程记录无法验证',
    ...(pid ? { pid } : {}),
    ...(name ? { name } : {}),
  };
}

// CIM/WMI 的 ObjectNotFound 在中文 Windows 上只有「找不到」四个字，既没有 HRESULT
// 也没有 not found。进程在枚举途中退出时 GetOwner 回的就是这句，必须认成「已消失」，
// 否则退出客户端、恢复共享池备份会被判成「进程状态无法确认」而永久失败关闭。
// 只看整句结尾：Resolve-Path 的「找不到路径 '…'。」是另一类错误，仍要按失败处理。
function isCimObjectMissingText(message) {
  const text = String(message || '').trim();
  if (!text) return false;
  if (/(0x80041002|ObjectNotFound|not found)/i.test(text)) return true;
  return /(?:^|[\s:：])(找不到|未找到)$/.test(text);
}

function parseCimProcessResultDetailed(result, options = {}) {
  const failed = (code, message) => createProcessEnumeration({
    processes: [], skipped: 0, errors: [{ code, message }], complete: false,
  });
  if (!result || result.error) {
    return failed('query-failed', (result && result.error && result.error.message) ||
      'CIM process query did not return a result');
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || '').trim();
    if (options.allowTransientNotFound && isCimObjectMissingText(detail)) {
      // 明确确认对象不存在：这是完整的空结果，而不是读取失败。
      return createProcessEnumeration({ processes: [], skipped: 0, errors: [], complete: true });
    }
    return failed('query-failed', `CIM process query exited with status ${result.status}${detail ? ': ' + detail : ''}`);
  }
  const output = String(result.stdout || '').trim();
  if (!output) return createProcessEnumeration({ processes: [], skipped: 0, errors: [], complete: true });
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    return failed('invalid-json', `CIM process query returned invalid JSON: ${error.message}`);
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const processes = [];
  const errors = [];
  for (const row of rows) {
    // PowerShell 侧对不可读行输出错误标记，而不是让整个查询失败或丢弃该行。
    if (row && typeof row === 'object' && row.WorkDaddyProcessError) {
      const detail = row.WorkDaddyProcessError;
      const pid = Number.isSafeInteger(detail.ProcessId) && detail.ProcessId > 0 ? detail.ProcessId : null;
      const name = typeof detail.Name === 'string' && detail.Name.trim() ? detail.Name.trim() : '';
      const message = String(detail.Message || '进程记录无法验证');
      // 进程在枚举途中退出时 GetOwner 只会回「找不到」。旧版 helper 不认识中文
      // not found，会把它当成「无法验证的行」，让退出客户端和恢复备份永久失败关闭。
      // 这里只放过「对象已不存在」这一种文本，其余不可读行仍然失败关闭。
      if (options.allowTransientNotFound && isCimObjectMissingText(message)) continue;
      errors.push({
        code: String(detail.Code || 'unreadable-process'),
        message,
        ...(pid ? { pid } : {}),
        ...(name ? { name } : {}),
      });
      continue;
    }
    try {
      processes.push(validateProcessRecord(row, options));
    } catch (error) {
      errors.push(cimProcessRecordError(row, error));
    }
  }
  return createProcessEnumeration({
    processes,
    skipped: errors.length,
    errors,
    complete: errors.length === 0,
  });
}

// 兼容旧调用方：枚举不完整时仍然抛错（失败关闭），完整时返回带元信息的数组。
function parseCimProcessResult(result, options = {}) {
  const enumeration = parseCimProcessResultDetailed(result, options);
  if (enumeration.complete !== true) throw processEnumerationError(enumeration);
  return enumerationProcessList(enumeration);
}

function resolveWindowsExecutable(value, realpath = fs.realpathSync.native) {
  const candidate = String(value || '').trim();
  if (!candidate || !path.win32.isAbsolute(candidate)) {
    throw new Error('Windows executable path must be absolute');
  }
  const resolved = String(realpath(candidate) || '').trim();
  if (!resolved || !path.win32.isAbsolute(resolved)) {
    throw new Error('Windows executable path could not be resolved');
  }
  return path.win32.normalize(resolved);
}

function sameWindowsPath(a, b) {
  return path.win32.normalize(String(a)).replace(/[\\/]+$/, '').toLowerCase() ===
    path.win32.normalize(String(b)).replace(/[\\/]+$/, '').toLowerCase();
}

// 官方安装版的进程布局：启动桩 WorkBuddy.exe 在安装根，真正持有窗口与 CDP 的
// WorkBuddy-app.exe 在 <安装根>\versions\<版本>\ 下。两者属于「同一次安装」，
// 但不能用 sameWindowsPath 判等——那是严格等值比较，另有数据目录/脚本路径等用途。
// 这里只放宽“同一安装”的判断：两个目录相等，或一方是另一方的子目录。
// 必须按目录分隔符判断前缀，WorkBuddy 与 WorkBuddyX 这类同名前缀不算同一次安装。
function sameWindowsInstallPath(dirA, dirB) {
  const left = path.win32.normalize(String(dirA)).replace(/[\\/]+$/, '').toLowerCase();
  const right = path.win32.normalize(String(dirB)).replace(/[\\/]+$/, '').toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  return left.startsWith(right + '\\') || right.startsWith(left + '\\');
}

function sameWindowsInstall(binaryA, binaryB) {
  return sameWindowsInstallPath(
    path.win32.dirname(path.win32.normalize(String(binaryA))),
    path.win32.dirname(path.win32.normalize(String(binaryB)))
  );
}

// 官方安装包（clientType=official）在 workbuddy-target.json 里记录的只是「客户端装在
// 哪里」，不承担数据目录边界：客户端自更新、换盘重装、或从旧版本留下来的记录都会让
// 这条路径与实际运行的安装不再相关。这时只能按实际运行的那一次安装继续——否则切换
// 账号、重新登录、检查更新会永久停在「正从另一安装目录运行」，用户没有任何出路。
// 企业版/自定义目标不能这样放宽：它的 dataRoot/authFile 指向另一套登录数据，认错目录
// 会把别人的登录文件写坏，必须失败关闭。
function selectProfileBinary(options = {}) {
  const runningBinary = String(options.runningBinary || '');
  const configuredBinary = String(options.configuredBinary || '');
  const official = options.configuredClientType === 'official';
  const recorded = options.configuredRecorded === true;
  // 记录存在但路径已不可验证：客户端换盘重装后旧路径被删是常态，位置记录不能
  // 因此堵死账号操作；仍按数据边界处理的自定义目标必须继续失败关闭。
  if (recorded && !configuredBinary) {
    if (official && runningBinary) return { binary: runningBinary, source: 'running-install', stale: true };
    throw new Error('workbuddy-target.json 指定的路径不是可验证的当前 profile 主程序；登录信息未修改');
  }
  if (!configuredBinary) {
    return { binary: runningBinary, source: runningBinary ? 'running-install' : '', stale: false };
  }
  if (!runningBinary) return { binary: configuredBinary, source: 'configured-install', stale: false };
  if (sameWindowsInstall(runningBinary, configuredBinary)) {
    // 同一次安装：继续用记录值，它通常指向安装根的启动桩，重启与更新都靠它。
    return { binary: configuredBinary, source: 'configured-install', stale: false };
  }
  if (official) return { binary: runningBinary, source: 'running-install', stale: true };
  throw new Error('检测到当前 profile 正从另一安装目录运行，登录信息未修改');
}

// 官方安装版的目录布局：启动桩在安装根，实体进程在 <安装根>\versions\<版本>\ 下。
// 入口解析与产品归属判定必须共用同一套根目录推导，避免两处对 versions 层级各认一遍。
// 返回值按「安装根优先」排列：版本目录只在安装根里找不到启动桩时才有意义。
function installRootsOf(binary) {
  const target = String(binary || '').trim();
  if (!target) return [];
  const pathApi = path.win32;
  const dir = pathApi.dirname(pathApi.normalize(target));
  const parent = pathApi.dirname(dir);
  return pathApi.basename(parent).toLowerCase() === 'versions' ? [pathApi.dirname(parent), dir] : [dir];
}

// 官方安装版把启动桩放在安装根、实体进程放在 <安装根>\versions\<版本>\ 下。
// 重新拉起客户端必须用安装根的启动桩：它负责版本选择与后续更新，直接拿版本目录里的
// 实体进程当入口会让更新链路失配。找不到启动桩时退回运行中的那一份。
function officialInstallEntry(binary, processNames = [], exists = fs.existsSync) {
  const target = String(binary || '').trim();
  if (!target) return '';
  const pathApi = path.win32;
  const roots = installRootsOf(target);
  const names = Array.from(new Set(Array.from(processNames instanceof Set ? processNames : (processNames || []))
    .map((name) => String(name || '').trim()).filter(Boolean)));
  for (const root of roots) {
    // 启动桩优先：实体进程的 -app 变体只在没有启动桩的便携布局里才当入口。
    const ordered = names.slice().sort((a, b) => Number(/-app\.exe$/i.test(a)) - Number(/-app\.exe$/i.test(b)));
    for (const name of ordered) {
      const candidate = pathApi.join(root, name);
      try { if (exists(candidate)) return candidate; } catch (_) {}
    }
  }
  return target;
}

// 四产品可能同时装在同一台机器上，进程名并不唯一：国际版预览包会复用国内版的
// WorkBuddy-app.exe。只按名字枚举会把另一产品的实体进程认成本产品的运行安装，
// 随后的路径自愈还会把本产品的 workbuddy-target.json 改写成另一产品的目录。
// 归属判据只用「安装根里有没有对方独占的启动桩」这一条确凿证据：只在拿到对方
// 证据、且没有本产品证据时才丢弃候选，缺少启动桩的便携布局不受影响。
function profileExclusiveBinaryNames(profileId, profiles) {
  const map = profiles && typeof profiles === 'object' ? profiles : {};
  const own = map[profileId];
  if (!own || !Array.isArray(own.binaryNames)) return [];
  const others = new Set();
  for (const [id, profile] of Object.entries(map)) {
    if (id === profileId || !profile) continue;
    for (const name of profile.binaryNames || []) others.add(String(name).toLowerCase());
  }
  const seen = new Set();
  const result = [];
  for (const name of own.binaryNames) {
    const key = String(name || '').toLowerCase();
    if (!key || others.has(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(String(name));
  }
  return result;
}

function isForeignProductInstall(binary, options = {}) {
  const profileId = String(options.profileId || '');
  const profiles = options.profiles || {};
  if (!profileId) return false;
  const roots = installRootsOf(binary);
  if (!roots.length) return false;
  const own = profileExclusiveBinaryNames(profileId, profiles);
  const foreign = [];
  for (const id of Object.keys(profiles)) {
    if (id === profileId) continue;
    foreign.push(...profileExclusiveBinaryNames(id, profiles));
  }
  if (!foreign.length) return false;
  const exists = typeof options.exists === 'function' ? options.exists : fs.existsSync;
  const root = roots[0];
  const present = (names) => names.some((name) => {
    try { return exists(path.win32.join(root, name)); } catch (_) { return false; }
  });
  return present(foreign) && !present(own);
}

function resolveWindowsCommandToken(value, realpath = fs.realpathSync.native) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\r\n\0]/.test(value)) {
    throw new Error('Windows command token path contains leading, trailing, or control whitespace');
  }
  return resolveWindowsExecutable(value, realpath);
}

function buildNativeProcessQuery(helperPath, processSource) {
  const helper = String(helperPath || '');
  const source = String(processSource || '');
  if (!path.win32.isAbsolute(helper) || /[\r\n\0]/.test(helper) || !source.trim()) {
    throw new Error('Native process query requires a trusted absolute helper and source');
  }
  const quotedHelper = helper.replace(/'/g, "''");
  // 输出必须显式转成 UTF-8：Windows PowerShell 默认按控制台代码页（GBK）输出，
  // 装在中文目录（如 D:\工具\WorkBuddy）的客户端路径会被 Node 侧按 UTF-8 解码成
  // 替换字符，realpath 随之 ENOENT，整条进程解析链误判为「没有客户端在运行」，
  // 注入安装根也跟着退回不存在的默认路径。
  return `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; . '${quotedHelper}'; ${source} | ForEach-Object { ConvertTo-WorkDaddyProcessRecordIfPresent -Process $_ } | Where-Object { $null -ne $_ } | ConvertTo-Json -Compress -Depth 4`;
}

function sameWindowsFilePath(a, b) {
  return path.win32.normalize(String(a)).toLowerCase() ===
    path.win32.normalize(String(b)).toLowerCase();
}

function assertSameProcessIdentity(original, current) {
  const requirements = { requireCommandLine: true, requireCurrentOwner: true, requireNativeArguments: true };
  const before = validateProcessRecord(original, requirements);
  const after = validateProcessRecord(current, requirements);
  if (before.ProcessId !== after.ProcessId ||
      before.Name.toLowerCase() !== after.Name.toLowerCase() ||
      !sameWindowsPath(before.ExecutablePath, after.ExecutablePath) ||
      before.CommandLine !== after.CommandLine ||
      before.Arguments.length !== after.Arguments.length ||
      before.Arguments.some((argument, index) => argument !== after.Arguments[index]) ||
      before.Owner.toLowerCase() !== after.Owner.toLowerCase()) {
    throw new Error(`Process identity or owner changed before termination for PID ${before.ProcessId}`);
  }
  return after;
}

function filterVerifiedWindowsProcesses(expectedBinary, processes, realpath = fs.realpathSync.native, allowedProcessNames = null) {
  const expected = resolveWindowsExecutable(expectedBinary, realpath);
  const expectedDir = path.win32.dirname(expected);
  const expectedName = path.win32.basename(expected).toLowerCase();
  const allowedNames = allowedProcessNames
    ? new Set(Array.from(allowedProcessNames, (name) => String(name).toLowerCase()))
    : new Set([expectedName]);
  if (!allowedNames.has(expectedName) || Array.from(allowedNames).some((name) => !/^[^\\/:*?"<>|\0]+\.exe$/i.test(name)) ||
      (!allowedProcessNames && !ALLOWED_WORKBUDDY_PROCESS_NAMES.has(expectedName))) {
    throw new Error('Expected executable is not a WorkBuddy-family binary');
  }
  const verified = [];
  for (const item of Array.isArray(processes) ? processes : []) {
    const process = validateProcessRecord(item);
    const name = process.Name.toLowerCase();
    if (!allowedNames.has(name)) continue;
    let executable;
    try {
      executable = resolveWindowsExecutable(process.ExecutablePath, realpath);
    } catch (error) {
      // A process can disappear between CIM enumeration and realpath.
      if (error && error.code === 'ENOENT') continue;
      throw new Error(`Cannot verify executable path for PID ${process.ProcessId}`);
    }
    if (path.win32.basename(executable).toLowerCase() !== name) {
      throw new Error(`Executable name does not match CIM Name for PID ${process.ProcessId}`);
    }
    // 官方安装版的实体进程在 <安装根>\versions\<版本>\ 下，expectedDir 可能只是
    // 安装根：必须按“同一次安装（父子目录）”判断，严格等值会把合法进程全部排除。
    if (!sameWindowsInstallPath(path.win32.dirname(executable), expectedDir)) continue;
    verified.push({ ...process, ExecutablePath: executable });
  }
  return verified;
}

function selectVerifiedProcessPids(expectedBinary, processes, realpath = fs.realpathSync.native) {
  return filterVerifiedWindowsProcesses(expectedBinary, processes, realpath)
    .map((process) => process.ProcessId);
}

function selectRunningProfileBinary(profileNames, processes, realpath = fs.realpathSync.native, options = {}) {
  // 第三个位置参数沿用解析器；需要传选项时可直接用对象代替它。
  if (realpath && typeof realpath === 'object') {
    options = realpath;
    realpath = fs.realpathSync.native;
  }
  const acceptBinary = typeof options.acceptBinary === 'function' ? options.acceptBinary : null;
  const names = profileNames instanceof Set ? profileNames : new Set(profileNames || []);
  const binaries = new Map();
  for (const item of Array.isArray(processes) ? processes : []) {
    const process = validateProcessRecord(item);
    const name = process.Name.toLowerCase();
    if (!names.has(name)) continue;
    let executable;
    try { executable = resolveWindowsExecutable(process.ExecutablePath, realpath); } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (path.win32.basename(executable).toLowerCase() !== name) {
      throw new Error(`Executable name does not match CIM Name for PID ${process.ProcessId}`);
    }
    // 同名进程可能属于另一产品的安装，必须在进入「多个安装目录」判定之前排除，
    // 否则单个产品的稳定运行也会被当成两台安装。
    if (acceptBinary && !acceptBinary(executable)) continue;
    binaries.set(executable.toLowerCase(), executable);
  }
  if (binaries.size > 1) {
    // 官方安装版会同时跑安装根的启动桩与 versions/<版本>/ 下的实体进程：这是
    // 同一次安装，不能判成「多个安装目录」。只有目录层级无关（两台安装）才拒绝。
    const candidates = Array.from(binaries.values());
    const sameInstall = candidates.every((candidate) => sameWindowsInstall(candidate, candidates[0]));
    if (!sameInstall) throw new Error('检测到当前 profile 在多个安装目录运行，无法安全选择目标');
    // 同一次安装内选安装层最浅的那个（启动桩），与 workbuddy-target.json /
    // 快捷方式指向的入口保持一致。
    const depth = (value) => path.win32.dirname(value).split(/[\\/]+/).filter(Boolean).length;
    candidates.sort((a, b) => depth(a) - depth(b));
    return candidates[0];
  }
  return binaries.size ? Array.from(binaries.values())[0] : null;
}

function selectUniqueDiscoveredBinary(profileNames, candidates, realpath = fs.realpathSync.native) {
  const names = profileNames instanceof Set ? profileNames : new Set(profileNames || []);
  const binaries = new Map();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    let executable;
    try { executable = resolveWindowsExecutable(candidate, realpath); } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (!names.has(path.win32.basename(executable).toLowerCase())) continue;
    binaries.set(executable.toLowerCase(), executable);
  }
  if (binaries.size > 1) {
    throw new Error('检测到当前 profile 的多个安装目录；请用 WBSWITCH_WORKBUDDY_BIN 明确指定目标');
  }
  return binaries.size ? Array.from(binaries.values())[0] : null;
}

// Discovery order is a priority order in the callers: explicit profile path,
// registry entries, conventional installs, then bounded scans. Dormant copies
// should not make startup fail when the first valid candidate is unambiguous.
function selectPreferredDiscoveredBinary(profileNames, candidates, realpath = fs.realpathSync.native) {
  const names = profileNames instanceof Set ? profileNames : new Set(profileNames || []);
  const seen = new Map();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    let executable;
    try { executable = resolveWindowsExecutable(candidate, realpath); } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (!names.has(path.win32.basename(executable).toLowerCase())) continue;
    const key = executable.toLowerCase();
    if (!seen.has(key)) seen.set(key, executable);
  }
  return seen.size ? Array.from(seen.values())[0] : null;
}

function filterVerifiedNodeProcesses(expectedNode, expectedScript, processes, realpath = fs.realpathSync.native) {
  let node;
  let script;
  try {
    node = resolveWindowsExecutable(expectedNode, realpath);
    script = resolveWindowsExecutable(expectedScript, realpath);
  } catch (error) {
    // Stale installs and in-flight updates can remove the expected runtime or
    // script after discovery. There is no verified process to return then.
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const verified = [];
  for (const item of Array.isArray(processes) ? processes : []) {
    const process = validateProcessRecord(item, { requireCommandLine: true, requireNativeArguments: true });
    if (process.Name.toLowerCase() !== 'node.exe') continue;
    let executable;
    try { executable = resolveWindowsExecutable(process.ExecutablePath, realpath); } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (!sameWindowsFilePath(executable, node)) continue;
    const args = process.Arguments;
    let entryIndex = 1;
    let commandNodeMatches = false;
    try {
      commandNodeMatches = args.length > 0 && path.win32.isAbsolute(args[0]) &&
        sameWindowsFilePath(resolveWindowsCommandToken(args[0], realpath), node);
    } catch (_) {}
    if (!commandNodeMatches) continue;
    if (args[entryIndex] === '--experimental-sqlite') entryIndex++;
    const entry = args[entryIndex];
    let scriptMatch = false;
    if (entry && path.win32.isAbsolute(entry)) {
      try { scriptMatch = sameWindowsFilePath(resolveWindowsCommandToken(entry, realpath), script); } catch (_) {}
    }
    if (scriptMatch && args.length === entryIndex + 1) {
      verified.push({ ...process, ExecutablePath: executable });
    }
  }
  return verified;
}

function assertVerifiedNodeProcess(pid, expectedNode, expectedScript, processes, realpath = fs.realpathSync.native) {
  const numericPid = Number(pid);
  if (!Number.isSafeInteger(numericPid) || numericPid <= 0) throw new Error('Invalid process PID');
  const match = filterVerifiedNodeProcesses(expectedNode, expectedScript, processes, realpath)
    .find((process) => process.ProcessId === numericPid);
  if (!match) throw new Error(`Cannot verify node process identity for PID ${numericPid}`);
  return match;
}

function assertDaemonTerminationIdentity(options) {
  const status = options && options.status;
  if (!status || typeof status !== 'object') throw new Error('daemon status is missing');
  const profileId = status.profile && status.profile.id;
  if (profileId !== options.expectedProfileId) throw new Error('daemon profile mismatch');
  if (status.privilege !== 'standard' && status.privilege !== 'elevated') {
    throw new Error('daemon privilege is invalid');
  }
  if (options.expectedPrivilege && status.privilege !== options.expectedPrivilege) {
    throw new Error(`daemon privilege mismatch: expected ${options.expectedPrivilege}, got ${status.privilege}`);
  }
  const pid = status.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('daemon status PID is invalid');
  const listenerPids = Array.from(new Set((options.listenerPids || []).map(Number)));
  if (listenerPids.length !== 1 || listenerPids[0] !== pid) {
    throw new Error('daemon listener PID does not match status PID');
  }
  return assertVerifiedNodeProcess(
    pid, options.expectedNode, options.expectedScript, options.nodeProcesses, options.realpath
  );
}

function assertDaemonServiceIdentity(options) {
  const process = assertDaemonTerminationIdentity(options);
  const status = options.status;
  if (status.version !== options.expectedVersion) throw new Error('daemon version mismatch');
  if (status.buildId !== options.expectedBuildId) throw new Error('daemon buildId mismatch');
  return process;
}

// A standard process cannot read ExecutablePath/CommandLine for an elevated
// Node process. Reuse (never termination) may instead rely on the per-profile
// API capability token: authenticated /api/status exposes dataDir, which is
// omitted from public status responses. Bind that proof to the exact listener.
function assertAuthenticatedDaemonCapability(options) {
  const status = options && options.status;
  if (!status || typeof status !== 'object' || status.ok !== true) {
    throw new Error('authenticated daemon status is missing');
  }
  if (!status.profile || status.profile.id !== options.expectedProfileId) {
    throw new Error('authenticated daemon profile mismatch');
  }
  if (!options.allowVersionMismatch && status.version !== options.expectedVersion) {
    throw new Error('authenticated daemon version mismatch');
  }
  if (status.privilege !== 'elevated') {
    throw new Error('authenticated daemon is not elevated');
  }
  const pid = status.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error('authenticated daemon PID is invalid');
  }
  const listenerPids = Array.from(new Set((options.listenerPids || []).map(Number)));
  if (listenerPids.length !== 1 || listenerPids[0] !== pid) {
    throw new Error('authenticated daemon listener PID does not match status PID');
  }
  if (typeof status.dataDir !== 'string' || !status.dataDir.trim() ||
      !sameWindowsPath(status.dataDir, options.expectedDataDir)) {
    throw new Error('authenticated daemon data directory mismatch');
  }
  return status;
}

module.exports = {
  ALLOWED_WORKBUDDY_PROCESS_NAMES,
  INCOMPLETE_PROCESS_ENUMERATION_MESSAGE,
  assertAuthenticatedDaemonCapability,
  assertDaemonServiceIdentity,
  assertDaemonTerminationIdentity,
  assertProcessEnumerationComplete,
  assertSameProcessIdentity,
  attachProcessEnumerationMetadata,
  createProcessEnumeration,
  describeProcessEnumerationState,
  detectWindowsPrivilege,
  detectNativeWindowsPrivilege,
  nativeLauncherFileName,
  installRootsOf,
  isForeignProductInstall,
  isCimObjectMissingText,
  profileExclusiveBinaryNames,
  officialInstallEntry,
  resolveNativeLauncher,
  assertStandardWindowsPrivilege,
  currentAppName,
  assertVerifiedNodeProcess,
  buildNativeProcessQuery,
  enumerationProcessList,
  filterProcessEnumeration,
  filterProcessList,
  filterVerifiedNodeProcesses,
  filterVerifiedWindowsProcesses,
  parseCimProcessResult,
  parseCimProcessResultDetailed,
  processEnumerationFromList,
  resolveWindowsExecutable,
  sameWindowsPath,
  sameWindowsInstall,
  sameWindowsInstallPath,
  selectProfileBinary,
  selectRunningProfileBinary,
  selectPreferredDiscoveredBinary,
  selectUniqueDiscoveredBinary,
  selectVerifiedProcessPids,
};
