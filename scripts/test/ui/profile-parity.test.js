'use strict';

// 四产品能力与门禁一致性：CodeDaddy 与 WorkDaddy 共用能力开关，不允许按产品身份静默关闭功能。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const readSource = (...segments) => fs.readFileSync(path.join(root, ...segments), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const { PROFILES, CAPABILITY_MATRIX, BUILD_PRODUCTS } = require('../../profiles.js');
const workbuddy = PROFILES['workbuddy-cn'];
const codebuddy = PROFILES['codebuddy-cn'];
const daemonSource = readSource('daemon.js');
const nativeSource = readSource('codebuddy-native.js');
const injectSource = readSource('inject.js');

test('四产品发行包名统一带区域后缀', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(BUILD_PRODUCTS).map(([id, product]) => [id, product.packageName])),
    { 'workbuddy-cn': 'workdaddy-cn', 'workbuddy-ai': 'workdaddy-ai', 'codebuddy-cn': 'codedaddy-cn', 'codebuddy-intl': 'codedaddy-ai' },
  );
});

test('CodeDaddy 与 WorkDaddy 的可见能力开关保持一致', () => {
  const allowed = new Set(Object.keys(CAPABILITY_MATRIX.differences));
  const norm = (value) => (value === undefined ? true : !!value);
  const diffs = [];
  for (const key of new Set([...Object.keys(workbuddy.capabilities), ...Object.keys(codebuddy.capabilities)])) {
    if (allowed.has(key)) continue;
    if (norm(workbuddy.capabilities[key]) !== norm(codebuddy.capabilities[key])) {
      diffs.push(`${key}: ${workbuddy.capabilities[key]} != ${codebuddy.capabilities[key]}`);
    }
  }
  assert.deepEqual(diffs, []);
  assert.equal(codebuddy.capabilities.sharedPool, true);
  for (const removed of ['stashPrompt', 'enhance']) {
    assert.equal(Object.prototype.hasOwnProperty.call(CAPABILITY_MATRIX.shared, removed), false, `${removed} 应已移除`);
    assert.equal(Object.prototype.hasOwnProperty.call(codebuddy.capabilities, removed), false, `${removed} 不应再暴露`);
    assert.equal(Object.prototype.hasOwnProperty.call(workbuddy.capabilities, removed), false, `${removed} 不应再暴露`);
  }
});

