# WorkDaddy CodeBuddy CLI plugin one-click installer (Windows PowerShell).
# Local use (from a cloned repo):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-codebuddy-cli-plugin.ps1
# Remote one-liner (GitHub):
#   powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/seekxu/workdaddy/master/scripts/install-codebuddy-cli-plugin.ps1 | iex"
# Only supports the domestic official CLI (codebuddy / codebuddy-cn).
# Optional environment variables:
#   WDD_CONFIG_DIR=<cli config dir>  WDD_DATA_DIR=<WorkDaddy data dir>
#   WDD_BRIDGE=<bridge path>  WDD_UNINSTALL=1  WDD_NO_AUTO_CHECKIN=1  WDD_REPO=<owner/repo>  WDD_RAW_BASE=<raw url prefix>

param(
  [switch]$Uninstall,
  [string]$ConfigDir = $env:WDD_CONFIG_DIR,
  [string]$DataDir = $env:WDD_DATA_DIR,
  [string]$Bridge = $env:WDD_BRIDGE,
  [switch]$NoAutoCheckin,
  [string]$Repository = $env:WDD_REPO
)

$ErrorActionPreference = 'Stop'

if (-not $Repository) { $Repository = 'seekxu/workdaddy' }
if ($env:WDD_UNINSTALL -eq '1') { $Uninstall = $true }
if ($env:WDD_NO_AUTO_CHECKIN -eq '1') { $NoAutoCheckin = $true }

$rawBases = @()
if ($env:WDD_RAW_BASE) { $rawBases += $env:WDD_RAW_BASE.TrimEnd('/') }
$rawBases += "https://raw.githubusercontent.com/$Repository/master"

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $candidates = @()
  $productDirs = @('WorkDaddy', 'WorkDaddy AI', 'WorkDaddyAI', 'CodeDaddy CN', 'CodeDaddyCN', 'CodeDaddy', 'WorkBuddy Code CN', 'WorkBuddy Code')
  if ($env:LOCALAPPDATA) {
    foreach ($dir in $productDirs) {
      $candidates += (Join-Path $env:LOCALAPPDATA "Programs\$dir\scripts\runtime\node\node.exe")
    }
  }
  if ($env:ProgramFiles) {
    foreach ($dir in $productDirs) {
      $candidates += (Join-Path $env:ProgramFiles "$dir\scripts\runtime\node\node.exe")
    }
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

function Get-RawFile([string]$relativePath, [string]$destination) {
  $parent = Split-Path -Parent $destination
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  foreach ($base in $rawBases) {
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/$relativePath" -OutFile $destination -TimeoutSec 30
      if ((Test-Path -LiteralPath $destination) -and ((Get-Item -LiteralPath $destination).Length -gt 0)) { return }
    } catch { }
  }
  throw "Failed to download $relativePath"
}

function Find-LocalInstaller {
  $scriptDir = $PSScriptRoot
  if (-not $scriptDir) { return $null }
  $candidate = Join-Path $scriptDir 'codebuddy-cli-plugin-install.js'
  if ((Test-Path -LiteralPath $candidate) -and (Test-Path -LiteralPath (Join-Path $scriptDir 'codebuddy-cli-plugin'))) { return $candidate }
  return $null
}

$nodePath = Find-Node
if (-not $nodePath) {
  throw 'Node.js not found. Install WorkDaddy (bundled runtime) or Node.js 18+ first.'
}

$installerPath = Find-LocalInstaller
$tempDir = $null
if (-not $installerPath) {
  $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ('wdd-cli-plugin-' + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
  $files = @('codebuddy-cli-plugin-install.js')
  if (-not $Uninstall) {
    $files += @(
      'codebuddy-cli-plugin/package.json',
      'codebuddy-cli-plugin/.codebuddy-plugin/plugin.json',
      'codebuddy-cli-plugin/hooks/hooks.json',
      'codebuddy-cli-plugin/hooks/index.js'
    )
  }
  try {
    foreach ($file in $files) {
      $target = Join-Path $tempDir ($file -replace '/', [System.IO.Path]::DirectorySeparatorChar)
      Get-RawFile $file $target
    }
    $installerPath = Join-Path $tempDir 'codebuddy-cli-plugin-install.js'
  } catch {
    if ($tempDir -and (Test-Path -LiteralPath $tempDir)) { Remove-Item -LiteralPath $tempDir -Recurse -Force }
    throw
  }
}

# Portable package / extracted folder: use the bridge inside the current directory when present.
if (-not $Bridge) {
  $cwd = (Get-Location).Path
  foreach ($candidate in @((Join-Path $cwd 'scripts\codebuddy-cli-bridge.js'), (Join-Path $cwd 'codebuddy-cli-bridge.js'))) {
    if (Test-Path -LiteralPath $candidate) { $Bridge = $candidate; break }
  }
}

try {
  $installerArgs = @($installerPath)
  if ($ConfigDir) { $installerArgs += @('--config-dir', $ConfigDir) }
  if ($DataDir) { $installerArgs += @('--data-dir', $DataDir) }
  if ($Bridge) { $installerArgs += @('--bridge', $Bridge) }
  if ($NoAutoCheckin) { $installerArgs += '--no-auto-checkin' }
  if ($Uninstall) { $installerArgs += '--uninstall' }
  & $nodePath @installerArgs
  if ($LASTEXITCODE -ne 0) { throw "WorkDaddy CLI plugin installer exited with code $LASTEXITCODE" }
} finally {
  if ($tempDir -and (Test-Path -LiteralPath $tempDir)) {
    try { Remove-Item -LiteralPath $tempDir -Recurse -Force } catch { }
  }
}
