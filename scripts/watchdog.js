#!/usr/bin/env node
/**
 * WorkDaddy Windows watchdog.
 *
 * The loopback lock belongs to the OS and disappears automatically when this
 * process exits. watchdog.pid is only a hint for the native install helper;
 * it is never trusted on its own for process termination.
 */
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { getProfile, profileDataDir } = require('./profiles.js');
const exitIntent = require('./daemon-exit.js');
const { failUpdateAttempt, isUpdateAttemptActive } = require('./update-service.js');

const PROFILE_ID = process.env.WBSWITCH_PROFILE || 'workbuddy-cn';
const PROFILE = getProfile(PROFILE_ID);
const DATA_DIR = process.env.WBSWITCH_DATA_DIR || profileDataDir(PROFILE);
const PID_FILE = path.join(DATA_DIR, 'watchdog.pid');
const LOG_FILE = path.join(DATA_DIR, 'watchdog.log');
const DAEMON_FILE = path.join(__dirname, 'daemon.js');
const UPDATE_ATTEMPT_FILE = path.join(DATA_DIR, 'update', 'apply-attempt.json');
// 端口表只有 ui-port.js 一处来源：写死第二份会在新增 profile 时漏配，
// listen 拿到随机端口后就不再是单实例锁，同 profile 可能同时跑两个 watchdog。
const { profileLockPort } = require('./ui-port.js');
const LOCK_PORT = Number(process.env.WBSWITCH_LOCK_PORT) || profileLockPort(PROFILE.id);
if (!LOCK_PORT) {
  console.error(`[watchdog] profile ${PROFILE.id} 没有分配锁端口 拒绝启动以避免多实例`);
  process.exit(2);
}

let child = null;
let stopping = false;
// 重启退避：只有「稳定运行 60 秒」才回到基准值。以前每次 startDaemon 都排一个 60 秒
// 定时器且从不清理，崩溃循环里旧定时器每分钟都会把退避重置回 3 秒，指数退避名存实亡。
const RESTART_DELAY_BASE = 3000;
const RESTART_DELAY_MAX = 60000;
const RESTART_STABLE_MS = 60 * 1000;
let restartDelay = RESTART_DELAY_BASE;
// 定时器句柄必须保存并显式清理：不清理会让多次重启的定时器叠加，退避与收尾都不受控。
let restartTimer = null;
let stableRunTimer = null;

function clearRestartTimer() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
}

function clearStableRunTimer() {
  if (stableRunTimer) {
    clearTimeout(stableRunTimer);
    stableRunTimer = null;
  }
}

// 稳定运行计时从 daemon 真正启动那一刻开始；daemon 在 60 秒内退出时由 exit 回调撤销，
// 这样连续崩溃不会被任何遗留定时器重置回 3 秒。
function armStableRunReset() {
  clearStableRunTimer();
  stableRunTimer = setTimeout(() => { restartDelay = RESTART_DELAY_BASE; }, RESTART_STABLE_MS);
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch (_) {}
  try { process.stdout.write(line); } catch (_) {}
}

function writePidFile() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = PID_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(temporary, String(process.pid), 'utf8');
  try {
    fs.renameSync(temporary, PID_FILE);
  } catch (_) {
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    fs.renameSync(temporary, PID_FILE);
  }
}

function removePidFile() {
  try {
    if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PID_FILE);
  } catch (_) {}
}

function updateAttemptProcessAlive(attempt) {
  const pid = Number(attempt && attempt.pid);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !!error && error.code === 'EPERM';
  }
}

function writeUpdateAttemptReceipt(attempt) {
  try {
    fs.mkdirSync(path.dirname(UPDATE_ATTEMPT_FILE), { recursive: true });
    const temporary = UPDATE_ATTEMPT_FILE + '.tmp.' + process.pid;
    fs.writeFileSync(temporary, JSON.stringify(attempt) + '\n', 'utf8');
    fs.renameSync(temporary, UPDATE_ATTEMPT_FILE);
  } catch (error) {
    log('更新回执写入失败: ' + error.message);
  }
}

