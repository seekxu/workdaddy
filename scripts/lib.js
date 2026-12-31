/**
 * WorkBuddy 多账号切换器 - 共享逻辑
 *
 * 原理：WorkBuddy 桌面端的登录信息保存在
 *   ~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info
 * 其中 account.uid 是用户唯一 ID。本插件把该文件按 <uid>.info 分文件备份到稳定目录，
 * 切换登录时把对应备份复制回原文件即可。
 *
 * 环境变量（均可覆盖默认值）：
 *   WBSWITCH_AUTH_FILE  登录信息文件路径
 *   WBSWITCH_DATA_DIR   备份数据目录
 */
'use strict';

const { accountIdentity } = require('./account-identity');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { getProfile, profileDataDir, sharedDataDir, resolveWorkBuddyAuthFile } = require('./profiles.js');

const plat = require('./platform.js');
const { samePath } = plat;

const IS_WIN = plat.IS_WIN;
const IS_MAC = plat.IS_MAC;
const IS_LINUX = plat.IS_LINUX;

// 备份数据目录：macOS ~/Library/Application Support/WorkDaddy
//             Linux $XDG_CONFIG_HOME/WorkDaddy (~/.config/WorkDaddy)
//             Windows %APPDATA%\WorkDaddy
const PLATFORM_DATA_DIR = path.join(plat.appSupport, 'WorkDaddy');
// 旧版 HelloBuddy 目录只存在于 macOS 历史版本，仅 macOS 需要做隐式迁移
const LEGACY_DATA_DIR = IS_MAC
  ? path.join(os.homedir(), 'Library', 'Application Support', 'HelloBuddy')
  : null;

const { createWdCompatCore } = require('./wd-compat-core.js');
const wdCompatCore = createWdCompatCore({ IS_WIN, IS_MAC, PLATFORM_DATA_DIR, isLegacyDataDir });
const {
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
} = wdCompatCore;


function isLegacyDataDir(dataDir) {
  return !!LEGACY_DATA_DIR && samePath(dataDir, LEGACY_DATA_DIR);
}

// 登录凭据文件：<扩展数据根>/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info
//   macOS: ~/Library/Application Support/...   Windows: %LOCALAPPDATA%\...   Linux: ~/.local/share/...
// 正常路径已由 profile 给出；此处的兜底仅在 profile 未提供 authFile 时使用。
const ACTIVE_PROFILE = getProfile();
// 空字符串/纯空白的 WBSWITCH_AUTH_FILE 视为「未设置」：历史上把它当成显式路径会得到
// AUTH_FILE=''，daemon 里 currentAccount() 直接返回空、所有账号范围任务被隐藏，
// 排查时却只看到「登录信息文件: (未唯一确认)」。显式路径首尾空白也一并去掉。
const EXPLICIT_AUTH_FILE = String(process.env.WBSWITCH_AUTH_FILE == null ? '' : process.env.WBSWITCH_AUTH_FILE).trim();
const AUTH_FILE = EXPLICIT_AUTH_FILE
  ? EXPLICIT_AUTH_FILE
  : (ACTIVE_PROFILE.authFile === null ? null : (ACTIVE_PROFILE.authFile || path.join(
      plat.extensionAuth,
      'workbuddy-desktop.info'
    )));

const LOGOUT_MARKER = `${AUTH_FILE}.logged-out`;
const DYNAMIC_AUTH_DISCOVERY = ACTIVE_PROFILE.kind !== 'codebuddy' && !EXPLICIT_AUTH_FILE && !!ACTIVE_PROFILE.authFile && !!ACTIVE_PROFILE.capabilities.accounts;

// WorkBuddy 5.13 在宿主升级时把登录文件从 CodeBuddyExtension 迁到 <数据根>/auth/。
// AUTH_FILE 是 daemon 启动时解析的常量：如果客户端在 daemon 运行期间完成迁移，
// 继续读写旧位置会出现「切换显示成功、宿主账号没变」。这里在每次解析/切换前
// 重新探测迁移标记，把新位置作为当前登录位；旧目录仍保留用于读取历史备份。
function resolveAuthFileNow() {
  if (EXPLICIT_AUTH_FILE || ACTIVE_PROFILE.kind !== 'workbuddy' || !ACTIVE_PROFILE.dataRoot || !AUTH_FILE) return AUTH_FILE;
  try {
    const next = resolveWorkBuddyAuthFile(ACTIVE_PROFILE.dataRoot, AUTH_FILE);
    if (next && next !== AUTH_FILE && (fs.existsSync(next) || fs.existsSync(next + '.migrated'))) return next;
  } catch (_) { /* 路径不可读时保持启动时的解析结果 */ }
  return AUTH_FILE;
}

function sameDirectory(a, b) {
  return !!a && !!b && path.resolve(a) === path.resolve(b);
}

/** 当前登录位所在目录 + 旧版历史备份目录（迁移后两者都需要扫描）。 */
function authSearchDirs() {
  const dirs = [];
  for (const dir of [authDir(resolveAuthFileNow()), authDir(AUTH_FILE)]) {
    if (dir && !dirs.some((item) => sameDirectory(item, dir))) dirs.push(dir);
  }
  return dirs;
}

function authDir(file = resolveAuthFileNow()) {
  return file ? path.dirname(path.resolve(file)) : null;
}

/** 官方宿主写入的 <登录文件>.logged-out 是否仍然生效（未被更新的一轮登录覆盖）。
 *  标记比登录文件新（或文件已不存在）才代表当前处于主动退出；用户随后重新登录写入了
 *  更新的登录文件时，残留标记不再屏蔽宿主正在使用的新会话。 */
function isLogoutMarkerActive(file) {
  if (!file) return false;
  try {
    const marker = `${file}.logged-out`;
    if (!fs.existsSync(marker)) return false;
    if (!fs.existsSync(file)) return true;
    return fs.statSync(marker).mtimeMs >= fs.statSync(file).mtimeMs;
  } catch (_) {
    return false;
  }
}

/** 当前登录位的扫描目录：已迁移到 5.13 <数据根>/auth/ 后，旧目录只剩历史存档，
 *  不能再把旧目录里的残留 .info 当作「当前已登录」。 */
function currentAuthScanDirs() {
  const canonicalFile = resolveAuthFileNow();
  const migrated = !!(canonicalFile && AUTH_FILE && !samePath(canonicalFile, AUTH_FILE));
  return migrated ? [authDir(canonicalFile)] : authSearchDirs();
}

function safeAuthFileName(name) {
  const value = String(name || '');
  return value.length > 0 && value.length <= 255 && path.basename(value) === value &&
    !value.includes('\0') && !value.endsWith('.tmp') && /\.info$/i.test(value);
}

function normalizeAuthDomain(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    return url.origin.toLowerCase().replace(/\/$/, '');
  } catch (_) {
    return '';
  }
}

function tokenIssuerOrigin(accessToken) {
  try {
    const part = String(accessToken || '').split('.')[1];
    if (!part) return '';
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return normalizeAuthDomain(payload.iss);
  } catch (_) {
    return '';
  }
}

