'use strict';

// 会话数据写的通用事务层：预检 + 操作日志 + 隔离区 + 逆序补偿。
//
// 跨 SQLite 与文件系统没有真正的事务：删会话要同时改数据库行、搬消息文件、
// 清搜索索引；同步要复制文件、插行、登记工作区、写 meta。任何一步失败都会留下
// 「行没了文件还在」「文件没了行还在」「空间登记了一半」的中间状态。
//
// 这里的做法是：
//   1. 动手前跑只读预检（preflight），不过就一个字节都不写；
//   2. 动手前把「要改的东西」记进操作日志：待删的原始行、要搬走的文件位置、
//      本次新建的对象、要覆盖的 meta；
//   3. 失败按逆序补偿：行按快照写回、文件从隔离区搬回、新建的删掉；
//   4. 补偿也失败时落 recovery 锁，挡住后续写入，直到用户恢复或重试补偿。
//
// 模块只做文件与日志，数据库/文件搬运由调用方注入 handlers，方便单元测试。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const OPS_DIR_NAME = 'session-ops';
const JOURNAL_VERSION = 1;
const RECOVERY_FILE = 'recovery.json';
const LAST_DELETE_FILE = 'last-delete.json';

// 只允许向前推进；RECOVERY_REQUIRED 是终点，只能靠用户/恢复流程清除。
const STAGES = {
  PREPARED: 'PREPARED',
  APPLYING: 'APPLYING',
  COMMITTED: 'COMMITTED',
  ROLLING_BACK: 'ROLLING_BACK',
  ROLLED_BACK: 'ROLLED_BACK',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
};

const ACTIVE_STAGES = new Set([STAGES.APPLYING, STAGES.ROLLING_BACK, STAGES.RECOVERY_REQUIRED]);

function text(value) {
  return value == null ? '' : String(value).trim();
}

function opsDir(dataDir) {
  const root = text(dataDir);
  if (!root) throw new Error('缺少会话操作数据目录');
  return path.join(root, OPS_DIR_NAME);
}

function ensureOpsDir(dataDir) {
  const dir = opsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function journalPath(dataDir, id) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(text(id))) throw new Error('无效的操作标识');
  return path.join(opsDir(dataDir), 'op-' + id + '.json');
}

function recoveryPath(dataDir) {
  return path.join(opsDir(dataDir), RECOVERY_FILE);
}

function committedMarkerPath(dataDir, id) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(text(id))) throw new Error('无效的操作标识');
  return path.join(opsDir(dataDir), 'committed-' + id + '.json');
}

function lastDeletePath(dataDir) {
  return path.join(opsDir(dataDir), LAST_DELETE_FILE);
}

function newOperationId() {
  try { return crypto.randomUUID(); }
  catch (_) { return crypto.randomBytes(16).toString('hex'); }
}

