'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  readWorkBuddyTarget,
  officialBinaryNames,
  officialProfileDefaults,
  officialProfilePaths,
  resolveWorkBuddyAuthFile,
} = require('./workbuddy-target.js');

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
// 官方 5.1.0 更名 WorkBuddy Code 后，全新安装改用新的目录与主程序名；从旧版升级的
// 机器仍沿用 CodeBuddy CN / CodeBuddy。这里保留新旧两套官方宿主身份供安装器、启动器与
// daemon 共用；我们自己的包名、产品名和发布资产名保持 WorkDaddy / CodeDaddy 不变。
const OFFICIAL_CLIENT_VARIANTS = {
  'workbuddy-cn': [
    { winDir: 'WorkBuddy', winExec: 'WorkBuddy.exe', macApp: 'WorkBuddy.app', linuxKind: 'workbuddy' },
  ],
  'workbuddy-ai': [
    { winDir: 'WorkBuddyAI', winExec: 'WorkBuddyAI.exe', macApp: 'WorkBuddy AI.app', linuxKind: 'workbuddy-ai' },
    { winDir: 'WorkBuddy AI', winExec: 'WorkBuddyAI.exe', macApp: 'WorkBuddy AI.app', linuxKind: 'workbuddy-ai' },
  ],
  'codebuddy-cn': [
    { winDir: 'WorkBuddy Code CN', winExec: 'WorkBuddy Code CN.exe', macApp: 'WorkBuddy Code CN.app', linuxKind: 'codebuddy-cn' },
    { winDir: 'CodeBuddy CN', winExec: 'CodeBuddy CN.exe', macApp: 'CodeBuddy CN.app', linuxKind: 'codebuddy-cn' },
    // 更早的 CN 版本沿用国际版文件名 CodeBuddy.exe，继续兼容。
    { winDir: 'CodeBuddy CN', winExec: 'CodeBuddy.exe', macApp: 'CodeBuddy CN.app', linuxKind: 'codebuddy-cn' },
  ],
  'codebuddy-intl': [
    { winDir: 'WorkBuddy Code', winExec: 'WorkBuddy Code.exe', macApp: 'WorkBuddy Code.app', linuxKind: 'codebuddy' },
    { winDir: 'CodeBuddy', winExec: 'CodeBuddy.exe', macApp: 'CodeBuddy.app', linuxKind: 'codebuddy' },
  ],
};

function officialClientVariants(profileId) {
  const list = OFFICIAL_CLIENT_VARIANTS[profileId] || OFFICIAL_CLIENT_VARIANTS['workbuddy-cn'];
  return list.map((item) => ({ ...item }));
}

function officialClientBinaryNames(profileId) {
  const names = [];
  for (const item of officialClientVariants(profileId)) {
    if (!names.includes(item.winExec)) names.push(item.winExec);
  }
  return names;
}

function officialClientDefaultPaths(profileId) {
  const variants = officialClientVariants(profileId);
  const seen = new Set();
  const result = [];
  const push = (value) => {
    const key = IS_WIN ? value.toLowerCase() : value;
    if (!value || seen.has(key)) return;
    seen.add(key);
    result.push(value);
  };
  if (IS_LINUX) {
    const binary = plat.linuxAppBinary(variants[0].linuxKind);
    if (binary) push(binary);
    return result;
  }
  for (const item of variants) {
    if (IS_WIN) push(path.join(localSupport, 'Programs', item.winDir, item.winExec));
    else push(`/Applications/${item.macApp}`);
  }
  return result;
}

function resolveDefaultAppPath(profileId) {
  const candidates = officialClientDefaultPaths(profileId);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch (_) { /* 继续尝试下一个候选 */ }
  }
  return candidates[0] || '';
}

