'use strict';

// daddy 小窗模型选择：悬浮展开、联合区收起与菜单定位。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daddyUiCss = fs.readFileSync(path.join(scriptsDir, 'daddy-ui.css'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function slice(from, to) {
  const start = injectSource.indexOf(from);
  assert.ok(start > 0, `找不到 ${from}`);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(end > start, `找不到 ${to}`);
  return injectSource.slice(start, end);
}

function injectRule(needle) {
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到规则 ${needle}`);
  return injectSource.slice(start + needle.length, injectSource.indexOf('}', start));
}

function hoverZone(rects) {
  const modelSection = { getBoundingClientRect: () => rects.section };
  const modelMenu = { hidden: !!rects.hidden, getBoundingClientRect: () => rects.menu };
  const popover = rects.popover ? { getBoundingClientRect: () => rects.popover } : null;
  const sandbox = { conversationUsage: { popover }, modelSection, modelMenu };
  const start = injectSource.indexOf('    function usageRectGapContains(');
  const end = injectSource.indexOf('    // 上下文占用悬浮区');
  assert.ok(start > 0 && end > start, '矩形间隙辅助函数必须可切片');
  const src = injectSource.slice(start, end) + '\n' + slice(
    '        function usageModelHoverZoneContains(x, y) {',
    "        listen(modelSection, 'mouseenter'"
  );
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.__hit = usageModelHoverZoneContains;', sandbox);
  return sandbox.__hit;
}

test('模型悬浮区：模块遮罩、32px 走廊与菜单内算命中，其余不算', () => {
  const section = { left: 100, right: 220, top: 100, bottom: 120 };
  const hit = hoverZone({ section, menu: { left: 90, right: 380, top: 166, bottom: 300 } });
  assert.equal(hit(150, 110), true, '模型模块内');
  assert.equal(hit(150, 130), true, '遮罩底边外 10px 仍命中');
  assert.equal(hit(92, 110), true, '遮罩左侧仍命中');
  assert.equal(hit(150, 150), true, '遮罩与菜单间 32px 走廊');
  assert.equal(hit(150, 200), true, '菜单内');
  assert.equal(hit(150, 70), false, '遮罩外且非走廊不命中');
  assert.equal(hit(500, 200), false, '联合区外不命中');
  assert.equal(hoverZone({ section, menu: { left: 90, right: 380, top: 196, bottom: 300 } })(150, 160), false, '间隙超过 32px 不命中');
  assert.equal(hoverZone({ section, menu: { left: 90, right: 380, top: 166, bottom: 300 }, hidden: true })(150, 110), false, '菜单隐藏时不命中');
  assert.equal(hoverZone({ section, menu: { left: 90, right: 380, top: 10, bottom: 54 } })(150, 70), true, '菜单在上方时的走廊');
  assert.equal(hoverZone({ section, menu: { left: 90, right: 380, top: 10, bottom: 34 } })(150, 70), false, '上方间隙超限不命中');
  const moved = { left: 100, right: 220, top: 200, bottom: 220 };
  const reordered = hoverZone({ section: moved, menu: { left: 30, right: 84, top: 190, bottom: 320 } });
  assert.equal(reordered(150, 110), false, '换序后旧位置失效');
  assert.equal(reordered(150, 212), true, '换序后新位置命中');
  const external = hoverZone({
    section: { left: 272, right: 488, top: 120, bottom: 144 },
    popover: { left: 260, right: 500, top: 80, bottom: 420 },
    menu: { left: 60, right: 250, top: 110, bottom: 380 },
  });
  assert.equal(external(254, 130), true, '遮罩与外侧菜单间的短走廊命中');
  assert.equal(external(300, 250), false, '小窗其他模块不算悬浮区');
  assert.equal(external(40, 200), false, '离开联合区不命中');
});

test('模型行悬浮即展开、聚焦可开，移出联合区立即收起', () => {
  const wiring = slice("        listen(modelSection, 'mouseenter'", "        listen(modelMenu, 'click'");
  assert.match(wiring, /openUsageModelMenu\(true\)/);
  assert.match(wiring, /listen\(modelTrigger, 'focus',[\s\S]{0,420}?openUsageModelMenu\(false\)/);
  assert.match(wiring, /if \(usageModelHoverZoneContains\(event\.clientX, event\.clientY\)\) return;\s*closeUsageModelMenu\(\);/);
  assert.doesNotMatch(injectSource, /scheduleCloseUsageModelMenu|clearUsageModelMenuClose|modelMenuCloseTimer|WBS_USAGE_FLOAT_HIDE_MS/);
  const trigger = slice("        var modelTrigger = el('div', 'wbs-session-usage-model-trigger');", '        popover.appendChild(modelSection);');
  assert.match(trigger, /setAttribute\('role', 'combobox'\)/);
  assert.match(trigger, /setAttribute\('tabindex', '0'\)/);
  assert.doesNotMatch(injectSource, /wbs-session-usage-model-chevron|listen\(modelTrigger, 'click'/);
});

test('模型触发器透明无边框，下拉零间隙并夹在顶部安全区内', () => {
  const trigger = injectRule('.wbs-session-usage-model-trigger{display:flex');
  ['background:transparent', 'border:0', 'padding:0', 'height:auto', 'cursor:default']
    .forEach((token) => assert.ok(trigger.includes(token), '缺少 ' + token));
  assert.match(injectRule('.wbs-session-usage-model-trigger:hover'), /border-color:transparent/);
  assert.match(daddyUiCss, /\.wbs-session-usage-popover \.wbs-session-usage-controls \{\s*gap: 10px;/);
  assert.doesNotMatch(injectSource, /\.is-narrow \.wbs-session-usage-think\{padding-top:/);
  const position = slice('    function positionUsageModelMenu() {', '    function renderUsageModelSelector(popover, official) {');
  assert.match(position, /var gap = 0;/);
  assert.match(position, /Math\.round\(modelRect\.top\)/);
  assert.match(position, /Math\.round\(Math\.max\(topMin, Math\.min\(top, vh - height - margin\)\)\)/);
});
