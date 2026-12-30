'use strict';

// 设置面板跨产品一致性：低负载卡四产品都渲染，图标卡只看 programIcon，壁纸与接管主题按能力分叉。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function buildThemePaneSource() {
  const start = injectSource.indexOf('function buildThemePane()');
  const end = injectSource.indexOf('function buildPcPane()', start);
  assert.ok(start > 0 && end > start, '找不到 buildThemePane');
  return injectSource.slice(start, end);
}

const WORKBUDDY_CAPS = { appName: 'WorkDaddy', programIcon: true, glassRobot: true };
const CODEDADDY_CAPS = { appName: 'CodeDaddy', programIcon: true, glassRobot: false };

function renderThemePane(caps, standalone) {
  const sandbox = {
    CAPS: caps, WDD_STANDALONE: !!standalone, WBS_BRAND: caps.appName || 'WorkDaddy',
    themePane: { dataset: {}, innerHTML: '', querySelectorAll: () => [] },
    wireThemePane() {}, applyAvatar() {}, esc: (value) => String(value), escAttr: (value) => String(value),
    toast() {}, root: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(
    buildThemePaneSource() + '\nbuildThemePane();',
    sandbox,
    { filename: 'buildThemePane.extracted.js' }
  );
  return sandbox.themePane.innerHTML;
}

test('低负载卡片两产品都渲染，主题与壁纸卡片四产品一致', () => {
  for (const [label, caps] of [['WorkDaddy', WORKBUDDY_CAPS], ['CodeDaddy', CODEDADDY_CAPS]]) {
    const html = renderThemePane(caps);
    assert.match(html, /class="wbs-pcard wbs-lite-card"/, `${label} 缺少低负载卡片`);
    assert.match(html, /id="wbs-lite-mode"/, `${label} 缺少低负载开关`);
    assert.match(html, /id="wbs-lite-help"/, `${label} 缺少低负载说明`);
    assert.doesNotMatch(html, /多会话并行或内存紧张时开启/, `${label} 不应出现旧提示小字`);
    for (const pattern of [/wbs-avatar-card/, /id="wbs-theme-takeover"/, /id="wbs-wallpaper-card"/, /wbs-fab-settings/, /id="wbs-theme-palette-seg"/]) {
      assert.match(html, pattern, `${label} 缺少 ${pattern}`);
    }
    assert.doesNotMatch(html, /id="wbs-native-theme-card"/, `${label} 不再提供宿主原生主题卡`);
  }
});

test('图标卡只看 programIcon，毛玻璃只看 glassRobot', () => {
  assert.match(renderThemePane({ ...CODEDADDY_CAPS, programIcon: true }), /wbs-avatar-card/);
  const noIcon = renderThemePane({ ...WORKBUDDY_CAPS, programIcon: false });
  assert.doesNotMatch(noIcon, /wbs-avatar-card/);
  assert.match(noIcon, /value="glass"/, '毛玻璃选项只看 glassRobot');
  const noGlass = renderThemePane({ ...WORKBUDDY_CAPS, programIcon: true, glassRobot: false });
  assert.doesNotMatch(noGlass, /value="glass"/);
  assert.match(noGlass, /wbs-avatar-card/);
});

test('用矩阵里的真实能力渲染，四产品都有图标卡与两行主题外观', () => {
  const { PROFILES } = require('../../profiles.js');
  for (const id of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const caps = PROFILES[id].capabilities;
    const html = renderThemePane({ ...caps, appName: PROFILES[id].appName });
    assert.match(html, /wbs-avatar-card/, `${id} 必须有图标卡`);
    assert.equal(/value="glass"/.test(html), caps.glassRobot, `${id} 毛玻璃`);
    assert.match(html, /id="wbs-theme-takeover"/, `${id} 支持主题接管`);
    assert.match(html, /id="wbs-wallpaper-card"/, `${id} 支持壁纸`);
    assert.match(html, /id="wbs-theme-palette-seg"/, `${id} 使用两行主题外观`);
  }
});

test('主题外观分深浅与配色两行，配色含经典与六套并按浅色深色切换', () => {
  const wb = renderThemePane(WORKBUDDY_CAPS);
  assert.match(wb, /class="wbs-theme-groups" id="wbs-theme-seg"/);
  assert.ok(wb.indexOf('wbs-theme-modes') < wb.indexOf('wbs-theme-palettes'), '先选深浅再选配色');
  const modeRow = wb.slice(wb.indexOf('wbs-theme-modes'), wb.indexOf('wbs-theme-palettes'));
  const paletteRow = wb.slice(wb.indexOf('wbs-theme-palettes'));
  const values = (html, name) => [...html.matchAll(new RegExp(`name="${name}" value="([a-z-]+)"`, 'g'))].map((match) => match[1]);
  assert.deepEqual(values(modeRow, 'wbs-theme'), ['system', 'light', 'dark', 'nebula']);
  assert.deepEqual(values(paletteRow, 'wbs-theme-style'), ['classic', 'codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax']);
  for (const label of ['经典', '翡翠绿', '紫色', '暖陶', '鲸蓝', '银灰', '绯橙']) {
    assert.ok(wb.includes(`<span>${label}</span>`), `缺少配色 ${label}`);
  }
  assert.match(wb, /id="wbs-theme-palette-seg"/, '配色行独立分组');
  assert.doesNotMatch(wb, /ChatGPT|Gemini|Claude|DeepSeek|Kimi|MiniMax|深海蓝/, '选项不再带模型名与旧深海蓝');
  assert.doesNotMatch(wb, /value="eye-care"|value="cyber-purple"/);
  const standalone = renderThemePane(WORKBUDDY_CAPS, true);
  assert.doesNotMatch(standalone, /name="wbs-theme" value="system"/, '独立应用没有跟随系统');
  assert.match(standalone, /name="wbs-theme-style" value="classic"/);
  assert.match(standalone, /name="wbs-theme-style" value="deepseek"/);
  const cd = renderThemePane(CODEDADDY_CAPS);
  assert.match(cd, /name="wbs-theme-style" value="classic"/);
  assert.match(cd, /name="wbs-theme-style" value="deepseek"/);
  assert.match(cd, /name="wbs-theme" value="nebula"/);
  for (const id of ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax']) {
    assert.doesNotMatch(cd, new RegExp(`name="wbs-theme" value="${id}"`), `主题模式行不应把 ${id} 当深浅模式`);
  }
});

test('四个产品共用同一套 Tab，懒加载 pane 成对登记', () => {
  const first = injectSource.indexOf('data-tab="account"');
  const last = injectSource.indexOf('data-tab="about"');
  assert.ok(first > 0 && last > first, '找不到 Tab 定义');
  assert.doesNotMatch(injectSource.slice(first, last), /CAPS\.nativeComposer|codeBuddyTheme/);
  const panes = {
    theme: 'themePane',
    sessions: 'sessionsPane',
    automations: 'automationPane',
    pc: 'pcPane',
    about: 'aboutPane',
  };
  for (const [name, pane] of Object.entries(panes)) {
    const builder = 'build' + pane[0].toUpperCase() + pane.slice(1);
    assert.match(injectSource, new RegExp(`data-tab="${name}"`), `缺少 ${name} Tab`);
    assert.match(injectSource, new RegExp(`${name}: ${pane},`), `${name} 未登记 pane`);
    assert.match(injectSource, new RegExp(`${name}: ${builder},`), `${name} 未登记构建函数`);
  }
});

test('低负载开关接线与持久化不依赖主题接管', () => {
  assert.match(injectSource, /var liteSwitch = themePane\.querySelector\('#wbs-lite-mode'\);/);
  assert.match(injectSource, /liteSwitch\.addEventListener\('change', function \(\) \{ setLiteMode\(this\.checked\); \}\);/);
  assert.match(injectSource, /localStorage\.setItem\(WBS_LITE_MODE_KEY/);
  assert.match(injectSource, /window\.__wbsLiteStorageHandler = function \(event\) \{/);
  assert.match(injectSource, /window\.addEventListener\('storage', window\.__wbsLiteStorageHandler\)/);
  assert.match(injectSource, /html\[data-wbs-lite="1"\]/);
});
