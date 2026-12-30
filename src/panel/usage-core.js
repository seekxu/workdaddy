/**
 * 独立应用面板脚本（由 daemon.js 直接内嵌到 /panel 页面执行）
 *
 * 功能：
 *  1. 整窗账号面板，不再向宿主客户端注入悬浮组件
 *  2. 面板展示账号列表与各功能页签
 *  3. 账号列表展示 昵称 / 手机（明文） / Token 过期时间（<7 天红字）；不展示 uid/uin/上次登录
 *  4. 每账号右侧为「发起会话」「切换」「删除」纯图标按钮；发起会话使用备份 token，不切换当前账号
 *  5. 面板底部「退出登录」（假退出：仅退回登录页，token 不过期，可随时切回）
 *  6. 每日签到由自动化任务管理，账号页只显示当天已确认的签到状态
 *  6. 备份由守护进程自动完成，面板不提供备份按钮
 *
 * 与后端通信：fetch 本地 daemon（__WBS_API__ 占位符在注入时替换为实际地址）
 * 幂等：window.__wbsWidget 防重复注入；document.body 未就绪时等待 DOMContentLoaded。
 *
 * 胶囊滑条与用量面板的部分视觉和交互改写自 Lumidarin/agy-capsule（MIT，Copyright (c) 2026 Lumidarin），
 * 版权与许可全文见仓库根目录 NOTICE。
 */
// 会话用量汇总与明细面板的统一口径。改阈值只改这里，UI 与测试都以它为准。
// 上下文百分比只有「到 90% 标红」一档：中间那档黄色已按用户要求去掉。
var CONVERSATION_USAGE_THRESHOLDS = {
  contextCriticalPct: 90,
  cacheWarnSeconds: 180,
  cacheColdSeconds: 240,
  speedLowTps: 10,
  speedHighTps: 25,
  speedIdleMs: 15000,
  cacheMissInputFloor: 2000,
};

// 官方 messageStore 与 JSONL 的缓存字段命名不一致，按别名逐个探测；
// 全部取不到时返回 0，由调用方决定隐藏整项，绝不显示成 0%。
var CONVERSATION_USAGE_CACHE_READ_FIELDS = [
  'cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cacheReadInputTokens',
  'cached_tokens', 'cachedTokens', 'cachedInputTokens', 'cacheTokens', 'cacheRead',
];
var CONVERSATION_USAGE_CACHE_WRITE_FIELDS = [
  'cache_write_input_tokens', 'cache_write_tokens', 'cacheWriteTokens', 'cacheWriteInputTokens',
  'cache_creation_input_tokens', 'cacheCreationInputTokens', 'prompt_cache_write_tokens', 'cacheWrite',
];

function conversationUsageNumberField(value, fields) {
  if (!value || typeof value !== 'object') return 0;
  for (var i = 0; i < fields.length; i++) {
    var number = Number(value[fields[i]]);
    if (isFinite(number) && number > 0) return number;
  }
  return 0;
}

// 宿主的缓存字段不一定挂在 message.usage 上：可能在 extra、usageMetadata、
// rawUsage 甚至 body 里。把所有可能的位置收成候选列表，只要任一处有就采用。
function conversationUsageUsageCandidates(usage, message) {
  var list = [];
  var push = function (node) {
    if (node && typeof node === 'object' && list.indexOf(node) < 0) list.push(node);
  };
  push(usage);
  if (message && typeof message === 'object') {
    push(message.usage);
    push(message.usageMetadata);
    push(message.usage_metadata);
    push(message.rawUsage);
    push(message.extra && message.extra.usage);
    push(message.extra && message.extra.usageMetadata);
    push(message.metadata && message.metadata.usage);
    push(message.body && message.body.usage);
  }
  var nested = [];
  for (var i = 0; i < list.length; i++) {
    var node = list[i];
    nested.push(node.rawUsage, node.raw_usage, node.usage, node.details, node.prompt_tokens_details);
  }
  for (var j = 0; j < nested.length; j++) push(nested[j]);
  return list;
}
function conversationUsageCacheRead(usage, message) {
  var candidates = conversationUsageUsageCandidates(usage, message);
  for (var c = 0; c < candidates.length; c++) {
    var node = candidates[c];
    var direct = conversationUsageNumberField(node, CONVERSATION_USAGE_CACHE_READ_FIELDS);
    if (direct > 0) return direct;
    var directHit = Number(node.promptCacheHitTokens);
    if (isFinite(directHit) && directHit > 0) return directHit;
    var details = node.details && typeof node.details === 'object' ? node.details : null;
    if (details) {
      var detailHit = Number(details.promptCacheHitTokens);
      if (isFinite(detailHit) && detailHit > 0) return detailHit;
    }
    var promptDetails = node.prompt_tokens_details;
    if (promptDetails && typeof promptDetails === 'object') {
      var cached = Number(promptDetails.cached_tokens);
      if (isFinite(cached) && cached > 0) return cached;
    }
    var inputDetails = node.inputTokensDetails;
    if (Array.isArray(inputDetails)) {
      for (var i = 0; i < inputDetails.length; i++) {
        var item = Number(inputDetails[i] && inputDetails[i].cached_tokens);
        if (isFinite(item) && item > 0) return item;
      }
    }
  }
  return 0;
}

function conversationUsageCacheWrite(usage, message) {
  var candidates = conversationUsageUsageCandidates(usage, message);
  for (var c = 0; c < candidates.length; c++) {
    var node = candidates[c];
    var direct = conversationUsageNumberField(node, CONVERSATION_USAGE_CACHE_WRITE_FIELDS);
    if (direct > 0) return direct;
    var directWrite = Number(node.promptCacheWriteTokens);
    if (isFinite(directWrite) && directWrite > 0) return directWrite;
    var details = node.details && typeof node.details === 'object' ? node.details : null;
    if (details) {
      var detailWrite = Number(details.promptCacheWriteTokens);
      if (isFinite(detailWrite) && detailWrite > 0) return detailWrite;
    }
  }
  return 0;
}

// 有些客户端（WorkBuddy 自有的 DeepSeek 等）完全不回报缓存字段。
// 这时既不能显示 0% 命中，也不能把每次大输入都记成一次未命中。
// 思考量与缓存字段一样按别名探测，取不到返回 0，由调用方决定隐藏。
var CONVERSATION_USAGE_THINKING_FIELDS = [
  'completion_thinking_tokens', 'thinking_tokens', 'thinkingTokens',
  'reasoning_tokens', 'reasoningTokens', 'completionThinkingTokens',
];

function conversationUsageThinkingTokens(usage) {
  var direct = conversationUsageNumberField(usage, CONVERSATION_USAGE_THINKING_FIELDS);
  if (direct > 0) return direct;
  if (!usage || typeof usage !== 'object') return 0;
  var details = usage.completion_tokens_details;
  if (details && typeof details === 'object') {
    var reasoning = Number(details.reasoning_tokens);
    if (isFinite(reasoning) && reasoning > 0) return reasoning;
  }
  var raw = usage.rawUsage || usage.raw_usage;
  if (raw && typeof raw === 'object') {
    var nested = conversationUsageNumberField(raw, CONVERSATION_USAGE_THINKING_FIELDS);
    if (nested > 0) return nested;
    var nestedDetails = raw.completion_tokens_details;
    if (nestedDetails && typeof nestedDetails === 'object') {
      var nestedReasoning = Number(nestedDetails.reasoning_tokens);
      if (isFinite(nestedReasoning) && nestedReasoning > 0) return nestedReasoning;
    }
  }
  return 0;
}

function conversationUsageRole(message) {
  var role = String(message && (message.messageType || message.role || message.type) || '').toLowerCase();
  if (role === 'user' || role.indexOf('user') >= 0) return 'user';
  if (role === 'assistant' || role.indexOf('assistant') >= 0) return 'assistant';
  return '';
}

function conversationUsageReportsCache(usage, message) {
  var candidates = conversationUsageUsageCandidates(usage, message);
  for (var c = 0; c < candidates.length; c++) {
    var node = candidates[c];
    var details = node.details && typeof node.details === 'object' ? node.details : null;
    var probes = [node.promptCacheHitTokens, node.prompt_cache_hit_tokens, node.cache_read_input_tokens, node.cacheReadInputTokens,
      node.promptCacheWriteTokens, node.prompt_cache_write_tokens, node.cache_creation_input_tokens, node.cacheCreationInputTokens,
      node.promptCacheMissTokens, node.prompt_cache_miss_tokens, node.cache_miss_input_tokens];
    if (details) probes.push(details.promptCacheHitTokens, details.promptCacheWriteTokens);
    for (var i = 0; i < probes.length; i++) {
      if (probes[i] !== undefined && probes[i] !== null && probes[i] !== '') return true;
    }
  }
  return false;
}

// 上下文占用量优先取宿主回报的“本次请求上下文大小”，分母取同一份 usage 里的窗口上限。
// 两者都比在页面里猜模型窗口可靠，取不到才退回其他来源。
function conversationUsageContextTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  var fields = ['lastTokens', 'last_tokens', 'lastContextTokens', 'contextTokens'];
  for (var i = 0; i < fields.length; i++) {
    var number = Number(usage[fields[i]]);
    if (isFinite(number) && number > 0) return number;
  }
  var details = usage.details && typeof usage.details === 'object' ? usage.details : null;
  if (details) {
    var prompt = Number(details.promptTokens);
    if (isFinite(prompt) && prompt > 0) return prompt;
  }
  return 0;
}

function conversationUsageContextLimit(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  var fields = ['maxAllowedSize', 'max_allowed_size', 'contextWindow', 'context_window', 'maxInputTokens'];
  for (var i = 0; i < fields.length; i++) {
    var raw = usage[fields[i]];
    // 宿主可能把窗口上限写成 '300K' / '1M'，Number() 会得到 NaN 让分母整项丢失。
    if (typeof raw === 'string') {
      var text = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?/);
      if (text) {
        var scaled = Number(text[1]) * (text[2] ? (text[2].toLowerCase() === 'm' ? 1000000 : 1000) : 1);
        if (isFinite(scaled) && scaled > 0) return scaled;
      }
      continue;
    }
    var number = Number(raw);
    if (isFinite(number) && number > 0) return number;
  }
  return 0;
}

// 上下文占用量 = 输入 + 缓存读 + 缓存写。只拿到输入时退化为输入，
// 这样宿主版本没有缓存字段也不会把百分比算小。
function conversationUsagePromptTokens(input, cacheRead, cacheWrite) {
  var total = (Number(input) || 0) + (Number(cacheRead) || 0) + (Number(cacheWrite) || 0);
  return total > 0 ? total : (Number(input) || 0);
}

function conversationUsageCacheHitPct(cacheRead, promptTokens) {
  if (!(promptTokens > 0) || !(cacheRead > 0)) return null;
  return Math.min(100, Math.round((cacheRead / promptTokens) * 1000) / 10);
}

