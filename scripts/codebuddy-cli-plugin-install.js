#!/usr/bin/env node
'use strict';

/**
 * 把 WorkDaddy 的官方 CodeBuddy CLI 插件安装到 CLI 配置目录（默认 ~/.codebuddy）。
 *
 * 官方 CLI 的 `codebuddy plugin add <本地目录>` 目前后端接口缺失（POST /internal/plugin/add
 * 返回 No mapping found），所以这里按官方插件清单格式直接写入：
 *   <config>/plugins/cache/workdaddy/workdaddy/<version>/   <- 插件文件 + bridge-config.json
 *   <config>/plugins/installed_plugins.json                 <- 注册表记录（保留其它插件）
 *   <config>/settings.json                                  <- enabledPlugins 打开 workdaddy@workdaddy
 *
 * 用法：
 *   node codebuddy-cli-plugin-install.js             安装 / 更新
 *   node codebuddy-cli-plugin-install.js --uninstall 卸载
 *   node codebuddy-cli-plugin-install.js [--config-dir <目录>] [--no-auto-checkin]
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { replaceFileWithRetry } = require('./atomic-file-write.js');

const PLUGIN_NAME = 'workdaddy';
const MARKETPLACE_NAME = 'workdaddy';
const PLUGIN_KEY = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
const PLUGIN_SOURCE = path.join(__dirname, 'codebuddy-cli-plugin');
const BRIDGE_SCRIPT = path.join(__dirname, 'codebuddy-cli-bridge.js');
// 本插件只支持国内版官方 CodeBuddy CLI（WorkBuddy Code CN 账号体系）。
const CLI_PROFILE = 'codebuddy-cn';
// 版本号会直接作为缓存目录名，必须拒绝路径分隔符、.. 等任何非版本字符。
const SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;

function readPluginManifest(sourceDir = PLUGIN_SOURCE) {
  const manifestPath = path.join(sourceDir || PLUGIN_SOURCE, '.codebuddy-plugin', 'plugin.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || manifest.name !== PLUGIN_NAME || !manifest.version) {
    throw new Error('插件清单无效: ' + manifestPath);
  }
  if (!SAFE_VERSION_RE.test(String(manifest.version))) {
    throw new Error('插件版本号无效: ' + manifest.version);
  }
  return manifest;
}

/** 比较两个插件版本号（1.3.10 > 1.3.9）：数字段按数值比较，非数字后缀（预发布）低于正式版。 */
function compareVersions(a, b) {
  const parse = (value) => String(value == null ? '' : value).trim().replace(/^v/i, '')
    .split(/[^0-9A-Za-z]+/).filter(Boolean);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const x = left[i] || '0';
    const y = right[i] || '0';
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const diff = Number(x) - Number(y);
      if (diff) return diff > 0 ? 1 : -1;
      continue;
    }
    if (nx !== ny) return nx ? 1 : -1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/** 已安装的 WorkDaddy 客户端里随包携带的桥接脚本候选路径（远程一键安装时无需克隆仓库）。 */
function installedBridgeCandidates(env = process.env, cwd = process.cwd()) {
  const list = [];
  const add = (value) => { if (value && !list.includes(value)) list.push(value); };
  // 便携包/解压目录：用户在该目录下运行一键脚本时优先使用包内桥接。
  if (cwd) {
    add(path.join(cwd, 'scripts', 'codebuddy-cli-bridge.js'));
    add(path.join(cwd, 'codebuddy-cli-bridge.js'));
  }
  const localAppData = String(env.LOCALAPPDATA || '').trim();
  const programFiles = String(env.ProgramFiles || '').trim();
  const productDirs = ['WorkDaddy', 'WorkDaddy AI', 'WorkDaddyAI', 'CodeDaddy CN', 'CodeDaddyCN', 'CodeDaddy', 'WorkBuddy Code CN', 'WorkBuddy Code'];
  for (const dirName of productDirs) {
    if (localAppData) add(path.join(localAppData, 'Programs', dirName, 'scripts', 'codebuddy-cli-bridge.js'));
    if (programFiles) add(path.join(programFiles, dirName, 'scripts', 'codebuddy-cli-bridge.js'));
  }
  for (const appName of ['WorkDaddy', 'WorkDaddy AI', 'CodeDaddy CN', 'CodeDaddy', 'WorkBuddy Code CN', 'WorkBuddy Code']) {
    add(path.join('/Applications', appName + '.app', 'Contents', 'Resources', 'scripts', 'codebuddy-cli-bridge.js'));
  }
  for (const dirName of ['workdaddy', 'workdaddy-ai', 'codedaddy-cn', 'codedaddy', 'WorkDaddy', 'WorkDaddyAI', 'CodeDaddy-CN', 'CodeDaddy']) {
    add(path.join('/opt', dirName, 'scripts', 'codebuddy-cli-bridge.js'));
  }
  return list;
}

