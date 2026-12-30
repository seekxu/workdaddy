#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const bundles = require('./bundles-config.js');
const { resolveBundleChunks } = require('./bundle-utils.js');

const ROOT = path.resolve(__dirname, '..', '..');

function buildBundle(bundle) {
  const dir = path.join(ROOT, bundle.sourceDir);
  const { chunks, errors } = resolveBundleChunks(bundle, ROOT);
  if (errors.length) throw new Error(errors.join('; '));
  if (!chunks.length) throw new Error(`未找到源码模块: ${bundle.sourceDir}`);
  const content = Buffer.concat(chunks.map((name) => fs.readFileSync(path.join(dir, name))));
  const output = path.join(ROOT, bundle.output);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, content);
  console.log(`==> 生成 ${bundle.output}（${chunks.length} 个源码模块，${content.length} 字节）`);
}

function main() {
  for (const bundle of bundles) buildBundle(bundle);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`生成入口文件失败: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { buildBundle, main };
