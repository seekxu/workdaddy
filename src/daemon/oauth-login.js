// ---------------------------------------------------------------------------
// 无感登录：
//   四个产品统一走「宿主自登」：由宿主自己的登录流程发起授权（创建授权 state 时带
//   设备指纹，授权链接附带版本与设备参数，登录完成后宿主立即换发并落盘），这里只负责
//   唤起、等待登录位更新，再把新账号同步进备份。由 WorkDaddy 代为换票的会话缺少这层
//   设备绑定，载入宿主约半分钟后就被服务端拒绝并连带整条刷新链作废（issue #141）。
//   旧版 OAuth state 轮询采集仅作为 hostDrivenLogin 能力关闭时的回退保留：
//     1. POST /v2/plugin/auth/state?platform=<客户端标识> 申请 state + 授权链接
//     2. 用户在系统浏览器完成扫码授权（不重启客户端）
//     3. 轮询 GET /v2/plugin/auth/token?state=... 拿 accessToken
//     4. GET /v2/plugin/login/account?state=... 拉账号信息，拼成官方认证文件结构入库
// ---------------------------------------------------------------------------

// 各客户端 API host 与 auth.domain 一致：国内版 www.workbuddy.cn / codebuddy.cn，
// 国际版（WorkBuddy AI / CodeBuddy 国际版）为 www.workbuddy.ai / www.codebuddy.ai。
// 签到、积分查询、无感登录必须打到自己对应域名的接口，不能复用国内 host。
const WB_API_ENDPOINT = PROFILE.authApiHost || PROFILE.apiHost || 'https://www.workbuddy.cn';
const WB_API_PREFIX = '/v2/plugin';
const OAUTH_TIMEOUT_SECONDS = 600;
const OAUTH_RESULT_RETENTION_SECONDS = 300;
const oauthStates = new Map(); // loginId -> { state, expiresAt, done, result, error }

// 时间戳归一化：秒/毫秒/字符串 → 毫秒；无效返回 null
function normTs(v) {
  let ts = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
  if (!isFinite(ts) || ts <= 0) return null;
  if (ts < 1e10) ts *= 1000; // 秒 → 毫秒
  return Math.round(ts);
}

function isAccountIdentityExpired(account, now = Date.now()) {
  const raw = account && account.tokenExpiresAt;
  const expiresAt = typeof raw === 'string' && Number.isNaN(Number(raw)) ? Date.parse(raw) : normTs(raw);
  return expiresAt !== null && expiresAt <= now;
}