function profileHostAuthHosts(profile = ACTIVE_PROFILE) {
  const explicit = profile && Array.isArray(profile.hostAuthHosts) ? profile.hostAuthHosts : [];
  const values = explicit.length ? explicit : [profile && profile.authApiHost, profile && profile.apiHost];
  const hosts = [];
  for (const value of values) {
    const host = authOriginHost(value);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

function allowedAuthOrigins(profile = ACTIVE_PROFILE) {
  const origins = new Set();
  const explicitHosts = Array.isArray(profile.hostAuthHosts) && profile.hostAuthHosts.length
    ? profileHostAuthHosts(profile)
    : [];
  if (explicitHosts.length) {
    for (const host of explicitHosts) origins.add(`https://${host}`);
    return origins;
  }
  const profileOrigin = normalizeAuthDomain(profile.apiHost);
  if (profileOrigin) origins.add(profileOrigin);
  if (profile.region === 'cn') {
    origins.add('https://www.workbuddy.cn');
    origins.add('https://www.codebuddy.cn');
    // 国内版新版 Keycloak issuer；保留旧域名以兼容已有账号备份。
    origins.add('https://copilot.tencent.com');
  } else if (profile.region === 'intl') {
    origins.add('https://www.workbuddy.ai');
    origins.add('https://www.codebuddy.ai');
  }
  return origins;
}

// 官方不同版本写进 auth.domain 的域名并不统一（www./不带 www/子域/区域域名），
// 精确 origin 相等会把同一客户端的登录文件判成「外来文件」。这里按当前产品声明的
// 登录域根做后缀匹配：只接受该产品自己的根域及其子域，跨产品与跨区域一律拒绝。
const AUTH_ORIGIN_REGION_DOMAINS = {
  cn: ['workbuddy.cn', 'codebuddy.cn', 'copilot.tencent.com'],
  intl: ['workbuddy.ai', 'codebuddy.ai'],
};

function authOriginHost(origin) {
  const normalized = normalizeAuthDomain(origin);
  if (!normalized) return '';
  try { return new URL(normalized).hostname.toLowerCase().replace(/\.$/, ''); } catch (_) { return ''; }
}

function authOriginSuffixDomains(profile = ACTIVE_PROFILE) {
  if (profile && Array.isArray(profile.hostAuthHosts) && profile.hostAuthHosts.length) {
    const roots = [];
    for (const host of profileHostAuthHosts(profile)) {
      const bare = host.replace(/^www\./, '');
      if (bare && !roots.includes(bare)) roots.push(bare);
    }
    return roots;
  }
  return AUTH_ORIGIN_REGION_DOMAINS[profile.region === 'intl' ? 'intl' : 'cn'];
}

function isAllowedAuthOrigin(origin, profile = ACTIVE_PROFILE) {
  const host = authOriginHost(origin);
  if (!host) return false;
  const allowedHosts = new Set([...allowedAuthOrigins(profile)].map(authOriginHost).filter(Boolean));
  if (allowedHosts.has(host)) return true;
  // www 前缀在官方域名里可省略/互换，统一按裸域比较。
  const bare = host.replace(/^www\./, '');
  if (allowedHosts.has(bare)) return true;
  for (const base of authOriginSuffixDomains(profile)) {
    if (bare === base || bare.endsWith(`.${base}`)) return true;
  }
  return false;
}

/** 明确属于「另一个区域」的域名（CN 读到 .ai / 国际版读到 .cn）：跨区文件一律不认。 */
function isOtherRegionAuthOrigin(origin, profile = ACTIVE_PROFILE) {
  const host = authOriginHost(origin);
  if (!host) return false;
  const bare = host.replace(/^www\./, '');
  const others = AUTH_ORIGIN_REGION_DOMAINS[profile.region === 'intl' ? 'cn' : 'intl'];
  return others.some((base) => bare === base || bare.endsWith(`.${base}`));
}

function isCanonicalAuthFile(file) {
  return !!(file && samePath(file, resolveAuthFileNow()));
}

function tokenLooksExpired(token, auth) {
  const now = Date.now();
  const rawExpiry = Number(auth && (auth.expiresAt || auth.expires_at || auth.expiresAtMs));
  if (Number.isFinite(rawExpiry) && rawExpiry > 0) {
    const ms = rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry;
    if (ms <= now) return true;
  }
  const part = String(token || '').split('.')[1];
  if (!part) return false;
  try {
    const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return Number.isFinite(Number(payload.exp)) && Number(payload.exp) * 1000 <= now;
  } catch (_) {
    return false;
  }
}

function wdCompatPlaintextToken(candidate, uid) {
  const json = candidate && typeof candidate === 'object' ? candidate : null;
  if (!json) return null;
  const acct = json.account && typeof json.account === 'object' ? json.account : null;
  if (!acct || accountIdentity(acct) !== uid) return null;
  const auth = json.auth && typeof json.auth === 'object' ? json.auth : {};
  const token = auth.accessToken ?? auth.access_token ?? auth.token;
  if (typeof token !== 'string' || token.length < 20 || isWbEncryptedEnvelope(token)) return null;
  if (tokenLooksExpired(token, auth)) return null;
  return { token, authDomain: normalizeAuthDomain(auth.domain || auth.issuer || ''), file: candidate.file };
}

/**
 * 取钥失败时的只读降级：从 WBSWITCH_AUTH_FILE、当前/旧 auth 目录、新版
 * <数据根>/auth、以及本产品 accounts/ 备份里寻找同一 uid 的明文 token。
 * 只在 token 未过期且 uid 完全一致时使用；不会把明文写回任何文件。
 */
function wdCompatPlaintextCredentialFallback(uid, options = {}) {
  const accountUid = String(uid || '').trim();
  if (!accountUid) return null;
  const files = [];
  const add = (file) => {
    if (!file) return;
    const resolved = path.resolve(file);
    if (!files.includes(resolved)) files.push(resolved);
  };
  add(options.file);
  add(EXPLICIT_AUTH_FILE);
  add(AUTH_FILE);
  const explicitFiles = Array.isArray(options.files) ? options.files : null;
  if (explicitFiles) {
    explicitFiles.forEach(add);
  } else {
    for (const dir of authSearchDirs()) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) { continue; }
      for (const name of names.filter(safeAuthFileName).slice(0, 80)) add(path.join(dir, name));
    }
    try {
      const dataRoot = ACTIVE_PROFILE.dataRoot;
      if (dataRoot) {
        const authRoot = path.join(dataRoot, 'auth');
        for (const name of fs.readdirSync(authRoot).filter(safeAuthFileName).slice(0, 80)) add(path.join(authRoot, name));
      }
    } catch (_) {}
    try {
      const accounts = path.join(defaultDataDir(), 'accounts');
      add(path.join(accounts, `${accountUid}.info`));
      for (const name of fs.readdirSync(accounts).filter(safeAuthFileName).slice(0, 80)) add(path.join(accounts, name));
    } catch (_) {}
  }
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const candidate = wdCompatPlaintextToken({ ...JSON.parse(fs.readFileSync(file, 'utf8')), file }, accountUid);
      if (candidate) return candidate;
    } catch (_) { /* 单份文件损坏不影响其他来源 */ }
  }
  return null;
}

function authRecordFromJson(file, json, { strict = DYNAMIC_AUTH_DISCOVERY, canonical = undefined } = {}) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const acct = json.account || (Array.isArray(json.accounts) && json.accounts[0]) || null;
  if (!acct || !acct.uid) return null;
  const auth = json.auth && typeof json.auth === 'object' ? json.auth : {};
  const rawToken = auth.accessToken ?? auth.access_token ?? auth.token;
  // [wd-compat] 信封对象不能 String()——避免 "[object Object]" 污染 issuer 校验
  let accessToken = wdCompatAuthToken(auth);
  const encryptedToken = isWbEncryptedEnvelope(rawToken);
  const authDomain = normalizeAuthDomain(auth.domain || auth.issuer || '');
  // 取钥失败时 token 仍是信封：只读降级到同 uid 的明文备份（auth/、accounts/、
  // WBSWITCH_AUTH_FILE），避免 currentAccount 直接变空、authFile 丢失。
  // 只在确实发生过取钥失败/密钥不匹配时扫描，正常解密路径不额外读目录。
  const fallback = !accessToken && (WD_COMPAT.keyFailAt > 0 || WD_COMPAT.keyMismatchAt > 0)
    ? wdCompatPlaintextCredentialFallback(acct.uid, { file })
    : null;
  if (fallback) accessToken = fallback.token;
  const authIssuer = tokenIssuerOrigin(accessToken);
  let credentialVerified = !!accessToken;
  let degradedReason = '';
  if (strict) {
    if (!wdCompatHasAuthCredential(auth)) return null;
    // issuer 只有在 token 可解密时才拿得到；它和明文 domain 一样属于「来源证据」，
    // 判断跨区域时必须两边都看，否则「domain 进了信封 + token 属另一区」会被误降级。
    if (isOtherRegionAuthOrigin(authDomain) || isOtherRegionAuthOrigin(authIssuer)) return null;
    const originOk = [authDomain, authIssuer].some((origin) => isAllowedAuthOrigin(origin));
    if (!originOk) {
      // 剩下两种可能：domain 也进了加密信封（取钥失败），或官方换了新域名而本版本
      // 还不认识。此时不能把官方固定登录文件一起丢掉：那一丢就等于当前账号未知，
      // 面板里所有带账号范围的任务会集体消失、定时器也不再调度。固定文件本身属于
      // 当前 profile，允许降级为「账号已确认、凭据不可用」，并让上层显式提示。
      const canonicalFile = canonical === undefined ? isCanonicalAuthFile(file) : canonical === true;
      if (!canonicalFile) return null;
      credentialVerified = false;
      degradedReason = authDomain ? 'origin-unrecognized' : 'token-undecryptable';
    } else if (!accessToken) {
      // domain 是明文、token 仍在信封里（5.6–5.11 常见）：来源可确认，但凭据用不了。
      // 这种情况必须标成 degraded，否则 /api/status 会给出「degraded:false 且
      // tokenUsable:false」的自相矛盾诊断，面板也不会提示「登录后恢复」。
      credentialVerified = false;
      degradedReason = 'token-undecryptable';
    }
  }
  return {
    uid: String(acct.uid),
    nickname: wdCompatText(acct.nickname),
    uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '',
    phone: wdCompatText(acct.phoneNumber),
    type: typeof acct.type === 'string' ? acct.type : '',
    enterpriseId: String(acct.enterpriseId || '').trim(),
    accountId: accountIdentity(acct),
    raw: json,
    file,
    authFileName: file ? path.basename(file) : '',
    authDomain,
    authIssuer,
    tokenEncrypted: encryptedToken,
    tokenUsable: !!accessToken,
    credentialSource: fallback ? 'fallback' : (accessToken ? 'current' : ''),
    fallbackAuthFile: fallback ? path.basename(fallback.file) : '',
    credentialVerified,
    degradedReason,
    lastLogin: acct.lastLogin === true,
    lastRefreshTime: Number(auth.lastRefreshTime) || 0,
  };
}

function parseAuthFile(file, options = {}) {
  if (!file || !fs.existsSync(file)) return null;
  // 官方已主动退出（.logged-out 生效）：残留登录文件不代表当前已登录，任何入口都不得
  // 再把它解析成当前账号/可用备份来源，否则假退出后旧账号会被当幽灵账号继续备份/迁移。
  if (isLogoutMarkerActive(file)) return null;
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    // [wd-compat] 5.6+ 字段信封读取端解密；options.keyProvider 只在诊断/测试里注入。
    wdCompatDecryptAuthJson(json, options);
    return authRecordFromJson(file, json, options);
  } catch (_) {
    return null;
  }
}

function parseAuthJson(json, options = {}) {
  json = wdCompatDecryptAuthJson(json, options); // [wd-compat]
  return authRecordFromJson(null, json, { ...options, canonical: false });
}

/**
 * Normalize a user-supplied account JSON without destroying encrypted fields.
 * Validation runs on a deep clone because parseAuthJson may decrypt in place.
 */
function normalizeAccountImportJson(candidate) {
  const source = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : null;
  if (!source) return null;
  const acct = source.account && typeof source.account === 'object' ? source.account : source;
  const auth = source.auth && typeof source.auth === 'object' ? source.auth : null;
  const uid = String(acct && acct.uid || '').trim();
  const rawToken = auth && (auth.accessToken ?? auth.access_token ?? auth.token);
  const accessToken = typeof rawToken === 'string' ? rawToken.trim() : rawToken;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return null;
  if (!(typeof accessToken === 'string' ? accessToken : isWbEncryptedEnvelope(accessToken))) return null;
  const normalized = {
    account: { ...acct, uid },
    auth: { ...auth, accessToken },
  };
  let authRecord;
  try {
    authRecord = parseAuthJson(JSON.parse(JSON.stringify(normalized)));
  } catch (_) {
    return null;
  }
  return authRecord && authRecord.uid === uid ? { uid, normalized, authRecord } : null;
}

