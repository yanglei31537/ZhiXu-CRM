@echo off
chcp 65001 >nul
title 移除智序企业管理系统员工访问
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Remove-Client.ps1"
if errorlevel 1 echo 移除未完成，请联系系统管理员。
pause