function writeJsonAtomic(file, value) {
  replaceFileWithRetry(file, JSON.stringify(value), 0o600);
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function removeQuietly(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
}

// 删除并确认目标确实已不存在；清理失败时由调用方决定保留哪一侧的恢复锚点。
function tryRemove(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
  try { fs.lstatSync(target); return false; }
  catch (error) { return !!(error && error.code === 'ENOENT'); }
}

// ---------------------------------------------------------------------------
// 预检
// ---------------------------------------------------------------------------

// 只读或可回收的检查项。每项返回 { name, ok, error }，绝不写数据。
async function checkTableColumns(query, table, columns) {
  const name = '表结构 ' + table;
  try {
    const rows = await query('PRAGMA table_info(' + table + ');');
    if (!Array.isArray(rows) || !rows.length) {
      return { name, ok: false, error: '缺少数据表 ' + table + ' 客户端版本可能已变化' };
    }
    const have = new Set(rows.map((row) => String(row && row.name || '')));
    const missing = (columns || []).filter((column) => !have.has(column));
    if (missing.length) {
      return { name, ok: false, error: table + ' 缺少列 ' + missing.join(', ') + ' 客户端版本可能已变化' };
    }
    return { name, ok: true };
  } catch (error) {
    return { name, ok: false, error: '无法读取 ' + table + ' 结构: ' + (error && error.message || error) };
  }
}

// 预检必须非破坏：不创建目录，只在目录已存在时试写一个临时文件并清理。
async function checkWritableDir(dir) {
  const name = '目标目录可写';
  const target = text(dir);
  if (!target) return { name, ok: false, error: '缺少目标目录' };
  let stats;
  try {
    stats = await fs.promises.stat(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { name, ok: false, error: '目标目录不存在 请先创建目录' };
    return { name, ok: false, error: '目标目录不可访问: ' + (error && error.message || error) };
  }
  if (!stats.isDirectory()) return { name, ok: false, error: '目标路径不是目录' };
  const probe = path.join(target, '.wbs-preflight-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  try {
    await fs.promises.writeFile(probe, 'ok', { mode: 0o600 });
    return { name, ok: true };
  } catch (error) {
    return { name, ok: false, error: '目标目录不可写: ' + (error && error.message || error) };
  } finally {
    try { await fs.promises.unlink(probe); } catch (_) {}
  }
}

async function checkFreeBytes(dir, neededBytes) {
  const name = '磁盘剩余空间';
  const needed = Number(neededBytes);
  if (!Number.isFinite(needed) || needed <= 0) return { name, ok: true };
  try {
    const stats = await fs.promises.statfs(text(dir));
    const free = Number(stats.bsize) * Number(stats.bavail);
    if (!Number.isFinite(free) || free <= 0) return { name, ok: true };
    if (free < needed) {
      const mb = (value) => Math.ceil(value / 1024 / 1024) + ' MB';
      return { name, ok: false, error: '磁盘剩余 ' + mb(free) + ' 本次至少需要 ' + mb(needed) };
    }
    return { name, ok: true };
  } catch (_) {
    // 平台不支持 statfs 时不能把检查本身变成阻断。
    return { name, ok: true };
  }
}

// 上一次操作补偿失败留下的锁：所有写接口都必须先过这一关。
function checkNoRecoveryLock(dataDir) {
  const name = '恢复状态';
  const lock = readRecovery(dataDir);
  if (lock) return { name, ok: false, error: '上次操作未完成回滚 请先恢复或重试补偿 ' + (lock.error || lock.kind || '') };
  const errors = scanJournalErrors(dataDir);
  if (errors.length) return { name, ok: false, error: '会话操作日志损坏或不可读 请先恢复 ' + errors.join(' ') };
  return { name, ok: true };
}

async function preflight(checks) {
  const list = Array.isArray(checks) ? checks.filter(Boolean) : [];
  const results = await Promise.all(list.map((check) => Promise.resolve().then(check).catch((error) => ({
    name: '预检',
    ok: false,
    error: String(error && error.message || error),
  }))));
  // 检查函数漏了 return 时会得到 undefined。以前只有 failed 里保留它，调用方读
  // failed[0].error 就抛 TypeError，日志与用户看到的都变成「reading 'error'」。
  // 这里统一补成 @preflight:undefined，调用方永远拿到可读的失败对象。
  const normalized = results.map((item) => {
    if (!item || typeof item !== 'object') {
      return { name: '预检', ok: false, error: '@preflight:undefined' };
    }
    if (item.ok === true) return item;
    return { ...item, name: String(item.name || '预检'), ok: false, error: String(item.error || '@preflight:no-error') };
  });
  const failed = normalized.filter((item) => item.ok !== true);
  return { ok: failed.length === 0, checks: normalized, failed };
}

// ---------------------------------------------------------------------------
// 恢复锁
// ---------------------------------------------------------------------------

function readRecovery(dataDir) {
  let raw;
  try {
    raw = fs.readFileSync(recoveryPath(dataDir), 'utf8');
  } catch (error) {
    // 只有确实不存在才算无锁；权限、占用等读取失败必须 fail-closed。
    if (error && error.code === 'ENOENT') return null;
    return { corrupted: true, error: '恢复锁文件不可读 已按锁定处理' };
  }
  try {
    const value = raw ? JSON.parse(raw) : null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { corrupted: true, error: '恢复锁文件无效 已按锁定处理' };
    }
    return value;
  } catch (_) {
    return { corrupted: true, error: '恢复锁文件损坏 已按锁定处理' };
  }
}

function writeRecovery(dataDir, value) {
  ensureOpsDir(dataDir);
  writeJsonAtomic(recoveryPath(dataDir), value);
  return value;
}

function clearRecovery(dataDir) {
  removeQuietly(recoveryPath(dataDir));
}

function hasCommittedMarker(dataDir, id) {
  try {
    fs.lstatSync(committedMarkerPath(dataDir, id));
    return true;
  } catch (error) {
    // 只有明确不存在才算未提交；读取失败时按已提交处理，避免回滚已提交数据。
    return !(error && error.code === 'ENOENT');
  }
}

function writeCommittedMarker(dataDir, id) {
  const marker = committedMarkerPath(dataDir, id);
  const payload = JSON.stringify({ id, committedAt: new Date().toISOString() });
  try {
    replaceFileWithRetry(marker, payload, 0o600);
  } catch (_) {
    // 原子写失败时退化为直接写：提交标记只用于启动恢复识别，尽量保证落盘。
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, payload, 'utf8');
  }
  return marker;
}

