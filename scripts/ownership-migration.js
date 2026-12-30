'use strict';

// 切号后的共享池归属迁移编排。
//
// 登录凭据写入成功后，renderer 里的账号可能还没跟上；此时直接迁移会把会话归属
// 交给一个尚未生效的账号。这里先轮询 wb.account.profile() 确认 uid，确认后再
// 迁移。切号接口不能因此阻塞：确认在后台进行，5 秒未确认就进内存重试队列
// （5s/15s/30s/60s），确认后补迁移，成功后清除，并供 /api/status 展示待处理状态。
//
// CDP 未连接时渲染进程账号根本无法确认（pollRendererAccount 返回 unavailable），
// 这种情况绝不能直接迁移，只能延后重试；队列按 uid 保留，跨账号切换不丢弃。

const DEFAULT_INTERVAL_MS = 250;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// CDP 未连接时给一组更长的间隔（合计约 9 分钟），次数与单次等待都有明确上限，
// 不允许无限重试。
const DEFAULT_UNAVAILABLE_RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 300000];
// 已成功迁移的 uid+sessionId 记录条数上限，避免去重集合无界增长。
const MAX_COMPLETED_KEYS = 500;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 轮询 renderer 当前账号，返回 confirmed / timeout / unavailable。
 * CDP 未连接时返回 unavailable：账号没有任何证据可确认，调用方不得迁移，
 * 只能延后重试（见 createOwnershipMigration）。
 */
async function pollRendererAccount(options = {}) {
  const expectedUid = String(options.expectedUid || '').trim();
  const read = options.read;
  const isConnected = typeof options.isConnected === 'function' ? options.isConnected : () => true;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
  const timeoutMs = Number(options.timeoutMs) >= 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (!expectedUid || typeof read !== 'function') return 'timeout';
  if (!isConnected()) return 'unavailable';
  const deadline = now() + timeoutMs;
  for (;;) {
    let uid = '';
    try { uid = String(await read() || '').trim(); } catch (_) {}
    if (uid === expectedUid) return 'confirmed';
    const remaining = deadline - now();
    if (remaining <= 0) return 'timeout';
    await sleep(Math.min(intervalMs, remaining));
    if (!isConnected()) return 'unavailable';
  }
}

/**
 * 归属迁移队列。按 uid（可再带 sessionId 细分）入队，确认 renderer 账号后才迁移。
 * 确认超时或迁移抛错时按 retryDelaysMs 依次延后重试；confirm 返回 unavailable
 * （CDP 未连接、渲染进程账号不可确认）时绝不迁移，改按 unavailableRetryDelaysMs
 * 延后重试。两组间隔都有明确上限，穷尽后放弃并保留最近失败原因。
 *
 * 队列跨账号切换保留：切到别的账号不会丢弃原账号的待迁移项——确认是按 uid 做的，
 * 旧项在渲染进程给出原 uid 之前不会迁移；切回原账号时立即继续处理。只有迁移成功
 * 或确定性失效（例如会话已不存在）才出队。
 */
