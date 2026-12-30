'use strict';
// 装饰动效行为锁：星带与粒子构建、档位与低负载收口、液面活力档与性能红线。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('scripts/inject.js');
const daddyUiCss = read('scripts/daddy-ui.css');

function sliceFunction(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, '切片失败: ' + startMarker);
  return injectSource.slice(start, end);
}

function el(tag) {
  return {
    tag, children: [], attrs: {},
    style: { setProperty(k, v) { this[k] = v; } },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(child) { this.children.push(child); },
  };
}

function run(code, sandbox) {
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

test('星尘按原型铺 22 条独立星带，每条行尾一个星点', () => {
  const body = sliceFunction('function buildUsageStars(stars) {', 'function buildUsageSparks(sparks) {');
  const specs = Array.from({ length: 22 }, (_, i) => ({ y: i * 4 + 2, brightness: 0.4 + i * 0.01 }));
  const sandbox = run(body + '\nthis.build = buildUsageStars;', {
    USAGE_SLIDER_STAR_COUNT: 22, USAGE_SLIDER_STARS: specs, el,
  });
  const container = el('div');
  sandbox.build(container);
  assert.equal(container.children.length, 22);
  assert.equal(container.children[21].style.top, specs[21].y + '%');
  assert.equal(container.children[0].children.length, 1);
  assert.equal(container.children[0].children[0].style['--wbs-star-a'], String(specs[0].brightness));
});

test('粒子静态撒点，不挂逐颗动画', () => {
  const body = sliceFunction('function buildUsageSparks(sparks) {', 'function ensureUsageSliderDecor(host) {');
  const specs = [[10, 20, 3, 0.2], [70, 60, 2, 0.8], [40, 30, 4, 0.5]];
  const sandbox = run(body + '\nthis.build = buildUsageSparks;', { USAGE_SLIDER_SPARKS: specs, Math, String, el });
  const container = el('div');
  sandbox.build(container);
  assert.equal(container.attrs['aria-hidden'], 'true');
  assert.equal(container.children.length, 3);
  assert.equal(container.children[1].style.left, '70%');
  assert.equal(container.children[1].style['--wbs-spark-b'], '0.85');
  assert.deepEqual([container.children[0].style.animationDelay, container.children[0].style.animationDuration], [undefined, undefined]);
});

test('星带档位只控条数与速度，低负载与思考强度滑条直接返回', () => {
  const body = sliceFunction('function syncUsageSliderStars(host, level) {', 'function syncUsageSliderTicks(host, count, index, locked) {');
  const rows = Array.from({ length: 22 }, () => ({ style: {} }));
  const stars = { children: rows, style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); } };
  const sandbox = run(body + '\nthis.sync = syncUsageSliderStars;', {
    Math, Number, String,
    USAGE_SLIDER_STAR_COUNT: 22,
    USAGE_SLIDER_STARS: Array.from({ length: 22 }, (_, i) => ({ phase: (i * 0.6180339887) % 1 })),
    usageStarHash: (value, mod) => ((value * 31) % mod) / mod,
    conversationUsage: { boil: 0, slosh: 0 },
    lite: false,
    thinkCalls: 0,
    wbsLiteModeActive() { return sandbox.lite; },
    usageSyncThinkStars() { sandbox.thinkCalls += 1; },
  });
  const host = {
    querySelector: (selector) => (selector === '.wbs-session-usage-slider-stars' ? stars : null),
    attrs: {}, hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
  };
  sandbox.sync(host, 0);
  assert.deepEqual([stars.style.opacity, stars.attrs['data-count'], rows.every((row) => row.style.display === 'none')], ['0', '0', true]);
  sandbox.sync(host, 1);
  assert.deepEqual([stars.attrs['data-count'], rows.every((row) => row.style.display === '')], ['22', true]);
  assert.match(rows[3].style.animationDuration, /^\d+\.\d{3}s$/);
  assert.match(rows[3].style.animationDelay, /^-\d+\.\d{3}s$/);
  assert.notEqual(rows[0].style.animationDelay, rows[1].style.animationDelay, '相邻星带错位不同');
  sandbox.sync(host, 0.5);
  assert.equal(stars.attrs['data-count'], '11');
  assert.deepEqual([rows.slice(0, 11).every((row) => row.style.display === ''), rows.slice(11).every((row) => row.style.display === 'none')], [true, true]);
  sandbox.lite = true;
  const before = rows[0].style;
  sandbox.sync(host, 1);
  assert.equal(rows[0].style, before, '低负载直接返回不改星带');
  assert.equal(stars.attrs['data-count'], '11', '低负载不重写档位');
  sandbox.lite = false;
  host.attrs['data-usage-think-slider'] = '';
  const beforeThink = rows[0].style.animationDuration;
  sandbox.sync(host, 1);
  assert.deepEqual([sandbox.thinkCalls, rows[0].style.animationDuration], [1, beforeThink], '思考强度滑条交给沸腾星尘同步');
});