// 带超时的 JSON 请求（返回解析后的 JSON；解析失败回退 {code,message}）
function httpJson(url, method, body, headers) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('https') : require('http');
    const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const u = new URL(url);
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: method || 'GET',
        headers: Object.assign(
          { 'User-Agent': 'WorkDaddy/' + DAEMON_VERSION, Accept: 'application/json' },
          data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
          headers || {}
        ),
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (_) {
            resolve({ code: res.statusCode, message: text.slice(0, 500) });
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 把 OAuth token + 账号信息拼成官方 workbuddy-desktop.info 结构
// （{account, auth, accounts, allAccounts}，与 lib.js switchTo 写回的格式一致）
function buildSeamlessAuthFile(tokenData, accData) {
  const now = Date.now();
  const rawToken = tokenData && typeof tokenData === 'object' ? tokenData : {};
  const hostOf = (value) => String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  const expectedHosts = (() => {
    if (typeof profileAuthHosts === 'function') return profileAuthHosts(PROFILE);
    const explicit = PROFILE && Array.isArray(PROFILE.hostAuthHosts) ? PROFILE.hostAuthHosts : [];
    const values = explicit.length ? explicit : [PROFILE && PROFILE.authApiHost, PROFILE && PROFILE.apiHost];
    const hosts = [];
    for (const value of values) {
      const host = hostOf(value);
      if (host && !hosts.includes(host)) hosts.push(host);
    }
    return hosts;
  })();
  let domain = String(rawToken.domain || '').trim();
  if (!domain) {
    const endpointHost = hostOf(typeof WB_API_ENDPOINT !== 'undefined' ? WB_API_ENDPOINT : '');
    if (endpointHost) domain = endpointHost;
    else if (expectedHosts.length) domain = expectedHosts[0];
  }
  const domainHost = hostOf(domain).split(':')[0];
  const hostAllowed = typeof profileAuthHostMatches === 'function'
    ? profileAuthHostMatches(domainHost, PROFILE)
    : (!domainHost || !expectedHosts.length || expectedHosts.includes(domainHost));
  if (!hostAllowed) {
    throw new Error('登录凭据签发域与当前客户端不匹配 请重新登录');
  }
  let expiresAt = normTs(rawToken.expiresAt != null ? rawToken.expiresAt : rawToken.expires_at);
  if (expiresAt == null) {
    const expiresIn = Number(rawToken.expiresIn != null ? rawToken.expiresIn : rawToken.expires_in);
    if (Number.isFinite(expiresIn) && expiresIn > 0) expiresAt = now + expiresIn * 1000;
  }
  let refreshExpiresAt = normTs(
    rawToken.refreshExpiresAt != null ? rawToken.refreshExpiresAt : rawToken.refresh_expires_at
  );
  if (refreshExpiresAt == null) {
    const refreshExpiresIn = Number(
      rawToken.refreshExpiresIn != null ? rawToken.refreshExpiresIn : rawToken.refresh_expires_in
    );
    if (Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0) {
      refreshExpiresAt = now + refreshExpiresIn * 1000;
    }
  }

  const accountObj = Object.assign({}, accData && typeof accData === 'object' ? accData : {}, {
    uid: String(accData.uid || ''),
    nickname: String(accData.nickname || ''),
    uin: accData.uin || '',
    phoneNumber: accData.phoneNumber || '',
    type: accData.type || 'personal',
    lastLogin: true,
    pluginEnabled: true,
  });

  // 保留官方响应中的额外字段（例如 idToken/sessionState），只覆盖标准字段。
  // WorkBuddy 后续可能依赖这些字段，不能把 OAuth 响应压缩成固定白名单。
  const authObj = Object.assign({}, rawToken, {
    accessToken: String(rawToken.accessToken || rawToken.access_token || ''),
    refreshToken: String(rawToken.refreshToken || rawToken.refresh_token || ''),
    tokenType: String(rawToken.tokenType || rawToken.token_type || 'Bearer'),
    domain,
    lastRefreshTime: now,
    scope: rawToken.scope || 'openid profile offline_access email',
    notBeforePolicy: rawToken.notBeforePolicy != null ? rawToken.notBeforePolicy : 0,
    sessionState: rawToken.sessionState || '',
  });
  if (expiresAt != null) {
    authObj.expiresAt = expiresAt;
    authObj.expiresIn = Math.max(0, Math.round((expiresAt - now) / 1000));
    authObj.refreshExpiresAt = refreshExpiresAt != null ? refreshExpiresAt : expiresAt;
    authObj.refreshExpiresIn = Math.max(0, Math.round((authObj.refreshExpiresAt - now) / 1000));
  } else {
    authObj.expiresIn = 0;
    authObj.refreshExpiresIn = 0;
  }

  // 合并现有登录文件里的 allAccounts（按 uid 去重），保持与官方文件结构一致
  let all = [];
  try {
    const activeAuthFile = currentAuthFile();
    const cur = activeAuthFile ? wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(activeAuthFile, 'utf8'))) : null; // [wd-compat]
    const arr = cur.allAccounts || cur.accounts;
    if (Array.isArray(arr)) all = arr;
  } catch (_) {}
  all = all.filter((a) => a && a.uid !== accountObj.uid);
  all.push(accountObj);

  return { account: accountObj, auth: authObj, accounts: all, allAccounts: all };
}

