'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { resolveOwnerAt } = require('./session-owner-ledger.js');

const TOKEN_FIELDS = {
  input: ['input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens'],
  output: ['output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens'],
  cacheRead: ['cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens', 'cacheTokens'],
  cacheWrite: ['cache_write_input_tokens', 'cacheWriteInputTokens', 'cache_creation_input_tokens', 'cache_write_tokens', 'prompt_cache_write_tokens', 'cacheWriteTokens', 'cachedWriteTokens'],
};

function numberField(value, fields) {
  for (const field of fields) {
    const number = Number(value && value[field]);
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return 0;
}

function positiveNumberField(value, fields) {
  for (const field of fields) {
    const number = Number(value && value[field]);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

function cacheReadField(value) {
  const flat = positiveNumberField(value, TOKEN_FIELDS.cacheRead);
  if (flat) return flat;
  const promptDetails = value && value.prompt_tokens_details;
  const promptCached = promptDetails && typeof promptDetails === 'object'
    ? positiveNumberField(promptDetails, ['cached_tokens']) : 0;
  if (promptCached) return promptCached;
  const inputDetails = value && value.inputTokensDetails;
  if (Array.isArray(inputDetails)) {
    for (const detail of inputDetails) {
      const cached = positiveNumberField(detail, ['cached_tokens']);
      if (cached) return cached;
    }
  }
  return 0;
}

function cacheWriteField(value) {
  return positiveNumberField(value, TOKEN_FIELDS.cacheWrite);
}

function cacheWriteForRecord(record, selectedUsage) {
  const selected = cacheWriteField(selectedUsage);
  if (selected) return selected;
  const candidates = [
    record && record.message && record.message.usage,
    record && record.providerData && record.providerData.usage,
    record && record.usage,
    record && record.providerData && record.providerData.rawUsage,
  ];
  for (const candidate of candidates) {
    const value = cacheWriteField(candidate);
    if (value) return value;
  }
  return 0;
}

function tokenTotal(input, output, cacheWrite) {
  return (Number(input) || 0) + (Number(output) || 0) + (Number(cacheWrite) || 0);
}

function findUsage(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  const hasUsage = Object.values(TOKEN_FIELDS).some((fields) => fields.some((field) => value[field] !== undefined));
  if (hasUsage) return value;
  for (const child of Object.values(value)) {
    const found = findUsage(child, depth + 1);
    if (found) return found;
  }
  return null;
}

function findText(value, fields, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return '';
  for (const field of fields) {
    if (typeof value[field] === 'string' && value[field].trim()) return value[field].trim();
  }
  for (const child of Object.values(value)) {
    const found = findText(child, fields, depth + 1);
    if (found) return found;
  }
  return '';
}

function walkJsonl(root, maxFiles = 5000) {
  const out = [];
  function walk(dir) {
    if (out.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name === 'subagents' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  // Official session files live under projects; logs contain duplicate usage snapshots.
  const projects = path.join(root, 'projects');
  walk(fs.existsSync(projects) ? projects : root);
  return out;
}

function dayString(timestamp) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

function localDayString(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function timestampValue(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e12 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

const CACHE_VERSION = 11;
// 活跃热力图按最近一年取数，保留期与缓存 cutoff 都要覆盖 366 天（含闰年）。
const MAX_CACHE_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

function dateBounds(now, options = {}) {
  const days = Math.max(1, Math.min(MAX_CACHE_DAYS, Number(options.days) || 7));
  const localStart = new Date(now); localStart.setHours(0, 0, 0, 0);
  localStart.setDate(localStart.getDate() - (days - 1));
  const defaultSince = localStart.getTime();
  const parsedFrom = options.from ? Date.parse(options.from) : NaN;
  const parsedUntil = options.until ? Date.parse(options.until) + DAY_MS - 1 : now;
  if (options.from && !Number.isFinite(parsedFrom)) throw new Error('开始日期无效');
  if (options.until && !Number.isFinite(parsedUntil)) throw new Error('结束日期无效');
  const from = Number.isFinite(parsedFrom) ? parsedFrom : defaultSince;
  const until = Number.isFinite(parsedUntil) ? Math.min(parsedUntil, now) : now;
  if (from > until) throw new Error('开始日期不能晚于结束日期');
  if (until - from > MAX_CACHE_DAYS * DAY_MS) throw new Error('日期范围不能超过 366 天');
  return { from, until, days };
}

function parseRecords(root, options = {}) {
  const now = Number(options.now) || Date.now();
  const lowerBound = Number.isFinite(options.lowerBound) ? options.lowerBound : now - MAX_CACHE_DAYS * DAY_MS;
  const upperBound = Number.isFinite(options.upperBound) ? options.upperBound : now + 60 * 1000;
  const files = Array.isArray(options.files) ? options.files : walkJsonl(root, options.maxFiles || 5000);
  const records = [];
  let parseErrors = 0;
  let parsedLines = 0;
  const parseErrorFiles = new Set();
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    // 子智能体的正文另存在 <sessionId>/subagents/agent-*.jsonl：记录自带的是子会话 id，
    // 归属要跟父会话走，否则这段消耗既算不到模型周期额度里，也认不回账号。
    const subagentParent = options.subagentParentSession ? options.subagentParentSession(file) : '';
    if (options.skipUnchanged && options.knownFileState && options.knownFileState[relative]) {
      try {
        const stat = fs.statSync(file);
        const known = options.knownFileState[relative];
        if (Number(known.mtimeMs) === Number(stat.mtimeMs) && Number(known.size) === Number(stat.size)) continue;
      } catch (_) { continue; }
    }
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    const occurrences = new Map();
    let lines;
    try { lines = options.readRecords ? options.readRecords(text).map(record => JSON.stringify(record)) : text.split(/\r?\n/); }
    catch (_) { parseErrors++; parseErrorFiles.add(relative); continue; }
    for (const line of lines) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch (_) {
        // Only object-like lines are likely structured records. WorkBuddy may
        // place plain text, stack traces, or array annotations in the same file.
        if (options.legacyParseErrors ? /^\s*[\[{]/.test(line) :
          /^\s*\{/.test(line) && /"(?:usage|input_tokens|output_tokens|model)"/i.test(line)) {
          parseErrors++;
          parseErrorFiles.add(relative);
        }
        continue;
      }
      if (!record || typeof record !== 'object' || record.isSnapshotUpdate) continue;
      const usage = findUsage(record.message && record.message.usage) || findUsage(record.providerData && record.providerData.usage) || findUsage(record);
      if (!usage) continue;
      const timestamp = timestampValue(record.timestamp || record.created_at || record.createdAt || record.startedAt || usage.timestamp, now);
      if (!Number.isFinite(timestamp) || timestamp < lowerBound || timestamp > upperBound) continue;
      const input = numberField(usage, TOKEN_FIELDS.input);
      const output = numberField(usage, TOKEN_FIELDS.output);
      const cacheRead = cacheReadField(usage);
      const cacheWrite = cacheWriteForRecord(record, usage);
      if (!(input || output || cacheRead || cacheWrite)) continue;
      const model = findText(record, ['model', 'modelName', 'model_id', 'modelId']) || findText(usage, ['model', 'modelName', 'model_id', 'modelId']);
      const account = findText(record, ['accountUid', 'accountId', 'uid', 'userId']) || findText(usage, ['accountUid', 'accountId', 'uid', 'userId']);
      // 同一次请求的账单 ID：积分记录里带着真实账号，用来做记录级归属。
      const requestId = findText(record, ['conversationRequestId', 'conversation_request_id', 'requestId', 'request_id'])
        || findText(usage, ['conversationRequestId', 'requestId', 'request_id']);
      // Imports/copies preserve the entire JSONL row. Hash the whole record,
      // not just requestId or token totals: a request can have multiple usage
      // rows, and different calls can have identical token counts. Only the
      // digest and usage metadata enter the cache; never persist message text.
      const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
      const occurrence = (occurrences.get(digest) || 0) + 1;
      occurrences.set(digest, occurrence);
      records.push({
        key: digest + ':' + occurrence,
        file: relative,
        sourceSession: (subagentParent || ['sessionId', 'conversationId', 'session_id', 'conversation_id']
          .map(field => record[field]).find(value => typeof value === 'string' && value.trim()) || (options.sourceSession && options.sourceSession(file)) || '').trim(),
        timestamp,
        requestId,
        model: model || '',
        account: account || '',
        input,
        output,
        cacheRead,
        cacheWrite,
        calls: 1,
      });
      parsedLines++;
    }
  }
  return { records, files: files.length, parsedLines, parseErrors, parseErrorFiles: Array.from(parseErrorFiles) };
}

function sessionAccount(options, id) {
  const accounts = options.sessionAccounts;
  return String((accounts instanceof Map ? accounts.get(id) : accounts && accounts[id]) || '').trim();
}

// 会话归属时间段由 credit-usage-store 维护：切号会改写 sessions.user_id，
// 只有这里记录的「当时属于哪个账号」才是历史事实。
function ownerPeriodsOf(options, id) {
  const periods = options.ownerPeriods;
  if (!periods || !id) return null;
  const list = periods instanceof Map ? periods.get(id) : periods[id];
  return Array.isArray(list) && list.length ? list : null;
}

// 自动同步的 lineage 记下了同一段会话曾属于哪些账号。只有唯一账号时才算证据；
// 多账号说明这是跨账号副本，不能据此刻意挑一个。
function lineageOwnerOf(options, id) {
  if (!id) return '';
  const owners = options.lineageOwners;
  if (!owners) return '';
  const list = owners instanceof Map ? owners.get(id) : owners[id];
  const uids = Array.isArray(list) ? Array.from(new Set(list.map((uid) => String(uid || '').trim()).filter(Boolean))) : [];
  return uids.length === 1 ? uids[0] : '';
}

// 请求级归属：积分记录里的 uid 是「这次请求当时用的账号」，服务端写入，
// 与 sessions.user_id 无关。共享池迁移改写会话归属时它不会被改，因此这是
// 比会话归属更强的证据；命中就直接采用，不再往下推断。
function requestOwnerOf(options, requestId) {
  if (!requestId) return '';
  const owners = options.requestOwners;
  if (!owners) return '';
  const uid = owners instanceof Map ? owners.get(requestId) : owners[requestId];
  return String(uid || '').trim();
}

// 归属时间段是历史证据：命中就按当时的账号算，没命中也不许退回当前归属——
// 「有归属记录但时间不在覆盖范围内」等于未知，必须记成未归属。
function resolveSessionOwner(options, sessionId, timestamp) {
  const periods = ownerPeriodsOf(options, sessionId);
  if (!periods) return { account: '', decided: false };
  return { account: resolveOwnerAt(periods, timestamp), decided: true };
}

function distinctRecords(records, options = {}) {
  const accountIds = new Set((options.accountOptions || [])
    .map(item => String(item && (item.uid || item.account) || '').trim()).filter(Boolean));
  const distinct = new Map();
  for (const record of records) {
    // Resolve owners on every scan, including cache hits. An imported row's
    // session ID still refers to its source, whereas newly appended rows refer
    // to the destination. Missing/ambiguous provenance must not invent usage
    // for whichever account happens to own the first copy in directory order.
    let account = record.account;
    let decided = false;
    // 请求级证据优先：同一次请求在账单里只有一个账号，与哪份会话副本先被读到无关。
    if (!account && record.requestId) {
      const owner = requestOwnerOf(options, record.requestId);
      if (owner) { account = owner; decided = true; }
    }
    if (!account && record.sourceSession) {
      const resolved = resolveSessionOwner(options, record.sourceSession, record.timestamp);
      account = resolved.account;
      decided = resolved.decided;
    }
    if (!account && !decided && record.sourceSession) {
      account = sessionAccount(options, record.sourceSession) || lineageOwnerOf(options, record.sourceSession);
    }
    if (!account && !decided && !record.sourceSession) {
      const basename = path.posix.basename(record.file, '.jsonl');
      const resolved = resolveSessionOwner(options, basename, record.timestamp);
      account = resolved.account;
      decided = resolved.decided;
      if (!account && !decided) {
        account = sessionAccount(options, basename);
        if (!account) account = record.file.split('/').map(part => part.replace(/\.jsonl$/i, ''))
          .find(part => accountIds.has(part)) || '';
        if (!account) account = lineageOwnerOf(options, basename);
      }
    }
    let item = distinct.get(record.key);
    if (!item) {
      item = { record, accounts: new Set() };
      distinct.set(record.key, item);
    }
    // Undated legacy rows use scan time as a fallback. Prefer the earliest
    // cached observation so importing them later does not move usage to today.
    if (record.timestamp < item.record.timestamp) item.record = record;
    if (account) item.accounts.add(account);
  }
  // Occurrence indices preserve multiple equal rows in one original file;
  // matching occurrences in other files are copies, not extra model calls.
  return Array.from(distinct.values(), ({ record, accounts }) => ({
    ...record, account: accounts.size === 1 ? accounts.values().next().value : '',
  }));
}

function cacheFile(root, options = {}) {
  return options.cacheFile || path.join(root, '.workdaddy-token-stats-cache.json');
}

function readCache(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || value.version !== CACHE_VERSION || !Array.isArray(value.historicalBuckets) || !value.todayFiles || typeof value.todayFiles !== 'object') return null;
    if (Object.values(value.todayFiles).some(item => !item || !Array.isArray(item.entries))) return null;
    return value;
  } catch (_) { return null; }
}

function usableCache(cache, now) {
  return !!cache && Number.isFinite(cache.generatedAt) && cache.generatedAt <= now &&
    Number.isFinite(cache.cutoff) && cache.cutoff <= dateBounds(now, { days: MAX_CACHE_DAYS }).from &&
    cache.timezone === Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function tokenStatsCacheReady(root, options = {}) {
  return usableCache(readCache(cacheFile(root, options)), Number(options.now) || Date.now());
}

function writeCache(file, payload) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) { return false; /* cache failure must not break statistics */ }
}

function aggregateRecords(records, options = {}) {
  const now = Number(options.now) || Date.now();
  const bounds = dateBounds(now, options);
  const accountFilter = String(options.account || '').trim();
  const modelFilter = String(options.model || '').trim();
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  const byDay = new Map();
  const byModel = new Map();
  const byAccount = new Map();
  const unattributed = { total: 0, calls: 0 };
  for (const record of records) {
    if (!record || record.timestamp < bounds.from || record.timestamp > bounds.until) continue;
    if (accountFilter && record.account !== accountFilter) continue;
    if (modelFilter && record.model !== modelFilter) continue;
    const values = { input: Number(record.input) || 0, output: Number(record.output) || 0, cacheRead: Number(record.cacheRead) || 0, cacheWrite: Number(record.cacheWrite) || 0, total: tokenTotal(record.input, record.output, record.cacheWrite), calls: Number(record.calls) || 1 };
    for (const key of Object.keys(totals)) totals[key] += values[key];
    const day = localDayString(record.timestamp);
    if (day) {
      const row = byDay.get(day) || { day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) row[key] += values[key];
      byDay.set(day, row);
    }
    if (record.model) {
      const row = byModel.get(record.model) || { model: record.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) row[key] += values[key];
      byModel.set(record.model, row);
    }
    if (record.account) {
      const row = byAccount.get(record.account) || { account: record.account, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) row[key] += values[key];
      byAccount.set(record.account, row);
    } else {
      // 归属不明也要如实计数：饼图只有「已归属」时，把未归属部分藏起来会
      // 让单个账号看起来占满了全部用量。
      unattributed.total += values.total;
      unattributed.calls += values.calls;
    }
  }
  const accountOptions = Array.isArray(options.accountOptions) ? options.accountOptions : [];
  for (const account of accountOptions) {
    const uid = String(account && (account.uid || account.account) || '').trim();
    if (!uid) continue;
    if (!byAccount.has(uid)) byAccount.set(uid, { account: uid, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, nickname: account.nickname || '' });
    else if (account.nickname) byAccount.get(uid).nickname = account.nickname;
  }
  return {
    source: options.source || 'local-workbuddy-jsonl',
    since: bounds.from,
    until: bounds.until,
    totals,
    daily: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
    models: Array.from(byModel.values()).sort((a, b) => b.total - a.total),
    accounts: Array.from(byAccount.values()).sort((a, b) => b.total - a.total),
    unattributed,
  };
}

function aggregateBuckets(records) {
  const buckets = new Map();
  for (const record of records || []) {
    const day = localDayString(record.timestamp);
    if (!day) continue;
    const account = String(record.account || '');
    const model = String(record.model || '');
    const key = day + '\u0000' + account + '\u0000' + model;
    const bucket = buckets.get(key) || { day, account, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
    bucket.input += Number(record.input) || 0;
    bucket.output += Number(record.output) || 0;
    bucket.cacheRead += Number(record.cacheRead) || 0;
    bucket.cacheWrite += Number(record.cacheWrite) || 0;
    bucket.calls += Number(record.calls) || 1;
    buckets.set(key, bucket);
  }
  return Array.from(buckets.values());
}

function aggregateCachedBuckets(buckets, options = {}) {
  const now = Number(options.now) || Date.now();
  const bounds = dateBounds(now, options);
  const accountFilter = String(options.account || '').trim();
  const modelFilter = String(options.model || '').trim();
  const firstDay = localDayString(bounds.from);
  const lastDay = localDayString(bounds.until);
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  const byDay = new Map();
  const byModel = new Map();
  const byAccount = new Map();
  const dailyBreakdown = [];
  const unattributed = { total: 0, calls: 0 };
  for (const bucket of buckets || []) {
    if (!bucket || !bucket.day) continue;
    if (bucket.day < firstDay || bucket.day > lastDay) continue;
    if (accountFilter && String(bucket.account || '') !== accountFilter) continue;
    if (modelFilter && String(bucket.model || '') !== modelFilter) continue;
    const values = {
      input: Number(bucket.input) || 0,
      output: Number(bucket.output) || 0,
      cacheRead: Number(bucket.cacheRead) || 0,
      cacheWrite: Number(bucket.cacheWrite) || 0,
      total: tokenTotal(bucket.input, bucket.output, bucket.cacheWrite),
      calls: Number(bucket.calls) || 0,
    };
    for (const key of Object.keys(totals)) totals[key] += values[key];
    const day = String(bucket.day);
    dailyBreakdown.push({ day, account: String(bucket.account || ''), model: String(bucket.model || ''), ...values });
    const dayRow = byDay.get(day) || { day, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
    for (const key of Object.keys(values)) dayRow[key] += values[key];
    byDay.set(day, dayRow);
    if (bucket.model) {
      const modelRow = byModel.get(bucket.model) || { model: bucket.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) modelRow[key] += values[key];
      byModel.set(bucket.model, modelRow);
    }
    if (bucket.account) {
      const accountRow = byAccount.get(bucket.account) || { account: bucket.account, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
      for (const key of Object.keys(values)) accountRow[key] += values[key];
      byAccount.set(bucket.account, accountRow);
    } else {
      unattributed.total += values.total;
      unattributed.calls += values.calls;
    }
  }
  const accountOptions = Array.isArray(options.accountOptions) ? options.accountOptions : [];
  for (const account of accountOptions) {
    const uid = String(account && (account.uid || account.account) || '').trim();
    if (!uid) continue;
    if (!byAccount.has(uid)) byAccount.set(uid, { account: uid, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, nickname: account.nickname || '' });
    else if (account.nickname) byAccount.get(uid).nickname = account.nickname;
  }
  return {
    source: options.source || 'local-workbuddy-jsonl', since: bounds.from, until: bounds.until, totals,
    daily: Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)),
    dailyBreakdown: dailyBreakdown.sort((a, b) => a.day.localeCompare(b.day) || a.account.localeCompare(b.account) || a.model.localeCompare(b.model)),
    models: Array.from(byModel.values()).sort((a, b) => b.total - a.total),
    accounts: Array.from(byAccount.values()).sort((a, b) => b.total - a.total),
    unattributed,
  };
}

function scanTokenStatsCached(root, options = {}) {
  const now = Number(options.now) || Date.now();
  // Always cache the complete retained range, independent of the UI filter.
  // Keep per-file usage metadata until cross-file deduplication. Daily buckets
  // alone discard identity and cannot distinguish imported historical copies.
  const cutoff = dateBounds(now, { days: MAX_CACHE_DAYS }).from;
  const file = cacheFile(root, options);
  const cache = readCache(file);
  const hadValidCache = usableCache(cache, now);
  const currentFiles = Array.isArray(options.files) ? options.files : walkJsonl(root, options.maxFiles || 5000);
  const todayFiles = {};
  // A scan that reuses every cached file changes nothing on disk, so rewriting
  // the (often multi-megabyte) cache only costs time. Skip it then: the cutoff
  // may stay older than today's, which is still within the retained range.
  let changed = !hadValidCache;
  let parsedLines = 0, parseErrors = 0;
  const parseErrorFiles = new Set();
  for (const currentFile of currentFiles) {
    const relative = path.relative(root, currentFile).split(path.sep).join('/');
    let stat;
    try { stat = fs.statSync(currentFile); } catch (_) { continue; }
    const known = hadValidCache && cache.todayFiles[relative];
    let item;
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) {
      item = known;
    } else {
      const parsed = parseRecords(root, { ...options, now, lowerBound: cutoff, upperBound: now,
        files: [currentFile] });
      item = { mtimeMs: stat.mtimeMs, size: stat.size, entries: parsed.records,
        parsedLines: parsed.parsedLines, parseErrors: parsed.parseErrors, parseErrorFiles: parsed.parseErrorFiles };
      changed = true;
    }
    item.entries = item.entries.filter(entry => entry.timestamp >= cutoff);
    todayFiles[relative] = item;
    parsedLines += item.parsedLines || 0;
    parseErrors += item.parseErrors || 0;
    for (const errorFile of item.parseErrorFiles || []) parseErrorFiles.add(errorFile);
  }
  if (hadValidCache) {
    // A file may also appear or disappear while the scan runs.
    const previousKeys = Object.keys(cache.todayFiles);
    if (previousKeys.length !== Object.keys(todayFiles).length ||
        previousKeys.some((key) => !todayFiles[key])) changed = true;
  }
  const records = Object.values(todayFiles).flatMap(item => item.entries);
  const buckets = aggregateBuckets(distinctRecords(records, options));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cacheReady = !changed && cache.cutoff === cutoff && cache.timezone === timezone
    ? true : writeCache(file, { version: CACHE_VERSION, generatedAt: now, cutoff,
      timezone, historicalBuckets: [], todayFiles });
  const stats = aggregateCachedBuckets(buckets, { ...options, now });
  return { ...stats, files: currentFiles.length, parsedLines, parseErrors,
    parseErrorFiles: Array.from(parseErrorFiles), cached: hadValidCache, cacheHit: hadValidCache,
    cacheReady, cacheGeneratedAt: hadValidCache ? cache.generatedAt : now };
}

// 额度反推要的是任意 24 小时窗口的 token 消耗，不是自然日：单独按时间窗扫一遍
// 原始记录（带缓存的按日聚合切不出小时粒度）。子智能体的 jsonl 也要算进来，
// 它们记在父会话目录的 subagents/ 下，归属跟随父会话。
function walkJsonlWindow(root, maxFiles = 5000) {
  const out = [];
  function walk(dir) {
    if (out.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  const projects = path.join(root, 'projects');
  walk(fs.existsSync(projects) ? projects : root);
  return out;
}

function subagentParentSessionOf(file) {
  const parts = String(file || '').split(/[\\/]/);
  const index = parts.lastIndexOf('subagents');
  return index > 0 ? parts[index - 1] : '';
}

// 额度反推按 24 小时窗口轮询扫描，daemon 循环里会反复读取同一批未变化的
// JSONL。按 mtime + size 缓存每个文件已解析的记录，未变化直接复用；文件
// 变更、删除时自动失效，避免每次窗口查询都把全部 JSONL 重读一遍。
const TOKEN_WINDOW_CACHE_LIMIT = 1024;
const tokenWindowFileCache = new Map();

function tokenWindowCacheGet(key, stat) {
  const cached = tokenWindowFileCache.get(key);
  if (!cached) return null;
  if (Number(cached.mtimeMs) !== Number(stat.mtimeMs) || Number(cached.size) !== Number(stat.size)) {
    tokenWindowFileCache.delete(key);
    return null;
  }
  tokenWindowFileCache.delete(key);
  tokenWindowFileCache.set(key, cached);
  return cached;
}

function tokenWindowCacheSet(key, stat, parsed) {
  tokenWindowFileCache.delete(key);
  tokenWindowFileCache.set(key, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    entries: parsed.records,
    parsedLines: parsed.parsedLines || 0,
    parseErrors: parsed.parseErrors || 0,
    parseErrorFiles: parsed.parseErrorFiles || [],
  });
  while (tokenWindowFileCache.size > TOKEN_WINDOW_CACHE_LIMIT) {
    const oldest = tokenWindowFileCache.keys().next().value;
    if (oldest === undefined) break;
    tokenWindowFileCache.delete(oldest);
  }
}

function scanTokenWindow(root, options = {}) {
  const from = Number(options.from);
  const to = Number(options.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return { models: [], total: 0 };
  const now = Number(options.now) || Date.now();
  const files = Array.isArray(options.files) ? options.files : walkJsonlWindow(root, options.maxFiles || 5000);
  const cacheable = typeof options.readRecords !== 'function';
  const records = [];
  for (const file of files) {
    let stat;
    try { stat = fs.statSync(file); } catch (_) {
      tokenWindowFileCache.delete(root + '\u0000' + file);
      continue;
    }
    const cacheKey = root + '\u0000' + file;
    if (cacheable) {
      const cached = tokenWindowCacheGet(cacheKey, stat);
      if (cached) {
        for (const entry of cached.entries) records.push(entry);
        continue;
      }
    }
    const parsed = parseRecords(root, {
      ...options,
      now,
      lowerBound: 0,
      upperBound: Number.MAX_SAFE_INTEGER,
      files: [file],
      subagentParentSession: subagentParentSessionOf,
    });
    if (cacheable) tokenWindowCacheSet(cacheKey, stat, parsed);
    for (const entry of parsed.records) records.push(entry);
  }
  const deduped = distinctRecords(records, options).filter(
    (record) => record.timestamp >= from && record.timestamp < to);
  const accountFilter = String(options.account || '').trim();
  const byModel = new Map();
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  for (const record of deduped) {
    if (accountFilter && record.account !== accountFilter) continue;
    const total = tokenTotal(record.input, record.output, record.cacheWrite);
    if (!(total > 0)) continue;
    totals.input += Number(record.input) || 0;
    totals.output += Number(record.output) || 0;
    totals.cacheRead += Number(record.cacheRead) || 0;
    totals.cacheWrite += Number(record.cacheWrite) || 0;
    totals.total += total;
    totals.calls += 1;
    const model = String(record.model || '');
    if (!model) continue;
    const row = byModel.get(model) || { model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
    row.input += Number(record.input) || 0;
    row.output += Number(record.output) || 0;
    row.cacheRead += Number(record.cacheRead) || 0;
    row.cacheWrite += Number(record.cacheWrite) || 0;
    row.total += total;
    row.calls += 1;
    byModel.set(model, row);
  }
  return {
    models: Array.from(byModel.values()).sort((a, b) => b.total - a.total),
    total: totals.total,
    totals,
  };
}

function scanTokenStats(root, options = {}) {
  const now = Number(options.now) || Date.now();
  const bounds = dateBounds(now, options);
  const parsed = parseRecords(root, { ...options, now, lowerBound: bounds.from,
    upperBound: bounds.until, legacyParseErrors: true });
  const stats = aggregateRecords(distinctRecords(parsed.records, options), { ...options, now });
  return { ...stats, files: parsed.files, parsedLines: parsed.parsedLines, parseErrors: parsed.parseErrors };
}

// ===== 子智能体用量 =====
// 宿主把每个子智能体的完整对话写在
// <dataRoot>/projects/<project>/<sessionId>/subagents/agent-*.jsonl。
// 主消息的 usage 只汇总主对话：Token 与输出 Token 不含子智能体，积分却已经由宿主
// 并入主消息的 usage.credit。所以面板只补 Token，不补积分，避免重复计费。
const SUBAGENT_CACHE_LIMIT = 256;
const subagentFileCache = new Map();

function subagentParentRequestId(record) {
  const baggage = record && record._meta && record._meta.baggage;
  if (typeof baggage !== 'string') return '';
  const match = /(?:^|[;,])codebuddy\.conversation_request_id=([A-Za-z0-9_-]+)/.exec(baggage);
  return match ? match[1] : '';
}

function emptySubagentUsage() {
  return { runs: [], total: { runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cacheRead: 0, credit: 0, decodeMs: 0 } };
}

// 单个子智能体运行：与主对话请求级口径一致——Token = 各次调用的输入之和 + 输出之和
// （一次 API 调用算一次），速度分母取各次调用的真实解码时长（duration_ms - ttft_ms）。
function readSubagentRun(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  const cached = subagentFileCache.get(file);
  if (cached && Number(cached.mtimeMs) === Number(stat.mtimeMs) && Number(cached.size) === Number(stat.size)) {
    return cached.result;
  }
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const run = {
    id: path.basename(file, '.jsonl'),
    modelId: '',
    modelName: '',
    parentRequestId: '',
    inputTokens: 0,
    outputTokens: 0,
    tokens: 0,
    cacheRead: 0,
    credit: 0,
    calls: 0,
    steps: 0,
    decodeMs: 0,
    startedAt: 0,
    finishedAt: 0,
  };
  let lastAt = 0;
  const seenSteps = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch (_) { continue; }
    if (!record || typeof record !== 'object' || record.isSnapshotUpdate) continue;
    const provider = record.providerData || (record.message && record.message.providerData) || {};
    const usage = findUsage(record.message && record.message.usage) ||
      findUsage(record.providerData && record.providerData.usage);
    if (!usage) continue;
    const stepKey = String(provider.messageId || (provider.stepSeq != null && Number(provider.stepSeq) > 0 ? 'seq:' + provider.stepSeq : ''));
    if (stepKey) {
      // 同一次运行里可能跨越多个请求，stepSeq 在每个请求内都从 1 开始，
      // 去重键必须带上请求 id，否则后一个请求的第一步会被当成重复丢弃。
      const requestId = String(provider.conversationRequestId || provider.requestId ||
        record.conversationRequestId || record.requestId || subagentParentRequestId(record) || '');
      const dedupeKey = requestId + '\u0000' + stepKey;
      if (seenSteps.has(dedupeKey)) continue;
      seenSteps.add(dedupeKey);
    }
    const input = numberField(usage, TOKEN_FIELDS.input);
    const output = numberField(usage, TOKEN_FIELDS.output);
    const cacheRead = cacheReadField(usage);
    if (!(input || output || cacheRead)) continue;
    const timestamp = timestampValue(record.timestamp, 0);
    if (!lastAt || timestamp >= lastAt) lastAt = timestamp;
    run.inputTokens += input;
    run.outputTokens += output;
    run.cacheRead += cacheRead;
    run.steps++;
    run.calls++;
    const calls = provider.rawUsage && Array.isArray(provider.rawUsage.model_calls)
      ? provider.rawUsage.model_calls : [];
    for (const call of calls) {
      if (!call || typeof call !== 'object') continue;
      if (call.result && call.result !== 'success') continue;
      const duration = Number(call.duration_ms);
      const ttft = Number(call.time_to_first_token_ms);
      const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
      const safeTtft = Number.isFinite(ttft) && ttft > 0 ? ttft : 0;
      run.decodeMs += Math.max(0, safeDuration - safeTtft);
    }
    if (!run.modelId) run.modelId = String(provider.requestModelId || provider.model || '');
    if (!run.modelName) run.modelName = String(provider.requestModelName || provider.modelName || '');
    if (!run.parentRequestId) run.parentRequestId = subagentParentRequestId(record);
    const credit = Number(provider.rawUsage && provider.rawUsage.credit);
    if (Number.isFinite(credit) && credit > 0) run.credit += credit;
    if (timestamp > 0) {
      if (!run.startedAt || timestamp < run.startedAt) run.startedAt = timestamp;
      if (timestamp > run.finishedAt) run.finishedAt = timestamp;
    }
  }
  run.tokens = run.inputTokens + run.outputTokens;
  run.credit = Math.round(run.credit * 100) / 100;
  run.decodeMs = Math.round(run.decodeMs);
  if (subagentFileCache.size >= SUBAGENT_CACHE_LIMIT) {
    const oldest = subagentFileCache.keys().next().value;
    if (oldest) subagentFileCache.delete(oldest);
  }
  subagentFileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, result: run });
  return run;
}

// 单次同步扫描的项目目录与运行文件上限：daemon 在请求线程里同步调用，
// 不能让异常庞大的 projects 树长时间阻塞事件循环。
const SUBAGENT_MAX_PROJECT_SCANS = 64;
const SUBAGENT_MAX_RUN_FILES = 256;

function preferSubagentCopy(candidate, current) {
  const left = candidate.run;
  const right = current.run;
  if ((left.finishedAt || 0) !== (right.finishedAt || 0)) {
    return (left.finishedAt || 0) > (right.finishedAt || 0);
  }
  if ((left.tokens || 0) !== (right.tokens || 0)) return (left.tokens || 0) > (right.tokens || 0);
  if ((left.steps || 0) !== (right.steps || 0)) return (left.steps || 0) > (right.steps || 0);
  return Number(candidate.mtimeMs || 0) > Number(current.mtimeMs || 0);
}

function readSessionSubagentUsage(root, sessionId) {
  const id = String(sessionId || '').trim();
  if (!root || !id || !/^[A-Za-z0-9_-]{1,120}$/.test(id)) return emptySubagentUsage();
  let projects = [];
  try { projects = fs.readdirSync(path.join(root, 'projects'), { withFileTypes: true }); } catch (_) {
    return emptySubagentUsage();
  }
  // 同一 run.id 可能被复制到多个项目目录；保留最新、最完整的那份，
  // 不能因为先遍历到旧副本就把后来追加过的数据丢掉。
  const seen = new Map();
  let scannedFiles = 0;
  for (let projectIndex = 0; projectIndex < projects.length && projectIndex < SUBAGENT_MAX_PROJECT_SCANS; projectIndex++) {
    const project = projects[projectIndex];
    if (!project.isDirectory()) continue;
    const dir = path.join(root, 'projects', project.name, id, 'subagents');
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (scannedFiles >= SUBAGENT_MAX_RUN_FILES) break;
      if (!name.endsWith('.jsonl') || name.startsWith('.')) continue;
      scannedFiles++;
      const file = path.join(dir, name);
      const run = readSubagentRun(file);
      if (!run || !run.tokens) continue;
      const cached = subagentFileCache.get(file);
      const candidate = { run, mtimeMs: cached ? Number(cached.mtimeMs) || 0 : 0 };
      const existing = seen.get(run.id);
      if (!existing || preferSubagentCopy(candidate, existing)) seen.set(run.id, candidate);
    }
    if (scannedFiles >= SUBAGENT_MAX_RUN_FILES) break;
  }
  const runs = Array.from(seen.values(), (item) => item.run);
  runs.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const total = { runs: runs.length, calls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cacheRead: 0, credit: 0, decodeMs: 0 };
  for (const run of runs) {
    total.calls += Number(run.calls) || 0;
    total.inputTokens += run.inputTokens;
    total.outputTokens += run.outputTokens;
    total.tokens += run.tokens;
    total.cacheRead += run.cacheRead;
    total.credit += run.credit;
    total.decodeMs += Number(run.decodeMs) || 0;
  }
  total.credit = Math.round(total.credit * 100) / 100;
  return { runs, total };
}

module.exports = { tokenStatsCacheReady, scanTokenStats, scanTokenStatsCached, scanTokenWindow, findUsage, walkJsonl, dateBounds, MAX_CACHE_DAYS, readSessionSubagentUsage, readSessionRequestUsage };

// ===== 会话请求级步骤汇总（消息卡 / 小窗用） =====
// 宿主渲染层的 message.usage 只给了「最后一次输入 + 全部输出累加 + 积分」，
// 既没有每一步的输入总量，也没有实际调用次数与每步解码耗时。真正的逐次
// API 用量与 model_calls 计时在会话 JSONL 的 providerData 里。这里按请求
// （conversationRequestId）把每一步聚成：
//   calls（API 调用次数）、inputTokens（各步 prompt 之和）、outputTokens（各步 completion 之和）、
//   decodeMs（各步 duration_ms - time_to_first_token_ms 之和，即真实解码时长）。
// 与主流计费/用量口径一致：一次 API 调用算一次，Token = 各次输入 + 输出之和。
const SESSION_REQUEST_USAGE_CACHE_LIMIT = 12;
const sessionRequestUsageCache = new Map();

function emptySessionRequestUsage() {
  return {
    found: false,
    requests: [],
    total: { calls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cacheRead: 0, cacheWrite: 0, credit: 0, thinkingTokens: 0, decodeMs: 0, durationMs: 0, ttftMs: 0 },
  };
}

function findSessionTranscriptFile(root, sessionId) {
  if (!root || !sessionId || !/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) return '';
  const projects = path.join(root, 'projects');
  const candidates = [];
  const direct = path.join(projects, sessionId + '.jsonl');
  try { if (fs.statSync(direct).isFile()) candidates.push(direct); } catch (_) {}
  let entries = [];
  try { entries = fs.readdirSync(projects, { withFileTypes: true }); } catch (_) { return candidates[0] || ''; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'subagents' || entry.name.startsWith('.')) continue;
    const file = path.join(projects, entry.name, sessionId + '.jsonl');
    try { if (fs.statSync(file).isFile()) candidates.push(file); } catch (_) {}
  }
  if (!candidates.length) return '';
  if (candidates.length === 1) return candidates[0];
  let best = candidates[0];
  let bestMtime = -1;
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs > bestMtime) { bestMtime = stat.mtimeMs; best = file; }
    } catch (_) {}
  }
  return best;
}

