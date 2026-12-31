  function start() {
    if (currentBuild && currentBuild.alive && currentBuild.alive()) return currentBuild;
    if (document.body) return registerBuild(build());
    if (pendingReady) return null;
    pendingReady = function onReady() {
      document.removeEventListener('DOMContentLoaded', onReady);
      pendingReady = null;
      if (!currentBuild) registerBuild(build());
    };
    document.addEventListener('DOMContentLoaded', pendingReady);
    return null;
  }

  function destroyWidget() {
    if (pendingReady) {
      document.removeEventListener('DOMContentLoaded', pendingReady);
      pendingReady = null;
    }
    if (currentBuild) {
      var doomedBuild = currentBuild;
      currentBuild = null;
      doomedBuild.destroy();
      if (window.__wbsBuilds && window.__wbsBuilds.filter) {
        window.__wbsBuilds = window.__wbsBuilds.filter(function (instance) { return instance !== doomedBuild; });
      }
    }
    if (css && css.parentNode) css.remove();
    try { delete window.__wbsWidget; } catch (e) { window.__wbsWidget = null; }
  }

  // 样式：参考 WorkBuddy 个人中心菜单（@image#1）——纯白卡片、圆润、简洁分区、灰色副文案
  // 下拉箭头：原生 select 的三角和按钮里的线条箭头并排像两套控件，两者共用同一条
  // mask 图形（编码后的 SVG，位图无关、颜色由 currentColor 决定，深浅主题都不用换图）。
  var WBS_CARET_MASK =
    'url("data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20viewBox=%270%200%2024%2024%27%20fill=%27none%27%20stroke=%27black%27%20stroke-width=%272.4%27%20stroke-linecap=%27round%27%20stroke-linejoin=%27round%27%3E%3Cpath%20d=%27m6%209%206%206%206-6%27/%3E%3C/svg%3E")';
  var css = document.createElement('style');
  css.id = 'wbs-style';
  css.textContent = [
    '.wbs-root{position:fixed;right:22px;bottom:22px;z-index:2147483647;-webkit-app-region:no-drag;app-region:no-drag;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:12px;line-height:1.45;color:var(--wb-color-text-primary,#1f1f1f);-webkit-font-smoothing:antialiased}',
    // 设计令牌：全部注入层表面共用一套字号 / 间距 / 圆角 / 控件高度。
    // 字号阶梯只有七档（10 / 11 / 12 / 13 / 14 / 18 / 22），面板正文 12px，
    // 说明文字 11px，微标签 10px，标题 13–14px，只有小窗主百分比与窄窗大数字用 18–22px。
    '.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-account-note-popover,#wbs-token-stats-modal,.wbs-session-usage-popover,.wbs-session-usage-grid,.wbs-usage-model-menu,.wbs-usage-slider-config,.wbs-message-usage,.wbs-modal,.wbs-message-nav-tooltip,.wbs-auto-inspector-modal{--wbs-fs-2xs:10px;--wbs-fs-xs:11px;--wbs-fs-sm:12px;--wbs-fs-md:13px;--wbs-fs-lg:14px;--wbs-fs-xl:18px;--wbs-fs-display:22px;--wbs-lh-tight:1.3;--wbs-lh-body:1.45;--wbs-lh-loose:1.55;--wbs-sp-1:2px;--wbs-sp-2:4px;--wbs-sp-3:6px;--wbs-sp-4:8px;--wbs-sp-5:10px;--wbs-sp-6:12px;--wbs-sp-7:16px;--wbs-radius-xs:5px;--wbs-radius-sm:7px;--wbs-radius-md:9px;--wbs-radius-lg:12px;--wbs-radius-xl:16px;--wbs-ctl-xs:22px;--wbs-ctl-sm:26px;--wbs-ctl-md:30px}',
    '.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,#wbs-token-stats-modal{--wbs-primary:#22c55e;--wbs-primary-rgb:34,197,94;--wbs-primary-ink:#22c55e;--wbs-primary-soft:rgba(34,197,94,.09);--wbs-primary-soft-hover:rgba(34,197,94,.14);--wbs-series-2:#2563eb;--wbs-series-3:#d2760f;--wbs-series-4:#c026d3;--wbs-series-5:#0d9488;--wbs-series-6:#dc2626;--wbs-series-7:#7c3aed;--wbs-series-8:#7a9c1e;--wbs-series-9:#0891b2;--wbs-series-10:#7c2d12;--wbs-series-11:#db2777;--wbs-series-12:#57534e}',
    'html[data-wbs-theme-id="dark"] .wbs-root,html[data-wbs-theme-id="dark"] .wbs-status-popover,html[data-wbs-theme-id="dark"] .wbs-credit-summary-popover,html[data-wbs-theme-id="dark"] #wbs-token-stats-modal,:is(html[data-wbs-theme-id$="-dark"]) .wbs-root,:is(html[data-wbs-theme-id$="-dark"]) .wbs-status-popover,:is(html[data-wbs-theme-id$="-dark"]) .wbs-credit-summary-popover,:is(html[data-wbs-theme-id$="-dark"]) #wbs-token-stats-modal,html[data-wbs-theme-id="nebula"] .wbs-root,html[data-wbs-theme-id="nebula"] .wbs-status-popover,html[data-wbs-theme-id="nebula"] .wbs-credit-summary-popover,html[data-wbs-theme-id="nebula"] #wbs-token-stats-modal,:is(html[data-theme="dark"],html.cb-dark,body[data-vscode-theme-name*="dark" i]) .wbs-root,:is(html[data-theme="dark"],html.cb-dark,body[data-vscode-theme-name*="dark" i]) .wbs-status-popover,:is(html[data-theme="dark"],html.cb-dark,body[data-vscode-theme-name*="dark" i]) .wbs-credit-summary-popover,:is(html[data-theme="dark"],html.cb-dark,body[data-vscode-theme-name*="dark" i]) #wbs-token-stats-modal{--wbs-primary:#7f77dd;--wbs-primary-rgb:127,119,221;--wbs-primary-ink:#7f77dd;--wbs-primary-soft:rgba(127,119,221,.12);--wbs-primary-soft-hover:rgba(127,119,221,.18);--wbs-series-2:#62a8ff;--wbs-series-3:#f0a347;--wbs-series-4:#d959e8;--wbs-series-5:#3ff3e3;--wbs-series-6:#e64c4c;--wbs-series-7:#9a63f7;--wbs-series-8:#b6de5a;--wbs-series-9:#38d4fa;--wbs-series-10:#c9805c;--wbs-series-11:#f071a8;--wbs-series-12:#9f9a93}',
    // 浮层与汇总卡不在 .wbs-root 里，必须自己带上配色变量，否则图例圆点与堆叠段会透明。
    // 视觉令牌集中在这里，宿主主题只覆盖颜色，不重复覆盖布局与动效。
    '.wbs-session-usage-popover{--wbs-primary:#22c55e;--wbs-primary-rgb:34,197,94;--wbs-series-1:#4c1d95;--wbs-series-2:#5b21b6;--wbs-series-3:#6d28d9;--wbs-series-4:#7c3aed;--wbs-series-5:#8b5cf6;--wbs-cat-1:#8b8277;--wbs-cat-2:#788c5d;--wbs-cat-3:#d97757;--wbs-cat-4:#5d8fc4;--wbs-cat-5:#a37a9c;--wbs-usage-surface:var(--wb-bg-popover,#fff);--wbs-usage-surface-raised:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 4%,transparent);--wbs-usage-border:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent);--wbs-usage-border-subtle:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 7%,transparent);--wbs-usage-text:#1f2329;--wbs-usage-text-secondary:rgba(31,35,41,.62);--wbs-usage-text-tertiary:var(--wb-icon-tertiary,#969aa3);--wbs-usage-success:#4fae76;--wbs-usage-warning:#d4a843;--wbs-usage-danger:#d96b62;--wbs-usage-success-ink:#2f8a5b;--wbs-usage-warning-ink:#967015;--wbs-usage-danger-ink:#b85048;--wbs-usage-track:color-mix(in srgb,var(--wbs-usage-text,#1f2329) 10%,transparent);--wbs-usage-radius-summary:12px;--wbs-usage-radius-panel:16px;--wbs-usage-radius-inner:10px;--wbs-usage-shadow-summary:0 4px 18px rgba(20,24,32,.10);--wbs-usage-shadow-panel:0 1px 3px rgba(0,0,0,.05),0 14px 36px -14px rgba(0,0,0,.38);--wbs-usage-duration-fast:120ms;--wbs-usage-duration-base:180ms;--wbs-usage-duration-exit:140ms;--wbs-usage-duration-progress:220ms;--wbs-usage-ease:cubic-bezier(.2,.8,.2,1);--wbs-usage-progress-height:4px;--wbs-usage-hero-progress-height:5px;--wbs-slider-size:24px;--wbs-usage-tank-w:50px;--wbs-usage-tank-h:92px;--wbs-usage-ease-roll:cubic-bezier(.2,1.35,.35,1);--wbs-usage-glint:#fff;--wbs-usage-spec:#eaf1ff;--wbs-usage-spec-soft:color-mix(in srgb,var(--wbs-usage-spec) 22%,transparent);--wbs-usage-spec-rim:color-mix(in srgb,var(--wbs-usage-spec) 38%,transparent);--wbs-usage-shade:#01060f;--wbs-usage-shade-edge:color-mix(in srgb,var(--wbs-usage-shade) 42%,transparent);--wbs-usage-stroke:color-mix(in srgb,var(--wb-color-text-primary) 28%,transparent);--wbs-usage-hairline:color-mix(in srgb,var(--wb-color-text-primary) 7%,transparent);--wbs-boil:0;--wbs-sway-scale:1}',
    ':is(html[data-wbs-theme-id="dark"],html[data-wbs-theme-id$="-dark"],html[data-wbs-theme-id="nebula"],html[data-theme="dark"],html.cb-dark,body[data-vscode-theme-name*="dark" i]) .wbs-session-usage-popover{--wbs-primary:#7f77dd;--wbs-primary-rgb:127,119,221;--wbs-series-1:#c4b5fd;--wbs-series-2:#a78bfa;--wbs-series-3:#8b5cf6;--wbs-series-4:#7c3aed;--wbs-series-5:#6d28d9;--wbs-cat-1:#b0aea5;--wbs-cat-2:#9db58a;--wbs-cat-3:#e99777;--wbs-cat-4:#7fa8d4;--wbs-cat-5:#c59bbd;--wbs-usage-surface:#202126;--wbs-usage-surface-raised:rgba(255,255,255,.065);--wbs-usage-border:rgba(255,255,255,.14);--wbs-usage-border-subtle:rgba(255,255,255,.09);--wbs-usage-text:#f2f3f5;--wbs-usage-text-secondary:rgba(235,236,240,.66);--wbs-usage-text-tertiary:#a8adb7;--wbs-usage-success-ink:#4fae76;--wbs-usage-warning-ink:#d4a843;--wbs-usage-danger-ink:#d96b62;--wbs-usage-track:#37383c;--wbs-usage-shadow-summary:0 4px 18px rgba(0,0,0,.32);--wbs-usage-shadow-panel:0 2px 4px rgba(0,0,0,.2),0 18px 40px -12px rgba(0,0,0,.5);--wbs-usage-spec:#fff;--wbs-usage-spec-soft:color-mix(in srgb,var(--wbs-usage-spec) 30%,transparent);--wbs-usage-spec-rim:color-mix(in srgb,var(--wbs-usage-spec) 52%,transparent);--wbs-usage-shade:#0b1220;--wbs-usage-shade-edge:color-mix(in srgb,var(--wbs-usage-shade) 26%,transparent);--wbs-usage-stroke:color-mix(in srgb,var(--wb-color-text-primary) 32%,transparent);--wbs-usage-hairline:color-mix(in srgb,var(--wb-color-text-primary) 9%,transparent)}',
    // 机器人入口：贴在输入工具条「上下文」左侧，28px 圆形命中区，生成中右上角脉冲。
    '.wbs-usage-launcher{position:relative;-webkit-app-region:no-drag;app-region:no-drag;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;flex:0 0 30px;margin:0 2px;padding:0;border:0;border-radius:9px;background:transparent;color:var(--wb-icon-secondary,#6b7280);vertical-align:middle;visibility:visible;opacity:1;cursor:pointer;isolation:isolate;transition:background var(--wbs-usage-duration-fast) var(--wbs-usage-ease),color var(--wbs-usage-duration-fast) var(--wbs-usage-ease),transform var(--wbs-usage-duration-fast) var(--wbs-usage-ease)}',
    '.wbs-usage-launcher[hidden]{display:none}',
    '.wbs-usage-launcher:hover,.wbs-usage-launcher:focus-visible{background:color-mix(in srgb,var(--wbs-primary,#8b5cf6) 12%,transparent);color:var(--wbs-primary,#8b5cf6)}',
    '.wbs-usage-launcher:active{transform:scale(.94)}',
    '.wbs-usage-launcher:focus-visible{outline:2px solid color-mix(in srgb,var(--wbs-primary,#8b5cf6) 62%,transparent);outline-offset:2px}',
    '.wbs-usage-launcher svg{display:block;width:17px;height:17px}',

    // 深色下也必须跟主题强调色走：这两条在历史版本里写死了紫色（#c4b5fd / rgba(139,92,246)），
    // 而它们的特异性压过 daddy-ui.css，切到 codex 等主题后只有「深色 + 悬浮」露出紫底。
    'html.cb-dark .wbs-usage-launcher,html[data-theme="dark"] .wbs-usage-launcher,body[data-vscode-theme-name*="dark" i] .wbs-usage-launcher{color:color-mix(in srgb,var(--wbs-usage-accent,var(--wb-icon-secondary,rgba(255,255,255,.72))) 84%,var(--wb-color-text-primary,#f2f3f5))}',
    'html.cb-dark .wbs-usage-launcher:hover,html[data-theme="dark"] .wbs-usage-launcher:hover,body[data-vscode-theme-name*="dark" i] .wbs-usage-launcher:hover{color:var(--wbs-usage-accent,var(--wb-primary,#8b5cf6));background:color-mix(in srgb,var(--wbs-usage-accent,var(--wb-primary,#8b5cf6)) 18%,transparent)}',
    '.wbs-session-usage-copy{display:inline-flex;align-items:center;justify-content:center;flex:0 0 28px;width:28px;height:28px;box-sizing:border-box;overflow:hidden;padding:0;border:0;border-radius:8px;background:transparent;color:var(--wbs-usage-text-tertiary);font:inherit;font-size:12px;line-height:1;cursor:pointer;box-shadow:none;transition:background var(--wbs-usage-duration-fast) var(--wbs-usage-ease),color var(--wbs-usage-duration-fast) var(--wbs-usage-ease)}',
    '.wbs-session-usage-copy:hover,.wbs-session-usage-copy:focus-visible{background:var(--wb-bg-hover,#f2f2f7);color:var(--wb-color-text-primary,#1d1d1f)}',
    '.wbs-session-usage-copy-icon{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:0 0 14px}',
    '.wbs-session-usage-copy-icon svg{display:block;width:14px;height:14px;flex:0 0 14px}',
    '.wbs-session-usage-copy-glyph{opacity:1;transition:opacity .12s ease,transform .18s ease}',
    '.wbs-session-usage-copy-icon .wbs-session-usage-check-glyph{display:none;opacity:0;transform:scale(.55)}',
    '.wbs-session-usage-copy-label{display:none}',
    '.wbs-session-usage-copy:focus-visible{outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 50%,transparent);outline-offset:2px}',
    '.wbs-session-usage-copy:disabled{opacity:.58;cursor:wait}',
    '.wbs-session-usage-copy.is-copied .wbs-session-usage-copy-glyph{display:none}.wbs-session-usage-copy.is-copied .wbs-session-usage-check-glyph{display:block;opacity:1;transform:scale(1);animation:wbs-session-copy-check .24s ease-out}.wbs-session-usage-copy.is-copied .wbs-session-usage-check-glyph path{stroke-dasharray:24;stroke-dashoffset:24;animation:wbs-session-copy-check-draw .3s ease-out .02s forwards}.wbs-session-usage-copy.is-copied{color:var(--wb-color-text-primary,#1f1f1f)}',
    '@keyframes wbs-session-copy-check{from{opacity:0;transform:scale(.55)}to{opacity:1;transform:scale(1)}}',
    '@keyframes wbs-session-copy-check-draw{from{stroke-dashoffset:24}to{stroke-dashoffset:0}}',
    // 数据瓦片：本轮 / 平均速度与会话统计共用一套排版，标签在上、数值在下。
    '.wbs-session-usage-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--wbs-usage-border-subtle)}',
    '.wbs-session-usage-stats[hidden]{display:none}',
    '.wbs-session-usage-stats .wbs-usage-metric{grid-column:1/-1}',
    '.wbs-usage-tile{display:flex;flex-direction:column;gap:3px;min-width:0;padding:8px 10px;border-radius:10px;background:var(--wbs-usage-surface-raised)}',
    '.wbs-usage-tile[hidden]{display:none}',
    '.wbs-usage-tile-label{font-size:12px;line-height:15px;color:var(--wbs-usage-text-tertiary)}',
    '.wbs-usage-tile-value{font-size:13px;line-height:20px;font-weight:650;font-variant-numeric:tabular-nums;color:var(--wbs-usage-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.wbs-session-usage-copy.is-copied .wbs-session-usage-copy-glyph{display:none}.wbs-session-usage-copy.is-copied .wbs-session-usage-check-glyph{display:block;opacity:1;transform:scale(1);animation:wbs-session-copy-check .24s ease-out}.wbs-session-usage-copy.is-copied .wbs-session-usage-check-glyph path{stroke-dasharray:24;stroke-dashoffset:24;animation:wbs-session-copy-check-draw .3s ease-out .02s forwards}.wbs-session-usage-copy.is-copied{color:var(--wb-color-text-primary,#1f1f1f)}',
    '@keyframes wbs-session-copy-check{from{opacity:0;transform:scale(.55)}to{opacity:1;transform:scale(1)}}',
    '@keyframes wbs-session-copy-check-draw{from{stroke-dashoffset:24}to{stroke-dashoffset:0}}',
    '.wbs-session-usage-loading{color:var(--wb-icon-secondary,#667085);font-weight:400}',
    '.wbs-session-usage-popover{position:fixed;-webkit-app-region:no-drag;app-region:no-drag;z-index:2147483000;box-sizing:border-box;padding:12px;border:1px solid var(--wbs-usage-border);border-radius:var(--wbs-usage-radius-panel);background:color-mix(in srgb,var(--wbs-usage-surface) 94%,transparent);color:var(--wbs-usage-text);font:inherit;font-size:12px;line-height:1.45;box-shadow:var(--wbs-usage-shadow-panel);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);overflow:hidden;overscroll-behavior:contain;transform-origin:var(--wbs-usage-transform-origin,50% 100%);animation:wbs-usage-pop-in var(--wbs-usage-duration-base) var(--wbs-usage-ease);transition:border-color .2s ease,box-shadow .2s ease,background-color .2s ease}',
    // 整窗禁选禁复制：小窗内所有读数与文案都不可框选，复制按钮仍是显式操作不受影响。
    '.wbs-session-usage-popover,.wbs-session-usage-popover *{user-select:none;-webkit-user-select:none}',
    '.wbs-session-usage-popover ::selection,.wbs-session-usage-popover *::selection{background:transparent;color:inherit}',
    '.wbs-session-usage-popover[hidden]{display:none}',
    // 拖动/调宽期间关掉背景模糊：毛玻璃每帧都要按新位置重算背景（尤其换过主题、
    // 背景渐变刚变过时），Windows 上表现为按下后窗口滞后一两秒才跟手。
    '.wbs-session-usage-popover.is-dragging,.wbs-session-usage-popover.is-resizing{transition:none!important;will-change:left,top;backdrop-filter:none;-webkit-backdrop-filter:none}',
    // 拖拽/调宽结束后兜底禁用动画：防止任何后续样式让浮层在松手后重播位移。
    '.wbs-session-usage-popover.no-pop-anim{animation:none!important}',
    '.wbs-session-usage-popover.is-dragging .wbs-session-usage-detail-title-row{cursor:grabbing}',
    '.wbs-session-usage-popover.is-closing{pointer-events:none;animation:wbs-usage-pop-out var(--wbs-usage-duration-exit) var(--wbs-usage-ease) forwards}',
    // 入场只淡入、不做位移缩放：动画期间可见位置必须等于布局位置，否则按下拖动会瞬移。
    '@keyframes wbs-usage-pop-in{from{opacity:0}to{opacity:1}}',
    '@keyframes wbs-usage-pop-out{from{opacity:1;transform:translateY(0) scale(1)}to{opacity:0;transform:translateY(4px) scale(.99)}}',
    '.wbs-session-usage-detail-title-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}',
    '.wbs-session-usage-detail-title-row:active{cursor:grabbing}',
    '.wbs-session-usage-detail-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:700;line-height:1.4;letter-spacing:-.2px}',
    '.wbs-session-usage-detail-head,.wbs-session-usage-detail-row{display:grid;grid-template-columns:18px minmax(0,1fr) 46px 58px 48px;gap:7px;align-items:center}',
    '.wbs-session-usage-detail-head[hidden],.wbs-session-usage-detail-body[hidden]{display:none}',
    '.wbs-session-usage-detail-head{margin-top:10px;padding:6px 0;border-top:1px solid var(--wb-border-subtle,#eee);border-bottom:1px solid var(--wb-border-subtle,#eee);color:var(--wb-color-text-secondary,#5f6368);font-size:12px}',
    '.wbs-session-usage-detail-head span,.wbs-session-usage-detail-row span{text-align:left}',
    '.wbs-session-usage-detail-row{min-height:32px;border-bottom:1px solid var(--wb-border-subtle,#eee);color:var(--wb-color-text-secondary,#5f6368);font-size:12px;font-variant-numeric:tabular-nums}',
    '.wbs-session-usage-detail-row:last-child{border-bottom:0}',
    '.wbs-session-usage-model{min-width:0;overflow:hidden;color:var(--wb-color-text-primary,#1f1f1f);text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-session-usage-empty{padding:10px 0;color:var(--wb-color-text-secondary,#5f6368);font-size:12px;line-height:1.5}',
    'html.cb-dark .wbs-session-usage-copy,html[data-theme="dark"] .wbs-session-usage-copy,body[data-vscode-theme-name*="dark" i] .wbs-session-usage-copy{border:0;background:transparent;color:var(--wb-color-text-primary,#f2f3f5);box-shadow:none}html.cb-dark .wbs-session-usage-copy:hover,html[data-theme="dark"] .wbs-session-usage-copy:hover,body[data-vscode-theme-name*="dark" i] .wbs-session-usage-copy:hover{background:var(--wb-bg-hover,#34363b);color:var(--wb-color-text-primary,#f2f3f5);box-shadow:0 2px 8px rgba(0,0,0,.25)}',
    'html.cb-dark .wbs-session-usage-popover,html[data-theme="dark"] .wbs-session-usage-popover,body[data-vscode-theme-name*="dark" i] .wbs-session-usage-popover{background:color-mix(in srgb,var(--wbs-usage-surface,#202126) 94%,transparent);color:var(--wbs-usage-text,#f2f3f5);box-shadow:0 8px 22px rgba(0,0,0,.32)}',
    'html[data-wbs-theme-id="nebula"] .wbs-session-usage-copy:hover,html[data-wbs-theme-id="nebula"] .wbs-session-usage-copy:focus-visible{background:color-mix(in srgb,var(--wb-bg-popover,#1a1729) 88%,transparent);color:var(--wb-color-text-primary,#e8e5ff);box-shadow:0 3px 12px rgba(0,0,0,.32)}',
    '.wbs-session-usage-context{flex:0 0 auto;font-variant-numeric:tabular-nums;font-weight:600}',
    '.wbs-session-usage-context.is-ok{color:var(--wbs-usage-success)}.wbs-session-usage-context.is-warn{color:var(--wbs-usage-warning)}.wbs-session-usage-context.is-crit{color:var(--wbs-usage-danger)}',
    '.wbs-session-usage-chip{flex:0 0 auto;font-variant-numeric:tabular-nums;font-weight:500}',
    '.wbs-session-usage-chip.is-ok{color:var(--wbs-usage-success)}.wbs-session-usage-chip.is-warn{color:var(--wbs-usage-warning)}.wbs-session-usage-chip.is-crit{color:var(--wbs-usage-danger)}',
    '.wbs-session-usage-chip.is-unreported{color:var(--wbs-usage-text-tertiary);font-weight:400}',
    '.wbs-session-usage-hero{--wbs-boil:0;--wbs-sway-scale:1;--wbs-usage-liquid:var(--wbs-usage-liquid-normal);position:relative;display:flex;align-items:stretch;column-gap:12px;margin-top:10px;padding:8px 10px;box-sizing:border-box}',
    '.wbs-session-usage-hero[hidden]{display:none}',
    // 新任务：只留「上下文占用」标题与液罐，大数字读数和下方统计收起，开始任务后再显示。
    '.wbs-session-usage-hero.is-task-idle .wbs-session-usage-hero-head,.wbs-session-usage-hero.is-task-idle .wbs-session-usage-hero-breakdown{display:none}',
    '.wbs-session-usage-hero.is-task-idle .wbs-session-usage-hero-side{justify-content:flex-start}',
    '.wbs-session-usage-hero-side{display:flex;flex:1 1 auto;flex-direction:column;justify-content:flex-start;gap:2px;min-width:0}',
    // 上下文占用模块自己的折叠按钮：贴在模块右上角，只收这一个模块，不影响其它模块。
    '.wbs-session-usage-hero-collapse{position:absolute;top:4px;right:4px;z-index:8;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--wbs-usage-text-tertiary);cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '.wbs-session-usage-hero-collapse:hover,.wbs-session-usage-hero-collapse:focus-visible{background:var(--wbs-usage-hover,rgba(128,128,128,.16));color:var(--wbs-usage-text)}',
    '.wbs-session-usage-hero-collapse svg{display:block;flex:none;width:13px;height:13px}',
    '.wbs-session-usage-hero-label{align-self:flex-start;color:var(--wbs-usage-text-secondary);font-size:11px;font-weight:600;line-height:1.3}',
    '.wbs-session-usage-hero-head{display:flex;align-items:baseline;justify-content:flex-start;gap:8px;min-width:0;transform-origin:left center;transition:transform .16s cubic-bezier(.2,.8,.2,1)}',
    // 悬浮百分比读数会展开占用网格总览，读数轻微放大作为「已选中」反馈，与明细行数字一致。
    '.wbs-session-usage-hero-head.is-active{transform:scale(1.12)}',
    '@media (prefers-reduced-motion:reduce){.wbs-session-usage-hero-head{transition:none}}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) .wbs-session-usage-hero-head{transition:none}',
    '.wbs-session-usage-hero-pct{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}',
    // 字距必须给正数：这个字号下的粗体数字侧边距几乎为零，负字距会让「44%」的
    // 数字与百分号墨迹直接压在一起，读起来像被遮挡。
    '.wbs-session-usage-hero-pct-roll{flex:0 0 auto;display:flex;align-items:flex-start;overflow:hidden;font-size:22px;font-weight:700;line-height:1.05;letter-spacing:.03em;font-variant-numeric:tabular-nums;color:var(--wbs-ui-accent-ink,var(--wbs-usage-accent-ink,var(--wbs-usage-accent,#8b5cf6)))}',
    // 前置 .wbs-session-usage-popover 是为了压过下面的 Gemini 实心紫规则（两者同为三档选择器时，
    // 后写的 Gemini 会盖掉红档，≥90% 就永远不变红）。
    '.wbs-session-usage-popover .wbs-session-usage-hero.is-crit .wbs-session-usage-hero-pct-roll{color:var(--wbs-usage-liquid-ink-crit)}',
    '.wbs-session-usage-hero.is-unknown .wbs-session-usage-hero-pct-roll{color:var(--wbs-usage-text-tertiary)}',
    // 上下文里的数字与会话指标共用同一套滚字：只滚真正变了的那一位，旧数向上滚出、
    // 新数从下面滚进，数值回落也走同一方向。关键帧单独命名，不依赖 daddy-ui.css 的加载顺序。
    '.wbs-session-usage-popover .wbs-stat-roll{position:relative;display:inline-block;clip-path:inset(0)}',
    '.wbs-session-usage-popover .wbs-stat-cell{position:relative;display:inline-block}',
    '.wbs-session-usage-popover .wbs-stat-roll-to{display:block}',
    '.wbs-session-usage-popover .wbs-stat-roll-from{position:absolute;inset:0;display:block;overflow:hidden;white-space:nowrap;pointer-events:none;opacity:0}',
    '.wbs-session-usage-popover .wbs-stat-cell.is-up>.wbs-stat-roll-to{animation:wbs-ctx-stat-roll-in .26s cubic-bezier(.22,.8,.26,1)}',
    '.wbs-session-usage-popover .wbs-stat-cell.is-up>.wbs-stat-roll-from{animation:wbs-ctx-stat-roll-out .18s cubic-bezier(.4,0,.7,1) forwards}',
    '@keyframes wbs-ctx-stat-roll-in{from{transform:translateY(100%);opacity:.35}to{transform:translateY(0);opacity:1}}',
    '@keyframes wbs-ctx-stat-roll-out{from{transform:translateY(0);opacity:1}to{transform:translateY(-100%);opacity:0}}',
    '@media (prefers-reduced-motion:reduce){.wbs-session-usage-popover :is(.wbs-stat-roll-to,.wbs-stat-roll-from){animation:none}}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) .wbs-session-usage-popover :is(.wbs-stat-roll-to,.wbs-stat-roll-from){animation:none}',
    // 上下文明细常驻在液罐右侧：色块 + 名称 + token 数 + 百分比，四列定宽让每行数字纵向对齐。
    '.wbs-session-usage-hero-breakdown{display:flex;flex-direction:column;gap:1px;min-width:0;margin-top:4px}',
    '.wbs-session-usage-grid-row{display:grid;grid-template-columns:8px minmax(0,1fr) 44px 34px;align-items:center;column-gap:4px;min-height:17px;padding:0 2px;border-radius:5px;color:var(--wbs-usage-text-secondary);font-size:11px;line-height:1.4;transition:background-color .14s ease,box-shadow .14s ease}',
    '.wbs-session-usage-grid-row.is-hot{background:color-mix(in srgb,var(--wbs-row-color,var(--wbs-usage-text-secondary)) 12%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wbs-row-color,var(--wbs-usage-text-secondary)) 38%,transparent)}',
    '.wbs-session-usage-grid-chip{display:block;box-sizing:border-box;width:8px;height:8px;border-radius:2.5px}',
    '.wbs-session-usage-grid-row.is-free .wbs-session-usage-grid-chip{border:1px dashed var(--wbs-usage-border-subtle)}',
    '.wbs-session-usage-grid-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-session-usage-grid-row-value{text-align:right;color:var(--wbs-usage-text);font-variant-numeric:tabular-nums;white-space:nowrap;transform-origin:right center;transition:transform .16s cubic-bezier(.2,.8,.2,1)}',
    '.wbs-session-usage-grid-row-pct{text-align:right;color:var(--wbs-usage-text-secondary);font-variant-numeric:tabular-nums;white-space:nowrap;transform-origin:right center;transition:transform .16s cubic-bezier(.2,.8,.2,1)}',
    '.wbs-session-usage-grid-row.is-hot :is(.wbs-session-usage-grid-row-value,.wbs-session-usage-grid-row-pct){transform:scale(1.12);color:var(--wbs-usage-text)}',
    '.wbs-session-usage-grid-row.is-hot .wbs-session-usage-grid-label{color:var(--wbs-usage-text)}',
    '@media (prefers-reduced-motion:reduce){.wbs-session-usage-grid-row :is(.wbs-session-usage-grid-row-value,.wbs-session-usage-grid-row-pct){transition:none}}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) .wbs-session-usage-grid-row :is(.wbs-session-usage-grid-row-value,.wbs-session-usage-grid-row-pct){transition:none}',
    '.wbs-session-usage-grid-row.is-free :is(.wbs-session-usage-grid-label,.wbs-session-usage-grid-row-value,.wbs-session-usage-grid-row-pct){color:var(--wbs-usage-text-tertiary)}',
    '.wbs-session-usage-hero-bar{flex:0 0 var(--wbs-usage-tank-w);position:relative;width:var(--wbs-usage-tank-w);min-height:var(--wbs-usage-tank-h);border:1px solid var(--wbs-usage-stroke);border-radius:var(--wbs-usage-radius-inner);background:var(--wbs-usage-tank-bg);overflow:hidden;isolation:isolate;--wbs-usage-level:0}',
    '.wbs-session-usage-hero-bar{box-shadow:0 1px 0 rgba(255,255,255,.5),0 10px 18px -12px rgba(9,14,32,.5),inset 0 0 0 1px rgba(255,255,255,.14)}',
    // 液柱本体与液面由 canvas 逐帧绘制；这一层只留液体内流，跟着液位一起下移。
    '.wbs-session-usage-hero-bar-fill{position:absolute;inset:0;z-index:3;display:block;overflow:hidden;pointer-events:none;transform:translateY(calc((1 - var(--wbs-usage-fill-level,var(--wbs-usage-level))) * 100%));transition:none}',
    '.wbs-session-usage-hero-bar-liquid{position:absolute;inset:0;z-index:2;display:block;width:100%;height:100%;pointer-events:none}',
    // 档位只换液体本色，不另写一套渐变：以前 warn/crit 把整条 background 覆盖成旧公式，
    // 液面下的亮带按整个罐高算，87% 时亮到 30px 深，整罐发白发平。
    // 中间那档黄色已去掉：75–89% 保持液体本色，只有 ≥90% 才换成红色。
    '.wbs-session-usage-hero.is-crit{--wbs-usage-liquid:var(--wbs-usage-liquid-crit)}',
    // 液体内流分两层：::before 是反向缓移的深层光幕，::after 是三团随流漂移的柔光，
    // 都裁在液柱里纯合成位移、不做 blur；空闲与关闭沸腾装饰时也持续流动。
    '.wbs-session-usage-hero-bar-fill::before{content:"";position:absolute;inset:-14% -22% 0;background-image:linear-gradient(103deg,transparent 16%,rgba(255,255,255,.09) 36%,rgba(255,255,255,.025) 52%,transparent 68%),radial-gradient(46% 18% at 64% 32%,rgba(255,255,255,.08),transparent 74%);opacity:calc(.55 + .3 * var(--wbs-boil,0));animation:wbs-usage-liquid-undertow 8s ease-in-out infinite;pointer-events:none}',
    '@keyframes wbs-usage-liquid-undertow{0%,100%{transform:translate3d(5%,3%,0) scale(1.05)}50%{transform:translate3d(-5%,-2%,0) scale(1.12)}}',
    '.wbs-session-usage-hero-bar-fill::after{content:"";position:absolute;inset:-8% -12% 0;background-image:radial-gradient(30% 9% at 34% 18%,rgba(255,255,255,.16),transparent 72%),radial-gradient(24% 7% at 68% 46%,rgba(255,255,255,.13),transparent 74%),radial-gradient(34% 10% at 46% 74%,rgba(255,255,255,.09),transparent 76%);opacity:calc(.42 + .4 * var(--wbs-boil,0));animation:wbs-usage-liquid-flow 6.8s ease-in-out infinite;pointer-events:none}',
    '@keyframes wbs-usage-liquid-flow{0%,100%{transform:translate3d(-4%,2%,0) scale(1.04)}50%{transform:translate3d(4%,-3%,0) scale(1.12)}}',
    '.wbs-session-usage-hero-bar::before{content:"";position:absolute;inset:0;z-index:5;border-radius:inherit;pointer-events:none;background-image:radial-gradient(120% 40% at 8% -12%,var(--wbs-usage-spec-soft),transparent 72%),linear-gradient(166deg,color-mix(in srgb,var(--wbs-usage-spec) 26%,transparent) 0 6%,color-mix(in srgb,var(--wbs-usage-spec) 6%,transparent) 18%,transparent 34%),linear-gradient(96deg,transparent 58%,color-mix(in srgb,var(--wbs-usage-spec) 11%,transparent) 88%,transparent),linear-gradient(0deg,color-mix(in srgb,var(--wbs-usage-spec) 8%,transparent),transparent 14%),linear-gradient(90deg,rgba(9,14,32,.32),rgba(9,14,32,.1) 8%,transparent 21%,transparent 71%,rgba(9,14,32,.12) 86%,rgba(9,14,32,.38)),linear-gradient(0deg,rgba(9,14,32,.24),transparent 8%),linear-gradient(180deg,rgba(9,14,32,.18),transparent 10%);box-shadow:inset 1px 1px 0 var(--wbs-usage-spec-rim),inset -1px -1px 0 var(--wbs-usage-shade-edge),inset 1px 1px 3px -2px color-mix(in srgb,var(--wbs-usage-spec) 40%,transparent),inset 0 8px 10px -8px rgba(9,14,32,.42),inset 0 -6px 9px -7px rgba(255,255,255,.3)}',
    '.wbs-session-usage-hero-bar::after{content:"";position:absolute;inset:0;z-index:5;border-radius:inherit;pointer-events:none;background-image:linear-gradient(90deg,transparent 13%,rgba(255,255,255,.34) 17%,rgba(255,255,255,.18) 20%,transparent 25%);-webkit-mask-image:linear-gradient(180deg,#000 0,#000 60%,rgba(0,0,0,.32) 100%);mask-image:linear-gradient(180deg,#000 0,#000 60%,rgba(0,0,0,.32) 100%)}',
    // 气泡行程按当前液位重算并停在水面下方，不需要再靠反向位移裁剪；
    // 那对反向位移会把气泡整体推到水面上方再裁掉，视觉上就是「全在同一高度消失」。
    // 气泡与高光点压在液面层上面；玻璃高光仍在它之上，罐体才是一整块玻璃。
    '.wbs-session-usage-hero-bar-window{position:absolute;inset:0;z-index:4;overflow:visible;pointer-events:none;transform:none}',
    '.wbs-session-usage-hero-bar-window-inner{position:absolute;inset:0;transform:none}',
    // 底部热光的高度跟着液位走：液位低时热光不能涨到水面之上，否则会被看成「液体在这里」。
    '.wbs-session-usage-hero-bar-heat{position:absolute;left:50%;bottom:-8%;width:140%;height:calc(var(--wbs-usage-fill-level,0) * 68%);margin-left:-70%;border-radius:50%;background-image:radial-gradient(50% 50% at 50% 100%,color-mix(in srgb,var(--wbs-usage-spec) 30%,transparent),color-mix(in srgb,var(--wbs-usage-spec) 8%,transparent) 46%,transparent 74%);opacity:calc(var(--wbs-boil,0) * .55);animation:wbs-usage-heat 3.6s ease-in-out infinite;pointer-events:none}',
    '@keyframes wbs-usage-heat{0%,100%{transform:translate3d(0,0,0) scale(.94)}50%{transform:translate3d(0,-6%,0) scale(1.08)}}',
    '.wbs-session-usage-hero-bar-glint{position:absolute;border-radius:50%;background:var(--wbs-usage-glint);box-shadow:0 0 6px rgba(255,255,255,.85);opacity:.4;animation:wbs-usage-glint 2.6s ease-in-out infinite}',
    // 高光点在液体里才有意义：露出水面的那几颗按 --wbs-glint-on 关掉，否则就是浮在空气里的白点。
    '@keyframes wbs-usage-glint{0%,100%{opacity:calc(.22 * var(--wbs-glint-on,1));transform:scale(.7)}50%{opacity:calc(1 * var(--wbs-glint-on,1));transform:scale(1.15)}}',
    '.wbs-session-usage-hero-bar-bubbles{position:absolute;inset:0;display:block;pointer-events:none;--wbs-bubble-rise:calc(var(--wbs-usage-tank-h) * .92)}',
    // 气泡的读法是一圈亮边、左上一点高光、底部一道折射暗边：内部留空才像气泡，
    // 整颗填成浅色就糊成一个点。
    '.wbs-session-usage-hero-bar-bubble{position:absolute;border-radius:50%;opacity:0;filter:blur(var(--wbs-bubble-blur,0)) brightness(calc(1 + var(--wbs-boil,0) * .3));background-image:radial-gradient(circle at 34% 30%,rgba(255,255,255,.95) 0 13%,rgba(255,255,255,.28) 26%,transparent 42%),radial-gradient(circle at 50% 50%,transparent 56%,color-mix(in srgb,var(--wbs-usage-spec) 80%,transparent) 74%,transparent 90%);box-shadow:inset 0 -1.5px 1.5px -.5px rgba(4,10,24,.34);animation:wbs-usage-bubble-rise var(--wbs-bubble-dur,4.8s) linear var(--wbs-bubble-delay,0s) infinite}',
    '.wbs-session-usage-hero-bar-bubble>i{display:block;position:absolute;inset:0;border-radius:inherit;animation:wbs-usage-bubble-sway var(--wbs-bubble-sway-dur,3.4s) ease-in-out var(--wbs-bubble-sway-delay,0s) infinite alternate}',
    // 气泡：上浮到水面，鼓出水面再破——这正是「沸腾」的读感，停在水下淡出会像悬在半空。
    // 行程 --wbs-bubble-rise 是从起点到水面的距离，--wbs-bubble-poke 是鼓出水面的高度；
    // 破裂压到最后几个百分点，横胀竖扁后直接消失，不留挂在水面慢慢淡的圈。
    '@keyframes wbs-usage-bubble-rise{0%{transform:translate3d(0,0,0) scale(.5);opacity:0}6%{opacity:var(--wbs-bubble-opacity,.8)}70%{transform:translate3d(0,calc(var(--wbs-bubble-rise,60px) * -.72),0) scale(.88);opacity:var(--wbs-bubble-opacity,.8)}92%{transform:translate3d(0,calc(var(--wbs-bubble-rise,60px) * -.95),0) scale(1);opacity:var(--wbs-bubble-opacity,.8)}96%{transform:translate3d(0,calc(var(--wbs-bubble-rise,60px) * -1 + var(--wbs-bubble-poke,3px) * .4),0) scale(1.3,.74);opacity:calc(var(--wbs-bubble-opacity,.8) * .9)}99%{transform:translate3d(0,calc(var(--wbs-bubble-rise,60px) * -1 + var(--wbs-bubble-poke,3px)),0) scale(1.6,.1);opacity:0}100%{transform:translate3d(0,calc(var(--wbs-bubble-rise,60px) * -1 + var(--wbs-bubble-poke,3px)),0) scale(1.62,.08);opacity:0}}',
    '@keyframes wbs-usage-bubble-sway{from{transform:translate3d(calc(var(--wbs-bubble-sway,3px) * -1 * var(--wbs-sway-scale,1)),0,0)}to{transform:translate3d(calc(var(--wbs-bubble-sway,3px) * var(--wbs-sway-scale,1)),0,0)}}',
    '.wbs-session-usage-hero-bar.is-boiling .wbs-session-usage-hero-bar-fill,.wbs-session-usage-hero-bar.is-boiling .wbs-session-usage-hero-bar-window,.wbs-session-usage-hero-bar.is-boiling .wbs-session-usage-hero-bar-window-inner{transition:none}',
    // 空闲时只挂 is-calm 暂停气泡 / 热光 / 光束 / 涟漪这些沸腾装饰；
    // 液体波浪、内流、高光与液内暗涌继续流动，模型停下后液面不会僵住。
    '.wbs-session-usage-hero-bar.is-calm .wbs-session-usage-hero-bar-heat,.wbs-session-usage-hero-bar.is-calm .wbs-session-usage-hero-bar-bubble,.wbs-session-usage-hero-bar.is-calm .wbs-session-usage-hero-bar-bubble>i,.wbs-session-usage-hero-bar.is-calm .wbs-session-usage-hero-bar-beam i,.wbs-session-usage-hero-bar.is-calm .wbs-session-usage-hero-bar-ripple{animation-play-state:paused}',
    '.wbs-session-usage-hero-bar-ripple{position:absolute;left:50%;top:1px;width:22px;height:6px;margin:-3px 0 0 -11px;border-radius:50%;box-shadow:0 0 0 1px color-mix(in srgb,var(--wbs-usage-spec) 32%,transparent);opacity:0;pointer-events:none;--wbs-ripple-on:clamp(0,var(--wbs-boil,0) * 6,1);animation:wbs-usage-ripple 5.4s ease-out infinite}',
    '.wbs-session-usage-hero-bar-ripple2{left:38%;width:16px;height:5px;margin:-2.5px 0 0 -8px;--wbs-ripple-on:clamp(0,(var(--wbs-boil,0) - .3) * 4,1);animation-duration:3.6s;animation-delay:1.1s}',
    '@keyframes wbs-usage-ripple{0%{transform:scale(.3);opacity:0}18%{opacity:calc(.5 * var(--wbs-ripple-on,1))}100%{transform:scale(1.2);opacity:0}}',
    '.wbs-session-usage-hero-bar-beam{position:absolute;inset:0;top:11px;bottom:11px;z-index:6;border-radius:inherit;padding:1px;overflow:hidden;pointer-events:none;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;clip-path:inset(9px 0)}',
    '.wbs-session-usage-hero-bar-beam i{position:absolute;top:50%;left:50%;width:260%;aspect-ratio:1;margin:-130% 0 0 -130%;background-image:conic-gradient(from 0deg,transparent 0deg,transparent 248deg,var(--wbs-usage-accent) 318deg,var(--wbs-usage-spec) 350deg,transparent 360deg);opacity:.55;animation:wbs-usage-beam-spin 7.5s linear infinite}',
    '@keyframes wbs-usage-beam-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}',
    '.wbs-session-usage-hero-bar-mark{position:absolute;left:5px;width:5px;height:1px;z-index:7;border-radius:1px;background:color-mix(in srgb,var(--wbs-usage-spec) 62%,transparent);box-shadow:0 1px 0 color-mix(in srgb,var(--wbs-usage-shade) 16%,transparent);opacity:.7;pointer-events:none}',
    '.wbs-session-usage-hero-bar-mark.is-locked{opacity:.32}',
    '.wbs-session-usage-hero-bar-mark.is-current{width:9px;opacity:1}',
    '.wbs-session-usage-hero.is-full .wbs-session-usage-hero-bar-beam i{opacity:.92;animation-duration:3.2s}',
    '.wbs-session-usage-hero.is-full .wbs-session-usage-hero-bar-heat{opacity:1;animation-duration:2.4s}',
    '.wbs-session-usage-hero.is-full .wbs-session-usage-hero-bar-fill{filter:brightness(1.1) saturate(1.12)}',
    '.wbs-usage-metric{display:flex;flex-direction:column;gap:4px;min-width:0}',
    '.wbs-usage-metric[hidden]{display:none}',
    '.wbs-usage-metric-head{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--wbs-usage-text-secondary)}',
    '.wbs-usage-metric-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-usage-metric-value{flex:0 0 auto;color:var(--wbs-usage-text);font-variant-numeric:tabular-nums;font-weight:600}',
    '.wbs-usage-metric-detail{color:var(--wbs-usage-text-tertiary);font-size:12px;line-height:1.45;font-variant-numeric:tabular-nums}',
    '.wbs-usage-bar{height:var(--wbs-usage-progress-height);border-radius:999px;background:color-mix(in srgb,var(--wbs-usage-text) 10%,transparent);overflow:hidden}',
    '.wbs-usage-bar[hidden]{display:none}',
    '.wbs-usage-bar-fill{display:block;height:100%;width:0;border-radius:inherit;background:var(--wbs-usage-success);transition:width var(--wbs-usage-duration-progress) var(--wbs-usage-ease)}',
    '.wbs-usage-metric.is-warn .wbs-usage-bar-fill{background:var(--wbs-usage-warning)}.wbs-usage-metric.is-crit .wbs-usage-bar-fill{background:var(--wbs-usage-danger)}',
    '.wbs-usage-metric.is-ok .wbs-usage-metric-value{color:var(--wbs-usage-success)}.wbs-usage-metric.is-warn .wbs-usage-metric-value{color:var(--wbs-usage-warning)}.wbs-usage-metric.is-crit .wbs-usage-metric-value{color:var(--wbs-usage-danger)}',
    '.wbs-usage-metric.is-unreported .wbs-usage-metric-value{color:var(--wbs-usage-text-tertiary)}',
    '.wbs-usage-speed-dot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:var(--wbs-usage-success);animation:wbs-usage-speed-pulse 1.2s ease-in-out infinite}',
    '.wbs-usage-metric.is-ok .wbs-usage-speed-dot{background:var(--wbs-usage-success)}.wbs-usage-metric.is-warn .wbs-usage-speed-dot{background:var(--wbs-usage-warning)}.wbs-usage-metric.is-crit .wbs-usage-speed-dot{background:var(--wbs-usage-danger)}.wbs-usage-metric.is-idle .wbs-usage-speed-dot{background:var(--wbs-usage-text-tertiary);animation:none}',
    '@keyframes wbs-usage-speed-pulse{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1)}}',
    'html[data-wbs-usage-motion="off"] .wbs-usage-speed-dot',
    '.wbs-session-usage-section{display:flex;flex-direction:column;gap:7px;margin-top:8px;padding-top:8px;border-top:1px solid var(--wb-border-subtle,#eee)}',
    '.wbs-session-usage-section[hidden]{display:none}',
    '.wbs-session-usage-section-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}',
    '.wbs-session-usage-section-title{font-size:12px;font-weight:600;line-height:1.4;color:var(--wb-color-text-secondary,#5f6368)}',
    '.wbs-session-usage-section-body{font-size:12px;line-height:1.6;color:var(--wb-color-text-secondary,#5f6368);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
    '.wbs-session-usage-breakdown{display:flex;height:8px;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent)}',
    '.wbs-session-usage-breakdown-part{display:block;height:100%;min-width:2px}',
    // 占用网格窗口：挂在 body 上，贴着小窗外侧；自身不滚动，格子尺寸按视口收。
    '.wbs-session-usage-grid{--wbs-grid-cell:clamp(7px,calc((100vw - 68px) / 24),10px);position:fixed;left:0;top:0;z-index:2147483001;box-sizing:border-box;display:flex;flex-direction:column;gap:6px;max-width:calc(100vw - 16px);padding:8px 10px;border:1px solid var(--wbs-usage-border);border-radius:10px;background:var(--wbs-usage-surface);color:var(--wbs-usage-text);font:inherit;font-size:11px;line-height:1.45;box-shadow:var(--wbs-usage-shadow-panel);overflow:hidden;cursor:default;user-select:none;-webkit-user-select:none}',
    '.wbs-session-usage-grid[hidden]{display:none}',
    // 上下文明细窗口整窗禁选禁复制、指针恒为箭头：悬浮只做高亮，不出现文本光标或选区。
    '.wbs-session-usage-grid,.wbs-session-usage-grid *{cursor:default!important;user-select:none;-webkit-user-select:none}',
    '.wbs-session-usage-grid ::selection{background:transparent;color:inherit}',
    '.wbs-session-usage-grid-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}',
    '.wbs-session-usage-grid-title{color:var(--wbs-usage-text-secondary);font-size:11px;font-weight:600;letter-spacing:.02em}',
    '.wbs-session-usage-grid-pct{font-size:12px;font-weight:700;font-variant-numeric:tabular-nums}',
    '.wbs-session-usage-grid-body{display:block}',
    '.wbs-session-usage-grid-foot{display:grid;grid-template-columns:8px minmax(0,1fr) 44px 34px;align-items:center;column-gap:4px;min-height:17px;padding:5px 2px 0;border-top:1px solid var(--wbs-usage-border-subtle);color:var(--wbs-usage-text-secondary);font-size:11px;line-height:1.4}',
    '.wbs-session-usage-grid-foot[hidden]{display:none}',
    '.wbs-session-usage-grid-foot.is-free .wbs-session-usage-grid-chip{border:1px dashed var(--wbs-usage-border-subtle)}',
    '.wbs-session-usage-grid-cell{display:block;box-sizing:border-box;width:var(--wbs-grid-cell);height:var(--wbs-grid-cell);border:1px solid transparent;border-radius:0;background:transparent;transition:none}',
    '.wbs-session-usage-grid-cell.is-free{border-color:var(--wbs-usage-border-subtle);background:color-mix(in srgb,var(--wbs-usage-text,#1f1f1f) 7%,transparent)}',
    '.wbs-session-usage-grid-cell.is-full,.wbs-session-usage-grid-cell.is-part{border-color:transparent}',
    '.wbs-session-usage-grid-cell.is-part{opacity:.72}',
    '.wbs-session-usage-grid-cell.is-dim{opacity:.16}',
    // 选中不发光：只让对应格子保持实色并压暗其余，避免 672 格光晕带来的重绘与光污染。
    '.wbs-session-usage-grid-cell.is-hot{position:relative;z-index:1;opacity:1;box-shadow:none}',
    '.wbs-session-usage-grid-cell.is-free.is-hot{background:color-mix(in srgb,var(--wbs-usage-text,#1f1f1f) 30%,transparent);border-color:var(--wbs-usage-text-secondary,var(--wbs-usage-text,#1f1f1f));box-shadow:none}',
    '.wbs-session-usage-grid-cells{display:grid;flex:0 0 auto;grid-template-columns:repeat(24,var(--wbs-grid-cell));gap:2px;contain:layout paint}',
    // 网格窗口里的数字同样走滚字：窗口挂在 body 上，不在小窗的选择器里，规则要单独给一份。
    '.wbs-session-usage-grid .wbs-stat-roll{position:relative;display:inline-block;clip-path:inset(0)}',
    '.wbs-session-usage-grid .wbs-stat-cell{position:relative;display:inline-block}',
    '.wbs-session-usage-grid .wbs-stat-roll-to{display:block}',
    '.wbs-session-usage-grid .wbs-stat-roll-from{position:absolute;inset:0;display:block;overflow:hidden;white-space:nowrap;pointer-events:none;opacity:0}',
    '.wbs-session-usage-grid .wbs-stat-cell.is-up>.wbs-stat-roll-to{animation:wbs-ctx-stat-roll-in .26s cubic-bezier(.22,.8,.26,1)}',
    '.wbs-session-usage-grid .wbs-stat-cell.is-up>.wbs-stat-roll-from{animation:wbs-ctx-stat-roll-out .18s cubic-bezier(.4,0,.7,1) forwards}',
    '@media (prefers-reduced-motion:reduce){.wbs-session-usage-grid :is(.wbs-stat-roll-to,.wbs-stat-roll-from){animation:none}}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) .wbs-session-usage-grid :is(.wbs-stat-roll-to,.wbs-stat-roll-from){animation:none}',
    '.wbs-session-usage-seg{display:flex;gap:2px;flex:0 0 auto;padding:2px;border-radius:8px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 7%,transparent)}',
    '.wbs-session-usage-seg-opt{padding:3px 9px;border:0;border-radius:6px;background:transparent;color:var(--wb-color-text-secondary,#5f6368);font:inherit;font-size:12px;line-height:1.4;cursor:pointer}',
    '.wbs-session-usage-seg-opt.active{background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.10)}',
    '.wbs-session-usage-ctx{margin-top:2px}',
    '.wbs-session-usage-ctx[hidden]{display:none}',
    // 胶囊滑条：结构照搬 agy-capsule（MIT，Copyright (c) 2026 Lumidarin）——
    // 28px 轨道 / 满高渐变填充 / 能量层 + 扫光 / 22 颗星尘 / 档位刻度 / 28px 白色手柄。
    '.wbs-session-usage-slider{/* 配色由 applyUsageSliderStyle 写在浮层根节点，这里只保留几何。 */--wbs-slider-energy:0;display:flex;flex-direction:column;gap:6px;min-width:0}',
    '.wbs-session-usage-slider-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}',
    '.wbs-session-usage-slider-title{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;letter-spacing:.1px;color:var(--wbs-usage-text-secondary)}',
    '.wbs-session-usage-slider-title::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--wbs-slider-color,#8b5cf6);box-shadow:0 0 0 3px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 14%,transparent)}',
    // 视觉读数走两行竖带推入；纯文本视觉隐藏但仍给屏幕阅读器。
    '.wbs-session-usage-slider-value{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}',
    '.wbs-session-usage-slider-value-roll{flex:0 0 auto;display:block;height:1.4em;overflow:hidden;font-size:12px;font-weight:650;line-height:1.4;font-variant-numeric:tabular-nums;color:var(--wbs-slider-ink,var(--wbs-slider-color,#8b5cf6))}',
    '.wbs-session-usage-slider-value-strip{display:block}',
    '.wbs-session-usage-slider-value-strip i{display:block;height:1.4em;font-style:normal}',
    '.wbs-session-usage-slider-value-strip.is-roll{animation:wbs-usage-value-roll 340ms cubic-bezier(.2,1.35,.35,1)}',
    '@keyframes wbs-usage-value-roll{from{transform:translateY(0)}to{transform:translateY(-50%)}}',
    '.wbs-session-usage-slider.is-charged .wbs-session-usage-slider-value-roll{text-shadow:0 0 10px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 45%,transparent)}',
    '.wbs-session-usage-slider.is-max .wbs-session-usage-slider-value-roll{text-shadow:0 0 10px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 55%,transparent)}',
    '.wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-value-roll{color:#c23434}',
    'html.cb-dark .wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-value-roll,html[data-theme="dark"] .wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-value-roll{color:#f08a8a}',
    '.wbs-session-usage-slider-title,.wbs-session-usage-slider-value-roll{font-size:11px;line-height:1.3}',
    '.wbs-session-usage-popover[data-usage-slider-style="codex"] .wbs-session-usage-slider-value-roll{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:-.06em}',
    '.wbs-session-usage-slider-track{position:relative;display:flex;align-items:center;height:var(--wbs-slider-size,26px);min-width:0;border-radius:999px;background:rgba(128,128,145,.18);box-shadow:inset 0 1px 2px rgba(0,0,0,.24),inset 0 0 0 1px rgba(255,255,255,.06);cursor:pointer;touch-action:none;transition:box-shadow .2s ease,border-radius .18s ease,opacity .15s ease}',
    '.wbs-session-usage-slider.is-charged .wbs-session-usage-slider-track{box-shadow:0 0 calc(var(--wbs-slider-energy,0) * 14px) color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 42%,transparent),inset 0 1px 2px rgba(0,0,0,.24)}',
    '.wbs-session-usage-slider-fill{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:999px;background:var(--wbs-slider-fill,linear-gradient(90deg,#4c1d95 0%,#7c3aed 38%,#a855f7 72%,#c084fc 100%));pointer-events:none;transition:width .18s cubic-bezier(.22,1,.36,1)}',
    '.wbs-session-usage-slider-energy{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:999px;overflow:hidden;pointer-events:none;opacity:var(--wbs-slider-energy,0);transition:opacity .2s ease,width .18s cubic-bezier(.22,1,.36,1);background:var(--wbs-slider-energy-bg,var(--wbs-slider-fill,linear-gradient(90deg,#3b1178 0%,#6d28d9 30%,#9333ea 62%,#c084fc 100%)))}',
    '.wbs-session-usage-slider-sweep{position:absolute;inset:0;background:linear-gradient(100deg,transparent 18%,rgba(255,255,255,.30) 50%,transparent 82%);transform:translateX(100%);animation:wbs-slider-sweep 1.92s linear infinite;pointer-events:none}',
    '@keyframes wbs-slider-sweep{0%{transform:translateX(100%)}100%{transform:translateX(-100%)}}',
    '.wbs-session-usage-slider-stars{position:absolute;left:0;top:0;bottom:0;width:0;border-radius:999px;opacity:0;transition:opacity .2s ease,width .18s cubic-bezier(.22,1,.36,1);pointer-events:none;overflow:hidden}',
    // 星尘：22 条独立 3px 横带，圆点贴行尾；每条各自错位扫过，关键帧纯位移不闪。
    // 与原型 daddy-window-themes/deepseek.html L337-339 完全对齐。
    '.wbs-session-usage-slider-star{position:absolute;left:0;right:0;height:3px;margin-top:-1.5px;pointer-events:none;animation:wbs-slider-star-sweep linear infinite}',
    '.wbs-session-usage-slider-star-dot{position:absolute;left:100%;top:0;width:2.5px;height:2.5px;margin:-1.25px 0 0 -1.25px;border-radius:50%;background:var(--wbs-slider-star,#f5f3ff);box-shadow:0 0 5px color-mix(in srgb,var(--wbs-slider-star,#d8b4fe) 96%,transparent),0 0 12px color-mix(in srgb,var(--wbs-usage-accent) 70%,transparent);opacity:var(--wbs-star-a,1);transform:scale(var(--wbs-star-a,1))}',
    '@keyframes wbs-slider-star-sweep{from{transform:translate3d(0,0,0)}to{transform:translate3d(-100%,0,0)}}',
    '.wbs-session-usage-slider-ticks{position:absolute;inset:0;pointer-events:none}',
    '.wbs-session-usage-slider-tick{position:absolute;top:50%;width:3px;height:3px;margin:-1.5px 0 0 -1.5px;border-radius:50%;background:color-mix(in srgb,var(--wbs-usage-text) 26%,transparent);transition:background-color .12s ease}',
    '.wbs-session-usage-slider-knob{position:absolute;top:50%;left:calc(12px + (100% - 24px) * 0);width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:50%;background:#fff;box-shadow:0 1px 5px rgba(0,0,0,.34),0 0 0 .5px rgba(0,0,0,.06);pointer-events:none;transition:left .18s cubic-bezier(.22,1,.36,1),box-shadow .16s ease,transform .16s ease}',
    '.wbs-session-usage-slider-track.is-dragging .wbs-session-usage-slider-knob{box-shadow:0 1px 6px rgba(0,0,0,.38),0 0 0 5px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 22%,transparent)}',
    // 拖动时逐帧写 width/left 不再启动 180ms 过渡，避免每帧重排；松手后恢复过渡。
    '.wbs-session-usage-slider-track.is-dragging .wbs-session-usage-slider-fill,.wbs-session-usage-slider-track.is-dragging .wbs-session-usage-slider-knob,.wbs-session-usage-slider-track.is-dragging .wbs-session-usage-slider-energy,.wbs-session-usage-slider-track.is-dragging .wbs-session-usage-slider-stars{transition:none}',
    '.wbs-session-usage-slider.is-disabled{opacity:var(--wbs-usage-disabled-opacity,.55)}',
    // 最低档＝没有填充：连零宽时可能溢出的阴影一起关掉，轨道只剩底色。
    'html .wbs-session-usage-slider.is-empty .wbs-session-usage-slider-fill,html .wbs-session-usage-slider.is-empty .wbs-session-usage-slider-energy{background:none;box-shadow:none}',
    'html .wbs-session-usage-slider.is-empty .wbs-session-usage-slider-track{box-shadow:inset 0 1px 2px rgba(0,0,0,.24),inset 0 0 0 1px rgba(255,255,255,.06)}',
    '.wbs-session-usage-slider.is-disabled .wbs-session-usage-slider-fill{background:color-mix(in srgb,var(--wbs-usage-text) 20%,transparent)}',
    '.wbs-session-usage-slider.is-disabled .wbs-session-usage-slider-knob{background:color-mix(in srgb,#fff 72%,var(--wbs-usage-surface));box-shadow:0 1px 3px rgba(0,0,0,.18)}',
    '.wbs-session-usage-slider-input{position:absolute;inset:0;display:block;width:100%;height:100%;margin:0;padding:0;border:0;opacity:0;outline:0;background:transparent;cursor:pointer;-webkit-appearance:none;appearance:none}',
    // 设置模式下只允许点开样式面板，不允许改档位：事件穿透给外层，键盘也禁用。
    '.is-configuring .wbs-session-usage-slider-input{pointer-events:none}',
    '.is-configuring .wbs-session-usage-slider{cursor:pointer}',
    '.wbs-session-usage-slider-input::-webkit-slider-runnable-track{height:24px;background:transparent}',
    '.wbs-session-usage-slider-input::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;box-sizing:border-box;width:24px;height:24px;margin-top:0;border:0;border-radius:50%;background:transparent;box-shadow:none}',
    '.wbs-session-usage-slider-input::-moz-range-track{height:24px;background:transparent}',
    '.wbs-session-usage-slider-input::-moz-range-thumb{box-sizing:border-box;width:24px;height:24px;border:0;border-radius:50%;background:transparent;box-shadow:none}',
    '.wbs-session-usage-slider-input:focus,.wbs-session-usage-slider-input:focus-visible{outline:none!important;box-shadow:none!important}',
    // 原生输入框透明，键盘焦点改画在手柄上，视觉焦点不会丢。
    '.wbs-session-usage-slider-track:focus-within .wbs-session-usage-slider-knob{box-shadow:0 0 0 4px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 42%,transparent),0 1px 5px rgba(0,0,0,.34)}',
    '.wbs-session-usage-slider-input:disabled{cursor:default}',
    // 刻度圆点：滑过的档位隐藏，只留还没到达的圆点。
    '.wbs-session-usage-slider-tick.is-done{display:none}',

    // 整套样式不只作用于两条滑条：强调色随样式铺到齿轮、图钉、提示条、抓手与选中态。
    // 主题不只换强调色：顶部主题光、瓦片、表头、抓手与提示条都跟着走。
    // 整窗主题光：右上主光 + 左下反光，切换胶囊样式时整个小窗随之换气色。
    '.wbs-session-usage-popover{background-image:radial-gradient(120% 62% at 100% 0%,var(--wbs-usage-theme-glow,transparent),transparent 62%),radial-gradient(88% 46% at 0% 100%,var(--wbs-usage-theme-glow-soft,transparent),transparent 72%)}',
    // 整窗主题：底色、描边、顶部渐变梁与标题圆点都跟随胶囊样式，切换时一眼能看出变化。
    '.wbs-session-usage-popover{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 22%,var(--wbs-usage-border));background-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 5%,var(--wbs-usage-surface,#fff))}',
    // 浅色底上直接用强调色当文字色对比度不足（暖陶橙在白底约 3.4:1）。
    // 文字类强调色统一压暗一档；深色主题在紧跟的规则里还原成原色。
    '.wbs-session-usage-popover{--wbs-usage-accent-ink:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 74%,#000);--wbs-slider-ink:color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 74%,#000);--wbs-usage-disabled-opacity:.8}',
    'html.cb-dark .wbs-session-usage-popover,html[data-theme="dark"] .wbs-session-usage-popover,body[data-vscode-theme-name*="dark" i] .wbs-session-usage-popover{--wbs-usage-accent-ink:var(--wbs-usage-accent,#f2f3f5);--wbs-slider-ink:var(--wbs-slider-color,#8b5cf6);--wbs-usage-disabled-opacity:.55}',
    '.wbs-session-usage-popover::before{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:var(--wbs-usage-theme-rail,linear-gradient(90deg,#4c1d95,#7c3aed 48%,#c084fc));opacity:.72;pointer-events:none}',
    '.wbs-session-usage-detail-title{display:inline-flex;align-items:center;gap:6px}',
    '.wbs-session-usage-detail-title::before{content:"";flex:0 0 6px;width:6px;height:6px;border-radius:50%;background:var(--wbs-usage-accent,#8b5cf6);box-shadow:0 0 0 3px color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 16%,transparent)}',
    '.wbs-session-usage-popover .wbs-session-usage-hero{background:linear-gradient(150deg,var(--wbs-usage-theme-tint,transparent),var(--wbs-usage-surface-raised) 58%);border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 16%,var(--wbs-usage-border-subtle))}',
    '.wbs-usage-tile{background:linear-gradient(180deg,color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 5%,var(--wbs-usage-surface,#fff)),var(--wbs-usage-surface,#fff))}',
    '.wbs-usage-tile:hover{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 35%,transparent)}',
    '.wbs-session-usage-detail-head{background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 6%,transparent)}',
    '.wbs-usage-config-bar{box-shadow:0 4px 14px color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 12%,transparent)}',
    '.wbs-session-usage-config[aria-pressed="true"]{background:var(--wbs-usage-accent-soft,rgba(139,92,246,.16));color:var(--wbs-usage-accent,#8b5cf6)}',
    '.wbs-session-usage-pin[aria-pressed="true"]{color:var(--wbs-usage-accent,#8b5cf6);background:var(--wbs-usage-accent-soft,rgba(139,92,246,.14))}',
    '.wbs-usage-config-bar{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 40%,transparent);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 7%,transparent)}',
    '.is-configuring [data-usage-module]{outline-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 28%,transparent)}',
    '.is-configuring [data-usage-module].is-dragging{outline-color:var(--wbs-usage-accent,#8b5cf6)}',
    '.wbs-usage-tile.is-drop-target{outline-color:var(--wbs-usage-accent,#8b5cf6);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 10%,transparent)}',
    '[data-usage-module].is-drop-target{outline-color:var(--wbs-usage-accent,#8b5cf6)}',
    '.wbs-usage-drag-ghost{border-color:var(--wbs-usage-accent,#8b5cf6)}',
    '.wbs-usage-slider-config-list button.is-active{border-color:var(--wbs-usage-accent,#8b5cf6);color:var(--wbs-usage-accent,#8b5cf6);background:var(--wbs-usage-accent-soft,rgba(139,92,246,.1))}',
    '.wbs-usage-slider-config-list button:hover{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 45%,transparent)}',
    // 选中样式后，强调数字与小标题也跟随主色；浅色下用压暗后的墨色保证可读。
    '.wbs-session-usage-hero-pct{color:var(--wbs-usage-accent-ink,var(--wbs-usage-accent,#8b5cf6))}',
    '.wbs-session-usage-slider-value{color:var(--wbs-slider-ink,var(--wbs-slider-color,#8b5cf6))}',
    '.wbs-session-usage-cache-fill{background:var(--wbs-usage-accent,#8b5cf6)}',
    '.wbs-session-usage-slider-head{justify-content:space-between}',
    // 标题栏图钉与浮层左边缘的调宽手柄。
    '.wbs-session-usage-title-actions{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto}',
    '.wbs-session-usage-pin{display:inline-flex;align-items:center;justify-content:center;flex:0 0 28px;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--wbs-usage-text-tertiary);font:inherit;line-height:1;cursor:pointer;transition:background var(--wbs-usage-duration-fast) var(--wbs-usage-ease),color var(--wbs-usage-duration-fast) var(--wbs-usage-ease)}',
    '.wbs-session-usage-pin:hover,.wbs-session-usage-pin:focus-visible{background:var(--wb-bg-hover,#f2f2f7);color:var(--wb-color-text-primary,#1d1d1f)}',
    '.wbs-session-usage-pin[aria-pressed="true"]{color:var(--wbs-primary,#8b5cf6);background:color-mix(in srgb,var(--wbs-primary,#8b5cf6) 14%,transparent)}',
    '.wbs-session-usage-pin svg{display:block;width:14px;height:14px}',
    // 调宽手柄平时完全隐形：以前左边缘常驻一条深色竖条，深色主题下就是小窗中间
    // 粘了块黑胶布。现在只有指针进入左边缘（准备调宽）时才亮起。
    '.wbs-session-usage-resize{position:absolute;left:0;top:20px;bottom:16px;width:10px;z-index:2;display:none;cursor:ew-resize;touch-action:none}',
    '.wbs-session-usage-popover:not([hidden]) .wbs-session-usage-resize{display:block}',
    '.wbs-session-usage-resize::after{content:"";position:absolute;left:4px;top:50%;width:2px;height:30px;margin-top:-15px;border-radius:2px;background:var(--wbs-usage-accent,#8b5cf6);opacity:0;transition:opacity .15s ease}',
    '.wbs-session-usage-resize:hover::after{opacity:.8}',
    'html.cb-dark .wbs-session-usage-pin,html[data-theme="dark"] .wbs-session-usage-pin,body[data-vscode-theme-name*="dark" i] .wbs-session-usage-pin{color:var(--wb-icon-secondary,rgba(255,255,255,.7))}',
    // 视觉层只保留结构 refinements，颜色、圆角、阴影与动效全部引用统一令牌。
    '.wbs-session-usage-detail-title-row{padding-bottom:10px}',
    '.wbs-session-usage-hero{margin-top:10px}',
    '.wbs-session-usage-hero-head{align-items:baseline}',
    '.wbs-session-usage-hero-pct{font-weight:700;letter-spacing:-.8px}',
    '.wbs-session-usage-hero-bar-seg{display:none}',
    '.wbs-session-usage-controls{display:flex;flex-direction:column;gap:14px;margin-top:12px;padding:12px;border:1px solid color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 14%,var(--wbs-usage-border-subtle));border-radius:12px;background:var(--wbs-usage-theme-tint-soft,transparent)}',
    '.wbs-session-usage-controls[hidden]{display:none}',
    '.wbs-session-usage-controls .wbs-session-usage-ctx{margin-top:0}',
    '.wbs-session-usage-controls .wbs-session-usage-think{margin:0;padding:0;border:0}',
    '.wbs-session-usage-slider{gap:6px}',
    '.wbs-session-usage-slider-title{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;letter-spacing:.1px}',
    '.wbs-session-usage-slider-title::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--wbs-slider-color,#8b5cf6);box-shadow:0 0 0 3px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 14%,transparent)}',
    '.wbs-session-usage-slider-value{font-size:12px;font-weight:650}',
    '.wbs-session-usage-seg-opt:focus-visible{outline:2px solid color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 68%,transparent);outline-offset:2px;border-radius:5px}',
    '.wbs-session-usage-detail-head{margin-top:10px;padding:8px 10px;border:1px solid var(--wbs-usage-border-subtle);border-radius:10px 10px 0 0;background:var(--wbs-usage-surface-raised);font-size:12px;font-weight:600}',
    '.wbs-session-usage-detail-body{padding:0 10px;border:1px solid var(--wbs-usage-border-subtle);border-top:0;border-radius:0 0 10px 10px}',
    // 明细表让位时的一行汇总，和表格同宽同字号，收起后不留断口。
    '.wbs-session-usage-models-line{display:flex;justify-content:space-between;align-items:center;margin-top:8px;padding-top:8px;border-top:1px solid var(--wbs-usage-border-subtle);font-size:12px;color:var(--wbs-usage-text-secondary)}',
    '.wbs-session-usage-models-line[hidden]{display:none}',
    '.wbs-session-usage-detail-row{min-height:32px;font-size:12px}',
    '.wbs-session-usage-popover .wbs-session-usage-copy{cursor:pointer}',
    '.wbs-session-usage-think{display:flex;flex-direction:column;gap:8px;margin-top:11px;padding-top:11px;border-top:1px solid var(--wbs-usage-border-subtle)}',
    '.wbs-session-usage-think[hidden]{display:none}',
    // 思考强度单档锁定时仍与上下文窗口滑条一样亮：只禁用交互，不靠透明度变暗。
    '.wbs-session-usage-think .wbs-session-usage-effort{--wbs-slider-color:#a855f7;--wbs-slider-color-2:#6366f1;--wbs-usage-disabled-opacity:1;margin-top:0}',
    'html.cb-dark .wbs-usage-metric-value,html[data-theme="dark"] .wbs-usage-metric-value,body[data-vscode-theme-name*="dark" i] .wbs-usage-metric-value{color:var(--wbs-usage-text)}',
    '@media (prefers-reduced-motion: reduce){.wbs-session-usage-popover,.wbs-session-usage-popover.is-closing{animation:none}.wbs-session-usage-slider-fill,.wbs-session-usage-slider-energy,.wbs-session-usage-slider-stars,.wbs-session-usage-slider-knob,.wbs-session-usage-hero-bar-fill,.wbs-usage-bar-fill{transition:none}.wbs-session-usage-slider-star,.wbs-session-usage-slider-sweep{animation:none}}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) :is(.wbs-session-usage-popover,.wbs-session-usage-copy,.wbs-session-usage-slider-fill,.wbs-session-usage-slider-energy,.wbs-session-usage-slider-sweep,.wbs-session-usage-slider-stars,.wbs-session-usage-slider-star,.wbs-session-usage-slider-star-dot,.wbs-session-usage-slider-sparks,.wbs-session-usage-slider-spark,.wbs-session-usage-slider-knob,.wbs-session-usage-hero-bar-fill,.wbs-usage-bar-fill){animation:none;transition:none}',
    // 液体内流是伪元素动画，单独停：低负载 / 关闭动效 / 系统减弱动效时液罐落静态帧，不靠常流循环兜底。
    '@media (prefers-reduced-motion: reduce){.wbs-session-usage-hero-bar-fill::before,.wbs-session-usage-hero-bar-fill::after{animation:none}}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) .wbs-session-usage-hero-bar-fill::before,:is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) .wbs-session-usage-hero-bar-fill::after{animation:none}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) ',
    '.wbs-daily-rings,.wbs-status-popover{--wbs-ring-growth:var(--wb-button-primary-bg);--wbs-ring-rewards:var(--wb-button-primary-bg);--wbs-ring-cat:var(--wb-button-primary-bg);--wbs-tip-credit:var(--wb-button-primary-bg);--wbs-liquid-fill:var(--wb-button-primary-bg);--wbs-liquid-bg:color-mix(in srgb,var(--wb-button-primary-bg) 12%,var(--wb-bg-secondary,#f6f7f8));--wbs-liquid-ink:color-mix(in srgb,var(--wb-button-primary-bg) 72%,var(--wb-color-text-primary,#1f1f1f))}',
    '.wbs-fork-button{display:flex;flex:0 0 24px;align-items:center;justify-content:center;width:24px;height:24px;box-sizing:border-box;padding:0;border:0;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,rgba(0,0,0,.7));cursor:pointer;transition:color .15s ease,background-color .15s ease}',
    '.wbs-fork-button:hover{background:var(--wb-bg-hover,rgba(0,0,0,.06));color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-fork-button:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:2px}',
    '.wbs-fork-button:disabled{opacity:.45;cursor:default}',
    'html.cb-dark .wbs-fork-button,html[data-theme="dark"] .wbs-fork-button,body[data-vscode-theme-name*="dark" i] .wbs-fork-button{color:var(--wb-icon-secondary,rgba(255,255,255,.7))}',
    'html.cb-dark .wbs-fork-button:hover,html[data-theme="dark"] .wbs-fork-button:hover,body[data-vscode-theme-name*="dark" i] .wbs-fork-button:hover{color:var(--wb-color-text-primary,#f2f3f5);background:var(--wb-bg-hover,rgba(255,255,255,.1))}',
    /* 会话消息索引：跟随官方消息视口定位，tooltip 使用主题感知的毛玻璃表面 */
    'html[data-wbs-message-nav] aside.conversation-history-navigation{display:none!important}',
    // CodeDaddy Agents 页官方索引侧边是 CSS Modules 的 _column_* > nav._rail_*，同样由开关接管隐藏。
    'html[data-wbs-message-nav] [class*="_column_"]:has(> nav[class*="_rail_"]){display:none!important}',
    // 默认收起态就是展开面板左侧的刻度列：表面、行高与刻度位置完全一致，悬浮时只向右展开文字。
    '.wbs-message-nav-root{position:fixed;width:44px;z-index:1000;pointer-events:none;user-select:none;-webkit-user-select:none;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-message-nav-rail{display:flex;width:44px;height:100%;box-sizing:border-box;flex-direction:column;align-items:center;justify-content:flex-start;gap:0;overflow:hidden;padding:14px 0;border:1px solid transparent;border-radius:12px;background:transparent;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none;pointer-events:auto;touch-action:none;cursor:pointer;scrollbar-width:none;transition:none}',
    '.wbs-message-nav-rail::-webkit-scrollbar{display:none}',
    '.wbs-message-nav-marker{display:flex;width:42px;height:var(--wbs-message-nav-marker-height,32px);min-height:var(--wbs-message-nav-marker-height,32px);box-sizing:border-box;flex:0 0 var(--wbs-message-nav-marker-height,32px);align-items:center;justify-content:flex-start;padding:0 0 0 6px;border:0;background:transparent;color:var(--wb-color-text-secondary,#5f626a);cursor:pointer;outline:none;transition:none}',
    '.wbs-message-nav-marker:focus-visible{box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 55%,transparent)}',
    // 刻度长短对齐 DeepSeek 官网：普通刻度短（7px），选中刻度略长（12px），不喧宾夺主。
    '.wbs-message-nav-dot{display:block;width:7px;height:2px;border-radius:999px;background:currentColor;opacity:.34;transition:none}',
    '.wbs-message-nav-marker:hover .wbs-message-nav-dot{opacity:.62}',
    '.wbs-message-nav-marker.is-active .wbs-message-nav-dot{width:12px;height:2px;opacity:1;background:var(--wbs-theme-accent,#4d6bfe)}',
    '.wbs-message-nav-tooltip{position:fixed;max-height:80vh;box-sizing:border-box;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:transparent transparent;padding:10px 11px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.14));border-radius:12px;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 84%,transparent);color:var(--wb-color-text-primary,#1f1f1f);box-shadow:0 12px 34px rgba(20,24,32,.18),inset 0 1px 0 rgba(255,255,255,.38);backdrop-filter:blur(16px) saturate(1.24);-webkit-backdrop-filter:blur(16px) saturate(1.24);pointer-events:auto;opacity:1}',
    // 悬浮直接出现、移开立即消失：不加宽度滑动或文字淡入动画。
    '.wbs-message-nav-tooltip.is-visible{opacity:1}.wbs-message-nav-tooltip[hidden]{display:none}',
    '.wbs-message-nav-tooltip::-webkit-scrollbar{width:6px}.wbs-message-nav-tooltip::-webkit-scrollbar-track,.wbs-message-nav-tooltip::-webkit-scrollbar-thumb{background:transparent}.wbs-message-nav-tooltip::-webkit-scrollbar-thumb{border-radius:6px}.wbs-message-nav-tooltip.is-scrolling{scrollbar-color:var(--wb-icon-secondary,#72757d) transparent}.wbs-message-nav-tooltip.is-scrolling::-webkit-scrollbar-thumb{background:var(--wb-icon-secondary,#72757d)}',
    // 列表内边距与收起态刻度列完全一致，悬浮展开时刻度不会位移。
    '.wbs-message-nav-list{padding:8px 0}.wbs-message-nav-detail{user-select:text;-webkit-user-select:text}',
    // 索引顶部常驻「加载更早消息」：宿主只按游标分页加载历史，展开或触顶时按需补拉。
    '.wbs-message-nav-history{position:sticky;top:0;z-index:2;display:flex;flex:0 0 auto;align-items:center;justify-content:center;box-sizing:border-box;width:100%;height:28px;margin-bottom:4px;padding:0 8px;border:0;border-bottom:1px solid var(--wb-border-subtle,rgba(20,24,32,.14));background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-secondary,#5f626a);font:inherit;font-size:11px;line-height:28px;cursor:pointer}',
    '.wbs-message-nav-history[hidden]{display:none}',
    '.wbs-message-nav-history:hover,.wbs-message-nav-history:focus-visible{color:var(--wb-color-text-primary,#1f1f1f);background:var(--wb-bg-hover,rgba(0,0,0,.06))}',
    '.wbs-message-nav-history:disabled{cursor:default;opacity:.7}',
    'html.cb-dark .wbs-message-nav-history,html[data-theme="dark"] .wbs-message-nav-history,body[data-vscode-theme-name*="dark" i] .wbs-message-nav-history{background:var(--wb-bg-popover,#202126);border-color:var(--wb-border-subtle,rgba(255,255,255,.14));color:var(--wb-color-text-secondary,#a1a5ad)}',
    // 悬浮展开时面板原地替换缩略条：隐藏左侧刻度胶囊，只保留展开窗口。
    '.wbs-message-nav-root.is-expanded .wbs-message-nav-rail{opacity:0;visibility:hidden;pointer-events:none}',
    '.wbs-message-nav-row{display:flex;width:100%;height:32px;box-sizing:border-box;align-items:center;justify-content:flex-start;gap:9px;padding:0 12px 0 6px;border:0;border-radius:0;background:transparent;color:var(--wb-color-text-secondary,#5f626a);font:inherit;font-size:12px;line-height:30px;text-align:right;cursor:pointer}',
    '.wbs-message-nav-row-text{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;text-align:right}',
    '.wbs-message-nav-row-indicator{position:relative;flex:0 0 20px;width:20px;height:3px}',
    '.wbs-message-nav-row-indicator::before{content:"";position:absolute;left:0;top:50%;width:7px;height:2px;border-radius:999px;background:currentColor;opacity:.34;transform:translateY(-50%);transition:width .16s ease,opacity .16s ease}',
    '.wbs-message-nav-row:hover,.wbs-message-nav-row.is-preview,.wbs-message-nav-row:focus-visible{background:var(--wb-bg-hover,rgba(0,0,0,.06));color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-message-nav-root.is-pointer-idle .wbs-message-nav-row:not([aria-current="true"]):hover{background:transparent;color:var(--wb-color-text-secondary,#5f626a)}',
    '.wbs-message-nav-row[aria-current="true"]{background:var(--wb-bg-hover,rgba(0,0,0,.06));color:var(--wbs-theme-accent,#4d6bfe)}',
    '.wbs-message-nav-row[aria-current="true"] .wbs-message-nav-row-indicator::before{width:12px;height:2px;opacity:1}',
    '.wbs-message-nav-row:focus-visible{outline:2px solid color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 55%,transparent);outline-offset:-2px}',
    // 跳转落点闪一下：能确认跳到的是哪一条用户消息，动画只描边不改布局。
    '@keyframes wbs-message-nav-target-flash{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 55%,transparent)}100%{box-shadow:0 0 0 10px transparent}}',
    '.wbs-message-nav-flash{animation:wbs-message-nav-target-flash 1.1s ease-out 1;border-radius:10px}',
    '.wbs-message-nav-role{display:table;margin-bottom:4px;padding:1px 5px;border:1px solid var(--wb-border-subtle);border-radius:4px;background:var(--wb-bg-secondary);color:var(--wb-color-text-secondary);font-size:10px;font-weight:600;line-height:1.4;white-space:nowrap}',
    '.wbs-message-nav-answer{margin-top:8px;padding-top:8px;border-top:1px solid var(--wb-border-subtle,rgba(20,24,32,.12))}',
    '.wbs-message-nav-prompt{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;word-break:break-word;letter-spacing:0}',
    '.wbs-message-nav-prompt{-webkit-line-clamp:4;font-size:12px;font-weight:600;line-height:1.55;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-message-nav-response{display:block;min-width:0;overflow-wrap:anywhere;font-size:11px;font-weight:400;line-height:1.55;color:var(--wb-color-text-secondary,#5f626a)}',
    '.wbs-message-nav-response>:first-child{margin-top:0}.wbs-message-nav-response>:last-child{margin-bottom:0}.wbs-message-nav-response p{margin:0 0 8px}.wbs-message-nav-response :is(h1,h2,h3,h4,h5,h6){margin:12px 0 6px;font-size:12px;line-height:1.45;font-weight:650;color:var(--wb-color-text-primary)}.wbs-message-nav-response h1{font-size:13px}.wbs-message-nav-response h2{font-size:12px}.wbs-message-nav-response :is(ul,ol){margin:6px 0;padding-left:20px}.wbs-message-nav-response li{margin:3px 0}.wbs-message-nav-response li>p{margin:0}.wbs-message-nav-response blockquote{margin:8px 0;padding:2px 8px;border-left:3px solid var(--wb-border-default);color:var(--wb-color-text-secondary)}.wbs-message-nav-response code{padding:1px 3px;border-radius:3px;background:var(--wb-bg-tertiary);font:10px/1.55 var(--wb-font-code-family,monospace)}.wbs-message-nav-response pre{max-width:100%;box-sizing:border-box;margin:8px 0;padding:8px;overflow-x:auto;border:1px solid var(--wb-border-subtle);border-radius:6px;background:var(--wb-bg-tertiary);white-space:pre;overscroll-behavior:contain}.wbs-message-nav-response pre code{padding:0;background:transparent}.wbs-message-nav-response table{display:block;max-width:100%;overflow-x:auto;border-collapse:collapse;margin:8px 0;overscroll-behavior:contain}.wbs-message-nav-response :is(th,td){padding:4px 7px;border:1px solid var(--wb-border-default);min-width:45px}.wbs-message-nav-response th{background:var(--wb-bg-tertiary);font-weight:600}.wbs-message-nav-response a{color:var(--wb-accent-blue,var(--wb-color-text-primary));text-decoration:underline}.wbs-message-nav-response hr{border:0;border-top:1px solid var(--wb-border-subtle);margin:10px 0}.wbs-message-nav-response input[type="checkbox"]{width:11px;height:11px;margin:0 4px 0 0;accent-color:var(--wb-button-primary-bg);pointer-events:none}',
    /* WorkBuddy 内置引用 tooltip 复用快捷短语的气泡风格，长文本在气泡内滚动 */
    '.sq-tooltip-wrapper{width:max-content!important;max-width:calc(100vw - 24px)!important;padding:0!important;border:1px solid color-mix(in srgb,var(--wb-border-subtle,#ececec) 65%,transparent)!important;border-radius:8px!important;background:var(--wb-bg-popover,#fff)!important;box-shadow:0 6px 20px rgba(0,0,0,.16)!important;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.sq-tooltip-wrapper .sq-popover,.sq-tooltip-wrapper .sq-image-preview{width:max-content;max-width:min(240px,calc(100vw - 24px));max-height:min(48vh,240px);box-sizing:border-box;padding:5px 11px;overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain}',
    '.sq-tooltip-wrapper .sq-popover__row--title,.sq-tooltip-wrapper .sq-image-preview__title-row{display:none!important}',
    '.sq-tooltip-wrapper .sq-popover__locate-btn,.sq-tooltip-wrapper .sq-image-preview__locate-fab{display:none!important}',
    '.sq-tooltip-wrapper .sq-popover__row--selection{align-items:flex-start}',
    '.sq-tooltip-wrapper .sq-popover__preview{display:block;max-height:min(44vh,220px);overflow-x:hidden;overflow-y:auto;overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap;text-overflow:clip;scrollbar-width:thin}',
    'html.cb-dark .sq-tooltip-wrapper{background:var(--wb-bg-popover,#202126)!important;border-color:color-mix(in srgb,var(--wb-border-subtle,#ececec) 65%,transparent)!important;color:var(--wb-color-text-primary,#f2f3f5)}',
    /* 复用 WorkBuddy 官方 InputContextTag 的消息图标与关闭图标，仅修正 sceneTag 的 hover 覆盖规则。 */
    '.slate-selection-quote-sceneTag._hasCloseIcon:hover [class*="iconContainer"],.slate-selection-quote-sceneTag__readOnly._hasCloseIcon:hover [class*="iconContainer"]{visibility:hidden!important}',
    'html.cb-dark .wbs-message-nav-tooltip,html[data-theme="dark"] .wbs-message-nav-tooltip,body[data-vscode-theme-name*="dark" i] .wbs-message-nav-tooltip{background:color-mix(in srgb,var(--wb-bg-popover,#202126) 82%,transparent);border-color:var(--wb-border-subtle,rgba(255,255,255,.14));color:var(--wb-color-text-primary,#f2f3f5);box-shadow:0 14px 38px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.08)}',
    'html[data-wbs-theme-id="nebula"] .wbs-message-nav-marker{background:transparent;border-color:transparent;backdrop-filter:none;-webkit-backdrop-filter:none}',
    '@media (prefers-reduced-motion:reduce){.wbs-message-nav-row-indicator::before,.wbs-message-nav-tooltip{transition:none!important;animation:none!important}}',
    /* 官网演示机器人：尺寸按 2 倍绘制，保留现有 0.5 缩放与停靠/拖动坐标。 */
    // CodeBuddy Agents 不提供 --wb-*；优先沿用客户端按钮色，最终回退到现有黑白机器人。
    '.wbs-fab[data-wbs-robot-style="theme"],.wbs-root[data-wbs-robot-style="theme"] .wbs-automation-stop{--wbs-robot-shell:var(--wb-button-primary-bg,var(--vscode-button-background,#111));--wbs-robot-eye:var(--wb-button-primary-fg,var(--vscode-button-foreground,#fff));--wbs-robot-rim:var(--wb-border-subtle,rgba(255,255,255,.55))}',
    '.wbs-fab[data-wbs-robot-style="black"]{--wbs-robot-shell:#111;--wbs-robot-eye:#fff;--wbs-robot-rim:rgba(255,255,255,.14)}',
    '.wbs-fab[data-wbs-robot-style="glass"]{--wbs-robot-shell:color-mix(in srgb,var(--wb-bg-popover,#fff) 42%,transparent);--wbs-robot-eye:transparent;--wbs-robot-blur:blur(12px) saturate(1.3);--wbs-robot-rim:color-mix(in srgb,var(--wb-color-text-primary,#222) 18%,transparent)}',
    '.wbs-fab[data-wbs-robot-style="white"]{--wbs-robot-shell:#fff;--wbs-robot-eye:#111;--wbs-robot-rim:rgba(0,0,0,.14)}',
    '.wbs-root[data-wbs-robot-style="black"] .wbs-automation-stop{--wbs-robot-shell:#111;--wbs-robot-eye:#fff;--wbs-robot-rim:rgba(255,255,255,.14)}.wbs-root[data-wbs-robot-style="glass"] .wbs-automation-stop{--wbs-robot-shell:color-mix(in srgb,var(--wb-bg-popover,#fff) 42%,transparent);--wbs-robot-eye:var(--wb-color-text-primary,#222);--wbs-robot-rim:color-mix(in srgb,var(--wb-color-text-primary,#222) 18%,transparent)}.wbs-root[data-wbs-robot-style="white"] .wbs-automation-stop{--wbs-robot-shell:#fff;--wbs-robot-eye:#111;--wbs-robot-rim:rgba(0,0,0,.12)}',
    '.wbs-automation-stop{position:fixed;z-index:2147483647;-webkit-app-region:no-drag;app-region:no-drag;box-sizing:border-box;min-width:94px;height:32px;padding:0 11px;border:1px solid var(--wbs-robot-rim,rgba(255,255,255,.14));border-radius:8px;background:var(--wbs-robot-shell,#111);color:var(--wbs-robot-eye,#fff);box-shadow:0 3px 10px rgba(0,0,0,.18);display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;font:inherit;font-size:12px;line-height:1;letter-spacing:0;white-space:nowrap;transition:opacity .15s,box-shadow .15s}.wbs-automation-stop[hidden]{display:none}.wbs-automation-stop:hover{box-shadow:0 4px 12px rgba(0,0,0,.24);opacity:.88}.wbs-automation-stop:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:3px}.wbs-automation-stop:disabled{cursor:default;opacity:.68}.wbs-automation-stop svg{flex:0 0 auto}.wbs-automation-stop-label{display:block}.wbs-automation-stop.is-stopping svg{opacity:.7}@keyframes wbs-auto-stopping{to{transform:rotate(360deg)}}',
    '.wbs-fab{--wbs-robot-shell:#111;--wbs-robot-eye:#fff;--wbs-robot-blur:none;--wbs-robot-rim:rgba(255,255,255,.55);position:fixed;right:22px;bottom:22px;z-index:2147483647;-webkit-app-region:no-drag;app-region:no-drag;transform:scale(0.5);transform-origin:bottom right;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;will-change:transform;transition:transform .22s cubic-bezier(.22,1,.36,1)}',
    '.wbs-fab-health-dot{position:absolute;top:-5px;left:-5px;width:14px;height:14px;border-radius:50%;background:#8b8f98;border:2px solid #141416;box-shadow:0 1px 3px rgba(0,0,0,.5);z-index:3}',
    '.wbs-fab-health-dot.running{background:#4da3ff}.wbs-fab-health-dot.blocked{background:#ffb03a}.wbs-fab-health-dot.error{background:#ef6262}.wbs-fab-health-dot.suspected{background:#f08a3c}.wbs-fab-health-dot.stopped{background:#9ca3af}',
    '.wbs-health-status{display:none;align-items:center;min-height:18px;padding:2px 7px;border-radius:999px;font-size:10px;line-height:14px;white-space:nowrap;color:var(--wb-color-text-secondary,#666);background:var(--wb-bg-tertiary,#f2f2f2)}',
    '.wbs-health-status.running,.wbs-health-status.blocked,.wbs-health-status.error,.wbs-health-status.suspected,.wbs-health-status.stopped{display:inline-flex}',
    '.wbs-health-status.running{color:#2369a8;background:rgba(77,163,255,.14)}.wbs-health-status.blocked{color:#9a5b00;background:rgba(255,176,58,.18)}.wbs-health-status.error{color:#a52828;background:rgba(239,98,98,.16)}.wbs-health-status.suspected{color:#9a4d0a;background:rgba(240,138,60,.17)}.wbs-health-status.stopped{color:var(--wb-color-text-secondary,#666)}',
    'html.cb-dark .wbs-health-status.running,html[data-theme="dark"] .wbs-health-status.running{color:#b9dcff;background:rgba(77,163,255,.22)}html.cb-dark .wbs-health-status.blocked,html[data-theme="dark"] .wbs-health-status.blocked{color:#ffd58d;background:rgba(255,176,58,.24)}html.cb-dark .wbs-health-status.error,html[data-theme="dark"] .wbs-health-status.error{color:#ffb3b3;background:rgba(239,98,98,.25)}html.cb-dark .wbs-health-status.suspected,html[data-theme="dark"] .wbs-health-status.suspected{color:#ffc18d;background:rgba(240,138,60,.24)}',
    '.wbs-fab.hidden,.wbs-fab.is-area-hidden{display:none}',
    '.wbs-fab .click{position:relative;transition:transform .22s cubic-bezier(.22,1,.36,1)}',
    '.wbs-fab .click > span:not(.wbs-fab-antenna){display:none}',
    '.wbs-fab .button.shadow{display:none}',
    '.wbs-fab .button{position:relative;left:0;top:0;transform:none;cursor:pointer;border:0;background:var(--wbs-robot-shell);box-shadow:inset 0 2px 0 var(--wbs-robot-rim),0 8px 10px rgba(0,0,0,.12);backdrop-filter:var(--wbs-robot-blur);-webkit-backdrop-filter:var(--wbs-robot-blur);border-radius:22px;display:flex;align-items:center;justify-content:center;width:82px;height:64px;box-sizing:content-box;padding:0;margin:0;outline:none;transition:box-shadow .2s}',
    '.wbs-fab[data-wbs-robot-style="white"] .button{box-shadow:none;filter:drop-shadow(0 0 1px rgba(0,0,0,.08)) drop-shadow(0 0 7px rgba(0,0,0,.16))}',
    /* 贴消息队列时（queue 上方）保持纯色背景（与默认黑色一致，逻辑保留） */
    '.wbs-fab.fab--solid .button{background:var(--wbs-robot-shell)}',
    '.wbs-fab .button:before,.wbs-fab .button:after{display:none}',
    '.wbs-fab .button.up{z-index:2}',
    /* 只遮罩玻璃面层，眼睛直接透出背景；天线和点击区域保持完整。 */
    '.wbs-robot-masks{position:absolute;pointer-events:none}.wbs-robot-cutout{transform-box:fill-box;transform-origin:center;scale:1;animation:wbs-robot-blink 7s infinite;transition:scale .18s ease}',
    '.wbs-fab[data-wbs-robot-style="glass"] .button{background:transparent;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none}',
    '.wbs-fab[data-wbs-robot-style="glass"] .button:before{content:"";display:block;position:absolute;inset:0;border-radius:inherit;background:var(--wbs-robot-shell);box-shadow:inset 0 2px 0 var(--wbs-robot-rim);backdrop-filter:var(--wbs-robot-blur);-webkit-backdrop-filter:var(--wbs-robot-blur);mask:url("#wbs-robot-face-mask");pointer-events:none}',
    '.wbs-fab[data-wbs-robot-style="glass"] .eye{visibility:hidden}',
    '.wbs-fab:hover .wbs-robot-cutout{scale:1.18}',
    /* 天线和球与应用图标一致，纯色不发光。 */
    '.wbs-fab-antenna{position:absolute;left:50%;top:-14px;width:6px;height:16px;transform:translateX(-50%);border-radius:6px;background:var(--wbs-robot-shell);pointer-events:none}',
    '.wbs-fab-antenna-dot{position:absolute;left:50%;top:-18px;width:10px;height:10px;transform:translateX(-50%);border-radius:50%;background:var(--wbs-robot-shell);pointer-events:none;z-index:4}',
    '.wbs-fab .click .button .speak~.speak{display:none}',
    '.wbs-fab .speak{position:relative;z-index:2;font-size:13px}',
    '.wbs-fab .wrap{display:flex;align-items:center;justify-content:center;gap:14px;height:18px}',
    '.wbs-fab .eye{display:block;width:12px;height:18px;border-radius:6px;background:var(--wbs-robot-eye);scale:1;animation:wbs-robot-blink 7s infinite;transition:scale .18s ease}',
    '@keyframes wbs-robot-blink{0%,43%,47%,100%{transform:scaleY(1)}45%{transform:scaleY(.15)}}',







    '.wbs-fab:hover{transform:scale(0.5)}.wbs-fab:hover .eye{scale:1.18}',
    '.wbs-fab:active{transform:scale(0.5) translate(2px,2px)}',
    '.wbs-fab.is-quiet{transform:translateX(var(--wbs-fab-quiet-shift,59px)) scale(0.5);clip-path:inset(-100px var(--wbs-fab-quiet-clip,0px) -100px -100px)}',
    '.wbs-fab.is-quiet .click{transform:rotate(-90deg)}',
    '.wbs-fab.is-quiet .wbs-fab-health-dot{visibility:hidden}',
    '.wbs-fab.is-quiet .wbs-fab-antenna,.wbs-fab.is-quiet .wbs-fab-antenna-dot{visibility:hidden}',
    '.wbs-fab.is-quiet.is-dock-left{clip-path:inset(-100px -100px -100px var(--wbs-fab-quiet-clip,0px))}',
    '.wbs-fab.is-quiet.is-dock-left .click{transform:rotate(90deg)}',
    '.wbs-fab .button:focus-visible{outline:3px solid var(--wb-accent-blue,#4f86ff);outline-offset:5px}',
    '@media(prefers-reduced-motion:reduce){.wbs-fab,.wbs-fab .click{transition:none!important}.wbs-fab .eye,.wbs-fab .wbs-robot-cutout{animation:none!important;transition:none!important}}',
    '.wbs-fab.is-dragging{cursor:grabbing;transition:none !important}',
    '.wbs-fab.is-dragging .click{transition:none}',
    '.wbs-fab.is-dragging .button{cursor:grabbing}',
    '.wbs-fab.is-snapping{transition:right .56s cubic-bezier(.22,1.35,.36,1),bottom .56s cubic-bezier(.22,1.35,.36,1)}',
    /* 面板：毛玻璃主题（半透明 + 模糊，背景图透出） */
    // 毛玻璃让官方按钮底色透明；面板内的选中态、开关和操作按钮仍需深色主题的对比色。
    'html[data-wbs-theme-id="nebula"] .wbs-panel,html[data-wbs-theme-id="nebula"] .wbs-modal,html[data-wbs-theme-id="nebula"] .wbs-account-note-popover,html[data-wbs-theme-id="nebula"] .wbs-status-popover{--wb-button-primary-bg:var(--wb-palette-white-90);--wb-button-primary-fg:var(--wb-bg-primary)}',
    '.wbs-panel{position:absolute;right:0;bottom:0;-webkit-app-region:no-drag;app-region:no-drag;width:min(720px,calc(100vw - 24px));height:min(650px,calc(100vh - 110px));container-type:inline-size;container-name:wbs-panel;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 72%,transparent);border:1px solid var(--wb-border-subtle,#f0f0f0);border-radius:16px;box-shadow:0 20px 60px rgba(0,0,0,.28);display:none;flex-direction:column;overflow:hidden;backdrop-filter:blur(20px) saturate(1.25);-webkit-backdrop-filter:blur(20px) saturate(1.25)}',
    '.wbs-panel.show{display:flex}',
    // 面板打开期间临时把宿主顶栏（窗口拖动条 + 顶部工具栏）切成 no-drag：Windows 上
    // -webkit-app-region:drag 的区域按下就被窗口拖动接管，鼠标事件根本到不了 DOM，
    // 于是点面板上方那片空白既不关面板也没反应，只有左侧非 drag 区域能关。
    'html[data-wbs-panel-open="1"] #workbuddy-menubar-container,html[data-wbs-panel-open="1"] #workbuddy-menubar-container *,html[data-wbs-panel-open="1"] .workbuddy-topbar,html[data-wbs-panel-open="1"] .workbuddy-topbar *,html[data-wbs-panel-open="1"] .monaco-workbench .part.titlebar,html[data-wbs-panel-open="1"] .monaco-workbench .part.titlebar *{-webkit-app-region:no-drag!important;app-region:no-drag!important}',
    // 顶部抓手：面板贴底停靠，往上拖变高、往下拖变矮，高度落盘后重开沿用。
    // 只占顶部 10px 的窄条，落点在 header 的内边距里，不挡标题与关闭按钮。
    '.wbs-panel-resize{position:absolute;top:0;left:16px;right:16px;height:10px;z-index:9;display:flex;align-items:center;justify-content:center;cursor:ns-resize;touch-action:none}',
    '.wbs-panel-resize::before{content:"";width:46px;height:3px;border-radius:999px;background:var(--wb-icon-tertiary,#9aa0a6);opacity:.5;transition:opacity .12s,background .12s}',
    '.wbs-panel-resize:hover::before,.wbs-panel-resize:focus-visible::before,.wbs-panel.is-resizing .wbs-panel-resize::before{opacity:1;background:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-panel-resize:focus{outline:none}',
    // 拖动期间关掉过渡，否则高度会追着指针慢慢补，手感发黏。
    '.wbs-panel.is-resizing{transition:none}',
    '.wbs-root.wbs-panel-light,[data-wbs-appearance="light"]{color-scheme:light;--wb-bg-primary:#fff;--wb-bg-secondary:#fff;--wb-bg-tertiary:#f2f2f2;--wb-bg-popover:#fff;--wb-bg-input:#fff;--wb-bg-hover:#f5f5f5;--wb-bg-active:#eee;--wb-border-subtle:#f0f0f0;--wb-border-default:#e5e5e5;--wb-border-hover:#ccc;--wb-border-strong:#ccc;--wb-color-text-primary:#1f1f1f;--wb-color-text-secondary:#666;--wb-color-text-tertiary:#999;--wb-icon-secondary:#666;--wb-icon-tertiary:#999;--wb-button-primary-bg:#1f1f1f;--wb-button-primary-fg:#fff;--wb-button-primary-bg-hover:#333;--wb-button-primary-bg-disabled:#eee;--wb-button-primary-fg-disabled:#999}',
    '.wbs-panel-light .wbs-panel{background:var(--wb-bg-popover);color:var(--wb-color-text-primary)}',
    // 四个产品都在独立应用窗口里按主题令牌渲染 主题色由 /panel/theme 写入 :root
    // 这里不再按 profile 覆盖成固定深色变量 否则 CodeDaddy 的配色永远停在默认黑而不是所选主题
    // 英文文案更长：英文面板额外加宽，配合 label 自适应避免挤压
    'html[data-wbs-language="en"] .wbs-panel{width:min(880px,calc(100vw - 24px))}',
    // CodeDaddy 宿主没有全局 border-box（VS Code 默认 content-box），面板会多吃 1px 边框变成
    // 722×924，和 WorkBuddy 的 720×922 差 2px。这里统一按 border-box 计算，四个产品外框一致。
    '.wbs-panel{box-sizing:border-box}',
    '.wbs-panel *,.wbs-panel *::before,.wbs-panel *::after{box-sizing:border-box}',
    // EN 下固定宽度 label 容易溢出：phone/credit/token 列的 label 释放为自适应宽度
    'html[data-wbs-language="en"] .wbs-phone-cell .wbs-lbl,html[data-wbs-language="en"] .wbs-credit-left .wbs-lbl{width:auto;max-width:84px}',
    'html[data-wbs-language="en"] .wbs-token-cell .wbs-lbl{width:auto;max-width:96px}',
    // 语言切换 Segmented：复用主题/会话页的分段外观（theme-seg 容器 + sess-seg-btn 按钮）
    '.wbs-language-card .wbs-settings-row{justify-content:space-between}',
    '.wbs-language-card .wbs-pcard-title{margin-bottom:0}',
    '.wbs-rendering-card .wbs-pcard-title,.wbs-throttling-card .wbs-pcard-title{margin-bottom:0;min-width:0}',
    '.wbs-storage-card .wbs-settings-row{margin-bottom:0}.wbs-storage-topline{display:flex;align-items:center;justify-content:space-between;gap:8px}.wbs-storage-title{font-size:12px;line-height:1.4;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-storage-card #wbs-storage-manage{min-width:0;padding:2px 10px;font-size:11px}.wbs-storage-barline{display:flex;align-items:center;gap:6px;margin-top:4px}.wbs-storage-refresh{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--wb-color-text-tertiary,#999);cursor:pointer;flex:0 0 auto}.wbs-storage-refresh:hover{color:var(--wb-color-text-secondary,#666);background:var(--wb-bg-hover,#f5f5f5)}.wbs-storage-refresh:disabled{cursor:default;opacity:.6}.wbs-storage-refresh.is-busy svg{animation:wbs-storage-spin .8s linear infinite}@keyframes wbs-storage-spin{to{transform:rotate(360deg)}}.wbs-storage-total{font-size:14px;line-height:1.3;font-weight:700;letter-spacing:-.01em;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums;margin-top:1px}.wbs-storage-breakdown{margin-top:4px}.wbs-storage-pct{font-size:11px;line-height:1.5;color:var(--wb-color-text-secondary,#666)}.wbs-storage-bar{display:flex;height:6px;width:176px;min-width:0;max-width:100%;flex:0 1 auto;border-radius:999px;overflow:hidden;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 7%,transparent)}.wbs-storage-seg{display:block;height:100%;width:0;flex:0 0 auto;transition:width .28s cubic-bezier(.2,.8,.2,1)}.wbs-seg-temp,.wbs-leg-temp .wbs-storage-dot{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 88%,transparent)}.wbs-seg-logs,.wbs-leg-logs .wbs-storage-dot{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 64%,transparent)}.wbs-seg-backups,.wbs-leg-backups .wbs-storage-dot{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 44%,transparent)}.wbs-seg-client,.wbs-leg-client .wbs-storage-dot{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 28%,transparent)}.wbs-storage-legend{display:flex;flex-wrap:wrap;gap:2px 10px;margin-top:4px;font-size:11px;line-height:1.35;color:var(--wb-color-text-secondary,#666)}.wbs-storage-leg{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-variant-numeric:tabular-nums;transition:opacity .2s ease}.wbs-storage-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto}.wbs-storage-leg-val{color:var(--wb-color-text-primary,#1f1f1f);font-weight:600}',
    '.wbs-storage-item{border-top:1px solid var(--wb-border-subtle,#f0f0f0);margin-top:6px;padding-top:6px}.wbs-storage-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:0}.wbs-storage-name{font-size:12px;font-weight:600;color:var(--wb-color-text-primary)}.wbs-storage-tag{font-size:11px;color:var(--wb-color-text-tertiary)}.wbs-storage-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}.wbs-storage-actions .wbs-modal-btn{white-space:nowrap}.wbs-storage-item .wbs-pcard-sub{margin-top:2px;line-height:1.5;font-size:12px;color:var(--wb-color-text-secondary);white-space:normal;overflow-wrap:anywhere;text-wrap:pretty}.wbs-storage-retry{font-size:11px;line-height:1.4;padding:0 4px;border:0;background:none;color:var(--wb-color-text-secondary,#666);cursor:pointer;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}.wbs-storage-retry:hover{color:var(--wb-color-text-primary,#222)}.wbs-storage-retry:focus-visible,.wbs-storage-link:focus-visible,.wbs-storage-refresh:focus-visible{outline:2px solid var(--wb-accent-primary,var(--wb-color-text-primary));outline-offset:2px}.wbs-storage-link{font-size:11px;line-height:1.4;padding:0;border:0;background:none;color:var(--wb-accent-primary,var(--wb-color-text-primary));cursor:pointer;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}.wbs-storage-manage-mask{padding:12px;box-sizing:border-box;pointer-events:auto}.wbs-modal.wbs-storage-manage-modal{width:min(420px,100%);max-height:100%;padding:0;display:flex;flex-direction:column;overflow:hidden}.wbs-storage-manage-head{position:relative;display:flex;align-items:center;justify-content:center;padding:13px 44px 8px;flex:0 0 auto}.wbs-storage-manage-title{margin:0;font-size:13px;line-height:1.4;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-storage-manage-close{position:absolute;right:8px;top:7px;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--wb-color-text-secondary,#666);cursor:pointer;font-size:18px;line-height:1}.wbs-storage-manage-close:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}.wbs-storage-manage-close:focus-visible,.wbs-storage-manage-actions .wbs-modal-btn:focus-visible{outline:2px solid var(--wb-accent-primary,var(--wb-color-text-primary));outline-offset:2px}.wbs-storage-manage-body{padding:0 16px 4px;overflow-y:auto;min-height:0}.wbs-storage-manage-row{padding:9px 0;border-top:1px solid var(--wb-border-subtle,#f0f0f0)}.wbs-storage-manage-row:first-child{border-top:0;padding-top:3px}.wbs-storage-manage-rowhead{display:flex;align-items:center;justify-content:space-between;gap:10px}.wbs-storage-manage-name{font-size:12px;line-height:1.4;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-storage-manage-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}.wbs-storage-manage-actions .wbs-modal-btn{min-width:0;padding:3px 10px;font-size:11px;line-height:1.2}.wbs-storage-manage-actions .wbs-modal-btn:disabled{opacity:.5;cursor:default}.wbs-storage-manage-size{margin-top:1px;font-size:14px;line-height:1.3;font-weight:700;letter-spacing:-.01em;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums}.wbs-storage-manage-row .wbs-pcard-sub{margin-top:2px;line-height:1.5;font-size:12px;color:var(--wb-color-text-secondary,#666);white-space:normal;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-rendering-card .wbs-pcard-sub,.wbs-throttling-card .wbs-pcard-sub{margin-top:6px;line-height:1.6;color:var(--wb-color-text-secondary);white-space:normal;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-lang-seg{flex:0 0 auto;width:auto;margin-bottom:0}',
    '.wbs-lang-seg .wbs-sess-seg-btn{padding:6px 14px}',
    '.wbs-head{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;padding:12px 16px 10px;border-bottom:1px solid var(--wb-border-subtle,#f0f0f0);background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 30%,transparent)}',
    '.wbs-head-left{display:flex;align-items:center;gap:8px;min-width:0}',
    '.wbs-brand{display:inline-flex;align-items:center;max-width:100%;padding:0;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;user-select:none}.wbs-brand:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:4px}.wbs-brand-copy{display:flex;flex-direction:column;align-items:flex-start;min-width:0;gap:0}',
    '.wbs-title-wrap{display:flex;flex-direction:column;align-items:flex-start;min-width:0}',
    '.wbs-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 9px;min-width:0}',
    '.wbs-title{font-family:"Avenir Next",Avenir,"Segoe UI Variable Display","Segoe UI",sans-serif;font-size:14px;line-height:1.15;font-weight:700;letter-spacing:-.3px;color:var(--wb-color-text-primary,#1f1f1f);white-space:nowrap;user-select:none}',
    '.wbs-version-line{margin:0;color:var(--wb-color-text-tertiary,#a3a6ad);font-size:10px;font-weight:400;line-height:1.2;letter-spacing:0;font-variant-numeric:tabular-nums;white-space:nowrap}',
    /* 元素检查拾取按钮（隐藏入口，连点标题 5 次显示） */
    '.wbs-pick-btn{flex:0 0 auto;width:22px;height:22px;border:none;border-radius:7px;background:color-mix(in srgb,var(--wb-accent-blue,#4f86ff) 14%,transparent);color:var(--wb-accent-blue,#4f86ff);font-size:12px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background .15s}',
    '.wbs-pick-btn:hover{background:color-mix(in srgb,var(--wb-accent-blue,#4f86ff) 24%,transparent)}',
    '.wbs-btn-close{position:relative;z-index:1;border:none;background:none;color:var(--wb-icon-tertiary,#999);font-size:14px;cursor:pointer;padding:4px 6px;border-radius:6px;line-height:1}',
    '.wbs-btn-close:hover{color:var(--wb-color-text-primary,#1f1f1f);background:var(--wb-bg-hover,#f5f5f5)}',
    // 面板高度由用户拖拽决定：头部与标签栏固定，body 只吃剩余空间（0 基准，不受内容多少影响），
    // 这样切 tab 时高度不变；内容超了就自己滚，不再写死以 650 为基准的高度或按视口封顶。
    '.wbs-body{overflow-y:auto;padding:8px 8px 6px;flex:1 1 0%;min-height:0;max-height:none}',
    /* 账号卡片：头像 + 信息 + 右侧操作 */
    '.wbs-card{display:block;position:relative;padding:8px 12px;border-radius:12px;margin-bottom:4px;transition:background .12s}',
    '.wbs-card:hover{background:var(--wb-bg-hover,#f7f8fa)}',
    // 当前账号只留一条左侧强调线：颜色跟随主题主色（发送按钮色），不写死紫色，
    // 换到深色/毛玻璃/六套主题样式外观时不再是面板里唯一的紫色。
    '.wbs-card.cur{box-shadow:inset 2px 0 0 color-mix(in srgb,var(--wb-button-primary-bg,var(--wb-color-text-primary,#1f1f1f)) 38%,transparent)}',
    '.wbs-ava{width:32px;height:32px;border-radius:50%;background:var(--wb-bg-tertiary,#f0f0f0);color:var(--wb-icon-secondary,#555);display:flex;align-items:center;justify-content:center;font-weight:600;flex-shrink:0;font-size:13px}',
    '.wbs-info{min-width:0}',
    '.wbs-row1{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:4px;min-height:22px}',
    '.wbs-name-group{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}.wbs-checkin-slot{display:inline-flex;align-items:center;flex-wrap:wrap;gap:5px}',
    '.wbs-name{font-size:13px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-account-name{position:relative;display:inline-flex;align-items:center;min-width:0;max-width:100%;margin:0;padding:0;border:0;background:transparent;font:inherit;text-align:left;cursor:pointer;isolation:isolate}.wbs-account-name .wbs-name{position:relative;z-index:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-account-name:before{content:"";position:absolute;inset:-4px -5px;border:1px solid var(--wb-border-subtle,#e5e7eb);border-radius:7px;background:var(--wb-bg-popover,#fff);box-shadow:0 2px 7px rgba(0,0,0,.08);opacity:0;transition:opacity 200ms ease;pointer-events:none}.wbs-account-name-edit{position:absolute;right:0;top:50%;z-index:2;display:flex;align-items:center;justify-content:center;width:20px;max-width:100%;height:20px;border-radius:3px;background:var(--wb-bg-popover,#fff);color:var(--wb-icon-secondary,#666);opacity:0;transform:translateY(-50%);transition:opacity 200ms ease;pointer-events:none}.wbs-account-name-edit svg{width:13px;height:13px}.wbs-account-name:hover,.wbs-account-name:focus-visible,.wbs-account-name[aria-expanded="true"]{z-index:2}.wbs-account-name:hover:before,.wbs-account-name:focus-visible:before,.wbs-account-name[aria-expanded="true"]:before{opacity:1}.wbs-account-name:hover .wbs-account-name-edit,.wbs-account-name:focus-visible .wbs-account-name-edit,.wbs-account-name[aria-expanded="true"] .wbs-account-name-edit{opacity:1;pointer-events:auto}.wbs-account-name-edit:hover{color:var(--wb-color-text-primary,#1f1f1f)}.wbs-root.wbs-acct-note-hover-off .wbs-account-name:hover:not(:focus-visible):not([aria-expanded="true"]) .wbs-account-name-edit{opacity:0;pointer-events:none}.wbs-root.wbs-acct-note-hover-off .wbs-account-name:hover:not(:focus-visible):not([aria-expanded="true"]):before{opacity:0}.wbs-account-name:focus-visible{outline:2px solid var(--wb-accent-primary,var(--wb-color-text-primary,#1f1f1f));outline-offset:4px;border-radius:4px}',
    '.wbs-account-note-popover{position:fixed;z-index:2147483647;box-sizing:border-box;width:280px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding:10px;border:1px solid var(--wb-border-subtle,#e5e7eb);border-radius:12px;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 94%,transparent);box-shadow:0 10px 30px rgba(0,0,0,.16);color:var(--wb-color-text-primary,#1f1f1f);font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;overscroll-behavior:contain}.wbs-account-note-popover[hidden]{display:none}.wbs-account-note-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px;font-weight:600}.wbs-account-note-head .wbs-icon-btn{width:22px;height:22px}.wbs-account-note-popover textarea{display:block;box-sizing:border-box;width:100%;min-height:86px;max-height:180px;resize:vertical;padding:8px;border:1px solid var(--wb-border-default,#ddd);border-radius:8px;background:var(--wb-bg-secondary,#f7f8fa);color:inherit;font:inherit;line-height:1.6;overflow-wrap:anywhere;user-select:text}.wbs-account-note-popover textarea::placeholder{color:var(--wb-color-text-secondary,#777)}.wbs-account-note-popover textarea:focus-visible,.wbs-account-note-popover button:focus-visible{outline:2px solid var(--wb-accent-primary,var(--wb-color-text-primary,#1f1f1f));outline-offset:2px}.wbs-account-note-footer{display:flex;align-items:center;gap:6px;margin-top:9px}.wbs-account-note-footer [role="status"]{flex:1;min-width:0;overflow-wrap:anywhere;font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666)}.wbs-account-note-footer .wbs-modal-btn{flex:none;padding:4px 9px;font-size:12px}.wbs-account-note-footer .primary{background:var(--wb-button-primary-bg,#1f1f1f);border-color:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff)}.wbs-account-note-footer .primary:hover:not(:disabled){background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#333))}.wbs-account-note-footer button:disabled{opacity:.45;cursor:default}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-account-note-popover{background:color-mix(in srgb,var(--wb-bg-popover,#202126) 94%,transparent);border-color:var(--wb-border-subtle,#3c3e45);color:var(--wb-color-text-primary,#f2f3f5)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-account-name:before{background:var(--wb-bg-popover,#202126);border-color:var(--wb-border-subtle,#3c3e45)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-account-name-edit{background:var(--wb-bg-popover,#202126)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-account-note-popover textarea{background:var(--wb-bg-secondary,#292b31);border-color:var(--wb-border-default,#454750)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) :is(.wbs-account-note-footer [role="status"],.wbs-account-name-edit){color:var(--wb-color-text-secondary,#b9bdc7)}',
    '@media(prefers-reduced-motion:reduce){.wbs-account-name:before,.wbs-account-name-edit{transition:none}}',
    // 胶囊里只有一个「连登 N 天」标签，左右内边距必须对称：
    // 之前是 1px 7px 1px 2px 加一个没人用的 gap，文字整体左偏、右边空出一截。
    '.wbs-daily-rings{display:inline-flex;width:auto;height:22px;flex:0 0 auto;box-sizing:border-box;align-items:center;justify-content:center;padding:0 8px;border:0;border-radius:999px;outline:none;cursor:pointer;transition:background-color .15s,box-shadow .15s,color .15s}',
    '.wbs-daily-rings:hover,.wbs-daily-rings[aria-expanded="true"]{background:var(--wbs-primary-soft-hover);box-shadow:0 2px 8px rgba(var(--wbs-primary-rgb),.13),inset 0 1px 0 rgba(255,255,255,.28)}',
    '.wbs-daily-rings:focus-visible{background:color-mix(in srgb,var(--wb-bg-hover,#eef0f3) 86%,transparent);box-shadow:0 0 0 2px color-mix(in srgb,var(--wbs-liquid-fill) 45%,transparent)}',
    '.wbs-daily-vessel{position:relative;display:block;width:20px;height:20px;flex:0 0 20px;overflow:hidden;border-radius:50%;background:var(--wbs-liquid-bg);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wbs-liquid-fill) 20%,transparent),0 1px 3px rgba(20,32,29,.12);isolation:isolate}',
    '.wbs-daily-liquid{position:absolute;inset:auto 0 0;height:var(--wbs-liquid-level,0%);min-height:2px;background:var(--wbs-liquid-fill);box-shadow:inset 0 1px 0 rgba(255,255,255,.38);transition:height .35s ease}.wbs-daily-vessel.is-empty .wbs-daily-liquid{min-height:0}.wbs-daily-vessel.is-checked-in{--wbs-liquid-ink:var(--wb-button-primary-fg);background:var(--wbs-liquid-fill);box-shadow:none}.wbs-daily-vessel.is-checked-in .wbs-daily-liquid{border-radius:inherit;box-shadow:none}',
    '.wbs-daily-cat-mark{position:absolute;z-index:1;inset:2px;background:var(--wbs-liquid-ink);-webkit-mask-image:var(--wbs-workbuddy-cat);mask-image:var(--wbs-workbuddy-cat);-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain;transform:rotate(30deg) scale(.82);transform-origin:center}',
    '.wbs-daily-streak-label{display:inline-grid;align-items:center;justify-items:center;font-size:11px;line-height:1;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;color:inherit}.wbs-daily-streak-label>*{grid-area:1/1}.wbs-streak-ghost{visibility:hidden;height:0;overflow:hidden;pointer-events:none}.wbs-daily-streak-label.is-loading,.wbs-daily-streak-label.is-fail{color:inherit}.wbs-daily-streak-label.is-zero{opacity:.5}',
    '.wbs-status-popover{position:fixed;z-index:2147483647;width:306px;box-sizing:border-box;padding:12px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.14));border-radius:11px;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 96%,transparent);color:var(--wb-color-text-primary,#1f1f1f);box-shadow:0 16px 42px rgba(20,24,32,.16),inset 0 1px 0 rgba(255,255,255,.5);font:12px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;pointer-events:auto}.wbs-status-popover.is-daily{width:620px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none}',
    '.wbs-status-popover.is-daily::-webkit-scrollbar,.wbs-growth-task-list::-webkit-scrollbar{display:none}',
    '.wbs-status-popover.is-passive{pointer-events:none}.wbs-status-popover.is-credit{height:auto;min-height:0;max-height:calc(100vh - 16px);overflow:auto;overflow-wrap:anywhere}.wbs-status-popover.is-token{width:288px;height:auto;min-height:0;max-height:calc(100vh - 16px);overflow:auto;overflow-wrap:anywhere}.wbs-status-popover[hidden]{display:none!important}.wbs-token-tip-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:4px 0;font-size:12px;line-height:1.5}.wbs-token-tip-row span{flex:0 0 auto;color:var(--wb-color-text-secondary,#5f6368)}.wbs-token-tip-row b{min-width:0;text-align:right;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f);overflow-wrap:anywhere}.wbs-daily-popover-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:9px}.wbs-daily-popover-head strong{font-size:12px;font-weight:700;white-space:nowrap}.wbs-daily-popover-head span{color:var(--wb-icon-tertiary,#7c818b);font-size:10px;font-variant-numeric:tabular-nums}.wbs-daily-refresh-time{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}',
    // 自动续期悬浮详情：标题栏与三行信息分区，标签弱化、数值等宽数字右对齐；
    // 异常状态标红、已续期/续期成功标绿。触发格悬浮显示手指光标，关闭开关后恢复默认箭头。
    '.wbs-status-popover.is-token{width:300px;max-width:calc(100vw - 16px);padding:0;border-radius:12px}',
    '.wbs-token-tip .wbs-daily-popover-head{align-items:center;gap:10px;margin:0;padding:11px 14px 10px;border-bottom:1px solid color-mix(in srgb,var(--wb-color-text-secondary,#5f6368) 16%,transparent)}',
    '.wbs-token-tip .wbs-daily-popover-head strong{font-size:13px;line-height:1.3;font-weight:700;letter-spacing:.01em}',
    '.wbs-token-tip .wbs-daily-popover-head span{flex:0 1 auto;min-width:0;padding:2px 7px;border:1px solid color-mix(in srgb,var(--wb-color-text-secondary,#5f6368) 18%,transparent);border-radius:999px;background:color-mix(in srgb,var(--wb-color-text-secondary,#5f6368) 10%,transparent);color:var(--wb-color-text-secondary,#5f6368);font-size:10px;line-height:1.5;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.wbs-token-tip-rows{padding:2px 14px 6px}',
    '.wbs-token-tip-row{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:7px 0;font-size:12px;line-height:1.5}',
    '.wbs-token-tip-row+.wbs-token-tip-row{border-top:1px solid color-mix(in srgb,var(--wb-color-text-secondary,#5f6368) 14%,transparent)}',
    '.wbs-token-tip-row span{flex:0 0 auto;color:var(--wb-color-text-secondary,#5f6368);font-weight:500}',
    '.wbs-token-tip-row b{min-width:0;max-width:206px;text-align:right;font-weight:600;font-variant-numeric:tabular-nums;color:var(--wb-color-text-primary,#1f1f1f);overflow-wrap:anywhere}',
    '.wbs-token-tip-row.is-warn b{color:#f53f3f}',
    '.wbs-token-tip-row.is-ok b{color:#1f7a45}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i],body[data-vscode-theme-name*="night" i]) .wbs-token-tip-row.is-ok b{color:#7ad39a}',
    '.wbs-token-cell,.wbs-token-cell *{cursor:pointer}',
    '.wbs-root.wbs-acct-token-hover-off .wbs-token-cell,.wbs-root.wbs-acct-token-hover-off .wbs-token-cell *{cursor:default}',
    '.wbs-daily-popover-head-actions{display:inline-flex;min-width:0;align-items:center;justify-content:flex-end;gap:6px}.wbs-daily-popover-close{display:inline-flex;width:22px;height:22px;flex:0 0 22px;align-items:center;justify-content:center;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--wb-icon-secondary,var(--wb-color-text-secondary,#666));cursor:pointer}.wbs-daily-popover-close:hover{background:var(--wb-bg-hover,rgba(127,127,127,.12));color:var(--wb-color-text-primary,#1f1f1f)}.wbs-daily-popover-close:focus-visible{outline:2px solid var(--wb-accent-blue,var(--wb-color-text-primary,#1f1f1f));outline-offset:1px}.wbs-daily-popover-close svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round}',
    '.wbs-daily-refresh-spinner{width:9px;height:9px;box-sizing:border-box;border:1.5px solid color-mix(in srgb,var(--wbs-ring-growth) 25%,transparent);border-top-color:var(--wbs-ring-growth);border-radius:50%;animation:wbs-daily-spin .72s linear infinite}@keyframes wbs-daily-spin{to{transform:rotate(360deg)}}',
    '.wbs-daily-detail{display:grid;grid-template-columns:8px 72px minmax(0,1fr);align-items:center;gap:7px;min-height:31px;margin-top:5px;padding:0 9px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:8px;background:color-mix(in srgb,var(--wb-bg-secondary,#f6f7f8) 72%,transparent)}',
    '.wbs-daily-detail i,.wbs-credit-tip-value i{display:block;width:8px;height:8px;border-radius:50%;background:currentColor;box-shadow:0 0 0 2px color-mix(in srgb,currentColor 17%,transparent)}.wbs-daily-detail i.growth{color:var(--wbs-ring-growth)}.wbs-daily-detail i.cat{color:var(--wbs-ring-cat)}.wbs-daily-detail i.credit{color:var(--wbs-tip-credit)}.wbs-daily-detail>span{color:var(--wb-color-text-secondary,#5f6368);white-space:nowrap}.wbs-daily-detail b{min-width:0;text-align:right;font-size:11px;font-weight:650;overflow-wrap:anywhere}.wbs-daily-detail.cat-row b{white-space:nowrap;font-variant-numeric:tabular-nums}.wbs-daily-cat-value{display:flex;min-width:0;align-items:center;justify-content:flex-end;gap:8px}.wbs-daily-cat-status-icon{width:16px;height:16px;flex:0 0 16px}.wbs-daily-vessel.is-empty{background:var(--wb-icon-tertiary,#7c818b)}.wbs-daily-cat-status-icon .wbs-daily-cat-mark{inset:1.6px}.wbs-travel-claim{flex:0 0 auto}',
    '.wbs-daily-detail i,.wbs-credit-tip-value i{display:block;width:8px;height:8px;border-radius:50%;background:currentColor;box-shadow:0 0 0 2px color-mix(in srgb,currentColor 17%,transparent)}.wbs-daily-detail i.growth{color:var(--wbs-ring-growth)}.wbs-daily-detail i.cat{color:var(--wbs-ring-cat)}.wbs-daily-detail i.credit{color:var(--wbs-tip-credit)}.wbs-daily-detail>span{color:var(--wb-color-text-secondary,#5f6368);white-space:nowrap}.wbs-daily-detail b{min-width:0;text-align:right;font-size:11px;font-weight:650;overflow-wrap:anywhere}.wbs-daily-detail.cat-row b{white-space:nowrap;font-variant-numeric:tabular-nums}.wbs-daily-cat-value{display:flex;min-width:0;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px}.wbs-daily-cat-value>b{white-space:normal!important}.wbs-travel-claim{flex:0 0 auto}',
    '.wbs-growth-task-section{margin:7px 0 9px;padding:9px 10px 7px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#f6f7f8) 38%,var(--wb-bg-popover,#fff))}.wbs-growth-task-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:5px}.wbs-growth-task-head span{font-size:10px;font-weight:650;color:var(--wb-color-text-secondary,#5f6368)}.wbs-growth-task-head em{font-size:10px;font-style:normal;color:var(--wbs-ring-growth);font-variant-numeric:tabular-nums}.wbs-growth-task-list{max-height:360px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none}.wbs-growth-task-row{padding:9px 0;border-top:1px solid color-mix(in srgb,var(--wb-border-subtle,rgba(20,24,32,.1)) 72%,transparent);font-size:10px}.wbs-growth-task-row:first-child{border-top:0}.wbs-growth-task-title{display:grid;grid-template-columns:6px minmax(0,1fr) 42px 62px;align-items:center;gap:7px;min-height:22px}.wbs-growth-task-title>i{width:6px;height:6px;border-radius:50%;background:var(--wb-border-default,var(--wb-bg-tertiary,#d9dadd))}.wbs-growth-task-row.is-completed .wbs-growth-task-title>i,.wbs-growth-task-row.is-claimed .wbs-growth-task-title>i{background:var(--wbs-ring-growth)}.wbs-growth-task-title>span{min-width:0;color:var(--wb-color-text-primary,#1f1f1f);font-weight:620;line-height:1.4;overflow-wrap:anywhere}.wbs-growth-task-title>em{font-style:normal;text-align:right;color:var(--wb-icon-tertiary,#7c818b);font-variant-numeric:tabular-nums;white-space:nowrap}.wbs-growth-task-state{display:flex;min-width:62px;align-items:center;justify-content:flex-end}.wbs-growth-task-title b{text-align:right;color:var(--wb-color-text-secondary,#5f6368);font-size:10px;font-weight:600;white-space:nowrap}.wbs-growth-task-row.is-completed .wbs-growth-task-title b,.wbs-growth-task-row.is-claimed .wbs-growth-task-title b{color:var(--wbs-ring-growth)}.wbs-growth-task-action{display:inline-flex;min-width:60px;height:22px;box-sizing:border-box;align-items:center;justify-content:center;gap:4px;padding:0 7px;border:1px solid var(--wb-button-primary-bg,#1f1f1f);border-radius:6px;background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);font:600 10px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;cursor:pointer;transition:background-color .16s,border-color .16s,box-shadow .16s}.wbs-growth-task-action:hover:not([disabled]){background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f));border-color:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f))}.wbs-growth-task-action:focus-visible{outline:0;box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 34%,transparent)}.wbs-growth-task-action[disabled]{opacity:.72;cursor:default}.wbs-growth-task-action-spinner{width:9px;height:9px;box-sizing:border-box;border:1.5px solid color-mix(in srgb,currentColor 28%,transparent);border-top-color:currentColor;border-radius:50%;animation:wbs-daily-spin .72s linear infinite}.wbs-growth-task-meta{display:flex;align-items:flex-start;gap:16px;margin:5px 0 0 13px;color:var(--wb-color-text-secondary,#5f6368);font-size:10px}.wbs-growth-task-meta>span{display:flex;min-width:0;align-items:flex-start;gap:6px;overflow-wrap:anywhere}.wbs-growth-task-meta>span:last-child{flex:1}.wbs-growth-task-meta label{flex:0 0 auto;color:var(--wb-icon-tertiary,#7c818b);font-size:10px;white-space:nowrap}.wbs-growth-reward-tags{display:flex;min-width:0;flex-wrap:wrap;gap:4px}.wbs-growth-reward-tag{display:inline-flex;align-items:center;min-height:16px;box-sizing:border-box;padding:1px 5px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:999px;background:color-mix(in srgb,var(--wb-bg-tertiary,#f2f3f4) 72%,transparent);color:var(--wb-color-text-secondary,#5f6368);font-size:10px;font-weight:500;line-height:1.2;white-space:nowrap}.wbs-growth-reward-tag.is-empty{color:var(--wb-icon-tertiary,#7c818b)}',
    '.wbs-growth-task-head>span{display:inline-flex;align-items:center;gap:7px}.wbs-growth-task-head i.growth{width:8px;height:8px;flex:none;border-radius:50%;background:var(--wbs-ring-growth);box-shadow:0 0 0 2px color-mix(in srgb,var(--wbs-ring-growth) 17%,transparent)}.wbs-growth-task-head em{color:var(--wb-icon-tertiary,#7c818b)}.wbs-growth-task-title{grid-template-columns:6px minmax(0,1fr) auto minmax(78px,auto)}.wbs-growth-task-title>span{font-size:11px}.wbs-growth-task-tag{display:inline-flex!important;min-height:17px;box-sizing:border-box;align-items:center;padding:1px 6px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:999px;background:color-mix(in srgb,var(--wb-bg-tertiary,#f2f3f4) 72%,transparent);color:var(--wb-color-text-secondary,#5f6368)!important;font-size:10px!important;font-weight:550!important;white-space:nowrap}.wbs-growth-task-state{grid-column:4;min-width:78px}.wbs-growth-task-action{min-width:74px}.wbs-growth-task-guide{margin:4px 78px 0 13px;color:var(--wb-color-text-secondary,#5f6368);font-size:10px;line-height:1.5;overflow-wrap:anywhere}.wbs-growth-task-meta{flex-wrap:wrap;gap:5px 14px;margin-top:6px}.wbs-growth-task-meta>span:last-child{flex:0 1 auto}.wbs-growth-task-reward{flex:1 1 150px!important}.wbs-growth-task-progress{font-variant-numeric:tabular-nums}.wbs-growth-reward-tag{opacity:.76}.wbs-growth-claimed-toggle{display:flex;width:100%;align-items:center;justify-content:center;margin:3px 0 0;padding:6px 0 2px;border:0;border-top:1px solid color-mix(in srgb,var(--wb-border-subtle,rgba(20,24,32,.1)) 72%,transparent);background:transparent;color:var(--wb-icon-secondary,#667085);font:600 10px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer}.wbs-growth-claimed-toggle em{font-style:normal;font-weight:500;color:var(--wb-icon-tertiary,#7c818b)}.wbs-growth-claimed-toggle:hover{color:var(--wb-color-text-primary,#1f1f1f)}.wbs-growth-claimed-toggle:focus-visible{outline:2px solid color-mix(in srgb,var(--wbs-primary) 40%,transparent);outline-offset:2px}',
    '.wbs-buddy-picker{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;padding:7px 9px 2px;font-size:10px;color:var(--wb-color-text-secondary,#5f6368)}',
    '.wbs-daily-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;margin-top:4px}.wbs-daily-action{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:7px;min-height:29px;padding:3px 5px 3px 8px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:7px;background:color-mix(in srgb,var(--wb-bg-secondary,#f6f7f8) 72%,transparent)}.wbs-daily-action span{min-width:0;color:var(--wb-color-text-secondary,#5f6368);white-space:nowrap}.wbs-daily-action b{color:var(--wb-color-text-primary,#1f1f1f);font-size:11px;font-weight:650;white-space:nowrap}.wbs-daily-action-button{min-width:46px}',
    '.wbs-growth-rewards{margin-top:8px;padding:8px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:8px;background:color-mix(in srgb,var(--wb-bg-secondary,#f6f7f8) 46%,transparent)}.wbs-growth-rewards-head,.wbs-growth-tier{display:grid;align-items:center;column-gap:8px}.wbs-growth-rewards-head{grid-template-columns:minmax(0,1fr) auto;padding-bottom:6px;border-bottom:1px solid var(--wb-border-subtle,rgba(20,24,32,.1))}.wbs-growth-rewards-head span{font-weight:650;white-space:nowrap}.wbs-growth-rewards-head em{font-size:10px;font-style:normal;color:var(--wb-icon-tertiary,#7c818b);white-space:nowrap}.wbs-growth-tier{grid-template-columns:52px 38px minmax(0,1fr) auto;min-height:24px;color:var(--wb-color-text-secondary,#5f6368);font-size:10px}.wbs-growth-tier span,.wbs-growth-tier em,.wbs-growth-tier b{white-space:nowrap}.wbs-growth-tier em{font-style:normal;color:var(--wb-icon-tertiary,#7c818b)}.wbs-growth-tier b{min-width:0;overflow:hidden;text-align:right;text-overflow:ellipsis;color:var(--wb-color-text-secondary,#5f6368);font-weight:650}.wbs-growth-tier.is-claimed b{color:var(--wb-icon-tertiary,#7c818b)}.wbs-growth-tier.is-claimable b{color:var(--wb-color-text-primary,var(--wb-color-text-secondary,#5f6368))}.wbs-growth-tier-claim{display:inline-flex;align-items:center;justify-content:center;height:18px;padding:0 6px;border:1px solid var(--wb-button-primary-bg,#1f1f1f);border-radius:5px;background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);font:600 10px/1 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;white-space:nowrap;cursor:pointer;transition:background-color .16s,border-color .16s,box-shadow .16s}.wbs-growth-tier-claim:hover:not([disabled]),.wbs-growth-tier-claim:focus-visible:not([disabled]){background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f));border-color:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f))}.wbs-growth-tier-claim:focus-visible{outline:0;box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 34%,transparent)}.wbs-growth-tier-claim[disabled]{opacity:.72;cursor:default}',
    '.wbs-status-popover button:not([disabled]){cursor:pointer}',
    '.wbs-credit-tip-account{margin:-4px 0 8px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-credit-tip-value{display:flex;align-items:center;gap:8px;padding:8px 9px;line-height:1.4;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:8px;background:color-mix(in srgb,var(--wb-bg-secondary,#f6f7f8) 72%,transparent);color:var(--wb-color-text-primary,#1f1f1f)}.wbs-credit-tip-value i.credit{color:var(--wbs-tip-credit)}.wbs-credit-tip-value b{font-size:12px;font-weight:700;line-height:1.4;font-variant-numeric:tabular-nums;white-space:nowrap}.wbs-credit-tip-value span{color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-weight:700;line-height:1.4;font-variant-numeric:tabular-nums;white-space:nowrap}.wbs-credit-tip-value+.wbs-daily-manual{margin-top:11px}',
    '#wbs-usage-quota-tip{width:248px;padding:9px 11px}',
    '.wbs-quota-tip-bars{display:flex;flex-direction:column;gap:6px}',
    '.wbs-quota-tip-bar+.wbs-quota-tip-bar{padding-top:7px;border-top:1px solid color-mix(in srgb,var(--wb-border-subtle,rgba(20,24,32,.12)) 50%,transparent)}',
    '.wbs-quota-tip-bar-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:3px;font-size:12px;line-height:1.4}',
    '.wbs-quota-tip-bar-head span{color:var(--wb-color-text-secondary,#5f6368);font-weight:500;letter-spacing:.01em;white-space:nowrap}',
    '.wbs-quota-tip-bar-head b{color:var(--wb-icon-tertiary,#7c818b);font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.wbs-quota-tip-track{height:3px;border-radius:999px;background:color-mix(in srgb,var(--wb-color-text-secondary,#5f6368) 14%,transparent);overflow:hidden}',
    '.wbs-quota-tip-track i{display:block;height:100%;border-radius:999px;background:var(--wb-button-primary-bg,#4f7cff)}.wbs-quota-tip-bar.is-exhausted .wbs-quota-tip-track i{background:var(--wbs-usage-danger,#d96b62)}',
    '.wbs-quota-tip-values{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;font-size:12px;line-height:1.4;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.wbs-quota-tip-value{display:inline-flex;align-items:center;gap:3px;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-quota-tip-value>span{color:var(--wb-icon-tertiary,#7c818b)}.wbs-quota-tip-value b{font-weight:600}',
    '.wbs-quota-tip-credit{display:inline-flex;align-items:center;gap:3px;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-quota-tip-credit svg{width:12px;height:12px;flex:0 0 12px;color:var(--wbs-tip-credit,var(--wb-button-primary-bg,#4f7cff))}.wbs-quota-tip-credit b{font-weight:600;color:inherit}',
    '.wbs-quota-tip-value.is-unknown,.wbs-quota-tip-credit.is-unknown{color:var(--wb-icon-tertiary,#7c818b);font-weight:400}',
    '.wbs-daily-popover-empty,.wbs-daily-refresh-error{margin-top:8px;padding-top:8px;border-top:1px solid var(--wb-border-subtle,rgba(20,24,32,.12));color:var(--wb-icon-secondary,#667085);font-size:12px;line-height:1.55;overflow-wrap:anywhere}.wbs-daily-refresh-error{color:var(--wb-color-text-secondary,#5f6368)}',
    'html.cb-dark .wbs-status-popover,html[data-theme="dark"] .wbs-status-popover,body[data-vscode-theme-name*="dark" i] .wbs-status-popover{background:color-mix(in srgb,var(--wb-bg-popover,#202126) 88%,transparent);border-color:var(--wb-border-subtle,rgba(255,255,255,.14));color:var(--wb-color-text-primary,#f2f3f5);box-shadow:0 14px 38px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.08)}',
    '@media (prefers-reduced-motion:reduce){.wbs-daily-rings,.wbs-daily-liquid,.wbs-growth-task-action{transition:none!important}.wbs-daily-cat-mark{animation:none!important}.wbs-daily-refresh-spinner,.wbs-growth-task-action-spinner{animation-duration:1.8s}}',
    /* 摘要行：剩余 / 手机 / 有效期至 / 今日消耗 共用一行，行高只算一次 */
    '.wbs-mi{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.35}',
    '.wbs-phone-cell,.wbs-token-cell{flex:0 1 auto;min-width:0}',
    // margin-right:auto 把手机号钉在「剩余」右侧，剩下的空间全部推给有效期与用量
    '.wbs-phone-cell{gap:4px;margin-right:auto}',
    // UIN 模式（国际版无手机号时用 UIN 替代）：标签与数字之间保留正常间距
    '.wbs-phone-cell.wbs-uin-cell{gap:4px}',
    '.wbs-token-cell{justify-content:flex-end}',
    '.wbs-phone-cell .wbs-lbl,.wbs-credit-left .wbs-lbl{display:none}',
    '.wbs-token-cell .wbs-lbl{width:48px}',
    '.wbs-phone-cell .wbs-val,.wbs-token-cell .wbs-val{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-token-tag{display:inline-flex;align-items:center;flex:0 0 auto;height:16px;padding:0 5px;border:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 12%,transparent);border-radius:999px;background:color-mix(in srgb,var(--wb-bg-tertiary,#f0f0f0) 72%,transparent);color:var(--wb-color-text-secondary,#5f6368);font-size:10px;line-height:1;font-weight:600;white-space:nowrap}',
    '.wbs-token-tag.is-warn{color:#f53f3f;border-color:color-mix(in srgb,#f53f3f 30%,transparent);background:color-mix(in srgb,#f53f3f 10%,transparent)}',
    '.wbs-lbl{color:var(--wb-icon-tertiary,#999);flex-shrink:0;width:60px;white-space:nowrap}',
    '.wbs-val{color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums;word-break:break-all}',
    '.wbs-warn{color:#f53f3f;font-weight:600}',
    /* 积分到期分布：每个色块代表一个独立额度，悬浮显示额度与到期时间 */
    '.wbs-credit-cell{display:block!important;width:100%;min-width:0}',
    '.wbs-credit-hidden{display:none!important}',
    '.wbs-credit-block{width:100%;min-width:0}',
    // 剩余与手机号一起贴左，有效期为右对齐，今日消耗贴最右：手机号不能飘到行中央，
    // 否则核对「这个账号是哪个手机号」时视线要先跳到行中间。
    '.wbs-credit-line{display:flex;align-items:center;justify-content:flex-start;gap:10px;margin-bottom:5px;min-width:0}',
    '.wbs-credit-left{display:inline-flex;flex:0 0 auto;align-items:center;gap:4px;min-width:0;font-size:12px;line-height:1.35}',
    '.wbs-credit-total{display:inline-flex;align-items:center;gap:4px;color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-variant-numeric:tabular-nums}',
    '.wbs-credit-total b{font-weight:700}',
    '.wbs-credit-bar{display:flex;align-items:stretch;gap:2px;width:100%;height:5px;min-height:5px;border-radius:0;overflow:visible;background:color-mix(in srgb,var(--wb-bg-tertiary,#e8e8eb) 70%,transparent)}',
    '.wbs-credit-segment{position:relative;display:block;min-width:3px;height:5px;border-radius:0;background:#19191c;border:1px solid rgba(255,255,255,.16);cursor:default;transition:filter .15s,transform .15s}',
    '.wbs-credit-segment:first-child{border-radius:3px 0 0 3px}',
    '.wbs-credit-segment:last-child{border-radius:0 3px 3px 0}',
    '.wbs-credit-segment:first-child:last-child{border-radius:3px}',
    '.wbs-credit-segment:hover{z-index:3;filter:brightness(1.12);transform:scaleY(1.35)}',
    /* 积分越接近到期透明度越高，1 天内只保留很轻的颜色痕迹。 */
    // 保留浅色、深色、毛玻璃的积分配色；官方皮肤与其他接管主题跟随发送按钮。
    ':is(html[data-skin]:not([data-skin=""]):not([data-wbs-theme-id="dark"]):not([data-wbs-theme-id="nebula"]),html[data-wbs-theme-id]:not([data-wbs-theme-id="default"]):not([data-wbs-theme-id="dark"]):not([data-wbs-theme-id="nebula"])) :is(.wbs-root,.wbs-credit-summary-popover){--wbs-credit-theme-color:var(--wb-button-primary-bg)}',
    '.wbs-credit-segment,.wbs-credit-summary-fill{background:color-mix(in srgb,var(--wbs-credit-theme-color,var(--wbs-primary)) calc(var(--wbs-credit-alpha,1) * 100%),transparent);border-color:color-mix(in srgb,var(--wbs-credit-theme-color,var(--wbs-primary)) calc(var(--wbs-credit-alpha,1) * 100%),transparent)}',
    '.wbs-credit-empty{height:auto;min-height:0;padding:6px 0;border-radius:6px;background:color-mix(in srgb,var(--wb-bg-tertiary,#e8e8eb) 60%,transparent);color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;text-align:center}',
    '.wbs-credit-hint{color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;margin-top:2px;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-account-tags{display:inline-flex;align-items:center;gap:5px;min-width:0;flex:0 0 auto}',
    '.wbs-usage-tag{display:inline-flex;align-items:center;gap:4px;min-width:0;white-space:nowrap;color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-weight:400;font-variant-numeric:tabular-nums}',
    '.wbs-usage-tag svg{width:14px;height:14px;flex:0 0 14px}',
    '.wbs-usage-tag b{font-weight:700}',
    'html.cb-dark .wbs-usage-tag,html[data-theme="dark"] .wbs-usage-tag{color:var(--wb-color-text-primary,#f3f5fa)}',
    '.wbs-credit-icon{width:14px;height:14px;vertical-align:middle;flex-shrink:0}',
    '.wbs-credit-loading{color:var(--wb-icon-tertiary,#999);font-size:12px}',
    '.wbs-credit-na{color:var(--wb-icon-tertiary,#999);font-size:12px}',
    '.wbs-ck{font-size:11px;font-weight:600}',
    '.wbs-checkin-tag{display:inline-flex;align-items:center;gap:4px;height:22px;min-height:22px;box-sizing:border-box;padding:1px 7px;border:1px solid transparent;border-radius:999px;white-space:nowrap}',
    // 图标固定 11px；三种状态的文案铺在同一格里占位，标签宽度不随状态变化。
    '.wbs-checkin-ico{display:inline-flex;align-items:center;justify-content:center;width:11px;height:11px;flex:0 0 11px}.wbs-checkin-ico svg{display:block;width:11px;height:11px}.wbs-checkin-text{display:inline-grid;align-items:center;justify-items:center}.wbs-checkin-text>*{grid-area:1/1}.wbs-checkin-ghost{visibility:hidden;height:0;overflow:hidden;pointer-events:none}',
    '.wbs-checkin-tag.loading .wbs-checkin-ico svg{animation:wbs-daily-spin .72s linear infinite}',
    '.wbs-checkin-tag.pending,.wbs-checkin-tag.loading{background:var(--wb-bg-tertiary,#f0f0f0);color:var(--wb-icon-tertiary,#999)}',
    '.wbs-daily-rings,.wbs-checkin-tag.ok{--wbs-badge-bg:var(--wb-color-text-primary,#1f1f1f);--wbs-badge-fg:var(--wb-bg-popover,#fff);background:var(--wbs-badge-bg);border-color:transparent;color:var(--wbs-badge-fg);box-shadow:none}:is(.wbs-daily-rings,.wbs-daily-cat-status-icon){--wbs-liquid-fill:color-mix(in srgb,var(--wb-button-primary-bg) 55%,var(--wb-button-primary-fg));--wbs-liquid-bg:rgba(255,255,255,.14);--wbs-liquid-ink:#fff}.wbs-daily-rings .wbs-daily-streak-label.is-loading,.wbs-daily-rings .wbs-daily-streak-label.is-fail{color:inherit}.wbs-daily-rings:hover,.wbs-daily-rings[aria-expanded="true"]{background:color-mix(in srgb,var(--wbs-badge-bg) 84%,white);box-shadow:0 2px 8px rgba(0,0,0,.14)}',
    // Keep the theme hue, but lift dark fills above the empty gray vessel.
    '@supports (color:oklch(from black l c h)){:is(.wbs-daily-rings,.wbs-daily-cat-status-icon){--wbs-liquid-fill:oklch(from var(--wb-button-primary-bg) max(l,.62) c h / 1)}}',
    'html:not(.cb-dark):not([data-theme="dark"]):is([data-wbs-theme-id="default"],[data-wbs-theme-id$="-light"],:not([data-wbs-theme-id])) body:not([data-vscode-theme-name*="dark" i]) :is(.wbs-daily-rings,.wbs-daily-cat-status-icon){--wbs-liquid-fill:var(--wbs-credit-theme-color,var(--wbs-primary))}',
    // CodeBuddy's light panel must not inherit the host renderer's dark badge palette.
    '.wbs-panel-light :is(.wbs-daily-rings,.wbs-daily-cat-status-icon),[data-wbs-appearance="light"] :is(.wbs-daily-rings,.wbs-daily-cat-status-icon){--wbs-liquid-fill:var(--wbs-credit-theme-color,var(--wbs-primary))}',
    ':is(html.cb-dark,html[data-theme="dark"],html[data-wbs-theme-id="dark"],html[data-wbs-theme-id$="-dark"],html[data-wbs-theme-id="nebula"],body[data-vscode-theme-name*="dark" i]) .wbs-daily-rings:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)),:is(html.cb-dark,html[data-theme="dark"],html[data-wbs-theme-id="dark"],html[data-wbs-theme-id$="-dark"],html[data-wbs-theme-id="nebula"],body[data-vscode-theme-name*="dark" i]) .wbs-checkin-tag.ok:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)){--wbs-badge-bg:rgba(255,255,255,.085);--wbs-badge-fg:var(--wb-color-text-primary,#f6f5ff);background:var(--wbs-badge-bg);border:1px solid rgba(255,255,255,.12);color:var(--wbs-badge-fg);box-shadow:inset 0 1px 0 rgba(255,255,255,.08)}:is(html.cb-dark,html[data-theme="dark"],html[data-wbs-theme-id="dark"],html[data-wbs-theme-id$="-dark"],html[data-wbs-theme-id="nebula"],body[data-vscode-theme-name*="dark" i]) .wbs-daily-rings:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)){--wbs-liquid-bg:rgba(255,255,255,.12);--wbs-liquid-ink:#f6f5ff}:is(html.cb-dark,html[data-theme="dark"],html[data-wbs-theme-id="dark"],html[data-wbs-theme-id$="-dark"],html[data-wbs-theme-id="nebula"],body[data-vscode-theme-name*="dark" i]) .wbs-daily-rings:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)):hover,:is(html.cb-dark,html[data-theme="dark"],html[data-wbs-theme-id="dark"],html[data-wbs-theme-id$="-dark"],html[data-wbs-theme-id="nebula"],body[data-vscode-theme-name*="dark" i]) .wbs-daily-rings:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *))[aria-expanded="true"]{background:rgba(255,255,255,.14);box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 3px 10px rgba(0,0,0,.12)}',
    // Today's login controls the pill; Buddy travel independently controls the cat.
    '.wbs-root .wbs-daily-rings.is-login-today{--wbs-badge-bg:var(--wb-color-text-primary,#1f1f1f);--wbs-badge-fg:var(--wb-bg-popover,#fff);background:var(--wbs-badge-bg);color:var(--wbs-badge-fg);border-color:transparent;box-shadow:none}.wbs-root .wbs-daily-rings.is-login-today:hover,.wbs-root .wbs-daily-rings.is-login-today[aria-expanded="true"]{background:var(--wbs-badge-bg);box-shadow:none}',
    '.wbs-root .wbs-daily-rings:not(.is-login-today){--wbs-badge-bg:var(--wb-bg-tertiary,#f0f0f0);--wbs-badge-fg:var(--wb-icon-tertiary,#999);background:var(--wbs-badge-bg);color:var(--wbs-badge-fg);border-color:transparent;box-shadow:none}.wbs-root .wbs-daily-rings:not(.is-login-today):hover,.wbs-root .wbs-daily-rings:not(.is-login-today)[aria-expanded="true"]{background:var(--wbs-badge-bg);box-shadow:none}',
    '.wbs-root .wbs-daily-rings:focus-visible{outline:2px solid var(--wb-icon-secondary,#666);outline-offset:2px}',
    '.wbs-checkin-tag.fail{background:rgba(239,68,68,.1);color:#dc2626}',
    // 积分明细浮层：每段一行（来源 / 金额 / 剩余有效期），底部给合计。
    '.wbs-credit-detail-row{grid-template-columns:8px auto minmax(0,1fr) auto}.wbs-credit-detail-row>em{font-style:normal;color:var(--wb-color-text-secondary,#5f6368);font-size:10px;white-space:nowrap}.wbs-credit-detail-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px;padding-top:8px;border-top:1px solid var(--wb-border-subtle,rgba(20,24,32,.12));color:var(--wb-color-text-secondary,#5f6368);font-size:10px}.wbs-credit-detail-foot b{color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-weight:650;font-variant-numeric:tabular-nums}',
    '.wbs-model-rate-limit-slot{display:inline-flex;align-items:center;min-width:0}.wbs-model-rate-limit{appearance:none;-webkit-appearance:none;font:inherit;cursor:pointer;transition:background-color .15s,box-shadow .15s,color .15s}.wbs-model-rate-limit:hover,.wbs-model-rate-limit[aria-expanded="true"]{background:color-mix(in srgb,var(--wbs-badge-bg) 84%,white);box-shadow:0 2px 8px rgba(0,0,0,.14)}.wbs-model-rate-limit:focus-visible{outline:2px solid color-mix(in srgb,var(--wbs-badge-bg) 45%,transparent);outline-offset:2px}',
    '.wbs-status-popover.is-rate-limit{width:500px;max-width:calc(100vw - 16px);overflow-x:auto}.wbs-status-popover.is-rate-limit-summary{width:360px;max-width:calc(100vw - 16px);overflow-x:auto}.wbs-model-rate-limit-detail{grid-template-columns:8px auto minmax(0,1fr) auto auto;gap:7px}.wbs-model-rate-limit-detail b{white-space:nowrap;overflow-wrap:normal}.wbs-model-rate-limit-detail .wbs-model-rate-limit-model{text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-model-rate-limit-detail i.rate-limit{color:var(--wb-color-text-primary,#1f1f1f)}.wbs-model-rate-limit-account-group{padding:7px 0 2px;border-top:1px solid var(--wb-border-subtle,rgba(20,24,32,.1))}.wbs-model-rate-limit-account-group:first-of-type{padding-top:0;border-top:0}.wbs-model-rate-limit-account-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px 2px}.wbs-model-rate-limit-account-head strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.wbs-model-rate-limit-account-head span{flex:0 0 auto;color:var(--wb-icon-tertiary,#7c818b);font-size:10px;white-space:nowrap}.wbs-model-rate-limit-summary-row{display:flex;flex-direction:column;gap:4px;min-height:28px;margin-top:5px;padding:6px 8px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.1));border-radius:8px;background:color-mix(in srgb,var(--wb-bg-secondary,#f6f7f8) 72%,transparent)}.wbs-model-rate-limit-summary-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}.wbs-model-rate-limit-summary-head .wbs-model-rate-limit-model{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:650;text-align:left}.wbs-model-rate-limit-summary-head .wbs-model-rate-limit-kind{flex:0 0 auto;color:var(--wb-color-text-secondary,#5f6368);font-size:10px;white-space:nowrap}.wbs-model-rate-limit-summary-meta{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 6px;font-size:11px;line-height:1.4;color:var(--wb-color-text-secondary,#5f6368)}.wbs-model-rate-limit-summary-meta .wbs-model-rate-limit-reset-label{white-space:nowrap}.wbs-model-rate-limit-summary-meta .wbs-model-rate-limit-reset{margin-left:auto;min-width:0;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums;white-space:nowrap}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-model-rate-limit:hover,:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-model-rate-limit[aria-expanded="true"]{background:rgba(255,255,255,.14);box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 3px 10px rgba(0,0,0,.12)}',
    '.wbs-ck.pending{color:var(--wb-icon-tertiary,#999)}',
    '.wbs-ck.fail{color:#f53f3f}',
    /* 右侧操作图标按钮：更轻量 */
    '.wbs-ops{display:flex;flex-direction:row;gap:6px;flex-shrink:0;margin-left:4px}',
    // 非当前账号的操作行靠 hidden 收起，display:flex 压过 UA 规则会让它变成可聚焦的隐形按钮。
    '.wbs-ops[hidden]{display:none!important}',
    '.wbs-icon-btn{width:26px;height:26px;border-radius:7px;display:flex;align-items:center;justify-content:center;cursor:pointer;border:1px solid transparent;padding:0;transition:all .15s;background:var(--wb-bg-hover,#f7f8fa);color:var(--wb-icon-secondary,#555)}',
    '.wbs-icon-btn svg{width:16px;height:16px;flex-shrink:0}', // 图标保持 16x16
    /* 账号切换按钮（wbs-acc-switch，与开关 .wbs-switch 区分）：与删除按钮同尺寸同风格 */
    '.wbs-acc-switch:hover{background:var(--wb-bg-hover,#e8e9eb);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acc-switch.armed{background:var(--wb-button-primary-bg,#141416);color:var(--wb-button-primary-fg,#fff);border-color:var(--wb-button-primary-bg,#141416)}',
    /* 删除按钮：与切换按钮同风格（灰底图标），hover/armed 才显红 */
    '.wbs-del{background:var(--wb-bg-hover,#f7f8fa);color:var(--wb-icon-secondary,#555);border-color:transparent}',
    '.wbs-del:hover{background:#ffecec;color:#f53f3f;border-color:transparent}',
    '.wbs-del.armed{background:#f53f3f;color:#fff;border-color:#f53f3f}',
    '.wbs-icon-btn:disabled{opacity:.5;cursor:not-allowed}',
    /* 版本标签（昵称旁：个人版 / 企业名称）：低饱和浅灰，信息次要不抢眼；深色主题单独适配 */
    '.wbs-badge{display:inline-flex;align-items:center;font-size:10px;line-height:1;padding:2px 7px;border-radius:999px;flex-shrink:1;min-width:0;max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;background:var(--wb-bg-tertiary,#eef0f3);color:var(--wb-color-text-secondary,#5f6368);border:1px solid transparent}',
    'html.cb-dark .wbs-badge:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)),html[data-theme="dark"] .wbs-badge:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)){background:rgba(255,255,255,.07);color:rgba(235,236,240,.68);border-color:rgba(255,255,255,.08)}',
    /* 账号健康徽标：good/warn/bad 三态，低饱和底色，与版本标签同一视觉语言 */
    '.wbs-health-badge{display:inline-flex;align-items:center;flex:0 0 auto;font-size:10px;line-height:1;padding:2px 7px;border-radius:999px;font-weight:500;white-space:nowrap;border:1px solid transparent;background:var(--wb-bg-tertiary,#eef0f3);color:var(--wb-color-text-secondary,#5f6368)}',
    '.wbs-health-model-limit{cursor:pointer}',
    '.wbs-health-good{color:#1f7a45;background:rgba(52,168,83,.14);border-color:rgba(52,168,83,.22)}',
    '.wbs-health-warn{color:#9a5b00;background:rgba(255,176,58,.18);border-color:rgba(255,176,58,.26)}',
    '.wbs-health-bad{color:#a52828;background:rgba(239,98,98,.16);border-color:rgba(239,98,98,.24)}',
    'html.cb-dark .wbs-health-good:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)),html[data-theme="dark"] .wbs-health-good:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)){color:#7ad39a;background:rgba(52,168,83,.2);border-color:rgba(52,168,83,.3)}',
    'html.cb-dark .wbs-health-warn:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)),html[data-theme="dark"] .wbs-health-warn:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)){color:#e8b866;background:rgba(255,176,58,.2);border-color:rgba(255,176,58,.3)}',
    'html.cb-dark .wbs-health-bad:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)),html[data-theme="dark"] .wbs-health-bad:not(:where([data-wbs-appearance="light"] *,.wbs-panel-light *)){color:#f08a8a;background:rgba(239,98,98,.2);border-color:rgba(239,98,98,.3)}',
    /* 当前使用中角标：无底图形，颜色跟随昵称（text-primary），深色随变量自动适配 */
    '.wbs-empty{text-align:center;color:var(--wb-color-text-secondary,#666);padding:28px 12px;font-size:12px;line-height:1.6;overflow-wrap:anywhere;text-wrap:pretty}',
    /* 底部 */
    '.wbs-foot{padding:12px 14px;border-top:1px solid var(--wb-border-subtle,#f0f0f0);display:flex;flex-direction:column;gap:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 30%,transparent)}',
    '.wbs-logout-btn{width:100%;border:1px solid color-mix(in srgb,#f53f3f 35%,transparent);background:color-mix(in srgb,#f53f3f 8%,transparent);color:#f53f3f;border-radius:10px;padding:9px 10px;font-size:12px;cursor:pointer;transition:all .15s;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:6px}',
    '.wbs-logout-btn:hover{background:color-mix(in srgb,#f53f3f 14%,transparent)}',
    '.wbs-logout-btn.armed{background:#f53f3f;border-color:#f53f3f;color:#fff}',
    '.wbs-logout-btn:disabled{opacity:.5;cursor:not-allowed}',
    '.wbs-logout-btn svg{flex-shrink:0}',
    '.wbs-theme-row{display:flex;align-items:center;gap:8px}',
    '.wbs-theme-label{font-size:12px;color:var(--wb-icon-tertiary,#888);flex-shrink:0;font-weight:500}',
    '.wbs-theme-select{flex:1;min-width:0;padding:7px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;outline:none;cursor:pointer;transition:border-color .15s}',
    '.wbs-theme-select:focus{border-color:var(--wb-border-strong,#bbb)}',
    '.wbs-theme-upload{flex-shrink:0;padding:7px 12px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-icon-secondary,#555);font-size:12px;cursor:pointer;line-height:1;transition:all .15s}',
    '.wbs-theme-upload:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);border-color:var(--wb-border-strong,#bbb)}',
    /* 决策弹窗开关（iOS 风格 switch，跟随主题按钮色） */
    '.wbs-ask-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}',
    '.wbs-panel-row{display:flex;flex-direction:column;gap:6px;margin-top:10px}',
    '.wbs-panel-row>.wbs-ask-label{font-weight:500}',
    '.wbs-panel-row .wbs-theme-seg{width:100%;flex-wrap:wrap}',
    // 显示内容：左右两个框。左边框是「显示」中的模块，右边框是「隐藏」的；
    // 点左边任意一项收进右边，点右边装回左边（不是每行各挂一枚开关）。
    '.wbs-usage-transfer{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:6px}',
    '.wbs-usage-transfer-col{display:flex;flex-direction:column;gap:4px;min-width:0;box-sizing:border-box;padding:6px;border:1px solid var(--wb-border-subtle,#ececf0);border-radius:10px;background:var(--wb-bg-secondary,#f6f7f9)}',
    '.wbs-usage-transfer-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:0 2px;color:var(--wb-color-text-secondary,#5f6368);font-size:11px;font-weight:600;line-height:1.4}',
    '.wbs-usage-transfer-body{display:flex;flex-direction:column;gap:3px;min-height:24px}',
    '.wbs-usage-transfer-item{display:flex;align-items:center;gap:6px;width:100%;min-width:0;margin:0;padding:4px 7px;border:0;border-radius:7px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:11px;line-height:1.35;text-align:left;cursor:pointer;transition:background .14s ease,color .14s ease,box-shadow .14s ease}',
    '.wbs-usage-transfer-item:hover{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wbs-theme-accent,#8b5cf6) 34%,transparent)}',
    '.wbs-usage-transfer-item:focus-visible{outline:2px solid color-mix(in srgb,var(--wbs-theme-accent,#8b5cf6) 55%,transparent);outline-offset:1px}',
    '.wbs-usage-transfer-item-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-usage-transfer-item-dot{flex:0 0 5px;width:5px;height:5px;border-radius:50%;opacity:.9}',
    '[data-usage-transfer="off"] .wbs-usage-transfer-item{background:transparent;color:var(--wb-icon-tertiary,#8b9099);box-shadow:inset 0 0 0 1px var(--wb-border-subtle,#e8eaee)}',
    '[data-usage-transfer="off"] .wbs-usage-transfer-item:hover{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-usage-transfer-empty{padding:2px 7px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}',
    // 打开方式复用「悬浮机器人」外观那套 chip 分段控件，只把外边距归零贴到行尾。
    '.wbs-usage-mode-seg{flex:0 0 auto;margin:0;padding:2px;gap:2px}',
    '.wbs-usage-mode-seg .wbs-theme-opt{padding:4px 10px}',
    // 胶囊样式选择：每项带一枚缩略胶囊，预览该配色的填充与手柄。
    '.wbs-usage-style-block{margin-top:10px}',
    '.wbs-style-options{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-top:6px}',
    '.wbs-style-options button{display:inline-flex;align-items:center;gap:6px;min-width:0;padding:5px 8px;border:1px solid var(--wb-border-subtle,#e8eaee);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px;line-height:1.4;cursor:pointer;transition:border-color .15s ease,box-shadow .15s ease}',
    '.wbs-style-options button:hover{border-color:color-mix(in srgb,#8b5cf6 45%,transparent)}',
    '.wbs-style-options button.is-active{border-color:color-mix(in srgb,#8b5cf6 72%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,#8b5cf6 42%,transparent)}',
    '.wbs-style-options button:focus-visible{outline:2px solid color-mix(in srgb,#8b5cf6 55%,transparent);outline-offset:1px}',
    '.wbs-style-options button span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-style-swatch{position:relative;flex:0 0 26px;width:26px;height:10px;border-radius:999px;background:linear-gradient(90deg,#4c1d95 0%,#7c3aed 46%,#c084fc 100%);box-shadow:inset 0 0 0 1px rgba(255,255,255,.2)}',
    '.wbs-style-swatch::after{content:"";position:absolute;right:0;top:50%;width:10px;height:10px;margin-top:-5px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25)}',
    '.wbs-style-swatch.is-gemini{background:linear-gradient(90deg,#3b2b4a 0%,#81509e 52%,#b49acc 100%)}',
    '.wbs-style-swatch.is-claude{background:linear-gradient(90deg,#3f2a21 0%,#d97757 58%,#e0a984 100%)}',
    '.wbs-style-swatch.is-deepseek{background:linear-gradient(90deg,#233650 0%,#4a6b9c 56%,#8fa9cf 100%)}',
    '.wbs-style-swatch.is-kimi{background:linear-gradient(90deg,#0f0f0f 0%,#3f3f46 58%,#d4d4d8 100%)}',
    '.wbs-style-swatch.is-minimax{background:linear-gradient(90deg,#5c2f39 0%,#a85664 56%,#d99aa4 100%)}',
    // 小窗设置模式：齿轮入口、提示条、模块抓手、置灰与拖动态。
    '.wbs-session-usage-config{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--wbs-usage-text-secondary);cursor:pointer;transition:background-color .15s ease,color .15s ease}',
    '.wbs-session-usage-config:hover{background:color-mix(in srgb,var(--wbs-usage-text,#1f1f1f) 8%,transparent);color:var(--wbs-usage-text)}',
    '.wbs-session-usage-config[aria-pressed="true"]{background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 16%,transparent);color:var(--wbs-usage-accent,#8b5cf6)}',
    '.wbs-usage-config-bar{display:flex;align-items:center;gap:7px;margin:0 0 10px;padding:8px 10px;border-radius:var(--wbs-usage-radius-inner);border:1px solid color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 28%,transparent);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 7%,transparent);font-size:12px;line-height:1.4;color:var(--wbs-usage-text-secondary)}',
    '.wbs-usage-config-bar[hidden]{display:none}',
    '.wbs-usage-config-text{flex:1 1 auto;min-width:0;font-weight:500}',
    // 抓手已去掉：设置模式下整块模块都能拖，不再为抓手预留左侧空槽。
    '.is-configuring [data-usage-module]{outline:1px dashed color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 26%,transparent);outline-offset:2px;border-radius:10px;cursor:grab;touch-action:none}',
    '.is-configuring [data-usage-module].is-dragging{opacity:.72;outline-color:var(--wbs-usage-accent,#8b5cf6)}',
    '.is-configuring .wbs-usage-tile{cursor:pointer;touch-action:none}',
    '.wbs-usage-tile.is-off{opacity:.42;border-style:dashed;filter:grayscale(.7)}',
    '.wbs-usage-tile.is-dragging{opacity:.85;box-shadow:0 10px 24px rgba(0,0,0,.18);transform:scale(1.02);z-index:3}',
    '.is-configuring .wbs-usage-tile:hover{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 45%,transparent)}',
    '.wbs-usage-slider-config{position:fixed;-webkit-app-region:no-drag;app-region:no-drag;z-index:2147483001;box-sizing:border-box;max-width:calc(100vw - 24px);padding:12px;border:1px solid color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 24%,var(--wbs-usage-border,#e5e7eb));border-radius:14px;background:linear-gradient(180deg,color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 7%,var(--wbs-usage-surface,#fff)),var(--wbs-usage-surface,#fff) 46%);color:var(--wbs-usage-text,#1f1f1f);box-shadow:var(--wbs-usage-shadow-panel,0 18px 40px rgba(0,0,0,.24)),0 0 0 1px color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 8%,transparent);font:inherit}',
    '.wbs-usage-slider-config[hidden]{display:none}',
    '.wbs-usage-slider-config-title{font-size:12px;font-weight:600;color:var(--wbs-usage-text,#1f1f1f);display:inline-flex;align-items:center;gap:6px}',
    '.wbs-usage-slider-config-title::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--wbs-usage-accent,#8b5cf6);box-shadow:0 0 0 3px color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 16%,transparent)}',
    '.wbs-style-swatch.is-off{background:repeating-linear-gradient(135deg,#c7c9d1 0 4px,#e5e7eb 4px 8px)}',
    // 拖拽视觉：源位置虚线、目标虚线高亮、幽灵块跟手。
    '.wbs-usage-tile.is-drag-source{opacity:.3;border-style:dashed;filter:grayscale(.5)}',
    '.wbs-usage-tile.is-drop-target{outline:2px dashed var(--wbs-usage-accent,#8b5cf6);outline-offset:2px;background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 10%,transparent)}',
    '[data-usage-module].is-drag-source{opacity:.35}',
    '[data-usage-module].is-drop-target{outline:2px dashed var(--wbs-usage-accent,#8b5cf6);outline-offset:2px}',
    '.wbs-usage-drag-ghost{position:fixed;z-index:2147483000;pointer-events:none;margin:0!important;opacity:.96;transform:rotate(-1.2deg) scale(1.03);border:1px solid var(--wbs-usage-accent,#8b5cf6);border-radius:12px;box-shadow:0 18px 40px rgba(0,0,0,.28);overflow:hidden;transition:none}',
    '.wbs-usage-module-ghost{padding:4px 0;background:var(--wbs-usage-surface,#fff)}',
    // 设置模式下被隐藏的滑条仍然可点：整体降透明度并轻度去色，特效保留便于辨认样式。
    '.is-off-slider{opacity:.55;filter:grayscale(.35)}',
    // 滑条样式面板：名字在上、完整胶囊居中、样式标签排在底部。
    '.wbs-usage-slider-config-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 14%,transparent)}',
    '.wbs-usage-slider-config-close{width:22px;height:22px;border:0;border-radius:6px;background:transparent;color:var(--wbs-usage-text-secondary,#5f6368);font-size:14px;line-height:1;cursor:pointer}',
    '.wbs-usage-slider-config-close:hover{background:color-mix(in srgb,var(--wbs-usage-text,#1f1f1f) 8%,transparent)}',
    // 样式列表：每一项本身就是一条完整胶囊，名称在上、纹理标签在右。
    '.wbs-usage-slider-config-list{display:flex;flex-direction:column;gap:4px;max-height:min(64vh,520px);overflow-y:auto;overscroll-behavior:contain;padding-right:2px}',
    '.wbs-usage-slider-config-item{display:flex;flex-direction:column;gap:4px;width:100%;padding:7px 8px;border:1px solid transparent;border-radius:11px;background:transparent;text-align:left;font:inherit;cursor:pointer;transition:background-color .12s ease,border-color .12s ease,box-shadow .12s ease}',
    '.wbs-usage-slider-config-item:hover{background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 7%,transparent)}',
    '.wbs-usage-slider-config-item.is-active{background:var(--wbs-usage-accent-soft,rgba(139,92,246,.12));border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 42%,transparent);box-shadow:0 4px 14px color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 16%,transparent)}',
    '.wbs-usage-slider-item-head{display:flex;align-items:center;gap:6px;min-width:0}',
    '.wbs-usage-slider-item-name{font-size:12px;font-weight:600;color:var(--wbs-usage-text,#1f1f1f);line-height:1.4}',
    '.wbs-usage-slider-item-check{margin-left:auto;font-style:normal;font-size:12px;font-weight:700;color:var(--wbs-usage-accent,#8b5cf6);opacity:0;transition:opacity .12s ease}',
    '.wbs-usage-slider-config-item.is-active .wbs-usage-slider-item-check{opacity:1}',
    '.wbs-usage-slider-item-capsule{border-radius:inherit}',
    '.wbs-usage-slider-item-fill{pointer-events:none}',
    '.wbs-usage-slider-item-knob{pointer-events:none}',
    '.wbs-usage-slider-item-sheen{pointer-events:none}',
    '.wbs-usage-slider-item-dots{position:absolute;inset:0;pointer-events:none}',
    '.wbs-usage-slider-item-dot{position:absolute;width:2px;height:2px;border-radius:50%;background:rgba(255,255,255,.92);box-shadow:0 0 4px rgba(255,255,255,.7)}',
    '.wbs-usage-slider-config-item.is-gemini .wbs-usage-slider-item-sheen{animation:wbs-usage-preview-breathe 3.2s ease-in-out infinite}',
    '.wbs-usage-slider-config-item.is-claude .wbs-usage-slider-item-capsule{box-shadow:inset 0 0 12px rgba(255,196,150,.45)}',
    '.wbs-usage-slider-config-item.is-deepseek .wbs-usage-slider-item-capsule{box-shadow:inset 0 0 14px rgba(77,107,254,.35)}',
    '.wbs-usage-slider-config-item.is-kimi .wbs-usage-slider-item-dots{background:repeating-linear-gradient(90deg,rgba(255,255,255,.20) 0 1px,transparent 1px 4px);opacity:.55}',
    '.wbs-usage-slider-config-item.is-kimi .wbs-usage-slider-item-dot{display:none}',
    '.wbs-usage-slider-config-item.is-minimax .wbs-usage-slider-item-capsule{box-shadow:inset 0 0 14px rgba(233,122,78,.30)}',
    '.wbs-usage-slider-config-item.is-minimax .wbs-usage-slider-item-sheen{animation:wbs-usage-preview-breathe 3.2s ease-in-out infinite}',
    '@keyframes wbs-item-sheen{0%{transform:translateX(-36%)}60%,100%{transform:translateX(120%)}}',
    // 钉住状态只换颜色与底色，不再旋转图钉：rotate(45deg) 绕 14px 盒中心转，
    // 图钉本身的重心偏低，转完会明显偏出按钮中心，三个图标看着就不齐。
    '.wbs-session-usage-pin svg{transition:color .18s ease,fill .18s ease}',
    '.wbs-session-usage-pin[aria-pressed="true"] svg{transform:none}',
    // 瓦片精致化：数值层级更清楚，标签更轻。
    '.wbs-usage-tile{padding:9px 10px;border-radius:12px;border:1px solid color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 12%,transparent);background:linear-gradient(180deg,color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 9%,var(--wbs-usage-surface,#fff)),var(--wbs-usage-surface,#fff) 72%)}',
    '.wbs-usage-tile-label{font-size:11px;letter-spacing:.2px;opacity:.72}',
    '.wbs-usage-tile-value{font-size:13px;font-weight:650;letter-spacing:-.2px;font-variant-numeric:tabular-nums}',
    // 模型明细：表头做成轻底色，正文行距与数值对齐统一。
    '.wbs-session-usage-detail-head{padding:7px 10px;font-size:11px;font-weight:600;letter-spacing:.3px;color:var(--wbs-usage-text-secondary);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 8%,transparent);border:1px solid var(--wbs-usage-border-subtle);border-bottom:0;border-radius:10px 10px 0 0}',
    '.wbs-session-usage-detail-body{padding:0 10px;border:1px solid var(--wbs-usage-border-subtle);border-top:0;border-radius:0 0 10px 10px}',
    // 胶囊增强：轨道高光、满档发光、低档也有清楚的填充边缘。
    '.wbs-session-usage-slider-track::after{content:"";position:absolute;inset:0;border-radius:inherit;background:linear-gradient(180deg,rgba(255,255,255,.34),rgba(255,255,255,0) 46%);pointer-events:none}',
    '.wbs-session-usage-slider.is-max .wbs-session-usage-slider-track{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 55%,transparent),0 0 14px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 32%,transparent)}',
    '.wbs-session-usage-slider.is-max .wbs-session-usage-slider-knob{box-shadow:0 0 0 3px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 26%,transparent),0 2px 6px rgba(0,0,0,.3)}',
    '.wbs-session-usage-slider.is-max .wbs-session-usage-slider-value{text-shadow:0 0 10px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 55%,transparent)}',
    // 提交超限时的控件错误态：轨道描边与数值转红，1.6 秒后由脚本撤掉。
    '.wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-track{box-shadow:inset 0 0 0 1px rgba(239,98,98,.65),0 0 12px rgba(239,98,98,.28)}',
    '.wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-value{color:#c23434}',
    'html.cb-dark .wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-value,html[data-theme="dark"] .wbs-session-usage-slider.is-overflow .wbs-session-usage-slider-value{color:#f08a8a}',
    // 满档粒子层：移植 dsh-reasoning-glow（MIT，Copyright (c) 2026 The dsh-reasoning-glow authors）。
    '.wbs-session-usage-slider-sparks{position:absolute;inset:0;border-radius:inherit;overflow:hidden;opacity:0;transition:opacity .3s ease;pointer-events:none}',
    // 整层呼吸一次，取代 18 颗粒子各跑一个无限上浮：粒子数 × 每帧重绘，
    // 满档时光这一层就能把主线程占满，而肉眼看到的就是「一层星尘在呼吸」。
    '.wbs-session-usage-slider.is-max .wbs-session-usage-slider-sparks{opacity:1;animation:wbs-slider-spark-field 4.8s ease-in-out infinite}',
    '.wbs-session-usage-slider-spark{position:absolute;border-radius:50%;background:rgba(255,255,255,.95);box-shadow:0 0 5px rgba(255,255,255,.6);opacity:var(--wbs-spark-b,.55)}',
    '@keyframes wbs-slider-spark-field{0%,100%{opacity:.64;transform:translate3d(0,1.5px,0)}50%{opacity:1;transform:translate3d(0,-2.5px,0)}}',
    // 满档填充换成多段渐变，从“进度条”变成“能量槽”。
    '.wbs-session-usage-slider.is-max .wbs-session-usage-slider-fill{background:var(--wbs-slider-max-fill,linear-gradient(94deg,#7ca4ff 0%,#93a2ff 12%,#a2a6ff 24%,#aba8ff 34%,#b2a3fe 45%,#af99fe 56%,#9766e4 68%,#8a5ad8 78%,#714dc7 90%,#6752c9 100%))}',
    // 低档也有末端辉光，不是一块死色。
    '.wbs-session-usage-slider.is-charged:not(.is-max) .wbs-session-usage-slider-fill{box-shadow:0 0 8px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 45%,transparent)}',
    // 手柄改成白色径向球 + 双层投影，拖动时轻微放大。
    '.wbs-session-usage-slider-knob{background:radial-gradient(circle closest-side,#fff 0 97%,rgba(255,255,255,0) 100%);filter:drop-shadow(0 1px 1.5px rgba(10,20,40,.25)) drop-shadow(0 4px 10px rgba(10,20,40,.18))}',
    '.wbs-session-usage-slider-track.is-dragging .wbs-session-usage-slider-knob{transform:scale(1.06)}',
    // 各主题的满档渐变：同一个能量槽口径，只换配色。
    // 紧凑密度：缩减留白与字号，但保留明确的信息层级和可点击区域。
    '.wbs-session-usage-detail-title-row{padding-bottom:8px;border-bottom:1px solid var(--wbs-usage-border-subtle)}',
    '.wbs-session-usage-detail-title{font-size:13px;font-weight:650;letter-spacing:-.1px}',
    '.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy{flex-basis:26px;width:26px;height:26px;border-radius:7px}',
    '.wbs-session-usage-config svg,.wbs-session-usage-pin svg,.wbs-session-usage-copy svg{width:13px;height:13px}',
    '.wbs-usage-config-bar{flex-wrap:wrap;gap:3px 7px;margin-bottom:8px;padding:6px 8px;border-radius:8px;font-size:11px}',
    '.wbs-session-usage-hero{margin-top:8px}',
    '.wbs-session-usage-hero-label{font-size:11px;line-height:1.3}',
    '.wbs-session-usage-hero-pct-roll{font-size:22px;line-height:1;letter-spacing:.03em}',
    '.wbs-session-usage-hero-breakdown{margin-top:2px}',
    '.wbs-session-usage-hero-bar{min-height:var(--wbs-usage-tank-h)}',
    '.wbs-session-usage-model{gap:8px;margin-top:8px;padding:8px 10px;border-radius:var(--wbs-usage-radius-inner)}',
    '.wbs-session-usage-model-label{font-size:12px}',
    '.wbs-session-usage-model-trigger{height:26px;border-radius:7px;font-size:12px}',
    '.wbs-session-usage-controls{gap:10px;margin-top:8px;padding:8px 10px;border-radius:var(--wbs-usage-radius-inner)}',
    '.wbs-session-usage-slider{gap:4px}',
    '.wbs-session-usage-slider-head{min-height:16px}',
    '.wbs-session-usage-slider-title,.wbs-session-usage-slider-value{font-size:11px;line-height:1.3}',
    '.wbs-session-usage-slider-title::before{width:4px;height:4px;box-shadow:0 0 0 2px color-mix(in srgb,var(--wbs-slider-color,#8b5cf6) 14%,transparent)}',
    // 钉住只是常显，不是置顶：但仍必须压在宿主顶栏之上，否则小窗顶端会被
    // 标题栏与窗口按钮盖住。宿主 #workbuddy-menubar-container 为 10000，这里用
    // 与小窗基础层相同的 2147483000：高于宿主，又低于本面板与滑条/网格/模型菜单。
    '.wbs-session-usage-popover.is-pinned{z-index:2147483000;border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 42%,var(--wbs-usage-border));box-shadow:0 0 0 1px color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 10%,transparent),var(--wbs-usage-shadow-panel)}',
    // WorkDaddy 主面板根（.wbs-root 内含机器人按钮与机器人点开的面板）必须始终压在小窗之上：
    // 小窗 data-wbs-profile 规则降到 9999 后，若把根也降到 9998，机器人面板会被小窗盖住。
    // 菜单栏避让靠 nativeTitlebarInset() 的几何安全区（小窗/机器人停在菜单栏 30px 下方），
    // 不再把整棵根节点层级降到宿主菜单栏之下。
    '.wbs-root[data-wbs-profile^="workbuddy-"]{z-index:2147483647}',
    '.wbs-session-usage-popover[data-wbs-profile^="workbuddy-"],.wbs-session-usage-popover.is-pinned[data-wbs-profile^="workbuddy-"]{z-index:9999}',
    '.wbs-session-usage-popover.is-configuring{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 52%,var(--wbs-usage-border))}',
    // 设置预览与正式胶囊使用同一套类名、尺寸、分层、主题手柄和关键帧。
    '.wbs-usage-slider-config{padding:10px;border-radius:14px}',
    '.wbs-usage-slider-config-head{margin-bottom:6px;padding-bottom:6px}',
    '.wbs-usage-slider-config-list{gap:3px}',
    '.wbs-usage-slider-config-item{gap:3px;padding:6px 7px;border-radius:9px}',
    '.wbs-usage-slider-item-head{line-height:1.3}',
    '.wbs-usage-slider-item-name{font-size:11px}',
    '.wbs-usage-slider-item-slider{display:block;width:100%}',
    '.wbs-usage-slider-item-slider .wbs-session-usage-slider-track{height:24px;cursor:inherit}',
    '.wbs-usage-slider-item-slider .wbs-session-usage-slider-star-dot{background:var(--wbs-preview-star,#fff);box-shadow:0 0 5px var(--wbs-preview-star,#fff)}',
    '.wbs-usage-slider-item-slider .wbs-session-usage-slider-energy{animation:none}',
    '@keyframes wbs-usage-preview-breathe{0%,100%{filter:brightness(1)}50%{filter:brightness(1.16)}}',
    // ChatGPT 这套：精密、直角、扫描线，整窗采用更紧的几何与等宽数字。
    '.wbs-session-usage-popover[data-usage-slider-style="codex"]{--wbs-usage-radius-panel:12px;--wbs-usage-radius-inner:7px}',
    '.wbs-session-usage-popover[data-usage-slider-style="codex"] .wbs-session-usage-hero-pct-roll,.wbs-session-usage-popover[data-usage-slider-style="codex"] .wbs-session-usage-slider-value{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:0}',
    // ChatGPT 这套不再叠扫描线：1px 横纹放在 24px 胶囊上只像脏点，星光与极光已经够用。
    // ChatGPT 这套也保留星尘：各套主题现在共用同一套「填充 + 流星光」语言，
    // 差异只在颜色与几何，不再靠删掉整层效果制造所谓“风格”。
    // Gemini：紫色光束、星形手柄与流动光带。
    '.wbs-session-usage-popover[data-usage-slider-style="gemini"]{--wbs-usage-radius-panel:18px;--wbs-usage-radius-inner:12px}',
    // 大数字用同色系实心紫：渐变文字靠祖先的 background-clip:text 遮罩，而滚字要把数字层
    // 上下位移（transform 会自成图层），遮罩不覆盖这类后代，数字会整段消失，只剩百分号。
    '.wbs-session-usage-popover[data-usage-slider-style="gemini"] .wbs-session-usage-hero-pct-roll{color:#b49acc}',
    // Claude：暖陶色、纸感圆角与衬线数字，去掉科技噪点。
    '.wbs-session-usage-popover[data-usage-slider-style="claude"]{--wbs-usage-radius-panel:14px;--wbs-usage-radius-inner:10px}',
    // Claude 保留能量层与星尘，只把色调压暖；「去掉噪点」不再靠删效果实现。
    // DeepSeek：品牌蓝、星云纵深与柔和白色光点。
    '.wbs-session-usage-popover[data-usage-slider-style="deepseek"]{--wbs-usage-radius-panel:16px;--wbs-usage-radius-inner:11px}',
    // Kimi：银灰极简、环形手柄与克制的顶部光带。
    '.wbs-session-usage-popover[data-usage-slider-style="kimi"]{--wbs-usage-radius-panel:18px;--wbs-usage-radius-inner:12px}',
    // MiniMax：玫红到橙的品牌渐变，纸面留白配更软的大圆角。
    '.wbs-session-usage-popover[data-usage-slider-style="minimax"]{--wbs-usage-radius-panel:20px;--wbs-usage-radius-inner:13px}',
    ':is(html[data-wbs-usage-motion="off"],html[data-wbs-lite="1"]) :is(.wbs-usage-slider-item-slider .wbs-session-usage-slider-energy,.wbs-session-usage-slider-knob){animation:none}',
    '@media (prefers-reduced-motion:reduce){.wbs-usage-slider-item-slider .wbs-session-usage-slider-energy,.wbs-session-usage-slider-knob{animation:none}}',
    // 消息指标进一步收紧为轻量摘要卡，不抢占回答正文。
    '.wbs-message-usage{max-width:560px;margin:8px 0 2px;padding:8px 10px 9px;border-radius:10px;font-size:11px;line-height:1.4}',
    '.wbs-message-usage-head{margin-bottom:2px}',
    '.wbs-message-usage-title{font-size:11px}',
    '.wbs-message-usage-model{padding:1px 7px;font-size:10px}',
    '.wbs-message-usage-line{gap:6px 10px;margin-top:4px}',
    '.wbs-message-usage-stat{flex-basis:72px;gap:1px}',
    '.wbs-message-usage-stat-label{font-size:11px;line-height:1.3}',
    '.wbs-message-usage-stat-value{font-size:13px;line-height:1.25}',
    '.wbs-message-usage-session{gap:0;margin-top:6px;padding-top:6px}',
    '.wbs-message-usage-subhead{font-size:12px}',
    '.wbs-message-usage-models{margin-top:6px;border-radius:7px}',
    // 每条回答末尾的本轮指标卡：单行指标、紧凑内边距，只做信息补充；
    // 颜色明暗两套写死，宿主浅色/深色切换时跟着走。
    '.wbs-message-usage{--wbs-message-accent:#4d6bfe;--wbs-message-muted:#667085;--wbs-message-ink:color-mix(in srgb,var(--wbs-message-accent) 74%,#000);max-width:640px;margin:12px 0 4px;padding:11px 13px 12px;border:1px solid color-mix(in srgb,var(--wbs-message-accent) 16%,rgba(15,23,42,.12));border-radius:12px;background:linear-gradient(135deg,color-mix(in srgb,var(--wbs-message-accent) 6%,transparent),transparent 58%),rgba(255,255,255,.94);color:#1f2329;font-size:12px;line-height:1.5;box-sizing:border-box}',
    '.wbs-message-usage *{box-sizing:border-box}',
    '.wbs-message-usage-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px}',
    '.wbs-message-usage-title{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;font-weight:650;letter-spacing:.01em}',
    '.wbs-message-usage-dot{width:5px;height:5px;border-radius:50%;background:var(--wbs-message-accent);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--wbs-message-accent) 16%,transparent);flex:0 0 auto}',
    '.wbs-message-usage-model{max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--wbs-message-accent) 10%,transparent);color:var(--wbs-message-ink,var(--wbs-message-accent));font-size:12px;font-weight:500}',
    '.wbs-message-usage-line{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px 12px;min-width:0;margin-top:6px}',
    '.wbs-message-usage-stat{display:inline-flex;flex:1 1 84px;flex-direction:column;align-items:flex-start;gap:2px;min-width:0;white-space:nowrap}',
    '.wbs-message-usage-stat-label{font-size:11px;line-height:1.3;color:var(--wbs-message-muted)}',
    '.wbs-message-usage-stat-value{max-width:100%;overflow:hidden;text-overflow:ellipsis;font-size:13px;line-height:1.25;font-weight:650;letter-spacing:-.01em;font-variant-numeric:tabular-nums;color:var(--wbs-message-ink,var(--wbs-message-accent))}',
    '.wbs-message-usage-session{display:grid;grid-template-columns:minmax(0,1fr);gap:0;margin-top:9px;padding-top:8px;border-top:1px solid color-mix(in srgb,var(--wbs-message-accent) 14%,rgba(15,23,42,.08))}',
    '.wbs-message-usage-subhead{font-size:12px;font-weight:650;color:var(--wbs-message-muted)}',
    '.wbs-message-usage-session .wbs-message-usage-stat-value{color:color-mix(in srgb,var(--wbs-message-ink,var(--wbs-message-accent)) 72%,transparent)}',
    '.wbs-message-usage-models{grid-column:1/-1;margin-top:9px;border:1px solid color-mix(in srgb,var(--wbs-message-accent) 12%,rgba(15,23,42,.1));border-radius:9px;overflow:hidden;container-type:inline-size}',
    '.wbs-message-usage-model-row{display:grid;grid-template-columns:18px minmax(0,1fr) 50px 64px 54px;align-items:center;column-gap:10px;row-gap:3px;min-height:30px;padding:5px 10px 6px;font-size:11px;line-height:1.45}',
    '.wbs-message-usage-model-row+.wbs-message-usage-model-row{border-top:1px solid color-mix(in srgb,var(--wbs-message-accent) 8%,rgba(15,23,42,.07))}',
    '.wbs-message-usage-model-head{min-height:26px;padding:0 10px;font-size:10px;letter-spacing:.02em;background:color-mix(in srgb,var(--wbs-message-accent) 6%,rgba(15,23,42,.03));color:var(--wbs-message-muted);font-weight:600}',
    '.wbs-message-usage-model-cell{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-message-usage-model-num{text-align:right;font-size:11px;line-height:1.45;font-variant-numeric:tabular-nums}',
    'html.cb-dark .wbs-message-usage,html[data-theme="dark"] .wbs-message-usage,body[data-vscode-theme-name*="dark" i] .wbs-message-usage{--wbs-message-muted:#a8adb7;--wbs-message-ink:var(--wbs-message-accent);color:#f2f3f5;border-color:color-mix(in srgb,var(--wbs-message-accent) 24%,rgba(255,255,255,.12));background:linear-gradient(135deg,color-mix(in srgb,var(--wbs-message-accent) 8%,transparent),transparent 62%),rgba(32,33,38,.94)}',
    'html.cb-dark .wbs-message-usage-stat-label,html[data-theme="dark"] .wbs-message-usage-stat-label,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-stat-label,html.cb-dark .wbs-message-usage-subhead,html[data-theme="dark"] .wbs-message-usage-subhead,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-subhead,html.cb-dark .wbs-message-usage-model-head,html[data-theme="dark"] .wbs-message-usage-model-head,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-model-head{color:rgba(235,236,240,.66)}',
    'html.cb-dark .wbs-message-usage-session,html[data-theme="dark"] .wbs-message-usage-session,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-session{border-top-color:color-mix(in srgb,var(--wbs-message-accent) 18%,rgba(255,255,255,.08))}',
    'html.cb-dark .wbs-message-usage-models,html[data-theme="dark"] .wbs-message-usage-models,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-models{border-color:color-mix(in srgb,var(--wbs-message-accent) 16%,rgba(255,255,255,.1))}',
    'html.cb-dark .wbs-message-usage-model-row+.wbs-message-usage-model-row,html[data-theme="dark"] .wbs-message-usage-model-row+.wbs-message-usage-model-row,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-model-row+.wbs-message-usage-model-row{border-top-color:color-mix(in srgb,var(--wbs-message-accent) 12%,rgba(255,255,255,.08))}',
    'html.cb-dark .wbs-message-usage-model-head,html[data-theme="dark"] .wbs-message-usage-model-head,body[data-vscode-theme-name*="dark" i] .wbs-message-usage-model-head{background:color-mix(in srgb,var(--wbs-message-accent) 8%,rgba(255,255,255,.05))}',
    // 小窗里的模型选择：原生 select 保证在 Electron 里稳定可用，只重绘外观。
    '.wbs-session-usage-model{display:flex;align-items:center;gap:8px;margin-top:8px;padding:8px 10px;border:1px solid var(--wbs-usage-border-subtle);border-radius:var(--wbs-usage-radius-inner);background:var(--wbs-usage-surface-raised)}',
    // display:flex 会压过 UA 的 [hidden]{display:none}：「显示内容」关掉模型选择后
    // 节点上确实写了 hidden，但整行照旧在——必须显式补一条更高特异性的规则。
    '.wbs-session-usage-popover .wbs-session-usage-model[hidden]{display:none}',
    '.wbs-session-usage-model-label{flex:0 0 auto;font-size:12px;color:var(--wbs-usage-text-secondary)}',
    '.wbs-session-usage-model-field{position:relative;flex:1 1 auto;min-width:0}',
    // 自绘模型触发条：与滑条同宽，名称过长省略，右侧固定小箭头。
    // 模型行悬浮展开：触发区没有按钮外观（无边框/底色/箭头），列表挂 body 作为浮层出现。
    '.wbs-session-usage-model-trigger{display:flex;align-items:center;width:100%;height:auto;min-height:19px;padding:0;border:0;border-radius:0;background:transparent;color:var(--wbs-usage-text);font:inherit;font-size:12px;line-height:1.4;text-align:left;cursor:default;overflow:hidden}',
    '.wbs-session-usage-model-trigger:hover,.wbs-session-usage-model-trigger[aria-expanded="true"]{border-color:transparent;background:transparent;box-shadow:none}',
    '.wbs-session-usage-model-trigger:focus-visible{outline:2px solid var(--wbs-usage-accent);outline-offset:2px}',
    '.wbs-session-usage-model-trigger.is-disabled{opacity:.6;cursor:default}',
    '.wbs-session-usage-model-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    // 小窗模型额度：行结构用 .wbs-model-quota-row，浮层里只留名称、
    // 免费标记、剩余百分比或额度已耗尽、重置时间与未反推模型的提示行。
    '.wbs-session-usage-quota{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding:7px 9px;border:1px solid var(--wbs-usage-border-subtle);border-radius:var(--wbs-usage-radius-inner);background:var(--wbs-usage-surface-raised)}',
    '.wbs-session-usage-popover .wbs-session-usage-quota[hidden]{display:none}',
    '.wbs-session-usage-quota-head{display:flex;align-items:baseline;gap:8px;min-width:0}',
    '.wbs-session-usage-quota-reset{margin-left:auto;flex:0 0 auto;font-size:10px;color:var(--wbs-usage-text-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.wbs-session-usage-quota-reset[hidden]{display:none}',
    '.wbs-session-usage-quota-body{display:flex;flex-direction:column;min-width:0}',
    '.wbs-session-usage-quota-body .wbs-model-quota-row{padding:4px 0}',
    // 行结构沿用旧模型页，那边的文字色假设浅色底；小窗表面跟随宿主深浅，
    // 说明与重置时间必须换成小窗自己的文字色，否则深色宿主上是深字压深底。
    '.wbs-session-usage-quota-body .wbs-model-quota-reset{color:var(--wbs-usage-text-tertiary)}',
    '.wbs-session-usage-quota-body .wbs-model-quota-hint{color:var(--wbs-usage-text-secondary,var(--wb-color-text-secondary,#666))}',
    '.wbs-session-usage-quota-body .wbs-model-quota-track{background:var(--wbs-usage-track,color-mix(in srgb,var(--wbs-usage-text) 10%,transparent))}',
    // 高度不够时只留当前模型与数值：进度条与重置时间收起，浮层不出现滚动条。
    '.wbs-session-usage-quota.is-compact .wbs-model-quota-foot{display:none}',
    '.wbs-session-usage-quota.is-compact .wbs-model-quota-hint{display:none}',
    '.wbs-session-usage-quota.is-compact .wbs-session-usage-quota-reset{display:none}',
    '.wbs-session-usage-quota.is-compact .wbs-model-quota-row:nth-child(n+2){display:none}',
    // 小窗宽度可拖到 160px：浮层自己当容器查询的容器，内容按实际宽度逐级收口。
    // 收口规则写在 daddy-ui.css 之后（见文件末尾），否则同特异性的基础样式会赢。
    '.wbs-session-usage-popover{container-type:inline-size;container-name:wbs-usage}',
    // 「显示内容」全部关掉时小窗不再变成一只空盒子：留一句可操作的说明，
    // 窗口本身保持打开（用户要能看着它把内容一项项加回来）。
    '.wbs-usage-empty{display:flex;flex-direction:column;gap:3px;margin-top:10px;padding:9px 10px;border:1px dashed color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 38%,var(--wbs-usage-border));border-radius:var(--wbs-usage-radius-inner);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 6%,transparent);color:var(--wbs-usage-text-secondary);font-size:12px;line-height:1.5}',
    '.wbs-usage-empty[hidden]{display:none}',
    '.wbs-usage-empty-title{color:var(--wbs-usage-text);font-size:12px;font-weight:600;line-height:1.5}',
    // 模型菜单：固定定位挂 body，按当前主题复制小窗变量，不被浮层裁剪。
    '.wbs-usage-model-menu{position:fixed;-webkit-app-region:no-drag;app-region:no-drag;z-index:2147483005;box-sizing:border-box;padding:4px;border:1px solid var(--wbs-usage-border-subtle,rgba(127,127,127,.24));border-radius:10px;background:var(--wbs-usage-surface,#fff);color:var(--wbs-usage-text,#1f1f1f);box-shadow:var(--wbs-usage-shadow-panel,0 10px 28px rgba(0,0,0,.18));font-size:12px;line-height:1.35}',
    '.wbs-usage-model-menu[hidden]{display:none}',
    // 模型悬浮说明：浮层挂 body 才不被下拉滚动裁剪，变量在显示时从菜单复制。
    '.wbs-usage-model-info{position:fixed;-webkit-app-region:no-drag;app-region:no-drag;z-index:2147483006;box-sizing:border-box;width:max-content;max-width:min(320px,calc(100vw - 16px));padding:10px 12px;border:1px solid var(--wbs-usage-border-subtle,rgba(127,127,127,.24));border-radius:10px;background:var(--wbs-usage-surface,#fff);color:var(--wbs-usage-text,#1f1f1f);box-shadow:var(--wbs-usage-shadow-panel,0 10px 28px rgba(0,0,0,.18));font-family:var(--wbs-ui-font,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif);font-size:12px;line-height:1.55;pointer-events:none;white-space:normal}',
    '.wbs-usage-model-info[hidden]{display:none}',
    '.wbs-usage-model-info-line{overflow-wrap:break-word}',
    '.wbs-usage-model-info-line + .wbs-usage-model-info-line{margin-top:6px;color:var(--wbs-usage-text-secondary,var(--wbs-usage-text,#5f6368))}',
    '.wbs-usage-model-row{display:flex;align-items:center;gap:2px;min-height:30px;border-radius:7px;transition:background-color .12s ease}',
    '.wbs-usage-model-row:hover{background:color-mix(in srgb,var(--wbs-usage-accent,#4d6bfe) 9%,transparent)}',
    // 选中态用整行底色 + 强调色名称表示，不再放对勾；悬浮时再提亮一档。
    '.wbs-usage-model-row.is-active{background:color-mix(in srgb,var(--wbs-usage-accent,#4d6bfe) 12%,transparent)}',
    '.wbs-usage-model-row.is-active:hover,.wbs-usage-model-row.is-active:focus-within{background:color-mix(in srgb,var(--wbs-usage-accent,#4d6bfe) 16%,transparent)}',
    '.wbs-usage-model-pick{flex:1 1 auto;display:flex;align-items:center;gap:6px;min-width:0;min-height:28px;padding:3px 6px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    // 参考官方列表：名称与活动标签并排一行，名称过长才收省略号，行高统一。
    '.wbs-usage-model-pick-body{flex:1 1 auto;display:flex;flex-direction:row;align-items:center;gap:6px;min-width:0}',
    '.wbs-usage-model-pick-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.3}',
    // 模型名同行只挂活动标签（夜间折扣 / 限时免费 / 免费额度），倒计时详情交给悬浮说明。
    '.wbs-usage-model-pick-tag{flex:0 0 auto;display:inline-flex;align-items:center;height:17px;padding:0 6px;border-radius:999px;border:1px solid color-mix(in srgb,var(--wbs-usage-accent,#4d6bfe) 30%,transparent);background:color-mix(in srgb,var(--wbs-usage-accent,#4d6bfe) 8%,transparent);color:var(--wbs-usage-accent-ink,var(--wbs-usage-accent,#4d6bfe));font-size:10px;font-weight:600;line-height:1;white-space:nowrap}',
    '.wbs-usage-model-row.is-active .wbs-usage-model-pick-name{color:var(--wbs-usage-accent,#4d6bfe);font-weight:600}',
    '.wbs-usage-model-pick-glyph{flex:0 0 16px;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center}',
    '.wbs-usage-model-pick-glyph svg,.wbs-usage-model-pick-glyph img{width:16px;height:16px;display:block;border-radius:4px}',
    // 倍率改成主题强调色的标签胶囊，与活动标签同一套高度；折扣态再加深一档填充。
    '.wbs-usage-model-pick-rate{flex:0 0 auto;display:inline-flex;align-items:center;height:17px;padding:0 6px;border-radius:999px;border:1px solid color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 34%,transparent);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 12%,transparent);color:var(--wbs-usage-accent-ink,var(--wbs-usage-accent,#8b5cf6));font-size:10px;font-weight:650;line-height:1;white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.wbs-usage-model-pick-rate.is-discount{border-color:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 48%,transparent);background:color-mix(in srgb,var(--wbs-usage-accent,#8b5cf6) 24%,transparent)}',
    // 额度灯：绿是充足、黄是偏低、红是紧张、灰是还没限额也没估算。
    // 与额度条同一组低饱和色板，圆点加大到 9px、外圈柔光收淡一档（不占布局），
    // 刷新换色时平滑过渡；灰档仍是空心点，不发光。
    '.wbs-usage-model-light{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:color-mix(in srgb,var(--wbs-usage-text-tertiary,#8a8f99) 45%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wbs-usage-text,#1f2329) 12%,transparent);transition:background .18s var(--wbs-usage-ease,ease),box-shadow .18s var(--wbs-usage-ease,ease)}',
    '.wbs-usage-model-light.is-ok{background:var(--wbs-usage-success,#4fae76);box-shadow:0 0 0 2px color-mix(in srgb,var(--wbs-usage-success,#4fae76) 18%,transparent),inset 0 0 0 1px rgba(255,255,255,.14)}',
    '.wbs-usage-model-light.is-warn{background:var(--wbs-usage-warning,#d4a843);box-shadow:0 0 0 2px color-mix(in srgb,var(--wbs-usage-warning,#d4a843) 20%,transparent),inset 0 0 0 1px rgba(255,255,255,.14)}',
    '.wbs-usage-model-light.is-low{background:var(--wbs-usage-danger,#d96b62);box-shadow:0 0 0 2px color-mix(in srgb,var(--wbs-usage-danger,#d96b62) 22%,transparent),inset 0 0 0 1px rgba(255,255,255,.14)}',
    // 额度耗尽画成空心红环：透明底 + 红色描边，与实心的紧张档一眼分开。
    '.wbs-usage-model-light.is-out{background:transparent;box-shadow:inset 0 0 0 1.5px var(--wbs-usage-danger,#d96b62),0 0 0 2px color-mix(in srgb,var(--wbs-usage-danger,#d96b62) 18%,transparent)}',
    '.wbs-usage-model-light.is-off{background:transparent;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wbs-usage-text-tertiary,#8a8f99) 55%,transparent)}',
    // 单色档位图标：SVG 当 <img> 加载时 currentColor 会解析成黑色，改用遮罩 + currentColor，
    // 图标颜色就跟着所在行的文字色走（深浅主题都对）。
    '.wbs-message-usage-model-icon.is-mask{display:block;width:16px;height:16px;background-color:currentColor;-webkit-mask-image:var(--wbs-icon-mask);-webkit-mask-size:100% 100%;-webkit-mask-repeat:no-repeat;-webkit-mask-position:center;mask-image:var(--wbs-icon-mask);mask-size:100% 100%;mask-repeat:no-repeat;mask-position:center}',
    '.wbs-session-usage-model-glyph{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}',
    '.wbs-session-usage-model-glyph svg,.wbs-session-usage-model-glyph img{width:16px;height:16px;display:block;border-radius:4px}',
    '.wbs-session-usage-rate{color:var(--wbs-usage-text-secondary);font-variant-numeric:tabular-nums;text-align:right}',
    '.wbs-session-usage-rate.is-discount{color:var(--wbs-usage-accent);font-weight:700}',
    // 删除按钮每行都常显，压到 45% 不抢模型名的注意力；指针进到这一行才提亮。
    '.wbs-usage-model-del{opacity:.45;transition:opacity .15s ease}',
    '.wbs-usage-model-row:hover .wbs-usage-model-del,.wbs-usage-model-row:focus-within .wbs-usage-model-del{opacity:.88}',
    '.wbs-usage-model-del,.wbs-usage-model-add{flex:0 0 auto;width:20px;height:20px;margin-right:0;border:0;border-radius:5px;background:transparent;color:var(--wbs-usage-text-tertiary,#8a8f99);font:inherit;font-size:13px;line-height:1;cursor:pointer}',
    '.wbs-usage-model-del:hover{color:#e5484d;background:rgba(229,72,77,.12)}',
    '.wbs-usage-model-add:hover{color:var(--wbs-usage-accent,#4d6bfe);background:color-mix(in srgb,var(--wbs-usage-accent,#4d6bfe) 12%,transparent)}',
    '.wbs-usage-model-group{display:flex;align-items:center;gap:4px;width:100%;box-sizing:border-box;padding:5px 6px 3px;border:0;border-top:1px solid var(--wbs-usage-border-subtle,rgba(127,127,127,.2));margin-top:3px;border-radius:0;background:transparent;font:inherit;font-size:10px;line-height:1.4;color:var(--wbs-usage-text-tertiary,#8a8f99);text-align:left;cursor:pointer}',
    '.wbs-usage-model-group:hover,.wbs-usage-model-group:focus-visible{color:var(--wbs-usage-text-secondary,var(--wbs-usage-text,#5f6368))}',
    '.wbs-usage-model-group:focus-visible{outline:2px solid var(--wbs-usage-accent,#4d6bfe);outline-offset:-2px}',
    '.wbs-usage-model-group-caret{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;transition:transform .15s ease}',
    '.wbs-usage-model-group-caret svg{display:block;width:12px;height:12px}',
    '.wbs-usage-model-group[aria-expanded="true"] .wbs-usage-model-group-caret{transform:rotate(180deg)}',
    '.wbs-usage-model-group-label,.wbs-usage-model-group-count{flex:0 0 auto}',
    '.wbs-usage-model-group-count{font-variant-numeric:tabular-nums}',
    '.wbs-usage-model-empty{padding:6px;font-size:12px;line-height:1.5;color:var(--wbs-usage-text-secondary,var(--wb-color-text-secondary,#666))}',
    '.wbs-session-usage-chip.wbs-usage-think-chip{color:#8b5cf6}',
    '.wbs-ask-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 14px}',
    '.wbs-ask-grid .wbs-ask-row{margin-top:2px}',
    '.wbs-pcard-group{display:flex;align-items:baseline;gap:6px;margin:10px 0 0;font-size:12px;font-weight:600;color:var(--wb-icon-tertiary,#8a8f99)}',
    '.wbs-ask-label{display:flex;align-items:baseline;gap:6px;font-size:12px;color:var(--wb-color-text-secondary,#444);font-weight:600;min-width:0;line-height:1.3}',
    '.wbs-ask-hint{font-size:12px;color:var(--wb-color-text-secondary,#666);font-weight:400;overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
    '.wbs-fab-settings .wbs-ask-row{margin-top:0}.wbs-fab-settings .wbs-ask-label{flex-direction:column;align-items:flex-start;gap:4px}.wbs-fab-settings .wbs-ask-hint{color:var(--wb-color-text-secondary,#666);line-height:1.5;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-robot-option{position:relative;text-align:center;line-height:normal}.wbs-robot-option input{position:absolute;opacity:0;width:1px;height:1px}.wbs-robot-option:has(input:focus-visible){outline:2px solid var(--wb-icon-secondary);outline-offset:1px}',
    '.wbs-switch{position:relative;display:inline-block;width:36px;height:20px;flex-shrink:0;cursor:pointer}',
    '.wbs-switch input{opacity:0;width:0;height:0}',
    '.wbs-switch-slider{position:absolute;inset:0;border-radius:20px;background:var(--wb-bg-tertiary,#e5e5e5);box-shadow:inset 0 0 0 1px var(--wb-border-default,#d0d0d0);transition:background .18s}',
    '.wbs-switch-slider:before{content:"";position:absolute;width:16px;height:16px;left:2px;top:2px;border-radius:50%;background:var(--wb-color-text-secondary,#777);transition:transform .18s;box-shadow:0 1px 2px rgba(0,0,0,.2)}',
    '.wbs-switch input:checked + .wbs-switch-slider{background:var(--wb-button-primary-bg,#1f1f1f);box-shadow:inset 0 0 0 1px var(--wb-border-default,#d0d0d0)}',
    '.wbs-switch input:checked + .wbs-switch-slider:before{background:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 3px rgba(0,0,0,.35)}',
    '.wbs-switch input:checked + .wbs-switch-slider:before{transform:translateX(16px)}',
    '.wbs-switch input:focus-visible + .wbs-switch-slider{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:3px}.wbs-switch input:disabled + .wbs-switch-slider{opacity:.5;cursor:default}',
    /* 背景毛玻璃开关 + 模糊度进度条 */
    '.wbs-blur-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}',
    '.wbs-blur-label{display:flex;align-items:baseline;gap:6px;font-size:12px;color:var(--wb-color-text-secondary,#444);font-weight:600;min-width:0;line-height:1.3;white-space:nowrap}',
    '.wbs-blur-hint{font-size:12px;color:var(--wb-color-text-secondary,#666);font-weight:400;overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
    '.wbs-blur-ctrl{display:flex;align-items:center;gap:8px;margin-top:6px;padding-left:2px}',
    '.wbs-blur-ctrl input[type=range]{flex:1;min-width:0;accent-color:#f2f2f4;height:4px;cursor:pointer}',
    '.wbs-blur-val{font-size:11px;color:var(--wb-icon-tertiary,#888);flex-shrink:0;min-width:22px;text-align:right;font-variant-numeric:tabular-nums}',
    /* 所见即所得定制器浮层 */
    /* 暂存提示词：和机器人入口同一套语言——透明底、主题强调色图标、
       hover 才浮出淡强调色底与内描边；不再用一块主色实心圆压在操作栏上。 */
    // 新版布局内联进操作栏按钮组（flex）：取消 fixed 参与布局
    // EN 文案更长（Stash prompt / Quote text）：加宽展开胶囊与文案上限，避免 "prompt" 截断；
    // 宽度按 icon(16)+gap(6)+文字(~90)+padding(12) 收紧，不留过多右侧留白
    '.wbs-theme-takeover-row{display:flex;align-items:center;flex-shrink:0;gap:12px;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid var(--wb-border-subtle)}.wbs-theme-takeover-row>.wbs-pcard-title{flex:1;min-width:0}',
    '.wbs-theme-takeover-row:has(#wbs-theme-takeover:not(:checked)){margin-bottom:0;padding-bottom:0;border-bottom:0}',
    /* 复用暂存按钮视觉（wbs-stash-inline 提供 28px 方形/强调色），但 hover 不变宽 */
    /* 图标常显；hover 无任何自身动画 */
    // CodeBuddy 原生 IconButton：24px 方形、4px 圆角；仅暂存按钮保留展开文案。
    // 快捷短语弹层挂在 body 上，宿主自带的模型选择、@ 引用、权限弹窗等浮层是 z-index 1000–100010
    // （CodeDaddy 模型下拉实测 1100，WorkBuddy 宿主样式里最高到 100010），22 层会被整块盖住。
    // 抬到与插入提示、Fork 提示同一档；四个产品共用这条规则。
    /* 快捷短语弹窗：与 daddy 小窗同一套表面语言（主题色薄底 + 细描边 + 柔阴影），
       不再用一块纯白毛玻璃白片；深色下整体压暗、只用主题色做点缀。 */
    /* 选项 hover：antd 风格 tooltip（半透明毛玻璃小气泡，出现在选项左侧，完全展示文字） */
    /* 滚动条默认透明，滚动/悬停时才出现（内容多时可上下滚动，内容少完全展示无滚动条） */
    /* tooltip 显隐由 JS（mouseenter/mouseleave + 延迟）控制，CSS 不参与（避免合成器 hover 判定差异导致闪烁） */
    '.wbs-spin{display:inline-block;width:13px;height:13px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:wbs-spin-rotate .8s linear infinite;vertical-align:-2px}',
    '@keyframes wbs-spin-rotate{to{transform:rotate(360deg)}}',
    /* ===== 新版 Tab 布局（账号/主题/增强）===== */
    // 头与标签栏不参与伸缩：面板变矮时只压内容区，否则标签会被挤到十几像素高，切 tab 时高度来回跳。
    '.wbs-tabs{display:flex;flex:0 0 auto;gap:4px;padding:8px 12px 0;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 25%,transparent);overflow-x:auto;scrollbar-width:none}',
    '.wbs-tabs::-webkit-scrollbar{display:none}',
    '.wbs-tab{flex:1 0 60px;min-width:60px;display:flex;align-items:center;justify-content:center;gap:5px;padding:7px 4px;border:none;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:12px;font-weight:600;cursor:pointer;transition:all .18s;font-family:inherit;white-space:nowrap}',
    '.wbs-tab-ico{font-size:12px;line-height:1}',
    '.wbs-tab:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-tab.active{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 2px 10px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 30%,transparent)}',
    '.wbs-pane{display:none;padding:2px 2px 6px}',
    '.wbs-pane.active{display:flex;flex-direction:column;height:100%;min-height:0}',
    '.wbs-settings-card{padding:10px 12px}',
    '.wbs-settings-row{display:flex;align-items:center;gap:12px;justify-content:space-between}',
    '.wbs-settings-copy{display:flex;flex-direction:column;gap:4px;min-width:0;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-settings-copy strong{font-size:12px;color:var(--wb-color-text-primary,#1f1f1f);font-weight:650;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-settings-copy span{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);white-space:normal;overflow-wrap:anywhere;text-wrap:pretty}',
    /* 分组卡片（主题/增强 tab） */
    '.wbs-pcard{background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 18%,transparent);border:1px solid var(--wb-border-subtle,#f0f0f0);border-radius:12px;padding:10px 12px;margin-bottom:8px}',
    '.wbs-pcard-title{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f);margin-bottom:6px}',
    // daddy小窗标题右侧的总开关：关掉即隐藏机器人入口与浮层。
    '.wbs-usage-card-head{justify-content:space-between;margin-bottom:8px}',
    '.wbs-usage-card-head>span{min-width:0}',
    '.wbs-pcard-sub{font-size:12px;color:var(--wb-color-text-secondary,#666);font-weight:400;overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
    '.wbs-auto-card{display:flex;flex:1;flex-direction:column;min-height:0;margin-bottom:0}',
    '.wbs-auto-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;flex-shrink:0}.wbs-auto-toolbar .wbs-pcard-title{margin-bottom:0}.wbs-auto-toolbar>.wbs-auto-toolbar-actions{flex-basis:100%;justify-content:flex-start}.wbs-auto-toolbar .wbs-sess-bbtn{font-size:11px;padding:5px 8px}',
    '.wbs-auto-toolbar-actions,.wbs-auto-editor-actions,.wbs-auto-normal-actions,.wbs-auto-batch-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.wbs-auto-toolbar-actions{justify-content:flex-end}.wbs-auto-normal-actions{width:100%;min-width:0}.wbs-auto-right-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px;max-width:100%;margin-left:auto}.wbs-auto-log-head-actions{display:flex;align-items:center;gap:8px}',
    '.wbs-auto-normal-actions .wbs-auto-pick-btn{border-color:var(--wb-button-primary-bg,#1f1f1f);background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff)}.wbs-auto-normal-actions .wbs-auto-pick-btn:hover,.wbs-auto-normal-actions .wbs-auto-pick-btn:focus-visible{background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f));color:var(--wb-button-primary-fg,#fff)}',
    '.wbs-auto-list{display:flex;flex:1;min-height:0;flex-direction:column;gap:5px;overflow:auto;padding-right:2px;margin-top:10px}',
    // 保留档位那一行整体复用「执行范围」那格（.wbs-sess-official-scope + 内置 label/select/按钮），
    // 这里只补一行自己的间距；外观全由内置类决定，不再另起一套边框/背景/字号。
    '.wbs-sess-official-scope.wbs-auto-retention{flex-shrink:0;margin-top:8px}',
    '.wbs-auto-row{display:flex;flex:0 0 auto;flex-direction:column;align-items:stretch;gap:7px;min-height:48px;padding:10px;border:1px solid var(--wb-border-subtle,#ececec);border-radius:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 22%,transparent)}',
    '.wbs-auto-row-head{display:flex;align-items:center;gap:8px;min-width:0}.wbs-auto-enabled{flex-shrink:0}.wbs-auto-enabled[hidden]{display:none!important}.wbs-auto-description{color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;text-wrap:pretty}.wbs-auto-row-foot{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:end;gap:10px}.wbs-auto-details{min-width:0}.wbs-auto-triggers{display:flex;flex-wrap:wrap;gap:4px}.wbs-auto-trigger-chip{display:inline-flex;max-width:100%;padding:2px 6px;border:1px solid var(--wb-border-subtle,#e7e7e7);border-radius:6px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font-size:10px;line-height:1.4;overflow-wrap:anywhere}.wbs-auto-state-line{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;min-height:16px;margin-top:5px;color:var(--wb-icon-tertiary,#888);font-size:10px}.wbs-auto-state{display:inline-flex;align-items:center;gap:4px}.wbs-auto-state:before{content:"";width:4px;height:4px;flex:0 0 4px;border-radius:50%;background:currentColor}.wbs-auto-state.running{color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-auto-state.off{opacity:.65}.wbs-auto-last-run.failed{color:var(--wb-color-text-primary,#222)}.wbs-auto-icon:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:1px}',
    '.wbs-auto-fail-chip{display:inline-flex;align-items:center;padding:1px 6px;border:1px solid color-mix(in srgb,#d48a19 45%,transparent);border-radius:6px;background:color-mix(in srgb,#d48a19 14%,transparent);color:#a56412;font-size:10px;line-height:1.4;font-weight:600}',
    '.wbs-auto-fail-line{display:flex;align-items:baseline;gap:6px;margin-top:4px;min-width:0;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}',
    '.wbs-auto-fail-stage{flex:0 0 auto;font-weight:600;color:var(--wb-color-text-primary,#333)}',
    '.wbs-auto-fail-reason{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-auto-row:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-auto-check{display:flex;align-items:center;justify-content:center;flex:0 0 20px;cursor:pointer}.wbs-auto-check input{accent-color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-auto-main{min-width:0;flex:1}.wbs-auto-name{display:flex;align-items:center;gap:6px;flex:1;min-width:0;font-size:12px;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.wbs-auto-update-badge,.wbs-auto-discovery-update{flex:0 0 auto;padding:2px 5px;border:1px solid var(--wb-accent-blue,#4f86ff);border-radius:5px;background:color-mix(in srgb,var(--wb-accent-blue,#4f86ff) 12%,transparent);color:var(--wb-accent-blue,#4f86ff);font-size:10px;font-weight:600;line-height:1.2;white-space:nowrap}.wbs-auto-update-badge{overflow:visible}',
    '.wbs-auto-review{flex:0 0 auto;min-width:64px;height:25px;padding:0 6px;border:1px solid var(--wb-border-default,#ddd);border-radius:6px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font:inherit;font-size:11px;cursor:pointer}.wbs-auto-review:hover{background:var(--wb-bg-hover,#eee);color:var(--wb-color-text-primary,#222)}.wbs-auto-review:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:2px}.wbs-auto-review:disabled{opacity:.6;cursor:wait}',
    '.wbs-auto-status{flex:0 0 auto;padding:2px 6px;border-radius:999px;font-size:10px;font-weight:500}.wbs-auto-status.on{color:#1b7f56;background:rgba(46,190,126,.14)}.wbs-auto-status.off{color:var(--wb-icon-tertiary,#888);background:var(--wb-bg-tertiary,#f1f1f1)}',
    '.wbs-auto-meta{margin-top:3px;color:var(--wb-color-text-secondary,#666);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.5}',
    '.wbs-auto-enabled{flex:0 0 auto;margin-left:4px}.wbs-auto-actions{display:flex;gap:2px;flex:0 0 auto}.wbs-auto-icon{display:inline-flex;align-items:center;justify-content:center;width:27px;height:27px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer;line-height:27px}.wbs-auto-icon svg{width:15px;height:15px;display:block;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round}.wbs-auto-icon:hover,.wbs-auto-icon:focus-visible{background:var(--wb-bg-hover,#f0f0f0);color:var(--wb-color-text-primary,#1f1f1f);outline:none}.wbs-auto-icon.danger:hover{color:#d04a4a}.wbs-auto-icon.is-running,.wbs-auto-icon.is-running:hover{opacity:1;filter:none;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer}.wbs-auto-icon:disabled{opacity:.45;cursor:wait}',
    '.wbs-auto-icon.is-stopping,.wbs-auto-icon.is-stopping:hover{opacity:.5;background:transparent;color:var(--wb-icon-secondary,#999);cursor:wait}.wbs-auto-icon.is-stopping svg{fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}.wbs-auto-icon.is-stopping .wbs-auto-stopping-svg{transform-origin:center;animation:wbs-auto-spin .9s linear infinite}@keyframes wbs-auto-spin{to{transform:rotate(360deg)}}',
    '.wbs-auto-empty{padding:18px 8px;text-align:center;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}',
    '.wbs-auto-notice{flex:0 0 auto;margin:0 0 7px;padding:7px 9px;border:1px solid var(--wb-border-subtle,#e7e7e7);border-radius:8px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-auto-progress{display:flex;flex-direction:column;gap:5px;margin-top:6px;min-width:0}',
    '.wbs-auto-progress-track{height:4px;border-radius:999px;background:var(--wb-bg-tertiary,#f0f0f0);overflow:hidden}.wbs-auto-progress-track>span{display:block;height:100%;border-radius:inherit;background:var(--wb-button-primary-bg,#1f1f1f);transition:width .25s ease}',
    '.wbs-auto-progress-text{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 6px;min-width:0;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}.wbs-auto-progress-count{flex:0 0 auto;font-variant-numeric:tabular-nums;font-weight:600;color:var(--wb-color-text-primary,#222)}.wbs-auto-progress-account{flex:0 0 auto;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--wb-color-text-primary,#222)}.wbs-auto-progress-label{min-width:0}',
    '.wbs-auto-block-line{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 6px;margin-top:4px;min-width:0;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-auto-block-chip{display:inline-flex;max-width:100%;padding:1px 5px;border:1px solid var(--wb-border-subtle,#e7e7e7);border-radius:5px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-auto-hy3-upgrade{flex:0 0 auto;padding:3px 7px;border:1px solid var(--wb-accent-blue,#4f86ff);border-radius:6px;background:color-mix(in srgb,var(--wb-accent-blue,#4f86ff) 10%,transparent);color:var(--wb-accent-blue,#4f86ff);font-size:12px;line-height:1.5;cursor:pointer;white-space:nowrap}',
    '.wbs-auto-fix-guide{margin-top:4px;min-width:0;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-auto-run-stats{margin-top:6px;min-width:0;font-size:12px;line-height:1.5;color:var(--wb-accent-green,#2e9b5b);font-weight:650}',
    '.wbs-auto-run-reasons{display:flex;flex-direction:column;gap:4px;margin-top:6px;min-width:0;font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-auto-run-reasons-title{color:var(--wb-color-text-secondary,#666);font-weight:650}',
    '.wbs-auto-run-reason{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;padding:5px 8px;border-radius:7px;background:color-mix(in srgb,var(--wb-accent-red,#d9534f) 10%,transparent);color:var(--wb-color-text-primary,#1f1f1f);min-width:0;overflow-wrap:anywhere}',
    '.wbs-auto-run-reason-account{flex:0 0 auto;font-weight:650}.wbs-auto-run-reason-text{min-width:0;overflow-wrap:anywhere}',
    '.wbs-auto-run-conv .wbs-auto-textbtn{margin-top:4px;align-self:flex-start}',
    '.wbs-auto-cap-link{display:flex;justify-content:flex-end;margin-top:7px}.wbs-auto-textbtn{padding:3px 4px;border:0;background:transparent;color:var(--wb-color-text-secondary,#666);font:inherit;font-size:11px;cursor:pointer}.wbs-auto-textbtn:hover{color:var(--wb-color-text-primary,#1f1f1f);text-decoration:underline}',
    '#wbs-auto-discover.is-loading svg{animation:wbs-auto-discover-pulse 1s ease-in-out infinite}@keyframes wbs-auto-discover-pulse{50%{opacity:.35}}#wbs-auto-discover:disabled{cursor:wait;opacity:.68}',
    '.wbs-modal.wbs-auto-discovery-modal{display:grid;grid-template-rows:auto auto minmax(0,1fr);gap:9px;width:calc(100% - 24px);max-width:620px;height:min(560px,calc(100% - 28px));box-sizing:border-box;overflow:hidden}.wbs-auto-discovery-note{margin-top:3px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere;text-wrap:pretty}.wbs-auto-discovery-toolbar{display:flex;align-items:center;gap:7px;margin-top:8px}.wbs-auto-discovery-search{box-sizing:border-box;flex:1;min-width:0;height:32px;padding:6px 10px;border:1px solid var(--wb-border-default,#ddd);border-radius:8px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px;outline:none}.wbs-auto-discovery-search:focus{border-color:var(--wb-button-primary-bg,#1f1f1f);box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 18%,transparent)}.wbs-auto-discovery-search::placeholder{color:var(--wb-icon-tertiary,#888)}.wbs-auto-discovery-filter{flex:0 0 auto;height:32px;padding:0 10px;border:1px solid var(--wb-border-default,#ddd);border-radius:8px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font:inherit;font-size:11px;cursor:pointer}.wbs-auto-discovery-filter:hover,.wbs-auto-discovery-filter.active{border-color:var(--wb-button-primary-bg,#1f1f1f);background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff)}.wbs-auto-discovery-filter:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:1px}',
    '.wbs-auto-discovery-header .wbs-auto-modal-head>div:first-child{min-width:0}.wbs-auto-discovery-status[hidden]{display:none}',
    // 自动化编辑弹窗的适用账号下拉复用 .wbs-sess-select 自绘外观，双类选择器压掉 flex:1 与宽度副作用
    '.wbs-auto-field select.wbs-sess-select{flex:0 0 auto;width:100%}',
    '.wbs-auto-discovery-list{display:flex;min-height:0;flex-direction:column;gap:6px;overflow:auto;padding-right:2px}.wbs-auto-discovery-empty{display:flex;min-height:160px;align-items:center;justify-content:center;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}.wbs-auto-discovery-item{display:flex;flex:0 0 auto;flex-direction:column;gap:6px;padding:9px 10px;border:1px solid var(--wb-border-subtle,#e5e5e5);border-radius:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 24%,transparent)}.wbs-auto-discovery-head{display:flex;align-items:center;gap:8px}.wbs-auto-discovery-number{flex:0 0 auto;color:var(--wb-color-text-secondary,#666);font-size:11px;font-variant-numeric:tabular-nums}.wbs-auto-discovery-name{min-width:0;flex:1;color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-weight:650;line-height:1.4;overflow-wrap:anywhere}.wbs-auto-discovery-version{flex:0 0 auto;padding:2px 6px;border:1px solid var(--wb-border-default,#ddd);border-radius:6px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font-size:10px;font-weight:600;white-space:nowrap}.wbs-auto-discovery-favorite{display:inline-flex;align-items:center;justify-content:center;gap:3px;flex:0 0 auto;min-width:34px;height:26px;padding:0 5px;border:0;border-radius:7px;background:transparent;color:var(--wb-icon-tertiary,#888);font:inherit;font-size:10px;cursor:pointer}.wbs-auto-discovery-favorite:hover,.wbs-auto-discovery-favorite:focus-visible{background:var(--wb-bg-hover,#f0f0f0);color:var(--wb-color-text-primary,#1f1f1f);outline:none}.wbs-auto-discovery-favorite.is-active{color:var(--wb-button-primary-bg,var(--wb-color-text-primary,#1f1f1f))}.wbs-auto-discovery-favorite:disabled{opacity:.5;cursor:wait}.wbs-auto-discovery-favorite svg{display:block;flex:0 0 16px}.wbs-auto-discovery-favorite.is-active svg{fill:currentColor}.wbs-auto-discovery-description{color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}.wbs-auto-discovery-foot{display:flex;align-items:flex-end;gap:8px}.wbs-auto-sources{display:flex;min-width:0;flex:1;flex-wrap:wrap;gap:4px}.wbs-auto-source{max-width:100%;padding:3px 6px;border:1px solid var(--wb-border-subtle,#ddd);border-radius:6px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font:inherit;font-size:10px;line-height:1.3;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-auto-source:hover,.wbs-auto-source:focus-visible{border-color:var(--wb-border-strong,#bbb);color:var(--wb-color-text-primary,#1f1f1f);outline:none}.wbs-auto-discovery-foot>.wbs-modal-btn{flex:0 0 auto;min-width:48px;padding:5px 9px}.wbs-auto-discovery-foot>.wbs-modal-btn:disabled{opacity:.45;cursor:not-allowed}',
    '.wbs-auto-batchbar{display:flex;align-items:center;gap:6px;margin:4px 0 7px}.wbs-auto-batch-count{color:var(--wb-icon-tertiary,#888);font-size:11px}.wbs-auto-batch-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px}.wbs-auto-batch-actions #wbs-auto-batch-cancel{margin-left:auto}.wbs-auto-field input,.wbs-auto-field select,.wbs-auto-field textarea{box-sizing:border-box;width:100%;border:1px solid var(--wb-border-default,#dedede);border-radius:7px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px;outline:none}.wbs-auto-field{display:flex;flex-direction:column;gap:4px;margin-bottom:8px;color:var(--wb-icon-secondary,#666);font-size:11px}.wbs-auto-field input,.wbs-auto-field select{height:30px;padding:5px 8px}.wbs-auto-field textarea{min-height:72px;padding:8px;resize:vertical;line-height:1.45}.wbs-auto-field textarea[data-auto-field="steps"]{min-height:150px;resize:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.wbs-auto-field input:focus,.wbs-auto-field select:focus,.wbs-auto-field textarea:focus{border-color:var(--wb-button-primary-bg,#1f1f1f);box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 20%,transparent)}.wbs-auto-trigger-seg{display:flex;gap:3px;padding:3px;border-radius:9px;background:var(--wb-bg-tertiary,#f0f0f0)}.wbs-auto-trigger-seg label{flex:1;display:flex;align-items:center;justify-content:center;min-height:28px;padding:0 8px;border-radius:7px;color:var(--wb-icon-secondary,#666);cursor:pointer}.wbs-auto-trigger-seg input{position:absolute;opacity:0;pointer-events:none}.wbs-auto-trigger-seg label:has(input:checked){background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 4px rgba(0,0,0,.16)}',
    '.wbs-modal.wbs-auto-agent-modal{display:flex;flex-direction:column;width:calc(100% - 24px);max-width:520px;max-height:calc(100% - 28px);box-sizing:border-box}.wbs-auto-agent-intro{margin:0 0 14px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.6;overflow-wrap:anywhere}.wbs-auto-agent-input-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px;font-size:12px;font-weight:600}.wbs-auto-agent-input-head #wbs-auto-examples{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:5px}.wbs-auto-example-fill{border:1px solid var(--wb-border-subtle,#ddd);border-radius:6px;padding:3px 8px;background:var(--wb-bg-tertiary,#f5f5f5);font-weight:400}.wbs-auto-agent-prompt{display:block;box-sizing:border-box;flex:1 1 160px;min-height:60px;width:100%;height:160px;max-height:26vh;resize:none;overflow:auto;padding:10px 12px;border:1px solid var(--wb-border-default,#ddd);border-radius:9px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);font-family:inherit;font-size:12px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere}.wbs-auto-agent-prompt:focus{outline:2px solid color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 30%,transparent);outline-offset:1px;border-color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-auto-agent-prompt::placeholder{color:var(--wb-icon-tertiary,#888)}.wbs-auto-agent-hint{margin:8px 0 14px;font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}.wbs-auto-agent-modal .wbs-modal-actions{flex-shrink:0;margin-top:0}.wbs-auto-agent-modal .wbs-modal-ok:disabled{opacity:.4;cursor:default}',
    '.wbs-auto-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:0 0 10px}.wbs-auto-modal-head .wbs-modal-title{margin:0}.wbs-auto-modal-subtitle{max-width:360px;margin-top:3px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere;text-wrap:pretty;white-space:normal}.wbs-auto-modal-close{display:inline-flex;align-items:center;justify-content:center;flex:0 0 26px;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer}.wbs-auto-modal-close:hover,.wbs-auto-modal-close:focus-visible{background:var(--wb-bg-hover,#eee);color:var(--wb-color-text-primary,#222);outline:none}.wbs-auto-modal-close svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round}',
    '.wbs-modal.wbs-auto-editor-modal{display:grid;grid-template-rows:auto minmax(0,1fr) auto;width:calc(100% - 32px);max-width:720px;height:min(600px,calc(100% - 32px));box-sizing:border-box;overflow:hidden}.wbs-auto-editor-body{display:flex;flex-direction:column;min-height:0;overflow:hidden;padding:2px}.wbs-auto-editor-body>.wbs-auto-field{flex:0 0 auto}.wbs-auto-editor-body>.wbs-auto-steps-field{flex:1 1 0;min-height:0;margin-bottom:0}.wbs-auto-editor-body .wbs-auto-steps-field textarea[data-auto-field="steps"]{flex:1 1 0;height:0;min-height:0;resize:none;overflow:auto}.wbs-auto-editor-body textarea[data-auto-field="description"]{height:44px;min-height:0;resize:none;overflow:auto}.wbs-auto-trigger-options,.wbs-auto-schedule{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px}.wbs-auto-trigger-options label,.wbs-auto-schedule label{display:flex;align-items:center;gap:5px;cursor:pointer;min-height:22px}.wbs-auto-trigger-options input[type="checkbox"],.wbs-auto-schedule input[type="checkbox"]{width:13px;height:13px;margin:0;accent-color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-auto-schedule input[type="number"]{width:68px;height:25px;padding:3px 6px}.wbs-auto-schedule input:disabled{opacity:.5;cursor:not-allowed}.wbs-auto-editor-modal .wbs-modal-actions{margin-top:10px}',
    '.wbs-modal.wbs-auto-log-modal{display:grid;grid-template-rows:auto minmax(0,1fr);width:calc(100% - 32px);max-width:680px;height:min(560px,calc(100% - 32px));box-sizing:border-box}.wbs-auto-log-list{display:flex;flex-direction:column;gap:8px;min-height:0;overflow:auto;padding-right:2px}.wbs-auto-log-empty{display:flex;align-items:center;justify-content:center;min-height:160px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}.wbs-auto-log-run{padding:9px;border:1px solid var(--wb-border-subtle,#ededed);border-radius:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 30%,transparent)}.wbs-auto-log-head{display:flex;align-items:center;justify-content:space-between;gap:8px}.wbs-auto-log-status{font-size:11px;font-weight:650;color:var(--wb-icon-secondary,#666)}.wbs-auto-log-status.running{color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-auto-log-status.success,.wbs-auto-log-status.failed{color:var(--wb-icon-secondary,#666)}.wbs-auto-log-time{color:var(--wb-icon-tertiary,#888);font-size:10px}.wbs-auto-log-facts{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:5px;color:var(--wb-icon-tertiary,#888);font-size:10px}.wbs-auto-log-note{margin-top:7px;padding:6px 8px;border-radius:7px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}.wbs-auto-log-output{max-height:180px;margin:7px 0 0;padding:7px 8px;overflow:auto;border:1px solid var(--wb-border-subtle,#ededed);border-radius:7px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);font:10px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}',
    '.wbs-auto-log-fail{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;margin-top:6px;padding:6px 8px;border-radius:7px;background:color-mix(in srgb,#d48a19 10%,transparent);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;line-height:1.5;white-space:normal;overflow-wrap:anywhere}',
    '.wbs-auto-log-stage{flex:0 0 auto;font-weight:650}',
    '.wbs-auto-log-reason{min-width:0}',
    '.wbs-modal.wbs-auto-cap-modal{display:flex;flex-direction:column;width:calc(100% - 24px);max-width:none;height:min(560px,calc(100% - 28px));box-sizing:border-box}.wbs-auto-protocol{flex:1;min-height:0;margin:0 0 12px;padding:10px;overflow:auto;border:1px solid var(--wb-border-subtle,#ededed);border-radius:8px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);font:10px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}',
    'html.cb-dark .wbs-auto-row,html[data-theme="dark"] .wbs-auto-row,body[data-vscode-theme-name*="dark" i] .wbs-auto-row{background:color-mix(in srgb,var(--wb-bg-secondary,#202126) 50%,transparent)}html.cb-dark .wbs-auto-status.off,html[data-theme="dark"] .wbs-auto-status.off,body[data-vscode-theme-name*="dark" i] .wbs-auto-status.off{background:rgba(255,255,255,.08)}html.cb-dark .wbs-auto-protocol,html[data-theme="dark"] .wbs-auto-protocol,body[data-vscode-theme-name*="dark" i] .wbs-auto-protocol,html.cb-dark .wbs-auto-log-output,html[data-theme="dark"] .wbs-auto-log-output,body[data-vscode-theme-name*="dark" i] .wbs-auto-log-output{background:rgba(255,255,255,.06)}html.cb-dark .wbs-auto-log-run,html[data-theme="dark"] .wbs-auto-log-run,body[data-vscode-theme-name*="dark" i] .wbs-auto-log-run,html.cb-dark .wbs-auto-discovery-item,html[data-theme="dark"] .wbs-auto-discovery-item,body[data-vscode-theme-name*="dark" i] .wbs-auto-discovery-item{background:color-mix(in srgb,var(--wb-bg-secondary,#202126) 50%,transparent)}html.cb-dark .wbs-auto-field input,html.cb-dark .wbs-auto-field select,html.cb-dark .wbs-auto-field textarea,html.cb-dark .wbs-auto-discovery-search,html[data-theme="dark"] .wbs-auto-field input,html[data-theme="dark"] .wbs-auto-field select,html[data-theme="dark"] .wbs-auto-field textarea,html[data-theme="dark"] .wbs-auto-discovery-search,body[data-vscode-theme-name*="dark" i] .wbs-auto-field input,body[data-vscode-theme-name*="dark" i] .wbs-auto-field select,body[data-vscode-theme-name*="dark" i] .wbs-auto-field textarea,body[data-vscode-theme-name*="dark" i] .wbs-auto-discovery-search{background:var(--wb-bg-popover,#202126);border-color:var(--wb-border-subtle,rgba(255,255,255,.18));color:var(--wb-color-text-primary,#f2f3f5)}',
    '.wbs-auto-schedule{margin-top:5px}.wbs-auto-schedule [hidden]{display:none!important}.wbs-auto-weekdays{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;flex-basis:100%}.wbs-auto-schedule select{width:auto;max-width:100%;height:28px;padding:3px 7px;border:1px solid var(--wb-border-default,#ddd);border-radius:7px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit}.wbs-auto-schedule input[type="time"]{width:106px;height:28px;padding:3px 6px}.wbs-auto-schedule input[type="datetime-local"]{width:205px;max-width:100%;height:28px;padding:3px 6px}.wbs-auto-schedule label{max-width:100%}.wbs-auto-schedule-hint{flex-basis:100%;font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}.wbs-auto-schedule select:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:1px}',
    // 内置任务提示是这条只读弹窗里唯一的说明，字号要比 10px 的定时提示更大才读得清
    '.wbs-auto-builtin-notice{flex:0 0 auto;margin:0 0 8px;padding:8px 10px;border:1px solid var(--wb-border-subtle,#e7e7e7);border-radius:8px;background:var(--wb-bg-tertiary,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;line-height:1.55;overflow-wrap:anywhere}',
    '.wbs-auto-check input,.wbs-auto-trigger-options input[type="checkbox"],.wbs-auto-schedule input[type="checkbox"]{appearance:none;-webkit-appearance:none;display:inline-grid;place-content:center;flex:0 0 14px;width:14px;height:14px;margin:0;padding:0;border:1px solid var(--wb-border-default,#bbb);border-radius:4px;background:var(--wb-bg-popover,#fff);cursor:pointer}.wbs-auto-check input:checked,.wbs-auto-trigger-options input[type="checkbox"]:checked,.wbs-auto-schedule input[type="checkbox"]:checked{background:var(--wb-button-primary-bg,#1f1f1f);border-color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-auto-check input:checked:after,.wbs-auto-trigger-options input[type="checkbox"]:checked:after,.wbs-auto-schedule input[type="checkbox"]:checked:after{content:"";width:6px;height:3px;border-left:1.5px solid var(--wb-button-primary-fg,#fff);border-bottom:1.5px solid var(--wb-button-primary-fg,#fff);transform:translateY(-1px) rotate(-45deg)}.wbs-auto-check input:focus-visible,.wbs-auto-trigger-options input[type="checkbox"]:focus-visible,.wbs-auto-schedule input[type="checkbox"]:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:2px}',
    /* 免打扰：标题行右置批量开关 + 三列 grid 对齐（标题/小标题/开关，所有小标题左对齐） */
    /* 会话页：筛选 + 批量 + 列表 + 迁移/删除弹窗 */
    /* 筛选栏不能参与纵向压缩；切回全部时只让会话列表滚动。 */
    '.wbs-sess-filters{display:flex;flex-shrink:0;flex-wrap:nowrap;align-items:center;gap:8px;margin-bottom:10px;min-width:0;overflow-x:auto;scrollbar-width:thin}',
    '.wbs-sess-account-filter{flex:0 1 150px;min-width:120px}',
    '.wbs-sess-size-filter{flex:1.1 1 230px;min-width:220px}',
    '.wbs-sess-time-filter{flex:1 1 250px;min-width:240px}',
    '.wbs-sess-search-row{display:flex;align-items:center;gap:6px;flex-shrink:0;margin-bottom:8px;min-width:0}',
    '.wbs-sess-search{flex:1;min-width:0;padding:7px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-family:inherit;line-height:1.2}',
    '.wbs-sess-search:hover{border-color:var(--wb-border-strong,#bbb)}',
    '.wbs-sess-search:focus{outline:none;border-color:var(--wb-accent-blue,#4f86ff)}',
    '.wbs-sess-search-status{flex:0 1 auto;max-width:46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--wb-icon-tertiary,#999)}',
    '.wbs-sess-search-results{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:6px;margin-bottom:0;scrollbar-width:thin}',
    '.wbs-sess-search-results[hidden]{display:none!important}',
    '.wbs-sess-search-clear[hidden],#wbs-sess-search-clear[hidden]{display:none!important}',
    '.wbs-sess-list[hidden]{display:none!important}',
    '.wbs-sess-search-group{border:1px solid var(--wb-border-default,#e5e5e5);border-radius:10px;padding:6px 8px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 20%,transparent)}',
    '.wbs-sess-search-group-head{display:flex;align-items:center;gap:6px;padding:2px 2px 6px;border-bottom:1px dashed var(--wb-border-subtle,#eee);margin-bottom:4px}',
    '.wbs-sess-search-group-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-search-hit{display:block;width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid transparent;border-radius:8px;background:transparent;text-align:left;font:inherit;cursor:pointer}',
    '.wbs-sess-search-hit:hover,.wbs-sess-search-hit:focus-visible{background:var(--wb-bg-hover,#f5f5f5);outline:none}',
    '.wbs-sess-search-hit-title{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-search-hit-snippet{display:-webkit-box;margin-top:2px;overflow:hidden;overflow-wrap:anywhere;-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:12px;line-height:1.45;color:var(--wb-icon-secondary,#666)}',
    '.wbs-sess-search-hit-meta{display:block;margin-top:2px;font-size:12px;color:var(--wb-icon-tertiary,#999);white-space:nowrap}',
    '.wbs-sess-search-empty{padding:14px 8px;text-align:center;font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}',
    /* 会话页/模型页：卡片与列表贴底，减少底部留白 */
    '.wbs-pane[data-pane="sessions"]{padding-bottom:1px}',
    '.wbs-pane[data-pane="sessions"] > .wbs-pcard{margin-bottom:0;padding-bottom:4px}',
    '.wbs-pane[data-pane="sessions"] .wbs-sess-list{margin-bottom:0}',
    /* 批量操作行按钮与「批量操作」按钮同高 */
    '.wbs-sess-toolbar .wbs-sess-bbtn,#wbs-sess-batchbar .wbs-sess-bbtn{height:30px;padding:0 12px}',
    /* 会话页卡片纵向撑满面板剩余高度，列表 flex 吸收多余空间 */
    '.wbs-pane[data-pane="sessions"] > .wbs-pcard{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}',
    /* 本地暂存兜底：CodeDaddy 没有官方队列，列表必须可见才能取出提示词。
       选择器要压过上面的「会话页卡片撑满高度」规则，否则隐藏时仍会被 display:flex 拽出来。 */
    // 灵感暂存图标按钮：固定 28px 仅图标，不随 hover 滑出文字（native 工具栏 24px）
    // 灵感暂存：输入框灵感浮层行样式；仅当前会话、无来源会话标签与范围切换。
    // 直接发送图标：与快捷短语行内图标同款 24px 圆角小钮，主题强调色。
    // 删除图标：中性 24px 小钮，hover 才显红，避免抢直接发送的主操作。
    // 悬浮某条灵感的左侧小窗：与快捷短语悬浮预览同款，长文可上下滚动查看全文。
    // 灵感浮层：与快捷短语同款玻璃表面，但比快捷短语（280px）更收敛，避免遮挡输入框；
    // 标题 + 紧凑列表 + 底部文字动作，不设范围切换。
    '.wbs-sess-filter-row{display:flex;align-items:center;gap:8px}',
    '.wbs-sess-flabel{font-size:12px;color:var(--wb-icon-tertiary,#999);flex-shrink:0;width:28px}',
    /* 账号筛选：Select 下拉（尺寸参考主题页「更换头像」按钮） */
    '.wbs-sess-select{flex:1;min-width:0;padding:7px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;cursor:pointer;transition:border-color .15s,background .15s,color .15s;font-family:inherit;line-height:1.2}',
    '.wbs-sess-select:hover{border-color:var(--wb-border-strong,#bbb)}',
    /* 焦点环跟随主题文字色，不引一套外来蓝；与列表行、菜单项的焦点环同一口径。 */
    '.wbs-sess-select:focus-visible{outline:none;border-color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 38%,transparent);box-shadow:0 0 0 3px color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent)}',
    // 原生下拉弹层由系统画，深色主题下是亮蓝高亮条。Chromium 135 起可以接管：
    // 只重上色，不换控件——值、change、禁用态仍走原生 select，四产品语义不变。
    '@supports (appearance:base-select){' +
      '.wbs-sess-select,.wbs-sess-select::picker(select){appearance:base-select;font-family:inherit}' +
      '.wbs-sess-select{display:inline-flex;align-items:center;gap:6px;padding-right:8px}' +
      // 值文本不折行：执行范围这类长选项在窄档里会把控件撑成两行，弹层跟着错位。
      '.wbs-sess-select selectedcontent{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      // 原生三角是 UA 画的实心块，挨着目标账号按钮的线条箭头像两套控件：
      // 换成同一条 mask 箭头，颜色跟随主题图标色，开合转同一个角度。
      '.wbs-sess-select::picker-icon{content:\'\';flex:0 0 12px;width:12px;height:12px;margin:0 0 0 auto;background:currentColor;color:var(--wb-icon-tertiary,#999);-webkit-mask:' + WBS_CARET_MASK + ' center/12px 12px no-repeat;mask:' + WBS_CARET_MASK + ' center/12px 12px no-repeat;transition:transform .15s}' +
      '.wbs-sess-select:open::picker-icon{transform:rotate(180deg)}' +
      '.wbs-sess-select:open{border-color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 26%,transparent)}' +
      '.wbs-sess-select::picker(select){margin:4px 0 0;padding:4px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:10px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);box-shadow:0 12px 28px rgba(0,0,0,.26)}' +
      '.wbs-sess-select option{display:flex;align-items:center;min-height:28px;padding:5px 9px;border-radius:7px;background:transparent;color:var(--wb-color-text-secondary,#555);font-size:12px;line-height:1.4}' +
      '.wbs-sess-select option:hover,.wbs-sess-select option:focus{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}' +
      '.wbs-sess-select option:checked{background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent);color:var(--wb-color-text-primary,#1f1f1f);font-weight:600}' +
    '}',
    '.wbs-sess-seg-btn{flex:0 0 auto;padding:6px 4px;border:none;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:12px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;white-space:nowrap}',
    '.wbs-sess-seg-btn:hover{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-seg-btn.active{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 4px rgba(0,0,0,.2)}',
    '.wbs-sess-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:8px}',
    /* 同步定时任务：主界面常驻一行，跟在筛选行下面；下拉与开关同高。 */
    // 窄档按自身宽度（不是视口）改排：容器查询读的是这一行实际可用宽度。
    '.wbs-sess-syncbar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex-shrink:0;margin:0 0 8px;min-width:0;container-type:inline-size}',
    '.wbs-sess-syncbar[hidden]{display:none!important}',
    /* 同步方式与目标账号：一行放得下，下拉文字不折行、不把行撑高。 */
    '.wbs-sess-linkbar{gap:8px;margin:0 0 6px}',
    /* 筛选行的标签固定 28px 是为了三列对齐；同步行只有一列，固定宽度会把
       「同步方式」「执行范围」压成竖排两行字，这里改成按内容自适应。 */
    '.wbs-sess-linkbar .wbs-sess-flabel,.wbs-sess-syncbar>.wbs-sess-flabel{width:auto;min-width:0;white-space:nowrap}',
    // 三档切换：与账号页语言切换共用 .wbs-sess-seg-btn，这里只加容器与选中态。
    '.wbs-sess-seg{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto;height:30px;padding:2px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 4%,transparent)}',
    '.wbs-sess-seg .wbs-sess-seg-btn{height:24px;padding:0 9px;border-radius:7px;line-height:1;color:var(--wb-color-text-secondary,#666);font-weight:600}',
    '.wbs-sess-seg .wbs-sess-seg-btn:hover:not(:disabled){color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-seg .wbs-sess-seg-btn.active{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 4px rgba(0,0,0,.18)}',
    '.wbs-sess-seg .wbs-sess-seg-btn[hidden]{display:none!important}',
    '.wbs-sess-seg .wbs-sess-seg-btn:disabled{opacity:.45;cursor:default}',
    '.wbs-sess-graph-btn{height:30px;padding:0 10px;gap:5px;flex:0 0 auto}',
    '.wbs-sess-graph-btn svg{flex:0 0 auto;opacity:.8}',
    '.wbs-sess-graph-btn:hover svg{opacity:1}',
    // 全局折叠是纯图标按钮：搜索行已经有两个文字按钮，再加文字会挤掉搜索框。
    '.wbs-sess-fold{flex:0 0 auto;width:30px;padding:0;justify-content:center}',
    '.wbs-sess-fold-icon{transition:transform .15s}',
    '.wbs-sess-fold:disabled{opacity:.45;cursor:default}',
    '.wbs-sess-targetswrap{position:relative;display:inline-flex;flex:0 0 auto}',
    '.wbs-sess-targetswrap[hidden]{display:none!important}',
    '.wbs-sess-targets-btn{height:30px;max-width:170px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 9px 0 11px;gap:5px}',
    '.wbs-sess-targets-label{min-width:0;overflow:hidden;text-overflow:ellipsis}',
    // 箭头带开合旋转：只有它能让这一格看起来是「点开有东西」，而不是一段文字。
    '.wbs-sess-caret{flex:0 0 auto;color:var(--wb-icon-tertiary,#999);transition:transform .15s}',
    '.wbs-sess-targets-btn[aria-expanded="true"] .wbs-sess-caret{transform:rotate(180deg)}',
    /* 行 / 组头连接胶囊：已连接时画目标账号头像堆叠，未连接时画同步箭头。 */
    '.wbs-sess-link{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;height:26px;min-width:26px;margin-top:-1px;padding:0 4px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-icon-tertiary,#999);cursor:pointer;transition:background .15s,color .15s;font:inherit}',
    '.wbs-sess-link:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-link:focus-visible{outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 50%,transparent);outline-offset:1px}',
    '.wbs-sess-link.is-on{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-link-stack{display:inline-flex;align-items:center}',
    '.wbs-sess-link-av{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-left:-5px;border:1px solid var(--wb-bg-popover,#fff);border-radius:50%;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 12%,transparent);color:var(--wb-color-text-primary,#1f1f1f);font-size:10px;font-weight:700;line-height:1}',
    '.wbs-sess-link-av:first-child{margin-left:0}',
    '.wbs-sess-link-more,.wbs-sess-link-none{background:transparent;color:var(--wb-color-text-secondary,#666);font-size:10px}',
    // 「全部账号」只有一枚标签：背景用主题文字色淡底，和头像堆叠一眼能区分。
    '.wbs-sess-link-all{width:auto;min-width:18px;padding:0 3px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 14%,transparent);color:var(--wb-color-text-primary,#1f1f1f);font-size:10px;letter-spacing:-.2px}',
    '.wbs-sess-rowdel{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:26px;height:26px;margin-top:-1px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-icon-tertiary,#888);cursor:pointer;opacity:.55;transition:background .15s,color .15s,opacity .15s}',
    '.wbs-sess-row:hover .wbs-sess-rowdel,.wbs-sess-rowdel:focus-visible{opacity:1}',
    '.wbs-sess-rowdel:hover{background:color-mix(in srgb,#ff6b6b 12%,transparent);color:#ff6b6b}',
    '.wbs-sess-rowdel:focus-visible{outline:2px solid color-mix(in srgb,#ff6b6b 55%,transparent);outline-offset:1px}',
    // 行内导出：与删除同尺寸同位置，平时淡出，悬停/聚焦才实显。
    '.wbs-sess-rowexport{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:26px;height:26px;margin-top:-1px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-icon-tertiary,#888);cursor:pointer;opacity:.55;transition:background .15s,color .15s,opacity .15s}',
    '.wbs-sess-row:hover .wbs-sess-rowexport,.wbs-sess-rowexport:focus-visible{opacity:1}',
    '.wbs-sess-rowexport:hover{background:var(--wb-bg-hover,#f0f0f0);color:var(--wb-icon-secondary,#555)}',
    '.wbs-sess-rowexport:focus-visible{outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 45%,transparent);outline-offset:1px}',
    // 组头按钮：导出/删除都是图标按钮，与折叠三角同高；组名右侧顺序为 连接 导出 删除 大小 活动。
    '.wbs-sess-groupbtn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-icon-tertiary,#888);cursor:pointer;opacity:.6;transition:background .15s,color .15s,opacity .15s}',
    '.wbs-sess-group-head:hover .wbs-sess-groupbtn,.wbs-sess-groupbtn:focus-visible{opacity:1}',
    '.wbs-sess-groupbtn:hover{background:var(--wb-bg-hover,#f0f0f0);color:var(--wb-icon-secondary,#555)}',
    '.wbs-sess-groupdel:hover{background:color-mix(in srgb,#ff6b6b 12%,transparent);color:#ff6b6b}',
    '.wbs-sess-groupbtn:focus-visible{outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 45%,transparent);outline-offset:1px}',
    '.wbs-sess-groupsize{flex:0 0 auto;white-space:nowrap;font-size:12px;font-variant-numeric:tabular-nums;color:var(--wb-color-text-secondary,#667085)}',
    /* 连接浮层：挂在 body 上，深浅色跟随面板外观属性。 */
    // 账号有几颗就列几行：窄浮层里名字被截成半截反而要多点几下才能确认。
    '.wbs-sess-pop{position:fixed;z-index:2147483647;box-sizing:border-box;width:300px;max-width:calc(100vw - 16px);padding:12px;border:1px solid var(--wb-border-strong,#bbb);border-radius:10px;background:var(--wb-bg-popover,#fff);box-shadow:0 12px 32px rgba(0,0,0,.4);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-pop[hidden]{display:none!important}',
    '.wbs-sess-pop-title{font-size:12px;font-weight:650;margin-bottom:6px}',
    '.wbs-sess-pop-note{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);margin-bottom:6px;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-sess-pop-note[hidden]{display:none!important;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-sess-pop-list{display:flex;flex-direction:column;gap:2px;max-height:302px;overflow-y:auto;overscroll-behavior:contain;margin-bottom:10px}',
    '.wbs-sess-pop-row{display:flex;align-items:center;gap:8px;min-height:32px;padding:0 5px;border-radius:7px;font-size:12px;cursor:pointer}',
    '.wbs-sess-pop-row:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-sess-pop-row input{width:15px;height:15px;flex:0 0 15px;margin:0;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
    '.wbs-sess-pop-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-sess-pop-empty{padding:8px 4px;font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}',
    '.wbs-sess-pop-actions{display:flex;align-items:center;gap:6px}',
    '.wbs-sess-pop-actions .wbs-sess-bbtn{height:28px;padding:0 10px}',
    '.wbs-sess-pop-disconnect{margin-right:auto;color:#ff6b6b;border-color:color-mix(in srgb,#ff6b6b 45%,transparent)}',
    '.wbs-sess-pop-disconnect[hidden]{display:none!important}',
    '.wbs-sess-pop-apply{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);border-color:transparent}',
    '.wbs-sess-pop-apply:disabled{opacity:.5;cursor:wait}',
    /* ---------- 连接图：大窗口里用连线表示会话/工作区与账号 ---------- */
    // 根节点是 2147483647：挂到 body 的浮层必须同为最高层、且在 DOM 末尾才画得出来。
    // .wbs-modal-mask 的 2147483646 定义在这之后，选择器要压过它。
    '.wbs-modal-mask.wbs-conn-mask{z-index:2147483647;padding:16px}',
    '.wbs-modal-mask.wbs-conn-mask:focus{outline:none}',
    '.wbs-modal.wbs-conn-modal{display:flex;flex-direction:column;box-sizing:border-box;width:min(1180px,calc(100vw - 24px));height:min(820px,calc(100vh - 24px));padding:0;border:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 9%,transparent);border-radius:16px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);box-shadow:0 28px 80px rgba(0,0,0,.45);overflow:hidden}',
    // 图里没有可复制的文本：拖动视图或框选一段时不再闪出蓝色选区，也就不会弹出
    // 宿主的复制工具条。搜索框仍照常选字。
    '.wbs-conn-mask,.wbs-conn-mask *{user-select:none;-webkit-user-select:none}',
    '.wbs-conn-mask .wbs-conn-search{user-select:text;-webkit-user-select:text}',
    '.wbs-conn-head{position:relative;z-index:2;display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex:0 0 auto;padding:14px 16px 10px;background:linear-gradient(180deg,color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 9%,transparent),transparent);border-bottom:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 6%,transparent)}',
    '.wbs-conn-heading{display:flex;flex-direction:column;gap:2px;min-width:0}',
    '.wbs-conn-titlerow{display:flex;align-items:center;gap:8px;min-width:0}',
    '.wbs-conn-mark{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;border-radius:8px;background:linear-gradient(135deg,color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 88%,#fff),color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 52%,#9aa8d8));color:#fff;box-shadow:0 2px 8px color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 24%,transparent)}',
    '.wbs-conn-ro{display:inline-flex;align-items:center;height:18px;padding:0 8px;border:1px solid color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 45%,transparent);border-radius:999px;background:color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 13%,transparent);color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 82%,var(--wbs-theme-accent,#4d6bfe));font-size:10px;font-weight:700;line-height:1;letter-spacing:.03em;white-space:nowrap}',
    '.wbs-conn-ro[hidden]{display:none!important}',
    '.wbs-conn-heading .wbs-modal-title{padding:0;margin:0;font-size:13px;font-weight:700;letter-spacing:.01em}',
    '.wbs-conn-sub{font-size:12px;color:var(--wb-color-text-secondary,#777);padding-left:32px;line-height:1.5}',
    '.wbs-conn-x{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer;transition:background .12s,color .12s}',
    '.wbs-conn-x:hover{background:color-mix(in srgb,var(--wb-color-error,#d93026) 12%,transparent);border-color:color-mix(in srgb,var(--wb-color-error,#d93026) 30%,transparent);color:var(--wb-color-error,#d93026)}',
    '.wbs-conn-hint{position:relative;z-index:2;display:flex;align-items:center;gap:6px;flex:0 0 auto;padding:0 16px 10px;font-size:12px;color:var(--wb-color-text-secondary,#777);letter-spacing:.01em;overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
    '.wbs-conn-sep{opacity:.5}',
    // 提示行右侧的缩放读数与复位：滚轮缩放、右键拖动之外留一个能回到全貌的入口。
    '.wbs-conn-tools{margin-left:auto;display:flex;align-items:center;gap:6px;flex:0 0 auto}',
    '.wbs-conn-zoom{font-size:11px;font-variant-numeric:tabular-nums;color:var(--wb-color-text-tertiary,#999)}',
    '.wbs-conn-tool{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer;transition:background .12s,color .12s}',
    '.wbs-conn-tool:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-conn-tool:active{transform:scale(.94)}',
    '.wbs-conn-canvas.is-panning{cursor:grabbing}',
    '.wbs-conn-canvas.is-marquee{cursor:crosshair}',
    '.wbs-conn-canvas.is-marquee .wbs-conn-node{cursor:crosshair}',
    // 框选覆盖层：屏幕坐标绝对定位，虚线边框半透明底，不接指针事件。
    '.wbs-conn-marquee{position:absolute;left:0;top:0;z-index:2;box-sizing:border-box;border:1.5px dashed color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 78%,var(--wb-color-text-primary,#1f1f1f));background:color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 14%,transparent);border-radius:3px;pointer-events:none}',
    '.wbs-conn-marquee[hidden]{display:none!important}',
    '.wbs-conn-accbar{opacity:1}',
    // 主体分三栏：左栏图层（工作区与会话，固定 208px），中间画布，右栏账号（独立一栏，与画布同侧）。
    // 窄窗口收掉两侧图层，图仍占满。
    '.wbs-conn-body{display:flex;align-items:stretch;gap:10px;flex:1 1 auto;min-height:0;margin:0 16px}',
    '.wbs-conn-layers{display:flex;flex-direction:column;flex:0 0 208px;min-height:0;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:12px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 78%,transparent);overflow:hidden}',
    '.wbs-conn-layers.wbs-conn-layers-acc{flex:0 0 186px}',
    '.wbs-conn-layers-acc .wbs-conn-layers-list{padding-top:6px}',
    // 池里没有逐颗账号的连接，右栏整栏收起，只留左栏与画布。
    '.wbs-conn-mask.is-readonly .wbs-conn-layers-acc{display:none}',
    // 行首色块：账号是一根实色竖条，工作区与会话是多块竖排的颜色，选中时加宽点亮。
    '.wbs-conn-rowmark{display:inline-flex;flex-direction:column;gap:1px;flex:0 0 4px;width:4px;height:15px;margin:0 2px 0 1px;border-radius:2px;overflow:hidden;opacity:.7;transition:opacity .12s}',
    '.wbs-conn-rowmark i{display:block;flex:1 1 0;min-height:2px}',
    '.wbs-conn-layerrow.is-focus .wbs-conn-rowmark{opacity:1;flex:0 0 5px;width:5px}',
    '.wbs-conn-layerrow:hover .wbs-conn-rowmark{opacity:.95}',
    '.wbs-conn-layers-head{display:flex;align-items:center;gap:4px;flex:0 0 auto;padding:6px 6px 6px 8px;border-bottom:1px solid var(--wb-border-subtle,#eee)}',
    '.wbs-conn-search{flex:1 1 auto;min-width:0;height:24px;padding:0 6px;border:1px solid var(--wb-border-default,#e0e0e0);border-radius:6px;background:var(--wb-bg-input,transparent);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px}',
    '.wbs-conn-search:focus{outline:none;border-color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 40%,transparent)}',
    '.wbs-conn-layers-list{flex:1 1 auto;min-height:0;overflow:auto;padding:4px 4px 8px}',
    '.wbs-conn-layersec{margin-bottom:2px}',
    '.wbs-conn-layerhead{display:flex;align-items:center;gap:4px;width:100%;height:24px;padding:0 4px;border:0;border-radius:6px;background:transparent;color:var(--wb-color-text-secondary,#666);font-size:11px;font-weight:650;cursor:pointer;text-align:left}',
    // 段头一行两件：折叠按钮占满，右侧一枚眼睛管整段显隐。按钮不能套按钮，所以并排。
    '.wbs-conn-layerheadrow{display:flex;align-items:center;gap:2px;padding-right:4px}',
    '.wbs-conn-layerheadrow>.wbs-conn-layerhead{flex:1 1 auto;width:auto;min-width:0}',
    '.wbs-conn-seceye{width:22px;height:22px;flex:0 0 auto}',
    // 全览是个带字的按钮，不是 22px 图标位。
    '.wbs-conn-fit{width:auto;padding:0 10px;height:24px;font:inherit;font-size:11px;font-weight:600;border:1px solid color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 32%,var(--wb-border-subtle,#e5e5e5));border-radius:999px;color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 80%,var(--wbs-theme-accent,#4d6bfe));background:color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 7%,transparent)}',
    '.wbs-conn-fit:hover{background:color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 16%,transparent);border-color:color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 52%,transparent)}',
    // 池开启时图只读：连线不再可点，节点仍可选中查看（选出来看连接不写规则）。
    '.wbs-conn-layerhead:hover{background:var(--wb-bg-hover,#f0f0f0)}',
    '.wbs-conn-layersec-icon{flex:0 0 auto;transition:transform .15s}',
    '.wbs-conn-layersec.is-closed .wbs-conn-layersec-icon{transform:rotate(-90deg)}',
    '.wbs-conn-layersec.is-closed .wbs-conn-layersec-body{display:none}',
    '.wbs-conn-layerhead-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-conn-layercount{flex:0 0 auto;font-size:10px;font-variant-numeric:tabular-nums;color:var(--wb-icon-tertiary,#999)}',
    '.wbs-conn-layerrow{display:flex;align-items:center;gap:4px;height:22px;padding:0 4px 0 2px;border-radius:6px;cursor:pointer}',
    '.wbs-conn-layerrow:hover{background:var(--wb-bg-hover,#f0f0f0)}',
    // 选中态用这一行自己的账号色（工作区与会话取连着的账号里第一颗的色），不再统一成主题色；
    // 多账号的行走行首多色块，不再加单色左侧竖条。
    '.wbs-conn-layerrow.is-focus{background:var(--wbs-row-tint,color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent));box-shadow:inset 2px 0 0 var(--wbs-row-accent,var(--wb-color-text-primary,#1f1f1f))}',
    '.wbs-conn-layerrow.is-multi.is-focus{box-shadow:none}',
    '.wbs-conn-layerlabel{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--wb-color-text-primary,#1f1f1f)}',
    // 行内眼睛与段头眼睛同尺寸、同右边距：每一行的眼睛和段头的整段眼睛落在同一条竖线上。
    '.wbs-conn-eye{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 78%,transparent);cursor:pointer;transition:background .12s,color .12s}',
    '.wbs-conn-eye:hover{background:var(--wb-bg-hover,#e8e8e8);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-conn-eye.is-off{color:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 40%,transparent)}',
    '.wbs-conn-layerrow.is-off .wbs-conn-layerlabel{opacity:.45;text-decoration:line-through}',
    '.wbs-conn-layerempty{padding:2px 6px 4px;font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}',
    '@media (max-width:720px){.wbs-conn-layers{display:none}}',
    // 画布底色：细网格 + 顶部一层很淡的主色光，图不至于是一张白纸。
    '.wbs-conn-canvas{position:relative;flex:1 1 auto;min-width:0;min-height:0;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:14px;overflow:hidden;background-color:color-mix(in srgb,var(--wb-bg-secondary,#f5f6f8) 90%,var(--wb-bg-popover,#fff));background-image:radial-gradient(color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent) 1px,transparent 1.4px),radial-gradient(95% 70% at 12% -4%,color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 8%,transparent),transparent 62%),radial-gradient(80% 65% at 102% 104%,color-mix(in srgb,#7b89bd 8%,transparent),transparent 58%),linear-gradient(180deg,color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 2%,transparent),transparent 58%);background-size:18px 18px,100% 100%,100% 100%,100% 100%}',
    '.wbs-conn-svg{display:block}',
    // 世界层：连线 Canvas 与节点 SVG 一起放在里面，四周外扩 CONN_PAD（与 JS 常量保持一致），
    // 手势期间只对它做合成层 transform，落定后再把视图写回 SVG/Canvas 做矢量重绘。
    '.wbs-conn-world{position:absolute;left:-192px;top:-192px;width:calc(100% + 384px);height:calc(100% + 384px);transform-origin:0 0;z-index:0;will-change:transform}',
    // 手势中节点不接指针事件、不跑悬停过渡：合成层平移缩放时不会因为指针掠过节点触发重绘。
    '.wbs-conn-canvas.is-gesturing .wbs-conn-node{pointer-events:none}',
    '.wbs-conn-canvas.is-gesturing .wbs-conn-node rect{transition:none}',
    // 两层：连线在 Canvas 上（没有命中需求，一次描完），节点在 svg 上（要命中、要连选、要文字）。
    '.wbs-conn-edges,.wbs-conn-svg{position:absolute;left:0;top:0;width:100%;height:100%}',
    '.wbs-conn-edges{z-index:0;pointer-events:none;display:block}',
    '.wbs-conn-svg{z-index:1}',
    // 悬停说明：这条线是谁、连到哪、为什么在。点外不遮挡，指针事件一律穿透。
    '.wbs-conn-tip{position:absolute;z-index:3;max-width:240px;padding:8px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:10px;background:var(--wb-bg-popover,#fff);box-shadow:0 12px 30px color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 18%,transparent);font-size:11px;line-height:1.55;color:var(--wb-color-text-secondary,#666);pointer-events:none}',
    '.wbs-conn-tip[hidden]{display:none!important}',
    '.wbs-conn-tip-line+.wbs-conn-tip-line{margin-top:2px}',
    '.wbs-conn-tip-line.is-title{font-weight:650;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-conn-empty{position:absolute;left:0;top:0;bottom:0;width:58%;display:flex;align-items:center;justify-content:center;padding:0 16px;color:var(--wb-color-text-secondary,#666);font-size:12px;text-align:center;pointer-events:none;line-height:1.5}',
    '.wbs-conn-node{cursor:pointer}',
    '.wbs-conn-node.is-dim{opacity:.42}',
    '.wbs-conn-node.is-lit rect{stroke:var(--wb-color-text-primary,#1f1f1f);stroke-width:1.8}',
    '.wbs-conn-node rect{fill:var(--wb-bg-popover,#fff);stroke:var(--wb-border-default,#e5e5e5);stroke-width:1.15;transition:stroke .12s,fill .12s}',
    '.wbs-conn-node:hover rect{stroke:color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 55%,var(--wb-border-strong,#a8a8a8))}',
    '.wbs-conn-node:hover{filter:brightness(1.04)}',
    '.wbs-conn-node.is-workspace rect{fill:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 6%,var(--wb-bg-popover,#fff))}',
    // 选中不靠换色：加粗描边 + 一圈很淡的外光，外光取这颗账号或这组账号自己的色，
    // 不再统一成主题绿；账号节点整颗按自己的颜色亮起来，颜色始终对得上连线。
    '.wbs-conn-node.is-picked rect{stroke:var(--wb-color-text-primary,#1f1f1f);stroke-width:2}',
    '.wbs-conn-node.is-picked .wbs-conn-sessbar,.wbs-conn-node.is-picked .wbs-conn-wsbar{opacity:1}',
    '.wbs-conn-node.is-picked{filter:drop-shadow(0 0 7px var(--wbs-conn-glow,color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 46%,transparent)))}',
    // 账号节点按自己的颜色染：淡底与描边由行内样式给，这里只管层次与悬停。
    '.wbs-conn-acc rect{fill-opacity:1}',
    '.wbs-conn-acc .wbs-conn-accbg{stroke-width:1.2}',
    '.wbs-conn-acc:hover .wbs-conn-accbg{stroke-width:1.9}',
    '.wbs-conn-acc.is-picked .wbs-conn-accbg{stroke-width:2.2}',
    '.wbs-conn-acc.is-picked .wbs-conn-accdot{stroke:var(--wb-bg-popover,#fff);stroke-width:1.8}',
    '.wbs-conn-accdot{stroke:var(--wb-bg-popover,#fff);stroke-width:1.3}',
    '.wbs-conn-accring{fill:none;stroke-width:1.3;opacity:.9;pointer-events:none}',
    '.wbs-conn-acc.is-picked .wbs-conn-accring{opacity:1;stroke-width:1.9}',
    '.wbs-conn-badgepill{stroke:none;pointer-events:none}',
    '.wbs-conn-acc .wbs-conn-badge{font-weight:700;font-size:10px}',
    // 工作区与会话左边那道竖条与分组框：一组会话圈在一起，才看得出「这几条属于同一个空间」。
    '.wbs-conn-wsbar,.wbs-conn-sessbar{opacity:.95}',
    '.wbs-conn-wsbar{fill:var(--wb-color-text-primary,#1f1f1f);opacity:.5}',
    '.wbs-conn-sessbar{fill:var(--wb-border-strong,#b8b8b8)}',
    '.wbs-conn-frame{fill:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 3%,transparent);stroke:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 16%,transparent);stroke-width:1.2;stroke-dasharray:5 4}',
    '.wbs-conn-frame.is-dim{opacity:.3}',
    '.wbs-conn-label{font-size:12px;fill:var(--wb-color-text-primary,#1f1f1f);dominant-baseline:middle}',
    '.wbs-conn-label.is-ws{font-weight:700;letter-spacing:.01em}',
    '.wbs-conn-badge{font-size:10px;fill:var(--wb-color-text-secondary,#777);dominant-baseline:middle;font-weight:600}',
    '.wbs-conn-avatar{font-size:10px;font-weight:700;fill:var(--wb-color-text-primary,#1f1f1f);dominant-baseline:middle}',

    '.wbs-conn-foot{display:flex;align-items:center;gap:8px;flex:0 0 auto;min-height:46px;padding:9px 16px 12px;margin-top:6px;border-top:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 6%,transparent);font-size:12px;color:var(--wb-color-text-secondary,#666)}',
    '.wbs-conn-foot-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    // 选中工具条：贴在画布右上，选中才出现，删除与取消选择都在这里。
    '.wbs-conn-selbar{position:absolute;right:10px;top:10px;z-index:4;display:flex;align-items:center;flex-wrap:wrap;gap:6px;max-width:calc(100% - 20px);padding:6px 7px 6px 12px;border:1px solid color-mix(in srgb,var(--wbs-theme-accent,#4d6bfe) 34%,var(--wb-border-default,#e5e5e5));border-radius:11px;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 94%,var(--wbs-theme-accent,#4d6bfe));box-shadow:0 10px 30px rgba(0,0,0,.24);font-size:11px;line-height:1.5;white-space:normal;overflow:visible;box-sizing:border-box}',
    '.wbs-conn-selbar[hidden]{display:none!important}',
    '.wbs-conn-selbar-text{min-width:0;color:var(--wb-color-text-secondary,#666);font-weight:600;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-conn-selbar .wbs-modal-danger:hover{background:color-mix(in srgb,var(--wb-color-error,#d93026) 14%,transparent);border-color:color-mix(in srgb,var(--wb-color-error,#d93026) 55%,transparent);color:var(--wb-color-error,#d93026)}',
    '.wbs-conn-selbar .wbs-modal-btn{height:22px;padding:0 9px;font-size:11px;flex:0 0 auto;white-space:nowrap}',
    '.wbs-conn-selbar .wbs-modal-btn:disabled{opacity:.5;cursor:wait;pointer-events:none}',
    '.wbs-conn-selbar.is-busy{border-color:color-mix(in srgb,var(--wb-border-strong,#bbb) 60%,transparent)}',
    '.wbs-conn-selbar .wbs-conn-disconnect-btn{color:color-mix(in srgb,var(--wb-color-error,#d93026) 86%,var(--wb-color-text-primary,#1f1f1f));border-color:color-mix(in srgb,var(--wb-color-error,#d93026) 46%,transparent)}',
    // 确认条贴着那条待确认的线放：图里就地确认，不用把眼神拉到右下角。
    '.wbs-conn-confirm{position:absolute;left:0;top:0;z-index:4;display:flex;align-items:center;flex-wrap:wrap;gap:6px;max-width:calc(100% - 16px);padding:6px 7px 6px 11px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:11px;background:var(--wb-bg-popover,#fff);box-shadow:0 10px 30px rgba(0,0,0,.26);font-size:11px;line-height:1.5;white-space:normal;overflow:visible;cursor:default;box-sizing:border-box}',
    '.wbs-conn-confirm[hidden]{display:none!important}',
    '.wbs-conn-confirm.is-danger{border-color:color-mix(in srgb,var(--wb-color-error,#d93026) 42%,var(--wb-border-default,#e5e5e5))}',
    '.wbs-conn-confirm-text{font-weight:650;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-conn-confirm-note{color:var(--wb-color-text-secondary,#6b6b6b)}',
    '.wbs-conn-confirm .wbs-modal-btn{height:22px;padding:0 9px;font-size:11px}',
    '.wbs-conn-confirm .wbs-modal-btn:disabled{opacity:.5;cursor:wait}',
    '.wbs-sess-official-scope{display:flex;align-items:center;flex-wrap:nowrap;gap:8px;margin:0;min-width:0;flex:0 1 auto}',
    '.wbs-sess-official-scope[hidden]{display:none!important}',
    '.wbs-sess-official-scope .wbs-sess-flabel{width:auto;flex:0 0 auto;white-space:nowrap}',
    // 窄档优先让下拉自己收（文字已单行省略），而不是把标签和下拉拆到两行。
    '.wbs-sess-official-scope .wbs-sess-scope-select{flex:0 1 auto;width:auto;min-width:0;max-width:190px;height:30px;padding:0 26px 0 10px;white-space:nowrap}',
    /* 列表按钮紧跟在执行范围下拉后面，不再靠 margin-left:auto 顶到行尾 */
    '.wbs-sess-syncbar>.wbs-sess-official-list{flex:0 0 auto;height:30px;padding:0 10px;gap:5px;font-size:12px;color:var(--wb-color-text-secondary,#555)}',
    '.wbs-sess-syncbar>.wbs-sess-official-list svg{flex:0 0 auto;opacity:.75}',
    '.wbs-sess-syncbar>.wbs-sess-official-list:hover svg{opacity:1}',
    // .wbs-sess-bbtn 是 inline-flex，会压过 UA 的 [hidden]{display:none}：能力缺失时必须显式收起。
    '.wbs-sess-official-list[hidden]{display:none!important}',
    '.wbs-sess-official-scope .wbs-sess-flabel[hidden],.wbs-sess-official-scope .wbs-sess-scope-select[hidden]{display:none!important}',
    // 面板被窗口宽度压到内容区约 300px 时三件控件放不进一行：收起「执行范围」标签
    // （下拉自带 aria-label），留出空间让下拉按文字自然宽度显示、不截字；任务列表
    // 按钮退到第二行，文字照常可读。
    '@container (max-width:430px){.wbs-sess-official-scope .wbs-sess-flabel{display:none}}',
    '#wbs-oat-mask[hidden]{display:none!important}',
    '.wbs-modal.wbs-oat-modal{box-sizing:border-box;display:grid;grid-template-rows:auto auto minmax(0,1fr);gap:12px;width:calc(100% - 28px);max-width:660px;height:auto;max-height:min(620px,calc(100% - 24px));padding:14px;overflow:hidden}',
    '.wbs-oat-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;min-height:0}',
    '.wbs-oat-heading{display:flex;flex-direction:column;gap:3px;min-width:0}',
    '.wbs-oat-heading .wbs-modal-title{padding:0;margin:0}',
    '.wbs-oat-sub{display:flex;flex-wrap:wrap;align-items:center;gap:0 10px;font-size:12px;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
    '.wbs-oat-sub-note{color:#bf7a10}',
    '.wbs-oat-close{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:none;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer}',
    '.wbs-oat-close:hover{background:var(--wb-bg-tertiary,#f2f3f5)}',
    '.wbs-oat-bar{display:flex;align-items:center;flex-wrap:wrap;gap:8px}',
    '.wbs-oat-search{flex:1 1 130px;min-width:110px;height:30px;padding:0 9px;border:1px solid var(--wb-border-subtle,#ececec);border-radius:8px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-family:inherit;box-sizing:border-box}',
    '.wbs-oat-bulk{display:flex;gap:6px}',
    '.wbs-oat-bulk-btn{height:30px;padding:0 10px;border:1px solid var(--wb-border-subtle,#ececec);border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:11px;font-family:inherit;cursor:pointer;transition:color .12s ease,border-color .12s ease}',
    '.wbs-oat-bulk-btn:hover:not(:disabled){color:var(--wb-color-text-primary,#1f1f1f);border-color:var(--wb-border-default,#dcdcdc)}',
    '.wbs-oat-bulk-btn:disabled{opacity:.5;cursor:default}',
    '.wbs-oat-list{display:flex;flex-direction:column;gap:8px;min-height:0;overflow:auto;padding:1px 2px 1px 1px}',
    '.wbs-oat-row{display:flex;flex-direction:column;gap:7px;padding:10px 11px;border:1px solid var(--wb-border-subtle,#ececec);border-radius:10px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 24%,transparent);transition:border-color .12s ease,background .12s ease}',
    '.wbs-oat-row:hover{border-color:var(--wb-border-default,#dcdcdc);background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 46%,transparent)}',
    '.wbs-oat-row:focus-within{border-color:color-mix(in srgb,var(--wb-accent-blue,#4f86ff) 55%,transparent)}',
    '.wbs-oat-row button:focus-visible,.wbs-oat-close:focus-visible,.wbs-oat-bulk-btn:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:1px}',
    '.wbs-oat-top{display:flex;align-items:center;gap:8px;min-width:0}',
    '.wbs-oat-name{flex:1 1 auto;display:flex;align-items:center;min-width:0;font-size:12px;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-oat-meta{display:flex;align-items:center;flex-wrap:wrap;gap:5px}',
    '.wbs-oat-chip{display:inline-flex;align-items:center;height:19px;padding:0 7px;border:1px solid var(--wb-border-subtle,#ececec);border-radius:5px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 72%,transparent);font-size:11px;line-height:1;color:var(--wb-icon-tertiary,#8a8f98);white-space:nowrap}',
    '.wbs-oat-chip.is-schedule{font-weight:600;color:var(--wb-color-text-secondary,#555)}',
    '.wbs-oat-chip.is-next{font-variant-numeric:tabular-nums}',
    '.wbs-oat-accounts{display:flex;flex-wrap:wrap;align-items:center;gap:5px}',
    '.wbs-oat-acc{display:inline-flex;align-items:center;max-width:100%;height:20px;padding:0 8px;border-radius:6px;background:color-mix(in srgb,var(--wb-bg-tertiary,#f2f3f5) 78%,transparent);font-size:11px;color:var(--wb-color-text-secondary,#555);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-oat-more{height:20px;padding:0 6px;border:none;border-radius:6px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:11px;font-family:inherit;cursor:pointer}',
    '.wbs-oat-more:hover{color:var(--wb-color-text-primary,#1f1f1f);text-decoration:underline}',
    '.wbs-oat-actions{flex:0 0 auto;display:flex;align-items:center;gap:6px}',
    '.wbs-oat-seg{padding:2px;border-radius:8px;background:var(--wb-bg-tertiary,#f2f3f5)}',
    '.wbs-oat-seg .wbs-sess-seg-btn{padding:0 8px;font-size:12px;line-height:24px}',
    '.wbs-oat-del{display:flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:none;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer}',
    '.wbs-oat-del:hover:not(:disabled){background:color-mix(in srgb,#e5484d 14%,transparent);color:#e5484d}',
    '.wbs-oat-del:disabled{opacity:.5;cursor:default}',
    '.wbs-oat-badge{margin-left:6px;padding:0 5px;border-radius:5px;background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 10%,transparent);color:var(--wb-icon-secondary,#666);font-size:11px;font-weight:600}',
    '.wbs-oat-empty{display:flex;align-items:center;justify-content:center;min-height:140px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}',
    '.wbs-oat-confirm-name{font-size:12px;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f);overflow-wrap:anywhere}',
    '.wbs-oat-confirm-note{margin-top:4px;font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666)}',
    '.wbs-oat-chip.is-new{border-color:transparent;background:#e5484d;color:#fff;font-weight:600}',
    '.wbs-oat-chip.is-missed{border-color:color-mix(in srgb,#d48a19 45%,transparent);background:color-mix(in srgb,#d48a19 14%,transparent);color:#a56412;font-weight:600}',
    '.wbs-oat-chip.is-rerun{border-color:color-mix(in srgb,#3b82f6 40%,transparent);background:color-mix(in srgb,#3b82f6 12%,transparent);color:#2563eb;font-weight:600}',
    '.wbs-sess-newdot{display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:14px;margin-left:1px;padding:0 4px;border-radius:999px;background:#e5484d;color:#fff;font-size:10px;font-weight:700;line-height:1}',
    '.wbs-sess-newdot[hidden]{display:none!important}',
    '.wbs-sess-export-progress{padding:16px;box-sizing:border-box;pointer-events:auto;font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}.wbs-sess-export-progress[hidden],.wbs-sess-export-progress [hidden]{display:none!important}.wbs-modal.wbs-sess-export-dialog{box-sizing:border-box;width:min(380px,calc(100% - 24px));max-width:100%;max-height:100%;overflow:auto;padding:16px 16px 14px}.wbs-sess-export-dialog .wbs-modal-title{font-size:13px;line-height:1.35;margin:0 0 8px}.wbs-sess-export-dialog .wbs-modal-body{gap:2px;margin-bottom:14px}.wbs-sess-export-dialog progress{display:block;width:100%;height:5px;margin:0;border:0;border-radius:999px;overflow:hidden;appearance:none;accent-color:var(--wb-button-primary-bg)}.wbs-sess-export-dialog progress::-webkit-progress-bar{border-radius:999px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 12%,transparent)}.wbs-sess-export-dialog progress::-webkit-progress-value{border-radius:999px;background:var(--wb-button-primary-bg,#1f1f1f)}.wbs-sess-export-dialog [data-export-detail]{overflow-wrap:anywhere;white-space:pre-wrap;color:var(--wb-color-text-secondary);font-size:11px;line-height:1.55;font-variant-numeric:tabular-nums}.wbs-sess-export-dialog .wbs-modal-actions{flex-wrap:wrap;margin-top:0}.wbs-sess-export-dialog .wbs-modal-btn{min-width:64px}.wbs-sess-export-dialog [data-export-cancel]{margin-right:auto;border-color:transparent;background:transparent;color:var(--wb-icon-secondary,#667085)}.wbs-sess-export-dialog [data-export-cancel]:hover:not(:disabled){border-color:transparent;background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-copy-progress{box-sizing:border-box;margin:0 0 8px;padding:9px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 82%,transparent);box-shadow:0 2px 8px rgba(0,0,0,.04)}',
    '.wbs-sess-copy-progress[hidden]{display:none!important}.wbs-sess-copy-head{display:flex;align-items:center;gap:6px;min-width:0}.wbs-sess-copy-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;flex:0 0 20px;border-radius:6px;background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 9%,transparent);color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-sess-copy-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-copy-detail{margin:4px 0 6px 26px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:1.35;color:var(--wb-icon-tertiary,#8a8f98)}.wbs-sess-copy-track{height:4px;margin-left:26px;overflow:hidden;border-radius:999px;background:var(--wb-bg-tertiary,#e9eaed)}.wbs-sess-copy-fill{display:block;height:100%;width:0;border-radius:inherit;background:var(--wb-accent-blue,var(--wb-button-primary-bg,#1f1f1f));transition:width .2s ease}.wbs-sess-copy-progress.is-done .wbs-sess-copy-fill{background:#2f9e63}.wbs-sess-copy-progress.is-partial .wbs-sess-copy-fill{background:#d48a19}.wbs-sess-copy-progress.is-error .wbs-sess-copy-fill{background:#d84a4a}',
    '.wbs-sess-copy-progress.is-error .wbs-sess-copy-detail{white-space:normal;overflow-wrap:anywhere}',
    'html.cb-dark .wbs-sess-copy-progress,html[data-theme="dark"] .wbs-sess-copy-progress,body[data-vscode-theme-name*="dark" i] .wbs-sess-copy-progress{border-color:var(--wb-border-default,rgba(255,255,255,.14));background:color-mix(in srgb,var(--wb-bg-secondary,#25262a) 88%,transparent);box-shadow:0 3px 12px rgba(0,0,0,.18)}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-sess-copy-title{color:var(--wb-color-text-primary,#f2f3f5)}',
    '.wbs-sess-refresh{display:flex;align-items:center;justify-content:center;flex-shrink:0;padding:7px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-icon-secondary,#555);font-size:12px;cursor:pointer;line-height:1;transition:all .15s}',
    '.wbs-sess-refresh:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-bbtn{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:7px 12px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-icon-secondary,#555);font-size:12px;cursor:pointer;line-height:1;transition:all .15s}',
    '.wbs-sess-bbtn:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-bbtn.active{background:var(--wb-button-primary-bg,#141416);color:var(--wb-button-primary-fg,#fff);border-color:var(--wb-button-primary-bg,#141416)}',
    '.wbs-sess-bbtn:disabled,.wbs-sess-bbtn[aria-disabled="true"]{opacity:.45;cursor:not-allowed}',
    '.wbs-sess-bbtn[hidden]{display:none!important}',
    '.wbs-sess-auto-all{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;flex:0 0 auto;padding:0 8px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#555);font:inherit;font-size:12px;font-weight:600;line-height:1;cursor:pointer;transition:background .15s,color .15s,border-color .15s}',
    // inline-flex 会压过 UA 的 [hidden]：共享池开启时整条同步控件要真的消失。
    '.wbs-sess-auto-all[hidden]{display:none!important}',
    '.wbs-sess-auto-all:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-auto-all.active{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 10%,transparent);border-color:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 28%,transparent);color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-sess-auto-all:disabled{opacity:.58;cursor:wait}',
    '.wbs-sess-auto-all[hidden]{display:none!important}',
    '.wbs-sess-auto-all-box{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:0 0 16px;color:var(--wb-icon-tertiary,#999)}',
    '.wbs-sess-auto-all-box svg{display:block}',
    '.wbs-sess-auto-all-check{opacity:0;transition:opacity .15s}',
    '.wbs-sess-auto-all.active .wbs-sess-auto-all-box{color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-sess-auto-all.active .wbs-sess-auto-all-check{opacity:1}',
    '.wbs-sess-auto-all-label{white-space:nowrap}',
    '.wbs-sess-account-filter .wbs-sess-select{width:100%}',
    /* 其他设置下拉：挂在按钮右缘向左展开，配色与同步设置弹窗同一套主题令牌 */
    '.wbs-sess-morewrap{position:relative;display:inline-flex;flex:0 0 auto}',
    '.wbs-sess-morelist{position:absolute;top:calc(100% + 4px);right:0;z-index:6;display:flex;flex-direction:column;gap:2px;box-sizing:border-box;width:156px;max-height:min(240px,46vh);overflow:auto;padding:4px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:10px;background:var(--wb-bg-popover,#fff);box-shadow:0 12px 28px rgba(0,0,0,.26)}',
    '.wbs-sess-morelist[hidden]{display:none!important}',
    '.wbs-sess-moreopt{display:flex;align-items:center;justify-content:flex-start;box-sizing:border-box;width:100%;min-height:30px;padding:0 9px;border:0;border-radius:7px;background:transparent;color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px;line-height:1.2;text-align:left;cursor:pointer}',
    '.wbs-sess-moreopt:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-sess-moreopt:focus-visible{outline:none;background:var(--wb-bg-hover,#f5f5f5);box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 40%,transparent)}',
    '.wbs-sess-moreopt:disabled{opacity:.45;cursor:not-allowed}',
    '.wbs-sess-moreopt[hidden]{display:none!important}',
    '.wbs-sess-batchbar{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;margin:0;padding:0;border:none;background:transparent}',
    '.wbs-sess-filters select:disabled,#wbs-sess-batch:disabled,#wbs-sess-import:disabled,#wbs-sess-duplicates:disabled{opacity:.45;cursor:not-allowed;pointer-events:none}',
    '.wbs-sess-done{margin-left:auto;color:var(--wb-button-primary-fg,#fff);background:var(--wb-button-primary-bg,#141416);border-color:var(--wb-button-primary-bg,#141416)}',
    '.wbs-sess-done:hover{background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#2a2a2e));color:var(--wb-button-primary-fg,#fff)}',
    /* 删除按钮：图标按钮，尺寸与兄弟一致；点击后变警告色（armed） */
    '.wbs-sess-delbtn{padding:7px;color:var(--wb-icon-secondary,#555)}',
    '.wbs-sess-delbtn:hover{color:#ff6b6b;border-color:color-mix(in srgb,#ff6b6b 45%,transparent);background:color-mix(in srgb,#ff6b6b 8%,transparent)}',
    '.wbs-sess-delbtn.armed{color:#fff;background:#ff6b6b;border-color:#ff6b6b}',
    '.wbs-sess-count{display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:0 5px;margin-left:auto;min-width:0}',
    '.wbs-sess-summary-tag{display:inline-flex;align-items:center;padding:0;border:0;border-radius:0;background:transparent;color:var(--wb-icon-tertiary,#999);font-size:12px;line-height:22px;white-space:nowrap}',
    '.wbs-sess-summary-auto{color:var(--wb-icon-tertiary,#999)}',
    '.wbs-sess-summary-tag strong{margin:0 2px;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums}',
    // 分隔不用圆点等符号：靠间距与标签底色区分，窄档也不会挤出一行乱码。
    '.wbs-sess-summary-size{margin-left:4px}',
    '.wbs-sess-summary-pool{padding:0 7px;border-radius:6px;line-height:19px;background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 7%,transparent);color:var(--wb-color-text-secondary,#666)}',
    '.wbs-sess-summary-selected{font-size:12px;color:var(--wb-icon-tertiary,#999);white-space:nowrap}',
    /* 会话页骨架重排：搜索行放三个入口按钮，筛选行改成一行三下拉，状态行单独一行。 */
    '.wbs-sess-search-row{flex-wrap:wrap}',
    '.wbs-sess-search-row .wbs-sess-bbtn{height:30px;padding:0 10px;flex:0 0 auto;white-space:nowrap}',
    '.wbs-sess-search-row .wbs-sess-search{flex:1 1 auto;min-width:120px}',
    '.wbs-sess-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px;overflow:visible}',
    '.wbs-sess-filters[hidden],.wbs-sess-status[hidden],.wbs-sess-batchbar[hidden]{display:none!important}',
    '.wbs-sess-filters>.wbs-sess-filter-row{display:flex;align-items:center;gap:6px;flex:0 1 auto;min-width:0}',
    '.wbs-sess-filters .wbs-sess-select{max-width:140px;flex:1 1 auto;min-width:0}',
    '.wbs-sess-account-filter .wbs-sess-select{max-width:140px}',
    '#wbs-sess-batchbar{flex:0 0 auto;flex-basis:auto;margin-bottom:8px}',
    '.wbs-sess-status{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:0 0 auto;padding:2px 2px 6px}',
    '.wbs-sess-status .wbs-sess-count{margin-left:0;justify-content:flex-start;flex-wrap:wrap;gap:0 5px}',
    // 概要行最右的动作组：批量模式显示导出 / 删除 / 退出选择，平时只有批量选择。
    // 整组靠右，右缘与下方列表内容对齐（滚动条占位由 syncSessStatusRail 扣掉）。
    '.wbs-sess-status .wbs-sess-actiongrp{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;margin-left:auto}',
    '.wbs-sess-status .wbs-sess-pickbtn{flex:0 0 auto;height:26px;margin-left:0;padding:0 10px;font-size:12px;white-space:nowrap}',
    '.wbs-sess-status .wbs-sess-batchbtn{flex:0 0 auto;height:26px;padding:0 10px;font-size:12px;white-space:nowrap}',
    // 批量导出 / 删除只放图标：固定 26px 方形，悬浮反馈用主题色；删除仅悬浮时转红提示危险。
    '.wbs-sess-status .wbs-sess-batchicon{width:26px;padding:0}',
    '.wbs-sess-status .wbs-sess-batchdel:hover:not(:disabled){color:#d84a4a;border-color:color-mix(in srgb,#d84a4a 35%,transparent)}',
    '.wbs-sess-status .wbs-sess-pickbtn.is-active{background:var(--wb-button-primary-bg,#141416);border-color:var(--wb-button-primary-bg,#141416);color:var(--wb-button-primary-fg,#fff)}',
    '.wbs-sess-status .wbs-sess-pickbtn.is-active:hover{background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#2a2a2e));color:var(--wb-button-primary-fg,#fff)}',
    // 概要行最左的全局折叠：与组头同一个 24px 方形按钮，收起时三角朝右。
    '.wbs-sess-status .wbs-sess-fold{flex:0 0 auto;margin-left:-4px}',
    // 跨账号批量同步时目标账号下拉下方的说明：类名带 note 走提示文案门禁，标点只用空格。
    '.wbs-sess-copy-note{margin-top:8px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere}',
    '.wbs-modal-mask[hidden]{display:none!important}',
    // display:flex 会压过 UA 的 [hidden]：共享池档隐藏目标账号区靠的就是这个属性。
    // 同步方式三档：竖排卡片，档位名与后果说明同处一块；选中态用主题文字色描边与淡底。
    // 首次进入的三选一卡片：卡片占列表位置，样式只用主题变量。
    '.wbs-sess-onboarding{display:flex;flex-direction:column;gap:8px;padding:14px}',
    '.wbs-sess-onboarding[hidden]{display:none!important}',
    '.wbs-sess-onboarding-title{font-size:12px;font-weight:650;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-onboarding-note{font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}',
    '.wbs-sess-onboarding-opts{display:flex;flex-direction:column;gap:8px}',
    '.wbs-sess-onboarding-opt{display:flex;flex-direction:column;gap:3px;align-items:flex-start;width:100%;padding:10px 12px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);cursor:pointer;text-align:left}',
    '.wbs-sess-onboarding-opt:hover{border-color:var(--wb-border-hover,rgba(128,128,128,.45));background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-sess-onboarding-opt:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:1px}',
    '.wbs-sess-onboarding-opt:disabled{opacity:.6;cursor:wait}',
    '.wbs-sess-onboarding-opt-name{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-onboarding-opt-desc{font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5;white-space:normal;overflow-wrap:anywhere}',
    // 卡片显示时列表与状态行让位：搜索行、筛选行、搜索结果面板保持可用。
    '.wbs-pane.is-sync-onboarding .wbs-sess-list,.wbs-pane.is-sync-onboarding .wbs-sess-status{display:none!important}',
    '.wbs-sess-sync-error{display:inline-flex;align-items:center;gap:8px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}',
    '.wbs-sess-sync-error[hidden]{display:none!important}',
    '.wbs-sess-sync-error .wbs-sess-bbtn{width:auto;justify-content:center}',
    // 共享池未完成的提示行：占满一行、紧贴档位，恢复入口就在这句话右边。
    '.wbs-sess-pool-notice{display:flex;align-items:center;gap:8px;padding:6px 12px 0;font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666)}',
    '.wbs-sess-pool-notice[hidden]{display:none!important}',
    '.wbs-sess-pool-notice-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}',
    '.wbs-sess-pool-notice .wbs-sess-bbtn{width:auto;flex:0 0 auto;justify-content:center}',
    // 三档卡片比三颗药丸需要更多横向空间：加宽弹窗，说明不用折成两行。
    // 确认框叠在同步设置弹窗上时，下面那层压暗并停掉点击，避免两块同色弹窗读成叠字。
    // 确认框压在深色遮罩上要有个轮廓，否则和背景同色分不出边界。
    '#wbs-sess-modal .wbs-modal{border:1px solid var(--wb-border-default,#e5e5e5);box-shadow:0 18px 48px rgba(0,0,0,.45)}',
    '@media(max-width:420px){.wbs-sess-filters>.wbs-sess-filter-row{flex:1 1 100%}.wbs-sess-filters .wbs-sess-select{max-width:none;width:100%}}',
    '.wbs-sess-batch-count{font-size:12px;color:var(--wb-icon-tertiary,#999);white-space:nowrap}',
    // 模型额度：行结构只在小窗里用（daddy 小窗浮层的额度块），模型页不再有额度块。
    '.wbs-model-quota-row{display:flex;flex-direction:column;gap:4px;padding:4px 0;border-top:1px solid color-mix(in srgb,var(--wb-border-default,#e5e5e5) 45%,transparent)}',
    '.wbs-model-quota-row:first-child{padding-top:0;border-top:0}',
    '.wbs-model-quota-line{display:flex;align-items:center;gap:6px;min-width:0}',
    // 额度行的绿黄红与下拉额度灯共用同一组变量：以前这里写死十六进制、深色再
    // 另写一组抬亮色，主题一换灯和行就对不上。现在浅色直接用变量、深色用同一
    // 变量混白抬亮，改一处两处同步；数值与重置时间用等宽数字，刷新时不跳动。
    '.wbs-model-quota-badge{flex:0 0 auto;padding:1px 5px;border-radius:999px;background:color-mix(in srgb,var(--wbs-usage-success,#4fae76) 15%,transparent);color:color-mix(in srgb,var(--wbs-usage-success,#4fae76) 78%,#14532d);font-size:10px;line-height:1.5}',
    // 额度卡第一行左侧：与模型选择器同一套图标容器（.wbs-session-usage-model-glyph）和模型名，
    // 名称过长时省略，保证右侧状态与绿色角标不被挤掉。
    '.wbs-model-quota-model{display:flex;align-items:center;gap:5px;flex:0 1 auto;min-width:0}',
    '.wbs-model-quota-model .wbs-session-usage-model-glyph{flex:0 0 16px}',
    '.wbs-model-quota-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:1.4;color:var(--wbs-usage-text,var(--wb-color-text-primary,#1f1f1f))}',
    '.wbs-model-quota-tail{display:flex;align-items:center;gap:6px;flex:0 0 auto;margin-left:auto;min-width:0}',
    '.wbs-model-quota-value{flex:0 0 auto;font-size:12px;font-weight:600;color:var(--wbs-usage-success-ink,var(--wbs-usage-success,#4fae76));font-variant-numeric:tabular-nums}',
    '.wbs-model-quota-row.is-low .wbs-model-quota-value{color:var(--wbs-usage-warning-ink,var(--wbs-usage-warning,#d4a843))}',
    '.wbs-model-quota-row.is-exhausted .wbs-model-quota-value{color:var(--wbs-usage-danger-ink,var(--wbs-usage-danger,#d96b62))}',
    '.wbs-model-quota-row.is-crit .wbs-model-quota-value{color:var(--wbs-usage-danger-ink,var(--wbs-usage-danger,#d96b62))}',
    '.wbs-model-quota-foot{display:flex;align-items:center;gap:6px;min-width:0}',
    '.wbs-model-quota-spacer{flex:1 1 auto}',
    '.wbs-model-quota-track{flex:1 1 auto;min-width:0;height:10px;border-radius:999px;background:var(--wbs-usage-track,color-mix(in srgb,var(--wbs-usage-text,#1f1f1f) 10%,transparent));overflow:hidden}',
    '.wbs-model-quota-track i{display:block;height:100%;border-radius:999px;background:var(--wbs-usage-success,#4fae76);transition:width var(--wbs-usage-duration-progress,220ms) var(--wbs-usage-ease,ease)}',
    '.wbs-model-quota-row.is-low .wbs-model-quota-track i{background:var(--wbs-usage-warning,#d4a843)}',
    '.wbs-model-quota-row.is-exhausted .wbs-model-quota-track i{background:var(--wbs-usage-danger,#d96b62)}',
    '.wbs-model-quota-row.is-crit .wbs-model-quota-track i{background:var(--wbs-usage-danger,#d96b62)}',
    '.wbs-model-quota-reset{flex:0 0 auto;font-size:10px;letter-spacing:-.5px;color:var(--wbs-usage-text-tertiary,var(--wb-icon-secondary,#666));white-space:nowrap;font-variant-numeric:tabular-nums}',
    // 还没有可反推的额度：一行说明放在数值的位置，不给百分比。
    // 提示与倒计时一行排得下就左右配对，排不下整项换行；提示本身永不折行，
    // 否则窄窗里倒计时不让宽，中文提示会被挤成一列单字把额度卡拉出几倍高。
    '.wbs-model-quota-hint{flex-wrap:wrap;gap:2px 6px;font-size:12px;line-height:1.5;color:var(--wbs-usage-text-secondary,var(--wb-color-text-secondary,#666))}',
    '.wbs-model-quota-hint>span:first-child{flex:1 1 auto;min-width:0;letter-spacing:-.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.wbs-model-quota-hint .wbs-model-quota-reset{margin-left:auto;white-space:nowrap}',
    // 深色宿主下徽标底加深一点；数值色由 --wbs-usage-*-ink 在深色档位直接给本色，不再混白。
    ':is(html[data-theme="dark"],html.cb-dark,body[data-vscode-theme-name*="dark" i]) .wbs-model-quota-badge{background:color-mix(in srgb,var(--wbs-usage-success,#4fae76) 24%,transparent);color:color-mix(in srgb,var(--wbs-usage-success,#4fae76) 68%,#fff)}',
    '.wbs-sess-list{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:6px;margin-bottom:8px;scrollbar-width:thin;scrollbar-color:transparent transparent}',
    '.wbs-sess-list:hover{scrollbar-color:rgba(128,128,128,.45) transparent}',
    '.wbs-sess-list::-webkit-scrollbar{width:6px}',
    '.wbs-sess-list::-webkit-scrollbar-thumb{background:transparent;border-radius:3px}',
    '.wbs-sess-list:hover::-webkit-scrollbar-thumb{background:rgba(128,128,128,.45)}',
    '.wbs-sess-list::-webkit-scrollbar-thumb:hover{background:rgba(128,128,128,.7)}',
    '.wbs-sess-group{border:1px solid var(--wb-border-default,#e5e5e5);border-radius:10px;padding:6px 8px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 20%,transparent)}',
    '.wbs-sess-group-head{display:flex;align-items:center;gap:6px;padding:2px 2px 6px;border-bottom:1px dashed var(--wb-border-subtle,#eee);margin-bottom:4px}',
    '.wbs-sess-group-head input{accent-color:var(--wb-button-primary-bg,#1f1f1f);flex-shrink:0}',
    '.wbs-sess-group-name{font-size:12px;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}',
    '.wbs-sess-group-type{flex-shrink:0;font-size:12px;font-weight:600;color:var(--wb-icon-secondary,#666);background:var(--wb-bg-tertiary,#f0f0f0);border-radius:5px;padding:2px 6px;margin-right:6px}',
    '.wbs-sess-group-count{font-size:12px;color:var(--wb-icon-tertiary,#999);background:var(--wb-bg-tertiary,#f0f0f0);border-radius:9px;padding:1px 7px;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.wbs-sess-grouptoggle{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer;transition:background .15s,color .15s}',
    '.wbs-sess-grouptoggle:hover{background:var(--wb-bg-hover,#eee);color:var(--wb-icon-secondary,#666)}',
    '.wbs-sess-grouptoggle:focus-visible{background:var(--wb-bg-hover,#eee);outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 50%,transparent);outline-offset:1px}',
    '.wbs-sess-group-activity{flex:0 0 auto;color:var(--wb-icon-tertiary,#888);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    /* 窄档（容器 < 560px，由 syncSessNarrowUI 打 is-narrow）：组头时间让位，行菜单常显 */
    '.wbs-sess-list.is-narrow .wbs-sess-group-activity{display:none}',
    '.wbs-sess-more{width:100%;padding:5px 8px;margin-top:4px;border:1px dashed var(--wb-border-default,#e5e5e5);border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#555);font-size:12px;cursor:pointer;transition:all .15s;line-height:1}',
    '.wbs-sess-more:hover{border-color:var(--wb-border-strong,#bbb);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-sess-row{position:relative;display:flex;align-items:flex-start;gap:8px;padding:6px 8px;border:1px solid transparent;border-radius:8px;cursor:pointer;transition:background .15s}',
    '.wbs-sess-row:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-sess-row:focus-visible{outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 45%,transparent);outline-offset:-1px}',
    '.wbs-sess-row-empty{cursor:default;opacity:.72}',
    '.wbs-sess-row-empty:hover{background:transparent}',
    '.wbs-sess-tasks .wbs-sess-row{cursor:pointer}',
    /* 批量模式的行只切换勾选、点不开会话：光标不要装成可点 */
    '.wbs-sess-list .wbs-sess-row:not([role="button"]){cursor:default}',
    /* 行尾：连接胶囊常显，删除按钮低透明度常驻，hover 或聚焦才完全显出来 */
    // 选中行跟随主题：淡底 + 左侧细条都用主题文字色的透明度，不引外来蓝。
    '.wbs-sess-row:has(input:checked){background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 8%,transparent);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 50%,transparent)}',
    '.wbs-sess-row input{margin:2px 0 0;accent-color:var(--wb-button-primary-bg,#1f1f1f);flex-shrink:0}',
    // 批量选择：勾选框落在会话行与工作区组头最右，选一半的组头由 indeterminate 画横线。
    '.wbs-sess-row .wbs-sess-check{flex:0 0 auto;width:14px;height:14px;margin:3px 0 0 2px;cursor:pointer}',
    '.wbs-sess-group-head .wbs-ws-check{flex:0 0 auto;width:14px;height:14px;margin:0 0 0 2px;cursor:pointer}',
    '.wbs-sess-check:indeterminate,.wbs-ws-check:indeterminate{accent-color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-sess-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
    '.wbs-sess-title{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-sess-size{flex:0 0 auto;min-width:54px;text-align:right;white-space:nowrap;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;color:var(--wb-color-text-secondary,#667085)}',
    '.wbs-sess-meta{font-size:12px;color:var(--wb-icon-tertiary,#999)}',
    /* [会话单条同步] 行内同步图标按钮：尺寸/圆角/交互色与自动同步按钮一致 */
    '.wbs-sess-pool-gate{padding:2px 0 4px;font-size:12px;line-height:1.65;color:var(--wb-text-secondary,#666)}',
    '.wbs-sess-actions{display:flex;gap:8px;justify-content:flex-end;padding-top:2px}',
    '.wbs-sess-del{flex-shrink:0;padding:7px 12px;border:1px solid #ff6b6b;border-radius:9px;background:color-mix(in srgb,#ff6b6b 10%,transparent);color:#ff6b6b;font-size:12px;cursor:pointer;line-height:1;transition:all .15s}',
    '.wbs-sess-del:hover{background:#ff6b6b;color:#fff}',
    '.wbs-persona-notice-label{display:flex;align-items:center;gap:4px;flex:1;min-width:0;overflow-wrap:anywhere}.wbs-persona-notice .wbs-persona-help{flex:0 0 24px;width:24px;height:24px;color:var(--wb-color-text-secondary)}.wbs-persona-notice .wbs-persona-help:hover{color:var(--wb-color-text-primary);background:var(--wb-bg-hover)}.wbs-persona-notice-actions{display:flex;align-items:center;gap:8px;flex:none;margin-left:auto}.wbs-persona-dismiss{padding:4px 0;border:0;background:transparent;color:var(--wb-color-text-secondary);font:inherit;font-size:11px;white-space:nowrap;cursor:pointer}.wbs-persona-dismiss:hover{color:var(--wb-color-text-primary)}.wbs-persona-dismiss:disabled{opacity:.5;cursor:default}.wbs-persona-notice button:focus-visible{outline:2px solid var(--wb-accent-primary,var(--wb-color-text-primary));outline-offset:2px}.wbs-acct-toolbar:has(+.wbs-persona-notice:not([hidden])){border-bottom-color:transparent}.wbs-status-popover.is-persona{max-width:calc(100vw - 16px)}.wbs-persona-help-copy{font-size:12px;line-height:1.6;overflow-wrap:anywhere;color:var(--wb-color-text-secondary)}.wbs-persona-description{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary);margin:7px 0;overflow-wrap:anywhere}.wbs-persona-source-label{display:flex;flex-direction:column;gap:6px;margin-top:10px;font-size:12px}.wbs-persona-source-label select{box-sizing:border-box;width:100%;min-width:0;padding:7px 9px;border:1px solid var(--wb-border-subtle);border-radius:8px;background:var(--wb-bg-secondary);color:var(--wb-color-text-primary);font:inherit}.wbs-account-order-modal section{flex-shrink:0}.wbs-account-order-modal :is(input,select):disabled{opacity:.5}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i],body[data-vscode-theme-name*="night" i]) .wbs-account-order-modal{color-scheme:dark}',
    '.wbs-persona-notice:not([hidden]){display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px;margin-bottom:8px;border:1px solid var(--wb-border-default,#ddd);border-radius:9px;background:var(--wb-bg-secondary,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px}',
    '.wbs-modal-mask{position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center}',
    /* 免打扰确认弹窗：挂载在面板容器内，仅覆盖面板区域（弹窗居中于面板，不盖住 WorkBuddy 窗口） */
    '.wbs-modal-mask.wbs-modal-mask-panel{position:absolute;inset:0;z-index:2147483645;border-radius:18px}',
    // 统一确认框也压在面板内的其他弹窗之上，重复副本管理里触发合并/清理时不会被父遮罩盖住。
    '.wbs-modal-mask.wbs-modal-mask-panel.wbs-confirm-mask{z-index:2147483647}',
    '.wbs-modal{width:300px;max-width:88vw;background:var(--wb-bg-popover,#fff);border-radius:14px;padding:16px;box-shadow:0 10px 40px rgba(0,0,0,.25);color:var(--wb-color-text-primary,#1f1f1f)}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i],body[data-vscode-theme-name*="night" i]) :is(.wbs-modal,.wbs-account-note-popover,.wbs-status-popover,.wbs-credit-summary-popover){background:var(--wb-bg-popover,#131316);border-color:var(--wb-border-default,#2c2c33);color:var(--wb-color-text-primary,#e6e6e9)}',
    /* 弹窗文字主题适配：body 继承 .wbs-root 硬编码深色字，暗色下必须显式覆盖为浅色 */
    'html.cb-dark .wbs-modal,html.cb-dark .wbs-modal-title,html.cb-dark .wbs-modal-body,html[data-theme="dark"] .wbs-modal,html[data-theme="dark"] .wbs-modal-title,html[data-theme="dark"] .wbs-modal-body{color:#e6e6e9}',
    'html.cb-dark .wbs-modal-btn:not(:where(.wbs-modal-ok,.primary)),html[data-theme="dark"] .wbs-modal-btn:not(:where(.wbs-modal-ok,.primary)){color:#d5d5d9;border-color:rgba(232,232,234,0.16);background:rgba(255,255,255,0.05)}',
    'html.cb-dark .wbs-modal-btn:not(:where(.wbs-modal-ok,.primary)):hover,html[data-theme="dark"] .wbs-modal-btn:not(:where(.wbs-modal-ok,.primary)):hover{background:rgba(255,255,255,0.12)}',
    /* 高危红色确认按钮在暗色下保持红色风格（略提亮更醒目） */
    'html.cb-dark .wbs-modal-btn.wbs-modal-danger,html[data-theme="dark"] .wbs-modal-btn.wbs-modal-danger{color:#fff;background:#e03d3d;border-color:#e03d3d}',
    'html.cb-dark .wbs-modal-btn.wbs-modal-danger:hover,html[data-theme="dark"] .wbs-modal-btn.wbs-modal-danger:hover{background:#f04a4a}',
    'html.cb-dark .wbs-modal-mask,html[data-theme="dark"] .wbs-modal-mask{background:rgba(0,0,0,.55)}',
    '.wbs-checkin-risk-mask{padding:12px;box-sizing:border-box;pointer-events:auto}',
    '.wbs-modal.wbs-checkin-risk-modal{box-sizing:border-box;width:360px;max-width:100%;max-height:100%;display:flex;flex-direction:column;min-height:0}',
    '.wbs-checkin-risk-modal .wbs-modal-title,.wbs-checkin-risk-modal .wbs-modal-actions{flex-shrink:0}',
    '.wbs-checkin-risk-modal .wbs-modal-body{min-height:0;max-height:none;line-height:1.65;font-size:12px;overflow-wrap:anywhere;overscroll-behavior:contain}',
    '.wbs-checkin-risk-modal p{margin:0}.wbs-checkin-risk-modal .wbs-modal-actions{flex-wrap:wrap}',
    '.wbs-checkin-risk-modal .wbs-modal-btn{line-height:1.4;white-space:normal;transition:background .15s,color .15s,border-color .15s}',
    '.wbs-checkin-risk-modal .wbs-modal-btn.wbs-modal-ok{background:var(--wb-button-primary-bg,#141416);color:var(--wb-button-primary-fg,#fff);border-color:var(--wb-button-primary-bg,#141416)}',
    '.wbs-checkin-risk-modal .wbs-modal-btn.wbs-modal-ok:hover:not(:disabled){background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#2a2a2e))}',
    '.wbs-checkin-risk-modal .wbs-modal-btn:focus-visible{outline:2px solid var(--wb-color-text-primary,#1f1f1f);outline-offset:2px}',
    '.wbs-checkin-risk-modal .wbs-modal-btn:disabled{opacity:.55;cursor:wait}',
    '.wbs-checkin-risk-error{font-size:12px;line-height:1.5;overflow-wrap:anywhere;margin-bottom:10px;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-modal-title{font-size:12px;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f);margin-bottom:10px}',
    '.wbs-modal-body{display:flex;flex-direction:column;gap:6px;max-height:280px;overflow-y:auto;margin-bottom:12px}',
    '.wbs-confirm-list{display:flex;flex-direction:column;gap:2px;max-height:196px;overflow-y:auto;padding:4px;border:1px solid var(--wb-border-subtle,#ececef);border-radius:9px;background:var(--wb-bg-secondary,#f5f5f5)}',
    '.wbs-confirm-list-item{min-width:0;padding:6px 8px;border-radius:6px}',
    '.wbs-confirm-list-item+.wbs-confirm-list-item{border-top:1px solid var(--wb-border-subtle,#ececef)}',
    '.wbs-confirm-list-main{font-size:12px;line-height:1.45;color:inherit;overflow-wrap:anywhere}',
    '.wbs-confirm-list-sub{margin-top:2px;font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    '.wbs-confirm-list-more{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666)}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i],body[data-vscode-theme-name*="night" i]) .wbs-confirm-list{background:rgba(255,255,255,0.05);border-color:rgba(232,232,234,0.16)}',
    '.wbs-modal-action{display:block;width:100%;text-align:left;padding:8px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;cursor:pointer;line-height:1;transition:all .15s}',
    '.wbs-modal-action:hover{border-color:var(--wb-border-strong,#bbb);background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-modal-action.danger{color:#ff6b6b;border-color:color-mix(in srgb,#ff6b6b 40%,transparent)}',
    '.wbs-modal-action.danger:hover{background:#ff6b6b;color:#fff}',
    '.wbs-modal-action:disabled{opacity:.4;cursor:not-allowed}',
    '.wbs-modal-row{display:flex;align-items:flex-start;gap:8px;padding:6px 4px;cursor:pointer}',
    '.wbs-modal-row input{margin:2px 0 0;accent-color:#fff;flex-shrink:0}',
    '.wbs-modal-main{display:flex;flex-direction:column;gap:1px;font-size:12px;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-modal-sub{font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5}',
    '.wbs-modal-warn{font-size:12px;color:#ff6b6b;line-height:1.6}',
    '.wbs-modal-actions{display:flex;gap:8px;justify-content:flex-end}',
    /* 会话弹窗按钮：取消和确定分别跟随主题的次级/主按钮颜色 */
    '.wbs-modal-btn{padding:7px 12px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-popover,#fff);color:var(--wb-icon-secondary,#555);font-size:12px;cursor:pointer;line-height:1;transition:all .15s;font-family:inherit}',
    '.wbs-modal-btn:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);border-color:var(--wb-border-strong,#bbb)}',
    '.wbs-modal-btn.wbs-modal-ok{color:var(--wb-button-primary-fg,#fff);background:var(--wb-button-primary-bg,#141416);border-color:var(--wb-button-primary-bg,#141416)}',
    '.wbs-modal-btn.wbs-modal-ok:hover{background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#2a2a2e));color:var(--wb-button-primary-fg,#fff)}',
    '.wbs-modal-btn.is-loading{display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:wait}',
    // 危险确认的前 700ms 确定键置灰：看起来要等，不能看起来可点却没反应。
    '.wbs-modal-btn:disabled{opacity:.55;cursor:not-allowed}',
    '.wbs-modal-btn.is-loading::before{content:"";width:11px;height:11px;box-sizing:border-box;border:1.5px solid currentColor;border-top-color:transparent;border-radius:50%;animation:wbs-modal-btn-spin .72s linear infinite}',
    '@keyframes wbs-modal-btn-spin{to{transform:rotate(360deg)}}',
    /* 免打扰确认弹窗：红字确认按钮（高危操作，用红色警示） */
    '.wbs-modal-btn.wbs-modal-danger{color:#fff;background:#c62828;border-color:#c62828}',
    '.wbs-modal-btn.wbs-modal-danger:hover{background:#b71c1c}',
    '.wbs-modal-actions .wbs-theme-devtools{background:var(--wb-bg-popover,#fff)}',
    /* 电脑页签：电脑休眠与内存资源两大独立主题框 */
    '.wbs-pc-box{padding:0;overflow:hidden;border-radius:14px;margin-bottom:8px;border:1px solid var(--wb-border-default,#e5e5e5);background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 32%,transparent);box-shadow:0 1px 3px color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 5%,transparent)}',
    '.wbs-pc-box-head{display:flex;align-items:center;gap:8px;padding:7px 12px;border-bottom:1px solid var(--wb-border-subtle,#f0f0f0);background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 55%,transparent)}',
    '.wbs-pc-box-head::before{content:"";width:3px;height:13px;border-radius:2px;background:var(--wb-button-primary-bg,#1f1f1f);flex:0 0 3px}',
    '.wbs-pc-box-title{font-size:12px;font-weight:700;letter-spacing:.2px;line-height:1.3;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-pc-box-body{padding:8px 12px 10px}',
    /* 电脑睡眠三模式：复用主题分段切换样式（.wbs-theme-seg/.wbs-theme-opt），保留图标 */
    '.wbs-sleep-seg{flex-wrap:nowrap;margin-bottom:0}',
    '.wbs-sleep-seg .wbs-sleep-mode{flex:1 1 0;min-width:0;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 8px}',
    '.wbs-sleep-ico{width:16px;height:16px;flex:0 0 16px;display:inline-flex;align-items:center;justify-content:center;color:currentColor}',
    '.wbs-sleep-ico svg{width:14px;height:14px;display:block}',
    '.wbs-sleep-mode-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    /* 允许显示器睡眠：仅「持续禁止睡眠」选中时在分段切换下方展开，开关在文字左侧 */
    '.wbs-display-sleep-row{display:flex;align-items:center;gap:8px;margin:8px 0 0;padding:6px 10px;border:1px solid var(--wb-border-subtle,#f0f0f0);border-radius:10px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 45%,transparent);cursor:pointer;transition:background-color .15s,border-color .15s}',
    '.wbs-display-sleep-row:hover{background:var(--wb-bg-hover,#f5f5f5);border-color:var(--wb-border-default,#e5e5e5)}',
    '.wbs-display-sleep-row .wbs-switch{width:34px;height:19px}',
    '.wbs-display-sleep-row .wbs-switch-slider:before{width:15px;height:15px}',
    '.wbs-display-sleep-row .wbs-switch input:checked + .wbs-switch-slider:before{transform:translateX(15px)}',
    '.wbs-display-name{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f);white-space:nowrap;cursor:pointer}',
    /* 睡眠说明浮层：复用统一悬浮样式 .wbs-telemetry-tooltip，固定定位在对应按钮上方 */
    '.wbs-telemetry-tooltip.wbs-sleep-hint{position:fixed;z-index:2147483647;box-sizing:border-box;width:max-content;max-width:min(255px,calc(100vw - 16px));font-size:12px;line-height:1.5;transform:none;overflow-wrap:anywhere;white-space:normal}',
    '.wbs-telemetry-tooltip.wbs-sleep-hint.is-visible{opacity:1;visibility:visible;transform:none}',
    /* 休眠监控状态行：仅在持续禁止休眠异常或会话结束后自动睡眠时显示文字 */
    '.wbs-sleep-status{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);margin:0 0 6px;padding:0 2px;overflow-wrap:anywhere}',
    '.wbs-sleep-status.is-warn{color:var(--wb-color-error,#d93026)}',
    /* 存储占用 v5：中性无彩色图标、克制的细轨道；分段只用当前主题强调色的浓淡阶梯，六套配色与深浅色下都协调 */
    '.wbs-storage-card .wbs-pc-box-head{padding:6px 12px}',
    '.wbs-storage-card .wbs-pc-box-body{padding:6px 10px 8px}',
    '.wbs-storage-topline{display:flex;align-items:center;gap:8px;margin-bottom:2px}',
    '.wbs-storage-scope{font-size:11px;line-height:1.45;color:var(--wb-color-text-tertiary,#8a8f96);margin:0 0 4px;white-space:normal;overflow-wrap:anywhere}',
    '.wbs-storage-split,.wbs-storage-disk{font-size:11px;line-height:1.5;color:var(--wb-color-text-tertiary,#8a8f96);margin:0 0 4px;font-variant-numeric:tabular-nums}',
    '.wbs-storage-split:empty,.wbs-storage-disk:empty{display:none}',
    '.wbs-storage-title{font-size:12px;line-height:1.4;font-weight:500;color:var(--wb-color-text-secondary,#666);margin-right:auto}',
    '.wbs-storage-card .wbs-storage-total{font-size:18px;line-height:1.15;letter-spacing:-.2px;margin:0;font-variant-numeric:tabular-nums}',
    '.wbs-storage-breakdown{margin-top:2px}',
    '.wbs-storage-card .wbs-storage-bar{width:100%;max-width:none;flex:none;height:6px;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 4%,transparent)}',
    '.wbs-storage-refresh{width:20px;height:20px;color:var(--wb-color-text-tertiary,#8a8f96)}',
    '.wbs-storage-refresh svg{display:block;width:18px;height:18px;transform-origin:50% 50%}',
    '.wbs-storage-refresh.is-busy svg{animation:wbs-storage-spin .8s linear infinite}',
    '.wbs-storage-rows{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:2px}',
    '.wbs-storage-row{display:flex;align-items:center;gap:8px;padding:5px 6px;border:1px solid transparent;border-radius:8px;transition:background-color .15s,border-color .15s}',
    '.wbs-storage-row:hover{background:var(--wb-bg-hover,#f5f5f5);border-color:var(--wb-border-subtle,#f0f0f0)}',
    '.wbs-storage-ico{width:16px;height:16px;flex:0 0 16px;display:inline-flex;align-items:center;justify-content:center;color:var(--wb-color-text-tertiary,#8a8f96);transition:color .15s}',
    '.wbs-storage-ico svg{width:15px;height:15px;display:block;stroke-width:1.8}',
    '.wbs-storage-row:hover .wbs-storage-ico{color:var(--wb-color-text-secondary,#666)}',
    '.wbs-storage-row-main{display:flex;flex-direction:row;align-items:baseline;gap:6px;min-width:0;flex:1 1 auto;overflow:hidden}',
    '.wbs-storage-row-name{font-size:12px;font-weight:600;line-height:1.35;color:var(--wb-color-text-primary,#1f1f1f);flex:0 0 auto;white-space:nowrap}',
    '.wbs-storage-row-sub{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);font-variant-numeric:tabular-nums;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-storage-row-size{font-size:12px;line-height:1.3;font-weight:600;letter-spacing:-.01em;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums;white-space:nowrap;flex:0 0 auto;min-width:56px;text-align:right}',
    '.wbs-storage-row .wbs-storage-clean{min-width:34px;padding:2px 6px;font-size:12px;line-height:1.4;flex:0 0 auto;text-align:center;border-color:transparent;background:transparent;color:var(--wb-color-text-secondary,#666);box-shadow:none}',
    '.wbs-storage-row .wbs-storage-clean:hover:not(:disabled){background:var(--wb-bg-hover,#f5f5f5);border-color:var(--wb-border-subtle,#f0f0f0);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-storage-row .wbs-storage-clean:disabled{opacity:.45}',
    '.wbs-storage-row .wbs-storage-retry{font-size:12px;line-height:1.3;padding:2px 6px;flex:0 0 auto;text-decoration:none}',
    '.wbs-storage-row .wbs-storage-retry:hover{text-decoration:underline}',
    '.wbs-storage-row .wbs-storage-link{font-size:12px;line-height:1.3;padding:2px 6px;flex:0 0 auto;white-space:nowrap;text-decoration:none;border-radius:6px}',
    '.wbs-storage-row .wbs-storage-link:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-storage-auto{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px;margin:6px 6px 0;padding-top:6px;border-top:1px solid var(--wb-border-subtle,#f0f0f0);font-size:11px;line-height:1.5;color:var(--wb-color-text-tertiary,#8a8f96)}',
    '.wbs-storage-auto-title{font-weight:500}',
    '.wbs-storage-auto-opt{display:inline-flex;align-items:center;gap:4px;cursor:pointer;color:var(--wb-color-text-secondary,#666);white-space:nowrap}',
    '.wbs-storage-auto-opt input{width:13px;height:13px;margin:0;accent-color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-storage-client-detail{color:var(--wb-color-text-secondary,#666)}',
    '.wbs-storage-row-sub:empty{display:none}',
    '.wbs-storage-status-line{margin:5px 2px 0}',
    '@media (max-width:560px){.wbs-storage-row{flex-wrap:wrap;gap:6px}.wbs-storage-row-main{flex-wrap:wrap;gap:2px 6px}.wbs-storage-row-sub{white-space:normal}.wbs-storage-row-size{margin-left:24px}.wbs-storage-row .wbs-storage-clean{margin-left:auto}}',
    /* 关于页：项目信息卡（名字/标语/原理徽章/介绍 + 支持项目入口 + 版本） */
    '.wbs-about-hero{display:flex;flex-direction:column;align-items:center;gap:8px;padding:20px 16px 16px}',
    '.wbs-about-brand{display:inline-flex;align-items:center;gap:8px;min-width:0}.wbs-about-logo{display:block;width:32px;height:32px;flex:0 0 32px;border-radius:9px;object-fit:cover;box-shadow:0 0 0 1px var(--wb-border-subtle,rgba(0,0,0,.08))}',
    '.wbs-about-name{font-size:14px;font-weight:700;letter-spacing:.3px;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-about-tag{font-size:12px;color:var(--wb-icon-tertiary,#888);text-align:center;line-height:1.5}',
    '.wbs-about-desc{font-size:12px;line-height:1.6;color:var(--wb-color-text-secondary,#666);text-align:center;padding:2px 6px 0;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-about-desc b{color:var(--wb-color-text-primary,#1f1f1f);font-weight:600;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-about-support{display:flex;align-items:center;justify-content:flex-start;gap:10px;width:100%;box-sizing:border-box;margin-top:3px;padding:9px 0;border-top:1px solid var(--wb-border-default,rgba(0,0,0,.08));border-bottom:1px solid var(--wb-border-default,rgba(0,0,0,.08));flex-wrap:nowrap}',
    '.wbs-about-name-row{display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap}',
    '.wbs-about-name-row .wbs-about-ver{font-family:ui-monospace,SF Mono,Menlo,monospace;font-size:11px;font-weight:500;color:var(--wb-icon-tertiary,#999);letter-spacing:.3px;margin-top:3px}',
    '.wbs-about-support-text{min-width:0;flex:1 1 auto;font-size:11px;line-height:1.55;color:var(--wb-icon-tertiary,#777);text-align:left;white-space:normal;overflow-wrap:break-word}',
    '.wbs-telemetry-card{padding:6px 14px 8px;margin:2px 0 4px;background:transparent;border:none;opacity:.75}',
    '.wbs-telemetry-card .wbs-pcard-title{font-size:11px;color:var(--wb-icon-tertiary,#999)}',
    '.wbs-telemetry-card .wbs-telemetry-status{font-size:10px;color:var(--wb-icon-tertiary,#999)}',
    '.wbs-telemetry-ctrl{display:flex;align-items:center;gap:8px;flex-shrink:0}',
    '.wbs-telemetry-reco{font-size:10px;color:var(--wb-icon-tertiary,#999);white-space:nowrap}',
    '.wbs-telemetry-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
    '.wbs-telemetry-label{display:flex;align-items:center;gap:5px;min-width:0}',
    '.wbs-telemetry-label .wbs-pcard-title{margin-bottom:0}',
    '.wbs-telemetry-help{position:relative;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--wb-icon-tertiary,#888);cursor:help;outline:none}',
    '.wbs-telemetry-help:hover,.wbs-telemetry-help:focus{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-telemetry-tooltip{position:absolute;z-index:20;left:0;top:calc(100% + 7px);width:245px;padding:7px 9px;border:1px solid var(--wb-border-default,rgba(0,0,0,.14));border-radius:7px;background:var(--wb-bg-primary,#fff);box-shadow:0 6px 18px rgba(0,0,0,.14);color:var(--wb-color-text-primary,#1f1f1f);font-size:11px;font-weight:400;line-height:1.5;white-space:normal;opacity:0;visibility:hidden;pointer-events:none;transform:translateY(-2px);transition:opacity .12s,transform .12s,visibility .12s}',
    '.wbs-telemetry-help:hover .wbs-telemetry-tooltip,.wbs-telemetry-help:focus .wbs-telemetry-tooltip{opacity:1;visibility:visible;transform:translateY(0)}',
    '.wbs-fork-tooltip{position:fixed;z-index:2147483647;box-sizing:border-box;width:max-content;max-width:min(255px,calc(100vw - 16px));transform:none;overflow-wrap:anywhere;white-space:normal}.wbs-fork-tooltip.is-visible{opacity:1;visibility:visible;transform:none}',
    '.wbs-fork-tooltip-title{display:block;font-size:13px;font-weight:600;line-height:1.35}.wbs-fork-tooltip-description{display:block;margin-top:3px;font-size:12px;line-height:1.5}',
    'html.cb-dark .wbs-fork-tooltip,html[data-theme="dark"] .wbs-fork-tooltip,body[data-vscode-theme-name*="dark" i] .wbs-fork-tooltip{background:var(--wb-bg-popover,#202126);color:var(--wb-color-text-primary,#f2f3f5);border-color:var(--wb-border-default,rgba(255,255,255,.16));box-shadow:0 6px 18px rgba(0,0,0,.4)}',
    'html.cb-dark .wbs-sleep-hint,html[data-theme="dark"] .wbs-sleep-hint,body[data-vscode-theme-name*="dark" i] .wbs-sleep-hint{background:var(--wb-bg-popover,#202126);color:var(--wb-color-text-primary,#f2f3f5);border-color:var(--wb-border-default,rgba(255,255,255,.16));box-shadow:0 6px 18px rgba(0,0,0,.4)}',
    '.wbs-telemetry-switch{flex:0 0 36px}',
    '.wbs-telemetry-status{margin-top:5px;font-size:10px;color:var(--wb-button-primary-bg,#1f1f1f);font-weight:600}',
    '.wbs-telemetry-status.is-off{color:var(--wb-icon-tertiary,#999);font-weight:500}',
    '.wbs-monitor-log-card{padding:7px 12px;margin:2px 0 4px;background:transparent;border:none}',
    '.wbs-monitor-log-inline{display:flex;flex-direction:column;gap:5px;min-width:0}',
    '.wbs-monitor-log-session-list{display:flex;flex-direction:column;gap:3px;max-height:92px;overflow-y:auto;overscroll-behavior:contain;padding:1px 0;scrollbar-width:thin}',
    '.wbs-monitor-log-session-btn{display:block;box-sizing:border-box;width:100%;min-height:25px;padding:4px 7px;border:1px solid var(--wb-border-subtle,#ededed);border-radius:7px;background:var(--wb-bg-secondary,#fafafa);color:var(--wb-icon-secondary,#666);font:600 10px/1.25 inherit;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;transition:background .15s,border-color .15s,color .15s}',
    '.wbs-monitor-log-session-btn:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-monitor-log-session-btn.active{border-color:var(--wb-button-primary-bg,#1f1f1f);background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 10%,var(--wb-bg-secondary,#fafafa));color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-monitor-log-list{min-height:62px;max-height:154px;overflow-y:auto;overscroll-behavior:contain;padding:5px 7px;border:1px solid var(--wb-border-subtle,#ededed);border-radius:7px;background:color-mix(in srgb,var(--wb-bg-secondary,#fafafa) 65%,transparent);font:10px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--wb-icon-secondary,#666);white-space:pre-wrap;overflow-wrap:anywhere;scrollbar-width:thin}',
    '.wbs-monitor-log-entry{padding:2px 0;border-bottom:1px solid color-mix(in srgb,var(--wb-border-subtle,#ededed) 70%,transparent);overflow-wrap:anywhere}',
    '.wbs-monitor-log-entry:last-child{border-bottom:none}',
    '.wbs-about-foot{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:10px}',
    '.wbs-about-ver{font-family:ui-monospace,SF Mono,Menlo,monospace;font-size:11px;font-weight:500;color:var(--wb-icon-tertiary,#999);letter-spacing:.3px}',
    '.wbs-about-feedback{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:var(--wb-button-primary-bg,#1f1f1f);background:rgba(0,0,0,.05);padding:5px 12px;border-radius:999px;text-decoration:none;transition:background .15s;flex-shrink:0;white-space:nowrap}',
    '.wbs-about-feedback:hover{background:rgba(0,0,0,.1)}',
    '.wbs-about-ghbtn{width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.06);color:var(--wb-color-text-primary,#1f1f1f);text-decoration:none;transition:background .15s,transform .15s;flex:0 0 32px}',
    '.wbs-about-ghbtn:hover{background:rgba(0,0,0,.1);transform:translateY(-1px)}',
    /* 自动更新：tab 红点 + 更新卡片 */
    '.wbs-tab{position:relative}',
    '.wbs-tab-dot::after{content:"";position:absolute;top:6px;right:9px;width:7px;height:7px;border-radius:50%;background:#e24b4a;box-shadow:0 0 0 2px var(--wb-bg-primary,#fff)}',
    '.wbs-about-update{border:1px solid rgba(226,75,74,.35);background:rgba(226,75,74,.06);padding:12px 14px;margin-bottom:10px}',
    '.wbs-update-head{display:flex;align-items:center;gap:8px;margin-bottom:6px}',
    '.wbs-update-dot{width:8px;height:8px;border-radius:50%;background:#e24b4a;flex-shrink:0}',
    '.wbs-update-title{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    // 版本说明逐条累积后很长：最多完整显示 10 行（12px × 1.6 × 10 = 192px），超出部分改为框内滚动，
    // 避免更新卡片把关于页其余内容一路顶下去。
    '.wbs-update-notes{font-size:12px;line-height:1.6;color:var(--wb-color-text-secondary,#666);white-space:pre-wrap;max-height:192px;overflow-y:auto;overscroll-behavior:contain;overflow-wrap:anywhere;padding-right:2px;scrollbar-width:thin;margin-bottom:10px}',
    '.wbs-update-notes-meta{font-size:12px;line-height:1.5;color:var(--wb-icon-tertiary,#999);margin-bottom:6px}',
    '.wbs-update-notes-heading{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f);margin:6px 0 3px}',
    '.wbs-update-notes-heading:first-child{margin-top:0}',
    '.wbs-update-notes-heading-warn{color:var(--wb-color-danger,#d4380d)}',
    '.wbs-update-notes-item{position:relative;padding-left:11px;margin:2px 0}',
    '.wbs-update-notes-item::before{content:"";position:absolute;left:2px;top:.62em;width:4px;height:4px;border-radius:50%;background:currentColor;opacity:.55}',
    '.wbs-update-notes-ordered{padding-left:17px}',
    '.wbs-update-notes-ordered::before{display:none}',
    '.wbs-update-notes-index{position:absolute;left:0;font-variant-numeric:tabular-nums}',
    '.wbs-update-notes-line{margin:2px 0}',
    '.wbs-update-notes-quote{margin:3px 0;padding-left:8px;border-left:2px solid color-mix(in srgb,currentColor 25%,transparent)}',
    '.wbs-update-notes-strong{font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-update-notes-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:0 3px;border-radius:4px;background:color-mix(in srgb,currentColor 10%,transparent)}',
    '.wbs-update-notes-pre{margin:3px 0;padding:6px 8px;border-radius:6px;background:color-mix(in srgb,currentColor 8%,transparent);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}',
    '.wbs-update-notes-link{color:inherit;text-decoration:underline;text-underline-offset:2px}',
    '.wbs-update-actions{display:flex;align-items:center;gap:10px;min-width:0}',
    '.wbs-update-manual-btn{font-size:12px;line-height:1.5;font-weight:500;color:var(--wb-color-text-primary,#1f1f1f);background:var(--wb-color-bg-secondary,rgba(128,128,128,.12));border:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 16%,transparent);padding:5px 12px;border-radius:8px;cursor:pointer;flex:none;white-space:nowrap}',
    '.wbs-update-btn{font-size:12px;font-weight:600;color:var(--wb-button-primary-fg,#fff);background:var(--wb-button-primary-bg,#1f1f1f);border:none;padding:6px 10px;border-radius:8px;cursor:pointer;transition:opacity .15s;flex:0 0 112px;min-width:112px;box-sizing:border-box;white-space:nowrap}',
    '.wbs-update-btn:hover{opacity:.85}',
    '.wbs-update-btn:disabled{opacity:.5;cursor:default}',
    '.wbs-update-progress{display:block;box-sizing:border-box;margin-top:8px;max-height:126px;overflow-y:auto;padding:7px 8px;border:1px solid rgba(226,75,74,.2);border-radius:8px;background:rgba(226,75,74,.045);font-size:10px;color:var(--wb-icon-tertiary,#888);line-height:1.5;overflow-wrap:anywhere;scrollbar-width:thin}',
    // 总大小未知（服务端没给 content-length）时不能用 0% 的静止条假装有进度，
    // 改成一个来回移动的色块，至少能证明传输还在继续。
    '.wbs-update-bar.wbs-update-bar-indeterminate>i{width:32%!important;animation:wbs-update-indeterminate 1.2s ease-in-out infinite}',
    '@keyframes wbs-update-indeterminate{0%{transform:translateX(-110%)}100%{transform:translateX(330%)}}',
    '.wbs-update-log-line{white-space:normal;word-break:break-word;padding:1px 0}',
    '.wbs-wallpaper-mode{display:flex;flex-wrap:wrap;gap:8px 18px;margin:10px 0;font-size:12px;color:var(--wb-color-text-primary)}',
    '.wbs-wallpaper-mode label{display:flex;align-items:center;gap:5px;cursor:pointer}.wbs-wallpaper-mode input{margin:0;accent-color:var(--wb-color-text-primary)}',
    '#wbs-wallpaper-random[hidden],#wbs-wallpaper-manual[hidden],#wbs-wallpaper-custom-wrap[hidden]{display:none}',
    '.wbs-wallpaper-label{display:block;margin-bottom:6px;font-size:12px;color:var(--wb-color-text-secondary)}',
    '.wbs-wallpaper-folder{display:flex;gap:6px;min-width:0;flex-wrap:wrap}.wbs-wallpaper-folder input{flex:1;min-width:100px;width:0}',
    '.wbs-wallpaper-folder input,.wbs-wallpaper-interval input,.wbs-wallpaper-interval select{box-sizing:border-box;height:28px;padding:4px 7px;border:1px solid var(--wb-border-default);border-radius:7px;background:var(--wb-bg-input);color:var(--wb-color-text-primary);font:inherit;font-size:12px}',
    '.wbs-wallpaper-button{height:28px;flex-shrink:0;padding:4px 9px;border:1px solid var(--wb-border-default);border-radius:7px;background:var(--wb-bg-secondary);color:var(--wb-color-text-primary);font:inherit;font-size:12px;cursor:pointer;transition:background .15s,border-color .15s}',
    '.wbs-wallpaper-button:hover{background:var(--wb-bg-hover);border-color:var(--wb-border-hover)}.wbs-wallpaper-button:disabled,#wbs-wallpaper-random input:disabled,#wbs-wallpaper-random select:disabled{opacity:.5;cursor:default}',
    '.wbs-wallpaper-button:focus-visible,#wbs-wallpaper-random input:focus-visible,#wbs-wallpaper-random select:focus-visible,.wbs-wallpaper-mode input:focus-visible{outline:2px solid var(--wb-accent-blue,var(--wb-color-text-primary));outline-offset:2px}',
    '.wbs-wallpaper-interval{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:10px;font-size:12px;color:var(--wb-color-text-secondary)}.wbs-wallpaper-interval>label:first-child{margin-right:auto}#wbs-wallpaper-custom-wrap{display:flex;align-items:center;gap:5px}#wbs-wallpaper-minutes{width:64px}',
    '.wbs-wallpaper-actions{display:flex;align-items:center;gap:8px;margin-top:10px;min-width:0}.wbs-wallpaper-status{min-width:0;overflow-wrap:anywhere;font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary);text-wrap:pretty}.wbs-wallpaper-status[data-error="1"]{color:var(--wb-color-text-primary)}',
    '.wbs-wallpaper-hint{margin-top:8px;font-size:12px;line-height:1.6;overflow-wrap:anywhere;color:var(--wb-color-text-secondary);text-wrap:pretty}',
    /* 官方壁纸网格 */
    '.wbs-wallpapers{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}',
    '.wbs-wp{border-radius:10px;overflow:hidden;cursor:pointer;border:2px solid transparent;transition:all .15s;position:relative}',
    '.wbs-wp:hover{transform:translateY(-2px);border-color:var(--wb-border-hover,#bbb)}',
    '.wbs-wp.active{border-color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-wp-thumb{aspect-ratio:3/2;background:var(--wb-bg-tertiary,#f0f0f0)}',
    '.wbs-wp-thumb img{width:100%;height:100%;object-fit:cover;display:block}',
    '.wbs-wp-badge{position:absolute;top:4px;right:4px;min-width:18px;height:18px;padding:0 4px;border-radius:9px;background:rgba(0,0,0,.55);color:#fff;font-size:10px;font-weight:700;line-height:18px;text-align:center}',
    '.wbs-wp.active .wbs-wp-badge{background:#fff;color:#0a0a0a}',
    '.wbs-wp-loading{padding:20px 0;text-align:center;color:var(--wb-icon-tertiary,#999);font-size:12px;grid-column:1/-1}',
    '.wbs-wp.busy{opacity:.6;pointer-events:none}',
    /* 自定义壁纸网格：三列布局、删除按钮（悬浮显示）、选中矢量角标 */
    '.wbs-custom-wallpapers{grid-template-columns:repeat(3,1fr);margin-top:10px}',
    '.wbs-wp-custom .wbs-wp-del{position:absolute;top:4px;left:4px;z-index:3;width:20px;height:20px;border:none;border-radius:6px;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;opacity:0;transition:opacity .15s;padding:0;font-family:inherit;display:flex;align-items:center;justify-content:center}',
    '.wbs-wp-custom:hover .wbs-wp-del{opacity:1}',
    '.wbs-wp-custom .wbs-wp-del:hover{background:#e24b4a}',
    '.wbs-wp-del-ico{position:relative;display:block;width:10px;height:10px}',
    '.wbs-wp-del-ico::before,.wbs-wp-del-ico::after{content:"";position:absolute;left:50%;top:50%;width:10px;height:1.5px;background:currentColor;border-radius:1px;transform:translate(-50%,-50%) rotate(45deg)}',
    '.wbs-wp-del-ico::after{transform:translate(-50%,-50%) rotate(-45deg)}',
    '.wbs-wp-custom.active::after{content:"";position:absolute;top:4px;right:4px;width:16px;height:16px;border-radius:50%;background:var(--wb-button-primary-bg,#1f1f1f);box-shadow:0 0 0 2px rgba(255,255,255,.85)}',
    '.wbs-wp-custom.active::before{content:"";position:absolute;top:8px;right:8px;width:8px;height:5px;border-left:2px solid var(--wb-button-primary-fg,#fff);border-bottom:2px solid var(--wb-button-primary-fg,#fff);transform:rotate(-45deg);z-index:2}',
    '.wbs-wp-custom .wbs-wp-badge{background:rgba(0,0,0,.35)}',
    /* 主题切换 segmented（默认 / WorkDaddy / 官方内置深色主题）：样式与下方壁纸来源切换按钮统一 */
    '.wbs-theme-seg{display:flex;flex-wrap:wrap;justify-content:flex-start;background:var(--wb-bg-tertiary,#f0f0f0);border-radius:10px;padding:3px;gap:3px;margin-bottom:8px}',
    '.wbs-theme-groups{display:flex;flex-direction:column;gap:6px;margin-bottom:8px}',
    '.wbs-theme-groups .wbs-theme-seg{margin-bottom:0}',
    '.wbs-theme-palettes .wbs-theme-opt{flex:1 1 auto;padding:6px 8px}',
    '.wbs-theme-status{min-height:16px;margin:-2px 0 8px;color:var(--wb-color-text-secondary,#68686d);font-size:11px;line-height:16px}.wbs-theme-status[data-state="saved"],.wbs-theme-status[data-state="saved-error"]{color:var(--wb-status-warning,#9a5b00)}.wbs-theme-status[data-state="error"]{color:var(--wb-status-error,#a52828)}',
    '.wbs-theme-option{position:relative;text-align:center;line-height:normal}.wbs-theme-option input{position:absolute;opacity:0;width:1px;height:1px}.wbs-theme-option:has(input:focus-visible){outline:2px solid var(--wb-icon-secondary);outline-offset:1px}',
    '.wbs-theme-opt{flex:0 0 auto;min-width:0;padding:6px 11px;border:none;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:12px;font-weight:600;cursor:pointer;transition:background .15s,color .15s,box-shadow .15s;font-family:inherit;white-space:nowrap}',
    /* 悬浮机器人与主题深浅两处分段控件等宽铺满；主题配色行按内容自适应宽度，英文变长时换行而不重叠 */
    '.wbs-robot-seg .wbs-theme-opt,.wbs-theme-modes .wbs-theme-opt{flex:1 1 0;min-width:0}',
    '.wbs-theme-opt:hover{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-theme-opt.active{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 4px rgba(0,0,0,.2)}',
    /* 背景图来源切换（WorkDaddy 壁纸 / 自定义背景图） */
    '.wbs-bg-source{display:flex;background:var(--wb-bg-tertiary,#f0f0f0);border-radius:10px;padding:3px;gap:3px;margin-bottom:8px}',
    '.wbs-bg-src{flex:1;padding:6px 4px;border:none;border-radius:8px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:12px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;white-space:nowrap}',
    '.wbs-bg-src:hover{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-bg-src.active{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 4px rgba(0,0,0,.2)}',
    '.wbs-bg-panel{margin-bottom:10px}',
    '.wbs-bg-upload{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:22px 12px;border:1.5px dashed var(--wb-border-strong,#ccc);border-radius:12px;color:var(--wb-icon-secondary,#666);font-size:12px;font-weight:600;cursor:pointer;transition:all .15s;text-align:center;background:color-mix(in srgb,var(--wb-bg-tertiary,#f0f0f0) 40%,transparent)}',
    '.wbs-bg-upload:hover,.wbs-bg-upload.drag{border-color:var(--wb-accent-blue,#4f86ff);color:var(--wb-color-text-primary,#1f1f1f);background:color-mix(in srgb,var(--wb-accent-blue,#4f86ff) 8%,transparent)}',
    '.wbs-bg-upload-ico{width:30px;height:30px;border-radius:50%;background:var(--wb-bg-hover,#e8e9eb);display:flex;align-items:center;justify-content:center;font-size:14px;line-height:1;font-weight:400}',
    '.wbs-bg-upload-hint{font-size:12px;color:var(--wb-color-text-secondary,#666);font-weight:400;overflow-wrap:anywhere;text-wrap:pretty;line-height:1.5}',
    '.wbs-bg-preview{display:none;width:100%;max-height:140px;object-fit:cover;border-radius:10px;margin-top:8px;border:1px solid var(--wb-border-subtle,#eee)}',
    '.wbs-avatar-option{position:relative;display:flex;flex-direction:column;align-items:center;gap:4px;cursor:pointer;font-size:10px;color:var(--wb-color-text-secondary)}.wbs-avatar-option input{position:absolute;opacity:0;width:1px;height:1px}.wbs-avatar-option img,.wbs-avatar-default-mark{box-sizing:border-box;width:42px;height:42px;padding:3px;object-fit:contain;border:1px solid var(--wb-border-subtle);border-radius:10px;background:var(--wb-bg-tertiary)}.wbs-avatar-option input:checked+img,.wbs-avatar-option input:checked+.wbs-avatar-default-mark{border-color:var(--wb-button-primary-bg);box-shadow:0 0 0 1px var(--wb-button-primary-bg)}.wbs-avatar-option input:focus-visible+img,.wbs-avatar-option input:focus-visible+.wbs-avatar-default-mark{outline:2px solid var(--wb-accent-blue);outline-offset:3px}.wbs-avatar-default-mark{display:flex;align-items:center;justify-content:center;color:var(--wb-icon-secondary);font-size:14px;font-weight:600;line-height:1}',
    /* 背景蒙版 / 背景毛玻璃滑块：标题与说明一行 百分比靠右 滑杆独占下一行 带填充进度与圆形滑块 */
    '.wbs-mask-row{display:flex;flex-direction:column;gap:7px;margin-top:10px;padding:9px 12px 10px;border:1px solid var(--wb-border-subtle,rgba(0,0,0,.08));border-radius:10px;background:color-mix(in srgb,var(--wb-bg-tertiary,#f5f5f5) 45%,transparent)}',
    '.wbs-mask-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;min-width:0}',
    '.wbs-mask-row .wbs-blur-label{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;min-width:0;white-space:normal;font-size:12px;font-weight:600;line-height:1.4;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-mask-row .wbs-blur-hint{font-size:12px;font-weight:400;line-height:1.5;color:var(--wb-color-text-secondary,#666);opacity:.78}',
    '.wbs-mask-row input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:16px;margin:0;padding:0;background:transparent;cursor:pointer}',
    '.wbs-mask-row input[type=range]:focus{outline:none}',
    '.wbs-mask-row input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:linear-gradient(to right,var(--wb-color-text-primary,#1f1f1f) 0,var(--wb-color-text-primary,#1f1f1f) var(--wbs-slider-pct,0%),color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 20%,transparent) var(--wbs-slider-pct,0%),color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 20%,transparent) 100%)}',
    '.wbs-mask-row input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;margin-top:-5px;border-radius:50%;border:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 22%,transparent);background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);cursor:pointer}',
    '.wbs-mask-row input[type=range]:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 2px var(--wb-accent-blue,#4f86ff),0 1px 3px rgba(0,0,0,.3)}',
    '.wbs-mask-val{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f);flex-shrink:0;min-width:36px;text-align:right;font-variant-numeric:tabular-nums}',
    /* 头像/增强行 */
    '.wbs-avatar-row{display:flex;align-items:flex-start;flex-wrap:wrap;gap:12px;margin-bottom:10px}.wbs-avatar-custom-list{display:contents}.wbs-avatar-custom{position:relative}.wbs-avatar-add{box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex:0 0 42px;width:42px;height:42px;padding:3px;border:1px dashed var(--wb-border-default);border-radius:10px;background:var(--wb-bg-tertiary);color:var(--wb-icon-secondary);cursor:pointer}.wbs-avatar-add:hover{background:var(--wb-bg-hover)}.wbs-avatar-add:focus-visible,.wbs-avatar-delete:focus-visible{outline:2px solid var(--wb-icon-secondary);outline-offset:2px}.wbs-avatar-delete{position:absolute;top:-6px;right:-6px;display:flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:1px solid var(--wb-border-default);border-radius:50%;background:var(--wb-bg-popover);color:var(--wb-color-text-primary);cursor:pointer;opacity:0;pointer-events:none}.wbs-avatar-custom:hover .wbs-avatar-delete,.wbs-avatar-custom:focus-within .wbs-avatar-delete{opacity:1;pointer-events:auto}',
    '.wbs-tab svg{flex-shrink:0}',
    /* 头像编辑弹窗：大预览 + 表情/Daddy 色/天线球色选择 */
    /* 重启资源管理器提示：与面板弹窗同一套变量，深浅色都跟随 */
    '.wbs-icon-gate-hint{display:flex;align-items:center;gap:7px;margin-top:12px;font-size:12px;color:var(--wb-color-text-secondary,#666);cursor:pointer;line-height:1.5}',
    '.wbs-icon-gate-hint input{margin:0;accent-color:var(--wb-button-primary-bg,#141416)}',
    '.wbs-avatar-editor{box-sizing:border-box;width:420px;max-width:calc(100% - 28px);max-height:calc(100% - 28px);display:flex;flex-direction:column}',
    '.wbs-avatar-editor-body{display:flex;flex-direction:column;gap:12px;overflow-y:auto;margin-bottom:14px;padding:1px 3px 3px;scrollbar-width:none;-ms-overflow-style:none;overscroll-behavior:contain}',
    '.wbs-avatar-editor-body::-webkit-scrollbar{width:0;height:0}',
    /* 预览留一圈底色，头像卡片浮在柔光上 */
    '.wbs-avatar-editor-preview{position:relative;align-self:center;display:flex;align-items:center;justify-content:center;width:128px;height:128px;border-radius:32px;overflow:hidden;background:radial-gradient(120% 100% at 50% 0%,rgba(255,255,255,.16),rgba(255,255,255,0) 68%),#17181d;box-shadow:0 0 0 1px var(--wb-border-subtle,rgba(0,0,0,.1)),0 14px 30px -20px rgba(0,0,0,.65)}',
    '.wbs-avatar-editor-preview img{display:block;width:108px;height:108px;border-radius:24px;box-shadow:0 10px 22px -14px rgba(0,0,0,.85);transform-origin:50% 60%}',
    '.wbs-avatar-editor>.wbs-modal-title{font-size:13px;letter-spacing:.01em}',
    '.wbs-avatar-editor-group{display:flex;flex-direction:column;gap:7px}',
    '.wbs-avatar-editor-label{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;letter-spacing:.01em;color:var(--wb-color-text-secondary,#666)}',
    '.wbs-avatar-editor-label::before{content:"";width:3px;height:10px;border-radius:2px;background:currentColor;opacity:.32}',
    '.wbs-avatar-editor-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:6px}',
    '.wbs-avatar-editor-grid.is-swatches{grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}',
    /* 表情卡：悬停轻抬，选中用细环加右上角圆点，不靠粗描边撑体量 */
    '.wbs-avatar-editor-face{position:relative;display:flex;min-width:0;flex-direction:column;align-items:center;gap:3px;padding:5px 2px;border:1px solid var(--wb-border-subtle,rgba(0,0,0,.12));border-radius:11px;background:var(--wb-bg-tertiary);color:var(--wb-color-text-secondary,#666);font-size:10px;line-height:1.15;font-family:inherit;cursor:pointer;transition:transform .18s cubic-bezier(.2,.8,.3,1),border-color .18s,background .18s,box-shadow .18s,color .18s}',
    '.wbs-avatar-editor-face img{display:block;width:32px;height:32px;border-radius:8px;box-shadow:0 0 0 1px color-mix(in srgb,var(--wb-color-text-primary,#000) 14%,transparent),0 4px 10px -6px rgba(0,0,0,.35);transition:transform .18s cubic-bezier(.2,.8,.3,1)}',
    '.wbs-avatar-editor-face span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-avatar-editor-face:hover{border-color:var(--wb-border-strong,#bbb);background:var(--wb-bg-hover,var(--wb-bg-tertiary));transform:translateY(-1px)}',
    '.wbs-avatar-editor-face:hover img{transform:scale(1.06)}',
    '.wbs-avatar-editor-face:active{transform:scale(.96);transition-duration:.08s}',
    '.wbs-avatar-editor-face.is-active{border-color:color-mix(in srgb,var(--wb-button-primary-bg,#141416) 70%,transparent);background:color-mix(in srgb,var(--wb-button-primary-bg,#141416) 11%,var(--wb-bg-tertiary));color:var(--wb-color-text-primary,#1f1f1f);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wb-button-primary-bg,#141416) 70%,transparent),0 8px 18px -12px color-mix(in srgb,var(--wb-button-primary-bg,#141416) 75%,transparent);animation:wbs-avatar-pick .26s cubic-bezier(.2,.8,.3,1)}',
    '.wbs-avatar-editor-face.is-active::after{content:"";position:absolute;top:5px;right:5px;width:6px;height:6px;border-radius:50%;background:var(--wb-button-primary-bg,#141416);box-shadow:0 0 0 2px var(--wb-bg-tertiary)}',
    /* 色块：选中环走内阴影不向外扩，配合轻放大与高光 */
    '.wbs-avatar-editor-swatch{box-sizing:border-box;width:100%;height:26px;padding:0;border:1px solid rgba(0,0,0,.14);border-radius:9px;cursor:pointer;box-shadow:inset 0 1px 0 rgba(255,255,255,.24);transition:transform .18s cubic-bezier(.2,.8,.3,1),box-shadow .18s,border-color .18s}',
    '.wbs-avatar-editor-swatch:hover{transform:translateY(-1px);border-color:rgba(0,0,0,.3);box-shadow:inset 0 1px 0 rgba(255,255,255,.3),0 5px 12px -8px rgba(0,0,0,.6)}',
    '.wbs-avatar-editor-swatch:active{transform:scale(.95);transition-duration:.08s}',
    '.wbs-avatar-editor-swatch.is-active{transform:scale(1.04);border-color:transparent;box-shadow:inset 0 0 0 2px rgba(255,255,255,.92),inset 0 0 0 3px rgba(0,0,0,.55),0 7px 16px -9px rgba(0,0,0,.55);animation:wbs-avatar-pop .26s cubic-bezier(.2,.8,.3,1)}',
    '.wbs-modal :is(button,input):focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:2px}',
    '.wbs-avatar-editor :is(button,input):focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:2px}',
    '@keyframes wbs-avatar-pick{0%{transform:scale(.94)}55%{transform:scale(1.03)}100%{transform:scale(1)}}',
    '@keyframes wbs-avatar-pop{0%{transform:scale(.95)}55%{transform:scale(1.07)}100%{transform:scale(1.04)}}',
    '@media (prefers-reduced-motion:reduce){.wbs-avatar-editor-face,.wbs-avatar-editor-swatch{animation:none;transition:none}}',
    '.wbs-enh-row{display:flex;gap:8px;margin-bottom:8px}',
    '.wbs-enh-tip{font-size:12px;color:var(--wb-color-text-secondary,#666);line-height:1.5;padding:4px 2px 0}',
    /* 账号列表容器 + 退出按钮 */
    // 下内边距 13px + 1px 分隔线 = 14px：与卡片之间的视觉间距对齐（卡片下外边距 4px +
    // 下一张卡上内边距 8px + 文字行距 2px），否则第一张卡会贴着工具条，上下留白不一致。
    '.wbs-acct-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px 13px;border-bottom:1px solid var(--wb-border-subtle,#f0f0f0);background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 25%,transparent);flex-shrink:0}',
    '#wbs-account-order-mask{pointer-events:auto;overscroll-behavior:contain}',
    '.wbs-account-order-modal{box-sizing:border-box;width:380px;max-width:calc(100% - 28px);max-height:calc(100% - 28px);display:flex;flex-direction:column;overflow:hidden;gap:0}.wbs-account-order-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:4px;flex:0 0 auto}.wbs-account-order-head .wbs-modal-title{margin:0}.wbs-account-order-close{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;flex:0 0 24px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:14px;line-height:1;cursor:pointer}.wbs-account-order-close:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}.wbs-account-order-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}',
    '.wbs-account-settings-section{margin:14px 0 7px;padding-bottom:5px;border-bottom:1px solid var(--wb-border-subtle,#eee);font-size:11px;font-weight:650;line-height:1.35;color:var(--wb-color-text-secondary,#666)}.wbs-account-order-body [data-persona-settings] .wbs-account-settings-section{margin-top:2px}.wbs-account-settings-hint{margin:-3px 0 7px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}.wbs-account-order-modal .wbs-persona-description{margin:7px 0 0;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.55;overflow-wrap:anywhere}.wbs-persona-source-label{display:block;margin-top:8px}.wbs-persona-source-label select{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:8px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px}',
    '.wbs-account-settings-toggle{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:38px;margin:0 0 6px;padding:7px 9px;border:1px solid var(--wb-border-subtle,#eee);border-radius:8px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 42%,transparent);font-size:12px;cursor:pointer}.wbs-account-settings-toggle>span:first-child{min-width:0;line-height:1.45;overflow-wrap:anywhere}.wbs-account-settings-toggle .wbs-switch{flex:0 0 auto}.wbs-account-settings-group{display:flex;flex-direction:column;gap:6px}.wbs-account-settings-group .wbs-account-settings-toggle{margin:0}',
    '.wbs-account-order-modes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;font-size:12px}.wbs-account-order-modes label{display:flex;min-width:0;align-items:center;gap:7px;padding:8px 9px;border:1px solid var(--wb-border-subtle,#eee);border-radius:8px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 42%,transparent);cursor:pointer;line-height:1.35}.wbs-account-order-modes label:has(input:checked){border-color:var(--wb-button-primary-bg,#1f1f1f);background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 8%,transparent)}.wbs-account-order-modes input{margin:0;accent-color:var(--wb-button-primary-bg);flex:0 0 auto}',
    '.wbs-account-settings-segment{flex-wrap:nowrap}.wbs-account-settings-segment .wbs-theme-opt{flex:1 1 0;min-width:0}',
    '.wbs-settings-import-modal{box-sizing:border-box;width:420px;max-width:calc(100% - 28px);max-height:calc(100% - 28px);display:flex;flex-direction:column;overflow:hidden;gap:0}.wbs-settings-import-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}.wbs-settings-import-modal>.wbs-modal-actions{margin-top:12px;padding-top:10px;border-top:1px solid var(--wb-border-subtle,#eee);flex:0 0 auto}.wbs-settings-import-modal .wbs-password-error:empty{display:none}.wbs-settings-import-modal button:disabled{opacity:.5;cursor:default}',
    '.wbs-settings-import-list{display:flex;flex-direction:column;gap:4px;margin:0 0 6px}.wbs-settings-import-row{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:6px 9px;border:1px solid var(--wb-border-subtle,#eee);border-radius:8px;font-size:12px;line-height:1.5}.wbs-settings-import-row.is-warn{border-color:color-mix(in srgb,var(--wb-color-danger,#d4380d) 45%,transparent);color:var(--wb-color-danger,#d4380d)}.wbs-settings-import-row>span:first-child{flex:0 0 auto;max-width:46%;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}.wbs-settings-import-value{flex:1 1 auto;min-width:0;text-align:right;overflow-wrap:anywhere;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-settings-import-row.is-warn .wbs-settings-import-value{color:inherit}.wbs-settings-import-diff{display:inline-flex;flex-wrap:wrap;align-items:baseline;justify-content:flex-end;gap:4px}.wbs-settings-import-old{color:var(--wb-color-text-secondary,#666);text-decoration:line-through;overflow-wrap:anywhere}.wbs-settings-import-tag{flex:0 0 auto;padding:1px 6px;border-radius:6px;font-size:12px;line-height:1.5;background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 8%,transparent);color:var(--wb-color-text-secondary,#666)}',
    '.wbs-settings-import-policy{display:flex;gap:6px;margin:0 0 6px}.wbs-settings-import-policy label{flex:1 1 0;display:flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:6px 8px;border:1px solid var(--wb-border-subtle,#eee);border-radius:8px;font-size:12px;line-height:1.5;cursor:pointer}.wbs-settings-import-policy label:has(input:checked){border-color:var(--wb-button-primary-bg,#1f1f1f);background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 8%,transparent)}.wbs-settings-import-policy input{margin:0;accent-color:var(--wb-button-primary-bg);flex:0 0 auto}.wbs-settings-import-summary{margin:0 0 7px;display:flex;flex-wrap:wrap;gap:4px 8px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5}',

    '.wbs-account-order-modal>.wbs-modal-actions{margin-top:12px;padding-top:10px;border-top:1px solid var(--wb-border-subtle,#eee);flex:0 0 auto}.wbs-account-order-modal .wbs-password-error:empty{display:none}.wbs-account-order-modal :is(button,input,select):focus-visible{outline:2px solid var(--wb-accent-blue);outline-offset:2px}.wbs-account-order-modal button:disabled{opacity:.5;cursor:default}',
    ':is(.wbs-account-order-modal,.wbs-persona-notice) .wbs-modal-btn:not(.wbs-modal-ok){color:var(--wb-color-text-secondary,#666)}:is(.wbs-account-order-modal,.wbs-persona-notice) .wbs-modal-btn:not(.wbs-modal-ok):hover{color:var(--wb-color-text-primary,#1f1f1f)}',
    '@media(max-width:420px){.wbs-account-order-modal{width:100%;max-width:calc(100% - 20px)}.wbs-account-order-modes{grid-template-columns:1fr}}',
    'html[data-wbs-theme-id="nebula"] .wbs-account-note-footer .primary{background:rgba(255,255,255,.9) !important;border-color:rgba(255,255,255,.9) !important;color:#11121a !important}.wbs-account-note-footer .primary:focus-visible{outline-color:var(--wb-color-text-primary,#1f1f1f)}html[data-wbs-theme-id="nebula"] .wbs-account-note-footer .primary:disabled{background:rgba(255,255,255,.78) !important;border-color:rgba(255,255,255,.78) !important;color:#34343c !important;opacity:1 !important}',
    '.wbs-credit-summary-popover{position:fixed;z-index:2147483647;box-sizing:border-box;width:300px;max-width:calc(100vw - 16px);padding:12px;background:var(--wb-bg-popover,var(--wb-bg-primary));color:var(--wb-color-text-primary);border:1px solid var(--wb-border-default);border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.18);font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--wb-scrollbar-thumb,var(--vscode-scrollbarSlider-background,rgba(128,128,128,.45))) transparent;pointer-events:auto}',
    '.wbs-credit-summary-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}.wbs-credit-summary-head strong{font-size:12px}',
    '.wbs-credit-summary-chart{max-height:230px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--wb-scrollbar-thumb,var(--vscode-scrollbarSlider-background,rgba(128,128,128,.45))) transparent}.wbs-credit-summary-row{display:grid;grid-template-columns:46px 14px 56px minmax(30px,1fr);align-items:center;gap:6px;min-height:28px}.wbs-credit-summary-row+.wbs-credit-summary-row{border-top:1px solid var(--wb-border-subtle);padding-top:5px;margin-top:2px}.wbs-credit-summary-row>span{font-size:11px;color:var(--wb-color-text-secondary)}.wbs-credit-summary-icon{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--wb-color-text-secondary)}.wbs-credit-summary-icon svg{display:block;width:14px;height:14px}.wbs-credit-summary-row>b{text-align:left;font-size:11px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.wbs-credit-summary-track{display:flex;align-items:stretch;gap:2px;height:8px;border-radius:4px;background:var(--wb-bg-tertiary);overflow:visible}.wbs-credit-summary-track .wbs-credit-segment{height:8px;min-width:3px}.wbs-credit-summary-track i{display:block;height:100%;border-radius:4px;}',
    // 积分明细滚动条复用浮层通用配色（--wb-scrollbar-thumb 宿主一致链），内容溢出即常驻显示，
    // 不再靠 .is-scrolling 临时显色；!important 压过下方通用规则对浮层 thumb 的透明覆盖。
    ':is(.wbs-credit-summary-popover,.wbs-credit-summary-chart)::-webkit-scrollbar{width:6px}:is(.wbs-credit-summary-popover,.wbs-credit-summary-chart)::-webkit-scrollbar-track{background:transparent}:is(.wbs-credit-summary-popover,.wbs-credit-summary-chart)::-webkit-scrollbar-thumb{background:var(--wb-scrollbar-thumb,var(--vscode-scrollbarSlider-background,rgba(128,128,128,.45)))!important;border-radius:3px}:is(.wbs-credit-summary-popover,.wbs-credit-summary-chart)::-webkit-scrollbar-thumb:hover{background:var(--wb-scrollbar-thumb-hover,var(--vscode-scrollbarSlider-hoverBackground,rgba(128,128,128,.62)))!important}',
    'html.cb-dark .wbs-credit-summary-popover,html[data-theme="dark"] .wbs-credit-summary-popover,body[data-vscode-theme-name="IDE Night"] .wbs-credit-summary-popover{background:var(--wb-bg-popover,var(--wb-bg-primary));color:var(--wb-color-text-primary);border-color:var(--wb-border-default)}',
    '@media(max-width:600px){.wbs-acct-toolbar{flex-wrap:wrap;gap:8px}.wbs-acct-summary{flex-wrap:wrap}.wbs-acct-actions{margin-left:auto}}',
    '.wbs-acct-summary{display:flex;align-items:center;gap:12px;min-width:0}.wbs-acct-summary>[data-act="model-rate-limit-summary"]{margin-left:-7px}',
    '.wbs-acct-eye{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--wb-icon-secondary,var(--wb-color-text-secondary,#666));cursor:pointer;flex-shrink:0;transition:color .15s,background-color .15s}',
    '.wbs-acct-eye:hover{background:var(--wb-bg-hover,#f0f0f0);color:var(--wb-color-text,#222)}',
    '.wbs-acct-eye:active{transform:scale(.94)}',
    '.wbs-acct-eye:focus-visible{outline:2px solid var(--wb-accent,#4c8dff);outline-offset:1px}',
    '.wbs-acct-stat{display:flex;align-items:center;gap:5px;white-space:nowrap;line-height:1}',
    '.wbs-acct-stat span,.wbs-acct-stat strong{font-size:12px}',
    '.wbs-acct-stat span{color:var(--wb-icon-tertiary,#999);font-weight:500}',
    '.wbs-acct-stat strong{color:var(--wb-color-text-primary,#1f1f1f);font-weight:700;font-variant-numeric:tabular-nums}',
    '.wbs-acct-stat-divider{width:1px;height:18px;background:var(--wb-border-subtle,#e8e8e8);flex-shrink:0}',
    '.wbs-acct-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}',
    '.wbs-acct-io{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:5px 8px;border:1px solid var(--wb-border-subtle,#e6e6e6);border-radius:7px;background:var(--wb-bg-tertiary,#fafafa);color:var(--wb-color-text-secondary,#555);font-size:11px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;min-width:0;line-height:1.2}',
    '.wbs-acct-io:hover{background:var(--wb-bg-hover,#f0f0f0);border-color:var(--wb-border-default,#d5d5d5)}',
    '.wbs-acct-io svg{flex-shrink:0}',
    '.wbs-acct-io span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.wbs-acct-icon{width:28px;height:28px;padding:0;border-radius:8px}',
    '.wbs-acct-list{flex:1;min-height:0;overflow-y:auto;padding-right:2px}',
    '.wbs-logout-btn{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;margin-top:10px;padding:10px 0;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:12px;background:transparent;color:var(--wb-icon-secondary,#666);font-size:12px;font-weight:600;cursor:pointer;transition:all .15s;font-family:inherit;flex-shrink:0}',
    '.wbs-logout-btn:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f);border-color:var(--wb-border-default,#d5d5d5)}',
    '.wbs-logout-btn.armed{background:#f53f3f;color:#fff;border-color:#f53f3f}',
    '.wbs-logout-btn svg{width:15px;height:15px}',
    '.wbs-session-copy-notice{position:fixed;z-index:2147483647;box-sizing:border-box;min-height:108px;padding:12px 13px 11px;border:1px solid var(--wb-border-subtle,rgba(0,0,0,.1));border-radius:13px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f2937);box-shadow:0 12px 34px rgba(0,0,0,.18);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;animation:wbs-session-copy-in .2s cubic-bezier(.22,1,.36,1);pointer-events:auto}',
    '@keyframes wbs-session-copy-in{from{opacity:0;transform:translateY(7px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}',
    '.wbs-session-copy-head{display:flex;align-items:center;gap:7px;min-height:22px}',
    '.wbs-session-copy-icon{display:inline-flex;align-items:center;justify-content:center;width:23px;height:23px;flex:0 0 23px;border-radius:7px;background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 13%,transparent);color:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-session-copy-title{min-width:0;flex:1;font-size:12px;font-weight:700;line-height:1.35;overflow-wrap:anywhere}',
    '.wbs-session-copy-close{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;flex:0 0 22px;margin:-2px -3px -2px 1px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--wb-icon-tertiary,#8a8f98);font:inherit;font-size:14px;line-height:1;cursor:pointer}',
    '.wbs-session-copy-close:hover{background:var(--wb-bg-hover,#f5f6f8);color:var(--wb-color-text-primary,#1f2937)}',
    '.wbs-session-copy-close:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:1px}',
    '.wbs-session-copy-route{margin:6px 28px 8px 30px;color:var(--wb-color-text-secondary,#667085);font-size:10px;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-session-copy-track{height:6px;overflow:hidden;border-radius:999px;background:var(--wb-bg-tertiary,#edf0f3);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wb-border-subtle,#dfe3e8) 65%,transparent)}',
    '.wbs-session-copy-fill{display:block;width:0;height:100%;border-radius:inherit;background:var(--wb-button-primary-bg,#1f1f1f);transition:width .25s ease}',
    '.wbs-session-copy-status{min-height:16px;margin-top:7px;color:var(--wb-color-text-secondary,#667085);font-size:10px;line-height:1.45;overflow-wrap:anywhere}',
    '.wbs-session-copy-transfer{margin-top:4px;color:var(--wb-color-text-secondary);font-size:10px;line-height:1.35;font-variant-numeric:tabular-nums;text-align:right;overflow-wrap:anywhere}',
    '.wbs-session-copy-summary{display:flex;flex-direction:column;gap:6px;min-width:0;max-width:100%;margin-top:3px;color:var(--wb-color-text-primary,#1f1f1f);font-size:10px;line-height:1.45}',
    '.wbs-session-copy-summary-group{display:flex;flex-direction:column;gap:1px;min-width:0}.wbs-session-copy-summary-label{align-self:flex-start;display:inline-flex;align-items:center;margin:3px 0 2px;padding:4px 9px;border-radius:999px;font-size:11px;font-weight:700;line-height:1.3}.wbs-session-copy-summary-group.is-copied .wbs-session-copy-summary-label{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 14%,transparent);color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-session-copy-summary-group.is-failed .wbs-session-copy-summary-label{background:color-mix(in srgb,#c77a17 15%,transparent);color:#b05d18}.wbs-session-copy-summary-line{min-width:0;padding-left:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-session-copy-summary-line.is-copied{color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-session-copy-summary-line.is-failed{color:#b05d18}',
    '.wbs-session-copy-actions{display:flex;align-items:center;justify-content:flex-start;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--wb-border-subtle,#e5e7eb)}',
    '.wbs-session-copy-details-btn{min-height:26px;padding:4px 9px;border:1px solid var(--wb-border-default,#d7dbe0);border-radius:7px;background:var(--wb-bg-hover,#f5f6f8);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:10px;cursor:pointer}',
    '.wbs-session-copy-details-btn:hover{background:var(--wb-bg-active,#e9edf2)}',
    '.wbs-session-copy-details-btn:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:1px}',
    '.wbs-session-copy-countdown{margin-left:auto;color:var(--wb-color-text-secondary,#667085);font-size:10px;white-space:nowrap}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-session-copy-countdown{color:var(--wb-color-text-secondary,#b9bdc7)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-session-copy-details-btn{border-color:var(--wb-border-default,#4b4e56);background:var(--wb-bg-hover,#34363b);color:var(--wb-color-text-primary,#f2f3f5)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-session-copy-details-btn:hover{background:var(--wb-bg-active,#41444b)}:is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) .wbs-session-copy-notice.is-conflict .wbs-session-copy-icon{color:var(--wb-color-text-warning,#e4b36a)}',
    '.wbs-modal.wbs-session-copy-details{display:grid;grid-template-rows:auto auto minmax(0,1fr) auto;width:min(620px,calc(100vw - 28px));height:min(620px,calc(100vh - 28px));box-sizing:border-box;overflow:hidden}',
    '.wbs-session-copy-details-summary{margin-top:4px;color:var(--wb-color-text-secondary,#667085);font-size:11px;font-variant-numeric:tabular-nums}',
    '.wbs-session-copy-detail-tabs{margin-top:12px;margin-bottom:0}.wbs-session-copy-detail-tabs .wbs-model-tab{font-size:12px}',
    '.wbs-session-copy-detail-list{min-height:0;overflow:auto;margin-top:12px;border:1px solid var(--wb-border-subtle,#e2e5e9);border-radius:8px;background:var(--wb-bg-secondary,#fafbfc)}',
    '.wbs-session-copy-detail-row{display:grid;grid-template-columns:58px minmax(0,1fr) minmax(0,1.1fr);gap:8px;align-items:center;min-height:34px;padding:6px 9px;border-bottom:1px solid var(--wb-border-subtle,#e7e9ed);font-size:11px}',
    '.wbs-session-copy-detail-row:last-child{border-bottom:0}',
    '.wbs-session-copy-detail-row.is-copied{grid-template-columns:58px minmax(0,1fr) auto}.wbs-session-copy-detail-row.is-copied .wbs-session-copy-detail-note{grid-column:2/-1;grid-row:2}.wbs-session-copy-detail-size{grid-column:3;grid-row:1;justify-self:end;white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--wb-color-text-secondary,#667085)}',
    '.wbs-session-copy-detail-status{font-weight:650;color:var(--wb-color-text-secondary,#667085)}',
    '.wbs-session-copy-detail-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-session-copy-detail-note{min-width:0;color:var(--wb-color-text-secondary,#667085);overflow-wrap:anywhere;white-space:normal}',
    ':is(html.cb-dark,html[data-theme="dark"],body[data-vscode-theme-name*="dark" i]) :is(.wbs-session-copy-detail-note,.wbs-session-copy-details-summary,.wbs-session-copy-detail-size,.wbs-sess-size){color:var(--wb-color-text-secondary,#b9bdc7)}',
    '.wbs-session-copy-detail-row.is-copied .wbs-session-copy-detail-status{color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-session-copy-detail-row.is-conflict .wbs-session-copy-detail-status{color:#a55f09}.wbs-session-copy-detail-row.is-failed .wbs-session-copy-detail-status,.wbs-session-copy-detail-row.is-partial .wbs-session-copy-detail-status{color:#b05d18}',
    '.wbs-session-copy-detail-empty{padding:28px 14px;text-align:center;color:var(--wb-color-text-secondary,#667085);font-size:12px;line-height:1.5}',
    '.wbs-session-copy-notice.is-done .wbs-session-copy-icon{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 15%,transparent);color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-session-copy-notice.is-done .wbs-session-copy-fill{background:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-session-copy-notice.is-partial .wbs-session-copy-icon,.wbs-session-copy-notice.is-error .wbs-session-copy-icon{background:color-mix(in srgb,#c77a17 16%,transparent);color:#a96208}.wbs-session-copy-notice.is-partial .wbs-session-copy-fill{background:#c77a17}',
    '.wbs-session-copy-notice.is-conflict .wbs-session-copy-icon{background:color-mix(in srgb,#b46a17 17%,transparent);color:#a55f09}.wbs-session-copy-notice.is-conflict .wbs-session-copy-fill{background:#b46a17}.wbs-session-copy-notice.is-conflict .wbs-session-copy-status{color:#96570b}',
    '.wbs-session-copy-notice.is-error .wbs-session-copy-fill{background:#c44343}',
    'html.cb-dark .wbs-session-copy-notice,html[data-theme="dark"] .wbs-session-copy-notice,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-notice{border-color:var(--wb-border-default,rgba(255,255,255,.16));background:var(--wb-bg-popover,#25262a);color:var(--wb-color-text-primary,#f2f3f5);box-shadow:0 14px 38px rgba(0,0,0,.42)}html.cb-dark .wbs-session-copy-track,html[data-theme="dark"] .wbs-session-copy-track,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-track{background:var(--wb-bg-tertiary,#34363b)}html.cb-dark .wbs-session-copy-route,html[data-theme="dark"] .wbs-session-copy-route,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-route,html.cb-dark .wbs-session-copy-status,html[data-theme="dark"] .wbs-session-copy-status,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-status{color:var(--wb-color-text-secondary,#b9bdc7)}html.cb-dark .wbs-session-copy-notice.is-conflict .wbs-session-copy-status,html[data-theme="dark"] .wbs-session-copy-notice.is-conflict .wbs-session-copy-status,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-notice.is-conflict .wbs-session-copy-status{color:#e4b36a}',
    'html.cb-dark .wbs-session-copy-summary,html[data-theme="dark"] .wbs-session-copy-summary,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-summary,html.cb-dark .wbs-session-copy-detail-label,html[data-theme="dark"] .wbs-session-copy-detail-label,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-detail-label{color:var(--wb-color-text-primary,#f2f3f5)}html.cb-dark .wbs-session-copy-summary-group.is-copied .wbs-session-copy-summary-label,html[data-theme="dark"] .wbs-session-copy-summary-group.is-copied .wbs-session-copy-summary-label,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-summary-group.is-copied .wbs-session-copy-summary-label{background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 23%,transparent);color:var(--wb-button-primary-bg,#1f1f1f)}html.cb-dark .wbs-session-copy-summary-group.is-failed .wbs-session-copy-summary-label,html[data-theme="dark"] .wbs-session-copy-summary-group.is-failed .wbs-session-copy-summary-label,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-summary-group.is-failed .wbs-session-copy-summary-label{background:color-mix(in srgb,#c77a17 23%,transparent);color:#e4b36a}html.cb-dark .wbs-session-copy-summary-line.is-copied,html[data-theme="dark"] .wbs-session-copy-summary-line.is-copied,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-summary-line.is-copied{color:var(--wb-button-primary-bg,#1f1f1f)}html.cb-dark .wbs-session-copy-summary-line.is-failed,html[data-theme="dark"] .wbs-session-copy-summary-line.is-failed,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-summary-line.is-failed{color:#e4b36a}html.cb-dark .wbs-session-copy-details,html[data-theme="dark"] .wbs-session-copy-details,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-details{background:var(--wb-bg-popover,#25262a);color:var(--wb-color-text-primary,#f2f3f5)}html.cb-dark .wbs-session-copy-detail-list,html[data-theme="dark"] .wbs-session-copy-detail-list,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-detail-list{border-color:var(--wb-border-default,rgba(255,255,255,.16));background:var(--wb-bg-secondary,#202126)}html.cb-dark .wbs-session-copy-detail-row,html[data-theme="dark"] .wbs-session-copy-detail-row,body[data-vscode-theme-name*="dark" i] .wbs-session-copy-detail-row{border-color:var(--wb-border-default,rgba(255,255,255,.12))}',
    '@media(max-width:460px){.wbs-session-copy-notice{min-height:104px;padding:11px 12px 10px}.wbs-session-copy-route{margin-left:29px;margin-right:24px}.wbs-session-copy-status{font-size:12px}.wbs-session-copy-detail-row{grid-template-columns:52px minmax(0,1fr);gap:5px}.wbs-session-copy-detail-row.is-copied{grid-template-columns:52px minmax(0,1fr) auto}.wbs-session-copy-detail-note{grid-column:2;font-size:12px;line-height:1.5}}',
    '.wbs-usage-modal-mask{position:fixed!important;inset:0!important;z-index:2147483647!important;box-sizing:border-box;padding:24px;border-radius:0!important;background:rgba(15,18,24,.36)}',
    '.wbs-token-stats-modal{width:min(980px,calc(100vw - 48px));max-width:calc(100vw - 48px);height:min(84vh,800px);max-height:calc(100vh - 48px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--wb-border-default,rgba(20,24,32,.14));border-radius:16px;padding:0;box-shadow:0 24px 80px rgba(15,18,24,.22)}',
    '.wbs-usage-header{position:sticky;top:0;z-index:4;flex-shrink:0;padding:20px 22px 0;border-bottom:1px solid var(--wb-border-subtle,#eee);background:color-mix(in srgb,var(--wb-bg-popover,#fff) 94%,transparent)}.wbs-usage-scroll{min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;flex:1;padding:8px 22px 22px}.wbs-usage-dashboard{scrollbar-width:none}.wbs-usage-dashboard::-webkit-scrollbar{display:none}.wbs-token-stats-modal>.wbs-modal-actions{flex-shrink:0;padding:13px 22px;border-top:1px solid var(--wb-border-subtle,#eee);background:var(--wb-bg-popover,#fff)}.wbs-token-stats-modal .wbs-token-model-scroll{overflow:visible}.wbs-token-stats-modal .wbs-token-model-scroll:after{display:none}.wbs-credit-query-content{position:relative;min-height:430px}',
    '.wbs-token-stats-head{display:flex;align-items:center;justify-content:space-between;gap:10px}',
    '.wbs-usage-refresh{flex:0 0 auto}',
    '.wbs-usage-refresh:hover:not(:disabled){background:var(--wb-bg-tertiary,#e6e8ec);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-usage-refresh:focus-visible{outline:2px solid currentColor;outline-offset:2px}',
    '.wbs-token-source-note{margin:0 0 12px;font-size:12px;line-height:1.6;color:var(--wb-icon-secondary,#667085);overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-usage-tabs{display:flex;gap:18px;margin:13px 0 0;border-bottom:1px solid var(--wb-border-subtle,#eee)}.wbs-usage-tabs button{border:0;border-bottom:2px solid transparent;background:transparent;color:var(--wb-icon-secondary,#667085);padding:7px 2px 9px;font:inherit;font-size:12px;cursor:pointer;transition:color .15s,border-color .15s}.wbs-usage-tabs button.active{border-bottom-color:var(--wb-color-text-primary,#1f1f1f);color:var(--wb-color-text-primary,#1f1f1f);font-weight:700}.wbs-credit-stats-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0;color:var(--wb-icon-secondary,#667085);font-size:12px;line-height:1.5;overflow-wrap:anywhere;text-wrap:pretty}.wbs-credit-sync{height:26px;padding:0 9px;border:1px solid var(--wb-border-default,#e2e4e8);border-radius:7px;background:var(--wb-bg-tertiary,#f5f6f8);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:11px;cursor:pointer}.wbs-credit-sync:disabled{opacity:.6;cursor:wait}.wbs-credit-stats-body{min-height:240px}',
    '.wbs-usage-period{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:16px 0 12px;color:var(--wb-color-text-secondary,#667085);font-size:11px}.wbs-usage-segment{display:inline-flex;align-items:center;gap:2px;max-width:100%;padding:3px;border:1px solid var(--wb-border-subtle,#eee);border-radius:9px;background:var(--wb-bg-tertiary,#f5f6f8)}.wbs-usage-segment button{min-width:55px;height:27px;padding:0 9px;border:0;border-radius:6px;background:transparent;color:var(--wb-color-text-secondary,#667085);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}.wbs-usage-segment button.active{background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font-weight:600;box-shadow:0 1px 4px rgba(0,0,0,.1)}.wbs-usage-segment button:disabled{opacity:.55;cursor:wait}.wbs-usage-segment button:focus-visible,.wbs-trend-legend button:focus-visible{outline:2px solid var(--wbs-primary);outline-offset:2px}',
    // 分组统计（按账号/按模型）：总览沿用主题色，其余序列改用互不相同的色相，
    // 每个色相在浅色/深色主题各有一份定义（--wbs-series-*），避免同色明度梯变难以区分。
    '.wbs-trend-panel,.wbs-usage-pie-section,.wbs-usage-stack-section{--wbs-chart-base:var(--wbs-credit-theme-color,var(--wbs-primary));--wbs-trend-series-1:var(--wbs-chart-base);--wbs-trend-series-2:var(--wbs-series-2);--wbs-trend-series-3:var(--wbs-series-3);--wbs-trend-series-4:var(--wbs-series-4);--wbs-trend-series-5:var(--wbs-series-5);--wbs-trend-series-6:var(--wbs-series-6);--wbs-trend-series-7:var(--wbs-series-7);--wbs-trend-series-8:var(--wbs-series-8);--wbs-trend-series-9:var(--wbs-series-9);--wbs-trend-series-10:var(--wbs-series-10);--wbs-trend-series-11:var(--wbs-series-11);--wbs-trend-series-12:var(--wbs-series-12)}',
    '.wbs-trend-controls{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:9px}.wbs-trend-modes{flex-shrink:0}.wbs-trend-modes button{min-width:48px}.wbs-trend-legend{display:flex;align-items:center;gap:6px;flex:1;flex-wrap:wrap;min-width:140px;max-height:74px;overflow-y:auto;scrollbar-width:none}.wbs-trend-legend::-webkit-scrollbar{display:none}.wbs-trend-legend button{display:inline-flex;align-items:center;gap:6px;max-width:165px;height:27px;padding:0 8px;border:1px solid var(--wb-border-subtle,#eee);border-radius:6px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-secondary,#667085);font:inherit;font-size:11px;cursor:pointer;opacity:.55}.wbs-trend-legend button.active{opacity:1;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-trend-legend button i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--wbs-series-color);color:var(--wbs-series-color)}.wbs-trend-legend button span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-trend-no-series{font-size:11px;color:var(--wb-color-text-secondary,#667085)}',
    '.wbs-token-stats-actions{display:flex;justify-content:flex-end;gap:7px;margin:2px 0 12px}.wbs-token-stats-actions button{height:30px;padding:0 14px;border-radius:7px;font:inherit;font-size:11px;cursor:pointer}.wbs-token-stats-search{border:1px solid var(--wb-button-primary-bg,#1f1f1f);background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff)}.wbs-token-stats-reset{border:1px solid var(--wb-border-default,#e2e4e8);background:var(--wb-bg-tertiary,#f5f6f8);color:var(--wb-color-text-secondary,#667085)}.wbs-token-stats-actions button:disabled{opacity:.55;cursor:wait}',
    '.wbs-token-stats-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}',
    '.wbs-token-stats-grid>div{position:relative;display:flex;min-width:0;overflow:hidden;flex-direction:column;gap:6px;padding:14px 12px 13px;border:1px solid var(--wb-border-subtle,#eee);border-radius:9px;background:var(--wb-bg-popover,#fff)}',
    '.wbs-token-stats-grid span{font-size:10px;color:var(--wb-icon-secondary,#667085)}',
    '.wbs-token-stats-grid strong{font-size:14px;line-height:1.25;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums}.wbs-usage-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;align-items:start}',
    '.wbs-usage-pie{display:grid;grid-template-columns:116px minmax(0,1fr);gap:14px;align-items:start;min-width:0}.wbs-pie-plot{width:116px;height:116px;margin-top:4px}.wbs-pie-plot svg{display:block;width:100%;height:100%;overflow:visible}.wbs-pie-slice{fill:var(--wbs-pie-color);stroke:var(--wb-bg-popover);stroke-width:1.5;outline:none;transition:opacity .12s,filter .12s}.has-pie-preview .wbs-pie-slice:not(.is-preview){opacity:.35}.wbs-pie-slice.is-preview,.wbs-pie-slice:focus-visible{fill:var(--wbs-pie-color);filter:drop-shadow(0 2px 3px rgba(0,0,0,.12))}.wbs-pie-subtitle{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px;margin:-5px 0 12px;color:var(--wb-color-text-secondary);font-size:12px;line-height:1.5}.wbs-pie-subtitle strong{font-size:12px;font-weight:600;color:var(--wb-color-text-primary);font-variant-numeric:tabular-nums}.wbs-pie-tooltip{position:fixed;z-index:20;max-width:min(260px,calc(100vw - 24px));padding:9px 11px;border:1px solid var(--wb-border-subtle);border-radius:8px;background:var(--wb-bg-popover);color:var(--wb-color-text-primary);box-shadow:0 4px 16px rgba(0,0,0,.12);pointer-events:none;font-size:12px;line-height:1.6;overflow-wrap:anywhere}.wbs-pie-tooltip[hidden]{display:none}.wbs-pie-tooltip strong{font-weight:600}.wbs-pie-tooltip [data-pie-tip-detail]{color:var(--wb-color-text-secondary)}',
    '.wbs-pie-legend{min-width:0;overflow:visible}.wbs-pie-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto 40px;gap:6px;align-items:center;min-height:33px;border-bottom:0;font-size:11px;color:var(--wb-color-text-primary)}.wbs-pie-row>i{width:7px;height:7px;border-radius:50%}.wbs-pie-name{min-width:0;overflow-wrap:anywhere;line-height:1.4}.wbs-pie-name small{display:block;font-size:10px;color:var(--wb-color-text-secondary);font-weight:400}.wbs-pie-row>b{font-weight:600;font-variant-numeric:tabular-nums}.wbs-pie-percent{text-align:right;color:var(--wb-color-text-secondary);font-variant-numeric:tabular-nums}.wbs-pie-other>summary{cursor:pointer;list-style:none}.wbs-pie-other>summary::-webkit-details-marker{display:none}.wbs-pie-other>summary .wbs-pie-name:before{content:"▸ ";color:var(--wb-icon-secondary)}.wbs-pie-other[open]>summary .wbs-pie-name:before{content:"▾ "}.wbs-pie-other>summary:hover{background:var(--wb-bg-hover)}.wbs-pie-other>summary:focus-visible{outline:2px solid var(--wb-accent-blue);outline-offset:-2px}.wbs-pie-details{padding-left:10px}',
    '.wbs-pie-row.is-preview{background:var(--wb-bg-hover);border-radius:5px}.wbs-pie-row{padding:3px 4px;box-sizing:border-box}@media(max-width:900px) and (min-width:701px),(max-width:420px){.wbs-usage-pie{grid-template-columns:90px minmax(0,1fr);gap:8px}.wbs-pie-plot{width:90px;height:90px}.wbs-pie-row{grid-template-columns:6px minmax(0,1fr) auto;gap:4px}.wbs-pie-percent{grid-column:3;font-size:10px}.wbs-pie-row>b{align-self:end}.wbs-pie-name{grid-row:span 2}}',
    '.wbs-token-stats-section{margin-top:20px;border-top:1px solid var(--wb-border-subtle,#eee);padding-top:14px}.wbs-token-stats-section-title{font-size:12px;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f);margin-bottom:11px}',
    '.wbs-token-stats-chart{display:block;height:176px;overflow-x:auto;overflow-y:hidden;padding:5px 12px;border:1px solid var(--wb-border-subtle,#eee);border-radius:10px;background:var(--wb-bg-secondary,#fafafa);scrollbar-width:none}.wbs-token-stats-chart::-webkit-scrollbar{display:none}.wbs-usage-trend-canvas{display:block;height:166px}.wbs-usage-trend-canvas:focus-visible{outline:2px solid var(--wb-color-text-primary);outline-offset:-3px;border-radius:5px}.wbs-usage-trend-tooltip{width:max-content;min-width:104px;max-width:min(320px,calc(100vw - 20px));display:flex;flex-direction:column;gap:6px;padding:8px 11px;font-size:11px;line-height:1.35;pointer-events:none;white-space:nowrap}.wbs-usage-trend-tooltip[hidden]{display:none}.wbs-usage-trend-tooltip span{color:var(--wb-color-text-secondary,#5f6368)}.wbs-usage-trend-tooltip [data-trend-values]{display:flex;flex-direction:column;gap:3px}.wbs-usage-trend-tooltip [data-trend-values]>div{display:flex;justify-content:space-between;gap:18px}.wbs-usage-trend-tooltip [data-trend-values] span{max-width:180px;overflow:hidden;text-overflow:ellipsis}.wbs-usage-trend-tooltip strong{font-size:12px;font-variant-numeric:tabular-nums}',
    '.wbs-stack-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:9px}.wbs-stack-grains{flex:none}.wbs-stack-grains button{min-width:46px}.wbs-stack-legend{display:flex;align-items:center;gap:6px;flex:1;flex-wrap:wrap;min-width:120px;max-height:56px;overflow-y:auto;scrollbar-width:none}.wbs-stack-legend::-webkit-scrollbar{display:none}.wbs-stack-chip{display:inline-flex;align-items:center;gap:6px;max-width:158px;height:24px;padding:0 8px;border:1px solid var(--wb-border-subtle,#eee);border-radius:6px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-secondary,#667085);font-size:11px}.wbs-stack-chip i{flex:none;width:8px;height:8px;border-radius:2px;background:var(--wbs-series-color);color:var(--wbs-series-color)}.wbs-stack-chip span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-usage-stack-canvas{display:block;height:166px}.wbs-usage-stack-canvas[hidden]{display:none}.wbs-stack-empty{display:flex;align-items:center;justify-content:center;min-height:166px}.wbs-stack-empty[hidden]{display:none}',
    '.wbs-heatmap-layout{display:flex;align-items:flex-start;gap:20px;flex-wrap:wrap}.wbs-heatmap-weeks{display:flex;gap:3px;min-width:0;max-width:100%;overflow-x:auto;padding:2px 0;scrollbar-width:none}.wbs-heatmap-weeks::-webkit-scrollbar{display:none}.wbs-heatmap-week{display:flex;flex-direction:column;gap:3px}.wbs-heatmap-cell{flex:none;width:13px;height:13px;border-radius:3px;background:rgba(127,127,127,.18)}.wbs-heatmap-cell.is-blank{background:transparent}.wbs-heatmap-cell[data-heat-level="1"]{background:rgba(var(--wbs-primary-rgb,34,197,94),.18)}.wbs-heatmap-cell[data-heat-level="2"]{background:rgba(var(--wbs-primary-rgb,34,197,94),.38)}.wbs-heatmap-cell[data-heat-level="3"]{background:rgba(var(--wbs-primary-rgb,34,197,94),.62)}.wbs-heatmap-cell[data-heat-level="4"]{background:rgba(var(--wbs-primary-rgb,34,197,94),1)}.wbs-heatmap-cell[data-heat-level]:hover{outline:1.5px solid var(--wb-color-text-primary,#1f1f1f);outline-offset:1px}.wbs-heatmap-summary{display:flex;flex-direction:column;gap:8px;min-width:156px;font-size:11px;color:var(--wb-color-text-secondary,#667085)}.wbs-heatmap-summary>div{display:flex;justify-content:space-between;gap:16px}.wbs-heatmap-summary strong{font-weight:600;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums;text-align:right}',
    '.wbs-heat-title{flex:1 1 auto;margin:0}',
    '.wbs-heat-ranges button,.wbs-heat-grains button{min-width:52px}',
    '.wbs-heatmap-weekcells{display:flex;flex-wrap:wrap;gap:3px;min-width:0;max-width:100%}',
    '.wbs-heatmap-weekcell{flex:none}',
    '.wbs-token-model-scroll{position:relative;overflow:visible}.wbs-token-model-scroll:after{display:none}.wbs-token-stats-table{display:flex;flex-direction:column}.wbs-token-stats-table>div{display:grid;grid-template-columns:minmax(0,1fr) 88px 58px;gap:8px;align-items:center;min-height:30px;border-bottom:1px solid var(--wb-border-subtle,#eee);font-size:11px;color:var(--wb-color-text-secondary,#667085)}.wbs-token-stats-table>div:last-child{border-bottom:0}.wbs-token-stats-table span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.wbs-token-stats-table b{color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums;text-align:right}.wbs-token-stats-table em{font-style:normal;color:var(--wb-icon-tertiary,#8a8f98);text-align:right}',
    '.wbs-token-stats-loading{min-height:410px;display:flex;align-items:center;justify-content:center;color:var(--wb-icon-secondary,#667085);font-size:12px}.wbs-token-stats-content{position:relative;min-height:410px}.wbs-token-stats-body{min-height:410px}.wbs-token-stats-overlay{position:absolute;inset:0;z-index:2;display:flex;align-items:center;justify-content:center;border-radius:9px;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 38%,transparent);color:var(--wb-icon-secondary,#667085)}.wbs-token-stats-overlay[hidden],.wbs-token-stats-overlay span[hidden]{display:none!important}.wbs-token-stats-spinner{display:flex;flex-direction:column;align-items:center;gap:10px;color:var(--wb-icon-secondary,#667085);font-size:11px}.wbs-token-stats-spinner svg{width:24px;height:24px;animation:wbs-token-spin .8s linear infinite;color:var(--wb-icon-secondary,#667085)}.wbs-token-stats-spinner circle{fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-dasharray:36 22}@keyframes wbs-token-spin{to{transform:rotate(360deg)}}.wbs-token-stats-empty{font-size:12px;line-height:1.6;color:var(--wb-color-text-secondary,#666)}.wbs-token-empty-trend{margin:auto;text-align:center}.wbs-token-empty-model{display:flex!important;align-items:center;justify-content:center;min-height:150px;text-align:center}.wbs-token-model-scroll.no-overflow:has(.wbs-token-empty-model){max-height:none}',
    'html.cb-dark #wbs-token-stats-modal,html[data-theme="dark"] #wbs-token-stats-modal,body[data-vscode-theme-name*="dark" i] #wbs-token-stats-modal{color-scheme:dark;background:rgba(0,0,0,.56)}#wbs-token-stats-modal .wbs-token-stats-modal{box-sizing:border-box}.wbs-token-stats-modal{position:relative}.wbs-credit-stats-toolbar{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;font-size:11px;color:var(--wb-icon-secondary,#667085)}.wbs-token-stats-grid.wbs-credit-stats-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.wbs-credit-chart{height:176px}.wbs-credit-sync{height:auto;min-height:28px;white-space:normal}.wbs-credit-sync-overlay{position:absolute;inset:0;z-index:5;display:flex;align-items:center;justify-content:center;padding:16px;background:color-mix(in srgb,var(--wb-bg-popover,#fff) 84%,transparent);border-radius:inherit;pointer-events:auto}.wbs-credit-sync-overlay[hidden],[data-credit-result][hidden],[data-usage-pane][hidden]{display:none!important}.wbs-credit-sync-progress{display:flex;flex-direction:column;align-items:stretch;gap:12px;width:min(100%,340px);font-size:12px;line-height:1.6;overflow-wrap:anywhere;color:var(--wb-color-text-primary,#1f1f1f)}.wbs-credit-sync-progress>span{color:var(--wb-icon-secondary,#667085)}.wbs-credit-sync-progress progress{width:100%;height:8px;accent-color:var(--wb-button-primary-bg,#1f1f1f)}.wbs-credit-sync-progress button{align-self:center}.wbs-usage-tabs button:focus-visible,.wbs-credit-sync:focus-visible{outline:2px solid var(--wb-color-text-primary,#1f1f1f);outline-offset:2px}',
    '@media(max-width:700px){.wbs-usage-modal-mask{padding:12px}.wbs-usage-columns{grid-template-columns:1fr}.wbs-token-stats-modal{width:calc(100vw - 24px);max-width:calc(100vw - 24px);height:calc(100vh - 24px);max-height:calc(100vh - 24px)}.wbs-token-stats-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}',
    '@media(max-width:620px){.wbs-usage-header{padding:14px 14px 0}.wbs-usage-scroll{padding:4px 14px 14px}.wbs-token-stats-modal>.wbs-modal-actions{padding:10px 14px}.wbs-trend-controls{flex-direction:column}.wbs-trend-legend{width:100%;flex:none}.wbs-usage-segment button{min-width:0}}',
    '.wbs-modal.wbs-auto-discovery-modal{display:flex;flex-direction:column;width:min(980px,calc(100vw - 48px));max-width:calc(100vw - 48px);height:min(84vh,800px);max-height:calc(100vh - 48px);gap:0;padding:0;border:1px solid var(--wb-border-default,rgba(20,24,32,.14));border-radius:16px;box-shadow:0 24px 80px rgba(15,18,24,.22)}.wbs-auto-discovery-header{padding-bottom:14px}.wbs-auto-discovery-header .wbs-auto-modal-head{align-items:center;flex-wrap:wrap}.wbs-auto-discovery-head-actions{display:flex;align-items:center;gap:10px}.wbs-auto-discovery-header .wbs-auto-textbtn{white-space:normal;text-align:right}.wbs-auto-discovery-list{flex:1;gap:8px;padding-top:14px;scrollbar-width:thin;overscroll-behavior:contain}.wbs-auto-discovery-item{padding:13px 14px}.wbs-auto-discovery-footer{display:flex;align-items:center;margin:0}.wbs-auto-discovery-total{margin-right:auto;font-size:11px;color:var(--wb-color-text-secondary,#666)}.wbs-auto-discovery-header button:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:2px}',
    '.wbs-auto-discovery-head-actions [data-auto-discovery-guide]{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:6px 11px;border:1px solid var(--wb-button-primary-bg,#1f1f1f);border-radius:7px;background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);font:inherit;font-size:11px;font-weight:600;text-decoration:none;white-space:nowrap;cursor:pointer;box-shadow:0 1px 2px rgba(0,0,0,.12)}.wbs-auto-discovery-head-actions [data-auto-discovery-guide]:hover{background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f));color:var(--wb-button-primary-fg,#fff)}.wbs-auto-discovery-head-actions [data-auto-discovery-guide]:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:2px}',
    '.wbs-modal.wbs-auto-guide-modal{box-sizing:border-box;width:min(520px,calc(100vw - 32px));max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);overflow:auto;padding:18px 20px}.wbs-auto-guide-body{font-size:12px;line-height:1.65;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}.wbs-auto-guide-body p{margin:0 0 10px}.wbs-auto-guide-body .wbs-auto-textbtn{padding:0;color:var(--wb-color-text-primary,#1f1f1f);text-decoration:underline;overflow-wrap:anywhere;text-align:left}.wbs-auto-guide-modal .wbs-modal-actions{margin-top:12px}.wbs-auto-guide-body .wbs-auto-textbtn:focus-visible{outline:2px solid var(--wb-button-primary-bg,#1f1f1f);outline-offset:2px}',
    '.wbs-auto-guide-body ol{margin:8px 0 0;padding-left:20px}.wbs-auto-guide-body li{margin:0 0 8px;padding-left:2px}.wbs-auto-guide-body code{padding:2px 4px;border-radius:4px;background:var(--wb-bg-tertiary,#f2f3f5);color:var(--wb-color-text-primary,#1f1f1f);font:10px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}',
    'html.cb-dark #wbs-auto-discovery-mask,html[data-theme="dark"] #wbs-auto-discovery-mask,body[data-vscode-theme-name*="dark" i] #wbs-auto-discovery-mask,html.cb-dark #wbs-auto-discovery-guide,html[data-theme="dark"] #wbs-auto-discovery-guide,body[data-vscode-theme-name*="dark" i] #wbs-auto-discovery-guide{color-scheme:dark;background:rgba(0,0,0,.56)}html.cb-dark .wbs-auto-discovery-version,html[data-theme="dark"] .wbs-auto-discovery-version,body[data-vscode-theme-name*="dark" i] .wbs-auto-discovery-version{border-color:var(--wb-border-subtle,rgba(255,255,255,.18));background:var(--wb-bg-tertiary,#303137);color:var(--wb-color-text-secondary,#d0d0d5)}',
    '@media(max-width:700px){.wbs-modal.wbs-auto-discovery-modal{width:calc(100vw - 24px);max-width:calc(100vw - 24px);height:calc(100vh - 24px);max-height:calc(100vh - 24px)}}@media(max-width:620px){.wbs-auto-discovery-header{padding-bottom:12px}.wbs-auto-discovery-total{flex-basis:100%}}',
    /* 登录新账号二选一弹窗（方法一 假退出 / 方法二 无感登录） */
    /* 选择登录方式：遮罩限定在 WorkDaddy 面板内部，沿用会话弹窗的层级与按钮风格 */
    '.wbs-pane{position:relative}',
    '@keyframes wbs-modal-in{from{opacity:0}to{opacity:1}}',
    '.wbs-panel-modal-mask{position:absolute;inset:0;z-index:20;display:flex;align-items:center;justify-content:center;padding:14px;background:transparent;pointer-events:auto;animation:wbs-modal-in .16s ease}',
    '.wbs-login-modal{width:min(360px,calc(100% - 28px));box-sizing:border-box;padding:16px;border:1px solid var(--wb-border-default,rgba(0,0,0,.12));border-radius:14px;background:var(--wb-bg-popover,#fff);box-shadow:0 10px 40px rgba(0,0,0,.25)}.wbs-import-choice-modal{width:min(460px,calc(100% - 28px))}.wbs-import-json-hint{margin:-3px 0 12px;padding:9px 10px;border:1px solid var(--wb-border-subtle,rgba(20,24,32,.14));border-radius:9px;background:color-mix(in srgb,var(--wb-bg-secondary,#fff) 55%,transparent);color:var(--wb-icon-secondary,#667085);font-size:12px;line-height:1.55;overflow-wrap:anywhere;text-wrap:pretty}.wbs-import-json-hint[hidden]{display:none!important;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-login-modal-title{font-size:13px;font-weight:700;line-height:1.35;color:var(--wb-color-text-primary,#1f1f1f);margin:0 0 14px}',
    '.wbs-password-modal{width:min(360px,calc(100% - 28px));box-sizing:border-box;padding:16px;border:1px solid var(--wb-border-default,rgba(0,0,0,.12));border-radius:14px;background:var(--wb-bg-popover,#fff);box-shadow:0 10px 40px rgba(0,0,0,.25)}',
    '.wbs-password-field{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--wb-icon-secondary,#666)}',
    '.wbs-password-field input{box-sizing:border-box;width:100%;min-height:34px;padding:7px 9px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:8px;background:var(--wb-bg-secondary,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;outline:none}',
    '.wbs-password-field input:focus{border-color:var(--wb-button-primary-bg,#1f1f1f);box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 16%,transparent)}',
    '.wbs-password-hint{margin-top:7px;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-password-error{min-height:17px;margin-top:4px;color:#d14343;font-size:11px;line-height:1.5}',
    '.wbs-password-success{color:#238636;white-space:pre-line;word-break:break-word}',
    'html.cb-dark .wbs-password-success,html[data-theme="dark"] .wbs-password-success{color:#72d18c}',
    // 安全传输弹窗：标题 + 一句说明、分段（选择/格式/选项）、密码、动作，四段共用同一套间距。
    '.wbs-transfer-modal{display:flex;box-sizing:border-box;width:min(448px,calc(100% - 24px));max-height:calc(100% - 24px);flex-direction:column;gap:0;overflow-y:auto;padding:17px 17px 14px;overscroll-behavior:contain}',
    '.wbs-transfer-head{display:flex;flex-direction:column;gap:3px;margin:0 0 14px}',
    '.wbs-transfer-heading{font-size:13px;font-weight:700;line-height:1.35;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-transfer-hint{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere;text-wrap:pretty}',
    '.wbs-transfer-section{display:flex;flex-direction:column;gap:6px;margin:0 0 14px}',
    '.wbs-transfer-label{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;font-weight:600;line-height:1.4;color:var(--wb-icon-secondary,#667085)}',
    '.wbs-transfer-toggle{border:0;padding:0;background:transparent;color:var(--wb-button-primary-bg,#1f1f1f);font:inherit;font-size:11px;font-weight:600;cursor:pointer}',
    '.wbs-transfer-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}',
    '.wbs-transfer-grid.stack{grid-template-columns:1fr;gap:8px}',
    '.wbs-transfer-choice{position:relative;display:flex;min-width:0;align-items:flex-start;gap:9px;padding:10px 11px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:11px;background:var(--wb-bg-secondary,#fff);cursor:pointer;transition:border-color .15s,background .15s,box-shadow .15s}',
    '.wbs-transfer-choice:hover{border-color:var(--wb-border-strong,#bbb)}',
    '.wbs-transfer-choice.selected{border-color:var(--wb-button-primary-bg,#1f1f1f);background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 6%,var(--wb-bg-popover,#fff));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 12%,transparent)}',
    '.wbs-transfer-choice input{flex:0 0 14px;width:14px;height:14px;margin:1px 0 0;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
    '.wbs-transfer-choice-body{display:flex;min-width:0;flex:1;flex-direction:column;gap:4px}',
    '.wbs-transfer-choice-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px}',
    '.wbs-transfer-choice-title{font-size:12px;font-weight:650;line-height:1.35;color:var(--wb-color-text-primary,#1f1f1f);overflow-wrap:anywhere}',
    '.wbs-transfer-choice-sub{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    '.wbs-transfer-choice-badge{display:inline-flex;align-items:center;padding:1px 7px;border:1px solid transparent;border-radius:999px;font-size:10px;font-weight:650;line-height:1.55;white-space:nowrap}',
    '.wbs-transfer-choice-badge.warn{color:var(--wb-status-warning,#b45309);border-color:color-mix(in srgb,var(--wb-status-warning,#f59e0b) 36%,transparent);background:color-mix(in srgb,var(--wb-status-warning,#f59e0b) 14%,transparent)}',
    '.wbs-transfer-choice-badge.safe{color:var(--wb-status-success,#15803d);border-color:color-mix(in srgb,var(--wb-status-success,#22c55e) 36%,transparent);background:color-mix(in srgb,var(--wb-status-success,#22c55e) 14%,transparent)}',
    '.wbs-transfer-choice-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}',
    '.wbs-transfer-tag{display:inline-flex;align-items:center;padding:1px 6px;border:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 10%,transparent);border-radius:6px;background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-secondary,#666);font-size:11px;line-height:1.5;white-space:nowrap}',
    '.wbs-transfer-row{display:flex;align-items:center;gap:10px;min-height:34px;padding:2px 0}',
    '.wbs-transfer-row-copy{display:flex;min-width:0;flex:1;flex-direction:column;gap:1px}',
    '.wbs-transfer-row-title{font-size:12px;font-weight:600;line-height:1.4;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-transfer-row-sub{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    // 开关轨道用文字色的半透明：浅色下是灰轨，深色下是浅灰轨，两种主题都看得见。
    '.wbs-transfer-switch{appearance:none;-webkit-appearance:none;position:relative;flex:0 0 34px;width:34px;height:20px;margin:0;border:0;border-radius:999px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 22%,transparent);cursor:pointer;transition:background .16s}',
    '.wbs-transfer-switch:after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.24);transition:transform .16s,background .16s}',
    '.wbs-transfer-switch:checked{background:var(--wb-button-primary-bg,#1f1f1f)}',
    '.wbs-transfer-switch:checked:after{transform:translateX(14px);background:var(--wb-button-primary-fg,#fff)}',
    '.wbs-transfer-switch:disabled{cursor:not-allowed}',
    // 锁定的开状态仍要看得出来是开的：只让滑块淡一点，不能整体变灰。
    '.wbs-transfer-switch:disabled:not(:checked){opacity:.45}',
    '.wbs-transfer-switch:disabled:checked:after{opacity:.7}',
    '.wbs-transfer-password{display:flex;flex-direction:column;gap:5px;margin:0 0 14px}',
    '.wbs-transfer-password[hidden]{display:none!important}',
    '.wbs-transfer-password input{box-sizing:border-box;width:100%;min-height:34px;padding:7px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:9px;background:var(--wb-bg-secondary,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px;outline:none}',
    '.wbs-transfer-password input:focus{border-color:var(--wb-button-primary-bg,#1f1f1f);box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 14%,transparent)}',
    '.wbs-transfer-password-note{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666)}',
    '.wbs-transfer-list{display:flex;min-height:0;max-height:150px;flex-direction:column;gap:4px;overflow-y:auto;padding-right:2px;scrollbar-width:thin}',
    '.wbs-transfer-option{display:flex;align-items:center;gap:8px;box-sizing:border-box;width:100%;padding:6px 8px;border:1px solid transparent;border-radius:8px;background:transparent;cursor:pointer;transition:background .15s}',
    '.wbs-transfer-option:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-transfer-option.selected{background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 8%,transparent);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 50%,transparent)}',
    '.wbs-transfer-option input{width:14px;height:14px;flex:0 0 14px;margin:0;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
    '.wbs-transfer-copy{display:flex;min-width:0;flex:1;flex-direction:column;gap:2px}',
    '.wbs-transfer-copy-inline{align-items:center;flex-direction:row;gap:8px;overflow:hidden}',
    '.wbs-transfer-note{flex:1 1 auto;min-width:0;overflow:hidden;color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-weight:600;line-height:1.5;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-transfer-phone{flex:0 0 auto;display:inline-flex;align-items:center;padding:1px 8px;border:1px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 12%,transparent);border-radius:999px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 5%,transparent);color:var(--wb-color-text-secondary,#666);font-size:11px;line-height:1.6;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.wbs-transfer-title{overflow:hidden;color:var(--wb-color-text-primary,#1f1f1f);font-size:12px;font-weight:650;line-height:1.35;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-transfer-sub{overflow:hidden;color:var(--wb-color-text-secondary,#666);font-size:12px;line-height:1.5;text-overflow:ellipsis;white-space:nowrap}',
    '.wbs-transfer-modal .wbs-modal-actions{margin-top:2px}',
    // 没有错误时不占那一行：否则密码收起后按钮上方会多出一条空白。
    '.wbs-transfer-modal .wbs-password-error:empty{min-height:0;margin:0}',
    '.wbs-transfer-modal .wbs-password-error:not(:empty){margin:0 0 8px}',
    '.wbs-transfer-modal .wbs-modal-btn{min-width:64px;justify-content:center;line-height:1.35}',
    '.wbs-transfer-switch:focus-visible,.wbs-transfer-toggle:focus-visible,.wbs-modal-btn:focus-visible,.wbs-sess-bbtn:focus-visible,.wbs-sess-auto-all:focus-visible,.wbs-acct-io:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:2px}',
    // 选项行与勾选行只在键盘 Tab 时显示中性焦点，鼠标点击不出现蓝色外框，与会话页多选一致。
    '.wbs-transfer-choice:has(input:focus-visible),.wbs-transfer-option:has(input:focus-visible){outline:2px solid color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 45%,transparent);outline-offset:-1px}',
    // 导出账号弹窗（方案 A）：原生极简，复用产品主色与细发丝边框，选中态与会话页 .wbs-sess-row 一致。
    '.wbs-acctx-modal{display:flex;box-sizing:border-box;width:min(436px,calc(100% - 24px));max-height:calc(100% - 24px);flex-direction:column;gap:0;overflow-y:auto;padding:16px 18px 14px;overscroll-behavior:contain;font-size:12px;line-height:1.5}',
    '.wbs-acctx-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 12px}',
    '.wbs-acctx-title{font-size:14px;font-weight:700;letter-spacing:-.2px;line-height:1.3;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-close{display:inline-flex;align-items:center;justify-content:center;flex:0 0 26px;width:26px;height:26px;margin-right:-5px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--wb-icon-secondary,#666);cursor:pointer;transition:background .15s,color .15s}',
    '.wbs-acctx-close:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-close svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round}',
    '.wbs-acctx-seg{display:flex;align-items:center;height:32px;padding:3px;gap:3px;border-radius:9px;background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 6%,transparent)}',
    '.wbs-acctx-segbtn{flex:1;height:26px;border:0;border-radius:7px;background:transparent;color:var(--wb-color-text-secondary,#666);font-family:inherit;font-size:12px;font-weight:600;line-height:1;cursor:pointer;transition:background .15s,color .15s}',
    '.wbs-acctx-segbtn:hover{color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-segbtn.on{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);box-shadow:0 1px 4px rgba(0,0,0,.18)}',
    '.wbs-acctx-copy{margin-top:8px;min-height:38px;display:flex;flex-direction:column;gap:2px}',
    '.wbs-acctx-l1{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    '.wbs-acctx-l2{font-size:12px;line-height:1.5;color:var(--wb-color-text-tertiary,#999);overflow-wrap:anywhere}',
    '.wbs-acctx-warn{color:color-mix(in srgb,#d89b3c 88%,var(--wb-color-text-primary,#1f1f1f));font-weight:500}',
    '.wbs-acctx-section{margin-top:16px}',
    '.wbs-acctx-labelrow{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px}',
    '.wbs-acctx-label{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-meta{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--wb-color-text-tertiary,#999);font-variant-numeric:tabular-nums}',
    '.wbs-acctx-all{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;color:var(--wb-color-text-secondary,#666);user-select:none}',
    '.wbs-acctx-allcheck{width:14px;height:14px;flex:0 0 14px;margin:0;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
    '.wbs-acctx-list{display:flex;flex-direction:column;gap:6px;max-height:194px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:transparent transparent}',
    '.wbs-acctx-row{position:relative;display:flex;align-items:center;gap:8px;min-height:34px;box-sizing:border-box;padding:6px 9px 6px 10px;border:1px solid transparent;border-radius:8px;cursor:default;transition:background .15s;user-select:none}',
    '.wbs-acctx-row:hover{background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-acctx-row:has(input:checked){background:color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 8%,transparent);box-shadow:inset 2px 0 0 color-mix(in srgb,var(--wb-color-text-primary,#1f1f1f) 50%,transparent)}',
    '.wbs-acctx-check{width:14px;height:14px;flex:0 0 14px;margin:0 0 0 auto;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
    '.wbs-acctx-phone{font-size:12px;font-weight:600;letter-spacing:.3px;font-variant-numeric:tabular-nums;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-note{max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--wb-color-text-secondary,#666)}',
    '.wbs-acctx-setting{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid var(--wb-border-subtle,#f0f0f0)}',
    '.wbs-acctx-setting[hidden]{display:none!important}',
    '.wbs-acctx-settingcopy{display:flex;flex-direction:column;gap:2px}',
    '.wbs-acctx-settingtitle{font-size:12px;font-weight:600;color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-settinginfo{font-size:12px;line-height:1.5;color:var(--wb-color-text-tertiary,#999)}',
    '.wbs-acctx-pwwrap{position:relative;display:flex;align-items:center}',
    '.wbs-acctx-pwinput{box-sizing:border-box;width:100%;height:34px;padding:5px 34px 5px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:8px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-primary,#1f1f1f);font:inherit;font-size:12px;outline:none;transition:border-color .15s,box-shadow .15s}',
    '.wbs-acctx-pwinput::placeholder{color:var(--wb-color-text-tertiary,#999)}',
    '.wbs-acctx-pwinput:focus{border-color:var(--wb-button-primary-bg,#1f1f1f);box-shadow:0 0 0 2px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 20%,transparent)}',
    '.wbs-acctx-pwinput[data-err="1"]{border-color:#e05a5a}',
    '.wbs-acctx-eye{position:absolute;right:5px;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--wb-icon-tertiary,#999);display:flex;align-items:center;justify-content:center;cursor:pointer}',
    '.wbs-acctx-eye:hover{color:var(--wb-color-text-primary,#1f1f1f);background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-acctx-eye svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}',
    '.wbs-acctx-pwerr{margin-top:5px;font-size:12px;line-height:1.5;color:#d94848}',
    '.wbs-acctx-pwerr[hidden]{display:none!important}',
    '.wbs-acctx-actions{margin-top:16px;padding-top:11px;border-top:1px solid var(--wb-border-subtle,#f0f0f0);display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.wbs-acctx-footmeta{font-size:12px;color:var(--wb-color-text-tertiary,#999)}',
    '.wbs-acctx-btns{display:flex;gap:8px;margin-left:auto}',
    '.wbs-acctx-btn{min-width:60px;padding:7px 13px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:8px;background:var(--wb-bg-popover,#fff);color:var(--wb-color-text-secondary,#666);font-family:inherit;font-size:12px;line-height:1.35;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background .15s,color .15s,opacity .15s}',
    '.wbs-acctx-btn:hover{background:var(--wb-bg-hover,#f5f5f5);color:var(--wb-color-text-primary,#1f1f1f)}',
    '.wbs-acctx-btn.primary{background:var(--wb-button-primary-bg,#1f1f1f);color:var(--wb-button-primary-fg,#fff);border-color:var(--wb-button-primary-bg,#1f1f1f);font-weight:600;min-width:92px;font-variant-numeric:tabular-nums}',
    '.wbs-acctx-btn.primary:hover:not(:disabled){background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#1f1f1f))}',
    '.wbs-acctx-btn:disabled{opacity:.4;cursor:default}',
    '.wbs-acctx-segbtn:focus-visible,.wbs-acctx-close:focus-visible,.wbs-acctx-eye:focus-visible,.wbs-acctx-btn:focus-visible,.wbs-acctx-allcheck:focus-visible,.wbs-acctx-check:focus-visible{outline:2px solid var(--wb-accent-blue,#4f86ff);outline-offset:2px}',
    '.wbs-acctx-pwinput:focus-visible{outline:none}',
    '.wbs-login-body{display:flex;flex-direction:column;gap:9px;margin-bottom:16px}',
    '.wbs-login-option{display:flex;align-items:flex-start;gap:10px;width:100%;box-sizing:border-box;padding:12px 13px;border:1px solid transparent;border-radius:11px;background:var(--wb-bg-popover,#fff);cursor:pointer;text-align:left;transition:border-color .16s,background .16s,box-shadow .16s;font-family:inherit}',
    '.wbs-login-option:hover{border-color:var(--wb-border-strong,#b9b9bd);background:var(--wb-bg-hover,#f5f5f5)}',
    '.wbs-login-option.selected{border-color:var(--wb-button-primary-bg,#1f1f1f);background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 7%,var(--wb-bg-popover,#fff));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 15%,transparent)}',
    '.wbs-login-option input{width:16px;height:16px;flex:0 0 16px;margin:2px 0 0;accent-color:var(--wb-button-primary-bg,#1f1f1f);cursor:pointer}',
    '.wbs-login-option-copy{display:flex;flex:1;min-width:0;flex-direction:column;gap:4px}',
    '.wbs-login-option-title{font-size:12px;font-weight:700;color:var(--wb-color-text-primary,#1f1f1f);line-height:1.4}',
    '.wbs-login-option-desc{font-size:12px;color:var(--wb-icon-secondary,#666);line-height:1.55;font-weight:400}',
    '.wbs-login-standalone-desc{display:flex;flex-direction:column;gap:8px;padding:12px 13px;border-radius:11px;background:var(--wb-bg-popover,#fff);border:1px solid var(--wb-border-subtle,#eee)}',
    '.wbs-login-standalone-desc p{margin:0;font-size:12px;line-height:1.6;color:var(--wb-icon-secondary,#666)}',
    '.wbs-login-standalone-desc p:first-child{color:var(--wb-color-text-primary,#1f1f1f);font-weight:600}',
    '.wbs-login-status{font-size:12px;color:var(--wb-icon-secondary,#666);line-height:1.7;word-break:break-all;padding:2px 0 10px}',
    '.wbs-login-link{color:var(--wb-accent-blue,#4f86ff);text-decoration:none;font-weight:600}',
    '.wbs-login-link:hover{text-decoration:underline}',
    '.wbs-empty{text-align:center;color:var(--wb-color-text-secondary,#666);padding:28px 10px;font-size:12px;line-height:1.6;overflow-wrap:anywhere;text-wrap:pretty}',
    // 主操作的交互色使用 WorkBuddy 正式 token；禁用态放在悬浮态之后，避免鼠标覆盖禁用颜色。
    ':is(.wbs-modal-btn.wbs-modal-ok,.wbs-account-note-footer .primary,.wbs-sess-bbtn.active,.wbs-sess-done,.wbs-acc-switch.armed,.wbs-token-stats-search,.wbs-growth-task-action,.wbs-auto-normal-actions .wbs-auto-pick-btn,.wbs-update-btn,.wbs-auto-discovery-head-actions [data-auto-discovery-guide]):hover:not(:disabled){background:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#2a2a2e));border-color:var(--wb-button-primary-bg-hover,var(--wb-button-primary-bg,#2a2a2e));color:var(--wb-button-primary-fg,#fff);opacity:1}',
    ':is(.wbs-modal-btn.wbs-modal-ok,.wbs-account-note-footer .primary,.wbs-sess-bbtn.active,.wbs-sess-done,.wbs-acc-switch.armed,.wbs-token-stats-search,.wbs-growth-task-action,.wbs-auto-normal-actions .wbs-auto-pick-btn,.wbs-update-btn,.wbs-auto-discovery-head-actions [data-auto-discovery-guide]):disabled{background:var(--wb-button-primary-bg-disabled,color-mix(in srgb,var(--wb-button-primary-bg,#141416) 25%,transparent));border-color:var(--wb-button-primary-bg-disabled,color-mix(in srgb,var(--wb-button-primary-bg,#141416) 25%,transparent));color:var(--wb-button-primary-fg-disabled,var(--wb-button-primary-fg,#fff));opacity:1}',
    /* body 高度跟随面板：拉高面板时各页一起长，滚动交给页内列表 */
    '.wbs-body{max-height:none}',
    // 账号页填满面板剩余空间：少量账号时登录按钮靠底部，长列表仍在列表内滚动。
    '.wbs-body:has(>[data-pane="account"].active){max-height:none;overflow:hidden}',
    // 重复副本管理弹窗：统计条 + 分组列表 + 只读告警
    '.wbs-modal.wbs-sess-dup-dialog{width:520px;max-width:calc(100vw - 32px);max-height:calc(100% - 24px);box-sizing:border-box;display:flex;flex-direction:column}',
    '.wbs-sess-dup-dialog .wbs-modal-title,.wbs-sess-dup-dialog .wbs-modal-actions{flex-shrink:0}',
    '.wbs-sess-dup-dialog .wbs-modal-body{min-height:0;max-height:none;flex:1 1 auto;overflow-y:auto;gap:8px}',
    '.wbs-sess-dup-stats{display:flex;flex-wrap:wrap;gap:6px}',
    '.wbs-sess-dup-stat{padding:4px 8px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:8px;font-size:12px;line-height:1.4;color:var(--wb-icon-secondary,#666)}',
    '.wbs-sess-dup-stat strong{font-weight:700;color:var(--wb-color-text-primary,#1f1f1f);font-variant-numeric:tabular-nums}',
    '.wbs-sess-dup-hint{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    '.wbs-sess-dup-group{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border:1px solid var(--wb-border-default,#e5e5e5);border-radius:10px}',
    '.wbs-sess-dup-group-head{font-size:12px;line-height:1.5;color:var(--wb-icon-tertiary,#999);overflow-wrap:anywhere}',
    '.wbs-sess-dup-member{display:flex;align-items:flex-start;gap:8px;padding:2px 0}',
    '.wbs-sess-dup-member>input{flex:0 0 auto;margin:3px 0 0;accent-color:var(--wb-accent-blue,#4f86ff);cursor:pointer}',
    '.wbs-sess-dup-member-main{display:flex;flex:1 1 auto;min-width:0;flex-direction:column;gap:2px;cursor:pointer}',
    '.wbs-sess-dup-title{font-size:12px;font-weight:600;line-height:1.4;color:var(--wb-color-text-primary,#1f1f1f);overflow-wrap:anywhere}',
    '.wbs-sess-dup-sub{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    '.wbs-sess-dup-member.is-missing .wbs-sess-dup-title{color:#d84a4a}',
    '.wbs-sess-dup-merge{flex:0 0 auto;padding:5px 8px;font-size:12px;white-space:nowrap}',
    '.wbs-sess-dup-merge:disabled{opacity:.4;cursor:not-allowed}',
    '.wbs-sess-dup-section{display:flex;flex-direction:column;gap:4px;padding-top:2px}',
    '.wbs-sess-dup-section-title{font-size:12px;font-weight:700;line-height:1.5;color:#d48a19}',
    '.wbs-sess-dup-warn{font-size:12px;line-height:1.5;color:var(--wb-color-text-secondary,#666);overflow-wrap:anywhere}',
    // ===== 滚动条：四个产品统一成 6px 圆角、悬停才显色 =====
    // WorkDaddy 宿主自身是 6px；CodeDaddy 面板里的原生滚动条却是系统默认的粗灰条，
    // 同一块界面两个产品观感不一致。这里只改外观，不改滚动行为。
    ':is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]) ::-webkit-scrollbar{width:6px;height:6px}',
    ':is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]) ::-webkit-scrollbar-track,:is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]) ::-webkit-scrollbar-corner{background:transparent}',
    ':is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]) ::-webkit-scrollbar-thumb{background-color:transparent;border-radius:3px}',
    // 悬停时的颜色必须和宿主一致：WorkDaddy 侧边栏用 --wb-scrollbar-thumb（深色主题是
    // 半透明白 20%，悬停 30%）。写死 rgba(128,128,128,.45) 会变成一条发灰的细线，
    // 看起来像系统默认滚动条。CodeDaddy 没有 --wb-* 变量时退回 daemon 注入的
    // --vscode-scrollbarSlider-background（同样跟随深浅色主题）。
    ':is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]):hover::-webkit-scrollbar-thumb,:is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]) :hover::-webkit-scrollbar-thumb{background-color:var(--wb-scrollbar-thumb,var(--vscode-scrollbarSlider-background,rgba(128,128,128,.45)))}',
    ':is(.wbs-root,.wbs-status-popover,.wbs-credit-summary-popover,.wbs-session-usage-popover,.wbs-message-nav-tooltip,#wbs-token-stats-modal,[data-wbs-panel-overlay]) ::-webkit-scrollbar-thumb:hover{background-color:var(--wb-scrollbar-thumb-hover,var(--vscode-scrollbarSlider-hoverBackground,rgba(128,128,128,.62)))}',
    // VS Code 宿主的滚动条是自绘 DOM：车道宽度由内联样式写死（默认 10px），
    // 滑块是方角、常显。用 !important 覆盖内联宽度，并让它悬停/拖动时才显色。
    'html[data-wbs-host-scrollbar="vscode"] ::-webkit-scrollbar{width:6px;height:6px}',
    'html[data-wbs-host-scrollbar="vscode"] ::-webkit-scrollbar-track,html[data-wbs-host-scrollbar="vscode"] ::-webkit-scrollbar-corner{background:transparent}',
    'html[data-wbs-host-scrollbar="vscode"] ::-webkit-scrollbar-thumb{background-color:transparent;border-radius:3px}',
    'html[data-wbs-host-scrollbar="vscode"] :hover::-webkit-scrollbar-thumb,html[data-wbs-host-scrollbar="vscode"] ::-webkit-scrollbar-thumb:hover{background-color:var(--vscode-scrollbarSlider-background,rgba(121,121,121,.4))}',
    'html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar.vertical{width:6px!important}',
    'html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar.horizontal{height:6px!important}',
    'html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar > .slider{border-radius:3px!important;background:transparent!important}',
    'html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar.vertical > .slider{width:100%!important}',
    'html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar.horizontal > .slider{height:100%!important}',
    'html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element:hover > .scrollbar > .slider,html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar > .slider:hover,html[data-wbs-host-scrollbar="vscode"] .monaco-scrollable-element > .scrollbar > .slider.active{background:var(--vscode-scrollbarSlider-background,rgba(121,121,121,.4))!important}',
    // 根网格的 split-view 自带一条高度等于窗口的滚动条，鼠标在窗口任意位置都算 hover，
    // 会一直显在窗口最右侧（截图里那条粗灰条）。它只是网格的 1px 溢出产物，
    // 没有实际滚动内容，直接隐藏；编辑器/侧边栏自己的滚动条不受影响。
    'html[data-wbs-host-scrollbar="vscode"] .monaco-grid-view > .monaco-grid-branch-node > .monaco-split-view2 > .monaco-scrollable-element > .scrollbar{display:none!important}',
    // daddy 小窗的独立 UI 层由 daemon 从 scripts/daddy-ui.css 注入；保留 typeof 兜底，
    // 让 inject.js 单独做语法检查或旧 daemon 拼接时仍然可用。
    (typeof __WBS_DADDY_UI_CSS__ === 'string' ? __WBS_DADDY_UI_CSS__ : ''),
    // 小窗图例与明细共用列模板：小窗里的名称列本来就窄，token 数值列收成 40/32，
    // 字号落 11px，默认宽度下「工具及子智能体」能读全，不必等到 268px 容器档才收。
    '.wbs-session-usage-popover .wbs-session-usage-grid-row{grid-template-columns:8px minmax(0,1fr) 40px 32px;column-gap:4px;font-size:11px}',
    // 必须排在 daddy-ui.css 之后：那边的 `.wbs-session-usage-popover .xxx` 与这里
    // 特异性相同，靠顺序决定胜负；写在前面等于没写（真实故障：拖到 160px 时
    // 图例仍是四列，名称被挤成「对…」，模型行也还横着排）。
    '@container wbs-usage (max-width:268px){' +
      '.wbs-session-usage-popover .wbs-session-usage-detail-title-row{gap:4px}' +
      '.wbs-session-usage-popover .wbs-session-usage-detail-title{font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.wbs-session-usage-popover :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy){flex-basis:22px;width:22px;height:22px}' +
      '.wbs-session-usage-popover :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy) svg{width:12px;height:12px}' +
      '.wbs-session-usage-popover .wbs-session-usage-hero{padding:8px}' +
      '.wbs-session-usage-popover .wbs-session-usage-hero-head{gap:2px 6px}' +
      '.wbs-session-usage-popover[data-usage-slider-style] .wbs-session-usage-hero-pct-roll{font-size:22px}' +
      '.wbs-session-usage-popover .wbs-session-usage-grid-row{grid-template-columns:8px minmax(0,1fr) 40px 32px;column-gap:4px;min-height:16px;font-size:11px}' +
      '.wbs-session-usage-popover .wbs-session-usage-grid-foot{grid-template-columns:8px minmax(0,1fr) 40px 32px;column-gap:4px;font-size:11px}' +
      '.wbs-session-usage-popover .wbs-session-usage-model{flex-wrap:wrap;gap:4px 8px;padding:8px}' +
      // 模型名放不下时才换行：字段基宽 120，标签与触发条能同排就同排。
      '.wbs-session-usage-popover .wbs-session-usage-model-field{flex:1 1 120px}' +
      '.wbs-session-usage-popover .wbs-session-usage-controls{gap:10px;padding:8px}' +
      '.wbs-session-usage-popover .wbs-session-usage-quota{padding:6px 8px}' +
    '}',
    '@container wbs-usage (max-width:196px){' +
      '.wbs-session-usage-popover .wbs-session-usage-detail-title-row{gap:2px}' +
      '.wbs-session-usage-popover .wbs-session-usage-detail-title{font-size:10px;letter-spacing:0}' +
      '.wbs-session-usage-popover :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy){flex-basis:20px;width:20px;height:20px}' +
      '.wbs-session-usage-popover :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy) svg{width:11px;height:11px}' +
      '.wbs-session-usage-popover[data-usage-slider-style] .wbs-session-usage-hero-pct-roll{font-size:18px}' +
      // 极窄窗里明细只留分类与百分比，token 数让位给名称。
      '.wbs-session-usage-popover .wbs-session-usage-grid-row{grid-template-columns:8px minmax(0,1fr) 30px}' +
      '.wbs-session-usage-popover .wbs-session-usage-grid-row-value{display:none}' +
      '.wbs-session-usage-popover .wbs-session-usage-model-trigger{height:auto;font-size:12px;padding:0}' +
      '.wbs-session-usage-popover .wbs-session-usage-slider-title,.wbs-session-usage-popover .wbs-session-usage-slider-value{font-size:10px}' +
      '.wbs-session-usage-popover .wbs-usage-config-text{font-size:10px}' +
      // 极窄窗里免费标记让位给模型名：名称读全比一个徽标更重要。
      '.wbs-session-usage-popover .wbs-session-usage-quota .wbs-model-quota-badge{display:none}' +
      '.wbs-session-usage-popover .wbs-session-usage-quota .wbs-session-usage-quota-reset{display:none}' +
      '.wbs-session-usage-popover .wbs-session-usage-quota .wbs-model-quota-reset{display:none}' +
      '.wbs-session-usage-popover .wbs-session-usage-quota .wbs-model-quota-hint{font-size:12px;line-height:1.5;flex-wrap:nowrap}' +
    '}',
    // 上下文占用折叠：只收这一个模块（藏起液罐与下方明细），剩一行「标题 + 百分比」；
    // 其它模块、宽度与位置保持原样，再点展开恢复原高度。
    '.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero{padding:5px 10px;align-items:center}',
    '.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero-bar,.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero-breakdown{display:none}',
    '.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero-side{flex-direction:row;align-items:center;justify-content:flex-start;gap:8px;padding-right:22px}',
    '.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero-head{transition:none;transform:none}',
    '.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero-pct-roll{font-size:14px;line-height:1.2;letter-spacing:.02em}',
    // 折叠成单行后标题与数字同排：标题基础样式带 align-self:flex-start（窄窗档是 start）会贴顶，
    // 数字却按父级 align-items:center 居中，两者不在一条水平线。四层选择器压过窄窗的 start，
    // 让标题与数字一起垂直居中；line-height 收到与数字一致，视觉重心再对齐一层。
    '.wbs-session-usage-popover.is-context-collapsed .wbs-session-usage-hero .wbs-session-usage-hero-label{align-self:center;line-height:1.2}',
    // ===== 宽度分档：与原型 is-narrow / is-wide 对齐 =====
    // 容器查询负责更细的档位，这里补原型按宽度切换的两档完整规则：
    // 窄窗竖排读数、图例三列并隐藏 token 数；宽窗放大读数与图例列宽。
    // 标题始终可见：窄窗里标题吃掉装饰圆点、收字号，四个按钮同步缩到 19px，
    // 140px 最窄档再加收一档到 18px，保证「daddy小窗 + 四个按钮」在最小宽度也放得下。
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-detail-title-row{gap:2px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-detail-title{gap:0;font-size:11px;letter-spacing:0}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-detail-title::before{display:none}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-title-actions{gap:0}',
    '.wbs-session-usage-popover.is-narrow :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy){flex-basis:19px;width:19px;height:19px}',
    '.wbs-session-usage-popover.is-narrow :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy) svg{width:11px;height:11px}',
    '.wbs-session-usage-popover.is-narrow{padding-left:6px;padding-right:6px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-hero{--wbs-usage-tank-w:36px;column-gap:8px;padding:6px 4px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-hero-bar{min-height:80px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-hero-label{align-self:start;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11px;line-height:1.3}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-hero-head{flex-direction:column;align-items:flex-start;gap:1px;min-width:0}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-hero-pct-roll{font-size:18px;letter-spacing:.03em;min-width:0}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-grid-row{grid-template-columns:8px minmax(0,1fr) 30px;column-gap:4px;font-size:11px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-grid-row-value{display:none}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-model-trigger{padding:0}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-slider-head{gap:4px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-slider-title{gap:4px;font-size:11px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-slider-value-roll{font-size:11px}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-quota .wbs-model-quota-foot{display:none}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-quota .wbs-model-quota-hint{flex-wrap:nowrap}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-quota .wbs-model-quota-reset{display:none}',
    '.wbs-session-usage-popover.is-narrow .wbs-session-usage-quota .wbs-session-usage-quota-reset{display:none}',
    // 最窄一档（140px 附近）：标题文字、四个操作按钮与复制按钮同排全显；
    // 标题与按钮收字号，去掉装饰圆点，不靠隐藏标题让位。
    // 必须排在 is-narrow 之后：选择器同为三阶，靠顺序压过窄窗规则。
    '@container wbs-usage (max-width:152px){' +
      '.wbs-session-usage-popover.is-narrow{padding-left:6px;padding-right:6px}' +
      '.wbs-session-usage-popover.is-narrow .wbs-session-usage-detail-title-row{gap:2px}' +
      '.wbs-session-usage-popover.is-narrow .wbs-session-usage-detail-title{font-size:10px;gap:0;letter-spacing:0}' +
      '.wbs-session-usage-popover.is-narrow .wbs-session-usage-detail-title::before{display:none}' +
      '.wbs-session-usage-popover.is-narrow .wbs-session-usage-title-actions{gap:0}' +
      '.wbs-session-usage-popover.is-narrow :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy){flex-basis:18px;width:18px;height:18px}' +
      '.wbs-session-usage-popover.is-narrow :is(.wbs-session-usage-config,.wbs-session-usage-pin,.wbs-session-usage-copy) svg{width:11px;height:11px}' +
      '.wbs-session-usage-popover.is-narrow .wbs-session-usage-copy{display:inline-flex}' +
    '}',
    '.wbs-session-usage-popover.is-wide .wbs-session-usage-hero{column-gap:14px;row-gap:8px}',
    '.wbs-session-usage-popover.is-wide .wbs-session-usage-hero-pct-roll{font-size:22px}',
    '.wbs-session-usage-popover.is-wide .wbs-session-usage-slider{gap:8px}',
    // ===== 面板自适应：小视口按容器宽度收间距与字号档位，宽屏保持 720px 基准 =====
    // 面板宽 min(720px, 100vw - 24px)，高度随视口封顶；窄于 640px 先收内边距，
    // 窄于 480px 再收标签栏与卡片，保证 8 个页签始终一行排下、内容区不被挤压。
    '@container wbs-panel (max-width:640px){' +
      '.wbs-head{padding:10px 12px 8px}' +
      '.wbs-tabs{gap:2px;padding:6px 8px 0}' +
      '.wbs-tab{flex-basis:52px;min-width:52px;padding:6px 2px;gap:4px;font-size:11px}' +
      '.wbs-tab-ico{font-size:11px}' +
      '.wbs-title{font-size:13px}' +
      '.wbs-body{padding:6px 6px 4px}' +
      '.wbs-pcard{padding:8px 10px;border-radius:10px}' +
      '.wbs-pc-box{padding:0;border-radius:12px}' +
    '}' +
    '@container wbs-panel (max-width:480px){' +
      '.wbs-head{padding:8px 10px 6px}' +
      '.wbs-tabs{gap:2px;padding:4px 6px 0}' +
      '.wbs-tab{flex-basis:40px;min-width:40px;padding:5px 2px;font-size:10px;gap:0;border-radius:7px}' +
      '.wbs-tab-ico{display:none}' +
      '.wbs-body{padding:4px 4px 2px}' +
      '.wbs-pcard{padding:8px;margin-bottom:6px}' +
      '.wbs-pc-box{padding:0;margin-bottom:10px}' +
      '.wbs-pc-box-head{padding:9px 10px}' +
      '.wbs-pc-box-body{padding:10px}' +
      // 极窄宽度下允许行内换行，账号卡与工具条不再横向截断。
      '.wbs-acct-toolbar,.wbs-row1,.wbs-credit-line,.wbs-sess-filters{flex-wrap:wrap;row-gap:4px}' +
      '.wbs-credit-line{gap:4px 8px}' +
    '}' +
    // 矮视口：压缩头部与标签栏的纵向留白，把高度让给内容区。
    '@media (max-height:640px){.wbs-head{padding-top:8px;padding-bottom:6px}.wbs-tabs{padding-top:4px}.wbs-tab{padding-top:5px;padding-bottom:5px}}',
    // ===== 低负载模式：只降绘制成本，不改布局、不改颜色 =====
    // 1) 毛玻璃（backdrop-filter）是合成器最重的一项：宿主内容区与注入层一并停掉，
    //    视觉上从「半透明模糊」变成「半透明」，层级和可读性不变。
    //    选择器必须同时覆盖容器自身和后代——弹层（.wbs-status-popover 等）的
    //    backdrop-filter 写在容器自己身上，只写 `*` 会漏掉它们。
    'html[data-wbs-lite="1"] :is(#root,#root *,.wbs-root,.wbs-root *,#wbs-ide-statusbar-root,#wbs-ide-statusbar-root *,.wbs-status-popover,.wbs-status-popover *,.wbs-credit-summary-popover,.wbs-credit-summary-popover *,.wbs-session-usage-popover,.wbs-session-usage-popover *,.wbs-message-nav-tooltip,.wbs-message-nav-tooltip *,#wbs-token-stats-modal,#wbs-token-stats-modal *,[data-wbs-panel-overlay],[data-wbs-panel-overlay] *){backdrop-filter:none!important;-webkit-backdrop-filter:none!important}',
    // 2) 注入层的过渡与装饰动画瞬间完成；宿主自己的动画保持原样，
    //    否则流式输出的光标、加载态会静止，看起来像卡死。
    'html[data-wbs-lite="1"] :is(.wbs-root,.wbs-root *,#wbs-ide-statusbar-root,#wbs-ide-statusbar-root *,.wbs-status-popover,.wbs-status-popover *,.wbs-credit-summary-popover,.wbs-credit-summary-popover *,.wbs-session-usage-popover,.wbs-session-usage-popover *,.wbs-message-nav-tooltip,.wbs-message-nav-tooltip *,#wbs-token-stats-modal,#wbs-token-stats-modal *,[data-wbs-panel-overlay],[data-wbs-panel-overlay] *){transition-duration:0s!important;animation-duration:0s!important;animation-delay:0s!important}',
    // 3) 滑条星尘与满档粒子是两条滑条上的常驻合成层：低负载下整层停绘，
    //    inject.js 的 syncUsageSliderStars 也同步早退，不再逐颗写动画样式。
    'html[data-wbs-lite="1"] :is(.wbs-session-usage-slider-stars,.wbs-session-usage-slider-sparks){display:none!important}',
    // 4) 新增的消息指标卡 / 模型菜单 / 滑条样式面板挂在会话正文或 body 上，
    //    不在上面的注入层名单里：单独停掉过渡、动画与毛玻璃。
    'html[data-wbs-lite="1"] :is(.wbs-message-usage,.wbs-message-usage *,.wbs-usage-model-menu,.wbs-usage-model-menu *,.wbs-usage-slider-config,.wbs-usage-slider-config *){transition-duration:0s!important;animation-duration:0s!important;animation-delay:0s!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important}',
    // 5) 重阴影逐帧参与合成：低负载下新 UI 表面只保留边框与底色。
    'html[data-wbs-lite="1"] :is(.wbs-session-usage-popover,.wbs-usage-model-menu,.wbs-usage-slider-config,.wbs-message-usage,.wbs-message-usage .wbs-message-usage-pop){box-shadow:none!important}',
    // 6) 呼吸点与光环保留静态形态，但停掉无限动画，避免后台常驻唤醒合成器。
    'html[data-wbs-lite="1"] :is(.wbs-message-usage .wbs-message-usage-dot,.wbs-usage-unit-ring){animation:none!important}',
  ].join('');
  (document.head || document.documentElement).appendChild(css);

  // ===== 低负载模式：偏好读取 + DOM 标记同步 =====
  // 必须在 start() 之前把 html[data-wbs-lite] 设好，否则面板注入后会有
  // 一帧「毛玻璃先出现、再被关掉」的闪烁。
  function readLiteModePreference() {
    try { return localStorage.getItem(WBS_LITE_MODE_KEY) === '1'; } catch (_) { return false; }
  }
  function syncLiteModeAttribute() {
    try {
      if (wbsLiteMode) document.documentElement.setAttribute('data-wbs-lite', '1');
      else document.documentElement.removeAttribute('data-wbs-lite');
    } catch (_) {}
  }
  // 低负载开关会改变星尘层是否绘制：清掉滑条的「无变化」键，
  // 关闭低负载后下一次渲染能把星尘/粒子补回当前档位，而不是停在降级前的状态。
  // 读数缓存本身按动态 TTL 失效，不需要在这里跨作用域清理。
  function invalidateUsagePerfCaches() {
    try {
      var roots = document.querySelectorAll('.wbs-session-usage-slider[data-rail-key]');
      for (var i = 0; i < roots.length; i++) roots[i].removeAttribute('data-rail-key');
    } catch (_) {}
  }
  function setLiteMode(enabled, options) {
    wbsLiteMode = !!enabled;
    try { localStorage.setItem(WBS_LITE_MODE_KEY, wbsLiteMode ? '1' : '0'); } catch (_) {}
    syncLiteModeAttribute();
    invalidateUsagePerfCaches();
    // themePane / toast 都是 build() 内部变量，在顶层作用域直接访问会抛
    // ReferenceError：拨开关时 localStorage 与 html[data-wbs-lite] 已生效、
    // 复选框又由 change 事件天然同步，看起来正常，但异常会中断后续逻辑，
    // 跨窗口 storage 回调也会在这里断掉。改为从 DOM 直接定位。
    var liteInput = document.querySelector('.wbs-root [data-pane="theme"] #wbs-lite-mode');
    if (liteInput) liteInput.checked = wbsLiteMode;
    return wbsLiteMode;
  }
  wbsLiteMode = readLiteModePreference();
  syncLiteModeAttribute();
  // 多窗口共享同一份 localStorage：在另一个窗口拨开关时，这里要跟着变，
  // 否则同一台机器上会出现「一个窗口模糊、一个窗口不模糊」。
  // 同一文档重复注入时先摘掉上一次的监听：匿名函数无法移除，会叠加 N 份回调。
  try {
    if (typeof window.__wbsLiteStorageHandler === 'function') {
      window.removeEventListener('storage', window.__wbsLiteStorageHandler);
    }
    window.__wbsLiteStorageHandler = function (event) {
      if (!event || event.key !== WBS_LITE_MODE_KEY) return;
      var next = event.newValue === '1';
      if (next === wbsLiteMode) return;
      wbsLiteMode = next;
      syncLiteModeAttribute();
      invalidateUsagePerfCaches();
      var liteInput = document.querySelector('.wbs-root [data-pane="theme"] #wbs-lite-mode');
      if (liteInput) liteInput.checked = wbsLiteMode;
    };
    window.addEventListener('storage', window.__wbsLiteStorageHandler);
  } catch (_) {}

  start();

  window.__wbsWidget = {
    init: start,
    refresh: function () { if (state._refresh) state._refresh(); },
    destroy: destroyWidget,
    getLanguage: function () { return WBS_LANGUAGE; },
    setLanguage: function (value) { return typeof window.__wbsSetLanguage === 'function' ? window.__wbsSetLanguage(value) : undefined; },
  };
})();
}
