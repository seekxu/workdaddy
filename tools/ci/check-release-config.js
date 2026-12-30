#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;

function read(root, name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

function checkReleaseConfig(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, '..', '..'));
  const errors = [];
  const daemon = read(root, 'scripts/daemon.js');
  const readme = read(root, 'README.md');
  const versionMatch = daemon.match(/^const DAEMON_VERSION = '([^']+)';$/m);
  const buildIdMatch = daemon.match(/^const DAEMON_BUILD_ID = '([^']+)';$/m);
  const readmeVersionMatch = readme.match(/^- 当前版本：`([^`]+)`/m);
  const readmeBuildIdMatch = readme.match(/DAEMON_BUILD_ID = (release-[^\s`）]+)/);
  const commandVersion = readme.match(/build-win-release\.ps1\s+-Version\s+(\S+)/);
  const version = versionMatch && versionMatch[1];
  const buildId = buildIdMatch && buildIdMatch[1];

  if (!version || !VERSION_PATTERN.test(version)) {
    errors.push('daemon.js DAEMON_VERSION 缺失或格式无效');
  }
  if (!buildId || !new RegExp('^release-' + (version || 'INVALID') + '(?:-.+)?$').test(buildId)) {
    errors.push(`daemon.js DAEMON_BUILD_ID 与版本 ${version || '(未知)'} 不一致: ${buildId || '(缺失)'}`);
  }
  if (!readmeVersionMatch || readmeVersionMatch[1] !== version) {
    errors.push(`README.md 当前版本与 daemon.js 不一致: ${readmeVersionMatch ? readmeVersionMatch[1] : '(缺失)'} != ${version || '(未知)'}`);
  }
  if (!readmeBuildIdMatch || readmeBuildIdMatch[1] !== buildId) {
    errors.push(`README.md DAEMON_BUILD_ID 与 daemon.js 不一致: ${readmeBuildIdMatch ? readmeBuildIdMatch[1] : '(缺失)'} != ${buildId || '(缺失)'}`);
  }
  if (commandVersion && commandVersion[1] !== version) {
    errors.push(`README.md 构建示例版本与 daemon.js 不一致: ${commandVersion[1]} != ${version || '(未知)'}`);
  }

  if (options.version && options.version !== version) {
    errors.push(`请求的构建版本与 daemon.js 不一致: ${options.version} != ${version || '(未知)'}`);
  }
  if (options.tag && options.tag !== `v${version}`) {
    errors.push(`Tag 与 daemon.js 不一致: ${options.tag} != v${version || '(未知)'}`);
  }
  errors.push(...checkLicensePackaging(root));
  return { ok: errors.length === 0, version, buildId, errors };
}

/**
 * 分发合规：NOTICE 里第三方 MIT 归属声明要求随每份分发物携带。
 * 真实仓库根（本脚本所在目录的上一级）缺失 NOTICE/LICENSE/LICENSE.AGPL-3.0.txt/安装器必须报错；
 * 临时测试树（只有 daemon.js + README）保持可选通过。
 */
function checkLicensePackaging(root) {
  const errors = [];
  const required = ['NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt'];
  const isRepoRoot = path.resolve(root) === path.resolve(__dirname, '..', '..');
  if (isRepoRoot) {
    for (const name of required) {
      if (!fs.existsSync(path.join(root, name))) {
        errors.push(`真实仓库根缺少 ${name}（分发物必须携带许可文件）`);
      }
    }
    if (!fs.existsSync(path.join(root, 'scripts/win/workdaddy.iss'))) {
      errors.push('真实仓库根缺少 scripts/win/workdaddy.iss（安装包必须携带许可文件）');
    }
  }
  const optional = (name) => {
    try { return read(root, name); } catch (_) { return ''; }
  };
  const notice = optional('NOTICE');
  if (!notice.trim()) {
    // 0 字节或读不出来的 NOTICE 不能当成「仓库没提供合规文件」提前返回：
    // 否则真实仓库根的 LICENSE/打包/安装器检查会被整段跳过，门禁反而误判通过。
    if (isRepoRoot) errors.push('真实仓库根 NOTICE 为空或不可读（分发物必须携带归属声明）');
  } else {
    for (const name of ['LICENSE', 'LICENSE.AGPL-3.0.txt']) {
      if (!fs.existsSync(path.join(root, name))) errors.push(`NOTICE 声明引用的 ${name} 不存在`);
    }
  }
  const zip = optional('tools/build/build-win-zip.sh');
  if (zip) {
    // 变量名与空白可以变（license_file / licensePath），只要名单含三个文件且真的 cp 进 STAGE。
    const loops = [...zip.matchAll(/for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^\n;]+);\s*do/g)];
    const entry = loops.find((match) => required.every((name) => match[2].trim().split(/\s+/).includes(name)));
    const variable = entry ? entry[1] : '';
    const copies = Boolean(variable) &&
      new RegExp('cp\\s+[^\\n]*\\$\\{?' + variable + '\\}?[^\\n]*\\$\\{?STAGE\\}?/').test(zip);
    for (const name of required) {
      if (!entry || !copies) {
        errors.push(`build-win-zip.sh 未把 ${name} 打进便携包`);
      }
    }
  }
  const iss = optional('scripts/win/workdaddy.iss');
  if (iss) {
    for (const name of required) {
      if (!iss.includes(`Source: "{#StageRoot}\\${name}"`)) errors.push(`workdaddy.iss 未安装 ${name}`);
    }
  }
  return errors;
}

function main(argv = process.argv.slice(2)) {
  const options = { root: path.join(__dirname, '..', '..') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version' && argv[i + 1]) options.version = argv[++i];
    else if (argv[i] === '--tag' && argv[i + 1]) options.tag = argv[++i];
    else if (argv[i] === '--root' && argv[i + 1]) options.root = argv[++i];
    else {
      console.error(`未知参数: ${argv[i]}`);
      return 2;
    }
  }
  let result;
  try {
    result = checkReleaseConfig(options);
  } catch (error) {
    console.error(`版本检查失败: ${error.message}`);
    return 1;
  }
  if (!result.ok) {
    for (const error of result.errors) console.error(`版本检查失败: ${error}`);
    return 1;
  }
  console.log(`Release version: ${result.version} (${result.buildId})`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkReleaseConfig, main, VERSION_PATTERN };
