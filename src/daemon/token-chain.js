const TOKEN_REFRESH_STATE_FILE = path.join(DATA_DIR, 'token-refresh-state.json');
let tokenRefreshState = null;
let tokenRefreshStateMtimeMs = -1;
// 上次读/写时的账号快照：写盘时据此识别本进程改过哪些 uid，把其它产品并发写入的条目合并回来。
let tokenRefreshStateBaseline = {};

function accountBackupSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (_) {
    return '';
  }
}

function tokenRefreshStateFileMtime() {
  try { return fs.statSync(TOKEN_REFRESH_STATE_FILE).mtimeMs; } catch (_) { return 0; }
}

function loadTokenRefreshState() {
  // 同区其它产品换发或镜像后会直接改写本产品的 token-refresh-state.json（新凭据已落盘的
  // 签名与刷新时间）。内存缓存必须按文件 mtime 失效后重读，否则会继续按旧签名判断
  // 「已拒绝/未刷新」，或拿旧状态把对方刚写进来的更新覆盖回去。
  const mtime = tokenRefreshStateFileMtime();
  if (tokenRefreshState && tokenRefreshStateMtimeMs === mtime) return tokenRefreshState;
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(TOKEN_REFRESH_STATE_FILE, 'utf8')); } catch (_) {}
  tokenRefreshState = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed
    : {};
  if (!tokenRefreshState.accounts || typeof tokenRefreshState.accounts !== 'object' || Array.isArray(tokenRefreshState.accounts)) {
    tokenRefreshState.accounts = {};
  }
  tokenRefreshStateMtimeMs = mtime;
  tokenRefreshStateBaseline = tokenRefreshStateSnapshot(tokenRefreshState.accounts);
  return tokenRefreshState;
}

function tokenRefreshStateSnapshot(accounts) {
  try { return JSON.parse(JSON.stringify(accounts || {})); } catch (_) { return {}; }
}

function tokenRefreshStateEntryKey(entry) {
  try { return JSON.stringify(entry); } catch (_) { return ''; }
}

