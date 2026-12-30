'use strict';

/**
 * 自定义头像 → 程序图标（ICO / ICNS / .desktop）
 *
 * 产物目录 <DATA_DIR>/avatar-icon：
 *   config.json              头像参数（expr/shell/ball）、已渲染尺寸与时间戳
 *   avatar.svg / avatar.png  原始矢量与最大尺寸位图
 *   <产品>.ico               Windows 图标（内嵌 16/32/48/64/128/256 六条 PNG 条目）
 *   AppIcon.icns             macOS 图标（ic07/ic08/ic09 三条 PNG 条目）
 *   original.ico/.icns       首次应用前的原始图标备份（reset 用）
 *   desktop-originals.json   Linux 桌面条目恢复用的原始 Icon 值
 *
 * 约束：exe / app 包内嵌图标运行时改不了，这里只写 ico/icns 文件、改 Windows
 * 快捷方式 IconLocation，以及改 Linux .desktop 的 Icon 字段。
 * ICO/ICNS 容器全部用 Buffer 手工拼，不引入任何第三方依赖。
 */

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ICO_SIZES = [16, 32, 48, 64, 128, 256];
const ICNS_ENTRIES = [[128, 'ic07'], [256, 'ic08'], [512, 'ic09']];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const AVATAR_DIR = 'avatar-icon';

