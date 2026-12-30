    // ===== 占用网格：悬浮液面计即出，贴在小窗外侧，不压住小窗 =====
    // 整窗格数跟随上下文窗口放大（每格约 1500 token，24 列矩阵）：
    // 300K 档 9 行 216 格、1M 档 28 行 672 格，窗口随之变大而不是固定小块。
    // 一格只属于一个分类（按格中点落在哪个分类的占比区间），只画单色；
    // 占用从第一行连续铺下来，没占满的格子全部落在最下面。
    var WBS_USAGE_GRID_COLUMNS = 24;
    var WBS_USAGE_GRID_TOKENS_PER_CELL = 1500;
    var WBS_USAGE_GRID_MIN_ROWS = 5;
    var WBS_USAGE_GRID_MAX_ROWS = 30;
    var WBS_USAGE_GRID_FREE_KEY = '__free';
    function usageContextGridLimit(metrics) {
      // 格数必须和上下文百分比、剩余 token 共用同一生效分母（limitTokens）。
      // 不能优先取 selectedLength：滑条草稿档位可以大于宿主当前生效上限，
      // 那样格子按 1M 档铺、百分比却按 300K 算，格数与读数会互相矛盾。
      var limit = Number(metrics && metrics.limitTokens);
      if (isFinite(limit) && limit > 0) return limit;
      var official = metrics && metrics.official;
      var selected = Number(official && (official.limit || official.selectedLength));
      return isFinite(selected) && selected > 0 ? selected : 0;
    }
    function usageContextGridCellCount(limitTokens) {
      var limit = Math.max(0, Number(limitTokens) || 0);
      var raw = limit > 0 ? Math.round(limit / WBS_USAGE_GRID_TOKENS_PER_CELL) : WBS_USAGE_GRID_COLUMNS * 10;
      var rows = Math.ceil(raw / WBS_USAGE_GRID_COLUMNS);
      rows = Math.max(WBS_USAGE_GRID_MIN_ROWS, Math.min(WBS_USAGE_GRID_MAX_ROWS, rows));
      return rows * WBS_USAGE_GRID_COLUMNS;
    }
    function usageContextGridCells(parts, percents, cellCount) {
      var spans = [];
      var acc = 0;
      for (var i = 0; i < parts.length; i++) {
        var size = Math.max(0, Number(percents[i]) || 0);
        if (!(size > 0)) continue;
        spans.push({ key: parts[i].key, label: parts[i].label, from: acc, to: acc + size });
        acc += size;
      }
      var total = Math.round(Number(cellCount) || 0);
      if (!(total > 0)) total = usageContextGridCellCount(0);
      var step = 100 / total;
      var cells = [];
      for (var c = 0; c < total; c++) {
        var fromPct = c * step;
        var toPct = fromPct + step;
        var mid = fromPct + step / 2;
        var owner = null;
        for (var s = 0; s < spans.length; s++) {
          if (mid >= spans[s].from - 1e-9 && mid < spans[s].to - 1e-9) { owner = spans[s]; break; }
        }
        if (!owner) {
          cells.push({ key: WBS_USAGE_GRID_FREE_KEY, segments: [], used: 0, free: true, full: false });
          continue;
        }
        var overlap = Math.max(0, Math.min(owner.to, toPct) - Math.max(owner.from, fromPct));
        cells.push({
          key: owner.key,
          segments: [{ key: owner.key, size: Math.min(1, overlap / step) }],
          used: Math.min(1, overlap / step),
          free: false,
          full: overlap >= step - 1e-6,
        });
      }
      return cells;
    }
    // 一格一段色：整格永远只有所属分类的一种颜色，剩余格不画色相。
    function usageGridCellBackground(cell) {
      if (!cell || cell.free) return '';
      return usageSeriesColor(cell.key, 0);
    }
    // 悬浮区命中：先判各模块矩形，再认两矩形之间的短间隙走廊，
    // 这样指针从模块滑向外侧弹层不会在半路闪断；移出所有矩形立即收起，不挂延时。
    function usageRectGapContains(a, b, x, y, maxGap) {
      // 横向相邻：纵向投影有重叠时，两矩形之间的水平间隙算命中。
      var overlapTop = Math.max(a.top, b.top) - 2;
      var overlapBottom = Math.min(a.bottom, b.bottom) + 2;
      if (overlapBottom >= overlapTop) {
        var gapLeft = -Infinity;
        var gapRight = -Infinity;
        if (a.right <= b.left && b.left - a.right <= maxGap) {
          gapLeft = a.right - 2; gapRight = b.left + 2;
        } else if (b.right <= a.left && a.left - b.right <= maxGap) {
          gapLeft = b.right - 2; gapRight = a.left + 2;
        }
        if (gapRight > gapLeft && x >= gapLeft && x <= gapRight && y >= overlapTop && y <= overlapBottom) return true;
      }
      // 纵向相邻：横向投影有重叠时，两矩形之间的垂直间隙算命中。
      var overlapLeft = Math.max(a.left, b.left) - 2;
      var overlapRight = Math.min(a.right, b.right) + 2;
      if (overlapRight >= overlapLeft) {
        var gapTop = -Infinity;
        var gapBottom = -Infinity;
        if (a.bottom <= b.top && b.top - a.bottom <= maxGap) {
          gapTop = a.bottom - 2; gapBottom = b.top + 2;
        } else if (b.bottom <= a.top && a.top - b.bottom <= maxGap) {
          gapTop = b.bottom - 2; gapBottom = a.top + 2;
        }
        if (gapBottom > gapTop && y >= gapTop && y <= gapBottom && x >= overlapLeft && x <= overlapRight) return true;
      }
      return false;
    }
    function usageHoverRectsContain(rects, x, y, maxGap) {
      for (var i = 0; i < rects.length; i++) {
        var r = rects[i];
        if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) return true;
      }
      for (var a = 0; a < rects.length; a++) {
        for (var b = a + 1; b < rects.length; b++) {
          if (usageRectGapContains(rects[a], rects[b], x, y, maxGap)) return true;
        }
      }
      return false;
    }
    // 模型模块可拖动排序，命中范围不能写死坐标：按模块实时矩形外扩一圈作为遮罩范围，
    // 模块换序或拖动后自动跟随；指针贴着模块边缘或略偏出时移向菜单也不会闪断。
    var WBS_USAGE_MODEL_HOVER_MASK_PAD = 14;
    function usageModelHoverMaskRect(rect) {
      return {
        left: rect.left - WBS_USAGE_MODEL_HOVER_MASK_PAD,
        right: rect.right + WBS_USAGE_MODEL_HOVER_MASK_PAD,
        top: rect.top - WBS_USAGE_MODEL_HOVER_MASK_PAD,
        bottom: rect.bottom + WBS_USAGE_MODEL_HOVER_MASK_PAD,
      };
    }
    // 上下文占用悬浮区：整个「上下文占用」矩形模块（液罐 + 读数 + 明细）以及外侧的明细网格窗口。
    function usageContextHoverZoneContains(x, y) {
      var popover = conversationUsage.popover;
      var hero = popover && popover.querySelector ? popover.querySelector('.wbs-session-usage-hero') : null;
      if (!hero) return false;
      var rects = [hero.getBoundingClientRect()];
      var node = conversationUsage.gridWindow;
      if (node && !node.hidden) rects.push(node.getBoundingClientRect());
      return usageHoverRectsContain(rects, x, y, 32);
    }
    function usageGridNode() {
      var node = conversationUsage.gridWindow;
      if (node && node.isConnected) return node;
      var stale = document.querySelector('.wbs-session-usage-grid');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      node = el('div', 'wbs-session-usage-grid');
      node.setAttribute('role', 'tooltip');
      node.hidden = true;
      var head = el('div', 'wbs-session-usage-grid-head');
      head.appendChild(el('span', 'wbs-session-usage-grid-title', '上下文明细'));
      head.appendChild(el('span', 'wbs-session-usage-grid-pct', '—'));
      node.appendChild(head);
      var body = el('div', 'wbs-session-usage-grid-body');
      var cells = el('div', 'wbs-session-usage-grid-cells');
      body.appendChild(cells);
      node.appendChild(body);
      // 网格下方只留当前选中的那一行：色块 + 分类名 + token + 百分比，
      // 不重复整份清单；跟着格子或右侧明细行的悬浮高亮一起切换。
      var foot = el('div', 'wbs-session-usage-grid-foot');
      foot.hidden = true;
      foot.appendChild(el('i', 'wbs-session-usage-grid-chip'));
      foot.appendChild(el('span', 'wbs-session-usage-grid-label', '—'));
      foot.appendChild(el('span', 'wbs-session-usage-grid-row-value', '—'));
      foot.appendChild(el('span', 'wbs-session-usage-grid-row-pct', '—'));
      node.appendChild(foot);
      mountPersistentOverlay(node);
      conversationUsage.gridWindow = node;
      // 指针离开网格窗口时只补小窗的收起检查；网格本身由全局指针判定：
      // 还在「模块 + 网格」联合区内（含短间隙）就不收，移出立即收起。
      listen(node, 'mouseleave', scheduleHideUsageDetail);
      listen(node, 'mouseover', function (event) {
        // 只认当前指着的格子；标题、底部单行与内边距都回全览，不延续上次高亮。
        var key = usageGridHoverKey(event.target);
        if (key !== null) usageGridHot(key);
      });
      return node;
    }
    // 网格窗口下方单行：显示当前高亮分类（没有高亮时默认占比最高的一项）的
    // 色块、名称、token 与百分比；剩余格对应「剩余」。
    function updateUsageGridFoot(key, info) {
      var node = conversationUsage.gridWindow;
      if (!node) return;
      var foot = node.querySelector('.wbs-session-usage-grid-foot');
      if (!foot) return;
      var model = info && info.model;
      if (!key || !model || !model.parts || !model.parts.length) {
        foot.hidden = true;
        foot.classList.remove('is-free');
        return;
      }
      var slot = null;
      if (key === WBS_USAGE_GRID_FREE_KEY) {
        slot = {
          label: '剩余',
          color: '',
          free: true,
          value: info.freeTokens === null ? '—' : formatUsageTokens(info.freeTokens),
          pct: formatUsagePercent(Math.max(0, Math.round((100 - model.pct) * 10) / 10)),
        };
      } else {
        var index = -1;
        for (var i = 0; i < model.parts.length; i++) {
          if (model.parts[i].key === key) { index = i; break; }
        }
        if (index < 0) { foot.hidden = true; foot.classList.remove('is-free'); return; }
        var part = model.parts[index];
        slot = {
          label: part.label,
          color: usageSeriesColor(part.key, index),
          free: false,
          value: formatUsageTokens(part.value),
          pct: formatUsagePercent(model.percents[index] || 0),
        };
      }
      foot.hidden = false;
      foot.classList.toggle('is-free', !!slot.free);
      var chip = foot.querySelector('.wbs-session-usage-grid-chip');
      if (chip) chip.style.background = slot.color || '';
      var label = foot.querySelector('.wbs-session-usage-grid-label');
      // DOM 留原始中文再走统一 i18n：直接写译文会把 source 变成英文，切回中文无法还原。
      if (label) { label.textContent = slot.label; applyI18n(label); }
      var value = foot.querySelector('.wbs-session-usage-grid-row-value');
      if (value) value.textContent = slot.value;
      var pct = foot.querySelector('.wbs-session-usage-grid-row-pct');
      if (pct) pct.textContent = slot.pct;
    }
    // 选择只认当前指针正指着的格子或常驻明细行：标题、底部单行、间隙走廊都不是选择，
    // 必须回全览，不能沿用上一次的高亮。格子之间 2px 缝隙算同一片选择区，
    // 横划时保持当前高亮，避免几百格来回 toggle 闪烁。返回 null 表示保持原状。
    function usageGridHoverKey(target) {
      var hit = target && target.closest
        ? target.closest('.wbs-session-usage-grid-cell, .wbs-session-usage-grid-row')
        : null;
      if (hit) return hit.getAttribute('data-key') || '';
      if (target && target.closest && target.closest('.wbs-session-usage-grid-cells')) return null;
      return '';
    }
    // 高亮是「用户当前在看的分类」，数据每拍刷新后必须原样重放，
    // 否则刷新一过格子重画，变暗与高亮就被抹掉了。force 用于重放时不走同键短路。
    function usageGridHot(key, force) {
      key = key || '';
      if (!force && conversationUsage.gridHotKey === key) return;
      conversationUsage.gridHotKey = key;
      var node = conversationUsage.gridWindow;
      if (node) {
        var cells = conversationUsage.gridCells;
        if (!cells || cells.length !== conversationUsage.gridCellsShown) {
          cells = node.querySelectorAll('.wbs-session-usage-grid-cell');
        }
        for (var i = 0; i < cells.length; i++) {
          var same = !!key && cells[i].getAttribute('data-key') === key;
          cells[i].classList.toggle('is-dim', !!key && !same);
          cells[i].classList.toggle('is-hot', same);
        }
      }
      var rows = document.querySelectorAll('.wbs-session-usage-grid-row');
      for (var j = 0; j < rows.length; j++) {
        rows[j].classList.toggle('is-hot', !!key && rows[j].getAttribute('data-key') === key);
      }
      updateUsageGridFoot(key, conversationUsage.gridInfo);
    }
    // 明细指标常驻小窗、排在液罐右侧：分类色块 + 名称 + token 数 + 百分比，剩余行同列对齐。
    // 只在分类结构变化时重建；数值走会话指标那套滚字，刷新时只有变了的位在动。
    function renderUsageHeroBreakdown(metrics) {
      var popover = conversationUsage.popover;
      var legend = popover ? popover.querySelector('.wbs-session-usage-hero-breakdown') : null;
      if (!legend || !metrics) return;
      var model = usageBreakdownModel(metrics);
      var shape = model.parts.map(function (part) { return part.key; }).join(',');
      var cache = conversationUsage.gridLegend;
      if (!cache || cache.shape !== shape || cache.legend !== legend) {
        legend.textContent = '';
        cache = { shape: shape, legend: legend, rows: {} };
        model.parts.forEach(function (part, index) {
        var row = el('div', 'wbs-session-usage-grid-row');
        row.setAttribute('data-key', part.key);
        row.style.setProperty('--wbs-row-color', usageSeriesColor(part.key, index));
          var chip = el('i', 'wbs-session-usage-grid-chip');
          chip.style.background = usageSeriesColor(part.key, index);
          row.appendChild(chip);
          row.appendChild(el('span', 'wbs-session-usage-grid-label', part.label));
          var valueNode = el('span', 'wbs-session-usage-grid-row-value');
          var pctNode = el('span', 'wbs-session-usage-grid-row-pct');
          row.appendChild(valueNode);
          row.appendChild(pctNode);
          legend.appendChild(row);
          cache.rows[part.key] = { value: valueNode, pct: pctNode };
        });
        var freeRow = el('div', 'wbs-session-usage-grid-row is-free');
        freeRow.setAttribute('data-key', WBS_USAGE_GRID_FREE_KEY);
        freeRow.style.setProperty('--wbs-row-color', 'var(--wbs-usage-text-secondary)');
        freeRow.appendChild(el('i', 'wbs-session-usage-grid-chip'));
        freeRow.appendChild(el('span', 'wbs-session-usage-grid-label', '剩余'));
        var freeValue = el('span', 'wbs-session-usage-grid-row-value');
        var freePct = el('span', 'wbs-session-usage-grid-row-pct');
        freeRow.appendChild(freeValue);
        freeRow.appendChild(freePct);
        legend.appendChild(freeRow);
        cache.free = { value: freeValue, pct: freePct };
        // 标签保留中文原文并登记 i18n source，切语言时才能还原回中文。
        applyI18n(legend);
        conversationUsage.gridLegend = cache;
      }
      model.parts.forEach(function (part, index) {
        var slot = cache.rows[part.key];
        if (!slot) return;
        usageRollContextText(slot.value, formatUsageTokens(part.value));
        usageRollContextText(slot.pct, formatUsagePercent(model.percents[index] || 0));
      });
      var freeTokens = usageNumber(metrics.limitTokens) > 0
        ? Math.max(0, usageNumber(metrics.limitTokens) - usageNumber(metrics.usedTokens))
        : null;
      usageRollContextText(cache.free.value, freeTokens === null ? '—' : formatUsageTokens(freeTokens));
      usageRollContextText(cache.free.pct, formatUsagePercent(Math.max(0, Math.round((100 - model.pct) * 10) / 10)));
      // 刷新重画会把高亮冲掉：分类还在就按原键重放高亮，分类消失了才清空。
      var hotKey = conversationUsage.gridHotKey;
      if (hotKey && hotKey !== WBS_USAGE_GRID_FREE_KEY) {
        var stillThere = false;
        for (var p = 0; p < model.parts.length; p++) {
          if (model.parts[p].key === hotKey) { stillThere = true; break; }
        }
        if (!stillThere) hotKey = '';
      }
      usageGridHot(hotKey, true);
    }
    function renderUsageContextGrid(metrics) {
      var node = conversationUsage.gridWindow;
      if (!node || node.hidden || !metrics) return;
      var model = usageBreakdownModel(metrics);
      var cellCount = usageContextGridCellCount(usageContextGridLimit(metrics));
      var info = usageContextGridCells(model.parts, model.percents, cellCount);
      var cellsBox = node.querySelector('.wbs-session-usage-grid-cells');
      if (!cellsBox) return;
      var prevCount = conversationUsage.gridCellsShown || 0;
      var rebuilt = prevCount !== info.length || !conversationUsage.gridCells || conversationUsage.gridCells.length !== info.length;
      var cells;
      if (rebuilt) {
        // 格数变化才重建格子；一次几何写入 + 一个 fragment，避免逐格 append 卡顿。
        var fragment = document.createDocumentFragment();
        cells = new Array(info.length);
        for (var n = 0; n < info.length; n++) {
          var fresh = el('i', 'wbs-session-usage-grid-cell is-free');
          cells[n] = fresh;
          fragment.appendChild(fresh);
        }
        cellsBox.textContent = '';
        cellsBox.appendChild(fragment);
        conversationUsage.gridCells = cells;
        conversationUsage.gridCellCodes = new Array(info.length);
        conversationUsage.gridCellsShown = info.length;
      } else {
        cells = conversationUsage.gridCells;
      }
      var codes = conversationUsage.gridCellCodes;
      var changed = rebuilt;
      for (var i = 0; i < cells.length && i < info.length; i++) {
        var item = info[i];
        var color = usageGridCellBackground(item);
        var cls = 'wbs-session-usage-grid-cell' + (item.free ? ' is-free' : (item.full ? ' is-full' : ' is-part'));
        var code = item.key + '|' + cls + '|' + color;
        if (codes[i] === code) continue;
        codes[i] = code;
        changed = true;
        var cell = cells[i];
        cell.setAttribute('data-key', item.key);
        cell.className = cls;
        cell.style.background = color;
        if (color) cell.style.setProperty('--wbs-cell-color', color);
        else cell.style.removeProperty('--wbs-cell-color');
      }
      // 网格下方单行与网格共用同一份拆分与剩余值：分类占比、token 与剩余都由这里给。
      conversationUsage.gridInfo = {
        model: model,
        freeTokens: usageNumber(metrics.limitTokens) > 0
          ? Math.max(0, usageNumber(metrics.limitTokens) - usageNumber(metrics.usedTokens))
          : null,
        cellCount: info.length,
      };
      // 刷新重画会把格子的变暗类冲掉：分类还在就按原键重放高亮，分类消失了才清空。
      var hotKey = conversationUsage.gridHotKey;
      if (hotKey && hotKey !== WBS_USAGE_GRID_FREE_KEY) {
        var stillThere = false;
        for (var p = 0; p < model.parts.length; p++) {
          if (model.parts[p].key === hotKey) { stillThere = true; break; }
        }
        if (!stillThere) hotKey = '';
      }
      // 数据没变就不重放高亮：每拍对几百个格子 toggle 类名是卡顿主要来源。
      if (changed) usageGridHot(hotKey, true);
      else updateUsageGridFoot(hotKey, conversationUsage.gridInfo);
      var head = node.querySelector('.wbs-session-usage-grid-pct');
      if (head) usageRollContextText(head, metrics.contextPct === null ? '—' : formatUsagePercent(metrics.contextPct));
      // 上下文窗口档位变化会改变格子数：窗口开着时同步重排尺寸，网格与窗口一起放大/缩小。
      if (rebuilt) positionUsageContextGrid();
    }
    // 定位口径与「主题样式」面板一致：先贴小窗左右外侧，放不下再上下，最后才夹回视口。
    // 窗口自身不滚动，格子尺寸按视口高度收，窄屏也不会冒出滚动条。
    function positionUsageContextGrid() {
      var node = conversationUsage.gridWindow;
      var popover = conversationUsage.popover;
      if (!node || node.hidden || !popover) return;
      var computed = window.getComputedStyle(popover);
      var vars = ['--wbs-usage-surface', '--wbs-usage-surface-raised', '--wbs-usage-border',
        '--wbs-usage-border-subtle', '--wbs-usage-text', '--wbs-usage-text-secondary',
        '--wbs-usage-text-tertiary', '--wbs-usage-shadow-panel',
        '--wbs-cat-1', '--wbs-cat-2', '--wbs-cat-3', '--wbs-cat-4', '--wbs-cat-5'];
      for (var v = 0; v < vars.length; v++) {
        var value = computed.getPropertyValue(vars[v]);
        if (value) node.style.setProperty(vars[v], value);
      }
      var margin = 8;
      var vw = Math.max(320, window.innerWidth);
      var vh = Math.max(240, window.innerHeight);
      var cellsBox = node.querySelector('.wbs-session-usage-grid-cells');
      var totalCells = cellsBox && cellsBox.children.length ? cellsBox.children.length : usageContextGridCellCount(0);
      var rows = Math.max(1, Math.ceil(totalCells / WBS_USAGE_GRID_COLUMNS));
      var gridGap = 2;
      var maxByHeight = Math.floor((vh - margin * 2 - 96 - (rows - 1) * gridGap) / rows);
      var maxByWidth = Math.floor((vw - margin * 2 - 26 - (WBS_USAGE_GRID_COLUMNS - 1) * gridGap) / WBS_USAGE_GRID_COLUMNS);
      var cellSize = Math.max(5, Math.min(10, maxByHeight, maxByWidth));
      node.style.setProperty('--wbs-grid-cell', cellSize + 'px');
      var limit = vw - margin * 2;
      // 宽度只由列数、当前格宽与间距算出：不能读网格的 offsetWidth，
      // 块级网格会随卡片内容宽度拉伸，读回来的是上一拍卡片宽度，一旦被撑宽就再也收不回。
      var cellsWidth = WBS_USAGE_GRID_COLUMNS * cellSize + (WBS_USAGE_GRID_COLUMNS - 1) * gridGap;
      var chrome = 22;
      var width = Math.max(160, Math.min(cellsWidth + chrome, limit));
      node.style.width = width + 'px';
      var height = Math.min(node.offsetHeight || 160, vh - margin * 2);
      var rect = popover.getBoundingClientRect();
      var bar = popover.querySelector('.wbs-session-usage-hero-bar');
      var barRect = bar ? bar.getBoundingClientRect() : null;
      var heroBox = popover.querySelector('.wbs-session-usage-hero');
      var heroRect = heroBox ? heroBox.getBoundingClientRect() : null;
      // 上下文占用折叠后液罐隐藏量不到尺寸：纵向锚点换成折叠后的「上下文占用」行本身，
      // 网格跟着这一行出现（仍贴小窗左右外侧，左右判定继续用整窗 rect），
      // 不能退回整窗 rect，否则网格会飘到小窗顶部、与折叠行隔开一大截。
      var anchor = barRect && barRect.width > 2 && barRect.height > 2
        ? barRect
        : (heroRect && heroRect.width > 2 && heroRect.height > 2 ? heroRect : rect);
      var placed = placeFloatNearRect(rect, anchor, width, height);
      node.style.left = placed.left + 'px';
      node.style.top = placed.top + 'px';
    }
    function hideUsageContextGrid() {
      var node = conversationUsage.gridWindow;
      // 先隐藏再清选中：收起前清高亮会先闪一帧「全亮的未选中态」再消失。
      if (node) node.hidden = true;
      var popover = conversationUsage.popover;
      var head = popover && popover.querySelector
        ? popover.querySelector('.wbs-session-usage-hero-head')
        : null;
      // 读数放大与网格同进同退：任何路径收起网格（小窗关掉/强制隐藏）都要缩回。
      if (head) head.classList.remove('is-active');
      usageGridHot('');
    }
    function showUsageContextGrid() {
      // 设置模式与模型选择一致：拖动排序、置灰、换样式期间不再弹占用网格，
      // 否则悬浮模块时网格会盖住设置操作区、打断配置。
      if (conversationUsage.configuring) return;
      var popover = conversationUsage.popover;
      if (!popover || popover.hidden) return;
      var metrics = conversationUsage.metrics;
      if (!metrics) return;
      // 新任务还没开始，没有任何统计可看：悬浮不弹空网格。
      var heroNode = popover.querySelector ? popover.querySelector('.wbs-session-usage-hero') : null;
      if (heroNode && heroNode.classList && heroNode.classList.contains('is-task-idle')) return;
      var node = usageGridNode();
      node.hidden = false;
      renderUsageContextGrid(metrics);
      positionUsageContextGrid();
    }
    function usageWindowLabel(length) {
      var value = usageNumber(length);
      if (value >= 1000000) return (Math.round(value / 100000) / 10) + 'M';
      return Math.round(value / 1000) + 'K';
    }
    // 宿主回包有延迟，滑条提交后的一小段时间内以本地草稿为准。
    // 否则轮询先读到旧值会把滑条拽回去，随后宿主再追上来又跳一次。
    var USAGE_SLIDER_DRAFT_MS = 6000;
    function usageSliderDraft(kind) {
      return conversationUsage.sliderDraft ? conversationUsage.sliderDraft[kind] : null;
    }
    function setUsageSliderDraft(kind, value, index, label) {
      var now = Date.now();
      var draft = {
        value: value,
        index: index,
        label: label || '',
        startedAt: now,
        at: now,
        attempts: 0,
      };
      conversationUsage.sliderDraft[kind] = draft;
      return draft;
    }
    function clearUsageSliderDraft(kind, draft) {
      if (!conversationUsage.sliderDraft) return;
      if (!draft || conversationUsage.sliderDraft[kind] === draft) conversationUsage.sliderDraft[kind] = null;
    }
    function usageSliderDraftActive(kind, draft) {
      if (!draft) return false;
      if (conversationUsage.draggingSlider === kind) return true;
      return Date.now() - draft.startedAt < USAGE_SLIDER_DRAFT_MS;
    }
    // 上下文窗口：一条从最小到最大的拖动进度条，改哪边都和宿主选择器同步。
    // 新建对话时宿主还没吐出档位表（lengths 为空），这时也要按当前窗口长度
    // 显示成一条锁住的滑条：模型只有一档窗口，不代表这块没有内容。
    function renderUsageContextSelector(popover, official) {
      var host = popover.querySelector('.wbs-session-usage-ctx');
      if (!host) return;
      var lengths = official && official.lengths ? official.lengths.slice() : [];
      lengths.sort(function (a, b) { return usageNumber(a) - usageNumber(b); });
      var sliderOff = wbsUsagePlacement('contextSlider') === 'off';
      var hostStreaming = usageHostStreaming();
      host.setAttribute('data-streaming', hostStreaming ? '1' : '0');
      var input = host.querySelector('.wbs-session-usage-slider-input');
      var valueNode = host.querySelector('.wbs-session-usage-slider-value');
      if (!lengths.length) {
        var fallbackLength = usageNumber(official && (official.selectedLength || official.limit));
        if (fallbackLength > 0) lengths = [fallbackLength];
      }
      host.setAttribute('data-has-options', lengths.length ? '1' : '0');
      host.hidden = sliderOff && !conversationUsage.configuring;
      if (!lengths.length) {
        // 连窗口长度都拿不到：留一行「—」的只读滑条占位，不留一条空白。
        if (valueNode) setUsageSliderValue(valueNode, '—');
        if (input) {
          input.disabled = true;
          input.setAttribute('data-locked', '1');
          input.min = '0';
          input.max = '1';
          input.value = '0';
          input.setAttribute('aria-valuetext', '上下文窗口未知');
          syncUsageSliderRail(host, input, 1, 0, true, false);
        }
        return;
      }
      // 刚换模型：宿主还在重配档位表，这一拍忽略上一个模型的草稿值。
      if (Date.now() - usageNumber(conversationUsage.modelSwitchAt) < 1200) clearUsageSliderDraft('context');
      var selected = usageNumber(official.selectedLength);
      var index = lengths.indexOf(selected);
      if (index < 0) {
        // 宿主当前值不在档位表里（换模型或会话重配的空档）：优先显示这个模型
        // 记住的档位，其次才落到最大档，避免一换模型就跳到最高、看起来像没刷新。
        var prefIndex = lengths.indexOf(usageModelPrefLength(official && official.modelId));
        index = prefIndex >= 0 ? prefIndex : lengths.length - 1;
      }
      var locked = lengths.length <= 1;
      if (locked) index = lengths.length - 1;
      // 拖动或刚提交时以本地草稿为准；宿主回读到同一个值才解除占位。
      // 宿主重配期间 lengths 可能短暂只剩一项，这时不能清草稿，否则会回跳到旧档。
      var draft = usageSliderDraft('context');
      var draftActive = draft && usageSliderDraftActive('context', draft);
      if (draft && !locked && draftActive) {
        var draftIndex = lengths.indexOf(usageNumber(draft.value));
        if (draftIndex >= 0) {
          index = draftIndex;
        } else {
          // 模型换了、档位表里已没有这个值，不能再拿旧值去写宿主。
          clearUsageSliderDraft('context', draft);
        }
      } else if (draft && !draftActive) {
        clearUsageSliderDraft('context', draft);
      }
      // input / valueNode 已在函数开头取过，这里直接复用（不重复 querySelector）。
      if (valueNode) setUsageSliderValue(valueNode, usageWindowLabel(lengths[index]));
      if (input) {
        input.disabled = locked || !!conversationUsage.configuring || hostStreaming;
        input.setAttribute('data-locked', locked ? '1' : '0');
        input.min = '0';
        input.max = String(lengths.length > 1 ? lengths.length - 1 : 1);
        input.value = String(lengths.length > 1 ? index : 1);
        input.setAttribute('aria-valuetext', hostStreaming
          ? '生成中不可切换上下文窗口'
          : '上下文窗口 ' + usageWindowLabel(lengths[index]));
        syncUsageSliderRail(host, input, lengths.length, index, locked || hostStreaming, false);
      }
    }
    // 思考强度：一条拖动进度条，最左是「无」，之后按模型档位排开。
    // 单档模型没有可选项，滑条固定在最右并置灰。
    function renderUsageThinking(popover, official) {
      var section = usageSection(popover, 'thinking');
      if (!section) return;
      // 思考强度只留一个开关（thinkingSlider）：旧版本另有 thinking 这个重复项，
      // 两个 key 管同一块节点，显示内容里就会重复出现两行。
      // 仅当「确认模型不支持思考」或用户主动关闭时才隐藏；宿主数据源缺失
      // （CodeBuddy CN 的聊天 UI 在 webview 里、provider 不在当前文档）时不能整块藏掉，
      // 保留一档只读档位，至少让用户看到思考强度这一项。
      var hidden = (!!official && !official.supportsThinking) || wbsUsagePlacement('thinkingSlider') === 'off';
      section.setAttribute('data-has-options', hidden ? '0' : '1');
      setUsageSectionHidden(popover, 'thinking', hidden);
      if (hidden) return;
      // 换模型的同一拍里旧强度已无意义，先清掉再按新模型的档位排布。
      if (Date.now() - usageNumber(conversationUsage.modelSwitchAt) < 1200) clearUsageSliderDraft('thinking');
      var plan = usageThinkStops(official);
      var stops = plan.stops;
      var locked = plan.locked;
      var index = locked ? stops.length - 1 : usageThinkIndex(official, stops);
      // 宿主没明确回报当前强度（换模型空档、没带 effort）时，优先显示这个模型
      // 记住的档位；宿主明确回报的档位仍以宿主为准，避免两边数字打架。
      if (!locked && official) {
        var hostKnown = false;
        if (official.isThinking) {
          for (var hk = 0; hk < stops.length; hk++) {
            if (official.effort && stops[hk].value === official.effort) { hostKnown = true; break; }
          }
        } else {
          for (var ho = 0; ho < stops.length; ho++) {
            if (stops[ho].value === 'off') { hostKnown = true; break; }
          }
        }
        if (!hostKnown) {
          var prefStop = usageModelPrefThinkIndex(official.modelId, stops);
          if (prefStop >= 0) index = prefStop;
        }
      }
      // 思考强度同样用本地草稿顶住宿主回包，快速拖动时不再回跳。
      var draft = usageSliderDraft('thinking');
      var draftActive = draft && usageSliderDraftActive('thinking', draft);
      if (draft && !locked && draftActive) {
        var draftFound = false;
        for (var d = 0; d < stops.length; d++) {
          if (stops[d].value === draft.value) { index = d; draftFound = true; break; }
        }
        if (!draftFound) clearUsageSliderDraft('thinking', draft);
      } else if (draft && !draftActive) {
        clearUsageSliderDraft('thinking', draft);
      }
      var host = section.querySelector('.wbs-session-usage-slider');
      var input = section.querySelector('.wbs-session-usage-slider-input');
      var valueNode = section.querySelector('.wbs-session-usage-slider-value');
      // 沸腾上限来自思考强度：最左「无」为 0，最右为 1；单档模型按满档。
      conversationUsage.effortCap = stops.length > 1
        ? Math.max(0, Math.min(1, index / (stops.length - 1)))
        : 1;
      if (valueNode) setUsageSliderValue(valueNode, stops[index] ? stops[index].label : '');
      if (input) {
        input.disabled = locked || !!conversationUsage.configuring;
        input.setAttribute('data-locked', locked ? '1' : '0');
        input.min = '0';
        input.max = String(stops.length > 1 ? stops.length - 1 : 1);
        input.value = String(stops.length > 1 ? index : 1);
        input.setAttribute('aria-valuetext', stops[index] ? stops[index].label : '');
        syncUsageSliderRail(host, input, stops.length, index, locked, true);
      }
    }
    // 模型选择：自绘下拉，列表按用户选择次数排序；删除只做本地隐藏，
    // 官方新增的模型会自动出现，删除过的可在「已删除」里加回来。
    var USAGE_MODEL_STATE_KEY = 'wbs-usage-model-state-v1';
    function readUsageModelState() {
      var state = { counts: {}, removed: {} };
      var raw = null;
      try { raw = JSON.parse(localStorage.getItem(USAGE_MODEL_STATE_KEY) || 'null'); } catch (_) { raw = null; }
      if (raw && typeof raw === 'object') {
        var id;
        if (raw.counts && typeof raw.counts === 'object') {
          for (id in raw.counts) {
            if (!Object.prototype.hasOwnProperty.call(raw.counts, id)) continue;
            var count = usageNumber(raw.counts[id]);
            if (count > 0) state.counts[id] = count;
          }
        }
        if (raw.removed && typeof raw.removed === 'object') {
          for (id in raw.removed) {
            if (Object.prototype.hasOwnProperty.call(raw.removed, id) && raw.removed[id]) state.removed[id] = 1;
          }
        }
      }
      return state;
    }
    function writeUsageModelState(state) {
      try { localStorage.setItem(USAGE_MODEL_STATE_KEY, JSON.stringify(state)); } catch (_) {}
    }
    // 可见列表 = 官方选项去掉用户删除的；按使用次数降序，同次数保持官方顺序。
    // 同一个 id 只出现一次（多 provider 会把同一模型报两遍，重复项看着就像列表错了）。
    function usageModelChoices(options) {
      var saved = readUsageModelState();
      var all = [];
      var seen = Object.create(null);
      for (var i = 0; i < options.length; i++) {
        var item = options[i];
        if (!item || !item.id) continue;
        var idText = String(item.id);
        if (seen[idText]) continue;
        seen[idText] = 1;
        all.push({ item: item, index: i, count: usageNumber(saved.counts[idText]), removed: !!saved.removed[idText] });
      }
      var visible = all.filter(function (entry) { return !entry.removed; });
      visible.sort(function (a, b) { return (b.count - a.count) || (a.index - b.index); });
      return {
        visible: visible,
        removed: all.filter(function (entry) { return entry.removed; }),
        counts: saved.counts,
      };
    }
    // ── 按模型记住上下文窗口与思考强度 ──
    // 宿主的窗口与强度是会话级偏好：新建会话、切回旧会话都会回到默认
    // （思考强度默认「高」）。用户每次都得重拨一遍。这里按模型 id 落盘
    // 最后一次拨到的档位，切模型/进任何会话时由 usageModelPrefAlign 自动写回。
    // 结构：{ models: { [modelId]: { contextLength, effort, thinking } } }
    var USAGE_MODEL_PREFS_KEY = 'wbs-usage-model-prefs-v1';
    function readUsageModelPrefs() {
      var state = { models: {} };
      var raw = null;
      try { raw = JSON.parse(localStorage.getItem(USAGE_MODEL_PREFS_KEY) || 'null'); } catch (_) { raw = null; }
      var models = raw && typeof raw === 'object' && raw.models && typeof raw.models === 'object' ? raw.models : null;
      if (!models) return state;
      for (var id in models) {
        if (!Object.prototype.hasOwnProperty.call(models, id)) continue;
        var entry = models[id];
        if (!entry || typeof entry !== 'object') continue;
        var clean = {};
        var length = usageNumber(entry.contextLength);
        if (length > 0) clean.contextLength = length;
        var effort = String(entry.effort == null ? '' : entry.effort);
        if (effort) clean.effort = effort;
        if (typeof entry.thinking === 'boolean') clean.thinking = entry.thinking;
        if (Object.keys(clean).length) state.models[id] = clean;
      }
      return state;
    }
    function writeUsageModelPrefs(state) {
      try { localStorage.setItem(USAGE_MODEL_PREFS_KEY, JSON.stringify(state)); } catch (_) {}
    }
    function usageModelPref(modelId) {
      var id = String(modelId == null ? '' : modelId);
      if (!id) return null;
      var state = readUsageModelPrefs();
      return state.models[id] || null;
    }
    // patch 里显式给空串/0 表示清掉该字段，undefined 表示保持原值。
    function rememberUsageModelPref(modelId, patch) {
      var id = String(modelId == null ? '' : modelId);
      if (!id || !patch) return null;
      var state = readUsageModelPrefs();
      var entry = state.models[id] || {};
      if (patch.contextLength !== undefined) {
        var length = usageNumber(patch.contextLength);
        if (length > 0) entry.contextLength = length; else delete entry.contextLength;
      }
      if (patch.effort !== undefined) {
        var effort = String(patch.effort == null ? '' : patch.effort);
        if (effort) entry.effort = effort; else delete entry.effort;
      }
      if (patch.thinking !== undefined) entry.thinking = !!patch.thinking;
      if (Object.keys(entry).length) state.models[id] = entry; else delete state.models[id];
      writeUsageModelPrefs(state);
      return entry;
    }
    // 显示层只认「这个模型支持的档位」：宿主换了一版档位表后，旧值不能硬塞。
    function usageModelPrefLength(modelId) {
      var pref = usageModelPref(modelId);
      return pref ? usageNumber(pref.contextLength) : 0;
    }
    function usageModelPrefThinkIndex(modelId, stops) {
      var pref = usageModelPref(modelId);
      if (!pref || !Array.isArray(stops)) return -1;
      if (pref.thinking === false) {
        for (var off = 0; off < stops.length; off++) {
          if (stops[off].value === 'off') return off;
        }
        return -1;
      }
      var effort = String(pref.effort || '');
      if (!effort) return -1;
      for (var i = 0; i < stops.length; i++) {
        if (stops[i].value === effort) return i;
      }
      return -1;
    }
    // 切模型只走宿主真实通道：优先官方桥里包装好的 onModelChange（会带上思考档位），
    // 它缺失时退回 model.onChange，保证列表里的每一行都真的能点动。
    function usageSwitchModelTo(nextId) {
      var official = conversationUsage.modelOfficial;
      if (official && typeof official.onModelChange === 'function') {
        official.onModelChange(nextId);
        return true;
      }
      var bridge = usageProviderBridge();
      var model = bridge && bridge.model;
      if (!model || typeof model.onChange !== 'function') return false;
      var selected = model.selectedModel || model.selected || model.currentModel || model.current || {};
      var options = model.options || model.models || model.availableModels || model.modelOptions || [];
      if (Array.isArray(options)) options = options.slice(); else options = [];
      var nextOption = null;
      for (var i = 0; i < options.length; i++) {
        if (options[i] && String(options[i].id) === String(nextId)) { nextOption = options[i]; break; }
      }
      var supportsThinking = !!(nextOption && nextOption.supportsReasoning);
      // 走同一条按模型记住的偏好：换模型时把目标模型上次的强度带上去。
      var savedPref = usageModelPref(nextId);
      var isThinking = supportsThinking ? selected.isThinking !== false : false;
      if (savedPref && savedPref.thinking === false && nextOption && nextOption.canDisableThinking) isThinking = false;
      var effort = String((savedPref && savedPref.effort) || selected.reasoningEffort || '');
      var efforts = nextOption && Array.isArray(nextOption.supportedEfforts) ? nextOption.supportedEfforts : [];
      if (efforts.length && efforts.indexOf(effort) < 0) effort = '';
      if (!supportsThinking) effort = '';
      model.onChange({ id: String(nextId), isThinking: isThinking, reasoningEffort: effort });
      return true;
    }
    // 同一会话内观察到的模型变化记一次使用；切会话只重置基准，不计数。
    function noteUsageModelChange(official) {
      var id = official && official.modelId ? String(official.modelId) : '';
      if (!id) return;
      var sessionId = String(conversationUsage.surface && conversationUsage.surface.id || '');
      if (conversationUsage.lastModelSession !== sessionId) {
        conversationUsage.lastModelSession = sessionId;
        conversationUsage.lastModelId = id;
        return;
      }
      if (conversationUsage.lastModelId === id) return;
      conversationUsage.lastModelId = id;
      var saved = readUsageModelState();
      saved.counts[id] = usageNumber(saved.counts[id]) + 1;
      writeUsageModelState(saved);
    }
    function closeUsageModelMenu() {
      var menu = conversationUsage.modelMenu;
      if (!menu) return;
      menu.hidden = true;
      conversationUsage.modelMenuHoverOpen = false;
      try { hideUsageModelInfoTip(); } catch (_) {}
      var trigger = conversationUsage.popover && conversationUsage.popover.querySelector('.wbs-session-usage-model-trigger');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    }
    function openUsageModelMenu(byHover) {
      var menu = conversationUsage.modelMenu;
      var official = conversationUsage.modelOfficial;
      if (!menu || !official || !(official.modelOptions || []).length) return;
      menu.hidden = false;
      menu.removeAttribute('data-sig');
      conversationUsage.modelRemovedOpen = false;
      conversationUsage.modelMenuHoverOpen = !!byHover;
      // 打开下拉时补一次额度取数，节流由 usageModelQuotaRefresh 自己挡。
      try { usageModelQuotaRefresh(); } catch (_) {}
      renderUsageModelMenu(true);
      var trigger = conversationUsage.popover && conversationUsage.popover.querySelector('.wbs-session-usage-model-trigger');
      if (trigger) trigger.setAttribute('aria-expanded', 'true');
    }
    // ── 模型悬浮说明：官方目录的 description 与活动 hover 文案，去掉链接与 HTML ──
    // 说明文本只当纯文本进 DOM：链接整段删（含「去使用」这类链接文字），
    // 不保留 anchor/裸链接，也不把标签当 HTML 塞进浮层。
    function usageModelInfoClean(value) {
      var text = String(value === undefined || value === null ? '' : value);
      if (!text) return '';
      text = text.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');
      text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, function (match, label) {
        return /去使用|立即使用|查看详情|了解更多|use now|try now/i.test(label) ? ' ' : label;
      });
      text = text.replace(/https?:\/\/[^\s<>"']+/gi, ' ');
      text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '');
      text = text.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
      text = text.replace(/去使用/g, ' ');
      var raw = text.split(/\r?\n/);
      var lines = [];
      for (var i = 0; i < raw.length; i++) {
        var line = raw[i].replace(/[ \t\u3000]+/g, ' ').trim();
        if (line) lines.push(line);
      }
      return lines.join('\n');
    }
    function usageModelCatalogEntry(modelId, modelName) {
      var rawKeys = [];
      var pushKey = function (value) {
        var key = String(value || '').trim().toLowerCase();
        if (!key) return;
        if (rawKeys.indexOf(key) < 0) rawKeys.push(key);
      };
      [modelId, modelName].forEach(function (value) {
        var text = String(value || '').trim();
        if (!text) return;
        pushKey(text);
        // 自建/本地模型常把官方 id 挂在冒号后面（custom-local:kimi-k3.1-pro），取末段再比一次。
        var parts = text.split(':').map(function (part) { return part.trim(); }).filter(Boolean);
        if (parts.length > 1) pushKey(parts[parts.length - 1]);
      });
      if (!rawKeys.length) return null;
      var normKeys = rawKeys.map(function (value) { return value.replace(/[^a-z0-9]+/g, ''); })
        .filter(Boolean);
      var rows = (modelQuotaOfficial && modelQuotaOfficial.models) || [];
      var fallback = null;
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (!row) continue;
        var values = [row.id, row.freeId, row.paidId, row.name]
          .concat(Array.isArray(row.aliases) ? row.aliases : []);
        var hit = false;
        for (var j = 0; j < values.length; j++) {
          var value = String(values[j] || '').trim().toLowerCase();
          if (!value) continue;
          if (rawKeys.indexOf(value) >= 0) { hit = true; break; }
          var norm = value.replace(/[^a-z0-9]+/g, '');
          if (norm && normKeys.indexOf(norm) >= 0) { hit = true; break; }
        }
        if (!hit) continue;
        if (String(row.id || '').trim().toLowerCase() === rawKeys[0]) return row;
        if (!fallback) fallback = row;
      }
      return fallback;
    }
    // 模型当前是否还有免费额度：模型选择列表与小窗模型触发器的「免费额度 / 限时免费」标签
    // 在免费额度耗尽或已转积分口径后必须收掉，与额度卡绿色角标、悬浮免费条同一口径。
    // 读 /api/model-quota 的实时数据；查不到额度记录或模型本来没有免费额度时返回 true，不拦原有目录标签。
    function usageModelFreeQuotaActive(modelId, modelName) {
      var rows = (typeof modelQuotaOfficial !== 'undefined' && modelQuotaOfficial && modelQuotaOfficial.models) || [];
      if (!rows.length) return true;
      var key = function (value) { return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
      var idKey = key(modelId);
      var nameKey = key(modelName);
      var entry = null;
      var i;
      // 先按模型行 id 与免费行 id 精确命中，再看行上挂的付费配对 id：
      // 免费行和付费行可能同时挂同一个 paidId，命中顺序不能依赖接口返回的排序。
      for (i = 0; i < rows.length && !entry; i++) {
        var row = rows[i];
        if (!row) continue;
        if (idKey && (key(row.id) === idKey || key(row.freeId) === idKey)) entry = row;
      }
      for (i = 0; i < rows.length && !entry; i++) {
        var pair = rows[i];
        if (!pair) continue;
        if (idKey && (key(pair.paidId) === idKey || key(pair.freePairId) === idKey)) entry = pair;
      }
      if (!entry && nameKey) {
        for (i = 0; i < rows.length; i++) {
          var byName = rows[i];
          if (!byName || key(byName.name) !== nameKey) continue;
          // 同名多行（免费行 + 付费配对行）时优先取带免费额度信息的一行。
          if (!entry || byName.freeId || byName.freePairId || byName.creditUsing) entry = byName;
        }
      }
      // 付费配对行上的免费额度副本不含免费行的 6004 限流原因：命中付费行时
      // 按 freePairId 找回同 id 的免费行，免费额度的状态与限流都只以免费行为准。
      if (entry && !entry.freeId && entry.freePairId) {
        var pairKey = key(entry.freePairId);
        for (i = 0; i < rows.length; i++) {
          var freeRow = rows[i];
          if (!freeRow || !freeRow.freeId) continue;
          if (key(freeRow.freeId) === pairKey || key(freeRow.id) === pairKey) { entry = freeRow; break; }
        }
      }
      if (!entry) return true;
      var hasFree = !!(entry.freeId || entry.freePairId || entry.creditUsing);
      if (!hasFree) return true;
      if (entry.creditUsing === true || String(entry.status || '') === 'creditUsing') return false;
      var status = String(entry.freeStatus || entry.status || '');
      if (status === 'exhausted' || status === 'creditUsing') return false;
      var rawPct = entry.freeRemainPercent !== undefined && entry.freeRemainPercent !== null && entry.freeRemainPercent !== ''
        ? entry.freeRemainPercent
        : (entry.remainPercent !== undefined && entry.remainPercent !== null && entry.remainPercent !== '' ? entry.remainPercent : null);
      var pct = rawPct === null ? null : Number(rawPct);
      if (pct !== null && isFinite(pct) && pct <= 0) return false;
      if (entry.freeId && Number(entry.limitReason) === 6004 && Number(entry.limitResetAt) > 0) return false;
      return true;
    }
    function usageModelInfoLines(item, entry) {
      var source = item || {};
      var row = entry || usageModelCatalogEntry(source.modelId, source.modelName);
      var en = typeof WBS_LANGUAGE === 'string' && WBS_LANGUAGE === 'en';
      var lines = [];
      var normKey = function (value) {
        return String(value || '').toLowerCase().replace(/[\s，。；：、,.!?;:'"()（）【】\[\]]+/g, '');
      };
      var push = function (value) {
        var text = usageModelInfoClean(value);
        if (!text) return;
        var parts = text.split('\n');
        for (var i = 0; i < parts.length; i++) {
          var line = parts[i];
          if (!line) continue;
          var key = normKey(line);
          if (!key) continue;
          var exists = false;
          for (var j = 0; j < lines.length; j++) {
            var existing = normKey(lines[j]);
            if (!existing) continue;
            if (existing === key || existing.indexOf(key) >= 0 || key.indexOf(existing) >= 0) { exists = true; break; }
          }
          if (!exists) lines.push(line);
        }
      };
      var descZh = row && row.descriptionZh || '';
      var descEn = row && row.descriptionEn || '';
      var option = source.option || null;
      if (!descZh && !descEn && option) {
        descZh = option.descriptionZh || (typeof option.description === 'string' ? option.description : '')
          || (option.meta && option.meta.descriptionZh) || option.tooltip || '';
        descEn = option.descriptionEn || (option.meta && option.meta.descriptionEn) || '';
      }
      push(en ? (descEn || descZh) : (descZh || descEn));
      var promos = row && Array.isArray(row.promotions) ? row.promotions : [];
      // 官方活动文案只说明限时活动，计价时段规则（如 DeepSeek 工作日高峰原价、
      // 非高峰期 5 折）是另一条信息，无论有没有活动都要显示；活动文案已包含
      // 同一时段规则时不重复。
      try {
        var rule = usageDiscountRule(source.modelId, source.modelName);
        if (rule) {
          var ruleText = usageModelInfoClean(en ? (rule.infoEn || rule.infoZh) : (rule.infoZh || rule.infoEn));
          var ruleCovered = false;
          for (var q = 0; q < promos.length && !ruleCovered; q++) {
            var promoRow = promos[q] || {};
            var promoLine = usageModelInfoClean(en ? (promoRow.en || promoRow.zh) : (promoRow.zh || promoRow.en));
            if (!promoLine) continue;
            if (/高峰|peak|off[- ]?peak/i.test(ruleText) && /高峰|peak|off[- ]?peak/i.test(promoLine)) ruleCovered = true;
            else if (/夜间|night/i.test(ruleText) && /夜间|night/i.test(promoLine)) ruleCovered = true;
          }
          if (!ruleCovered) push(ruleText);
        }
      } catch (_) {}
      for (var p = 0; p < promos.length; p++) {
        var promo = promos[p] || {};
        push(en ? (promo.en || promo.zh) : (promo.zh || promo.en));
      }
      // 目录里没有说明也没有活动文案时，用行内折扣说明或活动标签兜底，悬浮同样有内容。
      if (!lines.length) {
        try {
          var info = usageModelRowInfo(source);
          if (info && info.note) push(info.note);
          else if (info && info.tag) push(info.tag);
        } catch (_) {}
      }
      return lines;
    }
    function usageModelInfoTipNode() {
      var tip = conversationUsage.modelTip;
      if (tip && tip.isConnected) return tip;
      var stale = document.querySelector('#wbs-usage-model-info');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      tip = el('div', 'wbs-usage-model-info');
      tip.id = 'wbs-usage-model-info';
      tip.setAttribute('role', 'tooltip');
      tip.hidden = true;
      mountPersistentOverlay(tip);
      conversationUsage.modelTip = tip;
      return tip;
    }
    function hideUsageModelInfoTip() {
      conversationUsage.modelTipRow = null;
      conversationUsage.modelTipSig = '';
      var tip = conversationUsage.modelTip;
      if (tip) tip.hidden = true;
    }
    function copyUsageModelInfoVars(tip, source) {
      if (!tip || !source) return;
      try {
        var computed = window.getComputedStyle(source);
        var vars = ['--wbs-usage-surface', '--wbs-usage-border-subtle', '--wbs-usage-text',
          '--wbs-usage-text-secondary', '--wbs-usage-text-tertiary', '--wbs-usage-shadow-panel',
          '--wbs-usage-accent', '--wbs-usage-accent-soft'];
        for (var i = 0; i < vars.length; i++) {
          var value = computed.getPropertyValue(vars[i]);
          if (value) tip.style.setProperty(vars[i], value);
        }
      } catch (_) {}
    }
    function positionUsageModelInfoTip(tip, row, menu) {
      var rect = row.getBoundingClientRect();
      var anchor = menu && menu.getBoundingClientRect ? menu.getBoundingClientRect() : rect;
      var popover = conversationUsage.popover;
      var popRect = popover && !popover.hidden && popover.getBoundingClientRect
        ? popover.getBoundingClientRect()
        : null;
      var gap = 8;
      var margin = 8;
      var topMin = Math.max(margin, nativeTitlebarInset());
      var vw = Math.max(320, window.innerWidth);
      var vh = Math.max(240, window.innerHeight);
      tip.style.maxWidth = '';
      var tipRect = tip.getBoundingClientRect();
      var naturalWidth = tipRect.width || 0;
      var height = tipRect.height || 0;
      // 下拉菜单贴在小窗左侧时，说明浮层永远优先贴菜单左侧（远离小窗）；
      // 菜单翻到小窗右侧时反过来贴右侧。两侧放不下就按可用宽度收缩自适应，任何情况都不压住小窗。
      var preferLeft = !popRect || anchor.left < popRect.left;
      var spaceLeft = anchor.left - gap - margin;
      var spaceRight = vw - margin - anchor.right - gap;
      var topFor = function (h) {
        return Math.max(topMin, Math.min(rect.top + rect.height / 2 - h / 2, vh - h - margin));
      };
      var overlapsPopover = function (left, width, top) {
        return !!popRect && left < popRect.right && left + width > popRect.left
          && top < popRect.bottom && top + height > popRect.top;
      };
      var trySide = function (side, width) {
        var space = side === 'left' ? spaceLeft : spaceRight;
        if (width > space || width <= 0) return null;
        var left = side === 'left' ? anchor.left - gap - width : anchor.right + gap;
        if (overlapsPopover(left, width, topFor(height))) return null;
        return left;
      };
      var order = preferLeft ? ['left', 'right'] : ['right', 'left'];
      var left = null;
      for (var i = 0; i < order.length; i++) {
        var hit = trySide(order[i], naturalWidth);
        if (hit !== null) { left = hit; break; }
      }
      if (left === null) {
        // 两侧按原始宽度都放不下：按该侧可用宽度收窄浮层再试一次。
        for (var j = 0; j < order.length; j++) {
          var space = order[j] === 'left' ? spaceLeft : spaceRight;
          if (space < 160) continue;
          tip.style.maxWidth = Math.floor(Math.min(320, space)) + 'px';
          var narrowed = tip.getBoundingClientRect();
          naturalWidth = narrowed.width || Math.floor(Math.min(320, space));
          height = narrowed.height || height;
          var hitNarrow = trySide(order[j], naturalWidth);
          if (hitNarrow !== null) { left = hitNarrow; break; }
          tip.style.maxWidth = '';
        }
      }
      if (left === null) {
        // 极端窄视口：退到可用空间更大且避开小窗的一侧，再夹回视口。
        var side = spaceLeft >= spaceRight ? 'left' : 'right';
        var avail = Math.max(margin, side === 'left' ? spaceLeft : spaceRight);
        tip.style.maxWidth = Math.floor(Math.min(320, Math.max(160, avail))) + 'px';
        var fallbackRect = tip.getBoundingClientRect();
        naturalWidth = fallbackRect.width || Math.min(320, avail);
        height = fallbackRect.height || height;
        left = side === 'left' ? anchor.left - gap - naturalWidth : anchor.right + gap;
      }
      var top = topFor(height);
      left = Math.max(margin, Math.min(left, vw - naturalWidth - margin));
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
    }
    function showUsageModelInfoTip(row) {
      if (!row || !row.getAttribute) return;
      var modelId = String(row.getAttribute('data-usage-model-id') || '');
      var modelName = String(row.getAttribute('data-usage-model-name') || '');
      if (!modelId && !modelName) { hideUsageModelInfoTip(); return; }
      var lines = usageModelInfoLines({ modelId: modelId, modelName: modelName });
      if (!lines.length) { hideUsageModelInfoTip(); return; }
      var sig = modelId + '|' + lines.join('\n');
      var tip = conversationUsage.modelTip;
      if (tip && tip.isConnected && conversationUsage.modelTipRow === row && conversationUsage.modelTipSig === sig) {
        if (tip.hidden) tip.hidden = false;
        return;
      }
      tip = usageModelInfoTipNode();
      tip.textContent = '';
      for (var i = 0; i < lines.length; i++) {
        var line = el('div', 'wbs-usage-model-info-line', lines[i]);
        line.setAttribute('data-wbs-i18n-skip', '1');
        tip.appendChild(line);
      }
      tip.hidden = false;
      conversationUsage.modelTipRow = row;
      conversationUsage.modelTipSig = sig;
      copyUsageModelInfoVars(tip, conversationUsage.modelMenu);
      positionUsageModelInfoTip(tip, row, conversationUsage.modelMenu);
    }
    function syncUsageModelInfoTip() {
      var menu = conversationUsage.modelMenu;
      var point = conversationUsage.modelTipPointer;
      if (!menu || menu.hidden || !point) { hideUsageModelInfoTip(); return; }
      var hit = document.elementFromPoint(point.x, point.y);
      var row = hit && hit.closest ? hit.closest('.wbs-usage-model-row') : null;
      if (!row || !menu.contains(row)) { hideUsageModelInfoTip(); return; }
      showUsageModelInfoTip(row);
    }
    // 模型下拉的额度灯：绿是高于 50%，黄是 10% 到 50%，红是 1% 到 9%，
    // 红环是已耗尽（0%），灰是还没限额也没有估算。只认剩余百分比，
    // 6004 还没有估值时按 0 算红环。
    function usageModelQuotaLightFor(id) {
      var key = usagePopoverQuotaKey(id);
      if (!key) return 'off';
      var rows = [];
      try { rows = usageModelQuotaRows(); } catch (_) { rows = []; }
      var now = Date.now();
      var match = null;
      var i;
      // 先用精确模型 id 与免费行 id 匹配，再看免费行挂的付费配对 id：
      // 免费行和付费行可能同时挂同一个 paidId，不能让免费行的 0% 盖掉付费行的积分额度。
      for (i = 0; i < rows.length && !match; i++) {
        var exact = rows[i];
        if (usagePopoverQuotaKey(exact.id) === key || (exact.freeId && usagePopoverQuotaKey(exact.freeId) === key)) match = exact;
      }
      for (i = 0; i < rows.length && !match; i++) {
        var candidate = rows[i];
        if (candidate.paidId && usagePopoverQuotaKey(candidate.paidId) === key) match = candidate;
      }
      if (!match) return 'off';
      var percent = match.percent !== null ? match.percent : match.estimatePercent;
      if (match.limitResetAt > now && match.limitReason === 6004) percent = 0;
      else if (percent === null && match.limitResetAt > now && match.limitReason !== 6000) percent = 0;
      if (percent === null) return 'off';
      if (percent > 50) return 'ok';
      if (percent >= 10) return 'warn';
      if (percent > 0) return 'low';
      return 'out';
    }
    function usageModelQuotaLightLabel(kind) {
      if (kind === 'ok') return wbsTranslateString('额度充足', WBS_LANGUAGE);
      if (kind === 'warn') return wbsTranslateString('额度偏低', WBS_LANGUAGE);
      if (kind === 'low') return wbsTranslateString('额度紧张', WBS_LANGUAGE);
      if (kind === 'out') return wbsTranslateString('额度已耗尽', WBS_LANGUAGE);
      return wbsTranslateString('额度未估算', WBS_LANGUAGE);
    }
    // 菜单里的每一行：官方图标、完整名称、活动标签（夜间折扣 / 限时免费 / 免费额度）、
    // 倍率（折扣期显示折后价）、额度灯，右侧是删除或恢复按钮。使用次数只用来排序。
    // 详细折扣时间不再铺在列表里，悬浮该行显示说明浮层；选中态只靠整行高亮与强调色名称。
    function usageModelMenuRow(entry, active, removed) {
      var name = String(entry.item.name || entry.item.id);
      var row = el('div', 'wbs-usage-model-row' + (active ? ' is-active' : ''));
      row.setAttribute('data-usage-model-id', String(entry.item.id || ''));
      row.setAttribute('data-usage-model-name', name);
      var pick = el('button', 'wbs-usage-model-pick');
      pick.type = 'button';
      pick.setAttribute('data-usage-model-pick', entry.item.id);
      pick.setAttribute('role', 'option');
      pick.setAttribute('aria-selected', active ? 'true' : 'false');
      pick.setAttribute('aria-label', (removed ? '恢复 ' : '切换 ') + name);
      var info = usageModelRowInfo({ modelId: entry.item.id, modelName: name, option: entry.item.option || null });
      var glyph = el('span', 'wbs-usage-model-pick-glyph');
      glyph.innerHTML = info.icon;
      pick.appendChild(glyph);
      var body = el('span', 'wbs-usage-model-pick-body');
      var nameNode = el('span', 'wbs-usage-model-pick-name', name);
      body.appendChild(nameNode);
      // 选择列表只留标签，不再铺倒计时文字：详细说明悬浮即看。
      if (info.tag) {
        var tag = el('span', 'wbs-usage-model-pick-tag', info.tag);
        tag.setAttribute('data-wbs-model-tag', entry.item.id);
        if (info.discount && info.discount.active) tag.classList.add('is-active');
        body.appendChild(tag);
      }
      pick.appendChild(body);
      var rateText = usageModelRateText(info.meta, { rate: info.rate });
      if (rateText) {
        var rateChip = el('span', 'wbs-usage-model-pick-rate', rateText);
        if (info.discount && info.discount.active) rateChip.classList.add('is-discount');
        if (info.rateSource === 'reference') rateChip.classList.add('is-reference');
        pick.appendChild(rateChip);
      }
      var lightKind = usageModelQuotaLightFor(entry.item.id);
      var light = el('span', 'wbs-usage-model-light is-' + lightKind);
      light.setAttribute('role', 'img');
      light.setAttribute('aria-label', usageModelQuotaLightLabel(lightKind));
      pick.appendChild(light);
      row.appendChild(pick);
      var action = el('button', removed ? 'wbs-usage-model-add' : 'wbs-usage-model-del');
      action.innerHTML = usageIcon(removed ? 'plus' : 'trash-2');
      action.type = 'button';
      action.title = removed ? '恢复模型' : '删除模型';
      action.setAttribute('aria-label', (removed ? '恢复 ' : '删除 ') + name);
      action.setAttribute(removed ? 'data-usage-model-add' : 'data-usage-model-del', entry.item.id);
      row.appendChild(action);
      return row;
    }
    // 「已删除」分组按钮：收起时只露这一行，点开再列出删掉的模型。
    function usageModelRemovedGroup(removedCount, open) {
      var group = el('button', 'wbs-usage-model-group');
      group.type = 'button';
      group.setAttribute('data-usage-model-removed-toggle', '1');
      group.setAttribute('aria-expanded', open ? 'true' : 'false');
      var caret = el('span', 'wbs-usage-model-group-caret');
      caret.setAttribute('aria-hidden', 'true');
      caret.innerHTML = usageIcon('chevron-down');
      group.appendChild(caret);
      group.appendChild(el('span', 'wbs-usage-model-group-label', '已删除'));
      group.appendChild(el('span', 'wbs-usage-model-group-count', String(removedCount)));
      return group;
    }
    function renderUsageModelMenu(force) {
      var menu = conversationUsage.modelMenu;
      var official = conversationUsage.modelOfficial;
      if (!menu || menu.hidden || !official) return;
      var choices = usageModelChoices(official.modelOptions || []);
      var activeId = String(official.modelId || '');
      var sigParts = [activeId];
      // 灯色也算签名：额度刷新后菜单停在原处也要换成新灯。
      choices.visible.concat(choices.removed).forEach(function (entry) {
        sigParts.push(entry.item.id + ':' + entry.count + ':' + (entry.removed ? 1 : 0) + ':' + usageModelQuotaLightFor(entry.item.id));
      });
      var sig = sigParts.join('|');
      if (!force && menu.getAttribute('data-sig') === sig) return;
      menu.setAttribute('data-sig', sig);
      hideUsageModelInfoTip();
      menu.textContent = '';
      // 行渲染出任何意外都不能让菜单停在「已展开但没定位」的状态：
      // 那一版菜单只是个挂在 body 末尾的 div，定不到坐标就跑到视口外。
      try {
        choices.visible.forEach(function (entry) {
          menu.appendChild(usageModelMenuRow(entry, entry.item.id === activeId, false));
        });
        if (!choices.visible.length) menu.appendChild(el('div', 'wbs-usage-model-empty', '没有可用模型'));
        if (choices.removed.length) {
          // 已删除分组默认收起：只露一行按钮与数量，点开才渲染已删除模型行。
          var removedOpen = !!conversationUsage.modelRemovedOpen;
          menu.appendChild(usageModelRemovedGroup(choices.removed.length, removedOpen));
          if (removedOpen) {
            choices.removed.forEach(function (entry) {
              menu.appendChild(usageModelMenuRow(entry, entry.item.id === activeId, true));
            });
          }
        }
      } finally {
        positionUsageModelMenu();
      }
      syncUsageModelInfoTip();
    }
    function toggleUsageModelRemoved() {
      conversationUsage.modelRemovedOpen = !conversationUsage.modelRemovedOpen;
      renderUsageModelMenu(true);
    }
    function positionUsageModelMenu() {
      var menu = conversationUsage.modelMenu;
      var popover = conversationUsage.popover;
      var trigger = popover && popover.querySelector('.wbs-session-usage-model-trigger');
      if (!menu || menu.hidden || !trigger) return;
      var computed = window.getComputedStyle(popover);
      // 额度灯的三档颜色也定义在 .wbs-session-usage-popover 上，菜单挂在 body，
      // 不一起复制的话绿黄红会变成透明，只剩灰灯的圈。
      var vars = ['--wbs-usage-surface', '--wbs-usage-border-subtle', '--wbs-usage-text',
        '--wbs-usage-text-secondary', '--wbs-usage-text-tertiary', '--wbs-usage-shadow-panel',
        '--wbs-usage-accent', '--wbs-usage-accent-ink', '--wbs-usage-accent-soft',
        '--wbs-usage-success', '--wbs-usage-warning', '--wbs-usage-danger'];
      for (var v = 0; v < vars.length; v++) {
        var value = computed.getPropertyValue(vars[v]);
        if (value) menu.style.setProperty(vars[v], value);
      }
      var triggerRect = trigger.getBoundingClientRect();
      var modelSection = popover.querySelector('.wbs-session-usage-model');
      var modelRect = modelSection && modelSection.getBoundingClientRect
        ? modelSection.getBoundingClientRect()
        : triggerRect;
      var popoverRect = popover.getBoundingClientRect();
      var topMin = Math.max(8, nativeTitlebarInset());
      var margin = 8;
      // 紧贴小窗边缘：菜单右沿/左沿直接贴住小窗外沿，中间不留空隙，
      // 指针从模型模块横移过去一步就进菜单，不会在缝里判定离开而收起。
      var gap = 0;
      var vw = Math.max(320, window.innerWidth);
      var vh = Math.max(240, window.innerHeight);
      // 200px 的宽度会把「DeepSeek-V4.1-Flash」这类名称折成三四行，21 个模型要滚很久。
      // 下拉比触发条更宽一点（整块浮层只有 240），再按视口收口。
      // 参考官方列表：拉长菜单宽度，名称、活动标签、倍率与额度灯排在同一行，
      // 行高统一收小，不再堆成两行。
      var width = Math.min(Math.max(360, Math.round(triggerRect.width) + 140), 440, Math.max(220, vw - 24));
      menu.style.width = width + 'px';
      var maxHeight = Math.max(160, Math.min(360, Math.round(vh * 0.6)));
      menu.style.maxHeight = maxHeight + 'px';
      menu.style.overflow = 'auto';
      var height = Math.min(menu.offsetHeight || 200, maxHeight);
      // 纵向对齐模型模块（整块卡片）的顶边，模块内任意高度横移都能直接进入菜单。
      var top = Math.max(topMin, Math.min(Math.round(modelRect.top), vh - height - margin));
      // 和上下文明细网格一样出现在小窗外侧：优先贴小窗左右外沿，放不下才上下翻，最后夹回视口安全区。
      var left;
      if (popoverRect.left - gap - width >= margin) left = popoverRect.left - gap - width;
      else if (popoverRect.right + gap + width <= vw - margin) left = popoverRect.right + gap;
      else if (popoverRect.top - gap - height >= topMin) { left = popoverRect.left; top = popoverRect.top - gap - height; }
      else if (popoverRect.bottom + gap + height <= vh - margin) { left = popoverRect.left; top = popoverRect.bottom + gap; }
      else left = popoverRect.left;
      menu.style.left = Math.round(Math.max(margin, Math.min(left, vw - width - margin))) + 'px';
      menu.style.top = Math.round(Math.max(topMin, Math.min(top, vh - height - margin))) + 'px';
    }
    function renderUsageModelSelector(popover, official) {
      var section = popover && popover.querySelector('[data-usage-module="model"]');
      if (!section) return;
      var options = official && official.modelOptions || [];
      // 「显示内容 → 模型选择」可以关掉；关掉后整行收起，列表也不再挂在 body 上。
      var off = wbsUsagePlacement('models') === 'off';
      section.hidden = off || !official;
      conversationUsage.modelOfficial = official || null;
      if (section.hidden) {
        closeUsageModelMenu();
        return;
      }
      var trigger = section.querySelector('.wbs-session-usage-model-trigger');
      if (!trigger) return;
      noteUsageModelChange(official);
      var name = String(official && official.modelName || '');
      var nameNode = trigger.querySelector('.wbs-session-usage-model-name');
      if (nameNode && nameNode.textContent !== (name || '选择模型')) nameNode.textContent = name || '选择模型';
      // 模型名左侧图标与列表选择同一套：先取当前模型的宿主目录项，读不到再走跨文档缓存，
      // 序列化/主题变量剥离/单色 mask 全部交给 usageModelIconHtml，不在小窗里再做第二份。
      var currentId = String(official && official.modelId || '');
      var currentOption = null;
      for (var oi = 0; oi < options.length; oi++) {
        if (options[oi] && String(options[oi].id) === currentId) { currentOption = options[oi].option || options[oi]; break; }
      }
      var glyphNode = trigger.querySelector('.wbs-session-usage-model-glyph');
      var tagNode = trigger.querySelector('.wbs-session-usage-model-tag');
      if (glyphNode || tagNode) {
        // 图标与活动标签都走列表那一行的唯一来源 usageModelRowInfo；
        // 列表菜单行用的是同一个函数，小窗不再自己拼倍率/折扣口径。
        var rowInfo = usageModelRowInfo({ modelId: currentId, modelName: name || currentId, option: currentOption });
        if (glyphNode && glyphNode.innerHTML !== rowInfo.icon) glyphNode.innerHTML = rowInfo.icon;
        if (tagNode) {
          var tagText = rowInfo.tag || '';
          if (tagNode.textContent !== tagText) tagNode.textContent = tagText;
          tagNode.hidden = !tagText;
          if (tagNode.setAttribute) tagNode.setAttribute('data-wbs-model-tag', currentId);
        }
      }
      trigger.setAttribute('aria-expanded', conversationUsage.modelMenu && !conversationUsage.modelMenu.hidden ? 'true' : 'false');
      // 模型列表改为悬浮展开：没有按钮外观，也没有点击切换；键盘聚焦仍可展开。
      var modelDisabled = !!conversationUsage.configuring || !options.length;
      trigger.classList.toggle('is-disabled', modelDisabled);
      if (modelDisabled) trigger.setAttribute('aria-disabled', 'true');
      else trigger.removeAttribute('aria-disabled');
      if (!options.length) closeUsageModelMenu();
      if (conversationUsage.modelMenu && !conversationUsage.modelMenu.hidden) renderUsageModelMenu(false);
    }
    // 官方选择器/开关改完之后回读一次，保证两边同步，不乐观改写。
    function syncUsageOfficialViews(delay) {
      setBuildTimeout(function () {
        if (!alive) return;
        if (conversationUsage.popover && !conversationUsage.popover.hidden) {
          renderUsageOverlaySections(conversationUsage.state);
        }
        renderConversationUsage(conversationUsage.state);
      }, delay || 300);
    }
    function renderUsageModelTable(popover, state) {
      var models = state && state.models || [];
      // 至少有一个模型就展示明细：这里要能直接看到「哪个模型 × 几次」。
      var hidden = wbsUsagePlacement('models') === 'off' || models.length === 0;
      var head = popover && popover.querySelector('.wbs-session-usage-detail-head');
      var body = popover && popover.querySelector('.wbs-session-usage-detail-body');
      if (head) head.hidden = hidden;
      if (body) body.hidden = hidden;
      if (!body) return;
      // 先用轻量字段拼签名，没变化就不重建行节点。
      var sortedModels = models.slice().sort(function (a, b) { return b.tokens - a.tokens; });
      var modelKeys = [];
      for (var m = 0; m < sortedModels.length; m++) {
        var item = sortedModels[m];
        modelKeys.push(item.modelName + ':' + item.calls + ':' + item.tokens + ':' + item.credit + ':' + (item.creditKnown ? 1 : 0));
      }
      var modelSig = hidden ? 'hidden' : modelKeys.join('|');
      if (body.getAttribute('data-model-sig') === modelSig) return;
      body.setAttribute('data-model-sig', modelSig);
      body.textContent = '';
      if (hidden) return;
      var rows = usageDetailRows(state);
      for (var i = 0; i < rows.length; i++) body.appendChild(rows[i]);
    }
    // 液罐：纵向液位由 --wbs-usage-level 驱动，档位色靠 hero 的 is-ok/is-warn/is-crit。
    function renderUsageHeroBar(metrics) {
      var popover = conversationUsage.popover;
      if (!popover) return;
      var hero = popover.querySelector('[data-usage-section="context"]');
      if (!hero) return;
      var bar = hero.querySelector('.wbs-session-usage-hero-bar');
      if (!bar) return;
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', '上下文占用');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      if (metrics.contextPct !== null) {
        bar.setAttribute('aria-valuenow', String(Math.round(metrics.contextPct)));
        bar.setAttribute('aria-valuetext', formatUsagePercent(metrics.contextPct));
      } else {
        bar.removeAttribute('aria-valuenow');
        bar.setAttribute('aria-valuetext', '未知');
      }
      // 液罐子树由 buildUsageLiquidTank 常驻构建，绝不能 textContent='' 抹掉。
      // 只写纵向液位 --wbs-usage-level（0~1）：档位色靠 hero 的 is-ok/is-warn/is-crit 驱动；
      // 沸腾时液面微偏移由 boil 引擎写 --wbs-usage-fill-level，走另一条路，不经过这里的缓存。
      var raw = metrics.contextPct === null ? 0 : metrics.contextPct;
      var level = Math.max(0, Math.min(1, raw / 100));
      // 液位先落到状态里：沸腾引擎每帧按它算液柱顶面，档位色仍由 hero 的 is-ok/is-warn/is-crit 驱动。
      conversationUsage.heroLevel = level;
      // 拖动滑条时液位跟着指针连续走，heroLevel 仍是落档目标，松手后才回到它。
      if (usageDragLevel() === null) usageSetHeroLevel(level);
      usageKickBoil();
      usageKickTank();
      // 液位只由沸腾循环里的过渡值写入 fill-level；这里不能再直写，否则会瞬间跳到目标高度。
    }
    function renderUsageOverlaySections(state) {
      var popover = conversationUsage.popover;
      if (!popover || popover.hidden) {
        hideUsageContextGrid();
        return;
      }
      // 官方读数是最容易变的一层：进新会话、宿主换模型、切上下文窗口都会换一份。
      // 快照换了就重建指标，不能沿用上一拍缓存的 metrics——那正是
      // 「进了新会话，非得点一下模型小窗才更新」的根因。
      var officialNow = usageOfficialContextCached();
      // 生成中的实时增量也要触发重建：宿主快照不变时，本轮已产出 token 仍在涨。
      var liveKey = state && state.live
        ? (usageNumber(state.liveSession && state.liveSession.outputTokens) || 0) + '|' + (state.subagent ? (usageNumber(state.subagent.liveOutput) || 0) : 0)
        : '';
      var metrics = conversationUsage.metrics;
      var rebuilt = false;
      if (!metrics || conversationUsage.metricsDirty || metrics.official !== officialNow || conversationUsage.liveKey !== liveKey) {
        metrics = buildUsageMetrics(state, officialNow);
        rebuilt = true;
        conversationUsage.metricsDirty = false;
        conversationUsage.liveKey = liveKey;
      }
      // 已提交但宿主还没换分母时，继续按选中窗口渲染。
      // 只有「刚从宿主重建出来的指标」分母等于选中档位，才算宿主已确认，可以交还；
      // 不能拿缓存里的预览值自证，否则下一拍就会把预览清掉，读数被旧分母拉回。
      var previewLimit = usageNumber(conversationUsage.previewLimit);
      if (previewLimit > 0 && Date.now() - usageNumber(conversationUsage.previewAt) > 30000) {
        previewLimit = 0;
        conversationUsage.previewLimit = 0;
      }
      if (previewLimit > 0) {
        if (rebuilt && usageNumber(metrics.limitTokens) === previewLimit) {
          conversationUsage.previewLimit = 0;
        } else {
          metrics = usagePreviewMetrics(metrics, previewLimit);
        }
      }
      conversationUsage.metrics = metrics;
      updateUsageLiveText();
      renderUsageContextHero(state, metrics);
      renderUsageHeroBreakdown(metrics);
      renderUsageContextGrid(metrics);
      renderUsageHeroBar(metrics);
      renderUsageContextSelector(popover, metrics.official);
      renderUsageModelSelector(popover, metrics.official);
      renderUsagePopoverQuota(metrics.official);
      renderUsageThinking(popover, metrics.official);
      applyUsageLayout();
      applyUsageSliderVisibility();
      // 分组卡里没有任何可见内容时整卡收起，避免只留一圈空边框。
      var controlsCard = popover.querySelector('.wbs-session-usage-controls');
      if (controlsCard) {
        var ctxHost = popover.querySelector('.wbs-session-usage-ctx');
        var thinkBlock = popover.querySelector('.wbs-session-usage-think');
        controlsCard.hidden = (!ctxHost || ctxHost.hidden) && (!thinkBlock || thinkBlock.hidden);
      }
      applyUsageOverlayBudget(state);
      keepUsagePopoverInView();
      // 小窗开着时同样按折扣边界安排一次重画，时段翻面不用等下一次交互。
      armUsageDiscountRefresh(state);
    }
    // 高度预算：先收额度行，再收模型明细并换成一行汇总；
    // 任何视口下浮层内部都不出现纵向滚动条。
    function applyUsageOverlayBudget(state) {
      var popover = conversationUsage.popover;
      if (!popover) return;
      var head = popover.querySelector('.wbs-session-usage-detail-head');
      var body = popover.querySelector('.wbs-session-usage-detail-body');
      var line = popover.querySelector('.wbs-session-usage-models-line');
      var quota = popover.querySelector('.wbs-session-usage-quota');
      var headHidden = head ? head.hidden : true;
      var bodyHidden = body ? body.hidden : true;
      // 判断高度时先把三块强制展开量一次，否则收起后越量越小，明细会反复闪。
      if (head) head.hidden = false;
      if (body) body.hidden = false;
      if (line) line.hidden = true;
      // 额度块同理：先按完整形态量，再决定要不要退成单行。
      if (quota) quota.classList.remove('is-compact');
      var budget = parseFloat(popover.style.maxHeight) || 0;
      var over = budget > 0 && (popover.scrollHeight || 0) > budget;
      // 第一档：额度行退成单行，进度条、重置时间与倍数先收，名称与数值保住。
      if (over && quota && !quota.hidden) quota.classList.add('is-compact');
      over = budget > 0 && (popover.scrollHeight || 0) > budget;
      // 第三档：明细表让位给一行「模型 N 个 · Token X」。
      if (over) {
        if (head) head.hidden = true;
        if (body) body.hidden = true;
        if (line && state && state.models && state.models.length) {
          line.hidden = false;
          // 复原旧口径：单模型写「模型名 × 次数」，多模型写「N 个模型 · N 次」。
          // 次数与下面瓦片同源（含进行中这一轮），Token 用会话合计。
          var metricsNow = conversationUsage.metrics;
          var modelCalls = metricsNow ? metricsNow.cumulativeCalls : usageNumber(state.calls);
          var modelLabel = state.models.length === 1
            ? state.models[0].modelName + ' × ' + state.models[0].calls
            : state.models.length + ' 个模型 ' + modelCalls + ' 次';
          var sessionTokens = metricsNow ? metricsNow.cumulativeTokens : usageNumber(state.tokens);
          line.textContent = modelLabel + ' Token ' + formatUsageTokens(sessionTokens);
        }
      } else {
        if (head) head.hidden = headHidden;
        if (body) body.hidden = bodyHidden;
      }
    }
    // 会话用量入口：输入工具条里「上下文」左侧的机器人图标。
    // 折叠小窗与拖拽落点全部移除，指标只在浮层里出现一份，屏幕不再被常驻卡片占住。
    function usageSummaryHost() {
      return document.querySelector('.conversation-input-area__input-stack') ||
        document.querySelector('.conversation-input-area') ||
        document.querySelector('.conversation-input');
    }
    // 宿主新版工具条是 .cr-input-toolbar__right；老布局退回兼容层的查找结果。
    function usageToolbarHost() {
      var modern = document.querySelector('.cr-input-toolbar__right');
      if (modern) {
        var rect = modern.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return modern;
      }
      var compat = WBS_COMPAT && typeof WBS_COMPAT.findComposerToolbar === 'function'
        ? WBS_COMPAT.findComposerToolbar(document) : null;
      return compat && compat.element ? compat.element : null;
    }
    // 「上下文」触发器就是落点：机器人图标必须排在它左边。
    function usageContextSlot(toolbar) {
      if (!toolbar || !toolbar.querySelector) return null;
      return toolbar.querySelector('.cr-context-usage-tooltip-trigger,.cr-context-usage,[data-cr-context-usage]');
    }
    // Lucide 0.544.0（ISC / Feather MIT，见 NOTICE）：只内嵌用到的 SVG path，不加载外部资源。
    var USAGE_ICONS = {
      bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
      'settings-2': '<path d="M14 17H5"/><path d="M19 7h-9"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
      pin: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>',
      copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
      check: '<path d="M20 6 9 17l-5-5"/>',
      'minimize-2': '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" x2="21" y1="10" y2="3"/><line x1="3" x2="10" y1="21" y2="14"/>',
      'maximize-2': '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>',
      'chevron-up': '<path d="m18 15-6-6-6 6"/>',
      x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
      sparkles: '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/><path d="M20 2v4"/><path d="M22 4h-4"/><circle cx="4" cy="20" r="2"/>',
      plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
      'chevron-down': '<path d="m6 9 6 6 6-6"/>',
      'trash-2': '<path d="M10 11v6"/><path d="M14 11v6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    };
    function usageIcon(name, className) {
      return '<svg class="lucide lucide-' + name + (className ? ' ' + className : '') + '" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (USAGE_ICONS[name] || '') + '</svg>';
    }
    var USAGE_ROBOT_SVG = usageIcon('bot');
    function buildUsageLauncher() {
      var launcher = el('button', 'wbs-usage-launcher');
      launcher.type = 'button';
      // 悬浮入口按钮就会弹出小窗（默认悬浮展开）；只保留无障碍名称，不再挂原生 title。
      launcher.setAttribute('aria-label', 'daddy小窗');
      launcher.setAttribute('aria-haspopup', 'true');
      launcher.setAttribute('aria-controls', 'wbs-session-usage-popover');
      launcher.setAttribute('aria-expanded', 'false');
      // 外层容器才是可聚焦的那一个控件；里面的图标按钮不再单独占一个 Tab 位。
      launcher.setAttribute('tabindex', '-1');
      // 活动指示只有一条：容器外圈的呼吸环（见 ensureUsageLauncherLiveState）。
      launcher.innerHTML = USAGE_ROBOT_SVG;
      // 悬浮/点击都绑在整块容器上（见 bindUsageUnitInteractions）：
      // 整块都可以点：焦点与悬浮都挂在容器上，不会只有图标那 17px 能点。
      listen(launcher, 'focus', function () {
        if (conversationUsage.restoringUsageFocus) return;
        if (conversationUsage.openMode === 'hover') setUsageDetailOpen(true);
      });
      listen(launcher, 'blur', scheduleHideUsageDetail);
      listen(launcher, 'keydown', function (event) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        closeUsageDetail();
      });
      return launcher;
    }
    // 整块「图标 + 时间」就是一枚按钮：移入展开、点一下展开、再点固定、固定后再点关闭。
    function bindUsageUnitInteractions(unit) {
      if (!unit || unit.getAttribute('data-wbs-unit-wired') === '1') return;
      unit.setAttribute('data-wbs-unit-wired', '1');
      unit.setAttribute('role', 'button');
      unit.setAttribute('tabindex', '0');
      unit.setAttribute('aria-label', 'daddy小窗');
      unit.setAttribute('aria-haspopup', 'true');
      unit.setAttribute('aria-controls', 'wbs-session-usage-popover');
      unit.setAttribute('aria-expanded', 'false');
      listen(unit, 'mouseenter', function () {
        if (conversationUsage.openMode !== 'hover' || conversationUsage.pinned) return;
        if (conversationUsage.hoverTimer) clearTimeout(conversationUsage.hoverTimer);
        conversationUsage.hoverTimer = setTimeout(function () {
          conversationUsage.hoverTimer = null;
          if (!conversationUsage.pinned) setUsageDetailOpen(true);
        }, 120);
      });
      listen(unit, 'mouseleave', scheduleHideUsageDetail);
      listen(unit, 'click', function (event) {
        if (event && event.preventDefault) event.preventDefault();
        // 关着就打开；已打开但没钉住就钉住；已钉住再点才关闭。
        if (!conversationUsage.popover || conversationUsage.popover.hidden) {
          setUsageDetailOpen(true);
          return;
        }
        if (!conversationUsage.pinned) {
          pinUsageDetail();
          return;
        }
        closeUsageDetail();
      });
      listen(unit, 'keydown', function (event) {
        if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Escape') return;
        event.preventDefault();
        if (event.key === 'Escape') { closeUsageDetail(); return; }
        if (!conversationUsage.pinned) pinUsageDetail();
        else closeUsageDetail();
      });
    }
    function ensureUsageLauncher() {
      if (!conversationUsage.launcher) {
        conversationUsage.launcher = buildUsageLauncher();
        // 图标刚建出来时也要立刻拿到当前主题强调色，不能等下一拍轮询才换色。
        applyUsageSliderStyle();
      }
      var launcher = conversationUsage.launcher;
      var toolbar = usageToolbarHost();
      if (!toolbar) {
        launcher.hidden = true;
        if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.hidden = true;
        return false;
      }
      var unit = ensureUsageUnit();
      launcher.hidden = false;
      unit.hidden = false;
      var slot = usageContextSlot(toolbar);
      if (slot && toolbar.contains(slot)) {
        if (unit.parentNode !== slot.parentNode || unit.nextSibling !== slot) {
          slot.parentNode.insertBefore(unit, slot);
        }
      } else if (unit.parentNode !== toolbar) {
        toolbar.insertBefore(unit, toolbar.firstChild);
      }
      ensureUsageLauncherLiveState();
      return true;
    }
    // 容器只为呼吸环服务：图标外面包一层 inline-flex，环绕的就是这一整块。
    // 图标右侧的时间已经去掉——小窗里的「本轮」指标本来就是同一份计时，
    // 工具条上再挂一枚秒表只是把同一个数字说了两遍。
    function ensureUsageUnit() {
      var launcher = conversationUsage.launcher;
      var unit = conversationUsage.launcherUnit;
      if (!conversationUsage.unitLegacyCleaned) {
        // 旧节点只来自上一代注入；每次注入清理一次，不能挂到每秒心跳上。
        conversationUsage.unitLegacyCleaned = true;
        var stale = document.querySelectorAll('.wbs-usage-live-badge');
        for (var i = 0; i < stale.length; i++) {
          if (stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
        }
        var timers = document.querySelectorAll('.wbs-usage-launcher-timer');
        for (var t = 0; t < timers.length; t++) {
          if (timers[t].parentNode) timers[t].parentNode.removeChild(timers[t]);
        }
        var units = document.querySelectorAll('.wbs-usage-unit');
        for (var u = 0; u < units.length; u++) {
          if (units[u] !== conversationUsage.launcherUnit && units[u].parentNode) units[u].parentNode.removeChild(units[u]);
        }
      }
      if (!unit || !unit.parentNode) {
        unit = el('span', 'wbs-usage-unit');
        conversationUsage.launcherUnit = unit;
      }
      if (launcher.parentNode !== unit) unit.insertBefore(launcher, unit.firstChild);
      // 悬浮/点击/键盘都挂在整块上：图标和呼吸环是同一个可点控件。
      bindUsageUnitInteractions(unit);
      unit.setAttribute('aria-expanded', conversationUsage.pinned ? 'true' : 'false');
      return unit;
    }
    // 生成中只在图标外面加一圈呼吸环：不再挂秒表，计时只留在小窗的「本轮」里。
    function ensureUsageLauncherLiveState() {
      var unit = conversationUsage.launcherUnit;
      if (!unit) return false;
      if (!unit.querySelector('.wbs-usage-unit-ring')) {
        var ring = el('i', 'wbs-usage-unit-ring');
        ring.setAttribute('aria-hidden', 'true');
        unit.appendChild(ring);
      }
      updateUsageLiveText();
      return true;
    }
    // 浮层宽度可拖左边缘调整，钉住后仍然可以改宽；默认 300，窄窗按视口收。
    // 最小 140：会话侧栏并排、或只想留一条读数时，小窗必须能缩到很小。
    var USAGE_POPOVER_MIN_WIDTH = 140;
    var USAGE_POPOVER_MAX_WIDTH = 520;
    var USAGE_POPOVER_DEFAULT_WIDTH = 300;
    var USAGE_POPOVER_WIDTH_KEY = 'wbs-usage-pop-width';
    function usagePopoverWidth() {
      var max = Math.max(USAGE_POPOVER_MIN_WIDTH, Math.min(USAGE_POPOVER_MAX_WIDTH, window.innerWidth - 24));
      var min = Math.min(USAGE_POPOVER_MIN_WIDTH, max);
      // 调宽进行中优先用实时宽度，避免轮询把宽度读回旧值造成抽搐。
      if (conversationUsage.liveWidth) return conversationUsage.liveWidth;
      var saved = 0;
      try { saved = usageNumber(localStorage.getItem(USAGE_POPOVER_WIDTH_KEY)); } catch (_) { saved = 0; }
      if (!saved) return Math.min(USAGE_POPOVER_DEFAULT_WIDTH, max);
      return Math.max(min, Math.min(saved, max));
    }
    // 正文真正结束的位置：正文列与输入区谁更窄就以谁为准（取两者右缘的较小值），
    // 保证落点在任何内容之外。实测 .cr-document 比输入区窄 20px 左右，用输入区会白白
    // 少掉一条空白；而某些布局里 .cr-document 是整列满宽，用输入区才救得回来。
    function usageContentRightEdge(convRect, inputRect) {
      var rights = [];
      if (convRect && convRect.width > 0 && convRect.height > 0) rights.push(convRect.right);
      if (inputRect && inputRect.width > 0 && inputRect.height > 0) rights.push(inputRect.right);
      if (!rights.length) return 0;
      return Math.min.apply(null, rights);
    }
    // 右侧空白不够时退回右下角：贴视口右缘、底边压输入区上沿。
    // 宽度直接收到最小：既然只能压在内容上，就压得越少越好；用户拖宽后由落点记忆接管。
    function usageCornerRect(width) {
      var host = usageSummaryHost();
      var inputRect = host ? host.getBoundingClientRect() : null;
      var viewWidth = Math.max(240, window.innerWidth);
      var viewHeight = Math.max(240, window.innerHeight);
      var margin = 12;
      var gap = 10;
      var cornerWidth = Math.max(USAGE_POPOVER_MIN_WIDTH, Math.min(width, USAGE_POPOVER_MIN_WIDTH, viewWidth - margin * 2));
      var anchorTop = inputRect && inputRect.height > 0 ? inputRect.top : viewHeight - margin;
      // 底边贴输入区上沿，但至少给窗口留 140px：输入区几乎占满视口时不至于整块飞出屏幕。
      var bottom = Math.max(margin, Math.min(Math.round(viewHeight - anchorTop + gap), Math.round(viewHeight - margin - 140)));
      return {
        left: Math.max(margin, Math.round(viewWidth - cornerWidth - margin)),
        width: cornerWidth,
        bottom: bottom,
        // 高度只按「输入区上沿到视口顶部」的剩余空间算，不再保底 240 把窗口撑出屏幕。
        maxHeight: Math.max(140, Math.round(viewHeight - bottom - margin)),
      };
    }
    // 默认停靠区：正文右侧的空白带，底边贴输入区上沿，不压住会话输出。
    // 宽度按可用留白收口——留白只有 180 就停 180，不再为了保底宽度退回角落盖住正文。
    // 左侧不放：那边通常是会话列表侧栏，压上去比压正文更碍事。
    function usageDockRect(width) {
      var surface = conversationUsage.surface;
      var conversation = surface && surface.conversation;
      var convRect = conversation && conversation.getBoundingClientRect ? conversation.getBoundingClientRect() : null;
      var host = usageSummaryHost();
      var inputRect = host ? host.getBoundingClientRect() : null;
      var viewWidth = Math.max(240, window.innerWidth);
      var viewHeight = Math.max(240, window.innerHeight);
      var margin = 12;
      var gap = 10;
      var edges = usageContentRightEdge(convRect, inputRect);
      if (!edges) return null;
      var rightFree = Math.round(viewWidth - margin - (edges + gap));
      if (rightFree < USAGE_POPOVER_MIN_WIDTH) return null;
      var anchorTop = inputRect && inputRect.height > 0
        ? inputRect.top
        : (convRect && convRect.height > 0 ? convRect.bottom : viewHeight - margin);
      var bottom = Math.max(margin, Math.min(Math.round(viewHeight - anchorTop + gap), Math.round(viewHeight - margin - 140)));
      return {
        left: Math.round(edges + gap),
        width: Math.min(width, rightFree),
        bottom: bottom,
        maxHeight: Math.max(140, Math.min(Math.round(viewHeight - 24), Math.round(viewHeight - bottom - margin))),
      };
    }
    // 记忆落点是否压住正文：与正文列横向相交超过 24px 才算（留一点贴边容差）。
    // 旧版默认算法把窗口推到正文右上角，用户拖小后位置被记住，升级后仍会挡字；
    // 这种落点直接忽略，回到新的默认停靠位。用户重新拖一次后以新位置为准。
    function usagePopoverCoversContent(left, top, width, height) {
      var surface = conversationUsage.surface;
      var conversation = surface && surface.conversation;
      var convRect = conversation && conversation.getBoundingClientRect ? conversation.getBoundingClientRect() : null;
      var host = usageSummaryHost();
      var inputRect = host ? host.getBoundingClientRect() : null;
      var rect = convRect && convRect.width > 0 && convRect.height > 0
        ? convRect
        : (inputRect && inputRect.width > 0 && inputRect.height > 0 ? inputRect : null);
      if (!rect) return false;
      var tol = 24;
      var overlapX = Math.min(left + width, rect.right) - Math.max(left, rect.left);
      var overlapY = Math.min(top + height, rect.bottom) - Math.max(top, rect.top);
      return overlapX > tol && overlapY > tol;
    }
    function usageOverlayRect(anchorRect, viewport, panelWidth) {
      var margin = 12;
      var gap = 8;
      var viewWidth = Math.max(240, usageNumber(viewport && viewport.width));
      var viewHeight = Math.max(240, usageNumber(viewport && viewport.height));
      var width = Math.max(USAGE_POPOVER_MIN_WIDTH, Math.min(usageNumber(panelWidth) || USAGE_POPOVER_DEFAULT_WIDTH, viewWidth - margin * 2));
      var left = Math.min(Math.max(margin, usageNumber(anchorRect && anchorRect.left)), Math.max(margin, viewWidth - width - margin));
      var top = usageNumber(anchorRect && anchorRect.top);
      var bottom = usageNumber(anchorRect && anchorRect.bottom);
      var spaceAbove = top - gap - margin;
      var spaceBelow = viewHeight - bottom - gap - margin;
      var placement = spaceAbove < 260 && spaceBelow > spaceAbove ? 'below' : 'above';
      var available = placement === 'above' ? spaceAbove : spaceBelow;
      // 高度按「视口留边」与「与图标之间的空档」取小，上下都不越界；
      // 小视口里允许收到 140，不强行占满一屏把会话盖住。
      var maxHeight = Math.max(140, Math.min(Math.round(viewHeight - 24), available));
      return {
        left: Math.round(left),
        width: Math.round(width),
        placement: placement,
        top: placement === 'below' ? Math.round(bottom + gap) : null,
        bottom: placement === 'above' ? Math.round(viewHeight - top + gap) : null,
        maxHeight: maxHeight,
      };
    }
    // 落点记忆：v3 存「像素 + 当时视口尺寸 + 来源」，窗口缩小/放大/换屏（DPI 变化）时按比例换算，
    // 小窗停在相对位置；v2 只有 left,top，读到后按当前视口接管并迁移到 v3。
    // origin=user 表示用户亲手拖过/调过宽，重启后不再做「压住正文」校验；
    // 没有 origin 的是旧记录，只校验一次（见 positionUsagePopover）。
    var USAGE_POP_POS_KEY = 'wbs-usage-pop-pos-v3';
    var USAGE_POP_POS_LEGACY_KEY = 'wbs-usage-pop-pos-v2';
    function saveUsagePopoverPos(left, top, origin) {
      var pos = {
        left: Math.round(usageNumber(left)),
        top: Math.round(usageNumber(top)),
        vw: Math.max(240, Math.round(window.innerWidth)),
        vh: Math.max(240, Math.round(window.innerHeight)),
        origin: origin === 'auto' ? 'auto' : 'user',
      };
      conversationUsage.pos = pos;
      // 有新落点就不再沿用默认停靠缓存：下次按用户位置走。
      conversationUsage.dockPlacement = null;
      conversationUsage.posRejected = false;
      try { localStorage.setItem(USAGE_POP_POS_KEY, pos.left + ',' + pos.top + ',' + pos.vw + ',' + pos.vh + ',' + pos.origin); } catch (_) {}
      try { localStorage.removeItem(USAGE_POP_POS_LEGACY_KEY); } catch (_) {}
      return pos;
    }
    function clearUsagePopoverPos() {
      conversationUsage.pos = null;
      conversationUsage.dragLeft = null;
      conversationUsage.dragTop = null;
      conversationUsage.posRejected = false;
      // 双击复位后重新按当前布局停靠，旧停靠缓存不能留。
      conversationUsage.dockPlacement = null;
      try { localStorage.removeItem(USAGE_POP_POS_KEY); } catch (_) {}
      try { localStorage.removeItem(USAGE_POP_POS_LEGACY_KEY); } catch (_) {}
    }
    // 只读一次：每次重定位都读 localStorage 既慢又会被旧值盖掉内存里的最新落点。
    function ensureUsagePopoverPos() {
      if (conversationUsage.posLoaded) return conversationUsage.pos;
      conversationUsage.posLoaded = true;
      var parts = null;
      try { parts = (localStorage.getItem(USAGE_POP_POS_KEY) || '').split(','); } catch (_) { parts = null; }
      var legacy = !(parts && parts.length >= 2 && isFinite(Number(parts[0])) && isFinite(Number(parts[1])));
      if (legacy) {
        try { parts = (localStorage.getItem(USAGE_POP_POS_LEGACY_KEY) || '').split(','); } catch (_) { parts = null; }
      }
      if (!(parts && parts.length >= 2 && isFinite(Number(parts[0])) && isFinite(Number(parts[1])))) return null;
      var hasView = !legacy && parts.length >= 4 && isFinite(Number(parts[2])) && isFinite(Number(parts[3])) &&
        Number(parts[2]) > 0 && Number(parts[3]) > 0;
      // 四段 v3 记录只可能是拖动/调宽松手写下的用户落点，一律按 user 处理；
      // 只有刚迁移进来的 v2（缺视口尺寸）没有来源，才做那一次压正文校验。
      // 这样升级前的落点不会被反复判否，也不会因为一次内容变高就永久丢掉。
      var origin = '';
      if (!legacy && hasView && !(parts.length >= 5 && parts[4] !== 'user')) origin = 'user';
      var pos = {
        left: Number(parts[0]),
        top: Number(parts[1]),
        vw: hasView ? Number(parts[2]) : Math.max(240, window.innerWidth),
        vh: hasView ? Number(parts[3]) : Math.max(240, window.innerHeight),
        origin: origin,
      };
      conversationUsage.pos = pos;
      // 只升级真正缺视口尺寸的旧记录；带 origin 的新记录原样保留，
      // 写回时绝不能把来源标记丢掉，否则每次启动都会被重新判定一次。
      if (!hasView) {
        try { localStorage.setItem(USAGE_POP_POS_KEY, Math.round(pos.left) + ',' + Math.round(pos.top) + ',' + Math.round(pos.vw) + ',' + Math.round(pos.vh)); } catch (_) {}
      }
      try { localStorage.removeItem(USAGE_POP_POS_LEGACY_KEY); } catch (_) {}
      return pos;
    }
    // 按视口变化比例换算落点（纯函数，便于单测）：窗口缩到 0.58 倍宽，left 也缩到 0.58 倍。
    // 用比例而不是固定像素，是因为换屏（DPI 150%↔100%）会让 CSS 视口宽高一起变，
    // 固定像素会直接把小窗甩到离内容很远的位置。
    function usageScalePopoverPos(left, top, baseWidth, baseHeight, viewWidth, viewHeight) {
      var baseW = Math.max(1, usageNumber(baseWidth));
      var baseH = Math.max(1, usageNumber(baseHeight));
      return {
        left: usageNumber(left) * (Math.max(240, usageNumber(viewWidth)) / baseW),
        top: usageNumber(top) * (Math.max(240, usageNumber(viewHeight)) / baseH),
      };
    }
    function scaledUsagePopoverPos() {
      var pos = ensureUsagePopoverPos();
      if (!pos) return null;
      return usageScalePopoverPos(pos.left, pos.top, pos.vw, pos.vh, window.innerWidth, window.innerHeight);
    }
    // 原生窗口按钮避让带：工作台窗口把 — □ ✕ 画成 DOM（.window-controls-container），
    // 抬 z-index 就能盖住；但「工作台」按钮开出来的 Agent 新窗口用的是原生标题栏，
    // 按钮由系统画在网页之上，DOM z-index 再高也压不住（CDP 截图也不含这层，所以
    // 只看截图会误判成没遮挡）。这类窗口只能让浮层在几何上避开顶部这条带。
    // 有 DOM 窗口按钮或 WorkBuddy 自绘顶栏时返回 0：那些窗口靠层级已经解决。
    function nativeTitlebarInset() {
      try {
        // WorkDaddy 的顶部菜单栏是 DOM（#workbuddy-menubar-container，高 30px、z 10000）：
        // 和原生标题栏一样当作安全区，小窗与机器人不能钻进这条带，也不能盖住菜单。
        var menubar = document.querySelector('#workbuddy-menubar-container,.workbuddy-topbar');
        if (menubar) {
          var mr = menubar.getBoundingClientRect();
          if (mr.width > 0 && mr.height > 0 && mr.bottom > 0 && mr.top < 120) {
            var safe = Math.round(mr.bottom);
            if (safe > 0 && safe < 200) return safe;
          }
        }
        if (document.querySelector('.window-controls-container')) return 0;
        var row = document.querySelector('.titlebar-menu-row');
        if (!row) return 0;
        var h = Math.round(row.getBoundingClientRect().height);
        return h > 0 && h < 80 ? h : 32;
      } catch (_) { return 0; }
    }
    // 拖拽落点统一做视口夹紧，不允许跑出屏幕，也不允许钻进原生标题栏。
    function clampUsagePopover(left, top, width, height) {
      var margin = 8;
      var topMin = Math.max(margin, nativeTitlebarInset());
      var viewWidth = Math.max(240, window.innerWidth);
      var viewHeight = Math.max(240, window.innerHeight);
      var maxLeft = Math.max(margin, viewWidth - width - margin);
      var maxTop = Math.max(topMin, viewHeight - Math.min(height, viewHeight - topMin - margin) - margin);
      return {
        left: Math.round(Math.min(Math.max(margin, usageNumber(left)), maxLeft)),
        top: Math.round(Math.min(Math.max(topMin, usageNumber(top)), maxTop)),
      };
    }
    // 默认停靠落点只有一份来源：算出一次后按视口尺寸缓存，同一视口内原样复用。
    // 切会话、新建会话都会换掉正文/输入区矩形，若每次都重算，窗口会跟着跳到别处。
    function usageViewportSize() {
      return {
        width: Math.max(240, Math.round(window.innerWidth)),
        height: Math.max(240, Math.round(window.innerHeight)),
      };
    }
    function usagePlacementInView(place, view) {
      if (!place) return false;
      var snapshot = view || usageViewportSize();
      return place.vw === snapshot.width && place.vh === snapshot.height;
    }
    // 一处落地：left 一定是像素，纵向二选一（top 固定 / bottom 贴输入区），
    // 两种锚点都带着当时的 maxHeight，复用时不会因为内容变长把窗口顶出屏幕。
    // 宽度分档：窄窗竖排读数、宽窗放大读数，与原型 is-narrow / is-wide 一致。
    function usageSyncWidthClasses(popover) {
      if (!popover) return;
      var width = 0;
      try { width = Math.round(popover.getBoundingClientRect().width); } catch (_) { width = 0; }
      if (!(width > 0) && popover.style) {
        var raw = parseFloat(popover.style.width);
        if (isFinite(raw)) width = Math.round(raw);
      }
      if (!popover.classList || !popover.classList.toggle) return;
      popover.classList.toggle('is-narrow', width > 0 && width < 200);
      popover.classList.toggle('is-wide', width >= 340);
    }
    function applyUsagePopoverPlacement(place) {
      var popover = conversationUsage.popover;
      if (!popover || !place) return;
      popover.style.left = Math.round(place.left) + 'px';
      popover.style.width = Math.round(place.width) + 'px';
      usageSyncWidthClasses(popover);
      popover.style.maxHeight = Math.max(0, Math.round(place.maxHeight)) + 'px';
      popover.style.overflow = 'hidden';
      if (place.top == null) {
        popover.style.top = 'auto';
        popover.style.bottom = Math.round(place.bottom) + 'px';
      } else {
        // 固定 top 的落点统一抬到原生标题栏之下，避免被系统窗口按钮盖住头部。
        popover.style.top = Math.max(Math.round(place.top), nativeTitlebarInset()) + 'px';
        popover.style.bottom = 'auto';
      }
    }
    function rememberUsageDockPlacement(place, view) {
      var snapshot = view || usageViewportSize();
      conversationUsage.dockPlacement = {
        left: Math.round(place.left),
        top: place.top == null ? null : Math.round(place.top),
        bottom: place.top == null ? Math.round(place.bottom) : null,
        width: Math.round(place.width),
        maxHeight: Math.round(place.maxHeight),
        vw: snapshot.width,
        vh: snapshot.height,
      };
      return conversationUsage.dockPlacement;
    }
    // 浮层锚定机器人图标：图标在输入框右下角，所以默认向上展开并右对齐视口。
    function positionUsagePopover() {
      var popover = conversationUsage.popover;
      var launcher = conversationUsage.launcher;
      if (!popover || popover.hidden) return;
      if (conversationUsage.interacting) return;
      var view = usageViewportSize();
      var base = scaledUsagePopoverPos();
      var width = usagePopoverWidth();
      var height = Math.min(popover.offsetHeight || 320, view.height - 16);
      // 旧记录（没有 origin）只校验一次：判定输入里的会话矩形与面板高度会随
      // 进新会话、开合设置面板变化，反复校验会让窗口在记忆位与停靠位之间弹跳。
      // 用户亲手摆过的位置（origin=user 或本次已拖过）一律以用户为准。
      if (base && !conversationUsage.userPlaced && !conversationUsage.posChecked &&
          !(conversationUsage.pos && conversationUsage.pos.origin)) {
        conversationUsage.posChecked = true;
        if (usagePopoverCoversContent(base.left, base.top, width, height)) {
          // 判否只影响本次运行：记录留在存储里，下次启动按当时布局再判，
          // 不因为一次内容变高就把用户摆过的位置永久删掉。
          conversationUsage.posRejected = true;
        }
      }
      if (base && conversationUsage.posRejected) base = null;
      if (base) {
        // 夹紧结果只写内联样式与 dragLeft/dragTop（渲染缓存），不回写基准：
        // 窗口缩小被夹到边上，放大回来还能回到用户拖的位置。
        var dragged = clampUsagePopover(base.left, base.top, width, height);
        conversationUsage.dragLeft = dragged.left;
        conversationUsage.dragTop = dragged.top;
        applyUsagePopoverPlacement({
          left: dragged.left,
          top: dragged.top,
          width: width,
          // 贴底拖动时按剩余高度收缩，不能反而保底 120px 把浮层撑出视口。
          maxHeight: Math.max(0, Math.floor(window.innerHeight - dragged.top - 8)),
        });
        return;
      }
      // 没有记忆落点时沿用本次打开已经算出的停靠位：同一视口内不重新停靠。
      var frozen = conversationUsage.dockPlacement;
      if (usagePlacementInView(frozen, view)) {
        applyUsagePopoverPlacement(frozen);
        return;
      }
      // 默认锚定机器人图标正上方，右下角的旧停靠逻辑只在拖动后生效。
      var anchor = launcher && launcher.parentNode ? launcher.getBoundingClientRect() : null;
      if (!anchor || !anchor.width) {
        var toolbar = usageToolbarHost();
        anchor = toolbar ? toolbar.getBoundingClientRect() : null;
      }
      if (!anchor || !anchor.width) return;
      // 默认落点按「先不挡内容」排优先级：
      // 1) 正文右侧的空白带（宽度按留白收口，不压住正文，输入区上沿对齐）；
      // 2) 放不下最小宽度时才落右下角，且只占最小宽度（最后手段，仍贴输入区上沿）；
      // 3) 连输入区都量不到时退回最左侧。
      // 拖过一次之后位置由 wbs-usage-pop-pos-v3 记住，不再回到这里。
      var dock = usageDockRect(width) || usageCornerRect(width);
      if (dock) {
        rememberUsageDockPlacement({
          left: dock.left,
          top: null,
          bottom: dock.bottom,
          width: dock.width,
          maxHeight: dock.maxHeight,
        }, view);
        applyUsagePopoverPlacement(conversationUsage.dockPlacement);
        return;
      }
      var box = usageOverlayRect(anchor, { width: window.innerWidth, height: window.innerHeight }, width);
      box.left = 12;
      rememberUsageDockPlacement({
        left: box.left,
        top: box.placement === 'below' ? box.top : null,
        bottom: box.placement === 'below' ? null : box.bottom,
        width: box.width,
        maxHeight: box.maxHeight,
      }, view);
      applyUsagePopoverPlacement(conversationUsage.dockPlacement);
    }
    // 内容长过视口时把浮层整体上移，贴底展开也不会被裁掉。
    function keepUsagePopoverInView() {
      var popover = conversationUsage.popover;
      if (!popover || popover.hidden) return;
      // 拖动或调宽期间不要自动挪位置，否则会和指针抢。
      if (conversationUsage.interacting) return;
      var rect = popover.getBoundingClientRect();
      if (!rect.height) return;
      var overflow = rect.bottom - (window.innerHeight - 8);
      if (overflow <= 0) return;
      var top = Math.max(Math.max(8, nativeTitlebarInset()), Math.round(rect.top - overflow));
      popover.style.top = top + 'px';
      popover.style.bottom = 'auto';
      // 只挪渲染位置，不改落点基准：这是内容变长后的临时上移，
      // 视口尺寸变化会按基准重算，写回基准会让小窗越调越靠上。
      if (conversationUsage.dragLeft !== null) conversationUsage.dragTop = top;
      // 默认停靠缓存同步改成上移后的固定位置，否则下一次重定位会按旧的
      // bottom 锚点把窗口拉回去，表现为设置面板一开一合就上下跳。
      var frozen = conversationUsage.dockPlacement;
      if (frozen && frozen.top == null) {
        conversationUsage.dockPlacement = {
          left: frozen.left,
          top: top,
          bottom: null,
          width: frozen.width,
          maxHeight: Math.max(0, Math.floor(window.innerHeight - top - 8)),
          vw: frozen.vw,
          vh: frozen.vh,
        };
      }
    }
    // 标题栏按住即可拖动浮层，双击回到贴边位置；钉住只表示常显，照样能拖。
    function wireUsagePopoverDrag(popover, handle) {
      listen(handle, 'pointerdown', function (event) {
        if (event.button !== undefined && event.button !== 0) return;
        if (event.target && event.target.closest && event.target.closest('button')) return;
        // 上一次指针事件丢失时可能留下旧会话，先收尾再开新的，避免两套监听叠加拉拽。
        if (conversationUsage.dragCleanup) {
          var stale = conversationUsage.dragCleanup;
          conversationUsage.dragCleanup = null;
          stale();
        }
        // 调宽没收到收尾事件时 interactionKind 会停在 'resize'：
        // 以前这里直接 return，等于把小窗的拖动永久锁死。只有调宽真的还在跑才让位，
        // 残留状态一律就地清掉再继续拖动。
        if (conversationUsage.interactionKind === 'resize') {
          if (conversationUsage.resizeCleanup) return;
          conversationUsage.interacting = false;
        }
        conversationUsage.interactionKind = '';
        // 样式面板跟着小窗走：拖动时不再收起它，只按新位置重新贴边。
        // 面板定位算法保证面板与小窗矩形永不相交，所以跟手重排不会抢走
        // 标题栏的按下；以前这里直接 hide，用户一拖小窗面板就没了。
        var stylePanel = conversationUsage.sliderConfig;
        var stylePanelAt = 0;
        var syncStylePanel = function (force) {
          if (!stylePanel || stylePanel.hidden) return;
          var now = Date.now();
          if (!force && now - stylePanelAt < 80) return;
          stylePanelAt = now;
          positionUsageSliderConfig();
        };
        syncStylePanel(true);
        // 起点取布局坐标（computed left/top 不受动画或主题 transform 影响），
        // rect 只做兜底；这样动画还没结束就抓取也不会先跳一下。
        popover.classList.add('is-dragging');
        var rect = popover.getBoundingClientRect();
        var computed = window.getComputedStyle(popover);
        var layoutLeft = parseFloat(computed.left);
        var layoutTop = parseFloat(computed.top);
        var layoutWidth = parseFloat(computed.width);
        var layoutHeight = parseFloat(computed.height);
        var startLeft = isFinite(layoutLeft) ? layoutLeft : rect.left;
        var startTop = isFinite(layoutTop) ? layoutTop : rect.top;
        var startWidth = isFinite(layoutWidth) && layoutWidth > 0 ? layoutWidth : rect.width;
        var startHeight = Math.max(120, Math.ceil(isFinite(layoutHeight) && layoutHeight > 0 ? layoutHeight : rect.height));
        var startX = event.clientX;
        var startY = event.clientY;
        var pointerId = event.pointerId;
        var moved = false;
        var done = false;
        conversationUsage.interactionKind = 'drag';
        conversationUsage.interacting = true;
        // 起步就把当前位置和宽度锁成内联值，第一下移动不会因为锚点/宽度换算跳一格。
        popover.style.left = Math.round(startLeft) + 'px';
        popover.style.top = Math.round(startTop) + 'px';
        popover.style.bottom = 'auto';
        popover.style.width = Math.round(startWidth) + 'px';
        popover.style.maxHeight = startHeight + 'px';
        if (handle.setPointerCapture && pointerId !== undefined) {
          try { handle.setPointerCapture(pointerId); } catch (_) {}
        }
        var move = function (ev) {
          if (!moved && Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 3) return;
          moved = true;
          // 拖动一开始上下文明细窗口立即收起：它按旧落点贴在 body 上，
          // 不跟着小窗走，拖着拖着就会留在原地误导人。单击/双击复位不移动，
          // 不会走到这里，网格仍可按悬浮正常出现。
          hideUsageContextGrid();
          var box = clampUsagePopover(startLeft + (ev.clientX - startX), startTop + (ev.clientY - startY), startWidth, startHeight);
          conversationUsage.dragLeft = box.left;
          conversationUsage.dragTop = box.top;
          popover.style.left = box.left + 'px';
          popover.style.top = box.top + 'px';
          syncStylePanel(false);
          if (ev.cancelable) ev.preventDefault();
        };
        var cleanup = function (persist) {
          if (done) return;
          done = true;
          document.removeEventListener('pointermove', move, true);
          document.removeEventListener('pointerup', up, true);
          document.removeEventListener('pointercancel', cancel, true);
          handle.removeEventListener('lostpointercapture', lost);
          if (handle.releasePointerCapture && pointerId !== undefined) {
            try { handle.releasePointerCapture(pointerId); } catch (_) {}
          }
          popover.classList.remove('is-dragging');
          // 松手后禁掉动画兜底，避免任何入场/位移动画在释放瞬间重播。
          popover.classList.add('no-pop-anim');
          if (conversationUsage.interactionKind === 'drag') conversationUsage.interactionKind = '';
          if (conversationUsage.dragCleanup === cleanup) conversationUsage.dragCleanup = null;
          conversationUsage.interacting = false;
          // 拖到窗口外松手收不到 mouseleave；未钉住时补一次收起检查，避免小窗永久悬浮。
          if (!conversationUsage.pinned) scheduleHideUsageDetail();
          if (!persist) { syncStylePanel(true); return; }
          // 松手即落盘：记下当前像素与当前视口尺寸，之后视口变化按比例换算。
          conversationUsage.userPlaced = true;
          saveUsagePopoverPos(conversationUsage.dragLeft, conversationUsage.dragTop);
          positionUsagePopover();
          syncStylePanel(true);
        };
        var up = function () { cleanup(moved); };
        var cancel = function () { cleanup(moved); };
        var lost = function () { cleanup(moved); };
        conversationUsage.dragCleanup = cleanup;
        document.addEventListener('pointermove', move, true);
        document.addEventListener('pointerup', up, true);
        document.addEventListener('pointercancel', cancel, true);
        handle.addEventListener('lostpointercapture', lost);
        if (event.cancelable) event.preventDefault();
      });
      listen(handle, 'dblclick', function (event) {
        // 标题栏里的操作按钮（设置/图钉/复制/折叠等）连点两下会向标题栏冒泡出 dblclick：
        // 不拦掉就会把连续点设置误判成「双击复位」，自由位置的小窗被弹回停靠位。
        if (event.target && event.target.closest && event.target.closest('button,input,select,textarea,[role="button"]')) return;
        // 双击复位：位置交回默认停靠算法，压不压正文也重新判定。
        conversationUsage.userPlaced = false;
        clearUsagePopoverPos();
        positionUsagePopover();
      });
    }
    // 左边缘调宽手柄：只要浮层打开就能用，钉住只负责常显，不再限制调宽。
    // 新建会话没有内容时浮层默认悬浮打开（未钉住），以前手柄被钉住状态挡住，
    // 用户会以为小窗宽度不可调；现在打开即有手柄，钉住只影响是否常驻。
    function wireUsagePopoverResize(popover, handle) {
      listen(handle, 'pointerdown', function (event) {
        if (event.button !== undefined && event.button !== 0) return;
        // 开始调宽就说明用户要留住这块窗口：顺手钉住，松手后不会因为
        // 未钉住被悬浮收起逻辑关掉，调宽结果也就能马上看到。
        if (!conversationUsage.pinned) pinUsageDetail();
        // 收起/展开只藏内容，不改宽度与位置。
        if (conversationUsage.resizeCleanup) {
          var stale = conversationUsage.resizeCleanup;
          conversationUsage.resizeCleanup = null;
          stale();
        }
        // 设置模式下的「主题样式」面板跟着小窗调宽实时重排，和拖动标题栏同一套
        // 80ms 节流；松手后再按最终矩形收一次，面板不会被拖出去的旧位置留在原地。
        var stylePanel = conversationUsage.sliderConfig;
        var stylePanelAt = 0;
        var syncStylePanel = function (force) {
          if (!stylePanel || stylePanel.hidden) return;
          var nowMs = Date.now();
          if (!force && nowMs - stylePanelAt < 80) return;
          stylePanelAt = nowMs;
          positionUsageSliderConfig();
        };
        syncStylePanel(true);
        // 与拖动对称：只有拖动真的还在跑才让位，残留的 'drag' 就地清掉，
        // 否则一次丢失的 pointerup 会让左边缘的调宽也永久失效。
        if (conversationUsage.interactionKind === 'drag') {
          if (conversationUsage.dragCleanup) return;
          conversationUsage.interactionKind = '';
          conversationUsage.interacting = false;
        }
        popover.classList.add('is-resizing');
        var rect = popover.getBoundingClientRect();
        var computed = window.getComputedStyle(popover);
        var layoutWidth = parseFloat(computed.width);
        var layoutLeft = parseFloat(computed.left);
        var layoutTop = parseFloat(computed.top);
        var startX = event.clientX;
        var startWidth = isFinite(layoutWidth) && layoutWidth > 0 ? layoutWidth : rect.width;
        var startLeft = Math.round(isFinite(layoutLeft) ? layoutLeft : rect.left);
        var startTop = Math.round(isFinite(layoutTop) ? layoutTop : rect.top);
        var rightEdge = startLeft + startWidth;
        var pointerId = event.pointerId;
        var moved = false;
        var done = false;
        var maxWidth = Math.max(USAGE_POPOVER_MIN_WIDTH, Math.min(USAGE_POPOVER_MAX_WIDTH, window.innerWidth - 16));
        conversationUsage.interactionKind = 'resize';
        conversationUsage.interacting = true;
        if (handle.setPointerCapture && pointerId !== undefined) {
          try { handle.setPointerCapture(pointerId); } catch (_) {}
        }
        var apply = function (nextWidth) {
          // 右边缘固定往左扩；left 同时夹在视口内，松手不会再被旧 left 拉回去。
          var nextLeft = Math.round(Math.max(8, Math.min(rightEdge - nextWidth, window.innerWidth - nextWidth - 8)));
          conversationUsage.dragLeft = nextLeft;
          conversationUsage.dragTop = startTop;
          conversationUsage.liveWidth = nextWidth;
          popover.style.left = nextLeft + 'px';
          popover.style.top = startTop + 'px';
          popover.style.bottom = 'auto';
          popover.style.width = nextWidth + 'px';
          usageSyncWidthClasses(popover);
          // 调宽时同理：可用高度不足就收缩，避免小视口下压出屏幕底部。
          popover.style.maxHeight = Math.max(0, Math.floor(window.innerHeight - startTop - 8)) + 'px';
          syncStylePanel(false);
        };
        var move = function (ev) {
          var desired = startWidth + (startX - ev.clientX);
          var edgeLimit = Math.max(USAGE_POPOVER_MIN_WIDTH, rightEdge - 8);
          var next = Math.round(Math.max(USAGE_POPOVER_MIN_WIDTH, Math.min(maxWidth, edgeLimit, desired)));
          if (!moved && next === Math.round(startWidth)) return;
          moved = true;
          // 调宽与拖动同理：宽度一变，按旧矩形定位的上下文明细窗口立刻收起。
          hideUsageContextGrid();
          apply(next);
          if (ev.cancelable) ev.preventDefault();
        };
        var cleanup = function (persist) {
          if (done) return;
          done = true;
          document.removeEventListener('pointermove', move, true);
          document.removeEventListener('pointerup', up, true);
          document.removeEventListener('pointercancel', cancel, true);
          handle.removeEventListener('lostpointercapture', lost);
          if (handle.releasePointerCapture && pointerId !== undefined) {
            try { handle.releasePointerCapture(pointerId); } catch (_) {}
          }
          popover.classList.remove('is-resizing');
          popover.classList.add('no-pop-anim');
          if (conversationUsage.interactionKind === 'resize') conversationUsage.interactionKind = '';
          if (conversationUsage.resizeCleanup === cleanup) conversationUsage.resizeCleanup = null;
          conversationUsage.interacting = false;
          conversationUsage.liveWidth = 0;
          if (!conversationUsage.pinned) scheduleHideUsageDetail();
          if (!persist) return;
          var live = popover.getBoundingClientRect();
          conversationUsage.dragLeft = Math.round(live.left);
          conversationUsage.dragTop = Math.round(live.top);
          conversationUsage.userPlaced = true;
          try { localStorage.setItem(USAGE_POPOVER_WIDTH_KEY, String(Math.round(live.width))); } catch (_) {}
          saveUsagePopoverPos(conversationUsage.dragLeft, conversationUsage.dragTop);
          // 用最终 left/top 重新定位，避免松手跳回调宽前的位置。
          positionUsagePopover();
          // 样式面板同样按最终矩形贴边，不会留在调宽前的位置压住小窗。
          syncStylePanel(true);
        };
        var up = function () { cleanup(moved); };
        var cancel = function () { cleanup(moved); };
        var lost = function () { cleanup(moved); };
        conversationUsage.resizeCleanup = cleanup;
        document.addEventListener('pointermove', move, true);
        document.addEventListener('pointerup', up, true);
        document.addEventListener('pointercancel', cancel, true);
        handle.addEventListener('lostpointercapture', lost);
        if (event.cancelable) event.preventDefault();
      });
    }
    // 布局顺序：模块顺序与瓦片顺序各自落盘，编辑模式拖动后立即生效。
    var USAGE_MODULE_ORDER_KEY = 'wbs-usage-module-order-v2';
    var USAGE_TILE_ORDER_KEY = 'wbs-usage-tile-order-v2';
    function readUsageOrder(key, fallback) {
      var list = null;
      try { list = JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { list = null; }
      if (!Array.isArray(list)) list = [];
      var allowed = {};
      var seen = {};
      var clean = [];
      for (var i = 0; i < fallback.length; i++) allowed[fallback[i]] = true;
      // 白名单 + 去重：旧版本/损坏数据里的非法键或重复键不能进入渲染顺序。
      for (var j = 0; j < list.length; j++) {
        var item = list[j];
        if (typeof item !== 'string' || !allowed[item] || seen[item]) continue;
        seen[item] = true;
        clean.push(item);
      }
      for (var k = 0; k < fallback.length; k++) {
        if (!seen[fallback[k]]) clean.push(fallback[k]);
      }
      return clean;
    }
    function writeUsageOrder(key, list) {
      try { localStorage.setItem(key, JSON.stringify(list)); } catch (_) {}
    }
    function usageTileOrder() {
      var keys = [];
      for (var i = 0; i < WBS_USAGE_TILES.length; i++) keys.push(WBS_USAGE_TILES[i].key);
      return readUsageOrder(USAGE_TILE_ORDER_KEY, keys);
    }
    function usageModuleOrder() {
      // 'live' 已并进机器人图标，不再参与小窗内的模块排序；
      // readUsageOrder 会按白名单把旧版本存下的 'live' 过滤掉。
      // 默认从上到下：上下文窗口与思考强度滑条、上下文占用、模型选择、模型额度。
      return readUsageOrder(USAGE_MODULE_ORDER_KEY, ['controls', 'context', 'model', 'quota']);
    }
    function usageModuleNodes(name) {
      var popover = conversationUsage.popover;
      if (!popover) return [];
      if (name === 'models') {
        // 模型选择行才是「模型选择」这一项的真身；明细表是旧布局残留，存在时一起带上。
        return [
          popover.querySelector('.wbs-session-usage-model'),
          popover.querySelector('.wbs-session-usage-detail-head'),
          popover.querySelector('.wbs-session-usage-detail-body'),
          popover.querySelector('.wbs-session-usage-models-line'),
        ].filter(function (node) { return !!node; });
      }
      var node = popover.querySelector('[data-usage-module="' + name + '"]');
      return node ? [node] : [];
    }
    function currentUsageModuleOrder() {
      var popover = conversationUsage.popover;
      var order = [];
      if (!popover) return order;
      var nodes = popover.querySelectorAll('[data-usage-module]');
      for (var i = 0; i < nodes.length; i++) order.push(nodes[i].getAttribute('data-usage-module'));
      return order;
    }
    // 滑条显隐只在这里判定：隐藏配置在退出设置后必须继续生效，
    // 轮询刷新时也不能把已隐藏的滑条重新放出来。
    function applyUsageSliderVisibility() {
      var popover = conversationUsage.popover;
      if (!popover) return;
      var configuring = !!conversationUsage.configuring;
      // 模型选择行与滑条同一条规则：关掉就整行消失；设置模式里以置灰形态留着，
      // 否则用户在设置里看不到自己刚关掉的那一项，也就没法再点回来。
      var modelRow = popover.querySelector('.wbs-session-usage-model');
      if (modelRow) {
        var modelOff = wbsUsagePlacement('models') === 'off';
        // 没有官方模型数据时同样收起（渲染侧本来就这么判），设置模式下才露出来置灰。
        modelRow.hidden = (modelOff || !conversationUsage.modelOfficial) && !configuring;
        modelRow.classList.toggle('is-off-slider', modelOff);
      }
      var ctx = popover.querySelector('.wbs-session-usage-ctx');
      if (ctx) {
        var ctxOff = wbsUsagePlacement('contextSlider') === 'off';
        // 上下文窗口始终占位：新建对话时宿主还没给档位表，也按当前窗口长度显示
        // 成一条锁住的滑条（渲染那侧已经补了长度回落），不再整块消失。
        ctx.hidden = ctxOff && !configuring;
        ctx.classList.toggle('is-off-slider', ctxOff);
        var ctxInput = ctx.querySelector('.wbs-session-usage-slider-input');
        if (ctxInput) {
          // 生成中宿主会拒绝重启模型并弹「模型切换失败」，滑条必须保持禁用；
          // 这里不能只看 locked/configuring，否则会把渲染侧写入的流式禁用覆盖掉。
          ctxInput.disabled = configuring || ctxInput.getAttribute('data-locked') === '1' ||
            ctx.getAttribute('data-streaming') === '1';
        }
      }
      var think = popover.querySelector('.wbs-session-usage-think');
      if (think) {
        var thinkOff = wbsUsagePlacement('thinkingSlider') === 'off';
        think.hidden = (thinkOff && !configuring) || (think.getAttribute('data-has-options') === '0' && !configuring);
        think.classList.toggle('is-off-slider', thinkOff);
        var thinkInput = think.querySelector('.wbs-session-usage-slider-input');
        if (thinkInput) {
          thinkInput.disabled = configuring || thinkInput.getAttribute('data-locked') === '1';
        }
      }
      // 额度块只由数据与显隐驱动：没有额度数据时渲染侧已收起，这里不能把它放回来。
      var quota = popover.querySelector('.wbs-session-usage-quota');
      if (quota) {
        var quotaOff = wbsUsagePlacement('quota') === 'off';
        quota.hidden = (quotaOff || conversationUsage.quotaHasRows === false) && !configuring;
        quota.classList.toggle('is-off-slider', quotaOff);
      }
    }
    // 「显示内容」里真正会渲染的小窗模块。全部关掉时小窗没有任何读数，自动收起；
    // 只有用户主动点开图标时才用空态说明告诉他去哪儿加回来。
    var WBS_USAGE_WINDOW_MODULES = ['contextSlider', 'thinkingSlider', 'context', 'models', 'quota'];
    function usageVisibleWindowModules() {
      var visible = [];
      for (var i = 0; i < WBS_USAGE_WINDOW_MODULES.length; i++) {
        if (wbsUsagePlacement(WBS_USAGE_WINDOW_MODULES[i]) !== 'off') visible.push(WBS_USAGE_WINDOW_MODULES[i]);
      }
      return visible;
    }
    function syncUsageEmptyState() {
      var popover = conversationUsage.popover;
      if (!popover) return false;
      var empty = popover.querySelector('.wbs-usage-empty');
      if (!empty) return false;
      var none = usageVisibleWindowModules().length === 0;
      // 设置模式下被关掉的模块会以置灰形态露出来，此时不显示空态说明。
      empty.hidden = !none || !!conversationUsage.configuring;
      return none;
    }
    // 显示内容全部关掉后自动收起小窗：空窗口没有任何读数，留着只是挡住会话。
    // 设置模式下先不动（否则用户没法把内容加回来），退出设置时再补一次。
    function closeUsageIfEmpty() {
      if (conversationUsage.configuring || conversationUsage.closingDetail) return false;
      if (usageVisibleWindowModules().length) return false;
      var popover = conversationUsage.popover;
      if (!popover || popover.hidden || popover.classList.contains('is-closing')) return false;
      setUsageDetailOpen(false);
      return true;
    }
    // 应用顺序与置灰：可见瓦片按保存顺序在前，隐藏的自动沉到最后。
    function applyUsageLayout() {
      var popover = conversationUsage.popover;
      if (!popover) return;
      // 拖动或调宽时不重排布局，松手后再一次性应用。
      if (conversationUsage.interacting) return;
      var tileKeys = usageTileOrder();
      var moduleKeys = usageModuleOrder();
      var ctxPlace = wbsUsagePlacement('contextSlider');
      var thinkPlace = wbsUsagePlacement('thinkingSlider');
      var offKeys = [];
      for (var k = 0; k < tileKeys.length; k++) {
        if (wbsUsagePlacement(tileKeys[k]) === 'off') offKeys.push(tileKeys[k]);
      }
      // 顺序和显隐都没变就跳过 DOM 重排，轮询刷新只更新数值。
      var layoutSig = tileKeys.join(',') + '|' + offKeys.join(',') + '|' + moduleKeys.join(',') + '|' +
        (conversationUsage.configuring ? 1 : 0) + '|' + ctxPlace + '|' + thinkPlace + '|' +
        usageVisibleWindowModules().join(',');
      if (conversationUsage.layoutSig === layoutSig) {
        applyUsageSliderVisibility();
        syncUsageSliderConfig();
        syncUsageEmptyState();
        return;
      }
      conversationUsage.layoutSig = layoutSig;
      var stats = popover.querySelector('.wbs-session-usage-stats');
      if (stats) {
        var visible = [];
        var hiddenTiles = [];
        tileKeys.forEach(function (key) {
          var node = stats.querySelector('[data-usage-tile="' + key + '"]');
          if (!node) return;
          if (wbsUsagePlacement(key) === 'off') hiddenTiles.push(node);
          else visible.push(node);
        });
        visible.concat(hiddenTiles).forEach(function (node) { stats.appendChild(node); });
        Array.prototype.forEach.call(stats.querySelectorAll('[data-usage-tile]'), function (node) {
          node.classList.toggle('is-off', wbsUsagePlacement(node.getAttribute('data-usage-tile')) === 'off');
        });
      }
      moduleKeys.forEach(function (name) {
        usageModuleNodes(name).forEach(function (node) { popover.appendChild(node); });
      });
      syncUsageEmptyState();
      applyUsageSliderVisibility();
      syncUsageSliderConfig();
    }
    // 各套主题只有这一份视觉参数：设置预览、正式胶囊、小窗强调色、消息用量卡
    // 全部从这张表取值（applyUsageSliderStyle 写内联变量）。CSS 里不再有
    // [data-usage-slider-style=…] 的逐主题配色——两套来源就是「预览是翡翠绿、
    // 真胶囊还是紫色」这种不一致的根因（daddy-ui.css 与 inject.js 各写过一份）。
    // 六套配色统一压低饱和度，与 daemon.js 的 BUILTIN_THEMES 同色系：以浅色
    // 翡翠绿、暖陶的纸感低饱和为基准，避免高饱和霓虹色长时间使用疲劳。
    var USAGE_SLIDER_THEMES = [
      {
        key: 'codex', name: '翡翠绿', tag: '翡翠绿',
        accent: '#10a37f', accentDark: '#66b99c',
        fill: 'linear-gradient(90deg,#064e3b 0%,#0f766e 32%,#10a37f 64%,#9fd3c0 100%)',
        fillLight: 'linear-gradient(90deg,#064e3b 0%,#0f766e 38%,#10a37f 74%,#10a37f 100%)',
        energy: 'linear-gradient(90deg,#053b2d 0%,#0b5f56 34%,#0d8f74 72%,#9fd3c0 100%)',
        energyLight: 'linear-gradient(90deg,#053b2d 0%,#0b5f56 38%,#0d8f74 74%,#10a37f 100%)',
        rail: 'linear-gradient(90deg,#064e3b,#10a37f 58%,#9fd3c0)',
        star: '#d1fae5', starDark: '#c4e3d7',
        ink: '#0b7a5e', inkDark: '#66b99c',
        glow: 'rgba(16,163,127,.14)', glowDark: 'rgba(102,185,156,.14)',
        glowSoft: 'rgba(159,211,192,.10)', glowSoftDark: 'rgba(102,185,156,.07)',
        shadowPanel: '0 1px 2px rgba(13,13,13,.06),0 16px 38px -18px rgba(13,13,13,.34),0 0 0 1px rgba(16,163,127,.05)',
        shadowPanelDark: '0 2px 6px rgba(0,0,0,.3),0 22px 46px -18px rgba(0,0,0,.72),0 0 0 1px rgba(102,185,156,.06)',
        liquidNormal: '#10a37f', liquidNormalDark: '#66b99c',
        liquidWarn: '#d4940a', liquidWarnDark: '#f0a347',
        liquidCrit: '#e24b4a', liquidCritDark: '#f08a8a',
        liquidInkOk: '#0b7a5e', liquidInkOkDark: '#66b99c',
        liquidInkWarn: '#8a6100', liquidInkWarnDark: '#f0a347',
        liquidInkCrit: '#b3261e', liquidInkCritDark: '#f08a8a',
        liquidOn: '#ffffff', liquidOnDark: '#0b2018',
        tankBg: 'rgba(16,163,127,.10)', tankBgDark: 'rgba(102,185,156,.11)',
        sliderC1: '#064e3b', sliderC2: '#0f766e', sliderC3: '#10a37f', sliderC4: '#9fd3c0', sliderC4Dark: '#9fd3c0',
      },
      {
        key: 'gemini', name: '紫色', tag: '紫色',
        accent: '#81509e', accentDark: '#b49acc',
        fill: 'linear-gradient(90deg,#3b2b4a 0%,#5b3f73 34%,#81509e 68%,#b49acc 100%)',
        fillLight: 'linear-gradient(90deg,#3b2b4a 0%,#5b3f73 38%,#81509e 74%,#81509e 100%)',
        energy: 'linear-gradient(90deg,#312440 0%,#4f3764 34%,#735091 72%,#b49acc 100%)',
        energyLight: 'linear-gradient(90deg,#312440 0%,#4f3764 38%,#735091 74%,#81509e 100%)',
        rail: 'linear-gradient(90deg,#5b3f73,#81509e 58%,#b49acc)',
        star: '#f0e9f5', starDark: '#dcd0e8',
        ink: '#6d4188', inkDark: '#b49acc',
        glow: 'rgba(129,80,158,.12)', glowDark: 'rgba(180,154,204,.13)',
        glowSoft: 'rgba(180,154,204,.09)', glowSoftDark: 'rgba(180,154,204,.08)',
        shadowPanel: '0 1px 2px rgba(46,30,58,.06),0 16px 38px -18px rgba(46,30,58,.32),0 0 0 1px rgba(129,80,158,.05)',
        shadowPanelDark: '0 2px 6px rgba(0,0,0,.3),0 22px 46px -18px rgba(0,0,0,.72),0 0 0 1px rgba(180,154,204,.07)',
        liquidNormal: '#81509e', liquidNormalDark: '#b49acc',
        liquidWarn: '#d4940a', liquidWarnDark: '#f0a347',
        liquidCrit: '#e24b4a', liquidCritDark: '#f08a8a',
        liquidInkOk: '#6d4188', liquidInkOkDark: '#b49acc',
        liquidInkWarn: '#8a6100', liquidInkWarnDark: '#f0a347',
        liquidInkCrit: '#b3261e', liquidInkCritDark: '#f08a8a',
        liquidOn: '#ffffff', liquidOnDark: '#1c1327',
        tankBg: 'rgba(129,80,158,.09)', tankBgDark: 'rgba(180,154,204,.11)',
        sliderC1: '#3b2b4a', sliderC2: '#5b3f73', sliderC3: '#81509e', sliderC4: '#b49acc', sliderC4Dark: '#c6aedb',
      },
      {
        key: 'claude', name: '暖陶', tag: '暖陶',
        accent: '#d97757', accentDark: '#e0a984',
        fill: 'linear-gradient(90deg,#7c2d12 0%,#b45309 34%,#d97757 68%,#ebc3a6 100%)',
        fillLight: 'linear-gradient(90deg,#7c2d12 0%,#b45309 38%,#c96442 74%,#d97757 100%)',
        energy: 'linear-gradient(90deg,#5c200c 0%,#9a3f0c 34%,#c9663f 72%,#ebc3a6 100%)',
        energyLight: 'linear-gradient(90deg,#5c200c 0%,#9a3f0c 38%,#c9663f 74%,#d97757 100%)',
        rail: 'linear-gradient(90deg,#b45309,#d97757 58%,#e0a984)',
        star: '#ffedd5', starDark: '#f1d9c9',
        ink: '#9c4a32', inkDark: '#e0a984',
        glow: 'rgba(217,119,87,.13)', glowDark: 'rgba(224,169,132,.13)',
        glowSoft: 'rgba(224,169,132,.10)', glowSoftDark: 'rgba(217,119,87,.09)',
        shadowPanel: '0 1px 2px rgba(60,40,20,.07),0 16px 38px -18px rgba(60,40,20,.32),0 0 0 1px rgba(217,119,87,.06)',
        shadowPanelDark: '0 2px 6px rgba(0,0,0,.3),0 22px 46px -18px rgba(0,0,0,.72),0 0 0 1px rgba(224,169,132,.07)',
        liquidNormal: '#d97757', liquidNormalDark: '#e0a984',
        liquidWarn: '#d4940a', liquidWarnDark: '#f0a347',
        liquidCrit: '#e24b4a', liquidCritDark: '#f08a8a',
        liquidInkOk: '#9c4a32', liquidInkOkDark: '#e0a984',
        liquidInkWarn: '#8a6100', liquidInkWarnDark: '#f0a347',
        liquidInkCrit: '#b3261e', liquidInkCritDark: '#f08a8a',
        liquidOn: '#ffffff', liquidOnDark: '#2a160c',
        tankBg: 'rgba(217,119,87,.10)', tankBgDark: 'rgba(224,169,132,.11)',
        sliderC1: '#7c2d12', sliderC2: '#b45309', sliderC3: '#d97757', sliderC4: '#ebc3a6', sliderC4Dark: '#ebc3a6',
      },
      {
        key: 'deepseek', name: '鲸蓝', tag: '鲸蓝',
        accent: '#4a6b9c', accentDark: '#8fa9cf',
        fill: 'linear-gradient(90deg,#233650 0%,#38547a 32%,#4a6b9c 66%,#8fa9cf 100%)',
        fillLight: 'linear-gradient(90deg,#233650 0%,#38547a 38%,#4a6b9c 74%,#4a6b9c 100%)',
        energy: 'linear-gradient(90deg,#1c2b40 0%,#2f4869 32%,#43618e 72%,#8fa9cf 100%)',
        energyLight: 'linear-gradient(90deg,#1c2b40 0%,#2f4869 38%,#43618e 74%,#4a6b9c 100%)',
        rail: 'linear-gradient(90deg,#38547a,#4a6b9c 58%,#a3badd)',
        star: '#e4ecf7', starDark: '#d1dff0',
        ink: '#3c5a87', inkDark: '#8fa9cf',
        glow: 'rgba(74,107,156,.14)', glowDark: 'rgba(143,169,207,.14)',
        glowSoft: 'rgba(163,186,221,.08)', glowSoftDark: 'rgba(143,169,207,.08)',
        shadowPanel: '0 1px 2px rgba(20,32,50,.07),0 18px 40px -20px rgba(20,32,50,.38),0 0 0 1px rgba(74,107,156,.05)',
        shadowPanelDark: '0 2px 6px rgba(2,6,23,.3),0 22px 46px -18px rgba(2,6,23,.72),0 0 0 1px rgba(143,169,207,.07)',
        liquidNormal: '#4a6b9c', liquidNormalDark: '#8fa9cf',
        liquidWarn: '#d97706', liquidWarnDark: '#f0a347',
        liquidCrit: '#dc2626', liquidCritDark: '#f08a8a',
        liquidInkOk: '#3c5a87', liquidInkOkDark: '#8fa9cf',
        liquidInkWarn: '#b45309', liquidInkWarnDark: '#f0a347',
        liquidInkCrit: '#c22f2f', liquidInkCritDark: '#f08a8a',
        liquidOn: '#ffffff', liquidOnDark: '#101a28',
        tankBg: 'rgba(74,107,156,.09)', tankBgDark: 'rgba(143,169,207,.11)',
        sliderC1: '#233650', sliderC2: '#38547a', sliderC3: '#4a6b9c', sliderC4: '#8fa9cf', sliderC4Dark: '#a3badd',
      },
      {
        key: 'kimi', name: '银灰', tag: '银灰',
        accent: '#71717a', accentDark: '#d4d4d8',
        fill: 'linear-gradient(90deg,#18181b 0%,#3f3f46 34%,#71717a 70%,#d4d4d8 100%)',
        fillLight: 'linear-gradient(90deg,#18181b 0%,#3f3f46 38%,#71717a 74%,#71717a 100%)',
        energy: 'linear-gradient(90deg,#0b0b0d 0%,#2b2b31 34%,#55555d 72%,#d4d4d8 100%)',
        energyLight: 'linear-gradient(90deg,#0b0b0d 0%,#2b2b31 38%,#55555d 74%,#71717a 100%)',
        rail: 'linear-gradient(90deg,#18181b,#71717a 58%,#d4d4d8)',
        star: '#f4f4f5', starDark: '#e4e4e7',
        ink: '#4b4b55', inkDark: '#d4d4d8',
        glow: 'rgba(161,161,170,.14)', glowDark: 'rgba(161,161,170,.12)',
        glowSoft: 'rgba(212,212,216,.10)', glowSoftDark: 'rgba(212,212,216,.06)',
        shadowPanel: '0 1px 2px rgba(18,18,18,.06),0 16px 38px -18px rgba(18,18,18,.30),0 0 0 1px rgba(113,113,122,.06)',
        shadowPanelDark: '0 2px 6px rgba(0,0,0,.3),0 22px 46px -18px rgba(0,0,0,.72),0 0 0 1px rgba(212,212,216,.06)',
        liquidNormal: '#71717a', liquidNormalDark: '#d4d4d8',
        liquidWarn: '#d4940a', liquidWarnDark: '#f0a347',
        liquidCrit: '#e24b4a', liquidCritDark: '#f08a8a',
        liquidInkOk: '#4b4b55', liquidInkOkDark: '#d4d4d8',
        liquidInkWarn: '#8a6100', liquidInkWarnDark: '#f0a347',
        liquidInkCrit: '#b3261e', liquidInkCritDark: '#f08a8a',
        liquidOn: '#ffffff', liquidOnDark: '#121212',
        tankBg: 'rgba(113,113,122,.10)', tankBgDark: 'rgba(212,212,216,.10)',
        sliderC1: '#18181b', sliderC2: '#3f3f46', sliderC3: '#71717a', sliderC4: '#d4d4d8', sliderC4Dark: '#e4e4e7',
      },
      {
        key: 'minimax', name: '绯橙', tag: '绯橙',
        accent: '#a85664', accentDark: '#d99aa4',
        fill: 'linear-gradient(90deg,#5c2f39 0%,#844450 34%,#a85664 68%,#d99aa4 100%)',
        fillLight: 'linear-gradient(90deg,#5c2f39 0%,#844450 38%,#a85664 74%,#a85664 100%)',
        energy: 'linear-gradient(90deg,#4d2630 0%,#723a45 34%,#9b4d5b 72%,#d99aa4 100%)',
        energyLight: 'linear-gradient(90deg,#4d2630 0%,#723a45 38%,#9b4d5b 74%,#a85664 100%)',
        rail: 'linear-gradient(90deg,#844450,#a85664 58%,#d99aa4)',
        star: '#f6e7ea', starDark: '#eccbd2',
        ink: '#8f4653', inkDark: '#d99aa4',
        glow: 'rgba(168,86,100,.12)', glowDark: 'rgba(217,154,164,.13)',
        glowSoft: 'rgba(217,154,164,.09)', glowSoftDark: 'rgba(217,154,164,.08)',
        shadowPanel: '0 1px 2px rgba(50,20,28,.06),0 16px 38px -18px rgba(50,20,28,.32),0 0 0 1px rgba(168,86,100,.05)',
        shadowPanelDark: '0 2px 6px rgba(0,0,0,.3),0 22px 46px -18px rgba(0,0,0,.72),0 0 0 1px rgba(217,154,164,.07)',
        liquidNormal: '#a85664', liquidNormalDark: '#d99aa4',
        liquidWarn: '#d4940a', liquidWarnDark: '#f0a347',
        liquidCrit: '#e24b4a', liquidCritDark: '#f08a8a',
        liquidInkOk: '#8f4653', liquidInkOkDark: '#d99aa4',
        liquidInkWarn: '#8a6100', liquidInkWarnDark: '#f0a347',
        liquidInkCrit: '#b3261e', liquidInkCritDark: '#f08a8a',
        liquidOn: '#ffffff', liquidOnDark: '#2b1117',
        tankBg: 'rgba(168,86,100,.09)', tankBgDark: 'rgba(217,154,164,.11)',
        sliderC1: '#5c2f39', sliderC2: '#844450', sliderC3: '#a85664', sliderC4: '#d99aa4', sliderC4Dark: '#e5aeb7',
      },
    ];
    // 预览复用正式滑条的 DOM、尺寸、分层与关键帧，并停在 68% 展示完整纹理。
    // 预览复用正式滑条的 DOM、尺寸、分层与关键帧，停在 68% 展示完整纹理。
    function usageSliderItemHtml(theme, active) {
      // 预览停在 68%，与正式滑条同一套 22 条星带与错位算法。
      var previewEnergy = 0.68;
      var previewSpeed = Math.max(0.35, Math.min(2, 2 * previewEnergy));
      var previewVisible = Math.round(previewEnergy * USAGE_SLIDER_STAR_COUNT);
      var stars = '';
      for (var i = 0; i < previewVisible; i++) {
        var pDur = (1.5 * 2 / previewSpeed) * (0.92 + 0.16 * usageStarHash(i, 29));
        var pPhase = USAGE_SLIDER_STARS[i].phase;
        var pDelay = -((pPhase + usageStarHash(i, 53) * 0.03) % 1) * pDur;
        stars += '<i class="wbs-session-usage-slider-star" style="top:' + USAGE_SLIDER_STARS[i].y +
          '%;animation-duration:' + pDur.toFixed(3) + 's;animation-delay:' + pDelay.toFixed(3) + 's">' +
          '<i class="wbs-session-usage-slider-star-dot" style="--wbs-star-a:' + USAGE_SLIDER_STARS[i].brightness + '"></i></i>';
      }
      var previewOffset = usageSliderOffset(.68);
      var previewFill = usageSliderFillWidth(.68);
      // 测试夹具只截取到主题表为止，这里的深色判断用 typeof 兜底。
      var previewThemeFill = theme.fill;
      if (typeof usageThemeDark === 'function' && !usageThemeDark() && theme.fillLight) {
        previewThemeFill = theme.fillLight;
      }
      var themeName = theme.name;
      if (typeof wbsTranslateString === 'function') {
        themeName = wbsTranslateString(themeName, typeof WBS_LANGUAGE === 'string' ? WBS_LANGUAGE : 'zh');
      }
      return '<button type="button" class="wbs-usage-slider-config-item is-' + theme.key + (active ? ' is-active' : '') +
        '" data-usage-slider-style-opt="' + theme.key + '" aria-pressed="' + (active ? 'true' : 'false') +
        '" style="--wbs-usage-accent:' + theme.accent + ';--wbs-ui-accent:' + theme.accent + '">' +
        '<span class="wbs-usage-slider-item-head"><span class="wbs-usage-slider-item-name">' + themeName +
        '</span><i class="wbs-usage-slider-item-check">' + usageIcon('check') + '</i></span>' +
        '<span class="wbs-usage-slider-item-slider wbs-session-usage-slider is-preview" data-usage-slider-style="' + theme.key + '" aria-hidden="true" style="--wbs-slider-color:' + theme.accent + ';--wbs-usage-accent:' + theme.accent + ';--wbs-slider-fill:' + previewThemeFill + ';--wbs-slider-star:' + theme.star + ';--wbs-preview-star:' + theme.star + ';--wbs-slider-energy:1">' +
        '<span class="wbs-session-usage-slider-track wbs-usage-slider-item-capsule">' +
        '<i class="wbs-session-usage-slider-fill wbs-usage-slider-item-fill" style="width:' + previewFill + '"></i>' +
        '<i class="wbs-session-usage-slider-energy wbs-usage-slider-item-sheen" style="width:' + previewFill + ';opacity:1"></i>' +
        '<span class="wbs-session-usage-slider-stars" style="width:' + previewFill + ';opacity:.9">' + stars + '</span>' +
        '<i class="wbs-session-usage-slider-knob wbs-usage-slider-item-knob" style="left:' + previewOffset + '"></i>' +
        '</span></span></button>';
    }
    function renderUsageSliderConfig() {
      var panel = conversationUsage.sliderConfig;
      if (!panel || panel.hidden) return;
      var kind = panel.getAttribute('data-kind') || 'context';
      var current = wbsUsagePref('sliderStyle');
      // 面板只负责挑样式：滑条本身的显示与隐藏归设置里的「显示内容」，
      // 这里不再放隐藏项，同一件事只留一个入口。
      // 内容没变就跳过重建，轮询不会把面板推倒重来。
      var sig = kind + '|' + current;
      if (panel.getAttribute('data-sig') === sig) return;
      panel.setAttribute('data-sig', sig);
      var html = '<div class="wbs-usage-slider-config-head"><span class="wbs-usage-slider-config-title">' + usageIcon('sparkles') + '主题样式</span>' +
        '<button type="button" class="wbs-usage-slider-config-close" data-usage-slider-config-close="1" aria-label="关闭">' + usageIcon('x') + '</button></div>' +
        '<div class="wbs-usage-slider-config-list">';
      for (var i = 0; i < USAGE_SLIDER_THEMES.length; i++) {
        html += usageSliderItemHtml(USAGE_SLIDER_THEMES[i], current === USAGE_SLIDER_THEMES[i].key);
      }
      html += '</div>';
      panel.innerHTML = html;
      positionUsageSliderConfig();
    }
    function syncUsageSliderConfig() {
      if (!conversationUsage.sliderConfig || conversationUsage.sliderConfig.hidden) return;
      renderUsageSliderConfig();
    }
    // 面板优先贴在小窗左侧，左边放不下就翻到右侧，纵向对齐小窗顶部。
    // 样式面板落点：只占小窗外面的空白，绝不压住小窗（尤其是整条标题栏）。
    // 面板挂在 body 上、层级比小窗高一级：一旦盖住标题栏，按下就被面板吃掉，
    // 小窗表现为「拖不动」，而点面板本身又不会收起面板，于是怎么按都没反应。
    // 所以这里宁可缩窄、翻到窗口下方，也不让两块矩形相交。
    function usageSliderConfigRect(popRect, viewport, desiredWidth, panelHeight) {
      var margin = 8;
      var gap = 12;
      // 面板窄到这个程度就没法看预览了，再窄就改换到窗口下方/上方。
      var minWidth = 180;
      // 下方/上方至少留这么多才值得整块搬过去（再少就只能贴边了）。
      var minDrop = 120;
      var vw = Math.max(320, usageNumber(viewport && viewport.width));
      var vh = Math.max(320, usageNumber(viewport && viewport.height));
      var height = Math.max(minDrop, Math.min(usageNumber(panelHeight) || 320, vh - margin * 2));
      var wantWidth = Math.max(minWidth, Math.min(usageNumber(desiredWidth) || 240, vw - margin * 2));
      var place = function (left, top, width, capHeight) {
        var w = Math.max(minWidth, Math.min(Math.round(width), vw - margin * 2));
        var h = Math.max(minDrop, Math.min(usageNumber(capHeight) || height, vh - margin * 2));
        return {
          left: Math.max(margin, Math.min(Math.round(left), vw - w - margin)),
          top: Math.max(margin, Math.min(Math.round(top), Math.max(margin, vh - h - margin))),
          width: w,
          maxHeight: h,
        };
      };
      var leftSpace = Math.round(popRect.left - gap - margin);
      var rightSpace = Math.round(vw - margin - gap - popRect.right);
      // 1) 左右外侧的真空空白：放不下就把面板缩到空白宽度，也不越到窗口上。
      if (leftSpace >= minWidth) {
        var leftWidth = Math.min(wantWidth, leftSpace);
        return place(popRect.left - gap - leftWidth, popRect.top, leftWidth, height);
      }
      if (rightSpace >= minWidth) {
        var rightWidth = Math.min(wantWidth, rightSpace);
        return place(popRect.right + gap, popRect.top, rightWidth, height);
      }
      // 2) 两侧都太窄（窗口几乎占满宽度）：整块搬到窗口下方，其次上方，
      //    放不下就按剩余空间收高度——宁可列表内滚动，也不压住标题栏。
      var belowTop = Math.round(popRect.bottom + gap);
      var belowSpace = Math.round(vh - margin - belowTop);
      var aboveSpace = Math.round(popRect.top - gap - margin);
      if (belowSpace >= minDrop) return place(popRect.left, belowTop, wantWidth, Math.min(height, belowSpace));
      if (aboveSpace >= minDrop) {
        var aboveHeight = Math.min(height, aboveSpace);
        return place(popRect.left, popRect.top - gap - aboveHeight, wantWidth, aboveHeight);
      }
      // 3) 上下左右都塞不下（窗口几乎占满屏幕）：贴边，只占最窄的一条，
      //    并把高度收到窗口以外的剩余空间，尽量别盖标题栏。
      if (rightSpace >= leftSpace) {
        return place(popRect.right + gap, popRect.top + 44, Math.max(minWidth, rightSpace), height);
      }
      return place(popRect.left - gap - Math.max(minWidth, leftSpace), popRect.top + 44, Math.max(minWidth, leftSpace), height);
    }
    function positionUsageSliderConfig() {
      var panel = conversationUsage.sliderConfig;
      var popover = conversationUsage.popover;
      if (!panel || panel.hidden || !popover) return;
      var computed = window.getComputedStyle(popover);
      var vars = ['--wbs-usage-surface', '--wbs-usage-surface-raised', '--wbs-usage-border',
        '--wbs-usage-border-subtle', '--wbs-usage-text', '--wbs-usage-text-secondary',
        '--wbs-usage-text-tertiary', '--wbs-usage-shadow-panel',
        '--wbs-usage-accent', '--wbs-usage-accent-soft'];
      for (var v = 0; v < vars.length; v++) {
        var value = computed.getPropertyValue(vars[v]);
        if (value) panel.style.setProperty(vars[v], value);
      }
      var rect = popover.getBoundingClientRect();
      var width = Math.max(240, Math.min(popover.clientWidth - 32, window.innerWidth - 24));
      panel.style.width = width + 'px';
      // 高度按视口收，列表内部滚动，不把面板顶出屏幕。
      var maxHeight = Math.max(220, Math.min(Math.round(window.innerHeight * 0.72), 560));
      panel.style.maxHeight = maxHeight + 'px';
      panel.style.overflow = 'hidden';
      var height = Math.min(panel.offsetHeight || 320, maxHeight);
      var box = usageSliderConfigRect(rect, { width: window.innerWidth, height: window.innerHeight }, width, height);
      panel.style.width = box.width + 'px';
      panel.style.maxHeight = box.maxHeight + 'px';
      panel.style.left = box.left + 'px';
      panel.style.top = box.top + 'px';
    }
    // ──「主题样式」面板的生命周期：挑的时候常驻，停下来才收 ──
    // 交互约定：
    //  1. 点滑条（主题样式入口）打开面板；面板开着时点任何样式都只换样式，绝不收起；
    //  2. 面板内每次操作都把「最后活跃时间」往后推，连续来回比样式不会被当成已结束；
    //  3. 安静满 STYLE_PANEL_IDLE_MS 才收；指针离开面板则按 STYLE_PANEL_LEAVE_MS 提前收；
    //  4. 收的时候按小窗当前状态决定收到哪一步：未钉住且指针不在小窗上就整窗一起收，
    //     钉住或指针还在小窗上就只收面板并退出设置模式，让窗口回到普通视图。
    var STYLE_PANEL_IDLE_MS = 2800;
    var STYLE_PANEL_LEAVE_MS = 1200;
    // 纯判定：多久算「停止操作」、停下来收哪一层。抽出来既方便用例覆盖，
    // 也避免这套规则散落在 pointerdown / pointerleave / 定时器三处各写一遍。
    // 两种「停下来」等价：面板内安静满 idleMs，或指针离开面板满 leaveMs ——
    // 后者让「挑完就把手挪走」立刻进入收尾，不用再干等一轮完整闲置。
    function stylePanelSettleDecision(snapshot) {
      var s = snapshot || {};
      var idleMs = usageNumber(s.idleMs) || STYLE_PANEL_IDLE_MS;
      var leaveMs = usageNumber(s.leaveMs) || STYLE_PANEL_LEAVE_MS;
      // 指针停在面板上、焦点还在面板里：用户只是没动，不算「选完了」。
      if (s.hovered || s.focused) return 'wait';
      var sinceTouch = usageNumber(s.sinceTouch);
      var sinceLeave = s.sinceLeave == null ? -1 : usageNumber(s.sinceLeave);
      var settled = sinceTouch >= idleMs || (sinceLeave >= 0 && sinceLeave >= leaveMs);
      // 还在宽限期内：切换样式会重绘面板，hover 会闪断，这段时间一律不动。
      if (!settled) return 'wait';
      // 指针回小窗、或小窗被钉住：小窗留着，只收面板。
      if (s.popoverHovered || s.pinned) return 'hide-panel';
      // 未钉住、指针也不在小窗上：面板和小窗一起收，和闲置收起同一套语义。
      return 'hide-panel-and-window';
    }
    function clearStylePanelIdle() {
      if (conversationUsage.stylePanelTimer) {
        clearTimeout(conversationUsage.stylePanelTimer);
        conversationUsage.stylePanelTimer = null;
      }
    }
    // 所有「收起样式面板」的地方都走这一个出口，计时器不会残留到下一次打开。
    function hideUsageSliderConfig() {
      clearStylePanelIdle();
      conversationUsage.stylePanelLeftAt = 0;
      conversationUsage.stylePanelHovered = false;
      var panel = conversationUsage.sliderConfig;
      if (panel && !panel.hidden) panel.hidden = true;
    }
    function settleUsageSliderConfig() {
      var panel = conversationUsage.sliderConfig;
      if (!panel || panel.hidden) return;
      var popover = conversationUsage.popover;
      var sinceTouch = Date.now() - (conversationUsage.stylePanelTouchedAt || 0);
      var leftAt = conversationUsage.stylePanelLeftAt || 0;
      var decision = stylePanelSettleDecision({
        sinceTouch: sinceTouch,
        sinceLeave: leftAt ? Date.now() - leftAt : null,
        idleMs: STYLE_PANEL_IDLE_MS,
        leaveMs: STYLE_PANEL_LEAVE_MS,
        // 用自己维护的「指针在面板上」标记，不用 :hover：换样式会整块重写
        // 面板 innerHTML，指针下的节点被换掉后 :hover 会一直是 false，
        // 于是「挑样式挑到一半松手不动」也会被判成已离开。
        hovered: !!conversationUsage.stylePanelHovered,
        focused: panel.contains(document.activeElement),
        popoverHovered: !!(popover && popover.matches(':hover')),
        pinned: !!conversationUsage.pinned,
      });
      if (decision === 'wait') {
        // hover / 焦点还在：隔一会儿再看，不做「按一下就消失」的动画。
        var untilIdle = Math.max(400, STYLE_PANEL_IDLE_MS - sinceTouch);
        var untilLeave = leftAt ? Math.max(200, STYLE_PANEL_LEAVE_MS - (Date.now() - leftAt)) : Infinity;
        scheduleStylePanelIdle(Math.min(untilIdle, untilLeave));
        return;
      }
      // 设置模式里还在小窗上操作：拖模块排序、拖瓦片、拖小窗期间指针本来
      // 就不在面板上，不能按「已离开面板」把面板收走。等操作结束、指针也
      // 真正离开小窗之后，再按原规则收尾。
      if (conversationUsage.configuring &&
          (conversationUsage.interacting ||
            (popover && typeof popover.matches === 'function' && popover.matches(':hover')))) {
        scheduleStylePanelIdle(STYLE_PANEL_IDLE_MS);
        return;
      }
      hideUsageSliderConfig();
      if (decision === 'hide-panel-and-window') {
        // 收窗但保留钉住选择：这是程序化收起，不是用户点关闭。
        setUsageDetailOpen(false, { preservePinned: true });
        return;
      }
      // 只收面板：顺手退出设置模式，小窗回到普通视图（钉住状态不变）。
      if (conversationUsage.setConfigMode) conversationUsage.setConfigMode(false);
    }
    function scheduleStylePanelIdle(delay) {
      clearStylePanelIdle();
      var panel = conversationUsage.sliderConfig;
      if (!panel || panel.hidden) return;
      conversationUsage.stylePanelTimer = setTimeout(function () {
        conversationUsage.stylePanelTimer = null;
        settleUsageSliderConfig();
      }, Math.max(120, usageNumber(delay) || STYLE_PANEL_IDLE_MS));
    }
    function touchStylePanel() {
      conversationUsage.stylePanelTouchedAt = Date.now();
      scheduleStylePanelIdle(STYLE_PANEL_IDLE_MS);
    }
    // 设置按钮是「主题样式」的正式入口，打开时得挑一条滑条当默认作用对象：
    // 优先当前看得见的那条；两条都被隐藏时退回上下文（在设置里把滑条放回来，
    // 或在这里选一套样式，都会让它重新回到小窗）。
    function usageSliderConfigDefaultKind() {
      // 面板只管挑样式，隐藏归设置里的「显示内容」：默认作用对象优先挑还看得见
      // 的那条，两条都隐藏时退回上下文，不再去猜「用户想不想取消隐藏」。
      if (wbsUsagePlacement('contextSlider') !== 'off') return 'context';
      if (wbsUsagePlacement('thinkingSlider') !== 'off') return 'thinking';
      return 'context';
    }
    function openUsageSliderConfig(kind) {
      var panel = conversationUsage.sliderConfig;
      if (!panel) return;
      var nextKind = kind || usageSliderConfigDefaultKind();
      panel.setAttribute('data-kind', nextKind);
      panel.hidden = false;
      panel.removeAttribute('data-sig');
      renderUsageSliderConfig();
      positionUsageSliderConfig();
      // 打开即开始计时：用户一直不动也不会永远挂在页面上。上一次留下的
      // 「已离开」时刻必须清掉，否则新面板会被旧倒计时判成早已结束。
      conversationUsage.stylePanelLeftAt = 0;
      conversationUsage.stylePanelHovered = false;
      touchStylePanel();
    }
    // 设置浮层与两个 body 级菜单都属于小窗交互面，点它们不能触发「外部点击退出」。
    function usageSettingsContains(target) {
      if (!target) return false;
      var nodes = [conversationUsage.popover, conversationUsage.sliderConfig,
        conversationUsage.modelMenu, conversationUsage.launcher, conversationUsage.launcherUnit];
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i] && typeof nodes[i].contains === 'function' && nodes[i].contains(target)) return true;
      }
      // 侧边栏里的「daddy小窗」卡片同样算操作面：在「显示内容」里点一项，
      // 不能把它当成点空白处而把窗口关掉。
      return !!(target.closest && target.closest('.wbs-session-usage-popover,.wbs-usage-slider-config,.wbs-usage-model-menu,.wbs-usage-unit,.wbs-usage-launcher,.wbs-usage-card'));
    }
    // 设置模式：模块抓手拖动整组、瓦片拖动换位或点击置灰、点滑条换胶囊样式。
    function wireUsageConfigMode(popover, configButton, configBar, sliderConfig, controls) {
      if (!configButton || !configBar || !sliderConfig || !controls) {
        try {
          console.error('[wbs-usage] wire config missing', {
            configButton: !!configButton, configBar: !!configBar,
            sliderConfig: !!sliderConfig, controls: !!controls,
          });
        } catch (_) {}
        return;
      }
      var setMode = function (on) {
        on = !!on;
        if (conversationUsage.configuring === on) return;
        conversationUsage.configuring = on;
        popover.classList.toggle('is-configuring', on);
        configBar.hidden = !on;
        configButton.setAttribute('aria-pressed', on ? 'true' : 'false');
        configButton.title = on ? '退出设置' : '设置';
        configButton.setAttribute('aria-label', configButton.title);
        // 退出设置只改变编辑状态，不关闭小窗，也不改变钉住状态。
        // 样式面板一并收起（计时器也在这里清掉，避免下次打开立刻被旧计时收走）。
        if (!on) hideUsageSliderConfig();
        // 进入设置时把 body 上的悬浮层一并收起：模型选择、占用网格和模型额度浮层
        // 在设置模式下都不再出现，免得盖住样式面板或拖模块的遮罩。
        if (on) {
          closeUsageModelMenu();
          hideUsageContextGrid();
          // 指针清掉，防止后续 mousemove/重绘把额度浮层重新点亮。
          conversationUsage.quotaPointer = null;
          hideUsageQuotaTip();
        }
        applyUsageLayout();
        // 退出设置时如果内容已被全部关掉，小窗就地收起，不留在空态上。
        if (!on) closeUsageIfEmpty();
        // 进入设置时，「进行中」这条要作为可置灰的开关露出来；退出时按真实状态收起。
        updateUsageLiveText();
        // 点设置按钮就是要改样式：直接把「主题样式」面板摆出来，不用再猜
        // 「得先点一下滑条」。位置放在布局重排之后，贴着小窗而不是盖住标题栏；
        // 之后由闲置计时负责收尾，用户不动它也不会永远挂着。
        if (on) openUsageSliderConfig(usageSliderConfigDefaultKind());
      };
      conversationUsage.setConfigMode = setMode;
      // 视口变化时重新贴边，面板不会跑到屏幕外。
      listen(window, 'resize', function () {
        if (!sliderConfig.hidden) positionUsageSliderConfig();
      });
      listen(configButton, 'click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        setMode(!conversationUsage.configuring);
      });
      // 外部点击只退出设置，保留小窗与钉住状态；点击本身继续交给宿主。
      listen(document, 'pointerdown', function (event) {
        if (!conversationUsage.configuring || usageSettingsContains(event.target)) return;
        setMode(false);
      }, true);
      // Esc 优先退出设置；没有处于设置模式时才让浮层按原有逻辑关闭。
      listen(document, 'keydown', function (event) {
        if (event.key !== 'Escape' || !conversationUsage.configuring) return;
        event.preventDefault();
        event.stopPropagation();
        setMode(false);
      }, true);
      // 点滑条区弹出该滑条的样式面板；两条滑条共用同一个「主题样式」面板。
      listen(controls, 'click', function (event) {
        if (!conversationUsage.configuring) return;
        if (event.target.closest('.wbs-session-usage-think')) openUsageSliderConfig('thinking');
        else if (event.target.closest('.wbs-session-usage-ctx')) openUsageSliderConfig('context');
      });
      // 面板内的任何操作都算「还在挑」：重绘会把指针下的节点换掉，靠 hover 判死活
      // 会把连续切换误判成「已停止操作」，所以一律改推活跃时间。pointermove 很密，
      // 200ms 内只记一次，够用又不会让定时器反复重建。
      var stylePanelMarkAt = 0;
      var markStylePanelActive = function () {
        var now = Date.now();
        // 面板内还有操作，说明指针就在面板上：清掉「已离开」的时间点。
        conversationUsage.stylePanelLeftAt = 0;
        conversationUsage.stylePanelHovered = true;
        if (now - stylePanelMarkAt < 200 && conversationUsage.stylePanelTimer) return;
        stylePanelMarkAt = now;
        touchStylePanel();
      };
      ['pointerdown', 'pointermove', 'click', 'wheel', 'keydown'].forEach(function (type) {
        listen(sliderConfig, type, markStylePanelActive, { passive: true });
      });
      // 指针离开面板就进入「收尾倒计时」：给一小段宽限，从面板挪到小窗不算结束。
      listen(sliderConfig, 'pointerleave', function () {
        conversationUsage.stylePanelHovered = false;
        conversationUsage.stylePanelLeftAt = Date.now();
        scheduleStylePanelIdle(STYLE_PANEL_LEAVE_MS);
      });
      listen(sliderConfig, 'pointerenter', function () {
        conversationUsage.stylePanelLeftAt = 0;
        markStylePanelActive();
      });
      listen(sliderConfig, 'focusout', function () { scheduleStylePanelIdle(STYLE_PANEL_LEAVE_MS); });
      // 点小窗里的其它位置或页面空白处，样式面板直接收起（不影响页面本身的点击）。
      listen(document, 'pointerdown', function (event) {
        if (sliderConfig.hidden) return;
        if (sliderConfig.contains(event.target)) return;
        // 设置模式下，小窗里的任何操作都算「还在挑」：拖模块排序、拖瓦片、
        // 拖小窗、点滑条切作用对象，都不能在按下的这一拍把面板收掉。
        // 「拖动导致主题样式消失」的直接原因就是这里只豁免了滑条区。
        if (conversationUsage.configuring && usageSettingsContains(event.target)) return;
        hideUsageSliderConfig();
      }, true);
      listen(document, 'keydown', function (event) {
        if (event.key === 'Escape' && !conversationUsage.configuring && !sliderConfig.hidden) hideUsageSliderConfig();
      });
      listen(sliderConfig, 'click', function (event) {
        if (event.target.closest('[data-usage-slider-config-close]')) {
          // 关闭按钮与闲置收起同一语义：面板只在设置模式下才会打开，手动关闭就得连
          // 设置模式一起退出，否则小窗停在「拖动排序」里、滑条仍被锁住，看起来像没关掉。
          if (conversationUsage.configuring && conversationUsage.setConfigMode) {
            conversationUsage.setConfigMode(false);
          } else {
            hideUsageSliderConfig();
          }
          return;
        }
        var kind = sliderConfig.getAttribute('data-kind') === 'thinking' ? 'thinkingSlider' : 'contextSlider';
        var styleButton = event.target.closest('[data-usage-slider-style-opt]');
        if (styleButton) {
          // 换样式只换样式：面板保持打开，把倒计时推后，用户能接着比下一套。
          stylePanelMarkAt = Date.now();
          touchStylePanel();
          setWbsUsagePref('sliderStyle', styleButton.getAttribute('data-usage-slider-style-opt'));
          // 选样式同时也是「取消隐藏」：这条滑条必须回到小窗，并且立刻套上
          // 刚选的那套样式，不能留在隐藏态或旧样式上。
          setWbsUsagePlacement(kind, 'pop');
          applyUsageSliderStyle();
          applyUsageLayout();
          syncUsageSliderConfig();
          return;
        }
      });
      var stats = popover.querySelector('.wbs-session-usage-stats');
      // 拖动幽灵是 body 下的独立节点，继承不到浮层根节点的主题变量；
      // 不补这一份，拖动预览里的胶囊会退回无色默认样式，看起来像
      // 「一拖主题样式就丢了」。只在拖动开始时读一次计算值。
      var USAGE_DRAG_THEME_VARS = ['--wbs-slider-color', '--wbs-slider-fill', '--wbs-slider-energy-bg',
        '--wbs-slider-star', '--wbs-usage-accent', '--wbs-usage-accent-soft',
        '--wbs-usage-theme-rail', '--wbs-usage-theme-glow', '--wbs-usage-theme-glow-soft',
        '--wbs-usage-theme-tint', '--wbs-usage-theme-tint-soft'];
      function applyUsageDragTheme(node) {
        if (!node || !node.style || !popover) return;
        var computed = window.getComputedStyle(popover);
        for (var i = 0; i < USAGE_DRAG_THEME_VARS.length; i++) {
          var value = computed.getPropertyValue(USAGE_DRAG_THEME_VARS[i]);
          if (value) node.style.setProperty(USAGE_DRAG_THEME_VARS[i], value);
        }
      }
      // 拖拽统一用 fixed 幽灵节点跟手，真实布局只在松手时重排，避免抽搐。
      function usageDragGhost(node, event) {
        var rect = node.getBoundingClientRect();
        var ghost = node.cloneNode(true);
        ghost.classList.add('wbs-usage-drag-ghost');
        ghost.style.left = rect.left + 'px';
        ghost.style.top = rect.top + 'px';
        ghost.style.width = rect.width + 'px';
        ghost.style.height = rect.height + 'px';
        var computed = window.getComputedStyle(node);
        if (computed.backgroundColor && computed.backgroundColor !== 'rgba(0, 0, 0, 0)') ghost.style.background = computed.backgroundColor;
        ghost.style.color = computed.color;
        applyUsageDragTheme(ghost);
        document.body.appendChild(ghost);
        return {
          offsetX: event.clientX - rect.left,
          offsetY: event.clientY - rect.top,
          move: function (ev) {
            ghost.style.left = (ev.clientX - this.offsetX) + 'px';
            ghost.style.top = (ev.clientY - this.offsetY) + 'px';
          },
          remove: function () {
            if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
          },
        };
      }
      // 指标瓦片已移到消息末尾，小窗里不存在 stats 时跳过整套瓦片拖拽。
      if (stats) listen(stats, 'pointerdown', function (event) {
        if (!conversationUsage.configuring) return;
        var tile = event.target.closest('.wbs-usage-tile');
        if (!tile) return;
        var startX = event.clientX;
        var startY = event.clientY;
        var dragging = false;
        var cancelled = false;
        var drag = null;
        var targetKey = null;
        var beforeTarget = false;
        var clearTargets = function () {
          Array.prototype.forEach.call(stats.querySelectorAll('.is-drop-target'), function (node) {
            node.classList.remove('is-drop-target');
          });
        };
        var move = function (ev) {
          if (!dragging) {
            if (Math.abs(ev.clientX - startX) < 6 && Math.abs(ev.clientY - startY) < 6) return;
            dragging = true;
            // 拖动期间冻结布局重排：轮询刷新不能把正在拖的瓦片重新挂一遍。
            conversationUsage.interacting = true;
            tile.classList.add('is-drag-source');
            drag = usageDragGhost(tile, ev);
          }
          drag.move(ev);
          clearTargets();
          targetKey = null;
          var nodes = stats.querySelectorAll('[data-usage-tile]');
          for (var i = 0; i < nodes.length; i++) {
            if (nodes[i] === tile) continue;
            var rect = nodes[i].getBoundingClientRect();
            if (rect.width <= 0) continue;
            if (ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
              nodes[i].classList.add('is-drop-target');
              targetKey = nodes[i].getAttribute('data-usage-tile');
              beforeTarget = ev.clientY < rect.top + rect.height / 2;
              break;
            }
          }
        };
        var up = function () {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          document.removeEventListener('pointercancel', cancel);
          conversationUsage.interacting = false;
          if (drag) drag.remove();
          tile.classList.remove('is-drag-source');
          clearTargets();
          if (!dragging) {
            if (cancelled) { applyUsageLayout(); return; }
            var key = tile.getAttribute('data-usage-tile');
            setWbsUsagePlacement(key, wbsUsagePlacement(key) === 'off' ? 'pop' : 'off');
            applyUsageLayout();
            return;
          }
          var order = [];
          Array.prototype.forEach.call(stats.querySelectorAll('[data-usage-tile]'), function (node) {
            order.push(node.getAttribute('data-usage-tile'));
          });
          if (targetKey) {
            var fromKey = tile.getAttribute('data-usage-tile');
            var at = order.indexOf(fromKey);
            order.splice(at, 1);
            var targetAt = order.indexOf(targetKey);
            order.splice(beforeTarget ? targetAt : targetAt + 1, 0, fromKey);
          }
          writeUsageOrder(USAGE_TILE_ORDER_KEY, order);
          applyUsageLayout();
        };
        var cancel = function () { cancelled = true; up(); };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
        document.addEventListener('pointercancel', cancel);
        if (event.cancelable) event.preventDefault();
      });
      // 模块整组拖动换位，瓦片列表作为整体一起移动：抓手已去掉，
      // 设置模式下按下模块任意位置即可开始拖拽。
      listen(popover, 'pointerdown', function (event) {
        if (!conversationUsage.configuring) return;
        // 真正可点的控件不抢拖拽：保留按钮/输入框原本的点击行为，其余区域都算抓手。
        if (event.target.closest && event.target.closest('button,input,select,textarea,[role="button"]')) return;
        var module = event.target.closest('[data-usage-module]');
        if (!module) return;
        var name = module.getAttribute('data-usage-module');
        var group = usageModuleNodes(name);
        if (!group.length) return;
        var startY = event.clientY;
        var dragging = false;
        var cancelled = false;
        var wrapper = null;
        var offsetY = 0;
        var offsetX = 14;
        var targetName = null;
        var clearTargets = function () {
          Array.prototype.forEach.call(popover.querySelectorAll('[data-usage-module].is-drop-target'), function (node) {
            node.classList.remove('is-drop-target');
          });
        };
        var move = function (ev) {
          if (!dragging) {
            if (Math.abs(ev.clientY - startY) < 6) return;
            dragging = true;
            // 拖动期间冻结布局重排与面板收尾：轮询刷新不能把模块重新挂一遍，
            // 样式面板也不能因为指针不在面板上就把用户刚挑的样式收走。
            conversationUsage.interacting = true;
            group.forEach(function (node) { node.classList.add('is-drag-source'); });
            var firstRect = group[0].getBoundingClientRect();
            var lastRect = group[group.length - 1].getBoundingClientRect();
            wrapper = document.createElement('div');
            for (var c = 0; c < group.length; c++) wrapper.appendChild(group[c].cloneNode(true));
            wrapper.className = 'wbs-usage-drag-ghost wbs-usage-module-ghost';
            wrapper.style.left = firstRect.left + 'px';
            wrapper.style.top = firstRect.top + 'px';
            wrapper.style.width = firstRect.width + 'px';
            wrapper.style.height = (lastRect.bottom - firstRect.top) + 'px';
            applyUsageDragTheme(wrapper);
            document.body.appendChild(wrapper);
            offsetY = ev.clientY - firstRect.top;
          }
          wrapper.style.left = (ev.clientX - offsetX) + 'px';
          wrapper.style.top = (ev.clientY - offsetY) + 'px';
          clearTargets();
          targetName = null;
          var groups = currentUsageModuleOrder();
          for (var g = 0; g < groups.length; g++) {
            if (groups[g] === name) continue;
            var probe = usageModuleNodes(groups[g]);
            if (!probe.length) continue;
            var rect = probe[0].getBoundingClientRect();
            if (rect.height <= 0) continue;
            if (ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
              probe[0].classList.add('is-drop-target');
              targetName = groups[g];
              break;
            }
          }
        };
        var up = function () {
          document.removeEventListener('pointermove', move);
          document.removeEventListener('pointerup', up);
          document.removeEventListener('pointercancel', cancel);
          conversationUsage.interacting = false;
          group.forEach(function (node) { node.classList.remove('is-drag-source'); });
          clearTargets();
          if (wrapper && wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
          if (!cancelled && dragging && targetName) {
            var order = currentUsageModuleOrder();
            var from = order.indexOf(name);
            var to = order.indexOf(targetName);
            if (from >= 0 && to >= 0) {
              order.splice(from, 1);
              order.splice(to, 0, name);
              writeUsageOrder(USAGE_MODULE_ORDER_KEY, order);
            }
          }
          applyUsageLayout();
        };
        var cancel = function () { cancelled = true; up(); };
        document.addEventListener('pointermove', move);
        document.addEventListener('pointerup', up);
        document.addEventListener('pointercancel', cancel);
        if (event.cancelable) event.preventDefault();
      });
    }
    // 「进行中」只落在输入框那一整块上：图标染上状态色 + 外层呼吸环。
    // 悬浮提示固定为「daddy小窗」，不再带「进行中 12s」的秒表——那个数字
    // 每秒变一次，鼠标停在图标上会一直闪；本轮耗时在小窗里已经有一份。
    function usageLiveHidden(live) {
      return !live;
    }
    function updateUsageLiveText() {
      var live = conversationUsage.state && conversationUsage.state.live;
      var hidden = usageLiveHidden(live);
      var unit = conversationUsage.launcherUnit;
      if (unit) {
        unit.classList.toggle('is-live', !hidden);
        unit.setAttribute('aria-label', wbsTranslateString('daddy小窗', WBS_LANGUAGE));
      }
      var launcher = conversationUsage.launcher;
      if (launcher) {
        launcher.classList.toggle('is-live', !hidden);
        launcher.setAttribute('aria-label', wbsTranslateString('daddy小窗', WBS_LANGUAGE));
      }
    }
    function startUsageTicker() {
      if (conversationUsage.tickTimer || !alive) return;
      var metrics = conversationUsage.metrics;
      var popoverOpen = !!(conversationUsage.popover && !conversationUsage.popover.hidden);
      // 只有生成中或浮层展开时才轮询；空闲时官方读数不会变，没必要每秒走一遍 fiber。
      if (!(metrics && metrics.live) && !popoverOpen) return;
      conversationUsage.tickTimer = setInterval(function () {
        if (!alive) { stopUsageTicker(); return; }
        // 后台页不跑秒表；低负载下实际刷新降到 2 秒一次（心跳仍是 1 秒，
        // 拨开关后下一次 tick 立即按新节奏执行，不用重建定时器）。
        if (document.visibilityState === 'hidden') return;
        var tickNow = Date.now();
        if (wbsLiteModeActive() && tickNow - (conversationUsage.tickAt || 0) < 2000) return;
        conversationUsage.tickAt = tickNow;
        var current = conversationUsage.metrics;
        var open = !!(conversationUsage.popover && !conversationUsage.popover.hidden);
        // 每秒都走一次签名比对：生成中签名里有「第几秒」，所以必刷新；
        // 空闲时签名不变，这里等于一次空转，不会全量重建 DOM。
        maybeRenderUsage(conversationUsage.messages);
        // 生成结束且浮层已关时再多刷一拍就停表。
        if (!(current && current.live) && !open) stopUsageTicker();
      }, 1000);
    }
    function stopUsageTicker() {
      if (conversationUsage.tickTimer) {
        clearInterval(conversationUsage.tickTimer);
        conversationUsage.tickTimer = null;
      }
    }
    // 明细常驻 body，悬停图标与浮层任意一侧都算在悬浮区内；
    // 点击图标固定，固定后移出不收起、点外部也不收起，只能靠图钉、图标或 Esc 解除。
    function setUsageDetailOpen(open, options) {
      var detail = conversationUsage.popover;
      if (!detail) return;
      var launcher = conversationUsage.launcher;
      if (open) {
        if (!conversationUsageEnabled || !launcher || launcher.hidden) return;
        if (conversationUsage.closeTimer) {
          clearTimeout(conversationUsage.closeTimer);
          conversationUsage.closeTimer = null;
        }
        detail.classList.remove('is-closing');
        // 重新打开时恢复入场动画：拖动/调宽留下的 no-pop-anim 只在本次显示内有效。
        if (detail.hidden) detail.classList.remove('no-pop-anim');
        detail.removeAttribute('aria-hidden');
        detail.hidden = false;
        launcher.setAttribute('aria-expanded', 'true');
        if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.setAttribute('aria-expanded', 'true');
        // 持久化的钉住状态在每次打开时恢复。
        applyUsagePinState(conversationUsage.pinned);
        applyUsageContextCollapsedState();
        // 打开就现读，不等下一拍心跳：进新会话后官方读数可能刚挂上，
        // 两秒缓存里还是上一会话的旧快照（甚至空态），先画一遍就会停在那里，
        // 非要点一下模型才更新。这里统一作废缓存、重取消息、整窗重画一次。
        conversationUsage.officialCacheAt = 0;
        conversationUsage.metricsDirty = true;
        // 打开小窗立刻取一次模型额度：花积分后不能等 30 秒节流才切到积分额度。
        try { usageModelQuotaRefresh(true); } catch (_) {}
        refreshUsageMessagesFromStore();
        positionUsagePopover();
        renderConversationUsage(conversationUsage.state);
        startUsageTicker();
        return;
      }
      if (detail.hidden || detail.classList.contains('is-closing')) return;
      // 收起过程中 setConfigMode(false) 会回到 closeUsageIfEmpty，标记一下避免重入。
      conversationUsage.closingDetail = true;
      // 收起时一并退出设置模式，下次打开是普通视图。
      if (conversationUsage.setConfigMode) conversationUsage.setConfigMode(false);
      // 收起后重置上下文占用折叠：再次打开回到展开态。
      conversationUsage.contextCollapsed = false;
      applyUsageContextCollapsedState();
      // 小窗收起时，挂在 body 上的模型菜单与样式面板一并消失。
      closeUsageModelMenu();
      hideUsageQuotaTip();
      hideUsageSliderConfig();
      var restoreFocus = detail.contains(document.activeElement);
      // 显式关闭才取消钉住并落盘；宿主短暂重建导致程序化收起时保留用户选择。
      if (!options || !options.preservePinned) {
        conversationUsage.pinned = false;
        try { localStorage.setItem('wbs-usage-pinned', '0'); } catch (_) {}
        applyUsagePinState(false);
      }
      if (launcher) launcher.setAttribute('aria-expanded', 'false');
      if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.setAttribute('aria-expanded', 'false');
      detail.setAttribute('aria-hidden', 'true');
      // 收起前清掉禁动画类，退场动画照常播放。
      detail.classList.remove('no-pop-anim');
      var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduceMotion) {
        detail.hidden = true;
      } else {
        detail.classList.add('is-closing');
        conversationUsage.closeTimer = setTimeout(function () {
          conversationUsage.closeTimer = null;
          detail.classList.remove('is-closing');
          detail.hidden = true;
        }, 140);
      }
      if (restoreFocus && launcher) {
        conversationUsage.restoringUsageFocus = true;
        launcher.focus();
        conversationUsage.restoringUsageFocus = false;
      }
      conversationUsage.closingDetail = false;
      // 不在这里停表：还在生成时浮层里的计时必须继续走，
      // 计时器自己会在 live 消失且浮层关闭后退出。
    }
    // 图钉状态同时落在浮层与入口上：钉住只表示常显，拖动与调宽都不受影响。
    function applyUsagePinState(pinned) {
      var popover = conversationUsage.popover;
      var launcher = conversationUsage.launcher;
      if (popover) {
        popover.classList.toggle('is-pinned', !!pinned);
        var pin = popover.querySelector('.wbs-session-usage-pin');
        if (pin) {
          pin.setAttribute('aria-pressed', pinned ? 'true' : 'false');
          pin.title = pinned ? '取消钉住' : '钉住小窗';
          pin.setAttribute('aria-label', pin.title);
        }
      }
      if (launcher) {
        launcher.classList.toggle('is-pinned', !!pinned);
        launcher.setAttribute('aria-expanded', pinned ? 'true' : launcher.getAttribute('aria-expanded') || 'false');
      }
      if (conversationUsage.launcherUnit) {
        conversationUsage.launcherUnit.classList.toggle('is-pinned', !!pinned);
        conversationUsage.launcherUnit.setAttribute('aria-expanded', pinned ? 'true' : (conversationUsage.popover && !conversationUsage.popover.hidden ? 'true' : 'false'));
      }
    }
    // 上下文占用折叠按钮状态：展开时显示「折叠」，折叠后只留标题与百分比一行，按钮显示「展开」。
    function applyUsageContextCollapsedState() {
      var popover = conversationUsage.popover;
      if (!popover) return;
      var collapsed = !!conversationUsage.contextCollapsed;
      if (popover.classList && popover.classList.toggle) popover.classList.toggle('is-context-collapsed', collapsed);
      var button = popover.querySelector ? popover.querySelector('.wbs-session-usage-hero-collapse') : null;
      if (!button) return;
      var label = collapsed ? '展开上下文占用' : '折叠上下文占用';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      button.innerHTML = usageIcon(collapsed ? 'chevron-down' : 'chevron-up');
    }
    // 只折叠「上下文占用」这一个模块：藏起液罐与下方明细，只剩标题 + 百分比一行；
    // 其它模块、宽度、位置与高度上限都不动，折叠态也不落盘。
    function setUsageContextCollapsed(collapsed) {
      var popover = conversationUsage.popover;
      if (!popover) return false;
      collapsed = !!collapsed;
      conversationUsage.contextCollapsed = collapsed;
      applyUsageContextCollapsedState();
      if (collapsed) hideUsageContextGrid();
      else usageKickTank();
      keepUsagePopoverInView();
      return collapsed;
    }
    function toggleUsageContextCollapsed() {
      return setUsageContextCollapsed(!conversationUsage.contextCollapsed);
    }
    function pinUsageDetail() {
      var launcher = conversationUsage.launcher;
      if (!launcher) return;
      conversationUsage.pinned = true;
      try { localStorage.setItem('wbs-usage-pinned', '1'); } catch (_) {}
      launcher.setAttribute('aria-expanded', 'true');
      applyUsagePinState(true);
      // 已经打开且没在收起过程中时不再跑一遍开窗流程：那里的现读、重排位置与整窗
      // 重画都是给「从关闭到打开」准备的，调宽又是按住不放的手势，重画一次会让
      // 指针下的小窗跳一下，还白做一次全量渲染。
      var detail = conversationUsage.popover;
      if (!detail || detail.hidden || detail.classList.contains('is-closing') || conversationUsage.closeTimer) {
        setUsageDetailOpen(true);
      }
    }
    function unpinUsageDetail() {
      conversationUsage.pinned = false;
      try { localStorage.setItem('wbs-usage-pinned', '0'); } catch (_) {}
      applyUsagePinState(false);
      // 解除钉住不直接收起：悬浮模式等指针离开，点击模式留到点外部或 Esc。
      if (conversationUsage.launcher) conversationUsage.launcher.setAttribute('aria-expanded', 'true');
      if (conversationUsage.openMode === 'hover') scheduleHideUsageDetail();
    }
    // 显式关闭（Esc、点外部、再点图标）才真正收起浮层。
    function closeUsageDetail() {
      conversationUsage.pinned = false;
      try { localStorage.setItem('wbs-usage-pinned', '0'); } catch (_) {}
      applyUsagePinState(false);
      setUsageDetailOpen(false);
    }
    // 图钉只切换固定状态，永远不带关闭语义；关闭只由图标、Esc 与点外部触发。
    function toggleUsagePinned() {
      if (conversationUsage.pinned) unpinUsageDetail();
      else pinUsageDetail();
    }
    // 图标点击：已钉住时只解除；未钉住时展开并钉住，已展开则关闭。
    function toggleUsageDetailPin() {
      var popover = conversationUsage.popover;
      if (!popover) return;
      if (conversationUsage.pinned) { unpinUsageDetail(); return; }
      if (!popover.hidden) { closeUsageDetail(); return; }
      pinUsageDetail();
    }
    // 强调色的半透明版本：主题表只给十六进制，这里算成 rgba 供按钮底色使用。
    function usageAccentSoft(hex, alpha) {
      var text = String(hex || '').replace('#', '');
      if (text.length === 3) text = text.charAt(0) + text.charAt(0) + text.charAt(1) + text.charAt(1) + text.charAt(2) + text.charAt(2);
      var num = parseInt(text, 16);
      if (!isFinite(num)) return 'rgba(139,92,246,' + (alpha || 0.14) + ')';
      return 'rgba(' + ((num >> 16) & 255) + ',' + ((num >> 8) & 255) + ',' + (num & 255) + ',' + (alpha || 0.14) + ')';
    }
    // 宿主的深浅色标记不统一：WorkDaddy 自己写 data-wbs-theme-id，
    // CodeDaddy 跟 VS Code 走 cb-dark / data-vscode-theme-name。都拿不到时按
    // 浮层实际背景亮度兜底——主题色要在深色底上提亮一档（翡翠绿 #10a37f 在
    // #202126 上偏暗，深色主题用低饱和的 #66b99c）。
    function usageThemeDark() {
      if (panelThemeDarkFromMarkers()) return true;
      try {
        var popover = conversationUsage.popover;
        // 低负载：属性标记拿不到深浅色时不再读计算样式兜底，
        // getComputedStyle 会触发布局/样式重算，是空闲轮询里最重的一步。
        if (!popover || wbsLiteModeActive()) return false;
        var bg = window.getComputedStyle(popover).backgroundColor || '';
        var match = bg.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
        if (!match) return false;
        var luminance = (Number(match[1]) * 0.299 + Number(match[2]) * 0.587 + Number(match[3]) * 0.114) / 255;
        return luminance < 0.5;
      } catch (_) { return false; }
    }
    // 主题变量一次性写到浮层根节点：填充、能量层、星点、强调色、顶部光束、
    // 光晕与瓦片底色都由这一处派生，任何地方都不再各自写一份配色。
    function usageThemeVars(theme, dark) {
      var isDark = typeof dark === 'boolean' ? dark : usageThemeDark();
      var accent = isDark && theme.accentDark ? theme.accentDark : theme.accent;
      // 逐主题墨色/星色/光晕/阴影在原型里各有明一套暗一套：深色不是简单提亮，
      // 缺字段的旧主题（外部 stub）回退到强调色派生，保证不会写出空值。
      var ink = isDark && theme.inkDark ? theme.inkDark : (theme.ink || accent);
      var star = isDark && theme.starDark ? theme.starDark : theme.star;
      var glow = isDark && theme.glowDark ? theme.glowDark : (theme.glow || usageAccentSoft(accent, 0.13));
      var glowSoft = isDark && theme.glowSoftDark ? theme.glowSoftDark : (theme.glowSoft || usageAccentSoft(accent, 0.06));
      var shadowPanel = isDark && theme.shadowPanelDark ? theme.shadowPanelDark : theme.shadowPanel;
      var vars = {
        '--wbs-slider-color': accent,
        '--wbs-slider-ink': ink,
        // 浅色卡片上低透明度的浅色渐变会糊成一条奶油带，改用收在品牌色的浅色版本。
        '--wbs-slider-fill': !isDark && theme.fillLight ? theme.fillLight : theme.fill,
        '--wbs-slider-energy-bg': !isDark && theme.energyLight ? theme.energyLight : theme.energy,
        '--wbs-slider-star': star,
        '--wbs-usage-accent': accent,
        '--wbs-usage-accent-ink': ink,
        '--wbs-usage-accent-soft': usageAccentSoft(accent, 0.14),
        '--wbs-usage-theme-rail': theme.rail,
        '--wbs-usage-theme-glow': glow,
        '--wbs-usage-theme-glow-soft': glowSoft,
        '--wbs-usage-theme-tint': usageAccentSoft(accent, 0.10),
        '--wbs-usage-theme-tint-soft': usageAccentSoft(accent, 0.05),
      };
      // 阴影只有生产主题带；缺字段的 stub 不写，保留 CSS 默认阴影。
      if (shadowPanel) vars['--wbs-usage-shadow-panel'] = shadowPanel;
      // 液面计与滑条混色令牌：原型每套主题各带一套明值与一套暗值，
      // 深色不是简单提亮；缺字段的外部 stub 不写，避免写出空值。
      var liquidNormal = isDark && theme.liquidNormalDark ? theme.liquidNormalDark : (theme.liquidNormal || accent);
      var liquidWarn = isDark && theme.liquidWarnDark ? theme.liquidWarnDark : (theme.liquidWarn || '#d4940a');
      var liquidCrit = isDark && theme.liquidCritDark ? theme.liquidCritDark : (theme.liquidCrit || '#e24b4a');
      var liquidInkOk = isDark && theme.liquidInkOkDark ? theme.liquidInkOkDark : (theme.liquidInkOk || ink);
      var liquidInkWarn = isDark && theme.liquidInkWarnDark ? theme.liquidInkWarnDark : (theme.liquidInkWarn || '#8a6100');
      var liquidInkCrit = isDark && theme.liquidInkCritDark ? theme.liquidInkCritDark : (theme.liquidInkCrit || '#b3261e');
      var liquidOn = isDark && theme.liquidOnDark ? theme.liquidOnDark : (theme.liquidOn || '#ffffff');
      var tankBg = isDark && theme.tankBgDark ? theme.tankBgDark : (theme.tankBg || usageAccentSoft(accent, 0.10));
      if (theme.liquidNormal) {
        vars['--wbs-usage-liquid-normal'] = liquidNormal;
        vars['--wbs-usage-liquid-warn'] = liquidWarn;
        vars['--wbs-usage-liquid-crit'] = liquidCrit;
        vars['--wbs-usage-liquid-ink-ok'] = liquidInkOk;
        vars['--wbs-usage-liquid-ink-warn'] = liquidInkWarn;
        vars['--wbs-usage-liquid-ink-crit'] = liquidInkCrit;
        vars['--wbs-usage-liquid-on'] = liquidOn;
        vars['--wbs-usage-tank-bg'] = tankBg;
      }
      if (theme.sliderC1) {
        vars['--wbs-slider-c1'] = theme.sliderC1;
        vars['--wbs-slider-c2'] = theme.sliderC2;
        vars['--wbs-slider-c3'] = theme.sliderC3;
        vars['--wbs-slider-c4'] = isDark && theme.sliderC4Dark ? theme.sliderC4Dark : theme.sliderC4;
      }
      return vars;
    }
    function usageApplyThemeVars(node, vars) {
      if (!node || !node.style) return;
      for (var key in vars) {
        if (!Object.prototype.hasOwnProperty.call(vars, key)) continue;
        node.style.setProperty(key, vars[key]);
      }
    }
    // 滑条样式落在浮层根节点：胶囊 / 光环 / 分段共用同一套结构与交互。
    // 主题变量同时铺到工具条机器人、模型菜单、样式面板与消息用量卡，
    // 保证「选了哪套主题，哪一个入口就是哪个颜色」，而不是只有浮层内部换色。
    // 深浅色判定带 1 秒缓存：轮询每秒都会经过这里，getComputedStyle 兜底
    // 在拿不到宿主主题标记时是强制样式重算，不能每拍都做一次。
    function usageThemeDarkCached() {
      var now = Date.now();
      var cached = conversationUsage.darkCache;
      if (cached && now - cached.at < 1000) return cached.value;
      var value = usageThemeDark();
      conversationUsage.darkCache = { value: value, at: now };
      return value;
    }
    function applyUsageSliderStyle() {
      var style = wbsUsagePref('sliderStyle');
      var theme = null;
      for (var i = 0; i < USAGE_SLIDER_THEMES.length; i++) {
        if (USAGE_SLIDER_THEMES[i].key === style) { theme = USAGE_SLIDER_THEMES[i]; break; }
      }
      if (!theme) theme = USAGE_SLIDER_THEMES[0];
      var popover = conversationUsage.popover;
      var dark = usageThemeDarkCached();
      // 主题、深浅色与目标节点都没变时跳过整段样式写入：
      // 800ms 轮询每拍都会调到这儿，重复写 CSS 变量会持续制造样式失效。
      var styleSig = theme.key + '|' + (dark ? 1 : 0) + '|' + (popover ? 1 : 0) +
        '|' + (conversationUsage.launcher ? 1 : 0) + '|' + (conversationUsage.launcherUnit ? 1 : 0) +
        '|' + (conversationUsage.modelMenu ? 1 : 0) + '|' + (conversationUsage.sliderConfig ? 1 : 0);
      if (conversationUsage.styleSig === styleSig) return;
      conversationUsage.styleSig = styleSig;
      conversationUsage.cardAccent = null;
      // 液罐颜色是按主题变量读计算样式后缓存的：变量刚被重写，缓存必须失效，
      // 否则下一帧还是旧色（例如首次绘制早于变量写入时留下的兜底蓝）。
      conversationUsage.tankColorKey = '';
      var vars = usageThemeVars(theme, dark);
      // 主题强调色挂到根节点：暂存按钮、快捷短语面板这些浮层之外的 UI
      // 也要跟主题（含深浅色）一起变色，不能各自去猜一个紫色。
      try {
        var rootEl = document.documentElement;
        if (rootEl) {
          rootEl.style.setProperty('--wbs-theme-accent', vars['--wbs-usage-accent']);
          rootEl.style.setProperty('--wbs-theme-accent-soft', vars['--wbs-usage-accent-soft']);
          rootEl.style.setProperty('--wbs-theme-fill', vars['--wbs-slider-fill']);
          rootEl.setAttribute('data-wbs-theme-accent', theme.key);
        }
      } catch (_) {}
      if (!popover) return;
      popover.setAttribute('data-usage-slider-style', theme.key);
      popover.setAttribute('data-usage-theme-name', theme.name.toUpperCase());
      usageApplyThemeVars(popover, vars);
      // 外部节点（机器人、菜单、面板）在浮层之外，只取用得上的一小部分变量。
      var targets = [conversationUsage.launcher, conversationUsage.launcherUnit,
        conversationUsage.modelMenu, conversationUsage.sliderConfig];
      for (var t = 0; t < targets.length; t++) {
        usageApplyThemeVars(targets[t], {
          '--wbs-usage-accent': vars['--wbs-usage-accent'],
          '--wbs-usage-accent-soft': vars['--wbs-usage-accent-soft'],
          '--wbs-slider-color': vars['--wbs-slider-color'],
          '--wbs-slider-fill': vars['--wbs-slider-fill'],
          '--wbs-slider-star': vars['--wbs-slider-star'],
        });
      }
      // 标题栏不再挂主题名胶囊（纯装饰，深色下看着就是一块白边小黑块），
      // 主题身份由浮层根节点的 data-usage-theme-name 表达。
      // 会话指标卡（每条回答末尾）是独立节点，不继承浮层变量：换主题必须顺手
      // 把强调色刷下去，否则胶囊变翡翠绿、下面的用量卡还是上一套颜色。
      var cards = document.querySelectorAll('.wbs-message-usage');
      for (var c = 0; c < cards.length; c++) {
        cards[c].style.setProperty('--wbs-message-accent', vars['--wbs-usage-accent']);
      }
    }
    function collapseUsageDetailIfIdle() {
      var launcher = conversationUsage.launcher;
      var popover = conversationUsage.popover;
      if (!launcher || conversationUsage.pinned) return;
      // 拖动/调宽期间指针可能短暂离开浮层；这一拍先延后，结束后必须再检查一次。
      if (conversationUsage.interacting) {
        scheduleHideUsageDetail();
        return;
      }
      // 设置模式开着时不自动收起，否则拖动/点击都会被打断。
      if (conversationUsage.configuring) return;
      var modelMenu = conversationUsage.modelMenu;
      if (modelMenu && !modelMenu.hidden && (modelMenu.matches(':hover') || modelMenu.contains(document.activeElement))) return;
      // 样式面板同样挂在 body 上、在小窗外面：指针停在面板上时不能把小窗收掉，
      // 否则挑个配色窗口自己就没了（面板也跟着被 setUsageDetailOpen 关掉）。
      var stylePanel = conversationUsage.sliderConfig;
      if (stylePanel && !stylePanel.hidden &&
        (stylePanel.matches(':hover') || stylePanel.contains(document.activeElement))) return;
      var unit = conversationUsage.launcherUnit;
      if (unit && (unit.matches(':hover') || unit.contains(document.activeElement))) return;
      if (launcher.matches(':hover') || (popover && popover.matches(':hover'))) return;
      // 占用网格挂在 body 上：指针从明细指标挪进网格时，小窗不能被当成「已离开」收起。
      var grid = conversationUsage.gridWindow;
      if (grid && grid.isConnected && grid.matches(':hover')) return;
      if (popover && popover.contains(document.activeElement)) return;
      if (launcher.contains(document.activeElement)) return;
      // 侧边栏「daddy小窗」卡片（开关 / 打开方式 / 显示内容）也是小窗的操作面：
      // 指针停在这张卡上或焦点在里面时不能收起，否则改一次显隐窗口就自己没了。
      var settingsCard = document.querySelector('.wbs-usage-card');
      if (settingsCard && (settingsCard.matches(':hover') || settingsCard.contains(document.activeElement))) return;
      setUsageDetailOpen(false);
    }
    function scheduleHideUsageDetail() {
      if (conversationUsage.hoverTimer) clearTimeout(conversationUsage.hoverTimer);
      conversationUsage.hoverTimer = setTimeout(function () {
        conversationUsage.hoverTimer = null;
        collapseUsageDetailIfIdle();
      }, 160);
    }
    // 数据瓦片：速度和会话统计共用一套排版，标签在上、数值在下。
    function usageTile(key, label) {
      var tile = el('div', 'wbs-usage-tile');
      tile.setAttribute('data-usage-tile', key);
      tile.appendChild(el('span', 'wbs-usage-tile-label', label));
      tile.appendChild(el('span', 'wbs-usage-tile-value', '—'));
      return tile;
    }
    // 本轮 / 平均速度，会话积分、耗时、次数与总 Token 都在这一块补齐。
    function renderUsageStats(popover, metrics, state) {
      var stats = popover.querySelector('.wbs-session-usage-stats');
      if (!stats) return;
      var average = metrics.weightedTps !== null ? metrics.weightedTps : metrics.averageTps;
      var turn = latestUsageTurn(state);
      // 本轮耗时与消息卡共用一个口径：流式期间以「现在」为终点，数字每秒在走。
      var turnDuration = turn ? usageMessageDuration(turn) : 0;
      var turnSpeed = turn ? usageTurnSpeedValue(turn) : null;
      // 进行中还没算出速度时留空，不把上一条回答的速度当成这一轮。
      if (turnSpeed === null && !(turn && turn.streaming)) turnSpeed = metrics.lastTps;
      var values = {
        turnDuration: turnDuration > 0 ? formatUsageDuration(turnDuration) : '',
        turnSpeed: turnSpeed !== null ? formatUsageSpeed(turnSpeed) : '',
        turnTokens: turn && turn.tokens > 0 ? formatUsageTokens(turn.tokens) : '',
        turnCredit: turn && turn.creditKnown ? formatUsageCredit(turn.credit, true) : '',
        sessionDuration: metrics.cumulativeDurationMs > 0 ? formatUsageDuration(metrics.cumulativeDurationMs) : '',
        sessionTokens: metrics.cumulativeTokens > 0 ? formatUsageTokens(metrics.cumulativeTokens) : '',
        // 会话总积分只要宿主回报过就算 0 也显示，避免用户以为没统计。
        sessionCredit: metrics.cumulativeCreditKnown ? formatUsageCredit(metrics.cumulativeCredit, metrics.cumulativeCreditKnown) : '',
        averageSpeed: average !== null ? formatUsageSpeed(average) : '',
      };
      var any = false;
      WBS_USAGE_TILES.forEach(function (tile) {
        var node = stats.querySelector('[data-usage-tile="' + tile.key + '"]');
        if (!node) return;
        var text = values[tile.key] || '';
        var visible = !!text && wbsUsagePlacement(tile.key) !== 'off';
        // 设置模式下八块都露出来，置灰的也要能点回来。
        node.hidden = !visible && !conversationUsage.configuring;
        if (!visible) return;
        var value = node.querySelector('.wbs-usage-tile-value');
        if (value) value.textContent = text;
        any = true;
      });
      stats.hidden = !any && !conversationUsage.configuring;
    }
    function renderConversationUsage(state) {
      conversationUsage.state = state || null;
      var popover = conversationUsage.popover;
      var launcher = conversationUsage.launcher;
      if (!popover || !launcher) return;
      // 官方读数走短缓存的那一份：与小窗重绘、签名比对是同一个快照，
      // 三处口径一致，也不会每拍都沿 fiber 重找 provider。
      var metrics = buildUsageMetrics(state, usageOfficialContextCached());
      conversationUsage.metrics = metrics;
      conversationUsage.metricsState = state || null;
      // 生成中在图标右上角点一颗脉冲点，收起状态也能看出正在跑。
      launcher.classList.toggle('is-live', !!metrics.live);
      popover.classList.toggle('is-pinned', !!conversationUsage.pinned);
      launcher.classList.toggle('is-pinned', !!conversationUsage.pinned);
      // 钉住样式画在整块上，所以这块容器也要跟着切。
      if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.classList.toggle('is-pinned', !!conversationUsage.pinned);
      applyUsageSliderStyle();
      // 有无会话只影响数据，不影响入口：空会话、首页输入框同样显示机器人。
      var ready = conversationUsageEnabled && ensureUsageLauncher();
      launcher.hidden = !ready;
      if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.hidden = !ready;
      if (!ready) {
        if (conversationUsage.setConfigMode) conversationUsage.setConfigMode(false);
        if (!popover.hidden) setUsageDetailOpen(false, { preservePinned: true });
        launcher.classList.remove('is-live');
        if (conversationUsage.launcherUnit) conversationUsage.launcherUnit.classList.remove('is-live');
        // 小窗关了不等于会话指标也要停：消息卡还有自己的开关，两个都关才停表。
        if (!conversationUsageEnabled && !messageUsageEnabled) stopUsageTicker();
        else if (messageUsageEnabled) startUsageTicker();
        return;
      }
      // 按模型把记住的窗口与强度写回宿主：放在分区渲染之前，滑条这一拍
      // 就能按草稿显示用户记住的档位，不用等宿主回包。
      usageModelPrefAlign(metrics.official);
      if (!popover.hidden) renderUsageOverlaySections(state);
      // 进行中提示在图标与浮层各有一处，浮层收起时也要刷新（否则只有展开才走计时）。
      ensureUsageLauncherLiveState();
      startUsageTicker();
      applyI18n(launcher);
      applyI18n(popover);
    }
    // 本轮生成速度：输出 Token ÷ 实际输出时长（outputMs，首输出 → 终态的连续区间）。
    // 分子含思考 Token；输入/prefill、工具执行与等待续写都不进分母；没有输出时长
    // 就不给速度（显示「—」），不拿墙钟凑。
    function usageTurnSpeedValue(turn) {
      if (!turn) return null;
      var duration = usageNumber(turn.outputMs);
      if (duration < 300) return null;
      var output = usageNumber(turn.outputTokens);
      if (!output) return null;
      var speed = output / (duration / 1000);
      if (!isFinite(speed) || speed <= 0 || speed > 2000) return null;
      return speed;
    }
    // 「本轮」四块瓦片：有进行中的轮次时它就是本轮，数值和消息卡同源；
    // 没有进行中的轮次才取最近一条已完成轮次。
    function latestUsageTurn(state) {
      if (state && state.liveTurn) return state.liveTurn;
      var turns = state && state.turns || [];
      for (var i = turns.length - 1; i >= 0; i--) {
        // 限流/错误/取消等回复可能没有任何 usage（calls=0），但仍是已完成的对话轮次。
        if (turns[i] && (turns[i].calls || turns[i].completed)) return turns[i];
      }
      return null;
    }
