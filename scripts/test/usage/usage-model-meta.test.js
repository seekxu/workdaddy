'use strict';

// 模型列表元信息：倍率只认官方、折扣按时间窗计算、图标序列化与模型选择排序。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const root = path.join(__dirname, '..', '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function loadMeta() {
  const start = injectSource.indexOf('function usageModelCatalogEntry(modelId, modelName) {');
  const end = injectSource.indexOf('function usageMessageModelCell(');
  assert.ok(start > 0 && end > start, '模型元信息段落必须保持独立边界');
  const store = new Map();
  const sandbox = {
    conversationUsage: {}, modelQuotaOfficial: { models: [] }, WBS_LANGUAGE: 'zh',
    document: { querySelectorAll() { return []; } },
    window: {
      getComputedStyle() { return { backgroundColor: '#ffffff' }; },
      localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } },
    },
    usageNumber(value) { const num = Number(value); return Number.isFinite(num) ? num : 0; },
    el(tag, cls, text) { return { tagName: tag, className: cls || '', textContent: text || '', children: [], attributes: {}, appendChild(child) { this.children.push(child); return child; }, setAttribute(key, value) { this.attributes[key] = value; }, classList: { add() {}, remove() {}, toggle() {} } }; },
    formatUsageTokens(value) { return String(value); }, formatUsageCredit(value) { return String(value); },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.__api = {' +
    'usageDiscountState, usageClockText, usageDiscountFlip, usageModelRowInfo, usageMessageModels,' +
    'usageFiniteRate, usageRateFromObject, usageModelRateText, usageNormalizeModelName,' +
    'usageIconMarkup, usageIconFromOption, usageModelIconHtml, usageOptionIcon, usageOptionById,' +
    'usageStripIconColorVars, usageModelIconFor, usageCachedIcon, usageRememberIcon};' +
    'this.__api.setCatalog = function (models) { modelQuotaOfficial.models = models; };' +
    'this.__usage = conversationUsage;' +
    'this.__setNow = function (ms) { Date.now = function () { return ms; }; };', sandbox, { filename: 'usage-model-meta.extracted.js' });
  const api = sandbox.__api;
  api.setNow = sandbox.__setNow; api.ctx = sandbox.__usage;
  return api;
}
const api = loadMeta();
const thursdayAt = (hour, minute) => new Date(2026, 11, 10, hour, minute || 0, 0).getTime();

test('倍率解析与折扣窗口：DeepSeek 工作日高峰原价、GLM 夜间折扣、周末翻面周一 09:00', () => {
  assert.equal(api.usageFiniteRate('0.11'), 0.11); assert.equal(api.usageFiniteRate(0), 0);
  assert.equal(api.usageFiniteRate('x0.35'), 0.35); assert.equal(api.usageFiniteRate('×1.62'), 1.62); assert.equal(api.usageFiniteRate(' x 0.06 '), 0.06);
  for (const bad of [128000, -1, 'abc', 'xabc', 'x128000']) assert.equal(api.usageFiniteRate(bad), null);
  assert.equal(api.usageRateFromObject({ credits: '0.79' }, 0), 0.79); assert.equal(api.usageRateFromObject({ multiplier: 1.62 }, 0), 1.62);
  assert.equal(api.usageRateFromObject({ pricing: { ratio: 0.25 } }, 0), 0.25); assert.equal(api.usageRateFromObject({ tokens: 999 }, 0), null);
  for (const rate of [null, undefined, '', 'abc']) assert.equal(api.usageModelRateText(null, { rate }), '', '缺倍率不出文案也不抛错');
  assert.equal(api.usageModelRateText(null, { rate: 0 }), '×0.00'); assert.equal(api.usageModelRateText(null, { rate: 2 }), '×2');

  const peak = api.usageDiscountState('deepseek-v4-flash', 'DeepSeek-V4.1-Flash', thursdayAt(10, 0));
  assert.equal(peak.active, false); assert.equal(peak.ratio, 0.5); assert.equal(new Date(peak.until).getHours(), 12);
  const lunch = api.usageDiscountState('deepseek-v4-flash', 'DeepSeek-V4.1-Flash', thursdayAt(13, 0));
  assert.equal(lunch.active, true); assert.equal(new Date(lunch.until).getHours(), 14);
  const night = api.usageDiscountState('deepseek-v4-flash', 'DeepSeek-V4.1-Flash', thursdayAt(22, 30));
  assert.equal(night.active, true); assert.ok(night.until - thursdayAt(22, 30) > 10 * 3600000);
  const saturday = new Date(2026, 11, 12, 9, 2, 0).getTime();
  const weekend = api.usageDiscountState('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', saturday);
  assert.equal(weekend.active, true); assert.equal(new Date(weekend.until).getDay(), 1); assert.equal(new Date(weekend.until).getHours(), 9);
  const hours = (weekend.until - saturday) / 3600000; assert.ok(hours > 47 && hours < 49, '跨周末算到周一 09:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 12, 12, 0).getTime(), saturday), '今天 12:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 13, 8, 0).getTime(), saturday), '明天 08:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 14, 9, 0).getTime(), saturday), '后天 09:00');
  assert.equal(api.usageClockText(new Date(2026, 11, 15, 9, 5).getTime(), saturday), '周二 09:05');
  const lateGlm = api.usageDiscountState('glm-5.2', 'GLM-5.2', thursdayAt(23, 30));
  assert.equal(lateGlm.active, true); assert.equal(lateGlm.ratio, null); assert.equal(new Date(lateGlm.until).getHours(), 8);
  const noonGlm = api.usageDiscountState('glm-5.2', 'GLM-5.2', thursdayAt(12, 0));
  assert.equal(noonGlm.active, false); assert.equal(new Date(noonGlm.until).getHours(), 23);
  const always = { key: 'always', test: /always/, ratio: 0.5, window() { return { active: true, ratio: 0.5 }; } };
  assert.equal(api.usageDiscountFlip(always, new Date(2026, 11, 12, 9, 2, 0)), 0, '无翻转点返回 0');
});

