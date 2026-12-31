'use strict';

const crypto = require('node:crypto');
const { assertAccountRequestUrl } = require('./automation-runtime.js');

const GROWTH_ACTIVE_TIMEOUT_MS = 12000;
const GROWTH_SESSION_TIMEOUT_MS = 30000;
const DEFAULT_GROWTH_PROMPT = '你好';
const DEFAULT_GROWTH_MODEL = 'deepseek-r1';
// 官方 origin 白名单中的客户端来源，避免 scheduler 系列触发官方自动化运行逻辑。
const CLOUD_CONVERSATION_ORIGIN = 'workbuddy-app';
// 官方 ACP StopReason 枚举：正常收尾与异常/未完成的判定边界。
const ACP_SUCCESS_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests']);
// Official streak tiers and their default rewards. The redeem endpoint accepts
// exactly these tier keys, so the daemon must not forward arbitrary values.
const STREAK_TIER_DEFAULTS = [
  { tier: '7d', days: 7, credit: 0, energy: 2, cards: 1, chances: 1 },
  { tier: '14d', days: 14, credit: 50, energy: 3, cards: 1, chances: 1 },
  { tier: '28d', days: 28, credit: 150, energy: 5, cards: 1, chances: 1 },
];
const STREAK_TIER_PATTERN = /^(7d|14d|28d)$/;

function responseData(payload) {
  if (payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object') {
    return payload.data;
  }
  return payload;
}

// 401/403 是认证网关拒绝（常见响应体是 HTML 登录页），属于身份失效而不是数据坏；
// 必须先按状态码归类，否则会被后端报成「接口返回了无法解析的数据」，账号也不会
// 被标成需要重新登录（issue #89）。
function authRejectedError(response) {
  const error = new Error('登录身份过期');
  error.expired = true;
  error.status = response && response.status;
  return error;
}

async function readJsonResponse(response, label) {
  const text = await response.text();
  if (response.status === 401 || response.status === 403) throw authRejectedError(response);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (_) {
    const error = new Error(`${label}接口返回了无法解析的数据`);
    error.status = response.status;
    throw error;
  }
  if (!response.ok) {
    const message = payload && (payload.msg || payload.message || payload.error);
    const error = new Error(`${label}接口 HTTP ${response.status}${message ? `: ${message}` : ''}`);
    error.status = response.status;
    throw error;
  }
  if (payload && payload.code !== undefined && payload.code !== null && payload.code !== 0) {
    throw new Error(payload.msg || payload.message || `${label}接口 code=${payload.code}`);
  }
  return responseData(payload);
}

function requestHeaders(apiHost, accessToken, extra = {}) {
  return Object.assign({
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'x-codebuddy-request': '1',
    'x-client-platform': 'web',
    origin: apiHost,
    referer: `${apiHost}/`,
    authorization: `Bearer ${accessToken}`,
  }, extra);
}

function abortedError(cancelled) {
  const error = new Error(cancelled ? '成长会话已被取消' : '成长会话请求超时');
  error.name = 'AbortError';
  error.aborted = true;
  return error;
}

