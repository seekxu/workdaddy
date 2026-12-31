'use strict';
// 连接图交互行为锁：运行 inject.js 真实连接图源码，DOM/Canvas/网络用可观察替身。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), test = require('node:test'), vm = require('node:vm');
const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
function sliceBetween(from, to) { const start = injectSource.indexOf(from), end = injectSource.indexOf(to, start + 1); assert.ok(start >= 0 && end > start, `源码切片失败: ${from}`); return injectSource.slice(start, end); }
function loadTranslator() {
  const start = injectSource.indexOf('  var WBS_I18N_EN = {'), end = injectSource.indexOf('  function wbsIsBuiltinAutomation', start);
  assert.ok(start >= 0 && end > start, 'i18n 源码切片失败');
  const context = { navigator: { language: 'en' }, localStorage: { getItem: () => null, setItem() {} }, console };
  vm.runInNewContext(injectSource.slice(start, end) + '\nthis.__dict = WBS_I18N_EN;\nthis.__tr = wbsTranslateString;', context, { filename: 'inject-i18n.js' });
  return { dict: context.__dict, tr: context.__tr };
}
const i18n = loadTranslator(), CJK_RE = /[\u4e00-\u9fff]/;
const edgeId = (kind, key, owner, uid) => [kind || 'session', key || '', owner || '', uid == null ? '' : uid].join('\u0001');
const makeEdge = (kind, key, owner, uid, y0, y1, color, extra) => Object.assign({ id: edgeId(kind, key, owner, uid), kind, key, owner, uid, cwd: 'E:\\proj', label: key, color: color || '#336699', y0, y1 }, extra || {});
function graphModel() {
  const nodes = [
    { kind: 'workspace', key: 'ws1', owner: 'u1', cwd: 'E:\\proj', label: '项目一', uids: ['a'], y: 10, h: 28, group: 'ws1', sessions: 1 }, { kind: 'session', key: 's1', owner: 'u1', cwd: 'E:\\proj', label: '会话一', uids: ['a', 'b'], y: 40, h: 24, group: 'ws1' },
    { kind: 'session', key: 's2', owner: 'u1', cwd: 'E:\\proj', label: '会话二', uids: ['b'], y: 90, h: 24, group: 'ws1' }, { kind: 'account', key: 'a', uid: 'a', label: '账号A', y: 16, h: 28, color: '#1e75c7' }, { kind: 'account', key: 'b', uid: 'b', label: '账号B', y: 52, h: 28, color: '#068673' },
  ];
  const nodeByKey = {}; nodes.forEach((n) => { nodeByKey[n.kind + ':' + n.key] = n; });
  return { nodes, nodeByKey, nodeW: 200, accX: 600, width: 900, height: 600, accY: { a: 16, b: 52 }, allY: 88, showAll: true, accColor: { a: '#1e75c7', b: '#068673', all: '#4f5fa3' }, edgeHits: [], edgeTotal: 3, groups: [], accounts: [{ uid: 'a' }, { uid: 'b' }], order: ['workspace:ws1', 'session:s1', 'session:s2', 'account:a', 'account:b'], targetOrder: ['workspace:ws1', 'session:s1', 'session:s2'], accOrder: ['account:a', 'account:b'],
    edges: [makeEdge('session', 's1', 'u1', 'a', 52, 30, '#1e75c7'), makeEdge('session', 's1', 'u1', 'b', 52, 66, '#068673'), makeEdge('session', 's2', 'u1', 'b', 102, 66, '#7b2ff7'), makeEdge('session', 's2', 'u1', 'hidden', 102, 66, '#999999', { hidden: true })],
    layer: { nodeRelated: () => true, nodeVisible: () => true, accountVisible: () => true, allVisible: () => true } };
}
function el(extra) {
  const attrs = {}, listeners = {}, classes = new Set();
  const node = { hidden: false, disabled: false, style: {}, innerHTML: '', textContent: '', value: '', id: '', offsetWidth: 220, offsetHeight: 40, isConnected: true,
    classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n), contains: (n) => classes.has(n), toggle(n, force) { const on = force === undefined ? !classes.has(n) : !!force; if (on) classes.add(n); else classes.delete(n); return on; } },
    addEventListener(type, fn, opts) { (listeners[type] = listeners[type] || []).push({ fn, capture: opts === true || !!(opts && opts.capture) }); }, removeEventListener() {},
    setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => (k in attrs ? attrs[k] : null), hasAttribute: (k) => k in attrs, removeAttribute(k) { delete attrs[k]; },
    closest: () => null, querySelector: () => null, querySelectorAll: () => [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 600, right: 900, bottom: 600 }), focus() {}, appendChild() {}, remove() {}, contains: () => false, __attrs: attrs, __listeners: listeners };
  return Object.assign(node, extra || {});
}
function emit(node, type, ev) {
  const list = (node.__listeners[type] || []).slice(); let immediate = false, calls = 0;
  ev.stopPropagation = () => { ev.__stopped = true; }; ev.stopImmediatePropagation = () => { immediate = true; ev.__stopped = true; };
  for (const item of list.filter((x) => x.capture).concat(list.filter((x) => !x.capture))) { if (immediate) break; item.fn(ev); calls += 1; } return calls;
}
function makeSandbox(opts = {}) {
  const state = { readOnly: !!opts.readOnly, lang: opts.lang || 'zh' }, storage = {}, winListeners = {}, timers = new Map(), intervals = new Map(), rafs = new Map();
  let seq = 0;
  const calls = { renderConnGraph: 0, renderSessions: 0, loadSyncSettings: 0, api: [], loadSessions: 0, toast: [], submit: [], paintConnEdges: 0, refreshVisual: 0, buildModel: 0, deleteSelected: 0 }, later = (map, fn, ms) => { const id = ++seq; map.set(id, { fn, ms }); return id; };
  const marqueeEl = el({ hidden: true }), confirmEl = el({ hidden: true }), selBarEl = el({ hidden: true }), tipEl = el({ hidden: true }), zoomEl = el({ textContent: '100%' }), roEl = el({ hidden: true }), hintHead = el(), hintSep = el(), hintTail = el(), footEl = el(), svgEl = el(), worldEl = el(), strokes = [];
  const ctx = { lineCap: '', lineJoin: '', lineWidth: 1, strokeStyle: '', globalAlpha: 1, __strokes: strokes, setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, bezierCurveTo() {}, setLineDash() {}, isPointInStroke: () => false, stroke() { strokes.push({ style: ctx.strokeStyle, width: ctx.lineWidth }); } };
  const edgesEl = el({ clientWidth: 900, clientHeight: 600, getContext: () => ctx }), nodeEls = opts.nodeEls || [];
  let ensureEls;
  const canvas = el({ clientWidth: 900, clientHeight: 600, querySelector: (sel) => ({ '.wbs-conn-edges': edgesEl, '.wbs-conn-svg': svgEl, '.wbs-conn-world': worldEl }[sel] || ensureEls[sel] || null), querySelectorAll: (sel) => (sel === '.wbs-conn-node' ? nodeEls : []) });
  const store = {}, byId = { 'wbs-conn-canvas': canvas, 'wbs-conn-edges': edgesEl, 'wbs-conn-tip': tipEl, 'wbs-conn-zoom': zoomEl };
  ensureEls = { '#wbs-conn-x': el(), '#wbs-conn-canvas': canvas, '#wbs-conn-fit': el(), '#wbs-conn-search': el({ value: '' }), '#wbs-conn-search-clear': el(), '#wbs-conn-layers-list': el(), '#wbs-conn-layers-accounts': el(), '#wbs-conn-foot': footEl, '#wbs-conn-selbar': selBarEl, '#wbs-conn-confirm': confirmEl, '#wbs-conn-ro': roEl, '#wbs-conn-hint-text': hintHead, '#wbs-conn-hint-sep': hintSep, '#wbs-conn-hint-text2': hintTail, '#wbs-conn-zoom': zoomEl, '#wbs-conn-tip': tipEl, '#wbs-conn-marquee': marqueeEl };
  const doc = { hidden: false, documentElement: el(),
    body: el({ appendChild(child) { if (child) { if (child.id) store[child.id] = child; child.parentNode = doc.body; } return child; }, getAttribute: () => null }),
    getElementById: (id) => store[id] || byId[id] || null,
    createElement(tag) { const node = el(); node.tagName = String(tag || 'div').toUpperCase(); node.querySelector = (sel) => ensureEls[sel] || null; node.appendChild = (child) => { if (child) { if (child.id) store[child.id] = child; child.parentNode = node; } return child; }; node.insertBefore = node.appendChild; return node; },
    createElementNS: (ns, tag) => doc.createElement(tag), querySelector: () => null };
  const win = { addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); }, removeEventListener() {}, devicePixelRatio: 1, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem(k, v) { storage[k] = String(v); }, removeItem(k) { delete storage[k]; } } };
  const sandbox = { console, window: win, document: doc, navigator: { language: 'zh' }, localStorage: win.localStorage,
    setTimeout: (fn, ms) => later(timers, fn, ms), clearTimeout: (id) => timers.delete(id), setInterval: (fn, ms) => later(intervals, fn, ms), clearInterval: (id) => intervals.delete(id),
    requestAnimationFrame: (fn) => later(rafs, fn, 0), cancelAnimationFrame: (id) => rafs.delete(id), setBuildTimeout: (fn, ms) => later(timers, fn, ms), setBuildInterval: (fn, ms) => later(intervals, fn, ms),
    PROFILE_ID: 'test-profile', root: {}, esc: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), escAttr: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;'),
    sessTr: (v) => i18n.tr(v, state.lang), toast: (message, isErr) => calls.toast.push({ message, isErr: !!isErr }), sessionsState: { list: opts.list || [], syncSettings: opts.syncSettings || {}, syncSettingsAt: 99, uid: 'u1' },
    renderSessions: () => { calls.renderSessions += 1; }, loadSyncSettings: () => { calls.loadSyncSettings += 1; return Promise.resolve({ ok: true }); }, api: (url) => { calls.api.push(String(url || '')); return Promise.resolve({ ok: true }); }, renderSyncSettings() {},
    loadSessions: () => { calls.loadSessions += 1; return Promise.resolve({ ok: true }); }, refreshSessionsSilently() {}, renderConnGraph: () => { calls.renderConnGraph += 1; },
    submitSessConnection(ctxObj, enabled, uids, reqOpts) { calls.submit.push({ ctx: Object.assign({}, ctxObj), enabled, uids: Array.isArray(uids) ? Array.from(uids) : uids, quiet: !!(reqOpts && reqOpts.quiet) }); return Promise.resolve(true); },
    syncSettingsAccounts: () => opts.accounts || [{ uid: 'a' }, { uid: 'b' }], syncSettingsFingerprint: () => opts.fingerprint || 'fp', syncDefaultTargetUids: () => (opts.defaultUids === undefined ? ['a', 'b'] : opts.defaultUids),
    resolveAccountLabel: (account, fallback) => fallback || String((account && account.uid) || ''), canonicalWorkspaceUI: (cwd) => String(cwd || ''), shortWs: (cwd) => String(cwd || ''),
    isTaskSessionRecordUI: (s) => Number(s && s.is_playground) === 1, isSharedPoolEnabledUI: () => !!state.readOnly, Path2D: function Path2D() { this.moveTo = () => {}; this.bezierCurveTo = () => {}; }, MutationObserver: undefined, ResizeObserver: undefined };
  const helperStart = injectSource.indexOf('function panelThemeDarkFromMarkers(');
  const helperEnd = injectSource.indexOf('\nif (typeof module !==', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, '连接图颜色主题 helper 源码切片失败');
  vm.runInNewContext(injectSource.slice(helperStart, helperEnd) + '\n' + sliceBetween('/* ---------- 连接图：一个大窗口', '    function wireSessPop() {'), sandbox, { filename: 'inject-conn-graph.js' });
  const real = {};
  ['renderConnGraph', 'paintConnEdges', 'connRefreshSelectionVisual', 'connBuildModel', 'connGraphDisconnectSelected', 'connGraphClick', 'connRenderSelBar', 'connPruneSelections', 'connGraphHitEdge'].forEach((name) => { real[name] = sandbox[name]; });
  sandbox.__real = real; sandbox.connGraphReadOnly = () => !!state.readOnly; sandbox.connGraphUidLabel = (uid) => (uid === 'all' ? i18n.tr('全部账号', state.lang) : '账号' + uid);
  sandbox.renderConnGraph = () => { calls.renderConnGraph += 1; }; sandbox.paintConnEdges = () => { calls.paintConnEdges += 1; };
  sandbox.connRefreshSelectionVisual = function () { calls.refreshVisual += 1; return real.connRefreshSelectionVisual.apply(this, arguments); };
  sandbox.connBuildModel = function () { calls.buildModel += 1; return real.connBuildModel.apply(this, arguments); };
  sandbox.connDeleteSelected = () => { calls.deleteSelected += 1; }; sandbox.connGraphHitEdge = () => null;
  Object.assign(sandbox, { __state: state, __calls: calls, __timers: timers, __intervals: intervals, __winEmit: (type, ev) => { (winListeners[type] || []).slice().forEach((fn) => fn(ev)); }, __canvasEmit: (type, ev) => emit(canvas, type, ev),
    __dom: { canvas, edgesEl, ctx, strokes, marqueeEl, confirmEl, selBarEl, tipEl, zoomEl, roEl, hintHead, hintSep, hintTail, footEl, svgEl, worldEl, ensureEls },
    __flushTimers: () => { Array.from(timers.keys()).forEach((id) => { const item = timers.get(id); if (!item) return; timers.delete(id); item.fn(); }); } });
  return sandbox;
}
const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await Promise.resolve(); await new Promise((resolve) => setImmediate(resolve)); };
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
const pointer = (extra) => Object.assign({ pointerId: 1, clientX: 0, clientY: 0, button: 0, cancelable: true, ctrlKey: false, metaKey: false, shiftKey: false, target: el(), preventDefault() { this.__prevented = (this.__prevented || 0) + 1; } }, extra || {});
const clickEvent = (extra) => Object.assign({ target: el(), ctrlKey: false, metaKey: false, shiftKey: false }, extra || {});
function startDrag(sb, o = {}) {
  const id = o.pointerId || 1;
  sb.__canvasEmit('pointerdown', pointer({ button: 0, pointerId: id, clientX: o.fromX === undefined ? 30 : o.fromX, clientY: o.fromY === undefined ? 45 : o.fromY, ...(o.down || {}) }));
  const move = pointer({ button: 0, pointerId: id, clientX: o.toX === undefined ? 70 : o.toX, clientY: o.toY === undefined ? 50 : o.toY }); sb.__winEmit('pointermove', move); return move;
}
const endDrag = (sb, id, x = 70, y = 50) => sb.__winEmit('pointerup', pointer({ pointerId: id || 1, clientX: x, clientY: y }));
function maskKey(sb, key, target = { tagName: 'DIV' }, extra) {
  const mask = sb.document.getElementById('wbs-conn-graph'), ev = Object.assign({ key, target, repeat: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, preventDefault() { this.__prevented = true; }, stopPropagation() { this.__stopped = true; } }, extra || {});
  assert.ok(mask && mask.__listeners.keydown && mask.__listeners.keydown.length, 'mask keydown 未挂载'); mask.__listeners.keydown[0].fn(ev); return ev;
}
const nodeTarget = (kind, attrs) => { const map = Object.assign({ 'data-conn-kind': kind }, attrs || {}); const node = { getAttribute: (name) => (name in map ? map[name] : null), closest: (sel) => (sel === '[data-conn-kind]' ? node : null) }; return node; };