test('主题预览复用同一套 22 条星带', () => {
  const body = sliceFunction('function usageSliderItemHtml(theme, active) {', 'function renderUsageSliderConfig() {');
  const sandbox = run(body + '\nthis.item = usageSliderItemHtml;', {
    Math, String,
    USAGE_SLIDER_STAR_COUNT: 22,
    USAGE_SLIDER_STARS: Array.from({ length: 22 }, (_, i) => ({ phase: (i * 0.6180339887) % 1, y: i * 4 + 2, brightness: 0.5 })),
    usageStarHash: (value, mod) => ((value * 31) % mod) / mod,
    usageSliderOffset: () => 68, usageSliderFillWidth: () => 68, usageIcon: () => '<svg/>',
  });
  const html = sandbox.item({ key: 'dark', name: '深色', accent: '#abc', star: '#fff', fill: '#123' }, false);
  assert.equal((html.match(/class="wbs-session-usage-slider-star"/g) || []).length, 15, '68% 预览生成 15 条星带');
  assert.match(html, /animation-delay:-\d+\.\d{3}s/);
});

test('液面活力档：空闲常流 0.55，运行、沸腾、冲刷、满档涌浪、液位过渡与拖动提速', () => {
  const energySrc = sliceFunction('function usageTankEnergetic() {', 'function usageTankFrame(ts) {');
  const sandbox = run(energySrc + '\nthis.__energetic = usageTankEnergetic; this.__speed = usageTankSpeed;', {
    USAGE_TANK_IDLE_SPEED: 0.55,
    conversationUsage: {},
    usageDragLevel() { return sandbox.drag == null ? null : sandbox.drag; },
    usageBoilRunning() { return !!(sandbox.conversationUsage.state && sandbox.conversationUsage.state.live); },
    drag: null,
  });
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  assert.equal(sandbox.__energetic(), false, '空闲不属于活力档');
  near(sandbox.__speed(), 0.55);
  sandbox.conversationUsage.state = { live: true };
  assert.equal(sandbox.__energetic(), true, '会话运行中属于活力档');
  near(sandbox.__speed(), 1);
  sandbox.conversationUsage.boil = 0.5;
  near(sandbox.__speed(), 1.45);
  sandbox.conversationUsage.state = { live: false };
  sandbox.conversationUsage.boil = 0;
  assert.equal(sandbox.__energetic(), false);
  near(sandbox.__speed(), 0.55);
  sandbox.conversationUsage.slosh = 0.4;
  assert.equal(sandbox.__energetic(), true, '液面冲刷仍是活力档');
  near(sandbox.__speed(), 0.55 + 0.55 * 0.4);
  sandbox.conversationUsage.slosh = 0;
  sandbox.conversationUsage.tankBurstAt = 0;
  assert.equal(sandbox.__energetic(), true, '满档涌浪未结束仍是活力档');
  sandbox.conversationUsage.tankBurstAt = -1;
  sandbox.conversationUsage.heroLevel = 0.4;
  sandbox.conversationUsage.levelShown = 0.2;
  assert.equal(sandbox.__energetic(), true, '液位过渡仍是活力档');
  sandbox.conversationUsage.levelShown = 0.4;
  assert.equal(sandbox.__energetic(), false, '液位到位后回到空闲档');
  sandbox.drag = 0.3;
  assert.equal(sandbox.__energetic(), true, '拖动滑条仍是活力档');
});

test('性能红线：装饰动画不退回逐颗常驻动画，循环可停可自愈', () => {
  const dot = injectSource.match(/\.wbs-session-usage-slider-star-dot\{[^']+\}/);
  const spark = injectSource.match(/\.wbs-session-usage-slider-spark\{[^']+\}/);
  assert.ok(dot && spark, '星点与粒子样式必须存在');
  assert.doesNotMatch(dot[0], /animation:/, '星点静止，动画只在星带上');
  assert.doesNotMatch(spark[0], /animation:/, '粒子静态撒点');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-drift|@keyframes wbs-ui-star-twinkle/, '旧高频关键帧已移除');
  assert.match(daddyUiCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,400}animation: none !important/, '系统减弱动效优先');
  assert.match(injectSource, /:is\(html\[data-wbs-usage-motion="off"\],html\[data-wbs-lite="1"\]\)[^']*slider-star-dot[^']*\{animation:none;transition:none\}/);
  assert.match(injectSource, /bar\.getAnimations\(\{ subtree: true \}\)/, 'getAnimations 必须带 subtree');
  assert.match(injectSource, /if \(!bar \|\| st\.tankBlurred \|\| document\.hidden \|\| !usageStatMotionEnabled\(\)\) \{/, '隐藏、失焦或关闭动效时停循环');
  assert.match(injectSource, /nowMs - state\.boilBeat > 800/, '沸腾循环 rAF 死掉后能被拉起');
  assert.match(injectSource, /nowMs - st\.tankBeat > 800/, '液面循环 rAF 死掉后能被拉起');
  assert.doesNotMatch(injectSource, /applyTankDrag|tankDragNode|endTankDrag/, '液罐拖动链路已移除');
});
