'use strict';

// 定位 Git for Windows 自带的 Git Bash。构建脚本通过 Node 调用这里的 findGitBash，
// 避免在 PowerShell 中重复实现路径探测与 WSL 排除逻辑。

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function isWslBash(candidate) {
  return /[\\/]windows[\\/](system32|sysnative|syswow64)[\\/]/i.test(candidate);
}

function listGitExecutables(env = process.env) {
  try {
    const out = execFileSync('where', ['git'], {
      encoding: 'utf8',
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch (_) {
    return [];
  }
}

// 不能直接用 `bash`：装了 WSL 的机器上 PATH 里的 bash 会先命中 System32\bash.exe，
// 构建脚本在 WSL 里会失败。优先使用显式路径、常见安装目录，再从 PATH / where 推导。
function findGitBash({
  env = process.env,
  exists = fs.existsSync,
  whereGit = () => listGitExecutables(env),
} = {}) {
  const seen = new Set();
  const check = (candidate) => {
    if (!candidate) return '';
    const resolved = path.resolve(String(candidate));
    const key = resolved.toLowerCase();
    if (seen.has(key)) return '';
    seen.add(key);
    if (isWslBash(resolved)) return '';
    return exists(resolved) ? resolved : '';
  };
  const direct = check(env.GIT_BASH_PATH);
  if (direct) return direct;

  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]
    .filter(Boolean);
  for (const base of roots) {
    for (const rel of ['Git\\bin\\bash.exe', 'Git\\usr\\bin\\bash.exe']) {
      const hit = check(path.join(base, rel));
      if (hit) return hit;
    }
  }

  // where.exe 在中文安装目录下输出 GBK，Node 以 UTF-8 解码后路径变成乱码，
  // 逐级回推必然找不到 bash.exe。PATH 来自环境变量（Windows 内部是 UTF-16），
  // 中文路径不会失真，因此优先从 PATH 找 git.exe，找不到才退回 where.exe。
  const pathValue = env.PATH || env.Path || '';
  let gitPaths = [];
  for (const rawDir of String(pathValue).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    // 只把 git 安装目录当起点：System32 这类 PATH 目录不该被当成 Git 根。
    if (!dir || !/git/i.test(dir)) continue;
    const gitExe = path.join(dir, 'git.exe');
    if (exists(path.resolve(gitExe))) gitPaths.push(gitExe);
  }
  if (!gitPaths.length) {
    try { gitPaths = whereGit() || []; } catch (_) { gitPaths = []; }
  }
  for (const gitPath of gitPaths) {
    if (!gitPath || !/git\.exe$/i.test(gitPath)) continue;
    let dir = path.dirname(gitPath);
    for (let depth = 0; depth < 4; depth += 1) {
      for (const rel of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
        const hit = check(path.join(dir, rel));
        if (hit) return hit;
      }
      const parent = path.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }

  for (const rawDir of String(pathValue).split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const rel of ['bash.exe', 'usr\\bin\\bash.exe']) {
      const hit = check(path.join(dir, rel));
      if (hit) return hit;
    }
  }
  return '';
}

module.exports = { findGitBash, isWslBash, listGitExecutables };
