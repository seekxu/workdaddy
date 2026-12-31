'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { replaceFileWithRetry } = require('./atomic-file-write');
const { samePath } = require('./platform.js');
const RETENTION_DAYS = 7;
const MAX_DEPTH = 64;
const SCAN_CONCURRENCY = 48;
const SCAN_CHUNK = 64;
const SCAN_CACHE_VERSION = 2;
const SCAN_CACHE_MAX_BYTES = 8 * 1024 * 1024;

function scanCacheFile(dataDir, profile) {
  const id = String((profile && profile.id) || 'default').replace(/[^a-z0-9._-]/gi, '_');
  return path.join(dataDir, `client-temp-scan-cache-${id}.json`);
}

function rootsKey(roots) {
  return roots.map((root) => `${root.kind}:${root.path}`).join('|');
}

function readScanCache(dataDir, profile, roots, cutoff) {
  try {
    const file = scanCacheFile(dataDir, profile);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > SCAN_CACHE_MAX_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== SCAN_CACHE_VERSION) return null;
    if ((parsed.profileId || '') !== (profile && profile.id || '')) return null;
    if (parsed.rootsKey !== rootsKey(roots)) return null;
    // 截止时间前移时旧的“可清理”结论可能失效，必须完整重扫。
    if (!Number.isFinite(parsed.cutoff) || parsed.cutoff > cutoff) return null;
    const entries = new Map();
    if (Array.isArray(parsed.entries)) {
      for (const item of parsed.entries) {
        if (!item || typeof item.name !== 'string' || !item.name) continue;
        if (!Number.isInteger(item.r) || item.r < 0 || item.r >= roots.length) continue;
        const modifiedAt = Number.isFinite(item.modifiedAt) && item.modifiedAt > 0 ? item.modifiedAt : 0;
        const m = Number.isFinite(item.m) && item.m > 0 ? item.m : modifiedAt;
        if (!m) continue;
        if (!Number.isFinite(item.bytes) || item.bytes < 0 || !Number.isFinite(item.files) || item.files < 0) continue;
        const old = item.old === true;
        const safe = item.safe === true;
        const protectedEntry = item.protected === true;
        const signature = typeof item.signature === 'string' ? item.signature : '';
        if (old && safe && !signature) continue;
        entries.set(`${item.r}:${item.name}`, {
          name: item.name, r: item.r, m, bytes: item.bytes, files: item.files,
          old, safe, protected: protectedEntry, modifiedAt, signature,
        });
      }
    }
    return entries;
  } catch (_) { return null; }
}

function writeScanCache(dataDir, profile, roots, cutoff, entries) {
  try {
    const payload = {
      version: SCAN_CACHE_VERSION,
      profileId: profile && profile.id || '',
      rootsKey: rootsKey(roots),
      cutoff,
      entries: Array.from(entries.values()).map((item) => ({
        name: item.name, r: item.r, m: item.m, bytes: item.bytes, files: item.files,
        old: item.old === true, safe: item.safe === true, protected: item.protected === true,
        modifiedAt: item.modifiedAt, signature: item.signature || '',
      })),
    };
    const body = JSON.stringify(payload);
    if (body.length > SCAN_CACHE_MAX_BYTES) return;
    const file = scanCacheFile(dataDir, profile);
    replaceFileWithRetry(file, body, 0o600);
  } catch (_) {}
}

