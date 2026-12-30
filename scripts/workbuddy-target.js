'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
// 用 plat 而非 platform：buildTargetFromBinary 内部已有同名局部变量（平台字符串）
const plat = require('./platform.js');

const TARGET_FILE = 'workbuddy-target.json';
const CUSTOM_PROFILES = new Set(['workbuddy-cn', 'workbuddy-ai']);

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function emptyTarget(configured = false, source = 'default') {
  return { configured, binary: '', version: '', source };
}

function platformPath(platform) {
  // 注意：Windows 上 require('path') 与 path.win32 是同一引用，
  // 非 win32 平台必须显式返回 path.posix，否则 darwin 等分支会被误判为 win32。
  return platform === 'win32' ? path.win32 : path.posix;
}

function targetFile(dataDir) {
  return path.join(dataDir, TARGET_FILE);
}

function isAbsolute(value, platform) {
  return platformPath(platform).isAbsolute(clean(value));
}

function validateApiHost(value) {
  if (!value) return '';
  let parsed;
  try { parsed = new URL(value); } catch (_) { throw new Error('企业 API 地址必须是有效 HTTPS 地址'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('企业 API 地址必须是无账号、路径和参数的 HTTPS origin');
  }
  return parsed.origin;
}

function validateProcessName(value, pathApi) {
  const name = clean(value);
  const isSafeName = /^[^\\/:*?"<>|\0]+$/.test(name) && name === pathApi.basename(name);
  if (!isSafeName || (pathApi === path.win32 && !/\.exe$/i.test(name))) {
    throw new Error(pathApi === path.win32
      ? 'WorkBuddy 进程名必须是单个 .exe 文件名'
      : 'WorkBuddy 进程名必须是单个文件名');
  }
  return name;
}

function inferredProcessNames(binary, platform) {
  const pathApi = platformPath(platform);
  const selectedName = pathApi.basename(binary);
  const names = [selectedName];
  const stem = selectedName.replace(/\.exe$/i, '');
  const enterprise = stem.match(/^workbuddy[-_ ]+(.+)$/i);
  if (enterprise) {
    const suffix = enterprise[1].split(/[-_ ]+/).filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join('');
    if (suffix) names.push(`WorkBuddy${suffix}.exe`);
  }
  return Array.from(new Set(names.map((name) => name.toLowerCase())))
    .map((lower) => names.find((name) => name.toLowerCase() === lower));
}

function validateTarget(target, options = {}) {
  const platform = options.platform || process.platform;
  if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('WorkBuddy 客户端配置无效');
  const profileId = clean(target.profileId || target.profile);
  if (!CUSTOM_PROFILES.has(profileId)) throw new Error('WorkBuddy 客户端 profile 只能是 workbuddy-cn 或 workbuddy-ai');
  const clientType = target.clientType === 'official' ? 'official' : 'enterprise';
  const binary = clean(target.binary || target.executable || target.path);
  if (!isAbsolute(binary, platform)) throw new Error('WorkBuddy 客户端路径必须是 absolute path');
  const pathApi = platformPath(platform);
  const configuredNames = Array.isArray(target.processNames) ? target.processNames : [target.processName].filter(Boolean);
  const processNames = (configuredNames.length ? configuredNames : [pathApi.basename(binary)])
    .map((name) => validateProcessName(name, pathApi));
  const selectedName = pathApi.basename(binary);
  if (!processNames.some((name) => name.toLowerCase() === selectedName.toLowerCase())) {
    throw new Error('WorkBuddy 进程名必须包含所选 .exe 文件名');
  }
  const uniqueProcessNames = Array.from(new Set(processNames.map((name) => name.toLowerCase())))
    .map((lower) => processNames.find((name) => name.toLowerCase() === lower));
  if (uniqueProcessNames.length > 4) throw new Error('WorkBuddy 进程名候选不能超过 4 个');
  for (const field of ['dataRoot', 'authFile', 'sessionDb', 'modelsFile']) {
    if (target[field] && !isAbsolute(target[field], platform)) throw new Error(`${field} 路径必须是 absolute path`);
  }
  const apiHost = validateApiHost(clean(target.apiHost));
  const cdp = target.cdp || { mode: 'argument', port: officialCdpPort(profileId) };
  if (!cdp || (cdp.mode !== 'argument' && cdp.mode !== 'environment')) throw new Error('CDP mode 只能是 argument 或 environment');
  const cdpPort = Number(cdp.port);
  if (!Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) throw new Error('CDP port 必须在 1024-65535 之间');
  const version = clean(target.version);
  if (version && !/^\d+(?:\.\d+){1,3}$/.test(version)) throw new Error('WorkBuddy 版本必须是数字版本号');
  const capabilities = {};
  if (target.capabilities && typeof target.capabilities === 'object' && !Array.isArray(target.capabilities)) {
    for (const name of ['accounts', 'sessions', 'models', 'theme', 'checkin']) {
      if (typeof target.capabilities[name] === 'boolean') capabilities[name] = target.capabilities[name];
    }
  }
  return {
    schemaVersion: 1,
    clientType,
    profileId,
    binary,
    ...(version ? { version } : {}),
    // WorkBuddy updates replace the executable in place. The installation
    // path is the stable identity; never block startup on a recorded version.
    lockVersion: false,
    processNames: uniqueProcessNames,
    ...(target.dataRoot ? { dataRoot: clean(target.dataRoot) } : {}),
    ...(target.authFile ? { authFile: clean(target.authFile) } : {}),
    ...(target.sessionDb ? { sessionDb: clean(target.sessionDb) } : {}),
    ...(target.modelsFile ? { modelsFile: clean(target.modelsFile) } : {}),
    ...(apiHost ? { apiHost } : {}),
    targetHints: Array.from(new Set((Array.isArray(target.targetHints) ? target.targetHints : [])
      .map(clean).filter((value) => value && value.length <= 200))).slice(0, 8),
    cdp: { mode: cdp.mode, port: cdpPort },
    capabilities,
  };
}

function hostFromValue(value) {
  const text = clean(value);
  if (!text || text.length > 4096) return '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (parsed.protocol !== 'https:' || !parsed.hostname.includes('.') || parsed.username || parsed.password) return '';
    return parsed.origin;
  } catch (_) { return ''; }
}

function jwtIssuer(value) {
  const parts = clean(value).split('.');
  if (parts.length !== 3 || parts[1].length > 8192) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && hostFromValue(payload.iss);
  } catch (_) { return ''; }
}