/** 桥接脚本路径：显式 --bridge -> 当前脚本同目录（仓库/安装包）-> 已安装客户端默认目录。 */
function resolveBridgeScript(options = {}) {
  if (options.bridge) {
    const explicit = path.resolve(String(options.bridge));
    if (!fs.existsSync(explicit)) throw new Error('找不到指定的桥接脚本: ' + explicit);
    return explicit;
  }
  if (fs.existsSync(BRIDGE_SCRIPT)) return BRIDGE_SCRIPT;
  for (const candidate of installedBridgeCandidates(options.env || process.env)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 WorkDaddy 桥接脚本 codebuddy-cli-bridge.js：请先安装 WorkDaddy 客户端，或在本仓库 scripts 目录运行，或用 --bridge 指定路径');
}

function resolveConfigDir(explicit, env = process.env) {
  const value = String(explicit || env.CODEBUDDY_CONFIG_DIR || '').trim();
  if (value) return path.resolve(value);
  return path.join(os.homedir(), '.codebuddy');
}

function readJsonFile(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error && error.code === 'ENOENT') return { value: fallback, exists: false };
    throw error;
  }
  const clean = text.replace(/^\uFEFF/, '').trim();
  if (!clean) return { value: fallback, exists: true };
  try {
    return { value: JSON.parse(clean), exists: true };
  } catch (error) {
    throw new Error(`配置文件不是有效 JSON: ${file}（${error.message}）`);
  }
}

function writeJsonFileAtomic(file, value, backup) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let previous = null;
  try { previous = fs.readFileSync(file, 'utf8'); } catch (_) {}
  if (backup && previous != null) {
    try { fs.writeFileSync(file + '.workdaddy.bak', previous); } catch (_) {}
  }
  replaceFileWithRetry(file, JSON.stringify(value, null, 2) + '\n');
}

function copyTreeSync(source, target) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      copyTreeSync(path.join(source, name), path.join(target, name));
    }
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function removeTreeSync(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
}

function pluginCacheRoot(configDir) {
  return path.join(configDir, 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME);
}

function registryPath(configDir) {
  return path.join(configDir, 'plugins', 'installed_plugins.json');
}

function settingsPath(configDir) {
  return path.join(configDir, 'settings.json');
}

function normalizeProfile(profile) {
  const value = String(profile || CLI_PROFILE).trim().toLowerCase();
  if (value !== CLI_PROFILE) {
    throw new Error(`CLI 插件只支持国内版（${CLI_PROFILE}），不再支持国际版或其它产品: ${value}`);
  }
  return CLI_PROFILE;
}

