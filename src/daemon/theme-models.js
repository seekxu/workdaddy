/* ================= 主题系统（WorkBuddy 换肤，VSCode theme 同构） =================
 * 原理：WorkBuddy 界面全部通过 CSS 变量（--wb-* / --wb-color-* / --dc-*）取色，
 * 主题 = 一组「变量 → 颜色」覆盖，注入为 :root 上的 <style> 即可全局换肤。
 * 每个主题一个 JSON 文件，字段：{ id, name, author, dark, colors: { '--wb-bg-primary': '#0d0d0f', ... } }
 */

const THEMES_DIR = path.join(DATA_DIR, 'themes');
// 官方背景图库：面板「主题」页的默认壁纸（wallpaper-01.webp ~ wallpaper-NN.webp）
const WALLPAPERS_DIR = path.join(THEMES_DIR, 'wallpapers');
// 自定义壁纸只认文件头：data URL 前缀和文件名都可以伪造，落盘的必须是真正的图片。
// 支持面板实际会产生的 webp，以及 png/jpeg/gif 三种常见格式。
function sniffWallpaperImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  const gifHead = buf.toString('ascii', 0, 6);
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') return 'gif';
  return null;
}
const wallpaperRotation = createWallpaperRotation({
  configFile: path.join(DATA_DIR, 'wallpaper-rotation.json'),
  isActive: () => !!(PROFILE.capabilities.theme && STANDALONE_WINDOW && readSavedThemeId() === 'nebula'),
  invalidate: async () => {},
  apply: async (image) => {
    // 独立应用没有渲染进程可注入：把轮换到的壁纸直接写进主题背景文件，页面轮询 /panel/theme 自动切换
    try {
      const opened = await wallpaperRotation.openImage(image.key);
      try {
        const chunks = [];
        for await (const chunk of opened.handle.createReadStream({ start: 0 })) chunks.push(chunk);
        const buf = Buffer.concat(chunks);
        const dir = path.join(THEMES_DIR, readSavedThemeId() || 'nebula');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'background.webp'), buf);
        return true;
      } finally { try { await opened.handle.close(); } catch (_) {} }
    } catch (e) {
      log('[theme] 独立应用轮换壁纸写入失败: ' + ((e && e.message) || e));
      return false;
    }
  },
});


/** 内置资产源目录（首次启动初始化的来源，WorkDaddy.app 自包含打包）：
 * 1) 脚本同目录 builtin/（app 内置模式：Contents/Resources/scripts/builtin）
 * 2) 项目模式：<项目>/WorkDaddy.app/Contents/Resources/scripts/builtin
 */
function builtinAssetsDir() {
  const cands = [
    path.join(__dirname, 'builtin'),
    path.join(__dirname, '..', 'WorkDaddy.app', 'Contents', 'Resources', 'scripts', 'builtin'),
  ];
  if (process.env.WBSWITCH_DIR) {
    cands.push(path.join(process.env.WBSWITCH_DIR, 'WorkDaddy.app', 'Contents', 'Resources', 'scripts', 'builtin'));
  }
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, 'nebula', 'theme.json')) && fs.existsSync(path.join(c, 'wallpapers'))) return c;
    } catch (_) {}
  }
  return null;
}

function builtinWallpaperSource(baseDir, fileName) {
  return path.join(baseDir, 'wallpapers', fileName);
}

/** 内置资产同步：官方壁纸 + WorkDaddy 主题 + 默认蒙版 10%
 * 幂等：官方 wallpaper-*.webp 由应用管理，内置内容变化时刷新；custom-* 与用户主题不覆盖。
 * nebula 主题和背景仅在缺失时安装，避免覆盖用户后来选择的主题配色或背景。
 */
function initBuiltinAssets() {
  if (!PROFILE.capabilities.theme) return;
  try {
    const src = builtinAssetsDir();
    if (!src) {
      log('[init] 未找到内置资产目录 builtin/ 跳过初始化');
      return;
    }
    // 1) 内置官方壁纸 → themes/wallpapers/（缺失时补齐、应用升级内容变化时刷新）
    const wpSrc = path.join(src, 'wallpapers');
    if (fs.existsSync(wpSrc)) {
      const files = fs.readdirSync(wpSrc).filter((f) => /\.webp$/i.test(f)).sort();
      if (files.length) {
        fs.mkdirSync(WALLPAPERS_DIR, { recursive: true });
        let added = 0;
        let updated = 0;
        for (const f of files) {
          const source = builtinWallpaperSource(src, f);
          const dest = path.join(WALLPAPERS_DIR, f);
          if (!fs.existsSync(dest)) {
            fs.copyFileSync(source, dest);
            added++;
          } else if (Buffer.compare(fs.readFileSync(source), fs.readFileSync(dest)) !== 0) {
            fs.copyFileSync(source, dest);
            updated++;
          }
        }
        if (added || updated) log(`[init] 同步内置壁纸 新增 ${added} 张 更新 ${updated} 张 -> ${WALLPAPERS_DIR}`);
      }
    }
    // 2) WorkDaddy 主题（nebula）→ themes/nebula/（缺失才安装，已有不动）
    const thSrc = path.join(src, 'nebula');
    const thDst = path.join(THEMES_DIR, 'nebula');
    if (fs.existsSync(path.join(thSrc, 'theme.json'))) {
      const themeJson = path.join(thDst, 'theme.json');
      if (!fs.existsSync(themeJson)) {
        fs.mkdirSync(thDst, { recursive: true });
        fs.copyFileSync(path.join(thSrc, 'theme.json'), themeJson);
        log('[init] 已安装 WorkDaddy 主题 nebula');
      }
      const bgSrc = builtinWallpaperSource(src, 'wallpaper-06.webp');
      const bgDst = path.join(thDst, 'background.webp');
      if (fs.existsSync(bgSrc) && !fs.existsSync(bgDst)) {
        fs.copyFileSync(bgSrc, bgDst);
        log('[init] 已补齐 nebula 主题背景图');
      }
    }
    // 3) 默认蒙版 10%（仅当 mask.json 不存在，不覆盖用户设置）
    const maskFile = path.join(DATA_DIR, 'mask.json');
    if (!fs.existsSync(maskFile)) {
      fs.writeFileSync(maskFile, JSON.stringify({ opacity: 0.1 }, null, 2));
      log('[init] 首次初始化 背景蒙版默认 10% -> mask.json');
    }
    // 4) 背景毛玻璃默认关闭（仅当配置不存在，不覆盖用户设置）
    if (!fs.existsSync(BACKGROUND_BLUR_FILE)) {
      fs.writeFileSync(BACKGROUND_BLUR_FILE, JSON.stringify({ blur: 0 }, null, 2));
      log('[init] 首次初始化 背景毛玻璃默认 0% -> background-blur.json');
    }
    // 5) 默认主题 → 浅色主题（仅当 profile 从未设置过主题）
    const curFile = path.join(DATA_DIR, 'current-theme.json');
    if (!fs.existsSync(curFile)) {
      fs.writeFileSync(curFile, JSON.stringify({ id: 'default', at: new Date().toISOString() }, null, 2));
      log('[init] 首次初始化 默认主题 -> 浅色主题 default');
    }
  } catch (e) {
    log('[init] 首次初始化失败: ' + e.message);
  }
}

function themeHexToRgb(hex) {
  const h = String(hex || '').replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [parseInt(n.slice(0, 2), 16) || 0, parseInt(n.slice(2, 4), 16) || 0, parseInt(n.slice(4, 6), 16) || 0];
}
function themeRgba(hex, alpha) {
  return 'rgba(' + themeHexToRgb(hex).join(',') + ',' + alpha + ')';
}
/** 六套主题样式外观：同一套令牌生成器，只换底色、文字色与强调色，保证深浅与对比度一致。 */
function buildTintedThemeColors(o) {
  const dark = !!o.dark;
  const bg = o.bg; const bg2 = o.bg2; const bg3 = o.bg3; const popover = o.popover;
  const border = o.border; const borderStrong = o.borderStrong; const bgHover = o.bgHover;
  const inputBg = o.inputBg; const text = o.text; const primary = o.primary;
  const primaryHover = o.primaryHover; const onPrimary = o.onPrimary;
  const aRgb = themeHexToRgb(primary).join(',');
  const textRgb = themeHexToRgb(text).join(',');
  const status = dark
    ? { success: '#5ddfb0', warning: '#f2b94d', error: '#f27e9b', info: '#7fd0e8' }
    : { success: '#2e8b57', warning: '#b8860b', error: '#c0392b', info: '#2e8b8b' };
  const textAlpha = (v) => 'rgba(' + textRgb + ',' + v + ')';
  return {
    // ---- vscode 主题变量（body 层）----
    '--vscode-editor-background': bg, '--vscode-editor-foreground': text,
    '--vscode-sideBar-background': bg2, '--vscode-sideBar-foreground': dark ? textAlpha(0.8) : text, '--vscode-sideBar-border': border,
    '--vscode-activityBar-background': bg2, '--vscode-activityBar-foreground': text,
    '--vscode-activityBar-inactiveForeground': textAlpha(dark ? 0.45 : 0.5),
    '--vscode-activityBarBadge-background': primary, '--vscode-activityBarBadge-foreground': onPrimary,
    '--vscode-titleBar-activeBackground': bg, '--vscode-titleBar-activeForeground': text,
    '--vscode-tab-activeBackground': bg, '--vscode-tab-activeForeground': text,
    '--vscode-tab-inactiveBackground': bg2, '--vscode-tab-inactiveForeground': textAlpha(0.5),
    '--vscode-tab-border': border,
    '--vscode-input-background': inputBg, '--vscode-input-foreground': text,
    '--vscode-input-border': borderStrong, '--vscode-input-placeholderForeground': textAlpha(dark ? 0.4 : 0.45),
    '--vscode-button-background': primary, '--vscode-button-foreground': onPrimary,
    '--vscode-button-hoverBackground': primaryHover,
    '--vscode-list-activeSelectionBackground': 'rgba(' + aRgb + ',' + (dark ? 0.28 : 0.12) + ')', '--vscode-list-activeSelectionForeground': text,
    '--vscode-list-hoverBackground': 'rgba(' + aRgb + ',' + (dark ? 0.14 : 0.07) + ')',
    '--vscode-list-inactiveSelectionBackground': 'rgba(' + aRgb + ',' + (dark ? 0.18 : 0.08) + ')',
    '--vscode-menu-background': popover, '--vscode-menu-foreground': text,
    '--vscode-dropdown-background': popover, '--vscode-dropdown-foreground': text, '--vscode-dropdown-border': borderStrong,
    '--vscode-panel-background': bg, '--vscode-panel-border': border,
    '--vscode-badge-background': primary, '--vscode-badge-foreground': onPrimary,
    '--vscode-foreground': text, '--vscode-descriptionForeground': textAlpha(0.7),
    '--vscode-focusBorder': 'rgba(' + aRgb + ',0.5)',
    '--vscode-scrollbarSlider-background': textAlpha(dark ? 0.25 : 0.2), '--vscode-scrollbarSlider-hoverBackground': textAlpha(dark ? 0.4 : 0.3),
    '--vscode-editorGroupHeader-tabsBackground': bg2, '--vscode-editorGroupHeader-tabsBorder': border,
    '--vscode-editorGroup-border': border, '--vscode-statusBar-background': bg2, '--vscode-statusBar-foreground': text,
    '--vscode-checkbox-background': inputBg, '--vscode-checkbox-border': borderStrong, '--vscode-checkbox-foreground': text,
    '--vscode-editorWidget-background': popover, '--vscode-editorWidget-border': borderStrong,
    // ---- wb 组件 token（:root 层）----
    '--wb-bg-primary': bg, '--wb-bg-secondary': bg2, '--wb-bg-tertiary': bg3,
    '--wb-bg-popover': popover, '--wb-bg-hover': 'color-mix(in srgb,' + primary + ' ' + (dark ? 10 : 6) + '%,transparent)',
    '--wb-bg-active': 'color-mix(in srgb,' + primary + ' ' + (dark ? 16 : 10) + '%,transparent)',
    '--wb-text-strong': text, '--wb-text-medium': textAlpha(dark ? 0.75 : 0.72),
    '--wb-text-muted': textAlpha(dark ? 0.45 : 0.42), '--wb-text-weak': textAlpha(dark ? 0.58 : 0.55),
    '--wb-color-text-primary': text, '--wb-color-text-secondary': textAlpha(dark ? 0.75 : 0.72),
    '--wb-color-text-tertiary': textAlpha(dark ? 0.58 : 0.55), '--wb-color-text-disabled': textAlpha(dark ? 0.45 : 0.42),
    '--wb-border-default': 'color-mix(in srgb,' + primary + ' ' + (dark ? 20 : 14) + '%,transparent)', '--wb-border-subtle': border,
    '--wb-border-strong': borderStrong, '--wb-border-hover': 'color-mix(in srgb,' + primary + ' ' + (dark ? 30 : 24) + '%,transparent)',
    '--wb-button-primary-bg': primary, '--wb-button-primary-fg': onPrimary,
    '--wb-button-primary-bg-hover': primaryHover,
    // 品牌强调色随主题主色走：独立应用标题栏置顶图钉等入口都用它，不能停留在默认青色。
    '--wb-color-text-brand-default': primary, '--wb-brand-primary': primary,
    '--wb-status-success': status.success, '--wb-status-warning': status.warning,
    '--wb-status-error': status.error, '--wb-status-info': status.info,
    '--wb-card-bg': popover, '--wb-kb-tabs-container-bg': dark ? bg2 : bg3, '--wb-kb-tabs-container-border': border,
    '--dc-bg-primary': bg, '--dc-bg-secondary': bg2, '--dc-bg-tertiary': bg3,
    '--dc-bg-hover': bgHover, '--dc-text-primary': textAlpha(0.88),
    '--dc-text-secondary': textAlpha(0.62), '--dc-text-tertiary': textAlpha(0.42),
    '--dc-border': 'rgba(' + aRgb + ',' + (dark ? 0.28 : 0.15) + ')', '--dc-border-light': 'rgba(' + aRgb + ',' + (dark ? 0.16 : 0.09) + ')',
    '--dc-card-bg': popover, '--dc-primary': primary, '--dc-primary-hover': primaryHover,
    '--dc-btn-text': onPrimary,
  };
}
const LEGACY_THEME_ALIASES = {
  'eye-care': 'codex-light',
  'cyber-purple': 'gemini-dark',
  'codex': 'codex-light',
  'claude': 'claude-light',
  'kimi': 'kimi-light',
  'gemini': 'gemini-dark',
  'deepseek': 'deepseek-dark',
  'minimax': 'minimax-dark',
};
function normalizeThemeId(id) { return LEGACY_THEME_ALIASES[id] || id; }
const THEME_STYLE_IDS = ['codex', 'gemini', 'claude', 'deepseek', 'kimi', 'minimax'];
function isSystemThemeId(id) {
  if (id === 'system') return true;
  const m = /^([a-z0-9-]+)-system$/.exec(String(id || ''));
  return !!(m && THEME_STYLE_IDS.indexOf(m[1]) >= 0);
}
function isKnownThemeId(id) {
  const normalized = normalizeThemeId(id);
  return normalized === 'default' || isSystemThemeId(normalized) || !!getTheme(normalized);
}

