@echo off
chcp 65001 >nul
title 智序企业管理系统运维中心
net session >nul 2>&1
if not "%errorlevel%"=="0" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoExit -NoProfile -ExecutionPolicy Bypass -File ""%~dp0Manage-System.ps1"" -AllowTestPackage'"
  exit /b
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Manage-System.ps1" -AllowTestPackage
if errorlevel 1 pause
