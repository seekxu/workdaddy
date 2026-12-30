'use strict';

const fs = require('fs');
const path = require('path');

function resolveBundleChunks(bundle, root) {
  const errors = [];
  const dir = path.join(root, bundle.sourceDir);
  const chunks = Array.isArray(bundle.chunks) ? bundle.chunks.slice() : [];
  if (!fs.existsSync(dir)) {
    return { chunks, errors: [`${bundle.sourceDir}: 源码目录不存在`] };
  }
  if (!chunks.length) errors.push(`${bundle.sourceDir}: chunks 清单为空`);
  const seen = new Set();
  for (const name of chunks) {
    if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || !name.endsWith('.js')) {
      errors.push(`${bundle.sourceDir}: 非法分片名 ${JSON.stringify(name)}`);
      continue;
    }
    if (seen.has(name)) errors.push(`${bundle.sourceDir}: 分片重复登记 ${name}`);
    seen.add(name);
    const file = path.join(dir, name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      errors.push(`${bundle.sourceDir}: 分片文件不存在 ${name}`);
    }
  }
  const actual = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.js') && fs.statSync(path.join(dir, name)).isFile())
    .sort();
  const unlisted = actual.filter((name) => !seen.has(name));
  if (unlisted.length) errors.push(`${bundle.sourceDir}: 存在未登记到 chunks 的分片: ${unlisted.join(', ')}`);
  return { chunks, errors };
}

module.exports = { resolveBundleChunks };