function scheduleOAuthStateCleanup(loginId) {
  const timer = setTimeout(() => oauthStates.delete(loginId), OAUTH_RESULT_RETENTION_SECONDS * 1000);
  if (timer.unref) timer.unref();
}

// 把无感登录采集到的账号写入 accounts/<uid>.info 备份（不触碰当前登录文件）
function saveSeamlessAccount(tokenData, accData) {
  if (!String(accData.uid || '')) throw new Error('官方接口未返回 uid 无法保存账号');
  const uid = accountIdentity(accData);
  ensureDirs(DATA_DIR);
  migrateAccountIdentities(DATA_DIR);
  const session = buildSeamlessAuthFile(tokenData, accData);
  const dest = backupPath(DATA_DIR, uid);
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o600);
  updateMeta(DATA_DIR, {
    uid: String(accData.uid),
    type: accData.type,
    enterpriseId: accData.enterpriseId,
    nickname: accData.nickname || '',
    uin: accData.uin || '',
    phone: accData.phoneNumber || '',
  });
  // 同一账号重新无感登录会生成一条新链：清掉旧链留下的运行期缓存、内存拒绝与持久化拒绝，
  // 避免界面与自动入口仍把这份新凭据当成「已失效」跳过。
  try { if (typeof backupAuthRuntimeCache !== 'undefined' && backupAuthRuntimeCache && backupAuthRuntimeCache.delete) backupAuthRuntimeCache.delete(uid); } catch (_) {}
  try { if (typeof rememberTokenRefreshSuccess === 'function') rememberTokenRefreshSuccess(uid, dest, session.auth); } catch (_) {}
  try { if (typeof clearTokenRejected === 'function') clearTokenRejected(uid); } catch (_) {}
  log(`[oauth] 无感登录已入库账号 ${accData.nickname || uid} (${uid}) -> ${dest}`);
  return { uid, nickname: accData.nickname || '', email: accData.email || '' };
}

// 轮询一次授权结果：未完成返回 {done:false}；完成则入库并返回账号信息
async function oauthPollOnce(loginId) {
  const info = oauthStates.get(loginId);
  if (!info) return { done: true, error: '登录请求不存在或已过期' };
  if (info.done) return { done: true, result: info.result, error: info.error };
  // WorkBuddy 宿主自登：授权由客户端自己完成 这里只看宿主登录位是否换成新会话。
  if (info.mode === 'host') return oauthPollHostDriven(loginId, info);
  if (Date.now() > info.expiresAt) {
    info.done = true;
    info.error = '登录超时 请重新发起';
    scheduleOAuthStateCleanup(loginId);
    return { done: true, error: info.error };
  }
  // 同一个 state 同一时刻只允许一次换票请求：前端重复轮询或面板重挂时会并发打到
  // /auth/token，第二次换票可能把刚签发的 refresh token 轮换掉，新账号随即 401 失效。
  if (info.polling) return { done: false };
  info.polling = true;
  try {
    const tokenResp = await httpJson(
      `${WB_API_ENDPOINT}${WB_API_PREFIX}/auth/token?state=${encodeURIComponent(info.state)}`,
      'GET'
    );
    const code = tokenResp && typeof tokenResp.code === 'number' ? tokenResp.code : -1;
    if (code !== 0 && code !== 200) return { done: false };
    const data = tokenResp.data || {};
    const accessToken = data.accessToken || data.access_token || '';
    if (!accessToken) return { done: false };

    // 已授权：拉取账号信息并入库
    const accHeaders = { Authorization: `Bearer ${accessToken}` };
    if (data.domain) accHeaders['X-Domain'] = data.domain;
    const accResp = await httpJson(
      `${WB_API_ENDPOINT}${WB_API_PREFIX}/login/account?state=${encodeURIComponent(info.state)}`,
      'GET',
      null,
      accHeaders
    );
    const accData = (accResp && accResp.data && typeof accResp.data === 'object') ? accResp.data : {};
    info.done = true;
    try {
      info.result = saveSeamlessAccount(data, accData);
    } catch (e) {
      const serverMessage = accResp && (accResp.msg || accResp.message);
      info.error = accData.uid ? e.message : (serverMessage || e.message);
      log(`[oauth] 无感登录入库失败: ${redactDiagnosticText(info.error, 160)}`);
    }
    scheduleOAuthStateCleanup(loginId);
    return { done: true, result: info.result, error: info.error };
  } finally {
    info.polling = false;
  }
}