// 官方升级 WorkBuddy Code 后安装目录与可执行文件名出现新旧两套：CN 为
// "WorkBuddy Code CN.exe" / "CodeBuddy CN.exe"，国际版为 "WorkBuddy Code.exe" /
// "CodeBuddy.exe"。仍以 product.json 元数据作为身份校验的最终依据。
function isCodeBuddyBinary(binary, profileId) {
  if (!['codebuddy-cn','codebuddy-intl'].includes(profileId)) return false;
  try {
    const name = path.basename(binary).toLowerCase();
    const validName = officialClientBinaryNames(profileId).some((candidate) => candidate.toLowerCase() === name);
    if (!validName) return false;
    const product = JSON.parse(fs.readFileSync(path.join(path.dirname(binary),'resources','app','product.json'),'utf8'));
    return product.applicationName === (profileId === 'codebuddy-cn' ? 'buddycn' : 'buddy');
  } catch (_) { return false; }
}

function sharedDataDir() {
  return path.join(appSupport, 'WorkDaddy');
}

// WorkBuddy 官方 profile 的进程名、数据根、认证文件与 API host 统一来自
// workbuddy-target.js，安装器与运行时共用同一份定义，避免两处路径规则漂移。
const officialPathOptions = {
  platform: process.platform,
  home,
  localAppData: localSupport,
  xdgDataHome: localSupport,
};
const workbuddyCnPaths = officialProfilePaths('workbuddy-cn', officialPathOptions);
const workbuddyAiPaths = officialProfilePaths('workbuddy-ai', officialPathOptions);
const workbuddyCnDefaults = officialProfileDefaults('workbuddy-cn');
const workbuddyAiDefaults = officialProfileDefaults('workbuddy-ai');

