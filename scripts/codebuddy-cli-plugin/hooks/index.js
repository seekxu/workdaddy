/**
 * WorkDaddy 官方 CodeBuddy CLI 插件（Mods）。
 *
 * 在 `codebuddy` 交互界面中原生提供以下斜杠命令（全部走 command.run，不触发模型请求）：
 *   /check [条件]  一键签到全部账号（或指定账号），输出账号/手机号/签到/积分/今日消耗/限流列表
 *   /switch [条件] 输入 /switch 时自动列出账号（含积分、今日消耗与限流状态），上下键选择后回车填入
 *                  `/switch <序号>` 再回车切换；带条件（序号/手机号/昵称/uid）可直接提交切换
 *   /limits        各账号限流模型与解除时间
 *   /history [天数] 近 7 / 30 / 90 天积分消耗趋势（默认 7 天）
 *   /wdd           查看 WorkDaddy 插件命令用法与简要说明（本地文本，不触发模型请求）
 *
 * 命令展示：全部命令在 session.start 通过 $.command.register 注册到官方斜杠命令表，
 * 输入 / 时的补全列表与 /help 的 commands 标签页都会显示名称和 description（官方面板
 * 一次只显示 3 条并按名称排序，用上下键滚动）；输入框下方另用 $.ui.status 常驻一行
 * 命令速查。直接输入 ? 显示的是官方写死的快捷键说明浮层（host API 未提供扩展点），
 * 无法写入插件命令；需要完整说明可在 CLI 里输入 /wdd。
 *
 * 自动签到：每天首次打开会话数秒后自动为全部账号签到一次，完成后弹出结果提示；
 * 手动执行 /check 也视为今日已签到。设置 WDD_AUTO_CHECKIN=0 或安装时加
 * --no-auto-checkin 可关闭。状态保存在宿主插件存储 `$.store` 中。
 *
 * 自动更新：每天首次打开会话时在后台调用桥接 update，把已安装插件同步到随包 / 远端更新源
 * 的更高版本（不降级），有新版本时提示重启 codebuddy 生效；设置 WDD_AUTO_UPDATE=0 或
 * bridge-config.json 的 autoUpdate=false 可关闭。
 *
 * 约束：hooks 模块运行在受限沙箱中，不能 import 任何 Node 内建模块，也没有 process/Buffer。
 * 所有文件与子进程操作都通过 host API（$）完成；真正的签到/切号由
 * scripts/codebuddy-cli-bridge.js 复用 WorkDaddy 后台服务完成。
 */

const PLUGIN_VERSION = '1.3.6';
const CHECK_TIMEOUT_MS = 360000;
const SWITCH_TIMEOUT_MS = 180000;
const LIST_TIMEOUT_MS = 60000;
const HISTORY_TIMEOUT_MS = 240000;
const PICKER_CACHE_TTL_MS = 15000;
const AUTO_CHECKIN_DELAY_MS = 4000;
const PLUGIN_UPDATE_DELAY_MS = 6000;
const PLUGIN_UPDATE_TIMEOUT_MS = 30000;
const PLUGIN_UPDATE_INTERVAL_MS = 24 * 3600 * 1000;
// 输入框下方常驻的一行命令速查（官方状态行会带插件名前缀，这里不重复写 WorkDaddy）。
const COMMAND_HINT = '/check 签到 · /switch 切号 · /limits 限流 · /history 积分';

// 选择列表缓存（本次会话内有效）：避免每次键入 /switch 都拉起桥接进程。
let pickerCache = { at: 0, accounts: [] };
let pickerPending = null;
let autoCheckinRunning = false;
let pluginUpdateRunning = false;
let pinnedStatusText = '';

/** 恢复输入框下方的常驻命令速查状态行（命令执行期间临时显示进度，结束后恢复）。 */
function restoreStatus($) {
  try { $.ui.status(pinnedStatusText || undefined); } catch (_) {}
}

function trimSlash(value) {
  return String(value == null ? '' : value).replace(/[\\/]+$/, '');
}

function firstLine(value) {
  return String(value == null ? '' : value).split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean)[0] || '';
}