function sessionUsageNumberField(value, fields) {
  for (const field of fields) {
    const number = Number(value && value[field]);
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return 0;
}

function sessionRequestCacheRead(usage, rawUsage) {
  const direct = cacheReadField(usage);
  if (direct) return direct;
  if (rawUsage && typeof rawUsage === 'object') {
    const raw = sessionUsageNumberField(rawUsage, ['prompt_cache_hit_tokens', 'cache_read_input_tokens', 'cached_tokens', 'promptCacheHitTokens']);
    if (raw) return raw;
    const details = rawUsage.prompt_tokens_details;
    if (details && typeof details === 'object') {
      const cached = sessionUsageNumberField(details, ['cached_tokens']);
      if (cached) return cached;
    }
  }
  return 0;
}

function sessionRequestCacheWrite(usage, rawUsage) {
  const direct = cacheWriteField(usage);
  if (direct) return direct;
  if (rawUsage && typeof rawUsage === 'object') {
    return sessionUsageNumberField(rawUsage, ['prompt_cache_write_tokens', 'cache_creation_input_tokens', 'cacheWriteInputTokens']);
  }
  return 0;
}

// 单条 JSONL 记录 → 一步调用的用量摘要；不是步骤用量行时返回 null。
function sessionRequestUsageFromRecord(record) {
  if (!record || typeof record !== 'object' || record.isSnapshotUpdate) return null;
  const provider = record.providerData && typeof record.providerData === 'object' ? record.providerData : null;
  const message = record.message && typeof record.message === 'object' ? record.message : null;
  const messageProvider = message && message.providerData && typeof message.providerData === 'object' ? message.providerData : null;
  const usage = (provider && provider.usage) || (messageProvider && messageProvider.usage) ||
    (message && message.usage) || (record.usage && typeof record.usage === 'object' ? record.usage : null);
  if (!usage) return null;
  const rawUsage = (provider && provider.rawUsage) || (messageProvider && messageProvider.rawUsage) ||
    (message && message.providerData && message.providerData.rawUsage) ||
    (record.rawUsage && typeof record.rawUsage === 'object' ? record.rawUsage : null);
  const input = sessionUsageNumberField(usage, TOKEN_FIELDS.input);
  const output = sessionUsageNumberField(usage, TOKEN_FIELDS.output);
  const cacheRead = sessionRequestCacheRead(usage, rawUsage);
  const cacheWrite = sessionRequestCacheWrite(usage, rawUsage);
  if (!(input || output || cacheRead || cacheWrite)) return null;
  const requestId = String((provider && (provider.conversationRequestId || provider.requestId)) ||
    (messageProvider && (messageProvider.conversationRequestId || messageProvider.requestId)) ||
    (message && message.extra && message.extra.conversationRequestId) ||
    record.conversationRequestId || record.requestId || record.rootRequestId || '').trim();
  if (!requestId) return null;
  const stepKey = String((provider && (provider.messageId || (provider.stepSeq != null ? 'seq:' + provider.stepSeq : ''))) ||
    (messageProvider && (messageProvider.messageId || (messageProvider.stepSeq != null ? 'seq:' + messageProvider.stepSeq : ''))) ||
    record.id || '').trim();
  if (!stepKey) return null;
  const modelId = String((provider && (provider.requestModelId || provider.model)) ||
    (messageProvider && (messageProvider.requestModelId || messageProvider.model)) ||
    record.model || '').trim();
  const modelName = String((provider && (provider.requestModelName || provider.modelName)) ||
    (messageProvider && (messageProvider.requestModelName || messageProvider.modelName)) ||
    modelId).trim();
  const creditValue = usage.credit !== undefined && usage.credit !== null ? Number(usage.credit)
    : Number(rawUsage && rawUsage.credit);
  const credit = Number.isFinite(creditValue) && creditValue > 0 ? creditValue : 0;
  // 思考 Token：单步里与 completion 并列汇报，各产品字段名不同，逐个别名探测。
  const thinkingValue =
    Number(rawUsage && rawUsage.completion_thinking_tokens) ||
    Number(usage && usage.completion_thinking_tokens) ||
    Number(usage && Array.isArray(usage.outputTokensDetails) &&
      usage.outputTokensDetails[0] && usage.outputTokensDetails[0].reasoning_tokens) ||
    Number(rawUsage && rawUsage.completion_tokens_details && rawUsage.completion_tokens_details.reasoning_tokens) ||
    0;
  const thinkingTokens = Number.isFinite(thinkingValue) && thinkingValue > 0 ? thinkingValue : 0;
  let decodeMs = 0, durationMs = 0, ttftMs = 0;
  const calls = rawUsage && Array.isArray(rawUsage.model_calls) ? rawUsage.model_calls : [];
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    if (call.result && call.result !== 'success') continue;
    const duration = Number(call.duration_ms);
    const ttft = Number(call.time_to_first_token_ms);
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const safeTtft = Number.isFinite(ttft) && ttft > 0 ? ttft : 0;
    durationMs += safeDuration;
    ttftMs += Math.min(safeTtft, safeDuration);
    decodeMs += Math.max(0, safeDuration - safeTtft);
  }
  const timestamp = timestampValue(record.timestamp || record.created_at || record.createdAt || record.startedAt, 0);
  return {
    requestId, stepKey, input, output, cacheRead, cacheWrite, credit, thinkingTokens,
    decodeMs, durationMs, ttftMs, modelId, modelName, timestamp,
  };
}

