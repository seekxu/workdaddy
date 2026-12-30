# PowerShell 语法检查：发布包里的 .ps1 会直接在用户机器上执行，
# 语法错误不会被 node --check 发现，必须在 CI 和本地构建前拦住。
#
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools/ci/check-powershell.ps1
# 退出码：0 通过；1 存在语法错误。

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$scriptsDir = Join-Path $root 'scripts'
$toolsDir = Join-Path $root 'tools'
$files = @(Get-ChildItem -LiteralPath $scriptsDir -Filter '*.ps1' -File -Recurse) + @(Get-ChildItem -LiteralPath $toolsDir -Filter '*.ps1' -File -Recurse)
if ($files.Count -eq 0) {
  Write-Error "未找到任何 PowerShell 脚本：$scriptsDir / $toolsDir"
  exit 1
}

$failures = @()
foreach ($file in $files) {
  $tokens = $null
  $errors = $null
  try {
    [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
  } catch {
    $failures += "$($file.Name): 解析异常 $($_.Exception.Message)"
    continue
  }
  if ($errors -and $errors.Count -gt 0) {
    foreach ($error in $errors) {
      $failures += "$($file.Name):$($error.Extent.StartLineNumber) $($error.Message)"
    }
  }
}

if ($failures.Count -gt 0) {
  $failures | ForEach-Object { Write-Host "PowerShell 语法错误: $_" }
  exit 1
}

Write-Host "PowerShell 语法检查通过: $($files.Count) 个文件"
exit 0
