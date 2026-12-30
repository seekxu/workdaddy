'use strict';
// daddy UI 行为锁：CSS 自包含与单一主题来源、注入内嵌缓存、主题强调色与暂存卡片真实渲染。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..', '..');
const scriptsDir = path.join(root, 'scripts');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = read('scripts/inject.js');
const daemonSource = read('scripts/daemon.js');
const daddyUiCss = read('scripts/daddy-ui.css');
const notice = read('NOTICE');

function injectSlice(from, to) {
  const start = injectSource.indexOf(from);
  const end = injectSource.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, '找不到源码切片: ' + from + ' -> ' + to);
  return injectSource.slice(start, end);
}

function createInjectBuilder() {
  const start = daemonSource.indexOf('const INJECT_SOURCE_FILES = [');
  const end = daemonSource.indexOf('function readLogTail(maxLines = 120) {', start);
  assert.ok(start > 0 && end > start, '注入组装器必须保持独立边界');
  const cssPath = path.join(scriptsDir, 'daddy-ui.css');
  const reads = [];
  let cssStatOffset = 0;
  const instrumentedFs = {
    ...fs,
    readFileSync(file, encoding) { reads.push(path.resolve(String(file))); return fs.readFileSync(file, encoding); },
    statSync(file) {
      const stat = fs.statSync(file);
      return path.resolve(String(file)) === cssPath ? { mtimeMs: stat.mtimeMs + cssStatOffset, size: stat.size } : stat;
    },
  };
  const profile = { id: 'workbuddy-cn', kind: 'workbuddy', appName: 'WorkDaddy', capabilities: {} };
  const sandbox = {
    fs: instrumentedFs, path, __dirname: scriptsDir, ACTUAL_PORT: 19456, API_TOKEN: 'test-token', DAEMON_VERSION: '0.0.0-test',
    PROFILE: profile, diagnosticsEnabled: () => false, process: { platform: 'win32' }, HOST: '127.0.0.1',
    rendererBridgeSource: () => '', injectionTargetConfig: () => ({ profile: 'workbuddy-cn' }),
    injectionTrustProfile: () => profile, injectionInstallationRoot: () => '/Applications/WorkBuddy.app', console,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + '\nthis.__build = buildInjectScript; this.__files = INJECT_SOURCE_FILES;', sandbox, { filename: 'daemon-inject.extracted.js' });
  return { build: sandbox.__build, files: sandbox.__files, reads, cssPath, setCssStatOffset(value) { cssStatOffset = value; } };
}

