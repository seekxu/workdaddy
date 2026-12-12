'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readWorkBuddyTarget } = require('./workbuddy-target.js');

// 注意：此处用 plat 而非 platform，避免与 getProfile 内部的 platform 字符串参数混淆
const plat = require('./platform.js');

const home = plat.home;
const IS_WIN = plat.IS_WIN;
const IS_LINUX = plat.IS_LINUX;
// 应用支持根：macOS ~/Library/Application Support / Windows %APPDATA% / Linux $XDG_CONFIG_HOME(~/.config)
const appSupport = plat.appSupport;
// 扩展数据根：登录凭据就落在 <localSupport>/CodeBuddyExtension/Data/Public/auth 下，
// 三平台同构，仅根不同（macOS 与 appSupport 相同；Windows 用 %LOCALAPPDATA%；Linux 用 $XDG_DATA_HOME）
const localSupport = plat.localSupport;
const extensionAuth = plat.extensionAuth;

// Linux 没有 .app 包，官方包把 Electron 主程序直接铺在安装目录（实测 5.5.4：
// /opt/WorkBuddy/workbuddy）。海外版常见做法是复制应用副本到 XDG 数据目录。
const LINUX_APP_KIND = {
  'WorkBuddy': 'workbuddy',
  'WorkBuddy AI': 'workbuddy-ai',
  'CodeBuddy CN': 'codebuddy-cn',
  'CodeBuddy': 'codebuddy',
};

// Windows 可执行名与安装目录名不完全一致（AI 国际版 exe 为 WorkBuddyAI.exe，无空格；
// win-launcher 进程枚举与 PR#8 实机已确认）。winExec 缺省时用安装目录同名 .exe，找不到时
// win-launcher 仍有进程/注册表兜底。
const appPath = (name, winExec, winDir) =>
  IS_WIN
    ? path.join(localSupport, 'Programs', winDir || name, winExec || `${winDir || name}.exe`)
    : IS_LINUX
      ? plat.linuxAppBinary(LINUX_APP_KIND[name] || 'workbuddy')
      : `/Applications/${name}.app`;

// Current CN builds use "CodeBuddy CN.exe" while international builds use
// "CodeBuddy.exe". Older CN builds used the international filename, so product
// metadata remains the final identity check before selecting or stopping one.
function isCodeBuddyBinary(binary, profileId) {
  if (!['codebuddy-cn','codebuddy-intl'].includes(profileId)) return false;
  try {
    const name = path.basename(binary).toLowerCase();
    const validName = profileId === 'codebuddy-cn'
      ? name === 'codebuddy cn.exe' || name === 'codebuddy.exe'
      : name === 'codebuddy.exe';
    if (!validName) return false;
    const product = JSON.parse(fs.readFileSync(path.join(path.dirname(binary),'resources','app','product.json'),'utf8'));
    return product.applicationName === (profileId === 'codebuddy-cn' ? 'buddycn' : 'buddy');
  } catch (_) { return false; }
}

function sharedDataDir() {
  return path.join(appSupport, 'WorkDaddy');
}

// WorkBuddy 5.13 起把登录凭据从 CodeBuddyExtension 目录迁移到数据根的 auth/ 下
// （迁移时留下 <文件名>.migrated 标记），之后官方只读写新位置。继续写旧文件会出现
// 「面板显示切换成功、客户端账号没变」，而会话归属已迁到目标账号，用户看到会话全部消失。
// 新位置有文件或迁移标记时优先新位置；未迁移的旧版客户端继续使用旧路径。
function resolveWorkBuddyAuthFile(dataRoot, legacyFile) {
  const candidate = path.join(dataRoot, 'auth', path.basename(legacyFile));
  try {
    if (fs.existsSync(candidate) || fs.existsSync(candidate + '.migrated')) return candidate;
  } catch (_) { /* 目录不可读时按旧路径处理 */ }
  return legacyFile;
}

