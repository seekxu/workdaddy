'use strict';

// 导出账号弹窗（方案 A）：分段切换、会话页选中态、上下文收纳、文案零标点与确认协议。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function loadModal(globals = {}) {
  const start = injectSource.indexOf('function accountExportScopeCopy(scope) {');
  const end = injectSource.indexOf('// 导出账号：密码必填，daemon 使用随机 salt 加密后触发浏览器下载。', start);
  assert.ok(start > 0 && end > start, '找不到导出账号弹窗逻辑');
  const sandbox = {
    Array, Object, String, Number, Promise, Math, RegExp, JSON,
    WBS_LANGUAGE: 'zh',
    esc: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    escAttr: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    wbsTranslateString: (v) => String(v == null ? '' : v),
    applyI18n: () => {},
    setBuildTimeout: (fn) => fn(),
    closeSecureTransferModal: () => {},
    root: {},
    ...globals,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.accountExportScopeCopy = accountExportScopeCopy;this.accountExportHtml = accountExportHtml;this.openAccountExportModal = openAccountExportModal;', sandbox);
  return sandbox;
}

function fakeDom() {
  const created = [];
  function node(extra = {}) {
    return Object.assign({
      className: '', id: '', innerHTML: '', textContent: '', hidden: false,
      disabled: false, checked: false, indeterminate: false, value: '', type: 'password',
      listeners: {}, attrs: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
      getAttribute(name) { return this.attrs[name]; },
      setAttribute(name, value) { this.attrs[name] = value; },
      removeAttribute(name) { delete this.attrs[name]; },
      classList: { toggle() {} },
      focus() {},
      remove() { this.removed = true; },
      click() { if (this.listeners.click) this.listeners.click(); },
      fire(type) { if (this.listeners[type]) this.listeners[type].call(this, { target: this }); },
    }, extra);
  }
  const document = { createElement: () => {
    const mask = node();
    const map = {};
    const seg = [node({ attrs: { 'data-acctx-scope': 'migration' } }), node({ attrs: { 'data-acctx-scope': 'settings' } })];
    const checks = ['u1', 'u2', 'u3'].map((id) => node({ attrs: { 'data-acctx-id': id }, checked: true }));
    const closes = [node(), node()];
    mask._map = map;
    mask._seg = seg;
    mask._checks = checks;
    mask._closes = closes;
    mask.appendChild = () => {};
    mask.querySelector = (sel) => {
      if (sel === '[data-acctx-scope]') return seg[0];
      if (!map[sel]) map[sel] = node();
      return map[sel];
    };
    mask.querySelectorAll = (sel) => {
      if (sel === '[data-acctx-scope]') return seg;
      if (sel === '[data-acctx-id]') return checks;
      if (sel === '[data-acctx-close]') return closes;
      return [];
    };
    created.push(mask);
    return mask;
  } };
  return { created, document, panel: { appendChild() {}, querySelector: () => null } };
}

