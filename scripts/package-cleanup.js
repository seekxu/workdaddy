'use strict';

// 升级后清理「已不在新包清单中的旧版包管理文件」（#138）。
// 安全原则：
// 1. 只删「旧清单 / 上次记录 / 历史已移除包文件」与「新包清单」的差集，绝不按目录通配扫描；
//    用户自行放进 scripts/ 的文件永远不在旧清单里，因此不会被当成残留删掉。
// 2. 永久排除 runtime/、scripts 根目录 .exe/.ps1/.cmd/.vbs/.ico、apply-update* / launcher*、
//    符号链接（含任一上级目录是符号链接的情况）与非 ASCII 路径。
// 3. 先备份再删除（调用方声明已有完整备份 --no-backup 时除外）；备份失败则不删该文件。
// 4. 清理本身永不阻断更新：所有单文件错误记入 failed 并继续，CLI 固定以 0 退出。

const fs = require('node:fs');
const path = require('node:path');

const MANIFEST_NAME = 'package-manifest.json';
const STATE_FILE_NAME = 'package-files-state.json';

// 5.2.0.21 之前没有 package-manifest.json；这里列出历史发布包中真实随包提供、后来已移除的
// 包内运行文件（不含 scripts/test/，测试文件从不进发布包）。用于首次从旧版升级时兜底。
// 前半批来自本仓库 Git 历史；growth-* / autostart / session-backup-housekeeping 及 4 个
// growth-one-click 自动化 JSON 来自重建仓库之前的旧发布包，未进入任何 manifest（#140）。
const LEGACY_REMOVED_FILES = Object.freeze([
  // 仓库历史中已删除的包内模块（#138）
  'account-bridge.js',
  'credit-rotation.js',
  'rotation-plan.js',
  'third-party-models.js',
  'wallpaper-video.js',
  'cdp-targets.js',
  'renderer-api-bridge.js',
  'theme-patches.js',
  'theme-vars.js',
  'builtin/automations/keep-accounts-active.json',
  // 更名前的启动脚本（旧包遗留，升级时清掉）
  'relaunch-with-cdp.sh',
  'relaunch-with-cdp-linux.sh',
  // 重建仓库前旧发布包遗留的旧脚本与内置自动化（#140）
  'growth-plane.js',
  'growth-resource-cleanup.js',
  'growth-session-cleanup.js',
  'autostart.js',
  'session-backup-housekeeping.js',
  'builtin/automations/growth-one-click-all-full.json',
  'builtin/automations/growth-one-click-all.json',
  'builtin/automations/growth-one-click-current-full.json',
  'builtin/automations/growth-one-click-current.json',
]);

const PROTECTED_ROOT_RE = /^[^/]+\.(?:exe|ps1|cmd|vbs|ico)$/i;
const PROTECTED_ROOT_PREFIX_RE = /^(?:apply-update|launcher)[^/]*$/i;

function normalizeRelPath(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/').replace(/^\/+/, '');
}

function isSafeRelativePath(rel) {
  const normalized = normalizeRelPath(rel);
  if (!normalized || normalized.startsWith('/') || /^[a-z]:/i.test(normalized)) return false;
  // 包内路径构建期已强制 ASCII；跳过非 ASCII 与控制字符可同时避开编码差异与用户自放文件。
  if (/[^\x20-\x7e]/.test(normalized)) return false;
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
    if (segment.endsWith('.') || segment.endsWith(' ')) return false;
    if (segment.includes(':') || /[/\\]/.test(segment)) return false;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment)) return false;
  }
  return true;
}

// 这些文件属于更新/启动基础设施或内置 Node 运行时，轻量包本身也不携带它们，绝不能清掉。
function isProtectedScriptPath(rel) {
  const normalized = normalizeRelPath(rel);
  if (normalized === MANIFEST_NAME) return true;
  if (/^runtime(?:\/|$)/i.test(normalized)) return true;
  const rootFile = !normalized.includes('/') ? normalized : null;
  if (rootFile && (PROTECTED_ROOT_RE.test(rootFile) || PROTECTED_ROOT_PREFIX_RE.test(rootFile))) return true;
  return false;
}

function sanitizeFileList(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const rel = normalizeRelPath(item);
    if (isSafeRelativePath(rel)) out.add(rel);
  }
  return Array.from(out).sort();
}

function readManifestFiles(manifestPath) {
  try {
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || parsed.schema !== 1 || !Array.isArray(parsed.files)) return null;
    const files = sanitizeFileList(parsed.files);
    return files.length ? files : null;
  } catch (_) {
    return null;
  }
}

