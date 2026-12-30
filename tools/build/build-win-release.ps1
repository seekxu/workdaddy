[CmdletBinding()]
param(
  [string]$Version = '',
  [string]$OutputDirectory = '',
  [string]$GitBashPath = '',
  [string]$IsccPath = '',
  [string]$PythonPath = '',
  [string]$GoPath = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$toolRoot = $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $toolRoot)
$scriptsRoot = Join-Path $repoRoot 'scripts'
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $repoRoot 'release\windows' }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)

# 每次构建前永久清空 release/ 下的旧产物（保留 .cache 构建缓存）。
# 旧 ZIP、旧 Setup.exe、解压出来的旧便携版混在产物目录里，会反复造成
# 「测到的其实是旧包」和「安装/改名时目录正在使用中」两类假故障。
function Clear-ReleaseArtifacts {
  param([Parameter(Mandatory)][string]$Directory)
  if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return }
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node -or -not $node.Source) { throw '缺少 Node.js，无法执行构建前的 release 清场' }
  & $node.Source (Join-Path $repoRoot 'tools\release\clean-release.js') --root $Directory
  if ($LASTEXITCODE -ne 0) {
    throw "清理 $Directory 失败：请先完全退出从该目录启动的产品（含托盘图标与 node.exe 残留）后重试。"
  }
}

$releaseRoot = Join-Path $repoRoot 'release'
Clear-ReleaseArtifacts -Directory $releaseRoot
if (-not $OutputDirectory.StartsWith($releaseRoot, [StringComparison]::OrdinalIgnoreCase)) {
  Clear-ReleaseArtifacts -Directory $OutputDirectory
}
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null