function listAuthRecords() {
  if (!AUTH_FILE) return [];
  if (!DYNAMIC_AUTH_DISCOVERY) {
    const file = resolveAuthFileNow();
    // 官方已主动退出的登录位不能继续解析成「当前已登录」。
    const record = file && !isLogoutMarkerActive(file) ? parseAuthFile(file, { strict: false }) : null;
    return record ? [record] : [];
  }
  const records = [];
  const seen = new Set();
  for (const dir of currentAuthScanDirs()) {
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names.filter(safeAuthFileName)) {
      const file = path.join(dir, name);
      // 有效退出标记说明宿主当前未登录：残留旧文件不是当前会话。
      if (isLogoutMarkerActive(file)) continue;
      const key = path.resolve(file);
      if (seen.has(key)) continue;
      seen.add(key);
      const record = parseAuthFile(file);
      if (record) records.push(record);
    }
  }
  return records;
}

/**
 * 从「已解析的记录列表」里挑出当前登录文件（纯函数，便于用合成记录锁定判定顺序）。
 * reason 取值：unique / canonical / canonical-degraded / last-login / conflict / no-records。
 * degraded 表示账号已确认但凭据（token）不可用——上层必须显式提示，不能当成未登录。
 */
function resolveAuthRecords(records, canonicalFile = resolveAuthFileNow()) {
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  if (!list.length) return { file: null, record: null, ambiguous: false, reason: 'no-records', degraded: false, recordCount: 0 };
  const count = list.length;
  if (count === 1) {
    return { file: list[0].file, record: list[0], ambiguous: false, reason: 'unique', degraded: !!list[0].degradedReason, recordCount: count };
  }
  // 官方固定文件（workbuddy-desktop.info / workbuddy-desktop-ai.info）是官方实际读取的
  // 当前登录文件：多份历史备份可能都残留 lastLogin 标记，只有固定文件是可信的「当前」。
  // 固定文件有效时优先采用，避免被历史标记拖入 ambiguous 而拒绝切换/备份。
  const canonical = canonicalFile
    ? list.find((record) => record.file && path.resolve(record.file) === path.resolve(canonicalFile))
    : null;
  if (canonical) {
    return {
      file: canonical.file,
      record: canonical,
      ambiguous: false,
      reason: canonical.degradedReason ? 'canonical-degraded' : 'canonical',
      degraded: !!canonical.degradedReason,
      recordCount: count,
    };
  }
  const marked = list.filter((record) => record.lastLogin);
  if (marked.length === 1) {
    return { file: marked[0].file, record: marked[0], ambiguous: false, reason: 'last-login', degraded: !!marked[0].degradedReason, recordCount: count };
  }
  return { file: null, record: null, ambiguous: true, reason: 'conflict', degraded: false, recordCount: count, records: list };
}

function resolveCurrentAuth() {
  const canonicalFile = resolveAuthFileNow();
  if (!DYNAMIC_AUTH_DISCOVERY) {
    const record = canonicalFile && !isLogoutMarkerActive(canonicalFile)
      ? parseAuthFile(canonicalFile, { strict: false })
      : null;
    // 显式路径 / CodeDaddy 不做 strict 校验，但「账号在、凭据用不了」仍然要如实上报，
    // 否则诊断里会出现 degraded:false + tokenUsable:false 的组合。
    const degraded = !!(record && record.tokenUsable === false);
    return {
      file: canonicalFile,
      record,
      ambiguous: false,
      reason: canonicalFile ? 'explicit' : 'unconfigured',
      degraded,
      degradedReason: degraded ? 'token-undecryptable' : '',
      recordCount: canonicalFile ? 1 : 0,
    };
  }
  return resolveAuthRecords(listAuthRecords(), canonicalFile);
}

/** /api/status 与启动日志共用的登录解析摘要；不含任何令牌内容。 */
function authResolutionSummary() {
  const resolution = resolveCurrentAuth();
  const record = resolution.record || null;
  const records = Array.isArray(resolution.records) ? resolution.records : (record ? [record] : []);
  const encryptedRecords = records.filter((item) => item.tokenEncrypted && !item.tokenUsable).length;
  const fallbackRecords = records.filter((item) => item.credentialSource === 'fallback').length;
  let authFileCount = records.length;
  if (!authFileCount && (resolution.reason === 'conflict' || resolution.reason === 'no-records')) {
    for (const dir of authSearchDirs()) {
      try { authFileCount += fs.readdirSync(dir).filter(safeAuthFileName).length; } catch (_) {}
    }
  }
  return {
    file: resolution.file || null,
    fileName: resolution.file ? path.basename(resolution.file) : '',
    ambiguous: !!resolution.ambiguous,
    degraded: !!resolution.degraded,
    degradedReason: (record && record.degradedReason) || resolution.degradedReason || '',
    reason: resolution.reason || '',
    uid: record ? String(record.accountId || record.uid || '') : '',
    rawUid: record ? String(record.uid || '') : '',
    tokenUsable: !!(record && record.tokenUsable),
    recordCount: Number(resolution.recordCount) || 0,
    authFileCount,
    encryptedRecordCount: encryptedRecords,
    fallbackRecordCount: fallbackRecords,
    key: wdCompatKeyState(),
  };
}

function currentAuthFile() {
  return resolveCurrentAuth().file;
}

function resolveLogoutAuth() {
  const resolution = resolveCurrentAuth();
  if (resolution.file || resolution.ambiguous || !DYNAMIC_AUTH_DISCOVERY) return resolution;
  // 假退出已删掉登录文件，扫码取消后可以再次打开登录页。仅在没有未标记退出的 info 文件时
  // 使用官方固定路径；未知/损坏文件仍拒绝猜测。
  try {
    const hasActiveFile = currentAuthScanDirs().some((dir) => {
      try {
        return fs.readdirSync(dir).some((name) => {
          if (!safeAuthFileName(name)) return false;
          return !isLogoutMarkerActive(path.join(dir, name));
        });
      } catch (_) {
        return false;
      }
    });
    if (!hasActiveFile) {
      // 未登录回归的落点必须是当前最新登录位（5.13 迁移后的 <数据根>/auth/），
      // 用启动常量会把假退出的删除/退出标记写到旧目录，宿主重新打开后仍读到旧文件。
      return { file: resolveAuthFileNow() || AUTH_FILE, record: null, ambiguous: false };
    }
  } catch (_) { /* 不把权限或路径错误当成未登录 */ }
  return resolution;
}

function defaultDataDir() {
  // 旧版 launchd 可能把 WBSWITCH_DATA_DIR 设成 HelloBuddy；新版本始终落到 WorkDaddy，
  // 避免旧服务被新 daemon 拉起后继续写入旧目录。
  const configured = process.env.WBSWITCH_DATA_DIR;
  return configured && !isLegacyDataDir(configured) ? configured : profileDataDir(ACTIVE_PROFILE);
}

function accountsDir(dataDir) {
  return path.join(dataDir, 'accounts');
}
function metaFile(dataDir) {
  return path.join(dataDir, 'meta.json');
}


function checkinDisplayValue(record, today) {
  if (!record || !today || record.date !== today || !record.ok || record.inactive) return null;
  return { ok: true, already: !!record.already, code: record.code, message: record.message };
}


function metaIntegrityError(file, error, detail) {
  const wrapped = new Error(
    detail + ' ' + file + ' 请先备份并修复或恢复该文件 WorkDaddy 已停止本次操作 未覆盖原文件'
  );
  wrapped.code = error && error.code ? error.code : 'EINVALIDMETA';
  wrapped.path = file;
  wrapped.metaPath = file;
  wrapped.cause = error;
  return wrapped;
}

function readMeta(dataDir) {
  const file = metaFile(dataDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // 只有文件不存在才代表首次运行；权限、I/O 等错误必须显式失败，不能伪装成空配置。
    if (error && error.code === 'ENOENT') return { accounts: {} };
    throw metaIntegrityError(file, error, '无法读取元数据');
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch (error) {
    throw metaIntegrityError(file, error, '元数据 JSON 损坏');
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw metaIntegrityError(file, null, '元数据 JSON 顶层必须是对象');
  }
  if (!meta.accounts || typeof meta.accounts !== 'object' || Array.isArray(meta.accounts)) meta.accounts = {};
  return meta;
}

// meta.json 是整个应用的中枢配置。断电后若主文件损坏但备份目录里还有一份
// 可解析的 meta，启动时自动把它恢复回来，避免用户卡在「元数据损坏」走不动。
// 损坏的原文件先原样留存为 .corrupt-<时间戳>，不覆盖任何证据。
function metaLastGoodFile(dataDir) {
  return path.join(dataDir, 'meta.json.last-good');
}

// 区分「不存在 / 读不了（权限、I/O）/ 能读但内容损坏 / 有效」：只有内容损坏
// 才允许用备份恢复覆盖，权限或 I/O 错误必须原样保留文件并如实返回原因。
function inspectMetaCandidate(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { exists: false, readable: false, valid: false, mtimeMs: 0, errorCode: '' };
    }
    return { exists: true, readable: false, valid: false, mtimeMs: 0, errorCode: (error && error.code) || 'EIO' };
  }
  const mtimeMs = Number(stat && stat.mtimeMs) || 0;
  if (!stat || !stat.isFile()) {
    return { exists: true, readable: false, valid: false, mtimeMs, errorCode: 'EINVAL' };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { exists: true, readable: false, valid: false, mtimeMs, errorCode: (error && error.code) || 'EIO' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { exists: true, readable: true, valid: false, mtimeMs, errorCode: '' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, readable: true, valid: false, mtimeMs, errorCode: '' };
  }
  if (!parsed.accounts || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) {
    return { exists: true, readable: true, valid: false, mtimeMs, errorCode: '' };
  }
  return { exists: true, readable: true, valid: true, raw, meta: parsed, mtimeMs, errorCode: '' };
}

