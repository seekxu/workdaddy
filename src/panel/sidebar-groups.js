function sgRowGroupPrefix(rowId) {
  var value = String(rowId || '');
  if (!value) return '';
  var cut = value.indexOf('::');
  return cut < 0 ? '' : value.slice(0, cut + 2);
}

function sgSpaceIdOfPrefix(prefix) {
  var value = String(prefix || '');
  var cut = value.indexOf(':');
  if (cut < 0) return '';
  return value.slice(cut + 1, value.length - 2);
}

// 成员是目录，目录下子目录里的会话也算这个分组的：逐级往上看父目录，不遍历整个集合
function sgSetHas(set, path) {
  var value = String(path || '');
  if (!value) return false;
  if (set.has(value) || (value.charAt(0) === '/' && set.has('/'))) return true;
  while (value) {
    var cut = value.lastIndexOf('/');
    if (cut <= 0) return false;
    value = value.slice(0, cut);
    if (set.has(value)) return true;
  }
  return false;
}

// mode: all | group | unassigned。members 是当前分组成员，union 是所有分组的并集。
function sgRowKeeps(cwd, selection) {
  if (!selection || selection.mode === 'all') return true;
  var path = String(cwd || '');
  if (!path) return selection.mode === 'unassigned';
  if (selection.mode === 'unassigned') return !sgSetHas(selection.union, path);
  return sgSetHas(selection.members, path);
}

function sgMissingSessions(items, selection, mounted) {
  if (selection.mode !== 'group') return [];
  var seen = new Set(mounted);
  return (items || []).filter(function (item) {
    if (!item.id || seen.has(item.id) || !sgRowKeeps(item.cwd, selection)) return false;
    seen.add(item.id);
    return true;
  });
}