function isCommittedJournal(dataDir, journal) {
  if (!journal) return false;
  if (journal.stage === STAGES.COMMITTED) return true;
  return hasCommittedMarker(dataDir, journal.id);
}

function cleanupCommittedJournal(dataDir, journal) {
  // 先删日志，确认日志已删除后才删提交标记；日志删不掉时必须保留标记，
  // 否则下次启动会把残留的旧 APPLYING 日志当成未完成事务回滚。
  if (tryRemove(journalPath(dataDir, journal.id))) {
    removeQuietly(committedMarkerPath(dataDir, journal.id));
  }
}

function recoveryLockFor(journal) {
  return {
    opId: journal.id,
    kind: journal.kind,
    title: journal.title,
    stage: journal.stage,
    at: Date.now(),
    error: journal.error || '上次操作未完成',
    entryIndex: journal.failedEntry,
  };
}

// ---------------------------------------------------------------------------
// 操作日志
// ---------------------------------------------------------------------------

function emptyJournal(id, kind, title) {
  return {
    version: JOURNAL_VERSION,
    id,
    kind: text(kind) || 'write',
    title: text(title),
    stage: STAGES.PREPARED,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    entries: [],
    error: '',
    failedEntry: null,
  };
}

function validateJournal(journal) {
  if (!journal || typeof journal !== 'object') throw new Error('操作日志无效');
  if (journal.version !== JOURNAL_VERSION) throw new Error('操作日志版本不受支持');
  if (!Array.isArray(journal.entries)) throw new Error('操作日志缺少步骤记录');
  if (!journal.id || !/^[A-Za-z0-9-]{8,64}$/.test(String(journal.id))) throw new Error('操作日志标识无效');
  return journal;
}

