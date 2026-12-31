'use strict';

// 独立应用页面：直接复用注入到宿主里的同一份面板脚本，锁定页面壳 安全转义 引导逻辑与守护进程接线。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderStandaloneApp, inlineScriptSafe } = require('../../standalone-app.js');

const ROOT = path.resolve(__dirname, '..', '..');

function render(overrides) {
  return renderStandaloneApp(Object.assign({
    script: 'window.__panelMarker = 1;',
    appName: 'WorkDaddy',
    version: '5.2.0.21',
    profileName: 'WorkBuddy',
  }, overrides || {}));
}

test('inlineScriptSafe 转义脚本闭合标签且不影响普通代码', () => {
  const out = inlineScriptSafe('var s = "</script><script>alert(1)</script>";');
  assert.ok(!/<\/script/i.test(out));
  assert.ok(out.includes('<\\/script>'));
  assert.equal(inlineScriptSafe('var a = 1 < 2;'), 'var a = 1 < 2;');
});

test('独立应用页面原样内嵌面板脚本并带标题与品牌', () => {
  const html = render({ script: 'window.__panelMarker = 42;' });
  assert.ok(html.startsWith('<!doctype html>'));
  // 原生标题栏显示应用名与版本号
  assert.ok(html.includes('<title>WorkDaddy v5.2.0.21</title>'));
  assert.ok(!html.includes('<title>WorkDaddy</title>'));
  // 页面带产品图标 favicon 标题栏与任务栏显示 WorkDaddy 图标而不是默认地球图标
  assert.ok(html.includes('<link rel="icon" type="image/x-icon" href="/panel/icon.ico">'));
  assert.ok(html.includes('window.__panelMarker = 42;'));
  assert.ok(html.includes('data-wdd-standalone="1"'));
  assert.ok(html.includes('data-wdd-profile="WorkBuddy"'));
});

test('面板脚本里的闭合标签不会破坏页面结构', () => {
  const html = render({ script: 'var a = "</script><script>window.__pwned = 1</script>";' });
  assert.ok(!html.includes('</script><script>window.__pwned'));
  assert.ok(html.includes('<\\/script>'));
  assert.equal((html.match(/<\/script>/g) || []).length, 5, '页面只保留自身五个脚本闭合标签');
});

test('独立应用把已保存主题应用到页面自身 支持深色与免调试端口切换', () => {
  const html = render({ theme: { id: 'dark', resolved: 'dark', dark: true, colors: {} } });
  // 初始主题内联在页面里 首帧即按深色渲染 不再白底
  assert.ok(html.includes('"id":"dark"'));
  // 深浅色沿用宿主官方配色：深色是深灰 #1f1f1f 而不是纯黑 浅色是宿主白底黑字
  assert.ok(html.includes('--wb-bg-primary:#1f1f1f'));
  assert.ok(html.includes('--wb-bg-secondary:#292929'));
  assert.ok(html.includes('--wb-color-text-primary:#ffffff'));
  assert.ok(html.includes('--wb-bg-primary:#ffffff'));
  assert.ok(html.includes('--wb-color-text-primary:#000000'));
  assert.ok(!html.includes('--wb-bg-primary:#0a0a0c'), '深色模式不再使用纯黑底色');
  assert.ok(html.includes('applyWddTheme'));
  assert.ok(html.includes("setAttribute('data-wbs-theme-id'"));
  assert.ok(html.includes("setAttribute('data-theme'"));
  // 轮询主题变化
  assert.ok(html.includes("'/panel/theme'"));
  // 自定义主题色板会合并进令牌
  const custom = render({ theme: { id: 'oled-dark', resolved: 'oled-dark', dark: true, colors: { '--wb-bg-primary': '#010101' } } });
  assert.ok(custom.includes('--wb-bg-primary":"#010101') || custom.includes('"--wb-bg-primary":"#010101"'));
  // 面板铺满整窗时使用主题底色
  assert.ok(html.includes('background:var(--wb-bg-primary,#ffffff) !important'));
  // 毛玻璃主题作用到独立窗口：背景层(图片) + 蒙版层 + 半透明模糊面板 + 低负载模式关闭毛玻璃
  assert.ok(html.includes('html[data-wbs-theme-id="nebula"]'));
  assert.ok(html.includes('id="wdd-bg-layer"'));
  assert.ok(html.includes('id="wdd-mask-layer"'));
  assert.ok(html.includes('--wdd-bg-blur'));
  assert.ok(html.includes('--wdd-panel-alpha') && html.includes('--wdd-panel-blur'));
  assert.ok(html.includes('background:rgba(10,10,12,var(--wdd-panel-alpha,.16)) !important'));
  assert.ok(html.includes('backdrop-filter:blur(var(--wdd-panel-blur,0px)) saturate(1.25) !important'));
  assert.ok(html.includes("setProperty('--wdd-panel-alpha'") && html.includes("setProperty('--wdd-panel-blur'"));
  assert.ok(html.includes('html[data-wbs-lite="1"] #wdd-bg-layer'));
});