function acpHttpError(response, stage, detail) {
  const error = new Error(`ACP ${stage} HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  error.status = response.status;
  error.expired = response.status === 401 || response.status === 403;
  error.acpStage = stage;
  return error;
}

// 只从官方 ack / state_update / JSON-RPC 结果中透传真实字段，缺失时留空由调用方补 ''。
function collectAcpMeta(value, state, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 3) return state;
  if (!state.messageId) {
    for (const key of ['messageId', 'message_id', 'userMessageId']) {
      if (typeof value[key] === 'string' && value[key]) { state.messageId = value[key]; break; }
    }
  }
  const meta = value._meta;
  if (meta && typeof meta === 'object') {
    if (!state.requestId) {
      const nested = meta['codebuddy.ai'] && typeof meta['codebuddy.ai'] === 'object' ? meta['codebuddy.ai'] : null;
      const id = meta['codebuddy.ai/requestId'] || (nested && nested.requestId) || meta.requestId || meta.request_id;
      if (typeof id === 'string' && id) state.requestId = id;
    }
    if (!state.messageId && typeof meta.messageId === 'string' && meta.messageId) state.messageId = meta.messageId;
  }
  if (!state.requestId) {
    for (const key of ['requestId', 'request_id']) {
      if (typeof value[key] === 'string' && value[key]) { state.requestId = value[key]; break; }
    }
  }
  for (const key of ['result', 'params', 'update', 'data', 'notification', 'response']) {
    if (value[key] && typeof value[key] === 'object') collectAcpMeta(value[key], state, depth + 1);
  }
  return state;
}

// ACP 连接地址校验：官方 API 域沿用统一白名单；官方创建会话响应返回的 ACP 地址位于
// 官方 worker 子域（例如 https://65225-<conversationId>.workbuddy.agentos-worker.net/acp），
// 仅放行 https 且无凭据的 *.workbuddy.agentos-worker.net，其余主机一律拒绝。
function assertAcpRequestUrl(url, apiHost) {
  try {
    assertAccountRequestUrl(url, apiHost);
    return;
  } catch (error) {
    const hostname = String(url.hostname || '').toLowerCase().replace(/\.$/, '');
    const officialWorker = /^([a-z0-9-]+\.)+workbuddy\.agentos-worker\.net$/.test(hostname);
    if (url.protocol === 'https:' && !url.username && !url.password && officialWorker) return;
    throw error;
  }
}

function resolveAcpEndpoint(link, apiHost) {
  const value = String(link || '').trim().replace(/^http:\/\//, 'https://').replace(/\/+$/, '');
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch (_) {
    throw new Error('ACP 连接地址无效');
  }
  if (!/\/api\/v1\/acp$/.test(url.pathname) && !/\/acp$/.test(url.pathname)) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/v1/acp`;
  }
  const endpoint = url.toString().replace(/\/+$/, '');
  // 在持有 runtimeToken 连接之前，按官方 HTTPS 域名白名单校验最终 ACP 地址。
  assertAcpRequestUrl(new URL(endpoint), apiHost);
  return endpoint;
}

function timeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { controller, timer };
}

function tierRewardCount(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function sseEventParser(onMessage) {
  let buffer = '';
  let event = {};
  return (chunk, flush = false) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    const remainder = lines.pop() || '';
    buffer = flush ? '' : remainder;
    if (flush && remainder) lines.push(remainder);
    for (const line of lines) {
      if (!line) {
        if (event.data) {
          try { onMessage(JSON.parse(event.data)); } catch (_) {}
        }
        event = {};
        continue;
      }
      if (line.startsWith(':')) continue;
      const separator = line.indexOf(':');
      const field = separator >= 0 ? line.slice(0, separator) : line;
      const value = separator >= 0 ? line.slice(separator + 1).replace(/^ /, '') : '';
      if (field === 'data') event.data = event.data ? `${event.data}\n${value}` : value;
    }
  };
}

/**
 * 通过指定备份账号的 token 发起一次独立 cloud conversation。
 * 该流程只使用云端 conversation/ACP 凭证，不写当前 auth 文件，也不触碰 renderer。
 */
