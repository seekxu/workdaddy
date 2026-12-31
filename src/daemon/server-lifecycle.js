function startUserActivityLoop() {
  if (IS_WIN || IS_LINUX) return; // 防锁屏由系统/桌面策略控制，不运行 macOS 用户活动断言
  stopUserActivity();
  const tick = () => {
    if (!sleepCaffeinate) return; // 防休眠已停止（allow 模式），不再续期
    if (sleepUserActivity) { try { sleepUserActivity.kill(); } catch (_) {} }
    const child = spawn('caffeinate', ['-u', '-t', '300'], { stdio: 'ignore' });
    child.on('error', (e) => log('[sleep] 防锁屏 caffeinate(-u) 启动失败: ' + e.message));
    child.on('exit', () => { if (sleepUserActivity === child) sleepUserActivity = null; });
    sleepUserActivity = child;
  };
  tick();
  sleepUserActivityTimer = setInterval(tick, 240 * 1000);
  if (sleepUserActivityTimer.unref) sleepUserActivityTimer.unref();
}
// 保持唤醒进程在仍应保持唤醒时异常退出：记录原因供界面提示，并在 3 秒后自动重启一次。
// 重启直接读盘上的持久化模式，用户已切换模式则不再拉起；已有进程或已有重启计划时不重复。
function handleKeepAwakeExit(name, code) {
  sleepKeepAwakeError = name + ' 异常退出' + (code ? ' code=' + code : '');
  log('[sleep] 保持唤醒进程异常退出 ' + name + (code ? ' code=' + code : ''));
  if (sleepKeepAwakeRetryTimer || sleepKeepAwakeRetried) return;
  const st = readSleepModeSetting();
  if (st.mode !== 'keep' && st.mode !== 'until-done') return;
  sleepKeepAwakeRetried = true;
  sleepKeepAwakeRetryTimer = setTimeout(() => {
    sleepKeepAwakeRetryTimer = null;
    const cur = readSleepModeSetting();
    if (cur.mode !== 'keep' && cur.mode !== 'until-done') return;
    if (IS_WIN ? sleepPowershell : IS_LINUX ? sleepInhibit : sleepCaffeinate) return;
    try {
      startCaffeinate(cur.mode === 'keep' && !!cur.displaySleep);
      log('[sleep] 保持唤醒进程异常退出 已自动重启');
    } catch (e) { log('[sleep] 保持唤醒进程重启失败: ' + (e && e.message || e)); }
  }, SLEEP_KEEP_AWAKE_RETRY_MS);
  if (sleepKeepAwakeRetryTimer && typeof sleepKeepAwakeRetryTimer.unref === 'function') sleepKeepAwakeRetryTimer.unref();
}
function startCaffeinate(displaySleep) {
  sleepKeepAwakeError = '';
  if (IS_LINUX) {
    // logind 的 idle inhibitor 不保证阻止 Wayland 锁屏；不接管合盖策略。
    const child = spawn('systemd-inhibit', [
      '--what=' + (displaySleep ? 'sleep' : 'sleep:idle'), '--mode=block',
      '--who=WorkDaddy', '--why=WorkDaddy 正在运行任务', 'sleep', 'infinity',
    ], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => { sleepKeepAwakeError = 'systemd-inhibit 启动失败'; log('[sleep] systemd-inhibit 启动失败: ' + e.message); if (sleepInhibit === child) sleepInhibit = null; });
    child.on('exit', (code) => {
      if (sleepInhibit !== child) return;
      sleepInhibit = null;
      handleKeepAwakeExit('systemd-inhibit', code);
    });
    sleepInhibit = child;
    return child;
  }
  if (IS_WIN) {
    // Windows：常驻 powershell 循环调用 SetThreadExecutionState。
    // 0x80000000 ES_CONTINUOUS | 0x1 ES_SYSTEM_REQUIRED | 0x2 ES_DISPLAY_REQUIRED
    // PowerShell 会把 0x80000001/0x80000003 解析为有符号 Int32（负数），传给 uint 参数会抛
    // 「无法将值 -2147483645 转换为 System.UInt32」且循环照常继续，等于从未调用成功（曾导致
    // 持续禁止休眠失效）。因此改用无符号十进制并显式 [uint32] 转换：
    // 2147483649 = 0x80000001（仅阻止系统睡眠），2147483651 = 0x80000003（同时阻止显示器关闭）。
    const flags = displaySleep ? '2147483649' : '2147483651';
    // $ErrorActionPreference='Stop'：Add-Type 或首次 SetThreadExecutionState 异常时以非零码退出，
    // 由 exit 回调写入日志，避免防休眠静默失效；首次返回 0 也视为失败退出。
    // 循环条件带上 daemon 的 PID：daemon 被强杀时脚本自己退出，不会再留下一个
    // 永久阻止休眠的 powershell.exe（它不随父进程结束）。
    const ps = "$ErrorActionPreference='Stop'; Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint e);' -Name WSleep -Namespace WB -PassThru | Out-Null; if ([WB.WSleep]::SetThreadExecutionState([uint32]" + flags + ") -eq 0) { exit 2 }; while(Get-Process -Id " + process.pid + " -ErrorAction SilentlyContinue){ [void][WB.WSleep]::SetThreadExecutionState([uint32]" + flags + "); Start-Sleep -Seconds 90 }";
    // cwd 必须挪出安装目录：daemon 被更新脚本强杀时这个 powershell 还会活最多 90 秒，
    // 继承 <AppDir>\scripts 作为工作目录会让便携版更新无法重命名安装目录。
    const child = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    child.on('error', (e) => { sleepKeepAwakeError = 'powershell 启动失败'; log('[sleep] 保持唤醒进程启动失败: ' + e.message); if (sleepPowershell === child) sleepPowershell = null; });
    child.on('exit', (code) => {
      if (sleepPowershell !== child) return;
      sleepPowershell = null;
      handleKeepAwakeExit('powershell', code);
    });
    sleepPowershell = child;
    return child;
  }
  const child = spawn('caffeinate', displaySleep ? ['-i', '-s', '-m'] : ['-d', '-i', '-s', '-m'], { stdio: 'ignore' });
  child.on('error', (e) => { sleepKeepAwakeError = 'caffeinate 启动失败'; log('[sleep] caffeinate 启动失败: ' + e.message); if (sleepCaffeinate === child) sleepCaffeinate = null; });
  child.on('exit', (code) => {
    if (sleepCaffeinate !== child) return;
    sleepCaffeinate = null;
    stopUserActivity();
    handleKeepAwakeExit('caffeinate', code);
  });
  sleepCaffeinate = child;
  // 显示器保持唤醒时启用防锁屏（-u 用户活动断言）；允许显示器休眠时屏幕黑屏后由系统锁屏策略决定，无法防锁屏
  if (!displaySleep) startUserActivityLoop(); else stopUserActivity();
  return child;
}
function applySleepMode(mode, displaySleep) {
  const setting = normalizeSleepSettings({ mode, displaySleep });
  mode = setting.mode;
  displaySleep = setting.displaySleep;
  sleepKeepAwakeRetried = false; // 每次应用模式都是一次新的开始，允许再自动重启一次
  // until-done：交给 daemon 侧看门狗持续确认会话状态；其他模式一律停止看门狗
  if (mode === 'until-done') startSleepUntilDoneWatch(); else stopSleepUntilDoneWatch();
  const preventing = mode === 'keep' || mode === 'until-done';
  if (preventing) {
    if (IS_WIN || IS_LINUX) {
      // 平台持有进程直接重启（低频操作），同步更新显示器休眠策略。
      stopCaffeinate();
      try {
        startCaffeinate(!!displaySleep);
        log('[sleep] 禁止睡眠已开启 ' + (IS_LINUX ? 'Linux systemd-inhibit' : 'Windows') + ' 模式=' + mode + (displaySleep ? ' 允许显示器睡眠' : IS_LINUX ? ' 请求阻止空闲睡眠' : ' 显示器保持唤醒'));
      } catch (e) { log('[sleep] 开启失败: ' + e.message); return false; }
      return true;
    }
    const wantArgs = displaySleep ? '-i-s-m' : '-d-i-s-m';
    const curArgs = sleepCaffeinate ? sleepCaffeinate.spawnargs.slice(1).join('') : null;
    const wantLock = !displaySleep; // 防锁屏仅在显示器保持唤醒时有效
    const curLock = !!sleepUserActivityTimer;
    if (curArgs === wantArgs && curLock === wantLock) return true; // 已按同样参数在防休眠（含防锁屏状态），无需重启
    stopCaffeinate();
    try {
      startCaffeinate(!!displaySleep);
      log('[sleep] 禁止睡眠已开启 模式=' + mode + (displaySleep ? ' 允许显示器睡眠 防锁屏关闭' : ' 显示器保持唤醒 防锁屏开启'));
    } catch (e) { log('[sleep] 开启失败: ' + e.message); return false; }
  } else {
    if (!sleepCaffeinate && !sleepPowershell && !sleepInhibit && !sleepUserActivityTimer) return true;
    stopCaffeinate();
    log('[sleep] 禁止睡眠已解除 允许电脑睡眠');
  }
  return true;
}
// until-done（会话结束后自动睡眠）兜底：渲染层页面关闭/刷新或未注入时，由 daemon 独立探测。
// 触发条件：所有会话已结束（成功、失败、停止等只要不在运行态均视为结束）且用户连续 5 分钟无操作；
// 满足后发起非强制睡眠（系统睡眠同时熄屏）并回到允许电脑休眠。
// 会话状态或用户空闲无法确认时不主动睡眠、保持当前防休眠，连续超过上限后回退为允许休眠。
function stopSleepUntilDoneWatch() {
  if (sleepUntilDoneTimer) { clearInterval(sleepUntilDoneTimer); sleepUntilDoneTimer = null; }
  if (sleepAutoSleepTimer) { clearTimeout(sleepAutoSleepTimer); sleepAutoSleepTimer = null; }
  sleepUntilDoneUnknownSince = 0;
  sleepUntilDoneEndedSince = 0;
  sleepWatchPhase = 'idle';
  sleepActiveIdleMs = null;
  sleepActiveIdleAt = 0;
}
function cancelSleepPendingProbe() {
  if (sleepPendingProbeTimer) { clearTimeout(sleepPendingProbeTimer); sleepPendingProbeTimer = null; }
}
function finishSleepUntilDoneAllow(reason) {
  stopSleepUntilDoneWatch();
  applySleepMode('allow', false);
  try { writeSleepModeSetting('allow', false); } catch (e) { log('[sleep] 写睡眠设置失败: ' + (e && e.message || e)); }
  sleepLastChange = { type: 'fallback', reason: String(reason || ''), at: Date.now() };
  log('[sleep] ' + reason);
}
// 用户空闲时长（毫秒）：取系统最后一次键鼠/触控输入，覆盖整个桌面而不只是本面板。
// Windows: user32 GetLastInputInfo；macOS: ioreg HIDIdleTime（纳秒）；Linux: xprintidle 或 GNOME ScreenSaver。
// 返回 null 表示无法确认（命令失败、超时或输出无法解析），调用方必须按无法确认处理，不得当作空闲。
const SLEEP_WIN_IDLE_TYPE = 'using System; using System.Runtime.InteropServices; public static class WBSleepIdle { ' +
  '[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } ' +
  '[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii); ' +
  'public static long IdleMs() { LASTINPUTINFO li = new LASTINPUTINFO(); li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)); ' +
  'if (!GetLastInputInfo(ref li)) { return -1; } return unchecked((uint)Environment.TickCount - li.dwTime); } }';