function recoverCorruptMetaFromBackup(dataDir) {
  const mf = metaFile(dataDir);
  const current = inspectMetaCandidate(mf);
  if (!current.exists) return { recovered: false, reason: 'missing' };
  if (!current.readable) return { recovered: false, reason: 'unreadable', code: current.errorCode || '' };
  if (current.valid) return { recovered: false, reason: 'valid' };
  // 候选按 mtime 取最新；同样新时保持原有优先级（共享池备份在后备 last-good 之前）。
  const candidates = [
    path.join(dataDir, 'shared-pool-backup', 'meta.json'),
    metaLastGoodFile(dataDir),
  ];
  const validCandidates = [];
  candidates.forEach((file, index) => {
    const info = inspectMetaCandidate(file);
    if (info.valid) validCandidates.push({ file, index, raw: info.raw, mtimeMs: info.mtimeMs });
  });
  validCandidates.sort((left, right) => (right.mtimeMs - left.mtimeMs) || (left.index - right.index));
  const chosen = validCandidates[0];
  if (!chosen) return { recovered: false, reason: 'no-valid-backup' };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const corruptCopy = mf + '.corrupt-' + stamp;
  try { fs.copyFileSync(mf, corruptCopy); } catch (_) {}
  replaceFileWithRetry(mf, chosen.raw, 0o600);
  try { fs.chmodSync(mf, 0o600); } catch (_) {}
  try {
    const lastGood = metaLastGoodFile(dataDir);
    if (path.resolve(chosen.file) !== path.resolve(lastGood)) {
      fs.copyFileSync(mf, lastGood);
      try { fs.chmodSync(lastGood, 0o600); } catch (_) {}
    }
  } catch (_) {}
  invalidateAutoCopyConfigCache(dataDir);
  return { recovered: true, from: chosen.file, corruptCopy };
}

// autoCopy 配置的指纹缓存挂在 writeMeta 之后失效：mtime+size 在粗粒度文件系统
// （exFAT/SMB 常见 10ms~2s）上可能两次写完全相同，缓存会一直返回旧值。
// 用钩子而不是直接引用缓存变量，避免 writeMeta 依赖后面才声明的 const。
let invalidateAutoCopyConfigCacheHook = null;

function writeMeta(dataDir, meta, options) {
  // 即使调用方绕过 readMeta，也不能用新内容静默覆盖损坏或不可读的元数据。
  // 同一同步调用栈内刚 readMeta 成功并持有解析结果的读改写路径（如
  // mutateAutoCopyConfig）可传 { verified: true } 跳过二次解析；其余直接写入
  // 必须继续校验，损坏或不可读时抛错且不覆盖原文件。
  const verified = !!(options && options.verified === true);
  if (!verified) readMeta(dataDir);
  ensureDirs(dataDir);
  const mf = metaFile(dataDir);
  // 必须先 fsync 临时文件再 rename：否则断电/崩溃后 NTFS 可能留下
  // 「文件名已就位、内容全是 NUL」的 meta.json，整个应用随之瘫痪。
  replaceFileWithRetry(mf, JSON.stringify(meta, null, 2), 0o600);
  try { fs.chmodSync(mf, 0o600); } catch (_) {}
  // 每次成功写入后刷新 last-good：下一次主文件损坏时能回到最近一份有效配置。
  // 用 copy 而不是再走一次 rename，保持一次写盘只替换 meta.json 一次。
  try {
    const lastGood = metaLastGoodFile(dataDir);
    fs.copyFileSync(mf, lastGood);
    try { fs.chmodSync(lastGood, 0o600); } catch (_) {}
  } catch (_) {}
  // rename 成功之后才失效：写失败时磁盘仍是旧值，缓存也该保持旧值。
  if (invalidateAutoCopyConfigCacheHook) invalidateAutoCopyConfigCacheHook(dataDir);
}

const { createAutoCopyConfig } = require('./auto-copy-config.js');
const autoCopyConfig = createAutoCopyConfig({ fs, path, crypto, metaFile, readMeta, writeMeta });
const {
  readSharedSessionPool,
  writeSharedSessionPool,
  canonicalWorkspace,
  spacePathKey,
  emptySpaceIndex,
  buildSpaceIndex,
  isHiddenEmptySeedSpace,
  resolveSessionSpace,
  ensureAutoCopyMeta,
  getAutoCopyConfigStats,
  invalidateAutoCopyConfigCache,
  readAutoCopyConfig,
  mutateAutoCopyConfig,
  setAutoCopySessionMemberAndMapping,
  getAutoCopyRules,
  dedupeAutoCopySessionRows,
  setAutoCopyAllSessions,
  setAutoCopySettings,
  isAutoCopySessionSelected,
  setAutoCopyMode,
  setAutoCopyTargets,
  resolveAutoCopyTargets,
  autoCopyTargetAllows,
  setAutoCopyRule,
  getAutoCopySession,
  getAutoCopySessionMembers,
  getAutoCopySessionMemberRecords,
  selectLatestAutoCopyMember,
  ensureAutoCopySessions,
  ensureAutoCopySession,
  normalizeAutoCopyLineages,
  mergeAutoCopyLineages,
  addAutoCopySessionMember,
  removeAutoCopySessionMember,
  moveAutoCopySession,
  removeAutoCopyLineageMembers,
  pruneAutoCopyStaleEntries,
  adoptAutoCopySessions,
  removeAutoCopySession,
  recordSessionDeletion,
  isAutoCopyTargetExcluded,
  clearAutoCopyDeletionExclusions,
  releaseSessionDeletionLineage,
  collectLineageMembersForDelete,
  removeAutoCopyAccount,
  getAutoCopyMapping,
  getAutoCopyMappings,
  migrateAutoCopyTargetRevisions,
  setAutoCopyMapping,
  deleteAutoCopyMapping,
} = autoCopyConfig;
if (typeof invalidateAutoCopyConfigCacheHook !== 'undefined') {
  invalidateAutoCopyConfigCacheHook = (dataDir) => autoCopyConfig.invalidateAutoCopyConfigCache(dataDir);
}

function logFile(dataDir) {
  return path.join(dataDir, 'daemon.log');
}
function migrateAccountIdentities(dataDir) {
  const dir = accountsDir(dataDir);
  let names;
  try { names = fs.readdirSync(dir).filter(name => name.endsWith('.info')); } catch (_) { return; }
  let meta = null;
  for (const name of names) {
    const file = path.join(dir, name);
    const info = parseAuthFile(file, { strict: false });
    if (!info || name !== info.uid + '.info' || info.accountId === info.uid) continue;
    const target = path.join(dir, info.accountId + '.info');
    // Keep a pre-existing scoped backup and preserve the old bytes for recovery.
    if (fs.existsSync(target)) fs.renameSync(file, file + '.legacy.' + crypto.randomUUID());
    else fs.renameSync(file, target);
    if (!meta) meta = readMeta(dataDir);
    rememberAccountIdentity(meta, info.uid, info.accountId);
    meta.accounts[info.accountId] = Object.assign({}, meta.accounts[info.uid], meta.accounts[info.accountId], {
      uid: info.accountId, rawUid: info.uid, type: info.type, enterpriseId: info.enterpriseId,
    });
    delete meta.accounts[info.uid];
    // Historical uid-only session links have no reliable login-context owner.
    // Retain a recovery snapshot, then retire just this owner's links so a later
    // personal login cannot silently inherit the enterprise's synchronization.
    if (meta.autoCopy) {
      if (!meta.retiredAccountSyncRules) meta.retiredAccountSyncRules = {};
      if (!meta.retiredAccountSyncRules[info.accountId]) meta.retiredAccountSyncRules[info.accountId] = JSON.parse(JSON.stringify(meta.autoCopy));
      const config = ensureAutoCopyMeta(meta);
      delete config.sessionIndex[info.uid];
      for (const lineage of Object.values(config.sessions)) {
        lineage.members = (lineage.members || []).filter(member => member.uid !== info.uid);
      }
      for (const key of Object.keys(config.copies)) {
        try { if (JSON.parse(key)[1] === info.uid) delete config.copies[key]; } catch (_) {}
      }
    }
  }
  if (meta) writeMeta(dataDir, meta);
}

function backupPath(dataDir, uid) {
  return path.join(accountsDir(dataDir), `${uid}.info`);
}

