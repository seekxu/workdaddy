'use strict';

const fs = require('node:fs');
const path = require('node:path');
const clientTemp = require('./client-temp.js');
const sessionSync = require('./session-sync.js');
const { samePath } = require('./platform.js');

const LOG_AUX_MAX_AGE_DAYS = 7;
const SYNC_BACKUP_KEEP_DEFAULT = 1;
const SYNC_BACKUP_MAX_AGE_DAYS = 30;
const OVERVIEW_STALE_MS = 5 * 60 * 1000;
const CLIENT_TEMP_STALE_MS = 5 * 60 * 1000;
const CLEANUP_STATE_FILE = 'storage-cleanup-state.json';
const CLEANUP_STATE_MAX_BYTES = 64 * 1024;
const AUTO_CLEANUP_FILE = 'storage-auto-cleanup.json';
const AUTO_CLEANUP_MAX_BYTES = 16 * 1024;
// 上次统计结果与清理核对清单落盘缓存：面板打开与点击清理核对直接命中缓存，毫秒级返回，
// 过期后在后台静默重扫并覆盖缓存，不再让界面停在正在统计或同步阻塞等待整树扫描。
const USAGE_CACHE_FILE = 'storage-usage-cache.json';
const USAGE_CACHE_VERSION = 1;
const USAGE_CACHE_MAX_BYTES = 512 * 1024;
const CLIENT_DATA_CACHE_VERSION = 1;
const CLIENT_DATA_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const PREVIEW_ITEMS_LIMIT = 100;
const ANY_LOG_RE = /\.log(?:\.\d+|\.old|\.bak)?$/i;
const ROTATED_LOG_RE = /\.log(?:\.\d+|\.old|\.bak)$/i;
const TRANSCRIPT_NAMES = new Set(['projects', 'sessions', 'history']);
const SESSION_DB_RE = /^(?:workbuddy|codebuddy)\.db(?:-(?:wal|shm))?$/i;

function absolutePath(value) {
  return typeof value === 'string' && value && path.isAbsolute(value) ? path.resolve(value) : '';
}

function isManagedDataDir(dataDir, sharedRoot) {
  if (samePath(dataDir, sharedRoot)) return true;
  const prefix = path.resolve(sharedRoot) + path.sep + 'profiles' + path.sep;
  const current = path.resolve(dataDir);
  return process.platform === 'win32'
    ? current.toLowerCase().startsWith(prefix.toLowerCase())
    : current.startsWith(prefix);
}

function resolveStorageLayout({ dataDir, profile, platform = process.platform, sharedDataDir } = {}) {
  const root = absolutePath(dataDir);
  if (!root) throw new Error('数据目录必须是绝对路径');
  const info = profile || {};
  const shared = absolutePath(typeof sharedDataDir === 'function' ? sharedDataDir() : sharedDataDir);
  const managed = shared ? isManagedDataDir(root, shared) : false;
  const modelsDir = managed ? path.join(shared, 'models') : path.join(root, 'models');
  const specs = [];
  const add = (key, value) => {
    const resolved = absolutePath(value);
    if (!resolved) return;
    if (specs.some((item) => samePath(item.path, resolved))) return;
    specs.push({ key, path: resolved });
  };
  add('dataRoot', info.dataRoot);
  if (info.kind === 'codebuddy') {
    add('userDataRoot', info.userDataRoot);
    add('historyRoot', info.historyRoot);
  }
  const clientTempSupported = clientTemp.isClientTempSupported(info, platform);
  return {
    dataDir: root,
    logsDir: root,
    updateLogsDir: path.join(root, 'update'),
    syncBackupDir: path.join(root, 'session-sync-backups'),
    sharedPoolBackupDir: path.join(root, 'shared-pool-backup'),
    modelsDir,
    clientDataRoots: specs,
    clientTempSupported,
  };
}

// Read-only recursive size measurement. Symlinks are never followed; missing or
// unreadable entries contribute zero and mark the result incomplete.
// 用 readdir(withFileTypes) 直接拿到类型，目录与链接不再逐个 lstat，文件只补一次 stat 取大小。
async function measureTree(rootPath, options = {}) {
  const result = { bytes: 0, files: 0, incomplete: false };
  if (!rootPath) return result;
  let rootStat;
  try { rootStat = await fs.promises.stat(rootPath); }
  catch (error) {
    if (!error || error.code !== 'ENOENT') result.incomplete = true;
    return result;
  }
  if (rootStat.isFile()) { result.bytes = rootStat.size; result.files = 1; return result; }
  if (!rootStat.isDirectory()) return result;
  const concurrency = Math.max(1, Math.min(64, Number(options.concurrency) || 24));
  const pending = [rootPath];
  while (pending.length) {
    const batch = pending.splice(0, concurrency);
    const inspected = await Promise.all(batch.map(async (dir) => {
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
      catch (_) { return { error: true }; }
      const dirs = [];
      const files = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) dirs.push(full);
        else if (entry.isFile()) files.push(full);
      }
      if (!files.length) return { dirs, bytes: 0, files: 0, failed: false };
      let bytes = 0;
      let count = 0;
      let failed = false;
      for (let offset = 0; offset < files.length; offset += 64) {
        const chunk = files.slice(offset, offset + 64);
        const stats = await Promise.all(chunk.map(async (file) => {
          try { return await fs.promises.stat(file); }
          catch (_) { return null; }
        }));
        for (const info of stats) {
          if (!info) { failed = true; continue; }
          if (info.isFile()) { bytes += info.size; count += 1; }
        }
      }
      return { dirs, bytes, files: count, failed };
    }));
    for (const item of inspected) {
      if (!item) continue;
      if (item.error) { result.incomplete = true; continue; }
      if (item.failed) result.incomplete = true;
      result.bytes += item.bytes;
      result.files += item.files;
      for (const dir of item.dirs) pending.push(dir);
    }
  }
  return result;
}

