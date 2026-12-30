'use strict';

// 悬浮机器人外观回归：主题色选项已移除，只剩白色、黑色、毛玻璃。
// 旧存档里的 theme 必须迁移到 black，否则面板单选没有任何一项亮起。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const profiles = require('../../profiles.js');

function loadFactory() {
  const start = injectSource.indexOf('function createFabAppearance(options) {');
  const end = injectSource.indexOf('\n// 机器人闲置吸边', start);
  assert.ok(start > 0 && end > start, 'createFabAppearance 必须独立成段');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return sandbox.createFabAppearance;
}

function makeOptions(saved) {
  const store = {};
  if (saved !== undefined) store['wbs-fab-style'] = saved;
  const attrs = {};
  return {
    store: store,
    options: {
      key: 'wbs-fab-style',
      storage: {
        getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
        setItem(k, v) { store[k] = String(v); },
      },
      fab: { setAttribute(k, v) { attrs['fab-' + k] = v; } },
      root: { setAttribute(k, v) { attrs['root-' + k] = v; } },
    },
    attrs: attrs,
  };
}

const createFabAppearance = loadFactory();

test('悬浮机器人只提供白色、黑色、毛玻璃三种外观', () => {
  assert.ok(!injectSource.includes('value="theme"'), '主题色选项不该出现在面板');
  assert.ok(!injectSource.includes("'主题色':"), '主题色词条不该留在词典');
  assert.ok(!injectSource.includes('跟随发送按钮的主题色'), '主题色提示文案不该残留');
});

test('产品矩阵默认机器人外观为黑色', () => {
  for (const profile of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    assert.equal(profiles.capabilityValue(profile, 'robotStyle'), 'black', `${profile} 默认外观应为黑色`);
  }
});

test('无存档时默认黑色并写入外观属性', () => {
  const ctx = makeOptions(undefined);
  const appearance = createFabAppearance(ctx.options);
  assert.equal(appearance.get(), 'black');
  assert.equal(ctx.attrs['fab-data-wbs-robot-style'], 'black');
  assert.equal(ctx.attrs['root-data-wbs-robot-style'], 'black');
});

test('旧存档 theme 迁移到黑色并写回', () => {
  const ctx = makeOptions('theme');
  const appearance = createFabAppearance(ctx.options);
  assert.equal(appearance.get(), 'black', '旧主题色用户应迁到黑色');
  assert.equal(ctx.store['wbs-fab-style'], 'black', '迁移结果必须写回，避免每次启动重复迁移');
  assert.equal(ctx.attrs['fab-data-wbs-robot-style'], 'black');
});

test('合法存档保留，非法存档回落到默认黑色', () => {
  const glass = makeOptions('glass');
  assert.equal(createFabAppearance(glass.options).get(), 'glass', '毛玻璃存档应保留');

  const unknown = makeOptions('bogus');
  assert.equal(createFabAppearance(unknown.options).get(), 'black', '未知外观应回落到黑色');
});

test('已移除的 theme 不能再被设置为外观', () => {
  const ctx = makeOptions(undefined);
  const appearance = createFabAppearance(ctx.options);
  appearance.set('theme');
  assert.equal(appearance.get(), 'black', 'set(theme) 必须被拒绝');
  assert.equal(ctx.store['wbs-fab-style'], undefined, '被拒绝的值不得写入存档');
});

test('悬浮机器人保留天线和球但不再发光', () => {
  assert.match(injectSource, /<span class="wbs-fab-antenna" aria-hidden="true"><\/span>/, '天线杆保留');
  assert.match(injectSource, /<span class="wbs-fab-antenna-dot" aria-hidden="true"><\/span>/, '天线球保留，不再是休眠灯');
  const dotCss = injectSource.match(/\.wbs-fab-antenna-dot\{[^}]*\}/);
  assert.ok(dotCss, '天线球样式必须存在');
  assert.doesNotMatch(dotCss[0], /box-shadow|animation|#[0-9a-f]{3,6}\(/, '天线球只跟机器人同色，不发光');
  assert.ok(!injectSource.includes('wbs-fab-sleep-light'), '休眠小灯已改为普通天线球');
  assert.ok(!injectSource.includes('wbs-sleep-pulse'), '小灯呼吸动画已移除');
  assert.ok(!/sleep-on|sleep-until-done/.test(injectSource), '休眠态样式钩子已移除');
});
