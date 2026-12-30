    // ===== 沸腾爬升：生成中热度爬到 1，停止后回落；思考强度只决定上限 =====
    // 与原型 daddy-window-themes/deepseek.html 的 tickBoil / applyBoil / applyBoilRate 对齐。
    var USAGE_BOIL_RAMP_MS = 2200;
    var USAGE_BOIL_COOL_MS = 1500;
    var USAGE_BOIL_TAU_UP = 480;
    var USAGE_BOIL_TAU_DOWN = 360;
    // 液面气泡只在生成中（live）出现：速度走 rate，疏密走 reach，停手后随 boil 回落到零。
    function usageBoilBubbleRate(boil, slosh) {
      return 0.55 + 3.4 * Math.pow(boil, 1.45) + 0.9 * slosh;
    }
    function usageBoilBubbleReach(boil, slosh, count) {
      return boil * (count + 4);
    }
    // 思考强度星尘常驻流动：速度同时受档位与生成进度驱动，档位越高基础流速与
    // 生成峰值都抬得越多（满档基础 2.4 倍、生成约 6.4 倍），不会再被液面沸腾冷却带走。
    function usageThinkStarRate(boil, slosh) {
      var effort = usageBoilEffortCap();
      var b = Math.max(0, Math.min(1, usageNumber(boil)));
      var s = Math.max(0, Math.min(1, usageNumber(slosh)));
      var base = 0.75 + 1.65 * effort;
      var burst = (1.1 + 2.9 * effort) * b;
      return base + burst + 0.9 * s;
    }
    // 星尘常驻：不运行时也按档位保留一部分可见星带，档位越高同时亮着的越多；
    // 生成中再沿 boil 曲线把剩余星带补满。
    function usageThinkStarVisible(boil, effort, count) {
      var b = Math.max(0, Math.min(1, usageNumber(boil)));
      var base = 0.28 + 0.42 * Math.max(0, Math.min(1, usageNumber(effort)));
      var ratio = Math.min(1, base + (1 - base) * b);
      return Math.max(1, Math.min(count, Math.round(count * ratio)));
    }
    // 思考强度星尘每次同步都重新收集当前在跑的动画对象，按速率差分写 playbackRate。
    function usageSyncThinkStars(boil, slosh) {
      var popover = conversationUsage.popover;
      var host = popover && popover.querySelector('[data-usage-think-slider]');
      if (!host) {
        var live = document.querySelector('.wbs-session-usage-popover:not([hidden])');
        host = live && live.querySelector('[data-usage-think-slider]');
      }
      if (!host || wbsLiteModeActive()) return;
      var stars = host.querySelector('.wbs-session-usage-slider-stars');
      if (!stars) return;
      var rows = stars.children;
      var count = rows.length;
      if (!count) return;
      var b = Math.max(0, Math.min(1, usageNumber(boil)));
      var s = Math.max(0, Math.min(1, usageNumber(slosh)));
      var effort = usageBoilEffortCap();
      var visible = usageThinkStarVisible(b, effort, count);
      // 与液面同一条速率曲线：生成中一起加速，但星尘另有常驻档位基础流速，
      // 停止生成后只是回落到档位基础值，不会静止消失。
      var rate = usageThinkStarRate(b, s);
      if (stars.getAttribute('data-count') !== String(visible)) {
        stars.setAttribute('data-count', String(visible));
        stars.style.opacity = visible > 0 ? '1' : '0';
        for (var i = 0; i < count; i++) rows[i].style.display = i < visible ? '' : 'none';
      }
      // 基准周期与液面气泡同源：取气泡表的基准上浮时长，相位按哈希微调。
      // 只在节点首次出现时写一次，之后速度全交给 playbackRate，改 boil 不跳相位。
      if (stars.getAttribute('data-base-dur') !== '1') {
        stars.setAttribute('data-base-dur', '1');
        var bubbleCount = USAGE_TANK_BUBBLES.length;
        for (var p = 0; p < count; p++) {
          var baseDur = USAGE_TANK_BUBBLES[p % bubbleCount][3] * (0.92 + 0.16 * usageStarHash(p, 29));
          var phase = USAGE_SLIDER_STARS[p].phase;
          rows[p].style.animationDuration = baseDur.toFixed(3) + 's';
          rows[p].style.animationDelay = (-((phase + usageStarHash(p, 53) * 0.03) % 1) * baseDur).toFixed(3) + 's';
        }
      }
      // 动画对象不能跨刷新缓存：行从 display:none 切回可见、面板重建或动画重排都会换新
      // Animation，旧引用写 playbackRate 不会落到真正在跑的动画上（表现为速率恒为 1）。
      // 每次重新收集当前在跑的动画，再按速率差分写 playbackRate。
      var list = [];
      try {
        var all = typeof stars.getAnimations === 'function' ? stars.getAnimations({ subtree: true }) : [];
        for (var m = 0; m < all.length; m++) {
          if (!all[m].animationName) continue;
          list.push(all[m]);
        }
      } catch (_) { list = []; }
      var applied = Math.round(rate * 100) / 100;
      conversationUsage.thinkStarAnimCache = { node: stars, list: list, rate: applied };
      for (var j = 0; j < list.length; j++) {
        if (Math.abs(list[j].playbackRate - applied) >= 0.005) list[j].playbackRate = applied;
      }
    }
    // 液位过渡：目标变化后像注水/放水一样走完整个过程，而不是瞬间跳到新高度。
    // 拖动档位时用短过渡跟手，提交后用完整过渡表现注水过程。
    var USAGE_LEVEL_TWEEN_MS = 900;
    // 拖动阶段目标每帧都在变，过渡只用来抹平指针的抖动，不能拖出可察觉的迟滞。
    var USAGE_LEVEL_TWEEN_DRAG_MS = 90;
    function usageLevelTweenMs() {
      var ms = usageNumber(conversationUsage.levelTweenMs);
      return ms > 0 ? ms : USAGE_LEVEL_TWEEN_MS;
    }
    function usageLevelShown() {
      var shown = conversationUsage.levelShown;
      if (typeof shown !== 'number' || isNaN(shown)) return 0;
      return shown;
    }
    // 只有真的按着滑条时才算拖动液位；指针丢失、面板中途关闭都不会把液面冻在半路。
    function usageDragLevel() {
      if (conversationUsage.draggingSlider !== 'context') return null;
      var level = conversationUsage.dragLevel;
      return typeof level === 'number' ? level : null;
    }
    function usageLevelEase(p) {
      return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    }
    function usageBoilRunning() {
      return !!(conversationUsage.state && conversationUsage.state.live);
    }
    function usageBoilEffortCap() {
      var cap = conversationUsage.effortCap;
      if (typeof cap !== 'number' || isNaN(cap)) return 1;
      return Math.max(0, Math.min(1, cap));
    }
    function usageBoilTarget() {
      var heat = conversationUsage.boilHeat || 0;
      var eased = heat * heat * (3 - 2 * heat);
      var effort = usageBoilEffortCap();
      // 沸腾和气泡只在生成中（live）出现：heat 在生成时爬到 1、停止后回落到 0，
      // 目标随之回到 0 逐渐平息；思考强度滑条的流动由星尘自己的常驻速率保持。
      return effort * eased;
    }
    // 速度改动画 playbackRate：相位连续，改档位不跳相位；光束与光点不随沸腾加速。
    function usageApplyBoilRate(rate) {
      var bar = usageBoilBar();
      if (!bar) return;
      // 动画对象每次重新收集：面板重建、节点替换或动画重排后旧缓存会写到已经
      // 脱离的 Animation 上，真正在跑的气泡/波浪速率就会永远停在 1。
      var cache = [];
      try {
        // 必须带 subtree：Element.getAnimations() 默认只返回元素自身的动画，
        // 气泡、波浪、热光全在后代节点上，漏了它整罐都不会随沸腾提速。
        var all = typeof bar.getAnimations === 'function' ? bar.getAnimations({ subtree: true }) : [];
        for (var i = 0; i < all.length; i++) {
          var anim = all[i];
          if (!anim.animationName) continue;
          var host = anim.effect && anim.effect.target;
          if (host && !host.closest && host.parentElement) host = host.parentElement;
          if (host && host.closest && host.closest('.wbs-session-usage-hero-bar-beam, .wbs-session-usage-hero-bar-glint')) continue;
          cache.push(anim);
        }
      } catch (_) { cache = []; }
      conversationUsage.boilAnimCache = cache;
      // 再按 0.025 的步进量化一次：拖动时速率每帧都在微变，同一步进里不重复写几十个动画。
      var applied = Math.round(rate * 40) / 40;
      conversationUsage.boilRate = rate;
      conversationUsage.boilRateApplied = applied;
      for (var j = 0; j < cache.length; j++) {
        if (Math.abs(cache[j].playbackRate - applied) >= 0.0125) cache[j].playbackRate = applied;
      }
    }
    function usageBoilBar() {
      var popover = conversationUsage.popover;
      var hero = popover && popover.querySelector('[data-usage-section="context"]');
      if (!hero) {
        // 面板可能已经被重建替换，缓存的 popover 就成了脱离文档的旧节点。
        // 这时按文档直接找当前挂载的那一个，否则整罐动画会静默空转。
        var live = document.querySelector('.wbs-session-usage-popover:not([hidden])');
        hero = live && live.querySelector('[data-usage-section="context"]');
      }
      return hero ? hero.querySelector('.wbs-session-usage-hero-bar') : null;
    }