/** 用户命令参数不允许以 - 开头：否则会被桥接解析成 --data-dir / --auth-target 等选项。 */
function rejectOptionLike(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.startsWith('-')) throw new Error('命令参数不能以 - 开头');
  return text;
}

/** 读取安装脚本写入的 bridge-config.json（失败时返回空配置，走候选路径探测）。 */
async function readPluginConfig($) {
  const root = trimSlash($ && $.plugin && $.plugin.root || '');
  let cfg = {};
  if (root) {
    try {
      const raw = await $.fs.read(root + '/bridge-config.json', { as: 'utf8' });
      const parsed = JSON.parse(String(raw || ''));
      if (parsed && typeof parsed === 'object') cfg = parsed;
    } catch (_) {}
  }
  return { root: root, cfg: cfg };
}

async function envValue($, name) {
  try {
    const value = await $.env.get(name);
    return value == null ? '' : String(value).trim();
  } catch (_) {
    return '';
  }
}

async function pathExists($, target) {
  const value = String(target || '').trim();
  if (!value) return false;
  try { return await $.fs.exists(value) === true; } catch (_) { return false; }
}

/** 候选桥接脚本路径：安装配置 -> 环境变量 -> 插件相对位置 -> 各平台默认安装目录。 */
async function bridgeCandidates($, root, cfg) {
  const list = [];
  const add = function (value) {
    const v = String(value == null ? '' : value).trim();
    if (v && list.indexOf(v) === -1) list.push(v);
  };
  add(cfg.bridge);
  add(await envValue($, 'WDD_BRIDGE'));
  if (root) add(root + '/../codebuddy-cli-bridge.js');
  const localAppData = await envValue($, 'LOCALAPPDATA');
  if (localAppData) {
    for (const dirName of ['WorkDaddy', 'WorkDaddy AI', 'WorkDaddyAI', 'CodeDaddy CN', 'CodeDaddyCN', 'CodeDaddy', 'WorkBuddy Code CN', 'WorkBuddy Code']) {
      add(localAppData + '/Programs/' + dirName + '/scripts/codebuddy-cli-bridge.js');
    }
  }
  for (const appName of ['WorkDaddy', 'WorkDaddy AI', 'CodeDaddy CN', 'CodeDaddy', 'WorkBuddy Code CN', 'WorkBuddy Code']) {
    add('/Applications/' + appName + '.app/Contents/Resources/scripts/codebuddy-cli-bridge.js');
  }
  for (const dirName of ['workdaddy', 'workdaddy-ai', 'codedaddy-cn', 'codedaddy', 'WorkDaddy', 'WorkDaddyAI', 'CodeDaddy-CN', 'CodeDaddy']) {
    add('/opt/' + dirName + '/scripts/codebuddy-cli-bridge.js');
  }
  return list;
}

/** Node 可执行文件候选：安装配置（process.execPath）-> 环境变量 -> 随包运行时 -> PATH -> 常见安装位置。 */
async function nodeCandidates($, cfg, bridgePath) {
  const list = [];
  const add = function (value) {
    const v = String(value == null ? '' : value).trim();
    if (v && list.indexOf(v) === -1) list.push(v);
  };
  add(cfg.node);
  add(await envValue($, 'WDD_NODE'));
  const bridgeText = String(bridgePath || '').replace(/\\/g, '/');
  const bridgeDir = bridgeText.indexOf('/codebuddy-cli-bridge.js') >= 0
    ? bridgeText.slice(0, bridgeText.length - '/codebuddy-cli-bridge.js'.length)
    : '';
  if (bridgeDir) {
    add(bridgeDir + '/runtime/node/node.exe');
    add(bridgeDir + '/runtime/node/node');
    add(bridgeDir + '/runtime/node-arm64/node');
    add(bridgeDir + '/runtime/node-x64/node');
  }
  const programFiles = await envValue($, 'ProgramFiles');
  if (programFiles) add(programFiles + '/nodejs/node.exe');
  const programFilesX86 = await envValue($, 'ProgramFiles(x86)');
  if (programFilesX86) add(programFilesX86 + '/nodejs/node.exe');
  const localAppData = await envValue($, 'LOCALAPPDATA');
  if (localAppData) add(localAppData + '/Programs/nodejs/node.exe');
  const nvmSymlink = await envValue($, 'NVM_SYMLINK');
  if (nvmSymlink) add(nvmSymlink + '/node.exe');
  add('node');
  return list;
}