const PROFILES = {
  'workbuddy-cn': {
    id: 'workbuddy-cn', name: 'WorkBuddy', appName: 'WorkDaddy', fileBase: 'WorkDaddy', packageName: 'workdaddy', macBundleId: 'com.workdaddy.launcher', region: 'cn', kind: 'workbuddy', mode: 'agents',
    appPath: appPath('WorkBuddy'),
    // Electron 真正的进程是可执行目录里的 WorkBuddy-app.exe（启动桩不响应 CDP）；
    // 只探测 workbuddy.exe 会把「客户端正在运行」误判成 false。
    binaryNames: ['WorkBuddy.exe', 'WorkBuddy-app.exe'],
    dataRoot: path.join(home, '.workbuddy'),
    authFile: resolveWorkBuddyAuthFile(path.join(home, '.workbuddy'), path.join(extensionAuth, 'workbuddy-desktop.info')),
    sessionDb: path.join(home, '.workbuddy', 'workbuddy.db'),
    modelsFile: path.join(home, '.workbuddy', 'models.json'),
    // billing/积分/签到/无感登录 API host（与 auth.domain 一致；国际版为 www.workbuddy.ai）
    apiHost: 'https://www.codebuddy.cn',
    targetHints: ['workbuddy'],
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai', name: 'WorkBuddy AI', appName: 'WorkDaddy AI', fileBase: 'WorkDaddyAI', packageName: 'workdaddyai', macBundleId: 'com.workdaddy.ai.launcher', region: 'intl', kind: 'workbuddy', mode: 'agents',
    // Windows 安装目录无空格：%LOCALAPPDATA%\Programs\WorkBuddyAI\WorkBuddyAI.exe（PR#8 实机确认）
    appPath: appPath('WorkBuddy AI', 'WorkBuddyAI.exe', 'WorkBuddyAI'),
    // 国际版安装器进程名可能是 WorkBuddyAI.exe，Electron 实体进程是 WorkBuddyAI-app.exe；
    // 部分预览版会复用 WorkBuddy-app.exe，一并探测，避免运行状态误判。
    binaryNames: ['WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe'],
    dataRoot: path.join(home, '.workbuddy-ai'),
    authFile: resolveWorkBuddyAuthFile(path.join(home, '.workbuddy-ai'), path.join(extensionAuth, 'workbuddy-desktop-ai.info')),
    sessionDb: path.join(home, '.workbuddy-ai', 'workbuddy.db'),
    // 模型配置文件：国际版用 ~/.workbuddy-ai/models.json，国内版用 ~/.workbuddy/models.json，
    // 两者独立（勿改共用）。“从 XX 导入”即把另一端文件中的模型合并进本端文件。
    modelsFile: path.join(home, '.workbuddy-ai', 'models.json'),
    apiHost: 'https://www.workbuddy.ai',
    targetHints: ['workbuddy ai', 'workbuddy'],
  },
  'codebuddy-cn': {
    id: 'codebuddy-cn', name: 'CodeBuddy CN', appName: 'CodeDaddy CN', fileBase: 'CodeDaddyCN', packageName: 'codedaddycn', macBundleId: 'com.codedaddy.cn.launcher', nativeDebugPort: 9244, oauthPlatform:'ide', authApiHost:'https://copilot.tencent.com', region: 'cn', kind: 'codebuddy', mode: 'auto',
    appPath: appPath('CodeBuddy CN', 'CodeBuddy CN.exe'),
    binaryNames: ['CodeBuddy CN.exe', 'CodeBuddy.exe'],
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'CodeBuddy CN'),
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-cn', 'native-current.info'),
    sessionDb: path.join(appSupport, 'CodeBuddy CN', 'codebuddy-sessions.vscdb'),
    // CodeBuddy 的自定义模型配置由 Electron 主进程写入用户目录；
    // User/globalStorage/state.vscdb 只保存 VS Code 状态，不是模型配置。
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.cn',
    targetHints: ['codebuddy cn'],
  },
  'codebuddy-intl': {
    id: 'codebuddy-intl', name: 'CodeBuddy', appName: 'CodeDaddy', fileBase: 'CodeDaddy', packageName: 'codedaddy', macBundleId: 'com.codedaddy.launcher', nativeDebugPort: 9245, oauthPlatform:'ide', authApiHost:'https://www.codebuddy.ai', region: 'intl', kind: 'codebuddy', mode: 'auto',
    appPath: appPath('CodeBuddy'),
    binaryNames: ['CodeBuddy.exe'],
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'CodeBuddy'),
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-intl', 'native-current.info'),
    sessionDb: path.join(appSupport, 'CodeBuddy', 'codebuddy-sessions.vscdb'),
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.ai',
    targetHints: ['codebuddy'],
  },
};