function installPlugin(options = {}) {
  const configDir = resolveConfigDir(options.configDir, options.env || process.env);
  const profile = normalizeProfile(options.profile);
  const nodePath = String(options.node || process.execPath || '').trim();
  const dataDir = String(options.dataDir || '').trim();
  const sourceDir = options.sourceDir ? path.resolve(String(options.sourceDir)) : PLUGIN_SOURCE;
  if (!fs.existsSync(sourceDir)) throw new Error('找不到插件源目录: ' + sourceDir);
  const bridgeScript = resolveBridgeScript(options);
  const manifest = readPluginManifest(sourceDir);
  const version = String(manifest.version);
  const cacheRoot = pluginCacheRoot(configDir);
  const installPath = path.join(cacheRoot, version);
  if (path.resolve(path.dirname(installPath)) !== path.resolve(cacheRoot)) {
    throw new Error('插件版本号路径不安全: ' + version);
  }
  const registryFile = registryPath(configDir);
  const settingsFile = settingsPath(configDir);

  // 先读取/校验两个已有配置，避免复制到一半才发现配置损坏。
  const registry = readJsonFile(registryFile, { version: 2, plugins: {} });
  const registryValue = registry.value && typeof registry.value === 'object' ? registry.value : { version: 2, plugins: {} };
  if (!registryValue.plugins || typeof registryValue.plugins !== 'object' || Array.isArray(registryValue.plugins)) {
    registryValue.plugins = {};
  }
  const settings = readJsonFile(settingsFile, {});
  const settingsValue = settings.value && typeof settings.value === 'object' && !Array.isArray(settings.value)
    ? settings.value : {};
  if (!settingsValue.enabledPlugins || typeof settingsValue.enabledPlugins !== 'object' || Array.isArray(settingsValue.enabledPlugins)) {
    settingsValue.enabledPlugins = {};
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: 'install',
      pluginKey: PLUGIN_KEY,
      version,
      configDir,
      installPath,
      profile,
      node: nodePath,
      bridge: bridgeScript,
      registryFile,
      settingsFile,
    };
  }

  // 1) 复制插件文件到缓存目录（先清掉同版本旧目录再复制，避免残留文件）。
  removeTreeSync(installPath);
  copyTreeSync(sourceDir, installPath);
  // 清理本插件的旧版本缓存目录。
  try {
    for (const name of fs.readdirSync(pluginCacheRoot(configDir))) {
      if (name !== version) removeTreeSync(path.join(pluginCacheRoot(configDir), name));
    }
  } catch (_) {}
  // 2) 写入桥接配置：插件运行时据此找到桥接脚本、Node 与产品 profile。
  const bridgeConfig = {
    bridge: bridgeScript,
    node: nodePath,
    profile,
  };
  if (dataDir) bridgeConfig.dataDir = path.resolve(dataDir);
  if (options.noAutoCheckin) bridgeConfig.autoCheckin = false;
  if (options.autoUpdate === false) bridgeConfig.autoUpdate = false;
  fs.writeFileSync(path.join(installPath, 'bridge-config.json'), JSON.stringify(bridgeConfig, null, 2) + '\n', 'utf8');

  // 3) 更新注册表与启用开关（保留其它插件与用户设置）。
  const now = new Date().toISOString();
  const previousRecords = Array.isArray(registryValue.plugins[PLUGIN_KEY]) ? registryValue.plugins[PLUGIN_KEY] : [];
  const previousInstalledAt = previousRecords[0] && previousRecords[0].installedAt;
  registryValue.plugins[PLUGIN_KEY] = [{
    scope: 'user',
    installPath,
    version,
    installedAt: typeof previousInstalledAt === 'string' && previousInstalledAt ? previousInstalledAt : now,
    lastUpdated: now,
  }];
  if (!registryValue.version) registryValue.version = 2;
  writeJsonFileAtomic(registryFile, registryValue, true);

  settingsValue.enabledPlugins[PLUGIN_KEY] = true;
  writeJsonFileAtomic(settingsFile, settingsValue, true);

  return {
    ok: true,
    action: 'install',
    pluginKey: PLUGIN_KEY,
    version,
    configDir,
    installPath,
    profile,
    node: nodePath,
    bridge: bridgeScript,
    registryFile,
    settingsFile,
    backupFiles: [
      fs.existsSync(registryFile + '.workdaddy.bak') ? registryFile + '.workdaddy.bak' : null,
      fs.existsSync(settingsFile + '.workdaddy.bak') ? settingsFile + '.workdaddy.bak' : null,
    ].filter(Boolean),
  };
}