// 分组本身只存目录路径，一个目录可以属于多个分组。
function createSidebarGroups(options) {
  var doc = options.document;
  var api = options.api;
  var normalize = options.normalize;
  var esc = options.escape;
  var escAttr = options.escapeAttr;
  var t = options.translate || function (value) { return value; };
  var STORE_KEY = 'wbs-sidebar-groups-v1';
  var BACKUP_KEY = 'wbs-sidebar-groups-v1:corrupt';
  var ALL = '__all__';
  var UNASSIGNED = '__unassigned__';
  var state = { groups: [], selected: ALL, cwdById: null, spacePath: {}, workspaces: [], sessionTitles: [], ready: false, mapsFailed: false };
  var barEl = null;
  var indexedList = null;
  var indexedHtml = null;
  var mapsRequest = 0;
  // 30 秒轮询拿到的映射通常一字未变；用签名跳过整条侧边栏的重建，
  // 避免宿主页面每半分钟就被重排一次。
  var lastMapsSignature = '';
  var styleEl = null;
  var modalEl = null;
  var createEl = null;
  var observer = null;
  var observedTarget = null;
  var mountTimer = null;
  var applyTimer = null;
  var refreshTimer = null;
  // 低负载模式下挂载守护与映射刷新都按统一降频函数拉长，避免空闲时反复扫 DOM / 打接口。
  var mountLastAt = 0;
  var refreshLastAt = 0;
  var disposed = false;
  var groupAction = '';
  var pendingTap = null;
  var lastPointerAt = 0;
  var editingId = null;
  var GEAR = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.6 1.9h2.8l.35 1.6 1.35.78 1.55-.55 1.4 2.42-1.2 1.1v1.56l1.2 1.1-1.4 2.42-1.55-.55-1.35.78-.35 1.6H6.6l-.35-1.6-1.35-.78-1.55.55L1.95 9.3l1.2-1.1V6.65l-1.2-1.1L3.35 3.13l1.55.55 1.35-.78z"/><circle cx="8" cy="8" r="1.9"/></svg>';

  function groupId() {
    return 'g-' + Math.random().toString(36).slice(2, 10);
  }

  function sanitizeGroups(list) {
    var seen = Object.create(null);
    var named = Object.create(null);
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      if (!raw || typeof raw !== 'object') return;
      var name = String(raw.name || '').trim().slice(0, 24);
      if (!name || named[name]) return;
      var id = String(raw.id || '') || groupId();
      if (seen[id]) return;
      var members = [];
      (Array.isArray(raw.members) ? raw.members : []).forEach(function (member) {
        var path = normalize(String(member || ''));
        if (path && members.indexOf(path) < 0) members.push(path);
      });
      seen[id] = true; named[name] = true;
      out.push({ id: id, name: name, color: /^#[0-9a-fA-F]{6}$/.test(String(raw.color || '')) ? raw.color : '#4f86ff', members: members });
    });
    return out;
  }

  // 坏掉的分组数据先留档再丢弃：直接重置等于把用户手写的分组静默抹掉
  function backupBrokenStore(raw) {
    try {
      var list = [];
      try {
        var prev = JSON.parse(window.localStorage.getItem(BACKUP_KEY) || '[]');
        if (Array.isArray(prev)) list = prev;
      } catch (e) { list = []; }
      list.push({ at: new Date().toISOString(), raw: String(raw == null ? '' : raw).slice(0, 4000) });
      while (list.length > 3) list.shift();
      window.localStorage.setItem(BACKUP_KEY, JSON.stringify(list));
    } catch (e) {}
  }

  function readStore() {
    var raw = '';
    try { raw = window.localStorage.getItem(STORE_KEY) || ''; } catch (e) { raw = ''; }
    try {
      var data = raw ? JSON.parse(raw) : null;
      state.groups = sanitizeGroups(data && data.groups);
      state.selected = String((data && data.selected) || ALL);
    } catch (e) {
      backupBrokenStore(raw);
      state.groups = [];
      state.selected = ALL;
    }
  }

  function writeStore() {
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify({ v: 1, selected: state.selected, groups: state.groups }));
    } catch (e) {}
  }

  function selectionOf() {
    var union = new Set();
    state.groups.forEach(function (group) {
      group.members.forEach(function (member) { union.add(member); });
    });
    if (state.selected === ALL) return { mode: 'all', members: union, union: union };
    if (state.selected === UNASSIGNED) return { mode: 'unassigned', members: union, union: union };
    var group = state.groups.filter(function (item) { return item.id === state.selected; })[0];
    if (!group) return { mode: 'all', members: union, union: union };
    return { mode: 'group', members: new Set(group.members), union: union };
  }

  function setHidden(el, hidden) {
    if (!el) return;
    if (hidden) {
      if (el.style.display !== 'none') el.style.display = 'none';
      // 已经标记过的行不再重复写属性：apply() 在宿主每次 DOM 变化后都会跑，
      // 几百行各写一次属性会白白增加渲染进程的样式失效次数。
      if (el.getAttribute('data-wbs-sg-hidden') !== '1') el.setAttribute('data-wbs-sg-hidden', '1');
    } else if (el.getAttribute('data-wbs-sg-hidden')) {
      el.style.display = '';
      el.removeAttribute('data-wbs-sg-hidden');
    }
  }

  function clearHidden() {
    Array.prototype.forEach.call(doc.querySelectorAll('[data-wbs-sg-hidden]'), function (el) {
      el.style.display = '';
      el.removeAttribute('data-wbs-sg-hidden');
    });
  }

  function contentEl() {
    return doc.querySelector('.conversation-list-content');
  }

  function renderBar() {
    if (!barEl || !barEl.isConnected) return;
    // 数字表示这个分组里有几个工作目录（目录数固定可见，会话数会随折叠状态对不上）
    var unit = t('个目录');
    var html = '<button class="wbs-sg-chip' + (state.selected === ALL ? ' active' : '') + '" type="button" data-sg-select="' + ALL + '">' + esc(t('全部')) + '</button>';
    state.groups.forEach(function (group) {
      var count = '<span class="wbs-sg-count">' + group.members.length + '</span>';
      html += '<button class="wbs-sg-chip' + (state.selected === group.id ? ' active' : '') + '" type="button" data-sg-select="' + escAttr(group.id) + '" title="' + escAttr(group.name + ' ' + group.members.length + ' ' + unit) + '">' +
        esc(group.name) + count + '</button>';
    });
    if (state.groups.length) {
      html += '<button class="wbs-sg-chip' + (state.selected === UNASSIGNED ? ' active' : '') + '" type="button" data-sg-select="' + UNASSIGNED + '">' + esc(t('未分组')) + '</button>';
    }
    var manageLabel = escAttr(t('管理分组'));
    html += '<button class="wbs-sg-more" type="button" data-sg-manage="1" title="' + manageLabel + '" aria-label="' + manageLabel + '">' + GEAR + '</button>';
    // 只在内容真的变了才重写：每次重写都会把按下中的按钮换成新节点，click 就永远发不出来
    if (barEl.innerHTML !== html) barEl.innerHTML = html;
  }

  function ensureBar() {
    var section = doc.querySelector('.conversation-section-groups');
    if (!section) { barEl = null; return null; }
    if (barEl && barEl.isConnected) { renderBar(); return barEl; }
    var label = section.querySelector('.conversation-section-label');
    if (!label) return null;
    barEl = section.querySelector('.wbs-sg-bar');
    if (!barEl) {
      barEl = doc.createElement('div');
      barEl.className = 'wbs-sg-bar';
      barEl.setAttribute('data-wbs-sg-bar', '');
      // 分组标题行由 React 管，插在它后面而不是塞进去，避免被重渲染覆盖
      label.insertAdjacentElement('afterend', barEl);
    }
    renderBar();
    return barEl;
  }

  function renderIndexed(items) {
    if (!items.length || !barEl || !barEl.isConnected) {
      if (indexedList) indexedList.remove();
      indexedList = null;
      indexedHtml = null;
      return;
    }
    if (!indexedList || indexedList.previousElementSibling !== barEl || !indexedList.isConnected) {
      if (indexedList) indexedList.remove();
      indexedList = doc.createElement('div');
      indexedList.className = 'wbs-sg-indexed';
      barEl.insertAdjacentElement('afterend', indexedList);
      indexedHtml = null;
    }
    var html = items.map(function (item) {
      return '<button type="button" data-sg-session="' + escAttr(item.id) + '" title="' +
        escAttr(item.title) + '">' + esc(item.title) + '</button>';
    }).join('');
    if (indexedHtml !== html) {
      indexedList.innerHTML = html;
      indexedHtml = html;
    }
  }

  function apply() {
    if (disposed) return;
    var content = contentEl();
    if (!content) return;
    var selection = selectionOf();
    if (selection.mode === 'all' || !state.ready) {
      renderIndexed([]);
      clearHidden();
      return;
    }
    // 只收窄「分组」区：「最近」是按时间排的跨目录列表，跟着分组一起清空会让人找不到刚做的任务
    var scope = content.querySelector('.conversation-section-groups') || content;
    var cards = scope.querySelectorAll('.conversation-item[data-conversation-id]');
    var spaceRows = scope.querySelectorAll('[data-flat-row-id$="::header"],[data-flat-row-id$="::more"]');
    var keepPrefix = Object.create(null);
    var mounted = new Set();
    Array.prototype.forEach.call(cards, function (card) {
      mounted.add(card.getAttribute('data-conversation-id'));
      var prefix = sgRowGroupPrefix(card.getAttribute('data-flat-row-id'));
      var spaceId = sgSpaceIdOfPrefix(prefix);
      var spacePath = (spaceId && state.spacePath[spaceId]) || '';
      var cwd = state.cwdById ? (state.cwdById[card.getAttribute('data-conversation-id')] || '') : '';
      // 卡片和所属目录用同一套判据：否则目录留下了、里面的会话却被隐藏，点开是空的
      var path = cwd || spacePath;
      var keep = !path || sgRowKeeps(path, selection);
      setHidden(card, !keep);
      if (keep) {
        if (prefix) keepPrefix[prefix] = true;
      }
    });
    Array.prototype.forEach.call(spaceRows, function (row) {
      var prefix = sgRowGroupPrefix(row.getAttribute('data-flat-row-id'));
      var spaceId = sgSpaceIdOfPrefix(prefix);
      var path = (spaceId && state.spacePath[spaceId]) || '';
      // 折叠的分组不渲染卡片，按空间路径判断；拿不到路径时退回看有没有可见卡片
      var keep = !path || !!keepPrefix[prefix] || sgRowKeeps(path, selection) ||
        (selection.mode === 'group' && Array.from(selection.members).some(function (member) { return sgSetHas(new Set([path]), member); }));
      setHidden(row, !keep);
    });
    renderIndexed(sgMissingSessions(state.sessionTitles, selection, mounted));
    // 「最近」里残留的旧标记（上一版会连它一起隐藏）在这里清掉
    Array.prototype.forEach.call(content.querySelectorAll('[data-wbs-sg-hidden]'), function (el) {
      if (!scope.contains(el)) {
        el.style.display = '';
        el.removeAttribute('data-wbs-sg-hidden');
      }
    });
  }

  function schedule() {
    if (disposed || applyTimer) return;
    // 流式输出时宿主会持续改 DOM，合并窗口决定 apply() 的触发频率。
    // 低负载模式放宽到 150ms：仍能跟上分组折叠，但把上千行列表的遍历降到 1/4。
    applyTimer = setTimeout(function () {
      applyTimer = null;
      ensureBar();
      apply();
    }, wbsLiteModeActive() ? 150 : 40);
  }

  function observe() {
    var target = contentEl();
    if (target === observedTarget && observer) return;
    if (observer) observer.disconnect();
    observer = null;
    observedTarget = target;
    if (!target) return;
    observer = new MutationObserver(function (records) {
      // 自己那条 chip 的增删不算宿主变化，否则「重写 chip -> 收到通知 -> 再重写」会自激
      for (var i = 0; i < records.length; i++) {
        var node = records[i].target;
        if (node && node.closest && node.closest('.wbs-sg-bar')) continue;
        schedule();
        return;
      }
    });
    // 只监听节点增删：React 重建行时重新收窄；自身只改 style 属性，不会自激
    observer.observe(target, { childList: true, subtree: true });
    schedule();
  }

  function mapsSignature(data) {
    // FNV-1a：只关心「有没有变化」，不复用 JSON.stringify，避免上万条会话时
    // 每 30 秒拼一个巨大的字符串。
    var hash = 2166136261;
    function mix(value) {
      var text = String(value == null ? '' : value);
      for (var i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      hash ^= 31;
      hash = Math.imul(hash, 16777619);
    }
    mix(data.sessions.length);
    mix(data.spaces.length);
    // 面板语言变化时 t() 的输出跟着变，必须让指纹一起变，否则分组条会停在旧语言。
    // 这里不能用 WBS_LANGUAGE：它声明在面板初始化函数内部，分组模块拿不到。
    mix(t('未命名会话'));
    data.sessions.forEach(function (item) { mix(item.id); mix(item.cwd); });
    data.spaces.forEach(function (item) { mix(item.id); mix(item.path); });
    mix(Array.isArray(data.sessionTitles) ? 'titles' : 'no-titles');
    var titles = Array.isArray(data.sessionTitles) ? data.sessionTitles : [];
    mix(titles.length);
    titles.forEach(function (item) { mix(item.id); mix(item.title); mix(item.cwd); });
    return (hash >>> 0).toString(36);
  }

  function refreshMaps() {
    var request = ++mapsRequest;
    return api('/api/sidebar-groups/maps?titles=1').then(function (data) {
      if (disposed || request !== mapsRequest) return;
      if (!data || !Array.isArray(data.sessions) || !Array.isArray(data.spaces)) throw new Error('invalid maps');
      var signature = mapsSignature(data);
      if (signature === lastMapsSignature && barEl && barEl.isConnected) {
        // 数据没变：保留现有 DOM 与状态，只确认可用性标记。
        state.ready = true;
        state.mapsFailed = false;
        return;
      }
      lastMapsSignature = signature;
      var cwd = Object.create(null), spaces = Object.create(null), workspaces = [];
      data.sessions.forEach(function (item) {
        var path = normalize(item.cwd || '');
        if (item.id) cwd[String(item.id)] = path;
        if (path && workspaces.indexOf(path) < 0) workspaces.push(path);
      });
      data.spaces.forEach(function (item) {
        var path = normalize(item.path || '');
        if (item.id) spaces[String(item.id)] = path;
        if (path && workspaces.indexOf(path) < 0) workspaces.push(path);
      });
      if (disposed) return;
      state.cwdById = cwd; state.spacePath = spaces; state.workspaces = workspaces; state.ready = true; state.mapsFailed = false;
      state.sessionTitles = Array.isArray(data.sessionTitles) ? data.sessionTitles.map(function (item) {
        return { id: item.id, cwd: normalize(item.cwd || ''), title: item.title || t('未命名会话') };
      }) : null;
      ensureBar(); observe(); renderBar(); apply();
    }).catch(function () {
      if (disposed || request !== mapsRequest) return;
      state.sessionTitles = null;
      renderIndexed([]);
      state.ready = false;
      state.mapsFailed = true;
      clearHidden();
    });
  }

  // ===== 管理弹窗 =====
  function memberRow(path, checked) {
    var exists = (state.workspaces || []).indexOf(path) >= 0;
    var directory = new Set([path]);
    var titles = (state.sessionTitles || []).filter(function (item) { return sgSetHas(directory, item.cwd); });
    var html = '<div class="wbs-sg-directory"><label class="wbs-sg-member' + (exists ? '' : ' invalid') + '">' +
      '<input type="checkbox" data-sg-member="' + escAttr(path) + '"' + (checked ? ' checked' : '') + '>' +
      '<span class="wbs-sg-member-path" title="' + escAttr(path) + '">' + esc(path) + '</span>' +
      (exists ? '' : '<span class="wbs-sg-invalid">' + esc(t('未出现在当前列表')) + '</span>') +
      '</label>';
    if (titles.length) {
      var items = titles.map(function (item) { return '<li>' + esc(item.title) + '</li>'; });
      html += '<ul class="wbs-sg-session-titles">' + items.slice(0, 3).join('') + '</ul>';
      if (items.length > 3) {
        html += '<details class="wbs-sg-session-more"><summary>' +
          esc(t('更多会话')) + ' ' + (items.length - 3) + '</summary>' +
          '<ul class="wbs-sg-session-titles">' + items.slice(3).join('') + '</ul></details>';
      }
    }
    return html + '</div>';
  }

  function groupIconButton(action, label, icon, variant, showLabel) {
    var paths = {
      pencil: 'm10.5 3.5 2 2M3 13l3.4-.8L13 5.6a1.4 1.4 0 0 0 0-2l-.6-.6a1.4 1.4 0 0 0-2 0l-6.6 6.6L3 13Z',
      trash: 'M2.5 4.5h11M6 4.5V3h4v1.5m-6 0 .6 8a1 1 0 0 0 1 .9h4.8a1 1 0 0 0 1-.9l.6-8M6.5 7v3.5m3-3.5v3.5',
      check: 'm3.5 8 3 3 6-6',
      close: 'm4 4 8 8m0-8-8 8',
      plus: 'M8 3v10M3 8h10',
    };
    var text = escAttr(t(label));
    return '<button class="wbs-sg-icon' + (variant ? ' ' + variant : '') + '" type="button" data-sg-' + action +
      ' title="' + text + '" aria-label="' + text + '"><svg viewBox="0 0 16 16" width="15" height="15" fill="none" ' +
      'stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
      paths[icon] + '"/></svg>' + (showLabel ? '<span>' + esc(t(label)) + '</span>' : '') + '</button>';
  }

  function renderModal(controlsOnly) {
    if (!modalEl || !modalEl.isConnected) return;
    var controls = modalEl.querySelector('[data-sg-controls]');
    var groups = state.groups;
    var editing = groups.filter(function (group) { return group.id === editingId; })[0] || groups[0];
    editingId = editing ? editing.id : null;
    var html = '';
    if (editing) {
      html = '<div class="wbs-sg-toolbar"><div class="wbs-sg-tabs" role="tablist" aria-label="' + escAttr(t('分组')) + '">';
      groups.forEach(function (group) {
        var active = group.id === editingId;
        var id = escAttr(group.id);
        html += '<button class="wbs-sg-tab" type="button" role="tab" id="wbs-sg-tab-' + id + '" data-sg-tab="' + id +
          '" aria-selected="' + active + '" aria-controls="wbs-sg-member-panel" tabindex="' + (active ? '0' : '-1') +
          '" title="' + escAttr(group.name) + '">' + esc(group.name) + '</button>';
      });
      html += '</div>';
      if (groupAction === 'rename') {
        html += '</div><div class="wbs-sg-rename"><input class="wbs-sg-new" type="text" maxlength="24" value="' + escAttr(editing.name) +
          '" data-sg-name aria-label="' + escAttr(t('分组名称')) + '">' +
          groupIconButton('save', '保存', 'check', 'primary') + groupIconButton('cancel', '取消', 'close') +
          '</div><div class="wbs-sg-action-error" data-sg-action-error role="status"></div>';
      } else {
        html += '<div class="wbs-sg-group-actions">';
        if (groupAction === 'delete') {
          html += '<span class="wbs-sg-confirm-label">' + esc(t('确认删除')) + '</span>' +
            groupIconButton('confirm-delete', '确认删除', 'check', 'danger') + groupIconButton('cancel', '取消', 'close');
        } else {
          html += groupIconButton('rename', '重命名', 'pencil') + groupIconButton('delete', '删除', 'trash');
        }
        html += '</div></div>';
      }
    }
    controls.innerHTML = html;
    if (!controlsOnly) renderMembers();
  }

  function renderMembers() {
    if (!modalEl || !modalEl.isConnected) return;
    var body = modalEl.querySelector('[data-sg-body]');
    var editing = state.groups.find(function (group) { return group.id === editingId; });
    if (!editing) {
      body.removeAttribute('role');
      body.removeAttribute('aria-labelledby');
      body.innerHTML = '<div class="wbs-sg-hint">' + esc(t('还没有分组 先起个名字 再把工作目录勾进来')) + '</div>';
      return;
    }
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', 'wbs-sg-tab-' + editingId);
    var html = '<div class="wbs-sg-members-head">' + esc(t('成员目录')) + '</div><div class="wbs-sg-members">';
    var paths = state.workspaces.slice();
    editing.members.forEach(function (path) { if (paths.indexOf(path) < 0) paths.push(path); });
    if (state.mapsFailed) {
      html += '<div class="wbs-sg-hint" role="status">' + esc(t('读取工作目录失败 请关闭后重新打开分组管理')) + '</div>';
    } else if (!paths.length) {
      html += '<div class="wbs-sg-hint" role="status">' + esc(t(state.ready ? '暂无可选工作目录' : '正在读取工作目录')) + '</div>';
    } else if (state.sessionTitles === null) {
      html += '<div class="wbs-sg-hint" role="status">' + esc(t('暂时无法读取会话名称')) + '</div>';
    }
    paths.forEach(function (path) {
      html += memberRow(path, editing.members.indexOf(path) >= 0);
    });
    html += '</div>';
    body.innerHTML = html;
  }

  function openModal() {
    if (modalEl && modalEl.isConnected) { renderModal(); return; }
    var title = esc(t('管理分组'));
    modalEl = doc.createElement('div');
    modalEl.className = 'wbs-modal-mask wbs-sg-mask';
    modalEl.innerHTML = '<div class="wbs-modal wbs-sg-dialog" role="dialog" aria-modal="true" aria-labelledby="wbs-sg-title">' +
      '<div class="wbs-modal-title wbs-sg-title"><span id="wbs-sg-title">' + title + '</span><div class="wbs-sg-title-actions">' +
      groupIconButton('open-create', '新增分组', 'plus', 'primary wbs-sg-add', true) + groupIconButton('close', '关闭', 'close') + '</div></div>' +
      '<div class="wbs-modal-body"><div data-sg-controls></div><div class="wbs-sg-body" id="wbs-sg-member-panel" data-sg-body></div>' +
      '</div></div>';
    doc.body.appendChild(modalEl);
    modalEl.addEventListener('click', onModalClick);
    modalEl.addEventListener('change', onModalChange);
    modalEl.addEventListener('keydown', onModalKey);
    // 保留上次编辑的分组：每次打开都跳回第一个，改成员时很容易改到别的组上去
    editingId = state.groups.some(function (group) { return group.id === editingId; })
      ? editingId : (state.groups[0] ? state.groups[0].id : null);
    groupAction = '';
    renderModal();
    refreshMaps().then(renderMembers);
  }

  function openCreateGroup() {
    if (createEl) return;
    createEl = doc.createElement('div');
    createEl.className = 'wbs-modal-mask wbs-sg-create-mask';
    var label = esc(t('新分组名称'));
    createEl.innerHTML = '<div class="wbs-modal wbs-sg-create-dialog" role="dialog" aria-modal="true" aria-labelledby="wbs-sg-create-title">' +
      '<div class="wbs-modal-title wbs-sg-title"><span id="wbs-sg-create-title">' + esc(t('新增分组')) + '</span>' +
      groupIconButton('cancel-create', '取消', 'close') + '</div>' +
      '<div class="wbs-modal-body"><label class="wbs-sg-create-label" for="wbs-sg-create-name">' + label + '</label>' +
      '<div class="wbs-sg-create"><input class="wbs-sg-new" id="wbs-sg-create-name" type="text" maxlength="24" data-sg-new>' +
      groupIconButton('create', '创建', 'check', 'primary') + '</div>' +
      '<div class="wbs-sg-action-error" data-sg-create-error role="status"></div></div></div>';
    modalEl.querySelector('.wbs-sg-dialog').inert = true;
    modalEl.appendChild(createEl);
    createEl.querySelector('[data-sg-new]').focus();
  }

  function closeCreateGroup() {
    if (!createEl) return;
    createEl.remove();
    createEl = null;
    modalEl.querySelector('.wbs-sg-dialog').inert = false;
    modalEl.querySelector('[data-sg-open-create]').focus();
  }

  function closeModal() {
    if (modalEl) { modalEl.remove(); modalEl = null; }
    createEl = null;
    groupAction = '';
  }

  function selectGroup(value) {
    state.selected = String(value || ALL);
    writeStore();
    renderBar();
    apply();
  }

  function createGroup() {
    if (!createEl) return;
    var nameEl = createEl.querySelector('[data-sg-new]');
    var name = nameEl.value.trim().slice(0, 24);
    var message = groupNameError(name);
    if (message) {
      createEl.querySelector('[data-sg-create-error]').textContent = t(message);
      nameEl.focus();
      return;
    }
    var created = { id: groupId(), name: name, members: [] };
    state.groups.push(created);
    writeStore();
    closeCreateGroup();
    selectEditingGroup(created.id);
    renderBar();
  }

  function groupNameError(name, except) {
    if (!name) return '请输入分组名称';
    return state.groups.some(function (item) { return item !== except && item.name === name; }) ? '分组名称已存在' : '';
  }

  function renameGroup() {
    var group = state.groups.find(function (item) { return item.id === editingId; });
    if (!group) return;
    var input = modalEl.querySelector('[data-sg-name]');
    var name = input.value.trim().slice(0, 24);
    var message = groupNameError(name, group);
    if (message) {
      modalEl.querySelector('[data-sg-action-error]').textContent = t(message);
      input.focus();
      return;
    }
    group.name = name;
    writeStore();
    selectEditingGroup(editingId);
    renderBar();
  }

  function deleteGroup(id) {
    var index = state.groups.findIndex(function (group) { return group.id === id; });
    if (index < 0) return;
    state.groups.splice(index, 1);
    if (state.selected === id) state.selected = ALL;
    writeStore();
    var next = state.groups[index] || state.groups[index - 1];
    selectEditingGroup(next ? next.id : null);
    renderBar();
    apply();
  }

  function selectEditingGroup(id) {
    var changed = editingId !== id;
    editingId = id;
    groupAction = '';
    renderModal(!changed);
    if (changed) modalEl.querySelector('[data-sg-body]').scrollTop = 0;
    var target = modalEl.querySelector('[data-sg-tab][aria-selected="true"]') || modalEl.querySelector('[data-sg-open-create]');
    target.focus();
  }

  function toggleMember(path, on) {
    var group = state.groups.filter(function (item) { return item.id === editingId; })[0];
    if (!group) return;
    var at = group.members.indexOf(path);
    if (on && at < 0) group.members.push(path);
    if (!on && at >= 0) group.members.splice(at, 1);
    writeStore();
    renderBar();
    apply();
  }

  function onModalClick(event) {
    var target = event.target;
    if (target === createEl) { closeCreateGroup(); return; }
    if (target === modalEl) { closeModal(); return; }
    var hit = function (attr) { return target.closest ? target.closest('[' + attr + ']') : null; };
    if (hit('data-sg-open-create')) { openCreateGroup(); return; }
    if (hit('data-sg-cancel-create')) { closeCreateGroup(); return; }
    var tab = hit('data-sg-tab');
    if (tab) { selectEditingGroup(tab.getAttribute('data-sg-tab')); return; }
    if (hit('data-sg-rename')) {
      groupAction = 'rename';
      renderModal(true);
      var input = modalEl.querySelector('[data-sg-name]');
      input.focus(); input.select();
      return;
    }
    if (hit('data-sg-delete')) {
      groupAction = 'delete';
      renderModal(true);
      modalEl.querySelector('[data-sg-cancel]').focus();
      return;
    }
    if (hit('data-sg-save')) { renameGroup(); return; }
    if (hit('data-sg-confirm-delete')) { deleteGroup(editingId); return; }
    if (hit('data-sg-cancel')) { selectEditingGroup(editingId); return; }
    if (hit('data-sg-create')) { createGroup(); return; }
    if (hit('data-sg-close')) { closeModal(); }
  }

  function onModalChange(event) {
    var target = event.target;
    if (!target || !target.getAttribute) return;
    var member = target.getAttribute('data-sg-member');
    if (member) { toggleMember(member, !!target.checked); }
  }

  function onModalKey(event) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (createEl) closeCreateGroup();
      else if (groupAction) selectEditingGroup(editingId);
      else closeModal();
      return;
    }
    var target = event.target;
    if (event.key === 'Tab' && createEl) {
      var focusable = createEl.querySelectorAll('button, input');
      var first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && target === first) { event.preventDefault(); last.focus(); }
      if (!event.shiftKey && target === last) { event.preventDefault(); first.focus(); }
      return;
    }
    if (event.key === 'Enter' && target.hasAttribute('data-sg-name')) {
      event.preventDefault(); renameGroup(); return;
    }
    if (event.key === 'Enter' && target.hasAttribute('data-sg-new')) {
      event.preventDefault(); createGroup(); return;
    }
    if (target.hasAttribute('data-sg-tab')) {
      var index = state.groups.findIndex(function (group) { return group.id === editingId; });
      var size = state.groups.length;
      var directions = { ArrowLeft: (index + size - 1) % size, ArrowRight: (index + 1) % size, Home: 0, End: size - 1 };
      if (Object.hasOwn(directions, event.key)) {
        event.preventDefault();
        selectEditingGroup(state.groups[directions[event.key]].id);
      }
    }
  }

  function onBarClick(event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var pick = target.closest('[data-sg-select]');
    if (pick) {
      // 分组条长在宿主的分组标题下面，别让点击顺便触发折叠/选中
      event.preventDefault();
      event.stopPropagation();
      selectGroup(pick.getAttribute('data-sg-select'));
      return;
    }
    if (target.closest('[data-sg-manage]')) {
      event.preventDefault();
      event.stopPropagation();
      openModal();
    }
  }

  function injectStyle() {
    if (styleEl && styleEl.isConnected) return;
    styleEl = doc.createElement('style');
    styleEl.id = 'wbs-sg-style';
    styleEl.textContent = [
      '.wbs-sg-bar{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:1px 10px 7px;min-width:0}',
      // 宿主收起「分组」区时，这行 chip 也跟着收起来，别孤零零挂在一个折叠的标题下。
      // 注意：:has() 里不能再套 :has()，整条规则会被解析器直接丢弃。
      '.conversation-section-groups:has(.conversation-section-chevron:not(.conversation-section-chevron-expanded)) .wbs-sg-bar{display:none}',
      '.conversation-section-groups:has(.conversation-section-chevron:not(.conversation-section-chevron-expanded)) .wbs-sg-indexed{display:none}',
      '.wbs-sg-indexed{display:grid;min-width:0;padding:0 6px}',
      '.wbs-sg-indexed button{display:block;min-width:0;width:100%;text-align:start;padding:5px 8px;border:0;border-radius:6px;background:transparent;color:var(--wb-color-text-primary,inherit);font:inherit;font-size:12px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}',
      '.wbs-sg-indexed button:hover{background:var(--wb-bg-hover)}',
      '.wbs-sg-indexed button:focus-visible{outline:1px solid currentColor;outline-offset:-2px}',
      '.wbs-sg-chip{display:inline-flex;align-items:center;gap:4px;max-width:132px;padding:2px 7px;border:1px solid var(--wb-border-subtle,rgba(127,127,127,.28));border-radius:7px;background:transparent;color:var(--wb-color-text-secondary,inherit);font:inherit;font-size:11px;line-height:1.5;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.82}',
      '.wbs-sg-chip:hover{background:var(--wb-bg-hover,rgba(127,127,127,.14));opacity:1}',
      '.wbs-sg-chip.active{background:var(--wb-bg-tertiary,rgba(127,127,127,.2));border-color:var(--wb-border-strong,rgba(127,127,127,.5));color:var(--wb-color-text-primary,inherit);opacity:1}',
      '.wbs-sg-count{font-size:10px;opacity:.62;font-variant-numeric:tabular-nums}',
      '.wbs-sg-more{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-left:auto;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;opacity:.55;cursor:pointer}',
      '.wbs-sg-more:hover{background:rgba(127,127,127,.16);opacity:.95}',
      '.wbs-sg-dialog{width:min(460px,92%);box-sizing:border-box}',
      '.wbs-sg-title{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.wbs-sg-title-actions{display:flex;align-items:center;gap:4px}',
      '.wbs-sg-body{display:flex;flex-direction:column;max-height:50vh;overflow:auto;scrollbar-gutter:stable}',
      '.wbs-sg-toolbar{display:flex;align-items:center;gap:6px;min-width:0;padding-bottom:8px;border-bottom:1px solid var(--wb-border-subtle)}',
      '.wbs-sg-tabs{display:flex;flex:1;gap:4px;min-width:0;overflow-x:auto;scrollbar-width:thin;padding:2px}',
      '.wbs-sg-tab{flex:0 0 auto;max-width:70%;padding:4px 9px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-color-text-secondary);font:inherit;font-size:12px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}',
      '.wbs-sg-tab:hover{background:var(--wb-bg-hover)}',
      '.wbs-sg-tab[aria-selected="true"]{background:var(--wb-bg-tertiary);border-color:var(--wb-border-subtle);color:var(--wb-color-text-primary);font-weight:600}',
      '.wbs-sg-tab:focus-visible,.wbs-sg-icon:focus-visible{outline:1px solid var(--wb-button-primary-bg,currentColor);outline-offset:-2px}',
      '.wbs-sg-group-actions,.wbs-sg-rename{display:flex;align-items:center;gap:4px}',
      '.wbs-sg-group-actions{flex:none;padding-inline-start:6px;border-inline-start:1px solid var(--wb-border-subtle)}',
      '.wbs-sg-rename{margin-top:8px}',
      '.wbs-sg-confirm-label{color:var(--wb-color-text-secondary);font-size:11px}',
      '.wbs-sg-action-error:not(:empty){margin:4px 0;color:var(--wb-color-text-primary);font-size:12px;line-height:1.5}',
      '.wbs-sg-icon{display:inline-grid;flex:0 0 26px;place-items:center;width:26px;height:26px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,currentColor);cursor:pointer}',
      '.wbs-sg-icon:hover{background:var(--wb-bg-hover);color:var(--wb-color-text-primary)}',
      '.wbs-sg-icon.primary{background:var(--wb-bg-tertiary);border-color:var(--wb-border-subtle);color:var(--wb-color-text-primary)}',
      '.wbs-sg-icon.primary:hover{background:var(--wb-bg-hover)}',
      '.wbs-sg-icon.wbs-sg-add{display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:0 0 auto;width:auto;padding:0 7px;font:inherit;font-size:11px;white-space:nowrap}',
      '.wbs-sg-icon.danger,.wbs-sg-icon[data-sg-delete]:hover{color:var(--wb-color-text-error,#dc2626)}',
      '.wbs-sg-members-head{font-size:11px;font-weight:600;color:var(--wb-icon-secondary);padding:9px 5px 4px}',
      '.wbs-sg-members{display:flex;flex-direction:column}',
      '.wbs-sg-directory{min-width:0;padding:3px 0}',
      '.wbs-sg-directory+.wbs-sg-directory{border-top:1px solid var(--wb-border-subtle)}',
      '.wbs-sg-member{display:flex;align-items:center;gap:7px;padding:4px 5px;border-radius:6px;font-size:12px;font-weight:500;color:var(--wb-color-text-primary);cursor:pointer;min-width:0}',
      '.wbs-sg-member:has(input:checked){background:var(--wb-bg-tertiary)}',
      '.wbs-sg-member:hover{background:var(--wb-bg-hover,#f4f4f4)}',
      '.wbs-sg-member input{width:14px;height:14px;flex:0 0 14px;margin:0;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
      '.wbs-sg-member-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left}',
      '.wbs-sg-member.invalid .wbs-sg-member-path{opacity:.6}',
      '.wbs-sg-session-titles{list-style:none;margin:1px 5px 2px 12px;padding:0 0 0 13px;border-inline-start:1px solid var(--wb-border-subtle);font-size:11px;line-height:1.5;color:var(--wb-color-text-secondary);overflow-wrap:anywhere}',
      '.wbs-sg-session-more{margin:1px 5px 2px 26px;font-size:11px;color:var(--wb-color-text-secondary)}',
      '.wbs-sg-session-more summary{width:fit-content;cursor:pointer}',
      '.wbs-sg-session-more .wbs-sg-session-titles{margin-inline-start:0;padding-inline-start:8px}',
      '.wbs-sg-invalid{flex:0 0 auto;padding:0 5px;border-radius:5px;background:var(--wb-bg-tertiary,rgba(127,127,127,.14));color:var(--wb-color-text-secondary,inherit);font-size:10px}',
      '.wbs-sg-hint{padding:14px 4px;color:var(--wb-color-text-secondary,#666);font-size:12px;overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
      '.wbs-sg-create-dialog{width:min(340px,92%);box-sizing:border-box}',
      '.wbs-sg-create-label{display:block;margin-bottom:5px;font-size:11px;color:var(--wb-color-text-secondary)}',
      '.wbs-sg-create{display:flex;align-items:center;gap:6px}',
      '.wbs-sg-new{flex:1 1 auto;min-width:0;padding:6px 8px;border:1px solid var(--wb-border-subtle,#ddd);border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:12px}',
    ].join('');
    (doc.head || doc.documentElement).appendChild(styleEl);
  }

  function start() {
    readStore();
    injectStyle();
    ensureBar();
    observe();
    refreshMaps();
    mountTimer = setInterval(function () {
      if (disposed || doc.visibilityState !== 'visible') return;
      var now = Date.now();
      if (now - mountLastAt < wbsLitePollGap(1000)) return;
      mountLastAt = now;
      ensureBar();
      observe();
    }, 1000);
    // 分组条会被 React 重建，事件挂在 document 上按节点判断
    doc.addEventListener('click', onDocClick, true);
    doc.addEventListener('pointerdown', onDocPointerDown, true);
    doc.addEventListener('pointerup', onDocPointerUp, true);
    // 会话变化（新建/切换账号）后重新取映射，30 秒一次足够
    refreshTimer = setInterval(function () {
      if (doc.visibilityState !== 'visible') return;
      var now = Date.now();
      if (now - refreshLastAt < wbsLitePollGap(30000)) return;
      refreshLastAt = now;
      refreshMaps();
    }, 30000);
    var onVis = function () { if (doc.visibilityState === 'visible') { ensureBar(); observe(); } };
    doc.addEventListener('visibilitychange', onVis);
    return function teardownVisibility() { doc.removeEventListener('visibilitychange', onVis); };
  }

  function onDocClick(event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var session = target.closest('.wbs-sg-indexed [data-sg-session]');
    if (session && indexedList && indexedList.contains(session)) {
      event.preventDefault();
      event.stopPropagation();
      options.openSession(session.getAttribute('data-sg-session'));
      return;
    }
    if (!target.closest('.wbs-sg-bar')) return;
    // 键盘触发的 click（detail=0）没有 pointer 序列；指针序列刚处理过就跳过，避免重复执行
    if (event.detail === 0 || Date.now() - lastPointerAt > 400) onBarClick(event);
  }

  // 按下时记住点的是哪个 chip：宿重重渲染会把 chip 节点整个换掉，
  // 这时 mouseup 落在新节点上，click 根本不会派发 —— 表现为「点了没反应」。
  function onDocPointerDown(event) {
    var target = event.target;
    if (!target || !target.closest || !target.closest('.wbs-sg-bar')) { pendingTap = null; return; }
    var chip = target.closest('[data-sg-select]');
    if (chip) { pendingTap = { id: chip.getAttribute('data-sg-select'), x: event.clientX, y: event.clientY }; return; }
    if (target.closest('[data-sg-manage]')) { pendingTap = { manage: true, x: event.clientX, y: event.clientY }; return; }
    pendingTap = null;
  }

  function onDocPointerUp(event) {
    var tap = pendingTap;
    pendingTap = null;
    if (!tap) return;
    // 拖动（滑开超过 6px）或松手时已经离开分组条，都不算点击
    if (Math.abs(event.clientX - tap.x) > 6 || Math.abs(event.clientY - tap.y) > 6) return;
    var bar = barEl && barEl.isConnected ? barEl : null;
    if (!bar) return;
    var box = bar.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) return;
    lastPointerAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    if (tap.manage) openModal();
    else selectGroup(tap.id);
  }

  function destroy() {
    disposed = true;
    if (applyTimer) { clearTimeout(applyTimer); applyTimer = null; }
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (mountTimer) { clearInterval(mountTimer); mountTimer = null; }
    if (observer) { observer.disconnect(); observer = null; }
    doc.removeEventListener('click', onDocClick, true);
    doc.removeEventListener('pointerdown', onDocPointerDown, true);
    doc.removeEventListener('pointerup', onDocPointerUp, true);
    pendingTap = null;
    clearHidden();
    closeModal();
    renderIndexed([]);
    if (barEl) { barEl.remove(); barEl = null; }
    if (styleEl) { styleEl.remove(); styleEl = null; }
  }

  return { start: start, destroy: destroy, apply: apply, openManage: openModal };
}

function createBuildLifecycle() {
  var active = true;
  var disposers = [];

  function registerDisposer(fn) {
    if (typeof fn !== 'function') return fn;
    if (!active) {
      try { fn(); } catch (e) {}
      return fn;
    }
    disposers.push(fn);
    return fn;
  }

  function destroy() {
    if (!active) return;
    active = false;
    var pending = disposers;
    disposers = [];
    for (var i = 0; i < pending.length; i++) {
      try { pending[i](); } catch (e) {}
    }
  }

  return {
    registerDisposer: registerDisposer,
    destroy: destroy,
    alive: function () { return active; },
  };
}

// 单击与五连击共享一个等待窗口，避免打开官网打断调试手势。
