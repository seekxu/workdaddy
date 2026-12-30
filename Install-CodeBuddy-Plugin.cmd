@echo off
setlocal
cd /d "%~dp0"

set "NODE_EXE="
if exist "scripts\runtime\node\node.exe" set "NODE_EXE=scripts\runtime\node\node.exe"
if not defined NODE_EXE if exist "runtime\node\node.exe" set "NODE_EXE=runtime\node\node.exe"
if not defined NODE_EXE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_EXE=node"
)

if not defined NODE_EXE (
  echo Node.js not found. Install WorkDaddy or Node.js 18+ first.
  pause
  exit /b 1
)

"%NODE_EXE%" "scripts\codebuddy-cli-plugin-install.js" %*
if errorlevel 1 (
  echo.
  echo Install failed.
  pause
  exit /b 1
)

echo.
pause