const PROFILES = {
  'workbuddy-cn': {
    id: 'workbuddy-cn', name: 'WorkBuddy', appName: 'WorkDaddy', fileBase: 'WorkDaddy', packageName: 'workdaddy-cn', assetPrefix: 'WorkDaddy-CN', macBundleId: 'com.workdaddy.launcher', region: 'cn', kind: 'workbuddy', mode: 'agents',
    appPath: resolveDefaultAppPath('workbuddy-cn'),
    appPaths: officialClientDefaultPaths('workbuddy-cn'),
    // Electron 真正的进程是可执行目录里的 WorkBuddy-app.exe（启动桩不响应 CDP）；
    // 只探测 workbuddy.exe 会把「客户端正在运行」误判成 false。
    binaryNames: officialBinaryNames('workbuddy-cn'),
    dataRoot: workbuddyCnPaths.dataRoot,
    authFile: workbuddyCnPaths.authFile,
    sessionDb: workbuddyCnPaths.sessionDb,
    modelsFile: workbuddyCnPaths.modelsFile,
    // billing/积分/签到/模型额度 API host：与官方宿主生产端点及 token 签发域一致
    // （www.workbuddy.cn；旧版 codebuddy.cn 签发的遗留链由运行时按 token 签发域兼容）。
    apiHost: workbuddyCnDefaults.apiHost,
    // 无感登录与 token 换发必须走官方 WorkBuddy 登录域：宿主只刷新 workbuddy.cn
    // 签发的 auth.domain，拿 codebuddy.cn 的凭据写入宿主后几分钟就会判失效退出。
    authApiHost: 'https://www.workbuddy.cn',
    tokenRefreshApiHost: 'https://www.workbuddy.cn',
    // 宿主只刷新自身登录域签发的凭据；同区域旧 codebuddy.cn 凭据继续兼容。
    hostAuthHosts: ['www.workbuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com'],
    targetHints: workbuddyCnDefaults.targetHints,
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai', name: 'WorkBuddy AI', appName: 'WorkDaddy AI', fileBase: 'WorkDaddyAI', packageName: 'workdaddy-ai', assetPrefix: 'WorkDaddy-AI', macBundleId: 'com.workdaddy.ai.launcher', region: 'intl', kind: 'workbuddy', mode: 'agents',
    // Windows 安装目录无空格：%LOCALAPPDATA%\Programs\WorkBuddyAI\WorkBuddyAI.exe（PR#8 实机确认）
    appPath: resolveDefaultAppPath('workbuddy-ai'),
    appPaths: officialClientDefaultPaths('workbuddy-ai'),
    // 国际版安装器进程名可能是 WorkBuddyAI.exe，Electron 实体进程是 WorkBuddyAI-app.exe；
    // 部分预览版会复用 WorkBuddy-app.exe，一并探测，避免运行状态误判。
    binaryNames: officialBinaryNames('workbuddy-ai'),
    dataRoot: workbuddyAiPaths.dataRoot,
    authFile: workbuddyAiPaths.authFile,
    sessionDb: workbuddyAiPaths.sessionDb,
    // 模型配置文件：国际版用 ~/.workbuddy-ai/models.json，国内版用 ~/.workbuddy/models.json，
    // 两者独立（勿改共用）。此路径属于目标记录字段，用于识别企业版/自定义目标。
    modelsFile: workbuddyAiPaths.modelsFile,
    apiHost: workbuddyAiDefaults.apiHost,
    hostAuthHosts: ['www.workbuddy.ai', 'www.codebuddy.ai'],
    targetHints: workbuddyAiDefaults.targetHints,
  },
  'codebuddy-cn': {
    id: 'codebuddy-cn', name: 'WorkBuddy Code CN', appName: 'CodeDaddy CN', fileBase: 'CodeDaddyCN', packageName: 'codedaddy-cn', assetPrefix: 'CodeDaddy-CN', macBundleId: 'com.codedaddy.cn.launcher', nativeDebugPort: 9244, oauthPlatform:'ide', authApiHost:'https://copilot.tencent.com', region: 'cn', kind: 'codebuddy', mode: 'auto',
    appPath: resolveDefaultAppPath('codebuddy-cn'),
    appPaths: officialClientDefaultPaths('codebuddy-cn'),
    binaryNames: officialClientBinaryNames('codebuddy-cn'),
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'CodeBuddy CN'),
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-cn', 'native-current.info'),
    sessionDb: path.join(appSupport, 'CodeBuddy CN', 'codebuddy-sessions.vscdb'),
    // 官方客户端把定时任务放在单独的用户数据目录里（automations/automations.db），
    // 会话库里没有 automations 表；同步与「会话任务列表」必须读这一份。
    automationsDb: path.join(appSupport, 'CodeBuddy CN', 'automations', 'automations.db'),
    // 官方客户端的自定义模型配置由 Electron 主进程写入用户目录；
    // User/globalStorage/state.vscdb 只保存 VS Code 状态，不是模型配置。
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.cn',
    hostAuthHosts: ['www.workbuddy.cn', 'www.codebuddy.cn', 'copilot.tencent.com'],
    targetHints: ['codebuddy cn', 'workbuddy code cn'],
  },
  'codebuddy-intl': {
    id: 'codebuddy-intl', name: 'WorkBuddy Code', appName: 'CodeDaddy', fileBase: 'CodeDaddy', packageName: 'codedaddy-ai', assetPrefix: 'CodeDaddy-AI', macBundleId: 'com.codedaddy.launcher', nativeDebugPort: 9245, oauthPlatform:'ide', authApiHost:'https://www.codebuddy.ai', region: 'intl', kind: 'codebuddy', mode: 'auto',
    appPath: resolveDefaultAppPath('codebuddy-intl'),
    appPaths: officialClientDefaultPaths('codebuddy-intl'),
    binaryNames: officialClientBinaryNames('codebuddy-intl'),
    historyRoot: path.dirname(path.dirname(extensionAuth)),
    userDataRoot: path.join(appSupport, 'CodeBuddy'),
    dataRoot: path.join(home, '.codebuddy'),
    authFile: path.join(sharedDataDir(), 'profiles', 'codebuddy-intl', 'native-current.info'),
    sessionDb: path.join(appSupport, 'CodeBuddy', 'codebuddy-sessions.vscdb'),
    automationsDb: path.join(appSupport, 'CodeBuddy', 'automations', 'automations.db'),
    modelsFile: path.join(home, '.codebuddy', 'models.json'),
    apiHost: 'https://www.codebuddy.ai',
    hostAuthHosts: ['www.workbuddy.ai', 'www.codebuddy.ai'],
    targetHints: ['codebuddy', 'workbuddy code'],
  },
};

