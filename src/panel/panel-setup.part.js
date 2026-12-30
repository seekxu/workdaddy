  // ===== 全局错误钩子：捕获渲染进程不可捕获的 error / unhandledrejection，把完整消息+栈
  // 打到 daemon 日志。渲染进程级崩溃（如 An object could not be cloned）虽非 try/catch 能拦，
  // 但很多是经 promise/microtask 抛出的可拦异常——这里统一兜住并留痕。
  if (!window.__wbsErrHook) {
    window.__wbsErrHook = true;
    function wbsReportErr(kind, ev) {
      var msg = '', stack = '';
      try {
        var e = ev && ev.error !== undefined ? ev.error : (ev && ev.reason);
        if (e instanceof Error) { msg = e && e.message; stack = e && e.stack; }
        else if (e && e.message) { msg = e.message; stack = e.stack; }
        else { msg = String(e); }
      } catch (_) {}
      var line = '[wbscrash] ' + kind + ': ' + msg + (stack ? '\n' + stack : '');
      try { console.error(line); } catch (_) {}
      if (WBS_DIAGNOSTICS_ENABLED) {
        try {
          api('/api/breadcrumb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msg: 'crash:' + kind + ':' + msg, extra: { stack: (stack || '').slice(0, 1500) } }) }).catch(function () {});
        } catch (_) {}
      }
    }
    window.addEventListener('error', function (ev) { wbsReportErr('error', ev); });
    window.addEventListener('unhandledrejection', function (ev) { wbsReportErr('unhandledrejection', ev); });
  }

  var accountMaskEnabled = false;
  try { accountMaskEnabled = localStorage.getItem(WBS_ACCOUNT_MASK_KEY) === '1'; } catch (_) {}
  var state = { accounts: [], current: null, open: false, batchRunning: false, sharedPoolEnabled: false, tokenRefreshAdvanceDays: 7, creditRunId: 0, creditRefreshGeneration: {}, activityRunId: 0, dailyProgressRunId: 0, dailyProgressForceNext: false, dailyProgressRefreshing: {}, dailyProgressRefreshErrors: {}, dailyClaimedExpanded: {}, streakClaiming: {}, creditRemaining: 0, creditSummaryValue: null, mask: accountMaskEnabled, sessionCopyNotice: null, sessionCopyDetailsModal: null, sessionCopyNoticePollTimer: null, sessionCopyNoticeChecked: false, sessionCopyNoticeActiveAttempts: 0 };
  var currentBuild = null;
  // 当前注入的 daemon 版本号（由 daemon.js 注入时把 __WBS_VERSION__ 替换为 DAEMON_VERSION）
  // 「关于」tab 直接展示，升级 daemon 后这里自动同步
  var WBS_VERSION = '__WBS_VERSION__';
  function wbsClientVersion(userAgent) {
    // Electron UA 带宿主版本；不能把 Chrome/Electron 版本当作宿主版本。
    // WorkBuddy Code 升级后的 UA 形如「CodeBuddyCN/1.122.1 … codebuddy/5.1.0 WorkBuddy/5.1.0」，
    // 旧版是「CodeBuddy CN/1.x」「CodeBuddy/1.x」「WorkBuddy AI/1.x」。
    // 直接扫描 UA 里所有 WorkBuddy / CodeBuddy 产品段并取最靠前的一个（客户端自身版本在前），
    // 不再只按 CAPS.clientName 拼死一个产品名，避免更名后关于页版本为空。
    var ua = String(userAgent || '');
    var match = /(?:^|\s)(?:WorkBuddy|CodeBuddy)(?:[\s-]?(?:AI|Code|CN))*\/(\d+(?:\.\d+){1,3})(?=\s|$)/i.exec(ua);
    if (match) return match[1];
    // 兜底：自定义产品名仍按 CAPS.clientName 派生匹配规则。
    var productName = String((typeof CAPS !== 'undefined' && CAPS.clientName) || (WBS_PROFILE_IS_AI ? 'WorkBuddy AI' : 'WorkBuddy'));
    var namePattern = productName.split(/\s+/).map(function (part) {
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('[- ]?');
    match = new RegExp('(?:^|\\s)' + namePattern + '\\/(\\d+(?:\\.\\d+){1,3})(?=\\s|$)', 'i').exec(ua);
    // 一些国际版仍使用 WorkBuddy 作为 UA 产品名。
    if (!match && WBS_PROFILE_IS_AI) match = /(?:^|\s)WorkBuddy\/(\d+(?:\.\d+){1,3})(?=\s|$)/i.exec(ua);
    return match ? match[1] : '';
  }
  var WBS_LANGUAGE = (function () {
    try {
      var saved = localStorage.getItem(WBS_LANGUAGE_KEY);
      if (saved === 'zh' || saved === 'en') return saved;
    } catch (_) {}
    return wbsSystemLanguage();
  })();

  // 纯图标 SVG（stroke 跟随按钮 currentColor）
  var SWITCH_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M16 3l4 4-4 4"/><path d="M20 7H8"/><path d="M8 21l-4-4 4-4"/><path d="M4 17h12"/></svg>';
  var AUTO_COPY_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V6a2 2 0 0 1 2-2h10"/><path d="M15 3l3 1-1 3"/></svg>';
  var TRASH_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>' +
    '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
    '<path d="M10 11v6"/><path d="M14 11v6"/></svg>';
  var MODEL_COPY_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M4 16V6a2 2 0 0 1 2-2h10"/></svg>';
  var MODEL_EDIT_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 16-.8 4.8L8 20l11.5-11.5a2.1 2.1 0 0 0-3-3L5 17z"/><path d="m14.5 7.5 2 2"/></svg>';
  var MODEL_ENABLE_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M8 5.2a1 1 0 0 1 1.55-.83l9.6 6.8a1 1 0 0 1 0 1.66l-9.6 6.8A1 1 0 0 1 8 18.8V5.2Z"/></svg>';
  var AUTO_TAB_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8V4H9"/><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M2 12v4M22 12v4M9 12v2M15 12v2M9 17h6"/></svg>';
  var AUTO_STOP_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>';
  // 停止中：loading 转圈（弧线 + 缺口，配合 .wbs-auto-stopping 的旋转动画）
  var AUTO_STOPPING_SVG =
    '<svg class="wbs-auto-stopping-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="2.2" opacity="0.25"/><path d="M20 12a8 8 0 0 0-8-8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  // 小贴士提示图标（灯泡，tips 通知风格）
  var MODEL_TIP_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.4 1 2.3h6c0-.9.4-1.8 1-2.3A7 7 0 0 0 12 2Z"/></svg>';
  var AUTO_LOG_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h8l4 4v14H7z"/><path d="M15 3v5h5"/><path d="M10 12h6M10 16h6"/></svg>';
  var AUTO_PICK_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4h6M4 4v6M20 4h-6M20 4v6M4 20h6M4 20v-6M20 20h-6M20 20v-6"/><circle cx="12" cy="12" r="2.5"/></svg>';
  var AUTO_DISCOVER_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';
  var AUTO_FAVORITE_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><path d="m12 3.7 2.55 5.17 5.71.83-4.13 4.03.98 5.69L12 16.73l-5.11 2.69.98-5.69L3.74 9.7l5.71-.83L12 3.7Z"/></svg>';
  var GIFT_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="8" width="18" height="4" rx="1"/>' +
    '<path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/>' +
    '<path d="M7.5 8a2.5 2.5 0 0 1 0-5 2.5 2.5 0 0 1 2.5 2.5V8"/>' +
    '<path d="M16.5 8v-2.5a2.5 2.5 0 0 1 5 0 2.5 2.5 0 0 1-2.5 2.5H16.5"/></svg>';
  var LOGOUT_SVG =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>' +
    '<polyline points="16 17 21 12 16 7"/>' +
    '<line x1="21" y1="12" x2="9" y2="12"/></svg>';
  // 积分余额图标：AI 四芒星线条矢量（无背景色，currentColor 跟随文字色）
  var CREDIT_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
    '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>' +
    '<path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>' +
    '</svg>';
  // 签到标签图标：已签对勾 / 未签横线（stroke 跟随 currentColor）
  var CHECKIN_OK_SVG =
    '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>';
  var CHECKIN_NO_SVG =
    '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M6 12h12"/></svg>';
  // 读取中：缺口圆环，尺寸与已签/未签图标一致，颜色跟随 currentColor（主题色）
  var CHECKIN_LOADING_SVG =
    '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5"/></svg>';
  // 读取失败：感叹号圆环，与已签/未签/读取中同尺寸，不再旋转
  var CHECKIN_FAIL_SVG =
    '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="M12 7.6v5.2"/><path d="M12 16.4h.01"/></svg>';
  // 账号排序：上下箭头，悬浮文字说明当前排序口径
  var ACCOUNT_SORT_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"/></svg>';
  // 导出账号：上箭头入托盘
  var EXPORT_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
  // 导入账号：下箭头出托盘
  var IMPORT_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
  var CREDIT_SUMMARY_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2c1.2 4.1 2.9 5.8 7 7-4.1 1.2-5.8 2.9-7 7-1.2-4.1-2.9-5.8-7-7 4.1-1.2 5.8-2.9 7-7Z"/><path d="M13 21h9M15 18v-3m3 3v-6m3 6V9"/></svg>';
  var MODEL_RATE_LIMIT_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 2c1.2 4.1 2.9 5.8 7 7-4.1 1.2-5.8 2.9-7 7-1.2-4.1-2.9-5.8-7-7 4.1-1.2 5.8-2.9 7-7Z"/><path d="m19 13.4 3.6 6.2a1.1 1.1 0 0 1-1 1.6h-7.2a1.1 1.1 0 0 1-1-1.6l3.6-6.2a1.15 1.15 0 0 1 2 0ZM18 16v1.5"/><circle cx="18" cy="19.2" r=".45" fill="currentColor" stroke="none"/></svg>';
  var TOKEN_STATS_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4 19V5M4 19h16"/><path d="m7 15 3-4 3 2 5-7"/></svg>';
  // 用量统计刷新：环形箭头（线条风，currentColor 跟随主题）
  var USAGE_REFRESH_ICON =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M20.5 12a8.5 8.5 0 1 1-2.3-5.8"/><path d="M20.5 4.5V9H16"/></svg>';
  // 脱敏小眼睛：睁眼 = 明文可见（点击后隐藏）；闭眼（斜线） = 已脱敏（点击后显示明文）
  var EYE_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M2.06 12.35C3.2 8.1 7.6 5 12 5s8.8 3.1 9.94 7.35a.5.5 0 0 1 0 .3C20.8 16.9 16.4 20 12 20s-8.8-3.1-9.94-7.35a.5.5 0 0 1 0-.3z"/>' +
    '<circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF_SVG =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M2.06 12.35C3.2 8.1 7.6 5 12 5s8.8 3.1 9.94 7.35a.5.5 0 0 1 0 .3C20.8 16.9 16.4 20 12 20s-8.8-3.1-9.94-7.35a.5.5 0 0 1 0-.3z"/>' +
    '<circle cx="12" cy="12" r="3"/><line x1="4.2" y1="5.6" x2="19.8" y2="18.4"/></svg>';

  // 灵感暂存按钮图标：纯色「灯泡」图标（实心填充风）；fill 用 currentColor 跟随按钮文字色（主题适配）
  var STASH_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" xmlns="http://www.w3.org/2000/svg">' +
    '<path d="M12 2a7 7 0 0 0-4.2 12.6c.62.47 1.06 1.14 1.2 1.9h6c.14-.76.58-1.43 1.2-1.9A7 7 0 0 0 12 2z"/>' +
    '<rect x="9.2" y="17.6" width="5.6" height="1.7" rx=".85"/>' +
    '<rect x="10.2" y="20.3" width="3.6" height="1.5" rx=".75"/>' +
    '</svg>';

  // 探索菜单按钮图标（对话气泡矢量图，fill 跟随按钮文字色；尺寸与暂存按钮图标一致 16）
  var EXPLORE_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">' +
    '<path fill="currentColor" d="M19 3a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7.333L4 21.5c-.824.618-2 .03-2-1V6a3 3 0 0 1 3-3h14Zm-8 9H8a1 1 0 1 0 0 2h3a1 1 0 1 0 0-2Zm5-4H8a1 1 0 0 0-.117 1.993L8 10h8a1 1 0 0 0 .117-1.993L16 8Z"/></svg>';
  // CodeBuddy 的工具栏使用细线图标，保留「灵感灯泡」的含义。
  var NATIVE_STASH_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.75.56 1.28 1.34 1.48 2.2h4.24c.2-.86.73-1.64 1.48-2.2A6 6 0 0 0 12 3Z"/></svg>';
  var NATIVE_EXPLORE_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M5 3h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H8l-5 3V5a2 2 0 0 1 2-2Z"/><path d="M7 8h10M7 13h6"/></svg>';
  var EXPLORE_PREMIUM_SVG =
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>';
  var EXPLORE_CHECK_SVG =
    '<svg viewBox="0 0 20 20" width="15" height="15" fill="currentColor"><path d="M16.707 5.293a1 1 0 0 1 0 1.414l-8 8a1 1 0 0 1-1.414 0l-4-4a1 1 0 0 1 1.414-1.414L8 12.586l7.293-7.293a1 1 0 0 1 1.414 0z" clip-rule="evenodd" fill-rule="evenodd"/></svg>';
  var EXPLORE_LOCK_SVG =
    '<svg viewBox="0 0 20 20" width="15" height="15" fill="currentColor"><path d="M5 9V7a5 5 0 0 1 10 0v2a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2zm8-2v2H7V7a3 3 0 1 1 6 0z" clip-rule="evenodd" fill-rule="evenodd"/></svg>';

  // 今日签到状态展示：账号卡片底部与积分余额并列显示
  function isIdentityExpired(a) {
    if (!a) return false;
    var checkin = a.checkin || {};
    var code = String(checkin.code == null ? '' : checkin.code);
    var message = String(checkin.message || '');
    if (code === '401' || /401|Unauthorized|未授权|登录身份过期/.test(message)) return true;
    if (a.tokenExpiresAt !== undefined && a.tokenExpiresAt !== null && a.tokenExpiresAt !== '') {
      var expiry = Number(a.tokenExpiresAt);
      if (!isFinite(expiry)) expiry = Date.parse(String(a.tokenExpiresAt));
      if (isFinite(expiry) && expiry <= Date.now()) return true;
    }
    return false;
  }

  function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function escAttr(t) { return esc(t).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  // 选择器值转义：只转义双引号时，反斜杠/] 仍会破坏选择器（SyntaxError）。
  function cssEscapeValue(v) {
    var text = String(v == null ? '' : v);
    if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') return CSS.escape(text);
    return text.replace(/["\\\]]/g, '\\$&');
  }

  // 每个积分段只归入一个剩余天数桶；缺失有效期的余额不展示，不猜测到期日。
  // labelOf 由 build 传入（resolveAccountLabel 在 build 作用域内），本函数在模块顶层，不能直接引用它。
  function summarizeCreditDays(accounts, now, labelOf) {
    var buckets = new Map(), unavailable = 0, unlimited = 0;
    function add(days, credits, detail) {
      if (credits > 0 && isFinite(credits)) {
        var bucket = buckets.get(days);
        if (!bucket) { bucket = { credits: 0, segments: [] }; buckets.set(days, bucket); }
        bucket.credits += credits;
        if (detail) bucket.segments.push({
          remaining: credits,
          total: detail.total || credits,
          expiresAt: detail.expiresAt,
          source: detail.source,
          accountName: detail.accountName,
        });
      }
    }
    (accounts || []).forEach(function (account) {
      if (account.creditExpired || isIdentityExpired(account) || typeof account.credits !== 'number' || !isFinite(account.credits)) { unavailable++; return; }
      if (account.creditUnlimited) { unlimited++; return; }
      var balance = Math.max(0, account.credits);
      var segments = Array.isArray(account.creditSegments) ? account.creditSegments : [];
      var accountName = typeof labelOf === 'function'
        ? labelOf(account, account.uid || '未命名账号')
        : (account.uid || '未命名账号');
      segments.forEach(function (segment) {
        if (!segment || !isFinite(Number(segment.remaining))) return;
        var amount = Math.min(balance, Math.max(0, Number(segment.remaining)));
        var expiry = segment.expiresAt;
        var days = expiry !== null && expiry !== undefined && expiry !== '' && isFinite(Number(expiry))
          ? Math.max(0, Math.ceil((Number(expiry) - now) / 86400000)) : null;
        add(days, amount, { total: segment.total || amount, expiresAt: expiry, source: segment.source, accountName: accountName }); balance -= amount;
      });
      add(null, balance);
    });
    return { rows: Array.from(buckets, function (item) {
      var row = { days: item[0], credits: item[1].credits };
      // Keep the public summary shape stable for existing consumers while the
      // popup can still render each underlying account segment.
      Object.defineProperty(row, 'segments', { value: item[1].segments, enumerable: false });
      return row;
    }).filter(function (row) { return row.days !== null; }).sort(function (a, b) {
      if (a.days === b.days) return 0;
      if (a.days === null) return 1;
      if (b.days === null) return -1;
      return a.days - b.days;
    }), accountCount: (accounts || []).length, unavailable: unavailable, unlimited: unlimited };
  }

  function creditOpacity(days) {
    if (days === null || days === undefined || !isFinite(Number(days))) return 1;
    return 0.05 + 0.95 * Math.max(0, Math.min(29, Number(days) - 1)) / 29;
  }

  function createAvatarLibrary(storage) {
    var key = 'wbsAvatarLibrary', state = { selected: 'workdaddy', items: [] };
    // 预设已收敛到机器人：老用户存过的 default / workbuddy 一律归一为 workdaddy，保证始终有可选中的项。
    function normalizePreset(id) { return id === 'default' || id === 'workbuddy' ? 'workdaddy' : id; }
    function validImage(src) { return typeof src === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(src); }
    try {
      var saved = JSON.parse(storage.getItem(key) || 'null');
      if (saved && Array.isArray(saved.items)) {
        var ids = new Set();
        state.items = saved.items.filter(function (item) {
          if (!item || typeof item.id !== 'string' || !/^custom-[a-z0-9-]+$/.test(item.id) || ids.has(item.id) || !validImage(item.src)) return false;
          ids.add(item.id); return true;
        }).map(function (item) {
          // 生成器产出的头像要连同 SVG 参数一起保留，否则重启后切回它时无法重建程序图标
          var m = item.meta && typeof item.meta === 'object' && typeof item.meta.svg === 'string' && item.meta.svg ? item.meta : null;
          return {
            id: item.id, src: item.src,
            meta: m ? { svg: m.svg, expr: String(m.expr || ''), shell: String(m.shell || ''), ball: String(m.ball || '') } : null,
          };
        });
        var savedSelected = normalizePreset(saved.selected);
        if (savedSelected === 'workdaddy' || ids.has(savedSelected)) state.selected = savedSelected;
      } else {
        var legacy = storage.getItem('wbsAvatar');
        if (validImage(legacy)) { state.items = [{ id: 'custom-legacy', src: legacy }]; state.selected = 'custom-legacy'; }
        else if (normalizePreset(legacy) === 'workdaddy') state.selected = 'workdaddy';
      }
    } catch (_) {}
    function snapshot() {
      return {
        selected: state.selected,
        items: state.items.map(function (item) { return { id: item.id, src: item.src, meta: item.meta || null }; }),
      };
    }
    function commit(next) {
      storage.setItem(key, JSON.stringify(next));
      state = next;
      try { storage.removeItem('wbsAvatar'); } catch (_) {}
    }
    return {
      snapshot: snapshot,
      select: function (id) {
        var target = normalizePreset(id);
        if (target !== 'workdaddy' && !state.items.some(function (item) { return item.id === target; })) return;
        var next = snapshot(); next.selected = target; commit(next);
      },
      add: function (src, meta) {
        if (!validImage(src)) throw new Error('无效的图标图片');
        var next = snapshot(), id;
        do { id = 'custom-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }
        while (next.items.some(function (item) { return item.id === id; }));
        next.items.push({ id: id, src: src, meta: meta || null }); next.selected = id; commit(next); return id;
      },
      // 生成器产出的头像带着明白的 SVG 与配色，切回它时要能重新写程序图标
      metaOf: function (id) {
        var found = state.items.filter(function (item) { return item.id === id; })[0];
        return found && found.meta ? found.meta : null;
      },
      srcOf: function (id) {
        var found = state.items.filter(function (item) { return item.id === id; })[0];
        return found ? found.src : '';
      },
      remove: function (id) {
        if (!state.items.some(function (item) { return item.id === id; })) return;
        var next = snapshot(); next.items = next.items.filter(function (item) { return item.id !== id; });
        // 只有删掉的是当前选中项时才回落到机器人，删别的不能把用户当前头像换掉
        if (next.selected === id) next.selected = 'workdaddy';
        commit(next);
      },
    };
  }

  // 签到标签的三种状态：已签到 / 未签到 / 读取中（还没有签到数据时不能谎报未签到）。
  // 判定靠 daemon：今天没查过签到的账号不下发 checkin 键，查过但没签到才发 null。
  // 三种状态都带同尺寸图标，并把全部文案铺在同一格里占位，切换状态时标签宽度不变。
  var CHECKIN_STATES = {
    ok: { label: '已签到', title: '今日已签到' },
    pending: { label: '未签到', title: '今日未签到' },
    loading: { label: '读取中', title: '正在读取签到状态' },
    // 凭据本地解不开或服务端刚拒过：签到查不了，不能一直停在「读取中」。
    fail: { label: '读取失败', title: '账号凭据不可读 请重新登录' },
  };

  function checkinHtml(a) {
    if (CAPS.checkin === false) return '';
    // 今天已确认签到时照常显示已签到；只有拿不到结论（凭据不可读 / 服务端刚拒过）才落到读取失败。
    var confirmed = isCheckedInToday(a);
    var blocked = !confirmed && !!(a && (a.checkinUnavailable === true || a.authRejected === true));
    var state = blocked ? 'fail' : (a && a.checkin === undefined ? 'loading' : (confirmed ? 'ok' : 'pending'));
    var current = CHECKIN_STATES[state];
    var titleText = (state === 'fail' && a && a.authRejected === true)
      ? (a.authRejectedReason === 'foreign-chain'
        ? '同一登录态已在其它产品使用 请在本产品重新登录该账号'
        : a.authRejectedReason === 'seamless-unbound'
          ? '旧版无感登录签发的凭据缺少设备绑定 已失效 请重新登录该账号'
          : '刷新凭据已被服务端吊销 可能另一台设备正在使用同一份导出备份 请在各设备分别官方登录 当前设备需要重新登录该账号')
      : current.title;
    var icon = state === 'ok' ? CHECKIN_OK_SVG : state === 'pending' ? CHECKIN_NO_SVG : state === 'fail' ? CHECKIN_FAIL_SVG : CHECKIN_LOADING_SVG;
    var ghosts = Object.keys(CHECKIN_STATES).map(function (key) {
      return '<span class="wbs-checkin-ghost" aria-hidden="true">' + CHECKIN_STATES[key].label + '</span>';
    }).join('');
    return '<span class="wbs-ck wbs-checkin-tag ' + state + '" title="' + escAttr(titleText) + '">' +
      '<span class="wbs-checkin-ico">' + icon + '</span>' +
      '<span class="wbs-checkin-text"><span class="wbs-checkin-label">' + current.label + '</span>' + ghosts + '</span>' +
      '</span>';
  }

  function isCheckedInToday(a) {
    var c = a && a.checkin;
    return !!(c && c.ok && !c.inactive);
  }

  function isGrowthActiveToday(a) {
    var today = a && a.growthTodayActive;
    // The CN growth calendar uses Beijing time, independently of the OS timezone.
    var date = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    return !!(today && today.ok === true && today.is_active === true && today.date === date);
  }

  function activityStreakHtml(a) {
    if (CAPS.growthDaily === false) return '';
    var value = a && a.activityStreak;
    if (!isKnownActivityStreak(value) && a && a.dailyProgress && isKnownActivityStreak(a.dailyProgress.streak)) value = a.dailyProgress.streak;
    var state = isKnownActivityStreak(value) ? 'ready' : (value && value.status === 'unavailable' ? 'fail' : 'loading');
    var label = state === 'ready' ? '连登 ' + value.days + ' 天' : state === 'fail' ? '读取失败' : '读取中';
    // 读取中 / 读取失败 / 连登 N 天都铺在同一格里占位，状态切换时胶囊宽度不跳。
    return '<span class="wbs-daily-streak-label is-' + state + (state === 'ready' && value.days === 0 ? ' is-zero' : '') + '">' +
      '<span class="wbs-streak-label">' + label + '</span>' +
      '<span class="wbs-streak-ghost" aria-hidden="true">连登 99 天</span><span class="wbs-streak-ghost" aria-hidden="true">读取失败</span>' +
      '</span>';
  }

  function isKnownActivityStreak(value) {
    return !!(value && value.status === 'ready' && Number.isSafeInteger(value.days) && value.days >= 0);
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = String(text);
    return n;
  }

  function maskPhone(p) {
    if (!p) return '';
    if (p.length >= 7) return p.slice(0, 3) + '****' + p.slice(-4);
    return p.slice(0, 1) + '****';
  }

  function fmtTime(ts) {
    if (!ts) return '';
    var d = Date.now() - ts;
    if (d < 60e3) return '刚刚';
    if (d < 3600e3) return Math.floor(d / 60e3) + ' 分钟前';
    if (d < 86400e3) return Math.floor(d / 3600e3) + ' 小时前';
    var dt = new Date(ts);
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  }

  function initial(name) {
    if (!name) return '?';
    var s = String(name).trim();
    return s ? Array.from(s)[0].toUpperCase() : '?';
  }

  // fetch 在参数校验阶段就抛 TypeError（如 HTTP 头名含空格、URL 非法），请求根本没发出；
  // 这与「守护进程没起来」是两类问题，兜底文案不能都归到后者，否则会把用户引去查 daemon。
  var API_INVALID_REQUEST_RE = /Invalid name|Invalid header|Invalid character|Failed to construct|The string did not match/i;
  function apiFailureText(e) {
    var text = String((e && e.message) || e || '');
    if (API_INVALID_REQUEST_RE.test(text)) {
      return { label: '请求构造失败', hint: '客户端接口定义异常 请重启或更新客户端' };
    }
    return { label: '无法连接本地服务', hint: '请确认守护进程已运行' };
  }

  function api(path, opts) {
    opts = opts || {};
    var request = {};
    Object.keys(opts).forEach(function (key) { request[key] = opts[key]; });
    var headers = {};
    if (opts.headers) {
      Object.keys(opts.headers).forEach(function (key) { headers[key] = opts.headers[key]; });
    }
    headers['X-WorkDaddy-Token'] = WBS_API_TOKEN;
    request.headers = headers;
    delete request.responseType;
    var response = fetch(API + path, request);
    return response.then(function (r) {
      if (r.ok && opts.responseType === 'blob') return r.blob().then(function (blob) {
        return { content: blob, mimeType: 'application/octet-stream', count: Number(r.headers.get('X-WorkDaddy-Count') || 0) };
      });
      return r.json().then(function (j) {
        if (!r.ok || j.ok === false) {
          var error = new Error(j.error || '请求失败');
          error.payload = j;
          // HTTP 状态码单独留一份：后端新增的「409 + 专用 code」需要按状态判断，
          // 只靠 payload.error 文本无法区分网关/服务状态。
          error.status = r.status;
          throw error;
        }
        return j;
      });
    });
  }

  // 调试：递归收集所有元素（含 shadowRoot 与同域 iframe），用于抓取输入框内容
  function collectAll(root) {
    var out = [];
    (function walk(node) {
      if (!node || !node.tagName) return;
      out.push(node);
      if (node.shadowRoot) {
        var srKids = node.shadowRoot.querySelectorAll ? node.shadowRoot.querySelectorAll('*') : [];
        for (var i = 0; i < srKids.length; i++) walk(srKids[i]);
      }
      var ch = node.children;
      if (ch) for (var j = 0; j < ch.length; j++) if (ch[j].nodeType === 1) walk(ch[j]);
    })(root);
    return out;
  }
  function allElements() {
    var set = collectAll(document.documentElement);
    try {
      var frames = document.querySelectorAll('iframe');
      for (var i = 0; i < frames.length; i++) {
        try {
          if (frames[i].contentDocument) set = set.concat(collectAll(frames[i].contentDocument.documentElement));
        } catch (e) {}
      }
    } catch (e) {}
    return set;
  }
  // 调试：抓取 WorkBuddy 输入框当前内容（文字/图片/附件/连接器/skill）
  function captureComposer() {
    var els = allElements();
    var editable = [], images = [], attachments = [];
    for (var i = 0; i < els.length; i++) {
      var e = els[i];
      if (!e.tagName) continue;
      var tag = e.tagName;
      var isCE = e.getAttribute && e.getAttribute('contenteditable') === 'true';
      if (tag === 'TEXTAREA' || tag === 'INPUT' || isCE) {
        var txt = (e.innerText || e.textContent || e.value || '').toString();
        editable.push({
          tag: tag,
          isContentEditable: !!isCE,
          text: txt.slice(0, 20000),
          value: (e.value || '').toString().slice(0, 20000),
          html: (e.innerHTML || '').toString().slice(0, 200000),
          placeholder: (e.getAttribute ? (e.getAttribute('placeholder') || '') : ''),
        });
      }
      if (tag === 'IMG') {
        images.push({
          src: (e.src || '').slice(0, 500),
          alt: e.alt || '',
          w: e.naturalWidth || e.width || 0,
          h: e.naturalHeight || e.height || 0,
        });
      }
      var cls = (e.className && e.className.toString()) || '';
      var t = (e.textContent || '').toString().trim();
      if (cls && /attach|chip|file|connector|skill|mention|tag|badge|token|pill/i.test(cls) && t && t.length < 200) {
        var ds = {};
        if (e.dataset) for (var k in e.dataset) ds[k] = e.dataset[k];
        attachments.push({ tag: tag, cls: cls.slice(0, 200), text: t.slice(0, 200), dataset: ds });
      }
    }
    editable.sort(function (a, b) { return (b.text.length + b.value.length) - (a.text.length + a.value.length); });
    return {
      capturedAt: new Date().toISOString(),
      url: location.href,
      title: document.title,
      editableCount: editable.length,
      editable: editable.slice(0, 10),
      imageCount: images.length,
      images: images.slice(0, 50),
      attachmentCount: attachments.length,
      attachments: attachments.slice(0, 100),
    };
  }

  // 定位 WorkBuddy 的 Slate 输入框（composer）
  // 关键修正：WorkBuddy 渲染的消息历史区也是 [data-slate-editor="true"]，
  // 旧实现 document.querySelector('[data-slate-editor="true"]') 会**错把消息历史当成输入框**，
  // 导致 composerHasContent 永远 true（消息历史永远有内容）。修正后：优先在操作栏祖先链内找
  // 可编辑节点；否则取所有 contenteditable 中 y 距 voice-mic-wrap 最近且在其上方的节点（输入框紧贴操作栏上方）。
  function findComposer() {
    var mic = document.querySelector('.voice-mic-wrap');
    if (!mic) {
      // 新版布局（无 voice-mic-wrap）：输入框特征是 [contenteditable=true]，且位于视口下半部、
      // 可见、有尺寸（消息历史是只读渲染，不是 contenteditable=true）。取最靠底部的那个。
      var all = document.querySelectorAll('[contenteditable="true"]');
      var best = null, bestCy = -Infinity;
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (!el.getBoundingClientRect) continue;
        var r = el.getBoundingClientRect();
        if (r.height <= 0 || r.width <= 0) continue;
        var cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        var cy = r.top + r.height / 2;
        if (cy > window.innerHeight * 0.45 && cy > bestCy) { bestCy = cy; best = el; }
      }
      return best || (all.length ? all[0] : null);
    }
    // 1) 在 voice-mic-wrap 祖先链（最多 6 层）内找可编辑节点
    var p = mic.parentElement;
    for (var up = 0; up < 6 && p; up++) {
      try {
        var ed = p.querySelector('[contenteditable="true"]') || p.querySelector('[data-slate-editor="true"]');
        if (ed) return ed;
      } catch (_) {}
      p = p.parentElement;
    }
    // 2) 兜底：所有 contenteditable 中最靠近 voice-mic-wrap 且在其上方的
    var all = document.querySelectorAll('[contenteditable="true"]');
    var mr = mic.getBoundingClientRect();
    var best = null, bestDist = Infinity;
    for (var i = 0; i < all.length; i++) {
      var r = all[i].getBoundingClientRect();
      if (r.height > 0 && r.bottom > 0 && r.bottom <= mr.top + 40) {
        var d = mr.top - r.bottom;
        if (d >= 0 && d < bestDist) { bestDist = d; best = all[i]; }
      }
    }
    if (best) return best;
    // 3) 极兜底：第一个 contenteditable（不再用 data-slate-editor 兜底，避免命中消息历史）
    return all.length ? all[0] : null;
  }
  // 输入框是否有内容（文字或任意 contentblock 节点：图片/文件/技能）
  // 关键：Slate 空输入框时渲染 [data-slate-placeholder="true"] 占位节点（如"今天帮你做些什么？"），
  // innerText 会包含占位文字；contentblock 的可见标签也不是正文。统一通过
  // composerTextFromTree 跳过这两类装饰子树。
  function composerHasContent(editor) {
    if (!editor) return false;
    var text = composerTextFromTree(editor).replace(/[\uFEFF\u200B\u00A0]/g, '').replace(/\s+/g, '');
    if (text.length > 0) return true;
    if (editor.querySelector && editor.querySelector('[data-contentblock]')) return true;
    return false;
  }
  // 干净地抓取输入框内容：只取 Slate 节点（不受页面装饰干扰）
  function getComposerContent() {
    var editor = findComposer();
    if (!editor) return null;
    var orderedBlocks = composerBlocksFromTree(editor);
    var text = orderedBlocks.filter(function (block) { return block.type === 'text'; })
      .map(function (block) { return block.text; }).join('');
    var items = orderedBlocks.filter(function (block) { return block.type !== 'text'; });
    return {
      text: text,
      textLen: text.replace(/[\uFEFF\u200B]/g, '').trim().length,
      items: items,
      orderedBlocks: orderedBlocks,
      capturedAt: new Date().toISOString(),
    };
  }
  // 尽量拿到当前会话 id（URL / 当前布局选中会话 / 标题兜底）
  function getConversationId() {
    try {
      var u = new URL(location.href);
      var q = u.searchParams.get('conversationId') || u.searchParams.get('conversation_id');
      if (q) return q;
    } catch (_) {}
    var selectedId = WBS_COMPAT.getSelectedConversationId(document);
    if (selectedId) return selectedId;
    var any = document.querySelector('[data-conversation-id]');
    if (any) return any.getAttribute('data-conversation-id');
    var titleEl = document.querySelector('[class*="chat-title"],[class*="conversation-title"],[class*="ChatTitle"],[class*="chatTitle"]');
    if (titleEl && titleEl.textContent) return 'title:' + titleEl.textContent.trim().slice(0, 40);
    return 'unknown';
  }