test('左键框选与右键平移互斥：4px 阈值、实时预览、拖动后吞 click', () => {
  const sb = makeSandbox(); sb.connModel = graphModel(); sb.connView = { x: 10, y: 20, k: 1 }; sb.connGraphOpen = () => true; sb.wireConnGraphViewport(sb.__dom.canvas);
  let clicks = 0; sb.__dom.canvas.addEventListener('click', () => { clicks += 1; });
  sb.__canvasEmit('pointerdown', pointer({ button: 0, clientX: 40, clientY: 70 })); assert.ok(sb.connPress && sb.connPan === null, '左键不平移');
  sb.__winEmit('pointermove', pointer({ clientX: 42, clientY: 71 })); assert.ok(sb.connPress && sb.connMarquee === null, '未超 4px 不框选'); sb.__winEmit('pointermove', pointer({ clientX: 190, clientY: 90 }));
  assert.ok(sb.connMarquee && sb.connPan === null); assert.deepEqual([sb.connView.x, sb.connView.y], [10, 20], '框选不移动视图'); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s1']);
  assert.equal(sb.__calls.renderConnGraph, 0, '预览不重建整图'); assert.equal(sb.__dom.marqueeEl.hidden, false);
  sb.__winEmit('pointerup', pointer({ clientX: 190, clientY: 90 })); assert.equal(sb.connMarquee, null); assert.equal(sb.__calls.renderConnGraph, 1);
  const swallowed = pointer({ target: sb.__dom.canvas }); sb.__canvasEmit('click', swallowed); assert.equal(swallowed.__stopped, true); assert.equal(clicks, 0);
  sb.__canvasEmit('click', pointer({ target: sb.__dom.canvas })); assert.equal(clicks, 1, '下一次正常点击不被吞');
  sb.__canvasEmit('pointerdown', pointer({ button: 2, pointerId: 2, clientX: 100, clientY: 100 })); sb.__winEmit('pointerup', pointer({ pointerId: 2, clientX: 100, clientY: 100 })); const tap = pointer({ target: sb.__dom.canvas }); sb.__canvasEmit('click', tap); assert.equal(tap.__stopped, undefined, '右键轻点不吞 click'); assert.equal(clicks, 2);
  sb.__canvasEmit('pointerdown', pointer({ button: 2, pointerId: 3, clientX: 100, clientY: 100 })); sb.__winEmit('pointermove', pointer({ pointerId: 3, clientX: 103, clientY: 102 }));
  assert.equal(sb.connPan.moved, false, '未超 4px 不平移'); assert.deepEqual([sb.connView.x, sb.connView.y], [10, 20]);
  sb.__winEmit('pointermove', pointer({ pointerId: 3, clientX: 120, clientY: 110 })); assert.equal(sb.connPan.moved, true); assert.deepEqual([sb.connView.x, sb.connView.y], [30, 30]);
  sb.__winEmit('pointerup', pointer({ pointerId: 3, clientX: 120, clientY: 110 })); const panClick = pointer({ target: sb.__dom.canvas }); sb.__canvasEmit('click', panClick); assert.equal(panClick.__stopped, true); assert.equal(clicks, 2);
  startDrag(sb, { pointerId: 4 }); assert.ok(sb.connMarquee); sb.__canvasEmit('pointerdown', pointer({ button: 2, pointerId: 5, clientX: 10, clientY: 10 })); assert.equal(sb.connPan, null, '框选进行中忽略右键'); endDrag(sb, 4); sb.connEdgeBusy = true; sb.__canvasEmit('pointerdown', pointer({ button: 0, pointerId: 6, clientX: 30, clientY: 45 })); assert.equal(sb.connPress, null, '忙时禁止左键手势');
});