async function activateGrowthAccount(accessToken, options = {}) {
  const apiHost = String(options.apiHost || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : GROWTH_SESSION_TIMEOUT_MS;
  if (!accessToken || typeof fetchImpl !== 'function') throw new Error('成长活跃发起参数不完整');

  const prompt = typeof options.prompt === 'string' && options.prompt.trim()
    ? options.prompt.trim().slice(0, options.purpose === 'completion-report' || options.purpose === 'routine' ? 2000 : 100)
    : DEFAULT_GROWTH_PROMPT;
  const model = typeof options.model === 'string' && options.model.trim()
    ? options.model.trim()
    : DEFAULT_GROWTH_MODEL;
  const externalSignal = options.signal && typeof options.signal.addEventListener === 'function' ? options.signal : null;
  const externalAborted = () => !!(externalSignal && externalSignal.aborted);
  const signalState = timeoutSignal(timeoutMs);
  const onExternalAbort = () => signalState.controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let connectionId = '';
  let endpoint = '';
  let sseController;
  let sseTask;
  let runtimeToken = '';
  let conversationId = '';
  let sessionId = '';
  let promptFetchStarted = false;
  const acpMeta = { messageId: '', requestId: '' };
  const pending = new Map();
  let nextRpcId = 1;
  const onSignalAbort = () => { if (sseController) sseController.abort(); };
  signalState.controller.signal.addEventListener('abort', onSignalAbort, { once: true });
  const deliverRpc = (payload) => {
    collectAcpMeta(payload, acpMeta);
    const entry = pending.get(payload && payload.id);
    if (!entry) return;
    pending.delete(payload.id);
    clearTimeout(entry.timer);
    if (payload.error) {
      const error = new Error(payload.error.message || 'ACP 请求失败');
      const code = payload.error.code;
      error.expired = code === 401 || code === 403;
      error.acpStage = entry.method;
      error.rpcErrorCode = code;
      entry.reject(error);
    } else entry.resolve(payload.result);
  };

  const requestJson = async (url, init = {}) => {
    try {
      const response = await fetchImpl(url, Object.assign({ signal: signalState.controller.signal }, init));
      return await readJsonResponse(response, '会话');
    } catch (error) {
      if (error && error.name === 'AbortError') throw abortedError(externalAborted());
      throw error;
    }
  };

  const sessionCredentials = (session) => {
    const nextEndpoint = resolveAcpEndpoint(session && (session.link || session.endpoint), apiHost);
    const nextToken = String(session && (session.token || session.accessToken) || '');
    const nextSessionId = String(session && (session.sessionId || session.session_id) || '');
    if (!nextEndpoint || !nextToken || !nextSessionId) throw new Error('会话响应缺少 ACP 连接凭证');
    return { endpoint: nextEndpoint, runtimeToken: nextToken, sessionId: nextSessionId };
  };

  const sendRpc = async (rpcEndpoint, message) => {
    if (signalState.controller.signal.aborted) throw abortedError(externalAborted());
    if (!connectionId) throw new Error('ACP 连接未建立');
    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(message.id);
        reject(new Error(`ACP ${message.method} 响应超时`));
      }, timeoutMs);
      pending.set(message.id, { resolve, reject, timer, method: message.method });
    });
    // A transport error may happen before the caller reaches the await below.
    // Attach a sink so the timeout/rejection cannot become an unhandled rejection.
    responsePromise.catch(() => {});
    const entry = pending.get(message.id);
    const dropPending = () => {
      if (entry) { pending.delete(message.id); clearTimeout(entry.timer); }
    };
    let response;
    try {
      response = await fetchImpl(rpcEndpoint, {
        method: 'POST',
        headers: requestHeaders(apiHost, runtimeToken, {
          accept: 'application/json, text/event-stream',
          'acp-connection-id': connectionId,
        }),
        body: JSON.stringify(message),
        signal: signalState.controller.signal,
      });
    } catch (error) {
      dropPending();
      if (error && error.name === 'AbortError') throw abortedError(externalAborted());
      throw error;
    }
    if (!response.ok) {
      dropPending();
      const body = await response.text().catch(() => '');
      throw acpHttpError(response, message.method, body ? body.slice(0, 160) : '');
    }
    const contentType = String(response.headers.get('content-type') || '');
    if (contentType.includes('application/json')) {
      const payload = await response.json().catch(() => null);
      collectAcpMeta(payload, acpMeta);
      if (payload && payload.jsonrpc) deliverRpc(payload);
    } else if (contentType.includes('text/event-stream') && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parse = sseEventParser((payload) => {
        deliverRpc(payload);
      });
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          parse(decoder.decode(part.value, { stream: true }));
        }
        parse(decoder.decode(), true);
      } finally {
        reader.releaseLock();
      }
    }
    if (signalState.controller.signal.aborted) throw abortedError(externalAborted());
    return await responsePromise;
  };

  try {
    // 走官方 v2 建会话路径，让官方 SyncScheduler 能按 origin 拉取到该云端会话。
    const plugins = options.purpose === 'completion-report' ? [] : [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }];
    const createBody = {
      prompt,
      model,
      plugins,
      type: 'cloud',
      conversationOrigin: CLOUD_CONVERSATION_ORIGIN,
      extraInfo: { clientCreateRequestId: `growth-${crypto.randomUUID()}` },
    };
    let created;
    try {
      created = await requestJson(`${apiHost}/console/as/conversations/v2`, {
        method: 'POST',
        headers: requestHeaders(apiHost, accessToken),
        body: JSON.stringify(createBody),
      });
    } catch (error) {
      // 仅 v2 明确 404（接口不存在）时保守回退一次 v1；此时尚未发出任何消息。
      if (!error || error.status !== 404) throw error;
      created = await requestJson(`${apiHost}/console/as/conversations/`, {
        method: 'POST',
        headers: requestHeaders(apiHost, accessToken),
        body: JSON.stringify({ prompt, model, plugins }),
      });
    }
    const createdSession = created && created.session && typeof created.session === 'object' ? created.session : null;
    conversationId = String((created && (created.conversationId ?? created.id ?? (created.info && created.info.id))) || '');
    if (!conversationId) throw new Error('创建会话响应缺少 conversation id');
    let session = createdSession;
    if (!session || !session.link || !session.token) {
      session = await requestJson(`${apiHost}/console/as/conversations/${encodeURIComponent(conversationId)}/session`, {
        method: 'GET',
        headers: requestHeaders(apiHost, accessToken),
      });
    }
    ({ endpoint, runtimeToken, sessionId } = sessionCredentials(session));

    let renewed = false;
    for (;;) {
      try {
        sseController = new AbortController();
        if (signalState.controller.signal.aborted) sseController.abort();
        const connectResponse = await fetchImpl(endpoint, {
          method: 'GET',
          headers: requestHeaders(apiHost, runtimeToken, { accept: 'text/event-stream' }),
          signal: sseController.signal,
        });
        if (!connectResponse.ok) throw acpHttpError(connectResponse, 'connect');
        connectionId = String(connectResponse.headers.get('acp-connection-id') || '');
        if (!connectionId) throw new Error('ACP 连接响应缺少 connection id');
        if (connectResponse.body) {
          const reader = connectResponse.body.getReader();
          sseTask = (async () => {
            const decoder = new TextDecoder();
            const parse = sseEventParser((payload) => {
              deliverRpc(payload);
            });
            try {
              while (true) {
                const part = await reader.read();
                if (part.done) break;
                parse(decoder.decode(part.value, { stream: true }));
              }
              parse(decoder.decode(), true);
            } catch (_) {
              // The one-shot activation only needs the RPC response; stream closure is expected afterwards.
            } finally {
              reader.releaseLock();
            }
          })();
        }
        await sendRpc(endpoint, { jsonrpc: '2.0', id: nextRpcId++, method: 'initialize', params: {
          protocolVersion: 1,
          clientInfo: { name: options.purpose === 'completion-report' ? 'workdaddy-report' : 'workdaddy-growth', version: '1.1.31' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            _meta: { 'codebuddy.ai': { question: false, terminalOutput: false } },
          },
        } });
        if (signalState.controller.signal.aborted) throw abortedError(externalAborted());
        promptFetchStarted = true;
        const result = await sendRpc(endpoint, { jsonrpc: '2.0', id: nextRpcId++, method: 'session/prompt', params: {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        } });
        const stopReason = result && typeof result.stopReason === 'string' ? result.stopReason : '';
        return {
          conversationId,
          sessionId,
          stopReason,
          messageId: acpMeta.messageId || '',
          requestId: acpMeta.requestId || '',
          ok: ACP_SUCCESS_STOP_REASONS.has(stopReason),
        };
      } catch (error) {
        const canRenew = !!(error && error.expired) && !promptFetchStarted && !renewed &&
          !signalState.controller.signal.aborted;
        if (!canRenew) {
          if (error && typeof error === 'object') {
            if (error.expired && promptFetchStarted) {
              // 消息已发出，上层只能续期凭证，不得整包重跑本函数造成重复建会话/重复消息。
              error.acpSessionExpired = true;
            }
            // 会话已创建后（无论消息是否已发出）遇到 expired 都不能整轮重放：重放会再建一个
            // 云端会话并让首个会话变成无法记账清理的孤儿。
            if (error.expired && conversationId) error.noReplay = true;
            if (conversationId && !error.conversationId) {
              // 会话已建好后的任何失败都带上会话 ID，便于上层记账本并在运行结束清理。
              try {
                error.conversationId = conversationId;
                if (!error.sessionId && sessionId) error.sessionId = sessionId;
              } catch (_) {}
            }
          }
          throw error;
        }
        renewed = true;
        if (sseController) sseController.abort();
        if (sseTask) await sseTask.catch(() => {});
        sseTask = undefined;
        connectionId = '';
        // 复用已建 conversationId 重新获取 session 凭证，只重连并发送一次。
        const refreshed = await requestJson(`${apiHost}/console/as/conversations/${encodeURIComponent(conversationId)}/session`, {
          method: 'GET',
          headers: requestHeaders(apiHost, accessToken),
        });
        ({ endpoint, runtimeToken, sessionId } = sessionCredentials(refreshed));
      }
    }
  } catch (error) {
    // 会话一旦创建，之后任何阶段的失败（含获取/校验 ACP 凭证）都要带上会话 ID，
    // 让上层记账本并在运行结束自动清理，避免失败分支留下未记录的云端会话。
    if (error && conversationId && !error.conversationId) {
      try {
        error.conversationId = conversationId;
        if (!error.sessionId && sessionId) error.sessionId = sessionId;
      } catch (_) {}
    }
    throw error;
  } finally {
    clearTimeout(signalState.timer);
    signalState.controller.signal.removeEventListener('abort', onSignalAbort);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    const aborted = signalState.controller.signal.aborted;
    if (sseController) sseController.abort();
    if (sseTask) await sseTask.catch(() => {});
    if (aborted && connectionId && runtimeToken && sessionId) {
      await fetchImpl(endpoint, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
        headers: requestHeaders(apiHost, runtimeToken, {
          accept: 'application/json, text/event-stream',
          'acp-connection-id': connectionId,
        }),
        body: JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }),
      }).catch(() => {});
    }
    if (connectionId && runtimeToken) {
      await fetchImpl(endpoint, {
        method: 'DELETE',
        signal: AbortSignal.timeout(3000),
        headers: requestHeaders(apiHost, runtimeToken, { 'acp-connection-id': connectionId }),
      }).catch(() => {});
    }
    const closeError = aborted ? abortedError(externalAborted()) : new Error('ACP 连接已关闭');
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(closeError);
    }
  }
}