/** WorkBuddy ignores auth files while this marker exists; retire it after a switch. */
function retireLogoutMarker(log = () => {}, file = AUTH_FILE) {
  const marker = file ? `${file}.logged-out` : LOGOUT_MARKER;
  if (!marker || !fs.existsSync(marker)) return false;
  try {
    const retired = `${marker}.retired.${process.pid}.${Date.now()}`;
    fs.renameSync(marker, retired);
    try {
      fs.unlinkSync(retired);
    } catch (_) {
      // A leftover retired marker is harmless and keeps the operation recoverable.
    }
    log('[switch] 已清理 WorkBuddy 登录退出标记');
    return true;
  } catch (e) {
    // 只有 macOS 能用 osascript 委托 GUI 会话清理；Windows 目录本就可写，
    // Linux 无 osascript，两者都如实报错而不是走注定失败的回退。
    if (!IS_MAC) {
      throw new Error(`清理登录退出标记失败(${e.code || ''}): ${(e.message || e).toString().slice(0, 200)}`);
    }
    // WorkBuddy may launch the daemon in a sandbox that cannot unlink auth files.
    try {
      const { execFileSync } = require('child_process');
      const markerQ = marker.replace(/"/g, '\\"');
      execFileSync('osascript', ['-e', `do shell script "rm -f \\\"${markerQ}\\\""`], {
        timeout: 15000,
        stdio: 'pipe',
      });
      // 校验的必须是刚清理的那个标记：切换可能写的是 profile/profile 固定文件之外的
      // 目标（retireLogoutMarker(log, target)），核对 LOGOUT_MARKER 会误报仍存在。
      if (fs.existsSync(marker)) throw new Error('标记仍然存在');
      log('[switch] 已通过系统授权清理 WorkBuddy 登录退出标记');
      return true;
    } catch (e2) {
      throw new Error(`清理登录退出标记失败: ${(e2.message || e2).toString().slice(0, 200)}`);
    }
  }
}

/**
 * 兼容旧版账号备份：把 HelloBuddy/accounts 中尚未存在于 WorkDaddy 的账号复制过来。
 * 只对平台默认 WorkDaddy 目录执行，显式自定义数据目录不做隐式迁移。
 * 源目录和文件均保留，重复调用幂等。
 */
function migrateLegacyDataDir(dataDir, log = () => {}) {
  // 旧版 HelloBuddy 目录仅存在于 macOS；其他平台直接跳过（LEGACY_DATA_DIR 为 null）
  if (!LEGACY_DATA_DIR || !samePath(dataDir, PLATFORM_DATA_DIR)) {
    return { migrated: 0, skipped: 0, source: null, target: dataDir };
  }

  const sourceAccounts = accountsDir(LEGACY_DATA_DIR);
  if (!fs.existsSync(sourceAccounts)) {
    return { migrated: 0, skipped: 0, source: LEGACY_DATA_DIR, target: dataDir };
  }

  let names;
  try {
    names = fs
      .readdirSync(sourceAccounts)
      .filter((name) => name.endsWith('.info') && !name.endsWith('.tmp'));
  } catch (_) {
    return { migrated: 0, skipped: 0, source: LEGACY_DATA_DIR, target: dataDir };
  }

  const targetAccounts = accountsDir(dataDir);
  fs.mkdirSync(targetAccounts, { recursive: true, mode: 0o700 });
  let migrated = 0;
  let skipped = 0;
  for (const name of names) {
    const source = path.join(sourceAccounts, name);
    const target = path.join(targetAccounts, name);
    if (fs.existsSync(target)) {
      skipped += 1;
      continue;
    }
    try {
      fs.copyFileSync(source, target);
      fs.chmodSync(target, 0o600);
      migrated += 1;
    } catch (e) {
      log(`[migration] 迁移账号 ${name} 失败: ${e.message}`);
    }
  }
  if (migrated) {
    log(`[migration] 已从 ${LEGACY_DATA_DIR}/accounts 迁移 ${migrated} 个账号到 ${dataDir}/accounts`);
  }
  return { migrated, skipped, source: LEGACY_DATA_DIR, target: dataDir };
}

function ensureDirs(dataDir, log = () => {}) {
  migrateLegacyDataDir(dataDir, log);
  fs.mkdirSync(accountsDir(dataDir), { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
  } catch (_) {
    /* 已存在时可能失败，忽略 */
  }
}

/** 读取登录信息文件并抽取账号关键字段（不返回令牌内容） */
function readAuthFile(file = currentAuthFile()) {
  if (!ACTIVE_PROFILE.authFile && !process.env.WBSWITCH_AUTH_FILE) {
    throw new Error(`${ACTIVE_PROFILE.name} 没有可读取的明文认证文件`);
  }
  if (!file) throw new Error('未找到唯一的当前登录信息文件');
  const info = parseAuthFile(file, { strict: DYNAMIC_AUTH_DISCOVERY });
  if (!info) throw new Error(`auth 文件无效或不属于当前客户端: ${path.basename(file)}`);
  return info;
}

/** 更新 meta.json（uid -> nickname/uin/phone/时间）。preserveBinding：备份扫描路径
 *  不漂移「账号 -> 登录文件」绑定——auth 目录里的个性化历史存档（带时间戳）即使
 *  残留 lastLogin 标记，也不得覆盖切换路径建立的绑定关系。 */
function knownAccountIdentities(dataDir) { return readMeta(dataDir).accountIdentities || {}; }
function rememberAccountIdentity(meta, rawUid, uid) {
  if (!meta.accountIdentities || typeof meta.accountIdentities !== 'object') meta.accountIdentities = {};
  if (!Array.isArray(meta.accountIdentities[rawUid])) meta.accountIdentities[rawUid] = [];
  if (!meta.accountIdentities[rawUid].includes(uid)) meta.accountIdentities[rawUid].push(uid);
}
function updateMeta(dataDir, info, { preserveBinding = false } = {}) {
  const meta = readMeta(dataDir);
  const now = Date.now();
  const id = info.accountId || accountIdentity(info);
  rememberAccountIdentity(meta, info.rawUid || info.uid, id);
  const prev = meta.accounts[id] || {};
  let authFileName = info.authFileName || prev.authFileName || '';
  if (preserveBinding && prev.authFileName && info.authFileName && prev.authFileName !== info.authFileName) {
    authFileName = prev.authFileName;
  }
  meta.accounts[id] = {
    uid: id,
    rawUid: info.uid,
    type: info.type || '',
    enterpriseId: info.enterpriseId || '',
    nickname: info.nickname || prev.nickname || '',
    uin: info.uin || prev.uin || '',
    phone: info.phone || prev.phone || '',
    authFileName,
    authDomain: info.authDomain || prev.authDomain || '',
    authIssuer: info.authIssuer || prev.authIssuer || '',
    sort: Number.isSafeInteger(prev.sort) && prev.sort > 0 ? prev.sort : 0,
    note: typeof prev.note === 'string' ? prev.note : '',
    firstSeen: prev.firstSeen || now,
    lastSeen: now,
  };
  // 账号出现在本机（登录、迁入、切号写入）时结算设置导入暂存的备注与排序。
  settlePendingAccountSettings(meta, id, (uid) => fs.existsSync(backupPath(dataDir, uid)));
  writeMeta(dataDir, meta);
  return meta;
}

// 「凭据不可验证时不覆盖可用备份」的日志去重：备份扫描 15 秒一轮，同一目标只记一次。
let backupGuardLoggedAt = '';
let backupFreshnessLoggedAt = '';

/** 既有备份里还留着可直接发送的 token 吗？（解密不了就不算可用） */
function authBackupHasUsableCredential(file) {
  if (!file || !fs.existsSync(file)) return false;
  try {
    const existing = parseAuthFile(file, { strict: false, canonical: false });
    return !!(existing && existing.tokenUsable);
  } catch (_) {
    return false;
  }
}

/** 凭据新鲜度（只读时间字段，不返回令牌内容）；不可比较时返回 null。 */
function authCredentialFreshness(info) {
  if (!info || info.tokenUsable !== true) return null;
  const auth = info.raw && info.raw.auth && typeof info.raw.auth === 'object' ? info.raw.auth : null;
  if (!auth) return null;
  const lastRefreshTime = Number(auth.lastRefreshTime) || 0;
  const expiresAt = Number(auth.expiresAt) || 0;
  if (!lastRefreshTime && !expiresAt) return null;
  return {
    lastRefreshTime,
    expiresAt,
    hasRefresh: !!(auth.refreshToken || auth.refresh_token),
  };
}

/** 当前登录文件的凭据是否比既有备份更旧（含丢弃 refresh token 的降级）。 */
function authBackupWouldRegress(existingInfo, incomingInfo) {
  const existing = authCredentialFreshness(existingInfo);
  const incoming = authCredentialFreshness(incomingInfo);
  if (!existing || !incoming) return false;
  if (existing.lastRefreshTime > incoming.lastRefreshTime) return true;
  if (existing.lastRefreshTime === incoming.lastRefreshTime && existing.expiresAt > incoming.expiresAt) return true;
  if (existing.hasRefresh && !incoming.hasRefresh && incoming.lastRefreshTime <= existing.lastRefreshTime) return true;
  return false;
}

function backupAuthFile(dataDir, file, log = () => {}) {
  ensureAccountMigrations(dataDir);
  const info = readAuthFile(file);
  const dest = backupPath(dataDir, info.accountId);
  // 内容与既有备份逐字节一致时不再重写：CodeBuddy 原生登录态每 15s 触发一次备份，
  // 无条件 copy+rename 会持续刷盘并把日志冲成一片「已备份」（真实错误因此被淹没）。
  try {
    if (fs.existsSync(dest) && fs.readFileSync(dest).equals(fs.readFileSync(file))) {
      updateMeta(dataDir, info, { preserveBinding: true });
      return info;
    }
  } catch (_) {}
  // 取钥失败/密钥轮换时，当前登录文件对我们「不可验证」（credentialVerified=false）。
  // 这时不能拿它覆盖一份**仍可解密**的既有备份：原备份里的 refresh token 还能续期，
  // 覆盖后连切回该账号都得重新登录。只有两边都不可验证（没什么可保护）才继续写。
  if (info.credentialVerified === false && authBackupHasUsableCredential(dest)) {
    if (backupGuardLoggedAt !== dest) {
      backupGuardLoggedAt = dest;
      log(`[sync] 跳过覆盖 ${info.uid} 当前登录文件凭据不可解密 既有备份仍可用 保留旧备份`);
    }
    return info;
  }
  // 保活刷新把新凭据写进备份后，原生登录文件可能仍是刷新前的旧快照（CodeDaddy 每
  // 15 秒的 native-auth 备份就会把它回写）。旧凭据覆盖新凭据会让刚轮换的 token 当场
  // 丢失、刷新状态签名失配并反复重刷，切换过去只剩即将作废的旧 refresh token。
  // 两边都能解出有效凭据时，只允许用更新的那份覆盖备份（Issue #96）。
  try {
    if (fs.existsSync(dest)) {
      const existing = parseAuthFile(dest, { strict: false, canonical: false });
      if (authBackupWouldRegress(existing, info)) {
        if (backupFreshnessLoggedAt !== dest) {
          backupFreshnessLoggedAt = dest;
          log(`[sync] 跳过覆盖 ${info.uid} 当前登录文件凭据较旧 保留更新的备份`);
        }
        return existing;
      }
    }
  } catch (_) {}
  const tmp = dest + '.tmp';
  // [wd-compat] 密文信封原样落盘；需要查询/刷新时才在内存中解密。
  // 这样不会在 WorkDaddy 目录制造明文 token 副本，也能保留旧版明文 auth 文件。
  fs.copyFileSync(file, tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o600);
  updateMeta(dataDir, info, { preserveBinding: true });
  log(`[sync] 已备份账号 ${info.nickname || info.uid} (${info.uid}) -> ${dest}`);
  return info;
}

/** 把活动登录信息备份到 accounts/<uid>.info（原子写入，0600）。
 *  已有同名备份的账号只接受「官方权威登录位」（固定文件/当前登录位）作为更新源：
 *  auth 目录里的个性化历史存档（同 uid、老 token、残留 lastLogin 标记）不允许
 *  覆盖有效备份——否则切换会写入早已失效的旧 refresh token，导致官方身份过期
 *  （真实事故：s 账号备份曾被 2026-08-21 存档覆盖成 8-19 的 token）。 */
function backupCurrent(dataDir, log = () => {}) {
  if (!ACTIVE_PROFILE.capabilities.accounts) throw new Error(`${ACTIVE_PROFILE.name} 暂不支持账号文件备份`);
  ensureDirs(dataDir, log);
  ensureAccountMigrations(dataDir);
  const records = listAuthRecords();
  if (!records.length) throw new Error('未找到有效的登录信息文件');
  const current = resolveCurrentAuth();
  let result = null;
  let backedUp = 0;
  for (const record of records) {
    const authoritative = current.file && samePath(record.file, current.file);
    const existingBackup = fs.existsSync(backupPath(dataDir, record.accountId));
    if (existingBackup && !authoritative) continue; // 历史存档不覆盖已有备份
    const info = backupAuthFile(dataDir, record.file, log);
    backedUp += 1;
    if (!result || authoritative) result = info;
  }
  return Object.assign(result || {}, { backedUp, ambiguous: !!current.ambiguous });
}

function resolveAuthTarget(dataDir, uid, authJson) {
  const canonicalFile = resolveAuthFileNow();
  if (!DYNAMIC_AUTH_DISCOVERY) return canonicalFile;
  const meta = readMeta(dataDir);
  const record = meta.accounts[String(uid)] || {};
  const backup = authRecordFromJson(null, authJson);
  if (!backup) throw new Error('备份文件认证数据无效 拒绝切换');
  const sameChannel = (candidate) => {
    const expected = new Set([backup.authIssuer, backup.authDomain].filter(Boolean));
    return [candidate && candidate.authIssuer, candidate && candidate.authDomain]
      .some((origin) => origin && expected.has(origin));
  };
  // 官方固定登录位（workbuddy-desktop.info / workbuddy-desktop-ai.info）是官方实际
  // 读取的当前登录文件。它存在时，所有显式切换一律写这里——个性化历史存档（带时间戳
  // 的 info）只是官方多账号机制的存档，写了官方也不读。切换后 updateMeta 会同步修正
  // 「账号 -> 登录文件」绑定，历史上被备份扫描漂移到旧文件的记录在此自愈。
  if (canonicalFile && !isLogoutMarkerActive(canonicalFile) && parseAuthFile(canonicalFile)) return canonicalFile;
  const targetName = safeAuthFileName(record.authFileName) ? record.authFileName : '';
  if (targetName) {
    // 5.13 迁移后固定文件名不变，新位置就是 <数据根>/auth/；历史存档仍在旧目录。
    const target = path.join(path.dirname(canonicalFile), targetName);
    const allowed = authSearchDirs();
    if (!allowed.some((dir) => sameDirectory(path.dirname(path.resolve(target)), dir))) throw new Error('登录文件目标路径无效');
    // 官方已退出（.logged-out 生效）的残留登录文件不是有效当前会话，显式切号可直接覆盖
    // 并清除退出标记；其余存在但解析失败的文件仍拒绝覆盖。
    const existing = fs.existsSync(target) && !isLogoutMarkerActive(target) ? parseAuthFile(target) : null;
    if (fs.existsSync(target) && !existing && !isLogoutMarkerActive(target)) throw new Error('登录文件目标不是当前客户端的有效认证文件 拒绝覆盖');
    if (existing && !sameChannel(existing)) throw new Error('登录文件目标属于其他认证通道 拒绝覆盖');
    return target;
  }
  const records = listAuthRecords();
  const matching = records.filter((item) => item.accountId === String(uid));
  if (matching.length === 1) return matching[0].file;
  const channelMatches = records.filter(sameChannel);
  const canonical = channelMatches.find((item) => canonicalFile && samePath(item.file, canonicalFile));
  if (canonical) return canonical.file;
  if (channelMatches.length === 1) return channelMatches[0].file;
  const legacyRecord = String(record.accountId || record.uid || '') === String(uid) &&
    !record.authFileName && !record.authDomain && !record.authIssuer;
  // legacy 账号（动态发现上线前备份）没有属于自己的文件记录，其唯一正确的落点就是
  // 官方固定登录文件（AUTH_FILE）；无论该文件当前是否被占用，用户显式切换即意图覆盖。
  if (legacyRecord && canonicalFile) return canonicalFile;
  throw new Error('账号缺少已确认的登录文件名 拒绝猜测写入目标');
}

const { createAccountPreferences } = require('./account-preferences.js');
const {
  validAccountUid, pendingNotesOf, dropPendingNote, settlePendingAccountSettings,
  getAccountOrder, setAccountOrder, applyImportedAccountOrder, setAccountNote,
  normalizeSyncPreferences, applyAccountNotes,
} = createAccountPreferences({ fs, readMeta, writeMeta, listAccounts, backupPath });

/** 列出所有已备份账号（直接读备份文件提取展示字段，按最近刷新时间倒序） */
// 迁移与读取解耦：迁移只在新进程第一次读取时执行，避免每次 listAccounts 都解析全部账号文件。
let accountMigrationsFor = '';
function ensureAccountMigrations(dataDir) {
  const key = path.resolve(dataDir);
  if (accountMigrationsFor === key) return;
  migrateLegacyDataDir(dataDir);
  migrateAccountIdentities(dataDir);
  accountMigrationsFor = key;
}

// accounts 目录与 meta.json 的 mtime/size 签名：原子替换会改变目录 mtime，内容变化会改变 meta。
// 5 分钟兜底 TTL 防止少数非原子写入或外部工具直接改文件时长期返回旧数据。
const LIST_ACCOUNTS_CACHE_MS = 5 * 60 * 1000;
let listAccountsCache = { key: '', at: 0, list: null };
function listAccountsSignature(dataDir) {
  let signature = '';
  try {
    const stat = fs.statSync(accountsDir(dataDir));
    signature += stat.mtimeMs + ':' + stat.size;
  } catch (_) { signature += 'missing'; }
  try {
    const stat = fs.statSync(metaFile(dataDir));
    signature += '|' + stat.mtimeMs + ':' + stat.size;
  } catch (_) { signature += '|missing'; }
  return signature;
}
function cloneAccountList(list) {
  return list.map((item) => ({ ...item }));
}

function listAccounts(dataDir) {
  if (!ACTIVE_PROFILE.capabilities.accounts) return [];
  ensureAccountMigrations(dataDir);
  const dir = accountsDir(dataDir);
  const signature = listAccountsSignature(dataDir);
  if (listAccountsCache.key === signature && listAccountsCache.list &&
      Date.now() - listAccountsCache.at < LIST_ACCOUNTS_CACHE_MS) {
    return cloneAccountList(listAccountsCache.list);
  }
  let names = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.info') && !f.endsWith('.tmp'));
  } catch (_) {
    /* 目录不存在 */
  }
  const orderMeta = readMeta(dataDir);
  const pendingNotes = pendingNotesOf(orderMeta);
  const list = names.map((n) => {
    const uid = n.replace(/\.info$/, '');
    const savedSort = orderMeta.accounts[uid] && orderMeta.accounts[uid].sort;
    const savedNote = orderMeta.accounts[uid] && typeof orderMeta.accounts[uid].note === 'string' ? orderMeta.accounts[uid].note : '';
    const pendingEntry = pendingNotes && Object.prototype.hasOwnProperty.call(pendingNotes, uid) ? pendingNotes[uid] : null;
    const pendingNote = pendingEntry && typeof pendingEntry === 'object' && typeof pendingEntry.note === 'string' ? pendingEntry.note : '';
    const item = {
      uid,
      sort: Number.isSafeInteger(savedSort) && savedSort > 0 ? savedSort : 0,
      note: savedNote || pendingNote,
      nickname: '',
      phone: '',
      uin: '',
      tokenExpiresAt: null,
      refreshExpiresAt: null,
      lastRefreshTime: null,
      lastSeen: null,
      authValid: false,
      // 凭据是「本地能读」还是「本地读不出」：后者不代表账号过期，宿主仍可能在线。
      credentialVerified: false,
      tokenUsable: false,
    };
    try {
      const j = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))); // [wd-compat]
      const parsed = parseAuthJson(j);
      item.authValid = !!parsed;
      item.credentialVerified = !!(parsed && parsed.credentialVerified);
      item.tokenUsable = !!(parsed && parsed.tokenUsable);
      const acct = j.account || (Array.isArray(j.accounts) && j.accounts[0]);
      if (acct) {
        item.nickname = wdCompatText(acct.nickname);
        item.phone = wdCompatText(acct.phoneNumber);
        item.uin = typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '';
        item.rawUid = String(acct.uid || uid);
        item.enterpriseId = String(acct.enterpriseId || '').trim();
        item.type = typeof acct.type === 'string' ? acct.type : '';
        item.enterpriseName = typeof acct.enterpriseName === 'string' ? acct.enterpriseName.trim() : '';
      }
      if (j.auth) {
        item.tokenExpiresAt = j.auth.expiresAt || null;
        item.refreshExpiresAt = j.auth.refreshExpiresAt || null;
        item.lastRefreshTime = j.auth.lastRefreshTime || null;
        const tokenPhone = wdCompatTokenPhone(wdCompatAuthToken(j.auth));
        if (tokenPhone) item.phone = tokenPhone;
      }
    } catch (_) {
      /* 文件损坏则显示空字段 */
    }
    return item;
  });
  list.sort(
    (a, b) => (b.lastRefreshTime || 0) - (a.lastRefreshTime || 0)
  );
  listAccountsCache = { key: signature, at: Date.now(), list };
  return cloneAccountList(list);
}

