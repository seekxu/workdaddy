#!/usr/bin/env node
'use strict';

// 运行 Windows 原生启动器的 Go 单元测试。
// 默认严格失败；--optional 用于本地 pre-push 等未安装 Go 的环境。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const NATIVE_DIR = path.join(ROOT, 'scripts', 'windows-native');

function findGo() {
  const explicit = String(process.env.WDD_GO || '').trim();
  const candidates = [];
  if (explicit) candidates.push(explicit);
  candidates.push('go');
  const userToolchain = path.join(process.env.USERPROFILE || '', '.workdaddy-toolchains', 'go1.27.0', 'bin', process.platform === 'win32' ? 'go.exe' : 'go');
  candidates.push(userToolchain);
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    const probe = spawnSync(candidate, ['version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return '';
}

function main(argv = process.argv.slice(2)) {
  const optional = argv.includes('--optional');
  if (!fs.existsSync(path.join(NATIVE_DIR, 'go.mod'))) {
    const message = 'scripts/windows-native/go.mod 不存在，无法运行原生启动器测试';
    if (optional) { console.warn(`[native-test] 跳过: ${message}`); return 0; }
    console.error(message);
    return 1;
  }
  const go = findGo();
  if (!go) {
    const message = '未找到 Go 工具链（可设置 WDD_GO 或安装 Go 1.24+）';
    if (optional) { console.warn(`[native-test] 跳过: ${message}`); return 0; }
    console.error(message);
    return 1;
  }
  const env = { ...process.env, GO111MODULE: 'on', CGO_ENABLED: '0' };
  const result = spawnSync(go, ['test', '-mod=vendor', '.', '-count=1'], {
    cwd: NATIVE_DIR,
    stdio: 'inherit',
    env,
    windowsHide: true,
  });
  if (result.error) {
    console.error(`[native-test] 启动 Go 测试失败: ${result.error.message}`);
    return 1;
  }
  return typeof result.status === 'number' ? result.status : 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { findGo, main };