function sessionRequestUsageApplyLine(entry, line) {
  if (!line || !line.trim() || line.indexOf('usage') < 0) return;
  let record;
  try { record = JSON.parse(line); } catch (_) { return; }
  const step = sessionRequestUsageFromRecord(record);
  if (!step) return;
  // 步骤键必须带请求维度：不同请求的 stepSeq 都从 1 开始，只用 stepKey 会把
  // 后续请求的第一步误判成重复而丢弃。
  const dedupeKey = step.requestId + '\u0000' + step.stepKey;
  if (entry.steps[dedupeKey]) return;
  entry.steps[dedupeKey] = true;
  let item = entry.requests[step.requestId];
  if (!item) {
    item = entry.requests[step.requestId] = {
      requestId: step.requestId, calls: 0, inputTokens: 0, outputTokens: 0,
      cacheRead: 0, cacheWrite: 0, credit: 0, thinkingTokens: 0, decodeMs: 0, durationMs: 0, ttftMs: 0,
      modelId: '', modelName: '', firstAt: 0, lastAt: 0,
    };
  }
  item.calls += 1;
  item.inputTokens += step.input;
  item.outputTokens += step.output;
  item.cacheRead += step.cacheRead;
  item.cacheWrite += step.cacheWrite;
  item.credit += step.credit;
  item.thinkingTokens += step.thinkingTokens;
  item.decodeMs += step.decodeMs;
  item.durationMs += step.durationMs;
  item.ttftMs += step.ttftMs;
  if (step.modelId) item.modelId = step.modelId;
  if (step.modelName) item.modelName = step.modelName;
  if (step.timestamp > 0) {
    if (!item.firstAt || step.timestamp < item.firstAt) item.firstAt = step.timestamp;
    if (step.timestamp > item.lastAt) item.lastAt = step.timestamp;
  }
}

