@echo off
setlocal
cd /d "%~dp0"
title Catch-up Note
where node.exe >nul 2>nul
if errorlevel 1 goto node_required
node.exe -e "process.exit(process.versions.node.split('.')[0] === '24' ? 0 : 1)"
if errorlevel 1 goto node_required
node.exe --env-file-if-exists=.env support/start-local.js %*
if errorlevel 1 (
  echo.
  echo The app could not start. See the error above.
  pause
  exit /b 1
)
exit /b 0

:node_required
echo Node.js 24 LTS is required. Install it, then double-click this file again.
choice /C YN /N /M "Open the official Node.js download page? [Y/N] "
if not errorlevel 2 start "" "https://nodejs.org/en/download"
exit /b 1
