[CmdletBinding()]
param(
  [string]$OutputDirectory = '',
  [string]$IsccPath = '',
  [ValidateSet('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl')][string]$Profile = 'workbuddy-cn',
  [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$toolRoot = $PSScriptRoot
$repoRoot = Split-Path -Parent (Split-Path -Parent $toolRoot)
$scriptsRoot = Join-Path $repoRoot 'scripts'
$versionSource = Get-Content -LiteralPath (Join-Path $scriptsRoot 'daemon.js') -Raw -Encoding UTF8
$versionMatch = [regex]::Match($versionSource, "const DAEMON_VERSION = '([^']+)'")
if (-not $versionMatch.Success) { throw 'daemon.js does not contain DAEMON_VERSION.' }
$version = if ([string]::IsNullOrWhiteSpace($Version)) { $versionMatch.Groups[1].Value } else { $Version.Trim() }
if ($version -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { throw "Invalid daemon version: $version" }
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) { $nodeCommand = Get-Command node -ErrorAction SilentlyContinue }
if (-not $nodeCommand) { throw 'Node.js is required for release version validation.' }
& $nodeCommand.Source (Join-Path $repoRoot 'tools\ci\check-release-config.js') '--version' $version
if ($LASTEXITCODE -ne 0) { throw 'Release version validation failed.' }

# 产品名与包名统一从 profiles.js 的构建矩阵读取：安装器不再维护第二份映射，
# 否则四产品改名时总会漏掉某一份，产物前缀和 productName 就会对不上。
$profilesPath = (Join-Path $scriptsRoot 'profiles.js').Replace('\', '/')
$buildProductJson = & $nodeCommand.Source -e "process.stdout.write(JSON.stringify(require('$profilesPath').BUILD_PRODUCTS))"
if ($LASTEXITCODE -ne 0) { throw 'Failed to read BUILD_PRODUCTS from profiles.js.' }
$buildProducts = ConvertFrom-Json ($buildProductJson -join "`n")
$buildProduct = $buildProducts.PSObject.Properties[$Profile].Value
if (-not $buildProduct) { throw "Unknown build profile: $Profile" }
$productName = $buildProduct.productName
$packageName = $buildProduct.packageName
# 发布资产文件名用统一后缀的产品名（WorkDaddy-CN / WorkDaddy-AI / CodeDaddy-CN /
# CodeDaddy-AI）：与 packageName 同源，只是大写展示；包内身份与图标文件名继续用 packageName。
$assetPrefix = $buildProduct.assetPrefix
if (-not $assetPrefix) { throw 'BUILD_PRODUCTS is missing assetPrefix.' }
$startDescription = ('立即打开 ' + $productName)
$appGuid = if ($Profile -eq 'codebuddy-cn') {
  '{{563ABF72-E1F4-4C60-8C6A-B485CC4C5561}'
} elseif ($Profile -eq 'codebuddy-intl') {
  '{{399D058D-D944-4333-9935-0CD38C12B44C}'
} elseif ($Profile -eq 'workbuddy-ai') {
  '{{D1A8A90C-1F55-4E56-8BB2-7F12A39B9D12}'
} else {
  '{{4B857D52-8C5A-4A9A-A17D-0EE8A34A12C7}'
}

if (-not $OutputDirectory) { $OutputDirectory = Join-Path $repoRoot 'release\windows' }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null

$zipPath = Join-Path $OutputDirectory ("$packageName-$version-win64.zip")
if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) {
  throw "Windows ZIP is missing: $zipPath. Run tools/build/build-win-zip.sh first."
}

if (-not $IsccPath) {
  $candidates = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
    (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
  )
  $command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
  if ($command) { $candidates += $command.Source }
  $IsccPath = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
}
if (-not $IsccPath -or -not (Test-Path -LiteralPath $IsccPath -PathType Leaf)) {
  throw 'Inno Setup 6 ISCC.exe was not found.'
}

$stageRoot = Join-Path ([IO.Path]::GetTempPath()) ('workdaddy-installer-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null
$runtimeTemp = ''
try {
  Expand-Archive -LiteralPath $zipPath -DestinationPath $stageRoot -Force
  $scriptsPayload = Join-Path $stageRoot 'scripts'
  # 包内入口文件名跟随产品（WorkDaddyLauncher.exe / CodeDaddyLauncher.exe …），
  # 这里按结构校验而不是硬编码产品名，避免新增产品时漏改；产品身份由 profile-id.txt 保证。
  $launcherFile = @(Get-ChildItem -LiteralPath $stageRoot -Filter '*Launcher.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1)
  $markerFile = @(Get-ChildItem -LiteralPath $stageRoot -Filter '*.portable' -File -ErrorAction SilentlyContinue | Select-Object -First 1)
  $startCmd = @(Get-ChildItem -LiteralPath $stageRoot -Filter 'Start-*.cmd' -File -ErrorAction SilentlyContinue | Select-Object -First 1)
  $stopCmd = @(Get-ChildItem -LiteralPath $stageRoot -Filter 'Stop-*.cmd' -File -ErrorAction SilentlyContinue | Select-Object -First 1)
  if (-not $launcherFile -or -not $markerFile -or -not $startCmd -or -not $stopCmd) {
    throw 'Portable ZIP is missing its marker, start/stop entry or native launcher.'
  }
  $launcherFileName = $launcherFile.Name
  # 图标文件名必须与产品一致：优先取与启动器同名的 <fileBase>.ico。
  # 源仓库通用图标已统一命名为 WorkDaddy.ico，不再带版本号。
  $iconBase = $launcherFileName -replace 'Launcher\.exe$', ''
  $iconFile = Get-Item -LiteralPath (Join-Path $scriptsPayload ($iconBase + '.ico')) -ErrorAction SilentlyContinue
  if (-not $iconFile) {
    $iconFile = @(Get-ChildItem -LiteralPath $scriptsPayload -Filter '*.ico' -File -ErrorAction SilentlyContinue | Select-Object -First 1)[0]
  }
  if (-not $iconFile) { throw 'Portable ZIP 的 scripts 目录缺少产品图标 (.ico)。' }
  $iconFileName = $iconFile.Name
  $stagedProfile = (Get-Content -LiteralPath (Join-Path $scriptsPayload 'profile-id.txt') -Raw -Encoding UTF8).Trim()
  if ($stagedProfile -ne $Profile) { throw "Portable ZIP profile mismatch: $stagedProfile != $Profile" }
  if (-not (Test-Path -LiteralPath (Join-Path $scriptsPayload 'runtime\node\node.exe') -PathType Leaf)) {
    throw 'The ZIP payload does not contain the bundled Node runtime.'
  }
  $builtinPayload = Join-Path $scriptsPayload 'builtin'
  $wallpaperPayload = Join-Path $builtinPayload 'wallpapers'
  $themePayload = Join-Path $builtinPayload 'nebula\theme.json'
  if (-not (Test-Path -LiteralPath $wallpaperPayload -PathType Container) -or
      -not (Test-Path -LiteralPath $themePayload -PathType Leaf)) {
    throw 'ZIP 内部缺少内置官方壁纸或 nebula/theme.json。'
  }
  $wallpaperCount = @(Get-ChildItem -LiteralPath $wallpaperPayload -Filter '*.webp' -File -ErrorAction SilentlyContinue).Count
  if ($wallpaperCount -le 0) {
    throw 'ZIP 内置官方壁纸为空，拒绝生成安装包。'
  }
  $stagedDaemon = Get-Content -LiteralPath (Join-Path $scriptsPayload 'daemon.js') -Raw -Encoding UTF8
  $stagedVersionMatch = [regex]::Match($stagedDaemon, "const DAEMON_VERSION = '([^']+)'")
  if (-not $stagedVersionMatch.Success -or $stagedVersionMatch.Groups[1].Value -ne $version) {
    throw "ZIP 内部 daemon 版本与安装器版本不一致: $($stagedVersionMatch.Groups[1].Value) != $version"
  }
  # Windows 轻量运行时更新包：只包含 scripts/ 下的应用运行文件，剔除内置 Node、
  # 启动/更新/安装脚本、构建工具 exe 与图标；安装目录里的 runtime/node、启动器与更新脚本保持不变。
  $runtimeZip = Join-Path $OutputDirectory ("$assetPrefix-Runtime-$version.zip")
  $runtimeTemp = Join-Path $OutputDirectory ("$assetPrefix-Runtime-$version.zip.tmp")
  if (Test-Path -LiteralPath $runtimeTemp) { Remove-Item -LiteralPath $runtimeTemp -Force }
  if (Test-Path -LiteralPath $runtimeZip) { Remove-Item -LiteralPath $runtimeZip -Force }
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $runtimeArchive = [IO.Compression.ZipFile]::Open($runtimeTemp, 'Create')
  try {
    foreach ($file in (Get-ChildItem -LiteralPath $scriptsPayload -Recurse -File)) {
      $relative = $file.FullName.Substring($scriptsPayload.Length).TrimStart('\')
      if (-not $relative) { continue }
      if ($relative -match '(?i)^runtime(\\|/)') { continue }
      if ($relative -notmatch '\\' -and $relative -match '(?i)\.(exe|ps1|cmd|vbs|ico)$') { continue }
      $zipRelative = 'scripts/' + ($relative -replace '\\', '/')
      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $runtimeArchive, $file.FullName, $zipRelative, [IO.Compression.CompressionLevel]::Optimal
      ) | Out-Null
    }
  } finally {
    $runtimeArchive.Dispose()
  }
  $probeArchive = [IO.Compression.ZipFile]::OpenRead($runtimeTemp)
  try {
    foreach ($requiredRuntime in @('scripts/daemon.js', 'scripts/inject.js', 'scripts/profiles.js', 'scripts/update-service.js', 'scripts/standalone-app.js', 'scripts/standalone-window.js', 'scripts/profile-id.txt', 'scripts/package-cleanup.js', 'scripts/package-manifest.json')) {
      if (-not $probeArchive.GetEntry($requiredRuntime)) { throw "轻量更新包缺少 $requiredRuntime" }
    }
    if ($probeArchive.GetEntry('scripts/runtime/node/node.exe')) { throw '轻量更新包不能包含内置 Node 运行时' }
    if ($probeArchive.GetEntry('scripts/apply-update.ps1')) { throw '轻量更新包不能包含更新脚本自身' }
    if ($probeArchive.GetEntry('scripts/rcedit-x64.exe')) { throw '轻量更新包不能包含构建工具 exe' }
    # 清单必须与轻量包实际条目严格一致（过滤保留项后集合相等）：清单漏项会导致升级清理把当前文件误判成旧残留。
    $manifestEntry = $probeArchive.GetEntry('scripts/package-manifest.json')
    $manifestReader = New-Object System.IO.StreamReader($manifestEntry.Open())
    try { $manifestJson = $manifestReader.ReadToEnd() | ConvertFrom-Json } finally { $manifestReader.Close() }
    if (-not $manifestJson -or [int]$manifestJson.schema -ne 1 -or -not $manifestJson.files) { throw 'package-manifest.json 格式无效' }
    $protectedManifest = $manifestJson.protected
    if (-not $protectedManifest -or [int]$protectedManifest.schema -ne 1 -or -not $protectedManifest.files -or
        [string]$protectedManifest.iconSha256 -notmatch '^[a-f0-9]{64}$' -or
        @($protectedManifest.files.PSObject.Properties).Count -le 0) {
      throw 'package-manifest.json 缺少 Runtime 保护文件哈希（protected）'
    }
    $manifestSet = @{}
    foreach ($item in $manifestJson.files) { $manifestSet[[string]$item] = $true }
    $expectedEntries = @{}
    foreach ($key in $manifestSet.Keys) {
      if ($key -match '(?i)^runtime(/|$)') { continue }
      if ($key -notmatch '/' -and $key -match '(?i)\.(exe|ps1|cmd|vbs|ico)$') { continue }
      $expectedEntries['scripts/' + $key] = $true
    }
    $expectedEntries['scripts/package-manifest.json'] = $true
    $actualEntries = @{}
    foreach ($entry in $probeArchive.Entries) {
      $name = ([string]$entry.FullName) -replace '\\', '/'
      if ($name.EndsWith('/')) { continue }
      $actualEntries[$name] = $true
      if (-not $expectedEntries.ContainsKey($name)) { throw "轻量更新包条目不在 package-manifest.json 预期集合中: $name" }
    }
    foreach ($expected in $expectedEntries.Keys) {
      if (-not $actualEntries.ContainsKey($expected)) { throw "package-manifest.json 预期文件不在轻量包中: $expected" }
    }
  } finally {
    $probeArchive.Dispose()
  }
  $iss = Join-Path $scriptsRoot 'win\workdaddy.iss'
  $args = @(
    "/DAppVersion=$version",
    "/DProfileId=$Profile",
    "/DProductName=$productName",
    "/DPackageName=$packageName",
    "/DAssetPrefix=$assetPrefix",
    "/DStartDescription=$startDescription",
    "/DAppGuid=$appGuid",
    "/DStageRoot=$stageRoot",
    "/DOutputDir=$OutputDirectory",
    "/DLauncherFile=$launcherFileName",
    "/DIconFile=$iconFileName",
    $iss
  )
  & $IsccPath @args
  if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed with exit code $LASTEXITCODE." }
  $setup = Join-Path $OutputDirectory ("$assetPrefix-Setup-$version.exe")
  if (-not (Test-Path -LiteralPath $setup -PathType Leaf) -or (Get-Item -LiteralPath $setup).Length -le 0) {
    throw "Setup artifact is missing or empty: $setup"
  }
  Write-Host "Created $setup"
  # Setup.exe 只安装 scripts/ 与原生启动器；便携标记和启动/停止脚本留在 ZIP 中。
  # 便携包与安装包共用同一资产前缀，不生成小写包名或别名副本。
  $portable = Join-Path $OutputDirectory ("$assetPrefix-Portable-$version.zip")
  Move-Item -LiteralPath $zipPath -Destination $portable -Force
  if (-not (Test-Path -LiteralPath $portable -PathType Leaf) -or (Get-Item -LiteralPath $portable).Length -le 0) {
    throw "Portable artifact is missing or empty: $portable"
  }
  Write-Host "Created $portable"
  # 轻量更新包放到最后落盘：ISCC 或便携包校验失败时 finally 只清临时文件，
  # 输出目录里不会留下新的 Runtime 包冒充成功产物。
  Move-Item -LiteralPath $runtimeTemp -Destination $runtimeZip -Force
  if (-not (Test-Path -LiteralPath $runtimeZip -PathType Leaf) -or (Get-Item -LiteralPath $runtimeZip).Length -le 0) {
    throw "Runtime artifact is missing or empty: $runtimeZip"
  }
  Write-Host "Created $runtimeZip"
} finally {
  if (Test-Path -LiteralPath $stageRoot) {
    Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ($runtimeTemp -and (Test-Path -LiteralPath $runtimeTemp)) {
    Remove-Item -LiteralPath $runtimeTemp -Force -ErrorAction SilentlyContinue
  }
  # 构建失败时暂存 ZIP 不再具有发布意义，清理掉；成功路径中它已被改名为便携版。
  if (Test-Path -LiteralPath $zipPath -PathType Leaf) {
    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
  }
}
