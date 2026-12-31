// 从 dmg 中解出 WorkDaddy.app 到 UPDATE_DIR（挂载→拷贝→卸载），返回 app 目录
function extractAppFromDmg(dmgPath) {
  const mountPoint = '/Volumes/' + WORKDADDY_INSTALL_NAME.replace(/ /g, '-') + '-update';
  const appPackageName = WORKDADDY_INSTALL_NAME + '.app';
  const appDest = path.join(UPDATE_DIR, appPackageName);
  // 流式 SHA-256 是异步的：先校验再挂载，校验失败不执行任何 hdiutil 操作。
  return validateUpdateArtifact(dmgPath, expectedUpdateSha256()).then((checked) => new Promise((resolve, reject) => {
    const exec = require('child_process').execFile;
    if (!checked.ok) {
      log(`[update] DMG 预检失败 ${path.basename(dmgPath)}: ${checked.reason}`);
      reject(new Error(`DMG 预检失败: ${checked.reason}`));
      return;
    }
    // 先清理可能残留的挂载点（上次更新失败/中断会遗留，direct attach -mountpoint 会报 Resource busy），
    // 再用只读 + 免校验挂载（只取包内容，不做写操作）
    exec('hdiutil', ['detach', mountPoint, '-force'], () => {
      exec('hdiutil', ['attach', '-nobrowse', '-readonly', '-noverify', '-mountpoint', mountPoint, dmgPath], (err) => {
        if (err) {
          const detail = String(err.stderr || err.message || '未知 hdiutil 错误').replace(/\s+/g, ' ').trim().slice(0, 300);
          log(`[update] hdiutil attach 失败 ${path.basename(dmgPath)}: ${detail}`);
          return reject(new Error('挂载 dmg 失败: ' + detail));
        }
        const src = path.join(mountPoint, WORKDADDY_INSTALL_NAME + '.app');
        if (!fs.existsSync(src)) {
          exec('hdiutil', ['detach', mountPoint, '-force'], () => reject(new Error(`dmg 中未找到 ${WORKDADDY_INSTALL_NAME}.app`)));
          return;
        }
        fs.rmSync(appDest, { recursive: true, force: true });
        const cp = require('child_process').spawn('cp', ['-R', src, appDest], { stdio: 'ignore' });
        cp.on('close', (code) => {
          exec('hdiutil', ['detach', mountPoint, '-force'], () => {
            if (code !== 0 || !fs.existsSync(path.join(appDest, 'Contents', 'Info.plist'))) {
              return reject(new Error('解包应用失败'));
            }
            const artifact = inspectPackagedApp(appDest);
            updateDebug('artifact-inspect', { expectedVersion: updateState.latest, daemonVersion: artifact.daemonVersion, appVersion: artifact.appVersion, source: path.basename(dmgPath) });
            const versionError = packagedAppVersionError(artifact, updateState.latest);
            if (versionError) return reject(versionError);
            resolve(appDest);
          });
        });
        cp.on('error', (e) => { exec('hdiutil', ['detach', mountPoint, '-force'], () => reject(e)); });
      });
    });
  }));
}

// 安装：Windows 统一走 update-core.js 的 applyUpdateWindows()（apply-update.ps1）；
// macOS 使用 apply-update.sh，Linux 使用 apply-update-linux.sh。
function applyUpdate() {
  if (IS_WIN) return applyUpdateWindows();
  if (updateApplyPromise) return updateApplyPromise;
  updateApplyPromise = applyUpdateOnce().finally(() => {
    updateApplyPromise = null;
  });
  return updateApplyPromise;
}

