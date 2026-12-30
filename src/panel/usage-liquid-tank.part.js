    // ===== 液面计：Canvas 2D 液面层 + DOM 气泡 / 刻度 / 光束 =====
    // 液面逐帧绘制：三层视差波浪 + 深度衰减 + 贴壁弯月面 + 液面下软边亮带；
    // 满档时液面辉光抬升，并从罐底升一道涌浪到液面。液面不画整条白线。
    var USAGE_TANK_TAU = Math.PI * 2;
    var USAGE_TANK_LAYERS = [
      { base: -2.4, amp: [1.5, 0.8], lam: [62, 33], spd: [6, -3.5], ph: [0.3, 1.9], a: 0.8, pale: 0.46 },
      { base: -1.1, amp: [2.1, 1.0], lam: [46, 27], spd: [10.5, 5.5], ph: [2.1, 0.7], a: 0.88, pale: 0.24 },
      { base: 0, amp: [2.7, 1.3], lam: [38, 21], spd: [15.5, -8], ph: [4.0, 2.6], a: 1, pale: 0 }
    ];
    var USAGE_TANK_DEPTH = 0.58;      // 液柱底部的压暗比例
    var USAGE_TANK_MENISCUS = 1.6;    // 贴壁弯月面上爬的像素
    var USAGE_TANK_BAND = 0.16;       // 液面下软边亮带的强度
    var USAGE_TANK_WHITE = [255, 255, 255];
    var USAGE_TANK_DEEP = [4, 10, 26];
    var USAGE_TANK_FALLBACK_RGB = [77, 107, 254]; // 主题缺液体色时的兜底
    var USAGE_TANK_IDLE_SPEED = 0.55; // 空闲常流速度：模型不运行时液面也缓慢推进
    // 液内暗涌：两层水面下的柔光带，depth 是占液柱深度的比例，spd 为负表示反向流。
    var USAGE_TANK_FLOW = [
      { depth: 0.30, amp: 1.4, lam: 34, spd: 9, ph: 0.8, width: 7, alpha: 0.085 },
      { depth: 0.58, amp: 1.1, lam: 46, spd: -5.5, ph: 2.9, width: 9, alpha: 0.05 }
    ];
    var USAGE_TANK_GLINTS = [[24, 16, 2, 2.4, 0], [62, 28, 3, 2.7, -0.7], [38, 40, 2, 3.0, -1.4], [72, 52, 3.5, 2.5, -0.3], [30, 64, 2.5, 3.3, -1.9]];
    // 气泡：16 颗、直径 2.2~5.8px，横跨整幅宽度分层分布；确定性生成，重建不换位。
    // 每行 [左%, 起点底%, 直径px, 上浮时长s, 延迟s, 摆动px, 摆动时长s, 摆动延迟s, 亮度]
    var USAGE_TANK_BUBBLES = (function () {
      var rows = [];
      for (var i = 0; i < 16; i++) {
        var x = 6 + ((i * 37) % 80);
        var y = 2 + ((i * 53) % 34);
        var size = Math.round((2.2 + ((i * 29) % 11) * 0.36) * 10) / 10;
        var dur = Math.round((3.8 + ((i * 17) % 13) * 0.24) * 10) / 10;
        var delay = Math.round(-((i * 31) % 53) * 0.11 * 100) / 100;
        var sway = Math.round((1.2 + ((i * 13) % 9) * 0.35) * 10) / 10;
        var swayDur = Math.round((1.6 + ((i * 7) % 9) * 0.16) * 10) / 10;
        var swayDelay = Math.round(-((i * 23) % 17) * 0.09 * 100) / 100;
        var opacity = Math.round((0.62 + ((i * 11) % 7) * 0.05) * 100) / 100;
        rows.push([x, y, size, dur, delay, sway, swayDur, swayDelay, opacity]);
      }
      return rows;
    })();
    var USAGE_TANK_MARKS = [25, 50, 75, 100];
    function buildUsageLiquidTank(bar) {
      bar.textContent = '';
      conversationUsage.tankBubbleNodes = [];
      conversationUsage.tankBubbleBase = [];
      conversationUsage.tankBubbleMeta = [];
      conversationUsage.tankBubbleRise = [];
      conversationUsage.tankGlintNodes = [];
      conversationUsage.tankGlintTops = [];
      conversationUsage.boilAnimCache = null;
      conversationUsage.tankCanvas = null;
      conversationUsage.tankH = 0;
      conversationUsage.tankColorKey = '';
      bar.appendChild(el('i', 'wbs-session-usage-hero-bar-fill'));
      // 液面层：整罐一张 canvas，尺寸按容器与 DPR 自适应，由 usageTankDraw 逐帧重画。
      var liquid = document.createElement('canvas');
      liquid.className = 'wbs-session-usage-hero-bar-liquid';
      liquid.setAttribute('aria-hidden', 'true');
      bar.appendChild(liquid);
      conversationUsage.tankCanvas = liquid;
      var win = el('i', 'wbs-session-usage-hero-bar-window');
      var inner = el('i', 'wbs-session-usage-hero-bar-window-inner');
      inner.appendChild(el('i', 'wbs-session-usage-hero-bar-heat'));
      for (var g = 0; g < USAGE_TANK_GLINTS.length; g++) {
        var d = el('i', 'wbs-session-usage-hero-bar-glint');
        d.style.left = USAGE_TANK_GLINTS[g][0] + '%';
        d.style.top = USAGE_TANK_GLINTS[g][1] + '%';
        d.style.width = USAGE_TANK_GLINTS[g][2] + 'px';
        d.style.height = USAGE_TANK_GLINTS[g][2] + 'px';
        d.style.animationDuration = USAGE_TANK_GLINTS[g][3] + 's';
        d.style.animationDelay = USAGE_TANK_GLINTS[g][4] + 's';
        // 记下高程：露到水面以上的高光点在沸腾循环里按帧关掉。
        conversationUsage.tankGlintNodes.push(d);
        conversationUsage.tankGlintTops.push(USAGE_TANK_GLINTS[g][1] / 100);
        inner.appendChild(d);
      }
      var bubbles = el('i', 'wbs-session-usage-hero-bar-bubbles');
      for (var b = 0; b < USAGE_TANK_BUBBLES.length; b++) {
        var bb = USAGE_TANK_BUBBLES[b];
        var node = el('i', 'wbs-session-usage-hero-bar-bubble');
        node.style.left = bb[0] + '%';
        node.style.bottom = bb[1] + '%';
        node.style.width = bb[2] + 'px';
        node.style.height = bb[2] + 'px';
        node.style.setProperty('--wbs-bubble-dur', bb[3] + 's');
        node.style.setProperty('--wbs-bubble-delay', bb[4] + 's');
        node.style.setProperty('--wbs-bubble-sway', bb[5] + 'px');
        node.style.setProperty('--wbs-bubble-sway-dur', bb[6] + 's');
        node.style.setProperty('--wbs-bubble-sway-delay', bb[7] + 's');
        node.style.setProperty('--wbs-bubble-opacity', String(bb[8]));
        node.setAttribute('data-bubble-from', String(bb[1]));
        node.setAttribute('data-bubble-size', String(bb[2]));
        // 小气泡给一点景深模糊，避免一排同样锐利的圆点。
        if (bb[2] < 2.4) node.style.setProperty('--wbs-bubble-blur', '.4px');
        // 行程由当前液位决定，首次渲染前先给一个保守值，renderUsageHeroBar 会立即重算。
        node.style.setProperty('--wbs-bubble-rise', '24px');
        // 鼓出水面的高度只跟气泡本身大小有关，建节点时写死一次，拖动时不必逐帧重写。
        var bubbleSize = bb[2];
        node.style.setProperty('--wbs-bubble-poke', (bubbleSize * 0.85 + 1).toFixed(1) + 'px');
        node.appendChild(el('i'));
        conversationUsage.tankBubbleNodes.push(node);
        conversationUsage.tankBubbleBase.push(bb[8]);
        conversationUsage.tankBubbleMeta.push({ from: bb[1], size: bubbleSize });
        bubbles.appendChild(node);
      }
      inner.appendChild(bubbles);
      win.appendChild(inner);
      bar.appendChild(win);
      var beam = el('div', 'wbs-session-usage-hero-bar-beam');
      beam.appendChild(el('i'));
      bar.appendChild(beam);
      for (var k = 0; k < USAGE_TANK_MARKS.length; k++) {
        var mk = el('i', 'wbs-session-usage-hero-bar-mark');
        mk.setAttribute('data-usage-mark', String(k));
        mk.style.bottom = USAGE_TANK_MARKS[k] + '%';
        bar.appendChild(mk);
      }
    }
    // 上下文里的数字与会话指标共用一套滚字：只滚真正变了的那一位，旧数向上滚出、
    // 新数从下面滚进，数值回落也走同一方向。原先的三列竖带已删除：竖带靠 transform
    // 位移，会和主题的渐变文字遮罩打架（数字整段消失，只剩百分号），回落时还会反向滚。
    function usageRollContextText(node, next) {
      if (!node) return;
      var text = next === null || next === undefined || next === '' ? '—' : String(next);
      var prev = node._wbsStatText;
      if (prev === text) return;
      node._wbsStatText = text;
      // 首次赋值、从占位符回来、或用户关了动效时直接落字，不做滚字。
      if (!usageStatMotionEnabled() || prev === undefined || prev === '' || prev === '—') {
        usageMessageSetText(node, text);
        return;
      }
      usageStatRollText(node, prev, text);
    }
