if (typeof window !== 'undefined' && typeof document !== 'undefined') {
(function () {
  // 四产品统一为独立应用页面 由本地守护进程直接渲染 不再向宿主页面注入 也不依赖宿主页面可信来源判定。

  // 每次注入自增。旧实例的 800ms 轮询看到代号不一致会立刻停手，
  // 避免反复注入后旧 ticker 继续重建节点、刷控制台异常。
  var WBS_USAGE_GENERATION = (Number(window.__wbsUsageGeneration) || 0) + 1;
  window.__wbsUsageGeneration = WBS_USAGE_GENERATION;
  // 兜底清理：移除任何历史版本注入的残留节点，并清除旧守卫。
  // 关键：必须在守卫判断之前执行，否则旧注册的 window.__wbsWidget 会拦截新代码，
  // 导致“改了文件、重启守护、Command+R 仍跑旧逻辑 / 旧按钮残留”。
  (function () {
    var n;
    if ((n = document.querySelector('.wbs-root'))) n.remove();
    if ((n = document.getElementById('wbs-window-logo'))) n.remove();
    var st = document.querySelectorAll('.wbs-fork-button');
    for (var i = 0; i < st.length; i++) st[i].remove();
    var nav = document.querySelectorAll('.wbs-message-nav-root');
    for (var ni = 0; ni < nav.length; ni++) nav[ni].remove();
    var ss = document.querySelectorAll('#wbs-style');
    for (var j = 0; j < ss.length; j++) ss[j].remove();
    if (document.documentElement) document.documentElement.removeAttribute('data-wbs-message-nav');
    var dbg = document.querySelectorAll('#wbs-diag-badge, #wbs-debug-panel');
    for (var k = 0; k < dbg.length; k++) dbg[k].remove();
    // [CodeBuddy IDE 状态栏] 清理 IDE 模式注入的浮层 root 与原生菜单去重样式，确保 reinjection 幂等
    var ideRoot = document.getElementById('wbs-ide-statusbar-root');
    if (ideRoot) ideRoot.remove();
    var ideDedupe = document.getElementById('wbs-ide-menu-dedupe-style');
    if (ideDedupe) ideDedupe.remove();
    var usageSummaryNodes = document.querySelectorAll('#wbs-session-usage-popover');
    for (var us = 0; us < usageSummaryNodes.length; us++) usageSummaryNodes[us].remove();
    // 同步连接浮层挂到 body 才能跳出面板裁剪，旧实例销毁时它不会自己回来：
    // 不在这里清掉，重新注入后页面上会留下第二份同 id 浮层（两层叠在一起）。
    var sessPops = document.querySelectorAll('body > .wbs-sess-pop');
    for (var sp = 0; sp < sessPops.length; sp++) sessPops[sp].remove();
    // 连接图是整页遮罩，同理必须跟着旧实例一起销毁；留下旧节点会让新实例
    // 以为「已经建好」，复用一份挂着旧闭包事件监听的遮罩，点击毫无反应。
    var connGraphs = document.querySelectorAll('.wbs-conn-mask, #wbs-conn-graph');
    for (var cg = 0; cg < connGraphs.length; cg++) connGraphs[cg].remove();
    // 销毁所有历史 build：置 alive=false、断开全部 observer/事件监听。
    // 关键：旧 build 的 observer 若不销毁，DOM 一变就会继续驱动旧闭包节点。
    var builds = window.__wbsBuilds || [];
    for (var b = 0; b < builds.length; b++) {
      try { if (builds[b] && typeof builds[b].destroy === 'function') builds[b].destroy(); } catch (e) {}
    }
    window.__wbsBuilds = [];
    try { delete window.__wbsWidget; } catch (e) { window.__wbsWidget = null; }
    try { delete window.__wbsDiag; } catch (e) { window.__wbsDiag = null; }
    try { delete window.__wbsThemeAudit; } catch (e) { window.__wbsThemeAudit = null; }
    try { delete window.__wbsAnySessionBusy; } catch (_) { window.__wbsAnySessionBusy = null; }
    try { delete window.__wbsAdapter; } catch (e) { window.__wbsAdapter = null; }
  })();
  // ===== 顶部红色角标已移除（用户要求）；仅保留 console 标记 =====
  try { console.log('[WBS] inject.js 已执行于', location.href, 'body=', !!document.body); } catch (_) {}
  if (window.__wbsWidget) return; // 理论上 cleanup 已清除，保留为兜底
  var API = '__WBS_API__';
  var PROFILE_ID = '__WBS_PROFILE__';
  var CAPS = __WBS_CAPS__;
  // 独立应用页面：没有宿主聊天页与输入框，增强工具改由独立页面的置顶悬浮工作列承载。
  // 四产品统一为独立应用页面 始终按独立应用渲染 不再区分宿主注入模式。
  var WDD_STANDALONE = true;
  var WBS_API_TOKEN = '__WBS_API_TOKEN__';
  var WBS_DIAGNOSTICS_ENABLED = __WBS_DIAGNOSTICS_ENABLED__;
  var WBS_PLATFORM = __WBS_PLATFORM__; // 注入时替换为 JSON 字符串（如 "darwin"/"win32"）
  var WBS_LOGO = '__WBS_LOGO__';
  var WBS_AVATAR_LOGO = '__WBS_AVATAR_LOGO__';
  var WBS_COMPAT = window.__wbsWorkBuddyCompat;
  if (!WBS_COMPAT) throw new Error('WorkBuddy 兼容层未加载');
  // WorkBuddy 基于 Electron，持续会话模块在 macOS/Windows 使用同一套 CDP 逻辑。
  var AC_SUPPORTED = true;
  // 客户端身份只控制真实的 profile 差异；DOM 与队列能力由 WBS_COMPAT 独立判断。
  var WBS_PROFILE_IS_AI = PROFILE_ID === 'workbuddy-ai';
  // 面板品牌必须来自当前产品 profile，CodeDaddy 不能显示 WorkDaddy。
  var WBS_BRAND = CAPS.appName || (WBS_PROFILE_IS_AI ? 'WorkDaddy AI' : 'WorkDaddy');
  var WBS_PANEL_TITLE = WBS_BRAND;

  // 独立应用页面自己维护深浅色 不再镜像宿主外观。

  // User-facing strings are translated at the injected root so dynamically-built
  // panes and toasts follow the same language without touching WorkBuddy's DOM.
  var WBS_LANGUAGE_KEY = 'workdaddy.ui.language';
  var WBS_ACCOUNT_MASK_KEY = 'workdaddy.account.mask.' + PROFILE_ID;
  var WBS_ACCOUNT_NOTE_HOVER_KEY = 'workdaddy.account.noteHover.' + PROFILE_ID;
  var WBS_GROWTH_PLAN_HOVER_KEY = 'workdaddy.account.growthPlanHover.' + PROFILE_ID;
  var WBS_CREDIT_DETAIL_HOVER_KEY = 'workdaddy.account.creditDetailHover.' + PROFILE_ID;
  var WBS_TOKEN_DETAIL_HOVER_KEY = 'workdaddy.account.tokenDetailHover.' + PROFILE_ID;
