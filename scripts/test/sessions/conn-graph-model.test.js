'use strict';

// 连接图模型（不碰 DOM）：全量绘制、逐会话连线、共享池汇点与聚焦边。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');

function buildModel(opts = {}) {
  const start = injectSource.indexOf('    // ===== 连接图渲染');
  const end = injectSource.indexOf('    function paintConnEdges() {');
  assert.ok(start > 0 && end > start, '渲染模型源码切片失败');
  const groupCount = opts.groups ?? 10;
  const perGroup = opts.perGroup ?? 20;
  const accountCount = opts.accounts ?? 20;
  const explicitIn = opts.explicit ?? 0;
  const uids = Array.from({ length: accountCount }, (_, i) => 'uid-' + i);
  const groups = [];
  let serial = 0;
  for (let g = 0; g < groupCount; g += 1) {
    const sessions = [];
    for (let s = 0; s < perGroup; s += 1) {
      serial += 1;
      sessions.push({ id: 'sess-' + serial, title: '会话 ' + serial, cwd: 'E:\\proj' + g, user_id: 'uid-0', __connUids: serial <= explicitIn ? ['uid-1'] : undefined });
    }
    const cwd = 'E:\\proj' + g;
    groups.push({ key: cwd, cwd, uid: 'uid-0', label: '项目 ' + g, uids: uids.slice(), sessions });
  }
  const accounts = uids.map((uid, i) => ({ uid, nickname: '账号' + i }));
  const sandbox = {
    CONN_ACC_COLORS: ['#4d8ff7', '#25a06b', '#e0843a', '#9b6cf0'],
    connGraphReadOnly: () => opts.readOnly === true,
    connGraphClip: (text, max) => String(text || '').slice(0, max || 22),
    connLayerId: (kind, key) => kind + ':' + String(key),
    readConnLayerState: () => ({ focus: [] }),
    sessTr: (text) => text,
    syncSettingsAccounts: () => accounts,
    connGraphUidLabel: (uid) => uid === 'all' ? '全部账号' : (accounts.find((a) => a.uid === uid) || { nickname: String(uid).slice(0, 6) }).nickname,
    connGraphGroups: () => groups,
    connLayerFilter: () => ({ nodeVisible: () => true, nodeRelated: () => true, accountVisible: () => true, allVisible: () => opts.hiddenAll !== true }),
    document: { getElementById: () => ({ clientWidth: 900 }) },
  };
  const helperStart = injectSource.indexOf('function panelThemeDarkFromMarkers(');
  const helperEnd = injectSource.indexOf('\nif (typeof module !==', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, '连接图颜色主题 helper 源码切片失败');
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(helperStart, helperEnd) + '\n' + injectSource.slice(start, end) + '\nthis.buildModel = connBuildModel;\nthis.focusEdges = function (ids) { connModel = this.buildModel(); return connFocusEdges(ids); };', sandbox, { filename: 'inject-connBuildModel.js' });
  return opts.focus ? sandbox.focusEdges(opts.focus) : sandbox.buildModel();
}

test('200 条会话全画且各自独立连线', () => {
  const model = buildModel({ explicit: 3 });
  const sessions = model.nodes.filter((n) => n.kind === 'session');
  assert.equal(sessions.length, 200);
  assert.ok(model.height > 200 * 20);
  assert.equal(model.bands, undefined);
  assert.equal(model.hairlines, undefined);
  const own = sessions.filter((n) => n.explicit);
  assert.equal(own.length, 3);
  assert.deepEqual(own[0].uids, ['uid-1']);
  assert.equal(sessions.filter((n) => !n.explicit && n.uids.length === 20).length, 197);
});

test('共享池按汇点连线，隐藏全部账号也保留汇点', () => {
  const model = buildModel({ groups: 3, perGroup: 4, accounts: 5, readOnly: true, hiddenAll: true });
  assert.equal(model.showAll, true);
  model.nodes.filter((n) => n.kind === 'session' || n.kind === 'workspace').forEach((n) => assert.equal(n.uids, null));
  assert.ok(model.nodes.find((n) => n.kind === 'account' && n.key === 'all'));
  assert.equal(model.visibleAccounts.length, 0);
  assert.equal(model.edgeTotal, 12);
  assert.equal(model.edges.length, 12);
  assert.ok(model.edges.every((e) => e.kind === 'session' && e.uid === 'all' && e.id === 'session\u0001' + e.key + '\u0001' + e.owner + '\u0001all'));
});

test('边表逐会话按账号出边且 id 唯一', () => {
  const model = buildModel({ groups: 2, perGroup: 5, accounts: 4 });
  assert.equal(model.edges.length, 40);
  assert.equal(new Set(model.edges.map((e) => e.id)).size, 40);
  const sample = model.edges.find((e) => e.key === 'sess-2' && e.uid === 'uid-2');
  assert.equal(sample.owner, 'uid-0');
  assert.equal(sample.id, 'session\u0001sess-2\u0001uid-0\u0001uid-2');
  assert.deepEqual(Array.from(model.edges.filter((e) => e.key === 'sess-1'), (e) => e.uid).sort(), ['uid-0', 'uid-1', 'uid-2', 'uid-3']);
});

test('账号列计数、节点顺序与聚焦边', () => {
  const model = buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2 });
  assert.equal(model.accCount['uid-1'], 10);
  assert.equal(model.accCount['uid-2'], 8);
  assert.ok(model.order.includes('workspace:E:\\proj0'));
  assert.equal(model.order[model.order.length - 1].indexOf('account:'), 0);
  const focus = (id) => buildModel({ groups: 2, perGroup: 5, accounts: 20, explicit: 2, focus: [id] });
  const acc = focus('account:uid-1');
  assert.equal(acc.length, 10);
  assert.ok(acc.every((e) => e.kind === 'session' && e.uid === 'uid-1'));
  assert.equal(focus('account:uid-2').length, 8);
  assert.equal(focus('session:sess-1').length, 1);
  const ws = focus('workspace:E:\\proj0');
  assert.equal(ws.length, 62);
  assert.ok(ws.every((e) => e.kind === 'session'));
});