function saveTokenRefreshState() {
  const tmp = `${TOKEN_REFRESH_STATE_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    // 已经拿到对象并改完字段后直接写它：不能再走按 mtime 重读的入口，否则恰好遇到
    // 其它产品写盘时会把本次刚设置的拒绝/刷新标记丢掉。
    const state = tokenRefreshState || loadTokenRefreshState();
    const localAccounts = state.accounts && typeof state.accounts === 'object' && !Array.isArray(state.accounts)
      ? state.accounts
      : {};
    const baseline = tokenRefreshStateBaseline && typeof tokenRefreshStateBaseline === 'object'
      ? tokenRefreshStateBaseline
      : {};
    let diskAccounts = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(TOKEN_REFRESH_STATE_FILE, 'utf8'));
      if (parsed && parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
        diskAccounts = parsed.accounts;
      }
    } catch (_) {}
    // 合并策略：其它产品在本次读→写之间写入的条目保留；本进程修改/删除过的 uid 以内存为准。
    const merged = Object.assign({}, diskAccounts);
    for (const uid of Object.keys(baseline)) {
      if (!Object.prototype.hasOwnProperty.call(localAccounts, uid)) delete merged[uid];
    }
    for (const uid of Object.keys(localAccounts)) {
      const had = Object.prototype.hasOwnProperty.call(baseline, uid);
      const changed = !had || tokenRefreshStateEntryKey(baseline[uid]) !== tokenRefreshStateEntryKey(localAccounts[uid]);
      if (changed || !Object.prototype.hasOwnProperty.call(merged, uid)) merged[uid] = localAccounts[uid];
    }
    const output = Object.assign({}, state, { accounts: merged });
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, TOKEN_REFRESH_STATE_FILE);
    try { fs.chmodSync(TOKEN_REFRESH_STATE_FILE, 0o600); } catch (_) {}
    state.accounts = merged;
    tokenRefreshStateBaseline = tokenRefreshStateSnapshot(merged);
    tokenRefreshStateMtimeMs = tokenRefreshStateFileMtime();
  } catch (error) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    log('[token-refresh] 写入每日刷新状态失败: ' + redactDiagnosticText(error && error.message || error, 300));
  }
}

function persistedTokenRefreshState(uid, signature) {
  const record = loadTokenRefreshState().accounts[String(uid || '')];
  // 旧版只有公开时间、没有对应的新凭据，不能据此跳过刷新或显示更晚的有效期。
  if (!record || record.signature !== signature || record.credentialsPersisted !== true) return null;
  return record;
}

/* [account-token-state] begin 备份凭据状态标记：只记录结论与时间，不含任何令牌内容。 */
/** 备份凭据指纹（只存哈希，不落任何令牌明文）：用于把拒绝标记绑定到具体凭据。
 *  同一份已吊销凭据被宿主重写时间戳/格式时签名会变，但指纹不变，仍按已拒绝处理；
 *  只有重新登录换到新链（指纹变化）才解除拒绝，避免重放死 refresh token。 */
function accountCredentialKeyFromAuth(auth) {
  try {
    const source = auth && typeof auth === 'object' ? auth : {};
    const tokenText = (value) => (typeof value === 'string' ? value : '');
    const refresh = tokenText(source.refreshToken) || tokenText(source.refresh_token);
    const access = tokenText(source.accessToken) || tokenText(source.access_token);
    const seed = refresh || access;
    if (!seed) return '';
    return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
  } catch (_) { return ''; }
}
function accountBackupCredentialKey(file) {
  if (!file) return '';
  try {
    const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8')));
    const auth = raw && raw.auth && typeof raw.auth === 'object' ? raw.auth : {};
    return accountCredentialKeyFromAuth(auth);
  } catch (_) { return ''; }
}

/* 旧版无感登录由 WorkDaddy 代为换票入库的凭据（issue #141）。
 * 当年的入库函数会给 auth 写入 notBeforePolicy，客户端自己从不写这个字段；令牌一旦被客户端
 * 换发，auth 会被客户端写回的结构整体替换。所以字段还在、且 access token 的签发时间等于
 * 认证时间，就说明这条链由 WorkDaddy 签发、此后从未被客户端换发过。这种会话缺少设备绑定，
 * 载入客户端后会被服务端拒绝并连带整条刷新链作废：一律按已吊销展示与拦截，不换发、不签到、
 * 不允许切入客户端，等用户重新登录。结论只从备份内容推导、不落记录，重新登录后即自动恢复。 */
const UNBOUND_SEAMLESS_REASON = 'seamless-unbound';
const unboundSeamlessMemo = new Map();
function isUnboundSeamlessAuth(auth) {
  if (!auth || typeof auth !== 'object' || !Object.prototype.hasOwnProperty.call(auth, 'notBeforePolicy')) return false;
  try {
    const payload = String(auth.accessToken || auth.access_token || '').split('.')[1];
    if (!payload) return false;
    const claims = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    return claims.iat === claims.auth_time;
  } catch (_) {
    return false;
  }
}
function unboundSeamlessAccountRejection(uid, signature) {
  if (!signature) return null;
  const key = String(uid || '');
  try {
    const memo = unboundSeamlessMemo.get(key);
    if (memo && memo.signature === signature) return memo.result;
    const cached = typeof backupAuthRuntimeCache !== 'undefined' ? backupAuthRuntimeCache.get(key) : null;
    let auth = cached && cached.signature === signature && cached.root && cached.root.auth ? cached.root.auth : null;
    if (!auth) {
      const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(key), 'utf8')));
      auth = raw && raw.auth && typeof raw.auth === 'object' ? raw.auth : null;
    }
    const result = isUnboundSeamlessAuth(auth)
      ? { signature, credentialsPersisted: false, authRejected: true, rejectedAt: null, rejectedReason: UNBOUND_SEAMLESS_REASON }
      : null;
    unboundSeamlessMemo.set(key, { signature, result });
    return result;
  } catch (_) {
    return null;
  }
}
function persistedAccountRejection(uid, signature) {
  const record = loadTokenRefreshState().accounts[String(uid || '')];
  if (!record || record.authRejected !== true || !signature) return unboundSeamlessAccountRejection(uid, signature);
  if (record.signature === signature) return record;
  // 签名变了先看是不是同一份凭据（仅 mtime/size 被宿主重写）：同指纹继续按已拒绝处理。
  if (record.credentialKey) {
    try {
      const currentKey = accountBackupCredentialKey(accountBackupFile(uid));
      // 读不出指纹（取钥失败/文件写盘瞬间）时保守保留拒绝结论，不能当作新链放行。
      if (!currentKey || currentKey === record.credentialKey) return record;
      // 已换成新链：旧拒绝记录不再适用，再看新链本身是否旧版无感登录签发的未换发凭据。
      return unboundSeamlessAccountRejection(uid, signature);
    } catch (_) { return record; }
  }
  // 旧版本拒绝记录没有凭据指纹：签名变化无法证明已经换成新链，保守保持拒绝；
  // 新登录/接回新链时由 clearTokenRejected / rememberTokenRefreshSuccess 显式清除记录。
  return record;
}

function markAccountAuthRejected(uid, signature, reason, credentialKey) {
  if (!signature) return;
  let key = typeof credentialKey === 'string' ? credentialKey : '';
  if (!key) {
    try {
      if (typeof accountBackupCredentialKey === 'function' && typeof accountBackupFile === 'function') {
        key = accountBackupCredentialKey(accountBackupFile(uid));
      }
    } catch (_) {}
  }
  const accounts = loadTokenRefreshState().accounts;
  const previous = accounts[String(uid)] || {};
  if (previous.authRejected === true && previous.signature === signature) return;
  const rejectedAt = Date.now();
  accounts[String(uid)] = {
    signature,
    credentialsPersisted: false,
    authRejected: true,
    rejectedAt,
    lastAttemptAt: rejectedAt,
    lastAttemptOk: false,
    rejectedReason: redactDiagnosticText(String(reason || ''), 120),
    ...(key ? { credentialKey: key } : {}),
  };
  saveTokenRefreshState();
  // 跨设备共用同一份导出会共享一条 refresh token 链，服务端复用检测会整链吊销；
  // 这句可诊断提示同时出现在日志与账号卡片的悬浮详情里。
  log(`[token-refresh] 账号 ${uid} 刷新凭据已被服务端吊销 可能另一台设备正在使用同一份导出备份 请在各设备分别官方登录 当前设备需要重新登录该账号`);
  // 立即通知账号页刷新状态，让卡片马上显示「凭据已被服务端吊销 请重新登录」与原因，
  // 而不是等下一次 60 秒轮询还停留在旧积分/读取失败状态。
  try { if (typeof notifyAccountsUpdated === 'function') notifyAccountsUpdated(); } catch (_) {}
}
/* [account-token-state] end */

/* [profile-client-running] begin 各产品账号池完全独立，不再用其它产品客户端是否运行来判断账号占用。 */
/* [profile-client-running] end */

/* [account-live-chain] begin 一条刷新链只能有一个换发者。
 * 官方刷新接口会轮换 refresh token：同一产品的登录位（宿主、官方 CLI、扩展共享登录文件）
 * 若同时拿旧值去换发，旧值立刻被吊销，其它还拿着旧值的地方都会变成 refresh token revoked。
 * 用户看到的就是「刚无感登录、还没使用就显示身份过期」。所以换发前必须先看这条链有没有
 * 正被本产品自己的登录态使用：被使用就只把那份登录态同步进来，一个请求都不发；没人使用
 * 时才换发。各产品账号池独立，不读取也不复制其它产品的凭据。 */
function liveSessionPath(profile) {
  if (!profile) return '';
  // 本产品的 WorkBuddy 宿主登录位按最新迁移位置动态解析（宿主运行期间从旧目录迁到
  // <数据根>/auth/ 后，静态 authFile 会指向一个已不存在的旧文件，导致持有者检测失效、
  // 误以为没人持有这条链而抢跑换发）。
  if (profile.kind === 'workbuddy') {
    if (typeof PROFILE !== 'undefined' && PROFILE && profile.id === PROFILE.id
      && typeof resolveAuthFileNow === 'function') {
      try {
        const dynamic = resolveAuthFileNow();
        if (dynamic) return dynamic;
      } catch (_) {}
    }
    // 同区其它产品扫 peer 登录位时也要跟随 5.13 的 auth/ 迁移，否则 codebuddy 侧看不到
    // WorkBuddy 宿主仍持有同一条刷新链，会抢跑换发或切入导致吊销。
    const baseFile = profile.authFile || (PROFILES[profile.id] && PROFILES[profile.id].authFile);
    if (baseFile && profile.dataRoot && typeof resolveWorkBuddyAuthFile === 'function') {
      try { return resolveWorkBuddyAuthFile(profile.dataRoot, baseFile); } catch (_) {}
    }
    if (baseFile) return baseFile;
  }
  if (profile.authFile) return profile.authFile;
  const base = PROFILES[profile.id];
  return base && base.authFile ? base.authFile : '';
}

function readSessionFile(file) {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return wdCompatContainsEncryptedFields(raw) ? wdCompatDecryptAuthJson(raw) : raw;
  } catch (_) {
    return null;
  }
}

/** 官方宿主写入的 <登录文件>.logged-out 是否仍然生效（未被新一轮登录覆盖）。
 *  标记比登录文件新（或文件已不存在）才代表当前处于主动退出；用户随后重新登录写入了
 *  更新的登录文件时，残留标记不再屏蔽宿主正在使用的新会话。 */
function isLogoutMarkerActive(file) {
  if (!file) return false;
  try {
    const marker = file + '.logged-out';
    if (!fs.existsSync(marker)) return false;
    if (!fs.existsSync(file)) return true;
    return fs.statSync(marker).mtimeMs >= fs.statSync(file).mtimeMs;
  } catch (_) {
    return false;
  }
}

/** 本产品宿主登录位当前是否正持有该 uid 的会话（不要求 token 仍新鲜/可解密）。
 *  currentAccount() 在解析冲突或凭据降级时会返回 null，但宿主可能仍在使用登录文件；
 *  删除账号、导入不同链等操作必须能识别这种「正被宿主占用」的状态，否则会删掉或覆盖
 *  宿主正在读写的登录文件，下一次刷新立刻触发旧 refresh token 复用吊销（issue #117）。 */
function localHostLoginForUid(uid) {
  const id = String(uid || '');
  if (!id) return null;
  const file = liveSessionPath(PROFILE);
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    // 官方宿主看到 .logged-out 就按未登录处理：残留旧文件不构成持有。
    if (isLogoutMarkerActive(file)) return null;
  } catch (_) {
    return null;
  }
  let session = null;
  try { session = readSessionFile(file); } catch (_) { session = null; }
  if (session && session.account && accountIdentity(session.account) === id) {
    const auth = session.auth && typeof session.auth === 'object' ? session.auth : null;
    return { file, auth, unreadable: !auth };
  }
  // 取钥失败/加密信封解不开时按明文 account 字段兜底：只要同一 uid 就保守视为被持有。
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const acct = parsed && (parsed.account || (Array.isArray(parsed.accounts) ? parsed.accounts[0] : null));
    if (acct && accountIdentity(acct) === id) return { file, auth: null, unreadable: true };
  } catch (_) {}
  return null;
}

/* 官方 CodeBuddy CLI 与 CodeDaddy 共用同一套账号体系（国内版共用 <扩展数据根>/auth 目录）：
 * CLI 的登录文件 Tencent-Cloud.coding-copilot.info 是第三个「登录位」——它读的就是这个文件，
 * 没有稳定可探测的常驻进程名，但文件里有该账号的有效凭据就说明 CLI 可能正在使用这条链；
 * 同时官方不允许 CodeDaddy 与 CLI 停在两个不同账号上：在任意一边切号都必须把 CodeDaddy
 * 宿主登录态和 CLI 登录文件同步切到同一个账号，否则两边各拿一条链（或同一条链的旧副本）
 * 去换发，很快触发服务端复用检测把整条链一起吊销。 */
const CODEBUDDY_CLI_PROFILE_ID = 'codebuddy-cli';
// 不能拿 ~/.codebuddy/logs 判断 CLI 是否在运行：那是 CodeDaddy IDE 宿主扩展写 429 日志的共享目录，
// IDE 一开就会把日志目录写热。改为看进程表里有没有真正的 CLI 进程（并排除 IDE 与 WorkDaddy 自身进程）。
const CODEBUDDY_CLI_ACTIVITY_CACHE_MS = 5000;
let codeBuddyCliActivityCache = { at: 0, active: false };
function lineLooksLikeCodeBuddyCli(line) {
  const text = String(line || '').trim();
  if (!text) return false;
  // 排除 WorkDaddy / CodeDaddy 自身、插件脚本与 IDE 主进程/渲染进程，只保留官方 CLI 进程行。
  if (/workdaddy|codebuddy-cli-bridge|codebuddy-cli-plugin|codebuddy-cli-plugin-install/i.test(text)) return false;
  if (/\bworkbuddy(?:ai)?(?:\.exe)?(?:\s|$)/i.test(text)) return false;
  if (/\/Applications\/[^ ]*\/Contents\/MacOS\//i.test(text) || /\.app\/Contents\//i.test(text)) return false;
  if (/\/opt\/(?:CodeBuddy|WorkBuddy Code)/i.test(text) || /(?:CodeBuddy CN|WorkBuddy Code(?: CN)?)/i.test(text) || /(?:CodeBuddy|WorkBuddy Code)\.(?:exe|app)/i.test(text)) return false;
  if (/--type=|--inspect|extensionHost|workbench/i.test(text)) return false;
  if (/(?:^|[\/\\\s])daemon\.js(?:\s|$)/i.test(text)) return false;
  return /(?:^|[\/\\\s])codebuddy(?:[-_.][^\s]*)?(?:\s|$)/i.test(text);
}
function codeBuddyCliProcessDetected() {
  if (typeof spawnSync !== 'function') return false;
  let platform = '';
  try {
    if (typeof process !== 'undefined' && process && typeof process.platform === 'string') platform = process.platform;
  } catch (_) {}
  if (!platform && typeof IS_WIN !== 'undefined' && IS_WIN) platform = 'win32';
  if (!platform) return false;
  let result;
  try {
    if (platform === 'win32') {
      result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine'], {
        encoding: 'utf8', timeout: 3000, windowsHide: true,
      });
    } else {
      result = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 2000 });
    }
  } catch (_) { return false; }
  if (!result || result.error || result.status !== 0) return false;
  return String(result.stdout || '').split(/\r?\n/).some(lineLooksLikeCodeBuddyCli);
}
function codeBuddyCliRecentlyActive(now = Date.now()) {
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (codeBuddyCliActivityCache && Math.abs(t - codeBuddyCliActivityCache.at) < CODEBUDDY_CLI_ACTIVITY_CACHE_MS) {
    return codeBuddyCliActivityCache.active;
  }
  let active = false;
  try { active = codeBuddyCliProcessDetected(); } catch (_) { active = false; }
  codeBuddyCliActivityCache = { at: t, active };
  return active;
}
/* CodeDaddy 可见 IDE 探测已移除：WorkDaddy 与 CodeDaddy 可同时使用，不再因 IDE 可见而跳过换发。 */
function resolveCodeBuddyCliAuthFile() {
  const env = (typeof process !== 'undefined' && process.env) ? process.env : {};
  const explicit = String(env.CODEBUDDY_AUTH_FILE_PATH || '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (explicit && path.isAbsolute(explicit)) return path.resolve(explicit);
  let ext = '';
  try {
    ext = (typeof plat !== 'undefined' && plat && plat.extensionAuth) ? String(plat.extensionAuth) : '';
  } catch (_) { ext = ''; }
  if (!ext) return '';
  const rawId = String(env.CODEBUDDY_AUTH_ID || 'Tencent-Cloud.coding-copilot').trim() || 'Tencent-Cloud.coding-copilot';
  return path.join(ext, /\.info$/i.test(rawId) ? rawId : rawId + '.info');
}
function readCodeBuddyCliAuthSession() {
  const file = resolveCodeBuddyCliAuthFile();
  if (!file) return null;
  // 官方 CLI 自己主动退出会写 <登录文件>.logged-out：此时不是可用登录位，
  // 既不能被当作持有者/新链来源，也不能被自动同步重新登回。
  try { if (typeof isLogoutMarkerActive === 'function' && isLogoutMarkerActive(file)) return null; } catch (_) {}
  const session = readSessionFile(file);
  if (!session || !session.account || !session.auth || typeof session.auth !== 'object') return null;
  return { file, session };
}
function sessionCredentialNewer(nextAuth, baseAuth) {
  const next = sessionTimestamps(nextAuth || {});
  const base = sessionTimestamps(baseAuth || {});
  return next.lastRefresh > base.lastRefresh
    || (next.lastRefresh === base.lastRefresh && next.lastRefresh > 0 && next.expiresAt > base.expiresAt);
}
/** 两份凭据是不是同一条凭据（refreshToken 相同，没有 refreshToken 时比 accessToken）。
 * 时间戳刷新（lastRefreshTime 抬高）不算凭据更新：时间戳只影响本地冷却，不能因为一份
 * 文件刚被写盘刷了时间戳就把同一条旧链当成「更新的凭据」采用/覆盖回来。 */
function sameSessionCredential(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  // 只接受明文字段；解密失败时字段还是信封对象，String(obj) 会得到常量
  // "[object Object]"，把两份不相关的密文凭据误判成同一条。
  const tokenText = (value) => (typeof value === 'string' ? value : '');
  const ra = tokenText(a.refreshToken) || tokenText(a.refresh_token);
  const rb = tokenText(b.refreshToken) || tokenText(b.refresh_token);
  if (ra || rb) return ra === rb;
  const aa = tokenText(a.accessToken) || tokenText(a.access_token);
  const ab = tokenText(b.accessToken) || tokenText(b.access_token);
  // 两份都取不到明文字段（加密信封解不开/空凭据）时不能判成同一条链，
  // 否则冲突检测会把不同链当同链放过。
  if (!aa || !ab) return false;
  return aa === ab;
}
/* 同链副本仲裁：旧版跨产品镜像、手动导入或从别处复制的备份会把同一条刷新链（同一
 * sessionState）留在多个产品里。各产品账号池独立后不再同步新凭据，两边都拿这条链去换发
 * 就会触发服务端复用检测，而服务端吊销按账号（同 sub）生效，连坐在其它产品里正用着的
 * 同一账号。这里按「同一条链只留一个换发者」仲裁：宿主登录位正在用的优先，其次凭据时间戳
 * 更新的一方，再按产品固定顺序；落败副本不换发、不许切入本产品宿主，提示在本产品重新登录。
 * 同账号的不同链（各自登录新建的 sessionState）互不影响，WorkBuddy 与 CodeDaddy 仍可同时使用。 */
const CHAIN_OWNER_PRIORITY = ['workbuddy-cn', 'codebuddy-cn', 'workbuddy-ai', 'codebuddy-intl'];

function sessionChainKey(session) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
  if (!auth) return '';
  const state = String(auth.sessionState || '').trim();
  if (state) return 'state:' + state;
  const refresh = String(auth.refreshToken || auth.refresh_token || '');
  if (refresh) return 'refresh:' + refresh;
  const access = String(auth.accessToken || auth.access_token || '');
  return access ? 'access:' + access : '';
}

function profileAccountsDir(profile) {
  if (!profile) return '';
  try {
    if (typeof profileDataDir === 'function') {
      const dataDir = profileDataDir(profile);
      if (dataDir) return path.join(dataDir, 'accounts');
    }
  } catch (_) {}
  return profile.authFile ? path.join(path.dirname(profile.authFile), 'accounts') : '';
}

function chainHolderEntry(profileId, file, session, live) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
  const stamps = sessionTimestamps(auth);
  return {
    profileId,
    file: String(file || ''),
    uid: String((session && session.account && accountIdentity(session.account)) || ''),
    live: live === true,
    lastRefresh: stamps.lastRefresh,
    expiresAt: stamps.expiresAt,
  };
}

function chainHolderBeats(a, b) {
  if (!!a.live !== !!b.live) return !!a.live;
  if ((a.lastRefresh || 0) !== (b.lastRefresh || 0)) return (a.lastRefresh || 0) > (b.lastRefresh || 0);
  if ((a.expiresAt || 0) !== (b.expiresAt || 0)) return (a.expiresAt || 0) > (b.expiresAt || 0);
  const pa = CHAIN_OWNER_PRIORITY.indexOf(a.profileId);
  const pb = CHAIN_OWNER_PRIORITY.indexOf(b.profileId);
  return (pa === -1 ? 99 : pa) < (pb === -1 ? 99 : pb);
}

let chainPeerCache = { signature: '', entries: [] };
/** 同区域其它产品里保存的会话（宿主登录位 + 账号池备份 + CodeDaddy 的 CLI/扩展共享登录位）。
 *  只取判定同链所需的元数据，按候选文件 mtime/size 做短缓存，避免每次列表都全量解析。 */
function peerChainSnapshot() {
  const profiles = typeof PROFILES === 'object' && PROFILES ? PROFILES : {};
  const ownId = PROFILE && PROFILE.id;
  const candidates = [];
  for (const peer of Object.values(profiles)) {
    if (!peer || peer.id === ownId) continue;
    if (peer.region && PROFILE && PROFILE.region && peer.region !== PROFILE.region) continue;
    const liveFile = liveSessionPath(peer);
    try { if (liveFile && fs.existsSync(liveFile)) candidates.push({ profileId: peer.id, file: liveFile, live: true }); } catch (_) {}
    const accountsDir = profileAccountsDir(peer);
    if (accountsDir) {
      let names = [];
      try { names = fs.readdirSync(accountsDir); } catch (_) { names = []; }
      for (const name of names) {
        if (!name.endsWith('.info')) continue;
        candidates.push({ profileId: peer.id, file: path.join(accountsDir, name), live: false });
      }
    }
    if (peer.kind === 'codebuddy') {
      try {
        const cliFile = typeof resolveCodeBuddyCliAuthFile === 'function' ? resolveCodeBuddyCliAuthFile() : '';
        if (cliFile && fs.existsSync(cliFile)
          && !(typeof isLogoutMarkerActive === 'function' && isLogoutMarkerActive(cliFile))) {
          candidates.push({ profileId: peer.id, file: cliFile, live: true, requireDomain: true });
        }
      } catch (_) {}
      try {
        const shared = typeof readCodeBuddyOfficialSharedAuth === 'function' ? readCodeBuddyOfficialSharedAuth(peer) : null;
        if (shared && shared.file && fs.existsSync(shared.file)) candidates.push({ profileId: peer.id, file: shared.file, live: true, requireDomain: true });
      } catch (_) {}
    }
  }
  let signature = '';
  for (const item of candidates) {
    try {
      const stat = fs.statSync(item.file);
      signature += `${item.profileId}|${item.file}|${stat.mtimeMs}|${stat.size}\n`;
    } catch (_) {}
  }
  if (chainPeerCache.signature === signature && Array.isArray(chainPeerCache.entries)) return chainPeerCache.entries;
  const entries = [];
  for (const item of candidates) {
    const session = readSessionFile(item.file);
    if (!session || !session.account || !session.auth || typeof session.auth !== 'object') continue;
    if (item.requireDomain) {
      const ownerProfile = profiles[item.profileId] || (PROFILE && PROFILE.id === item.profileId ? PROFILE : null);
      if (ownerProfile && !sessionDomainMatchesProfile(session, ownerProfile)) continue;
    }
    const key = sessionChainKey(session);
    if (!key) continue;
    const entry = chainHolderEntry(item.profileId, item.file, session, item.live);
    entry.key = key;
    entries.push(entry);
  }
  chainPeerCache = { signature, entries };
  return entries;
}

/** CodeDaddy 自身的官方登录位（扩展共享登录文件 + 官方 CLI 登录文件）也是本产品正在使用的
 *  登录位：宿主/CLI 会拿它们手里的刷新链自行续期，同链仲裁时必须和宿主登录位同等计入，
 *  否则 CodeDaddy 会把自己 CLI/共享位正在用的链接误判成其它产品持有。 */
function ownCodeBuddyLoginHolders(key) {
  const entries = [];
  if (!PROFILE || PROFILE.kind !== 'codebuddy' || !key) return entries;
  const push = (file, session) => {
    if (!session || !session.account || !session.auth || typeof session.auth !== 'object') return;
    if (sessionChainKey(session) !== key) return;
    if (!sessionDomainMatchesProfile(session, PROFILE)) return;
    const entry = chainHolderEntry(PROFILE.id, file, session, true);
    entry.key = key;
    entries.push(entry);
  };
  try {
    if (typeof readCodeBuddyOfficialSharedAuth === 'function') {
      const shared = readCodeBuddyOfficialSharedAuth(PROFILE);
      if (shared && shared.session) push(shared.file, shared.session);
    }
  } catch (_) {}
  try {
    if (typeof readCodeBuddyCliAuthSession === 'function') {
      const cli = readCodeBuddyCliAuthSession();
      if (cli && cli.session) push(cli.file, cli.session);
    }
  } catch (_) {}
  return entries;
}

function collectChainHolders(session, uid) {
  const key = sessionChainKey(session);
  if (!key) return [];
  const wantedUid = String(uid || (session && session.account ? accountIdentity(session.account) : '') || '');
  const ownProfileId = PROFILE && PROFILE.id;
  const holders = [];
  const keep = (entry) => !wantedUid || !entry.uid || entry.uid === wantedUid;
  const ownBackup = chainHolderEntry(ownProfileId, '', session, false);
  if (keep(ownBackup)) holders.push(ownBackup);
  const ownLiveFile = liveSessionPath(PROFILE);
  const ownLive = readSessionFile(ownLiveFile);
  if (ownLive && sessionChainKey(ownLive) === key) {
    const ownLiveEntry = chainHolderEntry(ownProfileId, ownLiveFile, ownLive, true);
    if (keep(ownLiveEntry)) holders.push(ownLiveEntry);
  }
  for (const entry of ownCodeBuddyLoginHolders(key)) {
    if (keep(entry)) holders.push(entry);
  }
  for (const entry of peerChainSnapshot()) {
    if (entry.key !== key || !keep(entry)) continue;
    holders.push(entry);
  }
  return holders;
}

/** 这条刷新链是否由优先级更高的其它产品副本持有。返回胜出对手信息，或 null 表示本产品可用。 */
function foreignChainOwner(session, uid) {
  try {
    const holders = collectChainHolders(session, uid);
    if (!holders.length) return null;
    let best = holders[0];
    for (let i = 1; i < holders.length; i++) {
      if (chainHolderBeats(holders[i], best)) best = holders[i];
    }
    if (!best) return null;
    return best.profileId === (PROFILE && PROFILE.id) ? null : best;
  } catch (_) {
    return null;
  }
}

/** 本产品登录位文件存在却读不出有效会话（宿主正在写盘/切换瞬间）。此时无法确认持有者，
 * 按「可能被宿主持有」处理：本轮不换发，避免拿刚被轮换掉的 refresh token 抢跑。 */
function ownLiveSessionUnreadable() {
  const ownFile = liveSessionPath(PROFILE);
  if (!ownFile) return false;
  try {
    // 官方宿主已写入退出标记：当前是未登录而不是「登录位读不出」，不能按被持有处理。
    if (typeof isLogoutMarkerActive === 'function' ? isLogoutMarkerActive(ownFile) : fs.existsSync(ownFile + '.logged-out')) return false;
    if (!fs.existsSync(ownFile)) {
      // 独立应用不连接宿主页面，无法据此判断宿主仍持有登录态，按「没人持有」处理。
      return false;
    }
    if (!(fs.statSync(ownFile).size > 0)) return true;
  } catch (_) { return false; }
  return !readSessionFile(ownFile);
}

/** 当前产品宿主认可的登录签发域名：优先使用 profile 声明的 hostAuthHosts，
 *  未声明时回退到认证 host / API host（兼容旧配置与测试夹具），跨区域仍拒绝。
 *  WorkBuddy 5.13 宿主只刷新自身登录域签发的凭据，codebuddy.cn 签发的链写进去会立刻判失效。 */
function profileAuthHosts(profile = PROFILE) {
  const hosts = [];
  const explicit = profile && Array.isArray(profile.hostAuthHosts) ? profile.hostAuthHosts : [];
  const values = explicit.length ? explicit : [profile && profile.authApiHost, profile && profile.apiHost];
  for (const value of values) {
    const host = String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}
/** 签发域是否符合产品登录域：官方不同版本会写 www、不带 www 或子域，
 *  与 lib.js 的 origin 规则保持一致，只接受本产品根域及其子域，跨区仍拒绝。 */
function profileAuthHostMatches(host, profile = PROFILE) {
  const value = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  const expectedHosts = profileAuthHosts(profile);
  if (!expectedHosts.length || !value) return true;
  if (expectedHosts.includes(value)) return true;
  return expectedHosts.some((expected) => {
    const root = expected.replace(/^www\./, '');
    return value === root || value.endsWith('.' + root);
  });
}
/** 登录文件的签发域是否属于当前产品所在区域（避免把国际版/国内版登录文件当成同一条链）。
 *  profile 可选：扫描同区其它产品（CLI / 扩展共享登录位）时按对方产品的登录域判断。 */
function sessionDomainMatchesProfile(session, profile = PROFILE) {
  try {
    const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
    const domainValue = auth.domain != null ? auth.domain : session.domain;
    const raw = typeof domainValue === 'string' ? domainValue.toLowerCase() : '';
    const host = raw ? raw.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0] : '';
    return profileAuthHostMatches(host, profile);
  } catch (_) { return true; }
}
/** 顶层扁平凭据副本（官方 CLI / 宿主 hosted-CLI 转换格式）使用的字段名。 */
const FLAT_CREDENTIAL_KEYS = ['token', 'accessToken', 'refreshToken', 'expiresAt', 'domain'];
/** 移除文件顶层的扁平凭据副本（token/accessToken/refreshToken/expiresAt/domain/converted）。 */
function stripFlatCredentialFields(output) {
  if (!output || typeof output !== 'object') return output;
  for (const key of FLAT_CREDENTIAL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(output, key)) delete output[key];
  }
  if (Object.prototype.hasOwnProperty.call(output, 'converted')) delete output.converted;
  return output;
}
/** 把会话 auth 同步到模板文件顶层的扁平凭据副本（token/accessToken/refreshToken/expiresAt/domain）。
 * 官方 hosted-CLI 登录文件里 accessToken 是 `<账号 uid>+<raw accessToken>` 的包装格式；模板是
 * 这种明文扁平格式时必须照样重写，不能把裸 token 塞回去。模板没有扁平字段时原样返回。
 * 加密信封格式（WorkBuddy 宿主会话文件 workbuddy-desktop.info / 扩展共享文件）不是这种明文
 * 扁平格式：宿主和 hosted CLI 都只读 auth 信封里的凭据，顶层扁平副本是 WorkDaddy 旧格式
 * 残留——宿主每次刷新只更新 auth，旧扁平副本会停在刷新前的 refresh token 上；而任何为对齐
 * 它做的写盘又会被宿主 FileAuthenticationStorage 当成外部会话变更（session JSON 变了）触发
 * 一次 immediate 刷新，形成「刷新 → 旧副本 → 修复写盘 → 再刷新」的循环。所以这里直接移除。 */
function syncFlatCredentialFields(output, template, auth, account) {
  if (!output || !template || !auth || typeof auth !== 'object') return output;
  if (typeof wdCompatContainsEncryptedFields === 'function' && wdCompatContainsEncryptedFields(template)) {
    return stripFlatCredentialFields(output);
  }
  const hasFlat = FLAT_CREDENTIAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(template, key))
    || template.converted !== undefined;
  if (!hasFlat) return output;
  const access = typeof auth.accessToken === 'string' ? auth.accessToken
    : (typeof auth.access_token === 'string' ? auth.access_token : '');
  const refresh = typeof auth.refreshToken === 'string' ? auth.refreshToken
    : (typeof auth.refresh_token === 'string' ? auth.refresh_token : '');
  const uid = account ? accountIdentity(account) : '';
  if (access) {
    output.token = access;
    const prevToken = typeof template.token === 'string' ? template.token : '';
    const prevAccess = typeof template.accessToken === 'string' ? template.accessToken : '';
    const prevUid = template.account ? accountIdentity(template.account) : '';
    const wrapped = !!(prevUid && prevToken && prevAccess === prevUid + '+' + prevToken);
    output.accessToken = wrapped && uid ? uid + '+' + access : access;
  }
  if (refresh) output.refreshToken = refresh;
  if (auth.expiresAt != null) output.expiresAt = auth.expiresAt;
  if (auth.domain) output.domain = auth.domain;
  return output;
}
/** 登录位文件顶层扁平凭据副本清理：
 * - 加密信封格式（WorkBuddy 宿主会话文件 workbuddy-desktop.info / 扩展共享文件）：宿主和 hosted
 *   CLI 都只读 auth 信封，顶层扁平副本是旧格式残留。宿主每次刷新只更新 auth，扁平副本留在
 *   刷新前的旧 refresh token 上；而任何对齐写盘又会被宿主 watcher 当成外部会话变更（整个
 *   session JSON 变了）再触发一次 immediate 刷新，形成重复刷新循环。这里直接删除，删除后
 *   宿主自己的写盘也不会再带出这些字段。只动顶层残留键，auth 信封、骨架与其它字段原样保留。
 * - 明文扁平格式（官方独立 CLI 的 Tencent-Cloud.coding-copilot.info）：把扁平副本对齐到 auth，
 *   避免 CLI 拿刷新前的旧 refresh token 换发触发复用检测。
 * 已干净或不含扁平副本时不写盘。返回是否真正写入。 */
function repairFlatCredentialFile(file) {
  if (!file) return false;
  let text = '';
  let raw = null;
  try {
    text = fs.readFileSync(file, 'utf8');
    raw = JSON.parse(text);
  } catch (_) { return false; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const allFlatKeys = FLAT_CREDENTIAL_KEYS.concat(['converted']);
  const hasFlat = allFlatKeys.some((key) => Object.prototype.hasOwnProperty.call(raw, key));
  if (!hasFlat) return false;
  const encrypted = typeof wdCompatContainsEncryptedFields === 'function' && wdCompatContainsEncryptedFields(raw);
  let output = Object.assign({}, raw);
  let changed = false;
  if (encrypted) {
    stripFlatCredentialFields(output);
    changed = allFlatKeys.some((key) => Object.prototype.hasOwnProperty.call(raw, key));
    // 清理旧格式残留会改变 decode 出来的 session JSON（少了这些顶层键）：宿主和 hosted CLI
    // 都会因此触发一次 immediate 刷新，清理反而可能制造两个认证源并发换发。把 lastRefreshTime
    // 刷成当前时间（accessToken 剩余充足时才做），让两边的 30 秒 success-cooldown 拦下这次
    // 立即刷新；凭据原样保留，按原信封模板重新封装。
    try {
      const session = wdCompatDecryptAuthJson(JSON.parse(text));
      const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
      const now = Date.now();
      if (auth && Number(auth.expiresAt || 0) - now > 24 * 3600 * 1000
        && !(Number(auth.lastRefreshTime || 0) > 0 && now - Number(auth.lastRefreshTime) < 10000)
        && typeof wdCompatEncryptAuthJson === 'function') {
        auth.lastRefreshTime = now;
        stripFlatCredentialFields(session);
        output = wdCompatEncryptAuthJson(session, raw);
      }
    } catch (_) {}
  } else {
    let session = raw;
    try {
      if (wdCompatContainsEncryptedFields(raw)) session = wdCompatDecryptAuthJson(JSON.parse(text));
    } catch (_) { return false; }
    const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
    if (!auth) return false;
    const account = (session && session.account) || raw.account || {};
    syncFlatCredentialFields(output, raw, auth, account);
    changed = FLAT_CREDENTIAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(raw, key) && output[key] !== raw[key]);
  }
  if (!changed) return false;
  // 读后文件若被宿主并发改写（又刷新了一次），放弃本次写入，留给下一次变更事件处理。
  try { if (fs.readFileSync(file, 'utf8') !== text) return false; } catch (_) { return false; }
  const tmp = file + '.wdd-flat.' + process.pid + '.' + Math.random().toString(36).slice(2);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return true;
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}
/** 明文会话的内存版时间戳刷新：把 auth.lastRefreshTime 置为当前时间，token 一律不动。
 * 官方宿主 / 官方 CLI 读入会话后只要 lastRefreshTime 距今 < 30 秒就会跳过「恢复即立即刷新」
 * （success-cooldown）。写入宿主原生服务或 CLI 登录文件前先刷时间戳，避免刚写入的
 * refresh token 被宿主与 hosted CLI 两个认证源同时拿去换发、触发复用检测整链吊销。
 * accessToken 剩余有效期不足 1 天或 10 秒内刚刷过时不动。返回是否修改。 */
function freshenSessionRefreshTimestamp(session, nowMs) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
  if (!auth) return false;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const expiresAt = Number(auth.expiresAt || 0);
  const lastRefresh = Number(auth.lastRefreshTime || 0);
  if (!(expiresAt - now > 24 * 3600 * 1000)) return false;
  if (lastRefresh > 0 && now - lastRefresh < 10000) return false;
  if (lastRefresh > now) return false;
  auth.lastRefreshTime = now;
  return true;
}
/** 切号写宿主前把备份的 auth.lastRefreshTime 刷成当前时间：宿主与 hosted CLI（嵌入 CLI）
 * 恢复登录文件后都会立即 scheduleRefreshSession(true)，而两边都有 30 秒 success-cooldown
 * （lastRefreshTime 距今 < 30s 时跳过换发）。不刷的话两个认证源会同时拿刚写入的 refresh
 * token 抢跑换发——服务端轮换后落后一方再用旧值就触发复用检测，整条链吊销（15:06 切号事故）。
 * 只改本地时间戳、不换 token；accessToken 剩余有效期不足 1 天时不改（避免把必须发生的刷新
 * 也一起推迟）。加密信封按原模板重新封装，明文备份直接改。返回是否写入。 */
function freshenBackupRefreshTimestamp(file) {
  if (!file) return false;
  let text = '';
  let template = null;
  try {
    text = fs.readFileSync(file, 'utf8');
    template = JSON.parse(text);
  } catch (_) { return false; }
  if (!template || typeof template !== 'object' || Array.isArray(template)) return false;
  const encrypted = typeof wdCompatContainsEncryptedFields === 'function' && wdCompatContainsEncryptedFields(template);
  let session = template;
  if (encrypted) {
    try { session = wdCompatDecryptAuthJson(JSON.parse(text)); } catch (_) { return false; }
  }
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
  if (!auth) return false;
  const now = Date.now();
  const expiresAt = Number(auth.expiresAt || 0);
  const lastRefresh = Number(auth.lastRefreshTime || 0);
  if (!(expiresAt - now > 24 * 3600 * 1000)) return false;
  if (lastRefresh > 0 && now - lastRefresh < 10000) return false;
  auth.lastRefreshTime = now;
  let output = session;
  if (encrypted) {
    if (typeof wdCompatEncryptAuthJson !== 'function') return false;
    try { output = wdCompatEncryptAuthJson(session, template); } catch (_) { return false; }
  }
  try { if (fs.readFileSync(file, 'utf8') !== text) return false; } catch (_) { return false; }
  const tmp = file + '.wdd-fresh.' + process.pid + '.' + Math.random().toString(36).slice(2);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return true;
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}
/** 生成官方 CLI 登录文件内容：以 CLI 原文件为骨架（保留 id/converted/accounts 等字段），
 * 只替换 account/auth，并把顶层扁平 token 副本（token/accessToken/refreshToken/expiresAt）
 * 对齐到 auth，避免 CLI 里留着一份旧 refresh token 被拿去换发触发复用检测。 */
function buildCodeBuddyCliAuthOutput(templateRaw, session) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : {};
  const template = templateRaw && typeof templateRaw === 'object' && !Array.isArray(templateRaw) ? templateRaw : {};
  const account = session && session.account && typeof session.account === 'object' ? session.account : template.account;
  const output = Object.assign({}, template, { account, auth });
  if (Array.isArray(template.accounts)) output.accounts = [account];
  if (Array.isArray(template.allAccounts)) output.allAccounts = [account];
  syncFlatCredentialFields(output, template, auth, account);
  // CLI 自己的登录文件是明文会话；只有模板本身是密文信封时才按模板重新封装。
  if (wdCompatContainsEncryptedFields(template)) {
    if (typeof wdCompatEncryptAuthJson !== 'function') return null;
    return wdCompatEncryptAuthJson(output, template);
  }
  return output;
}
function codeBuddyCliSessionEquals(currentSession, nextSession) {
  if (!currentSession || !nextSession) return false;
  if (accountIdentity(currentSession.account) !== accountIdentity(nextSession.account)) return false;
  const a = currentSession.auth || {};
  const b = nextSession.auth || {};
  // 只比较账号与 token：写盘前会刷新 lastRefreshTime（防 CLI 重读文件后立即抢跑换发），
  // 若把时间戳算进「是否一致」，每次 15 秒同步都会因为时间戳不同重写 CLI 文件、反复触发
  // CLI 重载。同一份 token 仅时间戳不同不算需要写入的变更。
  return String(a.refreshToken || a.refresh_token || '') === String(b.refreshToken || b.refresh_token || '')
    && String(a.accessToken || a.access_token || '') === String(b.accessToken || b.access_token || '');
}
/** 把会话写入官方 CLI 登录文件（切换账号 / 对齐残留副本）。已一致时不写盘，避免触发 CLI 重载。 */
function writeCodeBuddyCliAuthSession(session, options = {}) {
  const file = options.file || resolveCodeBuddyCliAuthFile();
  if (!file || !session || !session.account || !session.auth) return { synced: false, skipped: true, reason: 'invalid', file };
  // 自动同步/刷新镜像不得把用户主动退出的官方 CLI 重新登回；只有显式切号（force 或
  // clearLogoutMarker）才允许清除退出标记并把 CLI 对齐到目标账号。
  const clearLogoutMarker = options.clearLogoutMarker === true || options.force === true;
  try {
    if (!clearLogoutMarker && typeof isLogoutMarkerActive === 'function' && isLogoutMarkerActive(file)) {
      return { synced: false, skipped: true, reason: 'logged-out', file };
    }
  } catch (_) {}
  let templateRaw = null;
  try { templateRaw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { templateRaw = null; }
  let currentSession = null;
  if (templateRaw) {
    try {
      currentSession = wdCompatContainsEncryptedFields(templateRaw)
        ? wdCompatDecryptAuthJson(JSON.parse(JSON.stringify(templateRaw)))
        : templateRaw;
    } catch (_) { currentSession = null; }
  }
  if (!options.force && currentSession && codeBuddyCliSessionEquals(currentSession, session)) {
    return { synced: false, skipped: true, reason: 'already-synced', file };
  }
  if (currentSession && currentSession.account && currentSession.auth) {
    // 镜像/对齐更新不能把 CLI 里更新的凭据倒退回旧值；切换账号时账号不同不受此限。
    if (options.requireNewer && accountIdentity(currentSession.account) !== accountIdentity(session.account)) {
      return { synced: false, skipped: true, reason: 'other-account', file };
    }
    if (accountIdentity(currentSession.account) === accountIdentity(session.account)
        && sessionCredentialNewer(currentSession.auth, session.auth)
        && !sameSessionCredential(currentSession.auth, session.auth)) {
      // 同账号且 CLI 手里是更新的另一份凭据：即使切号强制写也不能倒退成旧值，
      // 否则 CLI 的旧 refresh token 已轮换、被覆盖后会与宿主/官方服务抢跑吊销整链。
      return { synced: false, skipped: true, reason: 'current-newer', file };
    }
  }
  // 真正要写盘了：CLI 读入写入后的登录文件会立刻 scheduleRefreshSession(true)。把输出副本的
  // lastRefreshTime 刷成当前时间（不动 token），CLI 的 30s success-cooldown 就会跳过这次
  // 抢跑换发，避免它拿刚写进去的 refresh token 把 CodeDaddy 手里的同一条链换旧。
  const sessionToWrite = Object.assign({}, session);
  if (session && session.auth && typeof session.auth === 'object') {
    sessionToWrite.auth = Object.assign({}, session.auth);
    freshenSessionRefreshTimestamp(sessionToWrite);
  }
  const output = buildCodeBuddyCliAuthOutput(templateRaw, sessionToWrite);
  if (!output) return { synced: false, skipped: true, reason: 'encrypt-unavailable', file };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // 只有显式切号/对齐才清除官方 CLI 的退出标记；自动镜像保留用户主动退出状态。
    if (clearLogoutMarker) { try { fs.unlinkSync(file + '.logged-out'); } catch (_) {} }
    const tmp = file + '.wdd-cli.' + process.pid + '.' + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return { synced: true, ok: true, file };
  } catch (error) {
    return { synced: false, ok: false, file, error: (error && error.message) || String(error) };
  }
}
/** 镜像到 CodeDaddy 后：官方 CLI 登录文件若也是这个账号且是旧凭据，同样更新成最新。 */
function syncCodeBuddyCliAuthForUid(uid, sourceFile) {
  if (PROFILE.kind !== 'codebuddy') return false;
  if (!sourceFile) return false;
  const current = readCodeBuddyCliAuthSession();
  if (!current) return false;
  if (accountIdentity(current.session.account) !== String(uid)) return false;
  if (!sessionDomainMatchesProfile(current.session)) return false;
  const source = readSessionFile(sourceFile);
  if (!source || !source.account || !source.auth) return false;
  const result = writeCodeBuddyCliAuthSession(source, { file: current.file, requireNewer: true });
  return result.synced === true;
}
/** syncCodeBuddyAuth 用：CLI 登录文件与宿主同账号且凭据更新时采用它（防止拿旧值刷新）。 */
function adoptCodeBuddyCliSession(session) {
  if (PROFILE.kind !== 'codebuddy' || !session || !session.account || !session.auth) return session;
  try {
    const cli = readCodeBuddyCliAuthSession();
    const cliAuth = cli && cli.session && cli.session.auth;
    if (cli && cli.session && cli.session.account
        && cliAuth && typeof cliAuth === 'object'
        && (cliAuth.accessToken || cliAuth.access_token || cliAuth.refreshToken || cliAuth.refresh_token)
        && accountIdentity(cli.session.account) === accountIdentity(session.account)
        && sessionDomainMatchesProfile(cli.session)
        && sessionCredentialNewer(cliAuth, session.auth)
        && !sameSessionCredential(cliAuth, session.auth)) {
      return cli.session;
    }
  } catch (_) {}
  return session;
}
/** 找到同账号、同区域、凭据比 baseAuth 更新的官方登录位（官方 CLI / 扩展共享登录文件）。
 * 官方 CLI 或官方共享文件自己刷新过时，本产品必须采用它的新凭据：手里的旧 refresh token
 * 已经被轮换掉，拿去换发或写回宿主都会触发复用检测把整条链一起吊销。 */
function newerPeerSessionForUid(uid, baseAuth) {
  if (PROFILE.kind !== 'codebuddy') return null;
  const wanted = String(uid || '');
  if (!wanted) return null;
  const candidates = [];
  try {
    const cli = readCodeBuddyCliAuthSession();
    if (cli && cli.session) candidates.push({ session: cli.session, source: CODEBUDDY_CLI_PROFILE_ID });
  } catch (_) {}
  try {
    if (typeof readCodeBuddyOfficialSharedAuth === 'function') {
      const shared = readCodeBuddyOfficialSharedAuth();
      if (shared && shared.session) candidates.push({ session: shared.session, source: 'official-shared' });
    }
  } catch (_) {}
  let best = null;
  for (const item of candidates) {
    const s = item.session;
    if (!s || !s.account || !s.auth || typeof s.auth !== 'object') continue;
    if (accountIdentity(s.account) !== wanted) continue;
    if (!(s.auth.accessToken || s.auth.access_token || s.auth.refreshToken || s.auth.refresh_token)) continue;
    if (!sessionDomainMatchesProfile(s)) continue;
    if (baseAuth && !sessionCredentialNewer(s.auth, baseAuth)) continue;
    // 同一条凭据只是时间戳被刷高不算「官方登录位更新过」：不能拿它覆盖/采用。
    if (baseAuth && sameSessionCredential(s.auth, baseAuth)) continue;
    if (!best || sessionCredentialNewer(s.auth, best.session.auth)) best = item;
  }
  return best;
}
/** 采用同账号官方登录位里更新的凭据（只换 auth，保留会话原结构）。 */
function adoptNewerPeerSession(session) {
  if (!session || !session.account || !session.auth) return session;
  try {
    const newer = newerPeerSessionForUid(accountIdentity(session.account), session.auth);
    if (newer && newer.session && newer.session.auth) return Object.assign({}, session, { auth: newer.session.auth });
  } catch (_) {}
  return session;
}
/** WorkDaddy / CodeDaddy 备份在换发或切号前：若同账号的官方 CLI / 扩展共享登录文件里有更新
 * 凭据，先把它写回备份（保留原信封加密格式），避免拿被轮换掉的旧 refresh token 去换发/写宿主。 */
function adoptNewerPeerSessionIntoBackup(uid) {
  let file = '';
  let text = '';
  let stored = null;
  let root = null;
  try {
    file = accountBackupFile(uid);
    text = fs.readFileSync(file, 'utf8');
    stored = JSON.parse(text);
    // 解密会原地改写对象，模板必须另留一份未解密的原始结构。
    root = wdCompatContainsEncryptedFields(stored) ? wdCompatDecryptAuthJson(JSON.parse(text)) : stored;
  } catch (_) { return false; }
  const auth = root && root.auth && typeof root.auth === 'object' ? root.auth : null;
  if (!auth) return false;
  const newer = newerPeerSessionForUid(uid, auth);
  if (!newer) return false;
  const nextRoot = Object.assign({}, root, { auth: newer.session.auth });
  let saved = null;
  try {
    saved = persistRefreshedAccount(uid, file, nextRoot, stored, accountBackupSignature(file), text);
  } catch (_) { return false; }
  if (!saved || saved.persisted !== true) return false;
  try { if (typeof clearTokenRejected === 'function') clearTokenRejected(uid); } catch (_) {}
  return true;
}
/** CodeDaddy 宿主会话落盘后，把官方 CLI 登录文件强制对齐到同一个账号（同账号更新刷新为新凭据）。 */
function reconcileCodeBuddyCliAuth(session, options = {}) {
  if (PROFILE.kind !== 'codebuddy') return { synced: false, skipped: true, reason: 'not-codebuddy' };
  if (!session || !session.account || !session.auth) return { synced: false, skipped: true, reason: 'no-session' };
  if (!sessionDomainMatchesProfile(session)) return { synced: false, skipped: true, reason: 'other-region' };
  return writeCodeBuddyCliAuthSession(session, {
    force: options.force === true,
    clearLogoutMarker: options.clearLogoutMarker === true || options.force === true,
  });
}

/** 收集正在使用该账号登录态的本产品登录位；各产品账号池独立，不再读取其它产品。
 *  同一官方账号在不同产品分别登录各自形成独立刷新链，互不充当持有者。 */
function liveAccountHolders(uid) {
  const wanted = String(uid || '');
  if (!wanted) return [];
  const nowMs = Date.now();
  const holders = [];
  const consider = (holder) => {
    const auth = holder && holder.session && holder.session.auth;
    if (!auth || typeof auth !== 'object') return;
    const liveAuth = auth;
    if (!(liveAuth.accessToken || liveAuth.access_token || liveAuth.refreshToken || liveAuth.refresh_token)) return;
    const stamps = sessionTimestamps(liveAuth);
    // refreshToken 也过期才是真的失效；accessToken 过期但 refreshToken 仍有效时，
    // 宿主手里的登录态还在这条链上，本产品抢先换发会当场让它手里的 refreshToken 被吊销。
    if (stamps.refreshExpiresAt > 0 && stamps.refreshExpiresAt <= nowMs) return;
    const hasRefresh = !!(liveAuth.refreshToken || liveAuth.refresh_token);
    if (!hasRefresh && stamps.expiresAt > 0 && stamps.expiresAt <= nowMs) return;
    holders.push(holder);
  };
  const considerSession = (profileId, file, session, extra) => {
    const acct = session && session.account;
    if (!acct || accountIdentity(acct) !== wanted) return;
    if (!session || !session.auth || typeof session.auth !== 'object') return;
    consider(Object.assign({ profileId, file, session }, extra || {}));
  };
  // 本产品自己的登录文件永远算持有者（宿主就拿着这条链，daemon 绝不能抢着换发）。
  // 官方宿主看到 <登录文件>.logged-out 就按未登录处理：残留旧文件不算持有，避免假退出后
  // 旧文件被当作活跃链继续参与判定/接回。
  const ownFile = liveSessionPath(PROFILE);
  let ownLoggedOut = false;
  try {
    ownLoggedOut = !!ownFile && PROFILE.kind === 'workbuddy'
      && (typeof isLogoutMarkerActive === 'function' ? isLogoutMarkerActive(ownFile) : fs.existsSync(ownFile + '.logged-out'));
  } catch (_) {}
  considerSession(PROFILE.id, ownFile, ownLoggedOut ? null : readSessionFile(ownFile));
  // 官方扩展共享登录文件与官方 CodeBuddy CLI 登录位属于 CodeDaddy 自身的账号体系；
  // WorkDaddy 等其它产品不读取、不采用它们的凭据，避免重新形成跨产品共用刷新链。
  if (PROFILE.kind !== 'codebuddy') return holders;
  if (typeof readCodeBuddyOfficialSharedAuth === 'function') {
    try {
      const shared = readCodeBuddyOfficialSharedAuth();
      if (shared) {
        considerSession(PROFILE.id, shared.file, shared.session, { content: shared.content });
      }
    } catch (_) {}
  }
  if (typeof readCodeBuddyCliAuthSession === 'function' && codeBuddyCliRecentlyActive()) {
    try {
      const cli = readCodeBuddyCliAuthSession();
      if (cli && cli.session && sessionDomainMatchesProfile(cli.session)) {
        considerSession(CODEBUDDY_CLI_PROFILE_ID, cli.file, cli.session);
      }
    } catch (_) {}
  }
  return holders;
}

/** 正在使用该账号登录态的产品（本产品优先）；跨区产品不算，token 签发域不同。 */
function liveAccountHolder(uid) {
  const holders = liveAccountHolders(uid);
  if (!holders.length) return null;
  let best = holders[0];
  for (let i = 1; i < holders.length; i++) {
    const holder = holders[i];
    const stamps = sessionTimestamps(holder.session.auth);
    const base = sessionTimestamps(best.session.auth);
    if (stamps.lastRefresh > base.lastRefresh || (stamps.lastRefresh === base.lastRefresh && stamps.expiresAt > base.expiresAt)) best = holder;
  }
  return best;
}

function sessionTimestamps(auth) {
  return {
    lastRefresh: normalizeTokenTimestamp(auth && auth.lastRefreshTime) || 0,
    expiresAt: normalizeTokenTimestamp(auth && auth.expiresAt) || 0,
    refreshExpiresAt: normalizeTokenTimestamp(auth && auth.refreshExpiresAt) || 0,
  };
}

// 刚换发过的凭据处于轮换静默期：切号后宿主会立刻自己刷新，其它产品可能刚镜像到同一份
// 新凭据，各处手里的旧 accessToken 会在几十秒内陆续 401。此时若 daemon 的 401 自愈或
// 后台查询立刻再换发一次，就会和宿主/其它产品并发使用同一条链，服务端按复用检测把整条
// 链（含刚换到的那份）一起吊销。静默期内不做任何主动换发，只沿用/采用现有凭据。
const REFRESH_ROTATION_GRACE_MS = 120 * 1000;
function refreshWithinGracePeriod(auth, now, graceMs) {
  const last = sessionTimestamps(auth).lastRefresh;
  if (!(last > 0)) return false;
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (t < last) return false;
  const grace = Number(graceMs) > 0 ? Number(graceMs) : REFRESH_ROTATION_GRACE_MS;
  return t - last < grace;
}


/** 把某个产品正在使用的登录态复制进本产品备份；只复制，不换发。 */
function adoptLiveAccountSession(uid, holder, options = {}) {
  const live = holder && holder.session;
  if (!live || !live.auth || !holder.file) return false;
  const dest = accountBackupFile(uid);
  const mine = readSessionFile(dest);
  const preferLive = options && options.preferLive === true;
  let sameCredential = false;
  let backupRejected = false;
  try {
    sameCredential = !!(mine && mine.auth && typeof sameSessionCredential === 'function'
      && sameSessionCredential(live.auth, mine.auth));
    backupRejected = !!(typeof persistedAccountRejection === 'function' && typeof accountBackupSignature === 'function'
      && persistedAccountRejection(uid, accountBackupSignature(dest)));
  } catch (_) {}
  if (sameCredential && backupRejected) {
    // 同一条凭据只是 lastRefreshTime 被刷高不算「新链」：本地备份若已被服务端吊销，
    // 采用它只会把旧的吊销结论洗掉，仍然不能用于刷新/查询。
    return false;
  }
  if (mine && mine.auth && !preferLive) {
    // 不同链且本地备份已被吊销：宿主里的新链无条件采用（哪怕时间戳更旧/缺失），
    // 否则用户重新登录的新链写不进备份，吊销状态永远无法自动解除。
    const backupRejectedReplace = backupRejected && !sameCredential;
    if (!backupRejectedReplace) {
      // 本产品这份更新时保留它：覆盖回去等于把刚换发的凭据丢了。
      const source = sessionTimestamps(live.auth);
      const local = sessionTimestamps(mine.auth);
      if (source.lastRefresh < local.lastRefresh) return false;
      if (source.lastRefresh === local.lastRefresh && source.expiresAt <= local.expiresAt) return false;
    }
  }
  try {
    // 逐字节复制，明文/密文信封格式原样保留，不在磁盘上制造明文 token 副本。
    // holder.content 用于直接提供已经解析好的新版扩展共享文件内容。
    const text = typeof holder.content === 'string' ? holder.content : fs.readFileSync(holder.file, 'utf8');
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    // 唯一临时名：账本刷新与自动接回可能同时命中同一个 uid，固定名字会互删临时文件。
    const temp = `${dest}.tmp.live.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, dest);
    try { fs.chmodSync(dest, 0o600); } catch (_) {}
  } catch (_) {
    return false;
  }
  backupAuthRuntimeCache.delete(uid);
  // 宿主文件顶层若还留着旧格式扁平副本，复制进备份后顺手清掉（加密信封移除、明文对齐），
  // 避免后续切号把旧副本写回宿主。
  try { if (typeof repairFlatCredentialFile === 'function') repairFlatCredentialFile(dest); } catch (_) {}
  // 写入后按新备份复核拒绝记录：同一份死链（指纹相同/旧版无指纹记录）不能被洗白；
  // 但明确是不同凭据的新链（sameCredential=false）可以解除旧拒绝。
  let stillRejected = false;
  try {
    if (typeof persistedAccountRejection === 'function' && typeof accountBackupSignature === 'function') {
      stillRejected = !!persistedAccountRejection(uid, accountBackupSignature(dest));
      if (stillRejected && !sameCredential) {
        const record = loadTokenRefreshState().accounts[String(uid || '')];
        // 旧版本记录没有凭据指纹：既然登录位里已是另一份凭据（新链），允许清掉旧结论。
        if (record && record.authRejected === true && !record.credentialKey) stillRejected = false;
      }
    }
  } catch (_) { stillRejected = sameCredential; }
  if (!stillRejected) {
    // 记录新签名与刷新时间：旧的「已拒绝」结论随之失效，卡片不再显示身份过期。
    rememberTokenRefreshSuccess(uid, dest, live.auth);
    clearTokenRejected(uid);
  }
  // 登录位里出现了更新的凭据：同账号的官方 CLI / 扩展共享登录文件若还停在旧值，
  // 立刻一起更新——否则它们下次拿旧 refresh token 换发会把刚确认的链一起吊销。
  try { if (typeof syncCodeBuddyCliAuthForUid === 'function') syncCodeBuddyCliAuthForUid(uid, dest); } catch (_) {}
  try { if (typeof syncOfficialSharedPeerSession === 'function') syncOfficialSharedPeerSession(uid, dest); } catch (_) {}
  return true;
}