test('模型行信息：折扣期折后价与说明、免费额度角标、活动标签按来源区分', () => {
  api.setNow(thursdayAt(13, 0));
  const active = api.usageModelRowInfo({ modelId: 'deepseek-v4-flash', modelName: 'DeepSeek-V4.1-Flash' });
  assert.equal(active.originalRate, 0.06); assert.equal(active.rate, 0.03); assert.equal(active.tag, '夜间折扣');
  assert.equal(active.note, '已按 50% 计价 今天 14:00 结束');
  api.setNow(thursdayAt(10, 0));
  const idle = api.usageModelRowInfo({ modelId: 'deepseek-v4-flash', modelName: 'DeepSeek-V4.1-Flash' });
  assert.equal(idle.rate, 0.06); assert.equal(idle.note, '预计 今天 12:00 起 50% 折扣');

  api.setNow(thursdayAt(13, 0));
  api.ctx.modelMeta = { 'deepseek-free': { at: Number.MAX_SAFE_INTEGER, value: { rate: 0, discount: false, discountLabel: '' } } };
  const free = api.usageModelRowInfo({ modelId: 'deepseek-free', modelName: 'DeepSeek-V4.1-Flash' });
  assert.equal(free.rate, 0); assert.equal(api.usageModelRateText(free.meta, { rate: free.rate }), '×0.00');
  assert.equal(free.tag, '免费额度'); assert.equal(free.note, ''); assert.equal(free.discount, null);
  const referenceFree = api.usageModelRowInfo({ modelId: 'hy4-local', modelName: 'HY4' });
  assert.equal(referenceFree.rate, 0); assert.equal(referenceFree.tag, '免费额度'); assert.equal(referenceFree.note, '');

  api.setCatalog([
    { id: 'promo-time', name: '限时免费模型', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'promo-night', name: '夜间活动模型', promotions: [{ zh: '夜间折扣', en: 'Off-peak discount' }] },
    { id: 'free-with-promo', name: '免费活动模型', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'badge-time', name: '徽标限时模型', badges: [{ label: '限时免费', color: '#FF0000' }] },
    { id: 'badge-night', name: '徽标夜间模型', badges: [{ label: '夜间折扣', color: '#1E90FF' }] },
  ]);
  assert.equal(api.usageModelRowInfo({ modelId: 'promo-time', modelName: '限时免费模型' }).tag, '限时免费');
  assert.equal(api.usageModelRowInfo({ modelId: 'promo-night', modelName: '夜间活动模型' }).tag, '夜间折扣');
  assert.equal(api.usageModelRowInfo({ modelId: 'badge-time', modelName: '徽标限时模型' }).tag, '限时免费');
  assert.equal(api.usageModelRowInfo({ modelId: 'badge-night', modelName: '徽标夜间模型' }).tag, '夜间折扣');
  api.ctx.modelMeta = { 'free-with-promo': { at: Number.MAX_SAFE_INTEGER, value: { rate: 0, discount: false, discountLabel: '' } } };
  assert.equal(api.usageModelRowInfo({ modelId: 'free-with-promo', modelName: '免费活动模型' }).tag, '限时免费', '免费模型有活动时优先显示活动标签');
  api.setCatalog([]);
});