test('daddy UI CSS 自包含，按语义令牌取色并覆盖两种宿主深色主题', () => {
  const cssWithoutComments = daddyUiCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(cssWithoutComments, /@import\b/i, '禁止外部样式表');
  assert.doesNotMatch(cssWithoutComments, /url\s*\(/i, '禁止远程或本地 url 资源');
  assert.doesNotMatch(cssWithoutComments, /https?:\/\//i, '运行时不能依赖网络');
  assert.match(daddyUiCss, /--wbs-ui-bg:/, '表面色使用语义令牌');
  assert.match(daddyUiCss, /--wbs-ui-accent:/, '强调色使用语义令牌');
  assert.match(daddyUiCss, /prefers-reduced-motion: reduce/, '尊重减少动态效果偏好');
  assert.match(daddyUiCss, /html\[data-theme="dark"\]/, '覆盖 WorkBuddy 深色主题');
  assert.match(daddyUiCss, /html\.cb-dark/, '覆盖 CodeDaddy 深色主题');
});

test('六套用量主题只有一份配色来源，CSS 不再写第二份强调色', () => {
  for (const key of ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax']) {
    assert.match(injectSource, new RegExp(`key:\\s*'${key}'`), `${key} 主题已登记`);
  }
  assert.match(injectSource, /'--wbs-slider-fill':\s*[^,]*theme\.fill/, '填充渐变来自主题表');
  assert.match(injectSource, /'--wbs-slider-energy-bg':\s*[^,]*theme\.energy/, '能量层渐变来自主题表');
  assert.match(injectSource, /'--wbs-usage-theme-rail':\s*theme\.rail/, '顶部光束来自主题表');
  assert.doesNotMatch(daddyUiCss, /\[data-usage-slider-style="[a-z]+"\]\s*\{[\s\S]{0,200}--wbs-usage-accent/, 'CSS 不再写第二份主题强调色');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-drift/, '填充不再常驻漂移');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-ui-capsule-sheen/, '胶囊中间不再叠亮线');
  // 会话累计色从卡片强调色派生，不读宿主正文变量，兜底 CSS 同步。
  const sessionValueRule = daddyUiCss.match(/\.wbs-message-usage \.wbs-message-usage-session \.wbs-message-usage-stat-value\s*\{[^}]*\}/);
  assert.ok(sessionValueRule, '会话数值有独立取色规则');
  assert.match(sessionValueRule[0], /color-mix\(in srgb,\s*var\(--wbs-message-ink,\s*var\(--wbs-message-accent\)\)/, '会话色从卡片强调色派生');
  assert.doesNotMatch(sessionValueRule[0], /--wb-color-text-primary/, '会话色不依赖宿主正文变量');
  assert.match(injectSource, /\.wbs-message-usage-session \.wbs-message-usage-stat-value\{[^}]*color-mix\(in srgb,var\(--wbs-message-ink,var\(--wbs-message-accent\)\) 72%,transparent\)/, '兜底样式同步派生');
});

test('daemon 只内嵌一次 daddy-ui.css 并纳入缓存签名', () => {
  const builder = createInjectBuilder();
  assert.ok(builder.files.includes('daddy-ui.css'), 'CSS 必须进入注入缓存签名');
  const first = builder.build();
  assert.doesNotMatch(first, /__WBS_DADDY_UI_CSS__/, '占位符必须全部替换');
  assert.equal(first.split('daddy UI surface layer').length - 1, 1, 'CSS 只能进入注入脚本一次');
  assert.match(first, /\.wbs-session-usage-popover\.wbs-session-usage-popover\s*\{/, '正式浮层样式已进入注入脚本');
  assert.doesNotThrow(() => new vm.Script(first), '拼接后的注入脚本必须通过语法解析');
  assert.equal(builder.reads.filter((file) => file === builder.cssPath).length, 1, '首次构建读取一次 CSS');
  builder.setCssStatOffset(1);
  const second = builder.build();
  assert.equal(builder.reads.filter((file) => file === builder.cssPath).length, 2, 'CSS 签名变化后必须重建缓存');
  assert.equal(second, first, '相同内容重复构建输出稳定');
});

test('daddy-ui.css 进入四产品共享运行时清单', () => {
  const profiles = require('../../profiles.js');
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('daddy-ui.css'), '构建清单必须携带独立 UI 层');
  assert.deepEqual(Object.keys(profiles.BUILD_PRODUCTS).sort(), ['codebuddy-cn', 'codebuddy-intl', 'workbuddy-ai', 'workbuddy-cn'], '四产品构建矩阵保持完整');
  for (const profileId of Object.keys(profiles.BUILD_PRODUCTS)) {
    assert.ok(profiles.BUILD_RUNTIME_FILES.includes('daddy-ui.css'), `${profileId} 共用同一份 CSS`);
  }
});

test('NOTICE 保留 shadcn、Element Plus 与 Lucide 的完整许可', () => {
  for (const text of [
    'shadcn/ui, MIT License', 'Copyright (c) 2023 shadcn', 'Element Plus 2.14.9, MIT License',
    'Copyright (c) 2020-PRESENT Element Plus', 'Lucide 0.544.0, ISC License', 'Cole Bemis 2013-2023',
    'Permission to use, copy, modify, and/or distribute this software for any',
  ]) {
    assert.ok(notice.includes(text), `NOTICE 缺少 ${text}`);
  }
  assert.match(notice, /Lucide\s+Contributors 2025/, 'NOTICE 保留 Lucide 贡献者版权行');
  assert.ok(injectSource.includes('var USAGE_ICONS = {'), 'Lucide 图标路径内联在注入脚本中');
});

test('主题强调色写到根节点并同步浮层，关掉小窗也跟随主题', () => {
  const written = [];
  const rootAttrs = {};
  const makeNode = (owner) => ({
    style: { setProperty(name, value) { written.push({ owner, name, value }); } },
    setAttribute(name, value) { if (owner === 'popover') written.push({ owner: 'popover-attr', name, value: String(value) }); },
  });
  const conversationUsage = { popover: makeNode('popover'), launcher: makeNode('launcher'), launcherUnit: makeNode('launcherUnit'), modelMenu: makeNode('modelMenu'), sliderConfig: makeNode('sliderConfig') };
  const sandbox = {
    conversationUsage,
    document: {
      documentElement: {
        className: '', getAttribute: () => '',
        style: { setProperty(name, value) { written.push({ owner: 'root', name, value }); } },
        setAttribute(name, value) { rootAttrs[name] = String(value); },
      },
      body: null, querySelectorAll: () => [],
    },
    window: { getComputedStyle: () => ({ backgroundColor: '' }) },
    wbsUsagePref: () => 'claude', wbsLiteModeActive: () => true,
    Date, Object, Array, String, Number, Math, JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext([
    injectSlice('function panelThemeDarkFromMarkers() {', '\nif (typeof module !=='),
    injectSlice('    var USAGE_SLIDER_THEMES = [', '    // 预览复用正式滑条的 DOM'),
    injectSlice('    function usageAccentSoft(hex, alpha) {', '    function collapseUsageDetailIfIdle() {'),
    'this.__applyUsageSliderStyle = applyUsageSliderStyle;',
  ].join('\n'), sandbox, { filename: 'inject-usage-theme.js' });
  sandbox.__applyUsageSliderStyle();
  const rootAccent = written.find((item) => item.owner === 'root' && item.name === '--wbs-theme-accent');
  assert.equal(rootAccent && rootAccent.value, '#d97757', '根节点拿到 Claude 主题强调色');
  assert.equal(rootAttrs['data-wbs-theme-accent'], 'claude', '根节点记录当前主题 key');
  const popoverStyle = written.find((item) => item.owner === 'popover' && item.name === '--wbs-usage-accent');
  assert.equal(popoverStyle && popoverStyle.value, '#d97757', '浮层同步主题强调色');
  const popoverAttr = written.find((item) => item.owner === 'popover-attr' && item.name === 'data-usage-slider-style');
  assert.equal(popoverAttr && popoverAttr.value, 'claude');
});

test('关键源码契约：图标先声明后引用、插件按钮不内联宿主主色、隐藏模型行真收起', () => {
  assert.ok(injectSource.indexOf('var LOGOUT_SVG =') > 0, 'LOGOUT_SVG 必须在 inject.js 内声明');
  assert.ok(injectSource.indexOf("+ LOGOUT_SVG + '<span>登录新账号</span>") > injectSource.indexOf('var LOGOUT_SVG ='), 'LOGOUT_SVG 必须先声明后引用');
  assert.match(injectSource, /\.wbs-session-usage-popover \.wbs-session-usage-model\[hidden\]\{display:none\}/, '模型选择关掉后整行必须真的消失');
});