test('属性值转义 防止品牌名破坏页面', () => {
  const html = render({ profileName: 'x" onload="alert(1)', appName: '<b>W</b>' });
  assert.ok(!html.includes('onload="alert(1)'));
  assert.ok(html.includes('&quot; onload=&quot;alert(1)'));
  assert.ok(html.includes('&lt;b&gt;W&lt;/b&gt;'));
});

test('页面壳复用同一套面板 只补基础样式与自动展开', () => {
  const html = render();
  // 不重写一套简化面板：页面里没有自建的页签 DOM，只有引导与错误采集
  assert.ok(!html.includes('data-tab="account"'));
  assert.ok(!html.includes('class="tabs"'));
  // 独立应用是整窗面板 不显示悬浮机器人图标 也不存在收起成机器人的状态
  assert.ok(html.includes('html body[data-wdd-standalone="1"] .wbs-root .wbs-fab{display:none !important}'));
  const injectSrc = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8');
  assert.ok(injectSrc.includes('if (!open && WDD_STANDALONE) return;'), '独立应用面板始终展开 不收起成悬浮机器人');
  assert.ok(!html.includes('data-wdd-dock-only'), '独立应用不再内置悬浮工具列');
  // 独立应用是整窗应用：面板铺满整个窗口 不再是右下角小面板
  assert.ok(html.includes('html body[data-wdd-standalone="1"] .wbs-root{'));
  assert.ok(html.includes('html body[data-wdd-standalone="1"] .wbs-root .wbs-panel{'));
  assert.ok(html.includes('width:100% !important;height:100% !important'));
  assert.ok(html.includes('border-radius:0 !important'));
  assert.ok(html.includes('workdaddy:panel-open'));
  assert.ok(html.includes('wbs-panel'));
  assert.ok(html.includes('wdd-boot-log'));
  assert.ok(html.includes('__wddStandaloneErrors'));
  // 引导脚本只负责打开面板与展示脚本错误，不调用原生弹窗
  assert.ok(!/\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(/.test(html));
});

test('守护进程用独立模式构建同一份注入脚本并提供 /panel', () => {
  const src = fs.readFileSync(path.join(ROOT, 'daemon.js'), 'utf8');
  assert.ok(src.includes("require('./standalone-app.js')"));
  const hostGuard = src.indexOf('isAllowedApiHost(req.headers.host)');
  const route = src.indexOf("req.url === '/panel'");
  assert.ok(hostGuard > 0, '缺少入口 Host 校验');
  assert.ok(route > hostGuard, '独立应用路由必须放在 Host 校验之后');
  assert.ok(src.includes('script: buildInjectScript(),'));
  assert.ok(src.includes('renderStandaloneApp({'));
  // 独立应用模式固定为整窗窗口 不再区分宿主注入与 API 传输分支
  assert.ok(src.includes('const STANDALONE_WINDOW = true;'));
  assert.ok(!src.includes("apiTransport: 'fetch'"));
  assert.ok(src.includes('injectScriptCaches'));
  // 面板内嵌 API token：/panel 只接受启动器带来的票据，状态页不再直接链接面板
  assert.ok(src.includes("const PANEL_TICKET_FILE = path.join(DATA_DIR, '.panel-ticket');"));
  assert.ok(src.includes('const PANEL_TICKET = loadPanelTicket();'));
  assert.ok(src.includes('if (!panelTicketMatches(supplied))'));
  assert.ok(!src.includes("req.url === '/panel/window'"), '未鉴权的悬浮窗入口必须删除');
  assert.ok(!src.includes("req.url === '/panel/usage'"), '未鉴权的会话指标入口必须删除');
  assert.ok(!src.includes("req.url === '/panel/messages'"), '未鉴权的消息索引入口必须删除');
  assert.ok(!src.includes("req.url === '/panel/daddy'"), '未鉴权的小窗入口必须删除');
  assert.ok(!src.includes('href="/panel"'), '状态页不能再直接暴露面板入口');
  // 图标路由：标题栏与任务栏图标使用产品 ico
  assert.ok(src.includes("req.url === '/panel/icon.ico'"));
  assert.ok(src.includes("path.join(__dirname, PROFILE.fileBase + '.ico')"));
  assert.ok(src.includes("'Content-Type': 'image/x-icon'"));
  // 独立应用主题：服务端给出保存主题 独立页面免调试端口直接应用
  assert.ok(src.includes('function standaloneThemePayload()'));
  // 内置深色 浅色主题在独立模式下返回宿主官方色板 页面与原生标题栏取同一套颜色
  assert.ok(src.includes('HOST_DARK_COLORS, HOST_LIGHT_COLORS'));
  assert.ok(src.includes("if (id === 'dark') return { id, resolved: 'dark', dark: true, colors: HOST_DARK_COLORS, background: '', mask, blur }"));
  assert.ok(src.includes("if (id === 'default') return { id, resolved: 'default', dark: false, colors: HOST_LIGHT_COLORS, background: '', mask, blur }"));
  assert.ok(src.includes("req.url === '/panel/theme'"));
  // 独立应用毛玻璃：主题接口返回背景图/蒙版/模糊设置 并由面板路由提供背景资源
  assert.ok(src.includes('function standaloneThemeBackground('));
  assert.ok(src.includes("'/panel/theme-background?v='"));
  assert.ok(src.includes('/^\\/panel\\/theme-background(\\?|$)/.test(req.url)'));
  assert.ok(src.includes('function standaloneMaskOpacity('));
  // 独立应用主题设置接口不依赖 CDP：蒙版 模糊 壁纸直接保存并返回已生效
  assert.ok(src.includes('// 独立应用直接由页面轮询 /panel/theme 应用蒙版 不需要 CDP'));
  assert.ok(src.includes('// 独立应用直接由页面轮询 /panel/theme 应用模糊强度 不需要 CDP'));
  assert.ok(src.includes('// 独立应用由页面轮询 /panel/theme 自动换成新背景图 不需要 CDP'));
  // 独立应用文件夹随机壁纸直接把轮换结果写入主题背景文件
  assert.ok(src.includes('// 独立应用没有渲染进程可注入：把轮换到的壁纸直接写进主题背景文件'));
  assert.ok(src.includes('isActive: () => !!(PROFILE.capabilities.theme && STANDALONE_WINDOW && readSavedThemeId() === \'nebula\')'));
  // 独立应用没有调试端口 休眠/切号判断走本机会话文件 并在切号后重启宿主
  assert.ok(src.includes('function workBuddyStandaloneSessionBusy('));
  assert.ok(src.includes('await quitWorkBuddy();') && src.includes('await relaunchWorkBuddy();'));
  // 依赖 DOM 注入的内置弹窗任务已下架，不再出现在内置模板文件中
  assert.equal(fs.existsSync(path.join(ROOT, 'builtin', 'automations', 'close-buddy-popups.json')), false);
  assert.ok(src.includes('theme: standaloneThemePayload()'));
  assert.ok(src.includes('function themeStatusSnapshot()'));
  assert.ok(src.includes("return json(res, 200, { ok: true, applied: true, standalone: true, id });"));
});

test('桌面悬浮窗模块 用应用窗口模式打开同一份面板并置顶', () => {
  const win = require('../../standalone-window.js');
  assert.equal(win.standaloneWindowUrl(47832), 'http://127.0.0.1:47832/panel?window=1');
  assert.equal(win.standaloneWindowUrl(47832, 'a1b2'), 'http://127.0.0.1:47832/panel?window=1&ticket=a1b2');
  const args = win.buildBrowserArgs({ port: 47832, profileDir: 'C:\\tmp\\wdd-panel-window' });
  assert.ok(args.includes('--app=http://127.0.0.1:47832/panel?window=1'));
  const ticketArgs = win.buildBrowserArgs({ port: 47832, profileDir: 'C:\\tmp\\wdd-panel-window', ticket: 'a1b2' });
  assert.ok(ticketArgs.includes('--app=http://127.0.0.1:47832/panel?window=1&ticket=a1b2'), '启动器必须带上面板票据');
  const ticketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-panel-ticket-'));
  fs.writeFileSync(path.join(ticketDir, '.panel-ticket'), 'c0ffee\n');
  assert.equal(win.readPanelTicket(ticketDir), 'c0ffee', '票据从数据目录读取');
  fs.rmSync(ticketDir, { recursive: true, force: true });
  assert.ok(args.includes('--user-data-dir=C:\\tmp\\wdd-panel-window'));
  assert.ok(args.includes('--window-size=760,700'), '独立应用窗口沿用原来的默认大小 760x700');
  assert.ok(!args.includes('--start-maximized'), '独立应用窗口不再强制最大化铺满整屏');
  // 浏览器查找只返回真实存在的候选
  const found = win.findBrowserExecutable([path.join(ROOT, 'not-exists.exe'), path.join(ROOT, 'profiles.js')]);
  assert.equal(found, path.join(ROOT, 'profiles.js'));
  assert.equal(win.findBrowserExecutable([path.join(ROOT, 'not-exists.exe')]), '');
  // 图标查找只返回真实存在的文件；干净 clone 没有内置图标时返回空串
  const iconDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-icon-')); const iconFile = path.join(iconDir, 'WorkDaddy.ico'); fs.writeFileSync(iconFile, 'ico');
  assert.equal(win.resolveIconPath({ iconPath: iconFile }), iconFile);
  fs.rmSync(iconDir, { recursive: true, force: true });
  assert.equal(win.resolveIconPath({ iconPath: path.join(ROOT, 'not-exists.ico') }), win.resolveIconPath({}));
  const script = win.topmostScriptSource("C:\\tmp\\O'Brien\\WorkDaddy.ico", 47832);
  assert.ok(script.includes('SetWindowPos') && (script.includes('HWND_TOPMOST') || script.includes('[IntPtr](-1)')));
  // 按本次启动的应用地址匹配窗口 不会误改其它产品或测试实例的窗口
  assert.ok(script.includes('--app=http://127.0.0.1:47832/panel?window=1'));
  assert.ok(!script.includes(win.WINDOW_PROFILE_DIR_NAME));
  // 任务栏窗口图标替换为 WorkDaddy 自己的图标（WM_SETICON=0x0080 大小图标各一次）
  assert.ok(script.includes('SendMessage') && script.includes('0x0080') && script.includes("C:\\tmp\\O''Brien\\WorkDaddy.ico") && script.includes('IsWindow'));
  // 置顶脚本只恢复被最小化的窗口 不能把用户最大化的窗口还原成默认大小
  assert.ok(script.includes('IsIconic($win)') && script.includes('ShowWindow($win, 9)'));
  assert.ok(!script.includes('ShowWindow($win, 1)'));
  const encoded = win.encodePowerShellCommand(script);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), script);
  // 缺少端口或数据目录时明确报错 不启动任何进程
  assert.equal(win.openStandaloneWindow({}).ok, false);
  assert.equal(win.openStandaloneWindow({ port: 47832 }).ok, false);
});