// 四种产品共用的能力与允许差异。未列入 differences 的能力必须完全一致；
// defaultValue 是 WorkDaddy 的缺省语义，overrides 只描述宿主或官方服务确实存在的差异。
const CAPABILITY_MATRIX = {
  shared: {
    accounts: true,
    sessions: true,
    models: true,
    stashPrompt: true,
    enhance: true,
    sharedPool: true,
    theme: true,
    // 悬浮机器人外观曾登记为差异项，但四个产品取值完全相同（黑色），
    // 差异表里放一个 overrides 为空、reason 却描述宿主差异的项只会误导读者。
    robotStyle: 'black',
  },
  differences: {
    apiTransport: {
      defaultValue: 'fetch',
      overrides: { 'codebuddy-cn': 'cdp', 'codebuddy-intl': 'cdp' },
      reason: 'WorkBuddy 使用面板同源请求；CodeBuddy IDE 必须经 CDP 桥接调用本地服务。',
    },
    sharedPoolStartupAlign: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkDaddy 会话归属存放在本地数据库，可在启动时无损对齐；CodeBuddy 需移动会话目录，只允许在账号切换的受控流程中执行。',
    },
    nativeComposer: {
      defaultValue: false,
      overrides: { 'codebuddy-cn': true, 'codebuddy-intl': true },
      reason: 'CodeBuddy 是 IDE，提示词必须进入原生输入框；WorkDaddy 使用面板草稿。',
    },
    themeTakeover: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkDaddy 可接管自身面板外观；CodeBuddy 必须跟随 IDE 宿主主题。',
    },
    videoWallpaper: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkDaddy 的主题接管自带壁纸与视频壁纸；CodeDaddy 跟随 IDE 宿主主题，没有壁纸层，壁纸设置项不能出现。低负载模式的行为与文案四产品一致，不随该能力分叉。',
    },
    panelAppearance: {
      defaultValue: 'theme',
      overrides: { 'codebuddy-cn': 'native', 'codebuddy-intl': 'native' },
      reason: 'CodeBuddy 面板颜色由原生宿主决定；WorkDaddy 面板跟随当前主题。',
    },
    hostScrollbar: {
      defaultValue: 'webkit',
      overrides: { 'codebuddy-cn': 'vscode', 'codebuddy-intl': 'vscode' },
      reason: 'WorkBuddy 用 6px 原生滚动条并在悬停时显色；CodeBuddy 是 VS Code 宿主，侧边栏与右侧面板走 .monaco-scrollable-element 自绘滚动条，必须单独收窄、圆角化并改为悬停显示，否则和 WorkDaddy 视觉不一致。',
    },
    checkin: {
      defaultValue: true,
      overrides: { 'workbuddy-ai': false, 'codebuddy-intl': false },
      reason: '两个国际版官方未提供签到活动，不能伪造签到入口或成功状态。',
    },
    modelRateLimitSource: {
      defaultValue: 'renderer',
      overrides: { 'codebuddy-cn': 'ide-log', 'codebuddy-intl': 'ide-log' },
      reason: 'WorkBuddy 的聊天在 renderer 内，限速可以直接从会话 controller 读取；CodeBuddy 的聊天是 IDE 的 vscode-webview，注入页（workbench）发现不到 controller，只能读宿主扩展写在 dataRoot/logs 里的 429 日志。两种来源都写同一张模型限流表，面板展示与刷新行为完全一致。',
    },
    growthDaily: {
      defaultValue: true,
      overrides: { 'workbuddy-ai': false, 'codebuddy-intl': false },
      reason: '两个国际版官方未提供每日成长任务，国内版保留该能力。',
    },
    officialWebsite: {
      defaultValue: 'https://www.workbuddy.cn',
      overrides: { 'workbuddy-ai': 'https://www.workbuddy.ai', 'codebuddy-intl': 'https://www.codebuddy.ai' },
      reason: '「官网/成长中心」外链必须跟随产品区域；CodeBuddy CN 的成长中心路由只在 WorkBuddy 站点实现，因此国内两条产品线共用默认值。',
    },
    builtinAutomations: {
      defaultValue: true,
      overrides: { 'workbuddy-ai': false, 'codebuddy-intl': false },
      reason: '内置自动化模板只在国产版安装；国际版没有对应官方签到与成长服务，安装后只会反复失败。',
    },
    poolDbName: {
      defaultValue: 'workbuddy.db',
      overrides: { 'codebuddy-cn': 'codebuddy.db', 'codebuddy-intl': 'codebuddy.db' },
      reason: '共享池备份必须使用各客户端真实的会话数据库文件名。',
    },
    poolDedupe: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkBuddy 共享池支持去重；CodeBuddy 当前仅支持归属迁移，不执行去重。',
    },
    sessionFork: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'CodeDaddy 宿主（CodeBuddy 5.13 起）自带原生 Fork（分支对话），自建分支入口与宿主重复；且自建实现只操作 WorkBuddy 会话库，CodeDaddy 无法落地。WorkDaddy 保留自建分支。',
    },
    sidebarGroups: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: '侧边栏分组写入 WorkBuddy 会话库的 spaces 表；CodeBuddy 的会话目录不含该表结构，接口与面板入口一并隐藏。',
    },
    softwareRendering: {
      defaultValue: false,
      overrides: { 'workbuddy-ai': true },
      reason: '软件渲染（闪屏兼容）开关只对 WorkDaddy AI 在 Windows 生效；国内 WorkBuddy 与 CodeDaddy 宿主不提供该启动参数。',
    },
    clientTempCleanup: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: '客户端临时文件清理只针对 WorkBuddy 的数据目录布局；CodeDaddy 是 IDE，临时文件由宿主自身管理，面板不提供清理卡。',
    },
    avatarLibrary: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: '头像库与毛玻璃机器人选项依赖 WorkDaddy 自绘面板；CodeDaddy 走 IDE 原生输入框与原生外观，没有对应落点。',
    },
  },
};

