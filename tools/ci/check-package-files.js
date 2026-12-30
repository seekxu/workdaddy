#!/usr/bin/env node
'use strict';

// 校验 scripts/ 根文件的打包分类：
// 每个根文件必须明确属于运行时清单、某平台资源清单，或是本地构建产物；
// 同时所有清单声明的文件必须真实存在，防止清单与源码树漂移。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const profiles = require('../../scripts/profiles.js');

const GENERATED_OR_LOCAL_ONLY = new Set([
  'package-manifest.json',
  'WorkDaddy.ico',
  'WorkDaddyLauncher.exe',
]);

function checkPackageFiles(root = ROOT) {
  const scriptsDir = path.join(root, 'scripts');
  const profilesModule = require(path.join(scriptsDir, 'profiles.js'));
  const errors = [];
  const platformResources = profilesModule.BUILD_RESOURCE_FILES || {};
  const runtime = profilesModule.BUILD_RUNTIME_FILES || [];
  const plugin = profilesModule.BUILD_PLUGIN_FILES || [];
  const listed = [];
  for (const [label, list] of [
    ['BUILD_RUNTIME_FILES', runtime],
    ['BUILD_PLUGIN_FILES', plugin],
    ...Object.entries(platformResources).map(([platform, list]) => [`BUILD_RESOURCE_FILES.${platform}`, list]),
  ]) {
    const seen = new Set();
    for (const name of list) {
      if (seen.has(name)) errors.push(`${label}: 重复声明 ${name}`);
      seen.add(name);
      listed.push(name);
      if (!fs.existsSync(path.join(scriptsDir, name)) || !fs.statSync(path.join(scriptsDir, name)).isFile()) {
        errors.push(`${label}: 声明文件不存在: scripts/${name}`);
      }
    }
  }
  const runtimeSet = new Set(runtime);
  const resourceOnly = new Set();
  for (const list of Object.values(platformResources)) {
    for (const name of list) if (!name.includes('/') && !runtimeSet.has(name)) resourceOnly.add(name);
  }
  const allDeclared = new Set([...runtime, ...plugin, ...Object.values(platformResources).flat()]);
  const rootFiles = fs.readdirSync(scriptsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const unclassified = [];
  for (const name of rootFiles) {
    if (allDeclared.has(name)) continue;
    if (GENERATED_OR_LOCAL_ONLY.has(name)) continue;
    if (/^.*Launcher\.exe$/i.test(name)) continue;
    if (/^(?:Start|Stop)-[A-Za-z0-9]+\.cmd$/.test(name)) continue; // 便携包根入口（由构建脚本生成）
    unclassified.push(name);
  }
  if (unclassified.length) errors.push(`scripts/ 根文件未登记到打包分类: ${unclassified.join(', ')}`);
  return {
    ok: errors.length === 0,
    errors,
    rootFiles: rootFiles.length,
    runtime: runtime.length,
    platformResources: Object.fromEntries(Object.entries(platformResources).map(([key, value]) => [key, value.length])),
  };
}

function main() {
  const result = checkPackageFiles();
  if (!result.ok) {
    for (const error of result.errors) console.error(`打包文件分类检查失败: ${error}`);
    return 1;
  }
  const resourceSummary = Object.entries(result.platformResources).map(([key, value]) => `${key}=${value}`).join(' ');
  console.log(`打包文件分类 OK: scripts/ 根文件 ${result.rootFiles} 个，运行时 ${result.runtime} 项，平台资源 ${resourceSummary}`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { checkPackageFiles, GENERATED_OR_LOCAL_ONLY };
