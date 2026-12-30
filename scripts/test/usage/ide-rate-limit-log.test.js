'use strict';

// IDE 日志限速源：解析 429 行、watcher 增量上报、daemon 按切号水位归属并触发额度反推。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {
  createCodeBuddyRateLimitLogWatcher, createRateLimitLogParser, localDateKey, parseLineTime, parseResetAt,
} = require('../../codebuddy-rate-limit-log.js');

const QUA_END_429 = '[2026/12/9 08:18:17.818] [Info] [pid=8168] [SseMonitor#01a25829] qua.end: {"conversation_id":"33a6733d-ff87-46f3-bad4-ac4d77f89cec","conversation_request_id":"01a25829b229764db14fa9cf758bdf0c","trace_id":"c5487c29ab7f204bfb30ce556aa8e9c3","model":"deepseek-v4.1-flash","http_begin_status_code":"0","http_end_status_code":"429","finish_flag":"interrupt"}';
const STREAM_FAILED_429 = '[2026/12/9 08:18:17.832] [Info] [pid=8168] [AgentService] stream loop failed: 429 您的使用量已超出频率限制，将在 2026-12-09 19:20:02 UTC+8 重置，您也可以切换其他模型继续使用。 (01a2582a4d707406842cf3b79a64a717/33a6733d-ff87-46f3-bad4-ac4d77f89cec)';
const RESET_AT = Date.UTC(2026, 11, 9, 11, 20, 2);
const flush = () => new Promise((resolve) => setImmediate(resolve));

function tempLogsRoot(t, now) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-rate-limit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, localDateKey(new Date(now)));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'WorkDaddy__test.log');
}

function scanWatcher(t, file, now) {
  const events = [];
  const watcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.dirname(path.dirname(file)), now: () => now,
    onRateLimit: (event) => { events.push(event); }, log: () => {},
  });
  t.after(() => watcher.stop());
  return { events, watcher };
}

test('解析真实 429 日志行：模型与重置时间，非 429 与无模型行忽略', () => {
  const parse = createRateLimitLogParser();
  const first = parse(QUA_END_429);
  assert.equal(first.modelId, 'deepseek-v4.1-flash'); assert.equal(first.resetAt, null, 'qua.end 行没有重置时间不能编造');
  const second = parse(STREAM_FAILED_429);
  assert.equal(second.modelId, 'deepseek-v4.1-flash', '沿用同会话上一次 429 的模型'); assert.equal(second.resetAt, RESET_AT, 'UTC+8 换算成 UTC 毫秒');
  assert.equal(parse('[2026/12/9 08:12:22.773] [Info] [pid=8168] [SseMonitor] qua.end: {"conversation_id":"c1","model":"deepseek-v4.1-flash","http_end_status_code":"200"}'), null);
  assert.equal(parse('[2026/12/9 08:18:17.818] [Error] [pid=8168] [ModelProvider] Error response: status=429, code=undefined, message=Request failed with status code 429'), null, '无模型名不写 unknown-model');
  assert.equal(createRateLimitLogParser()(STREAM_FAILED_429), null, '独立解析器看不到会话模型时不猜');
  const lineTime = parseLineTime(STREAM_FAILED_429);
  assert.equal(lineTime, new Date(2026, 11, 9, 8, 18, 17, 832).getTime());
  assert.equal(parseResetAt(lineTime, '将在 2026-12-09 19:20:02 UTC+8 重置'), RESET_AT);
  assert.equal(parseResetAt(lineTime, '将在 2026-12-09 19:20:02 重置'), RESET_AT, '缺省按上海墙钟');
  assert.equal(parseResetAt(lineTime, '将在 2026-12-09 19:20:02 UTC-5 重置'), Date.UTC(2026, 11, 10, 0, 20, 2));
  assert.equal(parseResetAt(lineTime, '没有重置时间'), null); assert.equal(parseResetAt(lineTime, '将在 2020-01-01 00:00:00 UTC+8 重置'), null, '历史时间不当解封时间');
});