test('框选几何：节点正面积相交、账号排除、Bezier 曲线命中、缩放平移与隐藏节点', () => {
  const sb = makeSandbox(); sb.connModel = graphModel();
  assert.deepEqual(Array.from(sb.connMarqueeHitGraph(20, 42, 100, 60).nodes), ['session:s1']);
  assert.equal(Array.from(sb.connMarqueeHitGraph(216, 42, 240, 60).nodes).includes('session:s1'), false, '仅贴边不算相交');
  assert.deepEqual(Array.from(sb.connMarqueeHitGraph(600, 10, 780, 60).nodes), [], '账号节点不参与框选'); assert.deepEqual(Array.from(sb.connMarqueeHitGraph(20, 12, 80, 30).nodes), ['workspace:ws1']);
  const onCurve = Array.from(sb.connMarqueeHitGraph(429, 78, 443, 90).edges); assert.deepEqual(onCurve, [edgeId('session', 's2', 'u1', 'b')], '按真实 Bezier 曲线命中'); assert.equal(onCurve.includes(edgeId('session', 's2', 'u1', 'hidden')), false, '隐藏线条不命中');
  assert.deepEqual(Array.from(sb.connMarqueeHitGraph(224, 66, 236, 74).edges), [], '只在外接矩形内不命中');
  sb.connView = { x: 20, y: 30, k: 2 }; sb.connMarquee = { id: 11, rect: { left: 0, top: 0, width: 900, height: 600 }, startX: 380, startY: 150, lastSx: 380, lastSy: 150, additive: false, baseFocus: [], baseEdges: [], snapshot: sb.connGraphSelectionSnapshot(), lastSig: '' };
  sb.connMarqueeUpdate({ clientX: 60, clientY: 114, preventDefault() {} }); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s1'], '反向拖动按视图变换命中'); assert.deepEqual([sb.__dom.marqueeEl.style.left, sb.__dom.marqueeEl.style.top, sb.__dom.marqueeEl.style.width, sb.__dom.marqueeEl.style.height], ['60px', '114px', '320px', '36px']);
  sb.connView = { x: 0, y: 0, k: 1 }; sb.connFocusSet([]); sb.connMarquee.lastSig = ''; sb.connMarqueeUpdate({ clientX: 60, clientY: 114, preventDefault() {} }); assert.deepEqual(Array.from(sb.connFocusIds()), [], '未变换坐标时相同屏幕框不会命中'); sb.connMarquee = null;
  const hidden = makeSandbox({ list: [{ id: 's1', title: '会话一', cwd: 'E:\\proj', user_id: 'u1' }, { id: 's2', title: '会话二', cwd: 'E:\\proj', user_id: 'u1' }], accounts: [{ uid: 'a' }, { uid: 'b' }] });
  hidden.readConnLayerState().hidden = { 'session:s1': true }; const model = hidden.__real.connBuildModel.call(hidden); hidden.connModel = model; assert.equal(model.nodes.some((n) => n.kind === 'session' && n.key === 's1'), false, '隐藏会话不进入模型');
  const s2 = model.nodes.find((n) => n.kind === 'session' && n.key === 's2'), hiddenHit = Array.from(hidden.connMarqueeHitGraph(0, s2.y - 1, 900, s2.y + s2.h + 1).nodes); assert.equal(hiddenHit.includes('session:s1'), false); assert.ok(hiddenHit.includes('session:s2'));
  const tasks = makeSandbox({ list: [{ id: 'task-1', title: '更新内容', cwd: '', is_playground: 1, user_id: 'u1', last_activity_at: 2 }, { id: 'task-2', title: '任务二', cwd: 'E:\\ignored', is_playground: 1, user_id: 'u1', last_activity_at: 1 }, { id: 'sess-1', title: '普通会话', cwd: 'E:\\proj', is_playground: 0, user_id: 'u1', last_activity_at: 3 }], accounts: [{ uid: 'a' }, { uid: 'b' }] });
  const taskModel = tasks.__real.connBuildModel.call(tasks); tasks.connModel = taskModel;
  const taskGroup = taskModel.nodes.find((n) => n.kind === 'task' && n.key === '__TASKS__');
  assert.ok(taskGroup, '任务会话应生成任务组节点而不是被过滤掉');
  assert.equal(taskGroup.sessions, 2);
  assert.deepEqual(Array.from(taskGroup.ids), ['task-1', 'task-2']);
  assert.deepEqual(Array.from(taskModel.nodes.filter((n) => n.kind === 'session' && n.group === '__TASKS__')).map((n) => n.key).sort(), ['task-1', 'task-2']);
  assert.equal(taskModel.nodes.filter((n) => n.kind === 'session' && n.key === 'sess-1').length, 1);
  assert.equal(taskModel.edges.filter((e) => e.key === 'task-1').length, 2, '任务会话继承默认同步账号并画出连线');
  assert.ok(taskModel.order.includes('task:__TASKS__'));
});

