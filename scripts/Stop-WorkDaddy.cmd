@echo off
rem --- Keep this file pure ASCII, for the same reason as Start-WorkDaddy.cmd: ---
rem cmd decodes a batch file with the console code page (936 on zh-CN Windows), and a
rem non-ASCII character at the end of a line swallows the trailing CR, which turns the
rem next line's "rem" into an executed command. An earlier "chcp 65001" does not fix it
rem because the file is already being decoded with the original page.
rem
rem Same two layouts as Start-WorkDaddy.cmd: portable ZIP root, or source tree scripts\.
setlocal
for %%I in ("%~dp0.") do set "APPDIR=%%~fI"
if not exist "%APPDIR%\WorkDaddyLauncher.exe" (
  for %%I in ("%~dp0..") do set "APPDIR=%%~fI"
)
if not exist "%APPDIR%\WorkDaddyLauncher.exe" (
  echo ERROR: WorkDaddyLauncher.exe not found in "%~dp0" or its parent directory.
  echo        Please reinstall WorkDaddy, or run it from the extracted folder root.
  if /i not "%WBSWITCH_NO_PAUSE%"=="1" pause
  exit /b 1
)
rem --app-dir must be the install root (%APPDIR%), never the script directory: the
rem launcher builds AppDir\WorkDaddyLauncher.exe, AppDir\scripts\profile-id.txt and
rem AppDir\scripts\runtime\node\node.exe from it, and refuses to run when they are wrong.
"%APPDIR%\WorkDaddyLauncher.exe" --stop-lifecycle --app-dir "%APPDIR%"
