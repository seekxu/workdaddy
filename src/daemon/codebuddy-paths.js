// ===== CodeDaddy 会话正文落点 =====
// 正文有两个落点：
//   1. 新版 <dataRoot>/projects/<cwd 编码>/<id>.jsonl：与 WorkDaddy 同构，
//      SESSION_SEARCH 默认的 projects 扫描即可命中；
//   2. 旧版 per-account 历史树 <historyRoot>/<owner>/CodeBuddyIDE/<owner>/
//      history/<cwd md5>/<id>/：index.json + messages/*.json。
// 默认扫描只认 projects，所以旧树里的会话始终只索引到标题，正文永远搜不到。
// 这里按会话 id 直接遍历历史树定位目录（不做 cwd 编码，不复制 codebuddy-files
// 的规则，也不在多账号目录间猜测归属）。
const CODEBUDDY_HISTORY_SCAN_TTL_MS = 60 * 1000;
const CODEBUDDY_TRANSCRIPT_FILES_MAX = 400;
let codeBuddyHistoryIndex = { at: 0, value: null };
function codeBuddySubdirectories(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()); }
  catch (_) { return []; }
}
// 目录名不一定是 uid（实测还有 default/CodeBuddyIDE/<cwd 的 base64>/history），
// 所以只做「任意 owner → 任意 CodeBuddyIDE 子目录 → history」的结构遍历。
function codeBuddyHistoryRoots() {
  const roots = [];
  if (!PROFILE.historyRoot) return roots;
  for (const owner of codeBuddySubdirectories(PROFILE.historyRoot)) {
    if (!/^[-A-Za-z0-9_]{1,200}$/.test(owner.name)) continue;
    for (const ide of codeBuddySubdirectories(path.join(PROFILE.historyRoot, owner.name, 'CodeBuddyIDE'))) {
      roots.push({ owner: owner.name, history: path.join(PROFILE.historyRoot, owner.name, 'CodeBuddyIDE', ide.name, 'history') });
    }
  }
  return roots;
}
// id -> [{owner, dir}]；默认节流复用 60 秒内的扫描结果，避免自动查找重复同步遍历；
// force 用于恢复/迁移后立即重扫，不吃 TTL。
function refreshCodeBuddySessionIndex(options) {
  const force = !!(options && options.force);
  if (!force && codeBuddyHistoryIndex.value &&
      Date.now() - codeBuddyHistoryIndex.at <= CODEBUDDY_HISTORY_SCAN_TTL_MS) {
    return codeBuddyHistoryIndex.value;
  }
  const index = new Map();
  for (const { owner, history } of codeBuddyHistoryRoots()) {
    for (const workspace of codeBuddySubdirectories(history)) {
      const base = path.join(history, workspace.name);
      for (const session of codeBuddySubdirectories(base)) {
        if (!isValidSessionId(session.name)) continue;
        const dir = path.join(base, session.name);
        const list = index.get(session.name);
        if (list) { if (!list.some(item => item.dir === dir)) list.push({ owner, dir }); }
        else index.set(session.name, [{ owner, dir }]);
      }
    }
  }
  codeBuddyHistoryIndex = { at: Date.now(), value: index };
  return codeBuddyHistoryIndex.value;
}
function codeBuddySessionDirectories(sessionId, refresh) {
  const stale = !codeBuddyHistoryIndex.value ||
      Date.now() - codeBuddyHistoryIndex.at > CODEBUDDY_HISTORY_SCAN_TTL_MS;
  if (refresh || stale) refreshCodeBuddySessionIndex({ force: true });
  return codeBuddyHistoryIndex.value.get(String(sessionId)) || [];
}
function codeBuddySessionTranscriptFiles(sessionId) {
  const files = [];
  for (const entry of codeBuddySessionDirectories(sessionId)) {
    let names = [];
    try { names = fs.readdirSync(entry.dir).sort(); } catch (_) { continue; }
    for (const name of names) {
      if (files.length >= CODEBUDDY_TRANSCRIPT_FILES_MAX) break;
      const full = path.join(entry.dir, name);
      let stat;
      try { stat = fs.lstatSync(full); } catch (_) { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isFile() && /\.json$/i.test(name)) { files.push(full); continue; }
      if (stat.isDirectory() && name === 'messages') {
        let inner = [];
        try { inner = fs.readdirSync(full).sort(); } catch (_) { continue; }
        for (const message of inner) {
          if (files.length >= CODEBUDDY_TRANSCRIPT_FILES_MAX) break;
          if (/\.json$/i.test(message)) files.push(path.join(full, message));
        }
      }
    }
  }
  return files;
}

// 本地跨账号会话检索：独立索引库，绝不写入官方 sessions.db。
// listSessions 只读取未删除、非后台自动化会话的元数据；正文由索引器按需读取 JSONL。
// 只有 CodeDaddy 额外注入旧历史树的正文定位；WorkDaddy 完全不传这两个参数，
// 默认 dataRoot/projects 行为保持不变。
const SESSION_SEARCH = createSessionSearch({
  dbPath: path.join(DATA_DIR, 'session-search.db'),
  dataRoot: PROFILE.dataRoot,
  ...(PROFILE.kind === 'codebuddy' ? { resolveTranscriptFiles: (sessionId) => codeBuddySessionTranscriptFiles(sessionId) } : {}),
  listSessions: () => sqliteQuery(
    'SELECT id, user_id, title, custom_title, cwd, updated_at, last_activity_at ' +
    'FROM sessions WHERE deleted_at IS NULL AND COALESCE(is_background_automation, 0) = 0 ' +
    'ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC;'
  ),
  log,
});