// 安装前置校验同样走流式 SHA-256（异步），保持返回 Promise 的既有语义。
async function applyUpdateOnce() {
  if (!updateState.downloaded) {
    // daemon 重启后内存态丢失：先从磁盘恢复已校验的安装包。
    restoreDownloadedUpdateState();
  }
  if (!updateState.downloaded) {
    updateDebug('apply-error', { stage: 'preflight', error: '尚未下载完成', latest: updateState.latest });
    return Promise.reject(new Error('尚未下载完成 请先点击立即更新下载后再安装'));
  }
  updateState.status = 'installing';
  updateState.phase = UPDATE_PHASES.APPLYING;
  updateState.message = '正在安装新版本';
  updateState.error = null;
  updateState.errorCode = null;
  updateState.rollbackAttempted = false;
  updateState.rollbackSucceeded = false;
  const { spawn } = require('child_process');
  const attempt = {
    id: crypto.randomUUID(),
    status: 'starting',
    platform: process.platform,
    fromVersion: DAEMON_VERSION,
    targetVersion: updateState.latest,
    startedAt: new Date().toISOString(),
    pid: process.pid,
    dataDir: DATA_DIR,
    debugLog: UPDATE_DEBUG_LOG,
  };
  updateState.attemptId = attempt.id;
  updateState.applyStage = 'precheck';
  updateState.attempt = createUpdateAttempt({
    attemptId: attempt.id,
    pid: process.pid,
    timeoutMs: UPDATE_ATTEMPT_TIMEOUT_MS,
    now: Date.now(),
  });
  ensureUpdateJobId();
  writeUpdateAttempt(attempt);
  persistUpdateJob();
  updateDebug('apply-start', { attemptId: attempt.id, fromVersion: DAEMON_VERSION, targetVersion: updateState.latest, platform: process.platform });
  const applyLog = path.join(UPDATE_DIR, 'apply.log');
  const markAttemptFailure = (error, stage = 'update-script') => {
    attempt.status = stage;
    attempt.finishedAt = new Date().toISOString();
    attempt.error = error && error.message ? error.message : String(error);
    writeUpdateAttempt(attempt);
    updateState.status = 'error';
    updateState.phase = UPDATE_PHASES.FAILED;
    updateState.errorCode = 'preflight-error';
    updateState.error = attempt.error;
    if (updateState.attempt) {
      updateState.attempt = failUpdateAttempt(updateState.attempt, error instanceof Error ? error : new Error(attempt.error), {
        errorCode: 'unknown',
        stage: 'precheck',
      });
    }
    persistUpdateJob();
    log('[update] 更新尝试失败 stage=' + stage + ': ' + attempt.error);
    updateDebug('apply-error', { stage, attemptId: attempt.id, targetVersion: updateState.latest, error: attempt.error });
    captureException(error, { stage, extra: { platform: process.platform, attemptId: attempt.id, targetVersion: updateState.latest } }).catch(() => {});
  };
  const markSpawnFailure = (error) => markAttemptFailure(error, 'spawn-error');
  if (IS_LINUX) {
    // Linux：下载阶段只落 .deb，这里复核大小/哈希后交给独立脚本安装。
    // 安装脚本必须先复制到更新目录再执行——dpkg 会替换安装目录里的同名脚本，
    // 正在被 bash 逐行读取的文件被换掉会导致更新中途行为不可预测。
    const updatePrefix = packageNameFor(PROFILE.id) + '-';
    const debPath = path.join(UPDATE_DIR, updatePrefix + updateState.latest + '.deb');
    if (!fs.existsSync(debPath)) {
      const error = new Error('缺少已下载的新版本 .deb 安装包');
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    const checked = await validateUpdateArtifact(debPath, expectedUpdateSha256());
    if (!checked.ok) {
      const error = new Error('安装包校验失败: ' + checked.reason);
      updateState.status = 'error';
      updateState.error = error.message;
      updateState.message = '安装包校验失败 请重新下载';
      markAttemptFailure(error, 'integrity-error');
      return Promise.reject(error);
    }
    const sourceScript = path.join(__dirname, 'apply-update-linux.sh');
    if (!fs.existsSync(sourceScript)) {
      const error = new Error('缺少 apply-update-linux.sh');
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    const scriptPath = path.join(UPDATE_DIR, 'apply-update-linux.sh');
    try {
      fs.copyFileSync(sourceScript, scriptPath);
      fs.chmodSync(scriptPath, 0o755);
    } catch (error) {
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    attempt.sourcePackage = debPath;
    attempt.assetName = updateState.assetName;
    attempt.scriptsDir = __dirname;
    writeUpdateAttempt(attempt);
    updateState.message = '正在安装新版本 如需授权请在系统窗口确认';
    updateDebug('apply-linux-start', {
      attemptId: attempt.id,
      sourcePackage: debPath,
      assetName: updateState.assetName,
      scriptsDir: __dirname,
      uiPort: ACTUAL_PORT,
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      // 把已校验的摘要一起传下去：脚本在 pkexec/sudo 提权之后还要在 root 侧
      // 复制到私有目录再复核一次，堵住「校验完成后、dpkg 执行前」的替换窗口。
      const child = spawn('bash', [
        scriptPath, debPath, PROFILE.id, DATA_DIR, String(ACTUAL_PORT), applyLog, attempt.id, __dirname, checked.digest,
      ], { detached: true, stdio: 'ignore', cwd: os.tmpdir() });
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        markSpawnFailure(error);
        updateState.status = 'error';
        updateState.message = '无法启动 Linux 安装脚本';
        updateState.error = error.message;
        reject(error);
      });
      // 授权被取消/安装失败时脚本会退出而旧 daemon 仍在运行；必须把状态切回
      // error，否则前端会一直停在「安装中」直到 30 分钟兜底。
      child.once('exit', (code) => {
        if (!code) return;
        if (updateState.status !== 'installing') return;
        const message = `Linux 安装脚本退出码 ${code} 请查看安装日志`;
        updateState.status = 'error';
        updateState.phase = UPDATE_PHASES.FAILED;
        updateState.errorCode = 'script-exit';
        updateState.error = message;
        updateState.message = 'Linux 安装未完成 旧版本仍在运行 请重试或手动安装';
        if (updateState.attempt) {
          updateState.attempt = failUpdateAttempt(updateState.attempt, new Error(message), {
            errorCode: 'install-failed',
            stage: updateState.applyStage || undefined,
          });
        }
        persistUpdateJob();
        updateDebug('apply-linux-failed', { attemptId: attempt.id, code, applyLog });
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        attempt.status = 'script-started';
        attempt.scriptPid = child.pid;
        updateState.scriptSpawnPid = child.pid;
        writeUpdateAttempt(attempt);
        watchApplyOutcome(attempt.id, applyLog);
        armInstallingWatchdog(attempt.id, UPDATE_ATTEMPT_TIMEOUT_MS, applyLog);
        updateDebug('apply-linux-spawned', { attemptId: attempt.id, pid: child.pid, scriptPath, applyLog });
        resolve({ ok: true, message: '已启动更新 请在系统授权窗口确认后自动重启' });
      });
    });
  }
  const scriptPath = path.join(__dirname, 'apply-update.sh');
  const appPath = macWorkDaddyAppPath();
  const srcApp = path.join(UPDATE_DIR, WORKDADDY_INSTALL_NAME + '.app');
  if (!fs.existsSync(scriptPath)) {
    const error = new Error('缺少 apply-update.sh');
    markAttemptFailure(error, 'preflight-error');
    return Promise.reject(error);
  }
  // 解出新应用：下载阶段只落了 .dmg，这里才把 WorkDaddy.app 从 dmg 解到 UPDATE_DIR（幂等：已解出则复用）
  const updatePrefix = (packageNameFor(PROFILE.id)) + '-';
  const dmgPath = path.join(UPDATE_DIR, updatePrefix + updateState.latest + '.dmg');
  const cachedArtifact = fs.existsSync(srcApp) ? inspectPackagedApp(srcApp) : null;
  const cachedMatches = Boolean(
    cachedArtifact &&
    cachedArtifact.daemonVersion &&
    cachedArtifact.appVersion &&
    updateState.latest &&
    semverCompare(cachedArtifact.daemonVersion, updateState.latest) === 0 &&
    semverCompare(cachedArtifact.appVersion, updateState.latest) === 0
  );
  updateDebug('artifact-cache', {
    expectedVersion: updateState.latest,
    cachedDaemonVersion: cachedArtifact && cachedArtifact.daemonVersion,
    cachedAppVersion: cachedArtifact && cachedArtifact.appVersion,
    reused: cachedMatches,
  });
  const preUnpack = cachedMatches
    ? Promise.resolve(srcApp)
    : (fs.existsSync(dmgPath)
        ? (updateState.message = '正在解包新应用', extractAppFromDmg(dmgPath))
        : Promise.reject(new Error('缺少安装包 未找到已下载的 dmg')));
  return preUnpack.then((p) => {
    if (!fs.existsSync(p)) throw new Error('缺少解包后的新应用');
    const artifact = inspectPackagedApp(p);
    updateDebug('artifact-ready', { expectedVersion: updateState.latest, daemonVersion: artifact.daemonVersion, appVersion: artifact.appVersion, source: path.basename(p) });
    const versionError = packagedAppVersionError(artifact, updateState.latest);
    if (versionError) throw versionError;
    attempt.sourceApp = p;
    attempt.targetApp = appPath;
    writeUpdateAttempt(attempt);
    log('[update] 执行 apply-update.sh attempt=' + attempt.id + ' src=' + p + ' dst=' + appPath + ' log=' + applyLog);
    updateDebug('apply-script-start', { script: 'apply-update.sh', attemptId: attempt.id, sourceApp: p, targetApp: appPath, applyLog });
    const child = spawn('bash', [scriptPath, p, appPath, String(ACTUAL_PORT), applyLog, attempt.id, PROFILE.id], { detached: true, stdio: 'ignore' });
    child.once('error', (error) => {
      markSpawnFailure(error);
      updateState.message = '无法启动 macOS 安装脚本';
    });
    child.once('exit', (code) => {
      if (!code) return;
      if (updateState.status !== 'installing') return;
      const message = `macOS 安装脚本退出码 ${code} 请查看安装日志`;
      updateState.status = 'error';
      updateState.phase = UPDATE_PHASES.FAILED;
      updateState.errorCode = 'script-exit';
      updateState.error = message;
      updateState.message = 'macOS 安装未完成 旧版本仍在运行 请重试或手动安装';
      if (updateState.attempt) {
        updateState.attempt = failUpdateAttempt(updateState.attempt, new Error(message), {
          errorCode: 'install-failed',
          stage: updateState.applyStage || undefined,
        });
      }
      persistUpdateJob();
      updateDebug('apply-mac-failed', { attemptId: attempt.id, code, applyLog });
    });
    child.once('spawn', () => {
      attempt.status = 'script-started';
      attempt.scriptPid = child.pid;
      updateState.scriptSpawnPid = child.pid;
      writeUpdateAttempt(attempt);
      watchApplyOutcome(attempt.id, applyLog);
      armInstallingWatchdog(attempt.id, UPDATE_ATTEMPT_TIMEOUT_MS, applyLog);
      log('[update] apply-update.sh 已启动 pid=' + child.pid);
      updateDebug('apply-script-spawned', { script: 'apply-update.sh', attemptId: attempt.id, pid: child.pid });
    });
    child.unref();
    return { ok: true, message: '已启动更新 正在替换文件并自动重启 请稍候' };
  }).catch((error) => {
    updateState.status = 'error';
    updateState.phase = UPDATE_PHASES.FAILED;
    updateState.errorCode = 'preflight-error';
    updateState.error = error.message;
    updateState.message = '安装包版本校验失败';
    if (attempt.status === 'starting') markAttemptFailure(error, 'preflight-error');
    else persistUpdateJob();
    throw error;
  });
}