/** 删除 auth 目录中属于该 uid 的全部登录文件（官方固定文件 + 带时间戳的历史存档）。
 *  只删 listAuthRecords 能发现（parseAuthFile 可解析并匹配）的记录，确保之后的
 *  backupCurrent 扫描不会再把这个账号重新备份回来——这是「删除账号重启后又出现」
 *  的根因：删除只清了 backups 目录，auth 目录里残留的存档会在下一次扫描时复活账号。 */
function deleteAuthFilesForUid(uid, log = () => {}) {
  if (!AUTH_FILE) return { removed: 0 };
  if (!DYNAMIC_AUTH_DISCOVERY) {
    const file = resolveAuthFileNow();
    const record = parseAuthFile(file, { strict: false });
    if (record && record.accountId === uid && fs.existsSync(file)) {
      fs.unlinkSync(file);
      log(`[delete] 已删除固定登录文件 ${path.basename(file)}`);
      return { removed: 1 };
    }
    return { removed: 0 };
  }
  let removed = 0;
  for (const dir of authSearchDirs()) {
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (!safeAuthFileName(name)) continue;
      const file = path.join(dir, name);
      const record = parseAuthFile(file);
      if (record && record.accountId === uid && fs.existsSync(file)) {
        try {
          fs.unlinkSync(file);
          removed += 1;
        } catch (e) {
          log(`[delete] 删除认证存档 ${name} 失败: ${e.message}`);
        }
      }
    }
  }
  return { removed };
}

