@echo off
chcp 65001 >nul
title 智序企业生产管理平台
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0启动本地环境.ps1"
if errorlevel 1 echo 启动失败，请查看上方错误信息。
pause
