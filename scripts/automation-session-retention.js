'use strict';

// 自动化会话保留与空壳会话判定。
//
// 自动化任务里的 session.create 每跑一次就在客户端新建一个会话；定时任务按小时
// 轮询时，几百个「任务名 + 一行提示词」的会话会在会话页堆成一片。这里做两件事：
//   1. 记录每次自动化新建的会话，按任务保留最近 N 次（N 由面板设置，0-5）；
//      最近一次、运行中与失败的会话不参与自动清理（失败每个任务最多保护最近 5 条）；
//   2. 判定「空壳会话」：没有标题、也没有任何实际对话消息的会话记录（只有
//      session-meta 行也算空壳）。
// 只做纯逻辑与文件读写；软删除、索引清理仍由 daemon 的执行流负责（那里才有
// 会话库连接、账号归属校验与同步排除记录）。

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const SETTINGS_FILE = 'automation-session-retention.json';
const TRACKING_FILE = 'automation-sessions.json';
const MAX_KEEP = 5;
const DEFAULT_KEEP = 1;
// 单任务最多记 60 条、最多记 40 个任务：超过保留档位的历史没必要记住，
// 但也不能让一个跑了半年的任务把文件撑大。
const MAX_TRACKED_PER_TASK = 60;
const MAX_TRACKED_TASKS = 40;
// 每个任务最多保护最近 5 条失败/停止的会话：失败的现场要留着回看，但长期失败的
// 任务不能无限堆积；超出上限后只淘汰最旧的失败会话。
const MAX_FAILED_KEEP = 5;
// 新建不到 24 小时的空壳会话可能仍在使用或等待写入，不参与清理（issue #68）。
const SHELL_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// 软删只是移进回收站，行和消息文件仍占本机空间。自动化清理量级大（每小时一次
// 任务就是一天几十条），所以在回收站留 7 天后由后台永久删除；用户想找回，
// 这个窗口足够覆盖「昨天那条会话想再看一眼」的场景。
const RETIRED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RETIRED = 2000;

function text(value) {
  return value == null ? '' : String(value).trim();
}

// 档位只接受 0-5 的整数；越界按最近边界收，缺省 1。
// null/undefined/空串/布尔值都不是「清理 0 次」的明确意图，必须回落到缺省值，
// 否则 JSON 里漏写或写 null 会被 Number() 静默变成 0，等于全部清理。
function normalizeKeep(value) {
  if (typeof value === 'boolean' || value == null) return DEFAULT_KEEP;
  if (typeof value === 'string' && !value.trim()) return DEFAULT_KEEP;
  if (typeof value !== 'number' && typeof value !== 'string') return DEFAULT_KEEP;
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_KEEP;
  return Math.min(MAX_KEEP, Math.max(0, Math.round(number)));
}

function normalizeSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return { enabled: raw.enabled === true, keep: normalizeKeep(raw.keep) };
}

function readSettings(dataDir) {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(path.join(dataDir, SETTINGS_FILE), 'utf8')));
  } catch (_) {
    return normalizeSettings(null);
  }
}

function writeSettings(dataDir, value) {
  const settings = normalizeSettings(value);
  fs.mkdirSync(dataDir, { recursive: true });
  replaceFileWithRetry(
    path.join(dataDir, SETTINGS_FILE),
    JSON.stringify(settings, null, 2) + '\n',
    0o600
  );
  return settings;
}

function emptyTracking() {
  return { version: 1, sessions: {}, retired: [] };
}

function normalizeStatus(value) {
  const status = text(value);
  return status === 'running' || status === 'success' || status === 'failed' || status === 'cancelled' ? status : '';
}

function sanitizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const sessionId = text(entry.sessionId);
  if (!sessionId) return null;
  const at = Number(entry.at);
  return {
    sessionId,
    accountUid: text(entry.accountUid),
    runId: text(entry.runId),
    status: normalizeStatus(entry.status),
    at: Number.isFinite(at) && at > 0 ? at : 0,
  };
}