test('框选提交：替换清账号与待确认，空框清空，追加剔除账号并保留原选择', () => {
  const nodeEls = [el({ getAttribute: (k) => (k === 'data-conn-kind' ? 'session' : k === 'data-conn-key' ? 's1' : null) }), el({ getAttribute: (k) => (k === 'data-conn-kind' ? 'session' : k === 'data-conn-key' ? 's2' : null) }), el({ getAttribute: (k) => (k === 'data-conn-kind' ? 'account' : k === 'data-conn-key' ? 'a' : null) })];
  const sb = makeSandbox({ nodeEls }); sb.connModel = graphModel(); sb.connGraphOpen = () => true; sb.wireConnGraphViewport(sb.__dom.canvas);
  sb.connFocusSet(['session:s2', 'account:a']); sb.connEdgeSel.push(edgeId('session', 's2', 'u1', 'hidden')); sb.connGraphPicked = { mode: 'session', key: 's2' }; sb.connGraphPending = { action: 'link', uids: ['a'] }; sb.connGraphSelAnchor = 1; sb.connGraphAccAnchor = 0; sb.connConfirmBox = { w: 200, h: 40 };
  startDrag(sb, { fromX: 30, fromY: 45, toX: 180, toY: 60 }); assert.ok(sb.connMarquee); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s1']); assert.equal(sb.connEdgeSel.length, 0); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null);
  assert.equal(sb.__calls.renderConnGraph, 0, '预览不重建整图'); assert.equal(nodeEls[0].classList.contains('is-picked'), true, '预览直接切节点高亮类'); assert.equal(nodeEls[1].classList.contains('is-picked'), false); endDrag(sb, 1, 180, 60); assert.equal(sb.__calls.renderConnGraph, 1); assert.equal(sb.connGraphSelAnchor, -1); assert.equal(sb.connGraphAccAnchor, -1);
  sb.connFocusSet(['session:s1']); sb.connEdgeSel.push(edgeId('session', 's1', 'u1', 'a')); startDrag(sb, { fromX: 20, fromY: 250, toX: 40, toY: 260 }); assert.deepEqual(Array.from(sb.connFocusIds()), [], '普通空框清空节点'); assert.equal(sb.connEdgeSel.length, 0, '普通空框清空线条'); endDrag(sb, 1, 40, 260);
  ['ctrlKey', 'shiftKey', 'metaKey'].forEach((mod) => {
    const s = makeSandbox(); s.connModel = graphModel(); s.wireConnGraphViewport(s.__dom.canvas); s.connFocusSet(['session:s1', 'account:a']);
    const baseEdge = edgeId('session', 's1', 'u1', 'a'); s.connEdgeSel.push(baseEdge); startDrag(s, { fromX: 20, fromY: 90, toX: 450, toY: 112, down: { [mod]: true } });
    const focus = s.connFocusIds(); assert.ok(focus.includes('session:s1') && focus.includes('session:s2'), mod + ' 并集保留并并入节点'); assert.equal(focus.includes('account:a'), false, mod + ' 追加剔除账号'); assert.ok(s.connEdgeSel.includes(baseEdge) && s.connEdgeSel.includes(edgeId('session', 's2', 'u1', 'b')), mod + ' 线条并集'); endDrag(s, 1, 450, 112);
  });
});