const SLEEP_WIN_IDLE_SCRIPT = "$ErrorActionPreference='Stop'; Add-Type -TypeDefinition '" + SLEEP_WIN_IDLE_TYPE + "'; " +
  '$ms = [WBSleepIdle]::IdleMs(); if ($ms -lt 0) { exit 3 }; Write-Output $ms';
function parseSystemIdleMs(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  // 纯整数输出（Windows GetLastInputInfo 毫秒 / xprintidle 毫秒），允许前面有告警等杂项行，取最后一行
  const plain = /(?:^|\n)\s*(\d+)\s*$/.exec(text);
  if (plain) return Number(plain[1]);
  // macOS ioreg HIDIdleTime 单位为纳秒
  const mac = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text);
  if (mac) return Math.floor(Number(mac[1]) / 1e6);
  // Linux GNOME ScreenSaver.GetSessionIdleTime 返回秒
  const gnome = /uint32\s+(\d+)/.exec(text);
  if (gnome) return Number(gnome[1]) * 1000;
  return null;
}
function getSystemIdleMs() {
  return new Promise((resolve) => {
    let cmd, args;
    if (IS_WIN) {
      cmd = 'powershell';
      args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SLEEP_WIN_IDLE_SCRIPT];
    } else if (IS_LINUX) {
      cmd = 'sh';
      args = ['-c', 'xprintidle 2>/dev/null || dbus-send --session --print-reply --dest=org.gnome.ScreenSaver /org/gnome/ScreenSaver org.gnome.ScreenSaver.GetSessionIdleTime 2>/dev/null'];
    } else {
      cmd = 'sh';
      args = ['-c', 'ioreg -c IOHIDSystem 2>/dev/null'];
    }
    const fail = (detail) => {
      if (!sleepIdleQueryWarned) { sleepIdleQueryWarned = true; log('[sleep] 用户空闲时长探测失败: ' + detail); }
      resolve(null);
    };
    try {
      execFile(cmd, args, { encoding: 'utf8', timeout: SLEEP_IDLE_QUERY_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) { fail(String((err && err.message) || err)); return; }
        const ms = parseSystemIdleMs(stdout);
        if (ms === null) { fail('无法解析输出'); return; }
        sleepIdleQueryWarned = false;
        resolve(ms);
      });
    } catch (e) { fail(String((e && e.message) || e)); }
  });
}
// 条件满足后短暂延迟再复核一次会话与空闲：任一不满足则取消本次睡眠，继续由看门狗监控。
function scheduleSleepUntilDoneSleep(reason) {
  if (sleepAutoSleepTimer) return;
  sleepAutoSleepTimer = setTimeout(async () => {
    sleepAutoSleepTimer = null;
    if (!sleepUntilDoneTimer) return; // 期间模式已被切换/关闭
    try {
      let busy = null;
      try { busy = await sessionSyncBusy(); } catch (_) { busy = null; }
      if (!sleepUntilDoneTimer) return;
      if (busy !== false) {
        sleepWatchPhase = 'idle';
        log('[sleep] 自动睡眠前复核未通过 会话状态=' + (busy === true ? '运行中' : '无法确认') + ' 取消本次自动睡眠');
        return;
      }
      const idleMs = await getSystemIdleMs();
      if (!sleepUntilDoneTimer) return;
      if (idleMs === null || idleMs < SLEEP_UNTIL_DONE_IDLE_MS) {
        sleepWatchPhase = 'idle';
        log('[sleep] 自动睡眠前复核未通过 检测到新的用户操作或无法确认空闲 取消本次自动睡眠');
        return;
      }
      finishSleepUntilDoneSleep(reason);
    } catch (e) {
      log('[sleep] 自动睡眠前复核异常: ' + (e && e.message || e));
    }
  }, SLEEP_AUTO_SLEEP_RECHECK_MS);
  if (sleepAutoSleepTimer && typeof sleepAutoSleepTimer.unref === 'function') sleepAutoSleepTimer.unref();
}
// 发起睡眠前先落盘 allow（睡眠期间断电重启也不会带着 until-done 再睡一次）；随后校验是否真的睡过，
// 未生效时由 handleAutoSleepFailed 恢复 until-done。
function finishSleepUntilDoneSleep(reason) {
  stopSleepUntilDoneWatch();
  applySleepMode('allow', false);
  try { writeSleepModeSetting('allow', false); } catch (e) { log('[sleep] 写睡眠设置失败: ' + (e && e.message || e)); }
  log('[sleep] ' + reason);
  sleepWatchPhase = 'sleeping';
  if (!requestSystemSleep()) { handleAutoSleepFailed(reason); return; }
  armSleepWakeProbe(reason);
}
// 自动睡眠未生效（系统未挂起或被其他电源请求拦住）：恢复保持唤醒与看门狗，冷却一段时间后重试。
function handleAutoSleepFailed(reason) {
  log('[sleep] 自动睡眠未生效 系统未进入睡眠 保持唤醒并将在 ' + Math.round(SLEEP_RETRY_COOLDOWN_MS / 1000) + ' 秒后重试');
  sleepLastChange = { type: 'sleep-failed', reason: String(reason || ''), at: Date.now() };
  sleepUntilDoneCooldownUntil = Date.now() + SLEEP_RETRY_COOLDOWN_MS;
  try { writeSleepModeSetting('until-done', false); } catch (e) { log('[sleep] 写睡眠设置失败: ' + (e && e.message || e)); }
  applySleepMode('until-done', false);
  sleepWatchPhase = 'cooldown';
}
// 发起睡眠后等待校验：系统真正挂起时进程与定时器都会暂停，唤醒后墙钟远大于计划延时；
// 若定时器按计划时间准时触发，说明系统根本没睡（请求被拒或被电源请求拦住），按失败处理。
function armSleepWakeProbe(reason) {
  cancelSleepPendingProbe();
  const requestedAt = Date.now();
  sleepPendingProbeTimer = setTimeout(() => {
    sleepPendingProbeTimer = null;
    const elapsed = Date.now() - requestedAt;
    if (elapsed >= SLEEP_WAKE_PROBE_DELAY_MS + SLEEP_WAKE_PROBE_TOLERANCE_MS) {
      sleepWatchPhase = 'idle';
      sleepLastChange = { type: 'auto-sleep', reason: String(reason || ''), at: Date.now() };
      log('[sleep] 已从自动睡眠恢复 当前为允许电脑睡眠');
      return;
    }
    handleAutoSleepFailed(reason);
  }, SLEEP_WAKE_PROBE_DELAY_MS);
  if (sleepPendingProbeTimer && typeof sleepPendingProbeTimer.unref === 'function') sleepPendingProbeTimer.unref();
}
function runSleepUntilDoneUnknown(now) {
  if (!sleepUntilDoneUnknownSince) sleepUntilDoneUnknownSince = now;
  sleepWatchPhase = 'unknown';
  if (now - sleepUntilDoneUnknownSince >= SLEEP_UNTIL_DONE_UNKNOWN_LIMIT_MS) {
    finishSleepUntilDoneAllow('无法确认会话状态或用户空闲超过 ' + Math.round(SLEEP_UNTIL_DONE_UNKNOWN_LIMIT_MS / 60000) + ' 分钟 已恢复允许电脑睡眠 不主动睡眠');
    return 'allow';
  }
  return 'unknown';
}
async function runSleepUntilDoneCheck() {
  if (!sleepUntilDoneTimer) return 'stopped';
  if (sleepUntilDoneChecking) return 'skipped';
  const startAt = Date.now();
  if (sleepUntilDoneCooldownUntil) {
    if (startAt < sleepUntilDoneCooldownUntil) { sleepWatchPhase = 'cooldown'; return 'cooldown'; }
    sleepUntilDoneCooldownUntil = 0;
  }
  sleepUntilDoneChecking = true;
  try {
    let busy = null;
    try {
      busy = await sessionSyncBusy();
    } catch (e) {
      log('[sleep] until-done 会话探测失败: ' + (e && e.message || e));
    }
    if (!sleepUntilDoneTimer) return 'stopped'; // 等待期间模式已被切换
    const now = Date.now();
    if (busy === true) {
      sleepUntilDoneUnknownSince = 0;
      sleepUntilDoneEndedSince = 0; // 又有会话运行，结束状态中断
      sleepActiveIdleMs = null;
      sleepActiveIdleAt = 0;
      sleepWatchPhase = 'busy';
      return 'busy';
    }
    if (busy === false) {
      if (!sleepUntilDoneEndedSince) {
        sleepUntilDoneEndedSince = now;
        log('[sleep] 所有会话已结束 需连续 ' + Math.round(SLEEP_UNTIL_DONE_IDLE_MS / 1000) + ' 秒无用户操作后自动睡眠');
      }
      const idleMs = await getSystemIdleMs();
      if (!sleepUntilDoneTimer) return 'stopped';
      if (idleMs === null) {
        sleepUntilDoneEndedSince = 0; // 无法确认空闲：中断结束连续性，走无法确认兜底
        sleepActiveIdleMs = null;
        sleepActiveIdleAt = 0;
        return runSleepUntilDoneUnknown(now);
      }
      sleepUntilDoneUnknownSince = 0;
      sleepActiveIdleMs = idleMs;
      sleepActiveIdleAt = Date.now();
      if (idleMs >= SLEEP_UNTIL_DONE_IDLE_MS) {
        sleepWatchPhase = 'sleeping';
        scheduleSleepUntilDoneSleep('所有会话已结束且连续 ' + Math.round(SLEEP_UNTIL_DONE_IDLE_MS / 1000) + ' 秒无操作 自动进入睡眠并熄屏');
        return 'sleeping';
      }
      sleepWatchPhase = 'ended-waiting';
      return 'waiting';
    }
    sleepUntilDoneEndedSince = 0;
    sleepActiveIdleMs = null;
    sleepActiveIdleAt = 0;
    return runSleepUntilDoneUnknown(now);
  } finally {
    sleepUntilDoneChecking = false;
  }
}
function startSleepUntilDoneWatch() {
  if (sleepUntilDoneTimer) return;
  sleepUntilDoneUnknownSince = 0;
  sleepUntilDoneEndedSince = 0;
  sleepWatchPhase = 'idle';
  sleepActiveIdleMs = null;
  sleepActiveIdleAt = 0;
  sleepUntilDoneTimer = setInterval(() => {
    runSleepUntilDoneCheck().catch((e) => log('[sleep] until-done 检查异常: ' + (e && e.message || e)));
  }, SLEEP_UNTIL_DONE_POLL_MS);
  if (sleepUntilDoneTimer && typeof sleepUntilDoneTimer.unref === 'function') sleepUntilDoneTimer.unref();
}
// 自动睡眠：仅在「会话结束后自动睡眠」条件满足时内部调用，不提供手动按钮或 HTTP 入口。
// Windows 用 SetSuspendState(Hibernate=0, ForceCritical=0, DisableWakeEvent=0)：非强制，
// 尊重其他程序的电源请求（会议、下载等）；被挡住时不强行挂起，由系统空闲策略与日志体现。
function requestSystemSleep() {
  try {
    if (IS_LINUX) {
      const c = spawn('systemctl', ['suspend'], { stdio: 'ignore' });
      c.on('error', (e) => log('[sleep] 自动睡眠失败: ' + e.message));
      c.on('exit', (code) => log(code === 0 ? '[sleep] 已请求自动睡眠 systemctl suspend' : '[sleep] 自动睡眠失败 systemctl suspend 退出码=' + code));
      return true;
    }
    if (IS_WIN) {
      const c = spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,0,0'], { stdio: 'ignore', windowsHide: true });
      c.on('error', (e) => log('[sleep] 自动睡眠失败: ' + e.message));
      c.on('exit', (code) => log('[sleep] 已请求自动睡眠 Windows SetSuspendState 退出码=' + code));
      return true;
    }
    const c = spawn('pmset', ['sleepnow'], { stdio: 'ignore' });
    c.on('error', (e) => log('[sleep] 自动睡眠失败: ' + e.message));
    c.on('exit', () => log('[sleep] 已请求自动睡眠'));
    return true;
  } catch (e) { log('[sleep] 自动睡眠失败: ' + e.message); return false; }
}
function restoreSleepMode() {
  try {
    if (!fs.existsSync(sleepModeFilePath())) return;
    const setting = readSleepModeSetting();
    cancelSleepPendingProbe();
    sleepUntilDoneCooldownUntil = 0;
    sleepLastChange = null;
    applySleepMode(setting.mode, setting.displaySleep);
    // 旧版本遗留的非法组合（如 until-done 带 displaySleep=true）归一化后回写
    writeSleepModeSetting(setting.mode, setting.displaySleep);
  } catch (e) { log('[sleep] 恢复睡眠设置失败: ' + (e && e.message || e)); }
}

