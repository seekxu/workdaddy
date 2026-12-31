'use strict';
// 四产品面板关键单元能力矩阵守卫。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { PROFILES, CAPABILITY_MATRIX } = require('../../profiles.js');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const PRODUCTS = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const WORKBUDDY = ['workbuddy-cn', 'workbuddy-ai'];
const CODEDADDY = ['codebuddy-cn', 'codebuddy-intl'];

function extractRegion(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `找不到区域: ${startMarker} -> ${endMarker}`);
  return injectSource.slice(start, end);
}
const THEME_SOURCE = extractRegion('function buildThemePane()', 'function buildPcPane()');
const PC_SOURCE = extractRegion('function buildPcPane()', 'function wirePcPane()');
const ABOUT_SOURCE = extractRegion('function buildAboutPane()', 'function wireStorageUsage()');

function capsFor(id, overrides) {
  const profile = PROFILES[id];
  assert.ok(profile, `未知产品 ${id}`);
  return { ...profile.capabilities, appName: profile.appName, ...(overrides || {}) };
}
function renderThemePane(caps) {
  const sandbox = { CAPS: caps, WDD_STANDALONE: false, WBS_BRAND: caps.appName || 'WorkDaddy', WBS_PROFILE_IS_AI: false, themePane: { dataset: {}, innerHTML: '' }, wireThemePane() {}, applyAvatar() {}, esc: String, escAttr: String, toast() {}, root: {} };
  vm.createContext(sandbox);
  vm.runInContext(THEME_SOURCE + '\nbuildThemePane();', sandbox);
  return sandbox.themePane.innerHTML;
}
function renderPcPane(caps, platform) {
  const sandbox = { CAPS: caps, WDD_STANDALONE: false, WBS_PLATFORM: platform || 'win32', WBS_LANGUAGE: 'zh', pcPane: { dataset: {}, innerHTML: '' }, wirePcPane() {}, esc: String, escAttr: String, root: {} };
  vm.createContext(sandbox);
  vm.runInContext(PC_SOURCE + '\nbuildPcPane();', sandbox);
  return sandbox.pcPane.innerHTML;
}
function renderAboutPane(caps, platform) {
  const sandbox = { CAPS: caps, WDD_STANDALONE: false, WBS_BRAND: caps.appName || 'WorkDaddy', WBS_PLATFORM: platform || 'win32', WBS_VERSION: '1.2.34', WBS_LANGUAGE: 'zh', hiddenToolsUnlocked: false,
    aboutPane: { dataset: {}, innerHTML: '', querySelector: () => null }, esc: String, escAttr: String, api: () => Promise.resolve({ ok: false }), setLanguage() {}, toast() {}, root: {}, resumePendingUpdateCheck() {}, wireClientLaunchSettings() {}, wireStorageUsage() {}, wireUsageAnalyticsSetting() {}, checkForUpdate() {} };
  vm.createContext(sandbox);
  vm.runInContext(ABOUT_SOURCE + '\nbuildAboutPane();', sandbox);
  return sandbox.aboutPane.innerHTML;
}

function hasSelector(html, selector) {
  if (selector.startsWith('#')) return html.includes(`id="${selector.slice(1)}"`);
  if (selector.startsWith('.')) return new RegExp(`class="(?:[^"]*\\s)?${selector.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|")`).test(html);
  const tag = /^([a-z]+)/.exec(selector)[1];
  const attrs = [...selector.matchAll(/\[([a-zA-Z-]+)=([^\]]+)\]/g)];
  return (html.match(new RegExp(`<${tag}\\b[^>]*>`, 'g')) || []).some((element) => attrs.every((match) => element.includes(`${match[1]}="${match[2]}"`)));
}

