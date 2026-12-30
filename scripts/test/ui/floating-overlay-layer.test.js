'use strict';

// 浮层层级与悬浮机器人边界：小窗高于宿主菜单栏，机器人水平限制在会话区内并避让标题栏。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  return injectSource.slice(start + needle.length, injectSource.indexOf('}', start));
}

function zIndexOf(selector) {
  const match = /z-index:(\d+)/.exec(cssRule(selector));
  assert.ok(match, `${selector} 必须显式声明层级`);
  return Number(match[1]);
}

function fabPositionApi(opts = {}) {
  const start = injectSource.indexOf('    var FAB_EDGE_GAP = 22;');
  const end = injectSource.indexOf('    function applyFabPosition(fab, right, bottom) {');
  const insetStart = injectSource.indexOf('    function nativeTitlebarInset() {');
  const insetEnd = injectSource.indexOf('    // 拖拽落点统一做视口夹紧', insetStart);
  assert.ok(start > 0 && end > start && insetStart > 0 && insetEnd > insetStart);
  const sandbox = {
    PROFILE_ID: 'workbuddy-cn', window: { innerWidth: 1707, innerHeight: 912 },
    localStorage: { getItem: (key) => (/wbs-fab-side/.test(key) && opts.side ? opts.side : null), setItem() {}, removeItem() {} },
    Math, Number, isFinite,
    document: {
      querySelector(selector) {
        if (/workbuddy-menubar-container|workbuddy-topbar/.test(selector)) {
          return opts.menubar ? { getBoundingClientRect: () => Object.assign({ left: 0, top: 0, width: 1200, height: 30, right: 1200 }, opts.menubar) } : null;
        }
        if (/window-controls-container/.test(selector)) return opts.domControls ? {} : null;
        return selector === '.titlebar-menu-row' && opts.nativeRow != null ? { getBoundingClientRect: () => ({ height: opts.nativeRow }) } : null;
      },
    },
    WBS_COMPAT: { findConversationArea: () => ('area' in opts ? opts.area : { element: null, rect: { left: 300, right: 1300, top: 120, bottom: 780 }, kind: 'main' }) },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    injectSource.slice(insetStart, insetEnd) + injectSource.slice(start, end) +
      '\nthis.__fab = { fabAnchorOffsets, clampFabBottom, clampFabRight, nativeTitlebarInset };',
    sandbox, { filename: 'fab-position.extracted.js' }
  );
  return sandbox.__fab;
}

test('钉住的小窗高于宿主菜单栏且低于面板与模型菜单', () => {
  assert.equal(zIndexOf('.wbs-session-usage-popover.is-pinned'), 2147483000);
  assert.equal(zIndexOf('.wbs-root[data-wbs-profile^="workbuddy-"]'), 2147483647);
  assert.equal(zIndexOf('.wbs-session-usage-popover[data-wbs-profile^="workbuddy-"],.wbs-session-usage-popover.is-pinned[data-wbs-profile^="workbuddy-"]'), 9999);
});

test('机器人吸附会话区两缘，并在会话区与视口内夹取', () => {
  const fab = fabPositionApi();
  const width = 41, gap = 22, w = 52, h = 32;
  assert.deepEqual({ ...fab.fabAnchorOffsets() }, { side: 'right', right: 1707 - 1300 + gap, bottom: gap });
  const left = fab.fabAnchorOffsets(width, 'left');
  assert.deepEqual([left.side, 1707 - left.right - width], ['left', 300 + gap]);
  assert.equal(fabPositionApi({ side: 'left' }).fabAnchorOffsets(width).side, 'left');
  const full = fabPositionApi({ area: { element: null, rect: { left: 0, right: 1707, top: 0, bottom: 912 } } });
  assert.deepEqual([full.fabAnchorOffsets().right, full.fabAnchorOffsets(width, 'left').right], [gap, 1707 - gap - width]);
  assert.equal(fabPositionApi({ area: null }).fabAnchorOffsets().right, gap);
  assert.equal(fabPositionApi({ area: { element: null, rect: null } }).fabAnchorOffsets().right, gap);
  assert.deepEqual([fab.clampFabRight(-999, w), fab.clampFabRight(9999, w)], [1707 - 1300 + gap, 1707 - 300 - gap - w]);
  const rightSidebarOpen = fabPositionApi({ area: { element: null, rect: { left: 300, right: 1000, top: 0, bottom: 912 } } });
  assert.equal(rightSidebarOpen.clampFabRight(-999, w), 1707 - 1000 + gap);
  const noArea = fabPositionApi({ area: null });
  assert.deepEqual([noArea.clampFabRight(-999, w), noArea.clampFabRight(9999, w)], [gap, 1707 - w - gap]);
  assert.deepEqual([fab.clampFabBottom(-999, h), fab.clampFabBottom(9999, h)], [gap, 912 - h - gap]);
});

