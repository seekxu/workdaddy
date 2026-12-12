'use strict';
// 小窗落点与视口尺寸的关系：拖到某处后再缩小/放大窗口（或换屏导致 DPI 变化），
// 位置必须按比例跟随，不能夹紧后赖着不回，也不能把窗口尺寸记成落点的一部分。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function pick(startMarker, endMarker) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, '片段要能在 inject.js 里找到：' + startMarker);
  return injectSource.slice(start, end);
}

const mathSource = [
  pick('function usageNumber(value) {', 'function formatUsageTokens('),
  pick('function usageScalePopoverPos(', 'function scaledUsagePopoverPos('),
  pick('function clampUsagePopover(', 'function positionUsagePopover('),
].join('\n');

function sandbox(viewWidth, viewHeight) {
  const box = { window: { innerWidth: viewWidth, innerHeight: viewHeight } };
  vm.createContext(box);
  vm.runInContext(mathSource + '\nthis.scale = usageScalePopoverPos; this.clamp = clampUsagePopover;', box);
  return box;
}

test('落点按视口比例换算：窗口缩到 0.586 倍，left/top 同步缩', () => {
  const box = sandbox(1707, 912);
  const scaled = box.scale(1213, 166, 1707, 912, 1000, 640);
  assert.ok(Math.abs(scaled.left - 710.7) < 0.6, 'left 按宽度比例缩到约 711，实际 ' + scaled.left);
  assert.ok(Math.abs(scaled.top - 116.5) < 0.6, 'top 按高度比例缩到约 116，实际 ' + scaled.top);
});

test('换算后再夹紧：缩小后贴右边界但不越界，基准不被改写', () => {
  const box = sandbox(1000, 640);
  const scaled = box.scale(1213, 166, 1707, 912, 1000, 640);
  const placed = box.clamp(scaled.left, scaled.top, 240, 483);
  assert.deepStrictEqual({ left: placed.left, top: placed.top }, { left: 711, top: 116 });
  assert.ok(placed.left + 240 <= 1000 - 8, '右边留 8px 边距');
});

test('拖到右边界再缩小：夹到边界，放大回来仍回到用户松手的位置', () => {
  const base = { left: 1453, top: 166, vw: 1707, vh: 912 };
  const small = sandbox(1000, 640);
  const scaledSmall = small.scale(base.left, base.top, base.vw, base.vh, 1000, 640);
  const clampedSmall = small.clamp(scaledSmall.left, scaledSmall.top, 240, 483);
  assert.strictEqual(clampedSmall.left, 752, '缩小时贴到右边界');
  const big = sandbox(1707, 912);
  const scaledBack = big.scale(base.left, base.top, base.vw, base.vh, 1707, 912);
  const clampedBack = big.clamp(scaledBack.left, scaledBack.top, 240, 483);
  assert.deepStrictEqual({ left: clampedBack.left, top: clampedBack.top }, { left: base.left, top: base.top },
    '基准没被夹紧结果覆盖，放大回来必须回到原位');
});

test('换屏 DPI 变化（CSS 视口 1707→1138）也按比例跟随', () => {
  const box = sandbox(1138, 608);
  const scaled = box.scale(1213, 166, 1707, 912, 1138, 608);
  const placed = box.clamp(scaled.left, scaled.top, 240, 483);
  assert.ok(Math.abs(placed.left - 809) <= 1, '150%→100% 缩放后 left 约 809，实际 ' + placed.left);
  assert.ok(placed.left + 240 <= 1138 - 8, '换屏后仍在视口内');
});