// clientName 只有一份事实源：PROFILES.name（宿主官方名称，见上方每个 profile）。
// 以前差异表里抄了一份同样的字符串，改名时两处必然漂移。
for (const [profileId, profile] of Object.entries(PROFILES)) {
  const keys = [...Object.keys(CAPABILITY_MATRIX.shared), ...Object.keys(CAPABILITY_MATRIX.differences)];
  profile.capabilities = Object.fromEntries(keys.map((key) => [key, capabilityValue(profileId, key)]));
  profile.capabilities.clientName = profile.name;
}

const DMG_LAYOUTS = {
  'workbuddy-cn': 'workdaddy.DS_Store',
  'workbuddy-ai': 'workdaddy-ai.DS_Store',
  'codebuddy-cn': 'codedaddy-cn.DS_Store',
  'codebuddy-intl': 'codedaddy.DS_Store',
};

const BUILD_PRODUCTS = Object.fromEntries(Object.entries(PROFILES).map(([id, profile]) => [id, {
  productName: profile.appName,
  fileBase: profile.fileBase,
  packageName: profile.packageName,
  windowsInstallDir: profile.appName,
  macBundleId: profile.macBundleId,
  dmgLayout: DMG_LAYOUTS[id],
}]));

// 包名唯一来源：update-service、daemon 的下载/回退前缀、构建脚本都从这里取。
// 以前 daemon 有三处 `PROFILE.id === 'workbuddy-ai' ? ... : 'workdaddy'` 的局部回退，
// 一旦 profile 缺 packageName，CodeDaddy 会去匹配 workdaddy-* 资产。
const PACKAGE_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(PROFILES).map(([id, profile]) => [id, profile.packageName])
));

