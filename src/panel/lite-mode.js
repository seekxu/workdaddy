// ===== 低负载模式（手动开关，默认关闭）=====
// 多会话并行时，真正吃资源的是合成器（毛玻璃、动画）和后台轮询，
// 不是数据量本身。这里只做「少画一点、少查一点」：不改布局、不改数据、
// 不缩短任何功能路径。状态放在模块级，页面里的轮询函数和面板都能读到。
var WBS_LITE_MODE_KEY = 'wbs-lite-mode';
var wbsLiteMode = false;
function wbsLiteModeActive() { return wbsLiteMode; }
function wbsLitePollGap(baseMs) {
  var base = Number(baseMs);
  if (!isFinite(base) || base <= 0) return baseMs;
  return wbsLiteMode ? Math.round(base * 3) : base;
}