// 四种产品共用的能力与允许差异。未列入 differences 的能力必须完全一致；
// defaultValue 是 WorkDaddy 的缺省语义，overrides 只描述宿主或官方服务确实存在的差异。
const CAPABILITY_MATRIX = {
  shared: {
    accounts: true,
    sessions: true,
    models: true,
    sharedPool: true,
    theme: true,
    // 悬浮机器人外观曾登记为差异项，但四个产品取值完全相同（黑色），
    // 差异表里放一个 overrides 为空、reason 却描述宿主差异的项只会误导读者。
    robotStyle: 'black',
    // 图标卡（自定义程序与任务栏图标）四个产品一致：写入各自的 scripts/<fileBase>.ico、
    // 改快捷方式图标、按进程路径 SendMessage(WM_SETICON)，宿主形态不参与。
    // 曾经和毛玻璃机器人共用 avatarLibrary，导致 CodeDaddy 整卡消失、后端接口却一直可用。
    programIcon: true,
    // 客户端临时文件清理四产品同源：Windows 启动时都把 TEMP/TMP 指到
    // <dataDir>/client-tmp/<profile.id>，面板与后台接口按同一目录统计和续清。
    clientTempCleanup: true,
    // 无感登录四产品一致：都由宿主自己的登录流程完成授权（先重启客户端到登录页 由用户在客户端里登录
    // 登录位换成新会话后由 WorkDaddy 采集），绝不替宿主换票入库——代为换票的会话缺少宿主设备绑定，
    // 载入宿主约半分钟后即被服务端拒绝（issue #141）。区别只在宿主登录位的读法：WorkBuddy 读登录文件，
    // CodeDaddy 读运行中 IDE 的原生认证服务。
    hostDrivenLogin: true,
  },
  differences: {
    sharedPoolStartupAlign: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkDaddy 会话归属存放在本地数据库 可在启动时无损对齐 WorkBuddy Code 需移动会话目录 只允许在账号切换的受控流程中执行',
    },
    checkin: {
      defaultValue: true,
      overrides: { 'codebuddy-intl': false },
      reason: 'WorkBuddy AI 国际版已上线每日签到领积分 与国内版共用同一签到接口；WorkBuddy Code 国际版官方未提供签到活动 不能伪造签到入口或成功状态',
    },
    modelRateLimitSource: {
      defaultValue: 'renderer',
      overrides: { 'codebuddy-cn': 'ide-log', 'codebuddy-intl': 'ide-log' },
      reason: 'WorkBuddy 的聊天在 renderer 内 限速可以直接从会话 controller 读取 WorkBuddy Code 的聊天是 IDE 的 vscode-webview 注入页 workbench 发现不到 controller 只能读宿主扩展写在 dataRoot/logs 里的 429 日志 两种来源都写同一张模型限流表 面板展示与刷新行为完全一致',
    },
    growthDaily: {
      defaultValue: true,
      overrides: { 'workbuddy-ai': false, 'codebuddy-intl': false },
      reason: '两个国际版官方未提供完整的每日成长计划：WorkBuddy AI 只返回旧版入门任务清单 没有进度与奖励字段 也没有 Buddy 旅行 国内版保留该能力',
    },
    officialWebsite: {
      defaultValue: 'https://www.workbuddy.cn',
      overrides: { 'workbuddy-ai': 'https://www.workbuddy.ai', 'codebuddy-intl': 'https://www.codebuddy.ai' },
      reason: '官网 成长中心外链必须跟随产品区域 WorkBuddy Code CN 的成长中心路由只在 WorkBuddy 站点实现 因此国内两条产品线共用默认值',
    },
    builtinAutomations: {
      defaultValue: true,
      overrides: { 'workbuddy-ai': false, 'codebuddy-intl': false },
      reason: '通用内置自动化模板只在国产版安装 国际版没有对应官方成长服务 安装后只会反复失败 每日签到模板由 checkin 能力单独分发 不受本项影响',
    },
    poolDbName: {
      defaultValue: 'workbuddy.db',
      overrides: { 'codebuddy-cn': 'codebuddy.db', 'codebuddy-intl': 'codebuddy.db' },
      reason: '共享池备份必须使用各客户端真实的会话数据库文件名',
    },
    poolDedupe: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkBuddy 共享池支持去重 WorkBuddy Code 当前仅支持归属迁移 不执行去重',
    },
    sessionFork: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'CodeDaddy 宿主 WorkBuddy Code 5.13 起 自带原生 Fork 分支对话 自建分支入口与宿主重复 且自建实现只操作 WorkBuddy 会话库 CodeDaddy 无法落地 WorkDaddy 保留自建分支',
    },
    sidebarGroups: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: '侧边栏分组写入 WorkBuddy 会话库的 spaces 表 WorkBuddy Code 的会话目录不含该表结构 接口与面板入口一并隐藏',
    },
    softwareRendering: {
      defaultValue: false,
      overrides: { 'workbuddy-ai': true },
      reason: '软件渲染 闪屏兼容 开关只对 WorkDaddy AI 在 Windows 生效 国内 WorkBuddy 与 CodeDaddy 宿主不提供该启动参数',
    },
    hideEmptyDraftSessions: {
      defaultValue: false,
      overrides: { 'codebuddy-cn': true, 'codebuddy-intl': true },
      reason: 'CodeDaddy 每次新开对话都会在临时目录留一条 Pending 记录 标题为空且正文 0 字节 官方 Agents 页不把它当会话 WorkBuddy 不产生这类草稿 会话列表保持原样',
    },
    // 只描述「毛玻璃」这一种悬浮机器人外观。图标卡走 shared.programIcon，
    // 不再被这项能力连坐关掉。
    glassRobot: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: '毛玻璃机器人外观需要面板自绘的半透明层与背景图透出 CodeDaddy 面板跟随 IDE 宿主外观 不提供该选项',
    },
    automationRecycleBin: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkBuddy 会话表有 deleted_at 回收站 自动化保留策略先软删再满 7 天永久删除 CodeDaddy 没有可用的回收站与同步排除记录 保留策略只能直接删除并跳过回收站账本',
    },
    automationWorkspaceTarget: {
      defaultValue: true,
      overrides: { 'codebuddy-cn': false, 'codebuddy-intl': false },
      reason: 'WorkBuddy 新建任务页有分组选择器 可为自动化会话绑定 cwd/workspace CodeDaddy 的新建任务页没有工作区分组选择器 只能落到宿主默认目录 传入 cwd/workspace 必须在校验阶段拒绝',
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
  assetPrefix: profile.assetPrefix,
  windowsInstallDir: profile.appName,
  macBundleId: profile.macBundleId,
  dmgLayout: DMG_LAYOUTS[id],
}]));

