'use strict';
// 用量小窗落点、默认停靠与主题样式面板定位/收放的行为契约（vm 执行 inject.js 源码切片）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function pick(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, '源码切片缺失: ' + startMarker);
  return injectSource.slice(start, end);
}
function run(code, globals, expose) {
  const box = { ...globals };
  vm.createContext(box);
  vm.runInContext(code + '\n' + expose, box);
  return box;
}
const noNativeDocument = { querySelector() { return null; } };

const mathCode = [
  pick('function usageNumber(value) {', 'function formatUsageTokens('),
  pick('function nativeTitlebarInset() {', 'function clampUsagePopover('),
  pick('function usageScalePopoverPos(', 'function scaledUsagePopoverPos('),
  pick('function clampUsagePopover(', 'function positionUsagePopover('),
].join('\n');

test('落点按视口比例换算并夹紧，不越界且不记成基准', () => {
  const make = (vw, vh) => run(mathCode, { window: { innerWidth: vw, innerHeight: vh }, document: noNativeDocument },
    'this.scale = usageScalePopoverPos; this.clamp = clampUsagePopover;');
  const box = make(1707, 912);
  const scaled = box.scale(1213, 166, 1707, 912, 1000, 640);
  assert.ok(Math.abs(scaled.left - 710.7) < 0.6 && Math.abs(scaled.top - 116.5) < 0.6);
  const small = make(1000, 640);
  const placed = small.clamp(scaled.left, scaled.top, 240, 483);
  assert.deepEqual({ left: placed.left, top: placed.top }, { left: 711, top: 116 });
  assert.ok(placed.left + 240 <= 1000 - 8, '右边留 8px 边距');
  const edge = small.clamp(small.scale(1453, 166, 1707, 912, 1000, 640).left, 166, 240, 483);
  assert.equal(edge.left, 752, '缩小时贴到右边界');
  const back = box.scale(1453, 166, 1707, 912, 1707, 912);
  assert.deepEqual({ left: back.left, top: back.top }, { left: 1453, top: 166 }, '基准不被夹紧结果覆盖');
  const dpiBox = make(1138, 608);
  const dpiScaled = dpiBox.scale(1213, 166, 1707, 912, 1138, 608);
  const dpi = dpiBox.clamp(dpiScaled.left, dpiScaled.top, 240, 483);
  assert.ok(Math.abs(dpi.left - 809) <= 1 && dpi.left + 240 <= 1138 - 8, '换屏 DPI 变化也按比例跟随');
});

const placementCode = [
  pick('function usageNumber(value) {', 'function formatUsageTokens('),
  pick('function nativeTitlebarInset() {', 'function clampUsagePopover('),
  pick('function clampUsagePopover(', 'function usageViewportSize()'),
  pick('function usageViewportSize() {', 'function positionUsagePopover() {'),
  pick('function positionUsagePopover() {', 'function keepUsagePopoverInView()'),
].join('\n');

function positionBox(options = {}) {
  const state = { base: null, dock: null, corner: null, overlay: null, covers: false, cleared: 0 };
  const cu = {
    popover: { hidden: false, offsetHeight: 360, style: {} },
    launcher: { parentNode: {}, getBoundingClientRect: () => ({ left: 1200, top: 800, right: 1240, bottom: 840, width: 40, height: 40 }) },
    pos: options.pos || null, posLoaded: true, posChecked: false, userPlaced: !!options.userPlaced,
    dockPlacement: null, dragLeft: null, dragTop: null, interacting: false,
  };
  return run(placementCode, {
    window: { innerWidth: options.vw || 1440, innerHeight: options.vh || 900 },
    document: noNativeDocument, conversationUsage: cu, state,
    usagePopoverWidth: () => 300, scaledUsagePopoverPos: () => state.base, usagePopoverCoversContent: () => state.covers,
    usageDockRect: () => state.dock, usageCornerRect: () => state.corner, usageOverlayRect: () => state.overlay,
    usageToolbarHost: () => null,
    clearUsagePopoverPos: () => {
      state.cleared++; state.base = null;
      Object.assign(cu, { pos: null, dragLeft: null, dragTop: null, dockPlacement: null });
    },
  }, 'this.position = positionUsagePopover;');
}

