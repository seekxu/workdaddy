#!/usr/bin/env node
'use strict';

// 发布清单（update-manifest.json）生成器。
//
// 客户端更新不再依赖「按产品名写死的正则去猜资产文件名」：每个 Release 额外
// 上传一份固定文件名 update-manifest.json，按 profile / 平台 / 打包方式直接
// 列出对应资产名、体积与 SHA-256。以后产品改名、包名改后缀或调整命名规则，
// 只需要在发布端更新清单，旧客户端（支持清单的版本）照常按清单更新。
//
// 清单只由发布端生成（CI 发布前）；客户端只读取，不依赖
// 任何资产命名规则。历史 Release 没有清单时，客户端回退到旧的资产名前缀
// 白名单（兼容 5.2.0.7–5.2.0.15 等旧版本）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { BUILD_PRODUCTS } = require('../../scripts/profiles.js');

const MANIFEST_ASSET = 'update-manifest.json';
const MANIFEST_SCHEMA = 1;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const PRODUCT_IDS = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const LINUX_ARCHES = ['amd64', 'arm64'];
// 5.2.0.22 换成独立应用启动器（EXE 本身变了），轻量更新包按设计不含启动器 EXE，
// 只更新脚本会让旧启动器继续用旧入口打开面板。该版本只发布完整安装包，由 Setup
// 覆盖安装替换启动器；后续版本启动器不再变化，恢复轻量更新槽位。
const RUNTIME_WITHHELD_VERSIONS = new Set(['5.2.0.22']);

function manifestSlots(version) {
  const value = String(version || '');
  const withRuntime = !RUNTIME_WITHHELD_VERSIONS.has(value);
  const slots = [];
  for (const id of PRODUCT_IDS) {
    const product = BUILD_PRODUCTS[id];
    if (!product || !product.assetPrefix || !product.packageName) continue;
    slots.push({ productId: id, platform: 'windows', slot: 'setup', name: `${product.assetPrefix}-Setup-${value}.exe` });
    slots.push({ productId: id, platform: 'windows', slot: 'portable', name: `${product.assetPrefix}-Portable-${value}.zip` });
    if (withRuntime) {
      slots.push({ productId: id, platform: 'windows', slot: 'runtime', name: `${product.assetPrefix}-Runtime-${value}.zip` });
    }
    for (const arch of LINUX_ARCHES) {
      slots.push({ productId: id, platform: 'linux', slot: arch, name: `${product.assetPrefix}_${value}_${arch}.deb` });
    }
    slots.push({ productId: id, platform: 'macos', slot: 'dmg', name: `${product.packageName}-${value}.dmg` });
  }
  return slots;
}

function expectedAssetNames(version) {
  return manifestSlots(String(version || '')).map((slot) => slot.name);
}

function normalizeRuntimeGuard(guard) {
  if (!guard || typeof guard !== 'object' || Array.isArray(guard)) return null;
  if (Number(guard.schema) !== 1) return null;
  if (!guard.files || typeof guard.files !== 'object' || Array.isArray(guard.files)) return null;
  const files = {};
  for (const rel of Object.keys(guard.files)) {
    const value = String(guard.files[rel] == null ? '' : guard.files[rel]).trim().toLowerCase();
    if (!rel || /[^\x20-\x7e]/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..') || !/^[a-f0-9]{64}$/.test(value)) {
      return null;
    }
    files[rel] = value;
  }
  if (!Object.keys(files).length) return null;
  const iconSha256 = guard.iconSha256 == null ? '' : String(guard.iconSha256).trim().toLowerCase();
  if (iconSha256 && !/^[a-f0-9]{64}$/.test(iconSha256)) return null;
  return { schema: 1, files, iconSha256 };
}

