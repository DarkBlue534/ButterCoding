@echo off
setlocal DisableDelayedExpansion
set "NoDefaultCurrentDirectoryInExePath=1"
set "ROOT=%~dp0"
set "DATA=%LOCALAPPDATA%\ButterCoding"
if not exist "%DATA%" mkdir "%DATA%"

rem Everything stays on this machine: loopback only, data and settings outside the program folder.
set "GAME_LIBRARY_DATA_DIR=%DATA%"

rem Route the bundled Node through the Windows system proxy when one is enabled.
rem Node's fetch/undici does not read WinINET settings; only set variables when a
rem proxy is actually available, so disabled-proxy behavior stays unchanged.
set "SYSPROXY="
for /f "delims=" %%A in ('powershell -NoProfile -ExecutionPolicy Bypass -File "%ROOT%tools\read-system-proxy.ps1" 2^>nul') do set "SYSPROXY=%%A"
if defined SYSPROXY (
  set "HTTP_PROXY=http://%SYSPROXY%"
  set "HTTPS_PROXY=http://%SYSPROXY%"
  set "NO_PROXY=127.0.0.1,localhost,::1"
  set "NODE_USE_ENV_PROXY=1"
)

if not exist "%ROOT%runtime\node.exe" (
  echo.
  echo [ButterCoding] runtime\node.exe is missing.
  echo Please extract the whole zip again, keeping the runtime folder next to this file.
  echo.
  pause
  exit /b 1
)

"%ROOT%runtime\node.exe" "%ROOT%src\review-server.mjs" --desktop-actions --open-browser --port 0 --db "%DATA%\library.db" %*
if errorlevel 1 (
  echo.
  echo [ButterCoding] The local library stopped. See the message above.
  echo.
  pause
)