/** 内置主题（默认 + 六套主题样式外观） */
const BUILTIN_THEMES = {
  default: { id: 'default', name: '浅色', author: 'WorkBuddy', dark: false, colors: {} },
  dark: { id: 'dark', name: '深色', author: 'WorkBuddy', dark: true, colors: {} },
  'oled-dark': {
    id: 'oled-dark', name: 'OLED 纯黑', author: 'wbs', dark: true,
    colors: {
      // ---- vscode 主题变量（body 层，整体布局：编辑器/侧边栏/活动栏/tab/输入框/菜单/按钮/列表等）----
      '--vscode-editor-background': '#0a0a0c', '--vscode-editor-foreground': '#e6e6e9',
      '--vscode-sideBar-background': '#0d0d10', '--vscode-sideBar-foreground': '#c8c8cc', '--vscode-sideBar-border': '#1c1c22',
      '--vscode-activityBar-background': '#0d0d10', '--vscode-activityBar-foreground': '#e6e6e9',
      '--vscode-activityBar-inactiveForeground': 'rgba(230,230,233,0.45)',
      '--vscode-activityBarBadge-background': '#e6e6e9', '--vscode-activityBarBadge-foreground': '#0a0a0c',
      '--vscode-titleBar-activeBackground': '#0a0a0c', '--vscode-titleBar-activeForeground': '#e6e6e9',
      '--vscode-tab-activeBackground': '#0a0a0c', '--vscode-tab-activeForeground': '#e6e6e9',
      '--vscode-tab-inactiveBackground': '#101014', '--vscode-tab-inactiveForeground': 'rgba(230,230,233,0.5)',
      '--vscode-tab-border': '#1c1c22',
      '--vscode-input-background': '#131316', '--vscode-input-foreground': '#e6e6e9',
      '--vscode-input-border': '#2a2a30', '--vscode-input-placeholderForeground': 'rgba(230,230,233,0.4)',
      '--vscode-button-background': 'rgba(255,255,255,0.92)', '--vscode-button-foreground': '#0a0a0c',
      '--vscode-button-hoverBackground': 'rgba(255,255,255,0.8)',
      '--vscode-list-activeSelectionBackground': 'rgba(255,255,255,0.1)', '--vscode-list-activeSelectionForeground': '#ffffff',
      '--vscode-list-hoverBackground': 'rgba(255,255,255,0.06)', '--vscode-list-inactiveSelectionBackground': 'rgba(255,255,255,0.08)',
      '--vscode-menu-background': '#131316', '--vscode-menu-foreground': '#e6e6e9',
      '--vscode-dropdown-background': '#131316', '--vscode-dropdown-foreground': '#e6e6e9', '--vscode-dropdown-border': '#2a2a30',
      '--vscode-panel-background': '#0a0a0c', '--vscode-panel-border': '#1c1c22',
      '--vscode-badge-background': 'rgba(255,255,255,0.16)', '--vscode-badge-foreground': '#e6e6e9',
      '--vscode-foreground': '#e6e6e9', '--vscode-descriptionForeground': 'rgba(230,230,233,0.7)',
      '--vscode-focusBorder': 'rgba(255,255,255,0.4)',
      '--vscode-scrollbarSlider-background': 'rgba(255,255,255,0.2)', '--vscode-scrollbarSlider-hoverBackground': 'rgba(255,255,255,0.3)',
      '--vscode-editorGroupHeader-tabsBackground': '#0d0d10', '--vscode-editorGroupHeader-tabsBorder': '#1c1c22',
      '--vscode-editorGroup-border': '#1c1c22', '--vscode-statusBar-background': '#0d0d10', '--vscode-statusBar-foreground': '#e6e6e9',
      '--vscode-checkbox-background': '#131316', '--vscode-checkbox-border': '#2a2a30', '--vscode-checkbox-foreground': '#e6e6e9',
      '--vscode-editorWidget-background': '#131316', '--vscode-editorWidget-border': '#2a2a30',
      // ---- wb 组件 token（:root 层）----
      '--wb-bg-primary': '#0a0a0c', '--wb-bg-secondary': '#131316', '--wb-bg-tertiary': '#1b1b20',
      '--wb-bg-popover': '#131316', '--wb-bg-hover': 'color-mix(in srgb,#ffffff 7%,transparent)',
      '--wb-bg-active': 'color-mix(in srgb,#ffffff 10%,transparent)', '--wb-bg-overlay': 'rgba(0,0,0,0.7)',
      '--wb-text-strong': '#e6e6e9', '--wb-text-medium': 'rgba(230,230,233,0.72)',
      '--wb-text-muted': 'rgba(230,230,233,0.42)', '--wb-text-weak': 'rgba(230,230,233,0.55)',
      '--wb-color-text-primary': '#e6e6e9', '--wb-color-text-secondary': 'rgba(230,230,233,0.72)',
      '--wb-color-text-tertiary': 'rgba(230,230,233,0.55)', '--wb-color-text-disabled': 'rgba(230,230,233,0.42)',
      '--wb-border-default': 'color-mix(in srgb,#ffffff 13%,transparent)', '--wb-border-subtle': '#202025',
      '--wb-border-strong': '#2c2c33', '--wb-border-hover': 'color-mix(in srgb,#ffffff 22%,transparent)',
      '--wb-button-primary-bg': 'rgba(255,255,255,0.92)', '--wb-button-primary-fg': '#0a0a0c',
      '--wb-button-primary-bg-hover': 'rgba(255,255,255,0.8)',
      '--wb-status-success': '#2ee59d', '--wb-status-warning': '#ffb03a',
      '--wb-status-error': '#ff6b6b', '--wb-status-info': '#3fd6c0',
      '--wb-card-bg': '#131316', '--wb-kb-tabs-container-bg': '#101013', '--wb-kb-tabs-container-border': '#1e1e24',
      '--wb-kb-card-bg': '#131316', '--wb-kb-card-bg-soft': '#16161b', '--wb-kb-card-border': '#232329',
      '--dc-bg-primary': '#0a0a0c', '--dc-bg-secondary': '#131316', '--dc-bg-tertiary': '#1b1b20',
      '--dc-bg-hover': '#1d1d22', '--dc-text-primary': 'rgba(255,255,255,0.88)',
      '--dc-text-secondary': 'rgba(255,255,255,0.62)', '--dc-text-tertiary': 'rgba(255,255,255,0.42)',
      '--dc-border': 'rgba(255,255,255,0.12)', '--dc-border-light': 'rgba(255,255,255,0.07)',
      '--dc-card-bg': '#131316', '--dc-primary': '#ffffff', '--dc-primary-hover': '#e0e0e0',
      '--dc-primary-active': '#ffffff', '--dc-btn-text': '#0a0a0c',
    },
  },
  'codex-light': {
    id: 'codex-light', name: '翡翠绿 浅色', author: 'wbs', dark: false,
    colors: buildTintedThemeColors({"dark":false,"bg":"#f3faf6","bg2":"#eaf4ef","bg3":"#deede5","popover":"#f8fcfa","inputBg":"#ffffff","border":"#d2e3da","borderStrong":"#b4cfc2","bgHover":"#e2f1e9","text":"#10231c","primary":"#0a8468","primaryHover":"#08745b","onPrimary":"#ffffff"}),
  },
  'codex-dark': {
    id: 'codex-dark', name: '翡翠绿 深色', author: 'wbs', dark: true,
    colors: buildTintedThemeColors({"dark":true,"bg":"#0e1512","bg2":"#131d19","bg3":"#1a2823","popover":"#15201b","inputBg":"#16231d","border":"#23342d","borderStrong":"#31473d","bgHover":"#1b2a24","text":"#e4efe9","primary":"#66b99c","primaryHover":"#7cc9ad","onPrimary":"#0b2018"}),
  },
  'gemini-light': {
    id: 'gemini-light', name: '紫色 浅色', author: 'wbs', dark: false,
    colors: buildTintedThemeColors({"dark":false,"bg":"#f8f6f9","bg2":"#f2edf5","bg3":"#e9e1ee","popover":"#fcfafd","inputBg":"#ffffff","border":"#e3d9e8","borderStrong":"#cfc0d6","bgHover":"#efe8f3","text":"#2a2230","primary":"#81509e","primaryHover":"#6d4188","onPrimary":"#ffffff"}),
  },
  'gemini-dark': {
    id: 'gemini-dark', name: '紫色 深色', author: 'wbs', dark: true,
    colors: buildTintedThemeColors({"dark":true,"bg":"#14111a","bg2":"#1a1622","bg3":"#241e2e","popover":"#1d1827","inputBg":"#1d1827","border":"#2e263b","borderStrong":"#403550","bgHover":"#261f33","text":"#ece6f2","primary":"#b49acc","primaryHover":"#c6aedb","onPrimary":"#1c1327"}),
  },
  'claude-light': {
    id: 'claude-light', name: '暖陶 浅色', author: 'wbs', dark: false,
    colors: buildTintedThemeColors({"dark":false,"bg":"#faf5ef","bg2":"#f2eae1","bg3":"#e8dccf","popover":"#fdf9f4","inputBg":"#ffffff","border":"#e2d5c6","borderStrong":"#cdbba7","bgHover":"#efe5d9","text":"#33251c","primary":"#b4532f","primaryHover":"#9c4526","onPrimary":"#ffffff"}),
  },
  'claude-dark': {
    id: 'claude-dark', name: '暖陶 深色', author: 'wbs', dark: true,
    colors: buildTintedThemeColors({"dark":true,"bg":"#17110e","bg2":"#1f1713","bg3":"#2a1f19","popover":"#211814","inputBg":"#211814","border":"#34271f","borderStrong":"#49362b","bgHover":"#2b1f18","text":"#f5ebe3","primary":"#e0a984","primaryHover":"#ebba99","onPrimary":"#2a160c"}),
  },
  'deepseek-light': {
    id: 'deepseek-light', name: '鲸蓝 浅色', author: 'wbs', dark: false,
    colors: buildTintedThemeColors({"dark":false,"bg":"#f6f8fb","bg2":"#edf1f7","bg3":"#e1e8f1","popover":"#fbfcfe","inputBg":"#ffffff","border":"#d6e0ec","borderStrong":"#bccbdd","bgHover":"#e9eff7","text":"#1a2638","primary":"#4a6b9c","primaryHover":"#3c5a87","onPrimary":"#ffffff"}),
  },
  'deepseek-dark': {
    id: 'deepseek-dark', name: '鲸蓝 深色', author: 'wbs', dark: true,
    colors: buildTintedThemeColors({"dark":true,"bg":"#10161f","bg2":"#151d29","bg3":"#1c2736","popover":"#161f2b","inputBg":"#17212e","border":"#253348","borderStrong":"#344762","bgHover":"#1d293b","text":"#e4edf7","primary":"#8fa9cf","primaryHover":"#a3badd","onPrimary":"#101a28"}),
  },
  'kimi-light': {
    id: 'kimi-light', name: '银灰 浅色', author: 'wbs', dark: false,
    colors: buildTintedThemeColors({"dark":false,"bg":"#f7f7f8","bg2":"#efeff1","bg3":"#e4e4e8","popover":"#fbfbfc","inputBg":"#ffffff","border":"#dcdce1","borderStrong":"#c4c4cc","bgHover":"#e9e9ec","text":"#18181b","primary":"#3f3f46","primaryHover":"#2e2e34","onPrimary":"#ffffff"}),
  },
  'kimi-dark': {
    id: 'kimi-dark', name: '银灰 深色', author: 'wbs', dark: true,
    colors: buildTintedThemeColors({"dark":true,"bg":"#121214","bg2":"#18181b","bg3":"#222227","popover":"#19191d","inputBg":"#1c1c20","border":"#2a2a30","borderStrong":"#3d3d46","bgHover":"#232328","text":"#ededf0","primary":"#d4d4d8","primaryHover":"#e8e8ec","onPrimary":"#18181b"}),
  },
  'minimax-light': {
    id: 'minimax-light', name: '绯橙 浅色', author: 'wbs', dark: false,
    colors: buildTintedThemeColors({"dark":false,"bg":"#faf5f6","bg2":"#f4eaec","bg3":"#ebdcdf","popover":"#fdfafb","inputBg":"#ffffff","border":"#e6d3d7","borderStrong":"#d5b9c0","bgHover":"#f1e4e7","text":"#2e1d22","primary":"#a85664","primaryHover":"#8f4653","onPrimary":"#ffffff"}),
  },
  'minimax-dark': {
    id: 'minimax-dark', name: '绯橙 深色', author: 'wbs', dark: true,
    colors: buildTintedThemeColors({"dark":true,"bg":"#171113","bg2":"#1e1619","bg3":"#291d21","popover":"#20171b","inputBg":"#20171b","border":"#33242a","borderStrong":"#48323a","bgHover":"#291c21","text":"#f5e9ec","primary":"#d99aa4","primaryHover":"#e5aeb7","onPrimary":"#2b1117"}),
  },
};

/** 主题列表（内置 + 用户自定义；自定义文件与内置同名时以文件为准，不重复列出） */
function listThemes() {
  const themes = Object.values(BUILTIN_THEMES).map((t) => ({ id: t.id, name: t.name, author: t.author, dark: t.dark, builtin: true }));
  try {
    if (fs.existsSync(THEMES_DIR)) {
      for (const f of fs.readdirSync(THEMES_DIR)) {
        // 兼容两种布局：themes/<id>.json（扁平）与 themes/<id>/theme.json（目录）
        let t = null;
        const flatPath = path.join(THEMES_DIR, f);
        if (f.endsWith('.json')) {
          try { t = JSON.parse(fs.readFileSync(flatPath, 'utf8')); } catch (_) { continue; }
        } else {
          const subPath = path.join(flatPath, 'theme.json');
          if (!fs.statSync(flatPath).isDirectory() || !fs.existsSync(subPath)) continue;
          try { t = JSON.parse(fs.readFileSync(subPath, 'utf8')); } catch (_) { continue; }
        }
        if (!t || !t.id || !t.colors || t.id === 'default' || t.id === 'dark') continue;
        const existing = themes.findIndex((x) => x.id === t.id);
        const item = { id: t.id, name: t.name || t.id, author: t.author || 'unknown', dark: !!t.dark, builtin: false };
        if (existing >= 0) themes[existing] = item; // 覆盖内置
        else themes.push(item);
      }
    }
  } catch (_) {}
  return themes;
}

/** 取主题完整定义（含 colors）。优先读 themes/ 目录的自定义文件（可覆盖内置同名主题），否则回退内置 */
function getTheme(id) {
  id = normalizeThemeId(id);
  // 浅色/深色始终对应官方外观，不允许同名自定义文件改变其语义。
  if (id === 'default' || id === 'dark') return BUILTIN_THEMES[id];
  // 先查文件（用户自定义或覆盖内置的完整版）——支持 themes/<id>.json 与 themes/<id>/theme.json 两种布局
  try {
    const safeId = id.replace(/[^A-Za-z0-9_-]/g, '_');
    let t = null;
    const flat = path.join(THEMES_DIR, safeId + '.json');
    if (fs.existsSync(flat)) {
      t = JSON.parse(fs.readFileSync(flat, 'utf8'));
    } else {
      const sub = path.join(THEMES_DIR, safeId, 'theme.json');
      if (fs.existsSync(sub)) t = JSON.parse(fs.readFileSync(sub, 'utf8'));
    }
    if (t && t.colors) {
      // 毛玻璃的透明常量也是主题定义的一部分；旧安装的配色文件同样生效。
      if (id === 'nebula') t.colors = { ...t.colors,
        '--wb-button-primary-bg': 'transparent', '--wb-bg-secondary': 'transparent',
        '--wb-button-primary-fg': 'var(--wb-color-text-primary)',
      };
      return t;
    }
  } catch (_) {}
  if (BUILTIN_THEMES[id]) return BUILTIN_THEMES[id];
  return null;
}