/** 记录当前登录文件及同目录历史登录文件的原字节，供临时切号后完整恢复登录态。 */
function snapshotAuthFile() {
  const files = [];
  const seen = new Set();
  const capture = (file) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    try {
      files.push({ file, bytes: fs.readFileSync(file) });
    } catch (_) {
      files.push({ file, bytes: null });
    }
  };
  for (const dir of authSearchDirs()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (safeAuthFileName(name)) capture(path.join(dir, name));
    }
  }
  const active = resolveAuthFileNow();
  if (active) capture(active);
  return { file: active || '', bytes: files.find((item) => item.file === active)?.bytes || null, files };
}

/** 恢复 snapshotAuthFile 记录的原字节；临时切号新建的登录文件按 uid 清理。 */
function restoreAuthSnapshot(snapshot, options = {}) {
  if (!snapshot) return { restored: false, file: '' };
  const entries = Array.isArray(snapshot.files) && snapshot.files.length
    ? snapshot.files
    : (snapshot.file ? [{ file: snapshot.file, bytes: snapshot.bytes }] : []);
  const originals = new Map();
  let failed = 0;
  for (const item of entries) {
    if (!item || !item.file) continue;
    originals.set(path.resolve(item.file), item);
    try {
      if (item.bytes) {
        const tmp = item.file + '.wbswitch.restore.tmp';
        fs.writeFileSync(tmp, item.bytes, { mode: 0o600 });
        fs.renameSync(tmp, item.file);
        try { fs.chmodSync(item.file, 0o600); } catch (_) {}
      } else {
        try { fs.unlinkSync(item.file); } catch (error) {
          if (!error || error.code !== 'ENOENT') throw error;
        }
      }
    } catch (_) {
      failed += 1;
    }
  }
  // 切换目标账号时官方可能新建了登录文件。它们不在快照里，恢复后必须清掉，
  // 否则会比原登录文件更新，导致「已经恢复」但 currentAccount 仍指向临时账号。
  // 原本未登录时 snapshot.files 为空，这一步同样必须执行，否则临时账号会被留在登录位。
  const removeUids = new Set((options.removeUids || []).map((uid) => String(uid)));
  if (removeUids.size) {
    for (const dir of authSearchDirs()) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) { continue; }
      for (const name of names) {
        if (!safeAuthFileName(name)) continue;
        const file = path.join(dir, name);
        if (originals.has(path.resolve(file))) continue;
        const record = parseAuthFile(file, { strict: false });
        if (record && removeUids.has(String(record.accountId))) {
          try { fs.unlinkSync(file); } catch (_) {}
        }
      }
    }
  }
  return { restored: failed === 0, file: snapshot.file || '', failed };
}

/** 永久删除某个账号的备份文件（不影响当前登录） */
function deleteAccount(dataDir, uid, log = () => {}) {
  if (!ACTIVE_PROFILE.capabilities.accounts) throw new Error(`${ACTIVE_PROFILE.name} 暂不支持账号切换`);
  // 防御：面板已对当前登录账号隐藏删除按钮；走到这里说明状态异常，
  // 拒绝直接删官方正在读取的登录位（删了 WorkBuddy 也会重新写回，删不干净）。
  const current = resolveCurrentAuth();
  if (current.file && !current.ambiguous) {
    const record = parseAuthFile(current.file, { strict: false });
    if (record && record.accountId === uid) {
      throw new Error('不能删除当前登录的账号 请先退出登录或切换到其他账号');
    }
  }
  migrateLegacyDataDir(dataDir);
  // 关键：先清掉 auth 目录里该 uid 的全部登录文件（固定文件 + 历史存档），
  // 否则 backupCurrent 的下一次扫描会把账号重新备份回来（删除后复活的根因）。
  const authResult = deleteAuthFilesForUid(uid, log);
  const files = [backupPath(dataDir, uid)];
  // 旧版 HelloBuddy 目录仍会在每次启动时迁移缺失的账号备份。删除新目录
  // 的文件后若留下旧源文件，下一次 daemon 启动就会把账号重新复制回来。
  if (LEGACY_DATA_DIR && samePath(dataDir, PLATFORM_DATA_DIR)) {
    files.push(backupPath(LEGACY_DATA_DIR, uid));
  }
  let deletedFile = false;
  for (const file of files) {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      deletedFile = true;
    }
  }
  const mf = metaFile(dataDir);
  try {
    const meta = JSON.parse(fs.readFileSync(mf, 'utf8'));
    if (meta.accounts && meta.accounts[uid]) {
      delete meta.accounts[uid];
      fs.writeFileSync(mf, JSON.stringify(meta, null, 2), { mode: 0o600 });
    }
  } catch (_) {
    /* meta 不存在则忽略 */
  }
  return { deleted: deletedFile, uid, authFilesRemoved: authResult.removed };
}

function switchAuthTime(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.round(number < 1e11 ? number * 1000 : number);
}
function switchAuthTokenText(auth, camel, snake) {
  const source = auth && typeof auth === 'object' ? auth : {};
  if (typeof source[camel] === 'string') return source[camel];
  if (typeof source[snake] === 'string') return source[snake];
  return '';
}
function switchCredentialSame(a, b) {
  const ra = switchAuthTokenText(a, 'refreshToken', 'refresh_token');
  const rb = switchAuthTokenText(b, 'refreshToken', 'refresh_token');
  if (ra || rb) return ra === rb;
  return switchAuthTokenText(a, 'accessToken', 'access_token') === switchAuthTokenText(b, 'accessToken', 'access_token');
}
function switchAuthNewer(a, b) {
  const aRefresh = switchAuthTime(a && (a.lastRefreshTime || a.last_refresh_time));
  const bRefresh = switchAuthTime(b && (b.lastRefreshTime || b.last_refresh_time));
  if (aRefresh !== bRefresh) return aRefresh > bRefresh;
  const aExp = switchAuthTime(a && (a.expiresAt || a.expires_at));
  const bExp = switchAuthTime(b && (b.expiresAt || b.expires_at));
  return aExp > bExp;
}
function switchCredentialFingerprint(auth) {
  const refresh = switchAuthTokenText(auth, 'refreshToken', 'refresh_token');
  const access = switchAuthTokenText(auth, 'accessToken', 'access_token');
  const seed = refresh || access;
  if (!seed) return '';
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
}
/** 直接调 lib.switchTo 的遗留脚本（tools/cli/switch.js）也必须遵守持久拒绝记录：
 *  已吊销的备份不能被写回宿主，否则宿主的恢复/刷新会重放死 refresh token。 */
function switchRejectionRecord(dataDir, uid, backupFile, json) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'token-refresh-state.json'), 'utf8'));
    const record = state && state.accounts && state.accounts[String(uid || '')];
    if (!record || record.authRejected !== true) return null;
    let signature = '';
    try {
      const stat = fs.statSync(backupFile);
      signature = `${stat.mtimeMs}:${stat.size}`;
    } catch (_) {}
    if (record.signature && record.signature === signature) return record;
    if (record.credentialKey) {
      const key = switchCredentialFingerprint(json && json.auth);
      // 读不出指纹时保守保持拒绝，不能把可能已吊销的备份写回宿主。
      if (!key || key === record.credentialKey) return record;
      return null;
    }
    // 旧版本拒绝记录没有凭据指纹：签名变化无法证明已换新链，保守保持拒绝；
    // 新登录/接回新链时 daemon 会清掉这条记录（clearTokenRejected/rememberTokenRefreshSuccess）。
    return record;
  } catch (_) { return null; }
}