// ---------------------------------------------------------------------------
// 宿主自登（四个产品一致）：登录必须由宿主自己的登录流程完成，签发的会话才带宿主设备绑定；
// 由 WorkDaddy 代为换票入库的会话缺少设备绑定，载入宿主约半分钟后被服务端拒绝（issue #141）。
// 流程统一为「重启客户端到登录页 → 用户在客户端里登录 → 登录位换成新会话后采集进备份」：
//   - `/api/logout` 假退出：只清宿主登录态并重启，不调用任何吊销接口；
//   - 登录位读法：WorkBuddy 读宿主登录文件，CodeDaddy 读运行中 IDE 的原生认证服务；
//   - 用户在客户端登录完成后等宿主收尾，再 backupCurrent 入库，原账号一直留在备份里。
// WorkBuddy 不再通过页面通道发起（独立应用不向宿主页面注入桥接脚本）。
// 登录页方式下原账号已备份，取消或超时会切回原账号。
// ---------------------------------------------------------------------------
const HOST_LOGIN_STATE_KEY = '__wbsHostLogin';
// 宿主自己的授权等待上限是 5 分钟，这里多留半分钟收尾。
const HOST_LOGIN_TIMEOUT_SECONDS = 330;
// 登录位换成新会话后，最多再等这么久让宿主完成自己的收尾（通常是一次立即换发）。
const HOST_LOGIN_SETTLE_MAX_MS = 5000;

/** 登录页方式等待期间读取宿主当前登录位：WorkBuddy 读宿主登录文件；CodeDaddy 的登录位在
 *  运行中 IDE 的原生认证服务里，原生服务暂不可达时退回最近一次同步到登录位的镜像文件。 */
async function readHostLoginSession(liveFile) {
  if (PROFILE && PROFILE.kind === 'codebuddy'
    && typeof codeBuddyNative !== 'undefined' && codeBuddyNative && typeof codeBuddyNative.read === 'function') {
    try {
      const live = await codeBuddyNative.read();
      if (live && live.account && live.auth) return live;
    } catch (_) {}
  }
  return liveFile ? readSessionFile(liveFile) : null;
}

/** CodeDaddy 客户端刚被拉起或刚重启：等原生认证服务重新可用，超时返回 false。 */
async function waitForCodeBuddyNativeReady(timeoutMs = 15000) {
  if (typeof codeBuddyNative === 'undefined' || !codeBuddyNative || typeof codeBuddyNative.read !== 'function') return false;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await codeBuddyNative.read(); return true; } catch (_) {}
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** 宿主登录位会话指纹：账号 + 两个 token + 会话标识。登录位换成别的会话时指纹必变。 */
function hostSessionKey(session) {
  const auth = session && session.auth && typeof session.auth === 'object' ? session.auth : null;
  const accessToken = auth ? String(auth.accessToken || auth.access_token || '') : '';
  if (!accessToken) return '';
  return crypto.createHash('sha1').update([
    accountIdentity((session && session.account) || {}),
    accessToken,
    String(auth.refreshToken || auth.refresh_token || ''),
    String(auth.sessionState || ''),
  ].join('\n')).digest('base64');
}

/** 让客户端进入登录页（四个产品统一走这里）。复用假退出的同一条流程：当前登录态先备份，
 *  客户端退出并以原生认证端口重启后停在登录页；全程不发起换票，也不调用吊销接口。 */
