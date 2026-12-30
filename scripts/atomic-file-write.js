'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WINDOWS_TRANSIENT_CODES = new Set(['UNKNOWN', 'EPERM', 'EACCES', 'EBUSY', 'EMFILE', 'ENFILE']);

function defaultSleep(ms) {
  if (ms <= 0) return;
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function defaultSuffix() {
  return `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

// Windows 上杀软/索引器/预览窗会短暂占用临时文件或目标文件，rename 偶发
// EPERM/EBUSY。重试必须有界：最坏 2 秒，避免同步 sleep 卡死事件循环
// （原来 80 次、每次 50–250ms，最坏约 18 秒）。
const WINDOWS_REPLACE_ATTEMPTS = 40;
const WINDOWS_REPLACE_BUDGET_MS = 2000;

// 写临时文件并 fsync：rename 前必须把内容刷盘，否则断电后可能留下
// 「文件已就位、内容为空/截断」的配置。options.fs 允许测试注入，缺少
// openSync/fsyncSync 的桩实现退化回普通 writeFileSync。
function writeTempFileSynced(fileSystem, tmp, content, mode) {
  if (typeof fileSystem.openSync === 'function' && typeof fileSystem.fsyncSync === 'function') {
    const fd = fileSystem.openSync(tmp, 'w', mode === undefined ? 0o666 : mode);
    try {
      fileSystem.writeFileSync(fd, content, 'utf8');
      if (mode !== undefined && typeof fileSystem.fchmodSync === 'function') {
        try { fileSystem.fchmodSync(fd, mode); } catch (_) {}
      }
      fileSystem.fsyncSync(fd);
    } finally {
      try { fileSystem.closeSync(fd); } catch (_) {}
    }
    return;
  }
  fileSystem.writeFileSync(tmp, content, 'utf8');
  if (mode !== undefined) fileSystem.chmodSync(tmp, mode);
}

function replaceFileWithRetry(file, content, mode, options = {}) {
  const fileSystem = options.fs || fs;
  const platform = options.platform || process.platform;
  const sleep = options.sleep || defaultSleep;
  const suffix = options.suffix || defaultSuffix;
  const maxAttempts = platform === 'win32' ? WINDOWS_REPLACE_ATTEMPTS : 1;
  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : WINDOWS_REPLACE_BUDGET_MS;
  const tmp = `${file}.wbs-tmp-${suffix()}`;
  let tempReady = false;
  let lastError = null;
  let sleptMs = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (!tempReady) {
        writeTempFileSynced(fileSystem, tmp, content, mode);
        tempReady = true;
      }
      fileSystem.renameSync(tmp, file);
      return;
    } catch (error) {
      lastError = error;
      const retryable = platform === 'win32' && WINDOWS_TRANSIENT_CODES.has(error && error.code);
      if (!tempReady) {
        try { fileSystem.unlinkSync(tmp); } catch (_) {}
      }
      if (!retryable || attempt === maxAttempts) break;
      if (attempt === 1 && error && error.code === 'EPERM') {
        try { fileSystem.chmodSync(file, 0o666); } catch (_) {}
      }
      const delay = Math.min(100, 20 + attempt * 5);
      if (sleptMs + delay > budgetMs) break;
      sleptMs += delay;
      sleep(delay);
    }
  }

  try { fileSystem.unlinkSync(tmp); } catch (_) {}
  throw lastError;
}

// Windows 上杀软、索引器、资源管理器预览会短暂占用临时文件或目标文件，裸
// rename 偶发 EPERM/EBUSY。这里只重试 rename 本身，保持调用方既有的
// 「写临时文件 → fsync → rename」语义不变。
const RENAME_MAX_ATTEMPTS = 50;
const RENAME_RETRY_DELAY_MS = 10;

function renameWithRetry(from, to, options = {}) {
  const fileSystem = options.fs || fs;
  const platform = options.platform || process.platform;
  const sleep = options.sleep || defaultSleep;
  const maxAttempts = options.maxAttempts ||
    (platform === 'win32' ? RENAME_MAX_ATTEMPTS : 1);
  const delay = Number.isFinite(options.delayMs) ? options.delayMs : RENAME_RETRY_DELAY_MS;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fileSystem.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const retryable = platform === 'win32' && WINDOWS_TRANSIENT_CODES.has(error && error.code);
      if (!retryable || attempt === maxAttempts) break;
      sleep(delay);
    }
  }
  throw lastError;
}

function existsError(target) {
  const error = new Error('目标已存在: ' + target);
  error.code = 'EEXIST';
  return error;
}

function lstatOrNull(fileSystem, target) {
  try { return fileSystem.lstatSync(target); } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

// 逐项复制目录树。不用 fs.cpSync：在 Windows 上对包含非 ASCII 字符的路径递归
// 调用 cpSync 会直接让 Node 进程异常终止（0xC0000409），中文项目目录必现。
// 链接按链接复制，不跟随；目标已存在时统一按 EEXIST 抛错（悬空链接用 lstat
// 检测，existsSync 会对它返回 false）。部分失败时清理本次创建的目录与文件。
function copyTreeSync(source, target, options = {}) {
  const fileSystem = options.fs || fs;
  const created = { files: [], dirs: [] };
  try {
    copyEntry(source, target, fileSystem, created);
  } catch (error) {
    for (const file of created.files.reverse()) {
      try { fileSystem.unlinkSync(file); } catch (_) {}
    }
    for (const dir of created.dirs.reverse()) {
      try { fileSystem.rmdirSync(dir); } catch (_) {}
    }
    throw error;
  }
}

function copyEntry(source, target, fileSystem, created) {
  const stat = fileSystem.lstatSync(source);
  if (stat.isSymbolicLink()) {
    if (lstatOrNull(fileSystem, target)) throw existsError(target);
    fileSystem.symlinkSync(fileSystem.readlinkSync(source), target);
    created.files.push(target);
    return;
  }
  if (stat.isDirectory()) {
    const existing = lstatOrNull(fileSystem, target);
    if (existing) {
      if (!existing.isDirectory()) throw existsError(target);
    } else {
      fileSystem.mkdirSync(target, { recursive: true, mode: 0o700 });
      created.dirs.push(target);
    }
    for (const entry of fileSystem.readdirSync(source, { withFileTypes: true })) {
      copyEntry(path.join(source, entry.name), path.join(target, entry.name), fileSystem, created);
    }
    return;
  }
  if (lstatOrNull(fileSystem, target)) throw existsError(target);
  const excl = (fileSystem.constants && fileSystem.constants.COPYFILE_EXCL) || (fs.constants && fs.constants.COPYFILE_EXCL) || 1;
  fileSystem.copyFileSync(source, target, excl);
  created.files.push(target);
  try { fileSystem.utimesSync(target, stat.atime, stat.mtime); } catch (_) {}
}

module.exports = { replaceFileWithRetry, renameWithRetry, copyTreeSync, WINDOWS_TRANSIENT_CODES };
