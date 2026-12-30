'use strict';

// 删除会话时被占用的消息文件延迟清理队列。
//
// 客户端备份/索引服务会短暂锁住 projects/.../<id>.jsonl 或 workspace/sessions/<id>/，
// Windows 上 rm/rename 会直接抛 EBUSY/EPERM。删除接口不能让一次文件锁把整单事务
// 回滚（用户点了删除却永远失败），所以先把数据库行删掉，把没搬走/没删掉的会话 id
// 记进本队列，由后续定时重试清理残留文件。清理前先确认库里没有同 id 的会话，
// 避免误删后来恢复或同名导入的正文。

const fs = require('node:fs');
const path = require('node:path');
const { replaceFileWithRetry } = require('./atomic-file-write.js');
const { validSessionId } = require('./session-id.js');

const CLEANUP_FILE = 'session-delete-cleanup.json';
const CLEANUP_VERSION = 1;
const DEFAULT_RETRY_DELAY_MS = 30 * 1000;
const MAX_ENTRIES = 200;
// 官方内嵌编辑器每次实例会留下 editor-sdk-<pid>-<随机串> 工作区目录；它们不属于
// 会话库，真删会话只按会话 id 清理，导致这类空目录只增不减。回收规则保持保守：
// 名称严格匹配、不在会话库、超过保留天数才处理。
const ORPHAN_WORKSPACE_DIR_RE = /^editor-sdk-(\d+)-[0-9a-z]+$/i;
const ORPHAN_WORKSPACE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_WORKSPACE_BACKUP_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_WORKSPACE_BACKUP_DIR = 'workspace-orphan-backups';

function text(value) {
  return value == null ? '' : String(value).trim();
}

