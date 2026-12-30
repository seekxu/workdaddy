'use strict';

// 共享池开启去重的事务 journal 纯逻辑。
//
// 去重会同时改动会话数据库行与磁盘消息文件，进程中途退出或文件删除失败
// 都可能留下“数据库已删、附件还在”或“数据库未删、文件已删”的中间状态。
// 因此在任何破坏性写入之前先把计划原子落盘，用阶段推进记录进度；下次启动
// 看到未完成 journal 就进入恢复状态，禁止再次去重，直到用户用「恢复备份」。
//
// 本模块只做文件读写与校验，不接触数据库，方便单元测试。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { renameWithRetry } = require('./atomic-file-write.js');

const JOURNAL_FILE_NAME = 'shared-pool-journal.json';
const CORRUPT_PREFIX = 'shared-pool-journal.corrupt-';

const STAGES = [
  'PREPARED',
  'APPLYING',
  'DB_COMMITTED',
  'COMPLETED',
  'ROLLBACK_REQUIRED',
  'RECOVERY_REQUIRED',
];

// 只允许向前推进；异常分支是终点，恢复流程通过 clearJournal 直接清除。
const TRANSITIONS = {
  PREPARED: ['APPLYING', 'ROLLBACK_REQUIRED', 'RECOVERY_REQUIRED'],
  APPLYING: ['DB_COMMITTED', 'ROLLBACK_REQUIRED', 'RECOVERY_REQUIRED'],
  DB_COMMITTED: ['COMPLETED', 'ROLLBACK_REQUIRED', 'RECOVERY_REQUIRED'],
  COMPLETED: [],
  ROLLBACK_REQUIRED: [],
  RECOVERY_REQUIRED: [],
};

const FAILURE_STAGES = new Set(['ROLLBACK_REQUIRED', 'RECOVERY_REQUIRED']);

function text(value) {
  return value == null ? '' : String(value).trim();
}

function journalPath(appDataDir) {
  const root = text(appDataDir);
  if (!root) throw new Error('缺少共享池 journal 数据目录');
  return path.join(root, JOURNAL_FILE_NAME);
}

function nowIso() {
  return new Date().toISOString();
}

function newOperationId() {
  try { return crypto.randomUUID(); }
  catch (_) { return crypto.randomBytes(16).toString('hex'); }
}

function normalizeFile(file) {
  if (!file || typeof file !== 'object') return { path: '', size: 0, mtimeMs: 0, exists: false };
  const size = Number(file.size);
  const mtimeMs = Number(file.mtimeMs);
  return {
    path: typeof file.path === 'string' ? file.path : '',
    size: Number.isFinite(size) && size >= 0 ? size : 0,
    mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
    exists: file.exists === true,
  };
}

function normalizeMember(item) {
  if (!item || typeof item !== 'object') return null;
  const id = text(item.id);
  if (!id) return null;
  return { id, uid: text(item.uid), lineageId: text(item.lineageId) };
}

function normalizeRemove(item) {
  const member = normalizeMember(item);
  if (!member) return null;
  return Object.assign(member, { file: normalizeFile(item && item.file) });
}

function normalizeList(items, mapper) {
  if (!Array.isArray(items)) return [];
  return items.map(mapper).filter(Boolean);
}

// 临时文件 + rename：崩溃时要么保留旧 journal，要么得到完整的新 journal，
// 不会留下半截 JSON 让下一次启动误判。
function writeJournal(appDataDir, journal) {
  const target = journalPath(appDataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  const payload = JSON.stringify(journal, null, 2);
  try {
    let fd = null;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      try { fs.fchmodSync(fd, 0o600); } catch (_) {}
      // rename 前必须把内容刷到磁盘：否则断电后可能留下「文件已就位、内容为空」
      // 的 journal，下一次启动会把「状态未知」误判成「没有未完成的操作」。
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    }
    renameWithRetry(temp, target);
  } catch (error) {
    // open/write/fsync/rename 任一阶段失败都要清掉半成品临时文件。
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
    throw error;
  }
  // 目录项本身也要落盘，rename 才真正持久。Windows 不允许以目录为文件打开，
  // 失败一律忽略；journal 格式保持不变。
  let dirFd = null;
  try {
    dirFd = fs.openSync(path.dirname(target), 'r');
    fs.fsyncSync(dirFd);
  } catch (_) {
    // 尽力而为：目录 fsync 失败不影响已经写入的 journal。
  } finally {
    if (dirFd !== null) { try { fs.closeSync(dirFd); } catch (_) {} }
  }
  return journal;
}

function readJournal(appDataDir) {
  const target = journalPath(appDataDir);
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const wrapped = new Error('共享池去重 journal 内容损坏 无法解析');
    wrapped.code = 'EBADJOURNAL';
    wrapped.cause = error;
    throw wrapped;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !STAGES.includes(parsed.stage)) {
    const wrapped = new Error('共享池去重 journal 格式无效');
    wrapped.code = 'EBADJOURNAL';
    throw wrapped;
  }
  return parsed;
}