/** 换发成功才算本产品凭据可用；沿用登录态（live）且未被拒绝时同样可用。 */
function accountCredentialAccepted(result) {
  if (!result) return false;
  if (result.live === true) return result.rejected !== true;
  return result.refreshed === true && result.persisted === true;
}

/** 把同账号的残留登录文件重写成源文件里的最新凭据：否则对方宿主下次打开会拿旧
 * refresh token 启动/刷新，把刚轮换好的整条链当场作废；只在源凭据确实更新时写。 */
function rewritePeerSessionFile(file, uid, sourceFile) {
  if (!file || !sourceFile) return false;
  let liveRaw = null;
  let live = null;
  let liveEncrypted = false;
  try {
    const liveText = fs.readFileSync(file, 'utf8');
    liveRaw = JSON.parse(liveText);
    liveEncrypted = wdCompatContainsEncryptedFields(liveRaw);
    // 解密会原地改写对象，模板必须另留一份未解密的原始结构。
    live = liveEncrypted ? wdCompatDecryptAuthJson(JSON.parse(liveText)) : liveRaw;
  } catch (_) { return false; }
  const acct = live && live.account;
  if (!acct || accountIdentity(acct) !== String(uid)) return false;
  const source = readSessionFile(sourceFile);
  if (!source || !source.auth || typeof source.auth !== 'object') return false;
  const next = sessionTimestamps(source.auth);
  const current = sessionTimestamps(live.auth && typeof live.auth === 'object' ? live.auth : {});
  const newer = next.lastRefresh > current.lastRefresh
    || (next.lastRefresh === current.lastRefresh && next.lastRefresh > 0 && next.expiresAt > current.expiresAt);
  if (!newer) return false;
  try {
    // 对方登录位的格式由对方宿主决定：CodeDaddy 的 native-current 是明文，WorkBuddy 宿主
    // 文件是信封加密，扩展共享文件还带 accounts/allAccounts 列表。本产品备份里的 token
    // 可能已是密文信封，不能原样塞给不认这个信封的宿主：以对方原文件为骨架只替换
    // account/auth（取明文会话），需要时再按对方原文件的信封模板重新封装。
    const merged = Object.assign({}, liveRaw, {
      account: source.account && typeof source.account === 'object' ? source.account : liveRaw.account,
      auth: source.auth,
    });
    // 明文扁平格式对方登录位的顶层凭据副本（token/accessToken/refreshToken/expiresAt）必须一起
    // 换成新值；加密信封格式对方文件则移除旧格式残留（宿主只认 auth 信封，残留只会在宿主刷新后
    // 变成旧 refresh token，且对齐写盘会触发宿主再刷新一次）。
    syncFlatCredentialFields(merged, liveRaw, source.auth, merged.account);
    let output = merged;
    if (liveEncrypted) {
      if (typeof wdCompatEncryptAuthJson !== 'function') return false;
      output = wdCompatEncryptAuthJson(merged, liveRaw);
    }
    const tmp = file + '.wdd-mirror.' + process.pid + '.' + Math.random().toString(36).slice(2);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return true;
  } catch (_) { return false; }
}