test('启动器在 WorkBuddy 产品走整窗独立应用 不再依赖调试端口注入', () => {
  const src = fs.readFileSync(path.join(ROOT, 'win-launcher.js'), 'utf8');
  assert.ok(src.includes("require('./standalone-window.js')"));
  assert.ok(!src.includes('STANDALONE_APP_MODE'), '四产品统一走独立应用 不再按产品判断');
  const calls = src.split('openStandaloneWindow({ port: UI_PORT, dataDir: DATA_DIR, iconPath:').length - 1;
  assert.ok(calls >= 2, '原生入口与脚本入口都应打开独立应用窗口');
  // 启动器先拉起后台宿主 再打开独立应用窗口 不再等待调试端口或注入
  const nativeBlock = src.slice(src.indexOf('async function nativeStartupMain'), src.indexOf('// ---------- legacy script entry ----------'));
  const openAt = nativeBlock.indexOf('openStandaloneWindow(');
  const hostAt = nativeBlock.indexOf('spawnHostClientInBackground()');
  assert.ok(openAt > 0 && hostAt > 0 && hostAt < openAt, '原生入口应先后台启动宿主再打开独立应用');
  assert.ok(!src.includes('waitForWorkBuddyCdpNative('), '启动器不再等待调试端口');
  assert.ok(!src.includes('injectNowOrPending()'), '启动器不再触发注入');
  const legacyBlock = src.slice(src.indexOf('} else if (require.main === module) (async () => {'));
  const legacyOpenAt = legacyBlock.indexOf('openStandaloneWindow(');
  const legacyHostAt = legacyBlock.indexOf('spawnHostClientInBackground()');
  assert.ok(legacyOpenAt > 0 && legacyHostAt > 0 && legacyHostAt < legacyOpenAt, '脚本入口应先后台启动宿主再打开独立应用');
});