function conversationUsageTime(message) {
  if (!message || typeof message !== 'object') return 0;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  var candidates = [message.finishedAt, message.finishTime, message.completedAt, extra.finishedAt,
    extra.finishTime, extra.completedAt, message.updatedAt, message.createdAt, message.timestamp, extra.timestamp];
  for (var i = 0; i < candidates.length; i++) {
    var number = Number(candidates[i]);
    if (isFinite(number) && number > 0) return number < 1000000000000 ? number * 1000 : number;
  }
  return 0;
}

// 真正的完成时间：只认宿主标记完成的字段。旧逻辑回退到 createdAt/timestamp，
// 会把消息创建时刻当成完成时刻（无 finishTime 的终态轮耗时被算成建消息延迟甚至 0）。
function conversationUsageFinishTime(message) {
  if (!message || typeof message !== 'object') return 0;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  var candidates = [message.finishedAt, message.finishTime, message.completedAt,
    extra.finishedAt, extra.finishTime, extra.completedAt, message.updatedAt, extra.updatedAt];
  for (var i = 0; i < candidates.length; i++) {
    var number = Number(candidates[i]);
    if (isFinite(number) && number > 0) return number < 1000000000000 ? number * 1000 : number;
  }
  return 0;
}

// 会话用量浮层的偏好。全部默认开启，只有显式存过 '0' 才算关闭；
// 折叠小窗已移除，每个指标只剩「显示 / 不显示」两种状态。
var WBS_USAGE_PREFS = {
  // 旧布尔开关只留给迁移读取，界面上不再出现。
  context: { store: 'wbs-usage-context', type: 'bool', fallback: true },
  speed: { store: 'wbs-usage-speed', type: 'bool', fallback: true },
  cumulative: { store: 'wbs-usage-cumulative', type: 'bool', fallback: true },
  modelTable: { store: 'wbs-usage-model-table', type: 'bool', fallback: true },
  // 指标显隐：旧版本存过 'row' 的会在读取时并回 'pop'。
  contextPlace: { store: 'wbs-usage-place-context', type: 'enum', fallback: '', values: ['pop', 'off'] },
  speedPlace: { store: 'wbs-usage-place-speed', type: 'enum', fallback: '', values: ['pop', 'off'] },
  thinkingPlace: { store: 'wbs-usage-place-thinking', type: 'enum', fallback: '', values: ['pop', 'off'] },
  cumulativePlace: { store: 'wbs-usage-place-cumulative', type: 'enum', fallback: '', values: ['pop', 'off'] },
  modelsPlace: { store: 'wbs-usage-place-models', type: 'enum', fallback: '', values: ['pop', 'off'] },
  // 小窗模型额度：默认展开，可在「显示内容」里整块收起。
  quotaPlace: { store: 'wbs-usage-place-quota', type: 'enum', fallback: 'pop', values: ['pop', 'off'] },
  // 打开方式：悬浮掠过展开（默认）或点击展开。
  openMode: { store: 'wbs-usage-open-mode', type: 'enum', fallback: 'hover', values: ['hover', 'click'] },
  // 胶囊样式：对齐 agy-capsule 的三套配色，另加 DeepSeek 蓝、Kimi 黑与 MiniMax 绯橙，形态统一是 16px 胶囊。
  sliderStyle: { store: 'wbs-usage-slider-style', type: 'enum', fallback: 'deepseek', values: ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax'] },
  // 两条滑条自身显隐：在小窗设置模式里点「隐藏」。
  contextSliderPlace: { store: 'wbs-usage-place-context-slider', type: 'enum', fallback: 'pop', values: ['pop', 'off'] },
  thinkingSliderPlace: { store: 'wbs-usage-place-thinking-slider', type: 'enum', fallback: 'pop', values: ['pop', 'off'] },
};
// 浮层瓦片清单：默认顺序固定，每块都能单独显隐；顺序与显隐都落盘。
var WBS_USAGE_TILES = [
  { key: 'turnTokens', label: '本轮 Token', color: '#0ea5e9' },
  { key: 'turnCredit', label: '本轮积分', color: '#ec4899' },
  { key: 'turnSpeed', label: '本轮速度', color: '#f0a347' },
  { key: 'turnDuration', label: '本轮耗时', color: '#6366f1' },
  { key: 'sessionTokens', label: '会话总 Token', color: '#22c55e' },
  { key: 'sessionCredit', label: '会话总积分', color: '#f59e0b' },
  { key: 'averageSpeed', label: '会话平均速度', color: '#f97316' },
  { key: 'sessionDuration', label: '会话总耗时', color: '#8b5cf6' },
];
for (var wbsTileIndex = 0; wbsTileIndex < WBS_USAGE_TILES.length; wbsTileIndex++) {
  WBS_USAGE_PREFS[WBS_USAGE_TILES[wbsTileIndex].key + 'Place'] = {
    store: 'wbs-usage-place-' + WBS_USAGE_TILES[wbsTileIndex].key,
    type: 'enum',
    fallback: '',
    values: ['pop', 'off'],
  };
}
// 指标清单只此一份：设置面板与渲染都从这里取，避免两处漏配。
var WBS_USAGE_METRICS = [
  { key: 'context', label: '上下文', color: '#8b5cf6', pop: 'context', fallback: 'pop' },
  { key: 'speed', label: '生成速度', color: '#f0a347', pop: 'speed', fallback: 'pop' },
  { key: 'thinking', label: '思考强度', color: '#a855f7', pop: '', fallback: 'pop' },
  { key: 'cumulative', label: '会话统计', color: '#f59e0b', pop: 'cumulative', fallback: 'pop' },
  { key: 'models', label: '模型明细', color: '#ec4899', pop: 'modelTable', fallback: 'pop' },
  { key: 'quota', label: '模型额度', color: '#22c55e', pop: '', fallback: 'pop' },
  { key: 'contextSlider', label: '上下文滑条', color: '#8b5cf6', pop: '', fallback: 'pop' },
  { key: 'thinkingSlider', label: '思考强度滑条', color: '#a855f7', pop: '', fallback: 'pop' },
];
// 瓦片并进指标清单：设置里的显隐开关和渲染都复用同一份 key。
for (var wbsTileMetric = 0; wbsTileMetric < WBS_USAGE_TILES.length; wbsTileMetric++) {
  WBS_USAGE_METRICS.push({
    key: WBS_USAGE_TILES[wbsTileMetric].key,
    label: WBS_USAGE_TILES[wbsTileMetric].label,
    color: WBS_USAGE_TILES[wbsTileMetric].color,
    pop: '',
    fallback: 'pop',
  });
}
var wbsUsagePrefCache = Object.create(null);
var wbsUsagePrefStorageHandler = null;

function readWbsUsagePref(key) {
  var spec = WBS_USAGE_PREFS[key];
  if (!spec) return null;
  var raw = null;
  try { raw = localStorage.getItem(spec.store); } catch (_) { raw = null; }
  if (spec.type === 'bool') return raw === null || raw === undefined ? spec.fallback : raw !== '0';
  if (spec.values.indexOf(raw) >= 0) return raw;
  return spec.fallback;
}

function wbsUsagePref(key) {
  if (!Object.prototype.hasOwnProperty.call(wbsUsagePrefCache, key)) {
    wbsUsagePrefCache[key] = readWbsUsagePref(key);
  }
  return wbsUsagePrefCache[key];
}

function applyWbsUsageAppearance() {
  // 面板外观（密度/动效/阴影/缓存图形）已移除：统一用一套固定样式，
  // 避免不同宿主下的适配差异。这里只清理旧版本留下的属性。
  try {
    var root = document.documentElement;
    if (!root) return;
    root.removeAttribute('data-wbs-density');
    root.removeAttribute('data-wbs-usage-motion');
    root.removeAttribute('data-wbs-usage-shadow');
    root.removeAttribute('data-wbs-cache-style');
  } catch (_) {}
}

function wbsUsagePlacementValue(key) {
  var spec = WBS_USAGE_PREFS[key + 'Place'];
  if (!spec) return '';
  var raw = null;
  try { raw = localStorage.getItem(spec.store); } catch (_) { raw = null; }
  // 原样返回：'row' 由 wbsUsagePlacement 并回 pop，非法值再走旧布尔迁移。
  return raw == null ? '' : String(raw);
}

// 没存过落点时按旧布尔开关迁移：折叠行已移除，统一并回悬浮窗。
function wbsUsagePlacement(key) {
  var metric = null;
  for (var i = 0; i < WBS_USAGE_METRICS.length; i++) {
    if (WBS_USAGE_METRICS[i].key === key) { metric = WBS_USAGE_METRICS[i]; break; }
  }
  if (!metric) return 'off';
  var saved = wbsUsagePlacementValue(key);
  // 旧版本允许把指标放在折叠行，现在折叠行不存在了，读到 'row' 直接并回悬浮窗。
  if (saved === 'row') return 'pop';
  if (saved === 'pop' || saved === 'off') return saved;
  // 旧布尔开关显式存过 '0' 表示用户主动隐藏，升级后必须保持隐藏；
  // 只有从未存过才用默认值，不能被 fallback 重新打开。
  if (metric.pop) {
    var legacy = null;
    try { legacy = localStorage.getItem(WBS_USAGE_PREFS[metric.pop].store); } catch (_) { legacy = null; }
    if (legacy === '0') return 'off';
    if (legacy !== null && legacy !== undefined) return 'pop';
  }
  return metric.fallback;
}

function setWbsUsagePlacement(key, value) {
  var spec = WBS_USAGE_PREFS[key + 'Place'];
  if (!spec) return '';
  var next = value === 'row' ? 'pop' : (spec.values.indexOf(value) >= 0 ? value : 'off');
  try { localStorage.setItem(spec.store, next); } catch (_) {}
  try { window.dispatchEvent(new CustomEvent('wbs-usage-prefs', { detail: { key: key + 'Place', value: next } })); } catch (_) {}
  return next;
}

function setWbsUsagePref(key, value) {
  var spec = WBS_USAGE_PREFS[key];
  if (!spec) return null;
  var next = spec.type === 'bool' ? !!value : (spec.values.indexOf(value) >= 0 ? value : spec.fallback);
  wbsUsagePrefCache[key] = next;
  try { localStorage.setItem(spec.store, spec.type === 'bool' ? (next ? '1' : '0') : next); } catch (_) {}
  applyWbsUsageAppearance();
  try { window.dispatchEvent(new CustomEvent('wbs-usage-prefs', { detail: { key: key, value: next } })); } catch (_) {}
  return next;
}

function initWbsUsagePrefs() {
  applyWbsUsageAppearance();
  try {
    if (typeof wbsUsagePrefStorageHandler === 'function') window.removeEventListener('storage', wbsUsagePrefStorageHandler);
    wbsUsagePrefStorageHandler = function (event) {
      if (!event || !event.key) return;
      var changed = null;
      Object.keys(WBS_USAGE_PREFS).forEach(function (key) {
        if (WBS_USAGE_PREFS[key].store === event.key) changed = key;
      });
      if (!changed) return;
      var next = readWbsUsagePref(changed);
      if (next === wbsUsagePrefCache[changed]) return;
      wbsUsagePrefCache[changed] = next;
      applyWbsUsageAppearance();
      try { window.dispatchEvent(new CustomEvent('wbs-usage-prefs', { detail: { key: changed, value: next } })); } catch (_) {}
    };
    window.addEventListener('storage', wbsUsagePrefStorageHandler);
  } catch (_) {}
}

function conversationUsageTimeStart(message) {
  if (!message || typeof message !== 'object') return 0;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  var candidates = [message.startedAt, extra.startedAt, message.createTime, extra.createTime,
    message.createdAt, extra.createdAt, message.timestamp, extra.timestamp];
  for (var i = 0; i < candidates.length; i++) {
    var number = Number(candidates[i]);
    if (isFinite(number) && number > 0) return number < 1000000000000 ? number * 1000 : number;
  }
  return 0;
}

// 宿主在回答消息上记录了本轮处理起点（真实用户消息发出时刻）：消息列表只截到一半、
// 或上下文压缩后用户消息不在当前窗口时，耗时仍能锚到真正的起点并继续走。
function conversationUsageProcessingStarted(message) {
  if (!message || typeof message !== 'object') return 0;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  var candidates = [extra.processingStartedAt, message.processingStartedAt];
  for (var i = 0; i < candidates.length; i++) {
    var number = Number(candidates[i]);
    if (isFinite(number) && number > 0) return number < 1000000000000 ? number * 1000 : number;
  }
  return 0;
}

// 模型实际输出量（思考 + 正文的字符数）：只作「这一拍是否在产出」的判断信号，
// 不用于估算 Token。工具调用与图片等非输出块不参与，避免工具参数变化被误当成在写字。
function conversationUsageOutputChars(message) {
  if (!message || typeof message !== 'object') return 0;
  var total = 0;
  function add(value) { if (typeof value === 'string' && value) total += value.length; }
  function walk(node, depth) {
    if (node == null || depth > 5) return;
    if (typeof node === 'string') { add(node); return; }
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    var type = String(node.type || '').toLowerCase();
    if (type && !/^(text|markdown|plain|paragraph|output_text|input_text|thinking|reasoning|thought|reasoning_content|summary)$/.test(type)) return;
    add(node.text);
    add(node.thinking);
    add(node.reasoning);
    add(node.reasoning_content);
    add(node.thought);
    if (typeof node.content === 'string') add(node.content);
    else if (node.content != null) walk(node.content, depth + 1);
  }
  walk(message.content, 0);
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  ['thinking', 'reasoning', 'reasoningContent', 'reasoning_content', 'thought'].forEach(function (key) {
    add(extra[key]);
    add(message[key]);
  });
  return total;
}

// 上下文压缩分隔符：宿主把「已压缩上下文」投影成一条合成消息，WorkBuddy 走 timeline 事件
// （id 前缀 timeline:），CodeBuddy CN 走 system 消息，两端都以 extra.isCompactDivider 为准。
// 压缩只是当前轮内的上下文整理，不切轮；取消的压缩同样不切轮。
function conversationUsageCompactionDivider(message) {
  if (!message || typeof message !== 'object') return false;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  var timeline = extra.timelineEvent && typeof extra.timelineEvent === 'object' ? extra.timelineEvent : null;
  var isDivider = extra.isCompactDivider === true || message.isCompactDivider === true ||
    (!!timeline && String(timeline.kind || '') === 'context-compaction');
  if (!isDivider) return false;
  var status = String(extra.compactStatus || (timeline && timeline.status) || '').toLowerCase();
  return status !== 'cancelled';
}

// 时间线合成消息（压缩分隔符、context-compaction 等）：既不是助手回复也不是用户发言。
// 宿主在压缩完成后会把这些消息追加到消息数组末尾（甚至排在正在流式的回答之后），
// 必须从轮次边界与「最后一条回答」判定里剔除，否则 live 秒表会停摆、卡片冻结。
function conversationUsageSyntheticMessage(message) {
  if (!message || typeof message !== 'object') return false;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  var timeline = extra.timelineEvent && typeof extra.timelineEvent === 'object' ? extra.timelineEvent : null;
  if (extra.isCompactDivider === true || message.isCompactDivider === true) return true;
  if (timeline && String(timeline.kind || '') === 'context-compaction') return true;
  return /^timeline:/.test(String(message.id || ''));
}

// 单条回答是否仍在流式（未落终态）。宿主在上下文压缩续写或工具执行间隙会把消息标成
// complete:true 但 extra.isRequestTerminal:false：请求仍在跑，不能按终态收起秒表。
function conversationUsageMessageLive(message) {
  if (!message || typeof message !== 'object') return false;
  if (conversationUsageSyntheticMessage(message)) return false;
  if (conversationUsageRole(message) !== 'assistant') return false;
  var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
  if (message.isCancelled === true || extra.isCancelled === true) return false;
  var status = extra.status || extra.protocolStatus || message.status || '';
  status = String(status).toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(completed|cancelled|canceled|done|failed|error|terminated|stopped|end)$/.test(status)) return false;
  // 宿主显式给出 isRequestTerminal 时以它为准：false 表示请求未结束（哪怕已出过快照），
  // true 表示请求已终态（即使 complete 还没翻）。
  if (Object.prototype.hasOwnProperty.call(extra, 'isRequestTerminal')) return extra.isRequestTerminal !== true;
  return message.complete !== true && extra.isEnd !== true && message.isEnd !== true;
}