/** 官方扩展共享登录文件（genie-ide）也是同区共用的登录位：镜像后若它仍是同一账号的旧
 * 凭据（无感登录/上一次切号写下的残留），同样重写成最新，否则 IDE 或宿主内嵌的
 * external-link 登录态下次用旧 refresh token 换发，会把刚轮换好的链一起吊销。 */
function syncOfficialSharedPeerSession(uid, sourceFile) {
  if (PROFILE.kind !== 'codebuddy') return false;
  if (typeof readCodeBuddyOfficialSharedAuth !== 'function' || !sourceFile) return false;
  let shared = null;
  try { shared = readCodeBuddyOfficialSharedAuth(); } catch (_) { return false; }
  if (!shared || !shared.file) return false;
  return rewritePeerSessionFile(shared.file, uid, sourceFile);
}

/**
 * 同账号换发的跨进程互斥锁：避免同一账号的刷新请求并发撞车，后到的直接判 revoked。
 * 锁文件放在共享数据根目录，过期锁按 20 秒接管，避免进程崩溃后永久锁死。
 */
const ACCOUNT_CHAIN_LOCK_TTL_MS = 20 * 1000;

function accountChainLockPath(uid) {
  return path.join(sharedDataDir(), 'account-chain-locks', String(uid) + '.lock');
}

