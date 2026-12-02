@echo off
chcp 65001 >nul
cd /d "%~dp0"
title جسر — وضع واي فاي المحلي
node scripts\start-jisr.mjs --lan
if errorlevel 1 (
  echo.
  echo حدث خطأ أثناء التشغيل.
  pause
)