function packageNameFor(profileId) {
  const id = String(profileId || '').trim();
  return PACKAGE_NAMES[id] || '';
}

// 包内文件基名（Launcher.exe / Start-*.cmd / *.portable 的前缀）必须跟随产品，
// 不能四个产品都叫 WorkDaddy——否则用户解压 CodeDaddy 包看到一堆 WorkDaddy 文件，
// 既分不清是哪个产品，也容易误用另一个产品的快捷方式。
// 这里只做兜底计算：profile.fileBase 才是唯一来源。
function productFileBaseFor(profileId) {
  const profile = PROFILES[String(profileId || '').trim()];
  if (!profile) return '';
  return profile.fileBase || String(profile.appName || '').replace(/\s+/g, '');
}

// macOS 壳只覆盖运行时文件；Windows 暂存复制同一 scripts 树。
// 新增运行时模块必须进入此清单，避免某个平台继续携带旧壳代码。
const BUILD_RUNTIME_FILES = [
  'daemon.js', 'daemon-exit.js', 'api-host.js', 'auto-copy-audit.js', 'avatar-icon.js', 'rcedit-x64.exe',
  'shared-session-pool.js', 'shared-pool-journal.js', 'ownership-migration.js', 'search-request.js',
  'session-search.js', 'account-identity.js', 'session-copy-error.js',
  'persona.js', 'markdown-preview.js', 'renderer-api-bridge.js', 'account-bridge.js',
  'codebuddy-native.js', 'codebuddy-native-recovery.js', 'codebuddy-session-store.js',
  'codebuddy-files.js', 'codebuddy-rate-limit-log.js', 'toast-runtime.js', 'toast-options.js', 'primary-account.js',
  'account-credit-cache.js', 'completion-report.js', 'automation-runtime.js',
  'automation-model.js', 'automation-packages.js', 'automation-compatibility.js',
  'automation-transfer.js', 'automation-discovery.js', 'automation-likes.js',
  'automation-zip.js', 'automation.js', 'automation-account-sync.js',
  'official-automation-sync.js', 'automation-schedule.js', 'automation-picker.js', 'token-refresh.js',
  'session-db.js', 'session-fork.js', 'session-sync.js', 'session-hash-worker.js',
  'session-pin-sync.js', 'session-dirty.js', 'session-quarantine.js',
  'third-party-models.js', 'secure-transfer.js', 'session-transfer.js',
  'windows-process-boundary.js', 'windows-installer-launch.js',
  'windows-startup-recovery.js', 'workbuddy-compat.js', 'inject.js', 'daddy-ui.css',
  'theme-patches.js', 'theme-text-shadow.js', 'wallpaper-rotation.js',
  'wallpaper-video.js', 'rotation-plan.js', 'theme-vars.js', 'credit-segments.js',
  'credit-resource-queries.js', 'credit-request-usage.js', 'credit-history-sync.js',
  'credit-usage-store.js', 'credit-rotation.js', 'token-stats.js', 'growth-active.js',
  'session-owner-ledger.js',
  'growth-daily.js', 'atomic-file-write.js', 'client-launch-settings.js',
  'codebuddy-launch-workspace.js',
  'client-temp.js', 'workbuddy-launch-env.js', 'ui-port.js', 'checkin-result.js',
  'lib.js', 'platform.js', 'profiles.js', 'workbuddy-target.js', 'cdp-targets.js',
  'sentry-report.js', 'usage-report.js', 'update-service.js', 'watchdog.js',
  'install.sh', 'relaunch-with-cdp.sh', 'uninstall.sh', 'apply-update.sh',
];