const EXPECTATIONS = [
  ['theme', '.wbs-avatar-card', PRODUCTS, 'programIcon'], ['theme', '#wbs-avatar-edit', PRODUCTS, 'programIcon'], ['theme', '#wbs-avatar-upload', PRODUCTS, 'programIcon'],
  ['theme', '.wbs-fab-settings', PRODUCTS], ['theme', 'input[name=wbs-robot-style][value=black]', PRODUCTS],
  ['theme', 'input[name=wbs-robot-style][value=glass]', WORKBUDDY, 'glassRobot'],
  ['theme', '#wbs-theme-takeover', PRODUCTS], ['theme', '#wbs-theme-appearance-options', PRODUCTS],
  ['theme', '#wbs-native-theme-card', []],
  ['theme', '#wbs-wallpaper-card', PRODUCTS], ['theme', '#wbs-text-shadow-card', PRODUCTS],
  ['theme', '.wbs-lite-card', PRODUCTS], ['theme', '#wbs-lite-mode', PRODUCTS], ['theme', '.wbs-usage-card', PRODUCTS],
  ['pc', '#wbs-storage-card', PRODUCTS], ['pc', '#wbs-storage-refresh', PRODUCTS], ['pc', '#wbs-storage-total', PRODUCTS], ['pc', '#wbs-storage-breakdown', PRODUCTS], ['pc', '#wbs-storage-bar', PRODUCTS],
  ['pc', '#wbs-storage-cleanrows', PRODUCTS], ['pc', '#wbs-storage-row-temp', PRODUCTS], ['pc', '#wbs-storage-row-logs', PRODUCTS], ['pc', '#wbs-storage-row-backups', PRODUCTS], ['pc', '#wbs-storage-client-data', PRODUCTS], ['pc', '#wbs-storage-goto-sessions', PRODUCTS],
  ['about', '#wbs-software-rendering', ['workbuddy-ai'], 'softwareRendering', 'win32'], ['about', '.wbs-rendering-card', ['workbuddy-ai'], 'softwareRendering', 'win32'],
  ['about', '#wbs-background-throttling', PRODUCTS, null, 'win32'], ['about', '#wbs-update-check-card', PRODUCTS, null, 'win32'], ['about', '.wbs-language-card', PRODUCTS, null, 'win32'],
  ['about', '#wbs-software-rendering', [], null, 'darwin'], ['about', '#wbs-background-throttling', [], null, 'darwin'], ['about', '#wbs-storage-card', [], null, 'win32'],
];

const PANES = { theme: renderThemePane, pc: renderPcPane, about: renderAboutPane };
function renderPane(pane, productId, platform) {
  const render = PANES[pane];
  assert.ok(render, `未登记 pane: ${pane}`);
  return pane === 'theme' ? render(capsFor(productId)) : render(capsFor(productId), platform);
}