function acquireAccountChainLock(uid) {
  const file = accountChainLockPath(uid);
  const write = () => {
    fs.writeFileSync(file, String(process.pid), { mode: 0o600, flag: 'wx' });
    return file;
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    return write();
  } catch (_) {
    let stale = false;
    try { stale = Date.now() - fs.statSync(file).mtimeMs > ACCOUNT_CHAIN_LOCK_TTL_MS; } catch (_) { stale = true; }
    if (!stale) return '';
    try { fs.unlinkSync(file); } catch (_) {}
    try { return write(); } catch (_) { return ''; }
  }
}

function releaseAccountChainLock(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) {}
}
/* [account-live-chain] end */

function rememberTokenRefreshSuccess(uid, file, auth, meta) {
  const signature = accountBackupSignature(file);
  if (!signature) return;
  const lastRefreshTime = normalizeTokenTimestamp(auth && auth.lastRefreshTime) || Date.now();
  const record = {
    signature,
    credentialsPersisted: true,
    lastRefreshTime,
    expiresAt: normalizeTokenTimestamp(auth && auth.expiresAt),
    refreshExpiresAt: normalizeTokenTimestamp(auth && auth.refreshExpiresAt),
  };
  // 只有真正发起换发并成功的路径才写「上次检查」；无感登录、接回宿主登录态与宿主换发合并
  // 只更新凭据并清掉旧失败记录，避免把登录时间当成续期检查结果。
  if (meta && meta.refreshAttempt === true) {
    record.lastAttemptAt = Date.now();
    record.lastAttemptOk = true;
  }
  loadTokenRefreshState().accounts[String(uid)] = record;
  saveTokenRefreshState();
}