test('原生启动器自己弹出独立应用窗口 不再是额外浏览器窗口', () => {
  const winLauncher = fs.readFileSync(path.join(ROOT, 'win-launcher.js'), 'utf8');
  const skips = winLauncher.split("process.env.WBSWITCH_NATIVE_WINDOW === '1'").length - 1;
  assert.ok(skips >= 2, '原生入口与脚本入口都应识别原生窗口标记并跳过浏览器窗口');
  const goMain = fs.readFileSync(path.join(ROOT, 'windows-native', 'main.go'), 'utf8');
  assert.ok(goMain.includes('"WBSWITCH_NATIVE_WINDOW=1"'), '原生启动器拉起守护进程时应告知跳过浏览器窗口');
  assert.ok(goMain.includes('runStandaloneAppWindow(appDir, profile)'), 'WorkDaddy 系产品由启动器自己弹出原生窗口');
  assert.ok(goMain.includes('activateExistingStandaloneWindow(profile)'), '重复点击启动器应把已有窗口拉到前台');
  const goWindow = fs.readFileSync(path.join(ROOT, 'windows-native', 'window.go'), 'utf8');
  assert.ok(goWindow.includes('webview2.NewWithOptions'), '窗口应由启动器内嵌 WebView2 创建');
  assert.ok(goWindow.includes('SetCurrentProcessExplicitAppUserModelID'), '任务栏按启动器自身身份显示');
  assert.ok(goWindow.includes('standaloneAppUserModelID'), '任务栏身份按产品区分');
  assert.ok(goWindow.includes('profileFromLauncherBaseName(filepath.Base(exe)) == profile'), '启动器文件名与产品一致时对齐固定快捷方式的路径身份');
  assert.ok(goWindow.includes('"WorkDaddy.Launcher." + profile'), '同一 exe 切换产品时按 profile 独立分组');
  assert.ok(goWindow.includes('ExtractIconExW') && goWindow.includes('wmSetIcon'), '窗口图标取启动器自身图标');
  assert.ok(goWindow.includes('isStandaloneAppProfile'));
  // 默认窗口大小对齐 WorkBuddy 宿主窗口（逻辑 862x600，150% 下 1293x900 物理像素） 超出工作区时收窄
  assert.ok(goWindow.includes('standaloneWindowWidth  = 862') && goWindow.includes('standaloneWindowHeight = 600') && goWindow.includes('workW > 0 && width > workW') && goWindow.includes('workH > 0 && height > workH'), '默认尺寸超出工作区时收窄到工作区');
  // 记住用户上次使用的窗口大小与最大化状态 下次打开沿用
  assert.ok(goWindow.includes('window-size.json') && goWindow.includes('loadStandaloneWindowSize') && goWindow.includes('saveStandaloneWindowSize') && goWindow.includes('standaloneWindowBounds(profile)') && goWindow.includes('scheduleStandaloneWindowSizeSave'), '窗口尺寸按产品保存与读取 启动时优先用上次尺寸');
  assert.ok(goWindow.includes('Maximized bool `json:"maximized"`') && goWindow.includes('loadStandaloneWindowPrefs') && goWindow.includes('saveStandaloneWindowMaximized'), '最大化状态与窗口尺寸一起按产品保存与读取');
  assert.ok(goWindow.includes('wmExitSizeMove') && goWindow.includes('case wmClose:') && goWindow.includes('wmSizeRestored'), '缩放结束 关闭 尺寸变化时保存普通窗口尺寸');
  const closeBlock = goWindow.slice(goWindow.indexOf('case wmClose:'), goWindow.indexOf('var result uintptr'));
  const startupBlock = goWindow.slice(goWindow.indexOf('func runStandaloneAppWindow('));
  const chromeBlock = goWindow.slice(goWindow.indexOf('func applyOwnWindowChrome('), goWindow.indexOf('func findStandaloneWindow('));
  const sizeBlock = goWindow.slice(goWindow.indexOf('case wmSize:'), goWindow.indexOf('case wmExitSizeMove:'));
  const toggleBlock = goWindow.slice(goWindow.indexOf('case "maximize-toggle":'), goWindow.indexOf('case "close":'));
  assert.ok(closeBlock.includes('procIsZoomed') && closeBlock.includes('saveStandaloneWindowMaximized') && closeBlock.includes('saveStandaloneWindowSize'), '关闭时按最大化与否落盘状态并保留上次普通尺寸');
  assert.ok(startupBlock.includes('initialPrefs, _ := loadStandaloneWindowPrefs(profile)') && startupBlock.includes('applyOwnWindowChrome(hwnd, profile, initialWidth, initialHeight, workArea, initialPrefs.Maximized)'), '上次最大化时下次打开仍按最大化恢复');
  assert.ok(chromeBlock.includes('swShowNormal') && chromeBlock.includes('procShowWindow.Call(hwnd, swMaximize)'), '普通窗口按普通尺寸显示 最大化窗口按工作区最大化');
  assert.ok(sizeBlock.includes('saveStandaloneWindowMaximized(standaloneWindowProfile, maximized)'), '最大化与还原状态变化时即时落盘');
  assert.ok(toggleBlock.indexOf('saveStandaloneWindowSize(standaloneWindowProfile)') < toggleBlock.indexOf('procShowWindow.Call(hwnd, swMaximize)'), '最大化前先落盘普通尺寸');
  // 最小尺寸允许缩到紧凑窗口
  assert.ok(goWindow.includes('standaloneMinWidth  = 520') && goWindow.includes('standaloneMinHeight = 460') && goWindow.includes('Width:  uint(initialWidth)') && goWindow.includes('Height: uint(initialHeight)'));
  assert.ok(goWindow.includes('installStandaloneWindowHook'), '需要接管窗口过程设置最小尺寸与自绘标题栏命中');
  assert.ok(goWindow.includes('wmGetMinMaxInfo') && goWindow.includes('info.MinTrackSize.X = minW'), '设置最小拖拽尺寸');
  // 自绘标题栏：去掉系统标题栏 页面标题栏左侧图钉置顶按钮位于最小化左边 保留边缘缩放与标题栏拖动
  assert.ok(goWindow.includes('wmNcCalcSize') && goWindow.includes('wmNcHitTest'), '接管非客户区实现自绘标题栏');
  assert.ok(goWindow.includes('standaloneTitlebarHeight') && goWindow.includes('standaloneTitlebarButtonWidth'));
  assert.ok(goWindow.includes('standaloneHitTest') && goWindow.includes('htCaption') && goWindow.includes('htTopLeft'), '标题栏拖动与边缘缩放交给系统');
  assert.ok(goWindow.includes('standaloneWindowAction') && goWindow.includes('wddWindowAction'), '页面标题栏按钮调用窗口操作');
  assert.ok(goWindow.includes('pin-toggle') && goWindow.includes('hwndTopmost') && goWindow.includes('hwndNoTopmost'), '图钉按钮切换窗口置顶');
  assert.ok(goWindow.includes('swMinimize') && goWindow.includes('swMaximize') && goWindow.includes('wmClose'), '最小化 最大化 关闭按钮可用');
  // WebView 覆盖客户区时由页面拖动标题栏/边缘热区调用系统原生移动与缩放循环
  assert.ok(goWindow.includes('startNativeWindowLoop') && goWindow.includes('procReleaseCapture') && goWindow.includes('wmNclButtonDown'), '通过 WM_NCLBUTTONDOWN 启动系统拖动与缩放');
  assert.ok(goWindow.includes('case "drag":') && goWindow.includes('startNativeWindowLoop(hwnd, htCaption)'), '标题栏拖动走系统原生移动循环');
  assert.ok(goWindow.includes('standaloneResizeHitCode') && goWindow.includes('resize-top-left') && goWindow.includes('htBottomRight'), '窗口边缘缩放走系统原生缩放循环');
  assert.ok(goWindow.includes('standaloneWindowDispatch = w.Dispatch'), '窗口移动缩放循环派发回 UI 线程');
  assert.ok(goWindow.includes('enablePerMonitorDPI') && goWindow.includes('SetProcessDpiAwarenessContext'), '进程需按显示器 DPI 感知 自适应缩放');
  assert.ok(goWindow.includes('standaloneWindowBounds') && goWindow.includes('scaledStandaloneDimension') && goWindow.includes('primaryWorkArea'), '默认尺寸按系统缩放换算并按工作区收窄居中');
  assert.ok(goWindow.includes('wmDpiChanged'), '跨屏 DPI 变化时按系统建议矩形重排');
  // 窗口顶部标题栏跟随面板主题：深色主题不再保留浅色标题栏
  assert.ok(goWindow.includes('DwmSetWindowAttribute') && goWindow.includes('applyTitleBarTheme'), '原生窗口需按主题设置标题栏深浅色');
  assert.ok(goWindow.includes('dwmwaUseImmersiveDarkMode') && goWindow.includes('dwmwaCaptionColor'), '深色主题设置深色标题栏并染成主题色');
  assert.ok(goWindow.includes('hostDarkCaptionColor') && goWindow.includes('#1f1f1f'), '标题栏兜底颜色与宿主深色一致 不用纯黑');
  assert.ok(goWindow.includes('systemUsesDarkApps'), '跟随系统主题时按系统深浅色设置标题栏');
  assert.ok(goWindow.includes('/panel/theme') && goWindow.includes('watchWindowTheme'), '轮询主题接口 面板切换主题后标题栏同步变化');
  assert.ok(goWindow.includes('applyTitleBarTheme(hwnd, initialTheme)'), '创建窗口时先应用当前主题再显示');
  assert.ok(goWindow.includes('procIsIconic') && goWindow.includes('procShowWindow.Call(hwnd, swRestore)'), '重复点击启动器只在窗口最小化时恢复 不改变最大化或调整过的窗口');
  assert.ok(!goWindow.includes('--start-maximized'), '回退浏览器窗口不应强制最大化');
  assert.ok(goWindow.includes('standaloneWindowWidth)+","+strconv.Itoa(standaloneWindowHeight)'), '回退浏览器窗口沿用同一默认尺寸');
  // 依赖已 vendor 离线可构建 构建脚本使用模块模式与 vendor
  assert.ok(fs.existsSync(path.join(ROOT, 'windows-native', 'go.mod')) && fs.existsSync(path.join(ROOT, 'windows-native', 'vendor')));
  const psBuild = fs.readFileSync(path.join(ROOT, '..', 'tools', 'build', 'build-windows-native.ps1'), 'utf8');
  assert.ok(psBuild.includes('-mod=vendor'));
  const shBuild = fs.readFileSync(path.join(ROOT, '..', 'tools', 'build', 'build-win-zip.sh'), 'utf8');
  assert.ok(shBuild.includes('-mod=vendor'));
});