const BUILD_RESOURCE_FILES = {
  windows: [
    'Start-WorkDaddy.cmd', 'Stop-WorkDaddy.cmd', 'install-win.ps1',
    'uninstall-win.ps1', 'apply-update.ps1',
  ],
  macos: [
    'assets/WorkDaddy.icns', 'assets/macos-dmg-background.svg',
    'assets/workdaddy-logo.svg', 'assets/workdaddy-app-icon.svg',
    'assets/workdaddy-app-icon-source.svg', 'assets/workbuddy-buddy-mark.svg',
    'builtin/nebula/theme.json',
    // 没有预置 WorkDaddy.app 壳时，构建脚本用这两个文件现场生成最小可运行壳。
    'macos-app-shell/Info.plist', 'macos-app-shell/launcher',
  ],
  linux: [
    'apply-update-linux.sh', 'install-linux.sh', 'install-desktop-linux.sh',
    'launch-gui-linux.sh', 'relaunch-with-cdp-linux.sh', 'systemd-install-linux.sh',
    'uninstall-linux.sh', 'workbuddy-ai-linux.sh', 'linux-daemon-process.js',
  ],
};

function getBuildProduct(id) {
  const product = BUILD_PRODUCTS[id];
  if (!product) throw new Error(`未知构建 profile: ${id}`);
  return product;
}

function capabilityValue(profileId, key) {
  const difference = CAPABILITY_MATRIX.differences[key];
  if (!difference) return CAPABILITY_MATRIX.shared[key];
  return Object.prototype.hasOwnProperty.call(difference.overrides, profileId)
    ? difference.overrides[profileId]
    : difference.defaultValue;
}

function applyBuildVersion(source, version) {
  if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) throw new Error(`无效构建版本: ${version}`);
  let updated = source.replace(/^const DAEMON_VERSION = '[^']+';$/m, `const DAEMON_VERSION = '${version}';`);
  const match = updated.match(/^const DAEMON_BUILD_ID = '([^']+)';$/m);
  if (!match || !match[1].startsWith('release-')) throw new Error('daemon.js 缺少 release-x.y.z[.w]-... 格式的 DAEMON_BUILD_ID');
  const suffix = match[1].slice('release-'.length).replace(/^\d+(?:\.\d+){2,3}(?=-|$)/, version);
  updated = updated.replace(/^const DAEMON_BUILD_ID = '[^']+';$/m, `const DAEMON_BUILD_ID = 'release-${suffix}';`);
  return updated;
}

function missingBuildFiles(root, names) {
  return names.filter((name) => {
    const file = path.join(root, name);
    try { return !fs.statSync(file).isFile() || fs.statSync(file).size <= 0; }
    catch (_) { return true; }
  });
}

function validateBuildInputs(root, platform) {
  if (!BUILD_RESOURCE_FILES[platform]) throw new Error(`未知构建平台: ${platform}`);
  // 调用方传入的是仓库根目录（build-win-zip.sh / build-mac-dmg.sh 都用 process.cwd()），
  // 而 BUILD_RUNTIME_FILES / BUILD_RESOURCE_FILES 的路径都相对 scripts/ 声明。
  // 必须与 validateStagedBuild 的 root 语义保持一致：root 是包含 scripts/ 的目录。
  const missing = missingBuildFiles(path.join(root, 'scripts'), [...BUILD_RUNTIME_FILES, ...BUILD_RESOURCE_FILES[platform]]);
  if (missing.length) throw new Error(`构建输入缺失: ${missing.join(', ')}`);
  return true;
}

