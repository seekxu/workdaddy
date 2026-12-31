'use strict';

// 云端会话本地账本：只记录「哪次自动化在哪个账号下开过云端会话」这类元数据，
// 供跨账号保活的运行结束清理使用。绝不写官方会话数据库、绝不落 token/link/accessToken
// 等凭据；采用白名单字段 + 原子写（tmp + fsync + rename + 0600，Windows 重试）。

const fs = require('fs');
const path = require('path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const LEDGER_FILE = 'cloud-sessions.json';
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_AGE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FIELD_LENGTH = 512;
const ALLOWED_FIELDS = [
  'accountUid', 'conversationId', 'sessionId', 'model', 'stopReason', 'taskId', 'runId',
];

function cloudSessionLedgerFile(dataDir) {
  return path.join(String(dataDir || ''), LEDGER_FILE);
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text.length > MAX_FIELD_LENGTH ? text.slice(0, MAX_FIELD_LENGTH) : text;
}

function parseCreatedAt(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim();
    const numeric = Number(text);
    if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function normalizeRecord(entry, fallbackCreatedAt) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const record = { id: cleanText(source.id) };
  for (const field of ALLOWED_FIELDS) record[field] = cleanText(source[field]);
  if (!record.id) {
    const key = record.conversationId || record.sessionId || record.taskId || record.runId;
    record.id = record.accountUid && key ? `${record.accountUid}:${key}` : key;
  }
  record.createdAt = parseCreatedAt(source.createdAt, fallbackCreatedAt);
  return record;
}

function logFailure(action, error) {
  try {
    console.warn(`[cloud-session-ledger] ${action} 失败: ${error && error.message ? error.message : String(error)}`);
  } catch (_) { /* 日志本身不得影响自动化流程 */ }
}

function readEntries(dataDir) {
  try {
    const raw = fs.readFileSync(cloudSessionLedgerFile(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed
      : parsed && Array.isArray(parsed.entries) ? parsed.entries
      : parsed && Array.isArray(parsed.sessions) ? parsed.sessions : [];
    const now = Date.now();
    return list.filter((item) => item && typeof item === 'object')
      .map((item) => normalizeRecord(item, now))
      .filter((item) => item.id);
  } catch (_) {
    // 文件不存在或内容损坏时按空账本处理，绝不抛异常打断调用方。
    return [];
  }
}

function writeEntries(dataDir, entries) {
  const file = cloudSessionLedgerFile(dataDir);
  fs.mkdirSync(String(dataDir || ''), { recursive: true, mode: 0o700 });
  replaceFileWithRetry(file, JSON.stringify({ version: 1, entries }, null, 2) + '\n', 0o600);
}

function pruneOptions(options = {}) {
  const maxEntries = Number(options.maxEntries);
  const maxAgeDays = Number(options.maxAgeDays);
  const now = Number(options.now);
  return {
    maxEntries: Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : DEFAULT_MAX_ENTRIES,
    maxAgeDays: Number.isFinite(maxAgeDays) ? Math.max(0, maxAgeDays) : DEFAULT_MAX_AGE_DAYS,
    now: Number.isFinite(now) && now > 0 ? now : Date.now(),
  };
}

function pruneEntries(entries, options = {}) {
  const { maxEntries, maxAgeDays, now } = pruneOptions(options);
  const cutoff = now - maxAgeDays * DAY_MS;
  const fresh = entries.filter((item) => item && Number(item.createdAt) >= cutoff);
  fresh.sort((left, right) => Number(right.createdAt) - Number(left.createdAt) || String(left.id).localeCompare(String(right.id)));
  return fresh.slice(0, maxEntries);
}

function recordCloudSession(dataDir, entry) {
  try {
    const now = Date.now();
    const incoming = normalizeRecord(entry, now);
    if (!incoming.id) return null;
    const entries = readEntries(dataDir);
    const index = entries.findIndex((item) => item.id === incoming.id);
    let record;
    if (index >= 0) {
      // 幂等：重复记录不新增条目、不重置 createdAt；只补充后续非空字段。
      const current = entries[index];
      record = { ...current };
      for (const field of ALLOWED_FIELDS) {
        if (incoming[field]) record[field] = incoming[field];
      }
      entries[index] = record;
    } else {
      record = incoming;
      entries.push(record);
    }
    const kept = pruneEntries(entries);
    writeEntries(dataDir, kept);
    return record;
  } catch (error) {
    logFailure('recordCloudSession', error);
    return null;
  }
}

function listCloudSessions(dataDir, uid) {
  const filterUid = cleanText(uid);
  const entries = readEntries(dataDir)
    .filter((item) => !filterUid || item.accountUid === filterUid);
  entries.sort((left, right) => Number(right.createdAt) - Number(left.createdAt) || String(left.id).localeCompare(String(right.id)));
  return entries;
}

function deleteCloudSession(dataDir, id) {
  const target = cleanText(id);
  if (!target) return { removed: false };
  try {
    const entries = readEntries(dataDir);
    const kept = entries.filter((item) => item.id !== target);
    if (kept.length === entries.length) return { removed: false };
    writeEntries(dataDir, kept);
    return { removed: true };
  } catch (error) {
    logFailure('deleteCloudSession', error);
    return { removed: false, error: error && error.message ? error.message : String(error) };
  }
}

function pruneCloudSessions(dataDir, options = {}) {
  try {
    const entries = readEntries(dataDir);
    const kept = pruneEntries(entries, options);
    const removed = entries.length - kept.length;
    if (removed > 0) writeEntries(dataDir, kept);
    return { removed };
  } catch (error) {
    logFailure('pruneCloudSessions', error);
    return { removed: 0 };
  }
}

module.exports = {
  cloudSessionLedgerFile,
  recordCloudSession,
  listCloudSessions,
  deleteCloudSession,
  pruneCloudSessions,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_AGE_DAYS,
};