function conversationUsageMessageText(message) {
  var parts = [];
  function add(text) { if (typeof text === 'string' && text) parts.push(text); }
  function collect(node, depth) {
    if (node == null || depth > 4) return;
    if (typeof node === 'string') { add(node); return; }
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) collect(node[i], depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    var type = String(node.type || '').toLowerCase();
    if (type && !/^(text|markdown|plain|paragraph|output_text|input_text)$/.test(type)) return;
    if (typeof node.text === 'string') { add(node.text); return; }
    if (typeof node.content === 'string') { add(node.content); return; }
    if (node.content !== undefined) collect(node.content, depth + 1);
    else if (node.value !== undefined) collect(node.value, depth + 1);
  }
  if (message && typeof message === 'object') {
    collect(message.content, 0);
    if (!parts.length) {
      var extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
      [message.text, message.prompt, extra.text, extra.prompt].forEach(add);
    }
  }
  return parts.join('\n').replace(/\s+/g, ' ').trim();
}

// 自动继续消息（如果未完成 继续执行 已完成则停止/回复已完成）由插件在中断后自动发出，
// 不是新的一轮用户对话；即使它们被宿主投影成 user 消息也不切轮。
function conversationUsageAutoContinue(message) {
  if (conversationUsageRole(message) !== 'user') return false;
  var text = conversationUsageMessageText(message);
  if (!text) return false;
  var compact = text.replace(/[，,。.;；:：!！?？"'“”‘’]/g, '').replace(/\s+/g, ' ').trim();
  if (!compact) return false;
  if (/^如果未完成.*继续执行/.test(compact) && /(?:已完成则)?(?:停止|回复)/.test(compact)) return true;
  return /如果未完成.*继续执行/.test(compact);
}

// CodeDaddy 上下文压缩后宿主会投影出内部 user 消息：压缩摘要（isSummary / isCompactInternal）
// 与自动续写（isCompactContinue）。它们由压缩流程生成，不是真人发起的新对话，不切轮。
// 不同版本把标记放在消息顶层、extra、providerData 或 _meta，逐层探测。
function conversationUsageInternalUser(message) {
  if (conversationUsageRole(message) !== 'user') return false;
  if (conversationUsageAutoContinue(message)) return true;
  var nodes = [message, message.extra, message.providerData, message._meta, message.metadata];
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    if (!node || typeof node !== 'object') continue;
    if (node.isCompactInternal === true || node.isCompactContinue === true ||
        node.isSummary === true || node.isCompactSummary === true ||
        node.isCompacted === true || node.isMeta === true || node.skipRun === true ||
        node.subCompactInternal === true || node.startsNewUserRequest === false ||
        node.hiddenContinue === true || node.hideUserInput === true ||
        String(node.acpPromptMode || '').toLowerCase() === 'steer') return true;
  }
  // 宿主投影到前端消息列表后常把 providerData / _meta 里的内部标记剥掉（只剩 id 与正文），
  // 压缩摘要与自动续写会因此被当成「真人消息」开出新轮、把耗时起点挪到压缩时刻：
  // 按 id 前缀（WorkBuddy/CodeDaddy 压缩摘要固定 cmp_ 开头）与正文特征再兜一层。
  if (/^cmp_/i.test(String(message.id || ''))) return true;
  var text = conversationUsageMessageText(message);
  if (text) {
    if (/<(?:conversation_history_summary|cb_summary|compact-request)\b/i.test(text) ||
        /<system-reminder[^>]*data-role=["']compact-summary["']/i.test(text) ||
        /^Please continue with the conversation based on the summarized context\b/i.test(text) ||
        /^Your task is to write a detailed and structured summary\b/i.test(text)) return true;
  }
  return false;
}

function collectConversationUsage(messages, liveHints, timing, requestUsage) {
  var source = Array.isArray(messages) ? messages : [];
  var timingMap = timing && typeof timing === 'object' ? timing : null;
  var byRequest = Object.create(null);
  var order = [];
  // 请求级真实用量（守护进程从会话 JSONL 的 providerData 汇总）：宿主 message.usage
  // 只有「末次调用输入 + 整请求输出累加」，既没有每次调用的输入总量，也没有真实
  // 解码时长，直接拿来算 Token/速度会出现 12K 这种明显偏小和几万 tok/s 的假读数。
  var requestUsageById = Object.create(null);
  var requestUsageIds = [];
  if (requestUsage && requestUsage.found && Array.isArray(requestUsage.requests)) {
    for (var ru = 0; ru < requestUsage.requests.length; ru++) {
      var ruItem = requestUsage.requests[ru];
      if (!ruItem || !ruItem.requestId) continue;
      var ruKey = String(ruItem.requestId);
      requestUsageById[ruKey] = ruItem;
      requestUsageIds.push(ruKey);
    }
  }
  function finite(value) {
    var number = Number(value);
    return isFinite(number) && number >= 0 ? number : null;
  }
  // 单请求真实用量归一：Token 口径与全局用量图表一致（每次调用：输入 + 输出 + 缓存写入），
  // 速度分母只用真实解码时长（每步 duration_ms - time_to_first_token_ms 之和），
  // 输入等待/prefill 与工具执行时间都不进分母。
  function requestUsageNumbers(item) {
    if (!item) return null;
    var calls = finite(item.calls);
    if (!(calls > 0)) return null;
    var inputTokens = finite(item.inputTokens) || 0;
    var outputTokens = finite(item.outputTokens) || 0;
    var cacheRead = finite(item.cacheRead) || 0;
    var cacheWrite = finite(item.cacheWrite) || 0;
    var tokens = inputTokens + outputTokens + cacheWrite;
    if (!(tokens > 0)) return null;
    return {
      calls: calls,
      inputTokens: inputTokens,
      outputTokens: outputTokens,
      cacheRead: cacheRead,
      cacheWrite: cacheWrite,
      tokens: tokens,
      credit: finite(item.credit) || 0,
      decodeMs: finite(item.decodeMs) || 0,
      thinkingTokens: finite(item.thinkingTokens) || 0,
    };
  }
  var requestUsageUsed = Object.create(null);
  function requestUsageFor(key) {
    var raw = requestUsageById[String(key)];
    if (!raw) return null;
    var numbers = requestUsageNumbers(raw);
    if (numbers) requestUsageUsed[String(key)] = true;
    return numbers;
  }
  // 请求 id 对不上时（个别产品/版本的请求标识口径不同）按消息创建时间就近认领
  // 还没被用过的真实请求；对不上超过 5 分钟就不硬套，继续退回宿主 usage。
  function requestUsageNearest(at) {
    if (!(at > 0)) return null;
    var bestId = '';
    var bestGap = Infinity;
    for (var ui = 0; ui < requestUsageIds.length; ui++) {
      var candidateId = requestUsageIds[ui];
      if (requestUsageUsed[candidateId]) continue;
      var raw = requestUsageById[candidateId];
      var started = Number(raw && raw.firstAt) || 0;
      if (!(started > 0)) continue;
      var gap = Math.abs(started - at);
      // 对不上超过 5 分钟就不硬套，宁可退回宿主 usage 也不张冠李戴。
      if (gap > 5 * 60 * 1000 || gap >= bestGap) continue;
      bestGap = gap;
      bestId = candidateId;
    }
    if (!bestId) return null;
    var numbers = requestUsageNumbers(requestUsageById[bestId]);
    if (numbers) requestUsageUsed[bestId] = true;
    return numbers;
  }
  // 已按请求级真实用量计入 records 的请求：流式续写时只在真实累计上补差值。
  var appliedByRequest = Object.create(null);
  function keyFor(message, index) {
    var extra = message && message.extra || {};
    return String(extra.conversationRequestId || message.requestId || message.id || ('message:' + index));
  }
  function isTerminal(message) {
    var extra = message && message.extra || {};
    if (!message) return false;
    // 时间线/压缩分隔符是宿主投影的合成消息，不是回答：无论 complete 是什么都不算终态回复。
    if (conversationUsageSyntheticMessage(message)) return false;
    // 用户手动停止时宿主把 isCancelled 写进 extra，这条 assistant 已经收尾；
    // 旧判定只看 complete/isRequestTerminal/isEnd，漏掉取消态就会让它一直被当成
    // streaming，state.live 永不释放，液面沸腾与机器人光流跟着一直转不平静。
    if (message.isCancelled === true || extra.isCancelled === true) return true;
    var status = extra.status || extra.protocolStatus || message.status || '';
    status = String(status).toLowerCase().replace(/[\s-]+/g, '_');
    if (/^(completed|cancelled|canceled|done|failed|error|terminated|stopped|end)$/.test(status)) return true;
    return (message.complete === true || extra.isRequestTerminal === true || extra.isEnd === true || message.isEnd === true) &&
      (!Object.prototype.hasOwnProperty.call(extra, 'isRequestTerminal') || extra.isRequestTerminal === true);
  }
  for (var i = 0; i < source.length; i++) {
    var message = source[i];
    var usage = message && message.usage;
    if (!usage || !isTerminal(message)) continue;
    var key = keyFor(message, i);
    var existing = byRequest[key];
    if (existing) {
      // Streaming updates may leave more than one terminal snapshot. Keep the
      // latest, richest snapshot for this request instead of adding it twice.
      var existingScore = (finite(existing.usage.lastTokens) || 0) + (finite(existing.usage.outputTokens) || 0);
      var nextScore = (finite(usage.lastTokens) || 0) + (finite(usage.outputTokens) || 0);
      // 终态快照可能被压缩分隔符隔开：轮次归属跟最终快照走，压缩后的续写才算进新的一轮。
      if (nextScore >= existingScore) {
        existing.message = message;
        existing.index = i;
      }
      continue;
    }
    byRequest[key] = { message: message, usage: usage, index: i };
    order.push(key);
  }

  // 轮次边界：一次真人用户对话算一轮。
  // - 上一轮已有助手终态后，真人用户再次发言 → 开新一轮（含耗时从这条用户消息起算）。
  // - 上下文压缩分隔符不切轮，压缩后的续写仍归当前轮。
  // - 自动继续消息（如果未完成 继续执行 已完成则停止/回复已完成）不切轮。
  // - 模型运行中排队/插话消费的用户消息（前一条不是助手终态）不切轮。
  // - 连续用户消息（还没有助手终态）留在同一轮。
  // live 与本轮统计都依赖轮次边界，先算好每个下标的轮次。
  var roleAt = [];
  var turnAt = [];
  var turnStartIndex = [];
  var turnCount = 0;
  var lastEvent = '';
  for (var t = 0; t < source.length; t++) {
    var turnMessage = source[t];
    var turnRole = conversationUsageRole(turnMessage);
    // 压缩分隔符、时间线事件是宿主投影的合成消息：既不是回答也不是用户发言，
    // 不能参与轮次边界与最后一条回答判定（它们常被追加到消息数组末尾）。
    if (conversationUsageSyntheticMessage(turnMessage)) {
      roleAt.push('');
      turnAt.push(turnCount);
      continue;
    }
    roleAt.push(turnRole);
    if (turnRole === 'assistant') {
      turnAt.push(turnCount);
      lastEvent = isTerminal(turnMessage) ? 'assistant-terminal' : 'assistant-live';
      continue;
    }
    if (turnRole === 'user') {
      if (conversationUsageInternalUser(turnMessage)) {
        // 压缩摘要与自动续写是宿主投影的内部消息：不切轮，也不改写上一事件状态。
        turnAt.push(turnCount);
        continue;
      }
      var startsNew = turnCount === 0 || lastEvent === 'assistant-terminal';
      if (startsNew) {
        turnCount++;
        turnStartIndex[turnCount] = t;
      }
      turnAt.push(turnCount);
      lastEvent = 'user';
      continue;
    }
    // system 等其他消息不参与轮次边界。
    turnAt.push(turnCount);
  }
  // 轮次起点时间：只认真实开启这一轮的用户消息创建时间，取不到为 0，卡片退回调用时长累加。
  function turnStartAt(turnIndex) {
    var startIndex = turnStartIndex[turnIndex];
    return startIndex == null ? 0 : conversationUsageTimeStart(source[startIndex]);
  }

  var models = Object.create(null);
  var records = [];
  var totalInputTokens = 0;
  var totalOutputTokens = 0;
  var totalCacheRead = 0;
  var totalCacheWrite = 0;
  var totalTokens = 0;
  var totalCredit = 0;
  var totalApiCalls = 0;
  var cacheMissCount = 0;
  var cacheReported = false;
  var creditKnown = true;
  var totalThinking = 0;
  var turns = [];
  function ensureUsageTurn(turnIndex) {
    if (!turns[turnIndex]) {
      turns[turnIndex] = {
        index: turnIndex, calls: 0, apiCalls: 0, tokens: 0, outputTokens: 0, thinking: 0,
        cacheWrite: 0, durationMs: 0, outputMs: 0, credit: 0, creditKnown: true, startedAt: 0, finishedAt: 0,
        lastAssistantIndex: -1, lastAssistantId: '', modelId: '', modelName: '', requestId: '', requestIds: [],
        userIndex: turnStartIndex[turnIndex] == null ? -1 : turnStartIndex[turnIndex],
        // 本轮耗时口径：真实开启这一轮的用户消息发出 → 本轮最后一条回答终态，缺失时退回生成耗时累加。
        userStartedAt: turnStartAt(turnIndex),
        completed: false,
      };
    }
    return turns[turnIndex];
  }
  // 带助手终态回复（含限流、错误、取消、手动中断）就算一轮并出卡：
  // 即便这条终态回复没有 usage，也要建轮并存下回答 id，供消息卡定位与「共 N 轮」统计。
  for (var tmsg = 0; tmsg < source.length; tmsg++) {
    if (roleAt[tmsg] !== 'assistant') continue;
    var tm = source[tmsg];
    if (conversationUsageSyntheticMessage(tm) || !isTerminal(tm)) continue;
    var tmId = String(tm.id || '');
    var tmTurn = ensureUsageTurn(turnAt[tmsg] || 0);
    tmTurn.completed = true;
    tmTurn.lastAssistantIndex = tmsg;
    tmTurn.lastAssistantId = tmId;
    var tmFinish = conversationUsageFinishTime(tm);
    if (tmFinish > tmTurn.finishedAt) tmTurn.finishedAt = tmFinish;
    var tmStart = conversationUsageTimeStart(tm);
    var tmProcessing = conversationUsageProcessingStarted(tm);
    if (tmProcessing > 0 && (!tmStart || tmProcessing < tmStart)) tmStart = tmProcessing;
    if (tmStart > 0 && (!tmTurn.startedAt || tmStart < tmTurn.startedAt)) tmTurn.startedAt = tmStart;
    // 用户消息不在当前窗口（或压缩后首条用户消息被折叠掉）时，用回答消息上的处理起点兜底。
    if (tmProcessing > 0 && (!tmTurn.userStartedAt || tmProcessing < tmTurn.userStartedAt)) tmTurn.userStartedAt = tmProcessing;
  }
  for (var j = 0; j < order.length; j++) {
    var item = byRequest[order[j]];
    var message = item.message;
    var usage = message.usage || (message.extra && message.extra.usage) || message.usageMetadata || {};
    var extra = message.extra || {};
    var input = finite(usage.inputTokens);
    var output = finite(usage.outputTokens);
    var last = finite(usage.lastTokens);
    var hasInputOutput = input !== null || output !== null;
    input = input || 0;
    output = output || 0;
    var tokens = hasInputOutput ? input + output : (last || 0);
    if (tokens === 0 && last !== null && last > 0) tokens = last;
    var cacheRead = conversationUsageCacheRead(usage, message);
    var cacheWrite = conversationUsageCacheWrite(usage, message);
    var promptTokens = conversationUsagePromptTokens(input, cacheRead, cacheWrite);
    var contextTokens = conversationUsageContextTokens(usage) || promptTokens;
    var contextLimit = conversationUsageContextLimit(usage);
    var reportsCache = conversationUsageReportsCache(usage, message);
    if (reportsCache) cacheReported = true;
    if (reportsCache && promptTokens >= CONVERSATION_USAGE_THRESHOLDS.cacheMissInputFloor &&
      conversationUsageCacheHitPct(cacheRead, promptTokens) === null) cacheMissCount++;
    var credit = finite(usage.credit);
    var thinking = conversationUsageThinkingTokens(usage);
    var startedAt = conversationUsageTimeStart(message);
    var processingStarted = conversationUsageProcessingStarted(message);
    if (processingStarted > 0 && (!startedAt || processingStarted < startedAt)) startedAt = processingStarted;
    // 完成时间只认真正的完成字段：缺失时宁可留 0 走生成耗时兜底，也不能拿 createdAt 当完成时刻。
    var finishedAt = conversationUsageFinishTime(message);
    var durationMs = startedAt > 0 && finishedAt > startedAt ? finishedAt - startedAt : 0;
    // CodeBuddy CN 不给 finishedAt，只给 usage.elapsedMs（含工具耗时）。
    // 不补这一段时间，卡片上的「速度 / 耗时」会永远显示 —。
    var hostElapsedMs = finite(usage.elapsedMs);
    if (!durationMs && hostElapsedMs > 0) {
      durationMs = hostElapsedMs;
      if (!(finishedAt > startedAt) && startedAt > 0) finishedAt = startedAt + hostElapsedMs;
    }
    var modelId = String(extra.modelId || usage.modelId || message.modelId || 'unknown-model');
    var modelName = String(extra.modelName || usage.modelName || extra.model || message.modelName || modelId || '未知模型');
    var recordKey = String(order[j]);
    var recordTurnIndex = turnAt[item.index] || 0;
    // 逐次 API 调用的真实用量优先：宿主 inputTokens 只是最后一次调用的提示词大小，
    // outputTokens 才是整请求累加，直接用会让 Token 既不是「各次调用输入+输出之和」
    // 也对不上全局用量图表；这里统一成与全局统计相同的口径。
    var requestNumbers = requestUsageFor(recordKey);
    if (!requestNumbers) requestNumbers = requestUsageNearest(startedAt);
    if (requestNumbers) {
      input = requestNumbers.inputTokens;
      output = requestNumbers.outputTokens;
      cacheRead = requestNumbers.cacheRead;
      cacheWrite = requestNumbers.cacheWrite;
      tokens = requestNumbers.tokens;
      // 请求级 inputTokens 已含缓存命中（prompt_tokens 语义），不能再叠加 cacheRead。
      promptTokens = input;
      if (requestNumbers.cacheRead > 0 || requestNumbers.cacheWrite > 0) {
        reportsCache = true;
        cacheReported = true;
      }
      if (requestNumbers.thinkingTokens > 0) thinking = requestNumbers.thinkingTokens;
      if (credit === null && requestNumbers.credit > 0) credit = requestNumbers.credit;
      appliedByRequest[recordKey] = requestNumbers;
    }
    // 速度分母：优先用每步真实解码时长（时长 - 首Token 时间，已剔除 prefill 与工具间隙）；
    // 拿不到请求级数据时才退回「首输出 → 终态」观察区间 / 宿主生成耗时 / 墙钟。
    var observedOutputMs = timingMap && timingMap[recordKey] ? finite(timingMap[recordKey].outputMs) || 0 : 0;
    var outputMs = requestNumbers && requestNumbers.decodeMs > 0
      ? requestNumbers.decodeMs
      : (observedOutputMs > 0 ? observedOutputMs : (hostElapsedMs > 0 ? hostElapsedMs : durationMs));
    var record = { modelId: modelId, modelName: modelName, inputTokens: input, outputTokens: output,
      cacheRead: cacheRead, cacheWrite: cacheWrite, promptTokens: promptTokens,
      lastTokens: contextTokens, maxAllowedSize: contextLimit, cacheReported: reportsCache,
      tokens: tokens, credit: credit, thinking: thinking, durationMs: durationMs,
      // outputMs 只当速度分母；durationMs / finishedAt 继续服务耗时展示。
      outputMs: outputMs,
      // 真实 API 调用次数（请求级数据可得时）：一轮里模型可能被调用几十上百次。
      apiCalls: requestNumbers ? requestNumbers.calls : 0,
      // 子智能体用量按父请求回填本轮：请求 id 与轮次下标只在聚合内部使用。
      requestId: recordKey, turnIndex: recordTurnIndex,
      finishedAt: finishedAt };
    records.push(record);
    if (!models[modelId]) models[modelId] = { modelId: modelId, modelName: modelName, calls: 0, apiCalls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, credit: 0, cacheRead: 0, creditKnown: true };
    var model = models[modelId];
    model.calls++;
    model.apiCalls += requestNumbers ? requestNumbers.calls : 0;
    model.inputTokens += input;
    model.outputTokens += output;
    model.tokens += tokens;
    model.cacheRead += cacheRead;
    if (credit === null) { model.creditKnown = false; creditKnown = false; }
    else { model.credit += credit; totalCredit += credit; }
    totalInputTokens += input;
    totalOutputTokens += output;
    totalCacheRead += cacheRead;
    totalCacheWrite += cacheWrite;
    totalTokens += tokens;
    totalThinking += thinking;
    var turnIndex = recordTurnIndex;
    var turn = ensureUsageTurn(turnIndex);
    turn.completed = true;
    turn.requestId = recordKey;
    // 一轮里可能有多次请求（生成中追加指令），requestIds 全部留下按父请求回填子智能体。
    if (turn.requestIds.indexOf(recordKey) < 0) turn.requestIds.push(recordKey);
    turn.calls++;
    if (requestNumbers) {
      turn.apiCalls += requestNumbers.calls;
      totalApiCalls += requestNumbers.calls;
    }
    turn.tokens += tokens;
    turn.outputTokens += output;
    turn.thinking += thinking;
    turn.cacheWrite += cacheWrite;
    turn.durationMs += durationMs;
    turn.outputMs += outputMs;
    if (credit === null) turn.creditKnown = false;
    else turn.credit += credit;
    if (item.index >= turn.lastAssistantIndex || !turn.lastAssistantId) {
      turn.lastAssistantIndex = item.index;
      // 消息末尾的用量卡要靠回答消息 id 对齐宿主 DOM，同时记下本轮模型。
      // 压缩后续写没有 usage 但已落终态时，终态循环已把 id 指向最后一条续写，
      // 不能再被压缩前那份合并快照的旧 id 覆盖回去。
      turn.lastAssistantId = String(message.id || '');
    }
    turn.modelId = modelId;
    turn.modelName = modelName;
    if (finishedAt > turn.finishedAt) turn.finishedAt = finishedAt;
    if (startedAt > 0 && (!turn.startedAt || startedAt < turn.startedAt)) turn.startedAt = startedAt;
    if (processingStarted > 0 && (!turn.userStartedAt || processingStarted < turn.userStartedAt)) turn.userStartedAt = processingStarted;
  }
  // 本轮耗时起点只认真实开启这一轮的用户消息，不再受压缩分隔符影响。
  for (var tc = 0; tc < turns.length; tc++) {
    if (!turns[tc]) continue;
    // 起点不得晚于本轮第一条消息（兼容 CodeBuddy CN 历史记录里分隔符/投影时间的异常值）。
    if (turns[tc].userStartedAt > 0 && turns[tc].startedAt > 0 && turns[tc].userStartedAt > turns[tc].startedAt) {
      turns[tc].userStartedAt = turns[tc].startedAt;
    }
  }
  var lastUserIndex = -1;
  var lastAssistantIndex = -1;
  for (var s = source.length - 1; s >= 0; s--) {
    var scanMessage = source[s];
    // 时间线/压缩分隔符是合成消息，不能当「最后一条回答」；压缩摘要/自动续写等内部
    // user 消息也不是真人新发言，不能当成对话起点（否则压缩后 live 会退化成等待态）。
    if (conversationUsageSyntheticMessage(scanMessage)) continue;
    if (lastAssistantIndex < 0 && roleAt[s] === 'assistant') lastAssistantIndex = s;
    else if (lastUserIndex < 0 && roleAt[s] === 'user' && !conversationUsageInternalUser(scanMessage)) lastUserIndex = s;
    if (lastAssistantIndex >= 0 && lastUserIndex >= 0) break;
  }
  // 进行中只做展示，绝不写进 records 与累计，避免半截用量被算两次。
  var live = null;
  if (lastAssistantIndex > lastUserIndex) {
    var liveMessage = source[lastAssistantIndex];
    if (liveMessage && conversationUsageMessageLive(liveMessage)) {
      var liveStartAt = conversationUsageTimeStart(liveMessage);
      var liveProcessingAt = conversationUsageProcessingStarted(liveMessage);
      if (liveProcessingAt > 0 && (!liveStartAt || liveProcessingAt < liveStartAt)) liveStartAt = liveProcessingAt;
      var liveUsage = liveMessage.usage || {};
      var liveExtra = liveMessage.extra || {};
      // 宿主在生成过程中就把当前累计消耗写进 usage.credit（客户端自己也是这么实时显示的），
      // 只有「这个请求已经作为终态快照计过一次」才不重复吃这份实时值。
      var liveRecorded = byRequest[keyFor(liveMessage, lastAssistantIndex)] || null;
      var liveRecordedUsage = liveRecorded && liveRecorded.usage ? liveRecorded.usage : null;
      var liveRequestKey = keyFor(liveMessage, lastAssistantIndex);
      var liveRequestNumbers = requestUsageFor(liveRequestKey);
      if (!liveRequestNumbers) liveRequestNumbers = requestUsageNearest(conversationUsageTimeStart(liveMessage));
      var liveApplied = appliedByRequest[liveRequestKey] || null;
      // 实际输出时长：优先用逐次调用的真实解码时长；没有请求级数据时退回
      // 「首输出 → 此刻」的观察区间 / 宿主生成耗时（usage.elapsedMs）。
      var liveObservedMs = timingMap && timingMap[liveRequestKey]
        ? finite(timingMap[liveRequestKey].outputMs) || 0 : 0;
      var hostLiveGenerationMs = finite(liveUsage.elapsedMs) || 0;
      var liveOutputMs = liveRequestNumbers && liveRequestNumbers.decodeMs > 0
        ? liveRequestNumbers.decodeMs
        : (liveObservedMs > 0 ? liveObservedMs : hostLiveGenerationMs);
      var liveInput = finite(liveUsage.inputTokens) || 0;
      var liveOutput = finite(liveUsage.outputTokens) || 0;
      var liveHasInputOutput = finite(liveUsage.inputTokens) !== null || finite(liveUsage.outputTokens) !== null;
      var liveTokens = liveHasInputOutput ? liveInput + liveOutput : (finite(liveUsage.lastTokens) || 0);
      var liveCacheRead = conversationUsageCacheRead(liveUsage, liveMessage);
      var liveCacheWrite = conversationUsageCacheWrite(liveUsage, liveMessage);
      var liveCredit = finite(liveUsage.credit);
      var liveCalls = 0;
      if (liveRequestNumbers) {
        // 流式期间同样按逐次调用的真实累计展示：Token 单调递增，不会出现宿主
        // 「末次输入 + 整请求输出」拼出来的 12K 假读数；速度用真实解码时长做分母。
        liveInput = liveRequestNumbers.inputTokens;
        liveOutput = liveRequestNumbers.outputTokens;
        liveTokens = liveRequestNumbers.tokens;
        liveCacheRead = liveRequestNumbers.cacheRead;
        liveCacheWrite = liveRequestNumbers.cacheWrite;
        liveCalls = liveRequestNumbers.calls;
      }
      var recordedInput = liveRecordedUsage ? finite(liveRecordedUsage.inputTokens) || 0 : 0;
      var recordedOutput = liveRecordedUsage ? finite(liveRecordedUsage.outputTokens) || 0 : 0;
      var recordedHasInputOutput = liveRecordedUsage &&
        (finite(liveRecordedUsage.inputTokens) !== null || finite(liveRecordedUsage.outputTokens) !== null);
      var recordedTokens = liveRecordedUsage
        ? (recordedHasInputOutput ? recordedInput + recordedOutput : (finite(liveRecordedUsage.lastTokens) || 0))
        : 0;
      var recordedCacheRead = liveRecordedUsage ? conversationUsageCacheRead(liveRecordedUsage, liveRecorded) : 0;
      var recordedCacheWrite = liveRecordedUsage ? conversationUsageCacheWrite(liveRecordedUsage, liveRecorded) : 0;
      var recordedCredit = liveRecordedUsage ? finite(liveRecordedUsage.credit) : null;
      var recordedGenerationMs = liveRecordedUsage ? finite(liveRecordedUsage.elapsedMs) || 0 : 0;
      if (liveApplied) {
        // 同一请求已按请求级真实用量计过：增量以已计入的那份为准。
        recordedInput = liveApplied.inputTokens;
        recordedOutput = liveApplied.outputTokens;
        recordedTokens = liveApplied.tokens;
        recordedCacheRead = liveApplied.cacheRead;
        recordedCacheWrite = liveApplied.cacheWrite;
        recordedCredit = liveApplied.credit;
        recordedGenerationMs = liveApplied.decodeMs;
      }
      // CodeDaddy 压缩上下文后，同一请求会同时留有 complete 的旧快照和 continue 流式消息。
      // 旧快照已经进过 records：会话合计只补「续写超过旧快照的增量」，既不能整条丢掉
      // （会话指标卡住），也不能整条再加一遍（落定时翻倍）。
      var liveHasBase = !!(liveRecordedUsage || liveApplied);
      var sessionTokens = liveHasBase ? Math.max(0, liveTokens - recordedTokens) : liveTokens;
      var sessionInputTokens = liveHasBase ? Math.max(0, liveInput - recordedInput) : liveInput;
      var sessionOutputTokens = liveHasBase ? Math.max(0, liveOutput - recordedOutput) : liveOutput;
      var sessionCacheRead = liveHasBase ? Math.max(0, liveCacheRead - recordedCacheRead) : liveCacheRead;
      var sessionCacheWrite = liveHasBase ? Math.max(0, liveCacheWrite - recordedCacheWrite) : liveCacheWrite;
      var sessionCredit = liveCredit === null ? null
        : (liveHasBase && recordedCredit !== null ? Math.max(0, liveCredit - recordedCredit) : liveCredit);
      var sessionGenerationMs = liveHasBase ? Math.max(0, liveOutputMs - recordedGenerationMs) : liveOutputMs;
      live = {
        phase: 'streaming',
        // 子智能体运行按父请求 id 挂回本轮，避免流式期间挂到上一轮。
        requestId: liveRequestKey,
        startedAt: liveStartAt,
        tokens: liveTokens,
        apiCalls: liveCalls,
        requestUsage: !!liveRequestNumbers,
        outputTokens: liveOutput,
        inputTokens: liveInput,
        cacheRead: liveCacheRead,
        cacheWrite: liveCacheWrite,
        credit: liveCredit,
        creditKnown: liveCredit !== null,
        // 已有终态快照时只把增量计进会话；没有增量就把这一拍视为“已经计过”。
        addToTotal: !liveHasBase || sessionTokens > 0 || sessionCacheRead > 0 ||
          sessionCacheWrite > 0 || (sessionCredit || 0) > 0 || sessionGenerationMs > 0,
        sessionCalls: liveHasBase ? 0 : 1,
        sessionApiCalls: liveHasBase
          ? (liveApplied ? Math.max(0, liveCalls - liveApplied.calls) : 0)
          : liveCalls,
        sessionTokens: sessionTokens,
        sessionInputTokens: sessionInputTokens,
        sessionOutputTokens: sessionOutputTokens,
        sessionCacheRead: sessionCacheRead,
        sessionCacheWrite: sessionCacheWrite,
        sessionCredit: sessionCredit,
        sessionCreditKnown: sessionCredit !== null,
        sessionRecordedDurationMs: liveRecorded
          ? Math.max(0, conversationUsageFinishTime(liveRecorded) - conversationUsageTimeStart(liveRecorded)) : 0,
        sessionRecordedGenerationMs: recordedGenerationMs,
        modelId: String(liveExtra.modelId || liveUsage.modelId || liveMessage.modelId || ''),
        modelName: String(liveExtra.modelName || liveUsage.modelName || liveExtra.model || liveMessage.modelName || liveExtra.modelId || ''),
        // CN 的 usage.elapsedMs 是宿主统计的生成耗时；流式速度用它，
        // 避免 steering 续写时用「本条消息 createTime 到此刻」算出上千 tok/s。
        hostElapsedMs: hostLiveGenerationMs,
        outputMs: liveOutputMs,
      };
    }
  }
  if (!live && lastUserIndex >= 0 && lastUserIndex > lastAssistantIndex) {
    live = {
      phase: 'waiting',
      startedAt: conversationUsageTimeStart(source[lastUserIndex]),
      outputTokens: 0, inputTokens: 0, cacheRead: 0, cacheWrite: 0, modelName: '',
      credit: null, creditKnown: false, addToTotal: false, modelId: '',
    };
  }
  // 主对话消息已落终态，但会话级仍在运行（子 agent 正在执行工具/生成）时，
  // 维持一份只驱动动效的 live：液面沸腾与机器人光流靠它继续，不能因为父消息
  // 先落定就误判成「整段回答停了」。排队不等于运行：只有明确运行中标记才算，
  // 单纯 isPending/pendingItemCount 不维持 live。传 liveHints 的调用方（面板主链）
  // 才会拿到这份动效 live；单测与纯数据场景不传则行为完全不变。
  var hints = liveHints && typeof liveHints === 'object' ? liveHints : null;
  var sessionRunning = !!(hints && hints.sessionRunning);
  if (!live && sessionRunning) {
    live = {
      phase: 'streaming',
      startedAt: Date.now(),
      outputTokens: 0, inputTokens: 0, cacheRead: 0, cacheWrite: 0,
      modelName: '', modelId: '',
      credit: null, creditKnown: false, addToTotal: false,
      sessionCalls: 0, sessionTokens: 0, sessionInputTokens: 0, sessionOutputTokens: 0,
      sessionCacheRead: 0, sessionCacheWrite: 0, sessionCredit: null, sessionCreditKnown: false,
      subagentOnly: true,
    };
  }
  if (live && !live.startedAt) live.startedAt = Date.now();
  if (live) live.elapsedMs = Math.max(0, Date.now() - live.startedAt);
  // 流式中的这一轮也要能出卡：只等回答完成才渲染，指标卡就总是「最后才出现」，
  // 而 token / 耗时 / 速度本来就是每秒在变的。这里单列一份 liveTurn 给卡片用，
  // 不写进 records / turns，半截用量不会被累计两次。
  var liveTurn = null;
  if (live && !live.subagentOnly) {
    // 流式那一轮：即使宿主还没给消息 id，也要先把卡建出来（id 为空时按位置挂到
    // 最后一条回答上）。等待回答的间隙同样出卡，数字从 0 开始走。
    var liveTurnIndex = live.phase === 'streaming' && lastAssistantIndex >= 0
      ? (turnAt[lastAssistantIndex] || 0)
      : (lastUserIndex >= 0 ? (turnAt[lastUserIndex] || 0) : 0);
    var liveMessage = live.phase === 'streaming' && lastAssistantIndex >= 0 ? source[lastAssistantIndex] : null;
    var liveTurnStart = turnStartAt(liveTurnIndex);
    // 真实用户消息不在当前窗口或被压缩折叠时，用回答消息上的处理起点兜底，
    // 秒表才不会从 0（或消息创建时刻）才开始走。
    var liveTurnProcessing = conversationUsageProcessingStarted(liveMessage);
    if (liveTurnProcessing > 0 && (!liveTurnStart || liveTurnProcessing < liveTurnStart)) liveTurnStart = liveTurnProcessing;
    // 与历史轮次同一条口径：起点不得晚于本轮第一条消息。
    if (liveTurnStart > 0 && live.startedAt > 0 && liveTurnStart > live.startedAt) liveTurnStart = live.startedAt;
    liveTurn = {
      index: liveTurnIndex,
      lastAssistantId: String(liveMessage && liveMessage.id || ''),
      requestId: live.requestId || '',
      streaming: true,
      calls: live.phase === 'streaming' ? 1 : 0,
      apiCalls: live.apiCalls || 0,
      tokens: live.tokens != null ? live.tokens : ((live.inputTokens || 0) + (live.outputTokens || 0)),
      outputTokens: live.outputTokens || 0,
      // 进行中的积分也走宿主的实时值：卡上的「本轮积分」不再等这一轮结束才出数字。
      credit: live.credit,
      creditKnown: live.creditKnown === true,
      thinking: 0,
      startedAt: live.startedAt,
      finishedAt: 0,
      durationMs: finite(live.hostElapsedMs) || 0,
      // 速度分母：逐次调用的真实解码时长（无请求级数据时为首输出 → 此刻的观察区间），
      // 输入等待与工具间隙都不进这里。
      outputMs: finite(live.outputMs) || 0,
      userStartedAt: liveTurnStart,
      modelId: String(liveMessage && liveMessage.modelId || ''),
      modelName: live.modelName || '',
    };
  }
  // 会话指标与本轮指标走同一份实时读数：进行中的这一轮只要宿主已经给出用量，
  // 就先按「已完成合计 + 本轮实时值」显示，不必等它落定。这份增量只加在会话
  // 展示值上，不写进 records / turns / 累计字段；这一轮落定后实时值退出、终态
  // 记录补进来，数字连续且不会被累加两次。
  // 即使这一拍没有新的 Token / 积分增量也要给出增量对象：耗时秒表还在走，
  // 不能因为用量持平就让「会话耗时」停在上一拍。
  var liveSession = null;
  if (live && !live.subagentOnly) {
    var liveSpanMs = 0;
    // 生成耗时另存一份：算速度用它，避免 steering 续写把 tok/s 算出天文数字。
    var liveGenerationMs = 0;
    if (live.phase === 'streaming') {
      if (live.startedAt) liveSpanMs = Math.max(0, Date.now() - live.startedAt);
      liveGenerationMs = finite(live.outputMs) || 0;
      if (!liveSpanMs) liveSpanMs = liveGenerationMs;
    }
    // 同一请求已有终态快照时只补超出部分：本轮卡仍显示宿主给出的完整读数，
    // 会话合计和模型明细才用这份增量，落定时不会重复加一遍。
    var sessionDurationMs = live.sessionRecordedDurationMs > 0
      ? Math.max(0, liveSpanMs - live.sessionRecordedDurationMs) : liveSpanMs;
    // 会话「耗时」与「本轮耗时」同一个秒表：从本轮用户消息发出算起。
    // 这一轮已经被终态记录按墙钟计入时，只补记录终点之后的那一段，
    // 单轮会话两处相等，多轮会话的会话耗时等于各轮耗时之和。
    // 缺时间字段的轮次不走墙钟，仍按调用时长口径补差额。
    var liveTurnRecord = turns[liveTurn.index] || null;
    var liveTurnWallBase = 0;
    var liveTurnWallCounted = false;
    if (liveTurnRecord && liveTurnRecord.userStartedAt > 0 &&
      liveTurnRecord.finishedAt > liveTurnRecord.userStartedAt) {
      liveTurnWallBase = liveTurnRecord.finishedAt;
      liveTurnWallCounted = true;
    }
    if (liveTurn.userStartedAt > 0 && (!liveTurnRecord || liveTurnWallCounted)) {
      sessionDurationMs = Math.max(0, Date.now() - Math.max(liveTurn.userStartedAt, liveTurnWallBase));
    }
    var sessionGenerationMs = live.sessionRecordedGenerationMs > 0
      ? Math.max(0, liveGenerationMs - live.sessionRecordedGenerationMs) : liveGenerationMs;
    liveSession = {
      calls: live.sessionCalls || 0,
      tokens: live.sessionTokens || 0,
      inputTokens: live.sessionInputTokens || 0,
      outputTokens: live.sessionOutputTokens || 0,
      cacheRead: live.sessionCacheRead || 0,
      cacheWrite: live.sessionCacheWrite || 0,
      credit: live.sessionCreditKnown ? live.sessionCredit : 0,
      creditKnown: !!live.sessionCreditKnown,
      durationMs: sessionDurationMs,
      // 算速度用的实际输出耗时（已剔除输入等待与工具间隙），与展示用耗时分开。
      generationMs: sessionGenerationMs,
    };
  }
  turns = turns.filter(function (turn) { return !!turn; });
  // 会话总耗时 = 各轮「本轮耗时」之和：用户消息发出 → 本轮最后一条回答完成。
  // 以前按每条回答的起止逐条累加，用户发出到回答建消息之间的等待会被漏掉，
  // 单轮会话也会出现「会话耗时」比「本轮耗时」短一截，看起来像没有实时同步。
  // 缺时间字段的轮次退回该轮调用时长累加，与卡片上的兜底口径一致。
  var totalTurnDurationMs = 0;
  for (var td = 0; td < turns.length; td++) {
    var durationTurn = turns[td];
    var turnWallMs = durationTurn.userStartedAt > 0 && durationTurn.finishedAt > durationTurn.userStartedAt
      ? durationTurn.finishedAt - durationTurn.userStartedAt : 0;
    totalTurnDurationMs += turnWallMs > 0 ? turnWallMs : durationTurn.durationMs;
  }

  // 工具调用明细：从消息内容块里聚合，用于上下文明细展开。
  // MCP 工具名形如 mcp__<server>__<tool>，子智能体固定是 Task / Agent。
  var toolCounts = Object.create(null);
  var mcpCounts = Object.create(null);
  var mcpToolCounts = Object.create(null);
  var skillCounts = Object.create(null);
  var toolSummary = { calls: 0, subagents: 0, tools: [], mcp: [], mcpTools: [], skills: [], messages: source.length };
  var bumpTool = function (map, name) {
    if (!name) return;
    map[name] = (map[name] || 0) + 1;
  };
  var rankedTools = function (map) {
    var list = Object.keys(map).map(function (name) { return { name: name, count: map[name] }; });
    list.sort(function (a, b) { return b.count - a.count || a.name.localeCompare(b.name); });
    return list.slice(0, 10);
  };
  for (var c = 0; c < source.length; c++) {
    var blocks = source[c] && Array.isArray(source[c].content) ? source[c].content : null;
    if (!blocks) continue;
    for (var b = 0; b < blocks.length; b++) {
      var block = blocks[b];
      if (!block || typeof block !== 'object') continue;
      var type = String(block.type || '');
      if (type === 'tool-call') {
        var tool = block.tool && typeof block.tool === 'object' ? block.tool : block;
        var toolName = String(tool.name || tool.toolName || block.name || '');
        if (!toolName) continue;
        toolSummary.calls++;
        bumpTool(toolCounts, toolName);
        if (/^mcp__/.test(toolName)) {
          bumpTool(mcpCounts, toolName.split('__')[1] || 'mcp');
          bumpTool(mcpToolCounts, toolName.split('__').slice(2).join('__') || toolName);
        }
        if (/^(task|agent)$/i.test(toolName)) toolSummary.subagents++;
        if (/skill/i.test(toolName)) bumpTool(skillCounts, toolName);
      } else if (/subagent/i.test(type)) {
        toolSummary.subagents++;
      } else if (/skill/i.test(type)) {
        bumpTool(skillCounts, String(block.name || block.skillName || block.skillId || '技能'));
      }
    }
  }
  toolSummary.tools = rankedTools(toolCounts);
  toolSummary.mcp = rankedTools(mcpCounts);
  toolSummary.mcpTools = rankedTools(mcpToolCounts);
  toolSummary.skills = rankedTools(skillCounts);

  // 生成中的这一轮用量也要落到模型行上：会话合计已经含实时值，
  // 模型明细不含的话，展开后各行加起来会跟会话那一行对不上。
  if (live && live.addToTotal && live.modelId) {
    var liveModel = models[live.modelId];
    if (!liveModel) {
      liveModel = models[live.modelId] = { modelId: live.modelId, modelName: live.modelName || live.modelId,
        calls: 0, apiCalls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, credit: 0, cacheRead: 0, creditKnown: true };
    }
    // Token / 次数 / 缓存跟着会话一起实时涨：只加积分会让「各行之和」落后会话那一行。
    if (liveSession) {
      liveModel.calls += liveSession.calls;
      liveModel.apiCalls += (live.sessionApiCalls || 0);
      liveModel.tokens += liveSession.tokens;
      liveModel.inputTokens += liveSession.inputTokens;
      liveModel.outputTokens += liveSession.outputTokens;
      liveModel.cacheRead += liveSession.cacheRead;
    }
    // 积分未知时只跳过积分，不回退 Token；同请求续写只加超出终态快照的增量。
    if (liveSession && liveSession.creditKnown) liveModel.credit += liveSession.credit;
  }

  var lastRecord = records.length ? records[records.length - 1] : null;
  // 「共 N 轮」按真实对话轮次：已完成轮次（含有终态回复但没有 usage 的轮次）
  // 加上正在输出中的当前轮；只有用户消息还没开始回答的等待阶段不提前占一轮。
  var roundKeys = Object.create(null);
  var roundCount = 0;
  for (var rt = 0; rt < turns.length; rt++) {
    var roundTurn = turns[rt];
    if (!roundTurn || roundTurn.completed === false) continue;
    var roundKey = String(roundTurn.index);
    if (roundKeys[roundKey]) continue;
    roundKeys[roundKey] = true;
    roundCount++;
  }
  if (liveTurn && (Number(liveTurn.calls) > 0 || Number(liveTurn.tokens) > 0 || liveTurn.lastAssistantId)) {
    var liveRoundKey = String(liveTurn.index);
    if (!roundKeys[liveRoundKey]) {
      roundKeys[liveRoundKey] = true;
      roundCount++;
    }
  }
  return {
    records: records,
    lastRecord: lastRecord,
    models: Object.keys(models).map(function (id) { return models[id]; }),
    calls: records.length,
    apiCalls: totalApiCalls,
    rounds: roundCount,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    cacheRead: totalCacheRead,
    cacheWrite: totalCacheWrite,
    thinkingTokens: totalThinking,
    turns: turns,
    liveTurn: liveTurn,
    // 会话展示值的实时增量（进行中始终存在；已计入终态的部分只补耗时差额）。
    liveSession: liveSession,
    live: live,
    toolSummary: toolSummary,
    cacheMissCount: cacheMissCount,
    cacheReported: cacheReported,
    tokens: totalTokens,
    credit: totalCredit,
    creditKnown: creditKnown,
    durationMs: totalTurnDurationMs,
  };
}

// 子智能体用量：宿主只把子智能体的积分并进主消息 usage.credit，
// Token 与输出 Token 不进 message，需要从会话目录的 subagents 摘要补进来。
// 只叠加展示合计与模型行，不改 records 与 timing：并行任务的生成耗时
// 混进主对话的 tok/s 会让速度读数失真。
function applySubagentUsage(state, data) {
  if (!state || !data || !Array.isArray(data.runs) || !data.runs.length) return state;
  var addedTokens = 0;
  var addedOutput = 0;
  var addedCalls = 0;
  var addedDecodeMs = 0;
  // 进行中的子智能体输出并进实时速度样本；已落定的那部分随本轮 outputTokens
  // 一起进会话平均速度（usageTurnWeightedSpeed 按轮次聚合），不再单独记账。
  var liveOutput = 0;
  var liveDecodeMs = 0;
  for (var i = 0; i < data.runs.length; i++) {
    var run = data.runs[i] || {};
    var tokens = Math.max(0, Number(run.tokens) || 0);
    if (!(tokens > 0)) continue;
    // 只认当前消息窗口里的父请求：被裁剪的历史轮次、废弃分支和宿主一样
    // 不计入会话合计，否则会话总计会比逐轮卡片多出一截，看起来就是算错了。
    var requestId = String(run.parentRequestId || '');
    if (!requestId) continue;
    var turn = null;
    if (state.liveTurn && String(state.liveTurn.requestId || '') === requestId) {
      turn = state.liveTurn;
    }
    if (!turn) {
      var turns = state.turns || [];
      for (var t = 0; t < turns.length; t++) {
        var candidate = turns[t];
        if (!candidate) continue;
        if (String(candidate.requestId || '') === requestId ||
            (Array.isArray(candidate.requestIds) && candidate.requestIds.indexOf(requestId) >= 0)) {
          turn = candidate;
          break;
        }
      }
    }
    if (!turn) continue;
    var output = Math.max(0, Number(run.outputTokens) || 0);
    var input = Math.max(0, Number(run.inputTokens) || 0);
    var cacheRead = Math.max(0, Number(run.cacheRead) || 0);
    var modelId = String(run.modelId || '');
    var modelName = String(run.modelName || modelId || '子智能体');
    // 子智能体每次步骤都是一次真实 API 调用，解码时长必须同步补进本轮分母，
    // 否则分子有它的输出、分母只有主对话耗时，速度会被硬生生抬高。
    var runCalls = Math.max(1, Math.round(Number(run.calls) || Number(run.steps) || 1));
    var decodeMs = Math.max(0, Number(run.decodeMs) || 0);
    addedTokens += tokens;
    addedOutput += output;
    addedCalls += runCalls;
    addedDecodeMs += decodeMs;
    if (turn === state.liveTurn) {
      liveOutput += output;
      liveDecodeMs += decodeMs;
    }
    turn.tokens += tokens;
    turn.outputTokens += output;
    turn.calls += runCalls;
    if (turn.apiCalls !== undefined || runCalls > 0) turn.apiCalls = (Number(turn.apiCalls) || 0) + runCalls;
    if (decodeMs > 0) turn.outputMs = (Number(turn.outputMs) || 0) + decodeMs;
    if (!Array.isArray(state.models)) state.models = [];
    var row = null;
    for (var m = 0; m < state.models.length; m++) {
      var model = state.models[m];
      if ((modelId && String(model.modelId) === modelId) ||
          (!modelId && modelName && String(model.modelName) === modelName)) {
        row = model;
        break;
      }
    }
    if (!row) {
      row = { modelId: modelId || 'subagent', modelName: modelName,
        calls: 0, apiCalls: 0, inputTokens: 0, outputTokens: 0, tokens: 0, credit: 0, cacheRead: 0, creditKnown: true };
      state.models.push(row);
    }
    row.calls += runCalls;
    row.apiCalls = (Number(row.apiCalls) || 0) + runCalls;
    row.tokens += tokens;
    row.outputTokens += output;
    row.inputTokens += input;
    row.cacheRead += cacheRead;
    // 积分不在这里加：宿主已经把子智能体积分算进主消息的 usage.credit。
  }
  if (!addedTokens) return state;
  state.tokens += addedTokens;
  state.outputTokens += addedOutput;
  state.calls += addedCalls;
  state.apiCalls = (Number(state.apiCalls) || 0) + addedCalls;
  // 实时会话速度的分母同样要补子智能体解码时长（分子在 buildUsageMetrics 里已含 liveOutput）。
  if (liveDecodeMs > 0 && state.liveSession) {
    state.liveSession.generationMs = (Number(state.liveSession.generationMs) || 0) + liveDecodeMs;
  }
  state.subagent = { runs: data.runs.length, calls: addedCalls, tokens: addedTokens, outputTokens: addedOutput,
    decodeMs: addedDecodeMs, liveOutput: liveOutput, liveDecodeMs: liveDecodeMs };
  return state;
}

// 会话速度：按轮次加权，和「本轮速度」同一个公式（输出 Token 除以实际输出时长）。
// 分母只认 outputMs：首输出 → 终态的连续生成区间，输入、prefill、工具执行与
// 等待续写都不计入，所以不会被长上下文 prefill 或工具等待拉低。
// 分子分母只取同一批轮次，长输出轮次不会被阈值整条丢掉，也不会把某几轮的
// 子智能体产出除以另一批轮次的耗时。没有输出时长的轮次两边都不计，
// 全部轮次都缺时长才返回 null，由界面显示「—」。
function usageTurnWeightedSpeed(turns, liveSample) {
  var output = 0;
  var seconds = 0;
  var list = Array.isArray(turns) ? turns : [];
  for (var i = 0; i < list.length; i++) {
    var turn = list[i];
    if (!turn) continue;
    var turnOutput = Number(turn.outputTokens);
    var span = Number(turn.outputMs);
    if (!isFinite(turnOutput) || turnOutput < 15) continue;
    if (!isFinite(span) || span < 250) continue;
    var tps = turnOutput / (span / 1000);
    // 上限和本轮速度一致：明显不可能的读数（时间字段错乱）不参与平均。
    if (!(tps >= 1 && tps <= 2000)) continue;
    output += turnOutput;
    seconds += span / 1000;
  }
  if (liveSample) {
    output += Math.max(0, Number(liveSample.output) || 0);
    seconds += Math.max(0, Number(liveSample.seconds) || 0);
  }
  return seconds > 0 ? output / seconds : null;
}

// 用量图表「按模型堆叠」的数据整形：日/周/月三种粒度，模型超过上限后并入「其他」。
// 区间内每一天都必须落进一个桶，空桶保留为 0，柱状图的日期轴才不会跳过没有调用的日子。
function usageStackBuckets(days, records, grain, limit) {
  var mode = grain === 'week' || grain === 'month' ? grain : 'day';
  var keepCount = Math.max(1, Number(limit) || 6);
  var pad = function (value) { return ('0' + value).slice(-2); };
  var dayKeys = [], labels = Object.create(null), knownDay = Object.create(null);
  (Array.isArray(days) ? days : []).forEach(function (day) {
    var key = String(day && day.title || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || knownDay[key]) return;
    knownDay[key] = true;
    dayKeys.push(key);
    labels[key] = String(day.label || key.slice(5));
  });
  if (!dayKeys.length) return { series: [], buckets: [] };
  var bucketOfDay = function (dayKey) {
    if (mode === 'month') return dayKey.slice(0, 7);
    if (mode !== 'week') return dayKey;
    var parts = dayKey.split('-');
    var start = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    // 周一为一周起点，与常见日历热力图口径一致。
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    return start.getFullYear() + '-' + pad(start.getMonth() + 1) + '-' + pad(start.getDate());
  };
  var buckets = [], bucketByKey = Object.create(null);
  dayKeys.forEach(function (dayKey) {
    var key = bucketOfDay(dayKey);
    if (bucketByKey[key]) return;
    var bucket = {
      key: key,
      label: mode === 'day' ? labels[dayKey] : mode === 'week' ? key.slice(5) : key,
      title: key,
      values: Object.create(null),
      total: 0,
    };
    bucketByKey[key] = bucket;
    buckets.push(bucket);
  });
  var totals = Object.create(null), ranked = [];
  (Array.isArray(records) ? records : []).forEach(function (row) {
    if (!row || !knownDay[String(row.day || '')]) return;
    var value = Math.max(0, Number(row.value) || 0);
    if (!value) return;
    var model = String(row.model == null ? '' : row.model);
    if (!Object.prototype.hasOwnProperty.call(totals, model)) { totals[model] = 0; ranked.push(model); }
    totals[model] += value;
    var bucket = bucketByKey[bucketOfDay(String(row.day))];
    if (!bucket) return;
    bucket.values[model] = (bucket.values[model] || 0) + value;
    bucket.total += value;
  });
  ranked.sort(function (a, b) { return totals[b] - totals[a] || a.localeCompare(b); });
  var keep = ranked.slice(0, keepCount), merged = ranked.slice(keepCount), otherKey = '\u0000other';
  var series = keep.map(function (model) { return { key: model, label: model || '未识别模型', value: totals[model] }; });
  if (merged.length) {
    series.push({
      key: otherKey,
      label: '其他',
      value: merged.reduce(function (sum, model) { return sum + totals[model]; }, 0),
      merged: merged,
    });
    buckets.forEach(function (bucket) {
      var other = 0;
      merged.forEach(function (model) { other += bucket.values[model] || 0; });
      if (other) bucket.values[otherKey] = other;
    });
  }
  return { series: series, buckets: buckets };
}

function conversationUsageHeadline(state) {
  if (!state) return { prefix: '共', message: '读取中' };
  if (state.live) return { prefix: '', message: '' };
  if (!(Number(state.calls) > 0)) return { prefix: '', message: '等待会话完成' };
  return { prefix: '共', message: '' };
}

// 将官方消息 store 中的用户/助手消息还原成可直接粘贴的 Markdown。
// 消息列表可能被虚拟化，复制必须依赖完整 store，而不是当前 DOM 中的节点。
function conversationMessagesToMarkdown(messages) {
  var source = Array.isArray(messages) ? messages : [];
  function roleOf(message) {
    var role = String(message && (message.messageType || message.role || message.type) || '').toLowerCase();
    if (role === 'user' || role.indexOf('user') >= 0) return 'user';
    if (role === 'assistant' || role.indexOf('assistant') >= 0) return 'assistant';
    return '';
  }
  function blocksToMarkdown(content) {
    var parts = [];
    function visit(value) {
      if (typeof value === 'string') {
        parts.push(value);
        return;
      }
      if (Array.isArray(value)) {
        for (var i = 0; i < value.length; i++) visit(value[i]);
        return;
      }
      if (!value || typeof value !== 'object') return;
      var type = String(value.type || '').toLowerCase();
      if (typeof value.text === 'string' && (!type || type === 'text' || type === 'markdown')) {
        parts.push(value.text);
        return;
      }
      if (typeof value.content === 'string') {
        parts.push(value.content);
        return;
      }
      if (value.content) visit(value.content);
      else if (value.children) visit(value.children);
    }
    visit(content);
    return parts.join('\n');
  }
  var turns = [];
  for (var i = 0; i < source.length; i++) {
    var message = source[i];
    var role = roleOf(message);
    if (!role || /^timeline:/.test(String(message && message.id || ''))) continue;
    var markdown = blocksToMarkdown(message && message.content);
    if (!markdown) continue;
    // WorkDaddy 的完成标记是内部 Markdown 定义，不属于用户看到的回复正文。
    if (role === 'assistant') markdown = markdown.replace(/\n?\[wbs-reply-done\]:\s*#\s*$/, '');
    turns.push((role === 'user' ? '用户' : '助手') + '\n\n' + markdown);
  }
  return turns.join('\n\n---\n\n');
}

// 侧边栏索引分组的纯逻辑部分：从行的 id 里取所属空间，并判断这一行该不该留。
// 行 id 形如 grouped-sub-space:<spaceId>::card::<conversationId> / ::header。
// 分组前缀取到第一个 :: 为止：卡片的 "::card::<id>" 和标题的 "::header" 因此归到同一个空间。
