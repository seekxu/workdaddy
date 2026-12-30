#!/usr/bin/env node
'use strict';

/**
 * 官方 CodeBuddy CLI 插件（scripts/codebuddy-cli-plugin）的后端桥接脚本。
 *
 * 官方 CLI 的 hooks 模块运行在受限沙箱里，不能直接 require Node 模块；插件通过
 * host API 的 $.process.run 以子进程方式调用本脚本，再由本脚本复用 WorkDaddy
 * 后台服务的账号池、官方签到、积分刷新与离线切号逻辑：
 *
 *   codebuddy-cli-bridge.js check [条件]        一键签到 + 报告（含今日消耗）
 *   codebuddy-cli-bridge.js check --auto       自动签到（不刷新积分，返回紧凑摘要）
 *   codebuddy-cli-bridge.js list [--fast]      账号列表（供 /switch 列表与下拉使用）
 *   codebuddy-cli-bridge.js switch [条件]      按序号/手机号/昵称/uid 切换并同步 CLI 登录文件
 *   codebuddy-cli-bridge.js switch --uid <uid>
 *   codebuddy-cli-bridge.js limits             各账号限流模型与解除时间
 *   codebuddy-cli-bridge.js history [7|30|90]  近 N 天积分消耗趋势（默认 7 天）
 *
 * stdout 永远只输出一个 JSON 对象（插件解析后展示）；诊断信息写入 stderr。
 * CodeDaddy 客户端未运行时自动拉起临时后台服务，并在命令结束后关闭，不残留进程。
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// 本插件只面向国内版官方 CodeBuddy CLI（codebuddy，WorkBuddy Code CN 账号体系）。
const CLI_PROFILE = 'codebuddy-cn';
const FIXED_UI_PORTS = {
  'codebuddy-cn': [47834, 17834, 27834, 37834],
};
const DEFAULT_CLI_AUTH_ID = 'Tencent-Cloud.coding-copilot';
const DAEMON_SCRIPT = path.join(__dirname, 'daemon.js');
const BRIDGE_COMMANDS = ['check', 'list', 'switch', 'limits', 'history', 'update'];
const DEFAULT_PLUGIN_REPO = 'seekxu/workdaddy';
// 远端自动更新需要下载的插件文件（只下载插件数据文件，不再下载并执行远端安装器脚本）。
const PLUGIN_UPDATE_FILES = [
  'codebuddy-cli-plugin/package.json',
  'codebuddy-cli-plugin/.codebuddy-plugin/plugin.json',
  'codebuddy-cli-plugin/hooks/hooks.json',
  'codebuddy-cli-plugin/hooks/index.js',
];
// 必须由远端清单声明并校验 SHA-256 的插件文件（相对插件目录）；清单自身无法自证，至少锁住会执行的 hooks。
const REMOTE_REQUIRED_HASHES = ['hooks/index.js'];
const PLUGIN_SAFE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const MAX_REMOTE_FILE_BYTES = 512 * 1024;
const MAX_REMOTE_MANIFEST_BYTES = 64 * 1024;
// CLI 积分图标：与客户端一致的四芒星，放在积分标签左侧作为积分标识。
const CREDIT_ICON = '✦';
const CREDITS_LABEL = CREDIT_ICON + ' 积分';

/* ======================= 通用工具 ======================= */

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readDaemonVersion() {
  try {
    const source = fs.readFileSync(DAEMON_SCRIPT, 'utf8');
    const match = source.match(/^const DAEMON_VERSION = '([^']+)';$/m);
    return match ? match[1] : '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}
const BRIDGE_VERSION = readDaemonVersion();

function appSupportDir() {
  if (process.platform === 'win32') {
    const appData = String(process.env.APPDATA || '').trim();
    return appData || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return String(process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config');
}

function defaultDataDir() {
  return path.join(appSupportDir(), 'WorkDaddy', 'profiles', CLI_PROFILE);
}

function readApiToken(dataDir) {
  try {
    const token = fs.readFileSync(path.join(dataDir, '.api-token'), 'utf8').trim();
    return /^[a-f0-9]{64}$/i.test(token) ? token : '';
  } catch (_) {
    return '';
  }
}

function readPersistedPort(dataDir, profileId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'ui-port.json'), 'utf8'));
    if (!parsed || parsed.profileId !== profileId) return 0;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  } catch (_) {
    return 0;
  }
}

function candidatePorts(dataDir, profileId) {
  const ports = [];
  const add = (port) => {
    const value = Number(port);
    if (Number.isInteger(value) && value >= 1024 && value <= 65535 && !ports.includes(value)) ports.push(value);
  };
  add(readPersistedPort(dataDir, profileId));
  for (const port of FIXED_UI_PORTS[CLI_PROFILE] || []) add(port);
  return ports;
}

function httpJson(options) {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined || options.body === null
      ? null
      : Buffer.from(JSON.stringify(options.body), 'utf8');
    const headers = Object.assign({
      Accept: 'application/json',
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
      ...(options.token ? { 'X-WorkDaddy-Token': options.token } : {}),
    }, options.headers || {});
    const req = http.request({
      host: '127.0.0.1',
      port: options.port,
      method: options.method || 'GET',
      path: options.path,
      headers,
      timeout: options.timeoutMs || 30000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300 && (!json || json.ok !== false)) {
          resolve(json || {});
          return;
        }
        const error = new Error((json && json.error) || ('HTTP ' + res.statusCode));
        error.status = res.statusCode;
        error.payload = json;
        error.code = json && json.code;
        reject(error);
      });
    });
    req.on('timeout', () => { req.destroy(new Error('请求后台服务超时')); });
    req.on('error', (error) => reject(error));
    if (payload) req.write(payload);
    req.end();
  });
}

/* ======================= 参数与展示格式化 ======================= */

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function displayWidth(text) {
  const plain = String(text == null ? '' : text).replace(ANSI_RE, '');
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp === 0x200b || cp === 0xfeff || (cp >= 0x0300 && cp <= 0x036f)) continue;
    if ((cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1faff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)) width += 2;
    else width += 1;
  }
  return width;
}

function padEndDisplay(text, width) {
  const value = String(text == null ? '' : text);
  const diff = width - displayWidth(value);
  return diff > 0 ? value + ' '.repeat(diff) : value;
}

function truncateDisplay(text, maxWidth) {
  const value = String(text == null ? '' : text);
  if (maxWidth <= 0) return '';
  if (displayWidth(value) <= maxWidth) return value;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const w = displayWidth(ch);
    if (used + w > Math.max(0, maxWidth - 1)) break;
    out += ch;
    used += w;
  }
  return out + '…';
}

function formatNumber(value) {
  return Number(value).toFixed(2);
}

function accountDisplayName(account) {
  const a = account || {};
  const note = String(a.note || '').trim();
  const nickname = String(a.nickname || '').trim();
  const phone = String(a.phone || '').trim();
  return note || nickname || phone || String(a.uin || '').trim() || String(a.uid || '').trim() || '(未命名)';
}

function accountPhoneText(account) {
  const a = account || {};
  return String(a.phone || a.uin || '').trim();
}

/** 积分展示：authRejected / creditUnlimited 优先，stale 时加 ≈ 前缀表示缓存值。 */
function creditsCell(account, options = {}) {
  const a = account || {};
  if (a.authRejected === true) return { text: '-', style: 'dim' };
  if (a.creditUnlimited === true) return { text: '不限量', style: 'good' };
  if (typeof a.credits === 'number' && Number.isFinite(a.credits)) {
    const stale = options.staleMark && a.creditsStale === true && a.creditsFresh !== true;
    return { text: (stale ? '≈' : '') + formatNumber(a.credits), style: stale ? 'dim' : '' };
  }
  if (a.creditsError) return { text: truncateDisplay(String(a.creditsError), 10), style: 'bad' };
  return { text: '-', style: 'dim' };
}

/** 账号当前仍然生效的模型限流记录（resetAt 为空的视为未知，保守保留）。 */
function activeRateLimits(account, now = Date.now()) {
  const a = account || {};
  if (!Array.isArray(a.modelRateLimits)) return [];
  return a.modelRateLimits.filter((record) => {
    if (!record || !(record.modelId || record.modelName)) return false;
    const resetAt = record.resetAt ? Number(record.resetAt) : 0;
    return !resetAt || !Number.isFinite(resetAt) || resetAt > now;
  });
}

function rateLimitCell(account) {
  const a = account || {};
  if (a.authRejected === true) return { text: '-', style: 'dim' };
  const limits = activeRateLimits(a);
  if (limits.length) return { text: `${limits.length} 个模型`, style: 'warn' };
  return { text: '正常', style: 'good' };
}