test('四产品能力取值与允许差异逐项登记在能力矩阵', () => {
  const table = [
    ['checkin', { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': true, 'codebuddy-intl': false }],
    ['builtinAutomations', { 'workbuddy-cn': true, 'workbuddy-ai': false, 'codebuddy-cn': true, 'codebuddy-intl': false }],
    ['growthDaily', { 'workbuddy-cn': true, 'workbuddy-ai': false, 'codebuddy-cn': true, 'codebuddy-intl': false }],
    ['sessionFork', { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false }],
    ['sidebarGroups', { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false }],
    ['softwareRendering', { 'workbuddy-cn': false, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false }],
    ['glassRobot', { 'workbuddy-cn': true, 'workbuddy-ai': true, 'codebuddy-cn': false, 'codebuddy-intl': false }],
  ];
  for (const [key, values] of table) {
    assert.ok(CAPABILITY_MATRIX.differences[key], `${key} 必须登记为差异项`);
    for (const [id, value] of Object.entries(values)) assert.equal(PROFILES[id].capabilities[key], value, `${id}.${key}`);
  }
  for (const shared of ['programIcon', 'clientTempCleanup', 'hostDrivenLogin']) {
    assert.equal(CAPABILITY_MATRIX.differences[shared], undefined, `${shared} 四产品一致`);
    assert.equal(CAPABILITY_MATRIX.shared[shared], true);
    for (const id of Object.keys(PROFILES)) assert.equal(PROFILES[id].capabilities[shared], true);
  }
  assert.equal(CAPABILITY_MATRIX.differences.avatarLibrary, undefined);
  assert.equal(CAPABILITY_MATRIX.differences.robotStyle, undefined);
  assert.equal(CAPABILITY_MATRIX.shared.robotStyle, 'black');
  assert.equal(CAPABILITY_MATRIX.differences.clientName, undefined);
  for (const id of Object.keys(PROFILES)) assert.equal(PROFILES[id].capabilities.clientName, PROFILES[id].name);
  assert.equal(workbuddy.capabilities.hostScrollbar, undefined);
  assert.equal(codebuddy.capabilities.hostScrollbar, undefined);
  assert.equal(codebuddy.capabilities.poolDbName, 'codebuddy.db');
});

test('共享池门禁与库名走能力开关，不按客户端类型硬编码', () => {
  const offenders = daemonSource.split('\n')
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /sharedPool|shared-pool|sharedSessionPool/i.test(line) && /PROFILE\.kind\s*===\s*'workbuddy'/.test(line))
    .map(({ line, index }) => `${index + 1}: ${line.trim()}`);
  assert.deepEqual(offenders, []);
  assert.match(daemonSource, /capabilities\.sharedPool/);
  assert.match(daemonSource, /function sharedPoolDbFileName\(\)\s*\{[\s\S]{0,200}capabilities\.poolDbName/);
  const calls = [...daemonSource.matchAll(/backupSharedPoolState\(\{/g)];
  assert.ok(calls.length >= 2);
  for (const match of calls) {
    assert.match(daemonSource.slice(match.index, match.index + 500), /dbFileName:\s*sharedPoolDbFileName\(\)/);
  }
});

test('CodeDaddy 会话归属迁移走 catalog 事务，不伪造 WorkBuddy 表', () => {
  assert.match(nativeSource, /async function reassignSessionOwners\(/);
  assert.match(nativeSource, /withImmediateTransaction\(/);
  assert.match(nativeSource, /UPDATE conversations SET user_id = \?/);
  assert.match(nativeSource, /broadcastCatalogInvalidation\(/);
  assert.doesNotMatch(nativeSource, /不支持把已有会话转移到其他账号/);
  const start = daemonSource.indexOf('async function migrateCodeBuddyPoolOwnership(');
  const end = daemonSource.indexOf('async function migrateSharedPoolOwnership(');
  assert.ok(start > 0 && end > start);
  const body = daemonSource.slice(start, end);
  assert.doesNotMatch(body, /SELECT[^;]*FROM spaces/i);
  assert.doesNotMatch(body, /session_model_switch_events WHERE/i);
  assert.match(body, /UPDATE sessions SET user_id = \?/);
});

test('面板与接口按能力开关隐藏入口，不再按产品身份门禁', () => {
  const checks = [
    [/function checkinHtml\(a\) \{\n    if \(CAPS\.checkin === false\) return '';/, '签到由 CAPS.checkin 决定'],
    [/function activityStreakHtml\(a\) \{\n    if \(CAPS\.growthDaily === false\) return '';/, '成长入口由 CAPS.growthDaily 决定'],
    [/fork: CAPS\.sessionFork !== false && readForkEnabled\(\)/, '分支开关由 CAPS.sessionFork 决定'],
    [/if \(CAPS\.sidebarGroups !== false\) \{/, '侧边栏分组由 CAPS.sidebarGroups 决定'],
    [/CAPS\.softwareRendering === true/, '软件渲染由 CAPS.softwareRendering 决定'],
    [/var hasProgramIcon = CAPS\.programIcon !== false/, '图标卡由 CAPS.programIcon 决定'],
    [/var hasGlassRobot = CAPS\.glassRobot !== false/, '毛玻璃机器人由 CAPS.glassRobot 决定'],
    [/var tempSupported = temp\.supported !== false;/, '临时文件按后端能力展示'],
  ];
  for (const [pattern, message] of checks) assert.match(injectSource, pattern, message);
  for (const forbidden of [
    /WBS_PROFILE_IS_AI \|\| CAPS\.checkin/,
    /PROFILE_ID\.indexOf\('codebuddy-'\)/,
    /CAPS\.avatarLibrary/,
    /wbs-client-temp-card/,
  ]) assert.doesNotMatch(injectSource, forbidden);
  assert.match(daemonSource, /process\.platform !== 'win32' \|\| PROFILE\.customTarget \|\| !PROFILE\.capabilities \|\| !PROFILE\.capabilities\.clientTempCleanup/);
  assert.match(daemonSource, /if \(!PROFILE\.capabilities\.clientTempCleanup\) \{/);
});

test('分支、分组与去重接口读取能力开关，切号后重载面板页', () => {
  const routeChecks = [
    ['/api/sessions/fork', 900, /!PROFILE\.capabilities\.sessionFork/],
    ['/api/sidebar-groups/maps', 600, /!PROFILE\.capabilities\.sidebarGroups/],
    ['function dedupeSharedPoolSpaces', 900, /!PROFILE\.capabilities\.poolDedupe/],
  ];
  for (const [marker, span, expected] of routeChecks) {
    const at = daemonSource.indexOf(marker);
    assert.ok(at > 0, marker);
    const block = daemonSource.slice(at, at + span);
    assert.match(block, expected);
    assert.doesNotMatch(block, /PROFILE\.kind\s*!==\s*'workbuddy'/);
  }
  assert.match(daemonSource, /await reloadWorkBuddyPage\(\{ waitForInjection: false, account: acct \}\)/);
  assert.match(daemonSource, /verifySwitchAccountInRenderer\(acct\)/);
});

// 源码树四个产品启动器并存：<fileBase>Launcher.exe 是同一份原生二进制的副本，
// scripts/profile-id.txt 恒为 workbuddy-cn。用户直接双击产品名 EXE 时，Go 启动器
// 必须先按自身文件名认领产品，且优先级是「显式 --profile > 文件名 > profile-id.txt」。
const ROOT = path.join(__dirname, '..', '..', '..');
const goSource = fs.readFileSync(path.join(ROOT, 'scripts', 'windows-native', 'main.go'), 'utf8');

function mappingBody() {
  const match = goSource.match(/func profileFromLauncherBaseName\(exeName string\) string \{([\s\S]*?)\n\}/);
  assert.ok(match, '缺少 profileFromLauncherBaseName 函数');
  return match[1];
}

// 把 Go switch 的 case 抽成 {exeName: profile常量} 映射，用真实源码而不是注释断言。
function parseLauncherCases(body) {
  const map = new Map();
  const re = /case\s+"([^"]+)":\s*\n\s*return\s+(profile\w+)/g;
  let m;
  while ((m = re.exec(body)) !== null) map.set(m[1].toLowerCase(), m[2]);
  return map;
}

test('四个产品启动器文件名都映射到各自 profile', () => {
  const body = mappingBody();
  const cases = parseLauncherCases(body);
  assert.ok(cases.size >= 4, `文件名映射条目不足：${cases.size}`);

  // profiles.js 是 fileBase 的唯一来源；Go 里的 profile 常量必须与产品 id 对齐。
  const constantFor = {
    'workbuddy-cn': 'profileCN',
    'workbuddy-ai': 'profileAI',
    'codebuddy-cn': 'profileCodeCN',
    'codebuddy-intl': 'profileCodeIntl',
  };
  for (const [id, product] of Object.entries(BUILD_PRODUCTS)) {
    const exeName = `${product.fileBase}Launcher.exe`.toLowerCase();
    const want = constantFor[id];
    assert.ok(want, `产品 ${id} 没有登记 Go profile 常量`);
    assert.equal(cases.get(exeName), want, `${exeName} 在 Go 启动器里未映射到 ${want}`);
  }
});

test('readProfile 优先级：显式 --profile > 文件名 > profile-id.txt', () => {
  const readMatch = goSource.match(/func readProfile\(appDir string\) string \{([\s\S]*?)\n\}/);
  assert.ok(readMatch, '缺少 readProfile 函数');
  assert.match(readMatch[1], /os\.Executable\(\)/, 'readProfile 必须从当前可执行文件取启动器名');
  assert.match(readMatch[1], /readProfileWithLauncher\(appDir, launcherName\)/, 'readProfile 必须调用可注入的优先级函数');

  const match = goSource.match(/func readProfileWithLauncher\(appDir, launcherName string\) string \{([\s\S]*?)\n\}/);
  assert.ok(match, '缺少 readProfileWithLauncher 函数');
  const body = match[1];

  const explicitAt = body.indexOf('argumentValue("--profile")');
  const nameAt = body.indexOf('profileFromLauncherBaseName');
  const fileAt = body.indexOf('profile-id.txt');

  assert.ok(explicitAt >= 0, '必须支持显式 --profile');
  assert.ok(nameAt >= 0, '必须按启动器文件名判定产品');
  assert.ok(fileAt >= 0, '必须保留 profile-id.txt 兜底');
  assert.ok(explicitAt < nameAt, '显式 --profile 必须优先于文件名判定');
  assert.ok(nameAt < fileAt, '文件名判定必须优先于 profile-id.txt');
});