function readStateFile(statePath) {
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      version: String(parsed.version || ''),
      files: sanitizeFileList(parsed.files),
    };
  } catch (_) {
    return null;
  }
}

function computeStaleCandidates({ newFiles, previousFiles = [], stateFiles = [], includeLegacy = true }) {
  const keep = new Set(sanitizeFileList(newFiles));
  const candidates = new Set();
  for (const list of [previousFiles, stateFiles, includeLegacy ? LEGACY_REMOVED_FILES : []]) {
    for (const raw of list) {
      const rel = normalizeRelPath(raw);
      if (!isSafeRelativePath(rel)) continue;
      if (keep.has(rel)) continue; // 新包仍携带同名文件（含未来重新引入）时一律保留
      if (isProtectedScriptPath(rel)) continue;
      candidates.add(rel);
    }
  }
  return Array.from(candidates).sort();
}

function resolveInside(scriptsDir, rel) {
  const target = path.resolve(scriptsDir, ...normalizeRelPath(rel).split('/'));
  const rootWithSep = path.resolve(scriptsDir) + path.sep;
  return target.startsWith(rootWithSep) ? target : null;
}

// 拒绝删除普通文件，也拒绝路径上任一祖先目录是指向别处的符号链接/ junction。
function isPlainFileWithoutSymlinkParents(scriptsDir, targetPath) {
  const rel = path.relative(scriptsDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const segments = rel.split(path.sep);
  let cursor = path.resolve(scriptsDir);
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (_) {
      return false;
    }
  }
  try {
    const st = fs.lstatSync(targetPath);
    return st.isFile() && !st.isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function copyBackupExclusive(source, backupFile) {
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  try {
    fs.copyFileSync(source, backupFile, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    // 上次同一轮清理已备份过原文件：沿用第一份原始备份，不覆盖。
    if (!error || error.code !== 'EEXIST') throw error;
  }
}

async function removeFileWithRetry(targetPath, attempts = 3) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.unlinkSync(targetPath);
      return;
    } catch (error) {
      lastError = error;
      if (error && error.code === 'ENOENT') return;
      await new Promise((resolve) => setTimeout(resolve, 150 * (i + 1)));
    }
  }
  throw lastError || new Error('删除失败');
}

function pruneEmptyParents(scriptsDir, rel) {
  const segments = normalizeRelPath(rel).split('/');
  segments.pop();
  while (segments.length) {
    const dir = resolveInside(scriptsDir, segments.join('/'));
    if (!dir) break;
    try {
      if (isProtectedScriptPath(segments.join('/')) && !segments.join('/').includes('/')) break;
      fs.rmdirSync(dir); // 非递归：非空目录会抛 ENOTEMPTY，天然安全
    } catch (_) {
      break; // 非空或占用即停止，不强行删除目录
    }
    segments.pop();
  }
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    // Windows 上目标被短暂占用时退回直接覆盖（仅状态文件，不影响安装目录）。
    try { fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); }
    catch (_) { throw error; }
  }
}

function detectDaemonVersion(appDir) {
  try {
    const text = fs.readFileSync(path.join(appDir, 'scripts', 'daemon.js'), 'utf8');
    const m = text.match(/const DAEMON_VERSION = '([^']+)'/);
    return m ? m[1] : '';
  } catch (_) {
    return '';
  }
}