/**
 * 写入初始 PREPARED journal。
 *
 * plan: { backupDir, quarantineDir, operationId?, startedAt?, keep, remove, branches }
 * quarantineDir 记录被删副本的消息文件被搬去的隔离区，必须早于任何破坏性写入
 * 落盘，否则恢复备份时找不到正文。
 * remove 成员可带 file 快照；未提供时写入“文件不存在”的空快照。
 */
function startJournal(appDataDir, plan = {}) {
  const source = plan && typeof plan === 'object' ? plan : {};
  const journal = {
    operationId: text(source.operationId) || newOperationId(),
    startedAt: text(source.startedAt) || nowIso(),
    updatedAt: text(source.updatedAt) || nowIso(),
    backupDir: text(source.backupDir),
    quarantineDir: text(source.quarantineDir),
    stage: 'PREPARED',
    keep: normalizeList(source.keep, normalizeMember),
    remove: normalizeList(source.remove, normalizeRemove),
    branches: normalizeList(source.branches, normalizeMember),
    error: null,
  };
  return writeJournal(appDataDir, journal);
}

/**
 * 推进阶段。非法倒退（如 PREPARED 直接到 DB_COMMITTED、COMPLETED 之后继续
 * 推进）一律抛错，避免 journal 与实际数据状态脱节。
 */
function advanceJournal(appDataDir, stage, patch = {}) {
  const nextStage = text(stage);
  if (!STAGES.includes(nextStage)) throw new Error('共享池去重 journal 未知阶段: ' + nextStage);
  const journal = readJournal(appDataDir);
  if (!journal) throw new Error('共享池去重 journal 不存在 无法推进到 ' + nextStage);
  const allowed = TRANSITIONS[journal.stage] || [];
  if (!allowed.includes(nextStage)) {
    throw new Error('共享池去重 journal 不能从 ' + journal.stage + ' 推进到 ' + nextStage);
  }
  const next = Object.assign({}, journal, patch && typeof patch === 'object' ? patch : {}, {
    stage: nextStage,
    updatedAt: nowIso(),
  });
  return writeJournal(appDataDir, next);
}

/**
 * 标记失败阶段。error 里记录失败发生时 journal 所处阶段与消息，便于面板和
 * 启动日志给出可读原因。
 */
function markJournalFailure(appDataDir, stage, error) {
  const failureStage = text(stage);
  if (!FAILURE_STAGES.has(failureStage)) {
    throw new Error('共享池去重 journal 失败阶段无效: ' + failureStage);
  }
  const journal = readJournal(appDataDir);
  if (!journal) throw new Error('共享池去重 journal 不存在 无法标记失败');
  if (journal.stage === 'COMPLETED') throw new Error('共享池去重 journal 已完成 不能标记失败');
  if (journal.error) throw new Error('共享池去重 journal 已标记过失败 不能重复标记');
  const message = error && error.message ? error.message : String(error || '未知错误');
  const next = Object.assign({}, journal, {
    stage: failureStage,
    updatedAt: nowIso(),
    error: {
      stage: journal.stage,
      message,
      at: nowIso(),
    },
  });
  return writeJournal(appDataDir, next);
}

// 隔离出来的损坏 journal 本身就是“上次去重状态未知”的证据，只有恢复备份
// 成功后的 clearJournal 才能移除；否则下一次状态轮询会误报无需恢复。
function listCorruptJournals(appDataDir) {
  const target = journalPath(appDataDir);
  let entries = [];
  try { entries = fs.readdirSync(path.dirname(target), { withFileTypes: true }); }
  catch (_) { return []; }
  return entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(CORRUPT_PREFIX))
    .map((entry) => path.join(path.dirname(target), entry.name));
}