function scanJournals(dataDir) {
  const dir = opsDir(dataDir);
  let entries = [];
  try { entries = fs.readdirSync(dir); }
  catch (error) { if (error && error.code === 'ENOENT') return { journals: [], errors: [] }; throw error; }
  const journals = [];
  const errors = [];
  for (const name of entries) {
    if (!/^op-[A-Za-z0-9-]{8,64}\.json$/.test(name)) continue;
    try {
      const journal = readJson(path.join(dir, name));
      if (!journal) throw new Error('日志内容为空');
      journals.push(validateJournal(journal));
    } catch (error) {
      const message = String(error && error.message || error).replace(/(?:[A-Za-z]:)?[\\/][^\s'",;)]+/g, '<path>').slice(0, 200);
      errors.push({ name, message });
    }
  }
  journals.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return { journals, errors };
}

function scanJournalErrors(dataDir) {
  try {
    return scanJournals(dataDir).errors.map((item) => item.name + ' ' + item.message);
  } catch (_) {
    return ['操作日志目录不可读'];
  }
}

function listJournals(dataDir) {
  const scan = scanJournals(dataDir);
  if (scan.errors.length) {
    const error = new Error('会话操作日志损坏或不可读: ' + scan.errors.map((item) => item.name).join(', '));
    error.journalErrors = scan.errors;
    throw error;
  }
  return scan.journals;
}

function isPendingJournal(dataDir, journal) {
  const pending = ACTIVE_STAGES.has(journal.stage) ||
    (journal.stage === STAGES.PREPARED && Array.isArray(journal.entries) && journal.entries.length > 0);
  if (!pending) return false;
  // 有提交标记的事务已经完成，哪怕旧 APPLYING 日志还残留在磁盘上也不能回滚。
  return !hasCommittedMarker(dataDir, journal.id);
}

function hasActiveJournals(dataDir) {
  try { return listJournals(dataDir).some((journal) => isPendingJournal(dataDir, journal)); }
  catch (_) { return true; }
}

// 按当前磁盘状态同步恢复锁：有下一份待处理日志就指向它，否则确认无活跃日志后清锁；
// 日志目录不可读时 fail-closed 落 journal-error 锁，绝不清锁。
function reconcileRecoveryLock(dataDir) {
  let logs;
  try {
    logs = listJournals(dataDir);
  } catch (error) {
    return writeRecovery(dataDir, {
      kind: 'journal-error',
      title: '操作日志损坏',
      at: Date.now(),
      error: String(error && error.message || error),
    });
  }
  const next = logs.find((journal) => isPendingJournal(dataDir, journal));
  if (next) return writeRecovery(dataDir, recoveryLockFor(next));
  clearRecovery(dataDir);
  return null;
}

// 进程启动时调用：有未完成日志就进入恢复状态，避免在写了一半的数据上继续操作。
function inspectPending(dataDir, options = {}) {
  let logs;
  try {
    logs = listJournals(dataDir);
  } catch (error) {
    // 日志损坏/不可读时无法判断该补偿什么：落恢复锁挡住后续写入，并显式报错。
    const message = String(error && error.message || error);
    const existing = readRecovery(dataDir);
    const lock = existing && !existing.corrupted ? existing : writeRecovery(dataDir, {
      kind: 'journal-error',
      title: '操作日志损坏',
      at: Date.now(),
      error: message,
    });
    return { pending: [], recovery: lock, errors: (error && error.journalErrors) || [{ name: '', message }] };
  }
  // 已提交事务残留的日志（COMMITTED 写盘成功但删除失败，或写 COMMITTED 失败但
  // 独立提交标记已落盘）：启动时只清理，绝不进入回滚流程。
  const committed = logs.filter((journal) => isCommittedJournal(dataDir, journal));
  for (const journal of committed) cleanupCommittedJournal(dataDir, journal);
  const committedIds = new Set(committed.map((journal) => journal.id));
  const liveLogs = logs.filter((journal) => !committedIds.has(journal.id));
  // PREPARED 且没有任何步骤：备份前就退出了，直接清掉；有步骤则同样需要补偿。
  const stale = liveLogs.filter((journal) => journal.stage === STAGES.PREPARED && journal.entries.length === 0);
  for (const journal of stale) removeQuietly(journalPath(dataDir, journal.id));
  const pending = liveLogs.filter((journal) => isPendingJournal(dataDir, journal));
  if (!pending.length) return { pending: [], recovery: readRecovery(dataDir), errors: [] };
  // 先把 PREPARED 日志推进到 RECOVERY_REQUIRED 并落盘，再用落盘后的阶段构造恢复锁，
  // 保证锁里的 stage 与磁盘日志一致。
  if (options.keepPrepared !== true) {
    for (const journal of pending) {
      if (journal.stage === STAGES.PREPARED) {
        journal.stage = STAGES.RECOVERY_REQUIRED;
        journal.updatedAt = new Date().toISOString();
        writeJsonAtomic(journalPath(dataDir, journal.id), journal);
      }
    }
  }
  const first = pending[0];
  const existing = readRecovery(dataDir);
  let lock;
  if (existing && !existing.corrupted && !text(existing.opId) && Array.isArray(existing.created)) {
    // 导入回滚锁记录的是已创建清单，不清洗它的结构。
    lock = existing;
  } else {
    // 锁内 opId 必须指向仍然存在的待处理日志（旧日志已被删/锁过期时重建到下一份），
    // 这样多日志场景下恢复锁不会卡在已删除的 opId 上。
    const existingOpId = existing && !existing.corrupted ? text(existing.opId) : '';
    const target = (existingOpId && pending.find((journal) => journal.id === existingOpId)) || first;
    lock = writeRecovery(dataDir, recoveryLockFor(target));
  }
  return { pending, recovery: lock, errors: [] };
}

// 逆序补偿。handlers 由调用方提供：
//   deleteRows(table, rows)      按快照恢复（INSERT OR REPLACE）
//   removeCreated(table, id)     删除本次新建的行
//   removeSessionFiles(id)       删除本次新建的文件
//   restoreFiles(sessionId, dir) 从隔离区搬回
//   restoreMeta(file, content)   还原 meta/base64
async function rollbackJournal(dataDir, journal, handlers) {
  const log = validateJournal(journal);
  if (log.stage === STAGES.COMMITTED || hasCommittedMarker(dataDir, log.id)) {
    // 已提交事务禁止回滚：只清理残留日志并同步恢复锁，避免把已提交的数据复活/抹掉。
    cleanupCommittedJournal(dataDir, log);
    reconcileRecoveryLock(dataDir);
    return { ok: true, failures: [], skippedCommitted: true };
  }
  log.stage = STAGES.ROLLING_BACK;
  log.updatedAt = new Date().toISOString();
  writeJsonAtomic(journalPath(dataDir, log.id), log);
  const failures = [];
  for (let index = log.entries.length - 1; index >= 0; index -= 1) {
    const entry = log.entries[index];
    try {
      if (entry.t === 'created' && typeof handlers.removeCreated === 'function') {
        await handlers.removeCreated(entry.table, entry.id);
        if (entry.files && typeof handlers.removeSessionFiles === 'function') await handlers.removeSessionFiles(entry.id);
      } else if (entry.t === 'rows' && typeof handlers.deleteRows === 'function') {
        await handlers.deleteRows(entry.table, entry.rows || []);
      } else if (entry.t === 'files-out' && typeof handlers.restoreFiles === 'function') {
        await handlers.restoreFiles(entry.id, entry.dir);
      } else if (entry.t === 'meta' && typeof handlers.restoreMeta === 'function') {
        await handlers.restoreMeta(entry.file, entry.content, entry.existed === true);
      }
    } catch (error) {
      failures.push({ index, type: entry.t, id: entry.id || entry.table || entry.file || '', error: String(error && error.message || error) });
      log.failedEntry = { index, type: entry.t };
      break;
    }
  }
  log.updatedAt = new Date().toISOString();
  if (failures.length) {
    log.stage = STAGES.RECOVERY_REQUIRED;
    // 失败项缺失时不能让这里自己抛错：回滚阶段抛出的 TypeError 会覆盖真正的
    // 失败原因，用户与日志都只剩一句「reading 'error'」。
    const first = (failures && failures[0]) || {};
    const firstError = String(first.error || '未知失败');
    log.error = firstError;
    writeJsonAtomic(journalPath(dataDir, log.id), log);
    writeRecovery(dataDir, {
      opId: log.id,
      kind: log.kind,
      title: log.title,
      stage: log.stage,
      at: Date.now(),
      error: '回滚未完成 ' + firstError,
      entryIndex: first.index,
    });
    return { ok: false, failures };
  }
  log.stage = STAGES.ROLLED_BACK;
  writeJsonAtomic(journalPath(dataDir, log.id), log);
  removeQuietly(journalPath(dataDir, log.id));
  // 还有别的活跃日志时把恢复锁推进到下一份，否则会卡在刚删除的旧 opId 上。
  reconcileRecoveryLock(dataDir);
  return { ok: true, failures: [] };
}

// 用户点「重试补偿」：按日志再跑一次逆序补偿。成功后清除恢复锁。
async function recoverOperation(dataDir, handlers, opId) {
  let logs;
  try {
    logs = listJournals(dataDir);
  } catch (error) {
    return {
      ok: false,
      recovered: false,
      failures: [{ index: -1, type: 'journal', id: '', error: String(error && error.message || error) }],
    };
  }
  const requestedId = text(opId);
  const committed = logs.filter((journal) => isCommittedJournal(dataDir, journal));
  const committedIds = new Set(committed.map((journal) => journal.id));
  for (const journal of committed) cleanupCommittedJournal(dataDir, journal);
  const liveLogs = logs.filter((journal) => !committedIds.has(journal.id));
  const pending = liveLogs.filter((journal) => isPendingJournal(dataDir, journal));
  if (requestedId && committedIds.has(requestedId)) {
    // 指定的是已提交事务：绝不能回滚，只清理残留日志并同步恢复锁。
    reconcileRecoveryLock(dataDir);
    return { ok: true, recovered: false, skippedCommitted: true, opId: requestedId };
  }
  let target = requestedId
    ? liveLogs.find((journal) => journal.id === requestedId)
    : pending[0];
  // 锁里的旧 opId 找不到日志但仍有 pending 时回退恢复下一份，避免恢复锁卡死。
  if (!target && requestedId && pending.length) target = pending[0];
  if (!target) {
    // 找不到日志不等于没有活跃操作：仍有日志或读取失败时不能清锁。
    if (hasActiveJournals(dataDir)) {
      return {
        ok: false,
        recovered: false,
        failures: [{ index: -1, type: 'journal', id: requestedId, error: '未找到对应的操作日志 但仍有未完成操作' }],
      };
    }
    clearRecovery(dataDir);
    return { ok: true, recovered: false };
  }
  const result = await rollbackJournal(dataDir, target, handlers);
  return {
    ok: result.ok,
    recovered: !result.skippedCommitted,
    opId: target.id,
    failures: result.failures,
  };
}

// 成功后清隔离区：删除类保留最近一次（默认 24h），给一次误删挽回的机会。
function pruneQuarantine(dataDir, options = {}) {
  const retainMs = Number.isFinite(options.retainMs) ? options.retainMs : 24 * 60 * 60 * 1000;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const root = path.join(opsDir(dataDir), 'quarantine');
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return { removed: 0, kept: 0 }; }
  let last = null;
  try { last = readJson(lastDeletePath(dataDir)); } catch (_) { last = null; }
  let removed = 0, kept = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const isLast = last && last.id === entry.name;
    if (isLast && retainMs > 0 && now - Number(last.at || 0) < retainMs) { kept += 1; continue; }
    removeQuietly(dir);
    removed += 1;
  }
  return { removed, kept };
}

