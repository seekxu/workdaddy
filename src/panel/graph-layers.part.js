    // ===== 图层状态（PS 图层面板那套）=====
    // hidden 按 kind:key 记显隐，open 记三段开合，query 记搜索词；全部记在本机，
    // 下次打开保持上次的视角。focus 是本次打开的多选集（Ctrl 添点、Shift 连选），
    // 节点 id 会变，所以不落盘：存下来下次会开出一张空图。
    var connLayerState = null;
    // 键按产品分开（与导出格式同因）：sessionsState 没有 profileId 字段，
    // 取 PROFILE_ID；四产品的 file:// 渲染进程可能共用 localStorage。
    function connLayerStoreKey() {
      return 'workdaddy.connLayers.v1.' + String(PROFILE_ID || 'default');
    }
    function readConnLayerState() {
      if (connLayerState) return connLayerState;
      // 账号列在右侧独立一栏，默认展开；旧存档里收起的账号段不再沿用，免得右栏只剩一个段头。
      var base = { hidden: {}, focus: [], query: '', open: { workspace: true, account: true, session: false }, view: 'lines', draw: 'bundle' };
      try {
        var raw = window.localStorage && window.localStorage.getItem(connLayerStoreKey());
        if (raw) {
          var parsed = JSON.parse(raw) || {};
          if (parsed.hidden && typeof parsed.hidden === 'object') base.hidden = parsed.hidden;
          if (parsed.open && typeof parsed.open === 'object') {
            Object.keys(base.open).forEach(function (key) {
              if (key === 'account') return;
              if (typeof parsed.open[key] === 'boolean') base.open[key] = parsed.open[key];
            });
          }
          if (typeof parsed.query === 'string') base.query = parsed.query;
          if (parsed.view === 'lines' || parsed.view === 'matrix') base.view = parsed.view;
          if (parsed.draw === 'lines' || parsed.draw === 'bundle') base.draw = parsed.draw;
        }
      } catch (_) {}
      connLayerState = base;
      return base;
    }
    function saveConnLayerState() {
      var state = readConnLayerState();
      try {
        if (!window.localStorage) return;
        window.localStorage.setItem(connLayerStoreKey(), JSON.stringify({ hidden: state.hidden, open: state.open, query: state.query, view: state.view, draw: state.draw }));
      } catch (_) {}
    }
    function connLayerId(kind, key) { return kind + ':' + String(key); }
    // id 拆回 kind/key：key 可能是带盘符的路径，只按第一个冒号切。
    function connLayerRef(id) {
      var text = String(id || '');
      var at = text.indexOf(':');
      if (at < 0) return null;
      return { id: text, kind: text.slice(0, at), key: text.slice(at + 1) };
    }
    function connFocusIds() {
      var list = readConnLayerState().focus;
      if (!Array.isArray(list)) return [];
      return list.map(function (item) { return item && item.id; }).filter(Boolean);
    }
    function connFocusSet(ids) {
      readConnLayerState().focus = (ids || []).map(connLayerRef).filter(Boolean);
    }
    function connFocusToggle(id) {
      var current = connFocusIds();
      var at = current.indexOf(id);
      if (at >= 0) current.splice(at, 1);
      else current.push(id);
      connFocusSet(current);
      return current.length;
    }
    function connFocusOnly(id) {
      var current = connFocusIds();
      connFocusSet(current.length === 1 && current[0] === id ? [] : [id]);
    }
    function connFocusRange(order, a, b) {
      var lo = Math.min(a, b);
      var hi = Math.max(a, b);
      connFocusSet(order.slice(lo, hi + 1));
    }
    // 可见性只由搜索与眼睛决定；多选不再隐藏节点，只把无关的减淡（选中时布局不跳）。
    function connLayerFilter(groups, accounts) {
      var state = readConnLayerState();
      var query = String(state.query || '').trim().toLowerCase();
      var focusList = Array.isArray(state.focus) ? state.focus : [];
      var related = null;
      if (focusList.length) {
        related = Object.create(null);
        focusList.forEach(function (focus) {
          if (!focus || !focus.id) return;
          related[focus.id] = true;
          if (focus.kind === 'workspace' || focus.kind === 'task') {
            groups.forEach(function (group) {
              if (String(group.key) !== String(focus.key)) return;
              group.sessions.forEach(function (s) { related['session:' + s.id] = true; });
              if (group.uids === null) related['account:all'] = true;
              else (group.uids || []).forEach(function (uid) { related['account:' + uid] = true; });
            });
          } else if (focus.kind === 'session') {
            groups.forEach(function (group) {
              var groupKind = group.isTaskGroup ? 'task' : 'workspace';
              group.sessions.forEach(function (s) {
                if (String(s.id) !== String(focus.key)) return;
                related[connLayerId(groupKind, group.key)] = true;
                // 按有效名单高亮：只写了工作区名单的会话继承的是那颗账号，不是「全部账号」。
                var focusUids = connSessionUids(s, group);
                if (focusUids === null) related['account:all'] = true;
                else (focusUids || []).forEach(function (uid) { related['account:' + uid] = true; });
              });
            });
          } else if (focus.kind === 'account') {
            groups.forEach(function (group) {
              var groupKind = group.isTaskGroup ? 'task' : 'workspace';
              var groupUids = connGroupUids(group);
              var groupHit = focus.key === 'all' ? groupUids === null : (groupUids || []).indexOf(focus.key) >= 0;
              if (groupHit) related[connLayerId(groupKind, group.key)] = true;
              group.sessions.forEach(function (s) {
                var sessionUids = connSessionUids(s, group);
                var hit = focus.key === 'all' ? sessionUids === null : (sessionUids || []).indexOf(focus.key) >= 0;
                if (!hit) return;
                related['session:' + s.id] = true;
                related[connLayerId(groupKind, group.key)] = true;
              });
            });
          }
        });
      }
      function visible(kind, key, label) {
        var id = connLayerId(kind, key);
        if (query && String(label || '').toLowerCase().indexOf(query) < 0) return false;
        if (state.hidden[id]) return false;
        return true;
      }
      return {
        related: related,
        nodeVisible: visible,
        nodeRelated: function (kind, key) { return !related || !!related[connLayerId(kind, key)]; },
        accountVisible: function (uid) { return visible('account', uid, connGraphUidLabel(uid)); },
        // 「全部账号」是汇总用的伪节点，不参与搜索：一搜就把总线连同连线一起收掉，
        // 图上会突然一条线都不剩，看起来像坏了。
        allVisible: function () { return !state.hidden['account:all']; },
      };
    }
    // 左栏：三段可折叠，段头眼睛管整段，每项一个眼睛；点行多选（Ctrl 加减、Shift 连选）。
    function renderConnLayers(groups, accounts) {
      var listEl = document.getElementById('wbs-conn-layers-list');
      if (!listEl) return;
      var state = readConnLayerState();
      var query = String(state.query || '').trim().toLowerCase();
      var focusIds = connFocusIds();
      // 行与画布共用同一份色卡：账号按在账号表里的序号取色，工作区与会话的色块就是
      // 它们当前连着的账号颜色；池里一切都是「全部账号」那一个靛蓝。
      var accColors = Object.create(null);
      accounts.forEach(function (account, index) {
        accColors[String(account.uid || '')] = connAccColor(index);
      });
      function accentColors(uids) {
        if (connGraphReadOnly() || uids === null || uids === undefined) return [connAllColor()];
        var out = [];
        (uids || []).forEach(function (uid) {
          var color = accColors[String(uid)];
          if (color && out.indexOf(color) < 0) out.push(color);
        });
        return out;
      }
      function eyeSvg(on) {
        return '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          (on
            ? '<path d="M1.4 8s2.4-4.2 6.6-4.2S14.6 8 14.6 8s-2.4 4.2-6.6 4.2S1.4 8 1.4 8z"/><circle cx="8" cy="8" r="1.7"/>'
            : '<path d="M2.2 11.8C1.5 10.9 1.4 8 1.4 8s2.4-4.2 6.6-4.2c1.5 0 2.7.5 3.7 1.2"/><path d="M6.2 6.4A1.7 1.7 0 0 0 8 9.7"/><path d="M3 3l10 10"/>') +
          '</svg>';
      }
      function eye(id, on, title) {
        return '<button class="wbs-conn-eye' + (on ? '' : ' is-off') + '" type="button" data-layer-eye="' + escAttr(id) + '"' +
          ' aria-pressed="' + (on ? 'true' : 'false') + '" title="' + escAttr(title) + '" aria-label="' + escAttr(title) + '">' +
          eyeSvg(on) + '</button>';
      }
      // 行首色块：单账号是一根实色竖条，工作区与会话是多块并排的颜色，跟着连了哪几颗账号走。
      // 选中时色块加宽点亮，选中态的颜色就是这颗账号或这几颗账号自己的颜色。
      function row(kind, key, label, on, accents) {
        var id = connLayerId(kind, key);
        var isFocus = focusIds.indexOf(id) >= 0;
        var colors = (accents || []).slice(0, 6);
        var bars = '';
        colors.forEach(function (color) {
          bars += '<i style="background:' + color + '"></i>';
        });
        var mark = '<span class="wbs-conn-rowmark' + (colors.length > 1 ? ' is-multi' : '') + '" aria-hidden="true">' + bars + '</span>';
        var tint = colors.length
          ? ' style="--wbs-row-accent:' + colors[0] + ';--wbs-row-tint:' + connRgbaTone(colors[0], 0.12, 0.20) + '"'
          : '';
        return '<div class="wbs-conn-layerrow' + (isFocus ? ' is-focus' : '') + (colors.length > 1 ? ' is-multi' : '') + (on ? '' : ' is-off') +
          '" data-layer-row="' + escAttr(id) + '"' +
          ' data-layer-kind="' + escAttr(kind) + '" data-layer-key="' + escAttr(key) + '"' +
          ' role="button" tabindex="0" title="' + escAttr(label) + '"' + tint + '>' +
          mark +
          '<span class="wbs-conn-layerlabel">' + esc(label) + '</span>' +
          eye(id, on, on ? '隐藏该节点' : '显示该节点') +
          '</div>';
      }
      // 段头眼睛：整段一起显隐。有任意一项还看得见就整段收起，全收起了就整段展开。
      function sectionEye(kind, ids) {
        var hiddenCount = ids.filter(function (id) { return state.hidden[id]; }).length;
        var allHidden = ids.length > 0 && hiddenCount === ids.length;
        var on = !allHidden;
        var title = on ? '隐藏这一段的全部节点' : '显示这一段的全部节点';
        return '<button class="wbs-conn-eye wbs-conn-seceye' + (on ? '' : ' is-off') + '" type="button" data-layer-sec-eye="' + escAttr(kind) + '"' +
          ' aria-pressed="' + (on ? 'true' : 'false') + '" title="' + escAttr(title) + '" aria-label="' + escAttr(title) + '">' +
          eyeSvg(on) + '</button>';
      }
      function section(kind, title, items, ids) {
        var open = state.open[kind] !== false;
        var html = '<div class="wbs-conn-layersec' + (open ? '' : ' is-closed') + '">' +
          '<div class="wbs-conn-layerheadrow">' +
          '<button class="wbs-conn-layerhead" type="button" data-layer-sec="' + escAttr(kind) + '" aria-expanded="' + (open ? 'true' : 'false') + '">' +
          '<svg class="wbs-conn-layersec-icon" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.6 6 8 10.4 12.4 6"/></svg>' +
          '<span class="wbs-conn-layerhead-label">' + esc(title) + '</span>' +
          '<span class="wbs-conn-layercount">' + items.length + '</span>' +
          '</button>' +
          sectionEye(kind, ids) +
          '</div>' +
          '<div class="wbs-conn-layersec-body">';
        items.forEach(function (item) { html += item; });
        if (!items.length) html += '<div class="wbs-conn-layerempty">没有匹配的节点</div>';
        return html + '</div></div>';
      }
      var workspaceRows = [];
      var sessionRows = [];
      var workspaceIds = [];
      var sessionIds = [];
      groups.forEach(function (group) {
        var groupKind = group.isTaskGroup ? 'task' : 'workspace';
        if (!query || String(group.label || '').toLowerCase().indexOf(query) >= 0) {
          workspaceRows.push(row(groupKind, group.key, group.label, !state.hidden[connLayerId(groupKind, group.key)], accentColors(group.uids)));
          workspaceIds.push(connLayerId(groupKind, group.key));
        }
        group.sessions.forEach(function (s) {
          var title = String(s.customTitle || s.title || '无标题');
          if (query && title.toLowerCase().indexOf(query) < 0) return;
          sessionRows.push(row('session', s.id, title, !state.hidden[connLayerId('session', s.id)], accentColors(s.__connUids !== undefined ? s.__connUids : group.uids)));
          sessionIds.push(connLayerId('session', s.id));
        });
      });
      var accountRows = [];
      var accountIds = [];
      // 池里账号不参与连接，图层里的账号段整段收掉；留一列点了没反应的账号
      // 只会让人以为还有别的连接方式。
      if (!connGraphReadOnly()) {
        accounts.forEach(function (account) {
          var uid = String(account.uid || '');
          accountRows.push(row('account', uid, connGraphUidLabel(uid), !state.hidden[connLayerId('account', uid)], [accColors[uid] || connAllColor()]));
          accountIds.push(connLayerId('account', uid));
        });
      }
      // 连选顺序按视觉顺序：左栏工作区、会话在前，右栏账号在最后；同栏连选不会跨到另一侧。
      connLayerOrder = workspaceIds.concat(sessionIds, accountIds);
      if (connLayerAnchor >= connLayerOrder.length) connLayerAnchor = -1;
      // 节点增删后旧锚点可能越界：清掉，Shift 才不会截出一段空区间。
      if (connLayerSelAnchor >= connLayerOrder.length) connLayerSelAnchor = -1;
      listEl.innerHTML =
        section('workspace', '工作区', workspaceRows, workspaceIds) +
        section('session', '会话', sessionRows, sessionIds);
      // 账号独立一栏放在画布右侧：和左侧的工作区、会话分开，眼睛与折叠照旧只改本机状态。
      var accListEl = document.getElementById('wbs-conn-layers-accounts');
      if (accListEl) {
        accListEl.innerHTML = connGraphReadOnly() ? '' : section('account', '账号', accountRows, accountIds);
      }
      var clearBtn = document.getElementById('wbs-conn-search-clear');
      if (clearBtn) clearBtn.hidden = !query;
    }