function classifyClientEntry(name) {
  if (TRANSCRIPT_NAMES.has(name)) return 'transcripts';
  if (SESSION_DB_RE.test(name)) return 'transcripts';
  return 'ancillary';
}

function createFsLimiter(max) {
  let active = 0;
  const queue = [];
  function next() {
    active -= 1;
    if (!queue.length) return;
    const run = queue.shift();
    active += 1;
    run();
  }
  return function limit(task) {
    return new Promise((resolve, reject) => {
      const run = () => {
        Promise.resolve().then(task).then(resolve, reject).finally(next);
      };
      if (active < max) { active += 1; run(); }
      else queue.push(run);
    });
  };
}

function clientDataCacheFile(dataDir, profile) {
  const id = String((profile && profile.id) || 'default').replace(/[^a-z0-9._-]/gi, '_');
  return path.join(dataDir, `storage-usage-clientdata-${id}.json`);
}

function readClientDataCache(dataDir, profile) {
  try {
    const file = clientDataCacheFile(dataDir, profile);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > CLIENT_DATA_CACHE_MAX_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== CLIENT_DATA_CACHE_VERSION) return null;
    if ((parsed.profileId || '') !== (profile && profile.id || '')) return null;
    if (!parsed.roots || typeof parsed.roots !== 'object') return null;
    return parsed.roots;
  } catch (_) { return null; }
}

