#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const bundles = require('../build/bundles-config.js');
const { resolveBundleChunks } = require('../build/bundle-utils.js');

const ROOT = path.resolve(__dirname, '..', '..');

function checkBundles() {
  const errors = [];
  for (const bundle of bundles) {
    const dir = path.join(ROOT, bundle.sourceDir);
    const resolved = resolveBundleChunks(bundle, ROOT);
    errors.push(...resolved.errors);
    if (resolved.errors.length) continue;
    const expected = Buffer.concat(resolved.chunks.map((name) => fs.readFileSync(path.join(dir, name))));
    const output = path.join(ROOT, bundle.output);
    if (!fs.existsSync(output)) {
      errors.push(`${bundle.output}: 生成产物不存在`);
      continue;
    }
    const actual = fs.readFileSync(output);
    if (!actual.equals(expected)) {
      errors.push(`${bundle.output}: 与 ${bundle.sourceDir} 源码模块拼接结果不一致，请运行 npm run build:bundles`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function main() {
  const result = checkBundles();
  if (!result.ok) {
    for (const error of result.errors) console.error(`入口文件检查失败: ${error}`);
    return 1;
  }
  console.log(`入口文件检查 OK: ${bundles.length} 个生成产物与源码模块一致`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkBundles };
