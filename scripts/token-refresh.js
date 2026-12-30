'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.round(number < 1e11 ? number * 1000 : number);
}

function tokenValue(auth, camel, snake) {
  const camelValue = auth && auth[camel];
  const value = camelValue !== undefined && camelValue !== null && camelValue !== ''
    ? camelValue
    : auth && auth[snake];
  return String(value || '');
}

function shouldRefreshAccessToken(auth, now = Date.now(), thresholdMs = DAY_MS) {
  const expiresAt = normalizeTimestamp(auth && (auth.expiresAt ?? auth.expires_at));
  return expiresAt === null || expiresAt <= now || expiresAt - now < thresholdMs;
}

// 服务端明确拒绝这份凭据：重试没有意义，只能重新登录。
// 官方返回形如 `12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)`。
const AUTH_REJECTED_PATTERN = /(^|\D)(401|403)(\D|$)|invalid_grant|revoked|unauthorized/i;
function isAuthRejectedError(message) {
  return AUTH_REJECTED_PATTERN.test(String(message || ''));
}

function responseMessage(payload, status) {
  if (payload && typeof payload === 'object') {
    const value = payload.message || payload.msg || payload.error;
    if (value) return String(value);
  }
  return status ? `HTTP ${status}` : '刷新请求失败';
}

/**
 * Exchange a stored refresh token for fresh credentials without mutating the input.
 * The upstream endpoint accepts the refresh token in X-Refresh-Token and returns
 * either camelCase or snake_case token fields.
 */
async function refreshAuthToken(auth, options = {}) {
  const original = auth && typeof auth === 'object' ? auth : {};
  const refreshToken = tokenValue(original, 'refreshToken', 'refresh_token');
  if (!refreshToken) return { ok: false, auth: original, error: '缺少 refresh token 无法刷新' };

  const apiHost = String(options.apiHost || '').replace(/\/$/, '');
  if (!apiHost) return { ok: false, auth: original, error: '缺少认证 API 地址 无法刷新' };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, auth: original, error: '当前运行时不支持 fetch' };

  const accessToken = tokenValue(original, 'accessToken', 'access_token');
  // 新版 WorkBuddy Code IDE（genie 5.x）的刷新接口会带 X-Domain 与
  // X-Auth-Refresh-Source：缺失时服务端可能按未知来源或错误域拒绝。
  // X-Domain 优先取登录态里的 domain，缺省按 apiHost 主机名推导。
  const explicitDomain = options.domain !== undefined && options.domain !== null
    ? String(options.domain).trim()
    : '';
  let domain = explicitDomain || tokenValue(original, 'domain', 'domain').trim();
  if (!domain) {
    try { domain = new URL(apiHost).host; } catch (_) { domain = ''; }
  }
  const refreshSource = String(options.refreshSource || options.source || 'plugin').trim() || 'plugin';
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'X-Refresh-Token': refreshToken,
    'X-Auth-Refresh-Source': refreshSource,
  };
  if (domain) headers['X-Domain'] = domain;
  if (options.userAgent) headers['user-agent'] = String(options.userAgent);
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;

  // 刷新请求必须有超时：跨进程换发锁只有 20 秒，网络挂起超过锁 TTL 后别的入口会接管锁并
  // 再发一次换发，同一 refresh token 并发请求会触发服务端复用检测。12 秒内未完成直接放弃。
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 12000;
  let abortTimer = null;
  let signal;
  try {
    if (typeof AbortController === 'function') {
      const controller = new AbortController();
      signal = controller.signal;
      abortTimer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs);
    }
  } catch (_) { signal = undefined; }

  let response;
  let payload;
  try {
    response = await fetchImpl(`${apiHost}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers,
      body: '{}',
      signal,
    });
    try {
      payload = await response.json();
    } catch (_) {
      payload = {};
    }
  } catch (error) {
    const aborted = !!(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));
    return { ok: false, auth: original, error: aborted ? '刷新请求超时' : (error && error.message ? error.message : '刷新请求失败') };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
  }

  const code = payload && typeof payload.code === 'number' ? payload.code : null;
  if (!response || response.ok !== true || (code !== null && code !== 0 && code !== 200)) {
    return { ok: false, auth: original, error: responseMessage(payload, response && response.status) };
  }
  const data = payload && payload.data && typeof payload.data === 'object' ? payload.data : {};
  const nextAccessToken = tokenValue(data, 'accessToken', 'access_token');
  if (!nextAccessToken) return { ok: false, auth: original, error: '刷新响应缺少 accessToken' };

  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const next = Object.assign({}, original, {
    accessToken: nextAccessToken,
    refreshToken: tokenValue(data, 'refreshToken', 'refresh_token') || refreshToken,
    lastRefreshTime: now,
  });
  const expiresAt = normalizeTimestamp(data.expiresAt ?? data.expires_at) ||
    (Number(data.expiresIn ?? data.expires_in) > 0 ? now + Number(data.expiresIn ?? data.expires_in) * 1000 : normalizeTimestamp(original.expiresAt ?? original.expires_at));
  const refreshExpiresAt = normalizeTimestamp(data.refreshExpiresAt ?? data.refresh_expires_at) ||
    (Number(data.refreshExpiresIn ?? data.refresh_expires_in) > 0 ? now + Number(data.refreshExpiresIn ?? data.refresh_expires_in) * 1000 : normalizeTimestamp(original.refreshExpiresAt ?? original.refresh_expires_at));
  if (expiresAt !== null) {
    next.expiresAt = expiresAt;
    next.expiresIn = Math.max(0, Math.round((expiresAt - now) / 1000));
  }
  if (refreshExpiresAt !== null) {
    next.refreshExpiresAt = refreshExpiresAt;
    next.refreshExpiresIn = Math.max(0, Math.round((refreshExpiresAt - now) / 1000));
  }
  for (const key of ['tokenType', 'domain', 'scope', 'sessionState', 'idToken']) {
    if (data[key] !== undefined) next[key] = data[key];
  }
  return { ok: true, auth: next };
}

module.exports = { DAY_MS, normalizeTimestamp, shouldRefreshAccessToken, isAuthRejectedError, refreshAuthToken };