test('watcher 增量上报、抑制重复，跨天目录也能读到刚发生的限速', async t => {
  const now = new Date(2026, 11, 9, 8, 18, 30).getTime();
  const file = tempLogsRoot(t, now);
  fs.writeFileSync(file, [QUA_END_429, STREAM_FAILED_429].join('\n') + '\n', 'utf8');
  const { events, watcher } = scanWatcher(t, file, now);
  await watcher.scanOnce(); await flush();
  assert.equal(events.length, 2, 'qua.end 与 stream loop 各自首次上报');
  assert.equal(events[0].resetAt, null); assert.equal(events[1].resetAt, RESET_AT);
  await watcher.scanOnce(); await flush();
  assert.equal(events.length, 2, '没有新行不重复上报');
  fs.appendFileSync(file, STREAM_FAILED_429 + '\n', 'utf8');
  await watcher.scanOnce(); await flush();
  assert.equal(events.length, 2, '同会话同模型 5 秒内重复行抑制');

  const crossNow = new Date(2026, 11, 9, 0, 1, 0).getTime();
  const oldFile = tempLogsRoot(t, crossNow - 86400000);
  const qua = QUA_END_429.replace('[2026/12/9 08:18:17.818]', '[2026/12/8 23:59:50.000]');
  const failed = STREAM_FAILED_429.replace('[2026/12/9 08:18:17.832]', '[2026/12/8 23:59:50.010]').replace('2026-12-09 19:20:02', '2026-12-09 08:20:02');
  fs.writeFileSync(oldFile, [qua, failed].join('\n') + '\n', 'utf8');
  const cross = scanWatcher(t, oldFile, crossNow);
  await cross.watcher.scanOnce(); await flush();
  assert.equal(cross.events.length, 2); assert.equal(cross.events[1].resetAt, Date.UTC(2026, 11, 9, 0, 20, 2));
});

test('首次扫描补记最近半小时限速，运行后只接受两分钟内事件', async t => {
  const now = new Date(2026, 11, 9, 8, 40, 0).getTime();
  const file = tempLogsRoot(t, now);
  const qua = QUA_END_429.replace('[2026/12/9 08:18:17.818]', '[2026/12/9 08:18:00.000]');
  const failed = STREAM_FAILED_429.replace('[2026/12/9 08:18:17.832]', '[2026/12/9 08:18:00.010]');
  fs.writeFileSync(file, [qua, failed].join('\n') + '\n', 'utf8');
  const { events, watcher } = scanWatcher(t, file, now);
  await watcher.scanOnce(); await flush();
  assert.equal(events.length, 2, '重启后补记 22 分钟前的限速');
  const late = QUA_END_429.replace('[2026/12/9 08:18:17.818]', '[2026/12/9 08:20:00.000]').replace('33a6733d-ff87-46f3-bad4-ac4d77f89cec', 'session-after-start');
  fs.appendFileSync(file, late + '\n', 'utf8');
  await watcher.scanOnce(); await flush();
  assert.equal(events.length, 2, '运行后 20 分钟前的事件不算新事件');

  const old = new Date(2026, 11, 9, 8, 18, 30).getTime();
  const oldFile = tempLogsRoot(t, old);
  fs.writeFileSync(oldFile, QUA_END_429.replace('[2026/12/9 08:18:17.818]', '[2026/12/9 07:28:00.000]') + '\n', 'utf8');
  const replay = scanWatcher(t, oldFile, old);
  await replay.watcher.scanOnce(); await flush();
  assert.equal(replay.events.length, 0, '50 分钟前的 429 不回放');
});