function readTracking(dataDir) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dataDir, TRACKING_FILE), 'utf8'));
  } catch (_) {
    return emptyTracking();
  }
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.sessions || typeof raw.sessions !== 'object') {
    return emptyTracking();
  }
  const tracking = emptyTracking();
  for (const [taskId, entries] of Object.entries(raw.sessions)) {
    const key = text(taskId);
    if (!key || !Array.isArray(entries)) continue;
    const list = entries.map(sanitizeEntry).filter(Boolean);
    if (list.length) tracking.sessions[key] = list;
  }
  if (Array.isArray(raw.retired)) {
    tracking.retired = raw.retired
      .map((item) => {
        const sessionId = text(item && item.sessionId);
        if (!sessionId) return null;
        const at = Number(item && item.at);
        return { sessionId, at: Number.isFinite(at) && at > 0 ? at : 0 };
      })
      .filter(Boolean)
      .slice(-MAX_RETIRED);
  }
  return tracking;
}

function writeTracking(dataDir, tracking) {
  fs.mkdirSync(dataDir, { recursive: true });
  replaceFileWithRetry(
    path.join(dataDir, TRACKING_FILE),
    JSON.stringify(tracking, null, 2) + '\n',
    0o600
  );
}

// 任务数超上限时丢「最久没有新记录」的任务，保留最近还在跑的。
function trimTasks(tracking) {
  const taskIds = Object.keys(tracking.sessions);
  if (taskIds.length <= MAX_TRACKED_TASKS) return;
  const latest = (id) => tracking.sessions[id].reduce((max, item) => Math.max(max, item.at), 0);
  taskIds.sort((left, right) => latest(left) - latest(right));
  for (const id of taskIds.slice(0, taskIds.length - MAX_TRACKED_TASKS)) delete tracking.sessions[id];
}

// 记录一次自动化新建的会话；同一会话重复出现只保留最新一条。
function recordSession(dataDir, entry) {
  const taskId = text(entry && entry.taskId);
  const sessionId = text(entry && entry.sessionId);
  if (!taskId || !sessionId) return { ok: false, count: 0, tracked: [] };
  const tracking = readTracking(dataDir);
  const list = (tracking.sessions[taskId] || []).filter(item => item.sessionId !== sessionId);
  list.push({
    sessionId,
    accountUid: text(entry && entry.accountUid),
    runId: text(entry && entry.runId),
    status: normalizeStatus(entry && entry.status),
    at: Number(entry && entry.at) > 0 ? Number(entry.at) : Date.now(),
  });
  list.sort((left, right) => left.at - right.at);
  tracking.sessions[taskId] = list.slice(Math.max(0, list.length - MAX_TRACKED_PER_TASK));
  trimTasks(tracking);
  writeTracking(dataDir, tracking);
  return { ok: true, count: tracking.sessions[taskId].length, tracked: tracking.sessions[taskId].slice() };
}

// 运行结束后回写该次运行记录的会话状态。只有显式成功才允许自动清理；
// 失败、取消与运行中的会话都由 planPrune 保护。
function markRunResult(dataDir, detail) {
  const taskId = text(detail && detail.taskId);
  const runId = text(detail && detail.runId);
  const status = normalizeStatus(detail && detail.status);
  if (!runId || !status || status === 'running') return { updated: 0 };
  const tracking = readTracking(dataDir);
  let updated = 0;
  const taskIds = taskId ? [taskId] : Object.keys(tracking.sessions);
  for (const key of taskIds) {
    const list = tracking.sessions[key];
    if (!Array.isArray(list)) continue;
    let changed = false;
    for (const entry of list) {
      if (entry.runId !== runId || entry.status === status) continue;
      entry.status = status;
      changed = true;
      updated++;
    }
    if (changed) tracking.sessions[key] = list;
  }
  if (updated) writeTracking(dataDir, tracking);
  return { updated };
}