// 包名唯一来源：update-service、daemon 的下载/回退前缀、构建脚本都从这里取。
// 以前 daemon 有三处 `PROFILE.id === 'workbuddy-ai' ? ... : 'workdaddy'` 的局部回退，
// 一旦 profile 缺 packageName，CodeDaddy 会去匹配 workdaddy-* 资产。
// 命名统一为「产品 + 区域后缀」：国内版 -CN（workdaddy-cn / codedaddy-cn），
// 国际版 -AI（workdaddy-ai / codedaddy-ai）；macOS dmg 与 Windows 包内文件名沿用该值。
const PACKAGE_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(PROFILES).map(([id, profile]) => [id, profile.packageName])
));

function packageNameFor(profileId) {
  const id = String(profileId || '').trim();
  return PACKAGE_NAMES[id] || '';
}

// 发布资产前缀（Windows Setup/Portable、Linux deb 文件名）与 packageName 一一对应，
// 只是换成大写展示形式：WorkDaddy-CN / WorkDaddy-AI / CodeDaddy-CN / CodeDaddy-AI。
// 5.2.0.16 之前的客户端只认旧名字（WorkDaddy / WorkDaddy-AI / CodeDaddy-CN / CodeDaddy
// 与小写包名），由 update-service.js 的前缀白名单（大小写不敏感）兼容历史 Release；
// 旧安装覆盖由同 AppId 的安装器与同安装根的 deb（Conflicts/Replaces 接管旧包名）保证。
const ASSET_PREFIXES = Object.freeze(Object.fromEntries(
  Object.entries(PROFILES).map(([id, profile]) => [id, profile.assetPrefix])
));