function createSessionDeleteCleanupQueue(options = {}) {
  const dataDir = text(options.dataDir);
  if (!dataDir) throw new Error('缺少清理队列数据目录');
  const file = path.join(dataDir, CLEANUP_FILE);
  const removeFiles = typeof options.removeFiles === 'function' ? options.removeFiles : null;
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs > 0
    ? Number(options.retryDelayMs)
    : DEFAULT_RETRY_DELAY_MS;

  let entries = [];
  let loaded = false;
  let timer = null;
  let flushing = null;
  const lastErrorLogged = new Map();

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.entries) ? parsed.entries : []);
      const seen = new Set();
      for (const item of list) {
        const rawId = item && typeof item === 'object' ? item.id : item;
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (!validSessionId(id) || seen.has(id)) continue;
        seen.add(id);
        entries.push({ id, at: Number(item && typeof item === 'object' ? item.at : 0) || Date.now() });
      }
    } catch (error) {
      log('清理队列文件损坏 已忽略: ' + (error && error.message || error));
    }
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try { load(); }
    catch (error) { log('读取清理队列失败: ' + (error && error.message || error)); }
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      replaceFileWithRetry(file, JSON.stringify({ version: CLEANUP_VERSION, entries }, null, 2), 0o600);
    } catch (error) {
      // 落盘失败不能让删除失败：保留内存条目，本进程定时器仍会重试。
      log('写入清理队列失败（本次进程仍会重试）: ' + (error && error.message || error));
    }
  }

  function scheduleRetry(delay = retryDelayMs) {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch((error) => log('重试清理残留会话文件失败: ' + (error && error.message || error)));
    }, delay);
    if (timer.unref) timer.unref();
  }

  function enqueue(id) {
    ensureLoaded();
    const value = text(id);
    if (!validSessionId(value)) return false;
    if (entries.some((entry) => entry.id === value)) return false;
    entries.push({ id: value, at: Date.now() });
    while (entries.length > MAX_ENTRIES) entries.shift();
    save();
    scheduleRetry();
    return true;
  }

  async function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      ensureLoaded();
      if (!entries.length) return { cleaned: 0, remaining: 0 };
      const snapshot = entries.slice();
      const dropped = new Set();
      let cleaned = 0;
      for (const entry of snapshot) {
        const id = entry.id;
        let alive = false;
        let checkFailed = false;
        try {
          alive = isAlive ? !!(await isAlive(id)) : false;
        } catch (_) {
          // 查询失败不能当成会话已不存在，保留条目下次再试。
          checkFailed = true;
        }
        if (checkFailed) {
          const message = '无法确认会话是否仍存在';
          if (lastErrorLogged.get(id) !== message) {
            lastErrorLogged.set(id, message);
            log('残留会话检查失败 ' + id + ' 稍后重试');
          }
          continue;
        }
        if (alive) {
          // 会话仍存在（例如从回收站恢复或同名导入），放弃清理这一项。
          dropped.add(entry);
          continue;
        }
        try {
          if (removeFiles) await removeFiles(id);
          dropped.add(entry);
          cleaned += 1;
          lastErrorLogged.delete(id);
          log('已清理残留会话文件 ' + id);
        } catch (error) {
          const message = String(error && error.message || error);
          if (lastErrorLogged.get(id) !== message) {
            lastErrorLogged.set(id, message);
            log('残留会话文件仍无法清理 ' + id + ' 稍后重试: ' + message);
          }
        }
      }
      if (dropped.size) {
        entries = entries.filter((entry) => !dropped.has(entry));
        save();
      }
      if (entries.length) scheduleRetry();
      return { cleaned, remaining: entries.length };
    })();
    try { return await flushing; }
    finally { flushing = null; }
  }

  return {
    enqueue,
    flush,
    start() {
      ensureLoaded();
      if (entries.length) return flush();
      return Promise.resolve({ cleaned: 0, remaining: 0 });
    },
    pendingIds() {
      ensureLoaded();
      return entries.map((entry) => entry.id);
    },
    stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

// 统计目录内文件数、条目总数与最新修改时间；遇到符号链接、junction 或非常规文件返回 null，
// 交由调用方保守跳过，避免顺着链接清到数据根之外。
function scanOrphanDirActivity(dir) {
  let files = 0;
  let entriesCount = 0;
  let latestMtimeMs = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return null; }
    for (const entry of entries) {
      entriesCount += 1;
      const child = path.join(current, entry.name);
      let stat;
      try { stat = fs.lstatSync(child); } catch (_) { return null; }
      if (stat.isSymbolicLink()) return null;
      if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;
      if (stat.isDirectory()) stack.push(child);
      else if (stat.isFile()) files += 1;
      else return null;
    }
  }
  return { files, entries: entriesCount, latestMtimeMs };
}

// 目录名里的 pid 仍在运行时不回收，避免误删长生命周期进程正在使用的编辑器工作区。
function orphanDirProcessAlive(name, isProcessAlive) {
  const match = ORPHAN_WORKSPACE_DIR_RE.exec(name);
  const pid = match ? Number(match[1]) : 0;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (typeof isProcessAlive === 'function') {
    try { return !!isProcessAlive(pid); } catch (_) { return true; }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !!error && error.code === 'EPERM';
  }
}