test('启动器带动宿主客户端启动 且不阻塞独立应用窗口', () => {
  const src = fs.readFileSync(path.join(ROOT, 'win-launcher.js'), 'utf8');
  // 独立应用分支会派发后台宿主启动任务 原生入口与脚本入口都要调用
  assert.ok(src.includes('function spawnHostClientInBackground()'));
  const dispatches = src.split('spawnHostClientInBackground();').length - 1;
  assert.ok(dispatches >= 2, '原生入口与脚本入口都应派发后台宿主启动任务');
  assert.ok(src.includes("'--standalone-host-only'"), '后台宿主启动入口');
  assert.ok(src.includes('function ensureHostClientForStandalone()'));
  assert.ok(src.includes('function launchWorkBuddyHost('));
  // 独立应用模式正常启动宿主 不带调试端口参数
  const hostBlock = src.slice(src.indexOf('function launchWorkBuddyHost('), src.indexOf('async function ensureHostClientForStandalone()'));
  assert.ok(hostBlock.includes('getClientLaunchArgs'));
  assert.ok(hostBlock.includes('getWorkBuddyLaunchEnv'));
  assert.ok(!hostBlock.includes('remote-debugging-port'), '独立应用模式不需要给宿主加远程调试端口');
  assert.ok(hostBlock.includes("args.push('--inspect=127.0.0.1:' + PROFILE.nativeDebugPort)"), 'CodeDaddy 主进程需带原生认证端口 WorkBuddy 不带');
  assert.ok(src.includes('nativeWorkBuddyRunning()'), '宿主已在运行时不重复启动');
});

