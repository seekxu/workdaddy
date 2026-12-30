'use strict';

// 四个产品统一为独立应用窗口后 主题色完全由所选主题的令牌决定。
// 历史上 CodeDaddy 面板注入在 IDE 宿主里跟随宿主深浅色 曾按 profile 写死一套深色令牌；
// 这段覆盖留在页面样式里会让 CodeDaddy 无论选哪套主题都停在固定黑 与 WorkDaddy 不一致。
// 本测试锁定：注入样式里不得再出现按 CodeDaddy profile 覆盖主题变量的规则，
// 独立页面只把当前主题色写到 :root 由面板继承。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { renderStandaloneApp } = require('../../standalone-app.js');

const ROOT = path.resolve(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8');

function extractedCssBlock() {
  const start = injectSource.indexOf('css.textContent = [');
  const end = injectSource.indexOf("].join('');", start);
  assert.ok(start > 0 && end > start, 'inject.js 里应存在 css.textContent 样式数组');
  return injectSource.slice(start, end);
}

test('注入样式不再按 CodeDaddy profile 覆盖主题变量', () => {
  const block = extractedCssBlock();
  const rules = block.split('\n').filter((line) => /^\s*'/.test(line));
  assert.ok(rules.length > 100, '应能解析到注入样式规则');
  const offending = rules.filter((rule) => /data-wbs-profile\^?="?codebuddy-/.test(rule));
  assert.deepEqual(offending.map((r) => r.trim().slice(0, 120)), [],
    'CodeDaddy 不能有专属的固定配色规则 否则所选主题不会生效');
});

test('面板根节点不写死浅色令牌 主题令牌只从 :root 继承', () => {
  const block = extractedCssBlock();
  const rules = block.split('\n').filter((line) => /^\s*'/.test(line));
  // 唯一允许写死 --wb-bg-primary 的是显式浅色外观回退 且必须限定在 light 选择器上
  const fixedPrimary = rules.filter((rule) => rule.includes('--wb-bg-primary:'));
  for (const rule of fixedPrimary) {
    assert.ok(rule.trim().startsWith("'.wbs-root.wbs-panel-light,[data-wbs-appearance=\"light\"]{"),
      '普通面板规则不得写死主背景色: ' + rule.trim().slice(0, 100));
  }
});

test('CodeDaddy 独立页面按所选主题把色板写到根节点', () => {
  const theme = {
    id: 'claude-dark', resolved: 'claude-dark', dark: true,
    colors: { '--wb-bg-primary': '#17110e', '--wb-bg-secondary': '#1f1713', '--wb-color-text-primary': '#f5ebe3' },
  };
  const html = renderStandaloneApp({
    script: 'window.__panelMarker = 1;',
    appName: 'CodeDaddy CN',
    version: '5.2.0.22',
    profileName: 'WorkBuddy Code CN',
    theme,
  });
  assert.ok(html.includes('"resolved":"claude-dark"'));
  assert.ok(html.includes('--wb-bg-primary":"#17110e"'));
  assert.ok(html.includes('--wb-color-text-primary":"#f5ebe3"'));
  // 深色主题下根节点标记同时与面板样式里的深色规则对齐
  assert.ok(html.includes("html.setAttribute('data-theme'"));
  assert.ok(html.includes("css += k + ':' + t.colors[k] + ';'"));
  // 仅写 :root 一处 不再给 CodeDaddy 单独塞一份固定深色变量
  assert.ok(!html.includes('data-wbs-profile="codebuddy-cn"'));
  const styleWrites = html.split('\n').filter((line) => line.includes("style.textContent = ':root{'"));
  assert.equal(styleWrites.length, 1);
});