async function enterHostLoginPage() {
  let response;
  let body = null;
  try {
    // 退出并重启客户端通常十几秒内完成，超时说明客户端没有正常退出。
    response = await fetch(`http://${HOST}:${ACTUAL_PORT}/api/logout`, {
      method: 'POST',
      headers: { 'X-WorkDaddy-Token': API_TOKEN },
      signal: AbortSignal.timeout(90000),
    });
    try { body = await response.json(); } catch (_) {}
  } catch (_) {
    throw new Error('客户端未能进入登录页 请稍后重试');
  }
  if (!response.ok || !body || body.ok !== true) {
    throw new Error((body && body.error) || '客户端未能进入登录页 请稍后重试');
  }
}

/** 登录页方式没有等到新登录就结束时切回原账号，客户端随之离开登录页。 */
async function endHostLoginPageLogin(loginId, info, reason) {
  info.done = true;
  let message = reason;
  if (info.loginPage && !info.restored) {
    info.restored = true;
    // 结束前用户其实已经登录成功：按登录完成处理，不能拿旧备份覆盖刚登录的新会话。
    const live = await readHostLoginSession(info.liveFile);
    const liveKey = hostSessionKey(live);
    if (liveKey && liveKey !== info.beforeKey) {
      info.done = false;
      return finishHostDrivenLogin(loginId, info, live);
    }
    if (info.fromUid) {
      let releaseSwitch = null;
      let anotherSwitchRunning = false;
      try {
        // 与切号接口互斥：用户可能关掉登录弹窗后马上点了别的账号，这里若直接写回原账号会把
        // 刚切好的账号又覆盖掉。已有切号在进行时交给那次切号决定最终账号，不再切回。
        if (typeof assertAccountSwitchIdle === 'function') {
          try {
            releaseSwitch = await assertAccountSwitchIdle();
          } catch (lockError) {
            if (/账号正在切换/.test(String((lockError && lockError.message) || lockError))) {
              anotherSwitchRunning = true;
              throw lockError;
            }
            // 会话同步占着锁时仍要切回原账号，否则客户端会一直停在登录页
          }
        }
        // 拿到锁后再确认一次：等待期间用户可能已经在本机登录成功或切到了其它账号。
        const latest = await readHostLoginSession(info.liveFile);
        const latestKey = hostSessionKey(latest);
        if (latestKey && latestKey !== info.beforeKey) {
          info.done = false;
          return finishHostDrivenLogin(loginId, info, latest);
        }
        // CodeDaddy 客户端刚重启，原生认证服务可能尚未就绪：等待后再切回，避免客户端停在登录页。
        if (PROFILE && PROFILE.kind === 'codebuddy') await waitForCodeBuddyNativeReady(15000);
        await switchAccountForProfile(info.fromUid);
        log(`[oauth] 登录页登录未完成 已切回原账号 (${info.fromUid})`);
        message = `${reason} 已切回原账号`;
      } catch (error) {
        const detail = String((error && error.message) || error);
        if (anotherSwitchRunning) {
          log(`[oauth] 登录页登录未完成 已有切号在进行 不再切回原账号: ${detail}`);
        } else {
          log(`[oauth] 登录页登录未完成 切回原账号失败: ${detail}`);
          message = `${reason} 原账号可在账号列表手动切回`;
        }
      } finally {
        if (releaseSwitch) { try { releaseSwitch(); } catch (_) {} }
      }
    }
  }
  info.error = message;
  scheduleOAuthStateCleanup(loginId);
  return { done: true, error: message };
}

/** 发起前的准备：把宿主当前登录态同步到镜像并先备份，记下登录位会话指纹。
 *  真正把客户端重启到登录页由 startHostLoginRestart 在后台做（退出加重启动辄几十秒），
 *  /api/oauth/start 不能同步等它，否则弹窗一直停在「正在发起授权」。 */