// ---------------------------------------------------------------------------
// 操作对象
// ---------------------------------------------------------------------------

function createOperation(options) {
  const dataDir = text(options && options.dataDir);
  if (!dataDir) throw new Error('缺少数据目录');
  const id = text(options && options.id) || newOperationId();
  const kind = text(options && options.kind) || 'write';
  const title = text(options && options.title);
  const retainMs = Number.isFinite(options && options.retainMs) ? Number(options.retainMs) : 0;
  const journal = emptyJournal(id, kind, title);
  const dir = ensureOpsDir(dataDir);
  const ownQuarantine = path.join(dir, 'quarantine', id);
  const file = journalPath(dataDir, id);
  let closed = false;

  function persist() {
    journal.updatedAt = new Date().toISOString();
    writeJsonAtomic(file, journal);
  }

  function assertOpen() {
    if (closed) throw new Error('操作已结束');
  }

  // 任何破坏性写入前调用：把阶段推进到 APPLYING，崩溃后能识别出未完成。
  function beginApply() {
    assertOpen();
    if (journal.stage !== STAGES.PREPARED) return;
    journal.stage = STAGES.APPLYING;
    persist();
  }

  function recordRows(table, rows) {
    assertOpen();
    if (!Array.isArray(rows) || !rows.length) return;
    journal.entries.push({ t: 'rows', table: text(table), rows });
    persist();
  }

  function recordCreated(table, idValue, hasFiles) {
    assertOpen();
    journal.entries.push({ t: 'created', table: text(table), id: text(idValue), files: hasFiles === true });
    persist();
  }

  // 把会话文件搬进本次操作的隔离区，返回 { dir, moved }（回滚时整目录搬回）。
  // 先落 files-out 日志再搬文件：搬运中途崩溃时，数据库行虽还在但正文已在
  // 隔离区，必须让启动恢复能按日志把文件搬回去。
  async function stageSessionFiles(idValue, removeFiles) {
    assertOpen();
    if (typeof removeFiles !== 'function') return { dir: '', moved: 0 };
    const target = path.join(ownQuarantine, text(idValue));
    const entry = { t: 'files-out', id: text(idValue), dir: target };
    journal.entries.push(entry);
    persist();
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    const moved = await removeFiles(idValue, target);
    if (!Array.isArray(moved) || !moved.length) {
      removeQuietly(target);
      const index = journal.entries.lastIndexOf(entry);
      if (index >= 0) journal.entries.splice(index, 1);
      persist();
      return { dir: '', moved: 0 };
    }
    return { dir: target, moved: moved.length };
  }

  function recordMeta(filePath, content, existed) {
    assertOpen();
    journal.entries.push({
      t: 'meta',
      file: text(filePath),
      content: Buffer.isBuffer(content) ? content.toString('base64') : String(content == null ? '' : content),
      existed: existed !== false,
      base64: true,
    });
    persist();
  }

  function commit() {
    assertOpen();
    // 一旦进入 commit，数据库提交已经完成：提交后的日志落盘与清理全是
    // best-effort，绝不抛错触发上层回滚（那会掩盖原始错误并破坏一致性）。
    closed = true;
    journal.stage = STAGES.COMMITTED;
    journal.updatedAt = new Date().toISOString();
    const warnings = [];
    let journalPending = false;
    let committedRecorded = false;
    try {
      writeJsonAtomic(file, journal);
      committedRecorded = true;
    } catch (error) {
      journalPending = true;
      warnings.push('写入提交日志失败: ' + (error && error.message || error));
    }
    if (!committedRecorded) {
      // 旧日志还停在 APPLYING：写独立提交标记，启动恢复认出标记后只清理不回滚。
      try {
        writeCommittedMarker(dataDir, id);
        committedRecorded = true;
      } catch (error) {
        warnings.push('写入提交标记失败: ' + (error && error.message || error));
      }
    }
    try {
      if (kind === 'delete' && retainMs > 0) {
        writeJsonAtomic(lastDeletePath(dataDir), { id, at: Date.now() });
        pruneQuarantine(dataDir, { retainMs });
      } else {
        removeQuietly(ownQuarantine);
        pruneQuarantine(dataDir, { retainMs: Number.isFinite(options && options.retainMs) ? options.retainMs : 0 });
      }
    } catch (error) {
      warnings.push('提交后清理失败: ' + (error && error.message || error));
    }
    if (tryRemove(file)) {
      // 日志确认删掉后才能删除提交标记；否则保留标记供下次启动识别已提交。
      removeQuietly(committedMarkerPath(dataDir, id));
    } else {
      warnings.push('清理操作日志失败');
      if (!committedRecorded) {
        try { writeCommittedMarker(dataDir, id); } catch (error) {
          warnings.push('写入提交标记失败: ' + (error && error.message || error));
        }
      }
    }
    return journalPending ? { ok: true, id, journalPending, warnings } : { ok: true, id, warnings };
  }

  async function rollback(handlers) {
    assertOpen();
    closed = true;
    return rollbackJournal(dataDir, journal, handlers);
  }

  persist();
  return {
    id,
    kind,
    title,
    dir: ownQuarantine,
    journal: () => JSON.parse(JSON.stringify(journal)),
    beginApply,
    recordRows,
    recordCreated,
    stageSessionFiles,
    recordMeta,
    commit,
    rollback,
    // 已提交的操作不可再回滚：调用方据此跳过 rollback，避免它抛出的
    // 「操作已结束」把提交后真正失败的步骤顶掉。
    isCommitted: () => closed && journal.stage === STAGES.COMMITTED,
  };
}

module.exports = {
  OPS_DIR_NAME,
  STAGES,
  opsDir,
  preflight,
  checkTableColumns,
  checkWritableDir,
  checkFreeBytes,
  checkNoRecoveryLock,
  readRecovery,
  writeRecovery,
  clearRecovery,
  inspectPending,
  listJournals,
  lastDeletePath,
  rollbackJournal,
  recoverOperation,
  pruneQuarantine,
  createOperation,
};