/** 记录一次失败的续期检查（非服务端吊销）。只存结论与脱敏后的短错误，不含任何令牌内容。
 *  同一签名保留原有凭据字段；签名变化说明凭据已被替换，重置为最小记录，避免把旧凭据的
 *  expiresAt / lastRefreshTime 当作新凭据的有效期展示。 */
function recordAccountTokenRefreshFailure(uid, signature, error) {
  if (!signature) return;
  const key = String(uid || '');
  if (!key) return;
  const accounts = loadTokenRefreshState().accounts;
  const previous = accounts[key];
  const same = !!(previous && previous.signature === signature);
  const base = same ? previous : {};
  accounts[key] = Object.assign({}, base, {
    signature,
    credentialsPersisted: same && previous.credentialsPersisted === true,
    lastAttemptAt: Date.now(),
    lastAttemptOk: false,
    lastAttemptError: redactDiagnosticText(String(error || ''), 120),
  });
  saveTokenRefreshState();
  // 失败结果要立刻反映到账号卡片；这里只触发面板重读快照，不会再次发起续期。
  try { if (typeof notifyAccountsUpdated === 'function') notifyAccountsUpdated(); } catch (_) {}
}

/** 最近一次真实续期检查的结果；服务端吊销以 authRejectedAt 为准，跳过类路径不记录。 */
function tokenRefreshAttemptFor(uid, signature, rejected) {
  if (rejected && rejected.rejectedAt) return { at: rejected.rejectedAt, ok: false };
  try {
    const record = loadTokenRefreshState().accounts[String(uid || '')];
    if (!record || record.signature !== signature) return null;
    const at = normalizeTokenTimestamp(record.lastAttemptAt);
    if (!at) return null;
    return { at, ok: record.lastAttemptOk === true };
  } catch (_) { return null; }
}

/**
 * 有效期必须来自实际持有的凭据，不能使用旧版仅保存的公开时间。
 */
function listAccountsWithRuntimeTokenCache() {
  return listAccounts(DATA_DIR).map((account) => {
    let file;
    try { file = accountBackupFile(account.uid); } catch (_) { return account; }
    let signature = accountBackupSignature(file);
    const cached = backupAuthRuntimeCache.get(account.uid);
    if (cached && cached.signature !== signature) {
      backupAuthRuntimeCache.delete(account.uid);
    }
    // 服务端已经拒绝过的凭据不再当作可用：卡片沿用现有「身份过期」徽标提示重新登录，
    // 自动恢复与每日保活也会跳过它，避免继续拿死凭据打官方接口。
    // 同一条刷新链的遗留副本若由其它产品优先持有，本产品这份同样按需重新登录展示，不让它
    // 看起来健康却被静默跳过换发、或切进宿主后与对方撞车触发账号级吊销。
    let rejected = persistedAccountRejection(account.uid, signature);
    // 本产品登录位/官方同账号新链出现时先安全接回（只复制，不换发），让卡片立即恢复可用。
    if (rejected && typeof recoverRejectedAccountFromLocalChain === 'function') {
      try {
        if (recoverRejectedAccountFromLocalChain(account.uid)) {
          file = accountBackupFile(account.uid);
          signature = accountBackupSignature(file);
          rejected = persistedAccountRejection(account.uid, signature);
        }
      } catch (_) {}
    }
    let foreignOwner = null;
    if (!rejected && typeof foreignChainOwner === 'function') {
      let session = cached && cached.signature === signature && cached.root ? cached.root : null;
      if (!session) {
        try { session = readSessionFile(file); } catch (_) { session = null; }
      }
      if (session) {
        try { foreignOwner = foreignChainOwner(session, account.uid); } catch (_) { foreignOwner = null; }
      }
    }
    const rejectedFields = rejected
      ? { authRejected: true, authRejectedAt: rejected.rejectedAt || null, authValid: false, authRejectedReason: rejected.rejectedReason || '' }
      : (foreignOwner
        ? { authRejected: true, authRejectedAt: null, authValid: false, authRejectedReason: 'foreign-chain', foreignChain: true, foreignOwner: foreignOwner.profileId }
        : null);
    const persisted = persistedTokenRefreshState(account.uid, signature);
    const auth = cached && cached.signature === signature && cached.root && cached.root.auth
      ? cached.root.auth
      : persisted;
    const attempt = tokenRefreshAttemptFor(account.uid, signature, rejected);
    const attemptFields = attempt ? { tokenRefreshAttempt: attempt } : null;
    if (!auth) return Object.assign({}, account, rejectedFields, attemptFields);
    return Object.assign({}, account, {
      tokenExpiresAt: auth.expiresAt || null,
      refreshExpiresAt: auth.refreshExpiresAt || null,
      lastRefreshTime: auth.lastRefreshTime || null,
    }, rejectedFields, attemptFields);
  });
}

/** 刷新备份账号凭证：临期惰性刷新，或当天尚未成功刷新时执行保活。 */
async function refreshAccountBackupToken(uid, options = {}) {
  if (accountTokenRefreshes.has(uid)) return accountTokenRefreshes.get(uid);
  const task = performAccountTokenRefresh(uid, options).finally(() => {
    if (accountTokenRefreshes.get(uid) === task) accountTokenRefreshes.delete(uid);
  });
  accountTokenRefreshes.set(uid, task);
  return task;
}

/** 上次换发已在服务端成功轮换、但结果尚未落盘的缓存（写盘失败/并发改写）：在切号、离线切号
 *  或下次刷新前先补写一次。返回 false 表示仍无法安全落盘，调用方绝不能拿磁盘上的旧 refresh
 *  token 去覆盖宿主/CLI，否则服务端会判定复用并吊销整链。 */
