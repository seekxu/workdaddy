const INJECT_SOURCE_FILES = [
  'markdown-preview.js',
  'toast-runtime.js',
  'workbuddy-compat.js',
  'inject.js',
  // daddy 小窗的独立视觉层；漏登记会让 CSS 改动后继续命中旧缓存。
  'daddy-ui.css',
  'automation-picker.js',
  'picker-internal.js',
  'assets/workdaddy-app-icon-source.svg',
  'assets/workdaddy-logo.svg',
  'assets/workbuddy-buddy-mark.svg',
];
const injectScriptCaches = { key: '', source: '' };
// 面板「图标」卡里的出厂缩略图必须是当前产品自己的图标：构建把出厂 ico 落成
// scripts/<fileBase>.ico。只读不写，缺失时退回仓库内置 SVG，绝不把某个产品的
// 机器头挂到另一个产品的图标卡上。
// 最后一级是内联默认图标：预览必须永远有图（用户随时可以改成自己的），任何一级
// 读失败都不能让面板脚本整体构建失败。显式填色，不靠 currentColor——当 <img>
// 加载时它会退回初始黑。
const DEFAULT_PROGRAM_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">' +
  '<rect width="64" height="64" rx="14" fill="#1f1f1f"/>' +
  '<rect x="28" y="11" width="8" height="7" rx="3" fill="#ffffff"/>' +
  '<rect x="15" y="18" width="34" height="27" rx="9" fill="#ffffff"/>' +
  '<circle cx="25" cy="31" r="4" fill="#1f1f1f"/><circle cx="39" cy="31" r="4" fill="#1f1f1f"/>' +
  '<rect x="23" y="50" width="18" height="5" rx="2.5" fill="#ffffff"/></svg>';
function programIconPreviewDataUrl() {
  // 候选只有本产品自己的 <fileBase>.ico：跨产品候选会把另一个产品的机器头挂上来。
  for (const name of [PROFILE.fileBase + '.ico']) {
    try {
      const buffer = fs.readFileSync(path.join(__dirname, name));
      if (buffer.length > 4) return 'data:image/x-icon;base64,' + buffer.toString('base64');
    } catch (_) { /* 换下一个候选 */ }
  }
  try {
    const svg = fs.readFileSync(path.join(__dirname, 'assets', 'workdaddy-app-icon-source.svg'));
    if (svg.length) return 'data:image/svg+xml;base64,' + svg.toString('base64');
  } catch (_) { /* 退到内联默认图标 */ }
  return 'data:image/svg+xml;base64,' + Buffer.from(DEFAULT_PROGRAM_ICON_SVG).toString('base64');
}
function injectSourceSignature() {
  return INJECT_SOURCE_FILES.map((relative) => {
    try {
      const stat = fs.statSync(path.join(__dirname, relative));
      return relative + ':' + stat.mtimeMs + ':' + stat.size;
    } catch (_) {
      return relative + ':missing';
    }
  }).join('|');
}

