    // ===== 悬浮按钮位置：水平限制在会话区内，松手吸附最近一侧，侧栏开合同步贴边 =====
    var fabPosPending = false;
    var fabDrag = null;
    var fabDragMoved = false;
    var fabDragSuppressClick = false;
    var fabSnapTimer = null;
    var FAB_DRAG_THRESHOLD = 6;
    var FAB_EDGE_GAP = 22;
    // 机器人水平只能停在会话区内（不遮挡左/右侧栏），松手吸附会话区左缘或右缘；
    // 垂直方向仍可在整个窗口内移动。侧栏开合会改变会话区边界，锚点随边界重算。
    var FAB_POSITION_KEY = 'wbs-fab-bottom-v4-' + PROFILE_ID;
    var FAB_SIDE_KEY = 'wbs-fab-side-v1-' + PROFILE_ID;
    var FAB_RETIRED_POSITION_KEYS = [
      'wbs-fab-bottom-v3-' + PROFILE_ID,
      'wbs-fab-bottom-v2-' + PROFILE_ID,
      'wbs-fab-bottom-' + PROFILE_ID,
    ];

    function fabPositionKey() {
      return FAB_POSITION_KEY;
    }

    function readFabDockSide() {
      try {
        return localStorage.getItem(FAB_SIDE_KEY) === 'left' ? 'left' : 'right';
      } catch (_) { return 'right'; }
    }

    var fabDockSide = readFabDockSide();

    function rememberFabDockSide(side) {
      fabDockSide = side === 'left' ? 'left' : 'right';
      try { localStorage.setItem(FAB_SIDE_KEY, fabDockSide); } catch (_) {}
      return fabDockSide;
    }

    function readFabBottom() {
      try {
        var key = fabPositionKey();
        var raw = localStorage.getItem(key);
        var value = Number(raw);
        if (raw !== null && raw !== '' && isFinite(value)) return value;
        for (var i = 0; i < FAB_RETIRED_POSITION_KEYS.length; i++) {
          // Drop retired coordinates so a downgrade/reinjection cannot restore
          // a position whose reference point the anchor no longer means.
          localStorage.removeItem(FAB_RETIRED_POSITION_KEYS[i]);
          localStorage.removeItem(FAB_RETIRED_POSITION_KEYS[i] + '-new-task');
        }
        return null;
      } catch (_) { return null; }
    }

    function readFabAnchorNode() {
      return null;
    }

    function fabConversationBounds() {
      var left = 0, right = window.innerWidth;
      try {
        var area = WBS_COMPAT.findConversationArea(document);
        if (area && area.rect) {
          if (area.rect.left > 0 && area.rect.left < right) left = area.rect.left;
          if (area.rect.right > left && area.rect.right < right) right = area.rect.right;
        }
      } catch (_) {}
      return { left: left, right: right };
    }

    function fabAnchorOffsets(width, side) {
      var bounds = fabConversationBounds();
      var dockSide = side === 'left' || side === 'right' ? side : fabDockSide;
      var w = Number(width) > 0 ? Number(width) : 41;
      // 元素以右下角为缩放原点：贴右缘时 style.right = 侧栏宽 + 22；
      // 贴左缘要让视觉左缘距会话区左缘 22px，style.right = innerWidth - 左缘 - 22 - 视觉宽。
      var right = dockSide === 'left'
        ? window.innerWidth - bounds.left - FAB_EDGE_GAP - w
        : window.innerWidth - bounds.right + FAB_EDGE_GAP;
      return { right: right, side: dockSide, bottom: FAB_EDGE_GAP };
    }

    function clampFabBottom(bottom, height) {
      var floor = FAB_EDGE_GAP;
      // 原生标题栏窗口的 — □ ✕ 画在网页之上，z-index 压不住；机器人顶部不能钻进这条带。
      var topBand = Math.max(FAB_EDGE_GAP, nativeTitlebarInset());
      var max = Math.max(floor, window.innerHeight - height - topBand);
      return Math.max(floor, Math.min(max, Number(bottom) || floor));
    }

    function clampFabRight(right, width, bounds) {
      // 水平夹在会话区内（左右各留 FAB_EDGE_GAP），不遮挡左右侧栏；垂直不分栏。
      var area = bounds && typeof bounds.left === 'number' && typeof bounds.right === 'number'
        ? bounds : fabConversationBounds();
      var w = Number(width) > 0 ? Number(width) : 41;
      var floor = window.innerWidth - area.right + FAB_EDGE_GAP;
      var max = window.innerWidth - area.left - FAB_EDGE_GAP - w;
      if (max < floor) max = floor;
      return Math.max(floor, Math.min(max, Number(right) || floor));
    }

    function applyFabPosition(fab, right, bottom) {
      if (!fab) return;
      var rect = fab.getBoundingClientRect();
      var bounds = fabConversationBounds();
      var nextRight = clampFabRight(right, rect.width || 52, bounds);
      var nextBottom = clampFabBottom(bottom, rect.height || 32);
      fab.style.position = 'fixed';
      fab.style.left = 'auto';
      fab.style.top = 'auto';
      fab.style.right = nextRight + 'px';
      fab.style.bottom = nextBottom + 'px';
      return { right: nextRight, bottom: nextBottom };
    }

    function scheduleFabPos() {
      if (fabPosPending) return;
      fabPosPending = true;
      requestBuildFrame(function () {
        fabPosPending = false;
        positionFab();
      });
    }
    // The conversation area is rebuilt and resized by WorkBuddy (session
    // switches, detail panel motion), so re-resolve the node and watch its box
    // instead of trusting the element captured at injection time.
    var fabAnchorObserver = null;
    var fabLayoutObserver = null;
    var fabObservedNodes = [];
    function ensureFabAnchorObserver() {
      if (!fabObservedNodes) fabObservedNodes = [];
      var nodes = [], anchor = readFabAnchorNode();
      var seeds = [anchor].concat(Array.from(document.querySelectorAll('.detail-panel-container')));
      try {
        // 侧栏开合主要改会话区自身宽度，把会话区骨架也纳入观察才能及时重算锚点。
        var fabArea = WBS_COMPAT.findConversationArea(document);
        if (fabArea && fabArea.element) seeds.push(fabArea.element);
      } catch (_) {}
      seeds.forEach(function (seed) {
        for (var node = seed; node && node !== document.body; node = node.parentElement) {
          if (nodes.indexOf(node) < 0) nodes.push(node);
        }
      });
      if (nodes.length === fabObservedNodes.length && nodes.every(function (node, i) { return node === fabObservedNodes[i]; })) return;
      if (fabAnchorObserver) fabAnchorObserver.disconnect();
      if (fabLayoutObserver) fabLayoutObserver.disconnect();
      fabObservedNodes = nodes;
      // Attributes are observed only on the layout ancestor chains, never on
      // message descendants. Resize handles splitters/preview transitions;
      // attributes handle visibility changes that keep the same dimensions.
      if (!fabAnchorObserver && typeof ResizeObserver === 'function') {
        fabAnchorObserver = new ResizeObserver(function () { scheduleFabPos(); });
      }
      if (!fabLayoutObserver && typeof MutationObserver === 'function') {
        fabLayoutObserver = new MutationObserver(scheduleFabPos);
      }
      nodes.forEach(function (node) {
        if (fabAnchorObserver) fabAnchorObserver.observe(node);
        if (fabLayoutObserver) fabLayoutObserver.observe(node, { attributes:true, attributeFilter:['class','style','hidden'], subtree:false });
      });
    }
    registerDisposer(function () {
      if (fabAnchorObserver) fabAnchorObserver.disconnect();
      if (fabLayoutObserver) fabLayoutObserver.disconnect();
      fabAnchorObserver = null;
      fabLayoutObserver = null;
      fabObservedNodes = [];
    });
    function positionFab() {
      var fab = root.querySelector('.wbs-fab');
      if (!fab) return;
      ensureFabAnchorObserver();
      var area = WBS_COMPAT.findConversationArea(document);
      // 只有「会话区已挂载、却被整块遮住」（全屏文件/产物预览）才隐藏机器人。
      // 1.2.21 把「没有会话区」也算成遮挡，于是首页（.wb-home-page）、设置、登录页
      // 一律不显示机器人，必须切进任务才出现；更新前是常显的（issue #524）。
      var areaHidden = !isWelcomePage() && !!(area && !area.rect);
      var changed = fab.classList.contains('is-area-hidden') !== areaHidden;
      fab.classList.toggle('is-area-hidden', areaHidden);
      if (messageNavigation) messageNavigation.updateLayout();
      if (changed && fabQuietMode) fabQuietMode.wake();
      if (areaHidden || fab.classList.contains('hidden')) return;
      if (fabDrag) return;
      var rect = fab.getBoundingClientRect();
      var anchor = fabAnchorOffsets(rect.width || 52);
      var saved = readFabBottom();
      applyFabPosition(fab, anchor.right, saved == null ? anchor.bottom : saved);
      if (fabQuietMode && typeof fabQuietMode.refresh === 'function') fabQuietMode.refresh();
    }
    setBuildTimeout(scheduleFabPos, 600); // 首屏定位