function parseBridgeJson(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.charAt(0) !== '{') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {}
  }
  return null;
}

/** 通过 $.process.run 调用桥接脚本，返回其 JSON 结果。 */
async function runBridge($, args, options) {
  const opts = options || {};
  const info = await readPluginConfig($);
  const timeoutMs = Math.max(5000, Number(opts.timeoutMs) || LIST_TIMEOUT_MS);
  const candidates = await bridgeCandidates($, info.root, info.cfg);
  let bridgePath = '';
  for (const candidate of candidates) {
    if (await pathExists($, candidate)) { bridgePath = candidate; break; }
  }
  if (!bridgePath) {
    return { ok: false, error: '未找到 WorkDaddy 桥接脚本 codebuddy-cli-bridge.js，请重新运行安装脚本 node scripts/codebuddy-cli-plugin-install.js' };
  }
  const argv = [bridgePath];
  if (info.cfg.dataDir) argv.push('--data-dir', String(info.cfg.dataDir));
  for (const arg of Array.isArray(args) ? args : []) argv.push(String(arg));
  const nodes = await nodeCandidates($, info.cfg, bridgePath);
  let lastError = '';
  for (const node of nodes) {
    if (node !== 'node' && !(await pathExists($, node))) continue;
    let result = null;
    try {
      result = await $.process.run([node].concat(argv), { timeoutMs: timeoutMs });
    } catch (error) {
      lastError = (error && error.message) || String(error);
      continue;
    }
    const stdout = result && result.stdout != null ? String(result.stdout) : '';
    const parsed = parseBridgeJson(stdout);
    if (parsed) return parsed;
    const stderr = firstLine(result && result.stderr);
    const exitCode = result && result.exitCode;
    if (exitCode === 0 && !firstLine(stdout)) {
      lastError = 'WorkDaddy 桥接脚本没有返回结果';
      continue;
    }
    if (result && result.isStdoutTruncated) lastError = 'WorkDaddy 输出过长被截断';
    else lastError = stderr || ('桥接脚本退出码 ' + exitCode + (firstLine(stdout) ? '：' + firstLine(stdout) : ''));
    if (exitCode === 0) break;
  }
  return { ok: false, error: lastError || '调用 WorkDaddy 后台失败' };
}

function bridgeFailure(result, fallback) {
  const error = result && result.error ? String(result.error) : '';
  return error ? (fallback + ': ' + error) : fallback;
}

