'use strict';

// 独立应用页面：把面板脚本加载到本地页面，样式 页签 功能与客户端内一致。
// 本模块只补宿主基础样式 主题令牌 错误采集 自动展开面板，不改面板本身的任何界面与逻辑。

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => (
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'
  ));
}

// 内联脚本里出现 </script 会提前闭合标签，转义后仍是合法 JS（字符串 模板 正则里都成立）。
function inlineScriptSafe(script) {
  return String(script || '').replace(/<\/script/gi, '<\\/script');
}

// 内联 JSON 防止 </script 与行分隔符破坏脚本上下文。
function safeJsonForScript(value) {
  return JSON.stringify(value == null ? null : value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// 宿主（WorkBuddy / CodeBuddy）官方深浅色令牌 独立页面没有宿主 直接复用同一套取值
// 深色是宿主界面的深灰 #1f1f1f 而不是纯黑 浅色是宿主白底黑字 顶部标题栏也取这里的背景色与文字色
const HOST_DARK_COLORS = {
  '--wb-bg-primary': '#1f1f1f', '--wb-bg-secondary': '#292929', '--wb-bg-tertiary': '#242424', '--wb-bg-popover': '#242424', '--wb-bg-input': '#1f1f1f',
  '--wb-bg-hover': 'color-mix(in srgb,#fff 6%,transparent)', '--wb-bg-hover-light': 'color-mix(in srgb,#fff 8%,transparent)', '--wb-bg-active': '#ffffff1a', '--wb-bg-overlay': '#0009',
  '--wb-border-subtle': 'color-mix(in srgb,#fff 6%,transparent)', '--wb-border-default': 'color-mix(in srgb,#fff 14%,transparent)', '--wb-border-hover': '#ffffff33', '--wb-border-strong': '#262626',
  '--wb-color-border-primary': '#262626', '--wb-color-border-secondary': '#3a3a3a', '--wb-color-border-solid': '#3d3d3d',
  '--wb-color-text-primary': '#ffffff', '--wb-color-text-secondary': '#ffffffa6', '--wb-color-text-tertiary': '#ffffff80', '--wb-color-text-disabled': '#ffffff59',
  '--wb-color-text-solid': '#ffffff', '--wb-color-text-brand-default': '#e6e6eb',
  '--wb-icon-primary': '#ffffffe6', '--wb-icon-default': '#ffffffe6', '--wb-icon-secondary': '#ffffffb3', '--wb-icon-tertiary': '#ffffff80',
  '--wb-text-strong': '#ffffff', '--wb-text-medium': '#ffffffa6', '--wb-text-muted': '#ffffff59', '--wb-text-weak': '#ffffff80',
  '--wb-button-primary-bg': '#ffffffe6', '--wb-button-primary-fg': '#000000e6', '--wb-button-primary-bg-hover': '#ffffffbf', '--wb-button-primary-bg-disabled': '#ffffff33', '--wb-button-primary-fg-disabled': '#000000e6',
  '--wb-status-success': '#24c46c', '--wb-status-warning': '#c3671c', '--wb-status-error': '#a31717', '--wb-status-info': '#22cba8',
  '--wb-card-bg': '#1f1f1f', '--wb-kb-tabs-container-bg': '#242424', '--wb-kb-tabs-container-border': '#262626', '--wb-brand-primary': '#ffffff',
};

const HOST_LIGHT_COLORS = {
  '--wb-bg-primary': '#ffffff', '--wb-bg-secondary': '#f7f7f7', '--wb-bg-tertiary': '#ebebeb', '--wb-bg-popover': '#ffffff', '--wb-bg-input': '#ffffff',
  '--wb-bg-hover': 'color-mix(in srgb,#000 5%,transparent)', '--wb-bg-hover-light': '#f2f2f2', '--wb-bg-active': 'color-mix(in srgb,#000 8%,transparent)', '--wb-bg-overlay': '#0006',
  '--wb-border-subtle': '#f2f2f2', '--wb-border-default': 'color-mix(in srgb,#000 8%,transparent)', '--wb-border-hover': '#00000029', '--wb-border-strong': '#e6e6e6',
  '--wb-color-border-primary': '#e6e6e6', '--wb-color-border-secondary': '#ebebeb', '--wb-color-border-solid': '#dedede',
  '--wb-color-text-primary': '#000000', '--wb-color-text-secondary': '#000000b3', '--wb-color-text-tertiary': '#00000080', '--wb-color-text-disabled': '#0000004d',
  '--wb-color-text-solid': '#000000', '--wb-color-text-brand-default': '#33333a',
  '--wb-icon-primary': '#000000e6', '--wb-icon-default': '#000000e6', '--wb-icon-secondary': '#000000b3', '--wb-icon-tertiary': '#00000080',
  '--wb-text-strong': '#000000', '--wb-text-medium': '#000000b3', '--wb-text-muted': '#0000004d', '--wb-text-weak': '#00000080',
  '--wb-button-primary-bg': '#000000e6', '--wb-button-primary-fg': '#ffffff', '--wb-button-primary-bg-hover': '#000000bf', '--wb-button-primary-bg-disabled': '#00000033', '--wb-button-primary-fg-disabled': '#ffffff',
  '--wb-status-success': '#0cbf5b', '--wb-status-warning': '#ff7800', '--wb-status-error': '#f64041', '--wb-status-info': '#00c29a',
  '--wb-card-bg': '#ffffff', '--wb-kb-tabs-container-bg': '#f7f7f7', '--wb-kb-tabs-container-border': '#ebebeb', '--wb-brand-primary': '#000000',
};

function tokensToCss(colors, scheme) {
  const parts = ['color-scheme:' + scheme];
  for (const key of Object.keys(colors)) parts.push(key + ':' + colors[key]);
  return parts.join(';') + ';';
}
const DARK_TOKENS = tokensToCss(HOST_DARK_COLORS, 'dark');
const LIGHT_TOKENS = tokensToCss(HOST_LIGHT_COLORS, 'light');

function renderStandaloneApp(options = {}) {
  const script = inlineScriptSafe(options.script);
  const appName = String(options.appName || 'WorkDaddy');
  const version = String(options.version || '');
  const profileName = String(options.profileName || '');
  // 原生标题栏显示应用名与版本号 与窗口顶部标题保持一致
  const title = version ? `${appName} v${version}` : appName;
  const theme = options.theme && typeof options.theme === 'object'
    ? options.theme
    : { id: 'default', resolved: 'default', dark: false, colors: {} };
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" type="image/x-icon" href="/panel/icon.ico">
<style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--wb-bg-primary,#f2f3f5);color:var(--wb-color-text-primary,#1f1f1f);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
html[data-wbs-theme-id] body{transition:background-color .2s ease}
/* 独立应用是整窗应用：面板铺满整个窗口 不再缩成右下角小面板 内部样式 页签 功能仍与客户端内同一套 */
html body[data-wdd-standalone="1"] .wbs-root{left:0 !important;right:0 !important;top:0 !important;bottom:0 !important;width:100vw !important;height:100vh !important}
html body[data-wdd-standalone="1"] .wbs-root .wbs-panel{left:0 !important;right:0 !important;top:0 !important;bottom:0 !important;width:100% !important;height:100% !important;max-width:none !important;max-height:none !important;box-sizing:border-box !important;border:0 !important;border-radius:0 !important;box-shadow:none !important;background:var(--wb-bg-primary,#ffffff) !important;backdrop-filter:none !important;-webkit-backdrop-filter:none !important;color:var(--wb-color-text-primary,#1f1f1f) !important}
/* 独立应用背景层：壁纸图片铺满窗口 蒙版与模糊强度按主题设置生效 */
#wdd-bg-layer{position:fixed;inset:0;z-index:0;pointer-events:none;background-position:center;background-size:cover;background-repeat:no-repeat;opacity:0;transition:opacity .25s ease;transform:scale(1.04)}
#wdd-bg-layer.show{opacity:1}
#wdd-mask-layer{position:fixed;inset:0;z-index:1;pointer-events:none;background:#000;opacity:0;transition:opacity .25s ease}
/* 毛玻璃主题：背景层可模糊 面板半透明并模糊背景 低负载模式关闭毛玻璃 */
html[data-wbs-theme-id="nebula"] body{background-color:#0a0a0a !important}
html[data-wbs-theme-id="nebula"] #wdd-bg-layer{filter:blur(var(--wdd-bg-blur,0px))}
html[data-wbs-theme-id="nebula"] body[data-wdd-standalone="1"] .wbs-root .wbs-panel{background:rgba(10,10,12,var(--wdd-panel-alpha,.16)) !important;backdrop-filter:blur(var(--wdd-panel-blur,0px)) saturate(1.25) !important;-webkit-backdrop-filter:blur(var(--wdd-panel-blur,0px)) saturate(1.25) !important}
html[data-wbs-lite="1"] #wdd-bg-layer,html[data-wbs-lite="1"] #wdd-mask-layer{display:none !important}
html[data-wbs-lite="1"][data-wbs-theme-id="nebula"] body[data-wdd-standalone="1"] .wbs-root .wbs-panel{background:var(--wb-bg-primary,#0a0a0a) !important;backdrop-filter:none !important;-webkit-backdrop-filter:none !important}
/* 独立应用本身就是整窗面板：不显示悬浮机器人入口 面板也不会收起成机器人图标 */
html body[data-wdd-standalone="1"] .wbs-root .wbs-fab{display:none !important}
/* 原生标题栏已经显示应用名与关闭按钮 去掉面板自带的品牌头 避免两层顶部栏叠在一起 */
html body[data-wdd-standalone="1"] .wbs-root .wbs-panel .wbs-head{display:none !important}
html body[data-wdd-standalone="1"] .wbs-root .wbs-panel-resize{display:none !important}
/* 自绘标题栏：无边框窗口顶部显示应用名与图钉 最小化 最大化 关闭按钮 拖动与双击最大化交给系统窗口过程 */
#wdd-titlebar{display:none;position:fixed;left:0;right:0;top:0;height:36px;z-index:40;box-sizing:border-box;align-items:center;background:var(--wb-bg-primary,#ffffff);color:var(--wb-color-text-primary,#1f1f1f);border-bottom:1px solid rgba(0,0,0,.07);user-select:none;-webkit-user-select:none;font-family:inherit}
html.wdd-native-titlebar #wdd-titlebar{display:flex}
html.wdd-native-titlebar body[data-wdd-standalone="1"] .wbs-root{top:36px !important;height:calc(100vh - 36px) !important}
html[data-theme="dark"] #wdd-titlebar{border-bottom-color:rgba(255,255,255,.08)}
#wdd-titlebar .wdd-tb-title{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0;height:100%;padding:0 0 0 12px;overflow:hidden;white-space:nowrap;font-size:12px;font-weight:600;letter-spacing:.01em}
#wdd-titlebar .wdd-tb-title img{width:16px;height:16px;flex:0 0 auto;display:block}
#wdd-titlebar .wdd-tb-title span{overflow:hidden;text-overflow:ellipsis}
#wdd-titlebar .wdd-tb-buttons{display:flex;flex:0 0 auto;height:100%}
#wdd-titlebar .wdd-tb-btn{width:46px;height:100%;display:inline-flex;align-items:center;justify-content:center;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:inherit;cursor:default;outline:none;font:inherit;transition:background-color .12s ease}
#wdd-titlebar .wdd-tb-btn:hover{background:rgba(0,0,0,.07)}
#wdd-titlebar .wdd-tb-btn:active{background:rgba(0,0,0,.13)}
html[data-theme="dark"] #wdd-titlebar .wdd-tb-btn:hover{background:rgba(255,255,255,.09)}
html[data-theme="dark"] #wdd-titlebar .wdd-tb-btn:active{background:rgba(255,255,255,.15)}
#wdd-titlebar .wdd-tb-btn.wdd-tb-close:hover{background:#e81123;color:#fff}
#wdd-titlebar .wdd-tb-btn.wdd-tb-close:active{background:#f1707a;color:#fff}
#wdd-titlebar .wdd-tb-btn svg{width:12px;height:12px;display:block;pointer-events:none}
#wdd-titlebar .wdd-tb-pin svg{width:14px;height:14px;fill:none;stroke-width:1.6}
/* 未置顶用最弱一级文字色描边 置顶后点亮为主题强调色并填充图钉 固定前后一眼可辨 */
/* 默认深浅主题强调色取柔和灰白与炭黑 与标题栏协调不刺眼 六套配色主题由主题令牌覆盖为各自主色 */
#wdd-titlebar .wdd-tb-pin{color:var(--wb-color-text-tertiary,currentColor)}
#wdd-titlebar .wdd-tb-pin:hover{color:var(--wb-color-text-primary,currentColor)}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-pin{color:var(--wb-color-text-tertiary,rgba(242,242,244,.5))}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-pin:hover{color:var(--wb-color-text-primary,#f2f2f4)}
#wdd-titlebar .wdd-tb-pin[aria-pressed="true"]{color:var(--wb-color-text-brand-default,currentColor)}
#wdd-titlebar .wdd-tb-pin[aria-pressed="true"] svg{fill:currentColor}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-pin[aria-pressed="true"]{color:var(--wb-color-text-primary,#f2f2f4)}
#wdd-titlebar .wdd-tb-pin[aria-pressed="true"]:hover{background:rgba(0,0,0,.07)}
html[data-theme="dark"] #wdd-titlebar .wdd-tb-pin[aria-pressed="true"]:hover{background:rgba(255,255,255,.09)}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-pin[aria-pressed="true"]:hover{background:rgba(255,255,255,.12)}
html[data-wbs-theme-id="nebula"] #wdd-titlebar{background:transparent;color:#fff;border-bottom-color:rgba(255,255,255,.08)}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-btn:hover{background:rgba(255,255,255,.12)}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-btn:active{background:rgba(255,255,255,.2)}
html[data-wbs-theme-id="nebula"] #wdd-titlebar .wdd-tb-btn.wdd-tb-close:hover{background:#e81123;color:#fff}
html[data-wbs-lite="1"][data-wbs-theme-id="nebula"] #wdd-titlebar{background:#0a0a0a}
/* 窗口边缘缩放热区：WebView 覆盖客户区 由页面边缘热区调用系统原生缩放 最大化时隐藏 */
#wdd-resize-handles{display:none}
html.wdd-native-titlebar #wdd-resize-handles{display:block}
html.wdd-window-maximized #wdd-resize-handles{display:none !important}
#wdd-resize-handles .wdd-resize{position:fixed;z-index:2147483647;background:transparent}
#wdd-resize-handles .wdd-resize-n{top:0;left:0;right:184px;height:5px;cursor:n-resize}
#wdd-resize-handles .wdd-resize-s{bottom:0;left:0;right:0;height:5px;cursor:s-resize}
#wdd-resize-handles .wdd-resize-w{left:0;top:0;bottom:0;width:5px;cursor:w-resize}
#wdd-resize-handles .wdd-resize-e{right:0;top:0;bottom:0;width:5px;cursor:e-resize}
#wdd-resize-handles .wdd-resize-nw{top:0;left:0;width:10px;height:10px;cursor:nwse-resize}
#wdd-resize-handles .wdd-resize-ne{top:0;right:0;width:6px;height:6px;cursor:nesw-resize}
#wdd-resize-handles .wdd-resize-sw{left:0;bottom:0;width:10px;height:10px;cursor:nesw-resize}
#wdd-resize-handles .wdd-resize-se{right:0;bottom:0;width:10px;height:10px;cursor:nwse-resize}
/* 面板关闭后仍可点右下角机器人再打开 */
#wdd-boot-log{position:fixed;left:8px;top:44px;z-index:2147483647;max-width:70vw;max-height:40vh;overflow:auto;margin:0;padding:6px 8px;border-radius:8px;background:rgba(170,30,30,.94);color:#fff;font:12px/1.5 Consolas,monospace;white-space:pre-wrap;display:none}
</style>
<script>
(function () {
  // 由启动器内嵌窗口提供 wddWindowAction 时才显示自绘标题栏 回退浏览器窗口仍用系统标题栏
  if (typeof window.wddWindowAction === 'function') document.documentElement.classList.add('wdd-native-titlebar');
  // 独立页面没有宿主客户端提供 --wb-* 令牌 这里按已保存主题（深色 浅色 跟随系统 自定义主题）直接应用到页面自身
  var WDD_THEME = ${safeJsonForScript(theme)};
  var DARK_TOKENS = ${safeJsonForScript(DARK_TOKENS)};
  var LIGHT_TOKENS = ${safeJsonForScript(LIGHT_TOKENS)};
  var lastThemeKey = '';
  function resolveTheme(payload) {
    var id = String((payload && payload.id) || 'default');
    var dark = !!(payload && payload.dark);
    var resolved = String((payload && payload.resolved) || id);
    var colors = (payload && payload.colors && typeof payload.colors === 'object') ? payload.colors : {};
    if (id === 'system') {
      dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      resolved = dark ? 'dark' : 'default';
    }
    var styleSystem = /^([a-z0-9-]+)-system$/.exec(id);
    if (styleSystem) {
      dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      resolved = styleSystem[1] + (dark ? '-dark' : '-light');
      colors = (dark ? payload.colorsDark : payload.colorsLight) || {};
    }
    return {
      id: id, resolved: resolved, dark: dark,
      colors: colors,
      background: String((payload && payload.background) || ''),
      mask: (payload && typeof payload.mask === 'number' && isFinite(payload.mask)) ? payload.mask : 0.3,
      blur: (payload && typeof payload.blur === 'number' && isFinite(payload.blur)) ? payload.blur : 0,
    };
  }
  function themeKeyOf(t) {
    return t.resolved + '|' + (t.dark ? '1' : '0') + '|' + JSON.stringify(t.colors) + '|' + t.background + '|' + t.mask + '|' + t.blur;
  }
  function applyWddBackground(t) {
    if (!document.body) return;
    var bgLayer = document.getElementById('wdd-bg-layer');
    var maskLayer = document.getElementById('wdd-mask-layer');
    if (!bgLayer) {
      bgLayer = document.createElement('div');
      bgLayer.id = 'wdd-bg-layer';
      bgLayer.setAttribute('aria-hidden', 'true');
      document.body.insertBefore(bgLayer, document.body.firstChild);
    }
    if (!maskLayer) {
      maskLayer = document.createElement('div');
      maskLayer.id = 'wdd-mask-layer';
      maskLayer.setAttribute('aria-hidden', 'true');
      document.body.insertBefore(maskLayer, bgLayer.nextSibling);
    }
    var hasBg = !!t.background;
    bgLayer.style.backgroundImage = t.background ? 'url("' + t.background + '")' : 'none';
    bgLayer.classList.toggle('show', hasBg);
    var mask = Math.max(0, Math.min(1, Number(t.mask) || 0));
    maskLayer.style.opacity = hasBg ? String(mask) : '0';
    var blurPx = Math.round((t.blur || 0) * 32 * 10) / 10;
    document.documentElement.style.setProperty('--wdd-bg-blur', blurPx + 'px');
    // 面板本身的底色与背景模糊跟随蒙版和毛玻璃滑块：两者最低时面板几乎透明且背景不模糊 壁纸清晰可见
    var panelAlpha = Math.round((0.06 + mask * 0.34) * 100) / 100;
    document.documentElement.style.setProperty('--wdd-panel-alpha', String(panelAlpha));
    document.documentElement.style.setProperty('--wdd-panel-blur', Math.round(blurPx * 0.6 * 10) / 10 + 'px');
    bgLayer.style.transform = 'scale(' + (1 + Math.min(0.3, blurPx / 200)) + ')';
  }
  function applyWddTheme(payload) {
    var t = resolveTheme(payload);
    var html = document.documentElement;
    html.setAttribute('data-wbs-theme-id', t.resolved);
    html.setAttribute('data-theme', t.dark ? 'dark' : 'light');
    if (t.dark) html.classList.add('cb-dark'); else html.classList.remove('cb-dark');
    html.style.colorScheme = t.dark ? 'dark' : 'light';
    applyWddBackground(t);
    var css = t.dark ? DARK_TOKENS : LIGHT_TOKENS;
    for (var k in t.colors) {
      if (Object.prototype.hasOwnProperty.call(t.colors, k)) css += k + ':' + t.colors[k] + ';';
    }
    var style = document.getElementById('wdd-theme-tokens');
    if (!style) {
      style = document.createElement('style');
      style.id = 'wdd-theme-tokens';
      document.head.appendChild(style);
    }
    style.textContent = ':root{' + css + '}';
    lastThemeKey = themeKeyOf(t);
    window.__wddTheme = t;
  }
  window.__wddApplyTheme = applyWddTheme;
  applyWddTheme(WDD_THEME);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { applyWddTheme(window.__wddTheme || WDD_THEME); });
  }

  // 面板在独立页面里请求本地接口时带上标记 守护进程据此免调试端口直接应用主题并回报已生效
  var origFetch = window.fetch ? window.fetch.bind(window) : null;
  function pollTheme() {
    var req = origFetch ? origFetch('/panel/theme', { cache: 'no-store' }) : fetch('/panel/theme', { cache: 'no-store' });
    req.then(function (r) { return r.json(); }).then(function (p) {
      if (!p || !p.ok) return;
      var t = resolveTheme(p);
      var key = themeKeyOf(t);
      if (key === lastThemeKey) return;
      applyWddTheme(p);
    }).catch(function () {});
  }
  setInterval(pollTheme, 1500);
})();
</script>
</head>
<body data-wdd-standalone="1" data-wdd-profile="${escapeHtml(profileName)}">
<div id="wdd-bg-layer" aria-hidden="true"></div>
<div id="wdd-mask-layer" aria-hidden="true"></div>
<div id="wdd-titlebar" role="presentation">
  <div class="wdd-tb-title"><img src="/panel/icon.ico" alt=""><span>${escapeHtml(title)}</span></div>
  <div class="wdd-tb-buttons">
    <button class="wdd-tb-btn wdd-tb-pin" id="wdd-tb-pin" type="button" title="置顶" aria-label="置顶" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg></button>
    <button class="wdd-tb-btn wdd-tb-min" id="wdd-tb-min" type="button" title="最小化" aria-label="最小化"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M3.5 8.5h9"/></svg></button>
    <button class="wdd-tb-btn wdd-tb-max" id="wdd-tb-max" type="button" title="最大化" aria-label="最大化"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg></button>
    <button class="wdd-tb-btn wdd-tb-close" id="wdd-tb-close" type="button" title="关闭" aria-label="关闭"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
  </div>
</div>
<div id="wdd-resize-handles" aria-hidden="true">
  <div class="wdd-resize wdd-resize-n" data-resize="top"></div>
  <div class="wdd-resize wdd-resize-s" data-resize="bottom"></div>
  <div class="wdd-resize wdd-resize-w" data-resize="left"></div>
  <div class="wdd-resize wdd-resize-e" data-resize="right"></div>
  <div class="wdd-resize wdd-resize-nw" data-resize="top-left"></div>
  <div class="wdd-resize wdd-resize-ne" data-resize="top-right"></div>
  <div class="wdd-resize wdd-resize-sw" data-resize="bottom-left"></div>
  <div class="wdd-resize wdd-resize-se" data-resize="bottom-right"></div>
</div>
<pre id="wdd-boot-log"></pre>
<script>
(function () {
  var errors = [];
  function report(message) {
    var text = String(message || '脚本错误');
    if (errors.indexOf(text) >= 0) return;
    errors.push(text);
    var box = document.getElementById('wdd-boot-log');
    if (!box) return;
    box.style.display = 'block';
    box.textContent = errors.slice(0, 12).join('\\n');
  }
  window.__wddStandaloneErrors = errors;
  window.addEventListener('error', function (event) {
    report((event && (event.message || (event.error && event.error.message))) || '脚本错误');
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event && event.reason;
    report((reason && (reason.message || reason)) || '异步错误');
  });
})();
</script>
<script>${script}</script>
<script>
(function () {
  // 自绘标题栏按钮：图钉切换窗口置顶 最小化 最大化/还原 关闭 通过启动器绑定的 wddWindowAction 调用
  var pin = document.getElementById('wdd-tb-pin');
  var min = document.getElementById('wdd-tb-min');
  var max = document.getElementById('wdd-tb-max');
  var close = document.getElementById('wdd-tb-close');
  if (!pin || !min || !max || !close) return;
  var action = (typeof window.wddWindowAction === 'function') ? window.wddWindowAction : null;
  var MAX_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3.5" y="3.5" width="9" height="9" rx="1"/></svg>';
  var RESTORE_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="5" width="8" height="8" rx="1"/><path d="M5.5 5V3.5a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H11"/></svg>';
  function call(name) {
    if (!action) return null;
    try { return action(name); } catch (_) { return null; }
  }
  window.__wddSetWindowMaximized = function (maximized) {
    var isMax = !!maximized;
    max.setAttribute('aria-label', isMax ? '还原' : '最大化');
    max.title = isMax ? '还原' : '最大化';
    max.innerHTML = isMax ? RESTORE_ICON : MAX_ICON;
    document.documentElement.classList.toggle('wdd-window-maximized', isMax);
  };
  window.__wddSetWindowPinned = function (pinned) {
    var isPinned = !!pinned;
    pin.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
    pin.setAttribute('aria-label', isPinned ? '取消置顶' : '置顶');
    pin.title = isPinned ? '取消置顶' : '置顶';
  };
  pin.addEventListener('click', function () {
    var p = call('pin-toggle');
    if (p && typeof p.then === 'function') p.then(function (r) { if (r && typeof r.pinned === 'boolean') window.__wddSetWindowPinned(r.pinned); }).catch(function () {});
  });
  min.addEventListener('click', function () { call('minimize'); });
  max.addEventListener('click', function () {
    var p = call('maximize-toggle');
    if (p && typeof p.then === 'function') p.then(function (r) { if (r && typeof r.maximized === 'boolean') window.__wddSetWindowMaximized(r.maximized); }).catch(function () {});
  });
  close.addEventListener('click', function () { call('close'); });
  // 标题栏拖动与双击最大化：WebView 覆盖整个客户区 由页面检测后交给系统原生窗口循环
  var titlebar = document.getElementById('wdd-titlebar');
  if (titlebar) {
    var dragState = null;
    titlebar.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      if (ev.target && ev.target.closest && ev.target.closest('.wdd-tb-btn')) return;
      dragState = { id: ev.pointerId, x: ev.screenX, y: ev.screenY };
      try { titlebar.setPointerCapture(ev.pointerId); } catch (_) {}
    });
    titlebar.addEventListener('pointermove', function (ev) {
      if (!dragState || ev.pointerId !== dragState.id) return;
      if (Math.abs(ev.screenX - dragState.x) + Math.abs(ev.screenY - dragState.y) < 3) return;
      dragState = null;
      call('drag');
    });
    var clearTitleDrag = function () { dragState = null; };
    titlebar.addEventListener('pointerup', clearTitleDrag);
    titlebar.addEventListener('pointercancel', clearTitleDrag);
    titlebar.addEventListener('lostpointercapture', clearTitleDrag);
    titlebar.addEventListener('dblclick', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('.wdd-tb-btn')) return;
      var p = call('maximize-toggle');
      if (p && typeof p.then === 'function') p.then(function (r) { if (r && typeof r.maximized === 'boolean') window.__wddSetWindowMaximized(r.maximized); }).catch(function () {});
    });
  }
  // 窗口边缘缩放热区：放到 body 末尾盖在面板之上 点击后调用系统原生缩放
  var handles = document.getElementById('wdd-resize-handles');
  if (handles) {
    document.body.appendChild(handles);
    handles.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      var target = ev.target && ev.target.closest ? ev.target.closest('.wdd-resize') : null;
      if (!target) return;
      var dir = target.getAttribute('data-resize');
      if (!dir) return;
      ev.preventDefault();
      call('resize-' + dir);
    });
  }
  var state = call('state');
  if (state && typeof state.then === 'function') {
    state.then(function (r) {
      if (!r) return;
      if (typeof r.pinned === 'boolean') window.__wddSetWindowPinned(r.pinned);
      if (typeof r.maximized === 'boolean') window.__wddSetWindowMaximized(r.maximized);
    }).catch(function () {});
  }
})();
</script>
<script>
(function () {
  function panelShown() {
    var panel = document.querySelector('.wbs-root .wbs-panel');
    return !!(panel && panel.classList.contains('show'));
  }
  function openPanel() {
    if (panelShown()) return true;
    try {
      window.dispatchEvent(new CustomEvent('workdaddy:panel-open', { detail: { open: true } }));
    } catch (_) {}
    if (panelShown()) return true;
    var fab = document.querySelector('.wbs-root .wbs-fab .button');
    if (fab) { try { fab.click(); } catch (_) {} }
    return panelShown();
  }
  var attempts = 0;
  function tick() {
    attempts++;
    if (openPanel() || attempts >= 20) return;
    setTimeout(tick, 150);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(tick, 30); });
  else setTimeout(tick, 30);
})();
</script>
</body>
</html>`;
}

module.exports = { renderStandaloneApp, inlineScriptSafe, safeJsonForScript, DARK_TOKENS, LIGHT_TOKENS, HOST_DARK_COLORS, HOST_LIGHT_COLORS };
