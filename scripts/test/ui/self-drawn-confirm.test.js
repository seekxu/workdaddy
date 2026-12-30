'use strict';

// 原生弹窗清零与自绘确认框的行为锁：注入层只走 wbsConfirm，遮罩覆盖面板并可键盘取消。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function stripCommentsAndStrings(source) {
  return source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
    ' '
  );
}

function wbsConfirmSource() {
  const start = injectSource.indexOf('    function wbsConfirm(opts) {');
  const end = injectSource.indexOf('    var alive = true;', start);
  assert.ok(start > 0 && end > start, '找不到 wbsConfirm 源码切片');
  return injectSource.slice(start, end);
}

function wbsI18nDict() {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('\n  };', start);
  assert.ok(start > 0 && end > start, '找不到 WBS_I18N_EN 字典');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext('this.__dict = (' + injectSource.slice(injectSource.indexOf('{', start), end + 4) + ');', sandbox);
  return sandbox.__dict;
}

function makeElement() {
  return {
    isConnected: false, attrs: {}, focused: false, removed: false, className: '', innerHTML: '',
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    focus() { this.focused = true; },
    addEventListener(type, fn) { (this._handlers = this._handlers || {})[type] = fn; },
    querySelector(sel) { return (this._map || {})[sel] || null; },
    remove() { this.removed = true; },
  };
}