async function prepareHostDrivenLogin() {
  const liveFile = liveSessionPath(PROFILE);
  // CodeDaddy 的登录位在运行中 IDE 的原生认证服务里：先把宿主当前会话同步到镜像登录文件再备份。
  if (PROFILE.kind === 'codebuddy' && typeof syncCodeBuddyAuth === 'function') {
    try { await syncCodeBuddyAuth(); }
    catch (error) { log(`[oauth] 发起前同步宿主登录态失败: ${error.message}`); }
  }
  const before = await readHostLoginSession(liveFile);
  const beforeKey = hostSessionKey(before);
  // 新账号登录后宿主登录位会被替换，原账号的登录态只留在备份里：发起前先同步一次。
  if (beforeKey) {
    try { backupCurrent(DATA_DIR, log); }
    catch (error) { log(`[oauth] 发起前备份当前登录态失败: ${error.message}`); }
  }
  return {
    fromUid: String(((before && before.account) || {}).uid || ''),
    liveFile,
    beforeKey,
    loginPage: true,
  };
}

/** 后台把客户端重启到登录页：同一时刻只跑一个重启，后发起的排队等前一个结束，
 *  避免并发 /api/logout 撞上切号锁报「账号正在切换」。 */
let hostLoginRestartTail = Promise.resolve();
function startHostLoginRestart(loginId, info) {
  const previous = hostLoginRestartTail;
  const task = (async () => {
    await previous.catch(() => {});
    if (info.superseded) return;
    // 还没轮到重启就被取消：客户端仍停在原账号 无需重启也无需切回
    if (info.cancelled) { scheduleOAuthStateCleanup(loginId); return; }
    try {
      await enterHostLoginPage();
      log('[oauth] 客户端已重启到登录页 等待用户在客户端登录');
      if (info.superseded) return;
      if (info.cancelled) {
        // 重启途中被取消：客户端已到登录页，按取消流程收尾（期间已登录成功则按完成处理 否则切回原账号）
        info.done = false;
        info.restored = false;
        await endHostLoginPageLogin(loginId, info, '登录已取消');
        return;
      }
      info.phase = 'waiting';
      info.readyAt = Date.now();
      // 登录页等待时限从客户端真正就绪开始算 重启耗时不吃用户的授权时间
      info.expiresAt = Date.now() + HOST_LOGIN_TIMEOUT_SECONDS * 1000;
      info.liveSignature = '';
    } catch (error) {
      const message = String((error && error.message) || error);
      if (info.cancelled || info.superseded) { scheduleOAuthStateCleanup(loginId); return; }
      info.done = true;
      info.error = message;
      log(`[oauth] 客户端未能进入登录页: ${message}`);
      scheduleOAuthStateCleanup(loginId);
    }
  })();
  hostLoginRestartTail = task.catch(() => {});
  return task;
}

/** 让客户端进入登录页由用户自己登录。返回发起前的现场，供轮询判断登录位是否换成了新会话。 */
async function startHostDrivenLogin() {
  const started = await prepareHostDrivenLogin();
  await enterHostLoginPage();
  log('[oauth] 客户端已重启到登录页 等待用户在客户端登录');
  return started;
}