function startServer() {
  const server = http.createServer((req, res) => {
    // 状态页与 /wallpapers 不走 handleApi，Host 校验必须在入口统一做；否则
    // DNS rebinding 可以把内嵌 API token 的状态页读走。
    if (!isAllowedApiHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('forbidden');
    }
    // 统一 API 入口：同步异常和 Promise 拒绝都在这里收口，避免冒泡到 uncaughtException。
    if (String(req.url || '').startsWith('/api/')) {
      const failApiRequest = (error) => {
        log('[api] 请求异常: ' + redactDiagnosticText(String((error && error.stack) || error || '未知错误'), 2000));
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) { json(res, 500, { ok: false, error: '内部错误' }); return; }
        try { res.end(); } catch (_) {}
      };
      try {
        const pending = handleApi(req, res);
        if (pending && typeof pending.then === 'function') pending.catch(failApiRequest);
      } catch (error) {
        failApiRequest(error);
      }
      return;
    }
    // 官方背景图静态服务：/wallpapers/<name>（供面板「主题」页缩略图预览）
    if (req.method === 'GET' && /^\/wallpapers\//.test(req.url)) {
      try {
        const name = path.basename(decodeURIComponent(req.url.split('?')[0].split('/').pop()));
        if (!/\.webp$/i.test(name)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        const file = path.join(WALLPAPERS_DIR, name);
        if (!fs.existsSync(file)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        res.writeHead(200, {
          'Content-Type': 'image/webp',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        });
        return res.end(fs.readFileSync(file));
      } catch (e) {
        // 500 只回固定文案：异常信息里可能带绝对路径，不回显给请求方。
        log('[wallpapers] 静态壁纸读取失败: ' + ((e && e.message) || e));
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end('internal error');
      }
    }
    // 独立应用：把注入到宿主里的同一份面板脚本原样加载到本页，样式 页签 功能与客户端内一致，
    // 不依赖调试端口与页面注入。页面内嵌 API token，只接受启动器带来的票据。
    if (req.method === 'GET' && (req.url === '/panel' || req.url === '/panel/' || String(req.url || '').startsWith('/panel?'))) {
      let parsed = null;
      try { parsed = new URL(req.url, 'http://127.0.0.1'); } catch (_) {}
      const supplied = (parsed && parsed.searchParams.get('ticket')) || '';
      if (!panelTicketMatches(supplied)) {
        res.writeHead(403, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        return res.end('<!doctype html><html lang="zh"><meta charset="utf-8"><title>' + WORKDADDY_INSTALL_NAME + '</title>' +
          '<body style="font-family:-apple-system,sans-serif;background:#0f1115;color:#e6e6e8;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
          '<div style="text-align:center"><p style="font-size:15px;margin:0 0 8px">面板需要从启动器打开</p>' +
          '<p style="color:#9a9aa0;font-size:13px;margin:0">请双击桌面图标 或从开始菜单重新打开 ' + WORKDADDY_INSTALL_NAME + '</p></div></body></html>');
      }
      try {
        const html = renderStandaloneApp({
          script: buildInjectScript(),
          appName: WORKDADDY_INSTALL_NAME,
          version: DAEMON_VERSION,
          profileName: PROFILE.name,
          theme: standaloneThemePayload(),
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        return res.end(html);
      } catch (e) {
        log('[panel] 独立应用渲染失败: ' + ((e && e.message) || e));
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end('internal error');
      }
    }
    // 独立应用窗口图标：浏览器应用窗口的标题栏与任务栏图标取页面 favicon，这里直接返回产品图标
    if (req.method === 'GET' && (req.url === '/panel/icon.ico' || req.url === '/favicon.ico')) {
      try {
        const preferred = path.join(__dirname, PROFILE.fileBase + '.ico');
        const fallback = path.join(__dirname, 'WorkDaddy.ico');
        const file = fs.existsSync(preferred) ? preferred : fallback;
        if (!fs.existsSync(file)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          return res.end('not found');
        }
        const icon = fs.readFileSync(file);
        res.writeHead(200, {
          'Content-Type': 'image/x-icon',
          'Content-Length': icon.length,
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(icon);
      } catch (e) {
        log('[panel] 独立应用图标读取失败: ' + ((e && e.message) || e));
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end('internal error');
      }
    }
    // 独立页面轮询当前主题 用于免调试端口直接应用深浅色与自定义主题
    if (req.method === 'GET' && (req.url === '/panel/theme' || req.url === '/panel/theme/')) {
      return json(res, 200, { ok: true, ...standaloneThemePayload() });
    }
    // 独立页面毛玻璃等主题的背景图（themes/<id>/background.webp）
    if (req.method === 'GET' && /^\/panel\/theme-background(\?|$)/.test(req.url)) {
      try {
        const payload = standaloneThemePayload();
        const resolved = payload.resolved === 'system' ? 'default' : payload.resolved;
        const safeId = String(resolved || '').replace(/[^A-Za-z0-9_-]/g, '_');
        const file = path.join(THEMES_DIR, safeId, 'background.webp');
        if (!safeId || !fs.existsSync(file)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          return res.end('not found');
        }
        const image = fs.readFileSync(file);
        res.writeHead(200, {
          'Content-Type': 'image/webp',
          'Content-Length': image.length,
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(image);
      } catch (e) {
        log('[panel] 独立应用主题背景读取失败: ' + ((e && e.message) || e));
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        return res.end('internal error');
      }
    }
    // 独立应用原生标题栏显示版本号
    if (req.method === 'GET' && (req.url === '/panel/version' || req.url === '/panel/version/')) {
      return json(res, 200, { ok: true, version: DAEMON_VERSION });
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      // web/ 调试界面已移除（web 目录不再打包），根路径只保留运行状态；面板必须由启动器打开。
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        '<!doctype html><html lang="zh"><meta charset="utf-8"><title>' + WORKDADDY_INSTALL_NAME + '</title>' +
        '<body style="font-family:-apple-system,sans-serif;background:#0f1115;color:#e6e6e8;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">' +
        '<div style="text-align:center"><h1 style="margin:0 0 8px">' + WORKDADDY_INSTALL_NAME + ' v' + DAEMON_VERSION + '</h1>' +
        '<p style="color:#9a9aa0;margin:0">守护进程运行中 面板请从桌面图标或开始菜单打开</p>' +
        '<p style="color:#555;font-size:12px;margin-top:16px">' + PROFILE.name + '</p>' +
        '</div></body></html>'
      );
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  // 畸形请求行/请求头在 HTTP 解析层就被拒绝时，用 JSON 400 收口而不是让 socket 异常冒泡。
  server.on('clientError', (error, socket) => {
    if (!socket || !socket.writable || socket.destroyed) {
      try { if (socket) socket.destroy(); } catch (_) {}
      return;
    }
    const body = JSON.stringify({ ok: false, error: '请求格式无效' });
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ' +
        Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
    } catch (_) {
      try { socket.destroy(); } catch (__) {}
    }
  });

  // 每个 profile 的候选端口完全不重叠。显式端口由 launcher 预先选定，
  // 直接运行 daemon 时才在本 profile 的持久化/固定候选中回退。
  const ports = ALLOW_UI_PORT_FALLBACK
    ? profileUiPortCandidates(PROFILE.id, { persistedPort: readUiPortFile(), preferredPort: UI_PORT_BASE })
    : [UI_PORT_BASE];
  const tryListen = (attempt) => {
    const port = ports[attempt];
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE' && attempt + 1 < ports.length) {
        log(`[http] 端口 ${port} 不可绑定 改用当前 profile 备用端口 ${ports[attempt + 1]}`);
        tryListen(attempt + 1);
      } else {
        log(`[http] 启动失败: ${e.message}`);
        process.exit(1);
      }
    });
    server.listen(port, HOST, () => {
      ACTUAL_PORT = port;
      writeUiPortFile(port);
      log(`[http] Web 界面: http://${HOST}:${port}  (数据目录: ${DATA_DIR})`);
      scheduleOfficialAlignmentAfterStartup();
      schedulePackageCleanupAfterStartup();
    });
  };
  tryListen(0);
}

/* ================= 启动 ================= */

process.on('uncaughtException', (error) => {
  log('[fatal] 未捕获异常: ' + (error && error.stack || error));
  captureException(error, { stage: 'daemon-uncaught' }).catch(() => {});
  setTimeout(() => process.exit(1), 5500);
});
process.on('unhandledRejection', (reason) => {
  log('[fatal] 未处理 Promise 异常: ' + (reason && reason.stack || reason));
  captureException(reason, { stage: 'daemon-unhandled-rejection' }).catch(() => {});
});

// 一次性子进程模式必须等到 safeClientRunning() 所需的所有依赖完成初始化后再执行。
// 放在 daemon 锁、HTTP 服务和后台任务启动前，探测进程不会抢占正常 daemon 实例。
if (PROBE_CLIENT_RUNNING) {
  // 周期性状态刷新只做轻量存在性探测（tasklist，不经 WMI）；
  // 完整 CIM 验证保留给用户主动操作。
  process.stdout.write(JSON.stringify({ running: lightClientRunning() }));
  process.exit(0);
}

ensureDirs(DATA_DIR, log);
if (!acquireDaemonLock()) {
  // 已有 daemon 在跑：这是正常退出，不是崩溃。留下意图让 watchdog 停止重试，
  // 否则两个 launcher 会形成「启动-退出-再启动」的 3 秒死循环。
  try { daemonExitIntent.writeIntentIfAbsent(DATA_DIR, 'duplicate-lock'); } catch (_) {}
  process.exit(0);
}
// 元数据损坏（断电留下全零文件等）时先从备份恢复，避免后续所有读写都抛错。
try {
  const metaRecovery = recoverCorruptMetaFromBackup(DATA_DIR);
  if (metaRecovery && metaRecovery.recovered) {
    log('[meta] 元数据损坏 已从备份恢复: ' + metaRecovery.from + ' 原文件留存 ' + metaRecovery.corruptCopy);
  }
} catch (error) {
  log('[meta] 元数据自动恢复失败: ' + ((error && error.message) || error));
}
// 未完成的去重 journal：先尝试原地补回被删的会话行与隔离区正文，再决定是否告警。
// 只告警会让用户每次开机都看到「会话少了，请恢复备份」，而恢复备份要退出客户端、
// 整体回滚，代价远大于把 21 行插回去。原地修复失败才保留 recoveryRequired。
try {
  const journalInspection = inspectJournal(DATA_DIR);
  if (journalInspection.recoveryRequired) {
    const stage = journalInspection.journal && journalInspection.journal.stage ? journalInspection.journal.stage : 'unknown';
    log('[shared-pool] 检测到未完成的去重 journal stage=' + stage + ' 开始原地修复 ' + journalInspection.reason);
    Promise.resolve()
      .then(() => repairInterruptedSharedPoolDedupe('startup'))
      .then(async (result) => {
        if (result && result.repaired) {
          log('[shared-pool] 启动期原地修复完成 rows=' + result.rows + ' files=' + result.files);
          // 补回的行来自去重前的备份，user_id 仍是旧账号。池开着就必须立刻把归属
          // 收回当前账号，否则用户重进后看到的正是「会话回来了却不在当前账号」。
          if (sharedSessionPoolEnabled()) {
            try {
              const adopted = await adoptSharedPoolNow('startup-repair');
              log('[shared-pool] 启动期补回后已把会话归属收回当前账号 sessions='
                + ((adopted && adopted.migrated && adopted.migrated.sessions) || 0));
            } catch (error) {
              log('[shared-pool] 启动期补回后归属对齐失败: ' + ((error && error.message) || error));
            }
          }
        } else {
          log('[shared-pool] 启动期原地修复未完成 ' + ((result && result.reason) || 'unknown') + ' 会话页仍可使用恢复备份');
        }
      })
      .catch((error) => log('[shared-pool] 启动期原地修复失败: ' + ((error && error.message) || error)));
  }
} catch (_) {}
// CodeDaddy 迁移 journal 同样只告警：状态接口已暴露 recoveryRequired，
// 用户可先打开客户端再走恢复；启动阶段不主动搬移任何目录。
try {
  const pendingMigration = codeBuddyFiles ? codeBuddyFiles.inspectMigration() : null;
  if (pendingMigration && pendingMigration.recoveryRequired) {
    log('[shared-pool] 检测到未确认的 CodeDaddy 会话迁移 请先在会话页使用恢复备份恢复 ' + (pendingMigration.reason || 'catalog 提交结果未知'));
  }
} catch (_) {}
// 上次共享池恢复若在覆盖数据库途中崩溃，先按 undo 快照回滚，避免用半写的主库
// 继续服务。主库被官方客户端占用时保留标记，等下一次恢复（客户端已关闭）再处理。
try {
  const restoreRecovery = recoverInterruptedRestore(DATA_DIR);
  if (restoreRecovery && restoreRecovery.recovered) {
    log('[shared-pool] 已回滚上次中断的恢复: ' + restoreRecovery.undoDir);
    // 主库被 undo 快照写回：读缓存必须失效，否则启动后的读取仍是半写状态。
    try { invalidateReadCache(); } catch (cacheError) { log('[shared-pool] 回滚后失效会话读取缓存失败: ' + cacheError.message); }
  } else if (restoreRecovery && restoreRecovery.reason
    && restoreRecovery.reason !== 'no-marker' && restoreRecovery.reason !== 'db-valid') {
    // 不可继续的中断恢复（另一个进程在恢复 / 库被占用 / undo 快照缺失）不能静默丢掉：
    // 写进日志与共享池状态，面板才能解释「为什么会话看起来还是去重后的样子」。
    // no-marker / db-valid 是正常启动的结论，记录它们会让每次启动都误报「恢复未完成」。
    log('[shared-pool] 上次恢复未完成未回滚: reason=' + restoreRecovery.reason
      + ' blocked=' + (restoreRecovery.blocked ? 1 : 0)
      + (restoreRecovery.message ? ' ' + restoreRecovery.message : ''));
    recordSharedPoolRestoreBlocked(restoreRecovery.reason, restoreRecovery.message, {
      blocked: restoreRecovery.blocked === true,
    });
  }
} catch (error) {
  log('[shared-pool] 中断恢复回滚失败: ' + (error && error.message ? error.message : error));
}
// 未完成的会话事务：有操作日志或恢复锁时先自动补偿，失败则保留锁挡住写入，
// 等用户在面板/接口重试补偿；不会因为上次回滚失败就把写入永久卡死。
try {
  const pendingOps = sessionOps.inspectPending(DATA_DIR);
  if ((pendingOps.pending && pendingOps.pending.length) || pendingOps.recovery) {
    const stages = (pendingOps.pending || []).map((journal) => journal.id + ':' + journal.stage).join(',');
    log('[session-ops] 检测到未完成的会话操作 开始补偿 ' + (stages || (pendingOps.recovery && pendingOps.recovery.kind) || 'unknown'));
    Promise.resolve()
      .then(() => retrySessionOperationRecovery('startup'))
      .then((result) => {
        if (result && result.ok) log('[session-ops] 启动期补偿完成 recovered=' + (result.recovered ? 1 : 0));
        else log('[session-ops] 启动期补偿未完成: ' + ((result && result.error) || 'unknown'));
      })
      .catch((error) => log('[session-ops] 启动期补偿失败: ' + ((error && error.message) || error)));
  }
} catch (error) {
  log('[session-ops] 检查未完成的会话操作失败: ' + ((error && error.message) || error));
}
// 上次删除时被占用的消息文件：启动后重试清理残留孤儿文件（数据库行已删）。
try {
  Promise.resolve()
    .then(() => sessionDeleteCleanup.start())
    .then((result) => {
      if (result && result.cleaned) log('[sessions-delete-cleanup] 启动期已清理残留会话文件 ' + result.cleaned + ' 个');
      else if (result && result.remaining) log('[sessions-delete-cleanup] 仍有 ' + result.remaining + ' 个会话的残留文件待清理');
    })
    .catch((error) => log('[sessions-delete-cleanup] 启动期清理残留文件失败: ' + ((error && error.message) || error)));
} catch (_) {}
// 单实例锁已获取，现在可以安全继续上次未完成的归属迁移。
try {
  if (fs.existsSync(OWNERSHIP_MIGRATION_FILE)) {
    const saved = JSON.parse(fs.readFileSync(OWNERSHIP_MIGRATION_FILE, 'utf8'));
    // 落盘状态可能带 pending 数组（多个账号/会话同时待迁移）。以落盘为准逐项
    // 入队；状态文件是跨重启的唯一可信来源（ownershipMigration.list() 只是内存态）。
    const pendingItems = Array.isArray(saved && saved.pending) ? saved.pending : [];
    if (pendingItems.length) {
      let queued = 0;
      for (const item of pendingItems) {
        const itemUid = item && typeof item.uid === 'string' ? item.uid.trim() : '';
        if (!itemUid) continue;
        const itemSessionId = item && typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
        log('[shared-pool-switch] 恢复未完成归属迁移 uid=' + itemUid.slice(0, 8)
          + (itemSessionId ? ' session=' + itemSessionId.slice(0, 8) : ''));
        ownershipMigration.enqueue(itemUid, itemSessionId || undefined);
        queued++;
      }
      if (!queued) try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {}
    } else {
      const savedUid = saved && typeof saved.uid === 'string' ? saved.uid.trim() : '';
      if (savedUid) {
        log('[shared-pool-switch] 恢复未完成归属迁移 uid=' + savedUid.slice(0, 8));
        ownershipMigration.enqueue(savedUid);
      } else {
        try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {}
      }
    }
  }
} catch (error) {
  log('[shared-pool-switch] 归属迁移状态文件无效 已忽略: ' + (error && error.message ? error.message : error));
  try { fs.unlinkSync(OWNERSHIP_MIGRATION_FILE); } catch (_) {}
}
// 共享会话池约定「会话跟随当前登录账号」。WorkBuddy 原生界面切换账号不会
// 经过 /api/switch，若不在这里对齐一次，用户会看到「明明有会话却是空的」。
// 归属账本要赶在这次对齐之前补历史：对齐会改写 sessions.user_id，之后迁移看到
// 「已有归属段」就会跳过，备份里那份旧归属再也补不回来。
const ownerBootstrap = ensureOwnerPeriodsBootstrap();
if (PROFILE.capabilities.sharedPoolStartupAlign && sharedSessionPoolEnabled()) {
  setTimeout(() => {
    Promise.resolve().then(async () => {
      // 启动对齐不能和账号切换/共享池操作抢同一份数据库；存在待恢复 journal
      // 时也必须先让用户走恢复流程。
      if (accountSwitchInProgress || sharedPoolOperationInFlight || sharedPoolRestoreInProgress) {
        log('[shared-pool] 启动归属对齐跳过 账号切换或共享池操作正在进行');
        return;
      }
      try {
        if (inspectJournal(DATA_DIR).recoveryRequired) {
          log('[shared-pool] 启动归属对齐跳过 存在待恢复的去重 journal');
          return;
        }
      } catch (_) {}
      const account = currentAccount();
      if (!account || !account.uid) return;
      await ownerBootstrap;
      // 池里的连接恒定是「全部会话连全部账号」：旧版本或上次迁移失败留下的
      // 逐条名单在启动时清掉，图与同步设置都从这一个真相出发。
      try {
        if (normalizeSharedPoolConnections()) log('[shared-pool] 启动时已把逐条连接归一为全部账号');
      } catch (error) {
        log('[shared-pool] 启动连接归一失败: ' + (error && error.message ? error.message : error));
      }
      const result = await migrateSharedPoolOwnership(account.uid, 'shared-pool-startup');
      if (result && result.sessions > 0) {
        log(`[shared-pool] 启动时已把 ${result.sessions} 个会话归属对齐到当前账号 ${account.uid.slice(0, 8)}`);
      }
    }).catch((error) => log('[shared-pool] 启动归属对齐失败: ' + error.message));
  }, 2500).unref();
}
startClientRunningMonitor();
// 独立应用的面板由守护进程自己提供 关闭宿主客户端不能连带停掉守护进程 否则面板直接失联。
const sessionBackupRecovery = sessionSync.recoverSyncBackups(path.join(DATA_DIR, 'session-sync-backups'), { targetRoot: PROFILE.dataRoot });
if (sessionBackupRecovery.recovered || sessionBackupRecovery.retained || sessionBackupRecovery.failed) {
  log(`[session-sync-backups] 启动恢复 ${sessionBackupRecovery.recovered} 个未完成追加同步 保留 ${sessionBackupRecovery.retained} 个待处理`);
}
const sessionBackupCleanup = sessionSync.pruneSyncBackups(path.join(DATA_DIR, 'session-sync-backups'));
if (sessionBackupCleanup.removed || sessionBackupCleanup.retainedRecovery) {
  log(`[session-sync-backups] 启动清理 ${sessionBackupCleanup.removed} 个无用备份 保留 ${sessionBackupCleanup.retainedRecovery} 个 recovery-needed 备份`);
}
const automationAgentPaths = ensureAgentBridge(DATA_DIR, { profileId: PROFILE.id });
function scanAutomationAgentInbox() {
  const imported = importAgentInbox(DATA_DIR, { profileId: PROFILE.id });
  imported.forEach((item) => log(`[automation-agent] request=${item.requestId} ${item.ok ? 'imported=' + item.taskId : 'rejected=' + item.error}`));
  if (imported.some((item) => item && item.ok)) {
    invalidateAutomationsCache();
    wakeAutomationScheduler();
  }
}
// 收件箱改用目录事件触发，30 秒轮询仅作为事件丢失时的兜底，避免每秒 readdir。首次扫描放在调度器初始化之后。
let automationInboxScanTimer = null;
try {
  const automationInboxWatcher = fs.watch(automationAgentPaths.inboxDir, { persistent: false }, () => {
    if (automationInboxScanTimer) return;
    automationInboxScanTimer = setTimeout(() => {
      automationInboxScanTimer = null;
      scanAutomationAgentInbox();
    }, 1000);
    automationInboxScanTimer.unref && automationInboxScanTimer.unref();
  });
  automationInboxWatcher.on('error', () => {});
} catch (_) { /* 不支持目录事件的平台走 30 秒轮询 */ }
const automationAgentInboxTimer = setInterval(scanAutomationAgentInbox, 30000);
automationAgentInboxTimer.unref && automationAgentInboxTimer.unref();
CREDIT_USAGE_STORE.initialize().catch((error) => log('[credits-usage] 初始化数据库失败: ' + error.message));
// CodeDaddy 在 IDE 里运行时，聊天界面是 workbench 的 webview，注入脚本运行在 workbench，
// 发现不到聊天会话的 controller，renderer 侧限速观察器不会触发，面板会一直显示「健康」。
// 宿主扩展会把每次 429 写进 <dataRoot>/logs/<日期>/<窗口>.log；这里增量读取日志尾部，
// 把模型与重置时间落进限流记录，再通知面板刷新。只读官方诊断日志，不发任何请求。
// 来源差异登记在 CAPABILITY_MATRIX.differences.modelRateLimitSource。
// 单条 IDE 限速事件的归属判断与落库。账号无法确认或事件早于最后一次切号时，
// 必须留下诊断日志而不是静默丢弃，否则面板会永远显示健康且无从排查。
async function handleIdeRateLimitEvent(event) {
  const account = currentAccount();
  const uid = String(account && account.uid || '').trim();
  const modelId = String(event && event.modelId || '');
  const observedAt = Number.isFinite(event && event.observedAt) ? event.observedAt : Date.now();
  const observedIso = new Date(observedAt).toISOString();
  if (!uid) {
    log('[model-rate-limit] 账号未识别 跳过 IDE 限速记录: model=' + (modelId || 'unknown') +
      ' observedAt=' + observedIso);
    return false;
  }
  if (observedAt < accountSwitchWatermark) {
    log('[model-rate-limit] 丢弃切号前的 IDE 限速事件: model=' + (modelId || 'unknown') +
      ' observedAt=' + observedIso +
      ' switchedAt=' + new Date(accountSwitchWatermark).toISOString());
    return false;
  }
  await CREDIT_USAGE_STORE.saveModelRateLimit({
    uid,
    modelId,
    modelName: event.modelName || modelId,
    resetAt: Number.isFinite(event.resetAt) ? event.resetAt : null,
    observedAt,
    source: 'ide-log',
    reasonCode: RATE_LIMIT_REASON_CODE,
  });
  log('[model-rate-limit] IDE 日志记录限速: uid=' + uid.slice(0, 8) +
    ' model=' + modelId +
    ' reset=' + (Number.isFinite(event.resetAt) ? new Date(event.resetAt).toISOString() : 'unknown'));
  // 6004=额度耗尽：与 renderer 上报路径（/api/model-rate-limit）同源，当场反推额度并落库，
  // 让 CodeDaddy 的悬浮额度条也能换算剩余积分与 token。账单此刻最完整，也免得必须切过去
  // 打开额度面板才生成估值；免费模型账单 credit 记 0 也会落行（见 saveModelQuotaEstimateForLimit）。
  // 反推失败不能影响限流记录本身，所以单独包 try/catch。
  if (RATE_LIMIT_REASON_CODE === MODEL_QUOTA_EXHAUST_REASON) {
    try {
      await refreshAccountBilling(uid, { from: Date.now() - 2 * MODEL_QUOTA_PERIOD_MS });
      await saveModelQuotaEstimateForLimit({ uid, modelId, observedAt, resetAt: event.resetAt, now: Date.now() });
    } catch (error) {
      log('[quota] IDE 日志上报反推额度失败: ' + String(error && error.message || error).slice(0, 160));
    }
  }
  notifyAccountsUpdated();
  return true;
}

let codeBuddyRateLimitWatcher = null;
if (PROFILE.capabilities.modelRateLimitSource === 'ide-log') {
  codeBuddyRateLimitWatcher = createCodeBuddyRateLimitLogWatcher({
    logsRoot: path.join(PROFILE.dataRoot, 'logs'),
    log,
    onRateLimit: handleIdeRateLimitEvent,
  });
  codeBuddyRateLimitWatcher.start();
  log('[model-rate-limit] IDE 日志观察已启动: ' + path.join(PROFILE.dataRoot, 'logs'));
}
// 账号凭据每日保活：启动 20 秒后检查一次，此后每 6 小时检查；当天已刷新过的账号会自动跳过。
setTimeout(() => { runAccountTokenKeepalive('startup').catch(() => {}); }, 20000).unref?.();
const accountTokenKeepaliveTimer = setInterval(() => {
  runAccountTokenKeepalive('interval').catch(() => {});
}, ACCOUNT_TOKEN_KEEPALIVE_INTERVAL_MS);
accountTokenKeepaliveTimer.unref && accountTokenKeepaliveTimer.unref();
// 首次启动初始化（新电脑 / 数据目录为空时）：内置壁纸 + WorkDaddy 主题 + 默认蒙版 10%
initBuiltinAssets();
// 会话工作目录修复默认关闭；仅在显式开启时启动 5 秒定时器，避免无意义的空转。
if (process.env.WORKDADDY_REPAIR_MISSING_SESSION_WORKSPACES === '1') {
  repairMissingSessionWorkspaces().catch((error) => log('[sessions-cwd-repair] 启动修复失败: ' + error.message));
  const sessionCwdRepairTimer = setInterval(() => {
    repairMissingSessionWorkspaces().catch((error) => log('[sessions-cwd-repair] 定时修复失败: ' + error.message));
  }, 5000);
  sessionCwdRepairTimer.unref && sessionCwdRepairTimer.unref();
}
log('WorkBuddy 多账号切换器启动 (CDP 模式)');
// 上次 daemon 退出时还没写完结果的 running 记录已经失去运行进程：启动时标记为失败，
// 避免被保留策略当成运行中永久保护。
try {
  const reconciled = automationSessionRetention.reconcileRunning(DATA_DIR);
  if (reconciled.updated) log('[automation-retention] 启动修正未结束的运行记录 ' + reconciled.updated + ' 条');
} catch (error) {
  log('[automation-retention] 启动修正在途记录失败: ' + error.message);
}
// 自动化会话在回收站只保留 7 天：启动 90 秒后跑一次，之后每 6 小时一次。
// 延迟启动避免和启动时的会话同步抢锁；定时器 unref，不阻止进程退出。
const automationRetiredPurgeTimer = setInterval(() => {
  purgeRetiredAutomationSessions('定期清理').catch((error) => log('[automation-retention] 回收站清理失败: ' + error.message));
}, 6 * 3600 * 1000);
automationRetiredPurgeTimer.unref && automationRetiredPurgeTimer.unref();
const automationRetiredPurgeStartup = setTimeout(() => {
  purgeRetiredAutomationSessions('启动清理').catch((error) => log('[automation-retention] 回收站清理失败: ' + error.message));
}, 90 * 1000);
automationRetiredPurgeStartup.unref && automationRetiredPurgeStartup.unref();
// 官方内嵌编辑器遗留的 editor-sdk-* 工作区目录不属于会话库，启动 90 秒后回收一次，
// 之后每 24 小时一次；与回收站清理同样延迟启动，避免和启动时的会话同步抢锁。
const workspaceOrphanCleanupTimer = setInterval(() => {
  cleanupOrphanWorkspaceSessions('定期清理').catch(() => {});
}, 24 * 3600 * 1000);
workspaceOrphanCleanupTimer.unref && workspaceOrphanCleanupTimer.unref();
const workspaceOrphanCleanupStartup = setTimeout(() => {
  cleanupOrphanWorkspaceSessions('启动清理').catch(() => {});
}, 90 * 1000);
workspaceOrphanCleanupStartup.unref && workspaceOrphanCleanupStartup.unref();
// 启动日志必须能区分「文件冲突」和「取钥失败导致凭据未解密」：否则用户只看到
// (未唯一确认)，会先怀疑登录文件本身坏了，而不是 5.12.x 的加密密钥取不到。
function describeAuthResolution(auth = authResolutionSummary()) {
  if (auth.file) {
    const parts = [auth.fileName || auth.file];
    if (auth.uid) parts.push(`uid=${auth.uid}`);
    if (auth.degraded) parts.push(`凭据不可用 ${auth.degradedReason || 'token-undecryptable'}`);
    if (auth.degraded && auth.key && auth.key.lastError) parts.push(`取钥失败: ${auth.key.lastError}`);
    if (auth.fallbackRecordCount) parts.push(`已从明文备份恢复 ${auth.fallbackRecordCount} 份凭据`);
    return parts.join(' ');
  }
  if (auth.reason === 'conflict') {
    const decrypt = auth.encryptedRecordCount
      ? ` 其中 ${auth.encryptedRecordCount} 份凭据未解密${auth.key && auth.key.lastError ? `（取钥失败: ${auth.key.lastError}）` : ''}`
      : ' 属于登录文件冲突';
    return `(未唯一确认 ${auth.recordCount} 份登录文件都带 lastLogin 标记${decrypt})`;
  }
  if (auth.reason === 'no-records') {
    return auth.authFileCount
      ? `(未找到可解析的登录文件 目录中 ${auth.authFileCount} 份文件${auth.key && auth.key.lastError ? `，取钥失败: ${auth.key.lastError}` : ' 可能是凭据未解密或文件损坏'})`
      : '(未找到可解析的登录文件)';
  }
  if (auth.reason === 'unconfigured') return '(当前 profile 未配置登录文件)';
  return '(未唯一确认)';
}
const startupAuthSummary = authResolutionSummary();
log(`登录信息文件: ${describeAuthResolution(startupAuthSummary)}`);
if (startupAuthSummary.degraded) {
  log(`[auth] 当前账号已确认但凭据不可用 账号范围任务仍会显示 依赖 token 的操作会失败并提示 取钥状态: ${JSON.stringify(startupAuthSummary.key)}`);
}
log(`备份目录: ${DATA_DIR}`);
updateDebug('daemon-start', { authFile: currentAuthFile(), auth: startupAuthSummary, dataDir: DATA_DIR, appPath: IS_WIN ? WORKDADDY_DIR_WIN : macWorkDaddyAppPath(), apiPort: UI_PORT_BASE });

// 内置模板名单由能力项计算：签到模板跟随 checkin，成长模板跟随 growthDaily。
// 依赖 DOM 注入的关闭首页弹窗任务已下架，旧安装副本由 removeUnlistedBuiltinTasks 清理。
const presetFiles = builtinAutomationPresetFiles(PROFILE);
if (!presetFiles.length) {
  removeBuiltinTasks(DATA_DIR);
} else {
  // 「逐账号手动保活」会真实切换登录账号并新建会话，既打扰用户又可能在
  // 客户端重启时残留会话索引锁，已正式下架。启动时清掉旧版本安装的副本；
  // 标记保留，避免升级或账号同步把它重新装回来。
  // 旧版本装过、当前版本已不再分发的内置任务只有 managed 标记，升级时不会被
  // 覆盖，会一直留在 automations.json 里变成历史条目。这里按当前预设名单收敛：
  // 只删程序装过且不在名单里的任务，用户自建任务与曾被用户接管的条目不动。
  const presetIds = [];
  for (const preset of presetFiles) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'builtin/automations', preset), 'utf8').replace(/^\uFEFF/, ''));
      presetIds.push(String(raw && raw.id || '').trim());
    } catch (_) { presetIds.length = 0; break; }
  }
  if (presetIds.length === presetFiles.length && presetIds.every(Boolean)) {
    try {
      const removedLegacy = removeUnlistedBuiltinTasks(DATA_DIR, presetIds);
      if (removedLegacy.length) log('[automation] 已清理旧版内置任务: ' + removedLegacy.join(', '));
    } catch (error) { log('[automation] 清理旧版内置任务失败: ' + error.message); }
  }
  for (const preset of presetFiles) {
    try {
      const file = path.join(__dirname, 'builtin/automations', preset);
      // 国际版此前不安装任何内置任务，旧版本清场会留下托管标记，installBuiltinTask
      // 见到标记会当成已下架预设直接跳过。签到模板对它们是新增分发，安装前先清掉
      // 这类遗留标记，让任务能重新装上。
      if (PROFILE.capabilities.builtinAutomations === false) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        reAdmitBuiltinTask(DATA_DIR, String(raw && raw.id || '').trim());
      }
      const result = installBuiltinTask(DATA_DIR, file, PROFILE);
      if (result && result.status === 'upgraded') log(`[automation] 内置任务已升级: ${preset} (revision ${result.revision})`);
    }
    catch (_) { log('[automation] 初始化内置任务失败: ' + preset); }
  }
}
restoreSleepMode();
startServer();
// 源码开发模式下，scripts/*.js 变化后即使 DAEMON_VERSION 未变也要重新加载。
// watchdog 会在 daemon 退出后拉起新进程；没有 watchdog 时保持运行，避免面板失联。
function watchdogAvailable() {
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, 'watchdog.pid'), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (_) { return false; }
}
function runtimeCodeSignature() {
  let entries;
  try { entries = fs.readdirSync(__dirname, { withFileTypes: true }); } catch (_) { return ''; }
  const parts = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    // watchdog 自身无法热重载，监控其余运行时脚本即可。
    if (entry.name === 'watchdog.js') continue;
    try {
      const stat = fs.statSync(path.join(__dirname, entry.name));
      parts.push(entry.name + ':' + stat.mtimeMs + ':' + stat.size);
    } catch (_) {}
  }
  return parts.sort().join('|');
}
if (watchdogAvailable()) {
  let codeSignature = runtimeCodeSignature();
  let pendingCodeSignature = '';
  const codeReloadTimer = setInterval(() => {
    const next = runtimeCodeSignature();
    if (next === codeSignature) { pendingCodeSignature = ''; return; }
    // 要求连续两个周期一致，避免编辑器写到一半时重启。
    if (pendingCodeSignature !== next) { pendingCodeSignature = next; return; }
    // 账号切换/会话复制进行中先不重启，等空闲后的下一轮。
    if (accountSwitchInProgress || autoCopyWorkerRunning || autoCopyQueue.length || sessionCopyLocks.size) return;
    pendingCodeSignature = '';
    codeSignature = next;
    log('[reload] 检测到 scripts/*.js 代码变化 退出以重新加载');
    try { daemonExitIntent.writeIntent(DATA_DIR, 'reload'); } catch (_) {}
    setTimeout(() => process.exit(0), 200);
  }, 5000);
  codeReloadTimer.unref && codeReloadTimer.unref();
}
// 本地会话检索索引：延迟启动，避开首次会话数据库/HTTP 初始化高峰。
// 客户端可能比 daemon 更晚就绪：CodeDaddy 冷启动要几十秒才暴露原生会话总线，
// daemon 先起时首次扫描必然读不到会话列表。start() 内部会吞掉这个失败并复位
// started，不补跑就要等 6 小时的定时校正，索引会一直空着。
const SESSION_SEARCH_START_DELAYS = [3000, 5000, 15000, 30000, 60000, 120000];
function scheduleSessionSearchStart(attempt) {
  // 首次搜索或增量索引可能已经启动过；全量扫描每个进程只跑一次。
  if (SESSION_SEARCH.status().started) return;
  const delay = SESSION_SEARCH_START_DELAYS[attempt];
  if (delay === undefined) return;
  // 计时器 unref：进程退出不靠它撑着，也就不需要留一份句柄表来清理。
  const timer = setTimeout(() => {
    if (SESSION_SEARCH.status().started) return;
    SESSION_SEARCH.start()
      .then(() => {
        // started 仍为 false 说明会话列表没读出来（客户端还没就绪），继续退避补跑。
        if (!SESSION_SEARCH.status().started) scheduleSessionSearchStart(attempt + 1);
      })
      .catch((error) => {
        log('[session-search] 后台索引失败: ' + error.message);
        scheduleSessionSearchStart(attempt + 1);
      });
  }, delay);
  timer.unref && timer.unref();
}
scheduleSessionSearchStart(0);
// 本地会话检索索引的定时校正：低优先级，默认 6 小时一次。
// 可用 WORKDADDY_SEARCH_REINDEX_HOURS 调整，限制 1–168 小时。
const SESSION_SEARCH_REINDEX_HOURS = (() => {
  const raw = Number(process.env.WORKDADDY_SEARCH_REINDEX_HOURS);
  if (!Number.isFinite(raw) || raw <= 0) return 6;
  return Math.min(168, Math.max(1, raw));
})();
const sessionSearchReindexTimer = setInterval(() => {
  SESSION_SEARCH.reindex().catch((error) => log('[session-search] 定时校正失败: ' + error.message));
}, SESSION_SEARCH_REINDEX_HOURS * 60 * 60 * 1000);
sessionSearchReindexTimer.unref && sessionSearchReindexTimer.unref();
if (codeBuddyNative) {
  const nativeAuthBackupTimer = setInterval(() => {
    if (!accountSwitchInProgress) scheduleBackup('native-auth');
  }, 15000);
  // 不参与事件循环存活：daemon 退出时不该被这个 15 秒轮询拖住。
  nativeAuthBackupTimer.unref && nativeAuthBackupTimer.unref();
}
// 所有产品都要定期补挂认证目录/登录文件监听：WorkBuddy 5.13 可能在运行期间才把登录文件
// 迁到 <数据根>/auth/，fs.watch 失败后也需要重试；否则会继续盯旧路径导致备份/持有者失联。
if (!codeBuddyNative) {
  const authWatcherRetryTimer = setInterval(() => {
    if (typeof refreshAuthWatchers === 'function') refreshAuthWatchers();
  }, 15000);
  authWatcherRetryTimer.unref && authWatcherRetryTimer.unref();
}
// Migrate legacy target row baselines off the switch hot path. This is a
// metadata-only repair and does not read any session payload files.
setTimeout(() => { migrateAutoCopyTargetRevisionBaselines().catch(() => {}); }, 0);
// All automatic check-in entry points are owned by the visible automation task.
// Event-driven scheduler: wake at the earliest nextDueAt instead of polling every second.
const tickAutomationSchedules = createScheduleTicker(DATA_DIR);
const AUTOMATION_SCHEDULE_MAX_DELAY = 60 * 1000;
let automationScheduleTimer = null;
let automationContextWarning = { key: '', at: 0 };
// 账号上下文未知时：能按任务范围找到本地备份的任务会临时切号执行；找不到备份的
// 才真正跳过。两种数量都必须显式记录，避免用户第二天发现任务「没跑」。
function noteAutomationContextSkip(state) {
  if (!state || !state.accountContextUnknown) return;
  const scheduled = Number(state.scheduledScopedTasks) || 0;
  const blocked = Number(state.unscheduledScopedTasks) || 0;
  if (!scheduled && !blocked) return;
  const key = `${scheduled}|${blocked}|${state.reason || ''}|${state.degraded ? 1 : 0}`;
  const now = Date.now();
  if (automationContextWarning.key === key && now - automationContextWarning.at < 30 * 60 * 1000) return;
  automationContextWarning = { key, at: now };
  const reason = state.reason === 'conflict' || state.reason === 'canonical-degraded'
    ? '登录文件无法唯一确认当前账号'
    : state.degraded ? '登录文件凭据未解密' : '未读取到当前账号';
  log(`[automation] 账号上下文未知 ${reason} ${scheduled} 个账号范围任务将按各自账号临时切号执行 ${blocked} 个缺少可用账号备份本次不调度`);
}
// 仅用户主动点击「升级为云端发送」时才调用：保守迁移严格匹配 hy3 保活签名的旧任务，
// 迁移前做字节级完整备份，失败保留原任务；不写任何幂等标记，绝不在启动/读取/调度/保存路径自动执行。
function migrateStandaloneHy3Tasks(dataDir = DATA_DIR, options = {}) {
  if (!STANDALONE_WINDOW && !options.forceStandalone) return { ok: true, skipped: true, migrated: [] };
  const storeFile = path.join(dataDir, 'automations.json');
  let original = '';
  try { original = fs.readFileSync(storeFile, 'utf8'); }
  catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
    return { ok: true, skipped: true, migrated: [] };
  }
  const tasks = readAutomations(dataDir);
  let nextTasks;
  let migrated;
  if (options.id) {
    const index = tasks.findIndex((task) => task.id === options.id && isStandaloneHy3KeepAliveTask(task));
    if (index < 0) return { ok: true, skipped: true, migrated: [] };
    const single = migrateHy3TasksForStandalone(tasks[index]);
    nextTasks = tasks.slice();
    nextTasks[index] = single.tasks;
    migrated = single.migrated;
  } else {
    const result = migrateHy3TasksForStandalone(tasks);
    nextTasks = result.tasks;
    migrated = result.migrated;
  }
  if (!Array.isArray(migrated) || !migrated.length) return { ok: true, skipped: true, migrated: [] };
  const backup = path.join(dataDir, 'automations.hy3-migration-' + Date.now().toString(36) + '.bak');
  fs.writeFileSync(backup, original, { mode: 0o600 });
  try {
    writeAutomations(dataDir, nextTasks);
    log(`[automation] 独立应用手动升级 hy3 保活任务 ${migrated.length} 个 备份 ${path.basename(backup)}`);
    return { ok: true, skipped: false, migrated, backup };
  } catch (error) {
    try { fs.writeFileSync(storeFile, original, { mode: 0o600 }); } catch (_) {}
    throw error;
  }
}
function runAutomationSchedules() {
  if (automationScheduleTimer) { clearTimeout(automationScheduleTimer); automationScheduleTimer = null; }
  // 独立应用对阻断任务按触发槽位生成 skipped 记录，可见能力边界而不计入失败统计。
  try {
    const now = Date.now();
    const currentUid = String((currentAccount() || {}).uid || '').trim();
    // 账号上下文未知时不能只展示任务：取全部任务，过滤没有可用备份的任务。
    // 按范围临时切号执行。没有可用备份的任务不进入 ticker，避免白白消耗本次
    // interval / wall-clock 槽位；备份恢复后下一次调度会立即补跑。
    let tasks;
    if (currentUid) {
      tasks = readCurrentAutomations();
    } else {
      const accounts = listAccounts(DATA_DIR).map((item) => ({ ...item, isPrimary: primaryAccountStore.get() === item.uid }));
      tasks = readAutomations(DATA_DIR).filter((task) => {
        const scope = automationTaskAccountUids(task);
        return !scope || !scope.length || !!selectScheduledTaskAccount(task, '', accounts).uid;
      });
    }
    noteAutomationContextSkip(automationSchedulingState());
    tickAutomationSchedules(tasks, (task, event) => {
      // 独立应用的纯 HTTP 任务使用账号备份凭据直接运行 无需临时切号或宿主页面。
      return startAutomationRun(task, event);
    },
      (id) => Array.from(automationRuns.values()).some((run) => run.taskId === id && run.status === 'running'), now);
    const due = tickAutomationSchedules.nextDueAt(tasks, Date.now());
    const delay = Number.isFinite(due)
      ? Math.max(250, Math.min(due - Date.now(), AUTOMATION_SCHEDULE_MAX_DELAY))
      : AUTOMATION_SCHEDULE_MAX_DELAY;
    automationScheduleTimer = setTimeout(runAutomationSchedules, delay);
  } catch (error) {
    // automations.json 损坏时不能退出：否则 watchdog 重启后照样读到同一个坏文件，
    // 形成启动崩溃循环。这里只记录并保留原文件，按最大间隔重试等待用户修复。
    log('[automation] 调度读取任务失败 保持运行并稍后重试: ' + (error && error.message || error));
    automationScheduleTimer = setTimeout(runAutomationSchedules, AUTOMATION_SCHEDULE_MAX_DELAY);
  }
  automationScheduleTimer.unref && automationScheduleTimer.unref();
}
// 任务增删改、账号切换后立即重新计算下一次触发时间，避免等待最长 60 秒。
function wakeAutomationScheduler() {
  if (automationScheduleTimer) clearTimeout(automationScheduleTimer);
  automationScheduleTimer = setTimeout(runAutomationSchedules, 50);
  automationScheduleTimer.unref && automationScheduleTimer.unref();
}
runAutomationSchedules();
scanAutomationAgentInbox();
// 自动更新：启动时检查一次（延迟 8s 等网络就绪），之后每 6 小时一次。
// 启动检查走缓存（checkUpdate(false)）：daemon 被 watchdog 频繁重启时不会重复打 GitHub；
// 超过 6 小时或用户手动点「检查更新」才会真正请求上游。
// 便携版同样要检查：旧逻辑用 !IS_PORTABLE_WIN 关掉了整个定时器，便携用户永远
// 看不到红点，只能靠自己想起来点「检查更新」。安装形态只影响选包（Setup/Portable/Runtime）。
try { removeStaleUpdatePartials(UPDATE_DIR); } catch (_) {}
setTimeout(() => { checkUpdate(false).catch(() => {}); }, 8000);
updateTimer = setInterval(() => { checkUpdate(false).catch(() => {}); }, UPDATE_CHECK_INTERVAL);
updateTimer.unref && updateTimer.unref();
process.on('SIGTERM', () => {
  try { daemonExitIntent.writeIntent(DATA_DIR, 'stop', { signal: 'SIGTERM' }); } catch (_) {}
  try { if (codeBuddyRateLimitWatcher) codeBuddyRateLimitWatcher.stop(); } catch (_) {}
  try { SESSION_SEARCH.close(); } catch (_) {}
  log('收到 SIGTERM 退出');
  releaseDaemonLock();
  try { stopCaffeinate(); } catch (_) {}
  try {
    for (const file of new Set([AUTH_FILE, INITIAL_AUTH_FILE])) if (file) fs.unwatchFile(file);
  } catch (_) {}
  exitAfterSessionSyncCacheFlush();
});
process.on('SIGINT', () => {
  try { daemonExitIntent.writeIntent(DATA_DIR, 'stop', { signal: 'SIGINT' }); } catch (_) {}
  try { if (codeBuddyRateLimitWatcher) codeBuddyRateLimitWatcher.stop(); } catch (_) {}
  try { SESSION_SEARCH.close(); } catch (_) {}
  releaseDaemonLock();
  try { stopCaffeinate(); } catch (_) {}
  exitAfterSessionSyncCacheFlush();
});
process.on('exit', releaseDaemonLock);
// 退出兜底：客户端升级或安装器覆盖图标后，退出时把自定义头像图标再应用一次。
// applySync 走默认预算（700ms），只做同步文件操作与一次带 700ms 超时的快捷方式刷新，
// 不碰窗口图标与 rcedit；失败静默。
process.on('exit', () => { try { AVATAR_ICON.applySync(); } catch (_) {} });
