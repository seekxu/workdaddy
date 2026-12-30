#!/usr/bin/env node
'use strict';

// 把失败构建日志的尾部折叠成一条 GitHub Actions 注解。
// 目的：没有 Actions 日志下载权限时，也能从 check-run annotations 里看到真实报错。
// 用法：node tools/ci/ci-annotate-log.js <日志文件> [标题] [行数]

const fs = require('fs');

const file = process.argv[2];
const title = process.argv[3] || 'build failed';
const limit = Number(process.argv[4] || 60);

if (!file) {
  console.error('用法: node tools/ci/ci-annotate-log.js <日志文件> [标题] [行数]');
  process.exit(2);
}

let text = '';
try {
  text = fs.readFileSync(file, 'utf8');
} catch (_) {
  process.exit(0);
}
const tail = text.split(/\r?\n/).slice(-limit).join('\n').trim();
if (!tail) process.exit(0);
// GitHub 注解转义：% -> %25，\r -> %0D，\n -> %0A。
const escaped = tail.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
console.log(`::error title=${title}::${escaped}`);