/** 读取官方 CLI 配置目录里已安装的本插件记录（没装过时 installed=false）。 */
function readInstalledPlugin(configDir) {
  const registryFile = registryPath(configDir);
  let value = { version: 2, plugins: {} };
  try {
    const read = readJsonFile(registryFile, { version: 2, plugins: {} });
    if (read.value && typeof read.value === 'object') value = read.value;
  } catch (_) {
    return { installed: false, invalidRegistry: true, registryFile };
  }
  const records = value.plugins && Array.isArray(value.plugins[PLUGIN_KEY]) ? value.plugins[PLUGIN_KEY] : [];
  const record = records[0] && typeof records[0] === 'object' ? records[0] : null;
  if (!record) return { installed: false, registryFile };
  let version = String(record.version || '').trim();
  if (!version && record.installPath) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(String(record.installPath), '.codebuddy-plugin', 'plugin.json'), 'utf8'));
      version = String(manifest && manifest.version || '').trim();
    } catch (_) {}
  }
  return {
    installed: true,
    version,
    installPath: String(record.installPath || ''),
    record,
    registryFile,
  };
}

/** 自动更新已安装的本插件：只有当源插件版本高于已安装版本时才安装（绝不降级），
 * 并沿用原 bridge-config.json 的 bridge / node / dataDir / 自动签到与自动更新开关。
 * 未安装过（用户没装插件）时什么都不做；已是最新或已装更新版本时也不写盘。 */
function autoUpdateInstalledPlugin(options = {}) {
  const configDir = resolveConfigDir(options.configDir, options.env || process.env);
  const info = readInstalledPlugin(configDir);
  if (!info.installed) return { ok: true, updated: false, skipped: true, reason: 'not-installed', configDir };
  const sourceDir = options.sourceDir ? path.resolve(String(options.sourceDir)) : PLUGIN_SOURCE;
  let manifest;
  try {
    manifest = readPluginManifest(sourceDir);
  } catch (error) {
    return {
      ok: false, updated: false, reason: 'source-missing', configDir,
      installedVersion: info.version || '',
      error: (error && error.message) || String(error),
    };
  }
  const installedVersion = String(info.version || '0.0.0');
  const sourceVersion = String(manifest.version);
  const cmp = compareVersions(sourceVersion, installedVersion);
  if (cmp <= 0) {
    return {
      ok: true, updated: false, skipped: true,
      reason: cmp === 0 ? 'up-to-date' : 'installed-newer',
      configDir, installedVersion, version: sourceVersion,
    };
  }
  let previousConfig = {};
  if (info.installPath) {
    try {
      const previous = readJsonFile(path.join(info.installPath, 'bridge-config.json'), {});
      if (previous.value && typeof previous.value === 'object' && !Array.isArray(previous.value)) previousConfig = previous.value;
    } catch (_) {}
  }
  const explicitBridge = String(options.bridge || '').trim();
  const previousBridge = String(previousConfig.bridge || '').trim();
  const bridgeOption = explicitBridge || (previousBridge && fs.existsSync(previousBridge) ? previousBridge : '');
  const merged = {
    configDir,
    sourceDir,
    profile: previousConfig.profile || options.profile,
    node: String(options.node || previousConfig.node || process.execPath || '').trim(),
    dataDir: String(options.dataDir || previousConfig.dataDir || '').trim(),
    noAutoCheckin: previousConfig.autoCheckin === false,
    autoUpdate: previousConfig.autoUpdate,
    dryRun: options.dryRun === true,
  };
  if (bridgeOption) merged.bridge = bridgeOption;
  if (options.dryRun) {
    return {
      ok: true, updated: false, dryRun: true, skipped: true, reason: 'would-update',
      configDir, installedVersion, version: sourceVersion, fromVersion: installedVersion, toVersion: sourceVersion,
    };
  }
  try {
    const result = installPlugin(merged);
    return Object.assign({}, result, {
      updated: true,
      reason: 'updated',
      fromVersion: installedVersion,
      toVersion: sourceVersion,
    });
  } catch (error) {
    return {
      ok: false, updated: false, configDir,
      installedVersion, version: sourceVersion,
      error: (error && error.message) || String(error),
    };
  }
}

