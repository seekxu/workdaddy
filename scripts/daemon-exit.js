'use strict';

/**
 * daemon 退出意图。
 *
 * watchdog 无法区分「daemon 崩了」和「daemon 按用户要求正常退出」：两者都是
 * exit code 0 / 非 0。结果是用户结束一次后台服务，3 秒后又被 watchdog 拉起来，
 * 任务管理器里永远有 node.exe。这里用一个短命的意图文件把语义带过去：
 *
 *   reload       → 代码热重载，必须重启
 *   stop         → 用户/安装脚本要求停止，watchdog 一起退出
 *   client-exit  → 客户端已退出，daemon 到点自停，watchdog 一起退出
 *   duplicate-lock → 已有别的 daemon 在跑，本实例退出，不要重启
 *
 * 文件按 pid + 时间戳校验，崩溃留下的陈年文件不会被误当成本次意图。
 */

const fs = require('fs');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const path = require('path');

const STOP_REASONS = new Set(['stop', 'client-exit', 'duplicate-lock']);
const INTENT_MAX_AGE_MS = 30000;

function intentFile(dataDir) {
  return path.join(String(dataDir || ''), 'daemon-exit.json');
}

function writeIntent(dataDir, reason, extra) {
  const file = intentFile(dataDir);
  const payload = {
    reason: String(reason || 'stop'),
    pid: process.pid,
    at: new Date().toISOString(),
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
  const body = JSON.stringify(payload);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    replaceFileWithRetry(file, body);
  } catch (_) {
    try { fs.writeFileSync(file, body, 'utf8'); } catch (_) {}
  }
  return payload;
}

function readIntent(dataDir) {
  let raw;
  try {
    raw = fs.readFileSync(intentFile(dataDir), 'utf8');
  } catch (_) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      reason: String(parsed.reason || ''),
      pid: Number(parsed.pid) || 0,
      at: String(parsed.at || ''),
    };
  } catch (_) {
    return null;
  }
}

function clearIntent(dataDir) {
  try { fs.unlinkSync(intentFile(dataDir)); } catch (_) {}
}

/**
 * watchdog 在 daemon 退出后判断是否要重启。
 * 只有「确实是这个 pid 刚刚写下的停止意图」才不重启；其余一律按崩溃处理。
 */
function shouldRestart(intent, daemonPid, nowMs) {
  if (!intent || !intent.reason) return true;
  if (Number(intent.pid) !== Number(daemonPid)) return true;
  const at = Date.parse(intent.at);
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!Number.isFinite(at) || now - at > INTENT_MAX_AGE_MS || at - now > 5000) return true;
  return !STOP_REASONS.has(intent.reason);
}

/** 只在没有别的 pid 的新鲜意图时写入，避免重复实例覆盖真正的停止请求。 */
function writeIntentIfAbsent(dataDir, reason, extra) {
  const current = readIntent(dataDir);
  if (current && Number(current.pid) !== process.pid && !shouldRestart(current, current.pid, Date.now())) {
    return current;
  }
  return writeIntent(dataDir, reason, extra);
}

/**
 * 「客户端退出后自停」的状态机（纯函数，便于测试）。
 * 返回下一次的 { sawClient, absentSince }：
 *  - 客户端活着（CDP 连着 / 进程在跑 / 已知需要重启恢复）→ 重置计时
 *  - 从未见过客户端 → 不启动计时（探测不可信时宁可不停）
 *  - 见过但当前不在 → 首次记录时间，之后保持
 */
function nextClientAbsence(previous, observation, nowMs) {
  const state = previous || { sawClient: false, absentSince: 0 };
  if (observation && observation.clientAlive) return { sawClient: true, absentSince: 0 };
  if (!state.sawClient) return { sawClient: false, absentSince: 0 };
  return { sawClient: true, absentSince: Number(state.absentSince) || Number(nowMs) };
}

function shouldStopForClientExit(state, nowMs, graceMs) {
  const grace = Number(graceMs);
  if (!(grace > 0)) return false;
  if (!state || !state.sawClient) return false;
  const since = Number(state.absentSince) || 0;
  if (!since) return false;
  return Number(nowMs) - since >= grace;
}

module.exports = {
  STOP_REASONS,
  INTENT_MAX_AGE_MS,
  intentFile,
  writeIntent,
  writeIntentIfAbsent,
  readIntent,
  clearIntent,
  shouldRestart,
  nextClientAbsence,
  shouldStopForClientExit,
};
