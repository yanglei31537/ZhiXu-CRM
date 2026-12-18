@echo off
chcp 65001 >nul
title 安装智序企业管理系统员工访问
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Client.ps1"
if errorlevel 1 (
  echo.
  echo 安装未完成，请把以上错误信息发给系统管理员。
)
pause

