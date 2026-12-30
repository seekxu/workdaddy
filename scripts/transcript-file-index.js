'use strict';

const fs = require('node:fs');
const path = require('node:path');

const indexCache = new Map();
const MAX_CACHED_ROOTS = 4;
// Directory mtime resolution can be coarse on some filesystems; never reuse a
// cached path map for longer than this short TTL.
const INDEX_CACHE_TTL_MS = 1000;
const RECOVERABLE_DIR_ERRORS = new Set(['EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'ENFILE', 'EIO']);

function recoverableDirError(error) {
  return !!(error && RECOVERABLE_DIR_ERRORS.has(error.code));
}

// Build a per-scan index of transcript paths. A list request must not probe every
// project directory for every session: that cost grows as sessions × projects.
// The index contains paths only; callers still lstat the selected files so
// symlinks, concurrent deletion and size changes keep their existing semantics.
async function buildTranscriptFileIndex(dataRoot, options = {}) {
  const empty = new Map();
  const markPartial = (map) => {
    try { Object.defineProperty(map, 'partial', { value: true, enumerable: false }); } catch (_) {}
    return map;
  };
  let hadError = false;
  const report = (message, error) => {
    hadError = true;
    if (typeof options.onError === 'function') {
      try { options.onError(message, error); } catch (_) {}
    }
  };
  const rawRoot = dataRoot == null ? '' : String(dataRoot).trim();
  if (!rawRoot) return empty;
  let root;
  try { root = await fs.promises.realpath(path.resolve(rawRoot)); }
  catch (error) {
    if (error && error.code === 'ENOENT') return empty;
    if (recoverableDirError(error)) { report('解析会话数据根失败', error); return markPartial(empty); }
    throw error;
  }
  const projects = path.join(root, 'projects');
  let projectsStat;
  try { projectsStat = await fs.promises.lstat(projects); }
  catch (error) {
    if (error && error.code === 'ENOENT') return empty;
    if (recoverableDirError(error)) { report('读取会话项目根目录失败', error); return markPartial(empty); }
    throw error;
  }
  if (!projectsStat.isDirectory() || projectsStat.isSymbolicLink()) return empty;

  let projectsEntries;
  try { projectsEntries = await fs.promises.readdir(projects, { withFileTypes: true }); }
  catch (error) {
    if (error && error.code === 'ENOENT') return empty;
    if (recoverableDirError(error)) { report('读取会话项目目录列表失败', error); return markPartial(empty); }
    throw error;
  }
  // Directory mtime/size/ctime changes when a transcript is added, removed or
  // renamed. Validate those cheap stats before reusing the path map; callers
  // still lstat matched files for current sizes and symlink rejection.
  const directories = [];
  const fingerprint = [];
  for (const project of projectsEntries) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const dir = path.join(projects, project.name);
    try {
      const stat = await fs.promises.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      directories.push(dir);
      fingerprint.push(project.name + ':' + stat.mtimeMs + ':' + stat.ctimeMs + ':' + stat.size);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      // Single unreadable/transient project directory must not abort the whole
      // scan; keep an error marker so permissions recovering changes the key.
      report('读取项目目录状态失败', error);
      fingerprint.push(project.name + ':error');
    }
  }
  const key = fingerprint.join('|');
  if (!hadError) {
    const cached = indexCache.get(root);
    if (cached && cached.key === key && Date.now() - cached.at < INDEX_CACHE_TTL_MS) return cached.index;
  }

  const index = new Map();
  const directoriesById = new Map();
  const entriesByDir = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, directories.length) }, async () => {
    while (next < directories.length) {
      const dir = directories[next++];
      try { entriesByDir.set(dir, await fs.promises.readdir(dir, { withFileTypes: true })); }
      catch (error) {
        if (error && error.code === 'ENOENT') entriesByDir.set(dir, []);
        else {
          report('读取项目会话目录失败', error);
          entriesByDir.set(dir, []);
        }
      }
    }
  }));
  for (const dir of directories) {
    for (const entry of entriesByDir.get(dir) || []) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // 目录索引给体积扫描用：projects/<工作区>/<id> 是同会话附件目录，
        // 只有真实存在才列出来，调用方不必对每个候选路径做一次失败 lstat。
        const keys = new Set([entry.name]);
        const suffix = /^(.*)\.jsonl$/.exec(entry.name);
        if (suffix && suffix[1]) keys.add(suffix[1]);
        for (const id of keys) {
          if (!id) continue;
          if (!directoriesById.has(id)) directoriesById.set(id, []);
          directoriesById.get(id).push(file);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const match = /^(.*)\.jsonl$/.exec(entry.name);
      // 同时保留原始文件名：会话 ID 本身以 .jsonl 结尾时，旧实现也会探测
      // projects/<project>/<id> 目录，不能只保留去掉扩展名的键。
      for (const id of new Set([entry.name, ...(match ? [match[1]] : [])])) {
        if (!id) continue;
        if (!index.has(id)) index.set(id, []);
        index.get(id).push(file);
      }
    }
  }
  Object.defineProperty(index, 'directories', { value: directoriesById, enumerable: false });
  // 目录读取有可恢复错误时索引可能不完整：调用方不能把「索引里没有」
  // 当成「会话没有转录文件」而清理真实会话。
  Object.defineProperty(index, 'partial', { value: hadError, enumerable: false });
  if (!hadError) {
    indexCache.set(root, { key, index, at: Date.now() });
    while (indexCache.size > MAX_CACHED_ROOTS) indexCache.delete(indexCache.keys().next().value);
  }
  return index;
}

module.exports = { buildTranscriptFileIndex };