function makeSandbox() {
  const listeners = {}, addedNodes = [], mounts = [], removedListeners = [], addedOptions = [];
  const mountOn = (name) => ({
    appendChild(node) { mounts.push({ target: name, node }); addedNodes.push(node); },
  });
  const sandbox = {
    panel: mountOn('panel'), root: mountOn('root'),
    document: {
      body: mountOn('body'),
      activeElement: { isConnected: true, focus() {} },
      createElement() {
        const el = makeElement();
        const button = (kind) => Object.assign(makeElement(), { getAttribute: (k) => (k === 'data-wbs-confirm' ? kind : null) });
        el._map = { '[data-wbs-confirm="ok"]': button('ok'), '[data-wbs-confirm="cancel"]': button('cancel') };
        return el;
      },
      addEventListener(type, fn, capture) {
        (listeners[type] = listeners[type] || []).push(fn);
        addedOptions.push({ type, fn, capture });
      },
      removeEventListener(type, fn, capture) {
        removedListeners.push({ type, fn, capture });
        listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
      },
    },
    esc: (v) => String(v == null ? '' : v),
    sessTr: (v) => v,
    applyI18n() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(wbsConfirmSource(), sandbox, { filename: 'inject-wbsConfirm.js' });
  return { sandbox, listeners, addedNodes, mounts, removedListeners, addedOptions };
}

function fire(el, type, event) {
  const fn = (el._handlers || {})[type];
  if (fn) fn(event);
}

test('注入层无原生 confirm alert prompt', () => {
  const code = stripCommentsAndStrings(injectSource);
  const hits = [];
  const re = /(?:^|[^A-Za-z0-9_$.])(?:(?:window|globalThis|self)\s*\.\s*)?(confirm|alert|prompt)\s*\(/g;
  let match;
  while ((match = re.exec(code))) hits.push(match[1] + ' @ ' + match.index);
  assert.deepEqual(hits, []);
});

test('确认入口都走 wbsConfirm，独立应用不再提供重启客户端入口', () => {
  const titles = [...injectSource.matchAll(/\bwbsConfirm\(\{\s*title:\s*(?:[A-Za-z0-9_]+\(\s*)?['"`]([^'"`]+)['"`]/g)]
    .map((match) => match[1]);
  for (const title of ['清理空壳会话', '切回当前账号', '清理失效同步记录', '合并重复副本']) {
    assert.ok(titles.includes(title), '缺少 wbsConfirm 入口: ' + title);
  }
  assert.ok(!injectSource.includes('/api/client/relaunch'), '独立应用没有重启客户端接口 不能保留死入口');
});

test('确认框挂在面板内、焦点落在取消，且遮罩压过面板内其他弹窗', () => {
  const ctx = makeSandbox();
  ctx.sandbox.wbsConfirm({ title: '切回当前账号', lines: ['只改归属'], okText: '切回' });
  assert.equal(ctx.addedNodes.length, 1);
  const mask = ctx.addedNodes[0];
  assert.match(mask.className, /wbs-modal-mask/);
  assert.match(mask.className, /wbs-modal-mask-panel/);
  assert.match(mask.className, /wbs-confirm-mask/);
  assert.equal(mask._map['[data-wbs-confirm="cancel"]'].focused, true);
  assert.match(injectSource, /\.wbs-modal-mask\.wbs-modal-mask-panel\.wbs-confirm-mask\{z-index:2147483647\}/);
  assert.doesNotMatch(wbsConfirmSource(), /PROFILE_ID|codebuddy|workbuddy/);
});

test('只有点确定提交一次，取消、遮罩与 Esc 只回调一次 onCancel 并解绑监听', () => {
  function setup() {
    const ctx = makeSandbox();
    const calls = { onConfirm: 0, onCancel: 0 };
    ctx.sandbox.wbsConfirm({
      title: '切回当前账号',
      lines: ['只改归属'],
      okText: '切回',
      onConfirm: () => { calls.onConfirm += 1; },
      onCancel: () => { calls.onCancel += 1; },
    });
    return { ctx, mask: ctx.addedNodes[0], calls };
  }
  const okCase = setup();
  const ok = okCase.mask._map['[data-wbs-confirm="ok"]'];
  fire(okCase.mask, 'click', { target: ok });
  fire(okCase.mask, 'click', { target: ok });
  assert.deepEqual(okCase.calls, { onConfirm: 1, onCancel: 0 });
  fire(okCase.mask, 'click', { target: okCase.mask._map['[data-wbs-confirm="cancel"]'] });
  assert.deepEqual(okCase.calls, { onConfirm: 1, onCancel: 0 });

  for (const trigger of ['mask', 'cancel', 'esc']) {
    const item = setup();
    if (trigger === 'mask') fire(item.mask, 'click', { target: item.mask });
    else if (trigger === 'cancel') fire(item.mask, 'click', { target: item.mask._map['[data-wbs-confirm="cancel"]'] });
    else {
      let stopped = 0;
      (item.ctx.listeners.keydown || []).forEach((fn) => fn({ key: 'Escape', stopPropagation: () => { stopped += 1; } }));
      assert.equal(stopped, 1, 'Esc 必须在捕获阶段拦下');
    }
    assert.equal(item.calls.onConfirm, 0, trigger + ' 不能提交');
    assert.equal(item.calls.onCancel, 1, trigger + ' 回调一次 onCancel');
    assert.equal(item.mask.removed, true);
    assert.equal(item.ctx.listeners.keydown.length, 0);
    assert.equal(item.ctx.removedListeners.length, 1);
    fire(item.mask, 'click', { target: item.mask._map['[data-wbs-confirm="ok"]'] });
    assert.equal(item.calls.onConfirm, 0);
  }
});

test('确认框渲染清理清单与截断说明，清单区域限高滚动', () => {
  const ctx = makeSandbox();
  ctx.sandbox.wbsConfirm({
    title: '清理空壳会话',
    lines: ['只清理没有标题也没有正文的会话'],
    list: [{ title: '空壳会话 sess-1', sub: '所属账号 甲 · 创建于 2026/01/02 03:04' }],
    listMore: '仅列出前 1 个 共 3 个',
    okText: '清理',
  });
  const html = ctx.addedNodes[0].innerHTML;
  assert.match(html, /class="wbs-confirm-list" role="list"/);
  assert.match(html, /class="wbs-confirm-list-main" data-wbs-i18n-skip="1">空壳会话 sess-1</);
  assert.match(html, /class="wbs-confirm-list-sub" data-wbs-i18n-skip="1">所属账号 甲/);
  assert.match(html, /class="wbs-confirm-list-more" data-wbs-i18n-skip="1">仅列出前 1 个 共 3 个</);
  assert.match(injectSource, /\.wbs-confirm-list\{[^}]*max-height/);
});

test('挂载顺序 panel root body 兜底，关闭后恢复仍连接的焦点', () => {
  const onRoot = makeSandbox();
  onRoot.sandbox.panel = null;
  onRoot.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  assert.equal(onRoot.mounts[0].target, 'root');

  const onBody = makeSandbox();
  onBody.sandbox.panel = null;
  onBody.sandbox.root = null;
  onBody.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  assert.equal(onBody.mounts[0].target, 'body');
  assert.match(onBody.mounts[0].node.className, /wbs-modal-mask-panel/);

  const ctx = makeSandbox();
  let restored = 0;
  ctx.sandbox.document.activeElement = { isConnected: true, focus: () => { restored += 1; } };
  ctx.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  assert.equal(ctx.addedOptions.length, 1);
  assert.equal(ctx.addedOptions[0].type, 'keydown');
  assert.equal(ctx.addedOptions[0].capture, true);
  fire(ctx.addedNodes[0], 'click', { target: ctx.addedNodes[0]._map['[data-wbs-confirm="cancel"]'] });
  assert.equal(restored, 1);
  assert.equal(ctx.removedListeners[0].fn, ctx.addedOptions[0].fn);
  assert.equal(ctx.removedListeners[0].capture, true);

  const disconnected = makeSandbox();
  let stale = 0;
  disconnected.sandbox.document.activeElement = { isConnected: false, focus: () => { stale += 1; } };
  disconnected.sandbox.wbsConfirm({ title: '切回当前账号', lines: [] });
  fire(disconnected.addedNodes[0], 'click', { target: disconnected.addedNodes[0] });
  assert.equal(stale, 0);
});

test('自动化保留档位下拉复用会话筛选的 base-select 外观', () => {
  const tag = injectSource.match(/<select\b[^>]*\bid\s*=\s*(["'])wbs-auto-retention-select\1[^>]*>/);
  assert.ok(tag, '缺少自动化保留档位下拉');
  const classes = (tag[0].match(/\bclass\s*=\s*(["'])([^"']*)\1/) || ['', '', ''])[2].split(/\s+/);
  assert.ok(classes.includes('wbs-sess-select'));
  assert.ok(classes.includes('wbs-sess-scope-select'));
  assert.doesNotMatch(injectSource, /\.wbs-auto-retention-select[.{:]|class\s*=\s*["'][^"']*wbs-auto-retention-select(?![\w-])/);
  assert.match(injectSource, /@supports\s*\(\s*appearance\s*:\s*base-select\s*\)/);
});

test('确认框新增文案都有非空英文译文', () => {
  const dict = wbsI18nDict();
  // 每个键都对应确认框里会显示的中文文案。
  const keys = [
    '只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后先进入回收站 7 天后永久删除',
    '只清理没有标题也没有实际消息的会话 只处理创建超过 24 小时的会话 删除后无法恢复',
    '取消', '切回当前账号', '清理空壳会话', '重启客户端', '重启后恢复调试连接 未保存的编辑内容会丢失', '重启', '切回',
    '把归属其他账号的会话改到当前账号 不复制会话文件', '清理失效同步记录', '只移除指向已不存在会话的同步记录 不删除会话文件', '清理',
    '没有可清理的失效同步记录', '没有可清除的运行日志', '没有可清理的临时项目', '临时项目 {n}', '修改于', '仅列出前 {n} 个 共 {m} 个',
    '所属账号', '创建于', '删除于', '同源副本', '未知账号', '核对中', '将清理 {n} 个空壳会话', '将永久清理 {n} 个会话 其中同源副本 {m} 个',
    '将移除失效成员 {n} 个 失效会话组 {m} 个 映射 {p} 个 索引 {q} 个', '没有成员', '已结束', '未记录结束时间', '合并重复副本',
    '只移除该副本的同步记录 不删除会话文件', '保留会话', '移除会话', '合并',
  ];
  for (const key of keys) {
    assert.equal(typeof dict[key], 'string', '缺少英文译文: ' + key);
    assert.ok(dict[key].trim().length > 0, '英文译文不能为空: ' + key);
  }
});