test('导出账号弹窗：两行说明零标点且固定高度，迁移态带琥珀提醒', () => {
  const box = loadModal();
  const migration = box.accountExportScopeCopy('migration');
  const settings = box.accountExportScopeCopy('settings');
  for (const copy of [migration, settings]) {
    assert.doesNotMatch(copy.l1 + copy.l2, /[，。；：、！？…（）「」『』“”‘’《》【】·]/, '说明文案零标点');
  }
  assert.equal(migration.warn, true);
  assert.equal(settings.warn, false);
  assert.match(migration.l1, /包含登录凭据/);
  assert.match(settings.l1, /不含登录凭据/);
  assert.match(settings.l2, /不含共享池开启/);
  const html = box.accountExportHtml({ items: [], automationCount: 0 }, { scope: 'migration', selected: {}, pwVisible: false, pwError: '' });
  assert.match(html, /wbs-acctx-segbtn/);
  assert.match(html, /wbs-acctx-warn/);
  assert.match(html, /wbs-acctx-setting" hidden/);
  assert.match(html, /wbs-acctx-pwinput/);
  assert.match(html, /导出 \(0\)/);
});

test('导出账号弹窗样式：按钮字体不用无效的 font 简写', () => {
  assert.match(injectSource, /\.wbs-acctx-segbtn\{[^}]*font-family:inherit;font-size:12px;font-weight:600;line-height:1/);
  assert.match(injectSource, /\.wbs-acctx-btn\{[^}]*font-family:inherit;font-size:12px;line-height:1\.35/);
});

test('导出账号弹窗：账号行 checkbox 置右与会话页选中态一致，自动化任务开关仅设置态显示', () => {
  const box = loadModal();
  const options = { items: [{ id: 'u1', phone: '13800000001', note: '主号' }, { id: 'u2', phone: '13800000002', note: '' }], automationCount: 2 };
  const mig = box.accountExportHtml(options, { scope: 'migration', selected: { u1: true, u2: false }, pwVisible: false, pwError: '' });
  const set = box.accountExportHtml(options, { scope: 'settings', selected: { u1: true, u2: true }, pwVisible: true, pwError: '' });
  for (const html of [mig, set]) {
    assert.match(html, /class="wbs-acctx-row"/);
    assert.match(html, /<input class="wbs-acctx-check" type="checkbox" data-acctx-id="u1" checked><\/label>/, '勾选框位于行尾');
    assert.ok(html.indexOf('<span class="wbs-acctx-phone">') < html.indexOf('<input class="wbs-acctx-check"'), '勾选框在最右');
  }
  assert.match(mig, /class="wbs-acctx-setting" hidden/);
  assert.doesNotMatch(set, /class="wbs-acctx-setting" hidden/);
  assert.match(set, /含 2 个自建任务 导入后默认停用/);
  assert.match(set, /type="text"/, '显示密码态输入框明文');
});

test('导出账号弹窗交互：全选半选 / 分段切换 / 空密码校验 / 确认协议', async () => {
  const dom = fakeDom();
  const calls = { confirmed: [], removed: 0 };
  const box = loadModal({
    document: dom.document,
    panel: dom.panel,
    closeSecureTransferModal: () => { calls.removed += 1; },
    wbsTranslateString: (v) => String(v == null ? '' : v),
  });
  box.openAccountExportModal({
    items: [{ id: 'u1', phone: '13800000001', note: '主号' }, { id: 'u2', phone: '13800000002', note: '' }, { id: 'u3', phone: '13800000003', note: '' }],
    automationCount: 2,
    onConfirm: (password, uids, extras) => { calls.confirmed.push({ password, uids, extras }); return Promise.resolve(); },
  });
  const mask = dom.created[0];
  assert.equal(mask.id, 'wbs-account-export-modal');
  const eye = mask._map['#wbs-acctx-eye'];
  eye.click();
  assert.equal(mask._map['#wbs-acctx-pw'].type, 'text');
  assert.match(eye.innerHTML, /M17\.94/, '显示密码后换成闭眼图标');
  assert.equal(eye.getAttribute('aria-label'), '隐藏密码');
  eye.click();
  assert.equal(mask._map['#wbs-acctx-pw'].type, 'password');
  assert.match(eye.innerHTML, /<circle cx="12" cy="12" r="3"/, '收起密码后换回睁眼图标');
  assert.equal(eye.getAttribute('aria-label'), '显示密码');

  // 取消一行后全选进入半选态
  mask._checks[2].checked = false;
  mask._checks[2].fire('change');
  assert.equal(mask._map['#wbs-acctx-selected'].textContent, '已选 2');
  assert.equal(mask._map['#wbs-acctx-allcheck'].indeterminate, true);
  assert.equal(mask._map['#wbs-acctx-confirm'].textContent, '导出 (2)');

  // 全选恢复
  mask._map['#wbs-acctx-allcheck'].checked = true;
  mask._map['#wbs-acctx-allcheck'].fire('change');
  assert.equal(mask._map['#wbs-acctx-selected'].textContent, '已选 3');
  assert.equal(mask._map['#wbs-acctx-allcheck'].indeterminate, false);

  // 空密码拦截
  mask._map['#wbs-acctx-confirm'].click();
  assert.equal(mask._map['#wbs-acctx-pwerr'].hidden, false);
  assert.equal(calls.confirmed.length, 0);

  // 切到导出设置并带密码确认，附带自动化任务
  const removedBeforeConfirm = calls.removed;
  mask._seg[1].fire('click');
  assert.equal(mask._map['#wbs-acctx-setting'].hidden, false);
  mask._map['#wbs-acctx-taskswitch'].checked = true;
  mask._map['#wbs-acctx-pw'].value = 'secret';
  mask._map['#wbs-acctx-confirm'].click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.confirmed.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.confirmed[0])), {
    password: 'secret', uids: ['u1', 'u2', 'u3'],
    extras: { scope: 'settings', includeAutomations: true },
  });
  assert.equal(calls.removed, removedBeforeConfirm + 1, '确认成功后关闭弹窗');
});

test('导出账号弹窗：新增文案都有完整英文译文', () => {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(', start);
  assert.ok(start > 0 && end > start, '找不到词典');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  const en = (value) => sandbox.wbsTranslateString(value, 'en');
  for (const value of [
    '包含登录凭据 适合换电脑或重装系统', '多设备请各自官方登录', '不要共用迁移文件 导入后请在旧设备停用',
    '不含登录凭据 可多设备导入 不改变登录状态', '包含备注 排序 主账号 签到与续期 脱敏及外观偏好 不含共享池开启',
    '已选 {n}', '含 {n} 个自建任务 导入后默认停用', '密码无法找回 请妥善保存', '设置导出密码',
    '加密导出 保存至下载目录', '导出 ({n})', '请输入导出密码', '隐藏密码', '显示密码',
  ]) {
    assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
});
