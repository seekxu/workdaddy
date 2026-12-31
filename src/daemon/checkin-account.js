/* ================= 自动领取积分（轮询点击"立即领取"） ================= */

const CLAIM_TEXTS = (process.env.WBSWITCH_CLAIM_TEXT || '立即领取,今日可领').split(',').map((s) => s.trim()).filter(Boolean);
// 每次切换后轮询总时长（毫秒）。默认 1 秒：100ms 轮询一次，找到"立即领取"即结束。
const CLAIM_MAX_MS = parseInt(process.env.WBSWITCH_CLAIM_MAX_MS || '1000', 10);
const CLAIM_INTERVAL_MS = parseInt(process.env.WBSWITCH_CLAIM_INTERVAL_MS || '100', 10);

// 临时调试日志：把领取查找过程写到 /tmp，方便排查"明明有按钮却识别不到"
function claimDebugFile() {
  return path.join(os.tmpdir(), `wbswitch-claim-${Date.now()}-${process.pid}.log`);
}
function claimLog(file, line) {
  try {
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`);
  } catch (_) {}
}

let batchState = { running: false, total: 0, done: 0, startedAt: 0, last: null };

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ================= 积分自动领取（直接调接口，带每日缓存） ================= */

const CHECKIN_CACHE_FILE = path.join(DATA_DIR, 'checkin-cache.json');
const CHECKIN_REQUEST_TIMEOUT_MS = 12000;
// 声明式自动化任务：任务 JSON 只保存步骤，不保存账号 Token；运行时按账号上下文
// 读取受管备份并把凭据限制在一次 HTTP 请求内。第三方代码执行不在此模块范围内。
// ===================== 服务端 401 自愈：强制刷新一次并标记需要重新登录 =====================
// 备份里的 expiresAt 可能还写着一个月后，但官方在切走账号等场景会直接把 token 注销，
// 本地「未临期」并不等于 token 有效。凡官方查询返回 401/403，先强制刷新一次再重试；
// 刷新后仍被拒才记下「身份过期」，供 /api/accounts 让账号卡片显示需要重新登录（issue #89）。
const TOKEN_REJECTED_TTL_MS = 10 * 60 * 1000;
const tokenRejectedAt = new Map();
// 记录 401 被拒时对应备份的签名：备份后来被新登录态替换（例如在另一产品重新登录并镜像过来），
// 旧凭据的 401 结论必须立刻失效，否则徽标还显示「身份过期」/按钮停在复制上直到 TTL 结束。
const tokenRejectedSignatures = new Map();
function markTokenRejected(uid) {
  if (!uid) return;
  const key = String(uid);
  tokenRejectedAt.set(key, Date.now());
  let signature = '';
  try {
    if (typeof accountBackupFile === 'function' && typeof accountBackupSignature === 'function') {
      signature = accountBackupSignature(accountBackupFile(key));
    }
  } catch (_) {}
  if (signature) tokenRejectedSignatures.set(key, signature);
  else tokenRejectedSignatures.delete(key);
  if (tokenRejectedAt.size > 500) {
    const oldest = tokenRejectedAt.keys().next().value;
    tokenRejectedAt.delete(oldest);
    tokenRejectedSignatures.delete(oldest);
  }
}
function clearAccountAuthRejection(uid) {
  const accounts = loadTokenRefreshState().accounts;
  const record = accounts[String(uid || '')];
  if (!record || record.authRejected !== true) return;
  // 官方查询已经成功：凭据确实可用，撤销刷新接口留下的「已拒绝」结论。
  delete accounts[String(uid)];
  saveTokenRefreshState();
}
function clearTokenRejected(uid) {
  if (!uid) return;
  tokenRejectedAt.delete(String(uid));
  tokenRejectedSignatures.delete(String(uid));
  // 官方查询成功说明凭据确实可用，不能让持久化的「已拒绝」结论继续显示身份过期。
  clearAccountAuthRejection(uid);
}
function isTokenRejected(uid) {
  const key = String(uid || '');
  const at = tokenRejectedAt.get(key);
  if (!at || Date.now() - at >= TOKEN_REJECTED_TTL_MS) return false;
  const recorded = tokenRejectedSignatures.get(key);
  if (recorded) {
    let current = '';
    try {
      if (typeof accountBackupFile === 'function' && typeof accountBackupSignature === 'function') {
        current = accountBackupSignature(accountBackupFile(key));
      }
    } catch (_) {}
    if (current && current !== recorded) {
      tokenRejectedAt.delete(key);
      tokenRejectedSignatures.delete(key);
      return false;
    }
  }
  return true;
}
/**
 * 这份备份（同签名）是否已被服务端持久判定吊销。签名变化（重新登录得到新链）后自动失效。
 * 注意它只看持久化记录，不看内存 isTokenRejected：401 自愈前 withAccountAuthRetry 会刚把内存标记置位。
 */
function credentialRejectionPersisted(uid) {
  try {
    return !!persistedAccountRejection(uid, accountBackupSignature(accountBackupFile(uid)));
  } catch (_) {
    return false;
  }
}
/** 这个账号是否已知凭据失效：命中内存 TTL、账号列表拒绝标记或持久化拒绝记录。 */
function credentialRejectionKnown(uid, accountMeta) {
  if (!uid) return false;
  if (isTokenRejected(uid)) return true;
  if (accountMeta && accountMeta.authRejected === true) return true;
  return credentialRejectionPersisted(uid);
}
/** 服务端吊销后的安全自愈：只从本产品登录位 / 官方同账号新链接回可用快照，绝不重放死 refresh
 *  token。宿主或本产品共享登录位里出现同账号的新链（用户重新登录）时，备份签名随新链变化，
 *  旧的持久化拒绝记录自动失效，无需用户在本产品里再手动点一次登录。 */
function recoverRejectedAccountFromLocalChain(uid) {
  const key = String(uid || '');
  if (!key) return false;
  let blocked = false;
  try { blocked = typeof credentialRejectionPersisted === 'function' && credentialRejectionPersisted(key); } catch (_) { blocked = false; }
  if (!blocked) return false;
  try {
    if (typeof adoptNewerPeerSessionIntoBackup === 'function') adoptNewerPeerSessionIntoBackup(key);
  } catch (_) {}
  try {
    if (typeof liveAccountHolder === 'function' && typeof adoptLiveAccountSession === 'function') {
      const holder = liveAccountHolder(key);
      if (holder) {
        // 只有登录位里是「另一份凭据」才采用：同一条已吊销的链只是时间戳被刷高不算新链，
        // 绝不能因为时间戳更新就把旧拒绝记录洗掉。
        let sameCredential = false;
        try {
          const local = readAccountBackupToken(key).auth || {};
          const remote = holder.session && holder.session.auth ? holder.session.auth : {};
          sameCredential = typeof sameSessionCredential === 'function' && sameSessionCredential(remote, local);
        } catch (_) {}
        if (!sameCredential) adoptLiveAccountSession(key, holder);
      }
    }
  } catch (_) {}
  let recovered = false;
  try {
    if (typeof credentialRejectionPersisted === 'function' && !credentialRejectionPersisted(key)) {
      const token = typeof readAccountBackupToken === 'function' ? readAccountBackupToken(key).token : '';
      recovered = !!token;
    }
  } catch (_) { recovered = false; }
  if (recovered) {
    try { if (typeof clearTokenRejected === 'function') clearTokenRejected(key); } catch (_) {}
  }
  return recovered;
}
/** 401 后强制续期一次，返回可直接用于 HTTP 的明文 token；失败返回空字符串。 */
/** 401 后强制续期一次：返回 { token, rejected, transient }，用于区分真实拒绝与瞬态跳过。 */
async function refreshRejectedAccountTokenReport(uid) {
  try {
    if (typeof recoverRejectedAccountFromLocalChain === 'function' && recoverRejectedAccountFromLocalChain(uid)) {
      return { token: readAccountBackupToken(uid).token || '', rejected: false, transient: false };
    }
    // 同签名持久化拒绝说明 refresh token 已被服务端吊销：绝不重放（会触发账号级连坐吊销）。
    if (typeof credentialRejectionPersisted === 'function' && credentialRejectionPersisted(uid)) {
      return { token: '', rejected: true, transient: false, reason: 'auth-rejected' };
    }
    // 401 自愈同样必须遵守轮换静默期：刚刷过的 120 秒内备份里的 refresh token 可能已被宿主
    // 或别的入口轮换，强刷会重放旧值触发复用检测；宿主持有更新登录态时由 live-session 分支
    // 直接采用并重试，静默期内先沿用现有凭据，等下一轮再刷。
    const result = await refreshAccountBackupToken(uid, { force: true });
    if (!result || result.error || !result.root) {
      // 未真正发起换发（切号中/静默期/并发锁/读不出等）是瞬态，不能把账号判成被吊销。
      const transientReasons = ['switch-in-progress', 'rotation-grace', 'chain-locked', 'live-session', 'live-unreadable', 'peer-newer', 'not-due', 'host-logged-out'];
      const transient = !!(result && (result.skipped === true || transientReasons.includes(String(result.reason || '')))
        && !result.error);
      return { token: '', rejected: !transient, transient, reason: (result && result.reason) || (result && result.error) || 'refresh-failed' };
    }
    if (result.skipped === true) {
      // 沿用登录态时只代表「没有换发」，不能把结果里的旧 token 当续期结果重试；
      // 如果刚才顺手同步了宿主更新的凭据，则用同步后的新凭据重试一次。
      if (result.adopted === true) {
        try { return { token: readAccountBackupToken(uid).token || '', rejected: result.rejected === true, transient: false }; }
        catch (_) { return { token: '', rejected: false, transient: true }; }
      }
      return { token: '', rejected: result.rejected === true, transient: result.rejected !== true, reason: result.reason || 'skipped' };
    }
    return { token: wdCompatAuthToken(result.root.auth || {}), rejected: false, transient: false };
  } catch (_) {
    return { token: '', rejected: false, transient: true, reason: 'exception' };
  }
}
/** 401 后强制续期一次，返回可直接用于 HTTP 的明文 token；失败返回空字符串。 */
async function refreshRejectedAccountToken(uid) {
  const report = await refreshRejectedAccountTokenReport(uid);
  return report.token || '';
}
/** 带一次 401 自愈的官方查询：run 抛 expired 时续期重试，仍失败则保留过期标记。 */
async function withAccountAuthRetry(uid, token, run) {
  try {
    const value = await run(token);
    clearTokenRejected(uid);
    return value;
  } catch (error) {
    // noReplay 表示消息已经发出，只允许续期凭证，绝不整包重跑导致重复发送。
    if (!error || !error.expired || error.noReplay) throw error;
    const report = await refreshRejectedAccountTokenReport(uid);
    // 只有真实失败/已持久吊销才标内存拒绝；切号中/静默期/并发锁等瞬态跳过不能把账号显示成吊销。
    if (report.rejected === true) markTokenRejected(uid);
    const next = report.token || '';
    if (!next) throw error;
    try {
      const value = await run(next);
      clearTokenRejected(uid);
      return value;
    } catch (retryError) {
      if (retryError && retryError.expired) markTokenRejected(uid);
      throw retryError;
    }
  }
}
function readAccountBackupToken(uid) {
  const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
  const auth = raw && raw.auth || {};
  return { auth, token: wdCompatAuthToken(auth) };
}
const growthStreakCache = createGrowthStreakCache(async (uid) => {
  if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(uid);
  if (credentialRejectionKnown(uid)) throw Object.assign(new Error('登录身份过期'), { expired: true });
  const { token } = readAccountBackupToken(uid);
  return withAccountAuthRetry(uid, token, (current) => fetchGrowthStreak(current, {
    apiHost: typeof apiHostForToken === 'function' ? apiHostForToken(current, PROFILE.apiHost) : PROFILE.apiHost,
  }));
});
const dailyProgressCache = createDailyProgressCache(async (uid) => {
  if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(uid);
  if (credentialRejectionKnown(uid)) throw Object.assign(new Error('登录身份过期'), { expired: true });
  const { token } = readAccountBackupToken(uid);
  if (!token) throw new Error('备份中无 accessToken');
  return withAccountAuthRetry(uid, token, (current) => fetchDailyProgress(current, {
    apiHost: typeof apiHostForToken === 'function' ? apiHostForToken(current, PROFILE.apiHost) : PROFILE.apiHost,
  }));
});
const automationRuns = new Map();
// 自动化通知先入队再由面板 /api/notify/poll 拉取，经 inject.js receiveToast 展示在面板内。
// 不调用原生系统托盘气泡；队列只保留通知内容，不写 run.logs，避免插值后的凭据或 token 泄漏到日志。
const pendingToastEvents = [];
let pendingToastSeq = 0;
function pushToastEvent(event) {
  pendingToastEvents.push(Object.assign({ seq: ++pendingToastSeq }, event));
  if (pendingToastEvents.length > 200) pendingToastEvents.splice(0, pendingToastEvents.length - 200);
}
const automationStateFile = () => path.join(DATA_DIR, 'automation-state.json');
function readAutomationState() {
  try { const value = JSON.parse(fs.readFileSync(automationStateFile(), 'utf8')); return value && typeof value === 'object' ? value : {}; } catch (_) { return {}; }
}
function writeAutomationState(value) {
  const file = automationStateFile();
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value || {}, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
async function automationHttpRequest(request, account) {
  const url = new URL(String(request.url || ''));
  if (!/^https?:$/.test(url.protocol)) throw new Error('HTTP URL 仅支持 http(s)');
  if (request.query && typeof request.query === 'object') Object.keys(request.query).forEach((key) => url.searchParams.set(key, String(request.query[key])));
  const headers = {};
  if (request.headers && typeof request.headers === 'object') Object.keys(request.headers).slice(0, 40).forEach((key) => { if (!/^(authorization|cookie|proxy-authorization)$/i.test(key)) headers[key] = String(request.headers[key]).slice(0, 2000); });
  if (request.isCancelled && request.isCancelled()) throw new Error('任务已停止');
  if (request.body && typeof request.body === 'object' && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  const uid = account && account.uid ? String(account.uid) : '';
  let token = '';
  if (uid) {
    const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); const auth = raw && raw.auth && typeof raw.auth === 'object' ? raw.auth : {}; // [wd-compat]
    token = wdCompatAuthToken(auth); if (!token) throw new Error('账号凭据暂不可用');
  }
  const perform = async (currentToken) => {
    const requestHeaders = { ...headers };
    if (uid) {
      assertAccountRequestUrl(url, typeof apiHostForToken === 'function' ? apiHostForToken(currentToken, PROFILE.apiHost) : PROFILE.apiHost);
      requestHeaders.authorization = 'Bearer ' + currentToken;
    }
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), Math.min(60000, Math.max(500, Number(request.timeoutMs) || 15000)));
    const cancelTimer = setInterval(() => { if (request.isCancelled && request.isCancelled()) controller.abort(); }, 100);
    try {
      const response = await fetch(url, { method: request.method || 'GET', headers: requestHeaders, body: request.body == null ? undefined : (typeof request.body === 'string' ? request.body : JSON.stringify(request.body)), signal: controller.signal, redirect: 'manual' });
      let text = ''; const chunks = []; let size = 0;
      if (response.body) { const reader = response.body.getReader(); try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 1024 * 1024) { await reader.cancel(); throw new Error('HTTP 响应超过 1 MiB'); } chunks.push(Buffer.from(part.value)); } } finally { reader.releaseLock(); } text = Buffer.concat(chunks).toString('utf8'); }
      if (response.status === 401 && uid) throw Object.assign(new Error('登录身份过期'), { expired: true });
      let jsonBody = null; try { jsonBody = text ? JSON.parse(text) : null; } catch (_) {}
      return { ok: response.ok, status: response.status, headers: { 'content-type': response.headers.get('content-type') || '' }, text, json: jsonBody };
    } catch (e) {
      if (e && e.expired) throw e;
      if (request.isCancelled && request.isCancelled()) throw new Error('任务已停止');
      if (e && e.name === 'AbortError') throw new Error('HTTP 请求超时');
      throw new Error(e && e.message === 'HTTP 响应超过 1 MiB' ? e.message : 'HTTP 请求失败');
    } finally { clearTimeout(timer); clearInterval(cancelTimer); }
  };
  return uid ? withAccountAuthRetry(uid, token, perform) : perform('');
}
function automationPublicRun(run) { return { id: run.id, taskId: run.taskId, status: run.status, phase: run.phase || 'executing', sync: run.sync || null, stopRequested: !!run.stopRequested, startedAt: run.startedAt, finishedAt: run.finishedAt || 0, error: run.error || '', failureStage: run.failureStage || '', failureReason: run.failureReason || '', blockingOps: run.blockingOps || [], skipped: run.status === 'skipped', progress: run.progress || null, summary: run.summary || null, logs: run.logs, result: run.result || null }; }

// 自动化「查询账号状态」：只读账号备份凭据与官方接口，不切换当前账号、不依赖宿主页面。
async function automationAccountStatus(account, fields) {
  const target = account || currentAccount();
  if (!target || !target.uid) throw new Error('没有可用账号');
  if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(target.uid);
  if (credentialRejectionKnown(target.uid)) throw Object.assign(new Error('登录身份过期'), { expired: true });
  const file = accountBackupFile(target.uid);
  if (!fs.existsSync(file)) throw new Error('账号备份不存在');
  const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(file, 'utf8'))); // [wd-compat]
  const auth = raw && raw.auth && typeof raw.auth === 'object' ? raw.auth : {};
  const token = wdCompatAuthToken(auth);
  const result = { uid: target.uid, isPrimary: primaryAccountStore.get() === target.uid, checkin: {}, activity: {}, credits: {} };
  const supportsCheckin = !(PROFILE.capabilities && PROFILE.capabilities.checkin === false);
  const supportsGrowth = !(PROFILE.capabilities && PROFILE.capabilities.growthDaily === false);
  const defaultFields = [];
  if (supportsCheckin) defaultFields.push('checkin.today');
  if (supportsGrowth) defaultFields.push('activity.today');
  if (!defaultFields.length) defaultFields.push('credits');
  const wanted = Array.isArray(fields) && fields.length ? fields : defaultFields;
  if (wanted.includes('checkin.today') && supportsCheckin) {
    const today = todayStr();
    let mark = null;
    try { mark = await CREDIT_USAGE_STORE.getDailyCheckin(target.uid, today); } catch (_) {}
    const cache = loadCheckinCache();
    const hit = mark || cache[target.uid];
    result.checkin = {
      today: !!(hit && hit.date === today && hit.ok && (hit.verified === true || classifyCheckinResult({ httpOk: true, code: hit.code, message: hit.message }).ok)),
      verified: !!(hit && hit.date === today && hit.verified === true),
      source: mark ? 'sqlite' : 'cache',
    };
  }
  if (wanted.includes('activity.today') && supportsGrowth) {
    if (!token) throw new Error('备份中无 accessToken');
    result.activity = Object.assign({ source: 'server' }, await withAccountAuthRetry(target.uid, token, (current) => fetchGrowthTodayActive(current, {
      apiHost: typeof apiHostForToken === 'function' ? apiHostForToken(current, PROFILE.apiHost) : PROFILE.apiHost,
    })));
  }
  if (wanted.includes('activity.streak') && supportsGrowth) {
    const streak = await growthStreakCache.get(target.uid);
    result.activity.streak = { days: Number.isFinite(streak && streak.days) ? streak.days : null, status: streak && streak.status || 'unavailable' };
  }
  if (wanted.includes('credits')) {
    if (!token) throw new Error('备份中无 accessToken');
    const credits = await withAccountAuthRetry(target.uid, token, (current) => fetchCredits(current, raw.account || {}));
    result.credits = { total: credits.credits, unlimited: !!credits.unlimited, cycleResetTime: credits.cycleResetTime || null };
  }
  return result;
}

// 例行发送自动选模型：读取该账号的官方模型目录与免费额度进度，免费额度优先，其次积分倍率最低。
async function selectRoutineSendModel(uid, token) {
  try {
    const catalog = await loadModelQuotaCatalog(uid, token);
    const freeIds = ((catalog && catalog.lines) || []).map((line) => line && line.freeId).filter(Boolean);
    let progress = [];
    if (freeIds.length) {
      let progressToken = token;
      try {
        const current = readAccountBackupToken(uid).token;
        if (current) progressToken = current;
      } catch (_) {}
      progress = await loadModelQuotaProgress(uid, progressToken, freeIds).catch(() => []);
    }
    return pickRoutineModel(catalog, { progress, now: Date.now() });
  } catch (error) {
    log(`[routine-send] 模型目录读取失败 使用默认模型: ${String(error && error.message || error).slice(0, 160)}`);
    return { id: DEFAULT_ROUTINE_MODEL, name: DEFAULT_ROUTINE_MODEL, source: 'fallback' };
  }
}

// 使用循环账号的备份凭据在云端新建会话并发送一条消息（不切换当前账号、不依赖宿主页面）。
async function routineCloudSend(account, detail, context) {
  const uid = String(account && account.uid || '').trim();
  if (!uid) throw new Error('没有可用账号');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) throw new Error('账号 ID 无效');
  if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(uid);
  if (credentialRejectionKnown(uid)) throw Object.assign(new Error('登录身份过期'), { expired: true });
  const file = accountBackupFile(uid);
  if (!fs.existsSync(file)) throw new Error('账号备份不存在');
  let token = readAccountBackupToken(uid).token;
  if (!token) throw new Error('备份中无 accessToken');
  const message = String(detail && detail.message || '').trim();
  if (!message) throw new Error('发送内容不能为空');
  const timeoutMs = Math.min(300000, Math.max(1000, Number(detail && detail.timeoutMs) || 90000));
  const hostFor = (value) => typeof apiHostForToken === 'function' ? apiHostForToken(value, PROFILE.apiHost) : PROFILE.apiHost;
  const isCancelled = context && typeof context.isCancelled === 'function'
    ? context.isCancelled
    : (typeof (detail && detail.isCancelled) === 'function' ? detail.isCancelled : null);
  if (isCancelled && isCancelled()) throw new Error('任务已停止');
  const requested = String(detail && detail.model || '').trim();
  const model = requested && requested.toLowerCase() !== 'auto'
    ? { id: requested, name: requested, source: 'specified' }
    : await selectRoutineSendModel(uid, token);
  if (isCancelled && isCancelled()) throw new Error('任务已停止');
  const abortController = new AbortController();
  let cancelTimer = null;
  let createdConversationId = '';
  let createdSessionId = '';
  let recordedLedger = false;
  const taskId = String((context && context.taskId) || (detail && detail.taskId) || '').trim();
  const runId = String((context && context.runId) || (detail && detail.runId) || '').trim();
  const recordLedger = (stopReason) => {
    if (!createdConversationId || recordedLedger) return;
    recordedLedger = true;
    try {
      // 只记元数据（白名单字段由账本裁剪），写入失败不影响任务成功判定，也不触碰官方库。
      recordCloudSession(DATA_DIR, {
        accountUid: uid,
        conversationId: createdConversationId,
        sessionId: createdSessionId,
        model: model.id,
        stopReason: String(stopReason || ''),
        taskId,
        runId,
      });
    } catch (error) {
      log(`[routine-send] 云端会话账本写入失败: ${String(error && error.message || error).slice(0, 160)}`);
    }
  };
  if (isCancelled) {
    if (isCancelled()) abortController.abort();
    else {
      cancelTimer = setInterval(() => { if (isCancelled()) abortController.abort(); }, 100);
      cancelTimer.unref && cancelTimer.unref();
    }
  }
  try {
    if (abortController.signal.aborted) throw new Error('任务已停止');
    const created = await withAccountAuthRetry(uid, token, (current) => activateGrowthAccount(current, {
      apiHost: hostFor(current),
      prompt: message,
      model: model.id,
      purpose: 'routine',
      timeoutMs,
      signal: abortController.signal,
    }));
    createdConversationId = String(created && created.conversationId || '');
    createdSessionId = String(created && created.sessionId || '');
    if (abortController.signal.aborted) throw new Error('任务已停止');
    const stopReason = String(created && created.stopReason || '');
    if (!created || created.ok !== true) {
      // 云端会话已经建好，记账本让运行结束清理可以删掉它，避免只保活却留下垃圾会话。
      recordLedger(stopReason);
      throw new Error('云端发送未完成 ' + (stopReason || 'unknown'));
    }
    let active = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (abortController.signal.aborted) throw new Error('任务已停止');
      let checkToken = token;
      try { checkToken = readAccountBackupToken(uid).token || token; } catch (_) {}
      const today = await withAccountAuthRetry(uid, checkToken, (current) => fetchGrowthTodayActive(current, {
        apiHost: hostFor(current),
      }));
      if (abortController.signal.aborted) throw new Error('任务已停止');
      active = today.is_active === true;
      if (active || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (abortController.signal.aborted) throw new Error('任务已停止');
    }
    if (!active) {
      recordLedger(stopReason);
      throw new Error('云端发送后活跃地图未更新 请检查登录状态');
    }
    log(`[routine-send] 账号 ${uid.slice(0, 8)} 已发送 会话=${String(created.conversationId || '').slice(0, 120)} 模型=${model.id} 来源=${model.source} stopReason=${stopReason}`);
    recordLedger(stopReason);
    return {
      accountUid: uid,
      conversationId: created.conversationId || '',
      sessionId: created.sessionId || '',
      stopReason,
      messageId: created.messageId || '',
      requestId: created.requestId || '',
      model: model.id,
      modelName: model.name || model.id,
      modelSource: model.source,
      active,
    };
  } catch (error) {
    // 401 发生在消息已发出阶段时，错误对象带着已建好的会话 ID：同样记账本交给运行结束清理。
    if (error && error.conversationId && !createdConversationId) {
      createdConversationId = String(error.conversationId);
      createdSessionId = String(error.sessionId || '');
      recordLedger('');
    } else if (createdConversationId) {
      recordLedger('');
    }
    abortController.abort();
    throw error;
  } finally {
    if (cancelTimer) clearInterval(cancelTimer);
  }
}

/** 用账号备份凭据删除一个云端会话，供云端会话列表删除与运行结束自动清理共用。 */
async function deleteRoutineCloudConversation(uid, conversationId) {
  const target = String(conversationId || '').trim();
  if (!target || target.length > 200 || /[\u0000-\u001f\u007f]/.test(target)) throw new Error('云端会话 ID 无效');
  const accountUid = String(uid || '').trim();
  if (!accountUid) throw new Error('没有可用账号');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountUid)) throw new Error('账号 ID 无效');
  if (typeof recoverRejectedAccountFromLocalChain === 'function') recoverRejectedAccountFromLocalChain(accountUid);
  if (credentialRejectionKnown(accountUid)) throw Object.assign(new Error('登录身份过期'), { expired: true });
  const file = accountBackupFile(accountUid);
  if (!fs.existsSync(file)) throw new Error('账号备份不存在');
  const token = readAccountBackupToken(accountUid).token;
  if (!token) throw new Error('备份中无 accessToken');
  const hostFor = (value) => typeof apiHostForToken === 'function' ? apiHostForToken(value, PROFILE.apiHost) : PROFILE.apiHost;
  return withAccountAuthRetry(accountUid, token, (current) => deleteGrowthCloudConversation(current, {
    apiHost: hostFor(current),
    conversationId: target,
    timeoutMs: 20000,
  }));
}

/**
 * 运行结束后自动清理本次运行新建的云端会话：云端发送只用于保活跃度，
 * 会话留在云端没有意义。删除成功才移除账本条目，失败保留条目下次在会话页手动清理。
 */
async function cleanupRoutineCloudSessionsForRun(runId) {
  const id = String(runId || '').trim();
  if (!id) return { cleaned: 0, failed: 0 };
  let entries = [];
  try {
    entries = listCloudSessions(DATA_DIR).filter((entry) => entry && entry.runId === id && entry.conversationId && entry.accountUid);
  } catch (_) {
    return { cleaned: 0, failed: 0 };
  }
  let cleaned = 0;
  let failed = 0;
  for (const entry of entries) {
    try {
      await deleteRoutineCloudConversation(entry.accountUid, entry.conversationId);
      const removed = deleteCloudSession(DATA_DIR, entry.id);
      if (removed && removed.error) {
        failed += 1;
        log(`[routine-send] 云端会话已删除但账本移除失败 账号 ${String(entry.accountUid).slice(0, 8)} 会话=${String(entry.conversationId).slice(0, 120)}: ${String(removed.error).slice(0, 160)}`);
        continue;
      }
      cleaned += 1;
    } catch (error) {
      failed += 1;
      log(`[routine-send] 自动清理云端会话失败 账号 ${String(entry.accountUid).slice(0, 8)} 会话=${String(entry.conversationId).slice(0, 120)}: ${String(error && error.message || error).slice(0, 160)}`);
    }
  }
  if (cleaned || failed) log(`[routine-send] 运行结束清理云端会话 已删除=${cleaned} 失败=${failed}`);
  return { cleaned, failed };
}


let accountSwitchInProgress = false;
const accountSyncFailures = new Map();
function isIgnorableAutomationSyncFailure(job) {
  if (!job || job.status === 'done' || !Array.isArray(job.details) || !job.details.length) return false;
  const failed = job.details.filter(item => item && item.status === 'failed');
  return failed.length > 0 && failed.every(item => ['会话消息文件没有消息 未同步', '会话消息文件为空 未同步'].includes(item.error));
}
// 独立应用没有调试端口：用运行中的宿主页面自动化任务与目标会话消息文件的最近写入时间判断是否仍在生成。
function workBuddyStandaloneSessionBusy(sessionIds = []) {
  if (!STANDALONE_WINDOW) throw new Error('无法确认会话状态 请连接客户端后重试');
  for (const run of automationRuns.values()) {
    // 纯 HTTP 内置任务不碰宿主页面 不应把整个账号判成忙而漏掉同步。
    if (run && run.status === 'running' && !run.standaloneSafe) return true;
  }
  const ids = Array.isArray(sessionIds) ? sessionIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
  const wanted = new Set(ids.map((id) => id + '.jsonl'));
  const root = path.join(PROFILE.dataRoot || '', 'projects');
  const cutoff = Date.now() - 8000;
  const stack = [root];
  let visited = 0;
  while (stack.length && visited < 20000) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      visited++;
      if (visited > 20000) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!/\.jsonl$/i.test(entry.name)) continue;
      // 按完整文件名精确匹配，避免 id 互为子串或 4000 文件截断造成误判/漏判。
      if (ids.length && !wanted.has(entry.name)) continue;
      try { if (fs.statSync(full).mtimeMs >= cutoff) return true; } catch (_) {}
    }
  }
  return false;
}
// 会话忙碌时先轮询等待空闲，超时才报错；原实现立即抛错会中止整轮切号。
const SESSION_SYNC_IDLE_WAIT_MS = 60000;
const SESSION_SYNC_IDLE_POLL_MS = 2000;
async function sessionSyncBusy(sessionIds = []) {
  if (PROFILE.kind === 'codebuddy') {
    const sessions = (await codeBuddyNative.sessionItems()).map((item) => JSON.parse(item.value));
    return sessions.some((s) => (!sessionIds.length || sessionIds.includes(s.conversationId)) && ['Working', 'Planning'].includes(s.status));
  }
  if (PROFILE.kind !== 'workbuddy') return false;
  // 独立应用不连接宿主页面：直接检查本地会话文件与自动化运行态。
  if (typeof workBuddyStandaloneSessionBusy === 'function') return workBuddyStandaloneSessionBusy(sessionIds);
  throw new Error('无法确认会话状态 请连接客户端后重试');
}
// options.isCancelled：调用方任务被停止时尽快中断等待；options.timeoutMs / pollMs 供测试覆盖。
async function assertSessionSyncIdle(sessionIds = [], options = {}) {
  const timeoutMs = options && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) >= 0
    ? Number(options.timeoutMs)
    : SESSION_SYNC_IDLE_WAIT_MS;
  const pollMs = options && Number.isFinite(Number(options.pollMs)) && Number(options.pollMs) > 0
    ? Number(options.pollMs)
    : SESSION_SYNC_IDLE_POLL_MS;
  const isCancelled = options && typeof options.isCancelled === 'function' ? options.isCancelled : null;
  const startedAt = Date.now();
  let announced = false;
  for (;;) {
    if (isCancelled && isCancelled()) throw new Error('任务已停止');
    const busy = await sessionSyncBusy(sessionIds);
    if (!busy) {
      if (announced) log('[sessions-sync] 会话已空闲，继续同步（等待 ' + Math.round((Date.now() - startedAt) / 1000) + ' 秒）');
      return;
    }
    if (Date.now() - startedAt >= timeoutMs) throw new Error('当前账号有会话仍在运行 请等待完成或停止后再同步');
    if (!announced) {
      announced = true;
      log('[sessions-sync] 会话仍在运行，等待空闲后再继续（最多 ' + Math.round(timeoutMs / 1000) + ' 秒）');
    }
    // 分段睡眠：等待期间收到停止信号可尽快中断，不必等满整个轮询间隔。
    let remaining = Math.min(pollMs, Math.max(0, timeoutMs - (Date.now() - startedAt)));
    while (remaining > 0) {
      const step = Math.min(200, remaining);
      await new Promise((resolve) => setTimeout(resolve, step));
      if (isCancelled && isCancelled()) throw new Error('任务已停止');
      remaining -= step;
    }
  }
}

async function assertAccountSwitchIdle() {
  if (accountSwitchInProgress) throw new Error('账号正在切换 请稍后重试');
  if (autoCopyWorkerRunning || autoCopyQueue.length || sessionCopyLocks.size) throw new Error('会话同步尚未完成 请稍后切换账号');
  accountSwitchInProgress = true;
  return () => { accountSwitchInProgress = false; };
}

/** 切号接口专用的锁等待：前一次切号返回后只剩延迟收尾（通常几百毫秒），期间用户再点
 *  别的账号时排队等它结束，而不是直接报「账号正在切换」。其它接口仍立即返回忙。 */
async function acquireAccountSwitchForUser(timeoutMs = 2500) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    try { return await assertAccountSwitchIdle(); }
    catch (error) {
      const message = String((error && error.message) || error);
      if (!/账号正在切换/.test(message) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

function assertAutoCopySucceeded(job) {
  if (job && !isIgnorableAutomationSyncFailure(job) && (job.status !== 'done' || job.processed !== job.total || job.failed || job.failedItems || job.partial || job.conflicts)) {
    throw new Error('会话同步未成功完成 已停止自动切换 同步任务 ' + job.id + ' 状态 ' + job.status);
  }
}

function recordAccountSyncResult(job) {
  if (!job || !job.targetUid) return;
  try {
    assertAutoCopySucceeded(job);
    accountSyncFailures.delete(job.targetUid);
  } catch (_) {
    // UI history expires after 30 minutes. Keep a compact failure barrier until
    // a subsequent successful synchronization proves this account is ready.
    accountSyncFailures.set(job.targetUid, {
      at: Date.now(),
      id: job.id, status: job.status, total: job.total, processed: job.processed,
      failed: job.failed, failedItems: job.failedItems, partial: job.partial, conflicts: job.conflicts,
    });
  }
}

// ---- 自动化会话保留（#60）----
// 自动化任务的 session.create 每跑一次就新建一个会话，按小时轮询时会在会话页
// 堆出成百条「任务名 + 一行提示词」。面板可以设置只保留最近 0-5 次：运行结束
// 后把更早的自动化会话软删（deleted_at），行与正文都留在本机，可从回收站恢复。
function automationSessionRetentionSettings() {
  try {
    return automationSessionRetention.readSettings(DATA_DIR);
  } catch (_) {
    return automationSessionRetention.normalizeSettings(null);
  }
}

// 计算一轮自动化保留清理要软删的会话：目标任务行 + 其 lineage 里仍然活着的
// 同源副本。预览与实际清理共用此规划，避免「写的排除是全 lineage，但只软删
// 目标行」导致核对把其它账号活副本误判为用户恢复。
async function planAutomationSoftDelete(ids) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id == null ? '' : id).trim()))]
    .filter(id => isValidSessionId(id));
  if (!wanted.length) return { wanted: [], missing: [], verified: [], extra: [], targetIds: [] };
  const rows = await sqliteQuery(
    'SELECT id, user_id, title, custom_title, updated_at, deleted_at FROM sessions WHERE deleted_at IS NULL AND id IN (' + sqlPlaceholders(wanted) + ');',
    wanted
  );
  const foundIds = new Set(rows.map(row => String(row.id || '')));
  // 记录里有、库里已经没有的 id 属于「用户自己删过了」，调用方可以据此摘掉记录。
  const missing = wanted.filter(id => !foundIds.has(id));
  const verified = [];
  for (const row of rows) {
    try { assertSessionAccountIdentity(row.user_id); }
    catch (error) {
      log('[automation-retention] 跳过归属不明的会话 ' + String(row.id || '') + ' ' + error.message);
      continue;
    }
    verified.push(row);
  }
  const targetIds = verified.map(row => String(row.id || '')).filter(Boolean);
  const extra = [];
  if (targetIds.length) {
    const members = collectLineageMembersForDelete(DATA_DIR, targetIds) || [];
    const targetSet = new Set(targetIds);
    const extraIds = [...new Set(members.map(member => String(member && member.id || '')).filter(id => isValidSessionId(id) && !targetSet.has(id)))];
    if (extraIds.length) {
      const extraRows = await sqliteQuery(
        'SELECT id, user_id, title, custom_title, updated_at, deleted_at FROM sessions WHERE deleted_at IS NULL AND id IN (' + sqlPlaceholders(extraIds) + ');',
        extraIds
      );
      const seen = new Set(targetIds);
      for (const row of extraRows) {
        const id = String(row.id || '');
        if (!id || seen.has(id)) continue;
        try { assertSessionAccountIdentity(row.user_id); }
        catch (error) {
          log('[automation-retention] 跳过归属不明的同源会话 ' + id + ' ' + error.message);
          continue;
        }
        seen.add(id);
        extra.push(row);
      }
    }
  }
  return { wanted, missing, verified, extra, targetIds: targetIds.concat(extra.map(row => String(row.id || '')).filter(Boolean)) };
}

// 软删自动化会话：不硬删行、不删消息文件，只写 deleted_at 并登记「已删除」排除，
// 避免下一次切号按 lineage 把这份会话从其它账号复制回来。调用方必须已持有
// 切号互斥（assertAccountSwitchIdle），否则会与正在进行的复制互相踩踏。
async function softDeleteAutomationSessions(ids, reason) {
  const plan = await planAutomationSoftDelete(ids);
  const { missing } = plan;
  const verified = plan.verified.concat(plan.extra);
  const targetIds = plan.targetIds;
  if (!targetIds.length) return { deleted: 0, ids: [], missing };
  // CodeDaddy 的会话视图虽然保留 deleted_at 字段映射，但宿主客户端没有
  // WorkBuddy 式回收站和删除排除账本，软删不会形成可恢复的中间态：保留策略
  // 只能直接删除，复用面板删除的同一条路径，保证文件、行与同步记录一起清干净。
  // 这种情况不登记 7 天账本（没有「待永久删除」的中间态）。
  if (PROFILE.capabilities.automationRecycleBin === false) {
    const hard = await deleteSessionCopies(targetIds, verified, { recordDeletion: true, excludeLineageMembers: true });
    targetIds.forEach((id) => {
      try { invalidateSessionSize(id); } catch (_) {}
      try { SESSION_SEARCH.removeSession(id); } catch (_) {}
    });
    log('[automation-retention] 已删除 ' + targetIds.length + ' 个会话 ' + reason + ' 该产品无回收站');
    return { deleted: Number(hard && hard.deleted) || targetIds.length, ids: targetIds, missing, hard: true };
  }
  try {
    recordSessionDeletion(DATA_DIR, verified, { preserveMembers: true, excludeLineageMembers: true });
  } catch (error) {
    // 排除没写上时仍然删除：宁可下次同步可能复制回来，也不能把会话留在页面上。
    log('[automation-retention] 写入删除排除失败: ' + error.message);
  }
  const stamp = Date.now();
  const updateResult = await sqliteRun(
    'UPDATE sessions SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL AND id IN (' + sqlPlaceholders(targetIds) + ');',
    [stamp, stamp, ...targetIds]
  );
  targetIds.forEach((id) => {
    try { invalidateSessionSize(id); } catch (_) {}
    try { SESSION_SEARCH.removeSession(id); } catch (_) {}
  });
  // 以真实影响行数为准：查询到 UPDATE 之间可能有别的清理路径先删掉了同一行。
  const changed = updateResult && updateResult.changes != null ? Number(updateResult.changes) : targetIds.length;
  const deleted = Number.isFinite(changed) ? changed : targetIds.length;
  log('[automation-retention] 已清理 ' + deleted + ' 个会话 ' + reason);
  return { deleted, ids: targetIds, missing };
}

// 保留档位设置的清理预览：按拟用档位 dry-run，与真正清理共用 planAllPrune +
// planAutomationSoftDelete 的筛选/同源展开逻辑，不写设置也不删任何会话。
async function buildAutomationRetentionPreview(settings) {
  if (!settings || settings.enabled !== true) return { items: [], total: 0, hasMore: false, listTruncated: false };
  const tracking = automationSessionRetention.readTracking(DATA_DIR);
  const plans = automationSessionRetention.planAllPrune(tracking, settings.keep);
  const dropIds = [...new Set((Array.isArray(plans) ? plans : [])
    .flatMap(plan => (Array.isArray(plan && plan.drop) ? plan.drop : []))
    .map(id => String(id == null ? '' : id).trim())
    .filter(id => isValidSessionId(id)))];
  if (!dropIds.length) return { items: [], total: 0, hasMore: false, listTruncated: false };
  const plan = await planAutomationSoftDelete(dropIds);
  const targetSet = new Set(plan.verified.map(row => String(row.id || '')));
  const allRows = plan.verified.concat(plan.extra);
  const items = allRows.map(row => ({
    id: String(row.id || ''),
    userId: String(row.user_id || ''),
    title: String(row.title || ''),
    customTitle: String(row.custom_title || ''),
    updatedAt: Number(row.updated_at) || null,
    deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
    cascade: !targetSet.has(String(row.id || '')),
  }));
  const total = items.length;
  return { items: items.slice(0, 100), total, hasMore: total > 100, listTruncated: total > 100 };
}

// 清理动作与切号/会话复制互斥。拿不到就跳过本次（不排队），下次运行再清。
async function withSessionSwitchGate(run) {
  let release = null;
  try {
    release = await assertAccountSwitchIdle();
  } catch (error) {
    log('[automation-retention] 本次跳过清理 ' + error.message);
    return null;
  }
  try { return await run(); } finally { if (release) release(); }
}

// 单个任务按档位收敛：保留最近 keep 次，更早的软删。
async function pruneAutomationSessionsForTask(taskId, reason) {
  const settings = automationSessionRetentionSettings();
  if (!settings.enabled) return { deleted: 0, ids: [] };
  const key = String(taskId == null ? '' : taskId).trim();
  if (!key) return { deleted: 0, ids: [] };
  const tracking = automationSessionRetention.readTracking(DATA_DIR);
  const plan = automationSessionRetention.planPrune(tracking.sessions[key] || [], settings.keep);
  if (!plan.drop.length) return { deleted: 0, ids: [] };
  const result = await withSessionSwitchGate(() => softDeleteAutomationSessions(plan.drop, reason));
  if (!result) return { deleted: 0, ids: [] };
  const forget = result.ids.concat(result.missing || []);
  if (forget.length) {
    try { automationSessionRetention.forgetSessions(DATA_DIR, key, forget); }
    catch (error) { log('[automation-retention] 更新保留记录失败: ' + error.message); }
  }
  // 软删的会话进入回收站账本，满 7 天后永久删除；否则它们会一直占着本机空间。
  // CodeDaddy 走的是直接删除，没有中间态，不登记账本。
  if (result.ids.length && !result.hard) {
    try { automationSessionRetention.recordPruned(DATA_DIR, result.ids, Date.now()); }
    catch (error) { log('[automation-retention] 登记回收站账本失败: ' + error.message); }
  }
  return result;
}

// 设置变更时把所有任务一次性收敛：用户刚把档位调小，不用等任务再跑一次。
async function pruneAllAutomationSessions(reason) {
  const settings = automationSessionRetentionSettings();
  if (!settings.enabled) return { deleted: 0, ids: [] };
  const tracking = automationSessionRetention.readTracking(DATA_DIR);
  const plans = automationSessionRetention.planAllPrune(tracking, settings.keep);
  if (!plans.length) return { deleted: 0, ids: [] };
  const all = { deleted: 0, ids: [] };
  let busySkipped = false;
  for (const plan of plans) {
    const result = await withSessionSwitchGate(() => softDeleteAutomationSessions(plan.drop, reason));
    if (!result) { busySkipped = true; continue; }
    const forget = result.ids.concat(result.missing || []);
    if (!forget.length) continue;
    all.deleted += result.deleted;
    all.ids.push(...result.ids);
    if (result.hard) all.hard = true;
    try { automationSessionRetention.forgetSessions(DATA_DIR, plan.taskId, forget); }
    catch (error) { log('[automation-retention] 更新保留记录失败: ' + error.message); }
  }
  // 记进回收站账本：7 天后由 purgeRetiredAutomationSessions 永久删除，
  // 否则「每小时一条会话」的任务会让已删除会话和消息文件一直累积。
  // CodeDaddy 直接删除、没有回收站，不登记账本。
  if (all.ids.length && !all.hard) {
    try { automationSessionRetention.recordPruned(DATA_DIR, all.ids, Date.now()); }
    catch (error) { log('[automation-retention] 登记回收站账本失败: ' + error.message); }
  }
  if (busySkipped) all.skipped = 'busy';
  return all;
}

// 回收站到期永久删除：软删只把会话移进回收站，行与消息文件仍占本机空间。
// 自动化清理的量级大（每小时一次的任务一天就是几十条），所以留 7 天后硬删。
// 删除范围包含同源成员，并复用永久清理的元数据收敛，避免留下失效同步记录。
async function purgeRetiredAutomationSessions(reason) {
  // 该产品的会话没有回收站，保留策略执行时已经直接删掉，不存在待清理的行。
  if (PROFILE.capabilities.automationRecycleBin === false) return { purged: 0 };
  let tracking;
  try { tracking = automationSessionRetention.readTracking(DATA_DIR); }
  catch (error) {
    log('[automation-retention] 读取回收站账本失败: ' + error.message);
    return { purged: 0 };
  }
  const plan = automationSessionRetention.planRetiredPurge(tracking, Date.now());
  if (!plan.length) return { purged: 0 };
  const result = await withSessionSwitchGate(() => purgeSoftDeletedSessions(plan, reason));
  return result || { purged: 0 };
}

async function purgeSoftDeletedSessions(ids, reason) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(id => String(id == null ? '' : id).trim()))]
    .filter(id => isValidSessionId(id));
  if (!wanted.length) return { purged: 0, filesRemoved: 0, skipped: 0, failed: 0 };
  const rows = await sqliteQuery(
    'SELECT id, user_id FROM sessions WHERE deleted_at IS NOT NULL AND id IN (' + sqlPlaceholders(wanted) + ');',
    wanted
  );
  // 库里已经没有的账本条目直接摘掉，避免每轮重复计算。
  const foundIds = new Set(rows.map(row => String(row.id || '')));
  const missing = wanted.filter(id => !foundIds.has(id));
  const verified = [];
  const skippedIds = [];
  for (const row of rows) {
    const rowId = String(row.id || '');
    const rowUid = String(row.user_id || '').trim();
    if (!rowUid) { skippedIds.push(rowId); continue; }
    try { assertSessionAccountIdentity(rowUid); }
    catch (error) {
      log('[automation-retention] 跳过归属不明的回收站会话 ' + rowId + ' ' + error.message);
      skippedIds.push(rowId);
      continue;
    }
    verified.push(row);
  }
  const targetIds = verified.map(row => String(row.id || '')).filter(Boolean);
  const forgetIds = [...new Set(missing.concat(skippedIds))];
  if (!targetIds.length) {
    if (forgetIds.length) {
      try { automationSessionRetention.forgetRetired(DATA_DIR, forgetIds); } catch (_) {}
    }
    return { purged: 0, filesRemoved: 0, skipped: skippedIds.length, failed: 0 };
  }
  // 只硬删「已软删」的目标行及其已软删同源成员；其它账号的活副本必须保留。
  const targetSet = new Set(targetIds);
  const members = collectLineageMembersForDelete(DATA_DIR, targetIds) || [];
  const memberIds = [...new Set(members.map(member => String(member && member.id || '')).filter(id => isValidSessionId(id)))];
  const softMemberRows = memberIds.length
    ? await sqliteQuery(
      'SELECT id, user_id FROM sessions WHERE deleted_at IS NOT NULL AND id IN (' + sqlPlaceholders(memberIds) + ');',
      memberIds
    )
    : [];
  const purgeIds = [...targetIds];
  for (const row of softMemberRows) {
    const id = String(row.id || '');
    if (!id || targetSet.has(id) || !isValidSessionId(id)) continue;
    const memberUid = String(row.user_id || '').trim();
    if (!memberUid) continue;
    try { assertSessionAccountIdentity(memberUid); } catch (_) { continue; }
    if (!purgeIds.includes(id)) purgeIds.push(id);
  }
  let filesRemoved = 0;
  const removedIds = [];
  const failedIds = [];
  for (const id of purgeIds) {
    try {
      const removed = codeBuddyFiles ? codeBuddyFiles.remove(id) : deleteSessionFiles(PROFILE.dataRoot, id);
      filesRemoved += Number(removed) || 0;
      removedIds.push(id);
    } catch (error) {
      // 文件没删掉就不删数据库行：保留账本与软删记录，下轮重试，不能留下空壳。
      failedIds.push(id);
      log('[automation-retention] 删除消息文件 ' + id + ' 失败: ' + error.message);
    }
  }
  if (removedIds.length) {
    await sqliteRun('DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(removedIds) + ');', removedIds);
    removedIds.forEach((id) => {
      try { invalidateSessionSize(id); } catch (_) {}
      try { SESSION_SEARCH.removeSession(id); } catch (_) {}
    });
    try {
      const remaining = await sqliteQuery('SELECT id FROM sessions;');
      const existingIds = new Set(remaining.map((row) => String(row && row.id || '').trim()).filter(Boolean));
      pruneAutoCopyStaleEntries(DATA_DIR, existingIds);
    } catch (error) {
      log('[automation-retention] 清理失效同步记录失败: ' + error.message);
    }
  }
  // 已摘掉（库里不存在/归属不明）与真正删掉的成功条目都从账本移除；文件失败行保留。
  const doneIds = [...new Set(forgetIds.concat(removedIds))];
  if (doneIds.length) {
    try { automationSessionRetention.forgetRetired(DATA_DIR, doneIds); }
    catch (error) { log('[automation-retention] 更新回收站账本失败: ' + error.message); }
  }
  const purged = removedIds.filter(id => targetSet.has(id)).length;
  log('[automation-retention] 回收站到期永久删除 ' + purged + ' 个自动化会话'
    + ' 同源 ' + Math.max(0, removedIds.length - purged) + ' 文件 ' + filesRemoved + ' 项'
    + ' skipped=' + skippedIds.length + ' failed=' + failedIds.length + ' ' + reason);
  return { purged, filesRemoved, skipped: skippedIds.length, failed: failedIds.length };
}

// 空壳会话：没有标题、去掉 session-meta 行后没有任何实际对话消息（或无转录文件）。
// 只对 SQL 筛出的候选逐个读取转录，读到第一行实际消息立即停止；读不出来按非空壳保留。
async function transcriptFileState(file) {
  try {
    const info = await fs.promises.lstat(file);
    if (info.isSymbolicLink() || !info.isFile()) return 'unreadable';
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  let stream;
  let reader;
  try {
    stream = fs.createReadStream(file, { encoding: 'utf8' });
    reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line.trim()) continue;
      let parsed = null;
      try { parsed = JSON.parse(line); } catch (_) { parsed = null; }
      if (parsed && typeof parsed === 'object' && parsed.type === 'session-meta') continue;
      return 'content';
    }
    return 'empty';
  } catch (_) {
    return 'unreadable';
  } finally {
    try { if (reader) reader.close(); } catch (_) {}
    try { if (stream) stream.destroy(); } catch (_) {}
  }
}

async function sessionTranscriptState(id, transcriptIndex) {
  const files = transcriptIndex && typeof transcriptIndex.get === 'function'
    ? (transcriptIndex.get(id) || []).slice()
    : [];
  if (codeBuddyFiles && !files.length) {
    let located;
    try { located = codeBuddyFiles.locateSessionRecordFiles(id); }
    catch (error) {
      if (error && error.code === 'ENOENT') return 'empty';
      return 'unreadable';
    }
    const locatedFiles = located && Array.isArray(located.files) ? located.files : [];
    const legacyMessages = locatedFiles.filter(item => item && item.role === 'legacy-message');
    const locatedTranscripts = (located && Array.isArray(located.transcripts) ? located.transcripts : [])
      .map(item => item && item.source).filter(Boolean);
    files.push(...locatedTranscripts);
    if (!files.length) {
      // 旧版 CodeDaddy 的 index.json 只是消息索引，实际消息在 messages/*.json。
      if (legacyMessages.length) {
        files.push(...legacyMessages.map(item => item && item.source).filter(Boolean));
      } else {
        // 会话未登记到旧版工作区时无法确认旧树里有没有正文，按读不出处理。
        if (located && located.registered === false) return 'unreadable';
        const legacyIndex = locatedFiles.find(item => item && item.role === 'legacy-index');
        if (legacyIndex && legacyIndex.source) {
          let raw;
          try { raw = await fs.promises.readFile(legacyIndex.source, 'utf8'); }
          catch (_) { return 'unreadable'; }
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_) { return 'unreadable'; }
          if (!parsed || typeof parsed !== 'object') return 'unreadable';
          // 索引里列了消息但消息文件都不在，无法确认是否空壳，宁可留着。
          if (Array.isArray(parsed.messages) && parsed.messages.length) return 'unreadable';
        }
        return 'empty';
      }
    }
  }
  if (!files.length) return 'empty';
  for (const file of files) {
    const state = await transcriptFileState(file);
    if (state === 'unreadable') return 'unreadable';
    if (state === 'content') return 'content';
  }
  return 'empty';
}

async function findShellSessionIds(rows) {
  if (!rows.length) return [];
  let transcriptIndex;
  try {
    transcriptIndex = await buildTranscriptFileIndex(PROFILE.dataRoot);
  } catch (error) {
    log('[sessions-cleanup-empty] 读取会话转录索引失败: ' + error.message);
    return [];
  }
  const partial = !!(transcriptIndex && transcriptIndex.partial === true);
  const now = Date.now();
  const shells = [];
  for (const row of rows) {
    const id = String(row.id || '');
    if (!id) continue;
    let state;
    try { state = await sessionTranscriptState(id, transcriptIndex); }
    catch (_) { state = 'unreadable'; }
    if (state === 'empty' && partial && !(transcriptIndex && transcriptIndex.has(id))) state = 'unreadable';
    if (automationSessionRetention.isEmptyShellSession(row, state, now)) shells.push(id);
  }
  return shells;
}

// 按任务 id + 触发槽位去重独立应用的能力边界跳过记录：同一分钟槽位不重复生成。
const standaloneSkippedSlots = new Map();
const standaloneBlockLog = new Map();
function standaloneScheduleSlot(task, now = Date.now()) {
  const schedule = task && task.schedule || {};
  const date = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const minute = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  return (schedule.type === 'interval' ? 'interval' : String(schedule.type || 'manual')) + ':' + minute;
}
function noteStandaloneBlockedRun(task, ops) {
  const id = String(task && task.id || '');
  const key = id + '|' + ops.join(',');
  if (standaloneBlockLog.get(id) === key) return;
  standaloneBlockLog.delete(id);
  standaloneBlockLog.set(id, key);
  log(`[automation] 独立应用跳过任务 ${id} 阻断操作 ${ops.join(' ')}`);
}
// 逐账号失败原因脱敏：只保留可读短句，不写凭据、token 或整段响应体。
function sanitizeAutomationRunReason(value) {
  return String(value == null ? '' : value)
    .replace(/\r?\n/g, ' ')
    .replace(/bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer 已隐藏')
    .replace(/(authorization|cookie|token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1 已隐藏')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '凭据已隐藏')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}
// 把已有 run.logs 与 run.progress 归集成逐账号结果：四类结果 + 云端会话 ID，不新建数据源。
function automationResultCategory(text) {
  const value = String(text || '');
  // 冷却期主动跳过本次检查：文案里的「上次失败」只说明跳过原因，不算本次失败。
  if (/跳过本次检查/.test(value)) return 'skipped';
  // 登录态与凭据过期即使被任务 logic.catch 吃掉、文案里没有「失败」二字，也必须归为失败。
  if (/登录身份过期|身份过期|凭据过期|登录已过期|未登录|请重新登录|登录状态失效|token\s*失效|HTTP\s*40[13]\b|失败|错误|error/i.test(value)) return 'failed';
  if (/尚未领养 Buddy|跳过|暂不派出|已用完|暂无/.test(value)) return 'skipped';
  if (/旅行中|正在旅行|派出|旅行状态|traveling|travelling/i.test(value)) return 'traveling';
  if (/领取成功|已选择|成功/.test(value)) return 'success';
  return '';
}
function buildAutomationRunSummary(run) {
  const summary = { success: [], traveling: [], skipped: [], failed: [], conversationIds: [] };
  if (!run || typeof run !== 'object') return summary;
  const seenConv = new Set();
  const byAccount = new Map();
  const genericFailure = /部分账号 Buddy 操作失败 请查看运行记录|任务已停止/;
  const priority = { failed: 3, traveling: 2, skipped: 1, success: 0 };
  const pushResult = (category, account, text) => {
    const acc = String(account || '').trim().slice(0, 80);
    const value = sanitizeAutomationRunReason(text);
    const prev = byAccount.get(acc);
    if (!acc || !value) return;
    // 失败不能被同账号后续的跳过或成功日志覆盖；同级保留更靠后的结果文本。
    if (prev && (priority[prev.category] || 0) > (priority[category] || 0)) return;
    byAccount.set(acc, { category, text: value });
  };
  for (const entry of Array.isArray(run.logs) ? run.logs : []) {
    const line = String(entry && entry.message || '');
    const conv = /^\[routine-send\] 账号 (\S+) 已发送 会话=(\S+)/.exec(line);
    if (conv) {
      const account = conv[1];
      const id = conv[2];
      const key = account + '|' + id;
      if (!seenConv.has(key)) { seenConv.add(key); summary.conversationIds.push({ account, id }); }
      if (!byAccount.has(account)) pushResult('success', account, '云端会话已创建');
      continue;
    }
    const result = /^任务日志:\s*账号\s+(\S+)\s+(.+)$/.exec(line);
    if (!result) continue;
    const category = automationResultCategory(result[2]);
    if (category) pushResult(category, result[1], result[2]);
  }
  const progress = run.progress && typeof run.progress === 'object' ? run.progress : null;
  for (const item of Array.isArray(progress && progress.failures) ? progress.failures : []) {
    const reason = sanitizeAutomationRunReason(item && item.reason);
    if (!reason || genericFailure.test(reason)) continue;
    const account = String(item && item.account || '').trim().slice(0, 80) || '未知账号';
    pushResult('failed', account, reason);
  }
  for (const item of Array.isArray(progress && progress.skips) ? progress.skips : []) {
    const account = String(item && item.account || '').trim().slice(0, 80);
    if (account && !byAccount.has(account)) pushResult('skipped', account, item && item.reason || '账号未满足条件 跳过');
  }
  for (const [account, item] of byAccount) {
    if (!account || genericFailure.test(item.text)) continue;
    if (item.category === 'failed') summary.failed.push({ account, reason: item.text });
    else if (item.category === 'skipped') summary.skipped.push({ account, reason: item.text });
    else if (item.category === 'traveling') summary.traveling.push({ account, text: item.text });
    else summary.success.push({ account, text: item.text });
  }
  return summary;
}
function startAutomationRun(task, event = null) {
  // 独立应用没有宿主页面：不依赖宿主页面的任务照常执行；阻断任务到点生成明确的
  // skipped 记录（不计入失败次数与失败统计），并写明具体阻断 op。
  const blockingOps = typeof blockingOpsForStandalone === 'function' ? blockingOpsForStandalone(task) : (taskRunsWithoutHostPage(task) ? [] : ['dom.*']);
  const standaloneSafe = STANDALONE_WINDOW && blockingOps.length === 0;
  if (STANDALONE_WINDOW && blockingOps.length) {
    const slot = standaloneScheduleSlot(task);
    const dedupeKey = String(task && task.id || '') + '|' + blockingOps.join(',') + '|' + slot;
    if (standaloneSkippedSlots.has(dedupeKey)) return null;
    if (standaloneSkippedSlots.size > 200) {
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      for (const [key, at] of standaloneSkippedSlots) if (at < cutoff) standaloneSkippedSlots.delete(key);
    }
    standaloneSkippedSlots.set(dedupeKey, Date.now());
    const id = 'run_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
    const reason = '独立应用暂不支持 ' + blockingOps.join(' ');
    const run = {
      id, taskId: task && task.id, status: 'skipped', phase: 'skipped', startedAt: Date.now(), finishedAt: Date.now(),
      error: reason, failureStage: '', failureReason: '', blockingOps, standaloneSafe: false,
      logs: [], result: null,
      summary: { success: [], traveling: [], skipped: [{ account: '', reason }], failed: [], conversationIds: [] },
      progress: {
        current: 0, total: 0, account: '', label: reason, updatedAt: Date.now(),
        success: 0, skipped: 1, failed: 0, failures: [],
        skips: [{ account: '', op: blockingOps.join(' '), reason }],
      },
    };
    automationRuns.set(id, run);
    noteStandaloneBlockedRun(task, blockingOps);
    return run;
  }
  standaloneBlockLog.delete(String(task && task.id || ''));
  if (automationRuns.size > 200) {
    for (const [key, value] of automationRuns) {
      if (value.status !== 'running') automationRuns.delete(key);
      if (automationRuns.size <= 160) break;
    }
  }
  const id = 'run_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
  const run = { id, taskId: task.id, status: 'running', phase: 'executing', startedAt: Date.now(), finishedAt: 0, error: '', failureStage: '', failureReason: '', progress: null, logs: [], result: null, standaloneSafe, summary: null };
  const isCancelled = () => run.stopRequested === true || run.status === 'cancelled' || run.superseded === true;
  log('[automation] start ' + JSON.stringify({ runId: id, taskId: task.id, source: event && event.source || '' }));
  // 账号粒度结果直接写进 run.progress，与手动运行共用同一进度数据源；skipped 不污染失败统计。
  const accountStats = { success: 0, skipped: 0, failed: 0, failures: [], skips: [] };
  let activeAccount = '';
  let activeIndex = 0;
  let activeError = '';
  let activeErrorOp = '';
  let activeSkip = null;
  let activeCompleted = 0;
  const syncProgressStats = () => {
    if (!run.progress) run.progress = { current: 0, total: 0, account: '', label: '', updatedAt: Date.now() };
    run.progress.success = accountStats.success;
    run.progress.skipped = accountStats.skipped;
    run.progress.failed = accountStats.failed;
    run.progress.failures = accountStats.failures.slice();
    run.progress.skips = accountStats.skips.slice();
    run.progress.updatedAt = Date.now();
    run.summary = buildAutomationRunSummary(run);
  };
  const finishActiveAccount = () => {
    if (!activeAccount) return;
    if (activeError) {
      accountStats.failed++;
      if (accountStats.failures.length < 30) accountStats.failures.push({ account: activeAccount, op: activeErrorOp || 'account.forEach', reason: sanitizeAutomationRunReason(activeError) });
    } else if (activeSkip) {
      accountStats.skipped++;
      if (accountStats.skips.length < 30) accountStats.skips.push({ account: activeAccount, op: activeSkip.op, reason: sanitizeAutomationRunReason(activeSkip.reason) });
    } else if (activeCompleted > 0) {
      accountStats.success++;
    }
    activeAccount = ''; activeIndex = 0; activeError = ''; activeErrorOp = ''; activeSkip = null; activeCompleted = 0;
    syncProgressStats();
  };
  const noteAccountLog = (message) => {
    const line = String(message || '');
    const stepError = /^step:error:\d+:([^:]+):(.*)$/.exec(line);
    if (stepError) {
      if (!activeError) { activeError = stepError[2]; activeErrorOp = stepError[1]; }
      return;
    }
    if (/^step:complete:/.test(line)) { activeCompleted++; return; }
    if (/^account:skip:\S+/.test(line)) {
      if (!activeSkip) activeSkip = { op: 'account.forEach', reason: '账号未满足条件 未执行该账号' };
      return;
    }
    if (/^account:checkin:skipped$/.test(line)) {
      if (!activeSkip) activeSkip = { op: 'account.checkin', reason: '当天已确认签到 跳过请求' };
      return;
    }
    if (/^account:checkin:failed$/.test(line)) {
      if (!activeError) { activeError = '账号签到失败'; activeErrorOp = 'account.checkin'; }
    }
  };
  const appendRunLog = (message) => {
    run.logs.push({ at: Date.now(), message: String(message || '').slice(0, 300) });
    noteAccountLog(message);
    // 单次运行最多保留 500 条日志，避免长任务内存和 /api/automations 响应无限增长。
    if (run.logs.length > 500) run.logs.splice(0, run.logs.length - 500);
  };
  automationRuns.set(id, run);
  const scopedState = createTaskState(task.id, readAutomationState, writeAutomationState);
  const runScopedState = scopedState.get, setRunState = scopedState.set;
  const publicAccounts = () => listAccounts(DATA_DIR).map(a => ({uid:a.uid,nickname:a.nickname,isPrimary:primaryAccountStore.get()===a.uid}));
  const publicCurrent = () => { const a = currentAccount(); return a ? {uid:a.uid,nickname:a.nickname,isPrimary:primaryAccountStore.get()===a.uid} : null; };
  let lastProgressKey = '';
  let runToastSeq = 0;
  const updateRunProgress = (progress) => {
    const next = {
      current: Math.max(0, Number(progress && progress.current) || 0),
      total: Math.max(0, Number(progress && progress.total) || 0),
      account: String(progress && progress.account || '').trim().slice(0, 80),
      label: String(progress && progress.label || '').trim().slice(0, 120),
      updatedAt: Date.now(),
    };
    if (next.current > 0 && (activeIndex !== next.current || activeAccount !== next.account)) {
      finishActiveAccount();
      activeIndex = next.current;
      activeAccount = next.account || ('账号 ' + next.current);
    }
    const key = [next.current, next.total, next.account, next.label].join('|');
    if (key === lastProgressKey) { syncProgressStats(); return; }
    lastProgressKey = key;
    run.progress = next;
    syncProgressStats();
  };
  const runDeps = {
    runId: id,
    primaryAccount: async () => publicAccounts().find(a => a.isPrimary) || null,
    event,
    onProgress: updateRunProgress,
    orderCheckinAccounts: (accounts) => accountCreditCache.order(accounts),
    listAccounts: async () => publicAccounts(),
    currentAccount: publicCurrent,
    accountCheckin: async (account) => {
      if (!account || !account.uid) throw new Error('没有可用账号');
      const result = await claimDailyForUid(account.uid);
      appendRunLog('account:checkin:' + (result.skipped ? 'skipped' : result.ok ? 'success' : 'failed'));
      notifyAccountsUpdated();
      return result;
    },
    httpRequest: automationHttpRequest,
    accountStatus: (account, fields) => automationAccountStatus(account, fields),
    sessionCloudCreate: (account, detail) => routineCloudSend(account, detail, { taskId: task.id, runId: id, isCancelled }),
    getState: runScopedState,
    setState: setRunState,
    isCancelled,
    notifyToast: async (level, message, detail) => {
      const options = normalizeToastOptions({ ...(detail && typeof detail === 'object' ? detail : {}), level });
      const toastId = options.id || 'notice-' + id + '-' + (++runToastSeq);
      // 只记级别与 id，绝不把插值后的 message 写进 run.logs（防凭据泄漏）。
      appendRunLog('notify:toast:' + options.level);
      pushToastEvent({
        action: 'show', id: toastId, level: options.level,
        duration: options.duration, message: String(message == null ? '' : message).slice(0, 2000),
      });
      return { ok: true, id: toastId };
    },
    dismissToast: async (toastId) => {
      const options = normalizeToastOptions({ id: toastId }, true);
      appendRunLog('notify:dismiss:' + options.id);
      pushToastEvent({ action: 'dismiss', id: options.id });
      return { ok: true, id: options.id };
    },
    log: appendRunLog,
  };
  run.completion = executeTask(task, { ...runDeps, profileId: PROFILE.id })
    .then(async (result) => {
      finishActiveAccount();
      if (isCancelled()) throw new Error('任务已停止');
      if (run.status === 'running') { run.status = 'success'; run.result = result; run.finishedAt = Date.now(); }
      log('[automation] finish ' + JSON.stringify({ runId: id, status: run.status, error: run.error }));
    })
    .catch(async (error) => {
      finishActiveAccount();
      run.status = isCancelled() ? 'cancelled' : 'failed';
      run.error = String(error && error.message || error);
      if (run.status === 'failed') {
        run.failureStage = automationFailure.failureStageOf(error, 'execute_task');
        run.failureReason = automationFailure.readableFailureReason(error, { stage: run.failureStage });
      } else {
        run.failureStage = '';
        run.failureReason = '';
      }
      run.finishedAt = Date.now();
      appendRunLog(run.error);
      log('[automation] finish ' + JSON.stringify({ runId: id, status: run.status, error: run.error, stage: run.failureStage }));
    })
    .finally(async () => {
      run.summary = buildAutomationRunSummary(run);
      // Include cached/skipped results and refresh once after the whole run so an
      // earlier account snapshot cannot leave the open panel with stale badges.
      if (task.id === 'daily-account-checkin') notifyAccountsUpdated();
      // 云端发送只用于保活跃度：运行结束（无论成功失败）删除本次新建的云端会话，
      // 失败保留账本条目，可在会话页云端会话分区手动删除。
      try {
        if (typeof cleanupRoutineCloudSessionsForRun === 'function') {
          const cloudCleanup = await cleanupRoutineCloudSessionsForRun(id);
          if (cloudCleanup.cleaned) appendRunLog('session:cloud-cleaned:' + cloudCleanup.cleaned);
          if (cloudCleanup.failed) appendRunLog('session:cloud-cleanup-failed:' + cloudCleanup.failed);
        }
      } catch (error) {
        log('[routine-send] 运行结束清理云端会话失败: ' + error.message);
      }
      // 运行结束时才收敛：任务刚创建会话时还要用 session.wait 等回复，边跑边删
      // 会把正在用的会话删掉。先把本次结果回写到保留记录（失败/停止的会话受保护），
      // 再按档位清理；档位为 0 时只清成功且非最近一次的旧会话。
      try {
        try {
          automationSessionRetention.markRunResult(DATA_DIR, { taskId: task.id, runId: id, status: run.status });
        } catch (error) {
          log('[automation-retention] 更新运行结果失败: ' + error.message);
        }
        const retention = await pruneAutomationSessionsForTask(task.id, '任务结束');
        if (retention.deleted) {
          appendRunLog('session:retention-pruned:' + retention.deleted);
          await refreshWorkBuddySessionList(String((currentAccount() || {}).uid || '').trim(), 'automation-retention').catch(() => {});
        }
      } catch (error) {
        log('[automation-retention] 运行结束清理失败: ' + error.message);
      }
    });
  return run;
}

function todayStr(d) {
  d = d || new Date();
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}

function loadCheckinCache() {
  try {
    return JSON.parse(fs.readFileSync(CHECKIN_CACHE_FILE, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}
function saveCheckinCache(cache) {
  try {
    fs.writeFileSync(CHECKIN_CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch (e) {
    log('[checkin] 写入缓存失败: ' + e.message);
  }
}

// 刷新结果必须加密落盘；写入失败时暂存内存，下次先重试保存，避免再次轮换丢失凭据。
const backupAuthRuntimeCache = new Map();
const accountTokenRefreshes = new Map();
let accountTokenRefreshInFlight = null;