test('外框页签集合与顺序四产品一致，且不按能力增删', () => {
  const start = injectSource.indexOf('root.innerHTML = [');
  const arrayStart = injectSource.indexOf('[', start);
  const arrayEnd = injectSource.indexOf("].join('');", arrayStart);
  assert.ok(start > 0 && arrayEnd > arrayStart);
  const shellHtml = vm.runInNewContext(injectSource.slice(arrayStart, arrayEnd + 1) + ".join('')", { AUTO_TAB_SVG: '<svg data-icon="automation"></svg>', WBS_BRAND: 'WorkDaddy', WBS_PANEL_TITLE: 'WorkDaddy' });
  const tabOrder = [...shellHtml.matchAll(/data-tab="([a-z]+)"/g)].map((match) => match[1]);
  const paneOrder = [...shellHtml.matchAll(/data-pane="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(tabOrder, ['account', 'theme', 'sessions', 'automations', 'pc', 'about']);
  assert.deepEqual(paneOrder, tabOrder);
  const removalSource = extractRegion('if (!CAPS.theme) {', 'var MESSAGE_NAV_ENABLED_KEY =');
  for (const productId of PRODUCTS) {
    const tabs = tabOrder.slice(); const panes = paneOrder.slice();
    const query = (attribute, list) => (selector) => {
      const match = new RegExp(`^\\[data-${attribute}="([a-z]+)"\\]$`).exec(selector);
      const name = match && match[1];
      return name && list.includes(name) ? { remove() { list.splice(list.indexOf(name), 1); }, classList: { add() {} } } : null;
    };
    const rootStub = { querySelector(selector) { return query('tab', tabs)(selector) || query('pane', panes)(selector); } };
    vm.runInNewContext(removalSource, { CAPS: capsFor(productId), WDD_STANDALONE: false, root: rootStub });
    assert.deepEqual(tabs, tabOrder, `${productId} 的页签不能被能力项删掉`);
    assert.deepEqual(panes, paneOrder, `${productId} 的 pane 不能被能力项删掉`);
  }
});

test('期望表引用的能力键都登记在 CAPABILITY_MATRIX', () => {
  const declared = new Set([...Object.keys(CAPABILITY_MATRIX.shared || {}), ...Object.keys(CAPABILITY_MATRIX.differences || {})]);
  for (const row of EXPECTATIONS) if (row[3]) assert.ok(declared.has(row[3]), `未登记能力项 ${row[3]}`);
  assert.ok(EXPECTATIONS.length >= 24);
});

test('真实能力取值渲染：每张卡/入口只出现在期望的产品上', () => {
  const cache = new Map();
  const render = (pane, productId, platform = 'win32') => {
    const key = `${pane}:${productId}:${platform}`;
    if (!cache.has(key)) cache.set(key, renderPane(pane, productId, platform));
    return cache.get(key);
  };
  const mismatches = [];
  for (const [pane, selector, expected, , platform] of EXPECTATIONS) {
    const at = platform || 'win32';
    for (const productId of PRODUCTS) {
      const present = hasSelector(render(pane, productId, at), selector);
      if (present !== expected.includes(productId)) mismatches.push(`${pane}@${at} ${selector} ${productId} 实际${present ? '出现' : '缺席'}`);
    }
  }
  assert.deepEqual(mismatches, [], mismatches.join('\n'));
});

test('图标卡由 programIcon 独立驱动，与毛玻璃选项互不连坐', () => {
  for (const productId of PRODUCTS) {
    const off = renderThemePane(capsFor(productId, { programIcon: false }));
    assert.equal(hasSelector(off, '.wbs-avatar-card'), false, `${productId}: 图标卡消失`);
    assert.equal(hasSelector(off, '#wbs-avatar-upload'), false);
    assert.equal(hasSelector(off, '#wbs-avatar-edit'), false);
    assert.equal(hasSelector(off, '.wbs-fab-settings'), true);
    assert.equal(hasSelector(off, '.wbs-lite-card'), true);
    assert.equal(hasSelector(off, '.wbs-usage-card'), true);
    assert.equal(hasSelector(off, 'input[name=wbs-robot-style][value=glass]'), PROFILES[productId].capabilities.glassRobot !== false);
    const on = renderThemePane(capsFor(productId, { programIcon: true, glassRobot: false }));
    assert.equal(hasSelector(on, '.wbs-avatar-card'), true);
    assert.equal(hasSelector(on, '#wbs-avatar-upload'), true);
    assert.equal(hasSelector(on, 'input[name=wbs-robot-style][value=glass]'), false);
    assert.equal(hasSelector(on, 'input[name=wbs-robot-style][value=white]'), true);
  }
  assert.equal(CAPABILITY_MATRIX.differences.programIcon, undefined);
  assert.equal(CAPABILITY_MATRIX.shared.programIcon, true);
  assert.equal(CAPABILITY_MATRIX.differences.avatarLibrary, undefined);
});

test('电脑页分为电脑睡眠与存储占用两框，睡眠三模式与存储清理行齐全', () => {
  for (const productId of PRODUCTS) {
    const html = renderPcPane(capsFor(productId), 'win32');
    assert.equal((html.match(/class="wbs-pc-box-head"/g) || []).length, 2);
    assert.ok(html.indexOf('wbs-pc-sleep-box') < html.indexOf('wbs-storage-card'));
    assert.match(html, /wbs-pc-box-title">电脑睡眠<\/span>/);
    assert.match(html, /wbs-pc-box-title">存储占用<\/span>/);
    for (const value of ['allow', 'keep', 'until-done']) assert.ok(html.includes(`value="${value}"`), `${productId}: 缺少 ${value}`);
    assert.ok(html.indexOf('value="keep"') < html.indexOf('value="until-done"') && html.indexOf('value="until-done"') < html.indexOf('id="wbs-storage-card"'));
    for (const id of ['wbs-sleep-modes', 'wbs-display-sleep-row', 'wbs-sleep-status', 'wbs-storage-card', 'wbs-storage-total', 'wbs-storage-split', 'wbs-storage-disk', 'wbs-storage-breakdown', 'wbs-storage-bar', 'wbs-storage-cleanrows',
      'wbs-storage-row-temp', 'wbs-storage-row-logs', 'wbs-storage-row-backups', 'wbs-storage-row-temp-clean', 'wbs-storage-row-logs-clean', 'wbs-storage-row-backups-clean', 'wbs-storage-client-data', 'wbs-storage-client-status', 'wbs-storage-goto-sessions']) {
      assert.ok(hasSelector(html, '#' + id), `${productId}: 缺少 ${id}`);
    }
    assert.equal(html.includes('立即休眠'), false);
    assert.equal(html.includes('所有会话结束允许休眠'), false);
    assert.ok(html.includes('会话结束后自动睡眠'));
    assert.ok(html.includes('相关数据占用') && html.includes('统计临时文件 运行日志 备份与官方客户端数据 不含程序安装目录'));
    assert.ok(html.includes('备份与模型') && html.includes('去会话页') && !html.includes('当前程序占用'));
    for (const oldCopy of ['电脑休眠', '内存资源', '占用清理', 'wbs-storage-manage', 'wbs-storage-disk-pct', 'wbs-storage-logs"', 'wbs-storage-backups"']) {
      assert.equal(html.includes(oldCopy), false, `${productId}: 残留 ${oldCopy}`);
    }
  }
});

test('睡眠选项说明挂在 data-sleep-hint 上且不常驻显示，持续禁止休眠按平台说明', () => {
  for (const productId of PRODUCTS) {
    for (const platform of ['win32', 'darwin', 'linux']) {
      const html = renderPcPane(capsFor(productId), platform);
      assert.ok(!html.includes('wbs-sleep-mode-hint') && !html.includes('wbs-ask-hint'));
      const sleepCard = html.slice(html.indexOf('wbs-pc-sleep-box'), html.indexOf('wbs-storage-card'));
      assert.ok(!/\stitle=/.test(sleepCard));
      assert.match(html, /data-sleep-hint="不干预 由系统电源设置决定"><input type="radio" name="wbs-sleep-mode" value="allow">/);
      const keepCopy = platform === 'darwin' ? '保持唤醒 防黑屏锁屏' : '保持唤醒 锁屏由系统策略决定';
      assert.ok(html.includes(`data-sleep-hint="${keepCopy}"`), `${productId}/${platform}: 持续禁止休眠说明`);
      assert.ok(html.includes('data-sleep-hint="任一会话运行中保持唤醒 全部结束后且距最后一次操作满 5 分钟 自动睡眠并熄屏"'));
      assert.ok(html.includes('data-sleep-hint="禁止睡眠时 是否允许显示器单独黑屏 开启后仅阻止系统睡眠 显示器可黑屏省电"'));
      const storageCard = html.slice(html.indexOf('wbs-storage-card'));
      assert.ok(!storageCard.includes('data-sleep-hint') && !storageCard.includes('wbs-storage-info'));
    }
  }
});

test('立即休眠已下线，会话结束后自动睡眠不依赖运行中会话，轮询只同步 daemon 状态', () => {
  assert.equal(injectSource.includes('立即休眠'), false);
  assert.equal(injectSource.includes('/api/sleep-now'), false);
  assert.equal(injectSource.includes('当前没有进行中的会话'), false);
  const start = injectSource.indexOf('function startUntilDoneCheck()');
  const end = injectSource.indexOf('function stopUntilDoneCheck()', start);
  assert.ok(start > 0 && end > start);
  const body = injectSource.slice(start, end);
  assert.equal(/method:\s*'POST'/.test(body), false);
  assert.ok(body.includes("api('/api/sleep-mode')") && body.includes('已自动睡眠 当前为允许电脑睡眠') && body.includes('本次未主动睡眠'));
  const wireStart = injectSource.indexOf('function wireStorageUsage() {');
  const wireEnd = injectSource.indexOf('function wireClientLaunchSettings() {', wireStart);
  const wire = injectSource.slice(wireStart, wireEnd);
  assert.ok(wire.includes('openStorageConfirm(row.kind, r.clean)') && wire.includes('function openStorageConfirm(kind, button)'));
  for (const copy of ['仅清理 7 天未修改的临时项目 保留近期文件和更新缓存', '清空当前日志并清理旧轮转日志和过期更新日志', '保留待恢复的备份和最近一份同步备份 其余已结束或超过 30 天的旧备份会被清理']) assert.ok(wire.includes(copy));
  assert.equal((wire.match(/function openStorageConfirm/g) || []).length, 1);
});