test('免费额度耗尽或转积分后模型列表不再挂免费标签，夜间折扣不受影响', () => {
  api.setNow(thursdayAt(13, 0));
  api.ctx.modelMeta = { 'free-with-promo': { at: Number.MAX_SAFE_INTEGER, value: { rate: 0, discount: false, discountLabel: '' } } };
  api.setCatalog([
    { id: 'free-with-promo', name: '免费活动模型', freeId: 'free-with-promo', remainPercent: 0, status: 'exhausted', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'credit-model', name: '积分模型', freeId: 'credit-model', remainPercent: 0, status: 'exhausted', creditUsing: true, promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'free-active', name: '免费模型', freeId: 'free-active', remainPercent: 100, status: 'normal', badges: [{ label: '限时免费', color: '#FF0000' }] },
    { id: 'night-model', name: '夜间模型', remainPercent: 0, status: 'exhausted', promotions: [{ zh: '夜间折扣', en: 'Off-peak discount' }] },
  ]);
  assert.equal(api.usageModelRowInfo({ modelId: 'free-with-promo', modelName: '免费活动模型' }).tag, '', '免费额度耗尽后不挂免费标签');
  assert.equal(api.usageModelRowInfo({ modelId: 'credit-model', modelName: '积分模型' }).tag, '', '转积分口径不挂限时免费标签');
  assert.equal(api.usageModelRowInfo({ modelId: 'free-active', modelName: '免费模型' }).tag, '限时免费', '免费额度还在时保留活动标签');
  assert.equal(api.usageModelRowInfo({ modelId: 'night-model', modelName: '夜间模型' }).tag, '夜间折扣', '夜间折扣是付费折扣不受影响');
  api.setCatalog([
    { id: 'pair-free', name: '配对模型', freeId: 'pair-free', paidId: 'pair-paid', remainPercent: 0, status: 'exhausted', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'pair-paid', name: '配对模型', freePairId: 'pair-free', freeRemainPercent: 0, freeStatus: 'exhausted', remainPercent: null, promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'live-free', name: '活跃模型', freeId: 'live-free', paidId: 'live-paid', remainPercent: 100, status: 'normal', promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
    { id: 'live-paid', name: '活跃模型', freePairId: 'live-free', freeRemainPercent: 100, freeStatus: 'normal', limitReason: 6004, limitResetAt: Date.now() + 3600000, promotions: [{ zh: '限时免费', en: 'Free for a limited time' }] },
  ]);
  assert.equal(api.usageModelRowInfo({ modelId: 'pair-paid', modelName: '配对模型' }).tag, '', '免费额度耗尽时付费配对模型也不挂限时免费');
  assert.equal(api.usageModelRowInfo({ modelId: 'live-paid', modelName: '活跃模型' }).tag, '限时免费', '免费额度还在时付费行积分限流不影响限时免费标签');
  api.setCatalog([]);
  api.ctx.modelMeta = {};
});

test('模型表按真实对话次数降序排序', () => {
  const models = api.usageMessageModels({ models: [
    { modelId: 'a', modelName: 'A', calls: 2, tokens: 900 },
    { modelId: 'b', modelName: 'B', calls: 18, tokens: 400 },
    { modelId: 'c', modelName: 'C', calls: 9, tokens: 1200 },
  ] });
  assert.deepEqual(models.map((item) => item.modelId), ['b', 'c', 'a']);
});

test('图标序列化只放行 SVG，三种来源规范与主题色变量清洗', () => {
  const svg = { type: 'svg', props: { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', children: { type: 'path', props: { d: 'M0 0h16v16H0z', fillRule: 'evenodd', fillOpacity: 0.9 } } } };
  const markup = api.usageIconMarkup(svg, 0);
  assert.match(markup, /^<svg width="16" height="16" viewBox="0 0 16 16"/);
  assert.match(markup, /<path d="M0 0h16v16H0z" fill-rule="evenodd" fill-opacity="0.9">/);
  function DeepSeekIcon() { return svg; }
  assert.match(api.usageIconMarkup({ type: DeepSeekIcon, props: {} }, 0), /^<svg/);
  assert.match(api.usageIconMarkup({ type: { type: DeepSeekIcon }, props: {} }, 0), /^<svg/, 'memo 包一层要拆开');
  assert.match(api.usageIconMarkup({ type: { render() { return svg; } }, props: {} }, 0), /^<svg/, 'forwardRef 走 render');
  function Cls(props) { this.props = props; }
  Cls.prototype.isReactComponent = true; Cls.prototype.render = function () { return svg; };
  assert.match(api.usageIconMarkup({ type: Cls, props: {} }, 0), /^<svg/, 'class 组件 new 出来取 render');
  assert.equal(api.usageIconMarkup({ type: 'script', props: { children: 'alert(1)' } }, 0), '', '未知标签丢弃');
  assert.doesNotMatch(api.usageIconMarkup({ type: 'path', props: { d: 'M0 0', onclick: 'alert(1)' } }, 0), /onclick/);

  const fromUrl = api.usageIconFromOption({ id: 'fast-model', icon: { type: {}, props: { url: 'https://download.codebuddy.cn/model-icon/wb-fast.svg' } } });
  assert.equal(fromUrl && fromUrl.src, 'https://download.codebuddy.cn/model-icon/wb-fast.svg');
  const fromFile = api.usageIconFromOption({ id: 'kimi', icon: { type: () => ({ type: 'img', props: { src: 'file:///E:/WorkBuddy/versions/5.13.0/resources/app.asar/renderer/assets/kimi-DiLyRSiJ.svg', alt: 'Kimi' } }), props: {} } });
  assert.ok(fromFile && fromFile.src.startsWith('file:///'), '安装目录图标可用');
  assert.equal(api.usageIconFromOption({ id: 'evil', icon: { type: {}, props: { url: 'javascript:alert(1)' } } }), null);

  assert.match(api.usageModelIconHtml({ type: 'svg', markup: '<svg viewBox="0 0 16 16"></svg>' }, 'GLM-5.4', 'glm-5.4'), /^<i class="wbs-message-usage-model-icon is-svg"><svg /);
  assert.equal(api.usageModelIconHtml({ type: 'img', src: 'file:///a.svg' }, 'X', 'x'), '<img class="wbs-message-usage-model-icon" src="file:///a.svg" alt="" loading="lazy">');
  const masked = api.usageModelIconHtml({ type: 'img', src: 'https://download.codebuddy.cn/model-icon/wb-fast.svg' }, '快速', 'wb-fast');
  assert.match(masked, /is-mask/); assert.doesNotMatch(masked, /<img/, '单色档位图标走遮罩跟随文字色');
  assert.match(api.usageModelIconHtml({ type: 'img', src: 'https://download.codebuddy.cn/codebuddy/ide/model-icons/stepfun-favicon.svg' }, 'Step-5', 'step-5'), /^<img /, '彩色品牌图标仍走图片');
  assert.match(api.usageModelIconHtml(null, 'Space-Bunny', 'space-bunny'), />S<\/i>$/, '无图标退首字母牌');

  const themed = api.usageStripIconColorVars('<svg width="14" height="14" style="color: var(--cb-color-text-primary)"><path fill="currentColor" d="M0 0h8v8H0z"/></svg>');
  assert.doesNotMatch(themed, /color:\s*var\(/); assert.doesNotMatch(themed, /style=""/); assert.match(themed, /fill="currentColor"/);
  assert.match(api.usageStripIconColorVars('<svg style="color:var(--x);width:16px"></svg>'), /style="width:16px"/);
  assert.match(api.usageStripIconColorVars('<svg style="color:#ffffff"></svg>'), /style="color:#ffffff"/, '硬编码品牌色不动');
});

test('图标缓存有上限，自建模型借同名品牌标，目录 credits 作为官方倍率', () => {
  const markup = '<svg viewBox="0 0 16 16"><path fill="currentColor" d="M0 0h4v4H0z"/></svg>';
  api.usageRememberIcon('deepseek-v4.1-flash', { type: 'svg', markup });
  api.ctx.iconCache = null;
  assert.equal(api.usageCachedIcon('deepseek-v4.1-flash').markup, markup);
  assert.equal(api.usageCachedIcon('never-seen'), null);
  assert.equal(api.usageModelIconFor(null, 'deepseek-v4.1-flash').markup, markup);
  assert.match(api.usageModelIconHtml(api.usageModelIconFor(null, 'deepseek-v4.1-flash'), 'Deepseek', 'deepseek-v4.1-flash'), /is-svg/);
  api.usageRememberIcon('bad-shape', { type: 'script', src: 'javascript:alert(1)' });
  assert.equal(api.usageCachedIcon('bad-shape'), null, '缓存只接受 img/svg');
  for (let i = 0; i < 130; i++) api.usageRememberIcon('bulk-' + i, { type: 'img', src: 'https://x/model-icon/bulk-' + i + '.png' });
  const ids = Object.keys(api.ctx.iconCache.icons);
  assert.equal(ids.length, 120); assert.ok(ids.includes('bulk-129')); assert.ok(!ids.includes('bulk-0'));
  api.ctx.iconCache = null;

  const DefaultCustomIcon = () => ({ type: 'svg', props: { viewBox: '0 0 16 16', children: { type: 'path', props: { d: 'M0 0h4v4H0z' } } } });
  api.ctx.rawModelOptions = [
    { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', icon: { type: () => ({ type: 'img', props: { src: 'file:///assets/kimi.svg' } }), props: {} } },
    { id: 'custom-local:kimi-k3.1-pro', name: 'Kimi · kimi-k3.1-pro', icon: { type: DefaultCustomIcon, props: {} } },
    { id: 'custom-local:no-such-model', name: '未知模型', icon: { type: DefaultCustomIcon, props: {} } },
  ];
  assert.equal(api.usageOptionIcon(api.ctx.rawModelOptions[1]).src, 'file:///assets/kimi.svg', '同名标准模型借品牌标');
  assert.equal(api.usageOptionIcon(api.ctx.rawModelOptions[2]).type, 'svg', '找不到同名标准模型保留通用图标');
  api.ctx.rawModelOptions = [{ id: 'minimax-m4-catalog', name: 'MiniMax-M4', credits: 'x0.35', icon: null }];
  const info = api.usageModelRowInfo({ modelId: 'minimax-m4-catalog', modelName: 'MiniMax-M4' });
  assert.equal(info.rate, 0.35); assert.equal(info.rateSource, 'official');
  assert.equal(api.usageOptionById('minimax-m4-catalog').name, 'MiniMax-M4');
  api.ctx.rawModelOptions = [];
});

test('模型列表真实执行：次数降序、同次数保持官方顺序、删除后可恢复', () => {
  const start = injectSource.indexOf("var USAGE_MODEL_STATE_KEY = 'wbs-usage-model-state-v1';");
  const end = injectSource.indexOf('// ── 按模型记住上下文窗口与思考强度 ──');
  assert.ok(start > 0 && end > start, '模型状态段落边界必须保持独立');
  const store = new Map();
  const sandbox = {
    Object, Array, JSON, String, Number, isFinite,
    usageNumber(value) { const num = Number(value); return Number.isFinite(num) ? num : 0; },
    localStorage: { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)); } },
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.readState = readUsageModelState; this.writeState = writeUsageModelState; this.choices = usageModelChoices;', sandbox);
  const options = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'a', name: 'A 重复' }, { id: 'c', name: 'C' }, { id: 'd', name: 'D' }];
  const state = sandbox.readState();
  state.counts = { b: 3, c: 1, d: 1 }; state.removed = { c: 1 };
  sandbox.writeState(state);
  const ids = (list) => Array.from(list, (entry) => entry.item.id).join(',');
  const result = sandbox.choices(options);
  assert.equal(ids(result.visible), 'b,d,a', '次数多的在前，同次数按官方顺序，重复 id 只留一条');
  assert.equal(ids(result.removed), 'c'); assert.equal(result.visible[0].count, 3);
  const restored = sandbox.readState(); delete restored.removed.c; sandbox.writeState(restored);
  assert.equal(ids(sandbox.choices(options).visible), 'b,c,d,a', '恢复后按原次数插回');
});

test('切模型优先官方通道并回落宿主，已删除分组点击切换', () => {
  assert.match(injectSource, /if \(official && typeof official\.onModelChange === 'function'\) \{[\s\S]{0,120}official\.onModelChange\(nextId\);/);
  assert.match(injectSource, /model\.onChange\(\{ id: String\(nextId\), isThinking: isThinking, reasoningEffort: effort \}\)/);
  assert.match(injectSource, /var removedToggle = event\.target\.closest\('\[data-usage-model-removed-toggle\]'\);[\s\S]{0,120}toggleUsageModelRemoved\(\);/);
});