// 与 daemon 的 armInstallingWatchdog 同一上限：脚本越过统一截止时间后仍存活时，
// 最多再等一个有界宽限，之后必须落成可诊断终态，不能让 watchdog 永久等脚本。
const UPDATE_SCRIPT_GRACE_MS = 10 * 60 * 1000;
// 旧版本安装器写的 installing 回执可能没有 deadlineAt。依次回退阶段开始时间、
// 尝试开始时间与回执文件 mtime；全部无效时视为已越过宽限，避免永久挂起。
function updateScriptDeadlineMs(attempt) {
  const candidates = [
    Date.parse(String(attempt && attempt.deadlineAt || '')),
    Date.parse(String(attempt && attempt.stageDeadlineAt || '')),
    Date.parse(String(attempt && attempt.stageStartedAt || '')),
    Date.parse(String(attempt && attempt.startedAt || '')),
  ];
  for (const candidate of candidates) {
    if (Number.isFinite(candidate)) return candidate;
  }
  try { return fs.statSync(UPDATE_ATTEMPT_FILE).mtimeMs; } catch (_) { return NaN; }
}
function updateScriptGraceExpired(attempt, now) {
  const deadline = updateScriptDeadlineMs(attempt);
  if (!Number.isFinite(deadline)) return true;
  return Number(now) >= deadline + UPDATE_SCRIPT_GRACE_MS;
}

// 更新脚本脱离 daemon 运行后，watchdog 不得抢先用旧文件拉起 daemon。
// 若回执进程已消失或超过统一截止时间，则落成可诊断的终态。
function reconcileUpdateAttempt() {
  let attempt;
  try {
    attempt = JSON.parse(fs.readFileSync(UPDATE_ATTEMPT_FILE, 'utf8'));
  } catch (_) {
    return false;
  }
  if (!attempt || attempt.status !== 'installing') return false;
  // 回滚允许越过总截止时间，安装脚本也可能仍在替换文件。脚本进程还活着时
  // 绝不能判超时：那会释放 installing 互斥并拉起旧版 daemon，与脚本并发互毁。
  if (updateAttemptProcessAlive(attempt)) {
    // 与 daemon 一致：回滚等仍处活动阶段时无条件继续等待，不能被宽限提前判失败。
    if (isUpdateAttemptActive(attempt, Date.now())) return attempt;
    if (!updateScriptGraceExpired(attempt, Date.now())) return attempt;
    const stuck = failUpdateAttempt(attempt, '更新脚本超过截止时间后仍然存活 需手动处理', {
      errorCode: 'script-still-running',
    });
    writeUpdateAttemptReceipt(stuck);
    log('更新脚本越过宽限仍未结束 attempt=' + stuck.attemptId + ' stage=' + stuck.stage
      + ' errorCode=' + stuck.errorCode);
    return false;
  }
  const active = isUpdateAttemptActive(attempt, Date.now());
  const reason = active
    ? '更新脚本进程已消失且没有终态回执'
    : '更新脚本超过统一截止时间且没有终态回执';
  // 与 daemon 侧 armInstallingWatchdog 保持一致：真正越过截止时间算可重试的
  // timeout；截止时间之前脚本消失属于状态未知，必须标记 no-receipt 手动处理。
  const failed = failUpdateAttempt(attempt, reason, { errorCode: active ? 'no-receipt' : 'timeout' });
  writeUpdateAttemptReceipt(failed);
  log('更新尝试无终态回执 attempt=' + failed.attemptId + ' stage=' + failed.stage
    + ' errorCode=' + failed.errorCode + ': ' + reason);
  return false;
}