// 把 daemon 的事件归属函数原样放进沙箱：账号未知、早于最后一次切号都跳过并写诊断日志。
function rateLimitEventSandbox() {
  const daemon = fs.readFileSync(path.join(__dirname, '..', '..', 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const start = daemon.indexOf('async function handleIdeRateLimitEvent(event) {');
  const end = daemon.indexOf('\n}\n\nlet codeBuddyRateLimitWatcher', start);
  assert.ok(start > 0 && end > start, 'handleIdeRateLimitEvent 必须可定位');
  const sandbox = {
    account: { uid: 'uid-new' }, logs: [], saved: [], notified: 0, accountSwitchWatermark: 0,
    RATE_LIMIT_REASON_CODE: 6004, MODEL_QUOTA_EXHAUST_REASON: 6004, MODEL_QUOTA_PERIOD_MS: 86400000, Date,
    currentAccount: () => sandbox.account, log: (line) => sandbox.logs.push(line),
    notifyAccountsUpdated: () => { sandbox.notified++; },
    refreshAccountBilling: async () => { sandbox.billingRefreshed = (sandbox.billingRefreshed || 0) + 1; },
    saveModelQuotaEstimateForLimit: async (value) => { (sandbox.estimates = sandbox.estimates || []).push(value); if (sandbox.estimateThrows) throw new Error('反推失败'); },
    CREDIT_USAGE_STORE: { saveModelRateLimit: async (value) => { sandbox.saved.push(value); } },
  };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, end + 2) + '\nthis.handle = handleIdeRateLimitEvent;', sandbox);
  return sandbox;
}

test('IDE 限速事件按切号水位归属，6004 当场反推额度且失败不影响限流记录', async () => {
  const sandbox = rateLimitEventSandbox();
  const event = { modelId: 'deepseek-v4.1-flash', observedAt: 1000, resetAt: null };
  sandbox.account = null;
  assert.equal(await sandbox.handle(event), false); assert.equal(sandbox.saved.length, 0); assert.match(sandbox.logs.at(-1), /账号未识别/);
  sandbox.account = { uid: 'uid-new' }; sandbox.accountSwitchWatermark = 2000;
  assert.equal(await sandbox.handle(event), false, '切号前事件属于上一个账号'); assert.match(sandbox.logs.at(-1), /切号前/);
  assert.equal(await sandbox.handle({ ...event, observedAt: 3000, resetAt: 4000 }), true);
  assert.equal(sandbox.saved[0].uid, 'uid-new'); assert.equal(sandbox.saved[0].source, 'ide-log'); assert.equal(sandbox.notified, 1);

  const quota = rateLimitEventSandbox();
  assert.equal(await quota.handle({ modelId: 'hy4flash-free', observedAt: 3000, resetAt: 4000 }), true);
  assert.equal(quota.saved.length, 1); assert.equal(quota.billingRefreshed, 1, '反推前先刷新账单');
  assert.equal(quota.estimates[0].modelId, 'hy4flash-free'); assert.equal(quota.estimates[0].uid, 'uid-new'); assert.equal(quota.estimates[0].resetAt, 4000);

  const failing = rateLimitEventSandbox(); failing.estimateThrows = true;
  assert.equal(await failing.handle({ modelId: 'hy4flash-free', observedAt: 3000, resetAt: 4000 }), true);
  assert.equal(failing.saved.length, 1, '反推失败限流记录仍落库'); assert.equal(failing.notified, 1, '面板照常刷新');
  assert.match(failing.logs.at(-1), /反推额度失败/);
});

test('daemon 由 modelRateLimitSource 能力启用观察器并登记来源差异', () => {
  const dir = path.join(__dirname, '..', '..');
  const daemon = fs.readFileSync(path.join(dir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const profiles = fs.readFileSync(path.join(dir, 'profiles.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  assert.match(daemon, /if \(PROFILE\.capabilities\.modelRateLimitSource === 'ide-log'\)[\s\S]{0,320}createCodeBuddyRateLimitLogWatcher\(\{/);
  assert.match(daemon, /logsRoot: path\.join\(PROFILE\.dataRoot, 'logs'\)/);
  assert.match(daemon, /function notifyAccountsUpdated\(\) \{\s*accountsUpdateRevision \+= 1;\s*return Promise\.resolve\(\);\s*\}/);
  assert.equal((daemon.match(/noteAccountSwitchWatermark\(switchStartedAt\);/g) || []).length, 2, '两个切号分支都要更新水位');
  assert.match(profiles, /modelRateLimitSource: \{[\s\S]{0,500}defaultValue: 'renderer'[\s\S]{0,500}'codebuddy-cn': 'ide-log'[\s\S]{0,500}reason:/);
  assert.match(profiles, /'codebuddy-rate-limit-log\.js'/, '模块必须进入构建清单');
});