// 系统设置优先于 renderer matchMedia（官方 nativeTheme 可能已锁定后者）。
function execCaptureText(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(String(stdout || ''));
    });
  });
}
async function resolveSystemTheme() {
  try {
    if (process.platform === 'win32') {
      try {
        const out = await execCaptureText('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'AppsUseLightTheme']);
        const match = out.match(/AppsUseLightTheme\s+REG_DWORD\s+0x([01])\b/i);
        if (match) return match[1] === '0' ? 'dark' : 'default';
      } catch (_) {}
      // reg.exe 不可用（例如被安全软件的程序黑名单拦截、EPERM）时回退 PowerShell 读注册表，
      // 与 windows-process-boundary 的 powershell 查询同模式，保证受限环境下功能仍可用
      try {
        const out = await execCaptureText('powershell', ['-NoProfile', '-Command', "(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize').AppsUseLightTheme"], 8000);
        if (/^[01]$/.test(String(out).trim())) return String(out).trim() === '0' ? 'dark' : 'default';
      } catch (_) {}
      return 'default';
    }
    if (process.platform === 'darwin') {
      try {
        const out = await execCaptureText('defaults', ['read', '-g', 'AppleInterfaceStyle']);
        if (/^dark$/i.test(out.trim())) return 'dark';
        if (!out.trim()) return 'default';
      } catch (error) {
        // 浅色时键不存在；权限、超时和命令不可用必须继续降级。
        if (error.code === 1 && /AppleInterfaceStyle[\s\S]*does not exist/i.test(error.stderr || '')) return 'default';
      }
      return 'default';
    }
    const out = (await execCaptureText('gsettings', ['get', 'org.gnome.desktop.interface', 'color-scheme'])).trim();
    if (/^['"]?prefer-dark['"]?$/.test(out)) return 'dark';
    if (/^['"]?prefer-light['"]?$/.test(out)) return 'default';
    return 'default';
  } catch (_) {
    return 'default';
  }
}

function readSavedThemeId() {
  try {
    let id = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'current-theme.json'), 'utf8')).id;
    if (typeof id === 'string') id = normalizeThemeId(id);
    if (typeof id === 'string' && (id === 'default' || isSystemThemeId(id) || getTheme(id))) return id;
  } catch (_) {}
  return 'default';
}

/** 独立应用主题背景图：优先使用主题目录下的 background.webp（毛玻璃等自定义主题）。 */
function standaloneThemeBackground(id) {
  try {
    const safeId = String(id || '').replace(/[^A-Za-z0-9_-]/g, '_');
    if (!safeId || safeId === 'default' || safeId === 'dark' || safeId === 'system') return '';
    const file = path.join(THEMES_DIR, safeId, 'background.webp');
    const stat = fs.statSync(file);
    if (!stat.isFile()) return '';
    return '/panel/theme-background?v=' + Math.round(stat.mtimeMs);
  } catch (_) { return ''; }
}
/** 独立应用背景蒙版透明度：读取 mask.json，默认 0.3，与宿主毛玻璃保持一致。 */
function standaloneMaskOpacity() {
  try {
    const f = path.join(DATA_DIR, 'mask.json');
    if (fs.existsSync(f)) {
      const v = parseFloat(JSON.parse(fs.readFileSync(f, 'utf8')).opacity);
      if (!Number.isNaN(v)) return Math.min(1, Math.max(0, v));
    }
  } catch (_) {}
  return 0.3;
}
/** 独立应用主题：不依赖 CDP，直接给出当前保存主题的深浅与自定义色板，由独立页面自己应用。 */
function standaloneThemePayload() {
  const id = readSavedThemeId();
  const mask = standaloneMaskOpacity();
  const blur = readBackgroundBlur();
  if (id === 'system') return { id, resolved: 'system', dark: null, colors: {}, background: '', mask, blur };
  const styleSystem = /^([a-z0-9-]+)-system$/.exec(String(id || ''));
  if (styleSystem && THEME_STYLE_IDS.indexOf(styleSystem[1]) >= 0) {
    // 独立应用不提供跟随系统入口；其它端保存的「配色 + 跟随系统」把两套深浅色板都交给页面按系统偏好挑一套。
    const light = getTheme(styleSystem[1] + '-light');
    const dark = getTheme(styleSystem[1] + '-dark');
    return {
      id, resolved: 'system', style: styleSystem[1], dark: null, colors: {},
      colorsLight: (light && light.colors) || {}, colorsDark: (dark && dark.colors) || {},
      background: '', mask, blur,
    };
  }
  // 内置深色 浅色与宿主保持同一套官方配色 独立页面与原生标题栏都按这套上色
  if (id === 'dark') return { id, resolved: 'dark', dark: true, colors: HOST_DARK_COLORS, background: '', mask, blur };
  if (id === 'default') return { id, resolved: 'default', dark: false, colors: HOST_LIGHT_COLORS, background: '', mask, blur };
  const theme = getTheme(id);
  if (!theme) return { id: 'default', resolved: 'default', dark: false, colors: HOST_LIGHT_COLORS, background: '', mask, blur };
  const resolved = theme.id || id;
  return {
    id, resolved, dark: !!theme.dark,
    colors: (theme.colors && typeof theme.colors === 'object') ? theme.colors : {},
    background: standaloneThemeBackground(resolved),
    mask, blur,
  };
}

// /api/themes 的响应契约：面板同时消费 current/applied/appliedThemeId/state/retryable。
// 独立应用自带页面主题应用能力 保存即已生效 不依赖宿主连接状态。
function themeStatusSnapshot() {
  const current = readSavedThemeId();
  return { current, applied: true, appliedThemeId: current, state: 'applied', retryable: false };
}

function readBackgroundBlur() {
  let blur = 0;
  try {
    if (fs.existsSync(BACKGROUND_BLUR_FILE)) {
      const value = parseFloat(JSON.parse(fs.readFileSync(BACKGROUND_BLUR_FILE, 'utf8')).blur);
      if (!Number.isNaN(value)) blur = Math.min(1, Math.max(0, value));
    }
  } catch (_) {}
  return blur;
}
async function applyThemeByCdp(id, options = {}) {
  // 独立应用由页面轮询 /panel/theme 应用主题 不再走宿主 CDP
  return { ok: true, applied: true, standalone: true, id };
}

async function fetchResource(accessToken, body, source) {
  // 积分查询与签到同源：以 token 签发域为准（workbuddy.cn / 旧链 codebuddy.cn），
  // 避免拿一种域名签发的 token 去打另一种域名被网关统一判 401。
  const apiHost = (typeof apiHostForToken === 'function'
    ? apiHostForToken(accessToken, PROFILE.apiHost)
    : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn';
  const r = await fetch(`${apiHost}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'x-client-platform': 'web',
      origin: apiHost,
      referer: `${apiHost}/profile/plans-usage`,
      authorization: `Bearer ${accessToken}`,
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const text = await r.text();
  // 401 = token 已失效：认证网关常直接返回 HTML 登录页。必须先于 JSON 解析归类，
  // 否则会显示成「解析积分响应失败」；前端据此展示「登录身份过期」，不伪造积分。
  if (r.status === 401) {
    const err = new Error('登录身份过期');
    err.expired = true;
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  if (!r.ok) throw new Error(`积分接口 HTTP ${r.status}: ${text.slice(0, 120)}`);
  let o;
  try {
    o = JSON.parse(text);
  } catch (e) {
    throw new Error(`解析积分响应失败: ${e.message}`);
  }
  if (o.code !== 0 && o.code !== undefined) throw new Error(o.msg || `积分接口返回 code=${o.code}`);
  const data = (o.data && o.data.Response && o.data.Response.Data) ||
    (o.data && o.data.data && o.data.data.Response && o.data.data.Response.Data) ||
    null;
  const accounts = (data && Array.isArray(data.Accounts) ? data.Accounts : null) ||
    (o.data && Array.isArray(o.data.accounts) ? o.data.accounts : null) ||
    (o.data && o.data.data && Array.isArray(o.data.data.accounts) ? o.data.data.accounts : null) ||
    [];
  let credits = 0;
  for (const a of accounts) {
    // 剩余字段优先「周期剩余」(CycleCapacityRemainPrecise)：月度包用完时 CapacityRemainPrecise
    // 仍是满额(如 500)，但 CycleCapacityRemainPrecise 已为 0，必须用周期剩余才算对。
    const cands = [a.CycleCapacityRemainPrecise, a.CycleCapacityRemain, a.CapacityRemainPrecise, a.CapacityRemain];
    let v = NaN;
    for (const c of cands) {
      if (c === undefined || c === null || c === '') continue;
      const n = parseFloat(c);
      if (!Number.isNaN(n)) { v = n; break; }
    }
    if (!Number.isNaN(v)) credits += v;
  }
  return {
    credits: parseFloat(credits.toFixed(2)),
    count: accounts.length,
    totalDosage: data && data.TotalDosage,
    segments: mergeCreditSegments(extractCreditSegments(accounts, source)),
  };
}

/**
 * 查询企业账号剩余配额。
 * 官方链路：WorkBuddy 主进程 AuthProductCoordinator.getEnterpriseUsage——
 *   POST {endpoint}/v2/billing/meter/get-enterprise-user-usage，body {}，
 *   headers 必须带 X-Enterprise-Id / X-Tenant-Id（缺了网关直接 400 "uid or enterpriseID is empty"）。
 * 响应 data { credit, limitNum, cycleResetTime }；limitNum===-1 表示不限量。
 */
async function fetchEnterpriseResource(accessToken, enterpriseId, domain) {
  const apiHost = (typeof apiHostForToken === 'function'
    ? apiHostForToken(accessToken, PROFILE.apiHost)
    : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn';
  const headers = {
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'x-client-platform': 'web',
    origin: apiHost,
    referer: `${apiHost}/profile/plans-usage`,
    authorization: `Bearer ${accessToken}`,
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
    'x-enterprise-id': String(enterpriseId),
    'x-tenant-id': String(enterpriseId),
  };
  if (domain) headers['x-domain'] = domain;
  let r;
  try {
    r = await fetch(`${apiHost}/v2/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    throw new Error(`企业积分接口请求失败: ${e.message}`);
  }
  const text = await r.text();
  if (r.status === 401) {
    // token 已失效（网关 HTML 401）：归类为「登录身份过期」，与个人版积分查询一致。
    const err = new Error('登录身份过期');
    err.expired = true;
    err.code = 'AUTH_EXPIRED';
    throw err;
  }
  if (!r.ok) throw new Error(`企业积分接口 HTTP ${r.status}: ${text.slice(0, 120)}`);
  let o;
  try {
    o = JSON.parse(text);
  } catch (e) {
    throw new Error(`解析企业积分响应失败: ${e.message}`);
  }
  if (o.code !== 0 && o.code !== undefined) throw new Error(o.msg || `企业积分接口返回 code=${o.code}`);
  const parsed = parseEnterpriseUsage(o, '企业配额');
  if (!parsed) throw new Error('企业积分接口返回数据无法解析');
  return parsed;
}

async function robustFetchEnterpriseResource(accessToken, enterpriseId, domain) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await fetchEnterpriseResource(accessToken, enterpriseId, domain);
    } catch (e) {
      lastErr = e;
      // 401 = 凭证已失效，重试只会再拿 HTML 401，直接终止并向上带 expired 标记
      if (e && e.expired) throw e;
      if (attempt < 3) {
        log(`[credits] 企业 ${String(enterpriseId).slice(0, 8)} 失败(第 ${attempt} 次): ${e.message}`);
        await retryDelay(300 * attempt);
      }
    }
  }
  throw lastErr || new Error('企业积分查询返回空结果');
}

/**
 * 老备份可能没记 enterpriseId：企业版账号（type ∈ {ultimate, exclusive}）从
 * 用户信息接口 /console/accounts 补一次（官方 session.account 的数据来源）。
 * 拿不到就返回空串，由调用方按「无法查询」处理，绝不误报 0。
 */
async function resolveEnterpriseId(uid, accessToken) {
  const apiHost = (typeof apiHostForToken === 'function'
    ? apiHostForToken(accessToken, PROFILE.apiHost)
    : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn';
  try {
    const r = await fetch(`${apiHost}/console/accounts`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${accessToken}`,
        'x-user-id': String(uid),
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    });
    const o = await r.json();
    const list = o && o.data && Array.isArray(o.data.accounts) ? o.data.accounts : [];
    const enterpriseId = list[0] && list[0].enterpriseId ? String(list[0].enterpriseId).trim() : '';
    if (enterpriseId) log(`[credits] 从 /console/accounts 补到企业 ID ${enterpriseId.slice(0, 8)}`);
    return enterpriseId;
  } catch (e) {
    log(`[credits] 补拉企业 ID 失败: ${e.message}`);
    return '';
  }
}

/**
 * 用指定账号的 accessToken 查询 WorkBuddy 总剩余积分。
 * 单次全量资源查询失败会有限重试，避免临时接口异常把余额显示为偏低值。
 */
const retryDelay = (ms) => new Promise((r) => setTimeout(r, ms));

// 接口/http 偶发失败或返回空 Accounts 时，若直接按 0 计入会让总余额偏低。
// 重试耗尽仍失败才抛出，由上层按现有错误路径处理。
async function robustFetchResource(accessToken, body, label) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await fetchResource(accessToken, body, label);
      // 偶发返回空 Accounts（count=0）也会把该组余额算成 0，同样再多试一次（bound 在 3 次内）
      if (r.count === 0 && attempt < 3) {
        log(`[credits] ${label} 返回空结果 第 ${attempt} 次重试`);
        await retryDelay(300 * attempt);
        continue;
      }
      return r;
    } catch (e) {
      lastErr = e;
      // 401 = token 已失效：不重试，直接向上带 expired 标记
      if (e && e.expired) throw e;
      if (attempt < 3) {
        log(`[credits] ${label} 失败(第 ${attempt} 次): ${e.message} 重试`);
        await retryDelay(300 * attempt);
      }
    }
  }
  throw lastErr || new Error(label + ' 查询返回空结果');
}

/**
 * 查询指定账号的剩余积分。账号类型分流与官方 AuthProductCoordinator.getAccountUsage 一致：
 *   enterpriseId 非空（或 type 属企业版）→ 企业接口 get-enterprise-user-usage；
 *   否则 → 个人接口 get-user-resource。
 * @param {string} accessToken
 * @param {object} [account] .info 备份中的 account 字段（enterpriseId / type / uid / domain）
 */
async function fetchCredits(accessToken, account) {
  const info = account && typeof account === 'object' ? account : {};
  const enterpriseId = typeof info.enterpriseId === 'string' ? info.enterpriseId.trim() : '';
  const isEnterpriseEdition = typeof info.type === 'string' && ENTERPRISE_EDITIONS.includes(info.type);
  if (enterpriseId || isEnterpriseEdition) {
    const resolvedId = enterpriseId ||
      (typeof info.uid === 'string' && info.uid ? await resolveEnterpriseId(info.uid, accessToken) : '');
    if (!resolvedId) {
      log('[credits] 企业账号缺少 enterpriseId 无法查询企业配额');
      return {
        credits: null, count: 0, totalDosage: 0,
        meterCredits: null, packageCredits: 0,
        meterError: '缺少企业 ID', packageError: null,
        segments: [], unlimited: false, cycleResetTime: null,
      };
    }
    const r = await robustFetchEnterpriseResource(accessToken, resolvedId, typeof info.domain === 'string' ? info.domain : undefined);
    return {
      credits: r.unlimited ? null : r.credits,
      count: r.count,
      totalDosage: r.total,
      meterCredits: r.unlimited ? null : r.credits,
      packageCredits: 0,
      meterError: null,
      packageError: null,
      segments: Array.isArray(r.segments) ? r.segments : [],
      unlimited: !!r.unlimited,
      cycleResetTime: r.cycleResetTime || null,
    };
  }

  // 个人账号：v2 全量资源 Account 汇总（原逻辑）
  const result = await robustFetchResource(accessToken, buildCreditResourceBody(), 'all-resources');
  const credits = result.credits;
  const totalDosage = Number(result.totalDosage) || 0;
  let segments = sortCreditSegments(result.segments || []);
  const visibleSegmentCredits = segments.reduce((sum, segment) => sum + segment.remaining, 0);
  // Keep the total and the bar consistent even when a new API field is not recognized yet.
  if (credits > visibleSegmentCredits + 0.01) {
    segments = sortCreditSegments([
      ...segments,
      { remaining: credits - visibleSegmentCredits, total: credits - visibleSegmentCredits, expiresAt: null, source: '其他积分' },
    ]);
  }
  return {
    credits,
    count: result.count,
    totalDosage,
    meterCredits: credits,
    packageCredits: 0,
    meterError: null,
    packageError: null,
    segments,
    unlimited: false,
    cycleResetTime: null,
  };
}

/* ================= 模型额度与计费进度 ================= */
// 官方模型选择器只对免费额度行下发百分比，其余模型按积分计费。同一份官方数据
// 分散在两个接口：模型目录给出免费额度行（productFeaturesConfig.ModelRateLimitCap.lines）
// 与每个模型的积分倍率（credits），rate-limit/progress 只给「已用百分比 + 重置秒」。
// WorkBuddy 的模型目录没有 freeQuota 字段，守护进程用当前账号的 token 代查一次，
// 把「免费额度 + 全部模型倍率 + 本地今日消耗 + 限流状态」拼成一张表；面板只认这
// 一种数据结构，不按产品分支，也不替官方编百分比。
const MODEL_QUOTA_CATALOG_TTL_MS = 10 * 60 * 1000;
const MODEL_QUOTA_PROGRESS_TTL_MS = 30 * 1000;
const MODEL_QUOTA_RETRY_TTL_MS = 60 * 1000;
const MODEL_QUOTA_PROGRESS_PATH = '/v2/chat/rate-limit/progress';
const MODEL_QUOTA_PROGRESS_BATCH_SIZE = 20;
// 低于等于这个剩余百分比按「快用完」显示，与官方扩展的 LOW_PERCENT 一致。
const MODEL_QUOTA_LOW_PERCENT = 20;
const MODEL_QUOTA_TIMEOUT_MS = 8000;
// 模型目录按账号缓存：个人版与企业版拿到的额度行和倍率不同，不能跨账号复用。
let modelQuotaCatalogCache = { at: 0, retryAt: 0, key: '', lines: [], models: [] };
let modelQuotaCatalogPending = null;
const modelQuotaProgressCache = new Map();
const modelQuotaProgressPending = new Map();

function modelQuotaHeaders(token, json, apiHost) {
  const host = String(apiHost || (typeof PROFILE !== 'undefined' && PROFILE && PROFILE.apiHost) || 'https://www.workbuddy.cn').replace(/\/+$/, '');
  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
    origin: host,
    referer: `${host}/profile/plans-usage`,
    'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
  };
  if (json) headers['content-type'] = 'application/json';
  return headers;
}

/** 模型目录里的免费额度行：只保留有 freeId 的条目，缺字段不猜。 */
function normalizeModelQuotaLines(payload) {
  const config = payload && typeof payload === 'object' ? payload.productFeaturesConfig : null;
  const cap = config && (config.ModelRateLimitCap || config.modelRateLimitCap);
  const source = cap && Array.isArray(cap.lines) ? cap.lines : [];
  const lines = [];
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const freeId = String(item.freeId || '').trim();
    if (!freeId) continue;
    lines.push({
      freeId,
      paidId: String(item.paidId || '').trim(),
      displayName: String(item.displayName || '').trim(),
    });
  }
  return lines;
}

/** 模型目录里的积分倍率文案是 x0.69 credits / x0.00，只取数字，缺字段不给默认值。 */
function modelQuotaCreditRate(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  const match = /^x\s*([0-9]+(?:\.[0-9]+)?)/i.exec(text);
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate >= 0 ? Math.round(rate * 100) / 100 : null;
}

/** 模型说明只当纯文本展示：去掉链接整段（含「去使用」这类链接文字）、标签与裸链接。 */
function modelInfoCleanText(value) {
  let text = String(value === undefined || value === null ? '' : value);
  if (!text) return '';
  // 普通链接整段移除，链接标签（去使用/立即使用等）不能留在说明里。
  text = text.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ' ');
  // Markdown 链接与裸链接同样不进界面；动作类链接文字整段删掉。
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, (match, label) => (/去使用|立即使用|查看详情|了解更多|use now|try now/i.test(label) ? ' ' : label));
  text = text.replace(/https?:\/\/[^\s<>"']+/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '');
  text = text.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
  // 官方动作文案「去使用」是链接标签，不是说明正文。
  text = text.replace(/去使用/g, ' ');
  return text.split(/\r?\n/).map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim()).filter(Boolean).join('\n');
}

function modelPromotionActive(promo, now) {
  if (!promo || typeof promo !== 'object' || promo.enabled === false) return false;
  const schedule = promo.schedule && typeof promo.schedule === 'object' ? promo.schedule : null;
  if (!schedule) return true;
  const from = schedule.validFrom ? Date.parse(schedule.validFrom) : NaN;
  const until = schedule.validUntil ? Date.parse(schedule.validUntil) : NaN;
  if (Number.isFinite(from) && now < from) return false;
  if (Number.isFinite(until) && now >= until) return false;
  return true;
}

function modelPromotionTexts(promo) {
  const hover = promo && typeof promo.hover === 'string' ? { text: promo.hover }
    : (promo && promo.hover && typeof promo.hover === 'object' ? promo.hover : {});
  const pick = (...values) => {
    for (const value of values) {
      const text = modelInfoCleanText(value);
      if (text) return text;
    }
    return '';
  };
  return {
    zh: pick(hover.textZh, hover.text, hover.descriptionZh, promo && promo.textZh, promo && promo.descriptionZh),
    en: pick(hover.textEn, hover.text, hover.descriptionEn, promo && promo.textEn, promo && promo.descriptionEn),
  };
}

/** 官方活动悬浮说明按模型归组：过期/停用的活动不算，动作链接只留在官方界面。 */
function modelPromotionTextsByModel(payload, now = Date.now()) {
  const list = payload && Array.isArray(payload.modelPromotions) ? payload.modelPromotions : [];
  const byModel = new Map();
  const keyOf = (value) => String(value || '').trim().toLowerCase();
  const add = (mapKey, texts) => {
    if (!mapKey) return;
    const bucket = byModel.get(mapKey) || [];
    const exists = bucket.some((item) => item.zh === texts.zh && item.en === texts.en);
    if (!exists) bucket.push(texts);
    byModel.set(mapKey, bucket);
  };
  for (const promo of list) {
    if (!modelPromotionActive(promo, now)) continue;
    const texts = modelPromotionTexts(promo);
    if (!texts.zh && !texts.en) continue;
    const ids = [];
    if (Array.isArray(promo.modelIds)) for (const id of promo.modelIds) ids.push(id);
    if (Array.isArray(promo.models)) for (const id of promo.models) ids.push(id);
    if (promo.modelId) ids.push(promo.modelId);
    for (const id of ids) {
      const raw = keyOf(id);
      add(raw, texts);
      add(raw.replace(/[^a-z0-9]+/g, ''), texts);
    }
  }
  return byModel;
}

/** 官方模型目录 tags 里的活动徽标（badge:限时免费:#FF0000）：按标签去重保留色值。 */
function normalizeModelQuotaBadges(tags) {
  const source = Array.isArray(tags) ? tags : [];
  const badges = [];
  for (const raw of source) {
    const text = String(raw || '').trim();
    const match = /^badge:([^:]+)(?::(.+))?$/.exec(text);
    if (!match) continue;
    const label = modelInfoCleanText(match[1]);
    if (!label) continue;
    if (badges.some((item) => item.label === label)) continue;
    badges.push({ label, color: String(match[2] || '').trim() });
  }
  return badges;
}

/** 模型目录里的全部模型：id、显示名、积分倍率、别名、活动徽标与官方悬浮说明；缺 id 的条目无法归属，直接丢弃。 */
function normalizeModelQuotaModels(payload, now = Date.now()) {
  const list = payload && Array.isArray(payload.models) ? payload.models : [];
  const promotions = modelPromotionTextsByModel(payload, now);
  const models = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!id) continue;
    const aliases = (Array.isArray(item.aliases) ? item.aliases : [])
      .map((alias) => String(alias || '').trim()).filter(Boolean).slice(0, 8);
    const keys = [id].concat(aliases).map((value) => String(value || '').trim().toLowerCase());
    const modelPromotions = [];
    const seenPromo = new Set();
    for (const key of keys) {
      for (const texts of (promotions.get(key) || []).concat(promotions.get(key.replace(/[^a-z0-9]+/g, '')) || [])) {
        const sig = texts.zh + '|' + texts.en;
        if (seenPromo.has(sig)) continue;
        seenPromo.add(sig);
        modelPromotions.push(texts);
      }
    }
    models.push({
      id,
      name: String(item.name || item.id || '').trim() || id,
      creditRate: modelQuotaCreditRate(item.credits),
      aliases,
      badges: normalizeModelQuotaBadges(item.tags),
      descriptionZh: modelInfoCleanText(item.descriptionZh || item.description_zh || ''),
      descriptionEn: modelInfoCleanText(item.descriptionEn || item.description_en || ''),
      promotions: modelPromotions,
    });
  }
  return models;
}

/** 账单与模型目录对同一个模型的写法可能差在连字符，归一后只比字母数字。 */
function modelQuotaMatchKey(value) {
  return String(value === undefined || value === null ? '' : value).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// 额度估算跨账号共享：任意账号撞到限额算出的最新估值，其他账号没有自己估值时
// 都可以直接参考；不再比对套餐名，账号自身额度始终优先。
// 官方错误码：6004 是「今日用量已达上限」，也就是模型这一轮额度用完；6000 只是
// 「请求太频繁」，属于短时限流，不能拿它反推额度。渲染端把两者都上报，额度只认 6004。
const MODEL_QUOTA_EXHAUST_REASON = 6004;
const MODEL_QUOTA_ESTIMATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MODEL_QUOTA_PERIOD_MS = 24 * 60 * 60 * 1000;
// token 额度口径版本 2：只计非缓存命中的输入 + 输出 + 缓存写入。
// 输入字段包含缓存命中部分，缓存读取按折扣计费（甚至免费），直接累加会比实际计费
// 虚高几十倍（60 积分显示 71.6M token）。旧行版本号 < 2 时按原窗口重算覆盖。
const MODEL_QUOTA_TOKEN_METRIC = 2;

/** 6004 事件所在窗口的积分总和就是这轮额度；窗口起点按官方解封时刻倒推一天。 */
function modelQuotaEstimateWindow(observedAt, resetAt) {
  const observed = Number(observedAt);
  const reset = Number(resetAt);
  if (!Number.isSafeInteger(observed) || observed <= 0) return null;
  const start = Number.isSafeInteger(reset) && reset > observed
    ? reset - MODEL_QUOTA_ESTIMATE_WINDOW_MS
    : observed - MODEL_QUOTA_ESTIMATE_WINDOW_MS;
  return { start, end: observed };
}

/** 额度按 24 小时一轮：resetAt 是这次限额解除的时刻，往后每 24 小时刷新一次。 */
function modelQuotaEstimatePeriod(resetAt, now) {
  const anchor = Number(resetAt);
  const at = Number(now);
  if (!Number.isSafeInteger(anchor) || anchor <= 0 || !Number.isSafeInteger(at) || at <= 0) return null;
  if (at < anchor) return { start: anchor - MODEL_QUOTA_PERIOD_MS, end: anchor, waiting: true };
  const cycles = Math.floor((at - anchor) / MODEL_QUOTA_PERIOD_MS);
  const start = anchor + cycles * MODEL_QUOTA_PERIOD_MS;
  return { start, end: start + MODEL_QUOTA_PERIOD_MS, waiting: false };
}

function modelQuotaEstimatePercent(quota, used) {
  const total = Number(quota);
  const spent = Number(used);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(spent)) return null;
  const remain = Math.max(0, total - Math.max(0, spent));
  return Math.max(0, Math.min(100, Math.floor(remain / total * 100)));
}

/** 一个模型在账单里可能出现的全部写法：目录 id 与别名都算同一个模型。 */
function modelQuotaKeysFor(catalogModels, name) {
  const key = modelQuotaMatchKey(name);
  if (!key) return [];
  const model = (catalogModels || []).find((item) => item && item.id && (
    modelQuotaMatchKey(item.id) === key ||
    (item.aliases || []).some((alias) => modelQuotaMatchKey(alias) === key)
  ));
  const keys = model
    ? [modelQuotaMatchKey(model.id)].concat((model.aliases || []).map(modelQuotaMatchKey))
    : [key];
  if (keys.indexOf(key) === -1) keys.push(key);
  return keys.filter(Boolean);
}

/** 归一模型名后把指定 key 集合的积分求和，别名账单合并到同一个模型。 */
function modelQuotaSumKeys(totals, keys) {
  let used = 0;
  for (const name of Object.keys(totals || {})) {
    if (keys.indexOf(modelQuotaMatchKey(name)) === -1) continue;
    used += Number(totals[name].used) || 0;
  }
  return Math.round(used * 100) / 100;
}

/**
 * 单条 6004 限额记录的额度反推并落库。撞到上限那一刻就调用，不必等切过去打开额度
 * 面板；展示侧读回同一份估值，其他账号也能共享到。catalog 缺省时用模型 id 的归一
 * key，账单按别名记账的少量漏算会在拿到目录后按同一窗口重算抬高。
 * 数据不足或写入失败返回 null，绝不影响限流记录本身。
 */
async function saveModelQuotaEstimateForLimit({ uid, modelId, observedAt, resetAt, catalog, now = Date.now(), totalsFor, tokenTotalsFor, stored }) {
  const key = modelQuotaMatchKey(modelId);
  if (!uid || !key) return null;
  const window = modelQuotaEstimateWindow(observedAt, resetAt);
  if (!window) return null;
  if (stored) {
    const prev = stored.get(key);
    if (prev && Number(prev.windowEnd) > window.end) return null;
  }
  const keys = catalog ? modelQuotaKeysFor(catalog.models, modelId) : [key];
  if (keys.indexOf(key) === -1) keys.push(key);
  const totals = totalsFor
    ? await totalsFor(window)
    : await CREDIT_USAGE_STORE.listModelCreditTotals(uid, window.start, window.end).catch(() => ({}));
  const quota = modelQuotaSumKeys(totals, keys);
  // 免费模型（如 Hy4 flash 免费额度）的账单 credit 记 0，但撞到 6004 说明它确实有
  // 额度上限。这里照常落一行估值：积分记 0、token 按同一窗口反推，悬浮浮层据此显示
  // 「剩余约 0 积分 + token 估算」，不再因为积分为 0 把整行吞掉导致浮层不出现。
  // 等模型转为计费后，账单迟到修订会在同一窗口把 quotaCredit 抬高（见调用方的重算）。
  // 窗口无效在 modelQuotaEstimateWindow 已挡掉，这里不再以 quota<=0 提前返回。
  // token 额度与积分额度同一窗口一起反推：积分来自账单，token 来自本地 token 记录
  // （含子智能体）。官方接口只给积分不给 token，所以只能本地统计后在落库时固化下来，
  // 展示层直接按剩余比例换算，不再依赖当日 token/积分比值。
  let tokenTotals = {};
  if (tokenTotalsFor) {
    tokenTotals = await tokenTotalsFor(window).catch(() => ({}));
  } else if (typeof modelQuotaWindowTokenTotals === 'function') {
    tokenTotals = await modelQuotaWindowTokenTotals(uid, window);
  }
  const quotaTokens = modelQuotaSumKeys(tokenTotals || {}, keys);
  const estimate = {
    modelId: String(modelId),
    quotaCredit: quota,
    quotaTokens,
    windowStart: window.start,
    windowEnd: window.end,
    resetAt: Number(resetAt) > 0 ? Number(resetAt) : 0,
    updatedAt: now,
  };
  // 免费模型也可能遇到积分与 token 都反推不出数据的 0/0 情况：存储层会拒绝
  // 估算额度无效，这种估值既不能落库也不能当作本轮有效估值下发。
  if (!(Number(estimate.quotaCredit) > 0 || Number(estimate.quotaTokens) > 0)) {
    log(`[quota] 跳过无效额度估值: model=${estimate.modelId} quota=${estimate.quotaCredit} tokens=${estimate.quotaTokens}`);
    return null;
  }
  try {
    await CREDIT_USAGE_STORE.saveModelQuotaEstimate({
      uid,
      modelId: estimate.modelId,
      quotaCredit: estimate.quotaCredit,
      quotaTokens: estimate.quotaTokens,
      tokensMetric: MODEL_QUOTA_TOKEN_METRIC,
      windowStart: estimate.windowStart,
      windowEnd: estimate.windowEnd,
      resetAt: estimate.resetAt || null,
      updatedAt: now,
    });
  } catch (error) {
    log(`[quota] 保存额度估值失败: model=${estimate.modelId} ${String(error && error.message || error).slice(0, 160)}`);
    return null;
  }
  log(`[quota] 反推额度: model=${estimate.modelId} quota=${estimate.quotaCredit} tokens=${estimate.quotaTokens} reset=${estimate.resetAt}`);
  return estimate;
}

/** 进度接口的百分比是「已用」，换算成面板使用的「剩余」百分比；reset_at 是秒。 */
function normalizeModelQuotaRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const model = String(record.model || '').trim();
  if (!model) return null;
  const percent = Number(record.percent);
  if (!Number.isFinite(percent) || percent < 0) return null;
  const usedPercent = Math.min(100, Math.max(0, Math.floor(percent)));
  const remainPercent = 100 - usedPercent;
  const rawReset = record.reset_at === undefined ? record.resetAt : record.reset_at;
  const resetSeconds = Number(rawReset);
  const rawStatus = String(record.status || '').trim();
  const shared = Array.isArray(record.shared_models) ? record.shared_models
    : Array.isArray(record.sharedModels) ? record.sharedModels : [];
  return {
    models: [model, ...shared.map((value) => String(value || '').trim()).filter(Boolean)],
    remainPercent,
    resetAt: Number.isFinite(resetSeconds) && resetSeconds > 0 ? Math.round(resetSeconds * 1000) : 0,
    status: rawStatus === 'creditUsing'
      ? 'creditUsing'
      : (usedPercent >= 100 ? 'exhausted' : (remainPercent <= MODEL_QUOTA_LOW_PERCENT ? 'low' : 'normal')),
  };
}

function pickModelQuotaRecord(records, freeId) {
  const key = String(freeId || '').toLowerCase();
  if (!key) return null;
  for (const record of records || []) {
    for (const name of record.models || []) {
      if (String(name || '').toLowerCase() === key) return record;
    }
  }
  return null;
}

async function fetchModelQuotaCatalog(token) {
  const apiHost = (typeof apiHostForToken === 'function'
    ? apiHostForToken(token, PROFILE.apiHost)
    : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn';
  // 国际版（workbuddy.ai）只认官方客户端使用的 /console/enterprises/.../models，
  // 旧的 /v2/enterprises/.../models 会返回 404，目录为空会让免费额度行全部消失。
  // 国内版两条都可用，优先走官方客户端路径，失败再回退旧路径。
  let lastError = null;
  for (const catalogPath of ['/console/enterprises/personal/models', '/v2/enterprises/personal/models']) {
    const res = await fetch(`${apiHost}${catalogPath}`, {
      headers: modelQuotaHeaders(token, false, apiHost),
      signal: AbortSignal.timeout(MODEL_QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const error = new Error(`模型目录接口 HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) {
        error.expired = true;
        throw error;
      }
      lastError = error;
      continue;
    }
    let payload = null;
    try {
      payload = await res.json();
    } catch (_) {
      lastError = new Error('模型目录接口返回异常');
      continue;
    }
    if (!payload || (payload.code !== undefined && payload.code !== 0)) {
      lastError = new Error((payload && payload.msg) || '模型目录接口返回异常');
      continue;
    }
    const data = payload.data || payload;
    return { lines: normalizeModelQuotaLines(data), models: normalizeModelQuotaModels(data) };
  }
  throw lastError || new Error('模型目录接口返回异常');
}