function assetPrefixFor(profileId) {
  const id = String(profileId || '').trim();
  return ASSET_PREFIXES[id] || '';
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
  'shared-session-pool.js', 'shared-pool-journal.js', 'shared-pool-row-restore.js', 'ownership-migration.js', 'search-request.js',
  'session-search.js', 'transcript-file-index.js', 'account-identity.js', 'session-copy-error.js', 'session-id.js',
  'persona.js', 'markdown-preview.js',
  'codebuddy-native.js', 'codebuddy-native-recovery.js', 'codebuddy-session-store.js',
  'codebuddy-files.js', 'codebuddy-rate-limit-log.js', 'toast-runtime.js', 'toast-options.js', 'primary-account.js',
  'account-credit-cache.js', 'automation-runtime.js',
  'automation-model.js', 'automation-packages.js', 'automation-compatibility.js',
  'automation-transfer.js', 'automation-discovery.js', 'automation-likes.js',
  'automation-zip.js', 'automation.js', 'automation-account-sync.js',
  'automation-session-retention.js', 'automation-failure.js',
  'official-automation-sync.js', 'automation-schedule.js', 'automation-picker.js', 'token-refresh.js', 'token-refresh-settings.js',
  'session-db.js', 'session-fork.js', 'session-sync.js', 'session-hash-worker.js',
  'session-pin-sync.js', 'session-dirty.js', 'session-quarantine.js', 'session-ops.js',
  'session-delete-cleanup.js', 'session-db-snapshot.js',
  'secure-transfer.js', 'session-transfer.js',
  'windows-process-boundary.js', 'windows-installer-launch.js',
  'workbuddy-compat.js', 'inject.js', 'standalone-app.js', 'standalone-window.js', 'daddy-ui.css',
  'theme-text-shadow.js', 'wallpaper-rotation.js',
  'credit-segments.js',
  'credit-resource-queries.js', 'credit-request-usage.js', 'credit-history-sync.js',
  'credit-usage-store.js', 'token-stats.js', 'growth-active.js',
  'session-owner-ledger.js', 'cloud-session-ledger.js',
  'growth-daily.js', 'atomic-file-write.js', 'client-launch-settings.js',
  'codebuddy-launch-workspace.js',
  'client-temp.js', 'storage-usage.js', 'workbuddy-launch-env.js', 'ui-port.js', 'checkin-result.js',
  'lib.js', 'wd-compat-core.js', 'sync.js', 'platform.js', 'profiles.js', 'workbuddy-target.js', 'account-preferences.js', 'shared-pool-config.js', 'auto-copy-config.js',
  'sentry-report.js', 'update-service.js', 'watchdog.js',
  'codebuddy-cli-bridge.js', 'codebuddy-cli-plugin-install.js',
  'package-cleanup.js',
  'install.sh', 'uninstall.sh', 'apply-update.sh', 'relaunch.sh',
];

// 官方 CodeBuddy CLI 插件是目录而不是单文件：三个平台的打包脚本都要原样复制
// scripts/codebuddy-cli-plugin/，缺任何一个文件都应在构建前失败。
const BUILD_PLUGIN_DIR = 'codebuddy-cli-plugin';
const BUILD_PLUGIN_FILES = [
  `${BUILD_PLUGIN_DIR}/package.json`,
  `${BUILD_PLUGIN_DIR}/.codebuddy-plugin/plugin.json`,
  `${BUILD_PLUGIN_DIR}/hooks/hooks.json`,
  `${BUILD_PLUGIN_DIR}/hooks/index.js`,
];