function validateStagedBuild(root, options = {}) {
  const { platform, profile, version } = options;
  const product = getBuildProduct(profile);
  if (!BUILD_RESOURCE_FILES[platform]) throw new Error(`未知构建平台: ${platform}`);
  const windows = platform === 'windows';
  const scripts = windows ? path.join(root, 'scripts') : path.join(root, 'Contents', 'Resources', 'scripts');
  const required = [...BUILD_RUNTIME_FILES];
  if (windows) required.push('install-win.ps1', 'uninstall-win.ps1', 'apply-update.ps1');
  const missing = missingBuildFiles(scripts, required);
  if (windows) {
    // 包内文件名跟随产品：CodeDaddy 包必须是 CodeDaddyLauncher.exe / CodeDaddy.portable。
    const fileBase = product.fileBase || String(product.productName || '').replace(/\s+/g, '');
    // NOTICE 的第三方 MIT 归属要求随每份分发物携带（便携包在 ZIP 根，安装包落到 {app}）。
    for (const name of [`${fileBase}.portable`, `Start-${fileBase}.cmd`, `Stop-${fileBase}.cmd`, `${fileBase}Launcher.exe`, 'scripts/profile-id.txt', `scripts/${fileBase}.ico`, 'NOTICE', 'LICENSE', 'LICENSE.AGPL-3.0.txt']) {
      if (!fs.existsSync(path.join(root, name)) || fs.statSync(path.join(root, name)).size <= 0) missing.push(name);
    }
    for (const name of ['runtime/node/node.exe', 'runtime/node/LICENSE', 'builtin/nebula/theme.json']) {
      if (!fs.existsSync(path.join(scripts, name)) || fs.statSync(path.join(scripts, name)).size <= 0) missing.push(`scripts/${name}`);
    }
    const wallpapers = path.join(scripts, 'builtin', 'wallpapers');
    if (!fs.existsSync(wallpapers) || !fs.readdirSync(wallpapers).some((name) => name.endsWith('.webp'))) missing.push('scripts/builtin/wallpapers/*.webp');
  } else {
    for (const name of ['Contents/Info.plist', 'Contents/MacOS/launcher']) {
      if (!fs.existsSync(path.join(root, name)) || fs.statSync(path.join(root, name)).size <= 0) missing.push(name);
    }
  }
  if (missing.length) throw new Error(`暂存资源缺失: ${missing.join(', ')}`);

  const daemon = fs.readFileSync(path.join(scripts, 'daemon.js'), 'utf8');
  const versionMatch = daemon.match(/^const DAEMON_VERSION = '([^']+)';$/m);
  const buildIdMatch = daemon.match(/^const DAEMON_BUILD_ID = '([^']+)';$/m);
  if (!versionMatch || versionMatch[1] !== version) throw new Error(`暂存 daemon 版本不一致: ${versionMatch && versionMatch[1]} != ${version}`);
  if (!buildIdMatch || !new RegExp(`^release-${version.replace(/\./g, '\\.')}(?:-.+)?$`).test(buildIdMatch[1])) {
    throw new Error(`暂存 daemon Build ID 不一致: ${buildIdMatch && buildIdMatch[1]}`);
  }
  if (windows) {
    if (fs.readFileSync(path.join(root, 'scripts', 'profile-id.txt'), 'utf8').trim() !== profile) throw new Error('暂存 profile-id.txt 不一致');
    for (const name of ['install-win.ps1', 'uninstall-win.ps1', 'apply-update.ps1']) {
      const source = fs.readFileSync(path.join(scripts, name), 'utf8');
      if (!source.includes(`[string]$Profile = '${profile}'`)) throw new Error(`${name} 暂存 profile 不一致`);
    }
  } else {
    const launcher = fs.readFileSync(path.join(root, 'Contents', 'MacOS', 'launcher'), 'utf8');
    if (!launcher.includes(`PROFILE="${profile}"`)) throw new Error('macOS 暂存 launcher profile 不一致');
    const plist = fs.readFileSync(path.join(root, 'Contents', 'Info.plist'), 'utf8');
    if (!new RegExp(`<key>CFBundleShortVersionString</key>\\s*<string>${version.replace(/\./g, '\\.')}</string>`).test(plist)) {
      throw new Error('macOS 暂存 CFBundleShortVersionString 不一致');
    }
  }
  return { profile, packageName: product.packageName, version, buildId: buildIdMatch[1] };
}