function buildInjectScript() {
  // 独立应用页面 /panel 加载的面板脚本：只做占位替换与本地脚本/样式拼接。
  const cacheKey = [
    ACTUAL_PORT, API_TOKEN, DAEMON_VERSION, PROFILE.id, PROFILE.kind, PROFILE.appName,
    diagnosticsEnabled() ? '1' : '0', process.platform, injectSourceSignature(),
  ].join('|');
  if (injectScriptCaches.key === cacheKey) return injectScriptCaches.source;
  const markdownScript = fs.readFileSync(path.join(__dirname, 'markdown-preview.js'), 'utf8');
  const toastScript = fs.readFileSync(path.join(__dirname, 'toast-runtime.js'), 'utf8');
  const compatScript = fs.readFileSync(path.join(__dirname, 'workbuddy-compat.js'), 'utf8');
  const daddyUiCss = fs.readFileSync(path.join(__dirname, 'daddy-ui.css'), 'utf8');
  let injectScript = fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8');
  // 用一份 JSON 字符串替换整段兜底表达式，CSS 只进入面板脚本一次；
  // inject.js 单独读取时仍保留 typeof 兜底，不会因未定义变量报错。
  const daddyUiPlaceholder = "(typeof __WBS_DADDY_UI_CSS__ === 'string' ? __WBS_DADDY_UI_CSS__ : '')";
  if (!injectScript.includes(daddyUiPlaceholder)) {
    throw new Error('daddy UI 样式锚点不存在');
  }
  injectScript = injectScript.replace(daddyUiPlaceholder, () => JSON.stringify(daddyUiCss));
  const anchor = 'return { destroy: lifecycle.destroy, alive: lifecycle.alive };';
  if (!injectScript.includes(anchor)) {
    throw new Error('自动化拾取器锚点不存在');
  }
  const automationPickerCode = fs.readFileSync(path.join(__dirname, 'automation-picker.js'), 'utf8');
  injectScript = injectScript.replace(anchor, automationPickerCode + '\n' + anchor);
  // 内部调试模块（元素检查/DevTools）：picker-internal.js 存在才拼入（git 不跟踪）。
  const pickerPath = path.join(__dirname, 'picker-internal.js');
  if (fs.existsSync(pickerPath)) {
    const pickerCode = fs.readFileSync(pickerPath, 'utf8');
    if (!injectScript.includes(anchor)) {
      throw new Error('picker-internal.js 锚点不存在');
    }
    injectScript = injectScript.replace(anchor, pickerCode + '\n' + anchor);
  }
  const source = toastScript + '\n' + compatScript + '\n' + injectScript;
  // token 只作为闭包实参传入一次：面板脚本里的 '__WBS_API_TOKEN__' 占位替换成该形参名，
  // token 不再拼进面板自己的字符串字面量，也不落成页面全局变量（页面内其它脚本读不到）。
  const tokenBinding = '__wbsApiToken';
  const built = (markdownScript + '\n' +
    '(function (' + tokenBinding + ') {\n' + source + '\n})(' + JSON.stringify(API_TOKEN) + ');')
    .replace(/__WBS_API__/g, `http://${HOST}:${ACTUAL_PORT}`)
    .replace(/__WBS_VERSION__/g, DAEMON_VERSION)
    .replace(/'__WBS_API_TOKEN__'/g, tokenBinding)
    .replace(/__WBS_API_TOKEN__/g, tokenBinding)
    .replace(/__WBS_DIAGNOSTICS_ENABLED__/g, diagnosticsEnabled() ? 'true' : 'false')
    .replace(/__WBS_PROFILE__/g, PROFILE.id)
    .replace(/__WBS_CAPS__/g, () => JSON.stringify({
      // 能力项（含 clientName / poolDbName / poolDedupe）只在 profiles.js 的
      // CAPABILITY_MATRIX 里定义一次，这里不再按 PROFILE.kind 二次重算。
      ...PROFILE.capabilities,
      appName: PROFILE.appName,
    }))
    .replace(/__WBS_AVATAR_LOGO__/g, () => programIconPreviewDataUrl())
    .replace(/__WBS_LOGO__/g, 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'workdaddy-logo.svg')).toString('base64'))
    .replace(/__WBS_BUDDY_MARK__/g, 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'workbuddy-buddy-mark.svg')).toString('base64'))
    .replace(/__WBS_PLATFORM__/g, JSON.stringify(process.platform));
  injectScriptCaches.key = cacheKey;
  injectScriptCaches.source = built;
  return built;
}

function readLogTail(maxLines = 120) {
  try {
    // 异步日志缓冲可能还没落盘；诊断读取前先同步刷出最后一批，保证尾部完整。
    flushLogBufferSync();
    const text = fs.readFileSync(logFile(DATA_DIR), 'utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-maxLines).map((line) => redactDiagnosticText(line, 4000));
  } catch (_) {
    return [];
  }
}

async function collectDiagnostics(reason) {
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    reason: reason || 'manual',
    daemon: { version: DAEMON_VERSION, buildId: DAEMON_BUILD_ID, pid: process.pid, platform: process.platform, arch: process.arch, node: process.version },
    paths: { dataDir: DATA_DIR, logFile: logFile(DATA_DIR), rendererLogFile: rendererLogFile(DATA_DIR), diagnosticsFile: DIAGNOSTICS_FILE, authFile: currentAuthFile(), authFiles: listAuthRecords().map((item) => item.file) },
    logTail: readLogTail(),
  };
}

async function writeDiagnosticsSnapshot(reason) {
  try {
    const snapshot = await collectDiagnostics(reason);
    const tmp = DIAGNOSTICS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, DIAGNOSTICS_FILE);
    log(`[diag] 已写入本地诊断快照 (${reason || 'manual'}): ${DIAGNOSTICS_FILE}`);
    return snapshot;
  } catch (e) {
    log(`[diag] 写入诊断快照失败: ${e.message}`);
    return null;
  }
}