/** 今日消耗（/api/accounts 的 todayUsage：{date, used, count, synced}）；未同步显示 -。 */
function todayUsageCell(account) {
  const a = account || {};
  if (a.authRejected === true) return { text: '-', style: 'dim' };
  const usage = a.todayUsage;
  if (!usage || usage.synced !== true) return { text: '-', style: 'dim' };
  const used = Number(usage.used);
  if (!Number.isFinite(used) || used < 0) return { text: '-', style: 'dim' };
  return { text: formatNumber(used), style: used > 0 ? '' : 'dim' };
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalMinutes = Math.ceil(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return days + ' 天' + (hours ? ' ' + hours + ' 小时' : '');
  if (hours > 0) return hours + ' 小时' + (minutes ? ' ' + minutes + ' 分钟' : '');
  return Math.max(1, minutes) + ' 分钟';
}

function formatLocalTime(ts) {
  const date = new Date(Number(ts));
  if (!Number.isFinite(date.getTime())) return '时间未知';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function rateLimitRecordText(record, now = Date.now()) {
  const name = String(record.modelName || record.modelId || '未知模型');
  const kind = Number(record.reasonCode) === 6004 ? '用量限制' : '频率限制';
  const resetAt = record.resetAt ? Number(record.resetAt) : 0;
  if (!resetAt || !Number.isFinite(resetAt)) return `${name}：${kind} · 解除时间未知`;
  const remaining = formatDuration(resetAt - now);
  return `${name}：${kind} · ${formatLocalTime(resetAt)} 解除${remaining ? '（剩余 ' + remaining + '）' : ''}`;
}

/** 汇总剩余积分与今日消耗（未同步/过期账号不计入）。 */
function totalsParts(accounts) {
  let credits = 0;
  let creditCount = 0;
  let unlimited = 0;
  let today = 0;
  let todayCount = 0;
  for (const account of accounts || []) {
    if (!account) continue;
    if (account.authRejected !== true) {
      if (account.creditUnlimited === true) unlimited += 1;
      else if (typeof account.credits === 'number' && Number.isFinite(account.credits)) { credits += account.credits; creditCount += 1; }
    }
    const usage = account.todayUsage;
    if (usage && usage.synced === true && Number.isFinite(Number(usage.used))) {
      today += Number(usage.used);
      todayCount += 1;
    }
  }
  const parts = [];
  if (creditCount || unlimited) {
    parts.push(CREDIT_ICON + ' 剩余积分 ' + formatNumber(credits) + (unlimited ? ` +${unlimited} 个不限量` : ''));
  }
  if (todayCount) parts.push('今日消耗 ' + formatNumber(today));
  return parts;
}

/** 签到结果（/api/cli/checkin 的单项）-> 展示状态（纯文本，不带任何符号/表情图标）。 */
function checkinResultStatus(result) {
  if (!result) return { text: '未查询', style: 'dim' };
  if (result.reason === 'auth-expired' || result.code === 401) {
    return { text: '登录过期', style: 'bad', detail: '登录已过期，请在 WorkDaddy 客户端重新登录', expired: true };
  }
  if (result.ok) {
    if (result.already || result.skipped) return { text: '已签到', style: 'good' };
    return { text: '签到成功', style: 'good' };
  }
  if (result.skipped && result.date) return { text: '已签到', style: 'good' };
  if (result.inactive) return { text: '未开放', style: 'dim' };
  const reason = String(result.message || result.reason || '').trim();
  return { text: '失败', style: 'bad', detail: reason || '未知原因' };
}

/** /api/accounts 下发的今日签到展示值 -> 展示状态。 */
function accountCheckinStatus(account) {
  const a = account || {};
  if (a.authRejected === true) return { text: '登录过期', style: 'bad' };
  if (a.checkinUnavailable === true) return { text: '不可用', style: 'dim' };
  const checkin = a.checkin;
  if (checkin && checkin.ok) return { text: '已签到', style: 'good' };
  if (checkin === null) return { text: '未签到', style: 'warn' };
  return { text: '未查询', style: 'dim' };
}

function checkinSummary(results) {
  const summary = { total: 0, success: 0, already: 0, failed: 0, expired: 0, inactive: 0 };
  for (const result of results || []) {
    if (!result) continue;
    summary.total += 1;
    if (result.reason === 'auth-expired' || result.code === 401) { summary.expired += 1; summary.failed += 1; continue; }
    // 与 checkinResultStatus 同口径：带日期的 skipped 即今日已签到（旧缓存/迁移结果可能不带 ok）。
    if (result.skipped && result.date) { summary.already += 1; continue; }
    if (result.ok) {
      if (result.already || result.skipped) summary.already += 1;
      else summary.success += 1;
      continue;
    }
    if (result.inactive) { summary.inactive += 1; continue; }
    summary.failed += 1;
  }
  return summary;
}

function resolveAccountQuery(accounts, query) {
  const q = String(query == null ? '' : query).trim();
  if (!q) return [];
  const list = Array.isArray(accounts) ? accounts : [];
  const lower = q.toLowerCase();
  const exact = list.filter((account) => [account.uid, account.phone, account.uin]
    .some((value) => String(value == null ? '' : value).toLowerCase() === lower));
  if (exact.length) return exact;
  if (/^\d+$/.test(q)) {
    const index = Number(q);
    if (Number.isInteger(index) && index >= 1 && index <= list.length) return [list[index - 1]];
  }
  return list.filter((account) => [
    account.uid, account.phone, account.uin, account.nickname, account.note, accountDisplayName(account),
  ].some((value) => String(value == null ? '' : value).toLowerCase().includes(lower)));
}

/** 纯文本表格（插件对话流不支持 ANSI，固定不上色）。 */
function renderTable(columns, rows) {
  const widths = columns.map((column, colIndex) => {
    let width = displayWidth(column.title);
    for (const row of rows) {
      const cell = row[colIndex];
      width = Math.max(width, displayWidth(cell && cell.text != null ? cell.text : ''));
    }
    return width;
  });
  const lineOf = (cells) => columns.map((column, colIndex) => {
    const cell = cells[colIndex] || { text: '' };
    return padEndDisplay(cell.text == null ? '' : cell.text, widths[colIndex]);
  }).join('  ').replace(/[ \t]+$/g, '');
  const lines = [
    lineOf(columns.map((column) => ({ text: column.title }))),
    widths.map((width) => '-'.repeat(Math.max(1, width))).join('  '),
  ];
  for (const row of rows) lines.push(lineOf(row));
  return lines.join('\n');
}

const TABLE_COLUMNS = [
  { key: 'index', title: '#', align: 'center' },
  { key: 'name', title: '账号', align: 'left' },
  { key: 'phone', title: '手机号', align: 'left' },
  { key: 'checkin', title: '签到', align: 'left' },
  { key: 'credits', title: CREDITS_LABEL, align: 'right' },
  { key: 'today', title: '今日消耗', align: 'right' },
  { key: 'rateLimit', title: '限流', align: 'left' },
];

function accountLabelWithCurrent(account, isCurrent) {
  return accountDisplayName(account) + (isCurrent ? '（当前）' : '');
}

function buildAccountRows(accounts, currentUid, options = {}) {
  const checkinResolver = options.checkinResolver || accountCheckinStatus;
  return (accounts || []).map((account, index) => {
    const isCurrent = String(account.uid) === String(currentUid || '');
    const checkin = checkinResolver(account);
    const credits = creditsCell(account, { staleMark: options.staleMark !== false });
    const today = todayUsageCell(account);
    const rate = rateLimitCell(account);
    return [
      { text: String(index + 1) },
      { text: accountLabelWithCurrent(account, isCurrent) },
      { text: accountPhoneText(account) || '-' },
      { text: checkin.text, style: checkin.style },
      { text: credits.text, style: credits.style },
      { text: today.text, style: today.style },
      { text: rate.text, style: rate.style },
    ];
  });
}

function markdownCell(value) {
  return String(value == null ? '' : value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

const MARKDOWN_ALIGN = { center: ':-:', right: '---:', left: '---' };

/**
 * Markdown 表格：官方 CLI 的对话流会按 Markdown 渲染文本，空格对齐的纯文本表格
 * 会被吞掉前导空格与 * 前缀，必须输出标准管道表格。
 */
function renderMarkdownTable(columns, rows) {
  const header = '| ' + columns.map((column) => markdownCell(column.title)).join(' | ') + ' |';
  const align = '| ' + columns.map((column) => MARKDOWN_ALIGN[column.align] || '---').join(' | ') + ' |';
  const lines = [header, align];
  for (const row of rows) {
    const cells = row.map((cell, index) => {
      const text = cell && cell.text != null ? String(cell.text) : '';
      return markdownCell(text);
    });
    lines.push('| ' + cells.join(' | ') + ' |');
  }
  return lines.join('\n');
}

function renderMarkdownAccountTable(accounts, currentUid, options = {}) {
  return renderMarkdownTable(TABLE_COLUMNS, buildAccountRows(accounts, currentUid, options));
}

/** 单行账号摘要（供纯文本列表/提示使用，不带序号前缀）。 */
function formatSwitchLabel(account, currentUid) {
  const credits = creditsCell(account, { staleMark: true });
  const today = todayUsageCell(account);
  const rate = rateLimitCell(account);
  const parts = [accountDisplayName(account)];
  const phone = accountPhoneText(account);
  if (phone) parts.push(phone);
  parts.push(CREDITS_LABEL + ' ' + credits.text);
  if (today.text !== '-') parts.push('今日消耗 ' + today.text);
  if (rate.text === '正常') parts.push('限流正常');
  else if (rate.text !== '-') parts.push('限流 ' + rate.text);
  if (String(account.uid) === String(currentUid || '')) parts.push('当前');
  return parts.join(' · ');
}

/* ======================= 运行时：发现或拉起 daemon ======================= */

async function probeDaemon(dataDir, profileId) {
  const token = readApiToken(dataDir);
  if (!token) return { running: false };
  for (const port of candidatePorts(dataDir, profileId)) {
    try {
      const verified = await verifyDaemonOnPort(port, token, profileId, 700);
      if (!verified) continue;
      if (verified.legacy) return { running: true, port, token, legacy: true, unauthorized: true };
      return { running: true, port, token, ping: verified.pong, legacy: false };
    } catch (_) {}
  }
  return { running: false };
}

/**
 * 先用不带 token 的挑战确认对端确实持有同一份 API_TOKEN（对端返回 HMAC(token, nonce)），
 * 再发送 X-WorkDaddy-Token 请求 ping。避免固定端口被本机其它程序占用时把 token 直接泄露出去。
 */
async function verifyDaemonOnPort(port, token, profileId, timeoutMs = 700) {
  const nonce = crypto.randomBytes(16).toString('hex');
  let challenge;
  try {
    challenge = await httpJson({
      port,
      method: 'GET',
      path: '/api/cli/challenge?nonce=' + nonce,
      timeoutMs: Math.min(timeoutMs, 800),
    });
  } catch (error) {
    if (error && error.status === 401) return { legacy: true, unauthorized: true };
    return null;
  }
  if (!challenge || challenge.ok !== true || challenge.cli !== 1 || challenge.profile !== profileId
      || String(challenge.nonce || '') !== nonce || !/^[a-f0-9]{64}$/i.test(String(challenge.signature || ''))) {
    return null;
  }
  const expected = crypto.createHmac('sha256', token).update(nonce).digest('hex');
  const actual = Buffer.from(String(challenge.signature).toLowerCase(), 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (actual.length !== wanted.length || !crypto.timingSafeEqual(actual, wanted)) return null;
  const pong = await httpJson({ port, token, method: 'GET', path: '/api/cli/ping', timeoutMs });
  if (pong && pong.ok && pong.cli && (!pong.profile || pong.profile === profileId)) return { pong };
  return null;
}

function logTail(dataDir, lines = 4) {
  try {
    const file = path.join(dataDir, 'daemon.log');
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    return text.split('\n').filter(Boolean).slice(-lines).map((line) => '  ' + line.slice(0, 200)).join('\n');
  } catch (_) {
    return '';
  }
}

function legacyDaemonError() {
  const error = new Error('检测到正在运行的后台服务版本较旧，缺少命令行接口。请先完全退出对应客户端（或结束后台服务）后重试。');
  error.code = 'LEGACY_DAEMON';
  return error;
}

async function startEphemeralDaemon(ctx) {
  if (!fs.existsSync(DAEMON_SCRIPT)) throw new Error('找不到后台服务脚本: ' + DAEMON_SCRIPT);
  const env = Object.assign({}, process.env, {
    WBSWITCH_PROFILE: ctx.profileId,
    // 插件自己管理临时后台服务的生命周期：禁止“客户端未运行”自动退出，结束后由插件关闭。
    WORKDADDY_CLIENT_EXIT_STOP_MS: '0',
  });
  if (ctx.explicitDataDir) env.WBSWITCH_DATA_DIR = ctx.dataDir;
  // 从 WorkDaddy 拉起的终端可能残留客户端注入的 WBSWITCH_PORT / WBSWITCH_CDP_PORT，
  // 会把临时 daemon 强行绑到别的 profile 端口（且禁用回退），这里清掉让它按自己的 profile 选端口。
  delete env.WBSWITCH_PORT;
  delete env.WBSWITCH_CDP_PORT;
  // 这里是直接用 node 拉起 daemon，不是原生启动器（CodeDaddyLauncher.exe）拉起：
  // 继承来的 WBSWITCH_NATIVE_LAUNCHER 会让 daemon 走启动器授权校验并拒绝启动。
  delete env.WBSWITCH_NATIVE_LAUNCHER;
  let child;
  try {
    child = spawn(process.execPath, ['--experimental-sqlite', DAEMON_SCRIPT], {
      cwd: __dirname,
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (error) {
    throw new Error('无法启动后台服务: ' + ((error && error.message) || error));
  }
  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => { exited = true; exitCode = code; });
  child.on('error', () => { exited = true; exitCode = -1; });
  ctx.child = child;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await delay(250);
    if (exited) {
      // 退出码 0 且已有其它 daemon 持锁：重新探测一次，连上它即可。
      const again = await probeDaemon(ctx.dataDir, ctx.profileId);
      if (again.running && !again.legacy) {
        ctx.child = null;
        ctx.port = again.port;
        ctx.token = again.token;
        ctx.ping = again.ping;
        ctx.ephemeral = false;
        return;
      }
      if (again.running && again.legacy) {
        ctx.child = null;
        throw legacyDaemonError();
      }
      const tail = logTail(ctx.dataDir);
      throw new Error('后台服务启动失败（退出码 ' + exitCode + '）。日志: ' + path.join(ctx.dataDir, 'daemon.log') +
        (tail ? '\n' + tail : ''));
    }
    const token = readApiToken(ctx.dataDir);
    if (!token) continue;
    for (const port of candidatePorts(ctx.dataDir, ctx.profileId)) {
      try {
        const verified = await verifyDaemonOnPort(port, token, ctx.profileId, 600);
        if (verified && verified.pong) {
          ctx.port = port;
          ctx.token = token;
          ctx.ping = verified.pong;
          return;
        }
      } catch (_) {}
    }
  }
  shutdownRuntime(ctx);
  throw new Error('后台服务启动超时（20 秒）。日志: ' + path.join(ctx.dataDir, 'daemon.log'));
}

async function ensureRuntime(ctx) {
  const found = await probeDaemon(ctx.dataDir, ctx.profileId);
  if (found.running) {
    if (found.legacy) throw legacyDaemonError();
    ctx.port = found.port;
    ctx.token = found.token;
    ctx.ping = found.ping;
    ctx.ephemeral = false;
    return ctx;
  }
  await startEphemeralDaemon(ctx);
  ctx.ephemeral = true;
  return ctx;
}

function shutdownRuntime(ctx) {
  if (ctx && ctx.child) {
    const child = ctx.child;
    ctx.child = null;
    try { child.kill(); } catch (_) {}
  }
}

function waitChildExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve(true);
    let done = false;
    let timer = null;
    const onExit = () => finish(true);
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { child.removeListener('exit', onExit); } catch (_) {}
      resolve(value);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

// 临时拉起的后台服务入口会再派生真正监听端口的 daemon 进程，直接 kill 启动器会留下孤儿 daemon。
// 先调用官方 /api/shutdown 让 daemon 与 watchdog 一起退出，等不到退出再回退到 kill。
async function stopRuntime(ctx) {
  if (!ctx || !ctx.child) return;
  const child = ctx.child;
  if (ctx.port && ctx.token) {
    try {
      await httpJson({ port: ctx.port, token: ctx.token, method: 'POST', path: '/api/shutdown', timeoutMs: 2000 });
    } catch (_) {}
    if (await waitChildExit(child, 5000)) {
      ctx.child = null;
      return;
    }
  }
  shutdownRuntime(ctx);
}

async function api(ctx, method, apiPath, body, timeoutMs = 60000) {
  try {
    return await httpJson({ port: ctx.port, token: ctx.token, method, path: apiPath, body: body === undefined ? null : body, timeoutMs });
  } catch (error) {
    if (error && error.status === 401) {
      // 后台服务可能在插件运行期间重启并换了 token，或读到了旧 token：重新读一次再试。
      const token = readApiToken(ctx.dataDir);
      if (token && token !== ctx.token) {
        ctx.token = token;
        return httpJson({ port: ctx.port, token, method, path: apiPath, body: body === undefined ? null : body, timeoutMs });
      }
    }
    throw error;
  }
}

/* ======================= 业务操作 ======================= */

async function fetchAccounts(ctx) {
  const data = await api(ctx, 'GET', '/api/accounts', null, 30000);
  const currentUid = String((data && data.current && data.current.uid) || '');
  const accounts = Array.isArray(data && data.accounts) ? data.accounts.slice() : [];
  const order = Array.isArray(data && data.accountOrder) ? data.accountOrder.map(String) : [];
  if (order.length) {
    const rank = new Map(order.map((uid, index) => [uid, index]));
    accounts.sort((a, b) => {
      const ra = rank.has(String(a.uid)) ? rank.get(String(a.uid)) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(String(b.uid)) ? rank.get(String(b.uid)) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return String(accountDisplayName(a)).localeCompare(String(accountDisplayName(b)), 'zh');
    });
  }
  return { accounts, currentUid, raw: data };
}

async function refreshCreditsFor(ctx, accounts, options = {}) {
  const targets = (accounts || []).filter((account) => account && account.authRejected !== true
    && (options.all || account.credits == null || account.creditsStale === true));
  if (!targets.length) return;
  let next = 0;
  const timeoutMs = options.timeoutMs || 30000;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= targets.length) return;
      const account = targets[index];
      try {
        const result = await api(ctx, 'POST', '/api/credits', { uid: account.uid }, timeoutMs);
        if (result && result.ok) {
          if (typeof result.credits === 'number' && Number.isFinite(result.credits)) account.credits = result.credits;
          account.creditUnlimited = !!result.unlimited;
          if (Array.isArray(result.segments)) account.creditSegments = result.segments;
          if (result.todayUsage && typeof result.todayUsage === 'object') account.todayUsage = result.todayUsage;
          account.creditsStale = false;
          account.creditsFresh = true;
          delete account.creditsError;
        }
      } catch (error) {
        if (error && error.status === 401) {
          account.authRejected = true;
          account.creditsError = '登录过期';
        } else if (!account.creditsError) {
          account.creditsError = error && error.message ? truncateDisplay(error.message, 18) : '查询失败';
        }
      }
    }
  };
  const concurrency = Math.min(3, targets.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

async function runCheck(ctx, query, options = {}) {
  const { accounts, currentUid } = await fetchAccounts(ctx);
  if (!accounts.length) throw new Error('还没有备份账号：请先打开一次客户端并登录账号');
  let targets = accounts;
  if (query) {
    const matches = resolveAccountQuery(accounts, query);
    if (!matches.length) throw new Error('未找到匹配账号: ' + query);
    if (matches.length > 1) throw new Error('匹配到多个账号，请输入更精确的条件: ' + query);
    targets = matches;
  }
  const response = await api(ctx, 'POST', '/api/cli/checkin', query ? { uid: targets[0].uid } : {}, 300000);
  const results = Array.isArray(response && response.results) ? response.results : [];
  const resultsByUid = new Map(results.map((item) => [String(item.uid), item]));
  targets.forEach((account) => {
    const result = resultsByUid.get(String(account.uid));
    if (result && (result.reason === 'auth-expired' || result.code === 401)) account.authRejected = true;
  });
  const summary = checkinSummary(targets.map((account) => resultsByUid.get(String(account.uid))));
  const issues = [];
  targets.forEach((account) => {
    const status = checkinResultStatus(resultsByUid.get(String(account.uid)));
    if (!status.detail) return;
    issues.push({ name: accountDisplayName(account), expired: status.expired, detail: status.detail });
  });
  const summaryParts = [`**共 ${targets.length} 个账号**`, '成功 ' + summary.success, '已签到 ' + summary.already];
  summaryParts.push(summary.expired ? `失败 ${summary.failed}（登录过期 ${summary.expired}）` : `失败 ${summary.failed}`);
  if (summary.inactive) summaryParts.push(`未开放 ${summary.inactive}`);
  if (options.auto) {
    const blocks = ['## WorkDaddy 自动签到', '> ' + summaryParts.join(' · ')];
    if (issues.length) {
      blocks.push(issues.map((issue) => `> ${issue.expired ? '登录过期' : '失败'} · **${issue.name}**：${issue.detail}`).join('\n'));
    }
    return {
      ok: true,
      auto: true,
      summary,
      text: blocks.join('\n\n'),
    };
  }
  await refreshCreditsFor(ctx, targets, { all: true, timeoutMs: 30000 });
  const rows = buildAccountRows(targets, currentUid, {
    checkinResolver: (account) => checkinResultStatus(resultsByUid.get(String(account.uid))),
    staleMark: false,
  });
  const table = renderMarkdownTable(TABLE_COLUMNS, rows);
  const reportSummaryParts = [`**共 ${targets.length} 个账号**`, ...totalsParts(targets), ...summaryParts.slice(1)];
  const summaryLine = '> ' + reportSummaryParts.join(' · ');
  const blocks = [
    '## WorkDaddy 签到报告',
    table,
    summaryLine,
  ];
  if (issues.length) blocks.push(issues.map((issue) => `> ${issue.expired ? '登录过期' : '失败'} · **${issue.name}**：${issue.detail}`).join('\n'));
  const text = blocks.join('\n\n');
  return {
    ok: true,
    text,
    summary,
    accounts: targets.map((account, index) => {
      const result = resultsByUid.get(String(account.uid)) || null;
      const status = checkinResultStatus(result);
      const credits = creditsCell(account, { staleMark: false });
      const today = todayUsageCell(account);
      const rate = rateLimitCell(account);
      return {
        index: index + 1,
        uid: String(account.uid),
        current: String(account.uid) === String(currentUid || ''),
        name: accountDisplayName(account),
        phone: accountPhoneText(account),
        checkinStatus: status.text,
        checkinOk: !!(result && result.ok),
        credits: typeof account.credits === 'number' ? account.credits : null,
        creditUnlimited: !!account.creditUnlimited,
        creditsText: credits.text,
        todayUsage: today.text === '-' ? null : Number(account.todayUsage.used),
        todayUsageText: today.text,
        rateLimit: rate.text,
        rateLimitCount: activeRateLimits(account).length,
        authRejected: account.authRejected === true,
      };
    }),
  };
}

async function runList(ctx, options = {}) {
  const { accounts, currentUid } = await fetchAccounts(ctx);
  if (!accounts.length) throw new Error('还没有备份账号：请先打开一次客户端并登录账号');
  if (options.refresh !== false) await refreshCreditsFor(ctx, accounts, { all: false, timeoutMs: 15000 });
  const rows = buildAccountRows(accounts, currentUid, { staleMark: true });
  const table = renderMarkdownTable(TABLE_COLUMNS, rows);
  const current = accounts.find((account) => String(account.uid) === String(currentUid || '')) || null;
  const summaryParts = [`**共 ${accounts.length} 个账号**`];
  if (current) summaryParts.push(`当前账号：${accountDisplayName(current)}`);
  summaryParts.push(...totalsParts(accounts));
  const hintLine = '> 输入 `/switch` 用上下键选账号后回车填入序号，或直接输入 `/switch <序号>` 切换';
  const summaryLine = '> ' + summaryParts.join(' · ') + '\n>\n' + hintLine;
  const text = ['## WorkDaddy 账号列表', table, summaryLine].join('\n\n');
  return {
    ok: true,
    text,
    currentUid,
    accounts: accounts.map((account, index) => {
      const credits = creditsCell(account, { staleMark: true });
      const today = todayUsageCell(account);
      const rate = rateLimitCell(account);
      const isCurrent = String(account.uid) === String(currentUid || '');
      const name = accountDisplayName(account);
      const phone = accountPhoneText(account);
      const pickerLabel = phone ? `${name} · ${phone}` : name;
      let pickerDescription;
      if (account.authRejected === true) {
        pickerDescription = '登录过期 · 需重新登录' + (isCurrent ? ' · 当前' : '');
      } else {
        const descParts = [CREDITS_LABEL + ' ' + credits.text];
        if (today.text !== '-') descParts.push('今日消耗 ' + today.text);
        descParts.push(rate.text === '正常' ? '限流正常' : '限流 ' + rate.text);
        if (isCurrent) descParts.push('当前');
        pickerDescription = descParts.join(' · ');
      }
      return {
        index: index + 1,
        uid: String(account.uid),
        current: isCurrent,
        name,
        phone,
        label: formatSwitchLabel(account, currentUid),
        pickerLabel,
        pickerDescription,
        credits: typeof account.credits === 'number' ? account.credits : null,
        creditUnlimited: !!account.creditUnlimited,
        creditsText: credits.text,
        todayUsage: today.text === '-' ? null : Number(account.todayUsage.used),
        todayUsageText: today.text,
        rateLimit: rate.text,
        rateLimitCount: activeRateLimits(account).length,
        authRejected: account.authRejected === true,
      };
    }),
  };
}

/* ======================= 切换后同步 CLI 登录文件 ======================= */

function cliSharedAuthDir(platform = process.platform, env = process.env, homedir = os.homedir) {
  const home = String(env.USERPROFILE || env.HOME || homedir() || '').trim() || homedir();
  if (platform === 'win32') return path.join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  return path.join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

/**
 * 官方 CLI 自己的登录文件路径：优先 CODEBUDDY_AUTH_FILE_PATH（与 CLI 的解析规则一致），
 * 否则用默认的 <共享目录>/auth/<authId>.info（CLI 与 IDE 共用共享数据目录但文件名不同）。
 */
function resolveCliAuthFile(options = {}) {
  const env = options.env || process.env;
  const explicit = String(env.CODEBUDDY_AUTH_FILE_PATH || '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (explicit && path.isAbsolute(explicit)) return path.resolve(explicit);
  const dir = options.authDir || cliSharedAuthDir(options.platform, env, options.homedir);
  const authId = String(options.authId || env.CODEBUDDY_AUTH_ID || DEFAULT_CLI_AUTH_ID).trim();
  return path.join(dir, authId + '.info');
}

function sameFilePath(a, b) {
  const na = path.resolve(String(a || ''));
  const nb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * 把 WorkDaddy 切号后的登录会话同步到官方 CLI 正在监听的登录文件，
 * 让运行中的 `codebuddy` 立即（watcher 防抖后）重载新账号，无需重启。
 */
function syncCliAuthFile(options = {}) {
  const source = String(options.source || '');
  const target = String(options.target || '');
  if (!source || !target) return { synced: false, skipped: true, reason: 'missing-path' };
  if (sameFilePath(source, target)) return { synced: false, skipped: true, target, reason: 'same-file' };
  let content = '';
  try { content = fs.readFileSync(source, 'utf8'); } catch (error) {
    return { synced: false, ok: false, target, error: '读取登录文件失败: ' + ((error && error.message) || error) };
  }
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || !parsed.account || !parsed.auth) {
      return { synced: false, ok: false, target, error: '登录文件内容无效' };
    }
  } catch (error) {
    return { synced: false, ok: false, target, error: '登录文件不是有效 JSON' };
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 官方 CLI 用 *.logged-out 标记“用户已主动登出”，留着会让它忽略新写入的会话。
    try { fs.unlinkSync(target + '.logged-out'); } catch (_) {}
    const temp = target + '.wdd-' + process.pid + '.tmp';
    fs.writeFileSync(temp, content, { mode: 0o600 });
    fs.renameSync(temp, target);
    try { fs.chmodSync(target, 0o600); } catch (_) {}
    return { synced: true, ok: true, target };
  } catch (error) {
    return { synced: false, ok: false, target, error: '写入登录文件失败: ' + ((error && error.message) || error) };
  }
}

async function runSwitch(ctx, options = {}) {
  const { accounts, currentUid } = await fetchAccounts(ctx);
  if (!accounts.length) throw new Error('还没有备份账号：请先打开一次客户端并登录账号');
  let target = null;
  if (options.uid) {
    target = accounts.find((account) => String(account.uid) === String(options.uid));
    if (!target) throw new Error('账号不存在: ' + options.uid);
  } else {
    const query = String(options.query || '').trim();
    if (!query) throw new Error('请指定要切换的账号（序号 / 手机号 / 昵称 / uid）');
    const matches = resolveAccountQuery(accounts, query);
    if (!matches.length) throw new Error('未找到匹配账号: ' + query);
    if (matches.length > 1) {
      throw new Error('匹配到多个账号，请输入更精确的条件: ' +
        matches.map((a) => `${accountDisplayName(a)}(${accountPhoneText(a) || a.uid})`).join(' / '));
    }
    target = matches[0];
  }
  const name = accountDisplayName(target);
  const phone = accountPhoneText(target);
  const credits = creditsCell(target, { staleMark: true });
  const today = todayUsageCell(target);
  const rate = rateLimitCell(target);
  const metaParts = [];
  if (phone) metaParts.push('手机号 ' + phone);
  metaParts.push(CREDITS_LABEL + ' ' + credits.text);
  if (today.text !== '-') metaParts.push('今日消耗 ' + today.text);
  if (rate.text !== '-') metaParts.push(rate.text === '正常' ? '限流正常' : '限流 ' + rate.text);
  const metaLine = metaParts.join(' · ');
  const sameAccount = String(target.uid) === String(currentUid || '');
  // 已是当前账号也必须请求 daemon：官方 CLI 登录文件可能还停在另一个账号，或凭据比
  // CodeDaddy 当前会话旧。新版 daemon 的 /api/cli/switch 是幂等的，会按官方格式把 CLI
  // 登录文件对齐到当前账号（保留 id/converted/扁平字段）；旧版 daemon 或 daemon 没有
  // 对齐、或本进程另有显式 --auth-target 时才由桥接兜底做一次原始文件同步。
  const response = await api(ctx, 'POST', '/api/cli/switch', { uid: target.uid }, 180000);
  const resolvedName = accountDisplayName(Object.assign({}, target, { nickname: response.nickname || target.nickname }));
  const wddAuthFile = String(ctx.ping && ctx.ping.authFile || '') || path.join(ctx.dataDir, 'native-current.info');
  const cliAuthFile = ctx.cliAuthTarget || resolveCliAuthFile();
  const daemonCliFile = String(response.cliAuthFile || '');
  const cliFileAgrees = !daemonCliFile || !ctx.cliAuthTarget || sameFilePath(daemonCliFile, ctx.cliAuthTarget);
  let sync;
  if (response.ok === true && response.cliAuthSynced === true && cliFileAgrees) {
    // 新版 daemon 在切号/对齐时已经把 CodeDaddy 宿主登录态与官方 CLI 登录文件一起切换（含格式对齐）。
    sync = { synced: true, ok: true, target: daemonCliFile || cliAuthFile };
  } else if (response.ok === true && response.unchanged === true && cliFileAgrees && daemonCliFile) {
    // daemon 已幂等对齐但 CLI 登录文件仍不一致：如实报告，不能退回原始字节覆盖把格式写坏。
    sync = { synced: false, ok: false, target: daemonCliFile, error: '官方 CLI 登录文件与当前账号不一致' };
  } else {
    sync = syncCliAuthFile({ source: wddAuthFile, target: cliAuthFile });
  }
  const unchanged = response.unchanged === true || sameAccount;
  const syncedHint = sync.synced ? '（已同步官方 CLI 登录文件）' : '';
  if (unchanged) {
    let syncLine = '无需切换';
    if (sync.synced) {
      syncLine = '已是 CodeDaddy 当前账号，已同步官方 CLI 登录文件到该账号';
    } else if (sync.skipped && sync.reason === 'same-file') {
      syncLine = '已是 CodeDaddy 当前账号，官方 CLI 正在直接读取该登录文件';
    } else if (sync.error) {
      syncLine = '已是 CodeDaddy 当前账号，但官方 CLI 登录文件同步失败: ' + sync.error;
    }
    return {
      ok: true,
      unchanged: true,
      uid: String(target.uid),
      name: resolvedName,
      phone,
      metaLine,
      syncLine,
      offline: !!response.offline,
      cliAuthSynced: !!sync.synced,
      cliAuthFile: sync.target || cliAuthFile,
      cliAuthError: sync.error || '',
      text: [`## 已是当前账号 · ${resolvedName}`, `> ${metaLine}`, `> ${syncLine}`].join('\n\n'),
      plainText: `已是当前账号：${resolvedName}${phone ? ' · ' + phone : ''}${syncedHint}`,
    };
  }
  let syncLine;
  if (sync.synced) {
    syncLine = response.offline
      ? '官方 CLI 登录文件已同步（当前会话自动切换）· 客户端下次打开时生效'
      : '官方 CLI 登录文件已同步，当前会话自动切换到该账号';
  } else if (sync.skipped && sync.reason === 'same-file') {
    syncLine = '官方 CLI 正在直接读取该登录文件，当前会话自动切换';
  } else if (sync.error) {
    syncLine = '官方 CLI 登录文件同步失败: ' + sync.error;
  } else {
    syncLine = response.offline ? '已写入登录文件，客户端下次打开时自动生效' : '已切换账号';
  }
  const text = [`## 已切换账号 · ${resolvedName}`, `> ${metaLine}`, `> ${syncLine}`].join('\n\n');
  const plainText = [`已切换账号：${resolvedName}${phone ? ' · ' + phone : ''}`, metaLine, syncLine].join('\n');
  return {
    ok: true,
    uid: String(target.uid),
    name: resolvedName,
    phone,
    metaLine,
    syncLine,
    offline: !!response.offline,
    nativeSwitched: !!response.nativeSwitched,
    cliAuthSynced: !!sync.synced,
    cliAuthFile: sync.target || cliAuthFile,
    cliAuthError: sync.error || '',
    text,
    plainText,
  };
}

/** 各账号当前生效的限流模型与解除时间。 */
async function runLimits(ctx) {
  const { accounts, currentUid } = await fetchAccounts(ctx);
  if (!accounts.length) throw new Error('还没有备份账号：请先打开一次客户端并登录账号');
  const now = Date.now();
  const columns = [
    { title: '账号', align: 'left' },
    { title: '模型', align: 'left' },
    { title: '类型', align: 'left' },
    { title: '解除时间', align: 'left' },
    { title: '剩余', align: 'left' },
  ];
  const rows = [];
  let limitedAccounts = 0;
  for (const account of accounts) {
    const limits = activeRateLimits(account, now);
    if (!limits.length) continue;
    limitedAccounts += 1;
    const label = accountLabelWithCurrent(account, String(account.uid) === String(currentUid || ''));
    for (const record of limits) {
      const resetAt = record.resetAt ? Number(record.resetAt) : 0;
      const hasReset = resetAt && Number.isFinite(resetAt);
      rows.push([
        { text: label },
        { text: String(record.modelName || record.modelId || '未知模型') },
        { text: Number(record.reasonCode) === 6004 ? '用量限制' : '频率限制' },
        { text: hasReset ? formatLocalTime(resetAt) : '时间未知' },
        { text: hasReset ? (formatDuration(resetAt - now) || '即将解除') : '-' },
      ]);
    }
  }
  if (!rows.length) {
    return {
      ok: true,
      text: ['## WorkDaddy 限流状态', '> 当前没有账号被限流'].join('\n\n'),
      accountCount: 0,
      recordCount: 0,
    };
  }
  const table = renderMarkdownTable(columns, rows);
  const summaryLine = `> **${limitedAccounts} 个账号受限** · 共 ${rows.length} 条限流记录 · 输入 \`/switch\` 可切换到未受限账号`;
  return {
    ok: true,
    text: ['## WorkDaddy 限流状态', table, summaryLine].join('\n\n'),
    accountCount: limitedAccounts,
    recordCount: rows.length,
  };
}

/* ======================= 历史用量 ======================= */

function parseDateKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isFinite(date.getTime()) ? date : null;
}

function dateKeyFromUtc(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function shortDateLabel(dateKey) {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  return match ? `${match[1]}-${match[2]}` : String(dateKey || '');
}

function historyDateKeys(from, to) {
  const start = parseDateKey(from);
  const end = parseDateKey(to);
  if (!start || !end || start.getTime() > end.getTime()) return [];
  const keys = [];
  for (const cursor = new Date(start.getTime()); cursor.getTime() <= end.getTime(); cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    keys.push(dateKeyFromUtc(cursor));
  }
  return keys;
}

function parseHistoryDays(value) {
  const raw = String(value == null ? '' : value).trim().replace(/[天日]|days?/gi, '').trim();
  if (!raw) return 7;
  const days = Number(raw);
  if (![7, 30, 90].includes(days)) throw new Error('天数只支持 7 / 30 / 90（默认 7）');
  return days;
}

function padStartDisplay(text, width) {
  const value = String(text == null ? '' : text);
  const diff = width - displayWidth(value);
  return diff > 0 ? ' '.repeat(diff) + value : value;
}

/** 条形长度：按最大值等比缩放到 width 格，非零至少 1 格。 */
function barLength(value, max, width) {
  if (!(value > 0) || !(max > 0) || !(width > 0)) return 0;
  return Math.max(1, Math.min(width, Math.round((value / max) * width)));
}

function formatShare(part, total) {
  if (!(total > 0) || !(part > 0)) return '0.0%';
  return ((part / total) * 100).toFixed(1) + '%';
}

/** 纵轴上限取整：1 / 1.2 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8 × 10^n。 */
function niceAxisMax(value) {
  if (!(value > 0) || !Number.isFinite(value)) return 0;
  const exponent = Math.floor(Math.log10(value));
  const base = Math.pow(10, exponent);
  const fraction = value / base;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const step = steps.find((item) => fraction <= item + 1e-9) || 10;
  return step * base;
}

/**
 * 横向条形图（等宽文本，由调用方放进 Markdown 代码块保持对齐）。
 * 除积分标签左侧的四芒星外不使用任何图标，条形只用实心块字符绘制。
 */
function renderBarChart(spec) {
  const options = spec || {};
  const rows = Array.isArray(options.rows) ? options.rows : [];
  if (!rows.length) return '';
  const barWidth = Math.max(8, Number(options.barWidth) || 24);
  const hasTag = rows.some((row) => String(row.tag == null ? '' : row.tag).trim() !== '');
  const hasShare = rows.some((row) => String(row.share == null ? '' : row.share).trim() !== '');
  const hasSuffix = rows.some((row) => String(row.suffix == null ? '' : row.suffix).trim() !== '');
  const labelTitle = String(options.labelTitle == null ? '' : options.labelTitle);
  const valueTitle = String(options.valueTitle == null ? '积分' : options.valueTitle);
  const barTitle = String(options.barTitle == null ? '分布' : options.barTitle);
  const suffixTitle = String(options.suffixTitle == null ? '调用' : options.suffixTitle);
  const labelWidth = rows.reduce((max, row) => Math.max(max, displayWidth(row.label)), displayWidth(labelTitle));
  const tagWidth = hasTag ? rows.reduce((max, row) => Math.max(max, displayWidth(row.tag)), displayWidth('标注')) : 0;
  const valueWidth = rows.reduce((max, row) => Math.max(max, displayWidth(row.valueText)), Math.max(6, displayWidth(valueTitle)));
  const shareWidth = hasShare ? rows.reduce((max, row) => Math.max(max, displayWidth(row.share)), displayWidth('占比')) : 0;
  const suffixWidth = hasSuffix ? rows.reduce((max, row) => Math.max(max, displayWidth(row.suffix)), displayWidth(suffixTitle)) : 0;
  const maxValue = Number(options.max) > 0
    ? Number(options.max)
    : rows.reduce((max, row) => Math.max(max, Number(row.value) || 0), 0);

  const headCells = [padEndDisplay(labelTitle, labelWidth)];
  if (hasTag) headCells.push(padEndDisplay('标注', tagWidth));
  headCells.push(padStartDisplay(valueTitle, valueWidth));
  headCells.push(padEndDisplay(barTitle, barWidth));
  if (hasShare) headCells.push(padStartDisplay('占比', shareWidth));
  if (hasSuffix) headCells.push(padEndDisplay(suffixTitle, suffixWidth));
  const lines = [('  ' + headCells.join('  ')).replace(/[ \t]+$/g, '')];

  for (const row of rows) {
    const value = Number(row.value) || 0;
    const length = barLength(value, maxValue, barWidth);
    const cells = [padEndDisplay(String(row.label == null ? '' : row.label), labelWidth)];
    if (hasTag) cells.push(padEndDisplay(String(row.tag == null ? '' : row.tag), tagWidth));
    cells.push(padStartDisplay(String(row.valueText == null ? formatNumber(value) : row.valueText), valueWidth));
    cells.push(padEndDisplay('█'.repeat(length), barWidth));
    if (hasShare) cells.push(padStartDisplay(String(row.share == null ? '' : row.share), shareWidth));
    if (hasSuffix) cells.push(padEndDisplay(String(row.suffix == null ? '' : row.suffix), suffixWidth));
    lines.push(('  ' + cells.join('  ')).replace(/[ \t]+$/g, ''));
  }
  return lines.join('\n');
}

/**
 * 纵向柱状图（按天的消耗趋势）：左侧数值刻度 + 轴线 + 8 级块字符柱体 + 日期刻度。
 * 高度固定为 height 格，底部基线对齐；数值为 0 的日期留空。
 */
function renderColumnChart(points, options) {
  const list = Array.isArray(points) ? points.filter((point) => point && typeof point === 'object') : [];
  if (!list.length) return '';
  const height = Math.max(3, Number(options && options.height) || 5);
  const levels = 8;
  const rawMax = list.reduce((max, point) => Math.max(max, Number(point.value) || 0), 0);
  if (!(rawMax > 0)) return '';
  const scaleMax = niceAxisMax(rawMax) || rawMax;
  const totals = list.map((point) => {
    const value = Number(point.value) || 0;
    if (!(value > 0)) return 0;
    const eighths = Math.round((value / scaleMax) * height * levels);
    return Math.max(1, Math.min(height * levels, eighths));
  });
  const glyphs = ['', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
  const tickTexts = [];
  for (let row = 0; row < height; row += 1) tickTexts.push(formatNumber(scaleMax * (height - row) / height));
  tickTexts.push(formatNumber(0));
  const axisWidth = tickTexts.reduce((max, text) => Math.max(max, displayWidth(text)), 0);
  const lines = [];
  for (let row = 0; row < height; row += 1) {
    const base = (height - 1 - row) * levels;
    let bar = '';
    for (const total of totals) {
      const remainder = total - base;
      if (remainder <= 0) bar += ' ';
      else if (remainder >= levels) bar += '█';
      else bar += glyphs[remainder];
    }
    lines.push(('  ' + padStartDisplay(tickTexts[row], axisWidth) + ' ┤ ' + bar).replace(/[ \t]+$/g, ''));
  }
  lines.push('  ' + padStartDisplay(tickTexts[height], axisWidth) + ' ┼─' + '─'.repeat(list.length));

  // 日期刻度：优先两端，再按空间补中间日期（都是 MM-DD ASCII 字符，按列宽放置）。
  const cells = new Array(list.length).fill(' ');
  let used = 0;
  const place = (label, start) => {
    const text = String(label == null ? '' : label);
    if (!text) return false;
    const from = Math.max(0, Math.min(list.length - text.length, start));
    for (let i = 0; i < text.length; i += 1) {
      if (cells[from + i] !== ' ') return false;
    }
    for (let i = 0; i < text.length; i += 1) cells[from + i] = text[i];
    used += text.length;
    return true;
  };
  const lastLabel = String(list[list.length - 1].label || '');
  const firstLabel = String(list[0].label || '');
  if (place(lastLabel, list.length - lastLabel.length)) place(firstLabel, 0);
  if (list.length >= 21 && used + 10 <= list.length) {
    const middle = list[Math.floor((list.length - 1) / 2)];
    place(String(middle.label || ''), Math.floor((list.length - String(middle.label || '').length) / 2));
  }
  const axisPrefix = '  ' + ' '.repeat(axisWidth) + '   ';
  lines.push(axisPrefix + cells.join('').replace(/[ \t]+$/g, ''));
  return lines.join('\n');
}

/** 把 /api/credit-stats 的结果汇总成带图表的 Markdown 报告（每日/每周趋势 + 账号消耗）。 */
function buildHistoryReport(data, options = {}) {
  const days = Number(options.days) || 7;
  const payload = data && typeof data === 'object' ? data : {};
  const from = String(payload.from || '');
  const to = String(payload.to || '');
  const dailyRows = Array.isArray(payload.daily) ? payload.daily.filter((row) => row && typeof row.date === 'string') : [];
  const failures = Array.isArray(payload.failures) ? payload.failures.filter((item) => item && typeof item === 'object') : [];
  const nameByUid = new Map();
  for (const account of Array.isArray(payload.accounts) ? payload.accounts : []) {
    if (!account || !account.uid) continue;
    const name = String(account.nickname || '').trim();
    if (name) nameByUid.set(String(account.uid), name);
  }
  for (const row of dailyRows) {
    const uid = String(row.uid || '');
    if (uid && !nameByUid.has(uid)) nameByUid.set(uid, '');
  }
  for (const failure of failures) {
    const uid = String(failure.uid || '');
    const name = String(failure.nickname || '').trim();
    if (uid && name && !nameByUid.get(uid)) nameByUid.set(uid, name);
  }
  const accountName = (uid) => nameByUid.get(String(uid || '')) || String(uid || '未知账号');

  let dateKeys = historyDateKeys(from, to);
  if (!dateKeys.length) {
    dateKeys = Array.from(new Set(dailyRows.map((row) => row.date))).sort();
  }
  const dateSet = new Set(dateKeys);
  const perDate = new Map(dateKeys.map((key) => [key, { used: 0, count: 0 }]));
  const perAccount = new Map();
  let totalUsed = 0;
  let totalCalls = 0;
  for (const row of dailyRows) {
    const date = String(row.date);
    if (dateSet.size && !dateSet.has(date)) continue;
    const usedValue = Number(row.used);
    const countValue = Number(row.count);
    const used = Number.isFinite(usedValue) && usedValue > 0 ? usedValue : 0;
    const count = Number.isFinite(countValue) && countValue > 0 ? Math.floor(countValue) : 0;
    if (!perDate.has(date)) perDate.set(date, { used: 0, count: 0 });
    const day = perDate.get(date);
    day.used += used;
    day.count += count;
    const uid = String(row.uid || '');
    if (!perAccount.has(uid)) perAccount.set(uid, { uid, used: 0, count: 0 });
    const account = perAccount.get(uid);
    account.used += used;
    account.count += count;
    totalUsed += used;
    totalCalls += count;
  }
  const span = Math.max(1, dateKeys.length || days);

  let peakKey = '';
  let peakUsed = 0;
  perDate.forEach((value, key) => {
    if (value.used > peakUsed) { peakUsed = value.used; peakKey = key; }
  });

  const accountItems = Array.from(perAccount.values()).sort((a, b) => {
    const diff = b.used - a.used;
    if (diff !== 0) return diff;
    if (b.count !== a.count) return b.count - a.count;
    return accountName(a.uid).localeCompare(accountName(b.uid), 'zh');
  });

  const blocks = ['## WorkDaddy 积分消耗'];
  const rangeText = from && to ? `${from} ~ ${to}` : '';
  blocks.push('> ' + [`统计周期${rangeText ? ' ' + rangeText : ''}`, `近 ${days} 天`].join(' · '));

  const kpiTable = renderMarkdownTable([
    { title: CREDIT_ICON + ' 总消耗', align: 'right' },
    { title: '日均消耗', align: 'right' },
    { title: '调用次数', align: 'right' },
    { title: '单日最高', align: 'right' },
  ], [[
    { text: formatNumber(totalUsed) },
    { text: formatNumber(totalUsed / span) },
    { text: String(totalCalls) },
    { text: peakKey && peakUsed > 0 ? `${shortDateLabel(peakKey)} · ${formatNumber(peakUsed)}` : '-' },
  ]]);
  blocks.push(kpiTable);

  // 趋势图：7 天用每日横向条形，30 天用每日纵向柱状，90 天用每周横向条形；无消耗时只显示空状态提示。
  if (totalUsed > 0 && days > 31) {
    const weeklyRows = [];
    for (let end = dateKeys.length - 1; end >= 0; end -= 7) {
      const start = Math.max(0, end - 6);
      const keys = dateKeys.slice(start, end + 1);
      if (!keys.length) continue;
      let used = 0;
      let count = 0;
      for (const key of keys) {
        const day = perDate.get(key);
        if (!day) continue;
        used += day.used;
        count += day.count;
      }
      const isCurrentWeek = to && keys.includes(to);
      weeklyRows.push({
        label: shortDateLabel(keys[0]) + ' ~ ' + shortDateLabel(keys[keys.length - 1]),
        tag: isCurrentWeek ? '本周' : '',
        value: used,
        valueText: formatNumber(used),
        suffix: count + ' 次',
      });
    }
    if (weeklyRows.some((row) => row.value > 0)) {
      const maxWeek = weeklyRows.reduce((max, row) => Math.max(max, row.value), 0);
      blocks.push('### 每周消耗');
      blocks.push('```\n' + renderBarChart({
        labelTitle: '周区间',
        valueTitle: CREDIT_ICON + ' 积分',
        barTitle: '每周消耗',
        suffixTitle: '调用',
        rows: weeklyRows,
        max: maxWeek,
        barWidth: 24,
      }) + '\n```');
    }
  } else if (totalUsed > 0 && days > 7 && dateKeys.length > 14) {
    const points = dateKeys.map((key) => {
      const day = perDate.get(key) || { used: 0, count: 0 };
      return { label: shortDateLabel(key), value: day.used, count: day.count };
    });
    const columnChart = renderColumnChart(points, { height: 5 });
    if (columnChart) {
      blocks.push('### 每日消耗');
      blocks.push('```\n' + columnChart + '\n```');
    }
  } else if (totalUsed > 0 && dateKeys.length) {
    const dailyBars = [];
    for (let index = dateKeys.length - 1; index >= 0; index -= 1) {
      const key = dateKeys[index];
      const day = perDate.get(key) || { used: 0, count: 0 };
      dailyBars.push({
        label: shortDateLabel(key),
        tag: key === to ? '今天' : (key === peakKey && peakUsed > 0 ? '最高' : ''),
        value: day.used,
        valueText: formatNumber(day.used),
        suffix: day.count + ' 次',
      });
    }
    blocks.push('### 每日消耗');
    blocks.push('```\n' + renderBarChart({
      labelTitle: '日期',
      valueTitle: CREDIT_ICON + ' 积分',
      barTitle: '每日消耗',
      suffixTitle: '调用',
      rows: dailyBars,
      max: peakUsed,
      barWidth: 24,
    }) + '\n```');
  }

  if (accountItems.length && totalUsed > 0) {
    const accountBars = accountItems.map((item) => ({
      label: truncateDisplay(accountName(item.uid), 14),
      value: item.used,
      valueText: formatNumber(item.used),
      share: formatShare(item.used, totalUsed),
      suffix: item.count + ' 次',
    }));
    blocks.push('### 账号消耗');
    blocks.push('```\n' + renderBarChart({
      labelTitle: '账号',
      valueTitle: CREDIT_ICON + ' 积分',
      barTitle: '占比分布',
      suffixTitle: '调用',
      rows: accountBars,
      max: totalUsed,
      barWidth: 24,
    }) + '\n```');
  }

  if (!dailyRows.length) blocks.push(`> 近 ${days} 天暂无消耗记录`);
  if (failures.length) {
    blocks.push(failures.map((failure) => {
      const label = String(failure.nickname || '').trim() || accountName(failure.uid);
      return `> 查询失败 · **${label}**：${String(failure.error || '记录未完整获取 请稍后重试')}`;
    }).join('\n'));
  }
  return {
    ok: true,
    text: blocks.join('\n\n'),
    days,
    from,
    to,
    totalUsed: Math.round(totalUsed * 100) / 100,
    totalCalls,
    accounts: accountItems.map((item) => ({
      uid: item.uid,
      name: accountName(item.uid),
      used: Math.round(item.used * 100) / 100,
      count: item.count,
    })),
    failures,
  };
}

async function runHistory(ctx, daysArg) {
  const days = parseHistoryDays(daysArg);
  const data = await api(ctx, 'GET', '/api/credit-stats?days=' + days, undefined, 240000);
  if (!data || data.ok === false) throw new Error((data && data.error) || '查询积分历史失败');
  return buildHistoryReport(data, { days });
}

/* ======================= 插件自动更新 ======================= */

function loadLocalPluginInstaller() {
  const modulePath = path.join(__dirname, 'codebuddy-cli-plugin-install.js');
  return require(modulePath);
}

function resolvePluginConfigDir(options = {}) {
  try {
    return loadLocalPluginInstaller().resolveConfigDir('', options.env || process.env);
  } catch (_) {
    return path.join(os.homedir(), '.codebuddy');
  }
}

/** 把已安装插件同步到随包插件版本（不联网、只比对两个小文件；未安装/已是最新时不写盘）。 */
function syncInstalledPluginFromLocal(options = {}) {
  try {
    const installer = loadLocalPluginInstaller();
    return installer.autoUpdateInstalledPlugin({
      configDir: options.configDir || resolvePluginConfigDir(options),
      sourceDir: options.sourceDir || path.join(__dirname, 'codebuddy-cli-plugin'),
      bridge: options.bridge || __filename,
      node: options.node || process.execPath,
      dataDir: options.dataDir || '',
      env: options.env || process.env,
    });
  } catch (error) {
    return { ok: false, updated: false, error: (error && error.message) || String(error) };
  }
}

function pluginRawBases(env = process.env) {
  const bases = [];
  const add = (value) => {
    const base = String(value || '').trim().replace(/\/+$/, '');
    if (base && !bases.includes(base)) bases.push(base);
  };
  const explicit = String(env.WDD_RAW_BASE || '').trim();
  for (const part of explicit.split(/[\s,]+/)) add(part);
  const repo = String(env.WDD_REPO || '').trim() || DEFAULT_PLUGIN_REPO;
  add('https://raw.githubusercontent.com/' + repo + '/master');
  return bases;
}

function isLoopbackUrl(parsed) {
  const host = String(parsed && parsed.hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function assertSafeRemoteUrl(parsed) {
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && isLoopbackUrl(parsed)) return;
  throw new Error('更新源必须是 HTTPS（本机回环调试除外）');
}

function fetchText(url, options = {}) {
  return new Promise((resolve, reject) => {
    const timeoutMs = Math.max(200, Number(options.timeoutMs) || 4000);
    const maxBytes = Math.max(1024, Number(options.maxBytes) || MAX_REMOTE_FILE_BYTES);
    const redirects = options.redirects == null ? 3 : Number(options.redirects);
    let parsed;
    try {
      parsed = new URL(String(url));
      assertSafeRemoteUrl(parsed);
    } catch (error) { reject(error); return; }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(parsed, {
      timeout: timeoutMs,
      headers: { 'User-Agent': 'WorkDaddy-CLI-Plugin', 'Cache-Control': 'no-cache' },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        let nextUrl = '';
        try { nextUrl = new URL(res.headers.location, parsed).toString(); } catch (_) {}
        if (!nextUrl) { reject(new Error('更新源重定向地址无效')); return; }
        fetchText(nextUrl, Object.assign({}, options, { timeoutMs, maxBytes, redirects: redirects - 1 })).then(resolve, reject);
        return;
      }
      const chunks = [];
      let total = 0;
      let failed = false;
      res.on('data', (chunk) => {
        if (failed) return;
        total += chunk.length;
        if (total > maxBytes) {
          failed = true;
          req.destroy();
          reject(new Error('下载内容超过大小上限'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (failed) return;
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(text);
        else reject(new Error('HTTP ' + res.statusCode));
      });
    });
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
    req.on('error', (error) => reject(error));
  });
}

function validateRemoteManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('插件清单无效');
  if (manifest.name !== 'workdaddy') throw new Error('插件清单 name 不匹配');
  if (typeof manifest.version !== 'string' || !PLUGIN_SAFE_VERSION_RE.test(manifest.version)) {
    throw new Error('插件清单 version 无效');
  }
  const files = manifest.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('插件清单缺少 files 校验表');
  for (const required of REMOTE_REQUIRED_HASHES) {
    if (!/^[a-f0-9]{64}$/i.test(String(files[required] || ''))) {
      throw new Error('插件清单缺少校验值: ' + required);
    }
  }
  return manifest;
}

async function fetchRemotePluginManifest(options = {}) {
  const bases = options.bases || pluginRawBases(options.env || process.env);
  const timeoutMs = Math.max(200, Number(options.timeoutMs) || 4000);
  const errors = [];
  for (const base of bases) {
    try {
      const text = await fetchText(base + '/codebuddy-cli-plugin/.codebuddy-plugin/plugin.json', {
        timeoutMs,
        maxBytes: MAX_REMOTE_MANIFEST_BYTES,
      });
      const manifest = validateRemoteManifest(JSON.parse(String(text || '').replace(/^\uFEFF/, '')));
      return { ok: true, base, manifest };
    } catch (error) {
      errors.push(base + ': ' + ((error && error.message) || String(error)));
    }
  }
  return { ok: false, errors };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

async function downloadRemotePlugin(base, destDir, timeoutMs, manifest) {
  const files = manifest && manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
  const destRoot = path.resolve(destDir);
  for (const relative of PLUGIN_UPDATE_FILES) {
    const pluginRelative = relative.replace(/^codebuddy-cli-plugin\//, '');
    const text = await fetchText(base + '/' + relative, { timeoutMs, maxBytes: MAX_REMOTE_FILE_BYTES });
    if (!text || !text.trim()) throw new Error('下载内容为空: ' + relative);
    if (pluginRelative === '.codebuddy-plugin/plugin.json') {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!parsed || parsed.name !== manifest.name || String(parsed.version) !== String(manifest.version)) {
        throw new Error('下载的插件清单与远端版本不一致');
      }
    }
    const expected = String(files[pluginRelative] || '').toLowerCase();
    if (expected) {
      if (!/^[a-f0-9]{64}$/.test(expected) || sha256Hex(text) !== expected) {
        throw new Error('下载内容校验失败: ' + pluginRelative);
      }
    } else if (REMOTE_REQUIRED_HASHES.includes(pluginRelative)) {
      throw new Error('插件清单缺少校验值: ' + pluginRelative);
    }
    const target = path.resolve(destRoot, ...relative.split('/'));
    if (!target.startsWith(destRoot + path.sep)) throw new Error('下载路径越界: ' + relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
  }
}

/** 检查并自动更新已安装插件：
 *  1) 先同步随包插件（客户端更新后桥接更新即自动升级插件，不联网）；
 *  2) 再按需从 GitHub 更新源检查更高版本的插件（每天由插件 hook 触发一次，也可手动 update）。 */
async function updateInstalledPlugin(options = {}) {
  const env = options.env || process.env;
  const configDir = options.configDir || resolvePluginConfigDir({ env });
  const bridge = options.bridge || __filename;
  const node = options.node || process.execPath;
  let installer;
  try {
    installer = loadLocalPluginInstaller();
  } catch (error) {
    return { ok: false, updated: false, error: (error && error.message) || String(error), configDir };
  }
  const local = syncInstalledPluginFromLocal({ configDir, bridge, node, env, dataDir: options.dataDir || '' });
  const localUpdated = !!(local && local.updated);
  let info;
  try { info = installer.readInstalledPlugin(configDir); } catch (_) { info = { installed: false }; }
  if (!info.installed) {
    return { ok: true, updated: false, skipped: true, reason: 'not-installed', configDir, localUpdated };
  }
  const localToVersion = localUpdated ? String(local.toVersion || local.version || info.version || '') : String(info.version || '');
  const baseResult = {
    ok: true,
    updated: localUpdated,
    configDir,
    fromVersion: localUpdated ? String(local.fromVersion || '') : String(info.version || ''),
    toVersion: localToVersion,
    version: localToVersion,
    localUpdated,
    remoteChecked: false,
  };
  if (options.localOnly) return Object.assign(baseResult, { reason: (local && local.reason) || 'local-only' });
  const timeoutMs = Math.max(200, Number(options.remoteTimeoutMs) || 4000);
  const remote = await fetchRemotePluginManifest({ env, timeoutMs, bases: options.bases });
  baseResult.remoteChecked = true;
  if (!remote.ok) {
    baseResult.remoteError = (remote.errors || []).join('; ') || '无法连接插件更新源';
    return baseResult;
  }
  const remoteVersion = String(remote.manifest.version);
  baseResult.remoteVersion = remoteVersion;
  const compare = typeof installer.compareVersions === 'function' ? installer.compareVersions : compareVersionsLoose;
  if (compare(remoteVersion, baseResult.version || '0.0.0') <= 0) return baseResult;
  let tempDir = '';
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-plugin-update-'));
    await downloadRemotePlugin(remote.base, tempDir, timeoutMs, remote.manifest);
    // 只用随包的可信安装器安装已校验的远端插件文件，不再下载并 require 远端脚本。
    const result = installer.autoUpdateInstalledPlugin({
      configDir,
      sourceDir: path.join(tempDir, 'codebuddy-cli-plugin'),
      bridge,
      node,
      dataDir: options.dataDir || '',
      env,
    });
    if (result && result.updated) {
      baseResult.updated = true;
      baseResult.source = 'remote';
      baseResult.toVersion = String(result.toVersion || remoteVersion);
      baseResult.version = String(result.version || remoteVersion);
      return baseResult;
    }
    if (!result || result.ok === false) baseResult.remoteError = (result && result.error) || '远端插件安装失败';
    return baseResult;
  } catch (error) {
    baseResult.remoteError = (error && error.message) || String(error);
    return baseResult;
  } finally {
    if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {} }
  }
}

function compareVersionsLoose(a, b) {
  const left = String(a == null ? '' : a).split(/[^0-9A-Za-z]+/).filter(Boolean);
  const right = String(b == null ? '' : b).split(/[^0-9A-Za-z]+/).filter(Boolean);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const x = left[i] || '0';
    const y = right[i] || '0';
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx !== ny) return nx ? 1 : -1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/* ======================= 入口 ======================= */

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const options = { dataDir: '', uid: '', authTarget: '', fast: false, auto: false, localOnly: false, help: false, version: false };
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || '');
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--version' || arg === '-v') { options.version = true; continue; }
    if (arg === '--data-dir' && args[i + 1] != null) { options.dataDir = String(args[++i]).trim(); continue; }
    if (arg.startsWith('--data-dir=')) { options.dataDir = arg.slice('--data-dir='.length).trim(); continue; }
    if (arg === '--uid' && args[i + 1] != null) { options.uid = String(args[++i]).trim(); continue; }
    if (arg.startsWith('--uid=')) { options.uid = arg.slice('--uid='.length).trim(); continue; }
    if (arg === '--fast') { options.fast = true; continue; }
    if (arg === '--auto') { options.auto = true; continue; }
    if (arg === '--local-only') { options.localOnly = true; continue; }
    if (arg === '--auth-target' && args[i + 1] != null) { options.authTarget = String(args[++i]).trim(); continue; }
    if (arg.startsWith('--auth-target=')) { options.authTarget = arg.slice('--auth-target='.length).trim(); continue; }
    if (arg === '--') { positional.push(...args.slice(i + 1)); break; }
    if (arg.startsWith('-') && arg.length > 1) throw new Error('未知参数: ' + arg);
    positional.push(arg);
  }
  return { options, command: String(positional[0] || '').toLowerCase(), rest: positional.slice(1) };
}

function printJson(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function errorPayload(error) {
  return {
    ok: false,
    error: (error && error.message) || String(error),
    code: (error && error.code) || '',
  };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    printJson(errorPayload(error));
    return 2;
  }
  const { options, command, rest } = parsed;
  if (options.help || command === 'help') {
    printJson({ ok: true, text: [
      'WorkDaddy CodeBuddy CLI 插件后端 ' + BRIDGE_VERSION,
      '用法: codebuddy-cli-bridge.js <check [--auto] [条件]|list|switch [条件]|switch --uid <uid>|limits|history [7|30|90]|update [--local-only]>',
      '选项: --data-dir <目录> --auth-target <文件> --fast（list 跳过刷新积分） --auto（check 自动签到紧凑输出） --local-only（update 只同步随包插件不联网）',
      '说明: 仅支持国内版官方 CLI（' + CLI_PROFILE + '）',
    ].join('\n') });
    return 0;
  }
  if (options.version || command === 'version') {
    printJson({ ok: true, version: BRIDGE_VERSION });
    return 0;
  }
  if (!BRIDGE_COMMANDS.includes(command)) {
    printJson(errorPayload(new Error('未知命令: ' + (command || '(空)') + '（可选 ' + BRIDGE_COMMANDS.join(' / ') + '）')));
    return 2;
  }
  if (command === 'update') {
    try {
      const payload = await updateInstalledPlugin({
        configDir: resolvePluginConfigDir(),
        env: process.env,
        bridge: __filename,
        node: process.execPath,
        localOnly: options.localOnly,
      });
      printJson(payload);
      return payload && payload.ok ? 0 : 1;
    } catch (error) {
      printJson(errorPayload(error));
      return 1;
    }
  }
  // 每次插件调用桥接时顺便把已安装插件同步到随包版本：客户端更新后桥接更新即自动升级插件。
  // 未安装插件或已是最新时只读两个小文件，不写盘；失败不影响当前命令。
  try {
    syncInstalledPluginFromLocal({ configDir: resolvePluginConfigDir(), env: process.env, bridge: __filename, node: process.execPath });
  } catch (_) {}
  const profileId = CLI_PROFILE;
  const explicitDataDir = options.dataDir || String(process.env.WBSWITCH_DATA_DIR || '').trim();
  const dataDir = explicitDataDir ? path.resolve(explicitDataDir) : defaultDataDir();
  const ctx = {
    profileId,
    dataDir,
    explicitDataDir,
    port: 0,
    token: '',
    ping: {},
    ephemeral: false,
    child: null,
    cliAuthTarget: options.authTarget ? path.resolve(options.authTarget) : '',
  };
  process.once('exit', () => shutdownRuntime(ctx));
  process.once('SIGINT', () => { shutdownRuntime(ctx); process.exit(130); });
  process.once('SIGTERM', () => { shutdownRuntime(ctx); process.exit(143); });
  try {
    await ensureRuntime(ctx);
    let payload = null;
    if (command === 'check') payload = await runCheck(ctx, rest.join(' ').trim(), { auto: options.auto });
    else if (command === 'list') payload = await runList(ctx);
    else if (command === 'switch') {
      if (options.uid) payload = await runSwitch(ctx, { uid: options.uid });
      else {
        const query = rest.join(' ').trim();
        if (!query) throw new Error('请指定要切换的账号（序号 / 手机号 / 昵称 / uid）');
        payload = await runSwitch(ctx, { query });
      }
    } else if (command === 'limits') payload = await runLimits(ctx);
    else if (command === 'history') payload = await runHistory(ctx, rest.join(' ').trim());
    printJson(payload);
    return 0;
  } catch (error) {
    printJson(errorPayload(error));
    return 1;
  } finally {
    await stopRuntime(ctx);
  }
}

module.exports = {
  BRIDGE_VERSION,
  BRIDGE_COMMANDS,
  CREDIT_ICON,
  CREDITS_LABEL,
  DEFAULT_CLI_AUTH_ID,
  CLI_PROFILE,
  defaultDataDir,
  candidatePorts,
  verifyDaemonOnPort,
  resolveAccountQuery,
  displayWidth,
  padEndDisplay,
  truncateDisplay,
  creditsCell,
  rateLimitCell,
  activeRateLimits,
  todayUsageCell,
  formatDuration,
  formatLocalTime,
  rateLimitRecordText,
  totalsParts,
  checkinResultStatus,
  accountCheckinStatus,
  checkinSummary,
  renderTable,
  renderMarkdownTable,
  renderMarkdownAccountTable,
  buildAccountRows,
  formatSwitchLabel,
  accountLabelWithCurrent,
  resolveCliAuthFile,
  cliSharedAuthDir,
  syncCliAuthFile,
  runSwitch,
  parseHistoryDays,
  renderBarChart,
  renderColumnChart,
  buildHistoryReport,
  parseArgs,
  resolvePluginConfigDir,
  syncInstalledPluginFromLocal,
  pluginRawBases,
  fetchRemotePluginManifest,
  updateInstalledPlugin,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    printJson(errorPayload(error));
    process.exitCode = 1;
  });
}