// CN and international CodeBuddy share the history tree, but their WorkDaddy
// account stores are profile-specific. Exclude owners known to the sibling
// profile so local Token statistics do not mix the two clients. Unknown owners
// stay eligible because they may be deleted or left by an older installation
// of the active profile.
function codeBuddyProfileOwnerIds(profileId) {
  try {
    const accountsDir = path.join(profileDataDir(getProfile(profileId)), 'accounts');
    return new Set(fs.readdirSync(accountsDir)
      .filter(name => /^[-A-Za-z0-9_]{1,200}\.info$/.test(name))
      .map(name => name.slice(0, -5)));
  } catch (_) {
    return new Set();
  }
}
function codeBuddyForeignOwnerIds() {
  if (PROFILE.kind !== 'codebuddy') return [];
  const sibling = PROFILE.id === 'codebuddy-cn' ? 'codebuddy-intl' :
    PROFILE.id === 'codebuddy-intl' ? 'codebuddy-cn' : '';
  if (!sibling) return [];
  const currentOwners = codeBuddyProfileOwnerIds(PROFILE.id);
  return [...codeBuddyProfileOwnerIds(sibling)].filter(owner => !currentOwners.has(owner));
}
const codeBuddyNative = PROFILE.kind === 'codebuddy' ? createCodeBuddyNative({profile: PROFILE, WebSocketCtor}) : null;
const accountCreditCache = createAccountCreditCache(DATA_DIR);
const primaryAccountStore = createPrimaryAccountStore(DATA_DIR, (uid) => fs.existsSync(accountBackupFile(uid)));
// 版本号：改动 daemon/inject/theme-patches/builtin 资产后递增，launcher 检测到运行中版本不一致会强制用 app 内置代码重启
// 0.6.6：品牌 HelloBuddy→WorkDaddy 期间版本号未递增，旧 HelloBuddy daemon 会被 launcher 误判为"同版本"而不重启，导致旧代码继续注入；递增后强制升级
// 0.6.7：新增「关于」tab（/api/about + __WBS_VERSION__ 注入）；必须递增，否则旧 daemon 不重启、面板看不到关于页
// 0.6.8：关于页精简（只留版本 + GitHub 链接），仓库改为 github.com/seekxu/workdaddy，去掉 logo/原理/平台/运行时
// 1.0.0：正式统一版本号（Info.plist / daemon / dmg 对齐 1.0.0），关于页改单行紧凑布局
// 1.0.1：自动更新（业界标准链路：GitHub Releases API 检查 → dmg 下载+SHA256 校验 → 辅助脚本替换 → relaunch）
// 1.0.2：代码块容器 /.cb-markdown-pre-container 毛玻璃 + chat widget 容器毛玻璃 + 表头半透明（theme-patches patch-77/78）
// 1.0.3：欢迎页隐藏暂存提示词按钮（inject isWelcomePage）；chat widget 预览 iframe 背景透明（patch-80 + inject 同源注入兜底）；
//       默认主题改为「WorkBuddy 默认主题」（首次初始化/面板回退不再指向 nebula）
// 1.0.4：macOS dmg 打包修复（launcher 可执行位）
// 1.0.5：修复自动更新「缺少解包后的新应用」——下载阶段只落 .dmg 从未解包，
//       applyUpdate 现改为在安装前调用 extractAppFromDmg 解出 WorkDaddy.app（幂等），
//       解包函数亦增强（清理残留挂载点、只读挂载、校验 dmg 内存在 WorkDaddy.app）
// 1.0.5（修复版打包）：修复 Windows 自动更新三大卡死根因，让「更新已启动，WorkDaddy 即将重启」
//     到真正更新完成：
//     ① daemon spawn powershell 曾被 detached:true + stdio:'ignore' 拉起，PowerShell 5.1（console 程序）
//       在 detached（无控制台）下宿主静默退出、-File 脚本从不执行 → apply.log 永不生成、替换永不发生；
//     ② 即便去掉 detached，Node 在 Windows 上给子进程套的 Job Object 会在 daemon 退出时（KILL_ON_JOB_CLOSE）
//       连带杀死 powershell，替换中断在「停止 watchdog」一步；
//     ③ 发布包内曾混入非 ASCII 文件名（安装失败自主解决提示词.txt），Windows .NET Expand-Archive 解压时
//       文件名解码成非法字符直接抛「路径中具有非法字符」→ 备份/替换/回滚全部失效。
//     修复：更新脚本改由 wscript.exe（GUI 子系统）+ apply-update.vbs 中介经 ShellExecute 启动独立进程树，
//     daemon 随即自我退出释放文件锁；apply-update.ps1 对 watchdog 与端口进程一律按 PID 精确结束，
//     避免连坐自身；打包脚本 build-win-zip.sh 增加非 ASCII 文件名守护，杜绝中文/特殊字符条目进入安装包。
//     另：daemon 单实例锁、启动竞态修复、注入结果校验与本地诊断快照；
//       修复跨平台自动更新并展示按到期时间拆分的积分明细
// 1.0.7：兼容无全局 WebSocket 的 Node 18/20，使用内置 ws 建立 CDP
// 1.0.8：Windows 数据目录锁文件遇到权限/残留 ACL 时，降级到用户临时目录锁，避免 daemon 未捕获退出
// 历史：去除 launchd 重定向造成的重复日志，并记录 launcher 选择的 Node 运行时
// 1.0.9：诊断快照中的常见 token 字段脱敏
// 1.0.10：daemon.log 按 10 MB 滚动保留最近 3 份，避免长期运行无限增长
// 1.0.11：「登录新账号」新增「无感登录」（OAuth state 轮询采集，流程同 workbuddy-switch），
//         不退出 WorkBuddy 即可把新账号入库；/api/open-url 供系统浏览器打开授权页
// 1.0.12：修复旧 daemon 与新版使用同一 build 标识导致启动器复用旧内存代码；
//         账号切换始终使用 JSON 替换 + CDP 刷新，不退出 WorkBuddy
// 1.0.13：Windows 安装/更新释放 launcher.cmd 文件锁；延长 CDP 启动等待；
//         补充便携版 WorkBuddy 路径探测，并在重启后恢复主窗口
// 1.0.14：自动更新使用独立尝试记录、严格脚本退出码、安装后 daemon 校验；
//         macOS 不再把更新目标硬编码为 /Applications/WorkDaddy.app
// 1.0.15：会话/空间自动复制规则，切换账号后异步幂等复制并提供进度状态
// 1.0.16：全局会话 lineage、迁移/删除清理、快速切换复制队列与任务组只读
// 1.0.17：会话摘要去重统计与本地模型备份/启用管理
// 1.0.18：模型页展示脱敏详情，支持官方/本地模型批量操作及本地备份复制/编辑
// 1.0.19：官方模型批量删除、模型卡片稳定布局与固定 650px 面板
// 1.0.20：模型卡片悬浮操作、官方连通测试、完整长度脱敏 API Key
// 1.0.21：模型页改为当前/备选模型列表风格，去除刷新入口并优化字段排版
// 1.0.15：新增「免打扰」模块（增强页）：基于 WorkBuddy 官方 sandbox 配置通道的 5 个开关，
//        写入 ~/.workbuddy/settings.json 的 sandbox 域（excludedCommands/extraAllowWrite/
//        批量删除阈值/删除保护）+ 弹窗自动点允许兜底（含审计）。
// 1.0.16：修复免打扰「自动点允许」在 WorkBuddy AI 端无效：AI 拦截卡选项按钮带序号前缀
//        （「1允许」「2本次会话内始终允许」）导致 once 匹配落空；文件/敏感路径拦截文案
//        （「检测到受保护文件修改」等）不含旧关键词表导致语境校验失败。改为按钮文本
//        规范化 + 加入「允许+拒绝」决策组结构化语境（自动排除积分/资费确认弹窗，绝不
//        自动扣费），并在禁用按钮/点击异常处加护栏，避免误触与渲染进程异常。
// 1.0.17：Windows 退出失败时对剩余 PID 请求一次提权 taskkill；HTTP 异步响应增加幂等保护，避免重复写 headers。
// 1.0.18：Windows 更新包缺少 apply-update.vbs 时，在可写更新目录生成运行时桥接，避免更新直接失败。
// 1.0.19：更新缓存按 daemon/应用版本校验后再复用；补强 Windows 客户端路径探测。
// 1.0.20：修复标准工作区被误判为任务会话；复制文件时跳过源目录到自身子目录的无效操作。
// 1.0.21：按个人中心四类资源查询积分；合并同一赠送包的多条额度记录。
// 1.0.22：对齐 WorkBuddy v2 全量资源接口，避免 PackageCodes 白名单漏掉赠送/付费额度。
// 1.0.23：手动注入确认组件已挂载；注入失败不再让 Windows launcher 假报成功。
// 1.0.24：下载尚未收到数据时隐藏 0 B/s 和未知剩余时间文案。
// 1.0.9：WorkBuddy / WorkBuddy AI profile 隔离；修复 Windows launcher 的本地端口探测、
//        AI 端 CDP 误连国内端、watchdog 路径和退出确认问题。
// 1.0.13：下载使用唯一临时文件并在校验通过后原子替换，防止并发更新造成 ENOENT。
// 1.0.25：会话删除仅作用于数据库匹配记录，并在清理失败时保留可重试的数据库记录。
// 1.0.26：Windows launcher/logout 取消脚本提权与镜像名结束，只操作同安装目录的已验证 PID。
// 1.0.27：会话数据库查询在原生 SQLite 与 CLI fallback 上统一使用绑定参数。
// 1.0.28：诊断遥测和完整渲染器日志改为显式 opt-in，移除输入框内容调试落盘，
//         并修正文档与打包排障提示中的网络、隐私和用户同意边界。
// 1.0.25：持续会话模块（会话异常中断 Auto-Continue）：写入 app-config.customPrompt 指令块 + 开关状态 API。
// 1.0.31：launcher 注入请求支持后台重试；daemon 复用同一轮手动注入，避免 renderer 未就绪时报假错。
// 1.0.39：暂存队列按稳定 item id 识别，避免普通提示词被误判；异步清空增加输入内容守卫。
// 1.0.40：关于页诊断开关简化、备选模型改名后按新名称重分组、自动复制规则触发修复。
// 1.0.41：workspace 自动复制键保留 Windows 原始路径大小写，与 macOS 行为一致。
// 1.0.43：企业账号积分查询（对齐官方 AuthProductCoordinator.getAccountUsage 分流）：
//         enterpriseId 非空（或 type ∈ {ultimate, exclusive}）→ 调 get-enterprise-user-usage
//         （带 X-Enterprise-Id/X-Tenant-Id），limitNum===-1 显示「不限量」，否则剩余=limitNum-credit；
//         老备份缺 enterpriseId 时从 /console/accounts 补拉一次；个人账号路径不变。
// 1.0.46：Windows 持续扫描仍有消息文件但 cwd 被删除的会话工作目录；只创建
//         数据库已有记录且能在 WorkBuddy 数据目录中找到会话载荷的目录，不改数据库和消息文件。
// 1.0.47：自动复制按 lineage 成员做第二重幂等校验，映射丢失时复用已有目标会话。
// 1.0.48：Windows 自动更新优先静默安装同 profile Setup.exe，旧 ZIP 作为兼容回退。
// 1.0.49：主题 CDP 应用增加异常回读/重试，失败主题不再覆盖已保存主题。
// 1.0.18：主题应用在页面刷新/切换期间自动重连 CDP，并补充失败诊断。
// 1.1.0：Windows launcher 固定传递 profile UI 端口；显式端口冲突时不再递增到相邻 profile。
// 1.1.2：当前登录账号通过官方请求用量接口增量同步；SQLite 按账号持久化，并为所有账号回显今日用量缓存。
// 1.1.3：账号面板稳定置顶当前登录账号。
// 1.1.5：区分“当天已同步但用量为零”和“从未同步”，已同步零用量显示 0.00。
// 1.1.6：今日用量标签复用积分 AI 图标，并统一展示文案。
// 1.1.7：Windows 启动可靠性、profile 隔离 UI 端口、原子配置写入和 CIM 竞态修复。
// 1.1.8：签到只接受明确成功响应并写入 SQLite；悬浮球释放时增加阻尼回弹。
// 1.1.9：签到请求进行中仍立即展示已确认的今日签到标记。
// 1.1.10：账号支持选择性导出；会话和快捷短语支持强制密码加密导入导出。
// 1.1.11：会话导入成功后通过 CDP 刷新 WorkBuddy 窗口，使新会话立即载入。
// 1.1.12：VPC/便携版可通过用户数据目录配置 WorkBuddy 路径与版本。
// 1.1.14：Windows 安装器依赖改为仅在 Windows 更新分支加载，避免 macOS daemon 启动失败。
// 1.1.15：新版 WorkBuddy 按 DOM/队列能力适配，不再把新版布局等同于 AI profile。
// 1.1.16：元素检查器改为 WorkDaddy 插件内弹窗，支持 DOM 树、悬停高亮和重叠元素浏览，不再提供独立页面。
// 1.1.24：6 号官方壁纸替换为新默认图；消息导航与机器人瞳孔改为悬浮毛玻璃。
// 1.1.25：内置官方壁纸更新时刷新数据目录旧副本；新 profile 默认启用 WorkDaddy 壁纸主题。
// 1.1.26：daemon 启动 30 秒后补签，并将全账号签到兜底周期缩短为 1 小时。
// 1.1.27：修复 Windows 原生启动路径发现、旧托管 Node 升级和首次会话播种失败；补充脱敏启动诊断与匿名安装 ID。
// 1.1.28：Windows 安装向导支持选择并锁定 WorkBuddy 客户端，企业版使用进程级环境变量 CDP。
// 1.1.28：修复首次会话播种的 profile 目录缺失，以及 native lifecycle helper 误计自身进程。
// 1.1.29：自动复制会话按 lineage 内最新消息文件做双向全成员同步，避免跨账号往返后历史分叉。
// 1.1.30：会话页支持独立的全量自动复制覆盖开关，新会话在切换账号时自动进入幂等复制计划。
// 1.1.30：新增「今日活跃」查询接口（成长中心热力墙 is_active），复用签到 Bearer 鉴权与 profile 归属域名。
// 1.1.31：支持用备份账号 token 独立创建 cloud conversation 并发送最小 prompt，不切换当前登录账号。
// 1.1.32：主题页支持独立调节背景毛玻璃模糊程度。
// 1.1.33：按账号和 lineage 折叠历史重复会话，避免全量自动复制后两账号计数分叉。
// 1.1.34：签到前惰性刷新 access token，并按日使用 refresh token 保活所有备份账号。
// 1.1.35：认证解析优先官方固定 auth 文件（消除多 lastLogin 残留的切换歧义）；积分接口
//         401 归类为「登录身份过期」并返回结构化 401；语言选择器移入「关于」页。
// 1.1.37：修复 legacy 账号切换失败——无文件记录的旧账号无条件写回官方固定登录文件，
//         固定文件名（workbuddy-desktop.info）跨认证通道可交替覆盖，个性化文件名保留通道校验。
// 1.1.38：备份扫描禁止历史存档覆盖有效备份（s 身份过期事故根源）。
// 1.1.39：账号脱敏状态按 profile 持久化；WorkDaddy 触发页面重载后在主执行上下文创建时提前注入。
// 1.1.40：跨账号重载跟随新主 frame，并在会话自动复制占用事件循环前等待组件实际挂载。
// 1.1.41：后台会话自动复制在文件边界让出 I/O；账号重载期间暂停复制，优先完成组件挂载。
// 1.1.42：删除账号时同步清理旧版 HelloBuddy 迁移源，避免重启后账号备份复活。
// 1.1.43：更新缓存只保存发布信息，每次按当前 daemon 版本重新判断，避免同版本重复提示。
// 1.1.45：导出使用 gzip + AES-GCM v3，导入兼容 v2；页面刷新失败不阻塞导入响应。
// 1.1.46：删除会话按 lineage 级联删除其他账号的同源副本（DB+消息文件+复制规则），
//         修复「删除某账号会话后切走再切回，auto-copy 把副本复制回来导致会话复活」。
// 1.1.47：会话导入返回逐条失败原因，导入结果停留在弹窗供用户查看。
// 1.1.48：会话导入不再自动刷新页面，结果弹窗曾提供手动刷新入口。
// 1.1.49：会话导入完成后完全不刷新页面，只展示导入结果并由用户关闭弹窗。
// 1.1.50：新增 /api/cdp-click 真实鼠标点击（CDP Input.dispatchMouseEvent）——官方侧栏/确认
//         类 UI 拒绝 isTrusted=false 的 click()，仅原生输入可触发；供自动批准等链路使用。
// 1.1.51：Rule1/Auto-Continue 完成标记由零宽字符改为 Markdown 引用定义 [wbs-reply-done]: #
//         （零宽会被官方存储链路转义成字面 \u200b 显形）；inject 完成检测同步兼容。
// 1.1.52：新增声明式自动化任务中心、任务执行器和 DOM/HTTP 基础能力路由。
// 1.1.53：自动化复用内部 DOM 检查器，补齐可执行能力协议并扩宽面板与接口说明。
// 1.1.54：修复接口协议弹窗宽度被通用样式覆盖，并补全 agent 使用的纯文本协议参考。
// 1.1.55：自动化协议落盘到 profile 持久目录；新增受校验的 Agent 任务收件箱和示例任务创建入口。
// 1.1.56：欢迎页 Agent 输入检测忽略 Slate 占位节点；自动化拾取器与私有 debug 拾取器完全隔离。
// 1.1.57：自动化 DOM 能力支持开放 Shadow DOM；新增逐步骤运行日志和任务编辑弹窗。
// 1.1.58：自动化页面加载和账号切换统一为 pageReady 生命周期触发。
// 1.1.59：自动化日志支持按任务清除已结束运行记录。
// 1.1.60：账号循环支持真实切换账号并在结束后恢复原账号。
// 1.1.61：自动化发送复用官方发送按钮链路，避免仅输入未提交。
// 1.1.62：自动化任务运行中显示停止按钮并可中断等待回复。
// 1.1.63：快捷短语/自动化发送优先命中新版官方 cr-send-button，避免输入后未提交。
// 1.1.64：发送按钮定位的国际化选择器与 daemon 保持一致，避免源码检查误判。
// 1.1.65：自动化会话发送前确保进入新版 WorkBuddy 新建任务页。
// 1.1.66：新版侧栏 tab 共用 conversation-list-tab-button-box，改用文字确认新建任务。
// 1.1.67：项目页存在普通 composer 时仍强制定位并点击新建任务 tab。
// 1.2.17：会话完成后的积分段轮换建议：刷新当前账号，候选账号只读内存缓存。
// 1.2.18：Token 统计支持账号、模型、预设时间和日期范围筛选，诊断信息折叠展示。
// 1.2.19：Token 历史统计落盘缓存，今日记录按文件变化增量更新。
// 1.2.20：Token 查询收紧至 90 天，搜索使用固定尺寸蒙层并统一紧凑数字格式。
// 1.2.21：Token 扫描从 sessions 表恢复日志账号归属并重建旧缓存，修复按账号筛选为空。
// 1.2.22：Token 缓存改为日期/账号/模型聚合结果，打开面板时复用缓存并仅增量读取今日变更文件。
// 1.2.23：临时支持会话完成后强制弹出账号切换提示，供交互验收。
// 1.2.24：账号轮换恢复真实积分段消耗检测，仅推荐缓存中到期时间最近的可用账号。
// 1.2.25：首页弹窗任务补齐成长/活动入口，并按 renderer 页面身份修复重连后的 pageReady 触发。
// 1.2.26：无效账号备份不再显示可点击的切换按钮，导入路径拒绝写入无效认证数据。
// 1.2.27：CodeBuddy 原生会话丢失时，在安全存储恢复后自动从已确认备份恢复，退出登录保留显式抑制标记。
// 1.2.28：Windows 更新安装器启动幂等，避免下载完成后的按钮竞态重复拉起 Setup.exe。
// 1.2.43：自动化支持从 GitHub/Gitee 发现、缓存、去重并导入公开任务；签到不再作为内置任务安装。
// 1.2.44：会话复制不再拆分重复血缘，缺失登记时认领已有副本；会话页显示可恢复进度，用量统计弹窗改版。
// 1.2.45：自动化协议 V2 增加通用运行上下文、TTL/UUID/数值能力；账号页增加每日任务三环进度。
// 1.2.46：成长计划跟随官网 V2 任务与 Buddy 解锁状态，避免旧任务和旅行状态误导。
// 1.2.47：成长圆环悬浮时刷新单账号，展示刷新状态、连续登录奖励档位与剩余天数。
// 1.2.48：成长状态改为任务进度环与旅行状态点，并补充盲盒、抽奖可用次数。
// 1.2.49：成长状态改为猫咪液位徽章，旅行中展示实时归来倒计时。
// 1.2.50：成长悬浮层增加任务明细，猫咪图标校正方向并支持悬浮层内停留。
// 1.2.51：任务明细补充做法、截止与奖励，识别待领取礼物和补登卡，并合并连续登录控件。
// 1.2.52：成长任务支持在悬浮层内直接接取，并在完成后同步最新任务状态。
// 1.2.55：成长弹窗支持开启盲盒与抽奖并提示奖励，收敛成长/用量统计 primary 色使用。
// 1.2.56：成长任务补齐说明与标签、已领取折叠、Buddy 派出，并把用量柱状图改为面积折线图。
// 1.2.102：新建任务挂载会话后按会话控制器确认模型，不再误用新建任务偏好校验。
// 1.2.103：发送按钮点击后由回执阶段重试确认正式会话模型，避开新建任务挂载竞态。
// 1.2.104：同步会话时跳过本机 modify_backup，避免无用途的回滚副本拖慢切号。
// 1.2.105：自动同步移除重复大小预扫描，并区分已检查字节与实际写入字节。
// 1.2.106：普通切号不再等待注入确认；自动同步使用有限并发并实时报告写入字节。
// 1.2.107：自动同步对未变化会话使用持久化轻量指纹，跳过重复快照扫描。
// 1.2.108：自动同步热路径改用固定路径标记与源/目标数据库版本，避免重复枚举项目目录。
// 1.2.109：暂停持久化指纹快路径，恢复完整会话比较，避免旧映射误判。
// 1.2.110：并发自动同步按会话独立汇总实际写入字节，避免统计竞态漏计。
// 1.2.112：自动化发送支持新版 textarea 输入框，并只聚焦当前可见的输入区。
// 1.2.114：自动同步命中稳定行版本与文件元数据指纹时直接跳过完整快照扫描。
// 1.2.115：自动同步未变化快路径只比较源/目标会话行修订号，避免逐会话遍历全部项目目录。
// 1.2.116：会话同步写入前只检查本次源/目标会话，避免无关忙会话拦截同步。
// 1.2.117：新用户首次初始化默认使用浅色主题，已有主题设置保持不变。
// 1.2.118：多账号自动同步避免重复写入元数据，并兼容跨账号 lineage 的稳定 revision。
// 1.2.119：无变化同步规划不再等待 renderer 注入，只有实际复制时才等待就绪。
// 1.2.122：首次复制到没有物理副本的账号使用同步快照路径，避免异步文件校验链路拖慢全量初始化。
// 1.2.123：自动复制映射保存目标数据库实际 revision，避免未变化会话反复进入完整快照校验。
// 1.2.124：启动时批量校准旧目标 revision，避免历史映射让未变化会话重复进入规划。
// 1.2.128：5.6 会话同步对瞬态冲突进行延迟重读，避免一次投影抖动生成 branchCopy 重复会话。
// 1.2.129：自动同步跳过会话内符号链接；归档导入允许配置的数据根是目录链接。
// 1.2.130：自动化等待按本轮会话回执绑定消息；空消息会话复制失败不阻断自动化切号。
// 1.2.131：WorkBuddy 5.6 乐观 user 消息换正式 ID 时按稳定 requestId 继续等待。
// 1.2.140：稳定映射自动清理历史生命周期脏标记，避免无变化切换进入同步 worker。
// 1.2.141：已建立 dirty baseline 后忽略历史 lineage revision 漂移，并确认官方会话导航结果。
// 1.2.142：忽略激活引起的会话生命周期漂移，拒绝切号后的旧脏通知，并按目标账号恢复同步状态。
// 1.2.143：内容相同的激活会话刷新映射并清除旧脏标记；缺失映射时复用已有目标会话，避免重复创建。
// 1.2.144：删除会话允许一次处理超过 100 个 ID；其他批量接口仍保留原有上限。
// 1.2.147：忽略会话激活日志的 session-meta 记录，避免反向切换误报导入；刷新指纹缓存版本。
// 1.2.145：识别仅 updated_at 的激活漂移，清除无变更脏标记；无结果任务不再弹同步进度窗口。
// 1.2.126：5.6 加密账号改为密文原样备份、内存解密；导入兼容明文 token，
//          刷新结果不把解密后的 token 写回加密备份。
// 1.2.188：关闭主题接管时跟随 WorkBuddy AI 的原生 agent-ui-theme，避免旧快照覆盖官方浅色/深色选择。
// 1.2.189：毛玻璃底色等待移至 daemon，避免后台页面定时器节流拖延开关和壁纸加载。
// 1.2.191：CodeDaddy 共用完整面板，通过本机 CDP 适配通信、原生登录态和会话缓存。
// 1.2.10：合并会话、用量、启动器及 CodeBuddy IDE 注入重试与积分刷新修复。
// 1.2.11：IDE workbench 共用完整面板后修正浮层确认探针（认 .wbs-root）；
//         原生账号菜单去重样式移入完整面板注入路径，修复"多个头像"回归。
// 1.2.11：手动同步（copy/migrate）当前账号后 Page.reload IDE workbench——
//         扩展宿主 indexCache（TTL 5min）不因外部写 index.json 失效，侧边栏
//         此前要等缓存过期或重启才显示同步的会话。
// 1.2.11：账号切换刷新只依赖页面重载与同步完成后的列表刷新，避免官方列表重复合并。
// 1.2.13：CodeDaddy 用量统计改为扫描官方历史树（含客户端已删除与无登记的会话，
//         按拥有目录归属账号），弹窗增加刷新按钮，修复部分日期 Token 记为 0；
//         Token 统计复用 15s 内的枚举结果并跳过无变化缓存重写，积分历史同步
//         改为节流落盘（任务结束前强制写一次）。
// 1.2.14：隐藏 WorkBuddy 后台定时任务、收紧会话删除锁，并在账号切换时重建 renderer 首屏 accountSnapshot。
// 1.2.14：自动化发送点击触发页面重渲染时，忽略已执行点击返回的 Promise was collected，
//         继续等待本轮会话回执，避免把已发送消息误报为失败。
// 1.2.15：补充侧栏会话变化检测，保留多账号同步资格，避免旧会话漏同步及首个目标消费更新标记。
// 1.2.16：首页弹窗清理任务跨页面重跑时复用任务级 toast，避免重复点击新建任务堆叠相同提示。
// 1.2.17：模型限流记录在守护进程侧跨账号去重，避免同步会话的历史 429 重复归属。
// 1.2.18：检测客户端更新后丢失 CDP，并提供安全退出后的一键恢复入口。
// 1.2.18：自动化 session.create 可选 cwd（绝对路径）/ workspace（侧栏工作区名）指定新会话
//         工作目录；工作区不存在或绑定校验不通过时拒绝发送，不退回默认目录。
// 1.2.20：CodeBuddy 原生安全存储不可用时保护已有加密会话，并给出钥匙串/密钥环修复提示。
// 1.2.30：/api/status 的客户端运行状态改为后台定时刷新 + 请求直读缓存。Windows 上
//         safeClientRunning() 会冷启 PowerShell 做 CIM 进程枚举（实测 2.4-6.7s），
//         在请求线程里执行会把状态接口拖到远超 launcher HTTP 发现预算的程度，温启动
//         时 launcher 发现不到已在监听的 daemon，误选备用 UI 端口后失败退出。
//         launcher 的 httpGet 预算同步对齐到 HTTP_GET_TIMEOUT_MS；Windows app.asar
//         页面归属与 CDP 目标等待窗口也同步修复。
// 1.2.35：账号页合并加密备份 token 刷新后的有效期快照，并按自然日限制成功刷新一次。
// 1.2.37：新版账号个性化设置支持确认复制、备份及 CDP 刷新，兼容旧版全局目录。
// 1.2.38：防止 --probe-client-running 探测进程再次派生探测进程；监控仅由持有单实例锁的 daemon 启动。
// 1.2.39：限制 macOS pgrep 探针和父进程等待时间，避免系统过载时探针长期堆积。
// 1.2.40：周期性客户端运行探测改用 tasklist 轻量存在性检查（不经 WMI），CIM 进程查询加 -Filter 服务端过滤，刷新间隔 5s→15s（可用 WORKDADDY_CLIENT_REFRESH_MS 覆盖）；完整 CIM 验证仅保留给用户主动操作。
// 1.2.41：会话工作目录巡检跳过已失效的卷，同一卷根只提示一次，卷恢复后自动继续修复。
// 1.2.42：账号设置支持共享身份与记忆，切换时同步最新档案并保留覆盖前备份。
// 1.2.44：精简来源选择文字，明确共享范围仅限身份与本地记忆。
// 1.2.45：同步功能统一使用 WorkBuddy 的「个性化」名称。
// 1.2.43：共享身份提示使用全局说明浮层，来源列出未设置账号并简化文案。
// 1.2.46：合入失效卷上的会话目录修复保护，避免后台反复尝试创建目录。
// 1.2.47：CodeBuddy 主题页支持切换官方浅色/深色外观。
// 1.2.48：支持本地文件夹原图随机轮换壁纸，切换时复用主题并释放旧图资源。
// 1.2.49：换号刷新回退清除旧账号快照；Windows AI 支持持久化软件渲染兼容设置。
// 1.2.53：账号明文模式避开 WorkBuddy 已脱敏占位值；官方定时任务副本按最近编辑清理。
// 1.2.54：手机号栏保留 WorkBuddy 官方脱敏手机号，不再误显示 UIN。
// 1.2.55：官方昵称已脱敏时，账号名称跟随手机号来源，避免 UIN/手机号混用。
// 1.2.56：从已验证的 access-token preferred_username 恢复官方脱敏手机号。
// 1.2.57：CodeBuddy CN 成长计划跳转到可操作的 WorkBuddy 成长中心。
// 1.2.58：官方定时任务按历史关联双向同步修改，保持已保存账号一致。
// 1.2.59：Windows 两端启动分别固定官方更新源、配置目录和临时缓存，避免串端更新。
// 1.2.60：自定义安装的 CDP 目标绑定到选定安装目录。
// 1.2.61：合入跟随系统主题，防止异步检测覆盖后续手动选择。
// 1.2.62：手动复制会话到当前账号后刷新官方列表，无需再次切号。
// 1.2.63：跟随系统将浅色恢复视为成功，持续轮询并更新外观基线。
// 1.2.64：CodeBuddy 原生主题支持跟随系统，重连恢复并与手动选择互斥。
// 1.2.65：兼容空会话同步、自定义模型和重定向备份目录，工作目录恢复退避重试。
// 1.2.66：刷新凭据按原信封加密保存，同账号刷新去重，过期账号保留手动切换。
// 1.2.67：Windows 重启 GUI 客户端时不再请求隐藏主窗口，与冷启动保持一致。
// 1.2.69：毛玻璃主题支持视频壁纸（MP4 / WebM），与图片壁纸共用蒙版与背景毛玻璃。
// 1.2.70：视频壁纸层夹在 body 底色与 #root 之间，毛玻璃主题下正常显示画面。
// #507: explicit cleanup of old Windows client temp files, only before a verified cold launch.
// 1.2.81：在共享目标分支加入视频壁纸及失败重试、主题路径边界修复。
// 1.2.85：成长计划连续登录奖励支持在面板内直接领取到对应账号。
// 模型页额度：宿主不下发 freeQuota 时按官方 rate-limit progress 代查。
const DAEMON_VERSION = '1.8.0';
const DAEMON_BUILD_ID = 'release-1.8.0-standalone-app';
// 进程启动时刻：面板重启等待用它和 pid 一起判断「服务确实换了一个进程」。
// 只比版本号会在同版本重建包（版本号不变）时永远判不出结果。
const DAEMON_STARTED_AT = Date.now();
configureAutomationRuntime({version: DAEMON_VERSION, profileId: PROFILE.id, platform: process.platform});
const automationDiscovery = createAutomationDiscovery({
  // Public source metadata is shared; compatibility and installed tasks stay profile-specific.
  dataDir: sharedDataDir(),
  runtime: { version: DAEMON_VERSION, profileId: PROFILE.id, platform: process.platform },
});
const automationLikes = createAutomationLikesClient({
  endpoint: process.env.WORKDADDY_AUTOMATION_LIKES_ENDPOINT || '',
  getActorId: persistentInstallationId,
});
const HOST = '127.0.0.1';
// 平台分支开关。上游历史代码把「非 Windows」一律当 macOS，Linux 适配时拆成
// IS_MAC / IS_LINUX 两个显式常量，避免 Linux 走进 /Applications、osascript 等分支。
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
// Windows 安装目录（install.ps1 铺、launcher 用、更新替换目标），对应 macOS 的 /Applications/WorkDaddy.app
const WORKDADDY_INSTALL_NAME = PROFILE.appName || (PROFILE.id === 'workbuddy-ai' ? 'WorkDaddy AI' : 'WorkDaddy');
const sessionExportJobs = createSessionExportJobs({
  prepare: prepareSessionExport,
  directory: () => path.join(process.env.WBSWITCH_LAUNCH_HOME || os.homedir(), 'Downloads', WORKDADDY_INSTALL_NAME),
  brand: WORKDADDY_INSTALL_NAME,
});
const WORKDADDY_DIR_WIN = process.env.WBSWITCH_APP_DIR || path.resolve(__dirname, '..');
// 便携标记文件名跟随产品（CodeDaddy.portable / CodeDaddyCN.portable / WorkDaddyAI.portable）。
// 旧包只有 WorkDaddy.portable，保留兼容，避免升级后的旧目录被判成安装版。
const PORTABLE_MARKER_NAMES = [...new Set([(PROFILE.fileBase || 'WorkDaddy') + '.portable', 'WorkDaddy.portable'])];
const IS_PORTABLE_WIN = IS_WIN && PORTABLE_MARKER_NAMES.some((name) => {
  try { return fs.existsSync(path.join(WORKDADDY_DIR_WIN, name)); } catch (_) { return false; }
});
const UI_PORT_BASE = parseInt(process.env.WBSWITCH_PORT || String(profileUiPortCandidates(PROFILE.id)[0]), 10);
const ALLOW_UI_PORT_FALLBACK = !process.env.WBSWITCH_PORT;
let ACTUAL_PORT = UI_PORT_BASE; // 实际监听端口（可能回退到当前 profile 的备用端口）
const UI_PORT_FILE = path.join(DATA_DIR, 'ui-port.json');
const API_TOKEN_FILE = path.join(DATA_DIR, '.api-token');
const DIAGNOSTICS_FILE = path.join(DATA_DIR, 'diagnostics-latest.json');
// 独立面板访问票据：/panel 内嵌完整 API token，任何本机进程直接打开都能拿到；
// 用票据把入口限定为启动器带过来的导航。票据落在数据目录（0600），面板刷新与
// 守护进程重启后仍可用；文件不可写时退回仅 Host 校验，避免把用户锁在面板外。
const PANEL_TICKET_FILE = path.join(DATA_DIR, '.panel-ticket');
function loadPanelTicket() {
  const valid = (value) => /^[a-f0-9]{64}$/i.test(String(value || '').trim());
  try {
    const current = fs.readFileSync(PANEL_TICKET_FILE, 'utf8').trim();
    if (valid(current)) return current;
  } catch (_) {}
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(PANEL_TICKET_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(PANEL_TICKET_FILE, 0o600); } catch (_) {}
    return generated;
  } catch (_) {}
  try {
    const current = fs.readFileSync(PANEL_TICKET_FILE, 'utf8').trim();
    if (valid(current)) return current;
  } catch (_) {}
  // 文件存在但内容损坏：覆盖成新票据，避免一次坏文件让面板永久不可用。
  try {
    fs.writeFileSync(PANEL_TICKET_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(PANEL_TICKET_FILE, 0o600); } catch (_) {}
    return generated;
  } catch (_) {}
  return '';
}
const PANEL_TICKET = loadPanelTicket();
function panelTicketMatches(value) {
  if (!PANEL_TICKET) return true;
  const expected = Buffer.from(PANEL_TICKET, 'utf8');
  const actual = Buffer.from(String(value || ''), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
const BACKGROUND_BLUR_FILE = path.join(DATA_DIR, 'background-blur.json');
const themeTextShadow = require('./theme-text-shadow.js').createThemeTextShadow(path.join(DATA_DIR, 'theme-text-shadow.json'));
const MAX_BACKGROUND_BLUR_PX = 32;
const CREDIT_USAGE_DB_FILE = path.join(DATA_DIR, 'credit-usage.db');
const CREDIT_USAGE_STORE = createCreditUsageStore({ dbPath: CREDIT_USAGE_DB_FILE, profileId: PROFILE.id });
const creditHistorySync = createCreditHistorySync({
  cacheFile: path.join(DATA_DIR, 'credit-stats-cache.json'),
  // 每个账号的 token 签发域可能不同（workbuddy.cn 新链 / codebuddy.cn 旧链）：
  // 按 token 选同域 API host，避免拿错域名被网关统一判 401。
  apiHost: (uid, token) => (typeof apiHostForToken === 'function' ? apiHostForToken(token, PROFILE.apiHost) : PROFILE.apiHost),
  getAccessToken: async (uid) => {
    const refreshed = await refreshAccountBackupToken(uid);
    if (refreshed.error || !refreshed.root || refreshed.rejected === true) throw new Error('账号凭据不可用');
    const auth = refreshed.root.auth || {};
    return wdCompatAuthToken(auth);
  },
});
const CREDIT_USAGE_REFRESH_MS = 15000;
const creditUsageSyncInFlight = new Map();
const WATCH_INTERVAL = 3000; // 文件监听兜底
const BACKUP_DEBOUNCE = 1500; // 备份防抖

// API token 是当前 profile 的本地能力凭证：只注入本地面板页面，不写日志、不回传状态接口。
// 用 wx + 重读避免两个 watchdog 进程启动竞态时各自生成一枚 token。
function loadApiToken() {
  const valid = (value) => /^[a-f0-9]{64}$/i.test(String(value || '').trim());
  try {
    const current = fs.readFileSync(API_TOKEN_FILE, 'utf8').trim();
    if (valid(current)) return current;
  } catch (_) {}
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(API_TOKEN_FILE, generated + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(API_TOKEN_FILE, 0o600); } catch (_) {}
    return generated;
  } catch (_) {
    try {
      const existing = fs.readFileSync(API_TOKEN_FILE, 'utf8').trim();
      if (valid(existing)) return existing;
    } catch (_) {}
    // 极端情况下数据目录不可写：只在内存中继续运行；不记录 token。
    return generated;
  }
}

const API_TOKEN = loadApiToken();

// 远程 Sentry 已关闭；本地脱敏诊断详情始终写入日志，不再提供上报开关。
function diagnosticsEnabled() {
  return true;
}

function redactDiagnosticText(value, maxLength = 2500) {
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 2500;
  return String(value == null ? '' : value)
    .replace(/(authorization\s*[:=]\s*)(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s,"']+/ig, '$1[redacted]')
    .replace(/((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/ig, '$1[redacted]')
    .replace(/([?&](?:wbSeedToken|seedToken|access_token|refresh_token|token)=)[^&\s"']+/ig, '$1[redacted]')
    // accountSnapshot 是 WorkBuddy 首屏 hydrate 的身份 JSON（uid/昵称/企业信息），
    // 会随导航 URL 进入日志与诊断；整段按查询参数脱敏，不留可还原的片段。
    .replace(/([?&](?:accountSnapshot|oneidAccountId|enterpriseId|enterpriseName|enterpriseUserName|nickname)=)[^&\s"']+/ig, '$1[redacted]')
    .replace(/(["']?(?:accountSnapshot|oneidAccountId|enterpriseId|enterpriseName|enterpriseUserName|nickname)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/ig, '$1[redacted]')
    .replace(/(["']?(?:wbSeedToken|seedToken)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/ig, '$1[redacted]')
    .replace(/(^|[^\d])(1[3-9]\d{9})(?!\d)/g, (match, prefix, phone) => prefix + phone.slice(0, 3) + '****' + phone.slice(-4))
    .replace(/(["']?(?:access.?token|refresh.?token|token|cookie|password|api.?key|secret)["']?\s*[:=]\s*)"[^"\r\n]*"/ig, '$1"[redacted]"')
    .replace(/(["']?(?:access.?token|refresh.?token|token|cookie|password|api.?key|secret)["']?\s*[:=]\s*)'[^'\r\n]*'/ig, "$1'[redacted]'")
    .replace(/(["']?(?:access.?token|refresh.?token|token|cookie|password|api.?key|secret)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/ig, '$1[redacted]')
    .replace(/\b(?:sk|key)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted]')
    .replace(/(\[redacted\])+\]+/g, '[redacted]')
    .slice(0, limit);
}

function shouldPersistBreadcrumb(body, diagnosticsEnabledOverride = diagnosticsEnabled()) {
  const msg = String(body && body.msg || '');
  const includesExceptionDetails = !!(body && body.extra) || /^crash:/i.test(msg);
  return !!diagnosticsEnabledOverride || !includesExceptionDetails;
}

function readUiPortFile() {
  try { return parseUiPortState(fs.readFileSync(UI_PORT_FILE, 'utf8'), PROFILE.id); } catch (_) { return null; }
}

function writeUiPortFile(port, logFn = log) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    replaceFileWithRetry(UI_PORT_FILE, JSON.stringify({
      profileId: PROFILE.id,
      port,
      updatedAt: new Date().toISOString(),
    }) + '\n', 0o600);
    return true;
  } catch (error) {
    logFn(`[http] 保存 UI 端口配置失败: ${error.message}`);
    return false;
  }
}

function isLocalPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      if (available) {
        try { server.close(() => resolve(true)); } catch (_) { resolve(true); }
      } else {
        try { server.close(); } catch (_) {}
        resolve(false);
      }
    };
    server.once('error', () => finish(false));
    server.listen({ host: HOST, port }, () => finish(true));
  });
}