function uninstallPlugin(options = {}) {
  const configDir = resolveConfigDir(options.configDir, options.env || process.env);
  const registryFile = registryPath(configDir);
  const settingsFile = settingsPath(configDir);
  const registry = readJsonFile(registryFile, { version: 2, plugins: {} });
  const registryValue = registry.value && typeof registry.value === 'object' ? registry.value : { version: 2, plugins: {} };
  if (!registryValue.plugins || typeof registryValue.plugins !== 'object') registryValue.plugins = {};
  const settings = readJsonFile(settingsFile, {});
  const settingsValue = settings.value && typeof settings.value === 'object' && !Array.isArray(settings.value) ? settings.value : {};
  const hadRegistry = Object.prototype.hasOwnProperty.call(registryValue.plugins, PLUGIN_KEY);
  const hadEnabled = !!(settingsValue.enabledPlugins && typeof settingsValue.enabledPlugins === 'object'
    && Object.prototype.hasOwnProperty.call(settingsValue.enabledPlugins, PLUGIN_KEY));
  const cacheDir = pluginCacheRoot(configDir);
  const removedCache = fs.existsSync(cacheDir);

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: 'uninstall',
      pluginKey: PLUGIN_KEY,
      configDir,
      removedRegistry: hadRegistry,
      removedEnabled: hadEnabled,
      removedCache,
    };
  }

  if (hadRegistry) {
    delete registryValue.plugins[PLUGIN_KEY];
    writeJsonFileAtomic(registryFile, registryValue, true);
  }
  if (hadEnabled) {
    delete settingsValue.enabledPlugins[PLUGIN_KEY];
    writeJsonFileAtomic(settingsFile, settingsValue, true);
  }
  if (removedCache) removeTreeSync(cacheDir);
  // 本插件的市场目录（cache/workdaddy）在卸载后只剩空壳，一并清掉；不触碰其它市场。
  try {
    const marketplaceCache = path.dirname(cacheDir);
    if (fs.existsSync(marketplaceCache) && fs.readdirSync(marketplaceCache).length === 0) fs.rmdirSync(marketplaceCache);
  } catch (_) {}

  return {
    ok: true,
    action: 'uninstall',
    pluginKey: PLUGIN_KEY,
    configDir,
    removedRegistry: hadRegistry,
    removedEnabled: hadEnabled,
    removedCache,
  };
}

function usageText() {
  return [
    'WorkDaddy 官方 CodeBuddy CLI 插件安装器',
    '',
    '用法:',
    '  node scripts/codebuddy-cli-plugin-install.js               安装 / 更新到默认 CLI 配置目录',
    '  node scripts/codebuddy-cli-plugin-install.js --uninstall   卸载插件（保留其它插件与设置）',
    '',
    '选项:',
    '  --config-dir <目录>   官方 CLI 配置目录（默认 CODEBUDDY_CONFIG_DIR 或 ~/.codebuddy）',
    '  --node <路径>         运行桥接脚本的 Node（默认当前 node）',
    '  --data-dir <目录>     指定 WorkDaddy 账号数据目录（默认与客户端一致）',
    '  --bridge <路径>       指定 codebuddy-cli-bridge.js（默认自动探测本仓库或已安装客户端）',
    '  --no-auto-checkin     关闭每天首次打开 CLI 会话时的自动签到',
    '  --dry-run             只显示将执行的操作，不写入文件',
    '  --json                输出机器可读 JSON',
    '  --help',
  ].join('\n') + '\n';
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const options = {
    configDir: '', node: '', dataDir: '', bridge: '',
    noAutoCheckin: false,
    uninstall: false, dryRun: false, json: false, help: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || '');
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--uninstall') options.uninstall = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--no-auto-checkin') options.noAutoCheckin = true;
    else if (arg === '--config-dir' && args[i + 1] != null) options.configDir = String(args[++i]);
    else if (arg.startsWith('--config-dir=')) options.configDir = arg.slice('--config-dir='.length);
    else if (arg === '--node' && args[i + 1] != null) options.node = String(args[++i]);
    else if (arg.startsWith('--node=')) options.node = arg.slice('--node='.length);
    else if (arg === '--data-dir' && args[i + 1] != null) options.dataDir = String(args[++i]);
    else if (arg.startsWith('--data-dir=')) options.dataDir = arg.slice('--data-dir='.length);
    else if (arg === '--bridge' && args[i + 1] != null) options.bridge = String(args[++i]);
    else if (arg.startsWith('--bridge=')) options.bridge = arg.slice('--bridge='.length);
    else throw new Error('未知参数: ' + arg);
  }
  return options;
}