// daemon 重启时，上次没来得及写结果的 running 记录已经失去对应的运行进程：
// 标记为失败，避免被当成运行中永久保护。
function reconcileRunning(dataDir) {
  const tracking = readTracking(dataDir);
  let updated = 0;
  for (const list of Object.values(tracking.sessions)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry.status !== 'running') continue;
      entry.status = 'failed';
      updated++;
    }
  }
  if (updated) writeTracking(dataDir, tracking);
  return { updated };
}

// 保留最近 keep 次：更早的会话 id 就是该删的。按时间升序，先删最旧的。
// 受保护的会话不参与保留配额：
//   - 运行中的会话永不自动清理；
//   - 失败/停止的会话按时间倒序最多保护最近 MAX_FAILED_KEEP 条；
//   - 保留 0 次时仍保护最近一次会话。
// 保留 0 次时只清成功且非最近一次的旧会话；保留 N 次时超出保护上限的失败会话
// 不再占用保留配额，直接清理。
function planPrune(entries, keep) {
  const list = (Array.isArray(entries) ? entries : [])
    .map(sanitizeEntry)
    .filter(Boolean)
    .sort((left, right) => left.at - right.at);
  const limit = normalizeKeep(keep);
  const protectedIndexes = new Set();
  // 保留 0 次时最近一次会话也要留下，避免刚跑完就被清理、看不到现场。
  if (limit === 0 && list.length) protectedIndexes.add(list.length - 1);
  let failedProtected = 0;
  for (let index = list.length - 1; index >= 0; index--) {
    const status = list[index].status;
    if (status === 'running') protectedIndexes.add(index);
    else if (status === 'failed' || status === 'cancelled') {
      if (failedProtected < MAX_FAILED_KEEP) {
        protectedIndexes.add(index);
        failedProtected++;
      }
    }
  }
  const dropIndexes = new Set();
  if (limit === 0) {
    // 0 次只清成功且非最近一次的旧会话，失败/停止的会话一条都不动。
    for (let index = 0; index < list.length; index++) {
      if (protectedIndexes.has(index)) continue;
      if (list[index].status === 'success') dropIndexes.add(index);
    }
  } else {
    const eligible = [];
    for (let index = 0; index < list.length; index++) {
      if (protectedIndexes.has(index)) continue;
      // 超出保护上限的失败/停止会话不再占用保留配额，直接清理。
      if (list[index].status === 'failed' || list[index].status === 'cancelled') {
        dropIndexes.add(index);
        continue;
      }
      eligible.push(index);
    }
    const overflow = Math.max(0, eligible.length - limit);
    for (const index of eligible.slice(0, overflow)) dropIndexes.add(index);
  }
  return {
    drop: list.filter((_, index) => dropIndexes.has(index)).map(item => item.sessionId),
    kept: list.filter((_, index) => !dropIndexes.has(index)).map(item => item.sessionId),
  };
}

// 每个任务各自算：任务 A 保留 3 次，不会因为任务 B 只留 1 次被连带删掉。
function planAllPrune(tracking, keep) {
  const sessions = tracking && tracking.sessions && typeof tracking.sessions === 'object'
    ? tracking.sessions
    : {};
  const plans = [];
  for (const [taskId, entries] of Object.entries(sessions)) {
    const plan = planPrune(entries, keep);
    if (plan.drop.length) plans.push({ taskId, drop: plan.drop });
  }
  return plans;
}

// 会话已经删掉（或本来就不存在）后，把记录一起摘掉，避免下次重复处理。
function forgetSessions(dataDir, taskId, sessionIds) {
  const key = text(taskId);
  const drop = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(text).filter(Boolean));
  if (!key || !drop.size) return readTracking(dataDir);
  const tracking = readTracking(dataDir);
  const list = (tracking.sessions[key] || []).filter(item => !drop.has(item.sessionId));
  if (list.length) tracking.sessions[key] = list;
  else delete tracking.sessions[key];
  writeTracking(dataDir, tracking);
  return tracking;
}