function writeClientDataCache(dataDir, profile, roots) {
  try {
    const body = JSON.stringify({
      version: CLIENT_DATA_CACHE_VERSION,
      profileId: profile && profile.id || '',
      savedAt: Date.now(),
      roots,
    });
    if (body.length > CLIENT_DATA_CACHE_MAX_BYTES) return;
    const file = clientDataCacheFile(dataDir, profile);
    const temp = file + '.tmp-' + process.pid;
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (_) {}
}

function validClientDataNode(node) {
  return !!(node && typeof node === 'object' && Number.isFinite(node.m) &&
    Number.isFinite(node.b) && Number.isFinite(node.f) &&
    Number.isFinite(node.tb) && Number.isFinite(node.tf) &&
    Number.isFinite(node.ab) && Number.isFinite(node.af) &&
    node.d && typeof node.d === 'object');
}

// 按目录 mtime 复用未变化子树的统计结果，只深入发生变化的目录，
// 刷新时不再对十几万个文件逐个 stat，同时保留 WorkDaddy 与 CodeDaddy 各自的多个根目录。
async function scanClientDirectory(dir, dirStat, cachedNode, kind, isRoot, limit, state) {
  let entries;
  try { entries = await limit(() => fs.promises.readdir(dir, { withFileTypes: true })); }
  catch (_) {
    state.incomplete = true;
    if (validClientDataNode(cachedNode)) return { ...cachedNode, inc: 1 };
    return { m: dirStat.mtimeMs, b: 0, f: 0, tb: 0, tf: 0, ab: 0, af: 0, inc: 1, d: {} };
  }
  let bytes = 0;
  let files = 0;
  let tb = 0;
  let tf = 0;
  let ab = 0;
  let af = 0;
  let inc = false;
  const children = {};
  const cachedChildren = cachedNode && cachedNode.d && typeof cachedNode.d === 'object' ? cachedNode.d : null;
  const list = entries.filter((entry) => !entry.isSymbolicLink());
  for (let offset = 0; offset < list.length; offset += 64) {
    const chunk = list.slice(offset, offset + 64);
    await Promise.all(chunk.map(async (entry) => {
      const full = path.join(dir, entry.name);
      const childKind = isRoot ? classifyClientEntry(entry.name) : kind;
      if (entry.isDirectory()) {
        let info;
        try { info = await limit(() => fs.promises.stat(full)); }
        catch (_) { inc = true; return; }
        if (!info.isDirectory()) return;
        const cachedChild = cachedChildren ? cachedChildren[entry.name] : null;
        let node;
        if (validClientDataNode(cachedChild) && Number(cachedChild.m) === info.mtimeMs) {
          node = cachedChild;
        } else {
          node = await scanClientDirectory(full, info, validClientDataNode(cachedChild) ? cachedChild : null, childKind, false, limit, state);
        }
        children[entry.name] = node;
        bytes += Number(node.b) || 0;
        files += Number(node.f) || 0;
        tb += Number(node.tb) || 0;
        tf += Number(node.tf) || 0;
        ab += Number(node.ab) || 0;
        af += Number(node.af) || 0;
        if (node.inc) inc = true;
        return;
      }
      if (!entry.isFile()) return;
      let info;
      try { info = await limit(() => fs.promises.stat(full)); }
      catch (_) { inc = true; return; }
      if (!info.isFile()) return;
      bytes += info.size;
      files += 1;
      if (childKind === 'transcripts') { tb += info.size; tf += 1; }
      else { ab += info.size; af += 1; }
    }));
  }
  return { m: dirStat.mtimeMs, b: bytes, f: files, tb, tf, ab, af, inc: inc ? 1 : 0, d: children };
}

async function inspectClientData(layout, options = {}) {
  const result = {
    readOnly: true, bytes: 0, files: 0, incomplete: false,
    transcripts: { bytes: 0, files: 0 }, ancillary: { bytes: 0, files: 0 },
    topEntries: [], roots: [],
  };
  const cacheRoots = options.cache && options.cache.roots && typeof options.cache.roots === 'object'
    ? options.cache.roots : null;
  const nextCacheRoots = {};
  const topMap = new Map();
  const limit = createFsLimiter(48);
  const state = { incomplete: false };
  for (const spec of layout.clientDataRoots || []) {
    const rootResult = { key: spec.key, bytes: 0, files: 0 };
    const cacheKey = `${spec.key}|${spec.path}`;
    let stat;
    try { stat = await limit(() => fs.promises.stat(spec.path)); }
    catch (error) {
      if (!error || error.code !== 'ENOENT') result.incomplete = true;
      result.roots.push(rootResult);
      continue;
    }
    if (stat.isFile()) {
      rootResult.bytes += stat.size;
      rootResult.files += 1;
      result.bytes += stat.size;
      result.files += 1;
      result.ancillary.bytes += stat.size;
      result.ancillary.files += 1;
      result.roots.push(rootResult);
      continue;
    }
    if (!stat.isDirectory()) { result.roots.push(rootResult); continue; }
    const cachedRoot = cacheRoots ? cacheRoots[cacheKey] : null;
    let node;
    try {
      node = await scanClientDirectory(spec.path, stat, validClientDataNode(cachedRoot) ? cachedRoot : null, null, true, limit, state);
    } catch (_) {
      result.incomplete = true;
      result.roots.push(rootResult);
      continue;
    }
    if (cacheRoots) nextCacheRoots[cacheKey] = node;
    rootResult.bytes += Number(node.b) || 0;
    rootResult.files += Number(node.f) || 0;
    result.bytes += Number(node.b) || 0;
    result.files += Number(node.f) || 0;
    result.transcripts.bytes += Number(node.tb) || 0;
    result.transcripts.files += Number(node.tf) || 0;
    result.ancillary.bytes += Number(node.ab) || 0;
    result.ancillary.files += Number(node.af) || 0;
    if (node.inc) result.incomplete = true;
    if (node.d && typeof node.d === 'object') {
      for (const name of Object.keys(node.d)) {
        const child = node.d[name];
        const bytes = Number(child && child.b) || 0;
        if (bytes <= 0) continue;
        const previous = topMap.get(name);
        topMap.set(name, {
          name,
          bytes: (previous ? previous.bytes : 0) + bytes,
          files: (previous ? previous.files : 0) + (Number(child && child.f) || 0),
        });
      }
    }
    result.roots.push(rootResult);
  }
  if (state.incomplete) result.incomplete = true;
  result.topEntries = Array.from(topMap.values())
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
    .slice(0, 5);
  if (options.cache) options.cache.roots = nextCacheRoots;
  return result;
}

function scanLogFiles(dataDir, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const includeCurrent = options.includeCurrent !== false;
  const auxMaxAgeDays = Number.isFinite(options.auxMaxAgeDays) && options.auxMaxAgeDays >= 0
    ? options.auxMaxAgeDays : LOG_AUX_MAX_AGE_DAYS;
  const auxMaxAgeMs = auxMaxAgeDays * 86400000;
  const items = [];
  let totalBytes = 0;
  let totalFiles = 0;
  const inspectFile = (dir, name, kind) => {
    const file = path.join(dir, name);
    let stat;
    try { stat = fs.lstatSync(file); } catch (_) { return null; }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return { name, path: file, bytes: stat.size, modifiedAt: Math.round(Number(stat.mtimeMs) || 0), kind, file };
  };
  let entries = [];
  try { entries = fs.readdirSync(dataDir, { withFileTypes: true }); } catch (_) {}
  for (const entry of entries) {
    if (!ANY_LOG_RE.test(entry.name)) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const rotated = ROTATED_LOG_RE.test(entry.name);
    const item = inspectFile(dataDir, entry.name, rotated ? 'rotated' : 'current');
    if (!item) continue;
    totalBytes += item.bytes;
    totalFiles++;
    if (rotated) items.push(item);
    else if (includeCurrent && item.bytes > 0) items.push(item);
  }
  const updateDir = path.join(dataDir, 'update');
  let updateEntries = [];
  try { updateEntries = fs.readdirSync(updateDir, { withFileTypes: true }); } catch (_) {}
  for (const entry of updateEntries) {
    if (!ANY_LOG_RE.test(entry.name)) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const item = inspectFile(updateDir, entry.name, 'expired');
    if (!item) continue;
    totalBytes += item.bytes;
    totalFiles++;
    if (now - item.modifiedAt >= auxMaxAgeMs) items.push(item);
  }
  const cleanableBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  return {
    items, totalBytes, totalFiles, cleanableBytes, cleanableFiles: items.length,
    cleanableCount: items.length, auxMaxAgeDays,
  };
}

function planLogCleanup(dataDir, options = {}) {
  return scanLogFiles(dataDir, options);
}

function runLogCleanup(dataDir, options = {}) {
  const plan = planLogCleanup(dataDir, options);
  const result = { removed: 0, removedBytes: 0, skipped: 0 };
  for (const item of plan.items) {
    try {
      const stat = fs.lstatSync(item.file);
      if (!stat.isFile() || stat.isSymbolicLink()) { result.skipped++; continue; }
      if (item.kind === 'current') {
        // 当前日志仍被 daemon/启动器追加写入：清空内容而不是删除文件，避免句柄失效。
        fs.truncateSync(item.file, 0);
        result.removed++;
        result.removedBytes += stat.size;
      } else {
        fs.unlinkSync(item.file);
        result.removed++;
        result.removedBytes += item.bytes;
      }
    } catch (_) { result.skipped++; }
  }
  return result;
}

function resolveSyncBackupOptions(options = {}) {
  const keepCount = Number.isInteger(options.keepCount)
    ? Math.min(100, Math.max(0, options.keepCount)) : SYNC_BACKUP_KEEP_DEFAULT;
  const maxAgeDays = Number.isFinite(options.maxAgeDays)
    ? Math.min(365, Math.max(1, options.maxAgeDays)) : SYNC_BACKUP_MAX_AGE_DAYS;
  return { keepCount, maxAgeDays, maxAgeMs: maxAgeDays * 86400000 };
}

function previewSyncBackupCleanup(dataDir, options = {}) {
  const resolved = resolveSyncBackupOptions(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const plan = sessionSync.planSyncBackupCleanup(backupRoot, {
    now, maxAgeMs: resolved.maxAgeMs, keepCount: resolved.keepCount, measureBytes: true,
  });
  return {
    items: plan.items.map((item) => ({
      bytes: item.bytes, files: item.files, modifiedAt: item.modifiedAt, reason: item.reason,
    })),
    cleanableCount: plan.removableCount,
    cleanableBytes: plan.removableBytes,
    retainedRecovery: plan.retainedRecovery,
    totalCount: plan.totalCount,
    totalBytes: plan.totalBytes,
    keepCount: resolved.keepCount,
    maxAgeDays: resolved.maxAgeDays,
  };
}

function runSyncBackupCleanup(dataDir, options = {}) {
  const resolved = resolveSyncBackupOptions(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backupRoot = path.join(dataDir, 'session-sync-backups');
  const plan = sessionSync.planSyncBackupCleanup(backupRoot, {
    now, maxAgeMs: resolved.maxAgeMs, keepCount: resolved.keepCount, measureBytes: true,
  });
  const result = { removed: 0, removedBytes: 0, skipped: 0, retainedRecovery: plan.retainedRecovery };
  for (const item of plan.items) {
    try {
      if (!samePath(path.dirname(item.dir), backupRoot)) { result.skipped++; continue; }
      const stat = fs.lstatSync(item.dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) { result.skipped++; continue; }
      fs.rmSync(item.dir, { recursive: true, force: true });
      result.removed++;
      result.removedBytes += item.bytes;
    } catch (_) { result.skipped++; }
  }
  return result;
}

async function inspectBackupsDetailed(layout, options = {}) {
  const resolved = resolveSyncBackupOptions(options);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const plan = sessionSync.planSyncBackupCleanup(layout.syncBackupDir, {
    now, maxAgeMs: resolved.maxAgeMs, keepCount: resolved.keepCount, measureBytes: true,
  });
  const [models, pool] = await Promise.all([
    measureTree(layout.modelsDir),
    measureTree(layout.sharedPoolBackupDir),
  ]);
  const data = {
    bytes: plan.totalBytes + models.bytes + pool.bytes,
    files: plan.totalFiles + models.files + pool.files,
    incomplete: models.incomplete || pool.incomplete,
    cleanableCount: plan.removableCount,
    cleanableBytes: plan.removableBytes,
    cleanableFiles: plan.removableFiles,
    sync: {
      count: plan.totalCount, bytes: plan.totalBytes, files: plan.totalFiles,
      recoveryCount: plan.retainedRecovery, recoveryBytes: plan.retainedRecoveryBytes,
      pendingCount: plan.pendingCount,
      cleanableCount: plan.removableCount, cleanableBytes: plan.removableBytes,
    },
    models: { bytes: models.bytes, files: models.files },
    pool: { bytes: pool.bytes, files: pool.files },
    keepCount: resolved.keepCount,
    maxAgeDays: resolved.maxAgeDays,
  };
  const preview = {
    items: plan.items.slice(0, PREVIEW_ITEMS_LIMIT).map((item) => ({
      bytes: item.bytes, files: item.files,
      modifiedAt: Math.round(Number(item.modifiedAt) || 0), reason: item.reason,
    })),
    cleanableCount: plan.removableCount,
    cleanableBytes: plan.removableBytes,
    retainedRecovery: plan.retainedRecovery,
    totalCount: plan.totalCount,
    totalBytes: plan.totalBytes,
    keepCount: resolved.keepCount,
    maxAgeDays: resolved.maxAgeDays,
  };
  return { data, preview, previewKey: resolved.keepCount + ':' + resolved.maxAgeDays };
}

async function inspectBackups(layout, options = {}) {
  return (await inspectBackupsDetailed(layout, options)).data;
}

// 数据所在磁盘的剩余与总容量。Node 18.15+ 的 statfsSync 在三平台可用；
// 老运行时或受限环境返回 null，由界面隐藏该行，不影响存储统计。
function readDiskSpaceSync(dir, statfsImpl) {
  try {
    const statfs = typeof statfsImpl === 'function' ? statfsImpl : fs.statfsSync;
    if (typeof statfs !== 'function') return null;
    const info = statfs(dir);
    if (!info) return null;
    const blockSize = Number(info.bsize || info.frsize);
    const totalBytes = Number(info.blocks) * blockSize;
    const available = info.bavail !== undefined ? Number(info.bavail) : Number(info.bfree);
    const freeBytes = available * blockSize;
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || totalBytes <= 0 || freeBytes < 0) return null;
    return { totalBytes: Math.round(totalBytes), freeBytes: Math.round(Math.min(freeBytes, totalBytes)) };
  } catch (_) { return null; }
}

// 上次清理摘要：只记录时间、数量与字节数，不落任何路径或文件名。
function readCleanupState(dataDir) {
  const state = { logs: null, backups: null };
  try {
    const file = path.join(dataDir, CLEANUP_STATE_FILE);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > CLEANUP_STATE_MAX_BYTES) return state;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of ['logs', 'backups']) {
      const item = parsed && parsed[key];
      if (!item || typeof item !== 'object') continue;
      const at = Number(item.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const record = {
        at: Math.round(at),
        removed: Math.max(0, Math.floor(Number(item.removed) || 0)),
        removedBytes: Math.max(0, Math.floor(Number(item.removedBytes) || 0)),
        skipped: Math.max(0, Math.floor(Number(item.skipped) || 0)),
      };
      if (key === 'backups') record.retainedRecovery = Math.max(0, Math.floor(Number(item.retainedRecovery) || 0));
      state[key] = record;
    }
  } catch (_) {}
  return state;
}

function writeCleanupState(dataDir, state) {
  try {
    const file = path.join(dataDir, CLEANUP_STATE_FILE);
    const temp = file + '.tmp-' + process.pid;
    fs.writeFileSync(temp, JSON.stringify({ logs: state.logs || null, backups: state.backups || null }) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (_) {}
}

function localDateKey(ms) {
  const date = new Date(Number(ms) || Date.now());
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function readAutoCleanupState(dataDir) {
  const state = { logs: false, backups: false, lastRunDate: '' };
  try {
    const file = path.join(dataDir, AUTO_CLEANUP_FILE);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > AUTO_CLEANUP_MAX_BYTES) return state;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      state.logs = parsed.logs === true;
      state.backups = parsed.backups === true;
      state.lastRunDate = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.lastRunDate || '')) ? String(parsed.lastRunDate) : '';
    }
  } catch (_) {}
  return state;
}