function apiHostFromAuth(value) {
  const seen = new Set();
  function visit(node, key, depth) {
    if (depth > 8 || node === null || node === undefined) return '';
    if (typeof node === 'string') {
      if (/token/i.test(key || '')) return jwtIssuer(node);
      if (/^(?:iss|issuer|domain|apiHost|apiEndpoint|realm)$/i.test(key || '')) return hostFromValue(node);
      return '';
    }
    if (typeof node !== 'object' || seen.has(node)) return '';
    seen.add(node);
    for (const [childKey, child] of Object.entries(node)) {
      const found = visit(child, childKey, depth + 1);
      if (found) return found;
    }
    return '';
  }
  return visit(value, '', 0);
}

function findAuthFile(authDir, stem) {
  const exact = path.join(authDir, `workbuddy-desktop-${stem}.info`);
  try { if (fs.statSync(exact).isFile()) return exact; } catch (_) {}
  let names = [];
  try { names = fs.readdirSync(authDir); } catch (_) { return ''; }
  const tokens = stem.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 2);
  const matches = names.filter((name) => name.toLowerCase().endsWith('.info') && tokens.every((token) => name.toLowerCase().includes(token)));
  return matches.length === 1 ? path.join(authDir, matches[0]) : '';
}

// WorkBuddy 5.13 起凭据迁到数据根 auth/（迁移时留 .migrated 标记）。自动推导出的
// 旧 CodeBuddyExtension 路径会覆盖 profiles.js 的新位置选择，这里同样优先新位置。
function preferMigratedAuthFile(dataRoot, legacyFile, pathApi) {
  if (!dataRoot || !legacyFile) return legacyFile;
  const candidate = pathApi.join(dataRoot, 'auth', pathApi.basename(legacyFile));
  try {
    if (fs.existsSync(candidate) || fs.existsSync(candidate + '.migrated')) return candidate;
  } catch (_) { /* 目录不可读时沿用旧路径 */ }
  return legacyFile;
}

function resolveWorkBuddyAuthFile(dataRoot, legacyFile) {
  return preferMigratedAuthFile(dataRoot, legacyFile, path);
}

// 官方 WorkBuddy 的唯一事实源：Windows 官方启动桩与 Electron 实体进程名不同
// （5.13 实测：启动桩 WorkBuddy.exe，实体进程 versions/<版本>/WorkBuddy-app.exe），
// 数据根、认证文件、API host 与归属提示都按 profile 固定。profiles.js 直接消费这里
// 的定义，安装器与运行时不再各维护一份路径规则。
const OFFICIAL_PROFILE_DEFAULTS = {
  'workbuddy-cn': {
    binaryNames: ['WorkBuddy.exe', 'WorkBuddy-app.exe'],
    dataDirName: '.workbuddy',
    authName: 'workbuddy-desktop.info',
    // 官方 WorkBuddy 5.13 生产端点为 www.workbuddy.cn（与 auth.domain / 宿主刷新域一致），
    // www.codebuddy.cn 只是旧版 CodeBuddy 域名：拿 workbuddy.cn 签发的 token 打 codebuddy.cn
    // 会被网关判 401，进而触发误判吊销与强制换发风暴（issue #117）。
    apiHost: 'https://www.workbuddy.cn',
    targetHints: ['workbuddy'],
    cdpPort: 9222,
  },
  'workbuddy-ai': {
    binaryNames: ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe'],
    dataDirName: '.workbuddy-ai',
    authName: 'workbuddy-desktop-ai.info',
    apiHost: 'https://www.workbuddy.ai',
    targetHints: ['workbuddy ai', 'workbuddy'],
    cdpPort: 9223,
  },
};

function officialProfileKey(profileId) {
  return profileId === 'workbuddy-ai' ? 'workbuddy-ai' : 'workbuddy-cn';
}

function officialCdpPort(profileId) {
  return OFFICIAL_PROFILE_DEFAULTS[officialProfileKey(profileId)].cdpPort;
}

function officialBinaryNames(profileId) {
  return OFFICIAL_PROFILE_DEFAULTS[officialProfileKey(profileId)].binaryNames.slice();
}

function officialProfileDefaults(profileId) {
  const defaults = OFFICIAL_PROFILE_DEFAULTS[officialProfileKey(profileId)];
  return {
    binaryNames: defaults.binaryNames.slice(),
    apiHost: defaults.apiHost,
    targetHints: defaults.targetHints.slice(),
    cdp: { mode: 'argument', port: defaults.cdpPort },
  };
}

function isOfficialBinaryName(profileId, processName) {
  const name = clean(processName).toLowerCase();
  if (!name) return false;
  return officialBinaryNames(profileId).some((candidate) => candidate.toLowerCase() === name);
}

function parseInstallVersion(value) {
  const version = clean(value);
  return /^\d+(?:\.\d+){1,3}$/.test(version) ? version : '';
}

function compareInstallVersions(a, b) {
  const left = parseInstallVersion(a).split('.').map(Number);
  const right = parseInstallVersion(b).split('.').map(Number);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function resolveInstallVersionFromPath(binary) {
  const segments = clean(binary).split(/[\\/]+/).filter(Boolean);
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    if (segments[index].toLowerCase() !== 'versions') continue;
    const fromPath = parseInstallVersion(segments[index + 1]);
    if (fromPath) return fromPath;
  }
  return '';
}