test('框选取消：pointercancel 与 Esc 恢复原选择，Esc 同时取消平移', () => {
  const sb = makeSandbox(); sb.connModel = graphModel(); sb.ensureConnGraph(); sb.wireConnGraphViewport(sb.__dom.canvas);
  const oldEdge = edgeId('session', 's2', 'u1', 'b'), picked = { mode: 'session', key: 's2' }, pending = { action: 'link', uids: ['b'] };
  sb.connFocusSet(['session:s2', 'account:a']); sb.connEdgeSel.push(oldEdge); sb.connGraphPicked = picked; sb.connGraphPending = pending; sb.connLayerSelAnchor = 3; sb.connGraphSelAnchor = 2; sb.connGraphAccAnchor = 1; sb.connConfirmBox = { w: 180, h: 42 };
  startDrag(sb, { fromX: 30, fromY: 45, toX: 100, toY: 60 }); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s1']); sb.__winEmit('pointercancel', pointer({ pointerId: 1 }));
  assert.equal(sb.connMarquee, null); assert.equal(sb.__dom.marqueeEl.hidden, true); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s2', 'account:a']); assert.deepEqual(Array.from(sb.connEdgeSel), [oldEdge]); assert.deepEqual(sb.connGraphPicked, picked); assert.deepEqual(sb.connGraphPending, pending); assert.equal(sb.connLayerSelAnchor, 3); assert.equal(sb.connConfirmBox.w, 180);
  sb.connView = { x: 10, y: 20, k: 1 }; startDrag(sb, { fromX: 40, fromY: 70, toX: 110, toY: 80 });
  const esc1 = maskKey(sb, 'Escape'); assert.equal(esc1.__prevented, true); assert.equal(sb.connMarquee, null, 'Esc 取消框选'); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s2', 'account:a']); endDrag(sb, 1);
  sb.__canvasEmit('pointerdown', pointer({ button: 2, pointerId: 7, clientX: 100, clientY: 100 })); sb.__winEmit('pointermove', pointer({ pointerId: 7, clientX: 140, clientY: 130 })); assert.equal(sb.connPan.moved, true);
  const esc2 = maskKey(sb, 'Escape'); assert.equal(esc2.__prevented, true); assert.equal(sb.connPan, null); assert.deepEqual([sb.connView.x, sb.connView.y], [10, 20], 'Esc 恢复平移前视图');
});

test('点线选择：替换、修饰键切换、点空白与点节点清线、只读只查看', () => {
  const sb = makeSandbox(); const model = graphModel(); sb.connModel = model; const [A, B] = model.edges;
  let current = A; sb.connGraphHitEdge = () => current; sb.connFocusSet(['session:s1']); sb.connEdgeSel.push(B.id);
  sb.connGraphPicked = { mode: 'session', key: 's1' }; sb.connGraphPending = { action: 'link', uids: ['a'] }; sb.connGraphSelAnchor = 1; sb.connGraphAccAnchor = 2;
  sb.__real.connGraphClick.call(sb, clickEvent());
  assert.deepEqual(Array.from(sb.connEdgeSel), [A.id]); assert.deepEqual(Array.from(sb.connFocusIds()), []); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null); assert.equal(sb.connGraphSelAnchor, -1); assert.equal(sb.__calls.submit.length, 0, '点线不立即发请求');
  current = B; sb.__real.connGraphClick.call(sb, clickEvent({ ctrlKey: true })); assert.deepEqual(Array.from(sb.connEdgeSel), [A.id, B.id], 'Ctrl 加选');
  current = A; sb.__real.connGraphClick.call(sb, clickEvent({ shiftKey: true })); assert.deepEqual(Array.from(sb.connEdgeSel), [B.id], 'Shift 切换取消');
  current = B; sb.__real.connGraphClick.call(sb, clickEvent({ metaKey: true })); assert.deepEqual(Array.from(sb.connEdgeSel), [], 'Meta 切换取消');
  current = null; sb.connEdgeSel.push(A.id); sb.__real.connGraphClick.call(sb, clickEvent()); assert.equal(sb.connEdgeSel.length, 0, '点空白清空线条');
  sb.connEdgeSel.push(A.id); let hitCalls = 0; sb.connGraphHitEdge = () => { hitCalls += 1; return A; };
  sb.__real.connGraphClick.call(sb, clickEvent({ target: nodeTarget('session', { 'data-conn-key': 's1', 'data-conn-uids': 'a,b', 'data-conn-label': '会话一', 'data-conn-owner': 'u1', 'data-conn-cwd': 'E:\\proj' }) }));
  assert.equal(hitCalls, 0, '点在节点上不做线条命中'); assert.equal(sb.connEdgeSel.length, 0, '点节点清空线条'); assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s1']); assert.equal(sb.connGraphPicked.key, 's1');
  const ro = makeSandbox({ readOnly: true }); const roModel = graphModel(); ro.connModel = roModel; ro.connGraphHitEdge = () => roModel.edges[0]; ro.__real.connGraphClick.call(ro, clickEvent());
  assert.deepEqual(Array.from(ro.connEdgeSel), [roModel.edges[0].id], '只读仍可选线查看');
  const mask = el(), bar = el({ hidden: true }); mask.querySelector = (sel) => (sel === '#wbs-conn-selbar' ? bar : null);
  ro.__real.connRenderSelBar.call(ro, mask, ro.connSelTargetIds(), true); assert.equal(bar.hidden, false); assert.match(bar.innerHTML, /只读 不能改动/); assert.equal(/<button/.test(bar.innerHTML), false, '只读无按钮入口');
  ro.__real.connGraphDisconnectSelected.call(ro); assert.equal(ro.__calls.submit.length, 0, '只读不提交断开'); assert.deepEqual(Array.from(ro.connEdgeSel), [roModel.edges[0].id]);
});

