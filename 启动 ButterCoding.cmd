@echo off
setlocal DisableDelayedExpansion
set "NoDefaultCurrentDirectoryInExePath=1"
set "ROOT=%~dp0"
set "DATA=%LOCALAPPDATA%\ButterCoding"
if not exist "%DATA%" mkdir "%DATA%"

rem Everything stays on this machine: loopback only, data and settings outside the program folder.
set "GAME_LIBRARY_DATA_DIR=%DATA%"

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
