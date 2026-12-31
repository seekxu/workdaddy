    // ===== 框选命中：全部在图形坐标里按模型数据判定，不依赖节点 DOM =====
    function connSegmentRectOverlap(ax, ay, bx, by, rx0, ry0, rx1, ry1) {
      var dx = bx - ax;
      var dy = by - ay;
      var t0 = 0;
      var t1 = 1;
      function clip(p, q) {
        if (p === 0) return q >= 0;
        var r = q / p;
        if (p < 0) {
          if (r > t1) return false;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return false;
          if (r < t1) t1 = r;
        }
        return true;
      }
      if (!clip(-dx, ax - rx0)) return 0;
      if (!clip(dx, rx1 - ax)) return 0;
      if (!clip(-dy, ay - ry0)) return 0;
      if (!clip(dy, ry1 - ay)) return 0;
      if (t1 <= t0) return 0;
      return Math.hypot(dx, dy) * (t1 - t0);
    }
    function connCurveHitsRect(edge, rx0, ry0, rx1, ry1) {
      var model = connModel;
      if (!model || !edge) return false;
      var x0 = CONN_LEFT_X + connNodeWidth();
      var x1 = model.accX;
      var midX = Math.round(x0 + (x1 - x0) * 0.55);
      var midX2 = midX + 36;
      // 控制点凸包预筛：凸包不碰选框就不用逐段求交。
      if (Math.max(x0, midX, midX2, x1) <= rx0 || Math.min(x0, midX, midX2, x1) >= rx1) return false;
      if (Math.max(edge.y0, edge.y1) <= ry0 || Math.min(edge.y0, edge.y1) >= ry1) return false;
      var span = Math.abs(x1 - x0) + Math.abs(edge.y1 - edge.y0);
      var steps = Math.max(12, Math.min(48, Math.ceil(span / 18)));
      var prevX = x0;
      var prevY = edge.y0;
      for (var i = 1; i <= steps; i++) {
        var t = i / steps;
        var mt = 1 - t;
        var mt2 = mt * mt;
        var t2 = t * t;
        var x = mt2 * mt * x0 + 3 * mt2 * t * midX + 3 * mt * t2 * midX2 + t2 * t * x1;
        var y = mt2 * mt * edge.y0 + 3 * mt2 * t * edge.y0 + 3 * mt * t2 * edge.y1 + t2 * t * edge.y1;
        // 只算正长度相交：单点擦边或角点相切不算命中。
        if (connSegmentRectOverlap(prevX, prevY, x, y, rx0, ry0, rx1, ry1) > 0.02) return true;
        prevX = x;
        prevY = y;
      }
      return false;
    }
    function connMarqueeHitGraph(gx0, gy0, gx1, gy1) {
      var out = { nodes: [], edges: [] };
      var model = connModel;
      if (!model) return out;
      var nw = connNodeWidth();
      var nodes = model.nodes || [];
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        // 账号节点无论是否完全在框内都不选中。
        if (node.kind !== 'session' && node.kind !== 'workspace') continue;
        if (node.hidden) continue;
        var nx0 = CONN_LEFT_X;
        var nx1 = CONN_LEFT_X + nw;
        var ny0 = node.y;
        var ny1 = node.y + node.h;
        // 正面积相交才命中。
        if (Math.min(nx1, gx1) > Math.max(nx0, gx0) && Math.min(ny1, gy1) > Math.max(ny0, gy0)) {
          out.nodes.push(connLayerId(node.kind, node.key));
        }
      }
      var edges = model.edges || [];
      for (var j = 0; j < edges.length; j++) {
        var edge = edges[j];
        if (!edge || edge.hidden) continue;
        if (edge.kind === 'session' && model.nodeByKey &&
            !model.nodeByKey[connLayerId('session', edge.key)]) continue;
        if (edge.uid === 'all') {
          if (model.showAll === false) continue;
        } else if (model.accY && model.accY[String(edge.uid)] === undefined) continue;
        if (!connCurveHitsRect(edge, gx0, gy0, gx1, gy1)) continue;
        out.edges.push(edge.id || connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid));
      }
      return out;
    }
    function connMarqueeOverlay(show, left, top, width, height) {
      var canvas = connCanvasEl();
      var el = canvas ? canvas.querySelector('#wbs-conn-marquee') : null;
      if (!el) return;
      if (!show) {
        el.hidden = true;
        el.style.left = '0px';
        el.style.top = '0px';
        el.style.width = '0px';
        el.style.height = '0px';
        return;
      }
      el.hidden = false;
      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
      el.style.width = Math.max(0, Math.round(width)) + 'px';
      el.style.height = Math.max(0, Math.round(height)) + 'px';
    }
    function connGraphSelectionSnapshot() {
      return {
        focus: connFocusIds().slice(),
        edges: Array.isArray(connEdgeSel) ? connEdgeSel.slice() : [],
        picked: connGraphPicked,
        pending: connGraphPending,
        layerAnchor: connLayerSelAnchor,
        selAnchor: connGraphSelAnchor,
        accAnchor: connGraphAccAnchor,
        confirmBox: { w: (connConfirmBox && connConfirmBox.w) || 0, h: (connConfirmBox && connConfirmBox.h) || 0 },
      };
    }
    function connMarqueeUpdate(event) {
      var m = connMarquee;
      if (!m) return;
      var rect = m.rect;
      var sx = m.lastSx;
      var sy = m.lastSy;
      if (event && isFinite(event.clientX) && isFinite(event.clientY)) {
        sx = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
        sy = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
      }
      m.lastSx = sx;
      m.lastSy = sy;
      var left = Math.min(m.startX, sx);
      var right = Math.max(m.startX, sx);
      var top = Math.min(m.startY, sy);
      var bottom = Math.max(m.startY, sy);
      connMarqueeOverlay(true, left, top, right - left, bottom - top);
      var k = connView.k || 1;
      var gx0 = (left - connView.x) / k;
      var gx1 = (right - connView.x) / k;
      var gy0 = (top - connView.y) / k;
      var gy1 = (bottom - connView.y) / k;
      var hits = connMarqueeHitGraph(Math.min(gx0, gx1), Math.min(gy0, gy1), Math.max(gx0, gx1), Math.max(gy0, gy1));
      var focus = m.baseFocus.slice();
      hits.nodes.forEach(function (id) { if (focus.indexOf(id) < 0) focus.push(id); });
      var edges = m.baseEdges.slice();
      hits.edges.forEach(function (id) { if (edges.indexOf(id) < 0) edges.push(id); });
      var sig = focus.join(',') + '|' + edges.join(',');
      if (sig === m.lastSig) return;
      m.lastSig = sig;
      connFocusSet(focus);
      if (!Array.isArray(connEdgeSel)) connEdgeSel = [];
      connEdgeSel.length = 0;
      edges.forEach(function (id) { connEdgeSel.push(id); });
      connRefreshSelectionVisual();
    }
    function connMarqueeBegin(event, press, canvas) {
      if (!connModel) return;
      var snap = press.snapshot;
      var additive = !!(press.additive || (event && (event.ctrlKey || event.metaKey || event.shiftKey)));
      // 框选只产生目标节点与线条：账号选择不参与并集，提交时会清掉账号与待确认。
      var baseFocus = additive ? snap.focus.filter(function (id) { return id.indexOf('account:') !== 0; }) : [];
      var baseEdges = additive ? snap.edges.slice() : [];
      connGraphPicked = null;
      connGraphPending = null;
      connConfirmBox = { w: 0, h: 0 };
      connLayerSelAnchor = -1;
      connGraphSelAnchor = -1;
      connGraphAccAnchor = -1;
      connFocusSet(baseFocus);
      if (!Array.isArray(connEdgeSel)) connEdgeSel = [];
      connEdgeSel.length = 0;
      baseEdges.forEach(function (id) { connEdgeSel.push(id); });
      var rect = press.rect || canvas.getBoundingClientRect();
      var startX = Math.max(0, Math.min(rect.width, press.x - rect.left));
      var startY = Math.max(0, Math.min(rect.height, press.y - rect.top));
      connMarquee = {
        id: press.id, rect: rect, startX: startX, startY: startY, lastSx: startX, lastSy: startY,
        additive: additive, baseFocus: baseFocus, baseEdges: baseEdges, snapshot: snap, lastSig: '',
      };
      if (canvas.setPointerCapture) { try { canvas.setPointerCapture(press.id); } catch (_) {} }
      canvas.classList.add('is-marquee');
      var confirm = canvas.querySelector('#wbs-conn-confirm');
      if (confirm && connGraphPending === null) { confirm.hidden = true; confirm.innerHTML = ''; }
      connMarqueeUpdate(event);
      connRefreshSelectionVisual();
    }
    function connMarqueeCommit() {
      var m = connMarquee;
      if (!m) return;
      connMarquee = null;
      var canvas = connCanvasEl();
      connMarqueeOverlay(false);
      if (canvas) {
        canvas.classList.remove('is-marquee');
        if (canvas.releasePointerCapture) { try { canvas.releasePointerCapture(m.id); } catch (_) {} }
      }
      connSuppressClick = true;
      connGraphPicked = null;
      connGraphPending = null;
      connConfirmBox = { w: 0, h: 0 };
      connLayerSelAnchor = -1;
      connGraphSelAnchor = -1;
      connGraphAccAnchor = -1;
      if (connGraphOpen()) renderConnGraph();
    }
    function connMarqueeCancel() {
      var m = connMarquee;
      if (!m) return;
      connMarquee = null;
      var canvas = connCanvasEl();
      connMarqueeOverlay(false);
      if (canvas) {
        canvas.classList.remove('is-marquee');
        if (canvas.releasePointerCapture) { try { canvas.releasePointerCapture(m.id); } catch (_) {} }
      }
      connSuppressClick = true;
      connFocusSet(m.snapshot.focus);
      if (!Array.isArray(connEdgeSel)) connEdgeSel = [];
      connEdgeSel.length = 0;
      (m.snapshot.edges || []).forEach(function (id) { connEdgeSel.push(id); });
      connGraphPicked = m.snapshot.picked;
      connGraphPending = m.snapshot.pending;
      connLayerSelAnchor = m.snapshot.layerAnchor;
      connGraphSelAnchor = m.snapshot.selAnchor;
      connGraphAccAnchor = m.snapshot.accAnchor;
      connConfirmBox = m.snapshot.confirmBox
        ? { w: m.snapshot.confirmBox.w || 0, h: m.snapshot.confirmBox.h || 0 }
        : { w: 0, h: 0 };
      if (connGraphOpen()) renderConnGraph();
    }
    function connCancelPanGesture() {
      if (!connPan) return;
      var p = connPan;
      connPan = null;
      connPanMoved = false;
      connView.x = p.vx;
      connView.y = p.vy;
      var canvas = connCanvasEl();
      if (canvas) {
        canvas.classList.remove('is-panning');
        if (canvas.releasePointerCapture) { try { canvas.releasePointerCapture(p.id); } catch (_) {} }
      }
      connSuppressClick = true;
      if (connPreviewActive) connEndGesture();
      else paintConnView(true);
    }
    // 滚轮缩放、右键移动超过 4px 平移、左键移动超过 4px 框选。
    // 左键永不平移；右键与框选只允许一个活动手势。
    function wireConnGraphViewport(canvas) {
      canvas.addEventListener('wheel', function (event) {
        if (!connViewSvg()) return;
        event.preventDefault();
        var rect = canvas.getBoundingClientRect();
        // 平移与框选期间忽略滚轮并阻止默认，只保留当前手势。
        if (connPan || connMarquee || connPress) return;
        var unit = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? 100 : 1);
        zoomConnView(Math.exp(-event.deltaY * unit * 0.0015), event.clientX - rect.left, event.clientY - rect.top, true);
      }, { passive: false });
      canvas.addEventListener('contextmenu', function (event) { event.preventDefault(); });
      canvas.addEventListener('pointerdown', function (event) {
        if (!connViewSvg()) return;
        if (event.target && event.target.closest && event.target.closest('#wbs-conn-confirm, #wbs-conn-selbar, #wbs-conn-marquee')) return;
        // 点击画布把焦点收回遮罩，键盘 Esc / Delete 在点过节点后仍然可达。
        var maskEl = connGraphMask();
        if (maskEl && typeof maskEl.focus === 'function') {
          try { maskEl.focus({ preventScroll: true }); } catch (_) { try { maskEl.focus(); } catch (_) {} }
        }
        if (event.button === 2) {
          // 平移进行中或框选进行中忽略右键；右键未移动松开无动作。
          if (connMarquee || connPress || connPan) return;
          event.preventDefault();
          connSuppressClick = false;
          connPanMoved = false;
          connPan = { id: event.pointerId, x: event.clientX, y: event.clientY, vx: connView.x, vy: connView.y, moved: false };
          return;
        }
        if (event.button !== 0) return;
        if (connMarquee || connPan) { connSuppressClick = true; return; }
        // 批量任务期间禁止新的选择手势；左键任何位置都不触发平移。
        if (connEdgeBusy || connPress) return;
        connSuppressClick = false;
        connPanMoved = false;
        connPress = {
          id: event.pointerId, x: event.clientX, y: event.clientY,
          rect: canvas.getBoundingClientRect(), snapshot: connGraphSelectionSnapshot(),
          additive: !!(event.ctrlKey || event.metaKey || event.shiftKey),
        };
      });
      canvas.addEventListener('lostpointercapture', function (event) {
        if (!canvas.isConnected) return;
        if (connMarquee && event.pointerId === connMarquee.id) { connMarqueeCancel(); return; }
        if (connPan && event.pointerId === connPan.id && connPan.moved) {
          var lostId = connPan.id;
          var lostMoved = connPan.moved;
          connPan = null;
          connPanMoved = false;
          canvas.classList.remove('is-panning');
          if (lostMoved) {
            connSuppressClick = true;
            if (connPreviewActive) connEndGesture();
          }
          try { canvas.releasePointerCapture(lostId); } catch (_) {}
        }
      });
      function endPan(event) {
        if (!connPan) return;
        if (event && event.pointerId !== undefined && event.pointerId !== connPan.id) return;
        var id = connPan.id;
        var moved = !!connPan.moved;
        connPan = null;
        connPanMoved = false;
        canvas.classList.remove('is-panning');
        if (canvas.releasePointerCapture) { try { canvas.releasePointerCapture(id); } catch (_) {} }
        // 松手立刻落定成清晰矢量；没动过的右键点按不触发提交。
        if (moved) {
          connSuppressClick = true;
          if (connPreviewActive) connEndGesture();
        }
      }
      function onWindowMove(event) {
        if (!canvas.isConnected) return;
        connPointerX = event.clientX;
        connPointerY = event.clientY;
        if (connPan && event.pointerId === connPan.id) {
          var pdx = event.clientX - connPan.x;
          var pdy = event.clientY - connPan.y;
          if (!connPan.moved) {
            // 超过 4 CSS px 才算开始平移，避免右键轻点抖走视图。
            if (pdx * pdx + pdy * pdy <= 16) return;
            connPan.moved = true;
            connPanMoved = true;
            canvas.classList.add('is-panning');
            if (canvas.setPointerCapture) { try { canvas.setPointerCapture(connPan.id); } catch (_) {} }
          }
          if (event.cancelable) event.preventDefault();
          connView.x = connPan.vx + pdx;
          connView.y = connPan.vy + pdy;
          connBeginGesture();
          connPreviewNow();
          return;
        }
        if (connMarquee && event.pointerId === connMarquee.id) {
          if (event.cancelable) event.preventDefault();
          connMarqueeUpdate(event);
          return;
        }
        if (connPress && event.pointerId === connPress.id) {
          var dx = event.clientX - connPress.x;
          var dy = event.clientY - connPress.y;
          if (dx * dx + dy * dy <= 16) return;
          var press = connPress;
          connPress = null;
          if (!connModel) return;
          if (connPreviewActive && !connPan) connPaintFrame();
          if (event.cancelable) event.preventDefault();
          connMarqueeBegin(event, press, canvas);
        }
      }
      function onWindowUp(event) {
        if (!canvas.isConnected) return;
        if (connMarquee && event.pointerId === connMarquee.id) {
          connMarqueeUpdate(event);
          connMarqueeCommit();
          return;
        }
        if (connPan && event.pointerId === connPan.id) { endPan(event); return; }
        if (connPress && event.pointerId === connPress.id) connPress = null;
      }
      function onWindowCancel(event) {
        if (!canvas.isConnected) return;
        if (connMarquee && event.pointerId === connMarquee.id) { connMarqueeCancel(); return; }
        if (connPan && event.pointerId === connPan.id) { endPan(event); return; }
        if (connPress && event.pointerId === connPress.id) connPress = null;
      }
      function onWindowBlur() {
        if (!canvas.isConnected) return;
        // 失焦：框选取消并恢复按下前状态，平移保留最后有效偏移。
        if (connMarquee) { connMarqueeCancel(); return; }
        if (connPan) {
          var id = connPan.id;
          var moved = !!connPan.moved;
          connPan = null;
          connPanMoved = false;
          canvas.classList.remove('is-panning');
          if (canvas.releasePointerCapture) { try { canvas.releasePointerCapture(id); } catch (_) {} }
          if (moved) {
            connSuppressClick = true;
            if (connPreviewActive) connEndGesture();
          }
          return;
        }
        if (connPress) connPress = null;
      }
      window.addEventListener('pointermove', onWindowMove);
      window.addEventListener('pointerup', onWindowUp);
      window.addEventListener('pointercancel', onWindowCancel);
      window.addEventListener('blur', onWindowBlur);
      // 拖动过后浏览器可能补一次 click：那一次不是选择，捕获阶段吞掉。
      canvas.addEventListener('click', function (event) {
        if (!connPanMoved && !connSuppressClick) return;
        connPanMoved = false;
        connSuppressClick = false;
        var inOverlay = event.target && event.target.closest &&
          event.target.closest('#wbs-conn-confirm, #wbs-conn-selbar');
        if (inOverlay) return;
        event.stopPropagation();
        if (event.stopImmediatePropagation) event.stopImmediatePropagation();
      }, true);
    }
    function connGraphOpen() { var mask = connGraphMask(); return !!mask && !mask.hidden; }
    // 共享池：所有会话与工作区本来就在全部账号里，图只用来查看，点击不落规则。
    function connGraphReadOnly() { return isSharedPoolEnabledUI(); }
    // 图打开时数据会自己变：切号前后 daemon 断联或新联，规则一落地就得重画，
    // 不能等用户关窗重开。指纹只算会进图的字段，5 秒一轮也只是一次字符串比较。
    var connGraphDataKeyCache = '';
    function connGraphDataKey() {
      var list = Array.isArray(sessionsState.list) ? sessionsState.list : [];
      var parts = [];
      for (var i = 0; i < list.length; i++) {
        var s = list[i];
        parts.push(String(s.id), String(s.customTitle || s.title || ''), String(s.cwd || ''),
          String(s.user_id || ''), String(s.is_playground || 0), String(s.last_activity_at || s.updated_at || 0));
      }
      var accounts = syncSettingsAccounts().map(function (account) {
        return String(account.uid) + ':' + String(account.nickname || '');
      });
      // 档位本身也要进指纹：开池把连接改成「全部账号」时，会话行与规则可能一个字
      // 都没变，只靠列表字段根本看不出图该重画，图会继续停在切号前的复杂连线上。
      return parts.join('\u0001') + '\u0002' + (connGraphReadOnly() ? 'pool' : 'rules') +
        '\u0004' + syncSettingsFingerprint() + '\u0003' + accounts.join(',');
    }
    function connGraphMaybeRefresh() {
      if (!connGraphOpen()) { connGraphDataKeyCache = ''; return; }
      // 手势与批量任务期间不重排整张图：数据变化留给落定后的下一拍快刷新。
      if (connGestureActive() || connEdgeBusy) return;
      var key = connGraphDataKey();
      if (key === connGraphDataKeyCache) return;
      connGraphDataKeyCache = key;
      connPainted = { top: -1, bottom: -1, lod: '' };
      renderConnGraph();
    }
    // 图打开期间单独读同步设置：会话轮询只带会话，规则变化要靠这条补上。
    // force 为真时不受 2.5 秒节流：图窗口自己有一条 1.2 秒的快节奏，
    // 切号前后 daemon 断联或新联规则一落盘就能反映到线上。
    function connGraphLiveTick(force) {
      if (!sessionsState || sessionsState.syncSettingsBusy) return;
      if (!force && Date.now() - (sessionsState.syncSettingsAt || 0) < 2500) return;
      if ((typeof sessionsPane !== 'undefined' && !sessionsPane) || sessionsState.syncSettingsLiveBusy) return;
      // 轻量刷新：图开着时每拍只读一次规则，不切 syncSettingsBusy、不把三档按钮置灰重绘；
      // 只有规则真的变了才更新缓存并补一次渲染。序号变了说明期间有写入或完整重读，旧响应丢弃。
      var serial = sessionsState.syncSettingsSerial || 0;
      sessionsState.syncSettingsLiveBusy = true;
      api('/api/sessions/sync-settings').then(function (data) {
        sessionsState.syncSettingsLiveBusy = false;
        if (!data || data.ok === false) return;
        if (serial !== (sessionsState.syncSettingsSerial || 0)) return;
        sessionsState.syncSettingsAt = Date.now();
        var changed = true;
        try {
          changed = JSON.stringify(sessionsState.syncSettings || null) !== JSON.stringify(data);
        } catch (_) { changed = true; }
        if (changed) {
          sessionsState.syncSettings = data;
          renderSyncSettings();
        }
        if (typeof connGraphMaybeRefresh === 'function') connGraphMaybeRefresh();
      }).catch(function () { sessionsState.syncSettingsLiveBusy = false; });
    }
    var connGraphLiveTimer = 0;
    var connGraphLiveTicks = 0;
    // 连接图开着时的快节奏刷新：每 1.2 秒读一次连接规则，每 4 拍（约 4.8 秒再补一次
    // 列表静默刷新，覆盖切号造成的归属变化与会话增删；页面隐藏时停手，关了窗口就撤表。
    function startConnGraphLive() {
      if (connGraphLiveTimer) return;
      connGraphLiveTicks = 0;
      connGraphLiveTimer = setBuildInterval(function () {
        if (!connGraphOpen()) { stopConnGraphLive(); return; }
        if (typeof document !== 'undefined' && document.hidden) return;
        // 手势与批量任务期间不赶着刷新：列表重绘会打断合成层预览，落定后的下一拍再补。
        if (connGestureActive() || connEdgeBusy) return;
        connGraphLiveTicks += 1;
        connGraphLiveTick(true);
        if (connGraphLiveTicks % 4 === 0 && typeof refreshSessionsSilently === 'function') refreshSessionsSilently();
      }, 1200);
    }
    function stopConnGraphLive() {
      if (!connGraphLiveTimer) return;
      try { clearInterval(connGraphLiveTimer); } catch (_) {}
      connGraphLiveTimer = 0;
      connGraphLiveTicks = 0;
    }
    function connGraphClip(text, max) {
      var value = String(text || '');
      var limit = max || 22;
      return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
    }
    // 只有会话自己写的名单才算「这条会话的连线」；返回 undefined 是没写过、继承工作区。
    // 显式写 null 是这一条自己不限账号（全部账号），不能与继承混成同一个值。
    function connGraphSessionExplicit(s) {
      var settings = sessionsState.syncSettings || {};
      var map = settings.sessionLineages && settings.sessionLineages[String(s.user_id || '')];
      var lineageId = map && map[String(s.id)];
      if (!lineageId || !settings.sessionTargets) return undefined;
      if (!Object.prototype.hasOwnProperty.call(settings.sessionTargets, lineageId)) return undefined;
      var list = settings.sessionTargets[lineageId];
      if (list === null) return null;
      return Array.isArray(list) ? list.map(String) : undefined;
    }
    function connGraphWorkspaceExplicit(key) {
      var settings = sessionsState.syncSettings || {};
      var targets = settings.targets || {};
      var map = targets.workspaces || {};
      var wsKey = String(key || '');
      if (!Object.prototype.hasOwnProperty.call(map, wsKey)) return undefined;
      var list = map[wsKey];
      if (list === null) return null;
      return Array.isArray(list) ? list.map(String) : undefined;
    }
    function connGraphUidLabel(uid) {
      if (uid === 'all') return sessTr('全部账号');
      var accounts = syncSettingsAccounts();
      for (var i = 0; i < accounts.length; i++) {
        if (String(accounts[i].uid) === String(uid)) return resolveAccountLabel(accounts[i], accounts[i].nickname || accounts[i].uid);
      }
      return resolveAccountLabel({ uid: uid }, String(uid).slice(0, 6));
    }
    // 一个工作区一段：工作区节点在上，最多 12 条会话跟在下面，按最近活动排序。
    // 未选择项目的一次性任务（is_playground=1）合并为「任务」组，和会话列表的任务桶一致；
    // 任务没有工作区级规则，组节点整组连接时按会话 id 批量落 session 规则。
    function connGraphGroups() {
      var list = Array.isArray(sessionsState.list) ? sessionsState.list : [];
      var order = [], map = Object.create(null);
      var TASKS_KEY = '__TASKS__';
      list.forEach(function (s) {
        var isTask = isTaskSessionRecordUI(s);
        var cwd = isTask ? '' : String(s.cwd || '');
        var key = isTask ? TASKS_KEY : (canonicalWorkspaceUI(cwd) || cwd || '(未指定空间)');
        var group = map[key];
        if (!group) {
          group = map[key] = isTask ? {
            key: TASKS_KEY,
            cwd: '',
            uid: '',
            label: sessTr('任务'),
            isTaskGroup: true,
            sessions: [],
          } : {
            key: key,
            cwd: cwd,
            uid: String(s.user_id || sessionsState.uid || ''),
            label: String(s.spaceName || '').trim() || shortWs(cwd) || '未命名空间',
            sessions: [],
          };
          order.push(group);
        }
        group.sessions.push(s);
      });
      order.forEach(function (group) {
        group.sessions.sort(function (a, b) {
          return (Number(b.last_activity_at || b.updated_at || 0) || 0) - (Number(a.last_activity_at || a.updated_at || 0) || 0);
        });
        if (group.isTaskGroup) {
          // 任务组没有工作区 target；未单独设置目标的会话继续继承默认同步账号，
          // 组节点展示同口径，整组操作则通过 mode=task + ids 逐条落规则。
          group.explicit = undefined;
          group.uids = syncDefaultTargetUids();
          group.ids = group.sessions.map(function (s) { return String(s.id); });
        } else {
          group.explicit = connGraphWorkspaceExplicit(group.key);
          group.uids = group.explicit !== undefined ? group.explicit : syncDefaultTargetUids();
        }
        // 不再按工作区截 12 条：图上就是全部会话，卡顿由渲染层次解决而不是藏数据。
        group.sessions.forEach(function (s) { s.__connUids = connGraphSessionExplicit(s); });
      });
      return order;
    }
    function ensureConnGraph() {
      var mask = connGraphMask();
      // 上一个注入实例留下的遮罩不能复用：它挂着旧闭包的事件，点哪都跑旧代码。
      // 宿主会把 body 的直接子节点挪进自己的主题容器，清理选择器不能限定 body >，
      // 这里再用实例标记兜一次底。
      if (mask && mask.__wbsConnGraph !== true) {
        try { mask.parentNode.removeChild(mask); } catch (_) {}
        mask = null;
      }
      if (mask) return mask;
      if (connSizeObserver) { try { connSizeObserver.disconnect(); } catch (_) {} connSizeObserver = null; connSizeCanvas = null; }
      connRefs = { canvas: null, world: null, cv: null, svg: null, stage: null, box: null, zoom: null, confirm: null, tip: null, selbar: null };
      connZoomTextNode = null;
      connShownView = { x: 0, y: 0, k: 1 };
      connPreviewActive = false;
      mask = document.createElement('div');
      mask.className = 'wbs-modal-mask wbs-conn-mask';
      mask.id = 'wbs-conn-graph';
      mask.hidden = true;
      mask.setAttribute('tabindex', '-1');
      // 本实例的标记：重注入后旧遮罩只要没有它就必须重建，绝不复用旧监听。
      mask.__wbsConnGraph = true;
      mask.setAttribute('data-wbs-panel-overlay', '');
      mask.setAttribute('data-wbs-profile', PROFILE_ID);
      // 连接图挂在 body 上，深色变量按 profile 在遮罩根节点上才生效；
      // 打开期间宿主切换深浅色也要立刻重涂连线与节点，不等关窗重开。
      mask.__wbsThemeDark = connThemeDark();
      if (typeof MutationObserver === 'function') {
        var connThemeObserver = new MutationObserver(function () {
          if (!connGraphOpen()) return;
          var darkNow = connThemeDark();
          if (darkNow === mask.__wbsThemeDark) return;
          mask.__wbsThemeDark = darkNow;
          connPainted = { top: -1, bottom: -1, lod: '' };
          renderConnGraph();
        });
        connThemeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['data-theme', 'class', 'data-wbs-theme-id'],
        });
        if (document.body) {
          connThemeObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'data-vscode-theme-name', 'data-vscode-theme-kind'],
          });
        }
        mask.__wbsConnThemeObserver = connThemeObserver;
      }
      mask.innerHTML =
        '<div class="wbs-modal wbs-conn-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-conn-title">' +
        '<div class="wbs-conn-head">' +
        '<div class="wbs-conn-heading">' +
        '<div class="wbs-conn-titlerow"><span class="wbs-conn-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="2.4"/><circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="12" r="2.4"/><path d="M8 7.2c4 1 5.6 2.6 7.6 4.2M8 16.8c4-1 5.6-2.6 7.6-4.2"/></svg></span><div class="wbs-modal-title" id="wbs-conn-title">会话连接图</div>' +
        '<span class="wbs-conn-ro" id="wbs-conn-ro" hidden>只读</span></div>' +
        '<div class="wbs-conn-sub">会话和工作区与账号的连接</div>' +
        '</div>' +
        '<button class="wbs-conn-x" type="button" id="wbs-conn-x" title="关闭" aria-label="关闭">' +
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        '</button>' +
        '</div>' +
        '<div class="wbs-conn-hint">' +
        '<span id="wbs-conn-hint-text">点账号和会话或工作区连线 左键拖动框选 右键拖动平移</span><span class="wbs-conn-sep" id="wbs-conn-hint-sep"></span><span id="wbs-conn-hint-text2">点连线选中连接 再断开连接</span>' +
        '<span class="wbs-conn-tools">' +
        '<span class="wbs-conn-zoom" id="wbs-conn-zoom">100%</span>' +
        '<button class="wbs-conn-tool wbs-conn-fit" type="button" id="wbs-conn-fit" title="全览 显示全部节点并铺满窗口" aria-label="全览">全览</button>' +
        '</span>' +
        '</div>' +
    // 图层：左栏列工作区与会话，右栏列账号，两侧都可以用眼睛控制显隐、点行聚焦；
    // 搜索框命中即隐藏其余节点（PS 图层面板那套：先看得到，再决定看哪一撮）。
        '<div class="wbs-conn-body">' +
        '<aside class="wbs-conn-layers" id="wbs-conn-layers" aria-label="图层">' +
        '<div class="wbs-conn-layers-head">' +
        '<input class="wbs-conn-search" id="wbs-conn-search" type="search" placeholder="过滤节点" aria-label="过滤节点" autocomplete="off" spellcheck="false">' +
        '<button class="wbs-conn-tool" type="button" id="wbs-conn-search-clear" title="清除过滤" aria-label="清除过滤" hidden>' +
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        '</button>' +
        '</div>' +
        '<div class="wbs-conn-layers-list" id="wbs-conn-layers-list"></div>' +
        '</aside>' +
        '<div class="wbs-conn-canvas" id="wbs-conn-canvas"><div class="wbs-conn-tip" id="wbs-conn-tip" hidden></div></div>' +
        '<aside class="wbs-conn-layers wbs-conn-layers-acc" id="wbs-conn-layers-acc" aria-label="账号">' +
        '<div class="wbs-conn-layers-list" id="wbs-conn-layers-accounts"></div>' +
        '</aside>' +
        '</div>' +
        '<div class="wbs-conn-foot" id="wbs-conn-foot"></div>' +
        '</div>';
      document.body.appendChild(mask);
      mask.addEventListener('pointerdown', function (event) { if (event.target === mask) closeConnGraph(); });
      // 这个窗口只用来读连接关系：右键菜单、选区、复制一律不出现。拖动视图时先按在
      // 文字上会拉出一段选区，重画后消失，看着像「选中了一下又没了」，所以直接掐掉。
      mask.addEventListener('contextmenu', function (event) { event.preventDefault(); });
      mask.addEventListener('selectstart', function (event) {
        var tag = event.target && event.target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        event.preventDefault();
      });
      mask.addEventListener('copy', function (event) { event.preventDefault(); });
      mask.addEventListener('cut', function (event) { event.preventDefault(); });
      mask.addEventListener('keydown', function (event) {
        if (event.isComposing || event.keyCode === 229) return;
        var target = event.target;
        var tag = target && target.tagName;
        var editable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(target && target.isContentEditable);
        // 搜索输入框里 Esc 先清搜索词，不关闭窗口也不取消手势，不抢输入框快捷键。
        if (event.key === 'Escape' && target && target.id === 'wbs-conn-search' && String(target.value || '')) {
          event.preventDefault();
          event.stopPropagation();
          target.value = '';
          var searchState = readConnLayerState();
          searchState.query = '';
          saveConnLayerState();
          renderConnGraph();
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          // 分层优先级：活动手势取消 > 待确认连接取消 > 非空选择清空 > 关闭连接图。
          if (connMarquee) { connMarqueeCancel(); return; }
          if (connPan) { connCancelPanGesture(); return; }
          if (connPress) { connPress = null; return; }
          if (connEdgeBusy) return;
          if (connGraphPending) { connGraphCancelPick(); return; }
          if (connFocusIds().length || (Array.isArray(connEdgeSel) && connEdgeSel.length) || connGraphPicked) {
            connClearSelection();
            renderConnGraph();
            return;
          }
          closeConnGraph();
          return;
        }
        if (connEdgeBusy) {
          // 批量任务期间拦截重复失败操作与回车，长按 Delete/Backspace 也不穿透。
          if (event.key === 'Delete' || event.key === 'Backspace' || event.key === 'Enter') {
            if (!editable && !event.isComposing) event.preventDefault();
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return;
        }
        // 输入框里打字不抢按键：只有画布上的 + / - / 0 缩放。
        if (editable || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === '+' || event.key === '=') {
          event.preventDefault();
          zoomConnView(1.2);
          return;
        }
        if (event.key === '-') {
          event.preventDefault();
          zoomConnView(1 / 1.2);
          return;
        }
        if (event.key === '0' || event.key === 'f' || event.key === 'F') {
          event.preventDefault();
          resetConnView(true);
          return;
        }
        // Delete 与 Backspace：有线选中先断开线条，否则删除选中的会话；长按重复不穿透。
        if (event.key === 'Delete' || event.key === 'Backspace') {
          if (event.repeat) { event.preventDefault(); return; }
          if (connGraphReadOnly()) return;
          if (connGraphPending) return;
          if (Array.isArray(connEdgeSel) && connEdgeSel.length) {
            event.preventDefault();
            connGraphDisconnectSelected();
            return;
          }
          if (!connSelTargetIds().length) return;
          event.preventDefault();
          connDeleteSelected();
          return;
        }
        // 方向键在节点间走：一路按下去不会停在看不见的位置，回车交给节点自己的点击。
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (!connGraphOrder.length) return;
          event.preventDefault();
          if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
          connGraphPicked = null;
          connGraphPending = null;
          connConfirmBox = { w: 0, h: 0 };
          var ids = connFocusIds();
          var last = ids.length ? ids[ids.length - 1] : '';
          var navOrder = last && last.indexOf('account:') === 0 ? connGraphAccOrder : connGraphTargetOrder;
          if (!navOrder.length) navOrder = connGraphOrder;
          var at = last ? navOrder.indexOf(last) : -1;
          var step = event.key === 'ArrowDown' ? 1 : -1;
          var nextAt = at < 0 ? (step > 0 ? 0 : navOrder.length - 1) : Math.min(navOrder.length - 1, Math.max(0, at + step));
          connFocusOnly(navOrder[nextAt]);
          if (last && last.indexOf('account:') === 0) { connGraphAccAnchor = nextAt; connGraphSelAnchor = -1; }
          else { connGraphSelAnchor = nextAt; connGraphAccAnchor = -1; }
          renderConnGraph();
          connCenterOn(navOrder[nextAt]);
          return;
        }
      });
      var x = mask.querySelector('#wbs-conn-x');
      if (x) x.addEventListener('click', function () { closeConnGraph(); });
      var canvas = mask.querySelector('#wbs-conn-canvas');
      if (canvas) {
        canvas.addEventListener('click', connGraphClick);
        canvas.addEventListener('pointerover', function (event) {
          connPointerX = event.clientX;
          connPointerY = event.clientY;
          connGraphHot(event.target);
        });
        canvas.addEventListener('pointerleave', function () {
          connGraphHot(null);
          connHideTip();
        });
        wireConnGraphViewport(canvas);
        // 窗口尺寸变化统一由 connWatchSize / connGraphReflow 处理，避免两个观察者重复重绘并重置用户缩放。
      }
      // 全览：清掉显隐/多选/过滤，再把视图铺满——「一个都别漏」比逐个点开快。
      var fit = mask.querySelector('#wbs-conn-fit');
      if (fit) fit.addEventListener('click', function () {
        if (connEdgeBusy) return;
        var state = readConnLayerState();
        state.hidden = {};
        state.focus = [];
        state.query = '';
        connLayerSelAnchor = -1;
        connGraphSelAnchor = -1;
        connGraphAccAnchor = -1;
        connGraphPicked = null;
        connGraphPending = null;
        connConfirmBox = { w: 0, h: 0 };
        if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
        saveConnLayerState();
        var input = mask.querySelector('#wbs-conn-search');
        if (input) input.value = '';
        renderConnGraph();
        resetConnView(true, true);
      });
      wireConnLayers(mask);
      return mask;
    }
    // 图层交互：搜索即隐藏、眼睛显隐、段头折叠、点行聚焦（再点取消）。
    // 全部只改本机状态再重画，不碰后端。
    function wireConnLayers(mask) {
      var input = mask.querySelector('#wbs-conn-search');
      if (input) {
        input.value = readConnLayerState().query || '';
        var pending = 0;
        input.addEventListener('input', function () {
          var state = readConnLayerState();
          state.query = String(input.value || '');
          // 每敲一个字符都同步写一次 localStorage 会卡输入：先记在内存里，
          // 停手 120ms 再一起写盘、重画一次、把命中的会话带到视野里。
          if (pending) clearTimeout(pending);
          pending = setTimeout(function () {
            pending = 0;
            saveConnLayerState();
            renderConnGraph();
            connJumpToQuery(state.query);
          }, 120);
        });
      }
      var clear = mask.querySelector('#wbs-conn-search-clear');
      if (clear) clear.addEventListener('click', function () {
        var state = readConnLayerState();
        state.query = '';
        saveConnLayerState();
        if (input) input.value = '';
        renderConnGraph();
        if (input) input.focus();
      });
      // 左右两栏共用同一套点击：左栏工作区与会话，右栏账号。
      function onLayerClick(event) {
        var target = event.target;
        if (!target || !target.closest) return;
        var state = readConnLayerState();
        var eyeBtn = target.closest('[data-layer-eye]');
        if (eyeBtn) {
          event.preventDefault();
          event.stopPropagation();
          var eyeId = eyeBtn.getAttribute('data-layer-eye');
          var hideNext = !state.hidden[eyeId];
          var eyeIndex = connLayerOrder.indexOf(eyeId);
          // Shift 连选：上一次点到的眼睛到这一次之间整段设成同一状态，
          // 一次就能收起/展开一整段。Ctrl 点击保持「只改这一个」，与单独点等价。
          if (event.shiftKey && connLayerAnchor >= 0 && eyeIndex >= 0) {
            var fromIdx = Math.min(connLayerAnchor, eyeIndex);
            var toIdx = Math.max(connLayerAnchor, eyeIndex);
            for (var oi = fromIdx; oi <= toIdx; oi++) {
              if (hideNext) state.hidden[connLayerOrder[oi]] = true;
              else delete state.hidden[connLayerOrder[oi]];
            }
          } else if (hideNext) {
            state.hidden[eyeId] = true;
          } else {
            delete state.hidden[eyeId];
          }
          connLayerAnchor = eyeIndex;
          saveConnLayerState();
          renderConnGraph();
          return;
        }
        var secEye = target.closest('[data-layer-sec-eye]');
        if (secEye) {
          event.preventDefault();
          event.stopPropagation();
          var secKind = secEye.getAttribute('data-layer-sec-eye');
          var secIds = connLayerOrder.filter(function (id) { return id.indexOf(secKind + ':') === 0; });
          // 段头眼睛：还有一项看得见就整段收起，全收起了就整段展开。
          var secAnyVisible = secIds.some(function (id) { return !state.hidden[id]; });
          secIds.forEach(function (id) {
            if (secAnyVisible) state.hidden[id] = true;
            else delete state.hidden[id];
          });
          connLayerAnchor = -1;
          saveConnLayerState();
          renderConnGraph();
          return;
        }
        var sec = target.closest('[data-layer-sec]');
        if (sec) {
          event.preventDefault();
          var kind = sec.getAttribute('data-layer-sec');
          state.open[kind] = state.open[kind] === false;
          saveConnLayerState();
          renderConnGraph();
          return;
        }
        var row = target.closest('[data-layer-row]');
        if (row) {
          event.preventDefault();
          var id = row.getAttribute('data-layer-row');
          var selIndex = connLayerOrder.indexOf(id);
          // 行的点法与画布一致：Shift 连选、Ctrl/Cmd 加减、普通点只留这一个（再点取消）。
          // 显隐仍归行内眼睛，点行不再顺手改 hidden，免得想看一下就把线收掉。
          if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
          connGraphPicked = null;
          connGraphPending = null;
          connConfirmBox = { w: 0, h: 0 };
          if (event.shiftKey && connLayerSelAnchor >= 0 && selIndex >= 0) {
            connFocusRange(connLayerOrder, connLayerSelAnchor, selIndex);
          } else if (event.ctrlKey || event.metaKey) {
            connFocusToggle(id);
            connLayerSelAnchor = selIndex;
          } else {
            connFocusOnly(id);
            connLayerSelAnchor = selIndex;
          }
          connGraphSelAnchor = -1;
          renderConnGraph();
        }
      }
      // 行是可聚焦的 role=button：Enter / 空格等价于点一下。
      function onLayerKeydown(event) {
        if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
        // 行内原生控件（眼睛按钮等）自己处理 Enter/Space，不能被行的键盘处理劫持。
        var origin = event.target;
        if (origin && origin.closest && origin.closest('button, a, input, select, textarea')) return;
        var row = origin && origin.closest ? origin.closest('[data-layer-row]') : null;
        if (!row) return;
        event.preventDefault();
        row.click();
      }
      ['#wbs-conn-layers-list', '#wbs-conn-layers-accounts'].forEach(function (selector) {
        var list = mask.querySelector(selector);
        if (!list || list.__wbsLayerWired) return;
        list.__wbsLayerWired = true;
        list.addEventListener('click', onLayerClick);
        list.addEventListener('keydown', onLayerKeydown);
      });
    }

    function openConnGraph(trigger) {
      if (!sessionsState.syncSettings) { toast('同步设置读取失败', true, root); return; }
      var mask = ensureConnGraph();
      connGraphPicked = null;
      connGraphPending = null;
      connGraphSelAnchor = -1;
      connGraphAccAnchor = -1;
      connLayerSelAnchor = -1;
      connConfirmBox = { w: 0, h: 0 };
      if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
      connLastReadOnly = null;
      connPress = null;
      connSuppressClick = false;
      connFocusSet([]);
      mask.hidden = false;
      // 与根节点同层时按 DOM 顺序绘制：每次打开都挪到 body 末尾，任何后插的节点都盖不住它。
      if (mask.parentNode === document.body && mask.nextElementSibling) document.body.appendChild(mask);
      mask.setAttribute('data-wbs-appearance', document.documentElement.getAttribute('data-wbs-appearance') || '');
      connGraphTrigger = trigger || null;
      // 打开就是 100% 顶格：一进来名字就在，不靠放大。
      connView.k = 1;
      connView.y = 12;
      renderConnGraph();
      // 打开就按最新规则画：30 秒缓存里的那份可能还是切号之前的连接。
      loadSyncSettings(true);
      // 每次打开回到铺满视图：上一次缩放到某条线附近，下次进来会看不到全貌。
      resetConnView(true);
      // 面板开合带尺寸过渡：首帧量到的画布可能还是开之前的宽度，
      // 下一帧与之后每次尺寸变化都按新宽度重排，图不会被挤到一边。
      requestAnimationFrame(function () { connGraphReflow(); });
      connWatchSize(mask);
      startConnGraphLive();
      var x = mask.querySelector('#wbs-conn-x');
      if (x && typeof x.focus === 'function') x.focus();
    }
    var connGraphTrigger = null;
    // 画布宽度变了就按新宽度重排：面板开合动画、拖窗、切页签都会走到这里。
    function connGraphReflow() {
      var mask = connGraphMask();
      var canvas = mask && !mask.hidden ? mask.querySelector('#wbs-conn-canvas') : null;
      if (!canvas || !connModel) return;
      connMeasureViewport(canvas);
      var w = connMetrics.vw || 0;
      if (!w || Math.abs(w - connModel.width) < 12) return;
      // 用户自己缩放过就保住当前视角；没缩过就按新宽度重新居中。
      var keepView = connView.k !== 1;
      connPainted = { top: -1, bottom: -1, lod: '' };
      renderConnGraph();
      if (!keepView) resetConnView(false);
      paintConnView(true);
    }
    var connSizeObserver = null;
    var connSizeCanvas = null;
    function connWatchSize(mask) {
      var canvas = mask && mask.querySelector('#wbs-conn-canvas');
      if (!canvas || typeof ResizeObserver !== 'function') return;
      if (connSizeObserver && connSizeCanvas === canvas) return;
      if (connSizeObserver) { try { connSizeObserver.disconnect(); } catch (_) {} connSizeObserver = null; }
      connSizeCanvas = canvas;
      connSizeObserver = new ResizeObserver(function () { connGraphReflow(); });
      connSizeObserver.observe(canvas);
    }
    function closeConnGraph() {
      var mask = connGraphMask();
      if (!mask || mask.hidden) return;
      // 批量断开期间不允许关闭连接图，避免任务结果无处回写。
      if (connEdgeBusy) return;
      if (connMarquee) {
        var canvasNow = connCanvasEl();
        connMarqueeOverlay(false);
        if (canvasNow) canvasNow.classList.remove('is-marquee');
        connMarquee = null;
      }
      connPress = null;
      connSuppressClick = false;
      if (connPan) {
        var panId = connPan.id;
        var panMoved = !!connPan.moved;
        connPan = null;
        connPanMoved = false;
        var panCanvas = connCanvasEl();
        if (panCanvas) {
          panCanvas.classList.remove('is-panning');
          if (panCanvas.releasePointerCapture) { try { panCanvas.releasePointerCapture(panId); } catch (_) {} }
        }
        if (panMoved && connPreviewActive) connEndGesture();
      }
      mask.hidden = true;
      stopConnGraphLive();
      if (connSizeObserver) { try { connSizeObserver.disconnect(); } catch (_) {} connSizeObserver = null; connSizeCanvas = null; }
      if (connViewFrame) { cancelAnimationFrame(connViewFrame); connViewFrame = 0; }
      connResetWorldPreview();
      connGraphPicked = null;
      connGraphPending = null;
      connGraphSelAnchor = -1;
      connGraphAccAnchor = -1;
      connLayerSelAnchor = -1;
      connConfirmBox = { w: 0, h: 0 };
      if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
      connLastReadOnly = null;
      connRenderPending = false;
      if (connRenderRetryTimer) { clearTimeout(connRenderRetryTimer); connRenderRetryTimer = 0; }
      if (connGraphTrigger && connGraphTrigger.isConnected && typeof connGraphTrigger.focus === 'function') connGraphTrigger.focus();
      connGraphTrigger = null;
    }