// 读取单个版本目录的安装信息：目录名、清单里的版本号与生成时间、目录修改时间。
function describeInstallVersionDir(versionsDir, dir, fsImpl, pathApi) {
  let manifestVersion = '';
  let generatedAt = 0;
  try {
    const manifest = JSON.parse(fsImpl.readFileSync(
      pathApi.join(versionsDir, dir, 'resources', 'install-manifest.json'), 'utf8'
    ));
    manifestVersion = parseInstallVersion(manifest && (manifest.appVersion || manifest.version));
    const parsed = Date.parse(manifest && manifest.generatedAt);
    if (Number.isFinite(parsed)) generatedAt = parsed;
  } catch (_) { /* 清单不可读时退回版本目录名 */ }
  let modifiedAt = 0;
  try {
    if (typeof fsImpl.statSync === 'function') {
      modifiedAt = Number(fsImpl.statSync(pathApi.join(versionsDir, dir)).mtimeMs) || 0;
    }
  } catch (_) {}
  return { dir, version: dir, manifestVersion: manifestVersion || dir, generatedAt, modifiedAt };
}

// 官方安装更新后版本落在 versions/<版本>/ 实体目录与 resources/install-manifest.json，
// 安装根启动桩的文件版本不会跟着变。记录里的版本必须取实际安装版本，不能沿启动桩。
// 多个版本目录并存（更新回滚、手动降级、上次更新残留）时不能简单取版本号最大：
// 优先认调用方给出的实际运行版本，其次取安装清单 generatedAt 最新的目录，
// 再其次取目录修改时间最新的目录，都没有时间信息才退回版本号最大。
function resolveOfficialInstallVersion(binary, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platformPath(platform);
  const fsImpl = options.fs || fs;
  const text = clean(binary);
  if (!text) return '';
  const fileExists = (file) => {
    try {
      if (typeof fsImpl.existsSync === 'function') return !!fsImpl.existsSync(file);
    } catch (_) { return false; }
    // 只有 readdir/readFile 的测试替身无法校验文件存在性时沿用路径段判定。
    return true;
  };
  // 可执行文件本身就在 versions/<版本>/ 下时，路径段就是实际版本；但官方更新会删除
  // 旧版本目录，记录里的旧路径仍带 versions/<旧版>，这时必须回安装根扫当前目录。
  const fromPath = resolveInstallVersionFromPath(text);
  if (fromPath && fileExists(text)) return fromPath;
  let versionsDir;
  if (fromPath) {
    // .../versions/<版本>/<exe> 的上一级就是安装根的 versions 目录。
    versionsDir = pathApi.dirname(pathApi.dirname(text));
  } else {
    versionsDir = pathApi.join(pathApi.dirname(text), 'versions');
  }
  let entries = [];
  try { entries = fsImpl.readdirSync(versionsDir, { withFileTypes: true }); } catch (_) { return ''; }
  const seen = new Set();
  const candidates = [];
  for (const entry of (Array.isArray(entries) ? entries : [])) {
    if (typeof entry !== 'string') {
      if (!entry || typeof entry.name !== 'string') continue;
      if (typeof entry.isDirectory === 'function' && !entry.isDirectory()) continue;
    }
    const dir = typeof entry === 'string' ? entry : entry.name;
    const version = parseInstallVersion(dir);
    if (!version || seen.has(version)) continue;
    seen.add(version);
    candidates.push(describeInstallVersionDir(versionsDir, dir, fsImpl, pathApi));
  }
  if (!candidates.length) return '';
  const pickVersion = (candidate) => candidate.manifestVersion || candidate.dir;
  // 1) 调用方已知运行中的版本或可执行文件路径时，优先认实际运行的那份。
  const runningVersion = parseInstallVersion(options.runningVersion) ||
    resolveInstallVersionFromPath(options.runningBinary);
  if (runningVersion) {
    const running = candidates.find((candidate) => compareInstallVersions(candidate.version, runningVersion) === 0);
    if (running) return pickVersion(running);
  }
  // 2) 安装清单里的 generatedAt 最新，代表最近一次实际安装。
  const dated = candidates.filter((candidate) => candidate.generatedAt > 0);
  if (dated.length) {
    const newest = dated.slice().sort((left, right) =>
      (right.generatedAt - left.generatedAt) || compareInstallVersions(right.version, left.version))[0];
    return pickVersion(newest);
  }
  // 3) 没有安装清单时间时取目录修改时间最新；修改时间相同按版本号大者优先。
  const modified = candidates.filter((candidate) => candidate.modifiedAt > 0);
  if (modified.length) {
    const newest = modified.slice().sort((left, right) =>
      (right.modifiedAt - left.modifiedAt) || compareInstallVersions(right.version, left.version))[0];
    return pickVersion(newest);
  }
  // 4) 没有任何时间信息时才退回版本号最大。
  const latest = candidates.slice().sort((left, right) => compareInstallVersions(left.version, right.version));
  return pickVersion(latest[latest.length - 1]);
}

