#!/usr/bin/env node
'use strict';

// 构建矩阵守卫：在 CI 和本地构建前确认「四个产品 → 12 个 Windows 发布资产」这条链路
// 没有被悄悄改坏。四个产品统一命名：国内版 -CN（WorkDaddy-CN / CodeDaddy-CN），
// 国际版 -AI（WorkDaddy-AI / CodeDaddy-AI）；Windows Setup/Portable/Runtime、Linux deb 与
// macOS dmg（小写包名）共用同一套后缀，每个产品只发布一套文件，不产出别名副本。
// 5.2.0.16 之前的旧名字（WorkDaddy / CodeDaddy 与历史小写包名）由 update-service.js
// 的前缀白名单兼容，客户端无需改名也能选中历史 Release。
//
// 用法：
//   node tools/ci/check-build-matrix.js [--version x.y.z[.w]] [--json]
//
// 退出码：0 通过；1 校验失败；2 参数错误。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const EXPECTED_PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
// 统一的包名与资产前缀：国内版 -CN，国际版 -AI；资产前缀是包名的大写展示形式。
const EXPECTED_PACKAGE_NAMES = {
  'workbuddy-cn': 'workdaddy-cn',
  'workbuddy-ai': 'workdaddy-ai',
  'codebuddy-cn': 'codedaddy-cn',
  'codebuddy-intl': 'codedaddy-ai',
};
const EXPECTED_ASSET_PREFIXES = {
  'workbuddy-cn': 'WorkDaddy-CN',
  'workbuddy-ai': 'WorkDaddy-AI',
  'codebuddy-cn': 'CodeDaddy-CN',
  'codebuddy-intl': 'CodeDaddy-AI',
};
const LINUX_DEB_ARCHES = ['amd64', 'arm64'];
// 可选相对依赖必须逐条登记在这里，才能豁免「不在构建清单」的检查。
// 历史上登记过 `package.json.js`（拼写错误的 package.json）与 plist-reader.js，
// 两者都不存在且结果从未使用，已在整改中从 daemon 删除；不要再把不存在的文件
// 写进来——拼错的名字会让检查永久空转。
const OPTIONAL_RUNTIME_FILES = new Set();
// release/windows/scripts 是 Windows 打包前的暂存树，必须与 scripts/ 源码逐字节一致。
// 曾经出现暂存副本落后于源码（relaunch 脚本缺少工作区复用修复），用暂存树打出的包
// 会退回旧行为，而源码测试全绿，很难发现。这里显式比对，漂移直接失败。
const STAGED_MIRROR_FILES = [];

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function daemonVersion() {
  const match = read('scripts/daemon.js').match(/^const DAEMON_VERSION = '([^']+)';$/m);
  return match ? match[1] : null;
}

// Windows：<资产前缀>-Setup-<版本>.exe / <资产前缀>-Portable-<版本>.zip /
// <资产前缀>-Runtime-<版本>.zip（Windows 轻量运行时更新包）。
// 前缀是统一后缀的产品名（国内版 -CN、国际版 -AI），每个产品只产出一套，没有别名副本。
function buildAssetNames(products, version) {
  const names = [];
  for (const id of EXPECTED_PROFILES) {
    const product = products[id];
    if (!product) continue;
    const prefix = product.assetPrefix;
    for (const kind of ['Setup', 'Portable', 'Runtime']) {
      names.push(`${prefix}-${kind}-${version}.${kind === 'Setup' ? 'exe' : 'zip'}`);
    }
  }
  return names;
}

// Linux 安装包按 Debian 命名：<产品名>_<版本>_<架构>.deb，产品名与资产前缀同源。
function buildLinuxAssetNames(products, version) {
  const names = [];
  for (const id of EXPECTED_PROFILES) {
    const product = products[id];
    if (!product) continue;
    const base = product.assetPrefix;
    if (!base) continue;
    for (const arch of LINUX_DEB_ARCHES) names.push(`${base}_${version}_${arch}.deb`);
  }
  return names;
}

function buildMacAssetNames(products, version) {
  const names = [];
  for (const id of EXPECTED_PROFILES) {
    const product = products[id];
    if (!product) continue;
    names.push(`${product.packageName}-${version}.dmg`);
  }
  return names;
}