async function loadModelQuotaCatalog(uid, token) {
  const now = Date.now();
  const cache = modelQuotaCatalogCache;
  const keep = { lines: cache.key === uid ? cache.lines || [] : [], models: cache.key === uid ? cache.models || [] : [] };
  if (cache.key === uid && cache.at && now - cache.at < MODEL_QUOTA_CATALOG_TTL_MS) return { lines: cache.lines || [], models: cache.models || [] };
  if (cache.key === uid && cache.retryAt && now < cache.retryAt) return keep;
  if (modelQuotaCatalogPending && modelQuotaCatalogPending.key === uid) return modelQuotaCatalogPending.task.catch(() => keep);
  // 401/403（token 被注销或网关拒绝）先走一次与账号查询同源的强制续期重试，不能只记日志
  // 后把空目录缓存 60 秒——否则额度悬浮/免费额度一直读不到（issue #117）。
  const fetchTask = typeof withAccountAuthRetry === 'function'
    ? withAccountAuthRetry(uid, token, (currentToken) => fetchModelQuotaCatalog(currentToken))
    : fetchModelQuotaCatalog(token);
  const task = fetchTask.then((catalog) => {
    modelQuotaCatalogCache = { at: Date.now(), retryAt: 0, key: uid, lines: catalog.lines, models: catalog.models };
    return catalog;
  }).catch((error) => {
    log(`[quota] 模型目录读取失败: ${error.message}`);
    modelQuotaCatalogCache = {
      at: cache.key === uid ? cache.at : 0,
      retryAt: Date.now() + MODEL_QUOTA_RETRY_TTL_MS,
      key: uid,
      lines: keep.lines,
      models: keep.models,
    };
    throw error;
  }).finally(() => {
    if (modelQuotaCatalogPending && modelQuotaCatalogPending.key === uid) modelQuotaCatalogPending = null;
  });
  modelQuotaCatalogPending = { key: uid, task };
  return task;
}

