    // ===== 连接图渲染：连线进 Canvas，节点留 SVG 且只画视口里那一段 =====
    // 200 条会话乘 20 个账号是 4000 条线。一个 path 一条线的老画法光建 DOM 就要几十毫秒，
    // 而连线本身没有命中需求（命中按几何算），所以整层退到 Canvas 一次描完。
    // 节点反过来要保留真实的 <g>：Ctrl 点选、Shift 连选、文字截断、可访问性都靠它。
    var connModel = null;
    var connHoverId = '';
    // 上一次画进 svg 的节点区间与分级：视口没走出这个区间就不重画 DOM。
    var connPainted = { top: -1, bottom: -1, lod: '' };
    var connFrame = 0;
    var CONN_ROW_H = 24;
    var CONN_WS_H = 28;
    var CONN_ACC_H = 28;
    var CONN_ACC_STEP = 36;
    var CONN_LEFT_X = 16;
    var CONN_NODE_W = 238;
    // 实际节点宽度按画布算：面板窄一点也要把账号列留在画布内，不能挤出边界。
    function connNodeWidth() {
      var width = connModel && connModel.nodeW;
      return width ? width : CONN_NODE_W;
    }
    var CONN_ACC_W = 180;
    var CONN_MIN_W = 760;
    // 「全部账号」是汇总节点：单独一个靛蓝，不跟任何一颗真账号撞色；
    // 浅色用深靛，深色提亮一档，池模式整张图都是这个色的走线。
    var CONN_ALL_COLOR = '#4f5fa3';
    var CONN_ALL_COLOR_DARK = '#97a4dc';
    function connAllColor() { return connThemeDark() ? CONN_ALL_COLOR_DARK : CONN_ALL_COLOR; }
    // 深浅色判定跟宿主标记走（WorkDaddy 的 data-wbs-theme-id、VS Code 的 cb-dark / 主题名）。
    function connThemeDark() {
      if (panelThemeDarkFromMarkers()) return true;
      try {
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      } catch (_) { return false; }
    }
    // 同一颗颜色在两种主题下用不同透明度：深色底要把颜色提起来，浅色底收着点。
    function connRgbaTone(hex, lightAlpha, darkAlpha) {
      return connRgba(hex, connThemeDark() ? darkAlpha : lightAlpha);
    }
    // 20 个账号要 20 种颜色：色板跑完一轮后按深浅错开，同一颗账号永远同一个色。
    function connHexRgb(hex) {
      var value = String(hex || '').replace('#', '');
      if (value.length === 3) value = value.charAt(0) + value.charAt(0) + value.charAt(1) + value.charAt(1) + value.charAt(2) + value.charAt(2);
      var num = parseInt(value.slice(0, 6), 16);
      if (!isFinite(num)) return { r: 140, g: 146, b: 152 };
      return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
    }
    // 连线要实色，节点底色与描边从同一个色派生成低透明，颜色只在这里算一次。
    function connRgba(hex, alpha) {
      var rgb = connHexRgb(hex);
      return 'rgba(' + rgb.r + ',' + rgb.g + ',' + rgb.b + ',' + alpha + ')';
    }
    function connShade(hex, delta) {
      var rgb = connHexRgb(hex);
      var step = Math.max(-40, Math.min(40, delta));
      function mix(channel) {
        var next = step >= 0 ? channel + (255 - channel) * (step / 100) : channel * (1 + step / 100);
        return Math.max(0, Math.min(255, Math.round(next)));
      }
      function part(channel) { return ('0' + channel.toString(16)).slice(-2); }
      return '#' + part(mix(rgb.r)) + part(mix(rgb.g)) + part(mix(rgb.b));
    }
    function connAccColor(index) {
      var at = Math.max(0, Number(index) || 0);
      var dark = connThemeDark();
      var list = dark ? CONN_ACC_COLORS_DARK : CONN_ACC_COLORS;
      var base = list[at % list.length];
      var round = Math.floor(at / list.length);
      if (!round) return base;
      // 第二轮起只错明度，色相保持不变：同一颗账号换主题、换轮次都认得出是它。
      return connShade(base, round % 2 ? (dark ? -16 : -12) : (dark ? 10 : 8));
    }
    // 会话连到哪些账号：自己写了名单就用自己那份，否则继承工作区（null 表示全部账号）。
    // 共享池开着时所有会话本来就在全部账号里，这里一律按「全部账号」画，不再按账号扇出。
    function connSessionUids(s, group) {
      if (connGraphReadOnly()) return null;
      return s.__connUids !== undefined ? s.__connUids : group.uids;
    }
    function connGroupUids(group) {
      if (connGraphReadOnly()) return null;
      return group.uids;
    }
    // 键盘选中后把节点带到视野中间：方向键一路走下来不会停在看不见的地方。
    function connCenterOn(id) {
      var model = connModel;
      var canvas = document.getElementById('wbs-conn-canvas');
      if (!model || !canvas) return;
      var node = model.nodeByKey[id];
      var h = canvas.clientHeight || 0;
      if (!node || !h) return;
      connView.y = h / 2 - (node.y + node.h / 2) * connView.k;
      paintConnView(true);
    }
    // 搜索即定位：过滤只留命中的节点，再把这一个带到视野中间并选中它的全部连线。
    function connJumpToQuery(query) {
      var text = String(query || '').trim().toLowerCase();
      var model = connModel;
      if (!text || !model) return;
      var hit = null;
      for (var i = 0; i < model.nodes.length && !hit; i++) {
        var node = model.nodes[i];
        if (node.kind !== 'session') continue;
        if (String(node.label).toLowerCase().indexOf(text) >= 0) hit = node;
      }
      if (!hit) return;
      var id = connLayerId('session', hit.key);
      if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
      connGraphPicked = null;
      connGraphPending = null;
      connConfirmBox = { w: 0, h: 0 };
      connFocusOnly(id);
      connGraphSelAnchor = connGraphOrder.indexOf(id);
      connGraphAccAnchor = -1;
      connLayerSelAnchor = -1;
      renderConnGraph();
      connCenterOn(id);
    }
    // 缩放分级：缩得太小就不画字，只留色块，省掉整页的文字栅格化。
    function connLodLevel(k) {
      if (k < 0.42) return 'block';
      if (k < 0.6) return 'plain';
      return 'full';
    }
    // 一次数据变更算一次布局。之后平移缩放只重画可见的一段，不再重建整张图。
    function connBuildModel() {
      var groups = connGraphGroups();
      var accounts = syncSettingsAccounts();
      var layer = connLayerFilter(groups, accounts);
      var canvas = document.getElementById('wbs-conn-canvas');
      var width = Math.max(320, Math.round((canvas && canvas.clientWidth) || 0) || 900);
      var accX = width - CONN_ACC_W - 16;
      // 两列各占各的：账号列固定，节点列吃掉剩下的，中间留 56 给曲线。
      var nodeW = Math.max(140, Math.min(CONN_NODE_W, accX - CONN_LEFT_X - 56));
      // 池里没有「这条连哪颗账号」：逐颗账号摆一列、下面再挂一个全部账号，只会
      // 让人以为还有一堆没连上的账号。只留「全部账号」一个汇点，一眼就是全部连上。
      var poolOnly = connGraphReadOnly();
      var visibleAccounts = poolOnly ? [] : accounts.filter(function (account) { return layer.accountVisible(String(account.uid || '')); });
      var accColor = Object.create(null);
      accounts.forEach(function (account, index) {
        accColor[String(account.uid)] = connAccColor(index);
      });
      // 「全部账号」是汇总节点：单独一个靛蓝，不跟任何一颗真账号撞色；
      // 池模式整张图都是这个色的彩色走线，不再是灰网。
      accColor.all = connAllColor();
      function connAccentOf(uids) {
        if (uids === null) return accColor.all;
        var list = uids || [];
        for (var i = 0; i < list.length; i++) {
          var color = accColor[String(list[i])];
          if (color) return color;
        }
        return '';
      }
      // 节点左侧最多并排三根账号色条：连了哪几颗账号，节点自己就先说一遍。
      function connAccentList(uids) {
        if (uids === null) return [accColor.all];
        var list = uids || [];
        var out = [];
        for (var i = 0; i < list.length && out.length < 3; i++) {
          var color = accColor[String(list[i])];
          if (color) out.push(color);
        }
        return out;
      }
      var accY = Object.create(null);
      visibleAccounts.forEach(function (account, index) { accY[String(account.uid)] = 16 + index * CONN_ACC_STEP; });
      var allY = 16 + visibleAccounts.length * CONN_ACC_STEP + 6;
      // 池里必须留「全部账号」这个汇点：用户在图层里把它藏过也不能让图变成一条线
      // 都没有，那看起来就像连接全丢了。逐条连接在池里也不存在，只留这一个汇点。
      var showAll = connGraphReadOnly() ? true : layer.allVisible();
      var y = 18;
      var nodes = [];
      var order = [];
      var targetOrder = [];
      var frames = [];
      groups.forEach(function (group) {
        var groupKind = group.isTaskGroup ? 'task' : 'workspace';
        var wsShown = layer.nodeVisible(groupKind, group.key, group.label);
        var top = y;
        if (wsShown) {
          var wsUids = connGroupUids(group);
          var groupNode = {
            kind: groupKind, key: String(group.key), owner: String(group.uid || ''), cwd: String(group.cwd || ''),
            label: group.label, uids: wsUids, accent: connAccentOf(wsUids), accents: connAccentList(wsUids),
            y: y, h: CONN_WS_H, group: String(group.key), sessions: group.sessions.length,
          };
          if (group.isTaskGroup) groupNode.ids = (group.ids || []).slice();
          nodes.push(groupNode);
          order.push(connLayerId(groupKind, group.key));
          targetOrder.push(connLayerId(groupKind, group.key));
          y += CONN_WS_H + 2;
        }
        group.sessions.forEach(function (s) {
          var title = String(s.customTitle || s.title || '无标题');
          if (!layer.nodeVisible('session', s.id, title)) return;
          var sessUids = connSessionUids(s, group);
          var node = {
            kind: 'session', key: String(s.id), owner: String(s.user_id || ''), cwd: String(s.cwd || ''),
            label: title, uids: sessUids, explicit: s.__connUids !== undefined, accent: connAccentOf(sessUids), accents: connAccentList(sessUids),
            y: y, h: CONN_ROW_H, group: String(group.key),
          };
          nodes.push(node);
          order.push(connLayerId('session', s.id));
          targetOrder.push(connLayerId('session', s.id));
          y += CONN_ROW_H;
        });
        group.__top = top;
        group.__bottom = Math.max(y, top + 8);
        if (wsShown) {
          frames.push({ key: String(group.key), kind: groupKind, top: top - 4, bottom: group.__bottom + 2, sessions: group.sessions.length });
          y += 8;
        }
      });
      var accOrder = [];
      var nodeBottom = nodes.length ? y + 4 : 18;
      visibleAccounts.forEach(function (account) {
        var uid = String(account.uid || '');
        nodes.push({ kind: 'account', key: uid, label: connGraphUidLabel(uid), uid: uid, y: accY[uid], h: CONN_ACC_H, color: accColor[uid] });
        order.push(connLayerId('account', uid));
        accOrder.push(connLayerId('account', uid));
      });
      if (showAll) {
        nodes.push({ kind: 'account', key: 'all', label: sessTr('全部账号'), uid: 'all', y: allY, h: CONN_ACC_H, color: accColor.all });
        order.push(connLayerId('account', 'all'));
        accOrder.push(connLayerId('account', 'all'));
      }
      // 账号连了几个会话：图例、提示与排序都要用，进图前先数一遍，不进绘制热路径。
      var accCount = Object.create(null);
      var edgeTotal = 0;
      groups.forEach(function (group) {
        group.sessions.forEach(function (s) {
          var uids = connSessionUids(s, group);
          // 页脚报的是真实连接总数，不随视口裁剪或悬停高亮变来变去。
          edgeTotal += uids === null ? 1 : uids.length;
          if (uids === null) { accCount.all = (accCount.all || 0) + 1; return; }
          uids.forEach(function (uid) { accCount[String(uid)] = (accCount[String(uid)] || 0) + 1; });
        });
      });
      var nodeByKey = Object.create(null);
      nodes.forEach(function (node) { nodeByKey[connLayerId(node.kind, node.key)] = node; });
      // 模型边列表：框选命中与批量断开都基于这份完整数据，不依赖视口内渲染的节点 DOM。
      function connModelEdgeId(kind, key, owner, uid) {
        return String(kind || 'session') + '\u0001' + String(key || '') + '\u0001' + String(owner || '') + '\u0001' + String(uid === undefined || uid === null ? '' : uid);
      }
      var edges = [];
      nodes.forEach(function (node) {
        if (node.kind !== 'session') return;
        var ey = node.y + node.h / 2;
        if (node.uids === null) {
          if (!showAll) return;
          edges.push({
            id: connModelEdgeId('session', node.key, node.owner, 'all'),
            kind: 'session', key: node.key, owner: node.owner, cwd: node.cwd, uid: 'all',
            color: accColor.all || '', y0: ey, y1: allY + 14,
          });
          return;
        }
        (node.uids || []).forEach(function (uid) {
          var ty = accY[String(uid)];
          if (ty === undefined) return;
          edges.push({
            id: connModelEdgeId('session', node.key, node.owner, String(uid)),
            kind: 'session', key: node.key, owner: node.owner, cwd: node.cwd, uid: String(uid),
            color: accColor[String(uid)] || '', y0: ey, y1: ty + 14,
          });
        });
      });
      var height = Math.max(nodeBottom, allY + CONN_ACC_H + 8);
      return {
        groups: groups, accounts: accounts, layer: layer, width: width, height: height,
        accX: accX, accY: accY, allY: allY, showAll: showAll, accColor: accColor, accCount: accCount, edgeTotal: edgeTotal, nodeW: nodeW,
        visibleAccounts: visibleAccounts, nodes: nodes, order: order, targetOrder: targetOrder, accOrder: accOrder,
        nodeByKey: nodeByKey, frames: frames, edges: edges,
        edgeHits: [],
      };
    }
    function connEnsureShell(canvas) {
      // 世界层包住连线 Canvas 与节点 SVG：手势期间只对它做合成层变换，落定后再写回矢量变换。
      var world = canvas.querySelector('.wbs-conn-world');
      if (!world) {
        world = document.createElement('div');
        world.className = 'wbs-conn-world';
        canvas.insertBefore(world, canvas.firstChild);
      }
      var cv = world.querySelector('.wbs-conn-edges') || canvas.querySelector('.wbs-conn-edges');
      if (!cv) {
        cv = document.createElement('canvas');
        cv.className = 'wbs-conn-edges';
        cv.id = 'wbs-conn-edges';
        cv.setAttribute('aria-hidden', 'true');
        world.appendChild(cv);
      } else if (cv.parentNode !== world) {
        world.appendChild(cv);
      }
      var svg = world.querySelector('.wbs-conn-svg') || canvas.querySelector('.wbs-conn-svg');
      if (!svg) {
        svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'wbs-conn-svg');
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', '100%');
        svg.setAttribute('aria-hidden', 'true');
        // 世界层四周多铺 CONN_PAD：pad 组把图形原点挪回画布左上角，节点坐标与视图公式不变。
        var padG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        padG.setAttribute('class', 'wbs-conn-pad');
        padG.setAttribute('transform', 'translate(' + CONN_PAD + ' ' + CONN_PAD + ')');
        var stage = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        stage.setAttribute('class', 'wbs-conn-stage');
        stage.setAttribute('id', 'wbs-conn-stage');
        var box = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        box.setAttribute('class', 'wbs-conn-nodes');
        stage.appendChild(box);
        padG.appendChild(stage);
        svg.appendChild(padG);
        world.appendChild(svg);
      } else if (svg.parentNode !== world) {
        world.appendChild(svg);
      }
      // 旧结构没有 pad 组：把 stage 包进去，节点坐标与视图变换公式保持不变。
      var stageEl = svg.querySelector('#wbs-conn-stage');
      if (stageEl && stageEl.parentNode === svg) {
        var padLegacy = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        padLegacy.setAttribute('class', 'wbs-conn-pad');
        padLegacy.setAttribute('transform', 'translate(' + CONN_PAD + ' ' + CONN_PAD + ')');
        svg.appendChild(padLegacy);
        padLegacy.appendChild(stageEl);
      }
      var stageNow = svg.querySelector('#wbs-conn-stage');
      var boxNow = stageNow ? stageNow.querySelector('.wbs-conn-nodes') : null;
      // 确认条长在图里、跟着线走：它自己吞掉点击与滚轮，否则会被当成点空白清掉待确认。
      var confirmBar = canvas.querySelector('#wbs-conn-confirm');
      if (!confirmBar) {
        confirmBar = document.createElement('div');
        confirmBar.className = 'wbs-conn-confirm';
        confirmBar.id = 'wbs-conn-confirm';
        confirmBar.hidden = true;
        ['click', 'pointerdown', 'wheel', 'dblclick'].forEach(function (name) {
          confirmBar.addEventListener(name, function (event) { event.stopPropagation(); });
        });
        confirmBar.addEventListener('click', function (event) {
          var btn = event.target && event.target.closest ? event.target.closest('button') : null;
          if (!btn) return;
          if (btn.id === 'wbs-conn-ok') { connGraphApply(); return; }
          if (btn.id === 'wbs-conn-cancel') { connGraphCancelPick(); }
        });
        canvas.appendChild(confirmBar);
      }
      // 选中工具条：选中会话或工作区才出现，删除与取消选择都在这里。
      var selBar = canvas.querySelector('#wbs-conn-selbar');
      if (!selBar) {
        selBar = document.createElement('div');
        selBar.className = 'wbs-conn-selbar';
        selBar.id = 'wbs-conn-selbar';
        selBar.hidden = true;
        ['click', 'pointerdown', 'wheel', 'dblclick'].forEach(function (name) {
          selBar.addEventListener(name, function (event) { event.stopPropagation(); });
        });
        selBar.addEventListener('click', function (event) {
          var btn = event.target && event.target.closest ? event.target.closest('[data-conn-sel]') : null;
          if (!btn) return;
          if (btn.getAttribute('data-conn-sel') === 'delete') { connDeleteSelected(); return; }
          if (btn.getAttribute('data-conn-sel') === 'disconnect') { connGraphDisconnectSelected(); return; }
          connClearSelection();
          renderConnGraph();
        });
        canvas.appendChild(selBar);
      }
      // 框选覆盖层：绝对定位在画布里，pointer-events 由 CSS 关闭，不参与命中。
      var marqueeEl = canvas.querySelector('#wbs-conn-marquee');
      if (!marqueeEl) {
        marqueeEl = document.createElement('div');
        marqueeEl.className = 'wbs-conn-marquee';
        marqueeEl.id = 'wbs-conn-marquee';
        marqueeEl.hidden = true;
        marqueeEl.setAttribute('aria-hidden', 'true');
        canvas.appendChild(marqueeEl);
      }
      connRefs.canvas = canvas;
      connRefs.world = world;
      connRefs.cv = cv;
      connRefs.svg = svg;
      connRefs.stage = stageNow;
      connRefs.box = boxNow;
      connRefs.zoom = document.getElementById('wbs-conn-zoom');
      connZoomTextNode = connRefs.zoom ? connRefs.zoom.firstChild : null;
      connRefs.tip = canvas.querySelector('#wbs-conn-tip');
      connRefs.confirm = confirmBar;
      connRefs.selbar = selBar;
      return { cv: cv, svg: svg };
    }
    function connCanvasSize(cv) {
      var dpr = connMetrics.dpr || Math.min(2, window.devicePixelRatio || 1);
      var w = connMetrics.vw;
      var h = connMetrics.vh;
      if (!w || !h) {
        w = Math.max(1, Math.round((cv.clientWidth || 0) - CONN_PAD * 2));
        h = Math.max(1, Math.round((cv.clientHeight || 0) - CONN_PAD * 2));
      }
      var cw = Math.max(1, w + CONN_PAD * 2);
      var ch = Math.max(1, h + CONN_PAD * 2);
      var bw = Math.round(cw * dpr);
      var bh = Math.round(ch * dpr);
      if (cv.width !== bw || cv.height !== bh) {
        cv.width = bw;
        cv.height = bh;
      }
      return { ctx: cv.getContext('2d'), dpr: dpr, w: w, h: h };
    }
    // 一条从 (x0,y0) 走到 (x1,y1) 的线：在两列之间起弯，控制点固定在列间中段。
    function connPathOn(ctx, x0, y0, x1, y1) {
      var midX = Math.round(x0 + (x1 - x0) * 0.55);
      var midX2 = midX + 36;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.bezierCurveTo(midX, y0, midX2, y1, x1, y1);
    }
    // 焦点对象自己的连线：只算图上真画出来的线（会话到账号），焦点之外一条都不画。
    // 点账号只看它连到哪些会话，点会话只看它连了哪几颗账号，点工作区看这一组会话的线；
    // 工作区节点本身不单独拉线，否则一选中就会凭空多出图里原本没有的线。
    function connFocusEdges(ids) {
      var model = connModel;
      var out = [];
      if (!model) return out;
      var list = typeof ids === 'string' ? [ids] : ids;
      // wanted 按会话 id 记「这条会话哪些线留在焦点里」：null 表示整条会话的线全留，
      // 对象里的键是只留那几颗账号（点账号时不能把这条会话连到别颗账号的线也带出来）。
      var wanted = Object.create(null);
      function wantSession(key, uid) {
        if (Object.prototype.hasOwnProperty.call(wanted, key) && wanted[key] === null) return;
        if (uid === undefined) { wanted[key] = null; return; }
        if (!wanted[key]) wanted[key] = Object.create(null);
        wanted[key][String(uid)] = true;
      }
      list.forEach(function (id) {
        var node = model.nodeByKey[id];
        if (!node) return;
        if (node.kind === 'account') {
          model.nodes.forEach(function (item) {
            if (item.kind !== 'session') return;
            var hit = node.key === 'all' ? item.uids === null : (item.uids || []).indexOf(node.key) >= 0;
            if (hit) wantSession(item.key, node.key === 'all' ? 'all' : node.key);
          });
          return;
        }
        if (node.kind === 'workspace' || node.kind === 'task') {
          model.nodes.forEach(function (item) {
            if (item.kind === 'session' && String(item.group) === String(node.key)) wantSession(item.key);
          });
          return;
        }
        wantSession(node.key);
      });
      model.nodes.forEach(function (node) {
        if (node.kind !== 'session' || !Object.prototype.hasOwnProperty.call(wanted, node.key)) return;
        var allow = wanted[node.key];
        function keep(uid) { return allow === null || !!allow[String(uid)]; }
        var y = node.y + node.h / 2;
        if (node.uids === null) {
          if (!model.showAll || !keep('all')) return;
          out.push({ kind: 'session', key: node.key, owner: node.owner, cwd: node.cwd, uid: 'all', color: model.accColor.all || '', y0: y, y1: model.allY + 14 });
          return;
        }
        (node.uids || []).forEach(function (uid) {
          if (!keep(uid)) return;
          var ty = model.accY[String(uid)];
          if (ty === undefined) return;
          out.push({ kind: 'session', key: node.key, owner: node.owner, cwd: node.cwd, uid: String(uid), color: model.accColor[String(uid)] || '', y0: y, y1: ty + 14 });
        });
      });
      return out;
    }
    function paintConnEdges() {
      connFrame = 0;
      var model = connModel;
      var cv = connRefs.cv && connRefs.cv.isConnected ? connRefs.cv : document.getElementById('wbs-conn-edges');
      if (!model || !cv) return;
      var size = connCanvasSize(cv);
      var ctx = size.ctx;
      var dpr = size.dpr;
      var k = connView.k;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cv.width, cv.height);
      // 世界层从画布左上角外扩 CONN_PAD，绘制平移把图形原点补齐到画布左上角。
      ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * (connView.x + CONN_PAD), dpr * (connView.y + CONN_PAD));
      var hair = 1 / k;
      // 视口在图形坐标里的上下边界（含世界层余量与上下各半屏缓冲），滚出去的线不描。
      var top = (-CONN_PAD - connView.y) / k - size.h * 0.5;
      var bottom = (size.h + CONN_PAD - connView.y) / k + size.h * 0.5;
      var x0 = CONN_LEFT_X + connNodeWidth();
      // 点选优先于悬停：已经选中账号或目标时，鼠标划过别的节点不抢走这一束线；
      // 什么都没选时，悬停谁就只看谁那一束。
      var focusList = connFocusIds();
      if (!focusList.length && connHoverId) focusList = [connHoverId];
      var emphasis = focusList.length > 0;
      // 一条会话一条线：接几个账号就几条，颜色就是账号自己的色。
      // 没焦点时画整张彩色走线；有焦点时只画焦点这一束，其余连线整条藏掉，
      // 线一多也不会糊成一团（以前的淡骨架仍会叠出几十条杂线，看着还是晕）。
      var visible = [];
      model.nodes.forEach(function (node) {
        if (node.kind !== 'session') return;
        if (node.y < top || node.y > bottom) return;
        var y = node.y + node.h / 2;
        if (node.uids === null) {
          if (!model.showAll) return;
          visible.push({ kind: 'session', key: node.key, owner: node.owner, cwd: node.cwd, uid: 'all', color: model.accColor.all || '', y0: y, y1: model.allY + 14 });
          return;
        }
        node.uids.forEach(function (uid) {
          var ty = model.accY[String(uid)];
          if (ty === undefined) return;
          visible.push({ kind: 'session', key: node.key, owner: node.owner, cwd: node.cwd, uid: String(uid), color: model.accColor[String(uid)] || '', y0: y, y1: ty + 14 });
        });
      });
      var shown = emphasis ? connFocusEdges(focusList) : visible;
      // 线条选中独立于节点 focus：即使有焦点边束过滤，选中的线也要继续可见并高亮。
      var selectedEdges = [];
      if (Array.isArray(connEdgeSel) && connEdgeSel.length) {
        var selSet = Object.create(null);
        connEdgeSel.forEach(function (id) { selSet[id] = true; });
        (model.edges || []).forEach(function (edge) {
          var edgeId = edge.id || connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid);
          if (selSet[edgeId]) selectedEdges.push(edge);
        });
      }
      if (selectedEdges.length) {
        var hitList = shown.slice();
        var hitIds = Object.create(null);
        hitList.forEach(function (edge) {
          hitIds[edge.id || connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid)] = true;
        });
        selectedEdges.forEach(function (edge) {
          var edgeId = edge.id || connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid);
          if (!hitIds[edgeId]) { hitIds[edgeId] = true; hitList.push(edge); }
        });
        model.edgeHits = hitList;
      } else {
        model.edgeHits = shown;
      }
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      // 线宽按缩放补偿：100% 时 3.4px（深色底再提一档），缩小时继续加粗到 5.4px。
      var darkTone = connThemeDark();
      var baseWidth = Math.max(darkTone ? 2.4 : 2.2, Math.min(5.4, hair * (darkTone ? 3.4 : 3.2)));
      function fog(list, width, alpha) {
        if (!list.length) return;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = width;
        list.forEach(function (edge) {
          connPathOn(ctx, x0, edge.y0, model.accX, edge.y1);
          ctx.strokeStyle = edge.color || 'rgba(140,146,152,0.95)';
          ctx.stroke();
        });
      }
      if (emphasis) {
        // 焦点态：只画焦点这一束。选中账号看它连到哪些会话，选中会话或工作区看它连了
        // 哪几颗账号；先铺一档同色光晕，再压一层亮实的芯线，其他线一条都不留。
        if (shown.length <= 1600) fog(shown, baseWidth * 3.2, darkTone ? 0.28 : 0.2);
        fog(shown, baseWidth * 1.5, 1);
      } else {
        // 无焦点：线多时跳过光晕（4000 条叠两层会糊成一团），只画彩色芯线；
        // 芯线保持账号色的饱和度，靠透明度略降一档，深色底不会显灰。
        if (visible.length <= 1400) fog(visible, baseWidth * 2.6, darkTone ? 0.22 : 0.14);
        fog(visible, baseWidth, darkTone ? 0.88 : 0.68);
      }
      ctx.globalAlpha = 1;
      // 选中线条：实线加粗加光晕，不用删除警示红，也不画虚线。
      if (selectedEdges.length) {
        ctx.setLineDash([]);
        ctx.globalAlpha = darkTone ? 0.32 : 0.22;
        ctx.lineWidth = baseWidth * 4.4;
        ctx.strokeStyle = '#4d6bfe';
        selectedEdges.forEach(function (edge) {
          connPathOn(ctx, x0, edge.y0, model.accX, edge.y1);
          ctx.stroke();
        });
        ctx.globalAlpha = 1;
        ctx.lineWidth = baseWidth * 2.2;
        selectedEdges.forEach(function (edge) {
          connPathOn(ctx, x0, edge.y0, model.accX, edge.y1);
          ctx.strokeStyle = edge.color || '#4d6bfe';
          ctx.stroke();
        });
        ctx.globalAlpha = 1;
      }
      // 待确认：从选中的会话或工作区走到刚点的账号，先画虚线，确认后才变实线。
      var pending = connGraphPending;
      if (pending && pending.action === 'link') {
        var sources = [];
        if (pending.sources && pending.sources.length) {
          pending.sources.forEach(function (sid) { var sn = model.nodeByKey[sid]; if (sn) sources.push(sn); });
        } else if (connGraphPicked) {
          var sn0 = model.nodeByKey[connLayerId(connGraphPicked.mode, connGraphPicked.key)];
          if (sn0) sources.push(sn0);
        }
        var list = pending.uids !== undefined ? (pending.uids === null ? ['all'] : pending.uids) : (pending.accountUid ? [pending.accountUid] : []);
        if (sources.length && list.length) {
          ctx.setLineDash([6 * hair, 4 * hair]);
          sources.forEach(function (src) {
            var sy = src.y + src.h / 2;
            list.forEach(function (uid) {
              var ty = String(uid) === 'all' ? model.allY : model.accY[String(uid)];
              if (ty === undefined) return;
              connPathOn(ctx, CONN_LEFT_X + connNodeWidth(), sy, model.accX, ty + 14);
              ctx.strokeStyle = model.accColor[String(uid)] || 'rgba(120,126,132,0.95)';
              ctx.lineWidth = baseWidth * 1.6;
              ctx.globalAlpha = 0.98;
              ctx.stroke();
            });
          });
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }
    }
    function connNodeMarkup(model, node, lod, focusIds) {
      var id = connLayerId(node.kind, node.key);
      var pendingLink = connGraphPending && connGraphPending.action === 'link';
      var pendingAccount = pendingLink && node.kind === 'account' &&
        (connGraphPending.uids === null ? node.key === 'all' : (connGraphPending.uids || []).indexOf(String(node.key)) >= 0);
      var pendingTarget = false;
      if (pendingLink && connGraphPending.targets) {
        for (var pi = 0; pi < connGraphPending.targets.length; pi++) {
          var item = connGraphPending.targets[pi];
          if (item.mode === node.kind && String(item.key) === String(node.key)) { pendingTarget = true; break; }
        }
      }
      var picked = pendingTarget || (connGraphPicked && connGraphPicked.mode === node.kind && String(connGraphPicked.key) === String(node.key)) ||
        focusIds.indexOf(id) >= 0 || pendingAccount;
      var dim = !model.layer.nodeRelated(node.kind, node.key);
      var cls = 'wbs-conn-node is-' + node.kind + (picked ? ' is-picked' : '') + (dim ? ' is-dim' : '');
      var attrs = ' data-conn-kind="' + node.kind + '" data-conn-key="' + escAttr(node.key) + '"' +
        ' data-conn-owner="' + escAttr(node.owner || '') + '" data-conn-cwd="' + escAttr(node.cwd || '') + '"' +
        ' data-conn-label="' + escAttr(node.label) + '"' +
        (node.kind === 'task' ? ' data-conn-ids="' + escAttr((node.ids || []).join(',')) + '"' : '') +
        ' data-conn-uids="' + escAttr(node.uids === null ? 'all' : (node.uids || []).join(',')) + '"';
      if (node.kind === 'account') {
        var color = node.color || '#8c9298';
        var accBadge = model.accCount[node.key === 'all' ? 'all' : node.key] || 0;
        var isAll = node.key === 'all';
        var badgeText = String(accBadge);
        // 账号整颗按自己的颜色染：淡底 + 同色描边 + 外圈光晕 + 实心色点，一眼能对上右边那束线。
        // 选中态也用这同一颗颜色：描边与光晕一起加深，不再是全图统一的主题色。
        // fill 写行内样式：CSS 的 .wbs-conn-node rect 会盖掉同名的 presentation 属性。
        // 浅色底用中透明度压住白底，深色底提亮一档，深浅两套主题都不会发灰发暗。
        var accFill = connRgbaTone(color, picked ? 0.22 : 0.11, picked ? 0.32 : 0.17);
        var accStroke = connRgbaTone(color, picked ? 0.94 : 0.50, picked ? 1 : 0.74);
        var accGlow = connRgbaTone(color, 0.42, 0.55);
        return '<g class="' + cls + ' wbs-conn-acc' + (isAll ? ' wbs-conn-all' : '') + '"' + attrs + ' data-conn-uid="' + escAttr(node.key) + '" style="--wbs-conn-glow:' + accGlow + '">' +
          '<rect class="wbs-conn-accbg" x="' + model.accX + '" y="' + node.y + '" width="' + CONN_ACC_W + '" height="' + node.h + '" rx="10"' +
          ' style="fill:' + accFill + ';stroke:' + accStroke + '"/>' +
          '<rect class="wbs-conn-accbar" x="' + (model.accX + 1.5) + '" y="' + (node.y + 4) + '" width="4" height="' + (node.h - 8) + '" rx="2" style="fill:' + color + '"/>' +
          (lod === 'full' ? '<circle class="wbs-conn-accring" cx="' + (model.accX + 18) + '" cy="' + (node.y + node.h / 2) + '" r="8.2" style="stroke:' + connRgbaTone(color, 0.30, 0.44) + '"/>' : '') +
          (lod !== 'block'
            ? (lod === 'full' ? '<circle class="wbs-conn-accdot" cx="' + (model.accX + 18) + '" cy="' + (node.y + node.h / 2) + '" r="4.2" style="fill:' + color + '"/>' : '') +
              '<text class="wbs-conn-label" x="' + (lod === 'full' ? model.accX + 31 : model.accX + 12) + '" y="' + (node.y + node.h / 2) + '">' + esc(connGraphClip(node.label, 14)) + '</text>' +
              (accBadge && lod === 'full'
                ? '<rect class="wbs-conn-badgepill" x="' + (model.accX + CONN_ACC_W - 10 - badgeText.length * 6.2 - 9) + '" y="' + (node.y + node.h / 2 - 7.5) + '" width="' + (badgeText.length * 6.2 + 9) + '" height="15" rx="7.5" style="fill:' + connRgbaTone(color, 0.16, 0.24) + '"/>' +
                  '<text class="wbs-conn-badge" x="' + (model.accX + CONN_ACC_W - 14.5) + '" y="' + (node.y + node.h / 2) + '" text-anchor="end" style="fill:' + color + '">' + accBadge + '</text>'
                : '')
            : '') +
          '</g>';
      }
      var isWs = node.kind === 'workspace' || node.kind === 'task';
      var badge = isWs
        ? (lod === 'full' ? String(node.sessions) : '')
        : (lod === 'full' ? (node.uids === null ? sessTr('全部') : String((node.uids || []).length)) : '');
      // 右边要留出徽标的位置，标题按节点实际宽度截：宁短一点，不压在数字上。
      var room = Math.max(4, Math.floor((connNodeWidth() - (badge ? 40 : 26)) / 11.5));
      var limit = lod === 'block' ? 0 : (badge ? Math.min(room, 16) : Math.min(room, isWs ? 19 : 22));
      // 左边并排的账号色条：平时最多三根，选中时最多六根——连了哪几颗账号，
      // 选中态就是几块对应颜色的色块，不再是一刀切的主题色。
      var accents = node.accents && node.accents.length ? node.accents : (node.accent ? [node.accent] : []);
      var barCount = Math.min(picked ? 6 : 3, accents.length);
      var bars = '';
      if (barCount) {
        var barW = barCount > 1 ? (picked ? 1.9 : 2.1) : 3;
        var barStep = barCount > 1 ? (picked ? 2.7 : 3.1) : 0;
        for (var ai = 0; ai < barCount; ai++) {
          var bx = CONN_LEFT_X + 2 + ai * barStep;
          bars += '<rect class="' + (isWs ? 'wbs-conn-wsbar' : 'wbs-conn-sessbar') + '" x="' + bx + '" y="' + (node.y + 5) + '" width="' + barW + '" height="' + (node.h - 10) + '" rx="1.05" style="fill:' + accents[ai] + '"/>';
        }
      } else {
        bars = '<rect class="' + (isWs ? 'wbs-conn-wsbar' : 'wbs-conn-sessbar') + '" x="' + (CONN_LEFT_X + 1.5) + '" y="' + (node.y + 5) + '" width="3" height="' + (node.h - 10) + '" rx="1.5"/>';
      }
      // 工作区卡片带一层很淡的账号色底：一组会话的头牌，不能和普通会话长得一样。
      var wsTint = isWs && node.accent
        ? ' style="fill:' + connRgbaTone(node.accent, 0.075, 0.14) + ';stroke:' + connRgbaTone(node.accent, 0.30, 0.46) + '"'
        : '';
      var glow = connRgbaTone(node.accent || '#8c9298', 0.38, 0.52);
      return '<g class="' + cls + '"' + attrs + ' style="--wbs-conn-glow:' + glow + '">' +
        '<rect x="' + CONN_LEFT_X + '" y="' + node.y + '" width="' + connNodeWidth() + '" height="' + node.h + '" rx="' + (isWs ? 9 : 8) + '"' + wsTint + '/>' +
        bars +
        (lod !== 'block' ? '<text class="wbs-conn-label' + (isWs ? ' is-ws' : '') + '" x="' + (CONN_LEFT_X + 28) + '" y="' + (node.y + node.h / 2) + '">' + esc(connGraphClip(node.label, limit)) + '</text>' : '') +
        (badge ? '<text class="wbs-conn-badge" x="' + (CONN_LEFT_X + connNodeWidth() - 10) + '" y="' + (node.y + node.h / 2) + '" text-anchor="end">' + esc(badge) + '</text>' : '') +
        '</g>';
    }
    // 只画视口内的节点：200 条会话整列六千米高，全量渲染本来就没意义。
    function connRefreshNodes(force) {
      var model = connModel;
      var canvas = connCanvasEl();
      if (!model || !canvas) return;
      var stage = connViewStage();
      var box = connRefs.box && connRefs.box.isConnected ? connRefs.box : (stage && stage.querySelector('.wbs-conn-nodes'));
      if (!box) return;
      var h = connMetrics.vh || canvas.clientHeight || 600;
      var k = connView.k;
      var lod = connLodLevel(k);
      // 世界层四周多铺 CONN_PAD，节点渲染区间就是这一整块：手势预览怎么平移缩放都在已画好的层里。
      var top = (-CONN_PAD - connView.y) / k - 24;
      var bottom = (h + CONN_PAD - connView.y) / k + 24;
      // 区间按固定步长对齐：缩放时边界一点点外扩不再每帧重建整列节点 DOM。
      var step = 160;
      top = Math.floor(top / step) * step;
      bottom = Math.ceil(bottom / step) * step;
      if (!force && lod === connPainted.lod && top >= connPainted.top && bottom <= connPainted.bottom) return;
      var focusIds = connFocusIds();
      var html = '';
      model.frames.forEach(function (frame) {
        if (frame.bottom < top || frame.top > bottom) return;
        var dim = !model.layer.nodeRelated(frame.kind || 'workspace', frame.key);
        html += '<rect class="wbs-conn-frame' + (dim ? ' is-dim' : '') + '" x="' + (CONN_LEFT_X - 9) + '" y="' + frame.top + '" width="' + (connNodeWidth() + 18) + '" height="' + (frame.bottom - frame.top) + '" rx="13"/>';
      });
      model.nodes.forEach(function (node) {
        if (node.y + node.h < top || node.y > bottom) return;
        html += connNodeMarkup(model, node, lod, focusIds);
      });
      box.innerHTML = html;
      connPainted = { top: top, bottom: bottom, lod: lod };
    }
    // 刷新剪枝：节点或线条被隐藏/过滤/删除后，把已不存在的选择移除。
    function connPruneSelections(model) {
      var m = model;
      if (!m) return;
      var nodeSet = m.nodeByKey || {};
      var focusIds = connFocusIds();
      var keptFocus = focusIds.filter(function (id) { return !!nodeSet[id]; });
      if (keptFocus.length !== focusIds.length) connFocusSet(keptFocus);
      var edgeSet = Object.create(null);
      (m.edges || []).forEach(function (edge) { edgeSet[edge.id] = true; });
      if (Array.isArray(connEdgeSel) && connEdgeSel.length) {
        var keptEdges = connEdgeSel.filter(function (id) { return !!edgeSet[id]; });
        keptEdges = keptEdges.filter(function (id, index) { return keptEdges.indexOf(id) === index; });
        if (keptEdges.length !== connEdgeSel.length) {
          connEdgeSel.length = 0;
          keptEdges.forEach(function (id) { connEdgeSel.push(id); });
        }
      }
    }
    // 框选预览/批量提交时只更新节点高亮类、线条重绘与工具条，不重建整张节点 DOM。
    function connRefreshSelectionVisual() {
      var canvas = connCanvasEl();
      var mask = connGraphMask();
      if (!canvas) return;
      if (!Array.isArray(connEdgeSel)) connEdgeSel = [];
      var focusIds = connFocusIds();
      var model = connModel;
      var nodeEls = canvas.querySelectorAll ? canvas.querySelectorAll('.wbs-conn-node') : null;
      if (nodeEls) {
        Array.prototype.forEach.call(nodeEls, function (el) {
          var kind = el.getAttribute('data-conn-kind');
          var key = el.getAttribute('data-conn-key');
          var id = connLayerId(kind, key);
          el.classList.toggle('is-picked', focusIds.indexOf(id) >= 0);
          if (model && model.layer && typeof model.layer.nodeRelated === 'function') {
            el.classList.toggle('is-dim', !model.layer.nodeRelated(kind, key));
          }
        });
      }
      paintConnEdges();
      if (mask) {
        connRenderSelBar(mask, connSelTargetIds(), connGraphReadOnly());
        if (!connGraphPending) {
          var bar = mask.querySelector('#wbs-conn-confirm');
          if (bar) { bar.hidden = true; bar.innerHTML = ''; }
        }
      }
    }
    function connRetryPendingRender() {
      connRenderRetryTimer = 0;
      if (!connRenderPending) return;
      if (!connGraphOpen()) { connRenderPending = false; return; }
      if (connEdgeBusy || connGestureActive()) {
        connRenderRetryTimer = setBuildTimeout(connRetryPendingRender, 80);
        return;
      }
      connRenderPending = false;
      renderConnGraph();
    }
    function renderConnGraph() {
      var mask = connGraphMask();
      if (!mask || mask.hidden) return;
      // 手势与批量断开任务期间暂停整图重绘，落定或任务结束后的对账再统一刷新。
      if (connEdgeBusy || connGestureActive()) {
        connRenderPending = true;
        if (!connRenderRetryTimer) connRenderRetryTimer = setBuildTimeout(connRetryPendingRender, 80);
        return;
      }
      connRenderPending = false;
      var canvas = mask.querySelector('#wbs-conn-canvas');
      var foot = mask.querySelector('#wbs-conn-foot');
      if (!canvas || !foot) return;
      connMeasureViewport(canvas);
      var readOnly = connGraphReadOnly();
      var model = connBuildModel();
      connModel = model;
      // 切只读后旧线条选择不再适用，清掉后按最新模型重新剪枝。
      if (connLastReadOnly !== null && connLastReadOnly !== readOnly) {
        connGraphPicked = null;
        connGraphPending = null;
        connConfirmBox = { w: 0, h: 0 };
        if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
      }
      connLastReadOnly = readOnly;
      connPruneSelections(model);
      connGraphOrder = model.order;
      connEnsureShell(canvas);
      canvas.classList.toggle('is-block', connLodLevel(connView.k) === 'block');
      // 只读：池开着时所有会话与工作区都在全部账号里，图只用来查看，点击不落规则。
      mask.classList.toggle('is-readonly', readOnly);
      var roBadge = mask.querySelector('#wbs-conn-ro');
      if (roBadge) {
        roBadge.hidden = !readOnly;
        roBadge.title = sessTr('共享会话池开启 所有会话与工作区都连到全部账号 这里只查看');
      }
      var hintHead = mask.querySelector('#wbs-conn-hint-text');
      if (hintHead) hintHead.textContent = sessTr(readOnly
        ? '共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移'
        : '点账号和会话或工作区连线 左键拖动框选 右键拖动平移');
      var hintSep = mask.querySelector('#wbs-conn-hint-sep');
      if (hintSep) hintSep.hidden = readOnly;
      var hintTail = mask.querySelector('#wbs-conn-hint-text2');
      if (hintTail) {
        hintTail.textContent = sessTr('点连线选中连接 再断开连接');
        hintTail.hidden = readOnly;
      }
      // 锚点按各自那一侧的顺序算长度：节点增删后越界就清掉，连选不会截出空区间。
      if (connGraphSelAnchor >= connGraphTargetOrder.length) connGraphSelAnchor = -1;
      if (connGraphAccAnchor >= connGraphAccOrder.length) connGraphAccAnchor = -1;
      // 节点增删后旧锚点越界：清掉，Shift 才不会截出一段空区间。
      renderConnLayers(model.groups, model.accounts);
      connRefreshNodes(true);
      paintConnView(true);
      // 页脚只报数与下一步：连接、断开、取消都长在连线旁边，不用把眼神拉到右下角。
      var links = model.edgeTotal || 0;
      var selSide = connSelectionSide();
      var selIds = connFocusIds();
      var footHtml = '<span class="wbs-conn-foot-text">' + links + ' ' + esc(sessTr('个连接')) + '</span>';
      if (readOnly) {
        // 只读：只有一个关闭入口，没有任何会写规则的确认条。
        footHtml = '<span class="wbs-conn-foot-text">' + links + ' ' + esc(sessTr('个连接')) + ' ' + esc(sessTr('只查看 不能改动')) + '</span>' +
          '<button class="wbs-modal-btn" type="button" id="wbs-conn-cancel">' + esc(sessTr('关闭')) + '</button>';
      } else if (connGraphPending) {
        footHtml = '<span class="wbs-conn-foot-text">' + esc(connPendingHead()) + ' ' + esc(connPendingNote()) + '</span>';
      } else if (selSide === 'account') {
        // 账号选中＝手里拿着「要连到哪几颗」，下一页就是点目标。
        var accSel = connAccSelUids();
        var accText = accSel === null ? sessTr('全部账号')
          : (accSel && accSel.length > 1 ? accSel.length + ' ' + sessTr('个账号') : connGraphUidLabel((accSel || [])[0] || ''));
        footHtml = '<span class="wbs-conn-foot-text">' + esc(sessTr('已选')) + ' ' + esc(accText) + ' ' + esc(sessTr('点会话或工作区连上')) + '</span>';
      } else if (selIds.length) {
        footHtml = '<span class="wbs-conn-foot-text">' + esc(sessTr('已选')) + ' ' + selIds.length + ' ' + esc(sessTr('项')) + ' ' + esc(sessTr('点账号看它的连线')) + '</span>';
      } else {
        footHtml = '<span class="wbs-conn-foot-text">' + links + ' ' + esc(sessTr('个连接')) + ' ' + esc(sessTr('先点账号再点会话或工作区')) + '</span>';
      }
      foot.innerHTML = footHtml;
      var footCancel = foot.querySelector('#wbs-conn-cancel');
      if (footCancel) footCancel.addEventListener('click', function () {
        // 只读视图的取消就是关闭。
        if (readOnly) { closeConnGraph(); return; }
        connGraphCancelPick();
      });
      // 选中的会话与工作区给一个删除入口：选中才出现，Delete 键走同一条路径。
      connRenderSelBar(mask, selIds, readOnly);
      // 两个可点对象分开存：账号侧与目标侧各一套顺序，Shift 连选不会跨侧。
      connGraphTargetOrder = model.targetOrder || [];
      connGraphAccOrder = model.accOrder || [];
      var bar = mask.querySelector('#wbs-conn-confirm');
      if (bar) {
        if (!readOnly && connGraphPending && connGraphPending.anchor) {
          var danger = connGraphPending.action === 'unlink';
          bar.innerHTML = '<span class="wbs-conn-confirm-text">' + esc(connPendingHead()) + '</span>' +
            '<span class="wbs-conn-confirm-note">' + esc(connPendingNote()) + '</span>' +
            '<button class="wbs-modal-btn" type="button" id="wbs-conn-cancel">' + esc(sessTr('取消')) + '</button>' +
            '<button class="wbs-modal-btn primary' + (danger ? ' wbs-modal-danger' : '') + '" type="button" id="wbs-conn-ok">' + esc(sessTr(danger ? '断开' : '连接')) + '</button>';
          bar.hidden = false;
          bar.classList.toggle('is-danger', danger);
          var okBtn = bar.querySelector('#wbs-conn-ok');
          if (okBtn && danger) {
            okBtn.disabled = true;
            setBuildTimeout(function () { if (okBtn.isConnected) okBtn.disabled = false; }, 700);
          }
          connConfirmBox = { w: 0, h: 0 };
        } else {
          bar.hidden = true;
          bar.innerHTML = '';
        }
      }
      connPlaceConfirm();
      connHideTip();
    }
    // 待确认的对象可能有一串：先说清是哪一个，再说要落到哪颗账号。
    function connPendingHead() {
      var pending = connGraphPending;
      if (!pending) return '';
      var count = pending.targets && pending.targets.length ? pending.targets.length : 0;
      if (pending.action === 'unlink') return sessTr('断开') + ' ' + pending.accountLabel;
      if (count > 1) return sessTr('连接') + ' ' + count + ' ' + sessTr('项到') + ' ' + pending.accountLabel;
      return sessTr('连接到') + ' ' + pending.accountLabel;
    }
    function connPendingNote() {
      var pending = connGraphPending;
      if (!pending) return '';
      return sessTr(pending.action === 'unlink' ? '以后切换账号不再同步过去' : '切换账号时会同步过去');
    }
    // 选中的会话与工作区：删除入口只认这一侧，账号没有「删除」这件事。
    function connSelectedTargetNodes() {
      var model = connModel;
      var out = [];
      if (!model) return out;
      connSelTargetIds().forEach(function (id) {
        var node = model.nodeByKey[id];
        if (node) out.push(node);
      });
      return out;
    }
    // 要删的会话 id：会话取自己，工作区取它这一组当前全部会话。
    function connDeleteTargets() {
      var out = [];
      connSelectedTargetNodes().forEach(function (node) {
        if (node.kind === 'session') { out.push(String(node.key)); return; }
        if (node.kind !== 'workspace' && node.kind !== 'task') return;
        var group = null;
        (connModel && connModel.groups || []).forEach(function (item) {
          if (String(item.key) === String(node.key)) group = item;
        });
        if (group) group.sessions.forEach(function (s) { out.push(String(s.id)); });
      });
      return out.filter(function (id, index) { return out.indexOf(id) === index; });
    }
    // 选中才出现的工具条：节点与线条各自独立计数，混合态只给断开线条的入口。
    function connRenderSelBar(mask, selIds) {
      var bar = mask && mask.querySelector('#wbs-conn-selbar');
      if (!bar) return;
      var readOnly = arguments.length > 2 ? arguments[2] : undefined;
      var ids = Array.isArray(selIds) ? selIds : connSelTargetIds();
      var nodes = [];
      var model = connModel;
      if (model) {
        ids.forEach(function (id) {
          if (String(id).indexOf('account:') === 0) return;
          var node = model.nodeByKey[id];
          if (node && (node.kind === 'session' || node.kind === 'workspace' || node.kind === 'task')) nodes.push(node);
        });
      }
      var edgeIds = Array.isArray(connEdgeSel) ? connEdgeSel.slice() : [];
      if (!nodes.length && !edgeIds.length) {
        bar.hidden = true;
        bar.innerHTML = '';
        bar.removeAttribute('data-conn-sel-sig');
        bar.classList.remove('is-busy');
        bar.removeAttribute('aria-busy');
        return;
      }
      var sessionCount = 0;
      var wsCount = 0;
      nodes.forEach(function (node) {
        if (node.kind === 'workspace' || node.kind === 'task') wsCount += 1;
        else if (node.kind === 'session') sessionCount += 1;
      });
      var label;
      if (nodes.length && edgeIds.length) {
        label = sessTr('已选 ' + nodes.length + ' 个节点 ' + edgeIds.length + ' 条连接');
      } else if (edgeIds.length) {
        label = sessTr('已选 ' + edgeIds.length + ' 条连接');
      } else if (wsCount && !sessionCount) {
        label = sessTr('已选 ' + wsCount + ' 个工作区');
      } else if (sessionCount && !wsCount) {
        label = sessTr('已选 ' + sessionCount + ' 个会话');
      } else {
        label = sessTr('已选 ' + nodes.length + ' 项');
      }
      var ro = readOnly === undefined ? connGraphReadOnly() : !!readOnly;
      var disconnectLabel = (edgeIds.length === 1 && !nodes.length)
        ? sessTr('断开连接')
        : sessTr('断开 ' + edgeIds.length + ' 条连接');
      var sig = nodes.map(function (node) { return connLayerId(node.kind, node.key); }).join(',') +
        '|' + edgeIds.join(',') + '|' + (ro ? 'ro' : 'rw') + '|' + (connEdgeBusy ? 'busy' : 'idle');
      if (bar.getAttribute('data-conn-sel-sig') !== sig) {
        bar.setAttribute('data-conn-sel-sig', sig);
        var disabledAttr = connEdgeBusy ? ' disabled aria-disabled="true"' : '';
        var html = '<span class="wbs-conn-selbar-text">' + esc(label) + (ro ? ' ' + esc(sessTr('只读 不能改动')) : '') + '</span>';
        if (!ro) {
          html += '<button class="wbs-modal-btn" type="button" data-conn-sel="clear"' + disabledAttr + '>' + esc(sessTr('取消选择')) + '</button>';
          if (edgeIds.length) {
            html += '<button class="wbs-modal-btn wbs-modal-danger wbs-conn-disconnect-btn" type="button" data-conn-sel="disconnect"' + disabledAttr + '>' + esc(disconnectLabel) + '</button>';
          } else {
            html += '<button class="wbs-modal-btn wbs-modal-danger" type="button" data-conn-sel="delete"' + disabledAttr + '>' + esc(sessTr('删除')) + '</button>';
          }
        }
        bar.innerHTML = html;
      }
      bar.hidden = false;
      bar.classList.toggle('is-busy', !!connEdgeBusy);
      if (connEdgeBusy) bar.setAttribute('aria-busy', 'true');
      else bar.removeAttribute('aria-busy');
    }
    // 删除走会话面板那套两级确认：范围按「当前仍连接」算，断联副本保留。
    // 连接图是全屏遮罩，比删除弹窗高一层，先把图压下去，弹窗关掉再恢复。
    function connDeleteSelected() {
      if (connGraphReadOnly()) return;
      if (connEdgeBusy) return;
      if (connGraphPending) return;
      if (!connSelTargetIds().length) return;
      var ids = connDeleteTargets();
      if (!ids.length) return;
      var mask = connGraphMask();
      var modal = sessionsPane && sessionsPane.querySelector('#wbs-sess-modal');
      if (mask) mask.style.zIndex = '2147483640';
      var restored = false;
      function restore() {
        if (restored) return;
        restored = true;
        if (mask) mask.style.zIndex = '';
        if (connGraphOpen()) {
          connGraphPicked = null;
          connGraphPending = null;
          connConfirmBox = { w: 0, h: 0 };
          if (Array.isArray(connEdgeSel)) connEdgeSel.length = 0;
          loadSyncSettings(true);
          renderConnGraph();
        }
      }
      if (modal && typeof MutationObserver === 'function') {
        var mo = new MutationObserver(function () {
          if (!modal.hidden) return;
          mo.disconnect();
          restore();
        });
        mo.observe(modal, { attributes: true, attributeFilter: ['hidden'] });
      } else if (typeof setBuildTimeout === 'function') {
        setBuildTimeout(restore, 60000);
      }
      openDeleteModal(ids);
    }
    // 取消只是收回手里的对象：不动任何已经生效的连接。
    function connGraphCancelPick() {
      connGraphPending = null;
      connGraphPicked = null;
      connConfirmBox = { w: 0, h: 0 };
      renderConnGraph();
    }
    // 确认条贴着那条待确认的线放：跟着平移缩放走，贴在画布边上但不挡线。
    function connPlaceConfirm() {
      var canvas = connCanvasEl();
      var bar = connRefs.confirm && connRefs.confirm.isConnected ? connRefs.confirm : (canvas && canvas.querySelector('#wbs-conn-confirm'));
      var pending = connGraphPending;
      if (!canvas || !bar) return;
      if (bar.hidden || !pending || !pending.anchor) return;
      var model = connModel;
      if (!model) { bar.hidden = true; return; }
      var k = connView.k;
      var x0 = CONN_LEFT_X + connNodeWidth();
      var gx = x0 + (model.accX - x0) * 0.62;
      var gy = pending.anchor.y0 + (pending.anchor.y1 - pending.anchor.y0) * 0.62;
      if (!connConfirmBox.w || !connConfirmBox.h) {
        connConfirmBox = { w: bar.offsetWidth || 220, h: bar.offsetHeight || 40 };
      }
      var cw = connMetrics.vw || canvas.clientWidth || 0;
      var ch = connMetrics.vh || canvas.clientHeight || 0;
      var left = gx * k + connView.x - connConfirmBox.w / 2;
      var top = gy * k + connView.y - connConfirmBox.h / 2;
      left = Math.max(8, Math.min(Math.max(8, cw - connConfirmBox.w - 8), left));
      top = Math.max(8, Math.min(Math.max(8, ch - connConfirmBox.h - 8), top));
      bar.style.left = Math.round(left) + 'px';
      bar.style.top = Math.round(top) + 'px';
    }
    // 悬停：只画这一个对象的连线，其余靠 Canvas 一次重画，不动任何节点的 class。
    function connGraphHot(target) {
      // 手势期间节点不接指针事件：这里兜底忽略缩放拖动时掠过的 pointerover，落定后再同步。
      if (connGestureActive()) return;
      var canvas = document.getElementById('wbs-conn-canvas');
      if (!canvas) return;
      var node = target && target.closest ? target.closest('.wbs-conn-node') : null;
      var id = node ? connLayerId(node.getAttribute('data-conn-kind'), node.getAttribute('data-conn-key')) : '';
      if (canvas.__wbsHotSig === id) return;
      canvas.__wbsHotSig = id;
      var prev = connHoverId ? canvas.querySelector('.wbs-conn-node.is-lit') : null;
      if (prev) prev.classList.remove('is-lit');
      connHoverId = id;
      if (node) node.classList.add('is-lit');
      paintConnEdges();
      if (node) connShowTip(node, canvas);
      else connHideTip();
    }
    function connShowTip(node, canvas) {
      var model = connModel;
      var tip = document.getElementById('wbs-conn-tip');
      if (!model || !tip) return;
      var kind = node.getAttribute('data-conn-kind');
      var key = node.getAttribute('data-conn-key');
      var target = model.nodeByKey[connLayerId(kind, key)];
      if (!target) return;
      var lines = [];
      if (kind === 'session') {
        var names = target.uids === null ? [sessTr('全部账号')] : (target.uids || []).map(function (uid) { return connGraphUidLabel(String(uid)); });
        lines.push(esc(connGraphClip(target.label, 30)));
        lines.push(esc(names.length ? names.join(' ') : sessTr('没有连接')));
        if (target.explicit) lines.push(esc(sessTr('这一条单独设过 不跟随工作区')));
      } else if (kind === 'workspace' || kind === 'task') {
        lines.push(esc(connGraphClip(target.label, 30)));
        lines.push(esc(String(target.sessions) + ' ' + sessTr('条会话')));
        var wsNames = target.uids === null ? [sessTr('全部账号')] : (target.uids || []).map(function (uid) { return connGraphUidLabel(String(uid)); });
        lines.push(esc(wsNames.length ? wsNames.join(' ') : sessTr('没有连接')));
      } else {
        var count = model.accCount[key === 'all' ? 'all' : key] || 0;
        lines.push(esc(connGraphClip(target.label, 30)));
        lines.push(esc(String(count) + ' ' + sessTr('条会话连到这里')));
      }
      tip.innerHTML = lines.map(function (line, index) {
        return '<div class="wbs-conn-tip-line' + (index === 0 ? ' is-title' : '') + '">' + line + '</div>';
      }).join('');
      tip.hidden = false;
      var rect = canvas.getBoundingClientRect();
      var box = node.getBoundingClientRect();
      var left = box.right - rect.left + 8;
      var top = box.top - rect.top;
      if (left + 220 > rect.width) left = Math.max(4, box.left - rect.left - 228);
      if (top + tip.offsetHeight > rect.height) top = Math.max(4, rect.height - tip.offsetHeight - 4);
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
    }
    function connHideTip() {
      var tip = document.getElementById('wbs-conn-tip');
      if (tip) tip.hidden = true;
    }
    // 连线在 Canvas 上没有 DOM 可点：按几何找最近的线，先框住再用 Path2D 精确判一次。
    function connGraphHitEdge(event) {
      var model = connModel;
      var canvas = document.getElementById('wbs-conn-canvas');
      if (!model || !canvas || !model.edgeHits.length) return null;
      var rect = canvas.getBoundingClientRect();
      var gx = (event.clientX - rect.left - connView.x) / connView.k;
      var gy = (event.clientY - rect.top - connView.y) / connView.k;
      var cv = canvas.querySelector('.wbs-conn-edges');
      if (!cv) return null;
      var kv = connView.k || 1;
      var ctx = cv.getContext('2d');
      if (!ctx) return null;
      var x0 = CONN_LEFT_X + connNodeWidth();
      var x1 = model.accX;
      var tol = Math.max(8, 12 / kv);
      var lo = Math.min(x0, x1) - tol;
      var hi = Math.max(x0, x1) + tol;
      if (gx < lo || gx > hi) return null;
      var candidates = [];
      model.edgeHits.forEach(function (edge) {
        var edgeTol = Math.max(tol, ((edge.weight || 1) * 2.2) / 2);
        var top = Math.min(edge.y0, edge.y1) - edgeTol;
        var bottom = Math.max(edge.y0, edge.y1) + edgeTol;
        if (gy < top || gy > bottom) return;
        candidates.push(edge);
      });
      if (!candidates.length) return null;
      candidates.sort(function (a, b) {
        return Math.abs(a.y1 - a.y0) - Math.abs(b.y1 - b.y0);
      });
      ctx.save();
      // 命中判定在图形坐标里做：点与路径同一套坐标，视图缩放/平移不影响判定。
      // 以前把 ctx 套上视图变换却仍传图形坐标，缩放到 57% 后点线永远落空；
      // 线宽给 10px 屏幕等效，粗线不用像素级对准也能点中。
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      var midX = Math.round(x0 + (x1 - x0) * 0.55);
      var midX2 = midX + 36;
      for (var ci = 0; ci < candidates.length; ci++) {
        var cand = candidates[ci];
        ctx.lineWidth = Math.max(10 / connView.k, (cand.weight || 1) * 2.2);
        var path = new Path2D();
        path.moveTo(x0, cand.y0);
        path.bezierCurveTo(midX, cand.y0, midX2, cand.y1, x1, cand.y1);
        if (ctx.isPointInStroke(path, gx, gy)) {
          ctx.restore();
          return cand;
        }
      }
      ctx.restore();
      return null;
    }
    // 手里选中的是哪一侧：两侧永远只有一侧有选中，账号与目标不混选。
    function connSelectionSide() {
      var ids = connFocusIds();
      if (!ids.length) return '';
      return ids[0].indexOf('account:') === 0 ? 'account' : 'target';
    }
    function connSelTargetIds() {
      return connFocusIds().filter(function (id) { return id.indexOf('account:') !== 0; });
    }
    function connTargetOf(node) {
      var target = {
        mode: node.kind, key: String(node.key), uid: String(node.owner || ''), cwd: String(node.cwd || ''),
        label: String(node.label || ''), uids: node.uids,
      };
      if (node.kind === 'task') target.ids = (node.ids || []).slice();
      return target;
    }
    // 任务组节点把整组会话 id 挂在 data-conn-ids 上：点击连线走 mode=task 整组落规则。
    function connNodeTaskIds(node) {
      var raw = node && node.getAttribute ? String(node.getAttribute('data-conn-ids') || '') : '';
      return raw ? raw.split(',').filter(Boolean) : undefined;
    }
    // 这次要落规则的目标：待确认里记着的一串、手里拿的那一个、或目标侧的多选。
    function connPendingTargets() {
      var pending = connGraphPending;
      if (pending && pending.targets && pending.targets.length) return pending.targets;
      if (connGraphPicked && connGraphPicked.mode !== 'account') return [connGraphPicked];
      var out = [];
      connSelTargetIds().forEach(function (id) {
        var node = connModel && connModel.nodeByKey[id];
        if (node) out.push(connTargetOf(node));
      });
      return out;
    }
    // 虚线从目标节点走到那颗账号；确认条就贴在这段线的中间。
    function connLinkAnchor(target, uid) {
      var model = connModel;
      var node = model && target ? model.nodeByKey[connLayerId(target.mode, target.key)] : null;
      var y0 = node ? node.y + node.h / 2 : 0;
      var ty = model && model.accY[String(uid)];
      var y1 = uid === 'all' ? (model ? model.allY + 14 : y0) : (ty === undefined ? y0 : ty + 14);
      return { y0: y0, y1: y1 };
    }
    // 账号侧选中了哪几颗：连线只从这一侧发起，未选账号时点击一律只查看。
    function connAccSelIds() {
      return connFocusIds().filter(function (id) { return id.indexOf('account:') === 0; });
    }
    function connAccSelUids() {
      var ids = connAccSelIds();
      if (!ids.length) return undefined;
      var out = [];
      for (var i = 0; i < ids.length; i++) {
        var uid = ids[i].slice('account:'.length);
        if (uid === 'all') return null;
        out.push(uid);
      }
      return out;
    }
    function connAccSelLabel(uids) {
      if (uids === null) return sessTr('全部账号');
      if (!uids || !uids.length) return '';
      var label = connGraphUidLabel(uids[0]);
      return uids.length > 1 ? label + ' +' + (uids.length - 1) : label;
    }
    // 稳定线条 id：目标 kind、key、owner 与账号 uid 组合，不依赖绘制顺序。
    function connEdgeIdOf(kind, key, owner, uid) {
      return String(kind || 'session') + '\u0001' + String(key || '') + '\u0001' +
        String(owner || '') + '\u0001' + String(uid === undefined || uid === null ? '' : uid);
    }
    function connClearSelection() {
      connFocusSet([]);
      if (typeof connEdgeSel === 'undefined' || !Array.isArray(connEdgeSel)) connEdgeSel = [];
      connEdgeSel.length = 0;
      connLayerSelAnchor = -1;
      connGraphSelAnchor = -1;
      connGraphAccAnchor = -1;
      connGraphPicked = null;
      connGraphPending = null;
      connConfirmBox = { w: 0, h: 0 };
    }
    function connSelectedEdgeInfos() {
      var out = [];
      if (typeof connEdgeSel === 'undefined' || !Array.isArray(connEdgeSel) || !connEdgeSel.length) return out;
      var model = connModel;
      if (!model) return out;
      var byId = Object.create(null);
      function remember(list) {
        (list || []).forEach(function (edge) {
          if (!edge) return;
          var id = edge.id || connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid);
          if (!byId[id]) byId[id] = edge;
        });
      }
      remember(model.edges);
      remember(model.edgeHits);
      connEdgeSel.forEach(function (id) {
        if (byId[id]) out.push(byId[id]);
      });
      return out;
    }
    function connCleanErrorText(error) {
      var raw = error && error.message !== undefined ? String(error.message) : String(error || '');
      var line = raw.split('\n')[0] || '';
      line = line.replace(/^\s*Error:\s*/i, '').trim();
      if (line.length > 120) line = line.slice(0, 120);
      return line;
    }
    // 同一目标的选中线条按当前有效名单或显式名单减去所有选中账号；全部账号或删空则整条断开。
    function connDisconnectRestForGroup(g) {
      var selected = (g.uids || []).map(String);
      if (selected.indexOf('all') >= 0) return { enabled: false, uids: null };
      var explicit;
      if (g.mode === 'session') explicit = connGraphSessionExplicit({ id: g.key, user_id: g.owner || '' });
      else if (g.mode === 'workspace') explicit = connGraphWorkspaceExplicit(g.key);
      else explicit = undefined;
      var base;
      if (explicit === null) {
        base = null;
      } else if (Array.isArray(explicit)) {
        base = explicit.map(String);
      } else {
        var nodeId = connLayerId(g.mode, g.key);
        var node = connModel && connModel.nodeByKey ? connModel.nodeByKey[nodeId] : null;
        var effective;
        if (typeof syncTargetUidsFor === 'function') {
          effective = syncTargetUidsFor(g.mode, g.key, g.owner || '', g.cwd || '');
        }
        if (Array.isArray(effective)) base = effective.map(String);
        else if (node && Array.isArray(node.uids)) base = node.uids.map(String);
        else base = null;
      }
      var rest;
      if (base === null) {
        var accounts = typeof syncSettingsAccounts === 'function' ? syncSettingsAccounts() : [];
        rest = accounts.map(function (account) { return String(account.uid); })
          .filter(function (uid) { return selected.indexOf(uid) < 0; });
      } else {
        rest = base.filter(function (uid) { return selected.indexOf(String(uid)) < 0; });
      }
      rest = rest.filter(function (uid, index) { return rest.indexOf(uid) === index; });
      if (!rest.length) return { enabled: false, uids: null };
      return { enabled: true, uids: rest };
    }
    function connGraphDisconnectSelected() {
      if (connGraphReadOnly()) return;
      if (typeof connEdgeBusy === 'undefined') connEdgeBusy = false;
      if (connEdgeBusy) return;
      if (typeof connEdgeSel === 'undefined' || !Array.isArray(connEdgeSel)) connEdgeSel = [];
      if (!connEdgeSel.length) return;
      var edges = connSelectedEdgeInfos();
      if (!edges.length) {
        connEdgeSel.length = 0;
        renderConnGraph();
        return;
      }
      var totalSelected = edges.length;
      var groups = [];
      var groupMap = Object.create(null);
      edges.forEach(function (edge) {
        var mode = edge.kind === 'workspace' ? 'workspace' : (edge.kind === 'task' ? 'task' : 'session');
        var gid = mode + '\u0001' + String(edge.key || '') + '\u0001' + String(edge.owner || '');
        var g = groupMap[gid];
        if (!g) {
          g = groupMap[gid] = {
            mode: mode, key: String(edge.key || ''), owner: String(edge.owner || ''),
            cwd: String(edge.cwd || ''), label: String(edge.label || ''), edgeIds: [], uids: [],
          };
          groups.push(g);
        }
        var eid = edge.id || connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid);
        if (g.edgeIds.indexOf(eid) < 0) g.edgeIds.push(eid);
        var uid = String(edge.uid);
        if (g.uids.indexOf(uid) < 0) g.uids.push(uid);
      });
      // 工作区项在前会话项在后，不同目标顺序执行，避免同一目标并发覆盖。
      groups.sort(function (a, b) { return (a.mode === 'workspace' ? 0 : 1) - (b.mode === 'workspace' ? 0 : 1); });
      connEdgeBusy = true;
      // 提交瞬间同时清空同批目标节点选择，避免第二次 Delete 变成删除会话。
      connFocusSet([]);
      connLayerSelAnchor = -1;
      connGraphSelAnchor = -1;
      connGraphAccAnchor = -1;
      connGraphPicked = null;
      connGraphPending = null;
      connConfirmBox = { w: 0, h: 0 };
      if (typeof connRefreshSelectionVisual === 'function') connRefreshSelectionVisual();
      var failedEdgeIds = [];
      var errors = [];
      var chain = Promise.resolve();
      groups.forEach(function (g) {
        chain = chain.then(function () {
          var restInfo;
          try {
            restInfo = connDisconnectRestForGroup(g);
          } catch (error) {
            failedEdgeIds = failedEdgeIds.concat(g.edgeIds);
            var preText = connCleanErrorText(error);
            if (preText) errors.push(preText);
            return;
          }
          var ctx = { mode: g.mode, key: g.key, uid: g.owner || '', cwd: g.cwd || '', label: g.label || '' };
          var errorText = '';
          var opts = { quiet: true, onError: function (error) { errorText = connCleanErrorText(error); } };
          var request;
          try {
            request = submitSessConnection(ctx, restInfo.enabled, restInfo.enabled ? restInfo.uids : null, opts);
          } catch (error) {
            errorText = connCleanErrorText(error);
            request = null;
          }
          return Promise.resolve(request).then(function (result) {
            if (result) return;
            failedEdgeIds = failedEdgeIds.concat(g.edgeIds);
            if (errorText) errors.push(errorText);
          }, function (error) {
            failedEdgeIds = failedEdgeIds.concat(g.edgeIds);
            var text = connCleanErrorText(error);
            if (text) errors.push(text);
          });
        });
      });
      chain.then(function () {
        sessionsState.syncSettingsAt = 0;
        if (typeof renderSessions === 'function') renderSessions();
        var refresh = null;
        try {
          if (typeof loadSyncSettings === 'function') refresh = loadSyncSettings(true);
        } catch (_) { refresh = null; }
        var sessionRefresh = null;
        try {
          if (typeof loadSessions === 'function') sessionRefresh = loadSessions();
        } catch (_) { sessionRefresh = null; }
        return Promise.all([
          Promise.resolve(refresh).catch(function () {}),
          Promise.resolve(sessionRefresh).catch(function () {}),
        ]);
      }).then(function () {
        // 手势（例如任务期间仍可继续的平移）结束后再对账并重绘。
        function finalizeDisconnect() {
          if (typeof connGraphOpen === 'function' && connGraphOpen() &&
              typeof connGestureActive === 'function' && connGestureActive()) {
            if (typeof setBuildTimeout === 'function') setBuildTimeout(finalizeDisconnect, 60);
            else setTimeout(finalizeDisconnect, 60);
            return;
          }
          // 按最新设置对账：失败但仍存在的线条保留选中可重试，超时后发现已不存在的按断开处理。
          var uniqueFailed = failedEdgeIds.filter(function (id, index) { return failedEdgeIds.indexOf(id) === index; });
          if (!Array.isArray(connEdgeSel)) connEdgeSel = [];
          connEdgeSel.length = 0;
          uniqueFailed.forEach(function (id) { connEdgeSel.push(id); });
          connEdgeBusy = false;
          renderConnGraph();
          var remain = Array.isArray(connEdgeSel) ? connEdgeSel.length : 0;
          var done = Math.max(0, totalSelected - remain);
          var message;
          if (remain === 0) {
            message = sessTr('已断开 ' + done + ' 条连接');
          } else if (done === 0) {
            message = sessTr('断开 ' + remain + ' 条连接失败');
          } else {
            message = sessTr('已断开 ' + done + ' 条连接 ' + remain + ' 条失败');
          }
          var reason = errors.filter(Boolean)[0] || '';
          if (remain > 0 && reason) message += ' ' + sessTr(reason);
          toast(message, remain > 0, root);
        }
        finalizeDisconnect();
      }).catch(function (error) {
        connEdgeBusy = false;
        if (!Array.isArray(connEdgeSel)) connEdgeSel = [];
        connEdgeSel.length = 0;
        failedEdgeIds.filter(function (id, index) { return failedEdgeIds.indexOf(id) === index; })
          .forEach(function (id) { connEdgeSel.push(id); });
        renderConnGraph();
        toast(sessTr('断开连接失败 ' + connCleanErrorText(error)), true, root);
      });
    }
    function connGraphClick(event) {
      if (typeof connEdgeBusy === 'undefined') connEdgeBusy = false;
      if (connEdgeBusy) return;
      // 拖动/平移结束后的补发 click 不算选择；捕获监听已先吞过一次，这里兜底顺序差异。
      if ((typeof connSuppressClick !== 'undefined' && connSuppressClick) ||
          (typeof connPanMoved !== 'undefined' && connPanMoved)) {
        connSuppressClick = false;
        connPanMoved = false;
        return;
      }
      if (typeof connMarquee !== 'undefined' && connMarquee) return;
      if (typeof connPan !== 'undefined' && connPan && connPan.moved) return;
      if (typeof connEdgeSel === 'undefined' || !Array.isArray(connEdgeSel)) connEdgeSel = [];
      var target = event.target;
      var readOnly = connGraphReadOnly();
      var multi = !!(event.ctrlKey || event.metaKey);
      var range = !!event.shiftKey;
      var onNode = target && target.closest ? target.closest('[data-conn-kind]') : null;
      var edge = onNode ? null : connGraphHitEdge(event);
      if (edge) {
        // 点击线条只进入线条选中集合，不立即发请求，也不走会话删除弹窗。
        var edgeId = connEdgeIdOf(edge.kind, edge.key, edge.owner, edge.uid);
        connFocusSet([]);
        connLayerSelAnchor = -1;
        connGraphSelAnchor = -1;
        connGraphAccAnchor = -1;
        connGraphPicked = null;
        connGraphPending = null;
        connConfirmBox = { w: 0, h: 0 };
        if (multi || range) {
          var edgeAt = connEdgeSel.indexOf(edgeId);
          if (edgeAt >= 0) connEdgeSel.splice(edgeAt, 1);
          else connEdgeSel.push(edgeId);
        } else {
          connEdgeSel.length = 0;
          connEdgeSel.push(edgeId);
        }
        renderConnGraph();
        return;
      }
      if (!onNode) {
        // 点空白＝取消选择，也收回手里的待确认对象。
        if (connFocusIds().length || connEdgeSel.length || connGraphPicked || connGraphPending) {
          connClearSelection();
          renderConnGraph();
        }
        return;
      }
      // 点节点会清掉线条选中，节点与线条选择互不混在一起。
      if (connEdgeSel.length) connEdgeSel.length = 0;
      var kind = onNode.getAttribute('data-conn-kind');
      var key = onNode.getAttribute('data-conn-key');
      var id = connLayerId(kind, key);
      var onAccount = kind === 'account';
      var side = onAccount ? 'account' : 'target';
      var held = connSelectionSide();
      // Ctrl 加减、Shift 连选只改「看哪几个」，不写任何规则，只读视图也允许。
      // 账号侧与目标侧不混选：手里已经选了一侧，另一侧再来多选直接忽略。
      // 例外是「账号已选中、Ctrl 点目标」：这就是把第二个会话追加到同一批确认里。
      var appendTarget = !readOnly && held === 'account' && side === 'target';
      if ((multi || range) && !appendTarget) {
        if (held && held !== side) return;
        var sideOrder = side === 'account' ? connGraphAccOrder : connGraphTargetOrder;
        if (!sideOrder.length) sideOrder = connGraphOrder;
        var sideAnchor = side === 'account' ? connGraphAccAnchor : connGraphSelAnchor;
        var selIndex = sideOrder.indexOf(id);
        if (range && sideAnchor >= 0 && selIndex >= 0) connFocusRange(sideOrder, sideAnchor, selIndex);
        else connFocusToggle(id);
        if (selIndex >= 0) {
          if (side === 'account') connGraphAccAnchor = selIndex; else connGraphSelAnchor = selIndex;
        }
        connLayerSelAnchor = -1;
        connGraphPicked = null;
        connGraphPending = null;
        renderConnGraph();
        return;
      }
      // 账号已选中时 Ctrl 点目标：往同一批确认里加减一个目标，不另起一次选择。
      // 不带 Ctrl 的目标点击要走正常的「账号 + 目标 = 连线」，不能被这里截走。
      if (appendTarget && (multi || range)) {
        var appendTargetNode = {
          mode: kind, key: key, uid: onNode.getAttribute('data-conn-owner') || '',
          cwd: onNode.getAttribute('data-conn-cwd') || '', label: onNode.getAttribute('data-conn-label') || '',
          uids: (function () {
            var raw = onNode.getAttribute('data-conn-uids') || '';
            return raw === 'all' ? null : raw.split(',').filter(Boolean);
          })(),
        };
        if (kind === 'task') appendTargetNode.ids = connNodeTaskIds(onNode);
        if (connGraphPending && connGraphPending.action === 'link') {
          var batch = (connGraphPending.targets || []).slice();
          var hitAt = -1;
          for (var bi = 0; bi < batch.length; bi++) {
            if (batch[bi].mode === kind && String(batch[bi].key) === String(key)) { hitAt = bi; break; }
          }
          if (hitAt >= 0) batch.splice(hitAt, 1); else batch.push(appendTargetNode);
          if (batch.length) {
            connGraphPending.targets = batch;
            connGraphPending.sources = batch.map(function (item) { return connLayerId(item.mode, item.key); });
            connGraphPending.anchor = connLinkAnchor(batch[0], connGraphPending.accountUid);
          } else {
            connGraphPending = null;
          }
        } else {
          // 还没进入确认：先记成目标侧选中，下一次点目标时一起落进同一批。
          connFocusToggle(id);
        }
        connGraphPicked = null;
        renderConnGraph();
        return;
      }
      if (readOnly) {
        connFocusOnly(id);
        if (onAccount) { connGraphAccAnchor = connGraphAccOrder.indexOf(id); connGraphSelAnchor = -1; }
        else { connGraphSelAnchor = connGraphTargetOrder.indexOf(id); connGraphAccAnchor = -1; }
        connGraphPicked = null;
        connGraphPending = null;
        connConfirmBox = { w: 0, h: 0 };
        renderConnGraph();
        return;
      }
      if (onAccount) {
        var uid = String(onNode.getAttribute('data-conn-uid') || '');
        // 先把会话或工作区选好，再点账号：这颗账号就是这批目标要连的对象。
        // 连点账号会累加，确认条只报「第一颗 +N」；不这样处理的话，先点会话
        // 再点账号会把手里那批目标丢掉，看起来像没反应。
        var pendingTargets = connPendingTargets();
        if (pendingTargets.length) {
          var nextUids;
          if (uid === 'all') nextUids = null;
          else {
            // 第一次点账号时以目标自己的名单为底：会话本来连了哪几颗就接着往上加；
            // 已经在确认里时以这次确认的名单为底，连点第二颗不会把第一颗丢掉。
            var baseUids;
            var heldPending = connGraphPending && connGraphPending.action === 'link' &&
              connGraphPending.accKey && Array.isArray(connGraphPending.uids);
            if (heldPending) baseUids = connGraphPending.uids.slice();
            else if (pendingTargets.length === 1 && Array.isArray(pendingTargets[0].uids)) baseUids = pendingTargets[0].uids.slice();
            else baseUids = [];
            nextUids = baseUids;
            if (nextUids.indexOf(uid) < 0) nextUids.push(uid);
          }
          var nextLabel = nextUids === null
            ? connGraphUidLabel('all')
            : connGraphUidLabel(nextUids[0] || uid);
          if (nextUids && nextUids.length > 1) nextLabel += ' +' + (nextUids.length - 1);
          var nextAccKey = nextUids === null ? 'all' : nextUids.join(',');
          connGraphPending = {
            action: 'link', uids: nextUids, accKey: nextAccKey,
            accountUid: uid === 'all' ? 'all' : uid,
            accountLabel: nextLabel,
            targets: pendingTargets,
            sources: pendingTargets.map(function (item) { return connLayerId(item.mode, item.key); }),
            anchor: connLinkAnchor(pendingTargets[0], uid),
          };
          connGraphPicked = pendingTargets.length === 1 ? pendingTargets[0] : null;
          connFocusOnly(id);
          connGraphAccAnchor = connGraphAccOrder.indexOf(id);
          connGraphSelAnchor = -1;
          connLayerSelAnchor = -1;
          renderConnGraph();
          return;
        }
        // 账号只改选中：一颗颗点亮，目标侧再来一下才连线。
        var againAcc = held === 'account' && connFocusIds().length === 1 && connFocusIds()[0] === id;
        if (againAcc) connFocusSet([]);
        else connFocusOnly(id);
        connGraphAccAnchor = connGraphAccOrder.indexOf(id);
        connGraphSelAnchor = -1;
        connLayerSelAnchor = -1;
        connGraphPicked = againAcc ? null : { mode: 'account', key: uid, uid: uid, label: connGraphUidLabel(uid), uids: null };
        connGraphPending = null;
        renderConnGraph();
        return;
      }
      var label = onNode.getAttribute('data-conn-label') || '';
      var rawUids = onNode.getAttribute('data-conn-uids') || '';
      var uids = rawUids === 'all' ? null : rawUids.split(',').filter(Boolean);
      var pickedTarget = {
        mode: kind, key: key, uid: onNode.getAttribute('data-conn-owner') || '',
        cwd: onNode.getAttribute('data-conn-cwd') || '', label: label, uids: uids,
      };
      if (kind === 'task') pickedTarget.ids = connNodeTaskIds(onNode);
      // 账号侧有选中：这就是「连线」的那一下，选中几颗账号就连上几颗。
      // 目标保持账号的选中不动，确认后可以接着 Ctrl 点下一个会话。
      var accUids = connAccSelUids();
      if (accUids !== undefined) {
        var accKey = accUids === null ? 'all' : accUids.join(',');
        var keep = connGraphPending && connGraphPending.action === 'link' && connGraphPending.accKey === accKey
          ? (connGraphPending.targets || []).slice()
          : [];
        var hitAt = -1;
        for (var i = 0; i < keep.length; i++) {
          if (keep[i].mode === kind && String(keep[i].key) === String(key)) { hitAt = i; break; }
        }
        // 已选中的目标再左击一次：从待确认里摘掉，取消选中；摘空后只保留账号侧的选中。
        if (hitAt >= 0) {
          keep.splice(hitAt, 1);
          if (!keep.length) {
            connGraphPicked = null;
            connGraphPending = null;
            connGraphSelAnchor = -1;
            renderConnGraph();
            return;
          }
        } else {
          keep.push(pickedTarget);
        }
        var firstAcc = accUids === null ? 'all' : accUids[0];
        connGraphPicked = keep.length === 1 ? keep[0] : null;
        connGraphPending = {
          action: 'link', uids: accUids, accKey: accKey,
          accountUid: firstAcc, accountLabel: connAccSelLabel(accUids),
          targets: keep,
          sources: keep.map(function (item) { return connLayerId(item.mode, item.key); }),
          anchor: connLinkAnchor(keep[0] || pickedTarget, firstAcc),
        };
        renderConnGraph();
        return;
      }
      // 没选账号：点会话或工作区只是看它连到哪；已选中后再点一次取消选中。
      var focusNow = connFocusIds();
      var sameFocus = focusNow.length === 1 && focusNow[0] === id;
      var again = !!((connGraphPicked && connGraphPicked.mode === kind && String(connGraphPicked.key) === String(key)) || sameFocus);
      connGraphPicked = again ? null : pickedTarget;
      connGraphPending = null;
      if (again) {
        connFocusSet([]);
        connGraphSelAnchor = -1;
        connGraphAccAnchor = -1;
      } else {
        connFocusOnly(id);
        connGraphSelAnchor = connGraphTargetOrder.indexOf(id);
        connGraphAccAnchor = -1;
      }
      renderConnGraph();
    }
    function connGraphApply() {
      if (connGraphReadOnly()) return;
      if (typeof connEdgeBusy !== 'undefined' && connEdgeBusy) return;
      var pending = connGraphPending;
      if (!pending || pending.action !== 'link') return;
      var list = pending.targets && pending.targets.length ? pending.targets : (connGraphPicked ? [connGraphPicked] : []);
      if (!list.length) return;
      var add = pending.uids;
      // 每一行按自己现有的名单合并：多选里的会话各自保有原本的账号。
      var task = Promise.all(list.map(function (item) {
        var next;
        if (add === null) next = null;
        // 原本不限账号（继承全部账号）的会话，点了具体账号连线就是收窄成这批账号；
        // 以前跟着写成 null，名单看起来没生效，用户选了账号等于白选。
        else if (item.uids === null) next = add.slice();
        else {
          var base = Array.isArray(item.uids) ? item.uids.slice() : [];
          (add || []).forEach(function (uid) { if (base.indexOf(String(uid)) < 0) base.push(String(uid)); });
          next = base;
        }
        return submitSessConnection(item, true, next, { quiet: true });
      })).then(function (results) {
        // 多选批量连接只在全部请求收尾后统一 toast 并刷新一次，避免 N 次重复提示与全量重载。
        var okCount = results.filter(Boolean).length;
        var failed = results.length - okCount;
        if (okCount) sessionsState.syncSettingsSerial = (sessionsState.syncSettingsSerial || 0) + 1;
        sessionsState.syncSettingsAt = 0;
        renderSessions();
        loadSyncSettings(true);
        loadSessions();
        if (okCount) toast(sessTr('已连接 ' + okCount + ' 项 切换账号时会同步过去'), false, root);
        if (failed) toast(sessTr('有 ' + failed + ' 项连接失败'), true, root);
        return results;
      });
      connGraphPending = null;
      connGraphPicked = null;
      Promise.resolve(task).then(function (result) {
        if (!result) return;
        renderConnGraph();
      });
    }
    function wireSessPop() {
      var pop = sessPopEl();
      if (!pop) return;
      var apply = pop.querySelector('#wbs-sess-pop-apply');
      if (apply) apply.addEventListener('click', applySessPop);
      var disconnect = pop.querySelector('#wbs-sess-pop-disconnect');
      if (disconnect) disconnect.addEventListener('click', disconnectSessPop);
      var cancel = pop.querySelector('#wbs-sess-pop-cancel');
      if (cancel) cancel.addEventListener('click', function () { closeSessPop(true); });
      pop.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closeSessPop(true);
      });
      // 点外收起：捕获阶段挂在 document，面板里任何位置点击都能收到。
      listen(document, 'pointerdown', function (event) {
        var target = event && event.target;
        if (!sessPopPopOpen || !target || !target.closest) return;
        if (target.closest('#wbs-sess-pop') || target.closest('[data-sess-part="row-link"]') || target.closest('#wbs-sess-targets-btn')) return;
        closeSessPop(false);
      }, true);
      listen(window, 'resize', function () { closeSessPop(false); });
    }
    function renderSyncSettings() {
      if (!sessionsPane) return;
      var settings = sessionsState.syncSettings;
      // 还没读到过设置：下拉停在「关闭」但禁用，旁边标明读取中，不能画成用户选了关闭。
      var loading = !settings;
      var busy = !!(sessionsState.syncModeBusy || sessionsState.sharedPoolBusy || sessionsState.syncSettingsBusy);
      var mode = sessionsState.syncModePending || syncSettingsMode();
      // 三档是切换按钮：选中态用 aria-pressed + is-on，禁用只置灰不移位。
      var seg = sessionsPane.querySelector('#wbs-sess-mode-seg');
      if (seg) {
        var poolSupportedNow = syncSettingsPoolSupported();
        Array.prototype.forEach.call(seg.querySelectorAll('.wbs-sess-seg-btn'), function (btn) {
          var btnMode = String(btn.getAttribute('data-mode') || 'off');
          var active = !loading && btnMode === mode;
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
          if (active) btn.classList.add('active'); else btn.classList.remove('active');
          var unavailable = btnMode === 'pool' && !loading && !poolSupportedNow;
          btn.hidden = !!unavailable;
          btn.disabled = loading || busy || unavailable;
          btn.setAttribute('aria-busy', busy ? 'true' : 'false');
        });
      }
      var targetsWrap = sessionsPane.querySelector('#wbs-sess-targetswrap');
      if (targetsWrap) targetsWrap.hidden = loading || mode !== 'session';
      var targetsBtn = sessionsPane.querySelector('#wbs-sess-targets-btn');
      if (targetsBtn) {
        var defaultUids = syncDefaultTargetUids();
        var count = defaultUids === null ? syncSettingsAccounts().length : defaultUids.length;
        // 只换文字标签，按钮里的箭头图标要留着：它是「点开有浮层」的唯一线索。
        var targetsLabel = targetsBtn.querySelector('.wbs-sess-targets-label') || targetsBtn;
        var targetsText = defaultUids === null
          ? sessTr('全部账号')
          : (count ? sessTr('目标账号') + ' ' + count : sessTr('未选账号'));
        // 文字没变就不写：连接图开着时每 1.2 秒读一次设置，替换文本节点会白白触发宿主 DOM 观察者。
        if (targetsLabel.textContent !== targetsText) targetsLabel.textContent = targetsText;
        targetsBtn.disabled = loading || busy;
        targetsBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
      }
      var graphBtn = sessionsPane.querySelector('#wbs-sess-graph-btn');
      if (graphBtn) graphBtn.disabled = loading || busy;
      if (!loading) setSyncSettingsErrorVisible(false);
      if (typeof updateSyncOnboarding === 'function') updateSyncOnboarding();
      updateSharedPoolButton();
      // 设置变了要让行上的连接胶囊与统计跟着变；相同快照不重画，避免每次读取闪一下。
      var fingerprint = syncSettingsFingerprint();
      if (fingerprint !== sessionsState.linkFingerprint) {
        sessionsState.linkFingerprint = fingerprint;
        if (sessionsState.list.length) renderSessions();
        // 连接图的边也是这份设置画出来的：设置一落地就重画，图上的线不会停在旧状态。
        if (connGraphOpen()) renderConnGraph();
      }
    }
    function linkedCounts() {
      var list = Array.isArray(sessionsState.list) ? sessionsState.list : [];
      var sessions = 0;
      var workspaces = {};
      list.forEach(function (s) {
        if (s.autoCopySession) sessions += 1;
        if (s.autoCopyWorkspace) workspaces[canonicalWorkspaceUI(s.cwd)] = true;
      });
      return { sessions: sessions, workspaces: Object.keys(workspaces).length };
    }
    function saveSyncTargets(uids) {
      if (!sessionsPane || sessionsState.syncTargetsBusy) return Promise.resolve(null);
      var previous = sessionsState.syncSettings;
      beginSyncTargetsBusy();
      return api('/api/sessions/sync-settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targets: { scope: 'default', uids: uids } }),
      }).then(function (data) {
        if (!data || data.ok === false) throw new Error('同步设置读取失败');
        sessionsState.syncSettingsSerial = (sessionsState.syncSettingsSerial || 0) + 1;
        sessionsState.syncSettings = data;
        sessionsState.syncSettingsAt = Date.now();
        endSyncTargetsBusy();
        renderSyncSettings();
        renderSessions();
        return data;
      }).catch(function (error) {
        // 失败回滚：用请求前的快照重画勾选，不沿用被点乱的那一份。
        if (previous) sessionsState.syncSettings = previous;
        endSyncTargetsBusy();
        renderSyncSettings();
        // 快照回滚只能盖住「响应丢了」的一半：再强制重读一次，界面回到服务端真实状态。
        loadSyncSettings(true);
        toast(String((error && error.message) || sessTr('同步设置读取失败')), true, root);
        return null;
      });
    }
    // 空分组删除：官方 spaces 行做软删除，仅从列表/客户端隐藏，不删除真实目录文件。
    function deleteEmptySpaceGroup(spaceId, groupKey) {
      function run() {
        return api('/api/sessions/space-delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: spaceId }),
        }).then(function (data) {
          if (!data || data.ok === false) throw new Error((data && data.error) || '删除分组失败');
          sessionsState.spaces = (Array.isArray(sessionsState.spaces) ? sessionsState.spaces : []).filter(function (space) {
            return String(space.id) !== String(spaceId);
          });
          if (sessionsState.wsExpanded) { try { delete sessionsState.wsExpanded[groupKey]; } catch (_) {} }
          loadSessions();
          toast('已删除分组', false, root);
        }).catch(function (error) {
          toast(String((error && error.message) || error || '删除分组失败'), true, root);
        });
      }
      if (typeof confirmSessRisk === 'function') {
        confirmSessRisk({
          title: '删除分组',
          lines: ['分组内当前没有会话', '删除后分组不再显示 不会删除目录中的文件'],
          okText: '删除分组',
          danger: true,
          submit: run,
        });
      } else {
        run();
      }
    }
    // 确认框里把落点写成人能核对的名单，不写「已选 N 个」这种要回看的数字。
    function syncTargetScopeText(uids) {
      if (!uids) return sessTr('全部账号');
      var names = syncTargetAccounts(uids).map(function (account) {
        return resolveAccountLabel(account, account.uid || '');
      }).filter(Boolean);
      return names.length ? names.join(' ') : sessTr('未选任何账号');
    }
    // 同步设置里所有会写账号数据的操作都从这里过：三种同步方式、目标账号、全部账号。
    // 默认焦点压在取消上，回车不会替人点下确认；危险档再多一道 700ms 冷却，
    // 连点两下也点不到「备份并开启」这种会合并并删除重复副本的一步。
    function confirmSessRisk(opts) {
      if (!sessionsPane) return;
      var o = opts || {};
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      if (!titleEl || !body || !okBtn || !cancelBtn) return;
      sessionsState.syncRiskSerial = (sessionsState.syncRiskSerial || 0) + 1;
      var serial = sessionsState.syncRiskSerial;
      var danger = o.danger === true;
      titleEl.textContent = sessTr(o.title || '确定');
      body.innerHTML = (o.lines || []).map(function (line) { return '<div>' + esc(sessTr(line)) + '</div>'; }).join('');
      okBtn.textContent = sessTr(o.okText || '确定');
      okBtn.classList.remove('is-loading');
      okBtn.removeAttribute('aria-busy');
      okBtn.classList.toggle('wbs-modal-danger', danger);
      okBtn.disabled = danger;
      cancelBtn.disabled = false;
      // 取消、Esc、点遮罩都收在 showSessModal(false)：回退钩子挂在那里执行，
      // 否则单选会停在没生效的那一档，勾选框也会停在没写进去的那一下。
      sessionsState.syncRiskCancel = typeof o.onCancel === 'function' ? o.onCancel : null;
      showSessModal(true);
      closeSessPop(false);
      if (danger) {
        setBuildTimeout(function () {
          if (serial !== sessionsState.syncRiskSerial || !okBtn.isConnected) return;
          okBtn.disabled = false;
        }, 700);
      }
      okBtn.onclick = function () {
        if (okBtn.disabled) return;
        // 已确认：先撤掉回退钩子，否则下面这步关闭会把档位画回旧值。
        sessionsState.syncRiskSerial = (sessionsState.syncRiskSerial || 0) + 1;
        sessionsState.syncRiskCancel = null;
        showSessModal(false);
        if (o.submit) o.submit();
      };
      cancelBtn.focus();
    }
    function postSyncMode(mode, opts) {
      if (!sessionsPane || sessionsState.syncModeBusy) return Promise.resolve(null);
      var closedPool = !!(opts && opts.closedPool);
      sessionsState.syncModeBusy = true;
      // 请求期间三档禁用，结束后（成功或失败）由下面的 renderSyncSettings 恢复。
      // 禁用期间也要把用户刚点的档画成选中：renderSyncSettings 只认服务端快照，
      // 不记 pending 就会先把选中态弹回旧档，等请求回来再跳一次。
      sessionsState.syncModePending = mode === 'session' ? 'session' : 'off';
      renderSyncSettings();
      return api('/api/sessions/sync-settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: mode === 'session' ? 'session' : 'off' }),
      }).then(function (data) {
        if (!data || data.ok === false) throw new Error('同步设置读取失败');
        sessionsState.syncModeBusy = false;
        sessionsState.syncModePending = null;
        // 这份是 POST 的响应，比任何在飞的 GET 都新：序号前移让旧读回来时直接丢弃。
        sessionsState.syncSettingsSerial = (sessionsState.syncSettingsSerial || 0) + 1;
        sessionsState.syncSettings = data;
        sessionsState.syncSettingsAt = Date.now();
        renderSyncSettings();
        loadSessions();
        loadSyncSettings();
        toast(mode === 'session'
          ? '已切换到同步会话'
          : (closedPool ? '已关闭共享会话池并断开所有连接' : '已关闭同步 所有连接已断开'), false, root);
        return data;
      }).catch(function (error) {
        sessionsState.syncModeBusy = false;
        sessionsState.syncModePending = null;
        renderSyncSettings();
        toast(String((error && error.message) || sessTr('同步设置读取失败')), true, root);
        // 池状态是本端缓存：另一个窗口刚开了共享池时这次写入会被后端拒绝。
        // 按服务端重读一次，否则弹窗会一直停在一个本端以为能选的档上。
        if (error && error.status === 409) {
          sessionsState.syncSettingsAt = 0;
          return loadSyncSettings(true).then(function () { return null; });
        }
        return null;
      });
    }
    function setSyncMode(next) {
      if (!sessionsPane) return;
      var mode = next === 'pool' || next === 'session' ? next : 'off';
      // radio 的 change 已经先把选中态改掉了：任何提前返回都要按真实档位画回去，
      // 界面不能停在一个没生效的档上。
      if (sessionsState.syncModeBusy || sessionsState.sharedPoolBusy) { renderSyncSettings(); return; }
      // 点当前档不做任何事：不再弹一次无意义的确认。
      if (mode === syncSettingsMode()) return;
      renderSyncSettings();
      if (mode === 'pool') {
        if (!syncSettingsPoolSupported()) { toast('当前客户端不支持共享会话池', true, root); return; }
        // 上次操作没做完时，开启必然 409。直接递上恢复确认，只留一条能走通的路，
        // 不再让用户点了确认才看到失败、再自己去找恢复入口。
        if (openSharedPoolRecoveryIfBlocked()) { renderSyncSettings(); return; }
        // 开池会备份、合并重复副本并删除其余副本：卡片只是入口，确认这一层不能省。
        // 取消要按真实档位画回去，单选此时已经被 change 改到 pool 上了。
        confirmSharedPoolEnable({ onCancel: function () { renderSyncSettings(); } });
        return;
      }
      if (mode === 'session') {
        confirmSessRisk({
          title: '切换到同步会话',
          lines: [
            '每个会话单独选择是否同步 可以指定同步到哪些账号',
            '切换账号需要复制已建立连接的会话文件',
          ],
          okText: '切换',
          onCancel: function () { renderSyncSettings(); },
          submit: function () { switchSyncModeAfterPool(mode); },
        });
        return;
      }
      // 关闭档＝断联所有连接，不保留已有名单：这是会改变同步范围的一步，按危险档
      // 确认（确定键 700ms 冷却），并把「会不会动数据」写清楚。
      // 池开着时还要先关池：会话归属都在当前账号，关池后其他账号就看不到这些会话了。
      var closingPool = isSharedPoolEnabledUI();
      confirmSessRisk({
        title: closingPool ? '关闭共享会话池并断开所有连接' : '关闭同步并断开所有连接',
        lines: closingPool
          ? [
            '所有会话将只保留在当前账号 其他账号不再有这些会话 会话文件不会删除',
            '所有同步连接全部断开 连接名单不会保留',
            '重新开启同步时从空白状态开始 需要重新选择要连的账号',
          ]
          : [
            '所有会话与工作区的连接全部断开 之后不再同步到任何账号 连接名单不会保留',
            '已经复制到其他账号的会话保留 不会删除',
            '重新开启同步时从空白状态开始 需要重新选择要连的账号',
          ],
        okText: closingPool ? '断联并关闭共享池' : '断联并关闭',
        danger: true,
        onCancel: function () { renderSyncSettings(); },
        submit: function () { switchSyncModeAfterPool(mode); },
      });
    }
    // 关池后再改档：池开着时服务端返回的 mode 恒为 pool，直接 POST 会被覆盖，
    // 请求看似成功但档位弹回共享会话池。所以非 pool 档先关池，关池失败就不改档。
    function switchSyncModeAfterPool(mode) {
      if (!sessionsPane) return Promise.resolve(null);
      if (!isSharedPoolEnabledUI()) return postSyncMode(mode);
      // 关池会 loadSessions：这里跳过它的刷新，两次列表重载合并到改档之后一次，
      // 关闭成功提示也交给改档后的 toast，避免连出两条互相矛盾的提示。
      return toggleSharedPool(false, { skipReload: true, quiet: true, skipSyncReload: true }).then(function (closed) {
        if (closed !== true) { renderSyncSettings(); return null; }
        return postSyncMode(mode, { closedPool: true }).then(function (done) {
          // 池已关掉但改档失败：列表与档位都以服务端为准，各重读一次。
          if (!done) {
            loadSessions();
            loadSyncSettings(true);
          }
          return done;
        });
      }).catch(function () {
        renderSyncSettings();
        return null;
      });
    }

    // 上次共享池操作没做完时，三档里只有「恢复备份」能往下走：把原因和入口贴在
    // 档位下面，用户不用再去其他设置里找。原因来自服务端 restoreInterrupted，
    // 恢复失败后 daemon 重启也还在，不会只剩一句「请恢复备份」。
    function updateSharedPoolNotice() {
      if (!sessionsPane) return;
      var el = sessionsPane.querySelector('#wbs-sess-pool-notice');
      if (!el) return;
      var pool = sessionsState.sharedPool || {};
      var backup = pool.backup || {};
      var required = pool.recoveryRequired === true;
      el.hidden = !required;
      if (!required) return;
      var textEl = el.querySelector('#wbs-sess-pool-notice-text');
      var button = el.querySelector('#wbs-sess-pool-notice-restore');
      var repair = el.querySelector('#wbs-sess-pool-notice-repair');
      var hasBackup = backup.exists === true;
      var busy = !!sessionsState.sharedPoolBusy || !!sessionsState.restoreBackupBusy;
      var journal = pool.journal || {};
      var stage = String(journal.stage || '');
      // 行已删、正文已隔离的阶段可以只补回缺的部分，不必整体覆盖数据库。
      var repairable = stage === 'PREPARED' || stage === 'APPLYING' || stage === 'DB_COMMITTED' || stage === 'ROLLBACK_REQUIRED' || stage === 'RECOVERY_REQUIRED';
      if (button) {
        button.hidden = !hasBackup;
        button.disabled = busy;
      }
      if (repair) {
        repair.hidden = !repairable;
        repair.disabled = busy;
      }
      if (!textEl) return;
      var interrupted = pool.restoreInterrupted || {};
      var reason = interrupted.message ? String(interrupted.message) : '';
      if (reason.length > 120) reason = reason.slice(0, 120) + '…';
      textEl.textContent = (repairable
        ? sessTr('上次共享池操作未完成 可立即补回被删的会话 不会关闭客户端')
        : sessTr('上次共享池操作未完成 恢复备份后才能继续切换')) +
        (reason ? ' ' + reason : '') +
        (hasBackup ? '' : ' ' + sessTr('没有可用备份 先关闭共享会话池再重新开启'));
    }
    function updateRestoreBackupButton() {
      if (!sessionsPane) return;
      var button = sessionsPane.querySelector('#wbs-sess-restore-backup');
      if (!button) return;
      var pool = sessionsState.sharedPool || {};
      var backup = pool.backup || {};
      var hasBackup = pool.supported !== false && backup.exists === true;
      var recoveryRequired = pool.recoveryRequired === true;
      button.hidden = !hasBackup;
      button.disabled = !!sessionsState.batchMode || !!sessionsState.sharedPoolBusy || !!sessionsState.restoreBackupBusy;
      if (!hasBackup) {
        button.setAttribute('title', '暂无可用备份');
        return;
      }
      if (recoveryRequired) {
        button.setAttribute('title', '上次去重未完成 恢复备份将解除异常状态 ' + (CAPS.clientName || 'WorkBuddy') + ' 会关闭并自动重启');
        return;
      }
      var when = backup.createdAt ? new Date(backup.createdAt) : null;
      var label = when && !isNaN(when.getTime()) ? when.toLocaleString() : '最近一次';
      button.setAttribute('title', '用 ' + label + ' 的备份恢复会话数据 ' + (CAPS.clientName || 'WorkBuddy') + ' 会关闭并自动重启');
    }
    // 失败后以服务端状态为准：去重中断会进入 recoveryRequired，此时必须引导恢复备份，
    // 而不是继续弹出必然失败的“开启”确认框。
    function refreshSharedPoolState() {
      return api('/api/sessions/shared-pool').then(function (result) {
        if (result && result.sharedPool) sessionsState.sharedPool = result.sharedPool;
        updateSharedPoolButton();
        updateAutoCopyAllButton();
        return sessionsState.sharedPool;
      }).catch(function () { return sessionsState.sharedPool; });
    }
    function updateAutomationSyncButton() {
      if (!sessionsPane) return;
      var button = sessionsPane.querySelector('#wbs-sess-auto-automations');
      if (!button) return;
      // 定时任务同步与共享会话池是两件独立的事：池管会话文件是否共用，
      // 任务同步管官方任务在账号间是否各跑一次，二者互不冲突，不能因开池收起。
      var enabled = !!sessionsState.autoSyncAutomations;
      button.hidden = false;
      button.disabled = !!sessionsState.batchMode || !!sessionsState.autoSyncAutomationsBusy;
      button.classList.toggle('active', enabled);
      button.setAttribute('aria-checked', enabled ? 'true' : 'false');
      updateOfficialScopeRow();
    }
    function updateOfficialScopeRow() {
      if (!sessionsPane) return;
      var row = sessionsPane.querySelector('#wbs-sess-official-scope');
      if (!row) return;
      // 只有官方定时任务才有这份列表；任务窗口在关闭同步时也能打开，所以整行
      // 只按能力显示，执行范围下拉才跟着同步开关走。与共享会话池无关。
      row.hidden = !sessionsState.officialAutomations;
      var select = row.querySelector('#wbs-sess-official-scope-select');
      var label = row.querySelector('.wbs-sess-flabel');
      var scopeVisible = !!sessionsState.autoSyncAutomations;
      if (select) {
        select.hidden = !scopeVisible;
        select.value = sessionsState.officialScope === 'once' ? 'once' : 'per-account';
        select.disabled = !!sessionsState.officialScopeBusy || !!sessionsState.batchMode;
      }
      if (label) label.hidden = !scopeVisible;
      // 任务列表入口已经搬到执行范围那格外面，能力缺失时要自己收起来（.wbs-sess-bbtn
      // 的 inline-flex 会盖掉 [hidden]，样式里另有 [hidden] 守卫）。
      var listBtn = sessionsPane.querySelector('#wbs-sess-official-list');
      if (listBtn) listBtn.hidden = !sessionsState.officialAutomations;
      updateOfficialTaskNewBadge();
    }
    // 未查看标记：没进过定时任务列表的组在按钮上挂个数字，不弹窗、不打断。
    function updateOfficialTaskNewBadge() {
      var badge = sessionsPane && sessionsPane.querySelector('#wbs-sess-official-new');
      if (!badge) return;
      var count = Number(sessionsState.officialNewCount) || 0;
      badge.hidden = !(count > 0 && sessionsState.officialAutomations);
      badge.textContent = count > 0 ? String(count) : '';
      if (count > 0) {
        badge.setAttribute('title', wbsTranslateString('{count} 个定时任务还没看过 点此设置执行范围', WBS_LANGUAGE).replace('{count}', String(count)));
      } else {
        badge.removeAttribute('title');
      }
    }
    function setOfficialScope(scope) {
      var next = scope === 'once' ? 'once' : 'per-account';
      if (sessionsState.officialScopeBusy || next === sessionsState.officialScope) return;
      var previous = sessionsState.officialScope;
      sessionsState.officialScope = next;
      sessionsState.officialScopeBusy = true;
      updateOfficialScopeRow();
      api('/api/automations/auto-sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: !!sessionsState.autoSyncAutomations, officialScope: next }),
      }).then(function (response) {
        sessionsState.autoSyncAutomations = !!(response && response.enabled);
        sessionsState.officialScope = response && response.officialScope === 'once' ? 'once' : 'per-account';
        sessionsState.officialScopeBusy = false;
        updateAutomationSyncButton();
        toast(sessionsState.officialScope === 'once' ? '已改为任一账号执行过就跳过' : '已改为每个账号各执行一次', false, root);
      }).catch(function (e) {
        sessionsState.officialScope = previous;
        sessionsState.officialScopeBusy = false;
        updateAutomationSyncButton();
        toast('同步定时任务设置失败: ' + (e.message || e), true, root);
      });
    }
    function toggleAutomationSync(enabled) {
      var button = sessionsPane && sessionsPane.querySelector('#wbs-sess-auto-automations');
      if (!button || button.disabled) return;
      var previous = !!sessionsState.autoSyncAutomations;
      sessionsState.autoSyncAutomations = !!enabled;
      sessionsState.autoSyncAutomationsBusy = true;
      updateAutomationSyncButton();
      api('/api/automations/auto-sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: !!enabled }),
      }).then(function (response) {
        sessionsState.autoSyncAutomations = !!(response && response.enabled);
        sessionsState.autoSyncAutomationsBusy = false;
        updateAutomationSyncButton();
        toast(sessionsState.autoSyncAutomations ? '已开启同步定时任务' : '已关闭同步定时任务', false, root);
      }).catch(function (e) {
        sessionsState.autoSyncAutomations = previous;
        sessionsState.autoSyncAutomationsBusy = false;
        updateAutomationSyncButton();
        toast('同步定时任务设置失败: ' + (e.message || e), true, root);
      });
    }
    /* ---------- 官方定时任务窗口 ---------- */
    // 面板作用域里没有全局 t()，这里自带翻译入口。
    function officialTaskTr(value) { return wbsTranslateString(value, WBS_LANGUAGE); }
    function officialTaskTime(ms) {
      if (typeof ms !== 'number' || !isFinite(ms)) return '';
      var date = new Date(ms);
      if (isNaN(date.getTime())) return '';
      return date.toLocaleString(WBS_LANGUAGE === 'en' ? 'en-US' : 'zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      });
    }
    // 只做展示用的时间描述，不参与调度判定；判定一律在 automation-schedule.js。
    function officialTaskScheduleText(group) {
      var tr = officialTaskTr;
      if (String(group.scheduleType || '') === 'once') {
        var at = typeof group.scheduledAt === 'number' ? group.scheduledAt
          : (group.scheduledAt ? Date.parse(group.scheduledAt) : NaN);
        return tr('仅一次') + (isFinite(at) ? ' ' + officialTaskTime(at) : '');
      }
      var rrule = String(group.rrule || '');
      var hour = /BYHOUR=(\d{1,2})/.exec(rrule);
      var minute = /BYMINUTE=(\d{1,2})/.exec(rrule);
      var clock = hour
        ? ('0' + hour[1]).slice(-2) + ':' + (minute ? ('0' + minute[1]).slice(-2) : '00')
        : '';
      var text = tr('自定义时间');
      if (/FREQ=HOURLY/.test(rrule)) text = tr('每小时');
      else if (/FREQ=DAILY/.test(rrule)) text = tr('每天');
      else if (/FREQ=WEEKLY/.test(rrule)) text = tr('每周');
      else if (/FREQ=MONTHLY/.test(rrule)) text = tr('每月');
      else if (/FREQ=YEARLY/.test(rrule)) text = tr('每年');
      return clock ? text + ' ' + clock : text;
    }
    function officialTaskMask() {
      if (!sessionsPane) return null;
      var mask = sessionsPane.querySelector('#wbs-oat-mask');
      if (mask) return mask;
      mask = document.createElement('div');
      mask.id = 'wbs-oat-mask';
      mask.className = 'wbs-modal-mask wbs-modal-mask-panel';
      mask.hidden = true;
      mask.innerHTML = '<div class="wbs-modal wbs-oat-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-oat-title">' +
        '<div class="wbs-oat-head"><div class="wbs-oat-heading"><div class="wbs-modal-title" id="wbs-oat-title">定时任务列表</div><div class="wbs-oat-sub" id="wbs-oat-sub"></div></div>' +
        '<button class="wbs-oat-close" type="button" id="wbs-oat-close" title="关闭" aria-label="关闭"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>' +
        '<div class="wbs-oat-bar"><input class="wbs-oat-search" id="wbs-oat-search" type="search" placeholder="搜索任务" aria-label="搜索任务">' +
        '<div class="wbs-oat-bulk" id="wbs-oat-bulk" role="group" aria-label="批量设置执行范围">' +
        '<button class="wbs-oat-bulk-btn" type="button" data-oat-bulk="per-account">全部每账号</button>' +
        '<button class="wbs-oat-bulk-btn" type="button" data-oat-bulk="once">全部只跑一次</button></div></div>' +
        '<div class="wbs-oat-list" id="wbs-oat-list"></div>' +
        '</div>';
      sessionsPane.appendChild(mask);
      mask.addEventListener('click', function (event) {
        var target = event.target;
        if (target === mask) { closeOfficialTaskWindow(); return; }
        if (!target || !target.closest) return;
        var scopeHit = target.closest('[data-oat-scope]');
        if (scopeHit) {
          setOfficialTaskScope(scopeHit.getAttribute('data-oat-id'), scopeHit.getAttribute('data-oat-scope'));
          return;
        }
        var delHit = target.closest('[data-oat-del]');
        if (delHit) { confirmOfficialTaskDelete(delHit.getAttribute('data-oat-del')); return; }
        var runHit = target.closest('[data-oat-run]');
        if (runHit) { confirmOfficialTaskRunNow(runHit.getAttribute('data-oat-run')); return; }
        var bulkHit = target.closest('[data-oat-bulk]');
        if (bulkHit) { applyOfficialTaskBulk(bulkHit.getAttribute('data-oat-bulk')); return; }
        var moreHit = target.closest('[data-oat-more]');
        if (moreHit) {
          var moreId = moreHit.getAttribute('data-oat-more');
          sessionsState.officialTaskExpanded = sessionsState.officialTaskExpanded || {};
          var next = !sessionsState.officialTaskExpanded[moreId];
          if (next) sessionsState.officialTaskExpanded[moreId] = true;
          else delete sessionsState.officialTaskExpanded[moreId];
          renderOfficialTasks();
        }
      });
      mask.querySelector('#wbs-oat-close').addEventListener('click', closeOfficialTaskWindow);
      mask.querySelector('#wbs-oat-search').addEventListener('input', function (event) {
        sessionsState.officialTaskQuery = String(event.target.value || '');
        renderOfficialTasks();
      });
      mask.__wbsKeyHandler = function (event) { if (event.key === 'Escape') closeOfficialTaskWindow(); };
      document.addEventListener('keydown', mask.__wbsKeyHandler, true);
      return mask;
    }
    function officialTaskAccountLabel(uid) {
      var masked = accountMaskOn();
      // 与账号卡片同一口径：本地账号里备注优先、其次手机号，官方脱敏昵称不顶到
      // 名称上；这里拿不到本地账号时才退回官方任务的账号表。
      var local = null;
      var localList = sessionsState.accounts || [];
      for (var l = 0; l < localList.length; l++) {
        if (localList[l] && String(localList[l].uid) === String(uid)) { local = localList[l]; break; }
      }
      if (local) return accountDisplayName(local, masked);
      var accounts = sessionsState.officialAccounts || [];
      var label = '';
      for (var i = 0; i < accounts.length; i++) {
        if (accounts[i] && accounts[i].uid === uid) { label = String(accounts[i].name || uid); break; }
      }
      if (!label) label = String(uid || '').slice(0, 8);
      return masked ? maskAccountLabel(label) : label;
    }
    function renderOfficialTasks() {
      if (!sessionsPane) return;
      var mask = sessionsPane.querySelector('#wbs-oat-mask');
      if (!mask) return;
      var tr = officialTaskTr;
      var groups = sessionsState.officialTasks || [];
      var query = String(sessionsState.officialTaskQuery || '').trim().toLowerCase();
      var visible = query
        ? groups.filter(function (group) { return String(group.name || '').toLowerCase().indexOf(query) >= 0; })
        : groups;
      var busy = !!sessionsState.officialTaskBusy;
      var accounts = sessionsState.officialAccounts || [];
      var sub = mask.querySelector('#wbs-oat-sub');
      // 副标题只报数量：分段之间靠间距区分，不用「·」拼接，也不再解释只跑一次有几条。
      var bits = ['<span>' + esc(tr('共 {count} 个任务').replace('{count}', String(groups.length))) + '</span>'];
      if (accounts.length) bits.push('<span>' + esc(tr('{count} 个账号').replace('{count}', String(accounts.length))) + '</span>');
      if (!sessionsState.autoSyncAutomations) bits.push('<span class="wbs-oat-sub-note">' + esc(tr('执行范围需要开启同步后生效')) + '</span>');
      sub.innerHTML = bits.join('');
      var bulkButtons = mask.querySelectorAll('[data-oat-bulk]');
      for (var b = 0; b < bulkButtons.length; b++) bulkButtons[b].disabled = busy || !groups.length;
      var list = mask.querySelector('#wbs-oat-list');
      if (!groups.length) {
        list.innerHTML = '<div class="wbs-oat-empty">' + esc(tr('暂无定时任务')) + '</div>';
        return;
      }
      if (!visible.length) {
        list.innerHTML = '<div class="wbs-oat-empty">' + esc(tr('没有匹配的任务')) + '</div>';
        return;
      }
      list.innerHTML = visible.map(function (group) {
        var scope = group.scope === 'once' ? 'once' : 'per-account';
        var id = escAttr(group.id);
        var accounts = group.accounts || [];
        var groupNext = typeof group.nextRunAt === 'number' ? group.nextRunAt : null;
        var expanded = !!(sessionsState.officialTaskExpanded || {})[group.id];
        // 账号名一多就铺满整行，默认只列 3 个，需要时再展开。
        var LIMIT = 3;
        var shown = expanded ? accounts : accounts.slice(0, LIMIT);
        var accountChips = shown.map(function (item) {
          return '<span class="wbs-oat-acc" title="' + escAttr(officialTaskAccountLabel(item.uid)) + '">' + esc(officialTaskAccountLabel(item.uid)) + '</span>';
        }).join('');
        var moreLabel = expanded && accounts.length > 3
          ? tr('收起')
          : tr('展开 {count} 个账号').replace('{count}', String(accounts.length));
        var more = accounts.length > shown.length || (expanded && accounts.length > 3)
          ? '<button class="wbs-oat-more" type="button" data-oat-more="' + id + '">' + esc(moreLabel) + '</button>'
          : '';
        var meta = '<span class="wbs-oat-chip is-schedule">' + esc(officialTaskScheduleText(group)) + '</span>' +
          (groupNext ? '<span class="wbs-oat-chip is-next">' + esc(tr('下次执行') + ' ' + officialTaskTime(groupNext)) + '</span>' : '') +
          // 槽位已经过去且没在跑：客户端当时没开或调度没被处理。标出来，用户才能
          // 判断是不是漏了一次，并决定要不要补跑。
          (group.missed ? '<span class="wbs-oat-chip is-missed" title="' + escAttr(tr('这次执行时间已经过去 客户端没有执行') + (group.missedAt ? ' ' + officialTaskTime(group.missedAt) : '')) + '">' + esc(tr('已错过')) + '</span>' : '') +
          ((group.manualRerunAt || group.rerunBlocked) ? '<span class="wbs-oat-chip is-rerun" title="' + escAttr(tr('同一周期只补跑一次') + (group.manualRerunAt ? ' ' + officialTaskTime(group.manualRerunAt) : '')) + '">' + esc(tr('已补跑')) + '</span>' : '') +
          (group.isNew ? '<span class="wbs-oat-chip is-new">' + esc(tr('未读')) + '</span>' : '');
        var badge = group.running ? '<span class="wbs-oat-badge">' + esc(tr('正在执行')) + '</span>' : '';
        return '<div class="wbs-oat-row" data-oat-row="' + id + '" data-wbs-i18n-skip="1">' +
          '<div class="wbs-oat-top">' +
          '<div class="wbs-oat-name" title="' + escAttr(group.name) + '">' + esc(group.name) + badge + '</div>' +
          '<div class="wbs-oat-actions">' +
          '<div class="wbs-usage-segment wbs-oat-seg" role="group" aria-label="' + escAttr(tr('任务执行范围')) + '">' +
          '<button class="wbs-sess-seg-btn' + (scope === 'per-account' ? ' active' : '') + '" type="button" data-oat-id="' + id + '" data-oat-scope="per-account" aria-pressed="' + (scope === 'per-account' ? 'true' : 'false') + '"' + (busy ? ' disabled' : '') + '>' + esc(tr('每账号')) + '</button>' +
          '<button class="wbs-sess-seg-btn' + (scope === 'once' ? ' active' : '') + '" type="button" data-oat-id="' + id + '" data-oat-scope="once" aria-pressed="' + (scope === 'once' ? 'true' : 'false') + '"' + (busy ? ' disabled' : '') + '>' + esc(tr('只跑一次')) + '</button>' +
          '</div>' +
          // 补跑只对「已错过」出现：没错过时任务本来就会按自己的槽位执行；
          // 同一错过槽位补跑过就不再给按钮，避免同一周期重复补跑。
          (group.missed && !group.rerunBlocked ? '<button class="wbs-oat-bulk-btn" type="button" data-oat-run="' + id + '"' + (busy ? ' disabled' : '') + '>' + esc(tr('补跑')) + '</button>' : '') +
          '<button class="wbs-oat-del" type="button" data-oat-del="' + id + '" title="' + escAttr(tr('删除任务')) + '" aria-label="' + escAttr(tr('删除任务')) + '"' + (busy ? ' disabled' : '') + '>' +
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>' +
          '</div></div>' +
          '<div class="wbs-oat-meta">' + meta + '</div>' +
          (accounts.length ? '<div class="wbs-oat-accounts">' + accountChips + more + '</div>' : '') +
          '</div>';
      }).join('');
    }
    function refreshOfficialTasks() {
      return api('/api/official-automations').then(function (result) {
        sessionsState.officialTasks = (result && result.groups) || [];
        sessionsState.officialAccounts = (result && result.accounts) || [];
        sessionsState.officialTaskSupported = !!(result && result.supported);
        // 列表接口自己就能证明这个产品有没有官方任务表：自动同步设置那次请求失败
        // 也不该让红点永远出不来；反过来，接口明确说不支持时要收回入口行，
        // 不能因为同步设置说「有」就一直挂着一个打不开的按钮。
        sessionsState.officialAutomations = sessionsState.officialTaskSupported;
        sessionsState.officialNewCount = Number(result && result.newCount) || 0;
        if (result && result.scope === 'once') sessionsState.officialScope = 'once';
        else if (result && result.scope === 'per-account') sessionsState.officialScope = 'per-account';
        // 这一份请求成功本身就证明产品有官方任务表，入口行必须跟着出现：
        // 自动同步设置那次请求失败时不能把入口永久藏住。
        updateOfficialScopeRow();
        return result;
      });
    }
    // 打开会话页时静默拉一次，只为了按钮上的新增数字；60 秒内不重复请求。
    function refreshOfficialTaskBadge(force) {
      if (!sessionsPane) return Promise.resolve();
      // 只跟「官方任务可用」有关，跟同步开关无关：关掉同步不该顺手把没看过的红点清掉。
      // null 表示还没问过，仍然要试一次；只有确认不支持才停。
      if (sessionsState.officialAutomations === false) {
        sessionsState.officialNewCount = 0;
        updateOfficialTaskNewBadge();
        return Promise.resolve();
      }
      var now = Date.now();
      if (!force && sessionsState.officialBadgeAt && now - sessionsState.officialBadgeAt < 60000) return Promise.resolve();
      sessionsState.officialBadgeAt = now;
      // 只刷新数字；清除标记只发生在真正打开任务窗口时，否则一进会话页
      // 就把「有新增」冲掉，等于没提示。
      return refreshOfficialTasks().catch(function () {});
    }
    function markOfficialTasksSeen() {
      // 先按手上的数据渲染一次：已读请求失败也不该让列表空白。
      renderOfficialTasks();
      return api('/api/official-automations/ack', { method: 'POST' }).then(function () {
        sessionsState.officialNewCount = 0;
        (sessionsState.officialTasks || []).forEach(function (group) { group.isNew = false; });
        updateOfficialTaskNewBadge();
        renderOfficialTasks();
      }).catch(function () {});
    }
    function openOfficialTaskWindow() {
      if (sessionsState.officialAutomations === false) return;
      var mask = officialTaskMask();
      if (!mask) return;
      mask.hidden = false;
      renderOfficialTasks();
      refreshOfficialTasks().then(function () {
        updateOfficialScopeRow();
        // 列表读成功就写已读水位，水位停在 0 时新增永远标不出来，用户会以为
        // 提示坏了。清标记只发生在这里，进会话页不动它。
        markOfficialTasksSeen();
      }).catch(function (e) {
        toast('读取定时任务失败 ' + (e.message || e), true, root);
      });
    }
    function closeOfficialTaskWindow() {
      if (!sessionsPane) return;
      var mask = sessionsPane.querySelector('#wbs-oat-mask');
      if (mask) mask.hidden = true;
      sessionsState.officialTaskQuery = '';
      if (mask) {
        var search = mask.querySelector('#wbs-oat-search');
        if (search) search.value = '';
      }
    }
    function finishOfficialTaskChange(message, error) {
      sessionsState.officialTaskBusy = false;
      updateOfficialScopeRow();
      if (error) {
        toast(message + ' ' + (error.message || error), true, root);
        renderOfficialTasks();
        return;
      }
      refreshOfficialTasks().then(function () {
        renderOfficialTasks();
        if (message) toast(message, false, root);
      }).catch(function (e) {
        renderOfficialTasks();
        toast(message + ' ' + (e.message || e), true, root);
      });
    }
    function setOfficialTaskScope(groupId, scope) {
      if (!groupId || sessionsState.officialTaskBusy) return;
      // 只有两个取值，点哪个就是哪个，不再保留「跟随默认」这条清除路径。
      var next = scope === 'once' ? 'once' : 'per-account';
      sessionsState.officialTaskBusy = true;
      renderOfficialTasks();
      api('/api/official-automations/scope', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groupId: groupId, scope: next }),
      }).then(function () {
        finishOfficialTaskChange(next === 'once' ? '已改为只跑一次' : '已改为每账号执行一次');
      }).catch(function (e) {
        finishOfficialTaskChange('设置执行范围失败', e);
      });
    }
    function applyOfficialTaskBulk(scope) {
      var groups = sessionsState.officialTasks || [];
      if (!groups.length || sessionsState.officialTaskBusy) return;
      sessionsState.officialTaskBusy = true;
      renderOfficialTasks();
      api('/api/official-automations/scope', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          groups: groups.map(function (group) { return { groupId: group.id, scope: scope === 'once' ? 'once' : 'per-account' }; }),
        }),
      }).then(function () {
        finishOfficialTaskChange(scope === 'once' ? '已全部改为只跑一次' : '已全部改为每账号执行一次');
      }).catch(function (e) {
        finishOfficialTaskChange('批量设置执行范围失败', e);
      });
    }
    function confirmOfficialTaskDelete(groupId) {
      if (!sessionsPane || !groupId || sessionsState.officialTaskBusy) return;
      var group = (sessionsState.officialTasks || []).filter(function (item) { return item.id === groupId; })[0];
      if (!group) return;
      var tr = officialTaskTr;
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      if (!titleEl || !body || !okBtn) return;
      titleEl.textContent = tr('删除定时任务');
      body.innerHTML = '<div class="wbs-oat-confirm-name" data-wbs-i18n-skip="1">' + esc(group.name || '') + '</div>' +
        '<div class="wbs-oat-confirm-note">' + esc(tr('删除后所有账号里的副本一起移除 任务不再执行')) + '</div>';
      okBtn.textContent = tr('删除');
      okBtn.classList.add('wbs-modal-danger');
      okBtn.disabled = false;
      showSessModal(true);
      okBtn.onclick = function () {
        okBtn.disabled = true;
        sessionsState.officialTaskBusy = true;
        api('/api/official-automations/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ groupId: groupId }),
        }).then(function (result) {
          showSessModal(false);
          okBtn.classList.remove('wbs-modal-danger');
          finishOfficialTaskChange('已删除定时任务');
          if (result && result.deleted) sessionsState.officialTaskBusy = false;
        }).catch(function (e) {
          showSessModal(false);
          okBtn.classList.remove('wbs-modal-danger');
          finishOfficialTaskChange('删除任务失败', e);
        });
      };
    }
    // 补跑：把分组的执行槽位推到现在，客户端下一次调度就会执行一次。
    // 只改执行时间，不改任务内容，也不会伪造一条「已执行」记录。
    function confirmOfficialTaskRunNow(groupId) {
      if (!sessionsPane || !groupId || sessionsState.officialTaskBusy) return;
      var group = (sessionsState.officialTasks || []).filter(function (item) { return item.id === groupId; })[0];
      if (!group) return;
      var tr = officialTaskTr;
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      if (!titleEl || !body || !okBtn) return;
      titleEl.textContent = tr('补跑定时任务');
      body.innerHTML = '<div class="wbs-oat-confirm-name" data-wbs-i18n-skip="1">' + esc(group.name || '') + '</div>' +
        '<div class="wbs-oat-confirm-note">' + esc(tr('把下次执行时间改到现在 客户端会尽快执行一次 同一周期只补跑一次')) + '</div>';
      okBtn.textContent = tr('补跑');
      okBtn.disabled = false;
      showSessModal(true);
      okBtn.onclick = function () {
        okBtn.disabled = true;
        sessionsState.officialTaskBusy = true;
        api('/api/official-automations/run-now', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ groupId: groupId, confirm: true }),
        }).then(function () {
          showSessModal(false);
          finishOfficialTaskChange('已请求补跑');
        }).catch(function (e) {
          showSessModal(false);
          finishOfficialTaskChange('补跑失败', e);
        });
      };
    }
    // 兼容保留：元素已并入三档（#wbs-sess-auto-all 不再渲染），这里拿不到按钮即返回，
    // 仅保留旧接线即使被调用也不会出错。
    function toggleAutoCopyAll(enabled) {
      var button = sessionsPane && sessionsPane.querySelector('#wbs-sess-auto-all');
      if (!button || button.disabled) return;
      var previous = !!sessionsState.autoCopyAll;
      sessionsState.autoCopyAll = !!enabled;
      sessionsState.autoCopyAllBusy = true;
      renderSessions();
      api('/api/sessions/auto-copy-all', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: !!enabled }),
      }).then(function (response) {
        sessionsState.autoCopyAll = !!(response && response.autoCopyAll);
        sessionsState.autoCopyAllBusy = false;
        renderSessions();
        toast(sessionsState.autoCopyAll ? '已开启自动同步所有会话 超过 100 MB 的会话自动跳过' : '已关闭自动同步所有会话', false, root);
      }).catch(function (e) {
        sessionsState.autoCopyAll = previous;
        sessionsState.autoCopyAllBusy = false;
        renderSessions();
        toast('自动同步所有会话设置失败: ' + (e.message || e), true, root);
      });
    }
    // opts.skipReload：关池后列表刷新交给调用方（改档成功后再刷，避免列表跳两次）。
    // opts.quiet：关池成功提示交给调用方的最终档位 toast，避免连出两条提示。
    // opts.skipSyncReload：调用方会紧接着用改档响应回填设置，这里不再多发一次 GET，
    // 否则晚到的旧响应可能把档位盖回共享会话池。
    // 上次共享池操作没做完时，唯一能继续的是恢复备份。返回 true 表示已经接过这次
    // 点击（弹恢复确认或说明没有备份），调用方不要再走开启流程。
    function openSharedPoolRecoveryIfBlocked() {
      var pool = sessionsState.sharedPool || {};
      if (pool.recoveryRequired !== true) return false;
      if (sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return true;
      var journal = pool.journal || {};
      var stage = String(journal.stage || '');
      // 行已删、正文在隔离区：先尝试原地补回，不逼用户退出客户端整体恢复。
      if (stage === 'PREPARED' || stage === 'APPLYING' || stage === 'DB_COMMITTED' || stage === 'ROLLBACK_REQUIRED' || stage === 'RECOVERY_REQUIRED') {
        repairSharedPoolSessions();
        return true;
      }
      var backup = pool.backup || {};
      if (backup.exists !== true) {
        toast('上次共享池操作未完成 先关闭共享会话池再重新开启', true, root);
        return true;
      }
      confirmRestoreBackup();
      return true;
    }
    function toggleSharedPool(enabled, opts) {
      if (!sessionsPane || sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return Promise.resolve(false);
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      sessionsState.sharedPoolBusy = true;
      updateSharedPoolButton();
      // 开关期间三档禁用，开关结束后按真实档位恢复。
      renderSyncSettings();
      if (enabled && titleEl && body && okBtn) {
        titleEl.textContent = '正在开启共享会话池';
        body.textContent = '正在备份 合并重复副本和重复工作区 并迁移会话归属 请稍候';
        okBtn.textContent = '正在开启共享会话池';
        okBtn.disabled = true;
        okBtn.classList.add('is-loading');
        okBtn.setAttribute('aria-busy', 'true');
        // 开启过程包含备份与删除，不能中途关闭弹窗让人误以为已取消。
        if (cancelBtn) cancelBtn.disabled = true;
        showSessModal(true);
        if (cancelBtn) cancelBtn.focus();
      }
      // 返回 promise：同步方式三档要在开池结束后刷新档位与目标账号。
      return api('/api/sessions/shared-pool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: !!enabled,
          confirm: enabled === true,
          keepSessionId: enabled ? acSwitchConversationId() : '',
        }),
      }).then(function (result) {
        sessionsState.sharedPoolBusy = false;
        sessionsState.sharedPool = (result && result.sharedPool) || { enabled: !!enabled };
        if (enabled) sessionsState.autoCopyAll = false;
        updateSharedPoolButton();
        updateAutoCopyAllButton();
        // 开池与关池都会改服务端档位（开→共享会话池，关→回到池外那一档）：缓存里的
        // mode 一律作废。只重画不清零的话，缓存里还是「同步会话」，三档会高亮错的档，
        // 目标账号也留在行上，看起来像没切过去。
        sessionsState.syncSettingsAt = 0;
        renderSyncSettings();
        if (!(opts && opts.skipSyncReload)) loadSyncSettings(true);
        renderSessions();
        updateSessCount();
        if (enabled) {
          var deduped = (result && result.deduped) || {};
          var removed = Number(deduped.removed) || 0;
          var freed = sessionCopySizeText(Number(deduped.freedBytes) || 0);
          var spaceMerged = Number(result && result.migrated && result.migrated.spaceDedupe && result.migrated.spaceDedupe.removed) || 0;
          // 归属迁移已降级为「尽力而为」：去重和状态都已落盘，失败只提示、不回退。
          var warning = String((result && result.warning) || '');
          toast('已开启共享会话池' + ' 所有会话已连接全部账号' +
            (removed ? ' 合并 ' + removed + ' 个重复副本 释放 ' + freed + '' : '') +
            (spaceMerged ? ' 合并 ' + spaceMerged + ' 个重复工作区' : '') +
            (warning ? ' ' + warning : ''), false, root);
        } else if (!(opts && opts.quiet)) {
          toast('已关闭共享会话池 会话数据未改动', false, root);
        }
        showSessModal(false);
        if (cancelBtn) cancelBtn.disabled = false;
        if (okBtn) {
          okBtn.classList.remove('is-loading');
          okBtn.removeAttribute('aria-busy');
          okBtn.disabled = false;
        }
        if (enabled && result && result.openSessionId) {
          setBuildTimeout(function () { openCopiedSession(result.openSessionId); }, 800);
        }
        if (enabled) {
          // 开启后所有会话已归到当前账号，切回「当前账号」筛选避免看到空列表。
          sessionsState.uid = undefined;
          var accountSelect = sessionsPane && sessionsPane.querySelector('#wbs-sess-account-select');
          if (accountSelect) accountSelect.value = '';
        }
        if (!(opts && opts.skipReload)) loadSessions();
        return true;
      }).catch(function (e) {
        sessionsState.sharedPoolBusy = false;
        updateSharedPoolButton();
        renderSyncSettings();
        if (cancelBtn) cancelBtn.disabled = false;
        var failureText = String((e && e.message) || e);
        toast((enabled ? '开启共享池失败: ' : '关闭共享池失败: ') + failureText, true, root);
        if (!enabled) return false;
        // 失败可能已进入 recoveryRequired；先刷新真实状态，必要时关闭弹窗并引导恢复备份。
        refreshSharedPoolState().then(function (pool) {
          if (pool && pool.recoveryRequired) {
            showSessModal(false);
            if (failureText.indexOf('恢复备份') < 0) toast('上次共享池操作未完成 请使用恢复备份', true, root);
            openSharedPoolRecoveryIfBlocked();
            return;
          }
          // 失败后恢复为可重试的确认弹窗，而不是停在“正在开启”的文案上。
          confirmSharedPoolEnable();
        });
      });
    }
    function confirmSharedPoolEnable(opts) {
      if (!sessionsPane || sessionsState.sharedPoolBusy) return;
      // 备份的库名与流程随客户端不同：WorkDaddy 备份 workbuddy.db 并做历史副本
      // 去重；CodeDaddy 备份 codebuddy.db，会话正文按账号目录存放，没有副本可去重。
      var poolDbName = CAPS.poolDbName || 'workbuddy.db';
      var clientName = CAPS.clientName || 'WorkBuddy';
      var hasDedupe = CAPS.poolDedupe !== false;
      // 这一步会删重复副本的库记录和消息文件：统一走危险档，确定键先冷却 700ms。
      confirmSessRisk({
        title: '开启共享会话池',
        lines: [
          '开启后 所有账号共用同一套会话和工作区 切换账号只转移会话归属 不复制文件 磁盘只保留一份',
          '开启前会备份 ' + poolDbName + ' 和 meta.json 并始终只保留最新一份备份 重复开启会覆盖旧备份' +
            (hasDedupe
              ? '随后合并历史同步产生的重复副本 每组保留一份 并删除其余副本的数据库记录和消息文件 如出现异常 可用恢复备份还原'
              : '随后把现有会话的归属迁到当前账号 会话正文随归属一起移动到该账号目录 如出现异常 可用恢复备份还原'),
          '现有逐条连接会全部断开 改为所有会话和工作区都连接全部账号',
          hasDedupe
            ? '同一项目路径下由多个账号产生的重复工作区也会自动合并 保留一条并重新关联会话'
            : '',
          '分支副本会保留为独立会话 ' + clientName + ' 云端可能看到会话在不同账号间转移 属预期行为 如果云端同步异常 可用备份恢复',
          '开启后 自动同步所有会话和会话复制操作将停用',
        ].filter(Boolean),
        okText: '备份并开启',
        danger: true,
        onCancel: opts && typeof opts.onCancel === 'function' ? opts.onCancel : null,
        submit: function () { toggleSharedPool(true); },
      });
    }
    // 去重中断后把删掉的会话补回来。服务端按 id 从备份库取行、把隔离区正文搬回，
    // 不退出客户端也不覆盖数据库；成功后原位刷新列表，用户不用重启任何东西。
    function repairSharedPoolSessions() {
      if (!sessionsPane || sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return;
      sessionsState.sharedPoolBusy = true;
      updateSharedPoolButton();
      api('/api/sessions/shared-pool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'repair' }),
      }).then(function (result) {
        sessionsState.sharedPoolBusy = false;
        if (result && result.sharedPool) sessionsState.sharedPool = result.sharedPool;
        updateSharedPoolButton();
        var detail = (result && result.result) || {};
        var rows = Number(detail.rows) || 0;
        var files = Number(detail.files) || 0;
        toast('已补回 ' + rows + ' 条会话' + (files ? '和 ' + files + ' 个消息文件' : ''), false, root);
        loadSessions();
        return refreshSharedPoolState();
      }).catch(function (error) {
        sessionsState.sharedPoolBusy = false;
        updateSharedPoolButton();
        toast((error && error.message) || '原地补回未完成 请使用恢复备份', true, root);
        refreshSharedPoolState();
      });
    }
    function confirmRestoreBackup() {
      if (!sessionsPane || sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return;
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      if (!titleEl || !body || !okBtn || !cancelBtn) return;
      var pool = sessionsState.sharedPool || {};
      var backup = pool.backup || {};
      var when = backup.createdAt ? new Date(backup.createdAt) : null;
      var label = when && !isNaN(when.getTime()) ? when.toLocaleString() : '最近一次';
      var size = Number(backup.bytes) > 0 ? sessionCopySizeText(Number(backup.bytes)) : '';
      titleEl.textContent = '恢复共享池备份';
      body.innerHTML =
        '<div>' + esc('将用 ' + label + (size ? ' ' + size + '' : '') + ' 的备份覆盖当前 ' + (CAPS.poolDbName || 'workbuddy.db') + ' 会话数据库') + '</div>' +
        '<div>' + esc('恢复前会自动关闭 ' + (CAPS.clientName || 'WorkBuddy') + ' 恢复完成后自动重新打开 期间请勿手动启动客户端') + '</div>' +
        '<div>' + esc('恢复会同时关闭共享会话池 并还原开启前的自动同步配置 账号列表和其他设置不受影响') + '</div>' +
        '<div>' + esc('当前数据库会先做临时快照 恢复失败会自动回滚 不会丢失现有数据') + '</div>';
      okBtn.textContent = '恢复并重启';
      okBtn.disabled = false;
      okBtn.classList.remove('is-loading');
      okBtn.removeAttribute('aria-busy');
      cancelBtn.disabled = false;
      showSessModal(true);
      okBtn.onclick = function () { restoreSharedPoolBackup(); };
      cancelBtn.focus();
    }
    function restoreSharedPoolBackup() {
      if (!sessionsPane || sessionsState.restoreBackupBusy) return;
      var titleEl = sessionsPane.querySelector('#wbs-sess-modal-title');
      var body = sessionsPane.querySelector('#wbs-sess-modal-body');
      var okBtn = sessionsPane.querySelector('#wbs-sess-modal-ok');
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      sessionsState.restoreBackupBusy = true;
      updateSharedPoolButton();
      if (titleEl) titleEl.textContent = '正在恢复备份';
      if (body) body.textContent = '正在关闭 ' + (CAPS.clientName || 'WorkBuddy') + ' 并恢复会话数据库 完成后会自动重新打开 请稍候';
      if (okBtn) {
        okBtn.textContent = '正在恢复备份';
        okBtn.disabled = true;
        okBtn.classList.add('is-loading');
        okBtn.setAttribute('aria-busy', 'true');
      }
      // 恢复期间禁止关闭弹窗，避免用户误以为操作已取消。
      if (cancelBtn) cancelBtn.disabled = true;
      api('/api/sessions/shared-pool', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'restore-backup', confirm: true }),
      }).then(function (result) {
        // 已受理：客户端马上会被关闭并重启，保持弹窗状态等待重启即可。
        sessionsState.sharedPool = (result && result.sharedPool) || sessionsState.sharedPool;
        toast('正在恢复备份并重启 ' + (CAPS.clientName || 'WorkBuddy') + ' 请稍候', false, root);
        // 如果客户端因权限/进程问题没有退出，20 秒后恢复可重试状态，避免弹窗永久卡住。
        setBuildTimeout(function () {
          if (!sessionsState.restoreBackupBusy) return;
          sessionsState.restoreBackupBusy = false;
          updateSharedPoolButton();
          if (cancelBtn) cancelBtn.disabled = false;
          if (okBtn) {
            okBtn.classList.remove('is-loading');
            okBtn.removeAttribute('aria-busy');
          }
          // 后台恢复失败只会留在 daemon 状态里：把真实原因读回来，别只报一句
          // 「客户端未能退出」，那会把「进程状态无法确认」说成另一回事。
          refreshSharedPoolState().then(function (pool) {
            var interrupted = (pool && pool.restoreInterrupted) || {};
            var reason = interrupted.message ? String(interrupted.message) : '';
            toast('恢复备份未完成' + (reason ? reason + ' ' : '') +
              '请关闭 ' + (CAPS.clientName || 'WorkBuddy') + ' 后重试', true, root);
            updateSharedPoolNotice();
            if (!sessionsState.restoreBackupBusy) confirmRestoreBackup();
          });
        }, 20000);
      }).catch(function (e) {
        sessionsState.restoreBackupBusy = false;
        updateSharedPoolButton();
        if (cancelBtn) cancelBtn.disabled = false;
        if (okBtn) {
          okBtn.classList.remove('is-loading');
          okBtn.removeAttribute('aria-busy');
        }
        toast('恢复备份失败: ' + (e.message || e), true, root);
        confirmRestoreBackup();
      });
    }
    function shortWs(w) {
      var parts = String(w || '').replace(/\\/g, '/').split('/').filter(Boolean);
      return parts.length >= 2 ? parts.slice(-2).join('/') : w;
    }
    // 会话列表内事件委托：列表与挂到 body 的浮层共用同一套。
    var sessListClick = null;
    // 组头折叠三角：wsExpanded[key] === 0 是收起，再点一次回到默认条数。
    function toggleSessGroup(groupKey) {
      var key = String(groupKey || '');
      if (!key) return;
      sessionsState.wsExpanded[key] = sessionsState.wsExpanded[key] === 0 ? SESS_WS_INIT : 0;
      renderSessions();
    }
    // 全局折叠：任何一组还开着就全部收起，全收起时全部展开（展开到全部行）。
    function toggleAllSessGroups() {
      if (!sessionsPane) return;
      var toggles = sessionsPane.querySelectorAll('#wbs-sess-list [data-sess-part="group-toggle"]');
      if (!toggles.length) return;
      var anyExpanded = false;
      Array.prototype.forEach.call(toggles, function (btn) {
        if (btn.getAttribute('aria-expanded') === 'true') anyExpanded = true;
      });
      Array.prototype.forEach.call(toggles, function (btn) {
        var key = String(btn.getAttribute('data-ws') || '');
        if (!key) return;
        // 展开要看到全部行：Infinity 在 slice 里等价于「不截断」。
        sessionsState.wsExpanded[key] = anyExpanded ? 0 : Infinity;
      });
      renderSessions();
    }
    function updateFoldAllButton() {
      var btn = sessionsPane && sessionsPane.querySelector('#wbs-sess-fold');
      if (!btn) return;
      var toggles = sessionsPane.querySelectorAll('#wbs-sess-list [data-sess-part="group-toggle"]');
      var anyExpanded = false;
      Array.prototype.forEach.call(toggles, function (t) {
        if (t.getAttribute('aria-expanded') === 'true') anyExpanded = true;
      });
      var label = sessTr(anyExpanded ? '折叠全部' : '展开全部');
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-expanded', anyExpanded ? 'true' : 'false');
      btn.disabled = !toggles.length;
      var icon = btn.querySelector('.wbs-sess-fold-icon');
      // 与组头同一个三角：展开＝朝下，全部收起＝朝右。
      if (icon) icon.style.transform = anyExpanded ? '' : 'rotate(-90deg)';
    }
    // 窄档：容器宽度 < 560px 时隐藏组头最近活动、行菜单常显（样式跟随 is-narrow）。
    function syncSessNarrowUI(listEl) {
      if (!listEl || !listEl.classList || !listEl.classList.toggle) return;
      var width = Number(listEl.clientWidth) || 0;
      listEl.classList.toggle('is-narrow', width > 0 && width < 560);
    }
    // 列表重绘会把行按钮换成新节点：浮层挂到 body 上且记录着打开时的对象，
    // 静默刷新（5 秒轮询）不该把用户正在勾选的名单收掉；把锚点接到新按钮上继续用。
    // 行确实消失（被删除/被筛选掉）时才关闭。
    function reanchorSessPop(listEl) {
      if (!sessPopPopOpen) return;
      var open = sessPopPopOpen;
      var next = null;
      if (open.mode === 'targets') {
        next = sessionsPane && sessionsPane.querySelector('#wbs-sess-targets-btn');
      } else if (listEl && listEl.querySelectorAll) {
        var links = listEl.querySelectorAll('[data-sess-part="row-link"]');
        for (var i = 0; i < links.length; i++) {
          var b = links[i];
          if (String(b.getAttribute('data-link-kind') || '') !== String(open.mode) ||
              String(b.getAttribute('data-link-key') || '') !== String(open.key) ||
              String(b.getAttribute('data-link-uid') || '') !== String(open.uid || '') ||
              String(b.getAttribute('data-link-cwd') || '') !== String(open.cwd || '')) continue;
          next = b;
          break;
        }
      }
      if (!next) { closeSessPop(false); return; }
      if (sessPopButton && sessPopButton !== next) sessPopButton.setAttribute('aria-expanded', 'false');
      sessPopButton = next;
      next.setAttribute('aria-expanded', 'true');
      var pop = sessPopEl();
      if (pop && pop.hidden) pop.hidden = false;
      positionSessPop(next, pop);
    }
    // 会话列表内事件委托
    function bindSessEvents(listEl) {
      reanchorSessPop(listEl);
      if (!listEl.__wbsRowWired) {
        listEl.__wbsRowWired = true;
        // 滚动列表就收起连接浮层：浮层是固定定位，不会自己跟着滚。
        listEl.addEventListener('scroll', function () { closeSessPop(false); }, true);
      }
      // 列表与挂到 body 的浮层共用同一套委托，只实例化一次。
      if (!sessListClick) sessListClick = function (e) {
        var t = e.target;
        // 行 / 组头连接胶囊：打开账号多选浮层
        var linkBtn = t.closest ? t.closest('[data-sess-part="row-link"]') : null;
        if (linkBtn) {
          e.preventDefault();
          e.stopPropagation();
          var linkKind = linkBtn.getAttribute('data-link-kind');
          openSessPop(linkKind, {
            key: linkBtn.getAttribute('data-link-key'),
            uid: linkBtn.getAttribute('data-link-uid'),
            cwd: linkBtn.getAttribute('data-link-cwd'),
            linked: linkBtn.getAttribute('data-link-linked') === '1',
            ids: linkKind === 'task' ? taskGroupSessionIds() : null,
          }, linkBtn);
          return;
        }
        // 行尾删除：直接进原来的两级确认，不再经过省略号菜单。
        var delBtn = t.closest ? t.closest('[data-sess-part="row-delete"]') : null;
        if (delBtn) {
          e.preventDefault();
          e.stopPropagation();
          var delId = delBtn.getAttribute('data-id');
          if (delId) openDeleteModal([delId]);
          return;
        }
        // 行尾导出：单条即导出，格式在弹窗里选。
        var rowExp = t.closest ? t.closest('[data-sess-part="row-export"]') : null;
        if (rowExp) {
          e.preventDefault();
          e.stopPropagation();
          var expId = rowExp.getAttribute('data-id');
          if (expId) openSessionExportDialog([expId], '');
          return;
        }
        // 组头导出：整组会话打成一个包，导入后按记录里的工作区重建归属。
        var groupExp = t.closest ? t.closest('[data-sess-part="group-export"]') : null;
        if (groupExp) {
          e.preventDefault();
          e.stopPropagation();
          var expKey = groupExp.getAttribute('data-ws');
          var expKind = groupExp.getAttribute('data-gkind') || 'workspace';
          var expItems = groupSessionsForKey(expKey, expKind);
          if (!expItems.length) { toast('该分组当前没有可导出的会话', true, root); return; }
          openSessionExportDialog(expItems.map(function (s) { return s.id; }), expKind === 'task' ? '任务组' : '工作区');
          return;
        }
        // 组头删除：对象是这一组当前全部会话；断联账号的副本由后端保留。
        var groupDel = t.closest ? t.closest('[data-sess-part="group-delete"]') : null;
        if (groupDel) {
          e.preventDefault();
          e.stopPropagation();
          var delKey = groupDel.getAttribute('data-ws');
          var delKind = groupDel.getAttribute('data-gkind') || 'workspace';
          var delItems = groupSessionsForKey(delKey, delKind);
          if (!delItems.length) {
            var delSpaceId = String(groupDel.getAttribute('data-space-id') || '');
            if (delKind === 'workspace' && delSpaceId && groupDel.getAttribute('data-space-delete') === '1') {
              deleteEmptySpaceGroup(delSpaceId, delKey);
              return;
            }
            toast('该分组当前没有可删除的会话', true, root);
            return;
          }
          openDeleteModal(delItems.map(function (s) { return s.id; }));
          return;
        }
        // 组头折叠三角：展开/收起该组
        var groupToggle = t.closest ? t.closest('[data-sess-part="group-toggle"]') : null;
        if (groupToggle) {
          e.preventDefault();
          e.stopPropagation();
          toggleSessGroup(groupToggle.getAttribute('data-ws'));
          return;
        }
        // 空间/任务勾选
        var wsCheck = t.closest ? t.closest('.wbs-ws-check') : null;
        if (wsCheck) {
          var w = wsCheck.getAttribute('data-ws');
          var arr = filteredSessions().filter(function (s) {
            if (w === '__TASKS__') return isTaskSessionRecordUI(s);
            return sessionGroupKeyUI(s) === w;
          });
          var on = wsCheck.checked;
          arr.forEach(function (s) { sessionsState.selected[s.id] = on; });
          renderSessions();
          updateSessCount(); // 组头全选后同步刷新计数与复制/删除按钮显隐
          return;
        }
        // 展开按钮：只渲染「再显示 N 条」（data-action="expand"），收起统一走
        // 组头折叠三角，这里不再有 collapse 分支。
        var more = t.closest ? t.closest('.wbs-sess-more') : null;
        if (more) {
          var w2 = more.getAttribute('data-ws');
          var groupItems = filteredSessions().filter(function (s) {
            if (w2 === '__TASKS__') return isTaskSessionRecordUI(s);
            return sessionGroupKeyUI(s) === w2;
          });
          sessionsState.wsExpanded[w2] = groupItems.length;
          renderSessions();
          return;
        }
        // 单条勾选
        var check = t.closest ? t.closest('.wbs-sess-check') : null;
        if (check) {
          sessionsState.selected[check.getAttribute('data-id')] = check.checked;
          updateSessCount();
          return;
        }
        // 批量模式整行都能切换勾选，不必精准点中右侧小方框。
        var rowEl = t.closest ? t.closest('.wbs-sess-row') : null;
        if (rowEl && !rowEl.classList.contains('wbs-sess-row-empty')) {
          var rowId = rowEl.getAttribute('data-id');
          if (sessionsState.batchMode) {
            if (!rowId) return;
            e.preventDefault();
            e.stopPropagation();
            var nextOn = !(sessionsState.selected && sessionsState.selected[rowId]);
            if (nextOn) sessionsState.selected[rowId] = true;
            else if (sessionsState.selected) delete sessionsState.selected[rowId];
            var rowCheck = rowEl.querySelector ? rowEl.querySelector('.wbs-sess-check') : null;
            if (rowCheck) rowCheck.checked = nextOn;
            updateSessCount();
            return;
          }
          if (rowId) {
            e.preventDefault();
            e.stopPropagation();
            openCopiedSession(rowId);
          }
        }
      };
      listEl.onclick = sessListClick;
      // Enter / Space 与点击等价：只处理聚焦在行本身上的按键。
      listEl.onkeydown = function (e) {
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
        var row = e.target;
        if (!row || !row.classList || !row.classList.contains('wbs-sess-row')) return;
        if (row.classList.contains('wbs-sess-row-empty') || sessionsState.batchMode) return;
        var rowId = row.getAttribute('data-id');
        if (!rowId) return;
        e.preventDefault();
        openCopiedSession(rowId);
      };
      listEl.querySelectorAll('.wbs-sess-check').forEach(function (c) {
        c.addEventListener('change', function () {
          sessionsState.selected[this.getAttribute('data-id')] = this.checked;
          updateSessCount();
        });
      });
    }
    function updateSessCount() {
      var n = filteredSessions().filter(function (s) { return sessionsState.selected[s.id]; }).length;
      var countEl = sessionsPane.querySelector('#wbs-sess-count');
      updateSessionSummary(countEl);
      // 状态行单独成行后，没有统计内容时不能留一条空白；批量选择入口也在这一行，
      // 进入批量后概要行必须继续存在，否则退出按钮就跟着消失了。
      var statusRow = countEl && countEl.parentNode;
      if (statusRow && statusRow.classList && statusRow.classList.contains('wbs-sess-status')) {
        statusRow.hidden = !countEl.innerHTML;
      }
      // 批量模式下「已选 N」显示在概要行内
      var bc = sessionsPane.querySelector('#wbs-sess-batch-count');
      if (bc) bc.textContent = typeof sessSelectedLabel === 'function' ? sessSelectedLabel(n) : ('已选 ' + n);
      // 批量动作按钮（同步 / 导出 / 删除）只在选择模式出现，未选中时置灰；
      // 导出运行中单独禁用。同步走多账号复制，共享池开启时由入口先提示关池。
      var cp = sessionsPane.querySelector('#wbs-sess-copy');
      var ex = sessionsPane.querySelector('#wbs-sess-export');
      var dl = sessionsPane.querySelector('#wbs-sess-delete');
      if (cp) {
        cp.hidden = !sessionsState.batchMode;
        cp.disabled = !n;
      }
      if (ex) {
        ex.hidden = !sessionsState.batchMode;
        ex.disabled = !n || !!(sessionsState.exportJob && sessionsState.exportJob.running);
      }
      if (dl) {
        dl.hidden = !sessionsState.batchMode;
        dl.disabled = !n;
      }
      if (typeof syncSessStatusRail === 'function') syncSessStatusRail();
      // 只剩空分组时不要让人进批量模式：进去以后复制/删除/同步都因为「已选 0」
      // 而隐藏，只剩一个「取消」，看起来像按钮坏了。
      var batchBtn = sessionsPane.querySelector('#wbs-sess-batch');
      if (batchBtn) {
        batchBtn.disabled = !sessionsState.batchMode && filteredSessions().length === 0;
        var batchLabel = sessionsState.batchMode ? '退出选择' : '批量选择';
        if (typeof sessTr === 'function') batchLabel = sessTr(batchLabel);
        batchBtn.textContent = batchLabel;
        if (typeof batchBtn.setAttribute === 'function') {
          batchBtn.setAttribute('aria-pressed', sessionsState.batchMode ? 'true' : 'false');
        }
        if (batchBtn.classList && batchBtn.classList.toggle) {
          batchBtn.classList.toggle('is-active', !!sessionsState.batchMode);
        }
      }
      // 单个会话勾选后同步所属工作区框：全选打勾、部分选中显示横线。
      if (typeof syncSessWsChecks === 'function') syncSessWsChecks();
      syncCheckAllBtn();
    }
    // 批量模式下按当前勾选情况刷新每个工作区 / 任务组的组头复选框。
    function syncSessWsChecks() {
      if (!sessionsPane) return;
      var listEl = sessionsPane.querySelector('#wbs-sess-list');
      if (!listEl || !listEl.querySelectorAll) return;
      var checks = listEl.querySelectorAll('.wbs-ws-check');
      if (!checks || !checks.length) return;
      var all = filteredSessions();
      for (var i = 0; i < checks.length; i++) {
        var w = String(checks[i].getAttribute('data-ws') || '');
        var total = 0, selected = 0;
        for (var j = 0; j < all.length; j++) {
          var s = all[j];
          var hit = w === '__TASKS__' ? isTaskSessionRecordUI(s) : sessionGroupKeyUI(s) === w;
          if (!hit) continue;
          total += 1;
          if (sessionsState.selected && sessionsState.selected[s.id]) selected += 1;
        }
        var mixed = selected > 0 && selected < total;
        checks[i].checked = total > 0 && selected === total;
        checks[i].indeterminate = mixed;
        if (typeof checks[i].setAttribute === 'function') {
          checks[i].setAttribute('aria-checked', mixed ? 'mixed' : (checks[i].checked ? 'true' : 'false'));
        }
      }
    }
    // 全选按钮：根据当前是否全选切换图标（勾选框 空/勾选 两种状态）与文案
    function syncCheckAllBtn() {
      if (!sessionsPane) return;
      var btn = sessionsPane.querySelector('#wbs-sess-check-all');
      if (!btn) return;
      var selectable = filteredSessions();
      var allSel = selectable.length > 0 && selectable.every(function (s) { return sessionsState.selected[s.id]; });
      btn.textContent = allSel ? '取消全选' : '全选';
    }
    // 人性化时间：刚刚 / x 分钟前 / x 小时前 / 昨天 / x 天前 / 日期
    function fmtHumanTime(ts) {
      if (!ts) return '-';
      var n = Number(ts);
      if (isNaN(n)) return String(ts);
      var ms = n < 1e12 ? n * 1000 : n;
      var diff = Date.now() - ms;
      var min = 60 * 1000, hour = 60 * min, day = 24 * hour;
      if (diff < min) return '刚刚';
      if (diff < hour) return Math.floor(diff / min) + ' 分钟前';
      if (diff < day) return Math.floor(diff / hour) + ' 小时前';
      if (diff < 2 * day) return '昨天';
      if (diff < 30 * day) return Math.floor(diff / day) + ' 天前';
      var d = new Date(ms);
      var p = function (x) { return String(x).padStart(2, '0'); };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    }

    // 事件绑定（元素在 buildSessionsPane 之后才存在）
    // 批量模式用批量条替换筛选行与状态行，控件禁用后由批量条接管操作。
    function setSessBatchBar(on) {
      var bar = sessionsPane.querySelector('#wbs-sess-batchbar');
      var filters = sessionsPane.querySelector('.wbs-sess-filters');
      var statusRow = sessionsPane.querySelector('.wbs-sess-status');
      var syncbar = sessionsPane.querySelector('#wbs-sess-syncbar');
      var linkbar = sessionsPane.querySelector('#wbs-sess-linkbar');
      var batchBtn = sessionsPane.querySelector('#wbs-sess-batch');
      if (on) closeSessMoreMenu(false);
      sessionsPane.querySelectorAll('.wbs-sess-filters button,.wbs-sess-filters select,#wbs-sess-mode-seg button,#wbs-sess-targets-btn,#wbs-sess-graph-btn,#wbs-sess-other,#wbs-sess-import,#wbs-sess-duplicates,#wbs-sess-purge,#wbs-sess-refresh,#wbs-sess-search,#wbs-sess-search-clear,#wbs-sess-auto-automations,#wbs-sess-official-scope-select,#wbs-sess-official-list').forEach(function (control) {
        control.disabled = !!on;
      });
      updateAutoCopyAllButton();
      // 定时任务同步开关与执行范围自己也算忙碌态，退出批量时按真实状态复原，
      // 不能一律点亮成可点。
      if (typeof updateAutomationSyncButton === 'function') updateAutomationSyncButton();
      if (typeof updateSharedPoolButton === 'function') updateSharedPoolButton();
      if (filters) filters.hidden = !!on;
      // 概要行与批量选择按钮保持常驻：入口在概要行，退出也必须点得到它。
      if (statusRow) statusRow.hidden = false;
      // 同步定时任务与筛选行同级：批量条接管这一屏时一起让位，避免两行工具抢视线。
      if (syncbar) syncbar.hidden = !!on;
      if (linkbar) linkbar.hidden = !!on;
      if (batchBtn) batchBtn.hidden = false;
      if (bar) bar.hidden = !on;
    }

    // 进入 / 退出批量选择：只看概要行与列表，勾选态落在 sessionsState.selected。
    function setSessBatchMode(on) {
      if (!sessionsPane) return;
      var next = !!on;
      if (next) {
        // 批量只对列表里的会话生效：先退出搜索态，勾选不会落到隐藏的搜索结果上。
        clearSessionSearch();
        var resultsBox = sessionsPane.querySelector('#wbs-sess-search-results');
        if (resultsBox) { resultsBox.hidden = true; resultsBox.innerHTML = ''; }
        var listBox = sessionsPane.querySelector('#wbs-sess-list');
        if (listBox) listBox.hidden = false;
      }
      sessionsState.batchMode = next;
      sessionsState.selected = {};
      setSessBatchBar(next);
      renderSessions();
      updateSessCount();
    }

    // 同步设置 / 其他设置弹窗：遮罩复用 wbs-modal-mask，统一用 hidden 属性开合。
    var sessModalFocusReturn = {};
    // 「默认隐藏、按状态显示」的控件（如恢复备份 / 切回当前账号）用 hidden 开合，
    // hidden 之外的隐藏方式（祖先 display:none、未布局）仍可能让焦点落到不可见元素上，
    // 所以焦点与 Tab 循环都只取真正渲染出来的控件（offsetParent 为 null 的跳过）。
    function sessPopupControls(mask) {
      return Array.prototype.filter.call(
        mask.querySelectorAll('button:not(:disabled):not([hidden]),select:not(:disabled),input:not(:disabled)'),
        function (el) { return el.offsetParent !== null; }
      );
    }
    function openSessModal(id) {
      var mask = sessionsPane && sessionsPane.querySelector('#' + id);
      if (!mask) return;
      sessModalFocusReturn[id] = document.activeElement;
      mask.hidden = false;
      setBuildTimeout(function () {
        if (!mask.isConnected || mask.hidden) return;
        var target = sessPopupControls(mask)[0];
        if (target) target.focus();
      }, 0);
    }
    function closeSessModal(id) {
      var mask = sessionsPane && sessionsPane.querySelector('#' + id);
      if (!mask) return;
      mask.hidden = true;
      var back = sessModalFocusReturn[id];
      sessModalFocusReturn[id] = null;
      if (back && back.isConnected && back.focus) back.focus();
    }
    function wireSessPopup(id) {
      if (!sessionsPane) return;
      var mask = sessionsPane.querySelector('#' + id);
      if (!mask) return;
      mask.addEventListener('click', function (event) {
        if (event.target === mask) { closeSessModal(id); return; }
        var closer = event.target && event.target.closest ? event.target.closest('[data-close]') : null;
        if (closer && mask.contains(closer)) closeSessModal(id);
      });
      mask.addEventListener('keydown', function (event) {
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); closeSessModal(id); return; }
        if (event.key !== 'Tab') return;
        var controls = sessPopupControls(mask);
        if (!controls.length) return;
        var first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      });
    }

    // 其他设置：低频工具收进下拉菜单。菜单挂在按钮所在的相对定位容器里，
    // 贴着按钮右缘向左展开；点外 / Esc / 选中任一项即收起，不再占一个遮罩弹窗。
    var sessMoreMenuOpen = false;
    function sessMoreMenuEl() { return sessionsPane && sessionsPane.querySelector('#wbs-sess-other-menu'); }
    function sessMoreTriggerEl() { return sessionsPane && sessionsPane.querySelector('#wbs-sess-other'); }
    function sessMoreMenuItems() {
      var menu = sessMoreMenuEl();
      if (!menu) return [];
      return Array.prototype.filter.call(menu.querySelectorAll('[role="menuitem"]'), function (item) {
        return !item.hidden && !item.disabled;
      });
    }
    function closeSessMoreMenu(restoreFocus) {
      if (!sessMoreMenuOpen) return;
      sessMoreMenuOpen = false;
      var menu = sessMoreMenuEl();
      var trigger = sessMoreTriggerEl();
      if (menu) menu.hidden = true;
      if (trigger) {
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus && trigger.focus) trigger.focus();
      }
    }
    function openSessMoreMenu() {
      var menu = sessMoreMenuEl();
      var trigger = sessMoreTriggerEl();
      if (!menu || !trigger) return;
      sessMoreMenuOpen = true;
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      var items = sessMoreMenuItems();
      if (items.length) items[0].focus();
    }
    function wireSessMoreMenu() {
      var trigger = sessMoreTriggerEl();
      var menu = sessMoreMenuEl();
      if (trigger) trigger.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (sessMoreMenuOpen) closeSessMoreMenu(true);
        else openSessMoreMenu();
      });
      if (menu) {
        // 选中任一项先收起：后面可能开确认弹窗或文件选择，菜单不能压在它们上面。
        menu.addEventListener('click', function (event) {
          var item = event.target && event.target.closest ? event.target.closest('[role="menuitem"]') : null;
          if (item) closeSessMoreMenu(false);
        });
        menu.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSessMoreMenu(true); return; }
          if (event.key === 'Tab') { closeSessMoreMenu(false); return; }
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
          var items = sessMoreMenuItems();
          if (!items.length) return;
          event.preventDefault();
          var index = items.indexOf(document.activeElement);
          var next;
          if (event.key === 'Home') next = 0;
          else if (event.key === 'End') next = items.length - 1;
          else if (index < 0) next = event.key === 'ArrowUp' ? items.length - 1 : 0;
          else next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          if (items[next] && items[next].focus) items[next].focus();
        });
      }
      // 点面板其它位置收起：捕获阶段判定，列表行自己的点击不会把这步吃掉。
      listen(document, 'pointerdown', function (event) {
        if (!sessMoreMenuOpen) return;
        var t = event.target;
        if (t && t.closest && (t.closest('#wbs-sess-other-menu') || t.closest('#wbs-sess-other'))) return;
        closeSessMoreMenu(false);
      }, true);
    }

    function wireSessionsPane() {
      // 窄档跟随容器宽度：窗口拉窄后组头的最近活动与行菜单显隐要立刻跟上。
      listen(window, 'resize', function () {
        syncSessNarrowUI(sessionsPane && sessionsPane.querySelector('#wbs-sess-list'));
      });
      var searchInput = sessionsPane.querySelector('#wbs-sess-search');
      var searchClear = sessionsPane.querySelector('#wbs-sess-search-clear');
      if (searchInput) {
        searchInput.addEventListener('input', function () { scheduleSessionSearch(300); });
        searchInput.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') { event.preventDefault(); clearSessionSearch(); }
          if (event.key === 'Enter') { event.preventDefault(); scheduleSessionSearch(0); }
        });
      }
      if (searchClear) searchClear.addEventListener('click', function () {
        clearSessionSearch();
        if (searchInput) searchInput.focus();
      });
      var accountSel = sessionsPane.querySelector('#wbs-sess-account-select');
      if (accountSel) accountSel.addEventListener('change', function (event) {
        if (accountSel.value !== '__retry__') return;
        // 命中失败项时不要按 uid 解析，直接重拉账号列表
        if (event && event.stopImmediatePropagation) event.stopImmediatePropagation();
        accountSel.innerHTML = '<option value="">加载中</option>';
        loadSessionAccounts();
      });
      var exportCard = sessionsPane.querySelector('#wbs-sess-export-progress');
      if (exportCard) {
        sessionsState.exportModal = exportCard;
        // This dialog belongs to the WorkDaddy panel. Appending it to body
        // puts it in a lower stacking context than .wbs-root, so the panel
        // can cover the dialog. Keep it inside .wbs-panel and reuse the
        // panel-scoped modal mask used by the other WorkDaddy dialogs.
        var panel = root && root.querySelector('.wbs-panel');
        if (panel) panel.appendChild(exportCard);
        registerDisposer(function () { exportCard.remove(); });
        exportCard.querySelector('[data-export-close]').addEventListener('click', dismissSessionExport);
        exportCard.addEventListener('click', function (event) {
          event.stopPropagation();
          if (event.target === exportCard) dismissSessionExport();
        });
        ['pointerdown', 'mousedown', 'keyup', 'wheel'].forEach(function (name) {
          exportCard.addEventListener(name, function (event) { event.stopPropagation(); });
        });
        exportCard.addEventListener('keydown', function (event) {
          event.stopPropagation();
          if (event.key === 'Escape') { event.preventDefault(); dismissSessionExport(); }
          if (event.key === 'Tab') {
            var controls = exportCard.querySelectorAll('button:not([hidden]):not(:disabled)');
            var first = controls[0], last = controls[controls.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
          }
        });
        exportCard.querySelector('[data-export-cancel]').addEventListener('click', function () {
          var job = sessionsState.exportJob;
          if (!job || !job.running) return;
          api('/api/sessions/export/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: job.id }) })
            .then(function (result) { renderSessionExport(result.job); pollSessionExport(job.id); })
            .catch(function (error) { toast(error.message, true, root); });
        });
        exportCard.querySelector('[data-export-open]').addEventListener('click', function () {
          var job = sessionsState.exportJob;
          if (!job || job.status !== 'completed') return;
          api('/api/sessions/export/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: job.id }) })
            .catch(function (error) { toast(error.message, true, root); });
        });
      }
      // 大小改下拉：本地过滤，不走服务端；切档清空勾选与展开态后重绘。
      var sizeSelect = sessionsPane.querySelector('#wbs-sess-size-select');
      if (sizeSelect) sizeSelect.addEventListener('change', function () {
        if (sessionsState.batchMode) return;
        var option = sizeSelect.options[sizeSelect.selectedIndex];
        sessionsState.minBytes = Number(option && option.getAttribute('data-min-bytes')) || 0;
        sessionsState.selected = {};
        sessionsState.wsExpanded = {};
        renderSessions();
        updateSessCount();
      });
      var autoCopyAllBtn = sessionsPane.querySelector('#wbs-sess-auto-all');
      if (autoCopyAllBtn) {
        autoCopyAllBtn.addEventListener('click', function () {
          toggleAutoCopyAll(autoCopyAllBtn.getAttribute('aria-checked') !== 'true');
        });
      }
      var autoAutomationBtn = sessionsPane.querySelector('#wbs-sess-auto-automations');
      if (autoAutomationBtn) {
        autoAutomationBtn.addEventListener('click', function () {
          toggleAutomationSync(autoAutomationBtn.getAttribute('aria-checked') !== 'true');
        });
      }
      // 同步方式三档：点已选档不做任何事，切档统一落到 setSyncMode 里确认。
      var modeSeg = sessionsPane.querySelector('#wbs-sess-mode-seg');
      if (modeSeg) {
        modeSeg.addEventListener('click', function (event) {
          var btn = event.target && event.target.closest ? event.target.closest('.wbs-sess-seg-btn') : null;
          if (!btn || btn.disabled || btn.hidden) return;
          setSyncMode(String(btn.getAttribute('data-mode') || 'off'));
        });
      }
      var graphBtn = sessionsPane.querySelector('#wbs-sess-graph-btn');
      if (graphBtn) {
        graphBtn.addEventListener('click', function () { openConnGraph(graphBtn); });
      }
      // 目标账号：连接浮层里的多选，应用时一次确认一次写盘。
      var targetsBtn = sessionsPane.querySelector('#wbs-sess-targets-btn');
      if (targetsBtn) {
        targetsBtn.addEventListener('click', function () { openSessPop('targets', {}, targetsBtn); });
      }
      var syncRetryBtn = sessionsPane.querySelector('#wbs-sess-sync-retry');
      if (syncRetryBtn) {
        syncRetryBtn.addEventListener('click', function () { loadSyncSettings(true); });
      }
      // 执行范围改成下拉：主界面一行放得下，也复用会话页统一的主题化下拉样式。
      var officialScopeSelect = sessionsPane.querySelector('#wbs-sess-official-scope-select');
      if (officialScopeSelect) {
        officialScopeSelect.addEventListener('change', function () {
          if (officialScopeSelect.disabled) return;
          setOfficialScope(officialScopeSelect.value);
        });
      }
      var officialTaskListBtn = sessionsPane.querySelector('#wbs-sess-official-list');
      if (officialTaskListBtn) {
        officialTaskListBtn.addEventListener('click', function () { openOfficialTaskWindow(); });
      }
      var sharedPoolBtn = sessionsPane.querySelector('#wbs-sess-shared-pool');
      if (sharedPoolBtn) {
        sharedPoolBtn.addEventListener('click', function () {
          if (sessionsState.sharedPoolBusy) return;
          if (isSharedPoolEnabledUI()) toggleSharedPool(false);
          else confirmSharedPoolEnable();
        });
      }
      var restoreBackupBtn = sessionsPane.querySelector('#wbs-sess-restore-backup');
      if (restoreBackupBtn) {
        restoreBackupBtn.addEventListener('click', function () {
          if (sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return;
          confirmRestoreBackup();
        });
      }
      var poolNoticeRepair = sessionsPane.querySelector('#wbs-sess-pool-notice-repair');
      if (poolNoticeRepair) {
        poolNoticeRepair.addEventListener('click', function () {
          if (sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return;
          repairSharedPoolSessions();
        });
      }
      var poolNoticeRestore = sessionsPane.querySelector('#wbs-sess-pool-notice-restore');
      if (poolNoticeRestore) {
        poolNoticeRestore.addEventListener('click', function () {
          if (sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return;
          confirmRestoreBackup();
        });
      }
      var reclaimOwnerBtn = sessionsPane.querySelector('#wbs-sess-reclaim-owner');
      if (reclaimOwnerBtn) {
        reclaimOwnerBtn.addEventListener('click', function () {
          if (sessionsState.sharedPoolBusy || sessionsState.restoreBackupBusy) return;
          wbsConfirm({
            title: '切回当前账号',
            lines: ['把归属其他账号的会话改到当前账号 不复制会话文件'],
            okText: '切回',
            onConfirm: function () { reclaimSharedPoolOwnership(); },
          });
        });
      }
      // 时间改下拉：范围由服务端按 range 下发，所以走 loadSessions 重新请求。
      var rangeSelect = sessionsPane.querySelector('#wbs-sess-range-select');
      if (rangeSelect) rangeSelect.addEventListener('change', function () {
        if (sessionsState.batchMode) return;
        sessionsState.range = rangeSelect.value || 'all';
        sessionsState.selected = {};
        sessionsState.wsExpanded = {};
        loadSessions();
        if (sessionsState.searchQuery) scheduleSessionSearch(0);
      });
      // 批量选择：入口在概要行右侧，进入后组头与行尾出现勾选框，再点一次退出。
      var batchBtn = sessionsPane.querySelector('#wbs-sess-batch');
      if (batchBtn) {
        batchBtn.addEventListener('click', function () {
          setSessBatchMode(!sessionsState.batchMode);
        });
      }
      // 全局折叠：一次收起或展开所有有行的分组。
      var foldAllBtn = sessionsPane.querySelector('#wbs-sess-fold');
      if (foldAllBtn) {
        foldAllBtn.addEventListener('click', function () { toggleAllSessGroups(); });
      }
      // 全部勾选/清空 toggle（多选框图标按钮）
      var checkAll = sessionsPane.querySelector('#wbs-sess-check-all');
      if (checkAll) {
        checkAll.addEventListener('click', function () {
          // 口径：全选只覆盖列表当前可见集合。时间范围由服务端按 range 下发，
          // 关键词搜索走独立结果列表且在进入批量时已清空，所以 filteredSessions()
          // 剩下的只有大小筛选，正是渲染出的 sessionsState.list 可见子集。
          var selectable = filteredSessions();
          var allSel = selectable.length > 0 && selectable.every(function (s) { return sessionsState.selected[s.id]; });
          sessionsState.selected = {};
          if (!allSel) selectable.forEach(function (s) { sessionsState.selected[s.id] = true; });
          renderSessions();
          updateSessCount();
        });
      }
      // 复制选中到目标账号（复制，非迁移：原会话保留）
      var copyBtn = sessionsPane.querySelector('#wbs-sess-copy');
      if (copyBtn) {
        copyBtn.addEventListener('click', function () {
          var ids = selectedSessIds();
          if (!ids.length) { toast('请先勾选要同步的会话', true, root); return; }
          openCopyModal(ids);
        });
      }
      var exportBtn = sessionsPane.querySelector('#wbs-sess-export');
      if (exportBtn) exportBtn.addEventListener('click', function () {
        var ids = selectedSessIds();
        if (!ids.length) { toast('请先勾选要导出的会话', true, root); return; }
        // 与行内、组头、连接图同一个导出入口：格式二选一与密码策略只维护一份。
        openSessionExportDialog(ids, '');
      });
      var importBtn = sessionsPane.querySelector('#wbs-sess-import');
      var importFile = sessionsPane.querySelector('#wbs-sess-import-file');
      if (importBtn && importFile) {
        importBtn.addEventListener('click', function () { importFile.click(); });
        importFile.addEventListener('change', function (event) {
          var file = event.target && event.target.files && event.target.files[0];
          event.target.value = '';
          if (!file) return;
          file.slice(0, 8).text().then(function (magic) {
            var binary = magic === 'WDS4\r\n\x1a\n' || magic === 'WDSU\r\n\x1a\n';
            // WDSU 是没有密码保护的新版包，导入端自动识别；这里直接把密码区收起来。
            return { binary: binary, noPassword: magic === 'WDSU\r\n\x1a\n' };
          }).then(function (probe) {
            return probe.binary ? probe : readTransferFile(file).then(function (text) {
              probe.content = text;
              return probe;
            });
          }).then(function (probe) {
            var content = probe.binary ? file : probe.content;
            var targetUid = sessionsState.uid === '' ? '' : (sessionsState.uid || sessionsState.currentUid || '');
            var target = sessionsState.accounts.find(function (account) { return account.uid === targetUid; });
            openSecureTransferModal({
              title: '导入会话',
              requirePassword: false,
              passwordHidden: probe.noPassword,
              passwordPlaceholder: '有密码的备份请输入密码',
              confirmText: '导入',
              keepOpenOnSuccess: true,
              busyText: '正在导入',
              hint: (targetUid ? '导入到 ' + (target ? resolveAccountLabel(target, '当前账号') : '当前账号') : '保留导出时的账号归属') +
                (probe.noPassword ? ' 该备份没有密码' : '') + ' 大备份需要几分钟',
              onConfirm: function (password) {
                var binary = content === file;
                var body;
                if (binary) {
                  var metadata = new TextEncoder().encode(JSON.stringify({ password: password, targetUid: targetUid }));
                  var prefix = new Uint8Array(4);
                  new DataView(prefix.buffer).setUint32(0, metadata.length);
                  body = new Blob([prefix, metadata, file], { type: 'application/octet-stream' });
                } else body = JSON.stringify({ content: content, password: password, targetUid: targetUid });
                return api('/api/sessions/import', {
                  method: 'POST',
                  headers: { 'content-type': binary ? 'application/octet-stream' : 'application/json' },
                  body: body,
                }).then(function (result) {
                var count = Number(result.count || (result.imported && result.imported.length) || 0);
                var lines = ['导入完成 成功 ' + count + ' 个会话'];
                if (result.withoutAttachments) lines.push('该备份不含附件 仅导入会话记录');
                if (result.failed) lines.push('失败 ' + result.failed + ' 个');
                var importErrors = Array.isArray(result.errors) ? result.errors : [];
                if (importErrors.length) {
                  lines.push('失败原因 ');
                  for (var ei = 0; ei < importErrors.length; ei++) lines.push('' + importErrors[ei]);
                }
                var summary = lines.join('\n');
                toast(summary, !!result.failed, root);
                loadSessions();
                return result;
              }); },
              successMessage: function (result) {
                var count = Number(result && (result.count || (result.imported && result.imported.length)) || 0);
                var lines = ['导入完成 成功 ' + count + ' 个会话'];
                if (result && result.withoutAttachments) lines.push('该备份不含附件 仅导入会话记录');
                if (result && result.failed) lines.push('失败 ' + result.failed + ' 个');
                var importErrors = result && Array.isArray(result.errors) ? result.errors : [];
                if (importErrors.length) {
                  lines.push('失败原因 ');
                  for (var ei = 0; ei < importErrors.length; ei++) lines.push('' + importErrors[ei]);
                }
                return lines.join('\n');
              },
              closeOnError: true,
              successDoneLabel: '关闭',
              errorDoneLabel: '关闭',
            });
          }).catch(function (error) { toast(error.message || '读取文件失败', true, root); });
        });
      }
      var duplicatesBtn = sessionsPane.querySelector('#wbs-sess-duplicates');
      if (duplicatesBtn) duplicatesBtn.addEventListener('click', openSessionDuplicatesModal);
      var purgeBtn = sessionsPane.querySelector('#wbs-sess-purge');
      if (purgeBtn) purgeBtn.addEventListener('click', openPurgeDeletedModal);
      // 空态提示让用户“点上方刷新”：这里必须真的有个能点的刷新按钮。
      var refreshBtn = sessionsPane.querySelector('#wbs-sess-refresh');
      if (refreshBtn) refreshBtn.addEventListener('click', function () {
        if (sessionsState.loading) return;
        loadSessions();
      });
      // 删除选中（批量栏按钮）：直接弹删除确认框（真实删除，弹窗内已警示不可恢复）
      var delBtn = sessionsPane.querySelector('#wbs-sess-delete');
      if (delBtn) {
        delBtn.addEventListener('click', function () {
          var ids = selectedSessIds();
          if (!ids.length) { toast('请先勾选要删除的会话', true, root); return; }
          openDeleteModal(ids);
        });
      }
      // 取消（退出批量模式，恢复工具栏右侧按钮）
      var doneBtn = sessionsPane.querySelector('#wbs-sess-done');
      if (doneBtn) {
        doneBtn.addEventListener('click', function () {
          setSessBatchMode(false);
          // 退出批量后列表必须是可见的那一份，搜索结果区连同内容一起清掉
          var resultsBox = sessionsPane.querySelector('#wbs-sess-search-results');
          if (resultsBox) { resultsBox.hidden = true; resultsBox.innerHTML = ''; }
          var statusEl = sessionsPane.querySelector('#wbs-sess-search-status');
          if (statusEl) statusEl.textContent = '';
        });
      }
      // 弹窗取消
      var cancelBtn = sessionsPane.querySelector('#wbs-sess-modal-cancel');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', function () { showSessModal(false); });
      }
      var mask = sessionsPane.querySelector('#wbs-sess-modal');
      if (mask) {
        mask.addEventListener('click', function (e) { if (e.target === mask) showSessModal(false); });
        mask.addEventListener('keydown', function (e) {
          e.stopPropagation();
          if (e.key === 'Escape') { e.preventDefault(); showSessModal(false); return; }
          if (e.key !== 'Tab') return;
          // 与同步设置弹窗口径一致：只取真正渲染出来的可见控件做 Tab 环。
          var controls = sessPopupControls(mask);
          if (!controls.length) return;
          var first = controls[0], last = controls[controls.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        });
      }
      wireSessPop();
      wireSessMoreMenu();
      // 弹窗骨架一就位就按「正在读取同步设置」渲染一次：三档 disabled 且不落选中，
      // 否则首次打开是三个都没选的空档。读到设置后由 loadSyncSettings 重画。
      renderSyncSettings();
      wireSyncOnboarding();
    }
