# WorkDaddy Windows 自动更新替换脚本。
# 独立于 daemon 运行：停止 watchdog、替换安装目录、启动新版并验证 API；失败时保留日志并回滚。
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][Alias('SrcZip')][string]$SrcPackage,
  [string]$AppDir = '',
  [string]$DataDir = '',
  [string]$Port = '47832',
  [string]$LogPath = '',
  [string]$AttemptId = 'unknown',
  [string]$DeadlineAt = '',
  [int]$AttemptTimeoutMs = 0,
  # 轻量运行时更新：只替换 scripts/ 下的应用运行文件，保留 runtime/node、启动器与用户数据。
  [switch]$RuntimePatch,
  [string]$ExpectedVersion = '',
  # 占位符：构建时按产品替换成对应 profile（build-win-zip.sh 只替换这一行）；
  # 源码直接运行时由下面的兜底逻辑当成 workbuddy-cn。
  [string]$Profile = '__WBS_DEFAULT_PROFILE__'
)

# 日志函数必须定义在所有调用之前：PowerShell 的函数是「执行到定义语句才注册」，
# 早退路径（权限/脚本缺失/路径不符）里的 Write-ApplyLog 如果写在后面，
# 会报 CommandNotFoundException，daemon 依旧收不到 FAILED 回执。
function Write-ApplyLog {
  param([Parameter(Mandatory = $true)][string]$Message)
  $line = ("[apply] {0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $Message)
  Write-Host $line
  # 直接写文件而不是只靠 Transcript：隐藏窗口的 Write-Host 没有接收方，
  # 而 daemon 只解析 apply.log 的 FAILED/done 回执。统一写成 UTF-8 无 BOM，
  # 与 apply-update.vbs 保持一致，避免混写 BOM 让读取方解码出乱码。
  if ($script:LogPath) {
    try {
      $logDir = Split-Path -Parent $script:LogPath
      if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
      }
      [IO.File]::AppendAllText(
        $script:LogPath,
        $line + [Environment]::NewLine,
        (New-Object System.Text.UTF8Encoding($false))
      )
    } catch {}
  }
}

function Remove-Utf8Bom {
  param([Parameter(Mandatory = $true)][string]$Path)
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
      $trimmed = New-Object byte[] ($bytes.Length - 3)
      [Array]::Copy($bytes, 3, $trimmed, 0, $trimmed.Length)
      [IO.File]::WriteAllBytes($Path, $trimmed)
    }
  } catch {}
}

function Stop-ApplyTranscript {
  if ($script:transcriptStarted) {
    try { Stop-Transcript | Out-Null } catch {}
    $script:transcriptStarted = $false
  }
}

# 与 update-service.js 的 UPDATE_STAGE_TIMEOUT_MS / UPDATE_ATTEMPT_TIMEOUT_MS 对齐。
# daemon 可传 -DeadlineAt 覆盖总截止时间；安装阶段不再独立写死 600 秒。
$script:StageTimeoutMs = @{
  precheck = 30000
  stop = 60000
  backup = 300000
  install = 600000
  extract = 180000
  copy = 300000
  restart = 60000
  verify = 60000
  rollback = 180000
  done = 0
}
$script:AttemptTimeoutMs = 1800000
$script:ReceiptPath = ''
$script:Attempt = $null
# 阶段日志前缀保持字面量：daemon 与测试都按 "STAGE <stage> attempt=" 解析，
# 不能只输出格式化后的 "{0}"。新增阶段时必须同步补充此处。
$script:StageLogPrefix = @{
  precheck = 'STAGE precheck attempt='
  stop = 'STAGE stop attempt='
  backup = 'STAGE backup attempt='
  install = 'STAGE install attempt='
  extract = 'STAGE extract attempt='
  copy = 'STAGE copy attempt='
  restart = 'STAGE restart attempt='
  verify = 'STAGE verify attempt='
  rollback = 'STAGE rollback attempt='
  done = 'STAGE done attempt='
}

function Write-ApplyAttempt {
  param(
    [string]$Status = 'installing',
    [string]$Error = '',
    [string]$ErrorCode = '',
    [bool]$Retryable = $true,
    [bool]$ManualRequired = $false,
    [bool]$RollbackAttempted = $false,
    [bool]$RollbackSucceeded = $false
  )
  if (-not $script:Attempt) { return }
  $now = [DateTimeOffset]::UtcNow
  $progress = $null
  $progressKnown = $false
  if ($Status -eq 'done') { $progress = 100; $progressKnown = $true }
  if ($Status -eq 'done') { $Retryable = $false; $ManualRequired = $false }
  $receipt = [ordered]@{
    attemptId = $AttemptId
    status = $Status
    stage = $script:Attempt.stage
    stageStartedAt = $script:Attempt.stageStartedAt
    stageDeadlineAt = $script:Attempt.stageDeadlineAt
    deadlineAt = $script:Attempt.deadlineAt
    pid = $PID
    error = if ($Error) { $Error } else { $null }
    errorCode = if ($ErrorCode) { $ErrorCode } else { $null }
    retryable = $Retryable
    manualRequired = $ManualRequired
    progressKnown = $progressKnown
    progress = $progress
    rollbackAttempted = $RollbackAttempted
    rollbackSucceeded = $RollbackSucceeded
    finishedAt = if ($Status -eq 'done' -or $Status -eq 'error') { $now.ToString('o') } else { $null }
  }
  $script:Attempt = $receipt
  $json = ConvertTo-Json -InputObject $receipt -Compress -Depth 4
  Write-ApplyLog ('ATTEMPT ' + $json)
  if ($script:ReceiptPath) {
    try {
      $receiptDir = Split-Path -Parent $script:ReceiptPath
      if ($receiptDir -and -not (Test-Path -LiteralPath $receiptDir)) {
        New-Item -ItemType Directory -Force -Path $receiptDir | Out-Null
      }
      $temporary = $script:ReceiptPath + '.tmp.' + $PID
      [IO.File]::WriteAllText($temporary, $json + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
      Move-Item -LiteralPath $temporary -Destination $script:ReceiptPath -Force -ErrorAction Stop
    } catch {
      Write-ApplyLog "回执文件写入失败: $($_.Exception.Message)"
    }
  }
}

function Set-ApplyStage {
  param([Parameter(Mandatory = $true)][string]$Stage)
  if (-not $script:Attempt) { return }
  if (-not $script:StageTimeoutMs.ContainsKey($Stage)) { throw "未知更新阶段: $Stage" }
  $now = [DateTimeOffset]::UtcNow
  $attemptDeadline = [DateTimeOffset]::Parse($script:Attempt.deadlineAt)
  $stageDeadline = if ($Stage -eq 'rollback') {
    $now.AddMilliseconds([int]$script:StageTimeoutMs[$Stage])
  } else {
    $deadline = $now.AddMilliseconds([int]$script:StageTimeoutMs[$Stage])
    if ($deadline -gt $attemptDeadline) { $attemptDeadline } else { $deadline }
  }
  $script:Attempt.stage = $Stage
  $script:Attempt.stageStartedAt = $now.ToString('o')
  $script:Attempt.stageDeadlineAt = $stageDeadline.ToString('o')
  $stagePrefix = $script:StageLogPrefix[$Stage]
  if (-not $stagePrefix) { $stagePrefix = 'STAGE ' + $Stage + ' attempt=' }
  Write-ApplyLog ($stagePrefix + $AttemptId)
  if ($Stage -eq 'done') { Write-ApplyLog "done attempt=$AttemptId" }
  Write-ApplyAttempt -Status $(if ($Stage -eq 'done') { 'done' } else { 'installing' })
  if ($Stage -notin @('done', 'rollback') -and $stageDeadline -le [DateTimeOffset]::UtcNow) {
    throw "更新阶段 $Stage 已超过统一截止时间"
  }
}

function Write-ApplyFailure {
  param(
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][string]$Message,
    [string]$ErrorCode = 'unknown',
    [bool]$RollbackAttempted = $false,
    [bool]$RollbackSucceeded = $false
  )
  if (-not $script:Attempt) { return }
  # 阶段名必须落在 update-service.js 的 UPDATE_STAGES 里：面板按枚举查文案与百分比，
  # 未知值（早退分支的 identity/boundary/profile 之类）会让安装面板出现空白阶段。
  # 早退统一归入 precheck，具体原因由 errorCode 区分。
  if (-not $script:StageTimeoutMs.ContainsKey($Stage)) { $Stage = 'precheck' }
  $retryable = $false
  $manualRequired = $true
  if ($ErrorCode -in @('timeout', 'directory-busy', 'spawn-error', 'install-failed') -and $RollbackSucceeded) {
    $retryable = $true
    $manualRequired = $false
  }
  if (-not $RollbackSucceeded -and $ErrorCode -in @('timeout', 'directory-busy', 'spawn-error', 'install-failed')) {
    $ErrorCode = 'rollback-failed'
  }
  $script:Attempt.stage = $Stage
  Write-ApplyLog ("FAILED attempt={0} stage={1} error={2}" -f $AttemptId, $Stage, $Message)
  Write-ApplyAttempt -Status 'error' -Error $Message -ErrorCode $ErrorCode -Retryable $retryable -ManualRequired $manualRequired -RollbackAttempted $RollbackAttempted -RollbackSucceeded $RollbackSucceeded
}