async function finishHostDrivenLogin(loginId, info, live) {
  // CodeDaddy 的宿主会话只存在于原生认证服务里：先收进镜像登录文件与原生状态（清掉假退出
  // 标记并让官方 CLI 对齐到同一账号），再按统一流程写备份。
  if (PROFILE && PROFILE.kind === 'codebuddy') {
    let synced = null;
    if (typeof syncCodeBuddyAuth === 'function') {
      try { synced = await syncCodeBuddyAuth(); }
      catch (error) { log(`[oauth] 客户端登录态同步到登录位失败: ${error.message}`); }
    }
    if (synced && synced.account && synced.auth) {
      live = synced;
    } else if (live && live.account && live.auth) {
      // 同步链暂时读不到时 用轮询拿到的新会话直接补写镜像登录位 保证当前账号与备份立刻切到新账号
      try {
        writeCodeBuddySessionFile(live);
        writeCodeBuddyNativeState(accountIdentity(live.account), false);
      } catch (error) { log(`[oauth] 写入宿主登录位失败: ${error.message}`); }
    }
  }
  const account = (live && live.account) || {};
  const uid = accountIdentity(account);
  try { if (typeof syncActiveAuthFile === 'function') syncActiveAuthFile(); } catch (_) {}
  try { if (typeof invalidateCurrentAccountCache === 'function') invalidateCurrentAccountCache(); } catch (_) {}
  try { backupCurrent(DATA_DIR, log); }
  catch (error) { log(`[oauth] 客户端登录态同步到备份失败: ${error.message}`); }
  // 新登录态替换了旧链留下的记录：内存缓存与「已失效」结论都只对旧签名有效。
  try {
    if (typeof backupAuthRuntimeCache !== 'undefined' && backupAuthRuntimeCache && backupAuthRuntimeCache.delete) {
      backupAuthRuntimeCache.delete(uid);
    }
  } catch (_) {}
  try { clearTokenRejected(uid); } catch (_) {}
  // 宿主直接换号不走切号接口：按切号接口的收尾补上会话归属迁移，并沿用同一个切号水位，
  // 登录位监听据此不再重复迁移。
  if (uid && uid !== info.fromUid) {
    noteAccountSwitchWatermark(Date.now());
    try { ownershipMigration.enqueue(uid); }
    catch (error) { log(`[oauth] 会话归属迁移入队失败: ${error.message}`); }
    if (info.fromUid) syncSessionPins(info.fromUid, uid).catch(() => {});
  }
  info.done = true;
  info.result = { uid, nickname: wdCompatText(account.nickname) || '', email: '' };
  scheduleOAuthStateCleanup(loginId);
  log(`[oauth] 无感登录完成 客户端已登录账号 ${info.result.nickname || uid} (${uid})`);
  return { done: true, result: info.result };
}

async function oauthPollHostDriven(loginId, info) {
  // 客户端还在退出重启到登录页：告诉面板继续显示重启提示，不把重启用时算进登录超时。
  if (info.phase === 'restarting') return { done: false, restarting: true };
  const now = Date.now();
  if (now > info.expiresAt) {
    return endHostLoginPageLogin(loginId, info, '登录超时 请重新发起');
  }
  let live = null;
  let liveKey = info.liveKey || '';
  if (PROFILE && PROFILE.kind === 'codebuddy') {
    // CodeDaddy 的登录位在运行中 IDE 的原生认证服务里，每次轮询直接问原生服务。
    live = await readHostLoginSession(info.liveFile);
    liveKey = hostSessionKey(live);
  } else {
    // 登录位没被改写时沿用上次的指纹，不必每次轮询都解密登录文件。
    let liveSignature = '';
    try {
      const stat = fs.statSync(info.liveFile);
      liveSignature = `${stat.mtimeMs}:${stat.size}`;
    } catch (_) {}
    if (liveSignature !== info.liveSignature) {
      live = readSessionFile(info.liveFile);
      liveKey = hostSessionKey(live);
      info.liveSignature = liveSignature;
      info.liveKey = liveKey;
    }
  }
  const loggedIn = !!liveKey && liveKey !== info.beforeKey;
  if (!loggedIn) return { done: false };
  // 登录位已是新会话：等宿主自己的登录流程收尾，再同步进备份。
  if (!info.settleSince) info.settleSince = now;
  if (!live) live = await readHostLoginSession(info.liveFile);
  const refreshedByHost = Number((live && live.auth && live.auth.lastRefreshTime) || 0) >= info.startedAt;
  if (!refreshedByHost && now - info.settleSince < HOST_LOGIN_SETTLE_MAX_MS) return { done: false };
  return finishHostDrivenLogin(loginId, info, live);
}