test('批量断开：同目标多线聚合一次静默提交，全账号/删空与显式名单按规则结算', async () => {
  const sb = makeSandbox(); const model = graphModel(); sb.connModel = model; model.nodeByKey['session:s1'].uids = ['a', 'b', 'c'];
  model.edges = [makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111'), makeEdge('session', 's1', 'u1', 'b', 52, 66, '#222')]; sb.connEdgeSel.push(model.edges[0].id, model.edges[1].id); sb.connFocusSet(['session:s1']);
  sb.__real.connGraphDisconnectSelected.call(sb); assert.equal(sb.connEdgeBusy, true, '提交期间上忙锁'); assert.deepEqual(Array.from(sb.connFocusIds()), [], '提交瞬间清空同批节点');
  await settle(); assert.equal(sb.__calls.submit.length, 1, '同目标只提交一次'); const req = sb.__calls.submit[0];
  assert.deepEqual([req.ctx.mode, req.ctx.key, req.ctx.uid, req.enabled, req.quiet], ['session', 's1', 'u1', true, true]); assert.deepEqual(req.uids, ['c']);
  assert.equal(sb.connEdgeBusy, false); assert.equal(sb.connEdgeSel.length, 0); assert.equal(sb.sessionsState.syncSettingsAt, 0); assert.match(sb.__calls.toast[0].message, /已断开 2 条连接/); assert.equal(sb.__calls.toast[0].isErr, false);
  const cases = [
    { name: '全账号线整条断开', uids: null, edges: [makeEdge('session', 's1', 'u1', 'all', 52, 88)], sel: [0], enabled: false, expect: null },
    { name: '删空名单整条断开', uids: ['a', 'b'], edges: [makeEdge('session', 's1', 'u1', 'a', 52, 30), makeEdge('session', 's1', 'u1', 'b', 52, 66)], sel: [0, 1], enabled: false, expect: null },
    { name: '会话显式名单优先', uids: ['a', 'b', 'c'], edges: [makeEdge('session', 's1', 'u1', 'a', 52, 30)], sel: [0], enabled: true, expect: ['b'], syncSettings: { sessionLineages: { u1: { s1: 'lin-1' } }, sessionTargets: { 'lin-1': ['a', 'b'] } } },
    { name: '显式 null 保留其余账号', uids: ['a', 'b', 'c'], accounts: [{ uid: 'a' }, { uid: 'b' }, { uid: 'c' }], edges: [makeEdge('session', 's1', 'u1', 'a', 52, 30)], sel: [0], enabled: true, expect: ['b', 'c'], syncSettings: { sessionLineages: { u1: { s1: 'lin-2' } }, sessionTargets: { 'lin-2': null } } },
  ];
  for (const c of cases) {
    const s = makeSandbox({ accounts: c.accounts, syncSettings: c.syncSettings }); const m = graphModel(); s.connModel = m; m.nodeByKey['session:s1'].uids = c.uids; m.edges = c.edges; s.connEdgeSel.push(...c.sel.map((i) => c.edges[i].id));
    s.__real.connGraphDisconnectSelected.call(s); await settle();
    assert.equal(s.__calls.submit.length, 1, c.name); assert.equal(s.__calls.submit[0].enabled, c.enabled, c.name); assert.deepEqual(s.__calls.submit[0].uids, c.expect, c.name);
  }
});

test('批量断开：不同目标串行提交且工作区优先，部分失败保留失败线可重试', async () => {
  const sb = makeSandbox(); const model = graphModel(); sb.connModel = model;
  const wsEdge = makeEdge('workspace', 'ws1', 'u1', 'a', 24, 30, '#111'), sEdge = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#222');
  model.edges = [sEdge, wsEdge]; model.nodeByKey['workspace:ws1'].uids = ['a', 'b']; model.nodeByKey['session:s1'].uids = ['a', 'b']; sb.connEdgeSel.push(sEdge.id, wsEdge.id);
  const first = deferred(), requests = [];
  sb.submitSessConnection = (ctxObj, enabled, uids) => { requests.push({ ctx: Object.assign({}, ctxObj), uids: uids ? uids.slice() : uids }); return requests.length === 1 ? first.promise : Promise.resolve(null); };
  sb.__real.connGraphDisconnectSelected.call(sb); await settle(3);
  assert.equal(requests.length, 1, '同一时间只跑一个请求'); assert.deepEqual([requests[0].ctx.mode, requests[0].ctx.key], ['workspace', 'ws1']); assert.deepEqual(requests[0].uids, ['b']);
  first.resolve(true); await settle();
  assert.equal(requests.length, 2, '前一个完成后串行发下一个'); assert.deepEqual([requests[1].ctx.mode, requests[1].ctx.key], ['session', 's1']); assert.deepEqual(Array.from(sb.connEdgeSel), [sEdge.id], '失败目标保留选中');
  assert.equal(sb.__calls.toast[0].isErr, true); assert.match(sb.__calls.toast[0].message, /已断开 1 条连接 1 条失败/);
  const keys = []; sb.submitSessConnection = (ctxObj) => { keys.push(ctxObj.key); return Promise.resolve(true); }; sb.__real.connGraphDisconnectSelected.call(sb); await settle();
  assert.deepEqual(keys, ['s1'], '重试只发失败目标'); assert.equal(sb.connEdgeSel.length, 0); assert.match(sb.__calls.toast[1].message, /已断开 1 条连接/);
});

test('批量断开忙锁阻止重复提交，混合选择只断线不删会话', async () => {
  const sb = makeSandbox(); const model = graphModel(); sb.connModel = model;
  const e1 = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111'), e2 = makeEdge('session', 's1', 'u1', 'b', 52, 66, '#222');
  model.nodeByKey['session:s1'].uids = ['a', 'b']; model.edges = [e1, e2]; sb.connEdgeSel.push(e1.id, e2.id); sb.connFocusSet(['session:s1', 'session:s2']);
  sb.connGraphPicked = { mode: 'session', key: 's1' }; sb.connGraphPending = { action: 'link', uids: ['a'] }; sb.connGraphSelAnchor = 1;
  const gate = deferred(); let submits = 0; sb.submitSessConnection = () => { submits += 1; return gate.promise; }; sb.__real.connGraphDisconnectSelected.call(sb);
  assert.equal(sb.connEdgeBusy, true); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null); assert.equal(sb.connGraphSelAnchor, -1); assert.deepEqual(Array.from(sb.connFocusIds()), [], '提交瞬间清空节点，避免二次 Delete 误删会话');
  sb.__real.connGraphDisconnectSelected.call(sb); await settle(3); assert.equal(submits, 1, '忙锁期间重复断开不提交'); assert.equal(sb.__calls.deleteSelected, 0, '混合选择不走删除会话');
  gate.resolve(true); await settle(); assert.equal(sb.connEdgeSel.length, 0); assert.equal(sb.connEdgeBusy, false);
});

test('Delete：有线先断线，无线删节点；输入框、待确认、忙态与只读不触发', () => {
  const sb = makeSandbox(); sb.ensureConnGraph(); sb.connModel = graphModel(); const e1 = makeEdge('session', 's1', 'u1', 'a', 52, 30, '#111'); sb.connModel.edges = [e1];
  let disconnects = 0, deletes = 0; sb.connGraphDisconnectSelected = () => { disconnects += 1; }; sb.connDeleteSelected = () => { deletes += 1; };
  sb.connEdgeSel.push(e1.id); sb.connFocusSet(['session:s1']); assert.equal(maskKey(sb, 'Delete').__prevented, true); assert.equal(disconnects, 1); assert.equal(deletes, 0, '有线选中不走会话删除');
  sb.connEdgeSel.length = 0; sb.connFocusSet(['workspace:ws1']); assert.equal(maskKey(sb, 'Backspace').__prevented, true); assert.equal(deletes, 1, '无线选中才删除节点');
  disconnects = 0; deletes = 0; sb.connEdgeSel.push(e1.id); sb.connFocusSet(['session:s1']); assert.equal(maskKey(sb, 'Delete', { tagName: 'INPUT' }).__prevented, undefined);
  maskKey(sb, 'Delete', { tagName: 'DIV' }, { repeat: true }); sb.connGraphPending = { action: 'link', uids: ['a'] }; maskKey(sb, 'Delete'); sb.connGraphPending = null;
  sb.connEdgeBusy = true; assert.equal(maskKey(sb, 'Delete').__prevented, true, '忙态吞掉 Delete 防穿透'); sb.connEdgeBusy = false; sb.__state.readOnly = true; maskKey(sb, 'Delete'); assert.equal(disconnects, 0); assert.equal(deletes, 0);
});