const SESSION_REQUEST_READ_CHUNK = 1024 * 1024;
const SESSION_REQUEST_HEAD_LENGTH = 64;

function sessionRequestFileHead(fd, size) {
  const length = Math.min(SESSION_REQUEST_HEAD_LENGTH, Math.max(0, Number(size) || 0));
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const count = fs.readSync(fd, buffer, 0, length, 0);
  return buffer.subarray(0, count).toString('hex');
}

function sessionRequestUsageConsumeChunk(entry, chunk) {
  if (!chunk || !chunk.length) return;
  const combined = entry.pending && entry.pending.length
    ? Buffer.concat([entry.pending, chunk]) : chunk;
  let start = 0;
  let newline = combined.indexOf(10);
  while (newline >= 0) {
    if (newline > start) sessionRequestUsageApplyLine(entry, combined.toString('utf8', start, newline));
    start = newline + 1;
    newline = combined.indexOf(10, start);
  }
  // 保留的半行拷贝成独立 Buffer：subarray 会一直引用整块读取缓冲，
  // 大文件增量读取时旧的峰值内存无法释放。
  entry.pending = start < combined.length ? Buffer.from(combined.subarray(start)) : null;
}

function readSessionRequestUsage(root, sessionId) {
  const file = findSessionTranscriptFile(root, sessionId);
  if (!file) return emptySessionRequestUsage();
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return emptySessionRequestUsage(); }
  let entry = sessionRequestUsageCache.get(file);
  let fd = null;
  try {
    if (stat.size > 0) fd = fs.openSync(file, 'r');
    const head = fd === null ? '' : sessionRequestFileHead(fd, stat.size);
    const identity = String(stat.dev) + ':' + String(stat.ino);
    const changed = !entry ||
      entry.identity !== identity ||
      stat.size < entry.offset ||
      stat.mtimeMs < entry.mtimeMs ||
      // 头部签名必须是旧签名的前缀：追加会让签名变长，只有重写/替换才会改写前缀。
      (!!entry.head && head.indexOf(entry.head) !== 0) ||
      (stat.size === entry.offset && stat.mtimeMs !== entry.mtimeMs);
    if (changed) {
      entry = {
        path: file, offset: 0, mtimeMs: stat.mtimeMs, identity, head,
        pending: null, steps: Object.create(null), requests: Object.create(null),
      };
    }
    // 命中未变化的缓存也要刷新 Map 顺序，按最近访问淘汰。
    sessionRequestUsageCache.delete(file);
    sessionRequestUsageCache.set(file, entry);
    if (fd !== null && stat.size > entry.offset) {
      let position = entry.offset;
      let remaining = stat.size - entry.offset;
      const buffer = Buffer.allocUnsafe(Math.min(SESSION_REQUEST_READ_CHUNK, remaining));
      while (remaining > 0) {
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), position);
        if (!count) break;
        position += count;
        remaining -= count;
        // 每块独立解析完整行，读取缓冲复用，不再一次性分配整段增量。
        sessionRequestUsageConsumeChunk(entry, buffer.subarray(0, count));
      }
      entry.offset = position;
      entry.mtimeMs = stat.mtimeMs;
    }
  } catch (_) {
    // 读失败保持已聚合结果，下一拍重试。
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }
  // 首次读取就失败（entry 尚未建立）时不能继续解引用，返回空摘要。
  if (!entry) return emptySessionRequestUsage();
  while (sessionRequestUsageCache.size > SESSION_REQUEST_USAGE_CACHE_LIMIT) {
    const oldest = sessionRequestUsageCache.keys().next().value;
    if (oldest === undefined) break;
    sessionRequestUsageCache.delete(oldest);
  }
  const requests = Object.values(entry.requests).sort((a, b) => (a.firstAt || 0) - (b.firstAt || 0));
  const total = { calls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, cacheRead: 0, cacheWrite: 0, credit: 0, thinkingTokens: 0, decodeMs: 0, durationMs: 0, ttftMs: 0 };
  for (const item of requests) {
    total.calls += item.calls;
    total.inputTokens += item.inputTokens;
    total.outputTokens += item.outputTokens;
    total.cacheRead += item.cacheRead;
    total.cacheWrite += item.cacheWrite;
    total.credit += item.credit;
    total.thinkingTokens += item.thinkingTokens || 0;
    total.decodeMs += item.decodeMs;
    total.durationMs += item.durationMs;
    total.ttftMs += item.ttftMs;
  }
  total.tokens = total.inputTokens + total.outputTokens;
  total.credit = Math.round(total.credit * 100) / 100;
  for (const item of requests) item.credit = Math.round(item.credit * 100) / 100;
  return { found: true, requests, total };
}
