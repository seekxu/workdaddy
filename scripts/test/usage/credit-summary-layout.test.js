'use strict';

// 积分到期分布浮层：行内列顺序、无底部汇总与紧凑样式。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function slice(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  assert.notEqual(start, -1, `找不到 ${startMarker}`);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${endMarker}`);
  return injectSource.slice(start, end);
}

const RENDER_SOURCE = slice(
  '        popup.innerHTML = \'<div class="wbs-credit-summary-head">',
  '        popup.hidden = false;'
);

function renderSummary(overrides) {
  const sandbox = {
    Date, Math, Number, String, Object, Array,
    popup: { innerHTML: '' },
    summary: {
      rows: [
        { days: 5, credits: 15, segments: [{ remaining: 15, expiresAt: Date.now() + 5 * 86400000 }] },
        { days: 24, credits: 794.21, segments: [{ remaining: 500, expiresAt: Date.now() + 24 * 86400000 }, { remaining: 294.21, expiresAt: Date.now() + 23 * 86400000 }] },
      ],
      accountCount: 2,
      unavailable: 0,
      unlimited: 0,
    },
    creditOpacity: () => 0.6,
    creditSummaryTip: () => '额度提示',
    esc: (value) => String(value),
    fmtCredits: (value) => Number(value).toFixed(2),
    CREDIT_ICON: '<svg class="credit-icon" data-credit-icon></svg>',
  };
  if (overrides) Object.assign(sandbox.summary, overrides);
  vm.createContext(sandbox);
  vm.runInContext('(function () {' + RENDER_SOURCE + '})()', sandbox);
  return sandbox.popup.innerHTML;
}

test('每行按 天数→积分图标→积分→明细条 渲染，无底部汇总与头部提示小字', () => {
  const html = renderSummary();
  const rows = html.split('<div class="wbs-credit-summary-row">').slice(1);
  assert.equal(rows.length, 2);
  rows.forEach((row) => {
    const [daysAt, iconAt, creditsAt, barAt] = [
      row.indexOf('<span>'), row.indexOf('wbs-credit-summary-icon'), row.indexOf('<b>'), row.indexOf('wbs-credit-summary-track'),
    ];
    assert.ok(daysAt !== -1 && daysAt < iconAt && iconAt < creditsAt && creditsAt < barAt, '行内顺序错误: ' + row);
    assert.match(row.slice(iconAt, creditsAt), /data-credit-icon/);
    assert.match(row.slice(iconAt, creditsAt), /aria-hidden="true"/);
  });
  const head = html.slice(0, html.indexOf('</div>'));
  assert.ok(head.includes('积分到期分布'));
  assert.ok(!head.includes('剩余天数') && !head.includes('积分</span>'));
  assert.ok(!html.includes('个账号') && !html.includes('wbs-credit-summary-foot'));
  const withNotes = renderSummary({ unavailable: 1, unlimited: 2 });
  assert.ok(!withNotes.includes('未获取余额') && !withNotes.includes('个不限量') && !withNotes.includes('wbs-credit-summary-foot'));
  assert.ok(!injectSource.includes('wbs-credit-summary-foot'));
});

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  return injectSource.slice(start + needle.length, injectSource.indexOf('}', start));
}

test('CSS 四列紧凑排列并保留行间描边', () => {
  const rowRule = cssRule('.wbs-credit-summary-row');
  assert.match(rowRule, /grid-template-columns:46px 14px 56px minmax\(30px,1fr\)/);
  assert.match(rowRule, /gap:6px/);
  assert.doesNotMatch(rowRule, /border-top/);
  assert.match(cssRule('.wbs-credit-summary-row>b'), /text-align:left/);
  assert.match(cssRule('.wbs-credit-summary-row+.wbs-credit-summary-row'), /border-top:1px solid var\(--wb-border-subtle\)/);
});

test('滚动条复用浮层通用配色常驻显色，不再依赖临时显色', () => {
  const thumb = 'var\\(--wb-scrollbar-thumb,var\\(--vscode-scrollbarSlider-background,rgba\\(128,128,128,\\.45\\)\\)\\)';
  assert.match(cssRule('.wbs-credit-summary-popover'), new RegExp('scrollbar-color:' + thumb + ' transparent'));
  assert.match(cssRule('.wbs-credit-summary-chart'), new RegExp('scrollbar-color:' + thumb + ' transparent'));
  const start = injectSource.indexOf("':is(.wbs-credit-summary-popover,.wbs-credit-summary-chart)::-webkit-scrollbar{");
  assert.ok(start > 0, '找不到积分明细 webkit 滚动条规则');
  const rule = injectSource.slice(start, injectSource.indexOf("',", start));
  assert.match(rule, new RegExp('::-webkit-scrollbar-thumb\\{background:' + thumb + '!important;border-radius:3px\\}'));
  assert.doesNotMatch(rule, /\.is-scrolling|--wb-icon-secondary/);
});