test('切会话沿用首次停靠位，同一视口不重算，视口变化才重新停靠', () => {
  const box = positionBox();
  box.state.dock = { left: 1241, width: 187, bottom: 100, maxHeight: 700 };
  box.position();
  const style = box.conversationUsage.popover.style;
  assert.deepEqual([style.left, style.top, style.bottom], ['1241px', 'auto', '100px']);
  assert.equal(box.conversationUsage.dockPlacement.left, 1241, '首次停靠记下落点');
  box.state.dock = { left: 900, width: 300, bottom: 100, maxHeight: 700 };
  box.position();
  assert.equal(style.left, '1241px', '切会话沿用当前停靠位');
  assert.equal(box.conversationUsage.dockPlacement.left, 1241);
  box.window.innerWidth = 1000;
  box.window.innerHeight = 700;
  box.position();
  assert.equal(style.left, '900px', '视口变化后按新布局重新停靠');
  assert.equal(box.conversationUsage.dockPlacement.vw, 1000);
});
test('用户落点不受会话切换与设置面板高度影响；无来源旧落点只判一次', () => {
  const user = positionBox({ pos: { left: 900, top: 300, vw: 1440, vh: 900, origin: 'user' } });
  user.state.base = { left: 900, top: 300 };
  user.state.dock = { left: 1241, width: 187, bottom: 100, maxHeight: 700 };
  user.position();
  const style = user.conversationUsage.popover.style;
  assert.deepEqual([style.left, style.top], ['900px', '300px']);
  user.conversationUsage.popover.offsetHeight = 520;
  user.state.covers = true;
  user.position();
  assert.deepEqual([style.left, style.top, user.state.cleared], ['900px', '300px', 0], '用户落点不能重判或清掉');

  const old = positionBox({ pos: { left: 700, top: 600, vw: 1440, vh: 900, origin: '' } });
  old.state.base = { left: 700, top: 600 };
  old.state.dock = { left: 1241, width: 187, bottom: 100, maxHeight: 700 };
  old.state.covers = true;
  old.position();
  const oldStyle = old.conversationUsage.popover.style;
  assert.equal(oldStyle.left, '1241px', '压正文的旧落点回到停靠位');
  assert.equal(old.conversationUsage.posRejected, true);
  assert.equal(old.state.cleared, 0, '不能永久删掉存储记录');
  old.state.covers = false;
  old.conversationUsage.popover.offsetHeight = 300;
  old.position();
  assert.equal(oldStyle.left, '1241px', '判否后不会下一拍跳回');
  assert.equal(old.conversationUsage.posChecked, true, '只判一次');
});
test('落点记录存像素与视口尺寸，v2 迁移且来源读回不丢', () => {
  const store = new Map([['wbs-usage-pop-pos-v2', '10,20'], ['wbs-usage-pop-pos-v3', null]]);
  const writes = [];
  const api = run([
    pick('function usageNumber(value) {', 'function formatUsageTokens('),
    pick('function saveUsagePopoverPos(', 'function clampUsagePopover('),
  ].join('\n'), {
    window: { innerWidth: 1707, innerHeight: 912 },
    conversationUsage: { pos: null, posLoaded: false, dockPlacement: { left: 1 } },
    localStorage: {
      getItem: (key) => (store.get(key) == null ? null : store.get(key)),
      setItem: (key, value) => { writes.push([key, value]); store.set(key, value); },
      removeItem: (key) => { store.delete(key); },
    },
    USAGE_POP_POS_KEY: 'wbs-usage-pop-pos-v3', USAGE_POP_POS_LEGACY_KEY: 'wbs-usage-pop-pos-v2',
  }, 'this.save = saveUsagePopoverPos; this.ensure = ensureUsagePopoverPos;');
  const migrated = api.ensure();
  assert.deepEqual({ left: migrated.left, top: migrated.top, origin: migrated.origin }, { left: 10, top: 20, origin: '' });
  assert.equal(store.get('wbs-usage-pop-pos-v3'), '10,20,1707,912');
  assert.equal(store.has('wbs-usage-pop-pos-v2'), false);
  api.conversationUsage.posLoaded = false;
  api.save(900, 300);
  assert.equal(store.get('wbs-usage-pop-pos-v3'), '900,300,1707,912,user');
  assert.equal(api.conversationUsage.dockPlacement, null, '用户落点接管后停靠缓存作废');
  api.conversationUsage.posLoaded = false;
  assert.equal(api.ensure().origin, 'user', '读回不丢来源标记');
  assert.ok(!writes.some(([, value]) => value === '900,300,1707,912'));
  store.set('wbs-usage-pop-pos-v3', '500,200,1707,912');
  api.conversationUsage.posLoaded = false;
  assert.equal(api.ensure().origin, 'user', '四段 v3 旧记录按用户落点处理');
});
test('默认停靠按正文右侧留白收口，不留白才落角落；压正文判定只认正文相交', () => {
  const dockCode = pick('function usageContentRightEdge(', 'function usageOverlayRect(');
  const make = (viewWidth, viewHeight, rects) => run(dockCode, {
    window: { innerWidth: viewWidth, innerHeight: viewHeight },
    conversationUsage: { surface: { conversation: rects.conv ? { getBoundingClientRect: () => rects.conv } : null } },
    usageSummaryHost: () => (rects.input ? { getBoundingClientRect: () => rects.input } : null),
    USAGE_POPOVER_MIN_WIDTH: 140,
  }, 'this.dock = usageDockRect; this.corner = usageCornerRect; this.covers = usagePopoverCoversContent;');
  const real = {
    input: { left: 468, right: 1252, top: 692, bottom: 826, width: 784, height: 134 },
    conv: { left: 479, right: 1231, top: -1281, bottom: 692, width: 752, height: 1974 },
  };
  const box = make(1440, 860, real);
  const dock = box.dock(300);
  assert.ok(dock, '右侧留白够最小宽度时停靠');
  assert.deepEqual([dock.width, dock.left], [187, 1241], '宽度收进正文右侧留白');
  assert.ok(dock.left >= real.conv.right);
  const tight = make(1200, 860, {
    input: { left: 300, right: 1100, top: 692, bottom: 826, width: 800, height: 134 },
    conv: { left: 300, right: 1100, top: -100, bottom: 692, width: 800, height: 792 },
  });
  assert.equal(tight.dock(300), null, '留白不足最小宽度不硬停');
  const corner = tight.corner(300);
  assert.deepEqual([corner.width, corner.left], [140, 1200 - 140 - 12], '角落只占最小宽度并贴右缘');
  assert.equal(box.covers(1191, 19, 240, 486), true, '旧默认位置压正文要识别');
  assert.equal(box.covers(1241, 19, 187, 486), false, '新停靠位不算压正文');
  assert.equal(box.covers(20, 19, 240, 486), false, '侧栏位置不算压正文');
});
test('主题样式面板绝不压住小窗，窄窗也不盖标题栏', () => {
  const rectCode = pick('function usageSliderConfigRect(', 'function positionUsageSliderConfig(');
  const make = (viewWidth, viewHeight) => run(rectCode, {
    window: { innerWidth: viewWidth, innerHeight: viewHeight }, isFinite,
    usageNumber: (value) => { const n = Number(value); return isFinite(n) && n >= 0 ? n : 0; },
  }, 'this.rect = usageSliderConfigRect;');
  const box4 = (r, height) => ({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + height });
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const wide = make(1440, 900);
  const pop = { left: 900, right: 1200, top: 300, bottom: 700 };
  const left = wide.rect(pop, { width: 1440, height: 900 }, 300, 420);
  assert.ok(!overlaps(box4(left, 420), pop), '面板与小窗不能相交');
  assert.ok(left.left + left.width <= pop.left, '左侧放得下贴在左边');
  assert.equal(left.width, 300);
  const leftPop = { left: 120, right: 420, top: 300, bottom: 700 };
  const right = wide.rect(leftPop, { width: 1440, height: 900 }, 300, 420);
  assert.ok(!overlaps(box4(right, 420), leftPop) && right.left >= leftPop.right, '左侧没地方翻到右侧');
  const narrow = make(520, 720);
  const narrowPop = { left: 40, right: 480, top: 200, bottom: 520 };
  const below = narrow.rect(narrowPop, { width: 520, height: 720 }, 300, 300);
  assert.ok(!overlaps(box4(below, 300), narrowPop), '两侧都窄必须整块避开窗口');
  assert.ok(below.top >= narrowPop.bottom, '放在窗口下方不盖标题栏');
  assert.ok(below.left >= 8 && below.left + below.width <= 520 - 8);
  const short = make(1440, 600);
  const shortPop = { left: 500, right: 800, top: 420, bottom: 580 };
  const side = short.rect(shortPop, { width: 1440, height: 600 }, 300, 560);
  assert.ok(!overlaps(box4(side, 560), shortPop), '纵向夹紧也不能压住窗口');
});
test('样式面板闲置判定按宽限期、悬停/焦点与小窗状态决定收起范围', () => {
  const box = run([
    pick('function usageNumber(value) {', 'function formatUsageTokens('),
    pick('var STYLE_PANEL_IDLE_MS', 'function clearStylePanelIdle('),
  ].join('\n'), {}, 'this.decide = stylePanelSettleDecision; this.idleMs = STYLE_PANEL_IDLE_MS; this.leaveMs = STYLE_PANEL_LEAVE_MS;');
  const idle = box.idleMs;
  assert.deepEqual([idle, box.leaveMs], [2800, 1200], '阈值集中在一处');
  assert.equal(box.decide({ sinceTouch: 0, idleMs: idle }), 'wait', '刚点完样式不能收');
  assert.equal(box.decide({ sinceTouch: 9000, idleMs: idle, hovered: true }), 'wait', '指针停在面板不算选完');
  assert.equal(box.decide({ sinceTouch: 9000, idleMs: idle, focused: true }), 'wait', '焦点在面板内不收');
  assert.equal(box.decide({ sinceTouch: 600, sinceLeave: 300, idleMs: idle, leaveMs: box.leaveMs }), 'wait', '离开宽限内不收');
  assert.equal(box.decide({ sinceTouch: 600, sinceLeave: 1600, idleMs: idle, leaveMs: box.leaveMs }), 'hide-panel-and-window',
    '离开满宽限期即停止操作');
  assert.equal(box.decide({ sinceTouch: 9000, idleMs: idle, pinned: true }), 'hide-panel', '钉住时只收面板');
  assert.equal(box.decide({ sinceTouch: 9000, idleMs: idle, popoverHovered: true }), 'hide-panel', '指针回小窗只收面板');
  assert.equal(box.decide({ sinceTouch: 9000, idleMs: idle }), 'hide-panel-and-window');
});