// 全局并发闸门：整棵临时目录树共享同一上限，避免目录嵌套时并发数指数膨胀或串行等待。
function createScanLimiter(max) {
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

const CLIENT_TEMP_PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
// 客户端未通过启动器隔离临时目录时（手工启动或旧版启动器），临时项目落在系统临时目录，
// 按产品真实前缀区分归属：WorkBuddy 写 workbuddy-*，CodeBuddy 系写 codebuddy-*。
const PRODUCT_TEMP_PREFIXES = {
  workbuddy: /^workbuddy-/i,
  codebuddy: /^codebuddy-/i,
};

function isClientTempSupported(profile, platform) {
  const info = profile || {};
  return platform === 'win32' && !info.customTarget && CLIENT_TEMP_PROFILES.includes(info.id) &&
    (!info.capabilities || info.capabilities.clientTempCleanup !== false);
}

function supported(profile, platform) {
  return isClientTempSupported(profile, platform);
}

function tempPrefix(profile) {
  const info = profile || {};
  const kind = String(info.kind || info.id || '').toLowerCase();
  if (kind.startsWith('codebuddy')) return PRODUCT_TEMP_PREFIXES.codebuddy;
  if (kind.startsWith('workbuddy')) return PRODUCT_TEMP_PREFIXES.workbuddy;
  return null;
}

function resolveSystemTempDir(options) {
  const explicit = options && typeof options.systemTempDir === 'string' ? options.systemTempDir : '';
  if (explicit) return path.isAbsolute(explicit) ? path.resolve(explicit) : '';
  let dir = '';
  try { dir = os.tmpdir(); } catch (_) { dir = ''; }
  return dir && path.isAbsolute(dir) ? path.resolve(dir) : '';
}

function paths(dataDir, profile) {
  if (!path.isAbsolute(dataDir)) throw new Error('临时文件数据目录必须是绝对路径');
  return {
    parent: path.join(dataDir, 'client-tmp'),
    root: path.join(dataDir, 'client-tmp', profile.id),
    state: path.join(dataDir, `client-temp-cleanup-${profile.id}.json`),
    lock: path.join(dataDir, `.client-temp-cleanup-${profile.id}.lock`),
  };
}

function tempRoots(dataDir, profile, options) {
  const locations = paths(dataDir, profile);
  const roots = [{ kind: 'isolated', path: locations.root, filter: null }];
  const filter = tempPrefix(profile);
  const systemDir = resolveSystemTempDir(options);
  if (filter && systemDir && !samePath(systemDir, locations.root) &&
      !samePath(systemDir, locations.parent) && !samePath(systemDir, dataDir)) {
    roots.push({ kind: 'system', path: systemDir, filter: filter });
  }
  return { locations, roots };
}

function readState(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) throw Error();
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!state || typeof state.pending !== 'boolean' || (state.pending &&
        (!Number.isFinite(state.requestedAt) || state.requestedAt <= 0 || typeof state.id !== 'string'))) throw Error();
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { pending: false };
    throw new Error('临时文件清理设置无法读取 请检查数据目录');
  }
}

function saveState(file, state) {
  readState(file); // Reject links and malformed settings instead of replacing them.
  replaceFileWithRetry(file, JSON.stringify(state) + '\n', 0o600);
}

function checkCleanupLock(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 40) throw Error('invalid');
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('invalid');
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') { fs.unlinkSync(file); return; }
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
  }
  throw new Error('临时文件清理已在进行或锁状态无法验证 请稍后启动');
}

