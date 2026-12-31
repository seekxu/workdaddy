    // ===== 主题 pane（构建：头像 + 悬浮机器人 + 主题选择 + WorkDaddy 壁纸）=====
    function buildThemePane() {
      if (!themePane) return;
      themePane.dataset.built = '1';
      // 主题卡形态只看「主题是否由宿主接管」：接管=false 的产品用原生主题卡。
      var codeBuddyTheme = false;
      // 图标卡（程序与任务栏图标）走 CAPS.programIcon，四个产品一致：宿主形态不参与，
      // 写的是各自的 scripts/<fileBase>.ico 与任务栏 HICON。曾经和毛玻璃机器人共用
      // avatarLibrary，CodeDaddy 整卡消失，后端 /api/avatar-icon 却一直返回 200。
      var hasProgramIcon = CAPS.programIcon !== false;
      // 毛玻璃只是悬浮机器人的一种外观，走 CAPS.glassRobot。
      var hasGlassRobot = CAPS.glassRobot !== false;
      // 壁纸层的差异走能力开关（profiles.js 的 differences.themeWallpaper），不复用主题开关：
      // CodeDaddy 跟宿主主题，没有壁纸，所以壁纸卡与低负载说明都要少提这一项。
      // 分块拼接：图标、悬浮机器人、低负载模式四个产品都要有；壁纸与接管主题只属于 WorkBuddy。
      // 注意不要把这些共用卡片继续塞进 `codeBuddyTheme ? ... : ...` 的 else 分支，
      // 否则 CodeDaddy 会静默丢掉整块 UI（曾经把低负载模式吞掉过一次）。
      var avatarCard =
        (hasProgramIcon ? '<div class="wbs-pcard wbs-avatar-card">' +
        '<div class="wbs-pcard-title">图标</div>' +
        '<div class="wbs-avatar-row">' +
        '<label class="wbs-avatar-option" title="' + escAttr(CAPS.appName || 'WorkDaddy') + '"><input type="radio" name="wbs-avatar-preset" value="workdaddy"><img data-avatar-image="workdaddy" alt="' + escAttr(CAPS.appName || 'WorkDaddy') + '"></label>' +
        '<div class="wbs-avatar-custom-list" id="wbs-avatar-custom-list"></div>' +
        '<button class="wbs-avatar-add" id="wbs-avatar-edit" type="button" title="编辑图标" aria-label="编辑图标"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.5 2.5 0 0 0-3.5-3.5L4.5 16.5V20z"/><path d="M13.5 6.5l4 4"/></svg></button>' +
        '<button class="wbs-avatar-add" id="wbs-avatar-upload" type="button" title="添加图标" aria-label="添加图标"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>' +
        '<input type="file" id="wbs-avatar-file" accept="image/png,image/jpeg,image/webp" style="display:none">' +
        '</div>' +
        '</div>' : '');
      var fabCard =
        '<div class="wbs-pcard wbs-fab-settings">' +
        '<div class="wbs-pcard-title">悬浮机器人</div>' +
        '<div class="wbs-theme-seg wbs-robot-seg" role="radiogroup" aria-label="机器人外观">' +
        '<label class="wbs-theme-opt wbs-robot-option" title="白底黑眼"><input type="radio" name="wbs-robot-style" value="white"><span>白色</span></label>' +
        '<label class="wbs-theme-opt wbs-robot-option" title="黑底白眼"><input type="radio" name="wbs-robot-style" value="black"><span>黑色</span></label>' +
        (hasGlassRobot ? '<label class="wbs-theme-opt wbs-robot-option" title="毛玻璃底与镂空眼睛"><input type="radio" name="wbs-robot-style" value="glass"><span>毛玻璃</span></label>' : '') +
        '</div>' +
        '<div class="wbs-ask-row">' +
        '<label class="wbs-ask-label" for="wbs-fab-auto-dock">自动贴边<span class="wbs-ask-hint">闲置 5 秒后收起 鼠标靠近即展开</span></label>' +
        '<label class="wbs-switch"><input type="checkbox" id="wbs-fab-auto-dock"><span class="wbs-switch-slider"></span></label>' +
        '</div></div>';
      // 主题外观分两组：上排选深浅模式，下排选配色方案（经典 + 六套）。
      // 每套配色都有浅色/深色版本，跟随上排所选模式切换；毛玻璃只配经典配色。
      function themeModeOption(value, label, title) {
        return '<label class="wbs-theme-opt wbs-theme-option"' + (title ? ' title="' + title + '"' : '') + '>' +
          '<input type="radio" name="wbs-theme" value="' + value + '"><span>' + label + '</span></label>';
      }
      function themeStyleOption(value, label, title) {
        return '<label class="wbs-theme-opt wbs-theme-option"' + (title ? ' title="' + title + '"' : '') + '>' +
          '<input type="radio" name="wbs-theme-style" value="' + value + '"><span>' + label + '</span></label>';
      }
      var themeModeOptionsHtml = (WDD_STANDALONE ? '' : themeModeOption('system', '跟随系统', '跟随操作系统的深浅色模式自动切换')) +
        themeModeOption('light', '浅色', '') + themeModeOption('dark', '深色', '') +
        (codeBuddyTheme ? '' : themeModeOption('nebula', '毛玻璃', ''));
      var themeStyleOptionsHtml = [
        ['classic', '经典', '浅色与深色默认配色'],
        ['codex', '翡翠绿', '翡翠绿'],
        ['gemini', '紫色', '紫色'],
        ['claude', '暖陶', '暖陶'],
        ['deepseek', '鲸蓝', '鲸蓝'],
        ['kimi', '银灰', '银灰'],
        ['minimax', '绯橙', '绯橙']
      ].map(function (item) {
        return themeStyleOption(item[0], item[1], item[2]);
      }).join('');
      var themeGroupsHtml = codeBuddyTheme ? '' :
        '<div class="wbs-theme-groups" id="wbs-theme-seg">' +
          '<div class="wbs-theme-seg wbs-theme-modes" role="radiogroup" aria-label="主题深浅">' + themeModeOptionsHtml + '</div>' +
          '<div class="wbs-theme-seg wbs-theme-palettes" id="wbs-theme-palette-seg" role="radiogroup" aria-label="主题配色">' + themeStyleOptionsHtml + '</div>' +
        '</div>';
      // 独立应用没有宿主页面 主题完全由独立窗口自己接管 不再提供「接管主题」开关与「跟随系统」
      var themeCard = WDD_STANDALONE
        ? '<div class="wbs-pcard">' +
          '<div class="wbs-pcard-title">主题外观</div>' +
          themeGroupsHtml +
          '<div class="wbs-theme-status" id="wbs-theme-status" role="status" aria-live="polite"></div></div>'
        : (codeBuddyTheme ? '<div class="wbs-pcard" id="wbs-native-theme-card">' +
        '<div class="wbs-pcard-title">主题外观</div>' +
        '<div class="wbs-theme-seg" id="wbs-theme-seg" role="radiogroup" aria-label="主题外观">' +
        '<label class="wbs-theme-opt wbs-theme-option" title="跟随操作系统的深浅色模式自动切换"><input type="radio" name="wbs-theme" value="system"><span>跟随系统</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option"><input type="radio" name="wbs-theme" value="default"><span>浅色</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option"><input type="radio" name="wbs-theme" value="dark"><span>深色</span></label>' +
        '</div><div class="wbs-theme-status" id="wbs-theme-status" role="status" aria-live="polite"></div></div>' : '<div class="wbs-pcard">' +
        '<div class="wbs-theme-takeover-row">' +
        '<div class="wbs-pcard-title">接管主题</div>' +
        '<label class="wbs-switch"><input type="checkbox" id="wbs-theme-takeover" checked aria-label="接管主题"><span class="wbs-switch-slider"></span></label></div>' +
        '<div class="wbs-theme-managed" id="wbs-theme-appearance-options">' +
        '<div class="wbs-pcard-title">主题外观</div>' +
        themeGroupsHtml +
        '<div class="wbs-theme-status" id="wbs-theme-status" role="status" aria-live="polite"></div></div>' +
        '</div>');
      // 壁纸、文字阴影依赖 WorkBuddy 的主题接管；CodeDaddy 跟随宿主深浅色，不提供这一组。
      var wallpaperCard =
        '<div class="wbs-pcard wbs-wallpaper-card wbs-theme-managed" id="wbs-wallpaper-card" style="display:none">' +
        '<div class="wbs-pcard-title">壁纸</div>' +
        '<div class="wbs-bg-source">' +
        '<button class="wbs-bg-src active" type="button" data-src="official">' + WBS_BRAND + ' 壁纸</button>' +
        '<button class="wbs-bg-src" type="button" data-src="custom">自定义壁纸</button>' +
        '</div>' +
        '<div class="wbs-bg-panel" data-src-panel="official">' +
        '<div class="wbs-wallpapers" id="wbs-wallpapers"><div class="wbs-wp-loading">壁纸加载中</div></div>' +
        '</div>' +
        '<div class="wbs-bg-panel" data-src-panel="custom" style="display:none">' +
        '<div class="wbs-wallpaper-mode" role="radiogroup" aria-label="壁纸模式">' +
        '<label><input type="radio" name="wbs-wallpaper-mode" value="manual" checked>手动应用</label>' +
        '<label><input type="radio" name="wbs-wallpaper-mode" value="random">文件夹随机</label>' +
        '</div>' +
        '<div id="wbs-wallpaper-random" hidden>' +
        '<label class="wbs-wallpaper-label" for="wbs-wallpaper-directory">壁纸文件夹</label>' +
        '<div class="wbs-wallpaper-folder"><input id="wbs-wallpaper-directory" type="text" placeholder="选择或填写文件夹路径" autocomplete="off" spellcheck="false"><button type="button" id="wbs-wallpaper-pick" class="wbs-wallpaper-button">选择文件夹</button></div>' +
        '<div class="wbs-wallpaper-interval"><label for="wbs-wallpaper-interval">切换间隔</label><select id="wbs-wallpaper-interval"><option value="1">1 分钟</option><option value="3">3 分钟</option><option value="5">5 分钟</option><option value="10" selected>10 分钟</option><option value="30">30 分钟</option><option value="60">1 小时</option><option value="custom">自定义</option></select>' +
        '<label id="wbs-wallpaper-custom-wrap" hidden><input type="number" id="wbs-wallpaper-minutes" min="1" max="1440" step="1" value="10" aria-label="自定义切换间隔 分钟 "><span>分钟</span></label></div>' +
        '<div class="wbs-wallpaper-actions"><button type="button" id="wbs-wallpaper-next" class="wbs-wallpaper-button">立即换一张</button><span class="wbs-wallpaper-status" id="wbs-wallpaper-status" role="status" aria-live="polite"></span></div>' +
        '<div class="wbs-wallpaper-hint">仅读取此文件夹内的 PNG JPG WebP 不复制或修改原文件 自动跳过超过 20MB 或 1600 万像素的图片</div>' +
        '</div><div id="wbs-wallpaper-manual">' +
        '<div class="wbs-bg-upload" id="wbs-bg-upload" title="点击选择图片 或拖拽到此处"><span class="wbs-bg-upload-ico">+</span><span>点击或拖拽上传壁纸</span><span class="wbs-bg-upload-hint">支持 PNG JPG WebP 自动压缩 可添加多张</span></div>' +
        '<div class="wbs-wallpapers wbs-custom-wallpapers" id="wbs-custom-wallpapers"><div class="wbs-wp-loading">壁纸加载中</div></div>' +
        '<input type="file" id="wbs-theme-file" accept="image/png,image/jpeg,image/webp" style="display:none">' +
        '</div>' +
        '</div>' +
        '<div class="wbs-mask-row">' +
        '<div class="wbs-mask-head">' +
        '<label class="wbs-blur-label" for="wbs-mask-range">背景蒙版<span class="wbs-blur-hint">黑色半透明遮罩 压暗背景图</span></label>' +
        '<span class="wbs-mask-val" id="wbs-mask-val">30%</span>' +
        '</div>' +
        '<input type="range" id="wbs-mask-range" min="0" max="100" step="1" value="30" style="--wbs-slider-pct:30%">' +
        '</div>' +
        '<div class="wbs-mask-row">' +
        '<div class="wbs-mask-head">' +
        '<label class="wbs-blur-label" for="wbs-bg-blur-range">背景毛玻璃</label>' +
        '<span class="wbs-mask-val" id="wbs-bg-blur-val">0%</span>' +
        '</div>' +
        '<input type="range" id="wbs-bg-blur-range" min="0" max="100" step="1" value="0" style="--wbs-slider-pct:0%">' +
        '</div>' +
        '</div>' +
        '<div class="wbs-pcard wbs-theme-managed" id="wbs-text-shadow-card" style="display:none">' +
        '<div class="wbs-ask-row">' +
        '<label class="wbs-ask-label" for="wbs-text-shadow">消息文字阴影<span class="wbs-ask-hint">增强壁纸上的消息文字辨识度</span></label>' +
        '<label class="wbs-switch"><input type="checkbox" id="wbs-text-shadow" checked disabled><span class="wbs-switch-slider"></span></label>' +
        '</div></div>';
      // 会话用量：daddy小窗 与会话指标 是两个独立开关，各自占一张卡片。
      // 打开方式用与「悬浮机器人」外观同一套 chip 分段控件（选中项才浮起）；
      // 会话指标是消息卡总开关，用拨动开关；卡里的本轮/会话/模型都跟随它。
      var usageCard =
        '<div class="wbs-pcard wbs-usage-card">' +
        '<div class="wbs-pcard-title wbs-usage-card-head"><span>daddy小窗</span>' +
        '<label class="wbs-switch" title="开启或关闭 daddy 小窗"><input type="checkbox" id="wbs-sess-usage-summary" aria-label="开启 daddy 小窗"><span class="wbs-switch-slider"></span></label>' +
        '</div>' +
        '<div class="wbs-ask-row"><span class="wbs-ask-label" id="wbs-usage-open-mode-label">打开方式</span>' +
        '<div class="wbs-theme-seg wbs-usage-mode-seg" role="radiogroup" aria-labelledby="wbs-usage-open-mode-label">' +
        '<label class="wbs-theme-opt wbs-theme-option" data-usage-open-mode="hover" title="鼠标移入即展开 移开自动收起"><input type="radio" name="wbs-usage-open-mode" value="hover"><span>悬浮</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option" data-usage-open-mode="click" title="点一下展开 再点固定"><input type="radio" name="wbs-usage-open-mode" value="click"><span>点击</span></label>' +
        '</div></div>' +
        // 「小窗显示内容」必须带小窗前缀：只写「显示内容」会被读成上一条「会话指标」的附属项。
        '<div class="wbs-ask-row"><span class="wbs-ask-label">小窗显示内容</span></div>' +
        '<div class="wbs-usage-transfer" data-usage-transfer-root="1"></div>' +
        '</div>';
      var messageUsageCard =
        '<div class="wbs-pcard wbs-message-usage-card">' +
        '<div class="wbs-pcard-title wbs-usage-card-head"><span>会话指标</span>' +
        '<label class="wbs-switch" title="开启或关闭每条回答末尾的会话指标"><input type="checkbox" id="wbs-message-usage-enabled" aria-label="开启会话指标"><span class="wbs-switch-slider"></span></label>' +
        '</div>' +
        '</div>';
      // 面板外观已并入固定样式，不再提供密度/动效/阴影等选项，避免各宿主适配走样。
      var panelCard = '';
      // 低负载模式：与主题接管无关，四个产品（含 CodeDaddy）都必须有，只能手动开关。
      // 文案四个产品保持一致：行为完全一致，不按宿主再分叉。
      var liteCard =
        '<div class="wbs-pcard wbs-lite-card">' +
        '<div class="wbs-ask-row">' +
        '<label class="wbs-ask-label" for="wbs-lite-mode">低负载模式</label>' +
        '<label class="wbs-switch"><input type="checkbox" id="wbs-lite-mode" aria-describedby="wbs-lite-help"><span class="wbs-switch-slider"></span></label>' +
        '</div>' +
        '<div class="wbs-pcard-sub" id="wbs-lite-help">关闭毛玻璃 动画与后台轮询降频</div>' +
        '</div>';
      themePane.innerHTML = avatarCard + fabCard + themeCard + wallpaperCard + usageCard + messageUsageCard + panelCard + liteCard;
      if (WDD_STANDALONE) {
        // 独立应用没有宿主页面：悬浮机器人外观 文字阴影 daddy小窗 会话指标依赖宿主注入 对应设置卡移除；
        // 壁纸卡保留 由独立窗口背景层直接应用所选壁纸与蒙版模糊设置
        Array.prototype.forEach.call(themePane.querySelectorAll('.wbs-fab-settings, #wbs-text-shadow-card, .wbs-usage-card, .wbs-message-usage-card'), function (card) {
          card.remove();
        });
      }
      wireThemePane();
      if (hasProgramIcon) applyAvatar();
    }
    function buildPcPane() {
      if (!pcPane) return;
      pcPane.dataset.built = '1';
      // 防黑屏锁屏仅 macOS 通过 caffeinate -u 断言实现；Windows / Linux 锁屏由系统策略决定
      var keepSleepHint = (WBS_PLATFORM === 'win32' || WBS_PLATFORM === 'linux')
        ? '保持唤醒 锁屏由系统策略决定'
        : '保持唤醒 防黑屏锁屏';
      var displaySleepHint = '禁止睡眠时 是否允许显示器单独黑屏 开启后仅阻止系统睡眠 显示器可黑屏省电';
      var sleepIcons = {
        allow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
        keep: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
        display: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
        until: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>'
      };
      var storageIcons = {
        temp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/></svg>',
        logs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/><line x1="8" y1="9" x2="10" y2="9"/></svg>',
        backups: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>',
        client: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>'
      };
      pcPane.innerHTML =
        '<div class="wbs-pcard wbs-pc-box wbs-pc-sleep-box">' +
        '<div class="wbs-pc-box-head"><span class="wbs-pc-box-title">电脑睡眠</span></div>' +
        '<div class="wbs-pc-box-body">' +
        '<div class="wbs-theme-seg wbs-sleep-seg" id="wbs-sleep-modes" role="radiogroup" aria-label="电脑睡眠">' +
        '<label class="wbs-theme-opt wbs-theme-option wbs-sleep-mode" data-sleep-hint="不干预 由系统电源设置决定"><input type="radio" name="wbs-sleep-mode" value="allow"><span class="wbs-sleep-ico">' + sleepIcons.allow + '</span><span class="wbs-sleep-mode-name">允许电脑睡眠</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option wbs-sleep-mode" data-sleep-hint="' + keepSleepHint + '"><input type="radio" name="wbs-sleep-mode" value="keep"><span class="wbs-sleep-ico">' + sleepIcons.keep + '</span><span class="wbs-sleep-mode-name">持续禁止睡眠</span></label>' +
        '<label class="wbs-theme-opt wbs-theme-option wbs-sleep-mode" data-sleep-hint="任一会话运行中保持唤醒 全部结束后且距最后一次操作满 5 分钟 自动睡眠并熄屏"><input type="radio" name="wbs-sleep-mode" value="until-done"><span class="wbs-sleep-ico">' + sleepIcons.until + '</span><span class="wbs-sleep-mode-name">会话结束后自动睡眠</span></label>' +
        '</div>' +
        '<div class="wbs-display-sleep-row" id="wbs-display-sleep-row" style="display:none" data-sleep-hint="' + displaySleepHint + '">' +
        '<label class="wbs-switch" for="wbs-display-switch"><input type="checkbox" id="wbs-display-switch"><span class="wbs-switch-slider" aria-hidden="true"></span></label>' +
        '<label class="wbs-display-name" for="wbs-display-switch">允许显示器睡眠</label>' +
        '</div>' +
        '<div class="wbs-sleep-status" id="wbs-sleep-status" role="status" aria-live="polite" style="display:none"></div>' +
        '</div>' +
        '</div>' +
        '<div class="wbs-pcard wbs-storage-card wbs-pc-box wbs-pc-memory-box" id="wbs-storage-card">' +
        '<div class="wbs-pc-box-head"><span class="wbs-pc-box-title">存储占用</span></div>' +
        '<div class="wbs-pc-box-body">' +
          '<div class="wbs-storage-topline"><span class="wbs-storage-title">相关数据占用</span>' +
            '<span class="wbs-storage-total" id="wbs-storage-total" role="status" aria-live="polite">计算中</span>' +
            '<button type="button" class="wbs-storage-refresh" id="wbs-storage-refresh" aria-label="刷新"><svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg></button>' +
          '</div>' +
          '<div class="wbs-storage-scope" id="wbs-storage-scope">统计临时文件 运行日志 备份与官方客户端数据 不含程序安装目录</div>' +
          '<div class="wbs-storage-split" id="wbs-storage-split"></div>' +
          '<div class="wbs-storage-disk" id="wbs-storage-disk"></div>' +
          '<div class="wbs-storage-breakdown" id="wbs-storage-breakdown" style="display:none">' +
            '<div class="wbs-storage-bar" id="wbs-storage-bar" aria-hidden="true">' +
              '<span class="wbs-storage-seg wbs-seg-temp" id="wbs-storage-seg-temp"></span>' +
              '<span class="wbs-storage-seg wbs-seg-logs" id="wbs-storage-seg-logs"></span>' +
              '<span class="wbs-storage-seg wbs-seg-backups" id="wbs-storage-seg-backups"></span>' +
              '<span class="wbs-storage-seg wbs-seg-client" id="wbs-storage-seg-client"></span>' +
            '</div>' +
          '</div>' +
          '<ul class="wbs-storage-rows" id="wbs-storage-cleanrows">' +
              '<li class="wbs-storage-row" id="wbs-storage-row-temp">' +
                '<span class="wbs-storage-ico wbs-ico-temp">' + storageIcons.temp + '</span>' +
                '<span class="wbs-storage-row-main"><span class="wbs-storage-row-name">临时文件</span>' +
                '<span class="wbs-storage-row-sub" id="wbs-storage-row-temp-sub"></span></span>' +
                '<span class="wbs-storage-row-size" id="wbs-storage-row-temp-val">计算中</span>' +
                '<button type="button" class="wbs-storage-retry" id="wbs-storage-row-temp-retry" style="display:none">重试</button>' +
                '<button type="button" class="wbs-modal-btn wbs-storage-clean" id="wbs-storage-row-temp-clean" disabled>清理</button>' +
              '</li>' +
              '<li class="wbs-storage-row" id="wbs-storage-row-logs">' +
                '<span class="wbs-storage-ico wbs-ico-logs">' + storageIcons.logs + '</span>' +
                '<span class="wbs-storage-row-main"><span class="wbs-storage-row-name">运行日志</span>' +
                '<span class="wbs-storage-row-sub" id="wbs-storage-row-logs-sub"></span></span>' +
                '<span class="wbs-storage-row-size" id="wbs-storage-row-logs-val">计算中</span>' +
                '<button type="button" class="wbs-storage-retry" id="wbs-storage-row-logs-retry" style="display:none">重试</button>' +
                '<button type="button" class="wbs-modal-btn wbs-storage-clean" id="wbs-storage-row-logs-clean" disabled>清理</button>' +
              '</li>' +
              '<li class="wbs-storage-row" id="wbs-storage-row-backups">' +
                '<span class="wbs-storage-ico wbs-ico-backups">' + storageIcons.backups + '</span>' +
                '<span class="wbs-storage-row-main"><span class="wbs-storage-row-name">备份与模型</span>' +
                '<span class="wbs-storage-row-sub" id="wbs-storage-row-backups-sub"></span></span>' +
                '<span class="wbs-storage-row-size" id="wbs-storage-row-backups-val">计算中</span>' +
                '<button type="button" class="wbs-storage-retry" id="wbs-storage-row-backups-retry" style="display:none">重试</button>' +
                '<button type="button" class="wbs-modal-btn wbs-storage-clean" id="wbs-storage-row-backups-clean" disabled>清理</button>' +
              '</li>' +
              '<li class="wbs-storage-row" id="wbs-storage-client-data">' +
                '<span class="wbs-storage-ico wbs-ico-client">' + storageIcons.client + '</span>' +
                '<span class="wbs-storage-row-main"><span class="wbs-storage-row-name">客户端数据</span>' +
                '<span class="wbs-storage-row-sub" id="wbs-storage-client-status" role="status" aria-live="polite"></span>' +
                '<span class="wbs-storage-row-sub wbs-storage-client-detail" id="wbs-storage-client-detail"></span></span>' +
                '<span class="wbs-storage-row-size" id="wbs-storage-client-val">计算中</span>' +
                '<button type="button" class="wbs-storage-retry" id="wbs-storage-client-retry" style="display:none">重试</button>' +
                '<button type="button" class="wbs-storage-link" id="wbs-storage-open-client-dir" aria-label="打开客户端数据目录" title="在文件管理器中查看官方客户端数据目录">打开目录</button>' +
                '<button type="button" class="wbs-storage-link" id="wbs-storage-goto-sessions" aria-label="前往会话页管理会话" title="客户端数据为只读统计 会话转录请在会话页管理">去会话页</button>' +
              '</li>' +
          '</ul>' +
          '<div class="wbs-storage-auto" id="wbs-storage-auto">' +
            '<span class="wbs-storage-auto-title">每日自动清理</span>' +
            '<label class="wbs-storage-auto-opt"><input type="checkbox" id="wbs-storage-auto-logs" disabled><span>旧日志</span></label>' +
            '<label class="wbs-storage-auto-opt"><input type="checkbox" id="wbs-storage-auto-backups" disabled><span>旧备份</span></label>' +
          '</div>' +
          '<div class="wbs-pcard-sub wbs-storage-status-line" id="wbs-storage-status" role="status" aria-live="polite" style="display:none"></div>' +
        '</div>' +
        '</div>';
      wirePcPane();
    }

    function syncSleepSegActive() {
      if (!pcPane || !pcPane.querySelectorAll) return;
      var labels = pcPane.querySelectorAll('.wbs-sleep-mode');
      Array.prototype.forEach.call(labels, function (label) {
        var input = label.querySelector ? label.querySelector('input[name="wbs-sleep-mode"]') : null;
        label.classList.toggle('active', !!(input && input.checked));
      });
    }
    function wirePcPane() {
      var sleepModeRadios = pcPane && pcPane.querySelectorAll('input[name="wbs-sleep-mode"]');
      if (sleepModeRadios) {
        sleepModeRadios.forEach(function (r) {
          r.addEventListener('change', function () {
            if (!this.checked) return;
            var mode = this.value;
            // 无运行中会话也允许选择 until-done：由 daemon 看门狗监控，
            // 全部会话结束后且连续 5 分钟无操作自动睡眠并熄屏，唤醒后回到允许电脑休眠
            sleepMode = mode;
            syncSleepSegActive();
            var drow = pcPane && pcPane.querySelector('#wbs-display-sleep-row');
            if (drow) drow.style.display = mode === 'keep' ? '' : 'none';
            stopUntilDoneCheck();
            postSleepMode(mode, mode === 'keep' && displaySleepSwitch ? displaySleepSwitch.checked : false);
          });
        });
      }
      displaySleepSwitch = pcPane && pcPane.querySelector('#wbs-display-switch');
      if (displaySleepSwitch) {
        displaySleepSwitch.addEventListener('change', function () {
          var cur = getSleepMode();
          if (cur !== 'keep') return; // 仅持续禁止休眠下有意义（该行其余模式已隐藏）
          postSleepMode(cur, this.checked);
        });
      }
      var displaySleepRow = pcPane && pcPane.querySelector('#wbs-display-sleep-row');
      if (displaySleepRow && displaySleepSwitch) {
        displaySleepRow.addEventListener('click', function (event) {
          var target = event && event.target;
          if (target && target.closest && target.closest('label,input')) return;
          displaySleepSwitch.click();
        });
      }
      wireSleepHints();
      syncSleepSegActive();
      syncSleepState();
      wireStorageUsage();
    }

    // 电脑睡眠说明浮层：复用统一悬浮样式（.wbs-telemetry-tooltip），出现在对应按钮上方，空间不足翻到下方。
    var sleepHintTip = null;
    var sleepHintShowTimer = null;
    var sleepHintHideTimer = null;
    var sleepHintGlobalBound = false;
    function sleepHintTipNode() {
      if (sleepHintTip && sleepHintTip.isConnected) return sleepHintTip;
      var stale = document.querySelector('#wbs-sleep-hint');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      sleepHintTip = document.createElement('div');
      sleepHintTip.id = 'wbs-sleep-hint';
      sleepHintTip.className = 'wbs-telemetry-tooltip wbs-sleep-hint';
      sleepHintTip.setAttribute('role', 'tooltip');
      // 走统一浮层挂载：补 data-wbs-appearance/profile 并在原生面板产品里托管节点，保证暗色变量生效
      mountPersistentOverlay(sleepHintTip);
      return sleepHintTip;
    }
    function positionSleepHint(tip, anchor) {
      var rect = anchor.getBoundingClientRect();
      var gap = 7;
      var margin = 8;
      var vw = Math.max(320, window.innerWidth);
      var vh = Math.max(240, window.innerHeight);
      tip.style.maxWidth = 'min(300px, calc(100vw - 16px))';
      var width = tip.offsetWidth || 0;
      var height = tip.offsetHeight || 0;
      var left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(margin, Math.min(left, vw - width - margin));
      var top = rect.top - gap - height;
      var side = 'top';
      if (top < margin) {
        top = rect.bottom + gap;
        side = 'bottom';
      }
      top = Math.max(margin, Math.min(top, vh - height - margin));
      tip.dataset.side = side;
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
    }
    function showSleepHint(anchor) {
      if (!anchor || !anchor.getAttribute) return;
      var text = anchor.getAttribute('data-sleep-hint') || '';
      if (!text) { hideSleepHint(); return; }
      var tip = sleepHintTipNode();
      tip.textContent = wbsTranslateString(text, WBS_LANGUAGE);
      tip.classList.add('is-visible');
      positionSleepHint(tip, anchor);
    }
    function hideSleepHint() {
      clearTimeout(sleepHintShowTimer);
      clearTimeout(sleepHintHideTimer);
      if (sleepHintTip) sleepHintTip.classList.remove('is-visible');
    }
    function scheduleSleepHintShow(anchor) {
      clearTimeout(sleepHintHideTimer);
      clearTimeout(sleepHintShowTimer);
      sleepHintShowTimer = setTimeout(function () { showSleepHint(anchor); }, 90);
    }
    function scheduleSleepHintHide() {
      clearTimeout(sleepHintShowTimer);
      clearTimeout(sleepHintHideTimer);
      sleepHintHideTimer = setTimeout(hideSleepHint, 70);
    }
    function wireSleepHints() {
      if (!pcPane || !pcPane.querySelectorAll) return;
      var anchors = pcPane.querySelectorAll('[data-sleep-hint]');
      Array.prototype.forEach.call(anchors, function (anchor) {
        anchor.addEventListener('mouseenter', function () { scheduleSleepHintShow(anchor); });
        anchor.addEventListener('mouseleave', scheduleSleepHintHide);
        anchor.addEventListener('focusin', function () { showSleepHint(anchor); });
        anchor.addEventListener('focusout', scheduleSleepHintHide);
      });
      if (sleepHintGlobalBound) return;
      sleepHintGlobalBound = true;
      window.addEventListener('resize', hideSleepHint);
      document.addEventListener('scroll', hideSleepHint, true);
      document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') hideSleepHint();
      });
    }

      // 关于 pane：项目信息卡 + 本地错误诊断开关 + 版本
    function buildAboutPane() {
      if (!aboutPane) return;
      aboutPane.dataset.built = '1';
      aboutPane.innerHTML =
        '<div class="wbs-pcard wbs-settings-card" id="wbs-update-check-card">' +
          '<div class="wbs-settings-row">' +
            '<span class="wbs-pcard-title">版本更新</span>' +
            '<button type="button" class="wbs-modal-btn" id="wbs-update-check-btn">检查更新</button>' +
          '</div>' +
          '<div class="wbs-pcard-sub" id="wbs-update-check-status">启动时自动检查更新</div>' +
        '</div>' +
        '<div class="wbs-pcard wbs-about-update" id="wbs-update-card" style="display:none">' +
          '<div class="wbs-update-head">' +
            '<span class="wbs-update-dot" aria-hidden="true"></span>' +
            '<span class="wbs-update-title" id="wbs-update-title">发现新版本</span>' +
          '</div>' +
          '<div class="wbs-update-notes" id="wbs-update-notes"></div>' +
          '<div class="wbs-update-actions">' +
            '<button class="wbs-update-btn" id="wbs-update-btn" type="button">立即更新</button>' +
            '<button class="wbs-update-manual-btn" id="wbs-update-manual-btn" type="button" style="display:none">手动下载</button>' +
          '</div>' +
          '<div class="wbs-update-progress" id="wbs-update-progress" style="display:none" role="status" aria-live="polite"></div>' +
          '<div class="wbs-update-bar" id="wbs-update-bar" style="display:none;height:6px;border-radius:3px;background:color-mix(in srgb,var(--wb-button-primary-bg,#1f1f1f) 22%,transparent);overflow:hidden;margin-top:8px"><i id="wbs-update-bar-fill" style="display:block;height:100%;width:0;border-radius:3px;background:var(--wb-button-primary-bg,#1f1f1f);transition:width .6s ease"></i></div>' +
        '</div>' +
        '<div class="wbs-pcard wbs-about-hero">' +
          '<div class="wbs-about-name-row"><span class="wbs-about-brand"><img class="wbs-about-logo" src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMDI0IiBoZWlnaHQ9IjEwMjQiIHZpZXdCb3g9IjAgMCAxMDI0IDEwMjQiIGZpbGw9Im5vbmUiPg0KICA8IS0tIFNxdWFyZSBtYXN0ZXIsIGJhc2VkIG9uIHRoZSB3ZWJzaXRlJ3Mgb3JpZ2luYWwgZmxvYXRpbmcgcm9ib3QuIC0tPg0KICA8ZGVmcz4NCiAgICA8bGluZWFyR3JhZGllbnQgaWQ9ImJhY2tncm91bmQiIHgxPSIxNjAiIHkxPSIwIiB4Mj0iODkwIiB5Mj0iMTEwMCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPg0KICAgICAgPHN0b3Agc3RvcC1jb2xvcj0iIzM0MzYzZCIvPjxzdG9wIG9mZnNldD0iLjUiIHN0b3AtY29sb3I9IiMxNzE4MWQiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiMwNTA1MDYiLz4NCiAgICA8L2xpbmVhckdyYWRpZW50Pg0KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0ic2hlbGwtc2lkZSIgeDE9IjQ5MCIgeTE9IjMxNSIgeDI9Ijg4NSIgeTI9IjkxMCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPg0KICAgICAgPHN0b3Agc3RvcC1jb2xvcj0iI2UzZTZkYSIvPjxzdG9wIG9mZnNldD0iLjQ4IiBzdG9wLWNvbG9yPSIjYjViZGFlIi8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjOGI5Nzg1Ii8+DQogICAgPC9saW5lYXJHcmFkaWVudD4NCiAgICA8cmFkaWFsR3JhZGllbnQgaWQ9InNoZWxsIiBjeD0iMCIgY3k9IjAiIHI9IjEiIGdyYWRpZW50VHJhbnNmb3JtPSJ0cmFuc2xhdGUoMzAxIDM5MSkgcm90YXRlKDQ4KSBzY2FsZSg3NjIgOTA5KSIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPg0KICAgICAgPHN0b3Agc3RvcC1jb2xvcj0iI2ZmZmVmNyIvPjxzdG9wIG9mZnNldD0iLjQ4IiBzdG9wLWNvbG9yPSIjZWVlZWU5Ii8+PHN0b3Agb2Zmc2V0PSIuODMiIHN0b3AtY29sb3I9IiNkY2UwZDQiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiNiN2MwYWMiLz4NCiAgICA8L3JhZGlhbEdyYWRpZW50Pg0KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iYW50ZW5uYSIgeDE9IjQ2MSIgeTE9IjE1NyIgeDI9IjUwNiIgeTI9IjMxMiIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPg0KICAgICAgPHN0b3Agc3RvcC1jb2xvcj0iI2ZmZmVmNyIvPjxzdG9wIG9mZnNldD0iLjYiIHN0b3AtY29sb3I9IiNlZWVlZTkiLz48c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiNiYWMzYjAiLz4NCiAgICA8L2xpbmVhckdyYWRpZW50Pg0KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iZXllcyIgeDE9IjI4MCIgeTE9IjQyMCIgeDI9IjU1OCIgeTI9IjYxMCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPg0KICAgICAgPHN0b3Agc3RvcC1jb2xvcj0iIzQ2NTQ0MyIvPjxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iIzY4NzI2NyIvPg0KICAgIDwvbGluZWFyR3JhZGllbnQ+DQogICAgPGxpbmVhckdyYWRpZW50IGlkPSJyaW0iIHgxPSIzMTEiIHkxPSIyOTUiIHgyPSI3OTYiIHkyPSI4NzgiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4NCiAgICAgIDxzdG9wIHN0b3AtY29sb3I9IiNmZmYiIHN0b3Atb3BhY2l0eT0iLjg1Ii8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjZmZmIiBzdG9wLW9wYWNpdHk9Ii4wNCIvPg0KICAgIDwvbGluZWFyR3JhZGllbnQ+DQogICAgPGZpbHRlciBpZD0icm9ib3Qtc2hhZG93IiB4PSItMzAlIiB5PSItMzAlIiB3aWR0aD0iMTcwJSIgaGVpZ2h0PSIxODAlIj4NCiAgICAgIDxmZURyb3BTaGFkb3cgZHg9IjgiIGR5PSIyNyIgc3RkRGV2aWF0aW9uPSIyMiIgZmxvb2QtY29sb3I9IiMyNDMzMWYiIGZsb29kLW9wYWNpdHk9Ii4yNSIvPg0KICAgIDwvZmlsdGVyPg0KICA8L2RlZnM+DQogIDxyZWN0IHdpZHRoPSIxMDI0IiBoZWlnaHQ9IjEwMjQiIGZpbGw9InVybCgjYmFja2dyb3VuZCkiLz4NCiAgPCEtLSBLZWVwIHRoZSBjb21wYWN0IHJvdW5kZWQtc3F1YXJlIHNoZWxsLCBzaW5nbGUgYW50ZW5uYSwgYW5kIHR3byB1cHJpZ2h0IGV5ZXMuIC0tPg0KICA8ZyB0cmFuc2Zvcm09InJvdGF0ZSg4IDUxMiA1NDApIiBmaWx0ZXI9InVybCgjcm9ib3Qtc2hhZG93KSI+DQogICAgPHJlY3QgeD0iNDQ4IiB5PSIyMDEiIHdpZHRoPSI0NyIgaGVpZ2h0PSIxMjQiIHJ4PSIyMy41IiBmaWxsPSJ1cmwoI2FudGVubmEpIi8+DQogICAgPGNpcmNsZSBjeD0iNDcxLjUiIGN5PSIxODgiIHI9IjQyIiBmaWxsPSJ1cmwoI2FudGVubmEpIi8+DQogICAgPHJlY3QgeD0iMTU1IiB5PSIzMTQiIHdpZHRoPSI3MjUiIGhlaWdodD0iNjA0IiByeD0iMTU1IiBmaWxsPSJ1cmwoI3NoZWxsLXNpZGUpIi8+DQogICAgPHJlY3QgeD0iMTE2IiB5PSIyOTIiIHdpZHRoPSI3MjAiIGhlaWdodD0iNjA0IiByeD0iMTU0IiBmaWxsPSJ1cmwoI3NoZWxsKSIvPg0KICAgIDxyZWN0IHg9IjEyMCIgeT0iMjk2IiB3aWR0aD0iNzEyIiBoZWlnaHQ9IjU5NiIgcng9IjE1MCIgc3Ryb2tlPSJ1cmwoI3JpbSkiIHN0cm9rZS13aWR0aD0iOCIvPg0KICAgIDwhLS0gU2hpZnQgdGhlIG9yaWdpbmFsIGV5ZXMgdXAgYW5kIGxlZnQgaW5zdGVhZCBvZiBjaGFuZ2luZyB0aGUgY2hhcmFjdGVyLiAtLT4NCiAgICA8cmVjdCB4PSIyNTkiIHk9IjQzMCIgd2lkdGg9Ijk5IiBoZWlnaHQ9IjE1OCIgcng9IjQ5LjUiIGZpbGw9IiNmZmYiIGZpbGwtb3BhY2l0eT0iLjYiLz4NCiAgICA8cmVjdCB4PSIyNTkiIHk9IjQyNSIgd2lkdGg9Ijk5IiBoZWlnaHQ9IjE1OCIgcng9IjQ5LjUiIGZpbGw9InVybCgjZXllcykiLz4NCiAgICA8cmVjdCB4PSI0NjkiIHk9IjQzMCIgd2lkdGg9IjEwOCIgaGVpZ2h0PSIxNjIiIHJ4PSI1NCIgZmlsbD0iI2ZmZiIgZmlsbC1vcGFjaXR5PSIuNiIvPg0KICAgIDxyZWN0IHg9IjQ2OSIgeT0iNDI1IiB3aWR0aD0iMTA4IiBoZWlnaHQ9IjE2MiIgcng9IjU0IiBmaWxsPSJ1cmwoI2V5ZXMpIi8+DQogIDwvZz4NCjwvc3ZnPg0K" alt="" width="32" height="32"><span class="wbs-about-name" id="wbs-about-name">' + WBS_BRAND + '</span></span><span class="wbs-about-ver" id="wbs-about-ver">' + esc('') + '</span></div>' +
          '<div class="wbs-about-desc">多账号备份 自动化任务 会话同步 存储占用 资源分配同步 账号与配置存储本机 不上传任何账号数据</div>' +
          '<div class="wbs-about-support">' +
            '<span class="wbs-about-support-text" title="如果 ' + escAttr(WBS_BRAND) + ' 对你有帮助 欢迎在 GitHub 点个 Star 你的支持会让这个小项目持续更新 ">如果 ' + esc(WBS_BRAND) + ' 对你有帮助 欢迎在 GitHub 点个 Star 你的支持会让这个小项目持续更新 </span>' +
            '<a class="wbs-about-feedback" id="wbs-about-issues" href="https://github.com/seekxu/workdaddy/issues" target="_blank" rel="noopener" title="去 GitHub Issues 反馈问题">' +
              '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>' +
              '<span>问题反馈</span>' +
            '</a>' +
            '<a class="wbs-about-ghbtn" id="wbs-about-repo" href="https://github.com/seekxu/workdaddy" target="_blank" rel="noopener" aria-label="在 GitHub 上给 ' + escAttr(WBS_BRAND) + ' 点 Star" title="在 GitHub 上给 ' + escAttr(WBS_BRAND) + ' 点 Star">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M12 .3a12 12 0 0 0-3.79 23.39c.6.11.82-.26.82-.58v-2.03c-3.34.73-4.04-1.61-4.04-1.61-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5 1 .1-.78.42-1.31.76-1.61-2.66-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.13-.3-.54-1.52.11-3.18 0 0 1.01-.32 3.3 1.23a11.5 11.5 0 0 1 6.01 0c2.29-1.55 3.3-1.23 3.3-1.23.65 1.66.24 2.88.12 3.18.77.84 1.23 1.91 1.23 3.22 0 4.61-2.81 5.62-5.49 5.92.43.37.82 1.1.82 2.22v3.29c0 .32.22.7.83.58A12 12 0 0 0 12 .3z"/></svg>' +
            '</a>' +
          '</div>' +
        '</div>' +
        '<div class="wbs-pcard wbs-settings-card wbs-language-card">' +
          '<div class="wbs-settings-row">' +
            '<span class="wbs-pcard-title">语言</span>' +
            '<div class="wbs-theme-seg wbs-lang-seg" role="group" aria-label="设置语言" data-wbs-i18n-skip="1">' +
              '<button type="button" class="wbs-sess-seg-btn" data-wbs-lang="zh" aria-pressed="false">中文</button>' +
              '<button type="button" class="wbs-sess-seg-btn" data-wbs-lang="en" aria-pressed="false">English</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        (WBS_PLATFORM === 'win32' && CAPS.softwareRendering === true ?
          '<div class="wbs-pcard wbs-settings-card wbs-rendering-card">' +
            '<div class="wbs-settings-row"><label class="wbs-pcard-title" for="wbs-software-rendering">软件渲染 闪屏兼容</label>' +
              '<label class="wbs-switch wbs-telemetry-switch"><input type="checkbox" id="wbs-software-rendering" aria-label="软件渲染 闪屏兼容" aria-describedby="wbs-rendering-help" disabled><span class="wbs-switch-slider"></span></label>' +
            '</div>' +
            '<div class="wbs-pcard-sub" id="wbs-rendering-help">关闭硬件加速并使用软件渲染 可能降低性能 保存后请完全退出 ' + esc(CAPS.clientName || 'WorkBuddy AI') + ' 再通过 ' + esc(WBS_BRAND) + ' 启动 关闭此开关可恢复默认</div>' +
            '<div class="wbs-pcard-sub" id="wbs-rendering-status" role="status" aria-live="polite">正在读取设置</div>' +
          '</div>' : '') +
        (WBS_PLATFORM === 'win32' ?
          '<div class="wbs-pcard wbs-settings-card wbs-throttling-card">' +
            '<div class="wbs-settings-row"><label class="wbs-pcard-title" for="wbs-background-throttling">后台保持活跃</label>' +
              '<label class="wbs-switch wbs-telemetry-switch"><input type="checkbox" id="wbs-background-throttling" aria-label="后台保持活跃" aria-describedby="wbs-throttling-help" disabled><span class="wbs-switch-slider"></span></label>' +
            '</div>' +
            '<div class="wbs-pcard-sub" id="wbs-throttling-help">窗口隐藏或屏幕熄灭时仍保持定时器和页面活跃 可能增加耗电 关闭此开关可恢复默认</div>' +
            '<div class="wbs-pcard-sub" id="wbs-throttling-status" role="status" aria-live="polite">正在读取设置</div>' +
          '</div>' : '') +
        (WDD_STANDALONE ? '' :
        '<div class="wbs-pcard wbs-monitor-log-card" id="wbs-monitor-log-card"' + (hiddenToolsUnlocked ? '' : ' style="display:none"') + '>' +
          '<div class="wbs-telemetry-head">' +
            '<div class="wbs-telemetry-label"><span class="wbs-pcard-title">会话监听日志</span><span class="wbs-pcard-sub">仅保存在当前页面内存</span></div>' +
          '</div>' +
          '<div class="wbs-monitor-log-inline" id="wbs-monitor-log-inline">' +
            '<div class="wbs-monitor-log-session-list" aria-label="进行中的会话"></div>' +
            '<div class="wbs-monitor-log-list" role="log" aria-live="polite">暂无进行中的会话</div>' +
          '</div>' +
        '</div>') +
        '';

      // 回拉 /api/about 填充信息（失败时保留硬编码占位）
      var ver = aboutPane.querySelector('#wbs-about-ver');
      var initialVersion = WBS_VERSION && WBS_VERSION.indexOf('__WBS_') !== 0 ? WBS_VERSION : '';
      if (ver && initialVersion) ver.textContent = 'v' + initialVersion;
      api('/api/about').then(function (d) {
        if (!d || !d.ok) return;
        var el;
        el = aboutPane.querySelector('#wbs-about-name');
        // /api/about 的 name 是安装目录名（WorkDaddy），只用于内部路径；UI 统一展示项目品牌。
        if (el) el.textContent = WBS_BRAND;
        el = aboutPane.querySelector('#wbs-about-ver');
        // 运行中的 daemon 注入版本是第一事实来源；旧 app 壳里的 package.json 可能滞后。
        var runtimeVersion = WBS_VERSION && WBS_VERSION.indexOf('__WBS_') !== 0 ? WBS_VERSION : d.version;
        if (el && runtimeVersion) el.textContent = 'v' + runtimeVersion;
        var repo = aboutPane.querySelector('#wbs-about-repo');
        if (repo && d.repository) repo.href = d.repository;
        var issues = aboutPane.querySelector('#wbs-about-issues');
        if (issues && d.repository) issues.href = d.repository.replace(/\/$/, '') + '/issues';
      }).catch(function () {});
      // 上次更新在重启途中被打断（页面重载/客户端重启）：服务身份已变就补一次完成态。
      resumePendingUpdateCheck();
      // 语言切换 Segmented 控件：随关于页构建，与主题/会话页分段外观一致
      var langSeg = aboutPane.querySelector('.wbs-lang-seg');
      if (langSeg) {
        function syncLangSeg(lang) {
          var btns = langSeg.querySelectorAll('.wbs-sess-seg-btn');
          for (var bi = 0; bi < btns.length; bi++) {
            var active = btns[bi].getAttribute('data-wbs-lang') === lang;
            btns[bi].classList.toggle('active', active);
            btns[bi].setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        }
        syncLangSeg(WBS_LANGUAGE);
        langSeg.addEventListener('click', function (ev) {
          var btn = ev.target && ev.target.closest ? ev.target.closest('.wbs-sess-seg-btn') : null;
          if (!btn || !langSeg.contains(btn)) return;
          var next = btn.getAttribute('data-wbs-lang');
          if (next !== 'zh' && next !== 'en') return;
          setLanguage(next);
          syncLangSeg(next);
          toast('语言设置已更新', false, root);
        });
      }
      wireClientLaunchSettings();
      var updateCheckBtn = aboutPane.querySelector('#wbs-update-check-btn');
      if (updateCheckBtn) updateCheckBtn.addEventListener('click', function () { checkForUpdate(true); });
      var updateManualBtn = aboutPane.querySelector('#wbs-update-manual-btn');
      if (updateManualBtn) updateManualBtn.addEventListener('click', openUpdateReleasePage);
      // 打开关于页不再强制打上游：daemon 侧有 6 小时缓存，面板反复开关只复用结果。
      // 只有用户主动点「检查更新」才 force=1。
      checkForUpdate(false);
    }

    // 电脑页存储占用卡：顶部展示当前程序占用与四类构成，点击管理打开弹窗清理三类内容。
    // 统计全部来自后台缓存接口，不在 UI 线程做递归扫描。
    function wireStorageUsage() {
      var host = typeof pcPane !== 'undefined' ? pcPane : null;
      if (!host) return;
      var card = host.querySelector('#wbs-storage-card');
      if (!card) return;
      var refreshBtn = card.querySelector('#wbs-storage-refresh');
      var totalEl = card.querySelector('#wbs-storage-total');
      var breakdownEl = card.querySelector('#wbs-storage-breakdown');
      var segTemp = card.querySelector('#wbs-storage-seg-temp');
      var segLogs = card.querySelector('#wbs-storage-seg-logs');
      var segBackups = card.querySelector('#wbs-storage-seg-backups');
      var segClient = card.querySelector('#wbs-storage-seg-client');
      var statusEl = card.querySelector('#wbs-storage-status');
      var splitEl = card.querySelector('#wbs-storage-split');
      var diskEl = card.querySelector('#wbs-storage-disk');
      var autoLogs = card.querySelector('#wbs-storage-auto-logs');
      var autoBackups = card.querySelector('#wbs-storage-auto-backups');
      var autoSaving = false;
      var clientStatus = card.querySelector('#wbs-storage-client-status');
      var clientDetail = card.querySelector('#wbs-storage-client-detail');
      var clientVal = card.querySelector('#wbs-storage-client-val');
      var clientRetry = card.querySelector('#wbs-storage-client-retry');
      var gotoBtn = card.querySelector('#wbs-storage-goto-sessions');
      var openClientDirBtn = card.querySelector('#wbs-storage-open-client-dir');
      var pollTimer = null;
      var autoTimer = null;
      var refreshBusy = false;
      var calculating = false;
      var disposed = false;
      var lastData = null;
      var lastError = '';
      // 客户端数据行状态：scanning/ok/error，用显式状态判断重试入口 不再依赖文案正则
      var clientState = 'scanning';
      var AUTO_REFRESH_MS = 30000;
      // 三类可清理项直接以主行呈现在存储卡内 清理按钮就地打开确认框
      var CLEAN_ROWS = [
        { kind: 'temp', category: 'clientTemp' },
        { kind: 'logs', category: 'logs' },
        { kind: 'backups', category: 'backups' },
      ];
      var rowRefs = {};
      CLEAN_ROWS.forEach(function (row) {
        rowRefs[row.kind] = {
          row: card.querySelector('#wbs-storage-row-' + row.kind),
          sub: card.querySelector('#wbs-storage-row-' + row.kind + '-sub'),
          val: card.querySelector('#wbs-storage-row-' + row.kind + '-val'),
          clean: card.querySelector('#wbs-storage-row-' + row.kind + '-clean'),
          retry: card.querySelector('#wbs-storage-row-' + row.kind + '-retry'),
        };
      });
      function size(bytes) {
        var n = Math.max(0, Number(bytes) || 0);
        if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
        return (n / 1048576).toFixed(1) + ' MB';
      }
      function entrySize(bytes) {
        var n = Math.max(0, Number(bytes) || 0);
        if (n >= 1048576) return size(n);
        if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
        return n + ' B';
      }
      function setText(el, text) { if (el) el.textContent = text; }
      function showRetry(el, visible) {
        if (!el) return;
        el.style.display = visible ? '' : 'none';
        el.disabled = false;
      }
      function setRefreshBusy(busy) {
        refreshBusy = !!busy;
        if (!refreshBtn) return;
        refreshBtn.disabled = refreshBusy;
        refreshBtn.className = 'wbs-storage-refresh' + (refreshBusy ? ' is-busy' : '');
      }
      function pageActive() {
        if (typeof document !== 'undefined' && document && document.hidden) return false;
        if (typeof state !== 'undefined' && state && state.open === false) return false;
        if (host && host.classList && typeof host.classList.contains === 'function' && !host.classList.contains('active')) return false;
        return true;
      }
      function setStatus(text) {
        if (!statusEl) return;
        statusEl.textContent = text || '';
        statusEl.style.display = text ? '' : 'none';
      }
      // 上次清理摘要只展示时间 数量与体积 与后端持久化字段一致
      function lastResultText(last) {
        if (!last || !last.at) return '';
        var text = '上次清理 ' + wbsFormatListTime(last.at) + ' 释放 ' + size(last.removedBytes);
        if (Number(last.skipped) > 0) text += ' 跳过 ' + Number(last.skipped) + ' 个';
        if (Number(last.retainedRecovery) > 0) text += ' 保留 ' + Number(last.retainedRecovery) + ' 份待恢复备份';
        return ' ' + wbsCleanupTr(text);
      }
      function categoryBytes(categories) {
        var temp = categories.clientTemp || {};
        var tempSupported = temp.supported !== false;
        var values = {
          tempSupported: tempSupported,
          temp: tempSupported ? Math.max(0, Number(temp.bytes) || 0) : 0,
          logs: Math.max(0, Number((categories.logs || {}).bytes) || 0),
          backups: Math.max(0, Number((categories.backups || {}).bytes) || 0),
          client: Math.max(0, Number((categories.clientData || {}).bytes) || 0),
        };
        values.total = values.temp + values.logs + values.backups + values.client;
        return values;
      }
      function renderDisk(disk) {
        if (!diskEl) return;
        var total = Math.max(0, Number(disk && disk.totalBytes) || 0);
        var free = Math.min(total, Math.max(0, Number(disk && disk.freeBytes) || 0));
        var usedPct = total > 0 ? Math.round((total - free) / total * 100) : 0;
        setText(diskEl, total > 0 ? wbsCleanupTr('磁盘剩余 ' + size(free) + ' 共 ' + size(total) + ' 已用 ' + usedPct + '%') : '');
      }
      function renderAutoCleanup(auto) {
        if (!autoLogs || !autoBackups || autoSaving) return;
        autoLogs.checked = !!(auto && auto.logs);
        autoBackups.checked = !!(auto && auto.backups);
        autoLogs.disabled = false;
        autoBackups.disabled = false;
      }
      function saveAutoCleanup() {
        if (autoSaving || !autoLogs || !autoBackups) return;
        autoSaving = true;
        autoLogs.disabled = true;
        autoBackups.disabled = true;
        var payload = { logs: !!autoLogs.checked, backups: !!autoBackups.checked };
        api('/api/storage/auto-cleanup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(function (result) {
          autoSaving = false;
          renderAutoCleanup(result && (result.autoCleanup || result));
        }).catch(function (error) {
          autoSaving = false;
          renderAutoCleanup(lastData && lastData.autoCleanup);
          toast((error && error.message) || wbsCleanupTr('保存自动清理设置失败'), true, root);
        });
      }
      function renderSplit(values) {
        if (!splitEl) return;
        var managed = Math.max(0, (Number(values.temp) || 0) + (Number(values.logs) || 0) + (Number(values.backups) || 0));
        var client = Math.max(0, Number(values.client) || 0);
        setText(splitEl, values.total > 0
          ? wbsCleanupTr('WorkDaddy 管理数据 ' + size(managed) + ' 官方客户端 ' + size(client))
          : '');
      }
      function renderClientData(data) {
        if (!clientStatus) return;
        if (calculating) {
          clientState = 'scanning';
          clientStatus.textContent = '';
          setText(clientDetail, '');
          setText(clientVal, wbsCleanupTr('计算中'));
          showRetry(clientRetry, false);
          return;
        }
        if (!data || (data.scanning && !data.updatedAt)) {
          clientState = 'scanning';
          clientStatus.textContent = '';
          setText(clientDetail, '');
          setText(clientVal, wbsCleanupTr('计算中'));
          showRetry(clientRetry, false);
          return;
        }
        if (data.error) {
          clientState = 'error';
          clientStatus.textContent = wbsCleanupTr('统计失败 请重新刷新');
          setText(clientDetail, '');
          setText(clientVal, wbsCleanupTr('统计失败'));
          showRetry(clientRetry, true);
          return;
        }
        clientState = 'ok';
        clientStatus.textContent = wbsCleanupTr('只读统计');
        setText(clientVal, size(data.bytes));
        var transcripts = data.transcripts || {};
        var ancillary = data.ancillary || {};
        var detailText = wbsCleanupTr('会话转录 ' + size(transcripts.bytes) + ' 客户端程序与缓存 ' + size(ancillary.bytes));
        var topEntries = Array.isArray(data.topEntries) ? data.topEntries : [];
        if (clientDetail) {
          clientDetail.textContent = detailText;
          clientDetail.title = topEntries.length
            ? wbsCleanupTr('主要占用 ') + topEntries.slice(0, 4).map(function (item) {
              return String(item.name || '') + ' ' + size(item.bytes);
            }).join(' ')
            : '';
        }
        showRetry(clientRetry, false);
      }
      function hideBreakdown() {
        if (breakdownEl) breakdownEl.style.display = 'none';
      }
      function setBreakdownSeg(el, bytes, sum) {
        if (!el) return;
        var pct = sum > 0 ? Math.max(0, Math.min(100, bytes / sum * 100)) : 0;
        el.style.width = pct.toFixed(2) + '%';
      }
      // 四类构成堆叠条以当前程序占用合计为分母
      function renderBreakdown(values) {
        if (!breakdownEl) return;
        if (!(values.total > 0)) { hideBreakdown(); return; }
        breakdownEl.style.display = '';
        setBreakdownSeg(segTemp, values.temp, values.total);
        setBreakdownSeg(segLogs, values.logs, values.total);
        setBreakdownSeg(segBackups, values.backups, values.total);
        setBreakdownSeg(segClient, values.client, values.total);
      }
      function renderCalculating() {
        setText(totalEl, wbsCleanupTr('计算中'));
        hideBreakdown();
        setStatus('');
        renderClientData(lastData && lastData.categories && lastData.categories.clientData);
        renderRows();
      }
      function renderOverview(data, silent) {
        lastData = data;
        lastError = '';
        var categories = data && data.categories || {};
        if (data && data.refreshing) {
          // 刷新期间合计与四个项目统一显示计算中 完成后一次性恢复数值
          calculating = true;
          renderCalculating();
          schedulePoll(silent);
          return;
        }
        calculating = false;
        var values = categoryBytes(categories);
        renderClientData(categories.clientData);
        renderSplit(values);
        renderDisk(data && data.disk);
        renderAutoCleanup(data && data.autoCleanup);
        setText(totalEl, size(values.total));
        renderBreakdown(values);
        setStatus('');
        if (refreshBusy) setRefreshBusy(false);
        renderRows();
      }
      function failClientScan() {
        if (clientState !== 'scanning') return;
        clientState = 'error';
        if (clientStatus) clientStatus.textContent = wbsCleanupTr('统计失败 请重新刷新');
        setText(clientDetail, '');
        setText(clientVal, wbsCleanupTr('统计失败'));
        showRetry(clientRetry, true);
      }
      function renderFailure(message, category) {
        calculating = false;
        lastError = message || wbsCleanupTr('统计失败 请重新刷新');
        if (refreshBusy) setRefreshBusy(false);
        // 客户端数据单项重试或整体刷新失败时都要恢复错误文案与重试入口
        if (!category || category === 'clientData') failClientScan();
        if (lastData) {
          // 已有上次结果时保留数字 只提示本次刷新失败
          setStatus(lastError);
          renderRows();
          return;
        }
        setText(totalEl, wbsCleanupTr('统计失败'));
        hideBreakdown();
        setStatus(lastError);
        renderRowsFailure();
      }
      function schedulePoll(silent) {
        if (disposed || pollTimer || typeof setTimeout !== 'function') return;
        pollTimer = setTimeout(function () {
          pollTimer = null;
          load(false, undefined, silent);
        }, 400);
      }
      function load(refresh, category, silent) {
        if (disposed) return;
        var query = refresh ? '?refresh=1' : '';
        if (category) query += (query ? '&' : '?') + 'category=' + encodeURIComponent(category);
        api('/api/storage/overview' + query).then(function (data) {
          if (disposed) return;
          if (!data || data.ok === false) throw new Error((data && data.error) || '读取存储占用失败 请重试');
          renderOverview(data, silent);
        }).catch(function (error) {
          if (disposed) return;
          renderFailure((error && error.message) || '', category);
        });
      }
      // 三类可清理项以主行常驻存储卡：名称、摘要、占用与就地清理按钮
      function renderCategoryRow(row, data, unsupported) {
        var r = rowRefs[row.kind];
        if (!r) return;
        if (unsupported) {
          if (r.row) r.row.style.display = 'none';
          if (r.clean) r.clean.disabled = true;
          showRetry(r.retry, false);
          return;
        }
        if (r.row) r.row.style.display = '';
        if (calculating || !data || (data.scanning && !data.updatedAt)) {
          setText(r.val, wbsCleanupTr('计算中'));
          setText(r.sub, '');
          if (r.clean) r.clean.disabled = true;
          showRetry(r.retry, false);
          return;
        }
        if (data.error && !data.updatedAt) {
          setText(r.val, wbsCleanupTr('统计失败'));
          setText(r.sub, '');
          if (r.clean) r.clean.disabled = true;
          showRetry(r.retry, true);
          return;
        }
        setText(r.val, size(data.bytes));
        var cleanableBytes = Number(data.cleanableBytes) || 0;
        var cleanableCount = Number(data.cleanableCount) || 0;
        var totalFiles = Number(data.files) || 0;
        var line = wbsCleanupTr('可清理 ' + size(cleanableBytes) + ' 共 ' + cleanableCount + ' 项');
        if (totalFiles > 0) line += wbsCleanupTr(' 总计 ' + totalFiles + ' 个文件');
        if (row.kind === 'temp') {
          var protectedBytes = Number(data.protectedBytes) || 0;
          var recentBytes = Number(data.recentBytes) || 0;
          if (protectedBytes > 0) line += wbsCleanupTr(' 保留客户端更新缓存 ' + size(protectedBytes));
          if (recentBytes > 0) line += wbsCleanupTr(' 未满 ' + (Number(data.retentionDays) || 7) + ' 天保留 ' + size(recentBytes));
          if (data.incomplete) line += wbsCleanupTr(' 统计不完整 无法读取的项目将保留');
          if (data.pending) line += wbsCleanupTr(' 已安排下次启动清理');
          var last = data.lastResult;
          if (last) {
            line += wbsCleanupTr(' 上次清理 释放 ' + size(last.removedBytes));
            if (Number(last.skippedEntries) > 0) line += wbsCleanupTr(' 跳过 ' + Number(last.skippedEntries) + ' 个');
          }
        } else if (row.kind === 'backups') {
          var retainedParts = [];
          var poolBytes = Number(data.pool && data.pool.bytes) || 0;
          var modelBytes = Number(data.models && data.models.bytes) || 0;
          var recoveryBytes = Number(data.sync && data.sync.recoveryBytes) || 0;
          if (poolBytes > 0) retainedParts.push('恢复备份 ' + size(poolBytes) + ' 保留');
          if (recoveryBytes > 0) retainedParts.push('待恢复同步备份 ' + size(recoveryBytes) + ' 保留');
          if (modelBytes > 0) retainedParts.push('模型 ' + size(modelBytes) + ' 保留');
          if (retainedParts.length) line += ' ' + wbsCleanupTr(retainedParts.join(' '));
          line += lastResultText(data.lastResult);
        } else {
          line += lastResultText(data.lastResult);
        }
        setText(r.sub, line);
        var hasCleanable = cleanableCount > 0 || cleanableBytes > 0;
        if (r.clean) {
          r.clean.disabled = !hasCleanable;
          r.clean.title = hasCleanable ? '' : wbsCleanupTr('暂无可清理项');
        }
        showRetry(r.retry, false);
      }
      function renderRows() {
        var categories = lastData && lastData.categories || null;
        CLEAN_ROWS.forEach(function (row) {
          var r = rowRefs[row.kind];
          if (!r) return;
          if (!categories) {
            setText(r.val, wbsCleanupTr('计算中'));
            setText(r.sub, '');
            if (r.clean) r.clean.disabled = true;
            showRetry(r.retry, false);
            return;
          }
          var data = categories[row.category];
          renderCategoryRow(row, data, row.kind === 'temp' && !!data && data.supported === false);
        });
      }
      function renderRowsFailure() {
        CLEAN_ROWS.forEach(function (row) {
          var r = rowRefs[row.kind];
          if (!r) return;
          if (row.kind === 'temp') {
            var tempData = lastData && lastData.categories && lastData.categories.clientTemp;
            if (tempData && tempData.supported === false) {
              if (r.row) r.row.style.display = 'none';
              return;
            }
          }
          if (r.row) r.row.style.display = '';
          setText(r.val, wbsCleanupTr('统计失败'));
          setText(r.sub, '');
          if (r.clean) r.clean.disabled = true;
          showRetry(r.retry, true);
        });
      }
      // 三行清理与重试按钮在卡内直接绑定 openStorageConfirm 不再弹出管理弹窗
      function openStorageConfirm(kind, button) {
        if (!button || button.disabled) return;
        var endpoint = kind === 'logs' ? '/api/storage/logs/cleanup'
          : kind === 'backups' ? '/api/storage/backups/cleanup'
          : '/api/storage/client-temp/cleanup';
        var label = kind === 'logs' ? '清理日志' : kind === 'backups' ? '清理旧备份' : '清理临时文件';
        var emptyText = kind === 'logs' ? '没有可清理的日志'
          : kind === 'backups' ? '没有可清理的旧备份 共享池备份和模型备份保留不清理'
          : '没有可清理的临时项目';
        var itemPrefix = kind === 'logs' ? '日志文件 ' : kind === 'backups' ? '旧备份 ' : '临时项目 ';
        var failText = kind === 'logs' ? '清理日志失败 请重试'
          : kind === 'backups' ? '清理旧备份失败 请重试' : '清理临时文件失败 请重试';
        // 行内按钮常态文案为「清理」 结束后沿用点击前文案 避免覆盖英文环境译文
        var original = (button.textContent || '').trim() || wbsCleanupTr('清理');
        function payload(confirm) {
          var body = confirm ? { confirm: true } : { preview: true };
          if (kind === 'backups') { body.keepCount = 1; body.maxAgeDays = 30; }
          return JSON.stringify(body);
        }
        button.disabled = true;
        button.textContent = wbsCleanupTr('核对中');
        api(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload(false) }).then(function (result) {
          button.textContent = original;
          var items = Array.isArray(result && result.items) ? result.items : [];
          var count = Number(result && result.cleanableCount) || items.length;
          var bytes = Number(result && result.cleanableBytes) || 0;
          if (!count && !bytes) {
            button.disabled = false;
            toast(wbsCleanupTr(emptyText), false, root);
            return;
          }
          var shown = items.slice(0, 100);
          var list = shown.map(function (item, index) {
            var goodSize = entrySize(item && item.bytes || 0);
            var modified = wbsFormatListTime(item && item.modifiedAt);
            var sub = goodSize + (modified ? ' ' + wbsCleanupTr('修改于') + ' ' + modified : '');
            return {
              title: wbsCleanupTr(itemPrefix + (index + 1)),
              sub: sub,
            };
          });
          var lines;
          if (kind === 'logs') {
            lines = [wbsCleanupTr('清空当前日志并清理旧轮转日志和过期更新日志'), wbsCleanupTr('本次可清理 ' + count + ' 项 共 ' + size(bytes))];
          } else if (kind === 'backups') {
            lines = [wbsCleanupTr('保留待恢复的备份和最近一份同步备份 其余已结束或超过 30 天的旧备份会被清理'), wbsCleanupTr('本次可清理 ' + count + ' 项 共 ' + size(bytes))];
          } else {
            lines = [
              wbsCleanupTr('仅清理 7 天未修改的临时项目 保留近期文件和更新缓存'),
              wbsCleanupTr('正在使用的项目会跳过 其余清理后不可恢复'),
              wbsCleanupTr('本次可清理 ' + count + ' 项 共 ' + size(bytes)),
            ];
          }
          wbsConfirm({
            title: wbsCleanupTr(label),
            lines: lines,
            list: list,
            listMore: count > shown.length ? wbsCleanupTr('仅列出前 ' + shown.length + ' 个 共 ' + count + ' 个') : '',
            okText: wbsCleanupTr('清理'),
            onCancel: function () { button.disabled = false; button.textContent = original; },
            onConfirm: function () {
              button.disabled = true;
              button.textContent = wbsCleanupTr('清理中');
              return api(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload(true) }).then(function (done) {
                var removed = Number(done && done.removed) || 0;
                var freed = size(done && done.removedBytes);
                var skipped = Number(done && done.skipped) || 0;
                var suffix = skipped > 0 ? ' 跳过 ' + skipped + ' 个' : '';
                var noun = kind === 'logs' ? '个日志文件' : kind === 'backups' ? '个旧备份' : '个临时项目';
                toast(wbsCleanupTr('已清理 ' + removed + ' ' + noun + ' 释放 ' + freed + suffix), false, root);
                button.disabled = false;
                button.textContent = original;
                load(true);
              }).catch(function (error) {
                button.disabled = false;
                button.textContent = original;
                toast((error && error.message) || wbsCleanupTr(failText), true, root);
              });
            },
          });
        }).catch(function (error) {
          button.disabled = false;
          button.textContent = original;
          toast('读取清理清单失败 ' + ((error && error.message) || error), true, root);
        });
      }
      CLEAN_ROWS.forEach(function (row) {
        var r = rowRefs[row.kind];
        if (r && r.clean) r.clean.addEventListener('click', function () {
          openStorageConfirm(row.kind, r.clean);
        });
        if (r && r.retry) r.retry.addEventListener('click', function () {
          showRetry(r.retry, false);
          load(true, row.category);
        });
      });
      if (autoLogs) autoLogs.addEventListener('change', saveAutoCleanup);
      if (autoBackups) autoBackups.addEventListener('change', saveAutoCleanup);
      if (refreshBtn) refreshBtn.addEventListener('click', function () {
        if (disposed || refreshBusy) return;
        setRefreshBusy(true);
        calculating = true;
        renderCalculating();
        load(true);
      });
      if (clientRetry) clientRetry.addEventListener('click', function () {
        showRetry(clientRetry, false);
        clientState = 'scanning';
        if (clientStatus) clientStatus.textContent = '';
        setText(clientDetail, '');
        setText(clientVal, wbsCleanupTr('计算中'));
        load(true, 'clientData');
      });
      if (gotoBtn) gotoBtn.addEventListener('click', function () {
        if (typeof switchTab === 'function') switchTab('sessions');
      });
      if (openClientDirBtn) openClientDirBtn.addEventListener('click', function () {
        api('/api/storage/open-client-dir', { method: 'POST' }).then(function (result) {
          if (!result || result.ok === false) throw new Error((result && result.error) || '无法打开客户端数据目录');
        }).catch(function (error) {
          toast((error && error.message) || wbsCleanupTr('无法打开客户端数据目录'), true, root);
        });
      });
      registerDisposer(function () {
        disposed = true;
        if (pollTimer && typeof clearTimeout === 'function') { clearTimeout(pollTimer); pollTimer = null; }
        if (autoTimer && typeof clearInterval === 'function') { clearInterval(autoTimer); autoTimer = null; }
      });
      load(false);
      // 默认自动刷新：电脑页可见时静默重新统计，切走页签或面板收起时跳过
      if (typeof setInterval === 'function') {
        autoTimer = setInterval(function () {
          if (disposed || !pageActive()) return;
          if (pollTimer || refreshBusy) return;
          // 自动刷新只读取缓存概览 过期由服务端后台静默重扫 避免每 30 秒强制全盘扫描
          load(false, undefined, true);
        }, AUTO_REFRESH_MS);
      }
    }

    function wireClientLaunchSettings() {
      var controls = [];
      var renderingToggle = aboutPane.querySelector('#wbs-software-rendering');
      var renderingStatus = aboutPane.querySelector('#wbs-rendering-status');
      if (renderingToggle && renderingStatus) {
        controls.push({ toggle: renderingToggle, status: renderingStatus, field: 'softwareRendering', supportedField: 'softwareRenderingSupported', saved: false });
      }
      var throttlingToggle = aboutPane.querySelector('#wbs-background-throttling');
      var throttlingStatus = aboutPane.querySelector('#wbs-throttling-status');
      if (throttlingToggle && throttlingStatus) {
        controls.push({ toggle: throttlingToggle, status: throttlingStatus, field: 'backgroundThrottling', supportedField: 'backgroundThrottlingSupported', saved: false });
      }
      if (!controls.length) return;
      function applySettings(data) {
        controls.forEach(function (control) {
          control.saved = data && data[control.field] === true;
          control.toggle.checked = control.saved;
          control.toggle.disabled = !data || data[control.supportedField] !== true;
          control.status.textContent = '';
        });
      }
      api('/api/client-launch-settings').then(applySettings).catch(function () {
        controls.forEach(function (control) { control.status.textContent = '设置读取失败 请重新打开面板'; });
      });
      controls.forEach(function (control) {
        control.toggle.addEventListener('change', function () {
          var next = control.toggle.checked;
          control.toggle.disabled = true;
          control.status.textContent = '保存中';
          var body = {};
          body[control.field] = next;
          api('/api/client-launch-settings', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }).then(function (data) {
            applySettings(data);
            control.status.textContent = '已保存 下次通过 ' + WBS_BRAND + ' 启动时生效';
          }).catch(function () {
            control.toggle.checked = control.saved === true;
            control.toggle.disabled = false;
            control.status.textContent = '设置保存失败 请重试';
          });
        });
      });
    }

    // 自动更新 UI：查询 /api/update-check（force=1 每次面板打开都强制刷新，不受 daemon 6 小时缓存限制）
    // → 有新版则 tab 红点 + 更新卡片 → 点击走 下载→校验→确认安装
    function formatUpdateDate(value) {
      if (!value) return '';
      var d = new Date(value);
      if (isNaN(d.getTime())) return '';
      var pad = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }
    function formatUpdateSize(bytes) {
      var n = Number(bytes) || 0;
      if (n <= 0) return '';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      return (n / (1024 * 1024)).toFixed(1) + ' MB';
    }
    // 更新说明来自 Release 正文的 Markdown：先整体转义再生成白名单标签，
    // 支持标题、列表、加粗、斜体、删除线、行内代码、链接与代码块，避免直接把原始标记字符显示给用户。
    function isUpdateNoteNoise(text) {
      var t = String(text == null ? '' : text).trim();
      if (!t) return true;
      if (/^SHA-?256[:：]/i.test(t)) return true;
      if (/^[a-f0-9]{64}\b/i.test(t)) return true;
      if (/^https?:\/\//i.test(t)) return true;
      if (/full changelog/i.test(t)) return true;
      return false;
    }
    function renderUpdateNoteInline(raw) {
      var text = String(raw == null ? '' : raw);
      var parts = text.split(/(`+[^`\n]*`+)/);
      var out = '';
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part) continue;
        if (i % 2 === 1 && /^`+[^`\n]*`+$/.test(part)) {
          out += '<code class="wbs-update-notes-code">' + escAttr(part.replace(/^`+|`+$/g, '')) + '</code>';
          continue;
        }
        var s = escAttr(part);
        s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_m, label, url) {
          return '<a class="wbs-update-notes-link" href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
        });
        s = s.replace(/\*\*([^*]+)\*\*/g, '<strong class="wbs-update-notes-strong">$1</strong>');
        s = s.replace(/__([^_]+)__/g, '<strong class="wbs-update-notes-strong">$1</strong>');
        s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
        s = s.replace(/(^|[\s(（])\*([^*\n]+)\*/g, '$1<em>$2</em>');
        out += s;
      }
      return out;
    }
    function renderUpdateNotesHtml(notesText, metaLines) {
      var lines = String(notesText == null ? '' : notesText).replace(/\r\n?/g, '\n').split('\n');
      var html = [];
      var meta = Array.isArray(metaLines) ? metaLines.filter(function (line) { return line; }) : [];
      if (meta.length) {
        html.push('<div class="wbs-update-notes-meta">' + meta.map(function (line) {
          return '<div class="wbs-update-notes-meta-line">' + escAttr(line) + '</div>';
        }).join('') + '</div>');
      }
      var paragraph = [];
      var codeLines = [];
      var inCode = false;
      function flushParagraph() {
        if (!paragraph.length) return;
        html.push('<div class="wbs-update-notes-line">' + paragraph.map(renderUpdateNoteInline).join('<br>') + '</div>');
        paragraph = [];
      }
      function flushCode() {
        while (codeLines.length && !codeLines[codeLines.length - 1].trim()) codeLines.pop();
        while (codeLines.length && !codeLines[0].trim()) codeLines.shift();
        if (codeLines.length) html.push('<pre class="wbs-update-notes-pre">' + escAttr(codeLines.join('\n')) + '</pre>');
        codeLines = [];
      }
      for (var i = 0; i < lines.length; i++) {
        var rawLine = lines[i];
        var line = rawLine.trim();
        if (/^```/.test(line)) {
          if (inCode) { flushCode(); inCode = false; } else { flushParagraph(); inCode = true; }
          continue;
        }
        if (inCode) {
          codeLines.push(rawLine.replace(/\s+$/, ''));
          continue;
        }
        if (!line) {
          flushParagraph();
          continue;
        }
        if (/^([-*_])\1{2,}$/.test(line)) {
          flushParagraph();
          continue;
        }
        var heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
          flushParagraph();
          var headingText = heading[2].trim();
          // 一级标题通常就是版本号，卡片标题已显示版本，不重复占一行。
          if (heading[1].length === 1 && /^v?\d+(?:\.\d+)+$/i.test(headingText)) continue;
          if (isUpdateNoteNoise(headingText)) continue;
          var headingClass = 'wbs-update-notes-heading' + (/^(安全)?警告$/.test(headingText) ? ' wbs-update-notes-heading-warn' : '');
          html.push('<div class="' + headingClass + '">' + renderUpdateNoteInline(headingText) + '</div>');
          continue;
        }
        var bulletMatch = /^[-*+]\s+(.*)$/.exec(line);
        if (bulletMatch) {
          flushParagraph();
          var itemText = bulletMatch[1].trim();
          if (isUpdateNoteNoise(itemText)) continue;
          html.push('<div class="wbs-update-notes-item">' + renderUpdateNoteInline(itemText) + '</div>');
          continue;
        }
        var orderedMatch = /^(\d+)[.)]\s+(.*)$/.exec(line);
        if (orderedMatch) {
          flushParagraph();
          var orderedText = orderedMatch[2].trim();
          if (isUpdateNoteNoise(orderedText)) continue;
          html.push('<div class="wbs-update-notes-item wbs-update-notes-ordered"><span class="wbs-update-notes-index">' + orderedMatch[1] + '.</span>' + renderUpdateNoteInline(orderedText) + '</div>');
          continue;
        }
        var quoteMatch = /^>\s?(.*)$/.exec(line);
        if (quoteMatch) {
          flushParagraph();
          if (isUpdateNoteNoise(quoteMatch[1])) continue;
          html.push('<div class="wbs-update-notes-quote">' + renderUpdateNoteInline(quoteMatch[1]) + '</div>');
          continue;
        }
        if (isUpdateNoteNoise(line)) continue;
        paragraph.push(line);
      }
      if (inCode) flushCode();
      flushParagraph();
      return html.join('');
    }
    // 手动下载兜底：下载/校验/安装或检查失败时，一键用系统浏览器打开对应 Release 页。
    // 只认 github.com / cnb.cool 的 https 地址，避免把任意 URL 交给系统浏览器。
    var DEFAULT_UPDATE_RELEASE_URL = 'https://cnb.cool/iseekxu/workdaddy/-/releases';
    var lastUpdateReleaseUrl = DEFAULT_UPDATE_RELEASE_URL;
    function rememberUpdateReleaseUrl(value) {
      if (typeof value !== 'string' || !value) return;
      try {
        var u = new URL(value);
        if (u.protocol === 'https:' && (u.hostname === 'github.com' || u.hostname === 'cnb.cool') &&
            !u.username && !u.password && u.pathname.indexOf('/releases') !== -1) {
          lastUpdateReleaseUrl = u.toString();
        }
      } catch (_) {}
    }
    function showUpdateManualButton(visible) {
      var manualBtn = aboutPane && aboutPane.querySelector('#wbs-update-manual-btn');
      if (manualBtn) manualBtn.style.display = visible ? '' : 'none';
    }
    function openUpdateReleasePage() {
      api('/api/open-url', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: lastUpdateReleaseUrl }),
      }).catch(function (error) {
        try { toast(error.message || '无法打开发布页', true, root); } catch (_) {}
      });
    }
    function showUpdateCheckFailure(message) {
      if (!aboutPane) return;
      var card = aboutPane.querySelector('#wbs-update-card');
      if (!card) return;
      card.style.display = '';
      var title = aboutPane.querySelector('#wbs-update-title');
      if (title) title.textContent = '检查更新失败';
      var notes = aboutPane.querySelector('#wbs-update-notes');
      if (notes) notes.textContent = message || '无法连接更新服务器';
      var btn = aboutPane.querySelector('#wbs-update-btn');
      if (btn) btn.style.display = 'none';
      showUpdateManualButton(true);
    }
    var lastUpdateCheckAt = 0;
    // 更新流程的三个跨次状态：轮询定时器单例（防止重复点击叠出多个 interval）、
    // 是否有更新流程正在跑（下载/安装期间重开面板不要再把卡片重置掉）。
    var updatePollTimer = null;
    var updateInProgress = false;
    // 更新完成后端进程会变（pid / startedAt / buildId 任一变化），但版本号可能不变：
    // 同版本重建包、重新发布同号补丁、或本地版本已经高于远端时，只比版本号会把
    // 「已就绪」误判成「还在重启」，界面就一直停在「启动较慢，请稍候…」直到 120 秒超时。
    // 这里把点击安装前的 daemon 身份写进 localStorage，重启后（页面重载也一样）用
    // 新身份比对，能可靠收尾。
    var UPDATE_PENDING_KEY = 'workdaddy.update.pending.' + PROFILE_ID;
    function readUpdatePending() {
      try {
        var raw = localStorage.getItem(UPDATE_PENDING_KEY);
        if (!raw) return null;
        var value = JSON.parse(raw);
        if (!value || typeof value !== 'object') return null;
        // 超过 30 分钟的残留直接丢弃，避免几天前的失败记录影响下一次更新。
        if (!value.at || Date.now() - value.at > 30 * 60 * 1000) { localStorage.removeItem(UPDATE_PENDING_KEY); return null; }
        return value;
      } catch (_) { return null; }
    }
    function writeUpdatePending(status) {
      try {
        var s = status || {};
        localStorage.setItem(UPDATE_PENDING_KEY, JSON.stringify({
          pid: Number(s.pid) || 0,
          startedAt: Number(s.startedAt) || 0,
          buildId: s.buildId || '',
          version: s.version || '',
          targetVersion: s.targetVersion || s.latest || '',
          attemptId: s.attemptId || '',
          at: Date.now(),
        }));
      } catch (_) {}
    }
    function clearUpdatePending() {
      try { localStorage.removeItem(UPDATE_PENDING_KEY); } catch (_) {}
    }
    // 完成判定只认构建号变化或版本号变化；pid/启动时刻变化在"失败回滚重启旧版本"时
    // 同样会发生，不能作为成功依据。目标版本由 updateCompleted 额外核对。
    function updateServiceReplaced(status, before) {
      if (!status || !before) return false;
      if (before.buildId && status.buildId) return status.buildId !== before.buildId;
      if (before.version && status.version) return status.version !== before.version;
      return false;
    }
    function updatePhaseValue(status) {
      if (!status) return '';
      if (status.phase) return String(status.phase);
      if (status.status === 'downloading') return 'downloading';
      if (status.status === 'verifying') return 'verifying';
      if (status.status === 'installing') return 'applying';
      if (status.status === 'error') return 'failed';
      if (status.downloaded && status.verified) return 'ready';
      if (status.hasUpdate) return 'available';
      return 'idle';
    }
    function updatePhaseIsTerminalFailure(phase) {
      return phase === 'failed' || phase === 'rolled_back' || phase === 'manual_required';
    }
    function updatePhaseIsActiveOrReady(phase) {
      return phase === 'downloading' || phase === 'verifying' || phase === 'applying' || phase === 'ready';
    }
    function updateCompleted(status, before, targetVersion) {
      if (!status) return false;
      var phase = updatePhaseValue(status);
      if (phase === 'succeeded') return true;
      if (updatePhaseIsTerminalFailure(phase) || status.status === 'error') return false;
      var replaced = updateServiceReplaced(status, before);
      var target = targetVersion || (before && before.targetVersion) || '';
      if (target && status.version) {
        if (String(status.version) !== String(target)) return false;
        return replaced;
      }
      return replaced;
    }
    function updateStatusFailureText(status, fallback) {
      if (!status) return fallback || '更新失败';
      var phase = updatePhaseValue(status);
      var detail = status.error || status.message || fallback || '更新失败';
      if (phase === 'rolled_back') {
        return '更新失败 已回滚到 v' + (status.version || '') + (status.error ? ' ' + status.error : '');
      }
      if (phase === 'manual_required') return '更新需手动处理 ' + detail;
      return '更新失败 ' + detail;
    }
    // 面板页面是更新前从旧 daemon 加载的，更新成功后内存里的 WBS_VERSION 仍是旧值。
    // 用服务端返回的运行版本同步关于页徽标，避免页面一直显示旧版本号。
    function syncDisplayedVersion(value) {
      var version = String(value == null ? '' : value).replace(/^v/i, '').trim();
      if (!version) return '';
      try { WBS_VERSION = version; } catch (_) {}
      var ver = aboutPane && aboutPane.querySelector('#wbs-about-ver');
      if (ver) ver.textContent = 'v' + version;
      return version;
    }
    // 更新成功的统一收尾：关闭更新步骤卡片、复位进度区，并把版本号同步为
    // 新 daemon 的实际版本。runPoll 与页面重载恢复两条路径都必须走这里，
    // 否则会出现「日志已写更新完成，但标题仍是发现新版本/当前旧版本」。
    function showUpdateSuccess(status) {
      if (!aboutPane) return;
      var s = status || {};
      var version = syncDisplayedVersion(s.version || s.daemonVersion || '');
      clearUpdatePending();
      updateInProgress = false;
      showUpdateManualButton(false);
      var card = aboutPane.querySelector('#wbs-update-card');
      var title = aboutPane.querySelector('#wbs-update-title');
      var notes = aboutPane.querySelector('#wbs-update-notes');
      var btn = aboutPane.querySelector('#wbs-update-btn');
      var bar = aboutPane.querySelector('#wbs-update-bar');
      var prog = aboutPane.querySelector('#wbs-update-progress');
      var checkStatus = aboutPane.querySelector('#wbs-update-check-status');
      if (title) title.textContent = '更新完成';
      if (notes) notes.textContent = '已升级到 v' + (version || s.version || '') + ' 当前运行的是新版本';
      if (checkStatus) checkStatus.textContent = version ? '已是最新版本 v' + version : '已是最新版本';
      if (bar) bar.style.display = 'none';
      if (prog) {
        prog.style.display = 'none';
        prog.innerHTML = '';
        prog._wbsLastLog = '';
        prog._wbsInstallReadyShown = false;
      }
      if (btn) { btn.style.display = ''; btn.disabled = false; btn.textContent = '立即更新'; }
      if (card) card.style.display = 'none';
      var tab = root && root.querySelector ? root.querySelector('.wbs-tab[data-tab="about"]') : null;
      if (tab) tab.classList.remove('wbs-tab-dot');
    }
    // 页面在更新途中被重载（客户端重启、面板刷新）时，轮询状态全丢，界面会退回
    // 「检查更新」。这里用落盘的安装前身份对比当前服务：真换了进程就显示已完成，
    // 别让用户以为更新没发生而重复安装同一个包。
    function resumePendingUpdateCheck() {
      var pending = readUpdatePending();
      if (!pending || !aboutPane) return;
      api('/api/update-status').then(function (s) {
        if (!s || !s.ok) return;
        rememberUpdateReleaseUrl(s.releaseUrl);
        syncDisplayedVersion(s.version || s.daemonVersion || '');
        var card = aboutPane.querySelector('#wbs-update-card');
        var title = aboutPane.querySelector('#wbs-update-title');
        var notes = aboutPane.querySelector('#wbs-update-notes');
        var btn = aboutPane.querySelector('#wbs-update-btn');
        var bar = aboutPane.querySelector('#wbs-update-bar');
        var prog = aboutPane.querySelector('#wbs-update-progress');
        function showInstalling(status) {
          if (card) card.style.display = '';
          showUpdateManualButton(false);
          if (bar) bar.style.display = 'none';
          if (btn) { btn.style.display = ''; btn.disabled = true; btn.textContent = '安装中'; }
          if (title) title.textContent = '正在安装新版本';
          if (notes) notes.textContent = '更新脚本仍在运行 尝试 ID ' + (status.attemptId || pending.attemptId || '未知') + ' 请勿重复安装';
          if (prog) { prog.style.display = ''; prog.textContent = status.applyStage ? '当前阶段 ' + status.applyStage : '正在等待安装回执'; }
        }
        function showPendingFailure(status) {
          clearUpdatePending();
          if (card) card.style.display = '';
          if (bar) bar.style.display = 'none';
          if (title) title.textContent = updatePhaseValue(status) === 'rolled_back' ? '更新失败 已回滚' : '更新失败';
          if (notes) notes.textContent = updateStatusFailureText(status, '安装失败 请查看更新日志');
          if (btn) { btn.style.display = ''; btn.disabled = false; btn.textContent = '重新检查更新'; }
          if (prog) { prog.style.display = 'none'; }
          showUpdateManualButton(true);
        }
        function showPendingSuccess(status) {
          showUpdateSuccess(status);
        }
        var initialPhase = updatePhaseValue(s);
        if (updatePhaseIsTerminalFailure(initialPhase)) { showPendingFailure(s); return; }
        if (updateCompleted(s, pending, pending.targetVersion)) { showPendingSuccess(s); return; }
        // 面板在安装途中被刷新/重开：后台尝试仍在进行，必须重新附着，绝不能
        // 回到「检查更新」让用户再启动一次安装器。
        if ((initialPhase === 'applying' || s.status === 'installing') && (s.attemptId || pending.attemptId)) {
          showInstalling(s);
          var attachedAt = Date.now();
          var timer = setInterval(function () {
            api('/api/update-status').then(function (st) {
              if (!st || !st.ok) return;
              rememberUpdateReleaseUrl(st.releaseUrl);
              if (updatePhaseValue(st) === 'applying' || st.status === 'installing') {
                if (prog) prog.textContent = (st.applyStage ? '当前阶段 ' + st.applyStage : '正在等待安装回执') + ' 已等待 ' + Math.round((Date.now() - attachedAt) / 1000) + ' 秒';
                return;
              }
              clearInterval(timer);
              if (updatePhaseIsTerminalFailure(updatePhaseValue(st)) || st.status === 'error') {
                showPendingFailure(st);
                return;
              }
              if (updateCompleted(st, pending, pending.targetVersion)) showPendingSuccess(st);
              else if (st.phase === 'available') {
                clearUpdatePending();
                if (btn) { btn.disabled = false; btn.textContent = '重新检查更新'; }
              }
            }).catch(function () {});
          }, 3000);
          return;
        }
      }).catch(function () {});
    }
    function checkForUpdate(force) {
      var now = Date.now();
      // 启动检查和面板打开检查可能相邻触发；非强制请求 60 秒内复用结果。
      if (!force && lastUpdateCheckAt && now - lastUpdateCheckAt < 60000) return;
      lastUpdateCheckAt = now;
      var checkBtn = aboutPane && aboutPane.querySelector('#wbs-update-check-btn');
      var checkStatus = aboutPane && aboutPane.querySelector('#wbs-update-check-status');
      var finishCheck = function () {
        if (checkBtn) {
          checkBtn.disabled = false;
          checkBtn.textContent = '检查更新';
        }
      };
      if (checkBtn) {
        checkBtn.disabled = true;
        checkBtn.textContent = '检查中';
      }
      if (checkStatus) checkStatus.textContent = '正在检查更新';
      api('/api/update-check' + (force ? '?force=1' : '')).then(function (d) {
        finishCheck();
        rememberUpdateReleaseUrl(d && d.releaseUrl);
        if (d && d.current) syncDisplayedVersion(d.current);
        // 下载/安装进行中重开面板：不要重置更新卡片与按钮。否则「安装新版本」
        // 会被打回「立即更新」，用户再点一次就从 0 重新下载——这正是「一直在下载」
        // 的观感来源（面板每秒重建按钮 + 每开一次面板重下）。
        if (updateInProgress) {
          if (checkStatus) checkStatus.textContent = '更新进行中 请在上方卡片查看进度';
          return;
        }
        var tab = root.querySelector('.wbs-tab[data-tab="about"]');
        var card = aboutPane && aboutPane.querySelector('#wbs-update-card');
        if (tab) tab.classList.remove('wbs-tab-dot');
        if (card) card.style.display = 'none';
        var btn = aboutPane && aboutPane.querySelector('#wbs-update-btn');
        if (btn) {
          btn.style.display = '';
          btn.disabled = false;
          btn.textContent = '立即更新';
          btn.onclick = function () { startUpdate(); };
        }
        if (!d) {
          showUpdateManualButton(false);
          if (checkStatus) checkStatus.textContent = '检查更新失败';
          return;
        }
        var phase = updatePhaseValue(d);
        // 面板刷新/重开时从服务端状态恢复下载中、待安装、安装中状态，不能退回「立即更新」。
        if (updatePhaseIsActiveOrReady(phase)) {
          if (phase === 'applying' && readUpdatePending()) {
            // 由 resumePendingUpdateCheck 负责附着安装轮询，避免两个轮询同时改 UI。
            updateInProgress = true;
            if (checkStatus) checkStatus.textContent = '更新进行中 请在上方卡片查看进度';
            return;
          }
          updateInProgress = true;
          if (tab) tab.classList.add('wbs-tab-dot');
          if (card) card.style.display = '';
          if (checkStatus) checkStatus.textContent = '更新进行中 请在上方卡片查看进度';
          var activeTitle = aboutPane.querySelector('#wbs-update-title');
          if (activeTitle) activeTitle.textContent = phase === 'ready' ? '更新包已就绪' : '正在更新';
          var activeNotes = aboutPane.querySelector('#wbs-update-notes');
          if (activeNotes && !activeNotes.innerHTML) activeNotes.textContent = '正在恢复更新进度 请稍候';
          var activeProg = aboutPane.querySelector('#wbs-update-progress');
          if (btn) {
            btn.disabled = true;
            btn.textContent = phase === 'ready' ? '安装新版本' : (phase === 'applying' ? '安装中' : '下载中');
          }
          pollUpdateProgress(activeProg, btn, card).catch(function (e2) {
            updateInProgress = false;
            if (e2 && e2.payload) rememberUpdateReleaseUrl(e2.payload.releaseUrl);
            if (btn) { btn.disabled = false; btn.textContent = '重试更新'; }
            showUpdateManualButton(true);
            var failure = formatUpdateFailure(e2, '更新失败');
            if (activeProg) { appendUpdateLog(activeProg, failure); appendUpdateLog(activeProg, '自动下载失败 可点手动下载从发布页获取安装包'); }
            try { toast(failure, true, root); } catch (_) {}
          });
          return;
        }
        if (updatePhaseIsTerminalFailure(phase) && d.hasUpdate) {
          if (tab) tab.classList.add('wbs-tab-dot');
          if (card) card.style.display = '';
          var failTitle = aboutPane.querySelector('#wbs-update-title');
          if (failTitle) failTitle.textContent = phase === 'rolled_back' ? '更新失败 已回滚' : (phase === 'manual_required' ? '更新需手动处理' : '更新失败');
          var failNotes = aboutPane.querySelector('#wbs-update-notes');
          if (failNotes) failNotes.textContent = updateStatusFailureText(d, '更新失败 请查看更新日志');
          if (checkStatus) checkStatus.textContent = updateStatusFailureText(d, '更新失败');
          if (btn) { btn.disabled = false; btn.textContent = '重试更新'; }
          showUpdateManualButton(true);
          return;
        }
        showUpdateManualButton(!!(d.hasUpdate && (d.status === 'error' || d.error)));
        if (!d.hasUpdate) {
          if (checkStatus) {
            checkStatus.textContent = d.error
              ? '检查更新失败 ' + (d.error || d.message || '未知错误')
              : '已是最新版本 v' + (d.current || d.latest || '');
          }
          // 无更新不打扰；但检查失败要给出明确提示。
          if (d.error) showUpdateCheckFailure(d.error || d.message);
          return;
        }
        if (checkStatus) {
          checkStatus.textContent = (d.error ? '检查更新失败 已显示缓存结果 ' : '') + '发现新版本 v' + d.latest + (d.current ? ' 当前 v' + d.current : '');
        }
        if (tab) tab.classList.add('wbs-tab-dot');
        if (!card) return;
        card.style.display = '';
        var title = aboutPane.querySelector('#wbs-update-title');
        if (title) {
          title.textContent = '发现新版本 v' + d.latest + (d.current ? ' 当前 v' + d.current : '');
        }
        var notes = aboutPane.querySelector('#wbs-update-notes');
        if (notes) {
          var metaLines = [];
          if (d.error) metaLines.push('最近一次检查失败 ' + d.error);
          var published = formatUpdateDate(d.publishedAt);
          if (published) metaLines.push('发布时间 ' + published);
          var assetMeta = [];
          if (d.assetName) assetMeta.push(d.assetName);
          var sizeText = formatUpdateSize(d.assetSize);
          if (sizeText) assetMeta.push(sizeText);
          if (assetMeta.length) metaLines.push('安装包 ' + assetMeta.join(' '));
          var notesHtml = renderUpdateNotesHtml(d.notes || '', metaLines);
          if (notesHtml) {
            notes.innerHTML = notesHtml;
          } else {
            notes.textContent = '有新版本可用 点击更新';
          }
        }
      }).catch(function (e) {
        finishCheck();
        if (checkStatus) checkStatus.textContent = '检查更新失败 ' + ((e && e.message) || e);
        showUpdateCheckFailure(e && e.message);
      });
    }

    function updateLogTimestamp() {
      var d = new Date();
      var pad = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    }
    function appendUpdateLog(prog, message) {
      if (!prog || !message) return;
      var text = String(message);
      if (prog._wbsLastLog === text) return;
      prog._wbsLastLog = text;
      prog.style.display = '';
      var line = document.createElement('div');
      line.className = 'wbs-update-log-line';
      line.textContent = updateLogTimestamp() + ' ' + text;
      prog.appendChild(line);
      while (prog.childNodes.length > 80) prog.removeChild(prog.firstChild);
      prog.scrollTop = prog.scrollHeight;
    }
    function formatDownloadRate(rate) {
      var n = Number(rate) || 0;
      if (n < 1024) return Math.round(n) + ' B/s';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB/s';
      return (n / (1024 * 1024)).toFixed(1) + ' MB/s';
    }
    function formatDownloadEta(seconds) {
      if (seconds === null || typeof seconds === 'undefined' || !isFinite(Number(seconds))) return '剩余时间计算中';
      var s = Math.max(0, Math.round(Number(seconds)));
      if (s < 60) return '预计剩余 ' + s + ' 秒';
      var m = Math.floor(s / 60);
      var rem = s % 60;
      return '预计剩余 ' + m + ' 分 ' + rem + ' 秒';
    }
    function formatDownloadTransfer(status) {
      var rate = Number(status && status.downloadRate) || 0;
      var eta = status && status.etaSeconds;
      var done = Number(status && status.downloadedBytes) || 0;
      var total = Number(status && status.totalBytes) || 0;
      var parts = [];
      // 先报「已下载 / 总大小」，再报速率与剩余时间：慢速下载时百分比可能长时间
      // 不动，字节数仍在涨，这是让用户相信「没卡死」的关键信息。
      if (done > 0) {
        parts.push(formatUpdateSize(done) + (total > 0 ? ' / ' + formatUpdateSize(total) : ''));
      }
      if (rate > 0) {
        parts.push(formatDownloadRate(rate));
        if (eta !== null && typeof eta !== 'undefined' && isFinite(Number(eta))) {
          parts.push(formatDownloadEta(eta));
        }
      }
      return parts.length ? ' ' + parts.join(' ') : '';
    }
    // 安装阶段 → 进度百分比。apply-update.ps1 每进入一步写一行 STAGE，
    // daemon 通过 /api/update-status 的 applyStage 透传，安装过程也有真实进度。
    // precheck 是早退阶段（身份/边界/profile 校验）的总称，发生在 stop 之前，所以排在最低进度。
    var APPLY_STAGE_PCT = { stop: 8, backup: 18, install: 30, extract: 38, copy: 65, restart: 85, verify: 95, done: 100, precheck: 4 };
    var APPLY_STAGE_TEXT = {
      precheck: '正在校验安装包',
      stop: '停止旧服务', backup: '备份旧版本', install: '运行安装程序', extract: '展开更新包',
      copy: '写入新文件', restart: '启动新版本', verify: '校验新版本', done: '安装完成',
    };
    function renderUpdateBar(bar, barFill, pct, indeterminate) {
      if (bar) {
        bar.style.display = '';
        if (bar.classList) bar.classList.toggle('wbs-update-bar-indeterminate', !!indeterminate);
      }
      if (!barFill) return;
      if (indeterminate) {
        barFill.style.width = '100%';
      } else {
        var n = Math.max(0, Math.min(100, Number(pct) || 0));
        barFill.style.width = n + '%';
      }
    }
    function formatUpdateFailure(value, fallback) {
      var payload = value && value.payload ? value.payload : (value && typeof value === 'object' ? value : null);
      var detail = payload && (payload.error || payload.message) || (value && value.message) || fallback || '未知错误';
      var stage = payload && payload.status;
      var stageNames = { checking: '检查', downloading: '下载', verifying: '校验', installing: '安装', rebooting: '重启' };
      var text = '更新失败' + (stage ? ' 阶段 ' + (stageNames[stage] || stage) + '' : '') + ' ' + detail;
      if (payload && payload.attemptId) text += ' 尝试 ID ' + payload.attemptId;
      if (payload && payload.applyLog) text += ' 安装日志 ' + payload.applyLog;
      if (payload && payload.debugLog) text += ' 诊断日志 ' + payload.debugLog;
      return text;
    }

    // 点击「立即更新」：后台下载并校验。Windows 下载完成后由用户明确打开
    // 可见 Setup.exe；macOS 继续沿用原有自动安装与重启流程。
    function startUpdate() {
      var btn = aboutPane.querySelector('#wbs-update-btn');
      var prog = aboutPane.querySelector('#wbs-update-progress');
      var card = aboutPane.querySelector('#wbs-update-card');
      if (!btn || !card) return;
      // 立刻标记「更新进行中」：点击后到第一次状态轮询之间（最多 1 秒如果用户
      // 重开面板，checkForUpdate 不能把卡片重置回「立即更新」。
      updateInProgress = true;
      btn.disabled = true;
      btn.textContent = '下载中';
      showUpdateManualButton(false);
      var startBar = card.querySelector('#wbs-update-bar');
      var startBarFill = card.querySelector('#wbs-update-bar-fill');
      renderUpdateBar(startBar, startBarFill, 0, false);
      if (prog) { prog.innerHTML = ''; prog._wbsLastLog = ''; prog._wbsInstallReadyShown = false; appendUpdateLog(prog, '正在准备更新'); }
      api('/api/update-download', { method: 'POST' }).then(function (d) {
        if (!d.ok) throw new Error(d.error || '下载失败');
        return pollUpdateProgress(prog, btn, card);
      }).catch(function (e) {
        // 直接请求失败（未进入 pollUpdateProgress 的 settle）也必须释放进行中标记，
        // 否则后续 checkForUpdate 永远认为更新进行中而不刷新卡片。
        updateInProgress = false;
        if (e && e.payload) rememberUpdateReleaseUrl(e.payload.releaseUrl);
        if (btn) { btn.disabled = false; btn.textContent = '重试更新'; }
        showUpdateManualButton(true);
        var failure = formatUpdateFailure(e, '更新失败');
        if (prog) {
          appendUpdateLog(prog, failure);
          appendUpdateLog(prog, '自动下载失败 可点手动下载从发布页获取安装包');
        }
        try { toast(failure, true, root); } catch (_) {}
      });
    }

    // 下载并校验完成后不自动安装：需用户再点一次「安装新版本」，
    // 由 /api/update-apply 调用 apply-update.ps1 完成替换。
    function showWindowsInstallReady(prog, btn, card, onInstall) {
      // 每个下载结果只提示一次：否则每秒一次的状态轮询会不断重置按钮并重复刷日志，
      // 用户看到的就成了「已校验 → 启动安装 → 已校验」的死循环。
      if (prog) {
        if (prog._wbsInstallReadyShown) return;
        prog._wbsInstallReadyShown = true;
      }
      appendUpdateLog(prog, '更新包已校验 点击安装新版本继续');
      var bar = card ? card.querySelector('#wbs-update-bar') : null;
      var barFill = bar ? bar.querySelector('#wbs-update-bar-fill') : null;
      renderUpdateBar(bar, barFill, 100, false);
      if (btn) {
        btn.disabled = false;
        btn.textContent = '安装新版本';
        btn.onclick = onInstall || null;
      }
    }

    // 轮询 /api/update-status 直到下载完成 → 触发 apply → daemon 自我退出进入「重启等待」。
    // 重启期间 /api/update-status 会连接失败（daemon 已退出换文件）——这属于"正常重启"而非失败，
    // 继续重试直到新 daemon 起来并报告新版本号，才算完成。全程用分阶段文案反馈，不再一句「即将重启」了事。
    // 重启等待阶段的分阶段预估进度（替换/启动真实耗时不透明，按安装向导惯例分步推进，
    // 让用户看到进度而非一句「30~60 秒」干等；新 daemon 真正就绪后以实际版本收尾）
    var REBOOT_STEPS = [
      { t: 0,     pct: 12, text: '停止旧服务' },
      { t: 3000,  pct: 30, text: '写入新文件' },
      { t: 9000,  pct: 55, text: '启动新版本' },
      { t: 16000, pct: 80, text: '连接新服务' },
      { t: 26000, pct: 95, text: '即将完成' },
    ];
    function pollUpdateProgress(prog, btn, card) {
      return new Promise(function (resolve, reject) {
        var rounds = 0;
        var rebooting = false;
        var rebootElapsed = 0;
        var applyStarted = false;
        var applyRequestedAt = 0;
        var lastStatus = null;
        // 点安装前记录的服务身份：轮询里一旦看到服务换了进程就收尾。
        // 页面重载后从 localStorage 恢复，避免同版本包永远等不到「版本变化」。
        var preApply = readUpdatePending();
        var timer = null;
        var bar = card ? card.querySelector('#wbs-update-bar') : null;
        var barFill = bar ? bar.querySelector('#wbs-update-bar-fill') : null;
        // 单例轮询：重复点「立即更新」不会再叠出第二个 interval 同时刷同一条日志。
        function stopPoll() {
          if (timer) clearInterval(timer);
          if (updatePollTimer === timer) updatePollTimer = null;
          timer = null;
        }
        function startPoll() {
          if (timer) return;
          timer = setInterval(runPoll, 1000);
          updatePollTimer = timer;
        }
        // 所有终态都从这里走：清定时器、清「更新进行中」标记，避免面板一直转。
        function settle(fn, value) {
          updateInProgress = false;
          stopPoll();
          // 终态一律清掉「安装前身份」，避免下一次更新误用上一次的 pid 判定成功。
          clearUpdatePending();
          fn(value);
        }
        function renderRebootUi() {
          var text = '正在重启';
          var pct = 95;
          for (var i = 0; i < REBOOT_STEPS.length; i++) {
            if (rebootElapsed >= REBOOT_STEPS[i].t) { text = REBOOT_STEPS[i].text; pct = REBOOT_STEPS[i].pct; }
          }
          var waited = Math.max(1, Math.round(rebootElapsed / 1000));
          if (rebootElapsed > 45000) {
            // 带上已等待时长：只写一句「启动较慢」看起来像卡死，用户无法判断到底在动还是停了。
            text = '启动较慢 请稍候 已等待 ' + waited + ' 秒';
            pct = 99;
          } else if (rebootElapsed > 12000) {
            text += ' ' + waited + ' 秒';
          }
          appendUpdateLog(prog, text);
          renderUpdateBar(bar, barFill, pct, false);
        }
        function checkRebootTimeout() {
          // 重启等待经常发生在安装脚本仍在替换文件的阶段；用统一截止时间而不是
          // 固定 120 秒，避免大版本复制较慢时把「仍在安装」误判为「更新失败」。
          var deadline = 0;
          if (lastStatus && lastStatus.deadlineAt) deadline = Date.parse(lastStatus.deadlineAt) || 0;
          if (!deadline && applyRequestedAt) deadline = applyRequestedAt + 30 * 60 * 1000;
          if (!deadline) deadline = Date.now() + 120000;
          if (Date.now() <= deadline) return false;
          var timeoutError = new Error('新版本服务在统一截止时间前未恢复 请手动启动客户端或查看安装日志');
          timeoutError.payload = lastStatus || {};
          settle(reject, timeoutError);
          return true;
        }
        // fireApply / enterRebootWait 必须定义在这里（Promise 作用域）而不是轮询回调内部：
        // 按钮 onclick 走的是 startConfirmedInstall，它在轮询回调作用域之外，
        // 一旦把这两个函数写在 setInterval 回调里，点击安装就会抛
        // ReferenceError: fireApply is not defined——面板看起来毫无反应、反复提示
        // 「更新包已校验」，安装流程一次都不会真正启动（apply.log 也不会生成）。
        function fireApply() {
          if (rebooting || applyStarted) return;
          applyStarted = true;
          // 落盘「安装前的服务身份」。apply 成功后 daemon 会退出并替换文件，
          // 新服务起来时 pid/startedAt 必然变化——同版本重建包也能靠这个收尾。
          if (!preApply && lastStatus) {
            preApply = {
              pid: Number(lastStatus.pid) || 0,
              startedAt: Number(lastStatus.startedAt) || 0,
              buildId: lastStatus.buildId || '',
              version: lastStatus.version || '',
              targetVersion: lastStatus.targetVersion || lastStatus.latest || '',
              attemptId: lastStatus.attemptId || '',
              at: Date.now(),
            };
            writeUpdatePending(preApply);
          } else if (preApply && !preApply.targetVersion && lastStatus) {
            preApply.targetVersion = lastStatus.targetVersion || lastStatus.latest || '';
            preApply.attemptId = preApply.attemptId || lastStatus.attemptId || '';
            writeUpdatePending(preApply);
          }
          api('/api/update-apply', { method: 'POST' }).then(function (r) {
            if (r && r.ok) { enterRebootWait(); }
            else {
              var applyError = new Error(formatUpdateFailure(r, '安装失败'));
              applyError.payload = r || {};
              settle(reject, applyError);
            }
          }).catch(function (e2) {
            var msg = String((e2 && e2.message) || e2);
            // daemon 被安装脚本杀掉时，不同产品/传输层报的错不一样：
            // 直连是 ECONNREFUSED，CDP 桥是「本地 API 尚未连接 / 请求超时」。
            if (/ECONNREFUSED|Failed to fetch|NetworkError|load failed|本地 API|请求超时|未连接/i.test(msg)) {
              enterRebootWait();
            } else {
              settle(reject, new Error(formatUpdateFailure(e2, '安装失败')));
            }
          });
        }
        function enterRebootWait() {
          if (rebooting) return;
          rebooting = true;
          rebootElapsed = 0;
          renderRebootUi();
          if (btn) btn.textContent = '重启中';
          startPoll(); // 进入重启等待必须保持轮询，否则永远等不到新版本
        }
        function startConfirmedInstall() {
          if (applyStarted || rebooting) return;
          if (btn) { btn.disabled = true; btn.textContent = '安装中'; }
          appendUpdateLog(prog, '正在启动安装程序');
          applyRequestedAt = Date.now();
          updateInProgress = true;
          fireApply();
          startPoll(); // 待安装阶段轮询已停，点安装后要恢复，才能看到重启结果
        }
        function runPoll() {
          rounds++;
          api('/api/update-status').then(function (s) {
            if (!prog) return;
            if (!s) throw new Error('status-empty');
            lastStatus = s;
            syncDisplayedVersion(s.version || s.daemonVersion || '');
            if (rebooting) {
              // 安装脚本失败时 daemon 不会重启，只会把状态切成 error / rolled_back。
              // 回滚成功也必须明确收尾为失败，绝不能因为 pid 变化误报「更新完成」。
              var rebootPhase = updatePhaseValue(s);
              if (updatePhaseIsTerminalFailure(rebootPhase) || (s.status === 'error' && s.error)) {
                var installFailed = new Error(updateStatusFailureText(s, '安装失败'));
                installFailed.payload = s;
                if (btn) { btn.disabled = true; btn.textContent = rebootPhase === 'rolled_back' ? '已回滚' : '安装未生效'; }
                settle(reject, installFailed);
                return;
              }
              // 完成判据：目标版本 + 构建号/版本变化（或 daemon 对账返回 phase=succeeded）。
              // 只看 pid 变化会把「回滚后重启旧版本」误判成更新成功。
              var newVer = s.version;
              if (updateCompleted(s, preApply, preApply && preApply.targetVersion)) {
                clearUpdatePending();
                showUpdateManualButton(false);
                renderUpdateBar(bar, barFill, 100, false);
                var sameVersionRestart = !!(preApply && newVer && String(newVer) === String(preApply.version));
                appendUpdateLog(prog, (sameVersionRestart ? '服务已重启 ' : '已升级到 v' + newVer + ' ') + '更新完成');
                if (btn) btn.textContent = '已完成';
                showUpdateSuccess(s);
                settle(resolve, true);
                return;
              }
              rebootElapsed += 1000;
              renderRebootUi();
              checkRebootTimeout();
              return;
            }
            var st = s.status;
            if (st === 'downloading' || st === 'verifying') {
              updateInProgress = true;
              var pct = Number(s.progress) || 0;
              var totalBytes = Number(s.totalBytes) || 0;
              if (st === 'verifying') {
                renderUpdateBar(bar, barFill, 100, false);
                appendUpdateLog(prog, s.message || '校验安装包');
                if (btn) { btn.disabled = true; btn.textContent = '校验中'; }
              } else {
                // 进度条必须在这里真正驱动：之前只有「重启等待」和「下载完成」两处
                // 改过 bar，下载全程进度条一直隐藏，用户看到的只有一行「正在下载…」。
                // 服务端没给总大小时走不确定动画，至少能看出在动。
                renderUpdateBar(bar, barFill, pct, totalBytes <= 0);
                var line = s.message || '正在下载安装包';
                if (totalBytes > 0) line += ' ' + pct + '%';
                var transfer = formatDownloadTransfer(s);
                if (transfer) line += transfer;
                appendUpdateLog(prog, line);
                if (btn) {
                  btn.disabled = true;
                  btn.textContent = totalBytes > 0 ? '下载中 ' + pct + '%' : '下载中';
                }
              }
            } else if (st === 'installing') {
              // Windows 安装由 apply-update.ps1 接管；继续轮询，daemon 被替换后
              // 连接失败会进入重启等待，新版本就绪后以实际版本收尾。
              if (WBS_PLATFORM === 'win32') {
                // 截止时间以 daemon 的统一 attempt 为准；老 daemon 不返回 deadlineAt 时
                // 才回退到 30 分钟本地上限。绝不再用 180 秒提前判失败——安装器可能
                // 正在正常复制大文件，提前中止只会让用户看到「卡死」。
                var installDeadline = s.deadlineAt ? Date.parse(s.deadlineAt) : 0;
                if (!installDeadline && applyRequestedAt) installDeadline = applyRequestedAt + 30 * 60 * 1000;
                if (installDeadline && Date.now() > installDeadline) {
                  var installTimeout = new Error('安装超过统一截止时间仍未完成 请查看安装日志或手动运行安装包');
                  installTimeout.payload = s;
                  if (btn) { btn.disabled = true; btn.textContent = '安装超时'; }
                  settle(reject, installTimeout);
                  return;
                }
                var stage = s.applyStage || '';
                var stagePct = typeof s.stageProgress === 'number' ? s.stageProgress : APPLY_STAGE_PCT[stage];
                if (typeof stagePct === 'number') {
                  renderUpdateBar(bar, barFill, stagePct, false);
                  appendUpdateLog(prog, (APPLY_STAGE_TEXT[stage] || '正在安装新版本') + ' ' + stagePct + '%');
                } else {
                  // 还没有收到阶段回执：保持不确定动画，别停在下载结束的 100%。
                  renderUpdateBar(bar, barFill, 99, true);
                  appendUpdateLog(prog, s.message || '正在安装新版本');
                }
                if (btn) { btn.disabled = true; btn.textContent = '安装中'; }
              } else {
                appendUpdateLog(prog, '正在安装新版本');
                if (btn) btn.textContent = '安装中';
                fireApply();
              }
            } else if (st === 'error' || updatePhaseIsTerminalFailure(updatePhaseValue(s))) {
              var statusError = new Error(updateStatusFailureText(s, formatUpdateFailure(s, '更新出错')));
              statusError.payload = s;
              settle(reject, statusError);
            } else if (st === 'idle' && s.downloaded) {
              if (WBS_PLATFORM === 'win32') {
                // 已经点过安装、状态却回到「已下载」：说明 apply-update.ps1 没有接管
                // （常见于脚本被安全软件拦截、安装目录无写权限、更新包缺少必要文件）。
                // 此时必须先报错，否则按钮会被反复重建，用户点一次刷一次日志，形成死循环。
                if (applyStarted) {
                  // 超过 30 分钟仍未完成：即使有旧 STAGE 回执也不能永远转圈。
                  if (applyRequestedAt && Date.now() - applyRequestedAt > 30 * 60 * 1000) {
                    var timeoutError = new Error('安装超时 安装脚本长时间没有完成 查看安装日志 或手动运行更新目录中的安装包');
                    timeoutError.payload = s;
                    if (btn) { btn.disabled = true; btn.textContent = '安装超时'; }
                    settle(reject, timeoutError);
                    return;
                  }
                  // 安装脚本可能正处在「停止客户端」阶段（最长 60 秒，此时 daemon
                  // 状态短暂回到 idle 并不代表失败。宽限到 30 秒；只要脚本已经写了
                  // 任一 STAGE 回执，就说明它确实接管了，前端不再自行判失败。
                  if (!applyRequestedAt || Date.now() - applyRequestedAt < 30000) return;
                  // precheck 只是 daemon 本地等待态；一旦出现真正的脚本 STAGE
                  // 回执，说明安装脚本已经接管，前端不应再自行判失败。
                  if (s.applyStage && s.applyStage !== 'precheck') return;
                  var staleError = new Error('安装脚本未接管更新 服务仍在旧版本上运行 查看安装日志后重试');
                  staleError.payload = s;
                  if (btn) { btn.disabled = true; btn.textContent = '安装未生效'; }
                  settle(reject, staleError);
                  return;
                }
                // 不自动安装：下载校验成功后等用户确认，再调用 apply-update.ps1。
                showWindowsInstallReady(prog, btn, card, startConfirmedInstall);
                // 待安装阶段没有状态变化，停掉轮询；用户点「安装新版本」后由
                // startConfirmedInstall 重新拉起，避免每秒空转请求。
                updateInProgress = true;
                stopPoll();
              } else {
                appendUpdateLog(prog, '下载完成 准备安装');
                fireApply();
              }
            } else if (st === 'idle' && s.hasUpdate) {
              appendUpdateLog(prog, s.message || '发现新版本 准备更新');
            }
          }).catch(function (e) {
            var pollErrorText = String((e && e.message) || e);
            var connectionLost = /ECONNREFUSED|Failed to fetch|NetworkError|load failed|本地 API|请求超时|未连接/i.test(pollErrorText);
            // 仅当确实像是 daemon 退出（连接被拒/断开）且连续失败时才进入重启等待，
            // 偶发的单次接口异常先继续轮询，避免误判为重启。
            if (!rebooting && connectionLost && rounds > 2) { appendUpdateLog(prog, '更新服务正在重启'); enterRebootWait(); return; }
            if (rebooting) {
              rebootElapsed += 1000;
              renderRebootUi();
              // 连接一直失败也要有时间上限，否则永久停在「启动较慢，请稍候…」。
              checkRebootTimeout();
              return;
            }
            if (!connectionLost && rounds <= 10) return;
            settle(reject, new Error(formatUpdateFailure(e, '更新失败')));
          });
        }
        startPoll();
      });
    }

    function syncWallpaperCardVisibility(themeId) {
      if (!themePane) return;
      var card = themePane.querySelector('#wbs-wallpaper-card');
      if (!card) return;
      var visible = sessState.themeTakeover && themeId === 'nebula';
      card.style.display = visible ? '' : 'none';
      var textCard = themePane.querySelector('#wbs-text-shadow-card');
      if (textCard) textCard.style.display = visible ? '' : 'none';
      if (visible) { loadWallpapers(); loadWallpaperRotation(); }
    }

    // 关闭接管后只隐藏主题外观选项；头像和悬浮机器人独立于主题接管。
    function syncThemeTakeoverVisibility(enabled) {
      var visible = enabled !== false;
      if (themePane) {
        themePane.querySelectorAll('.wbs-theme-managed').forEach(function (node) {
          node.style.display = visible ? '' : 'none';
        });
      }
    }

    // 主题 pane 事件绑定（元素在 buildThemePane 之后才存在，延迟到首次切换时绑定）
    // 「显示内容」只列真实会渲染的模块，按「小窗 / 消息卡」两组排；
    // 「显示内容」只列真实会渲染的小窗模块，左边框放显示中的，右边框放隐藏的：
    // 点左边任意一项就移到右边（收起），点右边就装回左边。进行中提示已经并进
    // 机器人图标（图标的呼吸环与计时就是它在跑），不再单列一项；消息卡的
    // 本轮/会话/模型三块统一跟着「会话指标」开关走，也不再单列。
    // 顺序与 daddy 小窗默认布局一致：先滑条，再上下文占用、模型选择、模型额度。
    var WBS_USAGE_MODULES = [
      { key: 'contextSlider', label: '上下文窗口', color: '#6366f1' },
      { key: 'thinkingSlider', label: '思考强度', color: '#a855f7' },
      { key: 'context', label: '上下文占用', color: '#8b5cf6' },
      { key: 'models', label: '模型选择', color: '#ec4899' },
      { key: 'quota', label: '模型额度', color: '#22c55e' },
    ];
    function usageModuleOn(key) {
      return wbsUsagePlacement(key) !== 'off';
    }
    function setUsageModuleOn(key, on) {
      setWbsUsagePlacement(key, on ? 'pop' : 'off');
      conversationUsage.lastSig = '';
      conversationUsage.layoutSig = '';
      if (conversationUsage.state) renderConversationUsage(conversationUsage.state);
    }
    function usageTransferItem(item, on) {
      var button = el('button', 'wbs-usage-transfer-item');
      button.type = 'button';
      button.setAttribute('data-usage-key', item.key);
      button.setAttribute('data-usage-on', on ? '1' : '0');
      button.title = (on ? '点击隐藏 ' : '点击显示 ') + item.label;
      var dot = el('i', 'wbs-usage-transfer-item-dot');
      dot.style.background = item.color || '#8b5cf6';
      button.appendChild(dot);
      button.appendChild(el('span', 'wbs-usage-transfer-item-text', item.label));
      return button;
    }
    function usageTransferColumn(kind, items) {
      var col = el('div', 'wbs-usage-transfer-col');
      col.setAttribute('data-usage-transfer', kind);
      var head = el('div', 'wbs-usage-transfer-head');
      head.appendChild(el('span', 'wbs-usage-transfer-head-label', kind === 'on' ? '显示' : '隐藏'));
      col.appendChild(head);
      var body = el('div', 'wbs-usage-transfer-body');
      body.setAttribute('data-usage-transfer-body', kind);
      // 没有内容时不显示占位文字：「隐藏」列为空就是空；「显示」列全隐藏时保留「全部隐藏」提示。
      if (!items.length && kind === 'on') body.appendChild(el('div', 'wbs-usage-transfer-empty', '全部隐藏'));
      items.forEach(function (item) { body.appendChild(usageTransferItem(item, kind === 'on')); });
      col.appendChild(body);
      return col;
    }
    function renderUsageTransfer() {
      if (!themePane) return;
      var host = themePane.querySelector('[data-usage-transfer-root]');
      if (!host) return;
      var onItems = [];
      var offItems = [];
      WBS_USAGE_MODULES.forEach(function (item) {
        (usageModuleOn(item.key) ? onItems : offItems).push(item);
      });
      host.textContent = '';
      host.appendChild(usageTransferColumn('on', onItems));
      host.appendChild(usageTransferColumn('off', offItems));
    }
    // 打开方式沿用「悬浮机器人」外观那套 chip 分段控件，点哪段就是哪种打开方式。
    function wireUsagePlacementZones() {
      if (!themePane || themePane.dataset.wbsUsageZones) return;
      themePane.dataset.wbsUsageZones = '1';
      themePane.addEventListener('click', function (event) {
        var target = event.target;
        if (!target || !target.closest) return;
        var modeBtn = target.closest('[data-usage-open-mode]');
        if (modeBtn) {
          var mode = modeBtn.getAttribute('data-usage-open-mode') === 'click' ? 'click' : 'hover';
          if (mode !== wbsUsagePref('openMode')) {
            setWbsUsagePref('openMode', mode);
            conversationUsage.openMode = wbsUsagePref('openMode');
          }
          syncUsageAppearanceControls();
          return;
        }
        var item = target.closest('[data-usage-key]');
        var host = themePane.querySelector('[data-usage-transfer-root]');
        if (item && host && host.contains(item)) {
          var key = item.getAttribute('data-usage-key');
          setUsageModuleOn(key, !usageModuleOn(key));
          renderUsageTransfer();
        }
      });
      // 会话指标是一个开关：勾上就整张卡出现，取消就整张卡收起。
      themePane.addEventListener('change', function (event) {
        var input = event.target;
        if (!input || input.id !== 'wbs-message-usage-enabled') return;
        if (!!input.checked === !!messageUsageEnabled) return;
        setMessageUsageEnabled(!!input.checked);
        syncUsageAppearanceControls();
      });
    }
    function syncUsageAppearanceControls() {
      if (!themePane) return;
      var summarySwitch = themePane.querySelector('#wbs-sess-usage-summary');
      if (summarySwitch) summarySwitch.checked = conversationUsageEnabled;
      var mode = wbsUsagePref('openMode');
      themePane.querySelectorAll('[data-usage-open-mode]').forEach(function (node) {
        var active = (node.getAttribute('data-usage-open-mode') === 'click' ? 'click' : 'hover') === mode;
        node.classList.toggle('active', active);
        var input = node.querySelector('input');
        if (input) input.checked = active;
      });
      var cardSwitch = themePane.querySelector('#wbs-message-usage-enabled');
      if (cardSwitch) cardSwitch.checked = !!messageUsageEnabled;
      renderUsageTransfer();
    }
    function wireThemePane() {
      var themeSwitch = themePane.querySelector('#wbs-theme-takeover');
      if (themeSwitch) {
        themeSwitch.checked = sessState.themeTakeover;
        if (!themeSwitch.dataset.wbsWired) {
          themeSwitch.dataset.wbsWired = '1';
        }
        syncThemeTakeoverVisibility(sessState.themeTakeover);
      }
      themePane.querySelectorAll('input[name="wbs-robot-style"]').forEach(function (input) {
        input.checked = input.value === fabAppearance.get();
        input.closest('.wbs-theme-opt').classList.toggle('active', input.checked);
        input.addEventListener('change', function () {
          if (input.checked) fabAppearance.set(input.value);
          themePane.querySelectorAll('input[name="wbs-robot-style"]').forEach(function (radio) { radio.closest('.wbs-theme-opt').classList.toggle('active', radio.checked); });
        });
      });
      var shadowSwitch = themePane.querySelector('#wbs-text-shadow');
      if (shadowSwitch) {
        shadowSwitch.addEventListener('change', function () {
          var enabled = shadowSwitch.checked;
          shadowSwitch.disabled = true;
          api('/api/theme-text-shadow', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: enabled }),
          }).then(function (d) { shadowSwitch.checked = d.enabled; }).catch(function (e) {
            shadowSwitch.checked = !enabled;
            toast('文字阴影设置失败: ' + (e.message || e), true, root);
          }).finally(function () { shadowSwitch.disabled = false; });
        });
        api('/api/theme-text-shadow').then(function (d) {
          shadowSwitch.checked = d.enabled;
        }).catch(function (e) {
          toast('读取文字阴影失败: ' + (e.message || e), true, root);
        }).finally(function () { shadowSwitch.disabled = false; });
      }
      var dockSwitch = themePane.querySelector('#wbs-fab-auto-dock');
      if (dockSwitch) {
        dockSwitch.checked = fabQuietMode.isEnabled();
        dockSwitch.addEventListener('change', function () { fabQuietMode.setEnabled(this.checked); });
      }
      var liteSwitch = themePane.querySelector('#wbs-lite-mode');
      if (liteSwitch) {
        liteSwitch.checked = wbsLiteModeActive();
        liteSwitch.addEventListener('change', function () { setLiteMode(this.checked); });
      }
      var usageSummarySwitch = themePane.querySelector('#wbs-sess-usage-summary');
      if (usageSummarySwitch) {
        usageSummarySwitch.checked = conversationUsageEnabled;
        usageSummarySwitch.addEventListener('change', function () {
          sessState.usageSummary = !!this.checked;
          setConversationUsageEnabled(sessState.usageSummary);
        });
      }
      // 会话指标是一个拨动开关，change 由 wireUsagePlacementZones 统一代理。
      wireUsagePlacementZones();
      syncUsageAppearanceControls();
      wireWallpaperRotation();
      // 壁纸通过下方来源按钮管理，主题单选项使用 change 事件。
      themePane.addEventListener('click', function (e) {
        var t = e.target;
        var srcBtn = t.closest ? t.closest('.wbs-bg-src') : null;
        if (srcBtn) {
          themePane.querySelectorAll('.wbs-bg-src').forEach(function (b) { b.classList.toggle('active', b === srcBtn); });
          var src = srcBtn.getAttribute('data-src');
          themePane.querySelectorAll('.wbs-bg-panel').forEach(function (p) { p.style.display = p.getAttribute('data-src-panel') === src ? '' : 'none'; });
          return;
        }
        var up = t.closest ? t.closest('#wbs-bg-upload, #wbs-theme-upload') : null;
        if (up) { var f = themePane.querySelector('#wbs-theme-file'); if (f) f.click(); return; }
        var removeAvatar = t.closest ? t.closest('[data-avatar-delete]') : null;
        if (removeAvatar) {
          e.preventDefault();
          // 删除不可撤销，先确认；确认后若删的是当前程序图标，再按恢复链路刷新图标
          requestAvatarDelete(removeAvatar.getAttribute('data-avatar-delete'));
          return;
        }
        var av = t.closest ? t.closest('#wbs-avatar-upload') : null;
        if (av) { var af = themePane.querySelector('#wbs-avatar-file'); if (af) af.click(); return; }
        var aedit = t.closest ? t.closest('#wbs-avatar-edit') : null;
        if (aedit) { openAvatarEditor(); return; }
      });
      themePane.addEventListener('change', function (e) {
        var t = e.target;
        if (t && t.name === 'wbs-theme-style' && t.checked) {
          selectThemeStyle(t.value);
          return;
        }
        if (t && t.name === 'wbs-theme' && t.checked) {
          selectThemeMode(t.value);
          return;
        }
        if (t && t.name === 'wbs-avatar-preset') {
          var nextPick = t.value;
          var prevPick = avatarLibrary.snapshot().selected;
          if (nextPick === prevPick) return;
          // 弹窗没关之前库里还是旧值，2 秒轮询会把选中环拨回去；先记下待切换项，让选中态停在刚点的那格
          avatarPendingPick = nextPick;
          applyAvatar();
          // 先提示再切换：取消就把选中项退回原样，不切过去
          gateIconChange(function () {
            avatarPendingPick = '';
            try { avatarLibrary.select(nextPick); }
            catch (_) { toast('图标保存失败 请清理存储空间后重试', true, root); }
            applyAvatar();
            if (nextPick === 'workdaddy') { restoreAvatarProgramIcon({ onSettled: function () { finishIconChange(); } }); return; }
            applyAvatarIconFromMeta(avatarLibrary.metaOf(nextPick), nextPick, avatarLibrary.srcOf(nextPick));
            finishIconChange();
          }, function () {
            avatarPendingPick = '';
            var back = themePane.querySelector('input[name="wbs-avatar-preset"][value="' + prevPick + '"]');
            if (back) back.checked = true;
            applyAvatar();
          });
          return;
        }
        if (t && t.id === 'wbs-theme-file') {
          var file = t.files && t.files[0];
          if (!file) return;
          var reader = new FileReader();
          reader.onload = function () { replaceThemeBg(reader.result); };
          reader.readAsDataURL(file);
          t.value = '';
        }
        if (t && t.id === 'wbs-avatar-file') {
          var f2 = t.files && t.files[0];
          if (!f2) return;
          var reader2 = new FileReader();
          reader2.onload = function () {
            var imgEl = new Image();
            imgEl.onload = function () {
              try {
                var size = Math.min(imgEl.width, imgEl.height);
                var c = document.createElement('canvas');
                c.width = 96; c.height = 96;
                c.getContext('2d').drawImage(imgEl, (imgEl.width - size) / 2, (imgEl.height - size) / 2, size, size, 0, 0, 96, 96);
                var dataUrl = c.toDataURL('image/webp', 0.85);
                if (!alive) return;
                avatarLibrary.add(dataUrl);
                applyAvatar();
                toast('图标已更新 ✓', false, root);
              } catch (e) {
                toast('图标保存失败 请清理存储空间后重试', true, root);
              }
            };
            imgEl.onerror = function () { if (alive) toast('图标图片读取失败', true, root); };
            imgEl.src = reader2.result;
          };
          reader2.onerror = function () { if (alive) toast('图标图片读取失败', true, root); };
          reader2.readAsDataURL(f2);
          t.value = '';
        }
      });
      loadThemes();
      // 背景蒙版滑块：拖动防抖 300ms 调 /api/mask（daemon 保存 + 重应用主题）
      var maskRange = themePane.querySelector('#wbs-mask-range');
      var maskVal = themePane.querySelector('#wbs-mask-val');
      var maskTimer = null;
      if (maskRange) {
        maskRange.addEventListener('input', function () {
          var pct = parseInt(this.value, 10) || 0;
          if (maskVal) maskVal.textContent = pct + '%';
          this.style.setProperty('--wbs-slider-pct', pct + '%');
          clearTimeout(maskTimer);
          maskTimer = setBuildTimeout(function () {
            api('/api/mask', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ opacity: pct / 100 }),
            }).catch(function (e) {
              toast('蒙版设置失败: ' + (e.message || e), true, root);
            });
          }, 300);
        });
        api('/api/mask').then(function (d) {
          if (d && typeof d.opacity === 'number') {
            var pct = Math.round(d.opacity * 100);
            maskRange.value = String(pct);
            maskRange.style.setProperty('--wbs-slider-pct', pct + '%');
            if (maskVal) maskVal.textContent = pct + '%';
          }
        }).catch(function () {});
      }
      // 背景毛玻璃滑块：拖动防抖 300ms 调 /api/blur（daemon 保存 + 重应用主题）
      var blurRange = themePane.querySelector('#wbs-bg-blur-range');
      var blurVal = themePane.querySelector('#wbs-bg-blur-val');
      var blurTimer = null;
      if (blurRange) {
        blurRange.addEventListener('input', function () {
          var pct = parseInt(this.value, 10) || 0;
          if (blurVal) blurVal.textContent = pct + '%';
          this.style.setProperty('--wbs-slider-pct', pct + '%');
          clearTimeout(blurTimer);
          blurTimer = setBuildTimeout(function () {
            api('/api/blur', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ blur: pct / 100 }),
            }).catch(function (e) {
              toast('毛玻璃设置失败: ' + (e.message || e), true, root);
            });
          }, 300);
        });
        api('/api/blur').then(function (d) {
          if (d && typeof d.blur === 'number') {
            var pct = Math.round(d.blur * 100);
            blurRange.value = String(pct);
            blurRange.style.setProperty('--wbs-slider-pct', pct + '%');
            if (blurVal) blurVal.textContent = pct + '%';
          }
        }).catch(function () {});
      }
      // 自定义背景图上传区：点击 / 拖拽
      var bgUpload = themePane.querySelector('#wbs-bg-upload');
      if (bgUpload) {
        bgUpload.addEventListener('dragover', function (e) {
          e.preventDefault();
          this.classList.add('drag');
        });
        bgUpload.addEventListener('dragleave', function () { this.classList.remove('drag'); });
        bgUpload.addEventListener('drop', function (e) {
          e.preventDefault();
          this.classList.remove('drag');
          var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (!f) return;
          if (!/^image\/(png|jpe?g|webp)$/i.test(f.type)) { toast('仅支持 PNG / JPG / WebP', true, root); return; }
          var reader = new FileReader();
          reader.onload = function () { replaceThemeBg(reader.result); };
          reader.readAsDataURL(f);
        });
      }
    }
    var wallpaperRotationState = null;
    var wallpaperRotationBusy = false;
    var wallpaperRotationDraft = false;
    var wallpaperRotationReadSerial = 0;
    function renderWallpaperRotation(info) {
      if (!alive || !themePane || !info) return;
      var previous = wallpaperRotationState;
      wallpaperRotationState = info;
      var random = info.mode === 'random';
      if (random && (!previous || previous.mode !== 'random')) {
        themePane.querySelectorAll('.wbs-bg-src').forEach(function (button) { button.classList.toggle('active', button.getAttribute('data-src') === 'custom'); });
        themePane.querySelectorAll('.wbs-bg-panel').forEach(function (panel) { panel.style.display = panel.getAttribute('data-src-panel') === 'custom' ? '' : 'none'; });
      }
      themePane.querySelectorAll('input[name="wbs-wallpaper-mode"]').forEach(function (input) { input.checked = input.value === info.mode; });
      var randomPanel = themePane.querySelector('#wbs-wallpaper-random');
      var manualPanel = themePane.querySelector('#wbs-wallpaper-manual');
      if (!randomPanel) return;
      randomPanel.hidden = !random;
      manualPanel.hidden = random;
      var directory = themePane.querySelector('#wbs-wallpaper-directory');
      if (document.activeElement !== directory) directory.value = info.directory || '';
      directory.title = info.directory || '';
      var interval = themePane.querySelector('#wbs-wallpaper-interval');
      var minutes = themePane.querySelector('#wbs-wallpaper-minutes');
      if (document.activeElement !== interval && document.activeElement !== minutes) {
        interval.value = [1,3,5,10,30,60].indexOf(info.intervalMinutes) >= 0 ? String(info.intervalMinutes) : 'custom';
        minutes.value = info.intervalMinutes;
      }
      themePane.querySelector('#wbs-wallpaper-custom-wrap').hidden = interval.value !== 'custom';
      var status = themePane.querySelector('#wbs-wallpaper-status');
      status.textContent = !info.directory ? '请选择壁纸文件夹' : info.error || (info.paused ? '已暂停 恢复毛玻璃主题后继续' : (info.current ? '当前 ' + info.current : '等待应用壁纸'));
      status.title = status.textContent;
      status.dataset.error = info.error ? '1' : '0';
      themePane.querySelector('#wbs-wallpaper-next').disabled = wallpaperRotationBusy || !random || !info.directory || info.paused;
    }
    function loadWallpaperRotation() {
      if (!themePane || !themePane.querySelector('#wbs-wallpaper-random') || wallpaperRotationBusy || wallpaperRotationDraft) return;
      var serial = ++wallpaperRotationReadSerial;
      return api('/api/wallpaper-rotation').then(function (info) {
        if (serial === wallpaperRotationReadSerial && !wallpaperRotationBusy) renderWallpaperRotation(info);
      }).catch(function () {});
    }
    function wireWallpaperRotation() {
      var panel = themePane.querySelector('#wbs-wallpaper-random');
      if (!panel || panel.dataset.wired) return;
      panel.dataset.wired = '1';
      var directory = themePane.querySelector('#wbs-wallpaper-directory');
      var interval = themePane.querySelector('#wbs-wallpaper-interval');
      var minutes = themePane.querySelector('#wbs-wallpaper-minutes');
      var pick = themePane.querySelector('#wbs-wallpaper-pick');
      var next = themePane.querySelector('#wbs-wallpaper-next');
      function busy(value) {
        wallpaperRotationBusy = value;
        wallpaperRotationReadSerial++;
        themePane.querySelectorAll('input[name="wbs-wallpaper-mode"],#wbs-wallpaper-random input,#wbs-wallpaper-random select,#wbs-wallpaper-random button').forEach(function (node) { node.disabled = value; });
        if (!value && wallpaperRotationState) next.disabled = wallpaperRotationState.mode !== 'random' || !wallpaperRotationState.directory || wallpaperRotationState.paused;
      }
      function choose() {
        return api('/api/wallpaper-rotation/pick', { method: 'POST' }).then(function (info) {
          if (!alive || info.cancelled) return false;
          directory.value = info.directory;
          return true;
        });
      }
      function save(mode, shouldPick) {
        if (wallpaperRotationBusy) return;
        busy(true);
        var prepare = shouldPick ? choose() : Promise.resolve(true);
        return prepare.then(function (proceed) {
          if (!proceed || !alive) return;
          return api('/api/wallpaper-rotation', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: mode, directory: directory.value.trim(), intervalMinutes: Number(interval.value === 'custom' ? minutes.value : interval.value) })
          }).then(function (info) { wallpaperRotationDraft = false; renderWallpaperRotation(info); });
        }).catch(function (e) { if (alive) toast(e.message || '壁纸设置保存失败', true, root); })
          .finally(function () { if (!alive) return; busy(false); if (wallpaperRotationState) renderWallpaperRotation(wallpaperRotationState); else loadWallpaperRotation(); });
      }
      themePane.querySelectorAll('input[name="wbs-wallpaper-mode"]').forEach(function (radio) {
        radio.addEventListener('change', function () {
          if (!radio.checked) return;
          if (radio.value === 'random' && !directory.value.trim()) {
            wallpaperRotationDraft = true;
            renderWallpaperRotation(Object.assign({}, wallpaperRotationState, { mode: 'random', directory: '', current: '', paused: false }));
            return;
          }
          wallpaperRotationDraft = false;
          save(radio.value);
        });
      });
      pick.addEventListener('click', function () { save('random', true); });
      directory.addEventListener('change', function () { save('random'); });
      interval.addEventListener('change', function () {
        themePane.querySelector('#wbs-wallpaper-custom-wrap').hidden = interval.value !== 'custom';
        if (interval.value === 'custom') { minutes.focus(); minutes.select(); } else save('random');
      });
      minutes.addEventListener('change', function () { save('random'); });
      next.addEventListener('click', function () {
        if (wallpaperRotationBusy) return;
        busy(true);
        api('/api/wallpaper-rotation/next', { method: 'POST' }).then(renderWallpaperRotation)
          .catch(function (e) { if (alive) toast(e.message || '切换壁纸失败', true, root); }).finally(function () { busy(false); });
      });
      loadWallpaperRotation();
    }
    setBuildInterval(function () { if (state.open && themePane && themePane.style.display !== 'none') loadWallpaperRotation(); }, 15000);

    // 官方壁纸网格：加载 /api/wallpapers，渲染缩略图，点击切换背景图
    // file:// 页面无法直接 <img src="http://...">（Electron 拦截），改为 fetch → blob → objectURL 预览
    // 面板高度归用户所有：不再按主题页锁定 650，切 tab 只切内容，高度沿用拖拽结果。
    var wallpaperPreviewUrls = [];
    var wallpaperPreviewSerial = 0;
    function releaseWallpaperPreviews() {
      wallpaperPreviewSerial++;
      wallpaperPreviewUrls.forEach(function (url) { URL.revokeObjectURL(url); });
      wallpaperPreviewUrls = [];
    }
    registerDisposer(releaseWallpaperPreviews);
    registerDisposer(function () { if (window.__wbsWallpaperRuntime) window.__wbsWallpaperRuntime.dispose(); });
    function loadWallpapers(force) {
      var grid = root.querySelector('#wbs-wallpapers');
      var cgrid = root.querySelector('#wbs-custom-wallpapers');
      if (!grid && !cgrid) return;
      if (grid && grid.dataset.loaded && !force) return;
      releaseWallpaperPreviews();
      var previewSerial = wallpaperPreviewSerial;
      if (grid) grid.dataset.loaded = '1';
      var base = API.replace(/\/api\/?$/, '');
      var wallpaperRequest = api('/api/wallpapers');
      var wallpaperTimeout = new Promise(function (_, reject) {
        setTimeout(function () { reject(new Error('壁纸请求超时')); }, 8000);
      });
      Promise.race([wallpaperRequest, wallpaperTimeout]).then(function (d) {
        if (!alive || previewSerial !== wallpaperPreviewSerial) return;
        var list = d.wallpapers || [];
        var customList = d.customWallpapers || [];
        var current = d.currentWallpaper || null;
        if (grid) {
          if (!list.length) { grid.innerHTML = '<div class="wbs-wp-loading">暂无官方壁纸</div>'; }
          else {
            var html = '';
            list.forEach(function (w) {
              var wallpaperUrl = base + '/wallpapers/' + encodeURIComponent(w.name);
              html +=
                '<div class="wbs-wp' + (current === w.name ? ' active' : '') + '" data-wp="' + escAttr(w.name) + '" title="' + escAttr(w.title) + '">' +
                '<div class="wbs-wp-thumb"><img data-src="' + escAttr(wallpaperUrl) + '" alt="' + escAttr(w.title) + '" loading="lazy"></div>' +
                '<div class="wbs-wp-badge">' + esc(String(w.name).replace(/\D/g, '').replace(/^0+/, '') || w.title) + '</div>' +
                '</div>';
            });
            grid.innerHTML = html;
          }
        }
        if (cgrid) {
          if (!customList.length) { cgrid.innerHTML = '<div class="wbs-wp-loading">还没有自定义壁纸 先上传一张</div>'; }
          else {
            var chtml = '';
            customList.forEach(function (w) {
              var wallpaperUrl = base + '/wallpapers/' + encodeURIComponent(w.name);
              chtml +=
                '<div class="wbs-wp wbs-wp-custom' + (current === w.name ? ' active' : '') + '" data-wp="' + escAttr(w.name) + '" title="' + escAttr(w.title) + '">' +
                '<button class="wbs-wp-del" type="button" title="删除壁纸" data-del="' + escAttr(w.name) + '"><span class="wbs-wp-del-ico"></span></button>' +
                '<div class="wbs-wp-thumb"><img data-src="' + escAttr(wallpaperUrl) + '" alt="' + escAttr(w.title) + '" loading="lazy"></div>' +
                '</div>';
            });
            cgrid.innerHTML = chtml;
          }
        }
        // 逐张 fetch → blob → objectURL 预览（no-store 防 HTTP 缓存旧图——图库重建后同名文件内容会变）
        var allGrids = [grid, cgrid].filter(Boolean);
        allGrids.forEach(function (g) {
          g.querySelectorAll('.wbs-wp-thumb img').forEach(function (im) {
            fetch(im.getAttribute('data-src'), { cache: 'no-store' })
              .then(function (r) { return r.ok ? r.blob() : Promise.reject(new Error('HTTP ' + r.status)); })
              .then(function (blob) {
                if (!alive || previewSerial !== wallpaperPreviewSerial || !im.isConnected) return;
                var url = URL.createObjectURL(blob); wallpaperPreviewUrls.push(url); im.src = url;
              })
              .catch(function () {
                im.alt = '加载失败';
                im.style.opacity = '.25';
              });
          });
        });
        // 官方/自定义壁纸点击切换（互斥高亮：切换后重载两侧网格同步选中态）
        allGrids.forEach(function (g) {
          g.querySelectorAll('.wbs-wp').forEach(function (card) {
            card.addEventListener('click', function () {
              var name = card.getAttribute('data-wp');
              if (card.classList.contains('busy')) return;
              card.classList.add('busy');
              var target = themeSelectValue();
              api('/api/theme-bg', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: target, wallpaper: name }),
              }).then(function (r) {
                if (!r || !r.ok) throw new Error((r && r.error) || '切换壁纸失败');
                toast('已应用壁纸 ' + (card.getAttribute('title') || name) + '', false, root);
                loadWallpapers(true);
                loadWallpaperRotation();
              }).catch(function (e) {
                toast('切换壁纸失败: ' + (e.message || e), true, root);
              }).finally(function () { card.classList.remove('busy'); });
            });
          });
        });
        // 自定义壁纸删除（仅 custom 网格）：直接删文件 + 刷新；删除的是当前壁纸时提示
        if (cgrid) {
          cgrid.querySelectorAll('.wbs-wp-del').forEach(function (btn) {
            btn.addEventListener('click', function (ev) {
              ev.stopPropagation();
              var name = btn.getAttribute('data-del');
              var card = btn.closest('.wbs-wp');
              if (card && card.classList.contains('busy')) return;
              api('/api/custom-wallpapers?name=' + encodeURIComponent(name), { method: 'DELETE' }).then(function (r) {
                if (!r || !r.ok) throw new Error((r && r.error) || '删除失败');
                if (name === current) toast('已删除当前壁纸 背景保留不变', false, root);
                else toast('已删除壁纸', false, root);
                loadWallpapers(true);
              }).catch(function (e) {
                toast('删除壁纸失败: ' + (e.message || e), true, root);
              });
            });
          });
        }
      }).catch(function () {
        if (grid) grid.dataset.loaded = '';
        if (grid) grid.innerHTML = '<div class="wbs-wp-loading">壁纸加载失败 daemon 不可达 </div>';
        if (cgrid) cgrid.innerHTML = '<div class="wbs-wp-loading">壁纸加载失败 daemon 不可达 </div>';
      });
    }

    function setOpen(open, options) {
      // 独立应用是整窗面板 不存在收起成悬浮机器人图标的状态 始终保持在窗口内展开
      if (!open && WDD_STANDALONE) return;
      if (open) {
        // 打开 WorkDaddy 面板时，复制会话进度提示会遮挡面板入口区域，立即收起并停止后续轮询。
        if (typeof closeSessionCopyNotice === 'function') closeSessionCopyNotice();
        if (state.sessionCopyNoticePollTimer) {
          clearTimeout(state.sessionCopyNoticePollTimer);
          state.sessionCopyNoticePollTimer = null;
        }
      }
      if (open && window.__wbsAutomationInputActive) {
        toast('正在输入或切换账号 请稍后打开面板', false, root);
        return;
      }
      var newlyOpened = open && !state.open;
      // 面板还不可见时应用最新到期顺序；首次加载/切换后的积分批次另行校正一次。
      if (newlyOpened && CAPS.accounts) {
        state.activityRetryUsed = false;
        sortAccountsByCreditExpiry();
        reorderAccountCards();
      }
      if (!open && typeof closeAccountNotePopover === 'function') closeAccountNotePopover();
      // 行菜单打开时是挂在 body 上的浮层，面板收起必须一并摘掉，否则会留在屏幕上。
      if (!open && typeof closeSessRowMenu === 'function') closeSessRowMenu();
      state.open = open;
      panel.classList.toggle('show', open);
      // 面板打开时把宿主顶栏的 drag 区变成可点击，关闭后立刻还原（见样式里那条 no-drag 规则）。
      try {
        if (open) document.documentElement.setAttribute('data-wbs-panel-open', '1');
        else document.documentElement.removeAttribute('data-wbs-panel-open');
      } catch (_e) {}
      fab.classList.toggle('hidden', open); // 打开时隐藏按钮
      // 面板打开期间机器人不参与定位（侧栏/会话区可能已变），关闭后立即按当前会话区边界重排。
      if (!open) scheduleFabPos();
      if (typeof automationStop !== 'undefined' && automationStop && typeof automationStopState !== 'undefined') {
        automationStop.hidden = open || !automationStopState.runId;
        if (!automationStop.hidden) syncAutomationStopPosition();
      }
      fabQuietMode.wake();
      if (open) {
        if (newlyOpened) {
          refreshSessionsSilently();
        }
        if (newlyOpened && typeof automationPane !== 'undefined' && automationPane && automationPane.__wbsRefreshDiscovery) automationPane.__wbsRefreshDiscovery();
        else if (newlyOpened && typeof preloadAutomationDiscovery === 'function') preloadAutomationDiscovery().catch(function () {});
        if (newlyOpened && !(options && options.automation)) api('/api/automations/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'panelOpened' }) }).catch(function () {});
        if (newlyOpened) state.dailyProgressForceNext = true;
        var panelRefresh = refresh();
        if (newlyOpened && CAPS.accounts) {
          // Refresh every backup account after the initial snapshot. The daemon
          // applies its daily keepalive/near-expiry policy and coalesces repeats;
          // a second snapshot updates displayed expiry times after rotated tokens.
          Promise.resolve(panelRefresh).then(function () {
            return api('/api/accounts/refresh-tokens', {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
            });
          }).then(function (result) {
            if (!alive || !state.open || !result || Number(result.refreshed) <= 0) return;
            refresh();
          }).catch(function () {});
        }
        checkForUpdate(false); // 面板打开时检查；启动时另有强制检查，60 秒内不重复请求
      } else {
        if (typeof hideCreditTooltip === 'function') hideCreditTooltip();
        if (typeof hideTokenTooltip === 'function') hideTokenTooltip();
        if (typeof closeDailyProgressPopover === 'function') closeDailyProgressPopover();
        state.accountRefreshId = (state.accountRefreshId || 0) + 1;
        state.activityRunId++;
        state.creditRunId++;
        state.dailyProgressRunId++;
      }
    }

    function setupFabDrag() {
      var handle = fab.querySelector('.wbs-fab .button.up');
      if (!handle) return;
      fab.style.touchAction = 'none';
      fab.style.userSelect = 'none';
      handle.style.touchAction = 'none';
      listen(handle, 'pointerdown', function (e) {
        if (e.button !== undefined && e.button !== 0) return;
        if (e.stopPropagation) e.stopPropagation();
        fab.classList.add('is-dragging');
        fabQuietMode.wake();
        var rect = fab.getBoundingClientRect();
        fabDrag = {
          pointerId: e.pointerId,
          startY: e.clientY,
          startX: e.clientX,
          startRight: window.innerWidth - rect.right,
          startBottom: window.innerHeight - rect.bottom,
        };
        fabDragMoved = false;
        fabDragSuppressClick = false;
        try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      });
      listen(handle, 'pointermove', function (e) {
        if (!fabDrag || e.pointerId !== fabDrag.pointerId) return;
        if (e.stopPropagation) e.stopPropagation();
        var deltaX = e.clientX - fabDrag.startX;
        var deltaY = e.clientY - fabDrag.startY;
        if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) >= FAB_DRAG_THRESHOLD) {
          fabDragMoved = true;
          fabDragSuppressClick = true;
        }
        applyFabPosition(fab, fabDrag.startRight - deltaX, fabDrag.startBottom - deltaY);
        syncAutomationStopPosition();
        if (e.preventDefault) e.preventDefault();
      });
      function finishFabDrag(e) {
        if (!fabDrag || (e && e.pointerId !== fabDrag.pointerId)) return;
        if (e && e.stopPropagation) e.stopPropagation();
        var rect = fab.getBoundingClientRect();
        var bottom = clampFabBottom(window.innerHeight - rect.bottom, rect.height || 32);
        // 释放后水平吸附回最近的会话区边缘（左或右），垂直位置保留。
        var side = fabDockSide;
        if (fabDragMoved) {
          var bounds = fabConversationBounds();
          var centerX = rect.left + rect.width / 2;
          side = centerX > (bounds.left + bounds.right) / 2 ? 'right' : 'left';
          rememberFabDockSide(side);
        }
        if (fabSnapTimer !== null) {
          clearTimeout(fabSnapTimer);
          fabSnapTimer = null;
        }
        fab.classList.remove('is-dragging');
        fab.classList.add('is-snapping');
        applyFabPosition(fab, fabAnchorOffsets(rect.width || 52, side).right, bottom);
        syncAutomationStopPosition();
        try { localStorage.setItem(fabPositionKey(), String(Math.round(bottom))); } catch (_) {}
        fabDrag = null;
        fabQuietMode.wake();
        fabSnapTimer = setBuildTimeout(function () {
          fabSnapTimer = null;
          fab.classList.remove('is-snapping');
        }, 620);
      }
      listen(handle, 'pointerup', finishFabDrag);
      listen(handle, 'pointercancel', finishFabDrag);
      listen(handle, 'lostpointercapture', function () {
        if (fabDrag) finishFabDrag();
      });
    }

    var fabQuietMode = createFabQuietMode({
      fab: fab, window: window, document: document, listen: listen,
      storage: localStorage, settingKey: 'wbs-fab-auto-dock-' + PROFILE_ID,
      isDragging: function () { return !!fabDrag; },
      dockSide: function () { return fabDockSide; },
      bounds: fabConversationBounds,
    });
    registerDisposer(fabQuietMode.destroy);
    setupFabDrag();
    fab.addEventListener('click', function (e) {
      if (fabDragSuppressClick || fabDragMoved) {
        fabDragSuppressClick = false;
        fabDragMoved = false;
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        return;
      }
      setOpen(true);
    });
    root.querySelector('[data-act="close"]').addEventListener('click', function () { setOpen(false); });

    function closePanelOnOutsidePointerDown(event) {
      if (!state.open || (event.button !== undefined && event.button !== 0)) return;
      // Popovers can be portaled to body. Treat those and modal masks as part
      // of the panel, including controls inside a shadow root's composed path.
      var path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      for (var i = 0; i < path.length; i++) {
        var node = path[i];
        if (!node) continue;
        if (node === root || (node.nodeType && root.contains(node))) return;
        if (node.closest && node.closest('[data-wbs-panel-overlay],.wbs-modal-mask,.wbs-panel-modal-mask')) return;
      }
      setOpen(false);
    }
    listen(document, 'pointerdown', closePanelOnOutsidePointerDown, true);

    // 供 daemon 程序化开合面板：等价于「点机器人按钮/点关闭按钮」，复用同一 setOpen，
    // 保证 DOM(.show/.hidden) 与 state.open 始终一致、完全可逆，不做任何 display 硬改。
    // daemon 经 CDP dispatch: window.dispatchEvent(new CustomEvent('workdaddy:panel-open',{detail:{open:boolean}}))
    var panelOpenBridge = function (event) {
      var detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
      var open = !!detail.open;
      if (open !== state.open) setOpen(open, detail);
    };
    listen(window, 'workdaddy:panel-open', panelOpenBridge);
    registerDisposer(function () { try { window.removeEventListener('workdaddy:panel-open', panelOpenBridge); } catch (_) {} });

    // 登录新账号：弹窗二选一 —— 方法一 假退出当前账号 / 方法二 无感登录
    if (logoutBtn) logoutBtn.addEventListener('click', function () {
      if (this.disabled) return;
      openLoginChoice();
    });

    function closeLoginModal(mask) {
      if (mask && typeof mask.__wbsCancel === 'function') {
        var cancel = mask.__wbsCancel;
        mask.__wbsCancel = null;
        try { cancel(); } catch (_) {}
      }
      if (mask && mask.parentNode) mask.parentNode.removeChild(mask);
    }

    function importLocalLogin(mask, button) {
      if (button && button.disabled) return;
      var original = button ? button.textContent : '';
      if (button) {
        button.disabled = true;
        button.textContent = '导入中';
      }
      api('/api/accounts/import-local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).then(function (result) {
        var added = Number(result && result.added) || 0;
        closeLoginModal(mask);
        if (added > 0) {
          toast('已导入 ' + added + ' 个本机登录账号', false, root);
          if (typeof refreshSessionsSilently === 'function') refreshSessionsSilently();
          setBuildTimeout(refresh, 300);
        } else {
          toast('本机没有新的已登录账号', false, root);
          setBuildTimeout(refresh, 300);
        }
      }).catch(function (error) {
        if (button) {
          button.disabled = false;
          button.textContent = original;
        }
        toast('导入失败: ' + ((error && error.message) || error), true, root);
      });
    }

    function openLoginChoice() {
      closeLoginModal(panel && panel.querySelector('#wbs-login-modal'));
      var mask = document.createElement('div');
      mask.className = 'wbs-panel-modal-mask';
      mask.id = 'wbs-login-modal';
      // 独立应用无法注入宿主 登录统一走宿主登录页 只保留一个登录方式 用二次确认说明流程与效果
      if (WDD_STANDALONE) {
        var clientName = CAPS.clientName || 'WorkBuddy';
        mask.innerHTML =
          '<div class="wbs-login-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-login-modal-title">' +
          '<div class="wbs-login-modal-title" id="wbs-login-modal-title">登录新账号</div>' +
          '<div class="wbs-login-body" id="wbs-login-body">' +
          '<div class="wbs-login-standalone-desc">' +
          '<p>确认后会重启 ' + clientName + ' 并进入登录页 当前账号的登录态会先备份 不会过期</p>' +
          '<p>在 ' + clientName + ' 中完成登录后 新账号会自动加入账号列表并成为当前账号</p>' +
          '<p>原账号仍保留在列表中 可随时在账号卡片上点切换切回</p>' +
          '<p>如果官方客户端已登录目标账号 可直接导入本机登录态 无需重启和扫码</p>' +
          '</div></div>' +
          '<div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" id="wbs-login-import-local">导入本机已登录</button>' +
          '<button class="wbs-modal-btn" type="button" id="wbs-login-cancel">取消</button>' +
          '<button class="wbs-modal-btn wbs-modal-ok" type="button" id="wbs-login-confirm">确认登录</button></div>' +
          '</div>';
        (panel || root).appendChild(mask);
        var standaloneLoginBody = mask.querySelector('#wbs-login-body');
        mask.querySelector('#wbs-login-import-local').addEventListener('click', function () { importLocalLogin(mask, this); });
        mask.querySelector('#wbs-login-cancel').addEventListener('click', function () { closeLoginModal(mask); });
        mask.addEventListener('click', function (ev) { if (ev.target === mask) closeLoginModal(mask); });
        mask.querySelector('#wbs-login-confirm').addEventListener('click', function () {
          if (this.disabled) return;
          this.disabled = true;
          this.textContent = '处理中';
          startSeamlessLogin(mask, standaloneLoginBody);
        });
        return;
      }
      mask.innerHTML =
        '<div class="wbs-login-modal" role="dialog" aria-modal="true" aria-labelledby="wbs-login-modal-title">' +
        '<div class="wbs-login-modal-title" id="wbs-login-modal-title">选择登录方式</div>' +
        '<div class="wbs-login-body" id="wbs-login-body" role="radiogroup" aria-label="登录方式">' +
        '<label class="wbs-login-option selected" data-way="logout">' +
        '<input type="radio" name="wbs-login-way" value="logout" checked>' +
        '<span class="wbs-login-option-copy"><span class="wbs-login-option-title">假退出</span>' +
        '<span class="wbs-login-option-desc">以不让当前账号登录身份过期的方式切到登录页 可以登录新账号 也可以切回已登录账号</span></span>' +
        '</label>' +
        '<label class="wbs-login-option" data-way="seamless">' +
        '<input type="radio" name="wbs-login-way" value="seamless">' +
        '<span class="wbs-login-option-copy"><span class="wbs-login-option-title">无感登录</span>' +
        '<span class="wbs-login-option-desc">不退出 ' + (CAPS.clientName || 'WorkBuddy') + ' 在浏览器完成授权后新账号自动加入列表</span></span>' +
        '</label>' +
        '</div>' +
        '<div class="wbs-modal-actions"><button class="wbs-modal-btn" type="button" id="wbs-login-import-local">导入本机已登录</button>' +
        '<button class="wbs-modal-btn" type="button" id="wbs-login-cancel">取消</button>' +
        '<button class="wbs-modal-btn wbs-modal-ok" type="button" id="wbs-login-confirm">确定</button></div>' +
        '</div>';
      (panel || root).appendChild(mask);
      var body = mask.querySelector('#wbs-login-body');
      mask.querySelector('#wbs-login-import-local').addEventListener('click', function () { importLocalLogin(mask, this); });
      mask.querySelector('#wbs-login-cancel').addEventListener('click', function () { closeLoginModal(mask); });
      mask.addEventListener('click', function (ev) { if (ev.target === mask) closeLoginModal(mask); });

      var options = mask.querySelectorAll('.wbs-login-option');
      var syncSelected = function () {
        for (var i = 0; i < options.length; i++) {
          var input = options[i].querySelector('input');
          options[i].classList.toggle('selected', !!(input && input.checked));
        }
      };
      for (var oi = 0; oi < options.length; oi++) {
        options[oi].querySelector('input').addEventListener('change', syncSelected);
        options[oi].addEventListener('click', function () { syncSelected(); });
      }

      mask.querySelector('#wbs-login-confirm').addEventListener('click', function () {
        var confirmBtn = this;
        var selected = body.querySelector('input[name="wbs-login-way"]:checked');
        if (!selected || confirmBtn.disabled) return;
        if (selected.value === 'seamless') {
          startSeamlessLogin(mask, body);
          return;
        }
        confirmBtn.disabled = true;
        confirmBtn.textContent = '处理中';
        api('/api/logout', { method: 'POST' })
          .then(function () {
            closeLoginModal(mask);
            toast('' + (CAPS.clientName || 'WorkBuddy') + ' 即将退出并重新打开到登录页', false, root);
          })
          .catch(function (e) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = '确定';
            toast('退出失败: ' + (e.message || e), true, root);
          });
      });
    }

    function startSeamlessLogin(mask, body) {
      var pollTimer = null;
      var cancelled = false;
      var loginId = '';
      var loginDone = false;
      var loginPage = false;
      mask.__wbsCancel = function () {
        cancelled = true;
        if (pollTimer) clearTimeout(pollTimer);
        // 授权仍在等待时关闭弹窗 一并停止客户端里等待中的登录
        if (loginId && !loginDone) {
          api('/api/oauth/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ loginId: loginId }),
          })
            .then(function () {
              // 登录页方式取消后原账号会被切回 稍后刷新列表同步当前账号
              if (loginPage) setBuildTimeout(refresh, 2500);
            })
            .catch(function () {});
        }
      };
      body.innerHTML =
        '<div class="wbs-login-status" id="wbs-login-status">正在发起授权</div>';
      mask.querySelector('.wbs-modal-actions').innerHTML =
        '<button class="wbs-modal-btn" type="button" id="wbs-login-cancel2">取消</button>';
      mask.querySelector('#wbs-login-cancel2').addEventListener('click', function () {
        closeLoginModal(mask);
      });

      var statusEl = function () { return mask.querySelector('#wbs-login-status'); };
      var setStatus = function (text) {
        var el = statusEl();
        if (el && el.textContent !== text) el.textContent = text;
      };
      var waitingText = '';
      var cancelLogin = mask.__wbsCancel;
      api('/api/oauth/start', { method: 'POST' })
        .then(function (r) {
          loginId = String((r && r.loginId) || '');
          // 登录页方式 客户端已重启到登录页 由用户在客户端里扫码登录
          loginPage = !!(r && r.loginPage);
          // 发起返回前弹窗已关闭 立即停止刚唤起的登录
          if (cancelled) { cancelLogin(); return; }
          // 授权链接由 WorkDaddy 在系统浏览器打开 失败不阻断 客户端自己发起授权时没有授权链接
          if (r && r.verificationUri) {
            api('/api/open-url', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: r.verificationUri }),
            }).catch(function () {});
          }
          waitingText = loginPage
            ? (WDD_STANDALONE
              ? '客户端已重启到登录页 请在客户端完成登录 新账号会自动加入账号列表并成为当前账号 原账号仍保留可随时切回'
              : '客户端已重启到登录页 请在客户端扫码登录 新账号登录后会自动加入账号列表')
            : '已在系统浏览器打开授权页 扫码确认后新账号会加入账号列表';
          // 登录页方式的发起请求立即返回 客户端还在后台退出并重新打开 先提示重启中 就绪后由轮询切换成登录页提示
          setStatus(loginPage ? '正在重启客户端到登录页 请稍候 看到登录页后再登录' : waitingText);
          var poll = function () {
            if (cancelled) return;
            api('/api/oauth/poll?loginId=' + encodeURIComponent(r.loginId))
              .then(function (p) {
                if (cancelled) return;
                if (!p.done) {
                  if (loginPage && !p.restarting) setStatus(waitingText);
                  pollTimer = setTimeout(poll, p.restarting ? 700 : 1500);
                  return;
                }
                loginDone = true;
                if (p.result) {
                  var uid = String(p.result.uid || '').trim();
                  if (!uid) {
                    setStatus('授权成功 但未获取到新账号 UID 请关闭后重试');
                    return;
                  }
                  closeLoginModal(mask);
                  var addedName = resolveAccountLabel({ uid: uid, nickname: p.result.nickname }, p.result.nickname || uid);
                  toast(WDD_STANDALONE ? ('已登录 ' + addedName + ' 已加入账号列表并成为当前账号') : ('已登录 ' + addedName + ' 已加入账号列表'), false, root);
                  if (typeof refreshSessionsSilently === 'function') refreshSessionsSilently();
                  setBuildTimeout(refresh, 300);
                } else {
                  setStatus(p.error || '登录失败 请关闭后重试');
                }
              })
              .catch(function (e) {
                if (cancelled) return;
                setStatus('网络暂时失败 正在重试');
                pollTimer = setTimeout(poll, 1500);
              });
          };
          pollTimer = setTimeout(poll, 600);
        })
        .catch(function (e) {
          if (cancelled) return;
          setStatus('发起授权失败: ' + (e.message || e));
        });
    }