function startDaemon() {
  if (stopping) return;
  const args = ['--experimental-sqlite', DAEMON_FILE];
  log('启动 daemon: ' + process.execPath + ' ' + args.join(' '));
  child = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true, env: process.env });
  child.on('error', (error) => log('daemon 启动错误: ' + error.message));
  child.on('exit', (code, signal) => {
    const exitedPid = child && child.pid;
    child = null;
    // 没跑满 60 秒就退出：撤掉「稳定运行」计时，退避继续向上翻倍。
    clearStableRunTimer();
    if (stopping) {
      log('daemon 已退出 watchdog 停止中');
      return;
    }
    if (reconcileUpdateAttempt()) {
      log('更新尝试正在运行 watchdog 退出以避免旧版 daemon 抢跑');
      removePidFile();
      try { lockServer.close(); } catch (_) {}
      process.exit(0);
      return;
    }
    // 正常退出（客户端已关闭 / 用户点「停止后台服务」/ 已有实例在跑）与崩溃
    // 必须区别对待：以前一律重启，导致用户结束一次进程后 3 秒又冒出来。
    const intent = exitIntent.readIntent(DATA_DIR);
    if (!exitIntent.shouldRestart(intent, exitedPid, Date.now())) {
      log('daemon 已按请求退出 reason=' + intent.reason + ' watchdog 一并停止');
      exitIntent.clearIntent(DATA_DIR);
      removePidFile();
      try { lockServer.close(); } catch (_) {}
      process.exit(0);
      return;
    }
    const delay = restartDelay;
    log('daemon 退出 code=' + code + ' signal=' + signal + ' ' + delay + 'ms 后重启');
    // 先清掉上一次的重启定时器再排新的，避免多次重启的定时器叠加。
    clearRestartTimer();
    restartTimer = setTimeout(startDaemon, delay);
    restartDelay = Math.min(restartDelay * 2, RESTART_DELAY_MAX);
  });
  armStableRunReset();
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  // 收尾统一清理：残留的重启/稳定运行定时器不能在退出过程中再拉起 daemon。
  clearRestartTimer();
  clearStableRunTimer();
  log('watchdog 收到停止信号 结束 daemon');
  if (child) {
    try { child.kill(); } catch (_) {}
  }
  setTimeout(() => {
    removePidFile();
    try { lockServer.close(); } catch (_) {}
    process.exit(0);
  }, 800);
}

const lockServer = net.createServer();
lockServer.unref();
lockServer.once('error', (error) => {
  if (error && error.code === 'EADDRINUSE') {
    log('当前 profile 的 watchdog 已在运行 本实例退出');
    process.exit(0);
  }
  throw error;
});
lockServer.listen({ host: '127.0.0.1', port: LOCK_PORT, exclusive: true }, () => {
  writePidFile();
  log('watchdog 已获取回环单实例锁 port=' + LOCK_PORT + ' pid=' + process.pid);
  const activeAttempt = reconcileUpdateAttempt();
  if (activeAttempt) {
    // restart/verify 阶段更新脚本已经完成文件替换，正等着新版 daemon 起来做
    // 版本校验。此时若仍按「旧版 daemon 抢跑」退出，就形成死锁：脚本等
    // daemon、daemon 等 watchdog、watchdog 等脚本结束，最后必然验证超时并
    // 触发回滚（回滚还可能因新启动的 launcher 占用安装目录而失败）。
    // rollback 阶段同样必须由 watchdog 拉起 daemon：回滚脚本已经把旧版本目录
    // 放回原位，正等待旧版 daemon 通过 /api/status 校验；此时退出会让回滚永远
    // 等不到服务，客户端停在“已关闭且无服务”的状态。
    if (activeAttempt.stage === 'restart' || activeAttempt.stage === 'verify' || activeAttempt.stage === 'rollback') {
      log('更新已进入 ' + activeAttempt.stage + ' 阶段 watchdog 启动新版 daemon 供脚本校验');
      startDaemon();
      return;
    }
    log('检测到活动更新尝试 watchdog 退出 等待更新脚本启动新版');
    removePidFile();
    try { lockServer.close(); } catch (_) {}
    process.exit(0);
    return;
  }
  startDaemon();
});

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('exit', removePidFile);
