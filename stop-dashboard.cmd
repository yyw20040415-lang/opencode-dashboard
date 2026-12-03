@echo off
setlocal
if not defined PORT set "PORT=8790"
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop-dashboard.ps1"
ping -n 2 127.0.0.1 >nul