async function assertRoot(locations) {
  for (const file of [locations.parent, locations.root]) {
    try {
      const stat = await fs.promises.lstat(file);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('临时文件目录不是普通目录 已停止清理');
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  return true;
}

// No file contents or names leave this module. Never follow links or remove
// updater caches: cached Setup.exe may be a pending official client update.
// The scan intentionally has no entry count or wall-clock truncation: the
// caller runs it in the background and caches the result.
async function scanEntry(file, cutoff, depth = 0, needSignature = true, limit = (task) => Promise.resolve().then(task)) {
  if (depth > MAX_DEPTH) throw new Error('临时文件目录层级过深');
  const stat = await limit(() => fs.promises.lstat(file));
  const updaterCache = /^(?:workbuddy|codebuddy)-update(?:-|$)/i.test(path.basename(file));
  let safe = !stat.isSymbolicLink() && !updaterCache;
  let protectedEntry = updaterCache;
  let bytes = stat.isFile() ? stat.size : 0;
  let files = stat.isFile() ? 1 : 0;
  const oldSelf = stat.mtimeMs < cutoff;
  let old = oldSelf;
  // 只有可能被判定为可清理（自身时间早于截止时间）的子树才需要计算摘要，
  // 近期文件与目录跳过逐个 sha256，避免扫描新鲜临时目录时白算哈希。
  const sigNeeded = needSignature && oldSelf && !stat.isSymbolicLink();
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    const names = (await limit(() => fs.promises.readdir(file))).sort();
    const parts = [];
    for (let offset = 0; offset < names.length; offset += SCAN_CHUNK) {
      const batch = names.slice(offset, offset + SCAN_CHUNK);
      const children = await Promise.all(batch.map((name) => scanEntry(path.join(file, name), cutoff, depth + 1, sigNeeded, limit)));
      for (let i = 0; i < batch.length; i++) {
        const child = children[i];
        bytes += child.bytes;
        files += child.files;
        old = old && child.old;
        safe = safe && child.safe;
        protectedEntry = protectedEntry || !!child.protected;
        if (sigNeeded) parts.push([batch[i], child.signature]);
      }
    }
    let signature = '';
    if (sigNeeded && old) {
      const digest = crypto.createHash('sha256').update([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'));
      for (const [name, childSignature] of parts) digest.update(JSON.stringify([name, childSignature]));
      signature = digest.digest('hex');
    }
    return {
      bytes, files, old, safe, protected: protectedEntry, modifiedAt: Math.round(Number(stat.mtimeMs) || 0),
      mtimeMs: Number(stat.mtimeMs) || 0, signature,
    };
  } else if (!stat.isFile() || stat.nlink !== 1) safe = false;
  let signature = '';
  if (sigNeeded && old) {
    signature = crypto.createHash('sha256').update([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')).digest('hex');
  }
  return {
    bytes, files, old, safe, protected: protectedEntry, modifiedAt: Math.round(Number(stat.mtimeMs) || 0),
    mtimeMs: Number(stat.mtimeMs) || 0, signature,
  };
}

async function assertSystemRoot(rootPath) {
  try {
    const stat = await fs.promises.lstat(rootPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return false;
  }
}

async function scan(locations, roots, cutoff, options = {}) {
  const result = {
    bytes: 0, files: 0, cleanableBytes: 0, cleanableFiles: 0,
    protectedBytes: 0, protectedFiles: 0, recentBytes: 0, recentFiles: 0,
    incomplete: false, entries: [],
  };
  const countTopEntry = (entry) => {
    result.bytes += entry.bytes;
    result.files += entry.files;
    if (entry.safe && entry.old) {
      result.cleanableBytes += entry.bytes;
      result.cleanableFiles += entry.files;
      result.entries.push(entry);
    } else if (entry.protected) {
      result.protectedBytes += entry.bytes;
      result.protectedFiles += entry.files;
    } else {
      result.recentBytes += entry.bytes;
      result.recentFiles += entry.files;
    }
  };
  const limit = createScanLimiter(SCAN_CONCURRENCY);
  const useCache = options.useScanCache === true;
  const cachedEntries = useCache ? readScanCache(options.dataDir, options.profile, roots, cutoff) : null;
  const nextCacheEntries = new Map();
  for (let rootIndex = 0; rootIndex < roots.length; rootIndex++) {
    const root = roots[rootIndex];
    const carryOverCache = () => {
      if (!cachedEntries) return;
      for (const [key, item] of cachedEntries) {
        if (item.r === rootIndex) nextCacheEntries.set(key, item);
      }
    };
    let available = false;
    if (root.kind === 'isolated') {
      available = await assertRoot(locations);
    } else {
      const ready = await assertSystemRoot(root.path);
      if (ready === null) { carryOverCache(); continue; }
      if (!ready) { result.incomplete = true; carryOverCache(); continue; }
      available = true;
    }
    if (!available) { carryOverCache(); continue; }
    let names;
    try { names = (await limit(() => fs.promises.readdir(root.path))).sort(); }
    catch (_) { result.incomplete = true; carryOverCache(); continue; }
    names = names.filter((name) => !root.filter || root.filter.test(name));
    for (let offset = 0; offset < names.length; offset += SCAN_CHUNK) {
      const batch = names.slice(offset, offset + SCAN_CHUNK);
      const cachedInBatch = new Map();
      const pending = [];
      const freshToCheck = [];
      for (const name of batch) {
        const cached = cachedEntries && cachedEntries.get(`${rootIndex}:${name}`);
        if (!cached) { pending.push(name); continue; }
        if (cached.old) {
          if (cached.modifiedAt < cutoff) cachedInBatch.set(name, cached);
          else pending.push(name);
          continue;
        }
        // 近期项缓存：顶层 mtime 未变化时复用整棵子树结果，避免每次刷新重扫数千个活跃小目录。
        if (cached.modifiedAt >= cutoff) freshToCheck.push(name);
        else pending.push(name);
      }
      const checked = await Promise.all(freshToCheck.map(async (name) => {
        try {
          const info = await limit(() => fs.promises.lstat(path.join(root.path, name)));
          const cached = cachedEntries.get(`${rootIndex}:${name}`);
          if (Math.round(Number(info.mtimeMs)) === Math.round(cached.m)) return { name, cached };
        } catch (_) {}
        return { name, miss: true };
      }));
      for (const item of checked) {
        if (item.cached) cachedInBatch.set(item.name, item.cached);
        else pending.push(item.name);
      }
      const scanned = await Promise.all(pending.map(async (name) => {
        try { return { name, entry: await scanEntry(path.join(root.path, name), cutoff, 0, true, limit) }; }
        catch (_) { return { name, error: true }; }
      }));
      const scannedByName = new Map(scanned.map((item) => [item.name, item]));
      for (const name of batch) {
        const cached = cachedInBatch.get(name);
        if (cached) {
          countTopEntry({
            name, root: root.path, kind: root.kind, filter: root.filter,
            bytes: cached.bytes, files: cached.files, old: !!cached.old, safe: !!cached.safe,
            protected: !!cached.protected, modifiedAt: cached.modifiedAt || 0, signature: cached.signature || '',
          });
          nextCacheEntries.set(`${rootIndex}:${name}`, cached);
          continue;
        }
        const item = scannedByName.get(name);
        if (!item || item.error) { result.incomplete = true; continue; }
        const entry = item.entry;
        countTopEntry({ name, root: root.path, kind: root.kind, filter: root.filter, ...entry });
        nextCacheEntries.set(`${rootIndex}:${name}`, {
          name, r: rootIndex, m: entry.mtimeMs || entry.modifiedAt || 0, bytes: entry.bytes, files: entry.files,
          old: !!entry.old, safe: !!entry.safe, protected: !!entry.protected, modifiedAt: entry.modifiedAt || 0,
          signature: entry.signature || '',
        });
      }
    }
  }
  if (useCache) writeScanCache(options.dataDir, options.profile, roots, cutoff, nextCacheEntries);
  return result;
}

function readClientTempSettings(dataDir, profile, platform = process.platform) {
  if (!supported(profile, platform)) return { supported: false };
  const locations = paths(dataDir, profile);
  const state = readState(locations.state);
  return {
    supported: true,
    retentionDays: RETENTION_DAYS,
    pending: state.pending === true,
    lastResult: state.lastResult || null,
  };
}

async function inspectClientTemp(dataDir, profile, platform = process.platform, options = {}) {
  if (!supported(profile, platform)) return { supported: false };
  const { locations, roots } = tempRoots(dataDir, profile, options);
  const state = readState(locations.state);
  const { entries, ...sizes } = await scan(
    locations, roots, (state.pending ? state.requestedAt : Date.now()) - RETENTION_DAYS * 86400000,
    { useScanCache: options.useScanCache === true, profile, dataDir },
  );
  // 列表只回字节数与修改时间，临时项目的名字与内容仍留在模块内。
  const cleanableItems = entries.slice(0, 100).map((entry) => ({ bytes: entry.bytes, modifiedAt: entry.modifiedAt || 0 }));
  return {
    supported: true, retentionDays: RETENTION_DAYS, pending: state.pending, lastResult: state.lastResult || null,
    cleanableCount: entries.length, cleanableItems, listTruncated: entries.length > cleanableItems.length, ...sizes,
  };
}

function requestClientTempCleanup(dataDir, profile, pending, platform = process.platform) {
  if (!supported(profile, platform) || typeof pending !== 'boolean') throw new Error('仅 Windows 支持布尔值清理请求');
  const locations = paths(dataDir, profile);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const old = readState(locations.state);
  saveState(locations.state, { pending, id: crypto.randomUUID(), requestedAt: Date.now(), lastResult: old.lastResult || null });
  return { supported: true, pending };
}

async function runPendingClientTempCleanup(dataDir, profile, { platform = process.platform, isStopped, deleteBudgetMs, clock, systemTempDir } = {}) {
  if (!supported(profile, platform)) return { skipped: 'unsupported' };
  const { locations, roots } = tempRoots(dataDir, profile, { systemTempDir });
  const now = typeof clock === 'function' ? clock : () => Date.now();
  const budgetMs = Number.isFinite(deleteBudgetMs) && deleteBudgetMs >= 0 ? deleteBudgetMs : 30000;
  // Even a cancelled request must not allow another launcher past an active cleanup.
  checkCleanupLock(locations.lock);
  let state;
  try { state = readState(locations.state); } catch (_) { return { skipped: 'invalid-settings' }; }
  if (!state.pending) return { skipped: 'not-requested' };
  const stopped = async () => { try { return typeof isStopped === 'function' && await isStopped() === true; } catch (_) { return false; } };
  if (!await stopped()) return { skipped: 'client-running-or-unknown' };
  // Another launcher must not start the client while this cleanup owns the lock.
  try { fs.writeFileSync(locations.lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('临时文件清理已在进行 请稍后启动');
    throw error;
  }
  const result = { removedBytes: 0, removedEntries: 0, skippedEntries: 0, incomplete: false };
  try {
    const cutoff = state.requestedAt - RETENTION_DAYS * 86400000;
    const planned = await scan(locations, roots, cutoff);
    result.incomplete = planned.incomplete;
    // 大目录优先清理，让一次启动的预算尽量释放更多空间。
    const ordered = planned.entries.slice().sort((a, b) =>
      b.bytes - a.bytes || a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
    let lastProcessCheck = 0;
    const deadline = now() + budgetMs;
    let processed = 0;
    let failedEntries = 0;
    for (const entry of ordered) {
      if (now() > deadline) { result.incomplete = true; break; }
      const current = readState(locations.state);
      if (!current.pending || current.id !== state.id) return { ...result, skipped: 'cancelled' };
      if (now() - lastProcessCheck > 2000) {
        if (!await stopped()) return { ...result, skipped: 'client-running' };
        lastProcessCheck = now();
      }
      processed++;
      try {
        const isolated = entry.kind === 'isolated';
        if (isolated) {
          if (!await assertRoot(locations)) { failedEntries++; continue; }
        } else {
          if (!entry.filter || !entry.filter.test(entry.name)) { result.skippedEntries++; continue; }
          if (await assertSystemRoot(entry.root) !== true) { failedEntries++; continue; }
        }
        const target = path.join(entry.root, entry.name);
        const fresh = await scanEntry(target, cutoff);
        if (!fresh.safe || !fresh.old || fresh.signature !== entry.signature) { result.skippedEntries++; continue; }
        if (isolated ? !await assertRoot(locations) : await assertSystemRoot(entry.root) !== true) { failedEntries++; continue; }
        await fs.promises.rm(target, { recursive: true, force: false, maxRetries: 0 });
        result.removedBytes += entry.bytes;
        result.removedEntries++;
      } catch (_) { result.skippedEntries++; failedEntries++; }
    }
    const remaining = ordered.length - processed;
    const pendingRemaining = remaining + failedEntries;
    const current = readState(locations.state);
    if (current.id === state.id) {
      if (pendingRemaining > 0) {
        // 未处理完或存在暂时删不掉的项：保持已安排状态，下次启动继续清理。
        result.incomplete = true;
        saveState(locations.state, {
          pending: true, id: state.id, requestedAt: state.requestedAt,
          lastResult: { ...result, remaining: pendingRemaining, finishedAt: 0 },
        });
      } else {
        saveState(locations.state, { pending: false, lastResult: { ...result, remaining: 0, finishedAt: now() } });
      }
    }
    return pendingRemaining > 0 ? { ...result, remaining: pendingRemaining } : result;
  } catch (_) {
    return { ...result, skipped: 'scan-failed' };
  } finally { fs.unlinkSync(locations.lock); }
}

// 只读预览：与立即清理使用同一套 7 天截止时间与安全规则，返回匿名条目（仅字节数与修改时间）。
async function previewClientTempCleanup(dataDir, profile, { platform = process.platform, systemTempDir, clock, useScanCache } = {}) {
  if (!supported(profile, platform)) throw new Error('当前客户端不支持清理客户端临时文件');
  const { locations, roots } = tempRoots(dataDir, profile, { systemTempDir });
  const now = typeof clock === 'function' ? clock : () => Date.now();
  const planned = await scan(locations, roots, now() - RETENTION_DAYS * 86400000, {
    useScanCache: useScanCache === true, profile, dataDir,
  });
  const items = planned.entries.slice(0, 100).map((entry) => ({ bytes: entry.bytes, modifiedAt: entry.modifiedAt || 0 }));
  return {
    supported: true,
    retentionDays: RETENTION_DAYS,
    cleanableCount: planned.entries.length,
    cleanableBytes: planned.cleanableBytes,
    cleanableFiles: planned.cleanableFiles,
    totalBytes: planned.bytes,
    totalFiles: planned.files,
    incomplete: planned.incomplete,
    listTruncated: planned.entries.length > items.length,
    items,
  };
}

// 立即清理 7 天未修改且安全的临时项目。正在使用或复核不通过的项目跳过并计数，
// 清理摘要写回临时文件状态文件（已安排的旧版下次启动清理请求保持原样）。
async function runClientTempCleanup(dataDir, profile, {
  platform = process.platform, systemTempDir, clock, deleteBudgetMs, useScanCache,
} = {}) {
  if (!supported(profile, platform)) throw new Error('当前客户端不支持清理客户端临时文件');
  const { locations, roots } = tempRoots(dataDir, profile, { systemTempDir });
  const now = typeof clock === 'function' ? clock : () => Date.now();
  const budgetMs = Number.isFinite(deleteBudgetMs) && deleteBudgetMs >= 0 ? deleteBudgetMs : 30000;
  const old = readState(locations.state);
  checkCleanupLock(locations.lock);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(locations.lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('临时文件清理已在进行 请稍后重试');
    throw error;
  }
  const result = { removed: 0, removedBytes: 0, skipped: 0, incomplete: false, remaining: 0 };
  try {
    const cutoff = now() - RETENTION_DAYS * 86400000;
    const planned = await scan(locations, roots, cutoff, {
      useScanCache: useScanCache === true, profile, dataDir,
    });
    result.incomplete = planned.incomplete;
    // 大目录优先清理，让一次点击尽量释放更多空间。
    const ordered = planned.entries.slice().sort((a, b) =>
      b.bytes - a.bytes || a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
    const deadline = now() + budgetMs;
    let failed = 0;
    let processed = 0;
    for (const entry of ordered) {
      if (now() > deadline) { result.incomplete = true; break; }
      processed++;
      try {
        const isolated = entry.kind === 'isolated';
        if (isolated) {
          if (!await assertRoot(locations)) { failed++; continue; }
        } else {
          if (!entry.filter || !entry.filter.test(entry.name)) { failed++; continue; }
          if (await assertSystemRoot(entry.root) !== true) { failed++; continue; }
        }
        const target = path.join(entry.root, entry.name);
        const fresh = await scanEntry(target, cutoff);
        if (!fresh.safe || !fresh.old || fresh.signature !== entry.signature) { failed++; continue; }
        if (isolated ? !await assertRoot(locations) : await assertSystemRoot(entry.root) !== true) { failed++; continue; }
        await fs.promises.rm(target, { recursive: true, force: false, maxRetries: 0 });
        result.removed++;
        result.removedBytes += entry.bytes;
      } catch (_) { failed++; }
    }
    result.skipped = failed + (ordered.length - processed);
    result.remaining = result.skipped;
    const lastResult = {
      removedEntries: result.removed,
      removedBytes: result.removedBytes,
      skippedEntries: result.skipped,
      incomplete: result.incomplete || result.skipped > 0,
      remaining: result.remaining,
      finishedAt: now(),
    };
    saveState(locations.state, old.pending
      ? { pending: true, id: old.id, requestedAt: old.requestedAt, lastResult }
      : { pending: false, lastResult });
    return result;
  } finally { try { fs.unlinkSync(locations.lock); } catch (_) {} }
}

module.exports = {
  inspectClientTemp, readClientTempSettings, requestClientTempCleanup, runPendingClientTempCleanup,
  previewClientTempCleanup, runClientTempCleanup, isClientTempSupported,
};