function createOwnershipMigration(options = {}) {
  const confirm = options.confirm;
  const migrate = options.migrate;
  if (typeof confirm !== 'function' || typeof migrate !== 'function') {
    throw new TypeError('归属迁移缺少确认或迁移实现');
  }
  const log = typeof options.log === 'function' ? options.log : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const delays = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length
    ? options.retryDelaysMs.slice()
    : DEFAULT_RETRY_DELAYS_MS;
  const unavailableDelays = Array.isArray(options.unavailableRetryDelaysMs) && options.unavailableRetryDelaysMs.length
    ? options.unavailableRetryDelaysMs.slice()
    : DEFAULT_UNAVAILABLE_RETRY_DELAYS_MS;
  const pending = new Map();
  // 已成功迁移的 uid+sessionId，用于重复入队去重（只对带 sessionId 的入队生效，
  // 不改变按 uid 入队的原有语义）。
  const completed = new Set();
  let lastFailure = null;
  let tail = Promise.resolve();
  const serial = (fn) => {
    const task = tail.then(fn);
    tail = task.catch(() => {});
    return task;
  };

  // 状态变化（入队/取消/完成/进入重试/重试耗尽）时通知外部，便于落盘持久化。
  function notify() {
    if (!onChange) return;
    try { onChange(status()); } catch (_) {}
  }

  function shortUid(uid) {
    return String(uid || '').slice(0, 8);
  }

  // 同一 uid 可以按 sessionId 细分多个待迁移项；不带 sessionId 时沿用 uid 作为键。
  function pendingKey(uid, sessionId) {
    return sessionId ? uid + '\u0000' + sessionId : uid;
  }

  // 内部移除不触发通知，避免切号时先写入中间态。
  function drop(key) {
    const entry = pending.get(key);
    if (!entry) return false;
    pending.delete(key);
    if (entry.timer) {
      try { clearTimer(entry.timer); } catch (_) {}
      entry.timer = null;
    }
    return true;
  }

  function markCompleted(entry) {
    if (!entry.sessionId) return;
    completed.add(entry.key);
    if (completed.size > MAX_COMPLETED_KEYS) {
      const oldest = completed.values().next().value;
      if (oldest != null) completed.delete(oldest);
    }
  }

  // 取消某个 uid 的全部待迁移项（含带 sessionId 的细项）。
  function cancel(uidValue) {
    const uid = String(uidValue || '').trim();
    if (!uid) return false;
    let removed = false;
    for (const [key, entry] of Array.from(pending.entries())) {
      if (entry.uid !== uid && key !== uid) continue;
      if (drop(key)) removed = true;
    }
    if (!removed) return false;
    notify();
    return true;
  }

  function finish(entry) {
    drop(entry.key);
    notify();
  }

  // 只暴露一个目标 uid 与开始时间；多个账号同时待迁移时附带完整队列，
  // 单账号时保持原结构，daemon 的状态文件读写与 /api/status 无需改动。
  function status() {
    const entries = Array.from(pending.values());
    const entry = entries[0];
    if (entry) {
      const snapshot = { uid: entry.uid, startedAt: entry.startedAt };
      if (entries.length > 1) {
        snapshot.pending = entries.map((item) => ({ uid: item.uid, startedAt: item.startedAt }));
      }
      return snapshot;
    }
    if (lastFailure) {
      return { uid: lastFailure.uid, startedAt: lastFailure.startedAt, failed: true, lastError: lastFailure.lastError };
    }
    return null;
  }

  // 供 /api/status 与诊断查看完整待迁移队列。
  function list() {
    return Array.from(pending.values()).map((entry) => ({
      uid: entry.uid,
      sessionId: entry.sessionId,
      startedAt: entry.startedAt,
      attempts: entry.attempts,
      unavailableAttempts: entry.unavailableAttempts,
    }));
  }

  // 会话已不存在等确定性结论：重试也不会成功，应直接出队而不是排队重试。
  function isDefinitiveFailure(error) {
    if (!error || typeof error !== 'object') return false;
    return error.fatal === true || error.definitive === true;
  }

  function retryLater(entry, reason, kind) {
    if (pending.get(entry.key) !== entry) return null;
    const unavailable = kind === 'unavailable';
    const plan = unavailable ? unavailableDelays : delays;
    const index = unavailable ? entry.unavailableAttempts : entry.attempts;
    const delay = plan[index];
    if (unavailable) entry.unavailableAttempts += 1;
    else entry.attempts += 1;
    if (delay == null) {
      lastFailure = {
        uid: entry.uid,
        startedAt: entry.startedAt,
        lastError: reason || '账号长时间未确认',
      };
      finish(entry);
      log('[shared-pool-switch] 账号未确认 停止补迁移 uid=' + shortUid(entry.uid)
        + (unavailable ? ' kind=unavailable' : '')
        + (reason ? ' ' + reason : ''));
      return null;
    }
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (pending.get(entry.key) !== entry) return;
      serial(() => attempt(entry));
    }, delay);
    // 重试定时器不能拖住进程退出。
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
    if (unavailable) {
      log('[shared-pool-switch] CDP 未连接 暂不迁移归属 uid=' + shortUid(entry.uid)
        + ' try=' + entry.unavailableAttempts + '/' + unavailableDelays.length
        + ' retryIn=' + delay + 'ms' + (reason ? ' ' + reason : ''));
    }
    notify();
    return null;
  }

  async function migrateNow(entry) {
    if (pending.get(entry.key) !== entry) return null;
    try {
      const result = await migrate(entry.uid, entry.sessionId || null);
      lastFailure = null;
      markCompleted(entry);
      finish(entry);
      log('[shared-pool-switch] 账号已确认 会话归属迁移完成 uid=' + shortUid(entry.uid));
      return result;
    } catch (error) {
      const message = error && error.message ? error.message : String(error || '未知错误');
      if (isDefinitiveFailure(error)) {
        // 会话已不存在等确定性结论：出队并留下可诊断记录，不再重试。
        lastFailure = { uid: entry.uid, startedAt: entry.startedAt, lastError: message };
        finish(entry);
        log('[shared-pool-switch] 归属迁移确定性失败 停止重试 uid=' + shortUid(entry.uid) + ' ' + message);
        return null;
      }
      log('[shared-pool-switch] 会话归属迁移失败: ' + message);
      return retryLater(entry, message);
    }
  }

  async function attempt(entry) {
    if (pending.get(entry.key) !== entry) return null;
    let outcome = 'timeout';
    try { outcome = await confirm(entry.uid); }
    catch (_) { outcome = 'unavailable'; }
    if (outcome === 'confirmed') return migrateNow(entry);
    if (outcome === 'unavailable') {
      // CDP 未连接时渲染进程账号不可确认，迁移会把归属交给错误账号，只能延后重试。
      return retryLater(entry, 'CDP 未连接 渲染进程账号不可确认', 'unavailable');
    }
    return retryLater(entry);
  }

  function enqueue(uidValue, sessionIdValue) {
    const uid = String(uidValue || '').trim();
    if (!uid) return Promise.resolve(null);
    const sessionId = String(sessionIdValue || '').trim();
    const key = pendingKey(uid, sessionId);
    const existing = pending.get(key);
    if (existing) { notify(); return existing.done; }
    if (sessionId && completed.has(key)) {
      // 同一个 uid+sessionId 已经迁移成功过，不重复入队。
      return Promise.resolve(null);
    }
    // 切号不丢弃别的账号的待迁移项：确认是按 uid 做的，旧项在渲染进程给出原 uid
    // 之前不会迁移；保留后切回原账号可以继续处理。
    const entry = {
      key,
      uid,
      sessionId,
      startedAt: now(),
      attempts: 0,
      unavailableAttempts: 0,
      timer: null,
      done: null,
    };
    pending.set(key, entry);
    entry.done = serial(() => attempt(entry));
    notify();
    return entry.done;
  }

  return {
    enqueue,
    cancel,
    status,
    list,
    pendingCount: () => pending.size,
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_UNAVAILABLE_RETRY_DELAYS_MS,
  pollRendererAccount,
  createOwnershipMigration,
};
