@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0support\configure-factchat.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
node.exe --env-file=.env support/start-local.js %*
