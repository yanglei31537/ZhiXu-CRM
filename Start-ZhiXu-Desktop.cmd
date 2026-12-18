@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Start-Desktop.ps1"
if errorlevel 1 exit /b 1
exit /b 0