function Get-ApplyErrorCode {
  param([Parameter(Mandatory = $true)][string]$Message)
  if ($Message -match '(?i)超时|未就绪|deadline|timeout') { return 'timeout' }
  if ($Message -match '(?i)占用|正在使用|locked|Move-Item|robocopy') { return 'directory-busy' }
  if ($Message -match '(?i)权限|拒绝访问|access.*denied|permission') { return 'permission-denied' }
  if ($Message -match '(?i)SHA|校验|版本.*不一致|缺少|损坏') { return 'integrity-error' }
  return 'install-failed'
}

# 日志必须在任何校验之前就可用：daemon 只认 apply.log 里的 FAILED/done 回执，
# 早退（权限不足、脚本缺失、路径不符）如果不写日志，面板只能干等到超时。
$script:LogPath = $LogPath
$transcriptStarted = $false
if ([string]::IsNullOrWhiteSpace($script:LogPath)) {
  $probeProfile = if ([string]::IsNullOrWhiteSpace($Profile) -or $Profile -eq '__WBS_DEFAULT_PROFILE__') { 'workbuddy-cn' } else { $Profile }
  $probeRoot = if (-not [string]::IsNullOrWhiteSpace($DataDir)) { $DataDir } elseif ($env:WBSWITCH_DATA_DIR) { $env:WBSWITCH_DATA_DIR } else {
    $appDataRoot = Join-Path $env:APPDATA 'WorkDaddy'
    if ($probeProfile -eq 'workbuddy-cn') { $appDataRoot } else { Join-Path $appDataRoot ('profiles\' + $probeProfile) }
  }
  $script:LogPath = Join-Path (Join-Path $probeRoot 'update') 'apply.log'
}
Remove-Utf8Bom -Path $script:LogPath
$receiptDirectory = Split-Path -Parent $script:LogPath
if ([string]::IsNullOrWhiteSpace($receiptDirectory)) { $receiptDirectory = $env:TEMP }
$script:ReceiptPath = Join-Path $receiptDirectory 'apply-attempt.json'
if ($AttemptTimeoutMs -gt 0) { $script:AttemptTimeoutMs = $AttemptTimeoutMs }
$attemptStartedAt = [DateTimeOffset]::UtcNow
$attemptDeadline = $attemptStartedAt.AddMilliseconds($script:AttemptTimeoutMs)
$parsedDeadline = [DateTimeOffset]::MinValue
if (-not [string]::IsNullOrWhiteSpace($DeadlineAt) -and
    [DateTimeOffset]::TryParse($DeadlineAt, [ref]$parsedDeadline)) {
  $attemptDeadline = $parsedDeadline.ToUniversalTime()
} elseif (-not [string]::IsNullOrWhiteSpace($DeadlineAt)) {
  Write-ApplyLog "无效 DeadlineAt=$DeadlineAt，使用默认总截止时间"
}
$stageDeadline = $attemptStartedAt.AddMilliseconds([int]$script:StageTimeoutMs.precheck)
if ($stageDeadline -gt $attemptDeadline) { $stageDeadline = $attemptDeadline }
$script:Attempt = [ordered]@{
  attemptId = $AttemptId
  status = 'installing'
  stage = 'precheck'
  stageStartedAt = $attemptStartedAt.ToString('o')
  stageDeadlineAt = $stageDeadline.ToString('o')
  deadlineAt = $attemptDeadline.ToString('o')
  pid = $PID
  error = $null
  errorCode = $null
  retryable = $true
  manualRequired = $false
  progressKnown = $false
  progress = $null
  rollbackSucceeded = $false
  finishedAt = $null
}
Write-ApplyAttempt
# 把工作目录挪出安装目录：daemon 以 <AppDir>\scripts 为 cwd 拉起 wscript，
# 继承下来的 CWD 会让安装目录「正在使用中」，便携版 Move-Item 直接抛错。
try { Set-Location -LiteralPath $env:TEMP } catch {}
try { [Environment]::CurrentDirectory = $env:TEMP } catch {}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  $isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $env:WBSWITCH_PRIVILEGE_MODE = if ($isElevated) { 'elevated' } else { 'standard' }
} catch {
  Write-ApplyFailure -Stage 'precheck' -ErrorCode 'identity-unavailable' -Message '无法确认当前 PowerShell 的 Windows 权限模式'
  [Console]::Error.WriteLine('无法确认当前 PowerShell 的 Windows 权限模式；更新已停止。')
  exit 5
}

$ErrorActionPreference = 'Stop'
try { . (Join-Path $PSScriptRoot 'windows-process-boundary.ps1') } catch {
  Write-ApplyFailure -Stage 'precheck' -ErrorCode 'boundary-unavailable' -Message "无法加载 Windows 进程身份边界: $($_.Exception.Message)"
  [Console]::Error.WriteLine('无法加载 Windows 进程身份边界；更新已停止。')
  exit 5
}
if ([string]::IsNullOrWhiteSpace($Profile) -or $Profile -eq '__WBS_DEFAULT_PROFILE__') { $Profile = 'workbuddy-cn' }
if ($Profile -notin @('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl')) {
  Write-ApplyFailure -Stage 'precheck' -ErrorCode 'unknown-profile' -Message "Unknown client profile $Profile"
  exit 1
}
$productName = (@{'workbuddy-cn'='WorkDaddy'; 'workbuddy-ai'='WorkDaddy AI'; 'codebuddy-cn'='CodeDaddy CN'; 'codebuddy-intl'='CodeDaddy'})[$Profile]
if ([string]::IsNullOrWhiteSpace($AppDir)) { $AppDir = Join-Path $env:LOCALAPPDATA (Join-Path 'Programs' $productName) }
if (-not (Test-SameWindowsPath -Left $PSScriptRoot -Right (Join-Path $AppDir 'scripts'))) {
  Write-ApplyFailure -Stage 'precheck' -ErrorCode 'permission-denied' -Message "更新脚本位置与目标安装目录不一致 script=$PSScriptRoot appDir=$AppDir"
  exit 1
}
$dataRoot = if ($env:WBSWITCH_DATA_DIR) { $env:WBSWITCH_DATA_DIR } else { Join-Path $env:APPDATA 'WorkDaddy' }
if ([string]::IsNullOrWhiteSpace($DataDir)) {
  $DataDir = if ($env:WBSWITCH_DATA_DIR) { $dataRoot } elseif ($Profile -eq 'workbuddy-cn') { $dataRoot } else { Join-Path $dataRoot ('profiles\' + $Profile) }
}
$LogDir = Join-Path $DataDir 'update'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
if ([string]::IsNullOrWhiteSpace($LogPath)) { $LogPath = Join-Path $LogDir 'apply.log' }
$script:LogPath = $LogPath
Remove-Utf8Bom -Path $script:LogPath
if (-not (Test-Path -LiteralPath $script:LogPath -PathType Leaf)) {
  try { [IO.File]::WriteAllText($script:LogPath, '', (New-Object System.Text.UTF8Encoding($false))) } catch {}
}
$transcriptStarted = $false
try {
  Start-Transcript -Path $LogPath -Append -Force | Out-Null
  $transcriptStarted = $true
} catch {
  # Transcript is diagnostic only; continue with Write-Host if the file cannot be opened.
}

function Stop-WatchdogAndPort {
  Stop-VerifiedWorkDaddyLifecycle `
    -DataDir $DataDir `
    -Port ([int]$Port) `
    -ExpectedWatchdogScript (Join-Path $AppDir 'scripts\watchdog.js') `
    -ExpectedDaemonScript (Join-Path $AppDir 'scripts\daemon.js')
}

function Stop-WorkBuddyForUpdate {
  $processNames = @{
    'workbuddy-cn' = @('WorkBuddy.exe')
    'workbuddy-ai' = @('WorkBuddyAI.exe')
    'codebuddy-cn' = @('WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe')
    'codebuddy-intl' = @('WorkBuddy Code.exe', 'CodeBuddy.exe')
  }[$Profile]
  foreach ($processName in $processNames) {
    $stopped = Stop-VerifiedWorkBuddyProcesses -ProcessName $processName
    if ($stopped -gt 0) { Write-ApplyLog "已停止 $processName 进程数=$stopped，释放安装目录文件锁" }
  }
}

function Read-ApplyApiToken {
  param([Parameter(Mandatory = $true)][string]$Path)
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
    $raw = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    return $raw.Trim()
  } catch {
    return ''
  }
}

function Wait-ApplyDaemonReady {
  param(
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [string]$ExpectedBuildId = '',
    [Parameter(Mandatory = $true)][DateTimeOffset]$Deadline,
    [string]$Label = '新版 daemon'
  )
  $profilePorts = @{
    'workbuddy-cn' = @(47832, 17832, 27832, 37832)
    'workbuddy-ai' = @(47833, 17833, 27833, 37833)
    'codebuddy-cn' = @(47834, 17834, 27834, 37834)
    'codebuddy-intl' = @(47835, 17835, 27835, 37835)
  }
  # 保留候选优先级：调用方端口、ui-port.json 中的实际端口、profile 端口族。
  $candidatePorts = @()
  foreach ($candidate in (@([int]$Port) + @($profilePorts[$Profile]))) {
    if ($candidate -ge 1024 -and $candidate -le 65535 -and $candidatePorts -notcontains $candidate) {
      $candidatePorts += $candidate
    }
  }
  $uiPortStatePath = Join-Path $DataDir 'ui-port.json'
  if (Test-Path -LiteralPath $uiPortStatePath -PathType Leaf) {
    try {
      $uiPortState = Get-Content -LiteralPath $uiPortStatePath -Raw | ConvertFrom-Json
      if ($uiPortState.profileId -eq $Profile -and [int]$uiPortState.port -ge 1024 -and [int]$uiPortState.port -le 65535) {
        $persistedPort = [int]$uiPortState.port
        $candidatePorts = @($persistedPort) + @($candidatePorts | Where-Object { $_ -ne $persistedPort })
      }
    } catch {
      Write-ApplyLog "ui-port.json 无法解析，使用默认候选端口: $($_.Exception.Message)"
    }
  }
  # /api/status 的公开分支不返回 pid / cdp 端口，安装期的身份核对必须带 token
  # 走鉴权分支，否则 Assert-DaemonStatusIdentity 会一直判定未就绪直到超时回滚。
  # token 在每次轮询时重读：新 daemon 首次启动可能稍后才写出 .api-token。
  $statusTokenFile = Join-Path $DataDir '.api-token'
  $statusToken = ''
  $lastProbeError = ''
  $retryDelayMs = 500
  # 新 daemon 启动期事件循环可能被同步初始化阻塞数秒，2 秒超时会误判为 daemon 没起来。
  $probeMaxTimeoutSec = 8
  while ([DateTimeOffset]::UtcNow -lt $Deadline) {
    $freshToken = Read-ApplyApiToken -Path $statusTokenFile
    if ($freshToken) { $statusToken = $freshToken }
    $tokenAvailable = -not [string]::IsNullOrWhiteSpace($statusToken)
    $statusHeaders = @{}
    if ($tokenAvailable) { $statusHeaders['X-WorkDaddy-Token'] = $statusToken }
    foreach ($probePort in $candidatePorts) {
      $remainingMs = [int][Math]::Floor(($Deadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
      if ($remainingMs -le 0) { break }
      try {
        $probeTimeoutSec = [int][Math]::Min($probeMaxTimeoutSec, [Math]::Max(1, [Math]::Ceiling($remainingMs / 1000)))
        $status = Invoke-RestMethod `
          -Uri ("http://127.0.0.1:{0}/api/status" -f $probePort) `
          -Method Get `
          -Headers $statusHeaders `
          -TimeoutSec $probeTimeoutSec `
          -UseBasicParsing `
          -ErrorAction Stop
        [void](Assert-DaemonStatusIdentity `
          -Status $status `
          -Port ([int]$probePort) `
          -ExpectedProfile $Profile `
          -ExpectedVersion $ExpectedVersion `
          -ExpectedDaemonScript (Join-Path $AppDir 'scripts\daemon.js') `
          -ExpectedBuildId $ExpectedBuildId `
          -TokenAvailable $tokenAvailable `
          -TokenFile $statusTokenFile)
        if ($status.version) {
          Write-ApplyLog "$Label 已就绪 version=$($status.version) port=$probePort"
          return $status
        }
      } catch {
        $lastProbeError = $_.Exception.Message
      }
    }
    $remaining = [int][Math]::Floor(($Deadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
    if ($remaining -le 0) { break }
    Start-Sleep -Milliseconds ([int][Math]::Min($retryDelayMs, $remaining))
    $retryDelayMs = [Math]::Min(2000, $retryDelayMs * 2)
  }
  throw "$Label 在统一截止时间前未就绪（最后错误：$lastProbeError）"
}

function Invoke-ApplySetupInstaller {
  param(
    [Parameter(Mandatory = $true)][string]$Package,
    [Parameter(Mandatory = $true)][string]$TargetDir,
    [Parameter(Mandatory = $true)][string]$LogDir
  )
  $setupLog = Join-Path $LogDir 'setup-install.log'
  $installerArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="' + $TargetDir + '" /LOG="' + $setupLog + '"'
  $installStageSeconds = [int]($script:StageTimeoutMs.install / 1000)
  for ($installAttempt = 1; $installAttempt -le 2; $installAttempt++) {
    try { if (Test-Path -LiteralPath $setupLog) { Remove-Item -LiteralPath $setupLog -Force -ErrorAction SilentlyContinue } } catch {}
    $installer = Start-Process -FilePath $Package -ArgumentList $installerArgs `
      -WorkingDirectory (Split-Path $Package) -PassThru -WindowStyle Hidden -ErrorAction Stop
    $installDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
    $installWaitMs = [int][Math]::Floor(($installDeadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
    if ($installWaitMs -le 0) { throw 'Setup.exe 启动前安装阶段已超过统一截止时间' }
    if (-not $installer.WaitForExit($installWaitMs)) {
      try { Stop-Process -Id $installer.Id -Force -ErrorAction SilentlyContinue } catch {}
      throw ('Setup.exe 超过统一阶段截止时间（' + $installStageSeconds + ' 秒）未结束，已终止')
    }
    $exitCode = $installer.ExitCode
    Write-ApplyLog "Setup.exe 已退出 attempt=$installAttempt code=$exitCode log=$setupLog"
    if ($exitCode -eq 0) { return }
    if ($exitCode -eq 1 -and $installAttempt -lt 2) {
      # 静默安装不带 /SUPPRESSMSGBOXES 的交互重试会卡住隐藏窗口；先等待残留
      # 安装器/文件锁释放，并再次清理可能自动重启的客户端，再延迟重试一次。
      Write-ApplyLog 'Setup.exe 静默安装返回 code=1，延迟并清理残留客户端后重试一次'
      Start-Sleep -Milliseconds 2000
      Stop-WorkBuddyForUpdate
      Start-Sleep -Milliseconds 1000
      continue
    }
    $manualHint = if ($Package) { ' 请手动运行安装包: ' + $Package } else { '' }
    throw ("Setup.exe 安装失败 (code=" + $exitCode + ")" + $manualHint)
  }
}

function Rollback-App {
  param([string]$OldDir, [string]$TargetDir)
  Write-ApplyLog "开始回滚旧版本"
  try {
    Stop-WatchdogAndPort
    Stop-WorkBuddyForUpdate
    if (Test-Path -LiteralPath $TargetDir) {
      # 新版 launcher 可能刚被拉起，cmd/node 退出与句柄释放有延迟；一次删除
      # 失败就放弃回滚会把安装目录留在「部分文件已被删」的不可用状态。
      $removed = $false
      for ($i = 0; $i -lt 20; $i++) {
        try {
          Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction Stop
          $removed = $true
          break
        } catch {
          Start-Sleep -Milliseconds 500
        }
      }
      if (-not $removed) { throw "无法删除新版本安装目录: $TargetDir" }
    }
    if (-not (Test-Path -LiteralPath $OldDir)) { throw '旧版本备份不存在，无法回滚' }
    Move-Item -LiteralPath $OldDir -Destination $TargetDir -Force -ErrorAction Stop
    $daemonText = Get-Content -LiteralPath (Join-Path $TargetDir 'scripts\daemon.js') -Raw
    $versionMatch = [regex]::Match($daemonText, "const DAEMON_VERSION = '([^']+)'")
    $buildMatch = [regex]::Match($daemonText, "const DAEMON_BUILD_ID = '([^']+)'")
    if (-not $versionMatch.Success) { throw '旧版本 daemon.js 缺少 DAEMON_VERSION，无法验证回滚' }
    $oldVersion = $versionMatch.Groups[1].Value
    $oldBuildId = if ($buildMatch.Success) { $buildMatch.Groups[1].Value } else { '' }
    $oldLauncher = Join-Path $TargetDir 'scripts\launcher.cmd'
    $oldLauncherVbs = Join-Path $TargetDir 'scripts\launcher-hidden.vbs'
    if (Test-Path -LiteralPath $oldLauncherVbs) {
      Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $oldLauncherVbs + '"') -WorkingDirectory $env:TEMP -ErrorAction Stop | Out-Null
    } elseif (Test-Path -LiteralPath $oldLauncher) {
      Start-Process -FilePath $oldLauncher -WorkingDirectory $env:TEMP -ErrorAction Stop | Out-Null
    } else {
      throw '旧版本 launcher 不存在，无法启动回滚服务'
    }
    $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
    [void](Wait-ApplyDaemonReady -ExpectedVersion $oldVersion -ExpectedBuildId $oldBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
    return $true
  } catch {
    Write-ApplyLog "回滚失败: $($_.Exception.Message)"
    return $false
  }
}

function Rollback-RuntimePatch {
  param([string]$BackupDir, [string]$TargetDir, [string]$OldVersion, [string]$OldBuildId)
  Write-ApplyLog "开始回滚轻量更新"
  try {
    Stop-WatchdogAndPort
    $scriptsTarget = Join-Path $TargetDir 'scripts'
    $backupScripts = Join-Path $BackupDir 'scripts'
    if (Test-Path -LiteralPath $backupScripts) {
      # 统一取规范后的根目录：调用方可能传入 8.3 短路径或含 . / .. 的路径，
      # 子项 FullName 是规范长路径，直接按原字符串长度截断会得到错误的相对路径。
      $backupScriptsRoot = (Get-Item -LiteralPath $backupScripts -ErrorAction Stop).FullName.TrimEnd('\')
      $backupPrefix = $backupScriptsRoot + '\'
      Get-ChildItem -LiteralPath $backupScriptsRoot -Recurse -File | ForEach-Object {
        $fullPath = $_.FullName
        if (-not $fullPath.StartsWith($backupPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
          throw "回滚备份路径解析失败: $fullPath"
        }
        $rel = $fullPath.Substring($backupPrefix.Length)
        $dest = Join-Path $scriptsTarget $rel
        $destDir = Split-Path -Parent $dest
        if ($destDir -and -not (Test-Path -LiteralPath $destDir)) {
          New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        # 刚替换/回滚时文件句柄释放可能有几秒延迟：每个文件独立重试，避免一个瞬时锁
        # 让整次回滚半途而废。被清理工具备份进 $oldDir\scripts 的旧残留文件也会在这里一并恢复。
        $restored = $false
        for ($restoreTry = 0; $restoreTry -lt 8; $restoreTry++) {
          try {
            Copy-Item -LiteralPath $_.FullName -Destination $dest -Force -ErrorAction Stop
            $restored = $true
            break
          } catch {
            Start-Sleep -Milliseconds (300 * ($restoreTry + 1))
          }
        }
        if (-not $restored) { throw "回滚恢复文件失败: $rel" }
      }
    }
    $createdFile = Join-Path $BackupDir 'created-files.txt'
    if (Test-Path -LiteralPath $createdFile -PathType Leaf) {
      foreach ($line in @(Get-Content -LiteralPath $createdFile -Encoding UTF8)) {
        $rel = ([string]$line).Trim()
        if ([string]::IsNullOrWhiteSpace($rel) -or $rel -match '(^|[\\/])\.\.([\\/]|$)' -or [IO.Path]::IsPathRooted($rel)) { continue }
        $dest = Join-Path $scriptsTarget ($rel -replace '/', '\')
        if (Test-Path -LiteralPath $dest -PathType Leaf) {
          try { Remove-Item -LiteralPath $dest -Force -ErrorAction Stop } catch { Write-ApplyLog "回滚删除新增文件失败: $rel" }
        }
      }
    }
    $oldLauncher = Join-Path $TargetDir 'scripts\launcher.cmd'
    $oldLauncherVbs = Join-Path $TargetDir 'scripts\launcher-hidden.vbs'
    if (Test-Path -LiteralPath $oldLauncherVbs) {
      Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $oldLauncherVbs + '"') -WorkingDirectory $env:TEMP -ErrorAction Stop | Out-Null
    } elseif (Test-Path -LiteralPath $oldLauncher) {
      Start-Process -FilePath $oldLauncher -WorkingDirectory $env:TEMP -ErrorAction Stop | Out-Null
    } else {
      throw '旧版本 launcher 不存在，无法启动回滚服务'
    }
    $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
    [void](Wait-ApplyDaemonReady -ExpectedVersion $OldVersion -ExpectedBuildId $OldBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
    return $true
  } catch {
    Write-ApplyLog "轻量更新回滚失败: $($_.Exception.Message)"
    return $false
  }
}

# 清理「不在新包 package-manifest.json 里的旧包文件」（#138）。
# 逻辑集中在 scripts/package-cleanup.js（先备份再删、只删旧清单与新清单的差集、排除 runtime/ 与根目录
# 启动/更新脚本）；清理失败只记日志绝不 throw，避免一个残留文件把整次更新拖进回滚。
function Invoke-PackageScriptCleanup {
  param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [string]$PreviousManifestPath = '',
    [string]$BackupScriptsDir = '',
    [switch]$NoBackup
  )
  try {
    $nodeExe = Join-Path $AppDir 'scripts\runtime\node\node.exe'
    $cleanupJs = Join-Path $AppDir 'scripts\package-cleanup.js'
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or -not (Test-Path -LiteralPath $cleanupJs -PathType Leaf)) {
      Write-ApplyLog '旧脚本清理跳过：内置 node 或 package-cleanup.js 不存在'
      return
    }
    $cleanupArgs = @($cleanupJs, '--app-dir', $AppDir, '--data-dir', $DataDir, '--mode', $Mode)
    if ($PreviousManifestPath -and (Test-Path -LiteralPath $PreviousManifestPath -PathType Leaf)) {
      $cleanupArgs += @('--previous-manifest', $PreviousManifestPath)
    }
    if ($BackupScriptsDir) { $cleanupArgs += @('--backup-scripts-dir', $BackupScriptsDir) }
    if ($NoBackup) { $cleanupArgs += '--no-backup' }
    $output = & $nodeExe $cleanupJs @cleanupArgs
    $exitCode = $LASTEXITCODE
    foreach ($line in @($output)) { if ($line) { Write-ApplyLog ([string]$line) } }
    if ($exitCode -ne 0) { Write-ApplyLog "旧脚本清理返回非零退出码 code=$exitCode（已忽略，不影响更新）" }
  } catch {
    Write-ApplyLog "旧脚本清理异常已忽略（不影响更新）: $($_.Exception.Message)"
  }
}

$oldDir = "$AppDir.old"
$tmpDir = Join-Path $env:TEMP ("workdaddy-update-" + [guid]::NewGuid().ToString('N'))
$backupMade = $false
$lifecycleValidated = $false
$isSetupPackage = $false
$isRuntimePatch = [bool]$RuntimePatch
# 轻量更新的备份只包含被替换的 scripts 文件，必须与完整安装目录备份分开存放，
# 否则失败重试或成功后的改名清理会把上一次完整更新的唯一回退副本挤掉。
if ($isRuntimePatch) { $oldDir = "$AppDir.old-runtime" }
try {
  Write-ApplyLog "start attempt=$AttemptId src=$SrcPackage dst=$AppDir port=$Port pid=$PID"
  if (-not (Test-Path -LiteralPath $SrcPackage -PathType Leaf)) { throw "更新包不存在: $SrcPackage" }
  $isSetupPackage = ([IO.Path]::GetExtension($SrcPackage) -ieq '.exe')
  if ($isRuntimePatch -and $isSetupPackage) { throw '轻量更新模式只支持 zip 运行时包，不能用于 Setup.exe' }
  $previousDaemonVersion = ''
  $previousBuildId = ''
  $previousDaemonPath = Join-Path $AppDir 'scripts\daemon.js'
  if (Test-Path -LiteralPath $previousDaemonPath -PathType Leaf) {
    try {
      $previousDaemonText = Get-Content -LiteralPath $previousDaemonPath -Raw
      $previousVersionMatch = [regex]::Match($previousDaemonText, "const DAEMON_VERSION = '([^']+)'")
      $previousBuildMatch = [regex]::Match($previousDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
      if ($previousVersionMatch.Success) { $previousDaemonVersion = $previousVersionMatch.Groups[1].Value }
      if ($previousBuildMatch.Success) { $previousBuildId = $previousBuildMatch.Groups[1].Value }
    } catch {}
  }
  Set-ApplyStage 'stop'
  Stop-WatchdogAndPort
  # 轻量更新只重启 WorkDaddy 自身服务，不打断正在使用的 WorkBuddy 客户端。
  if (-not $isRuntimePatch) { Stop-WorkBuddyForUpdate }
  $lifecycleValidated = $true

  foreach ($launcherPath in @((Join-Path $AppDir 'scripts\launcher.cmd'), (Join-Path $oldDir 'scripts\launcher.cmd'))) {
    if (-not (Release-VerifiedLauncherLock -LauncherPath $launcherPath)) { throw "无法释放 launcher.cmd 文件锁: $launcherPath" }
  }

  $packageName = [IO.Path]::GetFileNameWithoutExtension($SrcPackage)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  $packageVersion = if ($packageVersionMatch.Success) { $packageVersionMatch.Groups[1].Value } else { '' }
  if ($isSetupPackage) {
    if ([string]::IsNullOrWhiteSpace($packageVersion)) { throw "安装器文件名缺少版本号: $packageName" }
    Write-ApplyLog "artifact inspect setup=$packageName packageVersion=$packageVersion"
    # 安装器必须显式指定 /DIR：否则它会装回自己上次记住的目录，$AppDir 里仍是旧版，
    # 后面的版本校验必然失败（用户表现就是「更新永远装不上」）。
    if (Test-Path -LiteralPath $AppDir) {
      Set-ApplyStage 'backup'
      if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }
      New-Item -ItemType Directory -Force -Path $oldDir | Out-Null
      & robocopy $AppDir $oldDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "备份安装目录失败 (robocopy code=$LASTEXITCODE)" }
      $backupMade = $true
      Write-ApplyLog "已备份旧安装目录到 $oldDir"
    }
    Set-ApplyStage 'install'
    Invoke-ApplySetupInstaller -Package $SrcPackage -TargetDir $AppDir -LogDir $LogDir
    # Setup.exe 只覆盖同名文件，不删旧脚本；$oldDir 已在安装前完整备份整个 AppDir，
    # 回滚时 Rollback-App 会把被清理的旧文件连同其它文件一起恢复。
    Invoke-PackageScriptCleanup -Mode 'full' -PreviousManifestPath (Join-Path $oldDir 'scripts\package-manifest.json') -NoBackup
    Set-ApplyStage 'copy'
    $sourceDaemonVersion = $packageVersion
    $sourceBuildId = ''
  } elseif ($isRuntimePatch) {
    Set-ApplyStage 'precheck'
    if ([string]::IsNullOrWhiteSpace($ExpectedVersion)) { throw '轻量更新缺少预期版本号' }
    if (-not (Test-Path -LiteralPath (Join-Path $AppDir 'scripts\daemon.js') -PathType Leaf)) {
      throw "安装目录缺少 scripts\daemon.js 无法应用轻量更新: $AppDir"
    }
    $targetScripts = Join-Path $AppDir 'scripts'
    $targetScriptsFull = [IO.Path]::GetFullPath($targetScripts).TrimEnd('\') + '\'
    if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    Set-ApplyStage 'extract'
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    $zip = [IO.Compression.ZipFile]::OpenRead($SrcPackage)
    try {
      $runtimeEntries = @()
      foreach ($entry in $zip.Entries) {
        $entryName = ([string]$entry.FullName) -replace '\\', '/'
        if ([string]::IsNullOrWhiteSpace($entryName) -or $entryName.EndsWith('/')) { continue }
        if ($entryName -match '[^ -~]' -or $entryName -match ':' -or $entryName -notmatch '^scripts/') {
          throw "轻量更新包包含非法路径条目: $entryName"
        }
        # Windows 会吃掉路径分段末尾的点和空格（runtime. 等于 runtime），
        # 必须在按分段校验前逐段拒绝，否则可以伪装成 runtime./apply-update.ps1 绕过保留名单。
        $segments = @($entryName.Split('/'))
        foreach ($segment in $segments) {
          if ([string]::IsNullOrEmpty($segment) -or $segment -eq '.' -or $segment -eq '..') {
            throw "轻量更新包包含非法路径条目: $entryName"
          }
          if ($segment.EndsWith('.') -or $segment.EndsWith(' ')) {
            throw "轻量更新包包含非法路径条目: $entryName"
          }
          if ($segment -match '(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$') {
            throw "轻量更新包包含非法路径条目: $entryName"
          }
        }
        if ($entryName -match '(?i)^scripts/runtime(/|$)') { throw "轻量更新包不能覆盖内置运行时: $entryName" }
        if ($entryName -match '(?i)^scripts/[^/]+\.(exe|ps1|cmd|vbs|ico)$') {
          throw "轻量更新包包含保留文件: $entryName"
        }
        $runtimeEntries += $entryName
      }
      if ($runtimeEntries -notcontains 'scripts/daemon.js' -or $runtimeEntries -notcontains 'scripts/inject.js') {
        throw '轻量更新包缺少 daemon.js 或 inject.js'
      }
    } finally {
      $zip.Dispose()
    }
    Expand-Archive -LiteralPath $SrcPackage -DestinationPath $tmpDir -Force
    $srcRoot = $tmpDir
    $sourceDaemonText = Get-Content -LiteralPath (Join-Path $srcRoot 'scripts\daemon.js') -Raw
    $sourceDaemonMatch = [regex]::Match($sourceDaemonText, "const DAEMON_VERSION = '([^']+)'")
    $sourceDaemonVersion = if ($sourceDaemonMatch.Success) { $sourceDaemonMatch.Groups[1].Value } else { '' }
    $sourceBuildMatch = [regex]::Match($sourceDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
    $sourceBuildId = if ($sourceBuildMatch.Success) { $sourceBuildMatch.Groups[1].Value } else { '' }
    $sourceProfilePath = Join-Path $srcRoot 'scripts\profile-id.txt'
    $sourceProfile = if (Test-Path -LiteralPath $sourceProfilePath -PathType Leaf) { (Get-Content -LiteralPath $sourceProfilePath -Raw -Encoding UTF8).Trim() } else { '' }
    Write-ApplyLog "artifact inspect runtime package=$packageName packageVersion=$packageVersion daemonVersion=$sourceDaemonVersion expected=$ExpectedVersion"
    if ([string]::IsNullOrWhiteSpace($sourceDaemonVersion)) { throw '轻量更新包 daemon.js 缺少 DAEMON_VERSION' }
    if ([string]::IsNullOrWhiteSpace($sourceBuildId)) { throw '轻量更新包 daemon.js 缺少 DAEMON_BUILD_ID' }
    if ($sourceProfile -ne $Profile) {
      throw "轻量更新包 profile-id $sourceProfile 与目标 $Profile 不一致"
    }
    if ($sourceDaemonVersion -ne $ExpectedVersion) {
      throw "轻量更新包内部 daemon 版本 $sourceDaemonVersion 与预期版本 $ExpectedVersion 不一致"
    }
    if (-not [string]::IsNullOrWhiteSpace($packageVersion) -and $sourceDaemonVersion -ne $packageVersion) {
      throw "轻量更新包内部 daemon 版本 $sourceDaemonVersion 与文件目标版本 $packageVersion 不一致"
    }
    Set-ApplyStage 'backup'
    New-Item -ItemType Directory -Force -Path $oldDir | Out-Null
    # 旧 package-manifest.json 会在替换时被新包覆盖；先另存到 $oldDir 根下（不在 scripts/ 下，
    # 因此回滚恢复时不会被拷回 AppDir），供清理器准确知道上一个版本管理过哪些文件。
    $previousManifestTarget = Join-Path $targetScripts 'package-manifest.json'
    $savedPreviousManifest = Join-Path $oldDir 'previous-package-manifest.json'
    if (Test-Path -LiteralPath $previousManifestTarget -PathType Leaf) {
      Copy-Item -LiteralPath $previousManifestTarget -Destination $savedPreviousManifest -Force -ErrorAction SilentlyContinue
    }
    $createdFiles = New-Object System.Collections.Generic.List[string]
    $copyFiles = @()
    foreach ($relWithPrefix in $runtimeEntries) {
      $rel = $relWithPrefix.Substring('scripts/'.Length)
      $srcFile = Join-Path (Join-Path $srcRoot 'scripts') ($rel -replace '/', '\')
      if (-not (Test-Path -LiteralPath $srcFile -PathType Leaf)) { continue }
      $targetFile = Join-Path $targetScripts ($rel -replace '/', '\')
      $resolvedTarget = [IO.Path]::GetFullPath($targetFile)
      if (-not $resolvedTarget.StartsWith($targetScriptsFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "轻量更新包目标路径越界: $relWithPrefix"
      }
      if (Test-Path -LiteralPath $targetFile -PathType Leaf) {
        $backupFile = Join-Path (Join-Path $oldDir 'scripts') ($rel -replace '/', '\')
        $backupParent = Split-Path -Parent $backupFile
        if ($backupParent -and -not (Test-Path -LiteralPath $backupParent)) {
          New-Item -ItemType Directory -Force -Path $backupParent | Out-Null
        }
        Copy-Item -LiteralPath $targetFile -Destination $backupFile -Force -ErrorAction Stop
      } elseif (-not (Test-Path -LiteralPath $targetFile)) {
        $createdFiles.Add($rel)
      }
      $copyFiles += [pscustomobject]@{ Source = $srcFile; Target = $targetFile }
    }
    $createdList = Join-Path $oldDir 'created-files.txt'
    [IO.File]::WriteAllLines($createdList, [string[]]$createdFiles, (New-Object System.Text.UTF8Encoding($false)))
    $backupMade = $true
    Write-ApplyLog "轻量更新已备份被替换文件 files=$($copyFiles.Count) created=$($createdFiles.Count) backup=$oldDir"
    Set-ApplyStage 'copy'
    foreach ($item in $copyFiles) {
      $targetParent = Split-Path -Parent $item.Target
      if ($targetParent -and -not (Test-Path -LiteralPath $targetParent)) {
        New-Item -ItemType Directory -Force -Path $targetParent | Out-Null
      }
      $copied = $false
      for ($i = 0; $i -lt 10; $i++) {
        try {
          Copy-Item -LiteralPath $item.Source -Destination $item.Target -Force -ErrorAction Stop
          $copied = $true
          break
        } catch {
          Start-Sleep -Milliseconds 300
        }
      }
      if (-not $copied) { throw "轻量更新写入文件失败: $($item.Target)" }
    }
    Write-ApplyLog "轻量更新已替换 scripts 文件数=$($copyFiles.Count)"
    # 删除前被清文件会备份到 $oldDir\scripts\<相对路径>；若后续重启/版本验证失败，
    # Rollback-RuntimePatch 会把 $oldDir\scripts 下所有文件拷回安装目录，自动把旧脚本恢复。
    Invoke-PackageScriptCleanup -Mode 'runtime' -PreviousManifestPath $savedPreviousManifest -BackupScriptsDir (Join-Path $oldDir 'scripts')
  } else {
    Set-ApplyStage 'backup'
  # 上一次留下的 .old 可能才是唯一完整的一份（上次在 Move 之后崩溃），
  # 删之前必须先确认当前目录自身是好的。
  if (Test-Path -LiteralPath $oldDir) {
    $oldHasScripts = Test-Path -LiteralPath (Join-Path $oldDir 'scripts\daemon.js')
    $curHasScripts = Test-Path -LiteralPath (Join-Path $AppDir 'scripts\daemon.js')
    if ($oldHasScripts -and -not $curHasScripts) {
      $keepDir = "$AppDir.old-" + (Get-Date -Format 'yyyyMMddHHmmss')
      Move-Item -LiteralPath $oldDir -Destination $keepDir -Force -ErrorAction Stop
      Write-ApplyLog "保留上一次更新的完整备份 $keepDir"
    } else {
      Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  if (Test-Path -LiteralPath $AppDir) {
    # 客户端刚退出时文件句柄可能还没释放：Move 用重试，而不是一次失败就放弃。
    $moved = $false
    for ($i = 0; $i -lt 20; $i++) {
      try {
        Move-Item -LiteralPath $AppDir -Destination $oldDir -Force -ErrorAction Stop
        $moved = $true
        break
      } catch {
        Start-Sleep -Milliseconds 500
      }
    }
    if (-not $moved) { throw "无法移动安装目录（可能仍被进程占用）: $AppDir" }
    $backupMade = $true
  }
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  Set-ApplyStage 'extract'
  # 解包前先校验条目：绝对路径、上级目录（..）和盘符一律拒绝，避免被替换的
  # 更新包借 Expand-Archive 写出目标目录之外（zip-slip）。
  Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
  $zip = [IO.Compression.ZipFile]::OpenRead($SrcPackage)
  try {
    foreach ($entry in $zip.Entries) {
      $entryName = [string]$entry.FullName
      if ([string]::IsNullOrWhiteSpace($entryName)) { continue }
      if ($entryName -match '^[\\/]' -or $entryName -match '(^|[\\/])\.\.([\\/]|$)' -or $entryName -match ':') {
        throw "更新包包含非法路径条目: $entryName"
      }
    }
  } finally {
    $zip.Dispose()
  }
  Expand-Archive -LiteralPath $SrcPackage -DestinationPath $tmpDir -Force
  $srcRoot = $tmpDir
  if (-not (Test-Path (Join-Path $tmpDir 'scripts\daemon.js'))) {
    $hit = Get-ChildItem -LiteralPath $tmpDir -Recurse -Filter 'daemon.js' -File | Select-Object -First 1
    if ($hit) { $srcRoot = Split-Path $hit.FullName -Parent | Split-Path -Parent }
  }
  foreach ($required in @('scripts\daemon.js', 'scripts\launcher.cmd', 'scripts\win-launcher.js')) {
    if (-not (Test-Path (Join-Path $srcRoot $required) -PathType Leaf)) { throw "更新包缺少 $required" }
  }
  $sourceDaemonText = Get-Content -LiteralPath (Join-Path $srcRoot 'scripts\daemon.js') -Raw
  $sourceDaemonMatch = [regex]::Match($sourceDaemonText, "const DAEMON_VERSION = '([^']+)'")
  $sourceDaemonVersion = if ($sourceDaemonMatch.Success) { $sourceDaemonMatch.Groups[1].Value } else { '' }
  $sourceBuildMatch = [regex]::Match($sourceDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
  $sourceBuildId = if ($sourceBuildMatch.Success) { $sourceBuildMatch.Groups[1].Value } else { '' }
  $packageName = [IO.Path]::GetFileNameWithoutExtension($SrcPackage)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  $packageVersion = if ($packageVersionMatch.Success) { $packageVersionMatch.Groups[1].Value } else { '' }
  Write-ApplyLog "artifact inspect package=$packageName packageVersion=$packageVersion daemonVersion=$sourceDaemonVersion"
  if ([string]::IsNullOrWhiteSpace($sourceDaemonVersion)) { throw '更新包 daemon.js 缺少 DAEMON_VERSION' }
  if ([string]::IsNullOrWhiteSpace($sourceBuildId)) { throw '更新包 daemon.js 缺少 DAEMON_BUILD_ID' }
  if (-not [string]::IsNullOrWhiteSpace($packageVersion) -and $sourceDaemonVersion -ne $packageVersion) {
    throw "更新包内部 daemon 版本 $sourceDaemonVersion 与文件目标版本 $packageVersion 不一致"
  }

  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  # 绝对不用 /MIR：镜像会删掉「包内没有」的文件——用户的 .git 仓库、.workbuddy
  # 记忆目录、docs、自己下载的安装包全都属于这一类，一次便携更新就会全没了。
  # /E 只覆盖包内文件，目录里的其它内容原样保留。
  Set-ApplyStage 'copy'
  & robocopy $srcRoot $AppDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
  $rc = $LASTEXITCODE
  Write-ApplyLog "robocopy code=$rc"
  if ($rc -ge 8) { throw "robocopy 复制失败 (code=$rc)" }
  }

  $launcher = Join-Path $AppDir 'scripts\launcher.cmd'
  $launcherVbs = Join-Path $AppDir 'scripts\launcher-hidden.vbs'
  Set-ApplyStage 'restart'
  if (Test-Path -LiteralPath $launcherVbs) {
    $started = Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $launcherVbs + '"') -WorkingDirectory $env:TEMP -PassThru -ErrorAction Stop
  } else {
    $started = Start-Process -FilePath $launcher -WorkingDirectory $env:TEMP -PassThru -ErrorAction Stop
  }
  Write-ApplyLog "已启动新版 launcher pid=$($started.Id)，等待 daemon"
  Set-ApplyStage 'verify'
  $verifyDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
  $status = Wait-ApplyDaemonReady -ExpectedVersion $sourceDaemonVersion -ExpectedBuildId $sourceBuildId -Deadline $verifyDeadline
  $runningVersion = [string]$status.version
  Write-ApplyLog "running daemon version=$runningVersion expected=$sourceDaemonVersion"
  if ($runningVersion -ne $sourceDaemonVersion) {
    throw "新版 daemon 实际版本 $runningVersion 与包内 daemon 版本 $sourceDaemonVersion 不一致"
  }

  # 轻量更新的备份只是被替换的 scripts 文件副本，验证通过后即完成使命，直接清理；
  # 完整更新才保留旧安装目录作为用户回退到上一版本的唯一完整副本，改成带时间戳的
  # 名字并只保留最近一份。清理只认完整备份命名，不能误删历史完整备份。
  if ($isRuntimePatch) {
    if (Test-Path -LiteralPath $oldDir) {
      try { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction Stop } catch {
        Write-ApplyLog "清理轻量更新备份失败（保留 $oldDir）: $($_.Exception.Message)"
      }
    }
  } elseif (Test-Path -LiteralPath $oldDir) {
    $bakDir = "$AppDir.old-" + (Get-Date -Format 'yyyyMMddHHmmss')
    try {
      Move-Item -LiteralPath $oldDir -Destination $bakDir -Force -ErrorAction Stop
      Write-ApplyLog "已保留上一版本备份 $bakDir"
      $fullBackupPattern = '^' + [regex]::Escape((Split-Path $AppDir -Leaf)) + '\.old-\d{14}$'
      Get-ChildItem -LiteralPath (Split-Path $AppDir -Parent) -Directory -Filter ((Split-Path $AppDir -Leaf) + '.old-*') -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match $fullBackupPattern } |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip 1 | ForEach-Object {
          try { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue } catch {}
        }
    } catch {
      Write-ApplyLog "备份改名失败（保留 $oldDir）: $($_.Exception.Message)"
    }
  }
  Set-ApplyStage 'done'
  Stop-ApplyTranscript
  exit 0
} catch {
  $failureStage = if ($script:Attempt) { $script:Attempt.stage } else { 'precheck' }
  $failureMessage = $_.Exception.Message
  $errorCode = Get-ApplyErrorCode -Message $failureMessage
  $recoverySucceeded = $false
  $rollbackAttempted = $false
  if ($backupMade -and $isRuntimePatch) {
    $rollbackAttempted = $true
    Set-ApplyStage 'rollback'
    $recoverySucceeded = Rollback-RuntimePatch -BackupDir $oldDir -TargetDir $AppDir -OldVersion $previousDaemonVersion -OldBuildId $previousBuildId
  } elseif ($backupMade) {
    $rollbackAttempted = $true
    Set-ApplyStage 'rollback'
    $recoverySucceeded = Rollback-App -OldDir $oldDir -TargetDir $AppDir
  } elseif (-not $lifecycleValidated) {
    # 失败发生在停止旧服务之前，旧服务仍在运行，无需重复启动。
    $recoverySucceeded = $true
  } else {
    $rollbackAttempted = $true
    Set-ApplyStage 'rollback'
    try {
      $fallbackLauncher = Join-Path $AppDir 'scripts\launcher.cmd'
      $fallbackVbs = Join-Path $AppDir 'scripts\launcher-hidden.vbs'
      if (Test-Path -LiteralPath $fallbackVbs) {
        Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $fallbackVbs + '"') -WorkingDirectory $env:TEMP -ErrorAction Stop | Out-Null
      } elseif (Test-Path -LiteralPath $fallbackLauncher) {
        Start-Process -FilePath $fallbackLauncher -WorkingDirectory $env:TEMP -ErrorAction Stop | Out-Null
      } else {
        throw '当前安装目录没有可恢复的 launcher'
      }
      if ([string]::IsNullOrWhiteSpace($previousDaemonVersion)) { throw '无法确认旧版 daemon 版本，回滚未验证' }
      $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
      [void](Wait-ApplyDaemonReady -ExpectedVersion $previousDaemonVersion -ExpectedBuildId $previousBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
      $recoverySucceeded = $true
    } catch {
      Write-ApplyLog "回滚后启动或验证失败: $($_.Exception.Message)"
    }
  }
  Write-ApplyFailure -Stage $failureStage -Message $failureMessage -ErrorCode $errorCode -RollbackAttempted $rollbackAttempted -RollbackSucceeded $recoverySucceeded
  Stop-ApplyTranscript
  exit 1
} finally {
  # 临时解包目录不论走到哪一步都要清掉（进程被外部结束时 finally 不执行，
  # daemon 侧还有 removeStaleUpdatePartials 兜底）。
  try { if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
  if ($lifecycleValidated) {
    try { Remove-Item -LiteralPath (Join-Path $LogDir 'pending.json') -Force -ErrorAction SilentlyContinue } catch {}
  }
}