function writeAutoCleanupState(dataDir, state) {
  try {
    const file = path.join(dataDir, AUTO_CLEANUP_FILE);
    const temp = file + '.tmp-' + process.pid;
    fs.writeFileSync(temp, JSON.stringify({
      logs: !!state.logs,
      backups: !!state.backups,
      lastRunDate: state.lastRunDate || '',
    }) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (_) {}
}

function readUsageCache(dataDir, profile) {
  try {
    const file = path.join(dataDir, USAGE_CACHE_FILE);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > USAGE_CACHE_MAX_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== USAGE_CACHE_VERSION) return null;
    if ((parsed.profileId || '') !== (profile.id || '')) return null;
    const categories = parsed.categories && typeof parsed.categories === 'object' ? parsed.categories : {};
    const previews = parsed.previews && typeof parsed.previews === 'object' ? parsed.previews : {};
    const result = { categories: {}, previews: {} };
    for (const key of ['clientTemp', 'logs', 'backups', 'clientData']) {
      const item = categories[key];
      if (!item || typeof item !== 'object' || !item.data || typeof item.data !== 'object') continue;
      const updatedAt = Number(item.updatedAt);
      if (!Number.isFinite(updatedAt) || updatedAt <= 0) continue;
      result.categories[key] = { data: item.data, updatedAt };
    }
    for (const key of ['clientTemp', 'logs', 'backups']) {
      const item = previews[key];
      if (!item || typeof item !== 'object' || !item.data || typeof item.data !== 'object') continue;
      const at = Number(item.at);
      if (!Number.isFinite(at) || at <= 0) continue;
      const items = Array.isArray(item.data.items)
        ? item.data.items.slice(0, PREVIEW_ITEMS_LIMIT).filter((entry) => entry && typeof entry === 'object')
        : [];
      result.previews[key] = {
        at,
        key: typeof item.key === 'string' ? item.key : '',
        data: { ...item.data, items },
      };
    }
    return result;
  } catch (_) { return null; }
}

function writeUsageCache(dataDir, profile, states, previews) {
  try {
    const payload = {
      version: USAGE_CACHE_VERSION,
      profileId: profile.id || '',
      savedAt: Date.now(),
      categories: {},
      previews: {},
    };
    for (const key of ['clientTemp', 'logs', 'backups', 'clientData']) {
      const state = states[key];
      if (!state || !state.data || !state.updatedAt) continue;
      payload.categories[key] = { data: state.data, updatedAt: state.updatedAt };
    }
    for (const key of ['clientTemp', 'logs', 'backups']) {
      const preview = previews[key];
      if (!preview || !preview.data) continue;
      const items = Array.isArray(preview.data.items) ? preview.data.items.slice(0, PREVIEW_ITEMS_LIMIT) : [];
      payload.previews[key] = { at: preview.at, key: preview.key || '', data: { ...preview.data, items } };
    }
    const file = path.join(dataDir, USAGE_CACHE_FILE);
    const temp = file + '.tmp-' + process.pid;
    fs.writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (_) {}
}

function createStorageUsageService(options = {}) {
  const dataDir = absolutePath(options.dataDir);
  if (!dataDir) throw new Error('数据目录必须是绝对路径');
  const profile = options.profile || {};
  const platform = options.platform || process.platform;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const statfsSync = typeof options.statfsSync === 'function' ? options.statfsSync : undefined;
  const cleanupState = readCleanupState(dataDir);
  const autoCleanup = readAutoCleanupState(dataDir);
  const autoCleanupView = () => ({
    logs: !!autoCleanup.logs,
    backups: !!autoCleanup.backups,
    lastRunDate: autoCleanup.lastRunDate || '',
  });
  const systemTempDir = typeof options.systemTempDir === 'string' ? options.systemTempDir : undefined;
  const layout = resolveStorageLayout({
    dataDir, profile, platform,
    sharedDataDir: typeof options.sharedDataDir === 'function' ? options.sharedDataDir() : options.sharedDataDir,
  });
  const states = {
    clientTemp: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
    logs: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
    backups: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
    clientData: { data: null, updatedAt: 0, scanning: false, error: null, inFlight: null },
  };
  const previews = { clientTemp: null, logs: null, backups: null };
  const cachedUsage = readUsageCache(dataDir, profile);
  if (cachedUsage) {
    for (const key of Object.keys(states)) {
      const item = cachedUsage.categories[key];
      if (!item) continue;
      states[key].data = item.data;
      states[key].updatedAt = item.updatedAt;
    }
    for (const key of Object.keys(previews)) {
      if (cachedUsage.previews[key]) previews[key] = cachedUsage.previews[key];
    }
  }
  function persistUsageCache() {
    writeUsageCache(dataDir, profile, states, previews);
  }
  const scanners = {
    clientTemp: async (scanOptions = {}) => {
      try {
        const data = await clientTemp.inspectClientTemp(dataDir, profile, platform, {
          systemTempDir,
          useScanCache: !scanOptions.force,
        });
        const preview = data && data.supported !== false ? {
          supported: true,
          retentionDays: data.retentionDays,
          cleanableCount: data.cleanableCount || 0,
          cleanableBytes: data.cleanableBytes || 0,
          cleanableFiles: data.cleanableFiles || 0,
          totalBytes: data.bytes || 0,
          totalFiles: data.files || 0,
          protectedBytes: data.protectedBytes || 0,
          recentBytes: data.recentBytes || 0,
          incomplete: !!data.incomplete,
          listTruncated: !!data.listTruncated,
          items: Array.isArray(data.cleanableItems) ? data.cleanableItems.slice(0, PREVIEW_ITEMS_LIMIT) : [],
        } : null;
        return { data, preview };
      } catch (error) {
        if (!profile.capabilities || profile.capabilities.clientTempCleanup !== false) throw error;
        return { data: { supported: false }, preview: null };
      }
    },
    logs: async () => {
      const plan = scanLogFiles(dataDir, { now: now(), includeCurrent: true });
      return {
        data: {
          bytes: plan.totalBytes, files: plan.totalFiles,
          cleanableBytes: plan.cleanableBytes, cleanableFiles: plan.cleanableFiles,
          cleanableCount: plan.cleanableCount,
        },
        preview: {
          items: plan.items.slice(0, PREVIEW_ITEMS_LIMIT).map((item) => ({
            bytes: item.bytes, modifiedAt: item.modifiedAt, kind: item.kind,
          })),
          cleanableCount: plan.cleanableCount,
          cleanableBytes: plan.cleanableBytes,
          totalFiles: plan.totalFiles,
          totalBytes: plan.totalBytes,
          auxMaxAgeDays: plan.auxMaxAgeDays,
        },
      };
    },
    backups: async () => inspectBackupsDetailed(layout, { now: now() }),
    clientData: async (scanOptions = {}) => {
      // 手动刷新必须绕过按目录 mtime 复用的子树缓存：SQLite/WAL/缓存文件原地增长
      // 不会改变父目录 mtime，继续复用旧缓存会让占用长期偏低。
      const roots = scanOptions.force ? null : readClientDataCache(dataDir, profile);
      const cache = { roots: roots || {} };
      const data = await inspectClientData(layout, { cache });
      writeClientDataCache(dataDir, profile, cache.roots);
      return { data, preview: null };
    },
  };
  function startScan(key, scanOptions = {}) {
    const state = states[key];
    if (state.inFlight) return state.inFlight;
    state.scanning = true;
    state.error = null;
    const promise = Promise.resolve()
      .then(() => scanners[key](scanOptions))
      .then((result) => {
        const scanned = result && result.data ? result : { data: result, preview: null };
        state.data = scanned.data;
        state.updatedAt = Date.now();
        state.error = null;
        if (scanned.preview) {
          previews[key] = { at: state.updatedAt, key: scanned.previewKey || '', data: scanned.preview };
        }
        persistUsageCache();
        return scanned.data;
      })
      .catch((error) => {
        state.error = error && error.message ? error.message : String(error || '统计失败');
      })
      .then(() => {
        state.scanning = false;
        state.inFlight = null;
      });
    state.inFlight = promise;
    return promise;
  }
  function ensure(key, { refresh = false, staleMs = OVERVIEW_STALE_MS } = {}) {
    const state = states[key];
    if (refresh || !state.data || Date.now() - state.updatedAt > staleMs) {
      startScan(key, { force: !!refresh });
    }
  }
  // 清理核对优先命中上次统计留下的匿名清单，过期时后台静默重扫并继续返回缓存，保证点击即时响应。
  function cachedPreview(key) {
    const entry = previews[key];
    if (!entry || !entry.data) return null;
    if (Date.now() - entry.at > OVERVIEW_STALE_MS) ensure(key, {});
    return {
      ...entry.data,
      items: Array.isArray(entry.data.items) ? entry.data.items.map((item) => ({ ...item })) : [],
    };
  }
  function clientTempSettings() {
    try { return { settings: clientTemp.readClientTempSettings(dataDir, profile, platform), settingsError: null }; }
    catch (error) { return { settings: null, settingsError: error && error.message ? error.message : '统计失败 请重试' }; }
  }
  function clientTempView() {
    const state = states.clientTemp;
    const { settings, settingsError } = clientTempSettings();
    if (settings && !settings.supported) {
      return { supported: false, scanning: false, updatedAt: state.updatedAt || 0, error: null };
    }
    if (!settings) {
      return { supported: profile.capabilities && profile.capabilities.clientTempCleanup !== false,
        scanning: state.scanning, updatedAt: state.updatedAt || 0, error: settingsError };
    }
    const cached = state.data && state.data.supported ? state.data : {};
    return {
      supported: true,
      retentionDays: settings.retentionDays,
      pending: settings.pending,
      lastResult: settings.lastResult,
      bytes: 0, files: 0, cleanableBytes: 0, cleanableFiles: 0, cleanableCount: 0, cleanableItems: [],
      listTruncated: false, incomplete: false,
      ...cached,
      pending: settings.pending,
      lastResult: settings.lastResult,
      retentionDays: settings.retentionDays,
      scanning: !!state.scanning,
      updatedAt: state.updatedAt || 0,
      error: state.error || null,
    };
  }
  function categoryView(key) {
    const state = states[key];
    const view = {
      ...(state.data || {}),
      scanning: !!state.scanning,
      updatedAt: state.updatedAt || 0,
      error: state.error || null,
    };
    if (key === 'logs' || key === 'backups') view.lastResult = cleanupState[key] || null;
    return view;
  }
  return {
    layout,
    getClientTemp({ refresh = false } = {}) {
      ensure('clientTemp', { refresh, staleMs: CLIENT_TEMP_STALE_MS });
      return clientTempView();
    },
    getOverview({ refresh = false } = {}) {
      for (const key of ['clientTemp', 'logs', 'backups', 'clientData']) ensure(key, { refresh });
      const categories = {
        clientTemp: clientTempView(),
        logs: categoryView('logs'),
        backups: categoryView('backups'),
        clientData: categoryView('clientData'),
      };
      const refreshing = Object.values(states).some((state) => state.scanning);
      const updatedAt = Math.max(...Object.values(states).map((state) => state.updatedAt || 0));
      // 可清理合计只累加互不重叠的三类清理入口（临时文件根目录、日志根目录、同步备份目录）。
      const cleanableBytes = Object.values(categories).reduce((sum, item) => {
        if (!item || item.supported === false) return sum;
        return sum + (Number(item.cleanableBytes) || 0);
      }, 0);
      return {
        profile: { id: profile.id || '', kind: profile.kind || '' },
        updatedAt,
        refreshing,
        cleanableBytes,
        disk: readDiskSpaceSync(dataDir, statfsSync),
        autoCleanup: autoCleanupView(),
        categories,
      };
    },
    previewLogCleanup() {
      const cached = cachedPreview('logs');
      if (cached) return cached;
      const plan = planLogCleanup(dataDir, { now: now(), includeCurrent: true });
      return {
        items: plan.items.map((item) => ({ bytes: item.bytes, modifiedAt: item.modifiedAt, kind: item.kind })),
        cleanableCount: plan.cleanableCount,
        cleanableBytes: plan.cleanableBytes,
        totalFiles: plan.totalFiles,
        totalBytes: plan.totalBytes,
        auxMaxAgeDays: plan.auxMaxAgeDays,
      };
    },
    runLogCleanup() {
      const result = runLogCleanup(dataDir, { now: now(), includeCurrent: true });
      cleanupState.logs = {
        at: now(), removed: result.removed, removedBytes: result.removedBytes, skipped: result.skipped,
      };
      writeCleanupState(dataDir, cleanupState);
      previews.logs = null;
      persistUsageCache();
      startScan('logs');
      return result;
    },
    previewClientTempCleanup() {
      const cached = cachedPreview('clientTemp');
      if (cached) return cached;
      return clientTemp.previewClientTempCleanup(dataDir, profile, { platform, systemTempDir, clock: now, useScanCache: true });
    },
    runClientTempCleanup() {
      return clientTemp.runClientTempCleanup(dataDir, profile, { platform, systemTempDir, clock: now, useScanCache: true }).then((result) => {
        previews.clientTemp = null;
        persistUsageCache();
        startScan('clientTemp', { force: true });
        return result;
      });
    },
    previewSyncBackupCleanup(cleanupOptions = {}) {
      const resolved = resolveSyncBackupOptions(cleanupOptions);
      const entry = previews.backups;
      if (entry && entry.data && entry.key === resolved.keepCount + ':' + resolved.maxAgeDays) {
        const cached = cachedPreview('backups');
        if (cached) return cached;
      }
      return previewSyncBackupCleanup(dataDir, { ...cleanupOptions, now: now() });
    },
    runSyncBackupCleanup(cleanupOptions = {}) {
      const result = runSyncBackupCleanup(dataDir, { ...cleanupOptions, now: now() });
      cleanupState.backups = {
        at: now(), removed: result.removed, removedBytes: result.removedBytes, skipped: result.skipped,
        retainedRecovery: result.retainedRecovery || 0,
      };
      writeCleanupState(dataDir, cleanupState);
      previews.backups = null;
      persistUsageCache();
      startScan('backups');
      return result;
    },
    setAutoCleanup(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('自动清理设置无效');
      }
      for (const key of ['logs', 'backups']) {
        if (input[key] !== undefined && typeof input[key] !== 'boolean') {
          throw new Error('自动清理设置无效');
        }
      }
      if (input.logs !== undefined) autoCleanup.logs = input.logs;
      if (input.backups !== undefined) autoCleanup.backups = input.backups;
      writeAutoCleanupState(dataDir, autoCleanup);
      return autoCleanupView();
    },
    runAutoCleanup(options = {}) {
      const logsEnabled = !!autoCleanup.logs;
      const backupsEnabled = !!autoCleanup.backups;
      if (!logsEnabled && !backupsEnabled) return { skipped: 'disabled', logs: null, backups: null };
      const currentMs = now();
      const dateKey = localDateKey(currentMs);
      if (!options.force && autoCleanup.lastRunDate === dateKey) {
        return { skipped: 'already-ran', logs: null, backups: null };
      }
      const result = { skipped: '', logs: null, backups: null };
      let changed = false;
      if (logsEnabled) {
        // 自动清理只处理旧轮转日志和过期更新日志，保留正在写入的 daemon/启动器日志。
        const logsResult = runLogCleanup(dataDir, { now: currentMs, includeCurrent: false });
        result.logs = logsResult;
        cleanupState.logs = {
          at: currentMs, removed: logsResult.removed, removedBytes: logsResult.removedBytes, skipped: logsResult.skipped,
        };
        previews.logs = null;
        changed = true;
      }
      if (backupsEnabled) {
        const backupsResult = runSyncBackupCleanup(dataDir, {
          keepCount: SYNC_BACKUP_KEEP_DEFAULT, maxAgeDays: SYNC_BACKUP_MAX_AGE_DAYS, now: currentMs,
        });
        result.backups = backupsResult;
        cleanupState.backups = {
          at: currentMs, removed: backupsResult.removed, removedBytes: backupsResult.removedBytes,
          skipped: backupsResult.skipped, retainedRecovery: backupsResult.retainedRecovery || 0,
        };
        previews.backups = null;
        changed = true;
      }
      if (changed) {
        writeCleanupState(dataDir, cleanupState);
        autoCleanup.lastRunDate = dateKey;
        writeAutoCleanupState(dataDir, autoCleanup);
        persistUsageCache();
        if (logsEnabled) startScan('logs', { force: true });
        if (backupsEnabled) startScan('backups', { force: true });
      }
      return result;
    },
    warm() {
      for (const key of ['clientTemp', 'logs', 'backups', 'clientData']) ensure(key, {});
    },
    refresh(key) {
      if (key && states[key]) return startScan(key, { force: true });
      return Promise.all(Object.keys(states).map((name) => startScan(name, { force: true })));
    },
  };
}

module.exports = {
  LOG_AUX_MAX_AGE_DAYS, SYNC_BACKUP_KEEP_DEFAULT, SYNC_BACKUP_MAX_AGE_DAYS,
  resolveStorageLayout, measureTree, inspectClientData, inspectBackups,
  planLogCleanup, runLogCleanup, previewSyncBackupCleanup, runSyncBackupCleanup,
  createStorageUsageService,
};