function formatResultText(result) {
  if (result.action === 'uninstall') {
    return [
      result.dryRun ? '[dry-run] 将卸载 WorkDaddy CodeBuddy CLI 插件' : '已卸载 WorkDaddy CodeBuddy CLI 插件',
      `  插件: ${result.pluginKey}`,
      `  配置目录: ${result.configDir}`,
      `  注册表: ${result.removedRegistry ? '已移除' : '无记录'} · 启用开关: ${result.removedEnabled ? '已移除' : '无记录'} · 缓存: ${result.removedCache ? '已清理' : '无'}`,
      result.dryRun ? '' : '  重新打开 codebuddy 后插件不再加载。',
    ].filter(Boolean).join('\n') + '\n';
  }
  const lines = [
    result.dryRun ? '[dry-run] 将安装 WorkDaddy CodeBuddy CLI 插件' : '已安装 WorkDaddy CodeBuddy CLI 插件',
    `  插件: ${result.pluginKey}（版本 ${result.version}）`,
    `  安装位置: ${result.installPath}`,
    `  配置目录: ${result.configDir}`,
    `  产品: ${result.profile}（仅国内版官方 CLI）`,
    `  注册表: ${result.registryFile}`,
    `  设置: ${result.settingsFile}`,
  ];
  if (!result.dryRun) {
    lines.push(
      '',
      '重新打开 codebuddy 后在交互界面中输入：',
      '  /check           签到全部账号并输出签到报告（账号 / 手机号 / 签到 / 积分 / 今日消耗 / 限流）',
      '  /switch          列出账号（积分 / 今日消耗 / 限流 / 当前），上下键选择后 Enter 填入序号再 Enter 切换',
      '  /switch 2        按序号 / 手机号 / 昵称 / uid 直接切换',
      '  /limits          各账号限流模型与解除时间',
      '  /history 7       近 7 / 30 / 90 天积分消耗趋势（默认 7 天）',
      '  /wdd             查看 WorkDaddy 命令用法与说明',
      '',
      '查看命令：输入 / 打开命令补全列表（带说明）；/help 的 commands 标签页列出全部命令，',
      '面板一次显示 3 条，可用上下键滚动；输入框下方还会常驻一行 WorkDaddy 命令速查。',
      '提示：直接输入 ? 显示官方内置快捷键说明，不含插件命令。',
      '',
      '自动签到：每天首次打开 codebuddy 会话后自动为全部账号签到并弹出结果提示；',
      '如需关闭：安装时加 --no-auto-checkin，或设置环境变量 WDD_AUTO_CHECKIN=0。',
      '自动更新：安装后会随客户端更新自动升级，并每天检查一次 GitHub 更新源；',
      '如需关闭：设置环境变量 WDD_AUTO_UPDATE=0。',
      `卸载: node ${path.basename(__filename)} --uninstall`,
    );
  }
  return lines.join('\n') + '\n';
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write((error.message || String(error)) + '\n');
    return 2;
  }
  if (options.help) {
    process.stdout.write(usageText());
    return 0;
  }
  try {
    const result = options.uninstall ? uninstallPlugin(options) : installPlugin(options);
    if (options.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else process.stdout.write(formatResultText(result));
    return 0;
  } catch (error) {
    if (options.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: (error && error.message) || String(error) }, null, 2) + '\n');
    } else {
      process.stderr.write('安装失败: ' + ((error && error.message) || String(error)) + '\n');
    }
    return 1;
  }
}

module.exports = {
  PLUGIN_NAME,
  MARKETPLACE_NAME,
  PLUGIN_KEY,
  PLUGIN_SOURCE,
  BRIDGE_SCRIPT,
  CLI_PROFILE,
  SAFE_VERSION_RE,
  readPluginManifest,
  compareVersions,
  readInstalledPlugin,
  autoUpdateInstalledPlugin,
  installedBridgeCandidates,
  resolveBridgeScript,
  resolveConfigDir,
  installPlugin,
  uninstallPlugin,
  parseArgs,
  formatResultText,
};

if (require.main === module) process.exitCode = main(process.argv.slice(2));