const BUILD_RESOURCE_FILES = {
  windows: [
    'Start-WorkDaddy.cmd', 'Stop-WorkDaddy.cmd', 'install-win.ps1',
    'uninstall-win.ps1', 'apply-update.ps1', 'apply-update.vbs',
    'install-win.cmd', 'uninstall-win.cmd', 'launcher.cmd', 'launcher-hidden.vbs',
    'win-launcher.js', 'windows-process-boundary.ps1', 'windows-relaunch-standard.ps1',
    'install-codebuddy-cli-plugin.ps1', 'install-codebuddy-cli-plugin.sh',
    'profile-id.txt', 'WorkDaddy.ico',
  ],
  macos: [
    'assets/WorkDaddy.icns', 'assets/macos-dmg-background.svg',
    'assets/workdaddy-logo.svg', 'assets/workdaddy-app-icon.svg',
    'assets/workdaddy-app-icon-source.svg', 'assets/workbuddy-buddy-mark.svg',
    'builtin/nebula/theme.json',
    'profile-id.txt', 'WorkDaddy.ico',
    // 没有预置 WorkDaddy.app 壳时，构建脚本用这两个文件现场生成最小可运行壳。
    'macos-app-shell/Info.plist', 'macos-app-shell/launcher',
  ],
  linux: [
    'apply-update-linux.sh', 'install-linux.sh', 'install-desktop-linux.sh',
    'launch-gui-linux.sh', 'systemd-install-linux.sh',
    'uninstall-linux.sh', 'workbuddy-ai-linux.sh', 'linux-daemon-process.js', 'relaunch-linux.sh',
    'profile-id.txt', 'WorkDaddy.ico',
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
  const missing = missingBuildFiles(path.join(root, 'scripts'), [...BUILD_RUNTIME_FILES, ...BUILD_PLUGIN_FILES, ...BUILD_RESOURCE_FILES[platform]]);
  if (missing.length) throw new Error(`构建输入缺失: ${missing.join(', ')}`);
  return true;
}

function validateStagedBuild(root, options = {}) {
  const { platform, profile, version } = options;
  const product = getBuildProduct(profile);
  if (!BUILD_RESOURCE_FILES[platform]) throw new Error(`未知构建平台: ${platform}`);
  const windows = platform === 'windows';
  const scripts = windows ? path.join(root, 'scripts') : path.join(root, 'Contents', 'Resources', 'scripts');
  const required = [...BUILD_RUNTIME_FILES, ...BUILD_PLUGIN_FILES];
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
  // 暂存 scripts/ 根目录只允许清单中的运行期文件与生成文件，避免开发/测试脚本误入发布包。
  const fileBase = product.fileBase || String(product.productName || '').replace(/\s+/g, '');
  const allowedRootFiles = new Set([
    ...[...BUILD_RUNTIME_FILES, ...BUILD_PLUGIN_FILES, ...Object.values(BUILD_RESOURCE_FILES).flat()]
      .filter((name) => !name.includes('/')),
    'profile-id.txt', 'WorkDaddy.ico', `${fileBase}.ico`, 'package-manifest.json', 'picker-internal.js',
  ]);
  const allowedRootDirs = new Set(['assets', 'builtin', 'codebuddy-cli-plugin', 'node_modules', 'runtime']);
  const entries = fs.readdirSync(scripts, { withFileTypes: true });
  const unexpected = entries
    .filter((entry) => entry.isFile() && !allowedRootFiles.has(entry.name))
    .map((entry) => entry.name);
  const unexpectedDirs = entries
    .filter((entry) => entry.isDirectory() && !allowedRootDirs.has(entry.name))
    .map((entry) => entry.name + '/');
  if (unexpected.length || unexpectedDirs.length) {
    throw new Error(`暂存 scripts/ 出现未登记的文件或目录: ${[...unexpected, ...unexpectedDirs].join(', ')}`);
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

// 产品显示名的唯一来源：显式 profileId → WBSWITCH_PROFILE → workbuddy-cn。
function currentAppName(profileId) {
  const id = String(profileId || process.env.WBSWITCH_PROFILE || '').trim();
  const profile = PROFILES[id] || PROFILES['workbuddy-cn'];
  return profile.appName;
}

function profileDataDir(profile, configured) {
  if (configured) return configured;
  if (profile.id === 'workbuddy-cn') return sharedDataDir();
  return path.join(sharedDataDir(), 'profiles', profile.id);
}

module.exports = {
  isCodeBuddyBinary, officialClientVariants, officialClientBinaryNames, officialClientDefaultPaths,
  PROFILES, CAPABILITY_MATRIX, BUILD_PRODUCTS, BUILD_RUNTIME_FILES, BUILD_RESOURCE_FILES,
  BUILD_PLUGIN_DIR, BUILD_PLUGIN_FILES,
  PACKAGE_NAMES, packageNameFor, ASSET_PREFIXES, assetPrefixFor, productFileBaseFor,
  getBuildProduct, capabilityValue, applyBuildVersion, validateBuildInputs, validateStagedBuild,
  applyWorkBuddyTarget, getProfile, listProfiles, currentAppName, profileDataDir, sharedDataDir,
  resolveWorkBuddyAuthFile,
};