function collectRuntimeRequires(entry) {
  const seen = new Set();
  const missing = new Set();
  const list = new Set(require('../../scripts/profiles.js').BUILD_RUNTIME_FILES);
  const visit = (file) => {
    if (seen.has(file) || !fs.existsSync(path.join(ROOT, 'scripts', file))) return;
    seen.add(file);
    const source = fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8');
    for (const match of source.matchAll(/require\('(\.[^']+)'\)/g)) {
      let target = match[1].replace(/^\.\//, '');
      if (!target.endsWith('.js')) target += '.js';
      if (!list.has(target) && !OPTIONAL_RUNTIME_FILES.has(target)) missing.add(target);
      visit(target);
    }
  };
  visit(entry);
  return { visited: seen, missing: [...missing] };
}

function checkBuildMatrix(options = {}) {
  const profiles = require('../../scripts/profiles.js');
  const products = profiles.BUILD_PRODUCTS || {};
  const version = options.version || daemonVersion();
  const errors = [];

  if (!version || !VERSION_PATTERN.test(version)) {
    errors.push(`版本号无效: ${version || '(缺失)'}`);
  }

  const ids = Object.keys(products);
  if (ids.length !== EXPECTED_PROFILES.length) {
    errors.push(`构建矩阵必须是 ${EXPECTED_PROFILES.length} 个产品，实际 ${ids.length}: ${ids.join(', ') || '(空)'}`);
  }
  for (const id of EXPECTED_PROFILES) {
    if (!products[id]) errors.push(`缺少产品: ${id}`);
  }
  for (const id of ids) {
    if (EXPECTED_PROFILES.indexOf(id) < 0) errors.push(`出现未登记的产品: ${id}`);
    const product = products[id] || {};
    if (!product.productName) errors.push(`${id}: 缺少 productName`);
    if (!product.packageName) errors.push(`${id}: 缺少 packageName`);
    if (product.packageName && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(product.packageName)) {
      errors.push(`${id}: 包名必须是小写标识（可用连字符，得到 ${product.packageName}）`);
    }
    if (EXPECTED_PACKAGE_NAMES[id] && product.packageName && product.packageName !== EXPECTED_PACKAGE_NAMES[id]) {
      errors.push(`${id}: 包名必须是统一后缀 ${EXPECTED_PACKAGE_NAMES[id]}（国内版 -CN、国际版 -AI，得到 ${product.packageName}）`);
    }
    if (typeof profiles.packageNameFor === 'function' && product.packageName && profiles.packageNameFor(id) !== product.packageName) {
      errors.push(`${id}: packageNameFor() 与 BUILD_PRODUCTS 不一致`);
    }
    if (!product.assetPrefix) {
      errors.push(`${id}: 缺少 assetPrefix`);
    } else if (EXPECTED_ASSET_PREFIXES[id] && product.assetPrefix !== EXPECTED_ASSET_PREFIXES[id]) {
      errors.push(`${id}: 资产前缀必须是统一后缀 ${EXPECTED_ASSET_PREFIXES[id]}（国内版 -CN、国际版 -AI，得到 ${product.assetPrefix}）`);
    }
    if (product.packageName && product.assetPrefix && product.assetPrefix.toLowerCase() !== product.packageName) {
      errors.push(`${id}: assetPrefix 必须与 packageName 同源（${product.assetPrefix} 应等于 ${product.packageName} 的大写形式）`);
    }
    if (typeof profiles.assetPrefixFor === 'function' && product.assetPrefix && profiles.assetPrefixFor(id) !== product.assetPrefix) {
      errors.push(`${id}: assetPrefixFor() 与 BUILD_PRODUCTS 不一致`);
    }
  }

  const packageNames = ids.map((id) => products[id] && products[id].packageName).filter(Boolean);
  if (new Set(packageNames).size !== packageNames.length) errors.push('包名必须唯一');
  const assetPrefixes = ids.map((id) => products[id] && products[id].assetPrefix).filter(Boolean);
  if (new Set(assetPrefixes).size !== assetPrefixes.length) errors.push('资产前缀必须唯一');

  const validVersion = version && VERSION_PATTERN.test(version);
  const assets = validVersion ? buildAssetNames(products, version) : [];
  const linuxAssets = validVersion ? buildLinuxAssetNames(products, version) : [];
  const macAssets = validVersion ? buildMacAssetNames(products, version) : [];
  const allAssets = [...assets, ...linuxAssets, ...macAssets];
  if (assets.length && assets.length !== 12) errors.push(`Windows 发布资产必须是 12 个（4 产品 × Setup/Portable/Runtime，无别名副本），实际 ${assets.length}`);
  if (linuxAssets.length && linuxAssets.length !== 8) errors.push(`Linux 发布资产必须是 8 个（4 产品 × 2 架构），实际 ${linuxAssets.length}`);
  if (macAssets.length && macAssets.length !== 4) errors.push(`macOS 发布资产必须是 4 个，实际 ${macAssets.length}`);
  if (allAssets.length && allAssets.length !== 24) errors.push(`三平台发布资产必须是 24 个（12 Windows + 8 Linux + 4 macOS），实际 ${allAssets.length}`);
  if (new Set(allAssets).size !== allAssets.length) errors.push('发布资产名重复');

  const runtimeFiles = new Set(profiles.BUILD_RUNTIME_FILES || []);
  for (const required of ['daemon.js', 'inject.js', 'profiles.js', 'update-service.js']) {
    if (!runtimeFiles.has(required)) errors.push(`BUILD_RUNTIME_FILES 缺少 ${required}`);
  }
  for (const entry of ['daemon.js', 'inject.js', 'update-service.js']) {
    const result = collectRuntimeRequires(entry);
    if (result.missing.length) errors.push(`${entry} 的传递依赖不在构建清单: ${result.missing.join(', ')}`);
  }

  const installer = read('tools/build/build-win-installer.ps1');
  const releaseScript = read('tools/build/build-win-release.ps1');
  const workflow = read('.github/workflows/release.yml');
  if (!/assetPrefix/.test(installer) || !/AssetPrefix/.test(installer)) {
    errors.push('build-win-installer.ps1 必须按 assetPrefix 生成 Setup/Portable/Runtime 资产名');
  }
  if (/Copy-Item/.test(installer)) {
    errors.push('build-win-installer.ps1 不能再复制别名副本');
  }
  if (!/assetPrefix/.test(releaseScript) || !/期望 12 个发布资产/.test(workflow)) {
    errors.push('发布流程必须校验 12 个安装包（每产品一套 Setup/Portable/Runtime，无别名副本）');
  }
  if (!/\*-Setup-\*\.exe/.test(workflow) || !/\*-Portable-\*\.zip/.test(workflow) || !/\*-Runtime-\*\.zip/.test(workflow)) {
    errors.push('发布流程必须按通配符上传全部 Setup/Portable/Runtime');
  }
  // macOS/Linux 必须真的进发布流水线，不能只在本地脚本里存在。
  for (const marker of ['build-linux-deb.sh', 'build-mac-dmg.sh', 'ubuntu-latest', 'macos-15-intel']) {
    if (!workflow.includes(marker)) errors.push(`发布流程缺少 ${marker}`);
  }
  for (const marker of ['*.deb', '*.dmg']) {
    if (!workflow.includes(marker)) errors.push(`发布流程必须上传/发布 ${marker} 资产`);
  }
  for (const required of ['apply-update.sh', 'install.sh', 'uninstall.sh']) {
    if (!runtimeFiles.has(required)) errors.push(`BUILD_RUNTIME_FILES 缺少 macOS 运行脚本 ${required}`);
  }
  // release/ 不入库：CI 的 verify 在构建前没有暂存树，打包脚本会从源码重新生成。
  // 只有暂存树已经存在（本地构建过）时才比对，避免干净检出被误判为构建失败。
  const stagedScriptsDir = options.stagedScriptsDir || path.join(ROOT, 'release', 'windows', 'scripts');
  if (fs.existsSync(stagedScriptsDir)) {
    for (const name of STAGED_MIRROR_FILES) {
      const sourcePath = path.join(ROOT, 'scripts', name);
      const stagedPath = path.join(stagedScriptsDir, name);
      if (!fs.existsSync(stagedPath)) {
        errors.push(`暂存树缺少 ${name}（${path.relative(ROOT, stagedScriptsDir)}）`);
        continue;
      }
      if (!fs.readFileSync(sourcePath).equals(fs.readFileSync(stagedPath))) {
        errors.push(`暂存树落后于源码: ${path.relative(ROOT, stagedPath)} 与 scripts/${name} 不一致`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    version: version || null,
    profiles: ids,
    assets,
    linuxAssets,
    macAssets,
    allAssets,
    assetPrefixes: EXPECTED_ASSET_PREFIXES,
    errors,
  };
}

function main(argv = process.argv.slice(2)) {
  const options = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version' && argv[i + 1]) options.version = argv[++i];
    else if (argv[i] === '--json') json = true;
    else {
      console.error(`未知参数: ${argv[i]}`);
      return 2;
    }
  }
  let result;
  try {
    result = checkBuildMatrix(options);
  } catch (error) {
    console.error(`构建矩阵检查失败: ${error.message}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`构建矩阵 OK: ${result.profiles.length} 个产品，版本 ${result.version}（三平台 ${result.allAssets.length} 个包）`);
    result.allAssets.forEach((name) => console.log(`  ${name}`));
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`构建矩阵检查失败: ${error}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = {
  checkBuildMatrix, buildAssetNames, buildLinuxAssetNames, buildMacAssetNames,
  EXPECTED_PROFILES, EXPECTED_PACKAGE_NAMES, EXPECTED_ASSET_PREFIXES, LINUX_DEB_ARCHES, OPTIONAL_RUNTIME_FILES,
};