/**
 * 查询指定账号今日是否活跃（WorkBuddy 成长中心活跃地图）。
 * 复用签到/积分的 Bearer 鉴权与 profile 归属域名（国内 www.workbuddy.cn / 国际 www.workbuddy.ai）。
 * 返回 { is_active, date, score, status_text }；失败抛 Error。
 */
async function fetchGrowthTodayActive(accessToken, options = {}) {
  const apiHost = String(options.apiHost || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : GROWTH_ACTIVE_TIMEOUT_MS;
  if (!accessToken || typeof fetchImpl !== 'function') {
    throw new Error('成长活跃查询参数不完整');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${apiHost}/activity/growth/heatmap`, {
      method: 'GET',
      headers: {
        accept: 'application/json, text/plain, */*',
        'x-client-platform': 'web',
        origin: apiHost,
        referer: `${apiHost}/profile/growth-center`,
        authorization: `Bearer ${accessToken}`,
      },
      signal: controller.signal,
    });
    const text = await response.text();
    // 同 readJsonResponse：401/403 先归类为身份失效，不能落到「无法解析的数据」。
    if (response.status === 401 || response.status === 403) throw authRejectedError(response);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (_) {
      throw new Error('成长活跃接口返回了无法解析的数据');
    }
    if (!response.ok) throw new Error(`成长活跃接口 HTTP ${response.status}`);
    if (payload.code !== 0 && payload.code !== undefined && payload.code !== null) {
      throw new Error(payload.msg || `成长活跃接口 code=${payload.code}`);
    }
    const today = payload.data && typeof payload.data === 'object' ? payload.data.today : null;
    if (!today || typeof today !== 'object') throw new Error('成长活跃接口缺少 data.today');
    return {
      is_active: today.is_active === true,
      date: typeof today.date === 'string' ? today.date : null,
      score: Number.isFinite(Number(today.score)) ? Number(today.score) : null,
      status_text: typeof today.status_text === 'string' ? today.status_text : '',
    };
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('成长活跃接口请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Official growth-center calendar reads data.streak.days (not monthly totals or heatmap score). */
async function fetchGrowthStreak(accessToken, options = {}) {
  const apiHost = String(options.apiHost || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!accessToken || typeof fetchImpl !== 'function') throw new Error('成长活跃查询参数不完整');
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GROWTH_ACTIVE_TIMEOUT_MS;
  const { controller, timer } = timeoutSignal(timeoutMs);
  try {
    const response = await fetchImpl(`${apiHost}/activity/growth/streak`, {
      method: 'GET', redirect: 'error', signal: controller.signal,
      headers: requestHeaders(apiHost, accessToken, { referer: `${apiHost}/profile/growth-center` }),
    });
    const data = await readJsonResponse(response, '成长活跃');
    const days = data && data.streak && data.streak.days;
    if (!Number.isSafeInteger(days) || days < 0) throw new Error('成长活跃接口缺少有效连续天数');
    const streak = data.streak || {};
    const makeupCards = data.makeup_cards && Number.isSafeInteger(data.makeup_cards.balance) && data.makeup_cards.balance >= 0
      ? data.makeup_cards.balance : null;
    const redemption = data.redemption_status && typeof data.redemption_status === 'object' ? data.redemption_status : {};
    const progressDays = Number.isSafeInteger(redemption.remaining_days) && redemption.remaining_days >= 0
      ? redemption.remaining_days : days;
    const configured = Array.isArray(redemption.tiers) ? redemption.tiers : [];
    const tiers = STREAK_TIER_DEFAULTS.map((fallback) => {
      const source = configured.find((tier) => tier && tier.tier === fallback.tier) || {};
      const tierDays = Number.isSafeInteger(source.days) && source.days > 0 ? source.days : fallback.days;
      const status = String(redemption[`tier_${fallback.tier}_status`] || source.status || 'locked');
      return {
        key: fallback.tier,
        days: tierDays,
        status,
        credit: tierRewardCount(source.credit, fallback.credit),
        energy: tierRewardCount(source.energy, fallback.energy),
        cards: tierRewardCount(source.cards, fallback.cards),
        chances: tierRewardCount(source.chances, fallback.chances),
      };
    });
    return {
      days,
      progressDays,
      nextTier: typeof streak.next_tier === 'string' ? streak.next_tier : null,
      nextTierRemaining: Number.isSafeInteger(streak.next_tier_remaining) && streak.next_tier_remaining >= 0
        ? streak.next_tier_remaining : null,
      makeupCards,
      tiers,
    };
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('成长活跃接口请求超时');
    throw error;
  } finally { clearTimeout(timer); }
}

/**
 * Claim one continuous-login streak tier reward with the account's own token.
 * Rewards land on that account; the renderer's login state is never touched.
 * The official endpoint answers 409 duplicate when this tier was already
 * redeemed in the current window, which callers treat as "already claimed".
 */
async function claimGrowthStreakReward(accessToken, tier, options = {}) {
  const apiHost = String(options.apiHost || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const key = typeof tier === 'string' ? tier.trim() : '';
  if (!accessToken || typeof fetchImpl !== 'function') throw new Error('连续登录奖励领取参数不完整');
  if (!STREAK_TIER_PATTERN.test(key)) throw new Error('连续登录奖励档位无效');
  const clientToken = typeof options.clientToken === 'string' && options.clientToken.trim()
    ? options.clientToken.trim().slice(0, 120)
    : `redeem-${crypto.randomUUID()}`;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GROWTH_ACTIVE_TIMEOUT_MS;
  const { controller, timer } = timeoutSignal(timeoutMs);
  try {
    const response = await fetchImpl(`${apiHost}/activity/growth/redeem`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: requestHeaders(apiHost, accessToken, { referer: `${apiHost}/profile/growth-center` }),
      body: JSON.stringify({ tier: key, client_token: clientToken }),
    });
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); }
    catch (_) { throw new Error('连续登录奖励接口返回了无法解析的数据'); }
    if (!response.ok) {
      const message = String(payload && (payload.msg || payload.message) || `连续登录奖励接口 HTTP ${response.status}`);
      const error = new Error(message);
      error.status = response.status;
      // 409 means this tier was already redeemed in the current window. CN
      // returns it as 「该档位本月已兑换」, so the status - not the wording -
      // decides; only duplicate wording appears on some builds.
      error.duplicate = response.status === 409;
      error.expired = response.status === 401 || response.status === 403;
      throw error;
    }
    if (payload && payload.code !== undefined && payload.code !== null && payload.code !== 0) {
      const error = new Error(payload.msg || payload.message || `连续登录奖励接口 code=${payload.code}`);
      error.status = response.status;
      error.expired = payload.code === 401 || payload.code === 403;
      throw error;
    }
    const data = payload && payload.data && typeof payload.data === 'object' ? payload.data : {};
    return {
      tier: key,
      credits: tierRewardCount(data.credit_granted, 0),
      energy: tierRewardCount(data.energy_granted, 0),
      cards: tierRewardCount(data.cards_granted, 0),
      cardsOverflow: tierRewardCount(data.cards_overflow, 0),
      chances: tierRewardCount(data.chances_granted, 0),
    };
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('连续登录奖励请求超时');
    throw error;
  } finally { clearTimeout(timer); }
}

function createGrowthStreakCache(load, options = {}) {
  const now = options.now || Date.now;
  const entries = new Map();
  const pending = new Map();
  const day = (at) => new Date(at).toDateString();
  const peek = (uid) => {
    const entry = entries.get(uid);
    const at = now();
    return entry && at < entry.expiresAt && day(at) === day(entry.fetchedAt)
      ? { ...entry.value } : null;
  };
  const get = (uid, detail = {}) => {
    const hit = detail.force === true ? null : peek(uid);
    if (hit) return Promise.resolve(hit);
    if (pending.has(uid)) {
      if (detail.force === true) return pending.get(uid).then(() => get(uid, { force: true }), () => get(uid, { force: true }));
      return pending.get(uid);
    }
    const startedAt = now();
    const request = Promise.resolve().then(() => load(uid)).then((result) => {
      if (!result || !Number.isSafeInteger(result.days) || result.days < 0) throw new Error('Invalid streak');
      return { ...result, status: 'ready' };
    }).catch(() => ({ days: null, status: 'unavailable' })).then((result) => {
      const value = { ...result, fetchedAt: startedAt };
      entries.set(uid, { value, fetchedAt: startedAt, expiresAt: startedAt + (result.status === 'ready' ? 300000 : 30000) });
      if (entries.size > 500) entries.delete(entries.keys().next().value);
      return value;
    }).finally(() => pending.delete(uid));
    pending.set(uid, request);
    return request;
  };
  return { get, peek };
}

/**
 * 删除指定账号名下的云端会话（官方 POST /console/as/conversations/{id}/delete）。
 * 404/410 视为云端已不存在，按成功返回，便于清理本地账本残留。
 */
async function deleteCloudConversation(accessToken, options = {}) {
  const apiHost = String(options.apiHost || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const conversationId = String(options.conversationId || '').trim();
  if (!accessToken || !conversationId || typeof fetchImpl !== 'function') {
    throw new Error('云端会话删除参数不完整');
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GROWTH_ACTIVE_TIMEOUT_MS;
  const { controller, timer } = timeoutSignal(timeoutMs);
  const endpoint = `${apiHost}/console/as/conversations/${encodeURIComponent(conversationId)}/delete`;
  assertAccountRequestUrl(new URL(endpoint), apiHost);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: requestHeaders(apiHost, accessToken),
    });
    if (response.status === 404 || response.status === 410) return { ok: true, alreadyDeleted: true };
    const text = await response.text();
    if (response.status === 401 || response.status === 403) throw authRejectedError(response);
    let payload = null;
    if (text && text.trim()) {
      try { payload = JSON.parse(text); } catch (_) {
        if (response.ok) return { ok: true, alreadyDeleted: false };
        const error = new Error(`删除云端会话接口返回了无法解析的数据`);
        error.status = response.status;
        throw error;
      }
    }
    if (!response.ok) {
      const message = payload && (payload.msg || payload.message || payload.error);
      const error = new Error(`删除云端会话接口 HTTP ${response.status}${message ? `: ${message}` : ''}`);
      error.status = response.status;
      throw error;
    }
    if (payload && payload.code !== undefined && payload.code !== null && payload.code !== 0) {
      const error = new Error(payload.msg || payload.message || `删除云端会话接口 code=${payload.code}`);
      error.status = response.status;
      throw error;
    }
    return { ok: true, alreadyDeleted: false };
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('删除云端会话请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { fetchGrowthTodayActive, activateGrowthAccount, deleteCloudConversation, fetchGrowthStreak, claimGrowthStreakReward, createGrowthStreakCache };