// 回收 workspace/sessions 下不在会话库里的 editor-sdk-* 孤立目录：
// - 空目录直接删除；
// - 非空且最新修改时间超过保留天数的移入数据目录备份区，保留若干天后自动清理；
// - 必须传入 liveSessionIds（会话库现有 id）；拿不到会话库内容时不执行任何删除。
function cleanupOrphanEditorSdkDirs(options = {}) {
  const wbHome = text(options.wbHome);
  const dataDir = text(options.dataDir);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
    ? options.maxAgeMs
    : ORPHAN_WORKSPACE_MAX_AGE_MS;
  const backupKeepMs = Number.isFinite(options.backupKeepMs) && options.backupKeepMs >= 0
    ? options.backupKeepMs
    : ORPHAN_WORKSPACE_BACKUP_KEEP_MS;
  const isProcessAlive = options.isProcessAlive;
  const result = { scanned: 0, removed: 0, archived: 0, skipped: 0, errors: 0 };
  if (!wbHome || !dataDir) return result;
  const liveSource = options.liveSessionIds;
  if (!liveSource || typeof liveSource === 'string' || typeof liveSource[Symbol.iterator] !== 'function') return result;
  const liveIds = liveSource instanceof Set
    ? liveSource
    : new Set(Array.from(liveSource, (id) => text(id)).filter(Boolean));
  let homeReal;
  try {
    homeReal = fs.realpathSync(wbHome);
  } catch (error) {
    if (error && error.code === 'ENOENT') return result;
    throw error;
  }
  const workspaceDir = path.join(homeReal, 'workspace');
  const sessionsDir = path.join(workspaceDir, 'sessions');
  // 受管目录逐级拒绝符号链接/junction：只允许数据根自身是链接（上面已用 realpath 解析），
  // workspace 与 workspace/sessions 必须都是真实目录。
  for (const dir of [workspaceDir, sessionsDir]) {
    let stat;
    try {
      stat = fs.lstatSync(dir);
    } catch (error) {
      if (error && error.code === 'ENOENT') return result;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return result;
  }
  const backupRoot = path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR);
  const backupKeepBefore = now - backupKeepMs;
  let backupState = 'missing';
  try {
    const stat = fs.lstatSync(backupRoot);
    backupState = stat.isDirectory() && !stat.isSymbolicLink() ? 'dir' : 'unsafe';
  } catch (error) {
    backupState = error && error.code === 'ENOENT' ? 'missing' : 'unsafe';
  }
  // 备份区自身只保留有限天数，避免可回放副本越积越多；不是真实目录时不做清理也不写入。
  if (backupState === 'dir') {
    try {
      for (const entry of fs.readdirSync(backupRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const full = path.join(backupRoot, entry.name);
        try {
          const stat = fs.lstatSync(full);
          if (stat.isDirectory() && !stat.isSymbolicLink() && stat.mtimeMs <= backupKeepBefore) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
  let archiveDir = '';
  const archive = (source, name) => {
    if (!archiveDir) {
      if (backupState === 'unsafe') throw new Error('备份区不是真实目录 已跳过备份');
      if (backupState === 'missing') {
        fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(backupRoot);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          backupState = 'unsafe';
          throw new Error('备份区不是真实目录 已跳过备份');
        }
        backupState = 'dir';
      }
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
      archiveDir = path.join(backupRoot, stamp);
      fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    }
    const dest = path.join(archiveDir, name);
    try {
      fs.renameSync(source, dest);
    } catch (error) {
      if (!error || error.code !== 'EXDEV') throw error;
      try {
        fs.cpSync(source, dest, { recursive: true });
        fs.rmSync(source, { recursive: true, force: true });
      } catch (fallbackError) {
        try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
        throw fallbackError;
      }
    }
  };
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!ORPHAN_WORKSPACE_DIR_RE.test(name)) continue;
    result.scanned += 1;
    if (liveIds.has(name) || orphanDirProcessAlive(name, isProcessAlive)) {
      result.skipped += 1;
      continue;
    }
    const target = path.join(sessionsDir, name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        result.skipped += 1;
        continue;
      }
      const activity = scanOrphanDirActivity(target);
      if (!activity) {
        result.skipped += 1;
        continue;
      }
      // 空目录也要求目录自身的修改时间超过保留天数，避免误删运行中编辑器刚建的空目录。
      const latest = Math.max(Number(stat.mtimeMs) || 0, activity.latestMtimeMs || 0);
      if (!(latest <= now - maxAgeMs)) {
        result.skipped += 1;
        continue;
      }
      if (activity.entries === 0) {
        fs.rmdirSync(target);
        result.removed += 1;
      } else {
        archive(target, name);
        result.archived += 1;
      }
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      result.errors += 1;
      log('回收孤立工作区目录失败 ' + name + ': ' + (error && error.message || error));
    }
  }
  return result;
}

module.exports = {
  CLEANUP_FILE,
  ORPHAN_WORKSPACE_BACKUP_DIR,
  createSessionDeleteCleanupQueue,
  cleanupOrphanEditorSdkDirs,
};
