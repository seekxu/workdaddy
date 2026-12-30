#!/usr/bin/env node
'use strict';

// 构建前清场：release/ 是产物目录，任何一次构建都必须从干净状态开始。
// 旧 ZIP / Setup.exe / 解压出来的便携版混在里面，最容易导致「测的是旧包」
// 和「Move-Item 报目录正在使用中」两类假故障。
//
// 默认永久删除 release/ 下的所有条目，但保留 .cache/（Go 工具链、Node 运行时
// 压缩包、gocache）；删掉它每次构建都要重新下载几百 MB，且离线环境直接构建失败。
//
// 用法：
//   node tools/release/clean-release.js [--root <dir>] [--keep <name>]... [--all] [--dry-run] [--json]
//
// 退出码：0 已清空（或本来就是空的）；1 有文件删不掉（通常是正在运行）。

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_ROOT = path.join(ROOT, 'release');
const DEFAULT_KEEP = ['.cache'];
// 占用/权限类错误：只可能是「文件正在被运行中的进程使用」或没有权限。
const LOCK_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function assertSafeRoot(target) {
  const resolved = path.resolve(target);
  // 白名单：只允许 release/ 下的构建产物，或测试用的系统临时目录。
  // 旧实现只做黑名单精确比对，`--root E:\WorkDaddy\scripts` 这类路径会被放行，
  // 一次误用就能删掉整棵源码树。
  const releaseRoot = path.resolve(ROOT, 'release');
  const tempRoot = path.resolve(os.tmpdir());
  const under = (value, base) => {
    const a = value.toLowerCase();
    const b = base.toLowerCase();
    return a === b || a.startsWith(b + path.sep);
  };
  if (!under(resolved, releaseRoot) && !under(resolved, tempRoot)) {
    throw new Error(`拒绝清理 ${resolved}：只允许清理 release/ 下的构建产物或系统临时目录`);
  }
  const forbidden = [
    path.parse(resolved).root,
    os.homedir(),
    ROOT,
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'Documents'),
    path.join(os.homedir(), 'Downloads'),
    process.env.APPDATA || '',
    process.env.LOCALAPPDATA || '',
    process.env.ProgramFiles || '',
  ].filter(Boolean).map((item) => path.resolve(item).toLowerCase());
  if (forbidden.includes(resolved.toLowerCase())) {
    throw new Error(`拒绝清理 ${resolved}：这是系统目录、仓库根目录或用户数据目录，不是构建产物目录`);
  }
  return resolved;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function measure(target) {
  let bytes = 0;
  let files = 0;
  const walk = (current) => {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (_) {
      return;
    }
    if (stat.isDirectory()) {
      let entries = [];
      try {
        entries = fs.readdirSync(current);
      } catch (_) {
        return;
      }
      for (const entry of entries) walk(path.join(current, entry));
      return;
    }
    bytes += stat.size;
    files += 1;
  };
  walk(target);
  return { bytes, files };
}

function cleanRelease(options = {}) {
  const root = assertSafeRoot(options.root || DEFAULT_ROOT);
  const keep = new Set(options.all ? [] : (options.keep && options.keep.length ? options.keep : DEFAULT_KEEP));
  const dryRun = options.dryRun === true;
  const result = { ok: true, root, removed: [], kept: [], failures: [], bytes: 0, files: 0, dryRun };

  if (!fs.existsSync(root)) {
    result.missing = true;
    return result;
  }
  if (!fs.statSync(root).isDirectory()) throw new Error(`${root} 不是目录`);

  for (const name of fs.readdirSync(root)) {
    if (keep.has(name)) {
      result.kept.push(name);
      continue;
    }
    const target = path.join(root, name);
    const size = measure(target);
    if (dryRun) {
      result.removed.push(name);
      result.bytes += size.bytes;
      result.files += size.files;
      continue;
    }
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
    } catch (error) {
      const code = String((error && error.code) || '');
      result.failures.push({
        name,
        code: code || 'ERROR',
        message: String((error && error.message) || error),
        locked: LOCK_ERRORS.has(code),
      });
      continue;
    }
    result.removed.push(name);
    result.bytes += size.bytes;
    result.files += size.files;
  }
  result.ok = result.failures.length === 0;
  return result;
}

function describe(result) {
  const lines = [];
  if (result.dryRun) lines.push(`[dry-run] 将清空 ${result.root}`);
  else lines.push(`==> 清理构建产物目录: ${result.root}`);
  if (result.missing) {
    lines.push('    目录不存在，无需清理');
    return lines;
  }
  if (result.kept.length) lines.push(`    保留缓存: ${result.kept.join(', ')}`);
  if (!result.removed.length) lines.push('    没有旧产物需要删除');
  else {
    const suffix = result.dryRun ? '（待删除）' : '';
    lines.push(`    已删除 ${result.removed.length} 项 ${formatSize(result.bytes)} / ${result.files} 个文件${suffix}`);
    for (const name of result.removed.slice(0, 20)) lines.push(`      - ${name}`);
    if (result.removed.length > 20) lines.push(`      … 其余 ${result.removed.length - 20} 项`);
  }
  if (result.failures.length) {
    const locked = result.failures.filter((item) => item.locked);
    lines.push(`    删除失败 ${result.failures.length} 项：`);
    for (const item of result.failures.slice(0, 10)) lines.push(`      ! ${item.name} (${item.code})`);
    if (locked.length) {
      lines.push('    这些文件正被进程占用（多数是从该目录直接启动的便携版或其 daemon）：');
      lines.push('    1) 完全退出对应产品（含托盘图标），2) 在任务管理器确认没有 node.exe 残留，3) 重新构建。');
    }
  }
  return lines;
}

function main(argv = process.argv.slice(2)) {
  const options = { keep: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--root') {
      const value = argv[index + 1];
      // `--root --dry-run` 会把选项当成路径，必须当作缺值直接拒绝。
      if (value === undefined || value.startsWith('--')) {
        console.error('--root 缺少路径');
        return 2;
      }
      options.root = value;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      if (!arg.slice('--root='.length)) {
        console.error('--root 缺少路径');
        return 2;
      }
      options.root = arg.slice('--root='.length);
    } else if (arg === '--keep') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        console.error('--keep 缺少要保留的条目名');
        return 2;
      }
      options.keep.push(value);
      index += 1;
    } else if (arg.startsWith('--keep=')) {
      const value = arg.slice('--keep='.length);
      if (!value) {
        console.error('--keep 缺少要保留的条目名');
        return 2;
      }
      options.keep.push(value);
    } else {
      console.error(`未知参数: ${arg}`);
      return 2;
    }
  }

  let result;
  try {
    result = cleanRelease(options);
  } catch (error) {
    console.error(`清理构建产物失败: ${error.message}`);
    return 1;
  }
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else describe(result).forEach((line) => console.log(line));
  return result.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { cleanRelease, assertSafeRoot, main, DEFAULT_ROOT, DEFAULT_KEEP };