// 官方自动更新/手动升级后旧 versions/<版本>/ 目录会被删除，target 里记录的实体
// 可执行文件路径随之失效；从同一安装根重新定位当前实际安装的官方可执行文件，
// 避免启动、取钥与认证全部指向一个已不存在的路径。
function resolveInstalledOfficialBinary(missingBinary, profileId, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platformPath(platform);
  const fsImpl = options.fs || fs;
  const text = clean(missingBinary);
  if (!text) return '';
  const exists = (file) => {
    try { return !!(typeof fsImpl.existsSync === 'function' ? fsImpl.existsSync(file) : typeof fsImpl.statSync === 'function' && fsImpl.statSync(file)); }
    catch (_) { return false; }
  };
  const dir = pathApi.dirname(text);
  const versionsParent = pathApi.dirname(dir);
  const installRoot = (~text.indexOf('\\') || ~text.indexOf('/')) &&
    /^\d+(?:\.\d+){1,3}$/.test(pathApi.basename(dir)) &&
    pathApi.basename(versionsParent).toLowerCase() === 'versions'
    ? pathApi.dirname(versionsParent)
    : dir;
  if (!installRoot) return '';
  const versionsDir = pathApi.join(installRoot, 'versions');
  const wantedNames = [pathApi.basename(text), ...officialBinaryNames(profileId)]
    .map((name) => clean(name))
    .filter((name, index, list) => name && list.findIndex((item) => item.toLowerCase() === name.toLowerCase()) === index);
  let acceptBinary = typeof options.acceptBinary === 'function' ? options.acceptBinary : null;
  if (!acceptBinary) {
    if (platform === 'win32') {
      try {
        const profiles = require('./profiles.js').PROFILES;
        const { isForeignProductInstall } = require('./windows-process-boundary.js');
        acceptBinary = (file) => !isForeignProductInstall(file, { profileId, profiles });
      } catch (_) {
        acceptBinary = () => true;
      }
    } else {
      acceptBinary = () => true;
    }
  }
  let entries = [];
  try { entries = fsImpl.readdirSync(versionsDir, { withFileTypes: true }); } catch (_) {}
  const candidates = [];
  for (const entry of (Array.isArray(entries) ? entries : [])) {
    const name = typeof entry === 'string' ? entry : entry && entry.name;
    if (!name || !parseInstallVersion(name)) continue;
    if (entry && typeof entry.isDirectory === 'function' && !entry.isDirectory()) continue;
    const versionDir = pathApi.join(versionsDir, name);
    let files = [];
    try { files = fsImpl.readdirSync(versionDir); } catch (_) {}
    const actualByLower = new Map((Array.isArray(files) ? files : []).map((file) => [String(file).toLowerCase(), String(file)]));
    const resolvedName = wantedNames
      .map((wanted) => actualByLower.get(wanted.toLowerCase()) || (exists(pathApi.join(versionDir, wanted)) ? wanted : ''))
      .find(Boolean);
    if (!resolvedName) continue;
    const candidateBinary = pathApi.join(versionDir, resolvedName);
    if (!exists(candidateBinary) || !acceptBinary(candidateBinary)) continue;
    candidates.push({
      ...describeInstallVersionDir(versionsDir, name, fsImpl, pathApi),
      binary: candidateBinary,
    });
  }
  // 运行中的版本优先，其次才是最近安装/修改的目录：失败残留的新版本目录不能把
  // 自愈结果从用户正在使用的版本上带走。
  const runningVersion = parseInstallVersion(options.runningVersion) ||
    resolveInstallVersionFromPath(options.runningBinary);
  candidates.sort((left, right) => {
    if (runningVersion) {
      const leftRunning = compareInstallVersions(left.version, runningVersion) === 0;
      const rightRunning = compareInstallVersions(right.version, runningVersion) === 0;
      if (leftRunning !== rightRunning) return leftRunning ? -1 : 1;
    }
    return (right.generatedAt - left.generatedAt) ||
      (right.modifiedAt - left.modifiedAt) ||
      compareInstallVersions(right.version, left.version);
  });
  for (const candidate of candidates) {
    if (exists(candidate.binary)) return candidate.binary;
  }
  // 版本目录都不可用时退回安装根启动桩（若存在）。
  for (const name of officialBinaryNames(profileId)) {
    const candidate = pathApi.join(installRoot, name);
    if (exists(candidate) && acceptBinary(candidate)) return candidate;
  }
  return '';
}

