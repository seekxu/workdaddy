    // ===== 液面层：Canvas 2D 逐帧绘制 =====
    // 只在面板可见、窗口有焦点、动效开启时跑循环；窗口隐藏或失焦立即停，下一次渲染再拉起。
    function usageTankParseColor(text) {
      var t = String(text || '').trim();
      var m = t.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
      if (m) {
        var h = m[1];
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        var n = parseInt(h, 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      }
      m = t.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
      if (m) return [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3])];
      return null;
    }
    function usageTankMix(a, b, t) {
      return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
    }
    function usageTankRgba(c, alpha) {
      return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + alpha + ')';
    }
    // 液体本色跟档位与主题走：只在档位 class、宿主深浅色或所选主题样式变化时重读一次计算样式。
    function usageTankLiquid(hero) {
      var st = conversationUsage;
      var rootEl = document.documentElement;
      // 缓存键必须带上当前主题样式：只认宿主深浅色的话，切到另一套主题后液体会一直停在
      // 第一次画出来的颜色（默认 DeepSeek 蓝），与胶囊、顶部光束对不上。
      var key = (hero ? hero.className : '') + '|' + (rootEl ? rootEl.getAttribute('data-wbs-theme-id') : '') +
        '|' + (rootEl ? rootEl.className : '') + '|' + (document.body ? document.body.getAttribute('data-vscode-theme-name') : '') +
        '|' + (rootEl ? rootEl.getAttribute('data-wbs-theme-accent') : '');
      if (st.tankColorKey === key && st.tankColor) return st.tankColor;
      var text = '';
      try { text = window.getComputedStyle(hero).getPropertyValue('--wbs-usage-liquid'); } catch (_) {}
      st.tankColor = usageTankParseColor(text) || USAGE_TANK_FALLBACK_RGB;
      st.tankColorKey = key;
      return st.tankColor;
    }
    function usageTankEdge(L, x, t, ampK, waterY, w, men, burst, xb) {
      var y = waterY + L.base +
        L.amp[0] * ampK * Math.sin(USAGE_TANK_TAU * ((x - L.spd[0] * t) / L.lam[0]) + L.ph[0]) +
        L.amp[1] * ampK * Math.sin(USAGE_TANK_TAU * ((x - L.spd[1] * t) / L.lam[1]) + L.ph[1]);
      y -= men * (Math.exp(-x / 3.4) + Math.exp(-(w - x) / 3.4));
      if (burst > 0.001) { var dx = (x - xb) / 10; y -= 3.4 * burst * Math.exp(-dx * dx); }
      return y;
    }
    function usageTankTracePath(ctx, L, t, ampK, waterY, w, h, men, burst, xb) {
      var x;
      ctx.beginPath();
      ctx.moveTo(-2, h + 2);
      for (x = -2; x <= w + 2; x += 0.5) ctx.lineTo(x, usageTankEdge(L, x, t, ampK, waterY, w, men, burst, xb));
      ctx.lineTo(w + 2, h + 2);
      ctx.closePath();
    }
    function usageTankTraceLine(ctx, L, t, ampK, waterY, w, men, burst, xb, dy) {
      var x, y;
      ctx.beginPath();
      for (x = -2; x <= w + 2; x += 0.5) {
        y = usageTankEdge(L, x, t, ampK, waterY, w, men, burst, xb) + dy;
        if (x === -2) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
    }
    // 液内暗涌：水面以下两道更慢的柔光带沿各自方向缓慢推进，裁在液体里只提亮一截，
    // 让静止的液柱也有体积在流动的层次，不抢液面与气泡的戏。
    function usageTankFlow(ctx, t, waterY, w, h, col, boil) {
      var depth = h - waterY;
      if (depth < 16) return;
      for (var i = 0; i < USAGE_TANK_FLOW.length; i++) {
        var F = USAGE_TANK_FLOW[i];
        var y0 = waterY + depth * F.depth;
        if (y0 > h + 4) continue;
        ctx.beginPath();
        for (var x = -2; x <= w + 2; x += 1) {
          var y = y0 + F.amp * Math.sin(USAGE_TANK_TAU * ((x - F.spd * t) / F.lam) + F.ph);
          if (x === -2) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.lineWidth = F.width;
        ctx.lineCap = 'round';
        ctx.strokeStyle = usageTankRgba(usageTankMix(col, USAGE_TANK_WHITE, 0.6), (F.alpha * (0.9 + 0.5 * boil)).toFixed(3));
        ctx.stroke();
      }
      ctx.lineCap = 'butt';
    }
    // 液面流光：一团很淡的软光贴着水面来回滑动，经过处把液面下方提亮一截，
    // 用 ping-pong 折返而不是循环跳变，两端不会突然闪一下。
    function usageTankSheen(ctx, t, waterY, w, h, boil) {
      var depth = h - waterY;
      if (depth < 14) return;
      var p = (t * 0.26) % 2;
      if (p > 1) p = 2 - p;
      var sx = -10 + p * (w + 20);
      var sy = waterY + Math.min(16, depth * 0.32);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.scale(1, 0.42);
      var g = ctx.createRadialGradient(0, 0, 0, 0, 0, 22);
      g.addColorStop(0, 'rgba(255,255,255,' + (0.16 + 0.08 * boil).toFixed(3) + ')');
      g.addColorStop(0.5, 'rgba(255,255,255,' + (0.06 + 0.03 * boil).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, 22, 0, USAGE_TANK_TAU);
      ctx.fill();
      ctx.restore();
    }
    function usageTankDraw(bar, hero) {
      var st = conversationUsage;
      var cv = st.tankCanvas;
      if (!cv || !cv.isConnected) return;
      var w = bar.clientWidth, h = bar.clientHeight;
      if (!(w > 2) || !(h > 2)) return;
      // 罐体尺寸每帧在绘制开头量一次并记下来：沸腾循环与拖动写液位都读这份缓存，
      // 不会在写完样式后再读 clientHeight 触发强制同步回流。
      st.tankH = h;
      st.tankW = w;
      var dpr = Math.min(3, window.devicePixelRatio || 1);
      var pw = Math.round(w * dpr), ph = Math.round(h * dpr);
      if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
      var ctx = cv.__wbsCtx || (cv.__wbsCtx = cv.getContext('2d'));
      if (!ctx) return;
      var col = usageTankLiquid(hero);
      var t = st.tankTime || 0;
      var boil = st.boil || 0;
      var burst = st.tankBurst || 0;
      var waterY = h * (1 - Math.max(0, Math.min(1, usageLevelShown())));
      // 空闲常流也保留 1.15 的波幅基线，肉眼能看出液面在缓慢起伏；运行时再按沸腾与冲刷抬高。
      var ampK = 1.15 + 0.85 * boil + 1.5 * (st.slosh || 0) + 0.9 * burst;
      var men = USAGE_TANK_MENISCUS * (1 + 0.5 * boil);
      var xb = w * Math.max(0, Math.min(1, (st.tankBurstAge || 0) / 0.5));
      var i, L, g, tint;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      // 后→前逐层铺液体：远层更淡更透，近层最浓，压出三层视差。
      for (i = 0; i < USAGE_TANK_LAYERS.length; i++) {
        L = USAGE_TANK_LAYERS[i];
        usageTankTracePath(ctx, L, t, ampK, waterY, w, h, men, burst, xb);
        g = ctx.createLinearGradient(0, waterY - 4, 0, h);
        if (i === USAGE_TANK_LAYERS.length - 1) {
          g.addColorStop(0, usageTankRgba(usageTankMix(col, USAGE_TANK_WHITE, 0.24), 0.98));
          g.addColorStop(0.08, usageTankRgba(usageTankMix(col, USAGE_TANK_WHITE, 0.12), 0.99));
          g.addColorStop(0.22, usageTankRgba(usageTankMix(col, USAGE_TANK_WHITE, 0.03), 1));
          g.addColorStop(0.5, usageTankRgba(col, 1));
          g.addColorStop(1, usageTankRgba(usageTankMix(col, USAGE_TANK_DEEP, USAGE_TANK_DEPTH), 1));
        } else {
          tint = usageTankMix(col, USAGE_TANK_WHITE, L.pale);
          g.addColorStop(0, usageTankRgba(tint, L.a));
          g.addColorStop(1, usageTankRgba(usageTankMix(tint, USAGE_TANK_DEEP, 0.30), L.a));
        }
        ctx.fillStyle = g;
        ctx.fill();
      }

      var front = USAGE_TANK_LAYERS[USAGE_TANK_LAYERS.length - 1];
      ctx.save();
      usageTankTracePath(ctx, front, t, ampK, waterY, w, h, men, burst, xb);
      ctx.clip();
      // 液面下的软边亮带：三道由宽到窄的描边叠出软边，不留一条硬边色带。
      usageTankTraceLine(ctx, front, t, ampK, waterY, w, men, burst, xb, 4.2);
      ctx.lineWidth = 10; ctx.strokeStyle = 'rgba(255,255,255,' + (USAGE_TANK_BAND * 0.22) + ')'; ctx.stroke();
      ctx.lineWidth = 5.5; ctx.strokeStyle = 'rgba(255,255,255,' + (USAGE_TANK_BAND * 0.30) + ')'; ctx.stroke();
      ctx.lineWidth = 2.2; ctx.strokeStyle = 'rgba(255,255,255,' + (USAGE_TANK_BAND * 0.38) + ')'; ctx.stroke();
      // 液内暗涌与液面流光：常流的基础层次，空闲时也随 tankTime 缓慢推进。
      usageTankFlow(ctx, t, waterY, w, h, col, boil);
      usageTankSheen(ctx, t, waterY, w, h, boil);
      // 满档涌浪：从罐底升到液面的一道软光。
      if (burst > 0.001) {
        var p = Math.min(1, (st.tankBurstAge || 0) / 0.42);
        var sy = h - (h - waterY) * (1 - (1 - p) * (1 - p));
        var sg = ctx.createLinearGradient(0, sy - 10, 0, sy + 10);
        sg.addColorStop(0, 'rgba(255,255,255,0)');
        sg.addColorStop(0.5, 'rgba(255,255,255,' + (0.22 * burst) + ')');
        sg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = sg;
        ctx.fillRect(0, sy - 10, w, 20);
      }
      ctx.restore();
      // 满档：贴着液面的一层辉光，不再加亮液面线。
      if (burst > 0.001) {
        usageTankTraceLine(ctx, front, t, ampK, waterY, w, men, burst, xb, -1.5);
        ctx.lineWidth = 12; ctx.strokeStyle = 'rgba(255,255,255,' + (0.10 * burst) + ')'; ctx.stroke();
        ctx.lineWidth = 6; ctx.strokeStyle = 'rgba(255,255,255,' + (0.16 * burst) + ')'; ctx.stroke();
      }
      // 只留贴壁的弯月面边缘光，液面不画整条白线。
      var lg = ctx.createLinearGradient(0, 0, w, 0);
      lg.addColorStop(0, 'rgba(255,255,255,.62)');
      lg.addColorStop(0.09, 'rgba(255,255,255,0)');
      lg.addColorStop(0.91, 'rgba(255,255,255,0)');
      lg.addColorStop(1, 'rgba(255,255,255,.62)');
      usageTankTraceLine(ctx, front, t, ampK, waterY, w, men, burst, xb, 0.3);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = lg;
      ctx.stroke();
    }
    function usageTankBar() {
      var bar = usageBoilBar();
      if (!bar || !bar.isConnected) return null;
      var pop = bar.closest ? bar.closest('.wbs-session-usage-popover') : null;
      if (pop && pop.hidden) return null;
      return bar;
    }
    // 液体的活力档：运行时、拖动、沸腾、冲刷、满档或液位过渡时为 true，
    // 决定波浪抬幅加速与气泡 / 热光 / 光束 / 涟漪这些沸腾装饰是否放开；
    // 空闲时为 false，但液体本身仍然常流，不再定格静帧。
    function usageTankEnergetic() {
      var st = conversationUsage;
      if (usageBoilRunning()) return true;
      if (usageDragLevel() !== null) return true;
      if ((st.boil || 0) > 0.002 || (st.slosh || 0) > 0.002) return true;
      if (st.tankBurstAt >= 0 || (st.tankBurst || 0) > 0.002) return true;
      if (Math.abs((st.levelShown || 0) - (st.heroLevel || 0)) > 0.0005) return true;
      return false;
    }
    // 常流速度：空闲按 USAGE_TANK_IDLE_SPEED 缓慢推进，运行时回到 1，沸腾与冲刷再往上抬。
    function usageTankSpeed() {
      var st = conversationUsage;
      var awake = usageBoilRunning() || usageDragLevel() !== null;
      return USAGE_TANK_IDLE_SPEED + (1 - USAGE_TANK_IDLE_SPEED) * (awake ? 1 : 0) +
        0.9 * (st.boil || 0) + 0.55 * (st.slosh || 0);
    }
    function usageTankFrame(ts) {
      var st = conversationUsage;
      // 重新注入后旧代 rAF 循环必须自退：否则旧闭包会继续往新面板的液罐上写
      // class/变量，把新面板的气泡与液面状态覆盖掉。
      if (WBS_USAGE_GENERATION !== window.__wbsUsageGeneration) {
        st.tankRaf = 0;
        st.tankTs = 0;
        st.tankBeat = 0;
        return;
      }
      st.tankBeat = ts;
      var bar = usageTankBar();
      if (!bar || st.tankBlurred || document.hidden || !usageStatMotionEnabled()) {
        st.tankRaf = 0;
        st.tankTs = 0;
        st.tankBeat = 0;
        return;
      }
      // 模块被折叠或面板不可见时液罐量不到尺寸：停掉循环，展开时再拉起。
      if (!(bar.clientWidth > 2) || !(bar.clientHeight > 2)) {
        st.tankRaf = 0;
        st.tankTs = 0;
        st.tankBeat = 0;
        return;
      }
      var dt = st.tankTs ? Math.min(50, ts - st.tankTs) : 16;
      st.tankTs = ts;
      // 空闲也常流：tankTime 一直推进，速度由活力档决定，模型停下后液面不会僵住。
      st.tankTime = (st.tankTime || 0) + (dt / 1000) * usageTankSpeed();
      var hero = bar.closest ? bar.closest('[data-usage-section="context"]') : null;
      // 满档只爆发一次：液面辉光抬升 + 一道涌浪，约 600ms 衰减完。
      var full = !!(hero && hero.classList.contains('is-full'));
      if (full && !st.tankWasFull) { st.tankBurstAt = ts; st.tankBurstAge = 0; st.tankBurst = 0.001; }
      st.tankWasFull = full;
      if (st.tankBurstAt >= 0) {
        var e = (st.tankBurstAge || 0) + dt / 1000;
        st.tankBurstAge = e;
        st.tankBurst = e < 0.08 ? e / 0.08 : Math.exp(-(e - 0.08) / 0.26);
        if (e > 1.2) { st.tankBurst = 0; st.tankBurstAt = -1; st.tankBurstAge = 0; }
      }
      usageTankDraw(bar, hero);
      st.tankRaf = requestAnimationFrame(usageTankFrame);
    }
    function usageKickTank() {
      var st = conversationUsage;
      if (WBS_USAGE_GENERATION !== window.__wbsUsageGeneration) return;
      if (!st.tankBound) {
        st.tankBound = true;
        window.addEventListener('blur', function () { st.tankBlurred = true; });
        window.addEventListener('focus', function () { st.tankBlurred = false; usageKickTank(); });
        document.addEventListener('visibilitychange', usageKickTank);
      }
      var bar = usageTankBar();
      if (!bar) return;
      var hero = bar.closest ? bar.closest('[data-usage-section="context"]') : null;
      // 动效关闭、窗口隐藏或失焦：只画一帧静帧，不起循环。
      if (st.tankBlurred || document.hidden || !usageStatMotionEnabled()) {
        usageTankDraw(bar, hero);
        return;
      }
      // 循环里一旦抛错，rAF 句柄会一直留着；按心跳判定它已经死了就重新拉起。
      var nowMs = (window.performance && performance.now) ? performance.now() : Date.now();
      if (st.tankRaf && (!st.tankBeat || nowMs - st.tankBeat > 800)) {
        st.tankRaf = 0;
        st.tankTs = 0;
        st.tankBeat = 0;
      }
      if (!st.tankRaf) { st.tankTs = 0; st.tankRaf = requestAnimationFrame(usageTankFrame); }
    }
    // 液位写入口：拖动时由指针的连续位置写入小数液位，其余时候写目标档位。
    // 内流层与热光的高度、气泡到水面的行程都按同一个数走，三者不会互相打架。
    function usageSetHeroLevel(level) {
      var bar = usageBoilBar();
      if (!bar) return;
      var value = Math.max(0, Math.min(1, usageNumber(level)));
      var tankH = conversationUsage.tankH || bar.clientHeight || 92;
      var waterline = tankH * value;
      var bubbleNodes = conversationUsage.tankBubbleNodes || [];
      var bubbleMeta = conversationUsage.tankBubbleMeta || [];
      var riseCache = conversationUsage.tankBubbleRise || (conversationUsage.tankBubbleRise = []);
      for (var i = 0; i < bubbleNodes.length; i++) {
        var bubbleNode = bubbleNodes[i];
        if (!bubbleNode) continue;
        var meta = bubbleMeta[i];
        var fromPct = meta ? meta.from : 0;
        // 行程只算到水面，最后一段由关键帧把它顶出水面再破：
        // --wbs-bubble-rise 是起点到水面的距离，--wbs-bubble-poke 是鼓出水面多高。
        var rise = waterline - tankH * (fromPct / 100);
        var riseText = Math.max(3, rise).toFixed(1) + 'px';
        if (riseCache[i] === riseText) continue;
        riseCache[i] = riseText;
        bubbleNode.style.setProperty('--wbs-bubble-rise', riseText);
      }
      var levelKey = value.toFixed(4);
      if (bar.getAttribute('data-level-key') === levelKey) return;
      bar.setAttribute('data-level-key', levelKey);
      bar.style.setProperty('--wbs-usage-level', levelKey);
    }
    function usageApplyBoil() {
      var bar = usageBoilBar();
      var hero = bar && bar.closest ? bar.closest('[data-usage-section="context"]') : null;
      if (!hero || !bar) return;
      var state = conversationUsage;
      // 面板重建会换新节点：缓存失效，变量按完整一份重写。
      if (state.boilBarNode !== bar) {
        state.boilBarNode = bar;
        state.boilText = '';
        state.barH = 0;
        state.fillText = '';
        state.sloshText = '';
        state.boilingClass = null;
        state.tankCalm = null;
        state.boilTier = '';
        state.glintText = [];
        state.bubbleText = [];
      }
      var boil = state.boil || 0;
      var tier = boil >= 0.95 ? 'max' : (boil >= 0.65 ? 'high' : (boil >= 0.35 ? 'mid' : (boil > 0.001 ? 'low' : 'off')));
      var boilText = boil.toFixed(3);
      if (state.boilText !== boilText) {
        state.boilText = boilText;
        hero.style.setProperty('--wbs-boil', boilText);
      }
      var barH = state.tankH || 92;
      if (state.barH !== barH) {
        state.barH = barH;
        bar.style.setProperty('--wbs-bar-h', barH + 'px');
      }
      // 水面与水体锁定同一液位：不再按波浪高度做二次位移，两层不会互相追赶，也就不会抽搐。
      // 振幅改由水面内层的 scaleY 平滑过渡，几何尺寸全程不变。
      // 液位读过渡中的显示值：注水/放水是一个过程，目标值只作为过渡终点。
      var level = usageLevelShown();
      var fillText = level.toFixed(4);
      if (state.fillText !== fillText) {
        state.fillText = fillText;
        bar.style.setProperty('--wbs-usage-fill-level', fillText);
      }
      // 注水/放水的冲刷：液面过渡时把水波临时抬高并横向冲一下，停水后再收回去。
      var slosh = state.slosh || 0;
      var sloshText = slosh.toFixed(3);
      if (state.sloshText !== sloshText) {
        state.sloshText = sloshText;
        bar.style.setProperty('--wbs-slosh', sloshText);
      }
      var boiling = boil > 0.02;
      if (state.boilingClass !== boiling) {
        state.boilingClass = boiling;
        bar.classList.toggle('is-boiling', boiling);
      }
      // 空闲时只挂 is-calm 暂停气泡 / 热光 / 光束 / 涟漪这些沸腾装饰；液体波浪、内流、
      // 高光与液内暗涌由常流循环继续推进，模型停下后液面不会僵住。
      // 缓存之外再对一次 DOM：任何外部写入（旧代残留、重建）留下的 is-calm
      // 都按本拍状态纠正，不能因为缓存没变就跳过，运行时气泡会被整段暂停。
      var calm = !usageTankEnergetic();
      if (state.tankCalm !== calm || bar.classList.contains('is-calm') !== calm) {
        state.tankCalm = calm;
        bar.classList.toggle('is-calm', calm);
      }
      // 常流循环不归 is-calm 管：只要罐体在页面上就该有一帧在跑，被折叠/隐藏打断后由这里补拉。
      if (!state.tankRaf) usageKickTank();
      // 高光点露到水面以上就不是液体里的东西了：从罐顶量起比水面浅的一律关掉，
      // 余量按波幅留足，浪谷里也不会露出一颗白点。
      var glints = state.tankGlintNodes || [];
      var glintTops = state.tankGlintTops || [];
      var glintText = state.glintText || (state.glintText = []);
      for (var g = 0; g < glints.length; g++) {
        var onGlint = Math.max(0, Math.min(1, ((glintTops[g] || 0) - (1 - level)) / 0.07));
        var glintVal = onGlint.toFixed(2);
        if (glintText[g] === glintVal) continue;
        glintText[g] = glintVal;
        glints[g].style.setProperty('--wbs-glint-on', glintVal);
      }
      // 气泡按沸腾度逐颗淡入：沸腾度越高参与上浮的越多，满档全部点亮并整体提亮。
      var nodes = state.tankBubbleNodes || [];
      var base = state.tankBubbleBase || [];
      var meta = state.tankBubbleMeta || [];
      var bubbleText = state.bubbleText || (state.bubbleText = []);
      // 气泡颗数只在生成沸腾时出现，停手后 boil 回落到零，气泡层随之完全平息。
      // 液位猛涨猛落（slosh）仍通过速度与波浪冲刷体现，不再额外叫出气泡。
      var reach = usageBoilBubbleReach(boil, slosh, nodes.length);
      var glow = 0.88 + 0.32 * boil;
      // 液位在过渡时气泡行程是按目标液位算的，亮着上浮会从新水面里穿出去；
      // 但生成中液位一直在动，压得太狠会被看成气泡在闪，所以只轻压。
      var settleGate = 1 - 0.25 * slosh;
      for (var i = 0; i < nodes.length; i++) {
        var on = Math.max(0, Math.min(1, (reach - i) / 1.6));
        // 起点离水面不足一个气泡高的不点亮：没有上浮空间，只会在水面上蹭出一排亮点。
        var spec = meta[i] || { from: 0, size: 3 };
        var fromPct = spec.from / 100;
        var minFrac = (spec.size + 3) / barH;
        var submerged = level > fromPct + minFrac ? 1 : 0;
        var opacityVal = ((base[i] || 0) * on * glow * submerged * settleGate).toFixed(3);
        if (bubbleText[i] === opacityVal) continue;
        bubbleText[i] = opacityVal;
        nodes[i].style.setProperty('--wbs-bubble-opacity', opacityVal);
      }
      if (state.boilTier !== tier) {
        state.boilTier = tier;
        bar.classList.toggle('is-boil-off', tier === 'off');
        bar.classList.toggle('is-boil-low', tier === 'low');
        bar.classList.toggle('is-boil-mid', tier === 'mid');
        bar.classList.toggle('is-boil-high', tier === 'high');
        bar.classList.toggle('is-boil-max', tier === 'max');
      }
      // 气泡上浮与液面流动的速度跟着沸腾度提升，液位猛涨猛落（slosh）时再冲一段。
      // 星尘常驻流动由 usageThinkStarRate 单独算：档位越高基础流速越快，生成中再叠加峰值。
      var bubbleRate = usageBoilBubbleRate(boil, slosh);
      usageApplyBoilRate(bubbleRate);
      usageSyncThinkStars(boil, slosh);
    }
    function usageTickBoil(ts) {
      var state = conversationUsage;
      if (WBS_USAGE_GENERATION !== window.__wbsUsageGeneration) {
        state.boilRaf = 0;
        state.boilTs = 0;
        state.boilBeat = 0;
        return;
      }
      state.boilBeat = ts;
      var dt = state.boilTs ? Math.min(400, ts - state.boilTs) : 16;
      state.boilTs = ts;
      var running = usageBoilRunning();
      state.boilHeat = running
        ? Math.min(1, (state.boilHeat || 0) + dt / USAGE_BOIL_RAMP_MS)
        : Math.max(0, (state.boilHeat || 0) - dt / USAGE_BOIL_COOL_MS);
      var target = usageBoilTarget();
      var current = state.boil || 0;
      // 升温慢、降温快：改档位不会立刻跳档位，停止后回落也自然。
      state.boil = current + (target - current) * (1 - Math.exp(-dt / (target > current ? USAGE_BOIL_TAU_UP : USAGE_BOIL_TAU_DOWN)));
      // 液位过渡：目标一变就从当前显示值起跑，缓入缓出，走满 900ms。
      // 拖动期间目标是指针的连续位置，松手后才换成落档目标。
      var dragLevel = usageDragLevel();
      var levelTarget = dragLevel === null ? (state.heroLevel || 0) : dragLevel;
      if (state.levelTo !== levelTarget) {
        state.levelFrom = usageLevelShown();
        state.levelTo = levelTarget;
        state.levelT0 = ts - 16;
      }
      var levelP = Math.min(1, Math.max(0, (ts - (state.levelT0 || ts)) / usageLevelTweenMs()));
      var levelPrev = usageLevelShown();
      state.levelShown = (state.levelFrom || 0) + (levelTarget - (state.levelFrom || 0)) * usageLevelEase(levelP);
      var levelBusy = levelP < 1;
      if (!levelBusy) state.levelShown = levelTarget;
      // 冲刷只跟液面的瞬时速度走，取包络（取大再衰减）而不是累加，否则整段过渡都会顶到满。
      var levelVel = Math.abs(state.levelShown - levelPrev) * (1000 / Math.max(8, dt));
      state.slosh = Math.max(levelVel * 1.1, (state.slosh || 0) * Math.exp(-dt / 240));
      if (state.slosh > 1) state.slosh = 1;
      var sloshBusy = state.slosh > 0.012;
      var settled = Math.abs(target - state.boil) < 0.012 && (running ? state.boilHeat >= 1 : state.boilHeat <= 0) && !levelBusy && !sloshBusy;
      if (settled) { state.boil = target; state.slosh = 0; }
      usageApplyBoil();
      if (settled) { state.boilRaf = 0; state.boilTs = 0; return; }
      state.boilRaf = requestAnimationFrame(usageTickBoil);
    }
    function usageKickBoil() {
      var state = conversationUsage;
      if (WBS_USAGE_GENERATION !== window.__wbsUsageGeneration) return;
      if (!usageBoilBar()) return;
      // 低负载 / 全局关闭动效 / 系统减弱动效都落静态帧并停掉循环，不能再只看系统偏好。
      if (!usageStatMotionEnabled()) {
        if (state.boilRaf) {
          try { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.boilRaf); } catch (_) {}
          state.boilRaf = 0;
          state.boilTs = 0;
          state.boilBeat = 0;
        }
        state.boilHeat = usageBoilRunning() ? 1 : 0;
        state.boil = usageBoilTarget();
        state.slosh = 0;
        // 减弱动效只是不做过渡，液位仍要跟着指针走，不能退回落档目标。
        var stillLevel = usageDragLevel();
        state.levelShown = stillLevel === null ? (state.heroLevel || 0) : stillLevel;
        state.levelTo = state.levelShown;
        usageApplyBoil();
        return;
      }
      // 循环里一旦抛错，rAF 句柄会一直留着，之后每次 kick 都以为循环还活着，整罐动画就永久停摆。
      // 用心跳判定：超过 800ms 没跑到就当成已经死了，重新拉起。
      var nowMs = (window.performance && performance.now) ? performance.now() : Date.now();
      if (state.boilRaf && (!state.boilBeat || nowMs - state.boilBeat > 800)) {
        state.boilRaf = 0;
        state.boilTs = 0;
        state.boilBeat = 0;
      }
      if (!state.boilRaf) { state.boilTs = 0; state.boilRaf = requestAnimationFrame(usageTickBoil); }
    }
    // 换窗预览：把选中的窗口长度临时当作分母，重算百分比与档位；宿主回包后以宿主为准。
    function usagePreviewMetrics(metrics, limit) {
      var next = {};
      for (var key in metrics) {
        if (Object.prototype.hasOwnProperty.call(metrics, key)) next[key] = metrics[key];
      }
      var used = usageNumber(metrics.usedTokens) || 0;
      next.limitTokens = limit;
      // 百分比口径与主计算保持一致：一位小数、上限 100；无用量时为未知。
      next.contextPct = used > 0 && limit > 0 ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null;
      next.contextLevel = usagePercentLevel(next.contextPct === null ? 0 : next.contextPct);
      return next;
    }
    // 拖动预览：按目标档位立刻重画读数与液位，液面跟手，不等指标轮询回包。
    function usagePreviewContextLevel(limit, used) {
      var metrics = conversationUsage.metrics;
      if (!metrics || !(limit > 0)) return;
      var next = usagePreviewMetrics(metrics, limit);
      if (used >= 0) next.usedTokens = used;
      // 记下预览窗口：宿主指标还没换分母时，后续轮询继续按它渲染，避免读数被旧值拉回。
      conversationUsage.previewLimit = limit;
      conversationUsage.previewAt = Date.now();
      renderUsageContextHero(conversationUsage.state, next);
      renderUsageHeroBar(next);
    }
    function ensureUsageNodes() {
      if (!conversationUsage.popover) {
        var popover = el('div', 'wbs-session-usage-popover');
        popover.id = 'wbs-session-usage-popover';
        popover.setAttribute('role', 'region');
        popover.setAttribute('aria-label', 'daddy小窗明细');
        popover.hidden = true;
        var detailTitleRow = el('div', 'wbs-session-usage-detail-title-row');
        // 标题栏只留「daddy小窗 + 状态点」与右侧三个操作（设置 / 图钉 / 复制）：
        // 全局折叠已取消，折叠按钮下放到「上下文占用」模块自己右上角。
        var detailTitle = el('div', 'wbs-session-usage-detail-title', 'daddy小窗');
        detailTitleRow.appendChild(detailTitle);
        var titleActions = el('div', 'wbs-session-usage-title-actions');
        // 设置模式入口：图钉左边的齿轮，点开后可拖动排序、点击置灰、选胶囊样式。
        var configButton = el('button', 'wbs-session-usage-config');
        configButton.type = 'button';
        configButton.title = '设置';
        configButton.setAttribute('aria-label', '设置');
        configButton.setAttribute('aria-pressed', 'false');
        configButton.innerHTML = usageIcon('settings-2');
        titleActions.appendChild(configButton);
        // 图钉：只切换固定显示；浮层打开时左边缘本来就能调宽，不依赖钉住。
        var pinButton = el('button', 'wbs-session-usage-pin');
        pinButton.type = 'button';
        pinButton.title = '钉住小窗';
        pinButton.setAttribute('aria-label', '钉住小窗');
        pinButton.setAttribute('aria-pressed', 'false');
        pinButton.innerHTML = usageIcon('pin');
        titleActions.appendChild(pinButton);
        // 复制整个会话从旧折叠卡搬到这里，功能不丢。
        var copyButton = el('button', 'wbs-session-usage-copy');
        copyButton.type = 'button';
        copyButton.title = '复制整个会话';
        copyButton.setAttribute('aria-label', '复制整个会话');
        copyButton.innerHTML = '<span class="wbs-session-usage-copy-icon" aria-hidden="true">' + usageIcon('copy', 'wbs-session-usage-copy-glyph') + usageIcon('check', 'wbs-session-usage-check-glyph') + '</span>';
        titleActions.appendChild(copyButton);
        detailTitleRow.appendChild(titleActions);
        detailTitleRow.title = '按住标题可拖动 双击回到原位';
        popover.appendChild(detailTitleRow);
        // 设置模式提示条：只留一句必要性说明，去掉图标与退出提示（Esc 与点外部本就可用）。
        var configBar = el('div', 'wbs-usage-config-bar');
        configBar.hidden = true;
        configBar.appendChild(el('span', 'wbs-usage-config-text', '拖动排序'));
        popover.appendChild(configBar);
        // 滑条样式面板：挂在 body 上，才能贴在小窗左侧或右侧，不被浮层的裁剪与模糊影响。
        var stalePanel = document.querySelector('.wbs-usage-slider-config');
        if (stalePanel && stalePanel.parentNode) stalePanel.parentNode.removeChild(stalePanel);
        var sliderConfig = el('div', 'wbs-usage-slider-config');
        sliderConfig.hidden = true;
        document.body.appendChild(sliderConfig);
        conversationUsage.sliderConfig = sliderConfig;
        // 浮层左边缘的调宽手柄：打开即可用，钉住只影响是否常显。
        var resizeHandle = el('span', 'wbs-session-usage-resize');
        resizeHandle.setAttribute('aria-hidden', 'true');
        popover.appendChild(resizeHandle);
        // 进行中的状态只在工具条那一整块里表达（图标呼吸环 + 计时），
        // 小窗里不再重复一条「进行中 12s」的提示条。
        // 上下文做成液罐 + 大数字滚字读数；分类明细常驻在液罐右侧，
        // 指针悬浮到明细指标时才在旁边弹出占用网格。
        var hero = el('div', 'wbs-session-usage-hero');
        hero.setAttribute('data-usage-section', 'context');
        // 折叠入口：只收「上下文占用」这一个模块，贴在模块右上角；
        // 默认展开，点一下收起成一行标题 + 百分比，再点一下恢复液罐与明细。
        var heroCollapseButton = el('button', 'wbs-session-usage-hero-collapse');
        heroCollapseButton.type = 'button';
        heroCollapseButton.title = '折叠上下文占用';
        heroCollapseButton.setAttribute('aria-label', '折叠上下文占用');
        heroCollapseButton.setAttribute('aria-expanded', 'true');
        heroCollapseButton.innerHTML = usageIcon('chevron-up');
        hero.appendChild(heroCollapseButton);
        var heroBar = el('div', 'wbs-session-usage-hero-bar');
        buildUsageLiquidTank(heroBar);
        // 悬浮液面计本身不再弹明细窗口，挂原生提示会和小窗内容叠在一起。
        hero.appendChild(heroBar);
        // 标题与读数放进同一列，整列相对液罐垂直居中。
        var heroSide = el('div', 'wbs-session-usage-hero-side');
        heroSide.appendChild(el('div', 'wbs-session-usage-hero-label', '上下文占用'));
        var heroHead = el('div', 'wbs-session-usage-hero-head');
        // hero-pct 是视觉隐藏文本（clip-path:inset），只给屏幕阅读器；眼睛看到的是 hero-pct-roll 滚字。
        heroHead.appendChild(el('strong', 'wbs-session-usage-hero-pct', '—'));
        heroHead.appendChild(el('div', 'wbs-session-usage-hero-pct-roll'));
        heroSide.appendChild(heroHead);
        // 明细指标与数字这一团放在液罐右边：色块、名称、token 数、百分比一行对齐。
        var heroBreakdown = el('div', 'wbs-session-usage-hero-breakdown');
        heroSide.appendChild(heroBreakdown);
        hero.appendChild(heroSide);
        popover.appendChild(hero);
        // 悬浮整个上下文占用模块（液罐 + 读数 + 明细这一块矩形）即出占用网格；
        // 指针还在「模块 + 外侧网格」联合区内（含短间隙）就一直保持，移出立即收起，不挂延时。
        // 悬浮百分比读数时读数放大并显示未选中的全态总览，方便先看整体分布再逐项选中。
        listen(hero, 'mouseenter', function () {
          showUsageContextGrid();
        });
        listen(heroHead, 'mouseenter', function () {
          heroHead.classList.add('is-active');
          usageGridHot('');
        });
        listen(heroHead, 'mouseleave', function () {
          heroHead.classList.remove('is-active');
        });
        listen(hero, 'mouseover', function (event) {
          // 明细行之外（液罐、读数、标题与空隙）都不算选中，立即回全览。
          var key = usageGridHoverKey(event.target);
          if (key !== null) usageGridHot(key);
        });
        listen(document, 'mousemove', function (event) {
          var node = conversationUsage.gridWindow;
          if (!node || node.hidden) return;
          if (usageContextHoverZoneContains(event.clientX, event.clientY)) {
            // 联合区内但不在格子/明细行上（含短间隙走廊）也不算选中，回全览。
            var key = usageGridHoverKey(event.target);
            if (key !== null) usageGridHot(key);
            return;
          }
          hideUsageContextGrid();
        }, true);
        listen(document, 'mouseleave', function () {
          var node = conversationUsage.gridWindow;
          if (node && !node.hidden) hideUsageContextGrid();
        });

        // 模型选择：不再放按钮，模型行（标签 + 当前模型名）悬浮即展开挂在 body 的下拉菜单；
        // 指针移入菜单仍算同一悬浮区，离开联合区立即收起。
        var modelSection = el('div', 'wbs-session-usage-model');
        modelSection.setAttribute('data-usage-module', 'model');
        var modelLabel = el('span', 'wbs-session-usage-model-label', '模型');
        var modelField = el('span', 'wbs-session-usage-model-field');
        var modelTrigger = el('div', 'wbs-session-usage-model-trigger');
        modelTrigger.setAttribute('role', 'combobox');
        modelTrigger.setAttribute('tabindex', '0');
        modelTrigger.setAttribute('aria-haspopup', 'listbox');
        modelTrigger.setAttribute('aria-expanded', 'false');
        modelTrigger.setAttribute('aria-label', '选择模型');
        // 模型名左侧的图标与展开列表每一行同源；aria-hidden 避免读屏重复念一次模型名。
        var modelGlyph = el('span', 'wbs-session-usage-model-glyph');
        modelGlyph.setAttribute('aria-hidden', 'true');
        modelTrigger.appendChild(modelGlyph);
        modelTrigger.appendChild(el('span', 'wbs-session-usage-model-name', '选择模型'));
        // 活动标签（限时免费 / 夜间折扣 / 免费额度）与列表同一口径，没活动时收起。
        var modelTag = el('span', 'wbs-session-usage-model-tag');
        modelTag.hidden = true;
        modelTrigger.appendChild(modelTag);
        modelField.appendChild(modelTrigger);
        modelSection.appendChild(modelLabel);
        modelSection.appendChild(modelField);
        popover.appendChild(modelSection);
        // 模型额度：只看当前模型与正在受限的模型。
        var quotaSection = el('div', 'wbs-session-usage-quota');
        var quotaHead = el('div', 'wbs-session-usage-quota-head');
        // 标题行不再显示「模型额度」字样，重置时间直接放卡片右上角，进度条独占下一行。
        var quotaReset = el('span', 'wbs-session-usage-quota-reset');
        quotaReset.hidden = true;
        quotaHead.appendChild(quotaReset);
        quotaSection.appendChild(quotaHead);
        quotaSection.appendChild(el('div', 'wbs-session-usage-quota-body'));
        // 取数回来之前先收起，避免小窗第一帧闪一个空盒子。
        quotaSection.hidden = true;
        popover.appendChild(quotaSection);
        // 额度行悬浮：悬浮即出、离开即收，全程不需要点击；浮层自身不拦截指针，
        // 与账号页积分明细浮层的 passive 行为保持一致。行每拍都会重绘，浏览器补发的
        // 离开事件会随旧节点一起丢，所以指针位置自己记一份，按命中测试判定是否还在行上。
        // 坐标挂在 document 上：只挂小窗的话，指针移出小窗后坐标会停在旧位置，
        // 下一次重绘就会把浮层重新点亮。
        listen(document, 'mousemove', function (event) {
          conversationUsage.quotaPointer = { x: event.clientX, y: event.clientY };
          // 离开事件先于移动事件到达，判定必须等坐标更新后再做一次。
          if (conversationUsage.quotaTipRow) syncUsageQuotaTip();
        }, true);
        listen(popover, 'mouseleave', function () {
          conversationUsage.quotaPointer = null;
          hideUsageQuotaTip();
        });
        listen(quotaSection, 'mouseover', function (event) {
          var row = event.target && event.target.closest ? event.target.closest('.wbs-model-quota-row') : null;
          if (row) showUsageQuotaTip(row);
        });
        listen(quotaSection, 'mouseout', function () {
          if (conversationUsage.quotaTipRow) syncUsageQuotaTip();
        });
        listen(popover, 'scroll', hideUsageQuotaTip, true);
        listen(window, 'resize', hideUsageQuotaTip);
        listen(window, 'resize', hideUsageContextGrid);
        var staleModelMenu = document.querySelector('.wbs-usage-model-menu');
        if (staleModelMenu && staleModelMenu.parentNode) staleModelMenu.parentNode.removeChild(staleModelMenu);
        var modelMenu = el('div', 'wbs-usage-model-menu');
        modelMenu.hidden = true;
        modelMenu.setAttribute('role', 'listbox');
        document.body.appendChild(modelMenu);
        conversationUsage.modelMenu = modelMenu;
        // 模型悬浮区只认模型模块的遮罩范围（实际矩形外扩一圈，随拖动排序实时跟随）与外侧模型列表，
        // 以及两者之间的短间隙；不再把整个小窗算进来，指针移到其他模块或窗口外立即收起。
        function usageModelHoverZoneContains(x, y) {
          if (!modelSection || !modelMenu || modelMenu.hidden) return false;
          var rects = [usageModelHoverMaskRect(modelSection.getBoundingClientRect()), modelMenu.getBoundingClientRect()];
          return usageHoverRectsContain(rects, x, y, 32);
        }
        listen(modelSection, 'mouseenter', function () {
          if (conversationUsage.configuring) return;
          var official = conversationUsage.modelOfficial;
          if (!official || !(official.modelOptions || []).length) return;
          if (modelMenu && !modelMenu.hidden) {
            // 键盘打开的菜单遇到指针进入，改由悬浮区接管，离开后立即收起。
            conversationUsage.modelMenuHoverOpen = true;
            return;
          }
          openUsageModelMenu(true);
        });
        listen(modelTrigger, 'focus', function () {
          if (conversationUsage.configuring) return;
          var official = conversationUsage.modelOfficial;
          if (!official || !(official.modelOptions || []).length) return;
          if (!modelMenu.hidden) return;
          openUsageModelMenu(false);
        });
        listen(document, 'mousemove', function (event) {
          if (!modelMenu || modelMenu.hidden || !conversationUsage.modelMenuHoverOpen) return;
          if (usageModelHoverZoneContains(event.clientX, event.clientY)) return;
          closeUsageModelMenu();
        }, true);
        listen(document, 'mouseleave', function () {
          if (modelMenu && !modelMenu.hidden && conversationUsage.modelMenuHoverOpen) closeUsageModelMenu();
        });
        listen(modelMenu, 'click', function (event) {
          var removedToggle = event.target.closest('[data-usage-model-removed-toggle]');
          if (removedToggle) {
            toggleUsageModelRemoved();
            return;
          }
          var pick = event.target.closest('[data-usage-model-pick]');
          if (pick) {
            var nextModelId = pick.getAttribute('data-usage-model-pick');
            if (nextModelId) {
              // 换模型等于换了一整套上下文档位与思考档位：旧草稿必须立刻作废，
              // 否则新模型会先显示上一个模型的窗口长度和思考强度（同步错位的根因）。
              clearUsageSliderDraft('context');
              clearUsageSliderDraft('thinking');
              conversationUsage.modelSwitchAt = Date.now();
              conversationUsage.lastSig = '';
              var switched = usageSwitchModelTo(nextModelId);
              // 换模型可能从免费档切到积分档：立刻取一次额度，不走 30 秒节流。
              try { usageModelQuotaRefresh(true); } catch (_) {}
              // 菜单先收起，再按宿主回包节奏补两次重绘，模型名/窗口/强度一起翻新。
              closeUsageModelMenu();
              if (switched) {
                syncUsageOfficialViews(120);
                syncUsageOfficialViews(420);
              }
              return;
            }
            closeUsageModelMenu();
            return;
          }
          var del = event.target.closest('[data-usage-model-del]');
          if (del) {
            var saved = readUsageModelState();
            saved.removed[del.getAttribute('data-usage-model-del')] = 1;
            writeUsageModelState(saved);
            renderUsageModelMenu(true);
            return;
          }
          var add = event.target.closest('[data-usage-model-add]');
          if (add) {
            var restored = readUsageModelState();
            delete restored.removed[add.getAttribute('data-usage-model-add')];
            writeUsageModelState(restored);
            renderUsageModelMenu(true);
          }
        });
        // 菜单悬停同样算在小窗悬浮区内，避免移进菜单就被收起。
        listen(modelMenu, 'mouseenter', function () {
          if (conversationUsage.hoverTimer) {
            clearTimeout(conversationUsage.hoverTimer);
            conversationUsage.hoverTimer = null;
          }
        });
        listen(modelMenu, 'mouseleave', scheduleHideUsageDetail);
        // 悬浮每一行都显示该模型的官方说明；链接（去使用等）已在清洗时去掉。
        listen(modelMenu, 'mousemove', function (event) {
          conversationUsage.modelTipPointer = { x: event.clientX, y: event.clientY };
          var row = event.target && event.target.closest ? event.target.closest('.wbs-usage-model-row') : null;
          if (row) showUsageModelInfoTip(row);
          else hideUsageModelInfoTip();
        });
        listen(modelMenu, 'mouseleave', function () {
          conversationUsage.modelTipPointer = null;
          hideUsageModelInfoTip();
        });
        listen(modelMenu, 'scroll', function () {
          if (!modelMenu.hidden) syncUsageModelInfoTip();
        });
        listen(document, 'pointerdown', function (event) {
          if (modelMenu.hidden) return;
          var target = event.target;
          if (modelMenu.contains(target)) return;
          if (modelTrigger.contains(target)) return;
          closeUsageModelMenu();
        }, true);
        listen(document, 'keydown', function (event) {
          if (event.key === 'Escape' && !modelMenu.hidden) closeUsageModelMenu();
        });
        listen(window, 'resize', function () {
          if (!modelMenu.hidden) positionUsageModelMenu();
        });

        var controls = el('div', 'wbs-session-usage-controls');
        var ctxSlider = buildUsageSlider('wbs-session-usage-ctx', 'data-usage-ctx-slider', '上下文窗口', '上下文窗口');
        controls.appendChild(ctxSlider.root);
        var thinking = el('div', 'wbs-session-usage-think');
        thinking.setAttribute('data-usage-section', 'thinking');
        var thinkSlider = buildUsageSlider('wbs-session-usage-effort', 'data-usage-think-slider', '思考强度', '思考强度');
        thinking.appendChild(thinkSlider.root);
        controls.appendChild(thinking);
        popover.appendChild(controls);

        // 「显示内容」全部关掉时留一句可操作的说明：小窗保持打开，
        // 用户能看着它把内容一项项加回来，而不是窗口自己消失。
        var emptyState = el('div', 'wbs-usage-empty');
        emptyState.hidden = true;
        emptyState.appendChild(el('span', 'wbs-usage-empty-title', '显示内容已全部隐藏'));
        emptyState.appendChild(el('span', 'wbs-usage-empty-hint', '到侧边栏主题页的 daddy小窗 卡片 点一下要显示的项就能加回来'));
        popover.appendChild(emptyState);

        // 指标瓦片与模型明细已搬到每条回答消息末尾，小窗只保留上下文与生成设置。
        // 设置模式：不再渲染左侧抓手，按下模块任意位置即可整体拖动排序。
        var modulePairs = [['context', hero], ['model', modelSection], ['quota', quotaSection], ['controls', controls]];
        for (var mp = 0; mp < modulePairs.length; mp++) {
          modulePairs[mp][1].setAttribute('data-usage-module', modulePairs[mp][0]);
        }
        wireUsageConfigMode(popover, configButton, configBar, sliderConfig, controls);
        applyUsagePinState(conversationUsage.pinned);
        applyUsageContextCollapsedState();

        conversationUsage.popover = popover;
        mountPersistentOverlay(popover);
        listen(popover, 'mouseenter', function () {
          if (conversationUsage.hoverTimer) {
            clearTimeout(conversationUsage.hoverTimer);
            conversationUsage.hoverTimer = null;
          }
        });
        listen(popover, 'mouseleave', scheduleHideUsageDetail);
        listen(popover, 'focusout', scheduleHideUsageDetail);
        listen(popover, 'keydown', function (event) {
          if (event.key === 'Escape') { event.preventDefault(); closeUsageDetail(); }
        });
        // 未钉住时点外部收起；钉住后点外部不生效，避免写会话时误触关掉常显小窗。
        // 样式面板与拖拽幽灵挂在 body 上，点它们不算点外部。
        listen(document, 'pointerdown', function (event) {
          var popoverNode = conversationUsage.popover;
          if (!popoverNode || popoverNode.hidden || conversationUsage.pinned) return;
          var target = event.target;
          if (target && target.closest && (target.closest('.wbs-usage-slider-config') || target.closest('.wbs-usage-model-menu') || target.closest('.wbs-usage-card'))) return;
          var launcherNode = conversationUsage.launcher;
          var unitNode = conversationUsage.launcherUnit;
          // 整块「图标 + 时间」都算入口：点时间不能被当成点外部，否则刚点的
          // 「固定」会先被 pointerdown 收起、click 再展开，永远钉不住。
          if ((launcherNode && launcherNode.contains(target)) || (unitNode && unitNode.contains(target)) || popoverNode.contains(target)) return;
          closeUsageDetail();
        });
        listen(pinButton, 'click', function (event) {
          event.preventDefault();
          event.stopPropagation();
          toggleUsagePinned();
        });
        listen(copyButton, 'click', function (event) {
          event.preventDefault();
          event.stopPropagation();
          copyConversation(copyButton);
        });
        listen(heroCollapseButton, 'click', function (event) {
          event.preventDefault();
          event.stopPropagation();
          toggleUsageContextCollapsed();
        });
        applyUsageSliderStyle();
        var ctxCommitTimer = null;
        var thinkCommitTimer = null;
        // 同一个值在 180ms 内只提交一次，避免 keyup 与 change 各打一次宿主接口。
        var usageCommitOnce = function (kind, value) {
          var last = conversationUsage.lastSliderCommit;
          var now = Date.now();
          if (last && last.kind === kind && last.value === value && now - last.at < 180) return true;
          conversationUsage.lastSliderCommit = { kind: kind, value: value, at: now };
          return false;
        };
        // 本地刚提交的值记进对齐账本，避免下一拍自动对齐把同一个值再写一次。
        var markUsagePrefLedger = function (field, value, modelId) {
          var scope = String(conversationUsage.surfaceId || '') + '|' + String(modelId || '');
          if (!conversationUsage.prefLedger || conversationUsage.prefLedger.scope !== scope) {
            conversationUsage.prefLedger = { scope: scope, context: '', thinking: '' };
          }
          conversationUsage.prefLedger[field] = String(value);
        };
        var applyCtxLength = function (length, official) {
          official = official || usageOfficialContext();
          if (!official || !official.onContextWindow || !(length > 0)) return false;
          official.onContextWindow(length);
          // 按模型记住这一档：新会话/切回旧会话由 usageModelPrefAlign 自动对齐，
          // 用户不用每开一个会话都重新拨窗口。
          rememberUsageModelPref(official.modelId, { contextLength: length });
          markUsagePrefLedger('context', length, official.modelId);
          conversationUsage.officialCacheAt = 0;
          syncUsageOfficialViews(300);
          return true;
        };
        var ctxLengths = function () {
          var official = usageOfficialContext();
          var lengths = official && official.lengths ? official.lengths.slice() : [];
          lengths.sort(function (a, b) { return usageNumber(a) - usageNumber(b); });
          return lengths;
        };
        // 超限提交的反馈：以前滑条直接静默弹回，用户只能看到「拖了没反应」。
        // 现在钳到最近的合法档位 + 控件错误态 + 同一会话只提示一次，避免连续拖动刷屏。
        var ctxOverflowNoticeKey = '';
        var ctxOverflowTimer = null;
        var contextSessionKey = function () {
          var controller = conversationUsage.controller;
          var surface = conversationUsage.surface;
          return String((controller && controller.conversationId) || (surface && surface.id) || '');
        };
        var flagCtxOverflow = function () {
          ctxSlider.root.classList.add('is-overflow');
          if (ctxOverflowTimer) clearTimeout(ctxOverflowTimer);
          ctxOverflowTimer = setTimeout(function () {
            ctxOverflowTimer = null;
            ctxSlider.root.classList.remove('is-overflow');
          }, 1600);
          var key = contextSessionKey() || 'default';
          if (ctxOverflowNoticeKey === key) return;
          ctxOverflowNoticeKey = key;
          toast('上下文窗口超出当前可选范围 已切到最接近的档位', true, root);
        };
        // 宿主拒绝或回写超时的兜底提示：与 flagCtxOverflow 同一套做法（控件错误态 + 同一会话只提示一次），
        // 按控件与原因分开记账，既看得见「拖了没反应」的原因，也不会连续拖动刷屏。
        var sliderRevertNoticeKeys = {};
        var sliderRevertTimers = {};
        var flagSliderRevert = function (slider, reason, message) {
          if (!slider || !slider.root) return;
          // 宿主明确拒绝这次改动：放弃换窗预览，读数回到宿主值。
          conversationUsage.previewLimit = 0;
          slider.root.classList.add('is-overflow');
          if (sliderRevertTimers[reason]) clearTimeout(sliderRevertTimers[reason]);
          sliderRevertTimers[reason] = setTimeout(function () {
            sliderRevertTimers[reason] = null;
            slider.root.classList.remove('is-overflow');
          }, 1600);
          var key = (contextSessionKey() || 'default') + '|' + reason;
          if (sliderRevertNoticeKeys[key]) return;
          sliderRevertNoticeKeys[key] = true;
          toast(message, true, root);
        };
        // 宿主回包慢时再补一两次，仍不认就以宿主为准，避免永久卡在本地值。
        var verifyCtxDraft = function (draft) {
          if (!draft) return;
          setTimeout(function () {
            if (!alive || !draft) return;
            if (usageSliderDraft('context') !== draft) return;
            var official = usageOfficialContext();
            if (usageNumber(official && official.selectedLength) === usageNumber(draft.value)) {
              // 连续两次读到同一个值才算宿主真的应用，挡住重配期间的短暂乐观值。
              if (!draft.confirmedAt) {
                draft.confirmedAt = Date.now();
                verifyCtxDraft(draft);
                return;
              }
              // 宿主已确认；这里不再用旧快照重绘，避免把刚稳住的滑条又写回旧档。
              clearUsageSliderDraft('context', draft);
              return;
            }
            draft.confirmedAt = 0;
            if (conversationUsage.draggingSlider === 'context') {
              if (Date.now() - draft.startedAt > USAGE_SLIDER_DRAFT_MS) {
                clearUsageSliderDraft('context', draft);
                renderUsageOverlaySections(conversationUsage.state);
                return;
              }
              verifyCtxDraft(draft);
              return;
            }
            var lengths = ctxLengths();
            if (!lengths.length) {
              // 宿主正在重配，档位表暂时为空；继续等，不能当成“宿主拒绝了”。
              if (Date.now() - draft.startedAt > USAGE_SLIDER_DRAFT_MS) {
                clearUsageSliderDraft('context', draft);
                renderUsageOverlaySections(conversationUsage.state);
                return;
              }
              verifyCtxDraft(draft);
              return;
            }
            if (lengths.indexOf(usageNumber(draft.value)) < 0) {
              clearUsageSliderDraft('context', draft);
              renderUsageOverlaySections(conversationUsage.state);
              flagSliderRevert(ctxSlider, 'context-range', '上下文窗口超出当前可选范围 已恢复上次档位');
              return;
            }
            draft.attempts = (draft.attempts || 0) + 1;
            if (draft.attempts > 6 || Date.now() - draft.startedAt > USAGE_SLIDER_DRAFT_MS) {
              clearUsageSliderDraft('context', draft);
              renderUsageOverlaySections(conversationUsage.state);
              flagSliderRevert(ctxSlider, 'context-busy', '提交过于频繁 已恢复上次档位');
              return;
            }
            applyCtxLength(draft.value);
            verifyCtxDraft(draft);
          }, 600);
        };
        // 拖动与方向键只改本地预览，change 才提交给宿主，避免连续调宿主接口。
        var submitCtx = function () {
          ctxSlider.track.classList.remove('is-dragging');
          conversationUsage.draggingSlider = '';
          if (ctxSlider.input.disabled || usageHostStreaming()) return;
          var lengths = ctxLengths();
          if (lengths.length <= 1) return;
          var draft = usageSliderDraft('context');
          var draftIndex = draft ? lengths.indexOf(usageNumber(draft.value)) : -1;
          var rawIndex = draftIndex >= 0 ? draftIndex : Math.round(usageNumber(ctxSlider.input.value));
          // 档位表可能在拖动过程中被宿主重配（换模型、窗口收窄），旧索引会落到表外。
          // 提交值必须钳进合法范围再交给宿主，同时给出一次可见反馈。
          var index = rawIndex;
          if (!(index >= 0 && index < lengths.length)) {
            index = Math.max(0, Math.min(lengths.length - 1, isFinite(index) ? index : 0));
            flagCtxOverflow();
          }
          var length = usageNumber(lengths[index]);
          if (!(length > 0)) return;
          if (usageCommitOnce('context', length)) return;
          var nextDraft = setUsageSliderDraft('context', length, index, usageWindowLabel(length));
          if (!applyCtxLength(length)) {
            clearUsageSliderDraft('context', nextDraft);
            return;
          }
          // 换算到新窗口后的读数与液面立刻更新，不等宿主指标回包；提交后走完整注水过渡。
          conversationUsage.levelTweenMs = USAGE_LEVEL_TWEEN_MS;
          usagePreviewContextLevel(length, (conversationUsage.metrics && usageNumber(conversationUsage.metrics.usedTokens)) || 0);
          verifyCtxDraft(nextDraft);
        };
        var queueCtxCommit = function () {
          if (ctxCommitTimer) clearTimeout(ctxCommitTimer);
          ctxCommitTimer = setTimeout(submitCtx, 80);
        };
        listen(ctxSlider.input, 'input', function () {
          var lengths = ctxLengths();
          var index = usageNumber(ctxSlider.input.value);
          if (lengths.length > 1 && lengths[index] !== undefined) {
            var length = usageNumber(lengths[index]);
            var label = usageWindowLabel(length);
            // 本地先记草稿，后续轮询渲染不会把拖动中的档位拉回旧值。
            setUsageSliderDraft('context', length, index, label);
            if (ctxSlider.value.textContent !== label) {
              setUsageSliderValue(ctxSlider.value, label);
            }
            // 拖动过程中就按新窗口预览读数与液面，松手再由宿主确认；拖动阶段液面用短过渡跟手。
            conversationUsage.levelTweenMs = USAGE_LEVEL_TWEEN_DRAG_MS;
            if (conversationUsage.draggingSlider === 'context') conversationUsage.ctxDragLevels = ctxLevelTable(lengths);
            usagePreviewContextLevel(length, (conversationUsage.metrics && usageNumber(conversationUsage.metrics.usedTokens)) || 0);
          }
          // 拖动中的连续位置由 rAF 直接写到轨道上，这里不再逐次重排星尘与刻度，落档时统一补齐。
          if (conversationUsage.draggingSlider !== 'context') {
            syncUsageSliderRail(ctxSlider.root, ctxSlider.input, lengths.length || 1, index, ctxSlider.input.disabled, false);
          }
        });
        // 原生 range 按整数档位吸附，手柄与液面只会在档位上跳。
        // 这里按指针在轨道上的连续比例直接写手柄、填充与液面，落档仍由 input / change 决定。
        // 拖动期间每帧最多写一次：指针事件合并到 rAF，轨道几何在按下时量一次，
        // 子节点也查一次缓存住，避免每次移动都强制回流和重复 querySelector。
        var ctxDragGeometry = null;
        var ctxDragClientX = 0;
        var ctxDragFrame = 0;
        var ctxDragApplied = NaN;
        var ctxDragNodes = function () {
          if (!ctxSlider.railNodes) {
            ctxSlider.railNodes = {
              fill: ctxSlider.track.querySelector('.wbs-session-usage-slider-fill'),
              energy: ctxSlider.track.querySelector('.wbs-session-usage-slider-energy'),
              stars: ctxSlider.track.querySelector('.wbs-session-usage-slider-stars'),
              sparks: ctxSlider.track.querySelector('.wbs-session-usage-slider-sparks'),
              knob: ctxSlider.track.querySelector('.wbs-session-usage-slider-knob'),
            };
          }
          return ctxSlider.railNodes;
        };
        var syncCtxDragRail = function (ratio) {
          var rounded = Math.round(ratio * 10000) / 10000;
          if (rounded === ctxDragApplied) return;
          ctxDragApplied = rounded;
          var offset = usageSliderOffset(ratio);
          var width = usageSliderFillWidth(ratio);
          var nodes = ctxDragNodes();
          if (nodes.fill) nodes.fill.style.width = width;
          if (nodes.energy) nodes.energy.style.width = width;
          if (nodes.stars) nodes.stars.style.width = width;
          if (nodes.sparks) nodes.sparks.style.width = width;
          var knob = nodes.knob;
          if (knob) knob.style.left = offset;
          ctxSlider.root.classList.toggle('is-empty', ratio <= 0);
          ctxSlider.root.classList.toggle('is-max', ratio >= 1);
          ctxSlider.root.style.setProperty('--wbs-slider-energy', String(Math.round(ratio * 1000) / 1000));
          // 记在 DOM 上：轮询重绘读的是它，不会把手柄拉回吸附档位。
          var dragKey = String(rounded);
          if (ctxSlider.root.getAttribute('data-drag-ratio') !== dragKey) ctxSlider.root.setAttribute('data-drag-ratio', dragKey);
        };
        // 每一档对应的液位表：拖动开始时算一次、档位变化时再算一次，
        // 指针移动只做线性插值，不去每帧重读宿主桥。
        var ctxLevelTable = function (lengths) {
          var used = usageNumber(conversationUsage.metrics && conversationUsage.metrics.usedTokens);
          var table = [];
          for (var i = 0; i < lengths.length; i++) {
            var length = usageNumber(lengths[i]);
            table.push(length > 0 ? Math.max(0, Math.min(1, used / length)) : 0);
          }
          return table;
        };
        // 连续档位上的液位：在相邻两档的读数之间线性插值，指针走到哪液面就到哪。
        var ctxDragLevel = function (ratio) {
          var table = conversationUsage.ctxDragLevels;
          if (!table || table.length < 2) return null;
          var maxIndex = table.length - 1;
          var pos = Math.max(0, Math.min(1, ratio)) * maxIndex;
          var i0 = Math.floor(pos);
          var i1 = Math.min(maxIndex, i0 + 1);
          var nearLevel = usageNumber(table[i0]);
          var farLevel = usageNumber(table[i1]);
          return nearLevel + (farLevel - nearLevel) * (pos - i0);
        };
        var applyCtxDrag = function () {
          ctxDragFrame = 0;
          if (conversationUsage.draggingSlider !== 'context') return;
          var geometry = ctxDragGeometry;
          if (!geometry || !(geometry.width > USAGE_SLIDER_KNOB)) return;
          var clientX = ctxDragClientX;
          var ratio = (clientX - geometry.left - USAGE_SLIDER_KNOB / 2) / (geometry.width - USAGE_SLIDER_KNOB);
          ratio = Math.max(0, Math.min(1, ratio));
          conversationUsage.dragRatio = ratio;
          syncCtxDragRail(ratio);
          var level = ctxDragLevel(ratio);
          if (typeof level !== 'number') return;
          conversationUsage.dragLevel = level;
          conversationUsage.levelTweenMs = USAGE_LEVEL_TWEEN_DRAG_MS;
          usageSetHeroLevel(level);
          // 循环已经在跑就不重复拉起；两个 kick 只查状态句柄，不查 DOM。
          if (!conversationUsage.boilRaf) usageKickBoil();
          if (!conversationUsage.tankRaf) usageKickTank();
        };
        var trackCtxDrag = function (event) {
          if (conversationUsage.draggingSlider !== 'context') return;
          if (!event || typeof event.clientX !== 'number') return;
          ctxDragClientX = event.clientX;
          if (!ctxDragFrame) ctxDragFrame = requestAnimationFrame(applyCtxDrag);
        };
        // 松手：手柄回到落档位置，液位从当前连续高度补完到该档，保留注水的过程感。
        var endCtxDrag = function () {
          if (ctxDragFrame) { cancelAnimationFrame(ctxDragFrame); ctxDragFrame = 0; }
          var wasDragging = conversationUsage.draggingSlider === 'context' || typeof conversationUsage.dragRatio === 'number';
          conversationUsage.draggingSlider = '';
          conversationUsage.dragRatio = null;
          conversationUsage.dragLevel = null;
          conversationUsage.ctxDragLevels = null;
          ctxDragGeometry = null;
          ctxDragApplied = NaN;
          if (!wasDragging) return;
          ctxSlider.track.classList.remove('is-dragging');
          var lengths = ctxLengths();
          var index = usageNumber(ctxSlider.input.value);
          ctxSlider.root.removeAttribute('data-drag-ratio');
          ctxSlider.root.removeAttribute('data-rail-key');
          syncUsageSliderRail(ctxSlider.root, ctxSlider.input, lengths.length || 1, index, ctxSlider.input.disabled, false);
          conversationUsage.levelTweenMs = USAGE_LEVEL_TWEEN_MS;
          usageKickBoil();
          usageKickTank();
        };
        listen(ctxSlider.input, 'change', queueCtxCommit);
        listen(ctxSlider.input, 'keyup', function (event) {
          if (!usageSliderKeySteps(event.key)) return;
          queueCtxCommit();
        });
        listen(ctxSlider.input, 'pointerdown', function (event) {
          conversationUsage.draggingSlider = 'context';
          conversationUsage.ctxDragLevels = ctxLevelTable(ctxLengths());
          ctxSlider.track.classList.add('is-dragging');
          var rect = ctxSlider.track.getBoundingClientRect();
          ctxDragGeometry = rect.width > USAGE_SLIDER_KNOB ? { left: rect.left, width: rect.width } : null;
          ctxDragApplied = NaN;
          ctxDragClientX = event && typeof event.clientX === 'number' ? event.clientX : NaN;
          if (isFinite(ctxDragClientX)) applyCtxDrag();
        });
        listen(ctxSlider.input, 'pointercancel', endCtxDrag);
        listen(window, 'pointermove', trackCtxDrag);
        listen(window, 'pointerup', endCtxDrag);
        var applyThinkStop = function (stop, official) {
          official = official || usageOfficialContext();
          if (!official || !stop) return false;
          if (stop.value === 'off') {
            if (!official.onThinking) return false;
            official.onThinking(false);
          } else if (stop.value === 'on') {
            if (!official.onThinking) return false;
            official.onThinking(true);
          } else {
            if (!official.onEffort) return false;
            official.onEffort(stop.value);
          }
          // 按模型记住思考强度：宿主默认每次新会话回到「高」，用户把某个模型
          // 拨到最高之后不该每次重来。关掉思考只记开关，保留上次强度。
          if (stop.value === 'off') rememberUsageModelPref(official.modelId, { thinking: false });
          else if (stop.value === 'on') rememberUsageModelPref(official.modelId, { thinking: true });
          else rememberUsageModelPref(official.modelId, { thinking: true, effort: stop.value });
          markUsagePrefLedger('thinking', stop.value, official.modelId);
          conversationUsage.officialCacheAt = 0;
          syncUsageOfficialViews(300);
          return true;
        };
        var hostThinkState = function () {
          var official = usageOfficialContext();
          var plan = usageThinkStops(official);
          var hostIndex = plan.locked ? plan.stops.length - 1 : usageThinkIndex(official, plan.stops);
          var stop = plan.stops[hostIndex];
          return { plan: plan, stop: stop, value: stop ? stop.value : '' };
        };
        var verifyThinkDraft = function (draft) {
          if (!draft) return;
          setTimeout(function () {
            if (!alive || !draft) return;
            if (usageSliderDraft('thinking') !== draft) return;
            var host = hostThinkState();
            if (host.value === draft.value) {
              if (!draft.confirmedAt) {
                draft.confirmedAt = Date.now();
                verifyThinkDraft(draft);
                return;
              }
              clearUsageSliderDraft('thinking', draft);
              return;
            }
            draft.confirmedAt = 0;
            if (conversationUsage.draggingSlider === 'thinking') {
              if (Date.now() - draft.startedAt > USAGE_SLIDER_DRAFT_MS) {
                clearUsageSliderDraft('thinking', draft);
                renderUsageOverlaySections(conversationUsage.state);
                return;
              }
              verifyThinkDraft(draft);
              return;
            }
            if (!host.plan.stops.length || host.plan.locked) {
              if (Date.now() - draft.startedAt > USAGE_SLIDER_DRAFT_MS) {
                clearUsageSliderDraft('thinking', draft);
                renderUsageOverlaySections(conversationUsage.state);
                return;
              }
              verifyThinkDraft(draft);
              return;
            }
            draft.attempts = (draft.attempts || 0) + 1;
            if (draft.attempts > 6 || Date.now() - draft.startedAt > USAGE_SLIDER_DRAFT_MS) {
              clearUsageSliderDraft('thinking', draft);
              renderUsageOverlaySections(conversationUsage.state);
              flagSliderRevert(thinkSlider, 'thinking-busy', '提交过于频繁 已恢复上次档位');
              return;
            }
            var stop = null;
            for (var s = 0; s < host.plan.stops.length; s++) {
              if (host.plan.stops[s].value === draft.value) { stop = host.plan.stops[s]; break; }
            }
            if (!stop) {
              clearUsageSliderDraft('thinking', draft);
              renderUsageOverlaySections(conversationUsage.state);
              flagSliderRevert(thinkSlider, 'thinking-range', '思考强度超出当前可选范围 已恢复上次档位');
              return;
            }
            applyThinkStop(stop);
            verifyThinkDraft(draft);
          }, 600);
        };
        var submitThink = function () {
          thinkSlider.track.classList.remove('is-dragging');
          conversationUsage.draggingSlider = '';
          if (thinkSlider.input.disabled) return;
          var plan = usageThinkStops(usageOfficialContext());
          var draft = usageSliderDraft('thinking');
          var index = -1;
          if (draft) {
            for (var s = 0; s < plan.stops.length; s++) {
              if (plan.stops[s].value === draft.value) { index = s; break; }
            }
          }
          if (index < 0) index = usageNumber(thinkSlider.input.value);
          var stop = plan.stops[index];
          if (!stop) return;
          if (usageCommitOnce('thinking', stop.value)) return;
          var nextDraft = setUsageSliderDraft('thinking', stop.value, index, stop.label);
          if (!applyThinkStop(stop)) {
            clearUsageSliderDraft('thinking', nextDraft);
            return;
          }
          verifyThinkDraft(nextDraft);
        };
        var queueThinkCommit = function () {
          if (thinkCommitTimer) clearTimeout(thinkCommitTimer);
          thinkCommitTimer = setTimeout(submitThink, 80);
        };
        listen(thinkSlider.input, 'input', function () {
          var plan = usageThinkStops(usageOfficialContext());
          var index = usageNumber(thinkSlider.input.value);
          var stop = plan.stops[index];
          if (stop) {
            setUsageSliderDraft('thinking', stop.value, index, stop.label);
            if (thinkSlider.value.textContent !== stop.label) {
              setUsageSliderValue(thinkSlider.value, stop.label);
            }
          }
          syncUsageSliderRail(thinkSlider.root, thinkSlider.input, plan.stops.length, index, thinkSlider.input.disabled, true);
        });
        listen(thinkSlider.input, 'change', queueThinkCommit);
        listen(thinkSlider.input, 'keyup', function (event) {
          if (!usageSliderKeySteps(event.key)) return;
          queueThinkCommit();
        });
        listen(thinkSlider.input, 'pointerdown', function () {
          conversationUsage.draggingSlider = 'thinking';
          thinkSlider.track.classList.add('is-dragging');
        });
        listen(thinkSlider.input, 'pointercancel', function () {
          conversationUsage.draggingSlider = '';
          thinkSlider.track.classList.remove('is-dragging');
        });
        listen(window, 'pointerup', function () {
          if (conversationUsage.draggingSlider === 'thinking') conversationUsage.draggingSlider = '';
          thinkSlider.track.classList.remove('is-dragging');
        });
        listen(window, 'resize', function () { positionUsagePopover(); });
        wireUsagePopoverDrag(popover, detailTitleRow);
        wireUsagePopoverResize(popover, resizeHandle);
      }
      ensureUsageLauncher();
      if (conversationUsage.popover && !conversationUsage.popover.hidden) positionUsagePopover();
    }

    // 官方读数需要沿 React fiber 向上找 provider，成本不低；800ms 同步与
    // store 订阅都很频繁，这里做一层短缓存，既保证改窗口后能很快生效，
    // 又避免每次 tick 都遍历一遍 fiber 树。
    // 浮层展开或生成中只缓存 400ms：用户正盯着这几个数字，进新会话、
    // 宿主换模型、一轮回答落定都要立刻反映出来，不能等两秒。
    // 低负载下放宽 fiber 读数缓存，减少空闲时向上找 provider 的次数。
    function usageOfficialCacheTtl() {
      if (wbsLiteModeActive()) return 5000;
      var live = !!(conversationUsage.state && conversationUsage.state.live);
      var open = !!(conversationUsage.popover && !conversationUsage.popover.hidden);
      return live || open ? 400 : 1200;
    }
    function usageOfficialContextCached() {
      var now = Date.now();
      if (conversationUsage.officialCacheAt && now - conversationUsage.officialCacheAt < usageOfficialCacheTtl()) {
        return conversationUsage.officialCache;
      }
      conversationUsage.officialCache = usageOfficialContext();
      conversationUsage.officialCacheAt = now;
      return conversationUsage.officialCache;
    }
    // ── 按模型对齐上下文窗口与思考强度 ──
    // 宿主把窗口与强度存成会话级偏好：新会话、切回旧会话、切模型都会回到默认
    // （思考强度默认「高」）。这里在会话/模型变化后的第一拍，把用户给该模型
    // 记住的档位写回宿主一次；同一模型同一会话只写一次，用户之后在宿主里
    // 临时改动不会被反复覆盖，下次进会话或切回该模型时再按记住的值对齐。
    function usageModelPrefAlign(official) {
      if (!official || !official.modelId) return;
      if (conversationUsage.configuring || conversationUsage.draggingSlider) return;
      // 刚换模型时宿主还在重配档位表，抢写会写进旧表。
      if (Date.now() - usageNumber(conversationUsage.modelSwitchAt) < 1200) return;
      if (usageHostStreaming()) return;
      var pref = usageModelPref(official.modelId);
      if (!pref) return;
      var surfaceId = String(conversationUsage.surfaceId || '');
      var scope = surfaceId + '|' + official.modelId;
      var ledger = conversationUsage.prefLedger;
      if (!ledger || ledger.scope !== scope) {
        ledger = conversationUsage.prefLedger = { scope: scope, context: '', thinking: '' };
      }
      // 先判断「需要写吗」；缓存可能落后一拍，真要写时再现读官方桥。
      var prefLength = usageNumber(pref.contextLength);
      var cachedLengths = official.lengths || [];
      var needContext = prefLength > 0 && cachedLengths.indexOf(prefLength) >= 0 &&
        usageNumber(official.selectedLength) !== prefLength && ledger.context !== String(prefLength);
      var cachedPlan = usageThinkStops(official);
      var cachedTarget = usageModelPrefThinkIndex(official.modelId, cachedPlan.stops);
      var cachedHost = cachedPlan.stops[usageThinkIndex(official, cachedPlan.stops)];
      var needThinking = !cachedPlan.locked && cachedTarget >= 0 &&
        (!cachedHost || cachedHost.value !== cachedPlan.stops[cachedTarget].value) &&
        ledger.thinking !== cachedPlan.stops[cachedTarget].value;
      if (!needContext && !needThinking) return;
      var live = usageOfficialContext();
      if (!live || !live.modelId || String(live.modelId) !== String(official.modelId)) return;
      var writes = 0;
      // 上下文窗口：档位表里确实有这一档、宿主当前又不是它，才补写一次。
      var liveLengths = live.lengths || [];
      if (prefLength > 0 && typeof live.onContextWindow === 'function' &&
          liveLengths.indexOf(prefLength) >= 0 && usageNumber(live.selectedLength) !== prefLength &&
          ledger.context !== String(prefLength)) {
        ledger.context = String(prefLength);
        var sorted = liveLengths.slice().sort(function (a, b) { return usageNumber(a) - usageNumber(b); });
        setUsageSliderDraft('context', prefLength, sorted.indexOf(prefLength), usageWindowLabel(prefLength));
        live.onContextWindow(prefLength);
        writes++;
      }
      // 思考强度：按记住的档位找停靠点，宿主回报的值不同才补写一次。
      var plan = usageThinkStops(live);
      var target = usageModelPrefThinkIndex(live.modelId, plan.stops);
      if (!plan.locked && target >= 0) {
        var stop = plan.stops[target];
        var hostStop = plan.stops[usageThinkIndex(live, plan.stops)];
        var hostValue = hostStop ? hostStop.value : '';
        var canWrite = stop.value === 'off' || stop.value === 'on'
          ? typeof live.onThinking === 'function'
          : typeof live.onEffort === 'function';
        if (canWrite && hostValue !== stop.value && ledger.thinking !== stop.value) {
          ledger.thinking = stop.value;
          setUsageSliderDraft('thinking', stop.value, target, stop.label);
          if (stop.value === 'off' || stop.value === 'on') live.onThinking(stop.value !== 'off');
          else live.onEffort(stop.value);
          writes++;
        }
      }
      if (!writes) return;
      // 宿主偏好异步落盘：作废读数缓存并补两拍重绘，滑条先按本地草稿显示。
      conversationUsage.officialCacheAt = 0;
      conversationUsage.metricsDirty = true;
      syncUsageOfficialViews(300);
      syncUsageOfficialViews(900);
    }
    // 变更签名：流式期间 store 频繁触发，只有消息数/末条状态变化才重算（800ms tick 与 subscribe 共用）
    function usageSignature(messages) {
      // 官方读数字段单独进签名：用户从宿主选择器改窗口或思考强度时，
      // 消息没有变化也要重渲，折叠行和浮层才不会停在旧值。
      var official = usageOfficialContextCached();
      // 模型身份 / 档位表 / 思考档位都要进签名：用户在宿主自己的选择器里换模型时，
      // 消息没有变化，但模型名、上下文档位与思考强度整套都变了，不进签名就不会重绘。
      var officialSig = official
        ? official.modelId + ':' + (official.modelOptions || []).length + ':' +
          (official.lengths || []).join(',') + ':' + (official.efforts || []).join(',') + ':' +
          (official.supportsThinking ? 1 : 0) + ':' + (official.canDisableThinking ? 1 : 0) + ':' +
          official.used + ':' + official.limit + ':' + official.selectedLength + ':' +
          official.categories.systemPrompt + ':' + official.categories.conversation + ':' +
          official.categories.tools + ':' + official.categories.mcp + ':' + official.categories.skills + ':' +
          (official.isThinking ? 1 : 0) + ':' + official.effort
        : '';
      if (!Array.isArray(messages) || !messages.length) return '0|' + officialSig;
      // 消息数组末尾可能追加时间线/压缩分隔符等合成消息（宿主常把它们排在流式回答之后）：
      // 判定是否仍在生成必须回看最近一条真实消息，否则分隔符的 complete:true 会让签名
      // 停止逐秒变化、卡片冻结在压缩前的读数上。
      var last = messages[messages.length - 1] || {};
      for (var si = messages.length - 1; si >= 0; si--) {
        var sigCandidate = messages[si] || {};
        if (conversationUsageSyntheticMessage(sigCandidate)) continue;
        last = sigCandidate;
        break;
      }
      var lastExtra = last.extra && typeof last.extra === 'object' ? last.extra : {};
      var usage = last.usage || {};
      // 积分/思考/完成时间可能比 token 晚一拍写入同一条消息；不进签名会让
      // 本轮积分、思考强度与耗时停在旧值，直到下一条消息才刷新。
      // 流式期间秒表、耗时与会话合计每秒都要走：把「第几秒」也打进签名，
      // 600ms/1s 的 tick 才会真的重算一次 liveTurn，而不是停在上一帧。
      // 进行中直接看消息本身（末条是用户消息，或末条回答还没终态），不依赖
      // 「上一拍是否已经识别出 live」：否则流式刚开始的那一拍不进签名，
      // 会话指标要等这一轮结束才动。complete:true 但 isRequestTerminal:false
      // 属于「出了快照、请求还在继续」，同样按进行中处理。
      var lastRole = conversationUsageRole(last);
      var liveActive = !!(conversationUsage.state && conversationUsage.state.live) ||
        lastRole === 'user' ||
        (lastRole === 'assistant' && conversationUsageMessageLive(last));
      var liveTick = liveActive
        ? '|live' + Math.floor(Date.now() / 1000)
        : '';
      // 终态标记/取消态/处理起点都要进签名：宿主在工具执行间隙只翻这些字段而不动
      // usage，不进签名这一拍就不会重算，live 无法建立或收尾。
      var lastLiveState = (last.complete === true ? 1 : 0) + ':' +
        (Object.prototype.hasOwnProperty.call(lastExtra, 'isRequestTerminal') ? (lastExtra.isRequestTerminal === true ? 1 : 0) : '-') + ':' +
        (last.isCancelled === true || lastExtra.isCancelled === true ? 1 : 0) + ':' +
        String(lastExtra.status || lastExtra.protocolStatus || last.status || '');
      return (conversationUsage.surfaceId || '') + '|' + messages.length + '|' + (last.id || '') + '|' + lastLiveState + '|' +
        (usage.total_tokens != null ? usage.total_tokens : (usage.totalTokens != null ? usage.totalTokens : '')) + '|' +
        (usage.inputTokens != null ? usage.inputTokens : '') + '|' +
        (usage.outputTokens != null ? usage.outputTokens : '') + '|' +
        (usage.credit != null ? usage.credit : '') + '|' +
        (conversationUsageThinkingTokens(usage) || '') + '|' +
        (conversationUsageCacheRead(usage, last) || '') + '|' + (conversationUsageCacheWrite(usage, last) || '') + '|' +
        (conversationUsageContextTokens(usage) || '') + '|' + (conversationUsageContextLimit(usage) || '') + '|' +
        (last.finishTime != null ? last.finishTime : '') + '|' +
        (conversationUsageTimeStart(last) || '') + '|' + (conversationUsageTime(last) || '') + '|' +
        (conversationUsageProcessingStarted(last) || '') + '|' +
        (resolveContextLimit() || '') + '|' + officialSig + liveTick;
    }
    // 主对话消息落终态后，只有子智能体 / 团队仍在后台执行才维持动效 live。
    // 不能拿 isBusy / isRunActive / isTurnActive / isSending 当信号：这些字段由
    // 宿主 state 派生，会话结束后宿主 state 可能停在 working，派生字段跟着常真，
    // 会让已经结束的对话一直显示进行中。宿主判断团队未收尾用的是同一组字段
    // （teamTaskStatus / hasActiveChildAgents / hasUnsettledTeamRuntime），照此取。
    function usageLiveHints() {
      var controller = conversationUsage.controller;
      if (!controller || typeof controller.getSessionViewState !== 'function') return null;
      var view = null;
      try { view = controller.getSessionViewState(); } catch (_) { return null; }
      if (!view) return null;
      var teamRunning = String(view.teamTaskStatus || '').toLowerCase() === 'running' ||
        view.hasActiveChildAgents === true || view.hasUnsettledTeamRuntime === true;
      if (!teamRunning) return null;
      // 宿主会话 store 的团队/子智能体标记会残留：团队收尾后宿主不再回写这三个字段，
      // 会话已经结束仍报 hasActiveChildAgents / teamTaskStatus=running，只信它们会让
      // 已经结束的对话一直显示进行中。侧边栏会话记录是宿主落盘的会话状态（官方卡片
      // 按它显示完成/运行中），记录已是终态时，残留标记再怎么报都不再维持 live。
      var conversationId = controller.conversationId || view.conversationId ||
        (conversationUsage.surface && conversationUsage.surface.id) || '';
      if (usageLiveTerminalStatus(usageLiveConversationStatus(conversationId))) return null;
      return { sessionRunning: true };
    }
    function usageLiveTerminalStatus(status) {
      return /^(completed|complete|done|stopped|stop|cancelled|canceled|failed|fail|error|terminated|archived|killed|ended|end|success|succeeded)$/
        .test(String(status || '').trim().toLowerCase());
    }
    function usageLiveConversationStatus(conversationId) {
      var id = String(conversationId || '').trim();
      if (!id) return '';
      if (typeof WBS_COMPAT === 'undefined' || !WBS_COMPAT ||
        typeof WBS_COMPAT.findConversationListRecords !== 'function') return '';
      if (typeof document === 'undefined' || !document) return '';
      var records = null;
      try { records = WBS_COMPAT.findConversationListRecords(document); } catch (_) { return ''; }
      if (!Array.isArray(records)) return '';
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (!record || String(record.id || '') !== id) continue;
        return String(record.status || '').trim().toLowerCase();
      }
      return '';
    }
    function maybeRenderUsage(messages) {
      conversationUsage.messages = Array.isArray(messages) ? messages : [];
      var sig = usageSignature(messages);
      var changed = sig !== conversationUsage.lastSig;
      var now = Date.now();
      // 上一拍在生成、这一拍已落定：最后一次解码步通常刚写进会话 JSONL，
      // 立刻补拉一次请求级用量，别让终态卡片停在上一拍的旧数上等空闲节流。
      var tail = Array.isArray(messages) && messages.length ? messages[messages.length - 1] : null;
      // 末尾可能是压缩分隔符/时间线事件：回看最近一条真实消息判定是否仍在生成。
      if (tail) {
        for (var ti = messages.length - 1; ti >= 0; ti--) {
          var tailCandidate = messages[ti] || {};
          if (conversationUsageSyntheticMessage(tailCandidate)) continue;
          tail = tailCandidate;
          break;
        }
      }
      var tailRole = tail ? conversationUsageRole(tail) : '';
      var tailLive = !!tail && (tailRole === 'user' ||
        (tailRole === 'assistant' && conversationUsageMessageLive(tail)));
      if (conversationUsage.state && conversationUsage.state.live && !tailLive) {
        conversationUsage.requestUsageForce = true;
      }
      // 子智能体用量与请求级用量独立于消息签名：子任务收尾/新步骤写入时主消息可能
      // 一点变化都没有，只能靠这里的节流轮询把新增用量补进来。
      refreshUsageSubagentUsage();
      // noteUsageTiming 是 O(消息数) 的计时兜底。签名没变时最多 15 秒校正一次，
      // 不再让 800ms 心跳在空闲长会话里反复全量遍历；流式期间签名每秒都会变，
      // 仍然逐拍补齐首字/完成时间。
      var timingDue = !conversationUsage.timingAt || now - conversationUsage.timingAt >= 15000;
      if (!changed && !timingDue) return;
      if (changed) conversationUsage.lastSig = sig;
      if (changed || timingDue) {
        conversationUsage.timingAt = now;
        noteUsageTiming(conversationUsage.messages, String(conversationUsage.surface && conversationUsage.surface.id || ''));
      }
      if (!changed) return;
      renderConversationUsage(applySubagentUsage(collectConversationUsage(messages, usageLiveHints(), conversationUsage.timing, conversationUsage.requestUsage), conversationUsage.subagentUsage));
      syncMessageUsageCards(conversationUsage.state);
    }
    // 当前会话 id：surface 的 data-root-id 与 controller 的 conversationId 应该是同一个；
    // 取不到时返回空串，宁可不补也不把别的会话用量算进来。
    function usageSubagentConversationId() {
      var surfaceId = conversationUsage.surface && conversationUsage.surface.id;
      if (surfaceId) return String(surfaceId);
      var controller = conversationUsage.controller;
      return String(controller && controller.conversationId || '');
    }
    // 生成中 1 秒、空闲 6 秒、低负载 12 秒拉一次：子智能体文件可能到 MB 级，
    // 守护进程按 mtime+size 增量命中缓存，这里只负责别把请求打得太密。
    function usageSubagentGap() {
      var live = !!(conversationUsage.state && conversationUsage.state.live);
      if (live) return 1000;
      return wbsLiteModeActive() ? 12000 : 6000;
    }
    // 当前会话最新一轮（进行中优先）的请求 id：用来判断请求级用量缓存是否已覆盖到它。
    function usageLatestRequestId() {
      var state = conversationUsage.state;
      if (!state) return '';
      if (state.liveTurn && state.liveTurn.requestId) return String(state.liveTurn.requestId);
      var turns = state.turns || [];
      for (var i = turns.length - 1; i >= 0; i--) {
        if (turns[i] && turns[i].requestId) return String(turns[i].requestId);
      }
      return '';
    }
    function usageRequestUsageCovers(requestUsage, requestId) {
      if (!requestId || !requestUsage || !requestUsage.found || !Array.isArray(requestUsage.requests)) return false;
      for (var i = 0; i < requestUsage.requests.length; i++) {
        if (requestUsage.requests[i] && String(requestUsage.requests[i].requestId) === requestId) return true;
      }
      return false;
    }
    function refreshUsageSubagentUsage() {
      var id = usageSubagentConversationId();
      if (!id || !/^[A-Za-z0-9_-]{6,120}$/.test(id)) return;
      var now = Date.now();
      // 请求卡住时不能让开关永久停在 pending：30 秒后放行下一次。
      // pending 按会话记：旧会话的请求挂起不能挡住新会话的刷新。
      if (conversationUsage.subagentPending && conversationUsage.subagentPendingFor === id
        && now - conversationUsage.subagentPendingAt < 30000) return;
      var gap = usageSubagentGap();
      var wantedRequestId = usageLatestRequestId();
      // 最新一轮还没出现在请求级用量里（新一轮刚开/刚落定正在写 JSONL）：尽快补拉。
      if (wantedRequestId && !usageRequestUsageCovers(conversationUsage.requestUsage, wantedRequestId)) {
        gap = Math.min(gap, 600);
      }
      var forced = conversationUsage.requestUsageForce === true && conversationUsage.subagentFor === id;
      if (conversationUsage.subagentFor === id && now - conversationUsage.subagentAt < gap && !forced) return;
      conversationUsage.requestUsageForce = false;
      var requestSeq = (conversationUsage.subagentRequestSeq || 0) + 1;
      conversationUsage.subagentRequestSeq = requestSeq;
      conversationUsage.subagentPending = true;
      conversationUsage.subagentPendingFor = id;
      conversationUsage.subagentPendingAt = now;
      api('/api/session-usage?conversationId=' + encodeURIComponent(id)).then(function (result) {
        // 切会话后旧请求才回来：不能改新会话的 pending / 缓存时间。
        if (conversationUsage.subagentRequestSeq !== requestSeq) return;
        conversationUsage.subagentPending = false;
        conversationUsage.subagentPendingFor = '';
        conversationUsage.subagentAt = Date.now();
        conversationUsage.subagentFor = id;
        // 请求回来时用户可能已经切走：旧会话的摘要不能盖到新会话上。
        if (usageSubagentConversationId() !== id) return;
        conversationUsage.subagentUsage = result && result.subagents ? result.subagents : null;
        conversationUsage.requestUsage = result && result.requestUsage ? result.requestUsage : null;
        if (!conversationUsage.messages) return;
        var state = applySubagentUsage(collectConversationUsage(conversationUsage.messages, usageLiveHints(), conversationUsage.timing, conversationUsage.requestUsage), conversationUsage.subagentUsage);
        renderConversationUsage(state);
        syncMessageUsageCards(state);
      }).catch(function () {
        // 旧版守护进程没有这个接口或文件暂不可读：保持主对话读数，不弹错。
        if (conversationUsage.subagentRequestSeq !== requestSeq) return;
        conversationUsage.subagentPending = false;
        conversationUsage.subagentPendingFor = '';
        conversationUsage.subagentAt = Date.now();
        conversationUsage.subagentFor = id;
      });
    }
    // 直接从 store 取一次最新消息：开窗与切会话时用，不等订阅回调的下一拍。
    function refreshUsageMessagesFromStore() {
      var controller = conversationUsage.controller;
      if (!controller || !controller.messageStore) return false;
      var snapshot = null;
      try { snapshot = controller.messageStore.getState(); } catch (_) { snapshot = null; }
      if (!snapshot || !Array.isArray(snapshot.messages)) return false;
      maybeRenderUsage(snapshot.messages);
      return true;
    }
    function bindUsageController(controller) {
      if (conversationUsage.controller === controller) {
        if (controller && controller.messageStore) {
          var cur = null;
          try { cur = controller.messageStore.getState(); } catch (_) { cur = null; }
          maybeRenderUsage(cur && cur.messages);
        }
        return;
      }
      if (conversationUsage.unsubscribe) {
        try { conversationUsage.unsubscribe(); } catch (_) {}
        conversationUsage.unsubscribe = null;
      }
      conversationUsage.controller = controller || null;
      conversationUsage.messages = null;
      conversationUsage.lastSig = '';
      renderConversationUsage(null);
      if (!controller || !controller.messageStore) return;
      var store = controller.messageStore;
      var refreshScheduled = false;
      function refresh(state) {
        if (conversationUsage.controller !== controller) return;
        if (refreshScheduled) return;
        refreshScheduled = true;
        var raf = window.requestAnimationFrame || function (cb) { return window.setTimeout(cb, 16); };
        raf(function () {
          refreshScheduled = false;
          if (conversationUsage.controller !== controller) return;
          var s = state;
          if (!s || !Array.isArray(s.messages)) {
            try { s = store.getState(); } catch (_) { s = null; }
          }
          maybeRenderUsage(s && s.messages);
        });
      }
      try { conversationUsage.unsubscribe = store.subscribe(refresh); } catch (_) { conversationUsage.unsubscribe = null; }
      try { refresh(store.getState()); } catch (_) {}
    }
    // 实际工作节奏：生成中 / 浮层展开时保持 800ms（读数要跟手），
    // 空闲时拉长到 1.6s，低负载再翻倍到 4s。心跳仍是 800ms，
    // 所以切换开关或窗口恢复可见后无需重建定时器即可立即生效。
    function usagePollGap() {
      var live = !!(conversationUsage.state && conversationUsage.state.live);
      var open = !!(conversationUsage.popover && !conversationUsage.popover.hidden);
      if (live || open) return 800;
      return wbsLiteModeActive() ? 4000 : 1600;
    }
    function syncConversationUsage(force) {
      if (!alive) return;
      if (WBS_USAGE_GENERATION !== window.__wbsUsageGeneration) {
        stopUsageTicker();
        return;
      }
      var perf = conversationUsage.perf;
      if (perf) perf.syncTicks++;
      // 页面不可见时宿主不会更新读数，也不会有用户操作；停掉整条链路
      // （工具条定位、会话探测、卡片修补），可见性恢复时强制补一拍。
      // 例外：注入后的第一拍仍执行一次，保证后台注入的实例也把入口挂上；
      // 此后隐藏状态一律跳过，避免窗口最小化后还在空转。
      if (document.visibilityState === 'hidden') {
        if (conversationUsage.mountedOnce) {
          if (perf) perf.syncSkippedHidden++;
          return;
        }
        conversationUsage.mountedOnce = true;
      }
      var syncNow = Date.now();
      // 切会话不能等空闲轮询节奏：每拍先做一次极轻的选中行比对，变了立即同步，
      // 否则低负载下最长要 4 秒后小窗才跟着换数据。
      if (!force) {
        var quickRow = document.querySelector('.agents-conversation-row.is-selected[data-conversation-id]');
        var quickId = quickRow ? String(quickRow.getAttribute('data-conversation-id') || '') : '';
        if (quickId && quickId !== String(conversationUsage.surfaceId || '')) force = true;
      }
      if (!force && conversationUsage.lastSyncAt && syncNow - conversationUsage.lastSyncAt < usagePollGap()) {
        if (perf) perf.syncSkippedGap++;
        return;
      }
      if (perf) perf.syncRuns++;
      conversationUsage.lastSyncAt = syncNow;
      // 入口只跟输入工具条走，不依赖选中会话；工具条重建时按钉住状态恢复。
      // daddy小窗 与 会话指标 是两个独立开关：关掉小窗只收起入口与浮层，
      // 消息卡继续按自己的开关刷新；两个都关掉才停整条链路。
      var windowReady = false;
      if (conversationUsageEnabled) windowReady = ensureUsageLauncher();
      if (!windowReady) {
        if (conversationUsage.setConfigMode) conversationUsage.setConfigMode(false);
        if (conversationUsage.launcher) {
          conversationUsage.launcher.hidden = true;
          // 进行中和图标是一体的，图标下线时呼吸环与计时一起灭。
          conversationUsage.launcher.classList.remove('is-live');
        }
        if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.hidden = true;
        if (conversationUsage.popover) conversationUsage.popover.hidden = true;
        closeUsageModelMenu();
        hideUsageSliderConfig();
        // 工具条只是短暂重建，钉住状态是用户选择，不能在这里改内存或落盘；
        // 等工具条回来后会按 pinned 自动恢复常显。
      }
      if (!conversationUsageEnabled && !messageUsageEnabled) {
        stopUsageTicker();
        bindUsageController(null);
        conversationUsage.surface = null;
        conversationUsage.state = null;
        removeUsageMessageCards();
        return;
      }
      conversationUsage.openMode = wbsUsagePref('openMode');
      // 宿主切深浅色时没有任何事件通知我们：每拍比一次，变了就重刷整窗强调色
      // （深色用 accentDark），暂存按钮 / 快捷短语也跟着换。
      // 走 1 秒缓存，避免在没有主题标记的宿主里每拍强制 getComputedStyle。
      var darkNow = usageThemeDarkCached() ? 1 : 0;
      if (conversationUsage.themeDarkFlag !== darkNow) {
        conversationUsage.themeDarkFlag = darkNow;
        applyUsageSliderStyle();
      }
      if (windowReady) ensureUsageNodes();
      var surface = usageSurface();
      conversationUsage.surface = surface;
      var nextSurfaceId = String(surface && surface.id || '');
      var prevSurfaceId = String(conversationUsage.surfaceId || '');
      var surfaceChanged = nextSurfaceId !== prevSurfaceId;
      if (surfaceChanged) {
        // 切会话：旧读数、旧签名、旧消息卡全部立刻作废，并马上画成空态；
        // 新会话消息到齐前的这段时间宁可是「—」，也不能停留在上一个会话的用量上。
        conversationUsage.surfaceId = nextSurfaceId;
        conversationUsage.lastSig = '';
        conversationUsage.messages = [];
        conversationUsage.state = null;
        conversationUsage.pendingSwitchAt = Date.now();
        // 子智能体摘要按会话取：切走就要作废，否则新会话第一帧会带着旧会话的 Token。
        conversationUsage.subagentUsage = null;
        // 请求级真实用量同样按会话取，旧会话的请求列表不能套到新会话的轮次上。
        conversationUsage.requestUsage = null;
        conversationUsage.requestUsageForce = false;
        conversationUsage.subagentFor = '';
        conversationUsage.subagentAt = 0;
        // 旧会话还在路上的子用量请求一并作废，不再占着新会话的 pending。
        conversationUsage.subagentRequestSeq = (conversationUsage.subagentRequestSeq || 0) + 1;
        conversationUsage.subagentPending = false;
        conversationUsage.subagentPendingFor = '';
        conversationUsage.subagentPendingAt = 0;
        // 官方读数、档位表、上下文分母同样是上一个会话的：全部作废，
        // 否则第一帧画的是旧窗口与旧模型。输入区被宿主复用时这些缓存
        // 不会自己失效，必须在这里清一次。
        resetUsageProviderCaches();
        removeUsageMessageCards();
        renderConversationUsage(collectConversationUsage([]));
        // 宿主异步换 DOM：稍后连补几拍，新会话消息到齐后立刻画出来。
        // 新会话的输入区与官方 provider 在慢机器上要一秒左右才挂稳，
        // 只补 180/360 会错过，小窗就停在空态直到用户点一下模型。
        // 每拍都强制重画一次：空会话的消息签名只由官方读数构成，宿主回包前后
        // 可能一模一样，只靠签名门槛会把第一帧的旧模型/旧窗口永久留在窗口里。
        var repaintAfterSwitch = function () {
          if (!alive || String(conversationUsage.surfaceId || '') !== nextSurfaceId) return;
          conversationUsage.lastSig = '';
          conversationUsage.officialCacheAt = 0;
          conversationUsage.metricsDirty = true;
          syncConversationUsage(true);
          if (conversationUsage.controller) refreshUsageMessagesFromStore();
          renderConversationUsage(conversationUsage.state);
          syncMessageUsageCards(conversationUsage.state);
        };
        setBuildTimeout(repaintAfterSwitch, 180);
        setBuildTimeout(repaintAfterSwitch, 360);
        setBuildTimeout(repaintAfterSwitch, 700);
        setBuildTimeout(repaintAfterSwitch, 1200);
        setBuildTimeout(repaintAfterSwitch, 2000);
      }
      bindUsageController(surface ? usageController(surface.id) : null);
      // CodeDaddy 的 CN 新版聊天没有带 messageStore 的 controller，
      // 但官方消息数组就在消息列表的 props 上；没有 controller 时每拍直读，
      // 否则 daddy 小窗与会话指标卡会永远停在空态。
      // 刚切会话的 320ms 内不读消息：此时 fiber 里多半还是上一个会话的旧数组。
      var switchPending = !!(conversationUsage.pendingSwitchAt &&
        Date.now() - conversationUsage.pendingSwitchAt < 320);
      if (!conversationUsage.controller && !switchPending) {
        var hostMessages = usageFiberMessages();
        if (hostMessages && hostMessages.length) {
          conversationUsage.pendingSwitchAt = 0;
          maybeRenderUsage(hostMessages);
        } else if (conversationUsage.pendingSwitchAt) {
          // 新会话还没挂出消息（或本来就是空会话）：保持空态，别停在旧会话读数上。
          conversationUsage.pendingSwitchAt = 0;
          maybeRenderUsage([]);
        }
      }
      // 工具条重建后按落盘的钉住状态恢复常显，避免「内存已取消、刷新又复活」。
      if (windowReady && conversationUsage.pinned && conversationUsage.popover && conversationUsage.popover.hidden) {
        setUsageDetailOpen(true);
      }
      // 宿主消息不再变化时，子智能体可能还在收尾：每拍按节流补一次摘要拉取，
      // 否则要等到下一次消息签名变化，会话 Token 才会把子智能体算进去。
      refreshUsageSubagentUsage();
      // 宿主虚拟列表会反复重建消息节点；每拍补一次卡片，卡片自身用签名跳过无变化重绘。
      syncMessageUsageCards(conversationUsage.state);
      // 小窗关闭时消息卡仍需要秒表推进流式耗时；renderConversationUsage 早退时
      // 不会走到 startUsageTicker，这里按会话指标开关补一次。
      if (messageUsageEnabled) startUsageTicker();
    }
    function setConversationUsageEnabled(enabled) {
      conversationUsageEnabled = !!enabled;
      try { localStorage.setItem(CONVERSATION_USAGE_ENABLED_KEY, conversationUsageEnabled ? '1' : '0'); } catch (_) {}
      conversationUsage.lastSyncAt = 0;
      syncConversationUsage(true);
    }
    function onUsagePrefsChanged() {
      conversationUsage.openMode = wbsUsagePref('openMode');
      applyUsageSliderStyle();
      if (conversationUsage.state) {
        conversationUsage.lastSig = '';
        renderConversationUsage(conversationUsage.state);
      }
      syncUsageAppearanceControls();
      // 在侧边栏「显示内容」里把最后一项也移到隐藏后，小窗自动收起：
      // 此时窗口里已经没有任何指标，继续挂着只会遮住会话。
      closeUsageIfEmpty();
    }
    listen(window, 'wbs-usage-prefs', onUsagePrefsChanged);
    // 启动即把主题强调色写到根节点：即使 daddy 小窗被关掉，暂存按钮与快捷短语面板
    // 也要有 --wbs-theme-accent，不能退回默认蓝。
    applyUsageSliderStyle();
    setBuildInterval(syncConversationUsage, 800);
    setBuildTimeout(syncConversationUsage, 120);
    // 点击会话列表条目时立刻补两拍：宿主 DOM 是异步替换的，60ms 先发现新选中会话
    // 并清掉旧读数，320ms 再对齐新会话的消息与官方读数；否则空闲节奏下要等几秒。
    listen(document, 'click', function (event) {
      var target = event.target;
      var row = target && target.closest ? target.closest('[data-conversation-id]') : null;
      if (!row) return;
      conversationUsage.lastSyncAt = 0;
      setBuildTimeout(function () { syncConversationUsage(true); }, 60);
      setBuildTimeout(function () { syncConversationUsage(true); }, 320);
    }, true);
    listen(document, 'visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        // 后台页不跑秒表；数据本身也没有变化。
        stopUsageTicker();
        return;
      }
      // 回到前台立即补一拍，不等 800ms 心跳；随后恢复 ticker。
      conversationUsage.lastSyncAt = 0;
      syncConversationUsage(true);
      startUsageTicker();
    });
    registerDisposer(function () {
      if (conversationUsage.unsubscribe) { try { conversationUsage.unsubscribe(); } catch (_) {} }
      if (conversationUsage.hoverTimer) clearTimeout(conversationUsage.hoverTimer);
      if (conversationUsage.tickTimer) clearInterval(conversationUsage.tickTimer);
      // 卡片补挂定时器、拖拽/调宽会话与 body 级浮层都要随模块销毁一起清掉，
      // 否则重复注入或刷新后会留下孤儿定时器与监听。
      if (conversationUsage.cardSyncTimer) { clearTimeout(conversationUsage.cardSyncTimer); conversationUsage.cardSyncTimer = null; }
      if (conversationUsage.discountTimer) { clearTimeout(conversationUsage.discountTimer); conversationUsage.discountTimer = null; }
      if (conversationUsage.dragCleanup) { try { conversationUsage.dragCleanup(false); } catch (_) {} conversationUsage.dragCleanup = null; }
      if (conversationUsage.resizeCleanup) { try { conversationUsage.resizeCleanup(false); } catch (_) {} conversationUsage.resizeCleanup = null; }
      if (conversationUsage.modelMenu) conversationUsage.modelMenu.remove();
      if (conversationUsage.modelTip) conversationUsage.modelTip.remove();
      clearStylePanelIdle();
      if (conversationUsage.sliderConfig) conversationUsage.sliderConfig.remove();
      // 消息卡挂在宿主消息流里，重复注入时保留给下一代实例接管：
      // 新实例首拍会按 data-wbs-card-sig 复用或替换，不会出现「重注入后卡片空一截」；
      // 真正的关闭入口是设置里的「会话指标」，那里会显式 removeUsageMessageCards()。
      // 整体销毁时统一入口的守护也会停掉，这里可以直接摘掉节点。
      if (conversationUsage.launcher) conversationUsage.launcher.remove();
      if (conversationUsage.popover) conversationUsage.popover.remove();
      conversationUsage.launcher = null;
      conversationUsage.popover = null;
      conversationUsage.modelMenu = null;
      conversationUsage.modelTip = null;
      conversationUsage.modelTipRow = null;
      conversationUsage.modelTipSig = '';
      conversationUsage.modelTipPointer = null;
      conversationUsage.sliderConfig = null;
      conversationUsage.pinned = false;
      conversationUsage.tickTimer = null;
      conversationUsage.controller = null;
      conversationUsage.modelMeta = null;
      conversationUsage.modelIcons = null;
      conversationUsage.discountCache = null;
      conversationUsage.cardAccent = null;
    });
    var toastRuntime = window.__wbsToastRuntime;
    if (!toastRuntime) throw new Error('通知组件未加载');
    registerDisposer(function () { toastRuntime.destroy(); });
    function toast(msg, isErr, targetRoot, level, id) {
      if (!alive) return;
      var options = { message: wbsTranslateString(String(msg == null ? '' : msg), WBS_LANGUAGE), level: level || (isErr ? 'error' : 'info') };
      if (id) options.id = id;
      return toastRuntime.show(options);
    }
    function dismissToast(id) {
      if (!alive || !id) return;
      try { toastRuntime.dismiss(id); } catch (_) {}
    }
    function receiveToast(detail) {
      if (!alive) throw new Error('通知组件已关闭');
      if (!detail || typeof detail !== 'object') return { ok: false, skipped: true };
      if (detail.action === 'dismiss') { toastRuntime.dismiss(detail.id); return { ok: true, id: detail.id }; }
      var payload = { message: wbsTranslateString(String(detail.message || ''), WBS_LANGUAGE) };
      if (detail.id) payload.id = detail.id;
      if (detail.level) payload.level = detail.level;
      if (detail.duration) payload.duration = detail.duration;
      var id = toastRuntime.show(payload);
      return { ok: true, id: id };
    }
    window.__wbsNotifyToast = receiveToast;
    registerDisposer(function () { if (window.__wbsNotifyToast === receiveToast) delete window.__wbsNotifyToast; });
    // 拉取 daemon 自动化通知并在面板内展示：不弹系统托盘气泡，不做静默 stub。
    var toastPollCursor = null;
    var toastPollBusy = false;
    function pollDaemonToasts() {
      if (!alive || toastPollBusy || document.visibilityState !== 'visible') return;
      toastPollBusy = true;
      var firstPoll = toastPollCursor === null;
      api('/api/notify/poll' + (firstPoll ? '' : '?since=' + toastPollCursor)).then(function (result) {
        if (!result) return;
        // 首次只同步游标 不重放 daemon 队列里此前累积的历史通知
        if (firstPoll) {
          if (Number.isFinite(result.cursor)) toastPollCursor = result.cursor;
          return;
        }
        if (Number.isFinite(result.cursor)) toastPollCursor = result.cursor;
        var events = Array.isArray(result.events) ? result.events : [];
        events.forEach(function (detail) {
          if (!detail || typeof detail !== 'object') return;
          try { receiveToast(detail); } catch (e) {}
        });
      }).catch(function () {}).finally(function () { toastPollBusy = false; });
    }
    var toastPollTimer = setInterval(pollDaemonToasts, 1200);
    registerDisposer(function () { clearInterval(toastPollTimer); });

    function isVisibleHealthNode(node) {
      if (!node || !node.isConnected || (node.closest && node.closest('.wbs-root'))) return false;
      var r = node.getBoundingClientRect && node.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) return false;
      var cs = getComputedStyle(node);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
    }

    function findBlockingPrompt() {
      var selectors = [
        '[role="dialog"]', '[class*="_dialog_"]', '[class*="_modal_"]', '[class*="_permission_"]',
        '[class*="_confirm_"]', '[class*="_decision_"]', '[class*="_approval_"]', '[class*="_question_"]', '[class*="_ask_"]',
        '[class*="permission-dialog"]', '[class*="confirm-dialog"]', '[class*="decision-dialog"]',
        // 官方 cb-chat-ui confirm-dialog（CSS Modules hash 类名，语义前缀无下划线包裹）
        '[class*="dialogOverlay"]', '[class*="dialogContainer"]', '[class*="dialogContent"]', '[class*="dialogFooter"]',
        '[class*="confirmDialog"]', '[class*="ConfirmDialog"]',
      ];
      var nodes = [];
      for (var i = 0; i < selectors.length; i++) {
        var found = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < found.length; j++) if (nodes.indexOf(found[j]) < 0) nodes.push(found[j]);
      }
      for (var k = nodes.length - 1; k >= 0; k--) {
        var node = nodes[k];
        if (!isVisibleHealthNode(node)) continue;
        var text = String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 4000) continue;
        var buttons = Array.prototype.map.call(node.querySelectorAll('button,[role="button"]'), function (b) {
          return String(b.innerText || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
        }).join(' ');
        var asks = /(确认|允许|授权|批准|执行|需要.*选择|是否继续|allow|approve|confirm|permission|continue)/i.test(text);
        var actions = /(允许|确认|批准|拒绝|取消|继续|是|否|allow|approve|deny|cancel|continue)/i.test(buttons);
        if (asks && actions) return { node: node, text: text.slice(0, 160) };
      }
      return null;
    }

    function findSessionError() {
      var selectors = [
        '[role="alert"]', '[class*="errorBanner"]', '[class*="_errorBanner_"]', '[class*="_retryBtn_"]', '[class*="_error_"]', '[class*="_failed_"]',
        '[class*="error-message"]', '[class*="errorMessage"]',
      ];
      var nodes = [];
      for (var i = 0; i < selectors.length; i++) {
        var found = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < found.length; j++) if (nodes.indexOf(found[j]) < 0) nodes.push(found[j]);
      }
      for (var k = nodes.length - 1; k >= 0; k--) {
        var node = nodes[k];
        if (!isVisibleHealthNode(node)) continue;
        var text = String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || !/(错误|失败|重试|超时|限流|429|5\d\d|error|failed|retry|timeout|rate limit)/i.test(text)) continue;
        return { node: node, text: text.slice(0, 160) };
      }
      return null;
    }

    function readAssistantHealth() {
      var selectors = [
        '[data-message-role="assistant"]', '[data-role="assistant"]', '[class*="assistantMessage"]',
        '[class*="_assistantMessage_"]', '[class*="assistant-message"]', '[class*="_assistant_"] .cb-markdown',
        '.cb-markdown[data-md-theme="answer"]', '.cb-markdown',
      ];
      var nodes = [];
      for (var i = 0; i < selectors.length; i++) {
        var found = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < found.length; j++) if (nodes.indexOf(found[j]) < 0 && isVisibleHealthNode(found[j])) nodes.push(found[j]);
      }
      if (!nodes.length) return { node: null, previousNode: null, hasAssistant: false, assistantTextLength: 0, hasCompletionActions: false, completionMarker: false, looksTruncated: false, streaming: false };
      var node = nodes[nodes.length - 1];
      var previousNode = nodes.length > 1 ? nodes[nodes.length - 2] : null;
      var text = String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
      var cls = String(node.className || '');
      var streaming = /(streaming|loading|generating|typing)/i.test(cls);
      var actionRoot = node;
      for (var up = 0; up < 5 && actionRoot.parentElement; up++) {
        actionRoot = actionRoot.parentElement;
        var actionText = Array.prototype.map.call(actionRoot.querySelectorAll('button,[role="button"], [class*="action"], [class*="toolbar"]'), function (b) {
          return String(b.innerText || b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
        }).join(' ');
        if (/(复制|重试|重新生成|继续|copy|retry|regenerate|continue)/i.test(actionText)) {
          return { node: node, previousNode: previousNode, hasAssistant: true, assistantTextLength: text.length, hasCompletionActions: true, completionMarker: /<!--\s*WBS_DONE\s*-->|\bWBS_DONE\b/i.test(text), looksTruncated: false, streaming: streaming };
        }
      }
      var looksTruncated = /(\.\.\.|…|正在$|等待$|调用$|执行$|结果如下[:：]?$)/.test(text);
      return { node: node, previousNode: previousNode, hasAssistant: true, assistantTextLength: text.length, hasCompletionActions: false, completionMarker: /<!--\s*WBS_DONE\s*-->|\bWBS_DONE\b/i.test(text), looksTruncated: looksTruncated, streaming: streaming };
    }

    function setSessionHealthResult(result) {
      sessionHealth.result = result;
      var statusEl = root && root.querySelector ? root.querySelector('#wbs-health-status') : null;
      var dot = root && root.querySelector ? root.querySelector('.wbs-fab-health-dot') : null;
      var labels = { blocked: '等待确认', error: '会话错误', suspected: '疑似未完成', running: '运行中', completed: '已完成', stopped: '已停止', settling: '整理中', idle: '' };
      var label = labels[result.status] !== undefined ? labels[result.status] : result.status;
      if (statusEl) {
        statusEl.textContent = label;
        statusEl.className = 'wbs-health-status ' + result.status;
        statusEl.title = result.status === 'suspected' ? '回复已停止 但没有发现明确完成证据' : (result.reason || '');
      }
      if (dot) {
        dot.className = 'wbs-fab-health-dot ' + result.status;
        dot.title = label || '会话状态';
        dot.style.display = result.status === 'idle' || result.status === 'completed' ? 'none' : '';
      }
      if (result.status !== sessionHealth.lastStatus && (result.status === 'blocked' || result.status === 'error' || result.status === 'suspected')) {
        var msg = result.status === 'blocked' ? '会话正在等待决策确认' : result.status === 'error' ? '会话出现模型或网络错误' : '会话疑似异常停止 请检查结尾内容';
        toast(msg, result.status === 'error', root);
      }
      sessionHealth.lastStatus = result.status;
    }

    function scanSessionHealth() {
      if (!alive) return;
      var sid = getConversationId();
      if (sid !== sessionHealth.sessionId) {
        sessionHealth.sessionId = sid;
        sessionHealth.observed = false;
        sessionHealth.manualStop = false;
        sessionHealth.generationAt = 0;
        sessionHealth.lastBusyAt = 0;
        sessionHealth.baselineAssistantNode = null;
        sessionHealth.baselineAssistantTextLength = 0;
        sessionHealth.lastStatus = 'idle';
      }
      var blocked = findBlockingPrompt();
      var error = findSessionError();
      var busy = isAiBusy();
      var assistant = readAssistantHealth();
      if ((blocked || error) && !sessionHealth.observed) {
        sessionHealth.observed = true;
        sessionHealth.generationAt = Date.now() - 3000;
        sessionHealth.lastBusyAt = Date.now() - 3000;
        sessionHealth.baselineAssistantNode = assistant.node;
        sessionHealth.baselineAssistantTextLength = assistant.assistantTextLength;
      }
      if (busy && !sessionHealth.observed) {
        sessionHealth.observed = true;
        sessionHealth.generationAt = Date.now();
        sessionHealth.baselineAssistantNode = assistant.streaming ? assistant.previousNode : assistant.node;
        sessionHealth.baselineAssistantTextLength = assistant.streaming && assistant.previousNode ? Number(assistant.previousNode.textContent || '').length : assistant.assistantTextLength;
      }
      if (busy) sessionHealth.lastBusyAt = Date.now();
      var assistantChanged = !sessionHealth.baselineAssistantNode
        ? (assistant.hasAssistant && assistant.assistantTextLength > 0)
        : (assistant.node !== sessionHealth.baselineAssistantNode || assistant.assistantTextLength > sessionHealth.baselineAssistantTextLength);
      var idleForMs = sessionHealth.lastBusyAt ? Date.now() - sessionHealth.lastBusyAt : Date.now() - sessionHealth.generationAt;
      var result = classifySessionHealth({
        observed: sessionHealth.observed,
        blocked: !!blocked,
        error: !!error,
        busy: busy,
        idleForMs: idleForMs,
        hasAssistant: assistant.hasAssistant,
        assistantChanged: assistantChanged,
        assistantTextLength: assistant.assistantTextLength,
        hasCompletionActions: assistant.hasCompletionActions,
        completionMarker: assistant.completionMarker,
        looksTruncated: assistant.looksTruncated,
        manualStop: !!sessionHealth.manualStop,
      });
      setSessionHealthResult(result);
    }

    registerDisposer(function () {
      alive = false;
      for (var i = 0; i < buildTimeouts.length; i++) clearTimeout(buildTimeouts[i]);
      for (var j = 0; j < buildIntervals.length; j++) clearInterval(buildIntervals[j]);
      var cancelFrame = window.cancelAnimationFrame || clearTimeout;
      for (var k = 0; k < buildFrames.length; k++) cancelFrame(buildFrames[k]);
      buildTimeouts = [];
      buildIntervals = [];
      buildFrames = [];
    });

    var themeAudit = window.WBSThemeAudit && window.WBSThemeAudit.createThemeAudit
      ? window.WBSThemeAudit.createThemeAudit({
        schedule: requestBuildFrame,
        maxPerFlush: 50,
        now: Date.now,
        MutationObserver: window.MutationObserver,
        getComputedStyle: window.getComputedStyle ? window.getComputedStyle.bind(window) : null,
      })
      : null;
    var themeAuditRoot = null;
    var themeAuditGeneration = (Number(window.__wbsThemeAuditGeneration) || 0) + 1;
    window.__wbsThemeAuditGeneration = themeAuditGeneration;
    if (themeAudit) {
      window.__wbsThemeAudit = Object.freeze({
        summary: function () { return themeAudit.summary(); },
        active: function () { return themeAudit.active(); },
        generation: function () { return themeAuditGeneration; },
        root: function () { return themeAuditRoot ? themeAuditRoot.tagName + ':' + String(themeAuditRoot.className || '').slice(0, 120) : null; },
      });
    } else {
      window.__wbsThemeAudit = Object.freeze({
        summary: function () { return []; },
        active: function () { return false; },
        generation: function () { return themeAuditGeneration; },
        root: function () { return null; },
      });
    }
    var publicThemeAudit = window.__wbsThemeAudit;

    function isUsableThemeAuditRoot(node) {
      if (!node || !node.isConnected || node.closest('.wbs-root')) return false;
      if (node.hidden || node.getAttribute('aria-hidden') === 'true') return false;
      var hiddenAncestor = node.closest('[hidden],[aria-hidden="true"]');
      if (hiddenAncestor) return false;
      if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false;
      return true;
    }

    function findThemeAuditRoot() {
      var candidates = document.querySelectorAll(
        '[data-testid="message-list"],[class*="_chatMessageList_"],[class*="_messageList_"],' +
        '[data-view-id*="chat"] [class*="_messages_"],[class*="_conversationContent_"] [class*="_scrollContent_"]'
      );
      for (var i = candidates.length - 1; i >= 0; i--) {
        if (isUsableThemeAuditRoot(candidates[i])) return candidates[i];
      }
      return null;
    }

    function syncThemeAuditRoot() {
      if (!themeAudit || !alive) return;
      // 后台页不需要跟踪宿主主题；可见性恢复后由下一拍自动补上。
      if (document.visibilityState === 'hidden') return;
      var nextThemeRoot = findThemeAuditRoot();
      if (nextThemeRoot !== themeAuditRoot) {
        themeAuditRoot = nextThemeRoot;
        if (nextThemeRoot) themeAudit.bind(nextThemeRoot);
        else themeAudit.disconnect();
      }
    }

    registerDisposer(function () {
      if (themeAudit) themeAudit.disconnect();
      themeAuditRoot = null;
      if (window.__wbsThemeAudit === publicThemeAudit) {
        try { delete window.__wbsThemeAudit; } catch (e) { window.__wbsThemeAudit = null; }
      }
    });

    // 根节点（面板保持右下角，按钮拖动后水平回到右侧）
    var i18nTextSources = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
    var i18nAttrSources = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
    var i18nApplying = false;
    function applyI18n(scope) {
      if (!scope || !scope.ownerDocument) return;
      var isSkipped = function (el) {
        // data-wbs-i18n-skip 子树不参与翻译（如语言切换按钮需固定显示 中文/English）
        return !!(el && el.closest && el.closest('[data-wbs-i18n-skip]'));
      };
      i18nApplying = true;
      try {
        var nodeFilter = (scope.ownerDocument.defaultView && scope.ownerDocument.defaultView.NodeFilter) || { SHOW_TEXT: 4 };
        var walker = scope.ownerDocument.createTreeWalker(scope, nodeFilter.SHOW_TEXT);
        var node;
        while ((node = walker.nextNode())) {
          if (!node.parentNode || /^(SCRIPT|STYLE)$/.test(node.parentNode.nodeName)) continue;
          if (isSkipped(node.parentNode)) continue;
          var current = String(node.nodeValue || '');
          var previous = i18nTextSources && i18nTextSources.get(node);
          var source = previous && (current === previous.last || current === previous.translated) ? previous.source : current;
          var translated = wbsTranslateString(source, WBS_LANGUAGE);
          if (i18nTextSources) i18nTextSources.set(node, { source: source, translated: translated, last: translated });
          if (current !== translated) node.nodeValue = translated;
        }
        var elements = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
        var processElement = function (element) {
          if (!element || !element.hasAttribute) return;
          if (isSkipped(element) || (element.closest && element.closest('[data-wbs-i18n-skip]'))) return;
          ['title', 'aria-label', 'placeholder', 'alt', 'data-tip', 'aria-valuetext'].forEach(function (name) {
            if (!element.hasAttribute(name)) return;
            var currentAttr = element.getAttribute(name) || '';
            var attrs = i18nAttrSources && i18nAttrSources.get(element);
            var previousAttr = attrs && attrs[name];
            var sourceAttr = previousAttr && (currentAttr === previousAttr.last || currentAttr === previousAttr.translated) ? previousAttr.source : currentAttr;
            var translatedAttr = wbsTranslateString(sourceAttr, WBS_LANGUAGE);
            if (i18nAttrSources) {
              attrs = attrs || {};
              attrs[name] = { source: sourceAttr, translated: translatedAttr, last: translatedAttr };
              i18nAttrSources.set(element, attrs);
            }
            if (currentAttr !== translatedAttr) element.setAttribute(name, translatedAttr);
          });
        };
        if (scope.nodeType === 1 && !isSkipped(scope)) processElement(scope);
        else if (scope.nodeType === 1 && isSkipped(scope)) elements = [];
        for (var i = 0; i < elements.length; i++) processElement(elements[i]);
      } finally { i18nApplying = false; }
    }
    function setLanguage(value) {
      WBS_LANGUAGE = wbsNormalizeLanguage(value);
      try { localStorage.setItem(WBS_LANGUAGE_KEY, WBS_LANGUAGE); } catch (_) {}
      try {
        document.documentElement.setAttribute('data-wbs-language', WBS_LANGUAGE);
        document.documentElement.setAttribute('lang', WBS_LANGUAGE === 'zh' ? 'zh-CN' : 'en');
      } catch (_) {}
      applyInjectedI18n();
      // 机器人图标的悬浮提示是代码按语言直接写的（不是文本节点），
      // 切到中文时不会自动回退，必须重写一次。
      if (typeof updateUsageLiveText === 'function') updateUsageLiveText();
      // 关于页 Segmented 控件状态同步（存在时）
      var langSeg = root && root.querySelector('.wbs-lang-seg');
      if (langSeg) {
        var btns = langSeg.querySelectorAll('.wbs-sess-seg-btn');
        for (var bi = 0; bi < btns.length; bi++) {
          var active = btns[bi].getAttribute('data-wbs-lang') === WBS_LANGUAGE;
          btns[bi].classList.toggle('active', active);
          btns[bi].setAttribute('aria-pressed', active ? 'true' : 'false');
        }
      }
    }
    // 所有会渲染注入层 UI 的根节点：换成英文时要一起扫，新增节点也要能被观察器认领。
    var WBS_I18N_SCOPE = [
      '.wbs-root',
      '#wbs-session-usage-popover', '.wbs-session-usage-popover',
      '.wbs-message-usage', '.wbs-session-usage-grid',
      '.wbs-usage-model-menu', '.wbs-usage-slider-config',
      '.wbs-status-popover', '.wbs-credit-summary-popover', '#wbs-token-stats-modal',
      '.wbs-usage-unit',
      '.wbs-message-nav-root', '.wbs-fork-button', '#wbs-fork-tooltip',
      '#wbs-auto-inspector', '#wbs-auto-inspect-tip',
    ].join(',');
    function applyInjectedI18n() {
      // 注入层不止侧边面板：daddy 小窗、消息卡、模型下拉、主题面板都挂在
      // body 下，只扫 .wbs-root 会让它们在英文界面里保持中文。
      var nodes = document.querySelectorAll(WBS_I18N_SCOPE);
      for (var i = 0; i < nodes.length; i++) applyI18n(nodes[i]);
    }
    window.__wbsSetLanguage = setLanguage;
    registerDisposer(function () {
      if (window.__wbsSetLanguage === setLanguage) {
        try { delete window.__wbsSetLanguage; } catch (_) { window.__wbsSetLanguage = null; }
      }
    });

    var root = el('div', 'wbs-root');
    root.setAttribute('data-wbs-profile', PROFILE_ID);
    if (!CAPS.theme) root.classList.add('wbs-no-theme');
    root.innerHTML = [
      '<button class="wbs-automation-stop" type="button" title="停止运行" aria-label="停止运行" hidden>' + AUTO_TAB_SVG + '<span class="wbs-automation-stop-label">停止运行</span></button>',
      '<div class="wbs-fab" title="' + WBS_BRAND + '">',
      '<span class="wbs-fab-health-dot" title="会话状态" style="display:none"></span>',
      '<svg class="wbs-robot-masks" width="0" height="0" aria-hidden="true" focusable="false"><defs><mask id="wbs-robot-face-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="82" height="64" style="mask-type:luminance">',
      '<rect width="82" height="64" fill="white"/><rect class="wbs-robot-cutout" x="22" y="23" width="12" height="18" rx="6" fill="black"/><rect class="wbs-robot-cutout" x="48" y="23" width="12" height="18" rx="6" fill="black"/>',
      '</mask></defs></svg>',
      '<div class="click">',
      '<button class="button up" type="button" aria-label="' + WBS_BRAND + ' 点击打开面板 可拖动">',
      '<span class="wbs-fab-antenna" aria-hidden="true"></span>',
      '<span class="wbs-fab-antenna-dot" aria-hidden="true"></span>',
      '<div class="speak dblink"><div class="wrap"><div class="eye double-blink"></div><div class="eye double-blink"></div></div></div>',
      '</button>',
      '</div>',
      '</div>',
      '<div class="wbs-panel">',
      '<div class="wbs-panel-resize" role="separator" aria-orientation="horizontal" aria-label="调整面板高度" tabindex="0"></div>',
      '<div class="wbs-head">',
      '<div class="wbs-head-left">',
      '<div class="wbs-title-wrap"><div class="wbs-title-row">',
      '<button class="wbs-brand" id="wbs-title" type="button" title="点击打开项目主页">',
      '<span class="wbs-brand-copy"><span class="wbs-title">' + WBS_PANEL_TITLE + '</span><span class="wbs-version-line" id="wbs-version-line"></span></span>',
      '</button>',
      '<button class="wbs-pick-btn" id="wbs-pick-btn" type="button" style="display:none" title="元素检查">🔍</button>',
      '<span class="wbs-health-status" id="wbs-health-status" aria-live="polite"></span>',
      '</div></div>',
      '</div>',
      '<button class="wbs-btn-close" type="button" data-act="close">✕</button>',
      '</div>',
      '<div class="wbs-tabs">',
      '<button class="wbs-tab active" type="button" data-tab="account"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg><span>账号</span></button>',
      '<button class="wbs-tab" type="button" data-tab="theme"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a10 10 0 1 0 10 10c0-1.5-1-2-2-2h-3a2 2 0 0 1-2-2c0-1.5 1-2 1-2h2c0-3-2-4-6-4z"/><circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/></svg><span>主题</span></button>',
      '<button class="wbs-tab" type="button" data-tab="sessions"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><span>会话</span></button>',
      '<button class="wbs-tab" type="button" data-tab="automations">' + AUTO_TAB_SVG + '<span>自动化</span></button>',
      '<button class="wbs-tab" type="button" data-tab="pc"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg><span>电脑</span></button>',
      '<button class="wbs-tab" type="button" data-tab="about"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg><span>关于</span></button>',
      '</div>',
      '<div class="wbs-body">',
      '<div class="wbs-pane active" data-pane="account"></div>',
      '<div class="wbs-pane" data-pane="theme"></div>',
      '<div class="wbs-pane" data-pane="sessions"></div>',
      '<div class="wbs-pane" data-pane="automations"></div>',
      '<div class="wbs-pane" data-pane="pc"></div>',
      '<div class="wbs-pane" data-pane="about"></div>',
      '</div>',
      '</div>',
    ].join('');
    document.body.appendChild(root);
    var versionLine = root.querySelector('#wbs-version-line');
    if (versionLine) {
      var wbVersion = wbsClientVersion(navigator.userAgent);
      var pluginVersion = WBS_VERSION && WBS_VERSION.indexOf('__WBS_') !== 0 ? WBS_VERSION : '';
      // 面板只展示本工具版本；官方客户端版本收进悬浮提示，避免左上角出现两个版本号。
      var shownVersion = pluginVersion || wbVersion || '';
      versionLine.textContent = shownVersion ? 'v' + shownVersion : '';
      versionLine.title = wbVersion ? '官方客户端版本 ' + wbVersion : '';
    }
    listen(window, 'workdaddy:automation-toast', function (event) {
      var detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
      if (detail.message || detail.action === 'dismiss') receiveToast(detail);
    });
    try {
      document.documentElement.setAttribute('data-wbs-language', WBS_LANGUAGE);
      document.documentElement.setAttribute('lang', WBS_LANGUAGE === 'zh' ? 'zh-CN' : 'en');
    } catch (_) {}
    var i18nObserver = null;
    if (typeof MutationObserver !== 'undefined') {
      i18nObserver = new MutationObserver(function (records) {
        if (i18nApplying) return;
        for (var ri = 0; ri < records.length; ri++) {
          var target = records[ri].target;
          var host = target && target.nodeType === 1 ? target : (target && target.parentNode);
          // 整块新节点（小窗、消息卡、菜单是先在内存里拼好再挂上来的）：
          // 只按 target 判断会漏掉它们，必须看 addedNodes。
          var added = records[ri].addedNodes || [];
          for (var ai = 0; ai < added.length; ai++) {
            var node = added[ai];
            if (!node || node.nodeType !== 1 || !node.matches) continue;
            if (node.matches(WBS_I18N_SCOPE) || node.querySelector(WBS_I18N_SCOPE)) applyI18n(node);
          }
          if (!host || !host.closest) continue;
          // 观察整个 body：小窗、消息卡、模型菜单都挂在面板之外；
          // 但只对落在注入层根节点里的节点跑翻译，宿主自己的 DOM 一律跳过。
          // 范围取「发生变化的那个节点」而不是整块根：流式输出时每秒都在变，
          // 整块重扫会把面板里几百个节点反复走一遍。
          if (!host.closest(WBS_I18N_SCOPE)) continue;
          applyI18n(host);
        }
      });
      i18nObserver.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'aria-label', 'placeholder', 'alt', 'data-tip', 'aria-valuetext'] });
      registerDisposer(function () { if (i18nObserver) i18nObserver.disconnect(); i18nObserver = null; });
    }
    applyInjectedI18n();

    // 不同客户端只开放明确支持的能力；保留统一面板结构可避免模式切换时布局抖动。
    // 主题能力由 profile capabilities 统一控制，两个 WorkBuddy 客户端均可使用。
    if (!CAPS.theme) {
      var themeTab = root.querySelector('[data-tab="theme"]');
      var themePane = root.querySelector('[data-pane="theme"]');
      if (themeTab) themeTab.remove();
      if (themePane) themePane.remove();
    }
    if (!CAPS.accounts) {
      var accountTab = root.querySelector('[data-tab="account"]');
      var accountPane = root.querySelector('[data-pane="account"]');
      var sessionsTab = root.querySelector('[data-tab="sessions"]');
      var sessionsPane = root.querySelector('[data-pane="sessions"]');
      if (accountTab) accountTab.remove();
      if (accountPane) accountPane.remove();
      if (sessionsTab) sessionsTab.classList.add('active');
      if (sessionsPane) sessionsPane.classList.add('active');
    }



    /* ———— 会话模块（session）：暂存提示词、会话消息索引 & 快捷短语 ————
     * 暂存提示词/快捷短语由 daemon 持久化；消息索引开关保存在渲染器 localStorage。
     * stash 按钮显隐受「暂存提示词」开关影响；explore 按钮与面板选项受「快捷短语」开关/列表影响。 */
    var MESSAGE_NAV_ENABLED_KEY = 'workdaddy.session.messageNavigationEnabled';
    // 会话用量开关使用 renderer localStorage，默认开启，不依赖 daemon 状态。
    var FORK_ENABLED_KEY = 'workdaddy.session.forkEnabled';
    var FORK_OPEN_KEY = 'workdaddy.session.pendingForkOpen.' + PROFILE_ID;
    var SEARCH_OPEN_KEY = 'workdaddy.session.pendingSearchOpen.' + PROFILE_ID;
    function readMessageNavigationEnabled() {
      try { return localStorage.getItem(MESSAGE_NAV_ENABLED_KEY) !== '0'; } catch (_) { return true; }
    }
    function writeMessageNavigationEnabled(enabled) {
      try { localStorage.setItem(MESSAGE_NAV_ENABLED_KEY, enabled ? '1' : '0'); } catch (_) {}
    }
    function readForkEnabled() {
      try { return localStorage.getItem(FORK_ENABLED_KEY) !== '0'; } catch (_) { return true; }
    }
    function writeForkEnabled(enabled) {
      try { localStorage.setItem(FORK_ENABLED_KEY, enabled ? '1' : '0'); } catch (_) {}
    }
    var sessState = {
      stash: true,
      messageNav: readMessageNavigationEnabled(),
      usageSummary: conversationUsageEnabled,
      fork: CAPS.sessionFork !== false && readForkEnabled(),
      phrase: true,
      themeTakeover: true,
      phrases: [],
      qpBatch: false,
      qpSel: {},
    };
    var sessLastExploreSig = ''; // 面板选项渲染签名（内容未变不重建保留 tooltip 状态）
    var sessLastQpSig = ''; // 增强页列表渲染签名（内容/批量模式/选中集未变不重建）
    var qpSortCleanup = null;
    registerDisposer(function () { if (qpSortCleanup) qpSortCleanup(); qpSortCleanup = null; });
    function findActionRow() {
      var mic = document.querySelector('.voice-mic-wrap');
      if (mic) return mic.parentElement;
      // 新版布局（无 voice-mic-wrap）：从输入框向上找最近的含按钮容器（操作栏），
      // 仅用于发送按钮状态监听，找不到不影响暂存按钮本身。
      var ed = findComposer();
      if (!ed) return null;
      var n = ed;
      for (var up = 0; up < 5 && n && n.parentElement; up++) {
        n = n.parentElement;
        if (!n.children || n.children.length < 2) continue;
        var hasBtn = false;
        for (var i = 0; i < n.children.length; i++) {
          var k0 = n.children[i];
          if (k0.tagName === 'BUTTON' || (k0.getAttribute && k0.getAttribute('role') === 'button')) { hasBtn = true; break; }
        }
        if (hasBtn) return n;
      }
      return null;
    }
    // 新版输入框右下角按钮组路径：
    // ... > div.conversation-input > div.cr-theme > div.cr-theme.cr-input-box >
    //   div.cr-input-box__main > div.cr-input-container-wrapper > div.cr-input-container >
    //   div.cr-input-toolbar > div.cr-input-toolbar__right
    // cr-input-toolbar__right 即输入框右下角按钮组的父容器（上下文用量/增强/模型/发送）。
    // 新版布局：两个插件按钮（暂存提示词、快捷短语）内联插到该容器最左侧（其他按钮左边）。
    // 老布局兜底：..._input-area-container_ > ... > div._spaceBetween_._inputBottom_ > div._item_._gapLarge_
    //（_inputBottom_ 下有两个按钮组：左侧工具组 class 含 _selector_、右侧发送按钮组 class 含 _gapLarge_，
    //  必须命中右侧 _gapLarge_ 组，排除 _selector_ 组）
    // 操作栏最右侧的「圆形可点击」元素才是发送按钮（左侧还可能有增强提示词/停止等圆形按钮）
    function findSendButton() {
      // Keep the localized label out of the selector literal for internationalized source checks.
      var sendLabel = '\u53d1\u9001';
      var official = document.querySelector('button.cr-send-button[aria-label="' + sendLabel + '"],button.cr-send-button:not(.cr-send-button--stop),button[aria-label="' + sendLabel + '"],[role="button"][aria-label="' + sendLabel + '"]');
      if (official && official.getBoundingClientRect) {
        var or = official.getBoundingClientRect(), os = getComputedStyle(official);
        if (or.width >= 16 && or.height >= 16 && or.bottom > 0 && os.display !== 'none' && os.visibility !== 'hidden') return official;
      }
      var row = findActionRow();
      if (!row || !row.children) return null;
      var kids = row.children;
      var matches = [];
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        var cs = getComputedStyle(k);
        var isClick = k.getAttribute && (k.getAttribute('role') === 'button' || k.tagName === 'BUTTON');
        var r = k.getBoundingClientRect();
        var w = r.width, h = r.height;
        if (!isClick || w < 16 || h < 16) continue;
        var circular = /%/.test(cs.borderRadius) || parseFloat(cs.borderRadius || '0') >= Math.min(w, h) / 2 - 3;
        if (circular) matches.push(k);
      }
      // 发送按钮始终在操作栏最右边（ microphone 右边、最末尾）
      if (matches.length) return matches[matches.length - 1];
      return kids[kids.length - 1] || null; // 兜底：最后一个子元素
    }
    // 发送按钮是否处于「禁用」态（输入框为空时官方会禁用它）
    function isSendDisabled(send) {
      if (!send) return false;
      if (send.disabled === true) return true;
      if (send.hasAttribute && send.hasAttribute('disabled')) return true;
      var ad = send.getAttribute && send.getAttribute('aria-disabled');
      if (ad === 'true' || ad === true) return true;
      var cls = (send.className || '').toString().toLowerCase();
      if (/(^|[\s_])disabled($|[\s_])/.test(cls) || cls.indexOf('is-disabled') >= 0 || cls.indexOf('ant-btn-disabled') >= 0) return true;
      return false;
    }
    // 新版或旧版内联工具栏存在时放进工具栏；带 voice-mic-wrap 的旧布局保持固定定位。
    function isComposerAnchorVisible(element) {
      if (!element || !element.isConnected) return false;
      var rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (element.checkVisibility && !element.checkVisibility({ checkVisibilityCSS: true })) return false;
      var css = getComputedStyle(element);
      return css.display !== 'none' && css.visibility !== 'hidden' && css.visibility !== 'collapse';
    }
    // 探索菜单按钮：位于暂存提示词按钮右侧（与暂存同款圆钮、发送图标，hover 悬浮菜单弹窗）
    function isComposerSurfaceEditor(ed) {
      return !!(ed && ed.closest && ed.closest(COMPOSER_SURFACE_SELECTOR));
    }
    function hasRealSessionComposer() {
      var ed = findComposer();
      return !!(ed && isComposerAnchorVisible(ed) && isComposerSurfaceEditor(ed));
    }
    // 是否在欢迎页：只有「命中欢迎页标记」且「没有真实会话输入框」才算欢迎页。
    // 新建对话时欢迎页节点可能尚未卸载、但真实输入框已经挂载并可输入，此时必须按会话页处理，
    // 否则会出现「开了灵感暂存、已经在输入框打字，按钮却不显示」的问题。
    function isWelcomePage() {
      try {
        var marked = !!(document.querySelector('.wb-home-page') || document.querySelector('.main-content--welcome'));
        return marked && !hasRealSessionComposer();
      } catch (_) { return false; }
    }
    // 是否该显示灵感按钮（Q7）：有真实会话输入框的聊天页（含新建的空会话）恒显示，
    // 不再要求输入框有内容——灵感库本来就要「有内容才能存」，但按钮入口必须始终可点。
    // 纯欢迎页（只有静态快速提问入口）不显示。
    function setOfficialConversationHistoryNavigationHidden(hidden) {
      var html = document.documentElement;
      if (!html) return;
      if (hidden) html.setAttribute('data-wbs-message-nav', '');
      else html.removeAttribute('data-wbs-message-nav');
    }

    // 会话消息导航：完整索引来自 controller.messageStore，DOM 仅用于判断当前可见位置。
    function createMessageNavigation() {
      var surface = null;
      var adapter = null;
      var messageStore = null;
      var unsubscribeStore = null;
      var root = null;
      var rail = null;
      var tooltip = null;
      var detail = null;
      var previewRow = null;
      var anchorButton = null;
      var promptRows = Object.create(null);
      var turns = [];
      var buttons = Object.create(null);
      var activeId = null;
      var resizeObserver = null;
      var scrollElement = null;
      var syncTimer = null;
      var tooltipTimer = null;
      var scrollbarTimers = new Map();
      var centeredScrollTop = null;
      var activeFrame = null;
      var dragPointerId = null;
      var dragLastIndex = -1;
      var suppressPointerClick = false;
      var suppressClickTimer = null;
      // 展开面板取代缩略条后指针会直接落在某一行上，记录落点避免刚悬浮就弹出详情。
      var hoverOrigin = null;
      // 点击跳转后面板会立即收起，此时指针下的刻度不要再触发一次展开。
      var hoverSuppressUntil = 0;
      // 跳转后虚拟列表要分批挂载目标帧，期间禁止 updateActive 按视口顶部把选中轮抢回去。
      var navTargetUntil = 0;
      var renderedSignature = '';
      var lastMessages = null;
      var lastVersion = null;
      var lastProjected = null;
      var settleRefreshTimer = null;
      var historyButton = null;
      var historyLoading = false;
      var historyLoadingTimer = null;
      var historyScheduleTimer = null;
      var historyAutoBudget = 0;
      var revealQueue = [];
      var revealTimer = null;
      var hidden = true;
      var disposed = false;

      function messageText(message, limit, preserveMarkdown) {
        var value = '';
        var parts = [];
        function pushText(text) {
          if (typeof text === 'string' && text) parts.push(text);
        }
        function collect(node, depth) {
          if (node == null || depth > 4) return;
          if (typeof node === 'string') { pushText(node); return; }
          if (Array.isArray(node)) {
            for (var n = 0; n < node.length; n++) collect(node[n], depth + 1);
            return;
          }
          if (typeof node !== 'object') return;
          var type = String(node.type || '').toLowerCase();
          // 只取可读文本块：reasoning / tool-call / 图片 / 资源链接都不进预览。
          if (type && !/^(text|markdown|plain|paragraph|output_text|input_text)$/.test(type)) return;
          if (typeof node.text === 'string') { pushText(node.text); return; }
          if (typeof node.content === 'string') { pushText(node.content); return; }
          if (node.content !== undefined) collect(node.content, depth + 1);
          else if (node.value !== undefined) collect(node.value, depth + 1);
          else if (node.children !== undefined) collect(node.children, depth + 1);
        }
        if (message && typeof message === 'object') {
          collect(typeof WBS_COMPAT !== 'undefined' && WBS_COMPAT && typeof WBS_COMPAT.parseNavigationContent === 'function'
            ? WBS_COMPAT.parseNavigationContent(message.content) : message.content, 0);
          if (!parts.length) {
            var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
            [message.text, message.prompt, extra.text, extra.prompt, extra.content, message.title].forEach(pushText);
          }
        }
        value = parts.join('\n');
        var messageType = String(message && (message.messageType || message.role) || '').toLowerCase();
        if (messageType === 'assistant') {
          value = value.replace(/(?:^|\n)\s*\[wbs-reply-done\]:[^\n]*(?:\n\s*)*$/i, '');
        }
        value = preserveMarkdown ? value.trim() : value.replace(/\s+/g, ' ').trim();
        if (limit && value.length > limit) return value.slice(0, limit - 1) + '…';
        return value;
      }
      // 用户提示词里宿主命令包装只去标签保留可读正文；预览与详情共用同一份清洗。
      function promptText(message, limit, preserveMarkdown) {
        var text = messageText(message, 0, preserveMarkdown);
        if (text) {
          text = text.replace(/<\/?(?:command-[a-z0-9_-]*|command)\b[^>]*>/gi, ' ');
          text = preserveMarkdown
            ? text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
            : text.replace(/\s+/g, ' ').trim();
        }
        if (limit && text.length > limit) return text.slice(0, limit - 1) + '…';
        return text;
      }
      function roundPlaceholder(index) {
        var n = Math.max(1, Number(index) || 0);
        return wbsTranslateString('第 {n} 轮', WBS_LANGUAGE).replace('{n}', String(n));
      }

      function ensureRoot() {
        if (root && root.isConnected) {
          // 挂载点必须是无 transform 祖先链的 document.body：
          // WorkBuddy 网格容器（如 _gridViewItem_*）带 transform: matrix(...)，
          // 会把 position:fixed 的 containing block 从视口改到该容器，
          // 导致视口坐标系（position() 计算的 left/top）被整体平移错位。
          if (root.parentNode !== document.body && typeof document.body.appendChild === 'function') {
            document.body.appendChild(root);
          }
          return;
        }
        root = document.createElement('div');
        root.className = 'wbs-message-nav-root';
        renderedSignature = '';
        root.setAttribute('aria-label', '会话消息导航');
        rail = el('div', 'wbs-message-nav-rail');
        rail.setAttribute('role', 'navigation');
        rail.setAttribute('aria-label', '会话消息索引');
        tooltip = document.createElement('div');
        tooltip.className = 'wbs-message-nav-tooltip';
        tooltip.id = 'wbs-message-nav-tooltip';
        tooltip.classList.add('wbs-message-nav-list');
        tooltip.setAttribute('role', 'navigation');
        tooltip.setAttribute('aria-label', '用户提示词列表');
        tooltip.hidden = true;
        historyButton = el('button', 'wbs-message-nav-history');
        historyButton.type = 'button';
        historyButton.hidden = true;
        historyButton.setAttribute('aria-label', wbsTranslateString('加载更早消息', WBS_LANGUAGE));
        historyButton.textContent = wbsTranslateString('加载更早消息', WBS_LANGUAGE);
        listen(historyButton, 'click', function (event) {
          event.stopPropagation();
          historyAutoBudget = Math.max(historyAutoBudget, 1);
          requestHistoryLoad('manual');
        });
        tooltip.appendChild(historyButton);
        detail = el('div', 'wbs-message-nav-tooltip wbs-message-nav-detail');
        detail.id = 'wbs-message-nav-detail';
        detail.setAttribute('role', 'tooltip');
        detail.hidden = true;
        root.appendChild(rail);
        root.appendChild(tooltip);
        root.appendChild(detail);
        // 挂 document.body：view 容器祖先里的 transform（_gridViewItem_* 恒等矩阵）
        // 会劫持 position:fixed 的 containing block，使视口坐标偏移。
        var mount = document.body;
        if (!mount || typeof mount.appendChild !== 'function') mount = surface && surface.viewportElement;
        if (!mount || typeof mount.appendChild !== 'function') mount = null;
        // 挂 body 时走统一入口：否则低负载模式不会关它的毛玻璃，
        // CodeDaddy 也拿不到面板深色变量（tooltip 会一直是浅色）。
        if (mount === document.body) mountPersistentOverlay(root);
        else mount.appendChild(root);
        listen(root, 'pointerover', onPointerOver);
        listen(root, 'pointerout', onPointerOut);
        listen(root, 'focusin', onFocusIn);
        listen(root, 'focusout', onFocusOut);
        listen(root, 'click', onClick);
        listen(root, 'keydown', onKeyDown);
        listen(root, 'pointerdown', onNavPointerDown);
        listen(root, 'pointermove', onNavPointerMove);
        listen(root, 'pointerup', onNavPointerUp);
        listen(root, 'pointercancel', onNavPointerCancel);
        listen(root, 'lostpointercapture', onNavPointerCancel);
        listen(tooltip, 'scroll', onFlyoutScroll, { passive: true });
        listen(detail, 'scroll', onFlyoutScroll, { passive: true });
        ['pointerdown', 'pointerup', 'click', 'keydown', 'wheel'].forEach(function (type) {
          listen(root, type, function (event) { event.stopPropagation(); });
        });
      }

      function position() {
        if (!root || !surface || !surface.viewportElement || hidden) return;
        var area = WBS_COMPAT.findConversationArea(document, surface.viewportElement);
        var rect = area && area.rect;
        // Measure the chat itself, not the window (sidebar and file preview
        // may consume most of a wide window). Keep turns/settings for restore.
        if (!rect || rect.width < 800) {
          root.style.display = 'none';
          if (dragPointerId != null) finishNavDrag({ pointerId: dragPointerId }, true);
          hideTooltip(true);
          return;
        }
        var viewport = surface.viewportElement.getBoundingClientRect();
        var top = Math.max(rect.top, viewport.top), bottom = Math.min(rect.bottom, viewport.bottom);
        if (bottom <= top) { root.style.display = 'none'; hideTooltip(true); return; }
        rect = { left:Math.max(rect.left, viewport.left), top:top, height:bottom-top };
        root.style.display = 'block';
        // 默认只显示刻度列：行高、上下内边距与展开列表完全一致（32px 行高 + 上下各 14px
        // 加 1px 边框），悬浮展开时刻度原地不动，只在右侧展开文字信息。
        var railChrome = 30;
        var markerCount = Math.min(20, turns.length);
        var desiredRailHeight = Math.max(32, markerCount * 32 + railChrome);
        var railHeight = Math.min(desiredRailHeight, rect.height);
        var markerHeight = Math.max(1, Math.min(32,
          (railHeight - Math.min(railChrome, railHeight)) / Math.max(1, markerCount)));
        root.style.height = railHeight + 'px';
        root.style.top = (rect.top + (rect.height - railHeight) / 2) + 'px';
        var left = rect.left + 8;
        root.style.left = Math.max(8, Math.min(window.innerWidth - 48, left)) + 'px';
        root.style.setProperty('--wbs-message-nav-marker-height', markerHeight + 'px');
        positionFlyouts();
      }

      function setActive(id) {
        // 轮次重建后旧 id（含同名去重后缀）可能失效，回退首轮避免当前态悬空。
        var nextId = id && buttons[id] ? id : (turns[0] && turns[0].id) || null;
        activeId = nextId;
        Object.keys(buttons).forEach(function (key) {
          var button = buttons[key];
          if (!button) return;
          var selected = button === buttons[nextId];
          if (selected) button.setAttribute('aria-current', 'true');
          else button.removeAttribute('aria-current');
          button.classList.toggle('is-active', selected);
          var row = promptRows[key];
          if (row && key === nextId) row.setAttribute('aria-current', 'true');
          else if (row) row.removeAttribute('aria-current');
        });
      }

      function hideTooltip(immediate) {
        if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
        var close = function () {
          if (!tooltip) return;
          tooltip.hidden = true;
          tooltip.classList.remove('is-visible');
          if (root) root.classList.remove('is-expanded', 'is-pointer-idle');
          hoverOrigin = null;
          if (anchorButton) anchorButton.setAttribute('aria-expanded', 'false');
          anchorButton = null;
          hideDetail();
          clearScrolling(tooltip);
          centeredScrollTop = null;
          flushReveal(true, false);
          historyAutoBudget = 0;
          updateHistoryButton();
        };
        if (immediate) close();
        else tooltipTimer = setBuildTimeout(close, 120);
      }

      function historyControls() {
        return adapter && typeof adapter.getHistoryControls === 'function' ? adapter.getHistoryControls() : null;
      }

      function updateHistoryButton() {
        if (!historyButton) return;
        var controls = historyControls();
        var busy = historyLoading || !!(controls && controls.isLoading);
        var visible = !hidden && tooltip && !tooltip.hidden && !!controls && (controls.hasMore || busy);
        historyButton.hidden = !visible;
        var label = wbsTranslateString(busy ? '正在加载更早消息' : '加载更早消息', WBS_LANGUAGE);
        if (historyButton.textContent !== label) historyButton.textContent = label;
        historyButton.disabled = busy;
      }

      // 宿主每调用一次 onLoadMoreHistory 只补一页，单飞锁加超时兜底避免重复 Request；
      // 失败或没有 callback 时超时自动解锁，不影响后续手动重试。
      function requestHistoryLoad(auto) {
        var controls = historyControls();
        if (!controls || !controls.hasMore || controls.isLoading || historyLoading) return false;
        if (auto && historyAutoBudget <= 0) return false;
        if (historyScheduleTimer) { clearTimeout(historyScheduleTimer); historyScheduleTimer = null; }
        flushReveal(true, true);
        if (auto) historyAutoBudget -= 1;
        historyLoading = true;
        if (historyLoadingTimer) clearTimeout(historyLoadingTimer);
        historyLoadingTimer = setBuildTimeout(function () {
          historyLoadingTimer = null;
          historyLoading = false;
          updateHistoryButton();
        }, 2500);
        try { controls.loadMore(); } catch (_) {
          historyLoading = false;
          if (historyLoadingTimer) { clearTimeout(historyLoadingTimer); historyLoadingTimer = null; }
        }
        updateHistoryButton();
        return true;
      }

      // 连续补页之间留出一帧可见间隔，让上一页的新增行真实显示出来再拉下一页。
      function scheduleHistoryLoad() {
        if (historyScheduleTimer) return;
        historyScheduleTimer = setBuildTimeout(function () {
          historyScheduleTimer = null;
          requestHistoryLoad(true);
        }, 260);
      }

      function showTooltip(turn, button, point) {
        if (!tooltip || !turn || !button) return;
        if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
        if (!tooltip.hidden && anchorButton === button) return;
        if (anchorButton) anchorButton.setAttribute('aria-expanded', 'false');
        anchorButton = button;
        button.setAttribute('aria-expanded', 'true');
        hideDetail();
        tooltip.hidden = false;
        tooltip.classList.add('is-visible');
        // 展开面板在原位置替换缩略条，不再保留左侧刻度胶囊。
        if (root) root.classList.add('is-expanded');
        hoverOrigin = point && typeof point.clientX === 'number'
          ? { x: point.clientX, y: point.clientY } : null;
        // 面板在指针下方展开时先不立刻高亮某一行，等指针真的移动到行上再反馈。
        if (root) root.classList.toggle('is-pointer-idle', !!hoverOrigin);
        positionFlyouts();
        var row = promptRows[turn.id];
        if (row) {
          var previousTop = tooltip.scrollTop;
          tooltip.scrollTop = row.offsetTop - tooltip.clientHeight / 2 + row.offsetHeight / 2;
          centeredScrollTop = tooltip.scrollTop !== previousTop ? tooltip.scrollTop : null;
        }
        // 展开索引时先补一页更早的历史，之后由滚动到顶或手动按钮继续。
        historyAutoBudget = 2;
        updateHistoryButton();
        requestHistoryLoad(true);
      }

      function clearScrolling(flyout) {
        if (!flyout) return;
        if (scrollbarTimers.has(flyout)) clearTimeout(scrollbarTimers.get(flyout));
        scrollbarTimers.delete(flyout);
        flyout.classList.remove('is-scrolling');
      }

      function onFlyoutScroll(event) {
        var flyout = event.currentTarget;
        if (!flyout || flyout.hidden) return;
        // 打开列表时自动居中不算用户滚动，避免刚悬停就闪现滚动条。
        if (flyout === tooltip && centeredScrollTop !== null) {
          var centered = flyout.scrollTop === centeredScrollTop;
          centeredScrollTop = null;
          if (centered) return;
        }
        if (flyout === tooltip && flyout.scrollTop <= 2) {
          historyAutoBudget = Math.max(historyAutoBudget, 1);
          requestHistoryLoad(true);
        }
        clearScrolling(flyout);
        flyout.classList.add('is-scrolling');
        scrollbarTimers.set(flyout, setBuildTimeout(function () { clearScrolling(flyout); }, 700));
      }

      function hideDetail() {
        if (previewRow) previewRow.classList.remove('is-preview');
        previewRow = null;
        if (detail) { detail.hidden = true; detail.classList.remove('is-visible'); }
        clearScrolling(detail);
      }

      function showDetail(turn, row) {
        if (!detail || !turn || !row) return;
        hideDetail();
        previewRow = row;
        row.classList.add('is-preview');
        detail.textContent = '';
        detail.appendChild(el('span', 'wbs-message-nav-role', '用户'));
        var promptIndex = turns.indexOf(turn) + 1;
        var prompt = el('div', 'wbs-message-nav-prompt', promptText(turn.userMessage, 6000, true) || roundPlaceholder(promptIndex));
        detail.appendChild(prompt);
        var response = messageText(turn.assistantMessage, 20000, true);        if (response) {
          var responseNode = el('div', 'wbs-message-nav-response');
          try {
            responseNode.appendChild(window.__wbsMarkdownPreview.render(response));
          } catch (_) {
            responseNode.textContent = response;
          }
          var answer = el('div', 'wbs-message-nav-answer');
          answer.appendChild(el('span', 'wbs-message-nav-role', '助手'));
          answer.appendChild(responseNode);
          detail.appendChild(answer);
        }
        detail.hidden = false;
        detail.classList.add('is-visible');
        positionFlyouts();
      }

      function positionFlyouts() {
        if (!tooltip || tooltip.hidden || !anchorButton) return;
        var margin = 8, gap = 8;
        // 为右侧详情预留空间；窄窗口同时缩小两列，避免详情覆盖列表或超出视口。
        var area = WBS_COMPAT.findConversationArea(document, surface && surface.viewportElement);
        if (!area || !area.rect) { hideTooltip(true); return; }
        var bounds = area.rect;
        tooltip.style.maxHeight = Math.max(1, bounds.height - margin * 2) + 'px';
        if (detail) detail.style.maxHeight = tooltip.style.maxHeight;
        var rootRect = root.getBoundingClientRect();
        // 面板左缘与原缩略条左缘对齐：刻度列原地不动，文字只在右侧展开。
        var left = Math.max(bounds.left + margin, Math.min(rootRect.left, bounds.right - margin - 160));
        var available = Math.max(0, bounds.right - left - margin - gap);
        // 列表宽度贴近 DeepSeek 历史提问面板，给右侧详情留出更多空间。
        var listWidth = Math.min(300, available * 0.44);
        var detailWidth = Math.min(440, available - listWidth);
        tooltip.style.width = listWidth + 'px';
        tooltip.style.left = left + 'px';
        var height = tooltip.getBoundingClientRect().height;
        tooltip.style.top = Math.max(bounds.top + margin, Math.min(bounds.bottom - height - margin,
          rootRect.top)) + 'px';
        if (!detail || detail.hidden || !previewRow) return;
        var rowRect = previewRow.getBoundingClientRect();
        var listRect = tooltip.getBoundingClientRect();
        if (rowRect.bottom <= listRect.top || rowRect.top >= listRect.bottom) { hideDetail(); return; }
        detail.style.width = detailWidth + 'px';
        detail.style.left = (left + listWidth + gap) + 'px';
        detail.style.top = Math.max(bounds.top + margin, Math.min(bounds.bottom - detail.getBoundingClientRect().height - margin,
          rowRect.top)) + 'px';
      }

      function markerTurnIndices(count) {
        var size = Math.min(20, count), indices = [];
        for (var i = 0; i < size; i++) indices.push(size === 1 ? 0 : Math.round(i * (count - 1) / (size - 1)));
        return indices;
      }

      // 补入更早轮次时按小批显示，避免一页历史一次涌出一大堆行；
      // 每显示一行就把高度补回 scrollTop，视线仍停在原来那一轮。
      function flushReveal(immediate, compensate) {
        if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
        if (!revealQueue.length) return;
        var batch = immediate ? revealQueue.length : Math.min(3, revealQueue.length);
        var addedHeight = 0;
        for (var i = 0; i < batch; i++) {
          var item = revealQueue.shift();
          if (!item || !item.row) continue;
          item.row.style.display = '';
          addedHeight += item.row.offsetHeight || 0;
        }
        if (compensate !== false && tooltip && addedHeight && !tooltip.hidden) tooltip.scrollTop += addedHeight;
        if (revealQueue.length && !immediate) {
          revealTimer = setBuildTimeout(function () { flushReveal(false, true); }, 70);
        } else {
          revealQueue = [];
        }
      }
      function clearReveal() {
        if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
        revealQueue = [];
      }

      function render(preserveOpen) {
        if (!rail) return;
        flushReveal(true, false);
        var previousAnchorId = anchorButton && anchorButton.getAttribute('data-wbs-message-nav-id');
        var previousScrollTop = tooltip ? tooltip.scrollTop : 0;
        var previousFirstId = turns.length && turns[0] ? turns[0].id : null;
        if (!preserveOpen) hideTooltip(true);
        else hideDetail();
        rail.textContent = '';
        tooltip.textContent = '';
        buttons = Object.create(null);
        promptRows = Object.create(null);
        var indices = markerTurnIndices(turns.length);
        for (var i = 0; i < indices.length; i++) {
          var turn = turns[indices[i]];
          var button = el('button', 'wbs-message-nav-marker');
          button.type = 'button';
          button.setAttribute('data-wbs-message-nav-id', turn.id);
          button.setAttribute('aria-label', '定位到第 ' + (indices[i] + 1) + ' 条用户消息');
          button.setAttribute('aria-controls', tooltip.id);
          button.setAttribute('aria-expanded', 'false');
          button.appendChild(el('span', 'wbs-message-nav-dot'));
          rail.appendChild(button);
          buttons[turn.id] = button;
        }
        for (var ti = 0, nearest = 0; ti < turns.length; ti++) {
          if (nearest + 1 < indices.length && ti - indices[nearest] > indices[nearest + 1] - ti) nearest++;
          buttons[turns[ti].id] = rail.children[nearest];
          // 长提示词可达数万字；CSS ellipsis 仍会排版全文，必须先限制单行预览的 DOM 文本量。
          var rowText = promptText(turns[ti].userMessage, 240) || roundPlaceholder(ti + 1);
          var row = el('button', 'wbs-message-nav-row');
          row.type = 'button';
          row.setAttribute('data-wbs-message-nav-id', turns[ti].id);
          row.setAttribute('aria-describedby', detail.id);
          var rowIndicator = el('span', 'wbs-message-nav-row-indicator');
          rowIndicator.setAttribute('aria-hidden', 'true');
          row.appendChild(rowIndicator);
          row.appendChild(el('span', 'wbs-message-nav-row-text', rowText));
          tooltip.appendChild(row);
          promptRows[turns[ti].id] = row;
        }
        if (historyButton) {
          historyButton.hidden = true;
          tooltip.insertBefore(historyButton, tooltip.firstChild);
        }
        var revealedEarlier = false;
        if (preserveOpen && tooltip && !tooltip.hidden && previousFirstId && turns[0] && turns[0].id !== previousFirstId) {
          var addedCount = 0;
          for (var ai = 0; ai < turns.length; ai++) {
            if (turns[ai].id === previousFirstId) { addedCount = ai; break; }
          }
          if (addedCount > 0) {
            // 从靠近当前视线的轮次往前逐批显示，视觉上是持续向上生长。
            for (var pi = addedCount - 1; pi >= 0; pi--) {
              var pendingRow = promptRows[turns[pi].id];
              if (pendingRow) {
                pendingRow.style.display = 'none';
                revealQueue.push({ row: pendingRow });
              }
            }
            revealedEarlier = revealQueue.length > 0;
            if (revealedEarlier) revealTimer = setBuildTimeout(function () { flushReveal(false, true); }, 70);
          }
        }
        setActive(activeId || (turns[0] && turns[0].id));
        if (!preserveOpen || !tooltip || tooltip.hidden || !previousAnchorId || !promptRows[previousAnchorId]) return;
        // 补入更早轮次时保持展开面板不闪关，并把新增行高度补回滚动位置。
        tooltip.hidden = false;
        tooltip.classList.add('is-visible');
        if (root) root.classList.add('is-expanded');
        anchorButton = buttons[previousAnchorId] || anchorButton;
        var nextScrollTop = previousScrollTop;
        if (!revealedEarlier && previousFirstId && turns[0] && turns[0].id !== previousFirstId) {
          for (var si = 0; si < turns.length && turns[si].id !== previousFirstId; si++) {
            var addedRow = promptRows[turns[si].id];
            if (addedRow) nextScrollTop += addedRow.offsetHeight || 0;
          }
        }
        tooltip.scrollTop = nextScrollTop;
        centeredScrollTop = null;
        positionFlyouts();
      }

      function updateActive() {
        if (!surface || !turns.length || Date.now() < navTargetUntil) return;
        // 末条消息较短时无法顶齐视口；到底后直接对应最后一轮，避免顶部位置推断选回上一轮。
        var scroll = surface.scrollElement;
        if (scroll && scroll.scrollHeight > scroll.clientHeight &&
            scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 2) {
          setActive(turns[turns.length - 1].id);
          return;
        }
        var viewport = surface.viewportElement.getBoundingClientRect();
        var frames = surface.conversationElement.querySelectorAll('.cr-document__virtual-item[data-index]');
        if (frames.length) {
          var visibleMessageIndex = -1;
          var bestDistance = Infinity;
          for (var i = 0; i < frames.length; i++) {
            var rect = frames[i].getBoundingClientRect();
            if (!rect) continue;
            var distance = Math.abs(rect.top - viewport.top - 28);
            if (rect.top <= viewport.bottom + 20 && distance < bestDistance) {
              visibleMessageIndex = Number(frames[i].getAttribute('data-index'));
              bestDistance = distance;
            }
          }
          var best = turns[0];
          for (var ti = 0; ti < turns.length; ti++) {
            if (turns[ti].messageIndex <= visibleMessageIndex) best = turns[ti];
            else break;
          }
          setActive(best && best.id);
          return;
        }
        // CodeDaddy Agents 页不是虚拟列表：按官方 questionNav 同款算法，从
        // [data-user-message-id] 节点的 DOM 顺序取「视口锚线下最后一个」为当前轮；
        // 同名/重复 messageId 的所有节点都按出现顺序遍历，绝不总落到第一条同名。
        var container = surface.conversationElement || surface.scrollElement || document;
        var nodes = container.querySelectorAll('[data-user-message-id]');
        if (!nodes.length) nodes = container.querySelectorAll('[data-message-id]');
        if (!nodes.length) { setActive(turns[0].id); return; }
        var byMessageId = Object.create(null);
        for (var k = 0; k < turns.length; k++) {
          var key = String(turns[k].messageId || '');
          if (!key) continue;
          if (!byMessageId[key]) byMessageId[key] = [];
          byMessageId[key].push(turns[k]);
        }
        var threshold = viewport.top + 48;
        var above = null, below = null, seen = Object.create(null);
        for (var ni = 0; ni < nodes.length; ni++) {
          var nodeId = String(nodes[ni].getAttribute('data-user-message-id') ||
            nodes[ni].getAttribute('data-message-id') || '');
          var candidates = byMessageId[nodeId];
          if (!candidates || !candidates.length) continue;
          var occurrence = seen[nodeId] || 0;
          seen[nodeId] = occurrence + 1;
          var candidate = candidates[Math.min(occurrence, candidates.length - 1)];
          var nodeRect = nodes[ni].getBoundingClientRect();
          if (nodeRect.top <= threshold) above = candidate;
          else if (!below) below = candidate;
        }
        setActive((above || below || turns[0]).id);
      }

      function scheduleActive() {
        if (activeFrame != null) return;
        activeFrame = requestAnimationFrame(function () {
          activeFrame = null;
          updateActive();
        });
      }

      function refreshFromStore(state) {
        if (!sessState.messageNav || !messageStore || disposed) return;
        var messageState = state && Array.isArray(state.messages) ? state : messageStore.getState();
        if (!messageState || !Array.isArray(messageState.messages)) return;
        // 优先用宿主渲染投影后的消息列表：与界面上真实显示的用户消息一一对应。
        var projected = adapter && typeof adapter.getProjectedMessages === 'function'
          ? adapter.getProjectedMessages() : null;
        if (messageState.messages === lastMessages && messageState.version === lastVersion &&
            projected === lastProjected) {
          updateHistoryButton();
          return;
        }
        lastMessages = messageState.messages;
        lastVersion = messageState.version;
        lastProjected = projected;
        // 翻页回执已到：解锁单飞，允许按预算继续补下一页。
        if (historyLoadingTimer) { clearTimeout(historyLoadingTimer); historyLoadingTimer = null; }
        historyLoading = false;
        var preserveOpen = !!(tooltip && !tooltip.hidden && anchorButton);
        var sourceMessages = Array.isArray(projected) ? projected : messageState.messages;
        turns = WBS_COMPAT.collectMessageNavigationTurnsFromMessages(sourceMessages);
        hidden = turns.length <= 1;
        ensureRoot();
        if (hidden) {
          root.style.display = 'none';
          hideTooltip(true);
          historyAutoBudget = 0;
          updateHistoryButton();
          return;
        }
        var signature = turns.map(function (turn) { return turn.id; }).join('\u001f');
        if (signature !== renderedSignature) {
          renderedSignature = signature;
          render(preserveOpen);
        }
        if (previewRow) showDetail(turnForButton(previewRow), previewRow);
        position();
        updateHistoryButton();
        if (preserveOpen && historyAutoBudget > 0) scheduleHistoryLoad();
        scheduleActive();
      }

      function unbindStore() {
        hideTooltip(true);
        if (unsubscribeStore) {
          try { unsubscribeStore(); } catch (_) {}
        }
        unsubscribeStore = null;
        messageStore = null;
        adapter = null;
        lastMessages = null;
        lastVersion = null;
        lastProjected = null;
        if (settleRefreshTimer) { clearTimeout(settleRefreshTimer); settleRefreshTimer = null; }
        if (historyLoadingTimer) { clearTimeout(historyLoadingTimer); historyLoadingTimer = null; }
        if (historyScheduleTimer) { clearTimeout(historyScheduleTimer); historyScheduleTimer = null; }
        clearReveal();
        historyLoading = false;
        historyAutoBudget = 0;
        navTargetUntil = 0;
        turns = [];
        renderedSignature = '';
      }

      function bindAdapter(nextAdapter) {
        var nextStore = nextAdapter && nextAdapter.messageStore;
        if (adapter && nextAdapter && messageStore === nextStore &&
            adapter.controller === nextAdapter.controller &&
            adapter.navigationHandle === nextAdapter.navigationHandle) return;
        unbindStore();
        adapter = nextAdapter;
        messageStore = nextStore || null;
        if (!messageStore) return;
        unsubscribeStore = messageStore.subscribe(function (state, previousState) {
          if (previousState && state && state.messages === previousState.messages &&
              state.version === previousState.version) return;
          refreshFromStore(state);
          // React 提交新投影要到下一帧：稍等再按最新投影刷新一次，避免沿用上一帧的轮次。
          if (settleRefreshTimer) clearTimeout(settleRefreshTimer);
          settleRefreshTimer = setBuildTimeout(function () {
            settleRefreshTimer = null;
            if (messageStore && !disposed) refreshFromStore(messageStore.getState());
          }, 60);
        });
        refreshFromStore(messageStore.getState());
      }

      function sync() {
        if (disposed || !sessState.messageNav) return;
        if (syncTimer) return;
        syncTimer = setBuildTimeout(function () {
          syncTimer = null;
          if (!sessState.messageNav) return;
          if (adapter && typeof adapter.poll === 'function' && adapter.poll()) {
            refreshFromStore(adapter.messageStore.getState());
          }
          var nextSurface = WBS_COMPAT.findMessageNavigationSurface(document);
          if (!nextSurface) {
            hidden = true;
            surface = null;
            if (root) root.style.display = 'none';
            if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
            if (scrollElement) { scrollElement.removeEventListener('scroll', scheduleActive); scrollElement = null; }
            unbindStore();
            return;
          }
          var conversationChanged = nextSurface.conversationElement !== (surface && surface.conversationElement);
          var scrollChanged = nextSurface.scrollElement !== (surface && surface.scrollElement);
          surface = nextSurface;
          var currentConversationId = surface.conversationElement.getAttribute &&
            surface.conversationElement.getAttribute('data-root-id');
          var boundConversationId = adapter && adapter.controller && adapter.controller.conversationId;
          if (conversationChanged || scrollChanged || !adapter ||
              (currentConversationId && String(currentConversationId) !== String(boundConversationId || ''))) {
            bindAdapter(WBS_COMPAT.findMessageNavigationAdapter(document, surface));
          }
          if (!adapter) {
            hidden = true;
            if (root) root.style.display = 'none';
            return;
          }
          position();
          scheduleActive();
          if ((conversationChanged || scrollChanged) && resizeObserver) {
            resizeObserver.disconnect();
            resizeObserver = null;
          }
          if (typeof ResizeObserver !== 'undefined' && !resizeObserver) {
            resizeObserver = new ResizeObserver(position);
            resizeObserver.observe(surface.viewportElement);
          }
          if (root && root.parentNode !== document.body) ensureRoot();
          if (scrollElement !== surface.scrollElement) {
            if (scrollElement) scrollElement.removeEventListener('scroll', scheduleActive);
            scrollElement = surface.scrollElement;
            if (scrollElement) scrollElement.addEventListener('scroll', scheduleActive, { passive: true });
          }
        }, 40);
      }

      function setEnabled(enabled) {
        setOfficialConversationHistoryNavigationHidden(enabled);
        if (enabled) {
          sync();
          return;
        }
        if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
        if (dragPointerId != null) finishNavDrag({ pointerId: dragPointerId }, true);
        hidden = true;
        hideTooltip(true);
        if (root) root.style.display = 'none';
        if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
        if (scrollElement) { scrollElement.removeEventListener('scroll', scheduleActive); scrollElement = null; }
        unbindStore();
      }

      function turnForButton(button) {
        var id = button && button.getAttribute('data-wbs-message-nav-id');
        for (var i = 0; i < turns.length; i++) if (turns[i].id === id) return turns[i];
        return null;
      }
      function turnOccurrence(turn) {
        var key = String(turn && turn.messageId || '');
        if (!key) return 0;
        var seen = 0;
        for (var i = 0; i < turns.length; i++) {
          if (String(turns[i].messageId || '') !== key) continue;
          if (turns[i] === turn) return seen;
          seen++;
        }
        return 0;
      }
      function domNodeForMessage(messageId, occurrence) {
        var id = String(messageId || '');
        if (!id) return null;
        var safe = cssEscapeValue(id);
        var selectors = [
          '.cr-self-message[data-message-id="' + safe + '"]',
          '.cr-self-message[data-user-message-id="' + safe + '"]',
          '[data-user-message-id="' + safe + '"]:not(.cr-agent)',
          '.cb-user-message[data-message-id="' + safe + '"]',
          '[data-message-id="' + safe + '"]',
          '#user-message-' + safe,
        ];
        var nth = Math.max(0, Number(occurrence) || 0);
        for (var i = 0; i < selectors.length; i++) {
          try {
            var matches = document.querySelectorAll(selectors[i]);
            if (matches.length) return matches[Math.min(nth, matches.length - 1)];
          } catch (_) {}
        }
        return null;
      }
      function flashNavTarget(node) {
        if (!node || !node.classList) return;
        node.classList.add('wbs-message-nav-flash');
        setBuildTimeout(function () {
          if (node && node.classList) node.classList.remove('wbs-message-nav-flash');
        }, 1400);
      }
      function scrollNodeIntoView(node) {
        if (!node || typeof node.scrollIntoView !== 'function') return false;
        try {
          node.scrollIntoView({ behavior: 'auto', block: 'start' });
          return true;
        } catch (_) { return false; }
      }
      function alignTurnNode(node) {
        if (!node || !node.isConnected || !surface) return;
        var rect = node.getBoundingClientRect();
        var viewport = surface.viewportElement ? surface.viewportElement.getBoundingClientRect() : null;
        if (!viewport) { scrollNodeIntoView(node); return; }
        var topLimit = viewport.top + 12;
        if (rect.top >= topLimit - 1 && rect.top <= viewport.bottom - 40) return;
        var scrollElement = surface.scrollElement || surface.viewportElement;
        if (scrollElement && typeof scrollElement.scrollTop === 'number') {
          scrollElement.scrollTop += rect.top - topLimit;
        } else {
          scrollNodeIntoView(node);
        }
        flashNavTarget(node);
      }
      // 宿主 5.13.2 的 cr-message-list 不暴露 scrollToMessage 句柄，虚拟列表只挂载可视区附近帧；
      // 补历史后目标消息若尚未挂载，DOM 兜底也找不到节点。按已挂载虚拟帧的 data-index 与
      // translateY 偏移外推目标 scrollTop，驱动虚拟列表把目标帧挂载出来，再由 alignTurnNode 精校。
      function virtualScrollToTurn(turn) {
        if (!surface || !surface.scrollElement || !turn) return false;
        var scrollElement = surface.scrollElement;
        if (typeof scrollElement.scrollTop !== 'number') return false;
        var container = surface.conversationElement || document;
        if (!container || typeof container.querySelectorAll !== 'function') return false;
        var frames = container.querySelectorAll('.cr-document__virtual-item[data-index]');
        if (!frames || !frames.length) return false;
        var targetIndex = Number.isInteger(turn.messageIndex) ? turn.messageIndex : -1;
        if (targetIndex < 0 && adapter && typeof adapter.getProjectedMessages === 'function') {
          var projected = adapter.getProjectedMessages();
          if (Array.isArray(projected)) {
            var wantedOccurrence = turnOccurrence(turn), matchOccurrence = 0;
            for (var mi = 0; mi < projected.length; mi++) {
              if (projected[mi] && String(projected[mi].id) === String(turn.messageId)) {
                if (matchOccurrence++ === wantedOccurrence) { targetIndex = mi; break; }
              }
            }
          }
        }
        if (targetIndex < 0) return false;
        var scrollRect = typeof scrollElement.getBoundingClientRect === 'function'
          ? scrollElement.getBoundingClientRect() : { top: 0, height: 0 };
        var viewportHeight = surface.viewportElement && typeof surface.viewportElement.getBoundingClientRect === 'function'
          ? surface.viewportElement.getBoundingClientRect().height : (scrollRect.height || 600);
        var samples = [];
        for (var fi = 0; fi < frames.length; fi++) {
          var frame = frames[fi];
          var index = Number(frame.getAttribute && frame.getAttribute('data-index'));
          if (!Number.isFinite(index)) continue;
          var offset = NaN;
          var transform = frame.style && frame.style.transform;
          var match = transform && /translateY\(\s*(-?[\d.]+)px\s*\)/.exec(transform);
          if (match) offset = Number(match[1]);
          else if (typeof frame.getBoundingClientRect === 'function') {
            offset = frame.getBoundingClientRect().top - scrollRect.top + scrollElement.scrollTop;
          }
          if (Number.isFinite(offset)) {
            samples.push({ index: index, offset: offset, height: typeof frame.getBoundingClientRect === 'function' ? frame.getBoundingClientRect().height : 0 });
          }
        }
        if (!samples.length) return false;
        samples.sort(function (a, b) { return a.index - b.index; });
        for (var si = 0; si < samples.length; si++) {
          if (samples[si].index === targetIndex) return true;
        }
        var nearest = samples[0];
        for (var sj = 1; sj < samples.length; sj++) {
          if (Math.abs(samples[sj].index - targetIndex) < Math.abs(nearest.index - targetIndex)) nearest = samples[sj];
        }
        var first = samples[0];
        var last = samples[samples.length - 1];
        var avgHeight = last.index > first.index && last.offset > first.offset
          ? (last.offset - first.offset) / (last.index - first.index)
          : (nearest.height || 240);
        var estimate = nearest.offset + (targetIndex - nearest.index) * avgHeight;
        var maxTop = Math.max(0, (scrollElement.scrollHeight || 0) - viewportHeight);
        var nextTop = Math.max(0, Math.min(maxTop, estimate - viewportHeight * 0.25));
        if (Math.abs(nextTop - scrollElement.scrollTop) < 1) return false;
        scrollElement.scrollTop = nextTop;
        return true;
      }
      function navigateToTurn(turn, preview) {
        if (!turn || !adapter) return false;
        var occurrence = turnOccurrence(turn);
        var ids = [turn.messageId];
        if (turn.userMessage && turn.userMessage.id && ids.indexOf(String(turn.userMessage.id)) < 0) {
          ids.push(String(turn.userMessage.id));
        }
        if (turn.userMessage && turn.userMessage.requestId && ids.indexOf(String(turn.userMessage.requestId)) < 0) {
          ids.push(String(turn.userMessage.requestId));
        }
        var navigated = false;
        var handle = adapter.navigationHandle;
        if (handle && typeof handle.scrollToMessage === 'function') {
          for (var i = 0; i < ids.length && !navigated; i++) {
            if (!ids[i]) continue;
            try {
              handle.scrollToMessage(ids[i], { behavior: 'auto', block: 'start' }, turn);
              navigated = true;
            } catch (_) {}
          }
        }
        // 宿主 scrollToMessage 在部分旧会话/消息 id 形态下不生效或没有反应：
        // 再用同一消息 id 找 DOM 里的用户消息节点滚到顶部，确保每一轮都能跳过去。
        var target = domNodeForMessage(turn.messageId, occurrence);
        if (target) {
          if (!navigated) navigated = scrollNodeIntoView(target);
          flashNavTarget(target);
        } else if (virtualScrollToTurn(turn)) {
          // 目标帧还没挂载：先驱动虚拟列表滚过去，等挂载后再精确对齐。
          navigated = true;
        }
        // 虚拟列表挂载后行高会重算，滚动位置可能把目标顶到视口上方；
        // 分几次把目标消息校正回视口顶部内侧，未对齐则继续推进直到命中。
        function checkNavTarget(checkIndex) {
          var node = domNodeForMessage(turn.messageId, occurrence);
          if (!node || !node.isConnected) {
            // 目标还没挂载：再试一次宿主滚动句柄，并按虚拟帧索引推进滚动。
            if (checkIndex === 0 && !navigated && handle && typeof handle.scrollToMessage === 'function') {
              try {
                handle.scrollToMessage(turn.messageId, { behavior: 'auto', block: 'start' }, turn);
                navigated = true;
              } catch (_) {}
            }
            if (virtualScrollToTurn(turn)) navigated = true;
            return false;
          }
          if (!navigated) navigated = scrollNodeIntoView(node);
          alignTurnNode(node);
          if (checkIndex === 0) flashNavTarget(node);
          var viewport = surface && surface.viewportElement && typeof surface.viewportElement.getBoundingClientRect === 'function'
            ? surface.viewportElement.getBoundingClientRect() : null;
          var aligned = !!viewport && Math.abs(node.getBoundingClientRect().top - (viewport.top + 12)) <= 64;
          if (aligned) navTargetUntil = Math.max(navTargetUntil, Date.now() + 400);
          return aligned;
        }
        [160, 360, 720, 1080].forEach(function (delay, checkIndex) {
          setBuildTimeout(function () {
            var aligned = checkNavTarget(checkIndex);
            if (checkIndex !== 3 || aligned) return;
            // 长会话帧高差异大，一次外推可能落到目标前后几页；继续按真实挂载帧收敛。
            var extra = 0;
            function followUp() {
              extra++;
              if (checkNavTarget(-1) || extra >= 8) return;
              setBuildTimeout(followUp, 140);
            }
            setBuildTimeout(followUp, 140);
          }, delay);
        });
        navTargetUntil = Date.now() + 2300;
        setActive(turn.id);
        var button = buttons[turn.id];
        if (preview && button) showTooltip(turn, button);
        else hideTooltip(true);
        return navigated;
      }
      function dragIndexAt(clientY) {
        if (!rail || !turns.length || !rail.firstElementChild || !rail.lastElementChild) return -1;
        var firstRect = rail.firstElementChild.getBoundingClientRect();
        var lastRect = rail.lastElementChild.getBoundingClientRect();
        var firstCenter = firstRect.top + firstRect.height / 2;
        var lastCenter = lastRect.top + lastRect.height / 2;
        if (lastCenter <= firstCenter) return 0;
        var ratio = (clientY - firstCenter) / (lastCenter - firstCenter);
        ratio = Math.max(0, Math.min(1, ratio));
        return Math.round(ratio * (turns.length - 1));
      }
      function onNavPointerDown(event) {
        if (dragPointerId != null || event.button !== 0) return;
        var button = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-marker') : null;
        var turn = turnForButton(button);
        if (!button || !turn) return;
        dragPointerId = event.pointerId;
        dragLastIndex = turns.indexOf(turn);
        root.classList.add('is-dragging');
        try { rail.setPointerCapture(event.pointerId); } catch (_) {}
        navigateToTurn(turn, true);
        event.preventDefault();
      }
      function onNavPointerMove(event) {
        if (dragPointerId == null || event.pointerId !== dragPointerId) return;
        var nextIndex = dragIndexAt(event.clientY);
        if (nextIndex < 0 || nextIndex === dragLastIndex) return;
        dragLastIndex = nextIndex;
        navigateToTurn(turns[nextIndex], true);
        event.preventDefault();
      }
      function finishNavDrag(event, cancelled) {
        if (dragPointerId == null || (event.pointerId != null && event.pointerId !== dragPointerId)) return;
        var pointerId = dragPointerId;
        dragPointerId = null;
        dragLastIndex = -1;
        if (root) root.classList.remove('is-dragging');
        try {
          if (rail && rail.hasPointerCapture(pointerId)) rail.releasePointerCapture(pointerId);
        } catch (_) {}
        if (cancelled) {
          suppressPointerClick = false;
          hideTooltip(true);
          return;
        }
        suppressPointerClick = true;
        if (suppressClickTimer) clearTimeout(suppressClickTimer);
        suppressClickTimer = setBuildTimeout(function () {
          suppressPointerClick = false;
          suppressClickTimer = null;
        }, 400);
        hideTooltip(false);
      }
      function onNavPointerUp(event) { finishNavDrag(event, false); }
      function onNavPointerCancel(event) { finishNavDrag(event, true); }
      function onPointerOver(event) {
        if (dragPointerId != null) return;
        if (Date.now() < hoverSuppressUntil) return;
        if (tooltipTimer) { clearTimeout(tooltipTimer); tooltipTimer = null; }
        var row = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-row') : null;
        if (row) {
          if (hoverOrigin) {
            var dx = Math.abs((event.clientX || 0) - hoverOrigin.x);
            var dy = Math.abs((event.clientY || 0) - hoverOrigin.y);
            if (dx + dy < 4) return;
            hoverOrigin = null;
            if (root) root.classList.remove('is-pointer-idle');
          }
          showDetail(turnForButton(row), row);
          return;
        }
        var button = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-marker') : null;
        if (!button && rail && rail.contains(event.target)) {
          var nearestTurn = turns[dragIndexAt(event.clientY)];
          button = nearestTurn && buttons[nearestTurn.id];
        }
        if (button) showTooltip(turnForButton(button), button, event);
      }
      function onPointerOut(event) {
        if (dragPointerId != null) return;
        if (!event.relatedTarget || !root.contains(event.relatedTarget)) hideTooltip(false);
      }
      function onFocusIn(event) {
        var row = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-row') : null;
        if (row && tooltip) {
          if (row.offsetTop < tooltip.scrollTop) tooltip.scrollTop = row.offsetTop;
          else if (row.offsetTop + row.offsetHeight > tooltip.scrollTop + tooltip.clientHeight) {
            tooltip.scrollTop = row.offsetTop + row.offsetHeight - tooltip.clientHeight;
          }
        }
        onPointerOver(event);
      }
      function onFocusOut(event) {
        if (dragPointerId != null) return;
        if (!event.relatedTarget || !root.contains(event.relatedTarget)) hideTooltip(false);
      }
      function onClick(event) {
        if (suppressPointerClick && event.detail !== 0) {
          suppressPointerClick = false;
          if (suppressClickTimer) { clearTimeout(suppressClickTimer); suppressClickTimer = null; }
          event.preventDefault();
          return;
        }
        var button = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-marker, .wbs-message-nav-row') : null;
        var turn = turnForButton(button);
        if (!button || !turn) return;
        hoverSuppressUntil = Date.now() + 350;
        navigateToTurn(turn, false);
      }
      function onKeyDown(event) {
        if (event.key === 'Escape') { hideTooltip(true); return; }
        var row = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-row') : null;
        if (row && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          var sibling = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
          event.preventDefault();
          if (sibling) sibling.focus();
          return;
        }
        if (event.key === 'ArrowRight') {
          var turn = turnForButton(event.target);
          if (turn && promptRows[turn.id] && !tooltip.hidden) { event.preventDefault(); promptRows[turn.id].focus(); }
          return;
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        var current = event.target && event.target.closest ? event.target.closest('.wbs-message-nav-marker') : null;
        if (!current) return;
        var index = Array.prototype.indexOf.call(rail.children, current);
        var next = event.key === 'ArrowDown' ? index + 1 : index - 1;
        if (next >= 0 && next < rail.children.length) { event.preventDefault(); rail.children[next].focus(); }
      }
      function onWindowChange(event) {
        if (event && event.target instanceof Node && root && root.contains(event.target)) { positionFlyouts(); return; }
        position(); scheduleActive();
      }

      listen(window, 'resize', onWindowChange);
      listen(window, 'scroll', onWindowChange, true);
      setOfficialConversationHistoryNavigationHidden(sessState.messageNav);
      sync();
      registerDisposer(function () {
        setOfficialConversationHistoryNavigationHidden(false);
        disposed = true;
        if (syncTimer) clearTimeout(syncTimer);
        if (tooltipTimer) clearTimeout(tooltipTimer);
        if (suppressClickTimer) clearTimeout(suppressClickTimer);
        if (activeFrame != null) cancelAnimationFrame(activeFrame);
        if (resizeObserver) resizeObserver.disconnect();
        if (scrollElement) scrollElement.removeEventListener('scroll', scheduleActive);
        unbindStore();
        if (root) root.remove();
      });
      return { sync: sync, setEnabled: setEnabled, updateLayout: position };
    }
    var messageNavigation = createMessageNavigation();
    var forkBusy = false;
    var forkSyncTimer = null;
    var forkTooltip = el('span', 'wbs-telemetry-tooltip wbs-fork-tooltip');
    forkTooltip.id = 'wbs-fork-tooltip';
    forkTooltip.setAttribute('role', 'tooltip');
    forkTooltip.appendChild(el('span', 'wbs-fork-tooltip-title', '分支到新会话'));
    forkTooltip.appendChild(el('span', 'wbs-fork-tooltip-description', '复制到这条回复为止的聊天内容 在当前工作区继续聊 原会话不变'));
    mountPersistentOverlay(forkTooltip);
    applyI18n(forkTooltip);
    function hideForkTooltip() { forkTooltip.classList.remove('is-visible'); }
    function showForkTooltip(button) {
      if (!sessState.fork) return;
      var rect = button.getBoundingClientRect();
      forkTooltip.classList.add('is-visible');
      var width = forkTooltip.offsetWidth;
      var height = forkTooltip.offsetHeight;
      forkTooltip.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, rect.left + rect.width / 2 - width / 2))) + 'px';
      forkTooltip.style.top = Math.round(rect.bottom + height + 10 < window.innerHeight ? rect.bottom + 7 : rect.top - height - 7) + 'px';
    }
    listen(document, 'pointerover', function (event) { var button = event.target.closest && event.target.closest('.wbs-fork-button'); if (button) showForkTooltip(button); });
    listen(document, 'pointerout', function (event) {
      var button = event.target.closest && event.target.closest('.wbs-fork-button');
      if (button && (!event.relatedTarget || !button.contains(event.relatedTarget))) hideForkTooltip();
    });
    listen(document, 'focusin', function (event) { var button = event.target.closest && event.target.closest('.wbs-fork-button'); if (button) showForkTooltip(button); });
    listen(document, 'focusout', function (event) { if (event.target.closest && event.target.closest('.wbs-fork-button')) hideForkTooltip(); });
    listen(window, 'scroll', hideForkTooltip, true);
    registerDisposer(function () { forkTooltip.remove(); });
    function syncForkButtons() {
      // CAPS.sessionFork=false：宿主已有原生分支，逐消息按钮必须整批撤掉。
      if (CAPS.sessionFork === false || !sessState.fork) {
        hideForkTooltip();
        document.querySelectorAll('.wbs-fork-button').forEach(function (button) { button.remove(); });
        return;
      }
      var footers = document.querySelectorAll('.cr-document[data-root-id] .conversation-finished-footer');
      for (var i = 0; i < footers.length; i++) {
        var footer = footers[i];
        var feedback = footer.querySelector('[class*="assistantFeedback"]');
        if (!feedback || feedback.querySelector('.wbs-fork-button')) continue;
        var frame = footer.closest('.cr-frame[data-cr-frame-id]');
        if (!frame) continue;
        var button = el('button', 'wbs-fork-button');
        button.type = 'button';
        button.setAttribute('aria-label', '从这里开始新会话');
        button.setAttribute('aria-describedby', forkTooltip.id);
        button.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="12" cy="20" r="2"/><path d="M6 8v1a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V8M12 12v6"/></svg>';
        feedback.insertBefore(button, feedback.firstChild);
        applyI18n(button);
      }
    }
    function scheduleForkButtons() {
      if (forkSyncTimer) return;
      forkSyncTimer = setBuildTimeout(function () {
        forkSyncTimer = null;
        syncForkButtons();
      }, 120);
    }
    listen(document, 'click', function (event) {
      var button = event.target && event.target.closest && event.target.closest('.wbs-fork-button');
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      hideForkTooltip();
      if (!sessState.fork || forkBusy) return;
      var frame = button.closest('.cr-frame[data-cr-frame-id]');
      var conversation = frame && frame.closest('.cr-document[data-root-id]');
      var messageList = conversation && conversation.closest('.cr-message-list');
      var adapter = messageList && WBS_COMPAT.findMessageNavigationAdapter(document, {
        conversationElement: conversation,
        scrollElement: messageList,
        viewportElement: messageList.parentElement,
        contentElement: messageList,
      });
      var id = conversation && conversation.getAttribute('data-root-id');
      var selection = adapter && WBS_COMPAT.findSessionForkSelection(frame, adapter.messageStore);
      if (!id || !adapter || String(adapter.controller.conversationId) !== id || !selection) {
        toast('无法确认所选消息的分支位置 请稍后重试', true, root);
        return;
      }
      forkBusy = true;
      button.disabled = true;
      toast('正在创建分支会话', false, root);
      api('/api/sessions/fork', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(Object.assign({ id: id }, selection)),
      }).then(function (result) {
        try {
          sessionStorage.setItem(FORK_OPEN_KEY, JSON.stringify({ id: result.id, at: Date.now() }));
        } catch (_) {
          toast('分支会话已创建 但无法自动打开 请在会话列表中查找', true, root);
          forkBusy = false;
          button.disabled = false;
          return;
        }
        toast('分支会话已创建 正在打开', false, root);
        setBuildTimeout(function () { location.reload(); }, 250);
      }).catch(function (error) {
        toast('分支失败: ' + (error.message || error), true, root);
        forkBusy = false;
        button.disabled = false;
      });
    }, true);
    var pendingFork = null;
    var pendingOpenKey = FORK_OPEN_KEY;
    try {
      pendingFork = JSON.parse(sessionStorage.getItem(FORK_OPEN_KEY) || 'null');
      if (!pendingFork || !/^[0-9a-f-]{36}$/i.test(pendingFork.id) || !Number.isSafeInteger(pendingFork.at) ||
          Date.now() - pendingFork.at > 45000 || pendingFork.at > Date.now()) pendingFork = null;
      if (!pendingFork) sessionStorage.removeItem(FORK_OPEN_KEY);
    } catch (_) { pendingFork = null; }
    if (!pendingFork) {
      try {
        var pendingSearchOpen = JSON.parse(sessionStorage.getItem(SEARCH_OPEN_KEY) || 'null');
        var validSearchOpen = pendingSearchOpen && typeof pendingSearchOpen.id === 'string' && pendingSearchOpen.id.length > 0 &&
          pendingSearchOpen.id.length <= 200 && !/[/\\\x00]/.test(pendingSearchOpen.id);
        if (validSearchOpen && Number.isSafeInteger(pendingSearchOpen.at) &&
            Date.now() - pendingSearchOpen.at <= 60000 && pendingSearchOpen.at <= Date.now()) {
          pendingFork = pendingSearchOpen;
          pendingOpenKey = SEARCH_OPEN_KEY;
        } else {
          sessionStorage.removeItem(SEARCH_OPEN_KEY);
        }
      } catch (_) {
        try { sessionStorage.removeItem(SEARCH_OPEN_KEY); } catch (__) {}
      }
    }
    if (pendingFork && pendingOpenKey === SEARCH_OPEN_KEY) {
      // 搜索结果跨账号打开：账号切换已完成，交给官方会话激活 API 处理。
      // 它不依赖侧边栏分组是否展开，并会在会话资源完成水合前持续重试。
      var pendingSearchId = pendingFork.id;
      pendingFork = null;
      try { sessionStorage.removeItem(SEARCH_OPEN_KEY); } catch (_) {}
      setBuildTimeout(function () { openCopiedSession(pendingSearchId); }, 600);
    } else if (pendingFork) {
      var forkOpenStarted = Date.now();
      var forkOpenTimer = setBuildInterval(function () {
        if (!pendingFork) { clearInterval(forkOpenTimer); return; }
        var items = document.querySelectorAll('.conversation-item[data-conversation-id]');
        for (var i = 0; i < items.length; i++) {
          if (items[i].getAttribute('data-conversation-id') !== pendingFork.id) continue;
          var card = items[i].querySelector('.conversation-agent-card') || items[i];
          try { sessionStorage.removeItem(pendingOpenKey); } catch (_) {}
          pendingFork = null;
          clearInterval(forkOpenTimer);
          card.click();
          return;
        }
        if (Date.now() - forkOpenStarted > 15000) {
          try { sessionStorage.removeItem(pendingOpenKey); } catch (_) {}
          pendingFork = null;
          clearInterval(forkOpenTimer);
          toast('会话未出现在列表中 请在会话列表中查找', true, root);
        }
      }, 500);
    }
    function onDomChange() {
      if (!alive) return;
      if (messageNavigation) messageNavigation.sync();
      scheduleForkButtons();
      scheduleFabPos();
      if (typeof syncGlassComposerTriggerBackgrounds === 'function') syncGlassComposerTriggerBackgrounds();
    }
    // 官方新版 teams 工具条会把背景直接写在 tooltip 触发器的元素样式上，
    // 主题 CSS 即使带 !important 也可能被 React 重渲染后的内联值盖回去。
    // 毛玻璃主题下按实际节点写入内联透明背景，并在节点重建时重新应用。
    // 非 nebula 主题且从未写过内联补丁时，下面这 4 个选择器不需要每次 DOM 变化都扫一遍。
    var glassComposerPatched = false;
    function syncGlassComposerTriggerBackgrounds() {
      var html = document.documentElement;
      var glass = html && html.getAttribute('data-wbs-theme-id') === 'nebula';
      if (!glass && !glassComposerPatched) return;
      var selector = '.teams-container .cr-input-toolbar__right > span.cr-voice-trigger-tooltip,' +
        '.teams-container .cr-input-toolbar__right > span.cr-voice-trigger-wrap > span.cr-voice-trigger-tooltip,' +
        '.teams-container .cr-input-toolbar__right > span.cr-context-usage-tooltip-trigger,' +
        '.teams-container .cr-input-toolbar__right > span.cr-enhance-button-tooltip';
      var patched = 0;
      document.querySelectorAll(selector).forEach(function (node) {
        if (glass) {
          node.style.setProperty('background', 'transparent', 'important');
          node.style.setProperty('background-color', 'transparent', 'important');
          node.style.setProperty('box-shadow', 'none', 'important');
          node.setAttribute('data-wbs-glass-trigger-patched', '1');
          patched += 1;
        }
        else if (node.getAttribute('data-wbs-glass-trigger-patched') === '1') {
          node.style.removeProperty('background');
          node.style.removeProperty('background-color');
          node.style.removeProperty('box-shadow');
          node.removeAttribute('data-wbs-glass-trigger-patched');
        }
      });
      glassComposerPatched = glass && patched > 0;
    }
    function onInputSync() { if (!alive) return; scheduleFabPos(); }
    syncThemeAuditRoot();
    if (themeAudit) setBuildInterval(syncThemeAuditRoot, 1200);
    listen(window, 'scroll', onInputSync, true);
    listen(window, 'resize', onInputSync);
    // 首屏操作栏可能尚未渲染：整体 DOM 变化时尝试定位操作栏并绑定
    // 【稳定性】body 级 observer 只监听子节点增删（不再监听 class 属性变化），且处理 rAF 节流到每帧最多一次。
    // 切会话/长消息列表重渲染会产生海量 mutation，若每批都同步跑 watchSend(getComputedStyle)，
    // 会形成强制样式重算 + 全量扫描风暴占满主线程（切会话卡死的主因）。
    var domChangePending = false;
    function scheduleDomChange() {
      if (domChangePending) return;
      domChangePending = true;
      requestBuildFrame(function () {
        domChangePending = false;
        if (alive) onDomChange();
      });
    }
    if (typeof MutationObserver !== 'undefined') {
      bodyObserver = new MutationObserver(scheduleDomChange);
      bodyObserver.observe(document.body, { childList: true, subtree: true });
      var glassThemeObserver = new MutationObserver(syncGlassComposerTriggerBackgrounds);
      glassThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-wbs-theme-id'] });
      registerDisposer(function () { glassThemeObserver.disconnect(); });
    }
    syncGlassComposerTriggerBackgrounds();
    scheduleForkButtons();

