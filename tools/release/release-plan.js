#!/usr/bin/env node
'use strict';

// 一次完整 Release 应包含：Windows 4 产品 × Setup/Portable/Runtime 共 12 个包、
// Linux 4 产品 × amd64/arm64 共 8 个 deb、macOS 4 个 dmg，再加 SHA256SUMS.txt
// 与 update-manifest.json（客户端更新清单），共 26 个资产；Windows 不发布别名副本。
const EXPECTED_ASSETS = 26;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;

// 发布判定：
// - 版本号对应的 tag 不存在 → 版本有变动，构建并发布；
// - tag 存在但 Release 资产不完整 → 上次发布失败/被删，重建；
// - 资产完整 → 同一版本已发布，只跑校验，不重复构建；
// - force → 手动强制重建。
function planRelease({ version, tagExists, assetCount, force = false } = {}) {
  if (!version || !VERSION_PATTERN.test(version)) {
    throw new Error(`版本号无效: ${version || '(缺失)'}`);
  }
  if (force) return { release: true, reason: 'forced' };
  if (!tagExists) return { release: true, reason: 'version-changed' };
  if (!Number.isInteger(assetCount) || assetCount !== EXPECTED_ASSETS) {
    return { release: true, reason: 'incomplete-assets' };
  }
  return { release: false, reason: 'already-released' };
}

function parseBoolean(value, name) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} 只接受 true/false: ${value}`);
}

function main(argv = process.argv.slice(2)) {
  const options = { force: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--version' && value !== undefined) { options.version = value; i++; }
    else if (flag === '--tag-exists' && value !== undefined) { options.tagExists = parseBoolean(value, '--tag-exists'); i++; }
    else if (flag === '--asset-count' && value !== undefined) {
      const count = Number(value);
      if (!Number.isInteger(count)) throw new Error(`--asset-count 必须是整数: ${value}`);
      options.assetCount = count;
      i++;
    } else if (flag === '--force' && value !== undefined) { options.force = parseBoolean(value, '--force'); i++; }
    else {
      console.error(`未知或缺失参数: ${flag}`);
      return 2;
    }
  }
  if (options.tagExists === undefined) {
    console.error('缺少 --tag-exists');
    return 2;
  }
  if (options.assetCount === undefined) {
    console.error('缺少 --asset-count');
    return 2;
  }
  let plan;
  try {
    plan = planRelease(options);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  console.log(`release=${plan.release}`);
  console.log(`reason=${plan.reason}`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

module.exports = { planRelease, main, EXPECTED_ASSETS, VERSION_PATTERN };