function buildUpdateManifest({ version, files, runtimeGuards } = {}) {
  const value = String(version == null ? '' : version).trim();
  if (!VERSION_PATTERN.test(value)) throw new Error(`版本号无效: ${value || '(缺失)'}`);
  const byName = new Map();
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file.name !== 'string') continue;
    const sha256 = String(file.sha256 == null ? '' : file.sha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) continue;
    const size = Math.max(0, Math.floor(Number(file.size) || 0));
    byName.set(file.name, { asset: file.name, size, sha256 });
  }
  const products = {};
  let matched = 0;
  for (const slot of manifestSlots(value)) {
    const file = byName.get(slot.name);
    if (!file) continue;
    if (!products[slot.productId]) products[slot.productId] = {};
    if (!products[slot.productId][slot.platform]) products[slot.productId][slot.platform] = {};
    products[slot.productId][slot.platform][slot.slot] = { ...file };
    if (slot.platform === 'windows' && slot.slot === 'runtime' && runtimeGuards) {
      const guard = normalizeRuntimeGuard(runtimeGuards[slot.name]);
      if (!guard) throw new Error(`轻量更新保护清单缺失或无效: ${slot.name}`);
      products[slot.productId].windows.runtimeProtected = guard;
    }
    matched += 1;
  }
  if (!matched) throw new Error(`没有找到与版本 ${value} 匹配的发布资产`);
  return { schema: MANIFEST_SCHEMA, version: value, products };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
  return hash.digest('hex');
}

// 从目录里挑出该版本的发布资产并生成清单。可以传多个目录（CI 里 Windows /
// Linux / macOS 产物分别在不同目录）；目录里可以有构建中间产物，只认
// manifestSlots 列出的文件名；返回写入路径与清单对象。
function generateManifestFromDir({ version, dir, dirs, outFile, runtimeGuards, runtimeGuardFile } = {}) {
  const value = String(version == null ? '' : version).trim();
  if (!VERSION_PATTERN.test(value)) throw new Error(`版本号无效: ${value || '(缺失)'}`);
  let guards = runtimeGuards;
  if (!guards && runtimeGuardFile) {
    guards = JSON.parse(fs.readFileSync(path.resolve(String(runtimeGuardFile)), 'utf8'));
    if (!guards || typeof guards !== 'object' || Array.isArray(guards)) throw new Error('轻量更新保护清单格式无效');
  }
  const directories = (Array.isArray(dirs) ? dirs : []).concat(dir ? [dir] : [])
    .map((item) => path.resolve(String(item || '')))
    .filter(Boolean);
  if (!directories.length) throw new Error('缺少发布资产目录');
  const wanted = new Set(expectedAssetNames(value));
  const files = [];
  const seen = new Set();
  for (const directory of directories) {
    for (const name of fs.readdirSync(directory)) {
      if (!wanted.has(name) || seen.has(name)) continue;
      const filePath = path.join(directory, name);
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      seen.add(name);
      files.push({ name, size: stat.size, sha256: sha256File(filePath) });
    }
  }
  const manifest = buildUpdateManifest({ version: value, files, runtimeGuards: guards });
  const firstDir = directories[0];
  const target = outFile ? path.resolve(String(outFile)) : path.join(firstDir, MANIFEST_ASSET);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { manifest, path: target, count: files.length };
}

function parseArgs(argv) {
  const options = { dirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--version' && value !== undefined) { options.version = value; i++; }
    else if (flag === '--dir' && value !== undefined) { options.dirs.push(value); i++; }
    else if (flag === '--out' && value !== undefined) { options.outFile = value; i++; }
    else if (flag === '--runtime-guard' && value !== undefined) { options.runtimeGuardFile = value; i++; }
    else if (flag === '--expected-count') { options.expectedCount = true; }
    else throw new Error(`未知或缺失参数: ${flag}`);
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (options.expectedCount) {
    if (!options.version || !VERSION_PATTERN.test(options.version)) {
      console.error('用法: node tools/release/update-manifest.js --version <x.y.z[.w]> --expected-count');
      return 2;
    }
    console.log(manifestSlots(options.version).length);
    return 0;
  }
  if (!options.version || !options.dirs.length) {
    console.error('用法: node tools/release/update-manifest.js --version <x.y.z[.w]> --dir <发布目录> [--dir <另一目录> ...] [--runtime-guard <保护文件清单.json>] [--out <清单路径>]');
    return 2;
  }
  try {
    const result = generateManifestFromDir(options);
    console.log(`已生成 ${result.path}（${result.count} 个资产，版本 ${result.manifest.version}）`);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  MANIFEST_ASSET,
  MANIFEST_SCHEMA,
  VERSION_PATTERN,
  PRODUCT_IDS,
  LINUX_ARCHES,
  manifestSlots,
  expectedAssetNames,
  buildUpdateManifest,
  normalizeRuntimeGuard,
  generateManifestFromDir,
  sha256File,
  main,
};
