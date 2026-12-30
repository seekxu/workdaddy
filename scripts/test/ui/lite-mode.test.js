'use strict';

// 低负载模式：默认关闭、手动开关、降级都挂在 html[data-wbs-lite] 上，轮询降频。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', '..', name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('inject.js');

function liteRules() {
  const rules = [];
  let index = 0;
  while ((index = injectSource.indexOf('html[data-wbs-lite="1"]', index)) !== -1) {
    const end = injectSource.indexOf("',", index);
    assert.notEqual(end, -1, '低负载规则必须作为样式数组的独立元素');
    rules.push(injectSource.slice(index, end));
    index = end;
  }
  return rules;
}

function loadPollGap() {
  const start = injectSource.indexOf('var WBS_LITE_MODE_KEY = ');
  const end = injectSource.indexOf('\nif (typeof window !==', start);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.set = (v) => { wbsLiteMode = v; }; this.gap = wbsLitePollGap; this.active = wbsLiteModeActive;', sandbox);
  return sandbox;
}

test('低负载默认关闭，只能手动开启，轮询间隔按三倍放大', () => {
  const api = loadPollGap();
  assert.equal(api.active(), false);
  assert.equal(api.gap(5000), 5000);
  api.set(true);
  assert.equal(api.active(), true);
  assert.equal(api.gap(5000), 15000);
  api.set(false);
  assert.equal(api.gap(5000), 5000);
  for (const re of [/deviceMemory|hardwareConcurrency/, /默认关闭，随时可关/, /多会话并行或内存紧张时开启/]) assert.doesNotMatch(injectSource, re);
  for (const re of [/var wbsLiteMode = false;/, /localStorage\.getItem\(WBS_LITE_MODE_KEY\) === '1'/, /id="wbs-lite-mode"[^>]*aria-describedby="wbs-lite-help"/, /setLiteMode\(this\.checked\)/, /for="wbs-lite-mode">低负载模式<\/label>/, /id="wbs-lite-help">关闭毛玻璃 动画与后台轮询降频<\/div>/]) assert.match(injectSource, re);
});

test('开关只切 html 属性，毛玻璃与动画降级都挂在属性选择器下', () => {
  const rules = liteRules();
  assert.ok(rules.length >= 5);
  for (const rule of rules) assert.match(rule, /^html\[data-wbs-lite="1"\]/, '所有降级都必须在属性选择器下');
  assert.match(injectSource, /documentElement\.setAttribute\('data-wbs-lite', '1'\)/);
  assert.match(injectSource, /documentElement\.removeAttribute\('data-wbs-lite'\)/);
  assert.doesNotMatch(injectSource, /css\.textContent\s*=\s*[\s\S]{0,80}wbsLiteMode/);
  const glass = rules.find((rule) => /backdrop-filter:none!important/.test(rule));
  assert.ok(glass, '必须停掉 backdrop-filter');
  for (const selector of ['#root', '.wbs-root', '.wbs-status-popover,.wbs-status-popover *', '[data-wbs-panel-overlay],[data-wbs-panel-overlay] *']) assert.ok(glass.includes(selector), '毛玻璃规则缺少 ' + selector);
  const animation = rules.find((rule) => /animation-duration:0s!important/.test(rule));
  assert.ok(animation);
  assert.equal(animation.includes('#root'), false, '宿主动画不能一起关');
  assert.ok(animation.includes('transition-duration:0s!important') && animation.includes('animation-delay:0s!important'));
  for (const marker of ['.wbs-session-usage-slider-stars', '.wbs-message-usage', '.wbs-usage-model-menu', '.wbs-usage-slider-config', 'box-shadow:none!important', 'animation:none!important']) assert.ok(rules.some((rule) => rule.includes(marker)), '缺少低负载规则 ' + marker);
});

test('挂 body 的持久浮层统一打标记，机器人与会话用量入口不挂错位置', () => {
  const required = [
    /conversationUsage\.popover = popover;\n\s*mountPersistentOverlay\(popover\);/,
    /if \(mount === document\.body\) mountPersistentOverlay\(root\);/,
    /mountPersistentOverlay\(mask\);\n\s*state\.sessionCopyDetailsModal = mask;/,
    /setAttribute\('data-wbs-panel-overlay', ''\)/,
  ];
  for (const re of required) assert.match(injectSource, re);
  assert.doesNotMatch(injectSource, /mountPersistentOverlay\((?:conversationUsage\.)?launcher\)/);
});

test('多窗口同步开关状态且重复注入可摘除旧监听', () => {
  for (const re of [/addEventListener\('storage'/, /event\.key !== WBS_LITE_MODE_KEY/, /window\.__wbsLiteStorageHandler/, /removeEventListener\('storage', window\.__wbsLiteStorageHandler\)/]) assert.match(injectSource, re);
});

test('后台轮询与秒级刷新降频，切换开关即时生效', () => {
  const patterns = [
    /now - lastPollAt < wbsLitePollGap\(5000\)/,
    /now - sessionsSilentLastPoll < wbsLitePollGap\(5000\)/,
    /now - sessionDirtySidebarLastPoll < wbsLitePollGap\(5000\)/,
    /\}, 5000\);\s*\n\s*return \{ refresh: refresh/,
    /wbsLiteModeActive\(\) \? 150 : 40/,
    /function usagePollGap\(\)[\s\S]{0,500}wbsLiteModeActive\(\) \? 4000 : 1600/,
    /function syncConversationUsage\(force\)[\s\S]{0,700}document\.visibilityState === 'hidden'/,
    /wbsLiteModeActive\(\) && tickNow - \(conversationUsage\.tickAt \|\| 0\) < 2000/,
    /wbsLiteModeActive\(\)\) return;/,
    /if \(!wbsLiteModeActive\(\)\) buildUsageStars\(stars\);/,
    /if \(!wbsLiteModeActive\(\)\) buildUsageSparks\(sparks\);/,
  ];
  for (const re of patterns) assert.match(injectSource, re);
});