function applyWorkBuddyTarget(profile, target) {
  if (!target || !target.configured || !target.binary) return profile;
  if (target.clientType === 'official') {
    // target.processNames 只列了启动桩（WorkBuddy.exe），真正持有 CDP 与窗口的是
    // Electron 的 WorkBuddy-app.exe。把 profile 自带的实体进程名并进来，
    // 否则 client.running 永远是 false（还会连带影响「客户端退出后自停」判断）。
    const processNames = Array.from(new Set([
      ...(target.processNames || []),
      path.basename(target.binary),
      ...(profile.binaryNames || []),
    ].filter(Boolean)));
    return {
      ...profile,
      appPath: target.binary,
      binaryNames: processNames,
      cdp: target.cdp || { mode: 'argument' },
      configuredTarget: true,
      customTarget: false,
      targetVersion: target.version || '',
      lockTargetVersion: false,
    };
  }
  return {
    ...profile,
    appPath: target.binary,
    ...(target.dataRoot ? { dataRoot: target.dataRoot } : {}),
    authFile: target.authFile || null,
    ...(target.sessionDb ? { sessionDb: target.sessionDb } : {}),
    ...(target.modelsFile ? { modelsFile: target.modelsFile } : {}),
    apiHost: target.apiHost || '',
    capabilities: { ...profile.capabilities, ...(target.capabilities || {}) },
    targetHints: [...(target.targetHints || [])],
    binaryNames: target.processNames || [target.processName || path.basename(target.binary)],
    cdp: target.cdp || { mode: 'argument' },
    configuredTarget: true,
    customTarget: true,
    targetVersion: target.version || '',
    lockTargetVersion: false,
  };
}

function getProfile(id = process.env.WBSWITCH_PROFILE || 'workbuddy-cn', options = {}) {
  const key = String(id || '').trim().toLowerCase();
  if (PROFILES[key]) {
    const base = PROFILES[key];
    if (base.kind !== 'workbuddy') return base;
    const platform = options.platform || process.platform;
    const env = options.env || process.env;
    const dataDir = options.dataDir || env.WBSWITCH_DATA_DIR || profileDataDir(base);
    const target = readWorkBuddyTarget({ dataDir, profileId: key, env, platform });
    return applyWorkBuddyTarget(base, target);
  }
  throw new Error(`未知客户端 profile: ${id}`);
}

function listProfiles() { return Object.values(PROFILES).map((p) => ({ ...p, capabilities: { ...p.capabilities }, targetHints: [...p.targetHints] })); }

function listInstalledModelSources(activeId) {
  const active = PROFILES[activeId];
  return Object.keys(PROFILES)
    .filter((id) => id !== activeId)
    .map((id) => PROFILES[id])
    .map((profile) => {
      const installed = fs.existsSync(profile.appPath);
      const available = fs.existsSync(profile.modelsFile);
      // 防御：仅当两端模型文件实际指向同一路径时才视为共享（正常情况
      // CN/AI 各用各的 models.json，可互相导入；若未来某端路径缺失需容错）
      const shared = !!(active && active.modelsFile && profile.modelsFile &&
        path.resolve(active.modelsFile) === path.resolve(profile.modelsFile));
      return {
        profileId: profile.id,
        name: profile.name,
        modelsFile: profile.modelsFile,
        installed,
        available,
        shared,
      };
    });
}

function profileDataDir(profile, configured) {
  if (configured) return configured;
  if (profile.id === 'workbuddy-cn') return sharedDataDir();
  return path.join(sharedDataDir(), 'profiles', profile.id);
}

module.exports = {
  isCodeBuddyBinary, PROFILES, CAPABILITY_MATRIX, BUILD_PRODUCTS, BUILD_RUNTIME_FILES,
  PACKAGE_NAMES, packageNameFor, productFileBaseFor,
  getBuildProduct, capabilityValue, applyBuildVersion, validateBuildInputs, validateStagedBuild,
  applyWorkBuddyTarget, getProfile, listProfiles, listInstalledModelSources, profileDataDir, sharedDataDir,
  resolveWorkBuddyAuthFile,
};