function flushPendingRefreshPersistence(uid) {
  const key = String(uid || '');
  if (!key) return true;
  try {
    if (typeof backupAuthRuntimeCache === 'undefined' || !backupAuthRuntimeCache || typeof backupAuthRuntimeCache.get !== 'function') return true;
    const cached = backupAuthRuntimeCache.get(key);
    if (!cached || !cached.pendingPersistence) return true;
    if (typeof persistRefreshedAccount !== 'function') return true;
    const file = accountBackupFile(key);
    const stat = fs.statSync(file);
    const signature = `${stat.mtimeMs}:${stat.size}`;
    if (cached.signature && cached.signature !== signature) {
      // 磁盘已被新登录/其它入口改写：旧缓存不再适用，按磁盘为准。
      backupAuthRuntimeCache.delete(key);
      return true;
    }
    const sourceText = fs.readFileSync(file, 'utf8');
    const stored = JSON.parse(sourceText);
    const saved = persistRefreshedAccount(key, file, cached.root, stored, signature, sourceText);
    if (saved && saved.persisted === true) {
      try { if (typeof syncCodeBuddyCliAuthForUid === 'function') syncCodeBuddyCliAuthForUid(key, file); } catch (_) {}
      try { if (typeof syncOfficialSharedPeerSession === 'function') syncOfficialSharedPeerSession(key, file); } catch (_) {}
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

function persistRefreshedAccount(uid, file, root, stored, sourceSignature, sourceText) {
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  // 换发期间这份备份可能被宿主（切号或自动刷新）改写。服务端此刻已经把旧 refresh token
  // 作废，直接丢弃这次结果，账号下次刷新就会因为「token 被复用」被整条链吊销。
  // 所以这里把新凭据合并进当前文件；如果宿主在我们之后也换发过，则保留宿主那份。
  let targetRoot = root;
  let targetStored = stored;
  let raced = false;
  let currentText = null;
  try { currentText = fs.readFileSync(file, 'utf8'); } catch (_) {}
  if (accountBackupSignature(file) !== sourceSignature || currentText !== sourceText) {
    raced = true;
    try {
      targetStored = currentText ? JSON.parse(currentText) : stored;
      const base = wdCompatDecryptAuthJson(targetStored) || {};
      const baseAuth = base.auth && typeof base.auth === 'object' ? base.auth : null;
      let originalAuth = null;
      try { originalAuth = (wdCompatDecryptAuthJson(stored) || {}).auth || null; } catch (_) {}
      // 只有凭据本身被换过才算「宿主在我们之后换发过」：如果只是 lastRefreshTime 被切号/
      // 修复逻辑刷高、refreshToken 没变，绝不能用旧链覆盖我们刚从服务端换到的新凭据
      //（服务端已经把旧 refresh token 作废，覆盖后下一次刷新就会 revoked）。
      const baseDiffers = baseAuth && JSON.stringify(baseAuth) !== JSON.stringify(originalAuth);
      const sameCredential = baseDiffers && typeof sameSessionCredential === 'function'
        && sameSessionCredential(baseAuth, originalAuth);
      if (baseDiffers && !sameCredential) {
        // 当前文件里的凭据和我们换发前读到的不一样：宿主在我们之后换发过，它的更新。
        backupAuthRuntimeCache.delete(uid);
        rememberTokenRefreshSuccess(uid, file, baseAuth);
        // 宿主只更新了 auth，顶层旧格式扁平副本还停在刷新前的旧值：顺手清理（加密文件移除、明文对齐）。
        try { if (typeof repairFlatCredentialFile === 'function') repairFlatCredentialFile(file); } catch (_) {}
        return { root: base, refreshed: true, persisted: true, raced: true };
      }
      targetRoot = Object.assign({}, base, { auth: root.auth });
    } catch (_) {
      targetRoot = root;
      targetStored = stored;
    }
  }
  try {
    const persistedAuth = (targetRoot && targetRoot.auth) || root.auth;
    const persistedAccount = (targetRoot && targetRoot.account) || (stored && stored.account);
    const output = wdCompatContainsEncryptedFields(targetStored) ? wdCompatEncryptAuthJson(targetRoot, targetStored) : targetRoot;
    // 备份里若带顶层扁平凭据副本（从宿主文件采集来的）：明文备份换发后必须一起更新，加密信封
    // 备份直接移除旧格式残留，避免切号（switchTo 逐字节复制备份）把旧 refresh token 写回宿主。
    try { if (typeof syncFlatCredentialFields === 'function') syncFlatCredentialFields(output, targetStored, persistedAuth, persistedAccount); } catch (_) {}
    fs.writeFileSync(tmp, JSON.stringify(output, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    // 不记录原始加密/文件异常，避免错误文本带出凭据或账号备份内容。
    log(`[token-refresh] 账号 ${uid} 刷新结果落盘失败 将重试保存`);
    return { root: targetRoot, refreshed: true, persisted: false, error: 'write-account-failed' };
  }
  backupAuthRuntimeCache.delete(uid);
  rememberTokenRefreshSuccess(uid, file, (targetRoot && targetRoot.auth) || root.auth, { refreshAttempt: true });
  if (raced) log(`[token-refresh] 账号 ${uid} 备份在换发期间被改写 已把新凭据合并写回`);
  return { root: targetRoot, refreshed: true, persisted: true };
}

async function performAccountTokenRefresh(uid, options) {
  let file;
  let root;
  let stored;
  let sourceText;
  let encryptedAtRest = false;
  let sourceSignature = '';
  let pendingPersistence = null;
  try {
    file = accountBackupFile(uid);
    const stat = fs.statSync(file);
    sourceSignature = `${stat.mtimeMs}:${stat.size}`;
    sourceText = fs.readFileSync(file, 'utf8');
    stored = JSON.parse(sourceText);
    encryptedAtRest = wdCompatContainsEncryptedFields(stored);
    const cached = backupAuthRuntimeCache.get(uid);
    root = cached && cached.signature === sourceSignature
      ? cached.root
      : wdCompatDecryptAuthJson(JSON.parse(sourceText)); // 保留原信封作为写入模板。
    if (cached && cached.signature !== sourceSignature) backupAuthRuntimeCache.delete(uid);
    if (cached && cached.signature === sourceSignature && cached.pendingPersistence) {
      // 不能绕过切号互斥/holder 等守卫直接落盘：延后到守卫之后再补写（见下）。
      pendingPersistence = { root, stored, sourceSignature, sourceText };
    }
  } catch (_) {
    return { root: null, error: 'read-account-failed' };
  }
  const auth = root && root.auth && typeof root.auth === 'object' ? root.auth : null;
  if (!auth) return { root, skipped: true, reason: 'no-auth' };
  // 切号进行中：宿主登录位马上要被整体替换，此时绝不能并发拿备份里的旧 refresh token 换发。
  if (typeof accountSwitchInProgress !== 'undefined' && accountSwitchInProgress) {
    return { root, skipped: true, reason: 'switch-in-progress' };
  }
  if (pendingPersistence) {
    const saved = persistRefreshedAccount(uid, file, pendingPersistence.root, pendingPersistence.stored,
      pendingPersistence.sourceSignature, pendingPersistence.sourceText);
    if (saved && saved.persisted === true) {
      try { if (typeof syncCodeBuddyCliAuthForUid === 'function') syncCodeBuddyCliAuthForUid(uid, file); } catch (_) {}
      try { if (typeof syncOfficialSharedPeerSession === 'function') syncOfficialSharedPeerSession(uid, file); } catch (_) {}
    }
    return saved;
  }
  // 这条链正被某个产品的登录态使用（含本产品当前账号）：绝不换发。
  // 换发会当场吊销它，用户看到的正是「账号还没用就过期」。顺手把对方更新过的登录态
  // 同步回本产品备份（只复制字节，不发请求），界面与后续查询立刻用上最新凭据。
  const holder = liveAccountHolder(uid);
  if (holder) {
    const adopted = adoptLiveAccountSession(uid, holder);
    return {
      root,
      skipped: true,
      live: true,
      adopted,
      rejected: !!persistedAccountRejection(uid, accountBackupSignature(file)),
      reason: 'live-session',
    };
  }
  // 宿主登录位文件存在却暂时读不出（正在写盘或切换瞬间）：无法确认持有者时按「可能被宿主
  // 持有」处理，本轮不换发，避免拿刚被宿主轮换掉的 refresh token 抢跑撞上复用检测。
  if (typeof ownLiveSessionUnreadable === 'function' && ownLiveSessionUnreadable()) {
    return {
      root,
      skipped: true,
      live: true,
      adopted: false,
      rejected: !!persistedAccountRejection(uid, sourceSignature),
      reason: 'live-unreadable',
    };
  }
  // 宿主刚完成退出（.logged-out 生效且登录文件已删除，含宿主因 401 主动登出）：备份里的
  // refresh token 可能已随登出被服务端作废。此时再发换发就是重放死 token，会触发账号级
  // 复用检测把同账号仍在其它会话/产品里使用的链一起吊销（issue #141）；自动入口一律等
  // 用户重新登录或切号再恢复，不再抢跑。
  const ownLiveFile = typeof liveSessionPath === 'function' ? liveSessionPath(PROFILE) : '';
  if (ownLiveFile && typeof isLogoutMarkerActive === 'function' && isLogoutMarkerActive(ownLiveFile)
    && !fs.existsSync(ownLiveFile)) {
    return { root, skipped: true, rejected: false, hostLoggedOut: true, reason: 'host-logged-out' };
  }
  // 同账号的官方 CLI / 扩展共享登录文件里若有比本产品备份更新的凭据（CLI 或共享登录位
  // 自己刷新过），先采用回备份再决定是否换发：拿已经被轮换掉的旧 refresh token 去换发
  // 会触发服务端复用检测，把整条链（含对方手里刚换到的那份）一起吊销。
  if (typeof adoptNewerPeerSessionIntoBackup === 'function') {
    let adoptedNewer = false;
    try { adoptedNewer = adoptNewerPeerSessionIntoBackup(uid); } catch (_) { adoptedNewer = false; }
    if (adoptedNewer) {
      let adoptedRoot = root;
      try {
        const next = JSON.parse(fs.readFileSync(file, 'utf8'));
        adoptedRoot = wdCompatContainsEncryptedFields(next) ? wdCompatDecryptAuthJson(next) : next;
      } catch (_) {}
      return { root: adoptedRoot || root, skipped: true, live: true, adopted: true, rejected: false, reason: 'peer-newer' };
    }
  }
  // 服务端已判定这份凭据失效（refresh 返回 401/revoked）：任何自动入口（每日保活、
  // 面板刷新、force 换发、401 自愈）都绝不再拿这份已吊销的 refresh token 换发。
  // 服务端吊销按账号（同 sub）生效，重放旧凭据会触发复用检测，把同账号在其它产品
  // 正在使用的会话一起踢下线。只有备份被新登录态替换（签名变化）或换发成功才解除。
  const rejection = persistedAccountRejection(uid, sourceSignature);
  if (rejection) {
    return { root, skipped: true, rejected: true, reason: 'auth-rejected' };
  }
  const now = Date.now();
  // 每天只「检查」是否需要续期，不再无条件换发：accessToken 有 28 天有效期，
  // 每天强制轮换会让同一条链在本产品与宿主、其它产品之间反复作废。
  // 实测一天内多次互相踢下线，全部来自这种「明明还能用却换发一次」的请求。
  // 提前量来自账号设置（3 / 7 / 14 天），到面板或保活检查时读取，改完无需重启 daemon。
  if (options.force !== true) {
    const advanceMs = tokenRefreshAdvanceMs(sharedDataDir());
    if (!shouldRefreshAccessToken(auth, now, advanceMs)) {
      return { root, skipped: true, reason: 'not-due' };
    }
    // 每账号每天最多自动换发一次，避免保活或打开面板反复轮换 refresh token；
    // 只剩不到 1 天的临期凭据不受此限制，避免挡住真正的到期续期。
    const lastRefresh = normalizeTokenTimestamp(auth.lastRefreshTime) || 0;
    const expiresAt = normalizeTokenTimestamp(auth.expiresAt ?? auth.expires_at);
    const remainingMs = expiresAt === null ? 0 : expiresAt - now;
    if (lastRefresh > 0 && now - lastRefresh < TOKEN_REFRESH_DAY_MS && remainingMs > TOKEN_REFRESH_DAY_MS) {
      return { root, skipped: true, reason: 'recently-refreshed' };
    }
  }
  // 同一条链的遗留副本（旧版跨产品镜像、手动导入）仍留在其它产品时，只有仲裁胜出的那份
  // 可以换发：落败副本再发请求会和对方轮换撞车，服务端复用检测按账号连坐吊销所有产品。
  // 落败副本一个请求都不发，界面与切号处提示在本产品重新登录（新登录会新建一条独立的链）。
  const foreignOwner = typeof foreignChainOwner === 'function' ? foreignChainOwner(root, uid) : null;
  if (foreignOwner) {
    log(`[token-refresh] 账号 ${uid} 的刷新链同时在 ${foreignOwner.profileId} 持有 本产品副本不再换发 请重新登录`);
    return { root, skipped: true, rejected: false, foreignChain: true, foreignOwner: foreignOwner.profileId, reason: 'foreign-chain' };
  }
  // 刚换发过的凭据处于轮换静默期：切号后宿主自己会立刻刷新，其它产品也刚镜像到同一份
  // 新凭据。这段时间内任何入口（含 401 自愈的强制换发）再拿刚轮换出来的 refresh token
  // 换发，都会与宿主/其它产品并发触发服务端复用检测，把整条链（含刚换到的那份）一起吊销。
  // 静默期内只沿用现有凭据（401 自愈会改用宿主更新后的登录态），等过了再刷。
  const graceBlocked = refreshWithinGracePeriod(auth, now);
  if (graceBlocked) {
    return {
      root,
      skipped: true,
      live: true,
      adopted: false,
      rejected: !!persistedAccountRejection(uid, sourceSignature),
      reason: 'rotation-grace',
    };
  }

  if (encryptedAtRest) {
    try {
      // 在可能轮换 refresh token 的请求之前确认可以重新加密，不能刷新成功后才发现无法保存。
      wdCompatEncryptAuthJson(root, stored);
      if (typeof (auth.accessToken ?? auth.access_token) !== 'string' ||
          typeof (auth.refreshToken ?? auth.refresh_token) !== 'string') throw new Error('encrypted-credentials-unavailable');
    } catch (_) {
      return { root, refreshed: false, error: 'encrypt-account-unavailable' };
    }
  }
  // 换发会让旧 refresh token 立刻失效，所以同一账号在同一时刻只允许一个产品的 daemon 换发。
  const chainLock = acquireAccountChainLock(uid);
  if (!chainLock) {
    log(`[token-refresh] 账号 ${uid} 正在由另一个进程换发 本轮跳过`);
    return { root, skipped: true, reason: 'chain-locked' };
  }
  try {
    // 等锁期间另一个产品可能刚完成换发并切入登录态，或者宿主刚刷新了共享登录文件；
    // 拿到锁后再查一次，避免拿刚被轮换掉的旧 refreshToken 发出换发请求。
    const holderAfterLock = liveAccountHolder(uid);
    if (holderAfterLock) {
      const adopted = adoptLiveAccountSession(uid, holderAfterLock);
      return { root, skipped: true, live: true, adopted, reason: 'live-session' };
    }
    if (typeof ownLiveSessionUnreadable === 'function' && ownLiveSessionUnreadable()) {
      return { root, skipped: true, live: true, adopted: false, reason: 'live-unreadable' };
    }
    // 等锁期间官方 CLI / 扩展共享登录文件也可能刷新过同一账号：采用新凭据，不再拿旧值换发。
    if (typeof adoptNewerPeerSessionIntoBackup === 'function') {
      let adoptedNewer = false;
      try { adoptedNewer = adoptNewerPeerSessionIntoBackup(uid); } catch (_) { adoptedNewer = false; }
      if (adoptedNewer) return { root, skipped: true, live: true, adopted: true, reason: 'peer-newer' };
    }
    // 等锁期间本产品备份也可能被宿主刷新后写回（签名变化）：手里这份 refresh token 已经
    // 被轮换掉，绝不能再拿去换发，交给下一轮用文件里的新值重新判断。
    let currentSignature = '';
    try {
      const currentStat = fs.statSync(file);
      currentSignature = `${currentStat.mtimeMs}:${currentStat.size}`;
    } catch (_) { currentSignature = ''; }
    if (!currentSignature || currentSignature !== sourceSignature) {
      return { root, skipped: true, reason: 'source-changed' };
    }
    const foreignAfterLock = typeof foreignChainOwner === 'function' ? foreignChainOwner(root, uid) : null;
    if (foreignAfterLock) {
      log(`[token-refresh] 账号 ${uid} 的刷新链同时在 ${foreignAfterLock.profileId} 持有 本产品副本不再换发 请重新登录`);
      return { root, skipped: true, rejected: false, foreignChain: true, foreignOwner: foreignAfterLock.profileId, reason: 'foreign-chain' };
    }
    const result = await refreshAuthToken(auth, { apiHost: PROFILE.tokenRefreshApiHost || PROFILE.apiHost, fetchImpl: globalThis.fetch, now, userAgent: 'WorkDaddy/' + DAEMON_VERSION });
    if (!result.ok) {
      log(`[token-refresh] 账号 ${uid} 刷新失败: ${redactDiagnosticText(result.error, 300)}`);
      if (isAuthRejectedError(result.error)) {
        markAccountAuthRejected(uid, sourceSignature, result.error, typeof accountCredentialKeyFromAuth === 'function' ? accountCredentialKeyFromAuth(auth) : '');
      } else {
        recordAccountTokenRefreshFailure(uid, sourceSignature, result.error);
      }
      return { root, refreshed: false, error: result.error };
    }
    const nextRoot = Object.assign({}, root, { auth: result.auth });
    backupAuthRuntimeCache.set(uid, { signature: sourceSignature, root: nextRoot, pendingPersistence: true });
    const saved = persistRefreshedAccount(uid, file, nextRoot, stored, sourceSignature, sourceText);
    // 官方 CLI / 扩展共享登录文件同账号时同步最新凭据（仅 CodeDaddy 自身的官方登录位）。
    if (saved && saved.persisted === true) {
      try { if (typeof syncCodeBuddyCliAuthForUid === 'function') syncCodeBuddyCliAuthForUid(uid, file); } catch (_) {}
      try { if (typeof syncOfficialSharedPeerSession === 'function') syncOfficialSharedPeerSession(uid, file); } catch (_) {}
      // 刷新期间宿主登录位若刚切到同一账号（写入了刷新前的旧快照），把新凭据同步写回登录位：
      // 否则宿主下一步拿已被这次换发作废的旧 refresh token 刷新，会触发吊销。
      try {
        if (PROFILE && PROFILE.kind === 'workbuddy' && typeof rewritePeerSessionFile === 'function') {
          const liveFile = liveSessionPath(PROFILE);
          const live = readSessionFile(liveFile);
          if (live && live.account && typeof accountIdentity === 'function' && accountIdentity(live.account) === String(uid)) {
            rewritePeerSessionFile(liveFile, uid, file);
          }
        }
      } catch (_) {}
    }
    return saved;
  } finally {
    releaseAccountChainLock(chainLock);
  }
}

/**
 * 打开账号面板时按日保活全部备份账号，避免只有切换到某个账号后它才获得一次刷新机会。
 * 刷新请求限并发，并复用进行中的批次，避免快速开关面板造成 refresh token 风暴。
 */
async function refreshAllAccountTokensOnPanelOpen() {
  if (accountTokenRefreshInFlight) return accountTokenRefreshInFlight;
  const task = (async () => {
    const accounts = listAccounts(DATA_DIR);
    const results = new Array(accounts.length);
    const failedErrors = [];
    let next = 0;
    const worker = async () => {
      while (next < accounts.length) {
        const index = next++;
        const uid = accounts[index].uid;
        try {
          const result = await refreshAccountBackupToken(uid, { dailyKeepalive: true });
          const rejected = result.rejected === true;
          const errorText = typeof result.error === 'string' ? result.error.trim() : '';
          if (errorText && !rejected && failedErrors.length < 3 && !failedErrors.includes(errorText)) {
            failedErrors.push(typeof redactDiagnosticText === 'function' ? redactDiagnosticText(errorText, 120) : errorText.slice(0, 120));
          }
          results[index] = {
            refreshed: result.refreshed === true,
            skipped: result.skipped === true || rejected,
            rejected,
            failed: !!result.error && !rejected,
          };
        } catch (error) {
          const errorText = String(error && error.message || error || '').trim();
          if (errorText && failedErrors.length < 3 && !failedErrors.includes(errorText)) {
            failedErrors.push(typeof redactDiagnosticText === 'function' ? redactDiagnosticText(errorText, 120) : errorText.slice(0, 120));
          }
          results[index] = { refreshed: false, skipped: false, rejected: false, failed: true };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, accounts.length) }, worker));
    return {
      ok: true,
      total: results.length,
      refreshed: results.filter((item) => item && item.refreshed).length,
      skipped: results.filter((item) => item && item.skipped).length,
      rejected: results.filter((item) => item && item.rejected).length,
      failed: results.filter((item) => item && item.failed).length,
      errors: failedErrors,
    };
  })();
  const wrapped = task.finally(() => {
    if (accountTokenRefreshInFlight === wrapped) accountTokenRefreshInFlight = null;
  });
  accountTokenRefreshInFlight = wrapped;
  return wrapped;
}

/**
 * 每日保活：不依赖用户打开面板，daemon 启动后与每 6 小时检查一次。
 * 每个账号每天最多真正刷新一次（dailyKeepalive 内部按 lastRefreshTime 去重），
 * 失败按 30 分钟→6 小时退避重试；已被服务端吊销（rejected）的账号只计入 skipped，
 * 绝不再重试——重放死 refresh token 会触发账号级复用检测，连坐吊销其它产品正在用的会话。
 */
const ACCOUNT_TOKEN_KEEPALIVE_INTERVAL_MS = 6 * 3600 * 1000;
let accountTokenKeepaliveState = { lastRunAt: 0, lastResult: null, failures: 0, nextRunAt: 0 };
let accountTokenKeepaliveRetryTimer = null;
function scheduleAccountTokenKeepaliveRetry(failures) {
  if (accountTokenKeepaliveRetryTimer) clearTimeout(accountTokenKeepaliveRetryTimer);
  const delay = Math.min(30 * 60 * 1000 * Math.pow(2, Math.max(0, failures - 1)), 6 * 3600 * 1000);
  accountTokenKeepaliveState.nextRunAt = Date.now() + delay;
  accountTokenKeepaliveRetryTimer = setTimeout(() => {
    accountTokenKeepaliveRetryTimer = null;
    runAccountTokenKeepalive('retry').catch(() => {});
  }, delay);
  accountTokenKeepaliveRetryTimer.unref && accountTokenKeepaliveRetryTimer.unref();
}
async function runAccountTokenKeepalive(reason) {
  if (PROFILE.capabilities.accounts === false) return null;
  try {
    const result = await refreshAllAccountTokensOnPanelOpen();
    const failures = Number(result.failed) || 0;
    accountTokenKeepaliveState = {
      lastRunAt: Date.now(),
      lastResult: { ...result, reason },
      failures: failures > 0 ? accountTokenKeepaliveState.failures + 1 : 0,
      // 成功后展示下一次例行检查时间；有失败时下面会被退避重试时间覆盖。
      nextRunAt: Date.now() + ACCOUNT_TOKEN_KEEPALIVE_INTERVAL_MS,
    };
    log(`[token-refresh] 每日保活(${reason}): total=${result.total} refreshed=${result.refreshed} skipped=${result.skipped} rejected=${Number(result.rejected) || 0} failed=${result.failed}`);
    if (failures > 0) scheduleAccountTokenKeepaliveRetry(accountTokenKeepaliveState.failures);
    return result;
  } catch (error) {
    accountTokenKeepaliveState = {
      lastRunAt: Date.now(),
      lastResult: { ok: false, reason, error: redactDiagnosticText(error && error.message || String(error), 300) },
      failures: accountTokenKeepaliveState.failures + 1,
      nextRunAt: 0,
    };
    log(`[token-refresh] 每日保活(${reason})失败: ${accountTokenKeepaliveState.lastResult.error}`);
    scheduleAccountTokenKeepaliveRetry(accountTokenKeepaliveState.failures);
    return null;
  }
}

/**
 * 用指定账号 accessToken 调用签到接口（多域名兜底）。
 * 只有明确 code=0，或 code=10001 且文案明确表示已签到/已领取，才视为成功。
 */
async function dailyCheckin(accessToken, account = {}) {
  const endpoints = checkinEndpointsForToken(accessToken, PROFILE);
  let lastErr = null;
  let first401 = null;
  for (const url of endpoints) {
    const origin = new URL(url).origin;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CHECKIN_REQUEST_TIMEOUT_MS);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json',
          'x-client-platform': 'web',
          origin: origin,
          referer: origin + '/profile/plans-usage',
          authorization: 'Bearer ' + accessToken,
          'x-user-id': String(account.uid || ''),
          'x-domain': String(account.domain || ''),
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
        },
        body: '{}',
        signal: controller.signal,
      });
      const text = await r.text();
      let o = {};
      try { o = JSON.parse(text); } catch (_) {}
      // 401 = token 过期/未授权：直接给友好文案，避免面板显示裸 "HTTP 401"
      const failMsg = r.status === 401 ? '登录身份过期' : 'HTTP ' + r.status;
      const message = o.msg || o.message || (r.ok ? 'ok' : failMsg);
      const classified = classifyCheckinResult({ httpOk: r.ok, code: o.code, message });
      const result = { ...classified, status: r.status, url };
      if (classified.ok) return result;
      if (r.status === 401) { if (!first401) first401 = result; lastErr = result.message; continue; }
      if ((r.status >= 400 && r.status < 500 && r.status !== 404) || (r.ok && r.status !== 404)) return result;
      lastErr = result.message;
    } catch (e) {
      lastErr = e.name === 'AbortError' ? '请求超时 ' + (CHECKIN_REQUEST_TIMEOUT_MS / 1000) + ' 秒' : e.message;
    } finally {
      clearTimeout(timeout);
    }
  }
  if (first401) return first401;
  return { ok: false, already: false, code: -1, message: lastErr || '未知错误', url: endpoints[0] || null };
}