// 清理 journal 与 inspectJournal 隔离出来的损坏文件；恢复备份成功后调用。
function clearJournal(appDataDir) {
  const target = journalPath(appDataDir);
  let removed = false;
  try {
    fs.unlinkSync(target);
    removed = true;
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  for (const corrupt of listCorruptJournals(appDataDir)) {
    try { fs.unlinkSync(corrupt); } catch (_) {}
  }
  return removed;
}

function quarantineCorruptJournal(appDataDir, target) {
  const corrupt = path.join(
    path.dirname(target),
    CORRUPT_PREFIX + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.json'
  );
  try { renameWithRetry(target, corrupt); }
  catch (_) { return ''; }
  return corrupt;
}

function recoveryReason(journal) {
  const stage = journal && journal.stage ? journal.stage : '未知';
  const detail = journal && journal.error && journal.error.message ? ' ' + journal.error.message : '';
  return '上次共享池去重未完成 阶段 ' + stage + detail + ' 请使用恢复备份完成恢复';
}

/**
 * 检查 journal 是否需要恢复。
 *
 * 返回值 { recoveryRequired, journal, reason }：
 * - 无 journal 或 stage=COMPLETED：false（COMPLETED 残留会自动清理）
 * - 其他阶段：true
 * - JSON 损坏：不抛错，隔离损坏文件并返回 true
 */
function inspectJournal(appDataDir) {
  const target = journalPath(appDataDir);
  let raw;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      // 损坏 journal 已被隔离：主文件虽不存在，但恢复状态必须持续到用户恢复备份，
      // 否则状态轮询会把它误判成“没有未完成 journal”并允许再次去重。
      const corrupt = listCorruptJournals(appDataDir);
      if (corrupt.length) {
        return {
          recoveryRequired: true,
          journal: null,
          reason: '检测到上次共享池去重留下的损坏 journal 记录 ' + path.basename(corrupt[0]) +
            ' 请使用恢复备份完成恢复',
        };
      }
      return { recoveryRequired: false, journal: null, reason: '' };
    }
    return {
      recoveryRequired: true,
      journal: null,
      reason: '共享池去重 journal 无法读取 请使用恢复备份完成恢复',
    };
  }
  let journal;
  try {
    journal = JSON.parse(raw);
  } catch (_) {
    const kept = quarantineCorruptJournal(appDataDir, target);
    return {
      recoveryRequired: true,
      journal: null,
      reason: '共享池去重 journal 已损坏 请使用恢复备份完成恢复' +
        (kept ? ' 损坏文件已保留为 ' + path.basename(kept) : ''),
    };
  }
  if (!journal || typeof journal !== 'object' || Array.isArray(journal) || !STAGES.includes(journal.stage)) {
    const kept = quarantineCorruptJournal(appDataDir, target);
    return {
      recoveryRequired: true,
      journal: null,
      reason: '共享池去重 journal 格式无效 请使用恢复备份完成恢复' +
        (kept ? ' 损坏文件已保留为 ' + path.basename(kept) : ''),
    };
  }
  if (journal.stage === 'COMPLETED') {
    // 已完成但未来得及清理的残留：视为安全，顺手删除避免下次误报。
    try { fs.unlinkSync(target); } catch (_) {}
    return { recoveryRequired: false, journal, reason: '' };
  }
  return { recoveryRequired: true, journal, reason: recoveryReason(journal) };
}

function readProjectDirs(root) {
  try {
    return fs.readdirSync(path.join(root, 'projects'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch (_) {
    return [];
  }
}

function snapshotMessageFile(root, projects, id) {
  for (const project of projects) {
    const file = path.join(root, 'projects', project, id + '.jsonl');
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (_) { continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    return {
      id,
      path: path.resolve(file),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      exists: true,
    };
  }
  return null;
}

/**
 * 扫描 projects/<项目>/<id>.jsonl，记录消息文件的绝对路径、大小与 mtime。
 * 忽略符号链接与目录；同一 id 有多个匹配时取第一个。只读取元数据，不读正文。
 */
function collectMessageSnapshots(dataRoot, ids) {
  const root = text(dataRoot);
  const wanted = Array.from(new Set(
    (Array.isArray(ids) ? ids : []).map((id) => text(id)).filter(Boolean)
  ));
  if (!root || !wanted.length) return [];
  const projects = readProjectDirs(root);
  const absoluteRoot = path.resolve(root);
  const snapshots = [];
  for (const id of wanted) {
    const snapshot = snapshotMessageFile(root, projects, id);
    // 记录数据根：计划时不存在文件的副本在删除前也要能重新扫描，发现新文件后中止。
    snapshots.push(snapshot
      ? Object.assign({ dataRoot: absoluteRoot }, snapshot)
      : { id, path: '', size: 0, mtimeMs: 0, exists: false, dataRoot: absoluteRoot });
  }
  return snapshots;
}

// 只比较大小（Spec 要求），mtime 仅作诊断信息。计划时存在、现在缺失或大小
// 改变都算变化；计划时不存在文件的副本，删除前若出现消息文件同样算变化，
// 否则并发写入的新内容会被静默删除。
function verifyMessageSnapshot(snapshot, dataRoot = '') {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (snapshot.exists !== true) {
    const root = text(dataRoot) || text(snapshot.dataRoot);
    if (!root) return true;
    const id = text(snapshot.id);
    if (!id) return false;
    return !snapshotMessageFile(root, readProjectDirs(root), id);
  }
  if (!snapshot.path) return false;
  let stat;
  try { stat = fs.lstatSync(snapshot.path); }
  catch (_) { return false; }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  return stat.size === Number(snapshot.size);
}

/**
 * 批量复验，返回 { ok, changed }；changed 为发生变化的会话 id 列表。
 * 只要有变化就必须中止删除，避免删掉计划外的内容。
 */
function verifyMessageSnapshots(snapshots, dataRoot = '') {
  const list = Array.isArray(snapshots) ? snapshots : [];
  const changed = [];
  for (const snapshot of list) {
    if (verifyMessageSnapshot(snapshot, dataRoot)) continue;
    changed.push(snapshot && snapshot.id ? String(snapshot.id) : '');
  }
  return { ok: changed.length === 0, changed };
}

module.exports = {
  JOURNAL_FILE_NAME,
  STAGES,
  journalPath,
  startJournal,
  advanceJournal,
  markJournalFailure,
  readJournal,
  inspectJournal,
  clearJournal,
  collectMessageSnapshots,
  verifyMessageSnapshot,
  verifyMessageSnapshots,
};