test('落点记忆存像素 + 视口尺寸，v2 只作兼容来源', () => {
  assert.match(injectSource, /var USAGE_POP_POS_KEY = 'wbs-usage-pop-pos-v3'/, '新键存四段：left,top,vw,vh');
  assert.match(injectSource, /pos\.left \+ ',' \+ pos\.top \+ ',' \+ pos\.vw \+ ',' \+ pos\.vh/, '落盘带视口尺寸');
  assert.match(injectSource, /localStorage\.removeItem\(USAGE_POP_POS_LEGACY_KEY\)/, '读到旧格式后迁移并清掉 v2');
  assert.match(injectSource, /if \(conversationUsage\.posLoaded\) return conversationUsage\.pos;/, '位置只从 localStorage 读一次');
  assert.match(injectSource, /pos\.vw \+ ',' \+ pos\.vh \+ ',' \+ pos\.origin/, '新落点额外记来源，重启后不再按旧规则重判');
  assert.match(injectSource, /parts\[4\] !== 'user'/, '第五段不是 user 的记录不按用户落点处理');
  assert.match(injectSource, /if \(!legacy && hasView && !\(parts\.length >= 5 && parts\[4\] !== 'user'\)\) origin = 'user'/, '四段 v3 记录来自拖动落盘，按用户落点处理');
  assert.match(injectSource, /if \(!hasView\) \{[\s\S]{0,220}localStorage\.setItem\(USAGE_POP_POS_KEY/, '只升级缺视口尺寸的旧记录，写回时不丢来源');
});

test('夹紧只作用于渲染，不回写基准；内容上移也不落盘', () => {
  const position = pick('function positionUsagePopover() {', 'function keepUsagePopoverInView()');
  assert.match(position, /var base = scaledUsagePopoverPos\(\);/, '先算缩放后的基准');
  assert.match(position, /var dragged = clampUsagePopover\(base\.left, base\.top, width, height\);/, '夹紧只吃基准');
  assert.doesNotMatch(position, /conversationUsage\.pos\s*=/, '定位过程绝不能改写基准');
  assert.doesNotMatch(position, /localStorage\.setItem/, '重定位不写存储，避免把临时夹紧当真位置');
  assert.match(position, /maxHeight: Math\.max\(0, Math\.floor\(window\.innerHeight - dragged\.top - 8\)\)/,
    '高度每次按当前视口重算，缩小时不裁、放大后能长回来');

  const keep = pick('function keepUsagePopoverInView() {', 'function wireUsagePopoverDrag(');
  assert.doesNotMatch(keep, /localStorage\.setItem/, '内容变长引起的上移只是临时修正，写盘会让小窗越调越靠上');
  assert.match(keep, /if \(conversationUsage\.dragLeft !== null\) conversationUsage\.dragTop = top;/, '只改渲染缓存');
});

// 位置异常的两条真实触发路径：
//  1) 「压住正文」校验吃的是当前会话矩形与当前面板高度，开合设置/切会话都会改变判定结果，
//     旧代码每次重定位都重判，窗口就在记忆位与停靠位之间来回跳；
//  2) 没有记忆落点时每次都按当前会话矩形重新停靠，新建会话（正文为空）会换一个落点。
test('旧落点只校验一次，开合设置或切会话不会让窗口弹回停靠位', () => {
  const position = pick('function positionUsagePopover() {', 'function keepUsagePopoverInView()');
  assert.match(position, /!conversationUsage\.posChecked &&\s*!\(conversationUsage\.pos && conversationUsage\.pos\.origin\)/,
    '只有无来源的旧落点才进入压正文校验');
  assert.match(position, /conversationUsage\.posChecked = true;/, '校验过就记在内存里，同一次运行不再重判');
  const check = pick('if (base && !conversationUsage.userPlaced && !conversationUsage.posChecked', 'if (base) {');
  assert.match(check, /usagePopoverCoversContent\(base\.left, base\.top, width, height\)/, '判定输入只用当前这一次的快照');
  assert.doesNotMatch(check, /setConfigMode|configuring/, '设置模式高度不参与落点判定');
  assert.match(check, /conversationUsage\.posRejected = true;/, '判否只影响本次运行');
  assert.match(position, /if \(base && conversationUsage\.posRejected\) base = null;/, '判否后每拍都跳过旧落点，不再回跳');
  assert.match(injectSource, /posRejected: false,/, '判否标记要有初始值');
  const save = pick('function saveUsagePopoverPos(', 'function clearUsagePopoverPos() {');
  assert.match(save, /conversationUsage\.posRejected = false;/, '用户重新摆过就解除判否');
  const clear = pick('function clearUsagePopoverPos() {', 'function ensureUsagePopoverPos() {');
  assert.match(clear, /conversationUsage\.posRejected = false;/, '双击复位同样解除判否');
});

test('切会话或新建会话沿用当前停靠位，同一视口内不重新停靠', () => {
  const position = pick('function positionUsagePopover() {', 'function keepUsagePopoverInView()');
  assert.match(position, /var frozen = conversationUsage\.dockPlacement;/, '先读本次打开已经算出的停靠位');
  assert.match(position, /if \(usagePlacementInView\(frozen, view\)\) \{\s*applyUsagePopoverPlacement\(frozen\);/, '视口没变就原样复用');
  const freezeIndex = position.indexOf('if (usagePlacementInView(frozen, view))');
  const dockIndex = position.indexOf('var dock = usageDockRect(width) || usageCornerRect(width);');
  assert.ok(freezeIndex > 0 && dockIndex > freezeIndex, '复用必须排在重新停靠之前');
  assert.match(position, /rememberUsageDockPlacement\(\{[\s\S]{0,200}bottom: dock\.bottom/, '首次停靠才记录落点');
  assert.match(injectSource, /dockPlacement: null,/, '停靠缓存只放内存，跨启动仍按当前布局停靠');
  const clear = pick('function clearUsagePopoverPos() {', 'function ensureUsagePopoverPos() {');
  assert.match(clear, /conversationUsage\.dockPlacement = null;/, '双击复位后重新停靠');
  const save = pick('function saveUsagePopoverPos(', 'function clearUsagePopoverPos() {');
  assert.match(save, /conversationUsage\.dockPlacement = null;/, '用户落点优先，停靠缓存作废');
});

test('开合设置只改布局，不重定位小窗', () => {
  const wire = pick('function wireUsageConfigMode(', '拖拽统一用 fixed 幽灵节点');
  const setMode = pick('var setMode = function (on) {', 'conversationUsage.setConfigMode = setMode;');
  assert.doesNotMatch(setMode, /positionUsagePopover/, '设置模式开关不碰位置');
  assert.doesNotMatch(setMode, /dockPlacement/, '设置模式开关不碰停靠缓存');
  assert.match(wire, /applyUsageLayout\(\);/, '只应用布局与显隐');
});

test('内容顶出视口后的上移写回停靠缓存，不会下一次重定位被拉回', () => {
  const keep = pick('function keepUsagePopoverInView() {', 'function wireUsagePopoverDrag(');
  assert.match(keep, /if \(frozen && frozen\.top == null\) \{/, '只处理贴底锚点');
  assert.match(keep, /conversationUsage\.dockPlacement = \{[\s\S]{0,200}top: top,/, '改成上移后的固定位置');
});

test('松手、调宽都记新落点，双击清空回到贴边', () => {
  assert.match(injectSource, /saveUsagePopoverPos\(conversationUsage\.dragLeft, conversationUsage\.dragTop\);\n\s*positionUsagePopover\(\);/,
    '拖动松手落盘再重定位');
  const resize = pick('function wireUsagePopoverResize(', '// 布局顺序：模块顺序与瓦片顺序各自落盘');
  assert.match(resize, /saveUsagePopoverPos\(conversationUsage\.dragLeft, conversationUsage\.dragTop\);/, '调宽后同样记落点');
  const drag = pick('function wireUsagePopoverDrag(', 'function wireUsagePopoverResize(');
  assert.match(drag, /clearUsagePopoverPos\(\);/, '双击清空落点');
  assert.doesNotMatch(drag, /localStorage\.removeItem\('wbs-usage-pop-pos-v2'\)/, '不再直接动旧键');
  assert.match(injectSource, /userPlaced: false,/, '「亲手摆过」只在本次会话有效，下次启动仍做压正文检查');
});

test('窗口尺寸变化会重新走一遍定位', () => {
  assert.match(injectSource, /listen\(window, 'resize', function \(\) \{ positionUsagePopover\(\); \}\);/, 'resize 触发重定位');
});

test('默认停靠按正文右侧留白收口，不留白才落角落且只占最小宽度', () => {
  const dockSource = pick('function usageContentRightEdge(', 'function usageOverlayRect(');
  const make = (viewWidth, viewHeight, rects) => {
    const box = {
      window: { innerWidth: viewWidth, innerHeight: viewHeight },
      conversationUsage: { surface: { conversation: rects.conv ? { getBoundingClientRect: () => rects.conv } : null } },
      usageSummaryHost: () => (rects.input ? { getBoundingClientRect: () => rects.input } : null),
      USAGE_POPOVER_MIN_WIDTH: 140,
    };
    vm.createContext(box);
    vm.runInContext(dockSource + '\nthis.dock = usageDockRect; this.corner = usageCornerRect; this.covers = usagePopoverCoversContent;', box);
    return box;
  };
  // 实测布局：视口 1440、输入区 468..1252、正文 479..1231，右侧只剩 166px 空白。
  const real = {
    input: { left: 468, right: 1252, top: 692, bottom: 826, width: 784, height: 134 },
    conv: { left: 479, right: 1231, top: -1281, bottom: 692, width: 752, height: 1974 },
  };
  const box = make(1440, 860, real);
  const dock = box.dock(300);
  assert.ok(dock, '右侧留白够最小宽度时必须停靠，不能退回角落');
  assert.strictEqual(dock.width, 187, '宽度收进留白：正文列右缘 1231，留白 187 就停 187');
  assert.strictEqual(dock.left, 1241, '贴在正文列右缘之外，不压正文');
  assert.ok(dock.left >= real.conv.right, '落点必须在正文右缘右侧');
  // 窗口再窄一点，右侧留白 100px：放不下最小宽度，退回角落且只占 140。
  const tight = make(1200, 860, {
    input: { left: 300, right: 1100, top: 692, bottom: 826, width: 800, height: 134 },
    conv: { left: 300, right: 1100, top: -100, bottom: 692, width: 800, height: 792 },
  });
  assert.strictEqual(tight.dock(300), null, '留白不足最小宽度时不硬停');
  const corner = tight.corner(300);
  assert.strictEqual(corner.width, 140, '角落是最后手段，只占最小宽度');
  assert.strictEqual(corner.left, 1200 - 140 - 12, '贴右缘落角');
  // 记忆落点判定：压住正文才算，贴边 24px 容差内不算。
  assert.strictEqual(box.covers(1191, 19, 240, 486), true, '旧默认位置（压住正文 40px）要被识别');
  assert.strictEqual(box.covers(1241, 19, 187, 486), false, '新的停靠位不能算压住正文');
  assert.strictEqual(box.covers(20, 19, 240, 486), false, '侧栏上的位置不算压正文');
});

test('主题样式面板绝不压住小窗（否则标题栏被面板吃掉，小窗拖不动）', () => {
  const rectSource = pick('function usageSliderConfigRect(', 'function positionUsageSliderConfig(');
  const make = (viewWidth, viewHeight) => {
    const box = { window: { innerWidth: viewWidth, innerHeight: viewHeight }, Math, isFinite };
    vm.createContext(box);
    vm.runInContext('function usageNumber(value) { var n = parseFloat(value); return isFinite(n) ? n : 0; }\n' +
      rectSource + '\nthis.rect = usageSliderConfigRect;', box);
    return box;
  };
  // 面板只给出 left/top/width，高度按传入值算；比较前补成完整矩形。
  const box4 = (r, height) => ({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + height });
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  // 常规布局：窗口停右侧留白带，面板只能在左边或右边，不能骑在窗口上。
  const wide = make(1440, 900);
  const pop = { left: 900, right: 1200, top: 300, bottom: 700 };
  const left = wide.rect(pop, { width: 1440, height: 900 }, 300, 420);
  assert.ok(!overlaps(box4(left, 420), pop), '面板与小窗不能相交');
  assert.ok(left.left + left.width <= pop.left, '左侧放得下就贴在左边');
  assert.strictEqual(left.width, 300, '空间够时按期望宽度显示');

  // 窗口拖到左边：左边没地方，翻到右侧，仍不重叠。
  const leftPop = { left: 120, right: 420, top: 300, bottom: 700 };
  const right = wide.rect(leftPop, { width: 1440, height: 900 }, 300, 420);
  assert.ok(!overlaps(box4(right, 420), leftPop), '翻到右侧后同样不能相交');
  assert.ok(right.left >= leftPop.right, '贴在窗口右缘外侧');

  // 窄视口两侧都塞不下：改到窗口下方，纵向完全避开标题栏。
  const narrow = make(520, 720);
  const narrowPop = { left: 40, right: 480, top: 200, bottom: 520 };
  const below = narrow.rect(narrowPop, { width: 520, height: 720 }, 300, 300);
  assert.ok(!overlaps(box4(below, 300), narrowPop), '两侧都窄时必须整块避开窗口');
  assert.ok(below.top >= narrowPop.bottom, '放在窗口下方，不盖标题栏');
  assert.ok(below.left >= 8 && below.left + below.width <= 520 - 8, '仍然留在视口内');

  // 短视口 + 高面板：不能为了塞进屏幕把面板顶到窗口上方去盖标题栏。
  const short = make(1440, 600);
  const shortPop = { left: 500, right: 800, top: 420, bottom: 580 };
  const side = short.rect(shortPop, { width: 1440, height: 600 }, 300, 560);
  assert.ok(!overlaps(box4(side, 560), shortPop), '纵向被夹紧也不能变成压住窗口');
});

// 「主题样式」面板的收放时机：挑的时候常驻，停下来才收，收哪一层看小窗当前状态。
// 这段是纯判定，用例直接跑函数，不依赖 DOM。
function settleSandbox() {
  const lifecycle = pick('var STYLE_PANEL_IDLE_MS', 'function clearStylePanelIdle(');
  const box = {};
  vm.createContext(box);
  vm.runInContext(
    'function usageNumber(value) { var n = Number(value); return Number.isFinite(n) ? n : 0; }\n' +
    lifecycle + '\nthis.decide = stylePanelSettleDecision; this.idleMs = STYLE_PANEL_IDLE_MS; this.leaveMs = STYLE_PANEL_LEAVE_MS;',
    box,
  );
  return box;
}

test('样式面板闲置判定：宽限期内与指针仍在面板上都不收', () => {
  const box = settleSandbox();
  assert.strictEqual(box.idleMs, 2800, '停止操作的判定阈值集中在一处');
  assert.strictEqual(box.leaveMs, 1200, '指针离开面板的收尾宽限期');
  assert.strictEqual(box.decide({ sinceTouch: 0, idleMs: box.idleMs }), 'wait', '刚点完样式不能收');
  assert.strictEqual(box.decide({ sinceTouch: 1200, idleMs: box.idleMs, hovered: true }), 'wait',
    '面板内的重绘会让 hover 闪断，宽限期内依旧不动');
  assert.strictEqual(box.decide({ sinceTouch: 9000, idleMs: box.idleMs, hovered: true }), 'wait',
    '指针还停在面板上只是没动，不算选完');
  assert.strictEqual(box.decide({ sinceTouch: 9000, idleMs: box.idleMs, focused: true }), 'wait',
    '焦点还在面板里（键盘操作）同样不收');
  assert.strictEqual(box.decide({ sinceTouch: 600, sinceLeave: 300, idleMs: box.idleMs, leaveMs: box.leaveMs }), 'wait',
    '刚离开面板还在宽限内，可能只是挪去点小窗');
  assert.strictEqual(box.decide({ sinceTouch: 600, sinceLeave: 1600, idleMs: box.idleMs, leaveMs: box.leaveMs }), 'hide-panel-and-window',
    '挑完把手挪走，离开满宽限期就算停止操作，不必再等一轮完整闲置');
});

test('样式面板闲置判定：停下来后按小窗状态决定只收面板还是连窗一起收', () => {
  const box = settleSandbox();
  const idle = { sinceTouch: 9000, idleMs: box.idleMs };
  assert.strictEqual(box.decide(Object.assign({ pinned: true }, idle)), 'hide-panel',
    '小窗钉住时只收面板，窗口留着');
  assert.strictEqual(box.decide(Object.assign({ popoverHovered: true }, idle)), 'hide-panel',
    '指针回到小窗上，只收面板');
  assert.strictEqual(box.decide(idle), 'hide-panel-and-window',
    '未钉住且指针不在小窗上，连小窗一起收（与闲置收起同一语义）');
});

test('样式面板生命周期接线：切换不收起、闲置才收、收起统一清计时器', () => {
  const open = pick('var STYLE_PANEL_IDLE_MS', 'function usageSettingsContains(');
  assert.match(open, /touchStylePanel\(\);/, '打开面板即开始计时，不会永远挂着');
  assert.match(open, /function settleUsageSliderConfig\(\)[\s\S]{0,1600}var untilIdle = Math\.max\(400, STYLE_PANEL_IDLE_MS - sinceTouch\);[\s\S]{0,200}scheduleStylePanelIdle\(Math\.min\(untilIdle, untilLeave\)\)/, 'hover 未散时只延后，不做“按一下就消失”');
  assert.match(open, /decision === 'hide-panel-and-window'[\s\S]{0,160}setUsageDetailOpen\(false, \{ preservePinned: true \}\)/, '整窗收起时保留钉住选择');
  assert.match(open, /if \(conversationUsage\.setConfigMode\) conversationUsage\.setConfigMode\(false\)/, '只收面板时顺手退出设置模式');
  const hide = pick('function hideUsageSliderConfig() {', 'function settleUsageSliderConfig() {');
  assert.match(hide, /clearStylePanelIdle\(\);/, '统一出口先清计时器，避免残留计时收掉下一次打开的面板');
  const wire = pick('function wireUsageConfigMode(', '拖拽统一用 fixed 幽灵节点');
  assert.match(wire, /\['pointerdown', 'pointermove', 'click', 'wheel', 'keydown'\]\.forEach/, '面板内任何操作都算“还在挑”');
  assert.match(wire, /stylePanelMarkAt = Date\.now\(\);\s*touchStylePanel\(\);[\s\S]{0,120}setWbsUsagePref\('sliderStyle'/, '切换样式把倒计时推后，连续比样式不会被收');
  assert.match(wire, /listen\(sliderConfig, 'pointerleave', function \(\) \{\s*(?:conversationUsage\.stylePanelHovered = false;\s*)?conversationUsage\.stylePanelLeftAt = Date\.now\(\);\s*scheduleStylePanelIdle\(STYLE_PANEL_LEAVE_MS\);/, '离开面板才进入收尾倒计时');
  // 悬停用自己维护的标记，不读 :hover：换样式会整块重写面板 innerHTML，
  // 指针下的节点被换掉后 :hover 恒为 false，会把「挑到一半停手」判成已离开。
  assert.match(wire, /conversationUsage\.stylePanelHovered = true;/, '指针进面板打上悬停标记');
  assert.match(open, /hovered: !!conversationUsage\.stylePanelHovered/, '收尾判定读悬停标记而不是 :hover');
  assert.match(wire, /sliderConfig\.contains\(event\.target\)\) return;[\s\S]{0,400}hideUsageSliderConfig\(\);/, '点页面空白处仍照旧收起，不影响页面本身操作');
  assert.match(wire, /conversationUsage\.configuring && usageSettingsContains\(event\.target\)\) return;/, '设置模式下小窗内的任何操作（拖模块、拖瓦片、拖窗口、点滑条）都不在按下时收起面板');
  assert.match(open, /conversationUsage\.configuring &&\s*\(conversationUsage\.interacting \|\|/, '设置模式下拖动模块、瓦片或窗口期间不按「已离开面板」收尾');
});

// ── 位置异常的回归用例 ─────────────────────────────────────────────
// 真正跑 positionUsagePopover：用桩替换落点来源与停靠矩形，验证「同一视口内
// 只停靠一次」「用户落点不受内容高度影响」「旧落点只判一次且判否就清掉」。
const placementSource = [
  pick('function usageNumber(value) {', 'function formatUsageTokens('),
  pick('function clampUsagePopover(', 'function usageViewportSize()'),
  pick('function usageViewportSize() {', 'function positionUsagePopover() {'),
  pick('function positionUsagePopover() {', 'function keepUsagePopoverInView()'),
].join('\n');

function positionBox(options) {
  const state = { base: null, dock: null, corner: null, overlay: null, covers: false, cleared: 0 };
  const box = {
    window: { innerWidth: options.vw || 1440, innerHeight: options.vh || 900 },
    conversationUsage: {
      popover: { hidden: false, offsetHeight: options.height || 360, style: {} },
      launcher: {
        parentNode: {},
        getBoundingClientRect: () => ({ left: 1200, top: 800, right: 1240, bottom: 840, width: 40, height: 40 }),
      },
      pos: options.pos || null,
      posLoaded: true,
      posChecked: false,
      userPlaced: !!options.userPlaced,
      dockPlacement: null,
      dragLeft: null,
      dragTop: null,
      interacting: false,
    },
    state,
    usagePopoverWidth: () => 300,
    scaledUsagePopoverPos: () => state.base,
    usagePopoverCoversContent: () => state.covers,
    usageDockRect: () => state.dock,
    usageCornerRect: () => state.corner,
    usageOverlayRect: () => state.overlay,
    usageToolbarHost: () => null,
    clearUsagePopoverPos: () => {
      state.cleared++;
      state.base = null;
      box.conversationUsage.pos = null;
      box.conversationUsage.dragLeft = null;
      box.conversationUsage.dragTop = null;
      box.conversationUsage.dockPlacement = null;
    },
  };
  vm.createContext(box);
  vm.runInContext(placementSource + '\nthis.position = positionUsagePopover;', box);
  return box;
}

test('新建或切换会话沿用首次停靠位，同一视口内不按新正文矩形重算', () => {
  const box = positionBox({ vw: 1440, vh: 900 });
  box.state.dock = { left: 1241, width: 187, bottom: 100, maxHeight: 700 };
  box.position();
  const style = box.conversationUsage.popover.style;
  assert.strictEqual(style.left, '1241px');
  assert.strictEqual(style.top, 'auto');
  assert.strictEqual(style.bottom, '100px');
  assert.strictEqual(box.conversationUsage.dockPlacement.left, 1241, '首次停靠记下落点');

  // 新建会话：正文为空，正文右缘退回输入区，重算会换一个 left；有缓存必须原地不动。
  box.state.dock = { left: 900, width: 300, bottom: 100, maxHeight: 700 };
  box.position();
  assert.strictEqual(style.left, '1241px', '切会话沿用当前停靠位');
  assert.strictEqual(box.conversationUsage.dockPlacement.left, 1241, '缓存不被新矩形覆盖');

  // 视口变化后才重新停靠。
  box.window.innerWidth = 1000;
  box.window.innerHeight = 700;
  box.position();
  assert.strictEqual(style.left, '900px', '视口变化后按新布局重新停靠');
  assert.strictEqual(box.conversationUsage.dockPlacement.vw, 1000);
});

test('用户落点不受会话切换与设置面板高度影响，不再重判压正文', () => {
  const box = positionBox({ vw: 1440, vh: 900, pos: { left: 900, top: 300, vw: 1440, vh: 900, origin: 'user' } });
  box.state.base = { left: 900, top: 300 };
  box.state.dock = { left: 1241, width: 187, bottom: 100, maxHeight: 700 };
  box.position();
  const style = box.conversationUsage.popover.style;
  assert.strictEqual(style.left, '900px');
  assert.strictEqual(style.top, '300px');

  // 开合设置把面板撑高；旧规则会在这里判成「压住正文」把窗口弹到停靠位。
  box.conversationUsage.popover.offsetHeight = 520;
  box.state.covers = true;
  box.position();
  assert.strictEqual(style.left, '900px', '用户落点不能被重新判否');
  assert.strictEqual(style.top, '300px');
  assert.strictEqual(box.state.cleared, 0, '用户落点不能被清掉');
});

test('无来源的旧落点只判一次，判否后本次运行不再使用，也不会下一拍跳回来', () => {
  const box = positionBox({ vw: 1440, vh: 900, pos: { left: 700, top: 600, vw: 1440, vh: 900, origin: '' } });
  box.state.base = { left: 700, top: 600 };
  box.state.dock = { left: 1241, width: 187, bottom: 100, maxHeight: 700 };
  box.state.covers = true;
  box.position();
  const style = box.conversationUsage.popover.style;
  assert.strictEqual(style.left, '1241px', '压正文的旧落点回到停靠位');
  assert.strictEqual(box.conversationUsage.posRejected, true, '判否标记只影响本次运行');
  assert.strictEqual(box.state.cleared, 0, '记录留在存储里，不能因为一次内容变高就永久删掉');

  // 内容变矮/换了会话，判定可能翻成「不压」：校验只做一次，位置不能再跳。
  box.state.covers = false;
  box.conversationUsage.popover.offsetHeight = 300;
  box.position();
  assert.strictEqual(style.left, '1241px', '不会跳回旧落点');
  assert.strictEqual(box.conversationUsage.posChecked, true, '只判一次');
});

test('落点记录带来源，读回时不把新记录的来源写丢', () => {
  const store = new Map([['wbs-usage-pop-pos-v2', '10,20'], ['wbs-usage-pop-pos-v3', null]]);
  const writes = [];
  const box = {
    window: { innerWidth: 1707, innerHeight: 912 },
    conversationUsage: { pos: null, posLoaded: false, dockPlacement: { left: 1 } },
    localStorage: {
      getItem: (key) => (store.get(key) == null ? null : store.get(key)),
      setItem: (key, value) => { writes.push([key, value]); store.set(key, value); },
      removeItem: (key) => { store.delete(key); },
    },
    USAGE_POP_POS_KEY: 'wbs-usage-pop-pos-v3',
    USAGE_POP_POS_LEGACY_KEY: 'wbs-usage-pop-pos-v2',
  };
  const source = [
    pick('function usageNumber(value) {', 'function formatUsageTokens('),
    pick('function saveUsagePopoverPos(', 'function clampUsagePopover('),
  ].join('\n');
  vm.createContext(box);
  vm.runInContext(source + '\nthis.save = saveUsagePopoverPos; this.ensure = ensureUsagePopoverPos; this.clear = clearUsagePopoverPos;', box);

  // v2 迁移：只补视口尺寸，来源留空（下次启动继续做一次压正文校验）。
  const migrated = box.ensure();
  assert.deepStrictEqual({ left: migrated.left, top: migrated.top, origin: migrated.origin }, { left: 10, top: 20, origin: '' });
  assert.strictEqual(store.get('wbs-usage-pop-pos-v3'), '10,20,1707,912');
  assert.strictEqual(store.has('wbs-usage-pop-pos-v2'), false);

  // 新记录带 user：再读一次不能把它改回四段。
  box.conversationUsage.posLoaded = false;
  box.save(900, 300);
  assert.strictEqual(store.get('wbs-usage-pop-pos-v3'), '900,300,1707,912,user');
  assert.strictEqual(box.conversationUsage.dockPlacement, null, '用户落点接管后停靠缓存作废');
  box.conversationUsage.posLoaded = false;
  const kept = box.ensure();
  assert.strictEqual(kept.origin, 'user');
  assert.ok(!writes.some(([, value]) => value === '900,300,1707,912'), '读回不能丢掉来源标记');

  // 四段 v3（旧版本拖动/调宽写的）也按用户落点处理：升级后不再被反复判否。
  store.set('wbs-usage-pop-pos-v3', '500,200,1707,912');
  box.conversationUsage.posLoaded = false;
  const oldV3 = box.ensure();
  assert.strictEqual(oldV3.origin, 'user', '四段 v3 记录来自拖动落盘');
  assert.strictEqual(store.get('wbs-usage-pop-pos-v3'), '500,200,1707,912', '不必改写存储');
});