async function fetchModelQuotaProgress(token, freeIds) {
  const apiHost = (typeof apiHostForToken === 'function'
    ? apiHostForToken(token, PROFILE.apiHost)
    : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn';
  const records = [];
  for (let i = 0; i < freeIds.length; i += MODEL_QUOTA_PROGRESS_BATCH_SIZE) {
    const batch = freeIds.slice(i, i + MODEL_QUOTA_PROGRESS_BATCH_SIZE);
    const res = await fetch(`${apiHost}${MODEL_QUOTA_PROGRESS_PATH}`, {
      method: 'POST',
      headers: modelQuotaHeaders(token, true, apiHost),
      body: JSON.stringify({ models: batch }),
      signal: AbortSignal.timeout(MODEL_QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) {
      const error = new Error(`额度进度接口 HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) error.expired = true;
      throw error;
    }
    const payload = await res.json();
    if (!payload || (payload.code !== undefined && payload.code !== 0)) {
      throw new Error((payload && payload.msg) || '额度进度接口返回异常');
    }
    const list = payload.data && Array.isArray(payload.data.models) ? payload.data.models : [];
    for (const item of list) {
      const normalized = normalizeModelQuotaRecord(item);
      if (normalized) records.push(normalized);
    }
  }
  return records;
}

async function loadModelQuotaProgress(uid, token, freeIds) {
  const now = Date.now();
  const cached = modelQuotaProgressCache.get(uid);
  if (cached && cached.at && now - cached.at < MODEL_QUOTA_PROGRESS_TTL_MS) return cached.records;
  if (cached && cached.retryAt && now < cached.retryAt) return cached.records;
  const pending = modelQuotaProgressPending.get(uid);
  if (pending) return pending.catch(() => []);
  const progressTask = typeof withAccountAuthRetry === 'function'
    ? withAccountAuthRetry(uid, token, (currentToken) => fetchModelQuotaProgress(currentToken, freeIds))
    : fetchModelQuotaProgress(token, freeIds);
  const task = progressTask.then((records) => {
    modelQuotaProgressCache.set(uid, { at: Date.now(), retryAt: 0, records });
    return records;
  }).catch((error) => {
    log(`[quota] 额度进度读取失败: ${error.message}`);
    modelQuotaProgressCache.set(uid, {
      at: (cached && cached.at) || 0,
      retryAt: Date.now() + MODEL_QUOTA_RETRY_TTL_MS,
      records: (cached && cached.records) || [],
    });
    throw error;
  }).finally(() => { modelQuotaProgressPending.delete(uid); });
  modelQuotaProgressPending.set(uid, task);
  return task;
}

/**
 * 当前账号可展示的额度表。免费行有官方剩余百分比与重置时间，其余模型只有积分倍率。
 * 三种值按官方百分比、本账号反推额度、同套餐借用额度依次兜底：官方在就用官方，
 * 官方失效（进度接口没给有效百分比）时免费行也用本账号反推值接管；反推额度来自
 * 命中 6004 用量上限前 24 小时的积分消耗，按 24 小时一轮推算剩余，悬浮条再换算
 * 成 token。借用只在自身没有估值时补位，周期锚点始终用本账号自己的解封时间或
 * 滚动 24 小时。今日消耗与反推窗口都来自本地账单库，按归一模型名对齐，对不上不给数。
 */
// 模型额度悬浮条的 token/积分换算比：用账号当日该模型的实际累加，而不是当前会话记账。
// 会话记账只有开着的那一段对话，新建对话为空、缓存命中率一变比值就乱跳；账号当日
// 累加与积分账单同一账号同一自然日，稳定且新建对话也有值。只读缓存扫描，取不到就
// 返回空表，展示层据此退回只给积分，绝不编换算率。
const MODEL_QUOTA_DAY_TOKENS_TTL_MS = 30 * 1000;
let modelQuotaDayTokensCache = { at: 0, uid: '', day: '', byKey: new Map(), pending: null };
async function modelQuotaDayTokenTotals(uid, day) {
  const now = Date.now();
  const cacheKey = String(uid) + '|' + String(day);
  if (modelQuotaDayTokensCache.uid === uid && modelQuotaDayTokensCache.day === day &&
      now - modelQuotaDayTokensCache.at < MODEL_QUOTA_DAY_TOKENS_TTL_MS) {
    return modelQuotaDayTokensCache.byKey;
  }
  const pending = modelQuotaDayTokensCache.pending;
  if (pending && pending.key === cacheKey) return pending.task;
  const task = (async () => {
    const byKey = new Map();
    try {
      const accounts = listAccounts(DATA_DIR);
      const historyOptions = codeBuddyFiles ? codeBuddyFiles.tokenOptions({
        excludeOwners: codeBuddyForeignOwnerIds(),
      }) : null;
      const owners = historyOptions ? Promise.resolve(historyOptions.sessionAccounts)
        : sqliteQuery('SELECT id, user_id FROM sessions WHERE deleted_at IS NULL;')
          .then((rows) => Object.fromEntries(rows.map((row) => [String(row.id || ''), String(row.user_id || '')]).filter((item) => item[0] && item[1])));
      const [sessionAccounts, ownerPeriods, requestOwners] = await Promise.all([
        owners, tokenOwnerPeriods(), tokenRequestOwners(),
      ]);
      const stats = await scanTokenStatsCached(PROFILE.dataRoot, {
        ...(historyOptions || {}),
        ...(codeBuddyFiles ? { cacheFile: path.join(DATA_DIR, 'token-stats-cache.json') } : {}),
        days: 1,
        account: uid,
        accountOptions: accounts,
        sessionAccounts,
        ownerPeriods,
        requestOwners,
        lineageOwners: tokenLineageOwners(),
      });
      for (const item of (stats && stats.models) || []) {
        const key = modelQuotaMatchKey(item && item.model);
        if (!key) continue;
        byKey.set(key, (byKey.get(key) || 0) + (Number(item.total) || 0));
      }
    } catch (error) {
      log('[quota] 当日 token 累加读取失败: ' + String(error && error.message || error).slice(0, 160));
    }
    // 只有仍属于本次 key 时才写回缓存，避免并发换账号/换天时把旧结果盖到新账号上。
    const current = modelQuotaDayTokensCache;
    if (current.pending && current.pending.key === cacheKey) {
      modelQuotaDayTokensCache = { at: Date.now(), uid, day, byKey, pending: null };
    }
    return byKey;
  })();
  modelQuotaDayTokensCache = { ...modelQuotaDayTokensCache, pending: { key: cacheKey, task } };
  task.then(() => {
    if (modelQuotaDayTokensCache.pending && modelQuotaDayTokensCache.pending.task === task) {
      modelQuotaDayTokensCache = { ...modelQuotaDayTokensCache, pending: null };
    }
  }, () => {
    if (modelQuotaDayTokensCache.pending && modelQuotaDayTokensCache.pending.task === task) {
      modelQuotaDayTokensCache = { ...modelQuotaDayTokensCache, pending: null };
    }
  });
  return task;
}

// 额度口径的 token 消耗：输入字段含缓存命中部分，缓存读取按折扣计费（甚至不计费），
// 直接算 input+output 会虚高几十倍；只把未命中缓存的输入、输出与缓存写入计入额度。
function modelQuotaBillableTokens(item) {
  if (!item) return 0;
  const input = Math.max(0, Number(item.input) || 0);
  const cached = Math.min(input, Math.max(0, Number(item.cacheRead) || 0));
  const output = Math.max(0, Number(item.output) || 0);
  const cacheWrite = Math.max(0, Number(item.cacheWrite) || 0);
  return Math.max(0, input - cached) + output + cacheWrite;
}

// 任意 24 小时窗口的 token 消耗：额度反推把积分与 token 同一窗口一起记，
// 子智能体的记录也计入，归属仍按会话/请求归属表解析。
async function modelQuotaWindowTokenTotals(uid, window) {
  const result = {};
  if (typeof scanTokenWindow !== 'function') return result;
  try {
    const accounts = listAccounts(DATA_DIR);
    const historyOptions = codeBuddyFiles ? codeBuddyFiles.tokenOptions({
      excludeOwners: codeBuddyForeignOwnerIds(),
    }) : null;
    const owners = historyOptions ? Promise.resolve(historyOptions.sessionAccounts)
      : sqliteQuery('SELECT id, user_id FROM sessions WHERE deleted_at IS NULL;')
        .then((rows) => Object.fromEntries(rows.map((row) => [String(row.id || ''), String(row.user_id || '')]).filter((item) => item[0] && item[1])));
    const [sessionAccounts, ownerPeriods, requestOwners] = await Promise.all([
      owners, tokenOwnerPeriods(), tokenRequestOwners(),
    ]);
    const stats = await scanTokenWindow(PROFILE.dataRoot, {
      ...(historyOptions || {}),
      account: uid,
      from: window.start,
      to: window.end,
      accountOptions: accounts,
      sessionAccounts,
      ownerPeriods,
      requestOwners,
      lineageOwners: tokenLineageOwners(),
    });
    for (const item of (stats && stats.models) || []) {
      const key = modelQuotaMatchKey(item && item.model);
      if (!key) continue;
      const prev = result[key] || { used: 0, count: 0 };
      prev.used += modelQuotaBillableTokens(item);
      prev.count += Number(item.calls) || 0;
      result[key] = prev;
    }
  } catch (error) {
    log('[quota] 周期 token 累加读取失败: ' + String(error && error.message || error).slice(0, 160));
  }
  return result;
}

// 本账号该模型当前的 24 小时周期锚点：生产端只持久化一次、只允许前移——
// 首次启用或借用额度时如果直接拿 now 当起点，会把账号今天已经消耗的积分
// 全部漏掉（用了 100 多积分仍显示满额）。发现当前 24 小时里有更早的有效
// 消耗就把锚点前移覆盖那段用量；之后固定按 24 小时一轮，不再滚动后移。
async function modelQuotaCycleAnchor(uid, keys, existingAnchor, now) {
  const prev = Number(existingAnchor);
  let anchor = Number.isSafeInteger(prev) && prev > 0 ? prev : 0;
  if (!CREDIT_USAGE_STORE.listModelCreditSamples) return anchor || now;
  let earliest = 0;
  try {
    const samples = await CREDIT_USAGE_STORE.listModelCreditSamples(uid, now - MODEL_QUOTA_PERIOD_MS, now + 1);
    for (const row of samples || []) {
      if (!row || keys.indexOf(modelQuotaMatchKey(row.model)) === -1) continue;
      const at = Number(row.requestTime);
      if (Number.isSafeInteger(at) && at > 0 && (!earliest || at < earliest)) earliest = at;
    }
  } catch (_) {}
  if (!anchor) return earliest || now;
  if (earliest > 0 && earliest < anchor) return earliest;
  return anchor;
}

// 旧版本只落了积分额度（quota_tokens 列补出来时为 0）：按同一反推窗口补算
// 一次 token 额度并写成同一行，之后共享给其他账号时也能展示剩余 token。
// 扫描失败或窗口内暂时没有 token 记录时按冷却时间重试，不能永久放弃。
const modelQuotaTokenBackfills = new Map();
const MODEL_QUOTA_TOKEN_BACKFILL_RETRY_MS = 5 * 60 * 1000;
async function backfillModelQuotaTokens(estimate, keys, now, tokenTotalsFor) {
  if (!estimate) return estimate;
  const ownerUid = String(estimate.uid || '');
  const start = Number(estimate.windowStart);
  const end = Number(estimate.windowEnd);
  if (!ownerUid || !(start > 0) || !(end > start)) return estimate;
  if (Number(estimate.quotaTokens) > 0 && Number(estimate.tokensMetric) === MODEL_QUOTA_TOKEN_METRIC) return estimate;
  const id = ownerUid + '|' + estimate.modelId + '|' + start + '|' + end;
  const attemptedAt = Number(modelQuotaTokenBackfills.get(id)) || 0;
  if (attemptedAt > 0 && now - attemptedAt < MODEL_QUOTA_TOKEN_BACKFILL_RETRY_MS) return estimate;
  modelQuotaTokenBackfills.set(id, now);
  try {
    const tokenTotals = tokenTotalsFor
      ? await tokenTotalsFor(ownerUid, { start, end })
      : await modelQuotaWindowTokenTotals(ownerUid, { start, end });
    const quotaTokens = modelQuotaSumKeys(tokenTotals || {}, keys);
    if (!(quotaTokens > 0)) return estimate;
    estimate.quotaTokens = quotaTokens;
    estimate.tokensMetric = MODEL_QUOTA_TOKEN_METRIC;
    try {
      await CREDIT_USAGE_STORE.saveModelQuotaEstimate({
        uid: ownerUid,
        modelId: estimate.modelId,
        quotaCredit: estimate.quotaCredit,
        quotaTokens,
        tokensMetric: MODEL_QUOTA_TOKEN_METRIC,
        windowStart: start,
        windowEnd: end,
        resetAt: Number(estimate.resetAt) > 0 ? Number(estimate.resetAt) : null,
        updatedAt: now,
      });
      modelQuotaTokenBackfills.delete(id);
    } catch (error) {
      log('[quota] 回写 token 额度失败: ' + String(error && error.message || error).slice(0, 160));
    }
  } catch (_) {}
  return estimate;
}

// 账单积分会晚到修订：官方先给一笔暂估，结算后会调高同一 requestId 的 credit。
// 增量同步若停在锚点请求上，旧请求的修订永远补不进来，反推出的额度和已用积分都偏小。
// 按账号节流重拉最近两天的完整账单并按 requestId upsert，修订值实时覆盖本地账单。
const accountBillingRefreshAt = new Map();
const accountBillingRefreshPending = new Map();
const ACCOUNT_BILLING_REFRESH_MS = 15 * 1000;
async function refreshAccountBilling(uid, options = {}) {
  const accountUid = String(uid || '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountUid)) return false;
  if (typeof fetchUsageSinceAnchor !== 'function') return false;
  const now = Date.now();
  const last = Number(accountBillingRefreshAt.get(accountUid)) || 0;
  if (now - last < ACCOUNT_BILLING_REFRESH_MS) return false;
  const pending = accountBillingRefreshPending.get(accountUid);
  if (pending) return pending.catch(() => false);
  let token = String(options.token || '').trim();
  if (!token) {
    try {
      const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(accountUid), 'utf8')));
      token = wdCompatAuthToken(raw && raw.auth);
    } catch (_) { token = ''; }
  }
  if (!token) return false;
  const fromMs = Number(options.from) > 0 ? Math.min(Number(options.from), now) : now - 2 * MODEL_QUOTA_PERIOD_MS;
  const startTime = new Date(fromMs);
  startTime.setHours(0, 0, 0, 0);
  const endTime = new Date(now);
  accountBillingRefreshAt.set(accountUid, now);
  const task = (async () => {
    const result = await fetchUsageSinceAnchor({
      accessToken: token,
      apiHost: (typeof apiHostForToken === 'function'
        ? apiHostForToken(token, PROFILE.apiHost)
        : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn',
      startTime,
      endTime,
    });
    if (CREDIT_USAGE_STORE.saveCreditRecords) {
      await CREDIT_USAGE_STORE.saveCreditRecords(accountUid, result.records || []);
    }
    return true;
  })().finally(() => {
    if (accountBillingRefreshPending.get(accountUid) === task) accountBillingRefreshPending.delete(accountUid);
  });
  accountBillingRefreshPending.set(accountUid, task);
  return task;
}

async function resolveModelQuotaForCurrentAccount() {
  const account = currentAccount();
  const uid = String((account && account.uid) || '');
  if (!uid) return { uid: '', models: [], account: null, error: '没有可用账号' };
  let token = '';
  try {
    const raw = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(accountBackupFile(uid), 'utf8'))); // [wd-compat]
    token = wdCompatAuthToken(raw && raw.auth);
  } catch (_) {
    return { uid, models: [], account: null, error: '账号凭据不可读' };
  }
  if (!token) return { uid, models: [], account: null, error: '账号凭据不可用' };
  const now = Date.now();
  // 先同步当前账号最近账单：官方积分会晚到修订，本地账单不刷新会把已用积分算小、
  // 反推总额也算小，出现「用了 200 分还剩 60 分」。
  if (typeof syncCurrentCreditUsage === 'function') {
    try { await syncCurrentCreditUsage(uid, token); } catch (_) {}
  } else if (typeof refreshAccountBilling === 'function') {
    try { await refreshAccountBilling(uid, { from: now - 2 * MODEL_QUOTA_PERIOD_MS, token }); } catch (_) {}
  }
  const catalog = await loadModelQuotaCatalog(uid, token).catch(() => ({ lines: [], models: [] }));
  const freeIds = catalog.lines.map((line) => line.freeId);
  // 目录查询若触发过 401 续期，备份里的 token 已轮换：进度查询必须用最新 token，
  // 否则拿刚失效的旧 token 再请求会二次 401 并缓存空进度。
  let progressToken = token;
  try {
    if (typeof readAccountBackupToken === 'function') {
      const currentToken = readAccountBackupToken(uid).token;
      if (currentToken) progressToken = currentToken;
    }
  } catch (_) {}
  const records = freeIds.length ? await loadModelQuotaProgress(uid, progressToken, freeIds).catch(() => []) : [];
  const day = todayStr();
  const limits = await CREDIT_USAGE_STORE.listModelRateLimits([uid])
    .then((all) => (all && all[uid]) || [])
    .catch(() => []);
  const usage = await CREDIT_USAGE_STORE.listModelUsage(uid, day).catch(() => ({}));
  const usedByKey = new Map();
  for (const name of Object.keys(usage)) {
    const key = modelQuotaMatchKey(name);
    const item = usage[name];
    if (!key || !item) continue;
    const prev = usedByKey.get(key) || { used: 0, count: 0 };
    usedByKey.set(key, { used: prev.used + item.used, count: prev.count + item.count });
  }
  // 悬浮条的 token 换算要用账号当日累加，和积分账单同一账号同一天，新建对话也有值。
  // 只读缓存扫描，取不到就是空表，展示层退回只给积分。
  const dayTokensByKey = await modelQuotaDayTokenTotals(uid, day);
  // 估算额度按模型归一 key 保存：上次反推的值在限流记录被清理后仍然可用。
  const stored = await CREDIT_USAGE_STORE.listModelQuotaEstimates(uid).catch(() => ({}));
  // 本账号每个模型自己的 24 小时周期锚点（没撞过限额、借用额度时也用）；
  // 旧版存储可能没有这张表，缺方法时按空表处理。
  const cycles = CREDIT_USAGE_STORE.listModelQuotaCycles
    ? await CREDIT_USAGE_STORE.listModelQuotaCycles(uid).catch(() => ({}))
    : {};
  const estimateByKey = new Map();
  for (const modelId of Object.keys(stored)) {
    const keys = modelQuotaKeysFor(catalog.models, modelId);
    const value = Object.assign({ uid, modelId }, stored[modelId]);
    for (const key of keys) estimateByKey.set(key, value);
  }
  // 跨账号共享额度估值：任意账号撞到限额的最新一份估值，其他账号没有自己的估值时
  // 直接参考，不再限制同套餐；账号自身估值始终优先。周期倒计时仍各自走本账号的锚点。
  let sharedEstimatesPromise = null;
  const sharedEstimates = () => {
    if (!sharedEstimatesPromise) {
      sharedEstimatesPromise = (async () => {
        const shared = new Map();
        const allEstimates = await CREDIT_USAGE_STORE.listAllModelQuotaEstimates().catch(() => ({}));
        for (const otherUid of Object.keys(allEstimates || {})) {
          if (otherUid === uid) continue;
          const modelsForAccount = allEstimates[otherUid] || {};
          for (const modelId of Object.keys(modelsForAccount)) {
            const value = Object.assign({ uid: otherUid, modelId }, modelsForAccount[modelId]);
            for (const key of modelQuotaKeysFor(catalog.models, modelId)) {
              const prev = shared.get(key);
              if (!prev || Number(value.windowEnd) > Number(prev.windowEnd)) shared.set(key, value);
            }
          }
        }
        return shared;
      })();
    }
    return sharedEstimatesPromise;
  };
  // 同一轮反推窗口只查一次账单；账单补齐后同一窗口的总和只会变大，不会回头改小。
  const windowTotals = new Map();
  const totalsForUid = async (ownerUid, window) => {
    const id = ownerUid + '|' + window.start + ':' + window.end;
    if (!windowTotals.has(id)) {
      windowTotals.set(id, await CREDIT_USAGE_STORE.listModelCreditTotals(ownerUid, window.start, window.end)
        .catch(() => ({})));
    }
    return windowTotals.get(id);
  };
  const totalsFor = (window) => totalsForUid(uid, window);
  // token 总额与账单同为按窗口扫描，同一轮里多个 6004 模型共享同一窗口时只扫描一次。
  const windowTokenTotals = new Map();
  const tokenTotalsForUid = async (ownerUid, window) => {
    const id = ownerUid + '|' + window.start + '|' + window.end;
    if (!windowTokenTotals.has(id)) {
      try {
        windowTokenTotals.set(id, await modelQuotaWindowTokenTotals(ownerUid, window));
      } catch (_) {
        windowTokenTotals.set(id, {});
      }
    }
    return windowTokenTotals.get(id);
  };
  const tokenTotalsFor = (window) => tokenTotalsForUid(uid, window);
  // 6004 用量限制 = 这份额度真的用完了，用触发前 24 小时的消耗当额度估值。
  // 上报时已当场反推过一次，这里再算只为补账单迟到与模型目录别名漏算。
  for (const limit of limits) {
    if (!limit || Number(limit.reasonCode) !== MODEL_QUOTA_EXHAUST_REASON) continue;
    const window = modelQuotaEstimateWindow(limit.observedAt, limit.resetAt);
    if (!window) continue;
    const key = modelQuotaMatchKey(limit.modelId);
    if (!key) continue;
    const keys = modelQuotaKeysFor(catalog.models, limit.modelId);
    const prev = estimateByKey.get(key);
    if (prev && Number(prev.windowEnd) > window.end) continue;
    // 账单会迟到修订：同一窗口也必须按最新账单重算，saveModelQuotaEstimate 负责同窗只涨不跌。
    const estimate = await saveModelQuotaEstimateForLimit({
      uid,
      modelId: limit.modelId,
      observedAt: limit.observedAt,
      resetAt: limit.resetAt,
      catalog,
      now,
      totalsFor,
      tokenTotalsFor,
      stored: estimateByKey,
    });
    if (!estimate) continue;
    for (const name of keys) estimateByKey.set(name, estimate);
  }
  const models = [];
  for (const model of catalog.models) {
    const key = modelQuotaMatchKey(model.id);
    const line = catalog.lines.find((item) => modelQuotaMatchKey(item.freeId) === key) || null;
    // 账单与 token 记录可能按目录别名记账（hy4flash-dev），国内免费模型还会记成
    // `<freeId>-free`（hy4.1-flash 记成 hy4.1-flash-free），这些别名同样算到这个模型头上。
    const keys = [key].concat((model.aliases || []).map(modelQuotaMatchKey).filter(Boolean));
    if (line) {
      const freeAlias = modelQuotaMatchKey(line.freeId + '-free');
      if (freeAlias && keys.indexOf(freeAlias) === -1) keys.push(freeAlias);
    }
    const record = line ? pickModelQuotaRecord(records, line.freeId) : null;
    let limit = null;
    for (const item of limits) {
      if (!item || keys.indexOf(modelQuotaMatchKey(item.modelId)) === -1) continue;
      if (!limit) { limit = item; continue; }
      const itemExhausted = Number(item.reasonCode) === MODEL_QUOTA_EXHAUST_REASON;
      const limitExhausted = Number(limit.reasonCode) === MODEL_QUOTA_EXHAUST_REASON;
      // 同一模型同时有 6000（请求受限）与 6004（额度耗尽）时展示 6004，避免耗尽灯与
      // 额度估算被持续更久的 6000 记录盖掉；同码才比较解封时间。
      if (itemExhausted !== limitExhausted) {
        if (itemExhausted) limit = item;
        continue;
      }
      if ((Number(item.resetAt) || 0) > (Number(limit.resetAt) || 0)) limit = item;
    }
    let used = null;
    for (const name of keys) {
      const item = usedByKey.get(name);
      if (!item) continue;
      used = used || { used: 0, count: 0 };
      used.used += item.used;
      used.count += item.count;
    }
    // 反推额度：每个账号每个模型走自己的 24 小时倒计时。锚点优先级：
    //   1) 本账号自己的估值（解封时间 resetAt；缺失时按反推窗口结束 + 24h）；
    //   2) 本账号该模型自己的 6004 解封时间；
    //   3) 本账号该模型持久化的周期锚点（首次看到时落库），每账号每模型独立。
    // 借用别的账号估值时只换额度大小（积分与 token 额度），倒计时仍用本账号锚点，
    // 各账号倒计时互不通用；不再退回滚动 24 小时窗口。
    // 免费行也参与：官方百分比只在有效时接管展示，官方失效（无有效 record）时
    // 同样能用自身估值或借用值算剩余，悬浮条也能换算 token 与积分。
    const ownEstimate = estimateByKey.get(key) || null;
    let estimate = ownEstimate;
    if (!estimate) {
      estimate = (await sharedEstimates()).get(key) || null;
    }
    if (estimate) {
      // 借用的估值属于别的账号：先刷新那个账号最近账单，再按它的反推窗口重算积分额度；
      // 官方结算后修订会把同窗消耗抬高，额度估值只能跟着抬高。
      const ownerUid = String(estimate.uid || uid);
      if (ownerUid !== uid && typeof refreshAccountBilling === 'function') {
        try {
          await refreshAccountBilling(ownerUid, {
            from: Number(estimate.windowStart) > 0 ? Number(estimate.windowStart) : now - MODEL_QUOTA_PERIOD_MS,
          });
        } catch (_) {}
      }
      const windowStart = Number(estimate.windowStart);
      const windowEnd = Number(estimate.windowEnd);
      const ownerKeys = modelQuotaKeysFor(catalog.models, estimate.modelId);
      if (ownerKeys.indexOf(modelQuotaMatchKey(estimate.modelId)) === -1) ownerKeys.push(modelQuotaMatchKey(estimate.modelId));
      if (estimate.modelId && windowStart > 0 && windowEnd > windowStart) {
        const latestCredit = modelQuotaSumKeys(
          await totalsForUid(ownerUid, { start: windowStart, end: windowEnd }),
          ownerKeys
        );
        if (latestCredit > Number(estimate.quotaCredit) + 0.005) {
          estimate.quotaCredit = latestCredit;
          if (CREDIT_USAGE_STORE.saveModelQuotaEstimate) {
            try {
              await CREDIT_USAGE_STORE.saveModelQuotaEstimate({
                uid: ownerUid,
                modelId: estimate.modelId,
                quotaCredit: estimate.quotaCredit,
                quotaTokens: Number(estimate.quotaTokens) || 0,
                tokensMetric: Number(estimate.tokensMetric) || 0,
                windowStart,
                windowEnd,
                resetAt: Number(estimate.resetAt) > 0 ? Number(estimate.resetAt) : null,
                updatedAt: now,
              });
            } catch (error) {
              log(`[quota] 更新借用额度估值失败: model=${estimate.modelId} ${String(error && error.message || error).slice(0, 160)}`);
            }
          }
        }
      }
    }
    if (estimate) estimate = await backfillModelQuotaTokens(estimate, keys, now, tokenTotalsForUid);
    // 0/0 估值不进入本轮有效估值：没有积分也没有 token 额度时对展示没有意义。
    if (estimate && !(Number(estimate.quotaCredit) > 0 || Number(estimate.quotaTokens) > 0)) estimate = null;
    // 免费行没有 6004 估值时，用官方剩余百分比 + 本周期已用 token/积分反推总额度，
    // 让悬浮也能看到估算 token 与积分；官方剩余 0% 时按 0 展示剩余。
    let derivedEstimate = null;
    if (!estimate && line && record && record.remainPercent !== null && record.remainPercent < 100) {
      const usedPercent = 100 - Number(record.remainPercent);
      if (usedPercent > 0) {
        const resetAt = Number(record.resetAt) > now ? Number(record.resetAt) : 0;
        const windowStart = resetAt > 0 ? resetAt - MODEL_QUOTA_PERIOD_MS : now - MODEL_QUOTA_PERIOD_MS;
        if (now > windowStart) {
          const window = { start: windowStart, end: now };
          const [creditTotals, tokenTotals] = await Promise.all([totalsFor(window), tokenTotalsForUid(uid, window)]);
          const usedCredits = modelQuotaSumKeys(creditTotals, keys);
          const usedTokens = modelQuotaSumKeys(tokenTotals, keys);
          if (usedCredits > 0 || usedTokens > 0) {
            derivedEstimate = {
              quotaCredit: usedCredits > 0 ? usedCredits * 100 / usedPercent : 0,
              quotaTokens: usedTokens > 0 ? Math.round(usedTokens * 100 / usedPercent) : 0,
              tokensMetric: MODEL_QUOTA_TOKEN_METRIC,
              derivedUsed: usedCredits,
              derivedUsedTokens: usedTokens,
              derivedResetAt: resetAt,
            };
            estimate = derivedEstimate;
          }
        }
      }
    }
    let estimatePercent = null;
    let estimateUsed = 0;
    let estimateUsedTokens = null;
    let estimateResetAt = 0;
    if (derivedEstimate) {
      estimatePercent = record ? record.remainPercent : null;
      estimateUsed = derivedEstimate.derivedUsed;
      estimateUsedTokens = derivedEstimate.derivedUsedTokens;
      estimateResetAt = derivedEstimate.derivedResetAt;
    } else if (estimate) {
      let anchor = 0;
      if (ownEstimate) {
        anchor = Number(ownEstimate.resetAt) > 0
          ? Number(ownEstimate.resetAt)
          : Number(ownEstimate.windowEnd) + MODEL_QUOTA_PERIOD_MS;
      } else if (limit && Number(limit.reasonCode) === MODEL_QUOTA_EXHAUST_REASON && Number(limit.resetAt) > 0) {
        // 只有 6004 额度耗尽限流才能当额度周期锚点；6000 只是请求受限，
        // 拿它的 resetAt 会污染本账号的周期倒计时与估算百分比。
        anchor = Number(limit.resetAt);
      } else {
        const cycle = cycles[model.id];
        const prevAnchor = cycle && Number(cycle.anchorAt) > 0 ? Number(cycle.anchorAt) : 0;
        anchor = await modelQuotaCycleAnchor(uid, keys, prevAnchor, now);
        if (!(anchor > 0)) anchor = now;
        if (anchor !== prevAnchor) {
          cycles[model.id] = { anchorAt: anchor };
          if (CREDIT_USAGE_STORE.saveModelQuotaCycle) {
            await CREDIT_USAGE_STORE.saveModelQuotaCycle({ uid, modelId: model.id, anchorAt: anchor }).catch(() => {});
          }
        }
      }
      if (!(anchor > 0)) {
        // 极端兜底：估值缺少锚点时也按本账号当前周期起算并落库。
        anchor = now;
        if (!cycles[model.id]) {
          cycles[model.id] = { anchorAt: anchor };
          if (CREDIT_USAGE_STORE.saveModelQuotaCycle) {
            await CREDIT_USAGE_STORE.saveModelQuotaCycle({ uid, modelId: model.id, anchorAt: anchor }).catch(() => {});
          }
        }
      }
      const period = modelQuotaEstimatePeriod(anchor, now);
      if (period && period.waiting) {
        estimatePercent = 0;
        estimateUsed = estimate.quotaCredit;
        estimateResetAt = period.end;
      } else if (period) {
        const periodWindow = { start: period.start, end: Math.min(period.end, now) };
        estimateUsed = modelQuotaSumKeys(await totalsFor(periodWindow), keys);
        estimatePercent = modelQuotaEstimatePercent(estimate.quotaCredit, estimateUsed);
        // 免费模型账单积分恒为 0，积分口径算不出百分比；有 token 额度时按本账号
        // 同周期 token 消耗折算剩余比例，并下发已用 token，不冒充积分口径。
        if (estimatePercent === null && Number(estimate.quotaTokens) > 0) {
          estimateUsedTokens = modelQuotaSumKeys(await tokenTotalsForUid(uid, periodWindow), keys);
          estimatePercent = modelQuotaEstimatePercent(estimate.quotaTokens, estimateUsedTokens);
        }
        estimateResetAt = period.end;
      } else {
        estimatePercent = 0;
        estimateUsed = estimate.quotaCredit;
        estimateResetAt = anchor + MODEL_QUOTA_PERIOD_MS;
      }
    }
    let dayTokens = 0;
    for (const name of keys) dayTokens += Number(dayTokensByKey.get(name) || 0);
    models.push({
      id: model.id,
      name: model.name,
      freeId: line ? line.freeId : '',
      paidId: line ? line.paidId : '',
      creditRate: model.creditRate,
      descriptionZh: model.descriptionZh || '',
      descriptionEn: model.descriptionEn || '',
      badges: Array.isArray(model.badges) ? model.badges : [],
      promotions: Array.isArray(model.promotions) ? model.promotions : [],
      remainPercent: record ? record.remainPercent : null,
      resetAt: record ? record.resetAt : 0,
      status: record ? record.status : '',
      todayCredits: used ? Math.round(used.used * 100) / 100 : 0,
      todayCalls: used ? used.count : 0,
      // 账号当日该模型 token 累加：保留给旧口径与调试，悬浮换算已改用估算 token 额度。
      dayTokens: Math.round(dayTokens),
      limitResetAt: limit && Number(limit.resetAt) > 0 ? Number(limit.resetAt) : 0,
      limitReason: limit && Number(limit.reasonCode) ? Number(limit.reasonCode) : 0,
      // 官方行也透传估算绝对值：官方只给百分比，悬浮条的 token 与积分换算要用
      // 自身估值。百分比本身官方优先，只有官方失效时展示层才回退到估算值。
      estimateQuota: estimate ? estimate.quotaCredit : null,
      estimateQuotaTokens: estimate && Number(estimate.quotaTokens) > 0 ? Number(estimate.quotaTokens) : null,
      estimateUsed: estimate ? estimateUsed : null,
      estimateUsedTokens: estimate && estimateUsedTokens !== null ? estimateUsedTokens : null,
      estimatePercent: estimate ? estimatePercent : null,
      estimateResetAt: estimate ? estimateResetAt : 0,
      estimateShared: !!(estimate && !ownEstimate && !derivedEstimate),
    });
  }
  // 免费额度与积分额度是两份独立额度：免费额度用完后用户会切到同一模型的付费行继续花积分，
  // 付费行需要带上免费行的重置时间与独立的积分额度估算。免费行也挂同一份积分额度，
  // 便于宿主把状态标成 creditUsing 时直接切到积分口径展示。
  const rowsById = new Map();
  for (const row of models) rowsById.set(modelQuotaMatchKey(row.id), row);
  for (const row of models) {
    if (!row.freeId) continue;
    row.freeResetAt = Number(row.resetAt) > 0 ? Number(row.resetAt) : 0;
    row.freeRemainPercent = row.remainPercent === null ? null : row.remainPercent;
    row.freeStatus = row.status || '';
    const paidKey = modelQuotaMatchKey(row.paidId);
    const paidRow = paidKey ? rowsById.get(paidKey) : null;
    let creditSpent = 0;
    if (paidRow) {
      const paidKeys = modelQuotaKeysFor(catalog.models, paidRow.id);
      if (paidKeys.indexOf(modelQuotaMatchKey(paidRow.id)) === -1) paidKeys.push(modelQuotaMatchKey(paidRow.id));
      const cycleStart = Number(row.resetAt) > now
        ? Number(row.resetAt) - MODEL_QUOTA_PERIOD_MS
        : now - MODEL_QUOTA_PERIOD_MS;
      if (now > cycleStart) {
        creditSpent = modelQuotaSumKeys(await totalsForUid(uid, { start: cycleStart, end: now }), paidKeys);
      }
      if (!(creditSpent > 0)) creditSpent = Number(paidRow.todayCredits) || 0;
    }
    const freeExhausted = row.status === 'exhausted'
      || (row.remainPercent !== null && row.remainPercent <= 0)
      || (row.limitReason === MODEL_QUOTA_EXHAUST_REASON && Number(row.limitResetAt) > now);
    // 免费额度耗尽后只要本周期已经花过积分，就切到积分额度口径；
    // 免费额度还没用完时不因为别的时段花过积分提前切走。
    row.creditUsing = row.status === 'creditUsing' || (freeExhausted && creditSpent > 0);
    row.creditSpent = creditSpent;
    const paidLimited = !!(paidRow && paidRow.limitReason === MODEL_QUOTA_EXHAUST_REASON && Number(paidRow.limitResetAt) > now);
    const creditPercent = paidLimited
      ? 0
      : (paidRow && paidRow.estimatePercent !== null ? paidRow.estimatePercent : null);
    const credit = {
      creditPercent,
      creditQuota: paidRow ? paidRow.estimateQuota : null,
      creditQuotaTokens: paidRow ? paidRow.estimateQuotaTokens : null,
      creditUsed: paidRow ? paidRow.estimateUsed : null,
      creditUsedTokens: paidRow ? paidRow.estimateUsedTokens : null,
      creditResetAt: paidRow ? paidRow.estimateResetAt : 0,
      creditShared: !!(paidRow && paidRow.estimateShared),
    };
    Object.assign(row, credit);
    if (!paidRow) continue;
    paidRow.freePairId = row.freeId;
    paidRow.freeResetAt = row.freeResetAt;
    paidRow.freeRemainPercent = row.freeRemainPercent;
    paidRow.freeStatus = row.freeStatus;
    paidRow.creditSpent = creditSpent;
    Object.assign(paidRow, credit);
  }
  // 先能用的，再限流中的，再估得出剩余的，最后按倍率从低到高：关键行不滚动就能看到。
  const rank = (row) => (row.freeId ? 0 : (row.limitResetAt ? 1 : (row.estimatePercent !== null ? 2 : 3)));
  models.sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff) return diff;
    if (rank(a) === 1) return (a.limitResetAt || 0) - (b.limitResetAt || 0);
    if (rank(a) === 2) {
      const pa = a.estimatePercent === null ? Infinity : a.estimatePercent;
      const pb = b.estimatePercent === null ? Infinity : b.estimatePercent;
      if (pa !== pb) return pa - pb;
    }
    if (rank(a) === 3) {
      const ra = a.creditRate === null ? Infinity : a.creditRate;
      const rb = b.creditRate === null ? Infinity : b.creditRate;
      if (ra !== rb) return ra - rb;
    }
    return a.name.localeCompare(b.name);
  });
  const cachedCredit = accountCreditCache.get(uid) || {};
  const daily = await listDailyUsage([account], day).then((all) => (all && all[uid]) || null).catch(() => null);
  return {
    uid,
    models,
    account: {
      credits: typeof cachedCredit.credits === 'number' ? cachedCredit.credits : null,
      unlimited: cachedCredit.creditUnlimited === true,
      creditsStale: cachedCredit.creditsStale === true,
      todayCredits: daily ? daily.used : null,
      todayCalls: daily ? daily.count : null,
    },
    error: '',
  };
}

async function listDailyUsage(accounts, date = todayStr()) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!list.length) return {};
  return CREDIT_USAGE_STORE.listDailyUsage(list.map((account) => account.uid), date);
}

// 归属改写之后必须把「改写前属于谁」落进归属时间段表：token 用量按记录时间戳
// 查当时的账号，缺了这段历史就只能算到迁移目标头上。
// 只在数据库写入成功之后调用，失败也不回滚迁移本身（缺段等于沿用旧口径）。
async function recordSessionOwnershipTransfer(rows, targetUid, at, reason, options = {}) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => ({ id: String(row && row.id || ''), uid: String(row && (row.uid || row.user_id) || '') }))
    .filter((row) => row.id && row.uid && row.uid !== targetUid);
  if (!list.length) return { ok: true, closed: 0, opened: 0 };
  try {
    const result = await CREDIT_USAGE_STORE.recordOwnershipTransfer({ rows: list, targetUid, at });
    if (result && result.closed) log(`[${reason}] 会话归属时间段已记录 sessions=${result.closed}`);
    return { ok: true, closed: Number(result && result.closed) || 0, opened: Number(result && result.opened) || 0 };
  } catch (error) {
    // strict 用在「会话 user_id 已经提交」之后：这时吞掉记账失败会留下一批没有
    // 归属段的会话，历史用量会被当前归属兜底算给新账号。必须让调用方知道。
    if (options.strict) throw error;
    log(`[${reason}] 会话归属时间段记录失败: ${String(error && error.message || error).slice(0, 160)}`);
    return { ok: false, error };
  }
}

// 旧版本的共享池迁移直接改写 sessions.user_id，历史归属在客户端库里只剩
// 「共享池备份」这一份证据。启动时读一次备份，把「备份之前归旧账号、备份之后
// 归当前账号」落成归属段，让修复前迁移过的历史用量回到原账号，而不是永久
// 留在未归属里。只补完全没有归属段的会话：有段说明迁移已经记过账，不能拿
// 备份覆盖更新的证据。备份不存在、打不开或时间无效时安静跳过。
let ownerPeriodsBootstrapPromise = null;
function ensureOwnerPeriodsBootstrap() {
  if (!ownerPeriodsBootstrapPromise) ownerPeriodsBootstrapPromise = bootstrapOwnerPeriodsFromBackup();
  return ownerPeriodsBootstrapPromise;
}

async function bootstrapOwnerPeriodsFromBackup() {
  try {
    const dbFileName = sharedPoolDbFileName();
    const info = readSharedPoolBackupInfo(DATA_DIR, '', dbFileName);
    if (!info || !info.exists || !info.dir) return { sessions: 0, points: 0 };
    let at = info.createdAt ? Date.parse(info.createdAt) : NaN;
    if (!Number.isSafeInteger(at) || at <= 0) {
      try { at = Math.round(fs.statSync(path.join(info.dir, dbFileName)).mtimeMs); } catch (_) { return { sessions: 0, points: 0 }; }
    }
    if (!Number.isSafeInteger(at) || at <= 0) return { sessions: 0, points: 0 };
    let sqlite = null;
    try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }
    if (!sqlite || typeof sqlite.DatabaseSync !== 'function') return { sessions: 0, points: 0 };
    let backupRows = [];
    let db = null;
    try {
      db = new sqlite.DatabaseSync(path.join(info.dir, dbFileName), { readOnly: true });
      // 备份库的表名随产品不同：WorkBuddy 的 workbuddy.db 是 sessions，
      // CodeBuddy 的 codebuddy.db 是 conversations（两表同形，都有 id 与 user_id）。
      // 写死 sessions 会让 CodeDaddy 每次启动都报 no such table 并静默跳过恢复。
      const table = pickSessionTable(db);
      if (!table) return { sessions: 0, points: 0 };
      backupRows = db.prepare(`SELECT id, user_id FROM ${table};`).all();
    } catch (error) {
      log('[owner-periods] 读取共享池备份失败 跳过历史归属恢复: ' + String(error && error.message || error).slice(0, 160));
      return { sessions: 0, points: 0 };
    } finally {
      try { if (db) db.close(); } catch (_) {}
    }
    if (!backupRows.length) return { sessions: 0, points: 0 };
    const currentRows = await sqliteQuery('SELECT id, user_id FROM sessions;');
    const currentOwners = new Map(currentRows.map((row) => [String(row.id || ''), String(row.user_id || '')]));
    const existing = await CREDIT_USAGE_STORE.listOwnerPeriods();
    const plan = planBackupPeriods({
      rows: backupRows.map((row) => ({ id: row.id, uid: row.user_id })),
      currentOwners,
      existing,
      at,
    });
    if (!plan.length) return { sessions: 0, points: 0 };
    const points = await CREDIT_USAGE_STORE.saveOwnerPeriods(plan);
    const sessions = new Set(plan.map((item) => item.sessionId)).size;
    log(`[owner-periods] 已按共享池备份恢复历史归属 sessions=${sessions} points=${points} backupAt=${new Date(at).toISOString()}`);
    return { sessions, points };
  } catch (error) {
    log('[owner-periods] 历史归属恢复失败: ' + String(error && error.message || error).slice(0, 160));
    return { sessions: 0, points: 0 };
  }
}

// token 统计读归属时间段：只认「迁移前登记过」的段。
// 不能用当前 sessions.user_id 给历史会话补段——那等于把今天的所有者永久
// 钉到过去，正是「全部用量算到一个账号」的成因。
async function tokenOwnerPeriods() {
  try {
    return await CREDIT_USAGE_STORE.listOwnerPeriods();
  } catch (error) {
    log('[token-stats] 读取会话归属时间段失败: ' + String(error && error.message || error).slice(0, 160));
    return null;
  }
}

// 请求级归属：积分记录里每笔请求都带着当时的账号，切号改写 sessions.user_id
// 也不会动它，因此这是最可靠的一层证据。表随使用增长（每条请求一行），读结果
// 缓存一分钟；失败时沿用上一份，宁可晚一分钟也不让归属瞬间掉光。
const TOKEN_REQUEST_OWNERS_TTL_MS = 60 * 1000;
let tokenRequestOwnersCache = { at: 0, map: null, reading: null };
async function tokenRequestOwners() {
  const now = Date.now();
  if (tokenRequestOwnersCache.map && now - tokenRequestOwnersCache.at < TOKEN_REQUEST_OWNERS_TTL_MS) {
    return tokenRequestOwnersCache.map;
  }
  if (tokenRequestOwnersCache.reading) return tokenRequestOwnersCache.reading;
  tokenRequestOwnersCache.reading = (async () => {
    try {
      const map = await CREDIT_USAGE_STORE.listRequestOwners();
      tokenRequestOwnersCache = { at: Date.now(), map, reading: null };
      return map;
    } catch (error) {
      tokenRequestOwnersCache.reading = null;
      log('[token-stats] 读取请求级归属失败: ' + String(error && error.message || error).slice(0, 160));
      return tokenRequestOwnersCache.map || null;
    }
  })();
  return tokenRequestOwnersCache.reading;
}

// 自动同步的 lineage 是会话被复制/迁移过的账本：只有唯一账号时才算归属证据，
// 多账号说明这是跨账号副本，交给统计层记为未归属。
function tokenLineageOwners() {
  try {
    const config = readAutoCopyConfig(DATA_DIR);
    const owners = new Map();
    for (const lineage of Object.values(config.sessions || {})) {
      const members = Array.isArray(lineage && lineage.members) ? lineage.members : [];
      for (const member of members) {
        const id = String(member && member.id || '');
        const uid = String(member && member.uid || '');
        if (!id || !uid) continue;
        const list = owners.get(id) || [];
        if (!list.includes(uid)) list.push(uid);
        owners.set(id, list);
      }
    }
    return owners;
  } catch (_) {
    return null;
  }
}

async function syncCurrentCreditUsage(uid, accessToken) {
  const existing = creditUsageSyncInFlight.get(uid);
  if (existing) return existing;
  const task = (async () => {
    const now = new Date();
    const nowMs = now.getTime();
    const state = await CREDIT_USAGE_STORE.getSyncState(uid);
    if (state && Number.isFinite(state.lastSuccessAt) && nowMs - state.lastSuccessAt < CREDIT_USAGE_REFRESH_MS) {
      return CREDIT_USAGE_STORE.dailyUsageForUid(uid, todayStr(now));
    }
    // 官方积分先给暂估、结算后按同一 requestId 调高。增量锚点会停在最新请求上，
    // 之前请求的修订永远拉不到；额度反推需要最近 24 小时窗口跨到的昨天与今天，
    // 因此每个刷新周期重拉最近两天的完整账单，按 requestId upsert 覆盖修订值。
    const startTime = startOfLocalDay(new Date(nowMs - 24 * 60 * 60 * 1000));
    const result = await fetchUsageSinceAnchor({
      accessToken,
      apiHost: (typeof apiHostForToken === 'function'
        ? apiHostForToken(accessToken, PROFILE.apiHost)
        : (PROFILE.apiHost || 'https://www.workbuddy.cn')) || 'https://www.workbuddy.cn',
      startTime,
      endTime: now,
    });
    await CREDIT_USAGE_STORE.saveSuccessfulSync({
      uid,
      records: result.records,
      anchorRequestId: result.newestRequestId || (state && state.anchorRequestId) || '',
      syncedAt: nowMs,
    });
    return CREDIT_USAGE_STORE.dailyUsageForUid(uid, todayStr(now));
  })();
  creditUsageSyncInFlight.set(uid, task);
  try {
    return await task;
  } finally {
    if (creditUsageSyncInFlight.get(uid) === task) creditUsageSyncInFlight.delete(uid);
  }
}

/* ================= 加密导出 / 导入 =================
 * v2 导出：用户在面板输入非空密码；随机 salt + AES-256-GCM，密码不落盘、不写日志。
 * v1 导入：兼容历史固定密码 workdaddy 的导出文件，空密码即走旧格式默认值。
 */
const EXPORT_PASSPHRASE = 'workdaddy';
const EXPORT_KDF_SALT = 'WorkDaddy-account-export-v1';

function exportSecretKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32);
}

function decryptLegacyExport(b64, password) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length <= 28) throw new Error('导出数据不完整或已损坏');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', exportSecretKey(password || EXPORT_PASSPHRASE, EXPORT_KDF_SALT), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

let builtinAutomationMarkersCache = { key: '', value: {} };
function readBuiltinAutomationMarkers() {
  try {
    const file = path.join(DATA_DIR, 'automation-builtins.json');
    const stat = fs.statSync(file);
    const key = stat.mtimeMs + ':' + stat.size;
    if (builtinAutomationMarkersCache.key !== key) {
      builtinAutomationMarkersCache = { key, value: JSON.parse(fs.readFileSync(file, 'utf8')) || {} };
    }
    return builtinAutomationMarkersCache.value;
  } catch (_) {
    return {};
  }
}
// 长轮询只比较影响列表展示的字段；runs.logs 等高频内容不参与签名。
// 返回固定长度 SHA-256，避免任务较多时把完整 JSON 塞进 URL 造成超长请求。
function automationStateSignature(tasks, runs, markers, accountContext) {
  const payload = JSON.stringify([
    tasks.map((task) => [task.id, task.enabled, task.updatedAt, task.revision, task.name, task.description, task.schedule, task.trigger,
      typeof blockingOpsForStandalone === 'function' ? blockingOpsForStandalone(task) : (taskRunsWithoutHostPage(task) ? [] : ['dom.*']),
      typeof isStandaloneHy3KeepAliveTask === 'function' ? isStandaloneHy3KeepAliveTask(task) : false]),
    runs.map((run) => [run.id, run.taskId, run.status, run.phase, run.startedAt, run.finishedAt, run.error, run.failureStage, run.failureReason, run.stopRequested, run.logs ? run.logs.length : 0,
      run.progress ? [run.progress.current, run.progress.total, run.progress.account, run.progress.label, run.progress.success, run.progress.skipped, run.progress.failed, run.progress.failures, run.progress.skips] : null,
      run.summary ? [run.summary.success, run.summary.traveling, run.summary.skipped, run.summary.failed, run.summary.conversationIds] : null]),
    markers || {},
    accountContext || null,
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex');
}
function readAutomationRawSnapshot() {
  const display = readDisplayAutomations();
  const tasks = display.tasks;
  const accountContext = buildAutomationAccountContext(display);
  const markers = readBuiltinAutomationMarkers();
  const runs = Array.from(automationRuns.values()).slice(-50).map(automationPublicRun);
  return { tasks, markers, runs, accountContext, signature: automationStateSignature(tasks, runs, markers, accountContext) };
}
function buildAutomationSnapshot(raw = readAutomationRawSnapshot()) {
  return {
    signature: raw.signature,
    tasks: raw.tasks.map((task) => {
      const blockingOps = typeof blockingOpsForStandalone === 'function' ? blockingOpsForStandalone(task) : (taskRunsWithoutHostPage(task) ? [] : ['dom.*']);
      return {
        ...task,
        manualRunnable: canManuallyRunTask(task),
        compatible: isTaskCompatible(task),
        standaloneRunnable: blockingOps.length === 0,
        standaloneBlockingOps: blockingOps,
        hy3KeepAlive: typeof isStandaloneHy3KeepAliveTask === 'function' ? isStandaloneHy3KeepAliveTask(task) : false,
        builtinManaged: raw.markers[task.id] === true || raw.markers[task.id] && raw.markers[task.id].managed === true,
      };
    }),
    runs: raw.runs,
    accountContext: raw.accountContext || { unknown: false, uid: '', scoped: 0, reason: '', degraded: false, degradedReason: '' },
  };
}

// 独立模式只改运行时返回的能力子集与协议文案，不改 AUTOMATION_CAPABILITIES 常量，四产品同源。
function standaloneCapabilityAllowed(item) {
  if (!item || typeof item !== 'object') return false;
  const id = String(item.id || '');
  if (!id || id.startsWith('event.')) return false;
  const example = Object.assign({ op: id }, item.example && typeof item.example === 'object' ? item.example : {});
  // account.forEach 本身是独立安全 op，仅带 switch 的旧说明需要收窄为不切换账号。
  if (id === 'account.forEach') {
    delete example.switch;
    delete example.switchAccounts;
  }
  return blockingOpsForStandalone({ steps: [example] }).length === 0;
}
function standaloneCapabilityItem(item) {
  if (item.id === 'account.forEach') {
    return Object.assign({}, item, {
      descriptionZh: '对全部或指定账号依次执行步骤 不切换客户端登录账号 使用账号备份凭据在云端发送 V3 支持 prepare 只读准备与 condition 筛选',
      descriptionEn: 'Iterate all or selected accounts without switching the logged-in account. Use account backup credentials for cloud sending. V3 supports read-only prepare steps and a condition.',
      example: { op: 'account.forEach', accounts: 'all', steps: [{ op: 'session.cloudCreate', message: '1+1=', timeoutMs: 90000 }] },
    });
  }
  if (item.id === 'session.cloudCreate') {
    return Object.assign({}, item, {
      descriptionZh: '使用循环账号的备份凭据在云端新建会话并发送一条消息 不切换当前账号 不依赖宿主页面 可选 model 与 timeoutMs 1000–300000 默认 90000 model 省略或 auto 时优先使用有免费额度的模型 没有免费额度时使用积分倍率最低的模型 返回账号 会话 模型与完成状态',
      descriptionEn: 'Create a cloud conversation and send one message using the current loop account backup credential without switching accounts or needing the host page. Optional model and timeoutMs 1000–300000 (default 90000); when model is omitted or auto, prefers a model with free quota and falls back to the lowest credit multiplier. Returns account, conversation, model and stop status.',
      example: { op: 'session.cloudCreate', message: '1+1=', timeoutMs: 90000, saveAs: 'receipt' },
    });
  }
  return item;
}
function standaloneProtocolText(language, capabilities) {
  const zh = language !== 'en';
  const lines = zh ? [
    '独立应用自动化任务协议',
    '独立应用没有宿主页面与调试端口 任务只能使用下列不依赖宿主页面的能力',
    '触发器仅支持 manual 手动运行与 schedule 定时触发 定时支持 interval daily weekly monthly once 使用电脑本地时区 错过不补跑 运行中跳过',
    '账号循环 account.forEach 不要设置 switch 或 switchAccounts 发送消息使用 session.cloudCreate 与 timeoutMs 不依赖宿主页面 不切换当前登录账号 模型省略或 auto 时优先使用免费额度模型 执行结束后会自动清理本次云端会话',
    '任务 JSON schemaVersion 3 id 唯一 name 必填 enabled 控制启用 concurrency.policy 只支持 skip variables 是任务初始变量 steps 是主步骤',
    '已保存的旧任务若包含宿主页面操作 请通过升级为云端发送修复 不要自动改写',
    '可用能力',
  ] : [
    'Standalone app automation task protocol',
    'The standalone app has no host page or debug port. Tasks may only use the capabilities listed below that do not depend on the host page.',
    'Triggers support manual and schedule (interval, daily, weekly, monthly, once) in local computer time. Missed or overlapping runs are skipped.',
    'Do not set switch or switchAccounts on account.forEach. Send messages with session.cloudCreate and timeoutMs. This does not depend on the host page or switch the logged-in account. When model is omitted or auto, a free-quota model is preferred; cloud conversations created by a run are cleaned up automatically afterwards.',
    'Task JSON uses schemaVersion 3, a unique id, a required name, enabled for lifecycle triggers, concurrency.policy skip, variables, and steps.',
    'Existing saved tasks with host-page operations can be repaired with Upgrade to cloud sending. Do not rewrite them automatically.',
    'Available capabilities',
  ];
  capabilities.forEach((item) => {
    lines.push(item.id + ' ' + (zh ? item.zh + ' ' + (item.descriptionZh || '') : item.en + ': ' + (item.descriptionEn || '')));
    if (item.example) lines.push(JSON.stringify(item.example));
  });
  return lines.join('\n');
}
function standaloneRepairInfo(task, blockingOps) {
  const ops = Array.isArray(blockingOps) ? blockingOps : [];
  if (!STANDALONE_WINDOW || !ops.length) return null;
  const upgradeable = typeof isStandaloneHy3KeepAliveTask === 'function' && isStandaloneHy3KeepAliveTask(task);
  return {
    message: upgradeable
      ? '该任务可通过升级为云端发送修复 调用 POST /api/automations/hy3-upgrade'
      : '独立应用不支持此任务 请编辑步骤改用 session.cloudCreate 云端发送 移除宿主页面与会话操作',
    action: upgradeable ? 'upgrade-cloud-send' : 'edit-task',
    endpoint: upgradeable ? '/api/automations/hy3-upgrade' : '/api/automations',
    upgradeable,
    blockingOps: ops,
  };
}

// 会话删除的唯一实现：面板删除与「官方删除同步核对」共用事务删除路径
// deleteSessionCopiesTransactional。顺序固定：预检 → 操作日志 → 隔离区文件 →
// 同步排除记录（阻止下一次全量同步复活）→ DB 行；失败按逆序补偿，不留空壳行。
// ---------------------------------------------------------------------------
// 会话写操作的事务层：预检 → 操作日志 → 隔离区 → 逆序补偿
//
// 删除要同时改数据库行、搬消息文件、写删除排除记录；任何一步失败都会留下
// 「行删了文件还在」或「文件搬走了行还在」。这里先把受影响的行与 meta 记进
// 操作日志、文件搬进隔离区，再删行；失败按逆序搬回，成功才真正清理。
// ---------------------------------------------------------------------------

const SESSION_OPS_WRITE_TABLES = new Set(['sessions', 'spaces', 'space_folders', 'session_model_switch_events']);

function rawSessionStore() {
  return CODEBUDDY_SESSIONS || SESSION_DB;
}

// 行快照必须保留 NULL 与真实类型：sqliteQuery 会把所有值转成字符串，
// 用它快照再写回会把 deleted_at 的 NULL 变成空串，等于把软删标记改成「已删于 0」。
function queryRawRows(sql, params = []) {
  return Promise.resolve().then(() => rawSessionStore().all(sql, sessionDatabaseParams(sql, params)));
}

function insertRowStatement(table, row) {
  const name = String(table || '');
  if (!SESSION_OPS_WRITE_TABLES.has(name)) throw new Error('不允许恢复的数据表: ' + name);
  if (!row || typeof row !== 'object') throw new Error('行快照无效');
  const columns = Object.keys(row).filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
  if (!columns.length) throw new Error('行快照没有字段');
  return {
    sql: 'INSERT OR REPLACE INTO ' + name + ' (' + columns.join(',') + ') VALUES (' + sqlPlaceholders(columns) + ');',
    params: columns.map((key) => (row[key] === undefined ? null : row[key])),
  };
}

async function restoreSessionRows(table, rows) {
  const statements = (Array.isArray(rows) ? rows : []).map((row) => insertRowStatement(table, row));
  if (!statements.length) return;
  await sqliteTransaction(statements);
}

async function sessionDataPreflight(options = {}) {
  const checks = [];
  if (options.lock !== false) checks.push(() => sessionOps.checkNoRecoveryLock(DATA_DIR));
  checks.push(() => sessionOps.checkTableColumns((sql) => sqliteQuery(sql), 'sessions', ['id', 'user_id', 'cwd']));
  // 模型切换事件表是后期新增能力：旧库没有这张表时相关迁移/清理都跳过，不算结构不兼容。
  // 跳过的分支也必须 return 一个 ok:true 的报告：漏 return 会解析成 undefined，
  // 被 preflight 当成失败项，删除与导入会被永久拦在预检这一步。
  checks.push(async () => {
    if (!(await hasSessionModelSwitchEventsTable())) {
      return { name: '表结构 session_model_switch_events', ok: true, skipped: '表不存在，本项跳过' };
    }
    return sessionOps.checkTableColumns((sql) => sqliteQuery(sql), 'session_model_switch_events', ['session_id', 'user_id']);
  });
  // CodeDaddy 没有 spaces / space_folders 两张表，属已知差异，按能力裁剪；
  // 其它表结构缺失一律视为客户端版本变化，拒绝执行。
  if (options.spaces === true && !codeBuddyFiles) {
    checks.push(() => sessionOps.checkTableColumns((sql) => sqliteQuery(sql), 'spaces', ['id', 'user_id', 'primary_folder_path']));
  }
  if (options.dir) checks.push(() => sessionOps.checkWritableDir(options.dir));
  if (options.bytes) checks.push(() => sessionOps.checkFreeBytes(options.dir || PROFILE.dataRoot, Number(options.bytes) * 1.2));
  return sessionOps.preflight(checks);
}

// 预检失败文案统一兜底：失败项缺少 error 时也不能让路由抛 TypeError 变 500。
function sessionPreflightErrorMessage(ready) {
  const failed = ready && Array.isArray(ready.failed) ? ready.failed : [];
  const first = failed[0];
  return String(first && first.error || '会话数据预检失败');
}

async function hasSessionModelSwitchEventsTable() {
  if (typeof sqliteQuery !== 'function') return false;
  try {
    const rows = await sqliteQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='session_model_switch_events' LIMIT 1;");
    return Array.isArray(rows) && rows.length > 0;
  } catch (_) {
    return false;
  }
}

// 删除范围 = 当前账号 + 当前仍连接的账号。
// 断联（显式 userDisabled，或该 lineage 的目标名单里已没有这个账号）的副本保留：
// 用户断开连接的意思就是「那一份归那个账号自己」，删除时不能顺手带走。
async function resolveDeleteScope(requestedIds) {
  const config = readAutoCopyConfig(DATA_DIR);
  const currentUid = String((currentAccount() || {}).uid || '');
  const members = collectLineageMembersForDelete(DATA_DIR, requestedIds);
  const lineageById = new Map();
  members.forEach((member) => {
    if (member && member.id) lineageById.set(String(member.id), String(member.lineageId || ''));
  });
  const candidateIds = Array.from(lineageById.keys()).filter(isValidSessionId);
  if (!candidateIds.length) return { rows: [], kept: [], accounts: [], bytes: 0 };
  const rows = await sqliteQuery(
    'SELECT id, user_id, cwd FROM sessions WHERE id IN (' + sqlPlaceholders(candidateIds) + ') AND COALESCE(is_background_automation, 0) = 0;',
    candidateIds
  );
  const selected = [];
  const kept = [];
  for (const row of rows) {
    const uid = String(row.user_id || '');
    const lineageId = lineageById.get(String(row.id)) || '';
    const lineage = lineageId ? config.sessions[lineageId] : null;
    if (!uid || uid === currentUid) { selected.push(row); continue; }
    // 没有 lineage 的跨账号成员不是「同步副本」；显式断开的也不属于当前连接。
    if (!lineage || lineage.userDisabled === true) { kept.push(Object.assign({}, row, { lineageId })); continue; }
    const allowed = resolveAutoCopyTargets(config, { lineageId, workspace: row.cwd });
    if (allowed === null || allowed.includes(uid)) selected.push(row);
    else kept.push(Object.assign({}, row, { lineageId }));
  }
  const nickByUid = new Map(listAccounts(DATA_DIR).map((account) => [String(account.uid), account.nickname || account.uid]));
  const accounts = [];
  const seen = new Set();
  for (const row of selected) {
    const uid = String(row.user_id || '');
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    accounts.push({ uid, nickname: nickByUid.get(uid) || uid });
  }
  let bytes = 0;
  try {
    const sizes = await readSessionSizesCached(selected.map((row) => String(row.id)));
    for (const value of sizes.values()) if (Number.isFinite(value) && value > 0) bytes += value;
  } catch (_) { bytes = 0; }
  return { rows: selected, kept, accounts, bytes };
}

function sessionOpsRollbackHandlers() {
  return {
    deleteRows: restoreSessionRows,
    removeCreated: async (table, id) => {
      const name = String(table || '');
      if (!SESSION_OPS_WRITE_TABLES.has(name)) throw new Error('不允许清理的数据表: ' + name);
      await sqliteRun('DELETE FROM ' + name + ' WHERE id = ?;', [String(id)]);
    },
    removeSessionFiles: async (id) => {
      const sessionId = String(id || '');
      if (!sessionId) return;
      if (codeBuddyFiles) codeBuddyFiles.remove(sessionId);
      else deleteSessionFiles(PROFILE.dataRoot, sessionId);
      invalidateSessionSize(sessionId);
      try { SESSION_SEARCH.removeSession(sessionId); } catch (_) {}
    },
    restoreFiles: (id, dir) => {
      const restored = restoreQuarantinedFiles(dir, PROFILE.dataRoot);
      if (restored.failed) throw new Error('隔离区搬回失败 ' + restored.failed + ' 个文件');
    },
    restoreMeta: async (file, content, existed) => {
      const target = String(file || '');
      if (!target) throw new Error('缺少待恢复的配置路径');
      if (existed) {
        replaceFileWithRetry(target, Buffer.from(String(content || ''), 'base64'), 0o600);
      } else {
        try { await fs.promises.rm(target, { force: true }); } catch (_) {}
      }
    },
  };
}

// 会话操作恢复锁的唯一解除入口：有操作日志就按日志逆序补偿；
// 导入回滚失败留下的锁按锁里记录的已创建会话清理；都没有时只在确认没有活跃日志后清除。
async function retrySessionOperationRecovery(reason) {
  const lock = sessionOps.readRecovery(DATA_DIR);
  if (!lock) return { ok: true, recovered: false };
  if (lock.opId) {
    const result = await sessionOps.recoverOperation(DATA_DIR, sessionOpsRollbackHandlers(), lock.opId);
    if (!result.ok) {
      return { ok: false, recovered: false, error: '回滚仍未完成 ' + ((result.failures && result.failures[0] && result.failures[0].error) || lock.error || '') };
    }
    log('[session-ops] 已重试补偿 ' + (result.recovered ? result.opId : lock.kind || '') + ' reason=' + (reason || 'manual'));
    return { ok: true, recovered: true, opId: result.opId || '' };
  }
  if (Array.isArray(lock.created)) {
    const failures = [];
    for (const item of lock.created.slice().reverse()) {
      try {
        await sqliteRun('DELETE FROM sessions WHERE id = ?;', [String(item.id)]);
        if (codeBuddyFiles) codeBuddyFiles.remove(item.id);
        deleteSessionFiles(PROFILE.dataRoot, item.id);
        invalidateSessionSize(item.id);
        try { SESSION_SEARCH.removeSession(item.id); } catch (_) {}
      } catch (error) { failures.push(error); }
    }
    for (const spaceId of (Array.isArray(lock.createdSpaces) ? lock.createdSpaces.slice().reverse() : [])) {
      try {
        const left = await sqliteQuery('SELECT COUNT(*) AS n FROM sessions WHERE space_id = ?;', [spaceId]);
        if (!left.length || Number(left[0].n) === 0) await sqliteRun('DELETE FROM spaces WHERE id = ?;', [spaceId]);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) return { ok: false, recovered: false, error: '导入补偿仍未完成 ' + failures[0].message };
    sessionOps.clearRecovery(DATA_DIR);
    log('[session-ops] 已重试导入回滚 reason=' + (reason || 'manual'));
    return { ok: true, recovered: true, kind: 'import' };
  }
  const active = sessionOps.listJournals(DATA_DIR)
    .filter((journal) => [sessionOps.STAGES.APPLYING, sessionOps.STAGES.ROLLING_BACK, sessionOps.STAGES.RECOVERY_REQUIRED].includes(journal.stage));
  if (active.length) {
    const result = await sessionOps.recoverOperation(DATA_DIR, sessionOpsRollbackHandlers());
    if (!result.ok) {
      return { ok: false, recovered: false, error: '回滚仍未完成 ' + ((result.failures && result.failures[0] && result.failures[0].error) || '') };
    }
    return { ok: true, recovered: true, opId: result.opId || '' };
  }
  sessionOps.clearRecovery(DATA_DIR);
  log('[session-ops] 已清除无活跃日志的恢复锁 reason=' + (reason || 'manual'));
  return { ok: true, recovered: false, cleared: true };
}

async function deleteSessionCopiesTransactional(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = Array.from(new Set(list.map((row) => String(row && row.id || '')).filter(isValidSessionId)));
  if (!ids.length) return { deleted: 0, filesRemoved: 0, rulesRemoved: 0 };
  // CodeDaddy 的正文与官方存储绑定，deleteSessions 自带 journal/undo，这里只裁范围。
  // 排除必须写到 lineage 全部成员账号，否则断联副本后续会被全量同步复活/回写。
  if (codeBuddyFiles) return deleteSessionCopies(ids, list, { excludeLineageMembers: true });
  // 删前快照：数据库元数据没有隔离区副本，误删靠这份整库快照兜底；失败不阻塞删除。
  try {
    snapshotSessionDbBeforeDelete({
      dbPath: resolveSessionDbPath(),
      ids,
      log: (message) => log('[sessions-delete] ' + message),
    });
  } catch (error) {
    log('[sessions-delete] 删前快照异常，继续删除: ' + (error && error.message || error));
  }
  const placeholders = sqlPlaceholders(ids);
  const metaFile = path.join(DATA_DIR, 'meta.json');
  let metaBefore = null;
  try { metaBefore = fs.readFileSync(metaFile); } catch (_) { metaBefore = null; }
  const eventsTable = await hasSessionModelSwitchEventsTable();
  const op = sessionOps.createOperation({
    dataDir: DATA_DIR,
    kind: 'delete',
    title: '删除 ' + ids.length + ' 个会话',
    // 删除成功后保留最近一次隔离区 24 小时：误删还能靠它搬回，超过就随下一次操作清理。
    retainMs: 24 * 60 * 60 * 1000,
  });
  const handlers = sessionOpsRollbackHandlers();
  try {
    op.recordMeta(metaFile, metaBefore || Buffer.alloc(0), !!metaBefore);
    // 先记录事件行再记录会话行：回滚逆序恢复时会话先回来、事件再回来，满足关联顺序。
    if (eventsTable) {
      try {
        const eventRows = await queryRawRows('SELECT * FROM session_model_switch_events WHERE session_id IN (' + placeholders + ');', ids);
        if (eventRows.length) op.recordRows('session_model_switch_events', eventRows);
      } catch (error) {
        if (!/no such table/i.test(String(error && error.message || ''))) throw error;
      }
    }
    op.recordRows('sessions', await queryRawRows('SELECT * FROM sessions WHERE id IN (' + placeholders + ');', ids));
    op.beginApply();
    let filesRemoved = 0;
    for (const id of ids) {
      let skipped = 0;
      // 在隔离搬运的每个文件上跳过被占用/已消失项，并让 stageSessionFiles 正常清理
      // 空目录与 files-out 日志；其它错误照旧抛出触发整单回滚。
      const staged = await op.stageSessionFiles(id, (sessionId, dir) => {
        const moved = quarantineSessionFiles(PROFILE.dataRoot, sessionId, dir, {
          skipLocked: true,
          onSkip: (info) => {
            skipped += 1;
            log('[sessions-delete] 跳过被占用文件 ' + String(info && info.path || sessionId) + ': ' + String(info && info.message || ''));
          },
        });
        if (skipped > 0) queueSessionDeleteCleanup(sessionId, 'quarantine-locked');
        return moved;
      });
      filesRemoved += staged.moved;
    }
    const rulesRemoved = recordSessionDeletion(DATA_DIR, list, { preserveMembers: true, excludeLineageMembers: true });
    const deleteStatements = [];
    if (eventsTable) deleteStatements.push({ sql: 'DELETE FROM session_model_switch_events WHERE session_id IN (' + placeholders + ');', params: ids });
    deleteStatements.push({ sql: 'DELETE FROM sessions WHERE id IN (' + placeholders + ');', params: ids });
    await sqliteTransaction(deleteStatements);
    recordSessionDeletion(DATA_DIR, list);
    ids.forEach((id) => {
      invalidateSessionSize(id);
      try { SESSION_SEARCH.removeSession(id); } catch (_) {}
    });
    const committed = op.commit();
    if (committed && committed.journalPending) {
      log('[sessions-delete] 提交日志写入未完成 操作=' + String(committed.id || '')
        + ' 警告=' + String((Array.isArray(committed.warnings) ? committed.warnings : []).join(' | ') || 'none'));
    }
    return { deleted: ids.length, filesRemoved, rulesRemoved };
  } catch (error) {
    // 一旦提交成功，op 已经关闭：此时再回滚只会抛「操作已结束」，把真正失败的
    // 那一步顶掉，日志与面板都只剩这句无关的报错。提交后失败只记录，不再回滚。
    // 抛出来的不一定是 Error（字符串、undefined 都可能），赋值前先确认类型，
    // 否则这里会再抛一次 TypeError 把原始原因彻底盖掉。
    if (typeof op.isCommitted === 'function' && op.isCommitted()) {
      log('[sessions-delete] 提交后收尾失败 操作=' + String(op.id || '') + ' 原因=' + String(error && error.message || error));
      if (error && typeof error === 'object') error.committed = true;
      throw error;
    }
    try {
      const result = await op.rollback(handlers);
      if (!result.ok) {
        if (error && typeof error === 'object') error.message = String(error.message || error) + ' 回滚未完成 已锁定写入 请恢复备份或重试补偿';
      }
    } catch (rollbackError) {
      // 回滚自身失败不能静默吞掉：路由日志只打 error.message，挂在属性上等于看不见。
      // 显式记一条日志，再把摘要追加到 message 末尾——原始错误保持在最前面。
      const rollbackReason = String(rollbackError && rollbackError.message || rollbackError);
      log('[sessions-delete] 回滚自身失败 操作=' + String(op.id || '') + ' 原因=' + rollbackReason);
      if (error && typeof error === 'object') {
        if (Object.isExtensible(error)) error.rollbackError = rollbackReason;
        // 追加而不是重写：原始错误必须留在 message 最前面。
        try {
          error.message = String(error.message || error) + ' 回滚自身失败 请恢复备份或重试补偿（' + rollbackReason + '）';
        } catch (_) {}
      }
    }
    throw error;
  }
}

async function deleteSessionCopies(memberIds, matchedRows, options = {}) {
  const ids = Array.from(new Set((Array.isArray(memberIds) ? memberIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => isValidSessionId(id))));
  if (!ids.length) return { deleted: 0, filesRemoved: 0, rulesRemoved: 0 };
  const rows = (Array.isArray(matchedRows) ? matchedRows : [])
    .filter((row) => row && ids.includes(String(row.id || '').trim()));
  const wbHome = PROFILE.dataRoot;
  // 面板删除先写排除再删行（行是重试锚点）；官方删除核对反过来，成功后由调用方
  // 统一登记，失败时不留半套排除记录，下一次计划会按同样状态再试一次。
  const record = options.recordDeletion !== false;
  const deletionOptions = options.excludeLineageMembers === true
    ? { preserveMembers: true, excludeLineageMembers: true }
    : { preserveMembers: true };
  let filesRemoved = 0;
  // CodeBuddy 的会话文件与官方存储绑定，删除期间必须确保没有复制/迁移在写。
  if (codeBuddyFiles) await assertSessionSyncIdle(ids, typeof options.isCancelled === 'function' ? { isCancelled: options.isCancelled } : {});
  if (codeBuddyFiles) {
    const rulesRemoved = record ? recordSessionDeletion(DATA_DIR, rows, deletionOptions) : 0;
    const removeRecords = () => sqliteRun(
      'DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(ids) + ');',
      ids
    );
    filesRemoved = await codeBuddyFiles.deleteSessions(ids, removeRecords);
    if (record) recordSessionDeletion(DATA_DIR, rows);
    ids.forEach((id) => invalidateSessionSize(id));
    return { deleted: ids.length, filesRemoved, rulesRemoved };
  }
  for (const id of ids) filesRemoved += deleteSessionFiles(wbHome, id);
  const rulesRemoved = record ? recordSessionDeletion(DATA_DIR, rows, deletionOptions) : 0;
  await sqliteRun('DELETE FROM sessions WHERE id IN (' + sqlPlaceholders(ids) + ');', ids);
  // 清理并记录家族关系后才能让后续同步看到完整的「已删除」语义。
  if (record) recordSessionDeletion(DATA_DIR, rows);
  ids.forEach((id) => invalidateSessionSize(id));
  return { deleted: ids.length, filesRemoved, rulesRemoved };
}