test('selbar：单线、多线、混合、节点、只读、忙态与空选择', () => {
  const sb = makeSandbox(); const model = graphModel(); sb.connModel = model; const mask = el(), bar = el({ hidden: true }); mask.querySelector = (sel) => (sel === '#wbs-conn-selbar' ? bar : null);
  const [A, B] = model.edges; const render = (ids, ro = false) => sb.__real.connRenderSelBar.call(sb, mask, ids, ro);
  sb.connEdgeSel.push(A.id); render([]); assert.equal(bar.hidden, false); assert.match(bar.innerHTML, /已选 1 条连接/); assert.match(bar.innerHTML, /data-conn-sel="disconnect"[^>]*>断开连接</); assert.equal(bar.innerHTML.includes('data-conn-sel="delete"'), false);
  sb.connEdgeSel.push(B.id); render([]); assert.match(bar.innerHTML, /已选 2 条连接/); render(['session:s1']); assert.match(bar.innerHTML, /已选 1 个节点 2 条连接/); assert.equal(bar.innerHTML.includes('data-conn-sel="delete"'), false, '混合态不给删除会话按钮');
  sb.connEdgeSel.length = 0; render(['session:s1']); assert.match(bar.innerHTML, /已选 1 个会话/); assert.match(bar.innerHTML, /data-conn-sel="delete"[^>]*>删除</);
  render(['workspace:ws1']); assert.match(bar.innerHTML, /已选 1 个工作区/); render(['workspace:ws1', 'session:s1']); assert.match(bar.innerHTML, /已选 2 项/);
  sb.connEdgeSel.push(A.id); render(['session:s1'], true); assert.match(bar.innerHTML, /只读 不能改动/); assert.equal(/<button/.test(bar.innerHTML), false, '只读不渲染按钮');
  sb.connEdgeBusy = true; render(['session:s1']); assert.match(bar.innerHTML, /aria-disabled="true"/); assert.equal(bar.classList.contains('is-busy'), true); assert.equal(bar.getAttribute('aria-busy'), 'true');
  sb.connEdgeBusy = false; sb.connEdgeSel.length = 0; render([]); assert.equal(bar.hidden, true); assert.equal(bar.innerHTML, ''); assert.equal(bar.getAttribute('aria-busy'), null);
});

test('i18n：连接图提示与动态文案有英文翻译且无中文残留', () => {
  const keys = ['点账号和会话或工作区连线 左键拖动框选 右键拖动平移', '共享会话池已开启 所有会话和工作区都在全部账号里 左键拖动框选查看 右键拖动平移', '共享会话池开启 所有会话与工作区都连到全部账号 这里只查看', '点连线选中连接 再断开连接', '点连线断开',
    '已选 {n} 条连接', '已选 {n} 个工作区', '已选 {n} 个会话', '已选 {n} 项', '已选 {n} 个节点 {m} 条连接', '断开 {n} 条连接', '取消选择', '只读 不能改动',
    '已断开 {n} 条连接', '断开 {n} 条连接失败', '已断开 {n} 条连接 {m} 条失败', '断开连接失败 {reason}', '只查看 不能改动', '个连接', '项', '断开连接', '断开'];
  for (const key of keys) { assert.equal(typeof i18n.dict[key], 'string', '缺少英文翻译: ' + key); assert.equal(CJK_RE.test(i18n.dict[key]), false, '英文残留中文: ' + key); }
  const cases = [['已选 1 条连接', 'Selected 1 links'], ['已选 2 个节点 3 条连接', 'Selected 2 nodes and 3 links'], ['断开 2 条连接', 'Disconnect 2 links'], ['已断开 2 条连接 1 条失败', 'Disconnected 2 links 1 failed'], ['断开连接失败 boom', 'Could not disconnect boom']];
  for (const [zh, en] of cases) assert.equal(i18n.tr(zh, 'en'), en); assert.match(i18n.tr('点账号和会话或工作区连线 左键拖动框选 右键拖动平移', 'en'), /box select/i);
});

test('顶部提示随语言与只读切换，切只读清空线条选择', () => {
  const sb = makeSandbox({ lang: 'zh' }); const mask = sb.ensureConnGraph(); assert.match(mask.innerHTML, /左键拖动框选[\s\S]*右键拖动平移/); assert.match(mask.innerHTML, /点连线[\s\S]*断开连接/);
  sb.connBuildModel = () => graphModel(); sb.connEnsureShell = () => ({ cv: sb.__dom.edgesEl, svg: sb.__dom.svgEl }); sb.renderConnLayers = () => {}; sb.connRefreshNodes = () => {}; sb.paintConnView = () => {}; sb.connPlaceConfirm = () => {}; sb.connHideTip = () => {};
  const keepEdge = edgeId('session', 's1', 'u1', 'a'); sb.connFocusSet(['session:s1']); sb.connEdgeSel.push(keepEdge); sb.connGraphPicked = { mode: 'session', key: 's1' }; sb.connGraphPending = { action: 'link', uids: ['a'] };
  sb.renderConnGraph = sb.__real.renderConnGraph; mask.hidden = false; sb.renderConnGraph();
  assert.equal(sb.__dom.hintHead.textContent, i18n.tr('点账号和会话或工作区连线 左键拖动框选 右键拖动平移', 'zh')); assert.equal(sb.__dom.hintTail.textContent, i18n.tr('点连线选中连接 再断开连接', 'zh')); assert.deepEqual(Array.from(sb.connEdgeSel), [keepEdge], '读写模式切换前线条仍在');
  sb.__state.lang = 'en'; sb.renderConnGraph(); assert.match(sb.__dom.hintHead.textContent, /box select/i); assert.equal(CJK_RE.test(sb.__dom.hintHead.textContent + sb.__dom.hintTail.textContent), false, '英文界面无中文残留');
  sb.__state.readOnly = true; sb.renderConnGraph(); assert.equal(sb.connEdgeSel.length, 0, '切只读清空旧线条'); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null);
  assert.equal(sb.__dom.roEl.hidden, false); assert.equal(sb.__dom.hintSep.hidden, true); assert.equal(sb.__dom.hintTail.hidden, true); assert.equal(mask.classList.contains('is-readonly'), true);
});

