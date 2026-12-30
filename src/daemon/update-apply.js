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

// 安装：macOS 继续使用 apply-update.sh；Windows 打开已校验的可见 Setup.exe，
// 由 Inno Setup 确认 WorkBuddy 已退出、替换文件并启动新版。
function applyUpdate() {
  if (IS_WIN) return applyUpdateWindows();
  if (updateState.status === 'installer-opened' && updateState.attemptId) {
    updateDebug('installer-already-open', { attemptId: updateState.attemptId, assetName: updateState.assetName });
    return Promise.resolve({
      ok: true,
      opened: true,
      alreadyOpen: true,
      status: 'installer-opened',
      message: '安装程序已打开 请到任务栏选择安装窗口完成安装',
    });
  }
  if (updateApplyPromise) return updateApplyPromise;
  updateApplyPromise = applyUpdateOnce().finally(() => {
    updateApplyPromise = null;
  });
  return updateApplyPromise;
}

// 安装前置校验同样走流式 SHA-256（异步），保持返回 Promise 的既有语义。
async function applyUpdateOnce() {
  if (IS_PORTABLE_WIN) return Promise.reject(new Error('便携版不能运行安装式更新 请手动下载新版 ZIP'));
  if (!updateState.downloaded) {
    // daemon 重启后内存态丢失：先从磁盘恢复已校验的安装包。
    restoreDownloadedUpdateState();
  }
  if (!updateState.downloaded) {
    updateDebug('apply-error', { stage: 'preflight', error: '尚未下载完成', latest: updateState.latest });
    return Promise.reject(new Error('尚未下载完成 请先点击立即更新下载后再安装'));
  }
  updateState.status = 'installing';
  updateState.message = '正在安装新版本';
  updateState.error = null;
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
  updateState.applyStage = null;
  writeUpdateAttempt(attempt);
  updateDebug('apply-start', { attemptId: attempt.id, fromVersion: DAEMON_VERSION, targetVersion: updateState.latest, platform: process.platform });
  const applyLog = path.join(UPDATE_DIR, 'apply.log');
  const markAttemptFailure = (error, stage = 'update-script') => {
    attempt.status = stage;
    attempt.finishedAt = new Date().toISOString();
    attempt.error = error && error.message ? error.message : String(error);
    writeUpdateAttempt(attempt);
    log('[update] 更新尝试失败 stage=' + stage + ': ' + attempt.error);
    updateDebug('apply-error', { stage, attemptId: attempt.id, targetVersion: updateState.latest, error: attempt.error });
    captureException(error, { stage, extra: { platform: process.platform, attemptId: attempt.id, targetVersion: updateState.latest } }).catch(() => {});
  };
  const markSpawnFailure = (error) => markAttemptFailure(error, 'spawn-error');
  if (IS_WIN) {
    const { launchWindowsInstaller } = require('./windows-installer-launch.js');
    // Windows 更新只负责打开已经过 SHA-256 校验的可见 Setup.exe。
    // 文件替换、WorkBuddy 退出确认和新版启动全部由 Inno Setup 接管；
    // daemon/watchdog 在安装器真正开始复制前保持运行，因此 UI 不会失联。
    const updatePrefix = (packageNameFor(PROFILE.id)) + '-';
    const packageExt = /\.exe$/i.test(updateState.assetName || '') ? '.exe' : '.zip';
    const srcPackage = path.join(UPDATE_DIR, updatePrefix + updateState.latest + packageExt);
    if (!fs.existsSync(srcPackage)) {
      const error = new Error('缺少已下载的新版本安装包');
      markAttemptFailure(error, 'preflight-error');
      return Promise.reject(error);
    }
    if (packageExt !== '.exe') {
      const error = new Error('此历史版本只提供 ZIP 无法使用新的可见安装流程 请从发布页下载 Setup.exe');
      markAttemptFailure(error, 'unsupported-artifact');
      return Promise.reject(error);
    }
    // 远端资产名是统一后缀名（WorkDaddy-AI-Setup-…）或历史旧名
    // （WorkDaddy-Setup-… / workdaddy-Setup-…），统一按本产品的前缀白名单核对产品与版本，
    // 不能写死小写 packageName，否则旧式命名会被误判成别的产品。
    const expectedSuffix = `Setup-${updateState.latest}.exe`.toLowerCase();
    const assetNameLower = String(updateState.assetName || '').toLowerCase();
    // 来自发布清单的安装包由清单按 profile 精确给出，改名后不依赖前缀白名单；
    // 历史 Release（无清单）继续按前缀白名单核对。
    const manifestMatch = updateState.assetFromManifest === true && updateState.assetProfileId === PROFILE.id;
    const matchesProfileAsset = releaseAssetPrefixesFor(PROFILE.id)
      .some((prefix) => assetNameLower === (prefix + '-' + expectedSuffix).toLowerCase()) || manifestMatch;
    if (!matchesProfileAsset) {
      const error = new Error('安装包名称与目标 profile 或版本不一致');
      markAttemptFailure(error, 'artifact-identity');
      return Promise.reject(error);
    }
    attempt.sourcePackage = srcPackage;
    attempt.assetName = updateState.assetName;
    writeUpdateAttempt(attempt);
    updateDebug('installer-open', { attemptId: attempt.id, sourcePackage: srcPackage, assetName: updateState.assetName });
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = launchWindowsInstaller(srcPackage);
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        markSpawnFailure(error);
        updateState.status = 'error';
        updateState.message = '无法打开安装程序';
        updateState.error = error.message;
        reject(error);
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        attempt.status = 'installer-opened';
        attempt.installerPid = child.pid;
        attempt.finishedAt = new Date().toISOString();
        writeUpdateAttempt(attempt);
        updateState.status = 'installer-opened';
        updateState.message = '安装程序已打开';
        updateDebug('installer-opened', { attemptId: attempt.id, pid: child.pid, assetName: updateState.assetName });
        resolve({ ok: true, opened: true, status: 'installer-opened', message: '安装程序已打开 请到任务栏选择安装窗口完成安装' });
      });
    });
  }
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
        updateState.status = 'error';
        updateState.error = `Linux 安装脚本退出码 ${code} 请查看安装日志`;
        updateState.message = 'Linux 安装未完成 旧版本仍在运行 请重试或手动安装';
        updateDebug('apply-linux-failed', { attemptId: attempt.id, code, applyLog });
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        attempt.status = 'script-started';
        attempt.scriptPid = child.pid;
        writeUpdateAttempt(attempt);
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
    child.once('error', markSpawnFailure);
    child.once('spawn', () => {
      attempt.status = 'script-started';
      attempt.scriptPid = child.pid;
      writeUpdateAttempt(attempt);
      log('[update] apply-update.sh 已启动 pid=' + child.pid);
      updateDebug('apply-script-spawned', { script: 'apply-update.sh', attemptId: attempt.id, pid: child.pid });
    });
    child.unref();
    return { ok: true, message: '已启动更新 正在替换文件并自动重启 请稍候' };
  }).catch((error) => {
    updateState.status = 'error';
    updateState.error = error.message;
    updateState.message = '安装包版本校验失败';
    if (attempt.status === 'starting') markAttemptFailure(error, 'preflight-error');
    throw error;
  });
}