// 官方进程名同时覆盖安装根启动桩与 versions/<版本>/ 下的 Electron 实体进程，
// 消费方直接读 target.processNames 时也不能漏掉真正持有窗口与 CDP 的 -app 进程。
function mergeProcessNames(names) {
  const seen = new Set();
  const result = [];
  for (const raw of names) {
    const name = clean(raw);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result.slice(0, 4);
}

function officialTargetProcessNames(binary, profileId, platform, existing = []) {
  const pathApi = platformPath(platform);
  const selected = pathApi.basename(clean(binary));
  if (!selected) return mergeProcessNames(existing);
  if (!isOfficialBinaryName(profileId, selected)) return mergeProcessNames([selected, ...existing]);
  return mergeProcessNames([...officialBinaryNames(profileId), selected, ...existing]);
}

// 读取官方目标时校正与实际安装不一致的版本与进程名；返回变更字段，不直接写盘。
function refreshOfficialTargetFields(target, options = {}) {
  if (!target || target.clientType !== 'official') return null;
  const platform = options.platform || process.platform;
  const profileId = clean(target.profileId || target.profile);
  if (!CUSTOM_PROFILES.has(profileId)) return null;
  const binary = clean(target.binary || target.executable || target.path);
  if (!binary || !isAbsolute(binary, platform)) return null;
  const fsImpl = options.fs || fs;
  const binaryExists = (file) => {
    try { return !!(typeof fsImpl.existsSync === 'function' ? fsImpl.existsSync(file) : typeof fsImpl.statSync === 'function' && fsImpl.statSync(file)); }
    catch (_) { return false; }
  };
  const next = { ...target };
  let changed = false;
  let actualBinary = binary;
  if (!binaryExists(binary)) {
    const healedBinary = resolveInstalledOfficialBinary(binary, profileId, { ...options, platform, fs: options.fs });
    if (healedBinary && healedBinary !== binary) {
      actualBinary = healedBinary;
      next.binary = healedBinary;
      changed = true;
    }
  }
  const runningBinary = options.runningBinary && (!clean(options.runningBinary) || binaryExists(options.runningBinary))
    ? options.runningBinary : '';
  if (!options.skipVersion) {
    const actualVersion = resolveOfficialInstallVersion(actualBinary, {
      platform,
      fs: options.fs,
      runningBinary,
      runningVersion: options.runningVersion,
    });
    if (actualVersion && actualVersion !== clean(target.version)) {
      next.version = actualVersion;
      changed = true;
    }
  }
  const existing = Array.isArray(target.processNames)
    ? target.processNames
    : (target.processName ? [target.processName] : []);
  const expectedNames = officialTargetProcessNames(actualBinary, profileId, platform, existing);
  const currentKey = existing.map((name) => clean(name).toLowerCase()).join('\n');
  const expectedKey = expectedNames.map((name) => name.toLowerCase()).join('\n');
  if (expectedNames.length && currentKey !== expectedKey) {
    next.processNames = expectedNames;
    delete next.processName;
    changed = true;
  }
  // 旧版本把 WorkBuddy CN 的官方 API host 写成了 codebuddy.cn：运行时已按 profile 使用
  // workbuddy.cn，持久化记录也同步迁移，避免诊断/安装器继续展示旧域名。
  const expectedApiHost = officialProfileDefaults(profileId).apiHost;
  if (expectedApiHost && clean(target.apiHost) !== expectedApiHost) {
    next.apiHost = expectedApiHost;
    changed = true;
  }
  return changed ? next : null;
}

// 官方 profile 的固定数据路径：数据根由 profile 决定，认证文件优先 5.13 的新位置
// （<dataRoot>/auth/<文件> 存在或留有 .migrated 标记），否则沿用旧 CodeBuddyExtension
// 认证目录。与 profiles.js 共用同一份 profile 默认值。
function officialProfilePaths(profileId, options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platformPath(platform);
  const env = options.env || process.env;
  const defaults = OFFICIAL_PROFILE_DEFAULTS[officialProfileKey(profileId)];
  const home = clean(options.home) || os.homedir();
  const dataRoot = pathApi.join(home, defaults.dataDirName);
  let authDir;
  if (platform === 'win32') {
    const localAppData = clean(options.localAppData) || clean(env.LOCALAPPDATA) ||
      pathApi.join(home, 'AppData', 'Local');
    authDir = pathApi.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  } else if (platform === 'darwin') {
    authDir = pathApi.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  } else {
    const xdgData = clean(options.xdgDataHome) || clean(env.XDG_DATA_HOME) ||
      pathApi.join(home, '.local', 'share');
    authDir = pathApi.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  }
  const legacyFile = pathApi.join(authDir, defaults.authName);
  return {
    dataRoot,
    authFile: preferMigratedAuthFile(dataRoot, legacyFile, pathApi),
    sessionDb: pathApi.join(dataRoot, 'workbuddy.db'),
    modelsFile: pathApi.join(dataRoot, 'models.json'),
  };
}

function pathExists(value) {
  if (!value) return false;
  try { return fs.existsSync(value); } catch (_) { return false; }
}

// 修复旧版本把官方安装误判成企业版写坏的 target：WorkBuddy-app.exe 被 generic 分支
// 按文件名推导出 ~/.workbuddy-app，找不到认证文件与会话库。只有当前 target 自己
// 没有 workbuddy.db（sessionDb 与 dataRoot 都找不到），而 profile 默认数据根确实存在
// workbuddy.db 时才重建为官方目标；自定义企业目标自带会话库时绝不误改。
function healMisclassifiedEnterpriseTarget(target, options = {}) {
  if (!target || target.clientType !== 'enterprise') return null;
  const profileId = clean(target.profileId || target.profile);
  if (!CUSTOM_PROFILES.has(profileId)) return null;
  const platform = options.platform || process.platform;
  const pathApi = platformPath(platform);
  const binary = clean(target.binary || target.executable || target.path);
  if (!isOfficialBinaryName(profileId, pathApi.basename(binary))) return null;
  const dataRoot = clean(target.dataRoot);
  const ownDbs = [
    clean(target.sessionDb),
    dataRoot ? pathApi.join(dataRoot, 'workbuddy.db') : '',
  ].filter(Boolean);
  if (ownDbs.some(pathExists)) return null;
  const official = officialProfilePaths(profileId, { ...options, platform });
  if (!pathExists(official.sessionDb)) return null;
  const defaults = officialProfileDefaults(profileId);
  const capabilities = target.capabilities && typeof target.capabilities === 'object' && !Array.isArray(target.capabilities)
    ? { ...target.capabilities }
    : {};
  capabilities.accounts = pathExists(official.authFile);
  return {
    ...target,
    clientType: 'official',
    profileId,
    binary,
    dataRoot: official.dataRoot,
    authFile: official.authFile,
    sessionDb: official.sessionDb,
    modelsFile: official.modelsFile,
    apiHost: defaults.apiHost,
    targetHints: defaults.targetHints,
    cdp: defaults.cdp,
    capabilities,
  };
}

// macOS 企业客户端的 Electron 进程名固定为 Electron，不能像 Windows/Linux
// 一样从可执行文件名推导凭据文件。优先用 .app 名称生成精确文件名，
// 再在 auth 目录中选择唯一的带后缀凭据，避免被历史遗留的官方文件遮蔽。
function findMacAuthFile(authDir, appName, profileId) {
  const canonical = path.join(authDir, profileId === 'workbuddy-ai'
    ? 'workbuddy-desktop-ai.info'
    : 'workbuddy-desktop.info');
  let names;
  try {
    names = fs.readdirSync(authDir).filter((name) => /^workbuddy-desktop(?:-[^/]+)?\.info$/i.test(name));
  } catch (_) {
    return canonical;
  }
  const officialName = profileId === 'workbuddy-ai' ? 'WorkBuddy AI' : 'WorkBuddy';
  if (clean(appName).toLowerCase() === officialName.toLowerCase()) return canonical;
  const suffix = clean(appName).replace(/^workbuddy(?:\s*ai)?[\s_-]*/i, '').trim();
  if (suffix) {
    const exact = path.join(authDir, `workbuddy-desktop-${suffix}.info`);
    if (names.some((name) => name === path.basename(exact))) return exact;
  }
  const custom = names.filter((name) => !/^workbuddy-desktop(?:-ai)?\.info$/i.test(name));
  if (custom.length === 1) return path.join(authDir, custom[0]);
  if (suffix && custom.length > 1) {
    const tokens = suffix.toLowerCase().split(/[^a-z0-9\u0080-\uffff]+/).filter((token) => token.length > 1);
    const matched = custom.filter((name) => {
      const lower = name.toLowerCase();
      return tokens.length > 0 && tokens.every((token) => lower.includes(token));
    });
    if (matched.length === 1) return path.join(authDir, matched[0]);
  }
  return canonical;
}

function buildTargetFromBinary(options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platformPath(platform);
  const binary = clean(options.binary);
  if (!binary || !isAbsolute(binary, platform)) throw new Error(platform === 'win32' ? '请选择完整的 WorkBuddy .exe 路径' : '请选择完整的 WorkBuddy 应用可执行文件路径');
  const processName = pathApi.basename(binary);
  if (platform === 'win32' && !/\.exe$/i.test(processName)) throw new Error('请选择 WorkBuddy 的 .exe 主程序');
  // Linux：没有 .app 包，安装目录里就是 Electron 主程序（实测 5.5.4: /opt/WorkBuddy/workbuddy）。
  // 数据根沿用 ~/.workbuddy（CN）/ ~/.workbuddy-ai（AI），登录凭据在 $XDG_DATA_HOME 下，
  // 与 macOS 同构、仅根不同。海外版常以独立 HOME 启动，此时 os.homedir() 即隔离 HOME。
  // 注意末尾的 .exe 判断与 darwin 分支同理：以 .exe 结尾的路径说明这是跨平台传入的
  // Windows/企业版目标，应继续走下面的通用分支（它按 localAppData 推导数据根与 apiHost）。
  if (platform === 'linux' && !/\.exe$/i.test(processName)) {
    const posixPath = path.posix;
    const profileId = clean(options.profileId) || 'workbuddy-cn';
    const ai = profileId === 'workbuddy-ai';
    const port = Number(options.cdpPort) || officialCdpPort(profileId);
    const home = options.home || os.homedir();
    const xdgData = clean(options.xdgDataHome) || clean((options.env || process.env).XDG_DATA_HOME) ||
      posixPath.join(home, '.local', 'share');
    const extensionAuth = posixPath.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    // 官方包（/opt/WorkBuddy/workbuddy）按 official 处理：数据源全部走 profiles.js 的
    // Linux 默认值，customTarget 保持 false，CDP 目标判定可用「标题兜底」，
    // 避免自定义目标下 targetHints 过严导致注入目标匹配不上。
    // 海外版/企业版副本路径与数据目录都不标准，按 enterprise 显式写全。
    const clientType = clean(options.clientType) || (ai ? 'enterprise' : 'official');
    if (clientType === 'official') {
      return validateTarget({
        schemaVersion: 1,
        clientType,
        profileId,
        binary,
        version: clean(options.version),
        processNames: [processName],
        cdp: { mode: 'argument', port },
      }, { platform });
    }
    // 海外版/企业版：Electron 的 userData 可能被 WORKBUDDY_CONFIG_DIR 或
    // --user-data-dir 重定向（本机海外版就是 $HOME/.config/workbuddy-ai），
    // 不能硬套 ~/.workbuddy-ai，必须按「含 workbuddy.db」探测真实数据根。
    const dataRoot = clean(options.dataRoot) || clean(process.env.WBSWITCH_TARGET_DATA_ROOT) || plat.pickLinuxDataRoot(
      plat.linuxDataRootCandidates(profileId, { home, env: options.env || process.env })
    );
    const authFile = clean(options.authFile) ||
      preferMigratedAuthFile(dataRoot, plat.linuxAuthFileFor(extensionAuth, profileId), posixPath);
    return validateTarget({
      schemaVersion: 1,
      clientType,
      profileId,
      binary,
      version: clean(options.version),
      processNames: [processName],
      dataRoot,
      authFile,
      sessionDb: posixPath.join(dataRoot, 'workbuddy.db'),
      modelsFile: posixPath.join(dataRoot, 'models.json'),
      apiHost: officialProfileDefaults(profileId).apiHost,
      // 归属提示必须能区分「同一应用的多个实例」。CN 与 AI 的可执行文件**同名**
      // （都叫 workbuddy），若把裸应用名写进 targetHints，海外版会把国内版的页面
      // 认成自己的注入目标，导致跨实例注入。改用「安装目录 + 端专属标记」，
      // 二者在 CN / AI 的页面 URL 之间互不包含。
      targetHints: [posixPath.dirname(binary), ai ? 'workbuddy-ai' : 'workbuddy-cn'].filter(Boolean),
      cdp: { mode: 'argument', port },
      capabilities: { accounts: true, sessions: true, models: true, theme: true, checkin: true },
    }, { platform });
  }
  // Keep accepting legacy cross-platform test/configuration paths ending in
  // .exe; real macOS app binaries use the branch below with their native name.
  if (platform === 'darwin' && !/\.exe$/i.test(processName)) {
    // macOS 路径必须始终用 posix 拼装：Windows 上默认 path 是 win32，
    // 用它 join 会产出 C:\ 风格路径，被 darwin 的绝对路径校验拒绝。
    const posixPath = path.posix;
    const profileId = clean(options.profileId) || 'workbuddy-cn';
    const port = Number(options.cdpPort) || officialCdpPort(profileId);
    const appName = posixPath.basename(binary.replace(/\/Contents\/MacOS\/[^/]+$/i, '')).replace(/\.app$/i, '');
    const home = options.home || os.homedir();
    const appSupport = posixPath.join(home, 'Library', 'Application Support');
    const extensionAuth = posixPath.join(appSupport, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
    const workbuddyRoot = posixPath.join(home, OFFICIAL_PROFILE_DEFAULTS[officialProfileKey(profileId)].dataDirName);
    const authFile = preferMigratedAuthFile(workbuddyRoot, findMacAuthFile(extensionAuth, appName, profileId), posixPath);
    let apiHost = officialProfileDefaults(profileId).apiHost;
    try {
      if (fs.existsSync(authFile)) {
        apiHost = apiHostFromAuth(JSON.parse(fs.readFileSync(authFile, 'utf8'))) || apiHost;
      }
    } catch (_) {}
    return validateTarget({
      schemaVersion: 1,
      clientType: 'enterprise',
      profileId,
      binary,
      version: clean(options.version),
      processNames: [processName],
      authFile,
      sessionDb: posixPath.join(workbuddyRoot, 'workbuddy.db'),
      modelsFile: posixPath.join(workbuddyRoot, 'models.json'),
      apiHost,
      targetHints: [appName].filter(Boolean),
      cdp: { mode: 'argument', port },
      capabilities: { accounts: true, sessions: true, models: true, theme: true, checkin: true },
    }, { platform });
  }
  const processNames = inferredProcessNames(binary, platform);
  const stem = processName.replace(/\.exe$/i, '').toLowerCase();
  const home = options.home || os.homedir();
  const localAppData = options.localAppData || (options.env || process.env).LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const dataRoot = path.join(home, `.${stem}`);
  const authDir = path.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  const authFile = preferMigratedAuthFile(dataRoot, findAuthFile(authDir, stem), path);
  let apiHost = '';
  if (authFile) {
    try { apiHost = apiHostFromAuth(JSON.parse(fs.readFileSync(authFile, 'utf8'))); } catch (_) {}
  }
  const profileId = clean(options.profileId) || 'workbuddy-cn';
  const port = Number(options.cdpPort) || (profileId === 'workbuddy-ai' ? 9233 : 9226);
  return validateTarget({
    schemaVersion: 1,
    clientType: 'enterprise',
    profileId,
    binary,
    version: clean(options.version),
    lockVersion: false,
    processNames,
    dataRoot,
    ...(authFile ? { authFile } : {}),
    sessionDb: path.join(dataRoot, 'workbuddy.db'),
    modelsFile: path.join(dataRoot, 'models.json'),
    ...(apiHost ? { apiHost } : {}),
    targetHints: [stem, apiHost ? new URL(apiHost).hostname : ''].filter(Boolean),
    cdp: { mode: 'environment', port },
    capabilities: { accounts: !!authFile, sessions: true, models: true, theme: true, checkin: false },
  }, { platform });
}

function buildOfficialTargetFromBinary(options = {}) {
  const platform = options.platform || process.platform;
  const pathApi = platformPath(platform);
  const binary = clean(options.binary);
  const profileId = clean(options.profileId) || 'workbuddy-cn';
  if (!binary || !isAbsolute(binary, platform)) throw new Error('请选择完整的 WorkBuddy .exe 路径');
  const acceptedNames = officialBinaryNames(profileId);
  if (!isOfficialBinaryName(profileId, pathApi.basename(binary))) {
    throw new Error(`当前安装包的官方客户端必须是 ${acceptedNames.join(' 或 ')}`);
  }
  const paths = officialProfilePaths(profileId, { ...options, platform });
  const defaults = officialProfileDefaults(profileId);
  const actualVersion = resolveOfficialInstallVersion(binary, { ...options, platform }) || clean(options.version);
  return validateTarget({
    schemaVersion: 1,
    clientType: 'official',
    profileId,
    binary,
    version: actualVersion,
    lockVersion: false,
    processNames: officialTargetProcessNames(binary, profileId, platform),
    dataRoot: paths.dataRoot,
    authFile: paths.authFile,
    sessionDb: paths.sessionDb,
    modelsFile: paths.modelsFile,
    apiHost: defaults.apiHost,
    targetHints: defaults.targetHints,
    cdp: defaults.cdp,
    capabilities: { accounts: pathExists(paths.authFile) },
  }, { platform });
}

function readWorkBuddyTarget({
  dataDir, profileId, env = process.env, platform = process.platform,
  home, localAppData, xdgDataHome, runningBinary, runningVersion,
} = {}) {
  const envBinary = clean(env.WBSWITCH_WORKBUDDY_BIN);
  const envVersion = clean(env.WBSWITCH_WORKBUDDY_VERSION);
  let target = null;
  if (dataDir) {
    try { target = JSON.parse(fs.readFileSync(targetFile(dataDir), 'utf8')); } catch (error) {
      if (!error || error.code !== 'ENOENT') return emptyTarget(true, 'file');
    }
  }
  if (target && typeof target !== 'object') return emptyTarget(true, 'file');
  const configuredProfile = target && clean(target.profileId || target.profile);
  if (configuredProfile && profileId && configuredProfile !== clean(profileId)) return emptyTarget(true, 'file');
  if (target && (target.schemaVersion || target.processName || target.processNames || target.dataRoot || target.apiHost || target.cdp)) {
    // 旧版本把官方客户端误写成企业版 target 时，按实际数据根原地自愈并尽力写回。
    const healed = healMisclassifiedEnterpriseTarget({ ...target }, {
      env, platform, home, localAppData, xdgDataHome,
    });
    const healedTarget = healed ? { ...target, ...healed } : { ...target };
    // 官方目标记录与自更新后的实际安装对齐；环境变量覆盖不是持久配置，不据此改写文件。
    // 一致时返回 null，不重复写盘。
    const envOverride = !!(envBinary || envVersion);
    const refreshed = envOverride ? null : refreshOfficialTargetFields(healedTarget, { platform, runningBinary, runningVersion });
    const persisted = refreshed ? { ...healedTarget, ...refreshed } : healedTarget;
    // 环境变量只覆盖本次读取结果；写回磁盘的 persisted 始终只来自文件本身。
    const merged = { ...persisted };
    if (envBinary) {
      merged.binary = envBinary;
      merged.processNames = inferredProcessNames(envBinary, platform);
      delete merged.processName;
    }
    if (envVersion) merged.version = envVersion;
    // 读取须容忍跨平台目标：Windows 管理机上可能读出为 macOS 客户端写入的
    // target（进程名非 .exe），按当前平台严格校验会误报；先按当前平台尝试，
    // 失败则按另一平台校验，仅平台相关约束（.exe / 绝对路径形态）被放宽。
    const validateOnAnyPlatform = (candidate) => {
      try {
        return { target: validateTarget(candidate, { platform }), platform };
      } catch (error) {
        const fallbackPlatform = platform === 'win32' ? 'darwin' : 'win32';
        if (fallbackPlatform === platform) throw error;
        return { target: validateTarget(candidate, { platform: fallbackPlatform }), platform: fallbackPlatform };
      }
    };
    const validated = validateOnAnyPlatform(merged).target;
    if (dataDir && (healed || refreshed)) {
      try {
        const stored = validateOnAnyPlatform(persisted);
        writeWorkBuddyTarget({
          dataDir,
          profileId: clean(profileId) || stored.target.profileId,
          target: stored.target,
          platform: stored.platform,
        });
      } catch (_) { /* 写回失败不影响本次读取 */ }
    }
    return { ...validated, configured: true, source: envBinary ? 'environment' : 'file' };
  }
  if (envBinary) return { configured: true, binary: envBinary, version: envVersion, source: 'environment' };
  if (!target) return emptyTarget();
  return {
    configured: true,
    binary: clean(target.binary || target.executable || target.path),
    version: envVersion || clean(target.version),
    source: 'file',
  };
}

function writeWorkBuddyTarget({ dataDir, profileId, target, platform = process.platform } = {}) {
  if (!dataDir) throw new Error('缺少 WorkDaddy 数据目录');
  const normalized = validateTarget(target, { platform });
  if (profileId && normalized.profileId !== profileId) throw new Error('客户端 profile 与当前 WorkDaddy 安装包不匹配');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = targetFile(dataDir);
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    if (!error || !['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    fs.copyFileSync(temporary, file);
    fs.unlinkSync(temporary);
  }
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  return normalized;
}

function removeWorkBuddyTarget({ dataDir } = {}) {
  if (!dataDir) return false;
  try { fs.unlinkSync(targetFile(dataDir)); return true; } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function cliValue(argv, name) {
  const index = argv.indexOf(name);
  if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
  const prefix = `${name}=`;
  const inline = argv.find((value) => typeof value === 'string' && value.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : '';
}

function configureFromInstaller(argv = process.argv.slice(2), options = {}) {
  if (!argv.includes('--configure')) throw new Error('缺少 --configure');
  const env = options.env || process.env;
  const profileId = clean(cliValue(argv, '--profile'));
  const binary = clean(cliValue(argv, '--binary'));
  const version = clean(cliValue(argv, '--version'));
  const dataDir = clean(cliValue(argv, '--data-dir'));
  const platform = clean(cliValue(argv, '--platform')) || clean(options.platform) || env.WBSWITCH_TARGET_PLATFORM || 'win32';
  const pathApi = platformPath(platform);
  const shared = {
    binary,
    version,
    profileId,
    home: options.home,
    localAppData: options.localAppData,
    xdgDataHome: options.xdgDataHome,
    env,
  };
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') throw new Error('仅支持 win32 / darwin / linux 客户端配置');
  if (platform !== 'win32') {
    const target = buildTargetFromBinary({
      ...shared,
      cdpPort: officialCdpPort(profileId),
      platform,
    });
    const saved = writeWorkBuddyTarget({ dataDir, profileId, target, platform });
    process.stdout.write(JSON.stringify({ ok: true, name: pathApi.basename(saved.binary), version: saved.version || '', clientType: saved.clientType }) + '\n');
    return saved;
  }
  const official = isOfficialBinaryName(profileId, pathApi.basename(binary));
  const target = official
    ? buildOfficialTargetFromBinary({ ...shared, platform: 'win32' })
    : buildTargetFromBinary({
      ...shared,
      cdpPort: profileId === 'workbuddy-ai' ? 9233 : 9226,
      platform: 'win32',
    });
  const saved = writeWorkBuddyTarget({ dataDir, profileId, target, platform: 'win32' });
  process.stdout.write(JSON.stringify({ ok: true, name: pathApi.basename(saved.binary), version: saved.version || '', clientType: saved.clientType }) + '\n');
  return saved;
}

function resolveFromConfig(argv = process.argv.slice(2)) {
  const profileId = clean(cliValue(argv, '--profile'));
  const dataDir = clean(cliValue(argv, '--data-dir'));
  if (!profileId || !dataDir) return '';
  const target = readWorkBuddyTarget({ dataDir, profileId, platform: process.platform });
  if (!target.configured || !target.binary) return '';
  process.stdout.write(target.binary + '\n');
  return target.binary;
}

if (require.main === module && process.argv.slice(2).includes('--resolve')) {
  try {
    resolveFromConfig();
  } catch (error) {
    process.stderr.write(String(error && error.message || error) + '\n');
    process.exitCode = 1;
  }
} else if (require.main === module && process.argv.slice(2).includes('--configure')) {
  try {
    configureFromInstaller();
  } catch (error) {
    process.stderr.write(String(error && error.message || error) + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  TARGET_FILE,
  apiHostFromAuth,
  buildOfficialTargetFromBinary,
  buildTargetFromBinary,
  configureFromInstaller,
  inferredProcessNames,
  officialBinaryNames,
  officialProfileDefaults,
  officialProfilePaths,
  officialTargetProcessNames,
  refreshOfficialTargetFields,
  resolveInstalledOfficialBinary,
  resolveOfficialInstallVersion,
  resolveFromConfig,
  readWorkBuddyTarget,
  removeWorkBuddyTarget,
  resolveWorkBuddyAuthFile,
  targetFile,
  validateProcessName,
  validateTarget,
  writeWorkBuddyTarget,
};