test('刷新剪枝与打开/关闭/全览都清空选择', () => {
  const sb = makeSandbox(); const model = graphModel(); const A = model.edges[0], B = model.edges[1];
  sb.connFocusSet(['session:s1', 'session:gone', 'account:a']); sb.connEdgeSel.push(A.id, 'missing-edge', A.id); sb.__real.connPruneSelections.call(sb, { nodeByKey: { 'session:s1': model.nodeByKey['session:s1'] }, edges: [A, B] });
  assert.deepEqual(Array.from(sb.connFocusIds()), ['session:s1'], '不存在节点被剪掉'); assert.deepEqual(Array.from(sb.connEdgeSel), [A.id], '不存在线条被剪掉并去重');
  const search = makeSandbox({ list: [{ id: 's1', title: '会话一', cwd: 'E:\\proj', user_id: 'u1' }, { id: 's2', title: '会话二', cwd: 'E:\\proj', user_id: 'u1' }], accounts: [{ uid: 'a' }, { uid: 'b' }] });
  search.readConnLayerState().query = '会话二'; search.connGraphUidLabel = (uid) => (uid === 'b' ? '会话二账号' : '其他账号'); search.connFocusSet(['session:s1', 'session:s2']); search.connEdgeSel.push(edgeId('session', 's1', 'u1', 'a'), edgeId('session', 's2', 'u1', 'b'));
  const filtered = search.__real.connBuildModel.call(search); search.__real.connPruneSelections.call(search, filtered);
  assert.deepEqual(search.connFocusIds(), ['session:s2'], '搜索隐藏的会话被剪掉'); assert.deepEqual(Array.from(search.connEdgeSel), [edgeId('session', 's2', 'u1', 'b')], '隐藏边被剪掉、可见边保留');
  const mask = sb.ensureConnGraph(), e1 = edgeId('session', 's1', 'u1', 'a');
  const arm = () => { sb.connEdgeSel.push(e1); sb.connFocusSet(['session:s1']); sb.connGraphPicked = { mode: 'session', key: 's1' }; sb.connGraphPending = { action: 'link', uids: ['a'] }; };
  sb.connGraphSelAnchor = 1; sb.connGraphAccAnchor = 0; sb.connLayerSelAnchor = 2; arm(); sb.__dom.ensureEls['#wbs-conn-fit'].__listeners.click[0].fn({ preventDefault() {} });
  assert.equal(sb.connEdgeSel.length, 0, '全览清空线条'); assert.deepEqual(Array.from(sb.connFocusIds()), [], '全览清空节点'); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null); assert.equal(sb.connGraphSelAnchor, -1); assert.equal(sb.connGraphAccAnchor, -1); assert.equal(sb.readConnLayerState().query, '');
  mask.hidden = false; arm(); sb.closeConnGraph(); assert.equal(mask.hidden, true); assert.equal(sb.connEdgeSel.length, 0, '关闭清空线条'); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null);
  sb.sessionsState.syncSettings = { mode: 'session' }; arm(); sb.openConnGraph(); assert.equal(mask.hidden, false); assert.equal(sb.connEdgeSel.length, 0, '打开清空旧线条'); assert.deepEqual(Array.from(sb.connFocusIds()), []); assert.equal(sb.connGraphPicked, null); assert.equal(sb.connGraphPending, null); sb.stopConnGraphLive();
});

test('手势期间不刷新不重建，落定后补一次重建', async () => {
  const sb = makeSandbox({ list: [{ id: 's1', title: '会话一', cwd: 'E:\\proj', user_id: 'u1' }], accounts: [{ uid: 'a' }] }); const mask = sb.ensureConnGraph(); mask.hidden = false;
  sb.connGraphOpen = () => true; sb.connBuildModel = () => { sb.__calls.buildModel += 1; return graphModel(); };
  sb.connMarquee = { id: 1 }; sb.connGraphMaybeRefresh(); assert.equal(sb.__calls.renderConnGraph, 0, '框选进行中不重画'); sb.connMarquee = null; sb.connGraphMaybeRefresh(); assert.equal(sb.__calls.renderConnGraph, 1, '手势结束后正常刷新');
  sb.connGraphMaybeRefresh(); assert.equal(sb.__calls.renderConnGraph, 1, '同指纹不重复重建'); sb.startConnGraphLive(); const intervalId = Array.from(sb.__intervals.keys())[0]; assert.ok(intervalId, 'live interval 已启动');
  const tick = sb.__intervals.get(intervalId).fn; sb.__calls.api.length = 0; sb.connMarquee = { id: 2 }; tick(); assert.equal(sb.__calls.api.length, 0, '手势期间 live tick 跳过');
  sb.connMarquee = null; sb.sessionsState.list[0].title = '会话一 改'; const before = sb.__calls.renderConnGraph; tick(); assert.equal(sb.__calls.api.length, 1, '手势结束后 live tick 恢复'); await settle(); assert.equal(sb.__calls.renderConnGraph, before + 1, '数据变化落定后补一次重建'); sb.stopConnGraphLive();
  sb.renderConnGraph = sb.__real.renderConnGraph; sb.__calls.buildModel = 0; sb.connMarquee = { id: 3 }; sb.renderConnGraph(); assert.equal(sb.connRenderPending, true, '手势期间整图重绘只记 pending'); assert.equal(sb.__calls.buildModel, 0, '手势期间不重建模型'); assert.ok(sb.__timers.size >= 1, '安排一次延迟补画');
  sb.connMarquee = null; mask.hidden = true; sb.__flushTimers(); assert.equal(sb.connRenderPending, false, '失焦后清掉 pending');
});

test('paintConnEdges：焦点外的选中线仍可命中并高亮绘制', () => {
  const sb = makeSandbox(); const model = graphModel(); sb.connModel = model; sb.connMetrics = { vw: 900, vh: 600, dpr: 1 }; sb.connView = { x: 0, y: 0, k: 1 };
  sb.connFocusSet(['session:s1']); const focusEdge = model.edges[0], selected = model.edges[2]; sb.connEdgeSel.push(selected.id); sb.__dom.strokes.length = 0; sb.__real.paintConnEdges.call(sb);
  const hitIds = Array.from(model.edgeHits).map((e) => e.id || edgeId(e.kind, e.key, e.owner, e.uid)); assert.ok(hitIds.includes(focusEdge.id), '焦点边进入 edgeHits'); assert.ok(hitIds.includes(selected.id), '焦点外的选中线仍可命中');
  const drawn = sb.__dom.strokes, glowAt = drawn.findIndex((s) => s.style === '#4d6bfe'), selectedAt = drawn.findIndex((s) => s.style === selected.color); assert.ok(glowAt >= 0, '选中线画光晕'); assert.ok(selectedAt > glowAt, '先铺光晕再压芯线');
});