function isPng(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > PNG_SIGNATURE.length &&
    buffer.slice(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

// 只保留允许尺寸、PNG 合法且不重复的条目，按尺寸升序（ICO/ICNS 目录顺序稳定）
function normalizePngEntries(entries, sizes) {
  const allowed = new Set(sizes);
  const seen = new Set();
  const out = [];
  for (const entry of entries || []) {
    const size = Number(entry && entry.size);
    if (!allowed.has(size) || seen.has(size)) continue;
    if (!isPng(entry.png)) continue;
    seen.add(size);
    out.push({ size, png: entry.png });
  }
  return out.sort((a, b) => a.size - b.size);
}

// ICO 容器允许条目直接放 PNG（Vista+ 支持），不需要 BMP/DIB 编码
function buildIco(entries) {
  const list = normalizePngEntries(entries, ICO_SIZES);
  if (!list.length) return null;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // 保留位
  header.writeUInt16LE(1, 2); // 1 = ICO
  header.writeUInt16LE(list.length, 4);
  const dir = Buffer.alloc(list.length * 16);
  let offset = 6 + list.length * 16;
  list.forEach((entry, index) => {
    const at = index * 16;
    const dim = entry.size >= 256 ? 0 : entry.size; // 256 用 0 表示
    dir[at] = dim;
    dir[at + 1] = dim;
    dir[at + 2] = 0; // 调色板数量（真彩为 0）
    dir[at + 3] = 0; // 保留
    dir.writeUInt16LE(1, at + 4);
    dir.writeUInt16LE(32, at + 6);
    dir.writeUInt32LE(entry.png.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += entry.png.length;
  });
  return Buffer.concat([header, dir, ...list.map((entry) => entry.png)]);
}

// ICNS：ic07=128 / ic08=256 / ic09=512，均内嵌 PNG
function buildIcns(entries) {
  const list = normalizePngEntries(entries, [128, 256, 512]);
  const chunks = [];
  for (const [size, type] of ICNS_ENTRIES) {
    const hit = list.find((entry) => entry.size === size);
    if (!hit) continue;
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(hit.png.length + 8, 4);
    chunks.push(head, hit.png);
  }
  if (!chunks.length) return null;
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 4, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

function createAvatarIcon(options = {}) {
  const dataDir = String(options.dataDir || '');
  const profile = options.profile || {};
  const platform = options.platform || process.platform;
  const scriptsDir = String(options.scriptsDir || __dirname);
  const log = typeof options.log === 'function' ? options.log : () => {};

  const root = path.join(dataDir, AVATAR_DIR);
  const stateFile = path.join(root, 'config.json');
  const desktopOriginalsFile = path.join(root, 'desktop-originals.json');
  const shortcutScriptFile = path.join(root, 'apply-shortcuts.ps1');
  const fileBase = String(profile.fileBase || 'WorkDaddy');
  const icoName = fileBase + '.ico';
  const slug = String(profile.packageName || 'workdaddy');

  function safeExists(target) {
    try { return fs.existsSync(target); } catch (_) { return false; }
  }
  function safeRead(target) {
    try { return fs.readFileSync(target); } catch (_) { return null; }
  }
  function safeWrite(target, data) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      return true;
    } catch (error) {
      log('[avatar] 写入失败 ' + target + ': ' + error.message);
      return false;
    }
  }
  function safeUnlink(target) {
    try { fs.unlinkSync(target); } catch (_) {}
  }
  function canWrite(target) {
    try { fs.accessSync(target, fs.constants.W_OK); return true; } catch (_) { return false; }
  }
  function readJson(file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) { return null; }
  }

  // 外部命令一律带超时并吞异常：图标应用失败不能让 daemon 崩或卡住
  function runCommand(file, args, timeoutMs) {
    return new Promise((resolve) => {
      let child = null;
      try {
        child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
      } catch (_) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        resolve(false);
      }, timeoutMs);
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
    });
  }
  // 需要读取脚本输出时用它（判断任务栏图标到底设置了几扇窗口）
  function runCommandOutput(file, args, timeoutMs) {
    return new Promise((resolve) => {
      let child = null;
      try {
        child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch (_) {
        resolve({ ok: false, output: '' });
        return;
      }
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk.toString(); });
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        resolve({ ok: false, output });
      }, timeoutMs);
      child.on('error', () => { clearTimeout(timer); resolve({ ok: false, output }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, output }); });
    });
  }
  function runCommandSync(file, args, timeoutMs) {
    try {
      spawnSync(file, args, { windowsHide: true, stdio: 'ignore', timeout: timeoutMs });
      return true;
    } catch (_) { return false; }
  }

  /* ============ 状态读写 ============ */

  function readConfig() { return readJson(stateFile); }

  function readState() {
    const config = readConfig();
    if (!config) return { config: null, png: null };
    const png = safeRead(path.join(root, 'avatar.png'));
    return {
      config: {
        expr: String(config.expr || ''),
        shell: String(config.shell || ''),
        ball: String(config.ball || ''),
        avatarId: String(config.avatarId || ''),
      },
      png: png && png.length ? 'data:image/png;base64,' + png.toString('base64') : null,
    };
  }

  // 落盘：SVG 永远写；PNG 拿到才写位图与 ico/icns（拿不到就只保留矢量，不伪造）
  function save(input = {}) {
    try { fs.mkdirSync(root, { recursive: true }); } catch (_) {}
    const svg = typeof input.svg === 'string' ? input.svg : '';
    if (svg.trim()) safeWrite(path.join(root, 'avatar.svg'), svg);
    const pngs = normalizePngEntries(input.pngs, [16, 32, 48, 64, 128, 256, 512]);
    let ico = false;
    let icns = false;
    if (pngs.length) {
      const largest = pngs[pngs.length - 1];
      safeWrite(path.join(root, 'avatar.png'), largest.png);
      for (const entry of pngs) safeWrite(path.join(root, 'avatar-' + entry.size + '.png'), entry.png);
      const icoBuffer = buildIco(pngs);
      if (icoBuffer) ico = safeWrite(path.join(root, icoName), icoBuffer);
      const icnsBuffer = buildIcns(pngs);
      if (icnsBuffer) icns = safeWrite(path.join(root, 'AppIcon.icns'), icnsBuffer);
    }
    const source = input.config || {};
    safeWrite(stateFile, JSON.stringify({
      expr: String(source.expr || ''),
      shell: String(source.shell || ''),
      ball: String(source.ball || ''),
      sizes: pngs.map((entry) => entry.size),
      png: pngs.length > 0,
      updatedAt: new Date().toISOString(),
    }, null, 2));
    return { png: pngs.length > 0, ico, icns };
  }

  /* ============ Windows ============ */

  // daemon 恒位于 <安装目录>/[versions/<版本>/]scripts，上一级即安装目录根，
  // 层级不写死：versions 布局下上一级是版本目录，同样含 runtime 与启动器
  function winInstallDir() { return path.resolve(scriptsDir, '..'); }

  // 源码树里跑 daemon 时上一级是仓库根，不能把 ico 复制进去当「安装目录」。
  // 判据：安装根带 .git 一律是开发树；scripts/runtime/node/node.exe 是安装包必备
  // （validateStagedBuild 强制），源码树不会有；其余仍认 Launcher 与 profile-id.txt。
  // scripts 目录一律随入参 base 推导：传外部目录时不能借用本进程的 scriptsDir，
  // 否则任意盘根都会因为本进程那边文件齐全而被判成安装目录。
  function isWindowsInstall(installDir) {
    const base = installDir || winInstallDir();
    if (!base) return false;
    const scripts = path.join(base, 'scripts');
    if (safeExists(path.join(base, '.git'))) return false;
    if (!safeExists(path.join(scripts, 'runtime', 'node', 'node.exe'))) return false;
    return safeExists(path.join(scripts, 'profile-id.txt'))
      || safeExists(path.join(base, fileBase + 'Launcher.exe'));
  }

  // 原始 ico 备份：安装目录根 → scripts 内出厂副本（升级覆盖后仍可恢复）
  function backupOriginalIco(installDir) {
    const backup = path.join(root, 'original.ico');
    if (safeExists(backup)) return backup;
    // scripts/ 下才是出厂 ico；安装根目录那份可能是上一轮写出来的自定义文件，不能当原件备份
    const candidates = [path.join(scriptsDir, icoName), path.join(installDir || '', icoName)];
    for (const candidate of candidates) {
      if (!candidate || !safeExists(candidate)) continue;
      try {
        fs.mkdirSync(root, { recursive: true });
        fs.copyFileSync(candidate, backup);
        return backup;
      } catch (_) { /* 换下一个候选 */ }
    }
    return '';
  }

  // 一次性枚举桌面与开始菜单里属于本产品的 .lnk，改写 IconLocation
  function writeShortcutScript() {
    const script = [
      'param([string]$Icon, [string]$Product, [string]$Launcher)',
      '$ErrorActionPreference = "SilentlyContinue"',
      '$dirs = New-Object System.Collections.ArrayList',
      'try { [void]$dirs.Add([Environment]::GetFolderPath("Desktop")) } catch {}',
      '[void]$dirs.Add((Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"))',
      '[void]$dirs.Add((Join-Path $env:ProgramData "Microsoft\\Windows\\Start Menu\\Programs"))',
      // 固定到任务栏的快捷方式单独放在这里，任务栏按钮优先读它的图标
      '[void]$dirs.Add((Join-Path $env:APPDATA "Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar"))',
      '$shell = New-Object -ComObject WScript.Shell',
      '$changed = 0',
      '$fixed = 0',
      'foreach ($dir in $dirs) {',
      '  if ([string]::IsNullOrWhiteSpace($dir) -or -not (Test-Path -LiteralPath $dir)) { continue }',
      '  $files = @(Get-ChildItem -LiteralPath $dir -Filter "*.lnk" -File -Recurse -ErrorAction SilentlyContinue)',
      '  foreach ($file in $files) {',
      '    try {',
      '      $sc = $shell.CreateShortcut($file.FullName)',
      '      $targetPath = [string]$sc.TargetPath',
      '      $targetName = ""',
      '      if ($targetPath) { $targetName = [IO.Path]::GetFileName($targetPath) }',
      // 只认本产品：快捷方式名 = 产品名，或目标exe就是本产品的启动器。
      // 不能按安装目录做子串/前缀匹配：四个产品的启动器可能同在一个父目录下，
      // 那样会把兄弟产品的快捷方式一起改成自己的图标。
      '      $isOurs = ($file.BaseName -eq $Product) -or ($Launcher -and ($targetName -ieq $Launcher))',
      '      if ($isOurs) {',
      '        if ($sc.IconLocation -ne ($Icon + ",0")) { $sc.IconLocation = $Icon + ",0"; $sc.Save(); $changed++ }',
      '        continue',
      '      }',
      // 修复历史污染：兄弟产品的启动器快捷方式若被写成了本产品的自定义图标，改回目标 exe 自带图标
      '      if ($Launcher -and ($targetName -match "Launcher\\.exe$") -and $sc.IconLocation -and ($sc.IconLocation.IndexOf($Icon, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {',
      '        $sc.IconLocation = $targetPath + ",0"',
      '        $sc.Save()',
      '        $fixed++',
      '      }',
      '    } catch {}',
      '  }',
      '}',
      'if ($changed -gt 0) { Write-Output ("updated " + $changed) }',
      'if ($fixed -gt 0) { Write-Output ("restored " + $fixed) }',
    ].join('\r\n');
    return safeWrite(shortcutScriptFile, script) ? shortcutScriptFile : '';
  }

  function shortcutArgs(icoPath) {
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', shortcutScriptFile,
      '-Icon', icoPath, '-Product', String(profile.appName || profile.name || 'WorkDaddy'),
      '-Launcher', fileBase + 'Launcher.exe'];
  }

  // 任务栏图标来自窗口自己的 HICON，光换 ico 文件不会变。
  // 这里把新图标直接 SendMessage(WM_SETICON) 给目标进程的顶层窗口，运行中即可刷新。
  function writeWindowIconScript() {
    const file = path.join(root, 'apply-window-icon.ps1');
    const script = [
      'param([string]$Icon, [string]$Names, [string]$AppDir, [int]$Port)',
      '$ErrorActionPreference = "SilentlyContinue"',
      'Add-Type -Language CSharp -TypeDefinition @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'namespace WbsIcon {',
      '  public static class Native {',
      '    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr LoadImage(IntPtr hinst, string lpszName, uint uType, int cx, int cy, uint fuLoad);',
      '    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
      '    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);',
      '    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
      '    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
      '    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
      '    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
      '    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);',
      '  }',
      // 任务栏按钮由 Explorer 缓存，光改窗口 HICON 不重建按钮不会重绘；
      // ITaskbarList 的 DeleteTab/AddTab 会把按钮摘掉再加回，强制重新读图标。
      '  [ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
      '  public interface ITaskbarList {',
      '    void HrInit();',
      '    void AddTab(IntPtr hwnd);',
      '    void DeleteTab(IntPtr hwnd);',
      '    void ActivateTab(IntPtr hwnd);',
      '    void SetActiveAlt(IntPtr hwnd);',
      '  }',
      '  [ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090"), ClassInterface(ClassInterfaceType.None)]',
      '  public class CTaskbarList { }',
      // PowerShell 无法把 RCW 转成接口类型，所以 COM 调用封装在 C# 里，
      // PowerShell 只调静态方法，不碰 COM 对象。
      '  public static class Taskbar {',
      '    public static void Rebuild(IntPtr hwnd) {',
      '      try {',
      '        var tb = (ITaskbarList)new CTaskbarList();',
      '        tb.HrInit();',
      '        tb.DeleteTab(hwnd);',
      '        System.Threading.Thread.Sleep(40);',
      '        tb.AddTab(hwnd);',
      '        Marshal.ReleaseComObject(tb);',
      '      } catch { }',
      '    }',
      '  }',
      '}',
      '"@',
      '$IMAGE_ICON = 1',
      '$LR_LOADFROMFILE = 0x0010',
      '$LR_DEFAULTSIZE = 0x0040',
      '$WM_SETICON = 0x0080',
      '$big = [WbsIcon.Native]::LoadImage([IntPtr]::Zero, $Icon, $IMAGE_ICON, 0, 0, ($LR_LOADFROMFILE -bor $LR_DEFAULTSIZE))',
      '$small = [WbsIcon.Native]::LoadImage([IntPtr]::Zero, $Icon, $IMAGE_ICON, 16, 16, $LR_LOADFROMFILE)',
      'if ($big -eq [IntPtr]::Zero) { Write-Output "no-icon"; exit 0 }',
      '$targets = @{}',
      '$prefix = ""',
      'if ($AppDir) { $prefix = $AppDir.TrimEnd("\\").ToLower() + "\\" }',
      '$wanted = @{}',
      'foreach ($name in ($Names -split ",")) {',
      '  $trim = $name.Trim()',
      '  if ($trim) { $wanted[$trim.ToLower()] = $true }',
      '}',
      // 本产品调试端口的监听进程就是持有窗口的浏览器主进程；四个产品端口不同，
      // 因此按 PID 认领最准确。再加一道身份校验：进程名/安装路径必须属于本产品，
      // 防止端口被别的程序抢占后误改无关窗口（或兄弟产品的窗口）。
      'if ($Port -gt 0) {',
      '  $owner = 0',
      '  try { $owner = [int](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess) } catch {}',
      '  if ($owner -gt 0) {',
      '    $ownerProc = Get-Process -Id $owner -ErrorAction SilentlyContinue',
      '    $ownerPath = ""',
      '    try { $ownerPath = [string]$ownerProc.Path } catch {}',
      '    $ownerByName = $ownerProc -and $wanted.ContainsKey(($ownerProc.ProcessName + ".exe").ToLower())',
      '    $ownerByPath = ($ownerPath -and $prefix -and $ownerPath.ToLower().StartsWith($prefix))',
      '    if ($ownerByName -or $ownerByPath) {',
      '      $targets[[uint32]$owner] = $true',
      '      Write-Output ("owner " + $owner)',
      '    } else {',
      '      Write-Output ("owner-rejected " + $owner)',
      '    }',
      '  }',
      '}',
      // 端口没给出时才退回到路径匹配
      'if ($targets.Count -eq 0) {',
      'foreach ($proc in Get-Process) {',
      '  $path = ""',
      '  try { $path = [string]$proc.Path } catch {}',
      // 只认「可执行文件在本产品安装目录下」：四个启动器共用同名宿主进程，
      // 按进程名匹配会把另一个产品的图标一起改掉，必须按路径独立
      '  if ($path -and $prefix) {',
      '    if ($path.ToLower().StartsWith($prefix)) { $targets[[uint32]$proc.Id] = $true }',
      '    continue',
      '  }',
      '  if (-not $prefix -and $wanted.ContainsKey(($proc.ProcessName + ".exe").ToLower())) { $targets[[uint32]$proc.Id] = $true }',
      '}',
      '}',
      'if ($targets.Count -eq 0) { Write-Output "no-process"; exit 0 }',
      '$hits = New-Object System.Collections.ArrayList',
      '$callback = {',
      '  param($hwnd, $lparam)',
      '  if (-not [WbsIcon.Native]::IsWindowVisible($hwnd)) { return $true }',
      '  if ([WbsIcon.Native]::GetWindow($hwnd, 4) -ne [IntPtr]::Zero) { return $true }',
      '  $procId = [uint32]0',
      '  [void][WbsIcon.Native]::GetWindowThreadProcessId($hwnd, [ref]$procId)',
      '  if ($targets.ContainsKey($procId)) {',
      '    [void][WbsIcon.Native]::SendMessage($hwnd, $WM_SETICON, [IntPtr]1, $big)',
      '    if ($small -ne [IntPtr]::Zero) { [void][WbsIcon.Native]::SendMessage($hwnd, $WM_SETICON, [IntPtr]0, $small) }',
      // 让窗口重新走一次框架重算，逼资源管理器丢弃旧的图标缓存
      '    [void][WbsIcon.Native]::SetWindowPos($hwnd, [IntPtr]::Zero, 0, 0, 0, 0, 0x0237)',
      '    [void]$hits.Add($hwnd)',
      '  }',
      '  return $true',
      '}',
      '[void][WbsIcon.Native]::EnumWindows($callback, [IntPtr]::Zero)',
      // 重建任务栏按钮，让 Explorer 重新向窗口取图标
      '$rebuilt = 0',
      'foreach ($h in $hits) {',
      '  try { [WbsIcon.Taskbar]::Rebuild($h); $rebuilt++ } catch {}',
      '}',
      'Write-Output ("set " + $hits.Count + " taskbar " + $rebuilt)',
    ].join('\r\n');
    return safeWrite(file, script) ? file : '';
  }

  function windowIconArgs(icoPath, appDir, cdpPort) {
    const names = (Array.isArray(profile.binaryNames) ? profile.binaryNames : []).filter(Boolean);
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(root, 'apply-window-icon.ps1'), '-Icon', icoPath,
      '-Names', names.join(','), '-AppDir', String(appDir || ''), '-Port', String(cdpPort || 0)];
  }

  async function applyWindowIcon(icoPath, notes, appDir, cdpPort) {
    if (process.platform !== 'win32') return false;
    const script = writeWindowIconScript();
    if (!script) return false;
    const result = await runCommandOutput('powershell.exe', windowIconArgs(icoPath, appDir, cdpPort), 8000);
    const text = String(result.output || '').trim().replace(/\s+/g, ' ');
    // 把脚本实际结果写进日志与提示，出问题时能直接看出是没匹配到窗口还是没读到图标
    log('[avatar] window icon -> ' + (text || 'no-output') + ' (appDir=' + appDir + ' port=' + (cdpPort || 0) + ')');
    if (!result.ok || !/set [1-9]/.test(text)) {
      notes.push('任务栏图标暂时没有更新，重启应用后会自动再试一次');
      return false;
    }
    return true;
  }

  // 启动器 exe 的图标是编译进 PE 资源段的，改文件位置的 ico 不影响它。
  // rcedit 直接重写 .rsrc，用户不需要任何编译环境。
  function rceditPath() {
    const candidates = [path.join(scriptsDir, 'rcedit-x64.exe'), path.join(scriptsDir, 'rcedit.exe')];
    for (const candidate of candidates) {
      if (safeExists(candidate)) return candidate;
    }
    return '';
  }

  function launcherExePath() {
    const exe = path.join(winInstallDir(), fileBase + 'Launcher.exe');
    return safeExists(exe) ? exe : '';
  }

  // 改好图标的副本，等启动器退出后换上去
  function stagedLauncherPath() {
    return path.join(winInstallDir(), fileBase + 'Launcher.next.exe');
  }

  // 启动器原件备份必须按安装目录区分：同一个数据目录会被源码树、便携包、
  // 各产品安装版共用，用固定文件名会让 A 目录的原件被当成 B 目录的原件，
  // 还原时把别的目录的 exe 写回来。
  function launcherBackupPath(installDir) {
    const dir = String(installDir || winInstallDir()).toLowerCase();
    const key = crypto.createHash('sha1').update(dir).digest('hex').slice(0, 8);
    return path.join(root, 'launcher-original-' + key + '.exe');
  }

  async function patchLauncherIcon(icoPath, notes) {
    if (process.platform !== 'win32') return false;
    const exe = launcherExePath();
    if (!exe) return false;
    const rcedit = rceditPath();
    if (!rcedit) {
      notes.push('启动器图标保持原样，快捷方式与任务栏不受影响');
      log('[avatar] launcher icon: rcedit missing in ' + scriptsDir);
      return false;
    }
    // 首次改动前留一份原 exe，重置时还原，不用重装
    const backup = launcherBackupPath();
    if (!safeExists(backup)) {
      try {
        // 旧版固定名备份：只有与当前 exe 大小一致才认定是同一份原件，否则另存
        const legacy = path.join(root, 'launcher-original.exe');
        const sameExe = safeExists(legacy) && fs.statSync(legacy).size === fs.statSync(exe).size;
        fs.copyFileSync(sameExe ? legacy : exe, backup);
      } catch (_) { /* 备份失败不影响本次替换 */ }
    }
    // 始终从原件出发改副本：既避免图标反复叠加，也不会因 exe 被占用而写不进去
    const base = safeExists(backup) ? backup : exe;
    const staged = stagedLauncherPath();
    try {
      fs.copyFileSync(base, staged);
    } catch (error) {
      notes.push('启动器图标没有换成新图，重新打开应用后再试一次');
      log('[avatar] stage launcher failed: ' + error.message);
      return false;
    }
    if (!await runCommand(rcedit, [staged, '--set-icon', icoPath], 20000)) {
      notes.push('启动器图标没有换成新图，重新打开应用后再试一次');
      log('[avatar] launcher icon: rcedit failed');
      return false;
    }
    try {
      fs.copyFileSync(staged, exe);
      safeUnlink(staged);
      log('[avatar] launcher icon: replaced');
      return true;
    } catch (error) {
      // 启动器正在运行，exe 被占用；副本留着，下次启动补换
      log('[avatar] launcher icon: deferred (' + error.message + ')');
      notes.push('启动器正在运行，图标会在下次启动时自动替换');
      return false;
    }
  }

  // 启动/退出时把上次留下的副本换上去（此时启动器已退出，exe 可写）
  function swapStagedLauncher() {
    if (platform !== 'win32') return false;
    const staged = stagedLauncherPath();
    const exe = launcherExePath();
    if (!exe || !safeExists(staged)) return false;
    try {
      fs.copyFileSync(staged, exe);
      safeUnlink(staged);
      log('[avatar] launcher icon: staged swap');
      return true;
    } catch (_) {
      return false;
    }
  }

  // 广播 SHCNE_ASSOCCHANGED：让资源管理器重载图标，不必重启 explorer
  function notifyShellIcons() {
    if (platform !== 'win32') return;
    const file = path.join(root, 'notify-shell.ps1');
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      'Add-Type -Namespace Wbs -Name Shell32 -MemberDefinition \'[DllImport("shell32.dll")] public static extern void SHChangeNotify(int eventId, uint flags, System.IntPtr item1, System.IntPtr item2);\'',
      '[Wbs.Shell32]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)',
    ].join('\r\n');
    if (!safeWrite(file, script)) return;
    runCommandSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], 8000);
  }

  function copyIcoToInstall(notes) {
    const source = path.join(root, icoName);
    if (!safeExists(source)) {
      notes.push('还没有生成图标文件，图标只保存在数据目录');
      return { ok: false, icoPath: '' };
    }
    const installDir = winInstallDir();
    if (!safeExists(installDir)) {
      notes.push('还没有安装目录，图标只保存在数据目录');
      log('[avatar] skip install copy: install dir missing (' + installDir + ')');
      return { ok: false, icoPath: '' };
    }
    if (!isWindowsInstall(installDir)) {
      // notes 进面板 toast：只说现状与下一步。源码树/便携包的区别、判据细节留在日志里，
      // 用户不需要知道 daemon 是从哪个布局启动的，只需要知道去哪才会替换程序图标。
      notes.push('当前目录不替换程序图标，便携包里点生成才会生效');
      log('[avatar] skip install copy: not an install dir (' + installDir + ')'
        + (safeExists(path.join(installDir, '.git')) ? ' [dev tree]' : ''));
      return { ok: false, icoPath: '' };
    }
    backupOriginalIco(installDir);
    // 出厂 ico 就在包内 scripts/ 下（profiles.js 的包文件清单里是 scripts/<fileBase>.ico），
    // 覆盖同一位置，不在安装根目录另生一个文件
    const target = path.join(scriptsDir, icoName);
    try {
      fs.copyFileSync(source, target);
    } catch (error) {
      notes.push('图标文件没有写进安装目录，重新打开应用后再试一次');
      log('[avatar] copy ico failed: ' + error.message);
      return { ok: false, icoPath: '' };
    }
    return { ok: true, icoPath: target, installDir };
  }

  async function applyWindows(notes, cdpPort) {
    const copied = copyIcoToInstall(notes);
    if (!copied.ok) return { ok: false };
    if (writeShortcutScript()) {
      const ok = await runCommand('powershell.exe', shortcutArgs(copied.icoPath), 8000);
      if (!ok) notes.push('桌面快捷方式图标没有更新，下次启动应用时会再写一次');
    }
    await applyWindowIcon(copied.icoPath, notes, copied.installDir, cdpPort); // 运行中的任务栏图标
    await patchLauncherIcon(copied.icoPath, notes); // 启动器 exe 内嵌图标
    // 只刷新不清缓存的话，资源管理器常常继续显示旧图
    runCommandSync('ie4uinit.exe', ['-ClearIconCache'], 4000); // Win10 1809+，失败可忽略
    runCommandSync('ie4uinit.exe', ['-show'], 3000); // 刷新资源管理器图标缓存，失败可忽略
    notifyShellIcons(); // 兜底：shell 级广播，覆盖 ie4uinit 清不动的情况
    return { ok: true };
  }

  /* ============ macOS ============ */

  function macBundleDir() {
    const appPath = String(profile.appPath || '');
    if (/\.app$/i.test(appPath)) return appPath;
    const guess = path.resolve(scriptsDir, '..', '..', '..');
    return /\.app$/i.test(guess) ? guess : '';
  }

  function backupOriginalIcns(target) {
    const backup = path.join(root, 'original.icns');
    if (safeExists(backup)) return backup;
    const candidates = [target, path.join(scriptsDir, 'assets', 'WorkDaddy.icns')];
    for (const candidate of candidates) {
      if (!candidate || !safeExists(candidate)) continue;
      try {
        fs.mkdirSync(root, { recursive: true });
        fs.copyFileSync(candidate, backup);
        return backup;
      } catch (_) { /* 换下一个候选 */ }
    }
    return '';
  }

  async function applyMacos(notes) {
    const source = path.join(root, 'AppIcon.icns');
    if (!safeExists(source)) {
      notes.push('未生成 ICNS 文件，跳过 macOS 图标应用');
      return { ok: false };
    }
    const bundle = macBundleDir();
    if (!bundle || !safeExists(bundle)) {
      notes.push('未找到应用包，图标仅保存在数据目录');
      return { ok: false };
    }
    const target = path.join(bundle, 'Contents', 'Resources', 'AppIcon.icns');
    backupOriginalIcns(target);
    if (!canWrite(target)) {
      notes.push('应用包不可写，需要管理员权限后重试');
      return { ok: false, needsAdmin: true };
    }
    try {
      fs.copyFileSync(source, target);
    } catch (error) {
      notes.push('应用图标没有写入，需要管理员权限后重试');
      log('[avatar] icns write failed: ' + error.message);
      return { ok: false, needsAdmin: true };
    }
    await runCommand('touch', [bundle], 2000); // 让 Finder / LaunchServices 重新读取图标
    await runCommand('touch', [path.join(bundle, 'Contents', 'Info.plist')], 2000);
    // 强制刷新：Dock 会自己重启，之后缓存里的旧图标被丢掉（失败忽略）
    await runCommand('killall', ['Dock'], 4000);
    notes.push('Dock 已刷新；正在运行的应用需要重启后才会换成新图标');
    return { ok: true };
  }

  /* ============ Linux ============ */

  function linuxDesktopDirs() {
    return [path.join(os.homedir(), '.local', 'share', 'applications'), '/usr/share/applications'];
  }

  function linuxIconPath(size) {
    return path.join(os.homedir(), '.local', 'share', 'icons', 'hicolor', size + 'x' + size, 'apps', slug + '.png');
  }

  function pickLinuxSize(sizes) {
    const available = (Array.isArray(sizes) ? sizes : []).map(Number).filter((n) => n > 0);
    for (const want of [256, 128, 512, 64, 48, 32, 16]) {
      if (available.includes(want)) return want;
    }
    return 0;
  }

  function isOurDesktopEntry(file, text) {
    const base = path.basename(file).toLowerCase();
    const lowerSlug = slug.toLowerCase();
    if (lowerSlug && (base === lowerSlug + '.desktop' || base.startsWith(lowerSlug + '-'))) return true;
    return text.includes(path.resolve(scriptsDir)) || text.includes('launch-gui-linux.sh');
  }

  function readDesktopOriginals() { return readJson(desktopOriginalsFile) || {}; }

  function copyPngToHicolor(notes) {
    const state = readConfig() || {};
    const size = pickLinuxSize(state.sizes) || 256;
    const source = safeExists(path.join(root, 'avatar-' + size + '.png'))
      ? path.join(root, 'avatar-' + size + '.png')
      : path.join(root, 'avatar.png');
    if (!safeExists(source)) {
      notes.push('未生成 PNG 文件，跳过 Linux 图标应用');
      return '';
    }
    const target = linuxIconPath(size);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    } catch (error) {
      notes.push('桌面图标没有写入，检查主目录权限后重试');
      log('[avatar] hicolor write failed: ' + error.message);
      return '';
    }
    return target;
  }

  // 重写属于本产品的 .desktop 的 Icon 字段，原值记进 desktop-originals.json 供 reset 恢复
  function rewriteDesktopEntries(iconPath, notes) {
    if (!iconPath) return;
    const originals = readDesktopOriginals();
    let changed = 0;
    for (const dir of linuxDesktopDirs()) {
      let names = [];
      try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.desktop')); } catch (_) { continue; }
      for (const name of names) {
        const file = path.join(dir, name);
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
        if (!/^Icon=/m.test(text) || !isOurDesktopEntry(file, text)) continue;
        const current = (text.match(/^Icon=(.*)$/m) || [])[1];
        if (current === iconPath) continue;
        if (!Object.prototype.hasOwnProperty.call(originals, file)) originals[file] = String(current || '').trim();
        try {
          fs.writeFileSync(file, text.replace(/^Icon=.*$/m, 'Icon=' + iconPath));
          changed += 1;
        } catch (error) {
          notes.push('桌面条目没有改写，重新打开应用后再试一次');
          log('[avatar] desktop entry failed ' + name + ': ' + error.message);
        }
      }
    }
    if (changed > 0) safeWrite(desktopOriginalsFile, JSON.stringify(originals, null, 2));
  }

  function restoreDesktopEntries() {
    const originals = readDesktopOriginals();
    for (const [file, icon] of Object.entries(originals)) {
      if (!icon || !safeExists(file)) continue;
      try {
        const text = fs.readFileSync(file, 'utf8');
        if (!/^Icon=/m.test(text)) continue;
        fs.writeFileSync(file, text.replace(/^Icon=.*$/m, 'Icon=' + icon));
      } catch (_) { /* 单个条目失败不影响其余 */ }
    }
    safeUnlink(desktopOriginalsFile);
  }

  async function applyLinux(notes) {
    const iconPath = copyPngToHicolor(notes);
    if (!iconPath) return { ok: false };
    rewriteDesktopEntries(iconPath, notes);
    const hicolor = path.join(os.homedir(), '.local', 'share', 'icons', 'hicolor');
    await runCommand('gtk-update-icon-cache', ['-f', '-t', hicolor], 4000); // 刷新图标缓存，失败忽略
    for (const dir of linuxDesktopDirs()) {
      if (!safeExists(dir)) continue;
      await runCommand('update-desktop-database', [dir], 3000); // 失败忽略
    }
    await runCommand('xdg-desktop-menu', ['forceupdate'], 4000); // 让菜单重新读取 .desktop
    notes.push('桌面条目与图标缓存已刷新；正在运行的窗口需要重启后才会换成新图标');
    return { ok: true };
  }

  /* ============ 应用 / 重置 ============ */

  async function apply(options) {
    const cdpPort = Number(options && options.cdpPort) || 0;
    const notes = [];
    let needsAdmin = false;
    let ok = false;
    try {
      if (platform === 'win32') {
        const result = await applyWindows(notes, cdpPort);
        ok = result.ok;
      } else if (platform === 'darwin') {
        const result = await applyMacos(notes);
        ok = result.ok;
        needsAdmin = !!result.needsAdmin;
      } else {
        const result = await applyLinux(notes);
        ok = result.ok;
      }
    } catch (error) {
      notes.push('图标没有应用成功，重新打开应用后再试一次');
      log('[avatar] apply failed: ' + error.message);
      ok = false;
    }
    const key = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
    return { platforms: { [key]: !!ok }, needsAdmin, notes };
  }

  // 退出兜底：只跑同步文件操作 + 带超时的 spawnSync，总耗时压到 1 秒内
  function applySync(budget = 700, cdpPort = 0) {
    try {
      if (!readConfig()) return;
      if (platform === 'win32') {
        const notes = [];
        const copied = copyIcoToInstall(notes);
        if (!copied.ok) return;
        if (writeShortcutScript()) runCommandSync('powershell.exe', shortcutArgs(copied.icoPath), budget);
        // 退出时窗口正在关闭，贴窗口图标没意义；只有启动自愈（预算给足）才做
        if (budget >= 2000 && writeWindowIconScript()) {
          runCommandSync('powershell.exe', windowIconArgs(copied.icoPath, copied.installDir, cdpPort), 8000);
          // 上次生成的启动器副本：此刻启动器已退出，可以换上去
          swapStagedLauncher();
          // 没有副本（或换失败）时再尝试直接写一次
          if (!safeExists(stagedLauncherPath())) {
            const rcedit = rceditPath();
            const launcher = launcherExePath();
            if (rcedit && launcher) runCommandSync(rcedit, [launcher, '--set-icon', copied.icoPath], 20000);
          }
        }
      } else if (platform === 'darwin') {
        const source = path.join(root, 'AppIcon.icns');
        const bundle = macBundleDir();
        if (!safeExists(source) || !bundle || !safeExists(bundle)) return;
        const target = path.join(bundle, 'Contents', 'Resources', 'AppIcon.icns');
        if (!canWrite(target)) return;
        try { fs.copyFileSync(source, target); } catch (_) {}
      } else {
        const notes = [];
        const iconPath = copyPngToHicolor(notes);
        rewriteDesktopEntries(iconPath, notes);
        runCommandSync('update-desktop-database', [path.join(os.homedir(), '.local', 'share', 'applications')], 200);
      }
    } catch (error) {
      log('[avatar] 退出兜底应用失败: ' + error.message);
    }
  }

  async function reset(options) {
    const cdpPort = Number(options && options.cdpPort) || 0;
    const notes = [];
    try {
      if (platform === 'win32') {
        const backup = path.join(root, 'original.ico');
        const installDir = winInstallDir();
        const target = path.join(scriptsDir, icoName);
        if (safeExists(backup) && safeExists(scriptsDir)) {
          try { fs.copyFileSync(backup, target); } catch (error) {
            notes.push('原始图标没有恢复，重新打开应用后再试一次');
            log('[avatar] restore ico failed: ' + error.message);
          }
          await applyWindowIcon(target, notes, installDir, cdpPort); // 运行中的任务栏图标也一起还原
        }
        // 启动器 exe 还原成出厂那份（启动器在运行时会占用文件，失败就留到下次）
        const launcherBackup = launcherBackupPath();
        const launcherExe = launcherExePath();
        if (safeExists(launcherBackup) && launcherExe) {
          try { fs.copyFileSync(launcherBackup, launcherExe); } catch (error) {
            notes.push('启动器还没有恢复，关闭应用后再重置一次');
            log('[avatar] restore launcher failed: ' + error.message);
          }
        }
        safeUnlink(stagedLauncherPath()); // 丢弃未换上的自定义副本
        notifyShellIcons(); // 让资源管理器重载图标
        runCommandSync('ie4uinit.exe', ['-show'], 3000);
      } else if (platform === 'darwin') {
        const backup = path.join(root, 'original.icns');
        const bundle = macBundleDir();
        const target = bundle ? path.join(bundle, 'Contents', 'Resources', 'AppIcon.icns') : '';
        if (safeExists(backup) && target && canWrite(target)) {
          try { fs.copyFileSync(backup, target); } catch (error) {
            notes.push('原始图标没有恢复，重新打开应用后再试一次');
            log('[avatar] restore icns failed: ' + error.message);
          }
          await runCommand('touch', [bundle], 2000);
        }
      } else {
        restoreDesktopEntries();
        // hicolor 下我们自己写的那份直接删掉，桌面条目已指回原图标名
        for (const size of [16, 32, 48, 64, 128, 256, 512]) safeUnlink(linuxIconPath(size));
      }
      for (const name of ['avatar.svg', 'avatar.png', icoName, 'AppIcon.icns', 'config.json', 'apply-shortcuts.ps1']) {
        safeUnlink(path.join(root, name));
      }
      try {
        for (const name of fs.readdirSync(root)) {
          if (/^avatar-\d+\.png$/.test(name)) safeUnlink(path.join(root, name));
        }
      } catch (_) {}
      if (notes.length) log('[avatar] 重置提示: ' + notes.join('；'));
      return { ok: true, notes };
    } catch (error) {
      log('[avatar] reset failed: ' + error.message);
      return { ok: true, notes: ['重置没有全部完成，重新打开应用后再试一次'] };
    }
  }

  // Windows 上 exe 图标缓存只能靠重建资源管理器清掉；mac/linux 无此问题
  async function restartExplorer() {
    if (platform !== 'win32') return { ok: true, skipped: true };
    const file = path.join(root, 'restart-explorer.ps1');
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      'Stop-Process -Name explorer -Force',
      'Start-Sleep -Milliseconds 600',
      'Get-ChildItem (Join-Path $env:LOCALAPPDATA "Microsoft\\Windows\\Explorer") -Filter "iconcache*.db" -Force | Remove-Item -Force',
      'Remove-Item (Join-Path $env:LOCALAPPDATA "IconCache.db") -Force',
      // 系统会自动拉起外壳；主动 Start-Process 反而会多开一个文件管理器窗口。
      // 这里先等外壳自己恢复，只有迟迟没回来时才兜底启动。
      '$back = $false',
      'for ($i = 0; $i -lt 24; $i++) {',
      '  Start-Sleep -Milliseconds 250',
      '  if (Get-Process -Name explorer -ErrorAction SilentlyContinue) { $back = $true; break }',
      '}',
      'if (-not $back) { Start-Process explorer.exe }',
      'exit 0',
    ].join('\r\n');
    if (!safeWrite(file, script)) return { ok: false, error: 'write-failed' };
    const ok = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], 30000);
    return { ok };
  }

  return {
    root, icoName, stateFile,
    readConfig, readState, save, apply, applySync, reset, restartExplorer,
    // 安装判定暴露给测试直接调用，不靠猜源码字符串
    isWindowsInstall, winInstallDir, launcherBackupPath,
  };
}

module.exports = { createAvatarIcon, buildIco, buildIcns, ICO_SIZES, ICNS_ENTRIES };