/** 切换登录账号：把备份文件复制回登录信息文件（先校验 uid 匹配） */
function switchTo(dataDir, uid, log = () => {}) {
  if (!ACTIVE_PROFILE.capabilities.accounts) throw new Error(`${ACTIVE_PROFILE.name} 暂不支持账号切换`);
  migrateLegacyDataDir(dataDir, log);
  migrateAccountIdentities(dataDir);
  // 不再用「当前 auth 目录是否 ambiguous」一票否决：切换写入的目标文件由
  // resolveAuthTarget 精确决定（meta.json 记录 / 唯一 uid 匹配），目标无法唯一
  // 确定时它自己会拒绝，避免历史 lastLogin 残留导致已登录账号切不回去。
  const src = backupPath(dataDir, uid);
  if (!fs.existsSync(src)) {
    throw new Error(`未找到账号 ${uid} 的备份文件`);
  }
  const raw = fs.readFileSync(src, 'utf8');
  const json = wdCompatDecryptAuthJson(JSON.parse(raw)); // [wd-compat] 校验前解密；写回仍用 raw 原字节
  const acct = json.account || (Array.isArray(json.accounts) && json.accounts[0]);
  if (!acct || accountIdentity(acct) !== uid) {
    throw new Error('备份文件校验失败 uid 不匹配 已中止切换');
  }
  const rejectedRecord = switchRejectionRecord(dataDir, uid, src, json);
  if (rejectedRecord) {
    const error = new Error('该账号凭据已被服务端吊销 请重新登录该账号');
    error.code = 'ACCOUNT_CREDENTIAL_REVOKED';
    throw error;
  }
  // 有意不在这里校验 token 能否解密：本地取不到 at-rest 密钥 ≠ 宿主读不懂这份备份。
  // 加上「token 必须可解」前置检查，会让取钥失败期间连账号切换都做不了。
  // 真正需要明文 token 的操作（发起会话、签到、刷新、导出）各自在取用处报错。
  const target = resolveAuthTarget(dataDir, uid, json);
  if (!target) throw new Error('未找到该账号已记录的登录文件名 拒绝猜测写入目标');
  // 同账号的登录位若已经在用一份更新/不同的凭据（宿主刚刷新换发、或 CLI 持有新链），
  // 旧备份覆盖回去会让刚轮换的 refresh token 当场作废并触发复用检测吊销整链。
  try {
    if (fs.existsSync(target)) {
      const live = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(target, 'utf8')));
      const liveAcct = live && (live.account || (Array.isArray(live.accounts) && live.accounts[0]));
      if (liveAcct && accountIdentity(liveAcct) === uid) {
        const liveAuth = live.auth && typeof live.auth === 'object' ? live.auth : {};
        const backupAuth = json.auth && typeof json.auth === 'object' ? json.auth : {};
        if (!switchCredentialSame(liveAuth, backupAuth) && switchAuthNewer(liveAuth, backupAuth)) {
          const error = new Error('当前登录位已在使用该账号的更新凭据 已取消用旧备份覆盖');
          error.code = 'ACCOUNT_CREDENTIAL_CONFLICT';
          throw error;
        }
      }
    }
  } catch (error) {
    if (error && error.code === 'ACCOUNT_CREDENTIAL_CONFLICT') throw error;
  }
  const tmp = target + '.wbswitch.tmp';
  try {
    fs.writeFileSync(tmp, raw, { mode: 0o600 });
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
  } catch (e) {
    // 沙箱环境（如从 WorkBuddy 托管后台运行）直接写系统目录会 EPERM。
    // macOS 回退：osascript 委托 GUI 会话复制（不涉及内容转义，只传路径）。
    // Windows：目录在 %LOCALAPPDATA% 用户可写区；Linux：目录在 ~/.local/share 用户可写区。
    // 后两者直写失败即如实报错，不走 osascript（该命令在 Linux 上不存在）。
    if (!IS_MAC) {
      throw new Error(
        `写入登录文件失败(${e.code || ''}): ${(e.message || e).toString().slice(0, 200)}`
      );
    }
    log(`[switch] 直写失败(${e.code}) 改用 osascript 委托写入`);
    const bridge = path.join(dataDir, '.auth-switch-bridge.tmp');
    const authBridge = target + '.wbswitch.tmp';
    const bridgeQ = bridge.replace(/"/g, '\\"');
    const authQ = target.replace(/"/g, '\\"');
    const tmpQ = authBridge.replace(/"/g, '\\"');
    try {
      // 1) 本进程写 bridge（数据目录可写）
      fs.writeFileSync(bridge, raw, { mode: 0o600 });
      // 2) osascript 委托：bridge -> auth 目录
      const script = `do shell script "cp \\"${bridgeQ}\\" \\"${tmpQ}\\" && mv \\"${tmpQ}\\" \\"${authQ}\\" && chmod 600 \\"${authQ}\\" && rm -f \\"${bridgeQ}\\" && echo OK"`;
      const { execFileSync } = require('child_process');
      execFileSync('osascript', ['-e', script], { timeout: 15000, stdio: 'pipe' });
    } catch (e2) {
      try { fs.unlinkSync(bridge); } catch (_) {}
      throw new Error(`写入登录文件失败: ${(e2.message || e2).toString().slice(0, 200)}`);
    }
  }
  // Legacy call shape retained for source-compatible launchers: retireLogoutMarker(log);
  retireLogoutMarker(log, target);
  updateMeta(dataDir, {
    uid: String(acct.uid),
    type: acct.type,
    enterpriseId: acct.enterpriseId,
    nickname: wdCompatText(acct.nickname),
    uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '',
    phone: wdCompatText(acct.phoneNumber),
    authFileName: path.basename(target),
    authDomain: normalizeAuthDomain(json.auth && json.auth.domain),
    authIssuer: tokenIssuerOrigin(json.auth && (json.auth.accessToken || json.auth.access_token)),
  });
  const switchName = wdCompatText(acct.nickname) || uid;
  log(`[switch] 已切换登录账号为 ${switchName} (${uid})`);
  return { uid, rawUid: String(acct.uid), type: acct.type, enterpriseId: acct.enterpriseId, nickname: wdCompatText(acct.nickname), uin: typeof acct.uin === 'string' || typeof acct.uin === 'number' ? acct.uin : '', authFile: target };
}

module.exports = {
  isWbEncryptedEnvelope, // [wd-compat]
  wdCompatExeCandidates, // [wd-compat]
  wdCompatWindowsExeCandidates, // [wd-compat]
  wdCompatInstallRootForBinary, // [wd-compat]
  wdCompatContainsEncryptedFields, // [wd-compat]
  wdCompatText, // [wd-compat]
  wdCompatAuthToken, // [wd-compat]
  wdCompatTokenPhone, // [wd-compat]
  wdCompatHasAuthCredential, // [wd-compat]
  normalizeAccountImportJson, // [wd-compat]
  wdCompatDecryptAuthJson, // [wd-compat]
  wdCompatEncryptAuthJson, // [wd-compat]
  wdCompatSealField, // [wd-compat] 按信封格式加密单个字段（诊断/测试用）
  wdCompatPlaintextCredentialFallback, // [wd-compat] 取钥失败时的明文凭据只读降级
  resolveAuthFileNow, // [wd-compat] 5.13 auth/ 迁移后的当前登录位
  wdCompatKeyState, // [wd-compat] 取钥与解密诊断（不含密钥内容）
  wdCompatShouldRefreshKey, // [wd-compat] 密钥轮换策略（纯函数）
  setWdCompatLogSink, // [wd-compat] daemon 注入主日志
  getAccountOrder,
  setAccountOrder,
  applyImportedAccountOrder,
  setAccountNote,
  normalizeSyncPreferences,
  applyAccountNotes,
  AUTH_FILE,
  authDir,
  safeAuthFileName,
  normalizeAuthDomain,
  tokenIssuerOrigin,
  isAllowedAuthOrigin,
  isOtherRegionAuthOrigin,
  authRecordFromJson,
  parseAuthJson,
  parseAuthFile,
  authBackupHasUsableCredential,
  listAuthRecords,
  resolveCurrentAuth,
  resolveAuthRecords,
  authResolutionSummary,
  resolveLogoutAuth,
  currentAuthFile,
  resolveAuthTarget,
  ACTIVE_PROFILE,
  defaultDataDir,
  migrateLegacyDataDir,
  accountsDir,
  metaFile,
  checkinDisplayValue,
  logFile,
  backupPath,
  migrateAccountIdentities,
  knownAccountIdentities,
  backupAuthFile,
  retireLogoutMarker,
  ensureDirs,
  readAuthFile,
  updateMeta,
  canonicalWorkspace,
  buildSpaceIndex,
  isHiddenEmptySeedSpace,
  emptySpaceIndex,
  resolveSessionSpace,
  spacePathKey,
  readAutoCopyConfig,
  invalidateAutoCopyConfigCache,
  getAutoCopyConfigStats,
  getAutoCopyRules,
  dedupeAutoCopySessionRows,
  readSharedSessionPool,
  writeSharedSessionPool,
  setAutoCopyRule,
  setAutoCopyAllSessions,
  setAutoCopySettings,
  setAutoCopyMode,
  setAutoCopyTargets,
  resolveAutoCopyTargets,
  autoCopyTargetAllows,
  isAutoCopySessionSelected,
  getAutoCopySession,
  getAutoCopySessionMembers,
  getAutoCopySessionMemberRecords,
  selectLatestAutoCopyMember,
  ensureAutoCopySessions,
  ensureAutoCopySession,
  normalizeAutoCopyLineages,
  mergeAutoCopyLineages,
  addAutoCopySessionMember,
  setAutoCopySessionMemberAndMapping,
  mutateAutoCopyConfig,
  removeAutoCopySessionMember,
  removeAutoCopyLineageMembers,
  pruneAutoCopyStaleEntries,
  adoptAutoCopySessions,
  moveAutoCopySession,
  removeAutoCopySession,
  removeAutoCopyAccount,
  collectLineageMembersForDelete,
  recordSessionDeletion,
  isAutoCopyTargetExcluded,
  clearAutoCopyDeletionExclusions,
  releaseSessionDeletionLineage,
  getAutoCopyMapping,
  getAutoCopyMappings,
  migrateAutoCopyTargetRevisions,
  setAutoCopyMapping,
  deleteAutoCopyMapping,
  backupCurrent,
  listAccounts,
  switchTo,
  snapshotAuthFile,
  restoreAuthSnapshot,
  deleteAccount,
  recoverCorruptMetaFromBackup,
};