test('顶部安全区取菜单栏或原生标题栏，DOM 窗口按钮不额外避让', () => {
  const both = fabPositionApi({ domControls: true, menubar: { bottom: 30, height: 30 } });
  assert.deepEqual([both.nativeTitlebarInset(), both.clampFabBottom(9999, 32)], [30, 912 - 32 - 30]);
  for (const [opts, expected] of [
    [{ menubar: { bottom: 0, height: 0 } }, 0], [{ domControls: true }, 0], [{ nativeRow: 32 }, 32], [{ nativeRow: 0 }, 32], [{}, 0],
  ]) assert.equal(fabPositionApi(opts).nativeTitlebarInset(), expected);
  assert.equal(fabPositionApi({ nativeRow: 32 }).clampFabBottom(9999, 32), 912 - 32 - 32);
  assert.equal(fabPositionApi({ domControls: true }).clampFabBottom(9999, 32), 912 - 32 - 22);
});

test('侧栏开合时会话区骨架进入锚点观察，未变化不重复观察', () => {
  const start = injectSource.indexOf('    var fabAnchorObserver = null;');
  const end = injectSource.indexOf('    function positionFab() {');
  assert.ok(start > 0 && end > start);
  const parent = { id: 'parent', parentElement: { id: 'app', parentElement: { id: 'body' } } };
  const panel = { id: 'panel', parentElement: parent };
  const shell = { id: 'shell', parentElement: parent };
  const observed = [];
  const sandbox = {
    Array,
    document: { body: parent.parentElement.parentElement, querySelectorAll: (selector) => (selector === '.detail-panel-container' ? [panel] : []) },
    WBS_COMPAT: { findConversationArea: () => ({ element: shell, rect: { left: 0, right: 1000, top: 0, bottom: 700 } }) },
    readFabAnchorNode: () => null, scheduleFabPos() {}, registerDisposer() {},
    ResizeObserver: class { constructor(cb) { this.cb = cb; } observe(node) { observed.push(node); } disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__ensure = ensureFabAnchorObserver;', sandbox);
  sandbox.__ensure();
  assert.ok(observed.includes(shell) && observed.includes(panel));
  const count = observed.length;
  sandbox.__ensure();
  assert.equal(observed.length, count);
});

test('静息吸边在左侧镜像收出，靠近左缘可展开', () => {
  const start = injectSource.indexOf('function createFabQuietMode(options) {');
  const end = injectSource.indexOf('// Keep the decision logic independent');
  assert.ok(start > 0 && end > start);
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...names) => names.forEach((name) => set.add(name)),
      remove: (...names) => names.forEach((name) => set.delete(name)),
      contains: (name) => set.has(name),
      toggle(name, force) { const on = force === undefined ? !set.has(name) : force; if (on) set.add(name); else set.delete(name); },
    };
  };
  function setup(side, rightStyle) {
    const styleProps = {}, timers = [], handlers = {};
    const fab = {
      offsetWidth: 82, offsetHeight: 64, classList: makeClassList(), contains: () => false,
      style: { right: rightStyle, bottom: '22px', setProperty(key, value) { styleProps[key] = value; } },
    };
    const sandbox = { Math, Number, parseFloat, setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {} };
    vm.createContext(sandbox);
    vm.runInContext(injectSource.slice(start, end) + '\nthis.__createQuiet = createFabQuietMode;', sandbox);
    sandbox.__createQuiet({
      fab, window: { innerWidth: 1707, innerHeight: 912 }, document: { activeElement: null },
      listen(target, type, fn) { handlers[type] = (handlers[type] || []).concat(fn); },
      storage: { getItem: () => '1', setItem() {} }, settingKey: 'wbs-fab-auto-dock-test',
      isDragging: () => false, dockSide: () => side, bounds: () => ({ left: 300, right: 1300 }),
    });
    assert.equal(timers.length, 1);
    timers.pop()();
    return { fab, styleProps, handlers };
  }
  const left = setup('left', '1344px');
  assert.equal(left.fab.classList.contains('is-quiet'), true);
  assert.equal(left.fab.classList.contains('is-dock-left'), true);
  assert.equal(left.styleProps['--wbs-fab-quiet-shift'], '-54.5px');
  left.handlers.pointermove[0]({ pointerType: 'mouse', clientX: 302, clientY: 912 - 22 - 16 });
  assert.equal(left.fab.classList.contains('is-quiet'), false);
  const right = setup('right', '429px');
  assert.equal(right.fab.classList.contains('is-quiet'), true);
  assert.equal(right.fab.classList.contains('is-dock-left'), false);
  assert.equal(right.styleProps['--wbs-fab-quiet-shift'], '54.5px');
});