// 软删成功的会话登记进「回收站账本」，满 7 天后由后台永久删除。
function recordPruned(dataDir, sessionIds, at) {
  const stamp = Number(at) > 0 ? Number(at) : Date.now();
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map(text).filter(Boolean))];
  if (!ids.length) return readTracking(dataDir);
  const tracking = readTracking(dataDir);
  const known = new Set(tracking.retired.map(item => item.sessionId));
  for (const id of ids) if (!known.has(id)) tracking.retired.push({ sessionId: id, at: stamp });
  tracking.retired = tracking.retired.slice(-MAX_RETIRED);
  writeTracking(dataDir, tracking);
  return tracking;
}

// 回收站里待永久删除的会话：只给超过保留窗口的 id。
function planRetiredPurge(tracking, now, keepMs) {
  const stamp = Number(now) > 0 ? Number(now) : Date.now();
  const window = Number(keepMs) >= 0 ? Number(keepMs) : RETIRED_KEEP_MS;
  const retired = tracking && Array.isArray(tracking.retired) ? tracking.retired : [];
  return retired
    .filter(item => item && item.sessionId && stamp - Number(item.at || 0) >= window)
    .map(item => item.sessionId);
}

// 永久删除完成后把账本条目摘掉；删失败的下次再试。
function forgetRetired(dataDir, sessionIds) {
  const drop = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(text).filter(Boolean));
  if (!drop.size) return readTracking(dataDir);
  const tracking = readTracking(dataDir);
  tracking.retired = tracking.retired.filter(item => !drop.has(item.sessionId));
  writeTracking(dataDir, tracking);
  return tracking;
}

// 判断转录文本里是否有实际对话消息：忽略空行，跳过 type 为 session-meta 的
// 行；其余任何行（包括解析不了的行）都按有内容处理，宁可留着也不误删。
function classifyTranscriptText(value) {
  if (typeof value !== 'string') return 'unreadable';
  for (const line of value.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed = null;
    try { parsed = JSON.parse(line); } catch (_) { parsed = null; }
    if (parsed && typeof parsed === 'object' && parsed.type === 'session-meta') continue;
    return 'content';
  }
  return 'empty';
}

// 空壳会话：没有标题、没有自定义标题、不是后台自动化会话、未删除，
// 且转录去掉 session-meta 行后没有任何消息行（或无转录文件）。
// 读取失败（unreadable）时一律不算：宁可留着，也不能把「读不出来」当成「没有正文」。
function isEmptyShellSession(row, transcriptState, now) {
  if (!row || typeof row !== 'object') return false;
  if (text(row.title) || text(row.custom_title)) return false;
  if (Number(row.is_background_automation) === 1) return false;
  if (row.deleted_at != null && text(row.deleted_at) !== '') return false;
  if (transcriptState !== 'empty') return false;
  const createdAt = Number(row.created_at) || 0;
  const updatedAt = Number(row.updated_at) || 0;
  const stamp = Number(now) > 0 ? Number(now) : Date.now();
  if (stamp - Math.max(createdAt, updatedAt) < SHELL_MIN_AGE_MS) return false;
  return true;
}

module.exports = {
  MAX_KEEP,
  DEFAULT_KEEP,
  MAX_FAILED_KEEP,
  SHELL_MIN_AGE_MS,
  RETIRED_KEEP_MS,
  normalizeKeep,
  normalizeSettings,
  readSettings,
  writeSettings,
  readTracking,
  recordSession,
  markRunResult,
  reconcileRunning,
  planPrune,
  planAllPrune,
  forgetSessions,
  recordPruned,
  planRetiredPurge,
  forgetRetired,
  classifyTranscriptText,
  isEmptyShellSession,
};
