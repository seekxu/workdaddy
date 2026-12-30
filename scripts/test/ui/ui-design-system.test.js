'use strict';

// 设计系统守卫：注入层全部表面的字号必须落在同一套阶梯里，
// 面板、小窗、上下文明细共用同一组间距/圆角/控件高度令牌，并按视口自适应。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');
const daddyUiCss = read('scripts/daddy-ui.css');

function styleArraySource() {
  const start = injectSource.indexOf("css.id = 'wbs-style'");
  const end = injectSource.indexOf("].join('')", start);
  assert.ok(start > 0 && end > start, '注入样式数组必须存在');
  return injectSource.slice(start, end);
}

function collectFontSizes(css) {
  const sizes = new Set();
  const decl = /(\bfont(?:-size)?\s*:[^;{}'"\n]*?)(\d+(?:\.\d+)?)px/g;
  let match;
  while ((match = decl.exec(css))) sizes.add(Number(match[2]));
  return [...sizes].sort((a, b) => a - b);
}

test('注入层字号只允许落在统一阶梯：10 / 11 / 12 / 13 / 14 / 18 / 22', () => {
  const allowed = new Set([10, 11, 12, 13, 14, 18, 22]);
  const styleSizes = collectFontSizes(styleArraySource());
  const stray = styleSizes.filter((size) => !allowed.has(size));
  assert.deepEqual(stray, [], `注入样式出现阶梯外字号：${stray.join(', ')}`);

  const cssSizes = collectFontSizes(daddyUiCss);
  const strayCss = cssSizes.filter((size) => !allowed.has(size));
  assert.deepEqual(strayCss, [], `daddy-ui.css 出现阶梯外字号：${strayCss.join(', ')}`);
});

test('字号令牌与说明集中在同一处，面板正文回到 12px', () => {
  assert.match(injectSource,
    /--wbs-fs-2xs:10px;--wbs-fs-xs:11px;--wbs-fs-sm:12px;--wbs-fs-md:13px;--wbs-fs-lg:14px;--wbs-fs-xl:18px;--wbs-fs-display:22px/,
    '字号令牌七档齐全');
  assert.match(injectSource, /--wbs-sp-1:2px;--wbs-sp-2:4px;--wbs-sp-3:6px;--wbs-sp-4:8px;--wbs-sp-5:10px;--wbs-sp-6:12px;--wbs-sp-7:16px/,
    '间距令牌按 2px 基准');
  assert.match(injectSource, /--wbs-radius-xs:5px;--wbs-radius-sm:7px;--wbs-radius-md:9px;--wbs-radius-lg:12px;--wbs-radius-xl:16px/,
    '圆角令牌五档');
  assert.match(injectSource, /'\.wbs-root\{[^']*font-size:12px;line-height:1\.45/, '面板根字号 12px 与统一行高');
});

test('小窗与上下文明细使用同一套紧凑字号', () => {
  assert.match(injectSource, /\.wbs-session-usage-hero-label\{[^']*font-size:11px/, '上下文占用标签 11px');
  assert.match(injectSource, /\.wbs-session-usage-hero-pct-roll\{[^']*font-size:22px/, '主百分比统一 22px，宽窗不再单独放大');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-wide \.wbs-session-usage-hero-pct-roll\{font-size:22px\}/,
    '宽档主百分比与基础档同字号');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-hero-pct-roll\{font-size:18px/,
    '窄档主百分比收到 18px');
  assert.match(injectSource, /'\.wbs-session-usage-grid\{--wbs-grid-cell:clamp\(7px,calc\(\(100vw - 68px\) \/ 24\),10px\);/,
    '上下文明细格子默认 10px 并随视口宽度收窄');
  assert.match(injectSource, /'\.wbs-session-usage-grid\{[^']*font-size:11px;/, '网格窗口正文 11px');
  assert.match(injectSource, /\.wbs-session-usage-grid-title\{[^']*font-size:11px/, '上下文明细标题 11px');
  assert.match(injectSource, /\.wbs-session-usage-grid-pct\{font-size:12px/, '上下文明细百分比 12px');
  assert.match(injectSource, /\.wbs-session-usage-grid-row\{[^']*font-size:11px/, '网格下方明细行 11px');
  assert.match(injectSource, /\.wbs-session-usage-grid-foot\{[^']*font-size:11px/, '网格单行说明 11px');
  assert.match(injectSource, /\.wbs-session-usage-popover \.wbs-session-usage-grid-row\{grid-template-columns:8px minmax\(0,1fr\) 40px 32px;column-gap:4px;font-size:11px\}/,
    '小窗图例默认就收列宽，名称列不被 token 数值挤掉');
  assert.match(injectSource, /\.wbs-session-usage-popover\.is-narrow \.wbs-session-usage-grid-row\{grid-template-columns:8px minmax\(0,1fr\) 30px;column-gap:4px;font-size:11px\}/,
    '窄档小窗图例只留分类名与百分比');
});

test('面板随视口自适应：宽度取 min(720px, 100vw - 24px)，按容器宽度收间距与标签栏', () => {
  assert.match(injectSource, /\.wbs-panel\{[^']*width:min\(720px,calc\(100vw - 24px\)\);height:min\(650px,calc\(100vh - 110px\)\);container-type:inline-size;container-name:wbs-panel/,
    '面板宽度与高度都按视口收口并声明容器');
  assert.match(injectSource, /html\[data-wbs-language="en"\] \.wbs-panel\{width:min\(880px,calc\(100vw - 24px\)\)\}/,
    '英文面板加宽也按视口封顶');
  assert.match(injectSource, /@container wbs-panel \(max-width:640px\)\{[\s\S]{0,400}\.wbs-tab\{flex-basis:52px;min-width:52px;padding:6px 2px;gap:4px;font-size:11px\}/,
    '窄于 640px 先收内边距与标签字号');
  assert.match(injectSource, /@container wbs-panel \(max-width:480px\)\{[\s\S]{0,400}\.wbs-tab\{flex-basis:40px;min-width:40px;padding:5px 2px;font-size:10px;gap:0;border-radius:7px\}[\s\S]{0,120}\.wbs-tab-ico\{display:none\}/,
    '窄于 480px 再收标签宽度并隐藏图标，8 个页签仍一行排下');
  assert.match(injectSource, /@media \(max-height:640px\)\{\.wbs-head\{padding-top:8px;padding-bottom:6px\}/,
    '矮视口压缩头部与标签栏留白');
});

test('版本更新说明超过十行时在卡片内滚动，不把关于页整体拉长', () => {
  const rule = /\.wbs-update-notes\{([^}]*)\}/.exec(injectSource);
  assert.ok(rule, '版本更新说明样式必须存在');
  assert.match(rule[1], /max-height:192px/, '12px 字号与 1.6 行高下最多完整展示 10 行');
  assert.match(rule[1], /overflow-y:auto/, '超出部分在说明区域内滚动');
  assert.match(rule[1], /overscroll-behavior:contain/, '滚到底后不带动关于页一起滚');
  assert.match(rule[1], /scrollbar-width:thin/, '滚动条与面板其余区域一致收细');
  assert.doesNotMatch(rule[1], /overflow:visible/, '不能再整段平铺');
});

test('悬浮提示与电脑页正文使用面板统一的 12px 标准字号', () => {
  assert.match(injectSource, /\.wbs-telemetry-tooltip\.wbs-sleep-hint\{[^']*max-width:min\(255px,calc\(100vw - 16px\)\);font-size:12px;line-height:1\.5/,
    '电脑页悬浮提示字号 12px 与面板正文一致');
  assert.match(injectSource, /\.wbs-fork-tooltip-description\{[^']*font-size:12px;line-height:1\.5/,
    '复用既有悬浮说明 12px 标准');
  for (const [selector, label] of [
    ['.wbs-pc-box-title', '电脑页卡片标题'],
    ['.wbs-display-name', '允许显示器睡眠文字'],
    ['.wbs-storage-row-name', '存储清理项名称'],
    ['.wbs-storage-row-size', '存储清理项体积'],
  ]) {
    assert.match(injectSource, new RegExp(selector.replace('.', '\\.') + '\\{[^\']*font-size:12px'), `${label}与面板正文一致为 12px`);
  }
});

test('面板与卡片共用同一套间距和圆角节奏', () => {
  assert.match(injectSource, /\.wbs-head\{[^']*padding:12px 16px 10px/, '头部留白 12/16/10');
  assert.match(injectSource, /\.wbs-tabs\{[^']*gap:4px;padding:8px 12px 0/, '标签栏间距 4px、内边距 8/12');
  assert.match(injectSource, /\.wbs-tab\{[^']*gap:5px;padding:7px 4px;border:none;border-radius:8px/, '页签圆角 8px');
  assert.match(injectSource, /\.wbs-body\{[^']*padding:8px 8px 6px/, '内容区留白 8px');
  assert.match(injectSource, /\.wbs-pcard\{[^']*border-radius:12px;padding:10px 12px;margin-bottom:8px/, '卡片圆角 12px、留白 10/12');
  assert.match(injectSource, /\.wbs-title\{[^']*font-size:14px/, '面板标题 14px');
});