async function cleanupStalePackageFiles(options = {}) {
  const appDir = options.appDir ? path.resolve(options.appDir) : '';
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : '';
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  if (!appDir || !fs.existsSync(path.join(appDir, 'scripts'))) {
    return { ok: true, skipped: true, reason: 'scripts-missing', removed: [], failed: [], removedCount: 0, failedCount: 0 };
  }
  const scriptsDir = path.join(appDir, 'scripts');
  const newFiles = readManifestFiles(path.join(scriptsDir, MANIFEST_NAME));
  if (!newFiles) {
    logger('[cleanup] 新包缺少有效 package-manifest.json 跳过旧脚本清理');
    return { ok: true, skipped: true, reason: 'manifest-unavailable', removed: [], failed: [], removedCount: 0, failedCount: 0 };
  }

  const version = String(options.currentVersion || detectDaemonVersion(appDir) || '').trim();
  const stateDir = dataDir ? path.join(dataDir, 'update') : path.join(appDir, 'update-state');
  const statePath = path.join(stateDir, STATE_FILE_NAME);
  const previousState = readStateFile(statePath);
  if (previousState && version && previousState.version === version && !options.force) {
    return { ok: true, skipped: true, reason: 'already-cleaned', removed: [], failed: [], removedCount: 0, failedCount: 0 };
  }

  const previousManifestPath = options.previousManifestPath || '';
  const previousFiles = previousManifestPath ? (readManifestFiles(previousManifestPath) || []) : [];
  const stateFiles = previousState && previousState.version !== version ? previousState.files : [];
  const candidates = computeStaleCandidates({
    newFiles,
    previousFiles,
    stateFiles,
    includeLegacy: true,
  });

  const useDefaultBackup = !options.noBackup && !options.backupScriptsDir;
  const backupScriptsDir = options.noBackup
    ? null
    : (options.backupScriptsDir
      ? path.resolve(options.backupScriptsDir)
      : (useDefaultBackup
        ? path.join(stateDir, 'cleanup-backup', version || 'unknown', 'scripts')
        : null));

  const removed = [];
  const failed = [];
  for (const rel of candidates) {
    const targetPath = resolveInside(scriptsDir, rel);
    if (!targetPath || !fs.existsSync(targetPath)) continue;
    if (!isPlainFileWithoutSymlinkParents(scriptsDir, targetPath)) {
      failed.push({ path: rel, reason: 'non-regular-or-symlink' });
      continue;
    }
    try {
      if (backupScriptsDir) {
        const backupTarget = resolveInside(backupScriptsDir, rel);
        if (!backupTarget) throw new Error('备份路径越界');
        copyBackupExclusive(targetPath, backupTarget);
      }
    } catch (error) {
      // 没有成功备份就不删原文件。
      failed.push({ path: rel, reason: 'backup-failed', error: String(error && error.message || error) });
      continue;
    }
    try {
      await removeFileWithRetry(targetPath, 3);
      removed.push(rel);
      pruneEmptyParents(scriptsDir, rel);
    } catch (error) {
      failed.push({ path: rel, reason: 'remove-failed', error: String(error && error.message || error) });
    }
  }

  try {
    // 本轮因占用/权限没删成的候选继续留在状态清单里，下次版本升级时再重试；已删除的不必再记。
    const nextFiles = Array.from(new Set([
      ...newFiles,
      ...failed.map((item) => item.path),
    ])).sort();
    writeJsonAtomic(statePath, {
      schema: 1,
      version: version || null,
      cleanedAt: new Date().toISOString(),
      files: nextFiles,
    });
  } catch (error) {
    logger('[cleanup] 清理状态文件写入失败（不影响本次结果）: ' + String(error && error.message || error));
  }

  logger('[cleanup] 旧脚本清理完成 mode=' + (options.mode || 'auto')
    + ' removed=' + removed.length + ' failed=' + failed.length
    + (failed.length ? '（未删除项已保留原文件）' : ''));
  return {
    ok: true,
    skipped: false,
    removed,
    failed,
    removedCount: removed.length,
    failedCount: failed.length,
  };
}

function parseCliArgs(argv) {
  const out = { noBackup: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-backup') out.noBackup = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--app-dir') out.appDir = argv[++i];
    else if (arg === '--data-dir') out.dataDir = argv[++i];
    else if (arg === '--mode') out.mode = argv[++i];
    else if (arg === '--previous-manifest') out.previousManifestPath = argv[++i];
    else if (arg === '--backup-scripts-dir') out.backupScriptsDir = argv[++i];
  }
  return out;
}

if (require.main === module) {
  // 即使参数或清理过程出现意外，也只打日志并以 0 退出，绝不能让安装脚本因清理失败而回滚更新。
  (async () => {
    try {
      const result = await cleanupStalePackageFiles({
        ...parseCliArgs(process.argv.slice(2)),
        logger: (line) => process.stdout.write(line + '\n'),
      });
      process.stdout.write('[cleanup-result] ' + JSON.stringify(result) + '\n');
    } catch (error) {
      process.stdout.write('[cleanup] 清理异常已忽略: ' + String(error && error.message || error) + '\n');
    }
    process.exitCode = 0;
  })();
}

module.exports = {
  MANIFEST_NAME,
  STATE_FILE_NAME,
  LEGACY_REMOVED_FILES,
  isSafeRelativePath,
  isProtectedScriptPath,
  readManifestFiles,
  computeStaleCandidates,
  cleanupStalePackageFiles,
};