/** 对单个账号签到（带每日缓存，幂等：今日已成功过则跳过） */
const checkinClaims = new Map();
// 签到记录、SQLite 与账号列表必须使用同一个规范账号 ID。官方 rawUid 只在
// meta.accountIdentities 中唯一对应一个账号时复用，避免 UI 按 uid 查不到记录。
function canonicalCheckinUid(uid) {
  const value = String(uid || '').trim();
  try {
    const identities = knownAccountIdentities(DATA_DIR);
    let rawUid = '';
    for (const [raw, aliases] of Object.entries(identities || {})) {
      if (Array.isArray(aliases) && aliases.map((item) => String(item || '').trim()).includes(value)) {
        rawUid = raw;
        break;
      }
    }
    return resolveCheckinIdentity({ uid: value, rawUid }, identities);
  } catch (_) {
    return value;
  }
}
function claimDailyForUid(uid) {
  if (!PROFILE.capabilities.accounts || PROFILE.capabilities.checkin === false) throw new Error('当前客户端不支持账号签到');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(uid || ''))) throw new Error('账号 ID 无效');
  const resolvedUid = canonicalCheckinUid(uid);
  if (checkinClaims.has(resolvedUid)) return checkinClaims.get(resolvedUid);
  const promise = performAccountCheckin(resolvedUid).finally(() => checkinClaims.delete(resolvedUid));
  checkinClaims.set(resolvedUid, promise);
  return promise;
}

async function performAccountCheckin(uid) {
  const today = todayStr();
  let dbHit = null;
  try { dbHit = await CREDIT_USAGE_STORE.getDailyCheckin(uid, today); } catch (e) {
    log('[checkin] 读取 SQLite 标记失败: ' + e.message);
  }
  if (dbHit && dbHit.date === today && dbHit.ok === true && dbHit.verified === true) {
    return { uid, skipped: true, ...dbHit };
  }
  const cache = loadCheckinCache();
  const hit = cache[uid];
  const cachedResult = hit && hit.date === today && hit.ok === true && hit.verified !== false
    ? classifyCheckinResult({ httpOk: true, code: hit.code, message: hit.message })
    : null;
  if (cachedResult && cachedResult.ok) {
    const migrated = { uid, skipped: true, date: today, ...cachedResult, at: Number(hit.at) || Date.now(), verified: true };
    try {
      await CREDIT_USAGE_STORE.saveDailyCheckin({ uid, date: today, checkedAt: migrated.at, code: migrated.code, message: migrated.message, httpOk: true });
    } catch (e) {
      log('[checkin] 迁移 SQLite 标记失败: ' + e.message);
    }
    return migrated;
  }
  const refreshed = await refreshAccountBackupToken(uid);
  const accountRoot = refreshed.root;
  const refreshError = refreshed.error || '';
  if (!accountRoot) return { uid, ok: false, reason: refreshed.error || 'no-backup' };
  // 已被服务端吊销的凭据不再拿去打卡：既不会刷新成功，也不该再用死 token 打扰签到接口。
  if (refreshed.rejected === true) {
    const failed = { date: today, ok: false, already: false, inactive: false, code: 401, message: '登录身份过期', at: Date.now(), verified: false };
    saveCheckinCache(Object.assign(loadCheckinCache(), { [uid]: failed }));
    return { uid, ...failed, reason: 'auth-expired' };
  }
  const auth = accountRoot.auth && typeof accountRoot.auth === 'object' ? accountRoot.auth : {};
  const tk = wdCompatAuthToken(auth);
  if (!tk) return { uid, ok: false, reason: 'no-accessToken' };
  const account = { uid, domain: auth.domain || '' };
  let r;
  try {
    // 401 通常意味着 token 已被官方注销而不是过期：先强制续期一次再签，
    // 否则当天每次重试都拿同一枚死 token，表现就是「自动签到一直失效」。
    r = await withAccountAuthRetry(uid, tk, async (current) => {
      const result = await dailyCheckin(current, account);
      if (!result.ok && (result.status === 401 || result.status === 403)) {
        const error = new Error('登录身份过期');
        error.expired = true;
        error.status = result.status;
        throw error;
      }
      return result;
    });
  } catch (error) {
    if (!error || !error.expired) throw error;
    // 续期也救不回来：落一条今天的失败记录，卡片显示未签到并给出生效中的身份过期提示。
    const failed = { date: today, ok: false, already: false, inactive: false, code: 401, message: '登录身份过期', at: Date.now(), verified: false };
    saveCheckinCache(Object.assign(loadCheckinCache(), { [uid]: failed }));
    return { uid, ...failed, reason: 'auth-expired' };
  }
  const rec = { date: today, ok: !!r.ok, already: !!r.already, inactive: !!r.inactive, code: r.code, message: r.message, at: Date.now(), verified: !!r.ok };
  // Merge with the latest cache: different automation tasks may finish different accounts concurrently.
  saveCheckinCache(Object.assign(loadCheckinCache(), { [uid]: rec }));
  if (rec.ok) {
    try {
      await CREDIT_USAGE_STORE.saveDailyCheckin({ uid, date: today, checkedAt: rec.at, code: rec.code, message: rec.message, httpOk: true });
    } catch (e) {
      log('[checkin] 写入 SQLite 标记失败: ' + e.message);
    }
  }
  return { uid, ...(refreshError ? { refreshError } : {}), ...rec };
}

// 面板脚本只加载到守护进程自己的 /panel 页面，不再向宿主客户端注入。
// 面板脚本由多个源码/资源文件拼接而成；缓存拼接结果，只有输入文件或端口/令牌/版本变化时才重新读取源码。