function Find-Executable {
  param(
    [string]$ExplicitPath,
    [string[]]$Candidates,
    [string]$CommandName,
    [string]$MissingMessage,
    [switch]$PreferCandidates
  )

  if ($ExplicitPath) {
    $resolved = [IO.Path]::GetFullPath($ExplicitPath)
    if (Test-Path -LiteralPath $resolved -PathType Leaf) { return $resolved }
    throw "找不到指定的 ${CommandName}: $resolved"
  }

  # bash.exe 在装有 WSL 的机器上会先解析到 System32\bash.exe，直接走它会失败；
  # 构建需要的是 Git for Windows 自带的 Git Bash，所以候选路径优先且排除 System32。
  $fromPath = $null
  $command = Get-Command $CommandName -ErrorAction SilentlyContinue
  if ($command -and $command.Source -and (Test-Path -LiteralPath $command.Source -PathType Leaf)) {
    $source = $command.Source
    if (-not $PreferCandidates -or $source -notmatch '\\Windows\\(System32|Sysnative|SysWOW64)\\') {
      $fromPath = $source
    }
  }
  if ($PreferCandidates) {
    foreach ($candidate in $Candidates) {
      if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    if ($fromPath) { return $fromPath }
  } else {
    if ($fromPath) { return $fromPath }
    foreach ($candidate in $Candidates) {
      if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
  }
  throw $MissingMessage
}

function ConvertTo-GitBashPath {
  param([Parameter(Mandatory)][string]$Path)

  $full = [IO.Path]::GetFullPath($Path)
  if ($full -match '^(?<drive>[A-Za-z]):\\(?<rest>.*)$') {
    return ('/{0}/{1}' -f $matches.drive.ToLowerInvariant(), ($matches.rest -replace '\\', '/'))
  }
  return ($full -replace '\\', '/')
}

function Get-SourceVersion {
  $source = Get-Content -LiteralPath (Join-Path $scriptsRoot 'daemon.js') -Raw -Encoding UTF8
  $match = [regex]::Match($source, "const DAEMON_VERSION = '([^']+)'")
  if (-not $match.Success) { throw 'daemon.js 中找不到 DAEMON_VERSION。' }
  return $match.Groups[1].Value
}

function Invoke-WindowsZipBuild {
  param(
    [Parameter(Mandatory)][string]$Bash,
    [Parameter(Mandatory)][string]$Profile,
    [Parameter(Mandatory)][string]$ReleaseVersion,
    [string]$CachedPython,
    [string]$GoExecutable
  )

  # PowerShell 5 会把传给原生程序参数里的双引号剥掉，命令字符串中内嵌的带空格路径
  # （如 Program Files\Python310）会被拆成多个参数，导致 bash 静默失败。
  # 改用进程环境变量传递，由 bash 直接继承，不经过命令行参数拼接。
  $env:WORKDADDY_BUILD_PROFILE = $Profile
  $env:WORKDADDY_BUILD_VERSION = $ReleaseVersion
  if ($CachedPython) { $env:WORKDADDY_PYTHON = $CachedPython }
  if ($GoExecutable) { $env:WORKDADDY_GO = $GoExecutable }

  $bashRepo = ConvertTo-GitBashPath $repoRoot
  $command = "cd '$bashRepo' && bash tools/build/build-win-zip.sh"
  Write-Host "`n==> 生成 $Profile staging ZIP"
  & $Bash -lc $command
  if ($LASTEXITCODE -ne 0) {
    throw "$Profile staging ZIP 生成失败（退出码 $LASTEXITCODE）。"
  }
}

function Invoke-WindowsInstallerBuild {
  param(
    [Parameter(Mandatory)][string]$Profile,
    [Parameter(Mandatory)][string]$AssetPrefix,
    [Parameter(Mandatory)][string]$ReleaseVersion,
    [Parameter(Mandatory)][string]$Compiler
  )

  Write-Host "==> 编译 $Profile Setup.exe"
  & (Join-Path $toolRoot 'build-win-installer.ps1') `
    -Profile $Profile `
    -Version $ReleaseVersion `
    -OutputDirectory $OutputDirectory `
    -IsccPath $Compiler | Out-Host
  if ($LASTEXITCODE -ne 0) {
    throw "$Profile Setup.exe 生成失败（退出码 $LASTEXITCODE）。"
  }
  $setup = Join-Path $OutputDirectory "$AssetPrefix-Setup-$ReleaseVersion.exe"
  $portable = Join-Path $OutputDirectory "$AssetPrefix-Portable-$ReleaseVersion.zip"
  $runtime = Join-Path $OutputDirectory "$AssetPrefix-Runtime-$ReleaseVersion.zip"
  if (-not (Test-Path -LiteralPath $setup -PathType Leaf)) {
    throw "未找到生成的安装包: $setup"
  }
  if (-not (Test-Path -LiteralPath $portable -PathType Leaf)) {
    throw "未找到生成的便携包: $portable"
  }
  if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) {
    throw "未找到生成的轻量更新包: $runtime"
  }
  return $setup, $portable, $runtime
}

try {
  $sourceVersion = Get-SourceVersion
  if ([string]::IsNullOrWhiteSpace($Version)) {
    $answer = Read-Host "请输入发布版本号（直接回车使用 $sourceVersion）"
    $Version = if ([string]::IsNullOrWhiteSpace($answer)) { $sourceVersion } else { $answer.Trim() }
  } else {
    $Version = $Version.Trim()
  }
  if ($Version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') {
    throw "版本号必须是 x.y.z 或 x.y.z.w 格式，实际为: $Version"
  }
  $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $nodeCommand) { $nodeCommand = Get-Command node -ErrorAction SilentlyContinue }
  if (-not $nodeCommand) { throw '找不到 Node.js，无法执行发布版本一致性检查。' }
  $versionCheckArgs = @((Join-Path $repoRoot 'tools\ci\check-release-config.js'), '--version', $Version)
  if ($env:WORKDADDY_RELEASE_TAG) { $versionCheckArgs += @('--tag', $env:WORKDADDY_RELEASE_TAG) }
  & $nodeCommand.Source @versionCheckArgs
  if ($LASTEXITCODE -ne 0) { throw '发布版本一致性检查失败，已停止构建。' }

  $profilesPath = (Join-Path $scriptsRoot 'profiles.js').Replace('\', '/')
  $buildProductJson = & $nodeCommand.Source -e "console.log(JSON.stringify(require(process.argv[1]).BUILD_PRODUCTS))" $profilesPath
  if ($LASTEXITCODE -ne 0) { throw '无法读取集中式产品构建矩阵。' }
  $buildProducts = ConvertFrom-Json ($buildProductJson -join "`n")
  $profileIds = @($buildProducts.PSObject.Properties.Name)
  if ($profileIds.Count -ne 4) { throw "构建矩阵必须恰好包含四种产品，实际为 $($profileIds.Count)。" }

  # Git Bash 探测统一复用 tools/build/git-bash.js 的 findGitBash：它会从 GIT_BASH_PATH、
  # 常见安装目录、PATH 中的 git.exe 逐级回推，并排除 WSL 的 System32\bash.exe。
  # 这里之前只查 Program Files，便携版 Git / PATH 中已有的 Git Bash 全部漏掉，
  # 本地构建也因此在不装标准 Git 的机器上直接失败。
  $resolvedBash = ''
  if (-not $GitBashPath) {
    $bashResolver = Join-Path $repoRoot 'tools\build\git-bash.js'
    # PowerShell 5 用系统 ANSI 解码 node 的 UTF-8 标准输出，中文路径会被解成乱码；
    # 用 base64 透传再用 UTF-8 解码，D:\软件下载\Git 这类目录才不会找不到 bash.exe。
    $bashOutput = & $nodeCommand.Source -e "const p=require(process.argv[1]).findGitBash(); process.stdout.write(Buffer.from(p,'utf8').toString('base64'))" $bashResolver 2>$null
    if ($LASTEXITCODE -eq 0 -and $bashOutput) {
      try { $resolvedBash = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(($bashOutput -join '').Trim())) }
      catch { $resolvedBash = '' }
    }
  }
  $gitBashCandidates = @($resolvedBash) + @(
    (Join-Path ${env:ProgramFiles} 'Git\bin\bash.exe'),
    (Join-Path ${env:ProgramFiles} 'Git\usr\bin\bash.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Git\usr\bin\bash.exe')
  )
  $bash = Find-Executable $GitBashPath $gitBashCandidates 'bash.exe' '找不到 Git Bash（bash.exe），请安装 Git for Windows、设置 GIT_BASH_PATH，或使用 -GitBashPath 指定路径。' -PreferCandidates

  $isccCandidates = @(
    (Join-Path ${env:LOCALAPPDATA} 'Programs\Inno Setup 6\ISCC.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
    (Join-Path ${env:ProgramFiles} 'Inno Setup 6\ISCC.exe')
  )
  $iscc = Find-Executable $IsccPath $isccCandidates 'ISCC.exe' '找不到 Inno Setup 6 的 ISCC.exe，请安装 Inno Setup 或使用 -IsccPath 指定路径。'

  if (-not $PythonPath) {
    $cachedPython = Join-Path $repoRoot 'release\.cache\python3.exe'
    if (Test-Path -LiteralPath $cachedPython -PathType Leaf) { $PythonPath = $cachedPython }
  } elseif (-not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) {
    throw "找不到指定的 Python: $PythonPath"
  }

  if (-not $GoPath) {
    $goCommand = Get-Command go.exe -ErrorAction SilentlyContinue
    if ($goCommand) { $GoPath = $goCommand.Source }
    if (-not $GoPath) {
      $cachedGo = Join-Path $env:USERPROFILE '.workdaddy-toolchains\go1.27.0\bin\go.exe'
      if (Test-Path -LiteralPath $cachedGo -PathType Leaf) { $GoPath = $cachedGo }
    }
  }
  if (-not $GoPath -or -not (Test-Path -LiteralPath $GoPath -PathType Leaf)) {
    throw '找不到 Go 1.24+；请安装 Go 或使用 -GoPath 指定 go.exe。'
  }

  New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
  $packages = @()
  $expectedPackages = @()
  foreach ($profile in $profileIds) {
    $assetPrefix = [string]$buildProducts.PSObject.Properties[$profile].Value.assetPrefix
    if (-not $assetPrefix) { throw "产品 $profile 缺少 assetPrefix。" }
    # 每个产品只产出一套文件名（统一后缀产品名），不再生成小写包名或别名副本。
    $expectedPackages += "${assetPrefix}-Setup-${Version}.exe"
    $expectedPackages += "${assetPrefix}-Portable-${Version}.zip"
    $expectedPackages += "${assetPrefix}-Runtime-${Version}.zip"
    Invoke-WindowsZipBuild -Bash $bash -Profile $profile -ReleaseVersion $Version -CachedPython $PythonPath -GoExecutable $GoPath
    $packages += Invoke-WindowsInstallerBuild -Profile $profile -AssetPrefix $assetPrefix -ReleaseVersion $Version -Compiler $iscc
  }
  $actualPackages = @(Get-ChildItem -LiteralPath $OutputDirectory -File |
    Where-Object { $_.Name -like "*-Setup-$Version.exe" -or $_.Name -like "*-Portable-$Version.zip" -or $_.Name -like "*-Runtime-$Version.zip" } |
    ForEach-Object { $_.Name })
  if ($actualPackages.Count -ne $expectedPackages.Count -or @(Compare-Object $expectedPackages $actualPackages).Count -ne 0) {
    throw "发布产物必须与矩阵中的 Setup/Portable/Runtime 完全一致，实际: $($actualPackages -join ', ')"
  }

  Write-Host "`n============================================================"
  Write-Host "Windows Setup.exe / Portable.zip / Runtime.zip 生成完成（版本 $Version）"
  foreach ($package in $packages) {
    $item = Get-Item -LiteralPath $package
    Write-Host ("{0}  ({1:N0} bytes)" -f $item.FullName, $item.Length)
  }
  Write-Host "============================================================"
} catch {
  Write-Error $_.Exception.Message
  exit 1
}