test('构建清单登记独立应用与悬浮窗模块', () => {
  const profiles = fs.readFileSync(path.join(ROOT, 'profiles.js'), 'utf8');
  const block = /const BUILD_RUNTIME_FILES = \[([\s\S]*?)\];/.exec(profiles);
  assert.ok(block, '未找到 BUILD_RUNTIME_FILES');
  assert.ok(["'standalone-app.js'", "'standalone-window.js'"].every((name) => block[1].includes(name)), 'BUILD_RUNTIME_FILES 缺少独立应用模块');
  assert.ok(!["'usage-analytics.js'", "'usage-report.js'", "'usage-collector-ca.pem'"].some((name) => block[1].includes(name)), '已删除的匿名统计模块不应再进入构建清单');
  assert.ok(!block[1].includes("'standalone-usage.js'"), '已删除的用量模块不应再进入构建清单');
  assert.ok(!block[1].includes("'standalone-panel.js'"), '不应残留旧独立面板模块');
  // 分发打包校验覆盖独立应用且不再携带统计固定 CA
  const winZip = fs.readFileSync(path.join(ROOT, '..', 'tools', 'build', 'build-win-zip.sh'), 'utf8');
  assert.ok(winZip.includes('standalone-app.js standalone-window.js') && !winZip.includes('usage-collector-ca.pem'), 'Windows 便携包校验缺少独立应用或仍包含统计固定 CA');
  const linuxDeb = fs.readFileSync(path.join(ROOT, '..', 'tools', 'build', 'build-linux-deb.sh'), 'utf8');
  assert.ok(linuxDeb.includes('cp scripts/*.js "$COMMON_SCRIPTS/"') && !linuxDeb.includes('usage-collector-ca.pem'), 'Linux deb 不应再收集或校验统计固定 CA');
  const workflow = fs.readFileSync(path.join(ROOT, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(workflow.includes("'scripts/standalone-app.js'") && !workflow.includes("'scripts/usage-collector-ca.pem'"), '发布工作流应校验独立应用且不再包含统计固定 CA');
});

test('独立应用已删除悬浮工具列 版本号显示在原生标题栏', () => {
  const html = render();
  // 独立应用不再内置悬浮工作列与 daddy/指标浮层
  assert.ok(!html.includes('id="wdd-dock"') && !html.includes('id="wdd-usage-pop"') && !html.includes('id="wdd-messages-pop"') && !html.includes('wddDockResize'));
  assert.ok(!html.includes("fetch('/panel/usage'") && !html.includes("fetch('/panel/messages'"));
  // 顶部双栏合并：原生标题栏已显示应用名 独立面板去掉重复的品牌头
  assert.ok(html.includes('html body[data-wdd-standalone="1"] .wbs-root .wbs-panel .wbs-head{display:none !important}'));
  // 版本号放在原生标题栏 不在页签栏额外绘制
  assert.ok(!html.includes('.wbs-tabs::after'));
  const inject = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8');
  // 独立应用无法注入宿主：移除增强页签与依赖宿主页面的主题设置卡 灵感/快捷短语按钮
  assert.ok(!inject.includes('data-tab="enhance"') && !inject.includes('data-pane="enhance"'));
  assert.ok(inject.includes("'.wbs-fab-settings, #wbs-text-shadow-card, .wbs-usage-card, .wbs-message-usage-card'"));
  assert.ok(!inject.includes("'.wbs-fab-settings, .wbs-wallpaper-card,"), '独立应用毛玻璃需要恢复壁纸与设置卡');
  assert.ok(inject.includes('var wallpaperCard ='));
  // 独立应用登录统一走宿主登录页：单按钮 + 二次确认说明登录流程与效果
  assert.ok(inject.includes('// 独立应用无法注入宿主 登录统一走宿主登录页 只保留一个登录方式 用二次确认说明流程与效果'));
  assert.ok(inject.includes('wbs-login-standalone-desc'));
  assert.ok(inject.includes('新账号会自动加入账号列表并成为当前账号') && inject.includes('原账号仍保留在列表中 可随时在账号卡片上点切换切回'));
  assert.ok(!inject.includes('var stashBtn = document.createElement'));
  // 独立应用没有宿主输入框 不再保留旧暂存提示词客户端逻辑
  assert.ok(!inject.includes('loadStashRecords'));
  // 独立应用主题页签不再提供接管主题与跟随系统 主题始终由独立窗口自己接管
  assert.ok(inject.includes('var ALLOWED_THEMES = (function () {') && inject.includes("if (WDD_STANDALONE) return ['default', 'dark', 'nebula'].concat(lightDark);"));
  assert.ok(inject.includes('themeTakeover: true,'));
  assert.ok(!inject.includes('CAPS.panelAppearance'));
  // 依赖注入的拾取元素 元素检查 让宿主创建任务与安全评估入口在独立应用移除
  assert.ok(inject.includes("automationPane.querySelectorAll('#wbs-auto-pick, #wbs-auto-create')"));
  assert.ok(inject.includes('var autoPickBtn = automationPane.querySelector'));
  assert.ok(inject.includes("WDD_STANDALONE ? '' : '<button type=\"button\" class=\"wbs-auto-review\""));
  assert.ok(inject.includes('if (WDD_STANDALONE && piPickBtn) { piPickBtn.remove(); piPickBtn = null; }'));
  assert.ok(inject.includes('if (!WDD_STANDALONE && piPickBtn) {'));
  // 关于页说明改为统一功能清单并移除加粗徽标 依赖宿主监听的日志卡保持移除
  assert.ok(inject.includes('多账号备份 自动化任务 会话同步 存储占用 资源分配同步 账号与配置存储本机 不上传任何账号数据'));
  assert.ok(!inject.includes('wbs-about-badge'));
  const daemon = fs.readFileSync(path.join(ROOT, 'daemon.js'), 'utf8');
  assert.ok(daemon.includes("req.url === '/panel/version'"), '独立应用原生标题栏读取版本号');
  assert.ok(!daemon.includes("req.url === '/dock'"));
  assert.ok(!daemon.includes('dockOnly: true'));
  // 启动器不再创建独立悬浮工作列窗口
  const goWindow = fs.readFileSync(path.join(ROOT, 'windows-native', 'window.go'), 'utf8');
  assert.ok(!goWindow.includes('runFloatingDockWindow') && !goWindow.includes('spawnFloatingDock'));
  assert.ok(!goWindow.includes('wddDockResize') && !goWindow.includes('dockCmd'));
  assert.ok(goWindow.includes('func fetchWindowVersion(') && goWindow.includes('/panel/version'), '原生标题栏显示版本号');
  assert.ok(goWindow.includes('windowTitle += " v" + version'));
  // 独立窗口默认不置顶 由标题栏图钉按钮切换置顶 重复点击启动器按标题前缀找回已有窗口
  assert.ok(goWindow.includes('hwndNoTopmost') && goWindow.includes('hwndTopmost'), '默认不置顶 图钉按钮切换置顶');
  assert.ok(goWindow.includes('func findStandaloneWindow(') && goWindow.includes('strings.HasPrefix(title, prefix+" v")'));
  // 页面自绘标题栏：图钉在最小化左边 还有最大化与关闭 只在启动器内嵌窗口显示
  const titleHtml = render();
  assert.ok(titleHtml.includes('id="wdd-titlebar"'));
  assert.ok(titleHtml.includes('id="wdd-tb-pin"') && titleHtml.includes('id="wdd-tb-min"') && titleHtml.includes('id="wdd-tb-max"') && titleHtml.includes('id="wdd-tb-close"'));
  assert.ok(titleHtml.indexOf('id="wdd-tb-pin"') < titleHtml.indexOf('id="wdd-tb-min"'), '图钉按钮位于最小化左边');
  assert.ok(titleHtml.includes('#wdd-titlebar .wdd-tb-pin{color:var(--wb-color-text-tertiary') && titleHtml.includes('#wdd-titlebar .wdd-tb-pin:hover{color:var(--wb-color-text-primary'), '未置顶图钉用最弱文字色 悬停回到主文字色');
  assert.ok(titleHtml.includes('#wdd-titlebar .wdd-tb-pin[aria-pressed="true"]{color:var(--wb-color-text-brand-default') && titleHtml.includes('#wdd-titlebar .wdd-tb-pin[aria-pressed="true"] svg{fill:currentColor}'), '置顶图钉用品牌色令牌并填充实心');
  assert.ok(titleHtml.indexOf('.wdd-tb-pin:hover{color') < titleHtml.indexOf('.wdd-tb-pin[aria-pressed="true"]{color'), '置顶样式覆盖悬停样式');
  assert.ok(titleHtml.includes('--wb-color-text-brand-default:#e6e6eb') && titleHtml.includes('--wb-color-text-brand-default:#33333a') && !titleHtml.includes('--wb-color-text-brand-default:#ffffff') && !titleHtml.includes('--wb-color-text-brand-default:#000000'), '默认置顶图钉为柔和灰白与炭黑 不用刺眼纯黑白');
  assert.ok(titleHtml.includes('wddWindowAction') && titleHtml.includes('wdd-native-titlebar') && titleHtml.includes('top:36px !important;height:calc(100vh - 36px) !important'), '自绘标题栏占顶部 36px 面板内容随之下移');
  // 标题栏拖动 双击最大化与窗口边缘缩放热区
  assert.ok(titleHtml.includes("call('drag')") && titleHtml.includes("addEventListener('dblclick'") && titleHtml.includes('setPointerCapture') && titleHtml.includes('id="wdd-resize-handles"') && titleHtml.includes('data-resize="top-left"') && titleHtml.includes('data-resize="bottom-right"'));
  assert.ok(titleHtml.includes("call('resize-' + dir)") && titleHtml.includes('wdd-window-maximized'));
  // 背景蒙版 / 背景毛玻璃设置行样式：标题说明与百分比一行 滑杆独占下一行 带填充进度
  const injectSrcForSlider = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8');
  assert.ok(injectSrcForSlider.includes('wbs-mask-head') && injectSrcForSlider.includes('--wbs-slider-pct') && injectSrcForSlider.includes('::-webkit-slider-thumb') && injectSrcForSlider.includes('-webkit-appearance:none'));
  assert.ok(titleHtml.includes('<title>WorkDaddy v5.2.0.21</title>'));
  const goMain = fs.readFileSync(path.join(ROOT, 'windows-native', 'main.go'), 'utf8');
  assert.ok(!goMain.includes('--wdd-dock') && !goMain.includes('runFloatingDockWindow'));
});