/** 把桥接输出的 Markdown 压成 $.ui.log 可读的纯文本（用于未注册命令的兜底路径）。 */
function stripMarkdown(text) {
  return String(text == null ? '' : text)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ======================= 每日自动签到 ======================= */

function localDateString(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return date.getFullYear() + '-' + month + '-' + day;
}

async function autoCheckinDisabled($, cfg) {
  const env = String(await envValue($, 'WDD_AUTO_CHECKIN')).trim().toLowerCase();
  if (env === '0' || env === 'false' || env === 'off' || env === 'no') return true;
  if (env === '1' || env === 'true' || env === 'on' || env === 'yes') return false;
  return !!(cfg && cfg.autoCheckin === false);
}

async function readAutoCheckinState($) {
  try {
    const value = await $.store.get('autoCheckin');
    return value && typeof value === 'object' ? value : null;
  } catch (_) {
    return null;
  }
}

async function writeAutoCheckinState($, state) {
  try { await $.store.set('autoCheckin', state); } catch (_) {}
}

async function markAutoCheckinDone($, summary) {
  let now = Date.now();
  try { now = await $.clock.now(); } catch (_) {}
  await writeAutoCheckinState($, {
    date: localDateString(now),
    at: now,
    ok: true,
    source: 'manual',
    summary: summary || null,
  });
}

async function runAutoCheckinInner($) {
  const info = await readPluginConfig($);
  if (await autoCheckinDisabled($, info.cfg)) return;
  let now = Date.now();
  try { now = await $.clock.now(); } catch (_) {}
  const today = localDateString(now);
  const state = await readAutoCheckinState($);
  if (state && state.date === today) return;
  autoCheckinRunning = true;
  try {
    const result = await runBridge($, ['check', '--auto'], { timeoutMs: CHECK_TIMEOUT_MS });
    if (!result || !result.ok) {
      const error = (result && result.error) || '签到失败';
      await writeAutoCheckinState($, { date: today, at: Date.now(), ok: false, source: 'auto', error: error });
      try { $.ui.toast('WorkDaddy 自动签到失败：' + error); } catch (_) {}
      return;
    }
    const summary = result.summary || {};
    await writeAutoCheckinState($, { date: today, at: Date.now(), ok: true, source: 'auto', summary: summary });
    const parts = ['成功 ' + Number(summary.success || 0), '已签到 ' + Number(summary.already || 0)];
    if (Number(summary.failed || 0) > 0) parts.push('失败 ' + Number(summary.failed));
    if (Number(summary.expired || 0) > 0) parts.push('登录过期 ' + Number(summary.expired));
    if (Number(summary.inactive || 0) > 0) parts.push('未开放 ' + Number(summary.inactive));
    try { $.ui.toast('WorkDaddy 今日自动签到：' + parts.join(' · ')); } catch (_) {}
  } finally {
    autoCheckinRunning = false;
  }
}

function runAutoCheckin($) {
  if (autoCheckinRunning) return Promise.resolve();
  return runAutoCheckinInner($).catch(function () {});
}

/** 会话启动后延迟几秒在后台执行自动签到，不阻塞启动流程。 */
function scheduleAutoCheckin($) {
  try {
    $.clock.after(AUTO_CHECKIN_DELAY_MS, function () {
      runAutoCheckin($);
    });
  } catch (_) {}
}

/* ======================= 插件自动更新 ======================= */

async function autoUpdateDisabled($, cfg) {
  const env = String(await envValue($, 'WDD_AUTO_UPDATE')).trim().toLowerCase();
  if (env === '0' || env === 'false' || env === 'off' || env === 'no') return true;
  if (env === '1' || env === 'true' || env === 'on' || env === 'yes') return false;
  return !!(cfg && cfg.autoUpdate === false);
}

async function runPluginUpdateInner($) {
  const info = await readPluginConfig($);
  if (await autoUpdateDisabled($, info.cfg)) return;
  let now = Date.now();
  try { now = await $.clock.now(); } catch (_) {}
  let state = null;
  try { state = await $.store.get('pluginUpdate'); } catch (_) {}
  if (state && state.at && state.at <= now && now - state.at < PLUGIN_UPDATE_INTERVAL_MS) return;
  pluginUpdateRunning = true;
  try {
    const result = await runBridge($, ['update'], { timeoutMs: PLUGIN_UPDATE_TIMEOUT_MS });
    const ok = !!(result && result.ok);
    const updated = !!(ok && result.updated);
    const next = { at: now, ok: ok, updated: updated, version: String((result && (result.toVersion || result.version)) || '') };
    try { await $.store.set('pluginUpdate', next); } catch (_) {}
    if (updated && result.toVersion) {
      try { $.ui.toast('WorkDaddy 插件已自动更新到 ' + result.toVersion + '，重启 codebuddy 后生效'); } catch (_) {}
    }
  } catch (_) {
    try { await $.store.set('pluginUpdate', { at: now, ok: false }); } catch (_) {}
  } finally {
    pluginUpdateRunning = false;
  }
}

function runPluginUpdate($) {
  if (pluginUpdateRunning) return Promise.resolve();
  return runPluginUpdateInner($).catch(function () {});
}

/** 会话启动后延迟几秒在后台检查插件更新，不阻塞启动流程；每天最多检查一次。 */
function schedulePluginUpdate($) {
  try {
    $.clock.after(PLUGIN_UPDATE_DELAY_MS, function () {
      runPluginUpdate($);
    });
  } catch (_) {}
}

/* ======================= 账号选择列表（自动补全） ======================= */

function clearPickerCache() {
  pickerCache = { at: 0, accounts: [] };
}

async function loadPickerAccounts($, options) {
  const force = !!(options && options.force);
  const now = Date.now();
  if (!force && pickerCache.accounts.length && now - pickerCache.at < PICKER_CACHE_TTL_MS) return pickerCache.accounts;
  if (pickerPending) {
    try { return await pickerPending; } catch (_) { return pickerCache.accounts; }
  }
  pickerPending = (async function () {
    try {
      const listed = await runBridge($, ['list', '--fast'], { timeoutMs: LIST_TIMEOUT_MS });
      if (listed && listed.ok && Array.isArray(listed.accounts)) {
        pickerCache = { at: Date.now(), accounts: listed.accounts };
        return listed.accounts;
      }
      return pickerCache.accounts;
    } catch (_) {
      return pickerCache.accounts;
    } finally {
      pickerPending = null;
    }
  })();
  return pickerPending;
}

function buildPickerSuggestions(accounts) {
  const suggestions = [];
  for (const account of accounts || []) {
    if (!account || account.index == null) continue;
    const label = String(account.pickerLabel || account.name || account.uid || '').trim();
    const description = String(account.pickerDescription || ('✦ 积分 ' + (account.creditsText || '-'))).trim();
    const item = { text: '/switch ' + account.index };
    if (label) item.label = label;
    if (description) item.description = description;
    suggestions.push(item);
  }
  return suggestions;
}

/* ======================= 业务入口 ======================= */

async function handleCheck($, args) {
  const query = rejectOptionLike(args);
  const argv = query ? ['check', query] : ['check'];
  try { $.ui.status('正在签到并刷新积分，请稍候'); } catch (_) {}
  let result = null;
  try {
    result = await runBridge($, argv, { timeoutMs: CHECK_TIMEOUT_MS });
  } finally {
    restoreStatus($);
  }
  if (!result || !result.ok) return bridgeFailure(result, '签到失败');
  clearPickerCache();
  if (!query) await markAutoCheckinDone($, result.summary);
  const text = String(result.text || '').trim();
  return text || '签到完成';
}

async function handleSwitchOverview($) {
  try { $.ui.status('正在读取账号列表与积分/限流状态'); } catch (_) {}
  let listed = null;
  try {
    listed = await runBridge($, ['list'], { timeoutMs: LIST_TIMEOUT_MS });
  } finally {
    restoreStatus($);
  }
  if (!listed || !listed.ok) return bridgeFailure(listed, '读取账号列表失败');
  pickerCache = { at: Date.now(), accounts: Array.isArray(listed.accounts) ? listed.accounts : [] };
  return String(listed.text || '').trim() || '账号列表为空';
}

async function switchByQuery($, query) {
  try { $.ui.status('正在切换账号'); } catch (_) {}
  const raw = String(query == null ? '' : query).trim();
  const uidMatch = /^--uid\s+(\S+)$/.exec(raw);
  if (!uidMatch) rejectOptionLike(raw);
  if (uidMatch && !/^[A-Za-z0-9_-]{1,128}$/.test(uidMatch[1])) throw new Error('uid 格式无效');
  const argv = uidMatch ? ['switch', '--uid', uidMatch[1]] : ['switch', raw];
  let result = null;
  try {
    result = await runBridge($, argv, { timeoutMs: SWITCH_TIMEOUT_MS });
  } finally {
    restoreStatus($);
  }
  if (!result || !result.ok) return result;
  clearPickerCache();
  return result;
}

async function handleSwitch($, args) {
  const query = String(args == null ? '' : args).trim();
  if (!query) return handleSwitchOverview($);
  const result = await switchByQuery($, query);
  if (!result || !result.ok) return bridgeFailure(result, '切换账号失败');
  return String(result.text || '').trim() || '已切换账号';
}

/** 通用桥接文本命令：显示状态行 -> 调用桥接 -> 返回 Markdown 文本。 */
async function runBridgeText($, argv, statusText, timeoutMs, fallback) {
  try { if (statusText) $.ui.status(statusText); } catch (_) {}
  let result = null;
  try {
    result = await runBridge($, argv, { timeoutMs: timeoutMs });
  } finally {
    restoreStatus($);
  }
  if (!result || !result.ok) return bridgeFailure(result, fallback || '操作失败');
  return String(result.text || '').trim() || fallback || '完成';
}

const EXTRA_COMMANDS = [
  {
    name: 'limits',
    description: 'WorkDaddy：查看各账号限流模型、解除时间与剩余时间',
    status: '正在读取限流状态',
    timeoutMs: LIST_TIMEOUT_MS,
    fallback: '读取限流状态失败',
    argv: function () { return ['limits']; },
  },
  {
    name: 'history',
    description: 'WorkDaddy：查看近 7/30/90 天积分消耗趋势（默认 7 天）',
    argumentHint: '[7|30|90]',
    status: '正在统计积分消耗历史',
    timeoutMs: HISTORY_TIMEOUT_MS,
    fallback: '查询积分历史失败',
    argv: function (args) {
      const days = rejectOptionLike(args);
      return days ? ['history', days] : ['history'];
    },
  },
];

const HELP_TEXT = [
  '## WorkDaddy 插件命令',
  '',
  '- `/check [账号]`：一键签到全部账号（可带序号 / 手机号 / 昵称条件），查看积分、今日消耗与限流',
  '- `/switch [序号|手机号|昵称]`：切换账号；不带参数时列出账号、积分与限流状态，输入 `/switch` 后可用上下键选择账号',
  '- `/limits`：查看各账号限流模型、解除时间与剩余时间',
  '- `/history [7|30|90]`：查看近 7 / 30 / 90 天积分消耗趋势（默认 7 天）',
  '- `/wdd`：查看本说明',
  '',
  '说明：每天首次打开会话会自动签到一次（可用 WDD_AUTO_CHECKIN=0 关闭）。输入 `/` 打开命令补全列表；`/help` 的 commands 标签页列出包含 WorkDaddy 在内的全部命令与说明；`?` 显示官方快捷键说明。',
].join('\n');

// 全部注册到官方斜杠命令表的命令：/ 补全与 /help 的 commands 标签页都会显示名称和 description。
// check、switch 另有专属 command.run 处理；limits、history 复用 EXTRA_COMMANDS 定义；wdd 输出本地说明文本。
const COMMAND_SPECS = [
  {
    name: 'check',
    description: 'WorkDaddy：一键签到全部账号，查看积分、今日消耗与限流（可带账号条件）',
    argumentHint: '[账号]',
  },
  {
    name: 'switch',
    description: 'WorkDaddy：切换账号（不带参数时列出账号、积分与限流状态）',
    argumentHint: '[序号|手机号|昵称]',
  },
].concat(
  EXTRA_COMMANDS.map(function (command) {
    const spec = { name: command.name, description: command.description };
    if (command.argumentHint) spec.argumentHint = command.argumentHint;
    return spec;
  }),
  [{ name: 'wdd', description: 'WorkDaddy：查看插件命令用法与简要说明' }]
);

/**
 * 逐条向官方 commandManager 注册命令；失败不再静默：
 * 结果写入 $.store.commandRegistration 并在会话里输出一行提示，便于排查命令为何没出现在 / 补全或 /help。
 */
async function registerPluginCommands($) {
  const state = { at: Date.now(), registered: [], failed: [] };
  for (const spec of COMMAND_SPECS) {
    try {
      await $.command.register(spec);
      state.registered.push(spec.name);
    } catch (error) {
      state.failed.push({ name: spec.name, error: (error && error.message) || String(error) });
    }
  }
  if (state.failed.length) {
    const detail = state.failed.map(function (item) { return '/' + item.name + ' ' + item.error; }).join('；');
    await readTranscript($, 'WorkDaddy 命令注册失败：' + detail);
  }
  try { await $.store.set('commandRegistration', state); } catch (_) {}
  return state;
}

async function handleSwitchForLog($, args) {
  const query = String(args == null ? '' : args).trim();
  if (!query) return stripMarkdown(await handleSwitchOverview($));
  const result = await switchByQuery($, query);
  if (!result || !result.ok) return bridgeFailure(result, '切换账号失败');
  return String(result.plainText || stripMarkdown(result.text) || '').trim() || '已切换账号';
}

async function readTranscript($, text) {
  try { await $.ui.log(String(text == null ? '' : text)); } catch (_) {}
}

function matchSwitchCommand(text) {
  const match = /^\/(?:switch|sw)(?:\s+([\s\S]*))?$/i.exec(String(text || '').trim());
  return match ? { query: String(match[1] || '').trim() } : null;
}

function matchCheckCommand(text) {
  const match = /^\/check(?:\s+([\s\S]*))?$/i.exec(String(text || '').trim());
  return match ? { query: String(match[1] || '').trim() } : null;
}

export function register(on) {
  // 会话开始后注册原生斜杠命令（"/" 补全与 /help 的 commands 标签页可见，由 command.run 执行，不触发模型请求）。
  on('session.start', async function ($, event, next) {
    let registration = null;
    try {
      registration = await registerPluginCommands($);
    } catch (_) {}
    const result = await next(event);
    if (!registration || registration.registered.length) {
      // 在输入框下方常驻一行命令速查（官方状态行），命令执行期间临时显示进度，结束后恢复。
      pinnedStatusText = COMMAND_HINT;
      restoreStatus($);
    }
    scheduleAutoCheckin($);
    schedulePluginUpdate($);
    return result;
  });

  on('command.run', { command: 'check' }, async function ($, event) {
    const args = String(event && event.args || '').trim();
    try {
      const text = await handleCheck($, args);
      return { text: text };
    } catch (error) {
      return { text: 'WorkDaddy 签到失败: ' + ((error && error.message) || String(error)) };
    }
  });

  on('command.run', { command: 'switch' }, async function ($, event) {
    const args = String(event && event.args || '').trim();
    try {
      const text = await handleSwitch($, args);
      return { text: text };
    } catch (error) {
      return { text: 'WorkDaddy 切换账号失败: ' + ((error && error.message) || String(error)) };
    }
  });

  on('command.run', { command: 'wdd' }, async function () {
    return { text: HELP_TEXT };
  });

  for (const command of EXTRA_COMMANDS) {
    on('command.run', { command: command.name }, async function ($, event) {
      const args = String(event && event.args || '').trim();
      try {
        const argv = typeof command.argv === 'function' ? command.argv(args) : command.argv;
        const text = await runBridgeText($, argv, command.status, command.timeoutMs, command.fallback);
        return { text: text };
      } catch (error) {
        return { text: command.fallback + ': ' + ((error && error.message) || String(error)) };
      }
    });
  }

  // 输入 /switch 时在输入框下方列出账号（官方补全列表样式：上下键选择 · 回车填入 `/switch 序号`）。
  on('prompt.autocomplete', async function ($, event, next) {
    const token = String(event && event.token || '');
    const text = String(event && event.text || '').trim();
    if ((token === '/switch' || token === '') && text === '/switch') {
      const accounts = await loadPickerAccounts($, { force: false });
      if (accounts.length) return { suggestions: buildPickerSuggestions(accounts) };
      return { suggestions: [] };
    }
    return next(event);
  });

  on('prompt.submit', async function ($, event, next) {
    // 已注册命令（/check、/switch 等）交给 command.run，不在这里重复执行。
    if (event && event.command) return next(event);
    const text = String(event && event.text || '').trim();
    const switchMatch = matchSwitchCommand(text);
    if (switchMatch) {
      let output = '';
      try {
        output = await handleSwitchForLog($, switchMatch.query);
      } catch (error) {
        output = 'WorkDaddy 切换账号失败: ' + ((error && error.message) || String(error));
      }
      await readTranscript($, output);
      return { drop: '' };
    }
    // 兜底：command.register 未能注册 /check 时，仍可输入 /check 文本执行。
    const checkMatch = matchCheckCommand(text);
    if (checkMatch) {
      let output = '';
      try {
        output = stripMarkdown(await handleCheck($, checkMatch.query));
      } catch (error) {
        output = 'WorkDaddy 签到失败: ' + ((error && error.message) || String(error));
      }
      await readTranscript($, output);
      return { drop: '' };
    }
    // 兜底：command.register 未能注册 /wdd 时，仍可输入 /wdd 查看 WorkDaddy 命令说明。
    if (/^\/wdd\s*$/i.test(text)) {
      await readTranscript($, stripMarkdown(HELP_TEXT));
      return { drop: '' };
    }
    return next(event);
  });
}
